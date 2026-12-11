import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
import { electronArgs } from './helpers/electron-app.cjs';
import { findNode, nextTurn, uiBundle, uiHarness } from './helpers/ui-harness.ts';

test('Bot avatar picker: clicks save at once, arrow picks flush when leaving, locked disables it, columns drive arrows', async () => {
  const h = uiHarness(await uiBundle('src/ui/bots/BotDetailView.tsx'));
  const patches: unknown[] = [];
  const bot = {
    id: 'bot:synthetic',
    name: 'Synthetic',
    avatar: 'scout',
    enabled: false,
    presetId: 'investigation',
    trigger: 'slack',
    permissionMode: 'read-only',
    delivery: { kind: 'slack', channel: '' },
    status: 'paused',
    recentRuns: [],
    createdAt: '2026-12-09T00:00:00Z',
    updatedAt: '2026-12-09T00:00:00Z',
  };
  const props = (extra: Record<string, unknown> = {}) => ({
    bot,
    onPatch: async (patch: unknown) => void patches.push(JSON.parse(JSON.stringify(patch))),
    onDelete: () => {},
    ...extra,
  });
  const avatarButton = (tree: unknown) =>
    findNode(tree, (node) => node.props?.['aria-controls'] === 'bot-avatar-panel');
  const avatarPicker = (extra: Record<string, unknown> = {}) => {
    const panel = findNode(h.render('BotDetailView', props(extra)), (node) => node.props?.id === 'bot-avatar-panel')!;
    return findNode(panel.props.children, (node) => typeof node.props?.onChange === 'function')!;
  };
  avatarButton(h.render('BotDetailView', props()))!.props.onClick();
  avatarPicker().props.onChange('designer', 'pointer');
  await nextTurn();
  assert.deepEqual(patches, [{ avatar: 'designer' }], 'a click saves without waiting for the arrow-key debounce');
  // While the Bot is busy the open picker is disabled too.
  assert.equal(avatarPicker({ busy: true }).props.disabled, true);
  assert.equal(avatarPicker().props.disabled, false);
  // An arrow-key pick waits for the keys to settle, but leaving the Bot saves it right away.
  avatarPicker().props.onChange('helper', 'keyboard');
  await nextTurn();
  assert.equal(patches.length, 1);
  h.unmount();
  await nextTurn();
  assert.deepEqual(patches.at(-1), { avatar: 'helper' });

  // Up/Down move by the picker's column count, not a fixed number.
  const avatars = uiHarness(await uiBundle('src/ui/bots/BotAvatar.tsx'));
  const picked: unknown[] = [];
  const grid = avatars.render('BotAvatarPicker', {
    value: 'lead',
    columns: 3,
    onChange: (avatar: unknown, source: unknown) => void picked.push(JSON.parse(JSON.stringify([avatar, source]))),
  });
  assert.equal(grid.props.style['--bot-avatar-columns'], 3);
  const first = findNode(grid, (node) => node.props?.['data-avatar'] === 'lead')!;
  first.props.onKeyDown({ key: 'ArrowDown', preventDefault() {}, currentTarget: { parentElement: null } });
  assert.deepEqual(picked, [['builder', 'keyboard']], 'three columns: lead → builder (4th Pug)');
});

