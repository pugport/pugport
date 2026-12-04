import assert from 'node:assert/strict';
import test from 'node:test';
import { win32 as path } from 'node:path';
import {
  buildSandboxRequest,
  containsPath,
  type SandboxHost,
  type SandboxPolicyInput,
} from '../src/server/sandbox/policy-builder.ts';
import { commandLine, windowsWrapperCommand } from '../src/server/sandbox/command-line.ts';
import { shouldLearn } from '../src/server/sandbox/execution.ts';
import type { RuntimeTarget, RunInput, Settings } from '../src/shared/types.ts';

const host: SandboxHost = {
  home: 'C:\\Users\\fixture',
  dataDir: 'D:\\data',
  secrets: 'C:\\private\\secrets',
  environment: { SystemRoot: 'C:\\Windows', APPDATA: 'C:\\Users\\fixture\\AppData\\Roaming' },
  readExecutePaths: [
    'C:\\Windows',
    'C:\\Tools',
    'D:\\app\\node_modules',
    'C:\\private\\secrets',
    'C:\\Users\\fixture\\.aws',
  ],
  protectedDataPaths: ['D:\\data\\settings.json', 'D:\\data\\accounts\\other', 'D:\\data\\sandbox'],
  realpath: (p) => (p === 'D:\\app\\node_modules' ? 'E:\\packages' : path.resolve(p)),
};
const input: SandboxPolicyInput = {
  provider: 'pi',
  taskKind: 'write',
  projectPath: 'D:\\project',
  runTemp: 'C:\\Temp\\pugport-pi-fixture',
  reportDirectory: 'C:\\Temp\\pugport-sandbox-reports\\pi-fixture',
  reportRoot: 'C:\\Temp\\pugport-sandbox-reports',
};
const grants = (request: ReturnType<typeof buildSandboxRequest>) => [
  ...(request.filesystem?.readwritePaths ?? []),
  ...(request.filesystem?.readonlyPaths ?? []),
];
test('the denial report goes to a host-only folder: never granted, always denied, even inside a granted folder (#116)', () => {
  for (const taskKind of ['write', 'read-only', 'tool-less'] as const) {
    // A project that contains the report folder, and one written with another case and a trailing separator.
    for (const projectPath of [input.projectPath, 'C:\\Temp', 'c:\\temp\\']) {
      const request = buildSandboxRequest({ ...input, taskKind, projectPath }, host);
      const report = request.reportDirectory;
      assert.equal(report, input.reportDirectory);
      assert.notEqual(report.toLowerCase(), request.runTemp.toLowerCase());
      if (request.containment?.type === 'processcontainer')
        assert.equal(request.containment.config?.captureDenials?.outputPath, path.join(report, 'denials.json'));
      assert.ok(request.filesystem?.deniedPaths?.includes(report), `${taskKind} ${projectPath}`);
      for (const granted of grants(request))
        assert.ok(!containsPath(report, granted), `${granted} is inside the report folder`);
      assert.ok(!(request.filesystem?.readwritePaths ?? []).some((p) => p.toLowerCase() === report.toLowerCase()));
    }
  }
  // A grant that names the report folder itself, through a link the host resolves, is dropped rather than granted.
  const linked = buildSandboxRequest(
    { ...input, projectPath: 'D:\\link-to-report' },
    { ...host, realpath: (p) => (p === 'D:\\link-to-report' ? input.reportDirectory : path.resolve(p)) },
  );
  assert.ok(!linked.filesystem?.readwritePaths?.includes(input.reportDirectory));
  assert.ok(linked.filesystem?.deniedPaths?.includes(input.reportDirectory));
});
test('a report folder that shares or nests with the writable run folder is refused', () => {
  for (const reportDirectory of [
    input.runTemp,
    input.runTemp.toUpperCase(),
    path.join(input.runTemp, 'report'),
    path.dirname(input.runTemp),
  ])
    assert.throws(
      () => buildSandboxRequest({ ...input, reportDirectory }, host),
      /sandbox-report-directory-overlaps-run-temp/,
      reportDirectory,
    );
  // The same folder reached through a link the host resolves is refused too.
  assert.throws(
    () =>
      buildSandboxRequest(
        { ...input, reportDirectory: 'D:\\alias' },
        { ...host, realpath: (p) => (p === 'D:\\alias' ? input.runTemp : path.resolve(p)) },
      ),
    /sandbox-report-directory-overlaps-run-temp/,
  );
  // A report root that contains, or sits inside, the writable run folder is refused as well.
  for (const reportRoot of [path.dirname(input.runTemp), input.runTemp, path.join(input.runTemp, 'reports')])
    assert.throws(
      () => buildSandboxRequest({ ...input, reportRoot, reportDirectory: path.join(reportRoot, 'pi-fixture') }, host),
      /sandbox-report-directory-overlaps-run-temp/,
      reportRoot,
    );
});
test('a report folder outside, or equal to, the shared report root is refused', () => {
  for (const reportDirectory of ['C:\\Temp\\pugport-report-pi-fixture', input.reportRoot, 'D:\\elsewhere\\pi-fixture'])
    assert.throws(
      () => buildSandboxRequest({ ...input, reportDirectory }, host),
      /sandbox-report-directory-outside-report-root/,
      reportDirectory,
    );
});
test('every run denies the whole report root, so a concurrent learning run cannot reach another run report folder', () => {
  // Learning mode enforces only deniedPaths, so run B must be denied run A's report folder, not just its own.
  const runA = {
    ...input,
    runTemp: 'C:\\Temp\\pugport-pi-aaaaaa',
    reportDirectory: 'C:\\Temp\\pugport-sandbox-reports\\pi-aaaaaa',
  };
  const runB = {
    ...input,
    runTemp: 'C:\\Temp\\pugport-claude-bbbbbb',
    reportDirectory: 'C:\\Temp\\pugport-sandbox-reports\\claude-bbbbbb',
  };
  for (const taskKind of ['write', 'read-only', 'tool-less'] as const)
    for (const projectPath of [input.projectPath, 'C:\\Temp', 'C:\\Temp\\pugport-sandbox-reports']) {
      for (const [self, other] of [
        [runA, runB],
        [runB, runA],
      ] as const) {
        const request = buildSandboxRequest({ ...self, taskKind, projectPath }, host);
        const label = `${taskKind} ${projectPath} ${self.runTemp}`;
        assert.ok(request.filesystem?.deniedPaths?.includes(input.reportRoot), label);
        assert.ok(
          request.filesystem?.deniedPaths?.some((denied) => containsPath(denied, other.reportDirectory)),
          `${label}: the other run's report folder is denied`,
        );
        for (const granted of grants(request))
          assert.ok(!containsPath(input.reportRoot, granted), `${label}: ${granted} is inside the report root`);
      }
    }
});
test('project modes, canonical tools, private temp, own profile, and fixed permissive capture policy', () => {
  for (const taskKind of ['write', 'read-only', 'tool-less'] as const) {
    const request = buildSandboxRequest({ ...input, taskKind }, host);
    assert.equal(request.filesystem?.readwritePaths?.includes(input.projectPath), taskKind === 'write');
    assert.equal(request.filesystem?.readonlyPaths?.includes(input.projectPath), taskKind === 'read-only');
    assert.equal(request.workingDirectory, taskKind === 'tool-less' ? input.runTemp : input.projectPath);
    assert.ok(request.filesystem?.readwritePaths?.includes(input.runTemp));
    assert.ok(request.filesystem?.readwritePaths?.includes('D:\\data\\pi\\sessions'));
    assert.ok(request.filesystem?.readonlyPaths?.includes('E:\\packages'));
    assert.equal(request.environment?.TEMP, input.runTemp);
    assert.equal(request.inheritDefaultEnvironment, false);
    assert.deepEqual(request.network?.egress, { default: 'allow' });
    assert.deepEqual(request.fallback, { allowDaclMutation: false });
    assert.equal(request.containment?.type, 'processcontainer');
    if (request.containment?.type === 'processcontainer') {
      assert.equal(request.containment.config?.captureDenials?.mode, 'allow');
      assert.equal(request.containment.config?.captureDenials?.retainEtl, false);
      assert.equal(request.containment.config?.learningMode, undefined);
    }
    assert.deepEqual(request.ui, { disable: false, clipboard: 'none', allowInputInjection: false });
  }
});
test('sensitive paths and other CLI profiles are denied; never grant secrets even when supplied as a project', () => {
  const request = buildSandboxRequest({ ...input, projectPath: host.secrets }, host);
  const denied = request.filesystem!.deniedPaths!;
  for (const name of ['.ssh', '.aws', '.azure', '.gnupg', '.kube', '.codex', '.gemini', '.claude', '.grok', '.cursor'])
    assert.ok(denied.includes(path.join(host.home, name)), name);
  assert.ok(denied.includes(host.secrets));
  assert.ok(denied.some((p) => p.endsWith('Google\\Chrome\\User Data')));
  assert.ok(denied.some((p) => p.endsWith('Microsoft\\Credentials')));
  assert.ok(denied.includes('D:\\data\\accounts\\other'));
  assert.ok(!request.filesystem?.readwritePaths?.includes(host.secrets));
  assert.ok(!request.filesystem?.readonlyPaths?.includes(host.secrets));
});
test('host loopback requires an issued nonempty bridge token', () => {
  for (const bridgeToken of [undefined, '', 'synthetic-bridge']) {
    const request = buildSandboxRequest({ ...input, bridgeToken }, host);
    assert.deepEqual(request.network?.ingress, {
      default: bridgeToken ? 'allow' : 'deny',
      hostLoopback: bridgeToken ? 'allow' : 'deny',
    });
  }
});

