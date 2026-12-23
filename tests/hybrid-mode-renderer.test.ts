import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
import { electronArgs } from './helpers/electron-app.cjs';

// Offscreen only (show:false, offscreen:true): the Hybrid row of the mode menu, the two-model picker, the chip, the
// privacy gate settings and the line under a Hybrid answer, in the English interface, light and dark.
// HYBRID_SHOTS chooses where the PNGs go.
test(
  'Hybrid mode renders offscreen: menu, picker, chip, settings and transcript line',
  { timeout: 90000 },
  async () => {
    const root = process.cwd();
    const fixture = await mkdtemp(join(tmpdir(), 'pugport-hybrid-ui-'));
    const shots = resolve(process.env.HYBRID_SHOTS ?? 'artifacts/hybrid-mode');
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
import{ArrowUp,Plus}from'lucide-react';
import '@fontsource-variable/geist';import '@fontsource-variable/noto-sans-sc';import '@fontsource-variable/jetbrains-mono';
import './src/ui/studio.css';import './src/ui/composer.css';
import{ModeChip,ModeMenu}from'./src/ui/ComposerControls';
import{HybridLine,HybridRoutePopover,HybridRunNote,PrivacyGateSettings,LocalCheckToggle,hybridPairLabel}from'./src/ui/HybridMode';
import{startInterfaceLanguage}from'./src/ui/i18n';
window.fixture={saved:[],policies:[]};
const target=(id,provider,label,extra={})=>({id,provider,label,command:'unused',environment:'native',enabled:true,...extra});
const runtime=(id,provider,label,models)=>({id,provider,label,environment:'native',installed:true,status:'ready',models:models.map(m=>({id:m,label:m,efforts:[]})),capabilities:{execute:true,resume:true,cancel:true,approvals:true},quota:{status:'unknown',windows:[]},refreshedAt:''});
// Synthetic cards: one that may be the cloud side, three that may not, one local model that is on and one that is off.
const state={
 targets:[target('claude-native','claude','Claude · 本机'),target('codex-native','codex','Codex · 本机'),target('api-paid','pi','Synthetic API',{gateway:'api'}),target('api-free','pi','Synthetic free source',{gateway:'api'}),target('api-omlx','pi','oMLX',{gateway:'api'}),target('api-lmstudio','pi','LM Studio',{gateway:'api',enabled:false})],
 runtimes:[runtime('claude-native','claude','Claude · 本机',['haiku','sonnet']),runtime('api-paid','pi','Synthetic API',['synthetic-large']),runtime('api-omlx','pi','oMLX',['pugport-omlx/synthetic-local-35b'])],
 hybridCards:{cloud:[{id:'claude-native'},{id:'api-paid'},{id:'codex-native',reason:'reads-files'},{id:'api-free',reason:'may-log'}],local:[{id:'api-omlx'},{id:'api-lmstudio',reason:'disabled'}]},
 runs:[{id:'run-cloud',hybrid:{role:'cloud',runtimeId:'claude-native',conversationId:'c'},hybridGate:{findings:[{category:'person-name',action:'mask',count:2},{category:'payment-card',action:'mask',count:1},{category:'email',action:'allow',count:1}],classifier:'timeout'}}],
};
const pair={cloud:{runtimeId:'claude-native',model:'haiku'},local:{runtimeId:'api-omlx',model:'pugport-omlx/synthetic-local-35b'}};
const workflow={id:'w',runIds:['run-cloud'],input:{workMode:'hybrid',hybridRoute:pair}};
function Composer({mode,open,route,offered=true}){const label=mode==='hybrid'?hybridPairLabel(state,route):undefined;return <div className="composer-anchor" style={{width:620,margin:'470px 24px 24px'}}>
 {open==='picker'&&<HybridRoutePopover key={mode??'new'} state={state} route={route} onSave={value=>window.fixture.saved.push(value)}/>}
 {open===true&&<ModeMenu mode={mode} onPick={()=>{}} hybridOffered={offered} hybridPair={label} onChooseHybrid={()=>{}}/>}
 <div className="conversation-composer"><textarea rows={2} placeholder="Message PugPort"/>
 <div className="composer-bottom"><div className="composer-controls"><button type="button" className="composer-plus" aria-label="添加和更多"><Plus size={17}/></button>
 <ModeChip mode={mode} open={open===true} onToggle={()=>{}} onClear={()=>{}} detail={label}/></div>
 <div className="composer-submit-actions"><button type="button" className="send-button" aria-label="发送"><ArrowUp size={16}/></button></div></div></div></div>;}
function Settings(){const[settings,setSettings]=useState({privacyPolicy:{'person-name':'ask',email:'allow'}});
 return <div style={{width:640,padding:24}}><PrivacyGateSettings settings={settings} onChange={policy=>{window.fixture.policies.push(policy);setSettings({privacyPolicy:policy})}}/></div>;}
function Transcript(){return <div style={{width:680,padding:24}} className="conversation-thread">
 <article className="conversation-message message-user"><div className="message-heading"><span>你</span></div><div className="message-text">Which clients in clients/intake-notes.md still need a quote, and what are their budgets?</div></article>
 <article className="conversation-message message-assistant"><div className="message-heading"><span>PugPort</span></div><HybridLine workflow={workflow} state={state}/>
 <div className="message-text">Two clients need a quote: Avery Example (kitchen remodel, 48,000 USD ceiling) and Robin Sample (bathroom retile, 12,500 USD ceiling).</div></article>
 <HybridRunNote run={state.runs[0]}/><HybridRunNote run={{hybrid:{role:'local',runtimeId:'api-omlx',conversationId:'c'}}}/></div>;}
function Fixture(){const[scene,setScene]=useState('menu');window.fixture.scene=setScene;
 if(scene==='menu')return <Composer open={true}/>;
 if(scene==='not-offered')return <Composer open={true} offered={false}/>;
 if(scene==='synced')return <Composer mode="hybrid" open={true} offered={false}/>;
 if(scene==='picker-empty')return <Composer open="picker"/>;
 if(scene==='picker')return <Composer mode="hybrid" open="picker" route={pair}/>;
 if(scene==='chip')return <Composer mode="hybrid" open={false} route={pair}/>;
 if(scene==='hybrid-menu')return <Composer mode="hybrid" open={true} route={pair}/>;
 if(scene==='settings')return <Settings/>;
 if(scene.startsWith('toggle'))return <div className="home-ways" style={{padding:24}}><LocalCheckToggle available={scene!=='toggle-none'} on={scene==='toggle-on'} preparing={scene==='toggle-preparing'} busy={scene==='toggle-preparing'} pair={hybridPairLabel(state,pair)} onToggle={()=>window.fixture.saved.push('toggle')} onChoose={()=>window.fixture.saved.push('choose')}/></div>;
 return <Transcript/>;}
localStorage.setItem('comborunner.locale','en');
startInterfaceLanguage().then(()=>createRoot(document.getElementById('root')).render(<Fixture/>));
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
 win=new BrowserWindow({show:false,width:1120,height:860,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,offscreen:true,backgroundThrottling:false}});
 win.webContents.session.webRequest.onBeforeRequest((d,cb)=>cb({cancel:!/^(file|data):/.test(d.url)}));
 win.webContents.session.on('will-download',event=>event.preventDefault());
 await win.loadFile(path.join(__dirname,'index.html'));
 const evaluate=code=>win.webContents.executeJavaScript(code);
 const frame=()=>evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
 const ready=async code=>{for(let i=0;i<80;i++){if(await evaluate(code))return;await frame();}assert.fail('Renderer condition did not settle: '+code);};
 const shot=async(name,selector,pad=16)=>{await evaluate('Promise.all(document.getAnimations().map(a=>a.finished.catch(()=>{})))');await frame();
  const r=await evaluate('(()=>{const b=[...document.querySelectorAll('+JSON.stringify(selector)+')].map(e=>e.getBoundingClientRect());const x=Math.min(...b.map(r=>r.left)),y=Math.min(...b.map(r=>r.top));return{x:Math.max(0,Math.floor(x-'+pad+')),y:Math.max(0,Math.floor(y-'+pad+')),width:Math.ceil(Math.max(...b.map(r=>r.right))-x+'+pad*2+'),height:Math.ceil(Math.max(...b.map(r=>r.bottom))-y+'+pad*2+')}})()');
  await fs.writeFile(path.join(${JSON.stringify(shots)},name+'.png'),(await win.webContents.capturePage(r)).toPNG());};
 const both=async(name,selector)=>{for(const theme of ['light','dark']){await evaluate('document.documentElement.dataset.theme='+JSON.stringify(theme)+';document.body.style.background=getComputedStyle(document.documentElement).getPropertyValue("--bg")||"";');await frame();await shot(name+'-'+theme,selector);}await evaluate('document.documentElement.dataset.theme="light"');};
 const rows='[...document.querySelectorAll(".composer-mode-menu [role=menuitemradio]")].map(e=>e.querySelector("span").textContent)';
 await ready('!!document.querySelector(".composer-mode-menu")');await evaluate('document.fonts.ready');
 assert.deepEqual(await evaluate(rows),['Normal','Mods author','Local redaction']);
 assert.match(await evaluate('document.querySelector(".composer-mode-menu").textContent'),/A cloud model reasons and searches; a local model handles your files and private details\./);
 await both('mode-menu','.composer-mode-menu, .conversation-composer');
 // Where the server does not offer it, the row is absent; a chat that arrived already in Hybrid can still leave it.
 await evaluate('window.fixture.scene("not-offered")');await ready(rows+'.length===2');
 assert.deepEqual(await evaluate(rows),['Normal','Mods author']);
 await evaluate('window.fixture.scene("synced")');await ready(rows+'.length===3');
 assert.equal(await evaluate('document.querySelector(".composer-mode-menu [aria-checked=true] span").textContent'),'Local redaction');
 await evaluate('window.fixture.scene("picker-empty")');await ready('!!document.querySelector(".hybrid-popover")');
 assert.equal(await evaluate('document.querySelector(".hybrid-actions button").disabled'),true,'no pair yet');
 assert.deepEqual(await evaluate('[...document.querySelectorAll(".hybrid-side legend")].map(e=>e.textContent)'),['Cloud model','Local model']);
 assert.deepEqual(await evaluate('[...document.querySelectorAll(".hybrid-card")].map(e=>[e.querySelector("span").textContent,e.querySelector("input").disabled,e.querySelector("small")?.textContent??""])'),[
  ['Claude · Local',false,''],['Synthetic API',false,''],['Codex · Local',true,"This executor reads local files itself, so it can't be the cloud model"],['Synthetic free source',true,'This free source may log what it receives'],
  ['oMLX',false,''],['LM Studio',true,'This card is turned off']]);
 await both('picker-empty','.hybrid-popover, .conversation-composer');
 await evaluate('document.querySelectorAll(".hybrid-card input")[0].click()');await evaluate('document.querySelectorAll(".hybrid-card input")[4].click()');
 await ready('!document.querySelector(".hybrid-actions button").disabled');
 await evaluate('document.querySelector(".hybrid-actions button").click()');await ready('window.fixture.saved.length===1');
 assert.deepEqual(await evaluate('window.fixture.saved[0]'),{cloud:{runtimeId:'claude-native'},local:{runtimeId:'api-omlx',model:'pugport-omlx/synthetic-local-35b'}});
 await evaluate('window.fixture.scene("picker")');await ready('document.querySelectorAll(".hybrid-model select").length===2');
 assert.deepEqual(await evaluate('[...document.querySelectorAll(".hybrid-model select")].map(e=>e.value)'),['haiku','pugport-omlx/synthetic-local-35b']);
 assert.equal(await evaluate('document.querySelector(".hybrid-actions button").textContent'),'Use these two');
 await both('picker','.hybrid-popover, .conversation-composer');
 // One click on the home composer: off, preparing (clicking again gives up) and on with the pair it found.
 const toggle='[...document.querySelectorAll(".home-ways button")].map(e=>[e.textContent,e.getAttribute("aria-pressed"),e.disabled])';
 await evaluate('window.fixture.scene("toggle-off")');await ready('!!document.querySelector(".home-ways")');
 assert.deepEqual(await evaluate(toggle),[['Local redaction','false',false]]);
 await evaluate('window.fixture.scene("toggle-none")');await ready('!!document.querySelector(".home-ways .unavailable")');
 assert.deepEqual(await evaluate(toggle),[['Local redaction','false',false]],'grey, but a click still explains');
 await evaluate('window.fixture.scene("toggle-preparing")');await ready('!!document.querySelector(".home-ways [role=status]")');
 assert.deepEqual(await evaluate(toggle),[['Local redaction','true',false]]);
 await evaluate('window.fixture.scene("toggle-on")');await ready('!!document.querySelector(".home-ways-pair")');
 assert.equal(await evaluate('document.querySelector(".home-ways-pair").textContent'),'Claude · Local + synthetic-local-35b');
 await evaluate('document.querySelector(".home-ways-pair").click()');
 assert.equal(await evaluate('window.fixture.saved.at(-1)'),'choose');
 await evaluate('window.fixture.scene("chip")');await ready('!!document.querySelector(".composer-mode-tag")&&!document.querySelector(".hybrid-popover")');
 assert.equal(await evaluate('document.querySelector(".composer-mode-tag .composer-mode-open").textContent'),'Local redaction· Claude · Local + synthetic-local-35b');
 await both('chip','.conversation-composer');
 await evaluate('window.fixture.scene("hybrid-menu")');await ready('!!document.querySelector(".composer-mode-setting")');
 assert.equal(await evaluate('document.querySelector(".composer-mode-setting").textContent'),'Models: Claude · Local + synthetic-local-35b · Choose…');
 await both('hybrid-menu','.composer-mode-menu, .conversation-composer');
 await evaluate('window.fixture.scene("settings")');await ready('!!document.querySelector(".privacy-gate-settings")');
 assert.equal(await evaluate('document.querySelector(".privacy-gate-settings h2").textContent'),'Privacy gate');
 assert.deepEqual(await evaluate('[...document.querySelectorAll(".privacy-gate-row")].map(e=>[e.querySelector(".setting-label").textContent,e.querySelector("select")?.value??e.querySelector(".privacy-gate-locked").textContent])'),[
  ['Keys and credentials','Always masked'],['ID numbers','Always masked'],['Card numbers','Always masked'],['Bank account numbers','mask'],['Email addresses','allow'],['Phone numbers','mask'],['Local paths with user names','mask'],['Postal addresses','mask'],['Names','ask']]);
 assert.deepEqual(await evaluate('[...document.querySelector(".privacy-gate-row select").options].map(o=>o.textContent)'),['Mask','Ask each time','Allow']);
 await both('privacy-gate-settings','.privacy-gate-settings');
 await evaluate('(()=>{const s=document.querySelectorAll(".privacy-gate-row select")[2];s.value="ask";s.dispatchEvent(new Event("change",{bubbles:true}));})()');await ready('window.fixture.policies.length===1');
 assert.deepEqual(await evaluate('window.fixture.policies[0]'),{'person-name':'ask',email:'allow',phone:'ask'});
 await evaluate('window.fixture.scene("transcript")');await ready('!!document.querySelector(".hybrid-line")');
 assert.equal(await evaluate('document.querySelector(".hybrid-line").textContent.split(" ").filter(Boolean).join(" ")'),'Local redaction · Cloud Claude · Local · Local oMLXPrivacy gate: Mask Names ×2 · Card numbers ×1 · Allow Email addresses ×1 · local recognition timed out; this text was not sent to the cloud model');
 const notes=await evaluate('[...document.querySelectorAll(".conversation-trace-note")].map(e=>e.textContent)');
 assert.match(notes[0],/^Local redaction · cloud model: has no tool that reads or changes local files/);assert.match(notes[1],/^Local redaction · local model: works on files on this computer/);
 await both('transcript','.conversation-thread');
 console.log('PASS hybrid mode renderer');app.exit(0);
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
        assert.match(output, /PASS hybrid mode renderer/);
      } finally {
        clearTimeout(timeout);
      }
    } finally {
      assert.equal(dirname(resolve(fixture)).toLowerCase(), resolve(tmpdir()).toLowerCase());
      await rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    }
  },
);
