import { traderDisplayName, traderOrderIndex, btrTraderId, traderById } from './trader-order.js';

/**
 * 任务侧边栏的纯逻辑：搜索 / 筛选 / 分组（按商人）。
 *
 * 单独放一个模块是为了能直接单测（不碰 DOM），map.js 只负责画。
 * 数据来自 data/quests-dump.json（tools/fetch-quests.js 生成）。
 *
 * 历史：早先商人下面还按前置链深度分「起始 / 前期 / 中期 / 后期 / 终局」五档小节，
 * 用户明确说不需要这种分类（多一层折叠、还老点错），已整体移除。
 * 前置链深度仍然保留在任务行上的「链N」角标里，需要时一眼能看到。
 */

/** 目标类型 -> 中文 */
export const TYPE_LABELS = {
  visit: '到达',
  shoot: '击杀',
  giveItem: '上交物品',
  giveQuestItem: '上交任务物品',
  findItem: '拾取物品',
  findQuestItem: '拾取任务物品',
  plantItem: '放置物品',
  plantQuestItem: '放置任务物品',
  mark: '标记',
  extract: '撤离',
  buildWeapon: '组装武器',
  useItem: '使用物品',
  experience: '经验',
  skill: '技能',
  traderLevel: '商人等级',
  traderStanding: '商人好感',
  taskStatus: '任务状态',
  globalVariable: '全局变量',
  sellItem: '出售物品',
  dialogue: '对话',
};

export function typeLabel(type) {
  return TYPE_LABELS[type] || type || '目标';
}

/** 目标类型 -> 大类（用于筛选；击杀类的区域是刷怪区，默认不画） */
export function typeGroup(type) {
  switch (type) {
    case 'visit':
    case 'mark':
    case 'plantItem':
    case 'plantQuestItem':
    case 'extract':
      return 'place';
    case 'findItem':
    case 'findQuestItem':
    case 'giveItem':
    case 'giveQuestItem':
    case 'useItem':
    case 'sellItem':
      return 'item';
    case 'shoot':
      return 'kill';
    default:
      return 'other';
  }
}

/** 单个目标在当前地图上是否有可画的东西 */
function objectiveHasLocation(o, mapId) {
  const onMap = (m) => !mapId || m === mapId;
  const zones = (o.zones || []).filter((z) => onMap(z.map));
  const spots = (o.spots || []).filter((s) => onMap(s.map));
  return { zones, spots };
}

/**
 * 汇总一个任务在当前地图上的可画内容。
 * 注意：zones/spots 都带 map 字段，一张图可能有多份（ground-zero 的 PVE/PVP 变体等）。
 * opts.hiddenObjectives：被用户"取消勾选"的目标 id 集合（这些目标的地点不画到图上）。
 */
export function taskLocation(task, mapId, opts = {}) {
  const showKill = Boolean(opts.showKill);
  const hidden = opts.hiddenObjectives instanceof Set ? opts.hiddenObjectives : null;
  const zones = [];
  const spots = [];
  const texts = [];
  let totalObjectives = 0;
  for (const o of task.objectives || []) {
    totalObjectives++;
    if (hidden && o && o.id && hidden.has(o.id)) continue; // 被用户隐藏的目标：不画地点
    const group = typeGroup(o.type);
    const hit = objectiveHasLocation(o, mapId);
    if (group === 'kill' && !showKill) {
      // 击杀区默认不画，但目标本身仍要在列表里显示（画不画现在由图例「击杀区」控制）
      continue;
    }
    // 击杀区打上 kill 标记：渲染层据此画成红色，跟普通任务区域的橙色分开
    if (group === 'kill') {
      for (const z of hit.zones) zones.push({ ...z, kill: true });
      for (const s of hit.spots) spots.push({ ...s, kill: true });
    } else {
      zones.push(...hit.zones);
      spots.push(...hit.spots);
    }
    for (const z of hit.zones) texts.push({ type: o.type, text: o.text });
    for (const s of hit.spots) texts.push({ type: o.type, text: o.text });
  }
  return { zones, spots, totalObjectives, locatedTexts: texts };
}

