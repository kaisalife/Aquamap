'use strict';

/**
 * 任务关系图（连线图）：节点 = 任务，边 = 前置 → 后继。
 *
 * 为什么不用 quest-lines.js 那套"切链"：切链把分叉/汇合点硬切断，
 * 结果「收藏家」这种有 5 个前置的汇合点只能看到自己孤零零一个节点。
 * 连线图要的是**完整的前置关系**：几条线从左边各自走过来，汇到同一个节点上。
 *
 * 布局规则（左 → 右）：
 *   - 列（x）= 到根的**最长路径**长度，再**尽量往右贴住自己的后继**（见 `layoutQuestGraph` 的
 *     "贴右"那一段）。只按最长路径排的话，「天神射手」这种没有前置、只有「收藏家」一个后继的
 *     任务会落在第 0 列，跟收藏家隔着十几列拉一条长线 —— 用户原话（2026-11-11）：
 *     "有一个天神射手任务，它摆放位置应该是收藏家前一列，而不是第一列"；
 *   - 行（y）= 列内顺序，按父节点重心（barycenter）排两遍，少交叉；
 *   - 数据里有环（上游 dump 偶尔有）也不会死循环，见 `depthOf()` 的 visiting 保护。
 *
 * 纯函数，单测见 test/quest-graph.test.js；渲染层只负责画。
 */

import { foldText } from './search-fold.js';
import { traderOrderIndex, traderDisplayName, traderById, btrTraderId } from './trader-order.js';
import { stepsBefore, splitTrailingNum } from './quest-lines.js';

/**
 * 节点尺寸 / 间距（px）：渲染层画 SVG 时按这个来，改这里就够。
 *
 * 2026-11-12 三轮调整：
 *   ① "任务线只要直线，排版可以松散" → COL_GAP 62→96、ROW_GAP 10→26；
 *   ② "临近任务之间空白太多，字体太小" → 收紧到 76/12、节点 168×32；
 *   ③ "任务框做大，字号加大，线条放短" → 节点 196×40、字号 15.5、COL_GAP 48；
 *   ④ "任务做高一些，窄一些" → 节点 **150×56**（两行：系列小字 + 名字/序号大字）。
 */
export const NODE_W = 150;
export const NODE_H = 56;
export const COL_GAP = 40;
export const ROW_GAP = 8;

/**
 * 整条线左边留给「线标题」的宽度（px）。
 *
 * 用户 2026-11-12："如果是 aaa-bbb，把 aaa 放在整个线前面吧"，随后澄清
 * "大字放在任务线前面，不是任务线第一个" —— 也就是**不塞进第一个框**，
 * 而是在整条线的左外侧立一块标题（惩罚者 1/2/3/4 左边一个「惩罚者」）。
 * 所以所有节点整体右移这一列，框里一律只写后缀。
 *
 * 宽度按标题字号算：字号 28px（用户 2026-11-13："字小了，再大一倍"）、
 * 最长前缀 6 个汉字（「塔科夫神射手」）≈ 168px，加右侧 9px 内边距和一点余量 → 180px。
 *
 * **必须 <= 列间距（NODE_W + COL_GAP = 190）**：标题是从节点左边沿往左铺的，
 * 一旦比列距宽就会伸进前一列、压住别人（用户 2026-11-13："货运延误-1 的货运延误
 * 四个字被挡住了"就是这么来的 —— 之前是 200，比 190 多出 10px）。
 */
export const TITLE_W = 180;

/**
 * 建图。
 * @param {Array<{id:string,name:string,trader?:string,level?:number,requires?:string[]}>} tasks
 * @param {Map<string,{id:string,name:string}>|object} tradersById
 * @returns {{byId: Map<string,object>, edges: Array<{from:string,to:string}>, reqs: Map<string,string[]>, succ: Map<string,string[]>}}
 *   `from` 是前置、`to` 是后继（箭头从 from 指向 to）。
 */
export function buildQuestGraph(tasks, tradersById) {
  // 用户 2026-11-15：连线图也要按**起始任务的商人**顺序排列。
  // 顺序/别名/BTR 归类的唯一来源是 trader-order.js（和任务线列表、任务栏分组同一份）。
  const btrId = btrTraderId(tradersById);
  const traderNameOf = (id) => {
    const t = traderById(tradersById, id || btrId);
    return t ? traderDisplayName(t) : '';   // fence → 黑商
  };
  const traderOrderOf = (id) => {
    const t = traderById(tradersById, id);
    if (t) return traderOrderIndex(t);
    if (btrId) return traderOrderIndex(traderById(tradersById, btrId) || btrId);
    return traderOrderIndex('');           // 没在清单里的排最后
  };

  const byId = new Map();
  for (const t of tasks || []) {
    if (!t || !t.id || !t.name) continue;
    byId.set(t.id, {
      id: t.id,
      name: String(t.name),
      traderId: t.trader || btrId,
      traderName: traderNameOf(t.trader),
      traderOrder: traderOrderOf(t.trader),
      level: Number(t.level) || 0,
      // 先原样留着，建完 byId 之后再统一滤掉数据里不存在的 id（否则图上会有点不动的幽灵节点）
      requires: (t.requires || []).map(String),
    });
  }

  const edges = [];
  const reqs = new Map();
  const succ = new Map();
  for (const node of byId.values()) {
    const list = node.requires.filter((id) => byId.has(id) && id !== node.id);
    node.requires = list;
    reqs.set(node.id, list);
    for (const r of list) {
      edges.push({ from: r, to: node.id });
      const arr = succ.get(r);
      if (arr) arr.push(node.id);
      else succ.set(r, [node.id]);
    }
    if (!succ.has(node.id)) succ.set(node.id, []);
  }
  return { byId, edges, reqs, succ };
}

/** 从一批起点收集闭包：dir='up' 往上找前置、'down' 往下找后继 */
function closure(graph, seeds, dir) {
  const out = new Set();
  const stack = [...seeds];
  while (stack.length) {
    const id = stack.pop();
    if (!id || out.has(id) || !graph.byId.has(id)) continue;
    out.add(id);
    const next = dir === 'up' ? graph.reqs.get(id) : graph.succ.get(id);
    for (const n of next || []) if (!out.has(n)) stack.push(n);
  }
  return out;
}

/**
 * 一个任务的**全部前置**（`requires` 的传递闭包，不含自己）。
 *
 * 用途：把一个任务标成"已完成"时，它的前置按定义也一定做完了 —— 要一起标上。
 * 和 `inferDoneFromGraph` 的区别：那个是"从任务栏里还在的任务反推进度"（还会带系列兜底），
 * 这个是"从一个已完成的任务往上爬硬前置"，语义更窄、更确定。
 *
 * 只认建图时保留的连线（数据里不存在的 id 已经被滤掉），所以不会返回幽灵节点。
 * @param {object} graph buildQuestGraph 的结果
 * @param {Iterable<string>|string} seeds 起点任务 id
 * @returns {Set<string>} 前置 id（不含 seeds 自己）
 */
export function requiresClosure(graph, seeds) {
  const out = new Set();
  if (!graph || !seeds) return out;
  const list = typeof seeds === 'string' ? [seeds] : [...seeds];
  const seedSet = new Set(list.map((s) => String(s == null ? '' : s)).filter(Boolean));
  if (!seedSet.size) return out;
  for (const id of closure(graph, seedSet, 'up')) {
    if (!seedSet.has(id)) out.add(id);
  }
  return out;
}

