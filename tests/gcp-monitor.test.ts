import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  spendArgs,
  type CloudTools,
} from '../src/server/cloud-monitor.ts';
import { findGcloud, findLimactl } from '../src/server/platform/cloud-tools.ts';
import {
  budgetCheckIntervalMs,
  cloudCheckIntervalMs,
  parseProbe,
  probeScript,
  readRemoteServers,
  remoteCheckIntervalMs,
  remoteServerRoutes,
  RemoteServerMonitor,
  sshArgs,
  type SshTarget,
} from '../src/server/remote-servers.ts';
import { ServerEnrollments } from '../src/server/server-enrollments.ts';
import type { Devices } from '../src/server/devices/service.ts';
import { gcpConsoleLinks, idleCountdown, type RemoteServersView } from '../src/shared/remote-servers.ts';
import { RemoteServerCards } from '../src/ui/RemoteServers.tsx';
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
    name: 'Test credit budget',
    cost: 12.34,
    currency: 'CAD',
    budget: 405.5,
    at: '2026-12-08T20:00:00.123Z',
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
    )?.cost,
    1,
  );
  assert.equal(parseSpend('[]'), undefined);
  assert.equal(parseSpend(JSON.stringify([{ timestamp: '2026-12-08T20:00:00Z', textPayload: 'hello' }])), undefined);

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
  assert.ok(spendArgs(gcp).includes('--limit=1'));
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
  assert.equal(findGcloud(undefined, host), '/opt/sdk/bin/gcloud');
  assert.equal(findGcloud('/Users/fixture/tools/gcloud', host), '/Users/fixture/tools/gcloud');
  // A configured location that is not a program finds nothing, rather than quietly running another gcloud.
  assert.equal(findGcloud('/Users/fixture/tools/readme', host), undefined);
  assert.equal(findGcloud('relative/gcloud', host), undefined);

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
  assert.equal(findGcloud(undefined, windows), undefined);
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
  const fakes: Fakes = { power: async () => describe('RUNNING', address), gcloudCalls: [], sshCalls: [], reports: [] };
  const tools: CloudTools = {
    gcloud: async (args) => {
      fakes.gcloudCalls.push(args);
      if (args[2] === 'describe') return fakes.power();
      if (args[2] === 'list') return budgets;
      return spend;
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

type Handler = (req: unknown, res: unknown) => Promise<void>;
function routes(monitor: RemoteServerMonitor, caller: 'other' | 'executor', saved: object[]) {
  const table = new Map<string, Handler>();
  const app = new Proxy({} as Record<string, unknown>, {
    get: (_target, method: string) => (path: string, handler: Handler) => table.set(`${method} ${path}`, handler),
  });
  let location: { path?: string; configDir?: string } | undefined;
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

test('only the desktop window can say where gcloud is; executors and bad locations are refused', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pugport-gcloud-setting-'));
  const file = join(directory, 'remote-servers.json');
  writeFileSync(file, JSON.stringify({ servers: [{ name: 'test-vm', gcp }] }));
  const monitor = new RemoteServerMonitor(file);
  try {
    const saved: object[] = [];
    const executor = routes(monitor, 'executor', saved);
    assert.equal((await executor('put', '/api/remote-servers/gcloud', { path: '/bin/sh' })).status, 403);
    assert.equal(((await executor('get', '/api/remote-servers/gcloud')).body as { needed: boolean }).needed, true);
    const desktop = routes(monitor, 'other', saved);
    assert.equal(
      (await desktop('put', '/api/remote-servers/gcloud', { path: join(directory, 'missing') })).status,
      400,
    );
    assert.equal(
      (await desktop('put', '/api/remote-servers/gcloud', { configDir: join(directory, 'missing') })).status,
      400,
    );
    assert.equal((await desktop('put', '/api/remote-servers/gcloud', { path: 'gcloud' })).status, 400);
    await assert.rejects(desktop('put', '/api/remote-servers/gcloud', { path: '', extra: 'x' }));
    assert.deepEqual(saved, []);
    const ok = await desktop('put', '/api/remote-servers/gcloud', { path: '', configDir: directory });
    assert.equal(ok.status, 200);
    assert.deepEqual(saved, [{ configDir: directory }]);
    assert.equal((ok.body as { configDir?: string }).configDir, directory);
  } finally {
    rmSync(directory, removeTreeOptions);
  }
});

const cards = (view: RemoteServersView) =>
  renderToStaticMarkup(
    createElement(RemoteServerCards, {
      view,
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
    budgets: parseBudgets(budgets),
    spend: parseSpend(spend),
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
