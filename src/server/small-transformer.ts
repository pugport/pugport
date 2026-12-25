/*
 * Runs a small BERT-style encoder on the CPU without any library: the matrix products in WebAssembly SIMD, the rest in
 * plain JavaScript. A dozen milliseconds for a usual message; nothing to download, install or keep running.
 */

/** A tensor of the model file: one signed byte per number, which `read` fetches, and one scale per row. */
export type Table = { rows: number; cols: number; scales: Float32Array; read: (into: Int8Array) => void };
type Matrix = 'query' | 'key' | 'value' | 'out' | 'up' | 'down';
export type EncoderFile = {
  heads: number;
  /** The first numbers of a row are the piece's; places are added to them. */
  words: Table;
  places: Table;
  norm: Float32Array;
  layers: Array<Record<Matrix, { weight: Table; bias: Float32Array }> & Record<'norm1' | 'norm2', Float32Array>>;
};

/**
 * WebAssembly for two products. `mul(x, w, y, n, m, k)` writes at y the n×m dot products of n rows of x with m rows of
 * w, all k floats long. `dot` does the same for rows of bytes, w from -127 to 127 and x from 0 to 127, sixteen at a
 * time where `mul` takes four. Four rows of x meet several of w at a time, so that every number is read once for
 * several products; n must be a multiple of 4, m of `across`, k of 8 floats or 32 bytes. Written out byte by byte, so
 * that no build tool or binary file is needed.
 */
