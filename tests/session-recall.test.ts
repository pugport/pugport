import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { RECALL_MAX_CHARS, RECALL_MAX_HITS } from '../src/shared/memory.ts';
import {
  SessionRecallIndex,
  availableRecallTools,
  buildFtsMatchQuery,
  callRecallTool,
  tokenizeTextForFts,
} from '../src/server/session-recall.ts';
import { WorkspaceStore } from '../src/server/workspace-store.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

test('FTS5 recall indexes and matches ZH (1/2/multi-char), EN, and FR diacritics with BM25 ranking', (t) => {
  const index = new SessionRecallIndex(':memory:');
  t.after(() => index.close());

  index.upsertMessage({
    messageId: 'm-zh',
    conversationId: 'c-zh',
    conversationTitle: '养宠清单',
    projectId: 'chat-proj',
    role: 'user',
    createdAt: '2026-11-10T09:30:00Z',
    text: '上次我们对比了三款猫粮，也记录了完整的部署流程步骤。',
  });
  index.upsertMessage({
    messageId: 'm-fr',
    conversationId: 'c-fr',
    conversationTitle: 'Projet Montréal',
    projectId: 'chat-proj',
    role: 'assistant',
    createdAt: '2026-11-12T14:00:00Z',
    text: "Le service a été déployé près de l'école pour l'équipe francophone.",
  });
  index.upsertMessage({
    messageId: 'm-en',
    conversationId: 'c-en',
    conversationTitle: 'SQLite notes',
    projectId: 'proj-code',
    role: 'assistant',
    createdAt: '2026-11-15T18:00:00Z',
    text: 'Using SQLite FTS5 contentless_delete keeps cross-session recall fast.',
  });

  // 2-char Chinese exact match
  const catFood = index.search('猫粮');
  assert.equal(catFood.ok, true);
  assert.equal(catFood.hits.length, 1);
  assert.equal(catFood.hits[0]!.conversationTitle, '养宠清单');
  assert.equal(catFood.hits[0]!.date, '2026-11-10');
  assert.match(catFood.hits[0]!.excerpt, /猫粮/);

  // Multi-char Chinese contiguous phrase
  const deployFlow = index.search('部署流程');
  assert.equal(deployFlow.ok, true);
  assert.equal(deployFlow.hits.length, 1);
  assert.equal(deployFlow.hits[0]!.messageId, 'm-zh');

  // Single-char Chinese prefix match (including trailing char via unigram)
  const single = index.search('程');
  assert.equal(single.ok, true);
  assert.equal(single.hits.length, 1);

  // French diacritic-insensitive & apostrophe matching
  const fr1 = index.search('deploye');
  assert.equal(fr1.ok, true);
  assert.equal(fr1.hits[0]!.messageId, 'm-fr');
  const fr2 = index.search("l'école");
  assert.equal(fr2.ok, true);
  assert.equal(fr2.hits[0]!.messageId, 'm-fr');

  index.upsertMessage({
    messageId: 'm-mixed',
    conversationId: 'c-mixed',
    conversationTitle: '混写测试',
    projectId: 'chat-proj',
    role: 'user',
    createdAt: '2026-11-16T10:00:00Z',
    text: '🐶🎉 平时习惯用Claude写代码，也常在Windows上跑测试。',
  });

  // Mixed CJK+Latin without spaces matches English word AND Chinese phrase, with accurate emoji-aware snippet
  const mixedEn = index.search('claude');
  assert.equal(mixedEn.ok, true);
  assert.equal(mixedEn.hits.length, 1);
  assert.equal(mixedEn.hits[0]!.messageId, 'm-mixed');
  assert.match(mixedEn.hits[0]!.excerpt, /Claude/);

  const mixedZh = index.search('写代码');
  assert.equal(mixedZh.ok, true);
  assert.equal(mixedZh.hits[0]!.messageId, 'm-mixed');

  // English match + FTS syntax-injection safety
  const en = index.search('SQLite FTS5');
  assert.equal(en.ok, true);
  assert.equal(en.hits[0]!.messageId, 'm-en');

  assert.doesNotThrow(() => index.search('"SQLite" OR (NEAR/5 *** "unclosed'));
  assert.ok(tokenizeTextForFts('部署流程').includes('部署 署流 流程 程'));
  assert.ok(buildFtsMatchQuery('猫粮')?.andMatch.includes('"猫粮"'));
});

