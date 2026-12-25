import assert from 'node:assert/strict';
import { test } from 'node:test';
import { productModule, SmallTransformer, type EncoderFile, type Table } from '../src/server/small-transformer.ts';

// Small made-up weights: the runtime against the textbook formulas, written out without any of its shortcuts.
const size = 32,
  wide = 64,
  heads = 2;
let seed = 7;
const random = () => ((seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0) / 2 ** 32 - 0.5;
const table = (rows: number, cols: number): Table => ({
  rows,
  cols,
  bytes: Int8Array.from({ length: rows * cols }, () => Math.round(random() * 254)),
  scales: Float32Array.from({ length: rows }, () => 0.002 + Math.abs(random()) / 400),
});
const floats = (length: number, middle = 0) => Float32Array.from({ length }, () => middle + random() / 2);
const dense = (rows: number, cols: number) => ({ weight: table(rows, cols), bias: floats(rows) });
const norm = () => Float32Array.from([...floats(size, 1), ...floats(size)]);
const file: EncoderFile = {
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
};

const row = ({ cols, bytes, scales }: Table, index: number) =>
  Array.from({ length: cols }, (_, col) => bytes[index * cols + col]! * scales[index]!);
const dot = (one: number[], other: number[]) => one.reduce((sum, value, index) => sum + value * other[index]!, 0);
const times = (x: number[], { weight, bias }: { weight: Table; bias: Float32Array }) =>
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
  // Long before short: nothing of an earlier message may leak into the next one.
  for (const length of [37, 8, 5, 1]) {
    const pieces = Array.from({ length }, (_, index) => (index * 17 + length) % 50);
    const [got, want] = [encoder.run(pieces), expected(pieces)];
    want.forEach((value, index) =>
      assert.ok(Math.abs(value - got[index]!) < 2e-3, `${length} pieces, number ${index}: ${got[index]} for ${value}`),
    );
  }
});

test('the product is the same for either number of rows at a time', () => {
  const [n, m, k] = [8, 12, 24],
    w = n * k,
    y = w + m * k;
  for (const across of [2, 4] as const) {
    const { memory, mul } = new WebAssembly.Instance(new WebAssembly.Module(productModule(1, across)))
      .exports as unknown as { memory: WebAssembly.Memory; mul: (...numbers: number[]) => void };
    const numbers = new Float32Array(memory.buffer);
    for (let at = 0; at < y; at++) numbers[at] = random();
    mul(0, w * 4, y * 4, n, m, k);
    for (let one = 0; one < n; one++)
      for (let other = 0; other < m; other++) {
        let sum = 0;
        for (let at = 0; at < k; at++) sum += numbers[one * k + at]! * numbers[w + other * k + at]!;
        assert.ok(Math.abs(sum - numbers[y + one * m + other]!) < 1e-5, `${across} at a time: ${one}, ${other}`);
      }
  }
});
