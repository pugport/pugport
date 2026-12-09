import assert from 'node:assert/strict';
import express from 'express';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { test, type TestContext } from 'node:test';
import { deleteAccountHome, recycleAccountHome } from '../src/server/account-home.ts';
import { mirrorAccountSharedConfig } from '../src/server/account-shared-config.ts';
import {
  assertValidExternalClaudeProfileTarget,
  discoverExternalClaudeProfiles,
  ExternalClaudeProfileError,
  linkExternalClaudeProfile,
  registerExternalClaudeProfileRoutes,
  unlinkExternalClaudeProfile,
  validateExternalClaudeProfileHome,
} from '../src/server/external-claude-profiles.ts';
import {
  createNativeAccount,
  launchAccountLogin,
  nativeAccountEnvironment,
  nativeAccountFingerprint,
  nativeAccountLoginPending,
} from '../src/server/native-accounts.ts';
import { currentHost, type Host } from '../src/server/platform/host.ts';
import {
  EXTERNAL_ORCA_CONCURRENT_REFRESH_NOTICE,
  isExternalClaudeTarget,
  type ExternalClaudeRuntimeTarget,
} from '../src/shared/accounts.ts';
import type { RuntimeTarget } from '../src/shared/types.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

// Strictly synthetic fixtures only — never reads real user profiles or credentials.
const isPosix = process.platform !== 'win32';

const baseClaudeTarget: RuntimeTarget = {
  id: 'claude-native',
  provider: 'claude',
  label: 'Claude · 本机',
  command: process.execPath,
  environment: 'native',
  enabled: true,
};

function makeFixtureRoot(t: TestContext): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-ext-claude-')));
  t.after(() => {
    const abs = resolve(root);
    assert.ok(abs.startsWith(realpathSync.native(tmpdir()) + sep));
    assert.ok(basename(abs).startsWith('pugport-ext-claude-'));
    rmSync(abs, removeTreeOptions);
  });
  return root;
}

function seedOrcaProfile(
  orcaRoot: string,
  profileId: string,
  options: { mode?: number; profileMode?: number; files?: Record<string, string> } = {},
): string {
  const profileDir = join(orcaRoot, profileId);
  const homeDir = join(profileDir, 'home');
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  if (isPosix) {
    chmodSync(orcaRoot, 0o700);
    chmodSync(profileDir, options.profileMode ?? 0o700);
    chmodSync(homeDir, options.mode ?? 0o700);
  }
  for (const [name, content] of Object.entries(options.files ?? {})) {
    writeFileSync(join(homeDir, name), content, { mode: 0o600 });
  }
  return homeDir;
}

