import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { currentHost, type Host } from '../src/server/platform/host.ts';
import { createNativeAccount } from '../src/server/native-accounts.ts';
import {
  claudeSubscriptionCacheSize,
  clearClaudeSubscriptionCache,
  parseClaudeAuthStatusSubscription,
  readClaudeCliSubscription,
  readClaudeSubscription,
} from '../src/server/claude-subscription.ts';
import { linkExternalClaudeProfile } from '../src/server/external-claude-profiles.ts';
import {
  EXTERNAL_ORCA_CONCURRENT_REFRESH_NOTICE,
  type ExternalClaudeProfilesDiscovery,
  type ExternalClaudeRuntimeTarget,
} from '../src/shared/accounts.ts';
import type { AppState, RuntimeSnapshot, RuntimeTarget } from '../src/shared/types.ts';
import { quotaFreshnessLabel } from '../src/ui/AccountQuotaDiagnostics.tsx';
import {
  ClaudeAccountRow,
  CliConnectionAction,
  ExecutorsPage,
  ExternalClaudeProfileLinker,
} from '../src/ui/Executors.tsx';
import { expiringResetCredits, ResetCardExpiryBadge, ResetCreditsSummary } from '../src/ui/ResetCreditsSummary.tsx';
import { SubscriptionSummary } from '../src/ui/SubscriptionSummary.tsx';
import { findNode, nextTurn, text, uiBundle, uiHarness } from './helpers/ui-harness.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

const NOW = Date.parse('2026-12-09T12:00:00.000Z');
const DAY = 86_400_000;
const HOUR = 3_600_000;

function fixtureDir(t: TestContext): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-claude-multi-ui-')));
  t.after(() => {
    const abs = resolve(dir);
    assert.ok(abs.startsWith(realpathSync.native(tmpdir()) + sep));
    assert.ok(basename(abs).startsWith('pugport-claude-multi-ui-'));
    rmSync(abs, removeTreeOptions);
  });
  return dir;
}

test('parseClaudeAuthStatusSubscription resolves Pro, Max, Ultra, Team, Enterprise and rejects mismatches', () => {
  const base = {
    loggedIn: true,
    authMethod: 'claude.ai',
    apiProvider: 'firstParty',
    email: 'synthetic-user@example.invalid',
    orgId: 'org-synthetic-1',
    configDirectory: '/synthetic/claude-home',
  };

  const ultra = parseClaudeAuthStatusSubscription(
    { ...base, subscriptionType: 'max', planTier: 'max_20x' },
    { email: base.email, orgId: base.orgId, configDirectory: base.configDirectory, now: NOW },
  );
  assert.equal(ultra.subscription?.label, 'Ultra');
  assert.equal(ultra.subscription?.source, 'Claude CLI auth status');
  assert.equal(ultra.authoritativeTier, true);

  const max5x = parseClaudeAuthStatusSubscription(
    { ...base, subscriptionType: 'max', planTier: 'default_claude_max_5x' },
    { email: base.email, orgId: base.orgId, now: NOW },
  );
  assert.equal(max5x.subscription?.label, 'Max');
  assert.equal(max5x.authoritativeTier, true);

  const bareMax = parseClaudeAuthStatusSubscription({ ...base, subscriptionType: 'max' }, { now: NOW });
  assert.equal(bareMax.subscription?.label, 'Max');
  assert.equal(bareMax.authoritativeTier, false);

  const pro = parseClaudeAuthStatusSubscription({ ...base, subscriptionType: 'pro' }, { now: NOW });
  assert.equal(pro.subscription?.label, 'Pro');
  assert.equal(pro.authoritativeTier, true);

  const signedOut = parseClaudeAuthStatusSubscription({ loggedIn: false }, { now: NOW });
  assert.equal(signedOut.loggedIn, false);
  assert.equal(signedOut.subscription, undefined);

  const apiKey = parseClaudeAuthStatusSubscription({ ...base, authMethod: 'api_key' }, { now: NOW });
  assert.equal(apiKey.subscription, undefined);

  const wrongEmail = parseClaudeAuthStatusSubscription(
    { ...base, subscriptionType: 'pro', email: 'other@example.invalid' },
    { email: base.email, orgId: base.orgId, now: NOW },
  );
  assert.equal(wrongEmail.identityMismatch, true);
  assert.equal(wrongEmail.subscription, undefined);

  const wrongDir = parseClaudeAuthStatusSubscription(
    { ...base, subscriptionType: 'pro', configDirectory: '/synthetic/other-home' },
    { configDirectory: base.configDirectory, now: NOW },
  );
  assert.equal(wrongDir.configDirectoryMismatch, true);
  assert.equal(wrongDir.subscription, undefined);

  const missingDir = parseClaudeAuthStatusSubscription(
    { ...base, subscriptionType: 'pro', configDirectory: undefined },
    { configDirectory: base.configDirectory, now: NOW },
  );
  assert.equal(missingDir.configDirectoryMismatch, true);
  assert.equal(missingDir.subscription, undefined);
});