/** 任务是否有"可画的地点"（受 showKill 影响） */
export function taskHasLocation(task, mapId, opts = {}) {
  const loc = taskLocation(task, mapId, opts);
  return loc.zones.length > 0 || loc.spots.length > 0;
}

/**
 * 一个任务在当前地图上的**击杀区**（`shoot` 目标带的地点），不受 showKill 影响。
 *
 * 为什么要单独一个函数（2026-12-09）：击杀区从"地图开关"改成了两件事 ——
 *  - 侧边栏的「击杀区」筛选（只看有击杀区的任务）要能数到它们，哪怕现在没画；
 *  - 图例「任务标记」下新增的「击杀区」项要显示"本图一共几个"，关了也得知道有几个。
 * 所以这里只负责"有 / 有多少"，画不画由调用方决定（`taskLocation` 仍然受 showKill 管）。
 */
export function taskKillZones(task, mapId, opts = {}) {
  const hidden = opts.hiddenObjectives instanceof Set ? opts.hiddenObjectives : null;
  const zones = [];
  const spots = [];
  for (const o of task.objectives || []) {
    if (!o || typeGroup(o.type) !== 'kill') continue;
    if (hidden && o.id && hidden.has(o.id)) continue; // 用户隐藏了这个目标：不画也不数
    const hit = objectiveHasLocation(o, mapId);
    zones.push(...hit.zones);
    spots.push(...hit.spots);
  }
  return { zones, spots };
}

/** 任务有没有击杀区（「击杀区」筛选用） */
export function taskHasKill(task, mapId, opts = {}) {
  const k = taskKillZones(task, mapId, opts);
  return k.zones.length > 0 || k.spots.length > 0;
}

/**
 * 要"带进图"的目标类型：放置类（要塞进某处）、使用类，以及**带物品的标记类**。
 *
 * `mark` 是 2026-11 才需要放进来：新任务「恶意环伺」的两个 mark 目标要拿信号干扰器去
 * 标记信号源，上游把物品挂在 objectives[].items 上，但这里没认这个类型，于是
 * 「本图要带」里什么都没有（用户 2026-11-21 报的）。现存的 73 个 mark 目标里
 * 一个都没带 items，所以加进来不会误伤老数据。
 */
const BRING_TYPES = new Set(['plantItem', 'plantQuestItem', 'useItem', 'mark']);

/**
 * 「进图要带」清单：把任务目标里那些**必须带进战局**的东西挑出来。
 *
 * - 钥匙：目标上的 `requiredKeys`（一个数组 = 一组"任意一把即可"的替代钥匙）
 * - 物品：放置类 / 使用类目标上的 `item` 或 `itemIds`（任务物品），**数量累加**
 *   （4 个"安装第 N 个 WI-FI 摄像头"的目标 = 摄像头 ×4，不能按名字去重压成 1 个）
 * - 文案里隐含的：标记工具 MS2000（`mark` 目标 item 全是 null）、放置类目标提到的摄像头
 *   —— 规则见 `IMPLICIT_*` 的注释，和「本图要带」用的是同一套。
 * 注意 `findItem/findQuestItem` 是"进图去捡"，`giveItem/giveQuestItem` 是在任务界面交，
 * 都不算"要带进去"——所以刻意不列它们（免得清单越看越长、还把玩家误导了）。
 *
 * @param {object} task 任务（data/quests-dump.json 里的一条）
 * @param {(id:string)=>string} [itemName] 物品 id -> 中文名（渲染层传 questItemName）
 * @returns {{keys: string[][], items: Array<{name:string,count:number}>, empty: boolean}}
 */