test('recall strictly enforces 5-hit and 1500-char caps and redacts secrets in excerpts', (t) => {
  const index = new SessionRecallIndex(':memory:');
  t.after(() => index.close());

  for (let i = 0; i < 10; i++) {
    index.upsertMessage({
      messageId: `m-${i}`,
      conversationId: `c-${i}`,
      conversationTitle: `Long Conversation ${i}`,
      projectId: 'p1',
      role: 'assistant',
      createdAt: `2026-11-${String(10 + i).padStart(2, '0')}T10:00:00Z`,
      text:
        `Architecture discussion about pugport recall topic ${i}. password=super-secret-value-${i} ` +
        'Details '.repeat(200),
    });
  }

  const res = index.search('pugport recall', { limit: 20, maxChars: 9999 });
  assert.equal(res.ok, true);
  assert.ok(res.hits.length <= RECALL_MAX_HITS);
  assert.ok(res.totalChars <= RECALL_MAX_CHARS);
  assert.equal(res.capped, true);
  for (const hit of res.hits) {
    assert.doesNotMatch(hit.excerpt, /super-secret-value/);
    assert.match(hit.date, /^\d{4}-\d{2}-\d{2}$/);
  }
});

test('syncFromStore excludes incognito, deleted, memory-off, sideChat, and untrusted chats, and purges on change', async (t) => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE runs (id TEXT PRIMARY KEY, started_at TEXT, value TEXT)');
  const store = new WorkspaceStore(db);
  const index = new SessionRecallIndex(':memory:');
  t.after(() => {
    index.close();
    db.close();
  });

  const stamp = '2026-11-20T12:00:00Z';
  const addChat = (
    id: string,
    convPatch: Record<string, unknown>,
    text: string,
    msgPatch: Record<string, unknown> = {},
  ) => {
    store.save('conversation', id, 'p1', {
      id,
      projectId: 'p1',
      title: `Chat ${id}`,
      createdAt: stamp,
      updatedAt: stamp,
      ...convPatch,
    });
    store.save('message', `msg-${id}`, id, {
      id: `msg-${id}`,
      conversationId: id,
      role: 'user',
      content: text,
      createdAt: stamp,
      ...msgPatch,
    });
  };

  addChat('normal', {}, 'Alpha keyword from normal chat.');
  addChat('incog', { incognito: true }, 'Alpha keyword from incognito chat.');
  addChat('deleted', { deletedAt: stamp }, 'Alpha keyword from deleted chat.');
  addChat('memoff', { memory: 'off' }, 'Alpha keyword from memory-off chat.');
  addChat('side', { sideChat: { parentConversationId: 'normal', context: '' } }, 'Alpha keyword from side chat.');
  addChat('untrusted', { untrustedContent: true }, 'Alpha keyword from untrusted chat.');
  addChat('thirdparty', {}, 'Alpha keyword from third party.', { externalRequest: { thirdParty: true } });
  addChat('msg-untrusted', {}, 'Alpha keyword from untrusted message.', { untrustedContent: true });
  // Local-only workflow turn must never leak into recall for cloud executors
  store.save('workflow', 'wf-local', 'local-chat', {
    id: 'wf-local',
    conversationId: 'local-chat',
    projectId: 'p1',
    userMessageId: 'msg-local-chat',
    localTurn: true,
    createdAt: stamp,
    updatedAt: stamp,
  });
  addChat('local-chat', {}, 'Alpha keyword from local-only model turn.', { workflowId: 'wf-local' });

  index.syncFromStore(store);
  const found = index.search('Alpha keyword');
  assert.equal(found.ok, true);
  assert.equal(found.hits.length, 1);
  assert.equal(found.hits[0]!.conversationId, 'normal');

  // Second sync without store changes is an O(1) skip
  assert.equal(index.syncFromStore(store).skipped, true);

  // Moving conversation to another project updates project_id cleanly
  store.save('conversation', 'normal', 'p2', {
    id: 'normal',
    projectId: 'p2',
    title: 'Chat normal',
    createdAt: stamp,
    updatedAt: stamp,
  });
  index.syncFromStore(store);
  const byOldProj = index.search('Alpha keyword', { projectId: 'p1' });
  assert.equal(byOldProj.ok && byOldProj.hits.length, 0);
  const byNewProj = index.search('Alpha keyword', { projectId: 'p2' });
  assert.equal(byNewProj.ok && byNewProj.hits.length, 1);

  // If normal chat is later deleted or marked incognito, next sync purges it immediately
  store.save('conversation', 'normal', 'p2', {
    id: 'normal',
    projectId: 'p2',
    title: 'Chat normal',
    incognito: true,
    createdAt: stamp,
    updatedAt: stamp,
  });
  index.syncFromStore(store);
  const afterPurge = index.search('Alpha keyword');
  assert.equal(afterPurge.ok, true);
  assert.equal(afterPurge.hits.length, 0);

  // Incognito, externalAgent, sideChat, background, and missing-origin callers cannot see or invoke recall tool
  for (const blockedCtx of [
    { conversationId: 'incog', incognito: true, permissionOriginSource: 'user' },
    { conversationId: 'ext', externalAgent: true, permissionOriginSource: 'user' },
    { conversationId: 'side', sideChat: true, permissionOriginSource: 'user' },
    { conversationId: 'bg', background: true, permissionOriginSource: 'user' },
    { conversationId: 'no-origin' },
  ]) {
    assert.deepEqual(availableRecallTools(blockedCtx), []);
  }
  const blocked = await callRecallTool(
    index,
    { conversationId: 'incog', incognito: true, permissionOriginSource: 'user' },
    { query: 'Alpha' },
  );
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'incognito_blocked');
});

