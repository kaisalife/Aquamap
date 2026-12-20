'use strict';

/**
 * 地图视图引擎（主窗口与小地图共用）
 * - SVG 底图（按 data-layer 切换楼层，复刻原站 Vme 逻辑）
 * - 标记层（撤离点/转移点/boss/刷新点/钥匙锁/开关/危险/物资/固定武器/标签）
 * - 玩家标记 + 朝向扇形 + 轨迹
 * - 平移/缩放/跟随玩家/固定地图方向（可选随朝向旋转）
 * - 房间成员（v2.0）：队友的位置/朝向/轨迹 + 他们画的标注
 * 纯渲染层，无 NodeAPI（通过 preload 暴露的 window.api 通信）
 */
import { peerColor, peerInitial, peerLabel, relTime, staleLevel, peerLegendLabel } from './room.js';
import { floorLabelAtPoint, floorAtPoint, floorNoOf } from './floor-names.js';
import { mergeExtractFactions, isCoopExtract } from './extract-merge.js';
import { switchTargetOf } from './extract-switch-links.js';
import { trustLockKey } from './lock-key.js';
import { zoneLabel } from './zone-names.js';

export const MARKER_COLORS = {
  extract: '#4ade80',
  transit: '#38bdf8',
  boss: '#f87171',
  // BOSS 刷新范围：淡灰填充 + 虚线描边（用户 2026-12-08）。
  // 刻意用中性灰而不是 Boss 的红色 —— 范围是"大概这一片"，跟具体 Boss 的红点抢眼没好处。
  bossArea: '#9ca3af',
  spawn: '#a78bfa', spawn_pmc: '#a78bfa', spawn_scav: '#c084fc', spawn_all: '#818cf8',
  lock: '#fbbf24',
  switch: '#fb923c',
  hazard: '#f472b6',
  weapon: '#94a3b8',
  loose: '#facc15',
  // 老的 loose:high 保留颜色映射只为让老配置里的开关还能认（分组本身已合并进 loose）
  'loose:high': '#fde047',
  label: 'rgba(255,255,255,0.75)',
};

/**
 * 玩家箭头相对原始尺寸的倍率。
 * 1.5 = 放大到 1.5 倍（原尺寸在缩放后的地图上偏小、不好找自己）。
 * 主地图与小地图共用同一个倍率，改这一处即可。
 */
export const RIGHT_HOLD_MS = 500;
/** 连续标点：玩家走到离某个点这么近（世界坐标，米）就自动把它撤掉 */
export const RIGHT_PIN_CLEAR_RADIUS = 10;
/** 防止按住右键不放/脚本刷出无限多个点 */
export const RIGHT_PIN_MAX = 200;
export const PLAYER_ARROW_SCALE = 1.5;

/** 右键路径的指纹：主窗口/雷达/主进程用它判断"点集有没有变" */
export function rightPinSignature(pin) {
  if (!pin) return '';
  const path = Array.isArray(pin.path) ? pin.path : [pin];
  return path
    .filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.z))
    .map((p) => `${p.x}|${p.z}`)
    .join(';');
}

/**
 * 首次进入某张地图时的默认缩放 = 整图适配 × 这个倍率。
 * 2 = 视野里只装下地图的一半（用户要求「默认缩放为地图的一半大小」）。
 * 原来是 1（整图铺满），工厂这种小图适配出来太小，标记挤成一团。
 * 只影响"第一次来这张图"；之后按 map-scale-store 记住的倍率走。
 */
export const DEFAULT_ZOOM_FACTOR = 2;

/**
 * 不做楼层淡出/隐藏的分组：只剩转移点（transit）和 BTR 站点（btrStop）。
 *
 * 撤离点为什么不再整类豁免（2026-12-09 用户：「换到比一层高的地方之后，
 * 一层/地下的撤离点也要变淡」）：它们的单点 y 确实不可靠 —— 工厂「3号门」
 * position.y=3.17 正落进 2nd Floor [3,6]、海岸线「攀岩者之路」y=-1 被 2nd Floor
 * [-1,2] 吞掉 —— 但**整块撤离区**的上下沿（top/bottom）是可靠的：海关老加油站
 * 从地下 -4.04 一直到地面 0.77，站在二层当然该淡。所以改成"用区间判层、站一层不判"，
 * 见 isExtractGroup / extractVerticalSpan / #markerOffFloor，#picks 里调用。
 *
 * 转移点和 BTR 站点仍然豁免：它们贴地、没有高度信息，判了只会把地面上的点吞进地下层。
 *
 * **Boss 不在豁免里**（用户 2026-11-21：「boss 生成位置也要跟着楼层走，
 * 如果不在同一楼层要虚化」）：Boss 刷新点的 y 来自刷新区那批点的均值，比撤离点可靠得多，
 * 楼上楼下的 Boss 本来就该分层显示 —— 在储备站看地下层时，顶层那个 Boss 不该跟脚边的一样实。
 *
 * **Boss 面状刷新范围同理**（用户 2026-12-08：「当层数一致的时候，描边变得不透明」）：
 * 不在当前层就把填充和描边一起压暗，同层才是实线实色。面的高度用同一只 BOSS
 * 出生点的 y 均值顶（eftarkov 的 area 只给 x/z），见 resolveBossSpawns。
 */
export const FLOOR_ALWAYS_GROUPS = new Set(['transit', 'btrStop']);

/** 撤离点分组（extract_pmc / extract_scav / extract_shared / extract_transit）。 */
export function isExtractGroup(group) {
  return typeof group === 'string' && group.startsWith('extract_');
}

/**
 * 「不在任何已知楼层里」的伪楼层名：撤离区整块落在所有层高区间之外时才出现。
 * 上层视角下这类撤离点直接隐藏更干净（淡显也会在屏幕上留个影子，提示"这层有门"）。
 */
export const EXTRACT_OFF_FLOOR = '__off-floor__';

/**
 * 撤离区整块的 [bottom, top]。
 * 优先用上游给的两个沿：真实数据里一块撤离区可能跨好几米（海关老加油站 -4.04～0.77），
 * 单点 y 落在哪层完全看运气。老数据没有两个沿就退回 position.y ± 0.5；
 * 什么都没有返回 null —— 调用方按"判不了"处理，不做淡出。
 */
export function extractVerticalSpan(m) {
  if (!m) return null;
  const top = Number(m.top);
  const bottom = Number(m.bottom);
  if (Number.isFinite(top) && Number.isFinite(bottom)) {
    return [Math.min(top, bottom), Math.max(top, bottom)];
  }
  const y = Number(m.y);
  if (!Number.isFinite(y)) return null;
  return [y - 0.5, y + 0.5];
}

/** 图例分组定义（含动态物资组 loot:<name>） */
export const MARKER_GROUPS = {
  // 撤离点只有三类（用户 2026-12-10 定稿：「不要『共用撤离点』，只分 scav pmc 合作」）：
  // 上游 faction 只有 pmc / scav / shared，而 shared 里**混了两种完全不同的东西** ——
  //   ① 双方**各自**都能走（All，29 条）→ 不单独成行：一条标记挂 **PMC 组**，
  //                                      同时归 Scav 组管（alsoGroup，任一行开着就画），
  //                                      两个图例行的计数都 +1
  //                                      主组 2026-12-10 下午从 Scav 改成 PMC —— 用户：
  //                                      「点开 pmc，scav 的也打开了，而且不算 pmc 的」
  //                                      （储备站装甲列车就是这类门，PMC 行必须有它）
  //   ② **必须一起**走（co-op，8 条）    → extract_shared「合作撤离点」
  // 用户原话：「双方都能走不是合作！是必须一起走才叫合作」。
  // 原来 ① 也显示成「合作」，于是 Scav 玩家找自己能单独走的门时，19 条全藏在"要两个人"
  // 的标签下面，表现就是「中心区 / 立交桥没有 Scav 撤离点吗？」。判定见 isCoopExtract()。
  extract_scav: { label: 'Scav 撤离点', color: '#f59e0b' },
  extract_pmc: { label: 'PMC 撤离点', color: '#4ade80' },
  extract_shared: { label: '合作撤离点', color: '#2dd4bf' },
  transit: { label: '转移点', color: '#38bdf8' },
  boss: { label: 'Boss刷新', color: '#f87171' },
  // BOSS 的**面状刷新范围**（用户 2026-12-08：「范围是个面状，做成淡灰色填充、虚线描边的面状就好」）。
  // 数据来自 eftarkov 的 area 标记，见 tools/fetch-boss-areas.js。
  bossArea: { label: 'Boss 刷新范围', color: '#9ca3af' },
  // 出生点拆成三类（用户 2026-11-30：「把 pmc 出生的与 scav 分开」）：
  // 上游 sides 只有 pmc(527) / scav(1850) / all(755) / none(2) 四种，all 是"玩家和 bot 都行"。
  spawn_pmc: { label: 'PMC 出生点', color: '#a78bfa' },
  spawn_scav: { label: 'Scav 出生点', color: '#c084fc' },
  spawn_all: { label: '共用出生点', color: '#818cf8' },
  spawn: { label: '出生点', color: '#a78bfa' },   // 拆分前的旧键：只为老配置的开关迁移留着
  lock: { label: '钥匙锁', color: '#fbbf24' },
  // 玩偶刷新点（2026-12-10 改）：不再单独一个图例大类，压成「物资」里的一行（id=doll）。
  // 数据源换成 eftarkov 实标点，站点明确所有点刷的都是同一批玩偶 —— 按娃娃种类拆行没意义。
  doll: { label: '玩偶刷新点', color: '#f0abfc' },
  switch: { label: '开关', color: '#fb923c' },
  'manual:key': { label: '轮机舱钥匙卡', color: '#f0abfc' },
  // 钥匙「100% 刷新点」（用户 2026-12-09）：eftarkov 地图页「钥匙刷新点」分类下的点位。
  // 图例挂在「钥匙锁 · 开关」大类里，单独一行（key 固定为 keyspawn，不按钥匙再拆行 ——
  // 一把钥匙通常只有 1~3 个点，逐把拆会把图例撑成几十行）。
  keyspawn: { label: '钥匙刷新点', color: '#f59e0b' },
  hazard: { label: '危险', color: '#f472b6' },
  sniperScav: { label: '狙击手 Scav 刷新点', color: '#fb7185' },
  weapon: { label: '固定武器', color: '#94a3b8' },
  loose: { label: '散落物资', color: '#facc15' },
  btrStop: { label: 'BTR站点', color: '#60a5fa' },
  label: { label: '地名', color: 'rgba(255,255,255,0.75)' },
  // 室内地名：立交桥商场里的店名（IDEA / Goshan / OLI …）、工厂·实验室楼上的办公室/红卡。
  // 与户外地名分成两个组，才能"只关店名、留下车库·发电站"。判据见 isUpperLabel()。
  labelUpper: { label: '室内地名', color: 'rgba(255,255,255,0.75)' },
};

const MARKER_LABELS = {
  extracts: '撤离点', transits: '转移点', bosses: 'Boss',
  spawns: '刷新点', locks: '钥匙锁', switches: '开关',
  hazards: '危险', loot: '物资', weapons: '固定武器', labels: '地名',
};

/**
 * Boss 标记的分组键：**一个 BOSS 一个分组**（用户 2026-11-21：
 * 「把每个 BOSS 单独做成图例，邪教徒、游荡者什么的都分开」）。
 *
 * 以前所有 Boss 共用 `'boss'` 一个分组，图例里只有一行「Boss刷新」，
 * 想只看 Sanitar 就没办法。现在分组键是 `boss:<normalizedName>`，
 * 图例一行一个、各自有开关；文字开关（图例组头的 Aa）仍按大类 `g-threat` 一起管。
 *
 * 拿不到名字时退回老的 `'boss'`，保证不会出现「没有分组的标记」。
 */
export function bossGroupKey(normalizedName, fallbackName) {
  const raw = String(normalizedName || fallbackName || '').trim().toLowerCase();
  const k = raw.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return k ? `boss:${k}` : 'boss';
}

/** 是不是 Boss 分组（含老的 `'boss'`） */
export function isBossGroup(key) {
  const k = String(key == null ? '' : key);
  return k === 'boss' || k.startsWith('boss:');
}

/**
 * BOSS 面状刷新范围的分组键：**一个 BOSS 一行图例**（用户 2026-12-08：
 * 「按不同 boss 做图例项」）。这样能单独关掉某只 BOSS 的范围，
 * 而不是所有范围共用「Boss 刷新范围」一个开关。
 *
 * 注意它**不是** `boss:*` 前缀：`isBossGroup('bossArea:reshala')` 必须为 false，
 * 否则会被当成"某只 BOSS 的图标"去配头像、算尺寸。
 */
export function bossAreaGroupKey(normalizedName) {
  const raw = String(normalizedName || '').trim().toLowerCase();
  const k = raw.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return k ? `bossArea:${k}` : 'bossArea';
}

/** 是不是 BOSS 面状范围分组 */
export function isBossAreaGroup(key) {
  const k = String(key == null ? '' : key);
  return k === 'bossArea' || k.startsWith('bossArea:');
}

/**
 * 一片面状范围落在**哪几层**（`data/boss-area-floors.json` 映射出来的层名）。
 *
 * 为什么是复数：破冰船的「地下2层」在我们底图上被拆成了三张瓦片
 * （Engine Room (upper) / Fuel Pumps (lower) / Fuel Pumps）—— 用户 2026-12-08
 * 原话「地下2层-轮机舱（上层）、（下层）燃油泵（上+下）」。上游只给一个
 * floor_key，落到我们这边就必须能对多个层名，否则那片范围永远只在一层亮。
 *
 * @returns {string[]} 层名数组（没有映射就是空数组）
 */
export function areaLayerNames(m) {
  const v = m && m.layer;
  if (Array.isArray(v)) return v.filter(Boolean).map(String);
  return v ? [String(v)] : [];
}

/**
 * BOSS 名字的中文覆盖表（normalizedName -> 界面显示名）。
 *
 * 默认**不翻译** BOSS 名（Reshala / Killa / Glukhar 这些玩家都直接叫英文），
 * 但邪教徒是中文社区通称，用户 2026-12-08 明确「cultist 翻译成邪教徒」——
 * tarkov.dev 的官方中文名是「邪教徒祭司」，图例里太长，这里统一压成「邪教徒」。
 */
const BOSS_NAME_ZH = {
  'cultist-priest': '邪教徒',
  'sectant-priest': '邪教徒',
  'cultistpriest': '邪教徒',
  'sectantpriest': '邪教徒',
  'cultist-warrior': '邪教徒',
  'sectant-warrior': '邪教徒',
  'cultistwarrior': '邪教徒',
  'sectantwarrior': '邪教徒',
};

/**
 * BOSS 界面显示名：先查中文覆盖表，再退回上游名，最后退回 normalizedName。
 * 导出是为了单测（用户 2026-12-08：「cultist 翻译成邪教徒」）。
 */
export function bossDisplayName(normalizedName, fallbackName) {
  const raw = String(normalizedName == null ? '' : normalizedName).trim().toLowerCase();
  // 上游同一只 BOSS 有三种写法：`cultist-priest` / `sectantPriest` / `sectant-priest`，
  // 覆盖表按"去掉分隔符"再查一遍，省得每加一种写法就要改一次表
  const flat = raw.replace(/[^a-z0-9]+/g, '');
  if (raw && BOSS_NAME_ZH[raw]) return BOSS_NAME_ZH[raw];
  if (flat && BOSS_NAME_ZH[flat]) return BOSS_NAME_ZH[flat];
  const f = String(fallbackName == null ? '' : fallbackName).trim();
  return f || raw || 'Boss';
}

/** Boss 图例配色：按分组键做稳定哈希，同一个 BOSS 每次进来颜色都一样 */
const BOSS_LEGEND_COLORS = [
  '#f87171', '#fb7185', '#f97316', '#facc15', '#a3e635', '#34d399',
  '#2dd4bf', '#38bdf8', '#818cf8', '#c084fc', '#f472b6', '#fbbf24',
];
export function bossGroupColor(key) {
  const s = String(key || '');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return BOSS_LEGEND_COLORS[h % BOSS_LEGEND_COLORS.length];
}

/**
 * 同一张图里的 BOSS 配色：在 `bossGroupColor` 的哈希基础上**去重**。
 *
 * 哈希会撞（海岸线的 Knight 和守军都落到同一个青色），两个 BOSS 同色比没颜色更糟。
 * 撞了就顺着调色板往下找第一个没被占用的颜色。
 * @param {string[]} ids 分组键，按图例显示顺序传入
 * @returns {Map<string,string>}
 */
export function bossLegendColors(ids) {
  const used = new Set();
  const out = new Map();
  for (const id of Array.isArray(ids) ? ids : []) {
    let c = bossGroupColor(id);
    if (used.has(c)) {
      const start = BOSS_LEGEND_COLORS.indexOf(c);
      for (let i = 1; i <= BOSS_LEGEND_COLORS.length; i++) {
        const cand = BOSS_LEGEND_COLORS[(start + i) % BOSS_LEGEND_COLORS.length];
        if (!used.has(cand)) { c = cand; break; }
      }
    }
    used.add(c);
    out.set(id, c);
  }
  return out;
}

/**
 * 标记分组 -> 图例"大类" id（组头的文字开关按它判定）。
 *
 * 地图上的文字开关是**按大类**给的（图例组头那个 "Aa"），而标记身上带的是
 * 细分组（extract_pmc / loot:safe / peer:pos:<id> …），所以必须有一张
 * 稳定的映射表：漏一个分组的后果就是"这一类怎么点都关不掉文字"。
 * 单测 test/legend-text.test.js 拿 getLegend 的组 id 与这张表对账。
 */
export function legendGroupIdOf(groupKey) {
  const k = String(groupKey || '');
  if (k === 'quest:zone' || k === 'quest:spot' || k.startsWith('quest:peer:')) return 'g-quest';
  if (k === 'player' || k === 'trail') return 'g-player';
  if (k === 'anno') return 'g-anno';
  if (k.startsWith('peer:pos:')) return 'g-room-pos';
  if (k.startsWith('peer:trail:')) return 'g-room-trail';
  if (k.startsWith('peer:anno:')) return 'g-room-anno';
  if (k === 'extract_pmc' || k === 'extract_scav' || k === 'extract_shared' || k === 'transit' || k === 'btrStop') return 'g-extract';
  if (isBossGroup(k) || k === 'spawn' || k.startsWith('spawn_')) return 'g-threat';
  if (isBossAreaGroup(k)) return 'g-threat';
  if (k === 'sniperScav') return 'g-threat';
  // 玩偶刷新点 2026-12-10 并进「物资」大类（用户：不再单独一个图例类，合并为同一个）。
  // 老存档里的 doll:<物品id> 键没人读了（站点现在所有点刷同一批玩偶），归一到 g-loot，
  // 别让老图例项变成孤儿开关。
  if (k === 'doll' || k.startsWith('doll:')) return 'g-loot';
  if (k === 'lock' || k === 'switch' || k === 'keyspawn' || k.startsWith('manual:key')) return 'g-access';
  if (k === 'hazard' || k === 'weapon') return 'g-hazard';
  if (k.startsWith('eftarkov:')) return 'g-eftarkov';
  if (k.startsWith('loot:')) return 'g-loot';
  // 散落物资 2026-12-09 单独一大类（g-loose）：勾掉某一类，只刷这一类的散落点就不再画
  if (k === 'loose' || k === 'loose:high' || k.startsWith('loose:')) return 'g-loose';
  if (isLabelGroup(k)) return 'g-label';
  return null;
}

/**
 * 地名类分组（户外地名 / 室内地名）。
 *
 * 这两组都没有图标、标记本身就是那行字，所以渲染时走同一条"写文字"分支；
 * 分开只是为了能单独关掉室内那一批（立交桥 63 条店名会把地图糊住）。
 */
export function isLabelGroup(groupKey) {
  return groupKey === 'label' || groupKey === 'labelUpper';
}

/**
 * 一个散落物资点现在该不该画。
 *
 * **踩过的坑（用户 2026-12-09）**：「实验室内，我把所有散落物资的图例都关了，还是有散落物资的图标」。
 * 图例那一栏是「一类物品一行」，键是 `loose:<类型名>`（见 legendGroups 的 g-loose）；
 * 而地图上的标记统一挂在 group `loose` 上。于是 `#off('loose')` 去查
 * `markerToggles['loose']` —— 这个键在新图例里**根本没人写**（只有老存档里可能残留），
 * 查不到就返回"显示"，结果**整类永远关不掉**。娃娃刷点早就按"任一类型还开着就画"处理了，
 * 散落物资当时漏了这一步。
 *
 * 规则和娃娃刷点保持一致：一个点可能同时刷好几类物品，
 * **只要还有任一类勾着就画**；全没勾就不画。老存档里那个整组开关 `loose:false`
 * 仍然最高优先级（不然升级后关过整组的用户会突然满图散落点）。
 *
 * @param {string[]} cats 这个点位能刷的物品类型名（detail.looseItemMeta 的 `c`）
 * @param {(key:string)=>boolean} off 图例开关判定（关掉返回 true），传 `#off` 的包装
 * @returns {boolean} 是否画
 */
export function looseMarkerVisible(cats, off) {
  if (typeof off !== 'function') return true;
  if (off('loose')) return false;
  const list = Array.isArray(cats) ? cats : [];
  // 没有分类信息（老数据 / 上游图鉴里查不到这件物品）→ 只能按整组开关，别把它藏了
  if (!list.length) return true;
  return list.some((c) => c && !off('loose:' + c));
}

/**
 * 这个标记分组的文字被关掉了吗？（纯判定，"关掉文字"的唯一口径）
 *
 * 缺省 / 没有对应大类 / 值不是 false -> 都算"写字"：
 * 老配置里没有 labelToggles 这个字段，行为必须和以前一模一样。
 *
 * @param {object|null} labelToggles 图例大类 id -> boolean（false = 不写文字）
 * @param {string} groupKey 标记分组（extract_pmc / loot:safe / peer:pos:<id> …）
 */
export function labelToggleOff(labelToggles, groupKey) {
  if (!labelToggles || typeof labelToggles !== 'object') return false;
  const gid = legendGroupIdOf(groupKey);
  return gid ? labelToggles[gid] === false : false;
}

/**
 * 哪些图例大类**真的会在地图上写文字** —— 只有这些大类的组头才给"Aa"勾选框。
 * 玩家·轨迹 / 手动标注 / 队友轨迹 / 队友绘图 / 任务标记在地图上只有图形，
 * 地名（g-label）本身就是文字（关掉它等于整类隐藏，用左边的勾选框更直白），
 * 所以这几类不给一个点了没反应的开关（图例里给出说明文字）。
 */
export const LEGEND_TEXT_GROUPS = new Set([
  'g-room-pos',   // 队友位置：图标下面的「昵称 · 多久以前」药丸
  'g-extract',    // 撤离点 / 转移点 / BTR 站点的中文名
  'g-threat',     // Boss 名字（出生点按缩放判定，通常不写）
  'g-access',     // 钥匙锁 / 开关（放大到参考缩放的 0.6 倍后写名字）
  'g-hazard',     // 危险 / 固定武器（同上）
  'g-loot',       // 物资（含玩偶刷新点；放大后写名字，散落物资不写）
  'g-quest',      // 任务标记：图标正下方的任务名（用户 2026-11-26，跟着这个 Aa 开关走）
]);

const NS = 'http://www.w3.org/2000/svg';

/**
 * 瓦片底图（实验室/迷宫/破冰船这类没有 SVG 的图）。
 *
 * 原站对这些图走"卫星图"路径：瓦片金字塔固定在 zoom=3（8×8 一共 64 块），
 * 像素范围 = 投影结果 × 2^3。这里复刻同一套几何，只是把瓦片换成本地文件
 * （npm run fetch:tiles 下到 data/tiles/<CDN 上的原始路径>/3/<x>/<y>.png，
 *   目录名由 src/tiles.js 统一算，主进程扫盘后经 listMaps 把目录名交下来）。
 *
 * SATELLITE_ZOOM 与 src/tiles.js 的同名常量必须一致（test/raster-basemap.test.js 盯着）。
 */
const SATELLITE_ZOOM = 3;
const DEFAULT_TILE_SIZE = 256;

/** 小地图同时渲染的标记上限（超出时优先保留撤离点/Boss/赛季文件等关键标记） */
const MINI_MARKER_CAP = 260;
/** 小地图"舒适区"：超过这个数量就按重要度丢弃次要标记（否则小圆盘里全是重叠的图标） */
const MINI_SOFT_CAP = 90;
/** 小地图上最多给几个标记写名字（赛季文件/撤离点/Boss/BTR/转移点） */
const MINI_LABEL_MAX = 6;

/**
 * 小地图标记优先级（数字越小越重要）。
 * 上限裁剪与"该给谁写名字"都按它排序，保证任何情况下先丢的都是散落物资/物资箱/地名这类背景点。
 * @param {string} group 标记分组（见 MARKER_GROUPS / loot:*）
 */
export function miniMarkerRank(group) {
  const g = String(group || '');
  if (g.startsWith('extract')) return 1;
  if (isBossGroup(g)) return 2;
  if (g === 'btrStop') return 3;
  if (g === 'transit') return 4;
  if (g === 'lock' || g === 'switch' || g.startsWith('manual:key') || g === 'hazard' || g === 'weapon') return 5;
  if (g === 'loose' || g === 'loose:high' || g === 'spawn' || g.startsWith('spawn_') || g.startsWith('eftarkov:')) return 7;
  if (g.startsWith('loot:')) return 8;
  return 6; // 地名等
}

/**
 * 目标物品高亮里那颗图标，比同点位的普通散落物资图标大多少倍。
 *
 * 用户 2026-12-09 先说「图标太大了，放到跟其他散落物资的两倍就好」，紧接着改口「1.5 倍吧」。
 * 关键是**跟着散落物资图标自己的尺寸走**（那个尺寸随缩放和"标记大小"设置变），
 * 而不是再拍一个固定像素 —— 拍固定值的结果就是"缩小时显得特别大、放大时又比旁边的还小"。
 */
const WANTED_ICON_SCALE = 1.5;

/**
 * 小地图上限裁剪：按"优先级 + 离视野中心的距离"（标记上的 `_miniD`，由 #visibleMarkers 填）
 * 挑出该留的，但**按原数组顺序**返回 —— 画上去的先后不变，重叠时谁压谁是稳定的。
 *
 * 注意：旧实现是"整类整类地丢"（第一刀先把全部地名丢掉），于是走进密集区时会出现
 * "雷达上的字整体消失"这种一眼可见的跳变；现在改成丢"最不重要的、最远的"。
 */
export function trimMiniMarkers(picks, cap) {
  const list = Array.isArray(picks) ? picks : [];
  const max = Number(cap);
  if (!Number.isFinite(max) || max <= 0 || list.length <= max) return list;
  const sorted = list.slice().sort((a, b) =>
    miniMarkerRank(a && a.group) - miniMarkerRank(b && b.group) ||
    (Number(a && a._miniD) || 0) - (Number(b && b._miniD) || 0));
  const keep = new Set(sorted.slice(0, max));
  return list.filter((m) => keep.has(m));
}

/** 小地图上"值得写名字"的标记类型（与 #visibleMarkers 里那批关键标记一致） */
function miniLabelWorthy(group) {
  const g = String(group || '');
  return g.startsWith('extract') || isBossGroup(g) || g === 'btrStop' || g === 'transit';
}

/**
 * 小地图上该给哪些标记写名字：只标关键目标（赛季文件/撤离点/Boss/BTR/转移点），最多 max 个，
 * 否则圆盘会糊成一团。
 *
 * 超过上限时取"最重要的 + 最近的"前 max 个，**绝不返回空集合**：
 * 旧实现在超过 6 个时直接返回 null（一个名字都不写），所以把雷达半径调大、或者走进
 * 撤离点/赛季文件密集的区域，就会出现"一定位、字全没了"的现象（而且来回跳）。
 */
export function pickMiniLabeled(markers, max = MINI_LABEL_MAX) {
  const list = Array.isArray(markers) ? markers : [];
  const key = list.filter((m) => m && miniLabelWorthy(m.group));
  const cap = Number.isFinite(Number(max)) && Number(max) > 0 ? Number(max) : MINI_LABEL_MAX;
  if (key.length <= cap) return new Set(key);
  const sorted = key.slice().sort((a, b) =>
    miniMarkerRank(a.group) - miniMarkerRank(b.group) ||
    (Number(a._miniD) || 0) - (Number(b._miniD) || 0));
  return new Set(sorted.slice(0, cap));
}

/**
 * 任务标记的颜色/尺寸：统一用图例里那个橘色，样式也跟图例 swatch 对齐 ——
 * 区域 = 橘色半透明面 + 橘色边框，地点 = 橘色半透明小框（QUEST_BOX 见方），
 * 刷新点 = 橘色虚线圈。以前是"每个任务按 id 分一个颜色 + 实心圆点"，
 * 地图上会出现绿色/紫色圆点，和图例里的橘色框对不上。
 */
const QUEST_COLOR = '#f59e0b';
// 击杀区（shoot 目标给的是刷怪区，2026-12-09 起由图例「任务标记 > 击杀区」单独开关）用红色：
// 跟普通任务区域一眼分得开，也和图例里那一项的 swatch 对得上。
const QUEST_KILL_COLOR = '#ef4444';
const QUEST_BOX = 15;

/**
 * "不在你这一层"的虚线环颜色：**中性灰**，不跟随标记自己的颜色。
 *
 * 为什么不用 m.color：物资箱 / 钥匙锁 / 开关 / Scav 撤离点这些分组的颜色本身就是
 * 橙黄系（#f59e0b / #fbbf24 / #fb923c / #facc15），跟任务标记的橘色（QUEST_COLOR）
 * 几乎分不出来 —— 一圈橙色虚线画在箱子上，看着就像"这是任务地点"，纯属误导。
 * 现在橙色只属于任务区域/刷新点和 OCR 截取框，其它图标的"跨层"提示一律用灰色。
 */
const OFF_FLOOR_RING_COLOR = 'rgba(203, 213, 225, 0.55)';

/**
 * BOSS 刷新范围的样式（用户 2026-12-08，三轮意见迭代后的结论）。
 *
 * 第一轮：「淡灰色填充，虚线描边的面状」→ 0.16 灰，太淡。
 * 第二轮：「太淡了，而且 boss 没区分」→ 改成按 BOSS 上色，0.28。
 * 第三轮：「描边还不够粗，先弄成 10 倍粗，**不以颜色为区分**」+ 参考图
 *        （一大块白/浅灰粗虚线框，里面什么都别填）→ 回到统一浅色，但描边拉粗。
 *
 * 所以最终口径：
 *   - **统一浅灰**，不按 BOSS 变色（颜色区分交给图例行和面中心的 BOSS 图标）；
 *   - 描边是**屏幕像素**宽度，不随缩放变细 —— 参考图里那个框在任何缩放下都是这么粗；
 *   - 填充：用户 2026-12-09 要「淡淡的灰色填充」——0.06 的近白填充在底图上看不出来，
 *     等于只有一圈虚线；先改 slate-400 0.20 又被"太淡"退货，最终 0.35：
 *     一眼能读出"这一片归这只 BOSS"，但仍透底图。
 */
const BOSS_AREA_STROKE = 'rgba(226, 232, 240, 0.92)';
const BOSS_AREA_FILL = 'rgba(156, 163, 175, 0.35)';
/** 不在当前层的面：描边和填充一起压暗（见 #areaOnFloor） */
const BOSS_AREA_OFF_FLOOR_OPACITY = '0.3';
const BOSS_AREA_FILL_OFF_FLOOR_OPACITY = '0.55';
/** 描边宽度（屏幕像素）。用户 2026-12-08：「先弄成 10 倍粗」→ 就取 10，要调改这一个数 */
const BOSS_AREA_STROKE_PX = 10;
/** 虚线节拍（屏幕像素）：粗线必须配长间隔，否则看着像实线 */
const BOSS_AREA_DASH = '26 16';

/**
 * 地名文字大小的两个钳制系数（相对"图标最小/最大大小"设置）。
 *
 * 以前这里是写死的 10 / 44：缩小到 1 倍以内卡在 10、放大到 3 倍以上卡在 44，
 * 于是"地名不跟着缩放"——实测 5.7 倍缩放 14.9px、11.4 倍 29.8px、22.7 倍撞上 44
 * 就再也不动了。而图标上限那时是 13，图上就是"小图标 + 大字"的怪比例。
 *
 * 现在下限 = max(8, 图标最小大小)，上限 = 图标最大大小 × 3：
 * 默认 4 / 13 时是 8 ~ 39（和原来的 10 ~ 44 基本一致），想更大就调"图标最大大小"。
 *
 * 下限本身也跟着"地名文字大小"倍率走（8 × labelScale，夹在 2~8 之间）：
 * 否则把倍率拖到 0.1，字号照样被 8px 托住，滑杆在 0.1~0.6 这一段等于没有。
 */
const LABEL_MIN_FLOOR = 8;      // 倍率 = 1 时的地名最小字号
const LABEL_MIN_FLOOR_MIN = 2;  // 不管怎么调，别小到看不见
const LABEL_MAX_RATIO = 3;      // 主窗口地名上限 = 图标最大大小 × 3（文字要比图标大才读得清）
const LABEL_MAX_RATIO_MINI = 2; // 小地图圆盘只有 220px，上限收紧到 × 2

/**
 * 地名文字大小（px）：随缩放、"地名文字大小"设置变化，并被"图标最小/最大大小"钳制。
 * @param {number} sf 缩放系数（主窗口 = 随地图缩放，小地图 = 标记大小设置）
 * @param {number} labelScale 用户设置的地名文字倍率
 * @param {boolean} mini 是否小地图
 * @param {{min?:number,max?:number}|null} limits 图标最小/最大大小设置
 */
export function mapLabelFontSize(sf, labelScale = 1, mini = false, limits = null) {
  const base = mini ? 9 : 14;
  const lo = Number(limits && limits.min);
  const hi = Number(limits && limits.max);
  const scale = labelScale > 0 ? labelScale : 1;
  // 下限随倍率缩小（0.1 倍 -> 2px，1 倍及以上 -> 8px），小地图再压到 6px 以内
  const scaledFloor = Math.max(LABEL_MIN_FLOOR_MIN, Math.min(LABEL_MIN_FLOOR, LABEL_MIN_FLOOR * scale));
  const floor = mini ? Math.min(6, scaledFloor) : scaledFloor;
  const min = Number.isFinite(lo) && lo > floor ? lo : floor;
  const cap = Number.isFinite(hi) && hi > 0
    ? hi * (mini ? LABEL_MAX_RATIO_MINI : LABEL_MAX_RATIO)
    : (mini ? 26 : 39);
  const max = Math.max(min, cap);
  const raw = base * (sf || 1) * scale;
  return Math.max(min, Math.min(max, raw));
}

/**
 * 地名文字样式：白色内色 + 深色外框，外框宽度随字号变化。
 * 配合 SVG 的 paint-order="stroke"（先描边后填充）→ 描边在外、字形完整、交界平滑。
 */
export function mapLabelStyle(fontSize) {
  const fs = Number(fontSize) || 12;
  // 外框宽度 = 字号 × 0.3（8px 时 2.4，跟以前一样），下限只留 0.8：
  // 「地名文字大小」倍率能拖到 0.1，字号会小到 2~3px，这时还按 2.4 描边
  // 的话描边比字本身还粗，整块糊成一团黑 —— 下限跟着字号一起降。
  return {
    fill: '#ffffff',
    stroke: '#05070b',
    strokeWidth: Math.max(0.8, fs * 0.3),
  };
}

/**
 * 拖动平移后的视野中心。
 * 屏幕位移 (dx,dy) -> 地图像素位移，含"随朝向旋转"时的逆变换；
 * 手感与"抓住地图"一致：光标往右拖，地图跟着往右走，于是视野中心往左移。
 * 主窗口的地图拖动与雷达的 Ctrl 拖动共用这一份换算。
 */
export function panCenterAfterDrag(cx, cy, scale, rot, dx, dy) {
  const s = scale || 1;
  const cos = Math.cos(rot || 0), sin = Math.sin(rot || 0);
  return {
    cx: cx - (dx * cos + dy * sin) / s,
    cy: cy - (-dx * sin + dy * cos) / s,
  };
}

/**
 * 转移点标记的文字。
 *
 * 游戏数据里没有 `name`，只有 `description`（如"前往中心区"）和目的地 `map.id`。
 * 以前拼的是 `e.name || '转移点'`，于是地图上所有转移点都只写"转移点"三个字，
 * 玩家看不出这个口子通向哪。
 * 规则：description 里带地名就直接用；只写了"前往"这种（有 4 个）就用地名表把
 * `map.id` 翻成中文补上；都查不到才退回"转移点"。
 * @param {object} transit detail.transits[] 的一项
 * @param {Map<string,string>|null} mapNames 地图 id -> 中文名
 */
export function transitLabel(transit, mapNames = null) {
  const raw = String((transit && transit.description) || '').trim();
  const m = raw.match(/^(前往|通往|转移到|去往)\s*(.*)$/);
  const prefix = m ? m[1] : '';
  const dest = (m ? m[2] : raw).trim();
  if (dest) return raw;
  const id = transit && transit.map && transit.map.id;
  const name = id && mapNames && typeof mapNames.get === 'function' ? mapNames.get(id) : null;
  if (name) return `${prefix || '前往'}${name}`;
  return '转移点';
}

