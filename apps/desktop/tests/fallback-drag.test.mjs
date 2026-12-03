import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const srcDir = new URL('../src/', import.meta.url);
const readSrc = name => readFileSync(new URL(name, srcDir), 'utf8');
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function loadFallbackDrag() {
  const ctx = { window: undefined };
  ctx.window = ctx;
  vm.runInNewContext(readSrc('fallback-drag.js'), ctx, { filename: 'fallback-drag.js' });
  return ctx.FallbackDrag;
}

class DomNode {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase();
    this.doc = doc;
    this.children = [];
    this.parentNode = null;
    this.attrs = {};
    this.dataset = {};
    this.listeners = {};
    this._text = '';
    this.value = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this._scrollLeft = 0;
    this._scrollTop = 0;
    this.style = {};
    this._rect = null;
    this.classList = {
      toggle: (name, on) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        const next = on === undefined ? !set.has(name) : Boolean(on);
        if (next) set.add(name);
        else set.delete(name);
        this.className = [...set].join(' ');
      },
      contains: name => this.className.split(/\s+/).includes(name),
    };
  }
  get className() { return this.attrs.class || ''; }
  set className(v) { this.attrs.class = v; }
  get offsetParent() {
    let n = this;
    while (n) { if (n.hidden) return null; n = n.parentNode; }
    return { tag: 'BODY' };
  }
  get scrollLeft() { return this._scrollLeft; }
  set scrollLeft(v) { this._scrollLeft = v; }
  get scrollTop() { return this._scrollTop; }
  set scrollTop(v) { this._scrollTop = v; }
  set textContent(v) {
    this._text = String(v ?? '');
    this.children.forEach(c => { c.parentNode = null; });
    this.children = [];
  }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === 'hidden') this.hidden = true;
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
    if (k === 'value') this.value = String(v);
  }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  appendChild(n) { if (n.parentNode) n.remove(); this.children.push(n); n.parentNode = this; return n; }
  insertBefore(n, before) {
    if (n.parentNode) n.remove();
    const i = this.children.indexOf(before);
    if (i < 0) this.children.push(n);
    else this.children.splice(i, 0, n);
    n.parentNode = this;
    return n;
  }
  remove() {
    if (this.parentNode) {
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
    }
    this.parentNode = null;
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener(type, fn) {
    const arr = this.listeners[type];
    if (arr) this.listeners[type] = arr.filter(f => f !== fn);
  }
  fire(type, extra = {}) {
    const e = { target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
    let n = this;
    while (n) {
      for (const fn of [...(n.listeners[type] || [])]) fn(e);
      n = n.parentNode;
    }
  }
  click() { if (!this.disabled) { this.focus(); this.fire('click'); } }
  focus() { this.doc.activeElement = this; }
  setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }
  contains(n) { return n === this || this.children.some(c => c.contains(n)); }
  matches(selector) {
    if (selector.includes(' > ')) {
      const [parent, child] = selector.split(' > ');
      return this.matches(child) && this.parentNode?.matches(parent);
    }
    if (selector.startsWith('.')) return this.className.split(/\s+/).includes(selector.slice(1));
    if (selector.startsWith('[')) return this.getAttribute(selector.slice(1, -1)) !== null;
    return this.tagName === selector.toUpperCase();
  }
  closest(selector) { return this.matches(selector) ? this : this.parentNode?.closest(selector) || null; }
  querySelectorAll(selector) {
    return this.children.flatMap(n => [...(n.matches(selector) ? [n] : []), ...n.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  getBoundingClientRect() {
    if (this._rect) return this._rect;
    if (this.matches('.fallback-item') && this.parentNode) {
      const idx = this.parentNode.children.indexOf(this);
      const baseTop = this.parentNode._rect ? this.parentNode._rect.top : 100;
      return { left: 20, right: 320, top: baseTop + idx * 30, bottom: baseTop + idx * 30 + 28, width: 300, height: 28 };
    }
    if (this.matches('.fallback-list')) {
      const top = this._rect ? this._rect.top : 100;
      const height = Math.max(28, this.children.length * 30);
      return { left: 20, right: 320, top, bottom: top + height, width: 300, height };
    }
    return { left: 0, right: 400, top: 0, bottom: 400, width: 400, height: 400 };
  }
}


function mkList(names, rect) {
  const doc = { activeElement: null };
  const list = new DomNode('ol', doc);
  list._rect = rect;
  list.parentNode = new DomNode('div', doc);
  list.parentNode._rect = rect;
  list.parentNode.appendChild(list);
  for (const name of names) {
    const item = new DomNode('li', doc);
    item.className = 'fallback-item';
    item._rect = null;
    const handle = new DomNode('span', doc);
    handle.className = 'fallback-handle';
    const order = new DomNode('span', doc);
    order.className = 'fallback-order';
    order.textContent = '';
    const label = new DomNode('span', doc);
    label.className = 'fallback-name';
    label.textContent = name;
    item.appendChild(handle); item.appendChild(order); item.appendChild(label);
    list.appendChild(item);
  }
  return list;
}
function mkDoc() {
  const listeners = {};
  return {
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { if (listeners[type]) listeners[type] = listeners[type].filter(f => f !== fn); },
    fire(type, extra = {}) {
      const e = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
      for (const fn of [...(listeners[type] || [])]) fn(e);
      return e;
    },
    elementFromPoint() { return null; },
  };
}
function mkWin() {
  const listeners = {};
  return {
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { if (listeners[type]) listeners[type] = listeners[type].filter(f => f !== fn); },
    fire(type, extra = {}) { for (const fn of [...(listeners[type] || [])]) fn(extra); },
  };
}

function createDragApp(overrides = {}) {
  const html = readSrc('quota.html');
  const scripts = [...html.matchAll(/<script src="([^"]+)" defer><\/script>/g)].map(([, s]) => readSrc(s)).join('\n');
  const docListeners = {};
  const winListeners = {};
  const doc = {
    readyState: 'loading',
    activeElement: null,
    _pointTarget: null,
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { if (docListeners[type]) docListeners[type] = docListeners[type].filter(f => f !== fn); },
    fire(type, extra = {}) {
      const e = typeof extra.preventDefault === 'function' ? extra : { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
      for (const fn of [...(docListeners[type] || [])]) fn(e);
      return e;
    },
    elementFromPoint() { return this._pointTarget; },
    createElement(tag) { return new DomNode(tag, this); },
    createElementNS(_ns, tag) { return this.createElement(tag); },
  };
  const root = doc.createElement('root');
  const stack = [root];
  for (const token of html.matchAll(/<!--[\s\S]*?-->|<![^>]*>|<\/?[a-z][^>]*>|[^<]+/gi)) {
    const t = token[0];
    if (t.startsWith('<!')) continue;
    if (t.startsWith('</')) { stack.pop(); continue; }
    if (t.startsWith('<')) {
      const tag = t.match(/^<([a-z0-9]+)/i)[1];
      const n = doc.createElement(tag);
      for (const a of t.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) if (a[1] !== tag) n.setAttribute(a[1], a[2] ?? '');
      stack.at(-1).appendChild(n);
      if (!t.endsWith('/>') && !['meta', 'link', 'input'].includes(tag)) stack.push(n);
    } else stack.at(-1)._text += t;
  }
  doc.getElementById = id => [root, ...root.querySelectorAll('[id]')].find(n => n.getAttribute('id') === id) || null;
  const calls = [];
  const route = overrides.route || {
    providers: [{ name: 'alpha', models: ['one', 'two', 'three', 'four'] }],
    routes: [
      { scope: 'global', field: 'default', target: 'alpha,one', fallback: ['alpha,one', 'alpha,two', 'alpha,three', 'alpha,four'] },
      { scope: 'global', field: 'background', target: 'alpha,two', fallback: ['alpha,three', 'alpha,four'] },
    ],
    familyRouting: false,
    fallbackEnabled: true,
    revision: '1',
  };
  const projectState = overrides.projects || {
    providers: [{ name: 'alpha', models: ['one', 'two', 'three'] }],
    globalRouter: { default: 'alpha,one', fallback: { default: ['alpha,one', 'alpha,two', 'alpha,three'] }, enableFallback: true },
    projects: [
      { id: 'a', path: '/real/Alpha', revision: 'a1', useGlobal: true, router: {}, takeoverClients: ['claudeCode'] },
      { id: 'b', path: '/real/Beta', revision: 'b1', useGlobal: false, router: { default: 'alpha,one', fallback: { default: ['alpha,one', 'alpha,two', 'alpha,three'] } }, takeoverClients: [] },
    ],
  };
  const responses = {
    quota_snapshot: () => ({ providers: [], online: false, error: null, updatedAt: null }),
    service_snapshot: () => ({ mode: 'external', running: true, message: '' }),
    routing_snapshot: () => structuredClone(route),
    routing_save: args => {
      const c = args.change;
      route.revision = String(+route.revision + 1);
      route.routes = route.routes.filter(r => !(r.scope === c.scope && r.field === c.field));
      route.routes.push({ scope: c.scope, field: c.field, target: c.target, fallback: c.fallback || [] });
      return structuredClone(route);
    },
    projects_snapshot: () => structuredClone(projectState),
    projects_save: args => {
      const p = projectState.projects.find(item => item.id === args.change.id);
      Object.assign(p, args.change, { revision: 'p2' });
      return structuredClone(projectState);
    },
    clients_snapshot: () => ({ clients: [], success: true, message: null }),
    usage_snapshot: () => ({ period: 'today', totalRequests: 0, successCount: 0, errorCount: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCount: 0, byProvider: [], byDay: [], updatedAt: 1 }),
    usage_records: () => ({ period: 'today', page: 1, pageSize: 20, total: 0, records: [] }),
  };
  const win = {
    __TAURI__: {
      window: { getCurrentWindow: () => ({ label: 'main' }) },
      core: { invoke(cmd, args) { calls.push({ cmd, args }); return Promise.resolve().then(() => responses[cmd]?.(args)); } },
    },
    addEventListener(type, fn) { (winListeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { if (winListeners[type]) winListeners[type] = winListeners[type].filter(f => f !== fn); },
    fire(type, extra = {}) {
      const e = typeof extra.preventDefault === 'function' ? extra : { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
      for (const fn of [...(winListeners[type] || [])]) fn(e);
      return e;
    },
  };
  const ctx = {
    document: doc, window: win, location: { search: '?preview=1' },
    URL, TextEncoder, setTimeout, setInterval, clearInterval,
  };
  vm.runInNewContext(scripts, ctx, { filename: 'bundle.js' });
  for (const fn of docListeners.DOMContentLoaded || []) fn();
  return { doc, win, calls, route, projectState, id: id => doc.getElementById(id) };
}

test('FallbackDrag.computeDropTarget: multi-row down/up, same-slot no-op, and out-of-bounds cancel', () => {
  const fd = loadFallbackDrag();
  const rects = [0, 1, 2, 3].map(i => ({ left: 20, right: 320, top: 100 + i * 30, bottom: 128 + i * 30, width: 300, height: 28 }));
  const listRect = { left: 20, right: 320, top: 100, bottom: 218, width: 300, height: 118 };

  // Drag row 0 to bottom edge inside list -> toIndex 3, indicator after row 3
  assert.deepEqual(structuredClone(fd.computeDropTarget(rects, 0, 100, 218, listRect)), { toIndex: 3, indicatorIndex: 3, position: 'after' });
  // Drag row 3 to top edge inside list -> toIndex 0, indicator before row 0
  assert.deepEqual(structuredClone(fd.computeDropTarget(rects, 3, 100, 100, listRect)), { toIndex: 0, indicatorIndex: 0, position: 'before' });
  // Drag row 1 back onto row 1 -> null (no-op)
  assert.equal(fd.computeDropTarget(rects, 1, 100, 144, listRect), null);
  // Drag 1px outside list bounds horizontally or vertically -> null
  assert.equal(fd.computeDropTarget(rects, 0, 19, 180, listRect), null);
  assert.equal(fd.computeDropTarget(rects, 0, 321, 180, listRect), null);
  assert.equal(fd.computeDropTarget(rects, 0, 100, 99, listRect), null);
  assert.equal(fd.computeDropTarget(rects, 0, 100, 219, listRect), null);
  // Single item list -> null
  assert.equal(fd.computeDropTarget([rects[0]], 0, 100, 110, listRect), null);
});

test('routing interaction: pointer drag reorders across multiple rows once on release, supports undo/save, and ignores cancel/cross-list', async () => {
  const h = createDragApp();
  await flush();
  h.id('tab-routing').click();
  await flush();

  const cards = h.id('routing-body').children;
  const card = cards[0];
  const otherCard = cards[1];
  const otherList = otherCard.querySelector('.fallback-list');
  otherList._rect = { left: 20, right: 320, top: 400, bottom: 460, width: 300, height: 60 };

  const names = () => card.querySelectorAll('.fallback-name').map(n => n.textContent);
  const handles = () => card.querySelectorAll('.fallback-handle');
  assert.deepEqual(names(), ['alpha,one', 'alpha,two', 'alpha,three', 'alpha,four']);

  // 1. Drag item 0 down past item 2 (midpoint 174) -> commits once on pointerup
  handles()[0].fire('pointerdown', { button: 0, pointerId: 1, clientX: 30, clientY: 114 });
  h.doc.fire('pointermove', { pointerId: 1, clientX: 30, clientY: 185 });
  assert.deepEqual(names(), ['alpha,one', 'alpha,two', 'alpha,three', 'alpha,four'], 'draft order must not change mid-drag');
  assert.equal(card.querySelectorAll('.fallback-item')[0].classList.contains('is-dragging'), true);
  assert.equal(card.querySelectorAll('.fallback-item')[2].classList.contains('is-drop-after'), true);
  assert.equal(h.calls.some(c => c.cmd === 'routing_save'), false);

  h.doc.fire('pointerup', { pointerId: 1, clientX: 30, clientY: 185 });
  assert.deepEqual(names(), ['alpha,two', 'alpha,three', 'alpha,one', 'alpha,four']);
  assert.equal(card.querySelectorAll('.fallback-order').map(n => n.textContent).join(','), '1.,2.,3.,4.');
  assert.equal(h.calls.some(c => c.cmd === 'routing_save'), false, 'drag alone must not auto-save');

  // 2. Drag item 3 up above item 0 -> [alpha,four, alpha,two, alpha,three, alpha,one]
  handles()[3].fire('pointerdown', { button: 0, pointerId: 2, clientX: 30, clientY: 204 });
  h.doc.fire('pointermove', { pointerId: 2, clientX: 30, clientY: 105 });
  assert.equal(card.querySelectorAll('.fallback-item')[0].classList.contains('is-drop-before'), true);
  h.doc.fire('pointerup', { pointerId: 2, clientX: 30, clientY: 105 });
  assert.deepEqual(names(), ['alpha,four', 'alpha,two', 'alpha,three', 'alpha,one']);

  // 3. Escape cancels without modifying order AND prevents global quota_hide
  handles()[0].fire('pointerdown', { button: 0, pointerId: 3, clientX: 30, clientY: 114 });
  h.doc.fire('pointermove', { pointerId: 3, clientX: 30, clientY: 210 });
  const escEvent = { key: 'Escape', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  h.doc.fire('keydown', escEvent);
  h.win.fire('keydown', escEvent);
  assert.equal(escEvent.defaultPrevented, true, 'Escape during drag must preventDefault');
  assert.equal(h.calls.filter(c => c.cmd === 'quota_hide').length, 0, 'Escape during drag must not hide window');
  h.doc.fire('pointerup', { pointerId: 3, clientX: 30, clientY: 210 });
  assert.deepEqual(names(), ['alpha,four', 'alpha,two', 'alpha,three', 'alpha,one']);

  // 4. Dragging 1px outside the list or onto another list does not reorder either list
  const listRect = card.querySelector('.fallback-list').getBoundingClientRect();
  handles()[0].fire('pointerdown', { button: 0, pointerId: 4, clientX: 30, clientY: 114 });
  h.doc.fire('pointermove', { pointerId: 4, clientX: 30, clientY: listRect.bottom + 1 });
  h.doc.fire('pointerup', { pointerId: 4, clientX: 30, clientY: listRect.bottom + 1 });
  assert.deepEqual(names(), ['alpha,four', 'alpha,two', 'alpha,three', 'alpha,one']);

  handles()[0].fire('pointerdown', { button: 0, pointerId: 5, clientX: 30, clientY: 114 });
  h.doc._pointTarget = otherList;
  h.doc.fire('pointermove', { pointerId: 5, clientX: 30, clientY: 420, target: otherList });
  h.doc.fire('pointerup', { pointerId: 5, clientX: 30, clientY: 420, target: otherList });
  h.doc._pointTarget = null;
  assert.deepEqual(names(), ['alpha,four', 'alpha,two', 'alpha,three', 'alpha,one']);
  assert.deepEqual(otherCard.querySelectorAll('.fallback-name').map(n => n.textContent), ['alpha,three', 'alpha,four']);

  // 4b. Re-rendering/refreshing the list mid-drag cancels stale drag without committing old indices
  handles()[0].fire('pointerdown', { button: 0, pointerId: 6, clientX: 30, clientY: 114 });
  h.doc.fire('pointermove', { pointerId: 6, clientX: 30, clientY: 210 });
  card.querySelectorAll('.fallback-item')[1].querySelector('button').click(); // enabled ↑ button triggers re-render of items
  const orderAfterArrow = names();
  assert.deepEqual(orderAfterArrow, ['alpha,two', 'alpha,four', 'alpha,three', 'alpha,one']);
  h.doc.fire('pointerup', { pointerId: 6, clientX: 30, clientY: 210 });
  assert.deepEqual(names(), orderAfterArrow, 'stale drag must not commit after list re-render');

  // 5. Undo restores canonical order; dragging again and clicking Save sends new order
  card.querySelectorAll('button').find(b => b.textContent === '撤销').click();
  assert.deepEqual(names(), ['alpha,one', 'alpha,two', 'alpha,three', 'alpha,four']);
  handles()[0].fire('pointerdown', { button: 0, pointerId: 5, clientX: 30, clientY: 114 });
  h.doc.fire('pointermove', { pointerId: 5, clientX: 30, clientY: 212 });
  h.doc.fire('pointerup', { pointerId: 5, clientX: 30, clientY: 212 });
  card.querySelector('.route-save').click();
  await flush();
  const saved = h.calls.find(c => c.cmd === 'routing_save');
  assert.deepEqual(Array.from(saved.args.change.fallback), ['alpha,two', 'alpha,three', 'alpha,four', 'alpha,one']);
});

test('projects interaction: global preview blocks drag reorder, custom project allows multi-row drag and save', async () => {
  const h = createDragApp();
  await flush();
  h.id('tab-projects').click();
  await flush();

  const body = h.id('projects-body');
  const names = () => body.querySelector('.route').querySelectorAll('.fallback-name').map(n => n.textContent);
  const handles = () => body.querySelector('.route').querySelectorAll('.fallback-handle');

  // Project a uses global router -> handles disabled, pointer drag ignored
  assert.equal(handles()[0].getAttribute('aria-disabled'), 'true');
  handles()[0].fire('pointerdown', { button: 0, pointerId: 10, clientX: 30, clientY: 114 });
  h.doc.fire('pointermove', { pointerId: 10, clientX: 30, clientY: 185 });
  h.doc.fire('pointerup', { pointerId: 10, clientX: 30, clientY: 185 });
  assert.deepEqual(names(), ['alpha,one', 'alpha,two', 'alpha,three']);

  // Switch to project b (custom router) -> drag item 2 up to 0 and save
  h.id('projects-select').fire('click');
  h.id('projects-options').children.find(o => o.textContent.includes('/Beta')).fire('click');
  assert.equal(handles()[0].getAttribute('aria-disabled'), null);
  handles()[2].fire('pointerdown', { button: 0, pointerId: 11, clientX: 30, clientY: 174 });
  h.doc.fire('pointermove', { pointerId: 11, clientX: 30, clientY: 108 });
  h.doc.fire('pointerup', { pointerId: 11, clientX: 30, clientY: 108 });
  assert.deepEqual(names(), ['alpha,three', 'alpha,one', 'alpha,two']);

  body.querySelectorAll('button').find(b => b.textContent === '保存项目路由').click();
  await flush();
  const saved = h.calls.find(c => c.cmd === 'projects_save');
  assert.deepEqual(Array.from(saved.args.change.router.fallback.default), ['alpha,three', 'alpha,one', 'alpha,two']);
});

test('FallbackDrag pointer ownership: mismatched pointerId is ignored, second pointerdown takes over', () => {
  const fd = loadFallbackDrag();
  const rect = { left: 20, right: 320, top: 100, bottom: 218, width: 300, height: 118 };
  const commitLog = [];
  const list = mkList(['a', 'b', 'c'], rect);
  const doc = mkDoc();
  const win = mkWin();
  fd.attach(list, { document: doc, window: win, onReorder: (f, t) => commitLog.push([f, t]) });
  const handles = () => list.querySelectorAll('.fallback-handle');
  handles()[0].fire('pointerdown', { button: 0, pointerId: 1, clientX: 30, clientY: 114 });
  // A move from pointerId 2 must not activate or mutate the gesture.
  doc.fire('pointermove', { pointerId: 2, clientX: 30, clientY: 210 });
  assert.equal(list.querySelectorAll('.fallback-item')[0].classList.contains('is-dragging'), false, 'foreign pointer must not start the drag');

  // Second pointerdown takes over: gesture 1 is cleaned up, gesture 2 is live.
  handles()[1].fire('pointerdown', { button: 0, pointerId: 2, clientX: 30, clientY: 144 });
  doc.fire('pointermove', { pointerId: 2, clientX: 30, clientY: 108 });
  assert.equal(list.querySelectorAll('.fallback-item')[1].classList.contains('is-dragging'), true, 'second pointer owns the gesture');
  // Release of the first pointer is ignored; release of the second commits.
  doc.fire('pointerup', { pointerId: 1, clientX: 30, clientY: 108 });
  assert.equal(commitLog.length, 0, 'stale pointer release must not commit');
  doc.fire('pointerup', { pointerId: 2, clientX: 30, clientY: 108 });
  assert.deepEqual(commitLog, [[1, 0]]);
});

test('FallbackDrag cancellation paths: pointercancel, window blur, detach cleanup, and 4px threshold', () => {
  const fd = loadFallbackDrag();
  const rect = { left: 20, right: 320, top: 100, bottom: 218, width: 300, height: 118 };
  const mkHarness = () => {
    const commitLog = [];
    const list = mkList(['a', 'b', 'c'], rect);
    const doc = mkDoc();
    const win = mkWin();
    // Pointer events land on the list's parent chain; blur via win.fire.
    fd.attach(list, { document: doc, window: win, onReorder: (f, t) => commitLog.push([f, t]) });
    return { commitLog, list, doc, win };
  };
  const beginDrag = (h, pid = 1) => {
    h.list.querySelectorAll('.fallback-handle')[0].fire('pointerdown', { button: 0, pointerId: pid, clientX: 30, clientY: 114 });
    h.doc.fire('pointermove', { pointerId: pid, clientX: 30, clientY: 210 });
  };

  // pointercancel cancels: later pointerup commits nothing.
  const h1 = mkHarness();
  beginDrag(h1);
  h1.doc.fire('pointercancel', { pointerId: 1 });
  h1.doc.fire('pointerup', { pointerId: 1, clientX: 30, clientY: 210 });
  assert.deepEqual(h1.commitLog, [], 'pointercancel must cancel the gesture');

  // window blur cancels.
  const h2 = mkHarness();
  beginDrag(h2);
  h2.win.fire('blur');
  h2.doc.fire('pointerup', { pointerId: 1, clientX: 30, clientY: 210 });
  assert.deepEqual(h2.commitLog, [], 'window blur must cancel the gesture');

  // 4px threshold: sub-threshold moves stay inactive; crossing activates.
  const h3 = mkHarness();
  h3.list.querySelectorAll('.fallback-handle')[0].fire('pointerdown', { button: 0, pointerId: 1, clientX: 30, clientY: 114 });
  h3.doc.fire('pointermove', { pointerId: 1, clientX: 31, clientY: 116 });
  assert.equal(h3.list.querySelectorAll('.fallback-item')[0].classList.contains('is-dragging'), false, '2px move stays below threshold');
  h3.doc.fire('pointermove', { pointerId: 1, clientX: 32, clientY: 150 });
  assert.equal(h3.list.querySelectorAll('.fallback-item')[0].classList.contains('is-dragging'), true, '36px move activates');
  h3.doc.fire('pointerup', { pointerId: 1, clientX: 32, clientY: 150 });
  assert.equal(h3.commitLog.length, 1);

  // detach removes listeners: no start after detach.
  const fresh = mkList(['a', 'b', 'c'], rect);
  const detachFn = fd.attach(fresh, { document: mkDoc(), window: mkWin(), onReorder: () => {} });
  detachFn();
  fresh.querySelectorAll('.fallback-handle')[0].fire('pointerdown', { button: 0, pointerId: 9, clientX: 30, clientY: 114 });
  assert.equal(fresh.querySelectorAll('.fallback-item')[0].classList.contains('is-dragging'), false, 'detached list must not start drags');

  // double attach guard: attaching twice registers only the first handler.
  const list5 = mkList(['a', 'b', 'c'], rect);
  const doc5 = mkDoc();
  const win5 = mkWin();
  const commits5 = [];
  fd.attach(list5, { document: doc5, window: win5, onReorder: (f, t) => commits5.push(['first', f, t]) });
  fd.attach(list5, { document: doc5, window: win5, onReorder: (f, t) => commits5.push(['second', f, t]) });
  list5.querySelectorAll('.fallback-handle')[0].fire('pointerdown', { button: 0, pointerId: 1, clientX: 30, clientY: 114 });
  doc5.fire('pointermove', { pointerId: 1, clientX: 30, clientY: 210 });
  doc5.fire('pointerup', { pointerId: 1, clientX: 30, clientY: 210 });
  assert.deepEqual(commits5, [['first', 0, 2]], 'double attach must register only the first handler');
});
