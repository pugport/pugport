import type { Express, Response } from 'express';
import { z } from 'zod';
import { builtinBotTemplates } from '../shared/bots.ts';
import { BotError, type BotsService } from './bots.ts';

function sendError(res: Response, error: unknown) {
  if (error instanceof BotError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof z.ZodError) {
    res.status(422).json({
      error: error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('\n'),
      code: 'invalid_input',
    });
    return;
  }
  const message = error instanceof Error ? error.message : '请求失败';
  res.status(400).json({ error: message.slice(0, 4000) });
}

async function handle(res: Response, work: () => Promise<void>) {
  try {
    await work();
  } catch (error) {
    sendError(res, error);
  }
}

/**
 * Mounted after main.ts's localhost, origin, and session-token guards.
 * Wave 2B shell-wiring mounts this with `botRoutes(app, bots)`.
 */
export function botRoutes(app: Express, bots: BotsService) {
  app.get('/api/bots', async (_req, res) =>
    handle(res, async () => {
      res.json({ bots: await bots.list(), templates: builtinBotTemplates });
    }),
  );

  app.post('/api/bots', async (req, res) =>
    handle(res, async () => {
      res.status(201).json(await bots.create(req.body));
    }),
  );

  app.get('/api/bots/:id', async (req, res) =>
    handle(res, async () => {
      res.json(await bots.get(req.params.id));
    }),
  );

  app.patch('/api/bots/:id', async (req, res) =>
    handle(res, async () => {
      res.json(await bots.update(req.params.id, req.body));
    }),
  );

  app.delete('/api/bots/:id', async (req, res) =>
    handle(res, async () => {
      await bots.remove(req.params.id);
      res.json({ ok: true });
    }),
  );

  app.post('/api/bots/:id/run', async (req, res) =>
    handle(res, async () => {
      res.json(await bots.runNow(req.params.id));
    }),
  );

  app.post('/api/bots/:id/stop', async (req, res) =>
    handle(res, async () => {
      res.json(await bots.stop(req.params.id));
    }),
  );
}
