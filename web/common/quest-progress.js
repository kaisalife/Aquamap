'use strict';

/**
 * 任务进度按游戏模式分开存（PVP / PVE / PVPS 是三份独立存档）。
 *
 * 用户原话（2026-11-12）："还有，PVPS，PVP，PVE的任务和藏身处等级分开处理"。
 *
 * **为什么必须分开**：三套模式是三个角色。赛季角色的任务勾选和常规角色毫无关系；
 * PVE 的角色更是另一套进度。混在一起的表现是：
 *   - 在 PVE 里勾了/做完了任务，切回 PVP 也画成"已勾选 / 已完成"；
 *   - 在 PVP 里取消勾选，PVE 那边也一起没了；
 *   - 藏身处等级同理（PVE 的藏身处是另起炉灶的）。
 *
 * 存储形状（settings.quests.byMode）：
 *   { regular: { checked, done, doneSkip, ignored }, pve: {...}, pvps: {...} }
 * UI 偏好（面板开合、筛选、透明度、任务线视图…）**不**在这里 —— 那些跟进度无关，共用一份。
 *
 * 这个文件是纯函数：渲染层拿它把配置读成 Set、把 Set 写回配置；主进程那边对应的
 * 是 src/game-mode.js 的 questSlice()/hideoutSlice()（CJS，只读）。
 */

/** 三个模式键（顺序 = 界面按钮顺序，和 src/game-mode.js 的 MODES 一致） */
export const QUEST_MODES = ['regular', 'pve', 'pvps'];

/** 认不出的模式一律当 regular（和 modeLabel() 的兜底一致） */
export function normMode(mode) {
  return QUEST_MODES.includes(String(mode)) ? String(mode) : 'regular';
}

/** 一份空的进度（四个集合都是数组，方便直接序列化） */
export function emptyProgress() {
  return { checked: [], done: [], doneSkip: [], ignored: [] };
}

/** 某个模式的进度 -> Set（渲染层用 Set 做增删查） */
export function progressOf(questsCfg, mode) {
  const byMode = (questsCfg && questsCfg.byMode) || {};
  const raw = (byMode[normMode(mode)] && typeof byMode[normMode(mode)] === 'object') ? byMode[normMode(mode)] : {};
  const arr = (v) => (Array.isArray(v) ? v : []);
  return {
    checked: new Set(arr(raw.checked)),
    done: new Set(arr(raw.done)),
    doneSkip: new Set(arr(raw.doneSkip)),
    ignored: new Set(arr(raw.ignored)),
  };
}

/** 三个模式各读一份（initQuests 用） */
export function loadProgressByMode(questsCfg) {
  const out = {};
  for (const m of QUEST_MODES) out[m] = progressOf(questsCfg, m);
  return out;
}

/** Set 们 -> 配置里的数组形状（存盘用；三个模式都要带上，否则主进程那份会被整体替换掉） */
export function serializeByMode(byMode) {
  const out = {};
  for (const m of QUEST_MODES) {
    const p = (byMode && byMode[m]) || {};
    const arr = (s) => (s && typeof s.forEach === 'function' ? [...s] : []);
    out[m] = { checked: arr(p.checked), done: arr(p.done), doneSkip: arr(p.doneSkip), ignored: arr(p.ignored) };
  }
  return out;
}

/** 雷达/主地图只关心"这个模式下勾了哪些任务" */
export function checkedOf(questsCfg, mode) {
  const byMode = (questsCfg && questsCfg.byMode) || {};
  const raw = byMode[normMode(mode)];
  return Array.isArray(raw && raw.checked) ? raw.checked : [];
}