/**
 * 一个任务的**全部后置**（`requires` 的传递闭包，往下走，不含自己）。
 *
 * 用途：把一个任务标成"不想做/失败"时，它的后置按定义也接不到了 —— 要一起标上。
 * 和 `requiresClosure` 完全对称，只是方向相反。
 * @param {object} graph buildQuestGraph 的结果
 * @param {Iterable<string>|string} seeds 起点任务 id
 * @returns {Set<string>} 后置 id（不含 seeds 自己）
 */
export function successorClosure(graph, seeds) {
  const out = new Set();
  if (!graph || !seeds) return out;
  const list = typeof seeds === 'string' ? [seeds] : [...seeds];
  const seedSet = new Set(list.map((s) => String(s == null ? '' : s)).filter(Boolean));
  if (!seedSet.size) return out;
  for (const id of closure(graph, seedSet, 'down')) {
    if (!seedSet.has(id)) out.add(id);
  }
  return out;
}

/** 一个环节在数据里的全部 id（同一任务可能有多份记录，合并时其余记成别名） */
function stepIds(step) {
  const ids = step && step.ids && step.ids.length ? step.ids : [step && step.id];
  return ids.map((x) => String(x == null ? '' : x)).filter(Boolean);
}

/**
 * 任务 id -> 它落在任务线的哪一环。
 * 别名 id 也能查到同一环（渲染层的 `qlStepOf` 就是这个口径）。
 * @param {Array<object>} lines buildQuestLines 的结果
 * @returns {Map<string, {line:object, step:object, ids:string[]}>}
 */
export function lineIndexOf(lines) {
  const idx = new Map();
  for (const line of lines || []) {
    for (const step of (line && line.tasks) || []) {
      const ids = stepIds(step);
      for (const id of ids) if (!idx.has(id)) idx.set(id, { line, step, ids });
    }
  }
  return idx;
}

/**
 * 一个任务**前面**的所有任务（前置闭包：传递，且两条线索都走）。
 *
 * 两条线索缺一不可：
 *   1. **顺序线**（`stepsBefore`）：系列任务（化学品 - 1/2/3、惩罚者 1→6）之间
 *      在数据里常常没有 requires 连线，靠序号串起来的那条线是唯一线索；
 *   2. **requires 图**（`requiresClosure`）：跨线/跨商人的硬前置。
 *
 * 关键在**反复走到不动点**：A 完成 → 标上它的前置 B；但 B 自己所在线里排在它前面的
 * 几环、以及 B 的 requires 祖先，只走一轮是拿不到的。
 * 踩过的例子：`对空遮断` 的前置是 `电池换新`（它有 2 个后置，所以单独成线），
 * 只走一轮会把 `电池换新` 标上、却漏掉它上游的 `横插一杠 / 半满半空 …` 一整串。
 * 一条前置有几个后置跟"它是不是前置"毫无关系 —— 只要有一个后置做完了，它就做完了。
 *
 * @param {Array<object>} lines buildQuestLines 的结果
 * @param {object|null} graph buildQuestGraph 的结果（没有就只按顺序线推）
 * @param {Iterable<string>|string} seeds 起点任务 id
 * @param {Map|null} [index] 复用的 lineIndexOf 结果（批量算的时候传进来省一次遍历）
 * @returns {Set<string>} 前置 id（不含 seeds 自己）
 */
export function prereqClosure(lines, graph, seeds, index = null) {
  const out = new Set();
  const list = typeof seeds === 'string' ? [seeds] : [...(seeds || [])];
  const seedSet = new Set(list.map((s) => String(s == null ? '' : s)).filter(Boolean));
  if (!seedSet.size) return out;
  const idx = index || lineIndexOf(lines);
  const seen = new Set();
  const queue = [...seedSet];
  while (queue.length) {
    const cur = queue.pop();
    if (!cur || seen.has(cur)) continue;
    seen.add(cur);
    const hit = idx.get(cur);
    const ids = hit ? hit.ids : [cur];
    const push = (id) => {
      const k = String(id == null ? '' : id);
      if (!k || seedSet.has(k) || out.has(k)) return;
      out.add(k);
      queue.push(k);
    };
    if (hit && hit.line) {
      for (const step of stepsBefore(hit.line, cur)) for (const id of stepIds(step)) push(id);
    }
    if (graph) for (const id of requiresClosure(graph, ids)) push(id);
  }
  return out;
}

/**
 * 图上要画哪些节点。
 *
 * 优先看关键词：
 *   - 有关键词：命中任务 + 它们的**全部祖先和后代** —— 只画命中的话一个连线都没有，
 *     搜「收藏家」也就看不到它那 5 条前置了；
 *   - 没关键词但有种子（玩家任务栏里还在的任务）：种子 + 祖先 + 后代。
 *     全部 257 个有连线的任务一次铺开是个毛线球，按自己正在做的收一下才看得清；
 *   - 两者都没有：所有"至少有一条连线"的任务（孤立任务在图里没意义，它们没有边）。
 *
 * @param {object} graph buildQuestGraph 的结果
 * @param {string} query 搜索词
 * @param {Iterable<string>} [seedIds] 没搜索时用它当起点
 * @returns {{ids:Set<string>, focus:Set<string>}}
 */
export function graphIdsFor(graph, query, seedIds) {
  const q = foldText(query);
  if (q) {
    const focus = new Set();
    for (const node of graph.byId.values()) {
      if (foldText(node.name).includes(q)) focus.add(node.id);
    }
    if (!focus.size) return { ids: new Set(), focus };
    const ids = new Set(focus);
    for (const id of closure(graph, focus, 'up')) ids.add(id);
    for (const id of closure(graph, focus, 'down')) ids.add(id);
    return { ids, focus };
  }

  const seeds = seedIds ? [...seedIds].filter((id) => graph.byId.has(id)) : [];
  if (seeds.length) {
    const ids = new Set(seeds);
    for (const id of closure(graph, seeds, 'up')) ids.add(id);
    for (const id of closure(graph, seeds, 'down')) ids.add(id);
    return { ids, focus: new Set(seeds) };
  }

  const ids = new Set();
  for (const e of graph.edges) { ids.add(e.from); ids.add(e.to); }
  return { ids, focus: new Set() };
}

/**
 * 每个节点到根的最长路径长度（= 第几列）。
 * 有环时按"已经在栈上"处理，返回 0，不死循环也不崩。
 */
function depthOf(graph, id, cache, visiting) {
  const hit = cache.get(id);
  if (hit != null) return hit;
  if (visiting.has(id)) return 0;      // 环：就地截断
  visiting.add(id);
  let d = 0;
  for (const r of graph.reqs.get(id) || []) {
    if (!graph.byId.has(r)) continue;
    d = Math.max(d, depthOf(graph, r, cache, visiting) + 1);
  }
  visiting.delete(id);
  cache.set(id, d);
  return d;
}

/**
 * 「单步任务」= 在**这批要画的节点里**一条边都没有的那些（没前置也没后继）。
 *
 * 判据用"画出来的集合"而不是整张图：眼睛看到的是"这堆节点之间连不连得起来"，
 * 一个节点的前置全被搜索/只看进行中筛掉了，它在图上照样是个孤零零的点。
 *
 * 为什么要这个：列表视图那颗「单步任务」开关管的就是这类孤立任务（默认不列，
 * 任务面板那边本来就有全量列表）。连线图以前完全没接这颗开关 —— 点了没反应。
 *
 * @param {object} graph buildQuestGraph 的结果
 * @param {Iterable<string>} ids 这次要画的节点
 * @returns {Set<string>} 其中"没有边"的那些
 */
