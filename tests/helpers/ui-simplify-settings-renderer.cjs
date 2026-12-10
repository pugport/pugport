const assert = require('node:assert/strict');

module.exports = async ({ win, evaluate, frame, click, category, fits, screenshot, english }) => {
  await evaluate(`window.fixture.state.settings.maxConcurrentRuns=0;window.broadcast();window.english()`);
  await frame();
  const openCategory = async (id) => {
    if (
      await evaluate(
        "!!document.querySelector('.settings-back') && document.querySelector('.settings-back').getClientRects().length>0",
      )
    )
      await click('.settings-back');
    await category(id);
  };
  const combobox = (label) => `[role=combobox][aria-label=${JSON.stringify(label)}]`;
  const comboValue = (label) => evaluate(`document.querySelector(${JSON.stringify(combobox(label))}).dataset.value`);
  /** Opens a unified Select by its accessible name and clicks one option by its visible label. */
  const pick = async (label, option) => {
    await click(combobox(label));
    assert.equal(
      await evaluate(`document.querySelector(${JSON.stringify(combobox(label))}).getAttribute('aria-expanded')`),
      'true',
    );
    await evaluate(`(()=>{
      const list=document.getElementById(document.querySelector(${JSON.stringify(combobox(label))}).getAttribute('aria-controls'));
      const item=[...list.querySelectorAll('[role=option]')].find(o=>o.textContent.trim()===${JSON.stringify(option)});
      if(!item) throw Error('Missing option '+${JSON.stringify(option)});
      item.click();
    })()`);
    await frame();
    assert.equal(await evaluate("document.querySelector('[role=listbox]')"), null);
  };
  const expandRow = async (title) => {
    await evaluate(
      `[...document.querySelectorAll('.settings-row-expand')].find(b=>b.textContent.trim()===${JSON.stringify(title)}).click()`,
    );
    await frame();
  };
  const advancedGroup = (title) =>
    `[...document.querySelectorAll('details.settings-advanced-group')].find(d=>d.querySelector(':scope>summary').textContent.trim()===${JSON.stringify(title)})`;
  for (const width of [1280, 390]) {
    win.setContentSize(width, 800);
    await frame();
    await evaluate("document.documentElement.dataset.theme='dark'");
    for (const id of ['general', 'personal', 'routing', 'permissions', 'advanced', 'devices']) {
      await openCategory(id);
      await fits();
      const prefix = `dark-${id}-${width}`;
      if (id === 'general') {
        const notify = `[role=radiogroup][aria-label="${english['任务完成通知']}"]`;
        assert.equal(
          await evaluate(`!!document.querySelector('select[aria-label="${english['任务完成通知']}"]')`),
          false,
        );
        assert.deepEqual(
          await evaluate(
            `[...document.querySelectorAll('${notify} [role=radio]')].map(r=>[r.textContent.trim(),r.getAttribute('aria-checked'),r.scrollWidth<=r.clientWidth])`,
          ),
          [
            [english['离开时通知'], 'true', true],
            [english['总是通知'], 'false', true],
            [english['不通知'], 'false', true],
          ],
          'notification segments are in order, default to away-only, and their labels fit',
        );
        assert.equal(
          await evaluate(`!!document.querySelector('[role=radiogroup][aria-label="${english['发送快捷键']}"]')`),
          true,
        );
      }
      if (id === 'personal') {
        assert.equal(
          await evaluate(`document.querySelector('input[aria-label="${english['自动插话']}"]').checked`),
          true,
        );
        assert.equal(
          await evaluate(
            `!!document.querySelector('input[aria-label="${english['显示自动回复的执行器、模型和强度']}"]')`,
          ),
          false,
          'the reply identity switch is no longer offered in Settings',
        );
      }
      if (id === 'routing') {
        assert.equal(
          await evaluate(
            `(()=>{const cards=[...document.querySelectorAll('.goal-picker button')];return new Set(cards.map(c=>c.getBoundingClientRect().height)).size===1})()`,
          ),
          true,
        );
        assert.equal(await evaluate("!!document.querySelector('.routing-profiles-settings')"), false);
        assert.equal(
          await evaluate(
            `!!document.querySelector('[role=radiogroup][aria-label="${english['默认调度方式']}"]').closest('details')`,
          ),
          false,
        );
        assert.equal(await evaluate('document.querySelectorAll(".settings-content select").length'), 0);
      }
      if (id === 'permissions') {
        assert.equal(await evaluate("document.querySelectorAll('#settings-sandbox select').length"), 0);
        assert.equal(
          await evaluate(
            "document.querySelector('#settings-sandbox .settings-row-expand').getAttribute('aria-expanded')",
          ),
          'false',
        );
        assert.equal(await evaluate("document.querySelector('#settings-sandbox .settings-row-details').hidden"), true);
        assert.equal(await evaluate(`document.querySelectorAll('#settings-laya-sharing h3').length`), 0);
        assert.ok(
          await evaluate(
            "document.querySelector('.settings-content').textContent.includes('PugPort never generates sexual content involving minors.')",
          ),
        );
      }
      if (id === 'advanced') {
        assert.equal(
          await evaluate("[...document.querySelectorAll('details.settings-advanced-group')].some(d=>d.open)"),
          false,
        );
        await evaluate(`${advancedGroup(english['路由与额度策略'])}.querySelector('summary').click()`);
        await evaluate(`${advancedGroup(english['运行环境'])}.querySelector('summary').click()`);
        await frame();
        assert.equal(
          await evaluate("getComputedStyle(document.querySelector('.routing-profiles-settings')).borderTopWidth"),
          '0px',
        );
        assert.equal(
          await evaluate(
            `document.querySelector('[role=radiogroup][aria-label="${english['账号使用顺序']}"]').closest('details.settings-advanced-group')===${advancedGroup(english['路由与额度策略'])}`,
          ),
          true,
        );
        assert.equal(
          await evaluate(`document.querySelector('input[aria-label="${english['默认工作文件夹']}"]').value`),
          'C:/Synthetic',
        );
        assert.equal(
          await evaluate(
            "[...document.querySelectorAll('.settings-row-expand')].find(e=>e.textContent.includes('Concurrent tasks:')).getAttribute('aria-expanded')",
          ),
          'false',
        );
        assert.equal(await comboValue(english['同时运行的任务']), '0');
      }
      if (id === 'devices')
        assert.equal(
          await evaluate("document.querySelector('.settings-content').textContent.includes('write status unknown')"),
          false,
        );
      await screenshot(prefix + '.png');
      if (['general', 'routing', 'advanced'].includes(id)) {
        await evaluate("document.querySelector('.management-main').scrollTop=99999");
        await screenshot(prefix + '-bottom.png');
      }
    }
    await openCategory('personal');
    await evaluate("document.documentElement.dataset.theme='light'");
    await frame();
    assert.equal(await evaluate('document.documentElement.dataset.theme'), 'light');
    await screenshot(`light-personal-${width}.png`);
  }
  win.setContentSize(1280, 800);
  await evaluate(`document.documentElement.dataset.theme='dark';
    window.fixture.state.sandboxStatus={available:true,reason:'ready',message:'Ready',sdkVersion:'1.0.1'};
    window.fixture.state.settings.sandbox={pi:'learn',claude:'off',codex:'enforce'};
    window.broadcast();`);
  await openCategory('permissions');
  await frame();
  assert.equal(await comboValue(english['学习模式']), 'custom');
  await screenshot('dark-permissions-ready.png');
  await pick(english['学习模式'], english['学习模式']);
  assert.deepEqual(await evaluate('window.fixture.state.settings.sandbox'), {
    pi: 'learn',
    claude: 'learn',
    codex: 'enforce',
    grok: 'learn',
    cursor: 'learn',
  });
  assert.equal(await comboValue(english['学习模式']), 'learn');
  await expandRow(english['按执行器设置']);
  await pick('Claude', english['不启用']);
  assert.equal(await comboValue(english['学习模式']), 'learn', 'cancelled native permission change is restored');
  assert.equal(await comboValue('Claude'), 'learn', 'cancelled native permission change is restored');
  await evaluate(
    `window.comboRunnerDesktop.changePermission=async change=>{window.permissionCalls.push(change);Object.assign(window.fixture.state.settings,change.patch);return true;};void 0`,
  );
  await pick('Claude', english['不启用']);
  assert.equal(await comboValue(english['学习模式']), 'custom');
  assert.equal(await comboValue('Claude'), 'off');
  await expandRow(english['查看学习记录']);
  assert.ok(await evaluate("window.permissionCalls.some(c=>c.kind==='settings' && c.patch.sandbox?.claude==='off')"));
  await evaluate("document.querySelector('.management-main').scrollTop=99999");
  await screenshot('dark-permissions-expanded.png');
};
