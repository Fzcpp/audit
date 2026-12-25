#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  GROUP_DEFS, parseArgs, matchGroupCode, prepareBuildSource, compareCaseResults,
  decodePng, sampleRegion, renderMarkdownReport,
} from './core.mjs';
import * as probeMod from './probes.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

export function resolveMainRootFromGit(cwd = REPO_ROOT) {
  const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, encoding: 'utf8' });
  if (r.status !== 0) return path.dirname(REPO_ROOT);
  const gitDir = r.stdout.trim();
  return path.basename(gitDir) === '.git' ? path.dirname(gitDir) : gitDir;
}

export function resolveTyporaRoot(explicit = '', auditRoot = REPO_ROOT) {
  const candidates = [];
  if (explicit && fs.existsSync(path.join(explicit, 'package.json')) && fs.existsSync(path.join(explicit, 'layout-kernel', 'dist', 'layout_kernel.wasm'))) {
    return path.resolve(explicit);
  }
  if (explicit) throw new Error('Cannot locate typora-wt-audit with wasm; tried: ' + path.resolve(explicit));
  if (process.env.AUDIT_TYPORA_ROOT) candidates.push(process.env.AUDIT_TYPORA_ROOT);
  candidates.push(path.resolve(auditRoot, '..', 'typora-wt-audit'));
  const mainRoot = resolveMainRootFromGit(auditRoot);
  candidates.push(path.join(mainRoot, 'typora-wt-audit'));
  for (const c of candidates) {
    if (c && fs.existsSync(path.join(c, 'package.json')) && fs.existsSync(path.join(c, 'layout-kernel', 'dist', 'layout_kernel.wasm'))) {
      return path.resolve(c);
    }
  }
  throw new Error('Cannot locate typora-wt-audit with wasm; tried: ' + candidates.join(', '));
}

export function assertSafeOutDir(outDir) {
  if (!outDir) throw new Error('--out-dir is required');
  const abs = path.resolve(outDir);
  const norm = abs.replace(/\\/g, '/');
  if (norm.includes('/typora-wt-') || norm.endsWith('/typora') || norm.includes('/typora/')) {
    throw new Error('Refusing to write output inside typora directory: ' + abs);
  }
  return abs;
}

export function discoverCaseDirs(casesDir, only = null) {
  if (!casesDir || !fs.existsSync(casesDir)) throw new Error('cases dir not found: ' + casesDir);
  const entries = fs.readdirSync(casesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(casesDir, d.name, 'index.html')))
    .map((d) => d.name);
  const byGroup = new Map();
  for (const name of entries) {
    const g = matchGroupCode('', name);
    if (!g) continue;
    if (byGroup.has(g)) {
      throw new Error(`duplicate case dir for group ${g}: '${byGroup.get(g)}' and '${name}' both match; refusing to silently drop a fixture`);
    }
    byGroup.set(g, name);
  }
  let ordered = GROUP_DEFS.map((def) => byGroup.get(def.code)).filter(Boolean);
  if (ordered.length === 0) ordered = entries.sort((a, b) => a.localeCompare(b));
  if (only && only.length) {
    ordered = ordered.filter((name) => only.some((o) => name.includes(o) || name.slice(0, 2) === String(o).padStart(2, '0')));
    if (ordered.length === 0) {
      throw new Error('--only matched no cases: ' + only.join(', ') + ' (available: ' + entries.join(', ') + ')');
    }
  }
  return ordered;
}

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function pixelDiffBuffers(aPng, bPng) {
  if (!aPng || !bPng || aPng.width !== bPng.width || aPng.height !== bPng.height) {
    return { comparable: false, widthA: aPng && aPng.width, heightA: aPng && aPng.height, widthB: bPng && bPng.width, heightB: bPng && bPng.height };
  }
  let changed4 = 0, changed12 = 0, maxChannelDelta = 0;
  const n = aPng.width * aPng.height;
  for (let i = 0; i < n * 4; i += 4) {
    const d0 = Math.abs(aPng.pixels[i] - bPng.pixels[i]);
    const d1 = Math.abs(aPng.pixels[i + 1] - bPng.pixels[i + 1]);
    const d2 = Math.abs(aPng.pixels[i + 2] - bPng.pixels[i + 2]);
    const m = Math.max(d0, d1, d2);
    if (m > maxChannelDelta) maxChannelDelta = m;
    if (m > 4) changed4 += 1;
    if (m > 12) changed12 += 1;
  }
  return {
    comparable: true, width: aPng.width, height: aPng.height,
    changed: changed4, ratio: Math.round((changed4 / n) * 100000) / 100000,
    changedThreshold12: changed12, maxChannelDelta,
  };
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.gif': 'image/gif',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2',
};

export function createStaticServer(rootsMap, virtualFiles = {}) {
  return http.createServer((req, res) => {
    try {
      const rawUrl = String(req.url || '/').split('?')[0].split('#')[0];
      const url = decodeURIComponent(rawUrl);
      if (Object.prototype.hasOwnProperty.call(virtualFiles, url)) {
        const vf = virtualFiles[url];
        res.statusCode = 200;
        res.setHeader('content-type', vf.contentType || 'text/html; charset=utf-8');
        res.setHeader('cache-control', 'no-store');
        res.end(vf.body);
        return;
      }
      let matched = null;
      for (const prefix of Object.keys(rootsMap).sort((a, b) => b.length - a.length)) {
        if (url === prefix || url.startsWith(prefix.endsWith('/') ? prefix : prefix + '/')) {
          matched = { prefix, root: rootsMap[prefix] };
          break;
        }
      }
      if (!matched) { res.statusCode = 404; res.end('no mount'); return; }
      let rel = url.slice(matched.prefix.length).replace(/^\/+/, '');
      if (!rel || rel.endsWith('/')) rel += 'index.html';
      const file = path.resolve(matched.root, rel);
      if (!file.startsWith(path.resolve(matched.root) + path.sep) && file !== path.resolve(matched.root)) {
        res.statusCode = 403; res.end('forbidden'); return;
      }
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.statusCode = 404; res.end('not found'); return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
      res.setHeader('cache-control', 'no-store');
      res.setHeader('access-control-allow-origin', '*');
      res.end(fs.readFileSync(file));
    } catch (e) {
      res.statusCode = 500;
      res.end(String(e && e.message || e));
    }
  });
}

function compatBundleExports(typoraRoot) {
  const pjs = (p) => p.replace(/\\/g, '/');
  return [
    `export { boot } from ${JSON.stringify(pjs(path.join(typoraRoot, 'compat/src/boot.js')))};`,
    `export { createBrowserPlatform } from ${JSON.stringify(pjs(path.join(typoraRoot, 'compat/src/platform/browser.js')))};`,
    `export { registerBackend, setDefaultBackend, layout } from ${JSON.stringify(pjs(path.join(typoraRoot, 'compat/src/layout/index.js')))};`,
    `export { setLayoutHost } from ${JSON.stringify(pjs(path.join(typoraRoot, 'compat/src/ui/layout-host.js')))};`,
    `export { isDirty } from ${JSON.stringify(pjs(path.join(typoraRoot, 'compat/src/ui/painter.js')))};`,
    `export { layoutStyleOf, baseLayoutStyleOf, firstLineStyleOf, clearLayoutSources, layoutVersion, layoutPlan, setTextWidthHook, takePaintSources, peekPaintSources, clearDirtyNodes, rootFontSizeOf, resolvedFontPxOf, mediaViewportOf, setContainerSize, TreeMutationObserver, takeInvalidations, pendingInvalidationCount, recordViewportInvalidation } from ${JSON.stringify(pjs(path.join(typoraRoot, 'compat/src/ui/tree.js')))};`,
    `export { createInput } from ${JSON.stringify(pjs(path.join(typoraRoot, 'compat/src/ui/events.js')))};`,
    `export { transformMatrix, transformOrigin } from ${JSON.stringify(pjs(path.join(typoraRoot, 'compat/src/css/transform.js')))};`,
    `export { tickAnimations } from ${JSON.stringify(pjs(path.join(typoraRoot, 'compat/src/ui/animation.js')))};`,
    `export { clearMeasureCache, invalidateMeasureCache } from ${JSON.stringify(pjs(path.join(typoraRoot, 'compat/src/ui/text.js')))};`,
    '',
  ].join('\n');
}

async function bundleTyporaRuntime(esbuild, typoraRoot, outDir, prefix = 'typora') {
  fs.mkdirSync(outDir, { recursive: true });
  const runtimeOut = path.join(outDir, `${prefix}-runtime.js`);
  const compatOut = path.join(outDir, `${prefix}-compat.js`);
  const compatEntry = path.join(outDir, `.${prefix}-compat-entry.mjs`);
  fs.writeFileSync(compatEntry, compatBundleExports(typoraRoot), 'utf8');
  try {
    await esbuild.build({
      entryPoints: [path.join(typoraRoot, 'src/page/boot.js')], outfile: runtimeOut,
      bundle: true, format: 'esm', platform: 'browser', target: 'es2022', external: ['taffy-layout'], logLevel: 'silent',
    });
    await esbuild.build({
      entryPoints: [compatEntry], outfile: compatOut,
      bundle: true, format: 'esm', platform: 'browser', target: 'es2022', external: ['taffy-layout'], logLevel: 'silent',
    });
  } finally {
    fs.rmSync(compatEntry, { force: true });
  }
  return { runtimeOut, compatOut };
}

const GL_INIT_SCRIPT = `
(function () {
  if (!globalThis.__hostDocument) globalThis.__hostDocument = document;
  if (!globalThis.__hostWindow) globalThis.__hostWindow = window;
  globalThis.__hostApis = globalThis.__hostApis || {
    document: document, window: window,
    MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver,
    Event: window.Event, PointerEvent: window.PointerEvent, MouseEvent: window.MouseEvent,
  };
  const counters = { createTexture: 0, deleteTexture: 0, texImage2D: 0, texSubImage2D: 0, blitFramebuffer: 0, blitFullViewport: 0, blitSmall: 0, lastBlitSizes: [] };
  globalThis.__m33GlCounts = counters;
  for (const CtorName of ['WebGL2RenderingContext', 'WebGLRenderingContext']) {
    const Ctor = globalThis[CtorName];
    if (!Ctor || !Ctor.prototype || Ctor.prototype.__m33Wrapped) continue;
    try { Object.defineProperty(Ctor.prototype, '__m33Wrapped', { value: true }); } catch { continue; }
    for (const method of ['createTexture', 'deleteTexture', 'texImage2D', 'texSubImage2D']) {
      const orig = Ctor.prototype[method];
      if (typeof orig !== 'function') continue;
      Ctor.prototype[method] = function (...args) {
        counters[method] = (counters[method] || 0) + 1;
        return orig.apply(this, args);
      };
    }
    const origBlit = Ctor.prototype.blitFramebuffer;
    if (typeof origBlit === 'function') {
      Ctor.prototype.blitFramebuffer = function (sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, ...rest) {
        counters.blitFramebuffer = (counters.blitFramebuffer || 0) + 1;
        const w = Math.abs(Number(sx1) - Number(sx0));
        const h = Math.abs(Number(sy1) - Number(sy0));
        if (counters.lastBlitSizes.length < 40) counters.lastBlitSizes.push([w, h]);
        if (w >= 700 || h >= 600) counters.blitFullViewport += 1;
        else counters.blitSmall += 1;
        return origBlit.call(this, sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, ...rest);
      };
    }
  }
  globalThis.__typoraBuildRunProbe = {};
  globalThis.__typoraRunLayerProbe = {};
  globalThis.__typoraLayoutTrace = [];
  globalThis.__m33WindowErrors = [];
  window.addEventListener('error', (e) => {
    try { globalThis.__m33WindowErrors.push(String(e && (e.error && e.error.stack || e.message) || e)); } catch {}
  });
})();
`;

