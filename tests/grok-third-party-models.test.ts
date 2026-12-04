import assert from 'node:assert/strict';
import { test } from 'node:test';
import { grokModels } from '../src/server/adapters/grok.ts';
import { cursorModelPool, cursorModelPoolLabel } from '../src/shared/cursor-models.ts';
import { route } from '../src/server/routing.ts';
import type { RunInput, RuntimeSnapshot, Settings } from '../src/shared/types.ts';

// Example ids only: no recording of a real `grok models` listing with third-party models exists yet (#136).
const thirdParty = ['claude-sonnet-5.5', 'gpt-6.2-sol', 'gemini-4-carbon'];
const mixedListing = [
  'You are logged in with grok.com.',
  'Available models:',
  '  * grok-4.7 (default)',
  '  - grok-4.5',
  '  - grok-code-fast-1',
  ...thirdParty.map((id) => `  - ${id}`),
  '  - custom-model',
  '',
].join('\n');

test('a Grok-only model listing parses exactly as before, with no pool on any model', () => {
  const listing = 'Available models:\n  * grok-4.7 (default)\n  - grok-4.5\n  - grok-code-fast-1\n  - custom-model\n';
  assert.deepEqual(grokModels(listing), [
    { id: 'grok-4.7', label: 'grok-4.7', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
    { id: 'grok-4.5', label: 'grok-4.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
    { id: 'grok-code-fast-1', label: 'grok-code-fast-1', efforts: [] },
    { id: 'custom-model', label: 'custom-model', efforts: [] },
  ]);
});

test('third-party models listed by the Grok CLI are marked paid; Grok and unknown ids stay unpooled', () => {
  const pools = Object.fromEntries(grokModels(mixedListing).map((model) => [model.id, model.quotaPool]));
  assert.deepEqual(pools, {
    'grok-4.7': undefined,
    'grok-4.5': undefined,
    'grok-code-fast-1': undefined,
    'claude-sonnet-5.5': 'paid',
    'gpt-6.2-sol': 'paid',
    'gemini-4-carbon': 'paid',
    'custom-model': undefined,
  });
  // Same pool and label as the same ids on a Cursor account whose plan does not include them.
  for (const id of thirdParty) assert.equal(cursorModelPool(id, 'paid'), 'paid');
  assert.equal(cursorModelPoolLabel('paid'), '按 API 标价付费');
});

const now = Date.parse('2026-12-04T12:00:00Z');
const iso = (offset = 0) => new Date(now + offset).toISOString();
const settings: Settings = {
  refreshSeconds: 60,
  reservePercent: 10,
  maxQuotaAgeSeconds: 120,
  preferCli: true,
  designProvider: 'claude',
  architectureProvider: 'codex',
  routineProvider: 'codex',
  unknownQuotaPolicy: 'manual-only',
  defaultProjectPath: 'C:/Fixture',
  maxConcurrentRuns: 4,
};
const grok = (listing = mixedListing): RuntimeSnapshot => ({
  id: 'grok-native',
  provider: 'grok',
  label: 'Grok',
  environment: 'native',
  installed: true,
  status: 'ready',
  models: grokModels(listing),
  refreshedAt: iso(),
  capabilities: { execute: true, resume: true, cancel: true, approvals: false },
  quota: {
    status: 'known',
    source: 'fixture',
    observedAt: iso(),
    windows: [{ id: 'weekly', label: 'Weekly', usedPercent: 20, resetsAt: iso(48 * 3_600_000) }],
  },
});
const run = (patch: Partial<RunInput>, snapshots: RuntimeSnapshot[] = [grok()]) =>
  route(
    { prompt: 'Implement a parser', projectPath: 'C:/Fixture', kind: 'general', ...patch },
    snapshots,
    settings,
    new Set(),
    now,
  );

const prompts = {
  light: 'hi',
  standard: 'Explain what a parser combinator is',
  strong: 'Design the architecture for a distributed build cache and implement it across the server and client',
};

test("PugPort's own model choice on a Grok executor never lands on a paid third-party model", () => {
  for (const [tier, prompt] of Object.entries(prompts)) {
    for (const kind of ['general', 'architecture', 'routine'] as const) {
      for (const bound of [{ runtimeId: 'grok-native' }, { provider: 'grok' as const }, {}]) {
        const decision = run({ prompt, kind, ...bound });
        assert.equal(decision.runtimeId, 'grok-native');
        assert.match(decision.model!, /^grok-/, `${tier}/${kind}/${JSON.stringify(bound)} chose ${decision.model}`);
      }
    }
  }
  // Third-party models first in the listing, and marked as the CLI default, change nothing.
  const reordered = `Available models:\n  * claude-sonnet-5.5 (default)\n  - gpt-6.2-sol\n  - grok-4.7\n`;
  assert.equal(run({ runtimeId: 'grok-native' }, [grok(reordered)]).model, 'grok-4.7');
});

test('a Grok executor that lists only paid third-party models is not routed to on its own', () => {
  const only = [grok(`Available models:\n${thirdParty.map((id) => `  - ${id}`).join('\n')}\n`)];
  assert.throws(() => run({ runtimeId: 'grok-native' }, only));
  assert.throws(() => run({}, only));
});

test('a third-party model the user pins on the Grok executor still routes, flagged as paid use', () => {
  for (const id of thirdParty) {
    const decision = run({ runtimeId: 'grok-native', model: id });
    assert.equal(decision.runtimeId, 'grok-native');
    assert.equal(decision.model, id);
    assert.match(decision.warnings.join('\n'), /按 API 标价从预付余额扣费/);
  }
  // Named only by an automatic choice: refused, as on the Cursor executor.
  assert.throws(
    () => run({ runtimeId: 'grok-native', model: 'claude-sonnet-5.5', automaticExecutorSelection: true }),
    /不参与自动选择/,
  );
  // A pinned Grok model carries no paid warning.
  assert.doesNotMatch(run({ runtimeId: 'grok-native', model: 'grok-4.7' }).warnings.join('\n'), /API 标价/);
});

test('routing a Grok-only catalog is the same with and without the pool marking', () => {
  const listing = 'Available models:\n  * grok-4.7 (default)\n  - grok-4.5\n  - grok-code-fast-1\n';
  const plain = grok(listing);
  assert.ok(plain.models.every((model) => !('quotaPool' in model)));
  for (const prompt of Object.values(prompts)) {
    const withThirdParty = run({ prompt, runtimeId: 'grok-native' }, [grok(`${listing}  - claude-sonnet-5.5\n`)]);
    const grokOnly = run({ prompt, runtimeId: 'grok-native' }, [plain]);
    assert.equal(withThirdParty.model, grokOnly.model);
    assert.equal(withThirdParty.effort, grokOnly.effort);
  }
});

test('the quota fallback to Cursor mirrors a Grok model, never a paid third-party one the Grok CLI lists', () => {
  const low = grok('Available models:\n  * claude-opus-5 (default)\n  - grok-4.7\n');
  low.quota.windows[0]!.usedPercent = 95;
  const cursor: RuntimeSnapshot = {
    ...grok(),
    id: 'cursor-native',
    provider: 'cursor',
    label: 'Cursor',
    models: ['grok-4.7-low', 'grok-4.7-medium', 'grok-4.7-high', 'claude-opus-5-thinking-high'].map((id) => ({
      id,
      label: id,
      efforts: [],
      quotaPool: cursorModelPool(id),
    })),
    quota: {
      status: 'known',
      source: 'fixture',
      observedAt: iso(),
      windows: [
        { id: 'cursor-auto', label: 'Cursor Models', modelPool: 'cursor', usedPercent: 0, resetsAt: iso(3_600_000) },
        { id: 'cursor-api', label: 'Other Models', modelPool: 'other', usedPercent: 0, resetsAt: iso(3_600_000) },
      ],
    },
  };
  for (const prompt of Object.values(prompts)) {
    const decision = run({ prompt, provider: 'grok' }, [low, cursor]);
    assert.equal(decision.runtimeId, 'cursor-native');
    assert.match(decision.model!, /^grok-4\.7-/);
  }
});
