import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { before, test } from 'node:test';
import type { BrowserWindowConstructorOptions } from 'electron';
import { uiBundle, uiHarness } from './helpers/ui-harness.ts';

let code: string;
before(async () => {
  code = await uiBundle('src/electron/api-billing.ts');
});

/** Objects from the bundle's own realm, compared by value. */
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const grantsPage = 'https://platform.openai.com/settings/organization/billing/credit-grants';
const overviewPage = 'https://platform.openai.com/settings/organization/billing/overview';
const renewal = '2027-01-12T21:24:52.000Z';

type Scenario = {
  /** Where loading the page ends up (a sign-in redirect is announced with will-redirect first). */
  redirect?: string;
  /** false: the redirect happens inside an iframe (payment, bot check), not the page itself. */
  redirectMainFrame?: boolean;
  /** A silent single sign-on: the page comes back here by itself this long after the redirect. */
  returnTo?: { url: string; afterMs: number };
  text?: string;
  /** Billing responses the page fetches while loading, observed through the debugger. */
  responses?: { url: string; body: unknown; mimeType?: string }[];
};

function fixture(scenario: (window: FakeWindow) => Scenario) {
  const windows: FakeWindow[] = [];
  const presented: FakeWindow[] = [];
  const requested: string[] = [];
  const session = {
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    webRequest: { onBeforeRequest() {} },
  };
  class Debugger extends EventEmitter {
    attached = false;
    isAttached = () => this.attached;
    attach() {
      this.attached = true;
    }
    detach() {
      this.attached = false;
    }
    bodies = new Map<string, string>();
    async sendCommand(method: string, params: { requestId?: string }) {
      if (method === 'Network.getResponseBody') {
        requested.push(params.requestId!);
        return { body: this.bodies.get(params.requestId!), base64Encoded: false };
      }
      return {};
    }
  }
  class FakeWindow extends EventEmitter {
    destroyed = false;
    url = '';
    popup!: (details: { url: string }) => { action: string };
    readonly debug = new Debugger();
    webContents = Object.assign(new EventEmitter(), {
      session,
      debugger: this.debug,
      getURL: () => this.url,
      setWindowOpenHandler: (handler: typeof this.popup) => {
        this.popup = handler;
      },
      executeJavaScriptInIsolatedWorld: async () => scenario(this).text ?? '',
    });
    constructor(readonly options: BrowserWindowConstructorOptions) {
      super();
      windows.push(this);
    }
    async loadURL(url: string) {
      const { redirect, redirectMainFrame = true, returnTo, responses = [] } = scenario(this);
      let prevented = false;
      if (redirect) {
        this.webContents.emit(
          'will-redirect',
          { preventDefault: () => (prevented = true), isMainFrame: redirectMainFrame },
          redirect,
        );
        if (redirectMainFrame) {
          if (!prevented) this.url = redirect;
          if (!prevented && returnTo)
            setTimeout(() => {
              this.url = returnTo.url;
              this.webContents.emit('did-navigate', {}, returnTo.url);
            }, returnTo.afterMs);
          throw new Error('ERR_ABORTED (-3)');
        }
        assert.equal(prevented, false, 'a redirect inside a frame is never blocked');
      }
      this.url = url;
      responses.forEach((response, index) => {
        const requestId = `r${index}`;
        this.debug.bodies.set(requestId, JSON.stringify(response.body));
        const send = (method: string, params: unknown) => this.debug.emit('message', {}, method, params);
        send('Network.requestWillBeSent', { requestId, request: { url: response.url, method: 'GET' } });
        send('Network.responseReceived', {
          requestId,
          response: { url: response.url, status: 200, mimeType: response.mimeType ?? 'application/json' },
        });
        send('Network.loadingFinished', { requestId, encodedDataLength: 100 });
      });
    }
    isDestroyed() {
      return this.destroyed;
    }
    isMinimized() {
      return false;
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
    }
  }
  const require = createRequire(import.meta.url);
  const h = uiHarness(code, {
    require: (name: string) => (name === 'electron' ? { BrowserWindow: FakeWindow } : require(name)),
    setTimeout,
    clearTimeout,
  });
  const bridge = new h.exports.ApiBillingBridge({
    port: 1,
    pollMs: 1,
    readTimeoutMs: 200,
    loginTimeoutMs: 2000,
    ssoSettleMs: 60,
    present: (window: FakeWindow) => presented.push(window),
  });
  /** A pop-up the page opened, as Electron reports it with did-create-window. */
  const popup = (parent: FakeWindow) => {
    const child = new FakeWindow({}) as unknown as FakeWindow;
    windows.pop();
    (parent as any).webContents.emit('did-create-window', child, { url: 'https://accounts.google.com/' });
    return child;
  };
  return { bridge, windows, presented, requested, popup };
}
type FakeWindow = EventEmitter & {
  url: string;
  destroyed: boolean;
  options: BrowserWindowConstructorOptions;
  debug: EventEmitter & { attached: boolean };
  popup: (details: { url: string }) => { action: string };
  webContents: EventEmitter;
};
/** Emits a main-frame navigation and says whether the window stopped it. */
const navigate = (window: FakeWindow, url: string, event = 'will-navigate') => {
  let prevented = false;
  window.webContents.emit(event, { preventDefault: () => (prevented = true), isMainFrame: true }, url);
  return prevented;
};