function extractScreenshotsRois(evidence, png) {
  if (!png || !evidence) return null;
  const out = {};
  if (evidence.shadowRoi) out.shadowRoi = sampleRegion(png, evidence.shadowRoi);
  if (evidence.blurEdgeRoi) out.blurEdgeRoi = sampleRegion(png, evidence.blurEdgeRoi);
  if (evidence.plainControlPoint) {
    const p = evidence.plainControlPoint;
    out.plainControl = sampleRegion(png, { x: Math.max(0, p.x - 2), y: Math.max(0, p.y - 2), width: 5, height: 5 });
  }
  if (Array.isArray(evidence.rois)) {
    out.namedRois = evidence.rois.map((r) => ({ name: r.name || r.id || '', stats: sampleRegion(png, r) }));
  } else if (evidence.rois && typeof evidence.rois === 'object') {
    out.namedRois = Object.entries(evidence.rois).map(([name, r]) => ({ name, stats: sampleRegion(png, r) }));
  }
  out.darkPixelCountInShadowRoi = out.shadowRoi ? out.shadowRoi.darkPixelCount : null;
  out.blurEdgeNonWhitePixels = out.blurEdgeRoi ? out.blurEdgeRoi.nonWhitePixelCount : null;
  out.controlPointDarkPixels = out.plainControl ? out.plainControl.darkPixelCount : null;
  return out;
}

async function readLiveRaw(page) {
  return page.evaluate(() => {
    const app = globalThis.__typora || null;
    const shimWin = app && app.dom ? app.dom.window : null;
    const raw = globalThis.__divergenceResult || (shimWin && shimWin.__divergenceResult) || null;
    if (!raw) return null;
    try { return JSON.parse(JSON.stringify(raw)); } catch {
      const seen = new WeakSet();
      try {
        return JSON.parse(JSON.stringify(raw, (k, val) => {
          if (typeof val === 'object' && val !== null) {
            if (seen.has(val)) return '[Circular]';
            seen.add(val);
          }
          if (typeof val === 'function') return '[Function]';
          return val;
        }));
      } catch {
        return {
          caseId: raw.caseId || null,
          checks: Array.isArray(raw.checks) ? raw.checks.map((c) => ({ id: c && c.id, claim: c && c.claim, pass: !!(c && c.pass), actual: String(c && c.actual), expected: String(c && c.expected) })) : [],
        };
      }
    }
  });
}

function collectPageSnapshotInBrowser() {
  const clean = (value) => {
    try { return JSON.parse(JSON.stringify(value)); } catch {
      const seen = new WeakSet();
      try {
        return JSON.parse(JSON.stringify(value, (k, val) => {
          if (typeof val === 'object' && val !== null) {
            if (seen.has(val)) return '[Circular]';
            seen.add(val);
          }
          if (typeof val === 'function') return '[Function]';
          return val;
        }));
      } catch { return String(value); }
    }
  };
  const app = globalThis.__typora || null;
  const shimWin = app && app.dom ? app.dom.window : null;
  const shimDoc = app && app.dom ? app.dom.document : null;
  const p = {};
  p.hostTitle = document.title;
  try { p.shimTitle = shimDoc ? shimDoc.title : null; } catch (e) { p.shimTitle = 'ERR:' + String(e && e.message || e); }
  p.windowErrors = clean(globalThis.__m33WindowErrors || []);
  p.typoraError = clean(globalThis.__typoraError || null);
  p.typoraStats = app && app.stats ? { layouts: app.stats.layouts, paints: app.stats.paints } : null;
  p.typoraLastFrame = app && app.lastFrame ? clean(app.lastFrame) : null;
  p.buildRunProbe = clean(globalThis.__typoraBuildRunProbe || null);
  p.runLayerProbe = clean(globalThis.__typoraRunLayerProbe || null);
  p.glCounts = clean(globalThis.__m33GlCounts || null);
  const trace = Array.isArray(globalThis.__typoraLayoutTrace) ? globalThis.__typoraLayoutTrace : [];
  p.layoutTraceCount = trace.length;
  p.layoutTraceTemplateMax = trace.reduce((m, r) => Math.max(m, Number(r && r.templateEntries) || 0), 0);
  p.layoutTraceDeltaCount = trace.filter((r) => r && r.delta === true).length;

  const liveDoc = shimDoc || document;
  p.allImages = [];
  try {
    if (liveDoc.querySelectorAll) {
      const imgs = liveDoc.querySelectorAll('img');
      for (let i = 0; i < Math.min(imgs.length, 20); i += 1) {
        const el = imgs[i];
        p.allImages.push({ index: i, id: el.id || null, complete: el.complete, naturalWidth: el.naturalWidth, naturalHeight: el.naturalHeight });
      }
    }
  } catch (e) { p.allImagesError = String(e && e.message || e); }
  try {
    p.externalProbeSource = typeof ((shimWin && shimWin.__typoraExternalProbe) || globalThis.__typoraExternalProbe) === 'function'
      ? String((shimWin && shimWin.__typoraExternalProbe) || globalThis.__typoraExternalProbe).slice(0, 2000) : null;
  } catch { p.externalProbeSource = null; }
  p.hasExternalProbeFn = !!p.externalProbeSource;
  return p;
}

async function runPageProbeAndCollect(page, armLabel, opts, caseDir) {
  const result = {
    errors: [], pageErrors: [], consoleErrors: [], doneTitle: null, raw: null,
    pageProbe: {}, cdpExternal: null, externalAttributeProbe: null, glCounts: null,
    screenshotBuffer: null, screenshotPng: null,
  };
  page.on('pageerror', (err) => {
    const msg = String(err && err.stack ? err.stack : err);
    if (result.pageErrors.length < 20 && !result.pageErrors.includes(msg)) result.pageErrors.push(msg);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const t = msg.text();
      if (result.consoleErrors.length < 30 && !t.includes('fixture-rel-icon')) result.consoleErrors.push(t);
    }
  });

  await page.goto(opts.url, { waitUntil: 'load', timeout: opts.timeoutMs }).catch((e) => {
    result.errors.push('goto: ' + String(e && e.message || e).split('\n')[0]);
  });

  try {
    await page.waitForFunction(() => {
      const host = globalThis.__divergenceResult;
      const shim = globalThis.__typora && globalThis.__typora.dom && globalThis.__typora.dom.window
        ? globalThis.__typora.dom.window.__divergenceResult : null;
      return !!(host && Array.isArray(host.checks)) || !!(shim && Array.isArray(shim.checks));
    }, null, { timeout: opts.timeoutMs });
  } catch (e) {
    result.errors.push('timeout waiting __divergenceResult: ' + String(e && e.message || e).split('\n')[0]);
  }

  if (armLabel === 'typora') {
    await page.waitForFunction(() => !!(globalThis.__typora && globalThis.__typora.lastFrame), null, { timeout: 8000 }).catch(() => {});
  }
  await page.waitForTimeout(opts.settleMs || 350);

  result.raw = await readLiveRaw(page).catch((e) => ({ checks: [], snapshotError: String(e && e.message || e) }));
  const collect = await page.evaluate(collectPageSnapshotInBrowser).catch((e) => ({
    hostTitle: null, shimTitle: null, windowErrors: [], snapshotError: String(e && e.message || e), allImages: [],
  }));

  result.doneTitle = collect.shimTitle || collect.hostTitle;
  result.hostTitle = collect.hostTitle;
  result.shimTitle = collect.shimTitle;
  result.glCounts = collect.glCounts || null;
  result.pageProbe = {
    snapshotError: collect.snapshotError || null,
    typoraStats: collect.typoraStats || null,
    lastFrame: collect.typoraLastFrame || null,
    buildRunProbe: collect.buildRunProbe || null,
    runLayerProbe: collect.runLayerProbe || null,
    layoutTraceCount: collect.layoutTraceCount ?? null,
    layoutTraceTemplateMax: collect.layoutTraceTemplateMax ?? null,
    layoutTraceDeltaCount: collect.layoutTraceDeltaCount ?? null,
    windowErrors: collect.windowErrors || [],
    typoraError: collect.typoraError || null,
    allImages: collect.allImages || [],
    externalProbeSource: collect.externalProbeSource || null,
  };
  result.pageErrors = result.pageErrors.filter((e) => !String(e).includes('fixture-rel-icon'));

  if (collect.hasExternalProbeFn) {
    result.pageProbe.externalProbeCalls = [];
    for (let call = 0; call < 2; call += 1) {
      try {
        const fnVal = await page.evaluate(async (idx) => {
          const clean = (v) => {
            try { return JSON.parse(JSON.stringify(v)); } catch { return String(v); }
          };
          const app = globalThis.__typora || null;
          const shimWin = app && app.dom ? app.dom.window : null;
          const fn = (shimWin && shimWin.__typoraExternalProbe) || globalThis.__typoraExternalProbe;
          const out = fn ? await fn({ callIndex: idx, arm: app ? 'typora' : 'chrome' }) : null;
          return clean(out);
        }, call);
        result.pageProbe.externalProbeCalls.push(fnVal);
        result.raw = await readLiveRaw(page);
      } catch (e) {
        result.pageProbe.externalProbeCalls.push({ error: String(e && e.message || e) });
      }
      await page.waitForTimeout(120);
    }
  }

  if (caseDir.startsWith('04') || /event/i.test(caseDir)) {
    result.cdpExternal = await runCdpInputProbe(page, armLabel).catch((e) => ({ error: String(e && e.message || e) }));
    result.pageSpecificCdp = await runCase04CdpTargets(page).catch((e) => ({ error: String(e && e.message || e) }));
  }
  if (caseDir.startsWith('07') || /shadow-margin/i.test(caseDir)) {
    result.case07External = await runCase07External(page).catch((e) => ({ error: String(e && e.message || e) }));
    result.externalCdpLayoutCounts = await measureCdpLayoutCounts(page, 'zindex-toggle').catch((e) => ({ error: String(e && e.message || e) }));
  }
  result.namedWindowProbes = await runNamedWindowProbes(page, caseDir).catch((e) => ({ error: String(e && e.message || e) }));
  if (caseDir.startsWith('03') || caseDir.startsWith('01')) {
    result.externalAttributeProbe = await runExternalLayoutCountProbe(page).catch((e) => ({ error: String(e && e.message || e) }));
    result.externalCdpLayoutCounts = await measureCdpLayoutCounts(page, 'same-value-aria').catch((e) => ({ error: String(e && e.message || e) }));
  }

  const pngBuf = await page.screenshot({ type: 'png' }).catch(() => null);
  if (pngBuf) {
    result.screenshotBuffer = pngBuf;
    result.screenshotPng = decodePng(pngBuf);
    const ev = result.raw && result.raw.evidence ? result.raw.evidence : null;
    const rois = extractScreenshotsRois(ev, result.screenshotPng);
    if (rois) result.pageProbe.screenshotRois = rois;
  }

  const mergedRaw = await readLiveRaw(page).catch(() => null);
  if (mergedRaw) {
    result.raw = mergedRaw;
    if (typeof result.raw !== 'object') result.raw = { checks: [], evidence: mergedRaw };
    result.raw.mode = armLabel === 'typora' ? 'typora' : 'chrome-native';
    result.raw.externalEvidence = Object.assign({}, result.raw.externalEvidence || {}, {
      externalScreenshotRois: result.pageProbe.screenshotRois || null,
      typoraStats: result.pageProbe.typoraStats || null,
      buildRunProbe: result.pageProbe.buildRunProbe || null,
      runLayerProbe: result.pageProbe.runLayerProbe || null,
      externalProbe: result.pageProbe.externalProbeCalls || null,
      cdpExternal: result.cdpExternal || null,
      externalAttributeProbe: result.externalAttributeProbe || null,
      pageSpecificCdp: result.pageSpecificCdp || null,
      case07External: result.case07External || null,
      namedWindowProbes: result.namedWindowProbes || null,
    });
  }
  return result;
}

