import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  budgetsArgs,
  cloudTools,
  describeArgs,
  parseBudgets,
  parseInstance,
  parseLima,
  parseSpend,
  pickedGcloudLocation,
  spendArgs,
  type CloudTools,
} from '../src/server/cloud-monitor.ts';
import {
  findGcloud,
  findLimactl,
  gcloudPrograms,
  pickedGcloudConfig,
  pickedGcloudProgram,
} from '../src/server/platform/cloud-tools.ts';
import { createGcloudPicker } from '../src/electron/directory-picker.ts';
import type { BrowserWindow, IpcMainInvokeEvent, OpenDialogOptions, OpenDialogReturnValue } from 'electron';
import {
  budgetCheckIntervalMs,
  cloudCheckIntervalMs,
  parseProbe,
  probeScript,
  gcloudChoices,
  monitorOnlyAliases,
  readRemoteServers,
  remoteCheckIntervalMs,
  remoteServerRoutes,
  RemoteServerMonitor,
  sshArgs,
  type SshTarget,
} from '../src/server/remote-servers.ts';
import { ServerEnrollments } from '../src/server/server-enrollments.ts';
import { Devices } from '../src/server/devices/service.ts';
import { SshTunnels } from '../src/server/devices/ssh-tunnel.ts';
import { ManagedKeyFiles } from '../src/server/devices/managed-access.ts';
import {
  gcpConsoleLinks,
  idleCountdown,
  type GcloudSetup,
  type RemoteServersView,
} from '../src/shared/remote-servers.ts';
import { RemoteServerCards } from '../src/ui/RemoteServers.tsx';
import type { DeviceView } from '../src/shared/devices.ts';
import { findNode, nextTurn, uiBundle, uiHarness } from './helpers/ui-harness.ts';
import { fakeHost, fakeTree } from './helpers/fake-host.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

// Synthetic ids only: a documentation address (RFC 5737), a made-up project, billing account and service.
const gcp = {
  project: 'example-project-123',
  zone: 'us-east1-b',
  instance: 'test-vm',
  billingAccount: 'ABCDEF-012345-6789AB',
  budgetLogService: 'budget-guard',
};
const address = '203.0.113.7';
/** gcloud's verb: describe, list or read. */
const verb = (args: readonly string[]) => args.slice(0, 3).find((word) => ['describe', 'list', 'read'].includes(word));
const describe = (status: string, ip?: string) =>
  JSON.stringify({
    status,
    machineType: `https://www.googleapis.com/compute/v1/projects/${gcp.project}/zones/${gcp.zone}/machineTypes/e2-standard-8`,
    networkInterfaces: [{ accessConfigs: [ip ? { natIP: ip } : {}] }],
  });
const budgets = JSON.stringify([
  {
    displayName: 'Test credit budget',
    amount: { specifiedAmount: { currencyCode: 'CAD', units: '405', nanos: 500000000 } },
    thresholdRules: [
      { thresholdPercent: 0.5 },
      { thresholdPercent: 0.9 },
      { thresholdPercent: 0.975 },
      { thresholdPercent: 1 },
    ],
  },
]);
const spend = JSON.stringify([
  {
    timestamp: '2026-12-08T20:00:00.123Z',
    textPayload:
      'Budget alert received: name=Test credit budget cost=12.34 CAD budget=405.50 CAD (stop_vm>=395.00, unlink_billing>=410.00)',
  },
]);
const probe = [
  'cpu  1000 0 500 8000 500 0 0 0 0 0',
  'cpu  1300 0 600 8550 550 0 0 0 0 0',
  'memory-total 32768000',
  'memory-available 8192000',
  'disk 100000000 60000000',
  'cores 8',
  'status heavy job : none',
  'status slots     : 0 busy / 2 heavy, 0 judge running / 2',
  'status idle_min  : 12 / 30 (auto-shutdown)',
].join('\n');

test('describe output becomes the status word, the machine type and a checked IPv4 address', () => {
  assert.deepEqual(parseInstance(describe('RUNNING', address)), {
    status: 'RUNNING',
    machineType: 'e2-standard-8',
    ip: address,
  });
  assert.deepEqual(parseInstance(describe('TERMINATED')), { status: 'TERMINATED', machineType: 'e2-standard-8' });
  // Anything that is not an address is never used as a host name.
  for (const natIP of ['203.0.113.256', '-oProxyCommand=x', 'example.test', '203.0.113.7 -p 2222'])
    assert.equal(
      parseInstance(JSON.stringify({ status: 'RUNNING', networkInterfaces: [{ accessConfigs: [{ natIP }] }] })).ip,
      undefined,
    );
  assert.throws(() => parseInstance('{}'));
  assert.throws(() => parseInstance(JSON.stringify({ status: 'running; rm' })));
  assert.throws(() => parseInstance('not json'));
});

test('budgets, the newest budget alert and Lima VMs are parsed from gcloud and limactl output', () => {
  assert.deepEqual(parseBudgets(budgets), [
    { name: 'Test credit budget', amount: 405.5, currency: 'CAD', thresholds: [50, 90, 97.5, 100] },
  ]);
  // A budget that follows last period's spend has no fixed amount.
  assert.deepEqual(parseBudgets(JSON.stringify([{ displayName: 'Monthly', amount: { lastPeriodAmount: {} } }])), [
    { name: 'Monthly', thresholds: [] },
  ]);
  assert.throws(() => parseBudgets('{}'));

  assert.deepEqual(parseSpend(spend), {
    rows: 1,
    spend: { name: 'Test credit budget', cost: 12.34, currency: 'CAD', budget: 405.5, at: '2026-12-08T20:00:00.123Z' },
  });
  // Structured logs carry the same line in jsonPayload.message.
  assert.equal(
    parseSpend(
      JSON.stringify([
        {
          timestamp: '2026-12-08T20:00:00Z',
          jsonPayload: { message: 'Budget alert received: name=x cost=1.00 USD budget=10.00 USD' },
        },
      ]),
    ).spend?.cost,
    1,
  );
  assert.deepEqual(parseSpend('[]'), { rows: 0 });
  // The first row that reads as a notification counts; a line in another shape, or with two currencies, is skipped.
  const line = (text: string, at = '2026-12-08T21:00:00Z') => ({ timestamp: at, textPayload: text });
  assert.deepEqual(
    parseSpend(
      JSON.stringify([
        line('Budget alert received: truncated'),
        line('Budget alert received: name=x cost=9.00 USD budget=405.00 CAD'),
        line('Budget alert received: name=x cost=7.50 CAD budget=405.00 CAD', '2026-12-08T20:30:00Z'),
      ]),
    ).spend,
    { name: 'x', cost: 7.5, currency: 'CAD', budget: 405, at: '2026-12-08T20:30:00.000Z' },
  );
  assert.deepEqual(parseSpend(JSON.stringify([line('hello')])), { rows: 1 });

  const lima = [
    JSON.stringify({
      name: 'test-vm',
      status: 'Running',
      cpus: 4,
      memory: 8 * 1024 ** 3,
      disk: 100 * 1024 ** 3,
      arch: 'aarch64',
    }),
    JSON.stringify({ name: 'other', status: 'Stopped', cpus: 2 }),
    JSON.stringify({ name: '-bad name', status: 'Running' }),
    'time="..." level=warning msg="not json"',
  ].join('\n');
  assert.deepEqual(parseLima(lima), [
    { name: 'test-vm', status: 'Running', cpus: 4, memory: 8 * 1024 ** 3, disk: 100 * 1024 ** 3, arch: 'aarch64' },
    { name: 'other', status: 'Stopped', cpus: 2 },
  ]);
  assert.deepEqual(parseLima(JSON.stringify([{ name: 'test-vm', status: 'Broken' }])), [
    { name: 'test-vm', status: 'Broken' },
  ]);
  assert.deepEqual(parseLima(''), []);
});