/**
 * 扫 SVG 底图里声明了 `data-layer` 的图层组，按**文档顺序**返回。
 *
 * 上游 dump 的 `layers` 并不等于底图里真实存在的组，两种情况都会漏：
 *  1. `data-keep-with-group="X"` —— 跟着 X 层一起显示的叠加层，不该单独占一个楼层选项。
 *     储备站的地堡隧道（Reserve_Bunker_Paths → Bunkers）、一层夹层（First_Floor → Ground_Level），
 *     海关仓库内部（Customs_Warehouse_Interiors → Ground_Level）、海岸线一层夹层都是这种。
 *     以前 `#applyFloor` 只认 `data-layer === 当前层`，这些组永远是 display:none，
 *     于是"储备站地下缺一块"。
 *  2. 作者参考层 —— 行内 style 里写死 display:none（灯塔的"隐藏参考层"：地形轮廓、
 *     车行隧道占位）。这种既不该进下拉，也不该被"找不到层就全显示"的兜底翻出来。
 *
 * @param {string} svgText SVG 文本
 * @returns {{name:string, keepWith:string, hidden:boolean}[]}
 */
export function svgLayerGroups(svgText) {
  const out = [];
  if (!svgText) return out;
  // 属性值里可能出现 '>'（sha256 之类一般不会，但 title/描述里有可能），所以带引号匹配。
  // 同时匹配开/闭标签来跟踪嵌套深度：有些图的楼层不是用 data-layer、而是用顶层 <g id> 标记
  // （立交桥 Ground_Level/First_Floor/Second_Floor、破冰船 Terminal、森林 Woods），
  // 只有**顶层** g 的 id 才算楼层 —— 内层的 id 是路径/地形，不能当层（用户 2026-11-25）。
  const tagRe = /<(\/?)g\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let depth = 0;
  let m;
  while ((m = tagRe.exec(svgText))) {
    if (m[1] === '/') { depth = Math.max(0, depth - 1); continue; }
    const attrs = m[2] || '';
    const selfClosing = /\/\s*$/.test(attrs);
    depth += 1;
    const tag = `<g${attrs}>`;
    let name = attrOf(tag, 'data-layer');
    if (!name && depth === 1) name = attrOf(tag, 'id');   // 单层风格：顶层 g 的 id 当层名
    if (selfClosing) depth = Math.max(0, depth - 1);
    if (!name) continue;
    const keepWith = attrOf(tag, 'data-keep-with-group');
    const style = attrOf(tag, 'style') || '';
    const hidden = /display\s*:\s*none/i.test(style);
    const prev = out.find((g) => g.name === name);
    if (prev) {
      // 同名组只留第一处（多写了就按第一次出现的算，避免下拉里出现两个同层）
      prev.keepWith = prev.keepWith || keepWith;
      prev.hidden = prev.hidden || hidden;
      continue;
    }
    out.push({ name, keepWith, hidden });
  }
  return out;
}

/**
 * 图层组里哪些参与"楼层开关"。
 * 底图里除了楼层还有一堆地面装饰组（Trees / Roads / Ground …），它们必须一直画；
 * 只有「名字是 dump 里认得的层」或「keep-with 叠在那层上」的组才参与显隐。
 * 一个都认不出时原样返回（老兜底：宁可全画，也别切出一张白图）。
 */
export function floorSwitchGroups(groups, layerNames) {
  const names = new Set((layerNames || []).filter(Boolean));
  if (!names.size) return groups || [];
  const out = (groups || []).filter((g) => g && (names.has(g.name) || (!!g.keepWith && names.has(g.keepWith))));
  return out.length ? out : (groups || []);
}

/**
 * 上楼之后给"一层"留的淡影透明度（用户 2026-12-09：先要淡影，
 * 看完说「一层还不够虚，再虚些」，从 0.22 调到 0.12）。
 */
export const GHOST_BASE_OPACITY = 0.12;

/** 不留淡影的图：破冰船/实验室没有多层，淡影只会把唯一一层搞糊 */
const GHOST_BASE_SKIP = new Set(['icebreaker', 'the-lab', 'laboratory']);

export function ghostBaseOpacity(mapKey) {
  if (!mapKey) return 0;
  return GHOST_BASE_SKIP.has(String(mapKey)) ? 0 : GHOST_BASE_OPACITY;
}

/** 把图层组压成淡影（鼠标穿透：淡影不能挡住标记点击），原透明度记在 data-ghost-opacity */
function ghostGroup(g, opacity) {
  if (!g) return;
  if (!g.hasAttribute('data-ghost-opacity')) {
    g.setAttribute('data-ghost-opacity', g.getAttribute('opacity') || '');
  }
  g.setAttribute('opacity', String(opacity));
  g.setAttribute('pointer-events', 'none');
}

/** 还原淡影（切到该层 / 兜底全显 / 换图重建时都要还原） */
function unghostGroup(g) {
  if (!g || !g.hasAttribute('data-ghost-opacity')) return;
  const orig = g.getAttribute('data-ghost-opacity');
  if (orig) g.setAttribute('opacity', orig);
  else g.removeAttribute('opacity');
  g.removeAttribute('data-ghost-opacity');
  g.removeAttribute('pointer-events');
}

/** 从单个标签文本里取属性值（没有就是空串） */
function attrOf(tag, name) {
  const m = String(tag).match(new RegExp(`\\b${name}="([^"]*)"`));
  return m ? m[1] : '';
}

/**
 * 让一个图层组显示出来。
 * 只摘掉行内 style 里的 display，其余（fill/stroke 之类）留着 ——
 * 以前是 removeAttribute('style') 一把抹掉，顺手把作者写的配色也抹了。
 */
function showGroup(g) {
  if (g.hasAttribute('style') && g.style && typeof g.style.removeProperty === 'function') {
    g.style.removeProperty('display');
  }
  g.setAttribute('display', 'block');
}

/**
 * 楼层名里的"地下"意思：地堡 / 隧道 / 车库 / 技术层都算地下层，排在最上面。
 * 注意别把 "Storage/Security" 这种当成地下 —— 词表只收真正往下的。
 */
const FLOOR_BASEMENT_RE = /basement|bunker|underground|tunnel|technical|garage|cellar|地下|地堡|隧道|车库|地窖/i;
const FLOOR_ORDINAL_EN = {
  ground: 1, first: 1, second: 2, third: 3, fourth: 4, fifth: 5,
  sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
};
const FLOOR_ORDINAL_ZH = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

/**
 * 楼层序号：地下层 = 0，地面/一层 = 1，二层 = 2 …… 认不出来返回 null。
 *
 * 为什么不用高度区间当排序键：储备站上游数据把「5th Floor」写成 height [5, 9.5]
 * （比 2nd Floor 的 22.1 还低），纯按高度排会把五层塞到二层上面。
 * 名字里的序数是可信的，高度只在名字认不出时兜底（破冰船那种甲板名）。
 */
export function floorOrdinal(name) {
  const s = String(name == null ? '' : name).trim().toLowerCase();
  if (!s) return null;
  if (FLOOR_BASEMENT_RE.test(s)) return 0;
  // "2nd Floor" / "2 层" / "level 2"
  const digit = s.match(/(\d+)\s*(?:st|nd|rd|th)?\s*(?:floor|level|层|楼)/) || s.match(/(?:floor|level|层|楼)\s*(\d+)/);
  if (digit) return Number(digit[1]);
  for (const [w, n] of Object.entries(FLOOR_ORDINAL_EN)) {
    if (new RegExp(`\\b${w}\\b`).test(s)) return n;
  }
  const zh = s.match(/^([一二两三四五六七八九十])\s*(?:层|楼)/);
  if (zh) return FLOOR_ORDINAL_ZH[zh[1]];
  return null;
}

/** 楼层最低高度（extents[0].height 的下界），没有就 null */
function floorLow(f) {
  const h = f && f.extents && f.extents[0] && f.extents[0].height;
  const v = Array.isArray(h) ? h[0] : null;
  return Number.isFinite(v) ? v : null;
}

/**
 * 楼层排序：**地下在最上面，越往上越靠下**（列表从上往下 = 从低到高）。
 *
 * 两条路：
 *  - 名字都能认出序数（储备站 2~5 层 + 地堡、海关 2~4 层 + 地下…）→ 按序数排，
 *    地下 = 0 顶在最前面，最高层压在最下面。
 *  - 有认不出的（破冰船 16 层甲板全是英文舱名）→ 退回按高度从低到高排。
 * 两种情况都保持原顺序做稳定排序，同序数不会来回跳。
 */
export function orderFloors(floors) {
  const list = (floors || []).map((f, i) => ({ f, i, ord: floorOrdinal(f && f.name), low: floorLow(f) }));
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  if (list.every((x) => x.ord != null)) {
    list.sort((a, b) => a.ord - b.ord || a.i - b.i);
  } else {
    // 没有高度区间的（底图那层常常没有）当 0 处理，再拿序数当次级键：
    // 同为"没高度"时地下仍然靠上，认不出序数的排在同高度的后面
    const lowKey = (x) => (x.low != null ? x.low : 0);
    const ordKey = (x) => (x.ord != null ? x.ord : Number.POSITIVE_INFINITY);
    list.sort((a, b) => cmp(lowKey(a), lowKey(b)) || cmp(ordKey(a), ordKey(b)) || a.i - b.i);
  }
  return list.map((x) => x.f);
}

/**
 * SVG 底图的楼层清单（顶栏下拉用）。
 *
 * 底图层 + 上游 dump 的 layers + "SVG 里确实有、dump 却没列"的独立层（今天一张图都没命中，
 * 漏报的全是 keep-with 叠加层，留着是防上游再改数据时楼层凭空消失）；
 * 最后统一按 orderFloors 排一遍 —— 地堡/地下层顶到最上面，最高层沉到最下面。
 *
 * @param {string} baseLayer detail.svgLayer
 * @param {{name:string,svgLayer?:string,extents?:any[]}[]} layers dump 的 layers
 * @param {{name:string,keepWith:string,hidden:boolean}[]} groups svgLayerGroups 的结果
 */
export function svgFloors(baseLayer, layers, groups) {
  const base = baseLayer || '一层';
  const out = [{ key: base, name: '一层', title: '一层', extents: [] }];
  const seen = new Set([base]);
  // 用户 2026-11-25：只列 SVG 里**真的存在**的层。立交桥的 SVG 是单层的（没有
  // data-layer 分组），但 dump 的 layers 却列了「2nd Floor / 3rd Floor」—— 照单全收
  // 的话下拉里会多出两个切过去全是空白的楼层（用户报"楼层也没有"）。
  // 有 data-layer 分组的图照旧按 dump 列（层名靠 svgLayer 映射）。
  const groupNames = new Set((groups || []).map((g) => g && g.name).filter(Boolean));
  for (const l of layers || []) {
    const key = (l && (l.svgLayer || l.name)) || '';
    if (!key || seen.has(key)) continue;
    if (!groupNames.has(key)) continue;   // SVG 里没这层：不占下拉位（单层 SVG 只剩 base）
    seen.add(key);
    out.push({ key, name: l.name || key, title: l.name || key, extents: l.extents || [] });
  }
  for (const g of groups || []) {
    if (!g || !g.name || g.keepWith || g.hidden || seen.has(g.name)) continue;
    seen.add(g.name);
    out.push({ key: g.name, name: g.name, title: g.name, extents: [] });
  }
  return orderFloors(out);
}

/**
 * 覆盖层的**层序**（SVG 按 DOM 顺序绘制，后面的压在前面上面）。
 *
 * 顺序就是优先级，从低到高：
 *   任务区域面 → 手动标注 → 队友轨迹 → 自己轨迹 →
 *   图例标记（物资点/撤离点/威胁/地名…）→ **任务点** → 队友 → **玩家**
 *
 * 任务点和玩家必须压在所有"图例标记"之上：物资点一密，任务点的小橘框和玩家箭头
 * 就被箱子图标盖得找不着了（以前所有标记都 appendChild 到 overlaySvg 末尾，
 * 等于无条件压过玩家和任务点）。补层时按这张表找落点，见 MapView.#nextLayer。
 * test/overlay-layers.test.js 拿它跟 #buildOverlay 的实际 DOM 顺序对账。
 */
export const OVERLAY_LAYER_ORDER = [
  'quest-layer',
  'anno-layer',
  'peer-trail-layer',
  'trail',
  'marker-layer',
  'quest-mark-layer',
  'peer-layer',
  'player-layer',
];

/**
 * 自动楼层：按玩家高度 + 平面范围挑一个 svgLayer。
 *
 * 导出是为了能单测 —— 原来它藏在 `#resolveFloorLayer()` 里，只有实例化 MapView
 * （需要 DOM）才跑得到，于是"自动切层到底准不准"一直只能靠开游戏肉眼验。
 *
 * 语义（跟原来逐字一致）：
 *   · `floor` 不是 'auto' 且非空 -> 用户手动选的层，直接用；
 *   · 否则按 `layers` 的**顺序**找第一个同时满足「高度落在 ext.height 区间」和
 *     「平面落在 ext.bounds 某个矩形里」的层；
 *   · 都不匹配 -> 回退 `baseLayer`（地面层）。
 * 顺序敏感是有意的：楼梯/夹层这类重叠高度靠 extents 的矩形边界分开，谁先声明谁优先。
 */
export function pickFloorLayer({ floor, baseLayer, layers, player }) {
  if (floor !== 'auto' && floor) return floor;
  if (player) {
    for (const l of layers || []) {
      for (const ext of l.extents || []) {
        const h = ext && ext.height;
        if (!h || h.length < 2) continue;
        const [lo, hi] = h;
        if (player.y < lo || player.y > hi) continue;
        if (inFloorExtent(ext, player.x, player.z)) return l.svgLayer;
      }
    }
  }
  return baseLayer;
}

/** 平面范围判定：ext.bounds 是一串 [[x1,z1],[x2,z2]] 矩形对角点 */
export function inFloorExtent(ext, x, z) {
  if (!ext) return false;
  // **没有平面范围 = 整张图都算**（用户 2026-11-23：工厂 -2.31 应该判成 -1 层）。
  // 工厂三层的 extents 只有 height、没有 bounds，原来这里直接 return false，
  // 于是 Basement 永远匹配不上、玩家在负一层也显示地面层。
  if (!ext.bounds || !ext.bounds.length) return true;
  for (const rect of ext.bounds) {
    if (!rect || rect.length < 2) continue;
    const [x1, z1] = rect[0], [x2, z2] = rect[1];
    const minX = Math.min(x1, x2), maxX = Math.max(x1, x2);
    const minZ = Math.min(z1, z2), maxZ = Math.max(z1, z2);
    if (x >= minX && x <= maxX && z >= minZ && z <= maxZ) return true;
  }
  return false;
}

export class MapView {
  constructor(container, { mini = false, scaleStore = null } = {}) {
    this.container = container;
    this.mini = mini;
    // 每张图各自的缩放倍率（见 common/map-scale-store.js）。只有主窗口传；
    // 雷达窗口的缩放由半径决定，切图后由 minimap.js#centerOnMap 重设。
    this.scaleStore = scaleStore;
    this._scaleSaved = null;
    // 这张图是否已经是"用户自己定的倍率"（有记录，或本次会话手动缩放过）。
    // 自动缩放/雷达半径重设看到它为 true 就让路，否则用户的设定永远留不住。
    this.userZoomed = false;
    // 用户手动缩放后的回调（雷达用它切到"手动倍率优先"模式）
    this.onUserZoom = null;
    // 底图模式（用户 2026-11-24）：'svg' = 抽象图（默认，行为不变）| 'tiles' = 卫星图。
    // 由渲染层在 setMap 之前赋值；拿不到瓦片时自动退回 svg。
    this.renderMode = 'svg';
    this.detail = null;
    this.proj = null;
    this.mapNames = null;        // 地图 id -> 中文名（转移点文字要用，见 transitLabel）
    this.px = null;              // 地图像素范围
    this.svgSize = { w: 100, h: 100 };
    this.view = { cx: 0, cy: 0, scale: 1, rot: 0 };
    this.player = null;
    this.heading = null;         // {screenAngleDeg}
    this.trail = [];
    this.floor = 'auto';
    this.follow = true;
    this.rotate = false;         // 随角色朝向旋转（false = 固定地图方向，默认）
    this.markerToggles = null;   // 由 setMarkerToggles 初始化（全部默认开启）
    this.labelToggles = null;    // 图例大类 -> 是否在地图上写字（见 setLabelToggles；缺省全写）
    this.wantedItems = [];       // 目标物品（图例「目标物品」栏）：[{id,name,on}]，见 setWantedItems
    this.wantedSig = '';         // 上次生效的清单指纹（相同就不重画）
    this.showAllHeights = true;  // 表层显示全部标记（等价 offFloorStyle==='all'）
    this.offFloorStyle = 'all';  // 其它楼层的标记：all 全显示 | ghost 虚线淡显 | hide 隐藏
    this.layers = [];            // 可选楼层 [{name, svgLayer, extents}]
    this.baseLayer = null;
    this.floors = [];            // 顶栏楼层按钮用（SVG 与瓦片底图统一成一份）
    this.svgGroups = [];         // 底图里真实有的 g[data-layer]（见 svgLayerGroups）
    this.tiles = null;           // 瓦片底图元数据（无 SVG 的图才有，见 #buildTileLayers）
    this.rasterRoot = null;      // 瓦片底图 <g>（楼层按需创建，见 #ensureRasterLayer）
    this.layerReady = null;
    this.markerEls = [];
    this.markerCache = null;     // 当前地图标记列表 [{group,x,z,y,label,color,size}]
    this.storyPins = [];         // 剧情图钉（可以一次好几个：同一件物品的多个刷新点）
    this.storyPinNodes = [];     // 与 storyPins 一一对应的 DOM 节点
    this.markerScale = 1;        // 标记大小乘数（设置项）
    this.markerMinSize = 9;      // 图标最小像素（设置项）
    this.markerMaxSize = 22;     // 图标最大像素（设置项）
    this.labelScale = 1;         // 地名文字大小乘数（设置项）
    this.markerLabelScale = 1;   // 图标名字大小乘数（设置项；「SCAV营地（合作撤离点）」这种）
    this.measureMode = false;    // 尺子测距
    this.measurePoints = [];     // [{x,z}]
    this.measurePending = false;
    // 右键标点：现在是**连续路径**，但保留 {x,z,path} 形状兼容旧状态。
    // path 是世界坐标点集；x/z 永远是最后一个点，方便旧代码/日志读。
    this.rightPin = null;        // {x, z, path:[{x,z},...]}
    this.rightPinLayer = null;
    this.rightPinNode = null;    // 所有点标记的 <g>
    this.rightPinNodes = [];     // 每个点的 <g>（按 path 顺序）
    this.rightPinKey = null;     // 点集指纹（相同就只更新坐标，不重建节点）
    this.rightPinLine = null;    // 人 → 最近一个点 的虚线
    this.rightPinPathLine = null; // 点与点之间的折线
    this.onRightPinChange = null;
    // 钥匙连线已撤（用户 2026-12-02："图上不添加钥匙刷新位置图例"）——
    // 刷新位置只写在信息卡与资料库的「获取方式」里，图上不再画锁↔刷点的线。
    this.switchLink = null;      // 撤离点↔闸的连线（点撤离点时才有）
    this.nearestExfil = null;    // 最近撤离点标记（高亮）
    this.playerEl = null;
    this.trailEl = null;
    // 任务区域/刷新点（侧边栏勾选的任务；画在轨迹与标记之下）
    this.questItems = [];
    // 击杀区（2026-12-09）：{ on: 画不画（= 侧边栏 showKill）, zones, spots: 本图总数（没画也要有数） }
    // 由 map.js 的 syncQuestLayer() 写入；图例「任务标记 > 击杀区」的开关和计数都读它。
    this.questKill = { on: false, zones: 0, spots: 0 };
    this.questLayer = null;
    this.questOpacity = 0.25;    // 任务区域透明度（设置项；区域多边形和刷新点圈都用它）
    this.onQuestClick = null;    // 点区域中心点 -> 侧边栏定位到该任务
    this.onViewChange = null;
    this.onPlayerSettled = null;
    this.onLegendChange = null;
    // 手动标注（画笔/路径/箭头/圆/矩形）：世界坐标存储，随缩放旋转自动跟手
    this.annos = [];
    this.annoLayer = null;
    this.drawMode = null;        // null | { tool, color, width }
    this._followBeforeDraw = null; // 进标注前的"定位跟随"开关（退出时还原）
    this.onAnnoChange = null;    // 每加/删一笔时回调（用于持久化）
    this.onDrawModeChange = null;
    this._annoDraft = null;      // 正在画的草稿（不落盘）
    this._annoActive = false;
    this._annoDown = null;
    // 房间成员（房间联机）：队友的位置/朝向/轨迹 + 他们画的标注
    this.peers = [];             // [{id, nick, map, mapName, pos, at, dup}]
    this.peerAnnos = [];         // 当前地图上别人的标注 [{...,owner}]
    this.peerLayer = null;
    this.peerTrailLayer = null;
    this.onPeerClick = null;     // 点队友标记 -> 定位到他那里
    this.#buildDom();
    this.#bindEvents();
    // 容器尺寸变了就重算（用户拖主窗口右下角、系统 DPI 变化、--record-size 固定客户区…）：
    // viewBox 与覆盖层里的屏幕坐标都是"渲染那一刻"按 getBoundingClientRect 算出来的，
    // 不重算的话新尺寸下底图会被 preserveAspectRatio 整体缩放并居中（底图看着偏了/被放大），
    // 而标记与侧栏留在原处 —— 这就是"拖窗口时地图背景和图例错位"（踩过）。
    if (typeof ResizeObserver === 'function') {
      this._resizeObserver = new ResizeObserver(() => this.handleResize());
      this._resizeObserver.observe(this.container);
    }
  }