export function questBringList(task, itemName = (id) => String(id)) {
  const keys = [];
  const itemMap = new Map(); // name -> { name, count }
  const seenKey = new Set();
  const nameOf = (id) => {
    let n;
    try { n = itemName(id); } catch { n = null; }
    const s = n == null || n === '' ? String(id == null ? '' : id) : String(n);
    return s.trim();
  };
  const pushItem = (id, count) => {
    const n = nameOf(id);
    if (!n) return false;
    const cur = itemMap.get(n);
    if (cur) cur.count += count;
    else itemMap.set(n, { name: n, count });
    return true;
  };

  for (const o of task && Array.isArray(task.objectives) ? task.objectives : []) {
    if (!o || typeof o !== 'object') continue;
    for (const grp of o.requiredKeys || []) {
      const names = [];
      for (const id of grp || []) {
        const n = nameOf(id);
        if (!n || seenKey.has(n) || names.includes(n)) continue;
        seenKey.add(n);
        names.push(n);
      }
      if (names.length) keys.push(names);
    }

    const each = Math.max(1, Number(o.count) || 1);
    // 这个目标自己算过哪些物品（结构化数据与文案识别不重复计数）
    const counted = new Set();
    const add = (id, count) => {
      const n = nameOf(id);
      if (!n) return;
      counted.add(n);
      pushItem(id, count);
    };

    if (BRING_TYPES.has(o.type)) {
      if (o.item) add(o.item, each);
      const ids = (o.itemIds || []).filter(Boolean);
      if (ids.length) add(ids[0], Math.max(1, Number(o.itemTotal) || each));
    }

    const text = String(o.text || '');
    const markTool = nameOf(MARK_TOOL_ID);
    if ((MARK_TOOL_RE.test(text) || (o.type === 'mark' && /标记/.test(text))) && !counted.has(markTool)) {
      add(MARK_TOOL_ID, each);
    }
    const camera = nameOf(CAMERA_ID);
    const noCargo = !o.item && !(o.itemIds || []).length;
    if (noCargo && CAMERA_RE.test(text) && !/热成像/.test(text) && !counted.has(camera)) {
      add(CAMERA_ID, each);
    }
  }
  return { keys, items: [...itemMap.values()], empty: keys.length === 0 && itemMap.size === 0 };
}

/** 钥匙组 -> 一行文字：组内"或"（替代钥匙），组间"、" */
export function formatBringKeys(keys) {
  return (Array.isArray(keys) ? keys : [])
    .map((g) => (Array.isArray(g) ? g.join(' 或 ') : String(g)))
    .filter(Boolean)
    .join('、');
}

/** 文案里"顺带提到"的携带物：数据里既没有 item 也没有 itemIds，只能从文字认。
 *
 *  两条不同的规则，别合并：
 *  - **MS2000 指示器是工具**，不是货物。所以只要文案提到就要带，除非这个目标的结构化
 *    物品里已经把它算进去了（"将MS200指示器放在医疗物资箱上" 那种 itemIds 就是它）。
 *    覆盖三种写法：73 条 `mark` 目标（item 全是 null）、"使用 MS2000 标记器标记 BTR 备用路轮"
 *    （plantItem，货物是路轮）、"将一个 MS2000 标记器带入战局"（findItem 次要目标，连地图都没有）。
 *  - **WIFI 摄像头是货物**，只有"这个目标没有别的结构化物品"时才按文案补。否则
 *    "在森林 Prapor 安放 WI-FI 摄像头的地点藏匿金公鸡雕像" 会被误判成要带摄像头（实际带雕像）。
 *    热成像摄像头是枪口配件，不算。
 */
const MARK_TOOL_ID = '5991b51486f77447b112d44f';
const CAMERA_ID = '5b4391a586f7745321235ab2';
const MARK_TOOL_RE = /MS2000|MS200|指示器|标记器/;
const CAMERA_RE = /摄像头/;
/** "带入战局"这种目标没有地图归属（maps 为空），但它确实是"进图要带" —— 归到任务所在图 */
const CARRY_TEXT_RE = /带入战局|带进战局|携带|随身/;