test('readClaudeSubscription resolves macOS Keychain accounts via claude auth status --json with zero token reads', async (t) => {
  clearClaudeSubscriptionCache();
  const root = fixtureDir(t);
  const orcaRoot = join(root, 'orca', 'claude-profiles');
  const profileId = '99999999-9999-4999-8999-999999999999';
  const homeDir = join(orcaRoot, profileId, 'home');
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    chmodSync(orcaRoot, 0o700);
    chmodSync(join(orcaRoot, profileId), 0o700);
    chmodSync(homeDir, 0o700);
  }

  const baseTarget: RuntimeTarget = {
    id: 'claude-native',
    provider: 'claude',
    label: 'Claude · 本机',
    command: process.execPath,
    environment: 'native',
    enabled: true,
  };
  const externalTarget = linkExternalClaudeProfile(
    baseTarget,
    { source: 'orca', profileId, label: 'Claude Ultra' },
    [baseTarget],
    { orcaProfilesRoot: orcaRoot, now: () => NOW },
  );

  let invokedWith: { command: string; dir: string } | undefined;
  const auth = {
    loggedIn: true,
    authMethod: 'claude.ai',
    apiProvider: 'firstParty',
    email: 'synthetic-ultra@example.invalid',
    orgId: 'org-synthetic-ultra',
    configDirectory: homeDir,
    subscriptionType: 'max',
  };

  // External profile resolves Ultra solely via `claude auth status --json`, never touching `.credentials.json` or fetch.
  const result = await readClaudeSubscription(externalTarget, auth, {
    now: () => NOW,
    externalOptions: { orcaProfilesRoot: orcaRoot },
    runAuthStatus: async (command, configDirectory) => {
      invokedWith = { command, dir: configDirectory };
      return { ...auth, planTier: 'max_20x' };
    },
    readCredentials: async () => assert.fail('must never read .credentials.json for external profile'),
    fetch: async () => assert.fail('must never call OAuth profile API when CLI auth status resolved tier'),
  });
  assert.deepEqual(invokedWith, { command: process.execPath, dir: homeDir });
  assert.deepEqual(result, {
    subscription: { label: 'Ultra', source: 'Claude CLI auth status', observedAt: new Date(NOW).toISOString() },
  });

  // Bare `max` without `.credentials.json` (macOS Keychain) falls back cleanly to CLI's `Max` instead of failing.
  const fallback = await readClaudeSubscription(baseTarget, auth, {
    now: () => NOW,
    runAuthStatus: async () => ({ ...auth, subscriptionType: 'max' }),
    readCredentials: async () => {
      throw new Error('keychain-only');
    },
    fetch: async () => assert.fail('must not fetch without credentials'),
  });
  assert.equal(fallback.subscription?.label, 'Max');

  // Live official profile upgrade (Pro -> Ultra) wins over stale login-time CLI `pro` when `.credentials.json` is readable.
  const upgraded = await readClaudeSubscription(
    baseTarget,
    { ...auth, subscriptionType: 'pro' },
    {
      now: () => NOW,
      runAuthStatus: async () => ({ ...auth, subscriptionType: 'pro' }),
      readCredentials: async () =>
        JSON.stringify({
          claudeAiOauth: {
            accessToken: 'fixture-access-token',
            expiresAt: NOW + 3_600_000,
            scopes: ['user:profile'],
          },
        }),
      fetch: async () =>
        Response.json({
          account: { email: auth.email },
          organization: {
            uuid: auth.orgId,
            organization_type: 'claude_max',
            rate_limit_tier: 'default_claude_max_20x',
          },
        }),
    },
  );
  assert.equal(upgraded.subscription?.label, 'Ultra');
  assert.equal(upgraded.subscription?.source, 'Claude 官方账户资料');

  // Managed account A MUST reject an authPayload whose configDirectory points to managed account B.
  const dataDir = join(root, 'managed-data');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const managedA = await createNativeAccount(dataDir, baseTarget, 'Claude A');
  const managedB = await createNativeAccount(dataDir, baseTarget, 'Claude B');
  const mismatchedManaged = await readClaudeSubscription(
    managedA,
    { ...auth, configDirectory: managedB.accountHome },
    {
      now: () => NOW,
      runAuthStatus: async () => assert.fail('must not probe mismatched managed account directory'),
      readCredentials: async () => assert.fail('must not read another managed account credentials'),
      fetch: async () => assert.fail('must not fetch on mismatched managed directory'),
    },
  );
  assert.equal(mismatchedManaged.subscription, undefined);
  assert.match(mismatchedManaged.note ?? '', /不一致/);

  // Direct `readClaudeCliSubscription` helper works on external target and rejects arbitrary accountHome without accountId.
  const direct = await readClaudeCliSubscription(externalTarget, {
    now: () => NOW,
    externalOptions: { orcaProfilesRoot: orcaRoot },
    runAuthStatus: async (_command, dir) => ({
      ...auth,
      configDirectory: dir,
      planTier: 'max_20x',
    }),
  });
  assert.equal(direct.loggedIn, true);
  assert.equal(direct.subscription?.label, 'Ultra');

  // Default native login without `CLAUDE_CONFIG_DIR` in env must NOT force CLAUDE_CONFIG_DIR (preserves macOS Keychain hash),
  // prepends `target.args`, never caches `loggedIn: false`, and evicts expired entries past TTL.
  let cliCalls = 0;
  const seenEnvs: Array<string | undefined> = [];
  const seenArgvs: string[][] = [];
  const targetWithArgs: RuntimeTarget = { ...baseTarget, args: ['synthetic-cli.js'] };
  const fakeHost: Host = {
    ...currentHost(),
    env: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'must-be-stripped', AWS_BEARER_TOKEN_BEDROCK: 'must-be-stripped' },
    run: async (_file, args, options) => {
      seenArgvs.push([...args]);
      assert.equal(options?.env?.ANTHROPIC_API_KEY, undefined);
      assert.equal(options?.env?.AWS_BEARER_TOKEN_BEDROCK, undefined);
      seenEnvs.push(options?.env?.CLAUDE_CONFIG_DIR);
      cliCalls++;
      if (cliCalls === 1) return { stdout: JSON.stringify({ loggedIn: false }), stderr: '' };
      return { stdout: JSON.stringify({ ...auth, planTier: 'max_20x' }), stderr: '' };
    },
  };
  const firstCheck = await readClaudeCliSubscription(targetWithArgs, { host: fakeHost, now: () => NOW });
  assert.equal(firstCheck.loggedIn, false);
  const secondCheck = await readClaudeCliSubscription(targetWithArgs, { host: fakeHost, now: () => NOW + 1000 });
  assert.equal(secondCheck.loggedIn, true);
  assert.equal(secondCheck.subscription?.label, 'Ultra');
  assert.equal(cliCalls, 2, 'signed-out responses must not be cached');
  assert.deepEqual(seenArgvs, [
    ['synthetic-cli.js', 'auth', 'status', '--json'],
    ['synthetic-cli.js', 'auth', 'status', '--json'],
  ]);
  assert.deepEqual(seenEnvs, [undefined, undefined], 'default local login must not force CLAUDE_CONFIG_DIR');
  assert.equal(claudeSubscriptionCacheSize(NOW + 2000), 1);
  assert.equal(claudeSubscriptionCacheSize(NOW + 62_000), 0, 'expired entries are evicted past TTL');

  const symDir = join(root, 'sym-claude-dir');
  symlinkSync(homeDir, symDir, process.platform === 'win32' ? 'junction' : 'dir');
  const rejected = await readClaudeCliSubscription(
    { ...baseTarget, accountHome: symDir },
    {
      now: () => NOW,
      runAuthStatus: async () => assert.fail('must not invoke CLI on untrusted/symlinked config directory'),
    },
  );
  assert.equal(rejected.subscription, undefined);
  assert.match(rejected.note ?? '', /符号链接|无效/);
});

