import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import express from 'express';
import { packMod } from '../scripts/pack-mod.ts';
import { registerConversationModeRoutes } from '../src/server/conversation-mode-routes.ts';
import { ConversationModes } from '../src/server/conversation-modes.ts';
import { ownerApiGuard } from '../src/server/local-api-guard.ts';
import { registerModToolRoutes } from '../src/server/mod-tool-routes.ts';
import { ModTools } from '../src/server/mod-tools.ts';
import { connectEventStream } from '../src/server/sse-client.ts';
import { WorkspaceStore } from '../src/server/workspace-store.ts';
import type { Conversation } from '../src/shared/types.ts';
import { electronArgs } from './helpers/electron-app.cjs';
import { listenForFetch } from './helpers/fetch-port.ts';
import { buildRenderer } from './helpers/renderer-build.ts';
import { endChild } from './helpers/temp-dir.ts';

const probe = {
  schemaVersion: 2,
  id: 'synthetic.probe',
  version: '1.0.0',
  title: 'Probe',
  description: 'Reports what a hidden frame may do.',
  permissions: ['chat:read', 'composer:draft', 'files:import'],
  state: { keys: [{ id: 'x' }] },
  ui: {
    entries: {
      main: {
        html: '<p>Probe</p>',
        js: `pugport.tools.handle('probe', async () => {
  const code = async (run) => { try { await run(); return 'allowed'; } catch (error) { return typeof error.code === 'string' ? error.code : error.name; } };
  return {
    origin: self.origin,
    messages: await code(() => pugport.messages.list()),
    draft: await code(() => pugport.composer.insert({ text: 'x', mode: 'append' })),
    chat: await code(() => pugport.ui.chat({ open: true })),
    speak: await code(() => pugport.ui.speak({ text: 'x' })),
    pick: await code(() => pugport.files.pick({ accept: ['.csv'] })),
    network: await code(() => fetch(document.referrer || 'http://127.0.0.1/')),
    parent: await code(async () => parent.document.title),
    state: await code(() => pugport.state.get()),
  };
});`,
      },
    },
  },
  contributions: { mainView: { kind: 'web', entry: 'main' } },
  tools: [{ name: 'probe', title: 'Probe', description: 'Report.', effect: 'read' }],
};

/** The page: this window's ModToolHost, plus the Mod itself when the test opens it, wired as Workspace does. */
const page = (root: string) => `
import React,{useState}from'react';import{createRoot}from'react-dom/client';
import{ModToolHost}from'${root}/src/ui/mods/ModToolHost';import{ModFrame}from'${root}/src/ui/mods/ModFrame';
import{MOD_TOOL_OFFER_EVENT}from'${root}/src/ui/mods/mod-tool-frames';
import{useModHost}from'${root}/src/ui/mods/use-mod-host';import{useConversationMode}from'${root}/src/ui/conversation-mode-session';
const f=window.fixture={errors:[],drafts:[]};
window.addEventListener('error',e=>f.errors.push(e.message));window.addEventListener('unhandledrejection',e=>f.errors.push(String(e.reason)));
const api=async(path,body,method=body===undefined?'GET':'POST')=>{
 const r=await fetch(path,{method,headers:{'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
 const value=await r.json();if(!r.ok)throw Object.assign(Error(value.error),{code:value.code});return value;};
const events=new EventSource('/api/events?modTools=1');events.onopen=()=>{f.connected=true;};
events.addEventListener('mod-tool',m=>window.dispatchEvent(new CustomEvent(MOD_TOOL_OFFER_EVENT,{detail:JSON.parse(m.data)})));
const notify=()=>{};
function Open({conversation}){const mode=useConversationMode(api,conversation);
 const host=useModHost({enabled:true,conversation,view:mode.view,hostVersion:'test',messages:[],read:mode.readState,save:mode.saveState,insert:t=>f.drafts.push(t),notify,api});
 return host?<ModFrame host={host} slot="mainView" hidden={false} running={false} messages={{count:0}} state={{revision:mode.view.instance.revision,values:mode.view.instance.state}}/>:null;}
function Page(){const[open,setOpen]=useState();f.open=setOpen;return <><ModToolHost api={api} hostVersion="test" notify={notify}/>{open&&<div id="open" style={{height:500}}><Open conversation={open}/></div>}</>;}
createRoot(document.getElementById('root')).render(<Page/>);
`;

