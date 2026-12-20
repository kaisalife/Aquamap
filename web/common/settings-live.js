'use strict';

/**
 * 设置面板的「即时生效」映射表 + 取值规则（纯函数，便于单测）。
 *
 * 背景：设置页里没有「保存 / 取消」了 —— 拖一下滑块、勾一个开关**立刻**生效，
 * 于是"某个控件没接上线"就变成"这个设置点了没反应"，而且没有任何提示。
 * 所以这里做一张**唯一的**控件 -> 配置字段映射表，由 tools 里的静态检查保证
 * 设置页的每个 `#set-*` 控件都在这张表里（漏一个就测试失败）。
 *
 * 事件的选择（由控件类型决定，见 liveEventFor）：
 *   - 滑块 / 复选框 / 下拉框：input（拖动过程中就要实时变化）
 *   - 文本框 / 数字框：change（失焦或回车才落盘 —— 目录每敲一个字就重启监听会把
 *     "进图自动切图"搞坏，这是踩过的坑）
 */

/** 取值方式：bool 勾选 | num 数值 | int 整数 | str 去空白文本 | raw 原样文本（口令） */
export const LIVE_KINDS = ['bool', 'num', 'int', 'str', 'raw'];

export const LIVE_FIELDS = [
  // ---- 目录（文本：失焦/回车生效）----
  { sel: '#set-logs', path: 'logsPath', kind: 'str' },
  { sel: '#set-shots', path: 'screenshotsPath', kind: 'str' },
  // ---- 定位与显示 ----
  { sel: '#set-auto-zoom', path: 'autoZoom', kind: 'bool' },
  { sel: '#set-offfloor', path: 'offFloorStyle', kind: 'str' },
  { sel: '#set-auto-floor', path: 'autoFloor', kind: 'bool' },
  { sel: '#set-task-colors', path: 'quests.taskColors', kind: 'bool' },
  { sel: '#set-map-opacity', path: 'mapOpacity', kind: 'num', min: 0.2, max: 1, fallback: 1 },
  { sel: '#set-marker-scale', path: 'markerScale', kind: 'num', min: 0.4, max: 3, fallback: 1 },
  { sel: '#set-marker-min', path: 'markerMinSize', kind: 'int', min: 2, max: 40, fallback: 9 },
  { sel: '#set-marker-max', path: 'markerMaxSize', kind: 'int', min: 8, max: 120, fallback: 22 },
  { sel: '#set-label-scale', path: 'labelScale', kind: 'num', min: 0.1, max: 4, fallback: 1 },
  { sel: '#set-marker-label-scale', path: 'markerLabelScale', kind: 'num', min: 0.4, max: 3, fallback: 1 },
  // ---- 任务标记 ----
  { sel: '#set-quest-opacity', path: 'quests.opacity', kind: 'num', min: 0.05, max: 0.6, fallback: 0.25 },
  // ---- 提示与行为 ----
  { sel: '#set-game-mode', path: 'gameMode', kind: 'str' },
  { sel: '#set-sound', path: 'sound', kind: 'bool' },
  // 自动更新（用户 2026-12-01）：这是本项目唯一会联网的开关，关掉后主进程连检查都不发起。
  // 2026-12-01 二次简化：设置页只留「版本号 / 检查更新 / 打开发布页」，
  // 这两个开关的界面已删；配置项还在，手改 settings.json 仍然生效（所以不登记成控件）。
  { sel: '#set-minimize-to-tray', path: 'minimizeToTray', kind: 'bool' },
  { sel: '#set-alert-lead', path: 'alertLeadSec', kind: 'int', min: 1, max: 10, fallback: 3 },
  { sel: '#set-auto-show-map', path: 'autoShowMap', kind: 'bool' },
  { sel: '#set-auto-delete', path: 'autoDeleteScreenshots', kind: 'bool' },
  { sel: '#set-goon-alert', path: 'goonAlert', kind: 'bool' },
  // ---- 圆形小地图雷达（大小/透明度/半径都是实时变化的主力）----
  // 总开关（用户 2026-11-21）：关掉后下面这些设置全部变灰，行为拦截在主进程
  { sel: '#set-mini-radar', path: 'miniRadar', kind: 'bool' },
  // 功能开关（用户 2026-11-26）：识物（含资料库刷新）、低性能模式
  { sel: '#set-ocr-enabled', path: 'ocrEnabled', kind: 'bool' },
  { sel: '#set-mini', path: 'miniVisible', kind: 'bool' },
  // 小地图固定显示器（用户 2026-11-26）：空 = 跟随窗口位置
  { sel: '#set-mini-display', path: 'miniDisplayId', kind: 'str' },
  { sel: '#set-mini-opacity', path: 'miniOpacity', kind: 'num', min: 0.2, max: 1, fallback: 0.9 },
  { sel: '#set-mini-auto-center', path: 'miniAutoCenter', kind: 'bool' },
  { sel: '#set-mini-size-keys', path: 'miniSizeHotkeys', kind: 'bool' },
  // 大地图「仅在操作人物时打开」（用户 2026-11-25，默认关）
  // 2026-12-01 移除「仅在操作人物时打开大地图」：判定不可靠，用户要求去掉。
  // 大地图常驻（用户 2026-12-01，默认关）：勾上后窗口不销毁，只 show/hide。
  // 实测按下到"地图可用" 371ms → 12ms，代价约 +200MB 渲染进程内存。
  { sel: '#set-bigmap-resident', path: 'bigmapResident', kind: 'bool' },
  { sel: '#set-mini-size', path: 'miniSize', kind: 'int', min: 180, max: 560, fallback: 300 },
  { sel: '#set-mini-shape', path: 'miniShape', kind: 'str' },
  // ---- 自动截图 ----
  { sel: '#set-autoshot', path: 'autoShot.enabled', kind: 'bool' },
  { sel: '#set-autoshot-interval', path: 'autoShot.intervalSec', kind: 'int', min: 1, max: 600, fallback: 30 },
  { sel: '#set-autoshot-key', path: 'autoShot.key', kind: 'str' },
  // 开关快捷键（默认 F4；主进程会归一化并回报注册结果，和 OCR 查价那行同一套）
  { sel: '#set-autoshot-hotkey', path: 'autoShotHotkey', kind: 'str' },
  // ---- 小地图雷达开关快捷键（默认 F6）----
  { sel: '#set-mini-hotkey', path: 'miniHotkey', kind: 'str' },
  // ---- 自动健身宏（默认关，默认 F9 双击）----
  { sel: '#set-fitness-enabled', path: 'fitnessMacroEnabled', kind: 'bool' },
  { sel: '#set-fitness-hotkey', path: 'fitnessMacroHotkey', kind: 'str' },
  // ---- OCR 查价快捷键（默认 F3；主进程会归一化并回报注册结果）----
  { sel: '#set-ocr-hotkey', path: 'ocrHotkey', kind: 'str' },
  // ---- 房间（联机）----
  { sel: '#set-room-enabled', path: 'room.enabled', kind: 'bool' },
  { sel: '#set-room-url', path: 'room.url', kind: 'str' },
  { sel: '#set-room-port', path: 'room.port', kind: 'int', min: 1, max: 65535, fallback: 8787 },
  { sel: '#set-room-id', path: 'room.roomId', kind: 'str' },
  { sel: '#set-room-pass', path: 'room.pass', kind: 'raw' },
  { sel: '#set-room-nick', path: 'room.nick', kind: 'str' },
  { sel: '#set-room-pos', path: 'room.sharePos', kind: 'bool' },
  { sel: '#set-room-anno', path: 'room.shareAnno', kind: 'bool' },
  { sel: '#set-room-quests', path: 'room.shareQuests', kind: 'bool' },
  // ---- 在本机开房（服务端内嵌跑在应用里，见 src/local-server.js）----
  { sel: '#set-server-auto', path: 'serverAutoStart', kind: 'bool' },
  { sel: '#set-server-port', path: 'serverPort', kind: 'int', min: 1, max: 65535, fallback: 8787 },
];