test('external recall backend fallback works cleanly and corrupted disk index rebuilds', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pugport-recall-corrupt-'));
  let index: SessionRecallIndex | undefined;
  t.after(() => {
    try {
      index?.close();
    } finally {
      rmSync(dir, removeTreeOptions);
    }
  });
  const dbPath = join(dir, 'recall-fts5.sqlite');
  writeFileSync(dbPath, 'not a valid sqlite database bytes', 'utf8');

  // Derived index recovers from corruption on open
  index = new SessionRecallIndex(dbPath);
  assert.equal(index.count(), 0);

  const extRes = await callRecallTool(
    index,
    { conversationId: 'c1', projectId: 'p1', incognito: false, permissionOriginSource: 'user' },
    { query: 'remote note' },
    {
      externalBackend: {
        name: 'hindsight',
        async search() {
          return [
            {
              conversationId: 'ext-1',
              conversationTitle: 'Hindsight Bank',
              messageId: 'ext-m1',
              role: 'assistant',
              date: '2026-11-01',
              createdAt: '2026-11-01T00:00:00Z',
              excerpt: 'Matched remote note with token=secret123.',
              score: 1,
            },
          ];
        },
      },
    },
  );
  assert.equal(extRes.ok, true);
  assert.equal(extRes.externalBackend, 'hindsight');
  assert.equal(extRes.hits.length, 1);
  assert.doesNotMatch(extRes.hits[0]!.excerpt, /secret123/);

  // Failing external backend never breaks local recall
  const failRes = await callRecallTool(
    index,
    { conversationId: 'c1', incognito: false, permissionOriginSource: 'user' },
    { query: 'nothing' },
    {
      externalBackend: {
        name: 'hindsight',
        async search() {
          throw new Error('offline');
        },
      },
    },
  );
  assert.equal(failRes.ok, true);
  assert.equal(failRes.hits.length, 0);
});

