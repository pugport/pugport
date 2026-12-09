import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import type { AccountService } from './account-service.ts';

/** All secret handoff is Node IPC. Even an authenticated renderer/owner cannot use HTTP for it. */
export function accountRoutes(app: Express, account: AccountService) {
  app.use(/^\/api\/account\/internal/, (_req, res) => {
    res.status(403).json({ error: 'MAIN_PROCESS_ONLY' });
  });
  app.get('/api/account', (_req, res) => res.json(account.view()));
  const post = (path: string, run: (req: Request) => unknown | Promise<unknown>) =>
    app.post(`/api/account/${path}`, async (req: Request, res: Response) => {
      try {
        res.json(await run(req));
      } catch (error) {
        const code =
          error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'INVALID_ACCOUNT_REQUEST';
        res.status(400).json({ error: code });
      }
    });
  for (const action of ['sign-in', 'cancel'] as const) post(action, () => account.action(action));
  post('sign-out', (req) => {
    const body = z
      .object({
        sessionId: z.string().optional(),
        clearLocalData: z.literal(true).optional(),
        confirmed: z.literal(true).optional(),
        acceptUnuploaded: z.number().int().min(0).max(1_000_000_000).optional(),
        // The owner chose to clear although the cloud could not be confirmed online to hold this computer's data.
        acceptUnconfirmed: z.literal(true).optional(),
      })
      .strict()
      .parse(req.body ?? {});
    if (!body.clearLocalData) return account.signOut();
    // Clearing deletes data: it needs this sign-in's id and an explicit confirmation, never just the tick.
    account.assertSession(body.sessionId);
    if (!body.confirmed) throw Error('CLEAR_CONFIRMATION_REQUIRED');
    return account.signOut({
      clearLocalData: true,
      ...(body.acceptUnuploaded !== undefined ? { acceptUnuploaded: body.acceptUnuploaded } : {}),
      ...(body.acceptUnconfirmed ? { acceptUnconfirmed: true } : {}),
    });
  });
  // A clearing that did not finish: try again now (it deletes only what it recorded), or keep what is left.
  post('clear-retry', (req) => {
    z.object({ confirmed: z.literal(true) })
      .strict()
      .parse(req.body ?? {});
    return account.retryClearing();
  });
  post('clear-dismiss', (req) => {
    z.object({ confirmed: z.literal(true) })
      .strict()
      .parse(req.body ?? {});
    return account.dismissClearing();
  });
  post('clear-preview', (req) => {
    account.assertSession(req.body?.sessionId);
    return account.clearPreview();
  });
  post('merge', (req) => {
    account.assertSession(req.body?.sessionId);
    const body = z
      .object({
        confirmed: z.literal(true),
        allowAccountChange: z.boolean().optional(),
        keepAccountItems: z.boolean().optional(),
      })
      .parse(req.body);
    return account.merge(body.confirmed, body.allowAccountChange === true, body.keepAccountItems === true);
  });
  post('delete-cloud', (req) => {
    account.assertSession(req.body?.sessionId);
    return account.deleteCloud(z.object({ confirmed: z.literal(true) }).parse(req.body).confirmed);
  });
}
