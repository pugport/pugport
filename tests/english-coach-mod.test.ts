import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { packMod } from '../scripts/pack-mod.ts';
import { validateModFile } from '../scripts/validate-mod.ts';
import { ModStorage } from '../src/server/mod-storage.ts';
import { MOD_CSS_MAX_BYTES, MOD_HTML_MAX_BYTES, MOD_JS_MAX_BYTES } from '../src/shared/mods-manifest.ts';
import { isModBridgePayloadBounded } from '../src/ui/mods/mod-host-bridge.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

const dir = 'docs/examples/mods/english-coach';
const source = await readFile(join(dir, 'ui', 'main.js'), 'utf8');

/** Runs the packaged script in a fresh realm without DOM, exactly as authors ship it. */
function core() {
  const sandbox = createContext({ setTimeout, clearTimeout, crypto: globalThis.crypto, console });
  runInContext(source, sandbox);
  return sandbox.EnglishCoachCore;
}

// Values from the vm realm have other prototypes; compare them as plain JSON.
const same = (actual: unknown, expected: unknown, message?: string) =>
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected, message);
const flush = () => new Promise((resolve) => setImmediate(resolve));

type Listener = (data: any) => void;
/** A synthetic window.pugport backed by the real ModStorage, with recorded calls. */
function fakeApi(
  options: {
    storage?: ModStorage;
    model?: (prompt: string, format?: string) => { status: string; text?: string; error?: string } | Error;
    speak?: boolean | ((input: any) => Promise<unknown>);
    voiceStatus?: any;
    messages?: { id: string; role: string; content: string; createdAt: string }[];
  } = {},
) {
  const storage = options.storage ?? new ModStorage(new DatabaseSync(':memory:'));
  const listeners = new Map<string, Set<Listener>>();
  const calls: { method: string; input: any }[] = [];
  let runs = 0;
  let revision = 0;
  let values: Record<string, string> = {};
  const record = (method: string, input?: any) => calls.push({ method, input });
  const emit = (name: string, data: any) => listeners.get(name)?.forEach((fn) => fn(data));
  const api: any = {
    host: { info: async () => ({ theme: 'light', tokens: {} }) },
    state: {
      get: async () => ({ revision, values }),
      set: async ({ values: patch, expectedRevision }: any) => {
        record('state.set', patch);
        if (expectedRevision !== revision) throw Object.assign(new Error('conflict'), { code: 'E_CONFLICT' });
        values = { ...values, ...patch };
        return { revision: ++revision, values };
      },
    },
    storage: {
      get: async ({ collection, keys }: any) => ({ items: storage.get('example.english-coach', collection, keys) }),
      put: async ({ collection, items }: any) => {
        record('storage.put', { collection, keys: items.map((i: any) => i.key) });
        return storage.put('example.english-coach', collection, items);
      },
      delete: async ({ collection, keys }: any) => storage.delete('example.english-coach', collection, keys),
      list: async (input: any) => {
        record('storage.list', input);
        const page = storage.list('example.english-coach', input);
        assert.ok(isModBridgePayloadBounded(page), 'every storage page fits the bridge');
        return page;
      },
    },
    model: {
      run: async ({ prompt, format }: any) => {
        record('model.run', { prompt, format });
        const outcome = options.model?.(prompt, format) ?? { status: 'completed', text: '{}' };
        if (outcome instanceof Error) throw outcome;
        const runId = `run-${++runs}`;
        queueMicrotask(() => emit('model', { runId, ...outcome }));
        return { runId };
      },
      cancel: async () => ({}),
    },
    messages: { list: async (input: any) => (record('messages.list', input), options.messages ?? []) },
    composer: { insert: async (input: any) => (record('composer.insert', input), {}) },
    ui: {
      chat: async (input: any) => (record('ui.chat', input), {}),
      notify: async () => ({}),
      setDirty: async () => ({}),
      ...(options.speak === false
        ? {}
        : {
            speak:
              typeof options.speak === 'function'
                ? options.speak
                : async (input: any) => (record('ui.speak', input), {}),
          }),
    },
    voice: {
      status: async () =>
        options.voiceStatus ?? { provider: 'local', available: true, gptLive: { available: false, reason: 'no-card' } },
      start: async (input: any) => {
        record('voice.start', input);
        return {
          sessionId: 's1',
          provider: input.provider,
          say: async () => ({}),
          instruct: async () => ({}),
          interrupt: async () => ({}),
          stop: async () => ({}),
          on: () => () => undefined,
        };
      },
    },
    on: (name: string, fn: Listener) => {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(fn);
      return () => listeners.get(name)!.delete(fn);
    },
  };
  return { api, calls, emit, storage, methods: () => calls.map((c) => c.method) };
}

