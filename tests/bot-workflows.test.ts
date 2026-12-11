import assert from 'node:assert/strict';
import test from 'node:test';
import {
  botWorkflowFor,
  canRunWorkflow,
  composeBotRequest,
  defaultPicks,
  FOLLOW_UP_CONTEXT_LIMIT,
  followUpRequest,
  groupVisible,
  requestLabel,
  starterPicks,
  togglePick,
} from '../src/shared/bot-workflows.ts';
import { builtinBotTemplates, type BotRunResponse, type BotView } from '../src/shared/bots.ts';
import { reportFileName, reportOutline, reportSources } from '../src/ui/bots/bot-report.ts';
import { findNode, nextTurn, uiBundle, uiHarness, type UiNode } from './helpers/ui-harness.ts';

const workspaceBundle = uiBundle('src/ui/bots/BotWorkspace.tsx');
const sidebarBundle = uiBundle('src/ui/bots/BotsSidebarSection.tsx');

const stamp = '2026-12-11T09:00:00Z';
const bot = (extra: Partial<BotView> = {}): BotView =>
  ({
    id: 'bot:research',
    name: '深度调研',
    templateId: 'deep-research',
    avatar: 'researcher',
    enabled: false,
    presetId: 'investigation',
    delivery: { kind: 'conversation' },
    trigger: 'schedule',
    permissionMode: 'read-only',
    requireConfirmation: false,
    status: 'paused',
    running: false,
    schedule: { type: 'weekly', weekday: 1, time: '09:00' },
    recentRuns: [],
    createdAt: stamp,
    updatedAt: stamp,
    ...extra,
  }) as BotView;

const byClass = (name: string) => (node: UiNode) =>
  typeof node.props?.className === 'string' && node.props.className.split(' ').includes(name);
/** Values built inside the UI sandbox compared as plain data. */
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const fnNamed = (name: string) => (node: UiNode) => typeof node.type === 'function' && node.type.name === name;

test('every runnable built-in template opens a purpose-built workflow with valid defaults and starters', () => {
  const kinds = Object.fromEntries(
    builtinBotTemplates.map((template) => [
      template.id,
      botWorkflowFor({ trigger: template.trigger, templateId: template.id }).kind,
    ]),
  );
  assert.deepEqual(kinds, {
    'deep-research': 'research',
    'writing-studio': 'writing',
    'english-coach': 'coach',
    'morning-brief': 'brief',
    'file-organizer': 'files',
    'watch-and-track': 'watch',
    'team-slack-qa': 'slack',
    'study-coach': 'study',
    'weekly-digest': 'recap',
    'bill-and-deal-watch': 'bills',
    'trip-and-event-planner': 'trip',
    'inbox-triage': 'connector',
    'meeting-prep': 'connector',
  });
  assert.equal(botWorkflowFor({ trigger: 'schedule' }).kind, 'custom');
  assert.equal(botWorkflowFor({ trigger: 'external' }).kind, 'external');
  for (const template of builtinBotTemplates) {
    const workflow = botWorkflowFor({ trigger: template.trigger, templateId: template.id });
    if (!workflow.input) {
      assert.equal(workflow.groups.length, 0, `${template.id}: no composer, no options`);
      continue;
    }
    assert.ok(workflow.groups.length > 0, `${template.id} has its own controls`);
    assert.ok(workflow.runLabel && workflow.stages.length === 3);
    for (const group of workflow.groups) {
      const ids = group.choices.map((choice) => choice.id);
      assert.ok(group.defaults.length > 0 && group.defaults.every((id) => ids.includes(id)), `${group.id} defaults`);
      if (!group.multiple) assert.equal(group.defaults.length, 1, `${group.id} is single choice`);
      if (group.when) {
        const parent = workflow.groups.find((item) => item.id === group.when!.group);
        assert.ok(
          parent?.choices.some((choice) => choice.id === group.when!.choice),
          `${group.id} depends on a real choice`,
        );
      }
    }
    for (const starter of workflow.starters)
      for (const [groupId, choices] of Object.entries(starter.picks ?? {})) {
        const group = workflow.groups.find((item) => item.id === groupId);
        assert.ok(group, `${template.id}/${starter.id} picks a real group`);
        assert.ok(choices.every((id) => group!.choices.some((choice) => choice.id === id)));
      }
  }
  // Deep Research offers the depth, format and source pills plus four starter cards.
  const research = botWorkflowFor({ trigger: 'schedule', templateId: 'deep-research' });
  assert.deepEqual(
    research.groups.map((group) => group.id),
    ['depth', 'format', 'sources'],
  );
  assert.equal(research.starters.length, 4);
});

