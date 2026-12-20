'use strict';

/**
 * 点「已完成」时在鼠标位置放一小朵烟花。
 *
 * 纯 canvas 粒子，不依赖任何库：一层全屏透明画布（pointer-events: none，不吃鼠标），
 * 爆炸时往里塞一批带拖尾的粒子，靠 requestAnimationFrame 自己跑完自己停。
 *
 * 三个容易踩的点：
 *   1. `<dialog>.showModal()` 会进 top layer —— 普通 canvas 挂在 body 上，z-index 写多少
 *      都盖不住它。所以画布要按当前打开的弹窗换宿主（ensureLayer 里挑）。
 *   2. 系统开了「减少动态效果」就别放：那是无障碍设置，不是给你炫技的地方。
 *   3. 粒子寿命按**毫秒**算，不按帧数。窗口切到后台时 rAF 会被节流成 1fps，
 *      按帧数算的话粒子一帧就"老死"，切回来只看到闪一下。
 *
 * 颜色：按**爆炸方向**分配色相（见 hsl 的注释），炸开是一个完整的彩虹色环。
 * 传 opts.colors 可以退回单色/指定色板。
 */

/**
 * 色相 -> css 颜色。
 *
 * 彩虹烟花按**爆炸方向**分配色相：往右的偏红、往上的偏绿、往左的偏青、往下的偏紫，
 * 一整圈正好转完 360°，炸开就是一个彩虹色环。这比"从固定色板随机取色"好看得多，
 * 也更像真烟花 —— 真烟花就是靠不同金属盐按方位烧出不同颜色。
 * @param {number} h 色相（度，自动取模）
 * @param {number} [light] 明度百分比
 */
function hsl(h, light = 62) {
  return `hsl(${((h % 360) + 360) % 360}, 100%, ${light}%)`;
}

const FRAME_MS = 16.7; // 60fps 下的一帧，物理量都按"多少帧"折算
/**
 * 拖尾最多保留几个历史位置（每颗粒子按 trailMax 取 60%~100% 的随机值，长短不一才自然）。
 *
 * 18 帧 ≈ 300ms：粒子寿命 0.6~1.1 秒，尾巴拉到 300ms 大概是"飞出去的那半程"，
 * 看着是一条完整的火线而不是一小截。之前是 7 帧（120ms），短得像刚点着的火柴。
 * 再往上拉（>20 帧）尾巴会追上炸开的中心，糊成一坨，且每帧的描边数会明显吃 CPU。
 */
export const TRAIL_LEN = 18;

let canvas = null;
let ctx = null;
let host = null;
let raf = 0;
let lastTs = 0;
const state = { parts: [], rings: [] };

