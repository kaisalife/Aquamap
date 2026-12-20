/**
 * 搜索用的文本折叠（渲染层 ESM 版）。
 *
 * 和 src/search-fold.js（主进程 CJS 版）必须**逐字等价**：
 * 主进程用它建 OCR 查价的索引，渲染层用它过滤列表 —— 两边规则不一致就会出现
 * "查价认得出、列表搜不到"这种鬼问题。test/search-fold.test.js 会对比两边的输出。
 *
 * 规则：NFKC（全角→半角）→ 乘号×→x → 小写 → 去掉括号/引号/空白。
 * 这样 `3-[b-TG`、`3-(b-TG)`、`３－（ｂ－ＴＧ）` 折叠后都是 `3-b-tg`；
 * `hawk 火药`、`“Hawk”火药`、`"hawk"火药` 折叠后都是 `hawk火药`；
 * `12.7×55`、`12.7x55`、`１２.７×５５` 折叠后都是 `12.7x55`（OCR 把 x 读成 × 很常见）。
 */

const STRIP_RE = /[\s"'`()\[\]{}<>“”‘’„‟‚‛「」『』【】〔〕〈〉《》·.\-]/g;
// 乘号的各种写法：OCR / 排版里和字母 x 混用，不归一就"认得却匹配不上"
const TIMES_RE = /[×✕✖]/g;

/**
 * @param {string} input
 * @returns {string}
 */
export function foldText(input) {
  const s = String(input == null ? '' : input);
  let base = s;
  try { base = s.normalize('NFKC'); } catch { /* 不支持 normalize 就退回原串 */ }
  return base.replace(TIMES_RE, 'x').toLowerCase().replace(STRIP_RE, '');
}

export { STRIP_RE, TIMES_RE };
