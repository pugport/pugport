import type { Workflow } from '../../shared/types';
import { swarmAgents, swarmRoot } from '../../shared/swarm';
import { memberState, type SwarmMemberView } from '../SwarmWorkspace';

export type PugPackPresence = { memberCount: number; activeCount: number };

const none: PugPackPresence = { memberCount: 0, activeCount: 0 };
const active = (workflow: Workflow) => {
  const tone = memberState({ workflow } as SwarmMemberView);
  return tone === 'running' || tone === 'waiting';
};

/**
 * The current pack in one conversation's tasks, from task structure alone. A chat counts as having a pack only once
 * someone was delegated work; a lone main-agent task is an ordinary chat. The current pack is the one still working,
 * else the newest. Archived members stay out, so a finished pack fades from the sidebar.
 */
export function pugPackPresence(workflows: readonly Workflow[]): PugPackPresence {
  const live = workflows.filter((workflow) => !workflow.deletedAt);
  if (!live.some((workflow) => workflow.delegation)) return none;
  const roots = new Set(live.map((workflow) => swarmRoot(workflow.id, live)).filter((id): id is string => !!id));
  const packs = [...roots]
    .map((id) => swarmAgents(id, live).filter((agent) => !agent.workflow.archivedAt))
    .filter((agents) => agents.some((agent) => agent.parentId));
  const newest = (agents: (typeof packs)[number]) =>
    agents.find((agent) => !agent.parentId)?.workflow.createdAt ?? agents[0]?.workflow.createdAt ?? '';
  const current =
    packs.find((agents) => agents.some((agent) => active(agent.workflow))) ??
    packs.sort((a, b) => newest(b).localeCompare(newest(a)))[0];
  if (!current) return none;
  return {
    memberCount: current.length,
    activeCount: current.filter((agent) => active(agent.workflow)).length,
  };
}
