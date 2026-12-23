import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeExecutionArgs, claudeHybridInitProblem } from '../src/server/adapters/claude.ts';
import { piToolArguments } from '../src/server/adapters/pi.ts';
import {
  checkHybridRoute,
  hybridAttachmentContext,
  hybridCloudReason,
  hybridGate,
  hybridLocalReason,
  hybridScratch,
  HybridVaults,
  StreamUnmasker,
} from '../src/server/hybrid.ts';
import { commandKey } from '../src/server/platform/command-key.ts';
import { shownKeys } from '../src/ui/shortcut-keys.ts';
import { hybridModeAvailable } from '../src/server/platform/hybrid.ts';
import { PrivacyVault } from '../src/server/privacy-gate.ts';
import { freeTierAllowed } from '../src/server/routing.ts';
import { filterSyncValue, syncSettingsKeys } from '../src/shared/account-sync.ts';
import {
  gateSummaryLine,
  hybridCloudTools,
  hybridLocalTools,
  isHybridCloudTool,
  mergeGateSummary,
} from '../src/shared/hybrid.ts';
import { relaxingSettingsPatch } from '../src/shared/permission-change.ts';
import { defaultPrivacyPolicy } from '../src/shared/privacy-gate.ts';
import type { ExecuteContext, RunInput, RuntimeSnapshot, RuntimeTarget } from '../src/shared/types.ts';
import { isWorkMode, modePrompt, workModeMarker } from '../src/shared/work-modes.ts';
import { fakeHost } from './helpers/fake-host.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

const mac = fakeHost('darwin');
const card = (id: string, extra: Partial<RuntimeTarget>): RuntimeTarget => ({
  id,
  provider: 'claude',
  label: id,
  command: 'unused',
  environment: 'native',
  enabled: true,
  ...extra,
});
const claude = card('claude-card', {});
const paidApi = card('api-paid', { provider: 'pi', gateway: 'api', apiProvider: 'deepseek' });
const omlx = card('api-omlx', {
  provider: 'pi',
  gateway: 'api',
  apiProvider: 'omlx',
  apiBaseUrl: 'http://127.0.0.1:8000/v1',
});
const loopback = card('api-loopback', {
  provider: 'pi',
  gateway: 'api',
  apiProvider: 'custom',
  apiBaseUrl: 'http://localhost:9000/v1',
  apiMayLog: true,
});
const hostedFree = card('api-free', {
  provider: 'pi',
  gateway: 'api',
  apiProvider: 'custom',
  apiBaseUrl: 'https://free.example.test/v1',
  apiMayLog: true,
});

test('shortcuts are written with Command on macOS only, and Ctrl+Tab stays', () => {
  assert.deepEqual(
    [commandKey(mac), commandKey(fakeHost('win32')), commandKey(fakeHost('linux'))],
    [true, false, false],
  );
  assert.equal(shownKeys('Ctrl+Shift+F', true), '⇧⌘F');
  assert.equal(shownKeys('Ctrl+K', true), '⌘K');
  assert.equal(shownKeys('Ctrl+Tab', true), 'Ctrl+Tab');
  assert.equal(shownKeys('Ctrl+K', undefined), 'Ctrl+K');
});

test('Hybrid is offered on macOS only', () => {
  assert.equal(hybridModeAvailable(mac), true);
  assert.equal(hybridModeAvailable(fakeHost('win32')), false);
  assert.equal(hybridModeAvailable(fakeHost('linux')), false);
  assert.equal(isWorkMode('hybrid'), true);
});

test('only executors PugPort can strip of file access may be the cloud side', () => {
  assert.equal(hybridCloudReason(claude, mac), undefined);
  assert.equal(hybridCloudReason(paidApi, mac), undefined);
  for (const provider of ['codex', 'cursor', 'grok'] as const)
    assert.equal(hybridCloudReason(card(provider, { provider }), mac), 'reads-files');
  // A gateway in front of a native CLI still starts that CLI with its own file tools.
  assert.equal(hybridCloudReason(card('claude-gateway', { gateway: 'magpie' }), mac), 'reads-files');
  assert.equal(hybridCloudReason(card('pi-cli', { provider: 'pi' }), mac), 'reads-files');
  assert.equal(hybridCloudReason(omlx, mac), 'local');
  assert.equal(hybridCloudReason(loopback, mac), 'local');
  assert.equal(hybridCloudReason(hostedFree, mac), 'may-log');
  assert.equal(hybridCloudReason({ ...claude, enabled: false }, mac), 'disabled');
  assert.equal(hybridCloudReason(undefined, mac), 'missing');
});