test('a hidden read uses the card’s own profile in a non-focusable window, observes only OpenAI billing JSON, and destroys it', async () => {
  const f = fixture(() => ({
    text: `Credit grants  Credit remaining US$150.00 / US$200.00  Renews ${renewal}`,
    responses: [
      { url: 'https://platform.openai.com/api/billing/credit_grants', body: { total_available: 142.37 } },
      { url: 'https://tracker.example/api/billing/credit', body: { total_available: 999 } },
      { url: 'https://platform.openai.com/api/messages', body: { total_available: 888 } },
    ],
  }));
  const result = await f.bridge.handle({ action: 'openai-billing-read', targetId: 'api-openai' });
  assert.deepEqual(plain(result), { ok: true, billing: { remainingUsd: 142.37, monthlyUsd: 200, expiresAt: renewal } });
  assert.deepEqual(f.requested, ['r0'], 'only same-site billing responses are read');
  assert.equal(f.windows.length, 1);
  const [window] = f.windows;
  assert.equal(window!.options.show, false);
  assert.equal(window!.options.focusable, false);
  assert.equal(window!.options.skipTaskbar, true);
  assert.equal(window!.options.webPreferences?.partition, 'persist:pugport-api-billing-api-openai');
  assert.equal(window!.options.webPreferences?.disableDialogs, true);
  assert.equal(window!.options.webPreferences?.nodeIntegration, false);
  assert.equal(window!.popup({ url: 'https://accounts.google.com/' }).action, 'deny');
  assert.equal(window!.url, grantsPage);
  assert.equal(window!.destroyed, true, 'the temporary window is gone');
  assert.equal(window!.debug.attached, false, 'the debugger is detached');
  assert.equal(f.presented.length, 0, 'a background read never steals focus');
  assert.deepEqual(plain(f.bridge.partitions), ['persist:pugport-api-billing-api-openai']);
});