async function measureCdpLayoutCounts(page, kind) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const readLayoutCount = async () => {
    const r = await cdp.send('Performance.getMetrics');
    const m = (r.metrics || []).find((x) => x.name === 'LayoutCount');
    return m ? m.value : null;
  };
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.waitForTimeout(100);
  const before = await readLayoutCount();
  if (kind === 'same-value-aria') {
    await page.evaluate(async () => {
      const app = globalThis.__typora || null;
      const doc = app && app.dom && app.dom.document ? app.dom.document : document;
      const el = doc.getElementById('aria-btn') || doc.querySelector('button');
      if (!el) return;
      for (let i = 0; i < 20; i += 1) el.setAttribute('aria-pressed', 'false');
      for (let k = 0; k < 4; k += 1) await new Promise((r) => requestAnimationFrame(() => r()));
    });
  } else {
    await page.evaluate(async () => {
      const app = globalThis.__typora || null;
      const doc = app && app.dom && app.dom.document ? app.dom.document : document;
      const el = doc.getElementById('z-card-a') || doc.getElementById('aria-btn') || doc.querySelector('div');
      if (!el) return;
      for (let i = 0; i < 12; i += 1) {
        el.style.zIndex = String((i % 5) + 1);
        await new Promise((r) => requestAnimationFrame(() => r()));
      }
    });
  }
  await page.waitForTimeout(80);
  const after = await readLayoutCount();
  await cdp.detach().catch(() => {});
  return {
    kind, metric: 'CDP Performance LayoutCount',
    before, after,
    sameValueAriaLayoutDelta: kind === 'same-value-aria' && before != null && after != null ? after - before : undefined,
    zToggleLayoutDelta: kind === 'zindex-toggle' && before != null && after != null ? after - before : undefined,
    layoutCountDelta: before != null && after != null ? after - before : null,
  };
}

async function runNamedWindowProbes(page, caseDir) {
  return page.evaluate(async (cd) => {
    const app = globalThis.__typora || null;
    const shimWin = app && app.dom ? app.dom.window : null;
    const names = cd.startsWith('06')
      ? ['__fontCacheExternalProbe']
      : cd.startsWith('08')
        ? ['__templateExternalProbe']
        : [];
    const clean = (v) => { try { return JSON.parse(JSON.stringify(v)); } catch { return String(v); } };
    const out = {};
    for (const n of names) {
      const fn = (shimWin && shimWin[n]) || globalThis[n];
      if (typeof fn === 'function') {
        try { out[n] = clean(await fn()); } catch (e) { out[n] = { error: String(e && e.message || e) }; }
      }
    }
    return out;
  }, caseDir);
}

async function runCase04CdpTargets(page) {
  const info = await page.evaluate(() => {
    const app = globalThis.__typora || null;
    const shimWin = app && app.dom ? app.dom.window : null;
    const fn = (shimWin && shimWin.__inputProbeTargets) || globalThis.__inputProbeTargets;
    if (typeof fn !== 'function') return null;
    return fn();
  });
  if (!info) return { skipped: 'no __inputProbeTargets' };

  const cdp = await page.context().newCDPSession(page);
  const ctxT = info.contextmenu || { x: 90, y: 490 };
  await page.mouse.click(ctxT.x, ctxT.y, { button: 'right' });
  await page.waitForTimeout(120);

  const tp = info.touch || { x: 310, y: 510 };
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: tp.x - 30, y: tp.y, id: 101, radiusX: 5, radiusY: 5, force: 1 }],
  });
  await page.waitForTimeout(30);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [
      { x: tp.x - 30, y: tp.y, id: 101, radiusX: 5, radiusY: 5, force: 1 },
      { x: tp.x + 30, y: tp.y, id: 102, radiusX: 5, radiusY: 5, force: 1 },
    ],
  });
  await page.waitForTimeout(40);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [{ x: tp.x + 30, y: tp.y, id: 102, radiusX: 5, radiusY: 5, force: 1 }],
  });
  await page.waitForTimeout(30);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForTimeout(80);

  const inertT = info.inertButton || { x: 530, y: 490 };
  await page.mouse.click(inertT.x, inertT.y, { button: 'left' });
  await page.waitForTimeout(100);

  return page.evaluate(() => {
    const app = globalThis.__typora || null;
    const shimWin = app && app.dom ? app.dom.window : null;
    const get = (name) => (shimWin && shimWin[name]) || globalThis[name] || null;
    const tp = get('__touchProbe');
    return {
      contextMenuProbe: JSON.parse(JSON.stringify(get('__contextMenuProbe') || null)),
      touchProbe: tp ? JSON.parse(JSON.stringify({ events: tp.events, maxActive: tp.maxActive, eventCount: tp.events.length })) : null,
      inertClickProbe: JSON.parse(JSON.stringify(get('__inertClickProbe') || null)),
    };
  });
}

async function runCase07External(page) {
  return page.evaluate(async () => {
    const app = globalThis.__typora || null;
    const shimWin = app && app.dom ? app.dom.window : null;
    const clean = (v) => { try { return JSON.parse(JSON.stringify(v)); } catch { return String(v); } };
    const layoutsBefore = app && app.stats ? app.stats.layouts : null;
    const zFn = (shimWin && shimWin.__zIndexToggleProbe) || globalThis.__zIndexToggleProbe;
    const zRet = typeof zFn === 'function' ? clean(zFn()) : null;
    for (let i = 0; i < 4; i += 1) await new Promise((r) => requestAnimationFrame(() => r()));
    await new Promise((r) => setTimeout(r, 120));
    const layoutsAfter = app && app.stats ? app.stats.layouts : null;
    const opFn = (shimWin && shimWin.__opacityExternalProbe) || globalThis.__opacityExternalProbe;
    return {
      layoutsBeforeZToggle: layoutsBefore,
      layoutsAfterZToggle: layoutsAfter,
      zToggleLayoutDelta: layoutsBefore != null && layoutsAfter != null ? layoutsAfter - layoutsBefore : null,
      zProbeReturn: zRet,
      opacityProbe: typeof opFn === 'function' ? clean(opFn()) : null,
    };
  });
}

async function runExternalLayoutCountProbe(page) {
  return page.evaluate(async () => {
    const app = globalThis.__typora || null;
    const doc = app && app.dom && app.dom.document ? app.dom.document : document;
    const btn = doc.getElementById('aria-btn') || doc.querySelector('button');
    if (!btn) return { skipped: 'no button found' };
    await new Promise((r) => setTimeout(r, 80));
    const b0 = app && app.stats ? app.stats.layouts : null;
    for (let i = 0; i < 20; i += 1) btn.setAttribute('aria-pressed', 'false');
    const bSync = app && app.stats ? app.stats.layouts : null;
    await new Promise((r) => setTimeout(r, 120));
    const bAfter = app && app.stats ? app.stats.layouts : null;

    const img = doc.querySelector('img');
    let imgSameSrc = null;
    if (img) {
      try {
        const before = { complete: img.complete, nw: img.naturalWidth };
        img.src = img.src;
        imgSameSrc = { before, syncAfter: { complete: img.complete, nw: img.naturalWidth } };
      } catch (e) { imgSameSrc = { error: String(e && e.message || e) }; }
    }
    return {
      layoutsBeforeSameAttr: b0, layoutsSyncAfterSameAttr: bSync, layouts120msAfterSameAttr: bAfter,
      sameValueAriaLayoutDelta: b0 != null && bAfter != null ? bAfter - b0 : null,
      imgSameSrc,
    };
  });
}

async function runCdpInputProbe(page, armLabel) {
  const out = { armLabel, target: null };
  const target = await page.evaluate(() => {
    const app = globalThis.__typora || null;
    const doc = app && app.dom && app.dom.document ? app.dom.document : document;
    const candidates = ['#touch-target', '#pad', '#box', '#target', '#btn', 'button', 'canvas'];
    for (const sel of candidates) {
      const el = doc.querySelector ? doc.querySelector(sel) : null;
      if (!el || !el.getBoundingClientRect) continue;
      try {
        const r = el.getBoundingClientRect();
        if (r && r.width > 4 && r.height > 4 && r.x >= 0 && r.y >= 0 && r.x + r.width < 790 && r.y + r.height < 690) {
          return { selector: sel, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), width: r.width, height: r.height };
        }
      } catch {}
    }
    return { selector: null, x: 120, y: 120 };
  });
  out.target = target;

  try {
    await page.evaluate(() => {
      globalThis.__m33CdpHits = { pointerDownEvents: [], touchStarts: 0, contextmenuCount: 0, contextmenuDefaultPrevented: 0 };
      const app = globalThis.__typora || null;
      const shimWin = app && app.dom ? app.dom.window : null;
      const shimDoc = app && app.dom ? app.dom.document : document;
      const recordPointer = (e) => {
        globalThis.__m33CdpHits.pointerDownEvents.push({
          pointerType: e.pointerType === undefined ? 'absent' : String(e.pointerType),
          pointerId: e.pointerId === undefined ? null : e.pointerId,
          isPrimary: e.isPrimary === undefined ? null : e.isPrimary,
          targetId: e.target && e.target.id ? e.target.id : null,
        });
      };
      for (const t of [shimWin, shimDoc, window, document]) {
        if (!t || !t.addEventListener || t.__m33CdpBound) continue;
        try { t.__m33CdpBound = true; } catch {}
        t.addEventListener('pointerdown', recordPointer, true);
        t.addEventListener('touchstart', () => { globalThis.__m33CdpHits.touchStarts += 1; }, true);
        t.addEventListener('contextmenu', (e) => {
          globalThis.__m33CdpHits.contextmenuCount += 1;
          if (e && typeof e.preventDefault === 'function') e.preventDefault();
        }, true);
      }
      const canvases = (document.querySelectorAll ? Array.from(document.querySelectorAll('canvas')) : []);
      for (const c of canvases) {
        if (c.__m33CdpBound) continue;
        c.__m33CdpBound = true;
        c.addEventListener('contextmenu', (e) => {
          globalThis.__m33CdpHits.contextmenuCount += 1;
          e.preventDefault();
          setTimeout(() => {
            if (e.defaultPrevented) globalThis.__m33CdpHits.contextmenuDefaultPrevented += 1;
          }, 10);
        }, true);
      }
    });

    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: target.x, y: target.y, id: 11, radiusX: 4, radiusY: 4, force: 1 }],
    });
    await page.waitForTimeout(40);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(40);

    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: target.x - 20, y: target.y, id: 21, radiusX: 4, radiusY: 4, force: 1 }],
    });
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [
        { x: target.x - 20, y: target.y, id: 21, radiusX: 4, radiusY: 4, force: 1 },
        { x: target.x + 20, y: target.y, id: 22, radiusX: 4, radiusY: 4, force: 1 },
      ],
    });
    await page.waitForTimeout(40);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [{ x: target.x + 20, y: target.y, id: 22, radiusX: 4, radiusY: 4, force: 1 }],
    });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(40);

    await page.mouse.move(target.x, target.y);
    await page.mouse.click(target.x, target.y, { button: 'left' });
    await page.waitForTimeout(40);
    await page.mouse.click(target.x, target.y, { button: 'right' });
    await page.waitForTimeout(100);
    out.hits = await page.evaluate(() => globalThis.__m33CdpHits || null);
  } catch (e) {
    out.error = String(e && e.message || e);
  }
  return out;
}

