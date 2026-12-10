import { readdir } from 'node:fs/promises';
import type { Express } from 'express';
import { findMoveJournal } from './file-manager-journals.ts';
import { journalDirectory, legacyJournalDirectories, undoOrganize } from './file-manager.ts';
import type { Conversation, Project } from '../shared/types.ts';
import type { WorkspaceStore } from './workspace-store.ts';

/** Resolve a requested journal id strictly against existing directory entries so request text never enters a file path. */
async function resolveExistingJournalId(folders: string[], requestedId: string): Promise<string | undefined> {
  const expectedFile = `${requestedId}.json`;
  for (const folder of folders) {
    const names = await readdir(folder).catch(() => [] as string[]);
    const match = names.find((name) => name === expectedFile);
    if (match) return match.slice(0, -'.json'.length);
  }
  return undefined;
}

/**
 * Story Trajectory → "undo" on a file change: puts back one tidy-up (organize_files journal) that ran in this
 * conversation, through the same guarded undo the agent's undo_organize tool uses. The journal must belong to the
 * conversation, and only the conversation's project (and its managed child workspaces) can be touched.
 */
export function organizeUndoRoutes(app: Express, deps: { store: WorkspaceStore; appRoot: string; dataDir: string }) {
  app.post('/api/conversations/:id/organize-undo', async (req, res) => {
    const conversation = deps.store.get<Conversation>('conversation', req.params.id);
    if (!conversation || conversation.deletedAt) {
      res.status(404).json({ error: '对话不存在。' });
      return;
    }
    const body = (req.body ?? {}) as { id?: unknown };
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (!/^[\w-]{1,100}$/.test(id) || Object.keys(body).some((key) => key !== 'id')) {
      res.status(400).json({ error: '无效的整理记录编号。' });
      return;
    }
    const project = deps.store.get<Project>('project', conversation.projectId);
    if (!project || project.removedAt) {
      res.status(404).json({ error: '项目不存在或已移除。' });
      return;
    }
    const folders = [journalDirectory(), ...legacyJournalDirectories()];
    const safeId = await resolveExistingJournalId(folders, id);
    const journal = safeId ? await findMoveJournal(folders, safeId) : undefined;
    if (!safeId || !journal || journal.conversationId !== conversation.id) {
      res.status(404).json({ error: `这个对话里没有编号为 ${id} 的整理记录。` });
      return;
    }
    const roots = new Set([project.path]);
    for (const workflow of deps.store.conversationWorkflows(conversation.id))
      if (workflow.executionWorkspace?.directory) roots.add(workflow.executionWorkspace.directory);
    try {
      const text = await undoOrganize(
        { id: safeId },
        { conversationId: conversation.id, appRoot: deps.appRoot, allowedRoots: [...roots], dataDir: deps.dataDir },
      );
      // What actually moved back, from the journal as undo left it: a partial or blocked undo is not reported as done.
      const after = (await findMoveJournal(folders, safeId)) ?? journal;
      const undone = after.moves.filter((move) => move.undo?.restoredAt).length;
      res.json({
        ok: true,
        alreadyUndone: !!journal.undoneAt,
        undone,
        remaining: after.moves.length - undone,
        text,
      });
    } catch (error) {
      res.status(409).json({ error: error instanceof Error ? error.message : '撤销失败。' });
    }
  });
}