test('gcloud gets each listed id as one --flag=value argument and only read commands', () => {
  const all = [describeArgs(gcp), budgetsArgs(gcp.billingAccount), spendArgs(gcp)];
  for (const args of all) {
    assert.ok(verb(args));
    assert.ok(args.includes('--quiet'));
    assert.doesNotMatch(args.join(' '), /\b(start|stop|resume|suspend|delete|create|set-machine-type|update)\b/);
  }
  assert.deepEqual(describeArgs(gcp).slice(0, 6), [
    'compute',
    'instances',
    'describe',
    'test-vm',
    '--project=example-project-123',
    '--zone=us-east1-b',
  ]);
  assert.equal(budgetsArgs(gcp.billingAccount)[3], '--billing-account=ABCDEF-012345-6789AB');
  assert.match(spendArgs(gcp)[2]!, /resource\.labels\.service_name="budget-guard"/);
  assert.ok(spendArgs(gcp).includes('--limit=5'));
});

test('the gcp block is checked like the rest of the list: names only, never an option, a path or a program', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pugport-gcp-list-'));
  const file = join(directory, 'remote-servers.json');
  try {
    writeFileSync(file, JSON.stringify({ servers: [{ name: 'vm', ssh: 'test-vm', gcp, statusLines: 12 }] }));
    assert.deepEqual((await readRemoteServers(file)).servers, [{ name: 'vm', ssh: 'test-vm', gcp, statusLines: 12 }]);
    const broken: Array<[object, string]> = [
      [{ ...gcp, project: '--impersonate-service-account=x' }, 'servers.0.gcp.project'],
      [{ ...gcp, instance: '-q' }, 'servers.0.gcp.instance'],
      [{ ...gcp, zone: 'us-east1-b --format=x' }, 'servers.0.gcp.zone'],
      [{ ...gcp, billingAccount: 'billingAccounts/x' }, 'servers.0.gcp.billingAccount'],
      [{ ...gcp, budgetLogService: 'x" OR true' }, 'servers.0.gcp.budgetLogService'],
      // A synced list can never say which gcloud runs or which credentials it reads.
      [{ ...gcp, gcloud: '/tmp/evil' }, 'servers.0.gcp'],
      [{ ...gcp, configDir: '/tmp/evil' }, 'servers.0.gcp'],
    ];
    for (const [value, at] of broken) {
      writeFileSync(file, JSON.stringify({ servers: [{ name: 'vm', gcp: value }] }));
      assert.equal((await readRemoteServers(file)).errorAt, at, JSON.stringify(value));
    }
    for (const field of ['gcloud', 'gcloudPath', 'cloudsdkConfig']) {
      writeFileSync(file, JSON.stringify({ servers: [{ name: 'vm', gcp, [field]: '/tmp/evil' }] }));
      assert.equal((await readRemoteServers(file)).errorAt, 'servers.0');
    }
    writeFileSync(file, JSON.stringify({ servers: [{ name: 'vm', statusLines: 0 }] }));
    assert.equal((await readRemoteServers(file)).errorAt, 'servers.0.statusLines');
  } finally {
    rmSync(directory, removeTreeOptions);
  }
});

test('gcloud runs from this computer only: the Settings path or one found locally, never the synced list', async () => {
  const runs: { file: string; args: readonly string[]; env?: NodeJS.ProcessEnv }[] = [];
  const host = fakeHost('darwin', {
    env: { PATH: '/usr/bin:/opt/sdk/bin' },
    fs: fakeTree({
      '/opt/sdk/bin/gcloud': 'exec',
      '/Users/fixture/tools/gcloud': 'exec',
      '/Users/fixture/tools/readme': 'file',
    }),
    run: async (file, args, options) => {
      runs.push({ file, args, env: options?.env });
      return { stdout: '[]', stderr: '' };
    },
  });
  assert.equal(findGcloud(undefined, undefined, host), '/opt/sdk/bin/gcloud');
  assert.equal(findGcloud('/Users/fixture/tools/gcloud', undefined, host), '/Users/fixture/tools/gcloud');
  // A configured location that is not a program finds nothing, rather than quietly running another gcloud.
  assert.equal(findGcloud('/Users/fixture/tools/readme', undefined, host), undefined);
  assert.equal(findGcloud('relative/gcloud', undefined, host), undefined);

  let location: { path?: string; configDir?: string } | undefined = { configDir: '/Users/fixture/.gcloud-test' };
  const tools = cloudTools(() => location, host);
  await tools.gcloud(['billing', 'budgets', 'list']);
  assert.equal(runs[0]!.file, '/opt/sdk/bin/gcloud');
  assert.equal(runs[0]!.env?.CLOUDSDK_CONFIG, '/Users/fixture/.gcloud-test');
  assert.equal(runs[0]!.env?.CLOUDSDK_CORE_DISABLE_PROMPTS, '1');
  location = { path: '/Users/fixture/tools/gcloud' };
  await tools.gcloud(['billing', 'budgets', 'list']);
  assert.equal(runs[1]!.file, '/Users/fixture/tools/gcloud');
  assert.equal(runs[1]!.env?.CLOUDSDK_CONFIG, undefined);
  location = { path: '/Users/fixture/tools/readme' };
  await assert.rejects(tools.gcloud(['billing', 'budgets', 'list']), { code: 'ENOENT' });
  assert.equal(runs.length, 2);

  // Windows ships gcloud as a .cmd wrapper, which PugPort never runs through cmd.exe.
  const windows = fakeHost('win32', {
    env: { PATH: 'C:\\sdk\\bin' },
    fs: fakeTree({ 'C:\\sdk\\bin\\gcloud.cmd': 'exec' }),
  });
  assert.equal(findGcloud(undefined, undefined, windows), undefined);
});

