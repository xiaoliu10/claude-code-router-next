(function () {
  'use strict';

  function toNum(v) { return typeof v === 'number' && Number.isFinite(v) ? v : null; }
  function toStr(v) { return typeof v === 'string' && v ? v : null; }
  function pad2(n) { return n < 10 ? '0' + n : String(n); }
  function group(s) { return s.replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function errorMessage(err) {
    if (typeof err === 'string' && err) return err;
    if (err && typeof err.message === 'string' && err.message) return err.message;
    return '未知错误';
  }
  function formatInt(v) {
    var n = toNum(v);
    if (n === null) return null;
    return group(String(Math.round(n)));
  }
  // Compact token counts for the narrow panel; the exact value stays available via title.
  function formatCompact(v) {
    var n = toNum(v);
    if (n === null) return null;
    var abs = Math.abs(n);
    var units = [{ scale: 1e9, suffix: 'B' }, { scale: 1e6, suffix: 'M' }, { scale: 1e3, suffix: 'K' }];
    for (var i = 0; i < units.length; i++) {
      var unit = units[i];
      // Promote values whose two-decimal rounding reaches the next unit.
      if (abs >= unit.scale || (i < units.length - 1 && abs >= unit.scale - unit.scale / 200000)) {
        return String(Math.round(n / (unit.scale / 100)) / 100) + unit.suffix;
      }
    }
    return formatInt(n);
  }
  // Friendly millisecond durations for TTFT/latency cells: 820ms / 1.2s / 2.5m.
  function formatMs(ms) {
    var n = toNum(ms);
    if (n === null) return null;
    if (n < 1000) return Math.round(n) + 'ms';
    if (n < 60000) return (n / 1000).toFixed(1) + 's';
    return (n / 60000).toFixed(1) + 'm';
  }
  // Generation speed in tokens per second with one decimal: 35.7 t/s.
  function formatSpeed(tokensPerSecond) {
    var n = toNum(tokensPerSecond);
    if (n === null) return null;
    return n.toFixed(1) + ' t/s';
  }
  // Success rate to one decimal; null while there are no requests to divide by.
  function formatSuccessRate(successCount, totalRequests) {
    var s = toNum(successCount), t = toNum(totalRequests);
    if (s === null || t === null || t <= 0) return null;
    return ((s / t) * 100).toFixed(1) + '%';
  }
  function formatClock(ms) {
    var n = toNum(ms);
    if (n === null) return null;
    var t = new Date(n);
    return pad2(t.getHours()) + ':' + pad2(t.getMinutes()) + ':' + pad2(t.getSeconds());
  }
  function arrayEq(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }


  function normalizeWindow(w) {
    var s = w && typeof w === 'object' ? w : {};
    // expiresAt is a package expiry (dedicated credits), not a reset.
    return {
      label: toStr(s.label), used: toNum(s.used), limit: toNum(s.limit), remaining: toNum(s.remaining),
      unit: toStr(s.unit), resetAt: toStr(s.resetAt),
      ...(s.isBalance === true ? { isBalance: true } : {}),
      ...(toStr(s.expiresAt) ? { expiresAt: toStr(s.expiresAt) } : {}),
    };
  }
  function normalizeStepPlan(s) {
    var state = ['known', 'partial', 'stale'].includes(s.state) ? s.state : 'unavailable';
    if (state === 'unavailable') s = {};
    var family = ['coding', 'token'].includes(s.family) ? s.family : 'none';
    return {
      state: state, family: family, name: toStr(s.name), observedAt: toNum(s.observedAt),
      allowed: typeof s.allowed === 'boolean' ? s.allowed : null,
      windows: family === 'coding' && Array.isArray(s.windows) ? s.windows.filter(function (w) {
        return w && ['five_hour', 'weekly'].includes(w.id) && typeof w.limited === 'boolean';
      }).map(function (w) {
        return { id: w.id, limited: w.limited, usedPercent: toNum(w.usedPercent), resetsAt: toNum(w.resetsAt) };
      }) : [],
      creditBuckets: family === 'token' && Array.isArray(s.creditBuckets) ? s.creditBuckets.filter(function (b) {
        return b && ['subscription', 'topup'].includes(b.type);
      }).map(function (b) {
        return { type: b.type, total: toStr(b.total), remaining: toStr(b.remaining), usedPercent: toNum(b.usedPercent), resetsAt: toNum(b.resetsAt), expiresAt: toNum(b.expiresAt) };
      }) : [],
    };
  }
  var CODEX_PROVIDER_NAME = 'codex-subscription';
  var RESET_UPGRADE_MESSAGE = '请先更新 Codex 订阅插件，再使用重置卡。';
  function isAccountRevision(value) {
    return typeof value === 'string' && value.length === 36 && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
  }
  function normalizeProvider(p) {
    var s = p && typeof p === 'object' ? p : {};
    return {
      name: toStr(s.name) || '未命名提供方',
      enabled: s.enabled !== false,
      // Plugin/preset-managed providers own their own lifecycle; the enable
      // switch stays disabled for them. Default false keeps ordinary providers editable.
      managed: s.managed === true,
      plan: toStr(s.plan),
      status: typeof s.status === 'string' ? s.status : null,
      message: toStr(s.message),
      ...(s.codexResetEligible === true && s.enabled === true && s.name === CODEX_PROVIDER_NAME ? { codexResetEligible: true } : {}),
      ...(s.stepPlan ? { stepPlan: normalizeStepPlan(s.stepPlan) } : {}),
      windows: Array.isArray(s.windows) ? s.windows.map(normalizeWindow) : [],
      updatedAt: toNum(s.updatedAt),
    };
  }
  function normalizeSnapshot(r) {
    var s = r && typeof r === 'object' ? r : {};
    return {
      providers: Array.isArray(s.providers) ? s.providers.map(normalizeProvider) : [],
      updatedAt: toNum(s.updatedAt),
      online: s.online !== false,
      error: toStr(s.error),
    };
  }


  var STATUS_META = { ready: ['就绪', 'ok'], unsupported: ['不支持', 'muted'], unavailable: ['不可用', 'warn'], reauth: ['需重新登录', 'warn'], cooling: ['冷却中', 'warn'] };
  function statusMeta(status) {
    var m = STATUS_META[status];
    return m ? { label: m[0], tone: m[1] } : { label: status || '未知', tone: 'muted' };
  }

  function computePercent(w) {
    var used = toNum(w && w.used), limit = toNum(w && w.limit), remaining = toNum(w && w.remaining);
    if (limit === null || limit <= 0) return null;
    var ratio = used !== null ? used / limit : remaining !== null ? (limit - remaining) / limit : null;
    if (ratio === null || !Number.isFinite(ratio)) return null;
    return Math.min(100, Math.max(0, ratio * 100));
  }
  function formatPercent(pct) {
    var n = toNum(pct);
    return n === null ? null : Math.min(100, Math.max(0, Math.floor(n))) + '%';
  }
  function formatAmount(v) {
    var n = toNum(v);
    if (n === null) return null;
    if (n === 0) return '0';
    var abs = Math.abs(n);
    if (abs < 0.01) return n < 0 ? '-<0.01' : '<0.01';
    var parts = String(Math.round(abs * 100) / 100).split('.');
    return (n < 0 ? '-' : '') + group(parts[0]) + (parts[1] ? '.' + parts[1] : '');
  }
  function formatResetTime(resetAt, now) {
    var t = new Date(toStr(resetAt) || '');
    if (Number.isNaN(t.getTime())) return null;
    var base = typeof now === 'number' ? now : Date.now();
    var diff = t.getTime() - base;
    var relative = null;
    if (diff > 0) {
      var min = Math.ceil(diff / 60000);
      relative = min < 60 ? Math.max(1, min) + ' 分钟后' : min < 1440 ? Math.ceil(min / 60) + ' 小时后' : Math.ceil(min / 1440) + ' 天后';
    }
    return { absolute: (t.getMonth() + 1) + '月' + t.getDate() + '日 ' + pad2(t.getHours()) + ':' + pad2(t.getMinutes()), relative: relative };
  }
  function formatTimestamp(ms) {
    var n = toNum(ms);
    if (n === null) return null;
    var t = new Date(n);
    return (t.getMonth() + 1) + '月' + t.getDate() + '日 ' + pad2(t.getHours()) + ':' + pad2(t.getMinutes()) + ':' + pad2(t.getSeconds());
  }
  function describeWindow(w, now) {
    if (!w || typeof w !== 'object') return '暂无数据';
    var used = toNum(w.used), limit = toNum(w.limit), remaining = toNum(w.remaining);
    var suffix = toStr(w.unit) ? ' ' + toStr(w.unit) : '';
    var parts = [];
    if (used !== null && limit !== null) {
      parts.push('已用 ' + formatAmount(used) + ' / ' + formatAmount(limit) + suffix);
      // Amount-based balances (credits, currency) also spell out the remaining
      // balance; percent windows keep the compact used/total form.
      if (remaining !== null && toStr(w.unit) !== '%') parts.push('剩余 ' + formatAmount(remaining) + suffix);
    }
    else if (remaining !== null && limit !== null) parts.push('剩余 ' + formatAmount(remaining) + ' / ' + formatAmount(limit) + suffix);
    else if (remaining !== null) parts.push('剩余 ' + formatAmount(remaining) + suffix);
    else if (used !== null) parts.push('已用 ' + formatAmount(used) + suffix);
    else if (limit !== null) parts.push('总额度 ' + formatAmount(limit) + suffix);
    var timing = describeWindowTiming(w, now);
    if (timing) parts.push(timing);
    return parts.length ? parts.join(' · ') : '暂无数据';
  }
  function describeWindowTiming(w, now) {
    var parts = [];
    var reset = formatResetTime(w.resetAt, now);
    if (reset) parts.push('重置 ' + reset.absolute + (reset.relative ? '（' + reset.relative + '）' : ''));
    // A package expiry (e.g. dedicated credits) is not a replenishment: it
    // must never render with the reset wording.
    var expiry = formatResetTime(w.expiresAt, now);
    if (expiry) parts.push('到期 ' + expiry.absolute + (expiry.relative ? '（' + expiry.relative + '）' : ''));
    return parts.join(' · ');
  }


  function createController(options) {
    var invoke = options && options.invoke;
    if (typeof invoke !== 'function') throw new TypeError('createController: 需要 invoke 函数');
    var snapshot = null, fullError = null, loadingAll = false, allPromise = null, epoch = 0;
    var requestId = 0, codexResetFresh = false;
    var seq = new Map();
    var flags = new Map(); // name -> { loading, error }
    var listeners = new Set();

    function state() {
      var rows = snapshot ? snapshot.providers.map(function (p) {
        var f = flags.get(p.name) || {};
        return { provider: p, stale: !snapshot.online || fullError !== null, loading: f.loading === true, cardError: toStr(f.error) };
      }) : [];
      return { snapshot: snapshot, rows: rows, count: snapshot ? snapshot.providers.length : null, loadingAll: loadingAll, fullError: fullError, codexResetFresh: codexResetFresh };
    }
    function emit() { var s = state(); listeners.forEach(function (fn) { try { fn(s); } catch { /* Rendering errors do not affect controller state. */ } }); }
    function subscribe(fn) { listeners.add(fn); return function () { listeners.delete(fn); }; }

    function findProvider(list, name) {
      for (var i = 0; i < list.length; i++) if (list[i].name === name) return list[i];
      return null;
    }
    function syncFlags(names) {
      Array.from(flags.keys()).forEach(function (k) {
        if (names.indexOf(k) === -1) {

          seq.delete(k);
          flags.delete(k);
        }
      });
    }

    function olderSnapshot(next, prev) {
      return prev && next.updatedAt !== null && prev.updatedAt !== null && next.updatedAt < prev.updatedAt;
    }
    function newerObservation(row, old) {
      return row.updatedAt !== null && (old.updatedAt === null || row.updatedAt > old.updatedAt);
    }
    function applyFull(result) {
      var next = normalizeSnapshot(result);
      if (olderSnapshot(next, snapshot)) return;
      snapshot = next;
      codexResetFresh = true;
      fullError = null;
      var names = [];
      snapshot.providers.forEach(function (p) { names.push(p.name); });
      Array.from(flags.keys()).forEach(function (k) {
        if (names.indexOf(k) === -1) { seq.delete(k); flags.delete(k); }
        else flags.set(k, { loading: false, error: null });
      });
    }

    function applyMerged(result, name) {
      var next = normalizeSnapshot(result);
      var prev = snapshot;
      // Rust serializes refreshes, but IPC responses can land in a different order.
      if (olderSnapshot(next, prev)) {
        // A late individual read may still carry a newer quota observation for its own row.
        // Membership, account projections and snapshot metadata belong to the newer snapshot.
        var row = findProvider(next.providers, name), current = findProvider(prev.providers, name);
        if (row && current && name !== CODEX_PROVIDER_NAME && !row.stepPlan && !current.stepPlan &&
            row.enabled === current.enabled && newerObservation(row, current)) {
          snapshot = { ...prev, providers: prev.providers.map(function (p) { return p === current ? row : p; }) };
        }
        return;
      }
      if (prev) {
        next.providers = next.providers.map(function (p) {
          var f = flags.get(p.name);

          if (!f || !f.loading) return p;
          var old = findProvider(prev.providers, p.name);
          if (!old || old.stepPlan || p.stepPlan || p.name === CODEX_PROVIDER_NAME || p.enabled !== old.enabled) return p;
          if (olderSnapshot(prev, next) && newerObservation(p, old)) return p;
          return old;
        });
      }
      snapshot = next;
      codexResetFresh = true;
      fullError = null;
      var names = [];
      snapshot.providers.forEach(function (p) { names.push(p.name); });
      syncFlags(names);
    }

    function refreshAll(afterFocus) {
      if (loadingAll && !afterFocus) return allPromise;
      loadingAll = true;
      codexResetFresh = false;
      fullError = null;
      var my = ++epoch;

      seq.clear();
      flags.forEach(function (f, k) { if (f.loading) flags.set(k, { loading: false, error: null }); });
      emit();
      allPromise = invoke('quota_snapshot', { provider: null }).then(function (r) {
        if (my === epoch) applyFull(r);
      }, function (err) {
        if (my === epoch) fullError = errorMessage(err);
      }).then(function () {
        if (my === epoch) { loadingAll = false; allPromise = null; }
        emit();
      });
      return allPromise;
    }

    function refreshProvider(name, newlyAdded) {
      if (newlyAdded && loadingAll) return allPromise.then(function () { return refreshProvider(name, true); });
      if ((!snapshot && !newlyAdded) || loadingAll) return Promise.resolve();
      if (newlyAdded) {
        // Earlier card snapshots predate the config change and can omit the new row.
        flags.forEach(function (flag, key) {
          if (!flag.loading) return;
          seq.delete(key);
          flags.set(key, { loading: false, error: null });
        });
      }
      var f = flags.get(name);
      if (f && f.loading) return Promise.resolve();
      var my = ++requestId;
      codexResetFresh = false;
      seq.set(name, my);
      flags.set(name, { loading: true, error: null });
      emit();
      return invoke('quota_snapshot', { provider: name }).then(function (r) {
        if (seq.get(name) !== my) return;
        flags.set(name, { loading: false, error: null });
        applyMerged(r, name);
      }, function (err) {
        if (seq.get(name) !== my) return;
        flags.set(name, { loading: false, error: errorMessage(err) });
      }).then(emit);
    }

    return { subscribe: subscribe, state: state, refreshAll: refreshAll, refreshProvider: refreshProvider };
  }


  function safeVersionQuery(endpoint) {
    var start = endpoint.indexOf('?');
    if (start < 0) return true;
    var query = endpoint.slice(start + 1);
    if (/^version=\d{1,3}(?:\.\d{1,3}){0,2}$/.test(query)) return true;
    var match = /^api-version=(\d{4}-\d{2}-\d{2})(?:-preview)?$/.exec(query);
    if (!match) return false;
    var date = new Date(match[1] + 'T00:00:00Z');
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === match[1];
  }

  function providerInputError(provider, editing) {
    function validText(value, maxBytes) {
      return typeof value === 'string' && value.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(value)
        && new TextEncoder().encode(value.trim()).length <= maxBytes;
    }
    function validId(value) { return validText(value, 256) && !value.includes(','); }
    if (!provider || !validId(provider.name)) return 'name';
    if (!validText(provider.baseUrl, 2048)) return 'baseUrl';
    var endpoint = provider.baseUrl.trim();
    var authority = /^https?:\/\/([^/?#]+)/i.exec(endpoint);
    if (!safeVersionQuery(endpoint) || !authority || authority[1].includes('@') || /[\\#\s]/.test(endpoint)) return 'baseUrl';
    try { if (!new URL(endpoint).hostname) return 'baseUrl'; } catch { return 'baseUrl'; }
    var keepKey = editing && (provider.apiKey === undefined || provider.apiKey === '');
    if (!keepKey && !validText(provider.apiKey, 4096)) return 'apiKey';
    var models = provider.models;
    if (!Array.isArray(models) || !models.length || models.length > 256 || !models.every(validId)) return 'models';
    if (new Set(models.map(function (m) { return m.trim(); })).size !== models.length) return 'models';
    return null;
  }

  // ---- Coding Plan quota credentials (quota tab) -------------------------
  // quota_credentials_status() / quota_credentials_save({name, accessKey?, secretKey?})
  // Rust lists only providers on ark.cn-beijing.volces.com/api/coding/ (the
  // same condition as the core adapter) and projects {name, configured} only:
  // secret values never cross IPC. Omitted input keeps the saved field; an
  // empty string clears it. Inputs are never prefilled with saved values.

  function normalizeCredentialsStatus(r) {
    var s = r && typeof r === 'object' ? r : {};
    var list = Array.isArray(s.providers) ? s.providers : [];
    var seen = {}, providers = [];
    list.forEach(function (p) {
      var o = p && typeof p === 'object' ? p : {};
      var name = toStr(o.name);
      if (!name || seen[name]) return;
      seen[name] = true;
      providers.push({ name: name, configured: o.configured === true });
    });
    return { providers: providers };
  }

  function createCredentialsController(options) {
    var invoke = options && options.invoke;
    if (typeof invoke !== 'function') throw new TypeError('createCredentialsController: 需要 invoke 函数');
    // Best-effort usage refresh after credentials change; ownership stays with the quota controller.
    var onSaved = options && typeof options.onSaved === 'function' ? options.onSaved : function () {};
    var status = null, loading = false, error = null;
    var openName = null, saving = false, saveError = null, savedFlash = null;
    var epoch = 0;
    var listeners = new Set();

    function state() {
      return { status: status, loading: loading, error: error, openName: openName, saving: saving, saveError: saveError, savedFlash: savedFlash };
    }
    function emit() { var s = state(); listeners.forEach(function (fn) { try { fn(s); } catch { /* Rendering errors do not affect controller state. */ } }); }
    function subscribe(fn) { listeners.add(fn); return function () { listeners.delete(fn); }; }
    function known(name) {
      return !!status && status.providers.some(function (p) { return p.name === name; });
    }
    function configured(name) {
      if (!status) return false;
      for (var i = 0; i < status.providers.length; i++) if (status.providers[i].name === name) return status.providers[i].configured;
      return false;
    }
    function adopt(result) {
      status = normalizeCredentialsStatus(result);
      error = null;
      if (openName !== null && !known(openName)) { openName = null; saveError = null; savedFlash = null; }
    }

    var refreshQueued = false;
    function drainRefresh() {
      if (!refreshQueued || loading || saving) return;
      refreshQueued = false;
      refresh();
    }
    function refresh(afterConfigChange) {
      if (loading || saving) {
        if (afterConfigChange === true) refreshQueued = true;
        return;
      }
      loading = true;
      error = null;
      emit();
      var my = ++epoch;
      invoke('quota_credentials_status').then(function (r) {
        if (my !== epoch) return;
        adopt(r);
        loading = false;
        emit();
      }, function (err) {
        if (my !== epoch) return;
        loading = false;
        error = errorMessage(err);
        emit();
      }).then(drainRefresh);
    }

    function open(name) {
      if (saving || !known(name)) return false;
      openName = name;
      saveError = null;
      savedFlash = null;
      emit();
      return true;
    }
    function close() {
      if (openName === null || saving) return false;
      openName = null;
      saveError = null;
      savedFlash = null;
      emit();
      return true;
    }

    function performSave(name, args, cleared) {
      saving = true;
      saveError = null;
      savedFlash = null;
      emit();
      var my = ++epoch;
      invoke('quota_credentials_save', args).then(function (r) {
        if (my !== epoch) return;
        saving = false;
        adopt(r);
        if (openName === name) savedFlash = { name: name, at: Date.now(), cleared: cleared };
        emit();
        // The card's usage snapshot is stale once credentials change; refresh it
        // (best-effort: the Rust quota service applies the 3s attempt dedupe, while this
        // controller's loading flag collapses concurrent in-flight refreshes).
        try { onSaved(name); } catch { /* rendering-only hook */ }
      }, function (err) {
        if (my !== epoch) return;
        saving = false;
        saveError = errorMessage(err);
        emit();
      }).then(drainRefresh);
    }

    function save(name, values) {
      if (saving || openName !== name || !known(name)) return false;
      var v = values && typeof values === 'object' ? values : {};
      var ak = typeof v.accessKey === 'string' ? v.accessKey.trim() : '';
      var sk = typeof v.secretKey === 'string' ? v.secretKey.trim() : '';
      if (!ak && !sk) {
        // Blank inputs never overwrite saved credentials; clearing is explicit.
        saveError = configured(name) ? '留空表示不修改；如需清除已保存凭证请点「清除凭证」' : '请输入 AccessKey ID 和 Secret AccessKey';
        emit();
        return false;
      }
      var args = { name: name };
      if (ak) args.accessKey = ak;
      if (sk) args.secretKey = sk;
      performSave(name, args, false);
      return true;
    }

    function clear(name) {
      if (saving || openName !== name || !known(name) || !configured(name)) return false;
      performSave(name, { name: name, accessKey: '', secretKey: '' }, true);
      return true;
    }

    return { subscribe: subscribe, state: state, refresh: refresh, open: open, close: close, save: save, clear: clear, configured: configured };
  }


  // ---- Routing tab -------------------------------------------------------
  // Projection contract (docs/design/desktop-control-center.md):
  // snapshot = {providers:[{name,enabled,models:[string]}], routes:[{scope,field,target,fallback}],
  //             familyRouting, fallbackEnabled, revision}
  // save    = routing_save({change:{revision,scope,field,target:string|null,fallback:[string]|null}})
  //           null fallback preserves it; null/empty target clears the override.
  // groups  = routing_save_groups({changes:[...]}) uses one revision and one write.
  // flags   = routing_flags({revision,familyRouting,fallbackEnabled})

  var ROUTING_SCOPES = ['global', 'opus', 'sonnet', 'haiku', 'models'];
  var MODEL_GROUPS = ['opus', 'sonnet', 'haiku'];
  var ROUTING_SCENARIOS = ['default', 'background', 'think', 'longContext', 'extendedContext', 'webSearch', 'image'];
  var USAGE_PERIOD_LABELS = { today: '今天', '7d': '近 7 天', '30d': '近 30 天', all: '全部' };
  var USAGE_PERIODS = Object.keys(USAGE_PERIOD_LABELS);
  var DEFAULT_USAGE_PERIOD = '7d';
  var SCOPE_LABELS = { global: '全局', opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku', models: '模型别名' };
  var SCENARIO_LABELS = { default: '默认', background: '后台', think: '思考', longContext: '长上下文', extendedContext: '扩展上下文', webSearch: '网页搜索', image: '图像' };

  function routeKey(scope, field) { return scope + '|' + field; }
  function splitKey(key) {
    var i = String(key).indexOf('|');
    return { scope: i === -1 ? String(key) : String(key).slice(0, i), field: i === -1 ? '' : String(key).slice(i + 1) };
  }
  function isModelGroup(scope) { return MODEL_GROUPS.indexOf(scope) !== -1; }
  function isModelGroupKey(key) {
    var parts = splitKey(key);
    return isModelGroup(parts.scope) && parts.field !== 'background' && ROUTING_SCENARIOS.indexOf(parts.field) !== -1;
  }
  function routeLabel(scope, field) {
    if (scope === 'models') return field || '(空别名)';
    return SCENARIO_LABELS[field] || field || '(未命名)';
  }

  function normalizeRoutingSnapshot(r) {
    var s = r && typeof r === 'object' ? r : {};
    var providers = Array.isArray(s.providers) ? s.providers : [];
    var routes = Array.isArray(s.routes) ? s.routes : [];
    return {
      providers: providers.map(function (p) {
        var o = p && typeof p === 'object' ? p : {};
        return {
          name: toStr(o.name) || '未命名提供方',
          enabled: o.enabled !== false,
          models: Array.isArray(o.models) ? o.models.filter(function (m) { return typeof m === 'string' && m; }) : [],
        };
      }),
      routes: routes.map(function (rt) {
        var o = rt && typeof rt === 'object' ? rt : {};
        return {
          scope: toStr(o.scope) || 'global',
          field: toStr(o.field) || '',
          target: toStr(o.target),
          fallback: Array.isArray(o.fallback) ? o.fallback.filter(function (f) { return typeof f === 'string' && f; }) : [],
        };
      }),
      familyRouting: s.familyRouting === true,
      fallbackEnabled: s.fallbackEnabled === true,
      revision: toStr(s.revision) || '',
    };
  }

  function findRoute(snapshot, scope, field) {
    var routes = snapshot && Array.isArray(snapshot.routes) ? snapshot.routes : [];
    for (var i = 0; i < routes.length; i++) {
      if (routes[i].scope === scope && routes[i].field === field) return routes[i];
    }
    return null;
  }
  function canonicalTarget(snapshot, scope, field) {
    var rt = findRoute(snapshot, scope, field);
    return rt && rt.target ? rt.target : '';
  }
  function canonicalFallback(snapshot, scope, field) {
    var rt = findRoute(snapshot, scope, field);
    return rt ? rt.fallback.slice() : [];
  }

  function createRoutingController(options) {
    var invoke = options && options.invoke;
    if (typeof invoke !== 'function') throw new TypeError('createRoutingController: 需要 invoke 函数');
    var snapshot = null, loading = false, error = null;
    var flagsSaving = false, flagsError = null;
    var savingKey = null, saveQueue = [], saveError = null, savedFlash = null;
    var savingGroups = false, groupSaveMessage = '';
    var drafts = new Map(); // key -> {target, fallback, fallbackDirty}
    var epoch = 0;
    var listeners = new Set();

    function isClean(key) {
      var d = drafts.get(key);
      if (!d) return true;
      var parts = splitKey(key);
      if (d.target !== canonicalTarget(snapshot, parts.scope, parts.field)) return false;
      if (d.fallbackDirty && !arrayEq(d.fallback, canonicalFallback(snapshot, parts.scope, parts.field))) return false;
      return true;
    }
    function state() {
      var dirtyKeys = [];
      drafts.forEach(function (d, k) {
        if (!isClean(k)) dirtyKeys.push(k);
      });
      return {
        snapshot: snapshot, loading: loading, error: error,
        flagsSaving: flagsSaving, flagsError: flagsError,
        savingKey: savingKey, queued: saveQueue.slice(),
        saveError: saveError, savedFlash: savedFlash,
        savingGroups: savingGroups, groupSaveMessage: groupSaveMessage,
        dirtyGroupKeys: dirtyKeys.filter(isModelGroupKey),
        dirtyKeys: dirtyKeys, isClean: isClean,
        draftKeys: Array.from(drafts.keys()),
        draft: function (key) { return drafts.get(key) || null; },
      };
    }
    function emit() { var s = state(); listeners.forEach(function (fn) { try { fn(s); } catch { /* Rendering errors do not affect controller state. */ } }); }
    function subscribe(fn) { listeners.add(fn); return function () { listeners.delete(fn); }; }
    function clearFlash(key) {
      if (savedFlash && savedFlash.key === key) savedFlash = null;
      if (isModelGroupKey(key)) groupSaveMessage = '';
    }

    // Adopt a server snapshot: drafts whose values now match the server are
    // dropped; drafts that still differ survive refreshes and saves.
    function adopt(result) {
      snapshot = normalizeRoutingSnapshot(result);
      error = null;
      drafts.forEach(function (draft, key) {
        if (isClean(key)) drafts.delete(key);
        else if (!draft.fallbackDirty) {
          var parts = splitKey(key);
          draft.fallback = canonicalFallback(snapshot, parts.scope, parts.field);
          // The displayed fallback now tracks the adopted live list, so the
          // edit base must track it too: the user's next fallback edit starts
          // from what they currently SEE, not from a stale frozen list. Without
          // this, the first fallback edit after a refresh that moved the list
          // spuriously conflicts against the pre-refresh base.
          draft.editBaseFallback = draft.fallback.slice();
        }
      });
    }

    function ensureDraft(key) {
      var d = drafts.get(key);
      if (d) return d;
      var parts = splitKey(key);
      d = {
        target: canonicalTarget(snapshot, parts.scope, parts.field),
        fallback: canonicalFallback(snapshot, parts.scope, parts.field),
        fallbackDirty: false,
        // The edit base is FROZEN at first edit and survives refreshes and
        // other saves: it records what the user actually saw when the edit
        // started, so the server can still detect that someone else moved
        // this very slot since then. Deriving the base from the latest
        // snapshot instead would silently adopt another writer's value as
        // "what the user saw" and let the next save overwrite it.
        editBaseTarget: canonicalTarget(snapshot, parts.scope, parts.field) || null,
        editBaseFallback: canonicalFallback(snapshot, parts.scope, parts.field),
      };
      drafts.set(key, d);
      return d;
    }

    function refresh() {
      if (loading || savingKey || savingGroups || flagsSaving) return;
      loading = true;
      error = null;
      emit();
      var my = ++epoch;
      invoke('routing_snapshot').then(function (r) {
        if (my !== epoch) return;
        adopt(r);
        loading = false;
        emit();
      }, function (err) {
        if (my !== epoch) return;
        loading = false;
        error = errorMessage(err);
        emit();
      });
    }

    function setTarget(key, value) {
      if (!snapshot) return;
      var d = ensureDraft(key);
      var next = String(value == null ? '' : value);
      if (d.target === next) return;
      d.target = next;
      clearFlash(key);
      emit();
    }

    function addFallback(key, rawValue) {
      if (!snapshot) return { ok: false, message: '路由配置尚未读取' };
      var v = String(rawValue == null ? '' : rawValue).trim();
      if (!v) return { ok: false, message: '请输入 提供方,模型' };
      var d = ensureDraft(key);
      if (d.fallback.indexOf(v) !== -1) return { ok: false, message: '该回退已存在' };
      d.fallback = d.fallback.concat([v]);
      d.fallbackDirty = true;
      clearFlash(key);
      emit();
      return { ok: true };
    }

    function removeFallback(key, index) {
      if (!snapshot) return;
      var d = ensureDraft(key);
      var i = toNum(index);
      if (i === null || i < 0 || i >= d.fallback.length) return;
      d.fallback = d.fallback.slice(0, i).concat(d.fallback.slice(i + 1));
      d.fallbackDirty = true;
      clearFlash(key);
      emit();
    }

    function reorderFallback(key, fromIndex, toIndex) {
      if (!snapshot) return;
      var d = ensureDraft(key);
      var from = toNum(fromIndex);
      var to = toNum(toIndex);
      if (from === null || to === null || from === to) return;
      if (!Number.isInteger(from) || !Number.isInteger(to)) return;
      if (from < 0 || to < 0 || from >= d.fallback.length || to >= d.fallback.length) return;
      var arr = d.fallback.slice();
      var moved = arr.splice(from, 1)[0];
      arr.splice(to, 0, moved);
      d.fallback = arr;
      d.fallbackDirty = true;
      clearFlash(key);
      emit();
    }

    function moveFallback(key, index, direction) {
      var i = toNum(index);
      if (i === null) return;
      reorderFallback(key, i, i + (direction < 0 ? -1 : 1));
    }

    function resetDraft(key) {
      if (!snapshot || (savingGroups && isModelGroupKey(key))) return;
      drafts.delete(key);
      clearFlash(key);
      emit();
    }

    function createAlias(field, target) {
      if (savingGroups) return { ok: false, message: '正在保存模型组，请稍后重试' };
      if (!snapshot) return { ok: false, message: '路由配置尚未读取' };
      var name = String(field == null ? '' : field).trim();
      if (!name) return { ok: false, message: '请输入模型别名' };
      if (name.indexOf('|') !== -1) return { ok: false, message: '别名不能包含 |' };
      var key = routeKey('models', name);
      var d = ensureDraft(key);
      d.target = String(target == null ? '' : target);
      if (isClean(key)) {
        drafts.delete(key);
        return { ok: false, message: '该别名已是当前配置' };
      }
      saveRow(key);
      return { ok: true };
    }

    // After a draft's own save is CONFIRMED by the server, the saved values
    // become "the last state the user authored": re-anchor the frozen edit
    // base to them. A draft that survives its own save (user typed during the
    // in-flight request) would otherwise carry a base predating its own
    // written value, turning the next save into a spurious conflict.
    function reanchorDraft(key, change) {
      var d = drafts.get(key);
      if (!d) return;
      d.editBaseTarget = change.target || '';
      if (change.fallback !== null) {
        d.editBaseFallback = change.fallback.slice();
        d.fallbackDirty = true;
      }
    }

    function routeChange(key, draft) {
      var parts = splitKey(key);
      // `base` mirrors the slots this change writes, taken from the edit
      // base frozen at first edit (NOT the latest snapshot: after a refresh
      // or another save that would silently adopt another writer's value as
      // "what the user saw", and the next save would overwrite it). The
      // server rebases the draft when an unrelated write moved the document
      // since, and rejects naming the route key only when the same slot
      // genuinely moved since the user started editing. Without base, older
      // clients keep the whole-document rejection.
      return {
        revision: snapshot.revision,
        base: {
          target: draft.editBaseTarget,
          fallback: draft.fallbackDirty ? draft.editBaseFallback : null,
        },
        scope: parts.scope,
        field: parts.field,
        target: draft.target.trim() || null,
        fallback: draft.fallbackDirty ? draft.fallback.slice() : null,
      };
    }

    function saveGroups() {
      if (!snapshot || loading || flagsSaving || savingKey || savingGroups || saveQueue.length) return;
      var keys = state().dirtyGroupKeys;
      if (!keys.length) return;
      var targets = keys.map(function (key) { return drafts.get(key).target; });
      var changes = keys.map(function (key) { return routeChange(key, drafts.get(key)); });
      savingGroups = true;
      saveError = null;
      groupSaveMessage = '';
      emit();
      invoke('routing_save_groups', { changes: changes }).then(function (response) {
        keys.forEach(function (key, index) {
          var draft = drafts.get(key);
          if (draft && draft.target === targets[index]) draft.target = changes[index].target || '';
          reanchorDraft(key, changes[index]);
        });
        adopt(response);
        savingGroups = false;
        groupSaveMessage = '已保存 ' + keys.length + ' 项模型组修改';
        emit();
      }, function (err) {
        savingGroups = false;
        saveError = { message: errorMessage(err) };
        emit();
      });
    }

    // Saves run one at a time so every change carries the latest known
    // revision; the server rejects stale revisions instead of merging.
    function pump() {
      if (savingKey || flagsSaving || loading || !saveQueue.length) return;
      var key = saveQueue.shift();
      var d = drafts.get(key);
      if (!d || isClean(key)) { pump(); return; }
      savingKey = key;
      var submittedTarget = d.target;
      var change = routeChange(key, d);
      emit();
      var my = ++epoch;
      invoke('routing_save', { change: change }).then(function (resp) {
        if (my !== epoch) return;
        savingKey = null;
        var hadError = saveError && (!saveError.key || saveError.key === key);
        var currentDraft = drafts.get(key);
        // Normalize only the submitted target; newer typing remains a draft.
        if (currentDraft && currentDraft.target === submittedTarget) currentDraft.target = change.target || '';
        reanchorDraft(key, change);
        adopt(resp);
        if (isClean(key)) {
          drafts.delete(key);
          savedFlash = { key: key, at: Date.now() };
        }
        if (hadError) saveError = null;
        pump();
        emit();
      }, function (err) {
        if (my !== epoch) return;
        savingKey = null;
        saveQueue = []; // Abort queued siblings: they would reuse a stale revision.
        saveError = { key: key, message: errorMessage(err) };
        emit();
      });
    }
    function saveRow(key) {
      if (!snapshot || loading || flagsSaving || savingGroups) return;
      if (savingKey === key || saveQueue.indexOf(key) !== -1) return;
      if (isClean(key)) return;
      saveQueue.push(key);
      emit();
      pump();
    }

    function setFlag(name, value) {
      if (!snapshot || flagsSaving || savingKey || savingGroups || loading) return false;
      if (typeof value !== 'boolean') return false;
      if (name !== 'familyRouting' && name !== 'fallbackEnabled') return false;
      var payload = {
        revision: snapshot.revision,
        base: { familyRouting: snapshot.familyRouting, fallbackEnabled: snapshot.fallbackEnabled },
        familyRouting: name === 'familyRouting' ? value : snapshot.familyRouting,
        fallbackEnabled: name === 'fallbackEnabled' ? value : snapshot.fallbackEnabled,
      };
      flagsSaving = true;
      flagsError = null;
      emit();
      var my = ++epoch;
      invoke('routing_flags', payload).then(function (resp) {
        if (my !== epoch) return;
        adopt(resp);
        flagsSaving = false;
        emit();
      }, function (err) {
        if (my !== epoch) return;
        flagsSaving = false;
        flagsError = errorMessage(err);
        emit();
      });
      return true;
    }

    return {
      subscribe: subscribe, state: state, refresh: refresh,
      setTarget: setTarget, addFallback: addFallback, removeFallback: removeFallback,
      moveFallback: moveFallback, reorderFallback: reorderFallback, resetDraft: resetDraft,
      saveRow: saveRow, saveGroups: saveGroups, setFlag: setFlag, createAlias: createAlias,
    };
  }


  // ---- Usage tab ---------------------------------------------------------
  var USAGE_FILTER_OPTIONS = { clientType: 'clients', provider: 'providers', model: 'models', route: 'originalModels' };
  var USAGE_FILTER_KEYS = Object.keys(USAGE_FILTER_OPTIONS);
  // Filter keys map to record fields; route matches original_model as a
  // prefix (mirrors the gateway substr comparison).
  var USAGE_FILTER_RECORD_KEY = { clientType: 'clientType', provider: 'provider', model: 'model', route: 'originalModel' };

  function usageQuery(args, filters) {
    return Object.keys(filters).length ? Object.assign({}, args, { filters: filters }) : args;
  }

  function normalizeFilterOptions(options) {
    var result = {};
    Object.values(USAGE_FILTER_OPTIONS).forEach(function (key) {
      var values = options && options[key];
      result[key] = Array.isArray(values) ? Array.from(new Set(values.filter(toStr))) : [];
    });
    return result;
  }

  function usageRow(x) {
    var o = x && typeof x === 'object' ? x : {};
    // A fractional or negative denominator would round in the coverage title,
    // so only a safe non-negative integer counts as a known success total.
    var successCount = Number.isSafeInteger(o.successCount) && o.successCount >= 0 ? o.successCount : null;
    var c = o.covered && typeof o.covered === 'object' ? o.covered : null;
    // Mirror the snapshot-level gating: per-bucket coverage is only meaningful
    // for a strict subset of the bucket's successful requests, and every
    // covered counter must be a safe non-negative integer.
    var covered = c && Number.isSafeInteger(c.requests) && c.requests > 0 && successCount != null && c.requests < successCount
      && ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'].every(function (key) {
        return Number.isSafeInteger(c[key]) && c[key] >= 0;
      })
      ? { requests: c.requests, inputTokens: c.inputTokens, outputTokens: c.outputTokens,
        cacheReadTokens: c.cacheReadTokens, cacheWriteTokens: c.cacheWriteTokens }
      : null;
    return {
      name: toStr(o.name) || '—',
      requests: toNum(o.requests),
      successCount: successCount,
      covered: covered,
      inputTokens: toNum(o.inputTokens),
      effectiveInputTokens: inclusiveInputTokens(o),
      outputTokens: toNum(o.outputTokens),
      cacheReadTokens: toNum(o.cacheReadTokens),
      cacheWriteTokens: toNum(o.cacheWriteTokens),
    };
  }
  function normalizeUsageSnapshot(r) {
    var s = r && typeof r === 'object' ? r : {};
    return {
      period: toStr(s.period),
      ...(s.covered && Number.isSafeInteger(s.covered.requests) && s.covered.requests > 0 && s.covered.requests < s.successCount
        && ['inputTokens', 'outputTokens', 'cacheReadTokens'].every(function (key) { return Number.isSafeInteger(s.covered[key]) && s.covered[key] >= 0; })
        ? { covered: Object.assign({ estimated: s.covered.estimated === true, requests: s.covered.requests, inputTokens: s.covered.inputTokens, outputTokens: s.covered.outputTokens, cacheReadTokens: s.covered.cacheReadTokens },
          Number.isSafeInteger(s.covered.cacheWriteTokens) && s.covered.cacheWriteTokens >= 0 ? { cacheWriteTokens: s.covered.cacheWriteTokens } : {}) } : {}),
      ...(s.historicalInputEstimate === true ? { historicalInputEstimate: true } : {}),
      totalRequests: toNum(s.totalRequests),
      successCount: toNum(s.successCount),
      errorCount: toNum(s.errorCount),
      inputTokens: toNum(s.inputTokens),
      effectiveInputTokens: inclusiveInputTokens(s),
      outputTokens: toNum(s.outputTokens),
      cacheReadTokens: toNum(s.cacheReadTokens),
      cacheWriteTokens: toNum(s.cacheWriteTokens),
      estimatedCount: toNum(s.estimatedCount),
      avgTtftMs: toNum(s.avgTtftMs),
      avgTokensPerSecond: toNum(s.avgTokensPerSecond),
      byModel: Array.isArray(s.byModel) ? s.byModel.map(usageRow) : [],
      byProvider: Array.isArray(s.byProvider) ? s.byProvider.map(usageRow) : [],
      byDay: Array.isArray(s.byDay) ? s.byDay.map(usageRow) : [],
      updatedAt: toNum(s.updatedAt),
    };
  }

  // Core's SQLite buckets use date(timestamp, 'localtime'). Step through local
  // calendar dates so UTC offsets and daylight-saving transitions match them.
  function usageDayKey(end, daysAgo) {
    var date = new Date(end.getFullYear(), end.getMonth(), end.getDate() - daysAgo, 12);
    return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
  }

  function usageTrendRows(rows, dayCount, end) {
    var byDate = new Map(rows.map(function (row) { return [row.name, row]; }));
    var days = [];
    for (var i = dayCount - 1; i >= 0; i--) {
      var name = usageDayKey(end, i);
      days.push(byDate.get(name) || { name: name, inputTokens: 0, outputTokens: 0 });
    }
    return days;
  }

  function createUsageController(options) {
    var invoke = options && options.invoke;
    if (typeof invoke !== 'function') throw new TypeError('createUsageController: 需要 invoke 函数');
    var snapshot = null, loading = false, error = null, period = DEFAULT_USAGE_PERIOD;
    var epoch = 0, trend = null, filters = {}, filterOptions = null, optionsError = null;
    var listeners = new Set();

    function state() {
      return { snapshot: snapshot, loading: loading, error: error, period: period, trend: trend,
        filters: filters, filterOptions: filterOptions, optionsError: optionsError };
    }
    function emit() { var s = state(); listeners.forEach(function (fn) { try { fn(s); } catch { /* Rendering errors do not affect controller state. */ } }); }
    function subscribe(fn) { listeners.add(fn); return function () { listeners.delete(fn); }; }

    function load(p, refreshOptions) {
      if (USAGE_PERIODS.indexOf(p) === -1) return;
      var filtered = Object.keys(filters).length > 0;
      if (period !== p) {
        filterOptions = null;
        optionsError = null;
        if (filtered) snapshot = null;
      }
      period = p;
      loading = true;
      error = null;
      var my = ++epoch;
      var dayCount = p === 'today' || p === '7d' ? 7 : p === '30d' ? 30 : 0;
      trend = dayCount ? { dayCount: dayCount, rows: null, error: null } : null;
      emit();
      invoke('usage_snapshot', usageQuery({ period: p }, filters)).then(function (r) {
        if (my !== epoch) return;
        snapshot = normalizeUsageSnapshot(r);
        if (!filtered) {
          filterOptions = normalizeFilterOptions(r && r.filterOptions);
          optionsError = null;
        }
        loading = false;
        emit();
      }, function (err) {
        if (my !== epoch) return;
        loading = false;
        error = errorMessage(err);
        emit();
      });
      if (trend) {
        invoke('usage_snapshot', usageQuery({ period: dayCount + 'd', trend: true }, filters)).then(function (r) {
          if (my !== epoch) return;
          var end = new Date(r.updatedAt);
          if (!Number.isFinite(end.getTime())) throw new Error('趋势时间无效');
          trend.rows = usageTrendRows(r.byDay.map(usageRow), dayCount, end);
          emit();
        }).catch(function (err) {
          if (my !== epoch) return;
          trend.error = errorMessage(err);
          emit();
        });
      }
      // Only the unfiltered period summary supplies the full dropdown choices.
      if (filtered && (refreshOptions || !filterOptions || optionsError)) {
        invoke('usage_snapshot', { period: p }).then(function (r) {
          if (my !== epoch) return;
          filterOptions = normalizeFilterOptions(r && r.filterOptions);
          optionsError = null;
          emit();
        }, function (err) {
          if (my !== epoch) return;
          optionsError = errorMessage(err);
          emit();
        });
      }
    }

    return {
      subscribe: subscribe, state: state,
      setFilters: function (next) { filters = next; snapshot = null; load(period); },
      setPeriod: function (p) { if (p !== period) load(p); },
      refresh: function () { load(period, true); },
    };
  }


  // ---- Usage records -----------------------------------------------------
  // usage_records({period:'today'|'7d'|'30d'|'all',page,pageSize}) -> paged,
  // whitelisted projections of individual calls. The server never sends
  // responseBody/sessionId/keys; normalizeRecord re-enforces that whitelist
  // on the client before anything renders.

  var RECORDS_PAGE_SIZE = 20;
  var CLIENT_LABELS = { 'claude-code': 'Claude Code', 'zcode': 'ZCode', codex: 'Codex', pi: 'Pi', 'qwen-code': 'Qwen Code', opencode: 'OpenCode', api: 'API' };
  function clientLabel(type) {
    var t = toStr(type);
    return t ? (Object.hasOwn(CLIENT_LABELS, t) ? CLIENT_LABELS[t] : t) : '未知';
  }
  function normalizeRecord(r) {
    var o = r && typeof r === 'object' ? r : {};
    return {
      timestamp: toStr(o.timestamp),
      provider: toStr(o.provider) || '—',
      model: toStr(o.model) || '—',
      originalModel: toStr(o.originalModel),
      upstreamModel: toStr(o.upstreamModel),
      modelFamily: toStr(o.modelFamily),
      clientType: toStr(o.clientType),
      scenarioType: toStr(o.scenarioType) || 'default',
      inputTokens: toNum(o.inputTokens),
      effectiveInputTokens: inclusiveInputTokens(o),
      outputTokens: toNum(o.outputTokens),
      cacheReadTokens: toNum(o.cacheReadTokens),
      cacheWriteTokens: toNum(o.cacheWriteTokens),
      ttftMs: toNum(o.ttftMs),
      tokensPerSecond: toNum(o.tokensPerSecond),
      durationMs: toNum(o.durationMs),
      status: o.status === 'error' ? 'error' : 'success',
      usageEstimated: o.usageEstimated === true,
      errorMessage: toStr(o.errorMessage),
    };
  }
  function normalizeRecordsPage(r) {
    var s = r && typeof r === 'object' ? r : {};
    return {
      period: toStr(s.period),
      page: toNum(s.page),
      pageSize: toNum(s.pageSize),
      total: toNum(s.total),
      records: Array.isArray(s.records) ? s.records.map(normalizeRecord) : [],
    };
  }
  // Model column shows the routing chain originalModel → model → upstreamModel;
  // adjacent identical legs collapse so an unchanged route doesn't read as a
  // "m → m" hop (mirrors the Web usage table). The route column shows the
  // family/scenario tag only.
  function modelChain(r) {
    var o = r && typeof r === 'object' ? r : {};
    var model = toStr(o.model) || '—';
    var legs = [toStr(o.originalModel) || model, model];
    var upstream = toStr(o.upstreamModel);
    if (upstream && upstream !== model) legs.push(upstream);
    var out = [];
    for (var i = 0; i < legs.length; i++) {
      if (out.length && out[out.length - 1] === legs[i]) continue;
      out.push(legs[i]);
    }
    return out.join(' → ');
  }
  // byModel arrives sorted by request count; charts rank by total tokens.
  function inclusiveInputTokens(row) {
    if (row.effectiveInputTokens !== undefined) return toNum(row.effectiveInputTokens);
    // Legacy raw input is unambiguous only with no recorded cache activity.
    return row.cacheReadTokens || row.cacheWriteTokens ? null : toNum(row.inputTokens);
  }
  function cacheMissInputTokens(row) {
    var input = inclusiveInputTokens(row);
    return input == null ? null : input - (row.cacheReadTokens || 0);
  }
  function rowTotalTokens(row) {
    var input = inclusiveInputTokens(row);
    if (input === null || row.outputTokens === null) return null;
    return input + row.outputTokens;
  }
  // Partial coverage for a fail-closed bucket: the gateway reports per-bucket
  // covered sums over the confirmable subset only. Returns null unless the row
  // is fail-closed AND carries strict-subset coverage, so fully-known rows and
  // legacy gateways render exactly as before. All returned columns describe
  // the SAME covered subset, keeping the row internally consistent.
  function partialRowTokens(row) {
    if (!row || rowTotalTokens(row) !== null) return null;
    var c = row.covered;
    if (!c || typeof c !== 'object') return null;
    var requests = toNum(c.requests), input = toNum(c.inputTokens), output = toNum(c.outputTokens);
    var read = toNum(c.cacheReadTokens), write = toNum(c.cacheWriteTokens);
    var success = toNum(row.successCount);
    if (requests == null || input == null || output == null || read == null || success == null) return null;
    if (requests <= 0 || requests >= success || read > input) return null;
    return { requests: requests, success: success, miss: input - read, output: output,
      read: read, write: write, total: input + output };
  }

  function topModelsByTotal(rows, limit) {
    var list = (Array.isArray(rows) ? rows : []).slice();
    list.sort(function (a, b) {
      var ta = rowTotalTokens(a) ?? -1;
      var tb = rowTotalTokens(b) ?? -1;
      return tb - ta;
    });
    return typeof limit === 'number' ? list.slice(0, limit) : list;
  }

  function createRecordsController(options) {
    var invoke = options && options.invoke;
    if (typeof invoke !== 'function') throw new TypeError('createRecordsController: 需要 invoke 函数');
    var period = DEFAULT_USAGE_PERIOD, filters = {}, page = 1, pageSize = RECORDS_PAGE_SIZE;
    var data = null, loading = false, error = null;
    var epoch = 0;
    var listeners = new Set();

    function state() {
      var total = data ? data.total : null;
      return {
        period: period, filters: filters, page: page, pageSize: pageSize,
        data: data, loading: loading, error: error,
        total: total,
        totalPages: total === null ? null : Math.max(1, Math.ceil(total / pageSize)),
        canPrev: page > 1,
        canNext: total !== null && page * pageSize < total,
      };
    }
    function emit() { var s = state(); listeners.forEach(function (fn) { try { fn(s); } catch { /* Rendering errors do not affect controller state. */ } }); }
    function subscribe(fn) { listeners.add(fn); return function () { listeners.delete(fn); }; }

    function load() {
      loading = true;
      error = null;
      emit();
      var my = ++epoch;
      invoke('usage_records', usageQuery({ period: period, page: page, pageSize: pageSize }, filters)).then(function (r) {
        if (my !== epoch) return;
        data = normalizeRecordsPage(r);
        loading = false;
        emit();
      }, function (err) {
        if (my !== epoch) return;
        loading = false;
        error = errorMessage(err);
        emit();
      });
    }

    return {
      subscribe: subscribe, state: state,
      setFilters: function (next) { filters = next; data = null; page = 1; load(); },
      setPeriod: function (p) {
        if (USAGE_PERIODS.indexOf(p) === -1 || p === period) return;
        period = p;
        data = null;
        page = 1; // a new period always starts from the first page
        load();
      },
      prev: function () { if (page <= 1) return; page -= 1; load(); },
      next: function () {
        var total = data ? data.total : null;
        if (total === null || page * pageSize >= total) return;
        page += 1;
        load();
      },
      refresh: load,
    };
  }


  // ---- Clients tab -------------------------------------------------------
  // clients_snapshot() / clients_update({id,action:'enable'|'disable'|'restore'})
  // Operations are strictly per-client; restore requires an explicit local
  // confirmation and there is no bulk apply.

  function normalizeClientsResponse(r) {
    var s = r && typeof r === 'object' ? r : {};
    var list = Array.isArray(s.clients) ? s.clients : [];
    return {
      clients: list.map(function (c) {
        var o = c && typeof c === 'object' ? c : {};
        return {
          id: toStr(o.id) || '',
          name: toStr(o.name) || toStr(o.id) || '未知客户端',
          enabled: o.enabled === true,
          managed: o.managed === true,
          exists: o.exists !== false,
          activeModel: toStr(o.activeModel),
          modelAlias: toStr(o.modelAlias),
        };
      }),
      success: s.success !== false,
      message: toStr(s.message),
    };
  }

  function createClientsController(options) {
    var invoke = options && options.invoke;
    if (typeof invoke !== 'function') throw new TypeError('createClientsController: 需要 invoke 函数');
    var snapshot = null, loading = false, error = null;
    var pending = null; // {id, action}
    var rowError = null; // {id, message}
    var confirmId = null;
    var epoch = 0;
    var listeners = new Set();

    function state() {
      return { snapshot: snapshot, loading: loading, error: error, pending: pending, rowError: rowError, confirmId: confirmId };
    }
    function emit() { var s = state(); listeners.forEach(function (fn) { try { fn(s); } catch { /* Rendering errors do not affect controller state. */ } }); }
    function subscribe(fn) { listeners.add(fn); return function () { listeners.delete(fn); }; }

    function refresh() {
      if (loading || pending) return;
      loading = true;
      error = null;
      emit();
      var my = ++epoch;
      invoke('clients_snapshot').then(function (r) {
        if (my !== epoch) return;
        snapshot = normalizeClientsResponse(r);
        loading = false;
        emit();
      }, function (err) {
        if (my !== epoch) return;
        loading = false;
        error = errorMessage(err);
        emit();
      });
    }

    function performUpdate(id, action) {
      if (!snapshot || pending || loading) return false;
      // An open restore confirmation blocks other mutations until confirmed or cancelled.
      if (confirmId !== null) return false;
      if (['enable', 'disable', 'restore'].indexOf(action) === -1) return false;
      var known = snapshot.clients.some(function (c) { return c.id === id; });
      if (!known) return false;
      pending = { id: id, action: action };
      rowError = null;
      confirmId = null;
      emit();
      var my = ++epoch;
      invoke('clients_update', { id: id, action: action }).then(function (r) {
        if (my !== epoch) return;
        pending = null;
        var resp = normalizeClientsResponse(r);
        snapshot = resp;
        if (resp.success === false) {
          rowError = { id: id, message: resp.message || '部分客户端操作未成功' };
        }
        emit();
      }, function (err) {
        if (my !== epoch) return;
        pending = null;
        rowError = { id: id, message: errorMessage(err) };
        emit();
      });
      return true;
    }

    return {
      subscribe: subscribe, state: state, refresh: refresh,
      connect: function (id) { return performUpdate(id, 'enable'); },
      disconnect: function (id) { return performUpdate(id, 'disable'); },
      // Restore rewrites the client's config file, so it must be confirmed
      // through requestRestore/confirmRestore; never auto-enabled.
      requestRestore: function (id) {
        if (pending || !snapshot) return false;
        if (!snapshot.clients.some(function (c) { return c.id === id && c.managed; })) return false;
        confirmId = id;
        emit();
        return true;
      },
      cancelRestore: function () {
        if (confirmId === null) return false;
        confirmId = null;
        emit();
        return true;
      },
      confirmRestore: function (id) {
        if (confirmId !== id) return false;
        confirmId = null; // close the strip before performing the mutation
        return performUpdate(id, 'restore');
      },
    };
  }


  // ---- Service state -----------------------------------------------------
  // service_snapshot() / service_action({action:'start'|'stop'}).
  // Stop only ever targets a desktop-owned child process; an external
  // gateway is never stopped from here (UI disables it, Rust rejects it).

  var SERVICE_MODES = ['owned', 'external', 'stopped', 'starting', 'error'];
  function normalizeServiceState(r) {
    var s = r && typeof r === 'object' ? r : {};
    var mode = SERVICE_MODES.indexOf(s.mode) !== -1 ? s.mode : null;
    return { mode: mode, running: s.running === true, message: toStr(s.message) };
  }

  function serviceView(service) {
    var s = service && SERVICE_MODES.indexOf(service.mode) !== -1 ? service : null;
    var mode = s ? s.mode : null;
    if (mode === null) {
      return { label: '服务状态未知', tone: 'muted', canStart: false, canStop: false, startTitle: '服务状态未知，请先刷新', stopTitle: '服务状态未知' };
    }
    if (mode === 'owned') {
      if (s.running) {
        return { label: '托管服务 · 运行中', tone: 'ok', canStart: false, canStop: true, startTitle: '服务已在运行', stopTitle: '停止由桌面启动的网关服务' };
      }
      return { label: '托管服务 · 已停止', tone: 'muted', canStart: true, canStop: false, startTitle: '启动桌面托管的网关服务', stopTitle: '服务未在运行' };
    }
    if (mode === 'external') {
      return { label: '外部服务 · 运行中', tone: 'ok', canStart: false, canStop: false, startTitle: '服务已在运行', stopTitle: '外部启动的网关服务不能从这里停止' };
    }
    if (mode === 'starting') {
      return { label: '服务启动中…', tone: 'warn', canStart: false, canStop: false, startTitle: '服务启动中', stopTitle: '服务启动中' };
    }
    if (mode === 'stopped') {
      return { label: '服务已停止', tone: 'muted', canStart: true, canStop: false, startTitle: '启动桌面托管的网关服务', stopTitle: '服务未在运行' };
    }
    // error
    return { label: '服务异常', tone: 'warn', canStart: true, canStop: false, startTitle: '再次尝试启动服务', stopTitle: '服务未在运行' };
  }
  function quitTitleFor(service) {
    var mode = service && SERVICE_MODES.indexOf(service.mode) !== -1 ? service.mode : null;
    if (mode === 'external') return '退出桌面应用；外部启动的网关服务不受影响';
    return '退出桌面应用；由本应用启动的网关服务会一并停止';
  }

  function createServiceController(options) {
    var invoke = options && options.invoke;
    if (typeof invoke !== 'function') throw new TypeError('createServiceController: 需要 invoke 函数');
    var service = null, loading = false, pending = null, error = null;
    var epoch = 0;
    var listeners = new Set();

    function state() {
      return { service: service, loading: loading, pending: pending, error: error };
    }
    function emit() { var s = state(); listeners.forEach(function (fn) { try { fn(s); } catch { /* Rendering errors do not affect controller state. */ } }); }
    function subscribe(fn) { listeners.add(fn); return function () { listeners.delete(fn); }; }

    function refresh() {
      if (loading || pending) return;
      loading = true;
      error = null;
      emit();
      var my = ++epoch;
      invoke('service_snapshot').then(function (r) {
        if (my !== epoch) return;
        service = normalizeServiceState(r);
        loading = false;
        emit();
      }, function (err) {
        if (my !== epoch) return;
        loading = false;
        error = errorMessage(err);
        emit();
      });
    }

    function action(a) {
      if (pending || loading || (a !== 'start' && a !== 'stop')) return false;
      var view = serviceView(service);
      if ((a === 'start' && !view.canStart) || (a === 'stop' && !view.canStop)) return false;
      pending = a;
      error = null;
      emit();
      var my = ++epoch;
      invoke('service_action', { action: a }).then(function (r) {
        if (my !== epoch) return;
        service = normalizeServiceState(r);
        pending = null;
        emit();
      }, function (err) {
        if (my !== epoch) return;
        pending = null;
        error = errorMessage(err);
        emit();
      });
      return true;
    }

    return { subscribe: subscribe, state: state, refresh: refresh, action: action };
  }


  // ---- Preview mode (?preview=1 without Tauri) ---------------------------
  // In-memory fixtures covering every contract command, so the panel is fully
  // browsable outside Tauri. Never used when window.__TAURI__ is present.

  function bindAutostart(invoke, toggle, message) {
    var pending = false;
    async function sync(requested) {
      if (!invoke || pending) return;
      pending = true;
      toggle.disabled = true;
      var writeFailed = false;
      if (typeof requested === 'boolean') {
        try { await invoke('login_start_set', { enabled: requested }); }
        catch { writeFailed = true; }
      }
      try {
        toggle.checked = await invoke('login_start_status');
        toggle.indeterminate = false;
        toggle.disabled = false;
        message.textContent = writeFailed || (typeof requested === 'boolean' && toggle.checked !== requested)
          ? '未能更改开机启动设置' : '';
      } catch {
        toggle.indeterminate = true;
        message.textContent = '无法读取开机启动状态，请点击刷新重试';
      } finally { pending = false; }
    }
    toggle.addEventListener('change', function () { return sync(toggle.checked); });
    return function () { return sync(); };
  }

  function createPreviewInvoke() {
    var loginStart = false;
    var settingsPreview = typeof GeneralSettingsUI !== 'undefined' ? GeneralSettingsUI.preview() : null;
    var rev = 1;
    var routing = {
      providers: [
        { name: 'alpha.example.com', enabled: true, models: ['claude-opus-4-5', 'claude-sonnet-4-5'] },
        { name: 'beta.example.com', enabled: true, models: ['gemini-3-pro', 'glm-5'] },
        { name: 'gamma.example.com', enabled: false, models: ['model'] },
      ],
      routes: [
        { scope: 'global', field: 'default', target: 'alpha.example.com,claude-sonnet-4-5', fallback: ['beta.example.com,gemini-3-pro'] },
        { scope: 'global', field: 'background', target: 'beta.example.com,glm-5', fallback: [] },
        { scope: 'global', field: 'think', target: 'alpha.example.com,claude-opus-4-5', fallback: [] },
        { scope: 'opus', field: 'default', target: 'alpha.example.com,claude-opus-4-5', fallback: ['alpha.example.com,claude-sonnet-4-5', 'beta.example.com,gemini-3-pro'] },
        { scope: 'sonnet', field: 'default', target: 'alpha.example.com,claude-sonnet-4-5', fallback: [] },
        { scope: 'models', field: 'glm-5', target: 'beta.example.com,glm-5', fallback: [] },
      ],
      familyRouting: true,
      fallbackEnabled: true,
      revision: 'rev-1',
    };
    var projectsPreview = typeof ProjectsUI !== 'undefined' ? ProjectsUI.createPreviewProjects(routing.providers) : null;
    var previewDay = new Date();
    var clients = {
      clients: [
        { id: 'claudeCode', name: 'Claude Code', enabled: true, managed: true, exists: true, activeModel: 'claude-sonnet-4-5', modelAlias: 'claude-sonnet-4-5' },
        { id: 'codex', name: 'Codex', enabled: true, managed: true, exists: true, activeModel: 'gpt-5-codex', modelAlias: null },
        { id: 'pi', name: 'Pi', enabled: false, managed: true, exists: true, activeModel: null, modelAlias: null },
        { id: 'qwenCode', name: 'Qwen Code', enabled: false, managed: false, exists: false, activeModel: null, modelAlias: null },
        { id: 'opencode', name: 'OpenCode', enabled: true, managed: true, exists: true, activeModel: 'claude-opus-4-5', modelAlias: null },
      ],
      success: true,
      message: null,
    };
    var service = { mode: 'owned', running: true, message: '' };
    // Coding Plan credentials preview: fake in-memory values only; the DTO
    // never carries them, mirroring the Rust projection.
    var credentials = { providers: [{ name: '火山agent plan', configured: false }] };
    var credentialKeys = { accessKey: '', secretKey: '' };

    // Deterministic record fixtures spanning several pages (45/132/260 items)
    // with one stable error record and one estimated record on the first page.
    var RECORD_PROVIDERS = ['alpha.example.com', 'beta.example.com'];
    var RECORD_CLIENTS = ['claude-code', 'codex', 'pi'];
    var RECORD_CHAINS = [
      { original: null, model: 'claude-sonnet-4-5', upstream: null, family: 'sonnet' },
      { original: 'claude-opus-4-5', model: 'glm-5', upstream: 'glm-5-air', family: 'opus' },
      { original: 'gpt-5-codex', model: 'gpt-5-codex', upstream: null, family: null },
    ];
    var RECORD_COUNTS = { today: 45, '7d': 132, '30d': 260, all: 320 };
    function previewRecords() {
      var n = RECORD_COUNTS.all;
      var records = [];
      for (var i = 0; i < n; i++) {
        var chain = RECORD_CHAINS[i % RECORD_CHAINS.length];
        var failed = i === 4; // stable error record on the first page
        // Keep each period a prefix of the same newest-first history.
        var daysAgo = 0;
        if (i >= RECORD_COUNTS['30d']) daysAgo = 30 + i - RECORD_COUNTS['30d'];
        else if (i >= RECORD_COUNTS['7d']) daysAgo = 7 + Math.floor((i - RECORD_COUNTS['7d']) / 6);
        else if (i >= RECORD_COUNTS.today) daysAgo = 1 + Math.floor((i - RECORD_COUNTS.today) / 15);
        var timestamp = new Date(previewDay);
        timestamp.setDate(timestamp.getDate() - daysAgo);
        timestamp.setMilliseconds(Math.max(0, timestamp.getMilliseconds() - i));
        records.push({
          timestamp: timestamp.toISOString(),
          provider: RECORD_PROVIDERS[i % RECORD_PROVIDERS.length],
          model: chain.model,
          originalModel: chain.original,
          upstreamModel: chain.upstream,
          modelFamily: chain.family,
          clientType: RECORD_CLIENTS[i % RECORD_CLIENTS.length],
          scenarioType: i % 4 === 0 ? 'background' : 'default',
          inputTokens: 1200 + (i % 7) * 350,
          effectiveInputTokens: 1200 + (i % 7) * 350 + (i % 3) * 900 + (i % 2) * 400,
          outputTokens: 300 + (i % 5) * 120,
          cacheReadTokens: (i % 3) * 900,
          cacheWriteTokens: (i % 2) * 400,
          ttftMs: failed ? null : 420 + (i % 6) * 95,
          tokensPerSecond: failed ? null : 18 + (i % 5) * 4.5,
          durationMs: 1800 + (i % 9) * 700,
          status: failed ? 'error' : 'success',
          usageEstimated: i === 8, // stable estimated record on the first page
          errorMessage: failed ? '上游提供方返回 429，重试 3 次后仍失败' : null,
        });
      }
      return records;
    }
    var previewUsageRecords = previewRecords();
    function recordsFor(period, filters) {
      return previewUsageRecords.slice(0, RECORD_COUNTS[period]).filter(function (record) {
        return USAGE_FILTER_KEYS.every(function (key) {
          var wanted = filters && filters[key];
          if (!wanted) return true;
          var value = record[USAGE_FILTER_RECORD_KEY[key]];
          return key === 'route' ? String(value || '').indexOf(wanted) === 0 : value === wanted;
        });
      });
    }

    function previewUsageSnapshot(period, filters) {
      var records = recordsFor(period, filters);
      var successes = records.filter(function (r) { return r.status === 'success'; });
      var tokenKeys = ['inputTokens', 'effectiveInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];
      function tokenTotals(rows) {
        var totals = {};
        tokenKeys.forEach(function (key) {
          totals[key] = rows.reduce(function (sum, r) { return sum + (r.status === 'success' ? r[key] : 0); }, 0);
        });
        return totals;
      }
      function buckets(keyOf) {
        var grouped = new Map();
        records.forEach(function (r) {
          var name = keyOf(r);
          if (!grouped.has(name)) grouped.set(name, []);
          grouped.get(name).push(r);
        });
        return Array.from(grouped, function (entry) {
          return Object.assign({ name: entry[0], requests: entry[1].length }, tokenTotals(entry[1]));
        });
      }
      function average(key) {
        return successes.length ? successes.reduce(function (sum, r) { return sum + r[key]; }, 0) / successes.length : null;
      }
      var filterOptions = {};
      USAGE_FILTER_KEYS.forEach(function (key) {
        var recordKey = USAGE_FILTER_RECORD_KEY[key];
        filterOptions[USAGE_FILTER_OPTIONS[key]] = Array.from(new Set(records.map(function (r) { return r[recordKey]; }).filter(toStr))).sort();
      });
      return Object.assign(tokenTotals(records), {
        period: period, totalRequests: records.length, successCount: successes.length, errorCount: records.length - successes.length,
        estimatedCount: successes.filter(function (r) { return r.usageEstimated; }).length,
        avgTtftMs: average('ttftMs'), avgTokensPerSecond: average('tokensPerSecond'),
        byModel: buckets(function (r) { return r.model; }), byProvider: buckets(function (r) { return r.provider; }),
        byDay: buckets(function (r) { return usageDayKey(new Date(r.timestamp), 0); }).reverse(),
        updatedAt: previewDay.getTime(), filterOptions: filterOptions,
      });
    }

    function copy(v) { return JSON.parse(JSON.stringify(v)); }
    function delay(v) { return new Promise(function (resolve) { setTimeout(function () { resolve(v); }, 120); }); }
    var pluginsPreview = typeof PluginsUI !== 'undefined' ? PluginsUI.createPreviewPlugins(function (v) { return delay(copy(v)); }) : null;
    function bump() { rev += 1; routing.revision = 'rev-' + rev; }

    function previewQuotaProviders(now) {
      var h = function (n) { return new Date(now + n * 3600e3).toISOString(); };
      return [
        { name: 'alpha.example.com', enabled: true, plan: 'Pro', status: 'ready', message: null, updatedAt: now - 5e3, windows: [
          { label: '五小时', used: 12.3, limit: 45, remaining: 32.7, unit: '次', resetAt: h(3) },
          { label: '每周', used: 210, limit: 1000, remaining: 790, unit: '次', resetAt: h(74) },
          { label: '余额', used: null, limit: null, remaining: 8.4, unit: 'USD', resetAt: null }] },
        { name: 'beta.example.com', enabled: true, plan: null, status: 'ready', message: null, updatedAt: now - 8e3, windows: [
          { label: '五小时', used: null, limit: 60, remaining: 18, unit: '次', resetAt: h(1.2) }] },
        { name: 'gamma.example.com', enabled: false, plan: 'Team', status: 'ready', message: null, updatedAt: now - 15e3, windows: [
          { label: '每月', used: 5, limit: 200, remaining: 195, unit: '次', resetAt: new Date(now - 3600e3).toISOString() }] },
        { name: 'delta.example.com', enabled: true, managed: false, plan: null, status: 'unsupported', message: '该提供方未提供额度查询接口', windows: [], updatedAt: null },
        { name: 'epsilon.example.com', enabled: true, managed: true, plan: null, status: 'reauth', message: '登录已过期，请重新授权后查看额度', windows: [], updatedAt: null },
        { name: 'zeta.example.com', enabled: true, plan: null, status: 'cooling', message: '触发限流，冷却中', updatedAt: now - 20e3, windows: [
          { label: '五小时', used: 58, limit: 60, remaining: 2, unit: '次', resetAt: h(0.5) }] },
        { name: 'eta.example.com', enabled: true, plan: null, status: 'ready', message: null, updatedAt: null, windows: [
          { label: '五小时', used: null, limit: null, remaining: null, unit: null, resetAt: null }] },
        { name: '火山agent plan', enabled: true, plan: null, status: 'unavailable', message: '未提供可用额度数据（来源未声明查询能力）', windows: [], updatedAt: null },
      ];
    }
    var codexPreviewTier = 'follow';
    var quotaProviders = previewQuotaProviders(Date.now());
    var codexQuota = { name: CODEX_PROVIDER_NAME, enabled: true, codexResetEligible: true, plan: 'Plus', status: 'ready',
      windows: [{ label: '5 小时', used: 80, limit: 100, remaining: 20, unit: '%' }], updatedAt: Date.now() };
    quotaProviders.push(codexQuota);
    var resetAccountRevision = 'fa5f9800-4e33-42cd-a3b0-6094ca8702d3';
    var resetCredit = { id: 'preview-credit', status: 'available', expiresAt: Date.now() + 7 * 86400e3 };

    var providerDetails = new Map(quotaProviders.map(function (row) {
      var route = routing.providers.find(function (p) { return p.name === row.name; });
      return [row.name, { name: row.name, baseUrl: 'https://example.com/v1', models: route ? route.models.slice() : ['model'], managed: row === codexQuota, transformer: null, transformerProtected: false }];
    }));

    var previewCatalog = { names: ['OpenAI', 'customparams'], parameterizedNames: ['customparams'] };

    function applyPreviewRoute(change) {
      var idx = routing.routes.findIndex(function (route) {
        return route.scope === change.scope && route.field === change.field;
      });
      var target = typeof change.target === 'string' ? change.target.trim() || null : null;
      var fallback = Array.isArray(change.fallback)
        ? change.fallback.map(function (f) { return typeof f === 'string' ? f.trim() : ''; }).filter(Boolean)
        : (idx !== -1 ? routing.routes[idx].fallback : []);
      var entry = { scope: change.scope, field: change.field, target: target, fallback: fallback };
      if (!target && !fallback.length) {
        if (idx !== -1) routing.routes.splice(idx, 1);
      } else if (idx === -1) routing.routes.push(entry);
      else routing.routes[idx] = entry;
    }

    var STALE_MSG = '路由配置已被其他程序修改，请刷新后重试';
    return function (cmd, args) {
      var a = args && typeof args === 'object' ? args : {};
      if (cmd.indexOf('general_settings_') === 0 && settingsPreview) return settingsPreview(cmd, args);
      if (cmd.indexOf('projects_') === 0 && projectsPreview) return projectsPreview(cmd, args);
      if (cmd.indexOf('plugin_') === 0 && pluginsPreview) return pluginsPreview.invoke(cmd, a);
      if (cmd === 'login_start_status') return Promise.resolve(loginStart);
      if (cmd === 'login_start_set') {
        loginStart = a.enabled;
        return Promise.resolve();
      }
      if (cmd === 'codex_service_tier_get') return delay({ tier: codexPreviewTier });
      if (cmd === 'codex_service_tier_set') {
        if (!['follow', 'standard', 'priority'].includes(a.tier)) return Promise.reject(new Error('无效的服务层级'));
        codexPreviewTier = a.tier;
        return delay({ tier: codexPreviewTier });
      }
      if (cmd === 'quota_snapshot') {
        return delay({ providers: copy(quotaProviders), updatedAt: Date.now() - 2e3, online: true, error: null });
      }
      if (cmd === 'codex_reset_credits') return delay({ accountRevision: resetAccountRevision, availableCount: resetCredit.status === 'available' ? 1 : 0, credits: [copy(resetCredit)] });
      if (cmd === 'codex_reset_consume') {
        if (Object.keys(a).length !== 2 || !isAccountRevision(a.accountRevision) || typeof a.creditId !== 'string' ||
            !a.creditId.trim() || a.creditId.length > 256 || /[\x00-\x1f\x7f-\x9f]/.test(a.creditId)) return Promise.reject(new Error('codex_reset_invalid'));
        if (a.accountRevision !== resetAccountRevision) return Promise.reject(new Error('codex_reset_account_changed'));
        if (a.creditId !== resetCredit.id || resetCredit.status !== 'available') return delay({ outcome: 'no_credit', windowsReset: 0 });
        resetCredit.status = 'redeemed';
        codexQuota.windows[0].used = 0;
        codexQuota.windows[0].remaining = 100;
        codexQuota.updatedAt = Date.now();
        return delay({ outcome: 'reset', windowsReset: 1, availableCount: 0 });
      }
      if (cmd === 'provider_transformers') return delay(copy(previewCatalog));
      if (cmd === 'provider_set_enabled') {
        if (typeof a.name !== 'string' || typeof a.enabled !== 'boolean') return Promise.reject(new Error('PROVIDER_INVALID'));
        var target = quotaProviders.find(function (p) { return p.name === a.name; });
        if (!target) return Promise.reject(new Error('PROVIDER_UNAVAILABLE'));
        if (target.managed === true) return Promise.reject(new Error('PROVIDER_MANAGED'));
        target.enabled = a.enabled;
        var routeProvider = routing.providers.find(function (p) { return p.name === a.name; });
        if (routeProvider) { routeProvider.enabled = a.enabled; bump(); }
        return delay({ name: a.name });
      }
      if (cmd === 'provider_get') {
        var detail = providerDetails.get(a.name);
        if (detail && detail.managed) return Promise.reject(new Error('PROVIDER_MANAGED'));
        return detail ? delay(copy(detail)) : Promise.reject(new Error('PROVIDER_UNAVAILABLE'));
      }
      if (cmd === 'provider_add' || cmd === 'provider_update') {
        var editing = cmd === 'provider_update';
        var provider = a.provider;
        if (providerInputError(provider, editing)) return Promise.reject(new Error('PROVIDER_INVALID'));
        var name = provider.name.trim();
        var previous = editing && providerDetails.get(a.name);
        if (editing && !previous) return Promise.reject(new Error('PROVIDER_UNAVAILABLE'));
        if (previous && previous.managed) return Promise.reject(new Error('PROVIDER_MANAGED'));
        if (editing && name !== a.name) return Promise.reject(new Error('PROVIDER_INVALID'));
        var row = editing && quotaProviders.find(function (p) { return p.name === a.name; });
        if (quotaProviders.some(function (p) { return p !== row && p.name.toLowerCase() === name.toLowerCase(); })) {
          return Promise.reject(new Error('PROVIDER_DUPLICATE'));
        }
        var models = provider.models.map(function (m) { return m.trim(); });
        var managed = name === 'ccr' || (provider.apiKey || '').trim().startsWith('ccr-managed-');
        var transformer = previous ? previous.transformer : null;
        var transformerProtected = previous ? previous.transformerProtected : false;
        if (provider.transformer !== undefined) {
          var chain = provider.transformer === null ? [] : provider.transformer.use;
          var validName = function (value) {
            return typeof value === 'string' && value.trim() && Array.from(value.trim()).length <= 64 && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
          };
          if (provider.transformer === null ? !editing :
              Object.keys(provider.transformer).length !== 1 || !Array.isArray(chain) || !chain.length || chain.length > 8 || chain.some(function (item) {
                if (!Array.isArray(item)) return !validName(item);
                return item.length !== 2 || !validName(item[0]) || !previewCatalog.parameterizedNames.includes(item[0].trim()) ||
                  !item[1] || typeof item[1] !== 'object' || Array.isArray(item[1]) || new TextEncoder().encode(JSON.stringify(item[1])).length > 2048;
              })) return Promise.reject(new Error('PROVIDER_INVALID'));
          transformerProtected = chain.some(Array.isArray);
          transformer = chain.length ? { use: chain.map(function (item) { return (Array.isArray(item) ? item[0] : item).trim(); }) } : null;
        }
        providerDetails.set(name, { name: name, baseUrl: provider.baseUrl.trim(), models: models, managed: managed,
          transformer: transformer, transformerProtected: transformerProtected });
        if (!row) quotaProviders.push({ name: name, enabled: true, plan: null, status: 'unsupported', message: null, updatedAt: null, windows: [] });
        var route = editing && routing.providers.find(function (p) { return p.name === a.name; });
        if (route) route.models = models;
        else routing.providers.push({ name: name, models: models, enabled: !row || row.enabled });
        bump();
        return delay({ name: name });
      }
      if (cmd === 'routing_snapshot') return delay(copy(routing));
      if (cmd === 'routing_save') {
        var change = a.change && typeof a.change === 'object' ? a.change : {};
        if (change.revision !== routing.revision || (change.base && typeof change.base === 'object')) {
          // Mirror the native rule: EVERY change carrying a base is checked
          // against the live slots (the fast path only applies to base-less
          // changes), because a dirty draft shows its draft value — revision
          // equality does not prove the user saw the live slot value.
          var route = findRoute(routing, change.scope, change.field);
          var base = change.base && typeof change.base === 'object' ? change.base : null;
          // An absent slot reads as null target / empty fallback, mirroring the
          // native stale_conflict: a brand-new alias has no route yet and its
          // null base target matches the absent slot (creation must succeed).
          var liveTarget = route ? (route.target || null) : null;
          var liveFallback = route ? route.fallback : [];
          var targetIntact = !!base && liveTarget === (base.target || null);
          var fallbackIntact = !base || base.fallback == null || arrayEq(liveFallback, base.fallback);
          if (!targetIntact || !fallbackIntact) return Promise.reject(new Error(STALE_MSG));
        }
        if (ROUTING_SCOPES.indexOf(change.scope) === -1) return Promise.reject(new Error('路由范围无效'));
        if (typeof change.field !== 'string' || !change.field) return Promise.reject(new Error('路由字段无效'));
        applyPreviewRoute(change);
        bump();
        return delay(copy(routing));
      }
      if (cmd === 'routing_save_groups') {
        var changes = Array.isArray(a.changes) ? a.changes : [];
        var seen = new Set();
        if (!changes.length || changes.some(function (change) {
          if (!change || typeof change.field !== 'string') return true;
          var key = routeKey(change.scope, change.field.trim());
          if (!isModelGroupKey(key) || seen.has(key)) return true;
          seen.add(key);
          return false;
        })) return Promise.reject(new Error('模型组修改无效'));
        var staleGroups = changes.some(function (change) {
          if (change.revision === routing.revision && !(change.base && typeof change.base === 'object')) return false;
          var route = findRoute(routing, change.scope, change.field);
          var base = change.base && typeof change.base === 'object' ? change.base : null;
          var liveTarget = route ? (route.target || null) : null;
          var liveFallback = route ? route.fallback : [];
          var targetIntact = !!base && liveTarget === (base.target || null);
          var fallbackIntact = !base || base.fallback == null || arrayEq(liveFallback, base.fallback);
          return !targetIntact || !fallbackIntact;
        });
        if (staleGroups) return Promise.reject(new Error(STALE_MSG));
        changes.forEach(function (change) {
          applyPreviewRoute(Object.assign({}, change, { field: change.field.trim() }));
        });
        bump();
        return delay(copy(routing));
      }
      if (cmd === 'routing_flags') {
        if (a.revision !== routing.revision) {
          var flagsBase = a.base && typeof a.base === 'object' ? a.base : null;
          var flagsIntact = flagsBase
            && routing.familyRouting === (flagsBase.familyRouting === true)
            && routing.fallbackEnabled === (flagsBase.fallbackEnabled === true);
          if (!flagsIntact) return Promise.reject(new Error(STALE_MSG));
        }
        routing.familyRouting = a.familyRouting === true;
        routing.fallbackEnabled = a.fallbackEnabled === true;
        bump();
        return delay(copy(routing));
      }
      if (cmd === 'usage_snapshot') {
        var period = USAGE_PERIODS.indexOf(a.period) !== -1 ? a.period : 'today';
        return delay(previewUsageSnapshot(period, a.filters));
      }
      if (cmd === 'usage_records') {
        // Mirrors the native contract: invalid period is a fixed error, page
        // clamps to >=1 and pageSize clamps to 1..50 with default 20.
        if (USAGE_PERIODS.indexOf(a.period) === -1) return Promise.reject(new Error('统计周期无效'));
        var recPage = Math.max(1, Math.floor(Number(a.page) || 1));
        var recSize = Math.min(50, Math.max(1, Math.floor(Number(a.pageSize) || RECORDS_PAGE_SIZE)));
        var all = recordsFor(a.period, a.filters);
        var recStart = (recPage - 1) * recSize;
        return delay({ period: a.period, page: recPage, pageSize: recSize, total: all.length, records: all.slice(recStart, recStart + recSize) });
      }
      if (cmd === 'clients_snapshot') return delay(copy(clients));
      if (cmd === 'clients_update') {
        var client = null;
        for (var j = 0; j < clients.clients.length; j++) if (clients.clients[j].id === a.id) { client = clients.clients[j]; break; }
        if (!client) return Promise.reject(new Error('未知客户端'));
        if (['enable', 'disable', 'restore'].indexOf(a.action) === -1) return Promise.reject(new Error('客户端操作无效'));
        if (a.action === 'enable') client.enabled = true;
        else if (a.action === 'disable') client.enabled = false;
        else if (a.action === 'restore') { client.enabled = false; client.managed = false; client.activeModel = null; client.modelAlias = null; }
        return delay(copy(clients));
      }
      if (cmd === 'quota_credentials_status') return delay(copy(credentials));
      if (cmd === 'quota_credentials_save') {
        var credEntry = null;
        for (var k = 0; k < credentials.providers.length; k++) if (credentials.providers[k].name === a.name) { credEntry = credentials.providers[k]; break; }
        // Keep wording identical to credentials.rs ERR_NOT_FOUND so preview and production match.
        if (!credEntry) return Promise.reject(new Error('Coding Plan provider is no longer configured; refresh the panel'));
        if (typeof a.accessKey === 'string') credentialKeys.accessKey = a.accessKey.trim();
        if (typeof a.secretKey === 'string') credentialKeys.secretKey = a.secretKey.trim();
        credEntry.configured = !!(credentialKeys.accessKey && credentialKeys.secretKey);
        return delay(copy(credentials));
      }
      if (cmd === 'service_snapshot') return delay(copy(service));
      if (cmd === 'service_action') {
        if (a.action === 'start') {
          if (service.mode === 'owned' || service.mode === 'external' || service.mode === 'starting') {
            return Promise.reject(new Error('服务已在运行或启动中'));
          }
          service = { mode: 'owned', running: true, message: '' };
          if (pluginsPreview) pluginsPreview.start();
          return delay(copy(service));
        }
        if (a.action === 'stop') {
          if (service.mode === 'external') return Promise.reject(new Error('外部服务不能从这里停止'));
          if (service.mode !== 'owned') return Promise.reject(new Error('服务未在运行'));
          service = { mode: 'stopped', running: false, message: '' };
          return delay(copy(service));
        }
        return Promise.reject(new Error('服务操作无效'));
      }
      if (cmd === 'config_reload') return delay({ success: true, restartRequired: [] });
      return Promise.resolve(null);
    };
  }


  // ---- Exports (pure logic for tests; DOM code is document-guarded) ------

  var QuotaUI = {
    // quota tab (unchanged contract)
    normalizeSnapshot: normalizeSnapshot, normalizeProvider: normalizeProvider, normalizeWindow: normalizeWindow,
    statusMeta: statusMeta, computePercent: computePercent, formatPercent: formatPercent,
    formatAmount: formatAmount, formatResetTime: formatResetTime, formatTimestamp: formatTimestamp,
    describeWindow: describeWindow, createController: createController,
    // Coding Plan quota credentials (quota tab)
    normalizeCredentialsStatus: normalizeCredentialsStatus, createCredentialsController: createCredentialsController,
    // shared helpers
    errorMessage: errorMessage, formatInt: formatInt, formatCompact: formatCompact, formatClock: formatClock,
    formatMs: formatMs, formatSpeed: formatSpeed, formatSuccessRate: formatSuccessRate,
    // routing tab
    ROUTING_SCOPES: ROUTING_SCOPES, ROUTING_SCENARIOS: ROUTING_SCENARIOS, USAGE_PERIODS: USAGE_PERIODS,
    SCOPE_LABELS: SCOPE_LABELS, SCENARIO_LABELS: SCENARIO_LABELS,
    routeKey: routeKey, splitKey: splitKey, routeLabel: routeLabel,
    normalizeRoutingSnapshot: normalizeRoutingSnapshot, findRoute: findRoute,
    canonicalTarget: canonicalTarget, canonicalFallback: canonicalFallback,
    createRoutingController: createRoutingController,
    // usage / clients / service
    normalizeUsageSnapshot: normalizeUsageSnapshot, createUsageController: createUsageController,
    // usage records
    RECORDS_PAGE_SIZE: RECORDS_PAGE_SIZE, clientLabel: clientLabel,
    normalizeRecord: normalizeRecord, normalizeRecordsPage: normalizeRecordsPage,
    modelChain: modelChain, topModelsByTotal: topModelsByTotal,
    createRecordsController: createRecordsController,
    normalizeClientsResponse: normalizeClientsResponse, createClientsController: createClientsController,
    SERVICE_MODES: SERVICE_MODES, normalizeServiceState: normalizeServiceState,
    serviceView: serviceView, quitTitleFor: quitTitleFor, createServiceController: createServiceController,
    // preview fixtures (complete contracts, ?preview=1 only)
    createPreviewInvoke: createPreviewInvoke, bindAutostart: bindAutostart,
  };
  if (typeof globalThis !== 'undefined') globalThis.QuotaUI = QuotaUI;


  var SVG_NS = 'http://www.w3.org/2000/svg';
  var REFRESH_PATHS = ['M13.3 8a5.3 5.3 0 1 1-1.55-3.75', 'M13.4 1.6v3h-3'];
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function icon(paths) {
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'icon');
    paths.forEach(function (d) {
      var p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    });
    return svg;
  }
  function mkBtn(text, label, onClick) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn';
    b.textContent = text;
    if (label) { b.title = label; b.setAttribute('aria-label', label); }
    b.addEventListener('click', onClick);
    return b;
  }
  function noteEl(text) { return el('div', 'note', text); }

  function buildCard() {
    var li = el('li', 'card');
    var head = el('div', 'card-head');
    var title = el('div', 'card-title');
    var name = el('span', 'card-name');
    var badges = el('span', 'card-badges');
    title.appendChild(name);
    title.appendChild(badges);
    var actions = el('div', 'card-actions');
    var status = el('span', 'status');
    // Coding Plan credentials affordances; visibility is driven by the
    // credentials status projection (only matching volces providers).
    var creds = document.createElement('button');
    creds.type = 'button';
    creds.className = 'btn card-creds';
    creds.setAttribute('data-creds-open', '1');
    creds.textContent = '用量凭证';
    creds.title = '配置火山 Coding Plan 用量查询凭证（AK/SK）';
    creds.hidden = true;
    var edit = el('button', 'btn card-edit', '编辑');
    edit.type = 'button';
    edit.setAttribute('aria-controls', 'provider-add-form');
    // Enable/disable switch. Disabled for managed providers and while a
    // toggle is in flight; state is mirrored from each quota snapshot.
    var enableLabel = el('label', 'card-enable');
    var enableInput = document.createElement('input');
    enableInput.type = 'checkbox';
    enableInput.className = 'switch';
    enableInput.setAttribute('role', 'switch');
    enableInput.setAttribute('data-enable', '1');
    enableInput.setAttribute('aria-label', '启用或停用供应商');
    var enableText = el('span', null, '启用');
    enableLabel.appendChild(enableInput);
    enableLabel.appendChild(enableText);
    var refresh = document.createElement('button');
    refresh.type = 'button';
    refresh.className = 'btn btn-icon card-refresh';
    refresh.setAttribute('data-refresh', '1');
    refresh.appendChild(icon(REFRESH_PATHS));
    actions.appendChild(status);
    actions.appendChild(creds);
    actions.appendChild(enableLabel);
    actions.appendChild(edit);
    actions.appendChild(refresh);
    head.appendChild(title);
    head.appendChild(actions);
    var message = el('p', 'card-message'); message.hidden = true;
    var error = el('p', 'card-error'); error.hidden = true;
    var credsNote = el('p', 'card-creds-note', '未配置 AK/SK，无法查询套餐用量'); credsNote.hidden = true;
    var windows = el('ul', 'windows');
    var credsPanel = buildCredsPanel();
    var loading = el('p', 'card-loading'); loading.hidden = true;
    li.appendChild(head); li.appendChild(message); li.appendChild(error); li.appendChild(credsNote); li.appendChild(windows); li.appendChild(credsPanel.root); li.appendChild(loading);
    return { li: li, name: name, badges: badges, status: status, edit: edit, refresh: refresh, enableInput: enableInput, creds: creds, credsNote: credsNote, credsPanel: credsPanel.root, credsAk: credsPanel.ak, credsSk: credsPanel.sk, credsMsg: credsPanel.msg, credsSave: credsPanel.saveBtn, credsClear: credsPanel.clearBtn, credsCancel: credsPanel.cancelBtn, credsWasOpen: false, credsFlashStamp: null, message: message, error: error, windows: windows, loading: loading };
  }

  // Inline AK/SK editor in the client-confirm style; buttons are wired by
  // delegation on the quota list. Password inputs are never prefilled.
  function buildCredsPanel() {
    var root = el('div', 'creds-panel'); root.hidden = true;
    root.appendChild(el('div', 'creds-title', '火山 Coding Plan 用量凭证'));
    function field(labelText) {
      var label = el('label', 'creds-field');
      label.appendChild(el('span', null, labelText));
      var input = document.createElement('input');
      input.type = 'password';
      input.className = 'route-input';
      input.setAttribute('autocomplete', 'new-password');
      input.setAttribute('aria-label', labelText);
      label.appendChild(input);
      root.appendChild(label);
      return input;
    }
    var ak = field('AccessKey ID');
    var sk = field('Secret AccessKey');
    var msg = el('p', 'creds-msg'); msg.hidden = true;
    root.appendChild(msg);
    var actions = el('div', 'creds-actions');
    var saveBtn = mkBtn('保存', '保存用量凭证', function () {});
    saveBtn.className = 'btn btn-primary';
    saveBtn.setAttribute('data-creds-save', '1');
    var clearBtn = mkBtn('清除凭证', '清除已保存的 AK/SK', function () {});
    clearBtn.className = 'btn btn-danger-quiet';
    clearBtn.setAttribute('data-creds-clear', '1');
    clearBtn.hidden = true;
    var cancelBtn = mkBtn('取消', '关闭凭证面板', function () {});
    cancelBtn.setAttribute('data-creds-cancel', '1');
    actions.appendChild(saveBtn); actions.appendChild(clearBtn); actions.appendChild(cancelBtn);
    root.appendChild(actions);
    return { root: root, ak: ak, sk: sk, msg: msg, saveBtn: saveBtn, clearBtn: clearBtn, cancelBtn: cancelBtn };
  }

  function createCodexResetPanel(invoke, refreshQuota) {
    var root = el('div', 'codex-reset');
    var summary = el('p', 'card-message');
    summary.setAttribute('role', 'status');
    var actions = el('div', 'codex-reset-actions');
    var recheck = mkBtn('重查张数', null, function () {
      if (reading || consuming || confirmation) return;
      feedback.textContent = '';
      readCredits();
    });
    var open = mkBtn('重置用量', null, function () {
      if (!eligibleProvider || !target || reading || consuming || confirmation) return;
      confirmation = target;
      feedback.textContent = '';
      render();
      cancel.focus();
    });
    var prompt = el('div', 'client-confirm');
    prompt.setAttribute('role', 'group');
    prompt.setAttribute('aria-label', '确认使用重置卡');
    prompt.appendChild(el('span', null, '使用 1 张重置卡恢复 Codex 订阅额度？'));
    var promptActions = el('div', 'client-confirm-actions');
    var cancel = mkBtn('取消', null, function () { cancelConfirm(true); });
    var confirm = mkBtn('确认使用 1 张', null, consume);
    confirm.className = 'btn btn-primary';
    var feedback = el('p', 'card-message');
    feedback.setAttribute('role', 'status');
    actions.appendChild(recheck);
    actions.appendChild(open);
    promptActions.appendChild(cancel);
    promptActions.appendChild(confirm);
    prompt.appendChild(promptActions);
    root.appendChild(summary);
    root.appendChild(actions);
    root.appendChild(prompt);
    root.appendChild(feedback);

    var card = null, eligibleProvider = null, generation = 0, count = null, target = null;
    var reading = false, consuming = false, confirmation = null, upgradeRequired = false;
    function render() {
      var text = upgradeRequired ? RESET_UPGRADE_MESSAGE : '无法读取重置卡张数。';
      if (reading) text = '正在查询重置卡…';
      else if (consuming) text = '正在提交重置请求…';
      else if (count !== null) {
        text = '可用重置卡：' + count + ' 张';
        if (target && target.expiresAt) text += ' · 优先使用的卡将于 ' + formatTimestamp(target.expiresAt) + ' 到期';
        if (count > 0 && !target) text += ' · 暂无可选择的卡，请重查';
      }
      summary.textContent = text;
      recheck.disabled = reading || consuming || !!confirmation;
      open.disabled = !target || reading || consuming || !!confirmation;
      prompt.hidden = !confirmation;
      confirm.disabled = !confirmation;
      feedback.hidden = !feedback.textContent;
    }
    function cancelConfirm(restoreFocus) {
      if (!confirmation) return false;
      confirmation = null;
      render();
      if (restoreFocus) open.focus();
      return true;
    }
    async function readCredits() {
      if (!eligibleProvider || reading || consuming || confirmation) return;
      var current = generation;
      reading = true;
      upgradeRequired = false;
      target = null;
      count = null;
      render();
      try {
        var list = await invoke('codex_reset_credits');
        if (current !== generation) return;
        if (!list || !Number.isSafeInteger(list.availableCount) || list.availableCount < 0 || !Array.isArray(list.credits)) return;
        if (!isAccountRevision(list.accountRevision)) {
          upgradeRequired = list.accountRevision === undefined;
          return;
        }
        count = list.availableCount;
        // Prefer the soonest unexpired credit, with undated credits last.
        var now = Date.now();
        if (count > 0) list.credits.forEach(function (credit) {
          if (!credit || credit.status !== 'available' || !toStr(credit.id) || !credit.id.trim()) return;
          var expiry = toNum(credit.expiresAt);
          if (credit.expiresAt != null && (expiry === null || expiry <= now || !Number.isFinite(new Date(expiry).getTime()))) return;
          if (!target || (expiry !== null && (target.expiresAt === null || expiry < target.expiresAt))) {
            target = { creditId: credit.id, accountRevision: list.accountRevision, expiresAt: expiry };
          }
        });
      } catch (err) {
        if (current === generation) upgradeRequired = errorMessage(err) === 'codex_reset_upgrade_required';
      } finally {
        if (current === generation) { reading = false; render(); }
      }
    }
    async function consume() {
      if (!eligibleProvider || !confirmation || consuming) return;
      var current = generation, selected = confirmation;
      consuming = true;
      confirmation = null;
      target = null;
      count = null;
      render();
      var relist = false;
      try {
        var result = await invoke('codex_reset_consume', { creditId: selected.creditId, accountRevision: selected.accountRevision });
        var sameGeneration = generation === current;
        if (result?.outcome === 'reset' || result?.outcome === 'already_redeemed') refreshQuota();
        if (!sameGeneration) return;
        switch (result?.outcome) {
          case 'reset': feedback.textContent = 'Codex 订阅额度已重置。'; relist = true; break;
          case 'already_redeemed': feedback.textContent = '这张重置卡此前已使用。'; relist = true; break;
          case 'nothing_to_reset': feedback.textContent = '当前订阅额度无需重置。'; relist = true; break;
          case 'no_credit': feedback.textContent = '没有可用的重置卡。'; count = 0; break;
          default: throw new Error();
        }
      } catch (err) {
        if (generation === current) {
          switch (errorMessage(err)) {
            case 'codex_reset_upgrade_required': feedback.textContent = RESET_UPGRADE_MESSAGE; break;
            case 'codex_reset_account_changed': feedback.textContent = 'Codex 账号已切换。请重查张数，再确认使用当前账号的卡。'; break;
            case 'codex_reset_no_credit': feedback.textContent = '所选重置卡已不可用，请重新查询。'; break;
            case 'codex_reset_busy': feedback.textContent = '正在处理另一项操作，请稍后重新查询。'; break;
            default: feedback.textContent = '无法确认是否已使用重置卡。请先重查张数并核对额度。';
          }
        }
      } finally {
        consuming = false;
        render();
        if (relist || generation !== current) readCredits();
      }
    }
    function attach(next, provider) {
      if (card === next && eligibleProvider === provider) return;
      generation++;
      // Keep the redemption verdict across its own quota read on the same card.
      if (card !== next || !provider || eligibleProvider) feedback.textContent = '';
      card = next;
      eligibleProvider = provider;
      root.remove();
      confirmation = null;
      reading = false;
      count = target = null;
      render();
      if (eligibleProvider) { card.appendChild(root); readCredits(); }
    }
    return { attach: attach, cancel: cancelConfirm };
  }

  function buildWindow(win) {
    var label = toStr(win.label) || '用量';
    if (win.isBalance === true && win.unit === 'CNY' && win.remaining !== null) {
      // Match ProviderList: 50 CNY is a visual reference, not a spending cap.
      var balance = win.remaining;
      var width = Math.min(100, Math.max(0, balance / 50 * 100));
      var level = balance < 10 ? 'balance-low' : balance < 50 ? 'balance-warn' : 'balance-ok';
      return buildQuotaMeter(label, width, '¥' + balance.toFixed(2), describeWindowTiming(win), level);
    }
    var pct = computePercent(win);
    return buildQuotaMeter(label, pct, formatPercent(pct) || '', describeWindow(win));
  }

  function buildQuotaMeter(label, pct, pctText, meta, balanceLevel) {
    var li = el('li', 'window');
    var top = el('div', 'window-top');
    top.appendChild(el('span', 'window-label', label));
    var amount = el('span', 'window-pct', pctText || '');
    if (balanceLevel) amount.setAttribute('data-level', balanceLevel);
    top.appendChild(amount);
    li.appendChild(top);
    if (pct !== null) {
      var meter = document.createElement('progress');
      meter.className = 'meter';
      meter.setAttribute('max', '100');
      meter.setAttribute('value', String(pct));
      meter.setAttribute('data-level', balanceLevel || (pct >= 90 ? 'high' : 'normal'));
      meter.setAttribute('aria-label', balanceLevel ? label : label + ' 已用');
      if (balanceLevel) meter.setAttribute('aria-valuetext', pctText);
      li.appendChild(meter);
    }
    if (meta) li.appendChild(el('div', 'window-meta', meta));
    return li;
  }

  function mountTransformerEditor() {
    var section = document.getElementById('provider-transformers');
    var rows = document.getElementById('provider-transformer-rows');
    var add = document.getElementById('provider-transformer-add');
    var protectedPanel = document.getElementById('provider-transformer-protected');
    var summary = document.getElementById('provider-transformer-summary');
    var replace = document.getElementById('provider-transformer-replace');
    var confirmPanel = document.getElementById('provider-transformer-confirm');
    var keep = document.getElementById('provider-transformer-keep');
    var confirmReplace = document.getElementById('provider-transformer-confirm-replace');
    var names = [], parameterizedNames = [], originalChain = [], keepProtected = false, confirmedReplacement = false;

    function input(label, cls) {
      var field = el('input', 'route-input ' + cls);
      field.setAttribute('aria-label', label);
      field.placeholder = label;
      return field;
    }
    function select(label, cls, options) {
      var field = el('select', 'route-input ' + cls);
      field.setAttribute('aria-label', label);
      options.forEach(function (value) {
        var option = el('option', null, value);
        option.value = value;
        field.appendChild(option);
      });
      return field;
    }
    function addParam(params) {
      var pair = el('div', 'transformer-param');
      var key = input('参数名', 'param-key');
      pair.appendChild(key);
      pair.appendChild(select('参数值类型', 'param-type', ['文本', 'JSON']));
      var value = input('参数值', 'param-value');
      value.setAttribute('autocomplete', 'off');
      value.spellcheck = false;
      pair.appendChild(value);
      pair.appendChild(mkBtn('移除', '移除参数', function () { pair.remove(); }));
      params.appendChild(pair);
      key.focus();
    }
    var nextPickerId = 0;
    function addRow(name) {
      var row = el('div', 'transformer-row');
      var field = input('转换器名称', 'transformer-name');
      field.value = name || names[0] || '';
      if (names.length && (!name || names.includes(name))) {
        var picker = el('div', 'transformer-picker');
        var list = el('div', 'transformer-options');
        var id = 'transformer-options-' + (++nextPickerId);
        list.id = id;
        list.setAttribute('role', 'listbox');
        list.setAttribute('aria-label', '匹配的转换器');
        list.hidden = true;
        field.setAttribute('role', 'combobox');
        field.setAttribute('autocomplete', 'off');
        field.setAttribute('aria-autocomplete', 'list');
        field.setAttribute('aria-controls', id);
        field.setAttribute('aria-expanded', 'false');
        var selected = field.value, matches = [], active = -1;
        function closeList() {
          list.hidden = true;
          field.value = selected;
          field.setAttribute('aria-expanded', 'false');
          field.removeAttribute('aria-activedescendant');
          syncParameterButton();
        }
        function highlight(index) {
          active = index;
          Array.from(list.children).forEach(function (opt, i) {
            opt.setAttribute('aria-selected', String(i === active));
          });
          if (active < 0) { field.removeAttribute('aria-activedescendant'); return; }
          var opt = list.children[active];
          field.setAttribute('aria-activedescendant', opt.id);
          if (opt.scrollIntoView) opt.scrollIntoView({ block: 'nearest' });
        }
        function showList(query) {
          matches = names.filter(function (n) { return n.toLowerCase().includes(query.trim().toLowerCase()); });
          list.textContent = '';
          matches.forEach(function (n, i) {
            var opt = el('div', 'transformer-option', n);
            opt.id = id + '-' + i;
            opt.setAttribute('role', 'option');
            opt.addEventListener('mousedown', function (event) { event.preventDefault(); });
            opt.addEventListener('click', function () { selected = n; closeList(); });
            list.appendChild(opt);
          });
          if (!matches.length) list.appendChild(el('div', 'hint', '没有匹配的转换器'));
          list.hidden = false;
          field.setAttribute('aria-expanded', 'true');
          highlight(query ? (matches.length ? 0 : -1) : matches.indexOf(selected));
        }
        function openList() {
          if (!list.hidden) return;
          showList('');
          field.setSelectionRange(0, field.value.length);
        }
        field.addEventListener('focus', openList);
        field.addEventListener('click', openList);
        field.addEventListener('input', function () { showList(field.value); });
        field.addEventListener('blur', closeList);
        field.addEventListener('keydown', function (event) {
          if (event.isComposing || event.keyCode === 229) return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (list.hidden) { openList(); return; }
            if (matches.length) highlight((active + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
          } else if (!list.hidden && (event.key === 'Enter' || event.key === 'Escape')) {
            event.preventDefault();
            event.stopPropagation();
            if (event.key === 'Enter' && active >= 0) selected = matches[active];
            closeList();
          }
        });
        picker.appendChild(field);
        picker.appendChild(list);
        row.appendChild(picker);
      } else row.appendChild(field);
      row.appendChild(mkBtn('移除', '移除转换器', function () { row.remove(); }));
      var params = el('div', 'transformer-params');
      row.appendChild(params);
      var addParameter = mkBtn('添加参数', null, function () { addParam(params); });
      function syncParameterButton() { addParameter.disabled = !parameterizedNames.includes(field.value.trim()); }
      field.addEventListener('input', syncParameterButton);
      field.addEventListener('change', syncParameterButton);
      syncParameterButton();
      row.appendChild(addParameter);
      rows.appendChild(row);
      return field;
    }
    function reset() {
      rows.textContent = summary.textContent = '';
      protectedPanel.hidden = true;
      confirmPanel.hidden = true;
      replace.hidden = false;
      keepProtected = false;
      add.hidden = false;
      add.disabled = true;
      names = [];
      parameterizedNames = [];
      originalChain = [];
      confirmedReplacement = false;
    }
    add.addEventListener('click', function () { addRow('').focus(); });
    replace.addEventListener('click', function () {
      replace.hidden = true;
      confirmPanel.hidden = false;
      keep.focus();
    });
    keep.addEventListener('click', function () {
      confirmPanel.hidden = true;
      replace.hidden = false;
      replace.focus();
    });
    confirmReplace.addEventListener('click', function () {
      keepProtected = false;
      confirmedReplacement = true;
      protectedPanel.hidden = true;
      add.hidden = false;
      add.focus();
    });
    function prefill(entry) {
      var chain = entry.transformer && entry.transformer.use || [];
      if (!Array.isArray(chain) || !chain.every(function (name) { return typeof name === 'string'; })) throw new Error();
      originalChain = chain;
      keepProtected = entry.transformerProtected === true;
      if (keepProtected) {
        summary.textContent = '已保留现有转换器和参数。' + chain.join(' → ');
        protectedPanel.hidden = false;
        add.hidden = true;
      } else chain.forEach(addRow);
    }
    function writeTo(provider, editing, error) {
      if (keepProtected) return true;
      function invalid(field, message) { error.textContent = message; field.focus(); return false; }
      var use = [];
      for (var row of rows.children) {
        var field = row.querySelector('.transformer-name');
        var name = field.value.trim();
        if (field.getAttribute('role') === 'combobox' && field.getAttribute('aria-expanded') === 'true') {
          return invalid(field, '请先选择转换器。');
        }
        if (!name) return invalid(field, '请输入转换器名称。');
        var params = Object.create(null);
        var pairs = row.querySelectorAll('.transformer-param');
        if (pairs.length && !parameterizedNames.includes(name)) return invalid(field, '此转换器不支持参数，请移除参数或选择其他转换器。');
        for (var pair of pairs) {
          var key = pair.querySelector('.param-key');
          var paramName = key.value.trim();
          if (!paramName || paramName in params) return invalid(key, '请输入唯一的参数名。');
          var value = pair.querySelector('.param-value');
          if (pair.querySelector('.param-type').value === 'JSON') {
            try { params[paramName] = JSON.parse(value.value); }
            catch { return invalid(value, '请输入有效的 JSON 值。'); }
          } else params[paramName] = value.value;
        }
        use.push(Object.keys(params).length ? [name, params] : name);
      }
      if (editing && !confirmedReplacement && use.length === originalChain.length && use.every(function (item, i) { return item === originalChain[i]; })) return true;
      if (use.length) provider.transformer = { use: use };
      else if (editing) provider.transformer = null;
      return true;
    }
    return {
      reset: reset, prefill: prefill, writeTo: writeTo,
      disable: function (disabled) { section.disabled = disabled; },
      setNames: function (result) {
        names = result && Array.isArray(result.names) ? result.names.filter(function (n) { return typeof n === 'string' && n.trim(); }) : [];
        parameterizedNames = result && Array.isArray(result.parameterizedNames) ? result.parameterizedNames.filter(function (n) { return names.includes(n); }) : [];
        add.disabled = false;
      },
    };
  }

  function mountProviderForm(invoke, onSaved) {
    var open = document.getElementById('provider-add-open');
    var form = document.getElementById('provider-add-form');
    var title = document.getElementById('provider-form-title');
    var cancel = document.getElementById('provider-add-cancel');
    var save = document.getElementById('provider-add-save');
    var error = document.getElementById('provider-add-error');
    var status = document.getElementById('provider-add-status');
    var fields = {
      name: document.getElementById('provider-name'), baseUrl: document.getElementById('provider-base-url'),
      apiKey: document.getElementById('provider-api-key'), models: document.getElementById('provider-models'),
    };
    var invalidMessages = {
      name: '请输入供应商名称，不能包含逗号或控制字符。',
      baseUrl: '请输入完整的 HTTP 或 HTTPS 地址，不能包含账号、密码或片段；查询参数仅支持版本号。',
      apiKey: '请输入有效的 API 密钥。', models: '请输入 1 至 256 个有效的模型 ID。',
    };
    var saving = false, loading = false, managed = false, editName = null;
    var trigger = open, readId = 0;
    var transformers = mountTransformerEditor();
    var managedNote = '系统托管的供应商请在对应插件卡片中管理';

    function close(restoreFocus) {
      if (form.hidden) return;
      Object.values(fields).forEach(function (field) { field.value = ''; });
      error.textContent = '';
      transformers.reset();
      form.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus) trigger.focus();
      trigger = open;
      editName = null;
      loading = managed = false;
      readId++;
    }
    function syncControls() {
      Object.values(fields).forEach(function (field) { field.disabled = saving || loading || managed; });
      transformers.disable(saving || loading || managed);
      form.setAttribute('aria-busy', String(saving || loading));
      open.disabled = !invoke || saving;
      cancel.disabled = saving;
      save.disabled = saving || loading || managed;
      save.textContent = saving ? '正在保存…' : editName !== null ? '保存修改' : '保存';
    }
    function show(name, button) {
      close(false);
      editName = name;
      loading = name !== null;
      trigger = button;
      title.textContent = loading ? '编辑供应商' : '添加供应商';
      fields.name.readOnly = loading;
      fields.name.title = loading ? '名称用于路由，创建后不可修改。' : '';
      fields.apiKey.required = !loading;
      fields.apiKey.placeholder = loading ? '已保存，留空则不修改' : '';
      status.textContent = '';
      form.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      transformers.reset();
      syncControls();
      var id = ++readId;
      return invoke('provider_transformers').catch(function () { return null; }).then(function (result) {
        if (id === readId) transformers.setNames(result);
      });
    }
    async function edit(name, button) {
      if (!invoke || saving) return;
      var catalog = show(name, button);
      var id = readId;
      try {
        var results = await Promise.all([invoke('provider_get', { name: name }), catalog]);
        var entry = results[0];
        if (id !== readId) return;
        if (entry && entry.managed === true) throw new Error('PROVIDER_MANAGED');
        if (!entry || entry.name !== name || typeof entry.baseUrl !== 'string' || !safeVersionQuery(entry.baseUrl) || !Array.isArray(entry.models)
            || !entry.models.every(function (m) { return typeof m === 'string'; }) || typeof entry.managed !== 'boolean') throw new Error();
        fields.name.value = entry.name;
        fields.baseUrl.value = entry.baseUrl;
        fields.models.value = entry.models.join('\n');
        transformers.prefill(entry);
        loading = false;
        syncControls();
        fields.baseUrl.focus();
      } catch (err) {
        if (id !== readId) return;
        if ((typeof err === 'string' ? err : err && err.message) === 'PROVIDER_MANAGED') {
          managed = true;
          loading = false;
          syncControls();
          error.textContent = managedNote;
          cancel.focus();
          return;
        }
        close(true);
        status.textContent = '暂时无法读取供应商，请刷新后重试。';
      }
    }
    open.disabled = !invoke;
    open.addEventListener('click', function () {
      if (!form.hidden && editName === null) { close(true); return; }
      show(null, open);
      fields.name.focus();
    });
    cancel.addEventListener('click', function () { close(true); });
    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      if (!invoke || saving || loading || managed || form.hidden) return;
      var editing = editName !== null;
      var models = fields.models.value.split(/[\r\n,]/).map(function (m) { return m.trim(); }).filter(Boolean);
      var provider = {
        name: editing ? editName : fields.name.value.trim(), baseUrl: fields.baseUrl.value.trim(),
        models: Array.from(new Set(models)),
      };
      if (!editing || fields.apiKey.value !== '') provider.apiKey = fields.apiKey.value;
      var invalid = providerInputError(provider, editing);
      if (invalid) {
        error.textContent = invalidMessages[invalid];
        fields[invalid].focus();
        return;
      }
      if (!transformers.writeTo(provider, editing, error)) return;
      if (provider.apiKey !== undefined) provider.apiKey = provider.apiKey.trim();
      error.textContent = '';
      saving = true;
      syncControls();
      var name = provider.name;
      var saved;
      try {
        var request = editing ? invoke('provider_update', { name: editName, provider: provider }) : invoke('provider_add', { provider: provider });
        provider = null;
        saved = await request;
        if (!saved || saved.name !== name) throw new Error('PROVIDER_SAVE_UNCONFIRMED');
      } catch (err) {
        saving = false;
        var code = typeof err === 'string' ? err : err && err.message;
        var duplicate = code === 'PROVIDER_DUPLICATE';
        var message = editing ? '更新供应商失败，请检查输入后重试。' : '添加供应商失败，请检查输入后重试。';
        if (duplicate) message = editing ? '供应商名称已存在，请先解决配置中的重复名称。' : '供应商名称已存在，请使用其他名称。';
        if (code === 'PROVIDER_INVALID') message = '供应商信息无效，请检查输入后重试。';
        if (code === 'PROVIDER_SAVE_UNCONFIRMED') message = editing ? '暂时无法确认保存结果，请刷新后再决定是否重试' : '暂时无法确认保存结果，请刷新供应商列表后再决定是否重试。';
        if (editing && code === 'PROVIDER_MANAGED') { managed = !form.hidden; message = managedNote; fields.apiKey.value = ''; }
        syncControls();
        if (form.hidden) status.textContent = message;
        else {
          error.textContent = message;
          if (!editing && (duplicate || code === 'PROVIDER_INVALID')) fields.name.focus();
          else (managed ? cancel : save).focus();
        }
        return;
      }
      saving = false;
      syncControls();
      close(true);
      status.textContent = editing ? '已更新供应商' : '供应商已添加。';
      onSaved(saved.name);
    });
    // Keep the draft in this document while the user switches windows. Explicit
    // dismissal and a confirmed save clear the fields through close().
    return {
      close: close,
      edit: edit,
      escape: function () {
        if (form.hidden) return false;
        if (!saving) close(true);
        return true;
      },
    };
  }

  function renderStepPlanWindows(list, plan) {
    function append(label, pct, unlimited, details, resetsAt, expiresAt) {
      var resets = formatTimestamp(resetsAt), expires = formatTimestamp(expiresAt);
      if (resets) details.push('重置 ' + resets);
      if (expires) details.push('到期 ' + expires);
      var usage = unlimited ? '无限额' : pct === null ? '—' : '已用 ' + pct + '%';
      list.appendChild(buildQuotaMeter(label, unlimited ? null : pct, usage, details.join(' · ')));
    }
    plan.windows.forEach(function (w) {
      append(w.id === 'five_hour' ? '5 小时' : '7 天', w.usedPercent, !w.limited, [], w.resetsAt, null);
    });
    var topups = 0;
    plan.creditBuckets.forEach(function (b) {
      var label = b.type === 'subscription' ? '月度订阅 Credit' : '加油包 ' + (++topups) + ' Credit';
      var details = ['剩余 ' + (b.remaining || '—') + ' / 总量 ' + (b.total || '—') + ' Credit'];
      append(label, b.usedPercent, false, details, b.resetsAt, b.expiresAt);
    });
  }

  function detectTauri() {
    var t = typeof window !== 'undefined' && window.__TAURI__;
    return t && t.core && typeof t.core.invoke === 'function' ? t : null;
  }

  function boot() {
    var previewWanted = typeof location !== 'undefined' && /(?:^|[?&])preview=1(?:&|$)/.test(location.search);
    if (detectTauri() || previewWanted) { run(detectTauri(), previewWanted); return; }

    var tries = 0;
    var timer = setInterval(function () {
      tries += 1;
      if (detectTauri() || tries >= 12) { clearInterval(timer); run(detectTauri(), previewWanted); }
    }, 120);
  }

  function run(tauri, previewWanted) {
    var mode = tauri ? 'tauri' : previewWanted ? 'preview' : 'missing';
    var invoke = tauri
      ? function (cmd, args) { return tauri.core.invoke(cmd, args); }
      : mode === 'preview' ? createPreviewInvoke() : null;
    var controller = mode === 'missing' ? null : createController({ invoke: invoke });
    var credentialsCtrl = mode === 'missing' ? null : createCredentialsController({
      invoke: invoke,
      onSaved: function (name) { if (controller) controller.refreshProvider(name); },
    });
    var routingCtrl = mode === 'missing' ? null : createRoutingController({ invoke: invoke });
    var usageCtrl = mode === 'missing' ? null : createUsageController({ invoke: invoke });
    var recordsCtrl = mode === 'missing' ? null : createRecordsController({ invoke: invoke });
    var clientsCtrl = mode === 'missing' ? null : createClientsController({ invoke: invoke });
    var serviceCtrl = mode === 'missing' ? null : createServiceController({ invoke: invoke });
    var els = {
      list: document.getElementById('list'),
      empty: document.getElementById('empty'),
      banner: document.getElementById('banner'),
      count: document.getElementById('provider-count'),
      updatedAt: document.getElementById('updated-at'),
      refreshAll: document.getElementById('refresh-all'),
      openUi: document.getElementById('open-ui'),
      quit: document.getElementById('quit'),
      tabs: document.getElementById('tabs'),
      serviceChip: document.getElementById('service-chip'),
      serviceText: document.getElementById('service-text'),
      serviceStart: document.getElementById('service-start'),
      serviceStop: document.getElementById('service-stop'),
      serviceReload: document.getElementById('service-reload'),
      serviceReloadMsg: document.getElementById('service-reload-msg'),
      serviceRefresh: document.getElementById('service-refresh'),
      routingRevision: document.getElementById('routing-revision'),
      routingRefresh: document.getElementById('routing-refresh'),
      routingSaveGroups: document.getElementById('routing-save-groups'),
      flagFamily: document.getElementById('flag-family'),
      flagFallback: document.getElementById('flag-fallback'),
      routingFlagsMsg: document.getElementById('routing-flags-msg'),
      routingMsg: document.getElementById('routing-msg'),
      routingScopes: document.getElementById('routing-scopes'),
      routeChoices: document.getElementById('route-choices'),
      routingBody: document.getElementById('routing-body'),
      aliasAdd: document.getElementById('alias-add'),
      aliasName: document.getElementById('alias-name'),
      aliasTarget: document.getElementById('alias-target'),
      aliasAddBtn: document.getElementById('alias-add-btn'),
      aliasAddMsg: document.getElementById('alias-add-msg'),
      usageUpdated: document.getElementById('usage-updated'),
      usageRefresh: document.getElementById('usage-refresh'),
      usagePeriods: document.getElementById('usage-periods'),
      usageFilters: document.getElementById('usage-filters').querySelectorAll('select'),
      clearUsageFilters: document.getElementById('usage-clear-filters'),
      filterMsg: document.getElementById('usage-filter-msg'),
      usageMsg: document.getElementById('usage-msg'),
      usageBody: document.getElementById('usage-body'),
      clientsRefresh: document.getElementById('clients-refresh'),
      clientsMsg: document.getElementById('clients-msg'),
      clientsList: document.getElementById('clients-list'),
    };
    var projectsCtrl = mode === 'missing' ? null : ProjectsUI.createProjectsController({ invoke: invoke });
    ProjectsUI.mount(document, projectsCtrl);
    var pluginsPanel = PluginsUI.mount(document, invoke);
    var settings = GeneralSettingsUI.mount(document, invoke);
    var updates = null;
    if (mode === 'preview' || tauri?.window?.getCurrentWindow?.()?.label === 'main') {
      var updateApi = mode === 'preview' ? SoftwareUpdateUI.preview() : { invoke: invoke, listen: tauri.event?.listen };
      updates = SoftwareUpdateUI.mount(document, updateApi);
    }
    var cards = new Map();
    var mainWindow = mode === 'preview';
    if (tauri) {
      try { mainWindow = tauri.window?.getCurrentWindow?.()?.label === 'main'; }
      catch { mainWindow = false; }
    }
    var codexReset = mainWindow ? createCodexResetPanel(invoke, function refreshCodexQuota() {
      // An in-flight snapshot may predate the redemption. Queue a targeted read behind it.
      function busy(state) { return state.loadingAll || state.rows.some(function (r) { return r.provider.name === CODEX_PROVIDER_NAME && r.loading; }); }
      if (!busy(controller.state())) return controller.refreshProvider(CODEX_PROVIDER_NAME);
      var unsubscribe = controller.subscribe(function (state) {
        if (!busy(state)) {
          unsubscribe();
          controller.refreshProvider(CODEX_PROVIDER_NAME);
        }
      });
    }) : null;
    var tierPanel = mainWindow
      ? CodexServiceTierUI.mount(invoke) : null;

    function syncCodexTier(refresh) {
      if (!tierPanel) return;
      var card = cards.get('codex-subscription');
      tierPanel.sync(activeTab === 'quota' && card && card.li.dataset.disabled === 'false' ? card.li : null, refresh);
    }

    function safeCommand(cmd) {
      if (!invoke) return;
      try {
        var r = invoke(cmd);
        if (r && typeof r.catch === 'function') r.catch(function () {});
      } catch { /* Never log command payloads. */ }
    }

    function setBanner(node, text, tone) {
      node.hidden = !text;
      node.textContent = text || '';
      if (tone) node.setAttribute('data-tone', tone); else node.removeAttribute('data-tone');
    }

    // ---- quota tab (unchanged behavior) ----------------------------------

    function renderBanner(state) {
      var tone = null, text = null;
      if (mode === 'missing') { tone = 'error'; text = '无法访问桌面 IPC（window.__TAURI__ 不可用），额度数据不可用。'; }
      else if (state.fullError) { tone = 'error'; text = '刷新失败，正在显示最后已知数据：' + state.fullError; }
      else if (state.snapshot && !state.snapshot.online) { tone = 'warn'; text = state.snapshot.error || '网关离线 · 显示最后已知数据'; }
      else if (state.snapshot && state.snapshot.error) { tone = 'warn'; text = '部分数据获取失败：' + state.snapshot.error; }
      setBanner(els.banner, text, tone);
    }

    function updateCard(refs, row) {
      var p = row.provider;
      refs.li.dataset.provider = p.name;
      refs.li.dataset.disabled = String(!p.enabled);
      refs.li.dataset.stale = String(row.stale);
      refs.li.setAttribute('aria-busy', String(row.loading));
      if (refs.name.textContent !== p.name) refs.name.textContent = p.name;
      refs.badges.textContent = '';
      var plan = p.stepPlan;
      var planName = plan ? plan.name || 'Step Plan' : p.plan;
      if (planName) refs.badges.appendChild(el('span', 'badge badge-plan', planName));
      if (!p.enabled) refs.badges.appendChild(el('span', 'badge badge-off', '已停用'));
      refs.enableInput.checked = p.enabled !== false;
      var enableManaged = p.managed === true;
      refs.enableInput.disabled = enableManaged || row.loading;
      refs.enableInput.title = enableManaged ? '系统托管的供应商请在对应插件卡片中管理' : (p.enabled !== false ? '点击停用该供应商' : '点击启用该供应商');
      refs.enableInput.setAttribute('aria-checked', String(p.enabled !== false));
      if (row.stale) refs.badges.appendChild(el('span', 'badge badge-stale', '可能过期'));
      var meta = statusMeta(p.status);
      if (plan && plan.state === 'partial') meta = { label: '部分数据', tone: 'warn' };
      if (plan && plan.state === 'stale') meta = { label: '数据已陈旧', tone: 'warn' };
      refs.status.className = 'status tone-' + meta.tone;
      refs.status.textContent = meta.label;
      var message = p.message;
      if (plan) {
        var details = [];
        if (plan.allowed !== null) details.push(plan.allowed ? '账户可用' : '账户不可用');
        if (plan.observedAt !== null) details.push('观测于 ' + formatTimestamp(plan.observedAt));
        message = details.join(' · ');
      }
      refs.message.hidden = !message;
      refs.message.textContent = message || '';
      refs.error.hidden = !row.cardError;
      refs.error.textContent = row.cardError ? '刷新失败：' + row.cardError : '';
      refs.windows.textContent = '';
      if (plan) renderStepPlanWindows(refs.windows, plan);
      else p.windows.forEach(function (w) { refs.windows.appendChild(buildWindow(w)); });
      refs.loading.hidden = !row.loading;
      refs.loading.textContent = row.loading ? '读取中…' : '';
      refs.refresh.disabled = row.loading || (controller && controller.state().loadingAll) || mode === 'missing';
      refs.refresh.setAttribute('aria-label', '刷新 ' + p.name);
      refs.refresh.title = '刷新 ' + p.name;
      refs.edit.setAttribute('aria-label', '编辑 ' + p.name);
      syncCardCredentials(refs, p.name, credentialsCtrl ? credentialsCtrl.state() : null);
    }

    // Credentials affordances follow the credentials status projection, not
    // the quota snapshot: only Rust-matched Coding Plan providers get them.
    function syncCardCredentials(refs, name, s) {
      var matched = !!s && !!s.status && s.status.providers.some(function (p) { return p.name === name; });
      var configured = matched && s.status.providers.some(function (p) { return p.name === name && p.configured; });
      var saving = !!s && !!s.saving;
      refs.creds.hidden = !matched || mode === 'missing';
      refs.creds.disabled = !matched || saving;
      refs.credsNote.hidden = !matched || configured;
      var open = matched && s.openName === name;
      refs.credsPanel.hidden = !open;
      if (!open) { refs.credsWasOpen = false; return; }
      if (!refs.credsWasOpen) {
        // Opening always starts blank: saved secrets are never echoed.
        refs.credsAk.value = '';
        refs.credsSk.value = '';
        refs.credsWasOpen = true;
      }
      refs.credsAk.placeholder = configured ? '已保存，留空则不修改' : '输入 AccessKey ID';
      refs.credsSk.placeholder = configured ? '已保存，留空则不修改' : '输入 Secret AccessKey';
      refs.credsAk.disabled = saving;
      refs.credsSk.disabled = saving;
      refs.credsSave.disabled = saving;
      refs.credsSave.textContent = saving ? '保存中…' : '保存';
      refs.credsClear.hidden = !configured;
      refs.credsClear.disabled = saving;
      refs.credsCancel.disabled = saving;
      var flash = s.savedFlash && s.savedFlash.name === name ? s.savedFlash : null;
      if (flash && refs.credsFlashStamp !== flash.at) {
        refs.credsFlashStamp = flash.at;
        refs.credsAk.value = '';
        refs.credsSk.value = '';
      }
      var text = '', tone = null;
      if (s.saveError) { text = s.saveError; }
      else if (flash) {
        var clock = formatClock(flash.at);
        text = (flash.cleared ? '已清除' : '已保存') + (clock ? ' ' + clock : '');
        tone = 'ok';
      }
      refs.credsMsg.hidden = !text;
      refs.credsMsg.textContent = text;
      if (tone) refs.credsMsg.setAttribute('data-tone', tone); else refs.credsMsg.removeAttribute('data-tone');
    }

    function renderCredentials(s) {
      cards.forEach(function (refs, name) { syncCardCredentials(refs, name, s); });
    }

    function render(state) {
      els.refreshAll.classList.toggle('is-loading', !!state.loadingAll);
      els.refreshAll.setAttribute('aria-busy', String(!!state.loadingAll));
      els.refreshAll.disabled = !!state.loadingAll || mode === 'missing';
      els.openUi.disabled = mode === 'missing';
      els.quit.disabled = mode === 'missing';
      els.count.textContent = state.count === null ? (mode === 'missing' || state.fullError ? '不可用' : '正在读取…')
        : state.count === 0 && (state.fullError || !state.snapshot.online || state.snapshot.error)
          ? '服务不可用' : '已配置 ' + state.count + ' 个提供方';
      var ts = state.snapshot ? formatTimestamp(state.snapshot.updatedAt) : null;
      els.updatedAt.textContent = ts ? '额度更新于 ' + ts : '—';
      renderBanner(state);
      var seen = new Set();
      state.rows.forEach(function (row) {
        seen.add(row.provider.name);
        var refs = cards.get(row.provider.name);
        if (!refs) { refs = buildCard(); cards.set(row.provider.name, refs); }
        updateCard(refs, row);
      });
      cards.forEach(function (refs, name) {
        if (!seen.has(name)) { refs.li.remove(); cards.delete(name); }
      });
      if (codexReset) {
        var eligible = state.rows.find(function (row) { return row.provider.codexResetEligible === true && !row.stale && !row.cardError; });
        var fresh = !!eligible && state.codexResetFresh && !eligible.loading && !refreshQuotaOnReturn;
        codexReset.attach(eligible ? cards.get(eligible.provider.name).li : null, fresh ? eligible.provider : null);
      }
      state.rows.forEach(function (row) { els.list.insertBefore(cards.get(row.provider.name).li, els.empty); });
      syncCodexTier();
      // A missing snapshot or an offline gateway is NOT an empty state; keep
      // the loading/offline banner instead of claiming no providers exist.
      els.empty.hidden = state.rows.length !== 0 || !state.snapshot || !state.snapshot.online || !!state.fullError || !!state.snapshot.error;
      els.list.setAttribute('aria-busy', String(!!state.loadingAll));
    }

    // ---- service bar ------------------------------------------------------

    // Reload-config feedback lives in its own toast node; renderService keeps
    // exclusive ownership of the chip. An epoch guard retires stale auto-hide
    // timers so a newer message is never hidden by an older timer.
    var reloadPending = false;
    var reloadMsgEpoch = 0;
    var RELOAD_MSG_TIMEOUT_MS = 5000;
    function showReloadMsg(text, tone) {
      var my = ++reloadMsgEpoch;
      setBanner(els.serviceReloadMsg, text, tone);
      if (text) setTimeout(function () {
        if (my === reloadMsgEpoch) setBanner(els.serviceReloadMsg, null, null);
      }, RELOAD_MSG_TIMEOUT_MS);
    }

    function reloadableService(service) {
      return !!service && service.running === true && (service.mode === 'owned' || service.mode === 'external');
    }

    function renderService(sState) {
      pluginsPanel.serviceChanged(sState);
      var view = serviceView(sState.service);
      var busy = !!sState.pending || sState.loading;
      if (sState.error) {
        els.serviceChip.className = 'status tone-warn';
        els.serviceText.textContent = '服务操作失败：' + sState.error;
        els.serviceChip.title = sState.error;
      } else {
        els.serviceChip.className = 'status tone-' + view.tone;
        els.serviceText.textContent = sState.pending === 'start' ? '正在启动服务…'
          : sState.pending === 'stop' ? '正在停止服务…' : view.label;
        els.serviceChip.title = sState.service && sState.service.message ? sState.service.message : view.label;
      }
      els.serviceStart.disabled = mode === 'missing' || !view.canStart || busy;
      els.serviceStart.title = view.startTitle;
      els.serviceStop.disabled = mode === 'missing' || !view.canStop || busy;
      els.serviceStop.title = view.stopTitle;
      els.serviceReload.disabled = mode === 'missing' || !reloadableService(sState.service) || busy || reloadPending;
      els.serviceRefresh.disabled = mode === 'missing' || sState.loading || !!sState.pending;
      els.quit.title = quitTitleFor(sState.service);
      els.quit.querySelector('span').textContent = sState.service && sState.service.mode === 'owned'
        ? '退出并停止托管服务' : '退出桌面';
    }

    // ---- routing tab ------------------------------------------------------

    var activeScope = 'global';
    var routeRefs = new Map();
    var lastRoutingRevision = null;
    var restoreFocus = null;

    function scopeButtons() { return Array.prototype.slice.call(els.routingScopes.querySelectorAll('.scope-btn')); }

    var routeModelChoices = [], disabledTargets = new Set();
    function isDisabledTarget(value) { return disabledTargets.has(value); }
    function routePicker(field, commit) {
      return globalThis.RouteModelPicker.mount(field, function () { return routeModelChoices; }, commit, isDisabledTarget);
    }
    function updateChoices(snapshot) {
      var seen = {}, out = [];
      ((snapshot && snapshot.providers) || []).forEach(function (p) {
        (p.models || []).forEach(function (m) {
          var v = p.name + ',' + m;
          if (!seen[v]) { seen[v] = true; out.push(v); }
        });
      });
      routeModelChoices = out;
      disabledTargets = globalThis.RouteModelPicker.disabledTargets(snapshot.providers);
      globalThis.RouteModelPicker.refresh(els.routingBody);
      globalThis.RouteModelPicker.refresh(els.aliasAdd);
      els.routeChoices.textContent = '';
      out.forEach(function (v) {
        var o = document.createElement('option');
        o.value = v;
        els.routeChoices.appendChild(o);
      });
    }

    function routingKeysForScope(scope, s) {
      var keys = [];
      if (scope === 'models') {
        var seen = {};
        s.snapshot.routes.forEach(function (rt) {
          if (rt.scope === 'models' && rt.field && !seen[rt.field]) { seen[rt.field] = true; keys.push(routeKey('models', rt.field)); }
        });
        s.draftKeys.forEach(function (k) {
          var p = splitKey(k);
          if (p.scope === 'models' && p.field && !seen[p.field]) keys.push(k);
        });
      } else {
        ROUTING_SCENARIOS.forEach(function (field) {
          if (scope === 'global' || field !== 'background') keys.push(routeKey(scope, field));
        });
      }
      return keys;
    }

    function captureRoutingFocus() {
      restoreFocus = null;
      var a = document.activeElement;
      if (!a || !els.routingBody.contains(a)) return;
      var root = a.closest ? a.closest('.route') : null;
      if (!root || !root.dataset.key) return;
      var kind = null;
      if (a === root.querySelector('.route-input')) kind = 'target';
      else if (a.closest && a.closest('.fallback-add') && a.tagName === 'INPUT') kind = 'add';
      if (!kind) return;
      restoreFocus = { key: root.dataset.key, kind: kind, start: a.selectionStart, end: a.selectionEnd };
    }

    function restoreRoutingFocus() {
      if (!restoreFocus) return;
      var refs = routeRefs.get(restoreFocus.key);
      var input = refs && (restoreFocus.kind === 'target' ? refs.target : refs.addInput);
      if (input) {
        input.focus();
        if (typeof input.setSelectionRange === 'function') {
          var len = input.value.length;
          var s0 = Math.min(restoreFocus.start == null ? len : restoreFocus.start, len);
          var e0 = Math.min(restoreFocus.end == null ? len : restoreFocus.end, len);
          try { input.setSelectionRange(s0, e0); } catch { /* non-text inputs */ }
        }
      }
      restoreFocus = null;
    }

    function renderFallbackChips(refs, key, list) {
      refs.fbList.textContent = '';
      list.forEach(function (name, i) {
        var li = el('li', 'fallback-item');
        var handle = el('span', 'fallback-handle' + (list.length < 2 ? ' is-disabled' : ''), '⋮⋮');
        handle.setAttribute('aria-hidden', 'true');
        if (list.length >= 2) handle.title = '拖动调整顺序';
        else handle.setAttribute('aria-disabled', 'true');
        li.appendChild(handle);
        li.appendChild(el('span', 'fallback-order', (i + 1) + '.'));
        li.appendChild(el('span', 'fallback-name', globalThis.RouteModelPicker.label(name, isDisabledTarget)));
        var up = mkBtn('↑', '上移 ' + name, function () { routingCtrl.moveFallback(key, i, -1); });
        up.disabled = i === 0;
        var down = mkBtn('↓', '下移 ' + name, function () { routingCtrl.moveFallback(key, i, 1); });
        down.disabled = i === list.length - 1;
        var rm = mkBtn('✕', '删除回退 ' + name, function () { routingCtrl.removeFallback(key, i); });
        li.appendChild(up); li.appendChild(down); li.appendChild(rm);
        refs.fbList.appendChild(li);
      });
    }

    function syncRouteRow(refs, key) {
      var s = routingCtrl.state();
      var parts = splitKey(key);
      var draft = s.draft(key);
      var snap = s.snapshot;
      var canonicalT = snap ? canonicalTarget(snap, parts.scope, parts.field) : '';
      var canonicalF = snap ? canonicalFallback(snap, parts.scope, parts.field) : [];
      var targetVal = draft ? draft.target : canonicalT;
      // Never rewrite the value of a focused input; that would drop the draft
      // or move the caret mid-typing.
      if (document.activeElement !== refs.target && refs.target.value !== targetVal) refs.target.value = targetVal;
      globalThis.RouteModelPicker.syncHint(refs.target, isDisabledTarget);
      refs.unset.hidden = targetVal !== '';
      var isDirty = !!draft && !s.isClean(key);
      var saving = s.savingKey === key;
      if (refs.saveBtn) {
        refs.saveBtn.disabled = !isDirty || saving || s.savingGroups || s.flagsSaving || s.loading || mode === 'missing';
        refs.saveBtn.textContent = saving ? '保存中…' : '保存';
        refs.saveBtn.setAttribute('aria-busy', String(saving));
      }
      refs.resetBtn.hidden = !isDirty;
      refs.resetBtn.disabled = s.savingGroups && isModelGroupKey(key);
      refs.root.setAttribute('data-dirty', String(isDirty));
      var list = draft ? draft.fallback : canonicalF;
      var sig = JSON.stringify([list, list.map(isDisabledTarget)]);
      if (refs.lastChips !== sig) { refs.lastChips = sig; renderFallbackChips(refs, key, list); }
      var msgText = '', tone = null;
      if (s.saveError && s.saveError.key === key) msgText = s.saveError.message;
      else if (s.savedFlash && s.savedFlash.key === key) {
        var c = formatClock(s.savedFlash.at);
        msgText = c ? '已保存 ' + c : '已保存';
        tone = 'ok';
      }
      refs.msg.textContent = msgText;
      if (tone) refs.msg.setAttribute('data-tone', tone); else refs.msg.removeAttribute('data-tone');
    }

    function buildRouteRow(key) {
      var parts = splitKey(key);
      var labelText = routeLabel(parts.scope, parts.field);
      var root = el('div', 'route');
      root.dataset.key = key;
      var head = el('div', 'route-head');
      head.appendChild(el('span', 'route-name', labelText));
      var unset = el('span', 'badge badge-off route-unset', '未设置');
      head.appendChild(unset);
      root.appendChild(head);

      var targetWrap = el('div', 'route-target');
      var target = document.createElement('input');
      target.type = 'text';
      target.className = 'route-input';

      target.placeholder = '提供方,模型（留空清除）';
      target.setAttribute('aria-label', SCOPE_LABELS[parts.scope] + ' · ' + labelText + ' 目标');
      var clearBtn = mkBtn('✕', '清除 ' + labelText + '（保存后生效）', function () { routingCtrl.setTarget(key, ''); });
      clearBtn.className = 'btn btn-icon route-clear';
      targetWrap.appendChild(routePicker(target, function (v) { routingCtrl.setTarget(key, v); }));
      targetWrap.appendChild(clearBtn);
      root.appendChild(targetWrap);

      var fb = el('div', 'route-fallback');
      fb.appendChild(el('span', 'route-fallback-label', '回退顺序'));
      var fbList = el('ol', 'fallback-list');
      if (typeof FallbackDrag !== 'undefined') {
        FallbackDrag.attach(fbList, {
          onReorder: function (from, to) { routingCtrl.reorderFallback(key, from, to); },
          isDisabled: function () {
            var s = routingCtrl.state();
            return !s || s.loading || s.flagsSaving || s.savingGroups || s.savingKey === key;
          },
        });
      }
      fb.appendChild(fbList);
      var fbAdd = el('div', 'fallback-add');
      var addInput = document.createElement('input');
      addInput.type = 'text';
      addInput.className = 'route-input';

      addInput.placeholder = '添加回退，如 provider,model';
      addInput.setAttribute('aria-label', labelText + ' 添加回退');
      var addBtn = mkBtn('添加', '添加 ' + labelText + ' 回退', submitAdd);
      fbAdd.appendChild(routePicker(addInput, function () {
        addInput.removeAttribute('aria-invalid');
        addInput.title = '';
      }));
      fbAdd.appendChild(addBtn);
      fb.appendChild(fbAdd);
      root.appendChild(fb);

      var foot = el('div', 'route-foot');
      var msg = el('span', 'route-msg');
      foot.appendChild(msg);
      foot.appendChild(el('span', 'spacer'));
      var resetBtn = mkBtn('撤销', '撤销未保存的修改', function () { routingCtrl.resetDraft(key); });
      foot.appendChild(resetBtn);
      var saveBtn = null;
      if (!isModelGroup(parts.scope)) {
        saveBtn = mkBtn('保存', '保存 ' + labelText, function () { routingCtrl.saveRow(key); });
        saveBtn.className = 'btn btn-primary route-save';
        foot.appendChild(saveBtn);
      }
      root.appendChild(foot);

      function submitAdd() {
        var r = routingCtrl.addFallback(key, addInput.value);
        if (r && r.ok === false) {
          addInput.setAttribute('aria-invalid', 'true');
          addInput.title = r.message;
        } else {
          addInput.value = '';
          globalThis.RouteModelPicker.syncHint(addInput, isDisabledTarget);
          addInput.removeAttribute('aria-invalid');
          addInput.title = '';
          addInput.focus();
        }
      }
      // Typing only updates the draft; controller emits refresh status bits,
      // never the input values themselves.
      target.addEventListener('input', function () { routingCtrl.setTarget(key, target.value); });
      addInput.addEventListener('keydown', function (e) { if (!e.defaultPrevented && !e.isComposing && e.keyCode !== 229 && e.key === 'Enter') { e.preventDefault(); submitAdd(); } });
      addInput.addEventListener('input', function () { addInput.removeAttribute('aria-invalid'); addInput.title = ''; });

      var refs = { root: root, target: target, unset: unset, fbList: fbList, addInput: addInput, resetBtn: resetBtn, saveBtn: saveBtn, msg: msg, lastChips: null };
      syncRouteRow(refs, key);
      return refs;
    }

    function rebuildRouting() {
      captureRoutingFocus();
      els.routingBody.textContent = '';
      routeRefs.clear();
      if (!routingCtrl) {
        els.routingBody.appendChild(noteEl('桌面 IPC 不可用，无法读取路由配置。'));
        restoreRoutingFocus();
        return;
      }
      var s = routingCtrl.state();
      if (!s.snapshot) {
        // Before the first snapshot there is no real empty state to show.
        els.routingBody.appendChild(noteEl(s.loading ? '正在读取路由配置…' : '路由配置读取失败：' + (s.error || '未知错误')));
        restoreRoutingFocus();
        return;
      }
      updateChoices(s.snapshot);
      routingKeysForScope(activeScope, s).forEach(function (key) {
        var refs = buildRouteRow(key);
        routeRefs.set(key, refs);
        els.routingBody.appendChild(refs.root);
      });
      lastRoutingRevision = s.snapshot.revision;
      restoreRoutingFocus();
    }

    function renderRouting(s) {
      var busy = mode === 'missing' || s.loading || !!s.savingKey || s.savingGroups || s.flagsSaving;
      els.routingRefresh.disabled = busy;
      var snap = s.snapshot;
      var groupCount = (s.dirtyGroupKeys || []).length;
      els.routingSaveGroups.hidden = !isModelGroup(activeScope) && !groupCount && !s.savingGroups;
      els.routingSaveGroups.disabled = busy || !snap || !groupCount;
      els.routingSaveGroups.setAttribute('aria-busy', String(!!s.savingGroups));
      els.routingSaveGroups.textContent = s.savingGroups ? '保存模型组…' : '保存模型组' + (groupCount ? '（' + groupCount + ' 项）' : '');
      els.aliasAddBtn.disabled = !!s.savingGroups;
      els.routingRevision.textContent = snap ? '修订 ' + (snap.revision || '—') : '';
      if (snap && !s.flagsSaving) {
        els.flagFamily.checked = snap.familyRouting;
        els.flagFallback.checked = snap.fallbackEnabled;
      }
      var flagsBlocked = busy || !snap;
      els.flagFamily.disabled = flagsBlocked;
      els.flagFallback.disabled = flagsBlocked;
      els.routingFlagsMsg.textContent = s.flagsError || '';
      var banner = null, tone = null;
      if (s.error) { banner = '路由配置读取失败：' + s.error; tone = 'error'; }
      else if (s.saveError) { banner = s.saveError.message + '（未保存的修改已保留）'; tone = 'error'; }
      else if (s.groupSaveMessage) { banner = s.groupSaveMessage; tone = 'ok'; }
      setBanner(els.routingMsg, banner, tone);
      els.aliasAdd.hidden = activeScope !== 'models' || mode === 'missing';
      if (!snap) { rebuildRouting(); els.routingBody.setAttribute('aria-busy', String(s.loading)); return; }
      var expected = routingKeysForScope(activeScope, s);
      var current = Array.from(routeRefs.keys());
      var same = expected.length === current.length && expected.every(function (k) { return current.indexOf(k) !== -1; });
      if (!same) rebuildRouting();
      else {
        if (snap.revision !== lastRoutingRevision) { updateChoices(snap); lastRoutingRevision = snap.revision; }
        routeRefs.forEach(function (refs, k) { syncRouteRow(refs, k); });
      }
      els.routingBody.setAttribute('aria-busy', String(s.loading));
    }

    // ---- usage tab --------------------------------------------------------

    function usageNumCell(metric, label, value, fullValue) {
      var cell = el('div', 'usage-cell');
      cell.dataset.metric = metric;
      var num = el('span', 'usage-num', value === null ? '—' : String(value));
      if (fullValue != null) num.title = fullValue;
      cell.appendChild(num);
      cell.appendChild(el('span', 'usage-label', label));
      return cell;
    }

    function usageTable(titleText, headers, rows, numFrom) {
      var card = el('div', 'usage-card');
      card.appendChild(el('div', 'usage-title', titleText));
      if (!rows.length) {
        card.appendChild(noteEl('该周期暂无调用记录'));
        return card;
      }
      var table = el('table', 'usage-table');
      var thead = el('thead');
      var hr = el('tr');
      headers.forEach(function (h, i) {
        var th = el('th', i >= numFrom ? 'num' : null, h);
        th.setAttribute('scope', 'col');
        hr.appendChild(th);
      });
      thead.appendChild(hr);
      table.appendChild(thead);
      var tbody = el('tbody');
      rows.forEach(function (cells) {
        var tr = el('tr');
        cells.forEach(function (c, i) {
          var td = el('td', i >= numFrom ? 'num' : null, c.text);
          if (c.title != null) td.title = c.title;
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      card.appendChild(table);
      return card;
    }

    function renderUsageFilters(s) {
      var filters = s.filters || {};
      els.clearUsageFilters.disabled = !Object.keys(filters).length;
      els.usageFilters.forEach(function (select) {
        var key = select.dataset.filter, selected = filters[key] || '';
        var values = s.filterOptions ? s.filterOptions[USAGE_FILTER_OPTIONS[key]] : [];
        // Keep an active value removable even when the new period has no matches.
        if (selected && !values.includes(selected)) values = values.concat(selected);
        var choices = [''].concat(values);
        if (choices.length !== select.children.length || choices.some(function (v, i) { return v !== select.children[i].value; })) {
          select.textContent = '';
          choices.forEach(function (value) {
            var option = el('option', null, value ? (key === 'clientType' ? clientLabel(value) : value) : '全部');
            option.value = value;
            select.appendChild(option);
          });
        }
        select.value = selected;
        select.disabled = values.length === 0;
      });
      setBanner(els.filterMsg, s.optionsError ? '筛选选项读取失败：' + s.optionsError : null, 'error');
    }

    function renderUsage(s) {
      renderUsageFilters(s);
      els.usageRefresh.disabled = mode === 'missing' || s.loading;
      Array.prototype.slice.call(els.usagePeriods.querySelectorAll('.period-btn')).forEach(function (b) {
        b.setAttribute('aria-pressed', String(b.dataset.period === s.period));
      });
      var ts = s.snapshot ? formatTimestamp(s.snapshot.updatedAt) : null;
      els.usageUpdated.textContent = ts ? '更新于 ' + ts : (s.loading ? '正在读取…' : '');
      setBanner(els.usageMsg, s.error ? '用量读取失败：' + s.error : null, s.error ? 'error' : null);
      var body = els.usageBody;
      // Capture scroll/focus from the live scroller before teardown: the
      // browser resets them when the nodes are detached, and these programmatic
      // resets do not fire scroll/focus events to update an anchor.
      captureRecordsState();
      body.textContent = '';
      body.setAttribute('aria-busy', String(s.loading));
      if (!s.snapshot) {
        // No snapshot yet: never fabricate an empty state.
        body.appendChild(noteEl(s.loading ? '正在读取用量…' : (s.error ? '用量读取失败：' + s.error : '尚未读取用量数据')));
        if (s.trend) body.appendChild(buildUsageTrend(s.trend));
        renderRecords(recordsCtrl ? recordsCtrl.state() : null);
        return;
      }
      var u = s.snapshot;
      var totals = el('div', 'usage-card');
      totals.appendChild(el('div', 'usage-title', '汇总 · ' + USAGE_PERIOD_LABELS[u.period]));
      var grid = el('div', 'usage-grid');
      grid.appendChild(usageNumCell('requests', '请求', formatInt(u.totalRequests)));
      grid.appendChild(usageNumCell('success', '成功', formatInt(u.successCount)));
      grid.appendChild(usageNumCell('errors', '失败', formatInt(u.errorCount)));
      grid.appendChild(usageNumCell('rate', '成功率', formatSuccessRate(u.successCount, u.totalRequests)));
      var input = cacheMissInputTokens(u);
      var inclusive = inclusiveInputTokens(u);
      var totalTokens = rowTotalTokens(u);
      var covered = inclusive === null ? u.covered : null;
      var scope = covered ? '（部分记录）' : '';
      var cacheRead = covered ? covered.cacheReadTokens : u.cacheReadTokens;
      if (covered) {
        inclusive = covered.inputTokens;
        totalTokens = inclusive + covered.outputTokens;
        input = inclusive >= cacheRead ? inclusive - cacheRead : null;
      }
      function summaryTokenCell(metric, label, count) {
        var cell = recordsTokenCell(count);
        return usageNumCell(metric, label, cell.text, cell.title);
      }
      grid.appendChild(summaryTokenCell('total', '总 tokens' + scope, totalTokens));
      grid.appendChild(summaryTokenCell('input', '输入（未命中）' + scope, input));
      grid.appendChild(summaryTokenCell('output', '输出 tokens' + scope, covered ? covered.outputTokens : u.outputTokens));
      grid.appendChild(usageNumCell('cache-read', '缓存读' + scope, formatCompact(covered ? covered.cacheReadTokens : u.cacheReadTokens), formatInt(covered ? covered.cacheReadTokens : u.cacheReadTokens)));
      // Legacy gateways omit covered cache writes; display unknown rather
      // than mixing the covered subset with the full-window number.
      var writeCell = covered
        ? (covered.cacheWriteTokens == null ? null : formatCompact(covered.cacheWriteTokens))
        : formatCompact(u.cacheWriteTokens);
      var writeTitle = covered
        ? (covered.cacheWriteTokens == null ? null : formatInt(covered.cacheWriteTokens))
        : formatInt(u.cacheWriteTokens);
      grid.appendChild(usageNumCell('cache-write', '缓存写' + scope, writeCell, writeTitle));
      var hitRate = inclusive > 0 && cacheRead !== null && cacheRead <= inclusive
        ? (cacheRead / inclusive * 100).toFixed(1) + '%' : null;
      var cacheHitCell = usageNumCell('cache-hit', '缓存命中率' + scope, hitRate);
      cacheHitCell.title = '缓存读取 tokens ÷ 有效输入 tokens';
      grid.appendChild(cacheHitCell);
      grid.appendChild(usageNumCell('ttft', '平均 TTFT', formatMs(u.avgTtftMs)));
      grid.appendChild(usageNumCell('speed', '生成速度', formatSpeed(u.avgTokensPerSecond)));
      if (u.historicalInputEstimate) totals.title = '含历史记录估算';
      totals.appendChild(grid);
      body.appendChild(totals);
      if (!u.historicalInputEstimate) totals.appendChild(noteEl(covered
        ? '部分记录覆盖 ' + formatInt(covered.requests) + ' / ' + formatInt(u.successCount) + ' 次成功请求；各 token 列同用该子集。全部成功请求的缓存读为 ' + formatCompact(u.cacheReadTokens) + '。'
        : '总 tokens = 未命中输入 + 缓存读 + 输出。旧记录的缓存口径未知时显示 —。'));
      if (s.trend) {
        body.appendChild(buildUsageTrend(s.trend));
      } else {
        body.appendChild(buildDayChart(u.byDay, u.period === 'all'));
      }
      body.appendChild(buildModelChart(topModelsByTotal(u.byModel, 10)));
      function tokenRow(m) {
        var partial = partialRowTokens(m);
        var rowTotal = partial ? partial.total : rowTotalTokens(m);
        var input = partial ? partial.miss : cacheMissInputTokens(m);
        var output = partial ? partial.output : m.outputTokens;
        var read = partial ? partial.read : m.cacheReadTokens;
        var write = partial ? partial.write : m.cacheWriteTokens;
        var mark = partial ? ' *' : '';
        var cov = partial
          ? '（部分覆盖 ' + formatInt(partial.requests) + ' / ' + formatInt(partial.success) + ' 次成功请求，仅统计口径可确认的子集）'
          : '';
        function cell(value) {
          return { text: value == null ? '—' : formatCompact(value) + mark, title: value == null ? null : formatInt(value) + cov };
        }
        return [{ text: m.name + mark }, { text: formatInt(m.requests) || '—' },
          cell(input), cell(output), cell(read), cell(write), cell(rowTotal)];
      }
      var tokenHeaders = ['请求', '输入（未命中）', '输出', '缓存读', '缓存写', '总 tokens'];
      body.appendChild(usageTable('按模型', ['模型'].concat(tokenHeaders), u.byModel.map(tokenRow), 1));
      body.appendChild(usageTable('按提供方', ['提供方'].concat(tokenHeaders), u.byProvider.map(tokenRow), 1));
      body.appendChild(usageTable('按日期', ['日期'].concat(tokenHeaders), u.byDay.map(tokenRow), 1));
      if (u.byModel.concat(u.byProvider, u.byDay).some(partialRowTokens)) {
        body.appendChild(noteEl('带 * 的行输入口径部分未知：各 token 列仅统计口径可确认的成功请求子集（请求列仍为该桶全部请求），覆盖数见该行悬停提示。'));
      }
      renderRecords(recordsCtrl ? recordsCtrl.state() : null);
    }

    function buildUsageTrend(trend) {
      var title = '每日用量 · 近 ' + trend.dayCount + ' 天（有效输入 + 输出）';
      var card = trend.rows ? buildDayChart(trend.rows) : el('div', 'usage-card');
      if (trend.rows) card.querySelector('.usage-title').textContent = title;
      else {
        card.appendChild(el('div', 'usage-title', title));
        card.appendChild(noteEl(trend.error ? '趋势读取失败：' + trend.error : '正在读取趋势…'));
      }
      return card;
    }

    // Charts are plain divs; per-bar sizes go through CSSOM writes because the
    // CSP (style-src 'self') blocks inline style attributes.
    // Day-chart totals: the exact effective-input+output total when the whole
  // day is accountable; otherwise the confirmable covered subset, marked with
  // " *" and a coverage note (same convention as the detail tables and the web
  // console). Marking follows the SOURCE of the displayed number, never the
  // mere presence of an unknown-caliber record.
  function dayDisplay(row) {
    var total = rowTotalTokens(row);
    if (total !== null) {
      return { total: total, partial: false, input: cacheMissInputTokens(row),
        read: row.cacheReadTokens, output: row.outputTokens,
        note: null };
    }
    var partial = partialRowTokens(row);
    if (partial) {
      return { total: partial.total, partial: true, input: partial.miss,
        read: partial.read, output: partial.output,
        note: '部分覆盖 ' + formatInt(partial.requests) + ' / ' + formatInt(partial.success) + ' 次成功请求，仅统计口径可确认的子集' };
    }
    return { total: null, partial: false, input: null, read: row.cacheReadTokens,
      output: row.outputTokens, note: null };
  }

  function buildDayChart(rows, compact) {
      var card = el('div', 'usage-card');
      card.appendChild(el('div', 'usage-title', '每日用量（有效输入 + 输出）'));
      var days = (Array.isArray(rows) ? rows : []).slice().sort(function (a, b) {
        return String(a.name) < String(b.name) ? -1 : String(a.name) > String(b.name) ? 1 : 0;
      });
      if (!days.length) {
        card.appendChild(noteEl('该周期暂无调用记录'));
        return card;
      }
      if (days.length === 1) {
        var day = days[0];
        var shown = dayDisplay(day);
        var single = el('div', 'usage-day-summary');
        single.appendChild(el('div', 'usage-day-date', String(day.name)));
        var totalValue = el('div', 'usage-day-total', (formatCompact(shown.total) || '—') + (shown.partial ? ' *' : '') + ' tokens');
        if (shown.total !== null) totalValue.title = (shown.note ? shown.note + ' · ' : '') + formatInt(shown.total) + ' tokens';
        single.appendChild(totalValue);
        single.appendChild(el('div', 'usage-day-caption', '当日总量 · 有效输入 + 输出' + (shown.partial ? '（部分记录）' : '')));
        card.appendChild(single);
        return card;
      }
      var shown = days.map(dayDisplay);
      var totals = shown.map(function (d) { return d.total; });
      var max = Math.max.apply(null, totals.map(function (v) { return v === null ? 0 : v; }));
      var chart = el('div', compact ? 'usage-days-compact' : 'usage-days-fit');
      chart.setAttribute('role', 'region');
      chart.setAttribute('aria-label', compact ? '每日用量，全部历史' : '每日用量');
      var bars = el('div', 'usage-bars');
      days.forEach(function (d, i) {
        var v = totals[i];
        var info = shown[i];
        var pct = v > 0 && max > 0 ? Math.max(1, Math.round((v / max) * 100)) : 0;
        var col = el('div', 'usage-bar-col');
        if (!compact) {
          var value = el('div', 'usage-day-value', (formatCompact(v) || '—') + (info.partial ? ' *' : ''));
          if (v !== null) value.title = (info.note ? info.note + ' · ' : '') + formatInt(v) + ' tokens';
          col.appendChild(value);
        }
        var track = el('div', 'usage-day-track');
        var bar = el('div', 'usage-bar');
        bar.style.height = pct + '%';
        bar.hidden = v === null;
        var input = info.input;
        bar.title = d.name + ' · 输入（未命中） ' + (formatCompact(input) || '—') + '（' + (formatInt(input) || '—') + '）'
          + ' · 缓存读 ' + (formatInt(info.read) || '—')
          + ' · 输出 ' + (formatCompact(info.output) || '—') + '（' + (formatInt(info.output) || '—') + '）'
          + ' · 总量 ' + (formatCompact(v) || '—') + '（' + (formatInt(v) || '—') + '）'
          + (info.note ? ' · ' + info.note : '');
        track.appendChild(bar);
        col.appendChild(track);
        col.title = bar.title;
        if (!compact) {
          var date = el('time', 'usage-day-date', String(d.name).slice(5));
          date.dateTime = d.name;
          date.title = d.name;
          col.appendChild(date);
        }
        bars.appendChild(col);
      });
      chart.appendChild(bars);
      if (compact) {
        var axis = el('div', 'usage-day-range');
        axis.appendChild(el('span', 'usage-day-date', days[0].name));
        axis.appendChild(el('span', 'usage-day-date', days[days.length - 1].name));
        chart.appendChild(axis);
      }
      card.appendChild(chart);
      return card;
    }

    function buildModelChart(models) {
      var card = el('div', 'usage-card');
      card.appendChild(el('div', 'usage-title', '模型 Top 10（按有效总量）'));
      if (!Array.isArray(models) || !models.length) {
        card.appendChild(noteEl('该周期暂无调用记录'));
        return card;
      }
      var max = 0;
      models.forEach(function (m) {
        var t = rowTotalTokens(m) || 0;
        if (t > max) max = t;
      });
      var list = el('div', 'usage-hbar');
      models.forEach(function (m) {
        var total = rowTotalTokens(m);
        // Visible bars floor at 1% so a tiny-but-nonzero total still renders.
        var pct = total > 0 && max > 0 ? Math.max(1, Math.round((total / max) * 1000) / 10) : 0;
        var row = el('div', 'usage-hbar-row');
        var name = el('span', 'usage-hbar-name', m.name);
        name.title = m.name + ' · 请求 ' + (formatInt(m.requests) || '—')
          + ' · 输入（未命中） ' + (formatInt(cacheMissInputTokens(m)) || '—') + ' · 输出 ' + (formatInt(m.outputTokens) || '—')
          + ' · 缓存读 ' + (formatInt(m.cacheReadTokens) || '—') + ' / 缓存写 ' + (formatInt(m.cacheWriteTokens) || '—');
        var track = el('div', 'usage-hbar-track');
        var fill = el('div', 'usage-hbar-fill');
        fill.style.width = pct + '%';
        track.appendChild(fill);
        var totalSpan = el('span', 'usage-hbar-total', formatCompact(total) || '—');
        if (formatInt(total) != null) totalSpan.title = formatInt(total);
        row.appendChild(name);
        row.appendChild(track);
        row.appendChild(totalSpan);
        list.appendChild(row);
      });
      card.appendChild(list);
      return card;
    }

    function recordClock(ts) {
      var s = toStr(ts);
      if (!s) return null;
      var t = new Date(s);
      return Number.isNaN(t.getTime()) ? s : formatClock(t.getTime());
    }
    var RECORD_HEADERS = ['时间', '提供方', '模型', '路由', '客户端', '输入（未命中）', '输出', '缓存读', '缓存写', '耗时', 'TTFT', '速度', '状态'];
    function recordsTokenCell(value) {
      return {
        text: value == null ? '—' : formatCompact(value),
        title: value == null ? null : formatInt(value),
      };
    }
    function recordsNumCell(cell) {
      var td = el('td', 'num', cell.text);
      if (cell.title != null) td.title = cell.title;
      return td;
    }
    function buildRecordsTable(records) {
      var table = el('table', 'records-table');
      var thead = el('thead');
      var hr = el('tr');
      RECORD_HEADERS.forEach(function (h, i) {
        var th = el('th', i >= 5 && i <= 11 ? 'num' : null, h);
        th.setAttribute('scope', 'col');
        hr.appendChild(th);
      });
      thead.appendChild(hr);
      table.appendChild(thead);
      var tbody = el('tbody');
      records.forEach(function (r) {
        var tr = el('tr');
        var time = recordClock(r.timestamp);
        var timeTd = el('td', null, time || '—');
        if (r.timestamp) timeTd.title = r.timestamp;
        tr.appendChild(timeTd);
        tr.appendChild(el('td', null, r.provider));
        // Mirrors the Web usage table: the model column carries the routing
        // chain (request → routed → upstream), the route column carries the
        // family/scenario tag only.
        var chain = modelChain(r);
        var modelTd = el('td', 'cell-route', chain);
        modelTd.title = chain;
        tr.appendChild(modelTd);
        var routeTag = r.modelFamily
          ? r.modelFamily + '/' + (r.scenarioType || 'default')
          : (r.scenarioType || 'default');
        tr.appendChild(el('td', null, routeTag));
        tr.appendChild(el('td', null, clientLabel(r.clientType)));
        tr.appendChild(recordsNumCell(recordsTokenCell(cacheMissInputTokens(r))));
        tr.appendChild(recordsNumCell(recordsTokenCell(r.outputTokens)));
        tr.appendChild(recordsNumCell(recordsTokenCell(r.cacheReadTokens)));
        tr.appendChild(recordsNumCell(recordsTokenCell(r.cacheWriteTokens)));
        tr.appendChild(recordsNumCell({ text: formatMs(r.durationMs) || '—' }));
        tr.appendChild(recordsNumCell({ text: formatMs(r.ttftMs) || '—' }));
        tr.appendChild(recordsNumCell({ text: formatSpeed(r.tokensPerSecond) || '—' }));
        var failed = r.status === 'error';
        var statusTd = el('td', null);
        var dot = el('span', 'record-dot');
        dot.setAttribute('data-tone', failed ? 'error' : 'ok');
        statusTd.appendChild(dot);
        // The message stays a tooltip; responseBody is never projected across IPC.
        statusTd.title = failed ? (r.errorMessage || '调用失败') : '成功';
        tr.appendChild(statusTd);
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      return table;
    }

    function buildRecordsCard() {
      var root = el('div', 'usage-card records-card');
      root.appendChild(el('div', 'usage-title', '调用记录'));
      var pager = el('div', 'records-pager');
      var prev = mkBtn('‹ 上一页', '上一页', function () { if (recordsCtrl) recordsCtrl.prev(); });
      var info = el('span', 'records-info');
      var next = mkBtn('下一页 ›', '下一页', function () { if (recordsCtrl) recordsCtrl.next(); });
      pager.appendChild(prev);
      pager.appendChild(info);
      pager.appendChild(next);
      root.appendChild(pager);
      var scroll = el('div', 'records-scroll');
      root.appendChild(scroll);
      var bar = el('input', 'records-scroll-bar');
      bar.type = 'range';
      bar.min = '0';
      bar.setAttribute('aria-label', '横向滚动调用记录');
      root.appendChild(bar);
      function syncBar() {
        var distance = Math.max(0, scroll.scrollWidth - scroll.clientWidth);
        bar.hidden = !distance;
        bar.max = String(distance);
        bar.value = String(scroll.scrollLeft);
      }
      bar.addEventListener('input', function () { scroll.scrollLeft = Number(bar.value); });
      scroll.addEventListener('scroll', function () { bar.value = String(scroll.scrollLeft); });
      var observer = typeof ResizeObserver === 'function' ? new ResizeObserver(syncBar) : null;
      if (observer) observer.observe(scroll);
      return { root: root, prev: prev, info: info, next: next, scroll: scroll,
        syncBar: syncBar, observer: observer };
    }

    function syncRecordsCard(refs, rs) {
      var missing = !recordsCtrl;
      var loading = !!rs && rs.loading === true;
      refs.prev.disabled = missing || loading || !rs || !rs.canPrev;
      refs.next.disabled = missing || loading || !rs || !rs.canNext;
      if (rs && rs.totalPages !== null) {
        refs.info.textContent = '第 ' + rs.page + ' / ' + rs.totalPages + ' 页 · 共 ' + (formatInt(rs.total) || '—') + ' 条';
      } else if (loading) {
        refs.info.textContent = '正在读取调用记录…';
      } else {
        refs.info.textContent = '—';
      }
      refs.scroll.textContent = '';
      if (missing) {
        refs.scroll.appendChild(noteEl('桌面 IPC 不可用，无法读取调用记录。'));
        return;
      }
      if (rs && rs.error) {
        var err = noteEl('调用记录读取失败：' + rs.error);
        err.setAttribute('data-tone', 'error');
        refs.scroll.appendChild(err);
        return;
      }
      if (!rs || !rs.data) {
        refs.scroll.appendChild(noteEl(loading ? '正在读取调用记录…' : '尚未读取调用记录'));
        return;
      }
      if (!rs.data.records.length) {
        refs.scroll.appendChild(noteEl(Object.keys(rs.filters).length ? '没有符合筛选条件的调用记录' : '该周期暂无调用记录'));
        return;
      }
      refs.scroll.appendChild(buildRecordsTable(rs.data.records));
    }

    var recordsRefs = null;
    // Synchronously captured UI state, read BEFORE the usage body is torn
    // down. Real browsers reset scrollLeft (and drop button focus) when the
    // scroller is detached or its panel hidden, and programmatic changes do
    // not reliably fire scroll/focus events — so the anchors must be captured
    // directly from the live nodes rather than maintained by event listeners.
    var pendingRecordsScroll = 0;
    var pendingPagerFocus = null;
    var keepScrollAcrossHide = false;
    function captureRecordsState() {
      if (!recordsRefs || !recordsRefs.root.parentNode) return;
      // While the panel is hidden the browser already reports scrollLeft 0;
      // keep the value selectTab captured before hiding instead.
      var visible = recordsRefs.scroll.offsetParent !== null;
      if (!keepScrollAcrossHide && visible) pendingRecordsScroll = recordsRefs.scroll.scrollLeft;
      pendingPagerFocus = document.activeElement === recordsRefs.next ? 'next'
        : document.activeElement === recordsRefs.prev ? 'prev' : null;
    }
    function renderRecords(rs) {
      // renderUsage rebuilds usage-body on every emit, so the records card is
      // re-appended after it; records-only updates sync the existing card.
      var attached = !!(recordsRefs && recordsRefs.root.parentNode);
      var preservedScroll = attached ? recordsRefs.scroll.scrollLeft : pendingRecordsScroll;
      var restoreFocus = attached ? null : pendingPagerFocus;
      if (!attached) {
        if (recordsRefs && recordsRefs.observer) recordsRefs.observer.disconnect();
        recordsRefs = buildRecordsCard();
        els.usageBody.appendChild(recordsRefs.root);
      }
      syncRecordsCard(recordsRefs, rs);
      if (preservedScroll > 0) recordsRefs.scroll.scrollLeft = preservedScroll;
      recordsRefs.syncBar();
      // Restore keyboard focus to the rebuilt pager when the user had a pager
      // button focused before the rebuild, unless focus moved elsewhere.
      if (restoreFocus) {
        var target = restoreFocus === 'next' ? recordsRefs.next : recordsRefs.prev;
        var focusElsewhere = document.activeElement &&
          document.activeElement !== target && document.activeElement !== document.body;
        if (target && !target.disabled && !focusElsewhere) target.focus();
      }
      pendingRecordsScroll = 0;
      pendingPagerFocus = null;
      keepScrollAcrossHide = false;
    }

    // ---- clients tab ------------------------------------------------------

    var clientRefs = new Map();

    function clientNote(text) {
      var li = el('li', 'note');
      li.textContent = text;
      return li;
    }

    function rebuildClientActions(refs, c, s) {
      refs.actions.textContent = '';
      refs.confirm.textContent = '';
      if (s.confirmId === c.id) {
        refs.actions.hidden = true;
        refs.confirm.hidden = false;
        refs.confirm.appendChild(el('span', 'client-confirm-text', '恢复会改写「' + c.name + '」的配置并断开 CCR 接管，确认恢复？'));
        var row = el('div', 'client-confirm-actions');
        var yes = document.createElement('button');
        yes.type = 'button'; yes.className = 'btn btn-danger'; yes.textContent = '确认恢复';
        yes.addEventListener('click', function () { clientsCtrl.confirmRestore(c.id); });
        var no = document.createElement('button');
        no.type = 'button'; no.className = 'btn'; no.textContent = '取消';
        no.addEventListener('click', function () { clientsCtrl.cancelRestore(); });
        row.appendChild(yes); row.appendChild(no);
        refs.confirm.appendChild(row);
        return;
      }
      refs.actions.hidden = false;
      refs.confirm.hidden = true;
      var blocked = !!s.pending || s.loading || s.confirmId !== null || mode === 'missing';
      var missing = !c.exists;
      var missingTitle = missing ? '未找到该客户端的配置文件' : null;
      var main = document.createElement('button');
      main.type = 'button';
      main.className = 'btn';
      main.textContent = c.enabled ? '断开' : '接入';
      main.disabled = blocked || missing;
      main.title = missingTitle || (c.enabled ? '断开该客户端与 CCR 的接入' : '将「' + c.name + '」接入 CCR');
      main.setAttribute('aria-label', c.name + ' ' + main.textContent);
      main.addEventListener('click', function () {
        if (c.enabled) clientsCtrl.disconnect(c.id); else clientsCtrl.connect(c.id);
      });
      refs.actions.appendChild(main);
      if (c.managed) {
        var r = document.createElement('button');
        r.type = 'button';
        r.className = 'btn btn-danger-quiet';
        r.textContent = '恢复原配置';
        r.disabled = blocked || missing;
        r.title = missingTitle || '恢复客户端接入 CCR 前的原始配置（需确认）';
        r.setAttribute('aria-label', c.name + ' 恢复原配置');
        r.addEventListener('click', function () { clientsCtrl.requestRestore(c.id); });
        refs.actions.appendChild(r);
      }
    }

    function syncClientRow(refs, c, s) {
      refs.name.textContent = c.name;
      refs.idSpan.textContent = c.id;
      var badgeSig = [c.enabled, c.managed, c.exists].join('|');
      if (refs.badgeSig !== badgeSig) {
        refs.badgeSig = badgeSig;
        refs.badges.textContent = '';
        refs.badges.appendChild(el('span', 'badge ' + (c.enabled ? 'badge-plan' : 'badge-off'), c.enabled ? '已接入' : '未接入'));
        if (c.managed) refs.badges.appendChild(el('span', 'badge', '接管'));
        if (!c.exists) refs.badges.appendChild(el('span', 'badge badge-stale', '配置缺失'));
      }
      var metaParts = [];
      if (c.activeModel) metaParts.push('当前模型 ' + c.activeModel);
      if (c.modelAlias) metaParts.push('别名 ' + c.modelAlias);
      if (!c.exists) metaParts.push('未找到配置文件');
      refs.meta.textContent = metaParts.join(' · ');
      refs.meta.hidden = metaParts.length === 0;
      var actionSig = [c.enabled, c.managed, c.exists, s.confirmId, !!s.pending, s.loading].join('|');
      if (refs.actionSig !== actionSig) {
        refs.actionSig = actionSig;
        rebuildClientActions(refs, c, s);
      }
      refs.error.textContent = s.rowError && s.rowError.id === c.id ? s.rowError.message : '';
      refs.root.setAttribute('aria-busy', String(!!s.pending && s.pending.id === c.id));
      refs.root.dataset.disabled = String(!c.enabled);
    }

    function buildClientRow() {
      var li = el('li', 'client');
      var head = el('div', 'client-head');
      var nameWrap = el('div');
      nameWrap.className = 'client-title';
      var name = el('span', 'client-name');
      var idSpan = el('span', 'client-id');
      nameWrap.appendChild(name);
      nameWrap.appendChild(idSpan);
      var badges = el('span', 'card-badges');
      head.appendChild(nameWrap);
      head.appendChild(badges);
      li.appendChild(head);
      var meta = el('p', 'client-meta'); meta.hidden = true;
      li.appendChild(meta);
      var actions = el('div', 'client-actions');
      li.appendChild(actions);
      var confirm = el('div', 'client-confirm'); confirm.hidden = true;
      li.appendChild(confirm);
      var error = el('p', 'client-error');
      li.appendChild(error);
      els.clientsList.appendChild(li);
      return { root: li, name: name, idSpan: idSpan, badges: badges, meta: meta, actions: actions, confirm: confirm, error: error, badgeSig: null, actionSig: null };
    }

    function renderClients(s) {
      els.clientsRefresh.disabled = mode === 'missing' || s.loading || !!s.pending;
      var banner = null, tone = null;
      if (s.error) { banner = '客户端状态读取失败：' + s.error; tone = 'error'; }
      else if (s.snapshot && s.snapshot.success === false && s.snapshot.message) { banner = s.snapshot.message; tone = 'error'; }
      setBanner(els.clientsMsg, banner, tone);
      els.clientsList.setAttribute('aria-busy', String(s.loading));
      var note = null;
      if (!s.snapshot) note = s.loading ? '正在读取客户端…' : (s.error ? '' : '尚未读取客户端状态');
      else if (!s.snapshot.clients.length) note = '未发现可接入的客户端';
      var noteLi = els.clientsList.querySelector('.note');
      if (note) {
        if (!noteLi) { noteLi = clientNote(''); els.clientsList.insertBefore(noteLi, els.clientsList.firstChild); }
        noteLi.textContent = note;
        if (s.error && !s.snapshot) { noteLi.textContent = '客户端状态读取失败：' + s.error; noteLi.setAttribute('data-tone', 'error'); }
        else noteLi.removeAttribute('data-tone');
      } else if (noteLi) noteLi.remove();
      if (!s.snapshot) {
        clientRefs.forEach(function (refs) { refs.root.remove(); });
        clientRefs.clear();
        return;
      }
      var seen = new Set();
      s.snapshot.clients.forEach(function (c) {
        if (!c.id) return;
        seen.add(c.id);
        var refs = clientRefs.get(c.id);
        if (!refs) { refs = buildClientRow(); clientRefs.set(c.id, refs); }
        syncClientRow(refs, c, s);
      });
      clientRefs.forEach(function (refs, id) {
        if (!seen.has(id)) { refs.root.remove(); clientRefs.delete(id); }
      });
    }

    // ---- tabs -------------------------------------------------------------

    var TAB_IDS = ['quota', 'routing', 'usage', 'clients', 'projects', 'plugins', 'settings'];
    var tabButtons = {};
    var panels = {};
    TAB_IDS.forEach(function (id) {
      tabButtons[id] = document.getElementById('tab-' + id);
      panels[id] = document.getElementById('panel-' + id);
    });
    var refreshAutostart = bindAutostart(invoke, document.getElementById('desktop-autostart'), document.getElementById('desktop-autostart-msg'));
    var activeTab = 'quota', refreshQuotaOnReturn = false;
    var loadedTabs = { quota: true };
    var providerForm = mountProviderForm(invoke, function (name) {
      controller.refreshProvider(name, true);
      credentialsCtrl.refresh(true);
      refreshRoutingAfterProviderChange();
    });
    function refreshRoutingAfterProviderChange() {
      if (!loadedTabs.routing) return;
      // Wait for any pre-change snapshot or save so its result cannot win.
      function busy(s) { return s.loading || s.savingKey || s.savingGroups || s.flagsSaving; }
      if (!busy(routingCtrl.state())) { routingCtrl.refresh(); return; }
      var unsubscribe = routingCtrl.subscribe(function (s) {
        if (busy(s)) return;
        unsubscribe();
        routingCtrl.refresh();
      });
    }

    // While the usage tab stays open, periodically refresh snapshot + records
    // so long sessions see fresh totals. Entering the tab always loads once;
    // leaving clears the timer. Tests/preview can shorten the interval via
    // window.__CCR_USAGE_REFRESH_MS__.
    var usageTimer = null;
    function stopUsageAutoRefresh() {
      if (usageTimer) { clearInterval(usageTimer); usageTimer = null; }
    }
    function startUsageAutoRefresh() {
      stopUsageAutoRefresh();
      if (!usageCtrl || !recordsCtrl) return;
      var ms = 30000;
      if (typeof window !== 'undefined' && window.__CCR_USAGE_REFRESH_MS__ > 0) ms = Number(window.__CCR_USAGE_REFRESH_MS__);
      usageTimer = setInterval(function () { usageCtrl.refresh(); recordsCtrl.refresh(); }, ms);
      // Tests/embedded runs must not be kept alive by the polling timer.
      if (usageTimer && typeof usageTimer.unref === 'function') usageTimer.unref();
    }

    function maybeLoadTab(name) {
      if (mode === 'missing') return;
      if (name === 'projects') { projectsCtrl.refresh(); return; }
      if (loadedTabs[name]) return;
      loadedTabs[name] = true;
      if (name === 'routing') routingCtrl.refresh();
      if (name === 'clients') clientsCtrl.refresh();
      if (name === 'plugins') pluginsPanel.load();
      if (name === 'settings') settings.reload();
    }

    function selectTab(name) {
      if (TAB_IDS.indexOf(name) === -1) return;
      if (name !== 'quota') { providerForm.close(false); if (codexReset) codexReset.cancel(false); }
      if (name !== 'plugins') pluginsPanel.cancel(false);
      if (updates) updates.showSettings(name === 'settings');
      // Before hiding the current panel, capture the usage scroller while it
      // is still visible: once display:none applies, the browser reports
      // scrollLeft 0, so a read after hiding cannot preserve the position.
      if (activeTab === 'usage' && name !== 'usage' && recordsRefs && recordsRefs.root.parentNode) {
        pendingRecordsScroll = recordsRefs.scroll.scrollLeft;
        keepScrollAcrossHide = true;
      }
      activeTab = name;
      syncCodexTier();
      // Show the target panel before refreshing: reading layout/scroll state
      // while a panel is display:none is unreliable in real browsers.
      TAB_IDS.forEach(function (id) {
        var on = id === name;
        tabButtons[id].setAttribute('aria-selected', String(on));
        tabButtons[id].tabIndex = on ? 0 : -1;
        panels[id].hidden = !on;
      });
      // Polling lifecycle lives here, not in maybeLoadTab (which early-returns
      // once a tab has loaded): re-entering the tab must both resume the
      // timer and reload immediately, so the panel never shows stale data
      // for up to one interval.
      if (name === 'usage' && usageCtrl && recordsCtrl) {
        usageCtrl.refresh();
        recordsCtrl.refresh();
        startUsageAutoRefresh();
      } else {
        stopUsageAutoRefresh();
      }
      if (name === 'clients') refreshAutostart();
      if (name === 'quota' && refreshQuotaOnReturn) {
        refreshQuotaOnReturn = false;
        controller.refreshAll(true);
      }
      maybeLoadTab(name);
    }

    els.tabs.addEventListener('keydown', function (event) {
      var idx = TAB_IDS.indexOf(activeTab);
      var next = null;
      if (event.key === 'ArrowRight') next = TAB_IDS[(idx + 1) % TAB_IDS.length];
      else if (event.key === 'ArrowLeft') next = TAB_IDS[(idx + TAB_IDS.length - 1) % TAB_IDS.length];
      else if (event.key === 'Home') next = TAB_IDS[0];
      else if (event.key === 'End') next = TAB_IDS[TAB_IDS.length - 1];
      if (!next) return;
      event.preventDefault();
      selectTab(next);
      tabButtons[next].focus();
    });
    TAB_IDS.forEach(function (id) {
      tabButtons[id].addEventListener('click', function () { selectTab(id); });
    });

    // ---- wiring -----------------------------------------------------------

    scopeButtons().forEach(function (b) {
      b.addEventListener('click', function () {
        var scope = b.dataset.scope;
        if (ROUTING_SCOPES.indexOf(scope) === -1) return;
        activeScope = scope;
        scopeButtons().forEach(function (x) { x.setAttribute('aria-pressed', String(x === b)); });
        renderRouting(routingCtrl ? routingCtrl.state() : { snapshot: null, loading: false, error: null, flagsSaving: false, flagsError: null, savingKey: null, saveError: null, savedFlash: null, draftKeys: [], draft: function () { return null; }, isClean: function () { return true; } });
      });
    });
    els.flagFamily.addEventListener('change', function () {
      if (routingCtrl) routingCtrl.setFlag('familyRouting', els.flagFamily.checked);
    });
    els.flagFallback.addEventListener('change', function () {
      if (routingCtrl) routingCtrl.setFlag('fallbackEnabled', els.flagFallback.checked);
    });
    els.routingRefresh.addEventListener('click', function () { if (routingCtrl) routingCtrl.refresh(); });
    els.routingSaveGroups.addEventListener('click', function () { if (routingCtrl) routingCtrl.saveGroups(); });
    var aliasParent = els.aliasTarget.parentNode;
    aliasParent.insertBefore(routePicker(els.aliasTarget, function () {}), els.aliasAddBtn);
    els.aliasAddBtn.addEventListener('click', function () {
      if (!routingCtrl) return;
      var r = routingCtrl.createAlias(els.aliasName.value, els.aliasTarget.value);
      if (r && r.ok === false) els.aliasAddMsg.textContent = r.message;
      else {
        els.aliasAddMsg.textContent = '';
        els.aliasName.value = '';
        els.aliasTarget.value = '';
        globalThis.RouteModelPicker.syncHint(els.aliasTarget, isDisabledTarget);
        els.aliasName.focus();
      }
    });
    [els.aliasName, els.aliasTarget].forEach(function (input) {
      input.addEventListener('keydown', function (e) {
        if (!e.defaultPrevented && !e.isComposing && e.keyCode !== 229 && e.key === 'Enter') { e.preventDefault(); els.aliasAddBtn.click(); }
      });
    });
    Array.prototype.slice.call(els.usagePeriods.querySelectorAll('.period-btn')).forEach(function (b) {
      b.addEventListener('click', function () {
        if (usageCtrl) usageCtrl.setPeriod(b.dataset.period);
        if (recordsCtrl) recordsCtrl.setPeriod(b.dataset.period); // resets to page 1
      });
    });
    function applyUsageFilters(filters) {
      if (!usageCtrl || !recordsCtrl) return;
      usageCtrl.setFilters(filters);
      recordsCtrl.setFilters(filters);
    }
    els.usageFilters.forEach(function (select) {
      select.addEventListener('change', function () {
        var filters = {};
        els.usageFilters.forEach(function (field) {
          if (field.value) filters[field.dataset.filter] = field.value;
        });
        applyUsageFilters(filters);
      });
    });
    els.clearUsageFilters.addEventListener('click', function () { applyUsageFilters({}); });
    els.usageRefresh.addEventListener('click', function () {
      if (usageCtrl) usageCtrl.refresh();
      if (recordsCtrl) recordsCtrl.refresh();
    });
    els.clientsRefresh.addEventListener('click', function () { refreshAutostart(); if (clientsCtrl) clientsCtrl.refresh(); });
    els.serviceStart.addEventListener('click', function () { if (serviceCtrl) serviceCtrl.action('start'); });
    els.serviceStop.addEventListener('click', function () { if (serviceCtrl) serviceCtrl.action('stop'); });
    els.serviceRefresh.addEventListener('click', function () { if (serviceCtrl) serviceCtrl.refresh(); });
    els.serviceReload.addEventListener('click', function () {
      if (!invoke || reloadPending || !serviceCtrl) return;
      var s = serviceCtrl.state();
      if (!reloadableService(s.service) || s.loading || s.pending) return;
      reloadPending = true;
      showReloadMsg(null, null);
      renderService(s);
      invoke('config_reload').then(function (r) {
        var keys = r && Array.isArray(r.restartRequired)
          ? r.restartRequired.filter(function (k) { return typeof k === 'string' && k; })
          : [];
        reloadPending = false;
        showReloadMsg(keys.length
          ? '配置已重载；' + keys.join('/') + ' 变更需停止后重新启动服务才能生效'
          : '配置已重载', keys.length ? 'warn' : null);
        renderService(serviceCtrl.state());
      }, function (err) {
        reloadPending = false;
        showReloadMsg('重载配置失败：' + errorMessage(err), 'error');
        renderService(serviceCtrl.state());
      });
    });

    if (controller) {
      controller.subscribe(render);
      render(controller.state());
      els.refreshAll.addEventListener('click', function () {
        controller.refreshAll();
        if (activeTab === 'projects' && projectsCtrl) projectsCtrl.refresh();
      });
      els.list.addEventListener('click', function (event) {
        var target = event.target && event.target.closest ? event.target : null;
        if (!target) return;
        var btn = target.closest('[data-refresh]');
        if (btn) {
          var card = btn.closest('.card');
          if (card && card.dataset.provider) controller.refreshProvider(card.dataset.provider);
          return;
        }
        var providerCard = target.closest('.card');
        if (!providerCard || !providerCard.dataset.provider) return;
        var name = providerCard.dataset.provider;
        var edit = target.closest('.card-edit');
        if (edit) { providerForm.edit(name, edit); return; }
        var enableSwitch = target.closest('[data-enable]');
        if (enableSwitch) {
          var wanted = enableSwitch.checked;
          enableSwitch.disabled = true;
          invoke('provider_set_enabled', { name: name, enabled: wanted })
            .then(function () {
              controller.refreshProvider(name);
              refreshRoutingAfterProviderChange();
            })
            .catch(function (err) {
              // Roll back the switch; the next snapshot remains authoritative.
              enableSwitch.checked = !wanted;
              enableSwitch.disabled = false;
              var refs = cards.get(name);
              if (refs) setBanner(refs.error, '操作失败：' + errorMessage(err), 'error');
            });
          return;
        }
        if (!credentialsCtrl) return;
        if (target.closest('[data-creds-open]')) credentialsCtrl.open(name);
        else if (target.closest('[data-creds-cancel]')) credentialsCtrl.close();
        else if (target.closest('[data-creds-save]')) {
          var refs = cards.get(name);
          if (refs) credentialsCtrl.save(name, { accessKey: refs.credsAk.value, secretKey: refs.credsSk.value });
        } else if (target.closest('[data-creds-clear]')) credentialsCtrl.clear(name);
      });
      controller.refreshAll();
    } else {
      render({ snapshot: null, rows: [], count: null, loadingAll: false, fullError: null });
    }
    if (credentialsCtrl) {
      credentialsCtrl.subscribe(renderCredentials);
      credentialsCtrl.refresh();
    }
    if (serviceCtrl) {
      serviceCtrl.subscribe(renderService);
      renderService(serviceCtrl.state());
      serviceCtrl.refresh();
      // Startup finishes asynchronously after the first paint. Keep the local
      // service controls current without reloading route drafts or other tabs.
      if (typeof window.setInterval === 'function') {
        window.setInterval(function () {
          if (document.visibilityState !== 'hidden') serviceCtrl.refresh();
        }, 3000);
      }
    } else renderService({ service: null, loading: false, pending: null, error: null });
    if (routingCtrl) {
      routingCtrl.subscribe(renderRouting);
      renderRouting(routingCtrl.state());
    } else renderRouting({ snapshot: null, loading: false, error: null, flagsSaving: false, flagsError: null, savingKey: null, saveError: null, savedFlash: null, draftKeys: [], draft: function () { return null; }, isClean: function () { return true; } });
    if (usageCtrl) {
      usageCtrl.subscribe(renderUsage);
      renderUsage(usageCtrl.state());
    } else renderUsage({ snapshot: null, loading: false, error: null, period: DEFAULT_USAGE_PERIOD });
    if (recordsCtrl) {
      recordsCtrl.subscribe(renderRecords);
      renderRecords(recordsCtrl.state());
    } else renderRecords(null);
    if (clientsCtrl) {
      clientsCtrl.subscribe(renderClients);
      renderClients(clientsCtrl.state());
    } else renderClients({ snapshot: null, loading: false, error: null, pending: null, rowError: null, confirmId: null });

    els.openUi.addEventListener('click', function () { safeCommand('quota_open_ui'); });
    els.quit.addEventListener('click', function () { safeCommand('quota_quit'); });
    window.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229 && !event.defaultPrevented) {
        if ((codexReset && codexReset.cancel(true)) || providerForm.escape() || (activeTab === 'plugins' && pluginsPanel.cancel(true))) event.preventDefault();
        else safeCommand('quota_hide');
      }
    });
    // The web UI can change project settings while the desktop is unfocused.
    window.addEventListener('focus', function () {
      if (serviceCtrl) serviceCtrl.refresh();
      if (activeTab === 'projects' && projectsCtrl) projectsCtrl.refresh();
      syncCodexTier(true);
      if (activeTab === 'quota' && controller) controller.refreshAll(true);
      else if (codexReset) {
        refreshQuotaOnReturn = true;
        codexReset.attach(null, null);
      }
      if (activeTab === 'quota' && credentialsCtrl) credentialsCtrl.refresh();
    });
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
  }
})();