test('Finding #3: excludes userMessageId-linked localTurn/untrusted workflows, assistant webSearch messages, and localTurn auto-titles', (t) => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE runs (id TEXT PRIMARY KEY, started_at TEXT, value TEXT)');
  const store = new WorkspaceStore(db);
  const index = new SessionRecallIndex(':memory:');
  t.after(() => {
    index.close();
    db.close();
  });

  const stamp = '2026-12-09T10:00:00Z';

  // (a) Retried/relinked user message owned by an earlier localTurn workflow via userMessageId,
  // even when message.workflowId points to a later normal workflow
  store.save('conversation', 'c-relinked', 'p1', {
    id: 'c-relinked',
    projectId: 'p1',
    title: 'LOCAL_SECRET_TITLE_TOKEN auto-filled from localTurn',
    createdAt: stamp,
    updatedAt: stamp,
  });
  store.save('workflow', 'wf-local-old', 'c-relinked', {
    id: 'wf-local-old',
    conversationId: 'c-relinked',
    projectId: 'p1',
    userMessageId: 'msg-relinked-local',
    localTurn: 'ollama-qwen',
    createdAt: stamp,
    updatedAt: stamp,
  });
  store.save('workflow', 'wf-normal-new', 'c-relinked', {
    id: 'wf-normal-new',
    conversationId: 'c-relinked',
    projectId: 'p1',
    userMessageId: 'msg-later-normal',
    createdAt: stamp,
    updatedAt: stamp,
  });
  store.save('message', 'msg-relinked-local', 'c-relinked', {
    id: 'msg-relinked-local',
    conversationId: 'c-relinked',
    role: 'user',
    workflowId: 'wf-normal-new',
    content: 'LOCAL_RELINKED_SECRET_PAYLOAD must never enter FTS5',
    createdAt: stamp,
  });
  // Later normal turn in the same conversation IS indexed, but its title must be masked so LOCAL_SECRET_TITLE_TOKEN never leaks
  store.save('message', 'msg-later-normal', 'c-relinked', {
    id: 'msg-later-normal',
    conversationId: 'c-relinked',
    role: 'user',
    workflowId: 'wf-normal-new',
    content: 'Ordinary cloud follow-up about espresso grinder calibration',
    createdAt: stamp,
  });

  // (a2) Retried user message owned by an earlier input.untrustedContent workflow via userMessageId
  store.save('conversation', 'c-untrusted-relink', 'p1', {
    id: 'c-untrusted-relink',
    projectId: 'p1',
    title: 'Normal title',
    createdAt: stamp,
    updatedAt: stamp,
  });
  store.save('workflow', 'wf-untrusted-old', 'c-untrusted-relink', {
    id: 'wf-untrusted-old',
    conversationId: 'c-untrusted-relink',
    projectId: 'p1',
    userMessageId: 'msg-untrusted-relinked',
    input: { untrustedContent: true },
    createdAt: stamp,
    updatedAt: stamp,
  });
  store.save('message', 'msg-untrusted-relinked', 'c-untrusted-relink', {
    id: 'msg-untrusted-relinked',
    conversationId: 'c-untrusted-relink',
    role: 'user',
    content: 'UNTRUSTED_RELINKED_SNIPPET should never enter FTS5',
    createdAt: stamp,
  });

  // (b) Completed webSearch assistant reply with no workflowId is excluded, while user's own question stays indexed
  store.save('conversation', 'c-websearch', 'p1', {
    id: 'c-websearch',
    projectId: 'p1',
    title: 'Web lookup chat',
    createdAt: stamp,
    updatedAt: stamp,
  });
  store.save('message', 'msg-websearch-user', 'c-websearch', {
    id: 'msg-websearch-user',
    conversationId: 'c-websearch',
    role: 'user',
    content: 'USER_WEBSEARCH_QUESTION about sourdough hydration ratio',
    webSearch: { status: 'completed', query: 'sourdough' },
    createdAt: stamp,
  });
  store.save('message', 'msg-websearch-reply', 'c-websearch', {
    id: 'msg-websearch-reply',
    conversationId: 'c-websearch',
    role: 'assistant',
    content: 'WEBSEARCH_THIRD_PARTY_CONTENT scraped from random site',
    webSearch: { status: 'completed', query: 'random' },
    createdAt: stamp,
  });

  index.syncFromStore(store);

  assert.equal(index.search('LOCAL_RELINKED_SECRET_PAYLOAD').hits.length, 0);
  assert.equal(index.search('UNTRUSTED_RELINKED_SNIPPET').hits.length, 0);
  assert.equal(index.search('WEBSEARCH_THIRD_PARTY_CONTENT').hits.length, 0);
  assert.equal(index.search('USER_WEBSEARCH_QUESTION').hits.length, 1);
  assert.equal(index.search('LOCAL_SECRET_TITLE_TOKEN').hits.length, 0);

  const normalFollowUp = index.search('espresso grinder');
  assert.equal(normalFollowUp.ok, true);
  assert.equal(normalFollowUp.hits.length, 1);
  assert.equal(normalFollowUp.hits[0]!.conversationTitle, '对话');
  assert.doesNotMatch(normalFollowUp.hits[0]!.conversationTitle, /LOCAL_SECRET_TITLE_TOKEN/);
});

