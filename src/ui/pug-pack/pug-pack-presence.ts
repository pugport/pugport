import type { Workflow } from '../../shared/types';
import { swarmAgents, swarmRoot } from '../../shared/swarm';
import { memberState, type SwarmMemberView } from '../SwarmWorkspace';

export type PugPackPresence = { memberCount: number; activeCount: number };

const none: PugPackPresence = { memberCount: 0, activeCount: 0 };
/** A finished pack stays in the sidebar for a day after its last member finished, then fades. */
export const PUG_PACK_RECENT_MS = 24 * 60 * 60 * 1000;
const active = (workflow: Workflow) => {
  const tone = memberState({ workflow } as SwarmMemberView);
  return tone === 'running' || tone === 'waiting';
};

/**
 * The current pack in one conversation's tasks, from task structure alone. A chat counts as having a pack only once
 * someone was delegated work; a lone main-agent task is an ordinary chat. The current pack is the one still working,
 * else the newest. Archived members stay out, and a pack nobody is working in counts only while one of its members
 * finished within the last 24 hours, so old packs fade from the sidebar.
 */
export function pugPackPresence(workflows: readonly Workflow[], now: number = Date.now()): PugPackPresence {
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
  const working = current.some((agent) => active(agent.workflow));
  if (!working) {
    const lastActivity = Math.max(
      ...current.map((agent) =>
        Date.parse(agent.workflow.endedAt ?? agent.workflow.updatedAt ?? agent.workflow.createdAt),
      ),
    );
    if (!Number.isFinite(lastActivity) || now - lastActivity > PUG_PACK_RECENT_MS) return none;
  }
  return {
    memberCount: current.length,
    activeCount: current.filter((agent) => active(agent.workflow)).length,
  };
}