test('only an enabled local model card may be the local side, and only on macOS', () => {
  assert.equal(hybridLocalReason(omlx, mac), undefined);
  assert.equal(hybridLocalReason(loopback, mac), undefined);
  assert.equal(hybridLocalReason({ ...omlx, enabled: false }, mac), 'disabled');
  assert.equal(hybridLocalReason(claude, mac), 'not-local');
  assert.equal(hybridLocalReason(hostedFree, mac), 'not-local');
  assert.equal(hybridLocalReason(undefined, mac), 'missing');
  for (const platform of ['win32', 'linux'] as const)
    assert.equal(hybridLocalReason(omlx, fakeHost(platform)), 'not-local');
});

test('a pair is checked as saved and never repaired with another card', () => {
  const targets = [claude, omlx, card('codex-card', { provider: 'codex' })];
  const route = { cloud: { runtimeId: claude.id }, local: { runtimeId: omlx.id } };
  assert.deepEqual(checkHybridRoute(route, targets, mac), {});
  assert.deepEqual(checkHybridRoute(undefined, targets, mac), { unset: true });
  assert.deepEqual(
    checkHybridRoute({ cloud: { runtimeId: 'codex-card' }, local: { runtimeId: claude.id } }, targets, mac),
    { cloud: 'reads-files', local: 'not-local' },
  );
  assert.deepEqual(checkHybridRoute({ ...route, local: { runtimeId: 'gone' } }, targets, mac), { local: 'missing' });
});

const context = (input: Partial<RunInput>, overrides: Partial<ExecuteContext> = {}): ExecuteContext => ({
  target: claude,
  input: { prompt: 'Synthetic', projectPath: process.cwd(), kind: 'general', permissionMode: 'read-only', ...input },
  route: { runtimeId: claude.id, model: 'haiku', kind: 'general', reasons: [], warnings: [] },
  signal: new AbortController().signal,
  emit: () => undefined,
  approve: async () => false,
  approvalMode: 'auto',
  ...overrides,
});
const cloudSide = { role: 'cloud' as const, runtimeId: claude.id, conversationId: 'chat' };
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test('the Hybrid cloud side starts Claude with no built-in tools and only the allow-listed PugPort tools', () => {
  const args = claudeExecutionArgs(
    context(
      { hybrid: cloudSide },
      {
        agentBridge: {
          url: 'http://127.0.0.1:1/mcp',
          token: 'synthetic',
          // The bridge's wider list must not widen the pre-approved tools.
          extraTools: ['web_search', 'web_fetch', 'read_document', 'call_tool', 'report_outcome'],
        },
      },
    ),
    '/synthetic/mcp.json',
  );
  assert.equal(after(args, '--tools'), '');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(after(args, '--setting-sources'), '');
  assert.ok(args.includes('--disable-slash-commands'));
  assert.equal(after(args, '--permission-mode'), 'manual');
  assert.equal(after(args, '--permission-prompts'), 'none');
  assert.ok(!args.includes('--permission-prompt-tool'));
  assert.ok(!args.includes('--settings'), 'no settings JSON that could name a memory directory');
  assert.equal(after(args, '--mcp-config'), '/synthetic/mcp.json');
  const allowed = after(args, '--allowedTools').split(',');
  assert.deepEqual(
    allowed.sort(),
    ['ask_local', 'ask_user', 'report_outcome', 'set_plan', 'web_fetch', 'web_search'].map((n) => `mcp__pugport__${n}`),
  );
  for (const name of allowed) assert.ok(isHybridCloudTool(name.replace('mcp__pugport__', '')));
  assert.ok(!args.some((arg) => /Read|Glob|Grep|Edit|Write|Bash/.test(arg)));

  // Without the bridge there is still nothing built in.
  const bare = claudeExecutionArgs(context({ hybrid: cloudSide, permissionMode: 'workspace-write' }));
  assert.equal(after(bare, '--tools'), '');
  assert.ok(!bare.includes('--mcp-config') && !bare.includes('--allowedTools'));
  // Ask-mode chats do not open a host prompt channel for the cloud side either.
  const asking = claudeExecutionArgs(context({ hybrid: cloudSide }, { approvalMode: 'ask' }));
  assert.equal(after(asking, '--permission-prompts'), 'none');
  // Other runs keep their arguments.
  assert.equal(after(claudeExecutionArgs(context({})), '--tools'), 'Read,Glob,Grep');
  assert.equal(
    after(claudeExecutionArgs(context({ hybrid: { ...cloudSide, role: 'local' } })), '--tools'),
    'Read,Glob,Grep',
  );
});