test('Settings offers the gcloud programs and config folders found here, by id, including an SDK beside the config', () => {
  const host = fakeHost('darwin', {
    env: { PATH: '/usr/bin' },
    fs: fakeTree({
      '/opt/homebrew/bin/gcloud': { link: '/opt/homebrew/Caskroom/gcloud' },
      '/opt/homebrew/Caskroom/gcloud': 'exec',
      '/Users/fixture/google-cloud-sdk/bin/gcloud': 'exec',
      '/Users/fixture/ops/google-cloud-sdk/bin/gcloud': 'exec',
      '/Users/fixture/ops/.gcloud': 'dir',
      '/Users/fixture/.config/gcloud': 'dir',
    }),
  });
  assert.deepEqual(gcloudPrograms(undefined, host), [
    '/Users/fixture/google-cloud-sdk/bin/gcloud',
    '/opt/homebrew/bin/gcloud',
  ]);
  const setup = gcloudChoices({ configDir: '/Users/fixture/ops/.gcloud' }, true, host);
  assert.deepEqual(
    setup.programs.map((item) => item.path),
    [
      '/Users/fixture/google-cloud-sdk/bin/gcloud',
      '/opt/homebrew/bin/gcloud',
      '/Users/fixture/ops/google-cloud-sdk/bin/gcloud',
    ],
  );
  assert.deepEqual(
    setup.configs.map((item) => item.path),
    ['/Users/fixture/ops/.gcloud', '/Users/fixture/.config/gcloud'],
  );
  for (const item of [...setup.programs, ...setup.configs]) assert.match(item.id, /^[0-9a-f]{16}$/);
  assert.equal(setup.found, '/Users/fixture/google-cloud-sdk/bin/gcloud');
  // With only the SDK beside the chosen config folder, that is the one found automatically.
  const beside = fakeHost('darwin', {
    fs: fakeTree({ '/Users/fixture/ops/google-cloud-sdk/bin/gcloud': 'exec', '/Users/fixture/ops/.gcloud': 'dir' }),
  });
  assert.equal(
    gcloudChoices({ configDir: '/Users/fixture/ops/.gcloud' }, true, beside).found,
    '/Users/fixture/ops/google-cloud-sdk/bin/gcloud',
  );
  assert.equal(gcloudChoices(undefined, true, beside).found, undefined);
});

test('a location from the file dialog is resolved, must be absolute and of the right kind, and anything else is refused', () => {
  const host = fakeHost('darwin', {
    fs: fakeTree({
      '/Users/fixture/ops/google-cloud-sdk/bin/gcloud': 'exec',
      '/Users/fixture/bin/gcloud': { link: '/Users/fixture/ops/google-cloud-sdk/bin/gcloud' },
      '/Users/fixture/ops/readme': 'file',
      '/Users/fixture/ops/gcloud.cmd': 'exec',
      '/Users/fixture/ops/.gcloud': 'dir',
      '/Users/fixture/ops/link-to-config': { link: '/Users/fixture/ops/.gcloud' },
      // A relative name that would resolve against the working folder.
      '.gcloud': 'dir',
      gcloud: 'exec',
    }),
  });
  assert.equal(
    pickedGcloudProgram('/Users/fixture/ops/google-cloud-sdk/bin/gcloud', host),
    '/Users/fixture/ops/google-cloud-sdk/bin/gcloud',
  );
  // A link is stored as the program it points to.
  assert.equal(
    pickedGcloudProgram('/Users/fixture/bin/gcloud', host),
    '/Users/fixture/ops/google-cloud-sdk/bin/gcloud',
  );
  for (const path of [
    'gcloud',
    '../ops/google-cloud-sdk/bin/gcloud',
    '/Users/fixture/ops/readme',
    '/Users/fixture/ops/gcloud.cmd',
    '/Users/fixture/ops/.gcloud',
    '/Users/fixture/missing',
    '/Users/fixture/ops/google-cloud-sdk/bin/gcloud\n',
    42,
  ])
    assert.equal(pickedGcloudProgram(path, host), undefined, String(path));
  assert.equal(pickedGcloudConfig('/Users/fixture/ops/.gcloud', host), '/Users/fixture/ops/.gcloud');
  assert.equal(pickedGcloudConfig('/Users/fixture/ops/link-to-config', host), '/Users/fixture/ops/.gcloud');
  for (const path of ['.gcloud', '/Users/fixture/ops/readme', '/Users/fixture/missing', undefined])
    assert.equal(pickedGcloudConfig(path, host), undefined, String(path));

  // The desktop process's message: the settings change only for a valid pick of a known kind.
  const current = { configDir: '/Users/fixture/ops/.gcloud' };
  assert.deepEqual(pickedGcloudLocation(current, 'program', '/Users/fixture/bin/gcloud', host), {
    configDir: '/Users/fixture/ops/.gcloud',
    path: '/Users/fixture/ops/google-cloud-sdk/bin/gcloud',
  });
  assert.deepEqual(pickedGcloudLocation(undefined, 'config', '/Users/fixture/ops/link-to-config', host), {
    configDir: '/Users/fixture/ops/.gcloud',
  });
  assert.throws(() => pickedGcloudLocation(current, 'program', '/Users/fixture/ops/readme', host), /不是可以直接运行/);
  assert.throws(() => pickedGcloudLocation(current, 'config', '/Users/fixture/ops/readme', host), /找不到这个配置目录/);
  assert.throws(() => pickedGcloudLocation(current, 'path', '/Users/fixture/bin/gcloud', host), /Unknown/);
});

test('the desktop picker asks the system file dialog, only for the app page, and hands only the picked path on', async () => {
  const frame = { url: 'http://127.0.0.1:4317/' };
  const contents = { mainFrame: frame };
  const window = { webContents: contents, isDestroyed: () => false } as unknown as BrowserWindow;
  const event = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  const saved: [string, string][] = [];
  const dialogs: OpenDialogOptions[] = [];
  let answer: OpenDialogReturnValue = { canceled: false, filePaths: ['/Users/fixture/ops/.gcloud'] };
  const pick = createGcloudPicker(
    () => window,
    'http://127.0.0.1:4317',
    async (_owner, options) => {
      dialogs.push(options);
      return answer;
    },
    async (field, path) => {
      saved.push([field, path]);
    },
  );
  assert.equal(await pick(event, 'config'), true);
  assert.deepEqual(saved, [['config', '/Users/fixture/ops/.gcloud']]);
  assert.deepEqual(dialogs[0]!.properties, ['openDirectory', 'showHiddenFiles']);
  answer = { canceled: false, filePaths: ['/Users/fixture/ops/google-cloud-sdk/bin/gcloud'] };
  assert.equal(await pick(event, 'program'), true);
  assert.deepEqual(dialogs[1]!.properties, ['openFile', 'showHiddenFiles']);
  assert.deepEqual(saved[1], ['program', '/Users/fixture/ops/google-cloud-sdk/bin/gcloud']);
  answer = { canceled: true, filePaths: ['/ignored'] };
  assert.equal(await pick(event, 'program'), false);
  assert.equal(saved.length, 2);
  // Another page, another frame, or an unknown field: no dialog, nothing saved.
  const other = { sender: contents, senderFrame: { url: 'https://example.test/' } } as unknown as IpcMainInvokeEvent;
  await assert.rejects(pick(other, 'program'));
  await assert.rejects(pick({ sender: {}, senderFrame: frame } as unknown as IpcMainInvokeEvent, 'program'));
  await assert.rejects(pick(event, '/bin/sh'));
  assert.equal(dialogs.length, 3);
  assert.equal(saved.length, 2);
});

