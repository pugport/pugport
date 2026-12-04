import type { RunEvent } from './types.ts';
import { safeToolEventText, safeToolEventValue } from './tool-event-data.ts';

const nativeFields = [
  'source',
  'kind',
  'status',
  'phase',
  'tool',
  'nativeTool',
  'title',
  'toolCallId',
  'nativeToolCallId',
  'nativePromptId',
  'nativeEventId',
  'itemId',
  'callId',
  'executor',
  'provider',
  'runtimeId',
  'transport',
  'outputMode',
  'observedPhase',
  'nativeMethod',
  'captureState',
  'observedFields',
  'failureDetail',
  'failureMessage',
  'durationMs',
  'startUnknown',
  'parentToolCallId',
  'partial',
  'resultObserved',
  'malformedErrorFlag',
  'resultMalformed',
  'apiProvider',
  'arguments',
  'input',
  'output',
  'result',
  'command',
  'cwd',
  'exitCode',
  'isError',
  'detail',
  'sessionId',
  'threadId',
  'nativeSessionId',
  'effectiveModel',
  'usage',
  'total',
  'scope',
  'cumulative',
  'baseline',
  'freshSession',
  'decision',
  'reason',
  'executionBlocked',
  'steeringPhase',
  'steeringId',
  'steeringMode',
] as const;
const usageFields = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningOutputTokens',
  'totalTokens',
  'estimatedCostUsd',
];
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** Inspect observed display fields, never serialize a whole native protocol envelope. */
export function diagnosticEvent(
  event: RunEvent,
  index: number,
): {
  sequence?: number;
  legacyPosition?: number;
  at: string;
  type: RunEvent['type'];
  text: string;
  textCharacters?: number;
  data: Record<string, unknown>;
} {
  const data = event.data ?? {};
  const admitted =
    data.source === 'pugport'
      ? data
      : Object.fromEntries(nativeFields.filter((key) => data[key] !== undefined).map((key) => [key, data[key]]));
  const safe = object(safeToolEventValue(admitted));
  if (event.type === 'usage')
    for (const key of usageFields)
      if (typeof data[key] === 'number' && Number.isFinite(data[key])) safe[key] = data[key];
  return {
    ...(event.seq !== undefined ? { sequence: event.seq } : { legacyPosition: index + 1 }),
    at: safeToolEventText(event.at),
    type: event.type,
    // Individual streamed fragments can split a credential. Inspect the redacted
    // contiguous model reply in Trajectory rather than exposing unsafe chunk boundaries.
    ...(event.type === 'text'
      ? { textCharacters: event.text?.length ?? 0, text: '模型文本增量；完整段落见轨迹中的模型回复。' }
      : { text: safeToolEventText(event.text ?? '') }),
    data: safe,
  };
}
