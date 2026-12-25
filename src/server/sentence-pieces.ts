/*
 * The tokenizer of XLM-RoBERTa and the models built on it: a SentencePiece unigram model, reproduced here with NFKC
 * standing in for SentencePiece's precompiled normalization table, which only matters for rare characters.
 */
export type Pieces = { ids: Map<string, { id: number; score: number }>; longest: number; unknownScore: number };

/** The control tokens, whose ids every such vocabulary shares. */
export const begin = 0,
  padding = 1,
  end = 2,
  unknown = 3;

/** `vocabulary` holds each piece with its log probability; the first one gets the id `first`. */
export function readPieces(vocabulary: Array<[string, number]>, first = 0): Pieces {
  const ids: Pieces['ids'] = new Map();
  let longest = 1,
    lowest = 0;
  vocabulary.forEach(([piece, score], index) => {
    // The control tokens are never produced from text.
    if (first + index <= unknown) return;
    ids.set(piece, { id: first + index, score });
    longest = Math.max(longest, [...piece].length);
    lowest = Math.min(lowest, score);
  });
  return { ids, longest, unknownScore: lowest - 10 };
}

/** The pieces of a text, at most `limit` of them. */
export function splitPieces(text: string, { ids, longest, unknownScore }: Pieces, limit = Infinity): number[] {
  const out: number[] = [];
  // Metaspace: every word starts with "▁"; the unigram model then splits each word by best total score.
  for (const word of text.normalize('NFKC').split(/\s+/).filter(Boolean)) {
    if (out.length >= limit) break;
    const chars = [...`▁${word}`];
    const best = new Array<number>(chars.length + 1).fill(-Infinity);
    const from = new Array<number>(chars.length + 1).fill(-1);
    const token = new Array<number>(chars.length + 1).fill(unknown);
    best[0] = 0;
    const size = best.length - 1;
    for (let i = 0; i < size; i++) {
      if (best[i] === -Infinity) continue;
      let matched = false,
        text = '';
      for (let length = 1; length <= longest && i + length <= size; length++) {
        text += chars[i + length - 1];
        const piece = ids.get(text);
        if (!piece) continue;
        matched ||= length === 1;
        const score = best[i]! + piece.score;
        if (score > best[i + length]!) {
          best[i + length] = score;
          from[i + length] = i;
          token[i + length] = piece.id;
        }
      }
      // A character the vocabulary lacks becomes <unk>.
      if (!matched && best[i]! + unknownScore > best[i + 1]!) {
        best[i + 1] = best[i]! + unknownScore;
        from[i + 1] = i;
        token[i + 1] = unknown;
      }
    }
    const own: number[] = [];
    for (let at = chars.length; at > 0; at = from[at]!) own.push(token[at]!);
    // Consecutive unknown characters count as one <unk>, as in SentencePiece.
    for (const id of own.reverse()) if (id !== unknown || out.at(-1) !== unknown) out.push(id);
  }
  return out.slice(0, limit);
}
