import { BrowserWindow, type BrowserWindowConstructorOptions, type WebContents } from 'electron';
import { isAppPageRequest } from '../shared/local-page.ts';
import {
  apiBillingActions,
  apiBillingPartition,
  apiBillingTargetPattern,
  openAiBillingLoginPage,
  openAiBillingOrigin,
  openAiBillingReadPage,
  type ApiBillingRequest,
  type ApiBillingResult,
} from '../shared/api-billing.ts';
import { openAiBillingLoginRequired, parseOpenAiBillingReading } from '../server/api-budget-sync.ts';

/*
 * Reads an OpenAI API card's real credit balance from platform.openai.com, in a browser profile of its own per card
 * (never the user's Chrome, its cookies or the Keychain). The user signs in once in a visible window; later reads load
 * the billing page in a hidden, non-focusable window that is destroyed afterwards. Only the billing JSON the page
 * itself fetches from platform.openai.com / api.openai.com and the page's visible text are read, and only the parsed
 * balance leaves this file: no cookie, header or response body is logged or stored.
 */

export type ApiBillingOptions = {
  /** PugPort's own local port: the billing page may never reach it. */
  port: number;
  /** Brings the sign-in window to the front (tests record it instead). */
  present?: (window: BrowserWindow) => void;
  windowOptions?: BrowserWindowConstructorOptions;
  /** How long a hidden read may take. */
  readTimeoutMs?: number;
  /** How long the sign-in window waits for the user. */
  loginTimeoutMs?: number;
  /**
   * How long a hidden read lets the page rest on an OpenAI sign-in page before calling it an interactive sign-in:
   * a silent single sign-on passes through auth.openai.com and comes back to platform.openai.com by itself.
   */
  ssoSettleMs?: number;
  pollMs?: number;
};

const billingHosts = new Set(['platform.openai.com', 'api.openai.com']);
/** OpenAI's own sign-in origins, which a silent single sign-on passes through in a hidden read. */
const authOrigins = new Set(['https://auth.openai.com', 'https://auth0.openai.com']);
const loginRequired: ApiBillingResult = {
  ok: false,
  code: 'login-required',
  message: 'OpenAI 网页登录已过期，请重新登录同步。',
};
/** A navigation event's frame: Electron 44 passes details on the event; older listeners got it as an argument. */
const mainFrame = (event: unknown, legacy: unknown) => {
  const details = event as { isMainFrame?: unknown } | null;
  return typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : legacy !== false;
};
const billingPath = /billing|credit|grant|subscription|benefit|balance/i;
const maxBody = 262_144;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const host = (url: string) => URL.parse(url)?.hostname ?? '';

function validate(raw: unknown): ApiBillingRequest | undefined {
  const request = raw as Record<string, unknown> | null;
  if (!request || typeof request !== 'object') return;
  if (!(apiBillingActions as readonly unknown[]).includes(request.action)) return;
  if (typeof request.targetId !== 'string' || !apiBillingTargetPattern.test(request.targetId)) return;
  return { action: request.action as ApiBillingRequest['action'], targetId: request.targetId };
}