test('a Claude start that reports any other tool or MCP server is refused on the Hybrid cloud side', () => {
  const ctx = context({ hybrid: cloudSide });
  const ours = { tools: ['mcp__pugport__ask_local', 'mcp__pugport__web_search'], mcp_servers: [{ name: 'pugport' }] };
  assert.equal(claudeHybridInitProblem(ctx, ours), undefined);
  assert.equal(claudeHybridInitProblem(ctx, { tools: [], mcp_servers: [] }), undefined);
  assert.deepEqual(claudeHybridInitProblem(ctx, { ...ours, tools: [...ours.tools, 'Read'] }), {
    tools: ['Read'],
    servers: [],
  });
  assert.deepEqual(claudeHybridInitProblem(ctx, { ...ours, tools: ['mcp__pugport__read_document'] })?.tools, [
    'mcp__pugport__read_document',
  ]);
  assert.deepEqual(claudeHybridInitProblem(ctx, { ...ours, mcp_servers: [{ name: 'pugport' }, { name: 'files' }] }), {
    tools: [],
    servers: ['files'],
  });
  assert.ok(claudeHybridInitProblem(ctx, {}), 'an init that reports nothing is not trusted');
  assert.equal(claudeHybridInitProblem(context({}), { tools: ['Read'] }), undefined);
});

test('the Hybrid cloud side starts Pi with PugPort tools only: no file, command or code tools, no context files', () => {
  const base = { toolless: false, writable: true, factCheck: false, prohibitCommands: false };
  assert.deepEqual(piToolArguments({ ...base, hybridCloud: true, hostTools: ['ask_local', 'web_search'] }), [
    '--no-context-files',
    '--tools',
    'pugport_ask_local,pugport_web_search',
  ]);
  assert.deepEqual(piToolArguments({ ...base, hybridCloud: true, hostTools: [] }), [
    '--no-context-files',
    '--no-tools',
  ]);
  // The local side and ordinary runs keep the usual tools.
  const usual = piToolArguments({ ...base, writable: false, hybridCloud: false, hostTools: ['read_document'] });
  assert.deepEqual(usual, ['--tools', 'read,grep,find,ls,codemode,pugport_read_document']);
  assert.deepEqual(piToolArguments({ ...base, toolless: true, hybridCloud: true, hostTools: ['ask_local'] }), [
    '--no-tools',
    '--no-context-files',
  ]);
});

test('the allow-lists hold no tool that reads this computer for the cloud, and none that reaches out for the local side', () => {
  assert.deepEqual([...hybridCloudTools].sort(), [
    'ask_local',
    'ask_user',
    'report_outcome',
    'set_plan',
    'web_fetch',
    'web_search',
  ]);
  for (const name of ['read_document', 'find_files', 'search_text', 'git', 'delegate', 'call_tool', 'recycle_files'])
    assert.equal(isHybridCloudTool(name), false, name);
  for (const name of ['web_search', 'web_fetch', 'delegate', 'call_tool', 'message_parent', 'ask_local'])
    assert.ok(!(hybridLocalTools as readonly string[]).includes(name), name);
});

test('the free-source sub-task refusal is lifted for the pinned local card of a Hybrid turn only', () => {
  const free = { id: omlx.id, costTier: 'free', apiProvider: 'omlx', local: true, mayLog: false } as RuntimeSnapshot;
  const other = { ...free, id: 'api-other' } as RuntimeSnapshot;
  const child: RunInput = {
    prompt: 'Synthetic',
    projectPath: process.cwd(),
    kind: 'general',
    agentChild: true,
    automaticExecutorSelection: false,
    runtimeId: omlx.id,
  };
  assert.equal(freeTierAllowed(child, free), false, 'an ordinary sub-task still cannot take a free source');
  const local = { role: 'local' as const, runtimeId: omlx.id, conversationId: 'chat' };
  assert.equal(freeTierAllowed({ ...child, hybrid: local }, free), true);
  assert.equal(freeTierAllowed({ ...child, hybrid: local }, other), false);
  assert.equal(freeTierAllowed({ ...child, hybrid: local, runtimeId: other.id }, other), false);
  assert.equal(freeTierAllowed({ ...child, hybrid: { ...local, role: 'cloud' } }, free), false);
});

