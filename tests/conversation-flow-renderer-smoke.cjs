// The whole-conversation trace in the real Studio, in a hidden Electron window with synthetic records only.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { launchStudioFixture, openStudioFixture } = require('./helpers/studio-fixture-app.cjs');

const seed = () => {
  const start = Date.UTC(2026, 11, 20, 14, 2);
  const at = (minutes) => new Date(start + minutes * 60_000).toISOString();
  const s = window.fixture.state;
  s.targets = [
    ['codex', 'Codex · 本机'],
    ['claude', 'Claude · 本机'],
    ['grok', 'Grok · 本机'],
    ['cursor', 'Cursor · 本机'],
  ].map(([id, label]) => ({ id, provider: id, label, enabled: true, command: 'fixture', environment: 'native' }));
  s.runtimes = s.targets.map((target) => ({
    id: target.id,
    provider: target.provider,
    label: target.label,
    status: 'ready',
    capabilities: { execute: true },
    quota: { status: 'unknown', source: 'fixture', observedAt: null, windows: [] },
    models: [],
  }));
  const models = { codex: 'gpt-6.1', claude: 'claude-opus-5-6', grok: 'grok-4.7', cursor: 'auto' };
  const task = (id, status, content, runIds, from, to, extra = {}) => ({
    id,
    conversationId: 'chat',
    projectId: 'project',
    userMessageId: `${id}-ask`,
    finalMessageId: `${id}-reply`,
    input: { content, mode: 'auto', permissionMode: 'workspace-write', executionPolicy: 'cli-first' },
    status,
    phase: 'execute',
    plan: [],
    runIds,
    memoryExcerpt: '',
    createdAt: at(from),
    startedAt: at(from),
    updatedAt: at(to),
    endedAt: at(to),
    ...extra,
  });
  const run = (id, workflowId, runtimeId, status, from, to, events = [], extra = {}) => ({
    id,
    workflowId,
    prompt: 'Synthetic prompt',
    projectPath: '/Synthetic/shop',
    kind: 'routine',
    status,
    startedAt: at(from),
    ...(to === undefined ? {} : { endedAt: at(to) }),
    output: '',
    route: { runtimeId, model: models[runtimeId], kind: 'routine', reasons: [], warnings: [] },
    events: events.map((event, index) => ({ seq: index + 1, ...event })),
    eventsDropped: 0,
    auditVersion: 1,
    ...extra,
  });
  const tool = (name, input, minute, result = 'ok', status = 'completed') => {
    const toolCallId = `${name}-${minute}`;
    return [
      { type: 'tool', at: at(minute), data: { tool: name, toolCallId, status: 'started', arguments: input } },
      { type: 'tool', at: at(minute + 0.05), data: { tool: name, toolCallId, status, result } },
    ];
  };
  const usage = (minute, inputTokens, outputTokens) => ({
    type: 'usage',
    at: at(minute),
    data: { inputTokens, outputTokens, estimatedCostUsd: inputTokens / 1e6 },
  });
  const member = (id, role, label, status, content, runIds, from, to, extra = {}) =>
    task(id, status, content, runIds, from, to, {
      delegation: {
        parentId: 'pack',
        role,
        requestId: id,
        planItem: id,
        agent: { label, runtimeId: runIds.length ? undefined : 'codex' },
        ...extra,
      },
    });
  const relay = { fromRunId: 'relay-1', fromRuntimeId: 'codex', reason: 'quota' };
  const tasks = [
    task('routed', 'completed', '结账页为什么在手机上会跳一下？先找原因，不要改。', ['routed-1'], 0, 3, {
      replyRouting: 'auto',
    }),
    task('relay', 'completed', '把它修好，再跑一遍测试。', ['relay-1', 'relay-2'], 6, 16, { replyRouting: 'auto' }),
    task(
      'pack',
      'completed',
      '给修好的结账页写一段更新说明，顺便查一下别的页面有没有同样的问题。',
      ['pack-1'],
      20,
      34,
      {
        replyRouting: 'manual',
        taskList: {
          updatedAt: at(21),
          items: [
            { id: 'look', title: '查别的页面', kind: 'read' },
            { id: 'write', title: '写更新说明', kind: 'write' },
            { id: 'check', title: '核对说明', kind: 'read' },
          ],
        },
      },
    ),
    member('look', 'scout', '调研', 'completed', '找出所有没有写尺寸的图片。', ['look-1'], 21, 27),
    member('write', 'worker', '写作', 'completed', '写一段更新说明，不超过一百字。', ['write-1'], 22, 28),
    member('check', 'reviewer', '审核', 'completed', '核对说明里的每一句话。', ['check-1'], 28, 33),
    task('failed', 'failed', '把更新发到测试环境。', ['failed-1'], 40, 42, { error: undefined }),
    task('stopped', 'cancelled', '算了，先不用发。', [], 44, 44, { startedAt: undefined }),
    task('removed', 'completed', '这条后来删掉了。', ['removed-1'], 46, 47, { deletedAt: at(48) }),
  ];
  const runs = [
    run(
      'routed-1',
      'routed',
      'codex',
      'completed',
      0,
      3,
      [
        ...tool('grep', { pattern: 'checkout-summary' }, 0.3),
        ...tool('read_file', { path: '/Synthetic/shop/src/checkout/Summary.tsx' }, 0.8),
        ...tool('read_file', { path: '/Synthetic/shop/src/checkout/summary.css' }, 1.2),
        usage(3, 18_200, 940),
      ],
      {
        route: {
          runtimeId: 'codex',
          model: models.codex,
          kind: 'routine',
          reasons: ['Codex 剩余额度最多'],
          warnings: [],
        },
      },
    ),
    run(
      'relay-1',
      'relay',
      'codex',
      'failed',
      6,
      10,
      [
        ...tool('read_file', { path: '/Synthetic/shop/src/checkout/Summary.tsx' }, 6.3),
        ...tool('edit_file', { path: '/Synthetic/shop/src/checkout/summary.css' }, 7),
        usage(10, 31_000, 2100),
      ],
      { error: '额度已用完' },
    ),
    run(
      'relay-2',
      'relay',
      'claude',
      'completed',
      10,
      16,
      [
        ...tool('edit_file', { path: '/Synthetic/shop/src/checkout/Summary.tsx' }, 11),
        ...tool('bash', { command: 'npm test -- checkout' }, 12, '1 test failed: summary keeps its height', 'failed'),
        ...tool('edit_file', { path: '/Synthetic/shop/src/checkout/summary.css' }, 13),
        {
          type: 'approval',
          at: at(13.8),
          data: { approvalId: 'ask', tool: 'Bash', status: 'requested' },
        },
        { type: 'approval', at: at(13.9), data: { approvalId: 'ask', tool: 'Bash', status: 'approved' } },
        ...tool('bash', { command: 'npm test -- checkout' }, 14, '12 tests passed'),
        usage(16, 42_000, 3300),
      ],
      { relay },
    ),
    run('pack-1', 'pack', 'claude', 'completed', 20, 34, [
      ...tool('delegate_many', { task: 'Three parts' }, 20.8),
      usage(34, 12_000, 1500),
    ]),
    run('look-1', 'look', 'grok', 'completed', 21, 27, [
      ...tool('grep', { pattern: '<img' }, 22),
      ...tool('read_file', { path: '/Synthetic/shop/src/home/Hero.tsx' }, 23),
    ]),
    run('write-1', 'write', 'codex', 'completed', 22, 28, [
      ...tool('write_file', { path: '/Synthetic/shop/CHANGELOG.md' }, 25),
    ]),
    run('check-1', 'check', 'cursor', 'completed', 28, 33, [
      ...tool('read_file', { path: '/Synthetic/shop/CHANGELOG.md' }, 29),
    ]),
    run(
      'failed-1',
      'failed',
      'grok',
      'failed',
      40,
      42,
      [
        ...tool('read_file', { path: '/Synthetic/shop/deploy.yml' }, 40.4),
        ...tool('bash', { command: 'npm run deploy:test' }, 41, 'Connection refused by test.invalid', 'failed'),
      ],
      { error: '部署命令没有成功' },
    ),
    run('removed-1', 'removed', 'codex', 'completed', 46, 47, [], { eventsDropped: 4 }),
  ];
  const replies = {
    routed:
      '订单摘要里的图片没有写尺寸。图片加载完以后，下面的内容会被推下去，所以看起来跳了一下。\n\n还没有改任何文件。',
    relay: '修好了。图片现在先占好位置，再加载内容。12 个结账测试全部通过。',
    pack: '更新说明写好了，在 CHANGELOG.md 里。\n\n首页的大图也有同样的问题，另外两个页面没有。',
  };
  s.workflows = tasks.map((item) => ({ ...item }));
  // Broadcast copies carry no events; the full record is read when its turn comes into view.
  s.runs = runs
    .filter((item) => item.workflowId !== 'removed')
    .map((item) => ({ ...item, summary: true, events: [], prompt: '' }));
  s.conversations = s.conversations.map((item) => ({ ...item, title: '修好结账页' }));
  s.conversationMessages = [
    ...tasks.map((item) => ({
      id: item.userMessageId,
      conversationId: 'chat',
      workflowId: item.id,
      role: 'user',
      content: item.input.content,
      createdAt: item.createdAt,
    })),
    ...Object.entries(replies).map(([id, content]) => ({
      id: `${id}-reply`,
      conversationId: 'chat',
      workflowId: id,
      role: 'assistant',
      content,
      createdAt: tasks.find((item) => item.id === id).endedAt,
    })),
  ].filter((item) => !['look-ask', 'write-ask', 'check-ask'].includes(item.id));
  window.flow = { requested: [], active: 0, most: 0, failOnce: new Set(['relay']) };
  const before = window.fetch;
  window.fetch = async (url, init) => {
    const json = (value, status = 200) =>
      new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
    const record = /^\/api\/workflows\/([^/]+)\/execution-record$/.exec(url)?.[1];
    const single = /^\/api\/runs\/([^/]+)$/.exec(url)?.[1];
    if (!record && !single) return before(url, init);
    window.flow.requested.push(record ?? single);
    window.flow.most = Math.max(window.flow.most, ++window.flow.active);
    await new Promise((done) => setTimeout(done, 60));
    window.flow.active--;
    if (single) return json(runs.find((item) => item.id === single));
    if (window.flow.failOnce.delete(record)) return json({ error: '模拟的读取失败' }, 500);
    const family = tasks.filter((item) => item.delegation?.parentId === record);
    return json({
      workflow: tasks.find((item) => item.id === record),
      runs: runs.filter((item) => item.workflowId === record),
      relatedRuns: runs.filter((item) => family.some((child) => child.id === item.workflowId)),
      relatedWorkflows: family,
    });
  };
  window.broadcast();
};

