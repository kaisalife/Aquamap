'use strict';

/**
 * 新手引导（首次启动向导）· 交互打磨版
 *
 * 由 sync-web.js 注入到 index.html（大地图 ?bigmap=1 不加载）。
 * 触发条件：config.onboarded !== true 且 logsPath 为空 —— 也就是"真的第一次用"。
 * 之后想再看一遍：Ctrl+Shift+O，或在「设置 → 帮助与引导」里点「重新运行新手向导」。
 *
 * 六步：欢迎 → 游戏日志目录 → 截图目录 → 游戏模式与显示 → 热键 → 完成。
 * 交互细节：
 *   - 左侧步骤栏可回跳（已走过的步骤点一下就回去改）
 *   - 目录类步骤会真实调命令检测，并把结果做成"绿勾 / 黄警 / 红错"三态
 *   - 日志没配好时，下一步按钮会变成「仍然继续（日志未设置）」，不做隐形拦路
 *   - 热键支持"按下按键捕获"，不用手输 F6/F7
 *   - 键盘：← → / PageUp PageDown 翻页、Enter 下一步、Esc 关闭、Tab 只在弹窗内循环
 *   - 进度记在 localStorage（重新打开能接着上次那一步），保存/跳过即清除
 *   - 完成后派发 `aq:onboarding-done`，界面巡览（guide.js）会接上
 */

