import type { ConversationMessage, MessageInput, Workflow } from '../shared/types.ts';

/** Messages of turns kept on a local model (marked when sent) left out, for anything that leaves this computer. */
export function withoutLocalTurns<T extends Pick<ConversationMessage, 'workflowId' | 'localTurn'>>(
  store: { get<V>(kind: string, id: string): V | undefined },
  messages: T[],
): T[] {
  return messages.filter(
    (message) =>
      message.localTurn === undefined &&
      (!message.workflowId || !store.get<Workflow>('workflow', message.workflowId)?.localTurn),
  );
}

type Participant = { kind: 'role' | 'executor' | 'external' | 'device'; id: string };
type LocalPickInput = Pick<MessageInput, 'allowExecutorFallback' | 'hybridRoute' | 'runtimeId' | 'freeChain'>;

/** The owner picked a local model card for this message, in a chat that does not choose its models itself. */
export const isLocalPick = (
  input: LocalPickInput,
  workMode: string | undefined,
  localCard: (runtimeId: string | undefined) => unknown,
) =>
  input.allowExecutorFallback === false &&
  !input.hybridRoute &&
  workMode !== 'group' &&
  workMode !== 'hybrid' &&
  !!localCard(input.runtimeId);

/**
 * Why a message the owner gave a local model card cannot go as it is: a search (unless 本机搜索 is on, which sends only
 * the local model's keywords), an agent outside PugPort or a device (picked, or named in the text), or another card
 * called in it would take the turn off this computer. Undefined when it stays here, or is not local.
 */
export function localTurnRefusal(
  input: LocalPickInput,
  context: {
    workMode?: string;
    searchRequested: boolean;
    /** 本机搜索 is on for turns kept on this computer: a search request goes to the local model, never to cloud search. */
    localSearch?: boolean;
    externalAgentId?: string;
    deviceId?: string;
    participants?: Participant[];
    /** An outside agent the text hands the message to (@@name, or in plain words). */
    namedAgent?: string;
    /** A device the text names with @. */
    namedDevice?: string;
    localCard: (runtimeId: string | undefined) => unknown;
  },
): string | undefined {
  if (!isLocalPick(input, context.workMode, context.localCard)) return;
  if (context.searchRequested && !context.localSearch)
    return '这一轮只用本机模型，不能联网搜索。要搜索，请先在执行器里换成线上模型，或到设置 › 本地模型打开「本机搜索」。';
  const named = context.namedAgent ?? context.namedDevice;
  if (named && !context.externalAgentId && !context.deviceId)
    return `这一轮只用本机模型：消息里叫了“${named}”，它会把内容交给别处。要用它，请先在执行器里换成线上模型；只想让本地模型读这段话，去掉 @ 或改写这句。`;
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