  // ------------------------------------------------------------------ DOM
  #buildDom() {
    this.el = document.createElement('div');
    this.el.className = 'mapstage';
    this.el.innerHTML = `
      <svg class="mapstage-svg" xmlns="http://www.w3.org/2000/svg">
        <g class="world"></g>
      </svg>
      <div class="mapstage-overlay"></div>
    `;
    this.container.appendChild(this.el);
    this.svg = this.el.querySelector('.mapstage-svg');
    this.worldG = this.el.querySelector('.world');
    this.overlay = this.el.querySelector('.mapstage-overlay');
    this.#resetOverlay();
  }

  // 屏幕坐标覆盖层（玩家/标记/轨迹），需要真实 <svg> 容器
  #resetOverlay() {
    const ns = 'http://www.w3.org/2000/svg';
    this.overlay.innerHTML = '';
    this.overlaySvg = document.createElementNS(ns, 'svg');
    this.overlaySvg.setAttribute('width', '100%');
    this.overlaySvg.setAttribute('height', '100%');
    this.overlay.appendChild(this.overlaySvg);
    // 换了一张 svg，缓存里的层/节点都跟着失效：不清掉的话 #renderRightPin 会以为
    // "key 没变"、只去改一个已经不在文档里的旧节点的 transform（右键点就不见了）。
    this.rightPinLayer = null;
    this.rightPinNode = null;
    this.rightPinNodes = [];
    this.rightPinKey = null;
    this.rightPinLine = null;
    this.rightPinPathLine = null;
  }

  #bindEvents() {
    let dragging = false, sx = 0, sy = 0, scx = 0, scy = 0, moved = 0;
    // 这一次拖动是不是中键按下的。中键只用来平移：松手后不取点、不点队友、不取消标注。
    let midDrag = false;
    // 小地图是"跟随雷达"：按在地图上=拖动悬浮窗（见 minimap.js），
    // 因此不绑定平移/双击缩放/点击改视野——否则点一下地图就飞走，玩家位置一更新又跳回来。
    if (!this.mini) {
      this.el.addEventListener('mousedown', (e) => {
        // 中键（button=1）也能拖地图。Chromium 里中键按下默认会进"自动滚动"，
        // 不 preventDefault 的话拖起来地图不动、光标变成四向滚动图标。
        const middle = e.button === 1;
        if (e.button !== 0 && !middle) return;
        if (middle) e.preventDefault();
        midDrag = middle;
        if (this.drawMode && !middle) { this.#drawStart(e); return; } // 标注模式：不拖地图，改画画
        dragging = true; moved = 0;
        this.pressX = e.clientX; this.pressY = e.clientY;
        sx = e.clientX; sy = e.clientY; scx = this.view.cx; scy = this.view.cy;
        this.el.classList.add('dragging');
      });
      window.addEventListener('mousemove', (e) => {
        if (this.drawMode && !midDrag) { this.#drawMove(e); return; }
        if (!dragging) return;
        const dx = e.clientX - sx, dy = e.clientY - sy;
        moved += Math.abs(dx) + Math.abs(dy);
        if (Math.abs(dx) + Math.abs(dy) > 2) this.follow = false;
        // **拖动期间只做 GPU 平移**（用户 2026-11-23 反馈"一拖地图整个电脑卡死"）：
        // 原来每一帧都改 viewBox + 重建整个覆盖层（几百个 <g><image><text>），
        // 大图上单帧就要 500~2300ms（见对方 app.log 的 [lag] 记录）。
        // 现在只给舞台挂一个 translate3d，合成器直接挪，松手时再提交一次真实视图。
        this._dragDx = dx;
        this._dragDy = dy;
        this.#panPreview(dx, dy, scx, scy);
      });
      window.addEventListener('mouseup', (e) => {
        if (this.drawMode && !midDrag) { this.#drawEnd(e); return; }
        if (!dragging) return;
        const wasMiddle = midDrag;
        dragging = false;
        midDrag = false;
        this.el.classList.remove('dragging');
        // 提交拖动：把 GPU 平移换算成真实的视图中心，再整体重画**一次**
        const pdx = Number(this._dragDx) || 0;
        const pdy = Number(this._dragDy) || 0;
        this._dragDx = 0;
        this._dragDy = 0;
        this.#clearPanPreview();
        if (pdx || pdy) {
          const next = panCenterAfterDrag(scx, scy, this.view.scale, this.view.rot, pdx, pdy);
          this.view.cx = next.cx;
          this.view.cy = next.cy;
          this.follow = false;
          this.#renderTransform();
          this.#renderOverlayNow();
        }
        if (wasMiddle) return; // 中键只平移，不触发单击/取点
        // 单击（非拖拽、且非标记点）：队友标记点了就跳过去，标记点/空白处交给尺子
        const onMarker = e.target instanceof Element && e.target.closest('.map-marker, .right-pin');
        const peerEl = e.target instanceof Element ? e.target.closest('.peer-mark') : null;
        if (moved < 5 && peerEl) { this.#peerClick(peerEl.getAttribute('data-peer')); return; }
        if (moved < 5 && !onMarker) this.#mapClick(e.clientX, e.clientY);
      });
      // 右键（用户 2026-11-14）：**按住 1 秒**才标点；短按（单击）取消已标的点。
      // contextmenu 只在松开后触发、拿不到"按了多久"，所以计时走 mousedown/mouseup，
      // contextmenu 本身照样 preventDefault（否则会弹系统菜单）。
      let rightHold = null;   // { startX, startY, wp, timer }
      const cancelRightHold = () => {
        if (!rightHold) return;
        clearTimeout(rightHold.timer);
        rightHold = null;
      };
      this.el.addEventListener('contextmenu', (e) => e.preventDefault());
      this.el.addEventListener('mousedown', (e) => {
        if (e.button !== 2 || !this.proj) return;
        cancelRightHold();
        const rect = this.el.getBoundingClientRect();
        const p = this.#screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
        const wp = p ? this.proj.unproject(p.px, p.py) : null;
        if (!wp) return;
        rightHold = {
          startX: e.clientX, startY: e.clientY, wp,
          timer: setTimeout(() => {
            rightHold = null;                       // 到点了：这一次是"长按"
            this.addRightPin({ x: wp.x, z: wp.z });
          }, RIGHT_HOLD_MS),
        };
      });
      window.addEventListener('mousemove', (e) => {
        // 按住时拖地图 = 不是要标点：取消计时，但别把已标的点也清掉
        if (rightHold && Math.hypot(e.clientX - rightHold.startX, e.clientY - rightHold.startY) > 6) cancelRightHold();
      });
      window.addEventListener('mouseup', (e) => {
        if (e.button !== 2 || !rightHold) return;
        cancelRightHold();        // 没满 0.5 秒
        this.popRightPin();       // 单击 = 取消刚刚标记的最后一个点
      });
      // 双击放大（以光标为中心）；标注的"路径"工具下调成"结束这条路径"
      this.el.addEventListener('dblclick', (e) => {
        if (this.drawMode) {
          if (this.drawMode.tool === 'path') this.#finishPath();
          return;
        }
        const rect = this.el.getBoundingClientRect();
        this.#zoomAt(e.clientX - rect.left, e.clientY - rect.top, 1.6);
      });
    }
    this.el.addEventListener('wheel', (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      const rect = this.el.getBoundingClientRect();
      this.#zoomAt(e.clientX - rect.left, e.clientY - rect.top, factor);
    }, { passive: false });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        this.measurePoints = [];
        this.measurePending = false;
        if (this.drawMode) {
          // 先取消正在画的那一笔，再按一次才退出标注模式
          if (this._annoDraft) this._annoDraft = null;
          else this.setDrawMode(null);
        }
        this.#renderOverlay();
      }
    });
  }

  /** rAF 节流渲染（拖拽/滚轮高频路径） */
  /**
   * 拖动预览：只给舞台挂一个 translate3d，不动 viewBox、不重建覆盖层。
   *
   * 为什么不是"每帧重画但少画点"：覆盖层是按**屏幕坐标**画的，视图一变就必须整体重算，
   * 少画几层仍然是 O(标记数) 的 DOM 创建；而纯 transform 由合成器处理，跟标记数量无关。
   * 松手时提交一次，视觉上完全一致（拖动过程中图标大小本来也不该变）。
   */
  #panPreview(dx, dy, scx, scy) {
    // 拖动时**实时更新底图 transform**，而不是挪视口容器
    // （用户 2026-11-26：CSS 挪容器时，viewBox 只有视口大小 → 视口外是空的，拖过去一片空白）。
    // 只改两个属性、不重建 DOM，所以不会有 11-23 那种"一拖就卡死"：
    //   - worldG 的 transform：底图（整张 SVG/瓦片）实时平移，拖到哪都有内容
    //   - overlaySvg 的 CSS translate：标记层同步平移，位置不会错
    // 配合 .mapstage-overlay svg { overflow: visible } 让视口外的标记也露出来。
    const r = this.el.getBoundingClientRect();
    const next = panCenterAfterDrag(scx, scy, this.view.scale, this.view.rot, dx, dy);
    const t = `translate(${(r.width || 100) / 2} ${(r.height || 100) / 2}) rotate(${(this.view.rot * 180) / Math.PI}) scale(${this.view.scale}) translate(${-next.cx} ${-next.cy})`;
    this.worldG.setAttribute('transform', t);
    if (this.overlaySvg) this.overlaySvg.style.transform = `translate(${dx}px, ${dy}px)`;
    this._panPreviewing = true;
  }

  #clearPanPreview() {
    if (!this._panPreviewing) return;
    this._panPreviewing = false;
    if (this.overlaySvg) this.overlaySvg.style.transform = '';
  }

  /**
   * 外部改完 view 的内部状态后请求重绘。
   * `#requestRender` 是私有方法（带 #），外面的模块调不到 —— 比如切换低性能模式
   * 外部改完 view 的内部状态（比如开关标记）后要立刻重画一遍，走这个公开入口。
   */
  invalidate() {
    this.#requestRender();
  }

  #requestRender() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = null;
      this.#renderTransform();
      this.#renderOverlay();
    });
  }

  /** 地图空白处单击：尺子取点等 */
  #mapClick(clientX, clientY) {
    const rect = this.el.getBoundingClientRect();
    const p = this.#screenToWorld(clientX - rect.left, clientY - rect.top);
    if (!p) return;
    if (this.measureMode) {
      const wp = this.proj ? this.proj.unproject(p.px, p.py) : null;
      if (wp) {
        if (this.measurePending && this.measurePoints.length === 1) {
          this.measurePoints.push({ x: wp.x, z: wp.z });
          this.measurePending = false;
        } else {
          this.measurePoints = [{ x: wp.x, z: wp.z }];
          this.measurePending = true;
        }
        this.#renderOverlay();
        this.#emitView();
      }
    }
  }

  /** 尺子测距开关 */
  setMeasureMode(on) {
    this.measureMode = !!on;
    // 和画笔/坐标工具互斥：开着尺子再点图标不该落笔，也不该被坐标浮标吃掉
    if (this.measureMode && this.drawMode) this.setDrawMode(null);
    // 尺子开着时地图上的图标必须全部穿透：不然点图标会弹信息卡，
    // 而且标记自己的 click 监听 stopPropagation，尺子根本收不到这一下（用户 2026-12-08）。
    this.el.classList.toggle('measure-mode', this.measureMode);
    if (!on) {
      this.measurePoints = [];
      this.measurePending = false;
    }
    this.#renderOverlay();
    if (this.onMeasureModeChange) this.onMeasureModeChange(this.measureMode);
  }

  #zoomAt(mx, my, factor) {
    const p = this.#screenToWorld(mx, my);
    if (!p) return;
    // 下限**不能**是全局的 0.01：那是"地图缩成一个点"，换图之后等于打不开（用户 2026-11-30
    // 报「切到工厂就这样」，日志里这张图记着 0.01，而整图适配是 6.35）。
    // 改成"整图适配的一半"——比看全图再小一档就没意义了。
    const minScale = Math.max(0.02, (this.refScale || 0) * 0.5);
    this.view.scale = Math.max(minScale, Math.min(60, this.view.scale * factor));
    // 缩放时保持光标下的地图点不动
    this.#retarget(mx, my, p.px, p.py);
    // 滚轮/双击缩放走的是 #retarget（只重画、不发 onViewChange），
    // 所以"记住这张图的倍率"必须在这里单独调一次 —— 之前只在 #emitView 里挂，
    // 结果用户滚轮放大后什么都没存下来（用户反馈"没能记住"）。
    //
    // 这里是**唯一**的写入点：只有用户手势（滚轮/双击/雷达转发的滚轮）才记。
    // 以前 setViewport/#emitView 也记，于是"定位自动缩放""雷达按半径重设视野"这类
    // 程序自己的缩放会把用户调好的倍率覆盖掉 —— 表现就是"重启后记录又没了"。
    this.#rememberScale();
    this.userZoomed = true;
    this.#diag(`zoom -> ${this.view.scale.toFixed(4)}`);
    if (this.onUserZoom) this.onUserZoom();
  }

  /** 公开：以圆心为中心的滚轮缩放（供小地图锁定态由主进程全局滚轮钩子转发调用） */
  wheelZoom(deltaY) {
    const factor = deltaY < 0 ? 1.15 : 1 / 1.15;
    const r = this.el.getBoundingClientRect();
    this.#zoomAt(r.width / 2, r.height / 2, factor);
    this.#requestRender();
  }

  #screenToWorld(sx, sy) {
    const r = this.el.getBoundingClientRect();
    const dx = sx - r.width / 2, dy = sy - r.height / 2;
    const cos = Math.cos(-this.view.rot), sin = Math.sin(-this.view.rot);
    const ux = (dx * cos - dy * sin) / this.view.scale;
    const uy = (dx * sin + dy * cos) / this.view.scale;
    return { px: this.view.cx + ux, py: this.view.cy + uy };
  }

  #worldToScreen(px, py) {
    // 批量重绘期间复用 #paintOverlay 读好的那一份（见那里的说明）
    const r = this._rect || this.el.getBoundingClientRect();
    const dx = px - this.view.cx, dy = py - this.view.cy;
    const cos = Math.cos(this.view.rot), sin = Math.sin(this.view.rot);
    return {
      x: (dx * cos - dy * sin) * this.view.scale + r.width / 2,
      y: (dx * sin + dy * cos) * this.view.scale + r.height / 2,
    };
  }

  #retarget(sx, sy, px, py) {
    const r = this.el.getBoundingClientRect();
    const nx = this.#worldToScreen(px, py);
    this.view.cx += (sx - nx.x) / this.view.scale;
    this.view.cy += (sy - nx.y) / this.view.scale;
    this.#renderTransform();
    this.#renderOverlay(); // 标记覆盖层必须随视图一起重算
  }

  // ------------------------------------------------------------------ Map
  /**
   * @param detail maps-dump 里的 detail
   * @param svgText SVG 底图文本（有 SVG 的图才有）
   * @param opts.tileDirs 本地已有的瓦片层 { 远端 tilePath: 'data/tiles 下的目录' }
   *                      （由主进程 listMaps 提供，无 SVG 的图才会用到）
   */
  async setMap(detail, svgText, opts = {}) {
    // 换图才抹标点：右键标点是世界坐标，留在另一张图上会指到莫名其妙的地方。
    // **首次加载（prevId 为空）绝不能抹** —— 窗口刚打开时主进程的状态推送往往比地图先到，
    // 抹掉之后没有谁会再推一次，表现就是「小地图关了再开，标点不见了，刷新一次才出现」；
    // F7 大地图（每次开窗都是新页面）同理，只是它加载快、撞上的概率低，所以"有时候"不显示。
    const prevId = this.detail && this.detail.id;
    this.detail = detail;
    this.proj = makeProjection(detail);
    this.px = mapPixelBounds(detail, this.proj);
    if (prevId && detail && prevId !== detail.id) {
      this.rightPin = null;
      this.rightPinKey = null; // 强制下一帧重建节点，别拿旧图的指纹当"没变"
    }
    // 无 SVG 的图走瓦片底图：只有本地确实下过瓦片才开，否则保持原来的"无底图"模式
    // 卫星图模式：即使有 SVG 也走瓦片（用户 2026-11-24 的"卫星图/抽象图"切换）。
    // 瓦片不存在时 buildTileLayers 返回 null，后面会自动退回 SVG，不会白屏。
    const wantTiles = !!detail.tilePath && (this.renderMode === 'tiles' || !svgText);
    this.tiles = wantTiles ? this.#buildTileLayers(detail, opts.tileDirs) : null;
    this.baseLayer = detail.svgLayer || (this.tiles ? this.tiles.baseKey : null);
    this.layers = (detail.layers || []).map((l) => ({
      name: l.name, svgLayer: l.svgLayer || l.name, extents: l.extents || [],
    }));
    // 楼层列表（顶栏下拉与自动楼层共用同一份，避免两处各拼一套 key 对不上）
    this.svgGroups = svgLayerGroups(svgText); // 底图里真实有的组（keep-with 叠加层、参考层靠它认）
    this.floors = this.#buildFloors();
    window.__viewDebug = {
      detailKey: detail.key,
      transform: detail.transform,
      rotation: detail.coordinateRotation,
      bounds: detail.bounds,
      px: this.px,
      svgLayer: detail.svgLayer,
      tiles: this.tiles ? {
        baseKey: this.tiles.baseKey,
        zoom: this.tiles.zoom,
        tileSize: this.tiles.tileSize,
        step: this.tiles.step,
        range: [this.tiles.x0, this.tiles.x1, this.tiles.y0, this.tiles.y1],
        dirs: this.tiles.layers.map((l) => l.dir),
      } : null,
    };
    // 构建底图
    this.worldG.innerHTML = '';
    this.baseSvg = null;
    this.rasterRoot = null;
    this.markerEls = [];
    this.markerCache = null;
    this.markerCounts = null;
    this.#resetOverlay();
    this.#buildBase(svgText);
    this.#buildOverlay();
    await this.loadIcons();
    // 切底图（卫星图 ↔ 抽象图）不能动视野：用户刚拖到的位置、当前倍率都原样保留，
    // 标记层随后按旧 cx/cy 重画，正好落在同一块地皮上（用户 2026-12-09：
    // 「切换卫星图与抽象图时，地图缩放与平移应一致，不要重新回到中心」）。
    // 换地图那条路不许带这个开关 —— 旧图坐标在新图上没有意义（见 map.js loadMapDetail）。
    const keepScales = { cx: this.view.cx, cy: this.view.cy, scale: this.view.scale };
    const r = this.el.getBoundingClientRect();
    const fitScale = Math.min(r.width / Math.max(this.px.width, 1), r.height / Math.max(this.px.height, 1)) * (this.mini ? 1 : 0.95);
    if (opts.keepView) {
      // 底图换了一张，但看着的还是同一块地方：中心与倍率一律照旧
      // 图标大小基准仍按新底图重算（卫星图和抽象图范围一样，但别赌这个）
      this.refScale = Math.max(fitScale, 0.02);
      this.view.cx = keepScales.cx;
      this.view.cy = keepScales.cy;
      this.view.scale = keepScales.scale;
    } else {
      // 视野中心回到新图中心（旧图坐标在新图上没有意义），缩放取**这张图自己**记住的倍率。
      // 图标大小基准 = 这张图"整图适配"的缩放比（每张图各自算，否则换到尺寸差很多的图时
      // view.scale / refScale 会突然差几十倍，图标直接炸开）
      this.refScale = Math.max(fitScale, 0.02);
      // 没有记录（第一次来这张图）就用"整图适配 × 2"= 视野只装地图的一半（用户要求）。
      this.view.cx = this.px.minX + this.px.width / 2;
      this.view.cy = this.px.minY + this.px.height / 2;
      const savedRaw = this.scaleStore ? this.scaleStore.get(detail.id) : null;
      // **记录要过合理性检查**（用户 2026-11-30：切到工厂只看到一个小方块）。
      // 记下的倍率如果比"整图适配的一半"还小，说明是坏值（容器没布局时存的、或者早期
      // 下限是 0.01 时滚出来的），直接丢弃 —— 否则这张图永远打不开，用户也不知道去哪清。
      const minSane = this.refScale * 0.4;
      const saved = savedRaw != null && savedRaw >= minSane ? savedRaw : null;
      const fallback = Math.min(60, Math.max(this.refScale * DEFAULT_ZOOM_FACTOR, 0.02));
      this.view.scale = saved != null ? saved : fallback;
      // 坏值顺手覆盖掉：不然每次切到这张图都要重新判断一遍，日志也一直刷"已忽略"
      if (savedRaw != null && saved == null) {
        try { this.scaleStore.set(detail.id, fallback); this._scaleSaved = fallback; } catch {}
      }
      this.#diag(`setMap ${detail.id} saved=${savedRaw} fallback=${fallback.toFixed(4)} use=${this.view.scale.toFixed(4)}`
        + `${savedRaw != null && saved == null ? `（记录 ${savedRaw} 低于 ${minSane.toFixed(4)}，已忽略）` : ''}`);
      this._scaleSaved = this.view.scale;
      // 这张图有用户记录 -> 本次会话不再让"定位自动缩放"改它（用户既然调过就按他的来）
      this.userZoomed = saved != null;
    }
    this.#renderTransform();
    this.#renderOverlay();
    this.#emitView();
    return this.px;
  }

  setSvgSize(w, h) { this.svgSize = { w, h }; }

  /**
   * 楼层清单（顶栏下拉用）。
   *  - SVG 底图：底图那一层 + 各 data-layer（见 svgFloors：keep-with 叠加层不单独占一项）
   *  - 瓦片底图：各瓦片层，同样按 orderFloors 排（地下/地堡顶到最上面，越往上越靠下；
   *    破冰船那种 16 层英文甲板名认不出序数，退回按高度从低到高）
   */
  #buildFloors() {
    if (!this.tiles) return svgFloors(this.baseLayer, this.layers, this.svgGroups);
    return orderFloors(this.tiles.layers.map((l) => ({ key: l.key, name: l.name, title: l.name, extents: l.extents })));
  }

  /**
   * 组装瓦片底图的层级清单（纯数据，不碰 DOM）。
   *
   * 只有"本地确实存在的层"才会进来（tileDirs 由主进程扫 data/tiles 得到），
   * 所以少下了一层也不会出现点开是空白的楼层选项。
   *
   * 基础层：detail.tilePath。有些图（破冰船）基础层的瓦片路径与 layers[0] 完全相同，
   * 那时就直接用 layers[0] 的名字当基础层，免得列表里出现两个一模一样的层。
   */
  #buildTileLayers(detail, tileDirs) {
    if (!tileDirs || !tileDirs[detail.tilePath]) return null;
    const geo = satelliteLayout(detail, this.proj);
    if (!geo) return null;
    const out = [];
    const add = (name, tilePath, extents, key) => {
      const dir = tileDirs[tilePath];
      if (!dir || out.some((l) => l.dir === dir)) return;
      out.push({ key: key || name, name: name || key, dir, extents: extents || [], g: null });
    };
    const dup = (detail.layers || []).find((l) => l.tilePath === detail.tilePath);
    if (dup) add(dup.name, dup.tilePath, dup.extents, dup.svgLayer || dup.name);
    else add('一层', detail.tilePath, [], detail.svgLayer);
    for (const l of detail.layers || []) {
      if (l.tilePath === detail.tilePath) continue;
      add(l.name, l.tilePath, l.extents, l.svgLayer || l.name);
    }
    if (!out.length) return null;
    return { ...geo, baseKey: out[0].key, layers: out };
  }

  #buildBase(svgText) {
    if (this.tiles) return this.#buildRasterBase();
    if (!svgText) return;
    try {
      const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
      const root = doc.documentElement;
      const vb = root.getAttribute('viewBox');
      if (vb) {
        const [a, b, c, d] = vb.trim().split(/\s+/).map(Number);
        this.setSvgSize(d - a, d - b);
        this.svg.setAttribute('viewBox', `0 0 ${d - a} ${d - b}`);
      }
      // 复制原始 SVG 并隐藏非当前层
      const clone = root.cloneNode(true);
      // 底图里塞了几百个 <title>（灯塔 398 个，根上那个就是「灯塔更新版底图 — Unity 场景结构校核」），
      // 浏览器会把它们当 tooltip：鼠标在地图上随便一划就弹一串说明，挡视线还莫名其妙。
      // 全部删掉 —— 这些是制图时的校核备注，对玩家没有用处。
      for (const t of clone.querySelectorAll('title')) t.remove();
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      clone.removeAttribute('width'); clone.removeAttribute('height');
      // SVG 铺到哪：按 svgBounds（SVG 自己声明的世界范围）算，不是 detail.bounds。
      // 以前所有图都拿 detail.bounds 的 bbox 铺，bounds 与 svgBounds 不一致的图（储备站
      // 的 z 范围 537 vs 546）整张抽象图就会缩放/偏移，边缘能差 4~5m；储备站还为此硬编码了
      // 「往南移 25m」。用户 2026-12-10 实测同一地物：抽象 173.5,-240.5 / 卫星 172.7,-245.0，
      // 按 svgBounds 摆放后两者重合，硬编码也一并删掉。
      const box = svgPlacementBox(this.detail, this.proj) || this.px;
      clone.setAttribute('x', box.minX);
      clone.setAttribute('y', box.minY);
      clone.setAttribute('width', box.width);
      clone.setAttribute('height', box.height);
      clone.setAttribute('preserveAspectRatio', 'none');
      this.baseSvg = clone;
      this.worldG.appendChild(clone);
      this.#applyFloor();
    } catch (e) {
      console.error('SVG import failed', e);
    }
  }

  #buildRasterBase() {
    this.rasterRoot = document.createElementNS(NS, 'g');
    this.rasterRoot.setAttribute('class', 'raster-base');
    this.worldG.appendChild(this.rasterRoot);
    this.#applyFloor();
  }

  /** 楼层切换：显示 data-layer===当前层 的组（以及 keep-with 它的叠加层） */
  setFloor(floor) {
    this.floor = floor;
    this.#applyFloor();
    this.#renderOverlay();
    this.#emitView();
  }

  #applyFloor() {
    if (this.tiles) return this.#applyRasterFloor();
    if (!this.baseSvg) return;
    const target = this.#resolveFloorLayer();
    // 候选组 = 带 data-layer 的组（多数图）+ 顶层 <g id>（海关 / 立交桥这类用 id 标层）。
    // 旧实现只扫 `g[data-layer]`，海关底图里只有 1 个（仓库内部叠加层），于是切楼层
    // 永远匹配不上、走"全显示"兜底 —— 画面一动不动（用户 2026-12-09）。
    // 两路都收，再用 dump 的层名白名单过一遍：Trees/Roads/Ground 这些装饰组不能当层开关。
    const seen = new Set();
    const cand = [];
    const collect = (g) => {
      if (!g || g.tagName !== 'g' || seen.has(g)) return;
      const name = g.getAttribute('data-layer') || g.getAttribute('id');
      if (!name) return;
      seen.add(g);
      cand.push({
        el: g,
        name,
        keepWith: g.getAttribute('data-keep-with-group') || '',
        hidden: /display\s*:\s*none/i.test(g.getAttribute('style') || ''),
      });
    };
    for (const g of Array.from(this.baseSvg.querySelectorAll('g[data-layer]'))) collect(g);
    for (const g of Array.from(this.baseSvg.children)) collect(g);
    const layerNames = [this.baseLayer, ...this.layers.map((l) => l.svgLayer || l.name)].filter(Boolean);
    const groups = floorSwitchGroups(cand, layerNames);
    const meta = new Map(groups.map((x) => [x.el, x]));
    const ghostOpacity = ghostBaseOpacity(this.detail && this.detail.key);
    let found = 0;
    for (const g of groups.map((x) => x.el)) {
      const { name: layer, keepWith } = meta.get(g);
      // 一层本身、以及 keep-with 跟一层的叠加层（海关仓库内部 / 储备站夹层）都算"地面"
      const isGround = layer === this.baseLayer || (!!keepWith && keepWith === this.baseLayer);
      if (layer === target || (!!keepWith && keepWith === target)) {
        showGroup(g);
        unghostGroup(g);
        if (layer === target) found++;
      } else if (ghostOpacity > 0 && isGround) {
        // 上楼之后一层不整块藏掉，压成很淡的影子（保留空间感，用户 2026-12-09）
        showGroup(g);
        ghostGroup(g, ghostOpacity);
      } else {
        g.setAttribute('display', 'none');
        unghostGroup(g);
      }
    }
    // 若该层无可切换组，则全部显示（兜底；作者参考层仍然不翻出来，淡影也一律还原）
    if (!found) {
      for (const g of groups.map((x) => x.el)) {
        if (meta.get(g).hidden) continue;
        showGroup(g);
        unghostGroup(g);
      }
    }
  }

  /**
   * 瓦片底图的楼层切换。
   * 与 SVG 不同，瓦片一层最多 64 张图：按需创建（切到哪层才建哪层的 <g>），
   * 建过就留着，下次切回来是瞬时的。
   */
  #applyRasterFloor() {
    if (!this.rasterRoot) return;
    const target = this.#resolveFloorLayer();
    const want = this.tiles.layers.find((l) => l.key === target) || this.tiles.layers[0];
    for (const l of this.tiles.layers) {
      if (l === want) {
        this.#ensureRasterLayer(l).setAttribute('display', 'block');
      } else if (l.g) {
        l.g.setAttribute('display', 'none');
      }
    }
  }

  #ensureRasterLayer(layer) {
    if (layer.g) return layer.g;
    const t = this.tiles;
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('data-layer', layer.key);
    for (let x = t.x0; x <= t.x1; x++) {
      for (let y = t.y0; y <= t.y1; y++) {
        const img = document.createElementNS(NS, 'image');
        img.setAttribute('href', `http://app.localhost/data/tiles/${layer.dir}/${t.zoom}/${x}/${y}.png`);
        img.setAttribute('x', String(x * t.step));
        img.setAttribute('y', String(y * t.step));
        img.setAttribute('width', String(t.step));
        img.setAttribute('height', String(t.step));
        img.setAttribute('preserveAspectRatio', 'none');
        img.setAttribute('data-tile', `${x}/${y}`);
        g.appendChild(img);
      }
    }
    this.rasterRoot.appendChild(g);
    layer.g = g;
    return g;
  }

  /** 解析当前应显示的楼层 svgLayer 名（算法在 pickFloorLayer，那边能单测） */
  #resolveFloorLayer() {
    return pickFloorLayer({
      floor: this.floor,
      baseLayer: this.baseLayer,
      layers: this.layers,
      player: this.player,
    });
  }

  /** 当前**实际显示**的楼层 key（floor==='auto' 时是按玩家高度算出来的那层） */
  resolvedFloorKey() {
    return this.#resolveFloorLayer();
  }

  /**
   * 点某个标记时该切到哪一层（用户 2026-12-09：「点击某个图标，就转换到该图标的楼层」）。
   * 依次认三种线索，取第一个能对上楼层清单的：
   * 1. `m.layer` —— 显式层名（破冰船那种手写映射，见 areaLayerNames）；
   * 2. `m.floor` —— 数据里的层号（散落点/玩偶点带，floorNoOf 把"二层"翻成 2）；
   * 3. `m.y` —— 按层高反查（和自动切层同一套 extents 判定）。
   * 都对不上就返回 null：宁可不跳，也不跳到错的层。
   * @returns {string|null} 楼层 key（view.setFloor 用的那个）
   */
  floorKeyForMarker(m) {
    if (!m) return null;
    const floors = (this.floors || []).filter((f) => f && f.key);
    if (!floors.length) return null;
    const matchName = (name) => {
      const hit = floors.find((f) => f.key === name || f.name === name);
      return hit ? hit.key : null;
    };
    for (const name of areaLayerNames(m)) {
      const key = matchName(name);
      if (key) return key;
    }
    const want = Number(m.floor);
    if (Number.isFinite(want)) {
      const hit = floors.find((f) => floorNoOf(f.name || f.key) === want);
      if (hit) return hit.key;
    }
    const y = Number(m.y);
    if (Number.isFinite(y) && Array.isArray(this.layers) && this.layers.length > 1) {
      const hit = floorAtPoint(this.layers, m.x, m.z, y);
      // 没命中任何一层 = 站在基础层（floorAtPoint 的语义，跟 tooltip 里写的楼层同一套）。
      // 这里必须回基础层：以前没命中就当"认不出"返回 null，于是**地面层的图标点不动**——
      // 用户 2026-12-10 报「跳到 2 楼后，点 1 楼图标跳不回去」。基础层的 key 在
      // floors[0] 里（svgFloors 建的），matchName 认得出。
      const key = matchName(hit ? hit.svgLayer : this.baseLayer);
      if (key) return key;
    }
    return null;
  }

  /**
   * 任务区域/刷新点该切到哪一层（用户 2026-12-10：「点击任务区域，也应该换到对应的楼层」）。
   * 任务数据里**没有**楼层字段，但每个 zone 都带竖直范围 top/bottom（全库 545 个 zone 都有）：
   * 1. 先按 z.y 落在哪层判（和自动切层、图标跳层同一套 floorAtPoint）；
   * 2. 点高度正好落在层与层的缝里时，改用 [bottom, top] 与各层高度区间重叠最多的那层
   *    （撤离点判层也是这套区间思路，区别是不取"最上层"而取"重叠最多"，因为任务区域
   *    往往贴着某一层的地板，取最上层会一站到楼上）；
   * 3. 都认不出返回 null —— 宁可不跳，也不跳到错的层。
   * @returns {string|null} 楼层 key（view.setFloor 用的那个）
   */
  floorKeyForZone(z) {
    if (!z) return null;
    const floors = (this.floors || []).filter((f) => f && f.key);
    if (!floors.length) return null;
    const matchName = (name) => {
      const hit = floors.find((f) => f.key === name || f.name === name);
      return hit ? hit.key : null;
    };
    const y = Number(z.y);
    if (Number.isFinite(y) && Array.isArray(this.layers) && this.layers.length > 1) {
      const hit = floorAtPoint(this.layers, z.x, z.z, y);
      // 储备站的「圆顶隧道」这类 extent 是一条 -10000~18 的通吃区间：地面上的任务点也会
      // 被它圈进去。点高离该层高度带太远（>2m）就别信这次命中，否则会把地面点切到地下层。
      if (hit && this.#layerHeightDistance(hit, y) <= 2) {
        const key = matchName(hit.svgLayer || hit.name);
        if (key) return key;
      }
    }
    let top = Number(z.top);
    let bot = Number(z.bottom);
    if (!Number.isFinite(top) || !Number.isFinite(bot)) return null;
    if (top < bot) [top, bot] = [bot, top];
    let best = null;
    let bestOverlap = 0;
    for (const l of this.layers || []) {
      let overlap = 0;
      for (const [lo, hi] of this.#layerHeightRanges(l)) {
        // 「-10000~18」这类通吃区间不参与重叠量比较：它会把楼顶的任务点也算成"和地下重叠"，
        // 于是点一下楼顶区域就切到地下层。真正的上下限靠窄区间（branch 1 已经能判）。
        if (lo <= -1000) continue;
        overlap += Math.max(0, Math.min(hi, top) - Math.max(lo, bot));
      }
      if (overlap > bestOverlap + 1e-6) {
        bestOverlap = overlap;
        best = l.svgLayer || l.name;
      }
    }
    return matchName(best) || matchName(this.baseLayer);
  }

  // ------------------------------------------------------------------ Players & markers
  setPlayer(pos, quat) {
    this.player = pos ? { x: pos.x, y: pos.y ?? pos.z ?? 0, z: pos.z } : null;
    // 注意：我们的 position 字段 {x, y=高度, z}
    if (this.player && pos) this.player.y = pos.y;
    this.heading = (pos && quat) ? headingAngle(this.detail, quat, this.proj) : null;
    // 走到某个标点附近就撤掉它；主窗口删完会通过 onRightPinChange 广播给雷达。
    this.#trimReachedRightPins();
    this.#renderOverlay();
    if (this.follow && this.player) this.#centerOnPlayer();
    if (this.onPlayerSettled) this.onPlayerSettled(this.player, this.heading);
  }

  /**
   * 清掉玩家点与轨迹（新一局开始 / 换图）。
   * 上一局的轨迹投到新图上会是一条横穿地图的假路线，必须在进图那一刻就抹掉。
   */
  clearPlayer() {
    this.player = null;
    this.heading = null;
    this.trail = [];
    this.nearestExfil = null; // 上一局的"最近撤离点"高亮也要撤掉
    this.#renderOverlay();
    if (this.onPlayerSettled) this.onPlayerSettled(null, null);
  }

  // ------------------------------------------------------------------ 手动标注
  /** 开/关标注模式：tool = pen|path|line|arrow|ellipse|rect|erase */
  setDrawMode(mode) {
    this.drawMode = mode
      ? { tool: mode.tool || 'pen', color: mode.color || '#f87171', width: clampAnnoWidth(mode.width) }
      : null;
    this._annoDraft = null;
    this._annoActive = false;
    if (this.drawMode) {
      this.measureMode = false;
      this.measurePoints = [];
      this.measurePending = false;
      // 进标注要关掉"定位跟随"，否则定位一到视野就跳走，画不成。
      // 但退出时必须还原（否则用户只是点了个工具，地图从此再也不自动居中）。
      if (this._followBeforeDraw == null) this._followBeforeDraw = this.follow;
      this.follow = false;
    } else if (this._followBeforeDraw != null) {
      this.follow = this._followBeforeDraw;
      this._followBeforeDraw = null;
    }
    this.el.classList.toggle('drawing', Boolean(this.drawMode));
    this.#renderOverlay();
    if (this.onDrawModeChange) this.onDrawModeChange(this.drawMode);
  }

  /** 换颜色/粗细（不退出标注模式） */
  setAnnoStyle(patch) {
    if (!this.drawMode) return;
    if (patch.color) this.drawMode.color = patch.color;
    if (patch.width != null) this.drawMode.width = clampAnnoWidth(patch.width);
  }

  /** 载入某张图的标注（世界坐标） */
  setAnnotations(list) {
    // 老数据可能没有 id（id 是房间联机时加的）：这里补上，之后就能同步/删除
    this.annos = (Array.isArray(list) ? list : []).map((s) => (s && s.id ? s : { ...s, id: makeAnnoId() }));
    this._annoDraft = null;
    this.#renderOverlay();
  }

  // ------------------------------------------------------------------ 房间成员
  /** 房间里的队友 [{id,nick,map,mapName,pos,at}]（只有同图且有定位的会画出来） */
  setPeers(list) {
    this.peers = Array.isArray(list) ? list : [];
    this.#renderOverlay();
  }

  /** 当前地图上**别人**画的标注（带 owner，用来按人开关） */
  setPeerAnnos(list) {
    this.peerAnnos = Array.isArray(list) ? list : [];
    this.#renderOverlay();
  }

  /** 点队友标记：把视野挪到他那儿（由 map.js 决定要不要顺便切图） */
  #peerClick(id) {
    if (!this.onPeerClick || !id) return;
    const peer = this.peers.find((p) => p.id === id);
    if (peer) this.onPeerClick(peer);
  }

  undoAnno() {
    if (!this.annos.length) return false;
    this.annos = this.annos.slice(0, -1);
    this.#renderOverlay();
    if (this.onAnnoChange) this.onAnnoChange(this.annos);
    return true;
  }

  clearAnnos() {
    if (!this.annos.length) return;
    this.annos = [];
    this.#renderOverlay();
    if (this.onAnnoChange) this.onAnnoChange(this.annos);
  }

  /** 结束"路径"工具当前这条折线（双击 / 回车） */
  finishPath() {
    this.#finishPath();
  }

  #finishPath() {
    const d = this._annoDraft;
    this._annoDraft = null;
    this._annoActive = false;
    if (d && d.pts.length >= 2) this.#commit(d);
    else this.#renderOverlay();
  }

  /** 画完一笔：入库 + 通知持久化 */
  #commit(stroke) {
    // 每笔都要有稳定 id：房间联机要靠它做增删同步与服务端 owner 校验
    const withId = stroke && stroke.id ? stroke : { ...stroke, id: makeAnnoId() };
    this.annos = [...this.annos, withId];
    this._annoDraft = null;
    this.#renderOverlay();
    if (this.onAnnoChange) this.onAnnoChange(this.annos);
  }

  /**
   * 公开版「屏幕像素 -> 世界坐标」，给工具栏的坐标值工具读鼠标位置用。
   * 和标注落笔走的是同一个 #clientToWorld，所以读出来的数和画出来的点严格一致。
   * @returns {{x:number,z:number}|null}
   */
  worldAtClient(clientX, clientY) {
    return this.#clientToWorld(clientX, clientY);
  }

  /** 屏幕坐标 -> 世界坐标 */
  #clientToWorld(clientX, clientY) {
    if (!this.proj) return null;
    const rect = this.el.getBoundingClientRect();
    const p = this.#screenToWorld(clientX - rect.left, clientY - rect.top);
    if (!p) return null;
    const w = this.proj.unproject(p.px, p.py);
    return w && Number.isFinite(w.x) && Number.isFinite(w.z) ? { x: w.x, z: w.z } : null;
  }

  #drawStart(e) {
    if (e.button !== 0 || !this.proj) return;
    const w = this.#clientToWorld(e.clientX, e.clientY);
    if (!w) return;
    this._annoDown = { x: e.clientX, y: e.clientY };
    const tool = this.drawMode.tool;
    if (tool === 'erase') {
      const idx = this.#annoHitAt(e.clientX, e.clientY);
      if (idx != null) {
        this.annos = this.annos.filter((_, i) => i !== idx);
        this.#renderOverlay();
        if (this.onAnnoChange) this.onAnnoChange(this.annos);
      }
      return;
    }
    this._annoActive = true;
    if (tool === 'path') {
      const d = this._annoDraft;
      if (d && d.kind === 'path') {
        // 第一次点击时尾巴是占位点（和首点相同），第二次点击顶掉它
        const p = d.pts;
        if (p.length === 2 && p[0].x === p[1].x && p[0].z === p[1].z) p[1] = w;
        else p.push(w);
      } else {
        this._annoDraft = { kind: 'path', color: this.drawMode.color, width: this.drawMode.width, pts: [w, w] };
      }
    } else {
      this._annoDraft = { kind: tool, color: this.drawMode.color, width: this.drawMode.width, pts: [w, w] };
    }
    this.#renderOverlay();
  }

  #drawMove(e) {
    if (!this._annoActive || !this._annoDraft) return;
    const w = this.#clientToWorld(e.clientX, e.clientY);
    if (!w) return;
    const d = this._annoDraft;
    if (d.kind === 'pen') d.pts.push(w);
    else if (d.kind === 'path') d.pts[d.pts.length - 1] = w;
    // 椭圆和矩形一样是"对角拖拽"：Shift 把包围盒补成正方形 = 正圆
    else if (d.kind === 'ellipse') d.pts[1] = e.shiftKey ? squareCorner(d.pts[0], w) : w;
    else d.pts[1] = w;
    this.#requestRender();
  }

  #drawEnd(e) {
    if (!this._annoActive) return;
    const d = this._annoDraft;
    this._annoActive = false;
    if (!d) return;
    if (d.kind === 'path') return; // 折线继续加段，等双击/回车
    // 椭圆：松手时还按着 Shift 也要补成正方形（覆盖"按住 Shift 后没再移动鼠标"）
    if (d.kind === 'ellipse' && e.shiftKey && d.pts.length >= 2) {
      d.pts[1] = squareCorner(d.pts[0], d.pts[1]);
    }
    const down = this._annoDown || { x: e.clientX, y: e.clientY };
    const moved = Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y);
    this._annoDown = null;
    if (moved < 4) { // 只是点了一下：不留痕迹
      this._annoDraft = null;
      this.#renderOverlay();
      return;
    }
    this.#commit(d);
  }

  /** 世界坐标 -> 屏幕点（含椭圆/矩形的采样展开） */
  #annoScreenPts(stroke) {
    const pts = stroke.pts || [];
    if (!pts.length) return [];
    let world = pts;
    if (stroke.kind === 'ellipse') {
      // 拖拽的两个对角点 = 外接矩形；椭圆内接其中（和 QQ 截图一样）
      const e = annoEllipseFromCorners(pts[0], pts[1] || pts[0]);
      world = [];
      for (let i = 0; i < 32; i++) {
        const a = (i / 32) * Math.PI * 2;
        world.push({ x: e.cx + Math.cos(a) * e.rx, z: e.cz + Math.sin(a) * e.rz });
      }
    } else if (stroke.kind === 'rect') {
      const a = pts[0];
      const b = pts[1] || pts[0];
      world = [{ x: a.x, z: a.z }, { x: b.x, z: a.z }, { x: b.x, z: b.z }, { x: a.x, z: b.z }];
    }
    const out = [];
    for (const p of world) {
      const pr = this.proj.project(p.x, p.z);
      out.push(this.#worldToScreen(pr.x, pr.y));
    }
    return out;
  }

  /** 橡皮：找出光标下最近的一笔（边界 10px 内，椭圆/矩形内部也算） */
  #annoHitAt(clientX, clientY) {
    const rect = this.el.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    let best = null;
    let bestD = 10;
    for (let i = this.annos.length - 1; i >= 0; i--) {
      const s = this.annos[i];
      const sp = this.#annoScreenPts(s);
      if (sp.length < 2) continue;
      const closed = s.kind === 'ellipse' || s.kind === 'rect';
      let d = polylineHitDistance(sp, x, y, closed);
      if (closed && pointInPolygon(sp, x, y)) d = 0;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }

  // ---------------------------------------------------------------- 队友（房间）
  /**
   * 画同房间的队友：圆底 + **昵称第一个字** + 朝向箭头，外加他最近一段轨迹（虚线）。
   *
   * "位置 / 轨迹 / 绘图"在图例里是**三个独立的开关**（`peer:pos:`/`peer:trail:`/`peer:anno:`），
   * 所以这里不能一个 continue 把人整个跳过 —— 关掉轨迹时他的点还要在，反之亦然。
   *
   * 位置是"他最后一次按 Print Screen 那一刻"的定位，不是实时的，所以：
   *   - 超过 2 分钟算旧（淡一点）、超过 10 分钟算很旧（更淡），标签里写清"多久以前"；
   *   - 还没定位过的人不画点，只在他的图例行里写"在别的图/还没定位"。
   */
  #renderPeers() {
    if (!this.overlaySvg) return;
    // 覆盖层被重建过（换图）时把两个层补回来
    if (!this.peerTrailLayer || !this.peerTrailLayer.isConnected) {
      this.peerTrailLayer = document.createElementNS(ns(), 'g');
      this.peerTrailLayer.setAttribute('class', 'peer-trail-layer');
      this.overlaySvg.insertBefore(this.peerTrailLayer, this.trailEl || null);
    }
    if (!this.peerLayer || !this.peerLayer.isConnected) {
      this.peerLayer = document.createElementNS(ns(), 'g');
      this.peerLayer.setAttribute('class', 'peer-layer');
      this.overlaySvg.insertBefore(this.peerLayer, this.playerEl || null);
    }
    this.peerLayer.innerHTML = '';
    this.peerTrailLayer.innerHTML = '';
    if (!this.proj || !this.peers.length) return;

    const now = Date.now();
    const trailFrag = document.createDocumentFragment();
    const frag = document.createDocumentFragment();
    const uiScale = Math.max(0.4, Math.min(3, this.markerScale || 1));
    const scaleFactor = this.mini ? 1 : Math.max(0.3, this.view.scale / (this.refScale || this.view.scale || 1));

    for (const peer of this.peers) {
      if (!peer || !peer.pos) continue;
      if (peer.pos.map && this.detail && peer.pos.map !== this.detail.id) continue; // 别的图不画
      const showPos = !this.#peerOff(peer.id, 'pos');
      const showTrail = !this.#peerOff(peer.id, 'trail');
      if (!showPos && !showTrail) continue;
      const color = peerColor(peer.id);
      const pr = this.proj.project(peer.pos.x, peer.pos.z);
      let s = this.#worldToScreen(pr.x, pr.y);
      const level = staleLevel(peer.at || peer.pos.ts, now);
      const dim = level === 'old' ? 0.4 : level === 'stale' ? 0.72 : 1;

      // 雷达是固定显示半径的圆：队友出了范围就按**同样的方位**贴到圆边上，
      // 否则标记直接跑到窗口外，等于"队友消失了"。
      let clamped = false;
      let bearing = 0;
      let radarR = 0;
      // 队友图标半径也用像素钳制（圆底半径约为普通图标的一半）
      const iconR = Math.max(this.markerMinSize / 2, Math.min(this.markerMaxSize / 2, (this.mini ? 10 : 14) * uiScale * scaleFactor));
      if (this.mini) {
        const rect = this.el.getBoundingClientRect();
        const cx = rect.width / 2;
        const cy = rect.height / 2;
        radarR = Math.max(20, Math.min(cx, cy) - iconR - 12); // 留出图标与朝外箭头的余量
        const c = clampToRadar(s.x, s.y, cx, cy, radarR);
        s = { x: c.x, y: c.y };
        clamped = c.clamped;
        bearing = c.bearing;
      }

      // 轨迹（虚线；只画能连成线的）
      const trail = Array.isArray(peer.pos.trail) ? peer.pos.trail : [];
      if (showTrail && trail.length >= 2) {
        const pts = trail.map((t) => {
          const q = this.proj.project(t.x, t.z);
          const s2 = this.#worldToScreen(q.x, q.y);
          return `${s2.x.toFixed(1)},${s2.y.toFixed(1)}`;
        }).join(' ');
        const line = document.createElementNS(ns(), 'polyline');
        line.setAttribute('points', pts);
        line.setAttribute('fill', 'none');
        line.setAttribute('stroke', color);
        line.setAttribute('stroke-width', String(this.mini ? 2 : 2.2));
        line.setAttribute('stroke-dasharray', '5 4');
        line.setAttribute('stroke-linejoin', 'round');
        line.setAttribute('opacity', String(0.45 * dim));
        line.setAttribute('class', 'peer-trail');
        trailFrag.appendChild(line);
      }
      if (!showPos) continue; // 只关了"位置"：轨迹已经画完了

      // 标记本体
      const r = clamped ? iconR * 0.82 : iconR; // 出范围的画小一点，一眼能看出"他在更外面"
      const g = document.createElementNS(ns(), 'g');
      g.setAttribute('class', clamped ? 'peer-mark off-range' : 'peer-mark');
      g.setAttribute('data-peer', peer.id);
      g.setAttribute('transform', `translate(${s.x} ${s.y})`);
      g.setAttribute('opacity', String(dim * (clamped ? 0.9 : 1)));
      if (clamped) {
        g.setAttribute('data-off-range', '1');
        g.setAttribute('data-bearing', String(Math.round(bearing)));
        g.setAttribute('data-radar-r', String(Math.round(radarR)));
      }

      const hdg = Number(peer.pos.hdg);
      if (Number.isFinite(hdg)) {
        const ang = headingScreenAngle(this.detail, hdg, this.proj);
        const tip = r + 11;
        const arrow = document.createElementNS(ns(), 'path');
        arrow.setAttribute('d', `M${tip} 0 L${r * 0.15} ${-r * 0.6} L${r * 0.15} ${r * 0.6} Z`);
        arrow.setAttribute('transform', `rotate(${ang})`);
        arrow.setAttribute('fill', color);
        arrow.setAttribute('stroke', '#0b0e13');
        arrow.setAttribute('stroke-width', '1');
        arrow.setAttribute('class', 'peer-arrow');
        g.appendChild(arrow);
      }

      // 出范围：在图标外侧再补一个朝外的小箭头，明确"他还在这个方向的外面"
      if (clamped) {
        const tip = r + 9;
        const chevron = document.createElementNS(ns(), 'path');
        chevron.setAttribute('d', `M${tip} 0 L${r + 2} ${-r * 0.5} L${r + 2} ${r * 0.5} Z`);
        chevron.setAttribute('transform', `rotate(${bearing})`);
        chevron.setAttribute('fill', color);
        chevron.setAttribute('opacity', '0.9');
        chevron.setAttribute('class', 'peer-offrange-chevron');
        g.appendChild(chevron);
      }

      const circle = document.createElementNS(ns(), 'circle');
      circle.setAttribute('r', String(r));
      circle.setAttribute('fill', 'rgba(9,12,18,0.85)');
      circle.setAttribute('stroke', color);
      circle.setAttribute('stroke-width', clamped ? '2' : '2.5');
      if (clamped) circle.setAttribute('stroke-dasharray', '4 3'); // 虚线 = 位置被钳到边缘了
      g.appendChild(circle);

      const text = document.createElementNS(ns(), 'text');
      text.setAttribute('text-anchor', 'middle');
      text.setAttribute('y', String(r * 0.42));
      text.setAttribute('font-size', String(r * 1.3));
      text.setAttribute('font-weight', '700');
      text.setAttribute('font-family', '"Microsoft YaHei", "Segoe UI", sans-serif');
      text.setAttribute('fill', color);
      text.textContent = peerInitial(peer.nick);
      g.appendChild(text);

      // 名字 + "多久以前"（雷达上不放，太挤；图例里「队友位置」关掉文字也不放）
      if (!this.mini && !this.#textOff(`peer:pos:${peer.id}`)) {
        const when = relTime(peer.at || peer.pos.ts, now);
        const caption = when ? `${peerLabel(peer, this.peers)} · ${when}` : peerLabel(peer, this.peers);
        g.appendChild(labelPill(shortText(caption, 16), r * 2, 11));
      }
      const dist = this.player ? Math.round(Math.hypot(peer.pos.x - this.player.x, peer.pos.z - this.player.z)) : null;
      const bits = [peerLabel(peer, this.peers), relTime(peer.at || peer.pos.ts, now) || '刚刚'];
      if (dist !== null) bits.push(`${dist} 米`);
      if (clamped) bits.push('在雷达范围外（箭头指方向）');
      bits.push('点一下跳到他那里');
      this.#tip(g, bits.join('｜'));
      frag.appendChild(g);
    }
    this.peerTrailLayer.appendChild(trailFrag);
    this.peerLayer.appendChild(frag);
  }

  #renderAnnos() {
    if (!this.overlaySvg) return;
    if (!this.annoLayer || !this.annoLayer.isConnected) {
      this.annoLayer = document.createElementNS(ns(), 'g');
      this.annoLayer.setAttribute('class', 'anno-layer');
      // 落点按层序找：直接 appendChild 会让标注跳到最上层，把玩家和任务点盖住
      this.overlaySvg.insertBefore(this.annoLayer, this.#nextLayer(this.peerTrailLayer, this.trailEl, this.markerLayer, this.questMarkLayer, this.peerLayer, this.playerEl));
    }
    this.annoLayer.innerHTML = '';
    if (!this.proj) return;
    const frag = document.createDocumentFragment();
    if (!this.#off('anno')) {
      for (const s of this.annos) frag.appendChild(this.#annoNode(s, false));
      if (this._annoDraft) frag.appendChild(this.#annoNode(this._annoDraft, true));
    }
    // 队友画的标注：颜色统一用"那个人的颜色"，这样一眼能看出是谁画的
    for (const s of this.peerAnnos) {
      if (!s || !s.owner || this.#peerOff(s.owner, 'anno')) continue;
      frag.appendChild(this.#annoNode({ ...s, color: peerColor(s.owner) }, false, 'peer-anno'));
    }
    this.annoLayer.appendChild(frag);
  }

  /** 一笔 -> SVG 节点（椭圆/矩形用多边形，其余用折线） */
  #annoNode(stroke, draft, cls) {
    const sp = this.#annoScreenPts(stroke);
    const closed = stroke.kind === 'ellipse' || stroke.kind === 'rect';
    const el = document.createElementNS(ns(), closed ? 'polygon' : 'polyline');
    el.setAttribute('points', sp.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' '));
    el.setAttribute('fill', closed ? stroke.color : 'none');
    if (closed) el.setAttribute('fill-opacity', '0.14');
    el.setAttribute('stroke', stroke.color);
    el.setAttribute('stroke-width', String(clampAnnoWidth(stroke.width)));
    el.setAttribute('stroke-linecap', 'round');
    el.setAttribute('stroke-linejoin', 'round');
    el.setAttribute('pointer-events', 'none');
    if (draft) el.setAttribute('stroke-dasharray', '6 4');
    el.setAttribute('class', draft ? 'anno-draft' : (cls || 'anno-item'));
    if (stroke.kind === 'arrow' && sp.length >= 2) {
      // 箭头：在末端补一个三角（屏幕坐标里算方向，缩放/旋转都对）
      const a = sp[sp.length - 2];
      const b = sp[sp.length - 1];
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      const len = 12 + clampAnnoWidth(stroke.width) * 1.5;
      const g = document.createElementNS(ns(), 'g');
      g.appendChild(el);
      const head = document.createElementNS(ns(), 'path');
      const p1 = `${b.x},${b.y}`;
      const p2 = `${b.x - Math.cos(ang - 0.4) * len},${b.y - Math.sin(ang - 0.4) * len}`;
      const p3 = `${b.x - Math.cos(ang + 0.4) * len},${b.y - Math.sin(ang + 0.4) * len}`;
      head.setAttribute('d', `M${p1} L${p2} L${p3} Z`);
      head.setAttribute('fill', stroke.color);
      head.setAttribute('pointer-events', 'none');
      g.appendChild(head);
      return g;
    }
    return el;
  }

  setTrail(trail) {
    this.trail = trail || [];
    this.#renderOverlay();
  }

  /**
   * 设置要画的任务区域。
   * items: [{ id, label, color, zones: [{x,z,top,bottom,outline:[[x,z],...]}], spots: [{x,z}],
   *           mine?: boolean,            // 我自己也勾了
   *           peers?: string[],          // 勾了这个任务的队友 id（合并显示：同一个任务只画一次）
   *           ownersText?: string }]     // "你 + 阿甘"（鼠标悬停时看是谁勾的）
   * 只传"当前地图"的部分，切图/换楼层由调用方重新算。
   */
  setQuests(items) {
    this.questItems = Array.isArray(items) ? items : [];
    // 队友勾选任务的图例项：每人一个开关（id = quest:peer:<peerId>）
    const byPeer = new Map();
    for (const it of this.questItems) {
      for (const pid of it.peers || []) {
        if (!pid) continue;
        const cur = byPeer.get(pid) || { id: pid, count: 0 };
        cur.count += 1;
        byPeer.set(pid, cur);
      }
    }
    this.questPeers = byPeer;
    this.#renderOverlay();
  }

  /**
   * 击杀区（图例「任务标记 > 击杀区」）。
   *
   * 2026-12-09 起"击杀区"从侧边栏的地图开关挪到了图例里，但**开关的真相仍是
   * `quest.ui.showKill`**（小地图也读它）：这里只做两件事 —— 让图例知道现在是开还是关、
   * 让图例显示"本图一共有几个击杀区"（关着的时候也要能数出来，否则用户不知道值不值得打开）。
   * @param {{on?:boolean, zones?:number, spots?:number}} info
   */
  setQuestKill(info) {
    const src = info && typeof info === 'object' ? info : {};
    this.questKill = {
      on: src.on === true,
      zones: Math.max(0, Number(src.zones) || 0),
      spots: Math.max(0, Number(src.spots) || 0),
    };
    // 刻意不在这里重画：调用方（syncQuestLayer）紧接着就 setQuests()，本身会触发一次渲染；
    // 这里只管"图例读得到的状态"，不含像素。
  }

  /**
   * 队友勾选的任务是否可见：自己勾的永远画；只被队友勾的看他那个开关。
   * 合并显示的前提就在这里 —— 同一个任务只画一次，只要还有一方可见就画。
   */
  #questVisible(item) {
    if (!item) return false;
    const peers = Array.isArray(item.peers) ? item.peers : [];
    if (!peers.length) return true;      // 只可能是"我勾的"（老调用方/自己勾的）
    if (item.mine) return true;
    return peers.some((id) => !this.#off(`quest:peer:${id}`));
  }

  /**
   * 注入"地图 id -> 中文名"字典（转移点文字要用：数据里 description 只写"前往"时靠它补地名）
   * @param {Map<string,string>} map
   */
  setMapNames(map) {
    this.mapNames = map instanceof Map ? map : null;
    this.#renderOverlay();
  }

  setQuestOpacity(opacity) {
    this.questOpacity = Math.max(0.05, Math.min(0.6, Number(opacity) || 0.25));
    this.#renderOverlay();
  }

  /** 某个图例开关是否被关掉（缺省 = 显示；"地图上出现什么，图例里就必须有什么"这条约束靠它统一） */
  #off(key) {
    // 室内地名是后加的分组，老存档里没有这个键：**跟着「地名」走**。
    // 否则 label:false 的老用户（默认就是关的）升级后会突然冒出一屏店名 —— 升级前后必须一模一样。
    if (key === 'labelUpper' && this.markerToggles && !('labelUpper' in this.markerToggles)) {
      return this.markerToggles.label === false;
    }
    // Boss 同理：2026-11-21 起从"一个总开关"拆成"每个 BOSS 一个"（boss:sanitar …）。
    // 老存档里只有 `boss` 这个键，关掉过它的用户升级后不能突然满图 Boss。
    if (String(key).startsWith('boss:') && this.markerToggles && !(key in this.markerToggles)) {
      return this.markerToggles.boss === false;
    }
    // 撤离点 2026-12-10 定稿只有三类：Scav / PMC / 合作。老存档里可能残留
    // `extract_both` 这个已经删掉的键（曾经短暂存在过一版「共用撤离点」），
    // 没人再读它，留着也无害 —— 别为它加兜底，那只会把「共用」这层语义又捡回来。
    return Boolean(this.markerToggles && this.markerToggles[key] === false);
  }

  /**
   * 这颗标记是不是被图例开关藏起来了（考虑 `alsoGroup` 这个"第二归属"）。
   *
   * 只有一种标记带 alsoGroup：双方**各自**都能走的撤离点。它们没有自己的图例行
   * （用户 2026-12-10：「不要『共用撤离点』，只分 scav pmc 合作」），一条标记挂 PMC 组、
   * 同时归 Scav 组管 —— 任一行还开着就得画，两行都关才藏；两个图例行的条数都算它
   * （用户 2026-12-10：「点开 pmc，scav 的也打开了，而且不算 pmc 的」）。
   * 判定口径和散落物资的 `looseMarkerVisible` 一样：**任一行开着就画**。
   */
  #hiddenByToggle(m) {
    if (!this.#off(m.group)) return false;
    const also = m.alsoGroup;
    return !also || this.#off(also);
  }

  /** 某个标记分组现在画不画（含上面那条"老存档跟着地名走"的兜底），给顶栏开关读状态用 */
  groupVisible(groupKey) {
    // 击杀区不是 markerToggles 里的键（真相是 quest.ui.showKill，见 setQuestKill），
    // 图例的勾选态/组头计数都走这里，所以单独返回。
    if (groupKey === 'quest:kill') return Boolean(this.questKill && this.questKill.on);
    return !this.#off(groupKey);
  }

  /**
   * 给元素挂悬停提示（SVG <title>）。**小地图上不挂** ——
   * 雷达是一块透明小窗，鼠标扫过就弹气泡，既挡地图又让人以为点错了；
   * 需要细节就点开主窗口。主窗口照常挂。
   */
  #tip(parent, text) {
    if (this.mini) return;
    parent.appendChild(titleNode(text));
  }

  /**
   * 这一笔标记的**文字**是否被它所属的图例大类关掉了（"只看图标、不要文字"）。
   *
   * 与 #off 是两个独立的轴：markerToggles 管"这一类还画不画"，labelToggles 只管"画不画字"。
   * 键是图例大类的 id（g-extract / g-loot …），标记身上带的是细分分组（extract_pmc / loot:safe），
   * 所以中间隔一层 legendGroupIdOf()。
   */
  #textOff(groupKey) {
    return labelToggleOff(this.labelToggles, groupKey);
  }

  /**
   * 某个队友的某一类内容（pos 位置 / trail 轨迹 / anno 绘图）是否被关掉。
   * 第二项 `peer:<id>` 是老的"按人一个开关"：老存档里勾掉过某人时，这里让三类一起关，
   * 免得升级后他突然全冒出来。
   */
  #peerOff(id, kind) {
    return this.#off(`peer:${kind}:${id}`) || this.#off(`peer:${id}`);
  }

  #renderQuests() {
    if (!this.overlaySvg) return;
    if (!this.questLayer || !this.questLayer.isConnected) {
      this.questLayer = document.createElementNS(ns(), 'g');
      this.questLayer.setAttribute('class', 'quest-layer');
      this.overlaySvg.insertBefore(this.questLayer, this.overlaySvg.firstChild);
    }
    if (!this.questMarkLayer || !this.questMarkLayer.isConnected) {
      this.questMarkLayer = document.createElementNS(ns(), 'g');
      this.questMarkLayer.setAttribute('class', 'quest-mark-layer');
      this.overlaySvg.insertBefore(this.questMarkLayer, this.#nextLayer(this.peerLayer, this.playerEl));
    }
    this.questLayer.innerHTML = '';
    // 这个层是"任务点"和"任务标记"共用的（都要求压在物资点之上），
    // 这里只清自己画的那两种，别把标记渲染刚放进去的 .map-marker 一起清了。
    this.questMarkLayer.querySelectorAll('.quest-dot, .quest-spot, .quest-name').forEach((o) => o.remove());
    const items = this.questItems || [];
    if (!this.proj || !items.length) return;
    const showZones = !this.#off('quest:zone');
    const showSpots = !this.#off('quest:spot');
    // 任务名称（用户 2026-11-26）：图标正下方的任务名。收集后统一画，方便做距离去重。
    // 任务名称跟随「任务标记」组头的 Aa 开关（用户 2026-11-26：别单独成项，做进 Aa 里）。
    // 默认显示：老存档里没有这个键也算开（只有明确关过才不写）。
    const showNames = !(this.labelToggles && this.labelToggles['g-quest'] === false);
    const namePts = [];
    const op = this.questOpacity;
    // 图例里「任务区域 / 任务物品刷新点」自己的 1x~4x 倍率：
    // 区域多边形保持真实范围，只放大正中心的圆角方块；刷新点圈按自己的倍率放大。
    const zoneScale = this.markerGroupScale('quest:zone');
    const spotScale = this.markerGroupScale('quest:spot');
    // 小地图上的任务标记尺寸调小：区域小框/刷新点圈在雷达上太大会盖住地图
    const questBox = (this.mini ? QUEST_BOX * 0.6 : QUEST_BOX) * zoneScale;
    const spotR = (this.mini ? 4 : 6.5) * spotScale;
    const py = this.player ? this.player.y : null;
    // 雷达：圆盘外的任务区域/刷新点不画（透明小窗最怕无谓的 DOM；主窗口 cullR=0，不裁）
    const cullR = this.#miniDiscRadius();
    const frag = document.createDocumentFragment();     // 区域面（留在最底层）
    const markFrag = document.createDocumentFragment(); // 地点小框 / 刷新点圈（压到物资点之上）
    // 任务标记统一用图例里那个橘色（#f59e0b）：区域 = 橘色半透明面 + 橘色边框，
    // 地点 = 橘色半透明小框，刷新点 = 橘色虚线圈 —— 跟图例 swatch 一模一样。
    // （以前每个任务按 id 分到一个颜色，地图上出现绿圆点/紫圆点，和图例对不上）
    for (const item of items) {
      if (!this.#questVisible(item)) continue;
      // 同一张图多个已勾选任务时，syncQuestLayer 会给 item.color；单个任务保持橙色。
      const color = item.color || QUEST_COLOR;
      // 鼠标悬停能看到"是谁勾选的"（自己 + 队友，合并显示时都列出来）
      const ownerTip = item.ownersText ? `（${item.ownersText} 勾选）` : '';
      for (const z of showZones ? item.zones || [] : []) {
        // 击杀区（shoot 目标）用红色，跟「任务区域」的橙色分开：图例里「击杀区」也是红的
        const zc = z.kill ? QUEST_KILL_COLOR : color;
        // 不在当前楼层的区域淡化（有定位时才有意义）——不隐藏，因为有些区域跨层
        const offFloor = py != null && z.top != null && z.bottom != null && (z.top < py - 1.5 || z.bottom > py + 1.5);
        const pc = this.proj.project(z.x, z.z);
        // 地点标记（小框）在圆盘内才画；区域另按"整块包围盒是否压到圆盘"判定
        let boxNear = cullR <= 0 || Math.hypot(pc.x - this.view.cx, pc.y - this.view.cy) <= cullR + questBox;
        if (z.outline && z.outline.length >= 3) {
          const pts = [];
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          // 区域多边形本身保持真实地理范围；1x~4x 只放大正中心那个圆角方块。
          for (const q of z.outline) {
            const pr = this.proj.project(q[0], q[1]);
            if (pr.x < minX) minX = pr.x;
            if (pr.x > maxX) maxX = pr.x;
            if (pr.y < minY) minY = pr.y;
            if (pr.y > maxY) maxY = pr.y;
            const s = this.#worldToScreen(pr.x, pr.y);
            pts.push(`${s.x.toFixed(1)},${s.y.toFixed(1)}`);
          }
          if (this.#boxNearCenter(minX, minY, maxX, maxY, cullR)) {
            const poly = document.createElementNS(ns(), 'polygon');
            poly.setAttribute('points', pts.join(' '));
            poly.setAttribute('fill', zc);
            poly.setAttribute('fill-opacity', String(offFloor ? op * 0.4 : op));
            poly.setAttribute('stroke', zc);
            poly.setAttribute('stroke-opacity', offFloor ? '0.35' : '0.95');
            poly.setAttribute('stroke-width', '1.8');
            if (offFloor) poly.setAttribute('stroke-dasharray', '4 4');
            poly.setAttribute('pointer-events', 'none'); // 大块区域不吃鼠标，地图照常拖动
            frag.appendChild(poly);
          } else {
            boxNear = false; // 整块区域都在圆盘外：小框也不用画了
          }
        }
        if (!boxNear) continue;
        const sc = this.#worldToScreen(pc.x, pc.y);
        // 地点标记 = 橘色半透明小框（可点，用来弹详情卡）
        const box = document.createElementNS(ns(), 'rect');
        box.setAttribute('x', String(sc.x - questBox / 2));
        box.setAttribute('y', String(sc.y - questBox / 2));
        box.setAttribute('width', String(questBox));
        box.setAttribute('height', String(questBox));
        box.setAttribute('rx', '2.5');
        box.setAttribute('fill', zc);
        box.setAttribute('fill-opacity', offFloor ? '0.14' : '0.3');
        box.setAttribute('stroke', zc);
        box.setAttribute('stroke-width', '1.8');
        if (offFloor) box.setAttribute('stroke-dasharray', '3 2');
        box.setAttribute('class', 'quest-dot');
        box.style.cursor = 'pointer';
        this.#tip(box, `${item.label || '任务'}${ownerTip} · 点击看详情`);
        box.addEventListener('click', (e) => {
          e.stopPropagation();
          if (this.onQuestClick) this.onQuestClick(item, z);
        });
        markFrag.appendChild(box);
        // 任务名称：先收集，循环完按距离去重再画（同一任务多个刷点挤在一起时只标最下面那个）
        if (showNames && item.label) namePts.push({ x: sc.x, y: sc.y, label: item.label });
      }
      for (const sp of showSpots ? item.spots || [] : []) {
        const spColor = sp.kill ? QUEST_KILL_COLOR : color;
        const pr = this.proj.project(sp.x, sp.z);
        if (cullR > 0 && Math.hypot(pr.x - this.view.cx, pr.y - this.view.cy) > cullR + questBox) continue;
        const s = this.#worldToScreen(pr.x, pr.y);
        // 刷新点 = 橘色虚线圈（和图例 swatch 同款，里面不再点实心小点）
        const c = document.createElementNS(ns(), 'circle');
        c.setAttribute('cx', String(s.x));
        c.setAttribute('cy', String(s.y));
        c.setAttribute('r', String(spotR));
        c.setAttribute('fill', spColor);
        // 用户 2026-11-15：透明度滑块要连刷新点一起管（原来这里写死 0.18）
        c.setAttribute('fill-opacity', String(op));
        c.setAttribute('stroke', spColor);
        c.setAttribute('stroke-width', '1.8');
        c.setAttribute('stroke-dasharray', '4 3');
        c.setAttribute('class', 'quest-spot');
        c.style.cursor = 'pointer';
        this.#tip(c, `${item.label || '任务'}${ownerTip} · 任务物品可能刷在这里（点击看详情）`);
        c.addEventListener('click', (e) => {
          e.stopPropagation();
          if (this.onQuestClick) this.onQuestClick(item, sp);
        });
        markFrag.appendChild(c);
        if (showNames && item.label) namePts.push({ x: s.x, y: s.y, label: item.label });
      }
    }
    // ---- 任务名称（用户 2026-11-26）----
    // 按 y 从大到小（**靠下的优先**）挑，跟已选点太近的跳过：
    // 同一任务的多个刷点挤成一坨时（工厂「妥善保管」那种），只给最下面那个图标标名称，
    // 否则几行字叠在一起什么都看不清。
    if (namePts.length) {
      const GAP = this.mini ? 20 : 30;      // 小于这个屏幕距离 = 挤在一起
      const picked = [];
      for (const p of namePts.slice().sort((a, b) => b.y - a.y)) {
        if (picked.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < GAP)) continue;
        picked.push(p);
      }
      for (const p of picked) {
        const t = document.createElementNS(ns(), 'text');
        t.setAttribute('x', String(p.x));
        t.setAttribute('y', String(p.y + (this.mini ? 11 : 16)));   // 图标正下方
        t.setAttribute('text-anchor', 'middle');
        t.setAttribute('class', 'quest-name');
        t.setAttribute('font-size', this.mini ? '9' : '11.5');
        t.setAttribute('fill', '#fde68a');
        // 描边 + paint-order：文字压在任务图标或深色地图上都看得清
        t.setAttribute('stroke', 'rgba(0,0,0,0.85)');
        t.setAttribute('stroke-width', this.mini ? '2' : '2.6');
        t.setAttribute('stroke-linejoin', 'round');
        t.setAttribute('paint-order', 'stroke');
        t.setAttribute('pointer-events', 'none');   // 不吃鼠标，地图照常拖
        // item.label 是「任务名 · 商人名」，这里只写任务名（商人名留在 tooltip 里）
        const label = String(p.label).split(' · ')[0];
        t.textContent = label.length > 14 ? label.slice(0, 13) + '…' : label;
        markFrag.appendChild(t);
      }
    }
    this.questLayer.appendChild(frag);
    this.questMarkLayer.appendChild(markFrag);
  }

  setMarkerToggles(toggles) {
    if (!this.markerToggles) {
      const defaults = {};
      for (const key of Object.keys(MARKER_GROUPS)) {
        // labelUpper 不进默认值：老存档没有这个键时要跟着「地名」走（见 #off 的兜底），
        // 先填个 true 就再也分不出"没设置过"和"用户打开的"了。
        if (key !== 'labelUpper') defaults[key] = true;
      }
      // 老配置里出生点还是一个整体开关（spawn）：拆成 PMC/Scav/共用之后，
      // 三个新键跟着它走 —— 否则"关着出生点"的用户升级后突然满屏都是点。
      if (toggles && Object.prototype.hasOwnProperty.call(toggles, 'spawn')) {
        const on = toggles.spawn !== false;
        for (const k of ['spawn_pmc', 'spawn_scav', 'spawn_all']) defaults[k] = on;
      }
      this.markerToggles = defaults;
    }
    this.markerToggles = { ...this.markerToggles, ...toggles };
    this.#renderOverlay();
  }

  /**
   * 图例大类 -> 是否在**地图与雷达上写文字**（图例组头那个 "Aa" 开关）。
   *
   * 与 setMarkerToggles 一样是"增量合并"：只传变了的大类。默认（没这个键）全部写字。
   * 主窗口写完配置后由主进程广播，雷达读同一份 —— 两个窗口永远一致。
   */
  setLabelToggles(toggles) {
    this.labelToggles = { ...(this.labelToggles || {}), ...(toggles || {}) };
    this.#renderOverlay();
  }

  /**
   * 目标物品（用户 2026-12-09：「可以在图例处，搜索选择自己正在寻找的物品，
   * 然后以一种特别的图标把所有刷新该物品的地点标记出来」）。
   * 入参 `[{id,name,on}]`：on === false 的那件只是图例行被取消勾选，点位不画；
   * 名字给图例/悬浮提示用，图标直接走 `http://app.localhost/data/item-icons/<id>-icon.webp`。
   */
  setWantedItems(list) {
    const next = (Array.isArray(list) ? list : [])
      .filter((it) => it && it.id)
      .map((it) => ({ id: String(it.id), name: String(it.name || ''), on: it.on !== false }));
    const sig = JSON.stringify(next);
    if (sig === this.wantedSig) return;
    this.wantedSig = sig;
    this.wantedItems = next;
    this.#renderOverlay();
  }

  /** 老配置只有单件：当成只有一项的清单 */
  setWantedItem(item) {
    this.setWantedItems(item && item.id ? [item] : []);
  }

  /** 当前勾着的目标物品 */
  wantedItemsOn() {
    return (this.wantedItems || []).filter((w) => w && w.id && w.on !== false);
  }

  /**
   * 能刷出目标物品的点位（散落点 + 玩偶刷点 —— 玩偶点本来就是散落点的一个子集）。
   * 这个查询**不看图例开关**：散落物资整类关掉了，目标高亮照样要画。
   * itemId 只算那一件；不传 = 所有勾着的物品的并集。
   */
  wantedMarkers(itemId) {
    const items = itemId
      ? (this.wantedItems || []).filter((w) => w && w.id === itemId)
      : this.wantedItemsOn();
    if (!items.length) return [];
    if (!this.markerCache) this.markerCache = this.#buildMarkers();
    const ids = new Set(items.map((w) => w.id));
    return (this.markerCache || []).filter((m) => {
      if (!m || !Number.isFinite(m.x) || !Number.isFinite(m.z)) return false;
      const pool = (m.loose && m.loose.items) || (m.doll && m.doll.items) || [];
      return pool.some((it) => it && ids.has(it.id));
    });
  }

  /** 这个点位上能刷出哪些"目标物品"（按 wantedItems 的顺序） */
  wantedItemsAt(m) {
    if (!m) return [];
    const pool = (m.loose && m.loose.items) || (m.doll && m.doll.items) || [];
    const ids = new Set(pool.filter(Boolean).map((it) => it.id));
    return this.wantedItemsOn().filter((w) => ids.has(w.id));
  }

  /**
   * 图标尺寸的"缩放系数"：随地图缩放 + 用户"标记大小"设置变，雷达窗额外 ×2（窗口小）。
   * 抽出来是为了让普通标记和目标物品高亮用**同一个**系数 —— 高亮那颗是它的 1.5 倍，
   * 两处各算一遍迟早会漂。
   */
  #markerScaleFactor() {
    const ref = this.refScale || this.view.scale;
    const uiScale = Math.max(0.4, Math.min(3, this.markerScale || 1));
    return (this.mini
      ? Math.max(0.1, this.view.scale / (ref || 1)) * 2
      : Math.max(0.3, this.view.scale / (ref || 1))) * uiScale;
  }

  /**
   * 这颗标记的图标当前该画多大（屏幕像素）。
   *
   * 原来这段内联在 `#paintOverlayInner()` 的循环里，目标物品高亮要"跟它一样大再乘 1.5"
   * 只能复制一份公式 —— 复制两份就等着哪天改一处忘另一处。抽成方法后两边共用。
   *
   * @param {object} m 标记
   * @param {number} sf `#markerScaleFactor()` 的结果（循环里算一次，别逐点算）
   */
  #iconSizeFor(m, sf) {
    // 钥匙卡（lock）和玩偶刷点（doll）要画得更大、并且跟着缩放变大（用户 2026-12-08）。
    // 原来上限被 markerMaxSize 卡死，放大到一定程度就不动了 —— 这两类给更高上限。
    const bigGroup = m.group === 'lock' || m.group === 'doll';
    const baseSize = isBossGroup(m.group) ? 30
      : bigGroup ? (m.group === 'lock' ? 38 : 34)
        : (m.group.startsWith('loot:') ? 22 : 26);
    // 图标像素级钳制：跟随缩放，但限制在 [markerMinSize, markerMaxSize] 区间，
    // 避免缩小看不见、放大挡完地图。
    const rawSize = baseSize * (this.mini ? 1.12 : 1) * sf;
    // 这一类自己的倍率（图例里那颗「Nx」按钮），和全局"标记大小"是乘法关系。
    // 散落物资的图例行键是 loose:<类型名>，标记挂在粗分组 loose 上，
    // 所以这里不能直接取 m.group —— 否则点了 0.5x/2x 永远查不到值、看着"不起效"。
    // 玩偶刷新点现在图例行和标记都是 `doll`（同一行），#dollScale 直接读它。
    const gScale = m.group === 'doll' ? this.#dollScale(m)
      : m.group === 'loose' ? this.#looseScale(m)
        : this.markerGroupScale(m.group);
    const clampMax = this.markerMaxSize * (bigGroup ? 2.2 : 1);
    // 用户 2026-12-09：钥匙锁/娃娃刷点"大了一圈"，缩到 0.5（钳制之后再乘，
    // 保证是这两类真·小一半，而不是被 markerMinSize 托住）。
    const bigShrink = bigGroup ? 0.5 : 1;
    return Math.max(this.markerMinSize, Math.min(clampMax, rawSize)) * gScale * bigShrink;
  }

  /**
   * 目标物品高亮层：每个"可能刷出"的点位叠一颗虚线光圈 + **散落物资图标**。
   *
   * 光圈用固定屏幕像素（不跟 view.scale 缩），放大缩小都保持同样显眼 ——
   * 这一层的目的是"一眼扫到"，不是等比还原地图。
   *
   * **2026-12-09 用户改口径**：「假如我搜索 axel 鹦鹉雕像，那么，就只把对应的散落物资图标展示，
   * 并且画圈标记，而不是显示物品图标」。
   * 原来这里并排画的是目标物品的缩略图（一个点位刷 3 件就挤 3 张 22px 的图，还会跟底下
   * 那颗散落物资标记的图标叠在一起）—— 一堆小图挤在圈里，反而看不出"这儿是个散落点"。
   * 现在统一只画**这个点位自己的散落物资图标**，物品名放到悬浮提示和点击后的信息卡里。
   */
  #renderWantedMarks() {
    // **雷达窗也要画**（用户 2026-12-09：「小地图也看不到」）。原来这里直接 `this.mini` 早退，
    // 等于搜索功能在雷达上完全不存在 —— 而雷达才是局内真正一直开着的那块屏。
    // 雷达上只画圆盘内的（整图几百个点全建 DOM 会让透明小窗掉帧/发白，见 #visibleMarkers）。
    if (!this.markerLayer) return;
    this.markerLayer.querySelectorAll('.wanted-mark').forEach((o) => o.remove());
    const items = this.wantedItemsOn();
    if (!items.length || !this.proj) return;
    const byMarker = new Map();
    for (const w of items) {
      for (const m of this.wantedMarkers(w.id)) {
        const arr = byMarker.get(m) || [];
        if (!arr.some((x) => x.id === w.id)) arr.push(w);
        byMarker.set(m, arr);
      }
    }
    if (!byMarker.size) return;
    const cullR = this.mini ? this.#miniDiscRadius() : 0;
    const sf = this.#markerScaleFactor();
    const frag = document.createDocumentFragment();
    for (const [m, ws] of byMarker) {
      const pr = this.proj.project(m.x, m.z);
      if (cullR > 0 && Math.hypot(pr.x - this.view.cx, pr.y - this.view.cy) > cullR) continue;
      const s = this.#worldToScreen(pr.x, pr.y);
      const g = document.createElementNS(ns(), 'g');
      g.setAttribute('class', 'wanted-mark');
      // data-wanted 留着（一件物品可能对应多个点位，反过来靠它查也方便）
      g.setAttribute('data-wanted', ws.map((w) => w.id).join(' '));
      g.setAttribute('transform', `translate(${s.x} ${s.y})`);
      // 图标 = **这个点位普通散落物资图标的 1.5 倍**（用户 2026-12-09：「图标太大了，
      // 放到跟其他散落物资的两倍就好」→ 紧接着「1.5 倍吧」）。
      // 关键是跟着散落物资自己的尺寸走，而不是写死像素 —— 写死就会出现
      // "缩小时显得特别大、放大时反而比旁边那颗还小"。
      const px = Math.max(10, this.#iconSizeFor(m, sf) * WANTED_ICON_SCALE);
      // 光圈跟着图标走：半个图标 + 5px 余量；一个点位能刷多件目标物品时再各放 9px
      // （不再用"并排几张图"表达，但"这里能刷好几件"这个信息不能丢）。
      const R = px / 2 + 5 + (ws.length - 1) * 9;
      const halo = document.createElementNS(ns(), 'circle');
      halo.setAttribute('r', String(R));
      halo.setAttribute('fill', 'rgba(251, 191, 36, 0.16)');
      halo.setAttribute('stroke', '#fbbf24');
      halo.setAttribute('stroke-width', this.mini ? '2.4' : '2');
      halo.setAttribute('stroke-dasharray', '5 4');
      halo.setAttribute('class', 'wanted-halo');
      g.appendChild(halo);
      // 圈里只放这个点位自己的图标（散落物资 / 玩偶刷点），不再放物品缩略图。
      const icon = this.#iconFor(m);
      if (icon) {
        const img = document.createElementNS(ns(), 'image');
        img.setAttribute('href', this.#iconSrc(icon));
        img.setAttribute('x', String(-px / 2));
        img.setAttribute('y', String(-px / 2));
        img.setAttribute('width', String(px));
        img.setAttribute('height', String(px));
        img.setAttribute('preserveAspectRatio', 'xMidYMid meet');
        img.setAttribute('class', 'wanted-icon');
        g.appendChild(img);
      }
      this.#tip(g, `目标物品：${ws.map((w) => w.name).join(' / ')} · 这个点位可能刷出它`);
      g.addEventListener('click', (e) => {
        if (this.measureMode) { this.#mapClick(e.clientX, e.clientY); return; }
        e.stopPropagation();
        this.onMarkerClick && this.onMarkerClick(m);
      });
      frag.appendChild(g);
    }
    this.markerLayer.appendChild(frag);
  }

  /** 当前图例全部组 id（含动态物资组与赛季文件组），供"全部/无"使用 */
  allGroupIds() {
    return this.getLegend().flatMap((group) => (group.items || []).map((it) => it.id));
  }

  setShowAllHeights(v) {
    // 老开关（"表层显示全部标记"）现在只是 offFloorStyle 的两种极端取值：
    // 开 = 不按楼层过滤，关 = 其它楼层直接隐藏（中间那档"虚线淡显"由下拉框设置）
    this.setOffFloorStyle(v === false ? 'hide' : 'all');
  }

  /**
   * 其它楼层的标记怎么处理：
   *   'all'   全部显示（默认，等于老版"表层显示全部标记"打开）
   *   'ghost' 虚线淡显 —— 看得到"那儿有个保险箱"，但不至于以为是本层
   *   'hide'  隐藏（等于老版"表层显示全部标记"关闭）
   */
  setOffFloorStyle(v) {
    const style = v === 'ghost' || v === 'hide' ? v : 'all';
    if (style === this.offFloorStyle) return;
    this.offFloorStyle = style;
    this.showAllHeights = style === 'all';
    this.#renderOverlay();
  }

  setMapOpacity(v) {
    if (this.svg) this.svg.style.opacity = String(v);
  }

  /** 图标素材清单（data/icons/manifest.json） */
  async loadIcons() {
    try {
      const m = await (await fetch('http://app.localhost/data/icons/manifest.json')).json();
      this.iconSet = new Set(Object.keys(m.files || {}));
    } catch {
      this.iconSet = new Set();
    }
  }

  /** 标记 -> 图标文件名（无则 null） */
  /**
   * 图标地址解析：`data/icons` 那套给的是文件名（key.png），物品缩略图给的是
   * `http://app.localhost/` 绝对地址。绘制前统一在这里补前缀，调用方不用关心来源。
   */
  #iconSrc(f) {
    const s = String(f || '');
    return /^http:\/\/app.localhost\//.test(s) ? s : 'http://app.localhost/data/icons/' + s;
  }

  #iconFor(m) {
    // 轮机舱钥匙卡（用户 2026-12-09）：它是一"物品"，直接用这张卡自己的物品缩略图
    // （`item-icons/<keyId>-icon.webp`），不再跟普通钥匙锁共用粉点 key.png ——
    // 图例和地图上一眼就能认出是哪张卡。返回值可能是绝对地址，见 #iconSrc。
    const mg = String((m && m.group) || '');
    if (mg.startsWith('manual:key')) {
      const kid = String((m && m.keyId) || mg.slice('manual:key:'.length) || '');
      if (kid) return `http://app.localhost/data/item-icons/${encodeURIComponent(kid)}-icon.webp`;
    }
    if (mg === 'keyspawn') {
      // 钥匙刷新点（用户 2026-12-09）：用那把钥匙自己的物品缩略图，
      // 一眼能看出"这儿刷的是哪把钥匙"。没有 keyId 才退回 key.png。
      const kid2 = String((m && m.keyId) || '');
      if (kid2) return `http://app.localhost/data/item-icons/${encodeURIComponent(kid2)}-icon.webp`;
      return this.iconSet && this.iconSet.has('key') ? 'key.png' : null;
    }
    if (!this.iconSet) return null;
    const has = (k) => this.iconSet.has(k);
    // 双走撤离点（main group + alsoGroup）：图标在绘制层画**两颗重叠的单色图**
    // （Scav 橙 + PMC 绿），这里返回主组单色作为兜底（高亮层/图例等只画一颗的场景）。
    // 用户 2026-12-10 终局：不用双色合成图，要两颗图标叠着看。
    if (m.group === 'extract_pmc' && has('extract_pmc')) return 'extract_pmc.png';
    if (m.group === 'extract_scav' && has('extract_scav')) return 'extract_scav.png';
    if (m.group === 'extract_shared' && has('extract_shared')) return 'extract_shared.png';
    if (m.group === 'transit' && has('extract_transit')) return 'extract_transit.png';
    if (isBossGroup(m.group)) {
      const boss = String(m.boss || '');
      if (boss && has('boss_' + boss)) return 'boss_' + boss + '.png';
      return has('spawn_boss') ? 'spawn_boss.png' : null;
    }
    if (m.group === 'lock') return has('key') ? 'key.png' : has('lock') ? 'lock.png' : null;
    if (m.group === 'doll') return has('doll') ? 'doll.webp' : null;
    if (m.group === 'switch') return has('switch') ? 'switch.png' : null;
    if (m.group === 'hazard') return has('hazard') ? 'hazard.png' : null;
    if (m.group === 'sniperScav') return has('spawn_sniper_scav') ? 'spawn_sniper_scav.png' : null;
    if (m.group === 'weapon') return has('stationarygun') ? 'stationarygun.png' : null;
    if (m.group === 'btrStop') return has('btr_stop') ? 'btr_stop.png' : has('switch') ? 'switch.png' : null;
    if (m.group === 'spawn_pmc') {
      return has('spawn_pmc') ? 'spawn_pmc.png' : (has('spawn_bot_pmc') ? 'spawn_bot_pmc.png' : null);
    }
    if (m.group === 'spawn_scav') return has('spawn_scav') ? 'spawn_scav.png' : null;
    // 共用（上游 sides=["all"]）：用"bot 士兵"那张 —— 没有专门的 all 素材，
    // 但绝不能和 PMC 用同一张，否则两类又糊在一起了
    if (m.group === 'spawn_all') {
      return has('spawn_bot_pmc') ? 'spawn_bot_pmc.png' : (has('spawn_pmc') ? 'spawn_pmc.png' : null);
    }
    if (m.group === 'spawn') {   // 旧键（万一还有别处 push）
      if (m.sides === 'scav' && has('spawn_scav')) return 'spawn_scav.png';
      if (has('spawn_pmc')) return 'spawn_pmc.png';
      if (has('spawn_bot_pmc')) return 'spawn_bot_pmc.png';
      return null;
    }
    if (m.group === 'loose:high') return has('loose_loot_high') ? 'loose_loot_high.png' : null;
    if (m.group === 'loose') return has('loose_loot_favorite') ? 'loose_loot_favorite.png' : null;
    if (m.group.startsWith('loot:')) {
      let name = m.group.slice(5).toLowerCase().replace(/\s+/g, '-');
      const alias = {
        'bank-safe': 'safe', 'bank-cash-register': 'cash-register', 'dead-civilian': 'dead-scav',
        'pmc-body': 'dead-scav', 'lab-technician-body': 'dead-scav', 'scav-body': 'dead-scav',
        'cash-register-tar2-2': 'cash-register', 'shturmans-stash': 'weapon-box',
        'medical-supply-crate': 'crate', 'ration-supply-crate': 'crate',
        'technical-supply-crate': 'crate', 'wooden-ammo-box': 'wooden-ammo-box',
      };
      name = alias[name] || name;
      const key = 'container_' + name;
      if (has(key)) return key + '.png';
      return has('container_crate') ? 'container_crate.png' : null;
    }
    return null;
  }

  /** 图例项用哪张 SVG/PNG（与地图上的标记同一套图标；没有素材的返回 null，由调用方退化成圆点） */
  #legendIcon(key) {
    if (!this.iconSet) return null;
    const has = (k) => this.iconSet.has(k);
    switch (key) {
      case 'extract_pmc': return has('extract_pmc') ? 'extract_pmc.png' : null;
      case 'extract_scav': return has('extract_scav') ? 'extract_scav.png' : null;
      case 'extract_shared': return has('extract_shared') ? 'extract_shared.png' : null;
      case 'transit': return has('extract_transit') ? 'extract_transit.png' : null;
      case 'boss': return has('spawn_boss') ? 'spawn_boss.png' : null;
      case 'spawn_pmc': return has('spawn_pmc') ? 'spawn_pmc.png' : (has('spawn_bot_pmc') ? 'spawn_bot_pmc.png' : null);
      case 'spawn_scav': return has('spawn_scav') ? 'spawn_scav.png' : null;
      case 'spawn_all': return has('spawn_bot_pmc') ? 'spawn_bot_pmc.png' : (has('spawn_pmc') ? 'spawn_pmc.png' : null);
      case 'spawn': return has('spawn_pmc') ? 'spawn_pmc.png' : (has('spawn_scav') ? 'spawn_scav.png' : null);
      case 'lock': return has('key') ? 'key.png' : (has('lock') ? 'lock.png' : null);
      case 'doll': return has('doll') ? 'doll.webp' : null;
      case 'switch': return has('switch') ? 'switch.png' : null;
      case 'hazard': return has('hazard') ? 'hazard.png' : null;
      case 'sniperScav': return has('spawn_sniper_scav') ? 'spawn_sniper_scav.png' : null;
      case 'weapon': return has('stationarygun') ? 'stationarygun.png' : null;
      case 'btrStop': return has('btr_stop') ? 'btr_stop.png' : (has('switch') ? 'switch.png' : null);
      case 'loose': return has('loose_loot_favorite') ? 'loose_loot_favorite.png' : null;
      case 'loose:high': return has('loose_loot_high') ? 'loose_loot_high.png' : null;
      default:
        // 单个 BOSS 的分组没有静态表项，统一用通用 BOSS 图标兜底
        if (String(key).startsWith('boss:')) return has('spawn_boss') ? 'spawn_boss.png' : null;
        if (key.startsWith('loot:')) return this.#lootIcon(key.slice(5));
        return null; // 地名等没有图标的组
    }
  }

  /** 物资箱类型 -> 图标名（别名表与地图标记一致） */
  #lootIcon(rawName) {
    if (!this.iconSet) return null;
    const has = (k) => this.iconSet.has(k);
    let name = String(rawName).toLowerCase().replace(/\s+/g, '-');
    const alias = {
      'bank-safe': 'safe', 'bank-cash-register': 'cash-register', 'dead-civilian': 'dead-scav',
      'pmc-body': 'dead-scav', 'lab-technician-body': 'dead-scav', 'scav-body': 'dead-scav',
      'cash-register-tar2-2': 'cash-register', 'shturmans-stash': 'weapon-box',
      'medical-supply-crate': 'crate', 'ration-supply-crate': 'crate',
      'technical-supply-crate': 'crate', 'wooden-ammo-box': 'wooden-ammo-box',
    };
    name = alias[name] || name;
    const key = 'container_' + name;
    if (has(key)) return key + '.png';
    return has('container_crate') ? 'container_crate.png' : null;
  }

  /** 是否显示名称标签（相对参考缩放判定，随缩放大小时标尺变化） */
  /** 玩偶刷新点标签：所有点刷同一批玩偶，直接写站点给的名字（不再按种类筛） */
  #dollLabel(m) {
    const items = (m && m.doll && m.doll.items) || [];
    const names = items.map((it) => it && it.name).filter(Boolean);
    return names.length ? `玩偶: ${names.slice(0, 3).join('、')}${names.length > 3 ? ' 等' : ''}` : (m.shortLabel || m.label);
  }

  #labelVisible(m) {
    if (this.mini) return false;
    if (this.#textOff(m.group)) return false; // 图例里把这一大类的文字关掉了 -> 只留图标
    // BOSS 刷新范围是面，不写字：一个 BOSS 可能有好几片，每片一行字会压在图上
    if (isBossAreaGroup(m.group)) return false;
    // BOSS 的同一个 zone 有多个出生槽，只有第一个写字，其余只画点
    if (m.labelMuted) return false;
    if (m.group === 'loose' || m.group === 'loose:high' || isLabelGroup(m.group) || m.group.startsWith('spawn')) return false;
    const always = ['extract_pmc', 'extract_scav', 'extract_shared', 'transit'];
    if (always.includes(m.group) || isBossGroup(m.group)) return true;
    // BTR 站点始终显示中文名（站点名字本身就是导航信息）
    if (m.group === 'btrStop') return true;
    // 物资/锁/开关/危险/武器等：放大到参考缩放的 0.6 倍后显示标签，避免密集区域重叠
    const ref = this.refScale || this.view.scale;
    return this.view.scale >= ref * 0.6;
  }

  /**
   * 小地图里给哪些标记显示名称：只标注关键目标（撤离点/Boss/赛季文件/BTR/转移点），
   * 且数量少时才标，否则圆盘会糊成一团。
   * 超过上限时按"重要度 + 离圆心距离"取最近的若干个——不再"全都不标"（见 pickMiniLabeled）。
   */
  #miniLabelSet(markers) {
    const set = pickMiniLabeled(markers);
    if (!this.labelToggles) return set;
    // 图例大类里关掉文字的：雷达上这一类的药丸也不写（雷达只给关键目标写名字）
    return new Set([...set].filter((m) => !this.#textOff(m && m.group)));
  }

  setViewMode({ follow, rotate }) {
    if (follow !== undefined) {
      this.follow = follow;
      // 标注模式里点「定位自动居中」：以用户这次点的为准，退出标注时还原到它
      if (this.drawMode && this._followBeforeDraw != null) this._followBeforeDraw = follow;
    }
    if (rotate !== undefined) this.rotate = rotate;
    if (this.follow && this.player) this.#centerOnPlayer();
    // 只切换"固定地图方向 / 随朝向旋转"时也要立刻按新角度重画，
    // 否则（自动居中关着、或在标注模式里）要等下一次定位才看得出来
    else if (rotate !== undefined) this.#applyRotation();
  }

  /** 当前该用的旋转角：随朝向旋转 -> 把朝向转到屏幕上方；否则固定 0（正北朝上） */
  #targetRotation() {
    return this.rotate && this.heading ? (this.heading.screenAngleDeg + 90) * Math.PI / 180 : 0;
  }

  /** 只按新模式更新旋转角并重画（不动视野中心） */
  #applyRotation() {
    this.view.rot = this.#targetRotation();
    this.#renderTransform();
    this.#renderOverlay();
    this.#emitView();
  }

  #centerOnPlayer() {
    if (!this.player || !this.proj) return;
    const p = this.proj.project(this.player.x, this.player.z);
    this.view.cx = p.x;
    this.view.cy = p.y;
    this.#applyRotation();
  }

  // ------------------------------------------------------------------ Render
  #renderTransform() {
    const r = this.el.getBoundingClientRect();
    this.svg.setAttribute('viewBox', `0 0 ${r.width || 100} ${r.height || 100}`);
    const t = `translate(${r.width / 2} ${r.height / 2}) rotate(${(this.view.rot * 180) / Math.PI}) scale(${this.view.scale}) translate(${-this.view.cx} ${-this.view.cy})`;
    this.worldG.setAttribute('transform', t);
  }

  /** 补层落点：层序里第一个已经挂上的节点（null = 追加到末尾，等价于最上层） */
  #nextLayer(...cands) {
    for (const el of cands) if (el && el.isConnected) return el;
    return null;
  }

  #buildOverlay() {
    const ns = 'http://www.w3.org/2000/svg';
    this.overlaySvg.innerHTML = '';
    // 任务区域必须在最底层：轨迹、玩家、标记都要压在它上面
    this.questLayer = document.createElementNS(ns, 'g');
    this.questLayer.setAttribute('class', 'quest-layer');
    this.overlaySvg.appendChild(this.questLayer);
    // 手动标注压在任务区域之上、玩家/轨迹之下
    this.annoLayer = document.createElementNS(ns, 'g');
    this.annoLayer.setAttribute('class', 'anno-layer');
    this.overlaySvg.appendChild(this.annoLayer);
    // 队友轨迹：压在自己的轨迹下面（自己的路线最显眼）
    this.peerTrailLayer = document.createElementNS(ns, 'g');
    this.peerTrailLayer.setAttribute('class', 'peer-trail-layer');
    this.overlaySvg.appendChild(this.peerTrailLayer);
    this.trailEl = document.createElementNS(ns, 'polyline');
    this.trailEl.setAttribute('fill', 'none');
    this.trailEl.setAttribute('stroke', '#22d3ee');
    this.trailEl.setAttribute('stroke-width', '2');
    this.trailEl.setAttribute('opacity', '0.7');
    this.overlaySvg.appendChild(this.trailEl);
    // 图例标记（物资点/撤离点/威胁/地名…）：轨迹之上、任务点与玩家之下
    this.markerLayer = document.createElementNS(ns, 'g');
    this.markerLayer.setAttribute('class', 'marker-layer');
    this.overlaySvg.appendChild(this.markerLayer);
    // 任务地点/刷新点：压在物资点之上，箱子再密也不挡住任务
    this.questMarkLayer = document.createElementNS(ns, 'g');
    this.questMarkLayer.setAttribute('class', 'quest-mark-layer');
    this.overlaySvg.appendChild(this.questMarkLayer);
    // 队友标记在玩家箭头之下、任务点之上
    this.peerLayer = document.createElementNS(ns, 'g');
    this.peerLayer.setAttribute('class', 'peer-layer');
    this.overlaySvg.appendChild(this.peerLayer);
    this.playerEl = document.createElementNS(ns, 'g');
    this.playerEl.setAttribute('class', 'player-layer');
    this.overlaySvg.appendChild(this.playerEl);
  }

  /**
   * 请求重绘覆盖层 —— **合并到下一帧**（用户点名要优化的第 10 条）。
   *
   * 一次定位会连着触发 setPlayer / setTrail / setNearestExfil / setViewport / setQuestOpacity…
   * 每个 setter 都直接调这里，于是同一帧里把上千个标记节点拆建 4~5 遍。现在改成脏标记 +
   * requestAnimationFrame：一帧最多真画一次，39 个调用点全部自动受益，调用方不用改。
   *
   * **setTimeout 兜底**：Chromium 对不可见/后台窗口会把 rAF 暂停或节流到 1fps，
   * 而雷达窗口平时就是 hide 状态、验收脚本还会用 CDP 改视口尺寸 —— 只靠 rAF 会出现
   * "状态改了但覆盖层一直不重画"（实测：改窗口大小后玩家标记停在上一个中心）。
   * 60ms 内 rAF 没跑就用定时器补一次，两者只画一次（先到的那个会取消另一个）。
   */
  #renderOverlay() {
    // 雷达不走合帧：它窗口小、只画圆盘里几十个节点，重绘本来就便宜；而它是
    // setFocusable(false) 的后台小窗，Chromium 会把它的 rAF 节流到 1fps
    // （实测：任务区域/标注在雷达上要等一秒才出现，验收直接判 0 个）。
    if (this.mini) { this.#renderOverlayNow(); return; }
    if (this._overlayRaf || this._overlayTimer) return;
    const run = () => this.#renderOverlayNow();
    this._overlayRaf = requestAnimationFrame(run);
    this._overlayTimer = setTimeout(run, 60);
  }

  /** 立刻重画（取消挂起的合帧请求），给"不能等下一帧"的场合用：尺寸变化、导出前 */
  #renderOverlayNow() {
    if (this._overlayRaf) { cancelAnimationFrame(this._overlayRaf); this._overlayRaf = 0; }
    if (this._overlayTimer) { clearTimeout(this._overlayTimer); this._overlayTimer = 0; }
    this.#paintOverlay();
  }

  /** 真正的覆盖层重绘（只由 #renderOverlay 的 rAF 调一次） */
  #paintOverlay() {
    if (!this.detail) return;
    // 视口尺寸只读一次：原来 #worldToScreen 每次都 getBoundingClientRect()，
    // 而它在一个 2000 次的循环里被调用 —— 等于每帧 2000 次强制布局读取。
    this._rect = this.el.getBoundingClientRect();
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : 0;
    try {
      this.#paintOverlayInner();
    } finally {
      this._rect = null;
      // 慢帧留个证据：用户报"卡"的时候，光看 [lag] 只知道卡了多久，不知道卡在哪一层。
      // 超过 200ms 才记，且 3 秒内只记一次（拖拽时会连发，别把日志刷爆）。
      if (t0) {
        const cost = performance.now() - t0;
        if (cost > 200 && Date.now() - (this._slowPaintAt || 0) > 3000) {
          this._slowPaintAt = Date.now();
          this.#diag(`慢帧 ${Math.round(cost)}ms（标记 ${(this.markerCache || []).length} 个，任务 ${(this.questItems || []).length} 个）`);
        }
      }
    }
  }

  #paintOverlayInner() {
    this.#renderQuests();
    this.#renderAnnos();
    this.#renderPeers();
    // 玩家
    if (this.playerEl) {
      if (this.player && this.proj && !this.#off('player')) {
        const p = this.proj.project(this.player.x, this.player.z);
        const s = this.#worldToScreen(p.x, p.y);
        // 玩家箭头也跟随缩放，同样用像素钳制（箭头约普通图标的一半大小）
        const pScale = this.mini ? 1 : Math.max(0.3, this.view.scale / (this.refScale || this.view.scale || 1));
        // 上下限也跟着倍率放大，否则放大后会被 markerMaxSize 的钳制吃掉、改了等于没改
        const size = Math.max(
          this.markerMinSize * 0.6 * PLAYER_ARROW_SCALE,
          Math.min(
            this.markerMaxSize * 0.7 * PLAYER_ARROW_SCALE,
            (this.mini ? 6 : 18) * pScale * PLAYER_ARROW_SCALE,
          ),
        );
        const rot = this.heading ? this.heading.screenAngleDeg : 0;
        this.playerEl.innerHTML = `
          <g transform="translate(${s.x} ${s.y})">
            <circle r="${size * 0.7}" fill="rgba(34,211,238,0.25)" class="player-pulse"></circle>
            <g transform="rotate(${rot})">
              <path d="M${size} 0 L${-size * 0.6} ${-size * 0.6} L${-size * 0.3} 0 L${-size * 0.6} ${size * 0.6} Z"
                    fill="#22d3ee" stroke="#0b0e13" stroke-width="1.5"></path>
            </g>
          </g>`;
        // 轨迹
        const pts = this.trail.map((t) => {
          const q = this.proj.project(t.x, t.z);
          const s2 = this.#worldToScreen(q.x, q.y);
          return `${s2.x},${s2.y}`;
        });
        this.trailEl.setAttribute('points', this.#off('trail') ? '' : pts.join(' '));
        this.trailEl.setAttribute('stroke-width', String(this.mini ? 3 : Math.max(2, 2.5 / this.view.scale * 2)));
        this.trailEl.setAttribute('opacity', this.#off('trail') ? '0' : '0.7');
      } else {
        // 没有玩家（新一局还没定位 / 刚清空）：连同轨迹一起抹掉，别留上一局的残影
        this.playerEl.innerHTML = '';
        this.trailEl.setAttribute('points', '');
      }
    }
    // 标记（图标 + 中文名标签，复刻原站样式）
    const markers = this.#visibleMarkers();
    // 分两个层收：普通标记进 markerLayer，任务点进 questMarkLayer（层序见 #overlayLayerSpecs）。
    // 任务点必须压在物资点之上，否则箱子图标一密就把任务地点盖掉了。
    if (!this.markerLayer || !this.markerLayer.isConnected) {
      this.markerLayer = document.createElementNS(ns(), 'g');
      this.markerLayer.setAttribute('class', 'marker-layer');
      this.overlaySvg.insertBefore(this.markerLayer, this.#nextLayer(this.questMarkLayer, this.peerLayer, this.playerEl));
    }
    if (!this.questMarkLayer || !this.questMarkLayer.isConnected) {
      this.questMarkLayer = document.createElementNS(ns(), 'g');
      this.questMarkLayer.setAttribute('class', 'quest-mark-layer');
      this.overlaySvg.insertBefore(this.questMarkLayer, this.#nextLayer(this.peerLayer, this.playerEl));
    }
    const frag = document.createDocumentFragment();      // 图例标记
    const questFrag = document.createDocumentFragment(); // 任务点（压在上面）
    this.markerEls = [];
    // 标记大小（复刻原站逻辑：屏幕尺寸恒定≈24px/文字12px，乘以用户"标记大小"设置，
    // 并随缩放轻微增长；下限保证整图视图仍可辨识）。
    // 公式挪进 #markerScaleFactor()：目标物品高亮那颗图标要"和散落物资一样大再乘 1.5"，
    // 两处各写一遍迟早会漂（见 #iconSizeFor）。
    const sf = this.#markerScaleFactor();
    const miniLabeled = this.mini ? this.#miniLabelSet(markers) : null;
    for (const m of markers) {
      // "地名"没有图标、标记本身就是那行字：关掉它的文字就没什么可画的了（图例里对它只给
      // "整类隐藏"的提示，不给 Aa 开关；这里兜住手改配置 / 雷达直接画文字两条路）。
      if (isLabelGroup(m.group) && this.#textOff(m.group)) continue;
      const px = this.proj.project(m.x, m.z);
      const s = this.#worldToScreen(px.x, px.y);
      // **视口裁剪**（用户点名要优化的第 9 条）：屏幕外 100px 以外的**物资点**不建节点。
      // 街区这类大图有 2000+ 个标记，其中绝大多数是 `loot:*`（箱子/抽屉/刷新点），
      // 整图视图下真正能看到的通常只有一两百个；原来每帧都把它们全建成
      // <g>+<image>+<text>，光节点创建就够掉帧了。
      //
      // 只裁 loot：撤离点（带 outline，轮廓可能中心在屏幕外但边还在屏内）、地名、
      // 任务点、锁、Boss、开关这些数量少（几十个），而且外部逻辑会按 `m._el` 找它们
      // （验收脚本点钥匙图标就是走这条）—— 裁掉会让它们"看不见也点不着"。
      if (!m.outline && String(m.group || '').startsWith('loot:')) {
        const rw = this._rect ? this._rect.width : 0;
        const rh = this._rect ? this._rect.height : 0;
        if (rw && rh && (s.x < -100 || s.y < -100 || s.x > rw + 100 || s.y > rh + 100)) continue;
      }
      const el = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      el.setAttribute('transform', `translate(${s.x} ${s.y})`);
      // 撤离点区域轮廓
      if (m.outline && m.group.startsWith('extract')) {
        const pts = m.outline.map((q) => {
          const pr = this.proj.project(q.x, q.z);
          const so = this.#worldToScreen(pr.x, pr.y);
          return `${so.x},${so.y}`;
        }).join(' ');
        const poly = document.createElementNS(ns(), 'polygon');
        poly.setAttribute('points', pts);
        poly.setAttribute('fill', m.color);
        poly.setAttribute('fill-opacity', '0.12');
        poly.setAttribute('stroke', m.color);
        poly.setAttribute('stroke-width', this.mini ? '1' : String(1.5 / this.view.scale));
        poly.setAttribute('transform', `translate(${-s.x} ${-s.y})`);
        el.appendChild(poly);
      }
      // BOSS 刷新范围（面状）：**按 BOSS 上色**，同色填充 + 虚线描边。
      //
      // 第一版统一用淡灰（0.16），用户当天就退回来了：「太淡了，而且 boss 没区分」。
      // 一图好几个 BOSS 全糊成一样的灰块，等于没画。现在用这个 BOSS 在图例里的颜色，
      // 面和它的图标/图例是同一个色，一眼能对上；填充抬到 0.28，既能看出是"一片区域"，
      // 又不至于把底图的水泥地/草地糊死。
      const isBossArea = Array.isArray(m.polygon) && m.polygon.length >= 3;
      if (isBossArea) {
        const pts = m.polygon.map((q) => {
          const pr = this.proj.project(q.x, q.z);
          const so = this.#worldToScreen(pr.x, pr.y);
          return `${so.x},${so.y}`;
        }).join(' ');
        // 统一浅色（用户 2026-12-08：「不以颜色为区分」），只靠粗虚线框标出"这一片"
        const areaColor = BOSS_AREA_STROKE;
        // 层数一致 → 描边不透明；不在这一层 → 整体压暗
        const sameFloor = !m.offFloor;
        const poly = document.createElementNS(ns(), 'polygon');
        poly.setAttribute('points', pts);
        poly.setAttribute('fill', BOSS_AREA_FILL);
        poly.setAttribute('fill-opacity', sameFloor ? '1' : BOSS_AREA_FILL_OFF_FLOOR_OPACITY);
        poly.setAttribute('stroke', areaColor);
        poly.setAttribute('stroke-opacity', sameFloor ? '1' : BOSS_AREA_OFF_FLOOR_OPACITY);
        // 屏幕像素宽度（**不除 scale**）：参考图里那个框不管缩放多少都是这么粗。
        // 虚线节拍也跟着屏幕像素走，否则放大后线粗了、间隔没变，看着像实线。
        poly.setAttribute('stroke-width', String(this.mini ? BOSS_AREA_STROKE_PX * 0.6 : BOSS_AREA_STROKE_PX));
        poly.setAttribute('stroke-dasharray', this.mini ? '16 10' : BOSS_AREA_DASH);
        poly.setAttribute('stroke-linejoin', 'round');
        poly.setAttribute('transform', `translate(${-s.x} ${-s.y})`);
        poly.setAttribute('class', 'boss-area');
        el.appendChild(poly);
        // 面中心放这只 BOSS 的图标（参考图就是这样：框里一个 BOSS 头）。
        // 颜色已经不区分了，图标才是"这一片归谁"的主要线索；没有图标素材时退回写名字。
        const areaIcon = this.#bossAreaIcon(m);
        if (!this.mini && areaIcon) {
          const iconPx = Math.max(18, Math.min(this.markerMaxSize, 30 * sf));
          const img = document.createElementNS(ns(), 'image');
          img.setAttribute('href', 'http://app.localhost/data/icons/' + areaIcon);
          img.setAttribute('x', String(-iconPx / 2));
          img.setAttribute('y', String(-iconPx / 2));
          img.setAttribute('width', String(iconPx));
          img.setAttribute('height', String(iconPx));
          img.setAttribute('preserveAspectRatio', 'xMidYMid meet');
          img.setAttribute('opacity', sameFloor ? '1' : '0.45');
          img.setAttribute('class', 'boss-area-icon');
          el.appendChild(img);
        } else if (!this.mini && m.shortLabel && !this.#textOff(m.group)) {
          const fsArea = Math.max(10, Math.min(20, 12 * sf));
          const t = document.createElementNS(ns(), 'text');
          t.setAttribute('x', '0');
          t.setAttribute('y', '0');
          t.setAttribute('text-anchor', 'middle');
          t.setAttribute('dominant-baseline', 'middle');
          t.setAttribute('font-size', String(fsArea));
          t.setAttribute('font-weight', '600');
          t.setAttribute('font-family', '"Microsoft YaHei", "Segoe UI", sans-serif');
          t.setAttribute('fill', areaColor);
          t.setAttribute('stroke', 'rgba(11, 14, 19, 0.85)');
          t.setAttribute('stroke-width', String(Math.max(2, fsArea * 0.22)));
          t.setAttribute('stroke-linejoin', 'round');
          t.setAttribute('paint-order', 'stroke');
          t.setAttribute('opacity', sameFloor ? '0.95' : '0.35');
          t.setAttribute('class', 'boss-area-label');
          t.textContent = m.shortLabel;
          el.appendChild(t);
        }
      }
      // 图标 + 标签（复刻原站：图标 24px 级 / 文字 12px 级，随"标记大小"设置与缩放微调）
      const icon = this.#iconFor(m);
      // 尺寸公式见 #iconSizeFor（目标物品高亮复用同一份，再乘 WANTED_ICON_SCALE）
      const iconSize = this.#iconSizeFor(m, sf);
      // 所有标记一律只画图标本体——不加任何底盘/圆形背景（主窗口与雷达一致）
      const label = this.mini
        ? (miniLabeled && miniLabeled.has(m) ? shortText(m.shortLabel || m.label, 8) : null)
        : (this.#labelVisible(m) ? (m.group === 'doll' ? this.#dollLabel(m) : (m.shortLabel || m.label)) : null);
      // 文字标签也做像素钳制，随图标一起缩放但不失控
      const rawFs = (this.mini ? 10 : 12) * sf * (this.markerLabelScale || 1);
      const fs = Math.max(this.markerMinSize * 0.55, Math.min(this.markerMaxSize * 0.6, rawFs));
      if (isBossArea) {
        // 面在上面已经画完：不再叠图标，也不在重心写文字（见上面的注释）
      } else if (icon) {
        // 双走撤离点（PMC 和 Scav 都能走，如工厂 3号门）：画**两颗重叠的单色图标**
        // —— Scav 橙在左、PMC 绿在右，各缩到 0.72 倍并左右错开。用户 2026-12-10 终局：
        // 试过双色合成图和"只换主组颜色"，两边都不满意，两颗叠着最直观。
        // 只在主窗口画（雷达太小，叠两颗糊成一团，仍用主组单色）。
        const dualExtract = !this.mini && m.alsoGroup
          && (m.group === 'extract_scav' || m.group === 'extract_pmc');
        if (dualExtract && this.iconSet && this.iconSet.has('extract_scav') && this.iconSet.has('extract_pmc')) {
          const half = iconSize * 0.72;
          const dx = iconSize * 0.26;
          const left = document.createElementNS(ns(), 'image');
          left.setAttribute('href', this.#iconSrc('extract_scav.png'));
          left.setAttribute('x', String(-half / 2 - dx));
          left.setAttribute('y', String(-half / 2));
          left.setAttribute('width', String(half));
          left.setAttribute('height', String(half));
          left.setAttribute('preserveAspectRatio', 'xMidYMid meet');
          const right = document.createElementNS(ns(), 'image');
          right.setAttribute('href', this.#iconSrc('extract_pmc.png'));
          right.setAttribute('x', String(-half / 2 + dx));
          right.setAttribute('y', String(-half / 2));
          right.setAttribute('width', String(half));
          right.setAttribute('height', String(half));
          right.setAttribute('preserveAspectRatio', 'xMidYMid meet');
          el.appendChild(left);
          el.appendChild(right);
        } else {
          const img = document.createElementNS(ns(), 'image');
          img.setAttribute('href', this.#iconSrc(icon));
          img.setAttribute('x', String(-iconSize / 2));
          img.setAttribute('y', String(-iconSize / 2));
          img.setAttribute('width', String(iconSize));
          img.setAttribute('height', String(iconSize));
          img.setAttribute('preserveAspectRatio', 'xMidYMid meet');
          // 钥匙刷新点用的是 data/item-icons 里的物品缩略图，个别钥匙没图会裂开 ——
          // 退回 data/icons/key.png，别在地图上留一个空白（用户 2026-12-09）。
          if (m.group === 'keyspawn') {
            img.addEventListener('error', () => {
              if (img.getAttribute('href') === 'http://app.localhost/data/icons/key.png') return;
              img.setAttribute('href', 'http://app.localhost/data/icons/key.png');
            });
          }
          el.appendChild(img);
        }
        if (label) el.appendChild(labelPill(label, iconSize, fs));
        // 最近撤离点高亮圈
        if (this.nearestExfil && m === this.nearestExfil) {
          const ring = document.createElementNS(ns(), 'circle');
          ring.setAttribute('r', String(iconSize / 2 + 5));
          ring.setAttribute('fill', 'none');
          ring.setAttribute('stroke', '#fef08a');
          ring.setAttribute('stroke-width', '2');
          ring.setAttribute('class', 'exfil-ring');
          el.appendChild(ring);
        }
      } else if (isLabelGroup(m.group)) {
        // 地名（户外 / 室内）：白色内色 + 深色外框（paint-order: stroke = 先描边再填充，
        // 描边不会侵蚀字形，笔画交界处平滑），大小随缩放与"地名文字大小"设置
        const text = document.createElementNS(ns(), 'text');
        const fsLabel = mapLabelFontSize(sf, this.labelScale, this.mini, { min: this.markerMinSize, max: this.markerMaxSize })
          * this.markerGroupScale(m.group);
        const style = mapLabelStyle(fsLabel);
        text.setAttribute('x', '0');
        text.setAttribute('y', '-2');
        text.setAttribute('text-anchor', 'middle');
        text.setAttribute('font-size', String(fsLabel));
        text.setAttribute('font-weight', '600');
        text.setAttribute('font-family', '"Microsoft YaHei", "Segoe UI", sans-serif');
        text.setAttribute('fill', style.fill);
        text.setAttribute('stroke', style.stroke);
        text.setAttribute('stroke-width', String(style.strokeWidth));
        text.setAttribute('stroke-linejoin', 'round');
        text.setAttribute('stroke-linecap', 'round');
        text.setAttribute('paint-order', 'stroke');
        text.setAttribute('opacity', '0.98');
        text.textContent = m.label;
        el.appendChild(text);
      } else {
        const rad = this.mini ? 5 : Math.max(2.5, 6 / this.view.scale);
        const dot = document.createElementNS(ns(), 'circle');
        dot.setAttribute('r', String(rad));
        dot.setAttribute('fill', m.color);
        dot.setAttribute('stroke', '#0b0e13');
        dot.setAttribute('stroke-width', this.mini ? '2' : '1.2');
        el.appendChild(dot);
      }
      // 不在当前楼层：整块淡下去 + 一圈虚线（"这儿有个箱子，但不在你这一层"）。
      // 地名不加圈：它是文字，套个虚线圈看着像被框住的重点。
      if (m.offFloor && !isBossAreaGroup(m.group)) {
        el.setAttribute('opacity', '0.42');
        if (!isLabelGroup(m.group)) {
          const ring = document.createElementNS(ns(), 'circle');
          ring.setAttribute('r', String(iconSize / 2 + 3));
          ring.setAttribute('fill', 'none');
          // 中性灰，不跟标记颜色走 —— 橙黄系分组（箱子/锁/开关/Scav 撤离点）画成
          // 橙色虚线圈会和任务标记撞脸（见 OFF_FLOOR_RING_COLOR 的注释）
          ring.setAttribute('stroke', OFF_FLOOR_RING_COLOR);
          ring.setAttribute('stroke-width', this.mini ? '1.2' : String(1.6 / Math.max(this.view.scale, 0.4)));
          ring.setAttribute('stroke-dasharray', '3 3');
          ring.setAttribute('class', 'off-floor-ring');
          el.appendChild(ring);
        }
      }
      const tipText = m.condition ? `${m.label} ｜ ${m.condition}` : m.label;
      this.#tip(el, m.floorText ? `${tipText} · ${m.floorText}` : tipText);
      // 供验收脚本按"图例大类"数图标 / 文字（视觉验收要把"只看图标"量化，不能只靠肉眼）
      el.setAttribute('data-group', m.group);
      el.setAttribute('data-legend', legendGroupIdOf(m.group) || '');
      el.classList.add('map-marker');
      el.addEventListener('click', (e) => {
        if (this.measureMode) { this.#mapClick(e.clientX, e.clientY); return; } // 尺子模式：图标也用来取点
        e.stopPropagation();
        this.onMarkerClick && this.onMarkerClick(m);
      });
      // 任务点（quest:zone / quest:spot / 队友勾的任务 quest:peer:*）走高优先级层
      const isQuestMark = String(m.group || '').startsWith('quest:');
      (isQuestMark ? questFrag : frag).appendChild(el);
      this.markerEls.push(el);
      m._el = el;
    }
    const old = this.overlaySvg.querySelectorAll('.map-marker');
    old.forEach((o) => o.remove());
    this.markerLayer.appendChild(frag);
    this.questMarkLayer.appendChild(questFrag);
    // 目标物品高亮叠在标记之上（画在标记之后），否则光圈/图标会被标记盖住
    this.#renderWantedMarks();
    this.#renderSwitchLink();
    this.#renderStoryPin();
    this.#renderMeasure();
    this.#renderRightPin();
  }

  /**
   * 剧情步骤的落点图钉（"在地图上找"）。
   *
   * 坐标来源是 eftarkov 标记点的像素坐标除以图幅像素 = 归一化坐标，
   * 渲染层先 unproject 成世界坐标再传进来，所以它和任务标记共用同一套投影：
   * 平移、缩放、旋转、换楼层都会自动跟着走，不需要额外补偿。
   *
   * **支持一次给多个点**（用户 2026-11-20："同个物品多个刷新点，直接显示全部的刷新点，
   * 而不是一个点一个定位"）：传数组就把它们全画出来，传 null/[] 清空。
   * @param {{x:number, z:number, y?:number, label?:string}|Array<object>|null} pin
   */
  setStoryPin(pin) {
    const list = Array.isArray(pin) ? pin : (pin ? [pin] : []);
    this.storyPins = list.filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.z));
    this.storyPin = this.storyPins[0] || null;   // 兼容只读 this.storyPin 的老代码
    this.#renderOverlay();
  }

  clearStoryPin() {
    this.setStoryPin(null);
  }

  /** 剧情图钉永远画在最上层（压过任务区域与所有标记） */
  #renderStoryPin() {
    if (!this.storyPinLayer) {
      this.storyPinLayer = document.createElementNS(ns(), 'g');
      this.storyPinLayer.setAttribute('class', 'story-pin-layer');
    }
    // appendChild 对已挂载的节点只是挪到末尾（保持最上层），不动子节点、不重置动画
    this.overlaySvg.appendChild(this.storyPinLayer);
    const pins = this.storyPins || [];
    const key = pins.length && this.proj
      ? pins.map((p) => `${p.x}|${p.z}|${p.label || ''}`).join(';')
      : null;
    if (key !== this.storyPinKey) {
      this.storyPinKey = key;
      this.storyPinLayer.innerHTML = '';
      this.storyPinNodes = [];
      if (key) {
        for (const p of pins) {
          const node = this.#buildStoryPin(p);
          this.storyPinLayer.appendChild(node);
          this.storyPinNodes.push({ pin: p, node });
        }
      }
      return;
    }
    // 图钉没变时只挪 transform，绝不重建节点：
    // 覆盖层在拖动/缩放时每帧重画，无条件重建会让 .story-pin-halo 的 CSS 脉冲
    // 每帧从头播，圆圈看起来就在乱跳（交接文档 J 段的根因 1）
    for (const { pin: p, node } of this.storyPinNodes || []) {
      const px = this.proj.project(p.x, p.z);
      const s = this.#worldToScreen(px.x, px.y);
      node.setAttribute('transform', `translate(${s.x} ${s.y})`);
    }
  }

  #buildStoryPin(pin) {
    const g = document.createElementNS(ns(), 'g');
    const px = this.proj.project(pin.x, pin.z);
    const s = this.#worldToScreen(px.x, px.y);
    g.setAttribute('transform', `translate(${s.x} ${s.y})`);
    g.setAttribute('class', 'story-pin');
    const halo = document.createElementNS(ns(), 'circle');
    halo.setAttribute('r', '16');
    halo.setAttribute('fill', 'rgba(250,204,21,0.16)');
    halo.setAttribute('stroke', '#facc15');
    halo.setAttribute('stroke-width', '1.5');
    halo.setAttribute('class', 'story-pin-halo');
    g.appendChild(halo);
    const dot = document.createElementNS(ns(), 'circle');
    dot.setAttribute('r', '5.5');
    dot.setAttribute('fill', '#facc15');
    dot.setAttribute('stroke', '#0b0e13');
    dot.setAttribute('stroke-width', '1.5');
    g.appendChild(dot);
    if (pin.label) {
      const fs = Math.max(10, Math.min(16, 12 * (this.markerScale || 1)));
      g.appendChild(labelPill(pin.label, 11, fs));
    }
    // 点图钉自己就能取消（不然它只能等下次换图才消失，看着像卡住了）
    g.style.cursor = 'pointer';
    this.#tip(g, `${pin.label || '剧情点位'}（点击取消标记）`);
    g.addEventListener('click', (e) => {
      e.stopPropagation();
      this.setStoryPin(null);
    });
    return g;
  }

  /** 把外部传进来的 {x,z} / {path} / null 统一成合法点集 */
  #normalizeRightPath(pin) {
    const raw = pin && Array.isArray(pin.path) ? pin.path : (pin ? [pin] : []);
    return raw
      .filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.z))
      .map((p) => ({ x: Number(p.x), z: Number(p.z) }))
      .slice(-RIGHT_PIN_MAX);
  }

  /**
   * 右键路径。传 {x,z} 等价于只有一个点；传 {path:[...]} 是连续标点。
   * 存世界坐标，所以平移/缩放/旋转/换楼层都自动跟着走。
   * @param {{x:number,z:number,path?:Array<{x:number,z:number}>}|null} pin
   */
  setRightPin(pin) {
    const path = this.#normalizeRightPath(pin);
    this.rightPin = path.length
      ? { x: path[path.length - 1].x, z: path[path.length - 1].z, path }
      : null;
    this.#renderOverlay();
    if (this.onRightPinChange) this.onRightPinChange(this.rightPin);
    return this.rightPin;
  }

  /** 长按右键：追加一个点；离上一个点太近就不重复加（避免按住不放刷出一堆重合点） */
  addRightPin(pin) {
    const x = Number(pin && pin.x);
    const z = Number(pin && pin.z);
    if (!Number.isFinite(x) || !Number.isFinite(z)) return this.rightPin;
    const path = this.rightPin && Array.isArray(this.rightPin.path)
      ? this.rightPin.path.map((p) => ({ x: p.x, z: p.z }))
      : [];
    const last = path[path.length - 1];
    if (last && Math.hypot(last.x - x, last.z - z) < 1) return this.rightPin;
    path.push({ x, z });
    return this.setRightPin({ path });
  }

  /** 短按右键：只撤销最后加的那个点（不是整条路径） */
  popRightPin() {
    const path = this.rightPin && Array.isArray(this.rightPin.path)
      ? this.rightPin.path.slice()
      : [];
    if (!path.length) return null;
    path.pop();
    return this.setRightPin(path.length ? { path } : null);
  }

  /** 点某个标记点：只删这一个点 */
  removeRightPinAt(index) {
    const path = this.rightPin && Array.isArray(this.rightPin.path)
      ? this.rightPin.path.slice()
      : [];
    if (!Number.isInteger(index) || index < 0 || index >= path.length) return this.rightPin;
    path.splice(index, 1);
    return this.setRightPin(path.length ? { path } : null);
  }

  /**
   * 走到某个标记点附近就自动撤掉它。
   * 只让主窗口做（雷达没有 onRightPinChange，自己删会让两个窗口的状态分叉）。
   */
  #trimReachedRightPins() {
    if (this.mini || !this.player || !this.rightPin) return;
    const path = Array.isArray(this.rightPin.path) ? this.rightPin.path : [];
    let best = -1;
    let bestDist = Infinity;
    for (let i = 0; i < path.length; i++) {
      const d = Math.hypot(this.player.x - path[i].x, this.player.z - path[i].z);
      if (d <= RIGHT_PIN_CLEAR_RADIUS && d < bestDist) {
        best = i;
        bestDist = d;
      }
    }
    if (best >= 0) this.removeRightPinAt(best);
  }

  clearRightPin() { return this.setRightPin(null); }

  /** 右键路径永远画在最上层（压过剧情图钉、尺子、任务区域） */
  #renderRightPin() {
    if (!this.overlaySvg) return;
    if (!this.rightPinLayer) {
      this.rightPinLayer = document.createElementNS(ns(), 'g');
      this.rightPinLayer.setAttribute('class', 'right-pin-layer');
    }
    // appendChild 对已挂载的节点只是挪到末尾（保持最上层），不动子节点、不重播动画
    this.overlaySvg.appendChild(this.rightPinLayer);
    const pin = this.rightPin;
    const path = pin && Array.isArray(pin.path) ? pin.path : [];
    const key = pin && this.proj ? rightPinSignature(pin) : null;
    if (key !== this.rightPinKey) {
      this.rightPinKey = key;
      this.rightPinLayer.innerHTML = '';
      this.rightPinNode = null;
      this.rightPinNodes = [];
      this.rightPinLine = null;
      this.rightPinPathLine = null;
      if (pin && this.proj && path.length) {
        if (path.length > 1) {
          // 点与点之间的折线（连续标点的主线）
          const poly = document.createElementNS(ns(), 'polyline');
          poly.setAttribute('class', 'right-pin-path');
          poly.setAttribute('fill', 'none');
          poly.setAttribute('stroke', '#38bdf8');
          poly.setAttribute('stroke-width', '1.8');
          poly.setAttribute('stroke-dasharray', '7 5');
          poly.setAttribute('stroke-linecap', 'round');
          poly.setAttribute('stroke-linejoin', 'round');
          poly.setAttribute('opacity', '0.8');
          poly.setAttribute('pointer-events', 'none');
          this.rightPinPathLine = poly;
          this.rightPinLayer.appendChild(poly);
        }
        // 人 → 最近一个点 的虚线（保留原来的引导线）
        const line = document.createElementNS(ns(), 'line');
        line.setAttribute('class', 'right-pin-line');
        line.setAttribute('stroke', '#38bdf8');
        line.setAttribute('stroke-width', '1.6');
        line.setAttribute('stroke-dasharray', '7 5');
        line.setAttribute('stroke-linecap', 'round');
        line.setAttribute('opacity', '0.75');
        line.setAttribute('pointer-events', 'none');
        this.rightPinLine = line;
        this.rightPinLayer.appendChild(line);
        this.rightPinNode = this.#buildRightPin(path);
        this.rightPinLayer.appendChild(this.rightPinNode);
      }
    }
    // 点集没变时也要更新屏幕坐标：拖动/缩放/旋转时每帧都在变
    if (this.rightPinPathLine) {
      const pts = path.map((p) => {
        const q = this.proj.project(p.x, p.z);
        const s = this.#worldToScreen(q.x, q.y);
        return `${s.x},${s.y}`;
      });
      if (pts.length >= 2) {
        this.rightPinPathLine.setAttribute('points', pts.join(' '));
        this.rightPinPathLine.removeAttribute('display');
      } else {
        this.rightPinPathLine.setAttribute('display', 'none');
      }
    }
    if (this.rightPinLine) {
      const pp = this.player && this.proj ? this.proj.project(this.player.x, this.player.z) : null;
      const a = pp ? this.#worldToScreen(pp.x, pp.y) : null;
      const nearest = this.#nearestRightPin(path);
      const q = nearest && this.proj ? this.proj.project(nearest.x, nearest.z) : null;
      const b = q ? this.#worldToScreen(q.x, q.y) : null;
      if (a && b) {
        this.rightPinLine.setAttribute('x1', String(a.x));
        this.rightPinLine.setAttribute('y1', String(a.y));
        this.rightPinLine.setAttribute('x2', String(b.x));
        this.rightPinLine.setAttribute('y2', String(b.y));
        this.rightPinLine.removeAttribute('display');
      } else {
        this.rightPinLine.setAttribute('display', 'none');
      }
    }
    if (!this.rightPinNodes.length || !this.proj) return;
    // 每个点自己一个 transform；只更新坐标，不重建节点（光圈动画不会重播）
    for (let i = 0; i < this.rightPinNodes.length; i++) {
      const p = path[i];
      if (!p) continue;
      const px = this.proj.project(p.x, p.z);
      const s = this.#worldToScreen(px.x, px.y);
      this.rightPinNodes[i].setAttribute('transform', `translate(${s.x} ${s.y})`);
    }
  }

  /** 玩家离哪个右键点最近（用于保留"人 → 点"的引导线） */
  #nearestRightPin(path) {
    if (!this.player || !path || !path.length) return null;
    let best = null;
    let bestDist = Infinity;
    for (const p of path) {
      const d = Math.hypot(this.player.x - p.x, this.player.z - p.z);
      if (d < bestDist) {
        best = p;
        bestDist = d;
      }
    }
    return best;
  }

  #buildRightPin(path) {
    const root = document.createElementNS(ns(), 'g');
    this.rightPinNodes = [];
    path.forEach((pin, index) => {
      const g = document.createElementNS(ns(), 'g');
      // 刻意不用剧情图钉那颗黄点：颜色/形状都不一样，一眼能分清"这是我自己右键点的"
      g.setAttribute('class', 'right-pin');
      g.setAttribute('data-right-pin-index', String(index));
      const halo = document.createElementNS(ns(), 'circle');
      halo.setAttribute('r', '14');
      halo.setAttribute('fill', 'rgba(56,189,248,0.14)');
      halo.setAttribute('stroke', '#38bdf8');
      halo.setAttribute('stroke-width', '1.5');
      halo.setAttribute('class', 'right-pin-halo');
      g.appendChild(halo);
      // 十字准星：四个方向的短刻线，比一个圆点更容易在密标记里认出来
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const tick = document.createElementNS(ns(), 'line');
        tick.setAttribute('x1', String(dx * 8));
        tick.setAttribute('y1', String(dy * 8));
        tick.setAttribute('x2', String(dx * 13));
        tick.setAttribute('y2', String(dy * 13));
        tick.setAttribute('stroke', '#38bdf8');
        tick.setAttribute('stroke-width', '1.8');
        tick.setAttribute('stroke-linecap', 'round');
        g.appendChild(tick);
      }
      const dot = document.createElementNS(ns(), 'circle');
      dot.setAttribute('r', '3');
      dot.setAttribute('fill', '#38bdf8');
      dot.setAttribute('stroke', '#0b0e13');
      dot.setAttribute('stroke-width', '1.2');
      g.appendChild(dot);
      g.style.cursor = 'pointer';
      this.#tip(g, `右键路径点 ${index + 1}/${path.length}（${pin.x.toFixed(0)}, ${pin.z.toFixed(0)}）· 长按右键加下一个点，单击右键撤销最后一个，点它删除这个`);
      g.addEventListener('click', (e) => {
        e.stopPropagation();
        this.removeRightPinAt(index);
      });
      root.appendChild(g);
      this.rightPinNodes.push(g);
    });
    return root;
  }

  /**
   * 撤离点 ↔ 闸 的连线（用户 2026-11-16："点击需要拉闸的撤离点图标时……将撤离点和闸之间
   * 加一个连线，黄色的虚线就行"）。
   *
   * 只在**点击某个需要拉闸的撤离点**时画这一条，点别的东西就清掉 —— 常显会把整张图
   * 搞成一团蛛网（立交桥有 6 个闸）。对应关系在 `src/extract-switch-links.js`：
   * 上游只给了闸坐标，`extracts[].switches` 永远是空的，只能人工补表。
   *
   * @param {{from:{x:number,z:number}, to:{x:number,z:number}, label?:string}|null} link
   *   from = 撤离点坐标，to = 闸坐标（都是世界坐标，y 不参与投影）
   */
  setSwitchLink(link) {
    // `to` 允许是单个点或数组：点撤离点时是它那个闸（一个），点闸时是它能开的撤离点（可能多个）
    const targets = link && link.to ? (Array.isArray(link.to) ? link.to : [link.to]) : [];
    const okTargets = targets.filter((t) => t && Number.isFinite(t.x) && Number.isFinite(t.z));
    const ok = link && link.from
      && Number.isFinite(link.from.x) && Number.isFinite(link.from.z)
      && okTargets.length > 0;
    this.switchLink = ok ? { ...link, to: okTargets } : null;
    this.#renderOverlay();
  }

  clearSwitchLink() { this.setSwitchLink(null); }

  /** 开关连线画在标记之上（和钥匙连线同一层意思：虚线不抢眼，但要看得到） */
  #renderSwitchLink() {
    if (!this.overlaySvg) return;
    if (!this.switchLinkLayer) {
      this.switchLinkLayer = document.createElementNS(ns(), 'g');
      this.switchLinkLayer.setAttribute('class', 'switch-link-layer');
    }
    this.overlaySvg.appendChild(this.switchLinkLayer);
    const link = this.switchLink;
    // 换了目标才重建节点；拖动/缩放时只改坐标（每帧重造节点在街区那种图上会掉帧）
    if (this.switchLinkRef !== link) {
      this.switchLinkRef = link;
      this.switchLinkLayer.innerHTML = '';
      this.switchLinkParts = null;
      if (link && this.proj) {
        const items = [];
        for (const to of link.to) {
          const line = document.createElementNS(ns(), 'line');
          line.setAttribute('class', 'switch-link');
          this.switchLinkLayer.appendChild(line);
          const g = document.createElementNS(ns(), 'g');
          g.setAttribute('class', 'switch-link-node');
          // 闸画成"闪电圈"：和撤离点那个圆点、钥匙那把锁一眼就能区分
          const ring = document.createElementNS(ns(), 'circle');
          ring.setAttribute('r', '10');
          ring.setAttribute('class', 'switch-link-ring');
          g.appendChild(ring);
          const bolt = document.createElementNS(ns(), 'text');
          bolt.setAttribute('text-anchor', 'middle');
          bolt.setAttribute('dominant-baseline', 'central');
          bolt.setAttribute('class', 'switch-link-bolt');
          bolt.textContent = '⚡';
          g.appendChild(bolt);
          this.switchLinkLayer.appendChild(g);
          if (link.label) this.#tip(g, link.label);
          items.push({ line, node: g, to });
        }
        this.switchLinkParts = { items, from: link.from };
      }
    }
    const parts = this.switchLinkParts;
    if (!parts) return;
    const p0 = this.proj.project(parts.from.x, parts.from.z);
    const s0 = this.#worldToScreen(p0.x, p0.y);
    for (const it of parts.items) {
      const p1 = this.proj.project(it.to.x, it.to.z);
      const s1 = this.#worldToScreen(p1.x, p1.y);
      it.line.setAttribute('x1', String(s0.x));
      it.line.setAttribute('y1', String(s0.y));
      it.line.setAttribute('x2', String(s1.x));
      it.line.setAttribute('y2', String(s1.y));
      it.node.setAttribute('transform', `translate(${s1.x} ${s1.y})`);
    }
  }

  /** 尺子测距覆盖层 */
  #renderMeasure() {
    const g = this.overlaySvg.querySelector('#measure-layer');
    if (g) g.remove();
    if (!this.measureMode || this.measurePoints.length === 0) return;
    const nsx = ns();
    const grp = document.createElementNS(nsx, 'g');
    grp.setAttribute('id', 'measure-layer');
    const pts = this.measurePoints.map((p) => {
      const px = this.proj.project(p.x, p.z);
      return this.#worldToScreen(px.x, px.y);
    });
    if (pts.length >= 2) {
      const line = document.createElementNS(nsx, 'line');
      line.setAttribute('x1', pts[0].x); line.setAttribute('y1', pts[0].y);
      line.setAttribute('x2', pts[1].x); line.setAttribute('y2', pts[1].y);
      line.setAttribute('stroke', '#fbbf24'); line.setAttribute('stroke-width', '2');
      line.setAttribute('stroke-dasharray', '6 4');
      grp.appendChild(line);
      const d = Math.hypot(this.measurePoints[1].x - this.measurePoints[0].x, this.measurePoints[1].z - this.measurePoints[0].z);
      const mx = (pts[0].x + pts[1].x) / 2, my = (pts[0].y + pts[1].y) / 2;
      const txt = document.createElementNS(nsx, 'text');
      txt.setAttribute('x', String(mx)); txt.setAttribute('y', String(my - 6));
      txt.setAttribute('text-anchor', 'middle');
      const fsM = Math.max(9, Math.min(14, 11 * (this.markerScale || 1)));
      txt.setAttribute('font-size', String(fsM));
      // 长度数字：白字 + 黑描边（用户 2026-12-08）。paint-order 让描边画在字后面，
      // 不然细描边会从中间把白字挖黑，反而不清楚。
      txt.setAttribute('fill', '#ffffff');
      txt.setAttribute('stroke', '#0b0e13');
      txt.setAttribute('stroke-width', '3');
      txt.setAttribute('paint-order', 'stroke');
      txt.setAttribute('stroke-linejoin', 'round');
      txt.textContent = `${d.toFixed(0)} 米`;
      grp.appendChild(txt);
    }
    for (const [i, p] of pts.entries()) {
      const c = document.createElementNS(nsx, 'circle');
      c.setAttribute('cx', String(p.x)); c.setAttribute('cy', String(p.y));
      c.setAttribute('r', i === 0 ? '5' : '4');
      c.setAttribute('fill', i === 0 ? '#fbbf24' : '#ff7f50');
      c.setAttribute('stroke', '#0b0e13');
      c.setAttribute('stroke-width', '1.5');
      grp.appendChild(c);
    }
    this.overlaySvg.appendChild(grp);
  }

  setMarkerScale(v) {
    this.markerScale = v > 0 ? v : 1;
    this.#renderOverlay();
  }

  /**
   * 单独给某一类图例设倍率（1x~4x，用户 2026-11-15："加一个按钮可以单独切换某个图例的倍率"）。
   *
   * 和 `setMarkerScale`（全局"标记大小"设置）是乘法关系：全局 0.5 + 这类 2x = 1x。
   * 键就是图例项 id / marker 的 group key（`loot:safe`、`extract_pmc`、`quest:zone` …）。
   * @param {Object<string, number>|null} map group key -> 倍率
   */
  setMarkerGroupScales(map) {
    this.groupScales = map && typeof map === 'object' ? map : null;
    this.#renderOverlay();
  }

  /** 某一类当前的倍率（图例按钮上要显示 Nx） */
  markerGroupScale(groupKey) {
    const v = this.groupScales && this.groupScales[groupKey];
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 1;
  }

  /**
   * 玩偶刷新点那一颗标记该用多大倍率。
   * 2026-12-10 合并成「物资」里的一行后，只有 `doll` 一个键：直接读它。
   * 老存档里按种类存的 `doll:<物品id>` 倍率没人读了，不做迁移（数据源都换了）。
   */
  #dollScale(_m) {
    return this.markerGroupScale('doll');
  }

  /**
   * 散落物资那一颗标记该用多大倍率（用户 2026-12-09：高价值/普通两类改成
   * "一类物品一行"之后，图例行的键是 `loose:<类型名>`，而标记挂在 group `loose`）。
   * 和娃娃刷点同一套规则：取这个点涉及的类型里**第一个被调过**的倍率，
   * 一个点刷好几类时调哪一类都有反应（0.5x 也算）；都没调过就是 1。
   */
  #looseScale(m) {
    const cats = (m && m.loose && m.loose.cats) || [];
    // 老配置里可能还有整组 'loose' 的倍率（以前图例只有一行"散落物资"）——优先用它。
    const base = this.markerGroupScale('loose');
    if (base !== 1) return base;
    // 同上：0.5x 也要能生效，所以不能取"最大"。
    for (const c of cats) {
      const s = this.markerGroupScale('loose:' + c);
      if (s !== 1) return s;
    }
    return 1;
  }

  /**
   * 某一类标记里**当前画得出来**的那些（图例的「→」轮流定位用）。
   * 按距玩家由近到远排：第一次点就是最近的那个，局内最实用；没有玩家位置时保持数据顺序。
   */
  markersOfGroup(groupKey) {
    if (!this.markerCache) this.markerCache = this.#buildMarkers();
    let list = (this.markerCache || []).filter((m) => m && m.group === groupKey
      && Number.isFinite(m.x) && Number.isFinite(m.z));
    // 按距玩家由近到远排：第一次点就是最近的那个，局内最实用；没有玩家位置时保持数据顺序
    const me = this.player;
    const byDist = (arr) => (me
      ? arr.slice().sort((a, b) => Math.hypot(a.x - me.x, a.z - me.z) - Math.hypot(b.x - me.x, b.z - me.z))
      : arr);
    // 图例里「散落物资」按物品类型分行（loose:<类型>），图上画的是共享的一颗标记
    // （group loose）—— 定位按钮要按内容反查，否则点了「→」一个标记都找不到。
    // 玩偶刷新点 2026-12-10 并进「物资」后只有 `doll` 一行，group 同名，走上面的默认筛选即可。
    if (String(groupKey).startsWith('loose:')) {
      const cat = String(groupKey).slice(6);
      list = (this.markerCache || []).filter((m) => m && m.group === 'loose'
        && ((m.loose && m.loose.cats) || []).includes(cat) && Number.isFinite(m.x) && Number.isFinite(m.z));
    }
    // 任务区域 / 刷新点**不在 markerCache 里**（它们单独在 questLayer 里画），
    // 从 questItems 里取；顺带带上 item/zone，点「→」时能弹任务详情卡。
    if (groupKey === 'quest:zone' || groupKey === 'quest:spot') {
      const key = groupKey === 'quest:zone' ? 'zones' : 'spots';
      const out = [];
      for (const it of this.questItems || []) {
        if (!this.#questVisible(it)) continue;
        for (const z of it[key] || []) {
          if (!z || !Number.isFinite(z.x) || !Number.isFinite(z.z)) continue;
          out.push({ x: z.x, z: z.z, group: groupKey, questItem: it, questZone: z });
        }
      }
      list = out;
    }
    // 击杀区同理：用的是每个任务的 killZones / killSpots（不管当前画没画，定位按钮都能用）
    if (groupKey === 'quest:kill') {
      const out = [];
      for (const it of this.questItems || []) {
        if (!this.#questVisible(it)) continue;
        for (const z of it.killZones || []) {
          if (!z || !Number.isFinite(z.x) || !Number.isFinite(z.z)) continue;
          out.push({ x: z.x, z: z.z, group: groupKey, questItem: it, questZone: z });
        }
        for (const s of it.killSpots || []) {
          if (!s || !Number.isFinite(s.x) || !Number.isFinite(s.z)) continue;
          out.push({ x: s.x, z: s.z, group: groupKey, questItem: it, questSpot: s });
        }
      }
      list = out;
    }
    // 目标物品：整栏定位（含未勾选的那几件之外的并集）
    if (groupKey === 'wanted') list = this.wantedMarkers();
    // 单独一件目标物品的定位（wanted:<id>）
    else if (String(groupKey).startsWith('wanted:')) list = this.wantedMarkers(String(groupKey).slice(7));
    return byDist(list);
  }

  setMarkerSizeLimits(min, max) {
    if (min != null && min > 0) this.markerMinSize = min;
    if (max != null && max > 0) this.markerMaxSize = max;
    if (this.markerMaxSize < this.markerMinSize) this.markerMaxSize = this.markerMinSize;
    this.#renderOverlay();
  }

  /** 地名文字大小（设置项） */
  setLabelScale(v) {
    this.labelScale = v > 0 ? v : 1;
    this.#renderOverlay();
  }

  setMarkerLabelScale(v) {
    this.markerLabelScale = v > 0 ? v : 1;
    this.#renderOverlay();
  }

  setNearestExfil(m) {
    this.nearestExfil = m || null;
    this.#renderOverlay();
  }

  /** 从标记缓存中找出距 (x,z) 最近的撤离点并高亮，返回 {label, meters} */
  highlightNearestExtract(x, z) {
    if (!this.markerCache) this.markerCache = this.#buildMarkers();
    let best = null, bestD = Infinity;
    for (const m of this.markerCache) {
      if (!m.group.startsWith('extract')) continue;
      const d = Math.hypot(m.x - x, m.z - z);
      if (d < bestD) { bestD = d; best = m; }
    }
    this.setNearestExfil(best);
    return best ? { label: best.shortLabel || best.label, meters: bestD } : null;
  }

  /**
   * 找某个钥匙锁标记（钥匙 id + 坐标）。
   *
   * 信息卡里"切到下一处用途"要用它拿到**完整**的标记对象（y / 锁类型 / 短名都在里面），
   * 否则卡片只能凭 usage 里的 x/z 拼一个残缺标记，高度那行只能写 "-"。
   * 2 米以内才算同一扇门：上游坐标有小数抖动，但两扇门不会挤在 2 米内。
   */
  lockMarkerAt(keyId, x, z) {
    if (!this.markerCache) this.markerCache = this.#buildMarkers();
    if (!keyId || !Number.isFinite(x) || !Number.isFinite(z)) return null;
    let best = null, bestD = Infinity;
    for (const m of this.markerCache) {
      if (m.group !== 'lock' || m.keyId !== keyId) continue;
      const d = Math.hypot(m.x - x, m.z - z);
      if (d < bestD) { bestD = d; best = m; }
    }
    return bestD <= 2 ? best : null;
  }

  // 标记（先取候选，再按"图钉开关"与"楼层高度"过滤）
  #visibleMarkers() {
    if (!this.markerCache) this.markerCache = this.#buildMarkers();
    // 小地图只渲染可视圆盘内的标记：整图标记上千个，全量建 DOM 会让小巧的
    // 透明窗口掉帧/变空白（Windows 上透明表面停止重绘就"看着像消失了"）
    let cullR = 0, ccx = 0, ccy = 0;
    if (this.mini && this.proj) {
      // 圆盘半径（不是对角线）再留 8% 余量：圆外标记本来就被裁掉，画了也是浪费
      cullR = this.#miniDiscRadius();
      ccx = this.view.cx; ccy = this.view.cy;
    }
    let picks = [];
    const floorTarget = this.offFloorStyle === 'all' ? null : this.#resolveFloorLayer();
    // 目标物品（用户 2026-12-09）：「我希望这个图标应该与『珠宝』『医疗用品』等等逻辑一样，
    // 点了之后，只是把包含鹦鹉雕像的图标显示而已，外加一个虚线圈」。
    // 所以勾了目标物品之后，散落点/玩偶点**只留命中它的那些** —— 别的分类整类让位，
    // 不再出现"89 个黄点里 32 个带圈、分不出谁是谁"。命中集合先算一次，别在循环里逐点算。
    const wantItems = this.wantedItemsOn();
    let wantedHits = null;
    if (wantItems.length) {
      wantedHits = new Set();
      for (const w of wantItems) {
        for (const m of this.wantedMarkers(w.id)) wantedHits.add(m);
      }
    }
    for (const m of this.markerCache) {
      // **勾了目标物品：散落点/玩偶点一律交给高亮层画**（命中的画「图标 + 虚线圈」，
      // 没命中的完全不画）。用户 2026-12-09：「我希望这个图标应该与『珠宝』『医疗用品』
      // 等等逻辑一样，点了之后，只是把包含鹦鹉雕像的图标显示而已，外加一个虚线圈」。
      // 交给高亮层的好处：不会出现"普通标记画一颗图标、高亮层再叠一颗"的重影，
      // 而且高亮层本来就不看图例开关（散落物资整类关掉时照样能看见在找的东西）。
      if (wantedHits && (m.group === 'loose' || m.group === 'doll')) continue;
      // 用 #off 而不是直接读 markerToggles：室内地名在"老存档没这个键"时要跟着「地名」走
      // 散落物资的键是 `loose:<类型名>`，不能只看 `loose`（见 looseMarkerVisible）
      // 撤离点里「双方各自都能走」的点没有自己的图例行：一条标记挂 Scav 组、
      // 同时归 PMC 组管（alsoGroup）。任一行还开着就画，两行都关才消失 ——
      // 否则"关掉 Scav"会把这扇 PMC 也能走的门一起关掉（2026-12-10 定稿）。
      // 玩偶刷新点 2026-12-10 并进「物资」，只认一个 `doll` 开关
      if (m.group !== 'loose' && this.#hiddenByToggle(m)) continue;
      // 散落物资（用户 2026-12-09：实验室里把散落物资图例全关掉，图标还在）——
      // 一行一种物品类型（`loose:<类型名>`），一个点可能刷好几类，规则同娃娃刷点。
      if (m.group === 'loose') {
        if (!looseMarkerVisible((m.loose && m.loose.cats) || [], (k) => this.#off(k))) continue;
      }
      // 楼层：先判定"在不在当前层"，再决定藏起来还是虚线淡显（cache 里的对象是复用的，先清标记）
      // 只有撤离点/转移点/BTR 豁免（见 FLOOR_ALWAYS_GROUPS 的注释）；
      // **Boss 跟着楼层走**：不在当前层就淡显（offFloorStyle='ghost'）或隐藏（'hide'）。
      m.offFloor = false;
      // BOSS 刷新范围**任何设置下都要判层**，包括默认的「显示全部标记」。
      // 面状框有 10px 粗描边，一整片画错层比一个图标刺眼得多 —— 储备站格鲁哈那片
      // 地堡（floor_key=-1）以前在地面层上跟地面那 6 片一样实，看着就是"地下刷新点
      // 跑到地面了"（用户 2026-12-08）。层不一致只淡显，不整片藏掉：
      // 「层数一致时描边不透明」是用户定的口径，反过来就是"淡"。
      if (isBossAreaGroup(m.group) || m.group === 'keyspawn') {
        // 钥匙刷新点也带 eftarkov 的层号（floor_key）：不在当前层就淡显，别让人在
        // 地面层上照着"三层刷点"的图标满地图找（用户 2026-12-09）。
        if (!this.#areaOnFloor(m)) m.offFloor = true;
      } else if (floorTarget && !FLOOR_ALWAYS_GROUPS.has(m.group)) {
        if (this.#markerOffFloor(m, floorTarget)) {
          if (this.offFloorStyle !== 'ghost') continue;
          m.offFloor = true;
        }
      }
      if (cullR > 0) {
        const p = this.proj.project(m.x, m.z);
        const d = Math.hypot(p.x - ccx, p.y - ccy);
        // 距离留在标记上：超限裁剪与"该给谁写名字"都要用它挑最近的
        m._miniD = d;
        if (d > cullR) continue;
      }
      picks.push(m);
    }
    // 小地图：标记密到"糊成一团"时按重要度丢弃次要标记，只留看得清的关键点。
    // 注意不能"整类一起丢"：以前第一刀就是全部地名，走进密集区时雷达上的字会整体消失。
    if (this.mini) {
      if (picks.length > MINI_SOFT_CAP) picks = trimMiniMarkers(picks, MINI_SOFT_CAP);
      // 兜底上限：极端情况下（还没定位、视野又很宽）优先保留关键标记，避免 DOM 爆掉
      if (picks.length > MINI_MARKER_CAP) picks = trimMiniMarkers(picks, MINI_MARKER_CAP);
    }
    return picks;
  }

  /** 雷达圆盘半径（地图像素，含 8% 余量）。主窗口返回 0 = 不裁剪 */
  #miniDiscRadius() {
    if (!this.mini) return 0;
    const r = this.el.getBoundingClientRect();
    return (r.width / 2) / Math.max(this.view.scale, 1e-6) * 1.08;
  }

  /**
   * 地图像素空间里，一个包围盒是否和圆盘相交（任务区域这种大块图形用它裁剪）。
   * 视图旋转是绕视野中心转的，点到中心的距离不变，所以不必先换算成屏幕坐标。
   */
  #boxNearCenter(minX, minY, maxX, maxY, R) {
    if (!(R > 0)) return true;
    const nx = Math.max(minX, Math.min(this.view.cx, maxX));
    const ny = Math.max(minY, Math.min(this.view.cy, maxY));
    return Math.hypot(nx - this.view.cx, ny - this.view.cy) <= R;
  }

  /** 这个高度属于哪一层（只有一层的地图返回 ''：那种图写"在一层"是废话） */
  #floorText(m) {
    return floorLabelAtPoint(this.layers, this.baseLayer, m.x, m.z, m.y);
  }

  /**
   * 这个标记在哪一层（没命中任何层 = 基础层/地面）。
   * 和 tooltip 里写的楼层是同一套判定，否则会出现"写着二层、却被当成不在本层"。
   */
  /**
   * BOSS 面状范围"在不在当前楼层"。
   *
   * eftarkov 的 area 只给 `floor_key`（'-1' / '1' / '2' / '3'），我们的底图层叫
   * '2nd Floor' / '一层' / 'Ground_Level' —— 名字对不上，但**序号**能对上
   * （见 floorNoOf）。用户 2026-12-08：「killa 是一个二层一个三层啊」，
   * 立交桥那两片必须能分别跟着楼层亮/暗。
   *
   * 认不出当前楼层序号时一律当作"在同一层"—— 宁可亮着，也不能因为名字不认识
   * 就把整片范围藏掉。
   */
  /**
   * 当前**实际显示**的楼层 key。
   *
   * 不能直接用 `#resolveFloorLayer()`：瓦片图（破冰船）的 `layers[].svgLayer` 是空的，
   * 自动切层按玩家高度命中后返回的是 undefined，而 `#applyRasterFloor` 那时会
   * 落到 `tiles.layers[0]`。判楼层要和**真正画出来的那一层**一致，
   * 否则面状范围会在"看不见的层"上判成同层/异层。
   */
  #currentFloorKey() {
    const t = this.#resolveFloorLayer();
    if (t) return t;
    if (this.tiles && Array.isArray(this.tiles.layers) && this.tiles.layers.length) {
      return this.tiles.layers[0].key || null;
    }
    return this.baseLayer || null;
  }

  #areaOnFloor(m) {
    const target = this.#currentFloorKey();
    if (!target) return true;
    // 没有层号（钥匙刷新点里 floor_key 是英文层名的图）：认不出就按"同层"处理
    if (!m || m.floor == null || m.floor === '') return true;
    // 有显式映射（破冰船那种两套编号对不上的图）就**按层名精确比**：
    // 'Storage/Security' === 'Storage/Security'，不用再猜序号。
    // 一个 floor_key 可能对多个层名（地下2层 = 轮机舱上层 + 燃油泵上/下），命中任一即同层。
    const explicit = areaLayerNames(m);
    if (explicit.length) {
      const hit = (this.floors || []).find((f) => f && (f.key === target || f.name === target));
      const curName = String((hit && (hit.key || hit.name)) || target);
      const curName2 = String((hit && hit.name) || '');
      return explicit.some((n) => n === curName || n === curName2 || n === target);
    }
    const want = Number(m && m.floor);
    if (!Number.isFinite(want)) return true;
    const hit = (this.floors || []).find((f) => f && (f.key === target || f.name === target));
    const cur = floorNoOf(hit ? (hit.name || hit.key) : target);
    if (cur == null) return true;
    return cur === want;
  }

  /**
   * 点 BOSS 刷新范围时该切到哪一层（用户 2026-12-08：「点击boss区域，应该自动跳转到对应层数」）。
   *
   * 优先用 `m.layer`（显式映射，破冰船靠它），否则把 floor_key 当层号，在楼层清单里
   * 找序号相同的那一层。找不到返回 null —— **宁可不跳，也不跳到错的层**。
   * @returns {string|null} 楼层 key（view.setFloor 用的那个）
   */
  floorKeyForArea(m) {
    if (!isBossAreaGroup(m && m.group)) return null;
    const floors = this.floors || [];
    const explicit = areaLayerNames(m);
    if (explicit.length) {
      // 多个层名时取楼层清单里**第一个**能对上的（清单已按物理层序排过，第一个就是最上面的）
      for (const name of explicit) {
        const hit = floors.find((f) => f && (f.key === name || f.name === name));
        if (hit) return hit.key;
      }
      return null;
    }
    const want = Number(m && m.floor);
    if (!Number.isFinite(want)) return null;
    const hit = floors.find((f) => f && f.key && floorNoOf(f.name || f.key) === want);
    return hit ? hit.key : null;
  }

  /**
   * 面状范围中心要画的 BOSS 图标（和点位标记用同一套素材）。
   * 拿不到就返回 null，调用方退回写名字。
   */
  #bossAreaIcon(m) {
    if (!this.iconSet) return null;
    const boss = String((m && m.boss) || '');
    if (boss && this.iconSet.has('boss_' + boss)) return 'boss_' + boss + '.png';
    // 邪教徒没有 `boss_cultist-priest.png`（上游只给了 `spawn_*` 那张头像），
    // 退回同一只 BOSS 的 spawn 图标，别一整个面只剩个通用骷髅头
    if (boss && this.iconSet.has('spawn_' + boss)) return 'spawn_' + boss + '.png';
    return this.iconSet.has('spawn_boss') ? 'spawn_boss.png' : null;
  }

  #markerFloorLayer(m) {
    // 撤离点走"整块区间"判层（2026-12-09）：单点 y 噪声太大，撤离门的上下沿才是它真的占的层。
    // 区间和所有层高都不相交 → EXTRACT_OFF_FLOOR（上层视角直接藏掉，不留淡影）；
    // 相交则取最上面那个相交层（撤离点常常一条竖井通两三层，按最上层算）。
    if (isExtractGroup(m && m.group)) {
      const span = extractVerticalSpan(m);
      if (span) {
        const hits = this.layers.filter((l) => this.#layerHeightRanges(l).some(([lo, hi]) => span[1] >= lo && span[0] <= hi));
        if (hits.length) return hits[0].svgLayer || hits[0].name;
        return this.#spanOutsideEveryLayer(span) ? EXTRACT_OFF_FLOOR : this.baseLayer;
      }
    }
    // 显式楼层优先（lock-overrides.json 里写了 layer 的，用户实测该图标属于哪层就用哪层，
    // 不再靠 y 猜 —— 破冰船的层高边界很窄，差 0.5m 就会掉到隔壁层）
    if (m && m.layer) {
      const named = this.layers.find((l) => l.name === m.layer || l.svgLayer === m.layer);
      if (named) return named.svgLayer || named.name;
    }
    const hit = floorAtPoint(this.layers, m.x, m.z, m.y);
    return hit ? (hit.svgLayer || hit.name) : this.baseLayer;
  }

  /** 一层的高度区间清单：extents[].height 是 [a, b] 两元数组，统一成 [[lo, hi], ...] */
  #layerHeightRanges(layer) {
    return ((layer && layer.extents) || [])
      .map((e) => (e && Array.isArray(e.height) ? [Math.min(e.height[0], e.height[1]), Math.max(e.height[0], e.height[1])] : null))
      .filter(Boolean);
  }

  /** 点到某层高度带的最小距离（落在带内 = 0）；用来过滤「-10000~18」这种通吃区间的假命中 */
  #layerHeightDistance(layer, y) {
    let best = Infinity;
    for (const [lo, hi] of this.#layerHeightRanges(layer)) {
      const d = y < lo ? lo - y : y > hi ? y - hi : 0;
      if (d < best) best = d;
    }
    return best;
  }

  /** 整段区间是否落在所有层高之外（撤离点判层的兜底） */
  #spanOutsideEveryLayer(span) {
    const all = this.layers.flatMap((l) => this.#layerHeightRanges(l));
    if (!all.length) return false;
    return !all.some(([lo, hi]) => span[1] >= lo && span[0] <= hi);
  }

  /** 标记是否"不在当前楼层"：撤离点站一层不判（地面视角所有撤离点都该实色） */
  #markerOffFloor(m, floorTarget) {
    if (isExtractGroup(m && m.group) && (!floorTarget || floorTarget === this.baseLayer)) return false;
    return this.#markerFloorLayer(m) !== floorTarget;
  }

  /** 构建当前地图的标记列表（含分组/坐标/颜色），并缓存计数供图例使用 */
  #buildMarkers() {
    const detail = this.detail;
    const out = [];
    const counts = {};
    const push = (group, x, z, height, label, extra = {}) => {
      const def = MARKER_GROUPS[group] || {};
      const m = {
        group,
        x, z,
        y: height,
        label,
        color: extra.color || def.color || '#fff',
        size: extra.size || null,
        dashed: extra.dashed,
        outline: extra.outline,
        ...extra,
      };
      out.push(m);
      counts[group] = (counts[group] || 0) + 1;
      // 双方都能走的撤离点（alsoGroup）：两个图例行**都**计数。
      // 用户 2026-12-10：「点开 pmc，scav 的也打开了，而且不算 pmc 的」——
      // 这类门 PMC 也能撤，PMC 行的数字里必须有它，Scav 行同样保留。
      if (extra.alsoGroup) counts[extra.alsoGroup] = (counts[extra.alsoGroup] || 0) + 1;
    };
    const p = (obj) => (obj ? { x: obj.x, z: obj.z, y: obj.y } : null);

    // 闸名 -> 它能开的撤离点（用户 2026-11-16："点撤离点会显示线，但是点闸不会显示线"）。
    // 正向（撤离点→闸）在下面 push extract 时顺手填；闸的标记在循环之后 push，
    // 那时这张表已经齐了，直接塞给闸标记，点闸就能反向画线。
    const switchToExtracts = new Map();

    // 同一扇门被上游按阵营拆成 pmc/scav 两条（id 相同、坐标差几米）：合并成一条，
    // 否则图上会出现两个几乎重叠的标记，且其中一条的 y 偏移常把它甩进别的楼层（见 extract-merge.js）
    for (const e of mergeExtractFactions(detail.extracts || [])) {
      const faction = String(e.faction || '').toLowerCase();
      // shared 里混着两种东西，按名字分（用户 2026-12-10：「双方都能走不是合作！
      // 是必须一起走才叫合作」）：
      //   名字带「合作」→ extract_shared（合作撤离点，必须 PMC+Scav 同时在场）
      //   其余 shared  → 双方**各自**都能走。**不单独成图例行**（用户定稿：
      //                  「不要『共用撤离点』，只分 scav pmc 合作」）：
      //                  一条标记挂 **PMC 行**（用户 2026-12-10：「不算 pmc 的」——
      //                  装甲列车这种双方都能走的门，PMC 行的条数里必须有它），
      //                  Scav 行也管着它（alsoGroup，见 #hiddenByToggle），
      //                  两个图例行的计数都 +1（见 push()）
      // 阵营以 eftarkov **网站**为准（用户 2026-12-10：「scav撤离点数量听它的」）。
      // siteSides 由 src/maps-data.js#applyExtractSides 从网站 `category_path` 配出来：
      // 同一个门网站会同时列在 PMC 和 SCAV 两栏，所以两个 true 就是"双方各自都能走"。
      // 网站没收录的点退回上游 faction，不会凭空丢点。
      const site = e.siteSides;
      const isShared = faction === 'shared' || faction === 'pmc/scav';
      // 「合作」= 必须一起走，只看名字（用户定的语义），跟阵营归属无关：
      // 网站把合作点也同时列进 PMC / SCAV 两栏，但我们仍给它单独一行
      const coop = isCoopExtract(e);
      const sideScav = site ? site.scav === true : (faction === 'scav' || isShared);
      const sidePmc = site ? site.pmc === true : (faction !== 'scav' || isShared);
      const both = !coop && sideScav && sidePmc;
      // 主组必须是 **Scav**（2026-12-10 定稿，别再翻回 PMC）：
      // 用户报「工厂 scav 撤离点标记了双倍 —— 3号门/走私者小道显示成绿色的」——
      // 图标完全按 m.group 选（extract_pmc.png 绿 / extract_scav.png 橙），双走点主组挂 PMC
      // 就被画成绿色，Scav 玩家看不到自己的撤离点（中心区/立交桥同样被骂过）。
      // 双走点主组 Scav → 橙色，同时 alsoGroup=PMC → PMC 开关照样能画、PMC 行照样计数。
      const group = coop ? 'extract_shared'
        : sideScav ? 'extract_scav'
          : 'extract_pmc';
      const alsoGroup = both ? 'extract_pmc' : null;
      // 提示里的阵营写中文：双方都能走的写 PMC/Scav，别再造一个"共用"词
      const factionZh = coop ? '合作'
        : both ? 'PMC/Scav'
          : group === 'extract_scav' ? 'Scav' : 'PMC';
      // 撤离条件（储备站 D-2 拉闸这类）：短标签拼进地图文字一眼能看到，
      // 完整句子留在 condition 字段 —— 悬浮提示和点击信息卡里展示
      // 条件由 src/extract-conditions.js 在数据加载时标注好（applyExtractConditions
      // 会把 condition / conditionShort / isRandomExtract 写进每条 extract）——
      // 三层来源：上游 conditions 字符串 + data/extract-conditions.json 人工表 + switches/名字推导。
      const shortLabel = e.conditionShort ? `${e.name} · ${e.conditionShort}` : e.name;
      // 「这个撤离点要拉哪个闸」：上游的 extracts[].switches 永远是空数组，只能查人工表
      // （见 renderer/common/extract-switch-links.js）。查到了就把闸的世界坐标挂在标记上，
      // 点这个撤离点时渲染层据此画一条黄色虚线过去。
      const swLink = switchTargetOf(this.detail.key, e.name, this.detail.switches, e);
      if (swLink) {
        const arr = switchToExtracts.get(swLink.switchName) || [];
        arr.push({ name: e.name, x: e.position.x, z: e.position.z, y: e.position.y });
        switchToExtracts.set(swLink.switchName, arr);
      }
      push(group, e.position.x, e.position.z, e.position.y, `撤离点[${factionZh}]: ${e.name}`,
        {
          // 双方各自都能走的点（网站两栏都列）：Scav 图例行也管着它（任一行开着就画），
          // 计数见 #buildMarkers 的 push()——两边都 +1（用户 2026-12-10 口径）
          ...(alsoGroup ? { alsoGroup } : {}),
          outline: e.outline,
          shortLabel,
          condition: e.condition || null,              // 完整句子（信息卡里展示）
          conditionShort: e.conditionShort || null,    // 短标签（地图文字后面拼）
          isRandomExtract: e.isRandomExtract === true, // 不保证每局可用（信息卡挂红标签）
          // 整块撤离区的高度（跨楼层淡出用）：上游给上下沿，老数据没有就是 null
          top: Number.isFinite(Number(e.top)) ? Number(e.top) : null,
          bottom: Number.isFinite(Number(e.bottom)) ? Number(e.bottom) : null,
          extractName: e.name,                                  // 点开信息卡时按原名查表
          switchTo: swLink ? swLink.to : null,                  // 闸的世界坐标（没有就是 null）
          switchLabel: swLink ? swLink.label : null,
        });
    }
    for (const e of detail.transits || []) {
      const q = p(e.position) || p(e);
      // 文字写清目的地：description 有地名就用它，只写"前往"的用地名表补（"前往塔科夫街区"）
      const label = transitLabel(e, this.mapNames);
      if (q) push('transit', q.x, q.z, q.y, label, { dashed: true, shortLabel: label });
    }
    if (detail.bosses?.length) {
      // 取点规则见 resolveBossSpawns：一个 zone 取「最大簇的质心」，不是数组最后一个点。
      // 概率可能是未知的（boss-fixes.json 里补回来的条目，上游没给数值）：
      // 这时候别显示 0%，干脆不写百分比 —— 标个假的 0% 比不标更误导
      for (const it of resolveBossSpawns(detail)) {
        const pct = it.chance == null ? null : Math.round(it.chance * 100);
        // 显示名先过中文覆盖表（邪教徒），再退回上游名 —— 见 BOSS_NAME_ZH
        const name = bossDisplayName(it.boss && it.boss.normalizedName, it.boss && it.boss.name);
        const isCultist = /sectantPriest|cultist-priest/i.test((it.boss && (it.boss.id || it.boss.normalizedName)) || '');
        const bossLabel = isCultist
          ? `邪教徒据点（祭司${it.cultistWarriors ? ` + ${it.cultistWarriors} 战士` : ''}）${it.nightOnly ? ' · 限定夜间' : ''}${pct == null ? '' : ` · ${pct}%`}`
          : pct == null ? `Boss: ${name}` : `Boss[${pct}%]: ${name}`;
        // 面状刷新范围：**一个 BOSS 一行图例**，按 BOSS 上色 + 虚线描边的多边形
        const bkey = bossGroupKey(it.boss && it.boss.normalizedName, name);
        const bcolor = this.#bossColorMap().get(bkey) || bossGroupColor(bkey);
        if (it.polygon) {
          push(bossAreaGroupKey(it.boss && it.boss.normalizedName), it.pos.x, it.pos.z, it.pos.y,
            `${bossLabel} · 刷新范围`, {
              boss: (it.boss && (it.boss.normalizedName || it.boss.id)) || undefined,
              shortLabel: name,
              polygon: it.polygon,
              floor: it.floor,
              layer: it.layer,
              // 信息卡/tooltip 的「楼层」：面没有高度，能写的就是显式映射的层名
              // （破冰船 'Storage/Security' 这种，比写个 -1 有用）
              floorText: it.layer || null,
              color: bcolor,
            });
          continue;
        }
        push(bkey, it.pos.x, it.pos.z, it.pos.y, bossLabel, {
          boss: (it.boss && (it.boss.normalizedName || it.boss.id)) || undefined,
          shortLabel: isCultist ? '邪教徒据点' : name,
          // 同一 zone 的其余出生槽只画点不写字（见 resolveBossSpawns）
          labelMuted: it.labelMuted === true,
          // 点标记平时用图标，颜色只在没有图标时兜底画圆点 —— 和面/图例保持同色
          color: bcolor,
        });
      }
    }
    // 人工补录的轮机舱钥匙卡（用户实测，坐标来自 manual-key-points.json）
    for (const k of detail.manualKeyPoints || []) {
      const q = p(k.position) || p(k);
      if (!q) continue;
      // 一把钥匙一个分组：图例的「→」只在自己那把钥匙的点里轮换，
      // 否则两颗钥匙共用一个 group，点着点着就跳到另一把去了（用户 2026-12-08 报的）。
      push('manual:key:' + (k.keyId || k.id), q.x, q.z, q.y, k.name || '轮机舱钥匙卡', { keyId: k.keyId || null, note: k.note || null });
    }
    // 出生点：`zoneName` 是游戏内部名（`ZoneStoneBunker` 这种），甚至有一大半是 UUID。
    // 直接用就是「出生点: ZoneStoneBunker」—— 玩家看不懂，而这恰恰有用
    // （森林的 StoneBunker 就是社区说的"邪教地堡"）。见 zone-names.js。
    // 出生点：**PMC / Scav / 共用分开**（用户 2026-11-30：「把 pmc 出生的与 scav 分开」）。
    // 上游 sides 全库只有四种：["scav"] 1850 / ["all"] 755 / ["pmc"] 527 / ["none"] 2。
    // "all" = 玩家和 bot 都能在这儿出生，必须单独一类 —— 塞进 PMC 或 Scav 都是骗人。
    for (const s of detail.spawns || []) {
      if (detail.key === 'icebreaker') continue; // 这张图的 upstream spawns 全是 BOSS 区误标成 scav
      const zn = zoneLabel(s.zoneName);
      const sides = (s.sides || []).map((x) => String(x).toLowerCase());
      const both = sides.includes('all') || (sides.includes('pmc') && sides.includes('scav'));
      const kind = both ? 'all' : sides.includes('pmc') ? 'pmc' : sides.includes('scav') ? 'scav' : null;
      if (!kind) continue;   // ["none"] 是上游占位（全库只有 2 个），画出来只会误导
      const tag = kind === 'pmc' ? 'PMC' : kind === 'scav' ? 'Scav' : 'PMC/Scav';
      push('spawn_' + kind, s.position.x, s.position.z, s.position.y,
        zn ? `${tag} 出生点: ${zn}` : `${tag} 出生点`, { sides: sides.join(',') });
    }
    // 锁标记带上 keyId：点钥匙图标时信息卡要查"这把钥匙怎么获得、本图哪儿能捡到"
    // （见 renderer/map.js 的 fillKeyAcq）。锁类型/是否需供电也一起带上，卡片里直接用。
    for (const l of detail.locks || []) {
      // 车尾箱的钥匙关联上游经常是错的（工厂紧急出口钥匙被挂到 5 张图 30 个车尾箱上，
      // 光立交桥就 13 个）。判据和主进程算「用途」时同一条（见 common/lock-key.js）：
      // 钥匙对不上就**整颗不画** —— 画出来就是告诉用户"这把钥匙能开这儿的车尾箱"，
      // 而用户 2026-11-11 正是照这个发现"立交桥怎么会有工厂紧急出口钥匙的图标"。
      if (!trustLockKey(l.lockType, l.key?.name, detail.key)) continue;
      // 上游有时把 key.name 直接写成 id（实测灯塔 328.6, 6.0, 487.2 那扇门就是
      // `6a8d581fe74010bf70069d83`）。这种情况下地图上别显示一串十六进制 ——
      // 用「钥匙」占位，等点开卡片时主进程 keyInfo 拿到真名再把标题换掉（见 fillKeyAcq）。
      const keyNameRaw = String(l.key?.name || '');
      const nameIsId = /^[0-9a-f]{16,}$/i.test(keyNameRaw);
      push('lock', l.position.x, l.position.z, l.position.y,
        nameIsId ? `钥匙锁: ${l.lockType || 'door'}` : `钥匙锁: ${keyNameRaw} (${l.lockType || 'door'})`, {
          shortLabel: nameIsId ? '钥匙' : keyNameRaw,
          keyId: l.key?.id || null,
          keyShort: l.key?.shortName || null,
          lockType: l.lockType || 'door',
          needsPower: l.needsPower === true,
          layer: l.layer || null,
        });
    }
    // 钥匙「100% 刷新点」（用户 2026-12-09）：detail.keySpawns 由 main.js 的 mergedDump()
    // 从 data/key-spawns.json 挂上来（tools/fetch-key-spawns.js 生成），每条带实拍图。
    // 描述原文「三个刷点，每一局百分百刷新在其中一个地方」—— 必刷，但具体落在哪个点看局。
    for (const sp of detail.keySpawns || []) {
      if (!sp || !Number.isFinite(Number(sp.x)) || !Number.isFinite(Number(sp.z))) continue;
      const keyName = sp.key || sp.title || '钥匙';
      const no = Number(sp.floor);
      push('keyspawn', Number(sp.x), Number(sp.z), 0, `钥匙刷新点: ${keyName}`, {
        keyId: sp.keyId || null,
        spawn: sp,
        // eftarkov 层号 '3' / '-1'…；认不出（英文层名）就置空，按"同层"显示
        floor: sp.floor !== '' && Number.isFinite(no) ? no : null,
        // 破冰船那种"层号对不上底图"的图：优先用 floorLayer 的层名精确比楼层
        // （用户 2026-12-10：轮机舱钥匙卡=医务室、载员舱=健身房/食堂、C-1=舰桥）。
        // 只给数字层号的话 floorNoOf('Infirmary') 认不出来 → 每层都画。
        layer: sp.floorLayer ? String(sp.floorLayer) : null,
        shortLabel: `钥匙刷新点 · ${keyName}`,
      });
    }
    for (const sw of detail.switches || []) {
      const q = p(sw.position) || p(sw);
      if (!q) continue;
      // extractTo：拉这个闸能开哪些撤离点（通常一个，极端情况多个）。点闸时反向画黄虚线。
      const opens = switchToExtracts.get(sw.name) || [];
      push('switch', q.x, q.z, q.y, `开关: ${sw.name}`, {
        shortLabel: sw.name,
        switchName: sw.name,
        extractTo: opens,
        condition: opens.length
          ? (opens.length === 1
            ? `拉闸后开启「${opens[0].name}」`
            : `拉闸后开启 ${opens.length} 个撤离点：${opens.map((e) => e.name).join('、')}`)
          : null,
      });
    }
    for (const h of detail.hazards || []) {
      const q = p(h.position) || p(h);
      if (q) push('hazard', q.x, q.z, q.y, `危险: ${h.name || h.hazard?.name || ''}`, { shortLabel: h.name || h.hazard?.name });
    }
    // 狙击手 Scav 刷新点：只用 `spawns` 里 sides=scav 且 categories 同时含 bot/sniper 的点。
    // **不能用 hazards 里的 hazardType=sniper** —— 那是狙击枪的射击危险区（带 outline），
    // 不是 scav 站的位置（用户 2026-12-06：照那个画"错得非常离谱"）。
    for (const s of detail.spawns || []) {
      if (detail.key === 'icebreaker') continue;
      const cats = (s.categories || []).map((c) => String(c).toLowerCase());
      if (!cats.includes('sniper') || !cats.includes('bot')) continue;
      if (!(s.sides || []).includes('scav')) continue;
      const q = p(s.position) || p(s);
      if (!q) continue;
      push('sniperScav', q.x, q.z, q.y, '狙击手 Scav 刷新点', {
        shortLabel: '狙击手 Scav', zoneName: s.zoneName || '',
      });
    }
    for (const lc of detail.lootContainers || []) {
      const name = lc.lootContainer?.name || '物资';
      // 物资箱（保险箱/银行保险箱…）带上楼层：楼多的图里"这个保险箱在几楼"是刚需
      const pos = lc.position || {};
      push('loot:' + (lc.lootContainer?.normalizedName || name), pos.x, pos.z, pos.y, `物资箱: ${name}`, { color: '#facc15', shortLabel: name, floorText: this.#floorText({ x: pos.x, z: pos.z, y: pos.y }) });
    }
    // 破冰船不画散落物资，也不画上游把 BOSS 区误标成 scav 的出生点
    // （用户 2026-12-08：这图没 scav 出生点）。
    // 散落物资（用户 2026-12-09）：不再按"高价值/普通"拆两个图例项 —— 所有散落点都画，
    // 图例那一栏按"这一格能刷什么类型的物品"分行（loose:<类型名>，类型来自 economy-dump 的图鉴分类）。
    // 一个点只有一颗标记，点开能看到这一格具体会刷哪些物品（map.js 的信息卡）。
    const noLoose = detail.key === 'icebreaker';
    const lootMeta = detail.looseItemMeta || {};
    for (const lc of noLoose ? [] : (detail.lootLoose || [])) {
      const q = p(lc.position);
      if (!q) continue;
      const items = [];
      const cats = new Set();
      for (const ref of lc.items || []) {
        const id = ref && ref.id;
        if (!id) continue;
        const mm = lootMeta[id] || {};
        if (mm.c) cats.add(mm.c);
        items.push({ id, name: mm.n || id, short: mm.s || '', cat: mm.c || '' });
      }
      push('loose', q.x, q.z, q.y, `散落物资 · 可能刷 ${items.length} 种`, {
        color: '#facc15',
        loose: { items, cats: [...cats] },
        shortLabel: '散落物资',
      });
    }
    // 可收集玩偶刷新点（Scav / PMC / Prapor 娃娃…）：数据来自散落物资点的战利品池，
    // 由 mergedDump() 算好挂到 detail.dolls。格子里的玩偶是"可能刷出"，不是必出。
    // **放在散落物资之后建**：标记按数组顺序往图层里 append，后建的盖在上面 ——
    // 玩偶点本身也是散落点的一个子集，同一点上两张标记会重叠，用户要玩偶的
    // 粉色图章露在上面（2026-12-10「把玩偶的渲染图层调到散落物资上面」）。
    for (const d of detail.dolls || []) {
      if (!d || !Number.isFinite(Number(d.x)) || !Number.isFinite(Number(d.z))) continue;
      const names = (d.items || []).map((it) => it.name).filter(Boolean);
      // 楼层虚化（用户 2026-12-10）：网站给的 `floor` 是层号（'1'/'2'/'3'/'-1'），
      // 但像素 y 不能当世界高度 —— 原来 y=0 让所有玩偶点落在地面层，切到 2/3 层整批消失。
      // 按层号反查本图的层名/层 key，塞进 m.layer（#markerFloorLayer 优先读它）：
      // 同层实色、异层虚化或隐藏，点击也能跳到对应层。认不出层号就留空，按坐标判（不误藏）。
      const floorNo = Number(d.floor);
      const floorLayer = Number.isFinite(floorNo) && String(d.floor || '') !== ''
        ? (this.layers.find((l) => l && (l.key || l.name) && floorNoOf(l.name || l.key) === floorNo)
          || null)
        : null;
      push('doll', Number(d.x), Number(d.z), Number(d.y) || 0,
        `玩偶刷新点: ${names.slice(0, 3).join('、')}${names.length > 3 ? ' 等' : ''}`, {
          doll: d,
          floor: floorLayer ? floorNo : null,
          layer: floorLayer ? (floorLayer.svgLayer || floorLayer.name) : null,
          shortLabel: `玩偶 ×${names.length || 1}`,
        });
    }
    for (const w of detail.stationaryWeapons || []) push('weapon', w.position.x, w.position.z, w.position.y, `固定武器: ${w.stationaryWeapon?.name}`, { shortLabel: w.stationaryWeapon?.name });
    // BTR 站点（1.1.5.0 灯塔/森林/街区新增；字段为扁平的 x/y/z）
    for (const b of detail.btrStops || []) {
      const q = p(b.position) || p(b);
      if (q) push('btrStop', q.x, q.z, q.y, `BTR站点: ${b.name || b.id}`, { shortLabel: b.name || 'BTR站点', btrId: b.id });
    }
    for (const lb of detail.labels || []) {
      const [x, z] = lb.position;
      // 高度用上游给的高度区间算（以前写死 0，整张图的地名全被当成地面层）
      // 室内/户外分成两组：顶栏"商场店名"开关只关室内那批（见 isUpperLabel）
      push(isUpperLabel(lb) ? 'labelUpper' : 'label', x, z, labelHeight(lb), lb.text, { color: 'rgba(255,255,255,0.75)', size: 'label' });
    }
    this.markerCounts = counts;
    // 每个组在地图上实际用到哪些图标（图例按这个显示，保证"地图上看到的图标图例里都有"：
    // 出生点分 PMC/Scav、Boss 每个头目一张、散落物资分高价值……）
    const iconCounts = {};
    for (const m of out) {
      const ic = this.#iconFor(m);
      if (!ic) continue;
      if (!iconCounts[m.group]) iconCounts[m.group] = new Map();
      iconCounts[m.group].set(ic, (iconCounts[m.group].get(ic) || 0) + 1);
    }
    this.markerIcons = iconCounts;
    return out;
  }

  /** Boss 分组的中文名（从已建好的标记里取，标记上带 shortLabel） */
  #bossLabelOf(key) {
    const hit = (this.markerCache || []).find((m) => m && m.group === key);
    if (hit && hit.shortLabel) return hit.shortLabel;
    const norm = String(key == null ? '' : key).replace(/^(?:bossArea|boss):/i, '').toLowerCase();
    if (!norm) return 'Boss';
    // 只有面状范围、没有点标记的 BOSS：markerCache 里根本没有 `boss:<norm>` 这一组，
    // 以前直接回退成内部 id —— 图例上就是「cultist-priest · 刷新范围」这种鬼东西
    // （用户 2026-12-08：「cultist 翻译成邪教徒」）。名字从 detail.bosses 里按
    // normalizedName 找，找不到再看面状数据自带的 title（eftarkov 的中文标题）。
    for (const b of (this.detail && this.detail.bosses) || []) {
      const n = b && b.boss && String(b.boss.normalizedName || '').toLowerCase();
      if (n && n === norm) return bossDisplayName(n, b.boss.name);
    }
    for (const a of (this.detail && this.detail.bossAreas) || []) {
      if (String(a && a.boss || '').toLowerCase() !== norm) continue;
      if (a.title) return bossDisplayName(norm, a.title);
    }
    return bossDisplayName(norm, '');
  }

  /** 图例要显示的图标（按出现次数排序，最多 3 个）；没有素材时退化成静态映射/圆点 */
  #legendIcons(key) {
    const m = this.markerIcons && this.markerIcons[key];
    const list = m ? [...m.entries()].sort((a, b) => b[1] - a[1]).map(([f]) => f) : [];
    if (list.length) return list.slice(0, 3);
    const one = this.#legendIcon(key);
    return one ? [one] : [];
  }

  /**
   * 这张图的 BOSS 配色表：`boss:<normalizedName>` -> 颜色。
   *
   * **图例和地图标记共用这一份**。用户 2026-12-08 说「boss 没区分」——面状刷新范围
   * 如果各画各的颜色，就会出现"图例里 Reshala 是红的、图上一片绿"这种对不上的情况。
   *
   * 先把 id **排序**再去重：`bossLegendColors` 是按传入顺序占色的，不排序的话
   * 同一张图两次调用（一次建标记、一次建图例）可能给出不同结果。
   * 排序后结果只跟这张图有哪些 BOSS 有关，跟谁先被遍历到无关。
   */
  #bossColorMap() {
    const key = this.detail && this.detail.id;
    if (this._bossColors && this._bossColorsFor === key) return this._bossColors;
    const ids = [];
    for (const b of (this.detail && this.detail.bosses) || []) {
      const n = b && b.boss && b.boss.normalizedName;
      if (n) ids.push(bossGroupKey(n));
    }
    ids.sort();
    this._bossColors = bossLegendColors(ids);
    this._bossColorsFor = key;
    return this._bossColors;
  }

  /**
   * 图例：按大类分组，每组都有"批量显示/隐藏"的组开关；会写字的组还带 text=true
   * （组头据此显示 "Aa" 文字开关，见 LEGEND_TEXT_GROUPS）。
   * @returns {Array<{id:string,label:string,text:boolean,items:Array<{id:string,label:string,color?:string,count:number,icon?:string}>}>}
   */
  getLegend() {
    if (!this.detail) return [];
    if (!this.markerCache) this.markerCache = this.#buildMarkers();
    const counts = this.markerCounts || {};    const entry = (key) => {
      const d = MARKER_GROUPS[key];
      if (!counts[key] || !d) return null;
      const icons = this.#legendIcons(key);
      return { id: key, label: d.label, color: d.color, count: counts[key], icon: icons[0] || null, icons };
    };
    const groups = [];

    // 0) 任务标记（玩家勾选的任务：区域 + 物品刷新点）—— 地图上画了就必须在图例里有
    // 只统计"真的会画出来"的那部分（被队友开关关掉的、或者合并后不可见的都不算）
    const drawn = (this.questItems || []).filter((it) => this.#questVisible(it));
    const questZones = drawn.reduce((n, it) => n + (it.zones || []).length, 0);
    const questSpots = drawn.reduce((n, it) => n + (it.spots || []).length, 0);
    const questItems = [
      { id: 'quest:zone', label: '任务区域', count: questZones, swatch: 'zone', color: '#f59e0b' },
      { id: 'quest:spot', label: '任务物品刷新点', count: questSpots, swatch: 'spot', color: '#f59e0b' },
    ];
    // 击杀区（用户 2026-12-09：从侧边栏的地图开关挪成「任务标记」下的一个图例项）。
    // 计数用 syncQuestLayer 报上来的总数（**关了也要显示**：不然不知道本图有没有击杀区）；
    // 开关状态由 groupVisible('quest:kill') 读 showKill。
    const killTotal = (this.questKill ? this.questKill.zones + this.questKill.spots : 0);
    if (killTotal > 0) {
      questItems.push({
        id: 'quest:kill',
        label: '击杀区',
        count: killTotal,
        swatch: 'zone',
        color: '#ef4444',
      });
    }
    // 队友勾选的任务：每人一项「XX勾选的任务」（同一个任务两人都勾了只画一次，计数按任务数）。
    // 计数只算**真的会画出来**的那些（关掉他那项以后，只被他勾的任务不画了，计数就要跟着掉）
    for (const [pid] of this.questPeers || []) {
      const peer = (this.peers || []).find((p) => p && p.id === pid) || null;
      const name = peer ? peerLegendLabel(peer, this.peers) : pid;
      const count = drawn.reduce((n, it) => n + ((it.peers || []).includes(pid) ? 1 : 0), 0);
      questItems.push({
        id: `quest:peer:${pid}`,
        label: `${name}勾选的任务`,
        count,
        swatch: 'zone',
        color: peerColor(pid),
      });
    }
    // 每个已勾选任务的任务名称也列在图例里（用户要求"放在任务标记一栏下头"）：
    // 作为组的 names 附加字段，**不进 items** —— items 那批带开关/计数/「→」按钮，
    // 任务名只是说明文字，不引入一套"按任务隐藏"的新机制，也不干扰组头的全选统计。
    for (const it of drawn) {
    }
    groups.push({ id: 'g-quest', label: '任务标记', items: questItems });

    // 0b) 玩家 · 轨迹
    groups.push({
      id: 'g-player',
      label: '玩家 · 轨迹',
      items: [
        { id: 'player', label: '玩家位置', count: this.player ? 1 : 0, swatch: 'player', color: '#22d3ee' },
        { id: 'trail', label: '移动轨迹', count: (this.trail || []).length, swatch: 'trail', color: '#22d3ee' },
      ],
    });

    // 0c) 手动标注（画笔/路径/箭头/圆/矩形）
    groups.push({
      id: 'g-anno',
      label: '手动标注',
      items: [{ id: 'anno', label: '我的标注', count: (this.annos || []).length, swatch: 'pen', color: '#f87171' }],
    });

    // 0d) 房间成员：位置 / 轨迹 / 绘图 **三个独立分组**，每组一人一行
    //（地图上画了谁、画了哪一类，这里就一定能单独关掉 —— 硬约束）
    if (this.peers && this.peers.length) {
      const annos = this.peerAnnos || [];
      const onMapOf = (p) => !!(p.pos && (!p.pos.map || !this.detail || p.pos.map === this.detail.id));
      const labelOf = (p) => peerLegendLabel(p, this.peers);
      groups.push({
        id: 'g-room-pos',
        label: '队友位置',
        items: this.peers.map((p) => ({
          id: `peer:pos:${p.id}`,
          label: labelOf(p),
          color: peerColor(p.id),
          count: onMapOf(p) ? 1 : 0,
          swatch: 'peer',
          initial: peerInitial(p.nick),
          when: p.pos ? relTime(p.at || p.pos.ts) : '',
        })),
      });
      groups.push({
        id: 'g-room-trail',
        label: '队友轨迹',
        items: this.peers.map((p) => ({
          id: `peer:trail:${p.id}`,
          label: labelOf(p),
          color: peerColor(p.id),
          count: onMapOf(p) && Array.isArray(p.pos.trail) ? p.pos.trail.length : 0,
          swatch: 'trail',
        })),
      });
      groups.push({
        id: 'g-room-anno',
        label: '队友绘图',
        items: this.peers.map((p) => ({
          id: `peer:anno:${p.id}`,
          label: labelOf(p),
          color: peerColor(p.id),
          count: annos.filter((a) => a && a.owner === p.id).length,
          swatch: 'pen',
        })),
      });
    }

    // 1) 撤离 · 转移 · 交通（BTR 站点也是载具上下车点）
    //    四类撤离点按用户口径排：Scav → PMC → 合作 → 转移点
    groups.push({
      id: 'g-extract', label: '撤离 · 转移 · 交通',
      items: ['extract_scav', 'extract_pmc', 'extract_shared', 'transit', 'btrStop'].map(entry).filter(Boolean),
    });
    // 2) Boss · 出生点（威胁分布）—— **一个 BOSS 一行**（用户 2026-11-21：
    //    「把每个 BOSS 单独做成图例，邪教徒、游荡者什么的都分开」）。
    //    按数量从多到少排，方便一眼看出这张图谁最活跃。
    const bossItems = [];
    for (const key of Object.keys(counts)) {
      if (!key.startsWith('boss:')) continue;
      const icons = this.#legendIcons(key);
      bossItems.push({
        id: key, label: this.#bossLabelOf(key), color: bossGroupColor(key),
        count: counts[key], icon: icons[0] || null, icons,
      });
    }
    bossItems.sort((a, b) => b.count - a.count || String(a.label).localeCompare(String(b.label), 'zh'));
    // 同图去重：哈希会撞（海岸线的 Knight 和守军），两个 BOSS 同色比没颜色更糟
    const bossColors = this.#bossColorMap();
    for (const it of bossItems) it.color = bossColors.get(it.id) || it.color;

    // 面状刷新范围：**一个 BOSS 一行**（用户 2026-12-08「按不同 boss 做图例项」）。
    // 标签写成「Reshala · 刷新范围」，图例图标直接用**这只 BOSS 的头像** ——
    // 用户 2026-12-08：「图例项里面显示 boss 头像，别显示带色区域了」。
    // 面本身已经统一成浅色粗虚线（不再按 BOSS 上色），色块在图例里既不像面、
    // 也不像点，换成头像才一眼对得上"这一片归谁"。
    const areaItems = [];
    for (const key of Object.keys(counts)) {
      if (!isBossAreaGroup(key)) continue;
      const norm = key.slice(key.indexOf(':') + 1);
      const bkey = `boss:${norm}`;
      const areaIcon = this.#bossAreaIcon({ boss: norm });
      areaItems.push({
        id: key,
        label: `${this.#bossLabelOf(bkey)} · 刷新范围`,
        color: bossColors.get(bkey) || bossGroupColor(bkey),
        count: counts[key],
        icon: areaIcon,
        icons: areaIcon ? [areaIcon] : [],
      });
    }
    areaItems.sort((a, b) => b.count - a.count || String(a.label).localeCompare(String(b.label), 'zh'));
    groups.push({
      id: 'g-threat', label: 'Boss · 出生点',
      items: [
        // 面状刷新范围：一个 BOSS 一行（用户 2026-12-08「按不同 boss 做图例项」），
        // 排在最前是因为它最粗 —— 先看"哪一片归谁"，再看具体点位
        ...areaItems,
        ...bossItems,
        ...['boss', 'spawn_pmc', 'spawn_scav', 'spawn_all', 'sniperScav'].map(entry).filter(Boolean),
      ],
    });
    // 3) 钥匙锁 · 开关（开门/机关）
    // 钥匙刷新点重新上地图（用户 2026-12-09）：改数据源为 eftarkov 地图页「钥匙刷新点」
    // 分类（有坐标 + 层号 + 实拍图），单独一行「钥匙刷新点」，挂在这一大类下面。
    // （2026-12-02 那次下掉是因为当时只有 Fandom 的文字、没有坐标 —— 现在有坐标了。）
    groups.push({
      id: 'g-access', label: '钥匙锁 · 开关',
      items: ['lock', 'switch'].map(entry).filter(Boolean).concat(
        counts.keyspawn ? [{ id: 'keyspawn', label: '钥匙刷新点', color: '#f59e0b', count: counts.keyspawn }] : [],
      ).concat(
        (this.detail.manualKeyPoints || []).map((k) => {
          const id = 'manual:key:' + (k.keyId || k.id);
          return counts[id] ? { id, label: k.name || '钥匙获取点', color: '#f0abfc', count: counts[id] } : null;
        }).filter(Boolean),
      ),
    });
    // 3b) 玩偶刷新点 2026-12-10 并进「物资」（用户：不再作为一个图例类，合并为同一个）。
    // 数据源换成 eftarkov 实标点，站点写明所有点刷的是同一批玩偶 —— 一个 `doll` 开关管全部，
    // 不再按娃娃种类拆行。图例行本身在下面 g-loot 里构造（这里只留注释说明去哪了）。
    // 4) 危险 · 固定武器
    groups.push({
      id: 'g-hazard', label: '危险 · 固定武器',
      items: ['hazard', 'weapon'].map(entry).filter(Boolean),
    });

    // 6) 物资（用户 2026-12-10：「把『物资箱』改为『物资』」）
    const loot = [];
    for (const key of Object.keys(counts)) {
      if (!key.startsWith('loot:')) continue;
      const name = key.slice(5);
      const icons = this.#legendIcons(key);
      loot.push({ id: key, label: this.#zhLootName(name), color: '#facc15', count: counts[key], icon: icons[0] || null, icons });
    }
    // 玩偶刷新点作为「物资」里的一行：图标用 Scav 玩偶（doll.webp），一个开关管全部点。
    if (counts.doll) {
      loot.unshift({
        id: 'doll', label: '玩偶刷新点', count: counts.doll,
        color: '#f0abfc', icon: this.iconSet && this.iconSet.has('doll') ? 'doll.webp' : null,
      });
    }
    if (loot.length) groups.push({ id: 'g-loot', label: '物资', items: loot });

    // 6b) 散落物资（用户 2026-12-09：「散落物资重新开一栏图例，里面放不同类型的物品，
    // 逻辑类似于娃娃刷点」）—— **单独一大类**，一行一种物品类型（loose:<类型名>）。
    // 勾掉某一类 = 所有只刷这一类的散落点不再画；一个点可能同时刷好几类，
    // 只要还有任一类勾着就照画（和娃娃刷点一个规则）。点击标记能看到这一格具体刷什么。
    // 数据侧由 main.js mergedDump() 用 economy-dump 的图鉴分类算好挂 detail.looseCats。
    const looseCats = Array.isArray(this.detail.looseCats) ? this.detail.looseCats : [];
    if (looseCats.length) {
      groups.push({
        id: 'g-loose',
        label: '散落物资',
        items: looseCats.map((c, i) => ({
          id: 'loose:' + c.name,
          label: c.name,
          color: ['#facc15', '#fbbf24', '#f59e0b', '#fcd34d', '#fde68a', '#eab308'][i % 6],
          count: c.count,
          icon: this.#legendIcons('loose')[0] || null,
        })),
      });
    } else {
      // 老数据（没有 looseCats 字段）退回整组一个开关，别让这张图完全没有散落物资图例。
      const loose = entry('loose');
      if (loose) groups.push({ id: 'g-loose', label: '散落物资', items: [loose] });
    }

    // 7) 地名（户外 + 室内；室内那行只在真有室内地名时才出现 —— entry 计数为 0 会返回 null）
    groups.push({ id: 'g-label', label: '地名', items: ['label', 'labelUpper'].map(entry).filter(Boolean) });

    // text：这一大类在地图上到底写不写字（只有会写字的组头才给 "Aa" 开关，别给点了没反应的控件）
    return groups.filter((g) => g.items.length > 0).map((g) => ({ ...g, text: LEGEND_TEXT_GROUPS.has(g.id) }));
  }

  #zhLootName(raw) {
    const map = {
      safe: '保险箱', 'bank-safe': '银行保险箱', jacket: '夹克衫', 'dead-scav': 'Scav尸体', 'dead-civilian': '平民尸体',
      drawer: '抽屉', 'duffle-bag': '旅行包', 'medbag-smu06': '医疗物资', medcase: '医疗箱', crate: '物资箱',
      'weapon-box': '武器箱', toolbox: '工具箱', 'plastic-suitcase': '塑料手提箱', 'cash-register': '收银机',
      'grenade-box': '手雷箱', 'pc-block': '电脑组', 'buried-barrel-cache': '掩埋桶藏点', 'ground-cache': '地面藏点',
      'wooden-crate': '木箱', 'wooden-ammo-box': '木弹药箱', 'pmc-body': 'PMC尸体', 'technical-supply-crate': '技术物资箱',
      'medical-supply-crate': '医疗物资箱', 'ration-supply-crate': '口粮物资箱', 'metal-crate': '金属箱', 'safe-2': '保险箱',
      'rusty-box': '锈铁箱', 'plastic-crate': '塑料箱', 'bodily-cache': '藏匿点', 'сache': '掩埋桶', 'medcase-2': '医疗箱',
    };
    const key = String(raw).toLowerCase().trim().replace(/\s+/g, '-');
    return map[key] || map[String(raw).toLowerCase()] || raw;
  }

  // ------------------------------------------------------------------ Sync
  getViewport() {
    return { cx: this.view.cx, cy: this.view.cy, scale: this.view.scale, rot: this.view.rot };
  }

  setViewport(vp) {
    if (!vp) return;
    this.view.cx = vp.cx; this.view.cy = vp.cy; this.view.scale = vp.scale; this.view.rot = vp.rot || 0;
    this.#renderTransform();
    this.#renderOverlay();
    // 这里**不**记倍率：自动缩放（按玩家位置算）、雷达按半径重设、定位到某点都走这条路径，
    // 记了就会把用户手动调的倍率覆盖掉（见 #zoomAt 里的注释）。
  }

  /**
   * 容器（地图根节点）尺寸变了：按**新尺寸**重算 viewBox 与世界变换，再重画覆盖层。
   *
   * 为什么必须做：底图 SVG 靠 viewBox 决定坐标系，覆盖层（标记/玩家/轨迹/标注）用的是
   * 屏幕像素坐标 —— 两者都是"渲染那一刻"按 getBoundingClientRect 算的。窗口变大后不重算，
   * 底图会被 preserveAspectRatio 整体缩放并居中、覆盖层却停在旧坐标，
   * 于是"地图背景与图例/标记错位"。连续 resize（拖边框）用 rAF 合并：一个尺寸只重画一次。
   */
  handleResize() {
    if (this._resizeRaf) return;
    this._resizeRaf = requestAnimationFrame(() => {
      this._resizeRaf = 0;
      if (!this.svg) return;
      this.#renderTransform();
      // 尺寸变化必须**立刻**重画：底图刚按新尺寸写完 viewBox，覆盖层要是等下一帧，
      // 中间会有一帧"底图已缩放、标记还在旧坐标"的错位（验收里表现为玩家标记偏在旧中心）。
      this.#renderOverlayNow();
    });
  }

  #emitView() {
    if (this.onViewChange) this.onViewChange(this.getViewport());
    // 不记倍率：拖动/跟随都会走到这里，缩放没变；变了也是程序算的，不是用户调的
  }

  /**
   * 把"用户手动调的倍率"记到这张图名下。
   *
   * **只有用户手势能调它**（#zoomAt：滚轮 / 双击 / 雷达转发的滚轮）。
   * 程序自己算出来的缩放（定位自动缩放、雷达按半径重设、定位到某点）一律不记 ——
   * 以前 setViewport / #emitView 也记，结果用户调好倍率、下一次定位就被自动值覆盖，
   * 重启后一看"记录又丢了"。
   *
   * 同步写、不防抖：滚轮一格一个事件，频率很低，没必要攒；
   * 而防抖会留下"调完马上关软件就丢"的窗口（用户反馈过）。
   */
  #rememberScale() {
    if (!this.scaleStore || !this.detail) return;
    const s = this.view.scale;
    if (!(s > 0) || s === this._scaleSaved) return;
    // 存之前先过一遍合理性：容器还没布局（宽高 0）时算出来的倍率、或者别的什么路径塞进来的
    // 极小值，一旦存下来就是"这张图永远打不开"。
    if (s < Math.max(0.02, (this.refScale || 0) * 0.4)) return;
    this._scaleSaved = s;
    const v = this.scaleStore.set(this.detail.id, s);
    this.#diag(`save ${this.detail.id} = ${v}`);
  }

  /** 诊断日志（进 userData/app.log）：记录类问题只能靠现场日志定位 */
  #diag(text) {
    try {
      if (typeof window !== 'undefined' && window.api && window.api.logToApp) {
        window.api.logToApp(`[scale] ${this.mini ? 'mini' : 'main'} ${text}`);
      }
    } catch { /* 日志失败不影响功能 */ }
  }

  getMapPixelBounds() { return this.px; }
  getProjection() { return this.proj; }
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------
function ns() { return 'http://www.w3.org/2000/svg'; }

