'use strict';

import { MapView, MARKER_GROUPS, makeProjection, isNewLocation, rightPinSignature, isBossAreaGroup } from './common/map-view.js';
import { filterTasks, groupTasks, taskLocation, taskSummary, typeLabel, otherMapsWithLocation, questBringList, formatBringKeys, mapBringList, questsFingerprint, peerQuestIndex, checkedCountByMap as questCountsByMap, taskKillZones } from './common/quest-filter.js';
import { peersSignature, peerInitial, peerColor, roomHint as roomHintFor, pruneRoomToOnline } from './common/room.js';
import { LIVE_FIELDS, liveEventFor, readLiveValue, patchFor, setPath, fieldOf } from './common/settings-live.js';
import { floorLabel, floorNoOf } from './common/floor-names.js';
import { createScaleStore } from './common/map-scale-store.js';
import { traderOrderIndex } from './common/trader-order.js';
import { buildQuestLines, lineProgress, inferDoneFromActive, lineMatchesQuery, stepsAfter, nextStepOf, activeShiftOnDone } from './common/quest-lines.js';
import { buildQuestGraph, graphIdsFor, layoutQuestGraph, edgePath, inferDoneFromGraph, successorClosure, prereqClosure, isolatedIds, NODE_W, NODE_H, TITLE_W } from './common/quest-graph.js';
import { burstFireworks, centerOf } from './common/fireworks.js';
import { QUEST_MODES, normMode, loadProgressByMode, serializeByMode } from './common/quest-progress.js';
import { storyCascadeTargets, storyPointGroups } from './common/story-progress.js';
import { notice, hideNotice, NOTICE_TTL } from './common/notice.js';
// Wiki 刷点截图点击放大（用户 2026-12-02："资料库的图片应该能放大才对"，信息窗同款）
import { installShotZoom } from './common/shot-zoom.js';
// 「获取方式」的刷点列表（Boss 归并 + 按地图分组，与资料库同一套口径）
import { keySpawnsHtml } from './common/key-spawns.js';

const $ = (sel) => document.querySelector(sel);
// 大地图（用户 2026-11-23）：同一个页面，只是把外围界面藏起来。
// 用 body 上的 class 做，CSS 里 hide 掉顶栏/侧栏/工具栏，地图本体照常平移缩放。
const BIGMAP = new URLSearchParams(location.search).has('bigmap');
if (BIGMAP) document.body.classList.add('bigmap');

const api = window.api;

// 缩略图放大（Wiki 刷点截图）：**必须在这里装**，不能等到 init 里 ——
// 它要在 window 捕获阶段抢在「大地图 Esc 关窗」那个监听之前注册（见 shot-zoom.js 的注释），
// 否则一次 Esc 会同时关掉大图和放大的图。事件委托，卡片重画不用重绑。
installShotZoom({ selector: '.key-shots img' });

// 设置页「更改延迟」的兜底值；正常以主进程 settings.fitnessMacroDelays 为准
const FITNESS_DELAYS_DEFAULT = [
  2450, 1550, 1650, 1750, 1780,
  1710, 1750, 1670, 1685, 1605,
  1530, 1480, 1493, 1442, 1438,
];

/**
 * 模式短标签（PVP / PVE / PVPS）。
 * 渲染层不能 require `src/game-mode.js`，所以这里留一份最小副本 —— 只做"键 -> 标签"，
 * 真正的规则（哪些表只有两套、PVPS 归到 regular）在主进程那边（src/game-mode.js）。
 */
function modeLabel(mode) {
  if (mode === 'pve') return 'PVE';
  if (mode === 'pvps') return 'PVPS';
  return 'PVP';
}

// 最近一次「新定位」事件的 positionAt：主进程每处理一张新截图都会刷新（坐标没变也会换）。
// 「定位后自动居中」开着时，拖动地图只是临时看一眼，新的一次定位要把跟随接回来。
let lastPosAt = null;

// 资料库「在地图上查看」的目标点：切图是异步的，先记下来，等那张图装好再聚焦。
let pendingFocus = null;
// 钥匙卡片「切到下一处用途」跨图时的落点：等新图装好，把卡片重开在那把锁上
// （见 jumpToUsage / applyPendingKeyCard）。
let pendingKeyCard = null;
// 正在加载的地图（同一张图只加载一次，见 applyMainState 第 1 步）
let mapLoadInFlight = null;

const state = {
  maps: [],
  detail: null,
  applyState: null,
  cfg: null,
  miniEnabled: null,   // 小地图雷达的**真实**开关（主进程 miniStatus.enabled）；cfg 那份可能是旧的
  room: null,          // 房间联机状态（主进程广播过来的快照）
  autoShotStatus: null, // 定时自动截图的运行状态（主进程广播）
  ocrHotkey: null,      // OCR 查价快捷键的注册状态 {accel, ok, error, active}（主进程广播）
  autoShotHotkey: null, // 自动截图开关快捷键的注册状态（同上）
  miniHotkey: null,     // 小地图开关快捷键的注册状态（同上）
  fitnessMacroHotkey: null, // 自动健身宏双击快捷键的注册状态（同上）
  roomStatusPrev: null, // 上一次的房间状态（用来抓"刚变成 online"这个时刻）
  roomHintManual: null, // 手动写进提示行的那句（探测结果/表单校验），会被状态刷新让位
  roomHintTimer: null,  // 上面那句的到期定时器（到点自动回到"当前状态"该说的话）
  peersSig: null,      // 房间成员的图例指纹（变了才重建图例）
  roomQuestsSig: null, // 队友勾选任务的指纹（变了才重算任务图层）
  lastMapId: null,
  lastPosFile: null,
  lastAlertAt: null,   // 上一次战局提示音的时间戳（避免同一条状态重复响）
  questLogProgress: null, // 主进程从日志合并出的任务状态快照（按模式分开）
  update: null,        // 自动更新的运行态快照（主进程推送 / getUpdateState，见 renderUpdateState）
};

// 每张地图各自记住缩放倍率：切回哪张图就用那张图上次的倍率（见 common/map-scale-store.js）。
// 只给主窗口 —— 雷达的缩放由半径决定，切图后由 minimap.js#centerOnMap 重设。
const view = new MapView($('#map-root'), { scaleStore: createScaleStore(window.localStorage) });
// 主窗口是右键标点的发起方：通过主进程广播，让雷达窗口画同一个点和同一条人-点连线。
// applyingRemotePin 防止 state 回灌时再触发回调、形成广播回环。
let applyingRemotePin = false;
view.onRightPinChange = (pin) => {
  if (applyingRemotePin) return;
  try { api.setRightPin(pin); } catch {}
};
window.__view = view; // 可视化自检用

// 卡顿探针（渲染层）：一次长任务会把这一侧的事件循环占住，鼠标键盘同样会"失灵一下"。
// 只写 app.log、不碰 UI；和主进程的 [lag] 探针对齐 —— 真卡了看时间点就知道是谁卡了。
// 阈值 150ms：正常操作（勾选 ~20ms、展开任务行 ~7ms、缩放 ~6ms/帧）都不会触发；
// 以前是 300ms，结果 55~95ms 的整表重画（点一下卡一下、又不算"长任务"）全被漏掉了。
try {
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      if (e.duration >= 150) api.logToApp(`[lag] 渲染层长任务 ${Math.round(e.duration)}ms`);
    }
  }).observe({ entryTypes: ['longtask'] });
} catch {}

/**
 * 点击耗时探针（渲染层）。
 *
 * 用户原话（2026-11-11）："自从新装了任务线自动展开任务之后，手动展开任务就会卡顿"、
 * "还是会卡住"。探针量出来：手动展开任务行 0.2ms、开合任务栏 0.1ms、展开线头 0.2ms —— 
 * 全都不卡；真正贵的是"任何一次任务列表整表重画"（勾选 95ms、切筛选 56ms、
 * 点任务线节点自动定位 97ms）。但用户说的到底是哪一个点击，只有他知道。
 * 所以这里给**每一次点击**计时，超过 60ms 就写一行 `[jank]`，带上"点的是什么"：
 *
 *   [jank] 点击 button#qc-loc 87ms
 *
 * 用 capture 阶段挂：它在目标元素自己的监听器**之前**跑，所以 t0 是点击处理的起点。
 * 计时放在微任务里 —— 事件派发是同步的，微任务一定在所有 click 监听器都跑完之后才执行，
 * 量到的就是"这一次点击里 JS 一共占了多久"（不含重排重绘，那部分归 longtask 管）。
 * 60ms 这个门槛：低于它的点击人手基本感觉不到（一帧 16.7ms 的 3 倍多）。
 */
try {
  let clickT0 = 0;
  let clickWhat = '';
  const describe = (el) => {
    if (!el || !el.tagName) return '?';
    const id = el.id ? '#' + el.id : '';
    const cls = el.classList && el.classList.length ? '.' + [...el.classList].slice(0, 2).join('.') : '';
    const txt = (el.textContent || '').trim().slice(0, 12);
    return `${el.tagName.toLowerCase()}${id}${cls}${txt ? `「${txt}」` : ''}`;
  };
  document.addEventListener('click', (e) => {
    clickT0 = performance.now();
    clickWhat = describe(e.target);
    Promise.resolve().then(() => {
      if (!clickT0) return;
      const ms = performance.now() - clickT0;
      clickT0 = 0;
      if (ms >= 60) api.logToApp(`[jank] 点击 ${clickWhat} ${Math.round(ms)}ms`);
    });
  }, true);
} catch {}

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------
async function init() {
  state.maps = await api.listMaps();
  // 转移点文字要用"地图 id -> 中文名"（数据里 description 只写"前往"时靠它补目的地）
  const mapNames = new Map();
  for (const m of state.maps) if (m.id && m.name && !mapNames.has(m.id)) mapNames.set(m.id, m.name);
  view.setMapNames(mapNames);
  state.cfg = await api.getConfig();
  state.applyState = await api.getState();
  // 地图下拉（用 id 作 value）：SVG 底图与已下瓦片底图的图都能选
  const sel = $('#map-select');
  renderMapSelect();
  sel.addEventListener('change', () => { if (sel.value) api.selectMap({ id: sel.value }); });

  // 按钮
  // 说明：所有顶栏按钮点完都主动 blur()，避免焦点留在按钮上时按空格/回车（Tab 导航后很容易发生）
  // 把开关又切一次——这正是"按一下 Tab 再点小地图，小地图就没了"的来源之一。
  const onToggle = (sel, fn) => {
    $(sel).addEventListener('click', (e) => {
      fn(e);
      e.currentTarget.blur();
    });
  };
  // 楼层下拉：默认停在"自动"（跟着玩家高度走），手动选层会同时上报主进程
  $('#floor-select').addEventListener('change', (e) => pickFloor(e.currentTarget.value));
  // 「固定地图方向」现在是**永久**的（用户 2026-11-12："永久固定地图方向，永远正北"）。
  // 顶栏那颗按钮留着当状态提示、且 disabled：不再接受点击，也不再写 rotateWithHeading。
  // 老配置里可能存着 rotateWithHeading: true（以前关过按钮），一律忽略 —— 见下面初始化和
  // applySettingsPatch 里的两处强制。雷达（minimap.js）是另一个 MapView 实例，
  // 它仍然可以车头朝上，别把 MapView 类里的旋转能力删掉。
  onToggle('#btn-mini', async () => {
    const visible = await api.toggleMini();
    $('#btn-mini').classList.toggle('active', visible);
  });
  onToggle('#btn-legend', (e) => {
    $('#legend-panel').classList.toggle('collapsed');
    e.currentTarget.classList.toggle('active', !$('#legend-panel').classList.contains('collapsed'));
  });
  $('#legend-close').addEventListener('click', () => {
    $('#legend-panel').classList.add('collapsed');
    $('#btn-legend').classList.remove('active');
  });
  // 窄视口（高 DPI 缩放时 CSS 视口可能只有 ~950px）默认折叠图例，保证地图可视面积
  if (window.innerWidth < 1180) {
    $('#legend-panel').classList.add('collapsed');
    $('#btn-legend').classList.remove('active');
  }
  $('#legend-all').addEventListener('click', () => setAllToggles(true));
  $('#legend-none').addEventListener('click', () => setAllToggles(false));
  $('#btn-import').addEventListener('click', async () => {
    const res = await api.pickScreenshot();
    if (res && res.error) alert(res.error);
  });
  // 目录选择 / 打开：设置页里那两个按钮（"选择文件夹…" 只填进输入框，"保存"才落盘）
  $('#set-logs-pick').addEventListener('click', () => pickDirInto('#set-logs', '选择游戏日志目录（build\\Logs）'));
  $('#set-logs-open').addEventListener('click', () => openDir($('#set-logs').value.trim()));
  $('#set-shots-pick').addEventListener('click', () => pickDirInto('#set-shots', '选择截图目录'));
  $('#set-shots-open').addEventListener('click', () => openDir($('#set-shots').value.trim()));
  // 设置页最上面那排「自动 / PVP / PVE / PVPS」按钮：点一下改 #set-game-mode 并派发 input，
  // 剩下全交给 settings-live（写配置 + 主进程 refreshGameMode + 广播回来重画"当前生效"）。
  // 注意派发的是 input 而不是 change —— SELECT 在 liveEventFor() 里认的就是 input。
  $('#set-mode-bar').addEventListener('click', (e) => {
    const btn = e.target.closest('.mode-btn');
    if (!btn) return;
    const sel = $('#set-game-mode');
    if (!sel) return;
    const want = btn.dataset.mode;
    if (sel.value !== want) {
      sel.value = want;
      sel.dispatchEvent(new Event('input', { bubbles: true }));
    }
    // 先自己对齐一次：主进程广播回来之前也要有反馈（广播会再调一遍，幂等）
    syncModeButtons();
  });
  $('#btn-settings').addEventListener('click', openSettings);
$('#btn-library').addEventListener('click', () => api.openLibrary({}));
  // 自动截图的键名捕获：点按钮 -> 在输入框里按下你要用的键（拿 e.code，和主进程那套键名一致）。
  // 支持**组合键**（Ctrl+Shift+P 这类，游戏里 PrintScreen 常被系统抢走，只能改绑组合键）：
  // 记 Ctrl/Alt/Shift/Win + 主键，存成 `Control+Shift+KeyP`（和主进程 normalizeKeyCombo 同一套写法）。
  // 鼠标侧键（后退/前进）走 mousedown 的 e.button 3/4，对应 Mouse4/Mouse5（侧键不做组合）。
  $('#set-autoshot-capture').addEventListener('click', (e) => {
    e.preventDefault();
    const input = $('#set-autoshot-key');
    const btn = $('#set-autoshot-capture');
    // 只按了修饰键：继续等主键（顺手把"还差一个键"写在按钮上）
    const isModOnly = (ev) => /^(Control|Shift|Alt|Meta|OS|AltGraph)/.test(ev.code || '');
    const onKey = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.key === 'Escape') { finish(); return; }
      const code = ev.code || '';
      if (!code || code === 'Unidentified') return; // 修饰键之类：继续等
      if (isModOnly(ev)) { btn.textContent = '再按一个普通键…（Esc 取消）'; return; }
      input.value = shotComboFromEvent(ev, code);
      finish();
      applyControlNow('#set-autoshot-key'); // 捕获到的键立刻生效（设置页没有保存按钮）
    };
    // 鼠标侧键：e.button 3 = 后退、4 = 前进。左/中/右是普通点击，不参与
    const onMouse = (ev) => {
      const name = ev.button === 3 ? 'Mouse4' : ev.button === 4 ? 'Mouse5' : '';
      if (!name) return;
      ev.preventDefault();
      ev.stopPropagation();
      input.value = name;
      finish();
      applyControlNow('#set-autoshot-key');
    };
    const finish = () => {
      input.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousedown', onMouse, true);
      btn.textContent = '按下按键/侧键捕获';
      input.blur();
    };
    input.focus();
    input.select();
    btn.textContent = '按下按键/组合键…（Esc 取消）';
    input.addEventListener('keydown', onKey, true);
    // 挂在 document 捕获阶段：侧键按在窗口任何地方都能抓到（不用精确点进输入框）
    document.addEventListener('mousedown', onMouse, true);
  });
  // OCR 查价快捷键的捕获：点按钮 -> 按下想用的组合键（记 Ctrl/Alt/Shift/Super + 主键）。
  // 和上面自动截图的"单个键"不同，这里要的是一个**组合键**，所以修饰键要等一等、不能当主键吃掉。
  wireAccelCapture('#set-ocr-capture', '#set-ocr-hotkey');
  // 自动截图开关的快捷键（默认 F4）：交互同上，捕获到立刻重新注册
  wireAccelCapture('#set-autoshot-hotkey-capture', '#set-autoshot-hotkey');
  // 小地图开关快捷键（默认 F6）
  wireAccelCapture('#set-mini-hotkey-capture', '#set-mini-hotkey');
  // 大地图快捷键（用户 2026-11-23）：同一套捕获，但下发走 bigmap:set-hotkey（要顺带重注册）
  wireAccelCapture('#set-bigmap-hotkey-capture', '#set-bigmap-hotkey', (accel) => api.bigmapSetHotkey(accel));
  // 雷达大小：两个键一起下发，主进程统一重注册
  const pushSizeKeys = () => {
    api.miniSetSizeHotkeys({
      up: $('#set-mini-size-up')?.value || '=',
      down: $('#set-mini-size-down')?.value || '-',
    }).catch(() => {});
  };
  wireAccelCapture('#set-mini-size-up-capture', '#set-mini-size-up', pushSizeKeys);
  wireAccelCapture('#set-mini-size-down-capture', '#set-mini-size-down', pushSizeKeys);
  // 自动健身宏双击快捷键（默认 F9）：同一套捕获
  wireAccelCapture('#set-fitness-hotkey-capture', '#set-fitness-hotkey');
  initFitnessDelays();
  // 点地图上的队友标记：同图就跳到他那儿，别的图先切过去（他在地图上的位置由截图决定，可能有点旧）
  view.onPeerClick = (peer) => {
    const m = (peer.pos && peer.pos.map) || peer.map;
    if (m && state.detail && m !== state.detail.id) {
      api.selectMap({ id: m });
      return;
    }
    if (peer.pos) focusWorld(peer.pos.x, peer.pos.z);
  };
  // 软件缩放倍率（用户 2026-11-26）：顶栏控件，不走设置页的 LIVE_FIELDS
  const uiScaleSel = $('#set-ui-scale');
  if (uiScaleSel) {
    uiScaleSel.addEventListener('change', () => {
      const v = Math.max(0.8, Math.min(1.5, Number(uiScaleSel.value) || 1));
      state.cfg = mergeSettings(state.cfg, { uiScale: v });
      api.setConfig({ uiScale: v }).catch(() => {});   // 主进程 setZoomFactor，立即生效
    });
  }
  $('#btn-about').addEventListener('click', openAbout);
  // 沙箱兜底提示条的「知道了」：只隐藏，不改计数（计数只在首次显示时加，见 maybeShowSandboxBanner）
  const odClose = document.getElementById('ocr-disabled-close');
  if (odClose) odClose.addEventListener('click', () => document.getElementById('ocr-disabled-banner').classList.add('hidden'));
  const sbClose = document.getElementById('sandbox-banner-close');
  if (sbClose) sbClose.addEventListener('click', () => document.getElementById('sandbox-banner').classList.add('hidden'));
  // 沙箱问题未解决横幅（用户 2026-12-01）：可关闭；「打开诊断」直接调起诊断目录，
  // 让用户把最新那个文件夹发过来 —— 比让他在 ProgramData 里翻 PID 文件现实得多。
  const stClose = document.getElementById('sandbox-trouble-close');
  if (stClose) stClose.addEventListener('click', () => document.getElementById('sandbox-trouble-banner').classList.add('hidden'));
  const stDiag = document.getElementById('sb-trouble-diag');
  if (stDiag) {
    stDiag.addEventListener('click', async () => {
      try {
        if (api && typeof api.openDiagnostics === 'function') await api.openDiagnostics();
      } catch {}
    });
  }
  // 设置弹窗里的"关于"：先关设置再开关于（两个 modal dialog 不能叠着）
  $('#settings-about').addEventListener('click', () => {
    $('#settings-dialog').close();
    openAbout();
  });
  // ---- 更新（用户 2026-12-01）----
  // 「检查更新」是**显式的联网动作**：即使用户关掉了自动检查，点它就是要求联网，
  // 所以主进程那边 manual=true 不看开关（见 checkForUpdates）。
  $('#upd-check')?.addEventListener('click', async () => {
    try {
      const u = await api.checkUpdate({ force: true });
      renderUpdateState(u);
    } catch (e) {
      const st = $('#upd-status');
      if (st) { st.textContent = `检查失败：${(e && e.message) || e}`; st.className = 'hint warn'; }
    }
  });
  $('#upd-download')?.addEventListener('click', onUpdateDownloadClick);
  $('#upd-page')?.addEventListener('click', () => { api.openUpdatePage().catch(() => {}); });
  // 主进程推更新状态（检查完 / 下载进度 / 安装中）：只在设置页开着时更新 DOM，
  // 没开就只记进 state —— 下次打开设置页 getUpdateState() 会补上。
  if (typeof api.onUpdateState === 'function') {
    api.onUpdateState((u) => {
      state.update = u;
      const dlg = $('#settings-dialog');
      if (dlg && dlg.open) renderUpdateState(u);
    });
  }
  // 关于页里的外部链接（原项目地址 / tarkov.dev / 中文 Wiki）：一律交给系统浏览器，渲染层不做任何跳转
  for (const a of document.querySelectorAll('#about-dialog a[href^="http"]')) {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      api.openExternal(e.currentTarget.href);
    });
  }

  // 尺子测距
  onToggle('#btn-measure', (e) => {
    const on = e.currentTarget.classList.toggle('active');
    if (on && anno.setCoordMode) anno.setCoordMode(false); // 坐标工具会吃掉地图点击，尺子开着必须先退掉
    view.setMeasureMode(on);
    $('#measure-tip').classList.toggle('hidden', !on);
  });
  // 标记点击 -> 信息卡片
  // 尺子开着时不允许点图标弹卡片：CSS 已经让图标穿透点击，这里再兜一道
  // （程序触发 click、老 DOM 残留、外部脚本调用都不会打断测距）。
  view.onMarkerClick = (m) => { if (!view.measureMode) showInfoCard(m); };
  // 点地图上的任务区域中心点/刷新点 -> 任务详情卡
  view.onQuestClick = (item, zone) => { if (!view.measureMode) showQuestCard(item, zone); };
  bindShotViewer();
  initQuests();
  initStories();
  initAnnos();

  // 应用初始配置到视图
  view.setMarkerToggles(state.cfg.markerToggles);
  view.setLabelToggles(state.cfg.labelToggles); // 图例大类里"关掉文字"的（只留图标）
  view.setOffFloorStyle(offFloorOf(state.cfg));
  // 定位自动居中：**永久开着**（用户 2026-11-15 把顶栏那颗按钮和设置里的开关都删了）。
  // 拖动地图仍然只是"临时往旁边看一眼"，下一次定位会把跟随接回来（见 applyMainState）。
  view.setViewMode({ follow: true });
  // 地图方向永久正北：**不看配置**（老存档里可能有 rotateWithHeading: true）。
  // 按钮恒亮且 disabled，任何路径都别把 rotate 传成 true。
  $('#btn-rotate')?.classList.add('active');   // 这个按钮在部分布局里已经没有了，别让 init 崩
  view.setViewMode({ rotate: false });
  view.setMarkerScale(state.cfg.markerScale || 1);
  view.setMarkerGroupScales(state.cfg.markerGroupScales || null);   // 图例里单独调的倍率
  view.setWantedItems(wantedList());                 // 图例「目标物品」上次加的那几件
  hydrateLegendCollapsed(state.cfg.legendCollapsed);                // 图例展开/收起状态（用户 2026-12-09）
  view.setMarkerSizeLimits(state.cfg.markerMinSize, state.cfg.markerMaxSize);
  view.setLabelScale(state.cfg.labelScale || 1);
  view.setMarkerLabelScale(state.cfg.markerLabelScale || 1);
  renderShotKeyHints(); // 说明里的截图键（弹窗/顶部提示/房间说明）跟着配置走
  applyAutoZoom(state.cfg.autoZoom !== false);

  // 视口变化 -> 同步小地图
  view.onViewChange = (viewport) => api.syncViewport(viewport);
  view.onPlayerSettled = onPlayerSettled;
  // 拖右下角改窗口大小：底图 viewBox 与覆盖层里的屏幕坐标都要按新尺寸重算，
  // 否则地图背景会被拉伸、而标记/侧栏位置不动 —— 看着就是"图例和地图背景错位"。
  // （MapView 内部还挂了一个 ResizeObserver 兜住非 window 的尺寸变化，两条路都走同一个 rAF 合并）
  window.addEventListener('resize', () => view.handleResize());

  // 主进程状态推送
  api.onState((s) => applyMainState(s));
  // 资料库「在地图上查看」：{mapId, x, z}。切图是异步的（要加载图块/详情），
  // 所以这里只记下目标，等 applyMainState 把那张图装好之后再聚焦。
  api.onMapFocus((f) => {
    if (!f || !f.mapId) return;
    pendingFocus = { mapId: f.mapId, x: Number(f.x), z: Number(f.z) };
    // 主进程在发这条之前已经广播过新地图了，这里**不要**再 selectMap：
    // 多一次广播就多一次 applyMainState，重复 setMap 会把刚聚焦好的视野重置掉。
    // 只有当前图已经是目标图时才立刻聚焦，否则等状态推送把图装好（applyMainState 1b）。
    if (state.detail && state.detail.id === f.mapId) applyPendingFocus();
  });
  // 跳蚤价格后台刷新（每 10 分钟）：任务卡上"要交的物资值多少钱"是按价格索引算的，
  // 作废后下次展开任务重新读 price-index.json 就是新价（不重画整个界面，免得打断看地图）。
  api.onPricesUpdated(() => {
    quest.priceIndex = null;
    quest.priceIndexLoading = null;
  });
  await applyMainState(state.applyState);
}

/**
 * 本地改了标记开关，顺手记进 state.cfg。
 *
 * 为的是让 syncLegendFromConfig() 的"值有没有变"比对能收敛：
 * 只调 view.setMarkerToggles() 而不记账的话，主进程每次广播回来都判成"变了"，
 * 图例就会被无谓地重建一遍（面板滚动位置会跳）。
 */
function rememberMarkerToggles(toggles) {
  state.cfg = {
    ...(state.cfg || {}),
    markerToggles: { ...((state.cfg && state.cfg.markerToggles) || {}), ...(toggles || {}) },
  };
}

function setAllToggles(on) {
  const toggles = {};
  for (const key of Object.keys(MARKER_GROUPS)) toggles[key] = on;
  // 也要覆盖"别的图上出现过、当前图例里没有"的组（例如 reserve 的银行保险箱、
  // 其它赛季文件类型）：否则全关之后切到那张图，这些组仍然是开着的。
  for (const key of Object.keys(view.markerToggles || {})) toggles[key] = on;
  for (const gid of view.allGroupIds()) toggles[gid] = on;
  api.setConfig({ markerToggles: toggles });
  view.setMarkerToggles(toggles);
  rememberMarkerToggles(toggles);
  renderLegend();
}

// ---------------------------------------------------------------------------
// 图例面板：按大类分组，每组一个"批量显示/隐藏"的组开关（三态：全开/部分/全关）
// 组头左侧的小三角可折叠该组（面板很长时很方便），折叠状态在重绘后保持
// ---------------------------------------------------------------------------
const collapsedLegendGroups = new Set();

/**
 * 图例里「→」轮流定位的游标：图例项 id -> 下一次该去第几个标记。
 *
 * 放在模块级而不是每次 renderLegend 重建：图例会因为勾选/切图重画，
 * 重画后从第 0 个重新开始会让人"刚看到第 3 个，一勾别的又跳回最近那个"。
 */
const legendCursor = new Map();

/** 图例单类倍率的档位（用户 2026-11-15 追加 0.5x；上限 4x） */
const SCALE_STEPS = [0.5, 1, 2, 3, 4];

/**
 * 打开某个标记的信息卡（图例「→」定位过去之后要顺手弹出来）。
 *
 * 普通标记走 showInfoCard；任务区域 / 刷新点走 showQuestCard（那张卡要 item + zone）。
 * 分成两条是因为任务点不是普通 marker（它单独画在 questLayer 里）。
 */
function openMarkerCard(m) {
  if (!m) return;
  if (m.questItem && m.questZone) showQuestCard(m.questItem, m.questZone);
  else showInfoCard(m);
}

// ---------------------------------------------------------------------------
// 图例「目标物品」（用户 2026-12-09）
//
// 在雷达/地图图例里搜一件自己正在找的物品，选中后地图上**所有可能刷出它**的散落点
// （含玩偶刷点）会叠一层虚线光圈 + 物品图标。搜索语料是主进程算好的
// maps-dump.json#looseSearchIndex（见 main.js mergedDump），所以本图没有、别图有
// 的物品也能搜到 —— 选中后本图 0 处会明确写「本图没有」，并列出别的图有几处。
// ---------------------------------------------------------------------------
let wantedIndexPromise = null;

/** 散落物品搜索索引（懒加载一次；失败当空表，绝不把图例卡住） */
function loadWantedIndex() {
  if (!wantedIndexPromise) {
    wantedIndexPromise = loadMapsDump()
      .then((j) => (Array.isArray(j.looseSearchIndex) ? j.looseSearchIndex : []))
      .catch(() => []);
  }
  return wantedIndexPromise;
}

/** 当前图的地图 key（两张数据源的 key 都是 'customs' 这种短名） */
function currentMapKey() {
  return (state.detail && state.detail.key) || (view.detail && view.detail.key) || '';
}

/** 一件物品总共能刷在多少个点位上 */
function wantedTotal(it) {
  const maps = (it && it.maps) || {};
  return Object.values(maps).reduce((a, b) => a + (Number(b) || 0), 0);
}

/** 地图 key -> 中文名（state.maps 是主进程推来的地图列表） */
function mapDisplayName(key) {
  const m = (state.maps || []).find((x) => x && x.key === key);
  return (m && m.name) || key;
}

/** 目标物品清单（兼容老配置里的单件 wantedItem：读到就顺手搬进数组） */
function wantedList() {
  const cfg = state.cfg || {};
  const arr = Array.isArray(cfg.wantedItems) ? cfg.wantedItems : [];
  const list = arr
    .filter((x) => x && x.id)
    .map((x) => ({ id: String(x.id), name: String(x.name || x.id), on: x.on !== false }));
  if (!list.length && cfg.wantedItem && cfg.wantedItem.id) {
    list.push({ id: String(cfg.wantedItem.id), name: String(cfg.wantedItem.name || cfg.wantedItem.id), on: true });
    state.cfg = mergeSettings(state.cfg, { wantedItems: list, wantedItem: null });
  }
  return list;
}

/** 落盘 + 重画地图 + 重画图例（这三件事永远一起做，省得各处漏一步） */
function setWantedItems(list) {
  const clean = (Array.isArray(list) ? list : [])
    .filter((x) => x && x.id)
    .map((x) => ({ id: String(x.id), name: String(x.name || x.id), on: x.on !== false }));
  state.cfg = mergeSettings(state.cfg, { wantedItems: clean });
  view.setWantedItems(clean);
  api.setConfig({ wantedItems: clean }).catch(() => {});
  renderLegend();
}

/** 加一件目标物品（已经在了就只是勾上，不重复加）；名字从搜索索引里查 */
function addWantedItem(id) {
  if (!id) return;
  const cur = wantedList();
  const at = cur.findIndex((x) => x.id === id);
  if (at >= 0) {
    if (cur[at].on === false) { cur[at].on = true; setWantedItems(cur); }
    return;
  }
  loadWantedIndex().then((list) => {
    const it = list.find((x) => x && x.id === id);
    const now = wantedList();
    if (now.some((x) => x.id === id)) return;
    now.push({ id, name: (it && it.n) || id, on: true });
    setWantedItems(now);
  });
}

/** 勾上 / 取消勾选某一件（不删，只是不在地图上画它） */
function toggleWantedItem(id, on) {
  setWantedItems(wantedList().map((x) => (x.id === id ? { ...x, on: !!on } : x)));
}

/** 从目标物品里移除（图例里那个 ×） */
function removeWantedItem(id) {
  setWantedItems(wantedList().filter((x) => x.id !== id));
}

/** 一件物品在各图的数量，当前图排最前、其余按数量降序 */
function wantedMapCounts(it) {
  const key = currentMapKey();
  return Object.entries((it && it.maps) || {})
    .map(([k, n]) => ({ key: k, n: Number(n) || 0 }))
    .filter((r) => r.n > 0)
    .sort((a, b) => (Number(b.key === key) - Number(a.key === key)) || b.n - a.n);
}

/**
 * 图例第一栏「目标物品」（用户 2026-12-09）：
 * 搜索并**添加**物品 → 每个物品在图例里占一行 → 行下面多一排各图数量。
 *
 * 这一栏和普通图例组一样能折叠（折叠状态一起记进 legendCollapsed）、组头能整组开关。
 * 地图上的高亮层在 map-view.js 的 #renderWantedMarks()，和图例开关无关：勾着就一定画。
 */
function renderWantedLegendSection(opts = {}) {
  // 2026-12-09（用户追加：「把目标物品融在『散落物资』图例类里面，最上面」）：
  // 默认嵌进「散落物资」组的 items 里当第一块内容 —— 组折叠它就跟着折叠，组整类关掉
  // 它也一起消失，不再单独占一个顶级 section。嵌进去时没有组头（那会让人以为又多了一类），
  // 只留一行小标题 + 每行自己的勾选框；真的没有散落物资组的图才退回顶级 section，
  // 免得搜索入口凭空消失。
  const nested = opts.nested === true;
  const sec = document.createElement('div');
  sec.className = nested ? 'legend-wanted legend-wanted-nested' : 'legend-section legend-wanted';
  const list = wantedList();
  const onCount = list.filter((x) => x.on !== false).length;

  if (nested) {
    const subhead = document.createElement('div');
    subhead.className = 'wanted-subhead';
    subhead.innerHTML = '<span class="wanted-subhead-name">目标物品</span><span class="wanted-subhead-count"></span>';
    subhead.querySelector('.wanted-subhead-count').textContent = list.length
      ? `${onCount}/${list.length}` : '未添加';
    subhead.title = '正在找的物品：地图上的点位会用虚线光圈标出来（每行自己的勾选框控制显隐）';
    sec.appendChild(subhead);
  }

  const collapsed = !nested && collapsedLegendGroups.has('wanted');
  if (collapsed) sec.classList.add('collapsed');
  const head = document.createElement('div');
  if (!nested) {
    head.className = 'legend-group';
    head.innerHTML = `
      <label class="legend-group-main">
        <span class="legend-caret"></span>
        <input type="checkbox" class="legend-group-box" />
        <span class="legend-group-name">目标物品</span>
        <span class="legend-count"></span>
      </label>`;
    const caret = head.querySelector('.legend-caret');
    const box = head.querySelector('.legend-group-box');
    const countEl = head.querySelector('.legend-count');
    caret.textContent = collapsed ? '▶' : '▼';
    caret.title = '折叠 / 展开本组';
    box.title = '全部显示 / 隐藏';
    box.checked = list.length > 0 && onCount === list.length;
    box.indeterminate = onCount > 0 && onCount < list.length;
    box.disabled = !list.length;
    countEl.textContent = list.length ? `${onCount}/${list.length}` : '未添加';
    sec.classList.toggle('all-off', list.length > 0 && onCount === 0);
    caret.addEventListener('click', (e) => {
      e.preventDefault();  // 不拦的话 label 会把点击转成勾选框
      e.stopPropagation();
      if (collapsedLegendGroups.has('wanted')) collapsedLegendGroups.delete('wanted');
      else collapsedLegendGroups.add('wanted');
      const now = collapsedLegendGroups.has('wanted');
      sec.classList.toggle('collapsed', now);
      caret.textContent = now ? '▶' : '▼';
      saveLegendCollapsed();
    });
    box.addEventListener('change', () => {
      const on = box.checked;
      setWantedItems(wantedList().map((x) => ({ ...x, on })));
    });
    sec.appendChild(head);
  }

  const wrap = document.createElement('div');
  wrap.className = nested ? 'wanted-items' : 'legend-items wanted-items';
  wrap.innerHTML = `
    <div class="wanted-row">
      <input type="search" class="wanted-input" placeholder="搜索并添加物品（如：显卡）" autocomplete="off" />
    </div>
    <div class="wanted-results hidden"></div>
    <div class="wanted-list"></div>`;
  sec.appendChild(wrap);

  // 搜索结果：点一下 = 添加到目标物品（**不替换**已有的，可以加好几件）
  const input = wrap.querySelector('.wanted-input');
  const results = wrap.querySelector('.wanted-results');
  const hideResults = () => { results.classList.add('hidden'); results.innerHTML = ''; };
  const paintResults = async () => {
    const q = String(input.value || '').trim().toLowerCase();
    if (!q) { hideResults(); return; }
    const idx = await loadWantedIndex();
    const added = new Set(wantedList().map((x) => x.id));
    const scored = [];
    for (const it of idx) {
      if (!it || !it.maps) continue;
      const n = String(it.n || '').toLowerCase();
      const s = String(it.s || '').toLowerCase();
      const at = n.indexOf(q);
      const at2 = s ? s.indexOf(q) : -1;
      if (at < 0 && at2 < 0) continue;
      scored.push({ it, rank: (at === 0 || at2 === 0) ? 0 : 1 });
    }
    scored.sort((a, b) => a.rank - b.rank || wantedTotal(b.it) - wantedTotal(a.it));
    if (!scored.length) {
      results.innerHTML = '<div class="wanted-empty">索引里没有这件物品（它可能不是散落物资）</div>';
      results.classList.remove('hidden');
      return;
    }
    const key = currentMapKey();
    results.innerHTML = scored.slice(0, 8).map(({ it }) => {
      const here = (it.maps && it.maps[key]) || 0;
      const isAdded = added.has(it.id);
      return `<button type="button" class="wanted-result${isAdded ? ' added' : ''}" data-id="${escapeHtml(it.id)}">
        <img class="wanted-thumb" src="http://app.localhost/data/item-icons/${encodeURIComponent(it.id)}-icon.webp" alt="">
        <span class="wanted-result-name">${escapeHtml(it.n)}</span>
        <span class="wanted-result-meta">${isAdded ? '已添加' : here ? `本图 ${here}` : '本图没有'} · 共 ${wantedTotal(it)}</span>
      </button>`;
    }).join('');
    results.classList.remove('hidden');
  };
  input.addEventListener('input', paintResults);
  input.addEventListener('focus', paintResults);
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const first = results.querySelector('.wanted-result');
    if (first) { addWantedItem(first.dataset.id); input.value = ''; hideResults(); }
  });
  results.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('.wanted-result') : null;
    if (!btn) return;
    addWantedItem(btn.dataset.id);
    input.value = '';
    hideResults();
  });
  // 点到图例别处就收起结果。**只挂一次**（renderLegend 会反复调用，每次重画都加一个
  // document 级监听就是泄漏），所以走下面这个一次性绑定。
  bindWantedOutsideClick();

  // 已添加的物品：一行一件，行下面再一排「各图数量」
  const listEl = wrap.querySelector('.wanted-list');
  const paintList = (idx) => {
    const cur = wantedList();
    if (!cur.length) {
      listEl.innerHTML = '<div class="wanted-hint">搜一件物品加进来：地图上所有可能刷出它的点位都会亮起来</div>';
      return;
    }
    const key = currentMapKey();
    listEl.innerHTML = cur.map((w) => {
      const it = (idx || []).find((x) => x && x.id === w.id);
      const here = (it && it.maps && it.maps[key]) || 0;
      const rows = it ? wantedMapCounts(it) : [];
      const counts = rows.map((r) => `<span class="${r.key === key ? 'wanted-here' : ''}">${escapeHtml(mapDisplayName(r.key))} ${r.n}</span>`).join(' · ');
      const countsText = rows.length ? counts : (it ? '各图都没有散落点' : '索引里没有它');
      return `<label class="legend-item legend-item--wanted" data-wanted-id="${escapeHtml(w.id)}">
        <input type="checkbox" class="wanted-box" data-wanted-id="${escapeHtml(w.id)}" ${w.on !== false ? 'checked' : ''}>
        <img class="wanted-thumb" src="http://app.localhost/data/item-icons/${encodeURIComponent(w.id)}-icon.webp" alt="">
        <span class="legend-name" title="${escapeHtml(w.name)}">${escapeHtml(w.name)}</span>
        <span class="legend-count">${here ? here : '本图没有'}</span>
        <button type="button" class="legend-goto" data-act="goto" data-wanted-id="${escapeHtml(w.id)}" title="在地图上轮流定位这件物品的刷新点">→</button>
        <button type="button" class="legend-remove" data-act="remove" data-wanted-id="${escapeHtml(w.id)}" title="从目标物品里移除">×</button>
        <div class="legend-item-counts">${countsText}</div>
      </label>`;
    }).join('');
    listEl.querySelectorAll('input.wanted-box').forEach((el) => {
      el.addEventListener('change', () => toggleWantedItem(el.dataset.wantedId, el.checked));
    });
    listEl.querySelectorAll('[data-act="goto"]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        const id = el.dataset.wantedId;
        const marks = view.wantedMarkers(id);
        if (!marks.length) return;
        const at = wantedCursor.get(id) || 0;
        const m = marks[at % marks.length];
        wantedCursor.set(id, (at + 1) % marks.length);
        focusWorld(m.x, m.z);
        openMarkerCard(m);
        el.title = `第 ${(at % marks.length) + 1}/${marks.length} 个 · 再点看下一个`;
      });
    });
    listEl.querySelectorAll('[data-act="remove"]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        removeWantedItem(el.dataset.wantedId);
      });
    });
  };
  paintList([]);
  loadWantedIndex().then((idx) => { if (sec.isConnected) paintList(idx); }).catch(() => {});
  return sec;
}

/** 目标物品「→」定位游标（和图例的 legendCursor 分开记） */
const wantedCursor = new Map();

/** 点图例以外的地方收起"目标物品"的搜索结果（整个应用只绑一次） */
let wantedOutsideBound = false;
function bindWantedOutsideClick() {
  if (wantedOutsideBound) return;
  wantedOutsideBound = true;
  document.addEventListener('pointerdown', (e) => {
    const sec = e.target && e.target.closest ? e.target.closest('.legend-wanted') : null;
    if (sec) return;
    document.querySelectorAll('.legend-wanted .wanted-results').forEach((box) => {
      box.classList.add('hidden');
      box.innerHTML = '';
    });
  }, { capture: true });
}

/**
 * 图例折叠状态落盘（用户 2026-12-09：「记住图例类是展开还是收起」）。
 *
 * 图例每次重画都重建 DOM，折叠状态只存内存的话一勾别的开关就全展开。存进配置后
 * 重开软件也还是原来的样子；按数组存（Set 不能 JSON 化）。
 */
function saveLegendCollapsed() {
  const list = [...collapsedLegendGroups];
  state.cfg = mergeSettings(state.cfg, { legendCollapsed: list });
  api.setConfig({ legendCollapsed: list }).catch(() => {});
}

/** 从配置恢复折叠状态（启动 / 别的窗口改了配置时） */
function hydrateLegendCollapsed(keys) {
  collapsedLegendGroups.clear();
  for (const k of Array.isArray(keys) ? keys : []) {
    if (typeof k === 'string' && k) collapsedLegendGroups.add(k);
  }
}

function renderLegend() {
  const body = $('#legend-body');
  // 室内地名那一行只在立交桥露出来（用户只要那张图的开关）；其余图保持原样 —— 一行「地名」。
  // 数据侧照样按高度分了两组（工厂/实验室的楼上房间名也在 labelUpper 里），只是不给单独一行。
  const legend = (view.getLegend ? view.getLegend() : [])
    .map((g) => (g.id === 'g-label' && !isInterchangeMap()
      ? { ...g, items: (g.items || []).filter((it) => it.id !== 'labelUpper') }
      : g))
    .filter((g) => (g.items || []).length > 0);
  body.innerHTML = '';
  // 目标物品（用户 2026-12-09）：挂在「散落物资」组的 items 最上面（见下），不再单独占顶级
  // section；这里只记「有没有挂上」，没有散落物资组时退回顶级 section 兜底。
  let wantedMounted = false;
  // 目标物品检索是否生效：生效时散落物资的"按类型分行"就不成立了（见下面的遮罩）
  // 「黑框」只在**真的勾着**目标物品时才盖（用户 2026-12-10：「只有勾选了目标物品，才在剩下的
  // 分类添加黑框，只是添加图例不加黑框」）。列表里加了但没勾（或者整组被组头关掉）时，
  // 地图上并没有按目标物品检索，散落物资的分类行仍然代表地图上的东西，不该被遮住。
  const wantedOn = wantedList().filter((w) => w.on !== false);
  const wantedSearchOn = wantedOn.length > 0;
  // 一次性插入：原来每个 section 都 appendChild 到 body，二三十个组就是二三十次
  // DOM 变更（每次都可能让浏览器重算布局）。攒进 fragment 最后插一次。
  const legendFrag = document.createDocumentFragment();
  for (const group of legend) {
    const sec = document.createElement('div');
    sec.className = 'legend-section';

    // 组头一行两个开关：左边的勾选框 = "这一大类还画不画"，右边的 "Aa" = "这一类画不画文字"。
    // 两者必须互不影响，所以外层不能再是 <label>（嵌套 label 里点内层勾选框会连带触发外层），
    // 改成 div，把"左边那一坨"包成自己的 label。
    const head = document.createElement('div');
    head.className = 'legend-group';
    head.innerHTML = `
      <label class="legend-group-main">
        <span class="legend-caret"></span>
        <input type="checkbox" class="legend-group-box" />
        <span class="legend-group-name"></span>
        <span class="legend-count"></span>
      </label>
      <label class="legend-text-toggle">
        <input type="checkbox" class="legend-text-box" />
        <span class="legend-text-glyph">Aa</span>
      </label>`;
    head.querySelector('.legend-group-name').textContent = group.label;
    const box = head.querySelector('.legend-group-box');
    const caret = head.querySelector('.legend-caret');
    const countEl = head.querySelector('.legend-count');
    const textBox = head.querySelector('.legend-text-box');
    const textWrap = head.querySelector('.legend-text-toggle');
    box.title = `${group.label}：显示 / 隐藏这一大类的标记`;
    // "Aa"：只有真的会写字的大类才给可点的勾选框（其余给一句说明，别让用户点了没反应）。
    // 地名本身就是文字，关掉它等于整类隐藏 —— 用左边那个勾选框更直白。
    const canHideText = group.text === true;
    textBox.checked = canHideText ? (view.labelToggles || {})[group.id] !== false : true;
    textBox.disabled = !canHideText;
    textWrap.classList.toggle('off', !canHideText);
    textWrap.title = canHideText
      ? `在地图与雷达上显示 / 隐藏「${group.label}」的文字（关掉只留图标）`
      : (group.id === 'g-label'
        ? '地名本身就是文字：取消左边的勾选就能整类隐藏'
        : '这一类在地图上只有图标 / 图形，没有文字');
    textBox.addEventListener('change', () => {
      const patch = {};
      patch[group.id] = textBox.checked;
      state.cfg = mergeSettings(state.cfg, { labelToggles: patch });
      view.setLabelToggles(patch);                 // 主地图立刻生效
      api.setConfig({ labelToggles: patch }).catch(() => {}); // 落盘 + 广播给雷达
    });
    const isCollapsed = () => collapsedLegendGroups.has(group.id);
    const paintCaret = () => { caret.textContent = isCollapsed() ? '▶' : '▼'; };
    caret.title = '折叠 / 展开本组';
    caret.addEventListener('click', (e) => {
      e.preventDefault(); // 阻止 label 把点击转成勾选框
      e.stopPropagation();
      if (isCollapsed()) collapsedLegendGroups.delete(group.id);
      else collapsedLegendGroups.add(group.id);
      sec.classList.toggle('collapsed', isCollapsed());
      paintCaret();
      saveLegendCollapsed();   // 记住展开/收起（用户 2026-12-09）
    });
    const syncHead = () => {
      const on = group.items.filter((it) => view.groupVisible(it.id)).length;
      box.checked = on === group.items.length;
      box.indeterminate = on > 0 && on < group.items.length;
      countEl.textContent = `${on}/${group.items.length}`;
      sec.classList.toggle('all-off', on === 0);
    };
    syncHead();
    paintCaret();
    sec.classList.toggle('collapsed', isCollapsed());
    box.addEventListener('change', () => {
      const toggles = {};
      for (const it of group.items) {
        if (it.id === 'quest:kill') continue; // 击杀区不是 markerToggle，单独走 showKill（见下）
        toggles[it.id] = box.checked;
      }
      // 「地名」这个头管两批：户外地名 + 室内地名。非立交桥的图上室内那行不显示，
      // 但它照样得跟着这个头走 —— 否则会出现"勾了地名却还剩一批关不掉的字"。
      if (group.id === 'g-label') toggles.labelUpper = box.checked;
      api.setConfig({ markerToggles: toggles });
      view.setMarkerToggles(toggles);
      rememberMarkerToggles(toggles);
      // 击杀区：组头一起开/关时也要跟着走（真相在 quest.ui.showKill）
      if (group.items.some((it) => it.id === 'quest:kill')) setQuestKillShown(box.checked);
      renderLegend();
    });
    sec.appendChild(head);

    const itemsWrap = document.createElement('div');
    itemsWrap.className = 'legend-items';
    // 组级说明（通用能力，2026-12-10）：组数据带 note 时在图例第一排写一句说明。
    // 最早是「娃娃刷点」用来标"未经验证"，后来那类换成 eftarkov 实标点后 note 已撤；
    // 这段渲染逻辑留着，别的组以后要加说明直接带 note 字段即可。
    if (group.note) {
      const noteEl = document.createElement('div');
      noteEl.className = 'legend-note';
      noteEl.textContent = group.note;
      itemsWrap.appendChild(noteEl);
    }
    // 「散落物资」组的 items 第一块就是目标物品（用户 2026-12-09：融进这一类、放最上面）。
    // 挂进 itemsWrap 而不是 sec，是为了让它跟着这组一起折叠 / 展开。
    if (group.id === 'g-loose') {
      itemsWrap.appendChild(renderWantedLegendSection({ nested: true }));
      wantedMounted = true;
    }
    // 「散落物资」的分类行单独包一层：勾了目标物品时要整块盖住（用户 2026-12-10）。
    // 其他组维持原样，行直接进 itemsWrap —— 别给它们多加一层 div，滚动位置的逻辑
    // （syncHead 只改组头）是按"行是 itemsWrap 的直接子节点"写的。
    const rowsBox = group.id === 'g-loose' ? document.createElement('div') : itemsWrap;
    if (rowsBox !== itemsWrap) rowsBox.className = 'legend-loose-rows';
    for (const it of group.items) {
      const row = document.createElement('label');
      row.className = 'legend-item';
      const checked = view.groupVisible(it.id);
      // 图例图标 = 该组在地图上实际会出现的图标（最多 3 个），这样"地图上看到的图标图例里一定有"
      const iconList = (it.icons && it.icons.length ? it.icons : it.icon ? [it.icon] : []).slice(0, 3);
      const iconHtml = it.swatch
        ? legendSwatch(it.swatch, it.color, it.initial)
        : iconList.length
          ? `<span class="legend-icons">${iconList.map((f) => `<img class="legend-icon" src="${/^http:\/\/app.localhost\//.test(f) ? f : 'http://app.localhost/data/icons/' + f}" alt="">`).join('')}</span>`
          : it.id === 'label' || it.id === 'labelUpper'
            ? '<span class="legend-glyph" title="地图上的地名文字">Aa</span>'
            : `<span class="legend-dot" style="background:${it.color}"></span>`;
      // 队友昵称是**网络来的字符串**，一律转义再进 innerHTML（不然能被注入 HTML）
      const safeLabel = escapeHtml(it.label);
      const whenHtml = it.when ? ` <span class="legend-when">· ${escapeHtml(it.when)}</span>` : '';
      row.innerHTML = `
        <input type="checkbox" ${checked ? 'checked' : ''} data-group="${it.id}">
        ${iconHtml}
        <span class="legend-name" title="${safeLabel}">${safeLabel}${whenHtml}</span>
        <span class="legend-count">${it.count}</span>`;
      // 两个小按钮（用户 2026-11-15）：「→」轮流看这一类的图标位置；「Nx」单独调这一类的大小。
      // 玩家 / 轨迹 / 标注 / 队友这几项不是"地图上的图标点"，没有可定位的东西，不给箭头。
      const noGoto = it.id === 'player' || it.id === 'trail' || it.id === 'anno'
        || String(it.id).startsWith('peer:') || String(it.id).startsWith('quest:peer:');
      if (!noGoto) {
        const gotoBtn = document.createElement('button');
        gotoBtn.type = 'button';
        gotoBtn.className = 'legend-goto';
        gotoBtn.textContent = '→';
        gotoBtn.title = it.count > 0
          ? '在地图上轮流定位这一类的标记（按距你由近到远）'
          : '这一类当前没有标记';
        gotoBtn.disabled = !(it.count > 0);
        gotoBtn.addEventListener('click', (e) => {
          e.preventDefault();   // row 是 <label>：不拦的话点按钮会顺带勾/取消勾
          e.stopPropagation();
          const marks = view.markersOfGroup(it.id);
          if (!marks.length) return;
          const at = legendCursor.get(it.id) || 0;
          const m = marks[at % marks.length];
          legendCursor.set(it.id, (at + 1) % marks.length);
          focusWorld(m.x, m.z);
          openMarkerCard(m);   // 定位过去的同时把它的信息卡弹出来（左上角）
          gotoBtn.title = `第 ${(at % marks.length) + 1}/${marks.length} 个 · 再点看下一个`;
        });
        row.appendChild(gotoBtn);
      }
      const zoomBtn = document.createElement('button');
      zoomBtn.type = 'button';
      zoomBtn.className = 'legend-zoom';
      const curScale = view.markerGroupScale(it.id);
      zoomBtn.textContent = curScale + 'x';
      zoomBtn.title = '单独调整这一类图标的大小（0.5x → 1x → 2x → 3x → 4x 循环）';
      zoomBtn.classList.toggle('on', curScale !== 1);
      zoomBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        // 档位 0.5 / 1 / 2 / 3 / 4（用户 2026-11-15 追加 0.5x）：找当前档位的下一个
        const cur = view.markerGroupScale(it.id);
        const at = SCALE_STEPS.indexOf(cur);
        const next = SCALE_STEPS[(at + 1) % SCALE_STEPS.length];
        // 整体合并（不能只传一项，mergeSettings 是浅合并，会把别的类冲掉）
        const scales = { ...(state.cfg.markerGroupScales || {}), [it.id]: next };
        state.cfg = mergeSettings(state.cfg, { markerGroupScales: scales });
        view.setMarkerGroupScales(scales);
        api.setConfig({ markerGroupScales: scales }).catch(() => {});
        zoomBtn.textContent = next + 'x';
        zoomBtn.classList.toggle('on', next !== 1);
      });
      row.appendChild(zoomBtn);
      row.querySelector('input').addEventListener('change', (e) => {
        const gid = e.target.dataset.group;
        // 击杀区（2026-12-09）：它不在 markerToggles 里，真正的开关是 quest.ui.showKill
        // （小地图也读这个键），所以单独处理 —— 写配置、重算图层、重画图例。
        if (gid === 'quest:kill') {
          setQuestKillShown(e.target.checked);
          return;
        }
        const toggles = {};
        toggles[gid] = e.target.checked;
        api.setConfig({ markerToggles: toggles });
        view.setMarkerToggles(toggles);
        rememberMarkerToggles(toggles);
        syncHead(); // 只更新组头状态，不重建面板（避免滚动位置跳动）
      });
      rowsBox.appendChild(row);
    }
    if (rowsBox !== itemsWrap) {
      // 目标物品检索生效时，地图上只剩命中它的点位，散落物资"按类型分行"已经不代表
      // 地图上的东西了 —— 与其让用户以为"这些改行还能用"，不如整块盖住并写明原因
      // （用户 2026-12-10：「当按目标物品搜索的时候，就同类把剩下的图例用一个透明方块
      // 覆盖，方块写着：使用目标物品检索时，散落物分类不显示」）。
      // 方块 pointer-events:none：挡视线不挡点击，临时想关某一类仍然点得到。
      if (wantedSearchOn) {
        const mask = document.createElement('div');
        mask.className = 'legend-loose-mask';
        mask.textContent = '使用目标物品检索时，散落物分类不显示';
        rowsBox.appendChild(mask);
      }
      itemsWrap.appendChild(rowsBox);
    }
    sec.appendChild(itemsWrap);

    legendFrag.appendChild(sec);
  }
  body.appendChild(legendFrag);
  // 兜底：这张图没有「散落物资」组（例如什么散落物资都没有的图）时，目标物品退回顶级 section，
  // 保证搜索入口不消失。
  if (!wantedMounted) body.insertBefore(renderWantedLegendSection(), body.firstChild);
}

/**
 * 显示 / 隐藏击杀区（图例「任务标记 > 击杀区」）。
 *
 * 2026-12-09 之前这是侧边栏的「击杀区」chip，直接翻 quest.ui.showKill；现在 chip 改成了
 * **筛选**（只看有击杀区的任务），"画不画"挪到这个图例项。真正的开关仍然是 quest.ui.showKill：
 * `syncQuestLayer()` 靠它决定要不要把击杀区塞进 zones，小地图也读这个键，所以这里**不写
 * markerToggles**（那套只对普通标记生效），改完直接重算任务图层 + 重画图例。
 */
function setQuestKillShown(on) {
  const want = on === true;
  if (Boolean(quest.ui.showKill) === want) return;
  quest.ui.showKill = want;
  refreshQuests();  // 重算图层，顺带 renderLegend() / renderMapSelect()
  saveQuestCfg();
}

// ---------------------------------------------------------------------------
// 关于
// ---------------------------------------------------------------------------
function openAbout() {
  const st = state.applyState || {};
  const ver = st.appVersion || '';
  $('#about-ver').textContent = ver ? `v${ver}` : '';
  // 构建时间：验证"自动更新有没有真的换掉文件"时，版本号是手写的、构建时间是文件 mtime，
  // 两个一起看才不会被"版本号改了但文件没换"骗过去（用户 2026-12-01 测自动更新用）
  const bs = $('#about-build');
  if (bs) bs.textContent = st.buildStamp ? `构建 ${st.buildStamp}` : '';
  $('#about-dialog').showModal();
}

// ---------------------------------------------------------------------------
// 高级设置对话框
// ---------------------------------------------------------------------------
/**
 * 「选择文件夹…」：把选中的目录填进对应的输入框，并**立刻生效**
 * （设置页没有保存按钮了，选完就是你要的目录）。
 */
async function pickDirInto(inputSel, title) {
  const input = $(inputSel);
  let res = null;
  try {
    res = await api.pickFolder({ title, defaultPath: input.value.trim() });
  } catch (e) {
    alert(`打开文件夹选择框失败：${e && e.message ? e.message : e}`);
    return;
  }
  if (res && res.error) { alert(res.error); return; }
  if (res && res.path) {
    input.value = res.path;
    applyControlNow(inputSel); // 程序化赋值不会触发 change，这里显式应用
  }
}

/** 「打开文件夹」：在资源管理器里打开输入框里的目录（不存在就把原因说出来） */
async function openDir(p) {
  let res = null;
  try {
    res = await api.openPath(p);
  } catch (e) {
    alert(`打开文件夹失败：${e && e.message ? e.message : e}`);
    return;
  }
  if (res && res.error) alert(res.error);
}

/**
 * 设置页顶部那条「当前生效：PVE（日志判定）」。
 *
 * 为什么要单独一个函数：用户报「日志无法自动检测 PVPS」时，第一件事是分清
 * "日志里根本没有赛季信息" 还是 "有但没解析到" —— 原始证据（Session mode / 网关）
 * 就挂在这行的悬浮提示上。改模式按钮、日志判定变化、重开设置页都要刷新它。
 */
function renderGameModeNow() {
  const el = $('#set-game-mode-now');
  if (!el) return;
  const srcTxt = state.gameModeSource === 'logs' ? '日志判定' : state.gameModeSource === 'config' ? '手动锁定' : '默认';
  // state.gameMode 在第一次广播前是空的，这里兜默认 PVE，别让整行空着
  el.textContent = `当前生效：${modeLabel(state.gameMode || 'pve')}（${srcTxt}）`;
  const d = state.gameModeDetail;
  el.title = d
    ? `日志里的证据：Session mode = ${d.sessionMode || '（没读到）'}，主网关 = ${d.gateway || '（没读到）'}\n`
      + (d.seasonHost ? `本次会话闪过一次赛季网关 ${d.seasonHost}（不是主网关，已忽略，不会因此判成 PVPS）\n` : '')
      + '赛季角色如果日志里也只写 Regular、主网关也还是 gw-pvp，那就真没有可用的自动信号 —— 手动选 PVPS。'
    : '还没从日志里读到 Session mode（先开一次游戏，或到「设置 → 日志目录」确认路径对不对）';
}

/**
 * 顶部那排模式按钮跟 `#set-game-mode` 对齐。
 *
 * **唯一真值是那个 select**（settings-live 认它、存盘和主进程广播都走它），
 * 按钮只是外衣：点按钮 = 改 select 的值 + 派发 input。别再另开一条写配置的通路，
 * 否则"按钮点了但没存盘"这种问题会很难查。
 */
function syncModeButtons() {
  const sel = $('#set-game-mode');
  const cur = sel ? sel.value : 'auto';
  for (const b of document.querySelectorAll('#set-mode-bar .mode-btn')) {
    const on = b.dataset.mode === cur;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
}

/**
 * 「启用小地图雷达」总开关的界面效果（用户 2026-11-21）：
 * 关掉后这一组设置全部变灰 —— 真正拦行为的是主进程（createMiniWindow / toggleMiniVisible），
 * 这里只是别让人对着点不动的选项发呆。
 */
function applyMiniSettingsDisabled() {
  const radar = $('#set-mini-radar');
  const body = $('#mini-settings-body');
  const hint = $('#set-mini-radar-off');
  if (!radar) return;
  const off = !radar.checked;
  if (body) {
    for (const el of body.querySelectorAll('input, button, select')) el.disabled = off;
  }
  if (hint) hint.hidden = !off;
}

/**
 * 「游戏日志目录错误或为空」（用户 2026-12-02）。
 *
 * 以前只有 `logsPath` 为空时才亮「需要手动设置」；填了一个**不存在的路径**
 * （盘符改了、游戏卸载了、手输打错字）界面上一点提示都没有，用户只会觉得
 * "日志识别坏了"，然后去翻一堆无关的设置。现在两种都直接标在目录后面。
 *
 * 2026-12-02 又加了一条：路径**存在但不是日志根**（最常见的错法是选了游戏安装根目录，
 * 少了最后一层 `Logs\`）。这种情况更阴险 —— 路径检查全过，界面一句提示没有，
 * 但监听器读不到任何会话，自动截图/自动切图全都不工作。
 */
async function updateLogsDirBadge() {
  const badge = $('#set-logs-bad');
  if (!badge) return;
  const p = ($('#set-logs').value || '').trim();
  let r = { exists: false, hasSessions: false, fixed: null };
  if (p) {
    try { r = (await api.probeLogsDir(p)) || r; } catch { r = { exists: false, hasSessions: false, fixed: null }; }
  }
  const ok = !!(p && r.exists && r.hasSessions);
  badge.hidden = ok;
  if (ok) return;
  if (!p || !r.exists) {
    badge.textContent = '游戏日志目录错误或为空';
    badge.title = !p ? '还没填游戏日志目录' : '这个路径不存在：盘符变了 / 游戏移动了 / 输错了？';
  } else if (r.fixed) {
    // 选错了层级：直接把正确的那一层写出来，用户点一下「选择文件夹…」照着选就行
    badge.textContent = '这一层没有游戏日志，要选到 ' + r.fixed;
    badge.title = '游戏日志在子目录里。目录里没有任何 log_* 会话目录，'
      + '自动截图 / 自动切图 / 进图提示都不会工作。';
  } else {
    badge.textContent = '这个目录里没有游戏日志';
    badge.title = '目录存在，但里面没有 log_* 会话目录（游戏还没进过图？日志被清过？）。';
  }
  // 老的「需要手动设置」跟这条说的是同一件事，同时出现就是重复两行 ——
  // 让更精确的这条统一负责（用户 2026-12-02 点名要这句文案）
  const need = $('#set-logs-need');
  if (need) need.hidden = true;
}

function openSettings() {
  const c = state.cfg;
  $('#set-logs').value = c.logsPath || '';
  // 首次进入且所有候选日志目录都不存在时，logsPath 是空的 —— 明确告诉用户要手动设
  const needLogs = $('#set-logs-need');
  if (needLogs) {
    needLogs.hidden = !!c.logsPath;
    $('#set-logs').placeholder = c.logsPath ? '' : '需要手动设置';
  }
  updateLogsDirBadge();
  $('#set-shots').value = c.screenshotsPath || '';
  $('#set-auto-zoom').checked = c.autoZoom !== false;
  // 功能开关（用户 2026-11-26）：不回填的话 checkbox 永远停在 HTML 默认（未勾选），
  // 用户看到的就是"每次打开设置识物都是取消状态"—— 配置其实没变，只是界面没同步。
  $('#set-ocr-enabled').checked = c.ocrEnabled !== false;
  const offFloorStyle = offFloorOf(c);
  $('#set-offfloor').value = offFloorStyle;
  $('#set-auto-floor').checked = c.autoFloor !== false;
  $('#set-task-colors').checked = quest.ui.taskColors === true;
  $('#set-game-mode').value = ['auto', 'regular', 'pve', 'pvps'].includes(c.gameMode) ? c.gameMode : 'auto';
  renderGameModeNow();
  syncModeButtons();
  $('#set-sound').checked = c.sound !== false;
  // 更新（用户 2026-12-01）：设置页现在只有版本号 + 两个按钮，没有开关要回填；
  // refreshUpdateState 去主进程拉一次"有没有新版"。
  refreshUpdateState();
  if ($('#set-minimize-to-tray')) $('#set-minimize-to-tray').checked = c.minimizeToTray === true;
  $('#set-alert-lead').value = c.alertLeadSec ?? 3;
  $('#set-auto-show-map').checked = !!c.autoShowMap;
  $('#set-auto-delete').checked = !!c.autoDeleteScreenshots;
  $('#set-mini-radar').checked = c.miniRadar !== false;
  // 三狗提醒开关（用户 2026-11-25）：原来没有回填 —— 打开设置页永远是"未勾选"，
  // 看着像开关无效。默认开（只有明确 false 才关），和主进程 goonAlert === false 的判定一致。
  if ($('#set-goon-alert')) $('#set-goon-alert').checked = c.goonAlert !== false;
  $('#set-mini').checked = state.miniEnabled != null ? state.miniEnabled : !!c.miniVisible;
  applyMiniSettingsDisabled();
  $('#set-map-opacity').value = c.mapOpacity ?? 1;
  $('#set-mini-opacity').value = c.miniOpacity ?? 0.9;
  $('#set-mini-auto-center').checked = c.miniAutoCenter !== false;
  $('#set-mini-size').value = c.miniSize ?? 300;
  $('#set-mini-shape').value = c.miniShape === 'square' ? 'square' : 'circle';
  // 「雷达随车头旋转」已下线（minimap.js 恒为固定地图方向，老存档的 miniRotate 也忽略），
  // 设置里那个复选框一起删了。这里以前还硬写 set-mini-rotate 的 checked，
  // 元素不存在 → TypeError → openSettings 中断，整个「设置」点不开（用户 2026-11-13 报的）。
  // 自动截图（定时刷新定位）
  const as = c.autoShot || {};
  $('#set-autoshot').checked = !!as.enabled;
  $('#set-autoshot-interval').value = as.intervalSec || 30;
  $('#set-autoshot-key').value = as.key || 'PrintScreen';
  renderShotKeyHints(as.key);
  renderAutoShot(false);
  // OCR 查价快捷键：回填当前值 + 按主进程的注册状态写提示行（注册失败在这里才看得见）
  $('#set-ocr-hotkey').value = c.ocrHotkey || 'F3';
  renderOcrHotkey();
  // 自动截图开关快捷键（默认 F4）：同一套回填 + 提示行
  $('#set-autoshot-hotkey').value = c.autoShotHotkey || 'F4';
  renderAutoShotHotkey();
  // 小地图开关快捷键（默认 F6）
  $('#set-mini-hotkey').value = c.miniHotkey || 'F6';
  // 大地图快捷键（默认 F7）：不回填的话设置页就是一个空的黑框（用户 2026-11-23）
  if ($('#set-bigmap-hotkey')) $('#set-bigmap-hotkey').value = c.bigMapHotkey || 'M';
  // 大地图「仅操作人物时」开关（用户 2026-11-25，默认关）
  // 大地图常驻（用户 2026-12-01，默认关）
  if ($('#set-bigmap-resident')) $('#set-bigmap-resident').checked = !!c.bigmapResident;
  // 雷达大小快捷键（用户 2026-11-23）：默认小键盘 + / -
  if ($('#set-mini-size-up')) $('#set-mini-size-up').value = c.miniSizeUpHotkey || '=';
  if ($('#set-mini-size-down')) $('#set-mini-size-down').value = c.miniSizeDownHotkey || '-';
  // 雷达大小快捷键开关（用户 2026-11-24，2026-11-25 改默认关）：只有明确 true 才勾上
  if ($('#set-mini-size-keys')) $('#set-mini-size-keys').checked = c.miniSizeHotkeys === true;
  renderMiniHotkey();
  // 自动健身宏（默认关、默认 F9 双击）
  $('#set-fitness-enabled').checked = !!c.fitnessMacroEnabled;
  $('#set-fitness-hotkey').value = c.fitnessMacroHotkey || 'F9';
  renderFitnessHotkey();
  $('#set-marker-scale').value = c.markerScale ?? 1;
  $('#set-marker-min').value = c.markerMinSize ?? 9;
  $('#set-marker-max').value = c.markerMaxSize ?? 22;
  $('#set-label-scale').value = c.labelScale ?? 1;
  if ($('#set-marker-label-scale')) $('#set-marker-label-scale').value = c.markerLabelScale ?? 1;
  $('#set-quest-opacity').value = quest.ui.opacity;
  // 藏身处设施等级：26 个设施的下拉框按主进程给的清单现建（异步，不阻塞设置页打开）
  renderHideoutLevels();
  // 房间（联机）
  const r = (c.room || {});
  $('#set-room-enabled').checked = !!r.enabled;
  $('#set-room-url').value = r.url || '';
  $('#set-room-port').value = r.port || 8787;
  $('#set-room-id').value = r.roomId || '';
  $('#set-room-pass').value = r.pass || '';
  $('#set-room-nick').value = r.nick || '';
  $('#set-room-pos').checked = r.sharePos !== false;
  $('#set-room-anno').checked = r.shareAnno !== false;
  $('#set-room-quests').checked = r.shareQuests !== false;
  // 提示行不留旧话：打开设置时按当前状态重新说一遍（探活结果之类的临时话术不再残留）
  state.roomHintManual = null;
  renderRoomStatus(state.room);
  // 在本机开房（服务端内嵌）：回填配置 + 拉一次真实状态（可能在启动时已自动起来）
  $('#set-server-auto').checked = !!c.serverAutoStart;
  $('#set-server-port').value = c.serverPort || 8787;
  refreshServerStatus();
  // 滑块右边的数值徽标跟着当前配置刷新一次
  syncRangeVals();
  $('#settings-dialog').showModal();
}

/**
 * 定时自动截图的说明：为什么现在按/不按、为什么暂停 —— 一律按主进程广播的真实状态说，
 * 不写死任何字符串（和房间提示行同一个思路）。
 */
const AUTOSHOT_PAUSE = {
  'no-effect': '连续 3 次没拿到新坐标（多半是键位和游戏里不一致，或已经不在局内）',
  disabled: '未启用',
};

/**
 * 截图键的显示名。渲染层拿不到主进程的 src/auto-shot.js（CJS），这里保持同一套写法。
 * 说明文案里不能再写死 "Print Screen" —— 玩家在游戏里改成侧键/组合键时，那句话就是错的。
 *
 * 组合键（`Control+Shift+KeyP`）按 `+` 拆开逐段翻译，最后用 `+` 拼回去：
 * 主进程那边也是这个顺序（Control -> Alt -> Shift -> Super -> 主键），两边必须一致。
 */
function shotKeyLabel(raw) {
  const k = String(raw == null || raw === '' ? 'PrintScreen' : raw);
  const parts = k.split('+').map((p) => p.trim()).filter(Boolean);
  return (parts.length ? parts : ['PrintScreen']).map(shotKeyPartLabel).join('+');
}

/** 单个键名的显示名（和 src/auto-shot.js#singleKeyDisplayName 同一套写法） */
function shotKeyPartLabel(p) {
  if (p === 'PrintScreen') return 'Print Screen';
  if (p === 'Mouse4') return '鼠标侧键（后退）';
  if (p === 'Mouse5') return '鼠标侧键（前进）';
  if (p === 'Control') return 'Ctrl';
  if (p === 'Super') return 'Win';
  let m = p.match(/^Key([A-Z])$/);
  if (m) return m[1];
  m = p.match(/^Digit([0-9])$/);
  if (m) return m[1];
  m = p.match(/^Numpad([0-9])$/);
  if (m) return `小键盘${m[1]}`;
  return p;
}

/** 把界面里所有"按 X 截图"的说明换成用户实际设置的截图键 */
function renderShotKeyHints(rawKey) {
  const key = rawKey != null ? rawKey : ((state.cfg && state.cfg.autoShot && state.cfg.autoShot.key) || 'PrintScreen');
  const label = shotKeyLabel(key);
  for (const id of ['hint-shot-key', 'qs-shot-key', 'room-shot-key']) {
    const el = document.getElementById(id);
    if (el) el.textContent = label;
  }
}

function renderAutoShot(updateStatusBar = true) {
  const st = state.autoShotStatus || null;
  const el = $('#set-autoshot-hint');
  if (el) {
    if (!st) el.textContent = '';
    else if (!st.enabled) el.textContent = '未启用：勾上上面的开关，并确认截图键和游戏里一致。';
    else if (st.paused) el.textContent = `已暂停：${AUTOSHOT_PAUSE[st.pauseReason] || st.pauseReason || '原因未知'}（改键名或重开一次开关即恢复）`;
    else {
      const bits = [`每 ${st.intervalSec} 秒按一次 ${shotKeyLabel(st.key)}`];
      if (!st.dirOk) bits.push('截图目录不存在：先改上面的“截图目录”');
      else if (!st.inRaid) bits.push('还没识别到你在局内：进图后才会开始按');
      else if (st.lastAt) bits.push(`${Math.round((Date.now() - st.lastAt) / 1000)} 秒前按过（共 ${st.presses} 次）`);
      else bits.push('等待第一次按键…');
      if (st.dryRun) bits.push('干跑模式：只记状态、不发按键');
      el.textContent = bits.join(' · ');
    }
  }
  if (!updateStatusBar) return;
  const row = $('#st-autoshot');
  if (!row) return;
  const on = !!(st && st.enabled);
  row.className = !on ? 'hidden' : st.paused ? 'err' : st.lastResult === 'err' ? 'bad' : 'ok';
  if (!on) { row.textContent = '自动截图: -'; return; }
  row.textContent = st.paused
    ? `自动截图: 已暂停（${AUTOSHOT_PAUSE[st.pauseReason] || st.pauseReason || '原因未知'}）`
    : `自动截图: 每 ${st.intervalSec}s · ${st.inRaid ? `${Math.ceil((st.nextInMs || 0) / 1000)} 秒后` : '等进图'}`;
}

/**
 * 快捷键提示行（OCR 查价 / 自动截图开关共用）：一律按主进程回报的**真实注册结果**说，
 * 不写死字符串。主进程那边注册失败会把旧键接回去，所以这里还要能说出"现在实际用的是哪个键"。
 * @param {string} hintSel 提示行选择器
 * @param {string} inputSel 输入框选择器（对齐到归一化后的写法）
 * @param {object|null} st 主进程广播的注册状态 {accel, ok, error, active, warn}
 * @param {string} okTail 注册成功时补一句"这个键按下去干什么"
 */
function renderHotkeyHint(hintSel, inputSel, st, okTail) {
  const el = $(hintSel);
  if (!el) return;
  if (!st) { el.textContent = ''; el.className = 'hint'; return; }
  // 输入框对齐到主进程归一化后的写法：手输的垃圾值会回退成默认键，框里要跟着变，
  // 否则"框里写着 Ctrl+A+B、实际用的是 Control+Alt+Q"，看着就像设置没生效。
  const input = $(inputSel);
  if (input && st.accel && document.activeElement !== input) input.value = st.accel;
  if (st.ok) {
    // 能绑就绑：没有修饰键只是"建议"，不是错误（主进程给的 warn 是建议文案）
    el.textContent = st.warn
      ? `已生效：${st.accel} · 建议：${st.warn}`
      : `已生效：${st.accel}${okTail ? `（${okTail}）` : ''}`;
    el.className = st.warn ? 'hint warn' : 'hint ok';
  } else {
    const tail = st.active ? `；仍在用上一个键 ${st.active}` : '；这个键现在按了没反应';
    el.textContent = `注册失败：${st.error || '原因未知'}${tail}`;
    el.className = 'hint bad';
  }
}

function renderOcrHotkey() {
  renderHotkeyHint('#set-ocr-hint', '#set-ocr-hotkey', state.ocrHotkey, '把鼠标停在物品名上按一下就能查价');
}

function renderAutoShotHotkey() {
  renderHotkeyHint('#set-autoshot-hotkey-hint', '#set-autoshot-hotkey', state.autoShotHotkey, '局内按一下开/关定时自动截图');
}

function renderMiniHotkey() {
  renderHotkeyHint('#set-mini-hotkey-hint', '#set-mini-hotkey', state.miniHotkey, '按一下开/关小地图雷达');
}

function renderFitnessHotkey() {
  const el = $('#set-fitness-hotkey-hint');
  if (!el) return;
  // 下面那句描述里写着按键名（用户 2026-12-01：「面对健身器材，按住 F9」），
  // 用户改过快捷键之后要跟着变，否则描述和实际用的键对不上。
  const kw = $('#fit-desc-key');
  if (kw) kw.textContent = (state.fitnessMacroHotkey && state.fitnessMacroHotkey.accel) || 'F9';
  if (!state.cfg || !state.cfg.fitnessMacroEnabled) {
    el.textContent = '健身宏已关闭：启用后才会注册这个双击快捷键。';
    el.className = 'hint';
    return;
  }
  renderHotkeyHint('#set-fitness-hotkey-hint', '#set-fitness-hotkey', state.fitnessMacroHotkey, '按住 0.5 秒触发：按 F + 15 次左键');
}

// ---------------------------------------------------------------------------
// 健身宏延迟编辑弹窗
// ---------------------------------------------------------------------------
function fitnessDelayValues() {
  const raw = state.cfg && state.cfg.fitnessMacroDelays;
  if (Array.isArray(raw) && raw.length === FITNESS_DELAYS_DEFAULT.length) {
    return raw.map((v) => Number(v));
  }
  return [...FITNESS_DELAYS_DEFAULT];
}

function renderFitnessDelayInputs(values) {
  const grid = $('#fitness-delay-grid');
  if (!grid) return;
  grid.innerHTML = values.map((v, i) => `
    <label class="fitness-delay-cell">
      <span>第 ${i + 1} 次</span>
      <input type="number" min="0" max="60000" step="1" value="${Math.round(Number(v) || 0)}" data-fitness-delay="${i}" />
    </label>`).join('');
}

function openFitnessDelays() {
  const dlg = $('#fitness-delays-dialog');
  if (!dlg) return;
  renderFitnessDelayInputs(fitnessDelayValues());
  const hint = $('#fitness-delays-hint');
  if (hint) hint.hidden = true;
  if (!dlg.open) dlg.showModal();
}

function readFitnessDelayInputs() {
  const inputs = [...document.querySelectorAll('[data-fitness-delay]')];
  if (inputs.length !== FITNESS_DELAYS_DEFAULT.length) return null;
  const values = inputs.map((el) => Number(el.value));
  if (values.some((v) => !Number.isFinite(v) || v < 0 || v > 60000)) return null;
  return values.map((v) => Math.round(v));
}

let fitnessDelaySaveTimer = null;

function commitFitnessDelays(close) {
  const hint = $('#fitness-delays-hint');
  const values = readFitnessDelayInputs();
  if (!values) {
    if (hint) {
      hint.textContent = '每个延迟都要是 0~60000 的整数（毫秒）。';
      hint.hidden = false;
    }
    return false;
  }
  // 渲染层先记下，下一次宏触发即使 IPC 还没回来也能看到新值
  state.cfg = mergeSettings(state.cfg, { fitnessMacroDelays: values });
  if (hint) hint.hidden = true;
  if (fitnessDelaySaveTimer) {
    clearTimeout(fitnessDelaySaveTimer);
    fitnessDelaySaveTimer = null;
  }
  const save = () => {
    fitnessDelaySaveTimer = null;
    api.setConfig({ fitnessMacroDelays: values }).catch((err) => {
      if (hint) {
        hint.textContent = `保存失败：${(err && err.message) || err}`;
        hint.hidden = false;
      }
    });
  };
  if (close) {
    save();
    const dlg = $('#fitness-delays-dialog');
    if (dlg && dlg.open) dlg.close();
  } else {
    // 输入过程中 250ms 防抖落盘：不每敲一个数字都走一次 config:set
    fitnessDelaySaveTimer = setTimeout(save, 250);
  }
  return true;
}

function saveFitnessDelays(e) {
  if (e) e.preventDefault();
  commitFitnessDelays(true);
}

function initFitnessDelays() {
  const openBtn = $('#set-fitness-delays');
  if (openBtn) openBtn.addEventListener('click', openFitnessDelays);
  const cancel = $('#fitness-delays-cancel');
  if (cancel) cancel.addEventListener('click', () => {
    // 没有「保存」按钮：关闭前把当前输入立即落盘；输入非法就不关，提示改对
    commitFitnessDelays(true);
  });
  const reset = $('#fitness-delays-reset');
  if (reset) reset.addEventListener('click', () => {
    renderFitnessDelayInputs(FITNESS_DELAYS_DEFAULT);
    commitFitnessDelays(false);
  });
  const grid = $('#fitness-delay-grid');
  if (grid) grid.addEventListener('input', () => commitFitnessDelays(false));
  const form = $('#fitness-delays-form');
  if (form) form.addEventListener('submit', saveFitnessDelays);
}

/** 键盘事件 -> Electron accelerator 的键名（和主进程 normalizeAccelerator 认的是同一套写法） */
function accelKeyFromEvent(ev) {
  const code = String(ev.code || '');
  let m = code.match(/^Key([A-Z])$/); if (m) return m[1];
  m = code.match(/^Digit([0-9])$/); if (m) return m[1];
  m = code.match(/^Numpad([0-9])$/); if (m) return 'num' + m[1];
  if (/^F([1-9]|1\d|2[0-4])$/.test(code)) return code;
  const named = {
    Space: 'Space', Tab: 'Tab', Enter: 'Return', NumpadEnter: 'Return',
    Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert',
    Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
    ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
    PrintScreen: 'PrintScreen', CapsLock: 'Capslock', NumLock: 'Numlock', ScrollLock: 'Scrolllock',
    Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Semicolon: ';', Quote: "'",
    BracketLeft: '[', BracketRight: ']', Backquote: '`', Minus: '-', Equal: '=',
  };
  return named[code] || '';
}

/** 一次按键事件 -> 加速键字符串（不带修饰键也允许绑，主进程只给建议、不拦） */
function accelFromEvent(ev) {
  const parts = [];
  if (ev.ctrlKey) parts.push('Control');
  if (ev.altKey) parts.push('Alt');
  if (ev.shiftKey) parts.push('Shift');
  if (ev.metaKey) parts.push('Super');
  const key = accelKeyFromEvent(ev);
  if (!key) return '';
  return [...parts, key].join('+');
}

/**
 * 一次按键事件 -> 截图键的写法（`Control+Shift+KeyP`）。
 * 和 accelFromEvent 的区别：这里主键用的是 DOM 的 `e.code` 原文（KeyP / PrintScreen / F12），
 * 因为主进程的按键助手是按虚拟键码发的，认的就是这一套（见 src/auto-shot.js）。
 * 修饰键顺序固定 Control -> Alt -> Shift -> Super，和主进程 normalizeKeyCombo 保持一致。
 */
function shotComboFromEvent(ev, code) {
  const parts = [];
  if (ev.ctrlKey) parts.push('Control');
  if (ev.altKey) parts.push('Alt');
  if (ev.shiftKey) parts.push('Shift');
  if (ev.metaKey) parts.push('Super');
  parts.push(code);
  return parts.join('+');
}

/**
 * 全局快捷键的「按下按键捕获」：点按钮 -> 按下想用的组合键（记 Ctrl/Alt/Shift/Super + 主键），
 * 捕获到立刻写进输入框并生效（设置页没有保存按钮，主进程会重新注册并把结果广播回来）。
 *
 * OCR 查价和自动截图开关共用这一份 —— 两个键的交互完全一样，复制一份迟早会改漏一处。
 * @param {string} btnSel 捕获按钮选择器
 * @param {string} inputSel 存放加速键的输入框选择器
 */
function wireAccelCapture(btnSel, inputSel, onCaptured) {
  const input = $(inputSel);
  const btn = $(btnSel);
  if (!input || !btn) return;
  // **输入框不许吃输入法**（用户 2026-12-07）：这些框只用来"显示"键名，不是给人打字的。
  // 一旦它成为可编辑焦点，中文输入法就会启动，字母键全被拿去做候选词 ——
  // 捕获按钮看着像坏了（按了没反应），而且候选框还会飘在界面上。
  // 所以：设成只读 + 一聚焦就立刻 blur（彻底断掉 IME 的目标）。
  input.readOnly = true;
  input.setAttribute('inputmode', 'none');
  input.setAttribute('autocomplete', 'off');
  input.addEventListener('focus', () => { try { input.blur(); } catch {} });
  // 只按了修饰键：继续等主键（顺手把"还差一个键"写在按钮上）
  const MOD_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'OS', 'ContextMenu']);
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    const onKey = (ev) => {
      // 输入法组字中的按键一律不要：这时 ev.key 是 'Process'、keyCode 是 229，
      // 抓出来的键名是空的（用户 2026-12-07）。
      if (ev.isComposing || ev.keyCode === 229) {
        btn.textContent = '输入法正开着，按 Shift 切到英文再按…（Esc 取消）';
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.key === 'Escape') { finish(); return; }
      if (MOD_KEYS.has(ev.key) || /^(Control|Shift|Alt|Meta|OS)/.test(ev.code || '')) {
        btn.textContent = '再按一个普通键…（Esc 取消）';
        return;
      }
      const accel = accelFromEvent(ev);
      if (!accel) return;
      input.value = accel;
      finish();
      if (onCaptured) onCaptured(accel);   // 自定义通道（大地图要顺带重注册快捷键）
      else applyControlNow(inputSel); // 捕获到的组合立刻生效（主进程会重新注册并回报结果）
    };
    const finish = () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousedown', onMouse, true);
      btn.textContent = '按下按键捕获';
    };
    // 鼠标键（用户 2026-12-07）：中键 / 侧键也能绑。
    // 左键右键不给绑 —— 那是游戏和界面的常用操作，绑上去等于"点一下就触发"。
    // DOM 的 button：0=左 1=中 2=右 3=后退(侧键1) 4=前进(侧键2)
    const onMouse = (ev) => {
      const name = ev.button === 1 ? 'MouseMiddle'
        : ev.button === 3 ? 'Mouse4'
          : ev.button === 4 ? 'Mouse5' : '';
      if (!name) return;
      ev.preventDefault();
      ev.stopPropagation();
      input.value = name;
      finish();
      if (onCaptured) onCaptured(name);
      else applyControlNow(inputSel);
    };
    btn.textContent = '按下按键/侧键…（Esc 取消）';
    // **挂在 document 捕获阶段，而不是 input 上**（用户 2026-12-07）：
    // 焦点一旦落在输入框里，输入法就会抢键；挂 document 就不需要它获得焦点。
    document.addEventListener('keydown', onKey, true);
    // 同理：侧键按在窗口任何地方都能抓到（不用精确点进输入框）
    document.addEventListener('mousedown', onMouse, true);
  });
}

/**
 * 配置里的"其它楼层的标记"策略。
 * 老存档只有 showAllMarkers（true/false），没有 offFloorStyle —— 这里兜住。
 */
function offFloorOf(cfg) {
  const v = cfg && cfg.offFloorStyle;
  if (v === 'ghost' || v === 'hide' || v === 'all') return v;
  return cfg && cfg.showAllMarkers === false ? 'hide' : 'all';
}

/** 两个控件（勾选框 + 下拉框）都对齐到视图当前的真实策略，避免显示互相打架 */
function syncOffFloorControls() {
  const style = view.offFloorStyle || 'all';
  const sel = $('#set-offfloor');
  if (sel) sel.value = style;
}

/** 从表单读房间配置（供"加入房间"/保存用） */
function roomFormPatch() {
  return {
    enabled: $('#set-room-enabled').checked,
    url: $('#set-room-url').value.trim(),
    port: Number($('#set-room-port').value) || 8787,
    roomId: $('#set-room-id').value.trim(),
    pass: $('#set-room-pass').value,
    nick: $('#set-room-nick').value.trim(),
    sharePos: $('#set-room-pos').checked,
    shareAnno: $('#set-room-anno').checked,
    shareQuests: $('#set-room-quests').checked,
  };
}

/**
 * 提示行对齐到真实状态。
 * state.roomHintManual 里那句话（探活结果/表单校验）只在"状态没变且没过期"时保留，
 * 其余情况一律以房间状态为准 —— 这样提示行永远不会停在某个过时的中间态上。
 */
function applyRoomHint(room) {
  const el = $('#room-hint');
  if (!el) return;
  const st = (room && room.status) || 'off';
  const manual = state.roomHintManual;
  if (manual && manual.status === st && Date.now() < manual.until) {
    el.textContent = manual.text;
    el.className = manual.cls;
    return;
  }
  if (state.roomHintTimer) {
    clearTimeout(state.roomHintTimer);
    state.roomHintTimer = null;
  }
  state.roomHintManual = null;
  const d = roomHintFor(room);
  el.textContent = d ? d.text : '';
  el.className = d ? d.cls : 'room-hint';
}

/**
 * 手动写一句提示（"正在探测…"/探活结果/表单校验）。
 * ttl 到了就自动让位给当前状态 —— 提示行绝不会被一句话永久占住。
 */
function setRoomHint(text, cls, ttl = 8000) {
  if (state.roomHintTimer) {
    clearTimeout(state.roomHintTimer);
    state.roomHintTimer = null;
  }
  if (!text) {
    state.roomHintManual = null;
    applyRoomHint(state.room);
    return;
  }
  const st = (state.room && state.room.status) || 'off';
  state.roomHintManual = { text, cls: cls || 'room-hint', status: st, until: Date.now() + ttl };
  const el = $('#room-hint');
  el.textContent = text;
  el.className = state.roomHintManual.cls;
  state.roomHintTimer = setTimeout(() => {
    state.roomHintTimer = null;
    state.roomHintManual = null;
    applyRoomHint(state.room);
  }, ttl);
}

/**
 * 房间状态显示（顶栏胶囊 + 设置卡片里的状态标签）。
 * 顶栏那个位置原来挂的是"纯本地"徽标：没联机时干脆不显示，联机了才出现。
 */
function renderRoomStatus(room) {
  const chip = $('#room-chip');
  const label = $('#room-state');
  const st = (room && room.status) || 'off';
  const peers = room && Array.isArray(room.peers) ? room.peers.length : 0;
  const cfgOn = !!(state.cfg && state.cfg.room && state.cfg.room.enabled);
  let text = '未联机';
  let cls = 'off';
  if (st === 'connecting') { text = '连接中…'; cls = 'connecting'; }
  else if (st === 'reconnecting') { text = `重连中…(${room.attempts || 1})`; cls = 'connecting'; }
  else if (st === 'online') { text = `房间 ${peers + 1} 人`; cls = 'online'; }
  else if (st === 'error') { text = '连接失败'; cls = 'error'; }

  chip.textContent = st === 'online' ? `在线 · ${peers + 1} 人` : text;
  chip.className = `room-chip ${cls === 'off' ? 'hidden' : cls}`;
  chip.title = st === 'error' && room && room.error ? `房间错误：${room.error}` : '房间联机状态（点击打开设置）';
  if (label) {
    label.textContent = cfgOn ? text : '未联机';
    label.className = `room-state ${cls}`;
    if (room && room.error && st === 'error') label.textContent = `连接失败：${room.error}`;
  }
  applyRoomHint(room);
}

// ---------------------------------------------------------------------------
// 设置面板：改动**即时生效**（没有「保存 / 取消」按钮）
//
// 设计：控件 -> 配置字段只有一张表（renderer/common/settings-live.js#LIVE_FIELDS），
// 每个控件在 liveEventFor() 说的事件上把值写进配置，主进程 config:set 会立刻落盘并广播，
// 所以雷达/主地图当场就变。滑块这类高频控件按 60ms 领头节流，免得一次拖动写上百次磁盘。
// 「文本框 / 数字框」用 change（回车或失焦）而不是 input：目录每敲一个字就重启日志监听
// 会把"进图自动切图"搞坏（见 main.js#syncWatchers 的注释）。
// ---------------------------------------------------------------------------

/** 深合并一份配置补丁（room/autoShot 这类子对象不能整体替换掉） */
function mergeSettings(base, patch) {
  const out = { ...(base || {}) };
  for (const [k, v] of Object.entries(patch || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v)
      ? { ...((base && typeof base[k] === 'object' && base[k]) || {}), ...v }
      : v;
  }
  return out;
}

/**
 * 别的窗口改了「图例」相关的设置，这个窗口要跟着变（用户 2026-12-01：大地图的图例与主界面不同步）。
 *
 * 为什么会不同步：图例的三个开关（markerToggles / labelToggles / markerGroupScales）
 * 以前**只有"自己点"这一条路**会落到 view 上 —— 初始化时从 api.getConfig() 读一次，
 * 之后用户点图例就本地生效 + api.setConfig 上报。主进程广播回来的 config 里明明带着这三个字段，
 * 但 applyState 从来不去用它们，于是：
 *   在大地图里关掉「任务标记」→ 大地图自己关了、也存盘了，
 *   主窗口（以及下次重开的另一个窗口）还挂着旧状态 —— 看着就是"图例不同步"。
 *
 * 这里按值比对，只有真的不一样才动 view + 重画图例（广播很频繁，不能每次都重建 DOM）。
 */
function syncLegendFromConfig(cfg) {
  if (!cfg) return;
  const cur = state.cfg || {};
  const same = (a, b) => JSON.stringify(a || {}) === JSON.stringify(b || {});
  let dirty = false;
  if (cfg.markerToggles && !same(cfg.markerToggles, cur.markerToggles)) {
    state.cfg = { ...cur, markerToggles: cfg.markerToggles };
    view.setMarkerToggles(cfg.markerToggles);
    dirty = true;
  }
  if (cfg.labelToggles && !same(cfg.labelToggles, cur.labelToggles)) {
    state.cfg = { ...state.cfg, labelToggles: cfg.labelToggles };
    view.setLabelToggles(cfg.labelToggles);
    dirty = true;
  }
  if (cfg.markerGroupScales && !same(cfg.markerGroupScales, cur.markerGroupScales)) {
    state.cfg = { ...state.cfg, markerGroupScales: cfg.markerGroupScales };
    view.setMarkerGroupScales(cfg.markerGroupScales);
    dirty = true;
  }
  // 目标物品 + 图例折叠状态（用户 2026-12-09）：别的窗口/主进程改了配置要跟着变
  if (Array.isArray(cfg.wantedItems) && !same(cfg.wantedItems, cur.wantedItems)) {
    state.cfg = { ...state.cfg, wantedItems: cfg.wantedItems, wantedItem: null };
    view.setWantedItems(wantedList());
    dirty = true;
  }
  if (Array.isArray(cfg.legendCollapsed) && !same(cfg.legendCollapsed, cur.legendCollapsed)) {
    state.cfg = { ...state.cfg, legendCollapsed: cfg.legendCollapsed };
    hydrateLegendCollapsed(cfg.legendCollapsed);
    dirty = true;
  }
  if (dirty) renderLegend();
}

/** 配置变了要立刻反映到主界面上（视图、顶栏按钮、任务面板） */
function applyPatchToViews(patch) {
  if (!patch) return;
  // 其它楼层的标记：下拉框（offFloorStyle）是主，勾选框（showAllMarkers）是它的两个极端取值。
  // 两个都改时以下拉框为准（同一次补丁里 applyControlNow 只带其中一个，不会打架）。
  if ('offFloorStyle' in patch) {
    view.setOffFloorStyle(offFloorOf(state.cfg));
    syncOffFloorControls();
  } else if ('showAllMarkers' in patch) {
    view.setShowAllHeights(!!patch.showAllMarkers);
    syncOffFloorControls();
  }
  if ('autoZoom' in patch) applyAutoZoom(patch.autoZoom !== false);
  if ('mapOpacity' in patch) view.setMapOpacity(patch.mapOpacity);
  if ('markerScale' in patch) view.setMarkerScale(patch.markerScale);
  if ('markerGroupScales' in patch) view.setMarkerGroupScales(patch.markerGroupScales);
  if ('markerMinSize' in patch || 'markerMaxSize' in patch) {
    view.setMarkerSizeLimits(
      patch.markerMinSize != null ? patch.markerMinSize : undefined,
      patch.markerMaxSize != null ? patch.markerMaxSize : undefined
    );
  }
  if ('labelScale' in patch) view.setLabelScale(patch.labelScale);
  // 雷达上那个「人居中」按钮改的是同一份配置：设置页开着就把勾选框同步过来，
  // 否则两边显示不一致（用户 2026-11-15）。
  if ('miniAutoCenter' in patch && $('#set-mini-auto-center')) {
    $('#set-mini-auto-center').checked = patch.miniAutoCenter !== false;
  }
  if ('markerLabelScale' in patch) view.setMarkerLabelScale(patch.markerLabelScale);
  if ('labelToggles' in patch) view.setLabelToggles(patch.labelToggles);
  if ('rotateWithHeading' in patch) {
    // 永久正北：即使主进程推来 rotateWithHeading: true（老配置/别的窗口改的），也不旋转
    view.setViewMode({ rotate: false });
    $('#btn-rotate')?.classList.add('active');
  }
  if ('miniRadar' in patch && $('#set-mini-radar')) {
    $('#set-mini-radar').checked = patch.miniRadar !== false;
    applyMiniSettingsDisabled();
  }
  if ('miniVisible' in patch) {
    state.miniEnabled = !!patch.miniVisible;
    $('#btn-mini').classList.toggle('active', !!patch.miniVisible);
  }
  if (patch.quests) {
    quest.ui = { ...quest.ui, ...patch.quests };
    if (patch.quests.opacity != null) view.setQuestOpacity(Number(quest.ui.opacity) || 0.18);
    if ('taskColors' in patch.quests) { syncQuestLayer(); syncQuestColorStrips(); }
    saveQuestCfg();
  }
}

/** 把某个控件当前的值应用下去（滑块拖动、开关点击、选完目录、按下按键捕获都走这里） */
function applyControlNow(sel) {
  const field = fieldOf(sel);
  const el = $(sel);
  if (!field || !el) return null;
  const value = readLiveValue(field, el);
  // 任务那一组是"整份写回"（quest.ui 里还有勾选/筛选状态），不走 config:set 的增量补丁
  if (field.path.startsWith('quests.')) {
    const key = field.path.slice('quests.'.length);
    quest.ui[key] = value;
    if (key === 'opacity') view.setQuestOpacity(Number(value) || 0.18);
    if (key === 'taskColors') { syncQuestLayer(); syncQuestColorStrips(); }
    saveQuestCfg();
    state.cfg = mergeSettings(state.cfg, setPath({}, field.path, value));
    return value;
  }
  const patch = patchFor(field, el);
  state.cfg = mergeSettings(state.cfg, patch);
  applyPatchToViews(patch);
  api.setConfig(patch).catch(() => {});
  if (sel === '#set-logs') {
    // 路径可能填错/填了个空目录：立刻在目录后面标出来
    updateLogsDirBadge();
    // **换目录 = 换了一套日志**：之前"这个转生问过了"的账要作废，否则新目录里
    // 一模一样的转生时间会被 `prestigeDismissed` 直接 skip 掉，用户永远等不到弹窗
    // （用户 2026-12-02：「更换新目录，应该也要自动重新检测转生」）。
    prestigeDismissed.clear();
    quest.resetSeen.clear();
    // 重新检测转生：主进程收到 config:set 会重扫日志，这里 3.5s 后再问一次，正好等它扫完。
    checkPrestigeOnStartup();
  }
  return value;
}

// 滑块：60ms 领头节流（在途最多一个，触发时读的是最新值）
const liveTimers = new Map();
function scheduleLive(sel, immediate) {
  if (immediate) return applyControlNow(sel);
  if (liveTimers.has(sel)) return;
  liveTimers.set(sel, setTimeout(() => {
    liveTimers.delete(sel);
    applyControlNow(sel);
  }, 60));
  return null;
}

/** 滑块右边那个当前值（实时生效时最需要"我到底调到了多少"） */
function updateRangeVal(el) {
  const b = el.nextElementSibling;
  if (b && b.classList.contains('range-val')) b.textContent = el.value;
}
function syncRangeVals() {
  for (const el of document.querySelectorAll('#settings-dialog input[type=range]')) updateRangeVal(el);
}

// ---------------------------------------------------------------------------
// 藏身处设施等级（设置页）：OCR 浮窗里的「藏身处」需求只提示还没建到的那一级
// ---------------------------------------------------------------------------
// 设施清单（normalizedName / 中文名 / 最高等级）由主进程给（IPC hideout:facilities）：
// 中文名映射只在 src/hideout-names.js 有一份，渲染层再抄一份迟早对不上。
// 存的是 settings.hideoutLevels = { medstation: 2, ... }，0 / 缺省 = 没建（那一级照常提示）。
const hideoutUi = { list: null, loading: null };

function ensureHideoutFacilities() {
  // 空结果**不缓存**：原来 `if (hideoutUi.list)` 对 [] 也成立，于是主进程第一次读文件失败
  // （Windows 上价格刷新 rename 撞上读取）之后，设置页就永久显示「没加载出来」，
  // 只能重启软件。现在每次重新问主进程，它那边有 30 秒冷却 + 打开设置页强制重载的兜底。
  if (hideoutUi.list && hideoutUi.list.length) return Promise.resolve(hideoutUi.list);
  if (hideoutUi.loading) return hideoutUi.loading;
  hideoutUi.loading = (async () => {
    try {
      const list = await api.hideoutFacilities();
      hideoutUi.list = Array.isArray(list) ? list : [];
    } catch (e) {
      console.warn('藏身处设施清单读取失败', e);
      hideoutUi.list = [];
    } finally {
      hideoutUi.loading = null;   // 别让失败的 Promise 被后续调用复用
    }
    return hideoutUi.list;
  })();
  return hideoutUi.loading;
}

/**
 * 配置里的藏身处等级，**按模式分开**（用户 2026-11-12："…藏身处等级分开处理"）。
 * 形状：settings.hideoutLevelsByMode = { regular: {medstation:2}, pve: {...}, pvps: {...} }。
 * 老存档的 settings.hideoutLevels（不分模式）由主进程在判定出模式后迁移过来。
 */
function hideoutLevelsByModeCfg() {
  const v = state.cfg && state.cfg.hideoutLevelsByMode;
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

/** 当前模式那一份（设置页这些下拉显示/编辑的就是它） */
function hideoutLevelsCfg() {
  const all = hideoutLevelsByModeCfg();
  const one = all[hideoutMode()];
  return one && typeof one === 'object' && !Array.isArray(one) ? one : {};
}

/** 当前进度属于哪个模式（进度还没初始化时退回 state.gameMode） */
function hideoutMode() {
  return normMode(quest.progressMode || state.gameMode);
}

function saveHideoutLevel(key, level) {
  const mode = hideoutMode();
  const all = { ...hideoutLevelsByModeCfg() };
  const next = { ...(all[mode] && typeof all[mode] === 'object' ? all[mode] : {}) };
  if (level > 0) next[key] = level;
  else delete next[key];
  all[mode] = next;
  // 注意：不能用 mergeSettings —— 它对子对象是"合并"，删掉的键会留在里面，
  // 于是"改成未建"永远生效不了。
  // 三个模式必须整份写回去：主进程对 hideoutLevelsByMode 是整体替换。
  state.cfg = { ...(state.cfg || {}), hideoutLevelsByMode: all };
  api.setConfig({ hideoutLevelsByMode: all }).catch(() => {});
}

async function renderHideoutLevels() {
  const box = $('#set-hideout-levels');
  if (!box) return;
  const list = await ensureHideoutFacilities();
  if (!list.length) {
    box.textContent = '藏身处数据没加载出来：读不到 data/market-dump.json。'
      + '等几秒再打开一次设置页（价格刷新会在后台重抓）；一直这样就把软件目录下 data 文件夹里的 market-dump.json 补回来。';
    return;
  }
  const cfg = hideoutLevelsCfg();
  box.innerHTML = '';
  for (const f of list) {
    const row = document.createElement('label');
    row.className = 'hl-row';
    const name = document.createElement('span');
    name.className = 'hl-name';
    name.textContent = f.name;
    name.title = `${f.key} · 最高 Lv${f.maxLevel}`;
    const sel = document.createElement('select');
    sel.dataset.hideout = f.key;
    sel.title = `${f.name}：现在建到第几级（未建 = 那一级的材料照常提示）`;
    for (let lv = 0; lv <= f.maxLevel; lv++) {
      const o = document.createElement('option');
      o.value = String(lv);
      o.textContent = lv ? `Lv${lv}` : '未建';
      sel.appendChild(o);
    }
    sel.value = String(Math.min(f.maxLevel, Math.max(0, Number(cfg[f.key]) || 0)));
    sel.addEventListener('change', () => saveHideoutLevel(f.key, Number(sel.value) || 0));
    row.append(name, sel);
    box.appendChild(row);
  }
}

function bindLiveSettings() {
  for (const el of document.querySelectorAll('#settings-dialog input[type=range]')) {
    if (el.nextElementSibling && el.nextElementSibling.classList.contains('range-val')) continue;
    const b = document.createElement('b');
    b.className = 'range-val';
    el.insertAdjacentElement('afterend', b);
    el.addEventListener('input', () => updateRangeVal(el));
  }
  for (const f of LIVE_FIELDS) {
    const el = $(f.sel);
    if (!el) continue;
    const ev = liveEventFor(el);
    el.addEventListener(ev, () => scheduleLive(f.sel, ev === 'change'));
  }
  // 自检 / CDP 验收用：把"设置页的每个控件都能立刻生效"变成可断言的东西
  window.__settings = {
    fields: LIVE_FIELDS,
    apply: (sel) => applyControlNow(sel),
    control: (sel) => { const el = $(sel); return el ? { type: el.type, tag: el.tagName, event: liveEventFor(el) } : null; },
  };
}

// ---------------------------------------------------------------------------
// 状态应用
// ---------------------------------------------------------------------------
let autoZoom = true;

function applyAutoZoom(v) { autoZoom = v !== false; }

/**
 * 上一次收到的完整主进程状态。
 *
 * 主进程现在只在配置**真的变了**（或这个窗口还没收到过全量）时才在广播里带 `config` ——
 * 位置更新、雷达状态这类高频广播不再重复克隆 20KB 的设置。所以这里必须把上次的
 * `config` 沿用到新 state 上，否则 `s.config.xxx` 全是 undefined，界面会瞬间空掉。
 */
let lastMainState = null;

/**
 * 沙箱崩溃兜底提示（用户 2026-11-26）：走了崩溃兜底（关沙箱）才显示，
 * 说明小地图为什么被切成方形、怎么恢复圆形。
 * **最多弹 2 次**（用户明确要求：别每次崩都弹一遍骚扰人），之后静默。
 */
function maybeShowSandboxBanner(flag) {
  if (!flag) return;
  const el = document.getElementById('sandbox-banner');
  if (!el || !el.classList.contains('hidden')) return;   // 没这元素 / 已经在显示
  let shown = 0;
  try { shown = Number(localStorage.getItem('sandboxBannerShown') || 0) || 0; } catch {}
  if (shown >= 2) return;                                 // 已经弹够两次，不再打扰
  try { localStorage.setItem('sandboxBannerShown', String(shown + 1)); } catch {}
  el.classList.remove('hidden');
}

/**
 * 沙箱问题**未解决**时的那条红色横幅（用户 2026-12-01："假如沙箱依旧报错，在打开软件后出现横幅"）。
 *
 * 跟 maybeShowSandboxBanner 的区别：
 *   - 那条：已经救回来了，只是解释"为什么变成了兼容模式"——可以静默、最多弹 2 次；
 *   - 这条：**没救回来**，用户下一步能不能用全靠他自己动手 —— 必须弹，且必须说清怎么办。
 *
 * 所以这里不设次数上限，只按 code 换文案（code 由主进程 sandboxTrouble() 判定）：
 *   launch-failed-sandbox-on   系统不让我们创建渲染进程，连"关沙箱"都没机会试
 *   sandbox-off-still-fails    沙箱已经关了还是失败 → 沙箱不是根因，方向要换
 */
const SANDBOX_TROUBLE_TEXT = {
  'launch-failed-sandbox-on': {
    title: '渲染进程被系统拦住了（沙箱仍未生效）',
    body: '程序还没能关掉沙箱来启动渲染进程，说明是系统层面在阻止创建进程，不是显卡问题。',
    how: '下一步：把本程序整个文件夹（含 <code>resources</code>）加入杀毒软件 / 安全卫士的白名单，'
      + '然后重启本程序；若装了组策略或"应用控制"，同样需要放行。',
  },
  'sandbox-off-still-fails': {
    title: '已关闭沙箱，但启动仍然失败',
    body: '这说明问题不在沙箱，而在更深一层（显卡驱动、系统组件或被安全软件拦截）。'
      + '程序已尝试清缓存和切换软件渲染。',
    how: '下一步：点「打开诊断」把最新的文件夹发给开发者；'
      + '也可以更新显卡驱动后，删除 <code>Aquamap_data\\no-sandbox.flag</code> 和 '
      + '<code>gpu-crash.flag</code> 再启动，让程序重新用正常模式试一次。',
  },
};

function showSandboxTroubleBanner(trouble) {
  const el = document.getElementById('sandbox-trouble-banner');
  if (!el) return;
  if (!trouble) { el.classList.add('hidden'); return; }   // 问题已解决：收起来
  const t = SANDBOX_TROUBLE_TEXT[trouble.code] || {
    title: '沙箱问题仍未解决',
    body: '程序多次尝试自动恢复都没成功。',
    how: '下一步：点「打开诊断」把最新的文件夹发给开发者。',
  };
  const title = document.getElementById('sb-trouble-title');
  const body = document.getElementById('sb-trouble-body');
  const how = document.getElementById('sb-trouble-how');
  if (title) title.textContent = t.title;
  // body/how 里有 <code> 标签，所以走 innerHTML；内容全部来自本文件的常量，不含用户数据
  if (body) body.innerHTML = t.body;
  if (how) how.innerHTML = t.how;
  el.classList.remove('hidden');
  try { console.warn('[sandbox] 横幅：' + trouble.code + ' stage=' + (trouble.stage || '?')
    + ' failures=' + (trouble.failures || 0)); } catch {}
}

// ---------------------------------------------------------------------------
// 更新（用户 2026-12-01）
//
// 这里**只负责显示**：判断"有没有新版、能不能装、为什么失败"全部由主进程做，
// 渲染层不重复一遍逻辑 —— 否则两边一旦不同步，用户看到的就是"说有新版但按钮点了没反应"。
//
// 状态来自两处：
//   1. api.getUpdateState() —— 打开设置页时拉一次（设置页可能在任何时刻打开）
//   2. api.onUpdateState()  —— 主进程主动推（下载进度、检查结果、安装中）
// 两条路写同一个 renderUpdateState()，所以不会打架。
// ---------------------------------------------------------------------------
const UPDATE_ERROR_TEXT = {
  'check-failed': '检查失败，可能是网络问题（不影响使用，稍后再试）',
  'no-asset': '新版本已发布，但没找到对应的 zip 包，请点「打开发布页」手动下载',
  'download-failed': '下载失败，请检查网络后重试',
  'sha256-mismatch': '下载的文件校验不通过（可能被网络设备改过），已丢弃，请重试',
  'nothing-to-download': '还没有查到可下载的新版本，先点「检查更新」',
  'not-downloaded': '更新包还没下载好',
  'dev-mode': '开发模式下不能自动替换，请用打包版验证',
  busy: '正在忙（上一个更新操作还没结束），稍等一下',
  'apply-failed': '自动替换失败，请点「打开发布页」手动下载',
  // 补丁和当前安装对不上（用户改过程序目录 / 跨版本）：已自动切到全量，再点一次下载即可
  'patch-rejected': '增量包和当前版本对不上，没有改动任何文件。已改走全量包，请再点一次「下载并安装」',
};

function fmtMB(n) {
  const v = Number(n) || 0;
  if (!v) return '';
  return v >= 1048576 ? `${(v / 1048576).toFixed(1)}MB` : `${Math.max(1, Math.round(v / 1024))}KB`;
}

function renderUpdateState(u) {
  if (!u) return;
  state.update = u;
  const cur = $('#upd-current');
  if (cur) cur.textContent = u.current ? `当前版本 v${u.current}` : '当前版本 -';

  const btnCheck = $('#upd-check');
  const btnDl = $('#upd-download');
  const btnPage = $('#upd-page');
  const st = $('#upd-status');
  const notes = $('#upd-notes');

  // 检查按钮：检查/下载/安装期间都别让人重复点（会互相打断）
  if (btnCheck) {
    btnCheck.disabled = !!(u.checking || u.downloading || u.applying);
    btnCheck.textContent = u.checking ? '检查中…' : '检查更新';
  }
  // 「下载并安装」只在真的有包时出现 —— 平时藏起来，别给用户一个永远点不动的按钮
  if (btnDl) {
    btnDl.hidden = !(u.latest && (u.ready || (!u.downloading && !u.applying)));
    btnDl.disabled = !!(u.downloading || u.applying || u.checking);
    if (u.applying) btnDl.textContent = '正在重启…';
    else if (u.downloading) {
      const p = u.progress && u.progress.total ? Math.floor((u.progress.got / u.progress.total) * 100) : null;
      btnDl.textContent = p == null ? '下载中…' : `下载中 ${p}%`;
    } else if (u.ready) btnDl.textContent = '重启并安装';
    else btnDl.textContent = '下载并安装';
  }
  if (btnPage) btnPage.disabled = false;

  // 状态行：按"最该说的一句话"排序 —— 出错 > 正在做事 > 结果
  if (st) {
    let text = '';
    let cls = 'hint';
    if (u.error && UPDATE_ERROR_TEXT[u.error]) {
      text = UPDATE_ERROR_TEXT[u.error];
      cls = 'hint warn';
    } else if (u.applying) {
      text = '正在替换文件，程序会自动重启…';
      cls = 'hint ok';
    } else if (u.downloading) {
      const p = u.progress || {};
      text = p.total
        ? `正在下载 ${fmtMB(p.got)} / ${fmtMB(p.total)}`
        : `正在下载 ${fmtMB(p.got)}`;
    } else if (u.ready) {
      text = u.isPatch
        ? `增量补丁（v${u.patchFrom} → v${u.latest}）已下载并校验通过，点「重启并安装」即可`
        : '更新包已下载并校验通过，点「重启并安装」即可';
      cls = 'hint ok';
    } else if (u.latest) {
      // 详细说明放在下面的 #upd-notes（这一排是横条，塞长句子会把控件挤没）
      text = `发现新版本 v${u.latest}，下载方式见下方`;
      cls = 'hint ok';
    } else if (u.lastResult === 'no-update') {
      text = '已经是最新版本';
      cls = 'hint ok';
    } else if (u.lastResult === 'error') {
      text = u.error ? (UPDATE_ERROR_TEXT[u.error] || `检查失败：${u.error}`) : '这次没查到（网络问题），不影响使用';
      cls = 'hint warn';
    } else {
      text = u.enabled === false
        ? '自动检查已关闭。点「检查更新」可以手动查一次（会联网）'
        : '启动时会自动检查（6 小时内不重复请求）';
    }
    st.textContent = text;
    st.className = cls;
  }
  // 更新说明：有新版才显示，太长就在框里滚。
  // 用户 2026-12-01 要求：检测到更新就把"去发布页下对应更新包 / 版本距离太远下全量 /
  // 保留 Aquamap_data"说清楚 —— 自动更新只覆盖紧邻上一版，跨版本必须手工下全量。
  if (notes) {
    const txt = String(u.notes || '').trim();
    const guide = u.latest
      ? '请去发布页下载对应的更新包；版本距离太远则下载新版本压缩包。\n'
        + '解压覆盖到原目录，保留 Aquamap_data —— 配置 / 标注 / 任务进度都在里面。'
      : '';
    notes.textContent = guide ? (txt ? guide + '\n\n' + txt : guide) : txt;
    notes.hidden = !(guide || txt);
  }
}

async function refreshUpdateState() {
  try {
    const u = await api.getUpdateState();
    renderUpdateState(u);
  } catch {}
}

/**
 * 点「下载并安装」/「重启并安装」：同一个按钮两段语义，按当前状态决定走哪条。
 * 分开做是因为"下载完自动装"会让用户在毫不知情的情况下重启 —— 必须他自己点。
 */
async function onUpdateDownloadClick() {
  const u = state.update || {};
  if (u.ready) {
    // 装之前再说一次：程序会关掉再起来，游戏里正在用的定位会中断
    const ok = confirm('现在重启并安装更新？\n程序会关闭并自动重新打开，正在显示的地图会重新加载。');
    if (!ok) return;
    try { await api.applyUpdate(); } catch (e) { alert(`安装失败：${(e && e.message) || e}`); }
    return;
  }
  try {
    const r = await api.downloadUpdate();
    if (r && r.state) renderUpdateState(r.state);
    if (r && !r.ok) {
      // 状态行已经写了原因，这里不再弹框打断
    }
  } catch (e) {
    alert(`下载失败：${(e && e.message) || e}`);
  }
}

async function applyMainState(s) {
  if (!s) return;
  // 暂时不弹（用户 2026-11-26）：提示条先关掉，小地图切方形的逻辑保留。
  // 想恢复：把下面这行取消注释即可（函数和 DOM/CSS 都还在）。
  // maybeShowSandboxBanner(s.sandboxFallback);
  // 沙箱问题**没救回来**时单独弹一条红色的（用户 2026-12-01）。
  // 跟上面那条不同：那条是"已经好了，解释一下"；这条是"没好，你得动手"。
  if (s.sandboxTrouble !== undefined) showSandboxTroubleBanner(s.sandboxTrouble);
  if (s.config === undefined) {
    // 增量广播：补回上次的 config
    if (lastMainState && lastMainState.config) s = { ...s, config: lastMainState.config };
    else {
      // 极端情况（窗口刚重载、主进程还没发过全量）：主动要一次，别让界面空着
      try { s = { ...s, config: await api.getConfig() }; } catch { s = { ...s, config: {} }; }
    }
  }
  lastMainState = s;
  // 主进程把选错的日志目录纠正了（选了游戏安装根目录 -> 自动下钻到它的 Logs\）：
  // 输入框要换成真实路径，否则用户以为软件没听他选的（用户 2026-12-02）。
  if (s.logsPathCorrected) {
    const to = s.logsPathCorrected.to || '';
    state.cfg = mergeSettings(state.cfg || {}, { logsPath: to });
    const el = $('#set-logs');
    if (el) el.value = to;
    updateLogsDirBadge();
    if (to) storyToast('游戏日志目录已自动改成：' + to);
  }
  // 识物被禁用时按 F3（用户 2026-11-26）：错误音 + 顶部横幅，别让用户对着转圈干等
  if (s.ocrDisabledAt && s.ocrDisabledAt !== lastOcrDisabledAt) {
    lastOcrDisabledAt = s.ocrDisabledAt;
    if (!state.cfg || state.cfg.sound !== false) beep('error');
    const banner = document.getElementById('ocr-disabled-banner');
    if (banner) {
      banner.classList.remove('hidden');
      clearTimeout(banner._hideTimer);
      banner._hideTimer = setTimeout(() => banner.classList.add('hidden'), 5000);
    }
  }
  // 底图模式：'tiles' = 卫星图，其余 = 抽象图（用户 2026-11-24）
  view.renderMode = (s.config && s.config.mapRenderMode === 'tiles') ? 'tiles' : 'svg';
  syncRenderModeSwitch();
  // 别的窗口（大地图 / 雷达）改过图例开关：跟着同步，别各显示一套（用户 2026-12-01）
  syncLegendFromConfig(s.config);
  // 雷达窗口里那个「居中」按钮改的是同一份配置（api.setConfig({miniAutoCenter})）。
  // 主进程广播新 config 时，把设置页的勾同步过来 —— 否则两边永远对不上
  // （用户 2026-11-23："小地图的人居中与设置中跟随人物不同步"）。
  // 小地图显示器选择（用户 2026-11-26）：列表变了才重建，避免每秒重排 DOM
  if (Array.isArray(s.displays) && $('#set-mini-display')) {
    const sel = $('#set-mini-display');
    const sig = s.displays.map((d) => d.id).join(',');
    if (sel.dataset.sig !== sig) {
      sel.dataset.sig = sig;
      sel.innerHTML = '<option value="">跟随窗口位置（默认）</option>' + s.displays.map((d) =>
        `<option value="${d.id}">${d.label}${d.primary ? '（主屏）' : ''} ${d.w}×${d.h}</option>`).join('');
    }
    sel.value = s.config && s.config.miniDisplayId != null ? String(s.config.miniDisplayId) : '';
  }
  // 软件缩放倍率：顶栏 + 设置页两个选择器一起同步（用户 2026-11-26）
  // 值不在选项里（老配置存过 1.75/2）就退回 100%，避免下拉框空白
  if (s.config && $('#set-ui-scale')) {
    const el = $('#set-ui-scale');
    el.value = String(s.config.uiScale || 1);
    if (!el.value) el.value = '1';
  }
  if (s.config && $('#set-mini-auto-center')) {
    $('#set-mini-auto-center').checked = s.config.miniAutoCenter !== false;
  }
  // 标点：从主进程 state 回灌（程序重启 / 别的窗口改过）。值没变就别重绘覆盖层。
  const remotePin = s.rightPin || null;
  const curPin = view.rightPin;
  const samePin = rightPinSignature(remotePin) === rightPinSignature(curPin);
  if (!samePin) {
    applyingRemotePin = true;
    try { view.setRightPin(remotePin); } finally { applyingRemotePin = false; }
  }
  const wantedId = s.mapId;

  // 0a) 战局提示音：主进程按日志判定（开始匹配 / 匹配到了 / 进图倒计时最后几秒）。
  // 截图定位、队友位置、换图都没有提示音 —— 这里只认主进程广播的 raidAlert。
  if (s.raidAlert && s.raidAlert.at && s.raidAlert.at !== state.lastAlertAt) {
    state.lastAlertAt = s.raidAlert.at;
    // 只响"刚刚发生"的：窗口重载/应用启动时拿到的历史状态不该突然来一声
    if (Date.now() - s.raidAlert.at < 5000 && state.cfg.sound !== false) beep(s.raidAlert.kind);
  }

  // 0a-2) 三狗提醒（用户 2026-11-22，仅 PVE）：主进程判完广播过来，这里响一声 + 弹窗。
  // **必须放在 applyMainState 里** —— 它是状态推送的唯一入口；放进 applyPatchToViews
  // 只有"用户改设置"时才会走到（第一版就是这么写错的，主进程日志都打了、界面没反应）。
  if (s.goonAlert && s.goonAlert.at && s.goonAlert.at !== goonShownAt) {
    goonShownAt = s.goonAlert.at;
    try { sessionStorage.setItem('goonShownAt', String(goonShownAt)); } catch {}
    // 大地图窗口只用来看整张图，不弹三狗提醒（用户报每次开大地图都弹一遍）；
    // 但 goonShownAt 照记，这样主界面/别的窗口不会再为同一条 at 弹。
    if (!BIGMAP) showGoonAlert(s.goonAlert);
  }
  // 0) 房间状态与队友（顶栏胶囊 + 地图上的队友标记 + 右侧"房间成员"图例）
  const statusNow = s.room ? s.room.status : null;
  const justOnline = statusNow === 'online' && state.roomStatusPrev !== 'online';
  // 先按"此刻谁在房间里"过滤共享内容：离场队友的标注/勾选不再画到图上，
  // 也一起从任务面板的「谁勾选」与图例统计里消失（他回来时同一份数据立刻又能显示）。
  // 不做这一步的后果就是用户报的那条："人退出房间了，标注还挂在图上，右边却没他的图例"。
  state.room = pruneRoomToOnline(s.room);
  state.roomStatusPrev = statusNow;
  renderRoomStatus(state.room);
  applyRoomView(state.room);

  // 0b) 定时自动截图的真实状态（设置页提示行 + 状态栏）
  if (s.autoShotStatus !== undefined) state.autoShotStatus = s.autoShotStatus;
  renderAutoShot();

  // 0c) 本机服务端（设置页「启动服务端」的状态行）：主进程推过来就直接画，
  // 不用等下一次 2 秒轮询 —— 点完按钮立刻能看到结果。
  // 设置页没开就不碰 DOM（状态每 200ms 推一次，没必要白写节点）
  if (s.server !== undefined) {
    state.server = s.server;
    const dlg = $('#settings-dialog');
    if (dlg && dlg.open) renderServerState(s.server);
  }
  // 0c) OCR 查价快捷键的注册结果（改了键、或者键被别人占用都靠它反映到设置页）
  if (s.ocrHotkey !== undefined) state.ocrHotkey = s.ocrHotkey;
  renderOcrHotkey();
  // 0c) 自动截图开关的快捷键（同一套：注册结果 + 提示行）
  if (s.autoShotHotkey !== undefined) state.autoShotHotkey = s.autoShotHotkey;
  renderAutoShotHotkey();
  // 小地图开关快捷键
  if (s.miniHotkey !== undefined) state.miniHotkey = s.miniHotkey;
  renderMiniHotkey();
  // 自动健身宏快捷键（关闭时主进程会注销，提示行要说明"已关闭"）
  if (s.fitnessMacroHotkey !== undefined) state.fitnessMacroHotkey = s.fitnessMacroHotkey;
  if (s.config && s.config.fitnessMacroEnabled !== undefined) {
    state.cfg = mergeSettings(state.cfg, { fitnessMacroEnabled: !!s.config.fitnessMacroEnabled });
    const dlg = $('#settings-dialog');
    const box = $('#set-fitness-enabled');
    if (dlg && dlg.open && box) box.checked = !!s.config.fitnessMacroEnabled;
  }
  renderFitnessHotkey();
  // 开关被快捷键改了：设置页开着就把勾对齐 —— 否则界面上"勾着"其实没开、
  // "没勾"其实在跑，用户只会觉得快捷键时灵时不灵。
  if (s.config && s.config.autoShot) {
    const on = !!s.config.autoShot.enabled;
    state.cfg = mergeSettings(state.cfg, { autoShot: { enabled: on } });
    const dlg = $('#settings-dialog');
    const box = $('#set-autoshot');
    if (dlg && dlg.open && box) box.checked = on;
  }
  // 截图键改了（设置页捕获 / 手动输入）：说明文案立刻跟着换，别等下次开设置页
  renderShotKeyHints(s.config && s.config.autoShot ? s.config.autoShot.key : undefined);
  // 刚连上（含重连、渲染层重载后重新挂上）：把当前这张图上我画过的标注补发一遍。
  // 补发必须由渲染层做 —— 它手里才是实时的标注列表：主进程那份要等 600ms 防抖才收到，
  // 正好在这窗口里进房的话，那一笔就永远传不出去（此前就是这么漏的）。
  if (justOnline) pushMyAnnosToRoom();

  // 1) 地图切换
  if (wantedId && (!state.detail || state.detail.id !== wantedId)) {
    try {
      const entry = state.maps.find((m) => m.id === wantedId) || null;
      // 同一张图可能同时有两次状态推送（换图广播 + 手动 selectMap），两次都去加载的话
      // 后完成的那次 setMap 会把视口重置成"整图适配" —— 正好把「在地图上查看」刚聚焦好的
      // 视野抢走（表现就是"跨图跳转没反应，同图跳转正常"）。所以按 id 合并成一次加载。
      if (!mapLoadInFlight || mapLoadInFlight.id !== wantedId) {
        const p = loadMapDetail(entry, s.mapKey);
        mapLoadInFlight = { id: wantedId, promise: p };
        p.then(() => { if (mapLoadInFlight && mapLoadInFlight.promise === p) mapLoadInFlight = null; },
          () => { if (mapLoadInFlight && mapLoadInFlight.promise === p) mapLoadInFlight = null; });
      }
      const resolved = await mapLoadInFlight.promise;
      if (resolved) {
        state.detail = resolved;
        // 换图了：上张图的闸坐标画到新图上就是一条乱线（坐标空间不同）
        view.clearSwitchLink();
        $('#empty-hint').classList.remove('show');
        const sel = $('#map-select');
        if (sel.value !== entry?.id) sel.value = entry?.id || '';
        renderFloorPicker();
        renderLegend(); // 立交桥的图例里会多一行「室内地名」，切图时必须重画
      }
    } catch (e) { console.error('map load failed', e); }
  } else if (!wantedId && state.maps.length) {
    $('#empty-hint').classList.add('show');
  }
  // 1b) 资料库跳转过来的目标点：图装好了才聚焦（否则 focusWorld 拿不到投影）
  applyPendingFocus();
  // 1b2) 钥匙卡片跨图"切到下一处"：同样等图装好，再把卡片重开在那把锁上
  applyPendingKeyCard();
  // 1c) 剧情步骤的落点：同上，图装好了才能 unproject
  applyPendingStoryPin();

  // 2) 玩家位置（切图期间也能更新）
  if (s.position && s.quaternion) {
    const prev = view.player;
    const isNewPos = !prev || Math.abs(prev.x - s.position.x) > 0.001 || Math.abs(prev.z - s.position.z) > 0.001;
    // 「新的一次定位」以主进程 positionAt 为准：每处理一张新截图都会刷新它，
    // 所以站着没动、坐标一样也算（和雷达共用同一套判定）。
    const nextPosAt = (s.positionAt != null && Number.isFinite(Number(s.positionAt))) ? Number(s.positionAt) : null;
    const isNewLocationEvent = isNewLocation(lastPosAt, nextPosAt, prev, s.position, true);
    if (nextPosAt != null) lastPosAt = nextPosAt;
    view.setPlayer(s.position, s.quaternion);
    view.setTrail(s.trail);
    // 自动居中开着时，拖动地图只是临时往旁边看；新的一次定位必须把跟随接回来，
    // 否则界面显示「自动居中」开着、实际拖动一次之后就永远不再跟随（用户报的）。
    // 标注模式例外：正在画的时候地图不能被定位拽走。
    if (isNewLocationEvent && !view.drawMode) {
      view.setViewMode({ follow: true });
    }
    // 最近撤离点指引（迷路核心）
    const near = view.highlightNearestExtract(s.position.x, s.position.z);
    $('#st-exfil').textContent = near ? `最近撤离: ${near.label} · ${Math.round(near.meters)}米` : '最近撤离: -';
    if (isNewPos && autoZoom && !view.userZoomed) {
      // 定位自动缩放：以玩家为中心显示约 130m 跨度
      // 用户手动调过这张图的倍率（或这张图有记录）时让路 —— 否则每次定位都覆盖他的设定，
      // 表现就是"调好的倍率一走动就没了，重启也没恢复"。
      const proj = view.getProjection();
      if (proj) {
        const p = proj.project(s.position.x, s.position.z);
        const probe = proj.project(s.position.x + 65, s.position.z);
        const probeZ = proj.project(s.position.x, s.position.z + 65);
        const perMeterX = Math.hypot(probe.x - p.x, probe.y - p.y) / 65;
        const perMeterZ = Math.hypot(probeZ.x - p.x, probeZ.y - p.y) / 65 || perMeterX;
        const perMeter = Math.max(perMeterX, perMeterZ);
        const w = $('#map-root').getBoundingClientRect().width || 1200;
        if (perMeter > 0.0001) {
          view.view.scale = Math.min(60, Math.max(0.01, (w / 130) / perMeter));
          view.setViewport({ ...view.getViewport() });
        }
      }
    }
  } else if (view.player) {
    // 新一局（进图日志清空了位置）：抹掉上一局的玩家点与轨迹，撤离指引也复位
    view.clearPlayer();
    $('#st-exfil').textContent = '最近撤离: -';
    lastPosAt = null; // 下一张截图是新一轮的「第一次定位」
  }

  // 3) 楼层（默认"自动"：按玩家高度自己切；手动选过就一直是那个层，直到你说自动）
  if (s.floor && state.cfg.autoFloor !== false) view.setFloor(s.floor);
  syncFloorPicker();
  renderFloorStatus();

  // 4) 状态栏
  if (state.detail) {
    $('#st-map').textContent = `地图: ${state.detail.name}`;
    $('#st-source').textContent = `识别: ${s.lastMapSource === 'logs' ? '游戏日志'
      : s.lastMapSource === 'manual' ? '手动'
      : s.lastMapSource === 'startup' ? '上次打开' : '-'}`;
    const bosses = (state.detail.bosses || []).slice(0, 3).map((b) => `${b.boss?.name}${b.spawnChance ? ` ${Math.round(b.spawnChance * 100)}%` : ''}`).join(' / ');
    $('#st-boss').textContent = bosses ? `Boss: ${bosses}` : 'Boss: -';
  }
  const modeEl = $('#st-mode');
  // 游戏模式要落进 state：设置里"当前生效"那行、任务卡"需求物资市值"（按 OFF 偏移取价）
  // 读的都是 state.gameMode。以前只在这里用参数 s.gameMode 画状态栏、没回写，
  // 结果那两处永远是 undefined —— 设置里那行是空的，任务卡的市值一律按 PVP 价算。
  if (s.gameMode !== undefined) {
    const prevMode = state.gameMode;
    state.gameMode = s.gameMode;
    // 换模式 = 换一整套任务进度（勾选 / 已完成 / 不想做/失败）和藏身处等级：
    // 三套模式是三份独立存档（用户 2026-11-12："PVP/PVE/PVPS 的任务和藏身处等级分开处理"）。
    // 只换集合不够 —— 地图上的任务点、图例计数、底栏「本图要带」都得跟着重画。
    if (normMode(prevMode) !== normMode(s.gameMode)) applyQuestMode(normMode(s.gameMode));
  }
  if (s.gameModeSource !== undefined) state.gameModeSource = s.gameModeSource;
  if (s.gameModeDetail !== undefined) state.gameModeDetail = s.gameModeDetail;
  // 同一个「清空任务进度」只处理一次（用户 2026-12-01：提示不消失）。
  // 主进程那边已经把它改成一次性字段了，这里再按 mode@时间戳 去重兜底 ——
  // 被重放的话每来一次推送就清一遍进度、弹一遍提示，界面看着像卡住了。
  if (s.questReset) {
    const r = s.questReset;
    const key = `${normMode(r.mode)}@${Number(r.at) || 0}`;
    if (!quest.resetSeen.has(key)) {
      quest.resetSeen.add(key);
      resetQuestProgress(r);
    }
  }
  if (s.questLogProgress !== undefined) applyQuestLogProgress(s.questLogProgress);
  if (modeEl) {
    const mode = s.gameMode || 'pve';
    const srcTxt = s.gameModeSource === 'logs' ? '日志' : s.gameModeSource === 'config' ? '锁定' : '默认';
    modeEl.textContent = `模式: ${modeLabel(mode)}（${srcTxt}）`;
    const d = s.gameModeDetail;
    modeEl.title = '跳蚤价格按此模式显示（设置里可锁定：PVP / PVE / PVP 赛季）'
      + (d ? `\n日志：Session mode = ${d.sessionMode || '（没读到）'}，网关 = ${d.gateway || '（没读到）'}` : '');
  }
  // 设置页开着时，「当前生效」那行要跟着变（点模式按钮 / 日志判定变了都立刻看得到）。
  // 设置页没开就别碰 DOM —— 这个广播可能每 2 秒来一次。
  if (s.gameMode !== undefined || s.gameModeSource !== undefined) {
    const dlg = $('#settings-dialog');
    if (dlg && dlg.open) renderGameModeNow();
  }
  const lw = s.logWatcherStatus, sw = s.shotWatcherStatus;
  const logEl = $('#st-log'), shotEl = $('#st-shot');
  if (lw) {
    // no-session 直接摆英文状态码等于没说：用户看到「日志: no-session」只会更懵。
    // 这是"自动截图/自动切图全都不动"的根因，必须说人话（用户 2026-12-02）。
    const txt = lw.state === 'watching' ? (lw.session || '监听中')
      : lw.state === 'no-session' ? '没读到会话（目录选错？）'
        : lw.state;
    logEl.textContent = `日志: ${txt}`;
    logEl.className = lw.state === 'watching' ? 'ok' : 'bad';
    logEl.title = lw.state === 'no-session'
      ? '这个目录里没有任何 log_* 会话目录：自动截图 / 自动切图 / 进图提示都不会工作。'
        + '日志目录要选到 ...\\Escape from Tarkov\\Logs 这一层。'
      : (lw.root || '');
  }
  if (sw) {
    shotEl.textContent = `截图: ${sw.state === 'watching' ? '监听中' : sw.state}`;
    shotEl.className = sw.state === 'watching' ? 'ok' : 'err';
  }

  // 5) 小地图雷达真实状态（进程侧的健康检查结果），避免"按钮显示开着但其实窗口已经没了"
  if (s.miniStatus) {
    const ms = s.miniStatus;
    const running = ms.enabled && ms.alive && ms.visible && !ms.crashed;
    // 设置页那个"启用小地图雷达"复选框也必须跟着真实状态走：
    // 顶栏按钮点开雷达时只改了主进程的 settings，渲染层这份 cfg 是旧的，
    // 不记一份真的就会出现"雷达开着、设置里却是没勾"（用户以为勾选逻辑坏了）
    state.miniEnabled = !!ms.enabled;
    const btn = $('#btn-mini');
    btn.classList.toggle('active', !!ms.enabled);
    btn.title = ms.enabled
      ? (running ? '小地图雷达运行中（点击关闭）' : '小地图雷达异常，点击恢复')
      : '显示/隐藏圆形小地图';
    if (ms.enabled && !running) {
      btn.classList.add('warn');
      console.warn('[mini] 状态异常，主进程看门狗会自动重建：', JSON.stringify(ms));
    } else {
      btn.classList.remove('warn');
    }
    // 快捷键调过大小：设置页开着就把滑块跟着挪（否则滑块写着 300、实际是 380）
    const dlg = $('#settings-dialog');
    const sizeEl = $('#set-mini-size');
    if (dlg && dlg.open && sizeEl && ms.bounds) sizeEl.value = String(ms.bounds.width);
  }

  // 6) 地图变了 -> 任务侧边栏跟着切到"本图"（勾选状态与跨图保留无关，不动）
  const mapId = state.detail ? state.detail.id : null;
  if (mapId !== quest.lastMapId) refreshQuests();
}

function onPlayerSettled(pos, heading) {
  $('#st-pos').textContent = pos ? `位置: ${pos.x.toFixed(1)}, ${pos.y.toFixed(1)}, ${pos.z.toFixed(1)}` : '位置: -';
  $('#st-heading').textContent = heading ? `朝向: ${Math.round(heading.yawDeg)}°` : '朝向: -';
  renderFloorStatus();
}
/**
 * maps-dump.json 只加载一次（6MB 的文件每次切图都 fetch+parse，会反复分配几十 MB 临时对象，
 * 塔科夫本身吃内存，这种抖动没必要）。
 * 失败时把缓存清掉，下次切图还能重试。
 */
let mapsDumpPromise = null;
function loadMapsDump() {
  if (!mapsDumpPromise) {
    mapsDumpPromise = fetch('http://app.localhost/data/maps-dump.json')
      .then((r) => r.json())
      .catch((e) => { mapsDumpPromise = null; throw e; });
  }
  return mapsDumpPromise;
}

async function loadMapDetail(entry, mapKey, opts = {}) {
  try {
    const json = await loadMapsDump();
    const detail = json.maps.map((m) => m.detail).find((d) => d.id === entry?.id)
      || json.maps.map((m) => m.detail).find((d) => d.key === mapKey);
    if (!detail) { $('#empty-hint').classList.add('show'); return null; }
    let svgText = null;
    if (detail.svgPath) {
      const file = detail.svgPath.split('/').pop();
      try { svgText = await (await fetch(`http://app.localhost/data/maps/${file}`)).text(); } catch (e) { console.warn('SVG 缺失', file, e); }
    }
    // 没有 SVG 的图（实验室/迷宫/破冰船）用本地瓦片当底图；有没有下过由主进程扫盘告诉我们
    const meta = entry || state.maps.find((m) => m.key === detail.key) || null;
    // keepView：卫星图 ↔ 抽象图是同图换底图，保留当前缩放与平移（用户 2026-12-09）
    await view.setMap(detail, svgText, { tileDirs: meta?.tiles || null, keepView: !!opts.keepView });
    // 地图真画出来了：撤掉"正在加载…"兜底（用户 2026-11-25 的黑屏保护）
    const bootHint = document.getElementById('boot-hint');
    if (bootHint) bootHint.classList.add('hidden');
    // 底图真正换完再刷新「卫星图/抽象图」按钮：state 广播时 state.detail 还是上一张图，
    // 早刷就会"慢一拍"（用户 2026-11-24 报的：切到实验室按钮还在）。
    // 这张图实际有哪些底图，在这里就确定了（不必等 state.maps 到位）
    state.renderAvail = {
      svg: !!svgText,
      tiles: !!(meta && meta.tiles && Object.keys(meta.tiles).length),
    };
    syncRenderModeSwitch();
    // 楼层选择器 + 「卫星图只有一层」提示，在这里统一刷（用户 2026-11-25）：
    // 以前只有"切地图"那条路径刷，切换卫星图/抽象图走的是同一个 loadMapDetail 却没有
    // 回调刷新，所以提示永远不出现。
    renderFloorPicker();
    // 换图就把上一张图的剧情图钉清掉：它存的是世界坐标，留在新图上会指到莫名其妙的地方
    view.clearStoryPin();
    // 换图后上一次手动选的层未必存在（海关的 3 层到灯塔就没有）—— 没有就回"自动"
    if (view.floor !== 'auto' && !(view.floors || []).some((l) => l.key === view.floor)) view.setFloor('auto');
    // 手动标注也按地图分开注入（换图不会串味）
    const annos = anno.store[detail.id] || [];
    view.setAnnotations(annos);
    // 房间同步的基准 = 这张图"当前已有的"标注：之后新增/删除都是相对它算 diff
    anno.sent = { mapId: detail.id, byId: new Map(annos.filter((s) => s && s.id).map((s) => [s.id, s])) };
    return detail;
  } catch (e) {
    console.error('loadMapDetail failed', e);
    return null;
  }
}

/**
 * 楼层下拉。楼层清单由 MapView 统一算好（view.floors）—— SVG 底图按 svgLayer、
 * 瓦片底图按图层名，两边共用一份 key，避免选下去找不到对应图层。
 *
 * 为什么是下拉框而不是一排按钮：破冰船有 16 层甲板（原站按船体分段各一张瓦片图），
 * 铺成按钮能把顶栏撑成两行。只有一层时整块收起来，没得选就别占地方。
 */
/** 楼层的显示名：破冰船那种英文甲板名给中文，其余原样（映射表在 common/floor-names.js） */

function renderFloorPicker() {
  const wrap = $('#floor-picker');
  const sel = $('#floor-select');
  const hint = $('#floor-hint');
  const layers = view.floors || [];
  // 楼层选择器**永不消失**（用户 2026-11-25：「不要再让楼层选择消失了」）：
  // 只有一层时也照常显示，只是没得选（下拉禁用、显示当前层名）。
  wrap.classList.remove('hidden');
  if (layers.length <= 1) {
    const only = layers[0];
    sel.disabled = true;
    sel.innerHTML = only
      ? `<option value="${escapeHtml(only.key)}">${escapeHtml(floorLabel(only.name))}</option>`
      : '<option value="auto">自动</option>';
  } else {
    sel.disabled = false;
    sel.innerHTML =
      '<option value="auto">自动（按你所在高度）</option>' +
      layers.map((l) => `<option value="${escapeHtml(l.key)}" title="${escapeHtml(l.title || l.name)}">${escapeHtml(floorLabel(l.name))}</option>`).join('');
    syncFloorPicker();
  }
  // 卫星图只有一层、但抽象图其实有多层（立交桥/海岸线：瓦片源只做了地面层）：
  // 在「卫星图/抽象图」按钮左边给条说明（用户 2026-11-25）。
  if (hint) {
    const d = view.detail || state.detail || {};
    const svgLayerCount = 1 + ((d.layers || []).length);
    if (view.tiles && layers.length === 1 && svgLayerCount > 1) {
      hint.textContent = (d.name || '这张图') + '卫星图只有一层';
      hint.classList.remove('hidden');
    } else {
      hint.classList.add('hidden');
      hint.textContent = '';
    }
  }
  renderBigmapHead();
}

/**
 * 大地图头部（用户 2026-11-23）：**当前地图名放大** + 楼层按钮。
 *
 * 顶栏在大地图里是藏起来的，所以地图名和楼层选择得在这儿另给一份。
 * 楼层按钮直接复用 pickFloor()（和顶栏下拉框同一条路：渲染层立刻生效 + 上报主进程），
 * 否则手动选的层会被下一次状态广播按回 'auto'。
 */
function renderBigmapHead() {
  if (!BIGMAP) return;
  const nameEl = $('#bigmap-name');
  const floorsEl = $('#bigmap-floors');
  if (!nameEl || !floorsEl) return;

  const detail = state.detail || view.detail;
  nameEl.textContent = (detail && detail.name) || '';

  const layers = view.floors || [];
  if (layers.length <= 1) {
    // 只有一层也照常显示（用户 2026-11-25：不要让楼层选择消失），禁用即可
    const only = layers[0];
    floorsEl.innerHTML = '<button type="button" disabled>' + escapeHtml(only ? floorLabel(only.name) : '自动') + '</button>';
    return;
  }
  const cur = view.floor && view.floor !== 'auto' ? view.floor : 'auto';
  const btn = (key, label) => '<button type="button" data-floor="' + escapeHtml(key) + '"' + (key === cur ? ' class="active"' : '') + '>' + escapeHtml(label) + '</button>';
  floorsEl.innerHTML = btn('auto', '自动') + layers.map((l) => btn(l.key, floorLabel(l.name))).join('');
  for (const b of floorsEl.querySelectorAll('button')) {
    b.addEventListener('click', () => {
      pickFloor(b.getAttribute('data-floor'));
      renderBigmapHead();   // 立刻换高亮，不等下一次广播
    });
  }
}

// ---------------------------------------------------------------------------
// 立交桥的「室内地名」（商场店名）单独一行图例
// ---------------------------------------------------------------------------

/**
 * 当前是不是立交桥（detail.key 是稳定的，别按显示名猜）。
 *
 * 立交桥 77 条地名里 63 条是商场店铺（IDEA / Goshan / OLI / Mantis…），叠在一起把地图糊住；
 * 剩下 14 条是户外（车库 A~D、发电站、破墙、坡道、货物集装箱区），这些要留着。
 * 渲染层按高度把它们拆成两组（map-view.js 的 isUpperLabel），**只有立交桥**在图例里
 * 多给一行「室内地名」来单独关它 —— 其它图（工厂/实验室的楼上房间名）保持原样一行「地名」。
 *
 * 开关状态走 cfg.markerToggles.labelUpper，和图例里其它勾选框同一条通道：
 * 落盘、雷达同步、重绘全都是现成的，不用新增配置项。
 */
function isInterchangeMap() {
  return /interchange/i.test(String((state.detail && state.detail.key) || ''));
}

/** 把下拉框对齐到当前楼层（'auto' 或某个图层 key） */
function syncFloorPicker() {
  const sel = $('#floor-select');
  if (!sel || !sel.options.length) return;
  const want = view.floor && view.floor !== 'auto' ? view.floor : 'auto';
  sel.value = [...sel.options].some((o) => o.value === want) ? want : 'auto';
  renderBigmapHead();   // 楼层变了（换图/自动切层/别处选了层）头部高亮跟着走
}

/** 状态栏的楼层文案（手动选层后立刻刷新，不用等下一次状态广播） */
function renderFloorStatus() {
  $('#st-floor').textContent = `楼层: ${view.floor === 'auto' ? '自动' : view.floor}`;
}

/** 用户在下拉框里选了一层：渲染层立刻生效，同时告诉主进程 */
function pickFloor(value) {
  view.setFloor(value);
  renderFloorStatus();
  // 必须上报主进程：否则下一次状态广播（位置更新 / 配置变更 / 房间事件）会把 floor
  // 按回它那份旧值（一直是 'auto'），表现为"手动选的层马上自己跳回自动"
  api.setFloor(value);
}

// ---------------------------------------------------------------------------
// 标记信息卡片
// ---------------------------------------------------------------------------
function showInfoCard(m, preInfo) {
  const card = $('#info-card');
  // 上一张卡画的闸连线先撤掉：这次点的可能不是它（闸连线在下面按 m.switchTo 设）
  view.clearSwitchLink();
  // 点到某个图标 → 自动切到它所在的楼层（用户 2026-12-09：「点击某个图标，就转换到该图标的楼层」）。
  // 线索优先级在 view.floorKeyForMarker 里：m.layer → m.floor → m.y 按层高反查。
  // BOSS 刷新范围（2026-12-08「点击boss区域，应该自动跳转到对应层数」）走同一套。
  // 已经是那一层就不动（尤其 floor==='auto' 且自动算出来正好是这层时，别把"自动"改成手选）。
  const markerFloor = view.floorKeyForMarker(m);
  if (markerFloor && view.resolvedFloorKey() !== markerFloor) pickFloor(markerFloor);
  // BOSS 刷新范围是"面"：可能跨好几层（破冰船一片范围对应几张瓦片），
  // 只按点判不出来，交给 floorKeyForArea 用 areaLayerNames 反查 layer/楼层。
  if (!markerFloor && isBossAreaGroup(m.group)) {
    const areaFloor = view.floorKeyForArea(m);
    if (areaFloor) pickFloor(areaFloor);
  }
  // 撤离点 → 闸 的黄色虚线（用户 2026-11-16："点击需要拉闸的撤离点图标时……
  // 将撤离点和闸之间加一个连线，黄色的虚线就行"）。只有人工表里登记过的撤离点
  // 才带 switchTo，其余标记这里是空操作。跨图不画（表本身就是按图分的）。
  if (m && m.switchTo) {
    view.setSwitchLink({ from: { x: m.x, z: m.z }, to: m.switchTo, label: m.switchLabel || '' });
  } else if (m && Array.isArray(m.extractTo) && m.extractTo.length) {
    // 反过来：点的是**闸**，画到它能开的撤离点（用户 2026-11-16："点闸不会显示线"）。
    // 一个闸通常只开一个撤离点，多开的时候几条一起画。
    view.setSwitchLink({
      from: { x: m.x, z: m.z },
      to: m.extractTo.map((e) => ({ x: e.x, z: e.z })),
      label: m.condition || '',
    });
  }
  const pos = view.player;
  const dist = pos ? Math.hypot(m.x - pos.x, m.z - pos.z) : null;
  let extra = '';
  // 可收集玩偶刷新点：列出这个点战利品池里可能出现的玩偶 + 游戏物品图标。
  // 这是概率刷新，不是必出 —— 文案要说清楚，别让人白跑一趟。
  if (m.doll) {
    const d = m.doll;
    const items = d.items || [];
    const icons = items.filter((it) => it.id).map((it) =>
      `<figure title="${escapeHtml(it.name)}"><img src="http://app.localhost/data/item-icons/${encodeURIComponent(it.id)}-icon.webp" alt="${escapeHtml(it.name)}" loading="lazy"><figcaption>${escapeHtml(it.name)}</figcaption></figure>`).join('');
    // 站点实拍图（2026-12-10）：eftarkov 每个玩偶刷新点都带一张 infoImg 实拍，
    // 由 fetch-doll-spawns.js 下载到 data/doll-spawn-images/。和物品图标分两排，别混在一起。
    const shots = (d.images || []).map((f, i) =>
      `<figure><img src="http://app.localhost/data/doll-spawn-images/${encodeURIComponent(f)}" alt="${escapeHtml(d.desc || '玩偶刷新点')} 实拍 ${i + 1}" loading="lazy"><figcaption>刷新点实拍 ${i + 1}</figcaption></figure>`).join('');
    extra = `
      <div class="row"><b>玩偶刷新点</b> · 可能出现 ${items.length} 种玩偶</div>
      <div class="row desc">${escapeHtml(d.desc || '散落物资点 · 概率刷新，不保证每局都在')}</div>
      ${icons ? `<div class="key-shots key-shots--icons">${icons}</div>` : ''}
      ${shots ? `<div class="key-shots">${shots}</div>` : ''}`;
  } else if (m.loose) {
    // 散落物资（用户 2026-12-09：「点击某位置散落物资可显示刷新物品」）：
    // 这一格战利品池里的物品**全列出来**，不截断 —— 一个点能刷 40 多种也照列，
    // 卡片本身 overflow-y: auto 会滚（用户 2026-12-09：别报个数敷衍，全部列出）。
    // 同样强调概率刷新，别让人以为必出。
    const items = (m.loose.items || []).filter((it) => it && it.id);
    const icons = items.map((it) =>
      `<figure title="${escapeHtml(it.name)}${it.cat ? ` · ${escapeHtml(it.cat)}` : ''}"><img src="http://app.localhost/data/item-icons/${encodeURIComponent(it.id)}-icon.webp" alt="${escapeHtml(it.name)}" loading="lazy"><figcaption>${escapeHtml(it.name)}</figcaption></figure>`).join('');
    const catList = [...new Set(items.map((it) => it.cat).filter(Boolean))].join('、');
    extra = `
      <div class="row"><b>散落物资</b> · 这里可能刷 ${items.length} 种物品${catList ? `（${escapeHtml(catList)}）` : ''}</div>
      <div class="row desc">杂项/配件类散落点 · 概率刷新，不保证每局都在</div>
      ${icons ? `<div class="key-shots key-shots--icons">${icons}</div>` : ''}`;
  } else if (m.spawn) {
    // 钥匙「100% 刷新点」（用户 2026-12-09）：数据来自 eftarkov「钥匙刷新点」分类，
    // 描述原文写着"三个刷点，每一局百分百刷新在其中一个地方"，所以这里是必刷（不是概率），
    // 但具体落在哪个点看局。实拍图直接进卡片（用户：「把图片记得加进信息窗口去哦」）。
    const sp = m.spawn;
    const floorZh = (f) => {
      const s = String(f == null ? '' : f).trim();
      const under = s.match(/^-(\d+)$/);
      if (under) return `地下${under[1]}层`;
      return /^\d+$/.test(s) ? `${s}层` : s;
    };
    const imgs = (sp.images || []).map((f, i) =>
      `<figure><img src="http://app.localhost/data/key-spawn-images/${encodeURIComponent(f)}" alt="${escapeHtml(sp.title || '刷新点')} 实拍 ${i + 1}" loading="lazy"><figcaption>刷新点实拍 ${i + 1}</figcaption></figure>`).join('');
    extra = `
      <div class="row"><b>钥匙刷新点</b> · ${escapeHtml(sp.key || sp.title || '')}</div>
      <div class="row desc">${escapeHtml(sp.desc || '每局必刷，具体落在哪个点看这一局')}</div>
      ${(sp.floorLayer || sp.floor)
        // 破冰船那种「层号对不上底图」的图，优先显示英文层名对应的中文（医务室/健身房/舰桥）
        ? `<div class="row">楼层: ${escapeHtml(sp.floorLayer ? floorLabel(sp.floorLayer) : floorZh(sp.floor))}</div>`
        : ''}
      ${imgs ? `<div class="key-shots">${imgs}</div>` : ''}`;
  }
  card.innerHTML = `
    <button class="close" id="info-close">×</button>
    <h4>${escapeHtml(m.shortLabel || m.label)}</h4>
    ${m.keyId ? '' : `<div class="row">类型: ${groupLabel(m.group)}</div>`}
    ${(m.condition || m.isRandomExtract) ? `<div class="row"><b>撤离条件</b>：
      ${m.isRandomExtract ? '<span class="tag-random" title="不保证每局都能用">随机</span>' : ''}
      ${escapeHtml(m.condition || '不保证每局可用（随机撤离点）')}</div>` : ''}
    ${m.floorText ? `<div class="row">楼层: ${escapeHtml(m.floorText)}${m.offFloor ? '<span class="muted"> · 不在当前楼层</span>' : ''}</div>` : ''}
    ${(m.coKeys && m.coKeys.length > 1)
      ? `<div class="row"><b>同位置共 ${m.coKeys.length} 把钥匙</b>：`
        + escapeHtml(m.coKeys.map((k) => k.name).join('、')) + '</div>'
      : ''}
    <div class="row">坐标: ${m.x.toFixed(1)}, ${m.y ? m.y.toFixed(1) : '-'}, ${m.z.toFixed(1)}</div>
    ${dist != null ? `<div class="row">距你: ${dist.toFixed(0)} 米</div>` : ''}
    ${extra}
    ${m.keyId ? '<div id="key-acq" class="key-acq"><div class="row muted">正在查这把钥匙的获取方式…</div></div>' : ''}
    ${m.keyId ? '' : `<div class="row">${escapeHtml(m.label)}</div>`}`;
  card.classList.remove('hidden');
  card.querySelector('#info-close').addEventListener('click', () => {
    card.classList.add('hidden');
  });
  // 钥匙锁：异步补「怎么获得 / 本图哪儿能捡到」（用户要求点钥匙图标就能看到获取位置）
  // preInfo：「切到下一处用途」时卡片是重画的，keyInfo 结果直接带过来，免得闪一下"正在查…"
  if (m.keyId) fillKeyAcq(card, m, preInfo);
}

// ---------------------------------------------------------------------------
// 钥匙锁的信息卡：获取方式 + 地图内刷新点
// ---------------------------------------------------------------------------
// 用户要求（原话）："钥匙的获取位置，点击地图上的钥匙图标，就应该能在左上角出来的信息窗口
// 里面看到；还有：如果是地图内搜的，也要找到位置，不能不写。"
//
// 所以这里做两件事：
//   ① 商人出售 / 跳蚤价 / 交换配方 —— 主进程 keyInfo() 算好，卡片里只负责排版；
//   ② 散落刷新点（maps-dump 的 lootLoose）—— 给出坐标，点一下把地图对准那个位置。
//
// 数据里**确实没有**精确点位的（上游 `lootLoose` 只收录"散落在图上"的，容器里的不带物品信息），
// 这一节就整个不画 —— 不再写"它在容器里随机刷"+ 报本图容器数量 + 给颗"标出容器"的按钮。
// 用户原话（2026-11-11）："这个容器内摸出来太蠢了，打开图例的功能也很蠢，去了"。
// 宁可不写，也不拿一堆和"这把钥匙在哪"无关的数字糊弄人。
let keyAcqSeq = 0;

async function fillKeyAcq(card, m, preInfo) {
  const box = card.querySelector('#key-acq');
  if (!box) return;
  const token = String(++keyAcqSeq);
  card.dataset.keyToken = token;
  let info = preInfo || null;
  if (!info) {
    try { info = await api.keyInfo(m.keyId); } catch { info = null; }
  }
  // 用户已经点了别的标记：结果丢掉，否则会出现"名字是 A、获取方式是 B"的错位
  if (!box.isConnected || card.dataset.keyToken !== token) return;
  // **渲染炸了也必须给个结果**（用户 2026-12-02："一直显示正在查这把钥匙的获取方式…"）：
  // 这个函数是 async 且调用处没有 await，里面抛异常就变成 unhandledrejection，
  // 占位文案会永远留在卡片上 —— 看着像卡死，而且一点线索都没有。宁可写清"渲染失败"。
  let html = '';
  try {
    html = keyAcqHtml(info, m);
  } catch (e) {
    console.error('[key-acq] 渲染失败', e);
    html = '<div class="row muted">获取方式渲染失败：' + escapeHtml((e && e.message) || String(e)) + '</div>';
  }
  box.innerHTML = html;
  // 标题兜底：锁标记的 label 来自 maps-dump 的 `key.name`，而上游**有时直接给 id**
  // （实测灯塔 328.6, 6.0, 487.2 那扇门，key.name 就是 `6a8d581fe74010bf70069d83`）。
  // keyInfo 拿到 economy 的真名后，把标题里的纯 id 换掉 —— 否则卡片顶上就是一串十六进制。
  {
    const h4 = card.querySelector('h4');
    const cur = h4 ? String(h4.textContent || '').trim() : '';
    // 标题可能是纯 id（上游把 key.name 写成 id），也可能是占位「钥匙」（map-view 里挡掉的）
    const idLike = /^[0-9a-f]{16,}$/i.test(cur) || cur === '钥匙';
    if (h4 && info && info.name && idLike) h4.textContent = info.name;
  }
  for (const btn of box.querySelectorAll('button[data-open-library]')) {
    btn.addEventListener('click', () => {
      const keyId = btn.getAttribute('data-open-library');
      // 带上名字：落到钥匙页 + 选中 + 搜索框填上（和 OCR 浮窗的「搜」一致）
      const keyName = btn.getAttribute('data-open-name') || '';
      if (!keyId || !api.openLibrary) return;
      api.openLibrary(keyName ? { tab: 'keys', id: keyId, q: keyName } : { tab: 'keys', id: keyId });
    });
  }
  for (const btn of box.querySelectorAll('button[data-spot-map]')) {
    btn.addEventListener('click', () => {
      const mapId = btn.getAttribute('data-spot-map');
      const x = Number(btn.getAttribute('data-spot-x'));
      const z = Number(btn.getAttribute('data-spot-z'));
      if (!Number.isFinite(x) || !Number.isFinite(z)) return;
      if (!mapId || (state.detail && state.detail.id === mapId)) focusWorld(x, z);
      else if (api.gotoMap) api.gotoMap({ id: mapId, x, z });
    });
  }
  // 「用途」那行的箭头：一处一处往下切（见 jumpToUsage）
  const nextBtn = box.querySelector('button[data-use-next]');
  if (nextBtn) {
    nextBtn.addEventListener('click', () => {
      const list = Array.isArray(info && info.usage) ? info.usage : [];
      if (list.length < 2) return;
      const at = Number(nextBtn.getAttribute('data-use-next'));
      const next = Number.isFinite(at) ? (at + 1) % list.length : 0;
      jumpToUsage(list, next, info, m);
    });
  }
}

// ---------------------------------------------------------------------------
// 「用途」行：多门/多图时给个箭头，一处一处切过去
// ---------------------------------------------------------------------------
// 用户原话（2026-11-11）："如果钥匙有多个用途，可以加一个箭头，切换到下一个地点"。
//
// 用法条目（info.usage）是**平铺的锁点**，主进程已按"地图名 -> 锁类型 -> 坐标"排好序，
// 所以"下一处"就是数组下一格，绕到尾巴再回到第 0 格。当前在第几处不存状态，而是
// 每次渲染时按坐标反推 —— 卡片会被重画（同图重画 / 跨图重开），存索引反而会错位。

/** 这一条用途写成人话："实验室（其他图） · 门 · 123.4, 56.7" */
function useWhereText(u, curId) {
  if (!u) return '—';
  const name = curId && u.mapId !== curId ? `${u.mapName || '未知地图'}（其他图）` : (u.mapName || '未知地图');
  const parts = [name];
  if (u.lockTypeText) parts.push(u.lockTypeText);
  if (Number.isFinite(u.x) && Number.isFinite(u.z)) parts.push(`${fmtNum(u.x)}, ${fmtNum(u.z)}`);
  return parts.join(' · ');
}

/**
 * 当前这扇门对应 usage 里的第几条。
 *
 * 先按"同图 + 坐标最近"找（2 米内算同一扇门）；找不到就退到本图第一条；
 * 本图一条都没有（比如点的是被 trustTrunkLock 过滤掉的车尾箱锁）就从第 0 条起。
 */
function currentUseIndex(usage, curId, m) {
  const x = Number(m && m.x);
  const z = Number(m && m.z);
  if (Number.isFinite(x) && Number.isFinite(z)) {
    let best = -1, bestD = Infinity;
    for (let i = 0; i < usage.length; i++) {
      const u = usage[i];
      if (!u || u.mapId !== curId) continue;
      const d = Math.hypot(Number(u.x) - x, Number(u.z) - z);
      if (Number.isFinite(d) && d < bestD) { bestD = d; best = i; }
    }
    if (best >= 0 && bestD <= 2) return best;
  }
  const firstHere = usage.findIndex((u) => u && u.mapId === curId);
  return firstHere >= 0 ? firstHere : 0;
}

/**
 * 跳到「用途」里的第 idx 处。
 *
 * ① 同图 focusWorld；跨图 api.gotoMap（主进程会切图 + 聚焦，卡片由 applyPendingKeyCard 重开）；
 * ② 卡片重画成那一处锁的完整信息 —— 坐标/楼层得跟着走，不能留在上一扇门上；
 * ③ 重画时把 keyInfo 结果直接传过去，不闪"正在查这把钥匙的获取方式…"。
 */
function jumpToUsage(list, idx, info, from) {
  const u = list[idx];
  if (!u) return;
  const x = Number(u.x);
  const z = Number(u.z);
  if (!Number.isFinite(x) || !Number.isFinite(z)) return;
  const curId = state.detail && state.detail.id;
  const keyId = from && from.keyId;
  const keyName = (info && info.name) || '';
  if (!curId || u.mapId === curId) {
    // 真实标记带着 y / 锁类型；查不到（比如那扇门被图层关了）就拼一个最小标记兜底
    const marker = (view.lockMarkerAt && view.lockMarkerAt(keyId, x, z)) || {
      group: 'lock', keyId, x, y: null, z,
      label: `钥匙锁: ${keyName}`, shortLabel: keyName || '钥匙锁', lockType: u.lockType || 'door',
    };
    focusWorld(x, z);
    showInfoCard(marker, info);
    return;
  }
  // 跨图：图还没装好，先把"要在哪把锁上重开卡片"记下来
  pendingKeyCard = { mapId: u.mapId, keyId, x, z, name: keyName, lockType: u.lockType || 'door' };
  if (api.gotoMap) api.gotoMap({ id: u.mapId, x, z });
}

/**
 * 跨图「切到下一处用途」的落点：新图装好之后，把钥匙卡片重开在目标锁上。
 * 不这么做的话卡片会留在上一张图那扇门上 —— 坐标全是错的，还会接着连错图的线。
 */
function applyPendingKeyCard() {
  const p = pendingKeyCard;
  if (!p) return;
  if (!state.detail || state.detail.id !== p.mapId) return;
  pendingKeyCard = null;
  const marker = (view.lockMarkerAt && view.lockMarkerAt(p.keyId, p.x, p.z)) || {
    group: 'lock', keyId: p.keyId, x: p.x, y: null, z: p.z,
    label: `钥匙锁: ${p.name}`, shortLabel: p.name || '钥匙锁', lockType: p.lockType,
  };
  showInfoCard(marker);
}

/**
 * 「在资料库中打开」按钮（落到钥匙页、选中这把，并把名字填进搜索框）。
 *
 * 用户原话（2026-11-11）："「在资料库中打开」同理" —— 和 OCR 浮窗的「搜」一个行为：
 * 只落页不填搜索框的话，用户还得自己再打一遍名字。
 * keyName 用 economy 里的名字（keyInfo 返回的 name），别用地图数据里的：资料库列表是按
 * economy 的名字筛的，差一个引号/空格就筛出 0 行。
 */
function keyLibBtn(keyId, keyName) {
  if (!keyId) return '';
  const nameAttr = keyName ? ` data-open-name="${escapeHtml(keyName)}"` : '';
  return `<button type="button" class="key-lib" data-open-library="${escapeHtml(keyId)}"${nameAttr} title="在资料库「钥匙」页打开它（用途 / 商人需求 / 价格都在那儿）">在资料库中打开 →</button>`;
}

function keyAcqHtml(info, m) {
  const lib = keyLibBtn(m && m.keyId, info && info.name);
  if (!info) return lib + '<div class="row muted">查不到这把钥匙的获取方式（数据文件缺失？）。</div>';
  const acq = info.acquire || {};
  const rows = [];
  for (const t of (acq.traders || []).slice(0, 3)) rows.push(`商人出售: ${escapeHtml(t.name)} · ${fmtRub(t.p)}`);
  if (acq.flea != null) rows.push(`跳蚤市场: ${fmtRub(acq.flea)}${acq.avg24 != null ? `（24h 均价 ${fmtRub(acq.avg24)}）` : ''}`);
  for (const b of (acq.barters || []).slice(0, 2)) {
    const req = (b.require || []).map((r) => `${escapeHtml(r.name)} ×${r.count}`).join(' + ');
    rows.push(`交换: ${escapeHtml(b.trader)}${b.level ? ` Lv${b.level}` : ''} ← ${req || '—'}`);
  }

  let html = lib + '<div class="key-acq-title">获取方式</div>';
  // 用户 2026-12-02 定的口径：**获取方式只有这一节**，里面依次是
  // 商人 / 跳蚤市场 / 交换 / Wiki 的刷新位置 + 截图。
  // 「固定位置刷新」（eftarkov / lootLoose 的坐标点位）整节去掉 ——
  // 用户："数据只参考 escapefromtarkov.fandom.com/wiki/"。
  if (rows.length) html += rows.map((r) => `<div class="row">${r}</div>`).join('');

  // Fandom Wiki 的刷点描述 + 实拍截图：这是**唯一**的刷新位置来源。
  // 用户 2026-12-02 的口径（见 renderer/common/key-spawns.js）：只在 Boss / 邪教徒身上
  // 刷新的不写地图、放最前面；同一张图的多个刷点共用一个编号。
  // 信息窗窄，地图和每图条目都收着显示，超出的引到资料库。
  const fdk = info.fandom;
  const hasWiki = !!(fdk && ((Array.isArray(fdk.bossSpawns) && fdk.bossSpawns.length)
    || (Array.isArray(fdk.spawns) && fdk.spawns.length)));
  if (hasWiki) {
    html += keySpawnsHtml(fdk, { maxMaps: 4, maxItemsPerMap: 3 });
  }
  if (!rows.length && !hasWiki) {
    // 商人 / 跳蚤 / 交换都没有，Wiki 也没写刷新位置 —— 明说，别拿旧数据糊弄
    html += '<div class="row muted">Wiki 未收录这把钥匙的刷新位置。</div>';
  }
  if (fdk && Array.isArray(fdk.screenshots) && fdk.screenshots.length) {
    html += '<div class="key-shots">';
    for (const s of fdk.screenshots.slice(0, 8)) {
      const cap = s.caption || s.name || '';
      html += `<figure><img loading="lazy" alt="${escapeHtml(cap)}" src="${escapeHtml(s.src)}" />`
        + `<figcaption>${escapeHtml(cap)}</figcaption></figure>`;
    }
    html += '</div>';
  }

  // ---- 用途（多门 / 多图时给个箭头，一处一处跳过去）----
  // 用户原话（2026-11-11）："单门钥匙不需要额外标注 用途：本图1处什么的"。
  // 只开一扇门的钥匙，这一行说的就是"它开它自己"，纯噪音 —— 只有多门（多图）时才值得写。
  // 又："如果钥匙有多个用途，可以加一个箭头，切换到下一个地点" —— 所以行尾挂个 → 按钮，
  // 点一次前进一处，下面那行写清"现在站在第几处、是哪张图的哪种锁、坐标多少"。
  const groupsUse = Array.isArray(info.groups) ? info.groups : [];
  const usageUse = Array.isArray(info.usage) ? info.usage : [];
  const totalUse = usageUse.length;
  if (totalUse > 1) {
    // **必须在这里自己取一次**（用户 2026-12-02："信息窗口一直显示正在查这把钥匙的获取方式…"）。
    // 原来直接用 `curId`，但 `curId` 只是 `jumpToUsage()` 里的局部变量 —— 这个函数作用域里
    // 根本没有它。单用途的钥匙走不到这一支（`totalUse > 1` 才进来），所以只有多门钥匙会炸：
    // ReferenceError 抛在 async 的 fillKeyAcq 里 → 变成 unhandledrejection → 占位文案永远留在那儿。
    const curId = (state.detail && state.detail.id) || null;
    const here = groupsUse.find((g) => g.mapId === curId);
    const useIdx = currentUseIndex(usageUse, curId, m);
    // 用户 2026-11-15："「使用位置」四字应该和「获取方式」一样加粗变色然后提行" ——
    // 所以它自己占一行标题（.key-acq-title 同一套样式），下面那行只写数量 + 箭头。
    html += '<div class="key-acq-title">使用位置</div>';
    html += '<div class="row muted key-use">' +
      `<span class="key-use-sum">本图 ${here ? here.count : 0} 处 · 共 ${groupsUse.length} 张图 ${totalUse} 处</span>` +
      `<button type="button" class="key-use-next" data-use-next="${useIdx}" title="切到下一处用途（共 ${totalUse} 处；换图会自动切过去）">→</button>` +
      '</div>' +
      `<div class="row muted key-use-now">第 ${useIdx + 1}/${totalUse} 处 · ${escapeHtml(useWhereText(usageUse[useIdx], curId))}</div>`;
  }
  return html;
}

/** 坐标：保留 1 位小数（别把 12.300000000000001 写进属性里） */
function fmtNum(n) {
  const v = Number(n);
  return Number.isFinite(v) ? String(Math.round(v * 10) / 10) : '';
}

// ---------------------------------------------------------------------------
// 任务标记详情卡（类似赛季文件那张卡：点地图上的任务区域/刷新点就能看）
// ---------------------------------------------------------------------------
/** 地图 id -> 中文名（任务行角标/切换提示里显示地图名用） */
function mapNameOf(mapId) {
  const m = quest.dump && quest.dump.maps && quest.dump.maps[mapId];
  return (m && m.name) || '未知地图';
}

function questItemName(id) {
  if (!id) return '';
  const n = quest.dump && quest.dump.items && quest.dump.items[id];
  // 约 13% 的物品是任务专用、连公开物品表里都没有名字，这时给个短 id 便于自己查
  return n || `未收录物品(${String(id).slice(0, 6)}…)`;
}

/** 点地图上的任务点 -> 详情卡 */
function showQuestCard(item, zone) {
  const card = $('#info-card');
  const task = quest.dump && quest.dump.tasks.find((t) => t.id === item.id);
  if (!task) return;
  const trader = quest.tradersById.get(task.trader);
  // zone/spot 都是 dump 里的同一个对象，用引用相等找回它属于哪个目标
  const obj = (task.objectives || []).find((o) => [...(o.zones || []), ...(o.spots || [])].includes(zone)) || (task.objectives || [])[0] || null;
  const isSpot = Boolean(obj && (obj.spots || []).includes(zone));

  // 点任务区域/刷新点 → 切到它所在的楼层（用户 2026-12-10：「点击任务区域，也应该换到对应的楼层」）。
  // 任务数据没有楼层字段，靠 view.floorKeyForZone 用 z.y 落在哪层、认不出再按 top/bottom
  // 与各层高度区间的重叠量兜底；已经是那一层就不动（别把「自动」改成手选）。
  if (zone) {
    const zoneFloor = view.floorKeyForZone(zone);
    if (zoneFloor && view.resolvedFloorKey() !== zoneFloor) pickFloor(zoneFloor);
  }

  const rows = [];
  // 商人等级：灯塔商人这类没有等级（level = 0）的不写「Lv0」—— 0 级不是"0 级解锁"，是"没有等级"
  const lvText = task.level > 0 ? ` · Lv${task.level}` : '';
  rows.push(`<div class="row">${escapeHtml(trader ? `${trader.name}${trader.nickname ? ` · ${trader.nickname}` : ''}` : '未知商人')}${lvText}${task.stage ? ` · 前置链 ${task.stage}` : ''}${task.kappa ? ' · <b>Kappa</b>' : ''}${task.lightkeeper ? ' · <b>灯塔</b>' : ''}</div>`);
  if (obj) {
    rows.push(`<div class="row">${isSpot ? '刷新点' : '区域'}属于目标: <b>${escapeHtml(typeLabel(obj.type))}</b>${obj.optional ? '（可选）' : ''} ${escapeHtml(obj.text || '')}${obj.count > 1 ? ` ×${obj.count}` : ''}</div>`);
  }
  if (zone) {
    const y = Number.isFinite(zone.y) ? zone.y : 0;
    const floor = zone.top != null && zone.bottom != null ? ` · 高度 ${zone.bottom.toFixed(1)}~${zone.top.toFixed(1)}m` : '';
    rows.push(`<div class="row">坐标: ${zone.x.toFixed(1)}, ${y.toFixed(1)}, ${zone.z.toFixed(1)}${floor}</div>`);
    const me = view.player;
    if (me) rows.push(`<div class="row">距你: ${Math.hypot(zone.x - me.x, zone.z - me.z).toFixed(0)} 米</div>`);
  }
  if (obj && obj.item) rows.push(`<div class="row">任务物品: ${escapeHtml(questItemName(obj.item))}</div>`);
  const keys = [];
  for (const grp of (obj && obj.requiredKeys) || []) for (const k of grp || []) keys.push(questItemName(k));
  if (keys.length) rows.push(`<div class="row">需要钥匙: ${escapeHtml(keys.join('、'))}</div>`);
  // 谁勾选了：自己 + 队友（房间共享了勾选才有队友；同一个任务两人都勾了就都列出来）
  const owners = questOwnersOf(task.id);
  if (owners.size) {
    rows.push(`<div class="row">谁勾选了: <b>${escapeHtml(questOwnersText(owners))}</b></div>`);
  }
  if (obj && obj.itemIds && obj.itemIds.length) {
    const names = obj.itemIds.slice(0, 6).map((i) => questItemName(i));
    rows.push(`<div class="row desc">可交/可拾取（共 ${obj.itemTotal || obj.itemIds.length} 件）: ${escapeHtml(names.join('、'))}${(obj.itemTotal || obj.itemIds.length) > 6 ? ' 等' : ''}</div>`);
  }
  const reqNames = (task.requires || []).map((id) => {
    const t = quest.dump.tasks.find((x) => x.id === id);
    return t ? t.name : null;
  }).filter(Boolean);
  if (reqNames.length) rows.push(`<div class="row">前置任务: ${escapeHtml(reqNames.slice(0, 4).join('、'))}${reqNames.length > 4 ? ' 等' : ''}</div>`);

  const guide = guideOf(task.id);
  const zhUrl = zhWikiUrl(task.id);
  card.dataset.taskId = task.id;
  card.innerHTML = `
    <button class="close" id="info-close">×</button>
    <h4>${escapeHtml(task.name)}</h4>
    ${questBringHtml(questBringList(task, questItemName))}
    ${rows.join('\n')}
    ${questGuideHtml(guide)}
    ${questValueHtml(guide)}
    <div class="info-actions">
      <button id="qc-wiki">中文 Wiki</button>
      ${task.wiki ? '<button id="qc-wiki-en">英文 Wiki</button>' : ''}
      <button id="qc-check">${quest.checked.has(task.id) ? '取消勾选' : '勾选此任务'}</button>
    </div>
    <div class="row muted qg-src">任务来自 tarkov.dev · 攻略与截图来自 <a href="${zhUrl}" id="qc-src">逃离塔科夫中文Wiki</a>${guide && guide.updatedAt ? `（更新于 ${escapeHtml(guide.updatedAt)}）` : ''}${guide ? '' : '（本任务暂无 Wiki 页）'}</div>`;
  card.classList.remove('hidden');

  card.querySelector('#info-close').addEventListener('click', () => {
    card.classList.add('hidden');
    view.clearSwitchLink();   // 卡关了，撤离点→闸那条黄虚线也一起收掉
  });
  card.querySelector('#qc-wiki').addEventListener('click', () => api.openExternal(zhUrl));
  const wikiEn = card.querySelector('#qc-wiki-en');
  if (wikiEn) wikiEn.addEventListener('click', () => api.openExternal(task.wiki));
  const srcLink = card.querySelector('#qc-src');
  if (srcLink) srcLink.addEventListener('click', (e) => { e.preventDefault(); api.openExternal(zhUrl); });
  wireGuideContent(card);
  // 攻略快照是后台预取的：点开时若还没到位，加载完再补一次渲染（卡片仍停在这个任务上才补）
  if (!quest.guides || !quest.priceIndex) {
    Promise.all([ensureGuideData(), ensurePriceIndex()]).then(() => {
      if (card.dataset.taskId === task.id && !card.classList.contains('hidden')) showQuestCard(item, zone);
    });
  }
  card.querySelector('#qc-check').addEventListener('click', () => {
    setQuestChecked(task.id, !quest.checked.has(task.id));
    refreshQuests();
    saveQuestCfg();
    qlScheduleSync(); // 勾上任务 -> 任务线上前面的环节自动记成已完成
    card.classList.add('hidden');
  });
}

// ---------------------------------------------------------------------------
// 参考截图查看器：滚轮缩放 + 拖动平移，点击空白或 Esc 关闭
// ---------------------------------------------------------------------------
const shotViewer = {
  scale: 1, tx: 0, ty: 0, dragging: false,
};
function openShotViewer(relPath, caption) {
  if (!relPath) return;
  const wrap = $('#shot-viewer');
  const img = $('#shot-viewer-img');
  shotViewer.scale = 1; shotViewer.tx = 0; shotViewer.ty = 0;
  img.src = `http://app.localhost/data/${relPath}`;
  img.style.transform = 'translate(0px, 0px) scale(1)';
  $('#shot-viewer-caption').textContent = caption || '';
  wrap.classList.remove('hidden');
}
function closeShotViewer() {
  $('#shot-viewer').classList.add('hidden');
  $('#shot-viewer-img').removeAttribute('src');
}
function bindShotViewer() {
  const wrap = $('#shot-viewer');
  const img = $('#shot-viewer-img');
  const apply = () => { img.style.transform = `translate(${shotViewer.tx}px, ${shotViewer.ty}px) scale(${shotViewer.scale})`; };
  wrap.addEventListener('click', (e) => { if (e.target === wrap) closeShotViewer(); });
  $('#shot-viewer-close').addEventListener('click', closeShotViewer);
  wrap.addEventListener('wheel', (e) => {
    e.preventDefault();
    shotViewer.scale = Math.max(0.4, Math.min(8, shotViewer.scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
    apply();
  }, { passive: false });
  let sx = 0, sy = 0, stx = 0, sty = 0;
  img.addEventListener('mousedown', (e) => {
    e.preventDefault();
    shotViewer.dragging = true; sx = e.clientX; sy = e.clientY; stx = shotViewer.tx; sty = shotViewer.ty;
    img.classList.add('dragging');
  });
  window.addEventListener('mousemove', (e) => {
    if (!shotViewer.dragging) return;
    shotViewer.tx = stx + (e.clientX - sx);
    shotViewer.ty = sty + (e.clientY - sy);
    apply();
  });
  window.addEventListener('mouseup', () => { shotViewer.dragging = false; img.classList.remove('dragging'); });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#shot-viewer').classList.contains('hidden')) { e.stopPropagation(); closeShotViewer(); }
  }, true);
  $('#shot-viewer').addEventListener('dblclick', () => { shotViewer.scale = 1; shotViewer.tx = 0; shotViewer.ty = 0; apply(); });
}

function groupLabel(group) {
  const map = {
    // 撤离点 2026-12-10 定稿只有三类：Scav / PMC / 合作（必须 PMC 和 Scav 同时在场）。
    // 那 19 条「双方各自都能走」的点不单独成行，挂在 PMC 组、同时归 Scav 组管
    extract_pmc: 'PMC撤离点', extract_scav: 'Scav撤离点',
    extract_shared: '合作撤离点',
    transit: '马拉松转移点', boss: 'Boss', spawn: '出生点',
    spawn_pmc: 'PMC 出生点', spawn_scav: 'Scav 出生点', spawn_all: '共用出生点', lock: '钥匙锁',
    switch: '开关', hazard: '危险', weapon: '固定武器', loose: '散落物资',
    'eftarkov:key': '钥匙',
    'manual:key': '钥匙获取点', keyspawn: '钥匙刷新点',
    btrStop: 'BTR站点', label: '地名',
  };
  if (group && group.startsWith('manual:key')) return '钥匙获取点';
  if (group && group.startsWith('eftarkov:')) return '标记';
  if (group && group.startsWith('loot:')) return '物资';
  // 散落物资（用户 2026-12-09）：标记的 group 统一是 'loose'，
  // 但老版本会把图例里那几行写成 'loose:high' 之类的键 —— 一律当成「散落物资」。
  if (group && group.startsWith('loose:')) return '散落物资';
  return map[group] || group;
}

/** 极简 HTML 转义：外部数据（上报人昵称等）不能直接当 HTML 塞 */
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------------------------------------------------------------------------
// 提示音（Web Audio，无外部资源）
// ---------------------------------------------------------------------------
// **只用于战局节奏**：主进程按游戏日志判定后广播 raidAlert（见 src/raid-alerts.js），
// here 只负责把三种提示发成三种音色：
//   match-queue = 开始匹配（在等服务器）  match-found = 匹配到了  countdown = 进图倒计时最后几秒
// 截图定位、队友位置、换图一律不响 —— 这些是常态高频事件，响起来只会烦人。
const BEEP_TONES = {
  'match-queue': { notes: [523], gap: 0.12, dur: 0.16, gain: 0.05 },           // 一声低音
  'match-found': { notes: [659, 880, 1175], gap: 0.11, dur: 0.12, gain: 0.06 }, // 三声上行
  countdown: { notes: [988], gap: 0.08, dur: 0.07, gain: 0.05 },               // 短促一声（连响 3 次 = 3/2/1）
  // 自动截图开关（快捷键按下去时的确认音）：游戏在前台看不到界面，只能靠声音确认
  'autoshot-on': { notes: [784, 1047], gap: 0.09, dur: 0.09, gain: 0.05 },      // 两声上行 = 开
  'autoshot-off': { notes: [392], gap: 0.1, dur: 0.14, gain: 0.05 },            // 一声低音 = 关
  // 三狗提醒（用户 2026-11-22）：要"温和"，别像战局倒计时那样催命 —— 两声慢的低音
  goon: { notes: [523, 659], gap: 0.18, dur: 0.24, gain: 0.035 },
  // 操作被拒（用户 2026-11-26）：两声**下行**低音 = 不行，和上行的确认音区分开
  error: { notes: [392, 262], gap: 0.13, dur: 0.18, gain: 0.06 },
};
let audioCtx = null;
function beep(kind) {
  const tone = BEEP_TONES[kind];
  if (!tone) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    // 窗口在后台时 AudioContext 可能被挂起：先唤醒，否则"该响的时候没响"
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    const t = audioCtx.currentTime;
    tone.notes.forEach((freq, i) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = 'sine'; o.frequency.value = freq;
      g.gain.setValueAtTime(tone.gain, t + i * tone.gap);
      g.gain.exponentialRampToValueAtTime(0.001, t + i * tone.gap + tone.dur);
      o.connect(g); g.connect(audioCtx.destination);
      o.start(t + i * tone.gap); o.stop(t + i * tone.gap + tone.dur);
    });
  } catch {}
}

/**
 * 三狗追踪提醒（用户 2026-11-22，仅 PVE）。
 *
 * 主进程在"开始匹配/进图"时判断完会广播 `state.goonAlert`，这里只负责响一声 + 弹窗。
 * 弹窗里列网站最新的 7 条上报，正文说明"你这张图在最近 3 条里出现了几次"。
 */
// 用 var：applyMainState 可能在模块初始化阶段就被调用，let 会有 TDZ 风险。
// 从 sessionStorage 读：同一上下文里大地图等窗口重开时别再从头弹一遍（用户报
// "每次打开大地图都弹三狗"，旧版每个窗口各自从 0 开始，收到旧 at 就弹）。
var lastOcrDisabledAt = 0;
var goonShownAt = (() => { try { return Number(sessionStorage.getItem('goonShownAt')) || 0; } catch { return 0; } })();
function showGoonAlert(a) {
  const dlg = $('#goon-alert');
  if (!dlg || !a) return;
  const manual = !!a.manual;   // 主界面「三狗报告」按钮点开的那种：只查看，不提示

  const title = $('#goon-alert-title');
  if (title) title.textContent = manual ? '三狗追踪 · 最新上报' : '三狗可能在此处…';

  const label = a.mapName || a.mapKey || '';
  const sub = $('#goon-alert-sub');
  if (sub) {
    if (manual) {
      const when = a.at ? new Date(a.at).toLocaleString('zh-CN', { hour12: false }) : '';
      const mine = !a.mapKey
        ? '当前地图不在三狗刷新范围内。'
        : (a.hit
          ? `当前地图「${label}」有命中：最近 3 条本地上报 ${a.localCount} 次，线上 2 小时内 ${a.onlineCount} 次。`
          : `当前地图「${label}」最近没有上报。`);
      sub.textContent = mine + (when ? `数据更新于 ${when}。` : '');
    } else {
      // 两条规则分开说（用户 2026-11-22）：本地看最近 3 条、线上看 2 小时内
      const n3 = (a.recent || []).length;
      const why = a.reason === 'online'
        ? `追踪网站 2 小时内收到 ${a.onlineCount} 次这张图的线上上报`
        : a.reason === 'both'
          ? `最近 ${n3} 次本地上报里有 ${a.localCount} 次，线上 2 小时内还有 ${a.onlineCount} 次`
          : `追踪网站最近 ${n3} 次本地上报里有 ${a.localCount} 次是这张图`;
      sub.textContent = `你在「${label}」开始匹配 —— ${why}。`;
    }
  }

  const list = $('#goon-alert-list');
  if (list) {
    // 用户 2026-11-22：本地在**左**、线上在**右**，各列最新 7 条。
    const rowsOf = (arr) => (arr.length
      ? arr.map((r) => {
        const hit = r.mapKey === a.mapKey;
        // 只留「地图 + 时间」：上报人名字对判断三狗没用（用户 2026-11-22）
        return `<div class="goon-alert-row${hit ? ' hit' : ''}">`
          + `<span class="ga-map">${escapeHtml(r.map || '?')}</span>`
          + `<span class="ga-when">${escapeHtml(r.agoText || '')}</span>`
          + '</div>';
      }).join('')
      : '<div class="goon-alert-empty">暂无</div>');
    const cols = [
      { label: '本地', rows: a.localList || [] },
      { label: '线上', rows: a.onlineList || [] },
    ];
    list.innerHTML = `<div class="goon-alert-cols">${cols.map((c) => (
      `<div class="goon-alert-col">`
      + `<div class="goon-alert-group">${c.label} · ${c.rows.length} 条</div>`
      + rowsOf(c.rows)
      + '</div>'
    )).join('')}</div>`;
  }

  const never = $('#goon-alert-never');
  const refresh = $('#goon-alert-refresh');
  const ok = $('#goon-alert-ok');
  if (never) never.hidden = manual;
  if (refresh) refresh.hidden = !manual;
  if (ok) ok.textContent = manual ? '关闭' : '确认';

  // 设置里关掉「声音提示」就不响；手动查看不响（用户主动点的，别吓一跳）
  if (!manual && (!state.cfg || state.cfg.sound !== false)) beep('goon');
  if (dlg.open) return;
  dlg.showModal();
}

/** 主界面「三狗报告」按钮：强制拉一次最新上报，按"只查看"的方式展示 */
async function openGoonReport() {
  const dlg = $('#goon-alert');
  if (!dlg) return;
  // 「不再提示」过的用户，在报告里给一个反悔入口（用户 2026-11-23）。
  // 不能只信 state.cfg：主进程广播的 config 不一定带 goonAlert（增量广播/字段裁剪），
  // 那样 state.cfg.goonAlert 是 undefined，按钮永远不出现。所以缺字段就现拉一次。
  let alertOff = !!(state.cfg && state.cfg.goonAlert === false);
  if (!state.cfg || state.cfg.goonAlert === undefined) {
    try {
      const c = await api.getConfig();
      if (c && c.goonAlert !== undefined) {
        state.cfg = { ...(state.cfg || {}), goonAlert: c.goonAlert };
        alertOff = c.goonAlert === false;
      }
    } catch {}
  }
  if ($('#goon-alert-enable')) $('#goon-alert-enable').hidden = !alertOff;
  if ($('#goon-alert-never')) $('#goon-alert-never').hidden = !!alertOff;

  const sub = $('#goon-alert-sub');
  if (sub && !dlg.open) {
    sub.textContent = '正在拉取 eftarkov 的上报…';
    const title = $('#goon-alert-title');
    if (title) title.textContent = '三狗追踪 · 最新上报';
    dlg.showModal();
  }
  let data = null;
  try { data = await api.goonReports(); } catch { data = null; }
  if (!data) {
    if (sub) sub.textContent = '拉取失败（网络不通或站点改版），稍后再试。';
    return;
  }
  showGoonAlert({ ...data, manual: true });
}

$('#btn-goon')?.addEventListener('click', () => { openGoonReport(); });
$('#goon-alert-refresh')?.addEventListener('click', () => { openGoonReport(); });

// 关闭按钮：确认 / 不再提示（不再提示 = 直接把这个功能关掉，设置里可以再打开）
$('#goon-alert-ok')?.addEventListener('click', () => { $('#goon-alert')?.close(); });
// 重新开启提醒（用户 2026-11-23）：之前点过「不再提示」的话，报告里能点回来
$('#goon-alert-enable')?.addEventListener('click', () => {
  try { api.setConfig({ goonAlert: true }); } catch {}
  if ($('#set-goon-alert')) $('#set-goon-alert').checked = true;
  if ($('#goon-alert-enable')) $('#goon-alert-enable').hidden = true;
  if ($('#goon-alert-never')) $('#goon-alert-never').hidden = false;
  if (state.cfg) state.cfg.goonAlert = true;
  $('#goon-alert')?.close();
});

$('#goon-alert-never')?.addEventListener('click', () => {
  $('#goon-alert')?.close();
  try { api.setConfig({ goonAlert: false }); } catch {}
  if ($('#set-goon-alert')) $('#set-goon-alert').checked = false;
});


// 大地图：Esc 关窗（用户 2026-11-23）
if (BIGMAP) {
  // Esc / Tab 都能关（用户 2026-11-23）。
  // **快捷键不在这里判**（用户 2026-12-07）：大地图键从 F7 改回 M 之后，M 是打字键，
  // 写死在这里会让地图里任何输入框按 M 都把窗口关掉。主进程那边已经用 uiohook
  // 监听同一次按键（窗口有焦点时鼠标必然没锁，走"大地图已打开 → 允许关闭"分支），
  // 一条路就够了。
  window.addEventListener('keydown', (e) => {
    const k = e.key;
    if (k === 'Escape' || k === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      try { api.bigmapClose(); } catch {}
    }
  }, true);
}

/**
 * 卫星图/抽象图切换（用户 2026-11-24）。
 * 只有「有 SVG 且有本地瓦片」的图才显示 —— 实验室/迷宫这种只有一套底图的自动不显示。
 */
function syncRenderModeSwitch() {
  const box = $('#render-mode-switch');
  if (!box) return;
  const detail = state.detail || {};
  const entry = (state.maps || []).find((m) => (m.id && m.id === detail.id) || (m.key && m.key === detail.key)) || null;
  const avail = state.renderAvail || null;
  const hasSvg = avail ? avail.svg
    : (entry && entry.hasSvg !== undefined ? !!entry.hasSvg : !!detail.svgPath);
  const hasTiles = avail ? avail.tiles
    : !!(entry && entry.tiles && Object.keys(entry.tiles).length);
  const show = hasSvg && hasTiles;
  box.classList.toggle('hidden', !show);
  if (!show) return;
  const mode = (state.cfg && state.cfg.mapRenderMode === 'tiles') ? 'tiles' : 'svg';
  $('#rm-sat')?.classList.toggle('on', mode === 'tiles');
  $('#rm-svg')?.classList.toggle('on', mode === 'svg');
}

/** 切底图：写配置 + 立刻重设一次（不用等下一次广播） */
function setRenderMode(mode) {
  try { api.setConfig({ mapRenderMode: mode }); } catch {}
  if (state.cfg) state.cfg.mapRenderMode = mode;
  view.renderMode = mode;
  // 必须走 loadMapDetail：它会重新取 SVG 文本 + 主进程扫盘的 tileDirs。
  // 之前直接 view.setMap(detail, null, {}) —— svg 传 null、tileDirs 传空对象，
  // 两条底图路径都拿不到东西，地图直接空白（用户 2026-11-24 报的问题）。
  // 切底图后楼层 key 未必在另一套层里存在（SVG 的层名 vs 瓦片目录）——
  // 先回到"自动"，免得停在一个两边都不存在的层上，地图看起来是空的（用户 2026-11-24）。
  try { view.setFloor('auto'); api.setFloor('auto'); } catch {}
  const key = (state.detail && (state.detail.key || state.detail.id)) || null;
  // keepView：同一张图只是换底图（卫星图 ↔ 抽象图），缩放/平移保持不动（用户 2026-12-09）
  if (key) { loadMapDetail(null, key, { keepView: true }).catch(() => {}); }
  syncRenderModeSwitch();
}
$('#rm-sat')?.addEventListener('click', () => setRenderMode('tiles'));
$('#rm-svg')?.addEventListener('click', () => setRenderMode('svg'));

// 顶栏「大地图」按钮（用户 2026-11-23）：和 M 键同一条路
$('#btn-bigmap')?.addEventListener('click', () => { try { api.bigmapToggle(); } catch {} });

// 设置面板：改动即时生效（见文件末尾的 bindLiveSettings）
bindLiveSettings();

// ---------------------------------------------------------------------------
// 房间（联机）
// ---------------------------------------------------------------------------
$('#room-test').addEventListener('click', async () => {
  const cfg = roomFormPatch();
  setRoomHint('正在探测服务端…', 'room-hint');
  const res = await api.roomTest({ url: cfg.url, port: cfg.port });
  if (res && res.ok && res.protoOk) {
    setRoomHint(`连接成功：服务端 v${res.ver}，单房间上限 ${res.maxRoomPeers} 人`, 'room-hint ok', 20000);
  } else {
    setRoomHint(`失败：${(res && res.error) || '未知错误'}`, 'room-hint bad', 20000);
  }
});

$('#room-connect').addEventListener('click', async () => {
  const patch = roomFormPatch();
  if (!patch.url || !patch.roomId) {
    setRoomHint('至少要填「服务器地址」和「房间号」', 'room-hint bad', 20000);
    return;
  }
  patch.enabled = true;
  $('#set-room-enabled').checked = true;
  state.cfg = { ...state.cfg, room: { ...(state.cfg.room || {}), ...patch } };
  setRoomHint('正在加入…', 'room-hint');
  await api.setConfig({ room: patch });
  // 拿回握手后的真实状态立刻重画一次提示行：配置没变时主进程会直接 no-op（已经在房间里了），
  // 光等状态广播的话，这句"正在加入…"就可能一直挂在那儿
  const snap = await api.roomReconnect();
  if (snap) state.room = snap;
  state.roomHintManual = null;
  renderRoomStatus(state.room);
});

$('#room-disconnect').addEventListener('click', async () => {
  $('#set-room-enabled').checked = false;
  state.cfg = { ...state.cfg, room: { ...(state.cfg.room || {}), enabled: false } };
  const snap = await api.roomLeave();
  if (snap) state.room = snap;
  // 先落状态再写提示：这句"已离开房间"记的是"离开后"的状态，才不会被下一次刷新冲掉
  setRoomHint('已离开房间', 'room-hint');
  renderRoomStatus(state.room);
});

// 顶栏胶囊：点一下打开设置（就在房间卡片里改）
$('#room-chip').addEventListener('click', () => openSettings());

// ---------------------------------------------------------------------------
// 在本机开房：服务端内嵌跑在应用里（打包后没有 node/npm，见 src/local-server.js）
// ---------------------------------------------------------------------------
function fmtUptime(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h) return `${h} 小时 ${m} 分`;
  if (m) return `${m} 分 ${s % 60} 秒`;
  return `${s} 秒`;
}

/**
 * 画"在本机开房"那一块。文案全部由主进程给的真实状态推导 ——
 * 这里不猜"应该"是什么状态，只负责把状态说清楚（和房间提示行同一个原则）。
 */
function renderServerState(st) {
  const box = $('#server-state');
  if (!box) return;
  const addr = $('#server-addr');
  const log = $('#server-log');
  if (!st || !st.running) {
    const err = st && st.error;
    box.textContent = err ? `未启动：${err}` : '未启动';
    box.className = err ? 'room-hint bad' : 'room-hint';
    addr.textContent = '';
    if (log) log.hidden = true;
    return;
  }
  const bits = [`运行中 · 端口 ${st.port}`, `房间 ${st.rooms} 个`, `在线 ${st.peers} 人`];
  if (st.uptime) bits.push(`已跑 ${fmtUptime(st.uptime)}`);
  if (st.ver) bits.push(`v${st.ver}`);
  box.textContent = bits.join(' · ');
  box.className = 'room-hint ok';
  const lan = (st.lan || []).map((ip) => `${ip}:${st.port}`);
  addr.textContent = lan.length
    ? `本机地址：${lan.join('  /  ')} —— 同一局域网的朋友填这个`
    : '本机地址：没找到内网 IP（这台机器只有回环网卡？）自己填 127.0.0.1';
  const lines = st.log || [];
  if (log) {
    log.hidden = lines.length === 0;
    log.textContent = lines.join('\n');
    log.scrollTop = log.scrollHeight; // 新日志在最后一行，自动滚到底
  }
}

async function refreshServerStatus() {
  try {
    renderServerState(await api.serverStatus());
  } catch {}
}

$('#server-start').addEventListener('click', async () => {
  const btn = $('#server-start');
  btn.disabled = true;
  $('#server-state').textContent = '正在启动…';
  $('#server-state').className = 'room-hint';
  try {
    // 端口直接从输入框读：改完端口立刻点启动时，不依赖 change 事件先落盘
    const res = await api.serverStart({ port: Number($('#set-server-port').value) });
    renderServerState(res && res.state);
  } finally {
    btn.disabled = false;
  }
});

$('#server-stop').addEventListener('click', async () => {
  const btn = $('#server-stop');
  btn.disabled = true;
  try {
    renderServerState(await api.serverStop());
  } finally {
    btn.disabled = false;
  }
});

// 只在设置页开着时轮询（房间数/在线人数/日志会变；关着的时候没人看）
setInterval(() => {
  const dlg = $('#settings-dialog');
  if (dlg && dlg.open) refreshServerStatus();
}, 2000);


/** 图例里没有现成素材的类别（任务区域/刷新点/玩家/轨迹/标注/队友）用内联小图 */
function legendSwatch(kind, color, initial) {
  const c = color || '#f59e0b';
  if (kind === 'peer') {
    // 和大图上的队友标记同一个样子：圆底 + 昵称第一个字
    return `<svg class="legend-swatch" viewBox="0 0 20 20"><circle cx="10" cy="10" r="7" fill="rgba(9,12,18,0.85)" stroke="${c}" stroke-width="2"/>` +
      `<text x="10" y="13.6" text-anchor="middle" font-size="9.5" font-weight="700" fill="${c}">${escapeHtml(initial || '?')}</text></svg>`;
  }
  // 文字类图例（任务名称）：画一个 A，和地图上的文字标注对应
  if (kind === 'text') return `<svg class="legend-swatch" viewBox="0 0 20 20"><text x="10" y="14.6" text-anchor="middle" font-size="13" font-weight="700" fill="${c}">A</text></svg>`;
  if (kind === 'zone') return `<svg class="legend-swatch" viewBox="0 0 20 20"><rect x="3" y="5" width="14" height="10" rx="1" fill="${c}" fill-opacity="0.25" stroke="${c}" stroke-width="1.6"/></svg>`;
  if (kind === 'spot') return `<svg class="legend-swatch" viewBox="0 0 20 20"><circle cx="10" cy="10" r="5.5" fill="${c}" fill-opacity="0.18" stroke="${c}" stroke-width="1.6" stroke-dasharray="3 2"/></svg>`;
  if (kind === 'player') return `<svg class="legend-swatch" viewBox="0 0 20 20"><circle cx="10" cy="10" r="6" fill="${c}" fill-opacity="0.25"/><path d="M16.5 10 L5.5 5.2 L8.4 10 L5.5 14.8 Z" fill="${c}" stroke="#0b0e13" stroke-width="1"/></svg>`;
  if (kind === 'trail') return `<svg class="legend-swatch" viewBox="0 0 20 20"><polyline points="2.5,14.5 7.5,7 12.5,11.5 17.5,4.5" fill="none" stroke="${c}" stroke-width="2.2" opacity="0.85"/></svg>`;
  if (kind === 'pen') return `<svg class="legend-swatch" viewBox="0 0 20 20"><path d="M3 15 C6.5 6, 11.5 16.5, 17 5.5" fill="none" stroke="${c}" stroke-width="2.2" stroke-linecap="round"/></svg>`;
  return '';
}

// ---------------------------------------------------------------------------
// 手动标注（画笔 / 路径 / 直线 / 箭头 / 椭圆 / 矩形；按地图分开存）
// ---------------------------------------------------------------------------
const ANNO_COLORS = ['#f87171', '#fbbf24', '#4ade80', '#38bdf8', '#c084fc', '#ffffff'];
const ANNO_DEFAULT = { tool: 'pen', color: '#f87171', width: 4 };
const anno = {
  store: {},                 // { mapId: [stroke] }（世界坐标）
  active: false,
  coordMode: false,          // 坐标值工具（和画笔互斥：它只读点，不落笔）
  style: { ...ANNO_DEFAULT },
  saveTimer: null,
  sent: null,                // 房间同步基准 { mapId, byId: Map(id -> stroke) }
};
window.__anno = anno; // 可视化自检用（tools/verify-annotations.js）

function currentAnnos() {
  const id = currentMapId();
  return id ? anno.store[id] || [] : [];
}

async function initAnnos() {
  try {
    anno.store = (await api.getAnnotations()) || {};
  } catch (e) {
    console.warn('标注数据读取失败（不影响使用）', e);
    anno.store = {};
  }

  $('#anno-colors').innerHTML = ANNO_COLORS
    .map((c, i) => `<button class="anno-color${i === 0 ? ' active' : ''}" data-color="${c}" style="background:${c}" title="${c}"></button>`)
    .join('');
  $('#anno-undo').addEventListener('click', () => { view.undoAnno(); renderLegend(); });
  $('#anno-clear').addEventListener('click', () => {
    const n = currentAnnos().length;
    if (!n) return;
    if (!confirm(`清空本图 ${n} 笔标注？（其它地图的标注不受影响）`)) return;
    view.clearAnnos();
    renderLegend();
  });
  // 「取消」= 退出标注/坐标模式（和 Esc、再点一次当前工具等价）：地图恢复拖动与自动居中
  $('#anno-cancel').addEventListener('click', (e) => {
    view.setDrawMode(null);
    setCoordMode(false);
    e.currentTarget.blur();
  });

  /**
   * 坐标值工具（工具栏最左边那个）：鼠标在地图上移动就显示世界坐标，点一下复制 `x, z`。
   * 它**不走 drawMode** —— 走 drawMode 会被标注的落笔逻辑吃掉点击，还会把鼠标锁成十字。
   * 但和画笔互斥：开坐标时先退出标注，免得点一下既复制又画了一笔。
   */
  const coordBtn = document.querySelector('.anno-tool[data-tool="coord"]');
  const readout = $('#coord-readout');
  const coordValue = $('#coord-value');
  const coordHint = $('#coord-hint');
  let copiedTimer = null;
  const showCoordAt = (x, y, w) => {
    if (!w) { readout.classList.add('hidden'); return; }
    coordValue.textContent = `${w.x.toFixed(1)}, ${w.z.toFixed(1)}`;
    readout.classList.remove('hidden');
    // 靠右/靠下时翻到另一侧，别被窗口边缘裁掉
    const box = readout.getBoundingClientRect();
    readout.style.left = `${Math.min(x + 14, window.innerWidth - box.width - 8)}px`;
    readout.style.top = `${Math.min(y + 14, window.innerHeight - box.height - 8)}px`;
  };
  anno.setCoordMode = (on) => setCoordMode(on); // 尺子工具开启时要能从外面退掉（它会吃地图点击）
  const setCoordMode = (on) => {
    anno.coordMode = Boolean(on);
    coordBtn.classList.toggle('active', anno.coordMode);
    view.el.classList.toggle('coord-mode', anno.coordMode);
    $('#anno-cancel').disabled = !anno.coordMode && !view.drawMode;
    if (anno.coordMode) {
      view.setDrawMode(null);
      if (view.measureMode) {
        view.setMeasureMode(false);
        $('#btn-measure').classList.remove('active');
        $('#measure-tip').classList.add('hidden');
      }
    }
    if (!anno.coordMode) {
      readout.classList.add('hidden');
      readout.classList.remove('copied');
      coordHint.textContent = '点击复制';
      clearTimeout(copiedTimer);
    }
  };
  coordBtn.addEventListener('click', () => {
    if (!state.detail) { coordBtn.blur(); return; } // 还没识别到地图：没地方读
    setCoordMode(!anno.coordMode);
    coordBtn.blur();
  });
  view.el.addEventListener('mousemove', (e) => {
    if (!anno.coordMode) return;
    showCoordAt(e.clientX, e.clientY, view.worldAtClient(e.clientX, e.clientY));
  });
  // capture 抢在地图自己的 click（信息卡/标点）之前：坐标工具的点击只用来复制，不改地图状态
  view.el.addEventListener('click', (e) => {
    if (!anno.coordMode) return;
    e.stopPropagation();
    const w = view.worldAtClient(e.clientX, e.clientY);
    if (!w) return;
    showCoordAt(e.clientX, e.clientY, w);
    const text = `${w.x.toFixed(1)}, ${w.z.toFixed(1)}`;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(() => {});
    } else {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch { /* 剪贴板不可用也不能报错 */ }
      ta.remove();
    }
    readout.classList.add('copied');
    coordHint.textContent = '已复制';
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      readout.classList.remove('copied');
      coordHint.textContent = '点击复制';
    }, 1200);
  }, true);

  // 工具常驻顶栏：点一下进入标注（用这个工具），再点同一个工具就退出（等于原来的"完成"）
  for (const btn of document.querySelectorAll('.anno-tool')) {
    if (btn.dataset.tool === 'coord') continue; // 坐标工具单独处理，不进 drawMode
    btn.addEventListener('click', () => {
      const tool = btn.dataset.tool;
      if (!state.detail) { btn.blur(); return; } // 还没识别到地图：没地方画
      setCoordMode(false);
      const same = view.drawMode && view.drawMode.tool === tool;
      anno.style.tool = tool;
      view.setDrawMode(same ? null : { ...anno.style });
      btn.blur();
    });
  }
  for (const btn of document.querySelectorAll('#anno-widths button')) {
    btn.addEventListener('click', () => {
      anno.style.width = Number(btn.dataset.width) || 4;
      document.querySelectorAll('#anno-widths button').forEach((b) => b.classList.toggle('active', b === btn));
      view.setAnnoStyle({ width: anno.style.width });
      btn.blur();
    });
  }
  for (const btn of document.querySelectorAll('.anno-color')) {
    btn.addEventListener('click', () => {
      anno.style.color = btn.dataset.color;
      document.querySelectorAll('.anno-color').forEach((b) => b.classList.toggle('active', b === btn));
      view.setAnnoStyle({ color: anno.style.color });
      btn.blur();
    });
  }

  // 标注变化 -> 记到当前地图 + 防抖落盘 + 同步给房间；顺手更新图例里的笔数
  view.onAnnoChange = (list) => {
    const id = currentMapId();
    if (id) anno.store[id] = list;
    scheduleAnnoSave();
    syncAnnosToRoom(id, list);
    renderLegend();
  };
  view.onDrawModeChange = (mode) => {
    anno.active = Boolean(mode);
    // 工具条常驻：只切"哪个工具亮着"和「取消」能不能点（退出走「取消」/ Esc / 再点一次当前工具）
    document.querySelectorAll('.anno-tool').forEach((b) => b.classList.toggle('active', Boolean(mode) && b.dataset.tool === mode.tool));
    $('#anno-cancel').disabled = !mode && !anno.coordMode;
    if (mode) {
      anno.style = { tool: mode.tool, color: mode.color, width: mode.width };
      document.querySelectorAll('#anno-widths button').forEach((b) => b.classList.toggle('active', Number(b.dataset.width) === mode.width));
      document.querySelectorAll('.anno-color').forEach((b) => b.classList.toggle('active', b.dataset.color === mode.color));
    }
  };

  // Ctrl+Z 撤销、回车结束路径（只在标注模式下）
  window.addEventListener('keydown', (e) => {
    if (anno.coordMode && e.key === 'Escape') { setCoordMode(false); return; }
    if (!anno.active) return;
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if ((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 'z') {
      e.preventDefault();
      view.undoAnno();
      renderLegend();
    } else if (e.key === 'Enter') {
      view.finishPath();
    }
  });
}

function scheduleAnnoSave() {
  clearTimeout(anno.saveTimer);
  anno.saveTimer = setTimeout(() => {
    api.setAnnotations(anno.store).catch(() => {});
  }, 600);
}

/**
 * 刚进房（含重连 / 渲染层重载）时，把**当前这张图上我画过的标注**补发一遍，
 * 上限 100 笔 —— 一次性糊 400 笔过去会把队友的图例顶爆，也没必要。
 *
 * 为什么放在渲染层：这里的 anno.store 才是实时的那份；主进程那份要等 600ms 防抖才收到，
 * 用户"画完立刻进房"就会漏。
 */
function pushMyAnnosToRoom() {
  const id = currentMapId();
  if (!id) return;
  const list = (anno.store[id] || []).filter((s) => s && s.id).slice(-100);
  if (!list.length) return;
  for (const s of list) roomAnno({ op: 'add', map: id, anno: { ...s, map: id } });
}

/** 发给房间的标注操作（IPC 是异步的，失败也不该冒出未处理的 rejection） */
function roomAnno(msg) {
  try {
    const p = api.roomAnno(msg);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {}
}

/**
 * 标注增删同步给房间（只发"变了的那一笔"，不做全量）。
 *
 * 换图时不动：`anno.sent.mapId` 变了就只重置基准，不然每切一次图都会把
 * 那张图上我画过的几十笔全当作"新增"糊给队友。进房时的补发见 pushMyAnnosToRoom。
 */
function syncAnnosToRoom(mapId, list) {
  if (!mapId) return;
  const cur = new Map((list || []).filter((s) => s && s.id).map((s) => [s.id, s]));
  const before = anno.sent && anno.sent.mapId === mapId ? anno.sent.byId : null;
  if (!before) {
    anno.sent = { mapId, byId: cur };
    return;
  }
  for (const [id, s] of cur) {
    if (!before.has(id)) roomAnno({ op: 'add', map: mapId, anno: { ...s, map: mapId } });
  }
  for (const id of before.keys()) {
    if (!cur.has(id)) roomAnno({ op: 'del', map: mapId, id });
  }
  anno.sent = { mapId, byId: cur };
}

// ---------------------------------------------------------------------------
// 任务侧边栏
//
// 思路：不猜"玩家接了哪些任务"（日志里拿不到可靠状态），而是把完整任务库做成
// 离线可搜索的清单（商人 -> 阶段），玩家勾选自己在做的，地点就画到地图上。
// 勾选状态按存档长期保留；地图识别、楼层高度是自动的。
// ---------------------------------------------------------------------------
const QUEST_UI_DEFAULT = {
  // 三个筛选出厂都不选（用户 2026-11-11："软件默认任务过滤应该是一个不选"）：
  // 新装打开就能看到完整任务库，而不是"还没有勾选任何任务"的空列表。
  open: true, mapOnly: false, locationOnly: false, showKill: false, checkedOnly: false,
  // 「击杀区」筛选（2026-12-09）：只显示有击杀区（shoot 目标带地点）的任务。
  // 它和 showKill 是两件事：showKill = 地图上要不要画击杀区（现在由图例「任务标记 > 击杀区」控制），
  // killOnly = 列表里要不要只看有击杀区的任务。
  killOnly: false,
  taskColors: false,      // 同一张图多个已勾选、有地点的任务用不同颜色（默认关）
  logSync: true,          // 日志识别任务：自动同步任务栏/任务线（默认开）
  pendingCutoff: null,   // 转生弹窗里用户点「删除」时要写的切点 {mode, at}
  peerCheckedOnly: false, // 只看队友勾选的任务（房间共享的勾选）
  showDone: false,        // 勾上 = 把已完成的任务也放出来并置顶（不再"只看已完成"；默认藏起来）
  showIgnored: false,     // 只看「不想做/失败」的任务（同上；这也是撤销放弃的唯一入口）
  groupByTrader: true,    // 按商人分组显示（关掉 = 一张平铺的列表）
  trader: '', levelMax: 0, query: '', opacity: 0.25,
  carryOpen: true,        // 底栏「本图要带」是否展开
};
const MAX_DRAWN_TASKS = 40; // 一张图上同时画太多任务会糊成一片，超出只在列表里提示

/** 已经处理过的转生提示（key = 模式@切点时间戳），避免每次刷新都弹 */
const prestigeDismissed = new Set();

/**
 * 用户**主动取消勾选**过的任务 id（用户 2026-11-30）。
 * 用途：日志识别把这些任务又勾回来时，弹一条横栏提醒——
 * 光靠"取消勾选"是拦不住日志的，必须让他把它们放进「不想做/失败」。
 */
const userUnchecked = new Set();

const quest = {
  dump: null,
  tradersById: new Map(),
  checked: new Set(),
  // 三个模式各一份进度（checked/done/skip/ignored）。上面那个 checked 是**当前模式**的引用，
  // 切模式时由 applyQuestProgress() 换过去 —— 所以别在别处整体重设 quest.checked。
  byMode: null,
  progressMode: null,    // 当前这套进度属于哪个模式（'regular' | 'pve' | 'pvps'）
  hiddenObjectives: new Set(), // 被用户"取消勾选"的目标 id（这些目标的地点不画到图上）
  // 已经处理过的「清空任务进度」事件（mode@时间戳）：主进程那边万一重放，别反复清空 + 反复弹提示
  resetSeen: new Set(),
  // 已经按哪个转生切点清过进度（mode -> 切点毫秒）。**必须落盘**：
  // 切点是持久化的，重启后渲染层会从存档把上一世的勾选读回来，只有"切点变了"才清一次；
  // 不落盘就会每次启动都清，用户重启后手动勾的任务全被抹掉（2026-12-02）。
  cutoffSeen: {},
  ui: { ...QUEST_UI_DEFAULT },
  peerIdx: { ids: new Set(), byTask: new Map(), byPeer: new Map() }, // 队友勾选的任务（房间共享）
  expanded: new Set(),
  collapsedTraders: new Set(),
  taskColors: new Map(), // 当前地图已勾选、有地点的任务 -> 颜色（至少 2 个才启用）
  colorCoded: false,
  lastMapId: '__none__',
  loading: null,
  guides: null,          // data/task-guides.json（eftarkov 中文 Wiki 离线快照）
  guidesLoading: null,
  guideMeta: null,
  priceIndex: null,      // data/price-index.json（只有价格，~0.3MB）：算"任务要交的物资值多少钱"
  priceIndexLoading: null,
  saveTimer: null,
  searchTimer: null,
};
window.__quest = quest; // 可视化自检用（tools/verify-quests.js）

/**
 * 勾选 / 取消勾选一个任务的**唯一写入口**（`quest.checked` 只管"任务栏里还有它"）。
 *
 * 这里维护一条不变式：**勾选 与「不想做/失败」互斥**。
 *  - 勾上 = 我还在做它 -> 顺手把「不想做/失败」摘掉（截图识别出它在任务栏里，就是最硬的证据）；
 *  - 取消勾选 = 不画到图上了，「不想做/失败」标记不受影响（那是用户自己的决定）。
 * 反方向（标「不想做/失败」-> 自动取消勾选）在 qlSetTaskIgnored 里做，因为那儿才是语义源头。
 * @returns {boolean} 值有没有真的变
 */
function setQuestChecked(taskId, on) {
  const id = String(taskId == null ? '' : taskId);
  if (!id) return false;
  const want = Boolean(on);
  if (quest.checked.has(id) === want) return false;
  if (want) {
    quest.checked.add(id);
    questLine.ignored.delete(id);
  } else {
    quest.checked.delete(id);
    // 记住是**用户自己**取消的：日志识别再勾回来时要提示他换「不想做/失败」
    userUnchecked.add(id);
  }
  qlRepaintSoon();   // 勾选/取消勾选也会改任务线的「进行中」和红色删除线
  return true;
}

/** 展开/收起任务侧边栏（面板、顶栏按钮、信息卡片让位 三处状态保持一致） */
function setQuestPanelOpen(open) {
  $('#quest-panel').classList.toggle('collapsed', !open);
  $('#btn-quests').classList.toggle('active', Boolean(open));
  document.body.classList.toggle('quest-open', Boolean(open));
  quest.ui.open = Boolean(open);
}

/**
 * 把某个模式的进度挂到"当前"这几个集合上（切模式 / 初始化都走它）。
 *
 * 关键点：`quest.checked` / `questLine.done|skip|ignored` 拿到的是 byMode 里那几个 Set 的
 * **同一个引用**，所以后面的增删直接落在对应模式的存档上，不用再同步一次。
 * 反过来说：**别整体重设这几个变量**（`quest.checked = new Set()` 这种），
 * 那样就切断了和 byMode 的连接，改动会丢。
 */
function applyQuestProgress(mode) {
  const m = normMode(mode);
  if (!quest.byMode) quest.byMode = loadProgressByMode((state.cfg && state.cfg.quests) || {});
  const p = quest.byMode[m];
  quest.progressMode = m;
  quest.checked = p.checked;
  questLine.done = p.done;
  questLine.skip = p.doneSkip;
  questLine.ignored = p.ignored;
  // 不变式：**已完成 ⇒ 不在任务栏**（地图上也不画它的标记）。
  // 历史存档里两个集合会同时命中（旧版本只在 advance 那条路上取消勾选，前置连带 /
  // 勾选推断标上的 done 会把勾选留在原地，用户 2026-12-25 报的那 9 个就是这么来的），
  // 初始化 / 切模式时顺手清一次，任务栏的勾和地图上的标记才不会各说各话。
  for (const id of p.done) p.checked.delete(id);
  return m;
}

/**
 * 把主进程从日志算出的任务快照落到**当前模式**的任务栏/任务线。
 * 只读快照，按模式取自己那一份；unknown 不碰。
 */
/**
 * 清空当前模式的全部任务状态（用户 2026-11-30：设了转生切点之后，
 * 勾选 / 已完成 / 失败 必须一起清 —— 只靠日志快照重建是不够的，
 * quest.checked 是用户点出来的，日志里没有它）。
 */
/**
 * 清空**指定模式**的四个进度集合，返回清掉的项数。
 *
 * 按模式清而不是直接清 `quest.checked`：切到别的模式时收到 questReset，
 * 清当前模式就清错了人（原来的写法有这个问题，只是很少被踩到）。
 */
function wipeModeProgress(mode) {
  const p = quest.byMode && quest.byMode[normMode(mode)];
  if (!p) return 0;
  let n = 0;
  for (const s of [p.checked, p.done, p.doneSkip, p.ignored]) {
    if (s && s.size) { n += s.size; s.clear(); }
  }
  return n;
}

function resetQuestProgress(info) {
  try {
    const mode = normMode((info && info.mode) || quest.progressMode || state.gameMode);
    // 记下"这个切点已经处理过"：重启后 applyQuestLogProgress 靠它判断要不要再清一次
    const at = Number(info && info.at) || 0;
    if (at > 0) quest.cutoffSeen[mode] = at;
    const n = wipeModeProgress(mode);
    // 清的是当前模式才需要重画；切过去时 applyQuestProgress 会自己换集合
    if (mode === quest.progressMode) {
      refreshQuests();
      qlRepaintSoon();
    }
    saveQuestCfg();
    // 已经空了（applyQuestLogProgress 可能先清过）就别再弹一次提示
    if (n) {
      const extra = info && info.removed ? `（清掉 ${info.removed} 条转生前日志）` : '';
      storyToast(`已清空任务勾选 / 已完成 / 失败${extra}`);
    }
  } catch {}
}

/**
 * 设置页「目录」卡片里那行状态：上次读取的时间 + 攒了多少条任务事件。
 *
 * 用户 2026-12-01 要求把日志识别的控件挪到目录卡片里，那"现在到底读没读到"
 * 就得有个地方能看见 —— 不然开关亮着、日志目录填错，界面上一点提示都没有。
 */
function paintLogState() {
  // 转生切点先画：它跟"读没读到"没关系，没进度的时候也得显示
  paintLogCutoff();
  paintPrestigeDenyBtn();
  const el = $('#set-log-state');
  if (!el) return;
  const p = state.questLogProgress;
  if (!p || !p.at) {
    el.textContent = '还没读到日志。确认上面的日志目录填对了。';
    return;
  }
  const t = new Date(p.at).toLocaleTimeString('zh-CN', { hour12: false });
  const mode = normMode(quest.progressMode || state.gameMode);
  const mm = p.modes && p.modes[mode];
  // 用**当前模式过滤后**的条数，不要用 p.count（那是全模式、全时间扫到的原始条数）——
  // 设了转生切点后它仍显示 18 条，用户以为软件又全读了一遍（2026-12-01 报的）。
  const n = mm && Number.isFinite(mm.count) ? mm.count : (Number(p.count) || 0);
  const off = quest.ui && quest.ui.logSync === false;
  el.textContent = `${off ? '已暂停 · ' : ''}上次读取 ${t} · ${n} 条生效的任务事件`;
}

/** 毫秒 -> 「2026/12/1 10:00」（本地时区，到分钟就够了） */
function fmtMinute(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 「已识别到转生：只识别 X 之后的日志」（用户 2026-12-01）。
 *
 * 没有这行的话，用户设完切点只会看到任务少了一堆，却不知道是软件主动不读的。
 * 只在**当前模式真的设了切点**时显示 —— 切到别的模式（没设切点）就该收起来。
 */
function paintLogCutoff() {
  const el = $('#set-log-cutoff');
  if (!el) return;
  const p = state.questLogProgress;
  const mode = normMode(quest.progressMode || state.gameMode);
  const cut = Number(p && p.modes && p.modes[mode] && p.modes[mode].cutoff);
  if (!Number.isFinite(cut) || cut <= 0) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.hidden = false;
  el.innerHTML = `已识别到转生（${escapeHtml(modeLabel(mode))}）：`
    + `<b>只识别 ${escapeHtml(fmtMinute(cut))} 之后的日志</b>，更早的任务通知不再计入。`
    + '要换时间点上面的「我转生了」。';
}

/**
 * 「我没转生」按钮（用户 2026-12-02）：**只有真的检测到转生才出现**。
 *
 * 它是给"软件判断错了"用的 —— 点了撤销切点、记住这次判断，以后不再问。
 * 用户已经否过一次的那个转生时刻不再显示（否则这颗按钮一直挂着，像个坏掉的开关）。
 */
function paintPrestigeDenyBtn() {
  const btn = $('#set-log-not-prestige');
  if (!btn) return;
  const p = state.questLogProgress;
  const mode = normMode(quest.progressMode || state.gameMode);
  const m = p && p.modes && p.modes[mode];
  const pres = m && m.prestige;
  // **只按"检测到转生"显示**（用户 2026-12-02：「'我没转生'按一次就消失了，
  // 重启软件、重新设置转生都不能再按」）。`prestigeDenied` 只管**自动弹窗**要不要
  // 再打扰，绝不能拿它隐藏按钮 —— 否则用户否认一次后，这颗"反悔/重设"的入口
  // 就永久消失了，重启也回不来。
  //
  // 2026-12-02 第二次修（用户：「点击只读取转生后日志后，我没转生按钮消失了，
  // 而且找不回来」）：光看 `prestige` 不够。用户点「只读取转生后日志」后，
  // `quest:log-cutoff` 会把切点前的事件从 questLogEvents 里**真删掉**
  // （见 main.js 里那段 filter），这个模式一条不剩 → rebuildQuestLogProgress 走
  // "有切点没事件"那一支，`prestige` 被写成 null → 按钮跟着消失。
  // 而事件已经删了，`detectPrestige` 再也算不出转生，重启都回不来。
  //
  // 切点本身就是"软件认定你转生了"的产物：**只要它在，就得留一个反悔入口**。
  const hasCutoff = !!(m && Number(m.cutoff) > 0);
  const detected = !!(pres && pres.prestige) || hasCutoff;
  btn.hidden = !detected;
}

function applyQuestLogProgress(data) {
  state.questLogProgress = data || null;
  paintLogState();
  if (!data) return false;
  // 主进程清掉了转生切点（换了日志目录）：内存里的「已处理」标记一起清掉，
  // 否则下次 saveQuestCfg 又把旧值写回去，以后新设的切点不会触发清空上一世进度。
  if (data.cutoffCleared && Object.keys(quest.cutoffSeen).length) {
    quest.cutoffSeen = {};
    saveQuestCfg();
  }
  if (!quest.dump || !quest.ui || quest.ui.logSync === false) return false;
  const mode = normMode(quest.progressMode || state.gameMode);
  const m = data.modes && data.modes[mode];
  if (!m) return false;

  // ---- 转生切点变过：先清掉这个模式上一世的进度（用户 2026-12-02）----
  // 用户原话：「如果选择的转生时间之后一个日志都没有，会出现 bug」。
  // 主进程那边确实算出了 0 条（count=0），但渲染层的勾选/已完成是从本地存档恢复的，
  // 下面这套逻辑只加不减，于是任务列表还是上一世全勾着，跟「0 条生效」自相矛盾。
  //
  // 判据必须是「切点是否变过」而不是「这次有没有事件」：切点落在 settings 里、重启后还在，
  // 用后者的话，用户重启后重新勾的任务会被反复清掉。`cutoffSeen` 跟着存档走。
  const cut = Number(m.cutoff) || 0;
  if (!cut) {
    // 撤销切点：把标记删掉，下次再设同一个时间还要能清一次
    if (quest.cutoffSeen[mode]) {
      delete quest.cutoffSeen[mode];
      saveQuestCfg();
    }
  } else if (Number(quest.cutoffSeen[mode]) !== cut) {
    quest.cutoffSeen[mode] = cut;
    const wiped = wipeModeProgress(mode);
    // 当场设切点时主进程**先**广播 questReset（那边已经清过并弹过提示），这里静默收尾；
    // 重启后没有人再发 questReset，才由这里补清 —— 这正是以前漏掉的那条路。
    const handledByReset = quest.resetSeen.has(`${mode}@${cut}`);
    saveQuestCfg();
    if (wiped) {
      refreshQuests();
      qlRepaintSoon();
      if (!handledByReset) {
        showQuestNotice(`转生切点（${fmtMinute(cut)}）之后没有任务日志，已清空上一世的任务进度`);
      }
    }
  }

  const known = new Set((quest.dump.tasks || []).map((t) => t.id));
  let changed = false;
  const add = (set, id) => {
    if (!known.has(id) || set.has(id)) return;
    set.add(id);
    changed = true;
    // **用户刚取消、日志又勾回来**：弹横栏告诉他正确的取消方式（用户 2026-11-30）
    if (set === quest.checked && userUnchecked.has(id)) {
      const task = (quest.dump.tasks || []).find((t) => t.id === id);
      const name = (task && task.name) || id;
      showQuestNotice(`由于日志识别，${name} 又被勾上了。想取消请把它放进「不想做/失败」`);
      userUnchecked.delete(id);   // 提示过一次就够，别每次重建都弹
    }
  };
  const del = (set, id) => {
    if (set.delete(id)) changed = true;
  };
  for (const id of m.done || []) {
    // **用户标了「不想做/失败」的，日志一个字都不许改**（用户 2026-11-30 明确要求）。
    // 原来这里会 del(ignored)/del(skip)，等于日志把用户的决定推翻了。
    if (questLine.ignored.has(id) || questLine.skip.has(id)) continue;
    add(questLine.done, id);
    del(quest.checked, id);
  }
  for (const id of m.failed || []) {
    add(questLine.ignored, id);
    del(quest.checked, id);
  }
  for (const id of m.checked || []) {
    // skip（不想做）也要跳过 —— 原来只挡了 done/ignored，日志会把"不想做"删掉
    if (questLine.done.has(id) || questLine.ignored.has(id) || questLine.skip.has(id)) continue;
    add(quest.checked, id);
  }
  // 剧情步骤也吃日志（用户 2026-11-21）：objId 本身就是任务 id，done 里出现就把那一步勾上。
  // 只处理**当前模式**的进度（和上面的任务进度同一个口径）。
  let storyChanged = false;
  if (story.index && story.index.size) {
    for (const id of m.done || []) {
      const hits = story.index.get(String(id));
      if (!hits) continue;
      for (const h of hits) {
        if (story.checked.has(h.key)) continue;
        story.checked.add(h.key);
        storyChanged = true;
      }
    }
  }
  if (storyChanged) {
    saveStoryCfg();
    const sdlg = $('#story-dialog');
    if (sdlg && sdlg.open) {
      const sl = ((story.data && story.data.storylines) || []).find((x) => x.id === story.current);
      if (sl) renderStorySteps(sl);
    }
  }

  if (changed) {
    saveQuestCfg();
    refreshQuests();
    if (questLine.lines) qlRepaintSoon();
  }
  return changed || storyChanged;
}

/** 切模式：换集合 + 把跟"进度"有关的界面全部重画一遍 */
function applyQuestMode(mode) {
  // 初始化还没跑（第一次广播可能先到）：initQuests() 会用当时的 state.gameMode 自己对齐
  if (!quest.byMode) return;
  // 换模式 = 上一条提示说的那套进度已经不作数了，先收起来（用户 2026-12-01：提示位置固定且要及时消失）
  hideNotice();
  const m = applyQuestProgress(mode);
  // 剧情进度也按模式分开：换集合 + 弹窗开着就重画
  applyStoryProgress(mode);
  // 剧情弹窗开着就按新模式的进度重画（列表页算的是每条线完成了几步，也要重算）
  const sdlg = $('#story-dialog');
  if (story.data && sdlg && sdlg.open) {
    if (story.current) renderStorySteps(story.data.storylines.find((x) => x.id === story.current) || null);
    else renderStoryList();
  }
  // 切模式后，如果已经收到过日志快照，把该模式那一份立刻套上。
  if (state.questLogProgress) applyQuestLogProgress(state.questLogProgress);
  // 启动时补一次转生检测（识别一直开着的用户原来永远看不到弹窗）
  checkPrestigeOnStartup();
  // 任务面板列表 + 地图上的任务点 + 图例计数 + 地图下拉 + 底栏「本图要带」一起重来
  if (quest.dump) refreshQuests();
  // 任务线弹窗：进度换了，列表/连线图的勾选态全要重画
  if (questLine.lines) qlRender();
  // 藏身处等级每个模式一套：设置页开着就把那些下拉重画（值不一样）
  const dlg = $('#settings-dialog');
  if (dlg && dlg.open) renderHideoutLevels();
  return m;
}

/**
 * 转生确认（用户 2026-11-22）：**只在检测到转生时**单独弹，不再混进「日志识别任务」的风险提示。
 *
 * 四个选项：
 *   - 取消：这次不开识别；
 *   - 不删除继续识别：什么都不动，照常识别（旧任务会被当成进行中）；
 *   - 只读取转生后日志：写切点，不动文件；
 *   - 删除转生前日志（谨慎）：删会话目录 + 写切点。
 *
 * @returns {Promise<'cancel'|'keep'|'cutoff'|'delete'|'skip'>} skip = 没检测到转生 / 已经处理过
 */
/**
 * 处理转生弹窗的结果：写切点 + 清空任务状态。
 * 从 logSyncBtn 的处理块里抽出来的（用户 2026-11-30：启动时也要检测，得复用）。
 */
async function handlePrestigeResult(pres) {
  // 双保险：即使有旧的弹窗/缓存路径把 'delete' 送进来，也绝不执行删除。
  // 界面上那颗按钮已经永久禁用了，这里再挡一道，免得"点了之后其他按钮也失效"。
  if (pres === 'delete') {
    quest.pendingCutoff = null;
    notice('删除转生前日志暂不可用（测试版，误删不可恢复）。请用「只读取转生后日志」。',
      { ttl: 6000, warn: true });
    return;
  }
  if (pres !== 'cutoff' && pres !== 'manual') { quest.pendingCutoff = null; return; }
  const c = quest.pendingCutoff;
  quest.pendingCutoff = null;
  if (!c) return;
  try {
    const r = await api.questLogCutoff({ mode: c.mode, at: c.at, deleteFiles: pres === 'delete' });
    if (pres === 'delete') storyToast(`已删除 ${(r && r.deleted) || 0} 个转生前的会话日志`);
    else if (pres === 'manual') storyToast('已按你选的时间只读取转生后的日志');
    else storyToast('已设置：只读取转生后的日志');
  } catch { /* 存不下来就照常识别，别把功能拦死 */ }
  // 切点定了就清空这一世之外的所有任务状态（主进程只过滤日志事件，
  // 渲染层的 quest.checked 是用户手点的、不在日志里）
  try {
    quest.checked.clear();
    if (questLine.done) questLine.done.clear();
    if (questLine.skip) questLine.skip.clear();
    if (questLine.ignored) questLine.ignored.clear();
    refreshQuests();
    saveQuestCfg();
    qlRepaintSoon();
  } catch { /* 清不掉也别拦着识别 */ }
}

/**
 * **启动时也检测一次转生**（用户 2026-11-30 报「没识别出来我转生」）。
 *
 * 原来只有点「开启日志识别」那一刻才调 askPrestigeNotice —— 识别一直开着的用户
 * 永远不会看到这个弹窗。日志里明明有两批新手任务，界面却一声不吭。
 * 这里在启动 3.5 秒后（等日志扫完、进度建好）主动问一次，用户点了就照常处理。
 */
function checkPrestigeOnStartup() {
  setTimeout(async () => {
    try {
      if (!quest.ui || quest.ui.logSync === false) return;   // 没开识别就不打扰
      if (!state.questLogProgress) return;
      const pres = await askPrestigeNotice();
      if (pres === 'cancel') return;
      await handlePrestigeResult(pres);
    } catch (e) {
      console.warn('[prestige] 启动检测失败', e);
    }
  }, 3500);
}

/**
 * 毫秒 -> `<input type="datetime-local">` 的 value（本地时区，**精确到分钟**）。
 * 转生时间不需要秒：多一位反而难填，`step=60` 也要求值是分钟粒度（用户 2026-12-01）。
 */
function toLocalInput(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 转生提示。
 * @param {{force?:boolean}} [opts] force = 用户自己点「我转生了」，没自动检测到也照弹
 * @returns {Promise<'cancel'|'keep'|'cutoff'|'delete'|'skip'>} skip = 没检测到转生 / 已经处理过
 */
async function askPrestigeNotice(opts = {}) {
  const force = Boolean(opts && opts.force);
  const mode = normMode(quest.progressMode || state.gameMode);
  const prog = state.questLogProgress && state.questLogProgress.modes && state.questLogProgress.modes[mode];
  const pres = (prog && prog.prestige) || null;
  quest.pendingCutoff = null;
  const detected = Boolean(pres && pres.prestige);
  // 自动检测没认出转生、但用户自己点了「我转生了」——照样让他设切点
  if (!detected && !force) return 'skip';
  if (detected && prog.cutoff && !force) return 'skip';
  // 用户说过"我没转生"（用户 2026-12-02）：同一个转生时刻不再问。
  // force 例外 —— 那是用户自己又点了「我转生了」，说明他改主意了。
  const deniedAt = Number(prog && prog.prestigeDenied) || 0;
  if (!force && detected && deniedAt > 0 && deniedAt === Number(pres.at)) return 'skip';
  // **同一个切点只弹一次**（用户 2026-11-28：原来每次点按钮刷新任务都会再弹一遍）。
  // 按"模式 + 切点时间戳"去重：用户处理过之后就不再骚扰，真又转生一次（时间戳变了）才重弹。
  // 手动点「我转生了」不算打扰，不看这个账本。
  const presKey = `${mode}@${(pres && pres.at) || 0}`;
  if (!force && prestigeDismissed.has(presKey)) return 'skip';
  const dlg = $('#prestige-dialog');
  if (!dlg || typeof dlg.showModal !== 'function') return 'skip';
  if (dlg.open) return 'skip';
  // 一旦真的弹出来就记账：同一个切点不再重复打扰（用户 2026-11-28）
  if (!force) prestigeDismissed.add(presKey);

  const label = mode === 'regular' ? 'PVP' : mode === 'pvps' ? 'PVPS' : 'PVE';
  const fmt = (ms) => (ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '时间未知');
  // **别写成 `Number.isFinite(Number(pres && pres.at)) && Number(pres.at) > 0`**：
  // 前半句对 null 是安全的（Number(null)=0），但后半句 `Number(pres.at)` 在 pres 为 null
  // 时直接抛 TypeError，整个 askPrestigeNotice 挂掉 —— 弹窗不出现、异常被
  // unhandledrejection 吞掉，表现就是「PVP 模式下点『我转生了』没反应」
  // （用户 2026-12-02 报的；PVP 没有对应日志事件时 pres 就是 null）。
  const atMs = Number(pres && pres.at);
  const hasAt = Number.isFinite(atMs) && atMs > 0;

  // 顶上两行结论（用户 2026-12-01）：转生时间 / 转生过几次。
  // 次数按"新手任务接取了几批"算 —— 三批 = 玩过三辈子 = 转生两次。
  const whenEl = $('#prestige-when');
  // **多次转生**（用户 2026-12-01）：日志里能认出几次就给几个时刻，升序。
  const times = Array.isArray(pres && pres.prestiges)
    ? pres.prestiges.map(Number).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b)
    : [];
  if (whenEl) {
    if (hasAt) {
      whenEl.textContent = times.length > 1 ? `${fmt(pres.at)}（最近一次）` : fmt(pres.at);
    } else {
      whenEl.textContent = '需要你手动指定';
    }
    whenEl.classList.toggle('unknown', !hasAt);
  }
  const histRow = $('#prestige-hist-row');
  const histEl = $('#prestige-hist');
  if (histRow && histEl) {
    // 只有一次转生时不摆这一行 —— 上面已经写着了，重复一遍是噪音
    histRow.hidden = times.length < 2;
    if (times.length >= 2) {
      histEl.textContent = times.map((t, i) => `${i + 1}. ${fmt(t)}`).join('   ');
      histEl.title = `日志里认出 ${times.length} 次转生（新手任务接了 ${times.length + 1} 批）`;
    }
  }
  const countEl = $('#prestige-count');
  if (countEl) {
    const batches = Number(pres && pres.batches) || 0;
    if (detected && batches >= 2) {
      countEl.textContent = `${batches - 1} 次`;
      countEl.title = `日志里有 ${batches} 批新手任务接取，说明这个模式玩过 ${batches} 世`;
      countEl.classList.remove('unknown');
    } else {
      countEl.textContent = '手动标记';
      countEl.title = '自动检测没认出批次，是你自己点的「我转生了」';
      countEl.classList.add('unknown');
    }
  }

  // 检测依据：用户 2026-11-22 放宽成"任何任务接取过两次"，所以把那个任务点名说出来
  const rep = (pres && pres.repeated && pres.repeated[0]) || null;
  const why = rep
    ? `日志里「${rep.name}」被接取过 ${rep.count} 次`
    : '日志里有任务被重复接取过';
  // 切点能不能自动定，分三种情况说清楚（见 src/prestige.js 的注释）
  const boundary = pres && pres.source === 'starter'
    ? `这一世按六个新手任务最近一批的时间算：${fmt(pres.at)}`
    : pres && pres.source === 'single'
      ? '只找到一批新手任务记录，分不清哪次才是转生 —— 请手动选择转生时间'
      : '日志里没有新手任务记录，请手动选择转生时间';

  const text = $('#prestige-text');
  if (text) {
    text.textContent = detected
      ? `检测到你转生过（${label}）。${why}，说明上一世的通知还留在日志里 —— `
        + `直接识别会把那些旧任务当成「还在做」，结果是错的。${boundary}。`
      : `你标记了转生（${label}）。选一个转生时间，软件就不再读那之前的任务通知 —— `
        + `不然上一世的任务会被当成「还在做」。`;
  }

  // 手动选时间：有自动切点就预填它；没有就**填当前时间**（用户 2026-12-01）——
  // 大多数人就是"刚转生完"来点的，预填现在只需改个分钟数，比从空白日历一路点下来省事。
  const manualBox = $('#prestige-manual');
  const timeInput = $('#prestige-time');
  if (timeInput) timeInput.value = toLocalInput(hasAt ? pres.at : Date.now());
  if (manualBox) manualBox.hidden = hasAt;

  // 转生过多次：把历次时刻摆成小按钮，点一下就填进上面（省得手打）
  const picks = $('#prestige-picks');
  if (picks) {
    picks.textContent = '';
    if (times.length >= 2) {
      picks.hidden = false;
      const tip = document.createElement('span');
      tip.className = 'prestige-picks-tip';
      tip.textContent = '点一下填入：';
      picks.appendChild(tip);
      times.forEach((t, i) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'prestige-pick';
        b.dataset.at = String(t);
        b.textContent = `${i + 1}. ${fmt(t)}`;
        b.title = `用第 ${i + 1} 次转生的时间当切点`;
        picks.appendChild(b);
      });
    } else {
      picks.hidden = true;
    }
  }


  // 没有切点就不许"只读取"/"删除" —— 否则等于把整份日志都作废
  const cutoffBtn = dlg.querySelector('button[value="cutoff"]');
  const deleteBtn = dlg.querySelector('button[value="delete"]');
  if (cutoffBtn) cutoffBtn.disabled = !hasAt;
  // 「删除转生前日志」**永久禁用**（用户 2026-12-01：它应该完全点不了）。
  //
  // 转生识别还是测试版，误判的代价是把用户真实日志整段删掉、不可恢复；
  // 而「只读取转生后日志」不动任何文件，效果一样。留着这颗按钮只是让人误点。
  // 主进程的 deleteFiles 分支保留（以后识别稳了可以再放开），但界面这条路彻底封死。
  if (deleteBtn) {
    deleteBtn.disabled = true;
    deleteBtn.title = '识别还是测试版，删除不可恢复 —— 这一项暂不可用。请用「只读取转生后日志」。';
  }

  quest.pendingCutoff = { mode, at: hasAt ? pres.at : null };

  const ret = await new Promise((resolve) => {
    const onClose = () => {
      dlg.removeEventListener('close', onClose);
      resolve(dlg.returnValue || 'cancel');   // Esc 关闭 = 取消
    };
    dlg.returnValue = '';
    dlg.addEventListener('close', onClose);
    dlg.showModal();
  });

  // 用户可能在输入框里改过时间：以输入框为准（cutoff / delete / manual 都走这里）
  if (ret === 'cutoff' || ret === 'delete' || ret === 'manual') {
    const picked = timeInput && timeInput.value ? new Date(timeInput.value).getTime() : NaN;
    if (Number.isFinite(picked) && picked > 0) quest.pendingCutoff = { mode, at: picked };
  }
  return ['cancel', 'keep', 'cutoff', 'delete', 'manual'].includes(ret) ? ret : 'cancel';
}

/** 「手动选择转生时间」：展开时间输入框，确认后把切点换成用户选的那个 */
function wirePrestigeManual() {
  const btn = $('#prestige-manual-btn');
  const box = $('#prestige-manual');
  const input = $('#prestige-time');
  const ok = $('#prestige-time-ok');
  const dlg = $('#prestige-dialog');
  if (!btn || !box || !input || !ok || !dlg) return;
  // 历次转生的小按钮是每次弹窗时动态生成的，所以用事件委托挂在容器上
  const picks = $('#prestige-picks');
  if (picks) {
    picks.addEventListener('click', (e) => {
      const b = e.target && e.target.closest ? e.target.closest('.prestige-pick') : null;
      if (!b) return;
      const ms = Number(b.dataset.at);
      if (Number.isFinite(ms) && ms > 0) input.value = toLocalInput(ms);
      input.focus();
    });
  }
  btn.addEventListener('click', () => {
    box.hidden = false;
    if (!input.value) input.value = toLocalInput(Date.now());   // 兜底：永远是"现在"，不留空
    input.focus();
  });
  // 手动填了有效时间就放开「只读取转生后日志」（用户 2026-12-02）。
  // 原来那颗按钮只看**自动检测到的时间**：PVP 这类没有对应日志事件的模式永远没有自动时间，
  // 按钮一直是灰的，用户以为整条流程点不动 —— 其实手动框里填个时间就能用。
  input.addEventListener('input', () => {
    const ms = new Date(input.value).getTime();
    const cut = dlg.querySelector('button[value="cutoff"]');
    if (cut) cut.disabled = !(Number.isFinite(ms) && ms > 0);
  });
  ok.addEventListener('click', () => {
    const ms = new Date(input.value).getTime();
    if (!Number.isFinite(ms) || ms <= 0) {
      input.focus();
      return;
    }
    if (quest.pendingCutoff) quest.pendingCutoff = { ...quest.pendingCutoff, at: ms };
    dlg.returnValue = 'manual';
    dlg.close();
  });
}


// 顶层接线（脚本在 body 末尾加载，DOM 已就绪）
wirePrestigeManual();

function initQuests() {
  const cfg = (state.cfg && state.cfg.quests) || {};
  quest.ui = { ...QUEST_UI_DEFAULT, ...cfg };
  quest.hiddenObjectives = new Set(Array.isArray(cfg.hiddenObjectives) ? cfg.hiddenObjectives : []);
  view.setQuestOpacity(quest.ui.opacity);

  // 进度按模式分开（用户 2026-11-12）：三份独立存档，切模式就换一套集合。
  // 全读进内存（每个模式四个 Set，几百个 id，很小），切模式时不用等配置往返。
  quest.byMode = loadProgressByMode(cfg);
  // 上次按哪个切点清过进度：跟着存档走，否则每次重启都会把用户重勾的任务清掉
  quest.cutoffSeen = { ...(cfg.cutoffSeen || {}) };
  applyQuestProgress(state.gameMode);
  if (state.questLogProgress) applyQuestLogProgress(state.questLogProgress);

  // 任务线（questline）的视图状态：展开的线 / 自动隐藏 / 单步线 / 列表还是连线图
  questLine.expanded = new Set(Array.isArray(cfg.lineExpanded) ? cfg.lineExpanded : []);
  questLine.autoHide = cfg.lineAutoHide !== false;
  questLine.showSingle = Boolean(cfg.lineSingle);
  // 视图：默认列表（一条线一条线地打勾最顺手），连线图当"看前置关系"的备选
  questLine.view = cfg.lineView === 'graph' ? 'graph' : 'list';
  qlInit();

  const panel = $('#quest-panel');
  // 窄视口（高 DPI 缩放时 CSS 视口可能只有 ~950px）先收起，别把地图挤没了（与图例面板一致）
  setQuestPanelOpen(quest.ui.open !== false && window.innerWidth >= 1180);

  // 顶栏开关
  $('#btn-quests').addEventListener('click', () => {
    setQuestPanelOpen(panel.classList.contains('collapsed'));
    saveQuestCfg();
  });
  $('#quest-close').addEventListener('click', () => {
    setQuestPanelOpen(false);
    saveQuestCfg();
  });

  // 日志识别任务：默认开；按钮只负责暂停/恢复。结果由主进程广播，按当前模式落地。
  const paintLogSync = () => {
    const on = quest.ui.logSync !== false;
    const btn = $('#quest-log-sync');
    if (btn) btn.classList.toggle('active', on);
    // 设置页「目录」里那份开关：文案跟着状态走，别让两处显示打架
    const sbtn = $('#set-log-sync');
    if (sbtn) {
      sbtn.classList.toggle('active', on);
      sbtn.textContent = on ? '日志识别任务：开' : '日志识别任务：关';
    }
    paintLogState();
  };
  const applyLogSync = () => {
    if (state.questLogProgress) applyQuestLogProgress(state.questLogProgress);
    api.questLogSync().then((data) => { if (data) applyQuestLogProgress(data); }).catch(() => {});
  };
  /**
   * 开 / 关。任务栏标题和设置页「目录」两个按钮共用这一份逻辑
   * （用户 2026-12-01：控件在设置里也放一份，换目录时顺手就能开）。
   */
  const toggleLogSync = async () => {
    const turningOn = quest.ui.logSync === false;
    // 开启前先过一遍风险提示（转生过的账号 / 日志被清过，识别结果会错或不全）。
    // 只有「开启」才拦：关掉是安全操作，没必要为它弹窗。
    if (turningOn) {
      // ① 先单独问转生（"一定出错"，和"可能出错"的通用风险提示分开，用户 2026-11-22）
      const pres = await askPrestigeNotice();
      if (pres === 'cancel') return;
      await handlePrestigeResult(pres);
    }
    quest.ui.logSync = turningOn;
    paintLogSync();
    saveQuestCfg();
    if (quest.ui.logSync) applyLogSync();
  };

  paintLogSync();
  const logSyncBtn = $('#quest-log-sync');
  if (logSyncBtn) logSyncBtn.addEventListener('click', toggleLogSync);
  const setLogSyncBtn = $('#set-log-sync');
  if (setLogSyncBtn) setLogSyncBtn.addEventListener('click', toggleLogSync);

  // 「重新读取」：换过日志目录、或手动动过日志文件之后，立刻重扫一遍
  const setLogRefresh = $('#set-log-refresh');
  if (setLogRefresh) {
    setLogRefresh.addEventListener('click', async () => {
      const el = $('#set-log-state');
      if (el) el.textContent = '正在重新读取日志…';
      try {
        const data = await api.questLogSync();
        if (data) applyQuestLogProgress(data);
        else paintLogState();
      } catch {
        if (el) el.textContent = '读取失败，看看 app.log 里的 [questlog] 行';
        return;
      }
      // 刚换过目录的话，这份日志里可能就有转生痕迹 —— 和启动时走同一套提示，
      // 不然"重新读取"读完了却什么都不说，用户以为没生效（用户 2026-12-01 要测转生）。
      try {
        const pres = await askPrestigeNotice();
        if (pres !== 'cancel') await handlePrestigeResult(pres);
      } catch { /* 提示失败不影响识别结果 */ }
    });
  }

  // 「我转生了」：不等自动检测，用户自己说转生过就走一遍转生流程
  const setLogPrestige = $('#set-log-prestige');
  if (setLogPrestige) {
    setLogPrestige.addEventListener('click', async () => {
      const pres = await askPrestigeNotice({ force: true });
      if (pres === 'cancel' || pres === 'skip') return;
      await handlePrestigeResult(pres);
      applyLogSync();
    });
  }

  // 「我没转生」（用户 2026-12-02）：软件判断错了。撤销切点 + 记住这次判断，
  // 同一转生时刻以后不再弹窗、也不再显示这颗按钮。
  const setLogNotPrestige = $('#set-log-not-prestige');
  if (setLogNotPrestige) {
    setLogNotPrestige.addEventListener('click', async () => {
      const p = state.questLogProgress;
      const mode = normMode(quest.progressMode || state.gameMode);
      const m = p && p.modes && p.modes[mode];
      // 设了切点之后事件被删干净，`prestige` 会是 null —— 这时用切点时刻当"那次误判的转生时刻"，
      // 否则 at=0，主进程不会记下这次否认（下次检测到同样的痕迹又会来问）。
      const at = Number(m && m.prestige && m.prestige.at) || Number(m && m.cutoff) || 0;
      // 本次会话先记账：主进程落盘回来之前又触发一次检测也不会再弹
      if (at > 0) prestigeDismissed.add(`${mode}@${at}`);
      try { await api.questPrestigeDeny({ mode, at }); } catch { /* 存不下来也别拦着用 */ }
      showQuestNotice(`已记住：${modeLabel(mode)} 没有转生，不会再提示`);
      paintPrestigeDenyBtn();
      paintLogCutoff();
    });
  }
  // 「本图要带」标题栏：点一下收起/展开（清单长的时候给它腾地方，状态记在本机）
  const carryHead = $('#qcarry-head');
  if (carryHead) {
    carryHead.addEventListener('click', () => {
      quest.ui.carryOpen = quest.ui.carryOpen === false;
      applyCarryCollapsed();
      saveQuestCfg();
    });
  }

  // 搜索（防抖，输入时列表实时收窄）。**只重画列表**（listOnly）：
  // 搜索词跟地图标记 / 图例 / 地图下拉 / 「本图要带」都没关系，重算那一坨纯属浪费。
  $('#quest-q').addEventListener('input', (e) => {
    quest.ui.query = e.target.value;
    clearTimeout(quest.searchTimer);
    quest.searchTimer = setTimeout(() => refreshQuests({ listOnly: true }), 120);
  });

  // 筛选 chips
  const chip = (sel, key) => {
    const btn = $(sel);
    btn.classList.toggle('active', Boolean(quest.ui[key]));
    btn.addEventListener('click', () => {
      quest.ui[key] = !quest.ui[key];
      btn.classList.toggle('active', quest.ui[key]);
      refreshQuests();
      saveQuestCfg();
    });
  };
  chip('#qc-map', 'mapOnly');
  chip('#qc-loc', 'locationOnly');
  chip('#qc-checked', 'checkedOnly');
  chip('#qc-peer', 'peerCheckedOnly');
  chip('#qc-done', 'showDone');
  chip('#qc-ignored', 'showIgnored');
  chip('#qc-kill', 'killOnly');
  chip('#qc-group', 'groupByTrader');

  $('#quest-trader').addEventListener('change', (e) => {
    quest.ui.trader = e.target.value;
    refreshQuests();
    saveQuestCfg();
  });
  $('#quest-level').addEventListener('change', (e) => {
    quest.ui.levelMax = Number(e.target.value) || 0;
    refreshQuests();
    saveQuestCfg();
  });
  $('#quest-reset').addEventListener('click', () => {
    // 清**一切**（用户 2026-11-28）：勾选的、完成的、不想做/失败的，连日志识别出来的
    // 那部分也一起清 —— 否则下次日志重建又把 done/failed 灌回来，看起来像"没清掉"。
    const counts = {
      checked: quest.checked.size,
      done: (questLine.done && questLine.done.size) || 0,
      skip: (questLine.skip && questLine.skip.size) || 0,
      ignored: (questLine.ignored && questLine.ignored.size) || 0,
    };
    const total = counts.checked + counts.done + counts.skip + counts.ignored;
    if (!total) return;
    const detail = `勾选 ${counts.checked} · 已完成 ${counts.done} · 不想做/失败 ${counts.skip + counts.ignored}`;
    if (!confirm(`清空全部任务（${detail}）？\n日志识别出来的完成/失败也会一起清掉，地图上的标记同时消失。`)) return;
    quest.checked.clear();
    if (questLine.done) questLine.done.clear();
    if (questLine.skip) questLine.skip.clear();
    if (questLine.ignored) questLine.ignored.clear();
    // 连事件源一起清，否则主进程重建时会把 done/failed 再算出来
    try { api.clearAllQuests && api.clearAllQuests(); } catch {}
    refreshQuests();
    saveQuestCfg();
    // 任务线弹窗开着就一起重画 —— 它按 quest.checked 算「进行中/已完成」，不重画的话
    // 里面还留着刚才那套绿线，得关掉重开才刷新（用户 2026-11-15 报的就是这个）。
    qlRepaintSoon();
  });
  wireQuestShot();

  // 快捷键：Ctrl+F 聚焦搜索框（别和游戏冲突，只在窗口已聚焦时生效）
  window.addEventListener('keydown', (e) => {
    const key = String(e.key || '').toLowerCase();
    if ((e.ctrlKey || e.metaKey) && key === 'f') {
      e.preventDefault();
      setQuestPanelOpen(true);
      $('#quest-q').focus();
      $('#quest-q').select();
    }
  });

  // 后台预取（不阻塞首屏）
  ensureQuestData().then(() => {
    if (state.questLogProgress) applyQuestLogProgress(state.questLogProgress);
    refreshQuests();
  }).catch(() => refreshQuests());
  ensureGuideData();
  ensurePriceIndex(); // 0.3MB，后台预取，任务卡打开时就能算总价
}

/**
 * 每张地图上有几个"我勾选的任务"。
 * 口径和地图上真正画出来的标记一致：走 locationsByMap（击杀区开关也一致），
 * 一个任务在某张图上有多个区域只算 1 个任务。
 */
function checkedCountByMap() {
  if (!quest.dump) return new Map();
  return questCountsByMap(quest.dump.tasks, quest.checked, { showKill: Boolean(quest.ui.showKill) });
}

/** 地图下拉：地图名后面跟"这张图上有几个已勾选任务" */
function renderMapSelect() {
  const sel = $('#map-select');
  if (!sel) return;
  const counts = checkedCountByMap();
  const cur = sel.value;
  const html = '<option value="">-- 选择地图 --</option>' + state.maps
    .filter((m) => m.hasBasemap)
    .map((m) => {
      const n = counts.get(m.id) || 0;
      const tail = n ? `（${n}）` : '';
      const title = n ? ` title="这张图上有 ${n} 个已勾选的任务"` : '';
      return `<option value="${m.id}"${title}>${escapeHtml(m.name)}${tail}</option>`;
    })
    .join('');
  // 内容没变就别重建：每次重建都会把用户正在展开的下拉框关掉
  if (sel.dataset.sig === html) return;
  sel.dataset.sig = html;
  sel.innerHTML = html;
  if (cur) sel.value = cur;
}

/** 载入任务库（只需一次；走 http://app.localhost/ 静态协议，和图标/地图同一套） */
function ensureQuestData() {
  if (quest.dump) return Promise.resolve(quest.dump);
  if (quest.loading) return quest.loading;
  quest.loading = (async () => {
    const res = await fetch('http://app.localhost/data/quests-dump.json');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const dump = await res.json();
    quest.dump = dump;
    // fence 上游叫「商人」，按用户要求显示成「黑商」（复制一份，别改原 dump）
    quest.tradersById = new Map((dump.traders || []).map((t) => [
      t.id, t.slug === 'fence' ? { ...t, name: '黑商' } : t,
    ]));
    // 商人下拉：只列真的有任务的商人
    const used = new Map();
    for (const t of dump.tasks || []) used.set(t.trader, (used.get(t.trader) || 0) + 1);
    const sel = $('#quest-trader');
    const opts = [...quest.tradersById.values()]
      .filter((t) => used.has(t.id))
      .sort((a, b) => traderOrderIndex(a) - traderOrderIndex(b))
      .map((t) => `<option value="${t.id}">${t.name}（${used.get(t.id)}）</option>`)
      .join('');
    sel.innerHTML = `<option value="">全部商人</option>${opts}`;
    sel.value = quest.ui.trader || '';
    $('#quest-level').value = String(quest.ui.levelMax || 0);
    return dump;
  })();
  quest.loading.catch((e) => {
    console.warn('任务数据缺失', e);
  });
  return quest.loading;
}

// ---------------------------------------------------------------------------
// 截图添加任务
//
// 两种来源（用户 2026-11-13）：
//   character = 角色→任务：状态永远「进行中」，整块 OCR 认名字 -> 加进任务栏；
//   trader    = 商人→任务：状态藏在行底色里，主进程按像素切行逐行 OCR，
//               这里按 active / done / failed 落到 任务栏 + 任务线（已完成 / 不想做/失败）。
//
// 「取消」在识别完成后 = 撤销本次所有改动（只回滚这次新加的，不动用户原来的勾选）。
// ---------------------------------------------------------------------------
const questShot = {
  files: [],        // [{name, thumb, w, h}]（顺序即截图顺序）
  busy: false,      // 正在识别：按钮全禁用，避免连点
  stage: 'collect', // collect = 收集/等确定；done = 已识别，等完成/撤销
  mode: 'character',// 'character' | 'trader'
  changes: null,    // 本次落到进度上的改动清单（撤销照单回滚）
};

const QS_TAG = { active: '进行中', done: '已完成', failed: '不想做/失败' };

function qsEmptyChanges() {
  return {
    added: [],        // 新勾进任务栏的
    unchecked: [],    // 因已完成/不想做/失败而从任务栏摘掉的
    doneMarked: [],   // 蓝色行直接标成已完成的
    ignoredMarked: [],// 黑/暗红行标成不想做/失败的
    doneAdded: [],    // 任务线同步推断出来的前置已完成
    skipped: [],      // 状态认不出、没有动进度的任务名
  };
}

function qsSetStatus(text, cls) {
  const el = $('#qs-status');
  if (!el) return;
  el.className = 'qs-status';
  el.textContent = '';
  if (!text) return;
  const span = document.createElement('span');
  if (cls) span.className = cls;
  span.textContent = text;
  el.appendChild(span);
}

/** 单张缩略图卡片。删图要重排编号，所以只有"新图进来"走增量追加 */
function qsThumbBox(f, i) {
  const box = document.createElement('div');
  box.className = 'qs-thumb';
  const img = document.createElement('img');
  img.src = f.thumb || '';
  img.alt = f.name;
  // 缩略图是 base64 大字符串：解码交给合成线程、且只在滚到可见时才解码，
  // 一次收 20 张时不会把主线程卡住（用户点名要优化的第 12 条）。
  img.decoding = 'async';
  img.loading = 'lazy';
  const no = document.createElement('span');
  no.className = 'qs-no';
  no.textContent = String(i + 1);
  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'qs-del';
  del.title = '移除这张';
  del.textContent = '×';
  del.addEventListener('click', async () => {
    if (questShot.busy) return;
    const st = await api.questShotRemove(f.name);
    if (st && st.files) { questShot.files = st.files; qsRenderGrid(); qsCollectHint(); }
  });
  box.append(img, no, del);
  return box;
}

function qsRenderGrid() {
  const grid = $('#qs-grid');
  if (!grid) return;
  grid.innerHTML = '';
  if (!questShot.files.length) {
    const empty = document.createElement('div');
    empty.className = 'qs-empty';
    // 键名跟着设置走：玩家把截图键改成鼠标侧键时，这里也得说侧键
    const keyLabel = shotKeyLabel(state.cfg && state.cfg.autoShot && state.cfg.autoShot.key);
    const where = questShot.mode === 'trader'
      ? '先切到 商人 → 任务 那一栏，把左侧任务列表整列截下来'
      : '先切到 角色 → 任务 那一栏，边滚边截';
    empty.innerHTML = `在游戏里按 <b>${keyLabel}</b>，截图会一张张出现在这里<br>（${where}，不限张数）`;
    grid.appendChild(empty);
    return;
  }
  questShot.files.forEach((f, i) => grid.appendChild(qsThumbBox(f, i)));
}

/**
 * 新截图只追加一张。取消上限之后一次能收几十上百张，每来一张都把整个 grid
 * 拆了重建会越截越卡（O(n²) 次 DOM 创建），这里是唯一走增量的入口。
 */
function qsAppendThumb(f) {
  const grid = $('#qs-grid');
  if (!grid) return;
  const empty = grid.querySelector('.qs-empty');
  if (empty) empty.remove();
  grid.appendChild(qsThumbBox(f, questShot.files.length - 1));
}

function qsCollectHint() {
  if (questShot.stage !== 'collect') return;
  qsSetStatus(questShot.files.length ? `已收 ${questShot.files.length} 张（不限张数），点「确定」开始识别` : '');
}

/** 模式按钮 + 对应的说明文字；识别中/已出结果时不许换模式（会丢掉撤销清单） */
function qsRenderMode() {
  document.querySelectorAll('.qs-mode').forEach((b) => {
    b.classList.toggle('active', b.dataset.qsMode === questShot.mode);
    b.disabled = questShot.busy || questShot.stage === 'done';
  });
  const c = $('#qs-lead-character'), t = $('#qs-lead-trader');
  if (c) c.hidden = questShot.mode !== 'character';
  if (t) t.hidden = questShot.mode !== 'trader';
}

/** 识别结果列表：改了什么 + 存疑的（存疑的一律不动，交给用户自己看） */
function qsRenderResult(res, changes) {
  const el = $('#qs-status');
  if (!el) return;
  el.className = 'qs-status';
  el.innerHTML = '';
  const n = res.matched.length;
  const trader = res.mode === 'trader';
  const bs = res.byStatus || {};
  const head = document.createElement('div');
  head.className = n ? 'ok' : 'warn';
  head.textContent = `识别 ${res.images} 张 · 命中 ${n} 个任务`
    + (trader
      ? `（进行中 ${bs.active || 0} · 已完成 ${bs.done || 0} · 不想做/失败 ${bs.failed || 0} · 状态未定 ${bs.unknown || 0}）`
      : '（加进任务栏）')
    + (res.failed ? ` · ${res.failed} 张没识别出字` : '');
  el.appendChild(head);

  if (n) {
    const ul = document.createElement('ul');
    for (const m of res.matched) {
      const li = document.createElement('li');
      let tag = '';
      if (trader) {
        tag = QS_TAG[m.status]
          ? `<span class="qs-tag t-${m.status}">${QS_TAG[m.status]}</span>`
          : '<span class="qs-tag">状态未定</span>';
      }
      li.innerHTML = `<span class="qs-hit">✓</span>${tag}${escapeHtml(m.name)}`;
      ul.appendChild(li);
    }
    el.appendChild(ul);
  }
  if (trader) {
    const sync = document.createElement('div');
    sync.className = 'ok';
    sync.textContent = `已同步任务线：标记已完成 ${changes.doneMarked.length} 个、不想做/失败 ${changes.ignoredMarked.length} 个，`
      + `并按任务栏里的在做的任务推断出 ${changes.doneAdded.length} 个前置环节已完成。`;
    el.appendChild(sync);
  }
  if (changes.skipped.length) {
    const tip = document.createElement('div');
    tip.className = 'warn';
    tip.textContent = `${changes.skipped.length} 个任务认不出状态，没改进度（右上角徽标没读到，或底色超出四种）：${changes.skipped.slice(0, 8).join('、')}${changes.skipped.length > 8 ? '…' : ''}`;
    el.appendChild(tip);
  }
  if (res.ambiguous && res.ambiguous.length) {
    const tip = document.createElement('div');
    tip.className = 'warn';
    tip.textContent = `有 ${res.ambiguous.length} 行名字相近或同名，认不准是哪个，已跳过（请自己核对）：`;
    el.appendChild(tip);
    const ul = document.createElement('ul');
    for (const a of res.ambiguous.slice(0, 12)) {
      const cands = [...new Set(a.candidates.map((c) => c.name))].join(' / ');
      const li = document.createElement('li');
      li.innerHTML = `<span class="qs-amb">?</span>${escapeHtml(a.line)} <span class="qs-cand">→ ${escapeHtml(cands)}</span>`;
      ul.appendChild(li);
    }
    el.appendChild(ul);
  }
  if (!n && !(res.ambiguous || []).length) {
    const tip = document.createElement('div');
    tip.className = 'bad';
    tip.textContent = trader
      ? '一张都没认出来。确认截图里是「交易 → 任务」那一栏，左侧任务列表要整列在画面里，或者手动改进度。'
      : '一张都没认出来。确认截图里是「角色 → 任务」那一栏（任务名在左半侧），或者手动勾选。';
    el.appendChild(tip);
  }
}

async function qsOpen() {
  if (questShot.busy) return;
  const dlg = $('#quest-shot-dialog');
  if (!dlg) return;
  const st = await api.questShotStart(questShot.mode);
  questShot.files = (st && st.files) || [];
  questShot.stage = 'collect';
  questShot.changes = qsEmptyChanges();
  renderShotKeyHints(); // 说明里的键名跟当前设置走（改过截图键之后打开弹窗也要对）
  qsRenderMode();
  $('#qs-ok').disabled = false;
  $('#qs-cancel').disabled = false;
  $('#qs-ok').textContent = '确定';
  $('#qs-cancel').textContent = '取消';
  qsRenderGrid();
  qsCollectHint();
  if (typeof dlg.showModal === 'function') dlg.showModal();
  else dlg.setAttribute('open', '');
}

/** 换模式 = 重开一轮收集。角色页和商人页的截图混着识别只会互相污染，已收的图直接清掉。 */
async function qsSwitchMode(mode) {
  if (questShot.busy || questShot.stage === 'done') return;
  const m = mode === 'trader' ? 'trader' : 'character';
  if (m === questShot.mode) return;
  questShot.mode = m;
  const st = await api.questShotStart(m);
  questShot.files = (st && st.files) || [];
  questShot.changes = qsEmptyChanges();
  qsRenderMode();
  qsRenderGrid();
  qsCollectHint();
}

async function qsClose() {
  const dlg = $('#quest-shot-dialog');
  await api.questShotStop();
  questShot.files = [];
  questShot.stage = 'collect';
  questShot.changes = null;
  if (dlg && dlg.open) dlg.close();
}

/** 撤销：把这次落到四个集合上的改动按清单原样退回去（用户原来的进度一根手指都不碰） */
function qsUndo(changes) {
  for (const id of changes.added) quest.checked.delete(id);
  for (const id of changes.unchecked) quest.checked.add(id);
  for (const id of changes.doneMarked) questLine.done.delete(id);
  for (const id of changes.doneAdded) {
    questLine.done.delete(id);
    questLine.skip.delete(id);
  }
  for (const id of changes.ignoredMarked) questLine.ignored.delete(id);
  refreshQuests();
  if ($('#questline-dialog') && $('#questline-dialog').open) qlRender();
  saveQuestCfg();
}

/** 取消：识别过就回滚这次全部改动；没识别就直接关 */
async function qsCancel() {
  if (questShot.busy) return;
  if (questShot.stage === 'done' && questShot.changes) qsUndo(questShot.changes);
  await qsClose();
}

/**
 * 识别结果落到进度上。角色页 = 全当「进行中」加进任务栏（老行为，用户说别改）；
 * 商人页 = 棕→任务栏、蓝→已完成、黑/暗红→不想做/失败、状态认不出→不动。
 * 两种模式最后都过一次 qlSyncFromActive()，让任务线跟着任务栏一起对齐。
 */
function qsApplyMatched(res) {
  const changes = qsEmptyChanges();
  const trader = res.mode === 'trader';
  const doneBefore = new Set(questLine.done);
  for (const m of res.matched) {
    const status = trader ? (m.status || '') : 'active';
    if (trader && !status) { changes.skipped.push(m.name); continue; }
    if (status === 'done') {
      // 走 qlSetTaskDone（cascade 默认开）：完成 = 前置按定义也做完了。
      // 原来这里直接 questLine.done.add()，绕过了连带 —— 用户截图识别出「良心作祟 - 1」完成，
      // 前置「声东击西 - 1」「保持领先」却还是未完成（用户 2026-11-15 报的）。
      if (!questLine.done.has(m.id) && qlSetTaskDone(m.id, true, { silent: true })) {
        changes.doneMarked.push(m.id);
      }
      if (quest.checked.delete(m.id)) changes.unchecked.push(m.id);
    } else if (status === 'failed') {
      if (!questLine.ignored.has(m.id)) { questLine.ignored.add(m.id); changes.ignoredMarked.push(m.id); }
      if (quest.checked.delete(m.id)) changes.unchecked.push(m.id);
    } else if (!quest.checked.has(m.id) && setQuestChecked(m.id, true)) {
      changes.added.push(m.id);
    }
  }
  refreshQuests();
  qlSyncFromActive(); // 任务线同步：在做的第一环之前，按定义都做完了
  changes.doneAdded = [...questLine.done].filter((id) => !doneBefore.has(id) && !changes.doneMarked.includes(id));
  if ($('#questline-dialog') && $('#questline-dialog').open) qlRender();
  saveQuestCfg();
  return changes;
}

/** 确定：第一下开始识别并应用；识别完再按就是"完成" */
async function qsConfirm() {
  if (questShot.busy) return;
  if (questShot.stage === 'done') { await qsClose(); return; }
  if (!questShot.files.length) {
    // 用户 2026-11-15：这里原来写死 Print Screen，但截图键是可配的（游戏里改过就得填那个键）
    const shotKey = (state.cfg && state.cfg.autoShot && state.cfg.autoShot.key) || 'PrintScreen';
    qsSetStatus(`还没有截图：先在游戏里按【${shotKeyLabel(shotKey)}】`, 'bad');
    return;
  }

  questShot.busy = true;
  qsRenderMode();
  $('#qs-ok').disabled = true;
  $('#qs-cancel').disabled = true;
  qsSetStatus(`识别中…（1/${questShot.files.length}）`);
  let res = null;
  try {
    res = await api.questShotOcr();
  } catch (e) {
    res = { ok: false, error: String((e && e.message) || e) };
  }
  questShot.busy = false;
  $('#qs-ok').disabled = false;
  $('#qs-cancel').disabled = false;

  if (!res || !res.ok) {
    qsRenderMode();
    qsSetStatus(`识别失败：${(res && res.error) || '未知原因'}`, 'bad');
    return;
  }
  questShot.changes = qsApplyMatched(res);
  questShot.stage = 'done';
  qsRenderMode();
  $('#qs-ok').textContent = '完成';
  $('#qs-cancel').textContent = '撤销';
  qsRenderResult(res, questShot.changes);
}

function wireQuestShot() {
  const addBtn = $('#quest-shot-add');
  if (addBtn) addBtn.addEventListener('click', qsOpen);
  // 任务线工具栏也放一个入口：在任务线里看完前置关系，顺手就能截图更新进度（同一个对话框）
  const qlShot = $('#ql-shot');
  if (qlShot) qlShot.addEventListener('click', qsOpen);
  document.querySelectorAll('.qs-mode').forEach((b) => {
    b.addEventListener('click', () => qsSwitchMode(b.dataset.qsMode));
  });
  const ok = $('#qs-ok');
  if (ok) ok.addEventListener('click', qsConfirm);
  const cancel = $('#qs-cancel');
  if (cancel) cancel.addEventListener('click', qsCancel);
  const dlg = $('#quest-shot-dialog');
  if (dlg) {
    // Esc 等同取消（别让对话框关掉了、后台还在收集截图）
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); qsCancel(); });
  }
  // 新截图进弹窗（主进程在收到文件后推送；不是"收集阶段"就忽略）
  api.onQuestShotFile((f) => {
    if (questShot.stage !== 'collect' || !f) return;
    questShot.files.push(f);
    qsAppendThumb(f);
    qsCollectHint();
  });
  api.onQuestShotProgress((p) => {
    if (!questShot.busy || !p) return;
    // 商人页是逐行 OCR（每行一次请求），光报"第几张"会像卡住，把行号也带上
    qsSetStatus(p.phase === 'row' && p.rows
      ? `识别中…（第 ${Math.min(p.total, p.done + 1)}/${p.total} 张 · 第 ${p.row}/${p.rows} 行）`
      : `识别中…（${Math.min(p.total, p.done + 1)}/${p.total}）`);
  });
}

/** 中文 Wiki 任务页地址（任务 id 与 tarkov.dev 同源，可直接拼） */
function zhWikiUrl(taskId) {
  return `https://www.eftarkov.com/task/${taskId}`;
}

// ---------------------------------------------------------------------------
// 任务线（questline）
// ---------------------------------------------------------------------------
// 数据：quest.dump.tasks 的 requires（前置任务 id）。切链/合并系列的规则全在
// renderer/common/quest-lines.js（纯函数，单测见 test/quest-lines.test.js）。
//
// **两套勾选语义必须分清**：
//   - quest.checked    = "我任务栏里还有它"（勾了就把地点画到地图上）；
//   - questLine.done   = "这一环已经做完了"（任务线弹窗里的勾选框）。
// 「截图添加任务」勾的是前者（游戏任务栏里还在的任务），所以一条线上**第一个还在任务栏里
// 的环节之前**的那些，按定义已经做完了 —— 这就是 qlSyncFromActive() 的推断依据。
// 推断结果落进 questLine.done（会存盘），OCR 浮窗的"任务需求"也靠它过滤掉已完成的任务。
/**
 * 【临时诊断开关】把任务线从主路径上摘掉 —— 2026-11-11 用户要求
 * "暂时让任务线的代码剥离，我自己测试"。
 *
 * 起因：用户报"自从新装了任务线自动展开任务之后，手动展开任务就会卡顿"。
 * 探针实测（tools/probe-quest-expand*.js，用真实配置 + 真实地图）：
 *   手动展开任务行 0.2ms / 开合任务栏 0.1ms / 展开线头 0.2ms  ← 都不卡
 *   勾选任务 95ms / 切筛选 56ms / 点任务线节点（自动展开+定位）97ms  ← 都卡
 * 卡的都是 `refreshQuests()` 整表重画（560 行 innerHTML 全拆全建），而任务线自己
 * （qlStepOf 线性扫描）全程只占 1.6~2.9ms —— 所以"剥离任务线"多半**不能**修掉卡顿，
 * 但这是用户要做的对照实验，得给他一个干净的开关。
 *
 * 实测结论（2026-11-11 16:08 那次用户自测，app.log 里 7 条 `[lag]`）：**剥离后照样卡**，
 * 810/669/1839/2538/1964/1907/2018ms 全落在启动后 22 秒内，且全是**主进程**卡
 * （渲染层一条 ≥300ms 的长任务都没有）—— 所以卡顿跟任务线无关，开关留在 false，
 * 以后再怀疑任务线时可以直接翻成 true 做对照。
 *
 * true  = 任务线不参与：按钮禁用、不建 337 条线、勾选后不做推断（连 250ms 后的二次重画也没有）、
 *         任务行上没有「完成」按钮和「已完成」角标、完成/撤销不再连带前置与后续环节。
 *         **只摘行为和渲染，不删代码**；done/skip/ignored 照旧读进来（filterTasks 照旧用它们
 *         过滤，这样列表行数和剥离前完全一致，对比才干净），「已完成 / 不想做/失败」两个筛选照旧能用。
 * false = 原样恢复。
 */
const QUEST_LINE_DETACHED = false;

const questLine = {
  lines: null,          // buildQuestLines() 的结果（任务库加载后建一次）
  graph: null,          // buildQuestGraph() 的结果（连线图用）
  done: new Set(),      // 已完成的任务 id（手动勾的 + 自动推断的）
  skip: new Set(),      // 手动取消过勾选的（挡住自动推断，别再勾回来）
  ignored: new Set(),   // 「不想做/失败」的任务 id（点下去会顺手取消勾选；和 done 完全独立）
  expanded: new Set(),  // 展开的线 id
  autoHide: true,       // 自动隐藏已完成（默认开：做完的环节/整条线都收起来）
  showSingle: false,    // 是否显示"只有一步"的孤立任务线
  query: '',
  view: 'list',         // 'list' 列表（默认，逐条打勾最顺手）/ 'graph' 连线图
  focus: null,          // 连线图里选中的任务 id
  zoom: 1,              // 连线图缩放（1 = 100%，用户要求的默认值；不再按视口自动适应）
  scopeAll: false,      // false = 只画任务栏里还在的（+前置/后继）；true = 全部前置关系
  qg: null,             // 连线图这一版的布局与节点集合（缩放/高亮靠它就地改，不重画）
};
window.__questLine = questLine; // 可视化自检用

/** 建一次任务线（任务库加载后；失败就当没有，不影响其它功能） */
function qlEnsureLines() {
  // 剥离态：不建线（337 条线的构建 + 之后每次 qlStepOf 的扫描全都不发生）。
  // 返回 [] 而不是 null —— 所有调用方都是按"空数组 = 没有任务线"处理的，不会再建一次。
  if (QUEST_LINE_DETACHED) return [];
  if (questLine.lines) return questLine.lines;
  if (!quest.dump) return [];
  questLine.lines = buildQuestLines(quest.dump.tasks || [], quest.tradersById);
  return questLine.lines;
}

/**
 * 用"当前勾选的任务"推断完成进度（打开弹窗、截图批量勾选之后各调一次）。
 * 只加不减：已经勾上的保持，手动取消过的（skip）跳过 —— 用户的手动选择永远优先。
 * @returns {boolean} 有没有新增
 */
function qlSyncFromActive() {
  const lines = qlEnsureLines();
  if (!lines.length) return false;
  // 1) **按线推断**：一条线上第一个"还在任务栏里"的环节之前的那些，按定义已经做完了。
  //    线的顺序是 buildQuestLines 排好的（系列按序号、链按前置），所以这里最准。
  const auto = inferDoneFromActive(lines, quest.checked);
  // 2) 再补一遍**图闭包**：跨线的硬前置（收藏家这种有 5 个前置的汇合点）按线推不到，
  //    用 requires 往上爬一遍补上；系列兜底也在这层（同名系列缺前置时靠序号补）。
  const graph = qlEnsureGraph();
  if (graph) for (const id of inferDoneFromGraph(graph, quest.checked)) auto.add(id);
  let changed = false;
  for (const id of auto) {
    if (questLine.skip.has(id) || questLine.done.has(id)) continue;
    questLine.done.add(id);
    changed = true;
  }
  if (changed) {
    saveQuestCfg();
    // 已完成 = 任务列表里默认不显示，推断出新的就得立刻刷（不然关掉弹窗还挂在那儿）
    refreshQuests();
  }
  return changed;
}

/** 勾选/取消任务之后延迟推断一次（连点十几下不要每次都全量重算） */
let qlSyncTimer = null;
function qlScheduleSync() {
  // 剥离态：连这个 250ms 后的二次推断也不做 —— 它会再调一次 refreshQuests()，
  // 也就是"点一下勾选框，250ms 后又整表重画一遍"，对照实验里必须一起去掉。
  if (QUEST_LINE_DETACHED) return;
  clearTimeout(qlSyncTimer);
  qlSyncTimer = setTimeout(() => { qlSyncTimer = null; qlSyncFromActive(); }, 250);
}

/**
 * 某个真实任务 id 在任务线里落在哪一环。
 * 同一任务在 dump 里可能有多份记录（同商人+同名+同级），quest-lines 会把它们并成一个环节、
 * 其余 id 记成别名 —— 所以拿别名 id 来问也得能找到那一环，不然"详情里点已完成"就白点了。
 * @returns {{line: object, step: object, ids: string[]}|null}
 */
function qlStepOf(taskId) {
  const id = String(taskId || '');
  if (!id) return null;
  for (const line of qlEnsureLines()) {
    for (const step of line.tasks) {
      const ids = step.ids && step.ids.length ? step.ids : [String(step.id)];
      if (ids.includes(id)) return { line, step, ids };
    }
  }
  return null;
}

/** 这个任务（含别名）是不是已经记成已完成 */
function qlIsDone(taskId) {
  const hit = qlStepOf(taskId);
  if (hit) return hit.ids.some((id) => questLine.done.has(id));
  return questLine.done.has(String(taskId || ''));
}

/** 这个任务（含别名）是不是已经被标成「不想做/失败」。
 *  和 qlIsDone 同一个套路：别名 id 里任意一个在集合里就算 —— 同一任务在 dump 里可能有多份记录，
 *  只认主 id 的话，从任务栏点进去和从任务线点进去会得到两个答案。 */
function qlIsIgnored(taskId) {
  const hit = qlStepOf(taskId);
  if (hit) return hit.ids.some((id) => questLine.ignored.has(id));
  return questLine.ignored.has(String(taskId || ''));
}

/**
 * 一个任务"后面"的那些任务：顺序线里排在它后面的环节 + requires 图里的后继闭包。
 *
 * 两条线索都要走 —— 惩罚者 1→6 这种系列任务之间往往没有 requires 连线
 * （见 common/quest-lines.js 顶部的说明），只爬图会漏掉一整条系列线。
 * @returns {Set<string>} 后置任务的真实 id（不含自己）
 */
/** 任务 id -> 商人 id（连带时判断"是不是同一个商人发的"；同商人的任务并行，不互斥） */
function qlTraderOf(taskId) {
  const id = String(taskId || '');
  if (!id) return '';
  const list = (quest.dump && quest.dump.tasks) || [];
  const t = list.find((x) => x && String(x.id) === id);
  return (t && String(t.trader || '')) || '';
}

function qlDownstreamIds(taskId) {
  const out = new Set();
  const key = String(taskId || '');
  if (!key) return out;
  // 1) 同一条顺序线里排在后面的环节
  const hit = qlStepOf(taskId);
  if (hit && hit.line) {
    for (const step of stepsAfter(hit.line, key)) {
      const ids = step.ids && step.ids.length ? step.ids : [String(step.id)];
      for (const id of ids) out.add(String(id));
    }
  }
  // 2) requires 图的后继闭包（跨线的硬前置关系）
  //    用户 2026-11-15 发现的规律：**同一个商人发布的任务之间不互斥** ——
    //    「化学品 - 4」和「收买人心」都是 Skier 的，两条线可以并行做，不该互相连带；
    //    而「出于好奇」「大客户」跟它们不同商人，才是真的二选一分支。
    //    所以这里跳过与当前任务同 trader 的后继。
  const graph = qlEnsureGraph();
  if (graph) {
    const selfTrader = qlTraderOf(key);
    for (const id of successorClosure(graph, key)) {
      if (selfTrader && qlTraderOf(id) === selfTrader) continue;
      out.add(String(id));
    }
  }
  out.delete(key);
  return out;
}

/**
 * 「不想做/失败」的**唯一写入口**。
 *
 * 和「已完成」是两回事：不动 done —— 它表示"这任务我不做了"。
 * 但**会顺手取消勾选**（用户要求）：放弃了就别再往地图上画，
 * 勾选一摘，地图标记和底栏「本图要带」里的钥匙/物品也跟着消失，
 * 否则会出现"已经说不做了，地图上还画着它的地点、清单里还让你带它的钥匙"。
 * 撤销「不想做/失败」**不会**把勾选加回来（当初是用户自己勾的，得他自己再勾一次）。
 *
 * 标上「不想做/失败」= 这条线我不做了，所以**后置任务一起标上**：
 * 前面那一环都放弃了，后面按定义根本接不到，留着它们占列表只是噪音。
 * 已经做完的后置不覆盖 —— 那是既成事实，别拿"放弃"盖掉。
 * 别名 id 一起写进去（同一任务在 dump 里可能有多份记录）。
 * @returns {boolean} 值有没有真的变
 */
function qlSetTaskIgnored(taskId, ignored) {
  const hit = qlStepOf(taskId);
  const ids = hit ? hit.ids : [String(taskId || '')];
  if (!ids[0]) return false;
  const want = Boolean(ignored);
  if (ids.some((id) => questLine.ignored.has(id)) === want) return false;

  for (const id of ids) {
    if (want) {
      questLine.ignored.add(id);
      quest.checked.delete(id); // 放弃 = 不再画到图上（refreshQuests 里会重画图层和「要带」清单）
    } else {
      questLine.ignored.delete(id);
    }
  }

  // 往后连带：只动"还没做完、也还没标过"的，别把既成事实和手动改过的覆盖掉
  let cascaded = 0;
  if (want) {
    for (const id of qlDownstreamIds(taskId)) {
      if (questLine.done.has(id) || questLine.ignored.has(id)) continue;
      questLine.ignored.add(id);
      quest.checked.delete(id);
      cascaded++;
    }
  }

  saveQuestCfg();
  refreshQuests(); // 默认不显示「不想做/失败」的任务，这一行马上从列表里消失
  // 任务线弹窗开着就一起重画 —— 它按 questLine.ignored 画红色删除线，
  // 不重画的话点了「不想做/失败」任务线里毫无变化（用户 2026-11-15 报的）。
  qlRepaintSoon();
  // 一下连带几十个任务，不说一句用户会以为任务数据丢了
  if (cascaded) storyToast(`已连带把这条线后面的 ${cascaded} 个任务一起标成「不想做/失败」`);
  return true;
}

/**
 * 手动把任务记成已完成 / 撤销（任务行「详情」下方的「完成」、任务线弹窗统一走这里）。
 * 只改"这一环"；**前置连带由本函数统一负责**（见下面的 cascade）—— 任何入口把任务
 * 标成完成，前置都会跟着标上，不用调用方记得先调 qlMarkPrereqs()。
 * 手动设过的一律进 skip 黑名单：挡住 qlSyncFromActive 的自动推断，
 * 否则用户刚点掉的那个勾，下次批量勾选又被自动勾回来。
 * @param {{silent?: boolean, at?: {x: number, y: number}, cascade?: boolean, advance?: boolean}} [opts]
 *   silent  = 批量改的时候先别刷界面（调用方收尾）；
 *   at      = 这次是从屏幕哪个点点的，变成"已完成"时在那儿放朵烟花（撤销不放）；
 *   cascade = 要不要连带前置。默认 true；qlMarkPrereqs 内部递归时传 false 防重入。
 *   advance = 要不要把"任务栏勾选"挪到下一环（见 qlAdvanceActive）。默认 false：
 *             整条线「全部完成」和前置连带都会连环调用本函数，那里挪勾选会把
 *             中间每一环的下一环全勾上（做完 6 环，任务栏里勾着 5 个），所以只给
 *             "用户点了一颗完成按钮"的入口显式打开。
 * @returns {boolean} 状态有没有真的变
 */
/**
 * 刚标完成的节点先留在图上 2 秒（绿色划掉），让用户看见"前置确实一起标了"，
 * 之后再按「隐藏已完成」的开关收起来。只影响画图，不改任何进度。
 */
let qgFreshTimer = 0;
function qgHoldFresh(ids) {
  questLine.justDone = new Set(ids);
  clearTimeout(qgFreshTimer);
  qgFreshTimer = setTimeout(() => {
    questLine.justDone = null;
    const dlg = $('#questline-dialog');
    if (dlg && dlg.open && questLine.view === 'graph') renderQuestGraph();
  }, 2000);
}

function qlSetTaskDone(taskId, done, { silent = false, at = null, cascade = true, advance = false } = {}) {
  const hit = qlStepOf(taskId);
  const ids = hit ? hit.ids : [String(taskId || '')];
  if (!ids[0]) return false;
  const want = Boolean(done);
  if (ids.some((id) => questLine.done.has(id)) === want) return false;
  const doneBefore = new Set(questLine.done);   // 用来找"这次刚标上的"，好让它们先露个脸
  for (const id of ids) {
    if (want) { questLine.done.add(id); questLine.skip.delete(id); }
    else { questLine.done.delete(id); questLine.skip.add(id); }
  }
  // 完成 = 这一环不属于"我还在做"了：**不管是谁把 done 标上的**（手动点、截图识别、
  // 前置连带、勾选推断），任务栏勾选都要摘掉。
  // 用户 2026-12-25 报的就是这个：点完「水瓶座行动」完成，地图上的标记还在。
  // 根因是"取消勾选"只挂在 advance 那一条路上，而前置连带/勾选推断走的
  // qlSetTaskDone(..., silent, cascade:false) 不传 advance，done 标了、勾选留着，
  // syncQuestLayer 只认 quest.checked，于是把已经做完的地点一直画在图上。
  if (want) for (const id of ids) setQuestChecked(id, false);
  // 完成 = 前置按定义也做完了。放在这里而不是各个按钮里，是为了"所有任务"都成立：
  // 任务行、任务线每一环、整条线批量完成、以后新增的入口，全都自动带上。
  // 递归只走一层：qlMarkPrereqs 拿到的是**传递闭包**，内部调用时 cascade=false。
  if (want && cascade) qlMarkPrereqs(taskId);
  // 取消 = 后面按定义也做不完了：这条线往后的每一环一起取消已完成（用户要求）。
  // 和前置连带严格对称 —— 都在这里做，所以任务线、任务行、连线图三个入口行为一致。
  if (!want && cascade) qlUnmarkDownstream(taskId);
  // 完成 = 这一环离开任务栏、下一环进任务栏（用户要求的那一下）。撤销时不倒着挪 ——
  // 撤销只是改进度，用户没说"我要重新去做上一环"。
  if (want && advance) qlAdvanceActive(taskId);
  // 这次新标上的（自己 + 连带的前置）先留在图里露个脸：
  // 用户 2026-11-13："出于好奇点完成，前置化学品-4 不起效果" —— 其实标上了，
  // 但「隐藏已完成」立刻把它收走，看起来像没生效。2 秒后再按设置收起。
  const fresh = [...questLine.done].filter((x) => !doneBefore.has(x));
  if (fresh.length) qgHoldFresh(fresh);
  // 整条线「全部完成」要连改十几环：逐环刷界面会把列表重画十几遍，silent 交给调用方收尾
  if (silent) return true;
  saveQuestCfg();
  refreshQuests(); // 任务面板里默认不显示已完成的任务
  const dlg = $('#questline-dialog');
  if (dlg && dlg.open) qlRender();
  // 烟花放最后：上面几步会重画 DOM，先放的话粒子还在飞、按钮已经被换掉了
  if (want && at) burstFireworks(at.x, at.y);
  return true;
}

/**
 * 点「完成」之后，把"我还在做它"这个身份挪到下一环：
 * 这一环取消勾选（做完了，游戏任务栏里也没它了），下一环勾上（接着做）。
 *
 * 用户原话（2026-11-11）："我点击完成惩罚者-4（当前任务），应该会自动取消勾选
 * 惩罚者-4(当前任务)，并勾选（后置任务）惩罚者-5"。
 *
 * 为什么以前不行：`qlSetTaskDone` 只写 questLine.done（进度），从不碰 quest.checked
 * （任务栏勾选）。两套状态各走各的，于是做完的那一环还勾着、地图上继续画它已经做完的地点，
 * 下一环又没人勾、地图上一片空白 —— 用户只能自己手点两下，还得记得点。
 *
 * 判定全在 quest-lines.js 的 activeShiftOnDone（纯函数，可单测）：
 * 取消这一环的**所有别名 id**（同一任务在 dump 里可能有多份记录），
 * 勾上"这环之后第一个没做完、也没标不想做/失败"的环节（跳着做任务时不会把你勾回前面去）。
 * 归堆组（猎人之路那种按名字归堆、彼此没先后关系）没有"下一环"，只取消勾选。
 *
 * **最后一环是特例**（用户原话 2026-11-11）："如果任务线中，一整条线最后的任务点击了完成，
 * 那么前面的所有任务都取消勾选，并且自动完成"。做到最后一环 = 整条线做完了，所以
 * `finish` 为真时：整条线每一环都取消勾选，并且把前面每一环一起标成已完成 ——
 * **连"手动取消过"（skip）的也一起**，否则进度条会停在 5/6、整条线也不会被
 * 「自动隐藏已完成」收起来，看着像没生效。
 * @returns {boolean} 勾选或进度有没有真的变
 */
function qlAdvanceActive(taskId) {
  if (QUEST_LINE_DETACHED) return false; // 剥离态：不把任务栏勾选挪到下一环
  const hit = qlStepOf(taskId);
  if (!hit) return false;
  const shift = activeShiftOnDone(hit.line, taskId, questLine.done, questLine.ignored);
  let changed = false;
  for (const id of shift.uncheck) if (setQuestChecked(id, false)) changed = true;
  if (shift.check && setQuestChecked(shift.check, true)) changed = true;
  if (shift.finish) {
    for (const t of hit.line.tasks) {
      const ids = t.ids && t.ids.length ? t.ids : [t.id];
      if (ids.some((id) => questLine.done.has(id))) continue;
      for (const id of ids) { questLine.done.add(id); questLine.skip.delete(id); }
      changed = true;
    }
  }
  return changed;
}

/**
 * 点完「完成」之后，把这一环的**下一个**亮出来：滚到它、闪一下。
 *
 * 用户要求："任务线点击完成，自动把下一个任务标记"。
 * 标记本身是渲染时算出来的（`nextStepOf` -> `.ql-step.next` + 「下一个」标签），
 * 这里补的是"看得见"那半截：列表滚到那一行、闪一下，眼睛不用自己去找。
 * 已经看得见就不滚 —— 列表自己跳来跳去比不标还烦。
 */
function qlRevealNext(prevTaskId) {
  if (QUEST_LINE_DETACHED) return; // 剥离态：没有任务线可亮
  const hit = qlStepOf(prevTaskId);
  if (!hit || !hit.line) return;
  const next = nextStepOf(hit.line, questLine.done, questLine.ignored);
  if (!next) return; // 整条线做完了 / 后面全是「不想做/失败」：没什么可标的
  const row = qlStepEl(next);
  if (!row) return;  // 被自动隐藏或这条线没显示出来
  const box = $('#ql-list');
  if (box) {
    const rb = row.getBoundingClientRect();
    const bb = box.getBoundingClientRect();
    if (rb.top < bb.top || rb.bottom > bb.bottom) {
      box.scrollTop += rb.top - bb.top - Math.max(0, (bb.height - rb.height) / 3);
    }
  }
  row.classList.add('flash');
  setTimeout(() => row.classList.remove('flash'), 1400);
}

/** 某一环在列表里的 DOM（查不到 = 被自动隐藏 / 收起 / 这条线没显示） */
function qlStepEl(step) {
  if (!step) return null;
  const id = String(step.id == null ? '' : step.id);
  if (!id) return null;
  const box = $('#ql-list');
  if (!box) return null;
  return box.querySelector(`.ql-step[data-task="${id}"]`);
}

/**
 * 任务线里的「勾选」= 把这个任务加进左边任务栏（`quest.checked`）。
 *
 * 和「已完成」是**两套独立状态**，别再混：
 *   - 勾选：我还在做它 —— 地图上画出它的地点、任务栏里有它、OCR 需求清单会算它；
 *   - 完成：这一环已经做完 —— 只记进度。
 * 写入口统一走 setQuestChecked，这里补上刷新 / 存盘 / 自动推断（勾上就说明前面几环做完了）。
 * @returns {boolean} 值有没有真的变
 */
function qlSetTaskChecked(taskId, on) {
  if (!setQuestChecked(taskId, on)) return false;
  refreshQuests();
  saveQuestCfg();
  qlScheduleSync();
  return true;
}

/**
 * 把一个任务标成已完成时，把它的**前置**一起标掉（传递闭包，见 `prereqClosure`）。
 *
 * 两条线索都要走，缺一条就会漏：
 *  1. **顺序线**（stepsBefore）：系列任务（化学品 - 1/2/3/4、同事 - 1/2/3）之间
 *     在数据里常常没有 requires 连线，靠序号串起来的那条线才是唯一线索；
 *  2. **requires 闭包**（requiresClosure）：跨线的硬前置（收藏家有 5 个前置、
 *     分布在不同商人）不在同一条线上，按线推不到，只能顺着 requires 往上爬。
 *
 * **必须一路爬到不动点**（历史 bug）：以前每标一环都用 cascade:false 停手，
 * 于是"前置的前置"会漏 —— 完成 `对空遮断` 时，`电池换新` 标上了，但 `电池换新`
 * 上游的 `横插一杠 / 半满半空 …` 整串没标。一个前置有几个后置跟它是不是前置无关：
 * 只要有一个后置做完了，它就做完了，所以这里不对后继数量做任何判断。
 *
 * 为什么必须连带：能做到第 N 环说明前面早就做完了。只勾第 N 环的话，进度条会停在
 * 「3/10」、OCR 查价浮窗还会拿前面几环的物品需求劝你留东西 —— 用户报的就是这个。
 *
 * 两个例外不动：
 *   - 手动撤销过的（questLine.skip）：用户明确说过"这一环我没做"，别替他勾回来；
 *   - 已经完成的：不用重复写盘（但**会继续往上爬**，否则它自己的前置永远补不上）。
 * 归堆组（sequential: false）由 stepsBefore 直接返回空数组 —— 组里没有先后关系，
 * 这时候只能靠 requires 闭包（没有 requires 就真的没有前置，一条都不连带）。
 * @returns {number} 连带标了几环
 */
function qlMarkPrereqs(taskId) {
  if (QUEST_LINE_DETACHED) return 0; // 剥离态：不连带前置，也不建关系图
  const lines = qlEnsureLines();
  const graph = qlEnsureGraph();
  if (!lines.length && !graph) return 0;
  const targets = prereqClosure(lines, graph, [taskId]);
  let n = 0;
  for (const id of targets) {
    // 按"环节"判定，不按单个 id：同一环可能有多份记录（别名）。
    const hit = qlStepOf(id);
    const ids = hit ? hit.ids : [id];
    if (ids.some((x) => questLine.done.has(x))) continue;
    // 以前这里还有一条"手动撤销过就跳过"（skip 黑名单）。用户 2026-11-13 指出不对：
    // "出于好奇点完成，前置化学品-4 不起效果……完成一个后置就应该算成功"。
    // 道理上也是：点了后续的「完成」，前置按定义必然已经做完；skip 只该拦"自动推断"，
    // 不该拦用户明确点下的完成动作（qlSetTaskDone 会顺手把 skip 清掉）。
    if (qlSetTaskDone(id, true, { silent: true, cascade: false })) n++;
  }
  return n;
}

/**
 * 取消某一环的「已完成」时，把**后面**那些环一起取消（`qlMarkPrereqs` 的镜像）。
 *
 * 用户原话（2026-11-11）："如果任务线前面的任务取消了已完成，那么后面的一并取消已完成"。
 * 道理和前置连带是同一个：做不到第 2 环，第 3~6 环按定义也不可能做完。
 * 只改第 2 环的话，进度条还停在「5/6」、整条线还被算成快做完了，前后矛盾。
 *
 * 后面那些环怎么找：`qlDownstreamIds()` —— 同一条顺序线上排在后面的环节
 * **+ requires 图的后继闭包**（跨线的硬前置，比如某条线的前置挂在另一条线的任务上）。
 * 和「不想做/失败」的连带用的是同一个函数，两个动作的波及范围必须一致，否则用户会看到
 * "标不想做/失败会连带 6 个、取消已完成只连带 4 个"这种莫名其妙的差别。
 *
 * 连带取消的环**一律写进 skip 黑名单**：不写的话，qlSyncFromActive 下一次推断
 * （"任务栏里第一个还在做的环节之前都算做完"）会立刻把它们又勾回来 ——
 * 用户会看到刚点掉的勾自己长回来。代价是：之后手动完成更后面的一环时，
 * 这些被连带取消的环不会被前置连带重新勾上（得自己再点一次），
 * 和"手动取消过的那一环"待遇一致。
 * 归堆组（sequential: false）没有先后关系，`stepsAfter` 返回空，只走 requires 闭包。
 * @returns {number} 连带取消了几环
 */
function qlUnmarkDownstream(taskId) {
  if (QUEST_LINE_DETACHED) return 0; // 剥离态：不连带取消后续环节
  let n = 0;
  for (const id of qlDownstreamIds(taskId)) {
    const hit = qlStepOf(id);
    const ids = hit ? hit.ids : [id];
    if (!ids.some((x) => questLine.done.has(x))) continue;
    // 按"环节"整环处理：别名 id 一起摘，一起进黑名单（同一任务在 dump 里可能有多份记录）
    for (const x of ids) { questLine.done.delete(x); questLine.skip.add(x); }
    n++;
  }
  return n;
}

function renderQuestLines() {
  const box = $('#ql-list');
  if (!box) return;
  const lines = qlEnsureLines();
  const countEl = $('#ql-count');
  const keepScroll = box.scrollTop;
  if (!lines.length) {
    box.innerHTML = '<div class="ql-empty">任务数据还没加载出来，稍等一下或重新打开程序试试。</div>';
    if (countEl) countEl.textContent = '';
    return;
  }

  const activeIds = quest.checked;
  // 列表内容没变就别重建：切到「列表 / 连线图」时以前每次都把 75 条线、500+ 行 DOM
  // 全部重新生成（实测 19ms），其实只是切显隐。签名带上所有会影响行内容的集合，
  // 集合内容变了（不只数量）也会重画；「截图添任务」走的是 refreshQuests() 全量路径，
  // 不经过这里，不受影响。
  const sig = [
    questLine.query, questLine.showSingle ? 1 : 0, questLine.autoHide ? 1 : 0,
    [...questLine.done].sort().join(','), [...activeIds].sort().join(','),
    [...questLine.expanded].sort().join(','), [...questLine.ignored].sort().join(','),
  ].join('#');
  if (questLine.listSig === sig && box.childElementCount) return;
  questLine.listSig = sig;
  let shownLines = 0;
  let doneLines = 0;    // 整条线做完、被自动收起来的
  let html = '';
  for (const line of lines) {
    if (!questLine.showSingle && line.tasks.length < 2) continue;
    if (!lineMatchesQuery(line, questLine.query)) continue;
    const prog = lineProgress(line, questLine.done);
    const allDone = prog.total > 0 && prog.done === prog.total;
    if (allDone && questLine.autoHide) {
      // 自动隐藏已完成：整条线都做完了就不再占着列表（底部有一行汇总，点一下能看回来）
      doneLines++;
      continue;
    }
    shownLines++;
    const pct = prog.total ? Math.round((prog.done / prog.total) * 100) : 0;
    const expanded = questLine.expanded.has(line.id) || allDone;
    // 顺序链才标序号：按前缀归堆的组（猎人之路 ×15）彼此没有先后关系，标 1/2/3 会误导
    const numbered = line.sequential !== false;

    const rows = [];
    // 这条线"下一个该做"的环节：点完一环之后要自动标出来的就是它（用户要求）。
    // 归堆组返回 null（彼此没有先后关系，标"下一个"是凭空造顺序）。
    const nextStep = nextStepOf(line, questLine.done, questLine.ignored);
    line.tasks.forEach((t, i) => {
      const ids = t.ids && t.ids.length ? t.ids : [String(t.id)];
      const done = ids.some((id) => questLine.done.has(id));
      const active = ids.some((id) => activeIds.has(id));
      const checked = ids.some((id) => quest.checked.has(id));
      // 「不想做/失败」：这一环已经放弃了（`qlSetTaskIgnored` 写的那个集合）。
      // 和 done 完全独立 —— 放弃不等于做完，做完也不等于放弃，两个标记可以同时不存在，
      // 但不会同时存在（标放弃时会顺手取消勾选，标完成时不动 ignored）。
      const ignored = ids.some((id) => questLine.ignored.has(id));
      const isNext = nextStep === t;
      if (done && questLine.autoHide && !(questLine.justDone && ids.some((id) => questLine.justDone.has(id)))) return;
      const tags = [
        isNext ? '<span class="ql-tag next">下一个</span>' : '',
        active ? '<span class="ql-tag now">进行中</span>' : '',
        done ? '<span class="ql-tag done">已完成</span>' : '',
        ignored ? '<span class="ql-tag ignored">不想做/失败</span>' : '',
        t.level ? `<span class="ql-tag lv">Lv${t.level}</span>` : '',
      ].filter(Boolean).join('');
      rows.push(`<div class="ql-step${done ? ' done' : ''}${active ? ' active' : ''}${isNext ? ' next' : ''}${ignored ? ' ignored' : ''}" data-task="${escapeHtml(t.id)}"${isNext ? ' data-next="1"' : ''} title="点这一行 = 在左边任务栏里定位它">
        <label class="ql-check" title="勾选 = 把这个任务加进左边任务栏（地图上会画出它的地点）。「完成」是右下角那颗按钮，两回事">
          <input type="checkbox" data-check="${escapeHtml(t.id)}"${checked ? ' checked' : ''} />
          <span>${numbered ? i + 1 : '·'}</span>
        </label>
        <span class="ql-step-body">
          <span class="ql-step-name" title="${escapeHtml(t.name)}">${escapeHtml(t.name)}${t.stepHint ? `<i class="ql-step-hint">${escapeHtml(t.stepHint)}</i>` : ''}</span>
          <span class="ql-step-tags">${tags}</span>
        </span>
        <span class="ql-step-actions">
          <button type="button" class="quest-ignore-btn${ignored ? ' on' : ''}" data-toggle-ignore="${escapeHtml(t.id)}" title="${ignored ? '撤销「不想做/失败」：这一环回到列表里（勾选不会自动加回来）' : '不想做/失败：放弃这一环，连带取消勾选并从任务列表里去掉（筛选里打开「不想做/失败」能看回来）'}">${ignored ? '撤销' : '不想做/失败'}</button>
          <button type="button" class="ql-done-btn${done ? ' on' : ''}" data-toggle-done="${escapeHtml(t.id)}" title="${done ? '取消「已完成」（这一环回到未完成）' : '手动把这一环记成已完成'}">${done ? '取消' : '完成'}</button>
        </span>
      </div>`);
    });

    const emptyRow = rows.length
      ? ''
      : `<div class="ql-step-empty">${prog.total && prog.done === prog.total
        ? '这条线已经全部完成（取消上面的「自动隐藏已完成」就能看到全部环节）'
        : '这条线暂时没有可显示的环节'}</div>`;

    const pending = line.tasks.length - prog.done;
    html += `<div class="ql-line${expanded ? '' : ' collapsed'}${allDone ? ' done' : ''}" data-line="${escapeHtml(line.id)}">
      <div class="ql-line-head"${numbered ? '' : ' title="这些任务之间没有前置关系，只是按名字归在一起（不会按顺序自动推断已完成）"'}>
        <span class="ql-caret">${expanded ? '▼' : '▶'}</span>
        <span class="ql-name">${escapeHtml(line.name)}${line.series ? `<span class="ql-x">×${line.tasks.length}</span>` : ''}${numbered ? '' : '<span class="ql-x">分组</span>'}</span>
        <span class="ql-trader">${escapeHtml(line.traderName || '其他')}</span>
        <span class="ql-bar"><i style="width:${pct}%"></i></span>
        <span class="ql-num"><b>${prog.done}</b>/${prog.total}</span>
        <button type="button" class="ql-done-btn ql-line-done${allDone ? ' on' : ''}" data-toggle-line="${escapeHtml(line.id)}" title="${allDone ? '取消整条线的「已完成」' : `把这条线剩下的 ${pending} 环全部记成已完成`}">${allDone ? '取消' : '全部完成'}</button>
      </div>
      <div class="ql-steps">${rows.join('')}${emptyRow}</div>
    </div>`;
  }

  // 底部汇总：被自动收起来的线，给一句话说清楚它们去哪了
  if (doneLines) {
    html += `<div class="ql-hidden-note">还有 <b>${doneLines}</b> 条已完成的线被收起来了。
      <button type="button" class="ql-chip" id="ql-showdone">看已完成的</button></div>`;
  }

  box.innerHTML = html || '<div class="ql-empty">没有匹配的任务线：换个关键词，或者勾上「单步任务」。</div>';
  box.scrollTop = keepScroll;
  if (countEl) countEl.textContent = `${shownLines} 条 · 已完成 ${questLine.done.size}`;

  // 展开/收起：只改 class，不重画（重画会把滚动位置和刚点的动画一起丢掉）
  for (const head of box.querySelectorAll('.ql-line-head')) {
    head.addEventListener('click', (e) => {
      if (e.target.closest('.ql-done-btn')) return;
      const el = head.closest('.ql-line');
      const id = el.getAttribute('data-line');
      const collapsed = el.classList.toggle('collapsed');
      if (collapsed) questLine.expanded.delete(id);
      else questLine.expanded.add(id);
      head.querySelector('.ql-caret').textContent = collapsed ? '▶' : '▼';
      saveQuestCfg();
    });
  }
  // 勾选框 = 把这个任务加进左边任务栏（quest.checked）；「完成」是右下角那颗按钮，两套状态
  for (const cb of box.querySelectorAll('input[data-check]')) {
    cb.addEventListener('change', () => {
      const id = cb.getAttribute('data-check');
      if (!qlSetTaskChecked(id, cb.checked)) return;
      qlRender();
    });
  }
  // 每环右下角那颗小的「不想做/失败 / 撤销」（用户要求："任务线'完成'左侧加一个小的'不想做/失败'"）。
  // 走的是和任务行明细左下角那颗**同一个入口** `qlSetTaskIgnored`：
  // 顺手取消勾选（地图上不再画它的地点）+ 把这条线后面的环节一起标成放弃（那才是"放弃"的意思）。
  // 撤销只是把 ignored 摘掉，**不会**把勾选加回来 —— 当初是用户自己勾的，得他自己再勾一次。
  for (const btn of box.querySelectorAll('.ql-step .quest-ignore-btn')) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation(); // 别让整行的"定位到任务栏"跟着触发
      const id = btn.getAttribute('data-toggle-ignore');
      const want = !qlIsIgnored(id);
      if (!qlSetTaskIgnored(id, want)) return;
      // qlSetTaskIgnored 内部只刷了左边任务栏；这边这一环的「不想做/失败」标签/按钮文案也得跟着变
      qlRender();
      if (want) flashQuestStat('已标「不想做/失败」 · 已取消勾选，地图上不再画它（筛选里打开「不想做/失败」能看回来）');
    });
  }
  // 每环右侧的「完成 / 撤销」按钮（比勾选框好点，手不用瞄准那个小方块）
  for (const btn of box.querySelectorAll('.ql-step .ql-done-btn')) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.getAttribute('data-toggle-done');
      const want = !qlIsDone(id);
      const at = centerOf(btn); // 重画之前取，不然这颗按钮已经被换掉了
      // 点「完成」= 这一环过去了，下一环得让人看得见：先把这条线展开。
      // 收起状态下"标下一个"等于标了个看不见的东西。
      if (want) {
        const hit = qlStepOf(id);
        if (hit && hit.line && !questLine.expanded.has(hit.line.id)) {
          questLine.expanded.add(hit.line.id);
          saveQuestCfg();
        }
      }
      // 前置连带在 qlSetTaskDone 里统一做，这里不用再手动调
      // advance：做完这一环，任务栏勾选自动挪到下一环（用户要求的那一下）
      if (qlSetTaskDone(id, want, { at, advance: true }) && want) qlRevealNext(id);
    });
  }
  // 点某一环 = 在左边任务栏里定位它（窗口不关，右边留着看进度，左边跳过去看任务详情）。
  // 勾选框和「完成」按钮自己拦了冒泡/单独处理，这里再兜一层，别让勾进度顺带把列表滚走。
  for (const step of box.querySelectorAll('.ql-step')) {
    step.addEventListener('click', (e) => {
      if (e.target.closest('.ql-check, .ql-done-btn')) return;
      const id = step.getAttribute('data-task');
      if (id) focusQuest(id, { fromLine: true });
    });
  }
  // 整条线的「全部完成 / 撤销」：一次改十几环，最后在按钮那儿放一朵大的
  for (const btn of box.querySelectorAll('.ql-line-done')) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const line = lines.find((l) => String(l.id) === btn.getAttribute('data-toggle-line'));
      if (!line) return;
      // 坐标必须在 qlRender 之前取：重画会把这颗按钮换掉，之后再量就是一堆 0
      const at = centerOf(btn);
      const allDone = lineProgress(line, questLine.done).done === line.tasks.length;
      for (const t of line.tasks) qlSetTaskDone(t.id, !allDone, { silent: true });
      // 整条线做完 = 任务栏里不该再留着它的任何一环（和单环「完成」同一个道理：
      // 做完的任务还勾着，地图会一直画着它已经做完的地点）。撤销不往回勾。
      if (!allDone) {
        for (const t of line.tasks) {
          for (const id of (t.ids && t.ids.length ? t.ids : [t.id])) setQuestChecked(id, false);
        }
      }
      saveQuestCfg();
      refreshQuests();
      qlRender();
      if (!allDone && at) burstFireworks(at.x, at.y, { count: 64, power: 8.4 });
    });
  }
  // 底部汇总里的「看已完成的」
  const showDone = box.querySelector('#ql-showdone');
  if (showDone) showDone.addEventListener('click', () => {
    questLine.autoHide = false;
    qlSyncHideDoneBtn();
    saveQuestCfg();
    qlRender();
  });
}

/** 「隐藏已完成」按钮的亮灭：亮 = 正在隐藏（默认开，和以前勾选框的默认值一致）。
 *  标签保持「隐藏已完成」不变，跟旁边那几个 chip 一个套路（亮着 = 这个筛选在生效）。 */
function qlSyncHideDoneBtn() {
  const on = questLine.autoHide !== false;
  const qgBtn = $('#qg-hidedone');
  if (qgBtn) qgBtn.classList.toggle('active', on);
  const btn = $('#ql-hidedone');
  if (!btn) return;
  btn.classList.toggle('active', on);
  btn.title = on
    ? '正在隐藏：做完的环节从列表里收起来、从连线图里摘掉。点一下全部显示回来'
    : '现在全都显示（已完成的环节也在）。点一下把已完成的收起来';
}

/** 建一次关系图（任务库加载后；失败就当没有，不影响列表模式） */
function qlEnsureGraph() {
  if (questLine.graph) return questLine.graph;
  if (!quest.dump) return null;
  questLine.graph = buildQuestGraph(quest.dump.tasks || [], quest.tradersById);
  return questLine.graph;
}

/** 两种视图共用的重绘入口（开关状态变了就调它，别直接调某一个） */
/**
 * 稍后重画任务线弹窗（合并高频调用）。
 *
 * 任务线里的「进行中 / 已完成 / 不想做失败」全是按 quest.checked / questLine.done /
 * questLine.ignored 现算的 —— 任何一处改了这几套集合，弹窗开着就必须重画一次，
 * 否则界面上毫无变化（用户 2026-11-15 连着报了两处：点「清空」、点「不想做/失败」）。
 * 用定时器合并：批量勾选 500 个任务也只会重画一次。
 */
let qlRepaintTimer = null;
function qlRepaintSoon() {
  if (qlRepaintTimer) return;
  qlRepaintTimer = setTimeout(() => {
    qlRepaintTimer = null;
    const dlg = document.getElementById('questline-dialog');
    if (dlg && dlg.open) qlRender();
  }, 60);
}

function qlRender() {
  if (QUEST_LINE_DETACHED) return; // 剥离态：窗口打不开，也就没有可重绘的东西
  if (questLine.view === 'list') renderQuestLines();
  else renderQuestGraph();
}

const QG_MIN_ZOOM = 0.3;
const QG_MAX_ZOOM = 2;

/** 连线图：边用 SVG 铺在底层，节点是绝对定位的 div（省略号交给 CSS） */
function renderQuestGraph() {
  const space = $('#qg-space');
  const canvas = $('#qg-canvas');
  const bar = $('#qg-bar');
  const countEl = $('#ql-count');
  if (!space || !canvas || !bar) return;
  // 作废上一版布局：下面任何一个提前 return（空态）都不能让 qgApplyZoom / qgApplyFocus
  // 拿着过期布局去改 DOM
  questLine.qg = null;
  const g = qlEnsureGraph();
  if (!g) {
    canvas.innerHTML = '<div class="ql-empty">任务数据还没加载出来，稍等一下或重新打开程序试试。</div>';
    return;
  }
  // 默认只画"任务栏里还在的任务 + 它们的前置/后继"：全部 257 个有连线的任务一次铺开是个毛线球
  const seeds = questLine.scopeAll ? [] : [...quest.checked];
  const picked = graphIdsFor(g, questLine.query, seeds);
  // 「隐藏已完成」在连线图里也要管用（以前只对列表生效，勾选框怎么点图都不变，看着像坏了）。
  // 摘掉已完成的节点，剩下的节点和它们之间的箭头重新布局。
  const hideDone = questLine.autoHide !== false;
  const freshDone = questLine.justDone;
  const ids = hideDone
    ? new Set([...picked.ids].filter((id) => !questLine.done.has(id) || (freshDone && freshDone.has(id))))
    : picked.ids;
  const hit = picked.focus;
  // 用户 2026-11-13："逐光而行这种，是aaa-xxx，没勾选看全部，也没选中还是会出现" ——
  // 没勾任务、没搜索、也没点「看全部」时，不该把 257 个有连线的任务全铺出来（那本来是个毛线球）。
  // 空态里保留工具条并写明「看全部」在哪，否则用户会以为连线图坏了。
  if (!questLine.scopeAll && !questLine.query && quest.checked.size === 0) {
    canvas.innerHTML = '<div class="ql-empty">任务栏里还没有勾选任务。<br />'
      + '勾上任务后这里会画出它的前置关系；也可以点下面「看全部」浏览所有连线任务。</div>';
    space.style.width = '';
    space.style.height = '';
    // 上一版布局可能把 canvas 写成 0px 宽（空图 width=0），不清掉的话提示文字会一字一排
    canvas.style.width = '100%';
    canvas.style.height = '';
    canvas.style.transform = '';
    questLine.qg = { L: { nodes: [], edges: [], width: 0, height: 0, cols: 0 }, ids: new Set(), hit: new Set(), iso: new Set(), z: 1 };
    qgRenderBar();
    if (countEl) countEl.textContent = '0 个任务';
    return;
  }
  if (picked.ids.size && !ids.size) {
    // 全被隐藏了：说清楚是被「隐藏已完成」收走的，别让人以为任务库空了
    canvas.innerHTML = '<div class="ql-empty">这些任务都标成「已完成」了，所以被「隐藏已完成」收起来了。<br />'
      + '点顶上那颗「隐藏已完成」关掉，就能看回来。</div>';
    space.style.width = '';
    space.style.height = '';
    canvas.style.width = '100%';
    canvas.style.height = '';
    canvas.style.transform = '';
    bar.innerHTML = '';
    if (countEl) countEl.textContent = '';
    return;
  }
  // 「单步任务」：图上一条边都没有的孤立任务（没前置也没后继）。用户报过
  // "单步任务，在连线图下不起效果" —— 这颗开关以前只接了列表视图，连线图里点了完全没反应。
  // 2026-11-12 起连线图里**总是**画（排在主图下方），这颗开关只在列表视图用；
  // 搜索时**不补**：搜索是精确定位，把 246 个散点挤进来只会把搜索结果推远。
  // 另外：属于**多环节任务线**的孤立节点不进单步区（用户："为什么猎人之路 - 流浪汉没有任务线？"），
  // 「猎人之路 - 流浪汉」在数据里没有 requires，图上是孤立点，但它明明是「猎人之路」这条 16 环线的一环。
  const lineMember = new Set();
  const lineIdOf = new Map();          // 任务 -> 所属线 id（判断"这条线在不在图上"）
  for (const ln of qlEnsureLines()) {
    const steps = ln.tasks || [];
    if (steps.length < 2) continue;      // 只有一环的"线"不算，那种就是单步任务
    for (const t of steps) {
      for (const id of (t.ids && t.ids.length ? t.ids : [t.id]).map(String)) {
        lineMember.add(id);
        if (!lineIdOf.has(id)) lineIdOf.set(id, ln.id);
      }
    }
  }
  const isoAll = isolatedIds(g, new Set(g.byId.keys()));
  const isoExtra = questLine.query ? new Set()
    : new Set([...isoAll]
      .filter((id) => !lineMember.has(id))
      .filter((id) => (questLine.showSingle || questLine.scopeAll || quest.checked.has(id))
        && !(hideDone && questLine.done.has(id))));
  // 那些"在线上但图上孤立"的节点要留在主图里，不能漏画 —— 但**只限这条线本身已经在图上**。
  // 用户 2026-11-13："逐光而行这种，是aaa-xxx，没勾选看全部，也没选中还是会出现"：
  // 以前只要节点属于某条线就无条件塞进来，于是整条线一条边都没有的系列（苏共之辉 / 新起点 /
  // 神秘货物 / 挖矿…）也一直挂在默认视图里，明明没勾、没搜、也没选中。
  const lineOnCanvas = new Set();
  for (const ln of qlEnsureLines()) {
    for (const t of ln.tasks || []) {
      const idsOfStep = (t.ids && t.ids.length ? t.ids : [t.id]).map(String);
      if (idsOfStep.some((id) => ids.has(id))) { lineOnCanvas.add(ln.id); break; }
    }
  }
  const lineOnly = questLine.query ? new Set()
    : new Set([...isoAll].filter((id) => lineMember.has(id) && lineOnCanvas.has(lineIdOf.get(id))));
  const qlines = qlEnsureLines();
  const drawIds = new Set([...ids, ...isoExtra, ...lineOnly]);
  // 同一任务在 dump 里可能有多份记录（「纺织业 - 1」有两条 id，各自带一条 -2），
  // 图上是**两条平行链**，于是画面上出现两个「纺织业 - 1」。buildQuestLines 早就把它们
  // 并成一个环节（`t.ids`），但 drawIds 用的是原始 id。
  // 这里每个环节只留一个代表，其余 id 作为**别名**交给布局：边重定向到代表节点、重复边去重。
  // （用户 2026-11-13："咋有俩纺织业"）
  const alias = new Map();
  for (const ln of qlines) {
    for (const t of ln.tasks || []) {
      const stepIds = (t.ids && t.ids.length ? t.ids : [t.id]).map(String);
      if (stepIds.length < 2) continue;
      const keep = stepIds.find((id) => drawIds.has(id));
      if (!keep) continue;
      for (const id of stepIds) if (id !== keep && drawIds.has(id)) alias.set(id, keep);
    }
  }
  if (alias.size) {
    for (const id of alias.keys()) { drawIds.delete(id); isoExtra.delete(id); }
  }
  if (!drawIds.size) {
    canvas.innerHTML = '<div class="ql-empty">没有匹配的任务。<br />搜一个任务名试试 —— 会把它的前置和后继一起带出来。</div>';
    space.style.width = '';
    space.style.height = '';
    bar.innerHTML = '';
    if (countEl) countEl.textContent = '';
    return;
  }

  const lineIdList = qlEnsureLines().map((ln) => (ln.tasks || []).flatMap(
    (st) => (st.ids && st.ids.length ? st.ids : [st.id]).map(String),
  )).filter((a) => a.length);
  const L = layoutQuestGraph(g, drawIds, { isolated: isoExtra, lines: lineIdList, pinned: quest.checked, alias, orphan: lineOnly });
  // 记下这一版布局：之后缩放 / 点节点高亮都只改 style 和 class，不再整张重画。
  // 用户报过"展开和缩小任务会导致卡顿"—— 以前滚轮每滚一格、每点一下节点都会
  // canvas.innerHTML 重建 300~800 个节点 + 200 多条 SVG 路径、再重新绑一堆监听，
  // 实测（单步任务打开时）一次 16~17ms，连续滚轮直接掉帧。
  questLine.qg = { L, ids: drawIds, hit, iso: isoExtra, z: 1 };
  qgPaint();
  qgApplyZoom();
  qgRenderBar();
}

/** 单步任务那一块延迟插入的令牌：每次重画 +1，上一批的 rAF 自动作废（防止塞进新画布） */
let qgIsoToken = 0;
/** 已经真正插进 DOM 的那一批（rAF 和兜底定时器都会来抢，谁先到谁插，另一个空转） */
let qgIsoDone = 0;

/** 整张重画（节点 + 箭头 + 计数）。只在"要画的节点集合真的变了"时调用 */
/** 整张重画（节点 + 箭头 + 计数）。只在"要画的节点集合真的变了"时调用 */
function qgPaint() {
  const canvas = $('#qg-canvas');
  const countEl = $('#ql-count');
  const q = questLine.qg;
  if (!canvas || !q) return;
  // 这个函数里没有 `g`（图只在 qlRender 里建）—— 互斥任务要显示对方名字，
  // 得自己拿一次。之前这里直接写 `g.byId` 抛 ReferenceError，
  // 整个绘制中断，**一个节点都画不出来**（用户 2026-11-13："任务线里面一个任务都没了"）。
  const g = qlEnsureGraph();
  const L = q.L;
  const paths = [];
  for (const e of L.edges) {
    const bothDone = questLine.done.has(e.from) && questLine.done.has(e.to);
    // data-from / data-to：高亮要能就地改 class。以前是靠重画整张图来体现高亮，
    // 点一下节点就 16ms，连续操作直接卡。
    paths.push(`<path class="qg-edge${bothDone ? ' done' : ''}" data-from="${escapeHtml(e.from)}" data-to="${escapeHtml(e.to)}" d="${edgePath(e, L.nodes)}" />`);
  }
  const nodes = [];
  const isoNodes = [];   // 单步任务那一块，下一帧再插（见函数末尾的 rAF）
  const focusId = questLine.focus;

  // ---------------------------------------------------------------- 线的公共前缀
  // 用户 2026-11-12："如果是 aaa-bbb，把 aaa 放在整个线前面吧"，随后澄清
  // **"大字放在任务线前面，不是任务线第一个"** —— 不是塞进第一个框，而是在整条线
  // 左外侧立一块标题（惩罚者 1/2/3/4 左边一个「惩罚者」），所有框里只写后缀。
  // 布局那边给左边留了 TITLE_W 一列（见 quest-graph.js），这里把标题画进去。
  // 一次遍历把「任务 -> 所在线」建出来，避免每颗节点都去 qlStepOf 里线性扫。
  const lineOfTask = new Map();   // 任务 id -> 线
  for (const ln of qlEnsureLines()) {
    for (const t of ln.tasks || []) {
      const ids = (t.ids && t.ids.length ? t.ids : [t.id]).map(String);
      for (const id of ids) if (!lineOfTask.has(id)) lineOfTask.set(id, ln);
    }
  }
  /** 这条线所有环节共有的前缀（「湿活 - 1」「湿活 - 2」→「湿活」）；不统一就返回空串 */
  const linePrefix = (ln) => {
    // 缓存键用 `__prefix2`：旧版本算过 `__prefix = ''` 的线还留在内存里，
    // 换个键名让新加的"用线名兜底"逻辑一定生效（不然得重启两次才看得出差别）。
    if (ln.__prefix2 !== undefined) return ln.__prefix2;
    let p = null;
    for (const t of ln.tasks || []) {
      const m = /^(.*?)\s*[-－—:：]\s*(.+)$/.exec(t.name || '');
      const h = m ? m[1].trim() : '';
      if (!h) { p = ''; break; }          // 有一环没前缀 -> 整条线都不省
      if (p === null) p = h;
      else if (p !== h) { p = ''; break; }
    }
    // 环节标题不统一（典型：「猎人之路 - 支配者」+「生存者之路 - 冷血 / 雕鸮」），
    // 退而求其次用**线的名字**的前半段当标题 —— 总比整行光秃秃没标题强。
    // 但线名本身没有横杠的（「暗中破坏」这种独立任务）就别硬造标题了，
    // 否则标题和框里的名字一模一样，纯属占地方。
    if (!p && ln.name) {
      const m = /^(.*?)\s*[-－—:：]\s*(.+)$/.exec(ln.name);
      if (m) p = m[1].trim();
    }
    ln.__prefix2 = p || '';
    return ln.__prefix2;
  };
  /** 横排块（rest:前缀）里的节点：它们不属于"线上那条链"，标题要单独给整块立 */
  const isRestNode = (n) => typeof n.group === 'string' && n.group.startsWith('rest:');
  // 每条线最左边那颗（同列取最上面那颗）：标题就贴在它左边
  const lineLeftMost = new Map();   // 线 -> 节点
  for (const n of L.nodes) {
    if (n.single) continue;          // 单步任务不接线，没有"线标题"可言
    if (isRestNode(n)) continue;     // 横排块有自己的标题，别把线的标题锚到它身上
    const ln = lineOfTask.get(n.id);
    if (!ln) continue;
    const cur = lineLeftMost.get(ln);
    if (!cur || n.x < cur.x || (n.x === cur.x && n.y < cur.y)) lineLeftMost.set(ln, n);
  }

  // 标题能不能真的放下去？只有左边**真空着**才行。
  // 反例（用户 2026-11-13："生存者之路-战地军医有bug"）：那条线只有 2 个环节
  // （战地军医 / 瘾君子），但它俩排在第 8 列 —— 左边紧挨着的是**别的线的任务**（雕鸮）。
  // 标题硬贴上去就盖住别人的框。实测 28 条带标题的线里 **11 条**会压到别的节点。
  // 放不下就不立标题，这条线退回"框内两行"（系列小字 + 名字大字），绝不重叠。
  const titleNode = new Map();   // 线 -> 标题锚点（能放下才有）
  // 图上这条线画出来几颗？只有 1 颗的线（"aaa - bbb" 孤零零一个任务）不立标题 ——
  // 用户 2026-11-13："虽然存在 aaa-xxx，但是前后只有它单个任务的话，aaa 就不提前"。
  // 一个任务谈不上"一条线"，抽个标题出去反而让它看起来像有前后环节。
  // 注意**横排块（rest:xxx）不算进线里**：枪匠 13 个交枪任务内部没有箭头，除了
  // HK MP5 有外部边留在线上，其余 12 个被排到下方横排。以前把 rest 也算进 drawnPerLine，
  // 于是"枪匠"标题被贴到 HK MP5 左边，下面整整一块反而没名字（用户 2026-11-13 报的）。
  const drawnPerLine = new Map();
  for (const n of L.nodes) {
    if (n.single || isRestNode(n)) continue;
    const ln = lineOfTask.get(n.id);
    if (ln) drawnPerLine.set(ln, (drawnPerLine.get(ln) || 0) + 1);
  }
  for (const [ln, node] of lineLeftMost) {
    if ((drawnPerLine.get(ln) || 0) < 3) continue;
    if (!linePrefix(ln)) continue;
    const lx = node.x - TITLE_W;
    if (lx < 0) continue;
    // 严格判定：标题占 [lx, lx+TITLE_W)，跟任何节点相交就不立。
    // 以前这里有个 `-10` 的容忍（因为 TITLE_W 比列距大 10px），结果「货运延误」
    // 正好卡在那 10px 里被挡住 —— 现在 TITLE_W 已降到 180 < 列距 190，不用容忍了。
    const clash = L.nodes.some((o) => o.id !== node.id
      && o.x < lx + TITLE_W && o.x + NODE_W > lx
      && o.y < node.y + NODE_H && o.y + NODE_H > node.y);
    if (!clash) titleNode.set(ln, node);
  }

  for (const n of L.nodes) {
    const done = questLine.done.has(n.id);
    const active = quest.checked.has(n.id);
    // 用户 2026-11-15："如果是不想做/失败，任务线内的任务上画类似于「已完成」的线，但是是红色的"
    const ignored = questLine.ignored.has(n.id);
    const cls = ['qg-node'];
    if (done) cls.push('done');
    if (ignored) cls.push('ignored');
    if (active) cls.push('active');
    if (q.hit.has(n.id)) cls.push('hit');
    if (n.single) cls.push('single');
    // 单步那块是下一帧才插的，插完不会再扫一遍高亮 —— 选中态直接烘进 class
    if (n.single && focusId === n.id) cls.push('focus');
    const title = [n.name, n.traderName, n.level ? `Lv${n.level}` : '', n.single ? '单步任务（没有前置/后继）' : '',
      done ? '已完成' : '', active ? '任务栏里还在' : '', ignored ? '不想做/失败' : '']
      .filter(Boolean).join(' · ');
    // 名字拆两栏：「湿活-3」「疗养之旅 - 6」「塔科夫神射手 - 5」这类"标题 - 后缀"的。
    // 2026-11-12："如果是 aaa-bbb，把 aaa 放在整个线前面吧" + "大字放在任务线前面，
    // 不是任务线第一个" —— 系列名统一抽到**线左侧的标题**上（见下面的 lineTitles），
    // 框里**一律只写后缀**，包括第一个框。前缀算不出来的线（各环节标题不统一）
    // 才退回"框内两行"的老样子。
    const m2 = /^(.*?)\s*[-－—:：]\s*(.+)$/.exec(n.name);
    const tail = m2 ? m2[2].trim() : '';
    const head = m2 ? m2[1].trim() : '';
    const isNum = /^\d+$/.test(tail);
    const ln = lineOfTask.get(n.id) || null;
    // 只有**真的立起了标题**的线，框里才只写后缀；标题放不下的线（见 titleNode）
    // 继续用"框内两行"，不然系列名就彻底丢了。
    const hasTitle = Boolean(ln) && titleNode.has(ln);
    // 图上只有一颗的线（"aaa - bbb" 孤零零一个任务）：前缀不提前，**也不拆成小字+大字**，
    // 整串用正常字号显示、放不下就折行（用户 2026-11-13："aaa 就不提前，并且字体正常"）。
    const onlyOne = Boolean(ln) && (drawnPerLine.get(ln) || 0) < 3;
    let nameHtml;
    if (head && tail && onlyOne) {
      nameHtml = `<span class="qg-name"><b class="qg-main wrap">${escapeHtml(n.name)}</b></span>`;
    } else if (head && tail && hasTitle) {
      // 前缀已经立在线左边了，这里只留后缀；独占一行，字号能再放大一档
      nameHtml = `<span class="qg-name is-num"><b class="qg-main solo${isNum ? ' num' : ''}">${escapeHtml(tail)}</b></span>`;
    } else if (head && tail) {
      nameHtml = `<span class="qg-name${isNum ? ' is-num' : ''}"><i class="qg-series">${escapeHtml(head)}</i><b class="qg-main${isNum ? ' num' : ''}">${escapeHtml(tail)}</b></span>`;
    } else {
      nameHtml = `<span class="qg-name"><b class="qg-main wrap">${escapeHtml(n.name)}</b></span>`;
    }
    // 勾选框：**只要还没完成就显示**（用户 2026-11-12："还没完成的任务，还是把勾选框开开"）。
    // 之前还要求"前置都做完了"才给框，实际用起来是"想做哪条都得先点开前置"，
    // 干脆放开：已完成的不给框，其余全给。
    const showCheck = !done;
    const html = `<div class="${cls.join(' ')}" data-id="${escapeHtml(n.id)}"${n.group ? ` data-group="${escapeHtml(n.group)}"` : ''} style="left:${n.x}px;top:${n.y}px" title="${escapeHtml(title)}">
      ${showCheck ? `<label class="qg-check" title="勾选 = 把这个任务加进左边任务栏（地图上会画出它的地点）。「已完成」在下面选中它之后再勾，两回事">
        <input type="checkbox" data-check="${escapeHtml(n.id)}"${active ? ' checked' : ''} />
      </label>` : ''}
      ${nameHtml}
      ${n.level ? `<span class="qg-lv">${n.level}</span>` : ''}
    </div>`;
    (n.single ? isoNodes : nodes).push(html);
  }
  // 线标题：贴在每条线最左边那颗的**外侧**（左一列 TITLE_W），框里不再写系列名。
  // 同一个前缀、同一位置只立一块 —— 同系列被切成两条线时不至于叠两层字。
  // 横排块（枪匠 12 把枪、猎人之路 17 个…）也要有标题：它们内部没有箭头，被排在主图
  // 下方的一块里，按前缀分组。以前只有"线上那条线"会立标题，于是枪匠标题跑到 HK MP5
  // 旁边，下面一整块反而没名字（用户 2026-11-13："枪匠标题提前出现在了hk-mp5上面，
  // 结果下面一堆没出现"）。这里给每个 rest 块补一块标题，贴在该块最左上那颗的外侧。
  const restBest = new Map();   // 前缀 -> 该块最左上那颗
  for (const n of L.nodes) {
    if (n.single || !isRestNode(n)) continue;
    const key = n.group.slice(5);
    const cur = restBest.get(key);
    if (!cur || n.y < cur.y || (n.y === cur.y && n.x < cur.x)) restBest.set(key, n);
  }
  const titles = [];
  const titleSeen = new Set();
  for (const [ln, node] of titleNode) {
    const p = linePrefix(ln);
    if (!p) continue;
    const key = `${p}@${node.x},${node.y}`;
    if (titleSeen.has(key)) continue;
    titleSeen.add(key);
    titles.push(`<div class="qg-line-title" style="left:${node.x - TITLE_W}px;top:${node.y}px;width:${TITLE_W}px;height:${NODE_H}px;line-height:${NODE_H}px" title="${escapeHtml(p)}">${escapeHtml(p)}</div>`);
  }
  for (const [p, node] of restBest) {
    if (!p) continue;
    const lx = node.x - TITLE_W;
    if (lx < 0) continue;
    const key = `${p}@${node.x},${node.y}`;
    if (titleSeen.has(key)) continue;
    titleSeen.add(key);
    titles.push(`<div class="qg-line-title" style="left:${lx}px;top:${node.y}px;width:${TITLE_W}px;height:${NODE_H}px;line-height:${NODE_H}px" title="${escapeHtml(p)}">${escapeHtml(p)}</div>`);
  }
  canvas.innerHTML = `<svg class="qg-svg" width="${L.width}" height="${L.height}" viewBox="0 0 ${L.width} ${L.height}">${paths.join('')}</svg>${titles.join('')}${nodes.join('')}`;
  // 用户 2026-11-15：主图和最下方"单步任务长方形"之间画一条虚线，线上写「单步任务」
  if (isoNodes.length) {
    const isoTopY = Math.min(...L.nodes.filter((n) => n.single).map((n) => n.y));
    if (Number.isFinite(isoTopY)) {
      canvas.insertAdjacentHTML('beforeend',
        `<div class="qg-single-sep" style="top:${Math.round(isoTopY - 20)}px;width:${L.width}px"><span>单步任务</span></div>`);
    }
  }
  qgBindNodes();
  qgApplyFocus();

  // 单步任务那一块（真数据 246 颗）下一帧再插。一次插 500+ 颗节点会让这一下阻塞 40ms+，
  // 拆两帧每帧只做一半（用户原话："单步任务点开是卡的"，实测点击阻塞 61ms）。
  // 主图先出来、单步那块晚一帧，肉眼看不出来；事件是委托在 canvas 上的，晚插的节点照样能点。
  const token = ++qgIsoToken;
  if (isoNodes.length) {
    const insertIso = () => {
      if (token !== qgIsoToken) return;   // 这期间又重画了，这批已经过期
      if (qgIsoDone === token) return;    // 另一条路已经插过了，别插两遍
      qgIsoDone = token;
      const c = $('#qg-canvas');
      if (c) {
        c.insertAdjacentHTML('beforeend', isoNodes.join(''));
        // 高亮用的节点索引是插入前建的（不含单步任务），作废掉，下次高亮重建
        const cur = questLine.qg;
        if (cur) { cur.nodeEls = null; cur.edgeEls = null; }
      }
    };
    requestAnimationFrame(insertIso);
    // 兜底：窗口被遮住 / 最小化时 rAF 根本不跑（实测 500ms 一次都没触发），
    // 单步任务就永远不出现 —— 用户看到的是"点了「单步任务」没反应"。定时器照跑。
    setTimeout(insertIso, 50);
  }

  const doneCount = L.nodes.filter((n) => questLine.done.has(n.id)).length;
  const singlePart = q.iso.size ? ` · 单步 ${q.iso.size}` : '';
  if (countEl) countEl.textContent = `${L.nodes.length} 个任务 · ${L.edges.length} 条前置 · 已完成 ${doneCount}${singlePart}`;
}


/** 节点上的监听（点选中 / 勾选进任务栏）。只绑一次，事件委托到画布上 */
function qgBindNodes() {
  const canvas = $('#qg-canvas');
  if (!canvas || canvas.dataset.qgBound === '1') return;
  // 事件挂在 canvas 上，不给每颗节点单独绑 —— 单步任务打开时要画 556 颗节点，
  // 以前是 556×2 个监听（点选 + 勾选），光绑监听就要十几毫秒，而且**每次重画都得重绑一遍**。
  // 用户报过"单步任务点开是卡的"（实测一次点击阻塞 61ms），这是其中最大的一块。
  // canvas 本身不会被 innerHTML 换掉（换的是它的内容），所以绑定一次就够。
  canvas.dataset.qgBound = '1';

  canvas.addEventListener('click', (e) => {
    // 勾选框自己处理（改完成状态），别把它当成"选中这个节点"
    if (e.target.closest('.qg-check')) return;
    const el = e.target.closest('.qg-node');
    if (!el) return;
    e.stopPropagation();
    const id = el.getAttribute('data-id');
    const same = questLine.focus === id;
    questLine.focus = same ? null : id;
    // 只改 class + 刷工具条，不重画整张图（这是"点一下就卡"的元凶）
    qgApplyFocus();
    qgRenderBar();
    // 选中即定位：左边任务栏立刻滚到它（取消选中时不跳，免得来回晃）
    if (!same) focusQuest(id, { fromLine: true });
  });

  // 节点左侧的勾选框 = 加进任务栏（quest.checked），不是「已完成」
  canvas.addEventListener('change', (e) => {
    const box = e.target.closest('.qg-check input');
    if (!box) return;
    const id = box.getAttribute('data-check');
    if (!qlSetTaskChecked(id, box.checked)) return;
    renderQuestGraph(); // 勾选会改变"画哪些节点"（进行中 + 前后继），这个必须整张重画
  });
}

/**
 * 点中某一环 = 高亮**它这一整段关系**（用户要求："点击某个任务之后，不能只是前置后置高亮，
 * 要整条线高亮"；后来又补了一句："如果任务线有多个前置，会导致无法全部高亮"）。
 * 所以亮的是两块：
 *   ① **整条线**：buildQuestLines 切出来的那串（惩罚者 1→6、枪匠大师 1→13…），玩家心里"这条线"；
 *   ② **requires 图的上下游传递闭包**：一条线有多个前置时，切链会在分叉/汇合点断开，
 *      光按"线"亮不全 —— 那几个前置自己就是别的线的尾巴，得顺着 requires 爬过去一起亮。
 * 闭包有多大：实测 503 个任务里中位 1 个、90% 在 12 个以内、最大 28 个，不会点亮半张图。
 * 节点可能没全画出来（搜索 / 只看进行中会筛掉一部分），所以只标画出来的那些，缺的不补。
 */
function qgFocusIds(focusId) {
  const out = new Set();
  if (!focusId) return out;
  const lineHit = qlStepOf(focusId);
  const seedIds = lineHit ? lineHit.ids : [String(focusId)];
  for (const id of seedIds) out.add(String(id));
  if (lineHit && lineHit.line) {
    for (const t of lineHit.line.tasks) {
      for (const id of (t.ids && t.ids.length ? t.ids : [t.id])) out.add(String(id));
    }
  }
  const graph = qlEnsureGraph();
  if (graph) {
    for (const id of prereqClosure(qlEnsureLines(), graph, seedIds)) out.add(String(id));
    for (const id of successorClosure(graph, focusId)) out.add(String(id));
  }
  return out;
}

/** 只改 class：选中哪颗、哪条线亮。不重建 DOM —— 滚轮/点击都走这条快路径 */
function qgApplyFocus() {
  const canvas = $('#qg-canvas');
  const q = questLine.qg;
  if (!canvas || !q) return;
  const focusId = questLine.focus && q.ids.has(questLine.focus) ? questLine.focus : null;
  // 没有选中、上一次也没选中 —— 这一遍扫描什么都不会改，直接跳过。
  if (!focusId && !q.lastFocus) return;
  q.lastFocus = focusId;
  const lit = qgFocusIds(focusId);

  if (!q.nodeEls) {
    q.nodeEls = new Map([...canvas.querySelectorAll('.qg-node')]
      .map((el) => [el.getAttribute('data-id'), el]));
  }
  if (!q.edgeEls) {
    q.edgeEls = [...canvas.querySelectorAll('.qg-edge')].map((el) => ({
      el, from: el.getAttribute('data-from'), to: el.getAttribute('data-to'),
    }));
  }
  // 只碰"状态真的变了"的元素（556 颗节点逐个 toggle 一次点击 79ms，用户报过卡）
  const prevLit = q.litPrev || new Set();
  const prevFocus = q.focusPrev || null;
  for (const id of prevLit) if (!lit.has(id)) { const el = q.nodeEls.get(id); if (el) el.classList.remove('line'); }
  for (const id of lit) if (!prevLit.has(id)) { const el = q.nodeEls.get(id); if (el) el.classList.add('line'); }
  if (prevFocus && prevFocus !== focusId) { const el = q.nodeEls.get(prevFocus); if (el) el.classList.remove('focus'); }
  if (focusId && prevFocus !== focusId) { const el = q.nodeEls.get(focusId); if (el) el.classList.add('focus'); }
  q.litPrev = lit;
  q.focusPrev = focusId;

  const onEdges = new Set();
  const lineEdges = new Set();
  for (const e of q.edgeEls) {
    if (focusId && (e.from === focusId || e.to === focusId)) onEdges.add(e);
    if (lit.has(e.from) && lit.has(e.to)) lineEdges.add(e);
  }
  const prevOn = q.onPrev || new Set();
  const prevLine = q.linePrev || new Set();
  for (const e of prevOn) if (!onEdges.has(e)) e.el.classList.remove('on');
  for (const e of onEdges) if (!prevOn.has(e)) e.el.classList.add('on');
  for (const e of prevLine) if (!lineEdges.has(e)) e.el.classList.remove('line');
  for (const e of lineEdges) if (!prevLine.has(e)) e.el.classList.add('line');
  // 红线的层级：SVG 里 **z-index 无效**，只能靠 DOM 顺序 —— 把高亮的路径挪到末尾，
  // 它才会画在普通线之上（用户 2026-11-13："亮红应该在最前，现在不是会被线挡住"）。
  // 先挪 .line，再挪更粗的 .on；否则后追加的暗红整线会盖住亮红直连边。
  const svg = canvas.querySelector('.qg-svg');
  if (svg) {
    for (const e of lineEdges) if (!onEdges.has(e) && e.el.parentNode === svg) svg.appendChild(e.el);
    for (const e of onEdges) if (e.el.parentNode === svg && svg.lastElementChild !== e.el) svg.appendChild(e.el);
  }
  q.onPrev = onEdges;
  q.linePrev = lineEdges;
}

/**
 * 只改缩放：transform + 滚动区尺寸 + 百分比标签。**不重画节点**。
 * 滚轮每滚一格都整张重画过一次（实测 16~17ms/次），这是"缩小卡顿"的直接原因。
 */
/**
 * 只改缩放：transform + 滚动区尺寸 + 百分比标签。**不重画节点**。
 * 滚轮每滚一格都整张重画过一次（实测 16~17ms/次），这是"缩小卡顿"的直接原因。
 */
function qgApplyZoom() {
  const space = $('#qg-space');
  const canvas = $('#qg-canvas');
  const q = questLine.qg;
  if (!space || !canvas || !q) return;
  const z = Math.min(QG_MAX_ZOOM, Math.max(QG_MIN_ZOOM, Number(questLine.zoom) || 1));
  q.z = z;
  const L = q.L;
  // space 负责撑出滚动条（transform 不改布局尺寸，所以得手动算）
  // +36 = .qg-space 左右/上下各 18px 的 padding（全局是 border-box，得自己加回来，
  // 否则缩放后的画布右下角有 36px 永远滚不到）
  //
  // 2026-11-12 用户："连线图可以移动的范围应该调大，让最右侧的任务也能显示在左侧"。
  // 只按内容尺寸撑的话，最右边那一列最多滚到"贴右边缘"；再补上一屏的余量，
  // 就能把它拖到左边来（看图时想把某条链拉到眼前，不用反复缩放了）。
  const vp = $('#qg-viewport');
  const padX = vp ? Math.max(0, vp.clientWidth - NODE_W * z - 36) : 0;
  const padY = vp ? Math.max(0, vp.clientHeight - NODE_H * z - 36) : 0;
  // 左右各留**半屏**余量（用户 2026-11-13："左边太宽了，右边不够宽"）。
  // 上一版把一整屏余量全堆在左边，最左那条线确实能拖到中间，但右边就贴死了。
  // 现在对半分：任意一侧都能拖出半屏空白，中间的线也能拖到正中。
  const halfX = Math.round(padX / 2);
  space.style.width = `${Math.round(L.width * z) + 36 + halfX * 2}px`;
  space.style.height = `${Math.round(L.height * z) + 36 + Math.round(padY)}px`;
  space.style.paddingLeft = `${18 + halfX}px`;
  space.style.paddingRight = `${18 + halfX}px`;
  canvas.style.width = `${L.width}px`;
  canvas.style.height = `${L.height}px`;
  canvas.style.transform = `scale(${z})`;
  const label = $('#qg-zoom');
  if (label) label.textContent = `${Math.round(z * 100)}%`;
}

/**
 * 以屏幕坐标 (clientX, clientY) 为锚点缩放：鼠标指着哪颗，放大/缩小后它还在指针底下。
 * `.qg-canvas` 的 transform-origin 是 0 0，所以内容坐标 = (scroll + 指针 - padding) / zoom。
 */
function qgZoomAt(nextZoom, clientX, clientY) {
  const vp = $('#qg-viewport');
  const space = $('#qg-space');
  const q = questLine.qg;
  const z0 = Number(questLine.zoom) || 1;
  const z1 = Math.min(QG_MAX_ZOOM, Math.max(QG_MIN_ZOOM, Math.round(nextZoom * 100) / 100));
  if (!vp || !space || !q || !q.L || z1 === z0) return;
  const padL = parseFloat(getComputedStyle(space).paddingLeft) || 18;
  const padT = parseFloat(getComputedStyle(space).paddingTop) || 18;
  const r = vp.getBoundingClientRect();
  const mx = clientX - r.left, my = clientY - r.top;
  const cx = (vp.scrollLeft + mx - padL) / z0;
  const cy = (vp.scrollTop + my - padT) / z0;
  questLine.zoom = z1;
  qgApplyZoom();
  // 左右半屏余量会随缩放重算，padding 变了 —— 重新取一次再回填滚动位置
  const padL2 = parseFloat(getComputedStyle(space).paddingLeft) || 18;
  const padT2 = parseFloat(getComputedStyle(space).paddingTop) || 18;
  vp.scrollLeft = cx * z1 + padL2 - mx;
  vp.scrollTop = cy * z1 + padT2 - my;
}

/** 底部工具条：缩放 + 选中节点的详情（完成按钮钉在右下角，和列表里那颗一样） */
function qgRenderBar() {
  const bar = $('#qg-bar');
  const q = questLine.qg;
  if (!bar || !q) return;
  const g = qlEnsureGraph();
  if (!g) return;
  const focusId = questLine.focus && q.ids.has(questLine.focus) ? questLine.focus : null;
  const sel = focusId ? g.byId.get(focusId) : null;
  const selDone = !!(sel && questLine.done.has(sel.id));
  const selIgnored = !!(sel && qlIsIgnored(sel.id));
  // 用户 2026-11-13："任务线的下面部分UI只要一排就好，不然太大了" ——
  // 缩放、看全部、任务名、操作按钮全塞进同一行；名字过长就省略，不再多占两行高度。
  const selHtml = sel
    ? `<div class="qg-sel">
        <b class="qg-sel-name" title="${escapeHtml(sel.name)}">${escapeHtml(sel.name)}</b>
        <span class="qg-meta">${escapeHtml(sel.traderName || '其他')}${sel.level ? ` · Lv${sel.level}` : ''} · 前置 ${(g.reqs.get(sel.id) || []).length} 个 · 后继 ${(g.succ.get(sel.id) || []).length} 个</span>
        <span class="qg-sel-actions">
          <button type="button" id="qg-locate" title="在左边任务栏里定位这个任务">定位</button>
          <button type="button" id="qg-clear" title="取消选中">取消选中</button>
          <button type="button" id="qg-ignore" class="quest-ignore-btn${selIgnored ? ' on' : ''}" title="${selIgnored ? '撤销「不想做/失败」：这个任务回到列表里（勾选不会自动加回来）' : '不想做/失败：放弃这一环，连带取消勾选并从任务列表里去掉（筛选里打开「不想做/失败」能看回来）'}">${selIgnored ? '撤销' : '不想做/失败'}</button>
          <button type="button" id="qg-done" class="ql-done-btn${selDone ? ' on' : ''}" title="${selDone ? '取消「已完成」（这一环回到未完成）' : '手动把这一环记成已完成（只记进度，不影响地图上的任务标记）'}">${selDone ? '取消' : '完成'}</button>
        </span>
      </div>`
    // 没选中节点时这块整个不输出：用户 2026-11-11 要求"任务线窗口的描述都删了"，
    // 以前这里常驻一句"点一个节点看它的前置/后继，滚轮缩放，按住空白处拖动。"
    : '';
  // 「看全部 / 只看进行中」始终给出来：没勾任务时也能主动浏览全部连线任务，
  // 否则默认空态里没有任何入口（用户 2026-11-13 的默认视图不该自己铺满）。
  const scopeBtn = questLine.query
    ? '<button type="button" id="qg-all" title="清空搜索，回到自己任务栏里的那些">看全部</button>'
    : `<button type="button" id="qg-scope" title="${questLine.scopeAll ? '只看任务栏里还在的任务（连同它们的前置）' : '连上全部前置关系，不只是自己任务栏里的'}">${questLine.scopeAll ? '只看进行中' : '看全部'}</button>`;
  // 用户 2026-11-15：把「隐藏已完成」放到「只看进行中」右边（连线图里最常按的两个开关挨着）
  const hideDoneBtn = `<button type="button" id="qg-hidedone" class="ql-chip${questLine.autoHide !== false ? ' active' : ''}" title="把已完成的环节从连线图里摘掉（整条线做完就整条收起）；点一下全部显示回来">隐藏已完成</button>`;
  bar.innerHTML = `<div class="qg-sel-row">
      <div class="qg-zoom-controls"><button type="button" id="qg-out" title="缩小">−</button>
        <span class="qg-zoom" id="qg-zoom">${Math.round(q.z * 100)}%</span>
        <button type="button" id="qg-in" title="放大">＋</button></div>
      ${scopeBtn}${hideDoneBtn}
      ${selHtml}
    </div>`;

  const zoomBy = (k) => {
    // 按钮缩放锚在视口中心（滚轮锚在鼠标位置），不然连点几下目标就飘走了
    const vp = $('#qg-viewport');
    if (vp) {
      const r = vp.getBoundingClientRect();
      qgZoomAt(questLine.zoom * k, r.left + r.width / 2, r.top + r.height / 2);
      return;
    }
    questLine.zoom = Math.min(QG_MAX_ZOOM, Math.max(QG_MIN_ZOOM, Math.round(questLine.zoom * k * 100) / 100));
    qgApplyZoom();   // 只改 transform，不重画（重画一次 16ms，滚轮连点会掉帧）
  };
  const out = $('#qg-out'); if (out) out.addEventListener('click', () => zoomBy(1 / 1.2));
  const inn = $('#qg-in'); if (inn) inn.addEventListener('click', () => zoomBy(1.2));
  const all = $('#qg-all');
  if (all) all.addEventListener('click', () => {
    questLine.query = '';
    const qEl = $('#ql-q');
    if (qEl) qEl.value = '';
    renderQuestGraph();
  });
  const scope = $('#qg-scope');
  if (scope) scope.addEventListener('click', () => {
    questLine.scopeAll = !questLine.scopeAll;
    renderQuestGraph();
  });
  // 连线图里的「隐藏已完成」复用列表那颗按钮的完整逻辑（含存盘），不另写一份
  const hd = $('#qg-hidedone');
  if (hd) hd.addEventListener('click', () => {
    const listBtn = $('#ql-hidedone');
    if (listBtn) { listBtn.click(); return; }
    questLine.autoHide = questLine.autoHide === false;
    qlRender();
  });
  const doneBox = $('#qg-done');
  if (doneBox) doneBox.addEventListener('click', () => {
    const id = questLine.focus;
    if (!id) return;
    const at = centerOf(doneBox); // 重画之前取，不然这颗按钮已经被换掉了
    const on = !questLine.done.has(id);
    // advance：和列表视图的「完成」同一套 —— 这一环离开任务栏、下一环接上
    if (!qlSetTaskDone(id, on, { at, advance: true })) return;
    // 勾选挪了 = 地图上画的任务点变了，左边任务栏也换了行，两处都得刷
    refreshQuests();
    // 点完立刻重画：这个节点和它上游的前置都要马上变成「已完成」，
    // 不能等下一次交互 —— 不然看着像"只标了这一个，前置没动"。
    renderQuestGraph();
  });
  const clearBtn = $('#qg-clear');
  if (clearBtn) clearBtn.addEventListener('click', () => {
    questLine.focus = null;
    qgApplyFocus();
    qgRenderBar();
  });
  // 「不想做/失败」（在「完成」左边那颗小的）：和列表视图里那颗走同一个入口
  const ignoreBox = $('#qg-ignore');
  if (ignoreBox) ignoreBox.addEventListener('click', () => {
    const id = questLine.focus;
    if (!id) return;
    const want = !qlIsIgnored(id);
    if (!qlSetTaskIgnored(id, want)) return;
    // 放弃 = 它不再算"进行中"，图里画哪些节点可能要变（scopeAll 关着时按任务栏里的算），
    // 所以整张重画一次；工具条也跟着换文案（不想做/失败 ↔ 撤销）
    renderQuestGraph();
    if (want) flashQuestStat('已标「不想做/失败」 · 已取消勾选，地图上不再画它（筛选里打开「不想做/失败」能看回来）');
  });
  // 选中节点 -> 在左边任务栏里定位它（同样走 focusQuest 的 fromLine 分支，筛选会自动让路）
  const locateBtn = $('#qg-locate');
  if (locateBtn) locateBtn.addEventListener('click', () => {
    const id = questLine.focus;
    if (id) focusQuest(id, { fromLine: true });
  });
}

/**
 * 把任务线窗口贴到 workarea 的右边。
 * top 必须现算：顶栏会随窗口宽度换行，写死的 top 迟早盖住常驻标注工具条。
 */
/**
 * 把任务线窗口贴到 workarea 的右边。
 * top 必须现算：顶栏会随窗口宽度换行，写死的 top 迟早盖住常驻标注工具条。
 */
function qlPlaceWindow(dlg) {
  const area = $('#workarea');
  const top = area ? area.getBoundingClientRect().top : 0;
  dlg.style.setProperty('--ql-top', `${Math.max(0, Math.round(top)) + 8}px`);
  // 用户 2026-11-12："任务线窗口再大一点，与任务栏和任务详情隔了多远，任务详情就和任务线窗口
  // 隔多远"，随后明确"左边缘距离任务的详情窗口一定距离"。
  // 以前是固定 920px、离任务栏 465px，中间一大片空白；现在左边缘贴到任务栏右边 +24px，
  // 右边距保持 12px，窗口吃掉那段空白（任务栏收起来时回落到 CSS 里的 920px/64vw）。
  const panel = $('#quest-panel');
  const panelOpen = panel && !panel.classList.contains('collapsed');
  if (panelOpen) {
    const r = panel.getBoundingClientRect();
    dlg.style.left = `${Math.round(r.right) + 24}px`;
    dlg.style.right = '12px';
    dlg.style.width = 'auto';
  } else {
    dlg.style.left = '';
    dlg.style.right = '';
    dlg.style.width = '';
  }
}


async function qlOpen() {
  if (QUEST_LINE_DETACHED) return; // 剥离态：任务线窗口不开（按钮本身也已禁用）
  const dlg = $('#questline-dialog');
  if (!dlg) return;
  if (!dlg.open) {
    // show() 而不是 showModal()：模态会加一层遮罩、还会把背后的界面变成 inert，
    // 而这里要的正是"窗口在右边、背后照常能点能拖"。
    dlg.show();
    qlPlaceWindow(dlg);
    // 用户 2026-11-13：任务线开着的时候，主界面那颗「任务栏」按钮不给点 ——
    // 两个窗口并排时误点会把它收起来，任务线右边就突然空出一大块。
    const qBtn = $('#btn-quests');
    if (qBtn) qBtn.disabled = true;
  }
  if (!quest.dump) {
    // 两个容器都写一份：当前显示哪个取决于视图设置，别让"正在载入"落在隐藏的那个里
    const loading = '<div class="ql-empty">正在载入任务数据…</div>';
    const l = $('#ql-list');
    if (l) l.innerHTML = loading;
    const c = $('#qg-canvas');
    if (c) c.innerHTML = loading;
    try { await ensureQuestData(); } catch { /* 数据缺失：render 里会给出说明 */ }
  }
  // 打开时按当前勾选再推断一次（换过任务栏、截图批量勾选之后都能对上）
  qlSyncFromActive();
  // 没展开过任何线：默认把"有进行中环节"的线展开，一进来就看到自己走到哪了
  if (!questLine.expanded.size) {
    for (const l of qlEnsureLines()) {
      if (l.tasks.some((t) => quest.checked.has(t.id))) questLine.expanded.add(l.id);
    }
    saveQuestCfg();
  }
  // 从截图批量勾选进来的任务：直接聚焦到它，省得自己在一堆节点里翻
  if (questLine.view === 'graph' && !questLine.focus && questLine.query === '') {
    const active = [...quest.checked];
    if (active.length === 1) questLine.focus = active[0];
  }
  applyQuestLineView();
  qlRender();
  // 刚打开时把视图挪到"该看的地方"（用户 2026-11-13："任务线刚打开应该移到合适的位置"）。
  // 左边留了半屏空白（为了让最左那条线也能拖到中间），不校正的话一打开就是一片空的。
  if (questLine.view === 'graph') qgRevealFocus();
}

/**
 * 打开任务线时的初始视野：
 *  - 有选中任务 -> 把它滚到视口正中；
 *  - 没有 -> 回到内容左上角（跳过左边那屏空白）。
 * 只在打开时调，重画/缩放时不动用户的滚动位置。
 */
function qgRevealFocus() {
  const vp = $('#qg-viewport');
  const space = $('#qg-space');
  const q = questLine.qg;
  if (!vp || !space || !q || !q.L) return;
  const padL = parseFloat(getComputedStyle(space).paddingLeft) || 18;
  const padT = parseFloat(getComputedStyle(space).paddingTop) || 18;
  const z = Number(questLine.zoom) || 1;
  const node = questLine.focus ? q.L.nodes.find((n) => n.id === questLine.focus) : null;
  if (node) {
    vp.scrollLeft = padL + (node.x + NODE_W / 2) * z - vp.clientWidth / 2;
    vp.scrollTop = padT + (node.y + NODE_H / 2) * z - vp.clientHeight / 2;
  } else {
    // 内容原点是 (padL, padT)；再让出 18px，别贴着边
    vp.scrollLeft = Math.max(0, padL - 18);
    vp.scrollTop = Math.max(0, padT - 18);
  }
}

function qlClose() {
  const dlg = $('#questline-dialog');
  if (dlg && dlg.open) dlg.close();
  // 任务线关了，「任务栏」按钮恢复可用（打开时被禁用以防误收起）。
  const qBtn = $('#btn-quests');
  if (qBtn) qBtn.disabled = false;
}

/** 视图切换：只切显隐和按钮态（重画交给 qlRender） */
function applyQuestLineView() {
  const graph = $('#ql-graph');
  const list = $('#ql-list');
  const isGraph = questLine.view !== 'list';
  if (graph) graph.classList.toggle('hidden', !isGraph);
  if (list) list.classList.toggle('hidden', isGraph);
  const gb = $('#ql-view-graph');
  const lb = $('#ql-view-list');
  if (gb) gb.classList.toggle('active', isGraph);
  if (lb) lb.classList.toggle('active', !isGraph);
  // 用户 2026-11-12："单步任务按钮 连线图模式下不要显示" —— 连线图里单步任务按规则
  // 排在主图下方，不需要这个开关；它只在列表视图里有用（把孤立任务也列出来）。
  const singleChip = $('#ql-single');
  if (singleChip) singleChip.classList.toggle('hidden', isGraph);
}

function qlInit() {
  const open = $('#questline-open');
  if (QUEST_LINE_DETACHED) {
    // 剥离态：按钮留着但按不动，并且写明原因 —— 藏掉的话用户会以为功能丢了、
    // 或者怀疑自己跑的还是旧版；写着"已临时剥离"就一眼看出是这次改动。
    if (open) {
      open.disabled = true;
      open.textContent = '任务线（已临时剥离）';
      open.title = '任务线相关的代码临时摘掉了（renderer/map.js 的 QUEST_LINE_DETACHED），'
        + '用来单独验证"手动展开任务卡顿"是不是它引起的。改回 false 就完整恢复。';
      open.style.opacity = '0.55';
      open.style.cursor = 'not-allowed';
    }
    return;
  }
  if (open) open.addEventListener('click', qlOpen);
  const close = $('#ql-close');
  if (close) close.addEventListener('click', qlClose);
  const dlg = $('#questline-dialog');
  if (dlg) {
    // 非模态 dialog 不会自己响应 Esc（cancel 事件只对 showModal() 生效），下面手动接
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); qlClose(); });
    // 兜底：任何路径关掉 dialog（Esc / 代码 close）都要把「任务栏」按钮放回来，
    // 否则按钮会一直灰着，看着像整个任务栏坏了。
    dlg.addEventListener('close', () => { const qBtn = $('#btn-quests'); if (qBtn) qBtn.disabled = false; });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const d = $('#questline-dialog');
    if (!d || !d.open) return;
    // 搜索框里按 Esc：先清搜索，再按一次才关窗
    const q = $('#ql-q');
    if (q && document.activeElement === q && q.value) {
      q.value = '';
      questLine.query = '';
      qlRender();
      return;
    }
    qlClose();
  });
  // 顶栏换行 / 窗口缩放之后重新贴一次右边
  window.addEventListener('resize', () => {
    const d = $('#questline-dialog');
    if (d && d.open) qlPlaceWindow(d);
  });

  const q = $('#ql-q');
  if (q) {
    q.value = questLine.query;
    q.addEventListener('input', () => {
      // 状态立刻更新（别的分支要读 questLine.query），但**重绘防抖**：
      // 中文输入法打一个字要连发好几个 input，每个都整张重画会一顿一顿的。
      // 另外 100ms 也顺手把"快速连打"合并成一次重绘。
      questLine.query = q.value;
      clearTimeout(questLine.searchTimer);
      questLine.searchTimer = setTimeout(() => qlRender(), 100);
    });
  }
  // 视图切换：连线图 / 列表
  const gb = $('#ql-view-graph');
  if (gb) gb.addEventListener('click', () => {
    if (questLine.view === 'graph') return;
    questLine.view = 'graph';
    applyQuestLineView();
    saveQuestCfg();
    qlRender();
  });
  const lb = $('#ql-view-list');
  if (lb) lb.addEventListener('click', () => {
    if (questLine.view === 'list') return;
    questLine.view = 'list';
    applyQuestLineView();
    saveQuestCfg();
    qlRender();
  });
  applyQuestLineView();

  // 连线图的滚轮缩放 / 空白处拖动平移（只挂一次；节点是整批重画的，别往节点上挂）
  const vp = $('#qg-viewport');
  if (vp) {
    vp.addEventListener('wheel', (e) => {
      if (questLine.view === 'list') return;
      e.preventDefault();
      const k = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      // 以鼠标位置为锚点缩放（用户 2026-11-13："任务线缩放，要依据鼠标位置缩放"）：
      // 以前只改 transform，锚点固定在左上角，想放大看右边那条线，一滚它就跑出视野了。
      qgZoomAt(questLine.zoom * k, e.clientX, e.clientY);
    }, { passive: false });
    let drag = null;
    vp.addEventListener('mousedown', (e) => {
      if (e.target.closest('.qg-node')) return;
      drag = { x: e.clientX, y: e.clientY, l: vp.scrollLeft, t: vp.scrollTop };
      vp.classList.add('dragging');
    });
    window.addEventListener('mousemove', (e) => {
      if (!drag) return;
      vp.scrollLeft = drag.l - (e.clientX - drag.x);
      vp.scrollTop = drag.t - (e.clientY - drag.y);
    });
    window.addEventListener('mouseup', () => {
      if (!drag) return;
      drag = null;
      vp.classList.remove('dragging');
    });
  }

  // 「隐藏已完成」：开关按钮（以前是勾选框，两个视图里都看不出它到底管没管用）
  const hideDoneBtn = $('#ql-hidedone');
  if (hideDoneBtn) {
    qlSyncHideDoneBtn();
    hideDoneBtn.addEventListener('click', () => {
      questLine.autoHide = !questLine.autoHide;
      qlSyncHideDoneBtn();
      saveQuestCfg();
      qlRender();
    });
  }
  const single = $('#ql-single');
  if (single) {
    single.classList.toggle('active', questLine.showSingle);
    single.addEventListener('click', () => {
      questLine.showSingle = !questLine.showSingle;
      single.classList.toggle('active', questLine.showSingle);
      saveQuestCfg();
      qlRender();
    });
  }
  const reset = $('#ql-reset');
  if (reset) {
    reset.addEventListener('click', () => {
      // 用户 2026-11-15：重置也要把「不想做/失败」一起清掉 —— 否则清完任务线里还是红的
      if (!questLine.done.size && !questLine.ignored.size) return;
      const bits = [];
      if (questLine.done.size) bits.push(`${questLine.done.size} 个「已完成」`);
      if (questLine.ignored.size) bits.push(`${questLine.ignored.size} 个「不想做/失败」`);
      if (!confirm(`清空全部 ${bits.join(' + ')}？（不影响任务面板里勾选的任务）`)) return;
      questLine.done.clear();
      questLine.skip.clear();
      questLine.ignored.clear();   // 红色删除线也一起清掉
      saveQuestCfg();
      refreshQuests(); // 全部放回任务列表
      qlRender();
    });
  }
}

// ---------------------------------------------------------------------------
// 剧情（storyline）
// ---------------------------------------------------------------------------
// 数据：data/storylines.json（eftarkov 剧情页的离线快照，tools/fetch-storylines.js 生成）
// 勾选进度：settings.story.checked（本机保存，跟任务勾选一样走 config:set）
//
// 为什么勾选状态要带剧情 id 前缀：分支步骤的 objId 是 `choice:<key>` 这种手写串
// （"case_choice" 之类），跨剧情可能重名，不加前缀会串进度。
const STORY_KIND = { goal: '完成目标', item: '物品收集', key: '钥匙需求', choice: '分支选择' };

const story = {
  data: null,
  loading: null,
  // 剧情进度**按模式分开存**（用户 2026-11-21：「剧情也是 PVE/PVP/PVPS 分开的吧？不是的话应该分开」）。
  // checked/choices 永远是"当前模式"那一份的**同一个引用**（切模式见 applyStoryProgress），
  // 所以下面所有增删都直接落在该模式的存档上，别整体重设这两个变量。
  byMode: null,         // {regular|pve|pvps: {checked:Set, choices:Object}}
  progressMode: null,   // 当前挂着的模式
  checked: new Set(),   // `${storyId}:${objId}`
  choices: {},          // `${storyId}:${objId}` -> 选中的选项 value（路线选择）
  index: null,          // objId -> [{story, step, key}]，日志靠它把任务 id 对回剧情步骤
  current: null,        // 当前展开的剧情 id
  worldOffset: { x: 0, z: 0 }, // 上游剧情点整体世界坐标偏移（story-point-fixes.json 的 _offset）
  saveTimer: null,
};
window.__story = story; // 可视化自检用

const storyKey = (sl, step) => `${sl.id}:${step.objId}`;
// 前置抉择卡片可能出现在别的剧情页（门票 里的「是否上交箱子」属于陨落星辰）：
// 抓取时会给这种 step 标 sourceStoryId，选择要存到来源剧情名下。
const storyChoiceKey = (sl, step) => `${(step && step.sourceStoryId) || sl.id}:${step.objId}`;

/**
 * 原站用 preview_choices 让服务端按选择重新渲染整页；本地把每条组合抓成 variants。
 * 选中条件最多的那个变体（基础变体 when={} 永远兜底）。
 */
function storyVariantFor(sl) {
  let best = null;
  let bestScore = -1;
  for (const v of sl.variants || []) {
    const when = (v && v.when) || {};
    let ok = true;
    for (const [k, want] of Object.entries(when)) {
      if (story.choices[k] !== want) { ok = false; break; }
    }
    if (!ok) continue;
    const score = Object.keys(when).length;
    if (score > bestScore) { best = v; bestScore = score; }
  }
  return best;
}

function storyVisibleSteps(sl) {
  const v = storyVariantFor(sl);
  return (v && Array.isArray(v.steps) && v.steps.length) ? v.steps : (sl.steps || []);
}

function storyProgress(sl) {
  const steps = storyVisibleSteps(sl);
  const total = steps.length;
  let done = 0;
  for (const s of steps) {
    // 路线选择步骤只要选中了一个选项就算完成；普通步骤仍看勾选框。
    if (s.kind === 'choice' ? Boolean(story.choices[storyChoiceKey(sl, s)]) : story.checked.has(storyKey(sl, s))) done++;
  }
  return { done, total };
}

/** 载入剧情快照（失败就当没有，不影响地图其它功能） */
function loadStorylines() {
  if (story.data) return Promise.resolve(story.data);
  if (story.loading) return story.loading;
  story.loading = (async () => {
    try {
      const res = await fetch('http://app.localhost/data/storylines.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      story.data = await res.json();
      // 上游标记点是 SVG 像素，个别点和实际游戏坐标偏差很大（用户报的 Paradigm 航运文件
      // 偏了约 55m）。人工修正放独立文件，重新抓 storylines.json 不会把它覆盖。
      try {
        const fixRes = await fetch('http://app.localhost/data/story-point-fixes.json');
        if (fixRes.ok) {
          const fixes = await fixRes.json();
          const off = fixes && fixes._offset;
          if (off && Number.isFinite(Number(off.x)) && Number.isFinite(Number(off.z))) {
            story.worldOffset = { x: Number(off.x), z: Number(off.z) };
          }
          for (const sl of story.data.storylines || []) {
            for (const st of sl.steps || []) {
              const byMarker = fixes && fixes[st.objId];
              if (!byMarker) continue;
              for (const m of st.maps || []) {
                const f = byMarker[m.markerId];
                if (f) Object.assign(m, f);
              }
            }
          }
        }
      } catch { /* 修正文件缺失不影响剧情主数据 */ }
      // 路线分支：独立文件，避免覆盖上游抓的 storylines.json；缺失就退回默认页。
      try {
        const brRes = await fetch('http://app.localhost/data/storylines-branches.json');
        if (brRes.ok) {
          const br = await brRes.json();
          for (const sl of story.data.storylines || []) {
            if (br && br.variants && Array.isArray(br.variants[sl.id])) sl.variants = br.variants[sl.id];
          }
        }
      } catch { /* 分支文件缺失不影响默认剧情 */ }
      // 数据齐了才能建 objId -> 步骤 的索引（日志同步靠它）
      buildStoryIndex();
    } catch (e) {
      console.warn('剧情数据缺失', e);
      story.data = null;
      story.index = null;
    }
    return story.data;
  })();
  return story.loading;
}

/**
 * 剧情进度的按模式存取（结构照抄任务的 quest.byMode，见 applyQuestProgress 的注释）。
 *
 * 老存档只有一份全局的 `story.checked / choices`（没有 byMode）：迁移时只放进**当前模式**，
 * 其它模式从空开始。以前试过"复制到三个模式"，结果 PVP 直接显示成 PVE 的进度
 * （用户 2026-11-22 报「主线剧情是三个模式混乱的」）—— 复制只是不丢数据，但会把模式搞乱，
 * 而模式的区分本来就是这个功能的意义。
 */
const STORY_MODES = ['regular', 'pve', 'pvps'];

function loadStoryByMode(cfg, activeMode) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const raw = c.byMode && typeof c.byMode === 'object' ? c.byMode : null;
  const hasMode = raw && STORY_MODES.some((k) => raw[k] && typeof raw[k] === 'object');
  const active = STORY_MODES.includes(normMode(activeMode)) ? normMode(activeMode) : 'pve';
  const out = {};
  for (const k of STORY_MODES) {
    // 老存档：全局那一份只给"当时在用的模式"，别的模式空着
    const src = hasMode ? (raw[k] || {}) : (k === active ? c : {});
    out[k] = {
      checked: new Set(Array.isArray(src.checked) ? src.checked : []),
      choices: (src.choices && typeof src.choices === 'object' && !Array.isArray(src.choices))
        ? { ...src.choices } : {},
    };
  }
  return out;
}

function applyStoryProgress(mode) {
  const m = normMode(mode);
  if (!story.byMode) story.byMode = loadStoryByMode((state.cfg && state.cfg.story) || {}, m);
  const b = story.byMode[m] || (story.byMode[m] = { checked: new Set(), choices: {} });
  story.progressMode = m;
  story.checked = b.checked;      // 同一个引用：增删直接落在该模式的存档上
  story.choices = b.choices;
  return m;
}

function serializeStoryByMode(byMode) {
  const out = {};
  for (const k of STORY_MODES) {
    const b = byMode && byMode[k];
    out[k] = {
      checked: b ? [...b.checked] : [],
      choices: b ? { ...b.choices } : {},
    };
  }
  return out;
}

/**
 * objId -> 剧情步骤的索引：日志里只有任务 id，靠它找回"这是哪条剧情的第几步"。
 * 分支选择那种 `choice:xxx` 手写 objId 不是任务 id，跳过。
 */
function buildStoryIndex() {
  const index = new Map();
  for (const sl of (story.data && story.data.storylines) || []) {
    for (const step of sl.steps || []) {
      const id = String(step.objId || '');
      if (!/^[0-9a-f]{24}$/i.test(id)) continue;
      if (!index.has(id)) index.set(id, []);
      index.get(id).push({ story: sl, step, key: storyKey(sl, step) });
    }
  }
  story.index = index;
  return index;
}

function saveStoryCfg() {
  clearTimeout(story.saveTimer);
  story.saveTimer = setTimeout(() => {
    api.setConfig({
      story: {
        byMode: serializeStoryByMode(story.byMode),
        // 老版本只读这两个字段（当前模式的镜像），留着不费事，也方便回退
        checked: [...story.checked],
        choices: { ...story.choices },
      },
    }).catch(() => {});
  }, 400);
}

/**
 * 提醒级通知（原「顶部横栏」）：取消勾选的任务被日志又勾回来时，告诉他换「不想做/失败」。
 * 位置和普通通知一样（renderer/common/notice.js 定的固定位置），只是换琥珀色、停久一点。
 */
function showQuestNotice(text) {
  notice(text, { ttl: 6000, warn: true });
}

/**
 * 普通通知。**所有提示都走这里**，位置固定在窗口水平居中、贴上方。
 * 以前这里自己管一个 2.8 秒的定时器，结果被重复调用时定时器被无限续命，提示永远不消失
 * （用户 2026-12-01 报的"这个提示不会消失"）—— 现在计时/去重都交给 notice.js。
 */
function storyToast(text) {
  notice(text, { ttl: NOTICE_TTL });
}

/** 数据里的相对路径（storyline-icons/…、storyline-images/…）-> http://app.localhost/ 协议 */
const storyAsset = (p) => {
  const s = String(p == null ? '' : p);
  if (!s) return '';
  return /^(?:app:|https?:|data:)/i.test(s) ? s : `http://app.localhost/data/${s}`;
};

/** 塞进单引号 HTML 属性里的 JSON（escapeHtml 不转单引号，标题里有一个就会把属性截断） */
const storyAttrJson = (v) => escapeHtml(JSON.stringify(v)).replace(/'/g, '&#39;');

function storyIconHtml(sl) {
  // 图标是构建期下到 data/storyline-icons 的 webp。缺图时 img 会被摘掉，
  // 只剩深色方块占位（CSP 禁内联事件，所以 error 监听在 JS 里绑）。
  return `<span class="story-ico"><img src="http://app.localhost/data/${escapeHtml(sl.icon)}" alt=""></span>`;
}

function renderStoryList() {
  const box = $('#story-list');
  const count = $('#story-count');
  if (!box) return;
  const list = (story.data && story.data.storylines) || [];
  if (count) count.textContent = list.length ? `共 ${list.length} 条剧情` : '';
  if (!list.length) {
    box.innerHTML = '<div class="story-empty">剧情数据缺失：data/storylines.json 没打包进来。<br>开发环境跑 <b>node tools/fetch-storylines.js</b> 重新生成。</div>';
    return;
  }
  box.innerHTML = list.map((sl) => {
    const { done, total } = storyProgress(sl);
    const pct = total ? Math.round((done / total) * 100) : 0;
    return `<button type="button" class="story-card${total && done === total ? ' done' : ''}" data-story="${escapeHtml(sl.id)}">
      ${storyIconHtml(sl)}
      <span class="story-main">
        <span class="story-name">${escapeHtml(sl.name)}</span>
        <span class="story-bar"><i style="width:${pct}%"></i></span>
      </span>
      <span class="story-num"><b>${done}</b> / ${total}</span>
    </button>`;
  }).join('');
  // 图标加载失败就摘掉 img，只留深色方块（别在列表里留一排破图）
  for (const img of box.querySelectorAll('.story-ico img')) {
    img.addEventListener('error', () => img.remove());
  }
  for (const b of box.querySelectorAll('.story-card')) {
    b.addEventListener('click', () => openStory(b.getAttribute('data-story')));
  }
}

function renderStorySteps(sl) {
  const box = $('#story-steps');
  const prog = $('#story-detail-progress');
  if (!box) return;
  const { done, total } = storyProgress(sl);
  if (prog) prog.textContent = `${done} / ${total}`;

  const visibleSteps = storyVisibleSteps(sl);
  box.innerHTML = visibleSteps.map((s, visibleIndex) => {
    const on = story.checked.has(storyKey(sl, s));
    const badge = STORY_KIND[s.kind] || '';
    const items = (s.items || []).length
      ? `<div class="story-items">${s.items.map((i) => `<span class="story-item">${escapeHtml(i.name)}${i.count ? ` × ${i.count}` : ''}</span>`).join('')}</div>`
      : '';
    // 路线选择：和原站一样是按钮，点一下选中/取消；选择结果存 settings.story.choices。
    const choiceKey = storyChoiceKey(sl, s);
    const chosen = story.choices[choiceKey] || '';
    const opts = (s.options || []).length
      ? `<div class="story-opts">${s.options.map((o) => `<button type="button" class="story-opt${chosen === o.value ? ' on' : ''}" data-choice="${escapeHtml(s.objId)}" data-source-story="${escapeHtml(s.sourceStoryId || '')}" data-value="${escapeHtml(o.value)}"><b>${escapeHtml(o.title)}</b>${o.desc ? `<span>${escapeHtml(o.desc)}</span>` : ''}</button>`).join('')}</div>`
      : '';
    // 攻略正文：guideHtml 是**构建期白名单清洗过**的富文本（只留 p/br/strong/em/ul/li/img，
    // 属性全剥），所以这里可以安全 innerHTML；图片路径换成 http://app.localhost/ 协议，并挂上放大用的 data-shot。
    const shots = (s.images || []).map(storyAsset);
    const guide = s.guideHtml
      ? `<div class="story-guide rich">${s.guideHtml.replace(/<img src="([^"]+)"/g, (m, p) => `<img src="${storyAsset(p)}" alt="" loading="lazy" data-shot="${escapeHtml(p)}"`)}</div>`
      : (s.guide ? `<div class="story-guide">${escapeHtml(s.guide)}</div>` : '');
    // 地图按钮：坐标是上游标记点的像素坐标 + 图幅像素，除一下就是归一化坐标 ——
    // 渲染层再 unproject 成世界坐标，就能精确落到我们的底图上（实测误差 ~1.4% 图宽）。
    const maps = (s.maps && s.maps.length) ? s.maps : (s.map ? [s.map] : []);
    // 同一步骤可能有多个刷新点（同一件物品刷在好几处，最多 7 个），也可能跨好几张图。
    // 用户 2026-11-20："直接显示全部的刷新点，而不是一个点一个定位" ——
    // 所以**按地图分组**：一张图一个按钮，点一次把这图上的点全画出来。
    const mapGroups = storyPointGroups(maps);
    const jump = mapGroups.map(([mapId, group], gi) => {
      const points = group.map((m) => ({
        x: m.x, y: m.y, w: m.w, h: m.h, floor: m.floor,
        worldX: m.worldX, worldY: m.worldY, worldZ: m.worldZ,
      }));
      const payload = { mapId, name: group[0].mapName, title: s.title, points };
      const place = mapGroups.length > 1 ? `在地图上找 ${gi + 1}` : '在地图上找';
      const label = points.length > 1 ? `${place}（${points.length} 处）` : place;
      const floors = [...new Set(group.map((m) => m.floor).filter(Boolean))].join('、');
      const tip = `${group[0].mapName || ''}${floors ? ` · ${floors}` : ''}${points.length > 1 ? ` · 共 ${points.length} 处` : ''}`;
      return `<button type="button" class="story-jump" data-jump='${storyAttrJson(payload)}' title="${escapeHtml(tip || '在地图上找')}">${label}</button>`;
    }).join('');
    return `<div class="story-step${on ? ' done' : ''}${s.kind === 'choice' ? ' choice' : ''}" data-pos="${visibleIndex}" data-shots='${storyAttrJson(shots)}'>
      <label class="story-check" title="勾选=已完成">
        <input type="checkbox" data-obj="${escapeHtml(storyKey(sl, s))}"${on ? ' checked' : ''}>
        <span>${visibleIndex + 1}</span>
      </label>
      <div class="story-body">
        <div class="story-step-title">${escapeHtml(s.title)}${badge ? `<span class="story-kind">${badge}</span>` : ''}${jump}</div>
        ${guide}
        ${items}${opts}
      </div>
    </div>`;
  }).join('');

  /**
   * 勾选/取消勾选后的**级联**（用户 2026-11-20）：
   *   「序号高的点击了完成，那么前面的也要自动完成；前面的取消完成，那么后面的也要取消」。
   * 举例：塔科夫之旅的「使用对讲机联系港口守军」(18) 勾上，
   *       「想办法与港口终点站的守军联系」(17)、「找到港口终点站的入口」(16) 一起勾上；
   *       反过来取消 17，18 也跟着取消。
   *
   * 顺序按**界面上看到的顺序**（visibleSteps，含分支变体），不是原始 index ——
   * 分支会把某些步骤藏起来，拿 index 比大小会跳过用户眼前那几行。
   * 路线选择步骤的完成态由选项决定（见 storyProgress），这里照样跟着勾/取消，
   * 只是进度分子仍按选项算 —— 和用户手点那个勾选框的既有行为一致。
   */
  const applyCascade = (pos, on) => {
    for (const i of storyCascadeTargets(visibleSteps.length, pos, on)) {
      const k = storyKey(sl, visibleSteps[i]);
      if (on) story.checked.add(k); else story.checked.delete(k);
    }
  };

  /** 把 story.checked 的结果刷回每一行（级联会一次改好几行，别只改被点的那一行） */
  const repaintSteps = () => {
    for (const row of box.querySelectorAll('.story-step')) {
      const pos = Number(row.getAttribute('data-pos'));
      const step = visibleSteps[pos];
      if (!step) continue;
      const isOn = story.checked.has(storyKey(sl, step));
      const input = row.querySelector('input[data-obj]');
      if (input) input.checked = isOn;
      row.classList.toggle('done', isOn);
    }
    const p = storyProgress(sl);
    if (prog) prog.textContent = `${p.done} / ${p.total}`;
  };

  for (const cb of box.querySelectorAll('input[data-obj]')) {
    cb.addEventListener('change', () => {
      const key = cb.getAttribute('data-obj');
      const pos = Number(cb.closest('.story-step')?.getAttribute('data-pos'));
      if (cb.checked) story.checked.add(key); else story.checked.delete(key);
      applyCascade(pos, cb.checked);
      repaintSteps();
      saveStoryCfg();
    });
  }
  // 路线选择按钮：点选/取消，存盘；同一组只保留一个选中值。
  for (const b of box.querySelectorAll('.story-opt[data-choice]')) {
    b.addEventListener('click', () => {
      const key = `${b.getAttribute('data-source-story') || sl.id}:${b.getAttribute('data-choice')}`;
      const value = b.getAttribute('data-value') || '';
      if (!value) return;
      if (story.choices[key] === value) delete story.choices[key];
      else story.choices[key] = value;
      const group = b.closest('.story-opts');
      if (group) {
        for (const x of group.querySelectorAll('.story-opt')) {
          x.classList.toggle('on', story.choices[key] === x.getAttribute('data-value'));
        }
      }
      saveStoryCfg();
      // 选择可能改变后续步骤（门票 24 -> 53/60 步），立刻按新变体重画。
      renderStorySteps(sl);
    });
  }
  for (const b of box.querySelectorAll('.story-jump')) {
    b.addEventListener('click', () => {
      let ds = null;
      try { ds = JSON.parse(b.getAttribute('data-jump') || 'null'); } catch { ds = null; }
      if (ds) jumpToStoryMap(ds);
    });
  }
  // 攻略截图：点一下放大（图都在本机 data/ 下，离线也能看）
  for (const img of box.querySelectorAll('.story-guide img')) {
    img.addEventListener('click', () => {
      const row = img.closest('.story-step');
      let list = [];
      try { list = JSON.parse(row?.getAttribute('data-shots') || '[]'); } catch { list = []; }
      const src = img.getAttribute('src');
      const i = list.indexOf(src);
      storyShowShot(list.length ? list : [src], i >= 0 ? i : 0);
    });
    // 缺图时别留破图（构建期没下到这个文件 / 用户删了 data）
    img.addEventListener('error', () => img.classList.add('missing'));
  }
}

// ---------------------------------------------------------------- 截图放大
const shot = { list: [], index: 0 };

function storyShowShot(list, index) {
  const dlg = $('#story-shot-dialog');
  const img = $('#story-shot-img');
  if (!dlg || !img) return;
  shot.list = Array.isArray(list) && list.length ? list : [];
  shot.index = Math.max(0, Math.min(shot.list.length - 1, index || 0));
  if (!shot.list.length) return;
  img.src = shot.list[shot.index];
  const num = $('#story-shot-num');
  if (num) num.textContent = shot.list.length > 1 ? `${shot.index + 1} / ${shot.list.length}` : '';
  const prev = $('#story-shot-prev');
  const next = $('#story-shot-next');
  if (prev) prev.disabled = shot.list.length < 2;
  if (next) next.disabled = shot.list.length < 2;
  if (!dlg.open) dlg.showModal();
}

function storyShotStep(delta) {
  if (shot.list.length < 2) return;
  shot.index = (shot.index + delta + shot.list.length) % shot.list.length;
  storyShowShot(shot.list, shot.index);
}

function openStory(id) {
  const sl = ((story.data && story.data.storylines) || []).find((x) => x.id === id);
  if (!sl) return;
  story.current = id;
  $('#story-list').classList.add('hidden');
  $('#story-detail').classList.remove('hidden');
  $('#story-detail-title').textContent = sl.name;
  renderStorySteps(sl);
}

function storyShowList() {
  story.current = null;
  $('#story-detail').classList.add('hidden');
  $('#story-list').classList.remove('hidden');
  renderStoryList(); // 进度可能变了，回来重新算一遍
}

async function storyOpen() {
  const dlg = $('#story-dialog');
  if (!dlg) return;
  if (!story.data) {
    $('#story-list').innerHTML = '<div class="story-empty">正在载入剧情数据…</div>';
    dlg.showModal();
    await loadStorylines();
  }
  storyShowList();
  if (!dlg.open) dlg.showModal();
}

function storyClose() {
  const dlg = $('#story-dialog');
  if (dlg && dlg.open) dlg.close();
}

/**
 * 跳到剧情步骤对应的地图**并精确落点**。
 *
 * 坐标怎么来的：上游 eftarkov 的标记点给了 `data-marker-x/y` 和 `data-map-width/height`，
 * x/w、y/h 就是归一化坐标（0~1）。这不是猜的 —— 拿两边 36 个相同任务的点位比过，
 * 归一化空间基本重合（平均偏差 1.4% 图宽，最大偏差来自两边取点方式不同）。
 * 所以流程是：归一化 -> 我们的地图像素 -> unproject 成世界坐标 -> focusWorld + 图钉。
 *
 * 切图是异步的（主进程广播 -> 渲染层 loadMapDetail），所以先把落点存进
 * pendingStoryPin，等 state.detail 换成目标图后再应用；同图跳转则立刻应用。
 */
let pendingStoryPin = null;

function jumpToStoryMap(ds) {
  if (!ds || !ds.mapId) return;
  // 一个按钮可能带好几个点（同一件物品的多个刷新点）—— 全部收集起来一次画完
  const raw = Array.isArray(ds.points) && ds.points.length ? ds.points : [ds];
  const points = [];
  for (const p of raw) {
    const w = Number(p.w);
    const h = Number(p.h);
    const x = Number(p.x);
    const y = Number(p.y);
    const hasWorld = Number.isFinite(Number(p.worldX)) && Number.isFinite(Number(p.worldZ));
    const ok = Number.isFinite(x) && Number.isFinite(y) && w > 0 && h > 0;
    if (!hasWorld && !ok) continue;
    points.push({
      u: ok ? x / w : null,
      v: ok ? y / h : null,
      floor: p.floor || null,
      worldX: p.worldX, worldY: p.worldY, worldZ: p.worldZ,
    });
  }
  storyClose();
  pendingStoryPin = points.length ? { mapId: ds.mapId, label: ds.title || '', points } : null;
  api.selectMap({ id: ds.mapId });
  // 同一张图不会重新加载 -> 直接应用；跨图则由 applyPendingStoryPin 在图装好后接手
  applyPendingStoryPin();
  if (!points.length) storyToast('这条步骤没有精确点位，已切到地图');
}

/** 图装好了才落点（否则拿不到投影/像素范围，会算出一个荒唐的坐标） */
function applyPendingStoryPin() {
  if (!pendingStoryPin) return;
  const pin = pendingStoryPin;
  if (!state.detail || state.detail.id !== pin.mapId) return;
  const pb = view.px;
  if (!pb || !(pb.width > 0) || !(pb.height > 0)) {
    // 窗口刚还原 / 图还在解码：下一帧再试，别把落点丢了
    pin.tries = (pin.tries || 0) + 1;
    if (pin.tries <= 20) requestAnimationFrame(applyPendingStoryPin);
    else pendingStoryPin = null;
    return;
  }
  const proj = makeProjection(state.detail);
  const out = [];
  for (const p of pin.points || []) {
    // 人工修正过 / 已换算过的世界坐标直接用，别再走 SVG 像素反投影（上游标记点本身偏了）
    if (Number.isFinite(Number(p.worldX)) && Number.isFinite(Number(p.worldZ))) {
      out.push({ x: Number(p.worldX), z: Number(p.worldZ), label: pin.label });
      continue;
    }
    if (!Number.isFinite(p.u) || !Number.isFinite(p.v)) continue;
    const world = proj.unproject(pb.minX + p.u * pb.width, pb.minY + p.v * pb.height);
    if (!Number.isFinite(world.x) || !Number.isFinite(world.z)) continue;
    // 没换算过的点仍按老规矩加全局偏移（story-point-fixes 的 _offset，现在通常是 0）
    out.push({ x: world.x + story.worldOffset.x, z: world.z + story.worldOffset.z, label: pin.label });
  }
  pendingStoryPin = null;
  if (!out.length) return;
  view.setStoryPin(out);
  // 多个点时聚焦到它们的中心，并按包围盒放大视野 —— 否则几个点全在屏幕外
  const cx = out.reduce((s, p) => s + p.x, 0) / out.length;
  const cz = out.reduce((s, p) => s + p.z, 0) / out.length;
  let span = 0;
  if (out.length > 1) {
    const xs = out.map((p) => p.x), zs = out.map((p) => p.z);
    span = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...zs) - Math.min(...zs)) * 1.8 + 60;
  }
  focusWorld(cx, cz, span || undefined);
  storyToast(out.length > 1
    ? `已在地图上标出 ${out.length} 处：${pin.label}`
    : `已在地图上标出：${pin.label}`);
}

function initStories() {
  const cfg = (state.cfg && state.cfg.story) || {};
  story.byMode = loadStoryByMode(cfg, state.gameMode);
  applyStoryProgress(state.gameMode);
  if (story.data) buildStoryIndex();   // 数据已经加载过就先建索引

  const open = $('#story-open');
  if (open) open.addEventListener('click', storyOpen);
  // 清空**本模式**的剧情进度（用户 2026-11-22）：老存档那份全局进度迁移时进了当前模式，
  // 想换个模式重来就得有地方清。勾错了也用它。
  const reset = $('#story-reset');
  if (reset) {
    reset.addEventListener('click', () => {
      const mode = story.progressMode || normMode(state.gameMode);
      const label = mode === 'regular' ? 'PVP' : mode === 'pvps' ? 'PVPS' : 'PVE';
      const n = story.checked.size;
      const c = Object.keys(story.choices).length;
      if (!n && !c) return;
      if (!confirm(`清空 ${label} 模式下的剧情进度？（${n} 个已勾选步骤${c ? ` + ${c} 处路线选择` : ''}，其它模式不受影响）`)) return;
      story.checked.clear();                       // 指向 byMode[mode].checked 的同一个引用
      for (const k of Object.keys(story.choices)) delete story.choices[k];
      saveStoryCfg();
      renderStoryList();
      storyToast(`已清空 ${label} 模式的剧情进度`);
    });
  }
  const close = $('#story-close');
  if (close) close.addEventListener('click', storyClose);
  const back = $('#story-back');
  if (back) back.addEventListener('click', storyShowList);
  const dlg = $('#story-dialog');
  // Esc 关掉时退回列表，下次打开不会停在上次的详情页
  if (dlg) dlg.addEventListener('cancel', (e) => { e.preventDefault(); storyClose(); storyShowList(); });
  if (dlg) dlg.addEventListener('close', storyShowList);

  // 截图放大框
  const sd = $('#story-shot-dialog');
  if (sd) {
    const closeShot = $('#story-shot-close');
    if (closeShot) closeShot.addEventListener('click', () => sd.close());
    const prev = $('#story-shot-prev');
    const next = $('#story-shot-next');
    if (prev) prev.addEventListener('click', () => storyShotStep(-1));
    if (next) next.addEventListener('click', () => storyShotStep(1));
    sd.addEventListener('click', (e) => { if (e.target === sd) sd.close(); });
    sd.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') { e.preventDefault(); storyShotStep(-1); }
      if (e.key === 'ArrowRight') { e.preventDefault(); storyShotStep(1); }
    });
  }

  loadStorylines(); // 预取，点按钮时不用等
}

/** 载入任务攻略快照（data/task-guides.json，构建期抓取；失败就当作没有攻略，不影响地图） */
function ensureGuideData() {
  if (quest.guides) return Promise.resolve(quest.guides);
  if (quest.guidesLoading) return quest.guidesLoading;
  quest.guidesLoading = (async () => {
    try {
      const res = await fetch('http://app.localhost/data/task-guides.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const dump = await res.json();
      quest.guides = dump.guides || {};
      quest.guideMeta = { fetchedAt: dump.fetchedAt || null, siteName: dump.siteName || '逃离塔科夫中文Wiki', siteUrl: dump.siteUrl || 'https://www.eftarkov.com' };
    } catch (e) {
      console.warn('任务攻略数据缺失', e);
      quest.guides = {};
    }
    return quest.guides;
  })();
  return quest.guidesLoading;
}

function guideOf(taskId) {
  return (quest.guides && quest.guides[taskId]) || null;
}

/**
 * 载入轻量价格索引（data/price-index.json，fetch-economy 产出）。
 * 主窗口不读 8MB 的 economy-dump —— 这里只为了给任务卡算个总价。
 */
function ensurePriceIndex() {
  if (quest.priceIndex) return Promise.resolve(quest.priceIndex);
  if (quest.priceIndexLoading) return quest.priceIndexLoading;
  quest.priceIndexLoading = (async () => {
    try {
      const res = await fetch('http://app.localhost/data/price-index.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      quest.priceIndex = await res.json();
    } catch (e) {
      console.warn('价格索引缺失', e);
      quest.priceIndex = { data: {} };
    }
    return quest.priceIndex;
  })();
  return quest.priceIndexLoading;
}

const fmtRub = (n) => (n == null ? '—' : Math.round(n).toLocaleString('zh-CN') + ' ₽');

/**
 * 「任务要交的物资值多少钱」：拿 wiki 任务页里的物品需求（物品 id + 数量）乘当前价。
 * PVP/PVE/PVPS 用同一个生效模式（日志判定或设置里锁定），所以数字和资料库里看到的一致。
 */
function questValueHtml(guide) {
  const idx = quest.priceIndex && quest.priceIndex.data;
  const reqs = (guide && guide.itemRequirements) || [];
  if (!idx || !reqs.length) return '';
  // price-index 一行 9 个数：[PVP 当前/24h均价/商人收购] [PVE …] [PVPS …]（tools/fetch-economy.js 产出）。
  // 旧快照只有前 6 个（没有 PVPS），那种情况退回 PVP，别让赛季模式显示成"全都没有跳蚤价"。
  // 认不出模式时按**默认 PVE**（3）取价，和 main.js 的 DEFAULT_MODE 保持一致。
  const OFF = { regular: 0, pve: 3, pvps: 6 };
  const off = OFF[state.gameMode] ?? 3;
  const pick = (rec) => {
    if (!rec) return null;
    const o = off + 2 >= rec.length ? 0 : off;
    return rec[o] ?? rec[o + 1] ?? rec[o + 2] ?? null;
  };
  const lines = [];
  let total = 0;
  let counted = 0;
  let unknown = 0;
  for (const r of reqs) {
    if (!r.itemId) continue;
    const unit = pick(idx[r.itemId]);
    const cnt = Number(r.count) || 1;
    const name = r.name ? String(r.name).replace(/\s*[Xx×]\s*\d+$/, '') : questItemName(r.itemId);
    if (unit == null) { unknown++; lines.push(`<div class="row qv-line">${escapeHtml(name)} ×${cnt} · <span class="qv-na">无跳蚤价</span></div>`); continue; }
    total += unit * cnt;
    counted++;
    lines.push(`<div class="row qv-line">${escapeHtml(name)} ×${cnt} · <b>${fmtRub(unit * cnt)}</b></div>`);
  }
  if (!counted && !unknown) return '';
  const head = counted
    ? `需求物资 ${counted} 项 · 合计约 <b>${fmtRub(total)}</b>（${modeLabel(state.gameMode)} 当前价）`
    : '需求物资（均无跳蚤价）';
  const tail = unknown && counted ? ` · 另有 ${unknown} 项无跳蚤价未计入` : '';
  return `<div class="qg-block qv-block"><div class="qg-title">需求物资市值</div><div class="row qv-head">${head}${tail}</div>${lines.join('')}</div>`;
}

/** 展示哪几个 wiki 版块（任务目标我们自己的数据更全，不重复贴） */
const GUIDE_SECTIONS = ['物品收集', '物品需求', '钥匙需求', '任务完成对话', '任务失败对话'];

/** 任务攻略块（内容来自 eftarkov 中文 Wiki 离线快照，构建期已白名单清洗） */
function questGuideHtml(guide) {
  if (!guide) return '';
  const parts = [];
  if (guide.description) {
    parts.push(`<div class="qg-block"><div class="qg-title">任务描述</div><div class="row desc">${escapeHtml(guide.description)}</div></div>`);
  }
  if (guide.hints && guide.hints.length) {
    parts.push(`<div class="qg-hint">💡 ${escapeHtml(guide.hints.join('；'))}</div>`);
  }
  if (guide.guideHtml) {
    parts.push(`<div class="qg-block"><div class="qg-title">任务攻略</div><div class="qg-rich">${guide.guideHtml}</div></div>`);
  }
  for (const s of guide.sections || []) {
    if (!GUIDE_SECTIONS.includes(s.title) || !s.html) continue;
    parts.push(`<div class="qg-block"><div class="qg-title">${escapeHtml(s.title)}</div><div class="qg-rich">${s.html}</div></div>`);
  }
  if (guide.rewardsHtml) {
    parts.push(`<div class="qg-block"><div class="qg-title">奖励</div><div class="qg-rich qg-rewards">${guide.rewardsHtml}</div></div>`);
  }
  if (!parts.length) return '';
  // 攻略内容整体套一个可滚动容器：卡片本身高度可控，关闭/操作按钮永远在视口里
  return `<div class="qg-wrap">${parts.join('\n')}</div>`;
}

/** 攻略里的地图深链 / 物品链接 / 截图：接上本软件自己的能力 */
function wireGuideContent(card) {
  for (const img of card.querySelectorAll('.qg-rich img[data-shot]')) {
    const name = img.getAttribute('data-shot');
    img.loading = 'lazy';
    img.src = `http://app.localhost/data/task-shots/${name}.webp`;
    img.addEventListener('click', () => openShotViewer(`task-shots/${name}.webp`, '攻略截图'));
    img.addEventListener('error', () => { img.style.display = 'none'; });
  }
  for (const a of card.querySelectorAll('.qg-rich a[data-map]')) {
    // 用户 2026-11-15："跳转功能也别留，图钉也别留，这没用！"
    // 这条是攻略正文从 Wiki 带过来的 `<a data-map>📍在地图上查看</a>`（不是我们画的按钮，
    // 所以前两次按「在地图上查看」搜源码都搜不到）。整条删掉，并把包着它的「【】」一起收掉。
    const prev = a.previousSibling;
    const next = a.nextSibling;
    if (prev && prev.nodeType === 3) prev.nodeValue = String(prev.nodeValue).replace(/【\s*$/, '');
    if (next && next.nodeType === 3) next.nodeValue = String(next.nodeValue).replace(/^\s*】/, '');
    a.remove();
  }
  for (const a of card.querySelectorAll('.qg-rich a[data-item]')) {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const id = a.getAttribute('data-item');
      if (api.openLibrary) api.openLibrary({ tab: 'items', id });
      else api.openExternal(`https://www.eftarkov.com/item/${id}`);
    });
  }
  for (const a of card.querySelectorAll('.qg-rich a[data-task]')) {
    a.addEventListener('click', (e) => { e.preventDefault(); focusQuest(a.getAttribute('data-task')); });
  }
  for (const a of card.querySelectorAll('.qg-rich a[href^="http"]')) {
    a.addEventListener('click', (e) => { e.preventDefault(); api.openExternal(a.getAttribute('href')); });
  }
}

function saveQuestCfg() {
  clearTimeout(quest.saveTimer);
  quest.saveTimer = setTimeout(() => {
    // 进度（checked / done / doneSkip / ignored）按模式分开存：三份一起写。
    // **必须三份都带上** —— 主进程 config:set 对 quests 是整体替换（浅合并），
    // 只传当前模式会把另外两个模式的存档抹掉。
    const byMode = serializeByMode(quest.byMode);
    api.setConfig({
      quests: {
        byMode,
        hiddenObjectives: [...quest.hiddenObjectives],
        open: quest.ui.open !== false,
        mapOnly: quest.ui.mapOnly !== false,
        locationOnly: quest.ui.locationOnly !== false,
        // 关键：必须带上 filtersRev。主进程 config:set 对 quests 是整体替换，
        // 少写这个键 -> 下次启动 migrateQuestFilters 认为还是老存档，把三个筛选又拨回出厂值。
        filtersRev: 2,
        // 上次按哪个转生切点清过进度：不落盘的话，每次重启都会把用户重勾的任务再清一遍
        cutoffSeen: { ...quest.cutoffSeen },
        showKill: Boolean(quest.ui.showKill),
        // 「击杀区」筛选（只看有击杀区的任务），2026-12-09 起和 showKill 分开存
        killOnly: Boolean(quest.ui.killOnly),
        taskColors: quest.ui.taskColors === true,
        logSync: quest.ui.logSync !== false,
        // 按商人分组（默认开）：关掉就是一张平铺的大列表，行上会补商人名
        groupByTrader: quest.ui.groupByTrader !== false,
        checkedOnly: Boolean(quest.ui.checkedOnly),
        peerCheckedOnly: Boolean(quest.ui.peerCheckedOnly),
        showDone: Boolean(quest.ui.showDone),
        trader: quest.ui.trader || '',
        levelMax: Number(quest.ui.levelMax) || 0,
        opacity: Number(quest.ui.opacity) || 0.18,
        // 底栏「本图要带」的收起/展开（记住上次的选择）
        carryOpen: quest.ui.carryOpen !== false,
        // 任务线：展开的线 + 视图偏好（进度在 byMode 里，见上）
        showIgnored: Boolean(quest.ui.showIgnored),
        lineExpanded: [...questLine.expanded],
        lineAutoHide: questLine.autoHide !== false,
        lineSingle: Boolean(questLine.showSingle),
        lineView: questLine.view === 'graph' ? 'graph' : 'list',
      },
    }).catch(() => {});
  }, 400);
}

function currentMapId() {
  return state.detail ? state.detail.id : null;
}

/** 当前地图上、已勾选、有地点可画的任务 -> 交给渲染层
 *  注意：这里刻意不受侧边栏的搜索/筛选影响 —— 地图上永远显示"你勾选的全部"，
 *  否则一搜索就会把地图上的标记也一起搜没，很容易以为勾选丢了。
 *  队友勾选的任务也一起画（房间共享）：**同一个任务两人都勾了只画一次**，
 *  鼠标悬停在标记上能看到是谁勾的。 */
/** 同一张图多个已勾选任务的颜色盘（深色主题下都能分清） */
const QUEST_TASK_COLORS = [
  '#22d3ee', '#f59e0b', '#a78bfa', '#34d399', '#f472b6', '#60a5fa',
  '#facc15', '#fb7185', '#2dd4bf', '#c084fc', '#4ade80', '#f97316',
];

function syncQuestLayer() {
  const mapId = currentMapId();
  if (!mapId || !quest.dump) {
    quest.taskColors = new Map();
    quest.colorCoded = false;
    syncQuestColorStrips();
    view.setQuests([]);
    view.setQuestKill({ on: false, zones: 0, spots: 0 });
    return 0;
  }
  // 谁勾了这个任务：'' = 我，其它是队友的 peerId
  const ownersOf = new Map();
  const addOwner = (taskId, owner) => {
    if (!taskId) return;
    if (!ownersOf.has(taskId)) ownersOf.set(taskId, new Set());
    ownersOf.get(taskId).add(owner);
  };
  for (const id of quest.checked) addOwner(id, '');
  const peerQuests = (state.room && state.room.quests) || {};
  for (const [pid, ids] of Object.entries(peerQuests)) {
    if (!Array.isArray(ids)) continue;
    for (const id of ids) addOwner(id, pid);
  }

  const items = [];
  // 图例「任务标记 > 击杀区」的计数（2026-12-09）：本图已勾选任务一共有几个击杀区。
  // **和 showKill 无关** —— 击杀区没画出来时图例也要显示"有几个"，用户才知道有没有/要不要打开。
  let killZoneCount = 0;
  let killSpotCount = 0;
  for (const task of quest.dump.tasks || []) {
    const owners = ownersOf.get(task.id);
    if (!owners) continue;
    // 已完成的任务不再画。写入口已经保证"完成 = 取消勾选"，这里兜的是**历史存档**
    // （旧版本留下的 checked + done 同时存在，用户 2026-12-25 报的那 9 个），
    // 让它们开一次就自动消失，不用用户挨个重新点一遍。
    // 队友也勾着的时候保留：那是队友还在做的地点，不该被我的「已完成」抹掉。
    if (owners.size === 1 && owners.has('') && questLine.done && questLine.done.has(task.id)) continue;
    const kill = taskKillZones(task, mapId, { hiddenObjectives: quest.hiddenObjectives });
    killZoneCount += kill.zones.length;
    killSpotCount += kill.spots.length;
    const loc = taskLocation(task, mapId, { showKill: quest.ui.showKill, hiddenObjectives: quest.hiddenObjectives });
    if (!loc.zones.length && !loc.spots.length) continue;
    const tr = quest.tradersById.get(task.trader);
    const peers = [...owners].filter(Boolean);
    items.push({
      id: task.id,
      label: `${task.name}${tr ? ` · ${tr.name}` : ''}`,
      zones: loc.zones,
      spots: loc.spots,
      // 这个任务的击杀区（不受 showKill 影响）：图例「击杀区」的「→」定位、悬停数据都从这里取
      killZones: kill.zones,
      killSpots: kill.spots,
      mine: owners.has(''),
      peers,
      ownersText: questOwnersText(owners),
    });
    if (items.length >= MAX_DRAWN_TASKS) break;
  }
  // 同一张图有 2 个以上已勾选、有地点的任务才分色；只有一个就保持原来的橙色，
  // 免得用户看到"只有一个任务却突然变色"。
  quest.taskColors = new Map();
  quest.colorCoded = quest.ui.taskColors === true && items.length >= 2;
  if (quest.colorCoded) {
    items.forEach((it, i) => {
      it.color = QUEST_TASK_COLORS[i % QUEST_TASK_COLORS.length];
      quest.taskColors.set(it.id, it.color);
    });
  }
  view.setQuests(items);
  // 图例「任务标记 > 击杀区」：开关状态（= showKill）+ 本图击杀区总数（没画出来也要有数）
  view.setQuestKill({ on: Boolean(quest.ui.showKill), zones: killZoneCount, spots: killSpotCount });
  syncQuestColorStrips();
  return items.length;
}

/** 把颜色同步到已经画出来的任务行右侧条带（勾选后不整表重画也要立刻变色） */
function syncQuestColorStrips() {
  for (const row of document.querySelectorAll('.quest-row')) {
    const strip = row.querySelector('.quest-row-color');
    if (!strip) continue;
    const color = quest.colorCoded ? quest.taskColors.get(row.dataset.taskId) : null;
    if (color) {
      strip.style.background = color;
      strip.classList.add('show');
      strip.title = '这个任务在地图上的颜色';
    } else {
      strip.classList.remove('show');
      strip.style.background = '';
      strip.removeAttribute('title');
    }
  }
}

/** 队友昵称（拿不到就退回 id） */
function peerNameOf(pid) {
  const peers = (state.room && state.room.peers) || [];
  const p = peers.find((x) => x && x.id === pid);
  return (p && (p.nick || p.id)) || '队友';
}

/** 角标上的队友名：短名直接用，长的截断（完整名字在 title 与展开明细里） */
function peerShortName(nick) {
  const s = String(nick == null ? '' : nick);
  return s.length > 4 ? `${s.slice(0, 4)}…` : s;
}

/** "谁勾选了"的可读文字：你 + 队友昵称 */
function questOwnersText(owners) {
  const parts = [];
  if (owners.has('')) parts.push('你');
  for (const pid of owners) {
    if (pid) parts.push(peerNameOf(pid));
  }
  return parts.join(' + ');
}

/** 重画侧边栏 + 同步地图图层 */
/**
 * 重画任务面板。
 *
 * `listOnly: true` = **只更新列表**（搜索框用）。搜索词不影响地图标记、图例、地图下拉里的
 * 勾选数、底栏「本图要带」，所以这四样一律跳过 —— `syncQuestLayer()` 要遍历全部 559 个任务
 * 重算地点（`taskLocation()` 是几何计算），是这一整段里最贵的一步。
 * 用户报"搜索逻辑会导致卡顿"，实测（历史探针）勾选/切筛选一次 refreshQuests 就要 95ms，
 * 而搜索只需要重画那 560 行列表。
 */
/**
 * 勾选/取消勾选后只更新本组标题的「✓N / total」。
 *
 * 用户 2026-11-15："一点击勾选，任务栏就会跳动一下，不要这样"。
 * 原来勾一下就是 refreshQuests() 整表重建（560 行 innerHTML 全拆全建），
 * 滚动位置、sticky 标题、行高都会抖一下。普通勾选只影响这几个地方，没必要重建。
 */
function updateQuestGroupCount(row) {
  const sec = row && row.closest ? row.closest('.quest-trader-group') : null;
  if (!sec) return;
  const el = sec.querySelector('.quest-trader-count');
  if (!el) return;
  const rows = [...sec.querySelectorAll('.quest-row')];
  const total = rows.length;
  const checked = rows.filter((r) => quest.checked.has(String(r.dataset.taskId))).length;
  el.innerHTML = checked
    ? `<span class="quest-trader-checked">✓${checked}</span> / ${total}`
    : String(total);
}

/** 轻量刷新状态栏的勾选数（勾选时不重算 filtered，只改数字） */
function refreshQuestStatLight() {
  const stat = $('#quest-stat');
  if (stat) stat.textContent = stat.textContent.replace(/已勾选 \d+/, `已勾选 ${quest.checked.size}`);
}

function refreshQuests({ listOnly = false } = {}) {
  const panel = $('#quest-panel');
  const list = $('#quest-list');
  const keepScroll = list.scrollTop;
  quest.lastMapId = currentMapId();

  if (!quest.dump) {
    list.innerHTML = '<div class="quest-empty">正在加载任务数据…</div>';
    $('#quest-stat').textContent = '未加载';
    renderQuestCarry(); // 没数据就没有"要带"清单，顺手把底栏藏掉
    return;
  }

  const tasks = quest.dump.tasks || [];
  const mapId = currentMapId();
  // 队友勾选的任务（房间共享）：筛选「队友勾选」用 ids，列表角标/展开明细用 byTask
  const peerIdx = peerQuestIndex(state.room && state.room.quests);
  quest.peerIdx = peerIdx;
  const filterOpts = {
    query: quest.ui.query,
    traderId: quest.ui.trader,
    mapId,
    mapOnly: quest.ui.mapOnly !== false,
    locationOnly: quest.ui.locationOnly !== false,
    checkedOnly: Boolean(quest.ui.checkedOnly),
    checked: quest.checked,
    peerCheckedOnly: Boolean(quest.ui.peerCheckedOnly),
    peerChecked: peerIdx.ids,
    // 「击杀区」筛选（2026-12-09）：只看有击杀区的任务；画不画击杀区由 showKill（图例「击杀区」）管
    killOnly: Boolean(quest.ui.killOnly),
    showKill: Boolean(quest.ui.showKill),
    levelMax: Number(quest.ui.levelMax) || 0,
    // 「已完成」筛选（2026-12-09 用户改口）：平时仍然藏起来；勾上之后不光是放出来，
    // 还要**置顶**（单独一个「已完成」分组排在所有商人前面）。所以这里不能当"只看"用。
    doneIds: questLine.done,
    showDone: Boolean(quest.ui.showDone),
    // 「不想做/失败」同理：默认隐掉，打开筛选才看得到（那是撤销的地方）
    ignoredIds: questLine.ignored,
    showIgnored: Boolean(quest.ui.showIgnored),
  };
  const filtered = filterTasks(tasks, quest.tradersById, filterOpts);
  // 列表空了但"其实只是被已完成/不想做/失败筛掉了"：得说清楚，否则用户以为任务数据丢了。
  // 「不想做/失败」还是"只看"语义，所以只在两个开关都没开时才提示"点上面的筛选就能看回来"。
  const noStatusFilter = !filterOpts.showDone && !filterOpts.showIgnored;
  // 这两个数字只为了"列表空了但其实是已完成/不想做/失败被隐藏了"那句提示。
  // 有搜索词时不光算它没用（空列表该说"没有匹配的任务"），而且要多跑两遍全量 filterTasks。
  // 「已完成」的隐藏数要单独过滤：勾上之后 filterTasks 返回的是"全部 + 已完成置顶"。
  const hiddenDoneCount = (!filterOpts.query && !filtered.length && noStatusFilter && filterOpts.doneIds.size)
    ? filterTasks(tasks, quest.tradersById, { ...filterOpts, showDone: true })
      .filter((t) => filterOpts.doneIds.has(t.id)).length
    : 0;
  const hiddenIgnoredCount = (!filterOpts.query && !filtered.length && noStatusFilter && filterOpts.ignoredIds.size)
    ? filterTasks(tasks, quest.tradersById, { ...filterOpts, showIgnored: true }).length
    : 0;
  // 勾了「已完成」：拎出来单独置顶（排在所有商人分组前面），剩下的照旧按商人分组
  const pinDone = Boolean(quest.ui.showDone);
  const doneTasks = pinDone ? filtered.filter((t) => questLine.done.has(t.id)) : [];
  const restTasks = pinDone ? filtered.filter((t) => !questLine.done.has(t.id)) : filtered;
  let drawn;
  if (listOnly && quest.lastDrawn != null) {
    drawn = quest.lastDrawn;   // 搜索只改列表：地图那一坨一个都不重算
  } else {
    drawn = syncQuestLayer();
    quest.lastDrawn = drawn;
    renderQuestCarry(); // 底栏「本图要带」跟着勾选/取消勾选/切图一起变
    renderLegend(); // 任务/玩家图例项的数量要跟着更新（"地图上有的图例里必有"）
    renderMapSelect(); // 下拉里每张地图后面的"已勾选任务数"也要跟着变
  }

  list.innerHTML = '';
  if (!tasks.length) {
    list.innerHTML = '<div class="quest-empty">任务数据没有加载出来，请重新打开程序试试。</div>';
  } else if (!filtered.length) {
    let hint;
    if (hiddenDoneCount || hiddenIgnoredCount) {
      const parts = [];
      if (hiddenDoneCount) parts.push(`${hiddenDoneCount} 个<b>已完成</b>`);
      if (hiddenIgnoredCount) parts.push(`${hiddenIgnoredCount} 个<b>不想做/失败</b>`);
      hint = `当前筛选下只剩 ${parts.join(' / ')} 的任务，它们默认被隐藏了。<br>点上面的「已完成」/「不想做/失败」可以单独看那份清单。`;
    } else if (quest.ui.showDone) {
      // 「已完成」现在是"放出来 + 置顶"，不是"只看"：列表空说明是别的筛选卡住了
      hint = '当前筛选下没有任务。<br>「已完成」会把已完成的任务放到最前面（不再只看已完成），试试关掉"本图"或"有地点"。';
    } else if (quest.ui.showIgnored) {
      // 「不想做/失败」还是"只看"：列表空就是这份清单里没有
      hint = '「不想做/失败」清单里没有符合当前筛选的任务。<br>这类清单只显示被标成该状态的任务，试试关掉"本图"或"有地点"。';
    } else if (quest.ui.checkedOnly && quest.ui.peerCheckedOnly) {
      hint = '我和队友没有"都勾选"的任务。<br>两个筛选都开着时 = 只看交集（想看我或队友勾的，关掉其中一个）。';
    } else if (quest.ui.peerCheckedOnly) {
      hint = peerIdx.ids.size
        ? '队友勾选的任务里没有符合当前筛选的。<br>试试关掉"本图"或"有地点"。'
        : '还没有看到队友勾选的任务。<br>需要三件事同时成立：房间联机已连上、服务端支持共享勾选（新服务端）、队友那边确实勾了任务。';
    } else if (quest.ui.checkedOnly) {
      hint = '还没有勾选任何任务。<br>取消"已勾选"筛选，搜索任务名后点左侧方框勾选。';
    } else {
      hint = (quest.ui.mapOnly !== false && mapId) ? '当前地图没有符合筛选的任务。<br>试试关掉"本图"或"有地点"。' : '没有匹配的任务，换个关键词试试。';
    }
    list.innerHTML = `<div class="quest-empty">${hint}</div>`;
  } else {
    // 不再截断行数：任务库一共 500 多条，以前只画前 400 行，
    // 关掉「本图」看全部时最后那一百个任务就永远看不见了。
    // 勾了「已完成」：上面一个「已完成」组钉在最上面（用户 2026-12-09：
    // 平时不显示，勾上之后置顶显示，而不是把列表换成"只剩已完成"），
    // 下面再套一个「未完成」组装剩下的（同一天用户补的："只做了已完成的筛选组，
    // 没有做未完成的组"），未完成组里仍按商人分。折叠状态记在 '__done__' / '__undone__' 上。
    // 「队友勾选」+ 房间里有多个队友：按人分组（用户 2026-12-10："如果有多个，
    // 将队友勾选任务按人分类"）。一条任务被两个人勾了不重复出现两遍，单独进最上面
    // 的「共同勾选」组 —— 否则同一行在两组里各一份，看着像任务重复。
    const peerIds = [...peerIdx.byPeer.keys()];
    const peerSplit = Boolean(quest.ui.peerCheckedOnly) && peerIds.length > 1;
    const sortByLevel = (arr) => arr.sort((a, b) => (a.level || 0) - (b.level || 0) || String(a.name).localeCompare(String(b.name), 'zh'));
    const fillPeerSections = (host) => {
      const shared = [];
      const byPeer = new Map(peerIds.map((pid) => [pid, []]));
      for (const t of restTasks) {
        const owners = peerIdx.byTask.get(t.id) || [];
        if (owners.length === 1 && byPeer.has(owners[0])) byPeer.get(owners[0]).push(t);
        else shared.push(t);
      }
      if (shared.length) {
        host.appendChild(questTraderSection({
          trader: { id: '__peer_shared__', name: '共同勾选', nickname: '' },
          count: shared.length,
          tasks: sortByLevel(shared),
        }, mapId));
      }
      for (const pid of peerIds) {
        const mine = byPeer.get(pid) || [];
        if (!mine.length) continue;
        host.appendChild(questTraderSection({
          trader: { id: `__peer__${pid}`, name: peerNameOf(pid), nickname: '队友' },
          count: mine.length,
          tasks: sortByLevel(mine),
        }, mapId));
      }
    };
    const fillRest = (host) => {
      if (peerSplit) {
        fillPeerSections(host);
        return;
      }
      if (quest.ui.groupByTrader === false) {
        // 不分商人：全部任务平铺成一张列表，按等级/名字排（行上补商人名，否则看不出是谁给的任务）
        const flat = [...restTasks].sort((a, b) => (a.level || 0) - (b.level || 0) || String(a.name).localeCompare(String(b.name), 'zh'));
        const rows = document.createElement('div');
        rows.className = 'quest-rows quest-rows-flat';
        for (const t of flat) rows.appendChild(questRow(t, mapId, { showTrader: true }));
        host.appendChild(rows);
        return;
      }
      const groups = groupTasks(restTasks, quest.tradersById);
      for (const g of groups) host.appendChild(questTraderSection(g, mapId));
    };
    if (pinDone && doneTasks.length) {
      list.appendChild(questTraderSection({
        trader: { id: '__done__', name: '已完成', nickname: '' },
        count: doneTasks.length,
        tasks: doneTasks,
      }, mapId));
    }
    if (pinDone && restTasks.length) {
      list.appendChild(questBucketSection(
        { id: '__undone__', name: '未完成', count: restTasks.length },
        mapId,
        fillRest,
      ));
    } else if (!pinDone) {
      fillRest(list);
    }
  }
  syncQuestColorStrips();
  list.scrollTop = keepScroll;

  // 状态栏
  const mapName = state.detail ? state.detail.name : null;
  const checkedOnMap = [...quest.checked].filter((id) => {
    const t = tasks.find((x) => x.id === id);
    return t && mapId && (t.maps || []).includes(mapId);
  }).length;
  $('#quest-stat').textContent = mapName
    ? `本图 ${filtered.length} 个 · 已勾选 ${quest.checked.size}（本图 ${checkedOnMap}）${peerIdx.ids.size ? ` · 队友勾选 ${peerIdx.ids.size}` : ''} · 画了 ${drawn}`
    : `共 ${tasks.length} 个任务 · 已勾选 ${quest.checked.size}（等待识别地图）`;
  // 以前这里还有一条横幅（"勾选的 N 个任务在这张图上没有位置 · 切到 XX · 另有 M 个任务
  // 公开数据里没有坐标"）。用户原话（2026-11-11）："把任务栏里面的『勾选的xx任务在这张图上
  // 没有位置  切到xxx 另有xx个任务公开数据里没有坐标』去掉"。
  // 位置信息现在只在**任务行**上（`位置在 XX` / `无坐标` 角标）+ 展开明细里的切图按钮，
  // 不再在列表底部额外挂一条常驻提示。
}

/**
 * 一个商人分组。
 * 以前商人下面还按"起始/前期/中期/后期/终局"再分一层小节 —— 用户明确要求去掉：
 * 同一个商人的任务直接平铺，按等级从小到大排（同等级按名字），
 * 想看进度就靠行上的「Lv」角标和「链N」角标，不再多一层折叠。
 */
function questTraderSection(group, mapId) {
  const sec = document.createElement('section');
  sec.className = 'quest-trader-group';
  const collapsed = quest.collapsedTraders.has(group.trader.id);
  sec.classList.toggle('collapsed', collapsed);

  const checkedInGroup = group.tasks.filter((t) => quest.checked.has(t.id)).length;
  const head = document.createElement('div');
  head.className = 'quest-trader-head';
  head.innerHTML = `
    <span class="legend-caret">${collapsed ? '▶' : '▼'}</span>
    <span class="quest-trader-name"></span>
    <span class="quest-trader-en"></span>
    <span class="quest-trader-count"></span>`;
  head.querySelector('.quest-trader-name').textContent = group.trader.name;
  head.querySelector('.quest-trader-en').textContent = group.trader.nickname || '';
  const countEl = head.querySelector('.quest-trader-count');
  countEl.innerHTML = checkedInGroup
    ? `<span class="quest-trader-checked">✓${checkedInGroup}</span> / ${group.count}`
    : String(group.count);
  head.addEventListener('click', () => {
    const willCollapse = !quest.collapsedTraders.has(group.trader.id);
    if (willCollapse) quest.collapsedTraders.add(group.trader.id);
    else quest.collapsedTraders.delete(group.trader.id);
    sec.classList.toggle('collapsed', willCollapse);
    head.querySelector('.legend-caret').textContent = willCollapse ? '▶' : '▼';
    // 用户 2026-11-15：在某个商人组中间点折叠，内容一收，视口会落到下一个商人的
    // 任务中间。折叠后把这一组的标题对齐到任务栏顶部 —— 下面正好接下一个商人的条。
    if (willCollapse) {
      const list = $('#quest-list');
      if (list) {
        requestAnimationFrame(() => {
          // sec 不是 sticky，它的 rect 反映真实内容位置；用内容坐标算，滚动位置多深都准
          const top = sec.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
          list.scrollTop = Math.max(0, top);
        });
      }
    }
  });
  sec.appendChild(head);

  const rows = document.createElement('div');
  rows.className = 'quest-rows';
  // 整组全画：不再按总行数截断（见 refreshQuests 里的说明）
  for (const task of group.tasks) rows.appendChild(questRow(task, mapId));
  sec.appendChild(rows);
  return sec;
}

/**
 * 整桶分组：「未完成」这种横跨所有商人的大组（2026-12-09 用户：
 * 勾「已完成」后要"上面是「已完成」组，下面是「未完成」组"）。
 * 和 questTraderSection 的区别是组里的内容由调用方填 ——
 * 「未完成」桶里还要按商人再分一层。折叠状态和商人组共用 quest.collapsedTraders
 * （键是 '__undone__' 这种伪 id，不会撞真实商人 id）。
 */
function questBucketSection(bucket, mapId, fillBody) {
  const sec = document.createElement('section');
  sec.className = 'quest-trader-group quest-bucket';
  const collapsed = quest.collapsedTraders.has(bucket.id);
  sec.classList.toggle('collapsed', collapsed);

  const head = document.createElement('div');
  head.className = 'quest-trader-head quest-bucket-head';
  head.innerHTML = `
    <span class="legend-caret">${collapsed ? '▶' : '▼'}</span>
    <span class="quest-trader-name"></span>
    <span class="quest-trader-count"></span>`;
  head.querySelector('.quest-trader-name').textContent = bucket.name;
  head.querySelector('.quest-trader-count').textContent = String(bucket.count);
  // 折叠行为和商人组一致：收起后把这一组的标题对齐到任务栏顶部
  head.addEventListener('click', () => {
    const willCollapse = !quest.collapsedTraders.has(bucket.id);
    if (willCollapse) quest.collapsedTraders.add(bucket.id);
    else quest.collapsedTraders.delete(bucket.id);
    sec.classList.toggle('collapsed', willCollapse);
    head.querySelector('.legend-caret').textContent = willCollapse ? '▶' : '▼';
    if (willCollapse) {
      const list = $('#quest-list');
      if (list) {
        requestAnimationFrame(() => {
          const top = sec.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
          list.scrollTop = Math.max(0, top);
        });
      }
    }
  });
  sec.appendChild(head);

  const body = document.createElement('div');
  body.className = 'quest-bucket-body';
  fillBody(body);
  sec.appendChild(body);
  return sec;
}

/** 单个任务行 */
function questRow(task, mapId, opts = {}) {
  const row = document.createElement('div');
  const checked = quest.checked.has(task.id);
  row.className = 'quest-row' + (checked ? ' checked' : '');
  row.dataset.taskId = task.id;
  // 等级写到行上：验收/调试直接读 DOM 就行，不用回 dump 里按 id 反查
  // （补录层曾经让同一个 id 出现两条，反查永远只返回第一条 —— 看着像"列表没按等级排"）
  row.dataset.level = String(Number(task.level) || 0);

  // 注意：这里用 div 而不是 label —— label 会让"点任务名"变成切换勾选框，
  // 而点击任务名应该是展开目标明细、点方框才是勾选。
  const main = document.createElement('div');
  main.className = 'quest-row-main';
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = checked;
  box.addEventListener('change', () => {
    setQuestChecked(task.id, box.checked);
    row.classList.toggle('checked', box.checked);
    if (quest.ui.checkedOnly) {
      // 「只看已勾选」开着：勾掉一个它就该从列表里消失，只能重画
      refreshQuests();
    } else {
      // 普通勾选只影响：本组标题计数 / 地图任务点 / 图例计数 / 地图下拉勾选数 / 底栏要带。
      // 不重建列表 —— 用户 2026-11-15："一点击勾选，任务栏就会跳动一下，不要这样"。
      updateQuestGroupCount(row);
      syncQuestLayer();
      renderQuestCarry();
      renderLegend();
      renderMapSelect();
      refreshQuestStatLight();
    }
    saveQuestCfg();
    // 勾上 = 我正在做这个任务 -> 任务线上它前面的环节按定义已经做完了，顺手推断一次
    qlScheduleSync();
  });

  // 勾选框热区（用户 2026-11-15："判定范围大些，把勾选框下面、任务描述左边空白部分利用上"）：
  // 包一层 <label> —— 点它内部任何位置都等于点勾选框，所以下方空白和与文字之间的间隙都能用上。
  // 只包勾选框、不包任务名（包了任务名就会"点名字 = 勾选"，那是另一条明确不要的行为）。
  const checkHit = document.createElement('label');
  checkHit.className = 'quest-check-hit';
  checkHit.appendChild(box);

  const text = document.createElement('div');
  text.className = 'quest-row-text';
  const name = document.createElement('div');
  name.className = 'quest-row-name';
  name.textContent = task.name;
  name.title = `${task.name}\n${zhWikiUrl(task.id)}${task.wiki ? `\n${task.wiki}` : ''}`;
  const sub = document.createElement('div');
  sub.className = 'quest-row-sub';
  sub.textContent = taskSummary(task, mapId, quest.dump.maps, { showKill: quest.ui.showKill });
  const badges = document.createElement('div');
  badges.className = 'quest-row-badges';
  // 本图有没有可画的东西：没有就说清楚位置在别的图（或者公开数据里压根没坐标）
  const loc = taskLocation(task, mapId, { showKill: quest.ui.showKill });
  let locBadge = '';
  if (!loc.zones.length && !loc.spots.length) {
    const names = otherMapsWithLocation(task, mapId, { showKill: quest.ui.showKill })
      .slice(0, 2)
      .map((m) => mapNameOf(m.mapId))
      .join('/');
    locBadge = names
      ? `<span class="qbadge elsewhere" title="这张图上没有该任务的位置，展开可以切过去">${escapeHtml(names)}</span>`
      : '<span class="qbadge nocord" title="公开任务数据里没有这个任务的坐标，只有文字目标">无坐标</span>';
    row.classList.add('no-loc');
  }
  // 「进图要带」的角标：要钥匙 / 要带物品的任务在折叠状态下也能一眼看出来（黄色）
  const bring = questBringList(task, questItemName);
  const bringBadge = bring.empty
    ? ''
    : `<span class="qbadge bring" title="展开看「进图要带」：${escapeHtml([formatBringKeys(bring.keys), bring.items.map((i) => i.name).join('、')].filter(Boolean).join(' · '))}">${bring.keys.length ? '🔑' : '📦'}${bring.keys.length + bring.items.length}</span>`;
  // 谁勾了这个任务：自己勾的给「我」角标，队友勾的按他的颜色给一个名字角标
  const mineChecked = quest.checked.has(task.id);
  const peerOwners = [...questOwnersOf(task.id)].filter(Boolean);
  const ownerBadge = (mineChecked ? '<span class="qbadge mine" title="我自己勾选的">我</span>' : '')
    + peerOwners.map((pid) => {
      const nm = peerNameOf(pid);
      const col = peerColor(pid);
      return `<span class="qbadge peer" style="color:${col};border-color:${col}99" title="${escapeHtml(nm)} 勾选的（展开看详情）">${escapeHtml(peerShortName(nm))}</span>`;
    }).join('');
  badges.innerHTML = `
    ${opts.showTrader ? `<span class="qbadge trader" title="发布这个任务的商人">${escapeHtml((quest.tradersById.get(task.trader) || {}).name || '其他')}</span>` : ''}
    ${task.level > 0 ? `<span class="qbadge lv">Lv${task.level}</span>` : ''}
    ${task.kappa ? '<span class="qbadge kappa">Kappa</span>' : ''}
    ${!QUEST_LINE_DETACHED && questLine.done.has(task.id) ? '<span class="qbadge done" title="任务线里勾了「已完成」；取消上面的「已完成」筛选就看不到这一行">已完成</span>' : ''}
    ${ownerBadge}
    ${bringBadge}
    ${locBadge}`;
  text.append(name, sub, badges);
  // 同一张图多个已勾选任务时，右侧「详情 / 完成」左边显示一条任务颜色。
  const colorStrip = document.createElement('span');
  colorStrip.className = 'quest-row-color';
  colorStrip.setAttribute('aria-hidden', 'true');
  // 右侧「详情」：和地图上点任务点弹出的是**同一张卡**（中文说明 / 攻略 / 截图 / 奖励 / Wiki 链接），
  // 这样不用先在地图上找到这个任务的标记也能看攻略。
  const actions = document.createElement('div');
  actions.className = 'quest-row-actions';
  // 已完成的任务：在「详情」「已完成」两颗按钮**左边**点一个绿色 √（用户 2026-12-09 要求）。
  // 放在按钮左侧的竖排按钮组外面，所以 actions 现在是 [√][按钮列] 两栏。
  const rowDone = !QUEST_LINE_DETACHED && qlIsDone(task.id);
  if (rowDone) {
    const tick = document.createElement('span');
    tick.className = 'quest-row-tick';
    tick.textContent = '✓';
    tick.title = '这个任务已完成';
    tick.setAttribute('aria-label', '已完成');
    actions.appendChild(tick);
  }
  const actionBtns = document.createElement('div');
  actionBtns.className = 'quest-row-action-btns';
  const detailBtn = document.createElement('button');
  detailBtn.type = 'button';
  detailBtn.className = 'quest-detail-btn';
  detailBtn.textContent = '详情';
  detailBtn.title = '打开任务详情：说明 / 攻略 / 截图 / 奖励 / Wiki';
  detailBtn.addEventListener('click', (e) => {
    e.stopPropagation(); // 别顺手把这一行展开/收起
    showQuestCard({ id: task.id, label: task.name }, null);
  });
  actionBtns.appendChild(detailBtn);
  // 「已完成」就放在「详情」正下方（用户指定的位置）：
  // 挂在展开明细底部的话，一行展开后它会掉到整个块的最右下角，找不到；
  // 放这儿则不管展不展开都固定在这一行右上角。
  // 剥离态：这颗「完成」按钮整个不画（它写的就是任务线进度，摘掉任务线就没有意义了）。
  // 注意「已完成」筛选仍然照旧工作 —— done 集合还是从配置里读进来的。
  if (!QUEST_LINE_DETACHED) {
    const doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.className = 'quest-row-done' + (rowDone ? ' on' : '');
    doneBtn.textContent = rowDone ? '已完成' : '完成';
    doneBtn.title = rowDone
      ? '点一下撤销：任务线里这一环取消打勾'
      : '记成已完成：任务线里这一环打勾，任务列表里默认不再显示它';
    doneBtn.addEventListener('click', (e) => {
      e.stopPropagation(); // 别顺手把这一行展开/收起
      const want = !qlIsDone(task.id);
      const at = centerOf(doneBtn); // 必须在重画之前取：qlSetTaskDone 会把这一行整个换掉
      const before = want ? qlMarkPrereqs(task.id) : 0; // 顺序线 + requires 闭包，一起标（数量用来提示）
      // advance：任务行上的「完成」和任务线里的「完成」是同一件事，勾选也得挪到下一环
      if (!qlSetTaskDone(task.id, want, { at, advance: true })) return;
      // 标记完成 = 这一行马上从列表里消失（已完成默认不显示），不提示一句会像"点丢了"
      if (want) {
        flashQuestStat(before
          ? `已标记完成 · 连同前置 ${before} 环一起标了（它们被「隐藏已完成」收起来了，关掉就能看到）`
          : '已标记完成 · 任务列表默认不再显示它（筛选里打开「已完成」能看回来）');
      }
    });
    actionBtns.appendChild(doneBtn);
  }
  actions.appendChild(actionBtns);
  main.append(checkHit, text, colorStrip, actions);
  row.appendChild(main);

  // 展开：目标明细（点任务名展开，勾选框不触发）
  main.addEventListener('click', (e) => {
    // 勾选框外面包了一层 label（放大热区）：点它的任何位置都算"勾选"，不要顺手展开这一行
    if (e.target === box || checkHit.contains(e.target)) return;
    if (quest.expanded.has(task.id)) quest.expanded.delete(task.id);
    else quest.expanded.add(task.id);
    const old = row.querySelector('.quest-detail');
    if (old) old.remove();
    else row.appendChild(questDetail(task, mapId));
  });
  if (quest.expanded.has(task.id)) row.appendChild(questDetail(task, mapId));
  return row;
}

/** 目标明细：类型 + 中文描述 + （有地点时）定位按钮 */
function questDetail(task, mapId) {
  const wrap = document.createElement('div');
  wrap.className = 'quest-detail';
  // 最上面先给「进图要带」：钥匙 / 要带进图放置·使用的物品（黄色高亮，一眼能看到）
  const bring = questBringList(task, questItemName);
  if (!bring.empty) wrap.appendChild(questBringBox(bring));
  // 谁勾选的（自己 + 队友，房间共享了勾选才有队友）——展开就能看到具体是谁
  const owners = questOwnersOf(task.id);
  if (owners.size) {
    const row = document.createElement('div');
    row.className = 'quest-obj quest-owner';
    const tag = document.createElement('span');
    tag.className = 'quest-obj-type';
    tag.textContent = '谁勾选';
    const txt = document.createElement('span');
    txt.className = 'quest-obj-text';
    txt.textContent = questOwnersText(owners);
    row.append(tag, txt);
    wrap.appendChild(row);
  }
  const loc = taskLocation(task, mapId, { showKill: quest.ui.showKill, hiddenObjectives: quest.hiddenObjectives });
  const located = [...loc.zones.map((z) => z), ...loc.spots.map((s) => s)];
  for (const o of task.objectives || []) {
    const line = document.createElement('div');
    line.className = 'quest-obj' + (o.optional ? ' optional' : '');
    // 这个目标在当前地图上有没有点可去（只有"有地点"的目标才给显示/隐藏勾选框，
    // 否则"上交物品/达到等级"这类纯文字目标勾了没反应，反而让人困惑）
    // 同一目标可能有多个可完成地点（油料快车 = 4 辆油罐车）：全收起来，
    // 「定位」默认去第一个，下面的箭头循环切换到其余几个。
    const targets = [...(o.zones || []), ...(o.spots || [])].filter((p) => !mapId || p.map === mapId);
    const target = targets[0] || null;

    // 次要目标显示/隐藏勾选框：勾选 = 在地图上显示（默认），取消 = 不再显示它的地点
    if (target && o.id) {
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.className = 'quest-obj-box';
      box.checked = !quest.hiddenObjectives.has(o.id);
      box.title = '取消勾选后，这个目标的地点不再显示在地图上';
      box.addEventListener('click', (e) => {
        e.stopPropagation(); // 不触发任务行的展开/收起
        if (box.checked) quest.hiddenObjectives.delete(o.id);
        else quest.hiddenObjectives.add(o.id);
        line.classList.toggle('obj-hidden', !box.checked);
        syncQuestLayer();     // 立即重画地图上的任务点
        renderQuestCarry();   // 底栏「本图要带」也要跟着变（否则取消勾选目标后清单还留着它的东西）
        saveQuestCfg();       // 持久化
      });
      line.appendChild(box);
    }

    const tag = document.createElement('span');
    tag.className = 'quest-obj-type';
    tag.textContent = typeLabel(o.type) + (o.count > 1 ? ` ×${o.count}` : '');
    const txt = document.createElement('span');
    txt.className = 'quest-obj-text';
    txt.textContent = o.text || '（无描述）';
    line.append(tag, txt);

    if (target) {
      const go = document.createElement('button');
      go.className = 'quest-obj-go';
      go.textContent = '定位';
      go.title = '把这个地点移到地图中央';
      go.addEventListener('click', (e) => {
        e.stopPropagation();
        focusWorld(target.x, target.z);
      });
      line.appendChild(go);
    }
    if (o.id && quest.hiddenObjectives.has(o.id)) line.classList.add('obj-hidden');
    wrap.appendChild(line);
    // 定位下面一个箭头：同一个次要目标换了地点也能一一定位过去（用户 2026-11-14）。
    // 只在真有多个点时显示，按钮上带「第几个 / 共几个」，点一下换下一个并立刻定位。
    if (targets.length > 1) {
      const alt = document.createElement('div');
      alt.className = 'quest-obj-alt';
      let idx = 0;
      const next = document.createElement('button');
      next.type = 'button';
      next.className = 'quest-obj-next';
      next.textContent = '▶ 1/' + targets.length;
      next.title = '这个目标有多个可完成地点，点一下换下一个';
      next.addEventListener('click', (e) => {
        e.stopPropagation();   // 别触发任务行的展开/收起
        idx = (idx + 1) % targets.length;
        next.textContent = '▶ ' + (idx + 1) + '/' + targets.length;
        focusWorld(targets[idx].x, targets[idx].z);
      });
      alt.appendChild(next);
      wrap.appendChild(alt);
    }
  }
  if (!task.objectives || !task.objectives.length) {
    const none = document.createElement('div');
    none.className = 'quest-obj';
    none.textContent = '（没有目标数据）';
    wrap.appendChild(none);
  }
  if (!located.length) {
    const none = document.createElement('div');
    none.className = 'quest-obj quest-obj-none';
    if (!mapId) {
      none.textContent = '还没有识别到地图，无法定位';
    } else {
      const others = otherMapsWithLocation(task, mapId, { showKill: quest.ui.showKill });
      if (others.length) {
        none.textContent = `这张图（${mapNameOf(mapId)}）没有该任务的位置，可以切到：`;
        for (const m of others.slice(0, 3)) {
          const go = document.createElement('button');
          go.type = 'button';
          go.className = 'quest-obj-go';
          go.textContent = `切到 ${mapNameOf(m.mapId)}（${m.zones + m.spots} 个点）`;
          go.addEventListener('click', (e) => {
            e.stopPropagation();
            api.selectMap({ id: m.mapId });
          });
          none.appendChild(go);
        }
      } else {
        none.textContent = '公开任务数据里没有这个任务的坐标（只有文字目标，例如"上交物品/达到某等级"）';
      }
    }
    wrap.appendChild(none);
  }

  // 左下角「不想做/失败」：看完目标发现不打算做了，就地把它从列表里摘掉，不用再去翻筛选。
  // 点下去会**顺手取消勾选**（地图上不再画它的地点、「本图要带」里也不再算它的钥匙/物品）。
  // 只是那一刻的一次性动作：之后在列表里（筛选「不想做/失败」打开后）照样能再勾回来。
  const acts = document.createElement('div');
  acts.className = 'quest-detail-actions';
  const ignored = questLine.ignored.has(task.id);
  const skipBtn = document.createElement('button');
  skipBtn.type = 'button';
  skipBtn.className = 'quest-ignore-btn' + (ignored ? ' on' : '');
  skipBtn.textContent = ignored ? '已标「不想做/失败」，点一下恢复' : '不想做/失败';
  skipBtn.title = ignored
    ? '恢复：让它回到任务列表（勾选不会自动加回来，需要的话自己再勾一次）'
    : '不想做/失败：取消勾选并把它从任务列表里去掉（筛选里打开「不想做/失败」能看回来，之后还能再勾）';
  skipBtn.addEventListener('click', (e) => {
    e.stopPropagation(); // 别把这一行收起/展开
    const want = !questLine.ignored.has(task.id);
    if (!qlSetTaskIgnored(task.id, want)) return;
    // 标完这一行就从列表里消失了，不提示一句会像"点丢了"
    if (want) flashQuestStat('已标「不想做/失败」 · 已取消勾选，地图上不再画它（筛选里打开「不想做/失败」能看回来）');
  });
  acts.appendChild(skipBtn);
  wrap.appendChild(acts);

  return wrap;
}

/** 状态栏临时说一句话，过几秒自动回到 refreshQuests 写的那句 */
let questStatTimer = null;
function flashQuestStat(text) {
  const el = $('#quest-stat');
  if (!el) return;
  if (!questStatTimer) el.dataset.keep = el.textContent;
  el.textContent = text;
  clearTimeout(questStatTimer);
  questStatTimer = setTimeout(() => {
    questStatTimer = null;
    if (el.dataset.keep != null) {
      el.textContent = el.dataset.keep;
      delete el.dataset.keep;
    }
  }, 2800);
}

/**
 * 「进图要带」块的 HTML（信息卡片用 innerHTML，侧边栏用 DOM 节点，样式是同一套）。
 * 只列真正要带进战局的东西：钥匙（同组是"或"关系）+ 放置/使用类任务物品。
 */
function questBringHtml(bring) {
  if (!bring || bring.empty) return '';
  const rows = [];
  if (bring.keys.length) {
    rows.push(`<div class="qb-row qb-keys"><span class="qb-tag">钥匙</span>${escapeHtml(formatBringKeys(bring.keys))}</div>`);
  }
  if (bring.items.length) {
    // 数量一律写出来（和底栏「本图要带」保持一致）
    const txt = bring.items.map((it) => `${escapeHtml(it.name)} ×${it.count}`).join('、');
    rows.push(`<div class="qb-row qb-items"><span class="qb-tag">物品</span>${txt}</div>`);
  }
  return `<div class="quest-bring"><div class="qb-title">进图要带</div>${rows.join('')}</div>`;
}

/**
 * 「进图要带」黄色高亮块（任务明细最上面那一块）。
 */
function questBringBox(bring) {
  const wrap = document.createElement('div');
  wrap.innerHTML = questBringHtml(bring);
  return wrap.firstElementChild || wrap;
}

/**
 * 任务栏最底端的「本图要带」：把**当前地图上已勾选任务**要带的钥匙 + 物品汇总成一条常驻清单。
 *
 * 与任务明细里的「进图要带」的区别是跨任务合并：
 *  - 同一把钥匙 / 同一个物品只出现一次，数量累加（3 个任务各要 1 个标记器 -> 标记器 ×3）；
 *  - 目标级取消勾选（hiddenObjectives）整条跳过，它的钥匙/物品立刻从清单里消失；
 *  - 任务本身取消勾选同理（mapBringList 只看 checked）。
 * 所以每次 refreshQuests 都要重算——勾选、取消勾选、切图、改筛选都走同一条路。
 */
function renderQuestCarry() {
  const box = $('#quest-carry');
  const body = $('#qcarry-body');
  const count = $('#qcarry-count');
  if (!box || !body || !count) return;

  const mapId = currentMapId();
  const bring = mapId && quest.dump
    ? mapBringList(quest.dump.tasks || [], mapId, {
        checked: quest.checked,
        hiddenObjectives: quest.hiddenObjectives,
        itemName: questItemName,
      })
    : { keys: [], items: [], unknown: 0, empty: true };

  if (bring.empty) {
    // 没勾任务 / 勾的任务都不用带东西 / 还没识别出地图 -> 整条隐藏，别占地方
    box.classList.add('hidden');
    body.innerHTML = '';
    count.textContent = '';
    return;
  }
  box.classList.remove('hidden');

  const frag = document.createDocumentFragment();
  const chipsRow = (label, chips) => {
    const row = document.createElement('div');
    row.className = 'qcarry-row';
    const tag = document.createElement('span');
    tag.className = 'qcarry-label';
    tag.textContent = label;
    const wrap = document.createElement('div');
    wrap.className = 'qcarry-chips';
    for (const c of chips) wrap.appendChild(c);
    row.appendChild(tag);
    row.appendChild(wrap);
    return row;
  };

  if (bring.keys.length) {
    // 同一格里的多个钥匙是"或"关系（这把或那把都能开），保留原来的写法
    const chips = bring.keys.map((k) => {
      const chip = document.createElement('span');
      chip.className = 'qcarry-chip';
      chip.textContent = k.names.join(' 或 ');
      if (k.tasks.length) chip.title = `用于：${k.tasks.join('、')}`;
      return chip;
    });
    frag.appendChild(chipsRow('钥匙', chips));
  }

  if (bring.items.length) {
    const chips = bring.items.map((it) => {
      const chip = document.createElement('span');
      chip.className = 'qcarry-chip';
      chip.appendChild(document.createTextNode(it.name));
      // 数量一律写出来（×1 也写）：用户要的就是"到底带几个"，
      // 只在 >1 时显示会让人以为单个物品没算数量
      const n = document.createElement('b');
      n.textContent = ` ×${it.count}`;
      chip.appendChild(n);
      if (it.alt > 1) {
        // itemIds 有多个 = 任意一种都行，只拿第一个当代表，这里标出还有几种可选
        const alt = document.createElement('span');
        alt.className = 'qcarry-alt';
        alt.textContent = `（${it.alt} 种可选）`;
        chip.appendChild(alt);
      }
      const tip = [];
      if (it.tasks.length) tip.push(`用于：${it.tasks.join('、')}`);
      if (it.alt > 1) tip.push(`${it.alt} 种同类物品任意一种都行`);
      if (tip.length) chip.title = tip.join('\n');
      return chip;
    });
    frag.appendChild(chipsRow('物品', chips));
  }

  if (bring.unknown) {
    // 公开数据里查不到名字的物品（数量少但存在）：说一句，不显示裸 id
    const note = document.createElement('div');
    note.className = 'qcarry-note';
    note.textContent = `另有 ${bring.unknown} 个物品查不到名字，未列出`;
    frag.appendChild(note);
  }

  body.innerHTML = '';
  body.appendChild(frag);
  count.textContent = `钥匙 ${bring.keys.length} · 物品 ${bring.items.length}`;
  applyCarryCollapsed();
}

/** 「本图要带」的收起/展开（状态存 settings.quests.carryOpen，下次打开还是这样） */
function applyCarryCollapsed() {
  const body = $('#qcarry-body');
  const caret = $('#qcarry-caret');
  if (!body) return;
  const collapsed = quest.ui.carryOpen === false;
  body.classList.toggle('hidden', collapsed);
  if (caret) caret.textContent = collapsed ? '▶' : '▼';
}

/** 这个任务被谁勾选了：'' = 我，其余是队友 peerId（合并显示时全都列出来） */
function questOwnersOf(taskId) {
  const owners = new Set();
  if (quest.checked.has(taskId)) owners.add('');
  const peerQuests = (state.room && state.room.quests) || {};
  for (const [pid, ids] of Object.entries(peerQuests)) {
    if (Array.isArray(ids) && ids.includes(taskId)) owners.add(pid);
  }
  return owners;
}

/**
 * 侧边栏里点某个任务（或点地图上的区域点、点任务线里的一环）：展开并滚动到它。
 *
 * opts.fromLine = 从「任务线」窗口跳过来的。这条路要保证**一定看得见**那一行，
 * 因为任务线里的一环往往早就做完了，而「已完成」默认是不进任务栏列表的
 * （见 filterTasks 的"只看"语义），不放开筛选就只是滚到一片空白。
 */
function focusQuest(taskId, opts = {}) {
  if (!taskId || !quest.dump) return;
  const fromLine = Boolean(opts.fromLine);
  const id = String(taskId);
  setQuestPanelOpen(true);
  quest.expanded.add(id);

  // 任务可能被筛选条件挡着，先放开过滤再找
  if (quest.ui.checkedOnly && !quest.checked.has(id)) { quest.ui.checkedOnly = false; $('#qc-checked').classList.remove('active'); }
  if (quest.ui.peerCheckedOnly) { quest.ui.peerCheckedOnly = false; $('#qc-peer').classList.remove('active'); }
  if (quest.ui.trader) { quest.ui.trader = ''; $('#quest-trader').value = ''; }
  if (quest.ui.levelMax) { quest.ui.levelMax = 0; $('#quest-level').value = '0'; }

  // 商人分组折叠着的话，那一行虽然在 DOM 里但 display:none，scrollIntoView 等于没滚
  const task = (quest.dump.tasks || []).find((t) => String(t.id) === id);
  if (task && task.trader) quest.collapsedTraders.delete(task.trader);

  // 「已完成」「不想做/失败」是"只看"语义：定位谁就把列表切到谁所在的那份清单。
  // 必须**双向**同步 —— 之前只在目标是已完成/不想做/失败时打开，定位一个普通任务时不会关掉，
  // 于是列表里只剩已完成的行，要定位的任务根本不在 DOM 里（用户报的"定位不到"）。
  const isDone = questLine.done.has(id);
  const isIgnored = questLine.ignored.has(id);
  if (quest.ui.showDone !== isDone || quest.ui.showIgnored !== isIgnored) {
    quest.ui.showDone = isDone;
    quest.ui.showIgnored = isIgnored;
    $('#qc-done').classList.toggle('active', isDone);
    $('#qc-ignored').classList.toggle('active', isIgnored);
  }

  refreshQuests();
  let row = $(`#quest-list .quest-row[data-task-id="${id}"]`);
  // 还没找到（搜索词 / 本图 / 有地点把它挡在外面）：从任务线跳过来时再放开一轮
  if (!row && fromLine) {
    if (quest.ui.query) { quest.ui.query = ''; $('#quest-q').value = ''; }
    if (quest.ui.mapOnly) { quest.ui.mapOnly = false; $('#qc-map').classList.remove('active'); }
    if (quest.ui.locationOnly) { quest.ui.locationOnly = false; $('#qc-loc').classList.remove('active'); }
    refreshQuests();
    row = $(`#quest-list .quest-row[data-task-id="${id}"]`);
  }
  if (row) {
    row.scrollIntoView({ block: 'center' });
    row.classList.add('hot');
    setTimeout(() => row.classList.remove('hot'), 2200);
  }
}

/**
 * 队友 -> 地图：把房间快照里的成员喂给渲染层，并维护右侧「房间成员」图例。
 * 图例只在"成员集合/是否在本图/他的标注数"变化时重建 —— 位置每秒都在更新，
 * 跟着重建会把用户展开的分组一直打断。
 */
function applyRoomView(roomState) {
  const mapId = (state.detail && state.detail.id) || state.applyState?.mapId || null;
  const peers = roomState && Array.isArray(roomState.peers)
    ? roomState.peers.map((p) => ({ ...p, mapName: mapNameOf((p.pos && p.pos.map) || p.map) }))
    : [];
  const annosByMap = (roomState && roomState.annos) || {};
  const myId = roomState && roomState.self ? roomState.self.id : null;
  const mine = (annosByMap[mapId] || []).filter((a) => a && a.owner !== myId);
  view.setPeers(peers);
  view.setPeerAnnos(mine);
  // 队友的勾选任务变了：任务图层要重算（合并显示 + 图例里的「XX勾选的任务」）
  const quests = (roomState && roomState.quests) || {};
  const qSig = questsFingerprint(quests);
  const questsChanged = qSig !== state.roomQuestsSig;
  if (questsChanged) {
    state.roomQuestsSig = qSig;
    // 队友的勾选变了：地图图层、图例、以及**列表里的「谁勾选」角标和「队友勾选」筛选**都要跟着更新
    if (quest.dump) refreshQuests();
  }
  const sig = peersSignature(peers, mapId, annosByMap);
  if (sig !== state.peersSig || questsChanged) {
    state.peersSig = sig;
    renderLegend();
  }
}

/**
 * 资料库「在地图上查看」：目标点对应的图已经装好了才聚焦。
 * 切图是异步的（applyMainState 里 await loadMapDetail），所以不能收到事件就立刻聚焦。
 */
function applyPendingFocus() {
  if (!pendingFocus) return;
  if (!state.detail || state.detail.id !== pendingFocus.mapId) return;
  const target = pendingFocus;
  if (!Number.isFinite(target.x) || !Number.isFinite(target.z)) { pendingFocus = null; return; }
  // 窗口刚从最小化还原时 #map-root 可能还是 0×0，focusWorld 会算出荒谬的缩放。
  // 这种情况先留着 pendingFocus，下一帧再试。
  const rect = $('#map-root').getBoundingClientRect();
  if (!rect.width || !rect.height) {
    target.tries = (target.tries || 0) + 1;
    if (target.tries <= 12) { requestAnimationFrame(applyPendingFocus); return; }
  }
  pendingFocus = null;
  focusWorld(target.x, target.z);
  // 兜底：万一还有一次 setMap 在聚焦之后才落地（会把视口重置成"整图适配"），
  // 下一帧发现视野偏了就再聚焦一次。跨图跳转以前就是死在这一步。
  requestAnimationFrame(() => {
    if (!state.detail || state.detail.id !== target.mapId) return;
    const proj = makeProjection(state.detail);
    const p = proj.project(target.x, target.z);
    const vp = view.getViewport();
    if (Math.hypot(vp.cx - p.x, vp.cy - p.y) > 1) focusWorld(target.x, target.z);
  });
}

/** 把世界坐标移到地图中央（定位按钮用；顺便关掉"自动居中"，否则下一张截图就把视野抢回去） */
function focusWorld(x, z, spanMeters) {
  if (!state.detail) return;
  const proj = makeProjection(state.detail);
  const p = proj.project(x, z);
  const vp = view.getViewport();
  const rect = $('#map-root').getBoundingClientRect();
  // 目标：约 45m 跨度铺满短边（用投影的像素/米比例算，兼容旋转过的地图）
  // 多个剧情点一次全画出来时传更大的 span，否则几个点全在视野外（用户 2026-11-20）
  const span = Number(spanMeters) > 0 ? Number(spanMeters) : 45;
  const a = proj.project(0, 0);
  const b = proj.project(45, 0);
  const c = proj.project(0, 45);
  const perMeter = Math.max(Math.hypot(b.x - a.x, b.y - a.y), Math.hypot(c.x - a.x, c.y - a.y)) / 45 || 0.2;
  const target = Math.min(rect.width, rect.height) / (span * perMeter);
  const scale = Math.max(vp.scale, Math.min(60, target));
  // rot 一律 0：主地图永久正北，别把上一次（或恢复出来的）旋转角带进新视野
  view.setViewport({ cx: p.x, cy: p.y, scale, rot: 0 });
  view.setViewMode({ follow: false });   // 手动定位到某点后先别跟玩家跑（下次定位会接回来）
}

init().catch((e) => {
  console.error(e);
  // 初始化失败：把"正在加载…"换成真实错误，别让用户对着假进度干等（用户 2026-11-25）
  const bh = document.getElementById('boot-hint');
  if (bh) bh.textContent = '初始化失败：' + ((e && e.message) || e);
  document.querySelector('#empty-hint p').textContent = '初始化失败: ' + e.message;
  $('#empty-hint').classList.add('show');
});

// ── 设置模块折叠（用户 2026-11-14）──────────────────────────────────
// 每个卡片标题点一下就收起内容；状态记在 localStorage，下次打开保持原样。
// key 用 id / data-sec / 标题的第一个文本节点 —— 「房间（联机）」的标题里还挂着
// 会变的「未联机 / 已联机」span，拿整个 textContent 当 key 会让折叠状态随机失效。
function initSettingsCollapse() {
  const KEY = 'tarkov-settings-collapsed';
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch {}
  // .settings-row2 里的卡片（功能开关）也要能折叠 —— 它不在 .settings-grid 下（用户 2026-11-26）
  const cards = document.querySelectorAll('.settings-mode, .settings-grid > .settings-card, .settings-row2 > .settings-card');
  for (const card of cards) {
    const h = card.querySelector('h3');
    if (!h) continue;
    const k = card.id || card.dataset.sec ||
      (h.firstChild && h.firstChild.textContent.trim()) || h.textContent.trim();
    const caret = document.createElement('span');
    caret.className = 'sec-caret';
    h.classList.add('sec-toggle');
    h.appendChild(caret);
    const apply = (on) => {
      card.classList.toggle('collapsed', on);
      caret.textContent = on ? '▶' : '▼';
      saved[k] = on;
    };
    apply(!!saved[k]);
    h.addEventListener('click', () => {
      apply(!card.classList.contains('collapsed'));
      try { localStorage.setItem(KEY, JSON.stringify(saved)); } catch {}
    });
  }
}
initSettingsCollapse();