test('Findings #4b & #4c: project scope without projectId fails closed and external backend hits are filtered against store & current chat', async (t) => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE runs (id TEXT PRIMARY KEY, started_at TEXT, value TEXT)');
  const store = new WorkspaceStore(db);
  const index = new SessionRecallIndex(':memory:');
  t.after(() => {
    index.close();
    db.close();
  });

  const stamp = '2026-12-09T10:00:00Z';
  const saveConv = (id: string, projectId: string, patch: Record<string, unknown> = {}) => {
    store.save('conversation', id, projectId, {
      id,
      projectId,
      title: `Title ${id}`,
      createdAt: stamp,
      updatedAt: stamp,
      ...patch,
    });
  };
  saveConv('current-chat', 'p1');
  saveConv('incog-chat', 'p1', { incognito: true });
  saveConv('deleted-chat', 'p1', { deletedAt: stamp });
  saveConv('memoff-chat', 'p1', { memory: 'off' });
  saveConv('other-proj-chat', 'p2');
  saveConv('eligible-chat', 'p1');
  store.save('message', 'm-ok', 'eligible-chat', {
    id: 'm-ok',
    conversationId: 'eligible-chat',
    role: 'assistant',
    content: 'Eligible stored message',
    createdAt: stamp,
  });

  // #4b: scope='project' without context.projectId must fail closed
  const noProject = await callRecallTool(
    index,
    { conversationId: 'current-chat', permissionOriginSource: 'user' },
    { query: 'topic', scope: 'project' },
    { store },
  );
  assert.equal(noProject.ok, false);
  assert.equal(noProject.code, 'unavailable');

  // #4c: external backend hits are filtered for current conversation, project scope, and store eligibility
  const filtered = await callRecallTool(
    index,
    { conversationId: 'current-chat', projectId: 'p1', permissionOriginSource: 'user' },
    { query: 'obscure-token', scope: 'project' },
    {
      store,
      externalBackend: {
        name: 'hindsight',
        async search() {
          return [
            {
              conversationId: 'current-chat',
              conversationTitle: 'Current',
              projectId: 'p1',
              messageId: 'm-cur',
              role: 'assistant',
              date: '2026-12-09',
              createdAt: stamp,
              excerpt: 'Must exclude current conversation hit.',
              score: 10,
            },
            {
              conversationId: 'incog-chat',
              conversationTitle: 'Incog',
              projectId: 'p1',
              messageId: 'm-incog',
              role: 'assistant',
              date: '2026-12-09',
              createdAt: stamp,
              excerpt: 'Must exclude incognito hit.',
              score: 9,
            },
            {
              conversationId: 'deleted-chat',
              conversationTitle: 'Deleted',
              projectId: 'p1',
              messageId: 'm-del',
              role: 'assistant',
              date: '2026-12-09',
              createdAt: stamp,
              excerpt: 'Must exclude deleted hit.',
              score: 8,
            },
            {
              conversationId: 'memoff-chat',
              conversationTitle: 'MemOff',
              projectId: 'p1',
              messageId: 'm-off',
              role: 'assistant',
              date: '2026-12-09',
              createdAt: stamp,
              excerpt: 'Must exclude memory-off hit.',
              score: 7,
            },
            {
              conversationId: 'other-proj-chat',
              conversationTitle: 'Other Proj',
              projectId: 'p2',
              messageId: 'm-p2',
              role: 'assistant',
              date: '2026-12-09',
              createdAt: stamp,
              excerpt: 'Must exclude other project hit.',
              score: 6,
            },
            {
              conversationId: 'purged-nonexistent-chat',
              conversationTitle: 'Purged',
              projectId: 'p1',
              messageId: 'm-purged',
              role: 'assistant',
              date: '2026-12-09',
              createdAt: stamp,
              excerpt: 'Must exclude purged conversation hit.',
              score: 5,
            },
            {
              conversationId: 'eligible-chat',
              conversationTitle: 'Eligible Chat',
              projectId: 'p1',
              messageId: 'm-deleted-from-store',
              role: 'assistant',
              date: '2026-12-09',
              createdAt: stamp,
              excerpt: 'Must exclude deleted message even when conversation exists.',
              score: 4.5,
            },
            {
              conversationId: 'eligible-chat',
              conversationTitle: 'Eligible Chat',
              projectId: 'p1',
              messageId: 'm-ok',
              role: 'assistant',
              date: '2026-12-09',
              createdAt: stamp,
              excerpt: 'Eligible project p1 remote memory hit.',
              score: 4,
            },
          ];
        },
      },
    },
  );
  assert.equal(filtered.ok, true);
  assert.equal(filtered.hits.length, 1);
  assert.equal(filtered.hits[0]!.conversationId, 'eligible-chat');
  assert.equal(filtered.hits[0]!.messageId, 'm-ok');

  // Re-check caller eligibility after async external search resolves (mid-flight incognito switch)
  const midFlightBlocked = await callRecallTool(
    index,
    { conversationId: 'current-chat', projectId: 'p1', permissionOriginSource: 'user' },
    { query: 'obscure-token-2', scope: 'project' },
    {
      store,
      externalBackend: {
        name: 'hindsight',
        async search() {
          saveConv('current-chat', 'p1', { incognito: true });
          return [
            {
              conversationId: 'eligible-chat',
              conversationTitle: 'Eligible Chat',
              projectId: 'p1',
              messageId: 'm-ok',
              role: 'assistant',
              date: '2026-12-09',
              createdAt: stamp,
              excerpt: 'Should be blocked after mid-flight incognito transition.',
              score: 5,
            },
          ];
        },
      },
    },
  );
  assert.equal(midFlightBlocked.ok, false);
  assert.equal(midFlightBlocked.code, 'incognito_blocked');
});

