import type { Express } from 'express';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { diagnosticEvent } from '../shared/run-event-diagnostic.ts';
import { safeToolEventValue } from '../shared/tool-event-data.ts';
import type { RunRecord } from '../shared/types.ts';

/** The file can leave this computer: fields and events get the same redaction as the raw events view. */
export function runExport(run: RunRecord, exportedAt: string) {
  const { events, ...fields } = run;
  const safe = safeToolEventValue(fields) as Record<string, unknown>;
  // A token count is a number, not a credential, but its key name matches the secret-key rule.
  if (run.context && Number.isFinite(run.context.tokens))
    safe.context = { ...(safe.context as object), tokens: run.context.tokens };
  return {
    schemaVersion: 1,
    redacted: true,
    exportedAt,
    run: {
      ...safe,
      events: events.flatMap((event, index) => (event.type === 'reasoning' ? [] : [diagnosticEvent(event, index)])),
    },
    note: '保存任务与可见输出；不包含凭据、隐藏推理或原生进程状态。迁移到其他设备需要重新绑定项目目录与登录。',
  };
}

export function runExportRoutes(app: Express, dataDir: string, read: (id: string) => RunRecord | undefined) {
  app.post('/api/runs/:id/export', async (req, res) => {
    const run = read(req.params.id);
    if (!run) {
      res.status(404).json({ error: '任务记录不存在' });
      return;
    }
    const dir = join(dataDir, 'exports');
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${run.id}.json`);
    await writeFile(path, JSON.stringify(runExport(run, new Date().toISOString()), null, 2));
    res.json({ path });
  });
}