/** 设置页里"只做事、不写配置"的控件（选了目录、打开文件夹、按下按键捕获…） */
export const LIVE_ACTIONS = [
  '#set-logs-pick', '#set-logs-open', '#set-shots-pick', '#set-shots-open',
  '#set-autoshot-capture', '#set-autoshot-hotkey-capture', '#set-ocr-capture',
  '#set-mini-hotkey-capture',
  '#set-fitness-hotkey-capture', '#set-fitness-delays',
  '#fitness-delays-reset', '#fitness-delays-cancel',
  '#settings-about', '#settings-close',
  '#room-test', '#room-connect', '#room-disconnect',
  '#server-start', '#server-stop',
  '#set-mini-size-up', '#set-mini-size-up-capture', '#set-mini-size-down', '#set-mini-size-down-capture',
  // 都在 map.js 里自己接线，这里只是登记一下免得被"每个控件都要有归宿"的测试拦下
  '#set-mini', '#set-bigmap-hotkey', '#set-bigmap-hotkey-capture',
  // 更新卡片的三个按钮（用户 2026-12-01）：检查/下载安装/开发布页，都只做事不写配置。
  // 注意不放进 LIVE_FIELDS：它们不是配置项，值应该由主进程的 update 状态推回来，
  // 而不是从界面上"读"一个值再存进 settings。
  '#upd-check', '#upd-download', '#upd-page',
  // 「目录」卡片里的日志识别控件（用户 2026-12-01）：开关 / 重新读取 / 我转生了。
  // 开关本身写的是 quest.ui.logSync（任务栏那份的同一份状态），不是 settings 里的字段，
  // 所以只能登记成 action，不能进 LIVE_FIELDS。
  '#set-log-sync', '#set-log-refresh', '#set-log-prestige',
  // 「我没转生」（用户 2026-12-02）：只做事（撤销切点 + 记下判断），不写 settings 字段
  '#set-log-not-prestige',
];

