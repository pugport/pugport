import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  t.after(() => rmSync(dir, removeTreeOptions));
  const dbPath = join(dir, 'recall-fts5.sqlite');
  writeFileSync(dbPath, 'not a valid sqlite database bytes', 'utf8');

  // Derived index recovers from corruption on open
  const index = new SessionRecallIndex(dbPath);
  t.after(() => index.close());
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