test('Lima is a Mac-only section: limactl is never looked for on Windows or Linux', async () => {
  const tree = { '/opt/homebrew/bin/limactl': 'exec' as const, 'C:\\lima\\limactl': 'exec' as const };
  assert.equal(findLimactl(fakeHost('darwin', { fs: fakeTree(tree) })), '/opt/homebrew/bin/limactl');
  assert.equal(findLimactl(fakeHost('darwin')), undefined);
  for (const platform of ['win32', 'linux'] as const) {
    const host = fakeHost(platform, {
      env: { PATH: platform === 'win32' ? 'C:\\lima' : '/opt/homebrew/bin' },
      fs: fakeTree(tree),
      run: async () => {
        throw new Error('nothing may run');
      },
    });
    assert.equal(findLimactl(host), undefined);
    assert.equal(cloudTools(() => undefined, host).lima!(), undefined);
  }
  const mac = fakeHost('darwin', {
    fs: fakeTree(tree),
    run: async (file, args) => {
      assert.equal(file, '/opt/homebrew/bin/limactl');
      assert.deepEqual(args, ['list', '--json']);
      return { stdout: JSON.stringify({ name: 'test-vm', status: 'Stopped' }), stderr: '' };
    },
  });
  assert.match((await cloudTools(() => undefined, mac).lima!())!, /test-vm/);
});

test('SSH to a VM goes straight to the address gcloud read: no ProxyCommand, no shared or kept connection', () => {
  // Every other box keeps exactly the arguments it had.
  assert.deepEqual(sshArgs('test-box'), [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=8',
    '--',
    'test-box',
    'sh',
    '-s',
  ]);
  const args = sshArgs('test-vm', { hostName: address });
  const options = args.filter((_, index) => args[index - 1] === '-o');
  for (const option of [
    'ProxyCommand=none',
    'ProxyJump=none',
    `HostName=${address}`,
    'StrictHostKeyChecking=yes',
    'ControlMaster=no',
    'ControlPath=none',
    'ControlPersist=no',
  ])
    assert.ok(options.includes(option), option);
  // The alias still names the user, key and HostKeyAlias, so those are not overridden.
  assert.ok(!options.some((option) => /^(User|IdentityFile|HostKeyAlias)=/.test(option)));
  assert.deepEqual(args.slice(-4), ['--', 'test-vm', 'sh', '-s']);
});

test('status commands can show several lines; one line stays exactly as before', () => {
  assert.match(
    probeScript({ statusCommand: 'my-status' }),
    /echo "status \$\(timeout 5 sh -c 'my-status' <\/dev\/null 2>\/dev\/null \| head -n1\)"/,
  );
  const script = probeScript({ statusCommand: 'my-status', statusLines: 12 });
  assert.match(
    script,
    /timeout 5 sh -c 'my-status' <\/dev\/null 2>\/dev\/null \| head -n12 \| awk '\{print "status " \$0\}'/,
  );
  assert.doesNotMatch(script.replace('2>/dev/null', ''), /sudo|apt|install|\brm\b|>|\btee\b|curl|wget/);
  assert.equal(
    parseProbe(probe).status,
    'heavy job : none\nslots     : 0 busy / 2 heavy, 0 judge running / 2\nidle_min  : 12 / 30 (auto-shutdown)',
  );
  assert.deepEqual(idleCountdown(parseProbe(probe).status), { idle: 12, limit: 30 });
  assert.equal(idleCountdown('heavy job : none'), undefined);
  assert.equal(idleCountdown(undefined), undefined);
});

type Fakes = {
  power: () => Promise<string>;
  budgets: () => Promise<string>;
  log: () => Promise<string>;
  gcloudCalls: string[][];
  sshCalls: { alias: string; target?: SshTarget }[];
  reports: { state: string; detail?: string }[];
};

function monitorFixture(
  server: object,
  options: { sshAvailable?: boolean; tools?: boolean; accountRoute?: boolean } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), 'pugport-gcp-monitor-'));
  const file = join(directory, 'remote-servers.json');
  writeFileSync(file, JSON.stringify({ servers: [server] }));
  let clock = Date.parse('2026-12-08T20:00:00Z');
  const fakes: Fakes = {
    power: async () => describe('RUNNING', address),
    budgets: async () => budgets,
    log: async () => spend,
    gcloudCalls: [],
    sshCalls: [],
    reports: [],
  };
  const tools: CloudTools = {
    gcloud: async (args) => {
      fakes.gcloudCalls.push(args);
      if (args[2] === 'describe') return fakes.power();
      if (args[2] === 'list') return fakes.budgets();
      return fakes.log();
    },
  };
  const monitor = new RemoteServerMonitor(
    file,
    async (alias, _script, target) => {
      fakes.sshCalls.push({ alias, ...(target ? { target } : {}) });
      return probe;
    },
    () => clock,
    undefined,
    undefined,
    {
      sshAvailable: () => options.sshAvailable ?? true,
      accountRoute: () => options.accountRoute ?? false,
      nodeReading: async () => {
        throw new Error('a Google Cloud VM is never read through a node');
      },
      onStatus: (_server, status) => fakes.reports.push({ state: status.state, detail: status.detail }),
    },
    options.tools === false ? undefined : tools,
  );
  return {
    monitor,
    fakes,
    advance: (ms: number) => {
      clock += ms;
    },
    close: () => rmSync(directory, removeTreeOptions),
  };
}

test('a stopped VM is never contacted over SSH: gcloud first, SSH only while it runs, at its current address', async () => {
  const f = monitorFixture({ name: 'test-vm', ssh: 'test-vm', statusCommand: 'my-status', statusLines: 12, gcp });
  try {
    f.fakes.power = async () => describe('TERMINATED');
    let view = (await f.monitor.view(true)).servers[0]!;
    assert.deepEqual(f.fakes.sshCalls, []);
    assert.equal(view.cloud?.status, 'TERMINATED');
    assert.equal(view.cloud?.ip, undefined);
    assert.equal(view.live, undefined);
    assert.deepEqual(f.fakes.reports, [{ state: 'offline', detail: 'gcp-terminated' }]);

    // Stopping, starting, or running without an address: still no SSH.
    for (const status of ['STOPPING', 'PROVISIONING', 'SUSPENDED']) {
      f.advance(cloudCheckIntervalMs);
      f.fakes.power = async () => describe(status);
      await f.monitor.view(true);
    }
    f.advance(cloudCheckIntervalMs);
    f.fakes.power = async () => describe('RUNNING');
    await f.monitor.view(true);
    assert.deepEqual(f.fakes.sshCalls, []);

    f.advance(cloudCheckIntervalMs);
    f.fakes.power = async () => describe('RUNNING', address);
    view = (await f.monitor.view(true)).servers[0]!;
    assert.deepEqual(f.fakes.sshCalls, [{ alias: 'test-vm', target: { hostName: address } }]);
    assert.equal(view.live?.online, true);
    assert.equal(view.live?.cpuPercent, 40);
    assert.equal(view.cloud?.machineType, 'e2-standard-8');
    assert.equal(f.fakes.reports.at(-1)?.state, 'online');

    // gcloud stops answering: the last state stays on the card, and nothing is reached over SSH on an old answer.
    f.advance(remoteCheckIntervalMs);
    f.fakes.power = async () => {
      throw Object.assign(new Error('exit 1'), { stderr: 'ERROR: Reauthentication required.' });
    };
    view = (await f.monitor.view(true)).servers[0]!;
    assert.equal(f.fakes.sshCalls.length, 1);
    assert.equal(view.cloud?.status, 'RUNNING');
    assert.equal(view.cloud?.reason, 'gcloud 没有登录或登录已过期。');
    assert.equal(view.cloud?.readAt, '2026-12-08T20:02:05.000Z');
    // Even a running answer 25 seconds old is not used once a newer read failed: the VM may have stopped since.
    f.advance(cloudCheckIntervalMs);
    f.fakes.power = async () => describe('RUNNING', address);
    await f.monitor.view(true);
    assert.equal(f.fakes.sshCalls.length, 2);
    f.advance(remoteCheckIntervalMs - 10_000);
    await f.monitor.view(true);
    assert.equal(f.fakes.sshCalls.length, 2);
    f.advance(cloudCheckIntervalMs);
    f.fakes.power = async () => {
      throw Object.assign(new Error('exit 1'), { stderr: 'ERROR: (gcloud) deadline exceeded' });
    };
    await f.monitor.view(true);
    assert.equal(f.fakes.sshCalls.length, 2);
    // A stop after that: the last SSH readings stay, the VM is not contacted.
    f.advance(cloudCheckIntervalMs);
    f.fakes.power = async () => describe('TERMINATED');
    view = (await f.monitor.view(true)).servers[0]!;
    assert.equal(f.fakes.sshCalls.length, 2);
    assert.equal(view.cloud?.reason, undefined);
    assert.equal(view.live?.cpuPercent, 40);
  } finally {
    f.close();
  }
});

