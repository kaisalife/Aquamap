'use strict';

/**
 * 「任务线」：把 500 多个任务整理成玩家认知里的"一条线"（惩罚者 1→6、枪匠大师 1→13、
 * 灯塔商人主线…），再根据"任务栏里还在的任务"推断每条线走到了第几步。
 *
 * 数据只有 data/quests-dump.json 的 `requires`（前置任务 id），而它**残缺得厉害**：
 * 559 条任务里只有 203 条带前置，且同一个任务在 dump 里可能出现两份（不同 id、同名同级）。
 * 所以不能直接拿 requires 图切链 —— 那样会得到 400 条"线"，其中 300 多条只有一个任务，
 * 系列还会被切成两段（塔科夫神射手 1~4 和 5~7 各一条）。
 *
 * 三级归并（从可信到宽松）：
 *   1. **去重**：同商人 + 同名 + 同等级 + 同目标数 = 同一个任务（dump 里的重复条目），
 *      合并成一个节点，其余 id 记为 `ids` 别名（判断"做没做过"时任一命中即可）；
 *   2. **系列**：同商人 + 同"去序号名字"（`惩罚者 - 3` → `惩罚者`）≥2 个 → 一条线，
 *      按结尾序号排（这是玩家心里的线，也修好了被 requires 切断的系列）；
 *      没有序号但有共同前缀的（`口干舌燥 - 猎犬行动` / `口干舌燥 - 养家糊口`…）同样归一条；
 *   3. **前置链**：剩下的按 requires 切链，只有"前驱唯一且后继唯一"才串在一起，
 *      分叉/汇合点断开（收藏家有 5 个前置，不能把 5 条线粘成一条）。
 *
 * 纯函数，渲染层只负责画；单测见 test/quest-lines.test.js。
 */

import { foldText } from './search-fold.js';
import { traderDisplayName, traderOrderIndex, btrTraderId, traderById } from './trader-order.js';

/** 一条线最多走多少环（防御脏数据里的环） */
const MAX_LINE_LEN = 40;

/**
 * 拆出结尾的序号（折叠后的文本）：`惩罚者-3` -> { stem:'惩罚者', num:'3' }。
 * 和 src/quest-shot.js#splitTrailingNum 同一套规则（CJS/ESM 各一份，改一边记得改另一边）。
 */
export function splitTrailingNum(folded) {
  const m = /^(.*?)(\d+)$/.exec(folded);
  if (!m) return { stem: folded, num: null };
  const stem = m[1].replace(/[^\p{L}\p{N}]+$/u, '');
  return { stem: stem || m[1], num: m[2] };
}

/**
 * 去掉名字结尾的序号（**显示用**，不是折叠后的串）：
 * `惩罚者 - 3` -> `惩罚者`、`枪匠大师 - 13` -> `枪匠大师`、`湿活 - 1` -> `湿活`。
 * 认不出结尾序号就原样返回（`新手上路` 不会被砍成 `新手上`）。
 */
export function stripTrailingNumText(name) {
  const s = String(name == null ? '' : name).trim();
  if (!s) return '';
  // 结尾必须是「分隔符 + 纯数字」（可能带括号），否则不动
  const out = s.replace(/[\s\-—–_:：·]*[（(]?\d{1,2}[)）]?$/, '').trim();
  return out || s;
}

/**
 * 名字的"系列前缀"：`口干舌燥 - 猎犬行动` -> `口干舌燥`、`出警 - 商场` -> `出警`。
 * 没有「分隔符 + 内容」结构就返回 ''（`新手上路`、`情报之源` 都是独立任务名）。
 */
function nameHead(name) {
  const s = String(name == null ? '' : name).trim();
  if (!s) return '';
  const m = /^(.{2,}?)\s*[-–—:：]\s*\S/.exec(s);
  if (!m) return '';
  const head = m[1].trim();
  return head.length >= 2 ? head : '';
}

/** 一个节点是否算"已完成"：合并过的任务任一 id 命中都算 */
function isDoneTask(task, done) {
  if (!done || !done.size || !task) return false;
  const ids = task.ids && task.ids.length ? task.ids : [task.id];
  for (const id of ids) if (done.has(id)) return true;
  return false;
}

