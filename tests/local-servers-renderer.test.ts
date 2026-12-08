import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
import { electronArgs } from './helpers/electron-app.cjs';

// Offscreen only: the oMLX, Ollama and custom-address rows of the free sources list in each state of their server,
// and the macOS settings section, in Chinese and English, light and dark. LOCAL_SERVER_SHOTS chooses where the PNGs go.
test(
  'local model server lines and settings render offscreen in both languages and themes',
  { timeout: 90000 },
  async () => {
    const root = process.cwd();
    const fixture = await mkdtemp(join(tmpdir(), 'pugport-local-servers-ui-'));
    const shots = resolve(process.env.LOCAL_SERVER_SHOTS ?? 'artifacts/local-servers');
    await mkdir(shots, { recursive: true });
    try {
      await writeFile(
        join(fixture, 'index.html'),
        '<!doctype html><html data-theme="light"><meta charset="utf-8"><link rel="stylesheet" href="fixture.css"><body style="overflow:auto"><main id="root"></main><script src="fixture.js"></script></body></html>',
      );
      await build({
        stdin: {
          resolveDir: root,
          loader: 'tsx',
          contents: `
import React,{useState} from 'react';import{createRoot}from'react-dom/client';
import '@fontsource-variable/inter';import '@fontsource-variable/noto-sans-sc';import '@fontsource-variable/jetbrains-mono';
import './src/ui/studio.css';import './src/ui/settings.css';
import{FreeSourceRow}from'./src/ui/Executors';
import{LocalServerSettings}from'./src/ui/LocalServers';
import{startInterfaceLanguage}from'./src/ui/i18n';
window.fixture={changes:[]};
const missing='本机模型服务 http://127.0.0.1:8000/v1 没有回应，这台 Mac 上也没找到 oMLX。安装：brew tap jundot/omlx https://github.com/jundot/omlx && brew install jundot/omlx/omlx，或下载 macOS 应用：https://github.com/jundot/omlx/releases';
const provider=(id,preset,label,localServer,detected=false)=>({targetId:id,preset,label,enabled:true,console:'',currency:'USD',tier:'free',local:true,mayLog:false,detected,modelCount:detected?1:0,localServer});
const snapshot=(id,up)=>({id,provider:'pi',label:id,environment:'native',installed:up,status:up?'ready':'missing',models:[],capabilities:{execute:true,resume:false,cancel:true,approvals:true},quota:{status:'unknown',windows:[]},refreshedAt:''});
const rows=[
 [provider('api-omlx','omlx','oMLX',{launcher:'Homebrew'}),false],
 [provider('api-omlx-2','omlx','oMLX · starting',{starting:'正在用 Homebrew 启动 oMLX，最多等 120 秒…'}),false],
 [provider('api-omlx-3','omlx','oMLX · started',{launcher:'Homebrew',startedByPugPort:{idleStopMinutes:30}},true),true],
 [provider('api-omlx-4','omlx','oMLX · not installed',{problem:missing,install:{command:'brew tap jundot/omlx https://github.com/jundot/omlx && brew install jundot/omlx/omlx',url:'https://github.com/jundot/omlx/releases'}}),false],
 [provider('api-ollama','ollama','Ollama',{problem:'本机模型服务 http://127.0.0.1:11434/v1 没有回应，这台 Mac 上也没找到 Ollama。安装：https://ollama.com/download',install:{url:'https://ollama.com/download'}}),false],
 [provider('api-custom','custom','My local server',{problem:'本机地址 http://127.0.0.1:9000/v1 没有回应。PugPort 不知道是哪个程序提供这个地址，不会替你启动；请先启动它，再试一次。'}),false],
];
const props={state:{targets:[],runtimes:[],app:{platform:'darwin',localModelSources:true}},api:async()=>({}),reload:async()=>{},notify:()=>{}};
function Fixture(){const[settings,setSettings]=useState({});
 return <div style={{width:720,padding:24,display:'grid',gap:16}}>
  <section className="panel free-sources" style={{padding:'8px 16px'}}>{rows.map(([p,up])=><FreeSourceRow key={p.targetId} {...props} provider={p} snapshot={snapshot(p.targetId,up)}/>)}</section>
  <div className="settings-content"><div className="settings-form"><fieldset className="settings-fields"><LocalServerSettings settings={settings} onAutoStart={on=>{window.fixture.changes.push(['auto',on]);setSettings(s=>({...s,localServerAutoStart:on}))}} onIdleStop={m=>{window.fixture.changes.push(['idle',m]);setSettings(s=>({...s,localServerIdleStopMinutes:m}))}}/></fieldset></div></div>
 </div>;}
window.start=async locale=>{localStorage.setItem('comborunner.locale',locale);await startInterfaceLanguage();createRoot(document.getElementById('root')).render(<Fixture/>);};
`,
        },
        bundle: true,
        platform: 'browser',
        outfile: join(fixture, 'fixture.js'),
        tsconfigRaw: { compilerOptions: { jsx: 'react-jsx' } },
        loader: { '.png': 'dataurl', '.webp': 'dataurl', '.svg': 'dataurl', '.woff2': 'file' },
      });
      const runner = join(fixture, 'runner.cjs');
      await writeFile(
        runner,
        `
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path');const{app,BrowserWindow}=require('electron');
app.setPath('userData',path.join(__dirname,'profile'));app.disableHardwareAcceleration();
app.whenReady().then(async()=>{let win;try{
 win=new BrowserWindow({show:false,width:900,height:1400,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,offscreen:true,backgroundThrottling:false}});
 win.webContents.session.webRequest.onBeforeRequest((d,cb)=>cb({cancel:!/^(file|data):/.test(d.url)}));
 const evaluate=code=>win.webContents.executeJavaScript(code);
 const frame=()=>evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
 const ready=async code=>{for(let i=0;i<80;i++){if(await evaluate(code))return;await frame();}assert.fail('Renderer condition did not settle: '+code);};
 for(const locale of ['zh-CN','en']){
 await win.loadFile(path.join(__dirname,'index.html'));
 await evaluate('window.start('+JSON.stringify(locale)+')');
 await ready('document.querySelectorAll(".free-source-row").length===6&&!!document.querySelector(".settings-section select")');
 await evaluate('document.fonts.ready');await frame();
 const lines=await evaluate('[...document.querySelectorAll(".free-source-row .setting-label")].map(e=>[...e.querySelectorAll("small")].slice(1).map(s=>s.textContent))');
 if(locale==='en'){
  assert.deepEqual(lines[0],['Not running. When it is needed, PugPort starts it with Homebrew.']);
  assert.deepEqual(lines[1],['Starting oMLX with Homebrew, waiting up to 120 s…']);
  assert.deepEqual(lines[2],['Started by PugPort; stopped after 30 idle minutes.']);
  assert.match(lines[3][0],/^Not installed on this Mac\\.brew tap jundot\\/omlx/);
  assert.match(lines[3][0],/or download the macOS app$/);
  assert.match(lines[5][0],/^The local address http:\\/\\/127\\.0\\.0\\.1:9000\\/v1 did not answer\\. PugPort does not know which program serves it/);
  assert.match(await evaluate('document.querySelector(".settings-section").textContent'),/Start local model servers when needed/);
 }else{
  assert.deepEqual(lines[0],['没有在运行。用到它时，PugPort 会用 Homebrew 启动它。']);
  assert.deepEqual(lines[2],['由 PugPort 启动，闲置 30 分钟后会停止。']);
 }
 assert.deepEqual(await evaluate('[...document.querySelectorAll(".free-source-row a[href]")].map(a=>a.href)').then(l=>l.filter(h=>!h.startsWith('file:'))),['https://github.com/jundot/omlx/releases','https://ollama.com/download']);
 assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth'),'no horizontal overflow');
 for(const theme of ['light','dark']){
  await evaluate('document.documentElement.dataset.theme='+JSON.stringify(theme)+';document.body.style.background=getComputedStyle(document.documentElement).getPropertyValue("--bg")||"";');await frame();
  const r=await evaluate('(()=>{const b=document.querySelector("#root > div").getBoundingClientRect();return{x:0,y:0,width:Math.ceil(b.right),height:Math.ceil(b.bottom)}})()');
  await fs.writeFile(path.join(${JSON.stringify(shots)},'local-servers-'+locale+'-'+theme+'.png'),(await win.webContents.capturePage(r)).toPNG());
 }
 await evaluate('document.querySelector(".settings-section input[type=checkbox]").click()');
 await evaluate('(()=>{const s=document.querySelector(".settings-section select");s.value="0";s.dispatchEvent(new Event("change",{bubbles:true}));})()');
 await ready('window.fixture.changes.length===2');
 assert.deepEqual(await evaluate('window.fixture.changes'),[['auto',false],['idle',0]]);
 }
 console.log('PASS local servers renderer');app.exit(0);
}catch(error){console.error(error);app.exit(1);}finally{win?.destroy();}});
`,
      );
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(createRequire(import.meta.url)('electron') as string, electronArgs(runner), {
        cwd: root,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (chunk) => (output += chunk));
      child.stderr.on('data', (chunk) => (output += chunk));
      const timeout = setTimeout(() => child.kill(), 75000);
      try {
        const code = await new Promise<number | null>((done, reject) => {
          child.once('error', reject);
          child.once('exit', done);
        });
        assert.equal(code, 0, output);
        assert.match(output, /PASS local servers renderer/);
      } finally {
        clearTimeout(timeout);
      }
    } finally {
      assert.equal(dirname(resolve(fixture)).toLowerCase(), resolve(tmpdir()).toLowerCase());
      await rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    }
  },
);
