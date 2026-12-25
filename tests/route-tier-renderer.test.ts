import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { electronArgs } from './helpers/electron-app.cjs';

test(
  'the composer shows and changes the tier of the next message, and an answer says why it got its own',
  { timeout: 60000 },
  async (t) => {
    const fixture = await realpath(await mkdtemp(join(tmpdir(), 'pugport-route-tier-')));
    const artifacts = resolve('artifacts/route-tier');
    await mkdir(artifacts, { recursive: true });
    t.after(async () => {
      assert.equal(dirname(fixture).toLowerCase(), (await realpath(tmpdir())).toLowerCase());
      assert.ok(basename(fixture).startsWith('pugport-route-tier-'));
      await rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    await writeFile(
      join(fixture, 'index.html'),
      '<!doctype html><html data-theme="light"><meta charset="utf-8"><link rel="stylesheet" href="fixture.css"><style>*,*::before,*::after{transition:none!important;animation:none!important}</style><body><div id="root"></div><script src="fixture.js"></script></body></html>',
    );
    // The app's own style sheets, in its own order.
    const styles = [...(await readFile('src/ui/main.tsx', 'utf8')).matchAll(/^import '(.+)';$/gm)]
      .map(([, path]) => `import '${path!.startsWith('./') ? `./src/ui/${path!.slice(2)}` : path}';`)
      .join('\n');
    await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: String.raw`
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ConversationWorkspace} from './src/ui/Workspace';
import {ComposerSession} from './src/ui/composer-session';
import {applyInterfaceLocale} from './src/ui/i18n';
${styles}
const stamp='2026-12-25T12:00:00Z',later='2026-12-25T12:00:42Z';
const project={id:'project',name:'Synthetic project',path:'C:/Synthetic',scope:'project',createdAt:stamp,updatedAt:stamp};
const conversation={id:'chat',projectId:project.id,title:'Tier fixture',createdAt:stamp,updatedAt:stamp};
const models=[{id:'gpt-small',label:'gpt-small',efforts:['low','high']},{id:'gpt-large',label:'gpt-large',efforts:['low','high']}];
const target={id:'codex-cli',label:'Codex',enabled:true,provider:'openai',harness:'codex',kind:'cli',models};
const run={id:'run',workflowId:'flow',conversationId:'chat',status:'completed',startedAt:stamp,endedAt:later,output:'',prompt:'',events:[],projectPath:'',kind:'routine',summary:true,storySummary:{stepCount:4,toolCallCount:3,failedStepCount:0,sourceCount:0,artifactCount:1,summaryText:'4 步 · 改了 1 个文件 · 42 秒',compactText:'4 步 · 改了 1 个文件 · 42 秒',durationMs:42000},
 route:{runtimeId:'codex-cli',model:'gpt-large',effort:'medium',kind:'routine',reasons:[],warnings:[],why:{tier:'standard',cause:'judged',signals:['要动手做，不只是回答','一次列出多件事']}}};
const flow={id:'flow',conversationId:'chat',projectId:'project',userMessageId:'ask',finalMessageId:'reply',status:'completed',createdAt:stamp,startedAt:stamp,updatedAt:later,runIds:['run'],input:{content:'把按钮改成蓝色，再补一个测试。'},plan:[]};
const state={app:{name:'Fixture',version:'test',platform:'win32',dataDir:'fixture'},settings:{toolApprovalMode:'auto',executionPolicy:'cli-first'},projects:[project],conversations:[conversation],
 conversationMessages:[{id:'ask',conversationId:'chat',role:'user',content:flow.input.content,workflowId:'flow',createdAt:stamp},{id:'reply',conversationId:'chat',role:'assistant',content:'按钮已改成蓝色，并补了一个检查颜色的测试。',workflowId:'flow',createdAt:later}],
 workflows:[flow],runs:[run],runtimes:[target],targets:[target],approvals:[],plugins:[]};
const session=new ComposerSession();
const f=window.fixture={sent:[],resent:[],previews:[],notices:[],session,state};
const api=async(path,body,method='POST')=>{
 if(path==='/api/route/tier'){f.previews.push(body);if(body.content.includes('拿不准'))return null;if(body.content.includes('翻译'))return{rule:'翻译'};if(body.content.includes('没回音'))return new Promise(()=>{});if(body.tier)return{tier:body.tier,cause:'asked'};return body.content.includes('死锁')?{tier:'strong',cause:'judged',signals:['先查原因']}:body.content.includes('没解决')?{tier:'strong',cause:'again',from:'standard'}:{tier:'standard',cause:'judged',signals:['要动手做，不只是回答']};}
 if(path.endsWith('/resend')){f.resent.push({path,body});return{};}
 if(path==='/api/conversations/chat/messages'&&method!=='GET'){f.sent.push(structuredClone(body));return{message:{id:'sent-'+f.sent.length,clientMessageId:body.clientMessageId,conversationId:'chat',role:'user',content:body.content,createdAt:later}};}
 if(method==='GET')return{conversation,messages:state.conversationMessages,workflows:state.workflows};
 throw Error('Unexpected synthetic write '+path);
};
const root=createRoot(document.getElementById('root'));
const draw=()=>root.render(<main className="workspace-main" style={{height:'100vh'}}><ConversationWorkspace composerSession={session} state={{...state}} project={project} conversation={{...conversation}} api={api} notify={notice=>f.notices.push(notice)} onConversation={()=>{}} onAddProject={()=>{}} onMemory={()=>{}} onInspect={()=>{}} onTrace={()=>{}}/></main>);
f.look=async(locale,theme)=>{document.documentElement.dataset.theme=theme;await applyInterfaceLocale(locale);draw();};
f.set=change=>{change(state,conversation);draw();};
f.look('zh-CN','light');
`,
      },
      bundle: true,
      platform: 'browser',
      outfile: join(fixture, 'fixture.js'),
      loader: { '.png': 'dataurl', '.woff2': 'file' },
    });
    const runner = join(fixture, 'runner.cjs');
    await writeFile(
      runner,
      `
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path');
const{app,BrowserWindow}=require('electron');
app.setPath('userData',path.join(__dirname,'profile'));app.disableHardwareAcceleration();
app.whenReady().then(async()=>{let win;try{
 win=new BrowserWindow({show:false,width:1120,height:760,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,offscreen:true,backgroundThrottling:false}});
 win.webContents.session.webRequest.onBeforeRequest((details,callback)=>callback({cancel:!details.url.startsWith('file://')}));
 await win.loadFile(path.join(__dirname,'index.html'));
 const read=async code=>{try{return await win.webContents.executeJavaScript(code);}catch(error){throw Error('Renderer step: '+code,{cause:error});}};
 const frame=()=>read('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
 const wait=async code=>{for(const end=Date.now()+8000;Date.now()<end;){if(await read(code))return;await frame();}throw Error('Not ready: '+code+' in '+await read('document.querySelector(".conversation-composer").innerText'));};
 const type=async value=>{await read('(()=>{const e=document.querySelector("#conversation-input");e.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(e,'+JSON.stringify(value)+');e.dispatchEvent(new Event("input",{bubbles:true}));})()');await frame();};
 const key=async(name,extra={})=>{const kept=await read('document.querySelector("#conversation-input").dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,cancelable:true,key:'+JSON.stringify(name)+',...'+JSON.stringify(extra)+'}))');await frame();return !kept;};
 const up=()=>read('!document.querySelector("#conversation-input").dispatchEvent(new KeyboardEvent("keyup",{bubbles:true,cancelable:true,key:"Alt"}))');
 const label=()=>read('document.querySelector(".composer-route").innerText.replace(/\\\\s+/g," ").trim().replace("项目默认 · ","")');
 const send=async()=>{const n=await read('window.fixture.sent.length');await read('document.querySelector("button[aria-label=发送消息]").click()');await wait('window.fixture.sent.length>'+n);return read('window.fixture.sent.at(-1)');};
 const pick=async text=>{await read('[...document.querySelectorAll(".tier-picker [role=radio]")].find(e=>e.textContent==='+JSON.stringify(text)+').click()');await frame();};
 const options=async open=>{if(await read('!!document.querySelector(".route-popover")')!==open)await read('document.querySelector(".composer-route").click()');await frame();};
 const shot=async name=>{await read('document.fonts.ready');await frame();await fs.writeFile(path.join(${JSON.stringify(artifacts)},name+'.png'),(await win.webContents.capturePage()).toPNG());};
 await wait('!!document.querySelector("#conversation-input")&&!!document.querySelector(".route-why")');

 // Under the answer: the tier with its main reason, next to the story, and a way to ask for a stronger one.
 assert.equal(await read('document.querySelector(".route-why").textContent'),'常规档：要动手做，不只是回答');
 await read('document.querySelector(".ask-stronger").click()');await wait('window.fixture.resent.length===1');
 assert.equal(await read('window.fixture.resent[0].path'),'/api/conversations/chat/messages/ask/resend');assert.equal(await read('window.fixture.resent[0].body.stronger'),true);
 // Nothing stronger to offer: Local redaction with its cloud model named.
 await read('window.fixture.set((state,conversation)=>{conversation.workMode="hybrid";conversation.hybridRoute={cloud:{runtimeId:"codex-cli",model:"gpt-large"},local:{runtimeId:"local"}}})');await wait('!document.querySelector(".ask-stronger")');
 await type('给登录页加一个链接');await key('ArrowUp',{altKey:true});await up();assert.doesNotMatch(await label(),/常规|高能力/);await type('');
 await read('window.fixture.set((state,conversation)=>{delete conversation.workMode;delete conversation.hybridRoute})');await wait('!!document.querySelector(".ask-stronger")');

 // The strongest model can only think longer; after that, in a team's chat or under a rule that names the model, nothing is left.
 const again=()=>read('document.querySelector(".ask-stronger")?.textContent');
 const ran=async(route,input='{}')=>{await read('window.fixture.set(state=>{state.runs=[{...state.runs[0],route:{...state.runs[0].route,effort:"medium",...'+JSON.stringify(route)+'}}];state.workflows=[{...state.workflows[0],input:{content:state.workflows[0].input.content,...'+input+'}}]})');await frame();return again();};
 const own={tier:'standard',cause:'judged',signals:['要动手做，不只是回答','一次列出多件事']},top={tier:'strong',cause:'judged'};
 assert.equal(await ran({why:top,effort:'high'}),'多想一会儿再做');assert.equal(await ran({why:{...top,ran:'standard'},effort:'xhigh'}),'换更强的重做');
 assert.equal(await ran({why:top,effort:'xhigh'}),undefined);assert.equal(await ran({why:{...top,from:'strong'}}),undefined);
 assert.equal(await ran({why:null,routeRule:{id:'r',label:'翻译',index:0,strict:true,derived:true}}),undefined);
 assert.equal(await ran({why:null,routeRule:{id:'r',label:'翻译',index:0,strict:false,derived:true}}),'换更强的重做');
 // A model the user named says no reason, so its own tier is kept with the route.
 assert.equal(await ran({why:null,routeRule:null,fixedTier:'strong',effort:'high'}),'多想一会儿再做');assert.equal(await ran({why:null,routeRule:null,fixedTier:'strong',effort:'xhigh'}),undefined);
 assert.equal(await ran({why:null,routeRule:null,fixedTier:'light'}),'换更强的重做');
 assert.equal(await ran({why:own,routeRule:null,fixedTier:null},'{swarm:true}'),undefined);assert.equal(await ran({why:own}),'换更强的重做');

 // What the reasons look like, in both languages, both themes and a narrow window.
 const whys={raised:{tier:'strong',cause:'again',from:'standard'},moved:{tier:'standard',cause:'judged',signals:['描述很长'],moved:'quota'},short:{tier:'strong',cause:'judged',signals:['描述很长'],ran:'standard',moved:'failing'},kept:{tier:'strong',cause:'kept',from:'standard'}};
 for(const [name,why] of Object.entries(whys)){await read('window.fixture.set(state=>{state.runs=[{...state.runs[0],route:{...state.runs[0].route,why:'+JSON.stringify(why)+'}}]})');
  await type('还是没解决，表格还在抖。');await wait('document.querySelector(".tier-note")?.textContent.includes("高能力")');
  for(const [locale,theme,width] of [['zh-CN','light',1120],['zh-CN','dark',560],['en','light',560],['en','dark',1120],['fr','light',560]]){
   win.setSize(width,760);await read('window.fixture.look('+JSON.stringify(locale)+','+JSON.stringify(theme)+')');await new Promise(done=>setTimeout(done,120));await frame();
   if(locale!=='zh-CN')assert.doesNotMatch(await read('document.querySelector(".reply-route").innerText+document.querySelector(".composer-route").innerText'),/[\\u3400-\\u9fff]/,name+' in '+locale);
   assert.ok(await read('document.documentElement.scrollWidth<=innerWidth'),name+' fits '+width);
   await shot(name+'-'+locale+'-'+theme+'-'+width);
  }
  win.setSize(1120,760);await read('window.fixture.look("zh-CN","light")');
 }
 assert.equal(await read('document.querySelector(".route-why").textContent'),'留在原来的模型：换一个要重读整段对话');
 assert.equal(await read('document.querySelector(".route-why").dataset.raised'),undefined,'staying is no step up');
 await type('');await read('window.fixture.previews.length=0');

 // While typing: the tier appears on the button once the user pauses, with the reason as its tooltip.
 assert.equal(await label(),'自动');
 await type('给登录页加一个');await type('给登录页加一个忘记密码的链接。');await wait('!!document.querySelector(".composer-route .tier-note")');
 assert.equal(await label(),'自动 · 常规');assert.equal(await read('document.querySelector(".composer-route").title'),'常规档：要动手做，不只是回答');
 assert.deepEqual(await read('window.fixture.previews'),[{content:'给登录页加一个忘记密码的链接。',conversationId:'chat',projectId:'project',files:false,quotes:false,writes:true,runtimeId:undefined,tier:undefined}],'one question per pause');

 // The keys change the next message only, stop at the top, and are free again at the judged tier.
 assert.equal(await key('ArrowUp'),false,'a plain arrow still moves the caret');
 assert.equal(await key('ArrowUp',{altKey:true,isComposing:true}),false,'keys inside an input method are left alone');
 assert.equal(await label(),'自动 · 常规');
 assert.equal(await up(),false);
 assert.equal(await key('ArrowUp',{altKey:true}),true);assert.equal(await up(),true,'the window menu does not open');assert.equal(await up(),false);
 assert.equal(await label(),'自动 · 高能力（仅下一条）');
 await key('ArrowUp',{altKey:true});assert.equal(await label(),'自动 · 高能力（仅下一条）');
 await key('ArrowDown',{altKey:true});assert.equal(await label(),'自动 · 常规');
 await key('ArrowDown',{altKey:true});assert.equal(await label(),'自动 · 轻量（仅下一条）');
 assert.equal((await send()).tier,'light');
 await type('再看看边距。');await wait('document.querySelector(".composer-route .tier-note")?.textContent===" · 常规"');
 assert.equal((await send()).tier,undefined,'the next message is judged again');

 // The options: one message, or the whole chat.
 await type('服务每周会死锁一次，帮我查。');await wait('document.querySelector(".composer-route").innerText.includes("高能力")');
 await options(true);await shot('options-automatic');
 assert.equal(await read('document.querySelector(".tier-picker [aria-checked=true]").textContent'),'自动');
 await pick('轻量');assert.equal(await label(),'自动 · 轻量（仅下一条）');
 await read('document.querySelector(".tier-picker input[type=checkbox]").click()');await frame();
 assert.equal(await label(),'自动 · 轻量');
 for(const theme of ['light','dark']){await read('window.fixture.look("zh-CN",'+JSON.stringify(theme)+')');await shot('options-'+theme);}
 await options(false);const lasting=await send();assert.equal(lasting.tier,'light');assert.equal(lasting.tierFromChat,true);
 await type('下一条');await frame();assert.equal(await label(),'自动 · 轻量');assert.equal((await send()).tier,'light');
 // Another tier for one message leaves the chat's own tier alone; the keys work in the options too.
 await type('这一条难一点');await key('ArrowUp',{altKey:true});assert.equal(await label(),'自动 · 常规（仅下一条）');
 await options(true);
 await read('(()=>{const e=document.querySelector(".tier-picker [aria-checked=true]");e.focus();e.dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,cancelable:true,key:"ArrowUp",altKey:true}))})()');await frame();
 assert.equal(await label(),'自动 · 高能力（仅下一条）');assert.equal(await read('document.activeElement.textContent'),'高能力','the focus follows the choice');
 // From the control that has the focus when the options open, too, whose own arrows would open a list.
 const press=(type,name)=>read('(()=>{const e=document.activeElement;return !e.dispatchEvent(new KeyboardEvent('+JSON.stringify(type)+',{bubbles:true,cancelable:true,key:'+JSON.stringify(name)+',altKey:true}))})()');
 await read('document.querySelector(".route-popover button").focus()');assert.equal(await press('keydown','ArrowDown'),true);await frame();
 assert.equal(await label(),'自动 · 常规（仅下一条）');assert.equal(await read('document.querySelectorAll("[role=listbox]").length'),0);assert.equal(await press('keyup','Alt'),true);
 await pick('常规');await pick('高能力');await options(false);
 const once=await send();assert.equal(once.tier,'strong');assert.equal(once.tierFromChat,undefined);await type('再下一条');assert.equal(await label(),'自动 · 轻量');
 await options(true);await pick('自动');await options(false);

 // Each step is spoken, back to automatic too, and the button says what it is set to.
 const spoken=()=>read('[...document.querySelectorAll(".composer-submit-actions [role=status]")].map(e=>e.textContent).join("")');
 await type('改一下标题');await wait('!!document.querySelector(".composer-route .tier-note")');
 await key('ArrowUp',{altKey:true});assert.equal(await spoken(),'下一条用高能力档');
 await key('ArrowDown',{altKey:true});assert.equal(await spoken(),'自动');
 assert.match(await read('document.querySelector(".composer-route").getAttribute("aria-describedby").split(" ").map(id=>document.getElementById(id).textContent).join("")'),/自动 · 常规常规档：要动手做，不只是回答$/);

 // No tier is promised when a model will be asked, or when the words join the running task; a tier can still be picked.
 await type('这条拿不准');await wait('window.fixture.previews.at(-1).content==="这条拿不准"');await frame();assert.equal(await label(),'自动');
 await read('window.fixture.set(state=>{state.workflows=[...state.workflows,{...state.workflows[0],id:"busy",status:"running",phase:"execute",userMessageId:"busy-ask",finalMessageId:undefined,runIds:["busy-run"],createdAt:"2026-12-25T12:01:00Z"}];state.runs=[...state.runs,{...state.runs[0],id:"busy-run",workflowId:"busy",status:"running",stepId:"step",endedAt:undefined,steerAvailable:true,toolApprovalMode:"auto"}]})');
 await type('顺便把边框去掉');await new Promise(done=>setTimeout(done,400));await frame();assert.equal(await label(),'自动');
 await key('ArrowUp',{altKey:true});assert.equal(await label(),'自动 · 高能力（仅下一条）');await key('ArrowDown',{altKey:true});assert.equal(await label(),'自动');
 await read('window.fixture.set(state=>{state.workflows=state.workflows.slice(0,1);state.runs=state.runs.slice(0,1)})');

 // How a turn ends can change the tier of what is already typed, so it is judged again.
 const busy='{...state.workflows[0],id:"busy",status:"running",phase:"execute",userMessageId:"busy-ask",finalMessageId:undefined,runIds:["busy-run"],createdAt:"2026-12-25T12:01:00Z"}';
 await read('window.fixture.set(state=>{state.workflows=[...state.workflows,'+busy+'];state.runs=[...state.runs,{...state.runs[0],id:"busy-run",workflowId:"busy",status:"running",stepId:"step",endedAt:undefined,toolApprovalMode:"auto"}]})');
 await type('继续');await wait('window.fixture.previews.at(-1).content==="继续"');const asked=await read('window.fixture.previews.length');
 await read('window.fixture.set(state=>{state.workflows=state.workflows.slice(0,1);state.runs=state.runs.slice(0,1)})');await wait('window.fixture.previews.length>'+asked);

 // An enforced rule names the model: no tier is shown, picked or announced, and the options say why.
 await type('翻译成英文：明天开会。');await wait('document.querySelector(".composer-route").title.includes("强制规则")');assert.equal(await label(),'自动');
 await key('ArrowUp',{altKey:true});await up();assert.equal(await label(),'自动');assert.equal(await spoken(),'自动');
 assert.equal(await read('window.fixture.notices.at(-1).message'),'强制规则“翻译”指定了模型，这条消息不分档位。');
 await options(true);assert.equal(await read('[...document.querySelectorAll(".tier-picker [role=radio]")].every(e=>e.disabled)'),true);
 assert.match(await read('document.querySelector(".tier-picker").textContent'),/强制规则“翻译”指定了模型/);await shot('options-rule');await options(false);

 // The tier of the text before does not stand for as long as an answer hangs.
 await type('服务每周会死锁一次，帮我查。');await wait('document.querySelector(".composer-route").innerText.includes("高能力")');
 await type('没回音');await wait('!document.querySelector(".composer-route .tier-note")');

 // One account called by name still gets a model of the message's tier; a role answers with its own.
 const call=(kind,id,name)=>read('window.fixture.session.changeDraft("conversation:chat",draft=>({...draft,called:'+JSON.stringify([{kind,id,name}])+'}))');
 await type('@Codex 给登录页加一个链接。');await call('executor','codex-cli','Codex');await wait('window.fixture.previews.at(-1).runtimeId==="codex-cli"');await frame();
 assert.match(await label(),/· 常规$/);await key('ArrowUp',{altKey:true});await up();assert.match(await label(),/· 高能力（仅下一条）$/);
 const called=await send();assert.equal(called.runtimeId,'codex-cli');assert.equal(called.tier,'strong');
 await type('@Reviewer 给登录页加一个链接。');await call('role','reviewer','Reviewer');await frame();assert.doesNotMatch(await label(),/常规|高能力/);
 await read('window.fixture.session.changeDraft("conversation:chat",draft=>({...draft,called:undefined}))');

 // In a narrow split view the model button gives way; the send button stays whole and inside.
 await type('服务每周会死锁一次，帮我查。');await wait('document.querySelector(".composer-route").innerText.includes("高能力")');
 for(const width of [260,300,360,420]){
  await read('document.querySelector("main").style.width="'+width+'px"');await frame();
  const box=await read('(()=>{const s=document.querySelector("button[aria-label=发送消息]").getBoundingClientRect(),c=document.querySelector(".conversation-composer").getBoundingClientRect();return{width:s.width,over:s.right-c.right}})()');
  assert.ok(box.width>=28&&box.over<=0,width+' px: '+JSON.stringify(box));
 }
 await read('document.querySelector("main").style.width=""');

 // A search asks no model, so there is no tier to show or to use up.
 await type('/search weather in Paris');await frame();assert.equal(await label(),'自动');
 await key('ArrowUp',{altKey:true});await up();assert.equal(await label(),'自动');

 // No tier where the user named the model, or where a lead answers.
 await read('window.fixture.set((state,conversation)=>{conversation.workMode="navigator"})');await type('随便什么');
 assert.equal(await key('ArrowUp',{altKey:true}),true);assert.equal(await label(),'自动');
 assert.match(await read('window.fixture.notices.at(-1).message'),/这种对话不分档位/);
 await read('window.fixture.set((state,conversation)=>{delete conversation.workMode})');

 console.log('PASS route tier renderer');
}catch(error){console.error(error);process.exitCode=1;}finally{win?.destroy();app.exit(process.exitCode||0);}});
`,
    );
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = await promisify(execFile)(
      createRequire(import.meta.url)('electron') as string,
      electronArgs(runner),
      {
        cwd: process.cwd(),
        env,
        windowsHide: true,
        timeout: 50000,
        maxBuffer: 2 * 1024 * 1024,
      },
    );
    assert.match(result.stdout, /PASS route tier renderer/);
    assert.doesNotMatch(result.stderr, /AssertionError|TypeError|ReferenceError/);
  },
);