const runner = (base: string, helpers: string) => `
const assert=require('node:assert/strict'),path=require('node:path');const{app,BrowserWindow,session}=require('electron');
const{srcdocFrames,bounded}=require(${JSON.stringify(helpers)});
app.setPath('userData',path.join(__dirname,'profile'));app.disableHardwareAcceleration();
const tick=ms=>new Promise(r=>setTimeout(r,ms));
let step='start';const mark=label=>{step=label;console.log('STEP '+label);};
const until=async(fn,label,ms=8000)=>{const end=Date.now()+ms;let last;while(Date.now()<end){try{if(await bounded(fn,label,1500))return;}catch(e){last=e;}await tick(25);}throw Error('Timed out at '+step+' / '+label+(last?': '+last.message:''));};
const post=async(url,body)=>{const r=await fetch(${JSON.stringify(base)}+url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body||{})});return r.json();};
const call=(modId,tool,args)=>post('/test/call',{modId,tool,args});
const notes=async()=>(await post('/test/state')).notes||'';
app.whenReady().then(async()=>{try{
session.defaultSession.webRequest.onBeforeSendHeaders((d,done)=>done({requestHeaders:{...d.requestHeaders,'x-pugport-owner':'owner'}}));
const make=async()=>{const w=new BrowserWindow({show:false,width:900,height:650,webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true,offscreen:true,backgroundThrottling:false}});
 w.webContents.on('console-message',d=>{if(d.level==='error')console.error('RENDERER '+step+' '+d.message);});
 await bounded(()=>w.loadURL(${JSON.stringify(base)}+'/index.html'),'load',20000);await until(()=>w.webContents.executeJavaScript('!!window.fixture.connected'),'event stream');return w;};
const a=await make(),b=await make();
const read=(w,code)=>bounded(()=>w.webContents.executeJavaScript(code),step+': '+code);
const frames=w=>srcdocFrames(w.webContents);

mark('closed Mod, two windows: one hidden sandboxed frame runs the call once');
const saved=await call('example.reading-notes','save_note',{text:'Alpha idea'});
assert.deepEqual(saved,{result:{saved:true}});
assert.equal(await notes(),'Alpha idea\\n');
assert.equal(frames(a).length+frames(b).length,1);
const w=frames(a).length?a:b;
assert.equal(await read(w,'document.querySelector("iframe").getAttribute("sandbox")'),'allow-scripts');
assert.equal(await read(w,'getComputedStyle(document.querySelector(".mod-frame")).display'),'none');

mark('several calls in a row');
await call('example.reading-notes','save_note',{text:'Beta idea about whales'});
assert.deepEqual((await call('example.reading-notes','search_notes',{query:'IDEA whales'})).result,{title:'',total:1,matches:['Beta idea about whales']});
assert.equal((await call('example.reading-notes','search_notes',{query:'idea',limit:1})).result.total,2);

mark('hidden frame closes when idle');
await until(()=>frames(a).length+frames(b).length===0,'frames removed',12000);

mark('open Mod: the frame the user sees answers');
await read(b,'window.fixture.open('+JSON.stringify(await post('/test/conversation'))+')');
await until(async()=>frames(b).length===1&&await frames(b)[0].executeJavaScript('document.getElementById("notes").value.includes("Beta")'),'notes shown');
assert.deepEqual(await call('example.reading-notes','save_note',{text:'Gamma'}),{result:{saved:true}});
const area='document.getElementById("notes")';
assert.match(await frames(b)[0].executeJavaScript(area+'.value'),/Gamma/);
assert.equal(frames(a).length,0);

mark('the user is typing: neither text is lost');
await frames(b)[0].executeJavaScript(area+'.value+="\\\\nTyped by hand";'+area+'.dispatchEvent(new Event("input"));true');
assert.deepEqual(await call('example.reading-notes','save_note',{text:'Delta'}),{result:{saved:true}});
assert.match(await notes(),/Gamma\\n\\nTyped by hand\\n\\nDelta\\n$/);
await read(b,'window.fixture.open(undefined)');
await until(()=>frames(b).length===0,'Mod closed');
assert.match(JSON.stringify(await call('example.reading-notes','search_notes',{query:'typed'})),/Typed by hand/);

mark('a hidden frame has no chat, no picker, no network and no host access');
const probed=(await call('synthetic.probe','probe',{})).result;
assert.deepEqual(probed,{origin:'null',messages:'E_UNAVAILABLE',draft:'E_UNAVAILABLE',chat:'E_UNAVAILABLE',speak:'E_UNAVAILABLE',pick:'E_UNAVAILABLE',network:'TypeError',parent:'SecurityError',state:'allowed'});
for(const x of[a,b]){assert.deepEqual(await read(x,'window.fixture.errors'),[]);assert.deepEqual(await read(x,'window.fixture.drafts'),[]);}

mark('no window left');
a.destroy();b.destroy();
await until(async()=>(await call('example.reading-notes','search_notes',{query:'x'})).code==='E_NO_WINDOW','no window');
console.log('PASS ModToolHost');app.exit(0);
}catch(error){console.error('FAILED at '+step,error);app.exit(1);}});
app.on('window-all-closed',()=>{});
`;