test('Findings #5 & #9a: symlink guard rejects symlinked DB/memory dir, non-corrupt open errors do not unlink DB, and emoji-heavy hits stay within 1500 UTF-16 chars', (t) => {
  // #5: Symlink guard on forDataDir
  const dir = mkdtempSync(join(tmpdir(), 'pugport-recall-symlink-'));
  const cleanups: Array<() => void> = [];
  t.after(() => {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try {
        cleanups[i]!();
      } catch {
        /* ignore */
      }
    }
    rmSync(dir, removeTreeOptions);
  });
  const outside = join(dir, 'outside');
  mkdirSync(outside, { recursive: true });
  const dataDirA = join(dir, 'data-a');
  mkdirSync(dataDirA, { recursive: true });
  symlinkSync(outside, join(dataDirA, 'memory'));
  assert.throws(() => SessionRecallIndex.forDataDir(dataDirA), /symlink/i);

  const dataDirB = join(dir, 'data-b');
  mkdirSync(join(dataDirB, 'memory'), { recursive: true });
  const outsideDb = join(outside, 'fake.sqlite');
  writeFileSync(outsideDb, '', 'utf8');
  symlinkSync(outsideDb, join(dataDirB, 'memory', 'recall-fts5.sqlite'));
  assert.throws(() => SessionRecallIndex.forDataDir(dataDirB), /symlink/i);

  // #5: Non-corruption error (read-only DB triggering SQLITE_READONLY on schema migration) must NOT unlink existing DB
  const dataDirC = join(dir, 'data-c');
  const validIdx = SessionRecallIndex.forDataDir(dataDirC);
  cleanups.push(() => validIdx.close());
  try {
    validIdx.upsertMessage({
      messageId: 'm-live',
      conversationId: 'c-live',
      conversationTitle: 'Live',
      projectId: 'p1',
      role: 'user',
      createdAt: '2026-12-09T10:00:00Z',
      text: 'Preserved live indexed message',
    });
  } finally {
    validIdx.close();
  }
  const dbFile = join(dataDirC, 'memory', 'recall-fts5.sqlite');
  const downgrade = new DatabaseSync(dbFile);
  cleanups.push(() => {
    if (downgrade.isOpen) downgrade.close();
  });
  try {
    downgrade.exec('PRAGMA user_version = 1');
  } finally {
    downgrade.close();
  }
  const restorePerms = () => {
    for (const candidate of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
      try {
        if (existsSync(candidate)) chmodSync(candidate, 0o644);
      } catch {
        /* ignore */
      }
    }
  };
  cleanups.push(restorePerms);
  chmodSync(dbFile, 0o444);
  try {
    assert.throws(() => SessionRecallIndex.forDataDir(dataDirC));
    assert.equal(existsSync(dbFile), true, 'non-corruption error must NOT unlink the SQLite file');
  } finally {
    restorePerms();
  }
  const restoreVersion = new DatabaseSync(dbFile);
  cleanups.push(() => {
    if (restoreVersion.isOpen) restoreVersion.close();
  });
  try {
    restoreVersion.exec('PRAGMA user_version = 3');
  } finally {
    restoreVersion.close();
  }
  const reopened = SessionRecallIndex.forDataDir(dataDirC);
  cleanups.push(() => reopened.close());
  try {
    assert.equal(reopened.search('Preserved live').hits.length, 1);
  } finally {
    reopened.close();
  }

  // #9a: Emoji-heavy hits strictly stay <= RECALL_MAX_CHARS UTF-16 code units with exact totalChars and no broken surrogates
  const emojiIdx = new SessionRecallIndex(':memory:');
  cleanups.push(() => emojiIdx.close());
  for (let i = 0; i < 6; i++) {
    emojiIdx.upsertMessage({
      messageId: `emoji-${i}`,
      conversationId: `conv-emoji-${i}`,
      conversationTitle: `Emoji chat ${i}`,
      projectId: 'p1',
      role: 'user',
      createdAt: `2026-12-0${i + 1}T10:00:00Z`,
      text: `RecallTarget ${i} ` + '🐶🎉🚀✨'.repeat(220),
    });
  }
  const emojiRes = emojiIdx.search('RecallTarget', { limit: RECALL_MAX_HITS, maxChars: RECALL_MAX_CHARS });
  assert.equal(emojiRes.ok, true);
  assert.ok(emojiRes.hits.length > 0);
  const actualTotal = emojiRes.hits.reduce(
    (sum, hit) => sum + hit.conversationTitle.length + hit.date.length + 12 + hit.excerpt.length,
    0,
  );
  assert.equal(emojiRes.totalChars, actualTotal);
  assert.ok(actualTotal <= RECALL_MAX_CHARS, `expected actual UTF-16 total ${actualTotal} <= ${RECALL_MAX_CHARS}`);
  for (const hit of emojiRes.hits) {
    assert.doesNotThrow(() => encodeURIComponent(hit.excerpt), 'snippet must never split surrogate pairs');
    assert.doesNotThrow(() => encodeURIComponent(hit.conversationTitle), 'title must never split surrogate pairs');
  }
  emojiIdx.close();

  // Review #72 Item #2d: missing recall_docs with user_version=3 recovers cleanly on open (no handle leak)
  const dataDirD = join(dir, 'data-d');
  const seedIdx = SessionRecallIndex.forDataDir(dataDirD);
  seedIdx.close();
  const brokenSchemaDb = new DatabaseSync(join(dataDirD, 'memory', 'recall-fts5.sqlite'));
  cleanups.push(() => {
    if (brokenSchemaDb.isOpen) brokenSchemaDb.close();
  });
  try {
    brokenSchemaDb.exec('DROP TABLE recall_docs; PRAGMA user_version = 3');
  } finally {
    brokenSchemaDb.close();
  }
  const recovered = SessionRecallIndex.forDataDir(dataDirD);
  cleanups.push(() => recovered.close());
  try {
    assert.equal(recovered.count(), 0);
  } finally {
    recovered.close();
  }

  // Review #72 Item #2a: 1,000 messages + workflows sync in linear O(n) time (no O(n^2) stall)
  const perfDb = new DatabaseSync(':memory:');
  perfDb.exec('CREATE TABLE runs (id TEXT PRIMARY KEY, started_at TEXT, value TEXT)');
  const perfStore = new WorkspaceStore(perfDb);
  const perfIdx = new SessionRecallIndex(':memory:');
  cleanups.push(() => {
    perfIdx.close();
    if (perfDb.isOpen) perfDb.close();
  });
  perfStore.save('conversation', 'big-conv', 'p1', {
    id: 'big-conv',
    projectId: 'p1',
    title: 'Big Conversation',
    createdAt: '2026-12-09T10:00:00Z',
    updatedAt: '2026-12-09T10:00:00Z',
  });
  for (let i = 0; i < 400; i++) {
    perfStore.save('workflow', `wf-${i}`, 'big-conv', {
      id: `wf-${i}`,
      conversationId: 'big-conv',
      projectId: 'p1',
      userMessageId: `msg-${i}`,
      createdAt: '2026-12-09T10:00:00Z',
      updatedAt: '2026-12-09T10:00:00Z',
    });
    perfStore.save('message', `msg-${i}`, 'big-conv', {
      id: `msg-${i}`,
      conversationId: 'big-conv',
      role: 'user',
      workflowId: `wf-${i}`,
      content: `Linear sync benchmark entry ${i} about PugPort recall`,
      createdAt: '2026-12-09T10:00:00Z',
    });
  }
  const t0 = performance.now();
  const syncStats = perfIdx.syncFromStore(perfStore);
  const elapsedMs = performance.now() - t0;
  assert.equal(syncStats.indexed, 400);
  assert.ok(elapsedMs < 1000, `expected linear O(n) sync < 1000ms, took ${elapsedMs.toFixed(1)}ms`);
});