test('power state every 25 seconds, SSH at most every 3 minutes, budgets every 10, and refreshes share reads', async () => {
  const f = monitorFixture({ name: 'test-vm', ssh: 'test-vm', gcp });
  const count = (command: string) => f.fakes.gcloudCalls.filter((args) => verb(args) === command).length;
  try {
    const first = await f.monitor.view(false);
    assert.equal(f.fakes.gcloudCalls.length, 0);
    assert.equal(first.servers[0]!.cloud, undefined);
    await Promise.all([f.monitor.view(true), f.monitor.view(true)]);
    assert.deepEqual([count('describe'), count('list'), count('read'), f.fakes.sshCalls.length], [1, 1, 1, 1]);
    const budget = (await f.monitor.view(false)).servers[0]!.cloud!.budget!;
    assert.deepEqual(budget.spend, {
      name: 'Test credit budget',
      cost: 12.34,
      currency: 'CAD',
      budget: 405.5,
      at: '2026-12-08T20:00:00.123Z',
    });
    assert.equal(budget.budgets?.[0]?.amount, 405.5);

    f.advance(cloudCheckIntervalMs - 1);
    await f.monitor.view(true);
    assert.equal(count('describe'), 1);
    f.advance(1);
    await f.monitor.view(true);
    assert.deepEqual([count('describe'), f.fakes.sshCalls.length], [2, 1]);
    f.advance(remoteCheckIntervalMs);
    await f.monitor.view(true);
    assert.deepEqual([count('describe'), f.fakes.sshCalls.length, count('list')], [3, 2, 1]);
    f.advance(budgetCheckIntervalMs);
    await f.monitor.view(true);
    assert.deepEqual([count('list'), count('read')], [2, 2]);
    // Reads go through gcloud only; nothing that changes the VM or the account.
    for (const args of f.fakes.gcloudCalls) assert.ok(verb(args));
  } finally {
    f.close();
  }
});

test('without gcloud or this computer\u2019s own alias the VM is never reached, and a node route is never used', async () => {
  const missing = monitorFixture({ name: 'test-vm', ssh: 'test-vm', gcp }, { tools: false });
  try {
    const view = (await missing.monitor.view(true)).servers[0]!;
    assert.equal(view.cloud?.reason, '这台电脑找不到 gcloud。');
    assert.equal(view.cloud?.status, undefined);
    assert.deepEqual(missing.fakes.sshCalls, []);
    // Nothing is reported that this computer could not read.
    assert.deepEqual(missing.fakes.reports, []);
  } finally {
    missing.close();
  }
  const noAlias = monitorFixture({ name: 'test-vm', ssh: 'test-vm', gcp }, { sshAvailable: false, accountRoute: true });
  try {
    const view = (await noAlias.monitor.view(true)).servers[0]!;
    assert.equal(view.cloud?.status, 'RUNNING');
    assert.equal(view.missingSsh, 'test-vm');
    assert.deepEqual(noAlias.fakes.sshCalls, []);
    assert.deepEqual(noAlias.fakes.reports, [{ state: 'online', detail: 'gcp-running' }]);
  } finally {
    noAlias.close();
  }
});

test('the budget keeps its last good figures, dated, through failed reads and unreadable log lines', async () => {
  const f = monitorFixture({ name: 'test-vm', gcp });
  const budget = async () => (await f.monitor.view(true)).servers[0]!.cloud!.budget!;
  try {
    let shown = await budget();
    assert.equal(shown.readAt, '2026-12-08T20:00:00.000Z');
    assert.equal(shown.spend?.cost, 12.34);
    // Log lines that do not read as a notification keep the last figure; the read itself succeeded.
    f.advance(budgetCheckIntervalMs);
    f.fakes.log = async () =>
      JSON.stringify([{ timestamp: '2026-12-08T20:09:00Z', textPayload: 'Budget alert received: ?' }]);
    shown = await budget();
    assert.equal(shown.spend?.cost, 12.34);
    assert.equal(shown.noSpend, undefined);
    assert.equal(shown.readAt, '2026-12-08T20:10:00.000Z');
    // A failed read keeps everything and the time of the last good read.
    f.advance(budgetCheckIntervalMs);
    f.fakes.budgets = async () => {
      throw Object.assign(new Error('exit 1'), { stderr: 'PERMISSION_DENIED' });
    };
    shown = await budget();
    assert.equal(shown.reason, 'gcloud 的账号没有读取权限。');
    assert.equal(shown.readAt, '2026-12-08T20:10:00.000Z');
    assert.equal(shown.budgets?.[0]?.amount, 405.5);
    assert.equal(shown.spend?.cost, 12.34);
    // An empty log means no notification yet.
    f.advance(budgetCheckIntervalMs);
    f.fakes.budgets = async () => budgets;
    f.fakes.log = async () => '[]';
    shown = await budget();
    assert.equal(shown.spend, undefined);
    assert.equal(shown.noSpend, true);
    assert.equal(shown.readAt, '2026-12-08T20:30:00.000Z');
  } finally {
    f.close();
  }
});

test('Lima VMs come with the list on a Mac with limactl, and not at all without it', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pugport-lima-'));
  const file = join(directory, 'remote-servers.json');
  try {
    let listing: Promise<string> | undefined = Promise.resolve(
      JSON.stringify({ name: 'test-vm', status: 'Running', cpus: 4 }),
    );
    const tools: CloudTools = {
      gcloud: async () => {
        throw new Error('no gcloud needed');
      },
      lima: () => listing,
    };
    let clock = 0;
    const monitor = new RemoteServerMonitor(file, undefined, () => clock, undefined, undefined, undefined, tools);
    assert.equal((await monitor.view(false)).lima, undefined);
    const view = await monitor.view(true);
    assert.deepEqual(view.lima?.machines, [{ name: 'test-vm', status: 'Running', cpus: 4 }]);
    clock += cloudCheckIntervalMs;
    listing = undefined;
    assert.equal((await monitor.view(true)).lima, undefined);
    // Without Lima tools (Windows, Linux) there is no lima key.
    assert.equal('lima' in (await new RemoteServerMonitor(file).view(true)), false);
  } finally {
    rmSync(directory, removeTreeOptions);
  }
});