export function productModule(pages: number, across: 2 | 4): Uint8Array<ArrayBuffer> {
  const unsigned = (value: number): number[] =>
    value < 128 ? [value] : [(value & 127) | 128, ...unsigned(value >>> 7)];
  const section = (id: number, body: number[]) => [id, ...unsigned(body.length), ...body];
  const text = (name: string) => [...unsigned(name.length), ...Buffer.from(name)];
  const i32 = 0x7f,
    v128 = 0x7b;
  const product = (whole: boolean) => {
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
    const floats = (local: number) => [...get(local), ...number(4), ...multiply];
    const length = whole ? get(k) : floats(k);
    const move = (local: number, by: number[], how = add) => [...get(local), ...by, ...how, ...set(local)];
    const repeat = (local: number, step: number) => [...move(local, number(step), subtract), ...get(local), 0x0d, 0];
    /** The rows in hand: the first at `start`, each next one a row on. */
    const rows = (locals: number[], start: number, length: number[]) =>
      locals.flatMap((local, index) => [
        ...(index ? [...get(locals[index - 1]!), ...length, ...add] : get(start)),
        ...set(local),
      ]);
    const body = [
      ...[...rows(xs, x, length), ...rows(ys, y, floats(m)), ...loop],
      ...[...rows(ws, w, length), ...get(m), ...set(column), ...loop],
      ...sums.flat().flatMap((sum) => [...simd(0x0c), ...new Array<number>(16).fill(0), ...set(sum)]),
      ...[...get(k), ...set(left), ...loop],
      ...[0, 16].flatMap((offset) => [
        ...xs.flatMap((from, row) => [...load(from, offset), ...set(read[row]!)]),
        ...ws.flatMap((from, col) => [
          ...[...load(from, offset), ...set(weight)],
          // Multiply and add in one instruction where the processor has it.
          ...sums[col]!.flatMap((sum, row) => [
            ...[...get(weight), ...get(read[row]!), ...get(sum), ...simd(whole ? 0x113 : 0x105), ...set(sum)],
          ]),
        ]),
      ]),
      ...[...[...xs, ...ws].flatMap((from) => move(from, number(32))), ...repeat(left, whole ? 32 : 8), ...end],
      // The rows of x again for the next rows of w, which start where the last of these ends.
      ...xs.flatMap((from) => move(from, length, subtract)),
      ...ws.flatMap((from) => move(from, [...length, ...number(across - 1), ...multiply])),
      ...ys.flatMap((to, row) => [
        ...sums.flatMap((sum, col) => [
          ...get(to),
          ...[0, 1, 2, 3].flatMap((lane) => [
            ...[...get(sum[row]!), ...simd(whole ? 0x1b : 0x1f), lane],
            ...(lane ? (whole ? add : [0x92]) : []),
          ]),
          ...[...(whole ? [0xb2] : []), 0x38, 2, 4 * col],
        ]),
        ...move(to, number(4 * across)),
      ]),
      ...[...repeat(column, across), ...end],
      ...xs.flatMap((from) => move(from, [...length, ...number(4), ...multiply])),
      ...ys.flatMap((to) => move(to, [...floats(m), ...number(3), ...multiply])),
      ...[...repeat(n, 4), ...end, ...end],
    ];
    const declared = [2, numbers, i32, locals - 6 - numbers, v128];
    return [...unsigned(declared.length + body.length), ...declared, ...body];
  };
  return Uint8Array.from([
    ...[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
    ...section(1, [1, 0x60, 6, i32, i32, i32, i32, i32, i32, 0]),
    ...section(3, [2, 0, 0]),
    ...section(5, [1, 0, ...unsigned(pages)]),
    ...section(7, [3, ...text('mul'), 0, 0, ...text('dot'), 0, 1, ...text('memory'), 2, 0]),
    ...section(10, [2, ...product(false), ...product(true)]),
  ]);
}

/** A function read from a table of the 16 units after `from`: finer than the weights' own rounding, faster than sums. */
const perUnit = 4096;
const curve = (from: number, value: (x: number) => number) =>
  Float32Array.from({ length: 16 * perUnit + 1 }, (_, index) => value(from + (index + 0.5) / perUnit));
const reach = 8;
const gelu = curve(-reach, (x) => {
  // Abramowitz and Stegun 7.1.26: the error function to seven digits.
  const z = Math.abs(x) / Math.SQRT2,
    t = 1 / (1 + 0.3275911 * z);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return (x * (1 + Math.sign(x) * (1 - poly * Math.exp(-z * z)))) / 2;
});
/** Shares of attention below a ten-millionth count as none. */
const faintest = -16;
const exponential = curve(faintest, Math.exp);

const fours = (rows: number) => Math.ceil(rows / 4) * 4;

type Product = (x: number, w: number, y: number, n: number, m: number, k: number) => void;
/** A table in the memory the products work in: where it starts, counted in floats. */
type Placed = { at: number; scales: Float32Array };
/** `sums` are those of the bytes in each row. */
type Weights = Placed & { sums: Int32Array; bias: Float32Array };

export class SmallTransformer {
  readonly size: number;
  /** The same memory, as floats and as bytes; places in it are counted in floats. */
  private readonly memory: Float32Array;
  private readonly bytes: Int8Array;
  private readonly mul: Product;
  private readonly dot: Product;
  private readonly words: Placed;
  private readonly places: Placed;
  private readonly layers: Array<Record<Matrix, Weights> & Record<'norm1' | 'norm2', Float32Array>>;
  private readonly at: Record<'x' | 'q' | 'k' | 'v' | 'part' | 'scores' | 'mixed' | 'wide' | 'packed', number>;
  /** Of each packed row: what one step stands for, and the step that stands for zero. */
  private readonly steps: Float64Array;
  private readonly zeros: Int32Array;

  private readonly heads: number;
  private readonly norm: Float32Array;

  constructor(
    { heads, words, places, norm, layers }: EncoderFile,
    private readonly longest: number,
  ) {
    this.heads = heads;
    this.norm = norm;
    const d = (this.size = words.cols),
      wide = layers[0]!.up.weight.rows,
      rows = Math.ceil(longest / 8) * 8;
    let top = 0;
    const take = (floats: number) => {
      const start = top;
      top += Math.ceil(floats / 4) * 4;
      return start;
    };
    // Read straight into that memory once it is there, so that all of it goes back in one piece.
    const reads: Array<() => void> = [];
    const placed = ({ rows, cols, scales, read }: Table) => {
      const at = take((rows * cols) / 4);
      reads.push(() => read(this.bytes.subarray(at * 4, at * 4 + rows * cols)));
      return { at, scales };
    };
    const weights = ({ weight, bias }: { weight: Table; bias: Float32Array }): Weights => {
      const { rows, cols } = weight,
        { at, scales } = placed(weight),
        sums = new Int32Array(rows);
      reads.push(() => {
        for (let row = 0, from = at * 4; row < rows; row++)
          for (let col = 0; col < cols; col++) sums[row]! += this.bytes[from++]!;
      });
      return { at, scales, sums, bias };
    };
    this.words = placed(words);
    this.places = placed(places);
    this.layers = layers.map(({ norm1, norm2, ...layer }) => ({
      norm1,
      norm2,
      query: weights(layer.query),
      key: weights(layer.key),
      value: weights(layer.value),
      out: weights(layer.out),
      up: weights(layer.up),
      down: weights(layer.down),
    }));
    this.at = {
      x: take(rows * d),
      q: take(rows * d),
      k: take(rows * d),
      v: take(rows * d),
      part: take((3 * rows * d) / heads),
      scores: take(rows * rows),
      mixed: take(rows * Math.max(d, rows)),
      wide: take(rows * wide),
      packed: take((rows * wide) / 4),
    };
    this.steps = new Float64Array(rows);
    this.zeros = new Int32Array(rows);
    // As many sums at a time as the processor has registers for.
    const code = productModule(Math.ceil((top * 4) / 65536), process.arch === 'arm64' ? 4 : 2);
    const instance = new WebAssembly.Instance(new WebAssembly.Module(code));
    const { memory, mul, dot } = instance.exports as unknown as { memory: WebAssembly.Memory } & Record<
      'mul' | 'dot',
      Product
    >;
    this.memory = new Float32Array(memory.buffer);
    this.bytes = new Int8Array(memory.buffer);
    // The products take byte addresses.
    this.mul = (x, w, y, n, m, k) => mul(x * 4, w * 4, y * 4, n, m, k);
    this.dot = (x, w, y, n, m, k) => dot(x * 4, w * 4, y * 4, n, m, k);
    for (const read of reads) read();
  }

  /** Rows of x as steps from 0 to 127, each row with the step that fits it: a finer one says nothing more here. */
  private pack(x: number, n: number, k: number) {
    const { memory, bytes, steps, zeros } = this,
      to = this.at.packed * 4;
    for (let row = 0; row < n; row++) {
      const from = x + row * k;
      let low = 0,
        high = 0;
      for (let at = from; at < from + k; at++) {
        const value = memory[at]!;
        if (value < low) low = value;
        else if (value > high) high = value;
      }
      const step = (high - low) / 126 || 1,
        zero = Math.round(-low / step);
      const scale = 1 / step,
        half = zero + 0.5;
      for (let col = 0; col < k; col++) bytes[to + row * k + col] = memory[from + col]! * scale + half;
      steps[row] = step;
      zeros[row] = zero;
    }
  }

  /** y = x·weights + bias, for the n rows of x that were packed last. */
  private dense({ at, sums, scales, bias }: Weights, y: number, n: number, k: number) {
    const { memory } = this,
      m = bias.length;
    this.dot(this.at.packed, at, y, fours(n), m, k);
    for (let row = 0; row < n; row++) {
      const step = this.steps[row]!,
        zero = this.zeros[row]!;
      for (let col = 0; col < m; col++) {
        const to = y + row * m + col;
        memory[to] = (memory[to]! - zero * sums[col]!) * step * scales[col]! + bias[col]!;
      }
    }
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
    const { memory, bytes, size: d, at, heads, words, places } = this,
      n = Math.min(pieces.length, this.longest),
      h = d / heads,
      padded = fours(n) + (fours(n) % 8);
    for (let row = 0; row < n; row++) {
      const id = pieces[row]!,
        word = words.at * 4 + id * d,
        place = places.at * 4 + row * d;
      for (let col = 0; col < d; col++)
        memory[at.x + row * d + col] =
          bytes[word + col]! * words.scales[id]! + bytes[place + col]! * places.scales[row]!;
    }
    this.settle(at.x, undefined, this.norm, n);
    for (const layer of this.layers) {
      this.pack(at.x, n, d);
      this.dense(layer.query, at.q, n, d);
      this.dense(layer.key, at.k, n, d);
      this.dense(layer.value, at.v, n, d);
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
          for (let col = 0; col < n; col++) if (memory[from + col]! > highest) highest = memory[from + col]!;
          for (let col = 0; col < n; col++) {
            const x = (memory[from + col]! - highest) * scale;
            total += memory[to + col] = x > faintest ? exponential[((x - faintest) * perUnit) | 0]! : 0;
          }
          for (let col = 0; col < padded; col++) memory[to + col] = col < n ? memory[to + col]! / total : 0;
        }
        this.mul(at.scores, values, at.mixed, fours(n), h, padded);
        for (let row = 0; row < n; row++)
          for (let col = 0; col < h; col++) memory[at.q + row * d + head * h + col] = memory[at.mixed + row * h + col]!;
      }
      this.pack(at.q, n, d);
      this.dense(layer.out, at.mixed, n, d);
      this.settle(at.x, at.mixed, layer.norm1, n);
      const wide = layer.up.bias.length;
      this.pack(at.x, n, d);
      this.dense(layer.up, at.wide, n, d);
      for (let i = at.wide; i < at.wide + n * wide; i++) {
        const value = memory[i]!;
        if (value < reach) memory[i] = value > -reach ? gelu[((value + reach) * perUnit) | 0]! : 0;
      }
      this.pack(at.wide, n, wide);
      this.dense(layer.down, at.mixed, n, wide);
      this.settle(at.x, at.mixed, layer.norm2, n);
    }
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