(function () {
  const qs = new URLSearchParams(location.search);
  if (qs.has('bigmap')) return; // 大地图窗口不弹向导
  if (!window.api) return;

  const api = window.api;
  const LS_STEP = 'aqOnbStep';
  const STEPS = [
    { key: 'welcome', title: '欢迎', sub: '先看一眼你现在的环境' },
    { key: 'logs', title: '日志目录', sub: '决定自动切图 / 自动分层', required: true },
    { key: 'shots', title: '截图目录', sub: '决定能不能在图上定位' },
    { key: 'mode', title: '模式与显示', sub: '价格与任务用哪套数据' },
    { key: 'hotkeys', title: '热键', sub: '游戏里不用切窗口' },
    { key: 'done', title: '完成', sub: '确认一遍再保存' },
  ];

  let draft = null;
  let state = null;
  let step = 0;
  let root = null;
  let logsOk = false; // 日志目录是否已"检测通过"
  let shotsOk = false; // 截图目录是否可用（留空也算可用）
  let skipArmed = 0; // 「跳过引导」两段式确认的计时器
  let visited = new Set([0]);

  const CSS = `
  .aq-onb-mask{position:fixed;inset:0;background:rgba(4,8,15,.74);backdrop-filter:blur(3px);z-index:99999;display:flex;align-items:center;justify-content:center;animation:aqFade .18s ease-out}
  .aq-onb{width:min(860px,95vw);max-height:92vh;display:flex;flex-direction:column;background:#0e1522;color:#e8eef8;border:1px solid #24344c;border-radius:14px;box-shadow:0 24px 80px rgba(0,0,0,.55);font:14px/1.55 "Microsoft YaHei",system-ui,sans-serif;animation:aqPop .2s cubic-bezier(.2,.9,.3,1.2);overflow:hidden}
  .aq-onb-hd{display:flex;align-items:center;gap:10px;padding:14px 18px;border-bottom:1px solid #1d2b40;background:#0f1826}
  .aq-onb-hd b{font-size:16px;letter-spacing:.5px}
  .aq-onb-hd .hint{color:#8294ab;font-size:12.5px}
  .aq-onb-dots{display:flex;gap:6px;margin-left:auto}
  .aq-onb-dot{width:18px;height:4px;border-radius:2px;background:#26374f;transition:background .2s}
  .aq-onb-dot.on{background:#e2b15a}
  .aq-onb-x{cursor:pointer;color:#7f90a8;margin-left:10px;font-size:20px;line-height:1;padding:2px 6px;border-radius:6px}
  .aq-onb-x:hover{background:#1a2739;color:#cfdaea}
  .aq-onb-body{display:flex;min-height:0;flex:1}
  .aq-onb-rail{width:186px;flex:none;padding:14px 10px;border-right:1px solid #1d2b40;background:#0c1420;overflow:auto}
  .aq-onb-rail .it{display:flex;gap:9px;align-items:flex-start;padding:8px 9px;border-radius:8px;cursor:default;color:#8fa1b8}
  .aq-onb-rail .it.can{cursor:pointer}
  .aq-onb-rail .it.can:hover{background:#131f30}
  .aq-onb-rail .it.now{background:#17263a;color:#fff}
  .aq-onb-rail .num{width:20px;height:20px;flex:none;border-radius:50%;border:1px solid #2c405b;display:flex;align-items:center;justify-content:center;font-size:11.5px;margin-top:1px}
  .aq-onb-rail .it.now .num{background:#e2b15a;border-color:#e2b15a;color:#1b1608;font-weight:700}
  .aq-onb-rail .it.done .num{background:#1d3b2c;border-color:#2f6a4c;color:#6fd39b}
  .aq-onb-rail .tt{font-size:13px}
  .aq-onb-rail .ss{font-size:11.5px;color:#66788f;margin-top:1px}
  .aq-onb-pane{padding:20px 22px;overflow:auto;min-width:0;flex:1;animation:aqSlide .18s ease-out}
  .aq-onb h3{margin:0 0 6px;font-size:16px;color:#fff}
  .aq-onb p.sub{margin:0 0 16px;color:#93a3b8}
  .aq-onb .card{background:#121c2b;border:1px solid #1f2f45;border-radius:10px;padding:12px 14px;margin-bottom:12px}
  .aq-onb .row{display:flex;gap:8px;align-items:center}
  .aq-onb input[type=text]{flex:1;min-width:0;background:#0a1220;border:1px solid #27384f;color:#e8eef8;border-radius:8px;padding:9px 10px;font:inherit;transition:border-color .15s,box-shadow .15s}
  .aq-onb input[type=text]:focus{outline:none;border-color:#3d6a99;box-shadow:0 0 0 3px rgba(61,106,153,.22)}
  .aq-onb button{cursor:pointer;border-radius:8px;border:1px solid #2c405b;background:#16233a;color:#dce6f5;padding:9px 14px;font:inherit;transition:background .15s,border-color .15s,transform .06s}
  .aq-onb button:hover{background:#1c2c46}
  .aq-onb button:active{transform:translateY(1px)}
  .aq-onb button:focus-visible{outline:2px solid #3d6a99;outline-offset:1px}
  .aq-onb button.primary{background:#e2b15a;border-color:#e2b15a;color:#1b1608;font-weight:600}
  .aq-onb button.primary:hover{background:#eabf75}
  .aq-onb button.primary.warn{background:#8a6a2f;border-color:#a98138;color:#f6e9cf}
  .aq-onb button.ghost{background:transparent}
  .aq-onb .ok{color:#6fd39b}.aq-onb .bad{color:#f08f8f}.aq-onb .warn{color:#e2b15a}
  .aq-onb .hint{color:#8294ab;font-size:12.5px;margin-top:8px}
  .aq-onb .status{display:flex;gap:7px;align-items:flex-start;font-size:12.8px;margin-top:9px;padding:8px 10px;border-radius:8px;background:#0b1320;border:1px solid transparent}
  .aq-onb .status.ok{background:#0f2019;border-color:#24503b;color:#8fe0b5}
  .aq-onb .status.bad{background:#221214;border-color:#5a2a2e;color:#f0a0a0}
  .aq-onb .status.warn{background:#211a0e;border-color:#5a4520;color:#e5c47e}
  .aq-onb .kv{display:grid;grid-template-columns:120px 1fr;gap:6px 12px}
  .aq-onb .kv i{color:#8294ab;font-style:normal}
  .aq-onb .kv span{word-break:break-all}
  .aq-onb-ft{display:flex;gap:10px;align-items:center;padding:13px 18px;border-top:1px solid #1d2b40;background:#0f1826}
  .aq-onb-ft .sp{margin-left:auto}
  .aq-onb select{background:#0a1220;border:1px solid #27384f;color:#e8eef8;border-radius:8px;padding:8px 10px;font:inherit}
  .aq-onb label.chk{display:flex;gap:8px;align-items:center;margin:8px 0;color:#cfdaea;cursor:pointer}
  .aq-onb label.chk input{accent-color:#e2b15a}
  .aq-onb .mode{display:flex;gap:8px;flex-wrap:wrap}
  .aq-onb .mode button.on{background:#25405f;border-color:#3d6a99;color:#fff}
  .aq-onb .cap{min-width:150px;font-family:Consolas,monospace;letter-spacing:1px}
  .aq-onb .cap.wait{border-color:#e2b15a;color:#e2b15a}
  .aq-onb .split{height:1px;background:#1d2b40;margin:12px 0}
  @keyframes aqFade{from{opacity:0}to{opacity:1}}
  @keyframes aqPop{from{opacity:0;transform:translateY(8px) scale(.985)}to{opacity:1;transform:none}}
  @keyframes aqSlide{from{opacity:0;transform:translateX(6px)}to{opacity:1;transform:none}}
  @media (prefers-reduced-motion: reduce){.aq-onb,.aq-onb-pane,.aq-onb-mask{animation:none!important}}
  @media (max-width:760px){.aq-onb-rail{display:none}}
  `;

  function el(tag, attrs, html) {
    const n = document.createElement(tag);
    if (attrs) for (const k in attrs) {
      if (k === 'class') n.className = attrs[k];
      else if (k === 'value') n.value = attrs[k];
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), attrs[k]);
      else n.setAttribute(k, attrs[k]);
    }
    if (html != null) n.innerHTML = html;
    return n;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function rememberStep(v) {
    try { localStorage.setItem(LS_STEP, String(v)); } catch {}
  }

  function forgetStep() {
    try { localStorage.removeItem(LS_STEP); } catch {}
  }

  async function open() {
    if (root) { focusCard(); return; }
    if (!draft) {
      const cfg = (await api.getConfig()) || {};
      state = (await api.getState()) || {};
      draft = Object.assign({}, cfg);
    }
    // 接着上次没走完的那一步（完成/跳过时会清掉）
    let saved = 0;
    try { saved = Number(localStorage.getItem(LS_STEP) || 0) || 0; } catch {}
    step = Math.min(Math.max(saved, 0), STEPS.length - 2);
    visited = new Set([0]);
    for (let i = 0; i <= step; i++) visited.add(i);

    const style = el('style', null, CSS);
    root = el('div', { class: 'aq-onb-mask', role: 'dialog', 'aria-modal': 'true', 'aria-label': '新手引导' });
    root.appendChild(style);
    const card = el('div', { class: 'aq-onb' });
    root.appendChild(card);
    document.body.appendChild(root);
    render();
    osCheck();
  }

  function close() {
    if (root && root.parentNode) root.parentNode.removeChild(root);
    root = null;
  }

  function focusCard() {
    const card = root && root.querySelector('.aq-onb');
    if (!card) return;
    const target = card.querySelector('.aq-onb-pane input[type=text]') || card.querySelector('.aq-onb-ft button.primary');
    if (target) target.focus();
  }

  function osCheck() {
    // 截图目录留空也算"可用"；非空时检测存在性
    const p = (draft.screenshotsPath || '').trim();
    if (!p) { shotsOk = true; return; }
    api.pathExists(p).then((ok) => { shotsOk = !!ok; if (step === 2) render(); });
  }

  // ---------------- 骨架 ----------------

  function header() {
    const hd = el('div', { class: 'aq-onb-hd' });
    hd.appendChild(el('b', null, '新手引导'));
    hd.appendChild(el('span', { class: 'hint' }, '第 ' + (step + 1) + ' / ' + STEPS.length + ' 步 · ' + STEPS[step].title));
    const dots = el('div', { class: 'aq-onb-dots' });
    STEPS.forEach((_, i) => dots.appendChild(el('div', { class: 'aq-onb-dot' + (i <= step ? ' on' : '') })));
    hd.appendChild(dots);
    hd.appendChild(el('span', { class: 'aq-onb-x', title: '关闭（之后可按 Ctrl+Shift+O 重新打开）', onclick: close }, '×'));
    return hd;
  }

  function rail() {
    const box = el('div', { class: 'aq-onb-rail' });
    STEPS.forEach((s, i) => {
      const done = i < step;
      const can = done || visited.has(i);
      const it = el('div', {
        class: 'it' + (i === step ? ' now' : '') + (done ? ' done' : '') + (can ? ' can' : ''),
        title: can ? '回到这一步' : '',
        onclick: () => {
          if (!can) return;
          step = i;
          render();
        },
      });
      it.appendChild(el('span', { class: 'num' }, done ? '✓' : String(i + 1)));
      const txt = el('div');
      txt.appendChild(el('div', { class: 'tt' }, s.title));
      txt.appendChild(el('div', { class: 'ss' }, s.sub));
      it.appendChild(txt);
      box.appendChild(it);
    });
    return box;
  }

  /** 当前步骤是否有需要提醒的地方（返回提示文案，没有则 null） */
  function warning() {
    if (step === 1) {
      const p = (draft.logsPath || '').trim();
      if (!p) return '还没设置日志目录：自动切图/自动分层用不了，可以稍后在设置里补。';
      if (!logsOk) return '这个日志目录还没检测通过：确认选到 build\\Logs（点上面的「检测」）。';
    }
    if (step === 2 && !shotsOk) return '截图目录不存在（可以留空跳过，只是没有截图定位）。';
    return null;
  }

  function footer(card) {
    const ft = el('div', { class: 'aq-onb-ft' });
    if (step > 0) ft.appendChild(el('button', { class: 'ghost', onclick: () => { step--; render(); } }, '上一步'));
    if (step > 0 && step < STEPS.length - 1) {
      const b = el('button', { class: 'ghost' }, '跳过引导');
      b.addEventListener('click', () => {
        if (skipArmed) { skipAll(); return; }
        b.textContent = '再点一次确认跳过';
        b.classList.add('warn');
        clearTimeout(skipArmed);
        skipArmed = setTimeout(() => { skipArmed = 0; b.textContent = '跳过引导'; b.classList.remove('warn'); }, 3200);
      });
      ft.appendChild(b);
    }
    ft.appendChild(el('span', { class: 'sp' }));
    const warn = warning();
    if (step < STEPS.length - 1) {
      const label = step === 0 ? '开始配置' : warn ? '仍然继续' : '下一步';
      ft.appendChild(el('button', { class: 'primary' + (warn ? ' warn' : ''), onclick: next }, label));
    } else {
      ft.appendChild(el('button', { class: 'primary', onclick: finish }, '保存并开始使用'));
    }
    card.appendChild(ft);
  }

  function render() {
    visited.add(step);
    rememberStep(step === STEPS.length - 1 ? 0 : step);
    const card = root.querySelector('.aq-onb');
    card.innerHTML = '';
    card.appendChild(header());
    const body = el('div', { class: 'aq-onb-body' });
    body.appendChild(rail());
    const pane = el('div', { class: 'aq-onb-pane' });
    body.appendChild(pane);
    card.appendChild(body);
    [stepWelcome, stepLogs, stepShots, stepMode, stepHotkeys, stepDone][step](pane);
    footer(card);
    focusCard();
  }

  // ---------------- 各步骤 ----------------

  function stepWelcome(bd) {
    bd.appendChild(el('h3', null, '欢迎使用淼图 · Aqua Map（Tauri 版）'));
    bd.appendChild(el('p', { class: 'sub' }, '接下来 5 步把「读游戏日志 / 截图定位 / 小地图雷达 / 热键」配好。所有检测都是实时读盘，选错了随时可以回到上一步改。'));
    const c = el('div', { class: 'card' });
    const kv = el('div', { class: 'kv' });
    const rows = [
      ['数据目录', state.dataRoot || '（未识别）'],
      ['地图索引', (state.mapCount || 0) + ' 张'],
      ['程序版本', state.appVersion || '—'],
      ['配置文件', '保存后写到用户数据目录，随时可改'],
    ];
    for (const [k, v] of rows) {
      kv.appendChild(el('i', null, k));
      kv.appendChild(el('span', null, esc(v)));
    }
    c.appendChild(kv);
    bd.appendChild(c);
    const tip = el('div', { class: 'card' });
    tip.appendChild(el('b', null, '三步上手'));
    tip.appendChild(el('div', { class: 'hint' }, '① 选日志目录 → ② 选截图目录 → ③ 保存。之后按 F6 开小地图、F7 开大地图、F3 悬停查价。'));
    tip.appendChild(el('div', { class: 'hint' }, '引导走完会再带你认一遍主界面（可随时跳过，之后按 Ctrl+Shift+T 重看）。'));
    bd.appendChild(tip);
  }

  function stepLogs(bd) {
    bd.appendChild(el('h3', null, '游戏日志目录'));
    bd.appendChild(el('p', { class: 'sub' }, '日志用来判断「现在在哪张图、哪一层」。选游戏安装目录下的 build\\Logs（选它的上一级也行，检测会自动纠正）。'));
    const c = el('div', { class: 'card' });
    const row = el('div', { class: 'row' });
    const input = el('input', { type: 'text', placeholder: '例：F:\\SteamLibrary\\...\\Escape from Tarkov\\build\\Logs', value: draft.logsPath || '' });
    input.addEventListener('input', () => { draft.logsPath = input.value.trim(); logsOk = false; softRefresh(); });
    row.appendChild(input);
    row.appendChild(el('button', {
      onclick: async () => {
        const picked = await api.pickFolder({ title: '选择 Escape from Tarkov 的 build\\Logs 目录' });
        if (picked && picked.path) { input.value = picked.path; draft.logsPath = picked.path; logsOk = false; probeLogs(box); }
      },
    }, '选择文件夹…'));
    row.appendChild(el('button', { onclick: () => probeLogs(box) }, '检测'));
    c.appendChild(row);
    const box = el('div', { class: 'status warn' }, '选好后点「检测」——检测通过才会出现绿勾。');
    c.appendChild(box);
    bd.appendChild(c);
    bd.appendChild(el('p', { class: 'hint' }, '常见位置：<b>…\\Escape from Tarkov\\build\\Logs</b>。如果里面只有 application.log 之类的文件而没有 log_ 开头的目录，说明游戏还没进过一局。'));

    async function probeLogs(boxEl) {
      const el2 = boxEl || (root && root.querySelector('.aq-onb-pane .status'));
      const p = (draft.logsPath || '').trim();
      if (!p) {
        logsOk = false;
        setStatus(el2, 'bad', '路径是空的：点「选择文件夹…」选 build\\Logs。');
        softRefresh();
        return;
      }
      setStatus(el2, 'warn', '检测中…');
      const r = await api.probeLogsDir(p);
      if (!r) {
        logsOk = false;
        setStatus(el2, 'bad', '检测失败（命令没有返回）。');
      } else if (!r.exists) {
        logsOk = false;
        setStatus(el2, 'bad', '目录不存在：' + p);
      } else if (r.hasSessions) {
        logsOk = true;
        setStatus(el2, 'ok', '✓ 找到游戏会话目录（形如 log_2026.12.19_17-48-08_1.3.5.1.xxxx），可以继续。');
      } else if (r.fixed) {
        logsOk = false;
        setStatus(el2, 'warn', '这一层没有会话目录，正确的那一层是：<br><b>' + esc(r.fixed) + '</b>');
        const btn = el('button', { onclick: () => { draft.logsPath = r.fixed; input.value = r.fixed; probeLogs(el2); } }, '使用这个目录');
        el2.appendChild(document.createElement('br'));
        el2.appendChild(btn);
      } else {
        logsOk = false;
        setStatus(el2, 'bad', '没找到 log_ 开头的会话目录：确认选到 build\\Logs。');
      }
      softRefresh();
    }
    if (draft.logsPath) probeLogs(box);
  }

  function stepShots(bd) {
    bd.appendChild(el('h3', null, '截图目录'));
    bd.appendChild(el('p', { class: 'sub' }, '游戏内按截图键存下来的 PNG 文件名里带坐标，软件据此把「你刚才在哪」标到地图上。默认是文档目录下的 Escape from Tarkov\\Screenshots。'));
    const c = el('div', { class: 'card' });
    const row = el('div', { class: 'row' });
    const input = el('input', { type: 'text', placeholder: '截图目录（可以留空）', value: draft.screenshotsPath || '' });
    input.addEventListener('input', () => { draft.screenshotsPath = input.value.trim(); shotsOk = false; softRefresh(); });
    row.appendChild(input);
    row.appendChild(el('button', {
      onclick: async () => {
        const picked = await api.pickFolder({ title: '选择塔科夫截图目录' });
        if (picked && picked.path) { input.value = picked.path; draft.screenshotsPath = picked.path; check(); }
      },
    }, '选择文件夹…'));
    row.appendChild(el('button', { onclick: check }, '检测'));
    c.appendChild(row);
    const box = el('div', { class: 'status warn' }, '');
    c.appendChild(box);
    bd.appendChild(c);
    bd.appendChild(el('p', { class: 'hint' }, '留空也能用：没有截图定位，但日志识别的地图切换、任务同步照常。'));

    async function check() {
      const p = (draft.screenshotsPath || '').trim();
      if (!p) {
        shotsOk = true;
        setStatus(box, 'warn', '留空 —— 只是没有截图定位，可以继续。');
        softRefresh();
        return;
      }
      const ok = await api.pathExists(p);
      shotsOk = ok;
      setStatus(box, ok ? 'ok' : 'bad', ok ? '✓ 目录存在。' : '目录不存在（可以留空跳过）。');
      softRefresh();
    }
    check();
  }

  function stepMode(bd) {
    bd.appendChild(el('h3', null, '游戏模式与显示'));
    bd.appendChild(el('p', { class: 'sub' }, '模式决定价格与任务用哪套数据；自动模式会读日志里的 Session mode。'));
    const c = el('div', { class: 'card' });
    const modes = [['auto', '自动（读日志）'], ['regular', 'PVP'], ['pve', 'PVE'], ['pvps', 'PVP-S']];
    const wrap = el('div', { class: 'mode' });
    modes.forEach(([v, label]) => {
      const b = el('button', { class: draft.gameMode === v ? 'on' : '' }, label);
      b.addEventListener('click', () => {
        draft.gameMode = v;
        wrap.querySelectorAll('button').forEach((x) => x.classList.remove('on'));
        b.classList.add('on');
      });
      wrap.appendChild(b);
    });
    c.appendChild(wrap);
    bd.appendChild(c);

    const c2 = el('div', { class: 'card' });
    const mk = (key, label, hint) => {
      const l = el('label', { class: 'chk' });
      const cb = el('input', { type: 'checkbox' });
      cb.checked = draft[key] !== false;
      cb.addEventListener('change', () => { draft[key] = cb.checked; });
      l.appendChild(cb);
      l.appendChild(el('span', null, label + (hint ? ' <span class="hint">' + hint + '</span>' : '')));
      c2.appendChild(l);
    };
    mk('miniRadar', '启用小地图雷达窗口');
    mk('miniClickThrough', '雷达点击穿透（只显示、不挡鼠标）', '关掉后才能用 Ctrl+拖动平移地图');
    mk('ocrEnabled', '识物（OCR 查价 + 资料库价格自动刷新）', '首次按 F3 时会加载模型，约 1 秒');
    bd.appendChild(c2);
    bd.appendChild(el('p', { class: 'hint' }, '这些以后都能在「设置」里改，不确定就用默认。'));
  }

  function stepHotkeys(bd) {
    bd.appendChild(el('h3', null, '热键'));
    bd.appendChild(el('p', { class: 'sub' }, 'F 键或带 Ctrl/Alt/Shift 的组合全局生效；单字母（如 M）只在游戏前台时生效，不会影响你平时打字。'));
    const c = el('div', { class: 'card' });
    const mk = (key, label, dflt) => {
      const row = el('div', { class: 'row', style: 'margin:8px 0' });
      row.appendChild(el('span', { style: 'width:150px;color:#9fb0c6' }, label));
      const input = el('input', { type: 'text', value: draft[key] || dflt, style: 'max-width:220px' });
      input.addEventListener('input', () => { draft[key] = input.value.trim(); });
      row.appendChild(input);
      const btn = el('button', { class: 'cap' }, '按下按键捕获');
      btn.addEventListener('click', () => captureKey(btn, input, key));
      row.appendChild(btn);
      c.appendChild(row);
      return input;
    };
    mk('miniHotkey', '小地图开关', 'F6');
    mk('bigMapHotkey', '大地图开关', 'F7');
    mk('miniSizeUpHotkey', '雷达放大', '=');
    mk('miniSizeDownHotkey', '雷达缩小', '-');
    bd.appendChild(c);
    bd.appendChild(el('p', { class: 'hint' }, '改完保存后会立即重新注册；如果键被别的软件占用，程序会在控制台提示注册失败。'));
  }

  /** 按下按键捕获：点按钮后，下一次按键写进输入框（Esc 取消） */
  function captureKey(btn, input, key) {
    const old = btn.textContent;
    btn.textContent = '请按键…（Esc 取消）';
    btn.classList.add('wait');
    const done = (val) => {
      document.removeEventListener('keydown', onKey, true);
      btn.textContent = old;
      btn.classList.remove('wait');
      if (val) {
        input.value = val;
        draft[key] = val;
      }
    };
    const onKey = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') { done(null); return; }
      const parts = [];
      if (e.ctrlKey) parts.push('Ctrl');
      if (e.altKey) parts.push('Alt');
      if (e.shiftKey) parts.push('Shift');
      let k = e.key;
      if (k === ' ') k = 'Space';
      if (!['Control', 'Alt', 'Shift', 'Meta'].includes(k)) parts.push(k.length === 1 ? k.toUpperCase() : k);
      done(parts.join('+'));
    };
    document.addEventListener('keydown', onKey, true);
  }

  function stepDone(bd) {
    bd.appendChild(el('h3', null, '完成'));
    bd.appendChild(el('p', { class: 'sub' }, '点「保存并开始使用」后，这些设置会写入本地配置并立即生效。'));
    const c = el('div', { class: 'card' });
    const kv = el('div', { class: 'kv' });
    const rows = [
      ['日志目录', draft.logsPath || '（未设置）'],
      ['截图目录', draft.screenshotsPath || '（未设置）'],
      ['游戏模式', { auto: '自动', regular: 'PVP', pve: 'PVE', pvps: 'PVP-S' }[draft.gameMode] || draft.gameMode || '自动'],
      ['小地图', draft.miniRadar === false ? '关闭' : '开启' + (draft.miniClickThrough === false ? '（可交互）' : '（点击穿透）')],
      ['识物', draft.ocrEnabled === false ? '关闭' : '开启'],
      ['热键', (draft.miniHotkey || 'F6') + ' / ' + (draft.bigMapHotkey || 'F7')],
    ];
    for (const [k, v] of rows) {
      kv.appendChild(el('i', null, k));
      kv.appendChild(el('span', null, esc(v)));
    }
    c.appendChild(kv);
    bd.appendChild(c);
    const tip = el('div', { class: 'card' });
    tip.appendChild(el('b', null, '接下来'));
    tip.appendChild(el('div', { class: 'hint' }, '① 保存后会带你认一遍主界面；② 以后想再看这个向导：Ctrl+Shift+O；③ 想重看界面巡览：Ctrl+Shift+T（或设置 → 帮助与引导）。'));
    bd.appendChild(tip);
  }

  // ---------------- 导航 / 生命周期 ----------------

  /** 只重画页脚（检测结果变化时用，避免把输入框重建掉丢焦点） */
  function softRefresh() {
    if (!root) return;
    const card = root.querySelector('.aq-onb');
    const old = card.querySelector('.aq-onb-ft');
    if (!old) return;
    old.remove();
    footer(card);
  }

  function setStatus(node, kind, html) {
    if (!node) return;
    node.className = 'status ' + kind;
    node.innerHTML = html;
  }

  function next() {
    if (step >= STEPS.length - 1) return;
    step++;
    render();
  }

  async function skipAll() {
    clearTimeout(skipArmed);
    skipArmed = 0;
    await save({ onboarded: true });
    forgetStep();
    close();
    announceDone();
  }

  async function finish() {
    await save({
      logsPath: draft.logsPath || '',
      screenshotsPath: draft.screenshotsPath || '',
      gameMode: draft.gameMode || 'auto',
      miniRadar: draft.miniRadar !== false,
      miniClickThrough: draft.miniClickThrough !== false,
      ocrEnabled: draft.ocrEnabled !== false,
      miniHotkey: draft.miniHotkey || 'F6',
      bigMapHotkey: draft.bigMapHotkey || 'F7',
      miniSizeUpHotkey: draft.miniSizeUpHotkey || '=',
      miniSizeDownHotkey: draft.miniSizeDownHotkey || '-',
      onboarded: true,
    });
    forgetStep();
    close();
    announceDone();
  }

  async function save(patch) {
    try {
      await api.setConfig(patch);
    } catch (e) {
      console.error('[onboarding] 保存配置失败', e);
    }
  }

  function announceDone() {
    try {
      window.dispatchEvent(new CustomEvent('aq:onboarding-done'));
    } catch {}
  }

  // 键盘：翻页 / 关闭 / Tab 只在弹窗内循环
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      open();
      return;
    }
    if (!root) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (e.key === 'Tab') {
      const focusables = Array.from(root.querySelectorAll('button, input, select, [tabindex="0"]')).filter((n) => !n.disabled && n.offsetParent !== null);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      return;
    }
    if (e.key === 'ArrowRight' || e.key === 'PageDown') {
      e.preventDefault();
      if (step < STEPS.length - 1) next();
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      e.preventDefault();
      if (step > 0) { step--; render(); }
      return;
    }
    // Enter：输入框里按 Enter 也算"下一步"（但按钮自己会处理，避免双触发）
    if (e.key === 'Enter' && !e.ctrlKey && !e.isComposing && e.target && e.target.tagName !== 'BUTTON') {
      e.preventDefault();
      if (step < STEPS.length - 1) next();
      else finish();
    }
  });

  // 首次启动判定：没配置过 + 没打过"已完成"标记
  (async () => {
    try {
      const cfg = (await api.getConfig()) || {};
      const firstRun = cfg.onboarded !== true && !(cfg.logsPath || '').trim();
      if (firstRun) {
        state = (await api.getState()) || {};
        draft = Object.assign({}, cfg);
        setTimeout(open, 900); // 等主界面把地图画出来再盖上去
      }
    } catch (e) {
      console.error('[onboarding] 初始化失败', e);
    }
  })();

  // 供 guide.js / 设置入口调用
  window.aqOnboarding = { open, close, isOpen: () => !!root };
})();