test('the Hybrid block is for the lead only and carries the mode marker', () => {
  const block = modePrompt('hybrid', 'lead', { write: false });
  assert.ok(block.startsWith(`${workModeMarker} kind="hybrid">`));
  assert.match(block, /ask_local/);
  assert.match(block, /\[\[PERSON_1\]\]/);
  assert.match(block, /write=true is refused/);
  assert.match(modePrompt('hybrid', 'lead', { write: true }), /write=true only when the user asked/);
  assert.equal(modePrompt('hybrid', 'member'), '');
});

test('vaults are owner-only files of their own, kept in memory for incognito chats', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pugport-hybrid-vault-'));
  t.after(() => rmSync(dataDir, removeTreeOptions));
  const vaults = new HybridVaults(dataDir);
  const session = vaults.session('chat-1', { persist: true });
  const token = session.vault.placeholderFor('Synthetic Person', 'person-name');
  session.allowed.add('kept@example.test');
  session.save();
  const file = join(dataDir, 'hybrid-vaults', 'chat-1.json');
  assert.ok(existsSync(file));
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(vaults.session('chat-1', { persist: true }), session, 'one session per conversation');

  const reopened = new HybridVaults(dataDir).session('chat-1', { persist: true });
  assert.equal(reopened.vault.unmask(token), 'Synthetic Person');
  assert.ok(reopened.allowed.has('kept@example.test'));

  const incognito = vaults.session('chat-2', { persist: false });
  incognito.vault.placeholderFor('Hidden Person', 'person-name');
  incognito.save();
  assert.equal(existsSync(join(dataDir, 'hybrid-vaults', 'chat-2.json')), false);

  // A damaged file is dropped, never merged with.
  writeFileSync(join(dataDir, 'hybrid-vaults', 'chat-3.json'), '{"version":1,"vault":{"entries":"broken"}}');
  assert.equal(new HybridVaults(dataDir).session('chat-3', { persist: true }).vault.size, 0);
  assert.equal(existsSync(join(dataDir, 'hybrid-vaults', 'chat-3.json')), false);

  vaults.prune((id) => id === 'chat-1');
  assert.ok(existsSync(file));
  vaults.delete('chat-1');
  assert.equal(existsSync(file), false);
  assert.throws(() => vaults.session('../escape', { persist: true }), /Invalid conversation id/);
});

test('the cloud side starts in an empty folder of its own', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pugport-hybrid-scratch-'));
  t.after(() => rmSync(dataDir, removeTreeOptions));
  const folder = hybridScratch(dataDir, 'chat-1');
  assert.equal(folder, join(dataDir, 'hybrid-scratch', 'chat-1'));
  writeFileSync(join(folder, 'CLAUDE.md'), 'left behind');
  assert.equal(hybridScratch(dataDir, 'chat-1'), folder);
  assert.equal(existsSync(join(folder, 'CLAUDE.md')), false, 'anything left there is removed before the next run');
  assert.throws(() => hybridScratch(dataDir, '../../project'), /Invalid conversation id/);
});

test('attachments reach the cloud side as names and paths, never as content', () => {
  const text = hybridAttachmentContext([
    {
      id: 'a',
      name: 'statement.pdf',
      path: '/synthetic/attachments/statement.pdf',
      mimeType: 'application/pdf',
      size: 10,
      kind: 'file',
      text: 'Account 000123456789 belongs to Synthetic Person',
    },
  ]);
  assert.match(text, /statement\.pdf/);
  assert.match(text, /ask_local/);
  assert.ok(!text.includes('000123456789') && !text.includes('Synthetic Person'));
  assert.equal(hybridAttachmentContext([]), '');
});