export function isolatedIds(graph, ids) {
  const out = new Set();
  if (!graph || !ids) return out;
  const set = ids instanceof Set ? ids : new Set(ids);
  const linked = new Set();
  for (const e of graph.edges) {
    if (set.has(e.from) && set.has(e.to)) { linked.add(e.from); linked.add(e.to); }
  }
  for (const id of set) {
    if (graph.byId.has(id) && !linked.has(id)) out.add(id);
  }
  return out;
}

/**
 * 单步任务那一块**只占一列**（2026-11-12 用户要求："连线图，单步任务单独成一列"）。
 *
 * 以前按 24 行切列：246 个单步任务摊成 11 列，横向把画布撑到 2310px，视觉上跟主图抢地盘。
 * 现在一律竖着排成一列、贴最左边 —— 它们本来就没有连线，本质是一份"孤立任务清单"，
 * 一列反而好扫。代价是这一列很高（246 × 54px ≈ 13k），所以它是独立的纵向滚动区。
 */

/**
 * 布局：算每个节点的 x/y，再把边连成三次贝塞尔。
 *
 * 传 `opts.isolated` 的那些节点**不参与**按深度的列布局 —— 它们没有边，塞进第 0 列
 * 会把整列拉到几千像素高（真数据里 246 个）。改成单独开一块摆在**最左边**（它们没线，
 * 放图尾巴上等于藏起来），**只占一列**、按「商人 → 名字」排，看起来就是一份孤立任务清单。
 *
 * @param {{byId:Map,edges:Array,reqs:Map,succ:Map}} graph
 * @param {Set<string>} ids 要画的节点
 * @param {{isolated?: Set<string>, lines?: string[][], pinned?: Set<string>}} [opts] `isolated` = 单独摆到下方那一块的节点；
 *   `lines` = 任务线（每项是这条线按顺序的 id），给了就按"每条线一条横向带"排，
 *   每条线的节点外接矩形互不相交（用户 2026-11-12 要的"隐形长方形"）；
 *   `pinned` = 要排在最前面的节点（进行中的单步任务）
 * @returns {{nodes:Array, edges:Array, width:number, height:number, cols:number}}
 */