/** 标注线宽钳制（1~20） */
/**
 * 一笔标注的 id：时间戳(36 进制) + 随机尾巴。
 * 房间联机靠它做增删同步与服务端的 owner 校验，所以必须稳定、且字符集安全
 * （服务端的 id 正则只放行 [A-Za-z0-9_-]，长度 ≤40）。
 */
/**
 * 雷达边缘指示：把圆外的点按**同样的方位**拉到半径 R 的圆边上。
 *
 * 雷达（圆形小地图）是固定显示半径的，队友跑出范围后如果照原样画，
 * 标记就直接跑到窗口外面看不见了 —— 拉到边上并标出方位，才知道"人在哪个方向"。
 * 返回 {x, y, clamped, bearing}，bearing 是屏幕坐标系下的方位角（度）。
 */
export function clampToRadar(sx, sy, cx, cy, R) {
  const dx = sx - cx;
  const dy = sy - cy;
  const d = Math.hypot(dx, dy);
  const bearing = (Math.atan2(dy, dx) * 180) / Math.PI;
  if (!Number.isFinite(d) || d <= R || d === 0) return { x: sx, y: sy, clamped: false, bearing };
  const k = R / d;
  return { x: cx + dx * k, y: cy + dy * k, clamped: true, bearing };
}

export function makeAnnoId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function clampAnnoWidth(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 4;
  return Math.max(1, Math.min(20, Math.round(n)));
}