test('english-coach packs and validates with zero warnings, exact permissions and size budgets', async (t) => {
  const out = await mkdtemp(join(tmpdir(), 'english-coach-'));
  t.after(() => rm(out, removeTreeOptions));
  const packed = await packMod(dir, { out: join(out, 'english-coach.json') });
  same(packed.warnings, []);
  const validated = await validateModFile(packed.path);
  assert.equal(validated.ok, true, validated.issues.join('\n'));
  same(validated.warnings, []);
  const manifest = packed.manifest;
  assert.equal(manifest.schemaVersion, 2);
  if (manifest.schemaVersion !== 2) return;
  assert.equal(manifest.id, 'example.english-coach');
  same(manifest.permissions, ['data:store', 'model:run', 'voice:session', 'chat:read', 'composer:draft']);
  same(manifest.contributions, { mainView: { kind: 'web', entry: 'main' } });
  const entry = manifest.ui!.entries.main!;
  // Well inside the host's per-entry limits (and Fable's HTML 8 KiB / CSS 12 KiB targets).
  assert.ok(Buffer.byteLength(entry.html) <= 8 * 1024 && Buffer.byteLength(entry.html) < MOD_HTML_MAX_BYTES * 0.85);
  assert.ok(Buffer.byteLength(entry.css!) <= 12 * 1024 && Buffer.byteLength(entry.css!) < MOD_CSS_MAX_BYTES * 0.85);
  assert.ok(Buffer.byteLength(entry.js!) < MOD_JS_MAX_BYTES * 0.5);
  assert.ok(packed.bytes < 256 * 1024);
});

