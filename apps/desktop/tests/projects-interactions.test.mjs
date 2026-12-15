import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness } from './control-center-interactions.test.mjs';
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
function fixture() {
  const state = {
    providers: [{ name: 'alpha', models: ['one', 'two'] }],
    globalRouter: { default: 'alpha,one', fallback: { default: ['alpha,two'] }, enableFallback: true },
    projects: [
      { id: 'a', path: '/real/Alpha', revision: 'a1', useGlobal: true, router: {}, takeoverClients: ['claudeCode'] },
      { id: 'b', path: '/real/Beta', revision: 'b1', useGlobal: false, router: { default: 'alpha,two' }, takeoverClients: [] },
    ],
  };
  return state;
}
const byLabel = (h, label) => h.id('projects-body').querySelectorAll('input').find(n => n.getAttribute('aria-label') === label);
const button = (h, text) => h.id('projects-body').querySelectorAll('button').find(n => n.textContent === text);
function toggle(h, label, value) { const n = byLabel(h, label); n.checked = value; n.fire('change'); }
function type(h, label, value) { const n = byLabel(h, label); n.focus(); n.value = value; n.fire('input'); return n; }
function select(h, id) {
  h.id('projects-select').fire('click');
  h.id('projects-options').children.find(option => option.textContent.includes(id === 'a' ? '/Alpha' : '/Beta')).fire('click');
}
async function start(overrides = {}) {
  const state = fixture();
  const h = harness({ projects_snapshot: () => structuredClone(state), ...overrides }); await flush();
  assert.equal(h.calls.some(c => c.cmd === 'projects_snapshot'), false);
  h.id('tab-projects').click(); await flush();
  return { h, state };
}

test('projects interaction: first activation lists real snapshot projects and global preview is readonly', async () => {
  const { h } = await start();
  assert.equal(h.id('projects-select').value, '/real/Alpha');
  h.id('projects-select').fire('focus');
  assert.equal(h.id('projects-options').children.length, 2);
  assert.match(h.id('projects-count').textContent, /2/);
  assert.match(h.id('projects-body').textContent, /\/real\/Alpha/);
  assert.equal(byLabel(h, '默认 目标').disabled, true);
  assert.equal(byLabel(h, '默认 目标').value, 'alpha,one');
  assert.match(h.id('projects-body').textContent, /默认接管 Claude Code/);
  assert.equal(byLabel(h, 'Codex'), undefined);
});

test('project search filters paths, preserves selection on cancel, handles IME and commits only on confirmation', async () => {
  const { h } = await start();
  const picker = h.id('projects-select');
  function search(query) { picker.fire('click'); picker.value = query; picker.fire('input'); }
  search('REAL/bE');
  assert.deepEqual(h.id('projects-options').children.map(n => n.textContent), ['/real/Beta']);
  picker.fire('keydown', { key: 'Enter', isComposing: true });
  assert.match(h.id('projects-body').textContent, /real\/Alpha/);
  picker.fire('keydown', { key: 'Escape' });
  assert.equal(picker.value, '/real/Alpha');
  search('does-not-match'); picker.fire('keydown', { key: 'Enter' });
  assert.equal(h.id('projects-no-match').hidden, false);
  picker.fire('blur'); assert.equal(picker.value, '/real/Alpha');
  picker.fire('focus'); picker.fire('keydown', { key: 'ArrowDown' }); picker.fire('keydown', { key: 'Enter' });
  assert.equal(picker.value, '/real/Beta'); assert.equal(h.id('projects-popup').hidden, true);
});

test('project picker keeps a pressed option through refresh and updates changed results', async () => {
  const { h, state } = await start();
  const picker = h.id('projects-select'), options = h.id('projects-options');
  picker.fire('focus');
  const pressed = options.children[1];
  pressed.fire('mousedown');
  h.id('projects-refresh').fire('click'); await flush();
  assert.ok(options.children[1] === pressed, 'refresh must preserve the pointer target');
  pressed.fire('click');
  assert.equal(picker.value, '/real/Beta');

  picker.fire('focus');
  state.projects.shift(); state.projects[0].path = '/renamed/Beta';
  h.id('projects-refresh').fire('click'); await flush();
  assert.deepEqual(options.children.map(n => n.textContent), ['/renamed/Beta']);
  assert.equal(options.children[0].getAttribute('aria-selected'), 'true');
});

