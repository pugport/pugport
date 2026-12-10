import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { packModDirectory } from '../src/server/mod-pack.ts';
import { buildModSrcDoc, createModNonce } from '../src/shared/mod-client-shim.ts';
import { electronArgs } from './helpers/electron-app.cjs';
import { endChild } from './helpers/temp-dir.ts';

// Optional: set ENGLISH_COACH_SCREENSHOTS to a folder outside the repository to keep light, dark and 360px captures.
const screenshots = process.env.ENGLISH_COACH_SCREENSHOTS ?? '';

test(
  'english-coach renders inside the real Mod srcdoc, shim and CSP with text-only content and no network',
  { timeout: 90000 },
  async () => {
    const root = process.cwd();
    const fixture = await mkdtemp(join(tmpdir(), 'pugport-english-coach-'));
    try {
      const { manifest } = await packModDirectory(resolve('docs/examples/mods/english-coach'));
      assert.equal(manifest.schemaVersion, 2);
      if (manifest.schemaVersion !== 2) return;
      const srcdoc = buildModSrcDoc(manifest.ui!.entries.main!, createModNonce());
      // Synthetic cards, built with the Mod's own core so the stored shape matches what it writes.
      const sandbox = createContext({ setTimeout, clearTimeout, crypto: globalThis.crypto });
      runInContext(await readFile('docs/examples/mods/english-coach/ui/main.js', 'utf8'), sandbox);
      const core = sandbox.EnglishCoachCore;
      const today = core.dayOf(new Date());
      const cards = [
        core.createCard(
          {
            id: 'hostile',
            term: '<img src=x onerror="window.pwned=1">',
            meaningZh: '<b>粗体</b>',
            example: 'Never <script>window.pwned=2</script> run this.',
            note: '<a href="https://example.invalid">link</a>',
          },
          today,
        ),
        core.createCard(
          {
            id: 'heads',
            term: 'heads-up',
            meaningZh: '提前提醒',
            example: 'Thanks for the heads-up about the meeting.',
            collocations: ['give someone a heads-up'],
            ipa: '/ˈhedz ʌp/',
            stress: 'HEADS·up',
            note: 'Friendly and common at work.',
            register: 'casual',
          },
          today,
        ),
      ].map((card: { id: string }) => [`cards\u0000card:${card.id}`, JSON.stringify(card)]);
      await writeFile(
        join(fixture, 'index.html'),
        `<!doctype html><html><meta charset="utf-8"><style>html,body{margin:0;height:100%}iframe{border:0;display:block;width:100vw;height:100vh}</style><body><script src="host.js"></script></body></html>`,
      );
      await writeFile(
        join(fixture, 'host.js'),
        `
const srcdoc=${JSON.stringify(srcdoc)};
const store=new Map(${JSON.stringify(cards)});
const f=window.fixture={calls:[],errors:[],theme:'light'};
let port,revision=0,values={},runs=0;
const emit=(event,data)=>port&&port.postMessage({type:'event',event,data});
f.emit=emit;
const items=(collection,keys)=>keys.flatMap(k=>store.has(collection+'\\u0000'+k)?[{key:k,value:store.get(collection+'\\u0000'+k),updatedAt:'2026-12-09T00:00:00Z'}]:[]);
const fail=code=>{throw Object.assign(new Error(code),{code});};
const methods={
 'host.info':()=>({apiVersion:2,hostVersion:'test',locale:'en',theme:f.theme,tokens:{},slot:'mainView',layout:'workspace',conversation:{id:'chat',title:'Synthetic chat'}}),
 'state.get':()=>({revision,values}),
 'state.set':p=>{if(p.expectedRevision!==revision)fail('E_CONFLICT');values={...values,...p.values};return{revision:++revision,values};},
 'storage.get':p=>({items:items(p.collection,p.keys)}),
 'storage.put':p=>{for(const i of p.items)store.set(p.collection+'\\u0000'+i.key,i.value);return{written:p.items.length};},
 'storage.delete':p=>({deleted:p.keys.filter(k=>store.delete(p.collection+'\\u0000'+k)).length}),
 'storage.list':p=>{const keys=[...store.keys()].filter(k=>k.startsWith(p.collection+'\\u0000'+(p.prefix||''))).map(k=>k.split('\\u0000')[1]).sort().filter(k=>!p.cursor||k>p.cursor);const page=keys.slice(0,p.limit||100);return{items:items(p.collection,page),...(keys.length>page.length?{cursor:page.at(-1)}:{})};},
 'voice.status':()=>({provider:'local',available:false,gptLive:{available:false,reason:'no-card'}}),
 'ui.speak':()=>({}),'ui.chat':()=>({}),'ui.notify':()=>({}),'ui.setDirty':()=>({}),'composer.insert':()=>({}),
 'messages.list':()=>[{id:'m1',role:'user',content:'Please give me a heads-up before the release.',createdAt:'2026-12-09T00:00:00Z'}],
 'model.run':p=>{const runId='run-'+(++runs),q=p.prompt||'',fill=/Fill in a vocabulary card/.test(q);
  const text=fill?JSON.stringify({meaningZh:'late fill'}):/Rewrite the draft/.test(q)?JSON.stringify({rewrite:'',items:[{from:'I want ask',to:'I want to ask',why:'to + verb'}]})
   :/pick up to 5/.test(q)?JSON.stringify({items:[{term:'supercalifragilistic'.repeat(4),kind:'word'}]}):p.format==='json'?'{}':'Partner reply '+runs;
  setTimeout(()=>emit('model',{runId,status:'completed',text}),fill?f.fillDelay||0:0);return{runId};},
};
const frame=document.createElement('iframe');
frame.setAttribute('sandbox','allow-scripts');frame.referrerPolicy='no-referrer';frame.title='English Coach';frame.srcdoc=srcdoc;
frame.addEventListener('load',()=>{const channel=new MessageChannel();port=channel.port1;port.onmessage=async({data})=>{
 if(data?.pugport===2&&data.type==='diag'){if(data.level==='error')f.errors.push(data.text);return;}
 if(data?.type!=='request')return;f.calls.push([data.method,data.params]);
 try{const handler=methods[data.method];if(!handler)fail('E_INVALID');port.postMessage({type:'response',id:data.id,result:await handler(data.params||{})});}
 catch(error){port.postMessage({type:'response',id:data.id,error:{code:error.code||'E_UNAVAILABLE',message:'Synthetic failure.'}});}
};port.start();emit('ready',{});frame.contentWindow.postMessage({pugport:2,type:'connect'},'*',[channel.port2]);});
document.body.append(frame);
`,
      );
      const runner = join(fixture, 'runner.cjs');
      await writeFile(
        runner,
        `
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path');const{app,BrowserWindow}=require('electron');
app.setPath('userData',path.join(__dirname,'profile'));app.disableHardwareAcceleration();
const shots=${JSON.stringify(screenshots)};
app.whenReady().then(async()=>{let win;try{
 win=new BrowserWindow({show:false,width:1200,height:820,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,offscreen:true,backgroundThrottling:false}});
 let remote=0;win.webContents.session.webRequest.onBeforeRequest((d,cb)=>{const cancel=!/^(file:|data:|blob:|about:)/.test(d.url);if(cancel)remote++;cb({cancel});});
 await win.loadFile(path.join(__dirname,'index.html'));
 const host=c=>win.webContents.executeJavaScript(c);
 const mod=c=>{const f=win.webContents.mainFrame.frames[0];if(!f)throw Error('Mod frame missing');return f.executeJavaScript(c);};
 const tick=()=>host('new Promise(r=>setTimeout(r,60))');
 const wait=async(code,where=mod)=>{for(let n=0;n<150;n++){try{if(await where(code))return;}catch{}await tick();}throw Error('Timed out: '+code+'; errors '+JSON.stringify(await host('window.fixture.errors')));};
 const click=async sel=>{await mod('document.querySelector('+JSON.stringify(sel)+').click()');await tick();};
 const shot=async name=>{if(shots){await tick();await fs.writeFile(path.join(shots,'english-coach-'+name+'.png'),(await win.webContents.capturePage()).toPNG());}};
 await wait('!!document.getElementById("ec-app")&&document.getElementById("nb-count").textContent.includes("2 cards")');
 // Today: the five-minute plan with one primary action.
 assert.equal(await mod('document.querySelectorAll("#today-actions .primary").length'),1);
 assert.equal(await mod('document.querySelectorAll("#plan li").length'),3);
 await shot('today-light');
 // Notebook: hostile strings stay text; nothing in them becomes an element or runs.
 await click('#tab-notebook');
 await wait('!document.getElementById("view-notebook").hidden');
 assert.equal(await mod('document.querySelectorAll("#ec-app img, #ec-app script:not([nonce]), #ec-app b, #ec-app a").length'),0);
 assert.equal(await mod('document.getElementById("nb-list").textContent.includes("<img src=x onerror=")'),true);
 assert.equal(await mod('document.getElementById("nb-list").textContent.includes("HEADS·up")'),true,'stress shows on the card, not in a tooltip');
 assert.equal(await mod('typeof window.pwned'),'undefined');
 assert.equal(await mod('[...document.querySelectorAll("#nb-list [title]")].length'),0);
 await click('#nb-list [data-action="say"]');
 assert.deepEqual(await host('window.fixture.calls.filter(c=>c[0]==="ui.speak").map(c=>c[1].language)'),['en-US']);
 await shot('notebook-light');
 // Review: type, check, see the back with IPA and stress, rate.
 await click('#tab-today');await click('#today-actions .primary');
 await wait('!document.getElementById("review").hidden');
 await mod('document.getElementById("answer").value="heads up";document.getElementById("check").click()');
 await wait('!document.getElementById("rate").hidden');
 await shot('review-light');
 await click('#rate [data-rating="remembered"]');
 // Forms run without allow-forms: Save on the inline Notebook form adds a card.
 await click('#tab-notebook');await click('#add-toggle');
 await wait('!document.getElementById("card-form").hidden');
 await mod('document.getElementById("f-term").value="circle back";document.getElementById("f-meaning").value="回头再谈";document.querySelector("#card-form [type=submit]").click()');
 await wait('document.getElementById("nb-count").textContent.includes("3 cards")&&document.getElementById("card-form").hidden');
 // A dirty card form tells the host; a late AI Fill reply never lands in a newer form.
 const dirty=()=>host('window.fixture.calls.filter(c=>c[0]==="ui.setDirty").map(c=>c[1].dirty).join()');
 await click('#add-toggle');
 await mod('{const t=document.getElementById("f-term");t.value="late fill";t.dispatchEvent(new Event("input",{bubbles:true}))}');
 await wait('window.fixture.calls.some(c=>c[0]==="ui.setDirty")',host);
 assert.equal(await dirty(),'true');
 await host('window.fixture.fillDelay=500');
 await click('#f-ai');await click('[data-action="cancel-card"]');
 await wait('window.fixture.calls.filter(c=>c[0]==="ui.setDirty").length===2',host);
 assert.equal(await dirty(),'true,false','cancel clears the dirty flag');
 await click('#add-toggle');
 await host('new Promise(r=>setTimeout(r,800))');
 assert.equal(await mod('document.getElementById("f-meaning").value'),'','stale AI Fill is dropped');
 await click('[data-action="cancel-card"]');
 // Tabs: Left/Right/Home/End move focus and switch the view.
 const key=async k=>{await mod('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:'+JSON.stringify(k)+',bubbles:true}))');await tick();};
 await click('#tab-today');await mod('document.getElementById("tab-today").focus()');
 await key('ArrowRight');
 assert.equal(await mod('document.activeElement.id+":"+document.getElementById("view-practice").hidden+":"+document.getElementById("tab-today").tabIndex'),'tab-practice:false:-1');
 await key('End');assert.equal(await mod('document.activeElement.id'),'tab-notebook');
 await key('Home');assert.equal(await mod('document.activeElement.id'),'tab-today');
 await key('ArrowLeft');assert.equal(await mod('document.activeElement.id+":"+document.getElementById("view-notebook").hidden'),'tab-notebook:false');
 // Dark theme from the host event, then a 360px wide window.
 await host('window.fixture.emit("theme",{theme:"dark",tokens:{}})');
 await wait('document.documentElement.dataset.theme==="dark"');
 await click('#tab-practice');
 assert.equal(await mod('document.querySelector("#modes input[value=text]").checked'),true,'text roleplay is the default');
 assert.equal(await mod('document.querySelector("#modes input[value=\\\\"gpt-live\\\\"]").disabled'),true);
 await shot('practice-dark');
 // Picking a radio updates it in place, so focus stays on it.
 await mod('window.r5=[...document.querySelectorAll("#durations input")].find(i=>i.value==="5");window.r5.focus();window.r5.click()');
 await tick();
 assert.equal(await mod('window.r5.isConnected&&window.r5.checked&&document.activeElement===window.r5'),true,'the picked radio keeps focus');
 // Write: an unpolished draft is dirty; a reply without a rewrite hides Insert and Listen.
 await click('[data-action="practice"][data-practice="write"]');
 await mod('{const d=document.getElementById("draft");d.value="I want ask a question.";d.dispatchEvent(new Event("input",{bubbles:true}))}');
 await wait('window.fixture.calls.filter(c=>c[0]==="ui.setDirty").length===3',host);
 await click('#polish');
 await wait('!document.getElementById("write-result").hidden');
 assert.equal(await mod('document.getElementById("rewrite-actions").hidden'),true,'no Insert or Listen without a rewrite');
 assert.equal(await mod('document.querySelectorAll("#suggestions li").length'),1);
 await wait('window.fixture.calls.filter(c=>c[0]==="ui.setDirty").length===4',host);
 assert.equal(await dirty(),'true,false,true,false','a polished draft is no longer dirty');
 // Speak: the reply box clears on send, keeps text typed while waiting, and turns past 40 keep rendering.
 await click('[data-action="practice"][data-practice="speak"]');
 await click('#start-speak');
 await wait('!document.getElementById("speak-live").hidden');
 for(let i=1;i<=22;i++){
  assert.equal(await mod('(()=>{const r=document.getElementById("reply");r.value="line '+i+'";document.getElementById("send").click();const cleared=r.value==="";r.value="typing ahead";return cleared})()'),true,'the box clears as soon as the turn is sent');
  await wait('!document.getElementById("send").disabled');
  assert.equal(await mod('document.getElementById("reply").value'),'typing ahead','a reply never wipes what you typed meanwhile');
 }
 assert.equal(await mod('document.querySelectorAll("#turns li").length'),40);
 assert.equal(await mod('document.querySelector("#turns li:nth-last-child(2)").textContent.includes("line 22")'),true,'turns past 40 keep rendering');
 await mod('document.getElementById("reply").value=""');
 win.setSize(360,760);await tick();
 assert.equal(await mod('document.documentElement.scrollWidth<=innerWidth+1'),true,'no horizontal scroll at 360px');
 await shot('practice-dark-360');
 // An 80-character pick wraps inside its row at 360px.
 await click('#tab-notebook');await click('#pull');
 await wait('document.querySelectorAll("#pull-list label").length===1');
 assert.equal(await mod('(()=>{const l=document.querySelector("#pull-list label");return document.documentElement.scrollWidth<=innerWidth+1&&l.scrollWidth<=l.clientWidth+1})()'),true,'80-character pick fits at 360px');
 assert.equal(await host('window.fixture.calls.some(c=>c[0]==="composer.insert"||c[0]==="voice.start")'),false,'no draft or microphone without a click');
 assert.deepEqual(await host('window.fixture.errors'),[]);
 assert.equal(remote,0);
 console.log('PASS english-coach renderer');
}catch(error){console.error(error);process.exitCode=1;}finally{win?.destroy();app.exit(process.exitCode||0);}});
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
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const code = await Promise.race([
          new Promise<number | null>((done, reject) => {
            child.once('error', reject);
            child.once('exit', done);
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              child.kill();
              reject(new Error(`Offscreen renderer timed out: ${output}`));
            }, 75000);
          }),
        ]);
        assert.equal(code, 0, output);
        assert.match(output, /PASS english-coach renderer/);
      } finally {
        clearTimeout(timer);
        await endChild(child);
      }
    } finally {
      assert.equal(dirname(resolve(fixture)).toLowerCase(), resolve(tmpdir()).toLowerCase());
      await rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    }
  },
);