test('english-coach ships no network, HTML-string or eval sinks and no inline handlers', async () => {
  const html = await readFile(join(dir, 'ui', 'main.html'), 'utf8');
  const css = await readFile(join(dir, 'ui', 'main.css'), 'utf8');
  for (const [name, text] of [
    ['main.js', source],
    ['main.html', html],
    ['main.css', css],
  ] as const) {
    assert.doesNotMatch(
      text,
      /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|\beval\s*\(|new Function|https?:\/\//,
      name,
    );
  }
  assert.doesNotMatch(html, /\son[a-z]+\s*=|<script|<style/i);
  // Drafts only ever come from click handlers; nothing calls composer.insert while loading.
  assert.equal((source.match(/composer\.insert/g) ?? []).length, 1);
});

test('simplified SM-2 schedules three ratings with ease floor and 180-day cap', () => {
  const C = core();
  const today = '2026-12-09';
  const base = C.createCard({ term: 'follow up', meaningZh: '跟进', example: 'I will follow up tomorrow.' }, today);
  assert.equal(base.cloze, 'I will ____ tomorrow.');
  same([base.reps, base.interval, base.ease, base.dueOn], [0, 0, 2.5, today]);
  const first = C.scheduleCard(base, 'remembered', today);
  same([first.reps, first.interval, first.dueOn], [1, 1, '2026-12-10']);
  const second = C.scheduleCard(first, 'remembered', '2026-12-10');
  same([second.reps, second.interval, second.dueOn], [2, 3, '2026-12-13']);
  const third = C.scheduleCard(second, 'remembered', '2026-12-13');
  same([third.interval, third.ease], [8, 2.5]);
  const fuzzy = C.scheduleCard(third, 'fuzzy', '2026-12-21');
  same([fuzzy.interval, fuzzy.ease, fuzzy.reps], [10, 2.35, 4]);
  const forgot = C.scheduleCard(fuzzy, 'forgot', '2026-12-31');
  same([forgot.interval, forgot.reps, forgot.lapses, forgot.ease, forgot.dueOn], [1, 0, 1, 2.15, '2027-01-01']);
  let floor = forgot;
  for (let i = 0; i < 10; i++) floor = C.scheduleCard(floor, 'forgot', today);
  assert.equal(floor.ease, 1.3);
  const capped = C.scheduleCard({ ...third, interval: 150, ease: 2.5, reps: 5 }, 'remembered', today);
  assert.equal(capped.interval, 180);
  assert.equal(base.reps, 0, 'scheduling never mutates its input');
  assert.throws(() => C.scheduleCard(base, 'easy', today), /Unknown rating/);
});

test('daily queue orders due cards, caps new cards and total, and recall checks forgive case and punctuation', () => {
  const C = core();
  const today = '2026-12-09';
  const card = (id: string, extra: object) => ({ id, term: id, createdAt: '2026-12-01', ...extra });
  const cards = [
    card('late', { reps: 2, dueOn: '2026-12-08', lapses: 0 }),
    card('lapsed', { reps: 1, dueOn: '2026-12-08', lapses: 3 }),
    card('future', { reps: 1, dueOn: '2026-12-20' }),
    ...Array.from({ length: 8 }, (_, i) => card(`new${i}`, { reps: 0, dueOn: today })),
  ];
  const queue = C.buildDailyQueue(cards, today, { reviewLimit: 20, newLimit: 5 });
  same(
    queue.map((c: any) => c.id),
    ['lapsed', 'late', 'new0', 'new1', 'new2', 'new3', 'new4'],
  );
  assert.equal(C.buildDailyQueue(cards, today, { reviewLimit: 3, newLimit: 5 }).length, 3);
  assert.equal(C.checkRecallAnswer('Follow-Up!', 'follow up'), 'remembered');
  assert.equal(C.checkRecallAnswer('I’m on it', "I'm on it"), 'remembered');
  assert.equal(C.checkRecallAnswer('folow up', 'follow up'), 'fuzzy');
  assert.equal(C.checkRecallAnswer('something else', 'follow up'), 'forgot');
  assert.equal(C.checkRecallAnswer('', 'follow up'), 'forgot');
});

test('model replies are parsed per item: fences, broken JSON, bad items and quote drift', () => {
  const C = core();
  assert.equal(C.extractJson('not json at all'), null);
  assert.equal(C.extractJson('{"rewrite": "oops"'), null);
  same(C.extractJson('Sure!\n```json\n{"a":1}\n```\nThanks'), { a: 1 });
  const draft = 'Hi team, I want to ask about the deadline of the report.';
  const raw = `\`\`\`json
{"rewrite":"Hi team, quick question about the report deadline.","items":[
 {"from":"I want to ask about","to":"quick question about","why":"More natural in chat"},
 {"from":"the deadline of the report","to":"the report deadline","why":"Noun stacking"},
 {"from":"  “the deadline   of the report” ","to":"the report's deadline","why":"Quote drift is normalized"},
 {"from":"something the learner never wrote","to":"x","why":"unmatched but kept"},
 {"to":"missing from"},
 {"from":"bad","to":42},
 {"from":"six","to":"6"},{"from":"seven","to":"7"}
]}
\`\`\``;
  const parsed = C.parseRewriteResponse(raw, draft);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.items.length, 5, 'at most five items; malformed ones are dropped individually');
  same(
    parsed.items.map((i: any) => i.matched),
    [true, true, true, false, false],
  );
  assert.equal(C.parseRewriteResponse('{"rewrite":', draft).ok, false);
  const feedback = C.parseSpeakingFeedback(
    '{"summary":"Nice!","items":[{"said":"I very like it","better":"I really like it","why":"very + verb"},null,{"from":"a"},{"from":"b","to":"c"},{"from":"d","to":"e"},{"from":"f","to":"g"}]}',
  );
  assert.equal(feedback.items.length, 3);
  same(feedback.items[0], { from: 'I very like it', to: 'I really like it', why: 'very + verb' });
  const pulled = C.parseChatCandidates(
    '[{"term":"circle back","kind":"phrase"},{"term":"Circle back"},{"nope":1},{"term":"heads-up"}]',
  );
  same(
    pulled.items.map((i: any) => i.term),
    ['circle back', 'heads-up'],
  );
  same(C.parseEnrichResult('{"meaningZh":"提醒","kind":"word","register":"casual","stress":"HEADS·up"}'), {
    meaningZh: '提醒',
    stress: 'HEADS·up',
    kind: 'word',
    register: 'casual',
  });
  assert.equal(C.parseEnrichResult('[]'), null);
  for (const sc of C.SCENARIOS)
    assert.doesNotMatch(`${sc.title} ${sc.role} ${sc.goal} ${sc.opener}`, /Toronto|TTC|Pearson|Ontario/);
});

