/**
 * 「随机刷出」那句话的唯一口径（主地图卡片 + 资料库详情共用）。
 *
 * 背景（用户 2026-11-15 对着 Primorsky 天桥钥匙问"获取位置怎么没有"）：
 * 这把钥匙在数据里只出现在街区那 5 个「随机高价值战利品堆」——每处挂 71~94 件物品，
 * 不是固定钥匙架。原来只写四个字「随缘摸出」，等于什么都没说。
 *
 * 现在按用户定的口径：商人 / 跳蚤 / 固定位置刷新**三个都没有**时才落到这里，
 * 并且把"去哪摸"写清楚：地图名 + 几处 + 每处多少件物品随机。
 *
 * @param {Array<{mapName?:string, itemCount?:number}>} spots keyInfo().chanceSpots
 * @returns {string} 例如「随机刷出：塔科夫街区 · 5 处高价值战利品点（每处 71~94 件物品随机）」
 */
export function chanceSpotsText(spots) {
  const list = Array.isArray(spots) ? spots : [];
  if (!list.length) return '随机刷出（只在容器里摸到，没有固定点位）';
  const byMap = new Map();
  for (const sp of list) {
    const k = (sp && sp.mapName) || '未知地图';
    if (!byMap.has(k)) byMap.set(k, []);
    byMap.get(k).push(sp);
  }
  const parts = [];
  for (const [name, arr] of byMap) {
    const counts = arr.map((x) => Number(x && x.itemCount) || 0).filter((n) => n > 0);
    let rng = '';
    if (counts.length) {
      const lo = Math.min(...counts);
      const hi = Math.max(...counts);
      rng = lo === hi ? `每处约 ${lo} 件` : `每处 ${lo}~${hi} 件`;
    }
    parts.push(`${name} · ${arr.length} 处高价值战利品点${rng ? `（${rng}物品随机）` : ''}`);
  }
  return '随机刷出：' + parts.join('；');
}