test('pills pick one, chips toggle without emptying, dependent groups follow their choice', () => {
  const writing = botWorkflowFor({ trigger: 'schedule', templateId: 'writing-studio' });
  let picks = defaultPicks(writing);
  const target = writing.groups.find((group) => group.id === 'target')!;
  assert.equal(groupVisible(target, picks), false, 'no target language until Translate');
  picks = togglePick(writing, picks, 'task', 'translate');
  assert.deepEqual(picks.task, ['translate']);
  assert.equal(groupVisible(target, picks), true);
  assert.deepEqual(togglePick(writing, picks, 'task', 'nope').task, ['translate'], 'unknown choices are ignored');

  const brief = botWorkflowFor({ trigger: 'schedule', templateId: 'morning-brief' });
  let topics = defaultPicks(brief);
  assert.deepEqual(topics.topics, ['tech', 'finance']);
  topics = togglePick(brief, topics, 'topics', 'news');
  assert.deepEqual(topics.topics, ['tech', 'finance', 'news'], 'chips keep the listed order');
  topics = togglePick(brief, topics, 'topics', 'tech');
  topics = togglePick(brief, topics, 'topics', 'finance');
  assert.deepEqual(topics.topics, ['news']);
  assert.deepEqual(togglePick(brief, topics, 'topics', 'news').topics, ['news'], 'the last chip stays on');

  const research = botWorkflowFor({ trigger: 'schedule', templateId: 'deep-research' });
  const compare = research.starters.find((starter) => starter.id === 'compare')!;
  assert.deepEqual(starterPicks(research, compare), { depth: ['compare'], format: ['table'], sources: ['web'] });
});

test('the run request lists the picked options and the text; labels and follow-ups stay bounded', () => {
  const research = botWorkflowFor({ trigger: 'schedule', templateId: 'deep-research' });
  const picks = { depth: ['quick'], format: ['timeline'], sources: ['web'] };
  assert.equal(canRunWorkflow(research, '  '), false, 'Deep Research needs a topic');
  assert.equal(canRunWorkflow(research, '储能'), true);
  assert.equal(
    composeBotRequest(research, picks, '  家用储能电池  '),
    [
      '深度：快速简报（约 2 分钟读完的要点）',
      '输出格式：时间线与引用（按时间顺序，逐条附出处）',
      '资料来源：仅网页（只用公开网页来源）',
      '调研主题：家用储能电池',
    ].join('\n'),
  );
  assert.equal(requestLabel(research, picks, '家用储能电池'), '家用储能电池');
  assert.equal(requestLabel(research, picks, ''), '快速简报 · 时间线与引用 · 仅网页');
  assert.equal(requestLabel(research, picks, 'x'.repeat(100)), `${'x'.repeat(80)}…`);

  const writing = botWorkflowFor({ trigger: 'schedule', templateId: 'writing-studio' });
  const polish = composeBotRequest(writing, defaultPicks(writing), '第一段\n第二段');
  assert.doesNotMatch(polish, /译成/, 'hidden groups stay out of the request');
  assert.match(polish, /文本或要求：\n第一段\n第二段$/);
  assert.match(
    composeBotRequest(writing, togglePick(writing, defaultPicks(writing), 'task', 'translate'), 'hi'),
    /译成：英文/,
  );

  const brief = botWorkflowFor({ trigger: 'schedule', templateId: 'morning-brief' });
  assert.equal(canRunWorkflow(brief, ''), true, 'a brief runs with nothing typed');
  assert.match(composeBotRequest(brief, defaultPicks(brief), ''), /^话题：科技与 AI、财经与汇率\n时间范围：今天$/);

  const custom = botWorkflowFor({ trigger: 'schedule' });
  assert.equal(composeBotRequest(custom, {}, ''), '', 'a custom Bot with nothing typed is a plain run');
  assert.equal(canRunWorkflow(botWorkflowFor({ trigger: 'slack' }), 'x'), false, 'Slack Bots are not started here');

  const followUp = research.followUps[0]!;
  const long = followUpRequest(followUp, 'a'.repeat(FOLLOW_UP_CONTEXT_LIMIT + 50));
  assert.ok(long.startsWith(followUp.instruction));
  assert.ok(long.length < FOLLOW_UP_CONTEXT_LIMIT + followUp.instruction.length + 20);
});

