import { closeSync, openSync, readSync } from 'node:fs';
import { crc32 } from 'node:zlib';
import { begin, end, readPieces, splitPieces, type Pieces } from './sentence-pieces.ts';
import { SmallTransformer, type EncoderFile, type Table } from './small-transformer.ts';

/**
 * The language model behind difficulty.ts: multilingual-e5-small (MIT), taught by a larger one which messages need how
 * strong a model. docs/LAYA-ROUTING.md says from what and how well. It ships with the app.
 */
type Header = {
  heads: number;
  layers: number;
  /** What the numbers it returns stand for: not-light, strong, again, then the kinds of work. */
  answers: string[];
  /** The signs of task-rules.ts and difficulty.ts it was taught with, in the order of their weights. */
  signals: string[];
  pieces: string[];
  /** Where each tensor starts after the header, and its shape. */
  tensors: Record<string, [start: number, ...shape: number[]]>;
};
type Model = {
  header: Header;
  pieces: Pieces;
  encoder: SmallTransformer;
  /** One row per answer. */
  weights: Float32Array;
  bias: Float32Array;
  signals: Float32Array;
};

const longest = 224;
let model: Model | undefined;
let unused: NodeJS.Timeout | undefined;
const release = () => {
  model = undefined;
};
function load(): Model {
  // Some 60 MB in use: worth keeping while the user writes, not overnight.
  clearTimeout(unused);
  unused = setTimeout(release, 10 * 60_000).unref();
  if (model) return model;
  const file = openSync(new URL('./difficulty-model.bin', import.meta.url), 'r');
  try {
    return (model = readModel(file));
  } finally {
    closeSync(file);
  }
}

/** Of difficulty-model.bin; a test keeps it so. Half a file, or one of another version, would judge by nonsense. */
export const fileSum = 0x228648ab;

function readModel(file: number): Model {
  const block = Buffer.allocUnsafe(1 << 20);
  let sum = 0;
  for (let size; (size = readSync(file, block));) sum = crc32(block.subarray(0, size), sum);
  if (sum !== fileSum) throw new Error('difficulty-model.bin is damaged');
  // Piece by piece: the whole file at once would double the memory this takes.
  const read = (at: number, length: number) => {
    const bytes = Buffer.from(new ArrayBuffer(length));
    readSync(file, bytes, 0, length, at);
    return bytes;
  };
  const start = 4 + read(0, 4).readUInt32LE();
  const header = JSON.parse(read(4, start - 4).toString()) as Header;
  const floats = (name: string) => {
    const [at, ...shape] = header.tensors[name]!;
    const length = shape.reduce((a, b) => a * b, 1);
    return new Float32Array(read(start + at, length * 4).buffer);
  };
  const table = (name: string): Table => {
    const [at, rows, cols] = header.tensors[name]! as [number, number, number];
    return {
      rows,
      cols,
      scales: floats(`${name}.scales`),
      read: (into) => readSync(file, into, 0, into.length, start + at),
    };
  };
  const dense = (name: string) => ({ weight: table(name), bias: floats(`${name}.bias`) });
  const encoder: EncoderFile = {
    heads: header.heads,
    words: table('words'),
    places: table('places'),
    norm: floats('norm'),
    layers: Array.from({ length: header.layers }, (_, index) => ({
      query: dense(`${index}.query`),
      key: dense(`${index}.key`),
      value: dense(`${index}.value`),
      out: dense(`${index}.out`),
      up: dense(`${index}.up`),
      down: dense(`${index}.down`),
      norm1: floats(`${index}.norm1`),
      norm2: floats(`${index}.norm2`),
    })),
  };
  const scores = floats('pieces.scores');
  return {
    header,
    pieces: readPieces(
      header.pieces.map((piece, index) => [piece, scores[index]!]),
      4,
    ),
    encoder: new SmallTransformer(encoder, longest),
    weights: floats('head'),
    bias: floats('head.bias'),
    signals: floats('signals'),
  };
}

/** The start and the end of a long message say what it is about; what lies between is mostly pasted material. */
function ends(text: string, pieces: Pieces, head: number, tail: number): number[] {
  const all = splitPieces(text.length > 2000 ? `${text.slice(0, 1400)} ${text.slice(-600)}` : text, pieces);
  return all.length > head + tail ? [...all.slice(0, head), ...all.slice(-tail)] : all;
}
export function messagePieces(text: string, before: { user?: string; end?: string } | undefined, pieces: Pieces) {
  const all = [begin, ...ends(text, pieces, 128, 32), end];
  if (before)
    all.push(
      ...splitPieces((before.user ?? '').slice(0, 240), pieces, 32),
      end,
      ...splitPieces((before.end ?? '').slice(-200), pieces).slice(-24),
      end,
    );
  return all;
}

export type Reading = {
  /** A score per answer; above 0 is likelier than not. The kinds of work exclude each other: a softmax over them. */
  scores: number[];
  answers: string[];
  /** What each signal added to each answer's score. */
  pulls: (answer: number) => number[];
};
/** Reads one message, with the turn before it when there is one. `signals` are signalValues() of the same input. */
export function readMessage(text: string, before: { user?: string; end?: string } | undefined, signals: number[]) {
  const { header, pieces, encoder, weights, bias, signals: signalWeights } = load();
  const state = encoder.run(messagePieces(text, before, pieces));
  const pulls = (answer: number) =>
    signals.map((value, index) => value * signalWeights[answer * signals.length + index]!);
  const scores = header.answers.map((_, answer) => {
    let score = bias[answer]!;
    for (let col = 0; col < state.length; col++) score += state[col]! * weights[answer * state.length + col]!;
    return pulls(answer).reduce((sum, pull) => sum + pull, score);
  });
  return { scores, answers: header.answers, pulls } satisfies Reading;
}
/** What the model file was taught with; a test compares it with the code. */
export const taughtSignals = () => load().header.signals;
