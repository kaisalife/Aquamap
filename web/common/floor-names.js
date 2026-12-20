'use strict';

/**
 * 楼层名（中文）与"这个点在几楼" —— 主地图与雷达共用，纯函数。
 *
 * 为什么单独放一个模块：楼层中文名原本只在 renderer/map.js 里（顶栏下拉用），
 * 但标记的 tooltip 也要说"这个保险箱在二层"，而 map-view.js 是共用模块、
 * 不能反向 import 页面脚本。放这里两边都能用，也不会出现两套名字。
 *
 * 判定口径必须和"自动楼层"一致（见 map-view.js#resolveFloorLayer）：
 *   高度落在某个 extents[].height 区间里 **并且**（如果有 bounds）点也落在矩形里。
 * 只看高度是不行的 —— 海关的 Underground 区间写着 [-1000, 0.5]，只按高度算的话
 * 地面上的箱子全会被说成"地下"。没命中任何一层 = 站在基础层（地面）。
 */

/** 上游 dump 里的层名是英文（Ground Floor / 2nd Floor / 破冰船的甲板名…） */
export const FLOOR_ZH = {
  Ground_Level: '地面层', 'Ground Floor': '地面层', Ground: '地面层',
  '1st Floor': '一层', '2nd Floor': '二层', '3rd Floor': '三层', '4th Floor': '四层', '5th Floor': '五层',
  Basement: '地下', Underground: '地下', Bunkers: '地堡', Tunnels: '地下管道', Garage: '车库',
  'Second Level': '二层', Technical: '技术层',
  // 破冰船（上游只有英文名）
  Infirmary: '医务室', Helipad: '直升机甲板', 'Gym/Canteen': '健身房 / 食堂',
  'Accommodation (lower)': '居住区（下层）', 'Accommodation (mid)': '居住区（中层）',
  'Accommodation (upper)': '居住区（上层）', "Officers' Deck": '军官甲板',
  'Stairs (blocked)': '楼梯（封闭）', Bridge: '舰桥', 'Bridge Roof': '舰桥顶',
  'Control Room': '控制室', 'Engine Room': '轮机舱', 'Engine Room (upper)': '轮机舱（上层）',
  'Fuel Pumps (lower)': '燃油泵（下层）', 'Fuel Pumps': '燃油泵', 'Storage/Security': '储藏 / 安保区',
};

/** 楼层显示名：认得的中文，认不出的原样返回（底图那层在数据里本来就叫"一层"之类） */
export function floorLabel(name) {
  const key = String(name == null ? '' : name);
  return FLOOR_ZH[key] || key;
}

/**
 * 楼层**序号**：把各种写法压成一个数字，方便跨数据源比对。
 *
 * 为什么需要：eftarkov 的 BOSS 刷新范围只给 `floor_key`（'-1' / '1' / '2' / '3'），
 * 我们的底图层叫 '2nd Floor' / 'First_Floor' / '二层' / '地面层' —— 名字对不上，
 * 但序号能对上（用户 2026-12-08：「killa 是一个二层一个三层啊」）。
 *
 * 口径：地面层 = 1，地下 = -1，'2nd Floor'/'二层' = 2，认不出返回 null
 * （返回 null 时调用方**不要**据此把东西藏起来 —— 认不出不等于不在这一层）。
 */
export function floorNoOf(name) {
  const key = String(name == null ? '' : name).trim();
  if (!key) return null;
  if (/地下|basement|underground|bunker|tunnel/i.test(key)) return -1;
  if (/地面|ground/i.test(key)) return 1;
  const zh = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8 };
  const mZh = /([一二三四五六七八])\s*层/.exec(key);
  if (mZh) return zh[mZh[1]] || null;
  // '2nd Floor' / '3rd Floor' / '层2' / 'Floor 2' / 纯数字
  const mOrd = /(\d+)\s*(?:st|nd|rd|th)?\s*(?:floor|层)?/i.exec(key);
  if (mOrd) {
    const n = Number(mOrd[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

/** 点是否落在某个区域矩形里（bounds = [[x1,z1],[x2,z2], 名字]） */
function inBounds(bounds, x, z) {
  const px = Number(x), pz = Number(z);
  if (!Number.isFinite(px) || !Number.isFinite(pz)) return false;
  for (const rect of bounds || []) {
    if (!Array.isArray(rect) || rect.length < 2) continue;
    const [x1, z1] = rect[0];
    const [x2, z2] = rect[1];
    if (px >= Math.min(x1, x2) && px <= Math.max(x1, x2) &&
        pz >= Math.min(z1, z2) && pz <= Math.max(z1, z2)) return true;
  }
  return false;
}

/**
 * 某个点（x, z, 高度 y）属于哪一层。
 * @param {{name:string,svgLayer?:string,extents:{height:number[],bounds?:any[]}[]}[]} layers
 * @returns {object|null} 命中的层；没命中任何一层返回 null（= 基础层/地面）
 */
export function floorAtPoint(layers, x, z, y) {
  const yy = Number(y);
  if (!Array.isArray(layers) || !layers.length || !Number.isFinite(yy)) return null;
  for (const l of layers) {
    for (const ext of (l && l.extents) || []) {
      const range = ext && ext.height;
      if (!Array.isArray(range) || range.length < 2) continue;
      if (yy < Number(range[0]) - 0.5 || yy > Number(range[1]) + 0.5) continue;
      // 有区域矩形就必须落在矩形里（和自动切层同一套判定）
      if (ext.bounds && ext.bounds.length && !inBounds(ext.bounds, x, z)) continue;
      return l;
    }
  }
  return null;
}

/**
 * 楼层显示名（标记 tooltip 用）。
 * 只有一层的地图不返回东西 —— 那种图写"在地面层"是废话，还会把 tooltip 撑长。
 * @param {string} baseLayer 基础层名（detail.svgLayer），没命中任何一层时用它
 */
export function floorLabelAtPoint(layers, baseLayer, x, z, y) {
  if (!Array.isArray(layers) || layers.length <= 1) return '';
  const hit = floorAtPoint(layers, x, z, y);
  if (hit) return floorLabel(hit.name || hit.svgLayer);
  return baseLayer ? floorLabel(baseLayer) : '';
}
