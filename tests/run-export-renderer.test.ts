import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import electron from 'electron';
import { offscreenElectronEnv, offscreenRequirePath } from './helpers/offscreen-electron.cjs';
import { electronArgs } from './helpers/electron-app.cjs';

test('offscreen run details export the run and say where the redacted file went', { timeout: 60000 }, async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pugport-run-export-')));
  const artifacts = resolve('artifacts/run-export');
  await mkdir(artifacts, { recursive: true });
  t.after(async () => {
    assert.equal(dirname(directory).toLowerCase(), (await realpath(tmpdir())).toLowerCase());
    assert.ok(basename(directory).startsWith('pugport-run-export-'));
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';
import {RunOutput} from './src/ui/App';
import {NoticeToast} from './src/ui/Studio';
import {startInterfaceLanguage} from './src/ui/i18n';
import './src/ui/studio.css';
localStorage.setItem('comborunner.locale',new URLSearchParams(location.search).get('locale')||'zh-CN');
const stamp='2026-11-30T10:00:00.000Z';
const run={id:'synthetic-run',prompt:'Synthetic task',projectPath:'/synthetic/project',kind:'routine',status:'completed',route:{runtimeId:'fixture',model:'synthetic-model',kind:'routine',reasons:[],warnings:[]},startedAt:stamp,endedAt:stamp,output:'Task done.',events:[{seq:1,type:'tool',at:stamp,data:{tool:'read_file',toolCallId:'call-1'}}]};
const exported='/synthetic/data/exports/synthetic-run.json';
window.calls=[];window.notices=[];window.errors=[];
window.addEventListener('error',event=>window.errors.push(event.message));
const api=async(path,body,method=body===undefined?'GET':'POST')=>{
 window.calls.push({path,body,method});
 if(path==='/api/runs/synthetic-run/export'&&method==='POST')return {path:exported};
 if(path==='/api/reveal'&&method==='POST')return {ok:true};
 throw Error('Unexpected request '+path);
};
function Shell(){
 const [notice,setNotice]=useState();
 return <div className="studio-shell"><div className="studio-main"><main id="main-content" className="management-main"><div className="run-record-layout"><aside className="run-record-browser"/><RunOutput run={run} runtimes={[]} targets={[]} api={api} notify={value=>{window.notices.push(value);setNotice(value);}} onHandoff={()=>{}} initialTab="trajectory" userInput="Synthetic task" finalOutput="Task done."/></div></main></div>{notice&&<NoticeToast notice={notice} onClose={()=>setNotice(undefined)}/>}</div>;
}
void startInterfaceLanguage().then(()=>createRoot(document.getElementById('root')).render(<Shell/>));`,
    },
    bundle: true,
    platform: 'browser',
    outfile: join(directory, 'fixture.js'),
    loader: { '.png': 'dataurl', '.svg': 'dataurl', '.webp': 'dataurl', '.woff2': 'dataurl', '.woff': 'dataurl' },
    tsconfigRaw: { compilerOptions: { jsx: 'react-jsx' } },
  });
  await writeFile(
    join(directory, 'index.html'),
    '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="fixture.css"></head><body><div id="root"></div><script src="fixture.js"></script></body></html>',
  );
  await writeFile(
    join(directory, 'runner.cjs'),
    `require(${JSON.stringify(offscreenRequirePath)});
const {app,BrowserWindow}=require('electron');const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path');
app.setPath('userData',path.join(__dirname,'profile'));app.disableHardwareAcceleration();
const deadline=setTimeout(()=>app.exit(2),50000);
app.whenReady().then(async()=>{let win;try{
 win=new BrowserWindow({show:false,width:1280,height:800,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,offscreen:true,backgroundThrottling:false}});
 const remote=[];win.webContents.session.webRequest.onBeforeRequest((details,cb)=>{const blocked=!details.url.startsWith('file://');if(blocked)remote.push(details.url);cb({cancel:blocked});});
 const read=async code=>{try{return await win.webContents.executeJavaScript(code);}catch(error){throw new Error('Renderer step: '+code,{cause:error});}},frame=()=>read('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
 const button=label=>'[...document.querySelectorAll(".output-tools button,.notice button")].find(b=>b.textContent.trim()==='+JSON.stringify(label)+')';
 const wait=async code=>{for(let n=0;n<60;n++){await frame();if(await read(code))return;}throw new Error('Timed out: '+code);};
 for(const [locale,exportLabel,folderLabel,message] of [['zh-CN','导出执行记录','打开所在文件夹','已导出执行记录，密钥等敏感信息已隐去：'],['en','Export run','Open folder','Run exported with secrets redacted: ']]){
  await win.loadFile(path.join(__dirname,'index.html'),{query:{locale}});
  await wait('!!'+button(exportLabel));
  assert.deepEqual(await read('window.calls'),[]);
  await read(button(exportLabel)+'.click()');
  await wait('!!document.querySelector(".notice")');
  assert.deepEqual(await read('window.calls'),[{path:'/api/runs/synthetic-run/export',body:{},method:'POST'}]);
  assert.equal(await read('document.querySelector(".notice").getAttribute("role")'),'status');
  assert.equal(await read('document.querySelector(".notice > span").textContent'),message+'/synthetic/data/exports/synthetic-run.json');
  await read('Promise.all(document.getAnimations().map(a=>a.finished)).then(()=>true)');await frame();
  await fs.writeFile(path.join(${JSON.stringify(artifacts)},locale+'-export-run.png'),(await win.webContents.capturePage()).toPNG());
  await read(button(folderLabel)+'.click()');
  await wait('window.calls.length===2');
  assert.deepEqual(await read('window.calls[1]'),{path:'/api/reveal',body:{path:'/synthetic/data/exports/synthetic-run.json'},method:'POST'});
  assert.equal(await read('document.querySelector(".notice")'),null);
 }
 assert.deepEqual(await read('window.errors'),[]);assert.deepEqual(remote,[]);
 console.log('PASS: export action in 2 locales, POST to the run export route, path shown, folder opened');
}catch(error){console.error(error.stack||error);app.exitCode=1;}finally{clearTimeout(deadline);if(win)win.destroy();app.exit(app.exitCode||0);}});`,
  );
  const { stdout, stderr } = await promisify(execFile)(
    electron as unknown as string,
    electronArgs(join(directory, 'runner.cjs')),
    { timeout: 55000, windowsHide: true, env: offscreenElectronEnv() },
  );
  assert.match(stdout, /PASS: export action in 2 locales/, stderr);
  assert.doesNotMatch(stderr, /AssertionError/);
});