if (!process.versions.electron) launchStudioFixture({ script: __filename, name: 'conversation-flow' });
else
  openStudioFixture().then(async ({ app, win, evaluate, frame, rendererErrors }) => {
    try {
      const out = path.join(__dirname, '../artifacts/chat-ui/conversation-flow');
      await fs.mkdir(out, { recursive: true });
      const wait = (ms) => new Promise((done) => setTimeout(done, ms));
      const until = async (source, what) => {
        for (let tries = 0; tries < 100; tries++) {
          if (await evaluate(source)) return;
          await wait(50);
        }
        assert.fail(`Never happened: ${what}`);
      };
      const shot = async (name) => {
        await frame();
        win.webContents.invalidate();
        await wait(300);
        await fs.writeFile(path.join(out, `${name}.png`), (await win.webContents.capturePage()).toPNG());
      };
      const theme = (value) =>
        evaluate(
          `localStorage.setItem('agent-studio-theme','${value}');window.dispatchEvent(new StorageEvent('storage',{key:'agent-studio-theme'}))`,
        );
      const pane = `document.querySelector('.conversation-trace-whole-pane')`;
      const turn = (id) => `document.querySelector('.conversation-flow [data-turn-id="${id}"]')`;
      const scrollTo = (id) => evaluate(`${turn(id)}.scrollIntoView({ block: 'start' })`);

      win.setContentSize(1280, 860);
      await evaluate(`(${seed})()`);
      await until(`!!document.querySelector('.toolbar-trace')`, 'the trace button is in the header');
      assert.equal(await evaluate(`document.querySelector('.toolbar-trace').innerText.trim()`), '轨迹');
      await theme('light');
      await shot('button-light-1280');
      await evaluate(
        `document.querySelector('.toolbar-trace').focus();document.querySelector('.toolbar-trace').click()`,
      );
      await until(`!!${turn('routed')}?.querySelector('.flow-count')`, 'the first turn shows its counted steps');
      assert.equal(
        await evaluate(`document.querySelector('[role="option"][aria-selected="true"]').innerText`),
        '整条对话',
      );
      assert.deepEqual(
        await evaluate(
          `[...document.querySelectorAll('.conversation-flow > .flow-turn')].map((el) => el.dataset.turnId)`,
        ),
        // The first is a message without any task: an old reply from an agent outside PugPort.
        ['grok-reply', 'routed', 'relay', 'pack', 'failed', 'stopped', 'removed'],
        'every turn is there, oldest first, also the removed one and the one that never started',
      );
      assert.equal(
        await evaluate(`${turn('routed')}.querySelectorAll('.flow-step').length`),
        0,
        'finished steps are folded',
      );
      await shot('flow-light-1280');

      // One failed read touches its own turn only, and a retry repairs it.
      await scrollTo('relay');
      await until(`!!${turn('relay')}.querySelector('.flow-load-failed')`, 'the failed read says so in its turn');
      assert.equal(await evaluate(`document.querySelectorAll('.flow-load-failed').length`), 1);
      await evaluate(`${turn('relay')}.querySelector('.flow-load-failed button').click()`);
      await until(
        `!!${turn('relay')}.querySelector('.flow-step[data-status="failed"]')`,
        'the retry brought the steps',
      );
      const relayText = await evaluate(`${turn('relay')}.innerText`);
      assert.match(relayText, /Codex 的额度用完了，Claude 接着做/);
      assert.match(relayText, /想用 Bash/);
      assert.match(relayText, /改了 2 个文件/);
      await evaluate(`${turn('relay')}.querySelectorAll('.flow-steps-toggle')[1].click()`);
      await frame();
      assert.equal(await evaluate(`${turn('relay')}.querySelectorAll('.flow-step').length`), 5);
      await scrollTo('relay');
      await shot('relay-light-1280');

      await scrollTo('pack');
      await until(`${turn('pack')}.querySelectorAll('.flow-member').length === 3`, 'three members');
      await evaluate(`${turn('look')}.querySelector('.flow-member-head').click()`);
      await until(`!!${turn('look')}.querySelector('.flow-steps-toggle')`, 'the member opens with its own steps');
      await scrollTo('pack');
      await shot('pack-light-1280');
      await scrollTo('failed');
      await until(`${turn('failed')}.querySelectorAll('.flow-step').length === 2`, 'a failed turn is open');
      await until(`${turn('removed')}.innerText.includes('这份记录不完整')`, 'an old record with gaps says so');
      await shot('failed-light-1280');
      const loads = await evaluate('window.flow');
      assert.ok(loads.most <= 3, `at most three reads at a time, saw ${loads.most}`);
      assert.deepEqual(
        [...loads.requested].sort(),
        ['failed', 'pack', 'relay', 'relay', 'removed-1', 'routed'],
        'each turn is read once, members come with theirs, and only the failed read is repeated',
      );

      await theme('dark');
      await scrollTo('relay');
      await shot('relay-dark-1280');
      await scrollTo('pack');
      await shot('pack-dark-1280');
      win.setContentSize(760, 860);
      await wait(300);
      for (const value of ['light', 'dark']) {
        await theme(value);
        await scrollTo('pack');
        await shot(`pack-${value}-760`);
      }
      const overflow = await evaluate(
        `[document.documentElement.scrollWidth - innerWidth, ${pane}.scrollWidth - ${pane}.clientWidth]`,
      );
      assert.ok(
        overflow.every((value) => value <= 0),
        `no sideways scrolling at 760 px: ${overflow}`,
      );

      // A step leads to its place in the detailed record; the whole conversation is one click back.
      win.setContentSize(1280, 860);
      await theme('light');
      await scrollTo('failed');
      await evaluate(`${turn('failed')}.querySelector('.flow-step[data-status="failed"]').click()`);
      await until(
        `!!document.querySelector('.trajectory-panel [data-trajectory-row-key]')`,
        'the step opened its record',
      );
      assert.equal(await evaluate(`document.querySelector('[role="tab"][aria-selected="true"]').innerText`), '过程');
      await shot('step-detail-light-1280');
      await evaluate(`document.querySelector('.conversation-trace-whole').click()`);
      await frame();
      assert.equal(await evaluate(`${pane}.hidden`), false);
      assert.ok((await evaluate(`${pane}.scrollTop`)) > 0, 'the flow is where it was left');

      await evaluate(
        `document.querySelector('.conversation-trace').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`,
      );
      await until(`!document.querySelector('.conversation-trace')`, 'Escape closes the trace');
      assert.ok(await evaluate(`document.activeElement.classList.contains('toolbar-trace')`), 'focus returns');
      assert.deepEqual(rendererErrors, []);
      console.log('Conversation flow renderer smoke passed.');
      app.exit(0);
    } catch (error) {
      console.error(error);
      app.exit(1);
    }
  });
