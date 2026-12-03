import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  aggregate,
  defaults,
  inspectorUrl,
  latencySummary,
  parseOptions,
  percentile,
  pollers,
  spread,
  sseCounter,
  topSelfTime,
} from '../scripts/bench-backend.mts';

test('percentiles use the nearest rank and ignore input order', () => {
  const values = Array.from({ length: 100 }, (_, index) => 100 - index);
  const sorted = [...values].sort((a, b) => a - b);
  assert.equal(percentile(sorted, 50), 50);
  assert.equal(percentile(sorted, 95), 95);
  assert.equal(percentile(sorted, 99), 99);
  assert.equal(percentile(sorted, 100), 100);
  assert.equal(percentile([7], 99), 7);
  assert.ok(Number.isNaN(percentile([], 50)));
  assert.deepEqual(latencySummary(values), { count: 100, p50: 50, p95: 95, p99: 99, max: 100, mean: 50.5 });
  assert.deepEqual(latencySummary([3, 1, 2]), { count: 3, p50: 2, p95: 3, p99: 3, max: 3, mean: 2 });
});

test('run spread reports the median of even and odd counts and skips missing values', () => {
  assert.deepEqual(spread([12, 9, 10]), { n: 3, median: 10, min: 9, max: 12 });
  assert.deepEqual(spread([4, 1, 3, 2, NaN]), { n: 4, median: 2.5, min: 1, max: 4 });
});

test('options keep documented defaults and reject out-of-range values', () => {
  const options = parseOptions([]);
  assert.equal(options.duration, 120);
  assert.equal(options.warmup, 30);
  assert.equal(options.rate, 1);
  assert.equal(options.scale, 1);
  assert.equal(options.tasks, 3);
  assert.equal(options.sse, 2);
  assert.equal(options.cdp, true);
  assert.equal(options.root, defaults.root);
  const custom = parseOptions(['--duration', '10', '--rate', '2', '--tasks', '0', '--no-cdp', '--root', 'x']);
  assert.equal(custom.duration, 10);
  assert.equal(custom.rate, 2);
  assert.equal(custom.tasks, 0);
  assert.equal(custom.cdp, false);
  assert.ok(custom.root.endsWith('x'));
  assert.deepEqual(parseOptions(['--aggregate', 'a.json', 'b.json']).aggregate.length, 2);
  assert.throws(() => parseOptions(['--duration', '0']), /duration/);
  assert.throws(() => parseOptions(['--rate', 'fast']), /rate/);
  assert.throws(() => parseOptions(['--cpu-profile', '--no-cdp']), /CDP/);
  assert.throws(() => parseOptions(['--unknown']), /Unknown option/);
});

test('every poller path is a fixed local API route', () => {
  for (const poller of pollers) assert.match(poller.path('open-id'), /^\/api\/[\w/?=-]+$/);
});

test('inspector address is read from the backend output', () => {
  const output = 'noise\nDebugger listening on ws://127.0.0.1:53211/0f1e2d3c-aaaa-bbbb-cccc-1234567890ab\nFor help\n';
  assert.equal(inspectorUrl(output), 'ws://127.0.0.1:53211/0f1e2d3c-aaaa-bbbb-cccc-1234567890ab');
  assert.equal(inspectorUrl('Debugger listening on ws://0.0.0.0:9229/x'), undefined);
});

test('SSE frames split across chunks are counted once per stream', () => {
  const counts: Record<string, number> = {};
  const first = sseCounter(counts);
  const second = sseCounter(counts);
  first.push('event: state\ndata: {"a"');
  second.push('event: run\ndata: {}\n');
  first.push(':1}\n\nevent: run\ndata: {}\n\n: heartbeat\n');
  second.push('\nevent: state\ndata: {}\n\n');
  first.push('\n');
  assert.deepEqual(counts, { state: 2, run: 2, comment: 1 });
});

test('CPU profile summary attributes self time to frames relative to the checkout', () => {
  const root = resolve('/checkout');
  const file = pathToFileURL(join(root, 'src', 'server', 'controller.ts')).href;
  const top = topSelfTime(
    {
      nodes: [
        { id: 1, callFrame: { functionName: '(idle)', url: '', lineNumber: -1 } },
        { id: 2, callFrame: { functionName: 'state', url: file, lineNumber: 9 } },
      ],
      samples: [1, 2, 2, 1],
      timeDeltas: [1000, 3000, 3000, 3000],
    },
    root,
  );
  assert.deepEqual(top, [
    { frame: `state ${join('src', 'server', 'controller.ts')}:10`, ms: 6, percent: 60 },
    { frame: '(idle)', ms: 4, percent: 40 },
  ]);
});

test('aggregate reports median and range across saved runs', () => {
  const run = (elu: number, p99: number) =>
    ({
      commit: 'abc1234',
      backend: { elu, eluIntervals: { max: elu + 1 }, delayMs: { p99: 1 } },
      http: { overall: { p50: 1, p95: 2, p99 }, groups: {} },
      machine: { loadAverage: { before: [3, 2, 1] } },
    }) as unknown as Parameters<typeof aggregate>[0][number];
  const summary = aggregate([run(10, 40), run(14, 60), run(12, 50)]);
  assert.deepEqual(summary.elu, { n: 3, median: 12, min: 10, max: 14 });
  assert.deepEqual(summary.p99, { n: 3, median: 50, min: 40, max: 60 });
  assert.deepEqual(summary.commits, ['abc1234']);
  assert.deepEqual(summary.loadAverage, [3, 3, 3]);
});