test('project picker Escape cancels only the open search and selects the label for fresh typing', async () => {
  const { h } = await start();
  const picker = h.id('projects-select');
  picker.focus(); picker.fire('focus'); picker.value = 'bet'; picker.fire('input');
  picker.fire('keydown', { key: 'Escape' });
  assert.equal(h.id('projects-popup').hidden, true);
  assert.equal(h.doc.activeElement, picker);
  assert.equal(picker.value, '/real/Alpha');
  assert.deepEqual([picker.selectionStart, picker.selectionEnd], [0, picker.value.length]);
  assert.equal(h.calls.filter(c => c.cmd === 'quota_hide').length, 0);
  picker.fire('keydown', { key: 'Escape' });
  assert.equal(h.calls.filter(c => c.cmd === 'quota_hide').length, 1);
});

test('projects interaction: local-only edits, refresh, focus and switching retain independent route and takeover drafts', async () => {
  const { h } = await start(); toggle(h, '使用全局路由', false);
  const input = type(h, '默认 目标', 'alpha,two'); input.setSelectionRange(3, 3);
  h.focusWindow(); await flush(); h.id('projects-refresh').click(); await flush();
  assert.equal(byLabel(h, '默认 目标').value, 'alpha,two');
  toggle(h, 'Pi', true); select(h, 'b'); type(h, '默认 目标', 'alpha,one'); select(h, 'a');
  assert.equal(byLabel(h, '默认 目标').value, 'alpha,two'); assert.equal(byLabel(h, 'Pi').checked, true);
  assert.equal(h.calls.some(c => ['projects_save', 'projects_takeover'].includes(c.cmd)), false);
  assert.equal(h.id('projects-body').querySelectorAll('.route').length, 7);
});

test('projects interaction: failed save retains draft; late save cannot select another project', async () => {
  let rejectSave;
  const { h } = await start({ projects_save: () => new Promise((_, reject) => { rejectSave = reject; }) });
  toggle(h, '使用全局路由', false); type(h, '默认 目标', 'alpha,two'); button(h, '保存项目路由').click(); await flush(); select(h, 'b');
  rejectSave(new Error('private upstream error')); await flush();
  assert.match(h.id('projects-select').value, /Beta/); assert.doesNotMatch(h.id('projects-msg').textContent, /private|失败/);
  select(h, 'a'); assert.match(h.id('projects-msg').textContent, /操作失败/); assert.equal(byLabel(h, '默认 目标').value, 'alpha,two');
});

test('projects interaction: routing-target diagnostics pass through, even with stale keywords in the target name', async () => {
  // The control service emits fixed-shape diagnostics that echo the target.
  // They must reach the banner verbatim and must NOT be classified as a
  // concurrency-stale error when the echoed name contains stale/revision/修改.
  const cases = [
    'Routing choice "stale-provider,x" is no longer available: provider "stale-provider" is not configured.',
    'Routing choice "alpha,revision-2" is no longer available: provider "alpha" does not list model "revision-2" in its current models.',
    'Routing choice "alpha,修改版" is no longer available: provider "alpha" does not list model "修改版" in its current models.',
  ];
  for (const message of cases) {
    let rejectSave;
    const { h } = await start({ projects_save: () => new Promise((_, reject) => { rejectSave = reject; }) });
    toggle(h, '使用全局路由', false); type(h, '默认 目标', 'alpha,two'); button(h, '保存项目路由').click(); await flush();
    rejectSave(new Error(message)); await flush();
    const banner = h.id('projects-msg').textContent;
    assert.ok(banner.includes(message), `diagnostic must pass through verbatim: ${banner}`);
    assert.doesNotMatch(banner, /项目配置已被其他程序修改/, 'must not be mislabeled as concurrency-stale');
    assert.doesNotMatch(banner, /操作失败，请检查服务状态/, 'must not fall back to the generic banner');
    assert.equal(byLabel(h, '默认 目标').value, 'alpha,two', 'draft retained');
  }
  // A genuine stale error still maps to the stale message; other failures keep
  // the safe generic banner (no upstream detail leaks).
  for (const [message, expected] of [
    ['Project draft is stale; refresh the panel and retry', /项目配置已被其他程序修改/],
    ['private upstream error', /操作失败，请检查服务状态/],
    ['xx Routing choice "a,b" is no longer available: lookalike', /操作失败，请检查服务状态/],
  ]) {
    let rejectSave;
    const { h } = await start({ projects_save: () => new Promise((_, reject) => { rejectSave = reject; }) });
    toggle(h, '使用全局路由', false); type(h, '默认 目标', 'alpha,two'); button(h, '保存项目路由').click(); await flush();
    rejectSave(new Error(message)); await flush();
    assert.match(h.id('projects-msg').textContent, expected);
    assert.doesNotMatch(h.id('projects-msg').textContent, /private upstream/);
  }
});

