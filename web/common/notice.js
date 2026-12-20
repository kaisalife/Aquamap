'use strict';

/**
 * 全局通知（用户 2026-12-01）。
 *
 * **位置是固定的：窗口水平居中、贴在上方**（CSS 在 map.css 的 `.app-notice`）。
 * 以后所有"操作完了说一句"的提示都走这里，别再各写一套 toast ——
 * 之前有两种（底部 storyToast / 顶部 quest-notice），位置不同、停留时间不同，
 * 用户看到的就是"提示一会儿在下面一会儿在上面"，还出现过永远不消失的那条。
 *
 * 两条硬约束，改之前先读：
 *
 * ① **同一句话不会无限续命**。历史 bug：主进程每次增量广播都把 `questReset` 重放一遍，
 *    渲染层于是每 ~420ms 喊一次 `storyToast('已清空任务勾选…')`，每次都 `clearTimeout`
 *    重置 2.8 秒，提示就永远挂在那儿（用户 2026-12-01 报的"这个提示不会消失"）。
 *    根因已在 main.js 的 broadcast 里修掉（一次性字段广播完就摘掉），
 *    这里再按"同文案短时间去重"兜一道底，防止别的重放路径把它续上。
 *
 * ② **旧定时器不许关掉新通知**。每次显示都领一个序号，定时器醒来先对序号，
 *    对不上说明后面又来了新通知，直接退出。
 */

/** 沿用老 id：HTML 里已经有这个 div，自检脚本和截图工具都按它找 */
const BOX_ID = 'story-toast';

/** 默认停留时长（毫秒） */
export const NOTICE_TTL = 2800;

/** 同文案去重窗口：比任何一次重放间隔都长，又短到不会吞掉用户真正的第二次操作 */
const DUP_WINDOW = 600;

const MAX_TTL = 10000;
const MIN_TTL = 800;

let timer = null;
let seq = 0;
/** 上一条真正显示过的通知（去重用） */
let last = { text: '', at: 0 };

function box() {
  let el = document.getElementById(BOX_ID);
  if (el) return el;
  // HTML 里万一被删了也能用：自己补一个，位置由 CSS 决定
  el = document.createElement('div');
  el.id = BOX_ID;
  el.className = 'app-notice hidden';
  el.setAttribute('role', 'status');
  document.body.appendChild(el);
  return el;
}

/**
 * 弹一条通知。
 * @param {string} text 文案（空字符串 = 收起）
 * @param {{ttl?:number, warn?:boolean}} [opts]
 *   ttl 停留毫秒（默认 NOTICE_TTL，夹在 800~10000）；warn = 用琥珀色，提醒级别
 * @returns {HTMLElement|null}
 */
export function notice(text, opts = {}) {
  const msg = String(text == null ? '' : text).trim();
  if (!msg) { hideNotice(); return null; }
  const el = box();
  const now = Date.now();
  const ttl = Math.min(MAX_TTL, Math.max(MIN_TTL, Number(opts.ttl) || NOTICE_TTL));

  // ① 去重：同文案在它自己还没到期之前又被喊了一遍 —— 当重放，什么都不做（**尤其别重置定时器**）
  if (msg === last.text && now - last.at < Math.max(DUP_WINDOW, 0)) return el;

  last = { text: msg, at: now };
  const my = ++seq;

  el.textContent = msg;
  el.classList.toggle('warn', Boolean(opts.warn));
  el.classList.remove('hidden');

  // ② 只有自己那一轮的定时器才许收起来
  clearTimeout(timer);
  timer = setTimeout(() => {
    if (my !== seq) return;
    el.classList.add('hidden');
    last = { text: '', at: 0 };
  }, ttl);
  return el;
}

/** 立刻收起（切图、开设置之类"上下文变了"的地方可以主动清场） */
export function hideNotice() {
  seq += 1;
  clearTimeout(timer);
  timer = null;
  last = { text: '', at: 0 };
  const el = document.getElementById(BOX_ID);
  if (el) el.classList.add('hidden');
}

/** 当前有没有在显示（自检 / 测试用） */
export function noticeVisible() {
  const el = document.getElementById(BOX_ID);
  return Boolean(el && !el.classList.contains('hidden'));
}