test('report outline, sources and file name come from the Markdown reply', () => {
  const markdown = [
    '# 标题',
    '## **结论**',
    '```md',
    '# not a heading https://code.example.com/x',
    '```',
    '#### 太深不进目录',
    '### 细节',
    '- 见 [官方说明](https://www.example.com/a), 以及 https://news.example.org/b。',
    '- 重复 https://www.example.com/a',
  ].join('\n');
  assert.deepEqual(reportOutline(markdown), [
    { level: 1, text: '标题', index: 0 },
    { level: 2, text: '结论', index: 1 },
    { level: 3, text: '细节', index: 2 },
  ]);
  assert.deepEqual(reportSources(markdown), [
    { url: 'https://www.example.com/a', host: 'example.com', label: '官方说明' },
    { url: 'https://news.example.org/b', host: 'news.example.org', label: 'news.example.org' },
  ]);
  assert.equal(reportFileName('深度调研: A/B', '2026-12-11T09:30:00Z'), '深度调研-A-B-2026-12-11-09-30.md');
});

test('a Bot opens straight into its composer; one click runs in place and shows progress, settings stay behind ⚙', async () => {
  const h = uiHarness(await workspaceBundle, { requestAnimationFrame: (fn: () => void) => fn() });
  const runs: unknown[] = [];
  const opened: string[] = [];
  const apiCalls: string[] = [];
  const response = (extra: Partial<BotView> = {}): BotRunResponse => ({
    bot: bot({
      status: 'working',
      running: true,
      recentRuns: [
        {
          at: stamp,
          workflowId: 'wf-1',
          conversationId: 'conv-1',
          status: 'running',
          request: '储能',
          source: 'routine',
        },
      ],
      ...extra,
    }),
    conversationId: 'conv-1',
    workflowId: 'wf-1',
  });
  let props: Record<string, unknown> = {
    bot: bot(),
    workflows: [],
    settings: { type: 'settings-fixture', props: {} },
    api: async (path: string) => {
      apiCalls.push(path);
      return {
        messages: [{ id: 'm1', role: 'assistant', content: '# 报告\n\n见 https://example.com', workflowId: 'wf-1' }],
        workflows: [{ id: 'wf-1', finalMessageId: 'm1' }],
      };
    },
    onRun: async (input: unknown) => {
      runs.push(input);
      return response();
    },
    onOpenConversation: (id: string) => opened.push(id),
  };
  let tree = h.render('BotWorkspace', props);
  assert.equal(findNode(tree, byClass('bot-ws'))!.props['data-bot-kind'], 'research');
  assert.ok(findNode(tree, byClass('bot-ws-compose')), 'the composer is the first thing shown');
  assert.equal(
    findNode(tree, (node) => node.props?.id === 'bot-ws-drawer'),
    undefined,
    'settings start closed',
  );
  assert.equal(findNode(tree, byClass('bot-ws-run-btn'))!.props.disabled, true, 'no topic, no run');

  // A starter card fills the topic and its pills; typing enables the run button.
  findNode(tree, (node) => node.props?.['data-starter'] === 'compare')!.props.onClick();
  tree = h.render('BotWorkspace', props);
  const pills = findNode(tree, fnNamed('Pills'))!;
  assert.deepEqual(plain(pills.props.picks), { depth: ['compare'], format: ['table'], sources: ['web'] });
  const textarea = findNode(tree, (node) => node.type === 'textarea')!;
  assert.equal(textarea.props.value, '对比这两个选项，并给出推荐：');
  textarea.props.onChange({ target: { value: '储能' } });
  pills.props.onPick('sources', 'web-local');
  tree = h.render('BotWorkspace', props);
  assert.equal(findNode(tree, byClass('bot-ws-run-btn'))!.props.disabled, false);

  // ⚙ opens the settings drawer over the workspace, which stays mounted underneath.
  findNode(tree, byClass('bot-ws-gear'))!.props.onClick();
  tree = h.render('BotWorkspace', props);
  const drawer = findNode(tree, (node) => node.props?.id === 'bot-ws-drawer')!;
  assert.ok(findNode(drawer, (node) => node.type === 'settings-fixture'));
  assert.ok(findNode(tree, byClass('bot-ws-compose')));
  findNode(tree, byClass('bot-ws-scrim'))!.props.onClick();
  tree = h.render('BotWorkspace', props);
  assert.equal(
    findNode(tree, (node) => node.props?.id === 'bot-ws-drawer'),
    undefined,
  );

  // ⌘/Ctrl+Enter runs once with the composed request and the run's own label; the view switches in place.
  findNode(tree, (node) => node.type === 'textarea')!.props.onKeyDown({
    key: 'Enter',
    metaKey: true,
    preventDefault() {},
  });
  await nextTurn();
  assert.deepEqual(plain(runs), [
    {
      request:
        '深度：正反对比（分别列出支持与反对的证据）\n输出格式：对比表格（用表格并列关键维度）\n资料来源：网页 + 本地资料（同时参考这个 Bot 所在项目里的文件）\n调研主题：储能',
      label: '储能',
    },
  ]);
  props = { ...props, bot: response().bot, workflows: [{ id: 'wf-1', status: 'running', phase: 'execute' }] };
  tree = h.render('BotWorkspace', props);
  assert.equal(findNode(tree, byClass('bot-ws-compose')), undefined);
  const progress = findNode(tree, fnNamed('Progress'))!;
  assert.equal(progress.props.status, 'running');
  assert.ok(findNode(tree, byClass('bot-report-skeleton')));
  assert.equal(findNode(tree, byClass('bot-ws-run-row'))!.props['aria-current'], 'true', 'the new run is selected');
  assert.equal(apiCalls.length, 0, 'nothing is read before the run ends');

  // When the task completes, its reply is read once and shown as a report with follow-ups.
  props = {
    ...props,
    bot: response({ status: 'idle', running: false }).bot,
    workflows: [{ id: 'wf-1', status: 'completed', phase: 'summarize' }],
  };
  h.render('BotWorkspace', props);
  await nextTurn();
  tree = h.render('BotWorkspace', props);
  assert.deepEqual(apiCalls, ['/api/conversations/conv-1']);
  const report = findNode(tree, fnNamed('Report'))!;
  assert.equal(report.props.content, '# 报告\n\n见 https://example.com');
  assert.equal(report.props.conversationId, 'conv-1');
  report.props.onOpenConversation('conv-1');
  assert.deepEqual(opened, ['conv-1']);
  report.props.onFollowUp(report.props.followUps[2]);
  await nextTurn();
  const followUp = runs.at(-1) as { request: string; label: string };
  assert.equal(followUp.label, '只要 5 条要点');
  assert.match(followUp.request, /上一次的结果：\n# 报告/);

  // "New run" goes back to the composer with the draft still there.
  tree = h.render('BotWorkspace', props);
  findNode(tree, byClass('bot-ws-new'))!.props.onClick();
  tree = h.render('BotWorkspace', props);
  assert.equal(findNode(tree, (node) => node.type === 'textarea')!.props.value, '储能');

  // Leaving for another Bot and coming back keeps the draft and picks.
  h.remount();
  h.render('BotWorkspace', { ...props, bot: bot({ id: 'bot:other', templateId: 'morning-brief', name: '每日晨报' }) });
  h.remount();
  tree = h.render('BotWorkspace', props);
  assert.equal(findNode(tree, (node) => node.type === 'textarea')!.props.value, '储能');
  assert.deepEqual(plain(findNode(tree, fnNamed('Pills'))!.props.picks.sources), ['web-local']);
});

test('run failures stay in the workspace, and Slack Bots explain themselves instead of offering a run', async () => {
  const h = uiHarness(await workspaceBundle);
  const base = {
    workflows: [],
    settings: null,
    api: async () => ({}),
    onOpenConversation() {},
  };
  let tree = h.render('BotWorkspace', {
    ...base,
    bot: bot({ id: 'bot:brief', templateId: 'morning-brief', name: '每日晨报', enabled: true, status: 'idle' }),
    onRun: async () => {
      throw new Error('上一次运行还没结束，请稍后再试。');
    },
    onToggleSchedule() {},
  });
  assert.equal(findNode(tree, byClass('bot-ws'))!.props['data-bot-kind'], 'brief');
  assert.ok(findNode(tree, byClass('bot-ws-schedule')), 'a scheduled Bot shows its schedule switch in the header');
  findNode(tree, byClass('bot-ws-compose'))!.props.onSubmit({ preventDefault() {} });
  await nextTurn();
  tree = h.render('BotWorkspace', {
    ...base,
    bot: bot({ id: 'bot:brief', templateId: 'morning-brief' }),
    onRun: async () => undefined,
  });
  assert.match(String(findNode(tree, byClass('bot-alert'))!.props.children), /上一次运行还没结束/);
  assert.ok(findNode(tree, byClass('bot-ws-compose')), 'still on the composer');

  h.remount();
  const opened: string[] = [];
  tree = h.render('BotWorkspace', {
    ...base,
    bot: bot({
      id: 'bot:slack',
      templateId: 'team-slack-qa',
      trigger: 'slack',
      name: '群消息答疑',
      slackStatus: 'connected',
    }),
    onRun: async () => undefined,
    onOpenConnections: () => opened.push('connections'),
  });
  assert.equal(findNode(tree, byClass('bot-ws-compose')), undefined);
  assert.equal(findNode(tree, byClass('bot-ws-new')), undefined, 'no "new run" for a Bot started from Slack');
  findNode(tree, byClass('bot-ws-passive'))!.props.children.at(-1).props.onClick();
  assert.deepEqual(opened, ['connections']);
});

test('the on-demand helpers do not show "paused" in the sidebar; scheduled ones still do', async () => {
  const h = uiHarness(await sidebarBundle);
  const tree = h.render('BotsSidebarSection', {
    bots: [bot(), bot({ id: 'bot:brief', templateId: 'morning-brief', name: '每日晨报' })],
    onSelect() {},
    onCreate() {},
  });
  const meta: UiNode[] = [];
  const collect = (node: unknown) => {
    if (Array.isArray(node)) node.forEach(collect);
    else if (node && typeof node === 'object') {
      if (byClass('bot-row-meta')(node as UiNode)) meta.push(node as UiNode);
      collect((node as UiNode).props?.children);
    }
  };
  collect(tree);
  assert.equal(meta.length, 1);
  assert.equal(meta[0]!.props.children, '已暂停');
});
