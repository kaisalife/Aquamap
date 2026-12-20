'use strict';

/**
 * 每张地图各自的缩放倍率（本地记住，切图时恢复）。
 *
 * 为什么需要：
 *   地图尺寸差得很远 —— 工厂整图适配出来很小（用户反馈"默认缩放太小"），
 *   街区/海关适配出来又合适。全局只保留一个缩放，切图时要么重置（用户手动调好的白调），
 *   要么沿用上一张图的（从小图切到大图会只剩一小块）。
 *   所以按 detail.id 各记一份：切回哪张图，就用那张图上次的倍率。
 *
 * 存 localStorage 而不是 config.json：这是纯界面偏好，主进程用不上，
 * 也不该因为"换了个配置文件"就丢；写入失败（配额满/隐私模式）只是记不住，不影响使用。
 *
 * 只给主窗口用。雷达窗口的缩放由它自己的半径（miniRadius）决定，见 minimap.js#centerOnMap。
 */

export const SCALE_STORE_KEY = 'mapScales.v1';
/** 和 map-view 里的缩放钳制保持一致（0.01 ~ 60） */
export const SCALE_MIN = 0.01;
export const SCALE_MAX = 60;

export function clampScale(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(SCALE_MAX, Math.max(SCALE_MIN, n));
}

/**
 * @param {{getItem(k:string):string|null, setItem(k:string,v:string):void}} storage
 * @param {string} [key]
 */
export function createScaleStore(storage, key = SCALE_STORE_KEY) {
  const read = () => {
    try {
      const raw = storage && storage.getItem(key);
      const obj = raw ? JSON.parse(raw) : null;
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch { return {}; }
  };
  const write = (obj) => {
    try { storage.setItem(key, JSON.stringify(obj)); } catch { /* 记不住就算了 */ }
  };

  return {
    /** @returns {number|null} 没有记录（或记录坏了）返回 null，让调用方走"整图适配" */
    get(id) {
      if (!id) return null;
      return clampScale(read()[id]);
    },
    set(id, scale) {
      const v = clampScale(scale);
      if (!id || v == null) return null;
      const all = read();
      // 值没变就不写（拖地图时 emitView 会疯狂触发，避免无谓的 JSON 序列化）
      if (clampScale(all[id]) === v) return v;
      all[id] = v;
      write(all);
      return v;
    },
    all() { return read(); },
    clear() { write({}); },
  };
}
