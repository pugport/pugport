import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ConversationModes } from '../src/server/conversation-modes.ts';
import { ModReminders } from '../src/server/mod-reminders.ts';
import { WorkspaceStore } from '../src/server/workspace-store.ts';
import { modReminderSchema, reminderDate, reminderDue, type ModReminderRecord } from '../src/shared/mod-reminders.ts';
import { modPermissionsToApprove, type ModManifestV2, type ModPermission } from '../src/shared/mods-manifest.ts';
import type { Conversation } from '../src/shared/types.ts';
import { uiBundle, uiHarness } from './helpers/ui-harness.ts';

const schedule = { time: '19:30', text: 'Time to practise.' };
function fixture(permissions: ModPermission[] = ['reminder:set']) {
  const db = new DatabaseSync(':memory:');
  const store = new WorkspaceStore(db, { recoverInterrupted: false });
  for (const id of ['one', 'two'])
    store.save('conversation', id, 'project', {
      id,
      projectId: 'project',
      title: id,
      createdAt: '',
      updatedAt: '',
    } satisfies Conversation);
  const modes = new ConversationModes({
    store,
    requireConversation: (id) => store.get<Conversation>('conversation', id)!,
    modeSwitchBarrier: () => undefined,
    notify() {},
  });
  const manifest: ModManifestV2 = {
    schemaVersion: 2,
    id: 'test.reminder',
    version: '1.0.0',
    title: 'Practice',
    description: 'Synthetic',
    permissions,
  };
  modes.import(manifest);
  modes.install(manifest.id, manifest.version);
  for (const id of ['one', 'two']) modes.bind(id, { modeId: manifest.id });
  const instance = (id = 'one') => modes.view(id).binding!.instanceId;
  const set = (reminder: unknown = schedule, id = 'one') =>
    modes.reminders.set(id, { instanceId: instance(id), reminder });
  return { db, store, modes, reminders: modes.reminders, manifest, instance, set };
}

test('reminder schema bounds time, days and plain text', () => {
  assert.deepEqual(modReminderSchema.parse(schedule), { ...schedule, days: [0, 1, 2, 3, 4, 5, 6] });
  for (const time of ['9:30', '24:00', '12:60', '00:00:00', '', '19:30\n'])
    assert.equal(modReminderSchema.safeParse({ ...schedule, time }).success, false, time);
  for (const days of [[], [0, 0], [-1], [7], [1.5], ['1'], [0, 1, 2, 3, 4, 5, 6, 0], null])
    assert.equal(modReminderSchema.safeParse({ ...schedule, days }).success, false);
  for (const text of ['', '  ', 'x'.repeat(201)])
    assert.equal(modReminderSchema.safeParse({ ...schedule, text }).success, false);
  assert.equal(modReminderSchema.parse({ ...schedule, text: '<b>Plain text</b>' }).text, '<b>Plain text</b>');
});

test('reminders are declared without approval and backend rejects undeclared and stale bindings', () => {
  assert.deepEqual(modPermissionsToApprove(['reminder:set']), []);
  assert.deepEqual(modPermissionsToApprove(['reminder:set'], { permissions: [], approved: [] }), []);
  const f = fixture([]);
  try {
    assert.throws(() => f.set(), { code: 'E_PERMISSION' });
    assert.throws(() => f.reminders.get('one', { instanceId: f.instance() }), { code: 'E_PERMISSION' });
    assert.throws(() => f.reminders.claim('one', { instanceId: f.instance(), date: '2026-12-01' }), {
      code: 'E_PERMISSION',
    });
    assert.throws(() => f.reminders.get('one', { instanceId: f.instance('two') }), { code: 'E_UNAVAILABLE' });
  } finally {
    f.db.close();
  }
});

test('set/get/replace/clear are scoped to a chat and survive service recreation', () => {
  const f = fixture();
  try {
    const request = { instanceId: f.instance() };
    assert.deepEqual(f.reminders.get('one', request), { reminder: null });
    assert.deepEqual(f.set(), {});
    assert.deepEqual(new ModReminders(f.store, f.modes).get('one', request), {
      reminder: { ...schedule, days: [0, 1, 2, 3, 4, 5, 6] },
    });
    assert.deepEqual(f.reminders.get('two', { instanceId: f.instance('two') }), { reminder: null });
    f.set({ time: '08:15', days: [1, 5], text: 'New reminder' });
    assert.equal(f.reminders.list().length, 1);
    assert.deepEqual(f.reminders.get('one', request), {
      reminder: { time: '08:15', days: [1, 5], text: 'New reminder' },
    });
    assert.throws(() => f.set({ ...schedule, time: 'bad' }), { code: 'E_INVALID' });
    f.set(null);
    assert.deepEqual(f.reminders.get('one', request), { reminder: null });
    assert.equal(f.reminders.list().length, 0);
  } finally {
    f.db.close();
  }
});