export async function runRemoteSuite(config) {
  const requireTools = createRequire('/opt/audit-runner-tools/package.json');
  const { chromium } = requireTools('playwright');

  const typoraRoot = path.resolve(config.typoraRoot);
  const casesDir = path.resolve(config.casesDir);
  const buildRoot = path.resolve(config.buildDir || path.join(os.tmpdir(), 'm33-builds'));
  const outDir = assertSafeOutDir(config.outDir);
  fs.mkdirSync(buildRoot, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  const esbuildRequire = createRequire(path.join(config.esbuildDir || typoraRoot, 'package.json'));
  const esbuild = esbuildRequire('esbuild');
  const buildScript = path.join(typoraRoot, 'tools', 'build-game.mjs');

  const sidecarEntry = path.join(buildRoot, '.m33-sidecar-entry.mjs');
  const sidecarTemplate = fs.readFileSync(path.join(__dirname, 'sidecar.template.mjs'), 'utf8');
  fs.writeFileSync(sidecarEntry, sidecarTemplate.replaceAll('__TYPORA_ROOT__', typoraRoot.replace(/\\/g, '/')), 'utf8');
  const sidecarOut = path.join(buildRoot, 'm33-sidecar.js');
  await esbuild.build({
    entryPoints: [sidecarEntry], outfile: sidecarOut, bundle: true, format: 'iife',
    platform: 'browser', target: 'es2022', external: ['taffy-layout'], logLevel: 'silent',
  });
  fs.rmSync(sidecarEntry, { force: true });

  const instrRoot = path.join(buildRoot, 'instr-tree');
  fs.rmSync(instrRoot, { recursive: true, force: true });
  fs.cpSync(path.join(typoraRoot, 'src'), path.join(instrRoot, 'src'), { recursive: true });
  fs.cpSync(path.join(typoraRoot, 'compat'), path.join(instrRoot, 'compat'), { recursive: true });
  const instrKernelPath = path.join(instrRoot, 'src/layout/wasm-kernel.js');
  const origKernelText = fs.readFileSync(instrKernelPath, 'utf8');
  let instrText = origKernelText;
  instrText = instrText.replace(
    'function tryLayoutDeltaEventFastPath(tree, delta, viewport, detail) {',
    'function tryLayoutDeltaEventFastPath(tree, delta, viewport, detail) {\n    if (globalThis.__m33DeckOps8Counters) globalThis.__m33DeckOps8Counters.fastPathCalls += 1;'
  );
  instrText = instrText.replace(
    'if (!eventFastPathTemplateReady()) return null;',
    'if (globalThis.__m33DeckOps8Counters) globalThis.__m33DeckOps8Counters.templateReadyCalls += 1; if (!eventFastPathTemplateReady()) { if (globalThis.__m33DeckOps8Counters) globalThis.__m33DeckOps8Counters.templateNotReadyReturns += 1; return null; }'
  );
  instrText = instrText.replace(
    'const eventResponse = tryLayoutDeltaEventFastPath(tree, delta, viewport, detail);\n      if (eventResponse !== null) return eventResponse;',
    'const eventResponse = tryLayoutDeltaEventFastPath(tree, delta, viewport, detail);\n      if (eventResponse !== null) { if (globalThis.__m33DeckOps8Counters) globalThis.__m33DeckOps8Counters.fastPathNonNullReturns += 1; return eventResponse; }'
  );
  instrText += '\nexport { buildRequest as buildRequestForProbe } from "../rust-backend.js";\n';
  instrText = instrText.replace('from "../rust-backend.js";', `from ${JSON.stringify(path.join(typoraRoot, 'src/layout/rust-backend.js').replace(/\\/g, '/'))};`);
  fs.writeFileSync(instrKernelPath, instrText, 'utf8');
  const instrBundleOut = path.join(buildRoot, 'm33-instr-kernel.mjs');
  await esbuild.build({
    entryPoints: [instrKernelPath], outfile: instrBundleOut, bundle: true, format: 'esm',
    platform: 'browser', target: 'es2022', external: ['taffy-layout'], logLevel: 'silent',
  });

  let sharedBundles = null;
  let shimInjectBundleFile = null;
  if (config.typoraMethod === 'shim-inject') {
    shimInjectBundleFile = path.join(buildRoot, 'm33-shim-inject.js');
    const pjs = (p) => p.replace(/\\/g, '/');
    const shimSrc = [
      `import { boot } from ${JSON.stringify(pjs(path.join(typoraRoot, 'compat/src/boot.js')))};`,
      `import { createBrowserPlatform } from ${JSON.stringify(pjs(path.join(typoraRoot, 'compat/src/platform/browser.js')))};`,
      'globalThis.__m33InstallShimAndRun = async function (compiledUrl, scriptUrl) {',
      '  const hostDoc = globalThis.__hostDocument || document;',
      '  const hostWin = globalThis.__hostWindow || window;',
      '  const compiled = await (await fetch(compiledUrl)).json();',
      '  const platform = createBrowserPlatform({ strict: true, doc: hostDoc, win: hostWin });',
      '  platform.loadImage = () => Promise.resolve(null);',
      '  const booted = boot({ platform, compiled, installGlobals: true, viewport: { width: hostWin.innerWidth || 800, height: hostWin.innerHeight || 700 } });',
      '  const dom = booted.dom;',
      '  const root = booted.root;',
      '  const globals = Object.assign({}, dom.globals, { window: dom.window, document: dom.document });',
      '  globalThis.__typora = { dom, root, platform, stats: { layouts: 0, paints: 0 }, lastFrame: { frameMs: 0 }, shimOnly: true };',
      '  const src = await (await fetch(scriptUrl)).text();',
      '  const names = Object.keys(globals).filter((n) => /^[A-Za-z_$][\\w$]*$/.test(n));',
      '  const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;',
      '  try { await (new AsyncFn(names.join(","), src))(...names.map((n) => globals[n])); }',
      '  catch (e) { globalThis.__m33ShimScriptError = String(e && e.stack || e); }',
      '  return true;',
      '};',
      '',
    ].join('\n');
    const tmpEntry = path.join(buildRoot, '.m33-shim-entry.mjs');
    fs.writeFileSync(tmpEntry, shimSrc, 'utf8');
    await esbuild.build({
      entryPoints: [tmpEntry], outfile: shimInjectBundleFile,
      bundle: true, format: 'iife', platform: 'browser', target: 'es2022', logLevel: 'silent',
    });
    fs.rmSync(tmpEntry, { force: true });
  }

  const rootsMap = {
    '/native/': casesDir,
    '/typora-src/': typoraRoot,
    '/built/': buildRoot,
    '/m33-instr-kernel.mjs': instrBundleOut,
  };
  if (sharedBundles) {
    rootsMap['/shared-runtime.js'] = sharedBundles.runtimeOut;
    rootsMap['/shared-compat.js'] = sharedBundles.compatOut;
  }
  const server = createStaticServer(rootsMap, {
    '/__m33_sidecar_host.html': { body: '<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>' },
    '/m33-instr-kernel.mjs': { body: fs.readFileSync(instrBundleOut), contentType: 'text/javascript; charset=utf-8' },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const launchArgs = ['--no-sandbox', '--enable-unsafe-swiftshader'];
  const browser = await chromium.launch({
    headless: true,
    env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/audit-runner-tools/ms-playwright' },
    args: launchArgs,
  });
  const chromiumVersion = browser.version();
  const gpuInfo = await (async () => {
    const p = await browser.newPage();
    const info = await p.evaluate(() => {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2') || c.getContext('webgl');
      if (!gl) return { webgl: false };
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      return {
        webgl: true, version: gl.getParameter(gl.VERSION), vendor: gl.getParameter(gl.VENDOR), renderer: gl.getParameter(gl.RENDERER),
        unmaskedVendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : null,
        unmaskedRenderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null,
      };
    });
    await p.close();
    return info;
  })().catch((e) => ({ error: String(e && e.message || e) }));

  const caseDirs = discoverCaseDirs(casesDir, config.only || null);
  const results = [];
  const runMeta = {
    generatedAt: new Date().toISOString(),
    os: os.type() + ' ' + os.release() + ' ' + os.arch(),
    nodeVersion: process.version,
    chromiumVersion, launchArgs, gpuInfo,
    viewport: config.viewport,
    typoraMethod: config.typoraMethod,
    caseSha256: {}, screenshots: [], patchLog: config.patchLog || [],
  };

  const methodDescription = config.typoraMethod === 'build-page'
    ? 'A) Chrome 原生臂直接加载原始 index.html（无任何 typora 脚本）；B) typora 完整引擎 boot 臂：在临时 src 副本把内联 <script> 提取为 case.js 并以 <script src="./case.js"> 引用，调用 typora tools/build-game.mjs（内部走 compat/tools/build-game.mjs + esbuild）编译 HTML/CSS，使用 esbuild 新鲜打包的 src/page/boot.js（startTypora）与 compat bundle + layout-kernel/dist/layout_kernel.wasm + WebGL2 引导页面，case 脚本在注入 shim window/document/getComputedStyle/Event/PointerEvent 等参数的 Function 作用域执行。'
    : 'B) typora bundle-inject 臂：用 esbuild 把 typora src/page/boot.js 与 compat 临时打包后注入页面，编译 case 产物后调用 startTypora 引导执行。';

  try {
    for (const caseDir of caseDirs) {
      const srcHtmlPath = path.join(casesDir, caseDir, 'index.html');
      const srcHtml = fs.readFileSync(srcHtmlPath, 'utf8');
      runMeta.caseSha256[caseDir] = crypto.createHash('sha256').update(srcHtml).digest('hex');
      const notes = [];
      let chromeRun = null;
      let typoRun = null;
      let typoBuildInfo = null;
      const chromeUrl = `${baseUrl}/native/${encodeURIComponent(caseDir)}/index.html`;
      let typoUrl = chromeUrl;

      if (config.mode !== 'typora-only') {
        const context = await browser.newContext({ viewport: config.viewport, deviceScaleFactor: 1, hasTouch: true });
        try {
          const page = await context.newPage();
          await page.addInitScript({ content: GL_INIT_SCRIPT });
          chromeRun = await runPageProbeAndCollect(page, 'chrome', {
            url: chromeUrl, timeoutMs: config.timeoutMs, settleMs: 300,
          }, caseDir);
          if (chromeRun.screenshotBuffer) {
            const file = path.join(outDir, `${caseDir}-chrome-native.png`);
            fs.writeFileSync(file, chromeRun.screenshotBuffer);
            runMeta.screenshots.push(path.basename(file));
          }
        } catch (e) {
          chromeRun = chromeRun || { errors: [], raw: null, pageErrors: [] };
          chromeRun.errors = [...(chromeRun.errors || []), String(e && e.stack || e)];
        } finally {
          await context.close().catch(() => {});
        }
      }

      if (config.mode !== 'chrome-only') {
        const outBuildDir = path.join(buildRoot, caseDir);
        fs.rmSync(outBuildDir, { recursive: true, force: true });
        fs.mkdirSync(outBuildDir, { recursive: true });
        const tempSrcDir = path.join(buildRoot, '.src-' + caseDir);
        fs.rmSync(tempSrcDir, { recursive: true, force: true });
        fs.mkdirSync(tempSrcDir, { recursive: true });

        try {
          for (const entry of fs.readdirSync(path.join(casesDir, caseDir))) {
            if (entry !== 'index.html') {
              fs.cpSync(path.join(casesDir, caseDir, entry), path.join(tempSrcDir, entry), { recursive: true });
            }
          }
          const prep = prepareBuildSource(srcHtml);
          fs.writeFileSync(path.join(tempSrcDir, 'index.html'), prep.html, 'utf8');
          fs.writeFileSync(path.join(tempSrcDir, 'case.js'), prep.caseJs, 'utf8');
          const run = spawnSync(process.execPath, [
            buildScript, caseDir, '--src', tempSrcDir, '--out', outBuildDir,
            '--viewport', `${config.viewport.width}x${config.viewport.height}`,
          ], { cwd: typoraRoot, encoding: 'utf8', timeout: 60000 });

          if (run.status !== 0) {
            throw new Error(`build-game exited ${run.status}: ${(run.stderr || run.stdout || '').slice(0, 1500)}`);
          }

          const { runtimeOut, compatOut } = await bundleTyporaRuntime(esbuild, typoraRoot, outBuildDir, 'typora');
          fs.writeFileSync(path.join(outBuildDir, 'typora-boot.js'), [
            `import { startTypora } from ${JSON.stringify('./' + path.basename(runtimeOut))};`,
            'await startTypora({',
            '  compatBase: "/typora-src/compat/src",',
            `  compatBundle: ${JSON.stringify('./' + path.basename(compatOut))},`,
            '  wasmUrl: "/typora-src/layout-kernel/dist/layout_kernel.wasm",',
            '  compiledUrl: "./compiled.json",',
            '  scriptUrl: "./game.iife.js",',
            '  hideBootLoading: true,',
            '});',
            '',
          ].join('\n'), 'utf8');
          fs.writeFileSync(path.join(outBuildDir, 'index.html'), [
            '<!doctype html>',
            '<html lang="zh-CN"><head><meta charset="utf-8">',
            '<meta name="viewport" content="width=device-width, initial-scale=1">',
            `<title>typora · ${caseDir}</title>`,
            '<style>html, body { margin: 0; padding: 0; background: #ffffff; overflow: hidden; } body > canvas { display: block; }</style>',
            '</head><body><script type="module" src="./typora-boot.js"></script></body></html>',
            '',
          ].join('\n'), 'utf8');
          typoUrl = `${baseUrl}/built/${encodeURIComponent(caseDir)}/index.html`;
          if (config.typoraMethod === 'shim-inject') {
            fs.writeFileSync(path.join(outBuildDir, 'case.js'), prep.caseJs, 'utf8');
            fs.writeFileSync(path.join(outBuildDir, 'shim.html'), [
              '<!doctype html><html><head><meta charset="utf-8">',
              `<title>${caseDir}</title>`,
              '</head><body><pre id="out"></pre>',
              `<script src="/built/m33-shim-inject.js"></script>`,
              `<script>window.__m33InstallShimAndRun(${JSON.stringify(`./compiled.json`)}, ${JSON.stringify(`./case.js`)});</script>`,
              '</body></html>',
            ].join('\n'), 'utf8');
            typoUrl = `${baseUrl}/built/${encodeURIComponent(caseDir)}/shim.html`;
            typoBuildInfo = { ok: true, method: 'shim-inject', inlineScriptsExtracted: prep.inlineCount };
          } else {
            typoBuildInfo = { ok: true, method: 'build-page', inlineScriptsExtracted: prep.inlineCount };
          }
        } catch (e) {
          typoBuildInfo = { ok: false, method: config.typoraMethod, error: String(e && e.stack || e) };
        } finally {
          fs.rmSync(tempSrcDir, { recursive: true, force: true });
        }

        if (typoBuildInfo.ok) {
          const context = await browser.newContext({ viewport: config.viewport, deviceScaleFactor: 1, hasTouch: true });
          try {
            const page = await context.newPage();
            await page.addInitScript({ content: GL_INIT_SCRIPT });
            typoRun = await runPageProbeAndCollect(page, 'typora', {
              url: typoUrl, timeoutMs: config.timeoutMs, settleMs: 450,
            }, caseDir);
            if (typoRun.screenshotBuffer) {
              const file = path.join(outDir, `${caseDir}-typora.png`);
              fs.writeFileSync(file, typoRun.screenshotBuffer);
              runMeta.screenshots.push(path.basename(file));
            }
          } catch (e) {
            typoRun = typoRun || { errors: [], raw: null, pageErrors: [] };
            typoRun.errors = [...(typoRun.errors || []), String(e && e.stack || e)];
          } finally {
            await context.close().catch(() => {});
          }
        } else {
          typoRun = { errors: ['typora build failed: ' + (typoBuildInfo.error || 'unknown')], raw: null, pageErrors: [] };
        }
      }

      const external = await collectCaseExternalExtras(browser, {
        baseUrl, sidecarOut, fontPath: config.fontPath,
        wasmUrl: `${baseUrl}/typora-src/layout-kernel/dist/layout_kernel.wasm`,
        instrumentedModuleUrl: `${baseUrl}/m33-instr-kernel.mjs`,
        chromeRun, typoRun,
      }).catch((e) => ({ error: String(e && e.message || e) }));

      const gCode = matchGroupCode(chromeRun?.raw?.caseId || typoRun?.raw?.caseId || '', caseDir);
      const gNum = gCode ? Number(gCode.slice(1)) : 0;
      const independent = (config.runIndependent !== false && config.typoraMethod !== 'shim-inject')
        ? await runIndependentExternalForCase(browser, gNum, {
          chrome: config.mode !== 'typora-only' ? chromeUrl : null,
          typora: config.mode !== 'chrome-only' && typoBuildInfo && typoBuildInfo.ok ? typoUrl : null,
        }, config, outDir).catch((e) => ({ error: String(e && e.stack || e) }))
        : null;

      if (typoBuildInfo) notes.push(`typora 构建方式 ${typoBuildInfo.method}（${typoBuildInfo.ok ? '成功' : '失败'}，内联 script 数=${typoBuildInfo.inlineScriptsExtracted ?? 'n/a'}）`);
      const row = compareCaseResults({
        caseDir, groupCode: gCode,
        chromeRaw: chromeRun ? chromeRun.raw : null,
        typoRaw: typoRun ? typoRun.raw : null,
        errors: {
          chrome: chromeRun && chromeRun.errors && chromeRun.errors.length ? chromeRun.errors.join('; ') : (config.mode === 'typora-only' ? 'not run (mode=typora-only)' : null),
          typo: typoRun && typoRun.errors && typoRun.errors.length ? typoRun.errors.join('; ') : (config.mode === 'chrome-only' ? 'not run (mode=chrome-only)' : null),
        },
        external, notes,
      });
      if (independent) {
        const diagC = independent.chrome?.extra?.layoutDiagnostics || null;
        const diagT = independent.typo?.extra?.layoutDiagnostics || independent.typora?.extra?.layoutDiagnostics || null;
        independent.diagnosticsOnly = buildDiagnosticsOnlyBlock(gCode, diagC, diagT, external || {});
        if (independent.summary) independent.summary.diagnosticsOnlyExcludedCount = independent.diagnosticsOnly.items.length;
        row.independentProbes = independent;
        if (Array.isArray(independent.savedImages)) runMeta.screenshots.push(...independent.savedImages);
      }
      row.pageChecksVerdict = row.verdict;
      const externalEvidenceConfirmsBug = computeExternalEvidenceConfirmsDivergence({
        pageConfirmedCount: row.counts.confirmed, pageVerdict: row.pageChecksVerdict, independent, external,
      });
      row.externalEvidenceConfirmsDivergence = externalEvidenceConfirmsBug;
      if (row.pageChecksVerdict === 'not-reproduced' && externalEvidenceConfirmsBug) {
        row.overallGroupVerdict = 'confirmed-by-external-evidence';
        row.notes.push('页内 checks 两侧均通过，但外部像素/独立场景/内部计数探针确认存在 docs/08 所述缺陷，组级判定为「外部证据确认缺陷」。');
      } else {
        row.overallGroupVerdict = row.pageChecksVerdict;
      }
      row.arms = {
        chrome: summarizeArmForReport(chromeRun),
        typora: summarizeArmForReport(typoRun),
      };
      results.push(row);
      console.log(`[M33] ${caseDir}: pageChecks=${row.verdict} chrome=${row.chromeSummary.passCount}/${row.chromeSummary.total} typora=${row.typoSummary.passCount}/${row.typoSummary.total} confirmed=${row.counts.confirmed} | externalConfirmed=${independent?.summary?.confirmed ?? 'n/a'} externalChrome=${independent?.summary?.chromePassed ?? 'n/a'}/${independent?.summary?.chromeTotal ?? 'n/a'}`);
    }
  } finally {
    await browser.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  }

  const wasmPath = path.join(typoraRoot, 'layout-kernel/dist/layout_kernel.wasm');
  runMeta.wasmSha256 = sha256File(wasmPath);
  runMeta.typoraCommit = config.typoraCommit || 'c8b2f0486828f30492b4a9345bcd1f486a4a868e';
  runMeta.sourceBranch = config.sourceBranch || 'feat/audit-typora-divergence-fixtures-offline';
  runMeta.sourceCommit = config.sourceCommit || 'worktree-snapshot';
  runMeta.patchNote = config.patchNote || '';
  runMeta.methodDescription = methodDescription;

  let crosscheck = null;
  if (config.crosscheckResults && fs.existsSync(config.crosscheckResults)) {
    try { crosscheck = JSON.parse(fs.readFileSync(config.crosscheckResults, 'utf8')); } catch (e) { notesGlobalCrossError(e); }
  }
  function notesGlobalCrossError(e) {
    runMeta.crosscheckLoadError = String(e && e.message || e);
  }

  const resultsPayload = {
    schemaVersion: 1,
    mission: 'M33-audit-8-divergences-live-linux',
    generatedAt: runMeta.generatedAt,
    meta: { ...runMeta, hasCrosscheck: !!crosscheck },
    summary: {
      totalCases: results.length,
      confirmedCases: results.filter((r) => r.verdict === 'confirmed').length,
      partialConfirmedCases: results.filter((r) => r.verdict === 'partial-confirmed').length,
      notReproducedCases: results.filter((r) => r.verdict === 'not-reproduced').length,
      fixtureInvalidCases: results.filter((r) => r.verdict === 'fixture-invalid-or-both-diff').length,
      inconclusiveCases: results.filter((r) => r.verdict === 'inconclusive-run-error').length,
      totalConfirmedChecks: results.reduce((a, r) => a + r.counts.confirmed, 0),
      totalChecks: results.reduce((a, r) => a + r.counts.total, 0),
      totalFixtureInvalidChecks: results.reduce((a, r) => a + r.counts.invalidOrBothDiff, 0),
      overallConfirmedCases: results.filter((r) => r.overallGroupVerdict === 'confirmed' || r.overallGroupVerdict === 'confirmed-by-external-evidence').length,
      pageConfirmedCases: results.filter((r) => r.verdict === 'confirmed').length,
      pageNotReproducedCases: results.filter((r) => r.verdict === 'not-reproduced').length,
      independentTotalChecks: results.reduce((a, r) => a + (r.independentProbes?.summary?.total || 0), 0),
      independentChromePassed: results.reduce((a, r) => a + (r.independentProbes?.summary?.chromePassed || 0), 0),
      independentConfirmedChecks: results.reduce((a, r) => a + (r.independentProbes?.summary?.confirmed || 0), 0),
      independentDiagnosticsOnlyItems: results.reduce((a, r) => a + (r.independentProbes?.diagnosticsOnly?.items?.length || 0), 0),
    },
    cases: results,
  };

  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(resultsPayload, null, 2) + '\n', 'utf8');
  if (config.typoraMethod === 'shim-inject') {
    fs.writeFileSync(path.join(outDir, 'shim-inject-crosscheck.json'), JSON.stringify(buildShimCrosscheckPayload(resultsPayload), null, 2) + '\n', 'utf8');
  }
  const md = renderMarkdownReport(results, {
    ...resultsPayload.meta, platform: runMeta.os,
    gpuRenderer: gpuInfo && (gpuInfo.unmaskedRenderer || gpuInfo.renderer),
    methodDescription,
    crosscheck,
  });
  fs.writeFileSync(path.join(outDir, 'DIVERGENCES-LIVE-REPORT.md'), md, 'utf8');
  return resultsPayload;
}

function isColorDivergent(op) {
  const a = op.chromeMeanRgb, b = op.typoMeanRgb;
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2])) > 8;
}