test('offline Electron renders Bots sidebar, 1-click template dialog, detail view, and Light/Dark layouts', async (t) => {
  const root = process.cwd();
  const fixture = await mkdtemp(join(tmpdir(), 'pugport-bots-renderer-'));
  const screenshotDir = process.env.BOTS_SCREENSHOT_DIR ? resolve(process.env.BOTS_SCREENSHOT_DIR) : '';
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
  t.after(async () => {
    await rm(fixture, { recursive: true, force: true, maxRetries: 5 });
  });

  await build({
    entryPoints: ['src/ui/studio.css'],
    bundle: true,
    outfile: join(fixture, 'studio.css'),
  });
  await build({
    entryPoints: ['src/ui/bots/bots.css'],
    bundle: true,
    outfile: join(fixture, 'bots.css'),
  });
  await writeFile(
    join(fixture, 'index.html'),
    `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="studio.css"><link rel="stylesheet" href="bots.css"><style>
      body { margin: 0; background: var(--bg-app); color: var(--text); }
      .harness { display: grid; grid-template-columns: 260px minmax(0, 1fr); min-height: 100vh; }
      .harness-sidebar { background: var(--sidebar); padding: 16px 12px; display: flex; flex-direction: column; gap: 16px; }
      .harness-main { background: var(--surface-1); min-width: 0; overflow: auto; }
      @media (max-width: 600px) { .harness { grid-template-columns: 1fr; } }
    </style><div id="root"></div><script src="fixture.js"></script>`,
  );

  await build({
    stdin: {
      contents: `import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BotsSidebarSection } from './src/ui/bots/BotsSidebarSection';
import { BotCreateDialog } from './src/ui/bots/BotCreateDialog';
import { BotDetailView } from './src/ui/bots/BotDetailView';
import { builtinBotTemplates } from './src/shared/bots';

window.events = [];

const initialBots = [
  {
    id: 'bot-organizer',
    name: '文件整理管家',
    avatar: 'folder-kanban',
    enabled: true,
    presetId: 'standard',
    projectId: 'proj-downloads',
    projectPath: '/synthetic/Downloads',
    delivery: { kind: 'conversation' },
    trigger: 'schedule',
    templateId: 'file-organizer',
    permissionMode: 'workspace-write',
    requireConfirmation: true,
    routineId: 'r-org',
    schedule: { type: 'weekly', weekday: 0, time: '10:00' },
    prompt: '按类型整理下载目录；清理只移入废纸篓或回收站。',
    nextRunAt: '2026-12-13T10:00:00Z',
    status: 'needs-you',
    statusReason: '等待批准',
    running: false,
    recentRuns: [
      {
        at: '2026-12-09T09:15:00Z',
        workflowId: 'wf-1',
        conversationId: 'conv-1',
        status: 'waiting-approval',
        reason: '等待批准移动 4 个文件',
        executor: 'claude-main',
        model: 'claude-opus-5-5',
        source: 'routine',
      },
      {
        at: '2026-12-02T10:00:00Z',
        workflowId: 'wf-0',
        conversationId: 'conv-0',
        status: 'completed',
        executor: 'claude-main',
        model: 'claude-opus-5-5',
        source: 'routine',
      },
    ],
    createdAt: '2026-11-20T08:00:00Z',
    updatedAt: '2026-12-09T09:15:00Z',
  },
  {
    id: 'bot-brief',
    name: '每日晨报',
    avatar: 'sunrise',
    enabled: true,
    presetId: 'investigation',
    delivery: { kind: 'conversation' },
    trigger: 'schedule',
    templateId: 'morning-brief',
    permissionMode: 'read-only',
    requireConfirmation: false,
    routineId: 'r-brief',
    schedule: { type: 'weekdays', time: '08:00' },
    prompt: '整理今日重点与昨日对话摘要。',
    nextRunAt: '2026-12-10T08:00:00Z',
    status: 'working',
    running: true,
    recentRuns: [
      {
        at: '2026-12-09T08:00:00Z',
        workflowId: 'wf-2',
        conversationId: 'conv-2',
        status: 'running',
        executor: 'codex-main',
        model: 'gpt-6',
        source: 'routine',
      },
    ],
    createdAt: '2026-11-25T08:00:00Z',
    updatedAt: '2026-12-09T08:00:00Z',
  },
  {
    id: 'bot-slack',
    name: '群消息答疑',
    avatar: 'messages-square',
    enabled: true,
    presetId: 'investigation',
    delivery: { kind: 'slack', channel: 'CTEAM' },
    trigger: 'slack',
    templateId: 'team-slack-qa',
    slackChannel: 'CTEAM',
    slackStatus: 'connected',
    permissionMode: 'read-only',
    status: 'idle',
    running: false,
    recentRuns: [],
    createdAt: '2026-11-28T08:00:00Z',
    updatedAt: '2026-12-08T12:00:00Z',
  },
  {
    id: 'bot-watch',
    name: '关注追踪',
    avatar: 'radar',
    enabled: false,
    presetId: 'investigation',
    delivery: { kind: 'conversation' },
    trigger: 'schedule',
    templateId: 'watch-and-track',
    permissionMode: 'read-only',
    routineId: 'r-watch',
    schedule: { type: 'interval', hours: 6 },
    prompt: '检查主题变化。',
    status: 'paused',
    running: false,
    recentRuns: [],
    createdAt: '2026-11-29T08:00:00Z',
    updatedAt: '2026-12-08T12:00:00Z',
  },
];

const projects = [{ id: 'proj-downloads', name: 'Downloads', path: '/synthetic/Downloads' }];
const runtimes = [
  { id: 'claude-main', label: 'Claude · 本机' },
  { id: 'codex-main', label: 'Codex · 本机' },
];

function Harness() {
  const [bots, setBots] = useState(initialBots);
  const [selectedId, setSelectedId] = useState(initialBots[0].id);
  const [createOpen, setCreateOpen] = useState(false);
  const selected = bots.find((bot) => bot.id === selectedId) ?? bots[0];

  const handleToggle = (id, enabled) => {
    window.events.push({ kind: 'toggle', id, enabled });
    setBots((prev) =>
      prev.map((bot) => (bot.id === id ? { ...bot, enabled, status: enabled ? 'idle' : 'paused' } : bot)),
    );
  };

  const handleCreate = (input) => {
    window.events.push({ kind: 'create', input });
    const template = builtinBotTemplates.find((item) => item.id === input.templateId);
    const created = {
      id: 'bot-created-' + (bots.length + 1),
      name: input.name || template?.name || 'Custom Bot',
      avatar: input.avatar || template?.avatar || 'helper',
      enabled: false,
      presetId: input.presetId || template?.presetId || 'investigation',
      delivery: input.delivery || template?.defaultDelivery || { kind: 'conversation' },
      trigger: input.trigger || template?.trigger || 'schedule',
      templateId: input.templateId,
      permissionMode: input.permissionMode || template?.permissionMode || 'read-only',
      schedule: input.schedule || template?.defaultSchedule,
      prompt: input.prompt || template?.defaultPrompt,
      slackChannel: input.slackChannel,
      slackStatus: (input.trigger || template?.trigger) === 'slack' ? 'connected' : undefined,
      status: 'paused',
      running: false,
      recentRuns: [],
      createdAt: '2026-12-09T12:00:00Z',
      updatedAt: '2026-12-09T12:00:00Z',
    };
    setBots((prev) => [...prev, created]);
    setSelectedId(created.id);
    setCreateOpen(false);
  };

  const handlePatch = (patch) => {
    window.events.push({ kind: 'patch', id: selected.id, patch });
    setBots((prev) =>
      prev.map((bot) =>
        bot.id === selected.id
          ? {
              ...bot,
              ...patch,
              status:
                patch.enabled === false
                  ? 'paused'
                  : patch.enabled === true && bot.status === 'paused'
                    ? 'idle'
                    : bot.status,
            }
          : bot,
      ),
    );
  };

  return (
    <div className="harness">
      <aside className="harness-sidebar">
        <BotsSidebarSection
          bots={bots}
          selectedBotId={selected?.id}
          onSelect={(id) => {
            window.events.push({ kind: 'select', id });
            setSelectedId(id);
          }}
          onCreate={() => setCreateOpen(true)}
          onToggleEnabled={handleToggle}
        />
      </aside>
      <main className="harness-main">
        {selected && (
          <BotDetailView
            bot={selected}
            projects={projects}
            runtimes={runtimes}
            onPatch={handlePatch}
            onRunNow={() => {
              window.events.push({ kind: 'run', id: selected.id });
              setBots((prev) =>
                prev.map((bot) => (bot.id === selected.id ? { ...bot, status: 'working', running: true } : bot)),
              );
            }}
            onStop={() => {
              window.events.push({ kind: 'stop', id: selected.id });
              setBots((prev) =>
                prev.map((bot) => (bot.id === selected.id ? { ...bot, status: 'idle', running: false } : bot)),
              );
            }}
            onDelete={() => {
              window.events.push({ kind: 'delete', id: selected.id });
              setBots((prev) => prev.filter((bot) => bot.id !== selected.id));
            }}
            onOpenConversation={(conversationId) => window.events.push({ kind: 'open-conv', conversationId })}
          />
        )}
      </main>
      <BotCreateDialog
        open={createOpen}
        projects={projects}
        slackConnected={true}
        onCreate={handleCreate}
        onClose={() => setCreateOpen(false)}
      />
    </div>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);`,
      resolveDir: root,
      loader: 'tsx',
    },
    bundle: true,
    outfile: join(fixture, 'fixture.js'),
    platform: 'browser',
    format: 'iife',
  });

  const runner = join(fixture, 'runner.cjs');
  await writeFile(
    runner,
    `const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
app.setPath('userData', path.join(__dirname, 'profile'));
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  let win;
  const screenshotDir = ${JSON.stringify(screenshotDir)};
  try {
    win = new BrowserWindow({
      show: false,
      width: 1120,
      height: 820,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        offscreen: true,
        backgroundThrottling: false,
      },
    });
    win.webContents.session.webRequest.onBeforeRequest((details, cb) =>
      cb({ cancel: !details.url.startsWith('file://') }),
    );
    await win.loadFile(path.join(__dirname, 'index.html'));
    const evaluate = (code) => win.webContents.executeJavaScript(code);
    const frame = () => evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
    const settle = () => new Promise((r) => setTimeout(r, 260)).then(() => frame());
    const capture = async (name) => {
      if (!screenshotDir) return;
      await settle();
      try {
        const img = await win.webContents.capturePage();
        await fs.writeFile(path.join(screenshotDir, name), img.toPNG());
      } catch (error) {
        if (!String(error).includes('UnknownVizError')) throw error;
        await frame();
        const img = await win.webContents.capturePage();
        await fs.writeFile(path.join(screenshotDir, name), img.toPNG());
      }
    };

    for (let i = 0; i < 30; i++) {
      await frame();
      if (await evaluate('document.querySelectorAll(".bot-row").length === 4')) break;
    }

    // 1. Sidebar renders all 4 derived states calmly with Needs-you badge count.
    assert.equal(await evaluate('document.querySelectorAll(".bot-row").length'), 4);
    assert.equal(await evaluate('document.querySelector(".bots-count").textContent'), '1');
    assert.equal(await evaluate('!!document.querySelector(".bot-dot-needs-you")'), true);
    assert.equal(await evaluate('!!document.querySelector(".bot-dot-working")'), true);
    assert.equal(await evaluate('!!document.querySelector(".bot-dot-idle")'), true);
    assert.equal(await evaluate('!!document.querySelector(".bot-dot-paused")'), true);
    assert.equal(await evaluate('document.querySelector(".bot-detail .bot-name-input").value'), '文件整理管家');

    // Capture Light mode sidebar + detail view.
    await capture('bots-detail-light.png');

    // Capture Dark mode sidebar + detail view.
    await evaluate('document.documentElement.dataset.theme = "dark"');
    await frame();
    await capture('bots-detail-dark.png');

    // Reset to Light and test opening conversation link from recent runs.
    await evaluate('delete document.documentElement.dataset.theme');
    await frame();
    await evaluate('document.querySelector(".bot-run-open").click()');
    await frame();
    assert.deepEqual(
      await evaluate('window.events.filter((e) => e.kind === "open-conv").map((e) => e.conversationId)'),
      ['conv-1'],
    );

    // 2. Test sidebar quick toggle on idle row (does not change selection).
    await evaluate('document.querySelector(".bot-row-idle .bot-switch").click()');
    await frame();
    assert.equal(
      await evaluate('window.events.some((e) => e.kind === "toggle" && e.id === "bot-slack" && e.enabled === false)'),
      true,
    );

    // 3. Test BotCreateDialog: 13 template cards (11 active everyday + 2 dimmed connector stubs), each a pixel Pug.
    await evaluate('document.querySelector(".bots-add").click()');
    await frame();
    assert.equal(await evaluate('document.querySelector("dialog.bot-dialog").open'), true);
    assert.equal(await evaluate('document.querySelectorAll(".bot-template-card").length'), 13);
    assert.equal(await evaluate('document.querySelectorAll(".bot-template-card.is-stub[aria-disabled=true]").length'), 2);
    assert.equal(
      await evaluate('document.querySelectorAll(".bot-template-card .bot-avatar svg[data-testid^=pug-sprite-]").length'),
      13,
    );
    assert.equal(await evaluate('document.querySelectorAll(".bot-dialog svg.lucide-bot, .bot-template-card svg.lucide").length'), 0);
    for (const name of ['深度调研', '写作助手', '英语陪练', '学习打卡教练', '每周复盘总结', '订阅与比价管家', '出行与活动提醒']) {
      assert.equal(
        await evaluate('[...document.querySelectorAll(".bot-template-card:not(.is-stub)")].some((b) => b.textContent.includes(' + JSON.stringify(name) + '))'),
        true,
        name,
      );
    }

    // Capture Light + Dark Create Dialog screenshots.
    await capture('bots-create-light.png');
    await evaluate('document.documentElement.dataset.theme = "dark"');
    await frame();
    await capture('bots-create-dark.png');
    await evaluate('delete document.documentElement.dataset.theme');
    await frame();

    // Clicking a stub does nothing.
    await evaluate('document.querySelector(".bot-template-card.is-stub").click()');
    await frame();
    assert.equal(await evaluate('window.events.filter((e) => e.kind === "create").length'), 0);

    // Clicking File Organizer reveals inline folder panel (does not create until submitted).
    await evaluate('[...document.querySelectorAll(".bot-template-card")].find((b) => b.textContent.includes("文件整理管家")).click()');
    await frame();
    assert.equal(await evaluate('!!document.querySelector(".bot-template-panel")'), true);
    assert.equal(await evaluate('window.events.filter((e) => e.kind === "create").length'), 0);

    // Clicking 1-click template Morning Brief immediately creates and selects it.
    await evaluate('[...document.querySelectorAll(".bot-template-card")].find((b) => b.textContent.includes("每日晨报")).click()');
    await frame();
    assert.equal(await evaluate('document.querySelector("dialog.bot-dialog").open'), false);
    assert.equal(await evaluate('window.events.filter((e) => e.kind === "create").length'), 1);
    assert.equal(await evaluate('window.events.find((e) => e.kind === "create").input.templateId'), 'morning-brief');
    assert.equal(await evaluate('document.querySelectorAll(".bot-row").length'), 5);

    // Detail header shows the template's pixel Pug and opens a 10-Pug picker that patches the avatar.
    assert.equal(await evaluate('document.querySelector(".bot-detail .bot-avatar-button .bot-avatar").dataset.pugArchetype'), 'scout');
    await evaluate('document.querySelector(".bot-detail .bot-avatar-button").click()');
    await frame();
    assert.equal(await evaluate('document.querySelectorAll(".bot-avatar-picker [role=radio]").length'), 10);
    assert.equal(await evaluate('document.querySelector(".bot-avatar-picker [aria-checked=true]").dataset.avatar'), 'scout');
    // A click saves at once (no debounce), so leaving right after still keeps the choice.
    await evaluate('document.querySelector(".bot-avatar-picker [data-avatar=designer]").click()');
    await frame();
    assert.equal(
      await evaluate('window.events.some((e) => e.kind === "patch" && e.patch.avatar === "designer")'),
      true,
    );

    // 4. Test Run Now -> Stop in BotDetailView.
    await evaluate('[...document.querySelectorAll(".bot-detail button")].find((b) => b.textContent.includes("立即运行")).click()');
    await frame();
    assert.equal(await evaluate('window.events.some((e) => e.kind === "run")'), true);
    await evaluate('[...document.querySelectorAll(".bot-detail button")].find((b) => b.textContent.includes("停止运行")).click()');
    await frame();
    assert.equal(await evaluate('window.events.some((e) => e.kind === "stop")'), true);

    // 5. Verify Escape on name edit cancels without dispatching patch, no <input> has translate="no", and interval max is 8760.
    await evaluate('(() => { const input = document.querySelector(".bot-detail .bot-name-input"); const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; setter.call(input, "临时草稿名"); input.dispatchEvent(new Event("input", { bubbles: true })); input.focus(); input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); })()');
    await frame();
    assert.equal(await evaluate('window.events.some((e) => e.kind === "patch" && e.patch.name === "临时草稿名")'), false);
    assert.equal(await evaluate('[...document.querySelectorAll("input")].some((el) => el.getAttribute("translate") === "no")'), false);

    // Check interval max === 8760 on Watch & Track Bot.
    await evaluate('[...document.querySelectorAll(".bot-row-main")].find((b) => b.textContent.includes("关注追踪")).click()');
    await frame();
    assert.equal(await evaluate('document.querySelector("input[type=number]").getAttribute("max")'), '8760');
    // A legacy stored Lucide avatar id ('radar') still renders as its mapped pixel Pug.
    assert.equal(await evaluate('document.querySelector(".bot-detail .bot-avatar").dataset.pugArchetype'), 'researcher');

    // 6. Test narrow viewport has zero horizontal overflow.
    win.setSize(420, 820);
    await frame();
    assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    win?.destroy();
    app.exit(process.exitCode || 0);
  }
});`,
  );

  const require = createRequire(import.meta.url);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron') as string, electronArgs(runner), {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += String(chunk)));
  const code = await new Promise<number | null>((resolveCode, reject) => {
    child.on('error', reject);
    child.on('close', resolveCode);
  });
  assert.equal(code, 0, stderr);
});