test('isolated APPDATA still denies host browser, credential and configured sibling CLI homes', () => {
  const request = buildSandboxRequest(
    { ...input, provider: 'cursor' },
    {
      ...host,
      environment: { APPDATA: 'D:\\account\\roaming' },
      hostEnvironment: {
        APPDATA: 'E:\\roaming',
        LOCALAPPDATA: 'E:\\local',
        CODEX_HOME: 'E:\\codex',
        CLAUDE_CONFIG_DIR: 'E:\\claude',
      },
    },
  );
  for (const denied of [
    'E:\\roaming\\Microsoft\\Credentials',
    'E:\\local\\Google\\Chrome\\User Data',
    'E:\\codex',
    'E:\\claude',
  ])
    assert.ok(request.filesystem?.deniedPaths?.includes(denied), denied);
});
test('each executor receives only its own configured account and login paths', () => {
  for (const provider of ['pi', 'claude', 'grok', 'cursor'] as const) {
    const request = buildSandboxRequest(
      { ...input, provider, accountHome: 'D:\\data\\accounts\\own' },
      {
        ...host,
        environment: {
          ...host.environment,
          CLAUDE_CONFIG_DIR: 'D:\\claude',
          GROK_HOME: 'D:\\grok',
          GROK_AUTH_PATH: 'D:\\grok\\auth.json',
          CURSOR_CONFIG_DIR: 'D:\\cursor',
        },
      },
    );
    assert.ok(request.filesystem?.readwritePaths?.includes('D:\\data\\accounts\\own'));
    if (provider !== 'pi') assert.ok(request.filesystem?.readwritePaths?.includes(`D:\\${provider}`));
    assert.ok(!request.filesystem?.readwritePaths?.includes('D:\\data'));
  }
});
test('only trusted native execute contexts with learn enabled qualify; enforce is inactive', () => {
  const target = { provider: 'pi', environment: 'native' } as RuntimeTarget;
  const run = { untrustedContent: false } as RunInput;
  for (const mode of ['off', 'learn', 'enforce'] as const)
    assert.equal(shouldLearn(target, run, { sandbox: { pi: mode } } as Settings), mode === 'learn');
  assert.equal(
    shouldLearn(target, { ...run, untrustedContent: true }, { sandbox: { pi: 'learn' } } as Settings),
    false,
  );
  assert.equal(shouldLearn({ ...target, provider: 'codex' }, run, { sandbox: { codex: 'learn' } } as Settings), false);
});
test('Windows command serialization preserves empty arguments, quotes and trailing slashes; wrappers retain strict checks', () => {
  assert.equal(
    commandLine('C:\\node.exe', ['', 'a"b', 'C:\\space dir\\']),
    '"C:\\node.exe" "" "a\\"b" "C:\\space dir\\\\"',
  );
  // Plain arguments stay unquoted: cmd.exe does not recognise a quoted "/c".
  assert.equal(
    commandLine('C:\\Windows\\System32\\cmd.exe', ['/d', '/c', 'echo MXC_OK', 'C:\\dir\\']),
    '"C:\\Windows\\System32\\cmd.exe" /d /c "echo MXC_OK" C:\\dir\\',
  );
  assert.equal(
    commandLine('C:\\tool.cmd', ['safe']),
    '"C:\\Windows\\System32\\cmd.exe" /d /s /c ' + windowsWrapperCommand('C:\\tool.cmd', ['safe']),
  );
  for (const bad of ['a&b', '%TEMP%', 'a"b', 'a\nb'])
    assert.throws(() => commandLine('tool.cmd', [bad]), /unsafe-wrapper/);
  assert.throws(() => commandLine('tool.ps1', []), /unsupported-runtime-wrapper/);
});

