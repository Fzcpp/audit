#!/usr/bin/env node
/**
 * golden-compare CLI：对拍已有 Chrome reference.png 与候选 PNG / 盒表 JSON，或用 Playwright 在页面抓候选盒表+截图。
 *
 * 纯离线模式（任何机器可跑，不启动浏览器）：
 *   node tools/golden-compare/run-golden-compare.mjs \
 *     --reference ref.png --golden golden.json \
 *     --candidate cand.png --boxes boxes.json \
 *     [--out report.json] [--mode conformance|golden|candidate] [--no-text]
 *
 * 页面抓取模式（只能在腾讯云 audit-tencent 上运行，禁止 Windows 本机启动浏览器）：
 *   PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright \
 *   NODE_PATH=/opt/audit-runner-tools/node_modules \
 *   node tools/golden-compare/run-golden-compare.mjs \
 *     --reference ref.png --golden golden.json \
 *     --capture-url http://127.0.0.1:PORT/index.html --candidate-boxes-from-page \
 *     [--perturb '{"kind":"translateY","px":1.2}'] [--out report.json]
 *
 * 退出码：0 = pass；1 = 门未通过；2 = 用法/环境/参数错误。
 * 纪律：
 *  - Windows 本机（process.platform === 'win32'）拒绝任何 Playwright 启动；
 *  - 一次只开 1 个 Chromium，每个测试 context 用完立即 `context.close()`，整轮 `browser.close()`，HTTP server 关闭；
 *  - 文本读取统一 `.replace(/\r\n?/g, '\n')`（LF 契约），写文件统一 LF；不使用字符串动态代码执行。
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { evaluateGolden, assertMode, GOLDEN_THRESHOLDS } from './compare-metrics.mjs';

export const MODULE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
export const AUDIT_DIR = path.resolve(MODULE_DIR, '..', '..');

export const USAGE = [
  '用法:',
  '  离线: node tools/golden-compare/run-golden-compare.mjs --reference <png> --golden <json> --candidate <png> [--boxes <json>] [--out <report.json>]',
  '  抓页: node tools/golden-compare/run-golden-compare.mjs --reference <png> --golden <json> --capture-url <url> --candidate-boxes-from-page [--perturb <json>] [--out <report.json>]',
  '选项: --mode golden|conformance|candidate (默认 golden：textRects 取黄金表使 ink 位移门生效；conformance 复刻官方 runtime 表口径)',
  '      --no-text 关闭 ink/inkMass 文字门（默认开启）  --no-boxes 允许缺 --boxes 时不因 missing-boxes 判 fail',
].join('\n');

export function parseArgs(argv) {
  const out = {
    reference: null,
    golden: null,
    candidate: null,
    boxes: null,
    out: null,
    captureUrl: null,
    candidateBoxesFromPage: false,
    perturb: null,
    mode: 'golden',
    text: true,
    requireBoxes: true,
    waitMs: 300,
    timeoutMs: 30000,
    boxesFromDom: false,
    readyExpression: null,
    typoraRoot: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const key = arg.startsWith('--') && eq > 0 ? arg.slice(0, eq) : arg;
    const inlineVal = arg.startsWith('--') && eq > 0 ? arg.slice(eq + 1) : undefined;
    const next = () => {
      if (inlineVal !== undefined) return inlineVal;
      i += 1;
      if (i >= argv.length || argv[i] === undefined) throw new Error(`参数 ${key} 缺少值`);
      const v = argv[i];
      if (typeof v === 'string' && v.startsWith('--')) throw new Error(`参数 ${key} 缺少值（下一项是选项 ${v}）`);
      return v;
    };
    switch (key) {
      case '--reference': out.reference = next(); break;
      case '--golden': out.golden = next(); break;
      case '--candidate': out.candidate = next(); break;
      case '--boxes': out.boxes = next(); break;
      case '--out': out.out = next(); break;
      case '--capture-url': out.captureUrl = next(); break;
      case '--candidate-boxes-from-page': out.candidateBoxesFromPage = true; break;
      case '--boxes-from-dom': out.boxesFromDom = true; break;
      case '--perturb': out.perturb = next(); break;
      case '--mode': {
        const v = next();
        if (typeof v !== 'string' || v.trim() === '') {
          throw new Error(`--mode 值非法（空串/非字符串拒绝降级，收到 ${String(v)}）`);
        }
        out.mode = v.trim();
        break;
      }
      case '--no-text': out.text = false; break;
      case '--text': out.text = true; break;
      case '--no-boxes': out.requireBoxes = false; break;
      case '--wait-ms': {
        const v = Number(next());
        if (!Number.isFinite(v) || v < 0) throw new Error(`--wait-ms 必须是 >=0 有限数值，收到 ${String(v)}`);
        out.waitMs = v;
        break;
      }
      case '--timeout-ms': {
        const v = Number(next());
        if (!Number.isFinite(v) || v <= 0) throw new Error(`--timeout-ms 必须是 >0 有限数值，收到 ${String(v)}`);
        out.timeoutMs = v;
        break;
      }
      case '--ready-expression': out.readyExpression = next(); break;
      case '--typora-root': out.typoraRoot = next(); break;
      case '--help':
      case '-h': out.help = true; break;
      default:
        throw new Error(`未知参数: ${arg}`);
    }
  }
  return out;
}

export function readJsonLf(filePath) {
  const text = fs.readFileSync(filePath, 'utf8').replace(/\r\n?/g, '\n');
  return JSON.parse(text);
}

export function writeJsonLf(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8' });
}

function getMainCheckoutRoot(auditDir) {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path.dirname(auditDir),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
    return commonDir ? path.dirname(path.resolve(commonDir)) : null;
  } catch {
    return null;
  }
}

/** 解析 typora 依赖根目录：显式参数 > AUDIT_TYPORA_ROOT > 兄弟目录 > git-common-dir 主检出。绝不写 typora 目录。 */
export function resolveTyporaRootForTools(explicit, { optional = false } = {}) {
  const mainCheckoutRoot = getMainCheckoutRoot(AUDIT_DIR);
  const candidates = [
    explicit,
    process.env.AUDIT_TYPORA_ROOT,
    path.resolve(AUDIT_DIR, '..', 'typora-wt-audit'),
    mainCheckoutRoot && path.join(mainCheckoutRoot, 'typora-wt-audit'),
  ].filter(Boolean);
  for (const dir of candidates) {
    const pkg = path.join(path.resolve(dir), 'package.json');
    if (fs.existsSync(pkg)) return path.resolve(dir);
  }
  if (optional) return null;
  throw new Error(`找不到 typora 根目录（含 package.json）；尝试过: ${candidates.join(', ')}`);
}

