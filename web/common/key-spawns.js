'use strict';

/**
 * 「获取方式」里 Fandom Wiki 刷点那一段的渲染（资料库 + 信息窗共用）。
 *
 * 用户 2026-12-02 定的三条口径：
 *   1. Boss 名字**不翻译**（The Goons=三狗、Cultists=邪教徒 除外）；
 *   2. 只在 Boss / 邪教徒身上刷新的，**不写地图**，统一在最前面写「会在 xxx 身上刷新」；
 *      同一个 Boss 在几张图出现也只留一条 —— 「只编一个号，在Tagilla身上刷新就好了」；
 *   3. 同一个地图的多条刷点**共用一个编号**，不要一条一个号。
 *
 * 所以这里输出两段：先是 boss 行（无编号），再是「按地图分组、每张图一个编号」的列表。
 */

const escapeHtml = (s) => String(s == null ? '' : s)
  .replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]));

/** 英文名前后留空格，中文名（三狗 / 邪教徒）不留，免得出现「会在 三狗 身上刷新」 */
function bossLine(boss) {
  const gap = /[\u4e00-\u9fa5]/.test(boss) ? '' : ' ';
  return '会在' + gap + boss + gap + '身上刷新';
}

/** spawns 按地图归组，顺序按地图首次出现（Wiki 原文顺序，不重排） */
function groupSpawnsByMap(fdk) {
  const spawns = (fdk && Array.isArray(fdk.spawns)) ? fdk.spawns : [];
  const order = [];
  const byMap = new Map();
  for (const s of spawns) {
    const key = s.mapZh || s.map || '';
    if (!byMap.has(key)) { byMap.set(key, []); order.push(key); }
    byMap.get(key).push(s);
  }
  return order.map((k) => ({ map: k, items: byMap.get(k) }));
}

/**
 * @param {object} fdk  info.fandom
 * @param {object} [opts]
 * @param {number} [opts.maxMaps]        最多显示几张地图（信息窗用，资料库不限）
 * @param {number} [opts.maxItemsPerMap] 每张地图最多显示几条
 * @param {string} [opts.moreHint]       被折叠时的提示文案
 * @returns {string} HTML
 */
function keySpawnsHtml(fdk, opts) {
  const o = opts || {};
  const maxMaps = Number(o.maxMaps) > 0 ? Number(o.maxMaps) : Infinity;
  const maxItems = Number(o.maxItemsPerMap) > 0 ? Number(o.maxItemsPerMap) : Infinity;
  const moreHint = o.moreHint || '还有 %n 处，见资料库「钥匙」页';

  const bosses = (fdk && Array.isArray(fdk.bossSpawns)) ? fdk.bossSpawns : [];
  const groups = groupSpawnsByMap(fdk);
  if (!bosses.length && !groups.length) return '';

  let html = '';
  if (bosses.length) {
    html += '<div class="key-boss-list">';
    for (const b of bosses) {
      // maps 只进 title：玩家要的是"谁身上"，不是"哪张图"（Boss 会跑）
      const where = Array.isArray(b.mapZh) && b.mapZh.length ? b.mapZh.join('、') : '';
      html += '<div class="key-boss" title="' + escapeHtml(where || b.boss) + '">'
        + escapeHtml(bossLine(b.boss)) + '</div>';
    }
    html += '</div>';
  }

  if (groups.length) {
    let shown = 0;
    let hidden = 0;
    html += '<div class="key-map-list">';
    for (let i = 0; i < groups.length; i += 1) {
      if (i >= maxMaps) {
        for (const g of groups.slice(i)) hidden += g.items.length;
        break;
      }
      const g = groups[i];
      const items = g.items.slice(0, maxItems);
      hidden += g.items.length - items.length;
      shown += 1;
      html += '<div class="key-map">'
        + '<div class="key-map-name"><span class="key-map-no">' + shown + '.</span> '
        + escapeHtml(g.map) + '</div>';
      for (const s of items) {
        const desc = s.textZh || s.text || '';
        html += '<div class="key-map-item" title="' + escapeHtml((s.map || '') + '：' + (s.text || '')) + '">'
          + escapeHtml(desc) + '</div>';
      }
      html += '</div>';
    }
    html += '</div>';
    if (hidden > 0) {
      html += '<div class="detail-note key-more">' + escapeHtml(moreHint.replace('%n', String(hidden))) + '</div>';
    }
  }

  return html;
}

export { keySpawnsHtml, groupSpawnsByMap, bossLine, escapeHtml };