test('quotaFreshnessLabel and expiringResetCredits report exact freshness and <=3d expiry without auto-redemption', () => {
  assert.equal(quotaFreshnessLabel(null, NOW), '暂无读数');
  assert.equal(quotaFreshnessLabel(undefined, NOW), '暂无读数');
  assert.equal(quotaFreshnessLabel('not-a-date', NOW), '暂无读数');
  assert.equal(quotaFreshnessLabel(new Date(NOW - 20_000).toISOString(), NOW), '截至刚刚');
  assert.equal(quotaFreshnessLabel(new Date(NOW - 12 * 60_000).toISOString(), NOW), '截至 12 分钟前');
  assert.equal(quotaFreshnessLabel(new Date(NOW - 3 * HOUR).toISOString(), NOW), '截至 3 小时前');
  assert.equal(quotaFreshnessLabel(new Date(NOW - 2 * DAY).toISOString(), NOW), '截至 2 天前');

  const mkCredits = (expiresAt: string) => ({
    availableCount: 1,
    source: 'synthetic',
    observedAt: new Date(NOW).toISOString(),
    details: [
      {
        key: 'k1',
        kind: 'full' as const,
        status: 'available' as const,
        grantedAt: new Date(NOW - DAY).toISOString(),
        expiresAt,
      },
    ],
  });
  // > 3 days away: no warning badge
  assert.equal(expiringResetCredits(mkCredits(new Date(NOW + 5 * DAY).toISOString()), NOW), undefined);
  assert.equal(
    renderToStaticMarkup(
      createElement(ResetCardExpiryBadge, {
        credits: mkCredits(new Date(NOW + 5 * DAY).toISOString()),
        now: NOW,
        redeemHref: 'https://claude.ai/settings/usage',
      }),
    ),
    '',
  );

  // <= 3 days away: gentle warning badge + manual redeem link
  const twoDays = mkCredits(new Date(NOW + 2 * DAY).toISOString());
  const badgeHtml = renderToStaticMarkup(
    createElement(ResetCardExpiryBadge, { credits: twoDays, now: NOW, redeemHref: 'https://claude.ai/settings/usage' }),
  );
  assert.match(badgeHtml, /重置卡 2 天后到期/);
  assert.match(badgeHtml, /去兑换/);
  assert.match(badgeHtml, /href="https:\/\/claude\.ai\/settings\/usage"/);

  // ResetCreditsSummary keeps auto-redemption strictly OFF by default while surfacing manual redeem link on <=3d card.
  const summaryHtml = renderToStaticMarkup(
    createElement(ResetCreditsSummary, {
      credits: twoDays,
      now: NOW,
      manualRedeemUrl: 'https://claude.ai/settings/usage',
    }),
  );
  assert.match(summaryHtml, /即将到期/);
  assert.match(summaryHtml, /去兑换/);
  assert.match(summaryHtml, /不自动使用/);
  assert.doesNotMatch(summaryHtml, /已开启按条件自动使用/);

  // SubscriptionSummary surfaces source detail, freshness, and external notice when provided.
  const subHtml = renderToStaticMarkup(
    createElement(SubscriptionSummary, {
      plan: { label: 'Ultra', source: 'Claude CLI auth status', observedAt: new Date(NOW).toISOString() },
      sourceLabel: '外部 · 由 Orca 管理',
      quotaObservedAt: new Date(NOW - 8 * 60_000).toISOString(),
      now: NOW,
      externalNotice: EXTERNAL_ORCA_CONCURRENT_REFRESH_NOTICE,
    }),
  );
  assert.match(subHtml, /Ultra/);
  assert.match(subHtml, /外部 · 由 Orca 管理/);
  assert.match(subHtml, /截至 8 分钟前/);
});

