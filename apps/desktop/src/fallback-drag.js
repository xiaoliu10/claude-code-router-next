(function (global) {
  'use strict';

  function computeDropTarget(rects, fromIndex, clientX, clientY, listRect) {
    if (!Array.isArray(rects) || rects.length < 2) return null;
    if (fromIndex < 0 || fromIndex >= rects.length) return null;
    if (listRect) {
      if (clientX < listRect.left || clientX > listRect.right ||
          clientY < listRect.top || clientY > listRect.bottom) {
        return null;
      }
    }
    var insertPos = rects.length;
    for (var i = 0; i < rects.length; i++) {
      var r = rects[i];
      var midY = r.top + r.height / 2;
      if (clientY < midY) {
        insertPos = i;
        break;
      }
    }
    if (insertPos === fromIndex || insertPos === fromIndex + 1) return null;
    if (insertPos < fromIndex) {
      return { toIndex: insertPos, indicatorIndex: insertPos, position: 'before' };
    }
    return { toIndex: insertPos - 1, indicatorIndex: insertPos - 1, position: 'after' };
  }

  function getItems(listEl) {
    var out = [];
    var children = listEl && listEl.children ? listEl.children : [];
    for (var i = 0; i < children.length; i++) {
      var child = children[i];
      var isItem = child && (typeof child.matches === 'function'
        ? child.matches('.fallback-item')
        : typeof child.className === 'string' && child.className.split(/\s+/).indexOf('fallback-item') !== -1);
      if (isItem) out.push(child);
    }
    return out;
  }

  function isPointerInsideOtherList(doc, sourceList, clientX, clientY, target) {
    if (target && typeof target.closest === 'function') {
      var hitList = target.closest('.fallback-list');
      if (hitList && hitList !== sourceList) return true;
    }
    if (doc && typeof doc.elementFromPoint === 'function') {
      var el = doc.elementFromPoint(clientX, clientY);
      var other = el && typeof el.closest === 'function' ? el.closest('.fallback-list') : null;
      if (other && other !== sourceList) return true;
    }
    return false;
  }

  function attach(listEl, options) {
    if (!listEl || !options || typeof options.onReorder !== 'function') return function () {};
    if (listEl.dataset && listEl.dataset.fallbackDrag === 'attached') return function () {};
    if (listEl.dataset) listEl.dataset.fallbackDrag = 'attached';
    var doc = options.document || (typeof document !== 'undefined' ? document : null);
    var win = options.window || (typeof window !== 'undefined' ? window : null);
    var threshold = typeof options.threshold === 'number' ? options.threshold : 4;
    var state = null;

    function clearVisuals(items) {
      for (var i = 0; i < items.length; i++) {
        items[i].classList.toggle('is-dragging', false);
        items[i].classList.toggle('is-drop-before', false);
        items[i].classList.toggle('is-drop-after', false);
      }
      if (listEl.classList) listEl.classList.toggle('is-drag-active', false);
    }

    function cleanup() {
      if (!state) return;
      clearVisuals(state.items);
      if (doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('pointermove', onPointerMove);
        doc.removeEventListener('pointerup', onPointerUp);
        doc.removeEventListener('pointercancel', onCancel);
        doc.removeEventListener('keydown', onKeyDown);
      }
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('blur', onCancel);
      }
      state = null;
    }

    function updateDrop(e) {
      if (!state) return;
      var clientX = typeof e.clientX === 'number' ? e.clientX : state.startX;
      var clientY = typeof e.clientY === 'number' ? e.clientY : state.startY;
      if (!state.active) {
        if (Math.abs(clientY - state.startY) < threshold && Math.abs(clientX - state.startX) < threshold) return;
        state.active = true;
        state.items[state.fromIndex].classList.toggle('is-dragging', true);
        if (listEl.classList) listEl.classList.toggle('is-drag-active', true);
      }
      clearVisuals(state.items);
      state.items[state.fromIndex].classList.toggle('is-dragging', true);
      if (listEl.classList) listEl.classList.toggle('is-drag-active', true);

      if (isPointerInsideOtherList(doc, listEl, clientX, clientY, e.target)) {
        state.drop = null;
        return;
      }
      var listRect = typeof listEl.getBoundingClientRect === 'function' ? listEl.getBoundingClientRect() : null;
      var rects = [];
      for (var i = 0; i < state.items.length; i++) {
        if (typeof state.items[i].getBoundingClientRect !== 'function') {
          state.drop = null;
          return;
        }
        rects.push(state.items[i].getBoundingClientRect());
      }
      var drop = computeDropTarget(rects, state.fromIndex, clientX, clientY, listRect);
      state.drop = drop;
      if (drop && state.items[drop.indicatorIndex]) {
        state.items[drop.indicatorIndex].classList.toggle(
          drop.position === 'before' ? 'is-drop-before' : 'is-drop-after',
          true
        );
      }
    }

    function isStateStale() {
      if (!state) return true;
      if (!listEl.parentNode) return true;
      var current = getItems(listEl);
      if (current.length !== state.items.length) return true;
      for (var i = 0; i < state.items.length; i++) {
        if (current[i] !== state.items[i]) return true;
      }
      return false;
    }

    function onPointerMove(e) {
      if (!state) return;
      if (isStateStale()) { cleanup(); return; }
      if (state.pointerId != null && e.pointerId != null && e.pointerId !== state.pointerId) return;
      if (e.preventDefault) e.preventDefault();
      updateDrop(e);
    }

    function onPointerUp(e) {
      if (!state) return;
      if (isStateStale()) { cleanup(); return; }
      if (state.pointerId != null && e.pointerId != null && e.pointerId !== state.pointerId) return;
      if (state.active) updateDrop(e);
      var shouldCommit = state.active && state.drop && state.drop.toIndex !== state.fromIndex;
      var fromIndex = state.fromIndex;
      var toIndex = shouldCommit ? state.drop.toIndex : null;
      cleanup();
      if (shouldCommit) options.onReorder(fromIndex, toIndex);
    }

    function onCancel() {
      cleanup();
    }

    function onLostPointerCapture(e) {
      if (state && e && state.pointerId != null && e.pointerId === state.pointerId) cleanup();
    }

    function onKeyDown(e) {
      if (e && e.key === 'Escape' && !e.isComposing) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        cleanup();
      }
    }

    function onPointerDown(e) {
      if (!e || (e.button !== undefined && e.button !== 0)) return;
      if (typeof options.isDisabled === 'function' && options.isDisabled()) return;
      var target = e.target;
      var handle = target && typeof target.closest === 'function' ? target.closest('.fallback-handle') : null;
      if (!handle || handle.disabled || handle.getAttribute('aria-disabled') === 'true') return;
      var item = handle.closest('.fallback-item');
      if (!item) return;
      var items = getItems(listEl);
      var fromIndex = items.indexOf(item);
      if (fromIndex === -1 || items.length < 2) return;
      if (e.preventDefault) e.preventDefault();
      cleanup();
      state = {
        items: items,
        fromIndex: fromIndex,
        pointerId: e.pointerId != null ? e.pointerId : null,
        startX: typeof e.clientX === 'number' ? e.clientX : 0,
        startY: typeof e.clientY === 'number' ? e.clientY : 0,
        active: false,
        drop: null,
      };
      if (doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('pointermove', onPointerMove);
        doc.addEventListener('pointerup', onPointerUp);
        doc.addEventListener('pointercancel', onCancel);
        doc.addEventListener('keydown', onKeyDown);
      }
      if (win && typeof win.addEventListener === 'function') {
        win.addEventListener('blur', onCancel);
      }
      // Pointer capture makes a release outside the window deliver pointerup
      // (or lostpointercapture) instead of leaving the gesture stuck.
      if (typeof listEl.setPointerCapture === 'function' && state.pointerId != null) {
        try { listEl.setPointerCapture(state.pointerId); } catch { /* already captured / invalid pointer */ }
      }
    }

    listEl.addEventListener('pointerdown', onPointerDown);
    listEl.addEventListener('lostpointercapture', onLostPointerCapture);
    return function detach() {
      cleanup();
      if (listEl.dataset) listEl.dataset.fallbackDrag = '';
      if (typeof listEl.removeEventListener === 'function') {
        listEl.removeEventListener('pointerdown', onPointerDown);
        listEl.removeEventListener('lostpointercapture', onLostPointerCapture);
      }
    };
  }

  var api = {
    attach: attach,
    computeDropTarget: computeDropTarget,
  };
  global.FallbackDrag = api;
  if (typeof globalThis !== 'undefined') globalThis.FallbackDrag = api;
})(typeof window !== 'undefined' ? window : globalThis);