/**
 * 雷达（圆形小地图）上显示标注的三种模式：
 *   off  = 不显示；mine = 只显示我画的；all = 我的 + 队友的（默认）
 */
export const MINI_ANNO_MODES = ['off', 'mine', 'all'];

/** 位置比较精度（米）：小于它就算"同一次定位"（浮点噪声，不是真的挪动了） */
export const POS_EPS = 0.001;

/**
 * 新的一次定位到了：要不要把视野偏移归零（让玩家回到圆心）？
 *
 * 为什么需要这个：Ctrl + 拖动可以平移圆盘里的地图（"往旁边多看两眼"），
 * 那个偏移会一直留着 —— 于是之后再按截图键定位，玩家就停在偏心位置、不再回中
 * （用户报的"雷达拖动后再定位没自动居中"）。
 * 平移只是临时的查看，**新的一次定位理应重新居中**（前提是「定位后自动居中」开着）。
 *
 * 只有"位置真的变了"才算新定位：状态推送很频繁（拖动窗口、切图例、改设置都会推），
 * 那种情况下不能把用户刚平移出来的视野又拉回去。
 */
export function shouldRecenterOnPosition(prev, next, autoCenter) {
  if (autoCenter === false) return false;   // 用户明确关掉了"定位后自动居中"
  if (!next) return false;
  if (!prev) return true;                   // 第一次定位：必须居中
  return Math.abs(next.x - prev.x) > POS_EPS || Math.abs(next.z - prev.z) > POS_EPS;
}