function summarizeArmForReport(run) {
  if (!run) return null;
  return {
    errors: run.errors || [],
    pageErrors: (run.pageErrors || []).slice(0, 10),
    consoleErrors: (run.consoleErrors || []).slice(0, 15),
    doneTitle: run.doneTitle || null,
    hostTitle: run.hostTitle || null,
    shimTitle: run.shimTitle || null,
    pageProbe: run.pageProbe || null,
    cdpExternal: run.cdpExternal || null,
    externalAttributeProbe: run.externalAttributeProbe || null,
    externalCdpLayoutCounts: run.externalCdpLayoutCounts || null,
    pageSpecificCdp: run.pageSpecificCdp || null,
    case07External: run.case07External || null,
    namedWindowProbes: run.namedWindowProbes || null,
    glCounts: run.glCounts || null,
  };
}

async function collectCaseExternalExtras(browser, opts) {
  const out = {};
  const { chromeRun, typoRun } = opts;
  const chromeRois = chromeRun?.pageProbe?.screenshotRois || null;
  const typoRois = typoRun?.pageProbe?.screenshotRois || null;
  out.arms = {
    chrome: {
      screenshotRois: chromeRois,
      pageProbe: { __typoraExternalProbeResult: chromeRun?.pageProbe?.externalProbeCalls?.[0] ?? undefined },
      glCounts: chromeRun?.glCounts || null,
    },
    typora: {
      screenshotRois: typoRois,
      pageProbe: { __typoraExternalProbeResult: typoRun?.pageProbe?.externalProbeCalls?.[0] ?? undefined },
      glCounts: typoRun?.glCounts || null,
    },
  };
  if (chromeRun?.screenshotPng && typoRun?.screenshotPng) {
    out.pixelDiff = pixelDiffBuffers(chromeRun.screenshotPng, typoRun.screenshotPng);
  }

  if (chromeRois || typoRois) {
    out.screenshotComparison = {
      chromeShadowDarkPixels: chromeRois?.shadowRoi?.darkPixelCount ?? null,
      typoShadowDarkPixels: typoRois?.shadowRoi?.darkPixelCount ?? null,
      chromeShadowHasShadow: chromeRois?.shadowRoi ? chromeRois.shadowRoi.darkPixelCount > 0 : null,
      typoShadowHasShadow: typoRois?.shadowRoi ? typoRois.shadowRoi.darkPixelCount > 0 : null,
      chromeBlurEdgeNonWhite: chromeRois?.blurEdgeRoi?.nonWhitePixelCount ?? null,
      typoBlurEdgeNonWhite: typoRois?.blurEdgeRoi?.nonWhitePixelCount ?? null,
    };
    out.customChecks = out.customChecks || [];
    if (chromeRois?.shadowRoi && typoRois?.shadowRoi) {
      out.customChecks.push({
        id: 'external-shadow-roi-dark-pixels',
        label: '截图投影 ROI 暗像素（外部探针，不计页内 pass）',
        chrome: chromeRois.shadowRoi.darkPixelCount,
        typo: typoRois.shadowRoi.darkPixelCount,
        matched: (chromeRois.shadowRoi.darkPixelCount > 0) === (typoRois.shadowRoi.darkPixelCount > 0),
      });
    }
  }

  const fontFileA = opts.fontPath && fs.existsSync(opts.fontPath) ? opts.fontPath : '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf';
  const fontFileB = ['/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf', '/usr/share/fonts/truetype/freefont/FreeSerifBold.ttf', '/usr/share/fonts/truetype/liberation/LiberationSerif-Bold.ttf']
    .find((p) => fs.existsSync(p)) || fontFileA;

  const runSidecarOnce = async () => {
    const context = await browser.newContext({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
    try {
      const page = await context.newPage();
      await page.route('**/m33-sidecar.js', (route) => route.fulfill({ path: opts.sidecarOut, contentType: 'text/javascript; charset=utf-8' }));
      if (fs.existsSync(fontFileA)) {
        await page.route('**/m33-font-a.ttf', (route) => route.fulfill({ path: fontFileA, contentType: 'font/ttf' }));
      }
      if (fs.existsSync(fontFileB)) {
        await page.route('**/m33-font-b.ttf', (route) => route.fulfill({ path: fontFileB, contentType: 'font/ttf' }));
      }
      await page.goto(`${opts.baseUrl}/__m33_sidecar_host.html`, { waitUntil: 'load' });
      await page.addScriptTag({ url: '/m33-sidecar.js' });
      const res = await page.evaluate(async (cfg) => {
        if (typeof window.__runEngineProbes !== 'function') return { error: 'sidecar script did not define __runEngineProbes' };
        return await window.__runEngineProbes(cfg);
      }, {
        wasmUrl: opts.wasmUrl,
        instrumentedModuleUrl: opts.instrumentedModuleUrl || '',
        fontUrlA: fs.existsSync(fontFileA) ? '/m33-font-a.ttf' : '',
        fontUrlB: fs.existsSync(fontFileB) ? '/m33-font-b.ttf' : '',
      });
      await page.close();
      return res;
    } catch (e) {
      return { error: String(e && e.message || e) };
    } finally {
      await context.close().catch(() => {});
    }
  };
  out.sidecarNote = '引擎模块级旁证探针（parseCssFilterChain / styleFor / styleSignature / createGlyphAtlas / createWasmKernel+真实 wasm 的 TemplateCache 与多次文本 tick），只读取引擎行为不写引擎文件。';
  out.sidecarChrome = await runSidecarOnce();
  out.sidecarTypora = await runSidecarOnce();
  const sc = out.sidecarTypora || {};
  if (sc && !sc.error) {
    out.arms.typora.sidecar = {
      filterChain: sc.filterChain, layoutKeys: sc.layoutKeys, fontAtlas: sc.fontAtlas,
      templateStats: sc.templateStats, deckOps8Instrumented: sc.deckOps8Instrumented,
    };
    out.filterChainSummary = sc.filterChain || null;
    out.layoutKeysSummary = sc.layoutKeys || null;
    out.fontAtlasSummary = sc.fontAtlas || null;
    out.templateStatsSummary = sc.templateStats || null;
    if (sc.deckOps8Instrumented && !sc.deckOps8Instrumented.error) out.deckOpsSummary = sc.deckOps8Instrumented;
  }

  const cdpDiffs = [];
  if (chromeRun?.cdpExternal && typoRun?.cdpExternal) {
    const c = chromeRun.cdpExternal.hits || {};
    const t = typoRun.cdpExternal.hits || {};
    cdpDiffs.push({ key: 'CDP 真实触摸 pointerdown 的 pointerType 集合', chrome: [...new Set((c.pointerDownEvents || []).map((e) => e.pointerType))], typo: [...new Set((t.pointerDownEvents || []).map((e) => e.pointerType))] });
    cdpDiffs.push({ key: 'CDP 多指触摸出现的不同 pointerId 数量', chrome: new Set((c.pointerDownEvents || []).map((e) => e.pointerId).filter((x) => x != null)).size, typo: new Set((t.pointerDownEvents || []).map((e) => e.pointerId).filter((x) => x != null)).size });
    cdpDiffs.push({ key: 'CDP 真实右键 contextmenu 触发次数', chrome: c.contextmenuCount || 0, typo: t.contextmenuCount || 0 });
  }
  if (cdpDiffs.length) {
    out.cdpComparison = cdpDiffs;
    out.customChecks = out.customChecks || [];
    for (const d of cdpDiffs) {
      out.customChecks.push({
        id: 'cdp-' + d.key, label: d.key, chrome: d.chrome, typo: d.typo,
        matched: JSON.stringify(d.chrome) === JSON.stringify(d.typo),
      });
    }
  }
  if (chromeRun?.externalAttributeProbe || typoRun?.externalAttributeProbe) {
    out.attributeExternalComparison = {
      chrome: chromeRun?.externalAttributeProbe || null,
      typo: typoRun?.externalAttributeProbe || null,
    };
    const cLay = chromeRun?.externalCdpLayoutCounts;
    const tLay = typoRun?.externalCdpLayoutCounts;
    if (cLay || tLay) {
      out.cdpLayoutCountComparison = { chrome: cLay || null, typo: tLay || null };
      out.customChecks = out.customChecks || [];
      out.customChecks.push({
        id: 'cdp-layoutcount-same-value-aria', label: '20 次同值 aria-pressed 连写引起的 LayoutCount 增量（CDP Performance 域）',
        chrome: cLay?.sameValueAriaLayoutDelta ?? null, typo: tLay?.sameValueAriaLayoutDelta ?? null,
        matched: (cLay?.sameValueAriaLayoutDelta ?? null) === (tLay?.sameValueAriaLayoutDelta ?? null),
      });
    }
  }
  if (chromeRun?.pageSpecificCdp || typoRun?.pageSpecificCdp) {
    out.case04CdpInputComparison = {
      chrome: chromeRun?.pageSpecificCdp || null,
      typo: typoRun?.pageSpecificCdp || null,
    };
    const c = chromeRun?.pageSpecificCdp || {};
    const t = typoRun?.pageSpecificCdp || {};
    out.customChecks = out.customChecks || [];
    const cmC = c.contextMenuProbe?.count ?? null;
    const cmT = t.contextMenuProbe?.count ?? null;
    out.customChecks.push({ id: 'cdp-case04-real-right-click', label: 'CDP 真实右键点击 #live-ctx-pad 触发 shim contextmenu 次数', chrome: cmC, typo: cmT, matched: cmC === cmT });
    const maC = c.touchProbe?.maxActive ?? null;
    const maT = t.touchProbe?.maxActive ?? null;
    out.customChecks.push({ id: 'cdp-case04-multitouch-max-active', label: 'CDP 双指同时按下期间活跃 pointerId 最大并存数', chrome: maC, typo: maT, matched: maC === maT });
    const ptC = [...new Set((c.touchProbe?.events || []).map((e) => e.pointerType))];
    const ptT = [...new Set((t.touchProbe?.events || []).map((e) => e.pointerType))];
    out.customChecks.push({ id: 'cdp-case04-touch-pointertype', label: 'CDP 触摸输入在 #live-touch-pad 上产生的 pointerType 集合', chrome: ptC, typo: ptT, matched: JSON.stringify(ptC) === JSON.stringify(ptT) });
    const icC = c.inertClickProbe?.bgClicks ?? null;
    const icT = t.inertClickProbe?.bgClicks ?? null;
    out.customChecks.push({ id: 'cdp-case04-inert-click-blocked', label: 'inert 容器内 #inert-bg-btn 中心坐标点击触发的 bgClicks', chrome: icC, typo: icT, matched: icC === icT });
  }
  if (chromeRun?.case07External || typoRun?.case07External) {
    out.case07ExternalComparison = { chrome: chromeRun?.case07External || null, typo: typoRun?.case07External || null };
    const cLay7 = chromeRun?.externalCdpLayoutCounts;
    const tLay7 = typoRun?.externalCdpLayoutCounts;
    if (cLay7 || tLay7) {
      out.cdpZIndexLayoutCountComparison = { chrome: cLay7 || null, typo: tLay7 || null };
      out.customChecks = out.customChecks || [];
      out.customChecks.push({
        id: 'cdp-layoutcount-zindex', label: '12 次切换 style.zIndex 引起的 CDP LayoutCount 增量',
        chrome: cLay7?.zToggleLayoutDelta ?? cLay7?.layoutCountDelta ?? null,
        typo: tLay7?.zToggleLayoutDelta ?? tLay7?.layoutCountDelta ?? null,
        matched: JSON.stringify(cLay7?.zToggleLayoutDelta ?? cLay7?.layoutCountDelta) === JSON.stringify(tLay7?.zToggleLayoutDelta ?? tLay7?.layoutCountDelta),
      });
    }
    const c = chromeRun?.case07External || {};
    const t = typoRun?.case07External || {};
    if (c.zToggleLayoutDelta != null && t.zToggleLayoutDelta != null) {
      out.customChecks = out.customChecks || [];
      out.customChecks.push({ id: 'case07-zindex-toggle-layout-delta', label: '12 次切换 style.zIndex 后稳态 layout 次数增量', chrome: c.zToggleLayoutDelta, typo: t.zToggleLayoutDelta, matched: c.zToggleLayoutDelta === t.zToggleLayoutDelta });
    }
  }
  const roiNamed = (rois) => {
    if (!rois || !Array.isArray(rois.namedRois)) return {};
    const outR = {};
    for (const item of rois.namedRois) outR[item.name] = item.stats;
    return outR;
  };
  const nrC = roiNamed(chromeRois);
  const nrT = roiNamed(typoRois);
  if (nrC.opacityGroupCenter || nrT.opacityGroupCenter) {
    out.opacityGroupPixelComparison = {
      chromeMeanRgb: nrC.opacityGroupCenter?.meanRgb || null,
      typoMeanRgb: nrT.opacityGroupCenter?.meanRgb || null,
      chromeRoi: nrC.opacityGroupCenter || null,
      typoRoi: nrT.opacityGroupCenter || null,
    };
  }
  return out;
}

async function measurePixelInPage(page, point) {
  const buf = await page.screenshot({ type: 'png' });
  const png = decodePng(buf);
  const x = Math.max(0, Math.min(png.width - 1, Math.round(point.x)));
  const y = Math.max(0, Math.min(png.height - 1, Math.round(point.y)));
  const i = (y * png.width + x) * 4;
  return [png.pixels[i], png.pixels[i + 1], png.pixels[i + 2], png.pixels[i + 3]];
}

export async function runIndependentExternalForCase(browser, groupNum, urls, config, caseOutDir) {
  const out = { groupNum, method: 'independent-fixed-scenarios-in-fresh-contexts' };
  if (!groupNum || groupNum < 1 || groupNum > 8) return out;
  const groupRun = async (armName, url) => {
    const context = await browser.newContext({ viewport: config.viewport, deviceScaleFactor: 1, hasTouch: true });
    const res = { arm: armName, probes: [], extra: {} };
    try {
      const page = await context.newPage();
      await page.addInitScript({ content: GL_INIT_SCRIPT });
      await page.goto(url, { waitUntil: 'load', timeout: config.timeoutMs });
      if (armName === 'typora') {
        await page.waitForFunction(() => !!(globalThis.__typora && globalThis.__typora.lastFrame), null, { timeout: 15000 });
        await page.evaluate(() => new Promise((r) => setTimeout(r, 250)));
      } else {
        await page.waitForTimeout(200);
      }

      res.probes = await page.evaluate(probeMod.runIndependentDomProbes, groupNum);

      if (groupNum === 4) {
        const st = await page.evaluate(probeMod.readDeferredA4State);
        if (st && st.rect && st.rect.width > 0) {
          await page.mouse.click(st.rect.x + st.rect.width / 2, st.rect.y + st.rect.height / 2);
          await page.waitForTimeout(60);
          const st2 = await page.evaluate(probeMod.readDeferredA4State);
          st.bgClicksAfterCdp = st2.bgClicksAfterCdp;
        }
        res.probes.push({
          id: 'a4-inert-coordinate-click-blocked',
          claim: '带 inert 的背景按钮中心坐标真实鼠标点击被拦截（bgClicks 增量为 0）',
          expected: 0, actual: st.bgClicksAfterCdp ?? -1, pass: st.bgClicksAfterCdp === 0,
          detail: JSON.stringify(st),
        });
        res.probes.push({
          id: 'a4-inert-focus-blocked',
          claim: '带 inert 的背景按钮 focus() 不应聚焦到该按钮',
          expected: true, actual: !!st.focusBlocked, pass: !!st.focusBlocked,
          detail: JSON.stringify(st),
        });
        await page.evaluate(probeMod.finalizeA4CleanupInBrowser).catch(() => {});
      }

      if (groupNum === 2) {
        await page.evaluate(() => {
          const app = globalThis.__typora || null;
          const doc = app && app.dom && app.dom.document ? app.dom.document : document;
          const stage = doc.createElement('div');
          stage.style.position = 'absolute';
          stage.style.left = '0px'; stage.style.top = '0px';
          stage.style.width = '360px'; stage.style.height = '150px';
          stage.style.backgroundColor = '#ffffff';
          const mk = (left, bg, extraProps) => {
            const d = doc.createElement('div');
            d.style.position = 'absolute';
            d.style.left = left + 'px'; d.style.top = '20px';
            d.style.width = '60px'; d.style.height = '40px';
            d.style.backgroundColor = bg;
            d.style.borderRadius = '12px';
            for (const [k, v] of Object.entries(extraProps)) d.style[k] = v;
            stage.appendChild(d);
            return d;
          };
          mk(20, '#ff0000', { filter: 'drop-shadow(0 12px 4px rgba(0, 0, 0, 0.95))' });
          mk(150, '#0000ff', { filter: 'blur(8px)' });
          mk(280, '#00cc00', {});
          const parent = doc.body || doc.documentElement;
          parent.appendChild(stage);
          if (app && app.root && stage !== app.root) {
            try { app.root.appendChild(stage); } catch {}
          }
          if (app && app.refresh) app.refresh();
        });
        await page.waitForTimeout(500);
        for (let i = 0; i < 4; i += 1) {
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        }
        await page.waitForTimeout(200);
        const buf = await page.screenshot({ type: 'png' });
        const png = decodePng(buf);
        const geo = { isTypora: armName === 'typora', fixedScreenCoordinates: true };
        const shadowBand = { x: 28, y: 63, width: 44, height: 12 };
        const blurBand = { x: 206, y: 28, width: 16, height: 24 };
        const shStats = sampleRegion(png, shadowBand);
        const blStats = sampleRegion(png, blurBand);
        res.extra.filterPixels = {
          geometry: geo, shadowBandRoi: shadowBand, shadowBandStats: shStats,
          blurEdgeBandRoi: blurBand, blurEdgeBandStats: blStats,
        };
        res.probes.push({
          id: 'ext-filter-dropshadow-white-bg-shadow-pixels',
          claim: '纯白底上红色圆角块 drop-shadow(0 12px 4px rgba(0,0,0,0.95)) 投影区出现显著暗像素（meanLuma < 180）',
          expected: true,
          actual: shStats.darkPixelCount > 100 && shStats.minLuma < 150,
          pass: shStats.darkPixelCount > 100 && shStats.minLuma < 150,
          detail: JSON.stringify({ roi: shadowBand, stats: shStats }),
        });
        res.probes.push({
          id: 'ext-filter-blur-edge-spreads-blue-outside-sharp-rect',
          claim: '纯白底上蓝色块 blur(8px) 使原锐利右边缘外侧出现蓝色扩散（蓝色像素占比高于纯白）',
          expected: true,
          actual: blStats.nonWhitePixelCount > 100 && blStats.meanRgb[2] > blStats.meanRgb[0] + 20,
          pass: blStats.nonWhitePixelCount > 100 && blStats.meanRgb[2] > blStats.meanRgb[0] + 20,
          detail: JSON.stringify({ roi: blurBand, stats: blStats }),
        });
        res.screenshot = buf;
      }

      if (groupNum === 3 || groupNum === 7) {
        res.extra.layoutDiagnostics = await page.evaluate(probeMod.collectLayoutDiagnosticsInBrowser, groupNum).catch((e) => ({ diagnosticOnly: true, error: String(e && e.message || e) }));
      }

      if (groupNum === 7) {
        const alphaGeo = await page.evaluate(probeMod.buildAlphaOpacitySceneInBrowser);
        await page.waitForTimeout(600);
        for (let i = 0; i < 4; i += 1) await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r())));
        await page.waitForTimeout(150);
        const point = alphaGeo.samplePoint || { x: 100, y: 90 };
        const centerPx = await measurePixelInPage(page, point);
        const spng = decodePng(await page.screenshot({ type: 'png' }));
        let avg = [0, 0, 0], cnt = 0;
        for (let y = point.y - 8; y <= point.y + 8; y += 1) {
          for (let x = point.x - 8; x <= point.x + 8; x += 1) {
            const xi = Math.max(0, Math.min(spng.width - 1, x));
            const yi = Math.max(0, Math.min(spng.height - 1, y));
            const idx = (yi * spng.width + xi) * 4;
            avg[0] += spng.pixels[idx]; avg[1] += spng.pixels[idx + 1]; avg[2] += spng.pixels[idx + 2];
            cnt += 1;
          }
        }
        avg = avg.map((v) => Math.round((v / Math.max(1, cnt)) * 10) / 10);
        res.extra.alphaGroupPixel = { centerPx, mean17x17AroundCenter: avg, geometry: alphaGeo };
        res.alphaScreenshot = await page.screenshot({ type: 'png' });
        await page.evaluate(probeMod.stopAlphaSceneInBrowser).catch(() => {});
        await page.waitForTimeout(150);

        // A7.3 isolated live opacity group (separated by backdrop-filter sentinels so its run has <4 items)
        await page.evaluate(() => {
          const app = globalThis.__typora || null;
          const doc = app && app.dom && app.dom.document ? app.dom.document : document;
          const mk = (styleObj, parent) => {
            const el = doc.createElement('div');
            for (const [k, v] of Object.entries(styleObj)) el.style[k] = v;
            if (parent) parent.appendChild(el);
            return el;
          };
          const stage = mk({ position: 'absolute', left: '0px', top: '0px', width: '300px', height: '300px', backgroundColor: 'rgb(32,64,96)' }, doc.body || doc.documentElement);
          mk({ position: 'absolute', left: '0px', top: '0px', width: '10px', height: '10px', backdropFilter: 'blur(2px)' }, stage);
          const wrap = mk({ position: 'absolute', left: '40px', top: '30px', width: '120px', height: '120px', opacity: '0.5' }, stage);
          mk({ position: 'absolute', left: '0px', top: '0px', width: '120px', height: '120px', backgroundColor: 'rgba(255, 0, 0, 0.8)' }, wrap);
          mk({ position: 'absolute', left: '0px', top: '20px', width: '10px', height: '10px', backdropFilter: 'blur(2px)' }, stage);
          if (app && app.root) { try { app.root.appendChild(stage); } catch {} }
          if (app && app.refresh) app.refresh();
          globalThis.__m33IsolatedAlphaStage = stage;
        });
        await page.waitForTimeout(1200);
        for (let i = 0; i < 6; i += 1) await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r())));
        await page.waitForTimeout(300);
        const ibuf = await page.screenshot({ type: 'png' });
        const ipng = decodePng(ibuf);
        const samples = [[100, 90], [60, 50], [140, 130]].map(([x, y]) => {
          const i = (y * ipng.width + x) * 4;
          return [ipng.pixels[i], ipng.pixels[i + 1], ipng.pixels[i + 2]];
        });
        res.extra.isolatedLiveAlphaPixel = { points: [[100, 90], [60, 50], [140, 130]], samples };
        res.isolatedAlphaScreenshot = ibuf;
        const meanSample = samples[0];
        res.probes.push({
          id: 'a7-isolated-live-opacity-group-alpha-pixel',
          claim: '隔离到非 beginLayer（live drawItem，<4 item 段）路径的 opacity:0.5 组内 rgba(255,0,0,0.8) 方块中心像素 ≈ rgb(121,38,58)（容差 ±4）',
          expected: true,
          actual: Math.abs(meanSample[0] - 121) <= 4 && Math.abs(meanSample[1] - 38) <= 4 && Math.abs(meanSample[2] - 58) <= 4,
          pass: Math.abs(meanSample[0] - 121) <= 4 && Math.abs(meanSample[1] - 38) <= 4 && Math.abs(meanSample[2] - 58) <= 4,
          detail: `samples=${JSON.stringify(samples)}`,
        });
        await page.evaluate(() => {
          const st = globalThis.__m33IsolatedAlphaStage;
          if (st) { try { if (st.parentNode && st.parentNode.removeChild) st.parentNode.removeChild(st); else if (st.remove) st.remove(); } catch {} }
        }).catch(() => {});
        await page.waitForTimeout(150);

        await page.evaluate(probeMod.installRendererRunSpyInBrowser);
        const marginGeo = await page.evaluate(probeMod.buildRunMarginSceneInBrowser);
        await page.waitForTimeout(400);
        for (let i = 0; i < 5; i += 1) await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r())));
        const beforeRebuild = await page.evaluate(probeMod.readRunSpyAndGlInBrowser);
        for (let k = 1; k <= 2; k += 1) {
          await page.evaluate(probeMod.triggerRunRebuildInBrowser, k);
          await page.waitForTimeout(250);
          for (let i = 0; i < 3; i += 1) await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r())));
        }
        const afterRebuild = await page.evaluate(probeMod.readRunSpyAndGlInBrowser);
        res.extra.buildRunRunSpy = { marginGeo, beforeRebuild, afterRebuild };
        res.marginScreenshot = await page.screenshot({ type: 'png' });
      }
    } catch (e) {
      res.error = String(e && e.stack || e);
    } finally {
      await context.close().catch(() => {});
    }
    return res;
  };

  if (urls.chrome) out.chrome = await groupRun('chrome', urls.chrome);
  if (urls.typora) out.typora = await groupRun('typora', urls.typora);

  const aggregated = aggregateIndependentProbes(out);
  out.comparison = aggregated.comparison;
  out.summary = aggregated.summary;

  out.savedImages = [];
  for (const arm of ['chrome', 'typora']) {
    if (out[arm]?.screenshot) {
      const f = path.join(caseOutDir, `group-${String(groupNum).padStart(2, '0')}-external-filter-${arm}.png`);
      fs.writeFileSync(f, out[arm].screenshot);
      out.savedImages.push(path.basename(f));
    }
    for (const key of ['alphaScreenshot', 'isolatedAlphaScreenshot', 'marginScreenshot']) {
      if (out[arm]?.[key]) {
        const suffix = key === 'alphaScreenshot' ? 'alpha-group' : (key === 'isolatedAlphaScreenshot' ? 'alpha-group-live' : 'boxshadow-margin');
        const f = path.join(caseOutDir, `group-${String(groupNum).padStart(2, '0')}-external-${suffix}-${arm}.png`);
        fs.writeFileSync(f, out[arm][key]);
        out.savedImages.push(path.basename(f));
      }
    }
    if (out[arm]) {
      delete out[arm].screenshot;
      delete out[arm].alphaScreenshot;
      delete out[arm].isolatedAlphaScreenshot;
      delete out[arm].marginScreenshot;
    }
  }
  out.errors = { chrome: out.chrome?.error || null, typo: out.typo?.error || null };
  recomputeIndependentForExistingRow({ groupCode: 'A' + groupNum, independentProbes: out, external: {} });
  return out;
}