export function layoutQuestGraph(graph, ids, opts) {
  const isoSet = (opts && opts.isolated) instanceof Set ? opts.isolated : new Set();
  const idList = [...(ids || [])].filter((id) => graph.byId.has(id));
  if (!idList.length) return { nodes: [], edges: [], width: 0, height: 0, cols: 0 };
  const mainList = idList.filter((id) => !isoSet.has(id));
  const isoList = idList.filter((id) => isoSet.has(id));

  /** 节点所属商人的顺序下标（buildQuestGraph 已经算好；老数据兜底排最后） */
  const traderOrderOfNode = (id) => {
    const n = graph.byId.get(id);
    return Number.isFinite(n && n.traderOrder) ? n.traderOrder : 999;
  };
  /**
   * 一个「终点组」排到哪个商人段。
   *
   * 小组用**起始任务**的商人（和任务线列表同口径）；但一个连通分量经常横跨好几个商人
   * （「收藏家」那种汇合点，实测最大一组 26 个节点跨 7 个商人），按第一环算会被塞进
   * 边角商人的段里、看起来完全没排序 —— 这种大组改用组内**节点数最多的商人**。
   */
  const traderOfGroup = (g) => {
    const lines = (g && g.lines) || [];
    let total = 0;
    const counts = new Map();
    for (const m of lines) {
      for (const id of m.drawn || []) {
        const o = traderOrderOfNode(String(id));
        counts.set(o, (counts.get(o) || 0) + 1);
        total += 1;
      }
    }
    if (!total) return 999;
    if (total <= 6) {
      // 小组：起始任务说了算
      const first = lines[0];
      const id = first && (first.entry || (first.drawn && first.drawn[0]));
      if (id) return traderOrderOfNode(String(id));
    }
    let best = 999;
    let bestN = -1;
    for (const [o, n] of counts) {
      if (n > bestN || (n === bestN && o < best)) { best = o; bestN = n; }
    }
    return best;
  };

  const cache = new Map();
  const depth = new Map();
  for (const id of mainList) depth.set(id, depthOf(graph, id, cache, new Set()));

  /**
   * 列号：先按最长路径（ASAP），再**从右往左把节点往自己的后继上贴**。
   *
   * 只按最长路径排的话，一个"根任务"永远在第 0 列 —— 哪怕它唯一的后继在最后一列。
   * 真数据里的样子：「天神射手」没有前置、只有「收藏家」一个后继，于是它在第 0 列，
   * 跟收藏家之间拉一条横跨整张图的长线；而它俩其实是"做完天神射手就能接收藏家"的关系。
   *
   * 贴法：`col(v) = max(ASAP(v), min(col(后继)) - 1)`，按 ASAP 从大到小处理
   * （后继的列一定比 v 大，所以后继先算完）。取 max 是为了**不会把 v 挪到它前置的左边**；
   * 只贴"这次画出来的"后继，否则会为了一个看不见的节点空出一列。
   *
   * 注意**不是**整张图统一 ALAP（"全部推到最右"）：那样所有链的末端会挤到最后一列，
   * 实测 257 个节点的全量视图里最高一列从 54 个涨到 72 个，右边变成一堵墙。
   * 这里只缩短长边，不搬家。
   */
  const colOf = new Map();
  for (const id of mainList) colOf.set(id, depth.get(id));
  const byDepthDesc = [...mainList].sort((a, b) => depth.get(b) - depth.get(a));
  for (const id of byDepthDesc) {
    let nearest = Infinity;
    for (const s of graph.succ.get(id) || []) {
      if (!colOf.has(s)) continue;      // 后继没画出来：别往空处贴
      nearest = Math.min(nearest, colOf.get(s));
    }
    if (Number.isFinite(nearest)) colOf.set(id, Math.max(depth.get(id), nearest - 1));
  }

  // 压掉空列：贴右之后可能整列都没人了（比如第 0 列只剩 0 个节点），
  // 不压的话左边会留一条空白带，看着像加载失败。
  const usedCols = [...new Set(colOf.values())].sort((a, b) => a - b);
  const remap = new Map(usedCols.map((c, i) => [c, i]));
  const cols = usedCols.length;
  const buckets = Array.from({ length: cols }, () => []);
  for (const id of mainList) buckets[remap.get(colOf.get(id))].push(id);

  // 列内初排：等级 → 名字（稳定，方便对照）
  const nameOf = (id) => graph.byId.get(id).name;
  const levelOf = (id) => graph.byId.get(id).level;
  for (const col of buckets) {
    col.sort((a, b) => (levelOf(a) - levelOf(b)) || nameOf(a).localeCompare(nameOf(b), 'zh'));
  }

  // ---------------------------------------------------------------- 分带布局
  // 用户 2026-11-12 第一版："每一条任务线周边存在一个隐藏的长方形，其他线的任务不会进入这个
  // 长方形内，线条也别重合"。
  // 用户 2026-11-12 第二版（覆盖第一版）："基于最后的任务来排列，若 A 任务和 B 任务所在任务线
  // 的最后任务一样，那么他们应该放在一起……而非隔十万八千里，而且线什么的都重合了根本看不清"。
  //
  // 所以分组依据是**整条线的终点任务**，不是"一条线一个框"：
  //   终点相同 → 同一个大矩形（收藏家这种汇合点，5 条前置线全在一个框里，箭头都往同一点收）；
  //   终点不同 → 不同矩形，中间留一道明显的缝。
  // 矩形内部，每条线再占一个子带（8px 细缝），这样线之间不会叠在一起。
  // 节点若同时属于多条线（分叉/汇合），归给**第一条**收录它的线，保证不重复占行。
  const pitch = NODE_H + ROW_GAP;
  const LINE_GAP_PX = 8;    // 同一个终点组里，两条线之间
  const GROUP_GAP_PX = 22;  // 两个"终点组"之间（大矩形之间的分隔）
  const rowOf = new Map();   // id -> 行号（可以是小数，y = row * pitch）
  const xOf = new Map();     // id -> 列号（二维摆放时每组有自己的横向偏移）
  const groupKeyOf = new Map();  // id -> 所属组（连通分量），渲染层写到 data-group 上给验收用
  const lineList = Array.isArray(opts && opts.lines) ? opts.lines : null;
  let banded = false;
  if (lineList && lineList.length) {
    // 图上没有连线、但属于某条线的节点（「猎人之路 - 流浪汉」这类）：
    // 不参与线的顺序排布，全部丢到 restList 里横着排（用户 2026-11-13：
    // "这种任务，别竖着排列，一起横着排但是不连线"）。它们本来就没有箭头，
    // 硬塞进线的第 16 环只会把那条线拉得老长。
    const orphanSet = (opts && opts.orphan) instanceof Set ? opts.orphan : null;
    const owner = new Map();
    lineList.forEach((ln, li) => {
      // 这条线**内部一条边都没有**（枪匠 13 个交枪任务、货运延误 2 个…）：
      // 图上不会画出任何箭头，按线的顺序排只会竖着堆成一根竖条
      // （用户 2026-11-13："枪匠还是全部竖着排的"）。
      const lineSet = new Set(ln.map(String));
      const hasInnerEdge = graph.edges.some((e) => lineSet.has(e.from) && lineSet.has(e.to));
      for (const id of ln) {
        const key = String(id);
        if (!ids.has(key) || isoSet.has(key) || !colOf.has(key)) continue;
        if (orphanSet && orphanSet.has(key)) continue;
        if (!hasInnerEdge) {
          // 只把"跟线外也没有任何关系"的节点挪去横排。
          // 有外部边的必须留在线上 —— 否则那条边会被拉成一根跨十几行的长线
          // （用户 2026-11-13："供给计划到危险之路怎么连上了"：两个任务都在 rest 区里、
          //  中间隔了 10 个别的组，那条竖线就是被搬走后才变长的）。
          const hasOuter = (graph.reqs.get(key) || []).length || (graph.succ.get(key) || []).length;
          if (hasOuter && !owner.has(key)) owner.set(key, li);
          continue;
        }
        if (!owner.has(key)) owner.set(key, li);
      }
    });
    const metas = [];
    lineList.forEach((ln, li) => {
      const all = ln.map(String);
      const drawn = all.filter((id) => owner.get(id) === li);
      if (!drawn.length) return;
      const minCol = Math.min(...drawn.map((id) => remap.get(colOf.get(id))));
      // 终点 = 这条线按顺序的最后一环（不看 owner：汇合点常常被别的线先认领）
      const terminal = all.length ? all[all.length - 1] : drawn[drawn.length - 1];
      // 起点 = 第一环：用它判断"哪条线接在这条线后面"
      const entry = all.length ? all[0] : drawn[0];
      metas.push({ li, drawn, minCol, terminal: String(terminal), entry: String(entry) });
    });

    // 分组键 = **连通分量**（用户 2026-11-12："这湿活-3 如果连到了其他任务，它们不应该放在
    // 同一个长方形里面吗，怎么会隔开这么远？"）。
    // 以前按"终点"分，实测 222 条边里有 **83 条（37%）跨组** —— 连着的两个任务被分到两个框。
    //
    // 用并查集：**同一条线上的节点** 和 **requires 边的两端** 都算连通。
    // 注意两个都要有 —— 线是按"系列"切的，同一条线里相邻两环不一定有 requires 边；
    // 只按边并，一条线会被劈成好几块；只按线并，跨线的前置关系又会漏。
    const parent = new Map([...ids].map((id) => [id, id]));
    const findRoot = (x) => {
      let r = x;
      while (parent.get(r) !== r) r = parent.get(r);
      while (parent.get(x) !== r) { const n = parent.get(x); parent.set(x, r); x = n; }
      return r;
    };
    const union = (a, b) => {
      const ra = findRoot(a);
      const rb = findRoot(b);
      if (ra !== rb) parent.set(ra, rb);
    };
    for (const ln of lineList) {
      const first = String(ln[0]);
      if (!parent.has(first)) continue;
      for (const id of ln) if (parent.has(String(id))) union(String(id), first);
    }
    for (const e of graph.edges) {
      if (!ids.has(e.from) || !ids.has(e.to)) continue;
      union(String(e.from), String(e.to));
    }
    const compOf = new Map([...ids].map((id) => [id, 'c' + findRoot(id)]));

    // 同一个连通分量的所有线 → 同一个大矩形
    const groups = new Map();
    for (const m of metas) {
      const key = compOf.get(m.drawn[0]) || ('t' + m.terminal);
      if (!groups.has(key)) groups.set(key, { key, terminal: key, lines: [], minCol: Infinity });
      const g = groups.get(key);
      g.lines.push(m);
      g.minCol = Math.min(g.minCol, m.minCol);
    }
    // 任务 -> 它所在的组（下面找"接续"用）
    const groupOfTask = new Map();
    for (const g of groups.values()) {
      for (const m of g.lines) for (const id of m.drawn) groupOfTask.set(id, g.key);
    }

    // 有 requires 关系、但不属于任何一条"线"的节点（切链时被切断的边）：塞进它所在
    // 连通分量的组里当一条单颗"线"。否则它们会被堆到画布底部，跟组内的邻居被判定成"跨组"，
    // 用户看到的就是"连着的两个任务不在同一个框里"。
    for (const id of mainList) {
      if (groupOfTask.has(id)) continue;
      const key = compOf.get(id);
      const g = groups.get(key);
      if (!g) continue;
      const one = { li: -1, drawn: [id], minCol: remap.get(colOf.get(id)) || 0, terminal: id, entry: id };
      g.lines.push(one);
      groupOfTask.set(id, key);
      g.minCol = Math.min(g.minCol, one.minCol);
    }

    // 组与组的"接续"：X 里某条线的终点是 Y 里某条线起点的前置 → Y 紧接在 X 后面，
    // 这样两个框之间的箭头是一条短竖线，而不是横跨半张图的长线。
    const successors = new Map();   // 组 -> [后继组...]
    for (const g of groups.values()) successors.set(g.key, []);
    for (const g of groups.values()) {
      for (const m of g.lines) {
        for (const r of graph.reqs.get(m.entry) || []) {
          const key = groupOfTask.get(String(r));
          if (!key || key === g.key) continue;
          const arr = successors.get(key);
          if (arr && arr.indexOf(g.key) < 0) arr.push(g.key);
        }
      }
    }
    // 阅读顺序：从"没人接在它后面"的组开始，顺着接续关系往下走（深度优先），
    // 走到头再回上一层。这样一条链上的组是连续的一段，不会被别的组插在中间。
    const byMinCol = (a, b) => (a.minCol - b.minCol) || a.terminal.localeCompare(b.terminal);
    const ordered = [];
    const seen = new Set();
    const walk = (key) => {
      if (seen.has(key) || !groups.has(key)) return;
      seen.add(key);
      ordered.push(groups.get(key));
      const next = (successors.get(key) || []).slice().sort();
      for (const n of next) walk(n);
    };
    // 有前驱的组先不当作入口（否则一条链会被从中间切开）
    const hasPred = new Set();
    for (const arr of successors.values()) for (const t of arr) hasPred.add(t);
    const roots = [...groups.values()].filter((g) => !hasPred.has(g.terminal)).sort(byMinCol);
    for (const g of roots) walk(g.terminal);
    // 兜底：成环或没连上的组，按原来的列顺序补在后面
    for (const g of [...groups.values()].sort(byMinCol)) walk(g.terminal);
    // 用户 2026-11-15："连线图呢…" —— 按商人顺序聚拢。
    // Array#sort 在 V8 是稳定的：同商人内仍保留上面 DFS 的接续顺序（链条不断），
    // 不同商人的组整体按 TRADER_ORDER 上下排列。
    const groupList = ordered.slice().sort((a, b) => traderOfGroup(a) - traderOfGroup(b));

    // 二维摆放（用户 2026-11-12 的草图：D 在上面、G-H 在右边、E-F 在下面）：
    // 组不必各占一整行。真数据里 314 个组有 243 个只有一颗任务，各占一行 = 画布 1 万像素高。
    //
    // 摆放：每个组独占一条横排（用户 2026-11-12："隐形长方形所在的横排内，不许出现其他任务线"）。
    // 组内按"父节点对齐"排（用户 2026-11-12：A 有两条后继 B/C 时，"优先与 A 对齐一条，
    // 如果有两条，就上下并排，三条照旧"）：
    //   一条线的**第一颗**如果有已经摆好的前置，就尽量放在前置那一行；
    //   那一行被占了（比如 A 已经有 B 了）就往下挪一行 —— 于是第二条后继自然叠在下面。
    const occupied = new Map();   // 列 -> 已占的行号集合（只在当前组内有效）
    const isFree = (col, row) => !(occupied.get(col) && occupied.get(col).has(row));
    const mark = (col, row) => {
      if (!occupied.has(col)) occupied.set(col, new Set());
      occupied.get(col).add(row);
    };

    let cursorY = 0;
    // 这条线是不是"能立标题"的？渲染层给两条路，这里跟着走：
    //   ① 所有环节名字共享同一个前缀（惩罚者 - 1/2/3…）；
    //   ② 算不出来就退一步用"第一个环节的前半段"（猎人之路 - 支配者 → 猎人之路）。
    // 只有能立标题的线才值得插空列 —— 没标题的线插了也是白空一列。
    const prefixCache = new Map();
    const hasCommonPrefix = (meta) => {
      if (prefixCache.has(meta.li)) return prefixCache.get(meta.li);
      // 只有 1 颗的线不立标题（用户 2026-11-13："前后只有它单个任务的话，aaa 就不提前"），
      // 所以也不值得为它插空列。
      if (meta.drawn.length < 3) { prefixCache.set(meta.li, false); return false; }
      let p = null;
      let ok = true;
      for (const id of meta.drawn) {
        const name = (graph.byId.get(id) || {}).name || '';
        const m = /^(.*?)\s*[-－—:：]\s*(.+)$/.exec(name);
        const h = m ? m[1].trim() : '';
        if (!h) { ok = false; break; }
        if (p === null) p = h;
        else if (p !== h) { ok = false; break; }
      }
      let result = Boolean(ok && p);
      if (!result) {
        // 布局拿不到"线名"（opts.lines 只有 id），用第一环的名字兜底，绝大多数时候一致；
        // 偶尔不一致只会多插一列空白，不会错位。
        const firstName = (graph.byId.get(meta.drawn[0]) || {}).name || '';
        const fm = /^(.*?)\s*[-－—:：]\s*(.+)$/.exec(firstName);
        result = Boolean(fm && fm[1].trim());
      }
      prefixCache.set(meta.li, result);
      return result;
    };
    for (const g of groupList) {
      occupied.clear();
      // 组内：起点更靠左的线放上面，短的（节点少的）自然贴着汇合点
      g.lines.sort((a, b) => (a.minCol - b.minCol) || (a.li - b.li));

      // ---------------------------------------------------------------- 插空列
      // 用户 2026-11-13："把带 aaa 的任务线移到可以在前面显示 aaa 的那一排"。
      // 有的线（生存者之路 - 战地军医 / 瘾君子）起点在第 8 列，左边紧挨着**别的线**的节点，
      // 标题没地方放。这里在它的起点列插一个空列（该组所有 >= 起点的节点右移一格），
      // 于是它左边就有了一整列的空白 —— 标题终于放得下，而且不用把线拆出组。
      let gMin = Infinity;
      for (const meta of g.lines) {
        for (const id of meta.drawn) {
          const c = remap.get(colOf.get(id));
          if (c < gMin) gMin = c;
        }
      }
      const inserts = new Set();
      for (const meta of g.lines) {
        if (!hasCommonPrefix(meta)) continue;
        let c0 = Infinity;
        for (const id of meta.drawn) c0 = Math.min(c0, remap.get(colOf.get(id)));
        if (c0 > gMin) inserts.add(c0);
      }
      const sortedIns = [...inserts].sort((a, b) => a - b);
      // 列号 c 要右移几格 = 有多少个插入点 <= c
      const shiftOf = (c) => {
        let n = 0;
        for (const s of sortedIns) { if (s <= c) n += 1; else break; }
        return n;
      };

      const groupStartRow = Math.ceil(cursorY / pitch);   // 向上取整：组顶不能落到上一组底边之上
      const idsInGroup = [];      // 这个组摆了哪些节点（整组平移用）
      for (const meta of g.lines) {
        const perCol = new Map();
        // 线内环节强制按顺序分列：两个环节的 depth 撞在同一列时（疗养之旅 -2 的前置是
        // 单程票、-6 的前置是主钥匙，两条前置都在第 1 列），它们会竖着叠成两个独立任务。
        // 这里让后一个环节至少比前一个右一列 —— 线是横向的，环节就该横着排。
        let lastCol = -1;
        meta.drawn.forEach((id, i) => {
          let c = remap.get(colOf.get(id));
          if (c <= lastCol) c = lastCol + 1;
          lastCol = c;
          if (!perCol.has(c)) perCol.set(c, []);
          perCol.get(c).push({ id, i });
        });
        let h = 0;
        for (const arr of perCol.values()) {
          arr.sort((x, y) => x.i - y.i);          // 带内按线上顺序，别打乱箭头方向
          h = Math.max(h, arr.length);
        }
        // 这条线要占的所有列在 [r0, r0+h) 上都得空着 —— 只看 firstCol 的话，
        // 两条前置不同的线（疗养之旅 -2 和 -6）会竖着叠在同一列，看着像一条链。
        const lineCols = [...perCol.keys()];
        const lineFree = (r0) => {
          for (const c of lineCols) {
            for (let r = r0; r < r0 + h; r += 1) if (occupied.get(c)?.has(r)) return false;
          }
          return true;
        };
        // 起点行：优先对齐到"第一颗的前置"所在行
        const firstId = meta.drawn[0];
        const firstCol = remap.get(colOf.get(firstId));
        let startRow = Math.ceil(cursorY / pitch);
        const preds = (graph.reqs.get(firstId) || []).map(String).filter((p) => rowOf.has(p));
        if (preds.length) {
          const base = Math.round(rowOf.get(preds[0]));
          // 上下交替找最近空位。**允许往上越过本组起始行**（用户 2026-11-13：
          // "可以越过本组的起始行，让起始行往下移一行就好"）——
          // 越了就在这个组排完之后整组下移，把位置让出来（见下面 idsInGroup 那段）。
          let r = base;
          for (let k = 0; k <= 12; k++) {
            if (lineFree(base + k)) { r = base + k; break; }
            if (k > 0 && base - k >= 0 && lineFree(base - k)) { r = base - k; break; }
          }
          startRow = r;
        } else {
          // 没有前置的线（系列第一环、孤立任务）：以前直接从组起点开始，
          // 两条这样的线就会**撞在同一格**（用户 2026-11-13："长方形相交了"，
          // 实测「电池换新 ↔ 反将一军」「独立的代价 ↔ 识时务者为俊杰」两组节点完全重叠）。
          // 现在也要找个空位再落。
          let r = startRow;
          for (let k = 0; k < 32 && !lineFree(r); k += 1) r += 1;
          startRow = r;
        }
        for (const [c, arr] of perCol) {
          arr.forEach((it, k) => {
            const row = startRow + k;
            rowOf.set(it.id, row);
            groupKeyOf.set(it.id, g.key);
            // 插空列之后这条线（以及它右边的所有列）整体右移，左边腾出标题位
            xOf.set(it.id, c + shiftOf(c));
            mark(c, row);
            idsInGroup.push(it.id);
          });
        }
        const bottom = (startRow + h) * pitch + LINE_GAP_PX;
        if (bottom > cursorY) cursorY = bottom;
      }
      // 组内有线往上越界了（行号 < 组起始行）→ 整组下移那么多行，把上方让给它，
      // 而不是硬压到上一组身上。用户 2026-11-13："让起始行往下移一行就好"。
      let minRow = Infinity;
      for (const id of idsInGroup) {
        const r = rowOf.get(id);
        if (Number.isFinite(r) && r < minRow) minRow = r;
      }
      if (Number.isFinite(minRow) && minRow < groupStartRow) {
        const delta = groupStartRow - minRow;
        for (const id of idsInGroup) rowOf.set(id, rowOf.get(id) + delta);
        cursorY += delta * pitch;
      }
      cursorY += GROUP_GAP_PX;                    // 大矩形之间的分隔（整行都是它的，别人不许进）
    }
    const shelfY = cursorY;

    // 内部无边的线（枪匠 13 个交枪任务…）里，"跟线外也没关系"的节点强制改走 rest 横排：
    // 组内排布可能已经把它们按线的顺序塞进某一列了，这里清掉重排。
    // 有外部边的（HK MP5 → 圈内人）留着 —— 搬走会把那条边拉成一根跨十几行的长线。
    for (const ln of lineList) {
      const lineSet = new Set(ln.map(String));
      if (graph.edges.some((e) => lineSet.has(e.from) && lineSet.has(e.to))) continue;
      for (const id of ln) {
        const key = String(id);
        if (!ids.has(key) || isoSet.has(key)) continue;
        if ((graph.reqs.get(key) || []).length || (graph.succ.get(key) || []).length) continue;
        rowOf.delete(key);
        groupKeyOf.delete(key);
      }
    }

    // 没归到任何线的节点（在线上、但图上孤立，比如「猎人之路 - 流浪汉」）：
    // **横着排**，一行铺满再换行（用户 2026-11-13："别竖着排列，一起横着排但是不连线"）。
    // 以前是"逐列堆"：同一列的几个节点竖着摞下去，一列能拉出好几行高，白白占地方。
    // 它们本来就没有连线，横着排既省高度，也不影响任何箭头。
    const restList = [];
    for (let c = 0; c < cols; c++) {
      for (const id of buckets[c]) {
        if (rowOf.has(id)) continue;
        restList.push(id);
      }
    }
    // 一行铺多少颗：**按系列分组，每组占自己的行区间**（用户 2026-11-13：
    // "不是同一个 aaa，别摆在同一排"）—— 不同系列混在一行里，一眼看不出谁跟谁一伙。
    // 组内按 `ceil(sqrt(n))` 列排（摆成长方形，别拉成扁长条），组与组之间纵向接上。
    // 实测 48 颗 / 9 个系列：猎人之路 17 → 5×4、枪匠 12 → 4×3、其余 1~5 颗各自一小块。
    const restGroups = new Map();
    for (const id of restList) {
      const name = (graph.byId.get(id) || {}).name || '';
      const m = /^(.*?)\s*[-－—:：]\s*(.+)$/.exec(name);
      const key = m ? m[1].trim() : name;     // 没横杠的用整个名字当组
      if (!restGroups.has(key)) restGroups.set(key, []);
      restGroups.get(key).push(id);
    }
    // 大组在前，读起来更整齐（17 个的放最上面，1 个的收尾）
    const restOrder = [...restGroups.entries()].sort((a, b) => b[1].length - a[1].length);
    let restRow = 0;
    for (const [, arr] of restOrder) {
      const cols = Math.max(1, Math.ceil(Math.sqrt(arr.length)));
      arr.forEach((id, i) => {
        rowOf.set(id, (shelfY + (restRow + Math.floor(i / cols)) * pitch) / pitch);
        xOf.set(id, i % cols);
      });
      restRow += Math.ceil(arr.length / cols);
    }
    // 没归到任何线的节点（不属于任何一条线，或有 requires 但没被线收录）：单独算一组，
    // 否则它们会"没有组"，验收里就会看到"跨组边"（其实只是没归属）。
    for (const id of mainList) if (!groupKeyOf.has(id)) groupKeyOf.set(id, 'rest');
    banded = true;
  }

  // 没有线信息时退回重心排序：按父节点所在行的平均值重排（两遍，够用了；再多也看不出差别）
  if (!banded) {
    const assignRows = () => {
      for (const col of buckets) col.forEach((id, i) => rowOf.set(id, i));
    };
    assignRows();
    for (let pass = 0; pass < 2; pass++) {
      for (let c = 1; c < cols; c++) {
        const col = buckets[c];
        const bary = new Map();
        for (const id of col) {
          const ps = (graph.reqs.get(id) || []).filter((p) => rowOf.has(p) && ids.has(p));
          bary.set(id, ps.length ? ps.reduce((s, p) => s + rowOf.get(p), 0) / ps.length : rowOf.get(id));
        }
        col.sort((a, b) => (bary.get(a) - bary.get(b)) || (rowOf.get(a) - rowOf.get(b)));
        col.forEach((id, i) => rowOf.set(id, i));
      }
    }
  }

  // 单步任务那一块：全部排在主图**下方**，铺成一个长方形（用户 2026-11-12：
  // "把所有单步任务排列在下方，形成一个长方形"）。它们没有连线，跟主图混在一起只会添乱，
  // 单独一块既能一眼扫完，也不会把主图的列拉高。
  const nodes = [];
  for (let c = 0; c < cols; c++) {
    buckets[c].forEach((id, r) => {
      const node = graph.byId.get(id);
      // 二维摆放时 x 由所属组的横向偏移决定；没归组的退回原来的列号
      const xc = xOf.has(id) ? xOf.get(id) : c;
      const rc = rowOf.has(id) ? rowOf.get(id) : r;
      nodes.push({
        id,
        name: node.name,
        traderName: node.traderName,
        level: node.level,
        depth: xc,
        row: rc,
        group: groupKeyOf.get(id) || null,
        // 左边那一列是线标题（TITLE_W），所有节点整体右移，框里只写后缀
        x: TITLE_W + xc * (NODE_W + COL_GAP),
        y: rc * (NODE_H + ROW_GAP),
      });
    });
  }

  // 多份记录的前置边按实际显示代表归一，居中和最后画边必须使用同一套可见关系。
  const aliasMap = (opts && opts.alias instanceof Map) ? opts.alias : null;
  const resolve = (id) => (aliasMap && aliasMap.get(id)) || id;
  if (banded) {
    // 用户 2026-11-13：收藏家应在所有接入任务线的中间排，不能贴第一条前置（取决于数组顺序）。
    // 同类的中途汇合也适用；后面同排、单进单出的连续任务一起平移，避免汇合后马上折回原行。
    // 前置线和x/列号不动，从左到右处理，让后续汇合使用已经摆好的前置位置。
    const positions = new Map(nodes.map(n => [n.id, n]));
    const incoming = new Map(), outgoing = new Map();
    for (const e of graph.edges) {
      const from = resolve(e.from), to = resolve(e.to);
      if (from === to || !positions.has(from) || !positions.has(to)) continue;
      if (!incoming.has(to)) incoming.set(to, new Set());
      incoming.get(to).add(from);
      if (!outgoing.has(from)) outgoing.set(from, new Set());
      outgoing.get(from).add(to);
    }
    for (const n of [...nodes].sort((a, b) => a.x - b.x || a.y - b.y)) {
      const parents = incoming.get(n.id);
      if (!parents || parents.size < 2) continue;
      const ancestors = new Set([n.id]), pending = [...parents], upstream = [];
      while (pending.length) {
        const id = pending.pop();
        if (ancestors.has(id)) continue;
        ancestors.add(id); upstream.push(positions.get(id));
        for (const p of incoming.get(id) || []) pending.push(p);
      }
      const top = Math.min(...upstream.map(p => p.y)), bottom = Math.max(...upstream.map(p => p.y));
      const middle = (top + bottom) / 2;
      const groupNodes = nodes.filter(p => p.group === n.group);
      const bandTop = Math.min(...groupNodes.map(p => p.y)), bandBottom = Math.max(...groupNodes.map(p => p.y));
      // 偶数行也应精确对称，允许半行坐标；碰撞按矩形而非相同(x,y)判断。
      // 中间被同列任务占了就选最近的空位，保留8px净距，不挪前置线来给终点让位。
      const moving = [n];
      let tail = n;
      while (outgoing.get(tail.id)?.size === 1) {
        const next = positions.get([...outgoing.get(tail.id)][0]);
        if (incoming.get(next.id)?.size !== 1 || next.y !== n.y || next.x <= tail.x || next.group !== n.group) break;
        moving.push(next); tail = next;
      }
      const movingIds = new Set(moving.map(p => p.id));
      const neighbors = nodes.filter(p => !movingIds.has(p.id) && moving.some(m => p.x < m.x + NODE_W && p.x + NODE_W > m.x));
      const candidates = [middle, n.y];
      for (const p of neighbors) candidates.push(p.y - NODE_H - ROW_GAP, p.y + NODE_H + ROW_GAP);
      candidates.sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle) || a - b);
      const y = candidates.find(y => y >= bandTop && y <= bandBottom && neighbors.every(p =>
        y + NODE_H + ROW_GAP <= p.y || p.y + NODE_H + ROW_GAP <= y));
      if (y !== undefined) for (const p of moving) { p.y = y; p.row = y / pitch; rowOf.set(p.id, p.row); }
    }
  }

  // 2026-11-13「排版更舒服方便」：整行网格向上取整把22px组间距放大到了72px。
  // 在组内排位结束后仅平移整个组，保留列号/前后顺序/连通归属，将组间净距统一为32px。
  // 无边系列仍各占自己的横排，不能为省空间把不同前缀混在一行。
  if (banded) {
    const blocks = new Map();
    for (const n of nodes) {
      let key = n.group || 'rest';
      if (key === 'rest' && !(graph.reqs.get(n.id) || []).length && !(graph.succ.get(n.id) || []).length) {
        const match = /^(.*?)\s*[-－—:：]\s*(.+)$/.exec(n.name);
        key = 'rest:' + (match ? match[1].trim() : n.name);
        n.group = key;
      }
      let block = blocks.get(key);
      if (!block) { block = { nodes: [], top: Infinity, bottom: 0 }; blocks.set(key, block); }
      block.nodes.push(n);
      block.top = Math.min(block.top, n.y);
      block.bottom = Math.max(block.bottom, n.y + NODE_H);
    }
    let nextTop = 0;
    for (const block of [...blocks.values()].sort((a, b) => a.top - b.top)) {
      const shift = nextTop - block.top;
      for (const n of block.nodes) {
        n.y += shift; n.row = n.y / pitch; rowOf.set(n.id, n.row);
      }
      nextTop += block.bottom - block.top + 32;
    }
  }

  /** 主图实际占到的底边（分带布局下行号可能是小数，直接按像素算；单步任务从它下面开始排） */
  let mainBottom = 0;
  for (const id of mainList) {
    const r = rowOf.get(id);
    if (Number.isFinite(r)) mainBottom = Math.max(mainBottom, r * pitch + NODE_H);
  }
  const isoTop = isoList.length && mainBottom ? mainBottom + ROW_GAP * 3 : 0;
  let isoGridCols = 0;
  if (isoList.length) {
    const nameOf = (id) => graph.byId.get(id).name;
    const traderOf = (id) => graph.byId.get(id).traderName || '';
    // 「进行中」的单步任务排最前面（用户 2026-11-12："看全部的时候，在做的单步任务调到最上面"）
    const pinned = (opts && opts.pinned) instanceof Set ? opts.pinned : null;
    const rank = (id) => (pinned && pinned.has(id) ? 0 : 1);
    isoList.sort((a, b) => (rank(a) - rank(b))
      || (traderOrderOfNode(a) - traderOrderOfNode(b))
      || (traderOf(a) || '').localeCompare(traderOf(b) || '', 'zh')
      || nameOf(a).localeCompare(nameOf(b), 'zh'));
    // 列数按"整块大约 2:1 的长方形"来定：太宽要横向拖很久，太窄又变回一根长条。
    // n 颗 × 单元格 244×54 → cols ≈ sqrt(n × 54/244 × 2)
    isoGridCols = Math.max(1, Math.ceil(Math.sqrt(
      (isoList.length * (NODE_H + ROW_GAP) * 2) / (NODE_W + COL_GAP),
    )));
    isoList.forEach((id, i) => {
      const node = graph.byId.get(id);
      const c = i % isoGridCols;
      const r = Math.floor(i / isoGridCols);
      nodes.push({
        id,
        name: node.name,
        traderName: node.traderName,
        level: node.level,
        depth: c,
        row: (isoTop + r * pitch) / pitch,
        single: true,   // 渲染层据此加 .single（虚线框），和"有关系的"任务区分开
        // 跟主图同一列起点（左边那条 TITLE_W 是标题列），上下两块才对齐
        x: TITLE_W + c * (NODE_W + COL_GAP),
        y: isoTop + r * pitch,
      });
    });
  }

  // 兜底去重：插空列 + 整组下移 + 上下交替找位，几种规则叠在一起偶尔还是会撞格
  // （实测「电池换新 ↔ 反将一军」「独立的代价 ↔ 识时务者为俊杰」两组节点坐标完全相同）。
  // 这里按 (x, y) 扫一遍，撞了就把后来那颗往下挪一行，直到空出来 ——
  // 节点位置是权威数据，宁可多占一行，也不能让两个任务叠在一起看不见。
  const taken = new Set();
  for (const n of nodes) {
    let guard = 0;
    while (taken.has(`${n.x},${n.y}`) && guard < 64) {
      n.y += pitch;
      n.row = n.y / pitch;
      guard += 1;
    }
    taken.add(`${n.x},${n.y}`);
  }

  const pos = new Map(nodes.map((n) => [n.id, n]));
  const edges = [];
  // 同一任务在 dump 里可能有多份记录（「纺织业 - 1」有两条 id），图上是**两条平行链**。
  // buildQuestLines 早就把它们并成一个环节（`t.ids`），但布局拿到的是原始 id，于是画了两遍。
  // `opts.alias` 把别名 id 指回主 id：边重定向到主节点，重复的边只留一条，
  // 指向自己的自环直接丢掉（用户 2026-11-13："咋有俩纺织业"）。
  const edgeSeen = new Set();
  for (const e of graph.edges) {
    const from = resolve(e.from);
    const to = resolve(e.to);
    if (from === to) continue;
    if (!ids.has(from) || !ids.has(to)) continue;
    const key = `${from}>${to}`;
    if (edgeSeen.has(key)) continue;
    edgeSeen.add(key);
    const a = pos.get(from);
    const b = pos.get(to);
    if (!a || !b) continue;
    edges.push({
      from,
      to,
      // 从前置的右边沿出来，进后继的左边沿
      x1: a.x + NODE_W,
      y1: a.y + NODE_H / 2,
      x2: b.x,
      y2: b.y + NODE_H / 2,
    });
  }

  // 画布尺寸：按节点实际占到的最大 x/y 算（单步任务在下方，宽高两边都可能由它决定）
  let maxX = 0;
  let maxY = 0;
  for (const n of nodes) {
    if (n.x > maxX) maxX = n.x;
    if (n.y > maxY) maxY = n.y;
  }
  return {
    nodes,
    edges,
    width: nodes.length ? maxX + NODE_W : 0,
    height: nodes.length ? maxY + NODE_H : 0,
    cols,
  };
}