/**
 * 这次状态推送是不是「新的一次定位」？决定要不要把 Ctrl 平移出来的视野偏移归零。
 *
 * 主进程每处理一张**新截图**都会刷新 state.positionAt —— 哪怕你站着没动、坐标一模一样。
 * 所以以它为准：只比坐标的话，「拖动雷达之后在原地再按一次截图键」会被当成普通状态推送，
 * 偏移不归零、玩家停在偏心位置（用户报的那条）。反过来，拖动窗口 / 切图例 / 改设置推的是
 * 同一份 positionAt，不会把刚平移出来的视野拉回去。
 *
 * positionAt 缺失时（老主进程 / 单测构造的状态）退回坐标比较。
 *
 * @param {number|null} prevAt 上一次的 positionAt
 * @param {number|null} nextAt 本次的 positionAt
 * @param {object|null} prevPos 上一次的玩家位置
 * @param {object|null} nextPos 本次的玩家位置
 * @param {boolean} autoCenter 「定位后自动居中」是否开着
 */
export function isNewLocation(prevAt, nextAt, prevPos, nextPos, autoCenter) {
  if (autoCenter === false) return false;   // 开关关着：任何推送都不抢视野
  const at = Number(nextAt);
  if (nextAt != null && Number.isFinite(at)) {
    const was = Number(prevAt);
    if (prevAt == null || !Number.isFinite(was)) return true; // 第一次定位
    return at !== was;                                      // 新截图 -> 新事件（坐标是否变都算）
  }
  return shouldRecenterOnPosition(prevPos, nextPos, autoCenter);
}