test('streamed placeholders are put back even when a token arrives in pieces', () => {
  const vault = new PrivacyVault();
  const person = vault.placeholderFor('Synthetic Person', 'person-name');
  const stream = new StreamUnmasker(vault);
  let shown = '';
  for (const piece of [
    'Hello ',
    person.slice(0, 1),
    person.slice(1, 5),
    person.slice(5),
    ', see [',
    '1] and [[UNKNOWN',
    '_9]] too [[',
  ])
    shown += stream.push(piece);
  shown += stream.flush();
  assert.equal(shown, 'Hello Synthetic Person, see [1] and [[UNKNOWN_9]] too [[');
  // Character by character, nothing leaks half a token.
  const slow = new StreamUnmasker(vault);
  let out = '';
  for (const char of `a${person}b`) {
    const piece = slow.push(char);
    assert.ok(!piece.includes('[['));
    out += piece;
  }
  assert.equal(out + slow.flush(), 'aSynthetic Personb');
});

test('values left to the user are masked unless they answer, and an allowed value stays allowed', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pugport-hybrid-gate-'));
  t.after(() => rmSync(dataDir, removeTreeOptions));
  const session = new HybridVaults(dataDir).session('chat', { persist: true });
  const policy = { ...defaultPrivacyPolicy, email: 'ask' as const };
  const text = 'Write to first@example.test and second@example.test, card 4242 4242 4242 4242.';

  const unanswered = await hybridGate(text, 'prompt', { session, policy });
  assert.ok(!unanswered.text.includes('first@example.test') && !unanswered.text.includes('4242 4242'));
  assert.deepEqual(
    unanswered.summary.findings.map((finding) => [finding.category, finding.action, finding.count]),
    [
      ['payment-card', 'mask', 1],
      ['email', 'mask', 2],
    ],
  );

  const other = new HybridVaults(dataDir).session('chat-allow', { persist: true });
  let asked = 0;
  const allowed = await hybridGate(text, 'local-result', {
    session: other,
    policy,
    ask: async (result) => {
      asked++;
      assert.deepEqual(result.asks.map((ask) => ask.text).sort(), ['first@example.test', 'second@example.test']);
      return 'allow';
    },
  });
  assert.ok(allowed.text.includes('first@example.test') && allowed.text.includes('second@example.test'));
  assert.ok(!allowed.text.includes('4242 4242'), 'a strict category is masked whatever the answer');
  // Later crossings do not ask again and do not mask what was let through.
  const later = await hybridGate('cc first@example.test', 'prompt', {
    session: other,
    policy,
    ask: async () => assert.fail('asked again'),
  });
  assert.equal(later.text, 'cc first@example.test');
  assert.equal(asked, 1);
  const saved = JSON.parse(readFileSync(join(dataDir, 'hybrid-vaults', 'chat-allow.json'), 'utf8'));
  assert.deepEqual(saved.allowed.sort(), ['first@example.test', 'second@example.test']);

  // A question that fails is a no.
  const failed = await hybridGate('third@example.test', 'local-result', {
    session: other,
    policy,
    ask: async () => {
      throw new Error('window closed');
    },
  });
  assert.ok(!failed.text.includes('third@example.test'));
});

test('a masked name is masked part by part in later text', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pugport-hybrid-names-'));
  t.after(() => rmSync(dataDir, removeTreeOptions));
  const session = new HybridVaults(dataDir).session('chat', { persist: true });
  const options = { session, policy: defaultPrivacyPolicy };
  const first = await hybridGate('Copy Rosalind Achterberg-Lund and Li Wei on it.', 'prompt', {
    ...options,
    classify: async (text) =>
      ['Rosalind Achterberg-Lund', 'Li Wei'].map((name) => ({
        category: 'person-name' as const,
        start: text.indexOf(name),
        end: text.indexOf(name) + name.length,
      })),
  });
  assert.match(first.text, /^Copy \[\[PERSON_1\]\] and \[\[PERSON_2\]\] on it\.$/);
  // No classifier this time: the parts are known from the vault.
  const later = await hybridGate(
    'Tell Rosalind that Achterberg and Lund are one person; Li and Wei stay.',
    'prompt',
    options,
  );
  assert.ok(!/Rosalind|Achterberg|Lund/.test(later.text), later.text);
  assert.match(later.text, /Li and Wei stay/, 'short Latin parts are not masked on their own');
  assert.equal(
    session.vault.unmask(later.text),
    'Tell Rosalind that Achterberg and Lund are one person; Li and Wei stay.',
  );
});

