'use strict';

/**
 * window.api 桥接层：Electron preload 的 1:1 替身。
 *
 * 渲染层（map.js / library.js / minimap.js）只认 window.api，一行都不用改。
 * 这里把每个方法转成一次 Tauri invoke('api_call', { cmd, args })，Rust 侧
 * src-tauri/src/commands.rs 的 api_call 用一张 match 表分发。
 *
 * 未实现的方法统一返回 null（bridge 会 console.warn 一次），渲染层大多有
 * `if (!x) ...` 的兜底；确实会崩的几处（列表/配置/标注）在这里给了空结构。
 */
(function () {
  const internals = window.__TAURI_INTERNALS__;
  const T = window.__TAURI__ || {};

  if (!internals || typeof internals.invoke !== 'function') {
    console.error('[bridge] __TAURI_INTERNALS__ 不可用：检查 tauri.conf.json 的 app.withGlobalTauri 是否为 true');
  }

  const warned = new Set();
  function warnOnce(cmd, e) {
    if (warned.has(cmd)) return;
    warned.add(cmd);
    console.warn(`[bridge] ${cmd} 在 Tauri 版里尚未实现/调用失败：`, e && (e.message || e));
  }

  /** 统一入口：失败不抛，返回 null（和未实现同样处理，避免整页挂掉） */
  function call(cmd, ...args) {
    if (!internals || typeof internals.invoke !== 'function') return Promise.resolve(null);
    return internals.invoke('api_call', { cmd, args }).catch((e) => {
      warnOnce(cmd, e);
      return null;
    });
  }

  /** 事件订阅：返回取消订阅函数（和 preload 的形状一致） */
  function on(event, cb) {
    let un = null;
    let closed = false;
    const ready = T.event && T.event.listen
      ? T.event.listen(event, (e) => cb(e.payload))
      : Promise.resolve(() => {});
    ready.then((f) => { un = f; if (closed) un(); }).catch((e) => warnOnce(`listen:${event}`, e));
    return () => { closed = true; if (un) { un(); un = null; } };
  }

  /** 明确的空值兜底（渲染层会直接读字段的那几个） */
  const EMPTY = {
    'annotations:get': () => ({}),
    'map:list': () => [],
    'config:get': () => ({}),
    'state:get': () => ({}),
    'hideout:facilities': () => [],
    'keys:map-index': () => ({}),
    'update:status': () => ({ status: 'idle' }),
    'server:status': () => ({ running: false }),
    'room:status': () => ({ status: 'off', peers: [], annos: {}, quests: {}, caps: [] }),
    'mini:status': () => ({ visible: false }),
    'quest-shot:state': () => ({ active: false, files: [] }),
    // 下面三条现在都有真实实现（goon.rs / econ.rs / update.rs）；这里只是 invoke 真失败时的结构兜底
    'goon:reports': () => ({ at: null, error: '拉取失败', reports: [], hits: [] }),
    'data:refresh': () => ({ ok: false, pricesUpdated: false, busy: false, error: '刷新失败' }),
    'update:check': () => ({ status: 'unavailable', error: '检查更新失败' }),
    'update:download': () => ({ ok: false }),
    'update:apply': () => ({ ok: false }),
    'mini:toggle': () => false,
    'mini:ping': () => false,
    'mini:drag-start': () => null,
    'mini:drag-end': () => null,
    'mini:pan-start': () => null,
    'mini:pan-end': () => null,
    'bigmap:toggle': () => false,
    'bigmap:close': () => false,
  };

  function invokeWithDefault(cmd, ...args) {
    return call(cmd, ...args).then((v) => {
      if (v !== null && v !== undefined) return v;
      const f = EMPTY[cmd];
      if (f) return f();
      return null;
    });
  }

  window.api = {
    // ---- 状态 / 配置 ----
    getState: () => invokeWithDefault('state:get'),
    onState: (cb) => on('state', cb),
    getConfig: () => invokeWithDefault('config:get'),
    setConfig: (patch) => call('config:set', patch),
    pathExists: (p) => call('path:exists', p).then((v) => v === true),
    probeLogsDir: (p) => call('path:probe-logs', p).then((v) => v || { exists: false, hasSessions: false, fixed: null }),
    logToApp: (msg) => { call('app:log', String(msg)); },

    // ---- 地图 / 楼层 ----
    listMaps: () => invokeWithDefault('map:list'),
    selectMap: (sel) => call('map:select', sel),
    setFloor: (floor) => call('floor:set', floor),
    setRightPin: (pin) => call('right-pin:set', pin),
    gotoMap: (sel) => call('map:goto', sel),
    onMapFocus: (cb) => on('map:focus', cb),
    syncViewport: (v) => call('view:sync', v),
    onViewportSync: (cb) => on('viewport:sync', cb),
    getStateForMini: () => call('state:sync-mini'),

    // ---- 标注 ----
    getAnnotations: () => invokeWithDefault('annotations:get'),
    setAnnotations: (data) => call('annotations:set', data),

    // ---- 小地图 / 大地图（Tauri 版暂未实现第二窗口） ----
    toggleMini: () => invokeWithDefault('mini:toggle'),
    ensureMini: () => call('mini:ensure'),
    setMiniOpacity: (o) => call('mini:opacity', o),
    miniResizeBy: (d) => call('mini:resize-by', d),
    miniSetSizeHotkeys: (p) => call('mini:set-size-hotkeys', p),
    miniDragStart: () => invokeWithDefault('mini:drag-start'),
    miniDragEnd: () => invokeWithDefault('mini:drag-end'),
    miniPanStart: () => invokeWithDefault('mini:pan-start'),
    miniPanEnd: () => invokeWithDefault('mini:pan-end'),
    onMiniPanBegin: (cb) => on('mini:pan-begin', cb),
    onMiniPanEnd: (cb) => on('mini:pan-end', cb),
    onMiniPan: (cb) => on('mini:pan', cb),
    miniProbe: (m) => call('mini:probe', m),
    miniCtrlState: () => call('mini:ctrl-state'),
    miniStatus: () => invokeWithDefault('mini:status'),
    miniClickThrough: (v) => call('mini:click-through', v),
    miniCenterRect: (r) => call('mini:center-rect', r),
    miniUnlockRect: (r) => call('mini:unlock-rect', r),
    onLockHot: (cb) => on('mini:lock-hot', cb),
    onMiniWheel: (cb) => on('mini:wheel', cb),
    miniPing: () => invokeWithDefault('mini:ping'),
    resizeMini: (s) => call('mini:resize', s),
    bigmapToggle: () => invokeWithDefault('bigmap:toggle'),
    bigmapClose: () => invokeWithDefault('bigmap:close'),
    bigmapSetHotkey: (i) => call('bigmap:set-hotkey', i),

    // ---- 工具 ----
    pickScreenshot: () => call('util:pick-screenshot'),
    pickFolder: (o) => call('util:pick-folder', o),
    openPath: (p) => call('util:open-path', p),
    openExternal: (u) => call('util:open-external', u),
    openDiagnostics: () => call('diag:open'),

    // ---- 资料库 ----
    openLibrary: (o) => call('library:open', o),
    // 改枪指南（独立窗口，自己直接调 api_call）
    openGunsmith: () => call('gunsmith:open'),
    onLibraryGoto: (cb) => on('library:goto', cb),
    keyInfo: (id, mode) => call('keys:info', id, mode),
    keyMapIndex: () => invokeWithDefault('keys:map-index'),
    hideoutFacilities: () => invokeWithDefault('hideout:facilities'),
    refreshData: () => invokeWithDefault('data:refresh'),
    onPricesUpdated: (cb) => on('prices:updated', cb),

    // ---- 三狗 ----
    goonReports: () => invokeWithDefault('goon:reports'),

    // ---- 任务截图 / 日志 ----
    questShotStart: (m) => call('quest-shot:start', m),
    questShotStop: () => call('quest-shot:stop'),
    questShotState: () => invokeWithDefault('quest-shot:state'),
    questShotRemove: (n) => call('quest-shot:remove', n),
    questShotOcr: () => call('quest-shot:ocr'),
    questLogSync: () => call('quest:log-sync'),
    questLogCutoff: (m) => call('quest:log-cutoff', m),
    questPrestigeDeny: (m) => call('quest:prestige-deny', m),
    clearAllQuests: () => call('quest:clear-all'),
    onQuestShotFile: (cb) => on('quest-shot:file', cb),
    onQuestShotProgress: (cb) => on('quest-shot:progress', cb),
    onOcrResult: (cb) => on('ocr:result', cb),
    ocrLast: () => call('ocr:last'),
    ocrHide: () => call('ocr:hide'),
    ocrResize: (h) => call('ocr:resize', h),

    // ---- 房间联机 ----
    roomTest: (c) => call('room:test', c),
    roomStatus: () => invokeWithDefault('room:status'),
    roomReconnect: () => call('room:reconnect'),
    roomLeave: () => call('room:leave'),
    roomAnno: (m) => call('room:anno', m),
    serverStatus: () => invokeWithDefault('server:status'),
    serverStart: (o) => call('server:start', o),
    serverStop: () => call('server:stop'),

    // ---- 更新 ----
    checkUpdate: (o) => invokeWithDefault('update:check', o),
    downloadUpdate: () => invokeWithDefault('update:download'),
    applyUpdate: () => invokeWithDefault('update:apply'),
    getUpdateState: () => invokeWithDefault('update:status'),
    openUpdatePage: () => call('update:open-page'),
    onUpdateState: (cb) => on('update:state', cb),
  };
})();

