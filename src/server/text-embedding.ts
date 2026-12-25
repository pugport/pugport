import { IdleModel } from './idle-model.ts';
import { readFileSync } from 'node:fs';
import { requireRuntime } from './optional-runtimes.ts';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { begin, end, padding, readPieces, splitPieces, type Pieces } from './sentence-pieces.ts';

/*
 * Text embeddings for finding earlier conversation by meaning: BAAI's bge-m3 (MIT), in the int8 ONNX build
 * published by Xenova. Runs in the model worker thread.
 */

export const embeddingSize = 1024;

let tokenizer: { dir: string; value: Pieces } | undefined;
function loadTokenizer(dir: string): Pieces {
  if (tokenizer?.dir !== dir) {
    const json = JSON.parse(readFileSync(join(dir, 'tokenizer.json'), 'utf8')) as {
      model: { vocab: Array<[string, number]> };
    };
    tokenizer = { dir, value: readPieces(json.model.vocab) };
  }
  return tokenizer.value;
}

/** Token ids for one text: <s> pieces… </s>, at most `maxLength` in all. */
export const encode = (dir: string, text: string, maxLength = 256): number[] => [
  begin,
  ...splitPieces(text, loadTokenizer(dir), maxLength - 2),
  end,
];

type Tensor = { data: Float32Array; dims: readonly number[] };
type Session = { release(): Promise<void>; run(feeds: Record<string, unknown>): Promise<Record<string, Tensor>> };
type Ort = {
  InferenceSession: { create(path: string, options: Record<string, unknown>): Promise<Session> };
  Tensor: new (type: string, data: unknown, dims: number[]) => unknown;
};
const sharedModel = new IdleModel<{ ort: Ort; session: Session }>(async (value) => {
  await value.session.release();
  tokenizer = undefined;
});
async function loadModel(dir: string) {
  const ort = requireRuntime<Ort>('onnxruntime');
  const session = await ort.InferenceSession.create(join(dir, 'model.onnx'), {
    executionProviders: ['cpu'],
    intraOpNumThreads: Math.max(2, Math.min(4, Math.floor(availableParallelism() / 4))),
    graphOptimizationLevel: 'all',
    logSeverityLevel: 3,
  });
  return { ort, session };
}

/**
 * Unit-length embeddings (the first token's state, as bge-m3 defines its dense vector), `texts.length` rows of
 * 1024. Indexing and questions share the CPU session; DirectML's compiled text graph used excessive RAM.
 */
export async function embedTexts(dir: string, texts: string[]): Promise<Float32Array> {
  return sharedModel.use(
    dir,
    () => loadModel(dir),
    async ({ ort, session: model }) => {
      const encoded = texts.map((text) => encode(dir, text));
      const out = new Float32Array(texts.length * embeddingSize);
      const batch = 8;
      for (let start = 0; start < encoded.length; start += batch) {
        const group = encoded.slice(start, start + batch);
        const rows = group.length;
        const length = Math.max(...group.map((ids) => ids.length));
        const ids = new BigInt64Array(rows * length).fill(BigInt(padding));
        const mask = new BigInt64Array(rows * length);
        group.forEach((tokens, row) =>
          tokens.forEach((id, column) => {
            ids[row * length + column] = BigInt(id);
            mask[row * length + column] = 1n;
          }),
        );
        const result = Object.values(
          await model.run({
            input_ids: new ort.Tensor('int64', ids, [rows, length]),
            attention_mask: new ort.Tensor('int64', mask, [rows, length]),
          }),
        )[0]!;
        group.forEach((_, row) => {
          const first = result.data.subarray(
            row * length * embeddingSize,
            row * length * embeddingSize + embeddingSize,
          );
          let norm = 0;
          for (const value of first) norm += value * value;
          norm = Math.sqrt(norm) || 1;
          out.set(
            first.map((value) => value / norm),
            (start + row) * embeddingSize,
          );
        });
      }
      return out;
    },
  );
}

/** Load without inference; the same serial lease serves prewarm, indexing, and questions. */
export function prewarmTexts(dir: string): Promise<void> {
  return sharedModel.use(
    dir,
    () => loadModel(dir),
    async () => {},
  );
}