test('a Google Cloud VM is never connected: automatic enrollment skips it and a manual start is refused', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pugport-gcp-enroll-'));
  const file = join(directory, 'remote-servers.json');
  writeFileSync(file, JSON.stringify({ servers: [{ name: 'test-vm', ssh: 'test-vm', gcp }] }));
  const access = {
    view: async () => ({ devices: [], slackHost: null }),
    enrolledServerDevice: async () => undefined,
    removeLegacyServer: async () => {},
  } as unknown as Devices;
  const jobs = new ServerEnrollments(
    file,
    access,
    '/fake',
    fakeHost('darwin', {
      run: async () => {
        throw new Error('nothing may run');
      },
    }),
    async () => {
      throw new Error('a Google Cloud VM must not be enrolled');
    },
    undefined,
    { sshAvailable: () => true, delay: async () => {} },
  );
  try {
    await jobs.runAutomatic();
    assert.deepEqual(jobs.list(), []);
    await assert.rejects(jobs.start('test-vm'), /只做监控/);
  } finally {
    await jobs.close();
    rmSync(directory, removeTreeOptions);
  }
});

test('disconnecting a watched VM forgets the pairing here only: no revoke, no SSH uninstall, no opt-out', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pugport-gcp-disconnect-'));
  const file = join(directory, 'remote-servers.json');
  const list = JSON.stringify({ servers: [{ name: 'test-vm', ssh: 'test-vm', gcp }] });
  writeFileSync(file, list);
  const removed: string[] = [];
  const device = {
    id: 'node-1',
    name: 'test-vm',
    address: '127.0.0.1',
    pairedAt: '',
    tunnel: { ssh: 'test-vm', remotePort: 4318 },
  };
  const access = {
    view: async () => ({ devices: removed.length ? [] : [device], slackHost: null }),
    enrolledServerDevice: async () => (removed.length ? undefined : device.id),
    serverReach: () => ({ ownSsh: true, account: false }),
    remove: async (id: string) => {
      removed.push(id);
      return { devices: [], slackHost: null, note: 'unreachable' };
    },
  } as unknown as Devices;
  const runs: string[] = [];
  const jobs = new ServerEnrollments(
    file,
    access,
    '/fake',
    fakeHost('darwin', {
      run: async (command, args) => {
        runs.push([command, ...args].join(' '));
        return { stdout: '', stderr: '' };
      },
    }),
    undefined,
    undefined,
    { sshAvailable: () => true, delay: async () => {} },
  );
  try {
    const result = await jobs.disconnect('test-vm', true);
    assert.deepEqual(removed, ['node-1']);
    assert.deepEqual(runs, []);
    assert.match(result.note ?? '', /没有连这台 Google Cloud 云主机/);
    assert.equal(readFileSync(file, 'utf8'), list);
    // Nothing paired any more: nothing to do, still nothing run.
    await jobs.disconnect('test-vm', false);
    assert.deepEqual(runs, []);
  } finally {
    await jobs.close();
    rmSync(directory, removeTreeOptions);
  }
});

test('Devices opens no tunnel of any kind to a watched VM, closes one left open, and says why', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pugport-gcp-devices-'));
  const stored = {
    id: '00000000-0000-4000-8000-0000000000a1',
    name: 'test-vm',
    enrolledServer: 'test-vm',
    address: '127.0.0.1',
    token: Buffer.alloc(32, 7).toString('base64url'),
    peerId: 'peer',
    pairedAt: '2026-12-01T00:00:00Z',
    tunnel: { ssh: 'test-vm', remotePort: 4318 },
  };
  writeFileSync(join(directory, 'devices.json'), JSON.stringify({ version: 1, devices: [stored] }));
  const events: string[] = [];
  let open = true;
  const tunnels = new SshTunnels();
  tunnels.isOpen = (name) => open && name === 'test-vm';
  tunnels.ensure = async (route) => {
    events.push(`ensure:${typeof route === 'string' ? route : route.name}`);
    return 47001;
  };
  tunnels.close = async (name) => {
    events.push(`close:${name}`);
    open = false;
  };
  const devices = new Devices({
    file: join(directory, 'devices.json'),
    selfName: 'fixture',
    tunnels,
    sshAvailable: () => true,
    monitorOnly: (alias) => alias === 'test-vm',
    managedKeys: new ManagedKeyFiles(join(directory, 'server-access')),
    ownSsh: {
      config: async () => {
        throw new Error('no ssh -G');
      },
      run: async () => {
        throw new Error('no ssh');
      },
    },
    fetch: (async () => {
      events.push('fetch');
      return Response.json({ ok: true });
    }) as typeof fetch,
  });
  try {
    const view = (await devices.view(true)).devices[0]!;
    assert.deepEqual(events, ['close:test-vm']);
    assert.equal(view.monitorOnly, true);
    assert.equal(view.missingSsh, undefined);
    assert.equal(view.accessUpgrade, undefined);
    assert.match(view.reason ?? '', /只做监控/);
    await devices.check(stored.id);
    await assert.rejects(devices.ensureReachable(stored.id), /只做监控/);
    const removed = await devices.remove(stored.id);
    assert.equal(removed.devices.length, 0);
    // Pairing it again is refused before any tunnel.
    await assert.rejects(
      devices.add({ address: '127.0.0.1', code: '123456', tunnel: { ssh: 'test-vm', remotePort: 4318 } }),
      /只做监控/,
    );
    assert.ok(!events.some((event) => event.startsWith('ensure') || event === 'fetch'), events.join());
  } finally {
    await devices.close();
    rmSync(directory, removeTreeOptions);
  }
});

test('which aliases are watched comes from the list, and a half-saved list keeps the last answer', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pugport-gcp-aliases-'));
  const file = join(directory, 'remote-servers.json');
  try {
    const watched = monitorOnlyAliases(file);
    assert.equal(watched('test-vm'), false);
    writeFileSync(
      file,
      JSON.stringify({
        servers: [
          { name: 'test-vm', ssh: 'test-vm', gcp },
          { name: 'box', ssh: 'box' },
        ],
      }),
    );
    assert.equal(watched('test-vm'), true);
    assert.equal(watched('box'), false);
    writeFileSync(file, '{"servers": [');
    assert.equal(watched('test-vm'), true);
    writeFileSync(file, JSON.stringify({ servers: [{ name: '' }] }));
    assert.equal(watched('test-vm'), true);
    rmSync(file);
    assert.equal(watched('test-vm'), false);
  } finally {
    rmSync(directory, removeTreeOptions);
  }
});