/** Billing JSON the page loads from OpenAI itself, kept in memory only for this window's parse. */
function observeBilling(contents: WebContents) {
  const bodies: string[] = [];
  const wanted = new Map<string, boolean>();
  const debug = contents.debugger;
  let attached = false;
  const message = (_event: unknown, method: string, params: any) => {
    if (method === 'Network.requestWillBeSent') {
      const url = URL.parse(String(params?.request?.url ?? ''));
      if (
        url?.protocol === 'https:' &&
        billingHosts.has(url.hostname) &&
        params.request.method === 'GET' &&
        billingPath.test(url.pathname) &&
        wanted.size < 64
      )
        wanted.set(params.requestId, false);
    } else if (method === 'Network.responseReceived' && wanted.has(params.requestId)) {
      const status = Number(params.response?.status);
      wanted.set(
        params.requestId,
        status >= 200 && status < 300 && /json/i.test(String(params.response?.mimeType ?? '')),
      );
    } else if (method === 'Network.loadingFinished' && wanted.has(params.requestId)) {
      const ready = wanted.get(params.requestId);
      wanted.delete(params.requestId);
      if (!ready || !(params.encodedDataLength <= maxBody) || bodies.length >= 20) return;
      void debug
        .sendCommand('Network.getResponseBody', { requestId: params.requestId })
        .then((result: { body?: string; base64Encoded?: boolean }) => {
          if (typeof result?.body === 'string' && !result.base64Encoded && result.body.length <= maxBody)
            bodies.push(result.body);
        })
        .catch(() => undefined);
    } else if (method === 'Network.loadingFailed') wanted.delete(params.requestId);
  };
  try {
    if (!debug.isAttached()) {
      debug.attach('1.3');
      attached = true;
      debug.on('message', message);
      void debug
        .sendCommand('Network.enable', { maxTotalBufferSize: 1_048_576, maxResourceBufferSize: maxBody })
        .catch(() => undefined);
    }
  } catch {
    /* Without the debugger the page's visible text is still read. */
  }
  return {
    bodies: () => [...bodies],
    stop() {
      try {
        debug.removeListener('message', message);
        if (attached && debug.isAttached()) debug.detach();
      } catch {
        /* The closed window may have detached already. */
      }
      attached = false;
    },
  };
}

export class ApiBillingBridge {
  private readonly running = new Map<string, Promise<ApiBillingResult>>();
  private readonly loginWindows = new Map<string, BrowserWindow>();
  private readonly readWindows = new Set<BrowserWindow>();
  /** Sign-in pop-ups each billing window opened; they close with it. */
  private readonly children = new Map<BrowserWindow, Set<BrowserWindow>>();
  private readonly hardened = new Set<string>();
  private disposed = false;
  constructor(private readonly options: ApiBillingOptions) {}

  /** Session partitions used, so their stored sign-in can be written out before an early exit. */
  get partitions(): string[] {
    return [...this.hardened];
  }

  handle(raw: unknown): Promise<ApiBillingResult> {
    const request = validate(raw);
    if (!request) return Promise.resolve({ ok: false, code: 'error', message: '请求无效。' });
    if (this.disposed) return Promise.resolve({ ok: false, code: 'closed' });
    // A second click while the sign-in window is open brings it forward and waits for the same result.
    const login = this.loginWindows.get(request.targetId);
    if (login && !login.isDestroyed()) this.present(login);
    const running = this.running.get(request.targetId);
    if (running) return running;
    const next = (
      request.action === 'openai-billing-login' ? this.login(request.targetId) : this.read(request.targetId)
    )
      .catch((): ApiBillingResult => ({ ok: false, code: 'error', message: '读取 OpenAI 账单页失败，请稍后再试。' }))
      .finally(() => this.running.delete(request.targetId));
    this.running.set(request.targetId, next);
    return next;
  }

  dispose() {
    this.disposed = true;
    for (const window of [...this.loginWindows.values(), ...this.readWindows])
      if (!window.isDestroyed()) window.destroy();
    for (const children of this.children.values())
      for (const child of children) if (!child.isDestroyed()) child.destroy();
    this.children.clear();
    this.loginWindows.clear();
    this.readWindows.clear();
  }

  /** Pop-ups a window opened, for tests and for closing them with it. */
  childWindows(window: BrowserWindow): BrowserWindow[] {
    return [...(this.children.get(window) ?? [])];
  }

  /** A sign-in pop-up: https only, no pop-ups of its own, and gone when its window closes. */
  private adopt(parent: BrowserWindow, child: BrowserWindow) {
    const children = this.children.get(parent);
    if (!children || parent.isDestroyed() || this.disposed) {
      child.destroy();
      return;
    }
    children.add(child);
    const contents = child.webContents;
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const httpsOnly = (event: { preventDefault(): void }, url: string) => {
      if (URL.parse(url)?.protocol !== 'https:') event.preventDefault();
    };
    contents.on('will-navigate', httpsOnly);
    contents.on('will-redirect', httpsOnly);
    child.once('closed', () => children.delete(child));
  }