/**
 * 边画成**正交折线**：只走横（H）和竖（V），不出现斜线。
 *
 * 用户 2026-11-12："我说的直线意思是只在 xy 轴方向上的直线，现在这种排列会导致很多很密的线条"。
 * 斜线在节点密的地方会互相穿插、糊成一片；正交折线虽然多两个拐点，但每条线都沿着网格走，
 * 眼睛能跟着走完整条。走法：从前置右沿横着出去 → 到两列中间竖着对齐 → 再横着进后继左沿。
 * 同一行的两个节点（y1 === y2）直接一根横线，不留多余拐点。
 */
/**
 * 这条横线（y 固定、x 从 a 到 b）会不会从某个节点的框里穿过去？
 * 只用来决定"同行连线要不要从行间空隙绕一下"。
 */
function hitsNode(nodes, a, b, y) {
  if (!Array.isArray(nodes)) return false;
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  for (const n of nodes) {
    if (!n) continue;
    if (y <= n.y + 1 || y >= n.y + NODE_H - 1) continue;          // 不在这一行
    if (n.x + NODE_W <= lo + 2 || n.x >= hi - 2) continue;        // x 方向不重叠
    return true;
  }
  return false;
}

export function edgePath(edge, nodes) {
  const { x1, y1, x2, y2 } = edge;
  // 同行：本来一根横线就够，但如果中间压着别的任务（用户 2026-11-15：
  // "风流倜傥也穿过了战争之血"），就从下面的行间空隙绕过去，别从框里穿。
  if (y1 === y2) {
    if (!hitsNode(nodes, x1, x2, y1)) return `M${x1},${y1} H${x2}`;
    const laneY = Math.round(y1 + NODE_H / 2 + ROW_GAP / 2 + 2);
    const out = 10;
    return `M${x1},${y1} H${x1 + out} V${laneY} H${x2 - out} V${y2} H${x2}`;
  }
  // 跨行：竖线必须走在**列间空隙**里，不能走两列正中 —— 正中正好压在中间那一列的节点上，
  // 看起来就像"这条线连着那个任务"（收藏家的前置线穿过了临行密密缝 - 3 / - 4 和 化学品 - 4）。
  // 正向（目标在右）从源右沿出去 COL_GAP/2；反向从目标左沿退 COL_GAP/2。
  // 同一空隙里常有好几条线，用 from+to 的散列做 ±5px 微偏移，别完全叠死。
  let jitter = 0;
  const key = String(edge.from || '') + String(edge.to || '');
  if (key) {
    let h = 0;
    for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) | 0;
    jitter = ((Math.abs(h) % 3) - 1) * 5;
  }
  const gapX = x2 >= x1
    ? x1 + Math.round(COL_GAP / 2) + jitter
    : x2 - Math.round(COL_GAP / 2) + jitter;
  return `M${x1},${y1} H${gapX} V${y2} H${x2}`;
}