test('due uses local dates, weekdays and minutes, including late startup and next day', () => {
  const reminder = { ...schedule, days: [2, 3] };
  const at = (hour: number, minute = 0) => new Date(2026, 11, 1, hour, minute);
  assert.equal(reminderDate(at(23)), '2026-12-01');
  assert.equal(reminderDue(reminder, at(19, 29)), false);
  assert.equal(reminderDue(reminder, at(19, 30)), true);
  assert.equal(reminderDue(reminder, at(23, 59)), true);
  assert.equal(reminderDue({ ...reminder, lastFiredOn: '2026-12-01' }, at(23, 59)), false);
  assert.equal(reminderDue({ ...reminder, days: [1] }, at(23)), false);
  assert.equal(reminderDue({ ...reminder, lastFiredOn: '2026-12-01' }, new Date(2026, 11, 2, 23)), true);
});

test('backend accepts one claim per local day, rechecks due time and preserves marks on replacement', () => {
  const f = fixture();
  try {
    f.set();
    const request = { instanceId: f.instance(), date: '2026-12-01' };
    assert.deepEqual(f.reminders.claim('one', request, new Date(2026, 11, 1, 19)), { reminder: null });
    assert.deepEqual(f.reminders.claim('one', { ...request, date: '2026-12-02' }, new Date(2026, 11, 1, 23)), {
      reminder: null,
    });
    const result = f.reminders.claim('one', request, new Date(2026, 11, 1, 23));
    assert.equal(result.reminder?.lastFiredOn, '2026-12-01');
    assert.equal(result.reminder?.title, 'Practice');
    const secondWindow = new ModReminders(f.store, f.modes);
    assert.deepEqual(secondWindow.claim('one', request, new Date(2026, 11, 1, 23)), { reminder: null });
    f.set({ ...schedule, text: 'Changed' });
    assert.deepEqual(secondWindow.claim('one', request, new Date(2026, 11, 1, 23)), { reminder: null });
    assert.ok(secondWindow.claim('one', { ...request, date: '2026-12-02' }, new Date(2026, 11, 2, 23)).reminder);
  } finally {
    f.db.close();
  }
});

test('clearing and resetting across a Mod update preserves the daily claim', () => {
  const f = fixture();
  try {
    const now = new Date(2026, 11, 1, 23);
    f.set();
    assert.ok(f.reminders.claim('one', { instanceId: f.instance(), date: '2026-12-01' }, now).reminder);
    f.set(null);
    assert.deepEqual(f.reminders.get('one', { instanceId: f.instance() }), { reminder: null });
    assert.equal(f.reminders.list().length, 0);
    assert.deepEqual(f.reminders.claim('one', { instanceId: f.instance(), date: '2026-12-01' }, now), {
      reminder: null,
    });
    const old = f.instance();
    f.modes.import({ ...f.manifest, version: '1.1.0' });
    f.modes.install(f.manifest.id, '1.1.0');
    assert.notEqual(f.instance(), old);
    f.set({ ...schedule, time: '08:00' });
    assert.equal(reminderDue(f.reminders.list()[0]!, now), false);
    assert.deepEqual(f.reminders.claim('one', { instanceId: f.instance(), date: '2026-12-01' }, now), {
      reminder: null,
    });
  } finally {
    f.db.close();
  }
});

test('pending removal or replacement rejects current instance reminder operations', () => {
  const f = fixture();
  try {
    f.set();
    const conversation = f.store.get<Conversation>('conversation', 'one')!;
    const current = conversation.modeBinding!;
    for (const binding of [null, { ...current, instanceId: f.instance('two') }]) {
      f.store.save('conversation', 'one', 'project', {
        ...conversation,
        pendingModeBinding: { binding, afterWorkflowId: 'run', requestedAt: '' },
      });
      assert.throws(() => f.set(), { code: 'E_UNAVAILABLE' });
      assert.throws(() => f.reminders.claim('one', { instanceId: current.instanceId, date: '2026-12-01' }), {
        code: 'E_UNAVAILABLE',
      });
    }
    f.store.save('conversation', 'one', 'project', {
      ...conversation,
      pendingModeBinding: { binding: current, afterWorkflowId: 'run', requestedAt: '' },
    });
    assert.deepEqual(f.set(), {});
  } finally {
    f.db.close();
  }
});