  private create(targetId: string, visible: boolean) {
    const partition = apiBillingPartition(targetId);
    const window = new BrowserWindow({
      width: 1100,
      height: 860,
      autoHideMenuBar: true,
      title: '登录 OpenAI 平台 · 用于同步 API 余额 · PugPort',
      ...(visible ? this.options.windowOptions : {}),
      show: false,
      ...(visible ? {} : { focusable: false, skipTaskbar: true }),
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        spellcheck: false,
        disableDialogs: !visible,
        partition,
      },
    });
    const contents = window.webContents;
    if (!this.hardened.has(partition)) {
      this.hardened.add(partition);
      const session = contents.session;
      session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      session.setPermissionCheckHandler(() => false);
      // Never PugPort's own local server or this computer's files.
      session.webRequest.onBeforeRequest((details, callback) =>
        callback({ cancel: details.url.startsWith('file:') || isAppPageRequest(details.url, this.options.port) }),
      );
    }
    // Signing in may need a provider pop-up (Google, Microsoft, Apple); it stays in this card's profile.
    contents.setWindowOpenHandler(({ url }) =>
      visible && URL.parse(url)?.protocol === 'https:'
        ? {
            action: 'allow',
            overrideBrowserWindowOptions: {
              autoHideMenuBar: true,
              webPreferences: { partition, contextIsolation: true, sandbox: true, nodeIntegration: false },
            },
          }
        : { action: 'deny' },
    );
    this.children.set(window, new Set());
    contents.on('did-create-window', (child) => this.adopt(window, child));
    window.once('closed', () => {
      for (const child of this.children.get(window) ?? []) if (!child.isDestroyed()) child.destroy();
      this.children.delete(window);
    });
    window.on('page-title-updated', (event) => event.preventDefault());
    return window;
  }

  /**
   * Main-frame navigation: https only. The sign-in window may visit any https sign-in page. A hidden read stays on
   * platform.openai.com and OpenAI's own sign-in origins (a silent single sign-on); anything else means the user has
   * to sign in interactively. Redirects inside frames (payment, bot-check or sign-in iframes) are the page's own.
   */
  private guard(window: BrowserWindow, visible: boolean, leftPlatform: () => void, navigated: () => void) {
    const check = (event: { preventDefault(): void }, url: string, main: boolean) => {
      if (!main) return;
      const parsed = URL.parse(url);
      if (parsed?.protocol !== 'https:') return event.preventDefault();
      if (!visible && parsed.origin !== openAiBillingOrigin && !authOrigins.has(parsed.origin)) {
        event.preventDefault();
        return leftPlatform();
      }
      navigated();
    };
    window.webContents.on('will-navigate', (event, url) => check(event, url, mainFrame(event, true)));
    window.webContents.on('will-redirect', (event, url, _inPlace, isMainFrame) =>
      check(event, url, mainFrame(event, isMainFrame)),
    );
    window.webContents.on('did-navigate', () => navigated());
  }

  private async load(window: BrowserWindow, url: string) {
    // A redirect while loading (to the sign-in page) aborts the first navigation; that is not a failure.
    await window.loadURL(url).catch((error: unknown) => {
      if (!/ERR_ABORTED|\(-3\)/.test(String(error))) throw error;
    });
  }

  private async pageText(contents: WebContents): Promise<string> {
    if (host(contents.getURL()) !== 'platform.openai.com') return '';
    const text = await contents
      .executeJavaScriptInIsolatedWorld(1078, [
        { code: `(document.body && document.body.innerText || '').slice(0, 20000)` },
      ])
      .catch(() => '');
    return typeof text === 'string' ? text : '';
  }

  /** Polls the page until a balance is readable, the page asks to sign in, or the time runs out. */
  private async watch(
    window: BrowserWindow,
    observed: { bodies(): string[] },
    until: number,
    signedOut: () => boolean,
    visible: boolean,
    lastNavigation: () => number = () => 0,
  ): Promise<ApiBillingResult> {
    const contents = window.webContents;
    let found: ReturnType<typeof parseOpenAiBillingReading>;
    let since = 0;
    let movedToGrants = false;
    let onPlatformSince = 0;
    let onSignIn = false;
    while (Date.now() < until && !this.disposed && !window.isDestroyed()) {
      await pause(this.options.pollMs ?? 1000);
      if (window.isDestroyed()) break;
      const url = contents.getURL();
      const text = await this.pageText(contents);
      if (signedOut()) return loginRequired;
      if (!visible) {
        // A silent single sign-on passes through the sign-in page; only one that stays there needs the user.
        onSignIn = !!url && openAiBillingLoginRequired({ url, text });
        if (onSignIn) {
          if (Date.now() - lastNavigation() >= (this.options.ssoSettleMs ?? 8000)) return loginRequired;
          continue;
        }
      }
      if (visible && (!url || openAiBillingLoginRequired({ url, text }))) {
        onPlatformSince = 0;
        continue;
      }
      onPlatformSince ||= Date.now();
      const reading = parseOpenAiBillingReading([...observed.bodies(), text]);
      if (reading) {
        found = reading;
        since ||= Date.now();
        // A balance can arrive before the renewal time does; wait briefly for the rest.
        if (reading.expiresAt || Date.now() - since >= 3000) break;
      } else if (visible && !movedToGrants && Date.now() - onPlatformSince > 8000) {
        // Signed in on the overview page without a readable balance: the credit grants page lists it.
        movedToGrants = true;
        await this.load(window, openAiBillingReadPage).catch(() => undefined);
      }
    }
    if (found) return { ok: true, billing: found };
    if (window.isDestroyed()) return { ok: false, code: 'closed' };
    // Still on the sign-in page when the time ran out: it never came back to platform.openai.com by itself.
    if (onSignIn) return loginRequired;
    return { ok: false, code: 'timeout', message: 'OpenAI 账单页没有显示可读的余额，请稍后再试。' };
  }

  private async read(targetId: string): Promise<ApiBillingResult> {
    const window = this.create(targetId, false);
    this.readWindows.add(window);
    let left = false;
    let navigatedAt = Date.now();
    this.guard(
      window,
      false,
      () => (left = true),
      () => (navigatedAt = Date.now()),
    );
    const observed = observeBilling(window.webContents);
    try {
      const until = Date.now() + (this.options.readTimeoutMs ?? 45_000);
      await this.load(window, openAiBillingReadPage);
      return await this.watch(
        window,
        observed,
        until,
        () => left,
        false,
        () => navigatedAt,
      );
    } catch {
      return left ? loginRequired : { ok: false, code: 'load-failed', message: '打不开 OpenAI 账单页，请检查网络。' };
    } finally {
      observed.stop();
      this.readWindows.delete(window);
      if (!window.isDestroyed()) window.destroy();
    }
  }

  private async login(targetId: string): Promise<ApiBillingResult> {
    const window = this.create(targetId, true);
    this.loginWindows.set(targetId, window);
    this.guard(
      window,
      true,
      () => undefined,
      () => undefined,
    );
    const observed = observeBilling(window.webContents);
    let closed = false;
    window.once('closed', () => (closed = true));
    try {
      const until = Date.now() + (this.options.loginTimeoutMs ?? 600_000);
      await this.load(window, openAiBillingLoginPage).catch(() => undefined);
      this.present(window);
      const result = await this.watch(window, observed, until, () => false, true);
      if (result.ok || !closed) return result;
    } finally {
      observed.stop();
      if (this.loginWindows.get(targetId) === window) this.loginWindows.delete(targetId);
      if (!window.isDestroyed()) window.destroy();
    }
    // The user closed the window: signed in by now, the hidden read finds the balance; otherwise it says so.
    return this.disposed ? { ok: false, code: 'closed' } : this.read(targetId);
  }

  private present(window: BrowserWindow) {
    if (this.options.present) return this.options.present(window);
    if (window.isMinimized()) window.restore();
    window.show();
    window.moveTop();
    window.focus();
  }
}