/**
 * 从"任务栏里还在的任务"推断哪些已经做完了。
 *
 * **两条规则都要**（少一条就会漏，用户实测报过）：
 *   1. **图闭包**：在做任务的全部祖先都已完成 —— `requires` 是唯一可靠的前置关系；
 *   2. **系列兜底**：同商人 + 同"去序号名字"的系列（惩罚者 1~6、塔科夫神射手 1~7…），
 *      序号比"在做的最小序号"小的都算完成。
 *
 * 为什么第 2 条不能省：上游 `requires` 经常缺一半，`塔科夫神射手 - 5` 在 dump 里甚至有
 * **两条同名记录**（两个 id），于是 4 有两个后继、切链在 4 处断开 —— 玩家勾了 6，
 * 光靠图只能推出 5，1~4 会被漏掉。玩家心里的模型是"6 都做到了一半，1~5 当然做完了"。
 *
 * 没有结尾序号的任务不参与第 2 条（「新起点」这种同名但等级 25/30/35/40 递进的任务
 * 是四个不同阶段，不能被当成一个系列乱勾）。
 *
 * @param {object} graph buildQuestGraph 的结果
 * @param {Set<string>} activeIds 任务栏里还在的任务 id
 * @returns {Set<string>} 推断为已完成的任务 id（**不含** activeIds 自己）
 */