export function aggregateIndependentProbes(out) {
  const cProbes = (out.chrome?.probes || []).filter((p) => p && p.diagnosticOnly !== true);
  const tProbes = (out.typora?.probes || []).filter((p) => p && p.diagnosticOnly !== true);
  const cMap = new Map(cProbes.map((p) => [p.id, p]));
  const tMap = new Map(tProbes.map((p) => [p.id, p]));
  const ids = [];
  const seen = new Set();
  for (const p of cProbes) if (!seen.has(p.id)) { seen.add(p.id); ids.push(p.id); }
  for (const p of tProbes) if (!seen.has(p.id)) { seen.add(p.id); ids.push(p.id); }
  const comparison = ids.map((id) => {
    const c = cMap.get(id);
    const t = tMap.get(id);
    const chromePass = !!(c && c.pass === true);
    const typoPass = !!(t && t.pass === true);
    const divergenceConfirmed = chromePass && !typoPass && !!t;
    const fixtureInvalidOrBothDiff = !chromePass;
    const status = !c || !t ? 'partial-missing-probe'
      : divergenceConfirmed ? 'confirmed-divergence'
        : chromePass && typoPass ? 'both-pass'
          : fixtureInvalidOrBothDiff ? 'fixture-invalid-or-both-failed' : 'other';
    return {
      id, claim: c?.claim || t?.claim || '',
      chromeNative: c ? { pass: chromePass, actual: c.actual === undefined ? null : c.actual, expected: c.expected === undefined ? null : c.expected } : { pass: false, missing: true },
      typora: t ? { pass: typoPass, actual: t.actual === undefined ? null : t.actual, expected: t.expected === undefined ? null : t.expected } : { pass: false, missing: true },
      divergenceConfirmed, confirmedDivergence: divergenceConfirmed, fixtureInvalidOrBothDiff,
      bothDiff: !chromePass && !typoPass && !!c && !!t && JSON.stringify(c?.actual) !== JSON.stringify(t?.actual),
      status,
      notes: divergenceConfirmed
        ? ['外部独立场景实测：Chrome 通过、typora 失败（铁证）']
        : (!c || !t ? ['探针只在单侧产出（另一侧缺失），只是未测，不能算确认分歧或 typora 缺陷']
          : (fixtureInvalidOrBothDiff ? ['Chrome 原生也未通过：夹具预期可能有误或 Chrome 行为差异，不能算 typora bug'] : [])),
    };
  });
  const summary = {
    total: comparison.length,
    confirmed: comparison.filter((c) => c.divergenceConfirmed).length,
    hasPixelDivergenceEvidence: !!(out.chrome?.extra?.filterPixels && out.typora?.extra?.filterPixels
      ? (out.chrome.extra.filterPixels.shadowBandStats.darkPixelCount > 100 && out.typora.extra.filterPixels.shadowBandStats.darkPixelCount === 0)
      : false),
    fixtureInvalidOrBothDiff: comparison.filter((c) => c.fixtureInvalidOrBothDiff).length,
    chromePassed: comparison.filter((c) => c.chromeNative.pass === true).length,
    chromeTotal: comparison.length,
    typoPassed: comparison.filter((c) => c.typora.pass === true).length,
    typoTotal: comparison.length,
    diagnosticsOnlyExcludedCount: (out.diagnosticsOnly?.items || []).length,
  };
  return { comparison, summary };
}