/** 一个节点是否算"任务栏里还在" */
function isActiveTask(task, active) {
  if (!active || !active.size || !task) return false;
  const ids = task.ids && task.ids.length ? task.ids : [task.id];
  for (const id of ids) if (active.has(id)) return true;
  return false;
}

/**
 * 归一化 + 去重。
 *
 * dump 里同一个任务会有两条记录（`人靠衣装 - 1`、`纺织业 - 2`、`塔科夫神射手 - 5`、
 * `独立的代价`… 共 8 组），以前它们会在线里变成两个一模一样的步骤，进度条也跟着算错。
 * 这里按「商人 + 名字 + 等级 + 目标数」合并，保留先出现的 id 当主 id。
 *
 * @param {Array} tasks
 * @returns {{nodes:Array, byId:Map<string,object>}}
 *   node = { id, ids:[], name, trader, level, requires:[nodeId], objectives }
 */
function normalizeQuestTasks(tasks) {
  const groups = new Map();
  for (const t of tasks || []) {
    if (!t || !t.id || !t.name) continue;
    const key = [
      t.trader || '',
      foldText(t.name),
      Number(t.level) || 0,
      (t.objectives || []).length,
    ].join('|');
    let node = groups.get(key);
    if (!node) {
      node = {
        id: String(t.id),
        ids: [String(t.id)],
        name: String(t.name),
        trader: t.trader || '',
        level: Number(t.level) || 0,
        requires: [],
        objectives: t.objectives || [],
      };
      groups.set(key, node);
    } else if (!node.ids.includes(String(t.id))) {
      node.ids.push(String(t.id));
    }
    // 合并前置（重复条目的前置可能只挂在其中一份上）
    for (const r of t.requires || []) {
      const rs = String(r);
      if (!node.requires.includes(rs)) node.requires.push(rs);
    }
  }

  const nodes = [...groups.values()];
  const byId = new Map();
  for (const n of nodes) for (const id of n.ids) byId.set(id, n);

  // 前置 id -> 合并后的节点 id（指向自己的、指向不存在任务的，全部丢掉）
  for (const n of nodes) {
    const reqs = [];
    for (const r of n.requires) {
      const p = byId.get(r);
      if (!p || p.id === n.id) continue;
      if (!reqs.includes(p.id)) reqs.push(p.id);
    }
    n.requires = reqs;
  }
  return { nodes, byId };
}

/** 名字的显示用"系列名"：所有环节去序号后同名就用它，否则 '' */
function sharedStemName(tasks) {
  const stems = tasks.map((t) => stripTrailingNumText(t.name));
  const first = stems[0] || '';
  if (!first) return '';
  return stems.every((s) => foldText(s) === foldText(first)) ? first : '';
}

/** 所有环节共享同一个前缀名（`口干舌燥 - X`）就用它，否则 '' */
function sharedHeadName(tasks) {
  const heads = tasks.map((t) => nameHead(t.name));
  const first = heads[0] || '';
  if (!first) return '';
  return heads.every((h) => h && foldText(h) === foldText(first)) ? first : '';
}

/** 系列排序：先按结尾序号（没序号的当 -1），再按等级，最后按名字 */
function sortSeries(tasks) {
  return [...tasks].sort((a, b) => {
    const na = splitTrailingNum(foldText(a.name)).num;
    const nb = splitTrailingNum(foldText(b.name)).num;
    const va = na == null ? -1 : Number(na);
    const vb = nb == null ? -1 : Number(nb);
    if (va !== vb) return va - vb;
    if ((a.level || 0) !== (b.level || 0)) return (a.level || 0) - (b.level || 0);
    return String(a.name).localeCompare(String(b.name), 'zh');
  });
}