test('ClaudeAccountRow renders compact multi-account bars, badges, freshness, and safe non-nested controls', () => {
  const externalTarget: ExternalClaudeRuntimeTarget = {
    id: 'claude-external-orca-11111111-1111-4111-8111-111111111111',
    provider: 'claude',
    label: 'Claude Ultra (Orca)',
    command: process.execPath,
    environment: 'native',
    enabled: true,
    accountHome: '/synthetic/orca/claude-profiles/11111111-1111-4111-8111-111111111111/home',
    externalProfile: {
      kind: 'externalProfile',
      source: 'orca',
      profileId: '11111111-1111-4111-8111-111111111111',
      home: '/synthetic/orca/claude-profiles/11111111-1111-4111-8111-111111111111/home',
      linkedAt: new Date(NOW).toISOString(),
    },
  };
  const snapshot: RuntimeSnapshot = {
    id: externalTarget.id,
    provider: 'claude',
    label: externalTarget.label,
    environment: 'native',
    installed: true,
    status: 'ready',
    version: '2.1.336',
    models: [],
    subscription: { label: 'Ultra', source: 'Claude CLI auth status', observedAt: new Date(NOW).toISOString() },
    quota: {
      status: 'known',
      source: 'Claude CLI 订阅额度',
      observedAt: new Date(NOW - 7 * 60_000).toISOString(),
      windows: [
        {
          id: 'five_hour',
          label: '5 小时额度',
          durationMinutes: 300,
          usedPercent: 25,
          resetsAt: new Date(NOW + 2 * HOUR).toISOString(),
        },
        {
          id: 'seven_day',
          label: '每周额度',
          durationMinutes: 10080,
          usedPercent: 40,
          resetsAt: new Date(NOW + 4 * DAY).toISOString(),
        },
      ],
      resetCredits: {
        availableCount: 1,
        source: 'synthetic',
        observedAt: new Date(NOW).toISOString(),
        details: [
          {
            key: 'rc-1',
            kind: 'full',
            status: 'available',
            grantedAt: new Date(NOW - DAY).toISOString(),
            expiresAt: new Date(NOW + 2 * DAY).toISOString(),
          },
        ],
      },
    },
    capabilities: { execute: true, resume: true, cancel: true, approvals: true },
    refreshedAt: new Date(NOW).toISOString(),
  };
  const state = {
    app: { platform: 'darwin' },
    settings: {},
    targets: [externalTarget],
    runtimes: [snapshot],
  } as unknown as AppState;

  const html = renderToStaticMarkup(
    createElement(ClaudeAccountRow, {
      state,
      api: async <T>() => ({}) as T,
      reload: async () => {},
      notify: () => {},
      target: externalTarget,
      snapshot,
      accounts: [],
      now: NOW,
    }),
  );
  // Zero nested buttons or anchors inside buttons
  assert.doesNotMatch(html, /<button[^>]*>(?:(?!<\/button>).)*<(?:button|a|input)\b/s);
  assert.match(html, /Claude Ultra \(Orca\)/);
  assert.match(html, /Ultra/);
  assert.match(html, /外部 · Orca/);
  assert.match(html, /外部 · 由 Orca 管理/);
  assert.match(html, /5 小时额度/);
  assert.match(html, /每周额度/);
  assert.match(html, /剩余 75%/);
  assert.match(html, /剩余 60%/);
  assert.match(html, /截至 7 分钟前/);
  assert.match(html, /重置卡 2 天后到期/);
  assert.match(html, /去兑换/);

  // Unknown quota renders empty visual-only track (aria-hidden, no progressbar or invalid aria-value*) + "暂无读数".
  const unseenHtml = renderToStaticMarkup(
    createElement(ClaudeAccountRow, {
      state,
      api: async <T>() => ({}) as T,
      reload: async () => {},
      notify: () => {},
      target: {
        ...externalTarget,
        id: 'claude-native',
        accountHome: undefined,
        externalProfile: undefined,
        label: 'Claude · 本机',
      },
      snapshot: {
        ...snapshot,
        id: 'claude-native',
        quota: { status: 'unknown', source: 'Claude CLI', observedAt: null, windows: [] },
      },
      accounts: [],
      now: NOW,
    }),
  );
  assert.match(unseenHtml, /本机/);
  assert.match(unseenHtml, /暂无读数/);
  assert.doesNotMatch(unseenHtml, /role="progressbar"|aria-valuemin|aria-valuemax|aria-valuenow/);

  // Apps-only weekly window (`seven_day_oauth_apps`) must never masquerade as account-wide weekly quota.
  const appsOnlyHtml = renderToStaticMarkup(
    createElement(ClaudeAccountRow, {
      state,
      api: async <T>() => ({}) as T,
      reload: async () => {},
      notify: () => {},
      target: externalTarget,
      snapshot: {
        ...snapshot,
        quota: {
          status: 'known',
          source: 'Claude CLI 订阅额度',
          observedAt: new Date(NOW - 5 * 60_000).toISOString(),
          windows: [
            { id: 'five_hour', label: '5 小时额度', durationMinutes: 300, usedPercent: 10, resetsAt: null },
            {
              id: 'seven_day_oauth_apps',
              label: 'Apps · 每周额度',
              durationMinutes: 10080,
              usedPercent: 88,
              resetsAt: null,
            },
          ],
        },
      },
      accounts: [],
      now: NOW,
    }),
  );
  assert.match(appsOnlyHtml, /剩余 90%/);
  assert.match(appsOnlyHtml, /<span>每周额度<\/span><strong[^>]*>—<\/strong>/);
  assert.equal((appsOnlyHtml.match(/role="progressbar"/g) ?? []).length, 1);

  // Even when the Claude CLI binary is missing (`!installed`), ExecutorsPage still renders ClaudeAccountRow
  // for linked external profiles so the user retains access to Unlink (`取消关联`).
  const missingState = {
    app: { platform: 'darwin' },
    settings: {},
    targets: [externalTarget],
    runtimes: [{ ...snapshot, installed: false, status: 'missing' as const }],
  } as unknown as AppState;
  const missingHtml = renderToStaticMarkup(
    createElement(ExecutorsPage, {
      state: missingState,
      api: async <T>() => ({ accounts: [], profiles: [] }) as T,
      reload: async () => {},
      refresh: async () => {},
      refreshing: false,
      notify: () => {},
    }),
  );
  assert.match(missingHtml, /外部 · Orca/);
  assert.match(missingHtml, /exec-more/);
});

