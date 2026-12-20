'use strict';

/* ===========================================================================
 * 图片放大查看器（Wiki 刷点截图这类"缩略图看得见、看不清"的图）
 *
 * 为什么要有：资料库和信息窗里的 `.key-shots` 缩略图只有 88~96px 高，
 * 里面往往是"某个柜子上的一把钥匙"，不放大根本看不出在哪（用户 2026-12-02：
 * "资料库的图片应该能放大才对"）。缩略图上的 `cursor: zoom-in` 早就写了，
 * 但一直没有点击行为 —— 光标承诺了却做不到，比不写更糟。
 *
 * 交互和主窗口的赛季截图查看器（`#shot-viewer`）保持一致：
 *   滚轮缩放 / 拖动平移 / 双击复位 / 点击空白或 Esc 关闭。
 * 那个是绑在 map.html 固定 DOM 上的老实现，这里是独立可复用的（两个窗口都要用），
 * 所以自带 DOM + 自带样式，谁引入谁就能用，不用改 html/css。
 *
 * 注意 Esc：本模块在 **window 的捕获阶段** 注册，并且关图时
 * `stopImmediatePropagation()` —— 大地图窗口的 Esc 是"关大地图"，不能一次 Esc
 * 把图和地图一起关掉（那个监听也在 window 捕获阶段，谁先注册谁先跑，
 * 所以 `installShotZoom()` 必须在它之前调用）。
 * =========================================================================== */

const STYLE_ID = 'shot-zoom-style';
const BOX_CLASS = 'shot-zoom';

const CSS = `
.${BOX_CLASS} {
  position: fixed; inset: 0; z-index: 9999;
  background: rgba(4, 6, 9, 0.92);
  display: flex; align-items: center; justify-content: center;
  cursor: zoom-out; overflow: hidden;
}
.${BOX_CLASS}[hidden] { display: none; }
.${BOX_CLASS} img {
  max-width: 92vw; max-height: 84vh; width: auto; height: auto;
  border: 1px solid rgba(255,255,255,.14); border-radius: 8px;
  box-shadow: 0 10px 40px rgba(0,0,0,.7);
  cursor: grab; user-select: none; -webkit-user-drag: none;
  transition: transform .06s linear;
  background: #0b0e13;
}
.${BOX_CLASS} img.dragging { cursor: grabbing; transition: none; }
.${BOX_CLASS}-bar {
  position: absolute; left: 0; right: 0; bottom: 0;
  display: flex; align-items: center; gap: 12px;
  padding: 10px 16px; background: rgba(10, 14, 20, .9);
  border-top: 1px solid rgba(255,255,255,.12);
  font-size: 12px; color: #9aa4b2;
}
.${BOX_CLASS}-bar .cap { flex: 1; min-width: 0; color: #e6e8ee;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.${BOX_CLASS}-bar .hint { color: #6b7686; white-space: nowrap; }
.${BOX_CLASS}-bar button {
  background: none; border: 1px solid rgba(255,255,255,.18); color: #e6e8ee;
  border-radius: 6px; width: 26px; height: 26px; line-height: 1; cursor: pointer; font-size: 16px;
}
.${BOX_CLASS}-bar button:hover { background: rgba(255,255,255,.08); }
`;

let box = null;
let imgEl = null;
let capEl = null;
let zoom = 1;
let tx = 0;
let ty = 0;
let dragging = false;
let start = null;

function apply() {
  if (!imgEl) return;
  imgEl.style.transform = `translate(${tx}px, ${ty}px) scale(${zoom})`;
}

function reset() {
  zoom = 1; tx = 0; ty = 0;
  apply();
}

/** 懒建 DOM：不用放大功能的窗口（比如从没点开过钥匙）一点开销都没有 */
function ensureBox() {
  if (box) return box;
  if (!document.getElementById(STYLE_ID)) {
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = CSS;
    document.head.appendChild(st);
  }
  box = document.createElement('div');
  box.className = BOX_CLASS;
  box.hidden = true;
  box.innerHTML = '<img alt="" />'
    + '<div class="' + BOX_CLASS + '-bar">'
    + '<span class="cap"></span>'
    + '<span class="hint">滚轮缩放 · 拖动平移 · 双击复位 · 点击空白/Esc 关闭</span>'
    + '<button type="button" title="关闭">×</button>'
    + '</div>';
  imgEl = box.querySelector('img');
  capEl = box.querySelector('.cap');

  // 点空白关（点图本身是拖动，不关）
  box.addEventListener('click', (e) => { if (e.target === box) closeShotZoom(); });
  box.querySelector('button').addEventListener('click', (e) => { e.stopPropagation(); closeShotZoom(); });
  box.addEventListener('dblclick', (e) => { if (e.target === imgEl) reset(); });
  box.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoom = Math.max(0.4, Math.min(8, zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
    apply();
  }, { passive: false });
  imgEl.addEventListener('mousedown', (e) => {
    e.preventDefault();
    dragging = true;
    start = { x: e.clientX, y: e.clientY, tx, ty };
    imgEl.classList.add('dragging');
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging || !start) return;
    tx = start.tx + (e.clientX - start.x);
    ty = start.ty + (e.clientY - start.y);
    apply();
  });
  window.addEventListener('mouseup', () => {
    dragging = false; start = null;
    if (imgEl) imgEl.classList.remove('dragging');
  });
  document.body.appendChild(box);
  return box;
}

export function openShotZoom(src, caption) {
  if (!src) return false;
  ensureBox();
  reset();
  imgEl.src = src;
  imgEl.alt = caption || '';
  capEl.textContent = caption || '';
  box.hidden = false;
  return true;
}

export function closeShotZoom() {
  if (!box || box.hidden) return false;
  box.hidden = true;
  if (imgEl) imgEl.removeAttribute('src');
  return true;
}

export function shotZoomOpen() {
  return !!(box && !box.hidden);
}

/**
 * 让页面里的缩略图可放大（事件委托，卡片重画/列表重排都不用重新绑）。
 * @param {object} [opts]
 * @param {string} [opts.selector] 命中的缩略图选择器，默认 Wiki 刷点截图
 */
export function installShotZoom(opts = {}) {
  const selector = opts.selector || '.key-shots img';
  // Esc 抢在别人前面（大地图窗口的 Esc = 关地图，不能连图一起关）
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !shotZoomOpen()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    closeShotZoom();
  }, true);

  document.addEventListener('click', (e) => {
    const t = e.target;
    if (!t || !t.closest || !t.closest(selector)) return;
    const fig = t.closest('figure');
    const cap = (fig && fig.querySelector('figcaption') && fig.querySelector('figcaption').textContent)
      || t.getAttribute('alt') || '';
    if (openShotZoom(t.getAttribute('src'), cap)) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  return { open: openShotZoom, close: closeShotZoom };
}