function reducedMotion() {
  try {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch (e) {
    return false;
  }
}

function resize() {
  if (!canvas || !ctx) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = window.innerWidth;
  const h = window.innerHeight;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  canvas.style.width = w + 'px';
  canvas.style.height = h + 'px';
  // 之后所有绘制都按 CSS 像素算，不用到处乘 dpr
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

/** 画布跟着最上层的弹窗走：任务线弹窗是 modal，挂在 body 上会被压在底下一根毛都看不见 */
function ensureLayer() {
  const want = document.querySelector('dialog[open]') || document.body;
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.className = 'fx-fireworks';
    canvas.setAttribute('aria-hidden', 'true');
  }
  // 先拿到 ctx 再 resize —— resize 里要判 ctx，顺序反了第一次就白跑（画布停在 300×150）
  if (!ctx) ctx = canvas.getContext('2d');
  if (host !== want) {
    want.appendChild(canvas);
    host = want;
    resize();
  }
  return Boolean(ctx);
}

if (typeof window !== 'undefined') {
  window.addEventListener('resize', () => { if (canvas && host) resize(); });
}

/**
 * 造一朵烟花（纯数据，不碰 canvas）。抽出来是为了能在 Node 里单测寿命和衰减。
 * @param {number} x
 * @param {number} y
 * @param {{count?: number, power?: number, colors?: string[]}} [opts]
 * @returns {{parts: object[], rings: object[]}}
 */
export function spawnBurst(x, y, opts) {
  const o = opts || {};
  // 默认彩虹；调用方显式给 colors 就按它来（留一个单色烟花的口子）
  const colors = o.colors && o.colors.length ? o.colors : null;
  const power = o.power || 6.2;
  const count = Math.max(10, o.count || 44);
  const parts = [];
  const rings = [];

  for (let i = 0; i < count; i++) {
    // base = 这一颗粒子落在圆周的第几等分；色相跟着它走，整圈均匀铺满
    const base = (Math.PI * 2 * i) / count;
    const a = base + Math.random() * 0.3;
    const sp = power * (0.35 + Math.random() * 0.85);
    const hue = (base / (Math.PI * 2)) * 360;
    parts.push({
      x, y, px: x, py: y,
      vx: Math.cos(a) * sp,
      vy: Math.sin(a) * sp - 0.8, // 轻微上抛，落下来才有烟花的弧度
      life: 640 + Math.random() * 460, // 毫秒
      fade: 340,
      size: 1.9 + Math.random() * 2.3,
      // 每颗尾巴长短不同：全一样长看着像一圈栅栏，随机一点才像真火花
      trailMax: Math.max(4, Math.round(TRAIL_LEN * (0.6 + Math.random() * 0.4))),
      // 同一束的粒子色相相同，只抖一点色相和明度 —— 看起来是"一束一束"的颜色，不是彩色噪点
      color: colors
        ? colors[(Math.random() * colors.length) | 0]
        : hsl(hue + (Math.random() * 18 - 9), 56 + Math.random() * 16),
      grav: 0.055,
      trail: [], // 拖尾：最近几个历史位置，绘制时连成一条越往后越细越淡的线
    });
  }
  // 中心闪光：几颗又大又短的白点，让"炸开"那一下有亮度
  for (let i = 0; i < 6; i++) {
    const a = Math.random() * Math.PI * 2;
    const sp = power * 0.25 * Math.random();
    parts.push({
      x, y, px: x, py: y,
      vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
      life: 160 + Math.random() * 130, fade: 130,
      size: 4.6 + Math.random() * 2.6,
      color: '#ffffff', grav: 0.02, trail: [],
    });
  }
  rings.push({ x, y, r: 2, life: 380, max: 380, color: colors ? colors[0] : hsl(0), rainbow: !colors });
  return { parts, rings };
}

/**
 * 推进 dt 毫秒的物理（不画）。返回是否还有活着的粒子。
 * @param {{parts: object[], rings: object[]}} target
 * @param {number} dt 毫秒
 */
export function advanceBurst(target, dt) {
  const k = dt / FRAME_MS; // 相对"标准一帧"的倍数
  const drag = Math.pow(0.985, k);

  const parts = [];
  for (const p of target.parts) {
    p.px = p.x;
    p.py = p.y;
    p.vx *= drag;
    p.vy = p.vy * drag + p.grav * k;
    p.x += p.vx * k;
    p.y += p.vy * k;
    p.life -= dt;
    if (p.life > 0) {
      // 拖尾：每帧记一个位置，只留最近 trailMax 个（不设上限会一直吃内存）
      if (!p.trail) p.trail = [];
      p.trail.push({ x: p.x, y: p.y });
      const cap = p.trailMax || TRAIL_LEN;
      while (p.trail.length > cap) p.trail.shift();
      parts.push(p);
    }
  }
  target.parts = parts;

  const rings = [];
  for (const r of target.rings) {
    r.life -= dt;
    r.r += ((r.max - r.life) / r.max) * 2.6 * k + 1.4 * k;
    if (r.life > 0) rings.push(r);
  }
  target.rings = rings;

  return target.parts.length + target.rings.length > 0;
}

/**
 * 在 (x, y) 放一朵烟花。
 * @param {number} x 视口坐标（一般是点击位置或按钮中心）
 * @param {number} y
 * @param {{count?: number, power?: number, colors?: string[]}} [opts]
 */
export function burstFireworks(x, y, opts) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  if (reducedMotion()) return;
  if (!ensureLayer()) return;

  const b = spawnBurst(x, y, opts);
  for (const p of b.parts) state.parts.push(p);
  for (const r of b.rings) state.rings.push(r);

  canvas.style.display = 'block';
  if (!raf) raf = requestAnimationFrame(tick);
}