export function loadNodeDeps(options = {}) {
  const typoraRoot = resolveTyporaRootForTools(options.typoraRoot, { optional: true });
  const bases = typoraRoot ? [path.join(typoraRoot, 'package.json')] : [];
  if (process.env.NODE_PATH) {
    for (const entry of process.env.NODE_PATH.split(path.delimiter).filter(Boolean)) {
      bases.push(path.join(entry, '__node_path_marker__.js'));
    }
  }
  if (process.platform !== 'win32') {
    bases.push('/opt/audit-runner-tools/node_modules/__audit_marker__.js');
  }

  const loadOne = (name) => {
    const errors = [];
    for (const base of bases) {
      try {
        return createRequire(base)(name);
      } catch (err) {
        errors.push(String(err && err.message ? err.message : err));
      }
    }
    throw new Error(`无法加载依赖 ${name}（尝试 bases=${bases.join(' | ')}）: ${errors[0]}`);
  };

  const pixelmatchModule = loadOne('pixelmatch');
  const pixelmatch = typeof pixelmatchModule === 'function'
    ? pixelmatchModule
    : (pixelmatchModule && pixelmatchModule.default);
  const pngjs = loadOne('pngjs');
  return {
    pixelmatch,
    PNG: pngjs.PNG,
    typoraRoot: typoraRoot || '<node_path>',
    loadPlaywright: () => loadOne('playwright'),
  };
}

export function readPng(PNG, filePath) {
  const buf = fs.readFileSync(filePath);
  const png = PNG.sync.read(buf);
  return { width: png.width, height: png.height, data: png.data };
}

