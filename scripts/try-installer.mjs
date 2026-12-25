// Tries the installed app the way a person would: update over the last Windows release, open every screen, and let a
// scripted loopback model fix a small project. It uses no account and no real model. Meant for a disposable machine.
//   node scripts/try-installer.mjs <new installer> <old installer, or - for a first install> <output folder>
// With EXE=<program> it skips installing and only drives that program on throwaway data.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const [newer, older, outArg = 'try-output'] = process.argv.slice(2);
const windows = process.platform === 'win32';
const out = resolve(outArg);
mkdirSync(out, { recursive: true });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const until = async (check, label, ms = 60_000) => {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await pause(200);
  }
  throw new Error(`Timed out: ${label}${last ? ` (${last.message})` : ''}`);
};
const results = [];
const note = (name, detail = '') => (results.push({ name, ok: true, detail }), console.log(`ok    ${name} ${detail}`));
const problem = (name, detail = '') => (
  results.push({ name, ok: false, detail }),
  console.log(`WRONG ${name} ${detail}`)
);
const step = async (name, run) => {
  try {
    note(name, (await run()) ?? '');
  } catch (error) {
    problem(name, String(error.message ?? error).slice(0, 1500));
  }
};

// The scripted model: each step names a tool by pattern, or is the final text.
let script = [];
const seen = [];
const model = createServer(async (request, response) => {
  let text = '';
  for await (const chunk of request) text += chunk;
  if (!request.url.endsWith('/chat/completions')) {
    response.writeHead(200, { 'content-type': 'application/json' });
    return response.end('{"data":[]}');
  }
  const body = JSON.parse(text);
  seen.push(body);
  const next = body.tools?.length ? script.shift() : undefined;
  let delta = { role: 'assistant', content: typeof next === 'string' ? next : 'Done.' };
  let finish = 'stop';
  if (next && typeof next !== 'string') {
    const tool = body.tools.find((item) => next.tool.test(item.function.name));
    if (!tool) problem('tool offered', `${next.tool} not in ${body.tools.map((t) => t.function.name).join(', ')}`);
    delta = {
      role: 'assistant',
      tool_calls: [
        {
          index: 0,
          id: `call-${seen.length}`,
          type: 'function',
          function: { name: tool?.function.name ?? 'missing', arguments: JSON.stringify(next.args) },
        },
      ],
    };
    finish = 'tool_calls';
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (value) =>
    response.write(
      `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: body.model, ...value })}\n\n`,
    );
  send({ choices: [{ index: 0, delta }] });
  send({
    choices: [{ index: 0, delta: {}, finish_reason: finish }],
    usage: { prompt_tokens: 900, completion_tokens: 40, total_tokens: 940 },
  });
  response.end('data: [DONE]\n\n');
});
await new Promise((done) => model.listen(0, '127.0.0.1', done));
const baseUrl = `http://127.0.0.1:${model.address().port}/v1`;

const uninstallKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*';
const powershell = (command) =>
  execFileSync('powershell.exe', ['-NoProfile', '-Command', command], { encoding: 'utf8' }).trim();
const installed = () => {
  const text = powershell(
    `Get-ItemProperty '${uninstallKey}' | Where-Object DisplayName -like 'PugPort*' | Select-Object DisplayName,DisplayVersion,UninstallString | ConvertTo-Json -Compress`,
  );
  return text ? [JSON.parse(text)].flat() : [];
};
const processes = () => Number(powershell("@(Get-Process | Where-Object { $_.ProcessName -like 'PugPort*' }).Count"));

const programOf = (entry) => join(dirname(entry.UninstallString.match(/"([^"]+)"/)[1]), 'PugPort.exe');

// A value written into code for the page, with the characters that could end a script or a line escaped.
const literal = (value) =>
  JSON.stringify(value).replace(/[<>\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

async function open(executable, { env = process.env } = {}) {
  const debug = 9300 + Math.floor(Math.random() * 500);
  const child = spawn(executable, [`--remote-debugging-port=${debug}`], { env, stdio: 'ignore' });
  const target = await until(
    async () => {
      const list = await (await fetch(`http://127.0.0.1:${debug}/json`)).json();
      return list.find((item) => item.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\/?/.test(item.url));
    },
    'the window opens',
    90_000,
  );
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  const waiting = new Map();
  const errors = [];
  let count = 0;
  await new Promise((done) => socket.addEventListener('open', done));
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown')
      errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error')
      errors.push(message.params.args.map((arg) => arg.value ?? arg.description).join(' '));
    const answer = waiting.get(message.id);
    if (typeof answer === 'function') answer(message);
    waiting.delete(message.id);
  });
  // A page that reloads never answers, so every call has a limit.
  const send = (method, params = {}) =>
    new Promise((done, fail) => {
      const id = ++count;
      const timer = setTimeout(() => (waiting.delete(id), fail(new Error(`${method} did not answer`))), 15_000);
      waiting.set(id, (message) => (clearTimeout(timer), done(message)));
      socket.send(JSON.stringify({ id, method, params }));
    });
  await send('Runtime.enable');
  const js = async (expression) => {
    const { result } = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result?.exceptionDetails)
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const api = (path, body, method = body === undefined ? 'GET' : 'POST') =>
    js(
      `(async()=>{const t=(await (await fetch('/api/session')).json()).token;const r=await fetch(${literal(path)},{method:'${method}',headers:{'content-type':'application/json','x-agent-token':t},${body === undefined ? '' : `body:${literal(JSON.stringify(body))}`}});const v=await r.json();if(!r.ok)throw Error(r.status+' '+JSON.stringify(v).slice(0,600));return v})()`,
    );
  await until(() => js('!!document.querySelector(".studio-shell")'), 'the interface draws', 60_000);
  const size = (width, height) =>
    send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const shot = async (name) => {
    await pause(500);
    const wide = await js('document.documentElement.scrollWidth - innerWidth');
    if (wide > 1) problem(`${name} fits the window`, `${wide}px too wide`);
    const { result } = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(out, `${name}.png`), Buffer.from(result.data, 'base64'));
  };
  const click = (selector, text = '') =>
    until(
      () =>
        js(
          `(()=>{const e=[...document.querySelectorAll(${literal(selector)})].find(e=>e.getClientRects().length&&new RegExp(${literal(text)}).test((e.textContent+' '+(e.getAttribute('aria-label')??'')).trim()));e?.click();return !!e})()`,
        ),
      `click ${selector} ${text}`,
      10_000,
    );
  const quit = async () => {
    const gone = new Promise((done) => child.once('exit', done));
    socket.close();
    if (windows) execFileSync(executable, ['--quit'], { env, stdio: 'ignore', timeout: 30_000 });
    else child.kill('SIGTERM');
    const left = await Promise.race([gone.then(() => 'left'), pause(30_000)]);
    if (left !== 'left') throw new Error('The app did not quit within 30 seconds');
  };
  return { js, api, size, shot, click, quit, errors, send };
}

// The real path: a temporary folder is often reached through a link (macOS) or a short 8.3 name (Windows).
const project = join(realpathSync.native(mkdtempSync(join(tmpdir(), 'try-'))), 'leap year');
mkdirSync(join(project, 'src'), { recursive: true });
writeFileSync(join(project, 'package.json'), '{"name":"leap","type":"module","scripts":{"test":"node --test"}}\n');
writeFileSync(join(project, 'src', 'date.js'), 'export const isLeapYear = (year) => year % 4 === 0;\n');
writeFileSync(
  join(project, 'src', 'date.test.js'),
  "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { isLeapYear } from './date.js';\ntest('1900 is a common year', () => assert.equal(isLeapYear(1900), false));\n",
);
const connect = async (app, label) => {
  await app.api('/api/api-providers', {
    preset: 'custom-api',
    key: 'synthetic-not-a-key',
    label,
    connection: { protocol: 'openai-completions', baseUrl, model: 'fake-model', price: { input: 1, output: 1 } },
    budget: { limitUsd: 5 },
  });
};
const runtime = (app) =>
  until(
    async () =>
      (await app.api('/api/state')).runtimes?.find(
        (item) => /custom-api/.test(item.id) && item.status === 'ready' && item.models?.length,
      ),
    'the scripted model is ready',
  );
const ask = async (app, chat, content, permissionMode, steps, approve = false) => {
  script = steps;
  const card = await runtime(app);
  await app.api(`/api/conversations/${chat.id}/messages`, {
    content,
    mode: 'auto',
    permissionMode,
    runtimeId: card.id,
    model: card.models[0].id,
    autoEscalate: false,
    ...(approve ? { toolApprovalMode: 'ask' } : {}),
    clientMessageId: crypto.randomUUID(),
  });
  let approvals = 0;
  const done = await until(
    async () => {
      if (approve)
        for (const _ of (await app.api('/api/state')).approvals ?? [])
          if (
            await app.js(
              "(()=>{const b=document.querySelector('.approval-card .button.primary');b?.click();return !!b})()",
            )
          )
            approvals++;
      const full = await app.api(`/api/conversations/${chat.id}`);
      const flow = full.workflows.at(-1);
      return ['completed', 'failed', 'blocked', 'cancelled', 'interrupted'].includes(flow.status)
        ? { full, flow }
        : undefined;
    },
    `the task “${content}” ends`,
    90_000,
  );
  return { ...done, approvals };
};

let executable = process.env.EXE;
let env = process.env;
if (executable) {
  const home = mkdtempSync(join(tmpdir(), 'try-app-'));
  env = {
    ...process.env,
    COMBORUNNER_DESKTOP_USER_DATA_DIR: join(home, 'profile'),
    COMBORUNNER_DATA_DIR: join(home, 'data'),
    COMBORUNNER_PORT: '4398',
  };
  for (const part of ['profile', 'data']) mkdirSync(join(home, part));
} else if (older === '-') {
  await step('the new version installs on a clean computer', async () => {
    execFileSync(newer, ['/S'], { timeout: 240_000 });
    const entry = await until(() => installed()[0], 'it is listed under installed apps');
    executable = programOf(entry);
    return entry.DisplayVersion;
  });
} else {
  await step('the last release installs', async () => {
    execFileSync(older, ['/S'], { timeout: 240_000 });
    const entry = await until(() => installed()[0], 'it is listed under installed apps');
    executable = programOf(entry);
    if (!existsSync(executable)) throw new Error(`No program at ${executable}`);
    return entry.DisplayVersion;
  });
  await step('the last release keeps a chat', async () => {
    const app = await open(executable);
    await app.size(1280, 820);
    await connect(app, 'Scripted');
    const added = await app.api('/api/projects', { path: project });
    const chat = await app.api('/api/conversations', { projectId: added.id, title: 'Kept from before' });
    const { flow } = await ask(app, chat, 'Say hello', 'read-only', ['Hello from before the update.']);
    assert.equal(flow.status, 'completed', flow.error);
    await app.shot('old-version');
    await app.quit();
  });
  await step('the new version installs over it, as an in-app update does', async () => {
    execFileSync(newer, ['--updated', '/S'], { timeout: 240_000 });
    const entries = await until(() => {
      const list = installed();
      return list[0]?.DisplayVersion !== undefined && list;
    }, 'it is listed');
    assert.equal(entries.length, 1, 'one entry under installed apps');
    return entries[0].DisplayVersion;
  });
}

const app = await open(executable, { env });
await app.size(1280, 820);
await step('the interface starts', async () => {
  const state = await app.api('/api/state');
  return `${state.app.version} on ${state.app.platform}`;
});
if (!process.env.EXE && older === '-')
  // Like a new user's computer: PugPort first, then a command-line tool from its own maker.
  await step('the start guide links to the makers and finds a tool installed afterwards', async () => {
    const guide = (what) => app.js(`[...document.querySelectorAll('.start-checklist-row')].flatMap(${what})`);
    const links = await until(async () => {
      const found = await guide("(row)=>[...row.querySelectorAll('a')].map((a)=>a.href)");
      return found.length > 0 && found;
    }, 'the guide offers what to install');
    for (const link of links) {
      const { status } = await fetch(link, { headers: { 'user-agent': 'Mozilla/5.0' } });
      assert.ok(status !== 404 && status !== 410, `${status} at ${link}`);
    }
    execFileSync('npm', ['install', '--global', '@openai/codex'], { shell: windows, timeout: 240_000 });
    await app.click('.start-checklist-actions button.primary');
    await until(
      async () =>
        (await guide("(row)=>row.querySelector('button')?[row.innerText]:[]")).some((row) => /Codex/.test(row)),
      'Codex can be signed in to',
    );
    await app.shot('start-guide');
    return `${links.length} links open`;
  });
if (process.env.EXE || older === '-') await step('the scripted model connects', () => connect(app, 'Scripted'));
else
  await step('the old chat is still there', async () => {
    const state = await app.api('/api/state');
    const chat = state.conversations.find((item) => item.title === 'Kept from before');
    assert.ok(chat, 'chat missing after the update');
    const full = await app.api(`/api/conversations/${chat.id}`);
    assert.match(JSON.stringify(full.messages), /Hello from before the update/);
  });
for (const [language, tag] of [
  ['zh-CN', 'zh'],
  ['en', 'en'],
])
  await step(`every screen opens (${tag})`, async () => {
    await app.js(`localStorage.setItem('comborunner.locale','${language}');1`);
    await app.send('Page.reload').catch(() => {});
    await pause(1500);
    await until(() => app.js('!!document.querySelector(".studio-shell")'), 'the interface draws again');
    await app.click('.sidebar-places button');
    await app.shot(`${tag}-home`);
    await app.click('.sidebar-places button', 'Mod');
    await app.shot(`${tag}-mods`);
    await app.click('.sidebar-tools button', '设置|Settings');
    const ids = await until(
      () => app.js("[...document.querySelectorAll('[data-settings-category]')].map(b=>b.dataset.settingsCategory)"),
      'settings',
    );
    assert.ok(ids.length > 3, `settings sections: ${ids}`);
    for (const id of ids) {
      await app.click(`[data-settings-category="${id}"]`);
      await app.shot(`${tag}-settings-${id}`);
    }
    const crashed = await app.js('/出错了|Something went wrong/.test(document.body.innerText)');
    assert.equal(crashed, false, 'an error screen is showing');
    return `${ids.length} settings sections`;
  });

let chat;
const readBack = (name) =>
  seen
    .at(-1)
    .messages.filter((item) => item.role === 'tool')
    .map((item) => (typeof item.content === 'string' ? item.content : JSON.stringify(item.content)))
    .at(name);
await step('a task runs a command, edits a file and runs it again', async () => {
  const state = await app.api('/api/state');
  const place =
    state.projects.find((item) => item.path === project) ?? (await app.api('/api/projects', { path: project }));
  chat = await app.api('/api/conversations', { projectId: place.id, title: 'Fix the leap year' });
  await app.js("history.replaceState(null,'','/');1");
  await app.click('.studio-sidebar button', '^Fix the leap year');
  const file = join(project, 'src', 'date.js');
  const { flow, approvals, full } = await ask(
    app,
    chat,
    'Fix isLeapYear and run the tests',
    'workspace-write',
    [
      { tool: /^(bash|shell|powershell|pwsh|exec|run_command)$/i, args: { command: 'npm test' } },
      { tool: /^read$/i, args: { path: file } },
      {
        tool: /^edit$/i,
        args: {
          path: file,
          edits: [{ oldText: 'year % 4 === 0;', newText: '(year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;' }],
        },
      },
      { tool: /^(bash|shell|powershell|pwsh|exec|run_command)$/i, args: { command: 'npm test' } },
      'isLeapYear follows the century rule now, and the test passes.',
    ],
    true,
  );
  writeFileSync(
    join(out, 'task.json'),
    JSON.stringify({ flow, messages: full.messages, seen: seen.at(-1)?.messages }, null, 1),
  );
  writeFileSync(
    join(out, 'tools.txt'),
    seen
      .at(-1)
      ?.tools?.map((t) => t.function.name)
      .join('\n') ?? '',
  );
  assert.equal(flow.status, 'completed', JSON.stringify(flow.error));
  assert.match(readFileSync(file, 'utf8'), /year % 400/, `file unchanged; tool said: ${readBack(-2)}`);
  assert.match(readBack(0), /1900 is a common year/, `first test output: ${readBack(0)}`);
  assert.match(readBack(-1), /pass 1/, `second test output: ${readBack(-1)}`);
  assert.ok(approvals >= 2, `only ${approvals} approval cards were answered`);
  assert.ok(!flow.fileChangeNotice, 'the app says no file changed');
  return `${approvals} approvals`;
});
// Both come out as General when the model file is missing or can't be read.
await step('it judges messages on this computer', async () => {
  const judge = async (content) => {
    const start = performance.now();
    const tier = (await app.api('/api/route/tier', { content }))?.tier;
    return [tier, Math.round(performance.now() - start)];
  };
  const [light, first] = await judge('What does UTC stand for?');
  assert.equal(light, 'light');
  const hard = 'Our service deadlocks about once a week in production. Find out why and fix it.';
  const [strong, next] = await judge(hard);
  assert.equal(strong, 'strong');
  const [, long] = await judge(`${hard} ${'It waits on two locks held by other threads. '.repeat(40)}`);
  return `first answer after ${first} ms, the next after ${next} ms, the longest text after ${long} ms`;
});
await step('the chat and its trace open', async () => {
  await app.shot('en-chat');
  await app.click('.toolbar-trace');
  await until(() => app.js("!!document.querySelector('.conversation-trace')"), 'trace');
  await until(
    () => app.js("!/Loading the record/.test(document.querySelector('.conversation-trace').innerText)"),
    'the record',
  );
  await app.shot('en-trace');
  const text = await app.js("document.querySelector('.conversation-trace').innerText");
  writeFileSync(join(out, 'trace.txt'), text);
  assert.match(text, /npm test/);
  await app.js("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));1");
});
if (windows)
  await step('the words suit Windows', async () => {
    const text = await app.js('document.body.innerText');
    assert.match(text, /Ctrl\+K/);
    assert.doesNotMatch(text, /⌘|Local redaction/);
  });
await step('Pug Pack switches on', async () => {
  await app.click('button', 'Pug Pack');
  await app.shot('en-pack');
});
await step('no errors in the console', () => {
  const list = [...new Set(app.errors)];
  assert.equal(list.length, 0, list.join('\n').slice(0, 1200));
});
await app.size(700, 820);
await app.shot('en-narrow');
await app.send('Emulation.clearDeviceMetricsOverride');
if (windows)
  await step('the desktop shows it', () => {
    const file = join(out, 'desktop.png').replaceAll("'", "''");
    powershell(
      `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $i=New-Object System.Drawing.Bitmap $b.Width,$b.Height; [System.Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $i.Save('${file}')`,
    );
  });
await step('it quits and leaves nothing running', async () => {
  await app.quit();
  if (windows) await until(() => processes() === 0, 'no PugPort process is left', 20_000);
});
if (!process.env.EXE)
  await step('uninstalling keeps the chats', async () => {
    const command = installed()[0].UninstallString.match(/"([^"]+)"/)[1];
    execFileSync(command, ['/S'], { timeout: 120_000 });
    await until(() => !existsSync(executable), 'the program is removed', 60_000);
    assert.ok(existsSync(join(process.env.APPDATA ?? homedir(), 'ComboRunner', 'data', 'studio.sqlite')));
  });
model.closeAllConnections();
model.close();
writeFileSync(join(out, 'result.json'), JSON.stringify(results, null, 2));
const wrong = results.filter((item) => !item.ok).length;
console.log(`${results.length - wrong} fine, ${wrong} wrong`);
process.exit(wrong ? 1 : 0);