test('CliConnectionAction directs signed-out external Orca profiles to Orca instead of creating a managed account', async () => {
  const bundle = await uiBundle('src/ui/Executors.tsx');
  const harness = uiHarness(bundle);
  const calls: string[] = [];
  const notices: Array<{ message: string }> = [];
  const externalTarget: ExternalClaudeRuntimeTarget = {
    id: 'claude-external-orca-11111111-1111-4111-8111-111111111111',
    provider: 'claude',
    label: 'Claude Ultra (Orca)',
    command: process.execPath,
    environment: 'native',
    enabled: true,
    accountHome: '/synthetic/orca/claude-profiles/11111111-1111-4111-8111-111111111111/home',
  };
  const state = {
    app: { platform: 'darwin' },
    settings: {},
    targets: [externalTarget],
    runtimes: [],
  } as unknown as AppState;
  const tree = harness.render('CliConnectionAction', {
    state,
    target: externalTarget,
    snapshot: { id: externalTarget.id, provider: 'claude', status: 'auth-required', installed: true },
    api: async (path: string) => {
      calls.push(path);
      return {};
    },
    reload: async () => {},
    notify: (notice: { message: string }) => notices.push(notice),
  });
  const btn = findNode(tree, (node) => node.type === 'button')!;
  btn.props.onClick();
  await nextTurn();
  assert.deepEqual(calls, [`/api/accounts/external-claude-profiles/${encodeURIComponent(externalTarget.id)}/check`]);
  assert.equal(calls.includes('/api/accounts'), false, 'must never create a managed account for external profile');
  assert.match(notices[0]?.message ?? '', /请在 Orca 中完成登录/);
  harness.unmount();
});

