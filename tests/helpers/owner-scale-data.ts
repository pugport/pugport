import { join } from 'node:path';
import type { RunRecord, Workflow } from '../../src/shared/types.ts';

// Structural, so scripts/bench-backend.mts can seed another checkout's Store and WorkspaceStore too.
type RunWriter = { saveRun(run: RunRecord): void };
type RecordWriter = {
  transaction<T>(work: () => T): T;
  save(kind: string, id: string, owner: string, value: unknown): void;
};

export const ownerScale = { projects: 180, workflows: 800, runs: 3000 } as const;

/**
 * Synthetic owner-scale history: 180 projects and conversations (the last one deleted), 800 tasks with one user
 * message each (those after the first 180 are settled delegated children), and 3000 completed runs.
 */
export function seedOwnerScaleData(store: RunWriter, records: RecordWriter, root: string, scale = 1) {
  const projects = Math.max(1, Math.round(ownerScale.projects * scale));
  const workflows = Math.max(1, Math.round(ownerScale.workflows * scale));
  const runs = Math.max(1, Math.round(ownerScale.runs * scale));
  const stamp = '2026-01-01T00:00:00.000Z';
  records.transaction(() => {
    for (let i = 0; i < projects; i++) {
      records.save('project', `p${i}`, `p${i}`, {
        id: `p${i}`,
        name: 'Synthetic',
        path: join(root, `p${i}`),
        createdAt: stamp,
        updatedAt: stamp,
        localMemory: { exportEnabled: false, cliEnabled: false },
      });
      records.save('conversation', `c${i}`, `p${i}`, {
        id: `c${i}`,
        projectId: `p${i}`,
        title: 'Synthetic',
        ...(i === projects - 1 ? { deletedAt: stamp } : {}),
        createdAt: stamp,
        updatedAt: stamp,
      });
    }
    for (let i = 0; i < workflows; i++) {
      const workflow: Workflow = {
        id: `w${i}`,
        projectId: `p${i % projects}`,
        conversationId: `c${i % projects}`,
        userMessageId: `m${i}`,
        input: {
          content: 'Synthetic task',
          mode: 'build',
          permissionMode: 'read-only',
          executionPolicy: 'cli-first',
        },
        status: i === 0 ? 'blocked' : 'completed',
        ...(i > projects
          ? { delegation: { parentId: `w${i % projects}`, role: 'worker' as const, requestId: `request-${i}` } }
          : {}),
        phase: 'execute',
        plan: [],
        runIds: [],
        memoryRevision: 0,
        memoryExcerpt: '',
        createdAt: stamp,
        updatedAt: stamp,
      };
      records.save('workflow', workflow.id, workflow.conversationId, workflow);
      records.save('message', `m${i}`, workflow.conversationId, {
        id: `m${i}`,
        conversationId: workflow.conversationId,
        role: 'user',
        content: 'Synthetic',
        workflowId: workflow.id,
        createdAt: stamp,
      });
    }
    for (let i = 0; i < runs; i++) {
      store.saveRun({
        id: `r${i}`,
        workflowId: `w${i % workflows}`,
        prompt: 'Synthetic',
        projectPath: root,
        kind: 'routine',
        status: 'completed',
        startedAt: stamp,
        output: 'Synthetic output'.repeat(50),
        events: [],
        route: { runtimeId: 'synthetic', model: 'synthetic', kind: 'routine', reasons: [], warnings: [] },
      });
    }
  });
  return { projects, conversations: projects, workflows, messages: workflows, runs };
}