/**
 * 浏览器端执行的盒表采集函数（Playwright `page.evaluate` 调用，不依赖字符串代码编译）。
 * 路径规则与 typora `tools/golden.mjs:675-683,929` 对齐：从 `body` 起，按同级同标签序号生成 `body/div[1]` 等 path。
 * - `source: 'auto'`（默认）：
 *    1) 若 `window.__auditBoxes` / `window.__typoraBoxes` 是含 `nodes` 的数组，优先返回它；
 *    2) 若 `window.__typora && window.__typora.dom`（typora compat DOM 树）可遍历，遍历其元素节点（带 `node.layout` / `lines`）；
 *    3) 否则回退到真实 DOM `document.body` 遍历（适用于原版 Chrome / IR DOM 候选页）。
 * 为保证断行文本 `lines[].text` 与 golden 口径一致（golden 用 `Range` 逐行切片文本），DOM 回退路径会用 Range 客户端矩形按行聚合并切出每行文本。
 */
export function pageCollectBoxes(options = {}) {
  const wantTextRects = options.includeTextRects !== false;
  const skipTags = new Set(['SCRIPT', 'LINK', 'STYLE', 'META', 'NOSCRIPT', 'TEMPLATE']);

  const measureCanvas = document.createElement('canvas');
  const measureCtx = measureCanvas.getContext('2d');
  const ascentOf = (cs) => {
    const font = (cs.fontStyle && cs.fontStyle !== 'normal' ? cs.fontStyle + ' ' : '')
      + (cs.fontWeight || '400') + ' ' + (cs.fontSize || '16px') + ' ' + (cs.fontFamily || 'sans-serif');
    measureCtx.font = font;
    const m = measureCtx.measureText('Hg中');
    return Number.isFinite(m.fontBoundingBoxAscent) ? m.fontBoundingBoxAscent : (m.actualBoundingBoxAscent || 0);
  };
  const probeBaseline = (node) => {
    const parent = node.parentElement;
    if (!parent) return null;
    const display = String(getComputedStyle(parent).display || '');
    if (display.includes('flex') || display.includes('grid')) return null;
    const probe = document.createElement('span');
    probe.style.cssText = 'display:inline-block;width:0;height:0;margin:0;padding:0;border:0;line-height:0;font-size:0;vertical-align:baseline';
    node.parentNode.insertBefore(probe, node.nextSibling);
    const rect = probe.getBoundingClientRect();
    probe.remove();
    return rect.height === 0 ? rect.top : null;
  };
  const lineTextsDom = (el) => {
    const out = [];
    const cs = getComputedStyle(el);
    const ascent = ascentOf(cs);
    const ownText = Array.from(el.childNodes)
      .filter((n) => n.nodeType === 3)
      .map((n) => n.nodeValue || '')
      .join('');
    for (const node of Array.from(el.childNodes)) {
      if (node.nodeType !== 3) continue;
      const value = String(node.nodeValue || '');
      if (!value.trim()) continue;
      const range = document.createRange();
      const chars = [];
      let offset = 0;
      for (const ch of Array.from(value)) {
        const start = offset;
        offset += ch.length;
        if (!ch.trim()) continue;
        try {
          range.setStart(node, start);
          range.setEnd(node, offset);
        } catch { continue; }
        const rects = range.getClientRects();
        if (!rects.length) continue;
        const rect = rects[rects.length - 1];
        chars.push({ start, end: offset, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
      }
      if (!chars.length) continue;
      range.selectNodeContents(node);
      const lineRects = [];
      for (const r of Array.from(range.getClientRects())) {
        const dup = lineRects.find((l) => Math.abs(l.top - r.top) < 1
          && Math.min(l.right, r.right) - Math.max(l.left, r.left) > 0.5 * Math.min(l.width, r.width));
        if (dup) {
          if (r.width > dup.width) lineRects[lineRects.indexOf(dup)] = r;
        } else {
          lineRects.push(r);
        }
      }
      lineRects.sort((l, r) => l.top - r.top || l.left - r.left);
      const containsChar = (rect, c) => c.bottom > rect.top + 0.5 && c.top < rect.bottom - 0.5
        && c.left >= rect.left - 0.5 && c.right <= rect.right + 0.5;
      const probeTop = probeBaseline(node);
      const lastChar = chars[chars.length - 1];
      const anchorRect = lastChar ? lineRects.find((r) => containsChar(r, lastChar)) : null;
      const anchor = probeTop == null || !anchorRect ? null : anchorRect.top;
      const pending = [];
      for (const lineRect of lineRects) {
        const inside = chars.filter((c) => containsChar(lineRect, c));
        if (!inside.length) continue;
        const baseline = anchor == null ? lineRect.top + ascent : probeTop + (lineRect.top - anchor);
        pending.push({
          order: inside[0].start,
          entry: {
            text: value.slice(inside[0].start, inside[inside.length - 1].end),
            x: Math.round(inside[0].left * 100) / 100,
            width: Math.round((inside[inside.length - 1].right - inside[0].left) * 100) / 100,
            baseline: Math.round(baseline * 100) / 100,
          },
        });
      }
      pending.sort((a, b) => a.order - b.order);
      for (const p of pending) out.push(p.entry);
    }
    return { lines: out, ownText };
  };

  const domCollect = () => {
    const nodes = [];
    const walk = (el, nodePath) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const visualRect = [r.left, r.top, r.width, r.height];
      // 与 golden.mjs:639-654 一致：layout 是剥离祖先链与自身 CSS transform 后的 plain 盒（恒等矩阵保留包含块）。
      const chain = [];
      let cursor = el;
      while (cursor && cursor !== document.documentElement) { chain.push(cursor); cursor = cursor.parentElement; }
      const saved = chain.map((node) => {
        const computed = getComputedStyle(node).transform;
        return { node, value: node.style.transform, had: Boolean(computed && computed !== 'none') };
      });
      for (const entry of saved) {
        if (entry.had) entry.node.style.transform = 'translate(0px, 0px)';
      }
      const plain = el.getBoundingClientRect();
      for (const entry of saved) entry.node.style.transform = entry.value;
      const layout = [plain.left, plain.top, plain.width, plain.height];
      const textRects = [];
      if (wantTextRects) {
        for (const child of Array.from(el.childNodes)) {
          if (child.nodeType !== 3 || !String(child.nodeValue || '').trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(child);
          for (const lr of range.getClientRects()) textRects.push([lr.left, lr.top, lr.width, lr.height]);
        }
      }
      const lt = lineTextsDom(el);
      nodes.push({
        path: nodePath,
        tag: String(el.tagName || '').toLowerCase(),
        rect: visualRect,
        layout,
        lines: lt.lines,
        text: lt.ownText,
        textRects,
        style: {
          fontSize: cs.fontSize,
          opacity: cs.opacity,
          display: cs.display,
          visibility: cs.visibility,
        },
      });
      const counters = new Map();
      for (const child of Array.from(el.children)) {
        if (skipTags.has(String(child.tagName || '').toUpperCase())) continue;
        const tag = String(child.tagName || '').toLowerCase();
        const index = (counters.get(tag) || 0) + 1;
        counters.set(tag, index);
        walk(child, nodePath + '/' + tag + '[' + index + ']');
      }
    };
    if (document.body) walk(document.body, 'body');
    return { source: 'dom', nodes };
  };

  const explicitGlobal = window.__auditBoxes || window.__typoraBoxes;
  if (explicitGlobal && Array.isArray(explicitGlobal.nodes)) {
    return { source: 'window-boxes', nodes: explicitGlobal.nodes };
  }

  const app = window.__typora;
  if (app && app.dom && app.dom.body && !options.forceDom) {
    const domBody = app.dom.body;
    if (domBody.children || domBody._children) {
      const nodes = [];
      const childrenOf = (n) => (n.children || n._children || []).filter((c) => c && String(c.tag || '') !== '#text');
      const walk = (node, nodePath) => {
        const b = node.layout || { x: node.rect?.[0] || 0, y: node.rect?.[1] || 0, w: node.rect?.[2] || 0, h: node.rect?.[3] || 0 };
        const layout = Array.isArray(b) ? b : [b.x, b.y, b.w, b.h];
        const kids = Array.isArray(node.children) ? node.children : [];
        const ownText = kids.filter((c) => String(c.tag || '') === '#text').map((c) => c.text || '').join('');
        const lines = (node.lines || []).map((line) => ({
          text: Array.from(ownText).slice(line.start ?? 0, line.end ?? 0).join('') || String(line.text || ''),
          x: line.x,
          width: line.width,
          baseline: line.baseline,
        }));
        nodes.push({ path: nodePath, tag: String(node.tag || '').toLowerCase(), layout, rect: layout.slice(), lines, style: node.style || {} });
        const counters = new Map();
        for (const child of childrenOf(node)) {
          const tag = String(child.tag || '').toLowerCase();
          if (!tag) continue;
          const index = (counters.get(tag) || 0) + 1;
          counters.set(tag, index);
          walk(child, nodePath + '/' + tag + '[' + index + ']');
        }
      };
      walk(domBody, 'body');
      if (nodes.length) return { source: 'typora-dom-tree', nodes };
    }
  }

  return domCollect();
}

/**
 * 在页面里注入扰动（模拟 IR 候选页与原版 Chrome 的偏差），通过 DOM style 操作完成。
 * 支持 kind：
 *  - `translateY` / `translateX`：`px` 位移（对匹配选择器 `selector` 的元素或 body 下首个非 script 子树元素加 transform）
 *  - `shiftChild`：对指定 `selector` 元素设 `position:relative; left:...; top:...`（同时改布局盒与视觉位置，避免被盒门单独掩盖）
 *  - `background`：改 `selector` 元素的 `background-color` 为 `color`
 *  - `hide` / `remove`：`display:none` 或从 DOM 移除匹配 `selector` 的子元素（负例 3：漏画/丢节点）
 *  - `none`：不注入扰动（正例）
 */
export function pageApplyPerturb(perturb) {
  if (!perturb || perturb.kind === 'none') return { applied: 'none' };
  const kind = perturb.kind;
  const pickTargets = () => {
    const selector = perturb.selector || null;
    if (selector) return Array.from(document.querySelectorAll(selector));
    const candidates = Array.from(document.body ? document.body.children : [])
      .filter((el) => !['SCRIPT', 'STYLE', 'LINK'].includes(el.tagName));
    return candidates.length ? [candidates[0]] : [];
  };
  const targets = pickTargets();
  if (kind === 'translateY' || kind === 'translateX' || kind === 'shiftChild') {
    const px = Number(perturb.px || 0);
    for (const el of targets) {
      if (kind === 'shiftChild') {
        const cur = el.style.position;
        if (!cur || cur === 'static') el.style.position = 'relative';
        if (perturb.axis === 'x' || perturb.dx !== undefined) el.style.left = String(Number(perturb.dx ?? px)) + 'px';
        else el.style.top = String(Number(perturb.dy ?? px)) + 'px';
      } else {
        const tx = kind === 'translateX' ? px : 0;
        const ty = kind === 'translateY' ? px : 0;
        el.style.transform = `translate(${tx}px, ${ty}px)` + (perturb.keepTransform ? ' ' + (el.style.transform || '') : '');
      }
    }
    return { applied: kind, px, count: targets.length };
  }
  if (kind === 'background') {
    for (const el of targets) el.style.backgroundColor = String(perturb.color || '#ff00ff');
    return { applied: kind, color: perturb.color, count: targets.length };
  }
  if (kind === 'hide') {
    for (const el of targets) el.style.display = 'none';
    return { applied: kind, count: targets.length };
  }
  if (kind === 'remove') {
    for (const el of targets) if (el.parentNode) el.parentNode.removeChild(el);
    return { applied: kind, count: targets.length };
  }
  throw new Error(`不支持的 perturb.kind: ${String(kind)}`);
}

export function createStaticServer(roots) {
  const rootList = roots.map((r) => path.resolve(r));
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.wasm': 'application/wasm',
  };
  const server = http.createServer((req, res) => {
    const rawPath = decodeURIComponent(String(req.url || '/').split('?')[0]);
    const rel = rawPath.startsWith('/') ? rawPath.slice(1) : rawPath;
    for (const rootDir of rootList) {
      const file = path.resolve(rootDir, rel);
      if (!file.startsWith(rootDir + path.sep) && file !== rootDir) continue;
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.setHeader('content-type', mime[path.extname(file).toLowerCase()] || 'application/octet-stream');
        res.end(fs.readFileSync(file));
        return;
      }
    }
    res.statusCode = 404;
    res.end('not found');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        url: `http://127.0.0.1:${port}`,
        port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

export async function captureFromPage(config, deps, overrides = {}) {
  if (process.platform === 'win32' && !config.allowWindowsBrowser) {
    throw new Error('安全红线：Windows 本机严禁启动 Chrome/Playwright。请在腾讯云 audit-tencent 上运行 --capture-url。');
  }
  const { chromium } = deps.chromium ? deps : deps.loadPlaywright();
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  });
  const errors = [];
  let context = null;
  try {
    const vp = overrides.viewport || config.viewport || { width: 800, height: 600 };
    context = await browser.newContext({ viewport: vp, deviceScaleFactor: 1 });
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(String(error && error.message ? error.message : error)));
    page.on('console', (msg) => {
      if (msg.type() === 'error' && config.recordConsoleErrors) errors.push('console.error: ' + msg.text());
    });

    await page.goto(config.captureUrl, { waitUntil: 'load', timeout: config.timeoutMs });
    await page.evaluate(() => (document.fonts ? document.fonts.ready : Promise.resolve()));
    if (config.readyExpression) {
      await page.waitForFunction(config.readyExpression, null, { timeout: config.timeoutMs });
    }
    await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important}' });
    if (config.clicks && Array.isArray(config.clicks)) {
      for (const [x, y] of config.clicks) {
        await page.mouse.click(x, y);
        await page.waitForTimeout(80);
      }
    }
    await page.waitForTimeout(Number(config.waitMs) || 0);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    let referencePng = null;
    if (overrides.captureReferenceToo) {
      const refBuf = await page.screenshot({ type: 'png' });
      const png = deps.PNG.sync.read(refBuf);
      referencePng = { width: png.width, height: png.height, data: png.data };
    }

    if (config.perturb) {
      const perturbObj = typeof config.perturb === 'string' ? JSON.parse(config.perturb) : config.perturb;
      await page.evaluate(pageApplyPerturb, perturbObj);
      await page.waitForTimeout(Number(perturbObj.settleMs !== undefined ? perturbObj.settleMs : 120));
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    }

    let candidateBoxes = null;
    let boxesSource = null;
    if (config.candidateBoxesFromPage || config.boxesFromDom || !config.candidate) {
      const collected = await page.evaluate(pageCollectBoxes, {
        forceDom: Boolean(config.boxesFromDom),
        includeTextRects: true,
      });
      candidateBoxes = { nodes: collected.nodes };
      boxesSource = collected.source;
    }

    const shot = await page.screenshot({ type: 'png' });
    const parsed = deps.PNG.sync.read(shot);
    const actualPng = { width: parsed.width, height: parsed.height, data: parsed.data };

    const result = { actualPng, candidateBoxes, boxesSource, errors, browserVersion: browser.version() };
    await context.close();
    context = null;
    await browser.close();
    return { ...result, referencePng: overrides.captureReferenceToo ? referencePng : null };
  } finally {
    if (context) {
      try { await context.close(); } catch { /* ignore */ }
    }
    try { await browser.close(); } catch { /* ignore */ }
  }
}