/** 归一化雷达标注模式：认不出来的一律回默认 'all'（老配置里没这个字段） */
export function normalizeMiniAnnoMode(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return MINI_ANNO_MODES.includes(s) ? s : 'all';
}

/**
 * 雷达实际要画的两组标注（自己的 / 队友的）。
 * 非数组一律当空处理（广播里的 room 快照可能缺字段）。
 */
export function filterAnnosForMini(mode, myAnnos, peerAnnos) {
  const mine = Array.isArray(myAnnos) ? myAnnos : [];
  const peers = Array.isArray(peerAnnos) ? peerAnnos : [];
  const m = normalizeMiniAnnoMode(mode);
  if (m === 'off') return { mine: [], peers: [] };
  if (m === 'mine') return { mine, peers: [] };
  return { mine, peers };
}

/**
 * 椭圆：拖拽的两个对角点 = 外接矩形的对角，椭圆内接其中（QQ 截图那种画法）。
 * 世界坐标里算（投影是"旋转 + 等比缩放"，所以世界轴对齐的包围盒采样成多边形再投影，
 * 在任何 coordinateRotation 下都能正确画出椭圆）。
 */
export function annoEllipseFromCorners(a, b) {
  const p = a || { x: 0, z: 0 };
  const q = b || p;
  return {
    cx: (p.x + q.x) / 2,
    cz: (p.z + q.z) / 2,
    rx: Math.abs(q.x - p.x) / 2,
    rz: Math.abs(q.z - p.z) / 2,
  };
}

