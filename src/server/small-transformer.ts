/*
 * Runs a small BERT-style encoder on the CPU without any library: the matrix products in WebAssembly SIMD, the rest in
 * plain JavaScript. A dozen milliseconds for a usual message; nothing to download, install or keep running.
 */

/** A tensor as the model file holds it: one signed byte per number, and one scale per row. */
export type Table = { rows: number; cols: number; bytes: Int8Array; scales: Float32Array };
export type EncoderFile = {
  heads: number;
  /** The first numbers of a row are the piece's; places are added to them. */
  words: Table;
  places: Table;
  norm: Float32Array;
  layers: Array<
    Record<'query' | 'key' | 'value' | 'out' | 'up' | 'down', { weight: Table; bias: Float32Array }> & {
      norm1: Float32Array;
      norm2: Float32Array;
    }
  >;
};

/**
 * WebAssembly for `mul(x, w, y, n, m, k)`: writes at y the n×m dot products of n rows of x with m rows of w, all k
 * floats long. Four rows of x meet several of w at a time, so that every number is read once for several products; n
 * must be a multiple of 4, m of `across` and k of 8. Written out byte by byte, so that no build tool or binary file is
 * needed.
 */
export function productModule(pages: number, across: 2 | 4): Uint8Array<ArrayBuffer> {
  const unsigned = (value: number): number[] =>
    value < 128 ? [value] : [(value & 127) | 128, ...unsigned(value >>> 7)];
  const section = (id: number, body: number[]) => [id, ...unsigned(body.length), ...body];
  const text = (name: string) => [...unsigned(name.length), ...Buffer.from(name)];
  const i32 = 0x7f,
    v128 = 0x7b;
  const [x, w, y, n, m, k] = [0, 1, 2, 3, 4, 5];
  // Where each row in hand is being read or written, then what is left of the row of w and of its length.
  let locals = 6;
  const take = (count: number) => Array.from({ length: count }, () => locals++);
  const [xs, ws, ys] = [take(4), take(across), take(4)],
    [column, left] = take(2) as [number, number],
    numbers = locals - 6;
  const sums = ws.map(() => take(4)),
    read = take(4),
    weight = take(1)[0]!;
  const get = (local: number) => [0x20, local];
  const set = (local: number) => [0x21, local];
  /** Small numbers only: from 64 on a constant takes a second byte. */
  const number = (value: number) => [0x41, value];
  const simd = (op: number) => [0xfd, ...unsigned(op)];
  const load = (from: number, offset: number) => [...get(from), ...simd(0x00), 4, offset];
  const loop = [0x03, 0x40],
    end = [0x0b],
    [add, subtract, multiply] = [[0x6a], [0x6b], [0x6c]];
  const bytes = (local: number) => [...get(local), ...number(4), ...multiply];
  const move = (local: number, by: number[], how = add) => [...get(local), ...by, ...how, ...set(local)];
  const repeat = (local: number, step: number) => [...move(local, number(step), subtract), ...get(local), 0x0d, 0];
  /** The rows in hand: the first at `start`, each next one a row of `length` floats on. */
  const rows = (locals: number[], start: number, length: number) =>
    locals.flatMap((local, index) => [
      ...(index ? [...get(locals[index - 1]!), ...bytes(length), ...add] : get(start)),
      ...set(local),
    ]);
  const body = [
    ...[...rows(xs, x, k), ...rows(ys, y, m), ...loop],
    ...[...rows(ws, w, k), ...get(m), ...set(column), ...loop],
    ...sums.flat().flatMap((sum) => [...simd(0x0c), ...new Array<number>(16).fill(0), ...set(sum)]),
    ...[...get(k), ...set(left), ...loop],
    ...[0, 16].flatMap((offset) => [
      ...xs.flatMap((from, row) => [...load(from, offset), ...set(read[row]!)]),
      ...ws.flatMap((from, col) => [
        ...[...load(from, offset), ...set(weight)],
        // Multiply and add in one instruction where the processor has it.
        ...sums[col]!.flatMap((sum, row) => [
          ...[...get(read[row]!), ...get(weight), ...get(sum), ...simd(0x105), ...set(sum)],
        ]),
      ]),
    ]),
    ...[...[...xs, ...ws].flatMap((from) => move(from, number(32))), ...repeat(left, 8), ...end],
    // The rows of x again for the next rows of w, which start where the last of these ends.
    ...xs.flatMap((from) => move(from, bytes(k), subtract)),
    ...ws.flatMap((from) => move(from, [...bytes(k), ...number(across - 1), ...multiply])),
    ...ys.flatMap((to, row) => [
      ...sums.flatMap((sum, col) => [
        ...get(to),
        ...[0, 1, 2, 3].flatMap((lane) => [...get(sum[row]!), ...simd(0x1f), lane, ...(lane ? [0x92] : [])]),
        ...[0x38, 2, 4 * col],
      ]),
      ...move(to, number(4 * across)),
    ]),
    ...[...repeat(column, across), ...end],
    ...xs.flatMap((from) => move(from, [...bytes(k), ...number(4), ...multiply])),
    ...ys.flatMap((to) => move(to, [...bytes(m), ...number(3), ...multiply])),
    ...[...repeat(n, 4), ...end, ...end],
  ];
  const declared = [2, numbers, i32, locals - 6 - numbers, v128];
  return Uint8Array.from([
    ...[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
    ...section(1, [1, 0x60, 6, i32, i32, i32, i32, i32, i32, 0]),
    ...section(3, [1, 0]),
    ...section(5, [1, 0, ...unsigned(pages)]),
    ...section(7, [2, ...text('mul'), 0, 0, ...text('memory'), 2, 0]),
    ...section(10, [1, ...unsigned(declared.length + body.length), ...declared, ...body]),
  ]);
}

/** A function read from a table: 4096 steps are closer than the weights' own rounding, and faster than the sums. */
const steps = 4096;
type Curve = { from: number; scale: number; values: Float32Array };
const curve = (from: number, to: number, value: (x: number) => number): Curve => ({
  from,
  scale: steps / (to - from),
  values: Float32Array.from({ length: steps + 2 }, (_, index) => value(from + (index / steps) * (to - from))),
});
const read = ({ from, scale, values }: Curve, x: number) => {
  const place = (x - from) * scale,
    low = Math.floor(place);
  return values[low]! + (values[low + 1]! - values[low]!) * (place - low);
};
const reach = 8;
const gelu = curve(-reach, reach, (x) => {
  // Abramowitz and Stegun 7.1.26: the error function to seven digits.
  const z = Math.abs(x) / Math.SQRT2,
    t = 1 / (1 + 0.3275911 * z);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return (x * (1 + Math.sign(x) * (1 - poly * Math.exp(-z * z)))) / 2;
});
/** Shares of attention below a ten-millionth count as none. */
const faintest = -16;
const exponential = curve(faintest, 0, Math.exp);

const fours = (rows: number) => Math.ceil(rows / 4) * 4;

export class SmallTransformer {
  readonly size: number;
  private readonly memory: Float32Array;
  private readonly mul: (x: number, w: number, y: number, n: number, m: number, k: number) => void;
  private readonly layers: Array<Record<'query' | 'key' | 'value' | 'out' | 'up' | 'down', number>>;
  private readonly at: Record<'x' | 'q' | 'k' | 'v' | 'part' | 'scores' | 'mixed' | 'wide', number>;

  constructor(
    private readonly file: EncoderFile,
    private readonly longest: number,
  ) {
    const d = (this.size = file.words.cols),
      wide = file.layers[0]!.up.weight.rows,
      rows = Math.ceil(longest / 8) * 8;
    let top = 0;
    const take = (floats: number) => {
      const start = top;
      top += Math.ceil(floats / 4) * 4;
      return start;
    };
    const names = ['query', 'key', 'value', 'out', 'up', 'down'] as const;
    this.layers = file.layers.map(
      (layer) =>
        Object.fromEntries(names.map((name) => [name, take(layer[name].weight.bytes.length)])) as Record<
          (typeof names)[number],
          number
        >,
    );
    this.at = {
      x: take(rows * d),
      q: take(rows * d),
      k: take(rows * d),
      v: take(rows * d),
      part: take((3 * rows * d) / file.heads),
      scores: take(rows * rows),
      mixed: take(rows * Math.max(d, rows)),
      wide: take(rows * wide),
    };
    // As many sums at a time as the processor has registers for.
    const code = productModule(Math.ceil((top * 4) / 65536), process.arch === 'arm64' ? 4 : 2);
    const instance = new WebAssembly.Instance(new WebAssembly.Module(code));
    const { memory, mul } = instance.exports as unknown as {
      memory: WebAssembly.Memory;
      mul: SmallTransformer['mul'];
    };
    this.memory = new Float32Array(memory.buffer);
    // The product takes byte addresses; everything here counts in floats.
    this.mul = (x, w, y, n, m, k) => mul(x * 4, w * 4, y * 4, n, m, k);
    file.layers.forEach((layer, index) => {
      for (const name of names) this.unpack(layer[name].weight, this.layers[index]![name]);
    });
  }

  private unpack({ rows, cols, bytes, scales }: Table, to: number) {
    for (let row = 0; row < rows; row++)
      for (let col = 0; col < cols; col++) this.memory[to + row * cols + col] = bytes[row * cols + col]! * scales[row]!;
  }

  /** y = x·weights + bias, for n rows. */
  private dense(x: number, weights: number, bias: Float32Array, y: number, n: number, k: number) {
    const m = bias.length;
    this.mul(x, weights, y, fours(n), m, k);
    for (let row = 0; row < n; row++) for (let col = 0; col < m; col++) this.memory[y + row * m + col]! += bias[col]!;
  }

  /** Adds `more` to x and normalizes every row; `norm` holds the gains, then the offsets. */
  private settle(x: number, more: number | undefined, norm: Float32Array, n: number) {
    const { memory, size: d } = this;
    for (let row = x; row < x + n * d; row += d) {
      if (more !== undefined) for (let col = 0; col < d; col++) memory[row + col]! += memory[more + row - x + col]!;
      let mean = 0,
        spread = 0;
      for (let col = 0; col < d; col++) mean += memory[row + col]!;
      mean /= d;
      for (let col = 0; col < d; col++) spread += (memory[row + col]! - mean) ** 2;
      const scale = 1 / Math.sqrt(spread / d + 1e-12);
      for (let col = 0; col < d; col++)
        memory[row + col] = (memory[row + col]! - mean) * scale * norm[col]! + norm[d + col]!;
    }
  }

  /** The state of the first piece, then the mean over all of them. */
  run(pieces: number[]): Float32Array {
    const { memory, size: d, at, file } = this,
      n = Math.min(pieces.length, this.longest),
      heads = file.heads,
      h = d / heads,
      padded = fours(n) + (fours(n) % 8);
    const { words, places } = file;
    for (let row = 0; row < n; row++) {
      const id = pieces[row]!;
      for (let col = 0; col < d; col++)
        memory[at.x + row * d + col] =
          words.bytes[id * d + col]! * words.scales[id]! + places.bytes[row * d + col]! * places.scales[row]!;
    }
    this.settle(at.x, undefined, file.norm, n);
    file.layers.forEach((layer, index) => {
      const weights = this.layers[index]!;
      this.dense(at.x, weights.query, layer.query.bias, at.q, n, d);
      this.dense(at.x, weights.key, layer.key.bias, at.k, n, d);
      this.dense(at.x, weights.value, layer.value.bias, at.v, n, d);
      for (let head = 0; head < heads; head++) {
        // This head's queries and keys side by side, then its values turned on their side.
        const [queries, keys, values] = [at.part, at.part + padded * h, at.part + 2 * padded * h];
        for (let row = 0; row < n; row++)
          for (let col = 0; col < h; col++) {
            const from = row * d + head * h + col;
            memory[queries + row * h + col] = memory[at.q + from]!;
            memory[keys + row * h + col] = memory[at.k + from]!;
            memory[values + col * padded + row] = memory[at.v + from]!;
          }
        this.mul(queries, keys, at.mixed, fours(n), padded, h);
        const scale = 1 / Math.sqrt(h);
        for (let row = 0; row < n; row++) {
          const [from, to] = [at.mixed + row * padded, at.scores + row * padded];
          let highest = -Infinity,
            total = 0;
          for (let col = 0; col < n; col++) highest = Math.max(highest, memory[from + col]!);
          for (let col = 0; col < n; col++) {
            const x = (memory[from + col]! - highest) * scale;
            total += memory[to + col] = x > faintest ? read(exponential, x) : 0;
          }
          for (let col = 0; col < padded; col++) memory[to + col] = col < n ? memory[to + col]! / total : 0;
        }
        this.mul(at.scores, values, at.mixed, fours(n), h, padded);
        for (let row = 0; row < n; row++)
          for (let col = 0; col < h; col++) memory[at.q + row * d + head * h + col] = memory[at.mixed + row * h + col]!;
      }
      this.dense(at.q, weights.out, layer.out.bias, at.mixed, n, d);
      this.settle(at.x, at.mixed, layer.norm1, n);
      const wide = layer.up.bias.length;
      this.dense(at.x, weights.up, layer.up.bias, at.wide, n, d);
      for (let i = at.wide; i < at.wide + n * wide; i++) {
        const value = memory[i]!;
        if (value < reach) memory[i] = value > -reach ? read(gelu, value) : 0;
      }
      this.dense(at.wide, weights.down, layer.down.bias, at.mixed, n, wide);
      this.settle(at.x, at.mixed, layer.norm2, n);
    });
    const out = new Float32Array(2 * d);
    for (let col = 0; col < d; col++) {
      out[col] = memory[at.x + col]!;
      let sum = 0;
      for (let row = 0; row < n; row++) sum += memory[at.x + row * d + col]!;
      out[d + col] = sum / n;
    }
    return out;
  }
}