test('1,000 cards load completely across byte-bounded cursor pages, and saves are idempotent upserts', async () => {
  const C = core();
  const f = fakeApi();
  const items = Array.from({ length: 1000 }, (_, i) => {
    const card = C.createCard(
      { id: `c${String(i).padStart(4, '0')}`, term: `term ${i}`, note: '"'.repeat(200) },
      '2026-12-09',
    );
    return { key: C.cardKey(card.id), value: JSON.stringify(card) };
  });
  for (let i = 0; i < items.length; i += 500) f.storage.put('example.english-coach', 'cards', items.slice(i, i + 500));
  const ctl = C.createCoachController(f.api, { now: () => new Date(2026, 11, 9, 9) });
  await ctl.start();
  assert.equal(ctl.cards().length, 1000);
  const pages = f.calls.filter((c) => c.method === 'storage.list');
  assert.ok(pages.length >= 5, `paged ${pages.length} times`);
  assert.ok(pages.every((p) => p.input.collection === 'cards' && p.input.prefix === 'card:'));
  // Saving the same expression twice keeps one card.
  const saved = await ctl.saveCard({ term: 'Heads-up', meaningZh: '提醒' });
  assert.equal(saved.term, 'Heads-up');
  assert.equal(await ctl.saveCard({ term: 'heads up' }), null);
  assert.match(ctl.getState().status.text, /already in your Notebook/);
  assert.equal(f.storage.usage('example.english-coach').collections.find((c) => c.name === 'cards')!.items, 1001);
  ctl.destroy();
});

test('review flow re-queues a forgotten card this session and schedules it for tomorrow', async () => {
  const C = core();
  const f = fakeApi();
  const ctl = C.createCoachController(f.api, { now: () => new Date(2026, 11, 9, 9) });
  await ctl.start();
  await ctl.saveCard({ term: 'circle back', meaningZh: '回头再谈', example: "Let's circle back on this later." });
  await ctl.saveCard({ term: 'heads-up', meaningZh: '提醒', example: 'Thanks for the heads-up.' });
  ctl.startReview();
  const firstId = ctl.currentCard().id;
  assert.equal(ctl.checkAnswer('nope'), 'forgot');
  await ctl.rate('forgot');
  const state = ctl.getState();
  assert.ok(state.review.queue.slice(state.review.index).includes(firstId), 'forgotten card returns this session');
  assert.equal(ctl.getCard(firstId).dueOn, '2026-12-10');
  while (ctl.getState().review) {
    ctl.checkAnswer(ctl.currentCard().term);
    await ctl.rate('remembered');
  }
  assert.equal(ctl.getState().daily.reviewDone, true);
  assert.match(ctl.getState().status.text, /Review done/);
  ctl.destroy();
});

test('without model:run, manual cards, review and pronunciation still work and AI Fill saves as typed', async () => {
  const C = core();
  const permission = Object.assign(new Error('Permission is not declared.'), { code: 'E_PERMISSION' });
  const f = fakeApi({ model: () => permission });
  const ctl = C.createCoachController(f.api, { now: () => new Date(2026, 11, 9, 9) });
  await ctl.start();
  const filled = await ctl.aiFill({ term: 'touch base', meaningZh: '联系一下' });
  assert.equal(filled.saved.term, 'touch base');
  assert.match(ctl.getState().status.text, /saved as typed/);
  assert.equal(ctl.getState().status.action, '', 'no pointless retry for a permission the user declined');
  ctl.startReview();
  assert.equal(ctl.currentCard().term, 'touch base');
  assert.equal(await ctl.speak('touch base', true), true);
  same(f.calls.find((c) => c.method === 'ui.speak')!.input, { text: 'touch base', language: 'en-US', rate: 0.75 });
  await ctl.polish('I want ask a question.', 'email');
  assert.match(ctl.getState().status.text, /AI is off for this Mod/);
  assert.equal(f.methods().includes('voice.start'), false, 'pronunciation never opens a voice session');
  ctl.destroy();
});

test('speaker hides when the host lacks ui.speak or reports it unavailable', async () => {
  const C = core();
  const none = C.createCoachController(fakeApi({ speak: false }).api);
  assert.equal(none.getState().speaker, false);
  const unavailable = Object.assign(new Error('Mod is unavailable.'), { code: 'E_UNAVAILABLE' });
  const f = fakeApi({ speak: async () => Promise.reject(unavailable) });
  const ctl = C.createCoachController(f.api, { now: () => new Date(2026, 11, 9, 9) });
  await ctl.start();
  assert.equal(ctl.getState().speaker, true);
  assert.equal(await ctl.speak('hello'), false);
  assert.equal(ctl.getState().speaker, false);
  ctl.destroy();
});