/**
 * 「本图要带」：把**当前地图上、已勾选任务**里要带进战局的东西汇总成一张清单。
 *
 * 和 `questBringList`（单个任务的明细）的区别：
 *  - 这里跨任务合并：同一把钥匙 / 同一个物品只出现一次，数量累加；
 *  - 按目标过滤：目标没落在本图上的不算（上交类目标本来就没有地图归属，天然被排掉）；
 *  - **尊重目标级取消勾选**：`hiddenObjectives` 里的目标整条跳过，它的钥匙/物品跟着消失
 *    （用户要求：取消勾选"需要物品的目标或次要目标"，清单要同步去掉）。
 *  - 数量按**每个目标**累加：4 个"安装第 N 个 WI-FI 摄像头"的目标 = 摄像头 ×4；
 *    一个目标文案里提到 MS2000 = 指示器 ×1。
 *
 * @param {object[]} tasks data/quests-dump.json 的 tasks
 * @param {string} mapId 当前地图 id
 * @param {{checked?:Set<string>, hiddenObjectives?:Set<string>, itemName?:(id:string)=>string}} [opts]
 * @returns {{keys: Array<{names:string[], tasks:string[]}>, items: Array<{name:string, count:number, alt:number, tasks:string[]}>, unknown:number, empty:boolean}}
 */