/**
 * 构建任务线。
 * @param {Array<{id:string,name:string,trader?:string,level?:number,requires?:string[],objectives?:Array}>} tasks
 * @param {Map<string,{id:string,name:string}>|object} tradersById 商人表（Map 或普通对象都行）
 * @returns {Array<{id:string,name:string,traderId:string,traderName:string,tasks:object[],series:boolean,kind:string}>}
 *   `kind`：'series' 系列线 / 'chain' 前置链 / 'single' 孤立任务
 */
export function buildQuestLines(tasks, tradersById) {
  const btrId = btrTraderId(tradersById);
  const traderNameOf = (id) => {
    const t = traderById(tradersById, id);
    return t ? traderDisplayName(t) : '';   // fence → 黑商
  };

  const { nodes, byId } = normalizeQuestTasks(tasks);
  const taken = new Set(); // 已被某条线收走的节点 id
  const lines = [];

  // ---- 第 1 级：系列（同去序号名字 + 结尾序号） ----
  // **故意不按商人分**：dump 里同一系列各环的 trader 字段经常填错
  // （`直播 - 1/2` 挂在机械师、`直播 - 3/4/5` 挂在猎人；`邮递员派特 - 1` 在俄商、
  //  `- 2` 在医生…）。带结尾序号的同名任务几乎不可能是两条不同的线，按商人分只会把它们撕开。
  const stemBuckets = new Map();
  for (const n of nodes) {
    const stem = splitTrailingNum(foldText(n.name)).stem;
    const arr = stemBuckets.get(stem);
    if (arr) arr.push(n);
    else stemBuckets.set(stem, [n]);
  }
  for (const group of stemBuckets.values()) {
    if (group.length < 2) continue;
    const sorted = sortSeries(group);
    for (const n of sorted) taken.add(n.id);
    lines.push({ tasks: sorted, kind: 'series' });
  }

  // ---- 第 2 级：剩下的按 requires 切链 ----
  // 这一级必须排在"共同前缀分组"**前面**：`口干舌燥 - 猎犬行动 → 养家糊口 → …` 这 5 环
  // 是真·顺序链（只是 trader 字段散在三个商人身上），先按前缀分会把它撕成 2+2+1。
  // 反过来，`猎人之路 - 坏警察` 这种 17 个任务之间根本没有 requires 边，切链会剩下 17 个
  // 单步任务，交给第 3 级按前缀归堆 —— 那种组**不是顺序链**，推断进度时不能按顺序推。
  const rest = nodes.filter((n) => !taken.has(n.id));
  const restSet = new Set(rest.map((n) => n.id));
  const succ = new Map();
  for (const n of rest) {
    for (const r of n.requires) {
      if (!restSet.has(r)) continue;
      const arr = succ.get(r);
      if (arr) arr.push(n.id);
      else succ.set(r, [n.id]);
    }
  }
  const reqsOf = (n) => n.requires.filter((id) => restSet.has(id));

  const walked = new Set();
  const loose = []; // 切链后仍是单步的，留给第 3 级按前缀归堆
  for (const n of rest) {
    const reqs = reqsOf(n);
    // 起点：没有前置 / 有多个前置（汇合）/ 它的唯一前置还有别的后继（分叉）
    const isStart = reqs.length !== 1 || (succ.get(reqs[0]) || []).length !== 1;
    if (!isStart || walked.has(n.id)) continue;
    const chain = [];
    let cur = n;
    let guard = 0;
    while (cur && !walked.has(cur.id) && guard++ < MAX_LINE_LEN) {
      walked.add(cur.id);
      chain.push(cur);
      const nexts = succ.get(cur.id) || [];
      if (nexts.length !== 1) break;
      const next = byId.get(nexts[0]);
      if (!next) break;
      // 下一环必须"只认这一个前置"，否则它是分叉/汇合点，属于另一条线
      if (reqsOf(next).length !== 1) break;
      cur = next;
    }
    if (chain.length > 1) lines.push({ tasks: chain, kind: 'chain' });
    else if (chain.length === 1) loose.push(chain[0]);
  }
  // 兜底：环里没人被当成起点（脏数据）—— 每个没走过的任务各自成一条线，别丢任务
  for (const n of rest) {
    if (walked.has(n.id)) continue;
    walked.add(n.id);
    loose.push(n);
  }

  // ---- 第 3 级：单步任务按「商人 + 共同前缀」归堆 ----
  // 这一级**必须按商人分**：`万圣节：xx` 在三个商人手里是三组完全不同的任务，
  // 只看前缀会把 30 多个万圣节任务粘成一条。归出来的组不是顺序链（`sequential: false`），
  // 推断进度时不能"前面的都算完成"，只当勾选清单用。
  const headBuckets = new Map();
  const leftovers = [];
  for (const n of loose) {
    const head = nameHead(n.name);
    if (!head) { leftovers.push(n); continue; }
    const key = `${n.trader}|${foldText(head)}`;
    const arr = headBuckets.get(key);
    if (arr) arr.push(n);
    else headBuckets.set(key, [n]);
  }
  for (const group of headBuckets.values()) {
    if (group.length < 2) { leftovers.push(...group); continue; }
    lines.push({ tasks: sortSeries(group), kind: 'group' });
  }
  for (const n of leftovers) lines.push({ tasks: [n], kind: 'single' });

  // ---- 命名 + 排序 ----
  return lines
    .map((line) => {
      const first = line.tasks[0];
      const seriesName = sharedStemName(line.tasks) || sharedHeadName(line.tasks);
      const name = seriesName || String(first.name || '未命名任务');
      // 同名步骤（「新起点」四个阶段）：后面补等级，否则一条线里四行一模一样，勾哪个都不知道
      const counts = new Map();
      for (const t of line.tasks) counts.set(t.name, (counts.get(t.name) || 0) + 1);
      for (const t of line.tasks) {
        t.stepHint = counts.get(t.name) > 1 && t.level ? `Lv${t.level}` : '';
      }
      return {
        id: String(first.id),
        name,
        // 起始任务没标商人 → 归到 BTR（用户："其他"分组里的任务实际都是 BTR 的）
        traderId: first.trader || btrId,
        traderName: traderNameOf(first.trader || btrId) || '其他',
        tasks: line.tasks,
        // 系列线（所有环节共享同一个名字）：标题上标 ×N 更有意义
        series: line.tasks.length > 1 && Boolean(seriesName),
        kind: line.kind,
        // 能不能按"第 N 环之前都做完了"推进度：只有真·顺序（系列按序号 / 链按前置）才行。
        // 按前缀归出来的组（猎人之路 17 个任务彼此没有前置关系）只能当勾选清单，不能推。
        sequential: line.kind !== 'group',
        steps: line.tasks.length,
      };
    })
    .sort((a, b) => {
      // 用户 2026-11-15：按**起始任务**的商人顺序（俄商→医生→黑商→…），
      // 同一商人再按第一环等级，最后按名字。
      const ta = traderOrderIndex(traderById(tradersById, a.traderId) || a.traderId);
      const tb = traderOrderIndex(traderById(tradersById, b.traderId) || b.traderId);
      if (ta !== tb) return ta - tb;
      const la = a.tasks[0].level || 0;
      const lb = b.tasks[0].level || 0;
      if (la !== lb) return la - lb;
      return String(a.name).localeCompare(String(b.name), 'zh');
    });
}