type Handler = (req: unknown, res: unknown) => Promise<void>;
function routes(
  monitor: RemoteServerMonitor,
  caller: 'other' | 'executor',
  saved: object[],
  initial?: { path?: string; configDir?: string },
) {
  const table = new Map<string, Handler>();
  const app = new Proxy({} as Record<string, unknown>, {
    get: (_target, method: string) => (path: string, handler: Handler) => table.set(`${method} ${path}`, handler),
  });
  let location = initial;
  remoteServerRoutes(app as never, monitor, async () => caller, {
    get: () => location,
    save: (value) => {
      saved.push(value);
      location = value;
    },
  });
  return async (method: string, path: string, body?: unknown) => {
    const reply: { status: number; body?: unknown } = { status: 200 };
    const res = {
      locals: { owner: true },
      status(code: number) {
        reply.status = code;
        return res;
      },
      json(value: unknown) {
        reply.body = value;
        return res;
      },
      setHeader() {},
      end() {},
    };
    await table.get(`${method} ${path}`)!({ body, query: {}, headers: {} }, res);
    return reply;
  };
}

test('the gcloud route takes no path at all: only the desktop window, and only an id of something found here', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pugport-gcloud-setting-'));
  const file = join(directory, 'remote-servers.json');
  writeFileSync(file, JSON.stringify({ servers: [{ name: 'test-vm', gcp }] }));
  const monitor = new RemoteServerMonitor(file);
  try {
    const saved: object[] = [];
    // The folder chosen earlier (in the file dialog) is offered back as a choice.
    const chosen = { configDir: directory };
    const executor = routes(monitor, 'executor', saved, chosen);
    assert.equal((await executor('put', '/api/remote-servers/gcloud', { config: 'default' })).status, 403);
    const listed = (await executor('get', '/api/remote-servers/gcloud')).body as GcloudSetup;
    assert.equal(listed.needed, true);
    const folder = listed.configs.find((item) => item.path === directory)!;
    assert.ok(folder);
    const desktop = routes(monitor, 'other', saved, chosen);
    // A path, or any field but the two ids, is refused before anything looks at the disk.
    for (const body of [
      { path: '/bin/sh' },
      { configDir: directory },
      { program: '/bin/sh' },
      { config: directory },
      { program: 'auto', extra: 'x' },
    ])
      await assert.rejects(desktop('put', '/api/remote-servers/gcloud', body), JSON.stringify(body));
    assert.equal((await desktop('put', '/api/remote-servers/gcloud', { program: 'f'.repeat(16) })).status, 400);
    assert.deepEqual(saved, []);
    const back = await desktop('put', '/api/remote-servers/gcloud', { config: 'default', program: 'auto' });
    assert.equal(back.status, 200);
    assert.deepEqual(saved, [{}]);
    const again = await desktop('put', '/api/remote-servers/gcloud', { config: folder.id });
    assert.equal(again.status, 400, 'the folder is no longer chosen, so it is no longer offered');
    const kept = routes(monitor, 'other', saved, chosen);
    assert.equal((await kept('put', '/api/remote-servers/gcloud', { config: folder.id })).status, 200);
    assert.deepEqual(saved.at(-1), { configDir: directory });
  } finally {
    rmSync(directory, removeTreeOptions);
  }
});

const cards = (view: RemoteServersView, devices: DeviceView[] = []) =>
  renderToStaticMarkup(
    createElement(RemoteServerCards, {
      view,
      devices,
      onDisconnect() {},
      now: Date.parse('2026-12-08T20:05:00Z'),
      onOpen() {},
      notify() {},
      onConnect() {},
      api: async () => {
        throw new Error('Unexpected API request');
      },
    }),
  );