export function buildDiagnosticsOnlyBlock(groupCode, diagC, diagT, external = {}) {
  if (groupCode !== 'A3' && groupCode !== 'A7') {
    return { note: '内部布局计数诊断（非对拍项）', items: [] };
  }
  const isA3 = groupCode === 'A3';
  const id = isA3 ? 'a3-same-value-attr-no-layout' : 'a7-zindex-style-layout-dirty';
  const scenario = isA3 ? '同值 aria-pressed 连写 10 次' : '连续 12 次修改 style.zIndex';
  const cdpSource = isA3 ? external.cdpLayoutCountComparison : external.cdpZIndexLayoutCountComparison;
  const cdpDelta = {
    chrome: cdpSource?.chrome?.layoutCountDelta ?? null,
    typo: cdpSource?.typo?.layoutCountDelta ?? null,
  };
  const typAppStats = diagT?.appStatsLayouts ?? null;
  const item = {
    id, claim: scenario + ' 的内部布局计数观察（非同一测量口径）', scenario,
    diagnosticOnly: true, comparable: false,
    pass: null, divergenceConfirmed: false, confirmedDivergence: false,
    chrome: { appStatsLayouts: diagC?.appStatsLayouts ?? null, cdpLayoutCountDelta: cdpDelta.chrome },
    typora: { appStatsLayouts: typAppStats, cdpLayoutCountDelta: cdpDelta.typo },
    cdpLayoutCountDelta: cdpDelta,
    note: 'Chrome 原生没有 typora 内部 __typora.app.stats.layouts，Chrome 内部计数一律记 null（绝不硬编码为 0）；typora app.stats.layouts 与 Blink CDP LayoutCount 量纲不同，不做同口径 pass 断言、不计入 confirmed。',
  };
  return {
    note: '内部布局计数诊断：Chrome 原生没有 __typora.app.stats.layouts，Chrome 侧一律为 null（不硬编码 0），与 typora 内部布局计数不具同一测量口径，因此不做 pass 断言、不计入 confirmed。',
    items: [item],
  };
}