/**
 * 一条线的进度。
 * @param {{tasks:object[]}} line
 * @param {Set<string>} done 已完成的任务 id
 * @returns {{done:number,total:number,current:object|null}}
 */
export function lineProgress(line, done) {
  const tasks = (line && line.tasks) || [];
  let n = 0;
  let current = null;
  for (const t of tasks) {
    if (isDoneTask(t, done)) n++;
    else if (!current) current = t;
  }
  return { done: n, total: tasks.length, current };
}

/**
 * 从"玩家勾选的任务"（= 游戏任务栏里还在的那些）推断完成进度：
 * 一条线上，**第一个还在任务栏里的环节之前的那些**，按定义已经做完了。
 *
 * 例：惩罚者 1→6，玩家只勾了「惩罚者 - 4」-> 推断 1/2/3 已完成，4 之后不动。
 * 只推断、不写盘；调用方还要用"用户手动取消过"的黑名单把推断结果盖掉。
 *
 * @param {Array<{tasks:object[]}>} lines
 * @param {Set<string>} activeIds 勾选中的任务 id
 * @returns {Set<string>} 推断为已完成的任务 id
 */
export function inferDoneFromActive(lines, activeIds) {
  const out = new Set();
  if (!activeIds || !activeIds.size) return out;
  for (const line of lines || []) {
    // 不是顺序链（按前缀归堆的组）不能按位置推：组里的任务彼此没有先后关系
    if (line && line.sequential === false) continue;
    const tasks = (line && line.tasks) || [];
    let idx = -1;
    for (let i = 0; i < tasks.length; i++) {
      if (isActiveTask(tasks[i], activeIds)) { idx = i; break; }
    }
    if (idx <= 0) continue; // 第一环就还在做（或者这条线上没勾任何环节）
    for (let i = 0; i < idx; i++) out.add(tasks[i].id);
  }
  return out;
}