export function mapBringList(tasks, mapId, opts = {}) {
  const checked = opts.checked instanceof Set ? opts.checked : null;
  const hidden = opts.hiddenObjectives instanceof Set ? opts.hiddenObjectives : null;
  const itemName = typeof opts.itemName === 'function' ? opts.itemName : () => null;
  const keyMap = new Map();
  const itemMap = new Map();
  let unknown = 0;

  const nameOf = (id) => {
    try {
      const n = itemName(id);
      return n == null || n === '' ? null : String(n).trim();
    } catch {
      return null;
    }
  };
  const onMap = (o) =>
    (o.maps || []).includes(mapId) ||
    [...(o.zones || []), ...(o.spots || [])].some((z) => z && z.map === mapId);

  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (!task || typeof task !== 'object') continue;
    if (checked && !checked.has(task.id)) continue; // 没勾的任务不算
    const taskOnMap = (task.maps || []).includes(mapId);
    // 这个任务已经算过哪些物品（"带入战局"类目标只在没算过时补一次，
    // 否则"将一个 MS2000 标记器带入战局"和"使用 MS2000 标记区域"会被加成 2 个）
    const taskIds = new Set();

    /** 一个目标能带出什么。onlyBring=true 时只认"带入战局"类目标且不重复计数。 */
    const handle = (o, onlyBring) => {
      if (hidden && o.id && hidden.has(o.id)) return; // 目标被单独取消勾选

      const text = String(o.text || '');
      const hasMapInfo = (o.maps || []).length
        || (o.zones || []).length || (o.spots || []).length;
      const bringOnly = !hasMapInfo && CARRY_TEXT_RE.test(text);
      if (onlyBring !== bringOnly) return;
      // 没有地图归属的"带入战局"类目标（findItem 次要目标）归到任务所在图，
      // 否则"将一个 MS2000 标记器带入战局"永远不会出现在任何一张图的清单里
      const applies = hasMapInfo ? onMap(o) : (taskOnMap && bringOnly);
      if (!applies) return;

      for (const grp of o.requiredKeys || []) {
        const ids = (grp || []).filter(Boolean);
        if (!ids.length) continue;
        const names = ids.map(nameOf).filter(Boolean);
        if (!names.length) { unknown++; continue; }
        const sig = [...ids].sort().join('|');
        if (!keyMap.has(sig)) keyMap.set(sig, { names, tasks: [] });
        const e = keyMap.get(sig);
        if (task.name && !e.tasks.includes(task.name)) e.tasks.push(task.name);
      }

      // 这个目标已经算过哪些物品 id（结构化数据与文案识别不重复计数）
      const counted = new Set();
      const addItem = (id, count, alt) => {
        const n = nameOf(id);
        if (!n) { unknown++; return; }
        counted.add(id);
        taskIds.add(id);
        const k = `${n}|${alt || 0}`;
        const cur = itemMap.get(k);
        if (cur) {
          cur.count += count;
          if (task.name && !cur.tasks.includes(task.name)) cur.tasks.push(task.name);
        } else {
          itemMap.set(k, { name: n, count, alt: alt || 0, tasks: task.name ? [task.name] : [] });
        }
      };

      if (BRING_TYPES.has(o.type)) {
        if (o.item) addItem(o.item, Math.max(1, Number(o.count) || 1), 0);
        const ids = (o.itemIds || []).filter(Boolean);
        if (ids.length) {
          // itemIds 多于一个 = "任意一种都行"（8 种 7.62 弹药包之类），
          // 只拿第一个当代表，另记 alt 表示还有几种可选
          const cnt = Math.max(1, Number(o.itemTotal) || Number(o.count) || ids.length);
          addItem(ids[0], cnt, ids.length > 1 ? ids.length : 0);
        }
      }

      // 文案里隐含的携带物（每个目标各算一次，数量取目标的 count）
      const each = Math.max(1, Number(o.count) || 1);
      const mentionsMarkTool = MARK_TOOL_RE.test(text) || (o.type === 'mark' && /标记/.test(text));
      if (mentionsMarkTool && !counted.has(MARK_TOOL_ID)) {
        // "带入战局"类目标只是提醒你要带，不能和真正消耗它的目标叠加
        if (!bringOnly || !taskIds.has(MARK_TOOL_ID)) addItem(MARK_TOOL_ID, each, 0);
      }
      const noCargo = !o.item && !(o.itemIds || []).length;
      if (noCargo && CAMERA_RE.test(text) && !/热成像/.test(text) && !counted.has(CAMERA_ID)) {
        if (!bringOnly || !taskIds.has(CAMERA_ID)) addItem(CAMERA_ID, each, 0);
      }
    };

    const objectives = (task.objectives || []).filter((o) => o && typeof o === 'object');
    // 两遍：先算真正要用的（会消耗的），再算"带入战局"的提醒（不叠加）
    for (const o of objectives) handle(o, false);
    for (const o of objectives) handle(o, true);
  }

  const keys = [...keyMap.values()].sort((a, b) => a.names[0].localeCompare(b.names[0], 'zh'));
  const items = [...itemMap.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'));
  return { keys, items, unknown, empty: keys.length === 0 && items.length === 0 };
}

/**
 * 房间快照里"队友勾选的任务"的指纹（顺序无关的哈希和）：内容没变就不要重算任务图层/重建图例。
 * 每次状态推送都会带一份 room.quests（跨进程传输后对象引用会变，不能按引用比），
 * 而人加入/离开会让对象键的顺序也变，所以**人顺序与 id 顺序都必须无关**。
 * @param {object} quests {peerId: [taskId]}
 */
export function questsFingerprint(quests) {
  const hash = (s) => {
    let h = 2166136261;
    const str = String(s);
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  };
  const src = quests && typeof quests === 'object' ? quests : {};
  let acc = 0;   // 加法可交换 -> 与遍历顺序无关
  let n = 0;
  for (const [pid, ids] of Object.entries(src)) {
    if (!Array.isArray(ids) || !ids.length) continue;
    n += 1;
    for (const id of ids) acc = (acc + hash(`${pid}\u0000${id}`)) >>> 0;
  }
  return `${n}:${acc.toString(16)}`;
}

