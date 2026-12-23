import type { ReactNode } from 'react';
import type { AppState, Conversation, Workflow } from '../../shared/types';
import type { Api, Notice } from '../Workspace';
import { memberState, type SwarmFanOutResult, type SwarmMemberView } from '../SwarmWorkspace';
import type { PugPackTemplate } from './pug-pack-templates';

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
  id: string;
  at: string;
  source: 'human' | 'agent';
  fromMemberId?: string;
  fromLabel: string;
  toMemberId: string;
  toLabel: string;
  text: string;
  status?: string;
};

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
  /** Opens this member's details once it has loaded. */
  initialMemberId?: string;
  /**
   * Shows the chosen member's details somewhere else, such as the window's shared side panel. Without it they open
   * in a side sheet over the pack.
   */
  renderMemberPanel?: (panel: PugMemberPanel) => ReactNode;
};

/** Everything a side panel needs to show one member. */
export type PugMemberPanel = {
  member: SwarmMemberView;
  /** Ready to show as written (translate="no"). */
  title: string;
  status: string;
  avatar: ReactNode;
  content: ReactNode;
  onClose: () => void;
};