/**
 * Shift 约束：把对角点补成**正方形**包围盒（画出来就是正圆）。
 * 取两条边里较长的那条当边长，方向沿用原来的拖拽方向。
 */
export function squareCorner(a, b) {
  const p = a || { x: 0, z: 0 };
  const q = b || p;
  const side = Math.max(Math.abs(q.x - p.x), Math.abs(q.z - p.z));
  const sx = q.x - p.x < 0 ? -1 : 1;
  const sz = q.z - p.z < 0 ? -1 : 1;
  return { x: p.x + sx * side, z: p.z + sz * side };
}

/** 点到线段的距离（橡皮命中判定用） */
export function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** 点到折线/多边形边界的最小距离 */
export function polylineHitDistance(points, x, y, closed = false) {
  let best = Infinity;
  for (let i = 1; i < points.length; i++) {
    best = Math.min(best, distToSegment(x, y, points[i - 1].x, points[i - 1].y, points[i].x, points[i].y));
  }
  if (closed && points.length > 2) {
    const a = points[points.length - 1];
    const b = points[0];
    best = Math.min(best, distToSegment(x, y, a.x, a.y, b.x, b.y));
  }
  return best;
}

/** 点是否在多边形内（射线法；椭圆/矩形的"内部也算命中"用） */
export function pointInPolygon(points, x, y) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const xi = points[i].x;
    const yi = points[i].y;
    const xj = points[j].x;
    const yj = points[j].y;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * `meters` 米的世界距离在 scale=1 时对应多少屏幕像素（用于"半径 N 米铺满视口"的换算）。
 * 必须用屏幕距离（hypot）而不是单看 x/y 分量：像工厂这种 coordinateRotation=90° 的地图，
 * +x 的世界偏移只体现在屏幕 y 上，只看 x 分量会得到 0（缩放直接失控）。
 */
export function metersToScreen(proj, x, z, meters = 1) {
  const p0 = proj.project(x, z);
  const p1 = proj.project(x + meters, z);
  const p2 = proj.project(x, z + meters);
  const d1 = Math.hypot(p1.x - p0.x, p1.y - p0.y);
  const d2 = Math.hypot(p2.x - p0.x, p2.y - p0.y);
  return Math.max(d1, d2);
}

/** 坐标格式化（tooltip 用，避免 -0.00 之类） */
function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(1) : '-';
}

function titleNode(text) {
  const t = document.createElementNS(ns(), 'title');
  t.textContent = String(text);
  return t;
}

/** 文本截断（小地图标签要短，避免药丸太宽糊住地图） */
function shortText(text, max) {
  const s = String(text || '');
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/**
 * 地名（detail.labels）的参考高度。
 *
 * 上游每条地名都带一个高度区间 [bottom, top]（游戏单位），取中点当参考高度：
 *   立交桥 25..33   -> 29   落在「2nd Floor」(25~34)  —— IDEA / Goshan / OLI 这些店
 *   立交桥 34..999  -> 516  落在「3rd Floor」(34~1000) —— 三楼的美食广场/服装店
 *   立交桥 -1000..24-> -488 不命中任何层 = 基础层（车库 A~D、Scav 营地）
 *
 * 以前这里写死 0，等于把整张图的地名都当成地面层：立交桥 77 条里 63 条被归错，
 * 切到二层时地名全被标成"不在当前楼层"。
 *
 * 缺字段的老数据退回 0（和以前行为一致，不会把没高度信息的图改坏）。
 */
function labelHeight(lb) {
  const b = Number(lb && lb.bottom);
  const t = Number(lb && lb.top);
  if (!Number.isFinite(b) || !Number.isFinite(t)) return 0;
  return (Math.min(b, t) + Math.max(b, t)) / 2;
}

/**
 * 这条地名算不算"室内"（立交桥商场里的店名、工厂/实验室楼上的办公室…）。
 *
 * 判据就是上面 labelHeight() 的那个参考高度，不猜名字：比地面高一层以上算室内。
 *   立交桥 2 层 29 / 3 层 517  -> 63 条，全是店铺（IDEA / Goshan / OLI / Mantis…）
 *   立交桥 基础层 5 / -488    -> 14 条，全是户外（车库 A~D、发电站、破墙、坡道…）
 *   工厂 5000 / 实验室 502    -> 办公楼、红卡、会议室这类房间名
 * 25 是上游 2 层的下沿（25~34），取它当下限。实测 13 张有地名的图里，只有
 * 立交桥(63)/实验室(12)/工厂(10)/中心区(2) 命中，其余全是 0（不会多出开关）。
 */
export const UPPER_LABEL_MIN_HEIGHT = 25;
export function isUpperLabel(lb) {
  return labelHeight(lb) >= UPPER_LABEL_MIN_HEIGHT;
}

function textWidth(text, fs) {
  let w = 0;
  for (const ch of String(text)) w += ch.charCodeAt(0) > 255 ? fs : fs * 0.55;
  return Math.max(fs, w);
}

/** 图标下方的中文名标签（深色药丸） */
function labelPill(text, iconSize, fs) {
  const w = textWidth(text, fs);
  const g = document.createElementNS(ns(), 'g');
  const rect = document.createElementNS(ns(), 'rect');
  rect.setAttribute('x', String(-w / 2 - 4));
  rect.setAttribute('y', String(iconSize / 2 + 1));
  rect.setAttribute('width', String(w + 8));
  rect.setAttribute('height', String(fs + 6));
  rect.setAttribute('rx', '3');
  rect.setAttribute('fill', 'rgba(8,11,16,0.82)');
  rect.setAttribute('stroke', 'rgba(255,255,255,0.22)');
  const textEl = document.createElementNS(ns(), 'text');
  textEl.setAttribute('x', '0');
  textEl.setAttribute('y', String(iconSize / 2 + fs + 3.5));
  textEl.setAttribute('text-anchor', 'middle');
  textEl.setAttribute('font-size', String(fs));
  textEl.setAttribute('font-weight', '600');
  textEl.setAttribute('fill', '#ffffff');
  textEl.textContent = String(text);
  g.appendChild(rect);
  g.appendChild(textEl);
  return g;
}

// 与主进程 projection.js 相同实现（渲染层独立副本，避免跨进程依赖）
/**
 * 把一张图的 boss 刷新区解析成「一个区域一个点」。
 *
 * 为什么需要它（用户 2026-11-20 报「海岸线 Sanitar 位置不对」）：
 *  1. `spawnLocations[].spawnKey` 常带 `daily-boss:` 前缀，而 `spawns[].zoneName` 有的带有的不带，
 *     精确匹配直接 miss —— 实测 141 个刷新点里 114 个因此一个都没画出来（Sanitar 的「码头」就丢了）；
 *  2. 一个 zone 有十几到几十个点，原来 `zones.set(zoneName, position)` 是**最后一个点胜出**，
 *     等于随便挑一个当代表。ZoneGreenHouses 最后两个点在世界坐标 (-632,-240)/(-655,-164)，
 *     离真正的温室 600 多米，标记就被画到东北角了。
 *
 * 现在的规则：zone 先按**普通出生点**（player/bot）定位 —— 它们才是这个区域实际在哪儿；
 * `categories:["boss"]` 的那批点只在该区域没有普通出生点时兜底（两批点经常对不上：
 * 海岸线 `daily-boss:ZoneMeteoStation` 全在东侧 x≈+450，而气象站本身在西侧 x≈-450，
 * wiki 的区域也在西侧）。取点时按最大簇算质心，见 bossSpawnPoint。
 *
 * @param {object} detail maps-dump 的 map.detail
 * @returns {Array<{boss:object, locName:string, pos:{x:number,y:number,z:number}, chance:number|null}>}
 */
export function resolveBossSpawns(detail) {
  const out = [];
  if (!detail) return out;
  // **面状范围优先**（detail.bossAreas ← data/boss-areas.json，2026-12-08）：
  // 用户明确「boss 生成范围听 eftarkov 的」「范围是个面状」。eftarkov 的 area 标记
  // 直接给多边形，比"点在哪儿"更贴近游戏里"这个 BOSS 负责这一片"的观感。
  //
  // 和点位是**互补**：同一张图里有的 BOSS 有范围（海关 Reshala / Knight），有的没有
  // （Partisan 是游走型，eftarkov 没给 area），后者仍然画点。所以按 BOSS 名逐个判断，
  // 不能"这张图有范围就全用范围"——那样 Partisan 会整只消失。
  const metaByName = new Map();
  for (const b of detail.bosses || []) {
    const n = (b.boss && (b.boss.normalizedName || b.boss.name)) || '';
    if (n) metaByName.set(String(n).toLowerCase(), b);
  }
  const areaBosses = new Set();
  // 每个 BOSS 的出生点 y 均值：面状范围本身只有 x/z（eftarkov 的 area 不给高度），
  // 但"这一片在第几层"要拿 y 判 —— 用同一只 BOSS 的出生点高度顶上，没有点就留空
  const yByBoss = new Map();
  for (const p of detail.bossPoints || []) {
    // 点位数据里高度字段叫 alt（takefu 的 world.y），老数据可能叫 y
    const h = Number.isFinite(p && p.alt) ? p.alt : (p && p.y);
    if (!p || !Number.isFinite(h)) continue;
    const k = String(p.name || '').toLowerCase();
    const cur = yByBoss.get(k) || { sum: 0, n: 0 };
    cur.sum += h; cur.n += 1;
    yByBoss.set(k, cur);
  }
  for (const a of detail.bossAreas || []) {
    if (!a || !Array.isArray(a.points) || a.points.length < 3) continue;
    const norm = String(a.boss || '').toLowerCase();
    if (!norm) continue;
    const meta = metaByName.get(norm) || null;
    areaBosses.add(norm);
    // 标签挂在多边形重心：用顶点平均就够（凹多边形也能落在形状附近，
    // 真正的几何重心对"标个名字"没有意义）
    let sx = 0, sz = 0;
    for (const q of a.points) { sx += q.x; sz += q.z; }
    const yStat = yByBoss.get(norm);
    out.push({
      boss: meta ? meta.boss : { name: a.title || a.boss, normalizedName: norm },
      locName: a.title || a.boss,
      pos: { x: sx / a.points.length, z: sz / a.points.length, y: yStat ? yStat.sum / yStat.n : undefined },
      chance: meta && meta.spawnChance != null ? meta.spawnChance : null,
      cultistWarriors: 0,
      nightOnly: false,
      floor: a.floor || null,
      // 显式楼层映射（data/boss-area-floors.json）：只有「eftarkov 层号和我们的层名
      // 对不上」的图才有（破冰船）。有它就**按层名精确比**，比按序号猜靠谱。
      layer: a.layer || null,
      polygon: a.points,
    });
  }
  // **优先用精确点位**（detail.bossPoints ← data/boss-points.json）：
  // 上游只给 zone 名，坐标靠 detail.spawns 里同名 zone 的中心点估算，一个 zone 几十米宽，
  // 画出来就是"大概那一片"。这份点位是 takefu.cn 每个出生槽的实际坐标（世界坐标原值）。
  if (Array.isArray(detail.bossPoints) && detail.bossPoints.length) {
    const seen = new Set();
    // 一个 zone 能有十几二十个出生槽（海关 Reshala 19 个）。点全画，但**同一个 zone
    // 只让第一个带文字** —— 否则「Boss[60%]: Reshala」会叠成一片，把地图糊死。
    const labeled = new Set();
    for (const p of detail.bossPoints) {
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.z)) continue;
      const key = `${Math.round(p.x)},${Math.round(p.z)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const norm = String(p.name || '').toLowerCase();
      // 这个 BOSS 已经有面状范围了：点就不用画，不然范围里套着一堆点，两套信息打架
      if (areaBosses.has(norm)) continue;
      const meta = metaByName.get(norm) || null;
      const zoneKey = `${norm}@${p.zone || ''}`;
      const first = !labeled.has(zoneKey);
      labeled.add(zoneKey);
      // 高度一定要带下去（takefu 的 alt 就是世界坐标 y）：不带的话 `floorAtPoint`
      // 拿到 undefined 直接返回 null，**所有点位都会落到基础层**——地下/二层的
      // BOSS 点全被画到地面（用户 2026-12-08 反复报的"层数错误"就是这个）
      const h = Number.isFinite(p.alt) ? p.alt : (Number.isFinite(p.y) ? p.y : undefined);
      out.push({
        boss: meta ? meta.boss : { name: bossDisplayName(norm, p.name), normalizedName: norm },
        locName: p.name || null,
        pos: { x: p.x, z: p.z, y: h },
        chance: meta && meta.spawnChance != null ? meta.spawnChance : null,
        cultistWarriors: 0,
        nightOnly: false,
        floor: p.floor || null,
        zone: p.zone || null,
        labelMuted: !first,
      });
    }
    return out;
  }
  if (!Array.isArray(detail.bosses) || !detail.bosses.length) return out;
  const zones = new Map();
  for (const s of detail.spawns || []) {
    const key = bossZoneKey(s.zoneName);
    if (!key) continue;
    if (!zones.has(key)) zones.set(key, { boss: [], all: [] });
    const z = zones.get(key);
    z.all.push(s.position);
    if ((s.categories || []).includes('boss')) z.boss.push(s.position);
  }
  /**
   * 一个刷新区可能**横跨两层**，必须拆开算质心。
   *
   * 用户 2026-12-08：「格鲁哈有一个刷新点在地下」。储备站 `daily-boss:ZoneSubStorage`
   * 只有两个出生槽：一个在 -12.2（地堡），一个在 -5.1（地面）。整簇取质心得到 y≈-8.6、
   * 坐标落在两者中间 —— 最后只画一颗标记，地下那个点直接消失（或者反过来，
   * 地面点被拖进地堡）。按 `floorAtPoint` 分簇后一层一颗，和立交桥 Killa 的
   * 二/三层面状范围是同一套思路。
   *
   * 只有一层有 BOSS 点时原样返回：质心还是按整簇算，免得把普通刷新点挤到一边。
   */
  const layers = Array.isArray(detail.layers) ? detail.layers : [];
  const floorKeyOf = (p) => {
    if (layers.length <= 1) return '';
    const hit = floorAtPoint(layers, p.x, p.z, p.y);
    return hit ? String(hit.svgLayer || hit.name) : '';
  };
  const splitByFloor = (z) => {
    if (layers.length <= 1) return [z];
    const groups = new Map();
    for (const p of z.all) {
      const k = floorKeyOf(p);
      if (!groups.has(k)) groups.set(k, { boss: [], all: [] });
      const g = groups.get(k);
      g.all.push(p);
      if (z.boss.includes(p)) g.boss.push(p);
    }
    const withBoss = [...groups.values()].filter((g) => g.boss.length);
    return withBoss.length > 1 ? withBoss : [z];
  };
  for (const b of detail.bosses) {
    // 同一坐标只画一次：上游偶尔会把同一个 zone 重复列在 spawnLocations 里。
    const seen = new Set();
    for (const loc of b.spawnLocations || []) {
      const z = zones.get(bossZoneKey(loc.spawnKey)) || zones.get(bossZoneKey(loc.name));
      if (!z) continue;
      for (const part of splitByFloor(z)) {
        const pos = zonePoint(part);
        if (!pos) continue;
        const dedupe = `${Math.round(pos.x)},${Math.round(pos.z)},${Math.round(Number(pos.y) || 0)}`;
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        const chance = loc.chance ?? b.spawnChance;
        // 邪教徒战士（sectantWarrior）是祭司的 escort，数据里只有数量、没有独立坐标，
        // 它跟祭司在同一个 zone 刷新。把战士数量带下去，界面上就能写明
        // "这里蹲着祭司 + N 战士"，不用编一套假坐标（用户 2026-11-25 要的"战士蹲守点"）。
        const warriors = (b.escorts || [])
          .filter((e) => /sectantWarrior|cultist-warrior/i.test((e.boss && (e.boss.id || e.boss.normalizedName)) || ''))
          .map((e) => (e.amount || []).reduce((mx, a) => Math.max(mx, Number(a.count) || 0), 0))
          .reduce((a, b2) => a + b2, 0);
        out.push({
          boss: b.boss, locName: loc.name, pos, chance: chance == null ? null : chance,
          cultistWarriors: warriors || 0,
          // 工厂邪教徒只在夜间刷（用户 2026-11-25）：这类据点标"限定夜间"，免得白天白跑一趟。
          nightOnly: !!b.nightOnly || /night|夜间/i.test(String(loc.name || '')),
        });
      }
    }
  }
  return out;
}

/**
 * 一个 zone 的代表点。
 *
 * `categories:["boss"]` 的点（`daily-boss:` 命名空间）是「boss 实际刷在哪」的直接信息，
 * 有就用它；但上游这批点有时整体串到别的区域（海岸线 `daily-boss:ZoneMeteoStation` 全在东侧
 * x≈+450，而气象站本身在西侧 x≈-450），所以再加一道保险：**和普通出生点差太远就不用**。
 * 阈值 200 米 —— 海关 Stronghold 两批点差 96 米（都在修车间/要塞那一带，算同一区域，
 * 用 boss 点更准）；气象站差 950 米（明显串了，退回普通点）。
 */
function zonePoint(z) {
  const normal = bossSpawnPoint(z.all.filter((p) => !z.boss.includes(p)));
  const boss = bossSpawnPoint(z.boss);
  if (boss && normal) {
    const far = Math.hypot(boss.x - normal.x, boss.z - normal.z) > 200;
    return far ? normal : boss;
  }
  return boss || normal;
}

/**
 * 刷新区名字归一：上游从 2026-11-17 起给 BOSS 刷新区加了 `daily-boss:` 命名空间前缀，
 * 但 **同一张图里两种写法混着出现**（`spawnLocations[].spawnKey` 带前缀，
 * `spawns[].zoneName` 有的带有的不带）。不剥前缀就精确匹配不上 ——
 * 实测 141 个刷新点里有 114 个因此一个都没画出来（Sanitar 的「码头」就是这么丢的）。
 */
export function bossZoneKey(raw) {
  return String(raw == null ? '' : raw).replace(/^daily-boss:/i, '').trim();
}

/**
 * 一个刷新区的代表点：取**最大簇的质心**，不是"随便挑一个点"。
 *
 * 一个 zone 动辄十几到几十个点（实验室地下室 45 个、Sanitar 温室 19 个），
 * 直接拿数组最后一个会踩到离群点：海岸线 `daily-boss:ZoneGreenHouses` 的最后两个点
 * 在世界坐标 (-632,-240)/(-655,-164)，离真正的温室 600 多米，标记就被画到东北角了。
 *
 * 做法：按「距离 ≤ 60 米」做连通聚类（单链接），取点数最多的那一簇的质心。
 * 不能用"离质心多远就剔掉"那种做法 —— 离群点占三分之一时，中位距离本身就被拉大了，
 * 阈值跟着失效（实测 6 个点里 2 个在 600 米外，按中位数×3 算出来的阈值是 897 米）。
 *
 * @param {Array<{x:number,y:number,z:number}>} points
 * @returns {{x:number,y:number,z:number}|null}
 */
export function bossSpawnPoint(points, clusterMeters = 60) {
  if (!Array.isArray(points) || !points.length) return null;
  const mean = (list) => ({
    x: list.reduce((s, p) => s + p.x, 0) / list.length,
    y: list.reduce((s, p) => s + (Number(p.y) || 0), 0) / list.length,
    z: list.reduce((s, p) => s + p.z, 0) / list.length,
  });
  if (points.length === 1) return mean(points);
  const n = points.length;
  const seen = new Array(n).fill(false);
  let best = null;
  for (let i = 0; i < n; i++) {
    if (seen[i]) continue;
    const stack = [i];
    seen[i] = true;
    const group = [];
    while (stack.length) {
      const k = stack.pop();
      group.push(points[k]);
      for (let j = 0; j < n; j++) {
        if (seen[j]) continue;
        if (Math.hypot(points[k].x - points[j].x, points[k].z - points[j].z) <= clusterMeters) {
          seen[j] = true;
          stack.push(j);
        }
      }
    }
    if (!best || group.length > best.length) best = group;
  }
  return mean(best || points);
}

export function makeProjection(detail) {
  const [n, r, i, a] = detail.transform || [];
  const rotation = ((detail.coordinateRotation || 0) * Math.PI) / 180;
  const cos = Math.cos(rotation), sin = Math.sin(rotation);
  return {
    project(x, z) {
      const rx = x * cos - z * sin;
      const rz = x * sin + z * cos;
      return { x: rx * n + r, y: rz * -i + a };
    },
    unproject(px, py) {
      const x0 = (px - r) / n, z0 = (py - a) / -i;
      return { x: x0 * cos + z0 * sin, z: -x0 * sin + z0 * cos };
    },
  };
}

export function mapPixelBounds(detail, proj, scale = 1) {
  const p = proj || makeProjection(detail);
  const [c1, c2] = detail.bounds;
  const pts = [
    p.project(c1[0], c1[1]), p.project(c1[0], c2[1]),
    p.project(c2[0], c1[1]), p.project(c2[0], c2[1]),
  ];
  const xs = pts.map((q) => q.x * scale), ys = pts.map((q) => q.y * scale);
  return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
}

/**
 * SVG 底图（抽象图）应该铺到哪块像素矩形上。
 *
 * 地图数据给了两套世界范围：detail.bounds（整张图可玩范围，瓦片/标记用）和
 * detail.svgBounds（SVG 画布本身覆盖的范围）。同一张图两套往往不一样（储备站 z 方向
 * 537 vs 546），所以把 SVG 按 bounds 的 bbox 拉伸 = 整张抽象图缩放/平移错位，越靠边缘
 * 偏得越多。SVG 的 viewBox 与 svgBounds 一一对应，因此这里按 svgBounds 算 bbox。
 *
 * @param detail maps-dump 里的 detail
 * @param proj 可选的 makeProjection(detail) 结果
 * @returns {{minX:number,minY:number,maxX:number,maxY:number,width:number,height:number}|null}
 */
export function svgPlacementBox(detail, proj) {
  if (!detail) return null;
  const box = Array.isArray(detail.svgBounds) && detail.svgBounds.length >= 2 ? detail.svgBounds : detail.bounds;
  if (!Array.isArray(box) || box.length < 2 || !Array.isArray(box[0]) || !Array.isArray(box[1])) return null;
  return mapPixelBounds({ ...detail, bounds: box }, proj);
}

/**
 * 计算瓦片底图的地图落位。
 *
 * 复刻原站：
 *   zoom  = min(maxZoom, max(minZoom, 3))   —— 固定 3，所以磁盘上只有 8×8 一层
 *   scale = 2^zoom
 *   像素范围（缩放后）用投影算，画布按需裁到 [minX, maxX] × [minY, maxY]
 *   瓦片 (x, y) 画在 (x*tileSize - minX, y*tileSize - minY)
 *
 * 换算回"地图像素空间"（世界坐标投影后、未乘 scale 的那个空间，和 SVG 底图同一套）
 * 之后，瓦片 (x, y) 的左上角就正好是 (x*tileSize/scale, y*tileSize/scale)，
 * 边长 tileSize/scale —— 与原点的 minX/minY 无关。
 */
export function satelliteLayout(detail, proj) {
  if (!detail || !detail.tilePath || !detail.transform || !detail.bounds) return null;
  const tileSize = Number(detail.tileSize) || DEFAULT_TILE_SIZE;
  const minZoom = Number.isFinite(Number(detail.minZoom)) ? Number(detail.minZoom) : SATELLITE_ZOOM;
  const maxZoom = Number.isFinite(Number(detail.maxZoom)) ? Number(detail.maxZoom) : SATELLITE_ZOOM;
  const zoom = Math.min(maxZoom, Math.max(minZoom, SATELLITE_ZOOM));
  const scale = 2 ** zoom;
  const px = mapPixelBounds(detail, proj, scale);
  const last = scale - 1;
  const x0 = Math.max(0, Math.floor(px.minX / tileSize));
  const x1 = Math.min(last, Math.floor((px.maxX - 1) / tileSize));
  const y0 = Math.max(0, Math.floor(px.minY / tileSize));
  const y1 = Math.min(last, Math.floor((px.maxY - 1) / tileSize));
  if (!(x1 >= x0) || !(y1 >= y0)) return null;
  return { zoom, scale, tileSize, step: tileSize / scale, x0, x1, y0, y1 };
}

function headingAngle(detail, quat, proj) {
  if (!detail || !quat || quat.length < 4) return null;
  const [q0, q1, q2, q3] = quat; // x,y,z,w
  const yawDeg = (Math.atan2(2 * (q3 * q1 + q0 * q2), 1 - 2 * (q2 * q2 + q1 * q1)) * 180) / Math.PI;
  return { yawDeg, screenAngleDeg: headingScreenAngle(detail, yawDeg, proj) };
}

/**
 * 朝向角（度）-> 屏幕上的箭头角度。
 * 地图有 coordinateRotation 和 y 轴翻转，所以必须拿"一个单位向量投影后的方向"来算，
 * 不能直接把角度拿来用（否则工厂/立交桥这种图箭头会转错）。
 * 队友的朝向是主进程按同一套四元数公式算出来的角度，所以两者共用这一个函数。
 */
function headingScreenAngle(detail, yawDeg, proj) {
  if (!detail || !Number.isFinite(Number(yawDeg))) return 0;
  const rad = (Number(yawDeg) * Math.PI) / 180;
  const dx = Math.sin(rad), dz = Math.cos(rad);
  const p = proj || makeProjection(detail);
  const a = p.project(0, 0), b = p.project(dx, dz);
  return (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
}