/** How node.exe and other MSVC programs split their command line (CommandLineToArgvW rules). */
function windowsArgv(line: string): string[] {
  const argv: string[] = [];
  let arg = '';
  let quoted = false;
  let started = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    if (char === '\\') {
      let count = 1;
      while (line[index + 1] === '\\') {
        count++;
        index++;
      }
      // 2n backslashes before a quote are n backslashes and the quote still delimits; 2n+1 escape it.
      if (line[index + 1] === '"') {
        arg += '\\'.repeat(Math.floor(count / 2));
        if (count % 2) {
          arg += '"';
          index++;
        }
      } else arg += '\\'.repeat(count);
      started = true;
    } else if (char === '"') {
      if (quoted && line[index + 1] === '"') {
        arg += '"';
        index++;
      } else quoted = !quoted;
      started = true;
    } else if ((char === ' ' || char === '\t') && !quoted) {
      if (started) argv.push(arg);
      arg = '';
      started = false;
    } else {
      arg += char;
      started = true;
    }
  }
  if (started) argv.push(arg);
  return argv;
}

test('Windows .cmd wrappers hand arguments ending in a backslash to the CLI intact', () => {
  const cases = [
    ['D:\\'],
    ['C:\\My Folder\\', '--next'],
    ['D:\\', 'E:\\x'],
    ['C:\\deep\\\\', 'after'],
    ['plain', 'C:\\path\\file.txt', '数据\\', ''],
    ['C:\\a\\b'],
  ];
  for (const args of cases) {
    const line = windowsWrapperCommand('C:\\nodejs\\npx.cmd', args);
    // cmd.exe /d /s /c drops the outer quotes; an npm shim passes %* on to node.exe unchanged.
    assert.deepEqual(windowsArgv(line.slice(1, -1)), ['C:\\nodejs\\npx.cmd', ...args], line);
  }
  // The same arguments through commandLine (an MXC sandbox launch of a .cmd).
  assert.deepEqual(
    windowsArgv(commandLine('C:\\nodejs\\npx.cmd', ['D:\\', 'x']).split(' /d /s /c ')[1]!.slice(1, -1)),
    ['C:\\nodejs\\npx.cmd', 'D:\\', 'x'],
  );
});
