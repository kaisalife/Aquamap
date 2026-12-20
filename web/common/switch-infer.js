/**
 * 从「撤离点的条件文本 + 点名」推断它对应哪个闸。
 *
 * 背景：上游 `extracts[].switches` 永远是空数组，`switches[].activates` 只连"闸→闸"，
 * 所以"哪个闸开哪个撤离点"本来只能人工填（`extract-switch-links.js`）。但**条件文本里
 * 往往已经写着闸的名字或位置**：
 *   · 储备站 D-2："先在地下掩体里拉下 **D-2 电源开关**供电" -> `D-2 Power Switch`
 *   · 海关 ZB-013："需先在 **4 号仓库吊车场拉下拉杆**供电" -> `ZB-013 Power Switch`
 *   · 实验室 污水管道："需在地下室 B1 房按**水泵按钮**降低水位" -> `Sewage Conduit Pump Button`
 * 闸名是英文、条件是中文，靠一张**词根对照表**打分就能对上大部分。
 *
 * 打分规则（三条都是踩出来的）：
 *   1. **中文匹配一律 toLowerCase** —— 不然 `D-2` 匹配不到词根 `d-2`，会被旁边那个
 *      `Bunker Hermetic Door Power Switch` 用 power+switch+door 抢走（实测真发生过）。
 *   2. **撤离点名命中词根 = 双倍分** —— "安全屋撤离点" 命中 `saferoom` 比条件里
 *      顺带提到的词可信得多。
 *   3. **操作类按钮降权**（`unlock` / `call` / `extract` / `door`）—— 它们只是流程里的
 *      一步，不是"拉闸供电"那一个。实验室三胞胎（Power/Call/Extract Button）全靠这条分开。
 *
 * 只有**高置信度**才自动用（分数够高 + 明显领先，或者距离近得多）；打平又没距离优势的
 * 留空，交给人工表 —— 瞎连一条线比不连更坑。
 */

/** 词根对照表：`w` 是闸名里的英文片段，`cn` 是条件/点名里可能出现的中文，`p` 是权重 */
export const SWITCH_KEYWORDS = [
  // 编号类：几乎唯一确定，权重最高
  { w: ['d-2', 'zb-013', 'zb-1013'], cn: ['d-2', 'zb-013', 'zb-1013'], p: 6 },
  // "供电 / 电源 / 拉闸" —— 判断"哪个才是总闸"的关键
  { w: ['power'], cn: ['供电', '电源', '拉闸'], p: 4 },
  // 开关本体（只说明"要按"，不说明按哪个）
  { w: ['switch', 'button'], cn: ['开关', '拉杆', '电闸', '按钮'], p: 2 },
  // 地点类：对上了基本就是它
  { w: ['parking'], cn: ['停车场'], p: 4 },
  { w: ['hangar'], cn: ['机库', '库房'], p: 4 },
  { w: ['sewage'], cn: ['污水'], p: 4 },
  { w: ['water level'], cn: ['水位'], p: 4 },
  { w: ['saferoom'], cn: ['安全屋'], p: 4 },
  { w: ['bunker', 'hermetic'], cn: ['地堡', '密闭门'], p: 4 },
  { w: ['med', 'medical'], cn: ['医疗'], p: 3 },
  { w: ['cargo'], cn: ['货运'], p: 3 },
  { w: ['main'], cn: ['主电梯'], p: 3 },
  { w: ['containment'], cn: ['隔离'], p: 3 },
  { w: ['alarm'], cn: ['警报'], p: 3 },
  { w: ['mall'], cn: ['商场', '发电站'], p: 2 },
  // 操作 / 开门类：只是流程里的一步，不是"拉闸供电"那个 -> 降权，打平时让位
  { w: ['unlock'], cn: ['解锁'], p: -3 },
  { w: ['call'], cn: ['呼叫'], p: -3 },
  { w: ['extract'], cn: ['撤离'], p: -3 },
  { w: ['door'], cn: ['门'], p: -1 },
];

/** 距离：闸和撤离点的平面距离（米） */
function distOf(sw, e) {
  const a = (sw && sw.position) || {};
  const b = (e && e.position) || {};
  if (![a.x, a.z, b.x, b.z].every((v) => Number.isFinite(v))) return Infinity;
  return Math.hypot(a.x - b.x, a.z - b.z);
}

/**
 * 给某个闸打分。
 * @param {{name:string, position?:object}} sw 闸
 * @param {{name?:string, condition?:string, position?:object}} e 撤离点
 * @returns {{score:number, hits:string[], dist:number}}
 */
export function scoreSwitchFor(sw, e) {
  const name = String((sw && sw.name) || '').toLowerCase();
  const extractName = String((e && e.name) || '').toLowerCase();
  const all = `${extractName} ${String((e && e.condition) || '').toLowerCase()}`;
  let score = 0;
  const hits = [];
  for (const g of SWITCH_KEYWORDS) {
    if (!g.w.some((w) => name.includes(w))) continue;
    if (g.cn.some((c) => extractName.includes(c))) {
      score += g.p * 2;                 // 点名命中：双倍
      hits.push(`${g.w[0]}(名)`);
    } else if (g.cn.some((c) => all.includes(c))) {
      score += g.p;
      hits.push(g.w[0]);
    }
  }
  return { score, hits, dist: distOf(sw, e) };
}

/**
 * 推断某个撤离点对应哪个闸。
 *
 * @param {{name?:string, condition?:string, position?:object}} extract 撤离点
 * @param {Array} switches 同图的闸列表（带 position）
 * @returns {{sw:object, score:number, hits:string[], dist:number, confident:boolean,
 *            second?:{name:string, score:number, dist:number}}|null}
 *   `confident: false` 表示"有候选但不敢用"，调用方应该留空等人工表。
 */
export function inferSwitchFor(extract, switches) {
  const e = extract || {};
  const hay = `${String(e.name || '')} ${String(e.condition || '')}`;
  // 完全不提"拉闸 / 开关 / 供电 / 电梯 / 大门 / 管道 / 水位"的撤离点，别浪费算力瞎猜
  if (!/拉闸|开关|按钮|供电|电梯|大门|管道|水位/.test(hay)) return null;
  const list = (switches || []).filter((s) => s && s.name);
  if (!list.length) return null;

  const ranked = list
    .map((sw) => ({ sw, ...scoreSwitchFor(sw, e) }))
    .sort((a, b) => b.score - a.score || a.dist - b.dist);

  const top = ranked[0];
  const second = ranked[1] || null;
  const lead = top.score - (second ? second.score : 0);
  // 置信度：分数够高，并且（领先 2 分以上，或者打平时距离近一个数量级）
  const confident = top.score >= 4 && (
    lead >= 2
    || (lead >= 0 && !!second && Number.isFinite(top.dist) && top.dist * 10 < second.dist)
  );
  return {
    sw: top.sw,
    score: top.score,
    hits: top.hits,
    dist: top.dist,
    confident,
    second: second ? { name: second.sw.name, score: second.score, dist: second.dist } : undefined,
  };
}