export function inferDoneFromGraph(graph, activeIds) {
  const out = new Set();
  if (!graph || !activeIds || !activeIds.size) return out;

  // 1) 祖先闭包：只沿**单前置链**往上爬。
  // 遇到多前置的节点（缔结友谊有 3 个前置）就停 —— 多前置是汇合点，可能只走了
  // 其中一条分支，不能假设全部做完（用户 2026-11-13 明确要求）。
  {
    const stack = [...activeIds];
    const seen = new Set();
    while (stack.length) {
      const cur = String(stack.pop());
      if (seen.has(cur)) continue;
      seen.add(cur);
      const reqs = (graph.reqs.get(cur) || []).map(String);
      if (reqs.length !== 1) continue;
      const p = reqs[0];
      if (!activeIds.has(p)) out.add(p);
      stack.push(p);
    }
  }

  // 2) 系列兜底：同一个系列里，"在做的最小序号"之前的都算完成
  const series = new Map();
  for (const node of graph.byId.values()) {
    const { stem, num } = splitTrailingNum(foldText(node.name));
    if (num == null) continue;
    const key = `${node.traderId || ''}|${stem}`;
    let bucket = series.get(key);
    if (!bucket) { bucket = { minActive: Infinity, items: [] }; series.set(key, bucket); }
    const n = Number(num);
    bucket.items.push({ id: node.id, num: n });
    if (activeIds.has(node.id)) bucket.minActive = Math.min(bucket.minActive, n);
  }
  for (const bucket of series.values()) {
    if (!Number.isFinite(bucket.minActive)) continue;
    for (const it of bucket.items) {
      if (it.num < bucket.minActive && !activeIds.has(it.id)) out.add(it.id);
    }
  }
  return out;
}