/**
 * 任务在**每张图**上各有多少可画的东西（与当前地图无关）。
 * 用来回答"我勾了这个任务，为什么地图上什么都没有"——因为它的位置在别的图。
 * 击杀类目标按 showKill 决定是否计入（和地图上画的一致）。
 * @returns {Array<{mapId:string, zones:number, spots:number}>} 点多的图在前
 */
export function locationsByMap(task, opts = {}) {
  const showKill = Boolean(opts.showKill);
  const byMap = new Map();
  const bump = (mapId, kind) => {
    if (!mapId) return;
    if (!byMap.has(mapId)) byMap.set(mapId, { mapId, zones: 0, spots: 0 });
    byMap.get(mapId)[kind] += 1;
  };
  for (const o of task.objectives || []) {
    if (typeGroup(o.type) === 'kill' && !showKill) continue;
    for (const z of o.zones || []) bump(z.map, 'zones');
    for (const s of o.spots || []) bump(s.map, 'spots');
  }
  return [...byMap.values()].sort((a, b) => b.zones + b.spots - (a.zones + a.spots) || String(a.mapId).localeCompare(String(b.mapId)));
}

/** 除当前地图外，任务还有哪些图有可画的地点（用于"位置在别的图 · 切过去"提示） */
export function otherMapsWithLocation(task, mapId, opts = {}) {
  return locationsByMap(task, opts).filter((m) => m.mapId !== mapId);
}

/**
 * 每张地图上有几个"我勾选的任务"（顶部地图下拉里显示在地图名后面）。
 * 口径和地图上真正画出来的标记一致：同一个任务在某张图上有多个区域也只算 1 个。
 * @param {Array} tasks quests-dump 的 tasks
 * @param {Iterable<string>} checkedIds 已勾选的任务 id
 * @returns {Map<string, number>} mapId -> 数量（没有任务的图不出现）
 */
export function checkedCountByMap(tasks, checkedIds, opts = {}) {
  const counts = new Map();
  const ids = checkedIds instanceof Set ? checkedIds : new Set(checkedIds || []);
  if (!ids.size) return counts;
  const byId = new Map();
  for (const t of tasks || []) if (t && t.id) byId.set(t.id, t);
  for (const id of ids) {
    const t = byId.get(id);
    if (!t) continue;
    const seen = new Set();
    for (const loc of locationsByMap(t, opts)) {
      if (!loc || !loc.mapId || seen.has(loc.mapId)) continue;
      seen.add(loc.mapId);
      counts.set(loc.mapId, (counts.get(loc.mapId) || 0) + 1);
    }
  }
  return counts;
}

function norm(s) {
  return String(s == null ? '' : s).toLowerCase();
}

/** 搜索匹配：名称 / 目标文字 / 商人 / id，空格分词，全部命中才算 */
export function matchesQuery(task, query, trader) {
  const q = norm(query).trim();
  if (!q) return true;
  const hay = [task.name, task.id];
  if (trader) hay.push(trader.name, trader.nickname, trader.slug);
  for (const o of task.objectives || []) hay.push(o.text, typeLabel(o.type));
  const text = norm(hay.join('\n'));
  return q.split(/\s+/).every((tok) => text.includes(tok));
}

/**
 * 队友勾选任务的索引（房间共享的那份 {peerId: [taskId]}）。
 * - `ids`：有人勾了的任务 id 集合（筛选「队友勾的」用）
 * - `byTask`：taskId -> [peerId, ...]（列表角标、展开明细里"具体谁勾的"用）
 * - `byPeer`：peerId -> Set(taskId)（图例/统计用）
 * @param {object} quests 房间快照里的 room.quests
 */
export function peerQuestIndex(quests) {
  const ids = new Set();
  const byTask = new Map();
  const byPeer = new Map();
  const src = quests && typeof quests === 'object' ? quests : {};
  for (const [pid, list] of Object.entries(src)) {
    if (!pid || !Array.isArray(list) || !list.length) continue;
    const set = new Set();
    for (const id of list) {
      const t = String(id == null ? '' : id);
      if (!t) continue;
      ids.add(t);
      set.add(t);
      if (!byTask.has(t)) byTask.set(t, []);
      if (!byTask.get(t).includes(pid)) byTask.get(t).push(pid);
    }
    if (set.size) byPeer.set(pid, set);
  }
  return { ids, byTask, byPeer };
}