test('a stopped VM reads as off, not offline; a running one shows its readings, countdown, budget and console links', () => {
  const reading = { ...parseProbe(probe), checkedAt: '2026-12-08T20:00:00Z', lastSeenAt: '2026-12-08T20:00:00Z' };
  const budget = {
    checkedAt: '2026-12-08T20:00:00Z',
    readAt: '2026-12-08T20:00:00Z',
    budgets: parseBudgets(budgets),
    spend: parseSpend(spend).spend,
  };
  const base = { name: 'test-vm', ssh: 'test-vm', gcp, expiresOn: '2027-03-09' };
  const off = cards({
    file: 'f',
    servers: [
      {
        ...base,
        live: { ...reading, online: true },
        cloud: {
          checkedAt: '2026-12-08T20:04:00Z',
          readAt: '2026-12-08T20:04:00Z',
          status: 'TERMINATED',
          machineType: 'e2-standard-8',
          budget,
        },
      },
    ],
  });
  assert.match(off, /instabox-state off" title="TERMINATED">已关机<\/span><span>CPU\/内存已停止计费<\/span>/);
  assert.doesNotMatch(off, /离线|在线|接入|device-status online|自动关机/);
  // The last readings stay, dimmed and dated.
  assert.match(off, /上次读数/);
  assert.match(off, /<div class="remote-server-live" style="opacity:0.55">/);
  assert.match(off, /<span class="device-status">云端状态<\/span><time dateTime="2026-12-08T20:04:00Z"/);
  assert.match(off, /已花（毛额）12\.34 CAD \/ 405\.50 CAD/);
  assert.match(off, /告警档位 50% · 90% · 97\.5% · 100%/);
  const links = gcpConsoleLinks(gcp);
  assert.equal(
    links.instance,
    'https://console.cloud.google.com/compute/instancesDetail/zones/us-east1-b/instances/test-vm?project=example-project-123',
  );
  assert.equal(links.credits, 'https://console.cloud.google.com/billing/ABCDEF-012345-6789AB/credits');
  assert.equal(links.reports, 'https://console.cloud.google.com/billing/ABCDEF-012345-6789AB/reports');
  for (const url of Object.values(links))
    assert.ok(off.includes(`href="${url.replaceAll('&', '&amp;')}" target="_blank"`));

  const on = cards({
    file: 'f',
    servers: [
      {
        ...base,
        live: { ...reading, online: true },
        cloud: {
          checkedAt: '2026-12-08T20:04:00Z',
          readAt: '2026-12-08T20:04:00Z',
          status: 'RUNNING',
          machineType: 'e2-standard-8',
          ip: address,
          budget,
        },
      },
    ],
  });
  assert.match(
    on,
    /instabox-state running" title="RUNNING">运行中<\/span><span translate="no">e2-standard-8 · 203\.0\.113\.7<\/span>/,
  );
  assert.match(on, /CPU<\/span><strong>40%/);
  assert.match(on, /<div class="remote-server-status lines" translate="no"><span title="heavy job : none">/);
  assert.match(
    on,
    /<p class="remote-server-countdown "><strong>约 18 分钟后自动关机<\/strong><span>已空闲 12 \/ 30 分钟<\/span>/,
  );
  assert.doesNotMatch(on, /上次读数|接入/);
  assert.match(on, /读取于 /);

  // gcloud stops answering after RUNNING: the readings are the last ones, dimmed and dated, without a countdown.
  const failing = cards({
    file: 'f',
    servers: [
      {
        ...base,
        live: { ...reading, online: true },
        cloud: {
          checkedAt: '2026-12-08T20:04:30Z',
          readAt: '2026-12-08T20:04:00Z',
          status: 'RUNNING',
          ip: address,
          reason: 'gcloud 读取超时',
        },
      },
    ],
  });
  assert.match(failing, /上次读数/);
  assert.match(failing, /<div class="remote-server-live" style="opacity:0.55">/);
  assert.doesNotMatch(failing, /自动关机/);
  assert.match(failing, /gcloud 读取超时/);

  // A node paired before the entry got its gcp block: watch-only, with a way to let it go, never Connect.
  const paired = cards(
    { file: 'f', servers: [{ ...base, cloud: { checkedAt: '2026-12-08T20:04:00Z', status: 'TERMINATED' } }] },
    [
      {
        id: 'node-1',
        name: 'test-vm',
        address: '127.0.0.1',
        pairedAt: '',
        tunnel: { ssh: 'test-vm', remotePort: 4318 },
        monitorOnly: true,
        online: false,
      },
    ],
  );
  assert.match(
    paired,
    /只做监控：这台云主机不作为节点使用，PugPort 不会连它。请断开节点。<\/p><button type="button" class="button secondary tiny">断开<\/button>/,
  );
  assert.doesNotMatch(paired, /接入/);
});

test('the @@@ menu never offers to connect a watched VM', async () => {
  const code = await uiBundle('src/ui/Workspace.tsx');
  const stamp = '2026-12-08T20:00:00Z';
  const conversation = { id: 'a', projectId: 'project', title: 'a', createdAt: stamp, updatedAt: stamp };
  const state = {
    app: { name: 'Fixture', version: 'test', platform: 'darwin', dataDir: 'fixture' },
    projects: [],
    conversations: [conversation],
    runs: [],
    workflows: [],
    conversationMessages: [],
    targets: [],
    runtimes: [],
    approvals: [],
    plugins: [],
    settings: { toolApprovalMode: 'auto', executionPolicy: 'cli-first' },
  };
  const h = uiHarness(code);
  const props = {
    state,
    conversation,
    notify() {},
    onConversation() {},
    onAddProject() {},
    onMemory() {},
    onInspect() {},
    api: async (path: string) => {
      if (path === '/api/devices') return { devices: [] };
      if (path.startsWith('/api/remote-servers'))
        return {
          file: 'f',
          servers: [
            { name: 'test-vm', ssh: 'test-vm', gcp },
            { name: 'test-box', ssh: 'test-box' },
          ],
        };
      return { messages: [] };
    },
  };
  const render = () => h.render('ConversationWorkspace', props);
  const input = () => findNode(render(), (n) => n.type === 'textarea' && n.props.id === 'conversation-input')!;
  input().props.onChange({ target: { value: '@@@', selectionStart: 3 } });
  await nextTurn();
  render();
  await nextTurn();
  const menu = findNode(render(), (n) => n.type?.name === 'MentionMenu')!;
  assert.equal(
    JSON.stringify(menu.props.unconnectedServers.map((server: { name: string }) => server.name)),
    '["test-box"]',
  );
  h.unmount();
});

test('Lima VMs are cards of their own; without them nothing is added', () => {
  const html = cards({
    file: 'f',
    servers: [],
    lima: {
      checkedAt: '2026-12-08T20:00:00Z',
      machines: [
        { name: 'test-vm', status: 'Stopped', cpus: 4, memory: 8 * 1024 ** 3, disk: 100 * 1024 ** 3, arch: 'aarch64' },
      ],
    },
  });
  assert.match(
    html,
    /<h3 translate="no" title="test-vm">test-vm<\/h3><span class="plan-badge" translate="no">Lima<\/span>/,
  );
  assert.match(html, /已停止/);
  assert.match(html, /4 CPU · 内存 8 GB · 磁盘 100 GB/);
  assert.equal(cards({ file: 'f', servers: [], lima: { checkedAt: '2026-12-08T20:00:00Z', machines: [] } }), '');
  assert.equal(cards({ file: 'f', servers: [] }), '');
});

test('Settings picks gcloud from what was found, by id, and other places only through the desktop file dialog', async () => {
  const setup: GcloudSetup = {
    found: '/Users/fixture/google-cloud-sdk/bin/gcloud',
    programs: [{ id: 'a'.repeat(16), path: '/Users/fixture/google-cloud-sdk/bin/gcloud' }],
    configs: [{ id: 'b'.repeat(16), path: '/Users/fixture/.config/gcloud' }],
    needed: true,
  };
  const calls: { method: string; body?: unknown }[] = [];
  const picks: string[] = [];
  const bridge = {
    pickDirectory: async () => null,
    pickGcloud: async (field: string) => {
      picks.push(field);
      return true;
    },
  };
  const h = uiHarness(await uiBundle('src/ui/GcloudSettings.tsx'), {
    window: {
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      comboRunnerDesktop: bridge,
    },
  });
  const props = {
    api: async (_path: string, body: unknown, method: string) => {
      calls.push({ method, body });
      return setup;
    },
  };
  h.render('GcloudSettings', props);
  await nextTurn();
  const tree = h.render('GcloudSettings', props);
  const selects = [] as any[];
  findNode(tree, (node) => {
    if (typeof node.type === 'function' && node.type.name === 'Select') selects.push(node);
    return false;
  });
  assert.deepEqual(
    selects.map((node) => node.props.ariaLabel),
    ['gcloud 位置', '配置目录'],
  );
  assert.equal(
    findNode(tree, (node) => node.type === 'select'),
    undefined,
  );
  // Options are picked by id; the path is only the visible, untranslated label.
  assert.equal(
    JSON.stringify(selects[0].props.options),
    JSON.stringify([
      { value: 'auto', label: '自动查找' },
      { value: 'a'.repeat(16), label: '/Users/fixture/google-cloud-sdk/bin/gcloud', translate: 'no' },
    ]),
  );
  assert.equal(
    JSON.stringify(selects[1].props.options),
    JSON.stringify([
      { value: 'default', label: 'gcloud 默认位置' },
      { value: 'b'.repeat(16), label: '/Users/fixture/.config/gcloud', translate: 'no' },
    ]),
  );
  assert.equal(selects[0].props.value, 'auto');
  assert.equal(selects[1].props.value, 'default');
  selects[0].props.onChange('a'.repeat(16));
  await nextTurn();
  assert.equal(
    JSON.stringify(calls.filter((call) => call.method === 'PUT')),
    JSON.stringify([{ method: 'PUT', body: { program: 'a'.repeat(16) } }]),
  );
  const button = findNode(
    h.render('GcloudSettings', props),
    (node) => node.type === 'button' && node.props.children === '选择其他位置…',
  )!;
  button.props.onClick();
  await nextTurn();
  assert.deepEqual(picks, ['program']);
  findNode(
    h.render('GcloudSettings', props),
    (node) => node.type === 'button' && node.props.children === '选择文件夹…',
  )!.props.onClick();
  await nextTurn();
  assert.deepEqual(picks, ['program', 'config']);
  // No input box: nothing in the page takes a typed path.
  assert.equal(
    findNode(h.render('GcloudSettings', props), (node) => node.type === 'input'),
    undefined,
  );
  h.unmount();
});