test('a hidden read that settles on the OpenAI sign-in page reports login-required', async () => {
  const f = fixture(() => ({ redirect: 'https://auth.openai.com/log-in?next=billing', text: 'Welcome back Log in' }));
  const started = Date.now();
  const result = await f.bridge.handle({ action: 'openai-billing-read', targetId: 'api-openai' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'login-required');
  assert.ok(Date.now() - started >= 55, 'it waited for a silent sign-on to come back first');
  assert.equal(f.windows[0]!.url, 'https://auth.openai.com/log-in?next=billing');
  assert.equal(f.windows[0]!.destroyed, true);
});

test('a silent single sign-on through OpenAI auth comes back and the balance is read', async () => {
  for (const origin of ['https://auth.openai.com', 'https://auth0.openai.com']) {
    const f = fixture((window) =>
      window.url === grantsPage
        ? { text: `Credit remaining US$61.00 · Renews ${renewal}` }
        : { redirect: `${origin}/authorize?prompt=none`, returnTo: { url: grantsPage, afterMs: 25 } },
    );
    const result = await f.bridge.handle({ action: 'openai-billing-read', targetId: 'api-openai' });
    assert.deepEqual(plain(result), { ok: true, billing: { remainingUsd: 61, expiresAt: renewal } }, origin);
    assert.equal(f.windows[0]!.destroyed, true);
  }
});

test('a hidden read never follows a third-party sign-in, and ignores redirects inside frames', async () => {
  const google = fixture(() => ({ redirect: 'https://accounts.google.com/o/oauth2/auth' }));
  const started = Date.now();
  const result = await google.bridge.handle({ action: 'openai-billing-read', targetId: 'api-openai' });
  assert.equal(result.code, 'login-required');
  assert.ok(Date.now() - started < 55, 'an interactive sign-in elsewhere is reported at once');
  assert.equal(google.windows[0]!.url, '', 'the redirect was stopped');

  const iframe = fixture(() => ({
    redirect: 'https://js.stripe.com/v3/elements',
    redirectMainFrame: false,
    text: `Credit remaining US$12.00 · Renews ${renewal}`,
  }));
  const read = await iframe.bridge.handle({ action: 'openai-billing-read', targetId: 'api-openai' });
  assert.deepEqual(plain(read), { ok: true, billing: { remainingUsd: 12, expiresAt: renewal } });
  assert.equal(iframe.windows[0]!.url, grantsPage);
  // Plain http in the main frame is stopped either way.
  const window = iframe.windows[0]!;
  assert.equal(navigate(window, 'http://platform.openai.com/'), true);
});

test('a page without a readable balance times out cleanly; invalid requests open nothing', async () => {
  const f = fixture(() => ({ text: 'Billing  Payment methods  No credit grants yet' }));
  const result = await f.bridge.handle({ action: 'openai-billing-read', targetId: 'api-openai' });
  assert.equal(result.code, 'timeout');
  assert.equal(f.windows[0]!.destroyed, true);
  for (const request of [
    { action: 'openai-billing-read', targetId: '../api-openai' },
    { action: 'openai-billing-read', targetId: 'grok-bot' },
    { action: 'send', targetId: 'api-openai' },
    null,
  ])
    assert.equal((await f.bridge.handle(request)).code, 'error');
  assert.equal(f.windows.length, 1);
});

test('signing in shows a window in the card’s profile; closing it falls back to a hidden read', async () => {
  let signedIn = false;
  const f = fixture((window) =>
    window.options.focusable === false
      ? signedIn
        ? { text: `Credit remaining US$80.00 · Renews ${renewal}` }
        : { redirect: 'https://auth.openai.com/log-in' }
      : { text: 'Log in  Sign up  Continue with Google' },
  );
  const pending = f.bridge.handle({ action: 'openai-billing-login', targetId: 'api-openai-2' });
  await new Promise((done) => setTimeout(done, 20));
  const login = f.windows[0]!;
  assert.equal(login.url, overviewPage);
  assert.deepEqual(f.presented, [login]);
  assert.equal(login.options.focusable, undefined);
  assert.equal(login.options.webPreferences?.partition, 'persist:pugport-api-billing-api-openai-2');
  assert.equal(
    login.popup({ url: 'https://accounts.google.com/' }).action,
    'allow',
    'sign-in pop-ups stay in the profile',
  );
  assert.equal(login.popup({ url: 'http://insecure.example/' }).action, 'deny');
  // A second click while it is open brings it forward and shares the result.
  const again = f.bridge.handle({ action: 'openai-billing-read', targetId: 'api-openai-2' });
  assert.deepEqual(f.presented, [login, login]);
  signedIn = true;
  login.destroy();
  const result = await pending;
  assert.deepEqual(plain(result), { ok: true, billing: { remainingUsd: 80, expiresAt: renewal } });
  assert.equal(await again, result);
  assert.equal(f.windows.length, 2);
  assert.ok(f.windows.every((window) => window.destroyed));
});

test('dispose closes every billing window and refuses new work', async () => {
  const f = fixture(() => ({ text: 'Log in  Sign up' }));
  const pending = f.bridge.handle({ action: 'openai-billing-login', targetId: 'api-openai' });
  await new Promise((done) => setTimeout(done, 10));
  f.bridge.dispose();
  assert.equal(f.windows[0]!.destroyed, true);
  assert.equal((await pending).code, 'closed');
  assert.equal((await f.bridge.handle({ action: 'openai-billing-read', targetId: 'api-openai' })).code, 'closed');
});

test('sign-in pop-ups are https only, open nothing further, and close with their window', async () => {
  const f = fixture(() => ({ text: 'Log in  Sign up' }));
  const pending = f.bridge.handle({ action: 'openai-billing-login', targetId: 'api-openai' });
  await new Promise((done) => setTimeout(done, 10));
  const login = f.windows[0]!;
  assert.equal(navigate(login, 'https://accounts.google.com/'), false, 'the visible window may sign in elsewhere');
  const child = f.popup(login);
  assert.equal(f.bridge.childWindows(login).length, 1);
  assert.equal(child.popup({ url: 'https://accounts.google.com/nested' }).action, 'deny');
  assert.equal(navigate(child, 'http://insecure.example/'), true);
  assert.equal(navigate(child, 'javascript:alert(1)', 'will-redirect'), true);
  assert.equal(navigate(child, 'https://accounts.google.com/signin'), false);
  login.destroy();
  assert.equal(child.destroyed, true, 'closing the sign-in window closes its pop-ups');
  await pending;

  // Pop-ups also close when the sign-in times out, and on dispose.
  const timed = fixture(() => ({ text: 'Log in  Sign up' }));
  const bridge = timed.bridge;
  (bridge as any).options.loginTimeoutMs = 30;
  const waiting = bridge.handle({ action: 'openai-billing-login', targetId: 'api-openai' });
  await new Promise((done) => setTimeout(done, 5));
  const orphan = timed.popup(timed.windows[0]!);
  assert.equal((await waiting).code, 'timeout');
  assert.equal(orphan.destroyed, true, 'the timed-out sign-in window took its pop-up with it');
  bridge.dispose();

  const disposed = fixture(() => ({ text: 'Log in  Sign up' }));
  const left = disposed.bridge.handle({ action: 'openai-billing-login', targetId: 'api-openai' });
  await new Promise((done) => setTimeout(done, 5));
  const stray = disposed.popup(disposed.windows[0]!);
  disposed.bridge.dispose();
  assert.equal(stray.destroyed, true);
  await left;
  // A pop-up reported after its window is gone is closed at once.
  const late = disposed.popup(disposed.windows[0]!);
  assert.equal(late.destroyed, true);
});
