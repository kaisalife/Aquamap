'use strict';

/**
 * 商人顺序与显示名（用户 2026-11-15 定稿）。
 *
 * 任务线按**起始任务**的商人排，顺序是：
 *   俄商 → 医生 → 黑商(fence) → skier → 美商(peacekeeper) → 机械师 →
 *   ragman → jaegar → BTR → 灯塔 → 竞技场裁判
 *
 * 为什么不用中文名排序：localeCompare 会把「竞技场裁判 / 医生 / 商人」排到前面，
 * 跟玩家实际跑任务的商人顺序完全对不上。
 *
 * fence 在上游数据里叫「商人」，按用户要求显示成「黑商」；
 * 没标商人的任务/任务线归到 BTR（用户："其他的任务商人分组，实际上两个里面的任务都是 BTR 的"）。
 */

export const TRADER_ORDER = [
  'prapor', 'therapist', 'fence', 'skier', 'peacekeeper',
  'mechanic', 'ragman', 'jaeger', 'btr-driver', 'lightkeeper', 'ref',
];

const NAME_ALIAS = Object.freeze({ fence: '黑商' });

/** 显示名：fence → 黑商，其余照上游数据 */
export function traderDisplayName(trader) {
  if (!trader) return '';
  return NAME_ALIAS[trader.slug] || trader.name || '';
}

/** 顺序下标；不在清单里的（塔兰 / 无线电台 / 幸存者…）排到最后 */
export function traderOrderIndex(traderOrSlug) {
  const slug = typeof traderOrSlug === 'string'
    ? traderOrSlug
    : ((traderOrSlug && traderOrSlug.slug) || '');
  const i = TRADER_ORDER.indexOf(slug);
  return i < 0 ? TRADER_ORDER.length : i;
}

/** 商人表里 BTR 司机的 id（没有就返回空串，调用方退回原行为） */
export function btrTraderId(tradersById) {
  const all = tradersById instanceof Map
    ? [...tradersById.values()]
    : Object.values(tradersById || {});
  const btr = all.find((t) => t && t.slug === 'btr-driver');
  return btr ? btr.id : '';
}

/** tradersById 可能是 Map，也可能是普通对象（测试两种都传） */
export function traderById(tradersById, id) {
  if (!id) return null;
  return tradersById instanceof Map ? tradersById.get(id) : (tradersById || {})[id] || null;
}
