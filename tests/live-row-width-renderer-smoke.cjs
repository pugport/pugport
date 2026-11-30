// A running command with a long unbroken line must not widen the conversation or push it off center.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { launchStudioFixture, openStudioFixture } = require('./helpers/studio-fixture-app.cjs');
if (!process.versions.electron) launchStudioFixture({ script: __filename, name: 'live-row-width' });
else {
  void openStudioFixture().then(async (studio) => {
    const { app, win, rendererErrors, evaluate, frame, click } = studio;
    try {
      win.setContentSize(1480, 900);
      const detail =
        'Execute `XLSX="/Users/synthetic/Library/Application Support/PugPort/data/attachments/2225d57a-066d-41aa-9c3e-' +
        'a'.repeat(160) +
        '.xlsx"; python3 -c "import zipfile;print(len(zipfile.ZipFile(XLSX).namelist()))"`';
      await evaluate(`(()=>{
        const stamp='2026-11-30T05:00:00.000Z',f=window.fixture;
        const workflow={id:'w1',conversationId:'chat',projectId:'project',userMessageId:'u1',input:{content:'图片为什么看不了？',mode:'chat',permissionMode:'read-only'},status:'running',phase:'execute',activeStepId:'reply',plan:[{id:'reply',title:'Reply',instruction:'',kind:'routine',transport:'auto',dependsOn:[],status:'running',runIds:['r1']}],runIds:['r1'],memoryRevision:0,memoryExcerpt:'',createdAt:stamp,updatedAt:stamp};
        const run={id:'r1',workflowId:'w1',stepId:'reply',prompt:'Synthetic',projectPath:'',kind:'routine',status:'running',route:{runtimeId:'claude',model:'opus',kind:'routine',reasons:[],warnings:[]},startedAt:stamp,output:'',events:[]};
        const message={id:'u1',workflowId:'w1',conversationId:'chat',role:'user',content:'图片为什么看不了？',createdAt:stamp};
        f.state.workflows=[workflow];f.state.runs=[run];f.state.conversationMessages=[message];
        f.state.conversationPresentations={w1:{version:1,workflowId:'w1',needsDetail:false,items:[{key:'g1',kind:'activity-group',runId:'r1',calls:[{key:'c1',category:'command'}],live:{key:'c1',category:'command',detail:${JSON.stringify(detail)}}}]}};
        const original=window.fetch;
        window.fetch=async(url,init)=>url==='/api/conversations/chat'?new Response(JSON.stringify({conversation:f.state.conversations[0],messages:[message],workflows:[workflow],runs:[run]}),{status:200,headers:{'Content-Type':'application/json'}}):original(url,init);
        window.broadcast();
      })()`);
      await frame();
      await click('.conversation-link');
      for (let i = 0; i < 60 && !(await evaluate("!!document.querySelector('.turn-live-detail')")); i++) await frame();
      assert.equal(await evaluate("!!document.querySelector('.turn-live-detail')"), true, 'live command row renders');
      const layout = await evaluate(`(()=>{
        const rect=s=>{const r=document.querySelector(s).getBoundingClientRect();return {left:Math.round(r.left),right:Math.round(r.right),width:Math.round(r.width)};};
        const label=document.querySelector('.turn-group > button > span:not(.turn-live-detail)');
        const scroll=document.querySelector('.conversation-scroll'),view=scroll.getBoundingClientRect();
        return {view:{left:Math.round(view.left),right:Math.round(view.left+scroll.clientWidth)},main:rect('.workspace-main'),list:rect('.message-list'),composer:rect('.conversation-composer-wrap'),
          labelHeight:Math.round(label.getBoundingClientRect().height),rowHeight:Math.round(document.querySelector('.turn-group > button').getBoundingClientRect().height)};
      })()`);
      console.log(JSON.stringify(layout));
      if (process.env.PUGPORT_LIVE_ROW_SHOT)
        await fs.writeFile(process.env.PUGPORT_LIVE_ROW_SHOT, (await win.webContents.capturePage()).toPNG());
      const centered = (box, area) =>
        box.right <= area.right && Math.abs(box.left - area.left - (area.right - box.right)) <= 2;
      assert.ok(layout.view.right <= layout.main.right, 'the conversation is no wider than the window');
      assert.ok(centered(layout.list, layout.view), 'message column stays centered');
      assert.ok(centered(layout.composer, layout.main), 'composer stays centered');
      assert.ok(layout.labelHeight <= layout.rowHeight / 2 + 2, 'activity label stays on one line');
      assert.deepEqual(rendererErrors, []);
      console.log('PASS: a long running command keeps the conversation centered and its label on one line');
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    } finally {
      app.exit(process.exitCode || 0);
    }
  });
}
