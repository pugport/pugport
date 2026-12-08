import type { MessageInput } from '../shared/types.ts';

type Participant = { kind: 'role' | 'executor' | 'external' | 'device'; id: string };

/**
 * Why a message the owner gave a local model card cannot go as it is: a search, an agent outside PugPort, a device or
 * another card called in it would take the turn off this computer. Undefined when it stays here, or is not local.
 */
export function localTurnRefusal(
  input: Pick<MessageInput, 'allowExecutorFallback' | 'hybridRoute' | 'runtimeId' | 'freeChain'>,
  context: {
    workMode?: string;
    searchRequested: boolean;
    externalAgentId?: string;
    deviceId?: string;
    participants?: Participant[];
    localCard: (runtimeId: string | undefined) => unknown;
  },
): string | undefined {
  if (
    input.allowExecutorFallback !== false ||
    input.hybridRoute ||
    context.workMode === 'group' ||
    context.workMode === 'hybrid' ||
    !context.localCard(input.runtimeId)
  )
    return;
  if (context.searchRequested) return '这一轮只用本机模型，不能联网搜索。要搜索，请先在执行器里换成线上模型。';
  if (
    context.externalAgentId ||
    context.deviceId ||
    input.freeChain ||
    context.participants?.some(
      (participant) =>
        participant.kind === 'external' ||
        participant.kind === 'device' ||
        (participant.kind === 'executor' && !context.localCard(participant.id)),
    )
  )
    return '这一轮只用本机模型：@ 线上执行器、外部智能体、设备或免费接力会把它交给别处。要用它们，请先在执行器里换成线上模型。';
}
