import type { ReactNode } from 'react';
import type { AppState, Conversation, Workflow } from '../../shared/types';
import type { Api, Notice } from '../Workspace';
import { memberState, type SwarmFanOutResult, type SwarmMemberView } from '../SwarmWorkspace';
import type { PugPackTemplate } from './pug-pack-templates';

export type PugPackTab = 'overview' | 'board' | 'members' | 'graph';

export const PUG_ACTIVE_STATUSES: ReadonlyArray<Workflow['status']> = [
  'queued',
  'waiting-resource',
  'planning',
  'running',
  'waiting-confirmation',
  'waiting-approval',
];

export const pugMemberTone = memberState;

/** Backend rejects `swarm-message` for external web/handoff agents; UI must disable nudging them. */
export function isExternalSwarmMember(member: SwarmMemberView): boolean {
  return Boolean(member.workflow.delegation?.agent?.externalAgentId);
}

export type PugPackBoardMessage = {
  kind: 'message';
  id: string;
  seq: number;
  at: string;
  source: 'human' | 'agent';
  fromMemberId?: string;
  fromLabel: string;
  toMemberId: string;
  toLabel: string;
  text: string;
  status?: string;
  runId?: string;
};

export type PugPackBoardMilestone = {
  kind: 'milestone';
  id: string;
  at: string;
  memberId: string;
  memberLabel: string;
  event: 'joined' | 'done' | 'failed';
};

export type PugPackBoardEntry = PugPackBoardMessage | PugPackBoardMilestone;

export type PugPackFanOutResult = SwarmFanOutResult;

export type PugPackDashboardProps = {
  state: AppState;
  conversation: Conversation;
  api: Api;
  reload: () => Promise<unknown>;
  notify: (notice: Notice) => void;
  onInspect: (runId: string) => void;
  onBackToChat?: () => void;
  onPrefillComposer?: (prompt: string) => void;
  onPickTemplate?: (template: PugPackTemplate) => void;
  initialTab?: PugPackTab;
  initialMemberId?: string;
  headerExtra?: ReactNode;
};