export function recomputeIndependentForExistingRow(row) {
  const ind = row.independentProbes;
  if (!ind || !Array.isArray(ind.comparison)) return row;
  const isLegacyNonComparable = (p) => !p || p.diagnosticOnly === true || p.id === 'a3-same-value-attr-no-layout' || p.id === 'a7-zindex-style-layout-dirty';
  const cProbes = (ind.chrome?.probes || []).filter((p) => !isLegacyNonComparable(p));
  const tProbes = (ind.typo?.probes || ind.typora?.probes || []).filter((p) => !isLegacyNonComparable(p));
  if (ind.chrome) ind.chrome.probes = cProbes;
  if (ind.typo) ind.typo.probes = tProbes;
  if (ind.typora) ind.typora.probes = tProbes;

  const ids = [];
  const seen = new Set();
  for (const p of cProbes) if (!seen.has(p.id)) { seen.add(p.id); ids.push(p.id); }
  for (const p of tProbes) if (!seen.has(p.id)) { seen.add(p.id); ids.push(p.id); }
  const cMap = new Map(cProbes.map((p) => [p.id, p]));
  const tMap = new Map(tProbes.map((p) => [p.id, p]));

  ind.comparison = ids.map((id) => {
    const c = cMap.get(id);
    const ty = tMap.get(id);
    const chromePass = !!(c && c.pass === true);
    const typoPass = !!(ty && ty.pass === true);
    const divergenceConfirmed = chromePass && !typoPass && !!ty;
    const fixtureInvalidOrBothDiff = !chromePass;
    const status = !c || !ty ? 'partial-missing-probe'
      : divergenceConfirmed ? 'confirmed-divergence'
        : chromePass && typoPass ? 'both-pass'
          : fixtureInvalidOrBothDiff ? 'fixture-invalid-or-both-failed' : 'other';
    return {
      id, claim: c?.claim || ty?.claim || '',
      chromeNative: c ? { pass: chromePass, actual: c.actual === undefined ? null : c.actual, expected: c.expected === undefined ? null : c.expected } : { pass: false, missing: true },
      typora: ty ? { pass: typoPass, actual: ty.actual === undefined ? null : ty.actual, expected: ty.expected === undefined ? null : ty.expected } : { pass: false, missing: true },
      divergenceConfirmed, confirmedDivergence: divergenceConfirmed, fixtureInvalidOrBothDiff,
      bothDiff: !chromePass && !typoPass && !!c && !!ty && JSON.stringify(c?.actual) !== JSON.stringify(ty?.actual),
      status,
      notes: divergenceConfirmed
        ? ['外部独立场景实测：Chrome 通过、typora 失败（铁证）']
        : (!c || !ty ? ['探针只在单侧产出（另一侧缺失），只是未测，不能算确认分歧或 typora 缺陷']
          : (fixtureInvalidOrBothDiff ? ['Chrome 原生也未通过：夹具预期可能有误或 Chrome 行为差异，不能算 typora bug'] : [])),
    };
  });

  const diagC = ind.chrome?.extra?.layoutDiagnostics || null;
  const diagT = ind.typora?.extra?.layoutDiagnostics || ind.typo?.extra?.layoutDiagnostics || null;
  ind.diagnosticsOnly = buildDiagnosticsOnlyBlock(row.groupCode, diagC, diagT, row.external || {});

  ind.summary = {
    total: ind.comparison.length,
    confirmed: ind.comparison.filter((c) => c.divergenceConfirmed).length,
    hasPixelDivergenceEvidence: !!(ind.summary?.hasPixelDivergenceEvidence ?? false),
    fixtureInvalidOrBothDiff: ind.comparison.filter((c) => c.fixtureInvalidOrBothDiff).length,
    chromePassed: ind.comparison.filter((c) => c.chromeNative.pass === true).length,
    chromeTotal: ind.comparison.length,
    typoPassed: ind.comparison.filter((c) => c.typora.pass === true).length,
    typoTotal: ind.comparison.length,
    diagnosticsOnlyExcludedCount: ind.diagnosticsOnly.items.length,
  };
  return row;
}

export function computeExternalEvidenceConfirmsDivergence({ pageConfirmedCount, pageVerdict, independent, external }) {
  const indConfirmed = independent?.summary?.confirmed || 0;
  return !!(
    (pageConfirmedCount === 0 && pageVerdict !== 'inconclusive-run-error') && (
      indConfirmed > 0 ||
      (external?.screenshotComparison && external.screenshotComparison.chromeShadowHasShadow === true && external.screenshotComparison.typoShadowHasShadow === false) ||
      (external?.opacityGroupPixelComparison && isColorDivergent(external.opacityGroupPixelComparison)) ||
      (external?.deckOpsSummary && external.deckOpsSummary.fastPathNonNullReturns === 0 && external.deckOpsSummary.templateReadyCalls > 0)
    )
  );
}

export function buildShimCrosscheckPayload(resultsPayload) {
  return {
    mode: resultsPayload.meta?.typoraMethod || 'shim-inject',
    generatedAt: resultsPayload.generatedAt,
    chromiumVersion: resultsPayload.meta?.chromiumVersion || null,
    sourceCommit: resultsPayload.meta?.sourceCommit || null,
    summary: resultsPayload.summary,
    cases: (resultsPayload.cases || []).map((c) => ({
      caseDir: c.caseDir, groupCode: c.groupCode,
      chromeSummary: c.chromeSummary, typoSummary: c.typoSummary,
      counts: c.counts, verdict: c.verdict,
      checks: (c.checks || []).map((ch) => ({
        id: ch.id, chromeNative: ch.chromeNative, typora: ch.typora, divergenceConfirmed: ch.divergenceConfirmed,
      })),
    })),
  };
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirect) {
  const argv = process.argv.slice(2).filter((a) => a !== '--remote-run');
  runRemoteSuite(parseArgs(argv))
    .then((out) => {
      console.log('[M33] DONE summary=' + JSON.stringify(out.summary));
    })
    .catch((e) => {
      console.error('[M33] FATAL', e && e.stack || e);
      process.exitCode = 1;
    });
}