test('speaking defaults to text roleplay, never upgrades to GPT Live, and caps paid sessions', async () => {
  const C = core();
  const f = fakeApi({
    voiceStatus: { provider: 'gpt-live', available: true, gptLive: { available: true } },
    model: (prompt) =>
      prompt.includes('up to 3 corrections')
        ? {
            status: 'completed',
            text: '{"summary":"Good job","items":[{"from":"I finish it yesterday","to":"I finished it yesterday","why":"past tense"}]}',
          }
        : { status: 'completed', text: 'Partner: Great, and what is next?' },
  });
  const ctl = C.createCoachController(f.api, { now: () => new Date(2026, 11, 9, 9) });
  await ctl.start();
  await flush();
  assert.equal(ctl.getState().prefs.mode, 'text');
  same(
    ctl.speakModes().map((m: any) => [m.id, m.available]),
    [
      ['text', true],
      ['local', true],
      ['gpt-live', true],
    ],
  );
  await ctl.startSpeaking();
  assert.equal(f.methods().includes('voice.start'), false, 'text roleplay opens no microphone');
  assert.equal(await ctl.sendRoleplay('I finish it yesterday'), true);
  const turns = ctl.getState().speak.turns;
  same(turns.at(-1), { role: 'assistant', text: 'Great, and what is next?' });
  await flush(); // state writes are serialized; let the queue drain
  assert.ok(f.calls.some((c) => c.method === 'state.set' && c.input.activeSession.includes('I finish it yesterday')));
  await ctl.endSpeaking();
  same(ctl.getState().feedback.items[0].to, 'I finished it yesterday');
  await ctl.saveFeedback(0);
  assert.equal(ctl.cards()[0].kind, 'mistake');
  // GPT Live only when the learner picks it, always with time and money caps.
  ctl.setPrefs({ mode: 'gpt-live', duration: 5 });
  await ctl.startSpeaking();
  same(
    (({ provider, maxMinutes, maxCostUsd }) => ({ provider, maxMinutes, maxCostUsd }))(
      f.calls.find((c) => c.method === 'voice.start')!.input,
    ),
    { provider: 'gpt-live', maxMinutes: 5, maxCostUsd: 0.25 },
  );
  ctl.destroy();
});

test('a hidden roleplay can be resumed; chat bridge drafts only on request and never sends', async () => {
  const C = core();
  const f = fakeApi({
    messages: [
      { id: 'm1', role: 'user', content: 'Can you give me a heads-up before the release?', createdAt: 'x' },
      {
        id: 'm2',
        role: 'assistant',
        content: '<img src=x onerror=alert(1)> Sure, I will circle back.',
        createdAt: 'y',
      },
    ],
    model: () => ({
      status: 'completed',
      text: '{"items":[{"term":"<img src=x onerror=alert(1)>","kind":"phrase"},{"term":"circle back","kind":"phrase"}]}',
    }),
  });
  const ctl = C.createCoachController(f.api, { now: () => new Date(2026, 11, 9, 9) });
  await ctl.start();
  assert.equal(f.methods().includes('composer.insert'), false);
  await ctl.startSpeaking();
  f.emit('visibility', { visible: false });
  assert.equal(ctl.getState().speak, null);
  assert.ok(ctl.getState().resume, 'returning offers "Resume last session"');
  f.emit('visibility', { visible: true });
  await ctl.resumeSession();
  assert.ok(ctl.getState().speak);
  await ctl.pullFromChat();
  same(f.calls.find((c) => c.method === 'messages.list')!.input, { limit: 30 });
  assert.equal(ctl.getState().pull.items.length, 2);
  assert.equal(await ctl.savePulled([0, 1]), 2);
  // Hostile model text is stored as plain data; the view renders it with textContent only.
  assert.ok(ctl.cards().some((c: any) => c.term === '<img src=x onerror=alert(1)>'));
  await ctl.askInChat(ctl.cards()[0].id);
  same(
    f.methods().filter((m) => m === 'composer.insert' || m === 'ui.chat'),
    ['composer.insert', 'ui.chat'],
  );
  assert.equal(f.calls.find((c) => c.method === 'composer.insert')!.input.mode, 'append');
  ctl.destroy();
});

test('detaching stops voice and pending model work and refuses further writes', async () => {
  const C = core();
  let release!: () => void;
  const f = fakeApi({ model: () => ({ status: 'completed', text: '{}' }) });
  f.api.model.run = async () => {
    await new Promise<void>((resolve) => (release = resolve));
    return { runId: 'never-settles' };
  };
  const ctl = C.createCoachController(f.api, { now: () => new Date(2026, 11, 9, 9) });
  await ctl.start();
  const polishing = ctl.polish('Hello team', 'slack');
  f.emit('detached', {});
  release();
  assert.equal(await polishing, null);
  assert.equal(ctl.getState().attached, false);
  assert.match(ctl.getState().status.text, /removed from this chat/);
  const writes = f.calls.filter((c) => c.method === 'storage.put').length;
  assert.equal(await ctl.saveCard({ term: 'late write' }), null);
  assert.equal(f.calls.filter((c) => c.method === 'storage.put').length, writes);
  ctl.destroy();
});