// ---------------------------------------------------------------------------
// 工具栏快捷入口：「截图加任务」
//
// 上游 map.html 只把「截图添任务」放在任务面板头部 —— 310px 宽的面板里挤着 5 个按钮、
// 字号 12px，用户 2026-12-20 反馈「入口在哪不知道」。这里在顶栏「导入截图」旁边再挂一个
// 同名入口：点它等价于点任务面板里的 `#quest-shot-add`（那个弹窗是模态的，
// 不需要先把任务面板展开）。
// 只对主窗口生效：靠 `#quest-shot-add` 是否存在判断，雷达/资料库/查价窗都没有这个按钮。
// ---------------------------------------------------------------------------
window.addEventListener('DOMContentLoaded', () => {
  const anchor = document.getElementById('btn-import');
  const real = document.getElementById('quest-shot-add');
  if (!anchor || !anchor.parentNode || !real || document.getElementById('btn-quest-shot')) return;
  const btn = document.createElement('button');
  btn.id = 'btn-quest-shot';
  btn.textContent = '截图加任务';
  btn.title = '用游戏截图批量更新任务进度：角色→任务页只认任务名；商人→任务页按行底色判状态'
    + '（进行中/已完成/不想做/失败），结果同步到任务栏和任务线';
  btn.addEventListener('click', () => real.click());
  anchor.parentNode.insertBefore(btn, anchor);
});

// ---------------------------------------------------------------------------
// 工具栏快捷入口：「改枪」
//
// 改枪指南是独立窗口（gunsmith.html），主窗口只负责开它。同样只在主窗口挂：
// 靠 #btn-import 是否存在判断，雷达/资料库/查价窗都没有这个按钮。
// ---------------------------------------------------------------------------
window.addEventListener('DOMContentLoaded', () => {
  const anchor = document.getElementById('btn-import');
  if (!anchor || !anchor.parentNode || document.getElementById('btn-gunsmith')) return;
  const btn = document.createElement('button');
  btn.id = 'btn-gunsmith';
  btn.textContent = '改枪';
  btn.title = '改枪指南：搜一把枪，看三套自动算出来的常用改法和每个配件装哪个槽';
  btn.addEventListener('click', () => {
    if (window.api && window.api.openGunsmith) window.api.openGunsmith();
  });
  anchor.parentNode.insertBefore(btn, anchor.nextSibling);
});
