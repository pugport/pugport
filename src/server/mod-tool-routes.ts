import type { Express, NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import {
  modToolAccessRequestSchema,
  modToolErrorCopy,
  modToolSettleSchema,
  modToolTryRequestSchema,
  type ModToolTryResult,
  type ModToolsList,
} from '../shared/mod-tools.ts';
import { ModToolError, type ModTools } from './mod-tools.ts';

/**
 * Store controls and the window's half of a tool call. Mount after the loopback/origin/token checks and
 * ownerApiGuard: every write here is the desktop window's alone, so an executor cannot allow itself a Mod.
 */
export function registerModToolRoutes(app: Express, tools: ModTools) {
  const callId = (req: Request) => z.string().uuid().parse(req.params.id);
  app.get('/api/mod-tools', (_req, res) => res.json({ mods: tools.list() } satisfies ModToolsList));
  app.put('/api/mod-tools/:modId/access', (req, res) =>
    res.json(tools.setAccess(req.params.modId, modToolAccessRequestSchema.parse(req.body).enabled)),
  );
  app.post('/api/mod-tools/:modId/try', async (req, res) => {
    const { tool, arguments: args = {} } = modToolTryRequestSchema.parse(req.body);
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const { json } = await tools.call({
      modId: req.params.modId,
      tool,
      args,
      agent: false,
      signal: abort.signal,
    });
    res.json({ result: JSON.parse(json) } satisfies ModToolTryResult);
  });
  app.post('/api/mod-tool-calls/:id/claim', (req, res) => res.json(tools.claim(callId(req))));
  app.post('/api/mod-tool-calls/:id/start', (req, res) => res.json(tools.start(callId(req))));
  app.post('/api/mod-tool-calls/:id/settle', (req, res) => {
    tools.settle(callId(req), modToolSettleSchema.parse(req.body));
    res.json({});
  });
  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent || !(error instanceof ModToolError)) return next(error);
    // `error` is interface copy; `detail` carries the specifics, such as the Mod's own error text.
    res.status(error.status).json({ error: modToolErrorCopy[error.code], code: error.code, detail: error.message });
  });
}