test(
  'real windows run Mod tools in sandboxed frames, once, on the data the user sees',
  { timeout: 120000 },
  async () => {
    const root = process.cwd();
    const fixture = await mkdtemp(join(tmpdir(), 'pugport-mod-tool-host-'));
    const db = new DatabaseSync(':memory:');
    const store = new WorkspaceStore(db, { recoverInterrupted: false });
    const events = new EventEmitter();
    const tools = new ModTools({ store, events, notify() {} });
    const requireConversation = (id: string) => store.get<Conversation>('conversation', id)!;
    const modes = new ConversationModes({
      store,
      requireConversation,
      modeSwitchBarrier: () => undefined,
      notify() {},
    });
    const packed = await packMod(join(root, 'docs/examples/mods/reading-notes'), { out: join(fixture, 'notes.json') });
    assert.deepEqual(packed.warnings, []);
    const at = new Date().toISOString();
    store.save('project', 'p', 'p', { id: 'p', name: 'P', path: '/synthetic', createdAt: at, updatedAt: at });
    for (const [id, mod] of [
      ['notes', packed.manifest],
      ['probe', probe],
    ] as const) {
      store.save('conversation', id, 'p', { id, projectId: 'p', title: id, createdAt: at, updatedAt: at });
      modes.import(mod);
      modes.install(mod.id, mod.version);
      modes.bind(id, { modeId: mod.id });
      tools.setAccess(mod.id, true);
    }
    const app = express();
    app.use(express.static(fixture));
    app.use(express.json({ limit: '600kb' }));
    app.post('/test/state', (_req, res) => res.json(modes.view('notes').instance!.state));
    app.post('/test/conversation', (_req, res) => res.json(requireConversation('notes')));
    app.post('/test/call', async (req, res) => {
      try {
        const { json } = await tools.call({ ...req.body, agent: true });
        res.json({ result: JSON.parse(json) });
      } catch (error) {
        res.json({ code: (error as { code?: string }).code, message: String(error) });
      }
    });
    app.use(ownerApiGuard('owner'));
    app.get('/api/events', (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      connectEventStream(req, res, events, {}, { modTools: res.locals.owner === true && req.query.modTools === '1' });
    });
    registerModToolRoutes(app, tools);
    registerConversationModeRoutes(app, modes, { start: async () => ({ runId: 'unused' }), cancel() {} });
    const server = await listenForFetch(app);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await writeFile(
        join(fixture, 'index.html'),
        '<!doctype html><html data-theme="light"><meta charset="utf-8"><link rel="stylesheet" href="fixture.css"><body><div id="root"></div><script src="fixture.js"></script></body></html>',
      );
      await buildRenderer({
        stdin: {
          contents: `import '${root.replaceAll('\\', '/')}/src/ui/mods/mods.css';${page(root.replaceAll('\\', '/'))}`,
          resolveDir: root,
          loader: 'tsx',
        },
        bundle: true,
        platform: 'browser',
        outfile: join(fixture, 'fixture.js'),
        define: { 'process.env.NODE_ENV': '"production"' },
        logLevel: 'silent',
      });
      const main = join(fixture, 'runner.cjs');
      await writeFile(main, runner(base, join(root, 'tests/helpers/electron-frames.cjs')));
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(createRequire(import.meta.url)('electron') as string, electronArgs(main), {
        cwd: root,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (chunk) => (output += chunk));
      child.stderr.on('data', (chunk) => (output += chunk));
      const timer = setTimeout(() => child.kill(), 100000);
      try {
        const code = await new Promise<number | null>((done, fail) => {
          child.once('error', fail);
          child.once('exit', done);
        });
        assert.equal(code, 0, output);
        assert.match(output, /PASS ModToolHost/);
      } finally {
        clearTimeout(timer);
        await endChild(child);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      db.close();
      await rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    }
  },
);