function draw() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  ctx.clearRect(0, 0, w, h);
  ctx.globalCompositeOperation = 'lighter'; // 粒子叠在一起会变亮，才有火花感

  for (const r of state.rings) {
    ctx.globalAlpha = (r.life / r.max) * 0.45;
    ctx.lineWidth = 1.4;
    if (r.rainbow) {
      // 圆环也按方位分色：24 段弧拼成一圈彩虹，和粒子的色相口径完全一致
      const SEG = 24;
      for (let i = 0; i < SEG; i++) {
        ctx.strokeStyle = hsl((i / SEG) * 360, 62);
        ctx.beginPath();
        ctx.arc(r.x, r.y, r.r, (i / SEG) * Math.PI * 2, ((i + 1) / SEG) * Math.PI * 2);
        ctx.stroke();
      }
    } else {
      ctx.strokeStyle = r.color;
      ctx.beginPath();
      ctx.arc(r.x, r.y, r.r, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  for (const p of state.parts) {
    const a = Math.min(1, p.life / p.fade);
    const baseW = p.size * (0.45 + a * 0.55);
    ctx.strokeStyle = p.color;
    // 尾巴是逐段描边的，**不能用圆头**：相邻两段的圆头会在每个顶点叠一次，
    // 段数一多（18 帧 = 17 段）整条尾巴就变成一串珠子。平头首尾正好对接，不会叠。
    ctx.lineCap = 'butt';
    const tr = p.trail || [];
    if (tr.length < 2) {
      // 刚炸开的前一两帧还没攒出尾巴，先点一个火星，别让粒子"凭空出现"
      ctx.globalAlpha = a;
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, Math.max(0.6, p.size * 0.5), 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    // 从最老的一段画到最新的一段：越老越细越淡，连起来就是一条会消散的尾巴。
    // 衰减曲线要**很平**：pow(t, 0.35) 让尾巴前半段也有三成以上的亮度。
    // 陡一点（0.75 那种）靠内 2/3 直接黑掉，几何上尾巴有 80% 半径那么长，肉眼只看到一小截。
    for (let i = 0; i < tr.length - 1; i++) {
      const t = (i + 1) / (tr.length - 1); // 0..1，越新越大
      ctx.globalAlpha = a * Math.pow(t, 0.35);
      ctx.lineWidth = baseW * (0.45 + t * 0.55);
      ctx.beginPath();
      ctx.moveTo(tr[i].x, tr[i].y);
      ctx.lineTo(tr[i + 1].x, tr[i + 1].y);
      ctx.stroke();
    }
    // 头上一颗火星：尾巴是线、头是个点，才像"烧着的粒子"而不是一束激光
    ctx.globalAlpha = a;
    ctx.fillStyle = p.color;
    ctx.beginPath();
    ctx.arc(p.x, p.y, Math.max(1, baseW * 0.52), 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
}

function tick(ts) {
  raf = 0;
  if (!ctx || !canvas) return;
  const now = typeof ts === 'number' ? ts : performance.now();
  // 掉帧时最多按 3 帧算，别让粒子一下瞬移到天边
  const dt = lastTs ? Math.min(now - lastTs, 48) : FRAME_MS;
  lastTs = now;

  const alive = advanceBurst(state, dt);
  draw();

  if (alive) {
    raf = requestAnimationFrame(tick);
  } else {
    canvas.style.display = 'none';
    lastTs = 0;
  }
}

/** 元素中心点（键盘触发时 clientX 是 0，用按钮中心更稳） */
export function centerOf(el) {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null;
  const r = el.getBoundingClientRect();
  if (!r.width && !r.height) return null;
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}