/**
 * 这条线上"下一个该做"的环节 —— 点「完成」之后要自动标出来的那一环。
 *
 * 判定：按线的顺序找**第一个既没做完、也没被标「不想做/失败」**的环节。
 * 为什么要跳「不想做/失败」：那一环已经放弃了，还把它标成"下一个"等于让玩家去做一件
 * 他自己说过不做的事。跳过它，下一个才真的是"下一件要干的事"。
 *
 * 归堆组（`sequential: false`）返回 null：组里的任务彼此没有先后关系，
 * 挑一个标成"下一个"是凭空造顺序（和 stepsBefore/stepsAfter 同一套理由）。
 *
 * @param {object} line buildQuestLines() 的一条线
 * @param {Set<string>} done 已完成的任务 id
 * @param {Set<string>} [ignored] 「不想做/失败」的任务 id
 * @returns {object|null} 环节对象（line.tasks 里的一项）
 */
export function nextStepOf(line, done, ignored) {
  if (!line || line.sequential === false) return null;
  for (const t of line.tasks || []) {
    if (!t) continue;
    if (isDoneTask(t, done)) continue;
    const ids = t.ids && t.ids.length ? t.ids : [t.id];
    if (ignored && ignored.size && ids.every((id) => ignored.has(id))) continue;
    return t;
  }
  return null;
}

/**
 * 点「完成」之后，「任务栏勾选」该怎么挪：这一环取消勾选，下一环勾上。
 *
 * 用户原话（2026-11-11）：
 *   "我点击完成惩罚者-4（当前任务），应该会自动取消勾选惩罚者-4(当前任务)，
 *    并勾选（后置任务）惩罚者-5"。
 *
 * 为什么必须挪：勾选 = "我任务栏里还有它"，它决定地图上画哪些任务点、底栏「本图要带」
 * 算哪几把钥匙。做完还留着勾，地图会一直画着已经做完的任务地点；下一环不勾，
 * 又看不到新任务要去哪 —— 两头都不对。
 *
 * 和 nextStepOf 的区别：那个是"整条线上第一个没做完的"（渲染「下一个」标签用），
 * 这个是"**我做完的这环之后**第一个没做完也没放弃的" —— 跳着做任务时（先做了 1、3）
 * 两者会给出不同答案，这里要的是后者，否则点完成 3 会把你勾回 2。
 *
 * **最后一环是特例**（用户原话 2026-11-11："如果任务线中，一整条线最后的任务点击了完成，
 * 那么前面的所有任务都取消勾选，并且自动完成"）：顺序线的尾巴做完了 = 整条线做完了，
 * 所以 `finish: true` —— 整条线每一环都取消勾选（任务栏里不该还留着这条线的任何一环），
 * 并且由调用方把前面每一环一起标成已完成。
 * 归堆组（`sequential: false`，猎人之路那种）没有"最后一环"的概念，永远 `finish: false`。
 *
 * @param {object} line buildQuestLines 的一条线
 * @param {string} taskId 刚做完的环节 id（别名 id 也行）
 * @param {Set<string>} done 已完成的任务 id（调用时这一环应当已在里面）
 * @param {Set<string>} [ignored] 「不想做/失败」的任务 id
 * @returns {{uncheck: string[], check: string|null, finish: boolean}}
 *   `uncheck` 要取消勾选的 id（含别名）；`check` 要勾上的下一环；`finish` 是否整条线收尾
 */