for (const operation of ['remove', 'delete', 'close', 'upgrade', 'uninstall'] as const) {
  test(`reminder storage is removed on ${operation}`, () => {
    const f = fixture();
    try {
      f.set();
      f.set(schedule, 'two');
      if (operation === 'remove') f.modes.bind('one', { modeId: null });
      if (operation === 'delete') f.store.deleteConversation('one');
      if (operation === 'close') {
        const conversation = f.store.get<Conversation>('conversation', 'one')!;
        f.store.save('conversation', 'one', 'project', { ...conversation, closedAt: '2026-12-01T00:00:00Z' });
      }
      if (operation === 'upgrade') {
        f.modes.import({ ...f.manifest, version: '1.1.0', permissions: [] });
        f.modes.install(f.manifest.id, '1.1.0');
      }
      if (operation === 'uninstall') f.modes.install(f.manifest.id, null);
      assert.equal(f.store.get('mod-reminder', 'one'), undefined);
      assert.equal(f.reminders.list().length, operation === 'upgrade' || operation === 'uninstall' ? 0 : 1);
    } finally {
      f.db.close();
    }
  });
}

test('updates retaining permission carry the schedule and daily mark to the new instance', () => {
  const f = fixture();
  try {
    f.set();
    const old = f.instance();
    f.reminders.claim('one', { instanceId: old, date: '2026-12-01' }, new Date(2026, 11, 1, 23));
    f.modes.import({ ...f.manifest, version: '1.1.0', title: 'Updated Practice' });
    f.modes.install(f.manifest.id, '1.1.0');
    assert.notEqual(f.instance(), old);
    const record = f.reminders.list()[0]!;
    assert.equal(record.instanceId, f.instance());
    assert.equal(record.lastFiredOn, '2026-12-01');
    assert.equal(record.title, 'Updated Practice');
  } finally {
    f.db.close();
  }
});

test('notification hook checks at startup and each minute, claims first, respects settings and opens the chat', async () => {
  const record: ModReminderRecord = {
    ...schedule,
    time: '00:00',
    days: [0, 1, 2, 3, 4, 5, 6],
    title: 'Practice',
    conversationId: 'unopened',
    instanceId: 'synthetic',
    modId: 'test.reminder',
  };
  const notices: { title: string; options: NotificationOptions; onclick?: () => void }[] = [];
  const opened: string[] = [];
  let focus = 0,
    claims = 0,
    reads = 0;
  let tick: (() => void) | undefined;
  let cleared = false;
  const code = await uiBundle('src/ui/mods/use-mod-reminders.ts');
  const h = uiHarness(
    `${code}\nmodule.exports.fixture = props => useModReminders(props.api, props.settings, props.open);`,
    {
      Notification: class {
        static permission = 'granted';
        constructor(
          public title: string,
          public options: NotificationOptions,
        ) {
          notices.push(this);
        }
      },
      window: { focus: () => focus++ },
      setInterval: (fn: () => void, ms: number) => {
        assert.equal(ms, 60_000);
        tick = fn;
        return 1;
      },
      clearInterval: () => {
        cleared = true;
      },
    },
  );
  const props = {
    api: async (path: string) => {
      if (path === '/api/mod-reminders') {
        reads++;
        return { reminders: [record] };
      }
      assert.equal(path, '/api/conversations/unopened/mod-reminder/claim');
      claims++;
      return { reminder: claims === 1 ? record : null };
    },
    settings: { notifyOnFinish: 'never', notifySound: false },
    open: (id: string) => opened.push(id),
  };
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  h.render('fixture', props);
  await flush();
  assert.equal(reads, 0);
  props.settings.notifyOnFinish = 'background';
  h.render('fixture', props);
  await flush();
  assert.equal(claims, 1);
  assert.equal(notices.length, 1);
  assert.deepEqual(structuredClone(notices[0]!.options), {
    body: schedule.text,
    tag: 'mod-reminder:unopened',
    silent: true,
  });
  notices[0]!.onclick!();
  assert.equal(focus, 1);
  assert.deepEqual(opened, ['unopened']);
  tick!();
  await flush();
  assert.equal(claims, 2);
  assert.equal(notices.length, 1, 'a rejected claim never notifies');
  props.settings.notifyOnFinish = 'never';
  h.render('fixture', props);
  tick!();
  await flush();
  assert.equal(claims, 2);
  assert.equal(cleared, true);
  h.unmount();
});
