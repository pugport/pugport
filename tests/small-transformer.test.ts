import assert from 'node:assert/strict';
import { test } from 'node:test';
import { productModule, SmallTransformer, type EncoderFile, type Table } from '../src/server/small-transformer.ts';

// Small made-up weights: the runtime against the textbook formulas, written out without any of its shortcuts.
const size = 32,
  wide = 64,
  heads = 2;
let seed = 7;
const random = () => ((seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0) / 2 ** 32 - 0.5;
const table = (rows: number, cols: number): Table & { bytes: Int8Array } => {
  const bytes = Int8Array.from({ length: rows * cols }, () => Math.round(random() * 254));
  const scales = Float32Array.from({ length: rows }, () => 0.002 + Math.abs(random()) / 400);
  return { rows, cols, bytes, scales, read: (into) => into.set(bytes) };
};
const floats = (length: number, middle = 0) => Float32Array.from({ length }, () => middle + random() / 2);
const dense = (rows: number, cols: number) => ({ weight: table(rows, cols), bias: floats(rows) });
const norm = () => Float32Array.from([...floats(size, 1), ...floats(size)]);
const file = {
  heads,
  words: table(50, size),
  places: table(64, size),
  norm: norm(),
  layers: [0, 1].map(() => ({
    query: dense(size, size),
    key: dense(size, size),
    value: dense(size, size),
    out: dense(size, size),
    up: dense(wide, size),
    down: dense(size, wide),
    norm1: norm(),
    norm2: norm(),
  })),
} satisfies EncoderFile;

const row = ({ cols, bytes, scales }: ReturnType<typeof table>, index: number) =>
  Array.from({ length: cols }, (_, col) => bytes[index * cols + col]! * scales[index]!);
const dot = (one: number[], other: number[]) => one.reduce((sum, value, index) => sum + value * other[index]!, 0);
const times = (x: number[], { weight, bias }: ReturnType<typeof dense>) =>
  Array.from(bias, (start, index) => start + dot(x, row(weight, index)));
const normal = (x: number[], gains: Float32Array) => {
  const mean = x.reduce((a, b) => a + b, 0) / size;
  const spread = x.reduce((sum, value) => sum + (value - mean) ** 2, 0) / size;
  return x.map((value, col) => ((value - mean) / Math.sqrt(spread + 1e-12)) * gains[col]! + gains[size + col]!);
};
/** GELU by adding up the normal distribution in small steps. */
const gelu = (x: number) => {
  let area = 0;
  for (let at = -10, step = 0.0005; at < x; at += step) area += Math.exp(-((at + step / 2) ** 2) / 2) * step;
  return (x * area) / Math.sqrt(2 * Math.PI);
};
function expected(pieces: number[]) {
  let x = pieces.map((id, place) => {
    const [word, where] = [row(file.words, id), row(file.places, place)];
    return normal(
      word.map((value, col) => value + where[col]!),
      file.norm,
    );
  });
  for (const layer of file.layers) {
    const [q, k, v] = [layer.query, layer.key, layer.value].map((map) => x.map((line) => times(line, map))) as [
      number[][],
      number[][],
      number[][],
    ];
    const width = size / heads;
    const mixed = q.map((query) =>
      Array.from({ length: heads }, (_, head) => {
        const part = (line: number[]) => line.slice(head * width, (head + 1) * width);
        const scores = k.map((key) => Math.exp(dot(part(query), part(key)) / Math.sqrt(width)));
        const total = scores.reduce((a, b) => a + b, 0);
        return Array.from({ length: width }, (_, col) =>
          v.reduce((sum, value, index) => sum + (scores[index]! / total) * part(value)[col]!, 0),
        );
      }).flat(),
    );
    x = x.map((line, index) => {
      const more = times(mixed[index]!, layer.out);
      const settled = normal(
        line.map((value, col) => value + more[col]!),
        layer.norm1,
      );
      const next = times(times(settled, layer.up).map(gelu), layer.down);
      return normal(
        settled.map((value, col) => value + next[col]!),
        layer.norm2,
      );
    });
  }
  return [...x[0]!, ...x[0]!.map((_, col) => x.reduce((sum, line) => sum + line[col]!, 0) / x.length)];
}

test('the small transformer computes what the formulas say, for lengths around its block sizes', () => {
  const encoder = new SmallTransformer(file, 40);
  // It takes each number in 127 steps, so it only comes close.
  // Long before short: nothing of an earlier message may leak into the next one.
  for (const length of [37, 8, 5, 1]) {
    const pieces = Array.from({ length }, (_, index) => (index * 17 + length) % 50);
    const [got, want] = [encoder.run(pieces), expected(pieces)];
    const off = want.map((value, index) => value - got[index]!);
    assert.ok(
      Math.sqrt(dot(off, off) / dot(want, want)) < 0.03,
      `${length} pieces: ${got.slice(0, 4)} for ${want.slice(0, 4)}`,
    );
  }
});

test('both products are right for either number of rows at a time', () => {
  const [n, m, k] = [8, 12, 64],
    w = n * k * 4,
    y = w + m * k * 4;
  for (const across of [2, 4] as const) {
    const { memory, ...product } = new WebAssembly.Instance(new WebAssembly.Module(productModule(1, across)))
      .exports as unknown as { memory: WebAssembly.Memory } & Record<'mul' | 'dot', (...numbers: number[]) => void>;
    const out = new Float32Array(memory.buffer, y, n * m);
    for (const [name, Numbers, x, weight] of [
      ['mul', Float32Array, random, random],
      // The highest numbers too: some processors add them up in pairs of 16 bits.
      ['dot', Int8Array, (at: number) => (at < k ? 127 : 63.5 + random() * 127), (at: number) => (at < k ? 127 : -127)],
      ['dot', Int8Array, () => 63.5 + random() * 127, () => random() * 254],
    ] as const) {
      const [xs, ws] = [new Numbers(memory.buffer, 0, n * k), new Numbers(memory.buffer, w, m * k)];
      xs.forEach((_, at) => (xs[at] = x(at)));
      ws.forEach((_, at) => (ws[at] = weight(at)));
      product[name](0, w, y, n, m, k);
      out.forEach((value, at) => {
        const [one, other] = [Math.floor(at / m), at % m];
        let sum = 0;
        for (let col = 0; col < k; col++) sum += xs[one * k + col]! * ws[other * k + col]!;
        assert.ok(Math.abs(sum - value) < 1e-5, `${name}, ${across} at a time: ${one}, ${other}`);
      });
    }
  }
});