export function activeShiftOnDone(line, taskId, done, ignored) {
  const out = { uncheck: [], check: null, finish: false };
  const key = String(taskId || '');
  if (!key) return out;
  const tasks = (line && line.tasks) || [];
  const step = tasks.find((t) => {
    const ids = t && t.ids && t.ids.length ? t.ids : [t && t.id];
    return ids.map(String).includes(key);
  });
  if (!step) return out;
  const after = stepsAfter(line, key);
  // 顺序线的尾巴：整条线收尾（前面每一环都取消勾选 + 由调用方标成已完成）
  if (!after.length && line && line.sequential !== false) {
    out.finish = true;
    for (const t of tasks) {
      const ids = t && t.ids && t.ids.length ? t.ids : [t && t.id];
      for (const id of ids) out.uncheck.push(String(id));
    }
    return out;
  }
  out.uncheck = (step.ids && step.ids.length ? step.ids : [step.id]).map(String);
  // 归堆组（sequential: false）的 stepsAfter 是空数组：组里没有"下一环"，只取消勾选
  const next = after.find((t) => {
    if (!t) return false;
    if (isDoneTask(t, done)) return false;
    const ids = t.ids && t.ids.length ? t.ids : [t.id];
    return !(ignored && ignored.size && ids.every((id) => ignored.has(id)));
  });
  if (next) out.check = String(next.id);
  return out;
}

/**
 * 一条顺序线上，`taskId` **前面**的那些环节（不含它自己）。
 *
 * 用途：手动把第 N 环标成已完成时，前面 1..N-1 环必须一起标 —— 能做到第 N 环，
 * 说明前面早就做完了。只勾第 N 环会让进度条停在「3/10」、任务需求也还在
 * 查价浮窗里劝你留东西，前后矛盾。
 *
 * 归堆组（`sequential: false`，彼此没有先后关系）返回空数组：组里推顺序就是错的。
 * @returns {Array} 前面的环节（原数组的切片，不改原数据）
 */
export function stepsBefore(line, taskId) {
  const tasks = (line && line.tasks) || [];
  if (line && line.sequential === false) return [];
  const key = String(taskId || '');
  if (!key) return [];
  const idx = tasks.findIndex((t) => {
    const ids = t && t.ids && t.ids.length ? t.ids : [t && t.id];
    return ids.map(String).includes(key);
  });
  return idx > 0 ? tasks.slice(0, idx) : [];
}

/**
 * 顺序线里排在某个任务**后面**的环节（`stepsBefore` 的镜像）。
 *
 * 用途：标「不想做/失败」时顺着线往下连带 —— 惩罚者 1 都不做了，2→6 自然也接不到。
 * 按前缀归堆的组（`sequential === false`，猎人之路 ×15 那种）彼此没有先后关系，返回空。
 * @param {object} line buildQuestLines 的一条线
 * @param {string} taskId 环节 id（别名 id 也行）
 * @returns {Array<object>} 后面的环节（不含自己）
 */
export function stepsAfter(line, taskId) {
  const tasks = (line && line.tasks) || [];
  if (line && line.sequential === false) return [];
  const key = String(taskId || '');
  if (!key) return [];
  const idx = tasks.findIndex((t) => {
    const ids = t && t.ids && t.ids.length ? t.ids : [t && t.id];
    return ids.map(String).includes(key);
  });
  return idx >= 0 ? tasks.slice(idx + 1) : [];
}

/** 搜索：线名 / 任一环节名命中（都用折叠后的文本比，中文全角半角不影响） */
export function lineMatchesQuery(line, query) {
  const q = foldText(query);
  if (!q) return true;
  if (foldText(line.name).includes(q)) return true;
  return (line.tasks || []).some((t) => foldText(t.name).includes(q));
}
