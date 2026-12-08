import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
import { electronArgs } from './helpers/electron-app.cjs';

// Offscreen only (show:false, offscreen:true), English interface, light and dark: the Group chat mode row, its chip
// and audience tag, the member picker and a group message's replies in the chat. GROUP_CHAT_SHOTS picks the folder.
test('group chat renders offscreen: mode row, chip, member picker and member replies', { timeout: 90000 }, async () => {
  const root = process.cwd();
  const fixture = await mkdtemp(join(tmpdir(), 'pugport-group-chat-ui-'));
  const shots = resolve(process.env.GROUP_CHAT_SHOTS ?? 'artifacts/group-chat');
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
import '@fontsource-variable/inter';import '@fontsource-variable/noto-sans-sc';import '@fontsource-variable/jetbrains-mono';
import './src/ui/studio.css';import './src/ui/composer.css';
import{ModeChip,ModeMenu}from'./src/ui/ComposerControls';
import{ConversationHistory}from'./src/ui/Workspace';
import{GroupMembersPopover,groupDraftAudience,groupMembersLabel}from'./src/ui/GroupChat';
import{mentionItems}from'./src/ui/Mentions';
import{builtinAgentPresets}from'./src/shared/agent-presets';
import{startInterfaceLanguage}from'./src/ui/i18n';
window.fixture={saved:[]};
const targets=[{id:'claude-a',provider:'claude',label:'Claude · 本机',command:'unused',environment:'native',enabled:true},{id:'codex-b',provider:'codex',label:'Codex B',command:'unused',environment:'native',enabled:true}];
const group={members:[{kind:'role',id:'code-review',name:'代码审查'},{kind:'executor',id:'codex-b',name:'Codex B'}],replyMode:{kind:'all'}};
const stamp='2026-12-04T10:00:00.000Z';const later=(s)=>new Date(Date.parse(stamp)+s*1000).toISOString();
const input={content:'Make the parser errors clearer',mode:'auto',permissionMode:'read-only',executionPolicy:'cli-first',workMode:'group',group:{members:group.members,audience:['role:code-review','executor:codex-b']}};
const task=(id,extra)=>({id,conversationId:'c',projectId:'p',userMessageId:'u-'+id,status:'completed',phase:'summarize',plan:[],runIds:[],createdAt:stamp,updatedAt:stamp,input,originalIntent:{},continuation:{originalRequest:'',supplements:[]},...extra});
const root=task('root',{finalMessageId:'notice'});
const member=(id,key,label,at,from)=>task(id,{createdAt:later(at),input:{...input,group:undefined},delegation:{parentId:'root',role:'scout',requestId:id,agent:{label,...(key.startsWith('role')?{presetId:'code-review'}:{runtimeId:'codex-b',provider:'codex'})},groupTurn:{member:key,...(from?{from}:{})}},finalMessageId:'a-'+id});
const workflows=[root,member('w1','role:code-review','代码审查',1),member('w2','executor:codex-b','Codex B',2),member('w3','role:code-review','代码审查',3,'executor:codex-b'),{...member('w4','executor:codex-b','Codex B',4,'role:code-review'),status:'running',finalMessageId:undefined},{...member('w5','role:code-review','代码审查',5),status:'waiting-resource',finalMessageId:undefined,scheduling:{reason:'正在用 Homebrew 启动 oMLX，最多等 120 秒…'}}];
workflows[1].agentPreset=builtinAgentPresets.find(p=>p.id==='code-review');workflows[3].agentPreset=workflows[1].agentPreset;
const said=(id,role,content,workflowId,at,extra)=>({id,conversationId:'c',role,content,workflowId,createdAt:later(at),...extra});
const messages=[said('u-root','user','Make the parser errors clearer','root',0),
 said('u-w1','user','(task)','w1',1),said('a-w1','assistant','The messages name the token but not the line. I would add the line and column.','w1',5),
 said('u-w2','user','(task)','w2',2),said('a-w2','assistant','Drafted a new error format with line and column. @代码审查 please check the edge cases.','w2',8),
 said('u-w3','user','(task)','w3',9),said('a-w3','assistant','Edge cases look fine; an empty file still needs a message. @Codex B can you add it?','w3',12),
 said('u-w4','user','(task)','w4',13),said('u-w5','user','(task)','w5',14),
 said('notice','assistant','群聊：收到 3 个回复。','root',12,{systemNotice:{text:'群聊：收到 3 个回复。'},replyIdentity:{kind:'system',automatic:true,runs:[]}})];
const state={runs:[],workflows,targets,runtimes:[],settings:{}};
function Composer({open,draft=''}){const label=groupMembersLabel(group);const audience=groupDraftAudience(group,[],draft);
 return <div className="composer-anchor" style={{width:620,margin:'540px 24px 24px',position:'relative'}}>
 {open==='menu'&&<ModeMenu mode="group" onPick={()=>{}} members={label&&<span translate="no">{label}</span>} onChooseMembers={()=>{}}/>}
 {open==='members'&&<GroupMembersPopover choices={mentionItems(builtinAgentPresets,targets)} group={group} onSave={value=>window.fixture.saved.push(value)}/>}
 <div className="conversation-composer"><textarea rows={2} placeholder="Message PugPort" defaultValue={draft}/>
 <div className="composer-bottom"><div className="composer-controls"><button type="button" className="composer-plus" aria-label="添加和更多"><Plus size={17}/></button>
 <ModeChip mode="group" open={open==='menu'} onToggle={()=>{}} onClear={()=>{}} detail={'2 members'}/>
 <span className={'composer-tag group-audience'+(audience.blocked?' blocked':'')} role="status" translate="no">{audience.text}</span></div>
 <div className="composer-submit-actions"><button type="button" className="send-button" aria-label="发送"><ArrowUp size={16}/></button></div></div></div></div>;}
function Fixture(){const[scene,setScene]=useState('menu');window.fixture.scene=setScene;
 if(scene==='menu')return <Composer open="menu"/>;
 if(scene==='chip')return <Composer open={false}/>;
 if(scene==='members')return <Composer open="members"/>;
 return <div className="conversation-history" style={{width:760,padding:24}}><ConversationHistory messages={messages} workflows={workflows} state={state} api={async()=>({})} notify={()=>{}} onInspect={()=>{}}/></div>;}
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
 win=new BrowserWindow({show:false,width:1120,height:900,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,offscreen:true,backgroundThrottling:false}});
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
 await ready('!!document.querySelector(".composer-mode-menu")');await evaluate('document.fonts.ready');
 assert.deepEqual(await evaluate('[...document.querySelectorAll(".composer-mode-menu [role=menuitemradio]")].map(e=>[e.querySelector("span").textContent,e.getAttribute("aria-checked")])'),[['Normal','false'],['Mods author','false'],['Navigator','false'],['Group chat','true']]);
 assert.equal(await evaluate('document.querySelector(".composer-mode-setting").textContent'),'Members: Code review and Codex B · Change…');
 assert.match(await evaluate('document.querySelector(".composer-mode-menu").textContent'),/each answer your message, see each other's replies and can hand off to one another/);
 await both('group-menu','.composer-mode-menu, .conversation-composer');
 await evaluate('window.fixture.scene("chip")');await ready('!document.querySelector(".composer-mode-menu")');
 assert.equal(await evaluate('document.querySelector(".composer-mode-tag .composer-mode-open").textContent'),'Group chat· 2 members');
 assert.equal(await evaluate('document.querySelector(".group-audience").textContent'),'To everyone (2)');
 await both('group-chip','.conversation-composer');
 await evaluate('window.fixture.scene("members")');await ready('!!document.querySelector(".group-members-popover")');
 const picker=await evaluate('document.querySelector(".group-members-popover").textContent');
 for(const text of ['Pick two to six members','When no member is mentioned','Everyone answers','Only members you mention','One member answers','2 picked, up to 6','Save'])assert.ok(picker.includes(text),text);
 assert.deepEqual(await evaluate('[...document.querySelectorAll(".group-member-row[aria-checked=true] > span")].map(e=>e.textContent)'),['Code review','Codex B']);
 await both('group-members','.group-members-popover, .conversation-composer');
 await evaluate('document.querySelector(".group-reply-mode label:nth-of-type(2) input").click()');await frame();
 await evaluate('document.querySelector(".group-members-actions .button").click()');await frame();
 assert.deepEqual(await evaluate('window.fixture.saved'),[{members:[{kind:'role',id:'code-review'},{kind:'executor',id:'codex-b'}],replyMode:{kind:'mentioned'}}]);
 await evaluate('window.fixture.scene("turns")');await ready('document.querySelectorAll(".group-turn").length===5');
 const turns=await evaluate('[...document.querySelectorAll(".group-turn")].map(e=>e.querySelector(".group-handoff-line")?.textContent??"")');
 assert.deepEqual(turns,['','','Codex B asked Code review to take it from here','Code review asked Codex B to take it from here','']);
 assert.deepEqual(await evaluate('[...document.querySelectorAll(".group-turn-status")].map(e=>e.textContent)'),['Codex B is answering…',"Code review hasn't started answering yet: Starting oMLX with Homebrew, waiting up to 120 s…"]);
 const cards=await evaluate('[...document.querySelectorAll(".group-turn .participant-card")].map(e=>e.textContent)');
 assert.equal(cards.length,3);assert.ok(cards.every(t=>t.includes('Group chat member')),cards.join(' | '));
 assert.ok(!cards.some(t=>t.includes('Subtask')),'no sub-task heading on a member reply');
 assert.match(await evaluate('document.body.textContent'),/Group chat: 3 replies\\./);
 await both('group-turns','.conversation-history');
 console.log('PASS group chat renderer');app.exit(0);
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
      assert.match(output, /PASS group chat renderer/);
    } finally {
      clearTimeout(timeout);
    }
  } finally {
    assert.equal(dirname(resolve(fixture)).toLowerCase(), resolve(tmpdir()).toLowerCase());
    await rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }
});
