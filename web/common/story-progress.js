'use strict';

/**
 * 剧情步骤勾选的**级联规则**（纯函数，方便单测）。
 *
 * 用户 2026-11-20：
 *   「剧情中序号高的点击了完成，那么前面的也要自动完成，前面的取消完成那么后面的也要取消」
 * 举例（塔科夫之旅）：勾上 18「使用对讲机联系港口守军」，
 *   17「想办法与港口终点站的守军联系」、16「找到港口终点站的入口」要一起勾上；
 *   反过来取消 17，18 也要取消。
 *
 * 为什么按「位置」而不是 `step.index`：界面渲染的是 `storyVisibleSteps()` 的结果
 * （剧情有分支变体，会藏掉一部分步骤）。用原始 index 比大小会跳过用户眼前那几行，
 * 也可能把已经藏起来的步骤算进去。调用方传进来的 pos 就是渲染时的下标。
 *
 * @param {number} stepCount 当前可见步骤总数
 * @param {number} pos 被点的那一步在可见列表里的下标
 * @param {boolean} on true = 勾选（往前全部完成）；false = 取消（往后全部取消）
 * @returns {number[]} 需要跟着改的下标（不含 pos 自己）
 */
export function storyCascadeTargets(stepCount, pos, on) {
  const n = Number(stepCount);
  const p = Number(pos);
  const out = [];
  if (!Number.isInteger(n) || !Number.isInteger(p) || p < 0 || p >= n) return out;
  if (on) {
    for (let i = 0; i < p; i++) out.push(i);
  } else {
    for (let i = p + 1; i < n; i++) out.push(i);
  }
  return out;
}

/**
 * 把一步剧情的地图点位**按地图分组**（纯函数）。
 *
 * 用户 2026-11-20：「如果某个剧情任务是同个物品多个刷新点，直接显示全部的刷新点，
 * 而不是一个点一个定位」。所以一个按钮 = 一张图 + 这张图上的全部点位。
 *
 * 数据里两种情况都有：一步最多 7 个点（Boreas 交液压油），也可能跨 4 张图
 * （「了解在塔科夫四处留下奇特符号的神秘人士」是 海关/森林/海岸线/储备站）。
 *
 * @param {Array<object>} maps 步骤的 maps 数组（每项至少带 mapId）
 * @returns {Array<[string, object[]]>} [[mapId, points], ...]，按首次出现顺序
 */
export function storyPointGroups(maps) {
  const byMap = new Map();
  for (const m of Array.isArray(maps) ? maps : []) {
    if (!m || !m.mapId) continue;
    if (!byMap.has(m.mapId)) byMap.set(m.mapId, []);
    byMap.get(m.mapId).push(m);
  }
  return [...byMap.entries()];
}