test('gate summaries carry counts and the recognition outcome, never values', () => {
  const summary = {
    findings: [
      { category: 'person-name' as const, action: 'mask' as const, count: 2 },
      { category: 'payment-card' as const, action: 'mask' as const, count: 1 },
      { category: 'email' as const, action: 'allow' as const, count: 1 },
    ],
    classifier: 'timeout' as const,
  };
  assert.equal(
    gateSummaryLine(summary),
    '隐私关卡：遮住 人名 ×2、银行卡号 ×1；放行 邮箱地址 ×1；本机识别超时，这段内容没有发给云端模型',
  );
  assert.equal(gateSummaryLine({ findings: [], classifier: 'ok' }), '隐私关卡：没有需要遮住的内容');
  const merged = mergeGateSummary(
    { findings: [{ category: 'person-name', action: 'mask', count: 1 }], classifier: 'ok' },
    summary,
  );
  assert.equal(merged.findings.find((finding) => finding.category === 'person-name')?.count, 3);
  assert.equal(merged.classifier, 'timeout');
  assert.equal(mergeGateSummary(merged, { findings: [], classifier: 'ok' }).classifier, 'timeout');
});

test('the pair and the privacy policy stay on this computer', () => {
  const synced = filterSyncValue('conversation', {
    id: 'chat',
    workMode: 'hybrid',
    hybridRoute: { cloud: { runtimeId: 'claude-card' }, local: { runtimeId: 'api-omlx' } },
  });
  assert.equal('hybridRoute' in synced, false);
  assert.equal(synced.workMode, 'hybrid', 'another Mac shows the mode and asks for its own pair');
  assert.ok(!(syncSettingsKeys as readonly string[]).includes('privacyPolicy'));
  assert.deepEqual(filterSyncValue('settings', { privacyPolicy: { email: 'allow' }, locale: 'en' }), { locale: 'en' });
});

test('loosening the privacy policy counts as relaxing a safety setting', () => {
  assert.deepEqual(relaxingSettingsPatch({}, { privacyPolicy: { email: 'allow' } }), {
    privacyPolicy: { email: 'allow' },
  });
  assert.deepEqual(relaxingSettingsPatch({ privacyPolicy: { email: 'ask' } }, { privacyPolicy: { email: 'allow' } }), {
    privacyPolicy: { email: 'allow' },
  });
  assert.deepEqual(
    relaxingSettingsPatch({ privacyPolicy: { email: 'allow' } }, { privacyPolicy: { email: 'mask' } }),
    {},
  );
  assert.deepEqual(
    relaxingSettingsPatch({ privacyPolicy: { email: 'allow' } }, { privacyPolicy: { email: 'ask' } }),
    {},
  );
  // Dropping an override goes back to mask; adding one elsewhere while tightening another still relaxes.
  assert.deepEqual(relaxingSettingsPatch({ privacyPolicy: { email: 'allow' } }, { privacyPolicy: {} }), {});
  assert.ok(
    relaxingSettingsPatch({ privacyPolicy: { email: 'allow' } }, { privacyPolicy: { email: 'mask', phone: 'ask' } })
      .privacyPolicy,
  );
});

test('the Hybrid guide is linked, names the interface as the English UI does, and proposes its terms', () => {
  const guide = readFileSync('docs/HYBRID.md', 'utf8');
  for (const doc of ['docs/FEATURES.md', 'docs/WORK-MODES.md', 'docs/MAC-PORT.md', 'docs/README.md'])
    assert.match(readFileSync(doc, 'utf8'), /HYBRID\.md/, `${doc} points at the Hybrid guide`);
  for (const [, target] of guide.matchAll(/\]\(((?!https?:|#)[^)\s]+)\)/g))
    assert.ok(existsSync(join('docs', target!.split('#')[0]!)), `docs/HYBRID.md → ${target}`);
  const english = Object.values(JSON.parse(readFileSync(join('src', 'shared', 'i18n', 'en.json'), 'utf8')));
  for (const label of [
    'Local redaction',
    'Use these two',
    'Privacy gate',
    'Mask',
    'Ask each time',
    'Allow',
    'Always masked',
  ]) {
    assert.ok(english.includes(label), `en.json has “${label}”`);
    assert.ok(guide.includes(label), `the guide uses “${label}”`);
  }
  for (const name of hybridCloudTools) assert.ok(guide.includes(`\`${name}\``), `the guide lists ${name}`);
  const glossary = readFileSync('docs/ui-glossary.md', 'utf8');
  for (const term of ['Local redaction', 'Privacy gate'])
    assert.match(glossary, new RegExp(`\\| ${term} \\|[^\\n]*\\| PROPOSED \\|`), term);
});