test('ExternalClaudeProfileLinker offers 1-click linking and posts the selected profile without copying credentials', async () => {
  const bundle = await uiBundle('src/ui/Executors.tsx');
  const harness = uiHarness(bundle);
  const calls: Array<{ path: string; body?: unknown }> = [];
  const notices: Array<{ message: string }> = [];
  let reloads = 0;

  const discovery: ExternalClaudeProfilesDiscovery = {
    source: 'orca',
    concurrentRefreshNotice: EXTERNAL_ORCA_CONCURRENT_REFRESH_NOTICE,
    profiles: [
      {
        source: 'orca',
        profileId: 'abcdef12-1234-4123-8123-abcdef123456',
        suggestedLabel: 'Claude · Orca',
        linked: false,
        linkable: true,
      },
    ],
  };

  const props = {
    discovery,
    autoLoad: false,
    api: async (path: string, body?: unknown) => {
      calls.push({ path, body: body === undefined ? undefined : JSON.parse(JSON.stringify(body)) });
      return { ok: true, externalDirectoryModified: false };
    },
    reload: async () => {
      reloads++;
    },
    notify: (notice: { message: string }) => notices.push(notice),
  };

  const tree = harness.render('ExternalClaudeProfileLinker', props);
  assert.match(text(tree), /关联现有配置/);
  assert.match(text(tree), /外部 · 由 Orca 管理/);
  assert.match(text(tree), /与 Orca 共用额度/);
  const linkBtn = findNode(tree, (node) => node.type === 'button' && text(node).includes('关联现有配置'))!;
  assert.equal(linkBtn.props['aria-label'], '关联 Claude · Orca');
  assert.equal(linkBtn.props['data-names'], true);
  linkBtn.props.onClick();
  await nextTurn();

  assert.deepEqual(calls, [
    {
      path: '/api/accounts/external-claude-profiles/link',
      body: { source: 'orca', profileId: 'abcdef12-1234-4123-8123-abcdef123456', label: 'Claude · Orca' },
    },
  ]);
  assert.equal(reloads, 1);
  assert.match(notices[0]?.message ?? '', /不复制凭据/);
  harness.unmount();
});
