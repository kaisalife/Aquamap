'use strict';

/**
 * 把 Electron 版的渲染层（../Aquamap/renderer）同步成 Tauri 能直接吃的静态目录（web/）。
 *
 * 做三件事：
 *   1. 递归复制 renderer/ -> web/
 *   2. 把 `app://` 换成 `http://app.localhost/`（Tauri 在 Windows 上把自定义协议
 *      映射成 http://<scheme>.localhost）。
 *      JS 源码里正则/字符串里还有转义写法 `app:\/\/`，两种都要换。
 *   3. map.html -> index.html：去掉 <meta CSP>（Tauri 的注入脚本会被它拦），
 *      并在 module 脚本之前插入 bridge.js（把 window.api 桥到 Rust 的 api_call）。
 *
 * 用法：node scripts/sync-web.js
 * 可用 AQUAMAP_RENDERER 指定源目录（默认 ../Aquamap/renderer）。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.resolve(process.env.AQUAMAP_RENDERER || path.join(ROOT, '..', 'Aquamap', 'renderer'));
const OUT = path.resolve(ROOT, 'web');

const TEXT_EXT = new Set(['.js', '.css', '.html', '.json', '.svg']);

function rimraf(p) {
  if (!fs.existsSync(p)) return;
  fs.rmSync(p, { recursive: true, force: true });
}

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const ent of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, ent.name);
    const b = path.join(to, ent.name);
    if (ent.isDirectory()) copyDir(a, b);
    else if (ent.isFile()) fs.copyFileSync(a, b);
  }
}

/** 文本文件里的 app:// -> http://app.localhost/ */
function rewriteProtocols(text) {
  return text
    .split('app:\\/\\/').join('http:\\/\\/app.localhost\\/')
    .split('app://').join('http://app.localhost/');
}

function rewriteTextFiles(dir) {
  let n = 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) { n += rewriteTextFiles(full); continue; }
    if (!TEXT_EXT.has(path.extname(ent.name).toLowerCase())) continue;
    const before = fs.readFileSync(full, 'utf-8');
    const after = rewriteProtocols(before);
    if (after !== before) {
      fs.writeFileSync(full, after, 'utf-8');
      n++;
    }
  }
  return n;
}

/** 处理一个 html：去 CSP + 注入 bridge.js（主窗口再额外注入 onboarding.js / guide.js） */
function patchHtml(file, withOnboarding, withGuide) {
  let html = fs.readFileSync(file, 'utf-8');
  // Tauri 会往页面注入初始化脚本；Electron 那份 CSP 只放行 'self' 和 app:，会把它拦掉。
  html = html.replace(/\s*<meta http-equiv="Content-Security-Policy"[^>]*>\s*/i, '\n  ');
  let tag = '  <script src="bridge.js"></script>\n';
  if (withOnboarding && !html.includes('src="onboarding.js"')) {
    tag += '  <script src="onboarding.js"></script>\n';
  }
  if (withGuide && !html.includes('src="guide.js"')) {
    tag += '  <script src="guide.js"></script>\n';
  }
  if (!html.includes('src="bridge.js"')) {
    // 注入到 </body> 前：classic 脚本先执行，module 脚本是 defer 的，顺序仍正确
    if (html.includes('</body>')) html = html.replace('</body>', `${tag}</body>`);
    else html += tag;
  } else {
    if (withOnboarding && !html.includes('src="onboarding.js"')) {
      html = html.replace('</body>', '  <script src="onboarding.js"></script>\n</body>');
    }
    if (withGuide && !html.includes('src="guide.js"')) {
      html = html.replace('</body>', '  <script src="guide.js"></script>\n</body>');
    }
  }
  fs.writeFileSync(file, html, 'utf-8');
}

/** map.html -> index.html（大地图也用 index.html?bigmap=1，但向导/巡览只在主窗口弹） */
function buildIndexHtml() {
  const srcFile = path.join(OUT, 'map.html');
  const html = fs.readFileSync(srcFile, 'utf-8');
  fs.writeFileSync(path.join(OUT, 'index.html'), html, 'utf-8');
  patchHtml(path.join(OUT, 'index.html'), true, true);
  patchHtml(path.join(OUT, 'minimap.html'));
  patchHtml(path.join(OUT, 'library.html'));
  patchHtml(path.join(OUT, 'ocr-price.html'));
  patchHtml(srcFile);
}

function main() {
  if (!fs.existsSync(SRC)) {
    console.error(`[sync-web] 找不到渲染层目录：${SRC}`);
    process.exit(1);
  }
  rimraf(OUT);
  copyDir(SRC, OUT);
  const changed = rewriteTextFiles(OUT);
  // 手写文件先放回来，再统一注入 bridge（ocr-price.html 属于它们，不能再晚一步）
  for (const f of ['bridge.js', 'onboarding.js', 'guide.js', 'ocr-price.html', 'gunsmith.html']) {
    const src = path.join(ROOT, 'bridge', f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(OUT, f));
  }
  buildIndexHtml();
  console.log(`[sync-web] ${SRC} -> ${OUT}，改写 ${changed} 个文件，已生成 index.html（含新手引导 + 界面巡览）`);
}

main();