/** 一个控件该在哪个事件上即时生效 */
export function liveEventFor(el) {
  const type = String((el && el.type) || '').toLowerCase();
  if (type === 'range' || type === 'checkbox') return 'input';
  if (el && String(el.tagName || '').toUpperCase() === 'SELECT') return 'input';
  return 'change';
}

/** 按 kind 把控件里的值读成配置值（数值一律夹到 min~max，空值回 fallback） */
export function readLiveValue(field, el) {
  const kind = field.kind || 'str';
  const raw = el ? el.value : '';
  if (kind === 'bool') return !!(el && el.checked);
  if (kind === 'str') return String(raw == null ? '' : raw).trim();
  if (kind === 'raw') return String(raw == null ? '' : raw);
  // 数字框被清空时 Number('') === 0，那是"合法数字"，会悄悄把设置改成 0/下限；
  // 所以空字符串要当成"没填" -> 回退到 fallback
  const text = String(raw == null ? '' : raw).trim();
  let n = text === '' ? NaN : Number(text);
  if (!Number.isFinite(n)) n = field.fallback != null ? field.fallback : 0;
  if (kind === 'int') n = Math.round(n);
  if (field.min != null) n = Math.max(field.min, n);
  if (field.max != null) n = Math.min(field.max, n);
  return n;
}

/** 把 'a.b.c' 写进对象（返回新对象；中间层也复制一份，不做原地修改） */
export function setPath(target, path, value) {
  const parts = String(path).split('.');
  const out = { ...(target || {}) };
  let cur = out;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    const next = cur[k];
    cur[k] = next && typeof next === 'object' ? { ...next } : {};
    cur = cur[k];
  }
  cur[parts[parts.length - 1]] = value;
  return out;
}

/** 一个控件 -> 一份配置补丁（给主进程 config:set 用） */
export function patchFor(field, el) {
  return setPath({}, field.path, readLiveValue(field, el));
}

/** 按控件选择器找映射（找不到返回 null） */
export function fieldOf(sel) {
  return LIVE_FIELDS.find((f) => f.sel === sel) || null;
}