/**
 * 过滤任务。
 * opts: { query, traderId, mapId, mapOnly, locationOnly, checkedOnly, checked,
 *         peerCheckedOnly, peerChecked, killOnly, showKill, levelMax, doneIds, showDone,
 *         ignoredIds, showIgnored }
 * 两个"勾选"筛选是**与**关系：只开「已勾选」= 只看我勾的，只开「队友勾选」= 只看队友勾的，
 * 两个都开 = 只看我和队友**都**勾了的（想找"一起做"的任务时用）。
 *
 * 「击杀区」（2026-12-09 起是筛选，不再是"画不画"的开关）：只保留**有击杀区**的任务。
 * 它和「有地点」是两个独立条件：`shoot` 目标默认不算"有地点"（见 taskLocation 的 showKill），
 * 所以"只看击杀区任务"要靠这个开关，不能靠打开 showKill。
 *
 * 「已完成」「不想做/失败」是**状态筛选**，语义是"只看"而不是"追加显示"：
 *  - 两个都不开（默认）：两类都从列表里隐掉，只看还在做的任务；
 *  - 只开「已完成」：列表里**只剩**已完成的任务（别的任务全不出现）；
 *  - 只开「不想做/失败」：列表里**只剩**不想做/失败的任务（这是撤销放弃的入口）；
 *  - 两个都开：两类都出现，其余照旧隐掉。
 * 早先是"打开 = 把它们混进正常列表里"（并集），用户明确说不对：点「已完成」
 * 应该就是一份"我做完的清单"，而不是原列表 + 一堆已完成。
 */
export function filterTasks(tasks, tradersById, opts = {}) {
  const { query = '', traderId = '', mapId = null, mapOnly = true, locationOnly = true, checkedOnly = false, checked = null, peerCheckedOnly = false, peerChecked = null, killOnly = false, showKill = false, levelMax = 0, doneIds = null, showDone = false, ignoredIds = null, showIgnored = false } = opts;
  // 状态筛选（2026-12-09 用户改口）：勾「已完成」= 把它们也放出来、并置顶显示，
  // 不再"只看已完成"；平时（没勾）仍然隐掉。「不想做/失败」保持"只看那份清单"。
  const out = [];
  for (const task of tasks) {
    if (traderId && task.trader !== traderId) continue;
    if (levelMax && (task.level || 0) > levelMax) continue;
    const isDone = Boolean(doneIds && doneIds.has(task.id));
    const isIgnored = Boolean(ignoredIds && ignoredIds.has(task.id));
    if (showIgnored) {
      if (!isIgnored) continue;           // 只看「不想做/失败」
    } else if (isIgnored) {
      continue;                           // 没开就隐掉（那是撤销的地方）
    }
    if (isDone && !showDone) continue;    // 平时藏起来；勾了才显示（下面再置顶）
    if (checkedOnly && !(checked && checked.has(task.id))) continue;
    if (peerCheckedOnly && !(peerChecked && peerChecked.has(task.id))) continue;
    if (mapOnly && mapId && !(task.maps || []).includes(mapId)) continue;
    if (killOnly && !taskHasKill(task, mapOnly ? mapId : null)) continue;
    const trader = tradersById.get(task.trader);
    if (!matchesQuery(task, query, trader)) continue;
    // 只看击杀区时把击杀区算进"有地点"：否则关了「图例 > 击杀区」就筛不出只剩击杀区的任务（筛选≠画不画）
    if (locationOnly && !taskHasLocation(task, mapOnly ? mapId : null, { showKill: showKill || killOnly })) continue;
    out.push(task);
  }
  // 用户 2026-11-15："任务栏里面的不想做/失败，放进去的任务应该由添加到不想做/失败的时间排序"。
  // `ignoredIds` 是 Set —— **Set 保留插入顺序**，而持久化也是按这个顺序写数组的
  // （loadProgressByMode 再转回 Set），所以它天然就是"添加时间序"，重启后也不会乱。
  // 只在"只看不想做/失败"时排：和「已完成」同时开时混在一起排没有意义。
  if (showIgnored && !showDone && ignoredIds && ignoredIds.size) {
    const order = new Map();
    let at = 0;
    for (const id of ignoredIds) order.set(String(id), at++);
    out.sort((a, b) => (order.get(String(a.id)) ?? 1e9) - (order.get(String(b.id)) ?? 1e9));
  }
  // 勾了「已完成」：已完成的任务置顶（用户 2026-12-09："平时不显示，勾上之后置顶显示"）。
  // 平铺模式靠这里；按商人分组时 refreshQuests 会把它们拎成一个「已完成」分组排在最前面。
  if (showDone && doneIds && doneIds.size) {
    const done = [];
    const rest = [];
    for (const t of out) (doneIds.has(t.id) ? done : rest).push(t);
    out.length = 0;
    out.push(...done, ...rest);
  }
  return out;
}