export async function runCompare(options) {
  // 先校验 mode（非法 mode/空串必须在加载 pixelmatch 等外部依赖前拒绝，缺依赖环境也要回到 /mode/ 错误）
  const mode = assertMode(options.mode);
  const deps = options.deps || loadNodeDeps({ typoraRoot: options.typoraRoot });
  const golden = options.golden && typeof options.golden === 'object'
    ? options.golden
    : readJsonLf(path.resolve(options.golden));

  let referencePng = null;
  if (options.reference) {
    referencePng = typeof options.reference === 'object' && options.reference.data
      ? options.reference
      : readPng(deps.PNG, path.resolve(options.reference));
  }

  let actualPng = null;
  let candidateBoxes = null;
  let boxesSource = null;
  let pageErrors = [];

  if (options.captureUrl) {
    const captured = await captureFromPage(options, deps, { viewport: golden.viewport });
    actualPng = captured.actualPng;
    candidateBoxes = captured.candidateBoxes;
    boxesSource = captured.boxesSource;
    pageErrors = captured.errors;
  } else {
    if (!options.candidate) throw new Error('必须提供 --candidate <png> 或 --capture-url <url>');
    actualPng = options.candidate && options.candidate.data
      ? options.candidate
      : readPng(deps.PNG, path.resolve(options.candidate));
  }

  if (options.boxes) {
    candidateBoxes = typeof options.boxes === 'object' ? options.boxes : readJsonLf(path.resolve(options.boxes));
    if (Array.isArray(candidateBoxes)) candidateBoxes = { nodes: candidateBoxes };
    boxesSource = 'file:' + String(options.boxes);
  }

  if (!referencePng) throw new Error('必须提供 --reference <png>');

  const result = evaluateGolden({
    golden,
    referencePng,
    actualPng,
    candidateBoxes,
    pixelmatch: deps.pixelmatch,
    mode,
    text: options.text !== false,
    requireBoxes: options.requireBoxes !== false,
    errors: pageErrors,
    shape: options.shape || [],
    ...(options.overrides || {}),
  });

  const report = {
    schema: 'audit-golden-compare/v1',
    pass: result.pass,
    reasons: result.reasons,
    mode,
    textEnabled: options.text !== false,
    thresholds: result.thresholds,
    metrics: result.metrics,
    warnings: result.warnings || [],
    boxes: result.boxes ? {
      compared: result.boxes.compared,
      mismatches: result.boxes.mismatches,
      maxDelta: result.boxes.maxDelta,
      maxDeltaExact: result.boxes.maxDeltaExact,
      textMismatches: result.boxes.textMismatches,
      onlyReference: result.boxes.onlyReference,
      onlyAdapted: result.boxes.onlyAdapted,
      legacy3pxWouldPass: result.boxes.legacy3pxWouldPass,
      mismatchDetails: result.boxes.mismatchDetails.slice(0, 200),
      textMismatchDetails: result.boxes.textMismatchDetails.slice(0, 200),
      onlyReferencePaths: result.boxes.onlyReferencePaths.slice(0, 200),
      onlyAdaptedPaths: result.boxes.onlyAdaptedPaths.slice(0, 200),
      pass: result.boxes.pass,
    } : null,
    legacyExposure: result.legacyExposure,
    errors: pageErrors,
    inputs: {
      golden: typeof options.golden === 'string' ? path.resolve(options.golden) : '<inline>',
      reference: typeof options.reference === 'string' ? path.resolve(options.reference) : '<inline>',
      candidate: typeof options.candidate === 'string' ? path.resolve(options.candidate) : (options.captureUrl || '<inline>'),
      boxes: typeof options.boxes === 'string' ? path.resolve(options.boxes) : boxesSource,
      captureUrl: options.captureUrl || null,
      perturb: options.perturb || null,
      viewport: golden.viewport || null,
    },
  };
  if (options.out) writeJsonLf(path.resolve(options.out), report);
  return { report, raw: result };
}