test('external web takeover changes appear on focus, tab re-entry and refresh all', async () => {
  const { h, state } = await start();
  const pi = () => byLabel(h, 'Pi').checked;
  const external = enabled => { state.projects[0].takeoverClients = enabled ? ['claudeCode', 'pi'] : ['claudeCode']; };
  assert.equal(pi(), false);
  // A draft that the operator returned to its original state is clean.
  toggle(h, 'Pi', true); toggle(h, 'Pi', false);
  external(true); h.focusWindow(); await flush(); assert.equal(pi(), true);
  h.id('tab-routing').click(); external(false); h.id('tab-projects').click(); await flush(); assert.equal(pi(), false);
  external(true); h.id('refresh-all').click(); await flush(); assert.equal(pi(), true);
  assert.equal(h.calls.filter(c => ['projects_takeover', 'projects_save'].includes(c.cmd)).length, 0);
});

test('external takeover changes appear alongside a dirty route draft and preserve the conflict warning', async () => {
  const { h, state } = await start();
  toggle(h, '使用全局路由', false); type(h, '默认 目标', 'alpha,two');
  state.projects[0].takeoverClients.push('pi'); state.projects[0].revision = 'a2';
  h.focusWindow(); await flush();
  assert.equal(byLabel(h, 'Pi').checked, true);
  assert.equal(byLabel(h, '默认 目标').value, 'alpha,two');
  assert.match(h.id('projects-msg').textContent, /外部更新/);
});

test('projects interaction: restore global and takeover each require their explicit action', async () => {
  const state = fixture();
  const { h } = await start({
    projects_save: args => {
      const p = state.projects.find(p => p.id === args.change.id); Object.assign(p, args.change, { revision: 'saved' }); return structuredClone(state);
    },
    projects_takeover: args => {
      const p = state.projects.find(p => p.id === args.id); p.takeoverClients = args.clients; p.revision = 'clients'; return structuredClone(state);
    },
  });
  select(h, 'b'); toggle(h, '使用全局路由', true);
  assert.equal(h.calls.filter(c => c.cmd === 'projects_save').length, 0);
  button(h, '保存项目路由').click(); await flush();
  assert.equal(JSON.stringify(h.calls.find(c => c.cmd === 'projects_save').args.change.router), '{}');
  toggle(h, 'Pi', true); assert.equal(h.calls.filter(c => c.cmd === 'projects_takeover').length, 0);
  button(h, '应用所选客户端').click(); await flush();
  assert.equal(h.calls.find(c => c.cmd === 'projects_takeover').args.id, 'b');
});

test('project refresh preserves an open model search and updates its matches', async () => {
  const state = fixture(); let pending, reads = 0;
  const { h } = await start({ projects_snapshot: () => ++reads === 1 ? structuredClone(state) : new Promise(resolve => { pending = resolve; }) });
  toggle(h, '使用全局路由', false);
  h.id('projects-refresh').click(); await flush();
  const field = byLabel(h, '默认 目标'); field.click();
  const wrapper = field.parentNode, search = wrapper.querySelector('.model-picker-panel').querySelector('input');
  search.value = 'ALPHA'; search.fire('input');
  state.providers[0].models = ['three']; pending(structuredClone(state)); await flush();
  assert.equal(byLabel(h, '默认 目标'), field);
  assert.equal(h.doc.activeElement, search);
  assert.equal(search.value, 'ALPHA');
  assert.deepEqual(wrapper.querySelectorAll('.model-picker-option').map(n => n.textContent), ['alpha,three']);
});