test('discovery lists Orca folder IDs only and reads zero files inside any profile home', (t) => {
  const root = makeFixtureRoot(t);
  const orcaRoot = join(root, 'orca', 'claude-profiles');
  mkdirSync(orcaRoot, { recursive: true, mode: 0o700 });
  const profileId = '11111111-1111-4111-8111-111111111111';
  const homeDir = seedOrcaProfile(orcaRoot, profileId, {
    files: {
      '.claude.json': JSON.stringify({
        oauthAccount: { emailAddress: 'synthetic@example.invalid', organizationUuid: 'org-synthetic-1' },
      }),
      'sentinel.txt': 'synthetic-unopened-content',
    },
  });
  // Folder without a `home` subdirectory is ignored, as is an invalid dotted folder name.
  mkdirSync(join(orcaRoot, '22222222-2222-4222-8222-222222222222'), { mode: 0o700 });
  mkdirSync(join(orcaRoot, '.hidden-folder', 'home'), { recursive: true, mode: 0o700 });

  // Spy on fs file-reading methods via a proxy Host to guarantee ZERO file reads inside profile homes.
  const realHost = currentHost();
  const readCalls: string[] = [];
  const spyFs = new Proxy(realHost.fs, {
    get(target, prop, receiver) {
      if (prop === 'readFileSync' || prop === 'openSync') {
        return (...args: unknown[]) => {
          readCalls.push(String(args[0] ?? ''));
          return Reflect.apply(target[prop] as (...a: unknown[]) => unknown, target, args);
        };
      }
      if (prop === 'readdirSync') {
        return (dir: unknown, ...rest: unknown[]) => {
          const text = String(dir ?? '');
          assert.notEqual(resolve(text), resolve(homeDir), 'discovery must never list inside a profile home');
          return Reflect.apply(target.readdirSync as (...a: unknown[]) => unknown, target, [dir, ...rest]);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const spyHost: Host = { ...realHost, fs: spyFs };

  const discovery = discoverExternalClaudeProfiles([baseClaudeTarget], {
    host: spyHost,
    orcaProfilesRoot: orcaRoot,
    env: {},
  });
  assert.equal(readCalls.length, 0, 'discovery must not open or read any file');
  assert.equal(discovery.source, 'orca');
  assert.equal(discovery.concurrentRefreshNotice, EXTERNAL_ORCA_CONCURRENT_REFRESH_NOTICE);
  assert.equal(discovery.profiles.length, 1);
  assert.deepEqual(discovery.profiles[0], {
    source: 'orca',
    profileId,
    suggestedLabel: 'Claude · Orca',
    linked: false,
    linkable: true,
  });

  // When CLAUDE_CONFIG_DIR already points at the same Orca profile, discovery deduplicates against default native.
  const deduped = discoverExternalClaudeProfiles([baseClaudeTarget], {
    host: spyHost,
    orcaProfilesRoot: orcaRoot,
    env: { CLAUDE_CONFIG_DIR: homeDir },
  });
  assert.equal(deduped.profiles[0]?.matchesDefaultNative, true);
  assert.equal(deduped.profiles[0]?.linkable, false);
  assert.match(deduped.profiles[0]?.reason ?? '', /本机 Claude 账号/);
});

test('symlinks at root, profile folder, or home folder are rejected on discovery, link, and runtime env', (t) => {
  const root = makeFixtureRoot(t);
  const outside = join(root, 'outside');
  mkdirSync(join(outside, 'home'), { recursive: true, mode: 0o700 });

  // Case 1: symlinked home folder
  const orcaRoot = join(root, 'orca', 'claude-profiles');
  mkdirSync(orcaRoot, { recursive: true, mode: 0o700 });
  const symHomeId = 'aaaa1111-1111-4111-8111-111111111111';
  mkdirSync(join(orcaRoot, symHomeId), { mode: 0o700 });
  symlinkSync(join(outside, 'home'), join(orcaRoot, symHomeId, 'home'), isPosix ? 'dir' : 'junction');

  // Case 2: symlinked profile folder
  const symProfileId = 'bbbb2222-2222-4222-8222-222222222222';
  symlinkSync(outside, join(orcaRoot, symProfileId), isPosix ? 'dir' : 'junction');

  for (const id of [symHomeId, symProfileId]) {
    const check = validateExternalClaudeProfileHome('orca', id, { orcaProfilesRoot: orcaRoot });
    assert.equal(check.ok, false);
    assert.equal(check.code, 'symlink');
    assert.throws(
      () =>
        linkExternalClaudeProfile(baseClaudeTarget, { source: 'orca', profileId: id }, [], {
          orcaProfilesRoot: orcaRoot,
        }),
      (error: unknown) => error instanceof ExternalClaudeProfileError && error.code === 'symlink',
    );
  }

  // Case 3: symlinked root directory
  const symRoot = join(root, 'orca-link');
  symlinkSync(orcaRoot, symRoot, isPosix ? 'dir' : 'junction');
  const validId = 'cccc3333-3333-4333-8333-333333333333';
  seedOrcaProfile(orcaRoot, validId);
  const rootCheck = validateExternalClaudeProfileHome('orca', validId, { orcaProfilesRoot: symRoot });
  assert.equal(rootCheck.ok, false);
  assert.equal(rootCheck.code, 'symlink');
  assert.deepEqual(discoverExternalClaudeProfiles([], { orcaProfilesRoot: symRoot }).profiles, []);

  // Case 4: valid profile swapped to symlink after link fails closed on runtime environment derivation
  const linked = linkExternalClaudeProfile(
    baseClaudeTarget,
    { source: 'orca', profileId: validId, label: 'Synthetic Orca' },
    [baseClaudeTarget],
    { orcaProfilesRoot: orcaRoot },
  );
  rmSync(join(orcaRoot, validId, 'home'), { recursive: true, force: true });
  symlinkSync(join(outside, 'home'), join(orcaRoot, validId, 'home'), isPosix ? 'dir' : 'junction');
  assert.throws(() => nativeAccountEnvironment(linked, {}, { orcaProfilesRoot: orcaRoot }), /符号链接|重定向/);
});

test(
  'group-writable, world-writable, and wrong-owner external directories are rejected on POSIX',
  { skip: !isPosix },
  (t) => {
    const root = makeFixtureRoot(t);
    const orcaRoot = join(root, 'orca', 'claude-profiles');
    mkdirSync(orcaRoot, { recursive: true, mode: 0o700 });

    const groupWritableId = 'dddd4444-4444-4444-8444-444444444444';
    seedOrcaProfile(orcaRoot, groupWritableId, { mode: 0o770 });
    const groupCheck = validateExternalClaudeProfileHome('orca', groupWritableId, { orcaProfilesRoot: orcaRoot });
    assert.equal(groupCheck.ok, false);
    assert.equal(groupCheck.code, 'unsafe-permissions');

    const worldWritableId = 'eeee5555-5555-4555-8555-555555555555';
    seedOrcaProfile(orcaRoot, worldWritableId, { mode: 0o777 });
    assert.throws(
      () =>
        linkExternalClaudeProfile(baseClaudeTarget, { source: 'orca', profileId: worldWritableId }, [], {
          orcaProfilesRoot: orcaRoot,
        }),
      (error: unknown) => error instanceof ExternalClaudeProfileError && error.code === 'unsafe-permissions',
    );

    // Parent profile dir group-writable is also rejected even if `home` is 0700.
    const badParentId = 'ffff6666-6666-4666-8666-666666666666';
    seedOrcaProfile(orcaRoot, badParentId, { profileMode: 0o775, mode: 0o700 });
    const parentCheck = validateExternalClaudeProfileHome('orca', badParentId, { orcaProfilesRoot: orcaRoot });
    assert.equal(parentCheck.ok, false);
    assert.equal(parentCheck.code, 'unsafe-permissions');

    // Safe owner-only (0700) and non-group-writable (0755) pass; wrong OS uid is rejected.
    const safeId = '12345678-1234-4123-8123-123456789abc';
    seedOrcaProfile(orcaRoot, safeId, { mode: 0o755 });
    assert.equal(validateExternalClaudeProfileHome('orca', safeId, { orcaProfilesRoot: orcaRoot }).ok, true);

    const otherUserHost: Host = {
      ...currentHost(),
      uid: () => (process.getuid?.() ?? 1000) + 12345,
    };
    const ownerCheck = validateExternalClaudeProfileHome('orca', safeId, {
      host: otherUserHost,
      orcaProfilesRoot: orcaRoot,
    });
    assert.equal(ownerCheck.ok, false);
    assert.equal(ownerCheck.code, 'unsafe-owner');
  },
);

test('linking, runtime env, managed-account guards, and unlinking never mutate the external Orca directory', async (t) => {
  const root = makeFixtureRoot(t);
  const dataDir = join(root, 'pugport-data');
  const orcaRoot = join(root, 'orca', 'claude-profiles');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(orcaRoot, { recursive: true, mode: 0o700 });

  const profileId = '77777777-7777-4777-8777-777777777777';
  const claudeJson = JSON.stringify({
    oauthAccount: {
      emailAddress: 'second-synthetic@example.invalid',
      organizationUuid: 'org-synthetic-orca',
    },
  });
  const homeDir = seedOrcaProfile(orcaRoot, profileId, {
    files: {
      '.claude.json': claudeJson,
      'settings.json': '{"theme":"dark"}',
    },
  });

  const linked = linkExternalClaudeProfile(
    baseClaudeTarget,
    { source: 'orca', profileId, label: 'Claude Ultra (Orca)' },
    [baseClaudeTarget],
    { orcaProfilesRoot: orcaRoot, now: () => Date.parse('2026-12-09T12:00:00.000Z') },
  );
  assert.equal(linked.accountId, undefined, 'external profiles must never carry managed accountId');
  assert.equal(linked.id, `claude-external-orca-${profileId}`);
  assert.equal(linked.accountHome, homeDir);
  assert.equal(linked.externalProfile?.kind, 'externalProfile');
  assert.equal(linked.externalProfile?.source, 'orca');
  assert.equal(isExternalClaudeTarget(linked), true);

  // Runtime environment isolates inherited keys (including AWS_BEARER_TOKEN_BEDROCK) and sets CLAUDE_CONFIG_DIR.
  const env = nativeAccountEnvironment(
    linked,
    {
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'fixture-key',
      AWS_BEARER_TOKEN_BEDROCK: 'fixture-bedrock-token',
      CLAUDE_CODE_OAUTH_TOKEN: 'fixture-token',
      CLAUDE_CONFIG_DIR: '/wrong/claude',
      OPENAI_API_KEY: 'fixture-openai-key',
      CLAUDE_CODE_GIT_BASH_PATH: '/bin/bash',
    },
    { orcaProfilesRoot: orcaRoot },
  );
  assert.equal(env.CLAUDE_CONFIG_DIR, homeDir);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.AWS_BEARER_TOKEN_BEDROCK, undefined);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.CLAUDE_CODE_GIT_BASH_PATH, '/bin/bash');

  // Trust root is never inferred from target data: calling without matching root fails closed.
  assert.throws(() => nativeAccountEnvironment(linked, {}), /找不到|不一致|无效/);

  // PugPort never launches login or mirrors shared config into external Orca directories.
  assert.equal(nativeAccountLoginPending(linked), false);
  await assert.rejects(launchAccountLogin(linked), /Orca 管理/);
  await mirrorAccountSharedConfig(linked);

  // Managed account invariants remain 100% intact: spoofing externalProfile onto a managed target fails closed!
  const managed = await createNativeAccount(dataDir, baseClaudeTarget, 'Claude Managed');
  const spoofed: ExternalClaudeRuntimeTarget = {
    ...managed,
    accountHome: homeDir,
    externalProfile: linked.externalProfile,
  };
  assert.equal(isExternalClaudeTarget(spoofed), false);
  assert.throws(() => nativeAccountEnvironment(spoofed, {}), /目录无效/);
  assert.throws(() => assertValidExternalClaudeProfileTarget(spoofed, { orcaProfilesRoot: orcaRoot }));
  assert.equal(nativeAccountFingerprint(spoofed), undefined);

  // Managed removal helpers refuse external paths outside `<dataDir>/accounts`.
  const accountsDir = join(dataDir, 'accounts');
  assert.equal(await deleteAccountHome(accountsDir, homeDir), false);
  assert.equal(await recycleAccountHome(accountsDir, homeDir), false);

  // Unlinking removes ONLY PugPort's reference; external directory and files remain untouched.
  const unlinked = unlinkExternalClaudeProfile(linked.id, [baseClaudeTarget, linked]);
  assert.equal(unlinked.externalDirectoryModified, false);
  assert.deepEqual(
    unlinked.remaining.map((item) => item.id),
    [baseClaudeTarget.id],
  );
  assert.equal(existsSync(homeDir), true);
  assert.deepEqual(readdirSync(homeDir).sort(), ['.claude.json', 'settings.json']);
  assert.equal(readFileSync(join(homeDir, '.claude.json'), 'utf8'), claudeJson);
  assert.equal(readFileSync(join(homeDir, 'settings.json'), 'utf8'), '{"theme":"dark"}');
});

test('external Claude profile Express routes support discovery, opt-in link, busy check, and reference-only unlink', async (t) => {
  const root = makeFixtureRoot(t);
  const orcaRoot = join(root, 'orca', 'claude-profiles');
  mkdirSync(orcaRoot, { recursive: true, mode: 0o700 });
  const profileId = '88888888-8888-4888-8888-888888888888';
  const homeDir = seedOrcaProfile(orcaRoot, profileId, {
    files: { 'keep-me.txt': 'orca-owned-data' },
  });

  let targets: RuntimeTarget[] = [baseClaudeTarget];
  let busyId = '';
  const checkedIds: string[] = [];
  const invalidatedIds: Array<string | undefined> = [];
  let failRefresh = false;

  const app = express();
  app.use(express.json());
  registerExternalClaudeProfileRoutes(app, {
    getTargets: () => targets,
    isAccountBusy: (id) => id === busyId,
    addLinkedTarget: async (target) => {
      await new Promise((r) => setTimeout(r, 15));
      targets = [...targets, target];
    },
    removeLinkedTarget: (id) => {
      targets = targets.filter((item) => item.id !== id);
    },
    checkAccount: async (id) => {
      checkedIds.push(id);
    },
    refreshAccounts: async () => {
      if (failRefresh) throw new Error('/secret/internal/path refresh failure');
      return { accounts: [], providers: [] };
    },
    onCacheInvalidate: (id) => invalidatedIds.push(id),
    options: { orcaProfilesRoot: orcaRoot, env: {} },
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolveListen) => {
    const instance = app.listen(0, '127.0.0.1', () => resolveListen(instance));
  });
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // 1. Discover
  const listRes = await fetch(`${baseUrl}/api/accounts/external-claude-profiles`);
  assert.equal(listRes.status, 200);
  const listed = (await listRes.json()) as { profiles: Array<{ profileId: string; linkable: boolean }> };
  assert.equal(listed.profiles.length, 1);
  assert.equal(listed.profiles[0]?.profileId, profileId);
  assert.equal(listed.profiles[0]?.linkable, true);

  // 2. Reject path traversal ID
  const badRes = await fetch(`${baseUrl}/api/accounts/external-claude-profiles/link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'orca', profileId: '../escape' }),
  });
  assert.equal(badRes.status, 400);

  // 3. Concurrent opt-in links are serialized: exactly one succeeds (201) and one gets 409,
  //    and a post-commit refresh failure never masks the committed link.
  failRefresh = true;
  const [r1, r2] = await Promise.all([
    fetch(`${baseUrl}/api/accounts/external-claude-profiles/link`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'orca', profileId, label: 'Work Ultra' }),
    }),
    fetch(`${baseUrl}/api/accounts/external-claude-profiles/link`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'orca', profileId, label: 'Work Ultra' }),
    }),
  ]);
  failRefresh = false;
  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, [201, 409]);
  const winner = r1.status === 201 ? r1 : r2;
  const linkedBody = (await winner.json()) as {
    target: ExternalClaudeRuntimeTarget;
    externalDirectoryModified: boolean;
  };
  assert.equal(linkedBody.target.id, `claude-external-orca-${profileId}`);
  assert.equal(linkedBody.target.label, 'Work Ultra');
  assert.equal(linkedBody.externalDirectoryModified, false);
  assert.equal(targets.length, 2, 'concurrent links must never create duplicate targets');
  assert.deepEqual(checkedIds, [linkedBody.target.id]);

  // 4. Dedicated external check route re-validates, invalidates cache, and runs checkAccount
  const checkRes = await fetch(
    `${baseUrl}/api/accounts/external-claude-profiles/${encodeURIComponent(linkedBody.target.id)}/check`,
    { method: 'POST' },
  );
  assert.equal(checkRes.status, 200);
  assert.equal(checkedIds.length, 2);
  assert.ok(invalidatedIds.includes(linkedBody.target.id));

  // 5. Busy account cannot unlink
  busyId = linkedBody.target.id;
  const busyRes = await fetch(
    `${baseUrl}/api/accounts/external-claude-profiles/${encodeURIComponent(linkedBody.target.id)}`,
    {
      method: 'DELETE',
    },
  );
  assert.equal(busyRes.status, 409);

  // 6. Idle account unlinks cleanly without touching Orca files
  busyId = '';
  const unlinkRes = await fetch(
    `${baseUrl}/api/accounts/external-claude-profiles/${encodeURIComponent(linkedBody.target.id)}`,
    {
      method: 'DELETE',
    },
  );
  assert.equal(unlinkRes.status, 200);
  const unlinkBody = (await unlinkRes.json()) as { ok: boolean; unlinked: boolean; externalDirectoryModified: boolean };
  assert.equal(unlinkBody.ok, true);
  assert.equal(unlinkBody.unlinked, true);
  assert.equal(unlinkBody.externalDirectoryModified, false);
  assert.equal(targets.length, 1);
  assert.equal(readFileSync(join(homeDir, 'keep-me.txt'), 'utf8'), 'orca-owned-data');
});
