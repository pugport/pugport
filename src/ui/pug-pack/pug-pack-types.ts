import type { ReactNode } from 'react';
import type { AppState, Conversation, ConversationMessage, Project, RunRecord, Workflow } from '../../shared/types';
import type { SwarmMessage } from '../../shared/swarm';
import type { Api, Notice } from '../Workspace';
import type { SwarmCommunication, SwarmMemberView, SwarmPlanView } from '../SwarmWorkspace';
import type { PugAssignment } from './pug-roster';
import type { PugStatusTone } from './PugPixelAvatars';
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

export function pugMemberTone(member: SwarmMemberView): PugStatusTone {
  const status = member.workflow.status;
  if (status === 'planning' || status === 'running' || status === 'waiting-approval') return 'running';
  if (PUG_ACTIVE_STATUSES.includes(status)) return 'waiting';
  if (status === 'completed') return 'done';
  return 'stopped';
}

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

export type PugPackFanOutResult = {
  sent: number;
  queued: number;
  skippedExternal: number;
  failed: Array<{ memberId: string; role: string; error: string }>;
};

export type PugPackSharedProps = {
  conversation: Conversation;
  project?: Project;
  state: AppState;
  runs: RunRecord[];
  workflows: Workflow[];
  members: SwarmMemberView[];
  roster: ReadonlyMap<string, PugAssignment>;
  plan?: SwarmPlanView;
  saved?: string;
  communications: SwarmCommunication[];
  memberMessages: SwarmMessage[];
  allMessages: ConversationMessage[];
  loading: boolean;
  error?: string;
  onInspect: (runId: string) => void;
};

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