test('project routes keep disabled providers in preview, custom targets and reordered fallbacks', async () => {
  const state = fixture();
  const beta = { name: 'beta', enabled: false, models: ['three', 'four'] };
  state.providers.push(beta);
  state.globalRouter.default = 'beta,three';
  const { h } = await start({
    projects_snapshot: () => structuredClone(state),
    projects_save: ({ change }) => {
      Object.assign(state.projects[0], { router: change.router, useGlobal: false, revision: 'a2' });
      return structuredClone(state);
    },
  });
  const hint = () => byLabel(h, '默认 目标').parentNode.querySelector('.route-disabled-hint');
  assert.match(hint().textContent, /已禁用.*跳过/);
  toggle(h, '使用全局路由', false);
  function choose(label, value) {
    const field = byLabel(h, label); field.click();
    const option = field.parentNode.querySelectorAll('.model-picker-option').find(o => o.textContent.startsWith(value));
    assert.match(option.textContent, /已禁用.*跳过/);
    option.click();
    assert.equal(field.value, value);
  }
  choose('默认 目标', 'beta,four');
  choose('默认 添加回退', 'beta,three');
  byLabel(h, '默认 添加回退').closest('.fallback-add').querySelector('button').click();
  const first = () => h.id('projects-body').querySelector('.route');
  first().querySelectorAll('.fallback-item')[1].querySelector('button').click();
  assert.match(first().querySelector('.fallback-name').textContent, /beta,three.*已禁用.*跳过/);
  button(h, '保存项目路由').click(); await flush();
  const saved = h.calls.find(c => c.cmd === 'projects_save').args.change.router;
  assert.equal(saved.default, 'beta,four');
  assert.deepEqual(Array.from(saved.fallback.default), ['beta,three', 'alpha,two']);
  assert.match(hint().textContent, /已禁用.*跳过/);
  beta.enabled = true; state.projects[0].revision = 'a3';
  h.id('projects-refresh').click(); await flush();
  assert.equal(byLabel(h, '默认 目标').value, 'beta,four');
  assert.ok(hint().hidden);
  assert.equal(first().querySelector('.fallback-name').textContent, 'beta,three');
  assert.equal(h.calls.filter(c => c.cmd === 'projects_save').length, 1);
});

test('projects interaction: fallback ordering, family thresholds and deletion confirmation', async () => {
  const state = fixture();
  const { h } = await start({ projects_delete: args => { state.projects = state.projects.filter(p => p.id !== args.id); return structuredClone(state); } });
  toggle(h, '使用全局路由', false);
  const target = byLabel(h, '默认 添加回退');
  target.click();
  const picker = target.parentNode, search = picker.querySelector('.model-picker-panel').querySelector('input');
  search.value = 'ONE'; search.fire('input');
  assert.deepEqual(picker.querySelectorAll('.model-picker-option').map(n => n.textContent), ['alpha,one']);
  picker.querySelector('.model-picker-option').click();
  target.closest('.fallback-add').querySelector('button').click();
  let first = h.id('projects-body').querySelector('.route');
  first.querySelectorAll('.fallback-item')[1].querySelector('button').click();
  first = h.id('projects-body').querySelector('.route'); assert.match(first.querySelector('.fallback-item').textContent, /alpha,one/);
  assert.ok(byLabel(h, '后台 目标'));
  button(h, 'Opus').click(); button(h, '添加家族配置').click();
  assert.ok(byLabel(h, '默认 目标'));
  assert.equal(byLabel(h, '后台 目标'), undefined);
  type(h, '长上下文阈值', '12345');
  button(h, '项目路由').click(); button(h, 'Opus').click(); assert.equal(byLabel(h, '长上下文阈值').value, '12345');
  button(h, '移除项目配置').click(); assert.match(h.id('projects-body').textContent, /移除 CCR 项目配置，不删除项目文件/);
  assert.equal(h.calls.some(c => c.cmd === 'projects_delete'), false); button(h, '取消').click();
  button(h, '移除项目配置').click(); button(h, '确认移除').click(); await flush();
  assert.equal(h.calls.filter(c => c.cmd === 'projects_delete').length, 1);
  assert.match(h.id('projects-select').value, /Beta/);
});

test('projects interaction: global preview locks carry an editable hint, custom routes stay clean', async () => {
  const { h } = await start();
  select(h, 'a'); await flush();
  const locked = byLabel(h, '默认 目标');
  assert.equal(locked.disabled, true);
  assert.match(locked.title, /使用全局路由/);
  assert.match(h.id('projects-body').querySelectorAll('.fallback-item')[0].querySelectorAll('button')[0].title, /使用全局路由/);
  const lockedButtons = h.id('projects-body').querySelectorAll('button').filter(b => b.disabled && (b.textContent === '移除别名' || b.textContent === '添加家族配置'));
  for (const b of lockedButtons) assert.match(b.title, /使用全局路由/, b.textContent);
  select(h, 'b'); await flush();
  const editable = byLabel(h, '默认 目标');
  assert.equal(editable.disabled, false);
  assert.equal(editable.title || '', '');
});