export async function main(argv = process.argv.slice(2)) {
  let config;
  try {
    config = parseArgs(argv);
  } catch (err) {
    console.error('[golden-compare] 参数错误: ' + (err && err.message ? err.message : String(err)));
    console.error(USAGE);
    return 2;
  }
  if (config.help) {
    console.log(USAGE);
    return 0;
  }
  if (!config.golden || !config.reference || (!config.candidate && !config.captureUrl)) {
    console.error('[golden-compare] 缺少必填参数（--golden、--reference 以及 --candidate 或 --capture-url 之一）');
    console.error(USAGE);
    return 2;
  }
  try {
    const { report } = await runCompare(config);
    const m = report.metrics;
    const fmt = (v, d = 4) => (v == null ? 'n/a' : Number(v).toFixed(d));
    console.log(
      (report.pass ? 'PASS' : 'FAIL')
      + ` paint=${fmt(m.paint, 5)} (≤${report.thresholds.paintMax})`
      + ` blob=${m.blob} (≤${report.thresholds.blobMax})`
      + ` ink=${fmt(m.ink, 3)} (≤${report.thresholds.inkMax})`
      + ` inkMass=${fmt(m.inkMass, 4)} (≤${report.thresholds.inkMassMax})`
      + ` maxBoxDelta=${m.maxBoxDeltaPx} (≤${report.thresholds.boxTolerancePx})`
      + ` rects=${m.rects} text=${m.text} onlyRef=${m.onlyReference} onlyAdapted=${m.onlyAdapted}`
      + (report.reasons.length ? ` reasons=${report.reasons.join('+')}` : ''),
    );
    if (report.boxes && report.boxes.legacy3pxWouldPass.length) {
      console.log(`[golden-compare] 警告：有 ${report.boxes.legacy3pxWouldPass.length} 个盒偏差在 (0.5, 3]px 区间（基线 3px 容差会放过，audit 严格拒绝）`);
    }
    if (config.out) console.log(`[golden-compare] 报告已写入 ${config.out}`);
    return report.pass ? 0 : 1;
  } catch (err) {
    console.error('[golden-compare] 执行失败: ' + (err && err.stack ? err.stack : String(err)));
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; });
}
