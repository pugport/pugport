type DeleteOptions = { url: string; serviceKey: string; fetch?: typeof fetch; now?: () => number };

/** Seconds since the session's Google (OAuth) sign-in within which the account may be deleted. */
export const reauthWindowSeconds = 300;

export function allowedOrigin(origin: string): boolean {
  return origin === 'https://account.pugport.com' || /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(origin);
}

function claims(token: string): Record<string, unknown> | undefined {
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(part.padEnd(Math.ceil(part.length / 4) * 4, '=')), (c) => c.charCodeAt(0));
    const value = JSON.parse(new TextDecoder().decode(bytes));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The newest OAuth entry of the session's `amr` claim, in seconds. Refreshing a session keeps it. */
function oauthSignInAt(amr: unknown): number | undefined {
  const times = (Array.isArray(amr) ? amr : [])
    .filter((entry) => entry?.method === 'oauth' && Number.isFinite(entry.timestamp))
    .map((entry) => Number(entry.timestamp));
  return times.length ? Math.max(...times) : undefined;
}

export function createDeleteAccountHandler(options: DeleteOptions) {
  const fetcher = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const base = options.url.replace(/\/$/, '');
  const backend = (path: string, init: RequestInit = {}, token = options.serviceKey) =>
    fetcher(`${base}${path}`, {
      ...init,
      headers: { apikey: options.serviceKey, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(15000),
      redirect: 'error',
    });

  return async (request: Request): Promise<Response> => {
    const origin = request.headers.get('origin');
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      vary: 'Origin',
    };
    if (origin !== null && allowedOrigin(origin)) {
      headers['access-control-allow-origin'] = origin;
      headers['access-control-allow-methods'] = 'POST, OPTIONS';
      headers['access-control-allow-headers'] = 'authorization, apikey, content-type, x-client-info';
      headers['access-control-max-age'] = '600';
    }
    const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers });
    // Requests without Origin are not from a browser page; the bearer token still decides.
    if (origin !== null && !allowedOrigin(origin)) return json({ error: 'origin_not_allowed' }, 403);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    try {
      const token = /^Bearer ([A-Za-z0-9._-]+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
      if (!token) return json({ error: 'auth_required' }, 401);
      // Auth checks the signature, expiry and that the session still exists (a global sign-out ends it).
      const auth = await backend('/auth/v1/user', {}, token);
      if (auth.status === 401 || auth.status === 403) return json({ error: 'auth_required' }, 401);
      if (!auth.ok) return json({ error: 'service_unavailable' }, 502);
      const user = (await auth.json()) as { id?: unknown };
      const payload = claims(token);
      if (typeof user.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(user.id) || payload?.sub !== user.id)
        return json({ error: 'auth_required' }, 401);
      // amr is per session, unlike auth.users.last_sign_in_at, which a sign-in on another computer also moves.
      const signedInAt = oauthSignInAt(payload.amr);
      const age = signedInAt === undefined ? Infinity : now() / 1000 - signedInAt;
      if (!(age <= reauthWindowSeconds && age >= -60)) return json({ error: 'reauth_required' }, 401);

      const cleanup = await backend('/rest/v1/rpc/delete_account_data', {
        method: 'POST',
        body: JSON.stringify({ p_user: user.id }),
      });
      if (!cleanup.ok) {
        const failed = (await cleanup.text()).includes('VAULT_CLEANUP_FAILED');
        return json({ error: failed ? 'cleanup_failed' : 'service_unavailable' }, failed ? 500 : 502);
      }
      const removed = await backend(`/auth/v1/admin/users/${user.id}`, {
        method: 'DELETE',
        body: JSON.stringify({ should_soft_delete: false }),
      }).catch(() => undefined);
      // 404: a parallel request already deleted the user after this one passed the session check.
      if (!removed || (!removed.ok && removed.status !== 404)) return json({ error: 'delete_failed' }, 502);
      return json({ deleted: true }, 200);
    } catch {
      return json({ error: 'service_unavailable' }, 502);
    }
  };
}
