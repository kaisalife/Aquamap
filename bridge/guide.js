'use strict';

/**
 * 界面巡览（聚光灯引导）· 配合首个配置向导使用
 *
 * 由 sync-web.js 注入到 index.html（大地图 ?bigmap=1 不加载）。
 * 触发：
 *   - 向导完成后自动接一轮（config.onboarded === true && config.toured !== true）
 *   - 随时手动：Ctrl+Shift+T，或「设置 → 帮助与引导」
 * 行为：
 *   - 聚光灯高亮真实控件（box-shadow 挖洞），右侧卡片讲清楚"这是干什么的"
 *   - 目标面板收起时自动退回到它的开关按钮上，并提示"点一下展开"
 *   - ← → / Enter 翻页、Esc 退出、窗口缩放自动重新定位
 *   - 完成或退出都写 config.toured = true，老用户不会被打扰
 * 另外它还负责在设置弹窗里插入「帮助与引导」卡片（不动 Electron 版渲染层源码）。
 */

(function () {
  const qs = new URLSearchParams(location.search);
  if (qs.has('bigmap')) return;
  if (!window.api) return;

  const api = window.api;
  const Z = 100000;
  const LS_DONE = 'aqTourDone';

  /**
   * targets 里按顺序找第一个"看得见"的元素；全不可见时用 alt；
   * 都没有就把卡片放屏幕中间（不算失败）。
   */
  const STEPS = [
    {
      title: '带你认一遍主界面',
      body: '这是迁移版的主窗口：左边任务、中间地图、右边图例。沿着真实控件走一圈，大约 1 分钟，随时可以跳过。',
      tip: '以后想重看：Ctrl+Shift+T；想重看配置向导：Ctrl+Shift+O。',
    },
    {
      target: ['#map-select'],
      title: '选地图 / 楼层',
      body: '顶栏中间选地图。楼层会自动跟着你的高度走，也可以手动锁定某一层；卫星图与抽象图随时切换。',
      tip: '日志识别到你进图后，这里会自动切到对应的图。',
    },
    {
      target: ['#map-root'],
      title: '地图区怎么操作',
      body: '滚轮缩放、按住拖动平移；点标记看详情；右键地图可以画一条路径（Esc 取消）。',
      tip: '右侧图例控制"画什么"，左侧任务栏控制"画谁的任务"。',
    },
    {
      target: ['.statusbar'],
      title: '底部状态栏',
      body: '一眼看清：当前地图、模式、识别来源、楼层、坐标朝向、日志与截图状态、Boss、最近撤离。',
      tip: '识别来源写着"日志 / 截图"，能帮你判断定位到底有没有生效。',
    },
    {
      target: ['#quest-panel'],
      alt: '#btn-quests',
      altText: '任务栏现在是收起的：点一下这个按钮展开，再回来重看这一步也行。',
      title: '任务栏',
      body: '搜索任务、按本图/有地点/击杀区筛选、按商人分组。勾选的任务会画到地图上，底部还会汇总"本图要带"的钥匙。',
      tip: '「截图添任务」可以拿游戏截图批量更新进度。',
    },
    {
      target: ['#legend-panel'],
      alt: '#btn-legend',
      altText: '图例现在是收起的：点一下这个按钮展开。',
      title: '图例',
      body: '一大类一个开关：想让地图清爽就关掉不需要的类；「Aa」只留图标不显示文字。',
      tip: '击杀区、Boss、物资箱都在这里单独控制。',
    },
    {
      target: ['.controls'],
      title: '常用工具都在这一排',
      body: '三狗报告（PVE）、小地图雷达、图例、任务栏、尺子、导入截图、资料库、大地图、设置、关于。',
      tip: '鼠标停在按钮上会有完整说明。',
    },
    {
      title: '三个最常用的键',
      body: 'F3：鼠标停在物品名上查跳蚤价；F6：开关圆形小地图雷达；F7：几乎全屏的大地图。',
      tip: '单字母热键只在游戏前台时生效，不会影响你平时打字。',
    },
    {
      title: '就这些，开始用吧',
      body: '需要帮助时：设置 → 帮助与引导，那里能重跑向导和这次巡览。',
      tip: '日志目录和截图目录在设置里随时能改，改完即时生效。',
    },
  ];

  let idx = 0;
  let root = null;
  let blockEl = null;
  let holeEl = null;
  let cardEl = null;
  let cfg = null;
  let raf = 0;

  const CSS = `
  .aq-tour-root{position:fixed;inset:0;z-index:${Z};font:14px/1.55 "Microsoft YaHei",system-ui,sans-serif;color:#e8eef8}
  .aq-tour-block{position:fixed;inset:0;background:rgba(4,8,15,.74);animation:aqTourFade .18s ease-out}
  .aq-tour-block.cut{background:transparent}
  .aq-tour-hole{position:fixed;border-radius:10px;box-shadow:0 0 0 9999px rgba(4,8,15,.74);border:2px solid #e2b15a;transition:left .22s ease,top .22s ease,width .22s ease,height .22s ease;pointer-events:none}
  .aq-tour-hole.flat{box-shadow:none;border-color:transparent}
  .aq-tour-card{position:fixed;width:340px;max-width:calc(100vw - 24px);background:#0e1522;border:1px solid #2a3d57;border-radius:12px;box-shadow:0 18px 50px rgba(0,0,0,.5);padding:14px 16px 12px;animation:aqTourPop .2s cubic-bezier(.2,.9,.3,1.2)}
  .aq-tour-card h4{margin:0 0 6px;font-size:15px;color:#fff;display:flex;align-items:center;gap:8px}
  .aq-tour-card h4 .k{font-size:11px;color:#1b1608;background:#e2b15a;border-radius:999px;padding:1px 7px;font-weight:700}
  .aq-tour-card p{margin:0;color:#b9c7d9}
  .aq-tour-card .tip{margin-top:8px;padding:8px 10px;border-radius:8px;background:#101d2d;border:1px solid #1f3149;color:#8fa6c2;font-size:12.5px}
  .aq-tour-card .alt{margin-top:8px;color:#e5c47e;font-size:12.5px}
  .aq-tour-ft{display:flex;gap:8px;align-items:center;margin-top:12px}
  .aq-tour-ft .sp{margin-left:auto}
  .aq-tour-card button{cursor:pointer;border-radius:8px;border:1px solid #2c405b;background:#16233a;color:#dce6f5;padding:7px 12px;font:inherit;transition:background .15s}
  .aq-tour-card button:hover{background:#1c2c46}
  .aq-tour-card button.primary{background:#e2b15a;border-color:#e2b15a;color:#1b1608;font-weight:600}
  .aq-tour-card button.primary:hover{background:#eabf75}
  .aq-tour-card button.ghost{background:transparent}
  .aq-tour-card button:focus-visible{outline:2px solid #3d6a99;outline-offset:1px}
  .aq-tour-dots{display:flex;gap:4px;margin-left:auto;margin-right:2px}
  .aq-tour-dots i{width:6px;height:6px;border-radius:50%;background:#2b3f59;display:block}
  .aq-tour-dots i.on{background:#e2b15a}
  @keyframes aqTourFade{from{opacity:0}to{opacity:1}}
  @keyframes aqTourPop{from{opacity:0;transform:translateY(6px) scale(.985)}to{opacity:1;transform:none}}
  @media (prefers-reduced-motion: reduce){.aq-tour-block,.aq-tour-card,.aq-tour-hole{animation:none!important;transition:none!important}}
  `;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function visible(node) {
    if (!node) return false;
    const r = node.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(node);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0';
  }

  /** 找出这一步要照亮的元素；返回 {node, fellBack} */
  function resolveTarget(s) {
    for (const sel of s.target || []) {
      const node = document.querySelector(sel);
      if (visible(node)) return { node, fellBack: false };
    }
    if (s.alt) {
      const node = document.querySelector(s.alt);
      if (visible(node)) return { node, fellBack: true };
    }
    return { node: null, fellBack: false };
  }

  function build() {
    const style = document.createElement('style');
    style.textContent = CSS;
    root = document.createElement('div');
    root.className = 'aq-tour-root';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.appendChild(style);

    blockEl = document.createElement('div');
    blockEl.className = 'aq-tour-block cut';
    root.appendChild(blockEl);

    holeEl = document.createElement('div');
    holeEl.className = 'aq-tour-hole';
    root.appendChild(holeEl);

    cardEl = document.createElement('div');
    cardEl.className = 'aq-tour-card';
    root.appendChild(cardEl);

    document.body.appendChild(root);
    render();
  }

  function render() {
    const s = STEPS[idx];
    const { node, fellBack } = resolveTarget(s);
    const rect = node ? node.getBoundingClientRect() : null;
    const pad = 6;

    if (rect) {
      blockEl.classList.add('cut');
      holeEl.classList.remove('flat');
      holeEl.style.left = Math.max(0, rect.left - pad) + 'px';
      holeEl.style.top = Math.max(0, rect.top - pad) + 'px';
      holeEl.style.width = Math.min(window.innerWidth, rect.width + pad * 2) + 'px';
      holeEl.style.height = Math.min(window.innerHeight, rect.height + pad * 2) + 'px';
    } else {
      blockEl.classList.remove('cut');
      holeEl.classList.add('flat');
      holeEl.style.width = '0px';
      holeEl.style.height = '0px';
      holeEl.style.left = '-100px';
      holeEl.style.top = '-100px';
    }

    const dots = STEPS.map((_, i) => `<i class="${i <= idx ? 'on' : ''}"></i>`).join('');
    cardEl.innerHTML =
      `<h4><span class="k">${idx + 1}/${STEPS.length}</span>${esc(s.title)}</h4>` +
      `<p>${esc(s.body)}</p>` +
      (fellBack && s.altText ? `<div class="alt">${esc(s.altText)}</div>` : '') +
      (s.tip ? `<div class="tip">${esc(s.tip)}</div>` : '') +
      `<div class="aq-tour-ft">` +
      (idx > 0 ? '<button class="ghost" data-act="prev">上一步</button>' : '') +
      `<div class="aq-tour-dots">${dots}</div>` +
      `<button class="ghost" data-act="skip">跳过</button>` +
      `<button class="primary" data-act="next">${idx === STEPS.length - 1 ? '完成' : '下一步'}</button>` +
      `</div>`;

    cardEl.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => {
        const act = b.getAttribute('data-act');
        if (act === 'prev') { idx = Math.max(0, idx - 1); render(); }
        else if (act === 'skip') finish(true);
        else if (act === 'next') {
          if (idx >= STEPS.length - 1) finish(false);
          else { idx++; render(); }
        }
      });
    });

    placeCard(rect);
    const first = cardEl.querySelector('button.primary');
    if (first && idx === 0) first.focus();
  }

  /** 卡片优先放在目标下方，放不下就放上方，再不行贴边 */
  function placeCard(rect) {
    const margin = 12;
    const gap = 14;
    const cw = Math.min(340, window.innerWidth - margin * 2);
    cardEl.style.width = cw + 'px';
    const ch = cardEl.offsetHeight || 220;
    let left;
    let top;
    if (rect) {
      left = rect.left + rect.width / 2 - cw / 2;
      top = rect.bottom + gap;
      if (top + ch > window.innerHeight - margin) {
        const above = rect.top - gap - ch;
        top = above >= margin ? above : window.innerHeight - ch - margin;
      }
    } else {
      left = (window.innerWidth - cw) / 2;
      top = Math.max(margin, (window.innerHeight - ch) / 2);
    }
    left = Math.max(margin, Math.min(left, window.innerWidth - cw - margin));
    top = Math.max(margin, Math.min(top, window.innerHeight - ch - margin));
    cardEl.style.left = Math.round(left) + 'px';
    cardEl.style.top = Math.round(top) + 'px';
  }

  /** 窗口缩放 / 面板滚动后重新定位（rAF 合并，避免每帧多次重排） */
  function reposition() {
    if (!root) return;
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (!root) return;
      const s = STEPS[idx];
      const { node } = resolveTarget(s);
      if (node) {
        const r = node.getBoundingClientRect();
        const pad = 6;
        holeEl.style.left = Math.max(0, r.left - pad) + 'px';
        holeEl.style.top = Math.max(0, r.top - pad) + 'px';
        holeEl.style.width = Math.min(window.innerWidth, r.width + pad * 2) + 'px';
        holeEl.style.height = Math.min(window.innerHeight, r.height + pad * 2) + 'px';
        placeCard(r);
      }
    });
  }

  async function start(opts) {
    if (root) return;
    // 配置向导正开着：等它完成的事件，别两个弹层叠在一起
    if (window.aqOnboarding && window.aqOnboarding.isOpen()) return;
    cfg = (await api.getConfig()) || {};
    idx = 0;
    build();
    window.addEventListener('resize', reposition);
    document.addEventListener('scroll', reposition, true);
    console.info('[guide] 界面巡览开始' + (opts && opts.auto ? '（首次自动）' : ''));
  }

  async function finish(skipped) {
    if (!root) return;
    root.remove();
    root = null;
    window.removeEventListener('resize', reposition);
    document.removeEventListener('scroll', reposition, true);
    try { localStorage.setItem(LS_DONE, '1'); } catch {}
    // 记到配置里：分区记忆（onboarded / toured 互不影响）
    if (!cfg || cfg.toured !== true) {
      try { await api.setConfig({ toured: true }); } catch (e) { console.warn('[guide] 保存 toured 失败', e); }
    }
    console.info('[guide] 界面巡览结束' + (skipped ? '（跳过）' : ''));
  }

  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 't') {
      e.preventDefault();
      const dlg = document.getElementById('settings-dialog');
      if (dlg && dlg.open) dlg.close(); // 设置是模态 dialog，盖在遮罩之上
      start({ auto: false });
      return;
    }
    if (!root) return;
    if (e.key === 'Escape') { e.preventDefault(); finish(true); return; }
    if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === 'Enter') {
      e.preventDefault();
      if (idx >= STEPS.length - 1) finish(false);
      else { idx++; render(); }
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      e.preventDefault();
      if (idx > 0) { idx--; render(); }
    }
  });

  // ---------------- 设置里的「帮助与引导」入口 ----------------

  function injectSettingsCard() {
    const grid = document.querySelector('#settings-dialog .settings-grid');
    if (!grid || document.getElementById('set-guide')) return;
    const sec = document.createElement('section');
    sec.className = 'settings-card';
    sec.id = 'set-guide';
    sec.innerHTML =
      '<h3>帮助与引导</h3>' +
      '<div class="hint">第一次用先跑向导（目录 / 模式 / 热键）；想认界面就跑一轮巡览，会直接高亮真实控件。</div>' +
      '<div class="dir-row" style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button type="button" id="guide-run-wizard">重新运行新手向导</button>' +
      '<button type="button" id="guide-run-tour">界面巡览</button>' +
      '</div>' +
      '<div class="hint">快捷键：<b>Ctrl+Shift+O</b> 向导 · <b>Ctrl+Shift+T</b> 巡览 · <b>Esc</b> 随时退出。</div>';
    grid.appendChild(sec);

    const dlg = document.getElementById('settings-dialog');
    const closeDlg = () => { if (dlg && dlg.open) dlg.close(); };
    const wiz = sec.querySelector('#guide-run-wizard');
    const tour = sec.querySelector('#guide-run-tour');
    if (wiz) wiz.addEventListener('click', () => {
      closeDlg();
      if (window.aqOnboarding) window.aqOnboarding.open();
    });
    if (tour) tour.addEventListener('click', () => {
      closeDlg();
      start({ auto: false });
    });
  }

  function ready(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn, { once: true });
    else fn();
  }

  ready(() => {
    injectSettingsCard();
    // 首次（向导已完成、还没巡览过）自动接一轮
    (async () => {
      try {
        const c = (await api.getConfig()) || {};
        if (c.onboarded === true && c.toured !== true) setTimeout(() => start({ auto: true }), 1400);
      } catch (e) {
        console.warn('[guide] 初始化失败', e);
      }
    })();
  });

  // 向导刚保存完：等它把弹层收掉再开始
  window.addEventListener('aq:onboarding-done', () => {
    setTimeout(() => start({ auto: true }), 500);
  });

  // 供排错 / 其它脚本调用
  window.aqTour = { start, next: () => { if (root) { if (idx >= STEPS.length - 1) finish(false); else { idx++; render(); } } } };
})();