/**
 * 分组：商人 -> 阶段 -> 任务
 * 返回 [{ trader, count, stages: [{ order, label, tasks }] }]，只含非空分组。
 */
/**
 * 按商人分组（每个商人一组，组内任务平铺）。
 * 组内排序：等级从小到大，同等级按名字（中文排序）。
 * 不再按 stage 分「起始/中期」小节 —— 那是用户明确要求去掉的一层分类。
 */
export function groupTasks(tasks, tradersById) {
  const btrId = btrTraderId(tradersById);
  const byTrader = new Map();
  for (const t of tasks) {
    // 上游没给商人的任务归到 BTR（用户 2026-11-15："其他"分组里的任务实际都是 BTR 的）
    const known = traderById(tradersById, t.trader);
    const tid = known ? t.trader : (btrId || '__none__');
    if (!byTrader.has(tid)) byTrader.set(tid, []);
    byTrader.get(tid).push(t);
  }
  const groups = [];
  for (const [tid, list] of byTrader) {
    const raw = traderById(tradersById, tid);
    const trader = raw
      ? { ...raw, name: traderDisplayName(raw) }   // fence → 黑商
      : { id: tid, name: '其他', nickname: '', slug: '' };
    list.sort((a, b) => (a.level || 0) - (b.level || 0) || String(a.name).localeCompare(String(b.name), 'zh'));
    groups.push({ trader, count: list.length, tasks: list });
  }
  // 用户定稿的商人顺序（俄商→医生→黑商→…），同序再按名字兜底
  groups.sort((a, b) => traderOrderIndex(a.trader) - traderOrderIndex(b.trader)
    || String(a.trader.name).localeCompare(String(b.trader.name), 'zh'));
  return groups;
}

/** 一行任务的摘要信息（副标题用） */
export function taskSummary(task, mapId, mapsIndex = null, opts = {}) {
  const loc = taskLocation(task, mapId, opts);
  const parts = [];
  if (loc.zones.length) parts.push(`${loc.zones.length} 个地点`);
  if (loc.spots.length) parts.push(`${loc.spots.length} 个刷新点`);
  if (!loc.zones.length && !loc.spots.length) parts.push(`${loc.totalObjectives} 个目标（无地点）`);
  if (mapsIndex && mapId && task.maps) {
    const names = task.maps.map((m) => (mapsIndex[m] && mapsIndex[m].name) || null).filter(Boolean);
    if (names.length) parts.push(names.slice(0, 3).join('/') + (names.length > 3 ? '…' : ''));
  }
  return parts.join(' · ');
}
