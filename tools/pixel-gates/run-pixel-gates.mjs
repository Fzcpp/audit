#!/usr/bin/env node
// M47 pixel-gates runner: official vsChrome + internal irVsOld for the batch prototype.
//
// Usage (run on Tencent Cloud via audit-with-browser-lock; NEVER run Chrome on Windows host):
//   PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright \
//   NODE_PATH=/opt/audit-runner-tools/node_modules \
//   /usr/local/bin/audit-with-browser-lock /usr/local/bin/node run-pixel-gates.mjs \
//     --out <dir> --typora-root <typoRoot> --audit-root <auditDir> [--samples N]
//
// Local invocation (not used in M47 verification on Windows) also supports --typora-root and
// AUDIT_NODE_MODULES_DIR to resolve playwright/pngjs/pixelmatch.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  OFFICIAL_GATE_THRESHOLDS,
  computeOfficialVsChrome,
  computeIrVsOld,
  computeM21LegacyRawMetrics,
  attributeDiffByRegions,
  buildDiffHighlightPng,
  compareBoxes,
} from './metrics.mjs';

const DIFF_REGIONS = Object.freeze({
  panelInterior: Object.freeze({ x0: 24, y0: 24, x1: 366, y1: 120 }),
  card0Interior: Object.freeze({ x0: 22, y0: 156, x1: 118, y1: 292 }),
  card1Interior: Object.freeze({ x0: 147, y0: 156, x1: 243, y1: 292 }),
  card2Interior: Object.freeze({ x0: 272, y0: 156, x1: 368, y1: 292 }),
  pillBInterior: Object.freeze({ x0: 176, y0: 324, x1: 260, y1: 346 }),
  clipContainers: Object.freeze({ x0: 16, y0: 410, x1: 206, y1: 580 }),
  backgroundBelow600: Object.freeze({ x0: 0, y0: 600, x1: 390, y1: 844 }),
});
import { SLOT_DOM_SELECTOR } from '../../prototypes/pixel-gates/scene-items.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function parseArgs(argv = process.argv.slice(2)) {
  const out = {
    out: path.resolve(__dirname, '..', '..', 'reports', 'pixel-gates'),
    typoraRoot: process.env.AUDIT_TYPORA_ROOT || '',
    auditRoot: '',
    samples: 64,
    dprList: [1, 2],
    state: 'base',
    chromiumArgs: ['--enable-unsafe-swiftshader'],
    executablePath: process.env.CHROME || '',
    help: false,
  };
  let cursor = 0;
  const takeValue = (flag) => {
    const value = argv[cursor + 1];
    if (value === undefined) throw new Error(`${flag} requires a value`);
    cursor += 1;
    return value;
  };
  const parseSamples = (raw) => {
    if (!/^\d+$/.test(String(raw))) throw new Error('--samples must be a non-negative integer');
    return Number.parseInt(raw, 10);
  };
  for (cursor = 0; cursor < argv.length; cursor += 1) {
    const token = argv[cursor];
    if (token === '--out') out.out = path.resolve(takeValue('--out'));
    else if (token === '--typora-root') out.typoraRoot = path.resolve(takeValue('--typora-root'));
    else if (token === '--audit-root') out.auditRoot = path.resolve(takeValue('--audit-root'));
    else if (token === '--samples') out.samples = parseSamples(takeValue('--samples'));
    else if (token === '--state') out.state = takeValue('--state');
    else if (token === '--executable-path') out.executablePath = takeValue('--executable-path');
    else if (token === '--help' || token === '-h') out.help = true;
    else throw new Error(`unknown argument: ${token}`);
  }
  if (out.state !== 'base' && out.state !== 'updated') throw new Error('--state must be base|updated');
  if (!Number.isInteger(out.samples) || out.samples < 0) throw new Error('--samples must be a non-negative integer');
  if (!out.typoraRoot) out.typoraRoot = '/d/Projects2027/lowpoly-game/typora-wt-audit';
  if (process.platform !== 'win32' && out.typoraRoot.startsWith('/d/')) {
    out.typoraRoot = out.typoraRoot.replace(/^\/d\//, '/mnt/d/');
  }
  if (!out.auditRoot) {
    out.auditRoot = path.resolve(__dirname, '..', '..');
  }
  return out;
}

function loadDependencies(typoraRoot) {
  const candidates = [
    process.env.AUDIT_NODE_MODULES_DIR ? path.join(process.env.AUDIT_NODE_MODULES_DIR, '__resolver__.js') : null,
    path.join(typoraRoot, 'package.json'),
    '/opt/audit-runner-tools/node_modules/__resolver__.js',
  ].filter(Boolean);
  let lastErr = null;
  for (const candidate of candidates) {
    try {
      const req = createRequire(candidate);
      const pw = req('playwright');
      const pngjs = req('pngjs');
      const pmMod = req('pixelmatch');
      const pixelmatch = typeof pmMod === 'function' ? pmMod : pmMod.default;
      return {
        chromium: pw.chromium,
        PNG: pngjs.PNG,
        pixelmatch,
        versions: {
          playwright: req('playwright/package.json').version,
          pngjs: req('pngjs/package.json').version,
          pixelmatch: req('pixelmatch/package.json').version,
        },
        resolvedFrom: candidate,
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`unable to resolve playwright/pngjs/pixelmatch: ${lastErr && lastErr.message}`);
}

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
});

export function safeResolveInside(root, relPath) {
  const abs = path.resolve(root, relPath);
  const normalizedRoot = path.resolve(root);
  if (abs !== normalizedRoot && !abs.startsWith(normalizedRoot + path.sep)) return null;
  return abs;
}

function resolveInsideRealRoot(root, candidate) {
  const normalizedRoot = path.resolve(root);
  let realRoot;
  try {
    realRoot = fs.realpathSync(normalizedRoot);
  } catch {
    return null;
  }
  const lexical = safeResolveInside(normalizedRoot, path.relative(normalizedRoot, candidate));
  if (!lexical) return null;
  let realCandidate;
  try {
    realCandidate = fs.realpathSync(lexical);
  } catch {
    return lexical;
  }
  if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + path.sep)) return null;
  return realCandidate;
}

export function startStaticServer({ auditRoot, typoraRoot, prototypeSubpath = '/prototypes/pixel-gates', batchSubpath = '/prototypes/batch' }) {
  const protoDir = path.join(auditRoot, prototypeSubpath.replace(/^\//, ''));
  const batchDir = path.join(auditRoot, batchSubpath.replace(/^\//, ''));
  const srcDir = path.join(typoraRoot, 'src');
  const server = http.createServer((req, res) => {
    try {
      const rawUrl = String(req.url || '/').split('?')[0];
      const url = decodeURIComponent(rawUrl);
      let file = null;
      let serveRoot = protoDir;
      if (url.startsWith('/__typora_src__/')) {
        const rel = url.slice('/__typora_src__/'.length);
        serveRoot = srcDir;
        file = safeResolveInside(srcDir, rel);
      } else if (url.startsWith('/batch/')) {
        serveRoot = batchDir;
        file = safeResolveInside(batchDir, url.slice('/batch/'.length));
      } else {
        const rel = url === '/' ? 'index.html' : url.replace(/^\/+/, '');
        file = safeResolveInside(protoDir, rel);
      }
      if (file) file = resolveInsideRealRoot(serveRoot, file);
      if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.statusCode = 404;
        res.setHeader('content-type', 'text/plain; charset=utf-8');
        res.end('not found: ' + url);
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', MIME[path.extname(file)] || 'application/octet-stream');
      res.setHeader('cache-control', 'no-store');
      res.end(fs.readFileSync(file));
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err && err.message ? err.message : err));
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function settleFrames(page, count = 4) {
  await page.evaluate((n) => new Promise((resolve) => {
    let remaining = n;
    const step = () => {
      remaining -= 1;
      if (remaining <= 0) resolve();
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }), count);
}

function writePng(PNG, filePath, width, height, data) {
  const png = new PNG({ width, height });
  png.data.set(data);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, PNG.sync.write(png, { colorType: 2 }));
  return filePath;
}

function summarizeVsChromeResult(metrics, chromeBoxResult, irBoxResult) {
  const out = {
    paint: metrics.paint,
    paintPercent: metrics.paintPercent,
    changed: metrics.changed,
    blob: metrics.blob,
    blobCount: metrics.blobCount,
    blobDelta: metrics.blobDelta,
    edgePixels: metrics.edgePixels,
    diffPixels: metrics.diffPixels,
    maxDeltaReference: metrics.maxDelta,
    nonEdgeMaxDelta: metrics.nonEdgeMaxDelta,
    rawDiffGt4Pixels: metrics.rawDiffGt4Pixels,
    rawDiffAnyPixels: metrics.rawDiffAnyPixels,
    ink: metrics.ink,
    inkMass: metrics.inkMass,
    notApplicableReason: metrics.notApplicableReason,
    passFlags: { ...metrics.passFlags },
  };
  if (chromeBoxResult) {
    out.boxVsChrome = {
      pass: chromeBoxResult.pass,
      maxBoxDelta: chromeBoxResult.maxBoxDelta,
      maxBoxDeltaAt: chromeBoxResult.maxBoxDeltaAt,
      rectDiffCount: chromeBoxResult.rectDiffCount,
      comparedCount: chromeBoxResult.comparedCount,
      onlyReference: chromeBoxResult.onlyReference,
      onlyAdapted: chromeBoxResult.onlyAdapted,
    };
    out.maxBoxDeltaVsChrome = chromeBoxResult.maxBoxDelta;
  }
  if (irBoxResult) {
    out.boxVsOld = {
      pass: irBoxResult.pass,
      maxBoxDelta: irBoxResult.maxBoxDelta,
      maxBoxDeltaAt: irBoxResult.maxBoxDeltaAt,
      rectDiffCount: irBoxResult.rectDiffCount,
      comparedCount: irBoxResult.comparedCount,
    };
    out.maxBoxDeltaVsOld = irBoxResult.maxBoxDelta;
  }
  out.pass = metrics.passFlags.pixelsAndText
    && (!chromeBoxResult || chromeBoxResult.pass)
    && (!irBoxResult || irBoxResult.pass);
  return out;
}

function summarizeIrVsOldResult(stats, boxResult) {
  return {
    deltaGt4Pixels: stats.diffGt4Pixels,
    'delta>4': stats.diffGt4Pixels,
    maxDelta: stats.maxDelta,
    diffPixels: stats.diffAnyPixels,
    diffGt2Pixels: stats.diffGt2Pixels,
    diffGt8Pixels: stats.diffGt8Pixels,
    diffGt32Pixels: stats.diffGt32Pixels,
    alphaDiffPixels: stats.alphaDiffPixels,
    paintDiffRatioGt4: stats.paintDiffRatioGt4,
    paintDiffRatioAny: stats.paintDiffRatioAny,
    meanMaxChannelDelta: stats.meanMaxChannelDelta,
    blobs: stats.blobs,
    topDiffSamples: stats.topDiffSamples,
    pass: stats.pass && (!boxResult || boxResult.pass),
    pixelPass: stats.pass,
    boxVsDom: boxResult
      ? {
          pass: boxResult.pass,
          maxBoxDelta: boxResult.maxBoxDelta,
          maxBoxDeltaAt: boxResult.maxBoxDeltaAt,
          rectDiffCount: boxResult.rectDiffCount,
          comparedCount: boxResult.comparedCount,
        }
      : null,
  };
}

export async function runPixelGates(rawArgs = process.argv.slice(2)) {
  const args = Array.isArray(rawArgs) ? parseArgs(rawArgs) : { ...rawArgs };
  const { chromium, PNG, pixelmatch, versions, resolvedFrom } = loadDependencies(args.typoraRoot);
  const outDir = path.resolve(args.out);
  fs.mkdirSync(outDir, { recursive: true });

  const server = await startStaticServer({ auditRoot: args.auditRoot, typoraRoot: args.typoraRoot });
  let browser = null;
  const startedAt = new Date().toISOString();
  const environment = {
    startedAt,
    os: `${process.platform} ${process.arch}`,
    osRelease: (await import('node:os')).release(),
    node: process.version,
    playwrightBrowsersPath: process.env.PLAYWRIGHT_BROWSERS_PATH || null,
    chromiumArgs: args.chromiumArgs,
    versions,
    resolvedFrom,
    executionHostNote: process.platform === 'linux'
      ? '腾讯云 Linux 参考环境实测（audit-tencent），不占 Windows .team 锁/槽'
      : '本地环境实测',
  };

  try {
    browser = await chromium.launch({
      headless: true,
      ...(args.executablePath ? { executablePath: args.executablePath } : {}),
      args: args.chromiumArgs,
    });
    environment.browserVersion = browser.version();

    const perDpr = {};
    for (const dpr of args.dprList) {
      const dprLabel = `dpr${dpr}`;
      const dprDir = path.join(outDir, dprLabel);
      fs.mkdirSync(dprDir, { recursive: true });
      const ctx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: dpr,
        serviceWorkers: 'block',
      });
      const pageErrors = [];
      const consoleErrors = [];
      await ctx.route('**/*', (route) => {
        const u = route.request().url();
        if (u.startsWith(server.origin) || u.startsWith('data:') || u.startsWith('blob:')) route.continue();
        else route.abort();
      });
      const page = await ctx.newPage();
      page.on('pageerror', (err) => pageErrors.push(String(err && err.message ? err.message : err)));
      page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

      // 1. Native Chrome DOM reference fixture
      await page.goto(`${server.origin}/fixture.html${args.state === 'updated' ? '?state=updated' : ''}`, { waitUntil: 'load' });
      await page.evaluate(() => document.fonts && document.fonts.ready ? document.fonts.ready : null);
      await settleFrames(page, 4);
      await sleep(50);
      await settleFrames(page, 3);
      const domBoxesRaw = await page.evaluate((selectors) => {
        const list = [];
        for (const [id, selector] of Object.entries(selectors)) {
          const el = document.querySelector(selector);
          if (!el) { list.push({ id, missing: true }); continue; }
          const r = el.getBoundingClientRect();
          list.push({ id, x: r.x, y: r.y, width: r.width, height: r.height });
        }
        list.sort((a, b) => a.id.localeCompare(b.id));
        return list;
      }, SLOT_DOM_SELECTOR);
      const missingSelectors = domBoxesRaw.filter((b) => b.missing).map((b) => b.id);
      if (missingSelectors.length) throw new Error(`fixture selectors missing: ${missingSelectors.join(', ')}`);
      const domBoxes = domBoxesRaw.map(({ id, x, y, width, height }) => ({ id, x, y, width, height }));

      const fixturePngPath = path.join(dprDir, 'chrome-fixture.png');
      await page.screenshot({ path: fixturePngPath, type: 'png', fullPage: false });
      const chromePng = PNG.sync.read(fs.readFileSync(fixturePngPath));
      const expectedDims = { width: Math.round(390 * dpr), height: Math.round(844 * dpr) };
      if (chromePng.width !== expectedDims.width || chromePng.height !== expectedDims.height) {
        throw new Error(`fixture screenshot size mismatch: ${chromePng.width}x${chromePng.height} vs ${expectedDims.width}x${expectedDims.height}`);
      }

      // Also compare native Chrome rendering vs real baseline renderer (oldPipeline vs Chrome reference metric).
      // 2. Prototype page on same browser context (same DPR / GPU backend)
      await page.goto(`${server.origin}/index.html${args.state === 'updated' ? '?state=updated' : ''}`, { waitUntil: 'load' });
      await page.waitForFunction(
        () => (window.__pixelGatesPrototype && window.__pixelGatesPrototype.ready) || Boolean(window.__pixelGatesPrototypeError),
        null,
        { timeout: 20000 },
      );
      const protoErr = await page.evaluate(() => window.__pixelGatesPrototypeError || null);
      if (protoErr) throw new Error(`prototype init failed: ${protoErr}`);
      await settleFrames(page, 4);

      const arms = ['oldPipeline', 'irOriginal', 'irAlignedTemplate'];
      const armResults = {};
      const armPngs = {};
      for (const arm of arms) {
        const renderInfo = await page.evaluate((name) => window.__pixelGatesPrototype.renderArm(name), arm);
        await settleFrames(page, 4);
        const pngPath = path.join(dprDir, `${arm}.png`);
        await page.screenshot({ path: pngPath, type: 'png', fullPage: false });
        const png = PNG.sync.read(fs.readFileSync(pngPath));
        if (png.width !== expectedDims.width || png.height !== expectedDims.height) {
          throw new Error(`${arm} screenshot size mismatch at DPR ${dpr}`);
        }
        armPngs[arm] = png;
        armResults[arm] = { renderInfo, pngPath: path.relative(outDir, pngPath).replace(/\\/g, '/') };
      }

      // Wrapper ON vs OFF non-intrusive self-check (docs/06 §5.4)
      const wrapperSelfCheck = {};
      for (const arm of ['oldPipeline', 'irOriginal', 'irAlignedTemplate']) {
        await page.evaluate((name) => window.__pixelGatesPrototype.renderArm(name, { withoutInstrumentation: true }), arm);
        await settleFrames(page, 3);
        const png = PNG.sync.read(await page.screenshot({ type: 'png', fullPage: false }));
        const cmp = computeIrVsOld(png, armPngs[arm], { maxSamples: 8 });
        wrapperSelfCheck[arm] = { deltaGt4Pixels: cmp.diffGt4Pixels, maxDelta: cmp.maxDelta, diffPixels: cmp.diffAnyPixels, pass: cmp.pass };
      }
      // Restore wrapper ON for subsequent negative control runs
      await page.evaluate(() => window.__pixelGatesPrototype.setWrapperEnabled(true));

      // Negative controls
      // (a) Pixel diff teeth: perturb one IR slot by 2px -> must produce large delta>4 count
      const negShiftInfo = await page.evaluate(() => window.__pixelGatesPrototype.renderArm('irAlignedTemplate', { perturbSlotName: 'panel.title', perturbDx: 2 }));
      await settleFrames(page, 3);
      const negShiftPng = PNG.sync.read(await page.screenshot({ type: 'png', fullPage: false }));
      const negShiftVsOld = computeIrVsOld(negShiftPng, armPngs.oldPipeline, { maxSamples: args.samples });
      // Re-render clean IR to verify restoration
      await page.evaluate(() => window.__pixelGatesPrototype.renderArm('irAlignedTemplate'));
      await settleFrames(page, 3);
      const restoredPng = PNG.sync.read(await page.screenshot({ type: 'png', fullPage: false }));
      const restoredVsClean = computeIrVsOld(restoredPng, armPngs.irAlignedTemplate, { maxSamples: 8 });

      // (b) Color perturbation teeth (guaranteed delta>4 even in interior)
      const negColorInfo = await page.evaluate(() => window.__pixelGatesPrototype.renderArm('irAlignedTemplate', { perturbColorSlotName: 'panel.title' }));
      await settleFrames(page, 3);
      const negColorPng = PNG.sync.read(await page.screenshot({ type: 'png', fullPage: false }));
      const negColorVsOld = computeIrVsOld(negColorPng, armPngs.oldPipeline, { maxSamples: args.samples });

      // (c) Box gate negative control: inject +1px into a candidate box and require gate FAIL
      const domForBoxCheck = domBoxes.map((b) => ({ ...b }));
      const irBoxesClean = armResults.irAlignedTemplate.renderInfo.instanceBoxes;
      const irBoxesPerturbed = irBoxesClean.map((b) => b.id === 'panel.title' ? { ...b, x: b.x + 1 } : { ...b });
      const boxNegControl = compareBoxes(domForBoxCheck, irBoxesPerturbed, { tolerance: OFFICIAL_GATE_THRESHOLDS.boxMaxDelta });

      // Compute metrics per arm vs Chrome and vs oldPipeline
      const armMetrics = {};
      for (const arm of ['irOriginal', 'irAlignedTemplate']) {
        const boxVsDom = compareBoxes(domBoxes, armResults[arm].renderInfo.instanceBoxes, { tolerance: OFFICIAL_GATE_THRESHOLDS.boxMaxDelta });
        const boxVsOld = compareBoxes(armResults.oldPipeline.renderInfo.instanceBoxes, armResults[arm].renderInfo.instanceBoxes, { tolerance: OFFICIAL_GATE_THRESHOLDS.boxMaxDelta });

        const officialVsChrome = computeOfficialVsChrome(
          armPngs[arm],
          chromePng,
          pixelmatch,
          { text: false, maxBoxDelta: boxVsDom.maxBoxDelta, includeDiffData: true },
        );
        writePng(PNG, path.join(dprDir, `${arm}-vsChrome-diff.png`), officialVsChrome.width, officialVsChrome.height, officialVsChrome.diffData);

        const irVsOldRaw = computeIrVsOld(armPngs[arm], armPngs.oldPipeline, { maxSamples: args.samples });
        const irVsOldDiff = buildDiffHighlightPng(armPngs[arm], armPngs.oldPipeline, { deltaThreshold: 4 });
        writePng(PNG, path.join(dprDir, `${arm}-vsOld-diff.png`), irVsOldDiff.width, irVsOldDiff.height, irVsOldDiff.data);

        const legacyRawVsChrome = computeM21LegacyRawMetrics(armPngs[arm], chromePng, pixelmatch, { pixelmatchThreshold: 0.1 });
        const legacyAttribution = attributeDiffByRegions(armPngs[arm], chromePng, DIFF_REGIONS, { cssScale: dpr, maxCoords: 80 });
        const legacyRawIrVsOld = computeM21LegacyRawMetrics(armPngs[arm], armPngs.oldPipeline, pixelmatch, { pixelmatchThreshold: 0.1 });

        armMetrics[arm] = {
          templateFormula: armResults[arm].renderInfo.templateFormula,
          glCounts: armResults[arm].renderInfo.glCounts,
          runs: armResults[arm].renderInfo.runs.map((r) => ({ clipSetId: r.clipSetId, count: r.count, firstInstance: r.firstInstance })),
          vsChrome: summarizeVsChromeResult(officialVsChrome, boxVsDom, boxVsOld),
          irVsOld: summarizeIrVsOldResult(irVsOldRaw, boxVsOld),
          m21LegacyRawVsChrome: { ...legacyRawVsChrome, attribution: legacyAttribution },
          m21LegacyRawIrVsOld: legacyRawIrVsOld,
          boxVsDomDetails: boxVsDom.details.filter((d) => d.differs),
          files: {
            image: armResults[arm].pngPath,
            vsChromeDiff: `${dprLabel}/${arm}-vsChrome-diff.png`,
            vsOldDiff: `${dprLabel}/${arm}-vsOld-diff.png`,
          },
        };
      }

      // Baseline oldPipeline vs Chrome official metrics (context: how close the legacy engine itself is to Chrome)
      const oldBoxVsDom = compareBoxes(domBoxes, armResults.oldPipeline.renderInfo.instanceBoxes, { tolerance: OFFICIAL_GATE_THRESHOLDS.boxMaxDelta });
      const oldOfficialVsChrome = computeOfficialVsChrome(
        armPngs.oldPipeline,
        chromePng,
        pixelmatch,
        { text: false, maxBoxDelta: oldBoxVsDom.maxBoxDelta, includeDiffData: true },
      );
      writePng(PNG, path.join(dprDir, 'oldPipeline-vsChrome-diff.png'), oldOfficialVsChrome.width, oldOfficialVsChrome.height, oldOfficialVsChrome.diffData);
      const oldGlCountsSample = await page.evaluate(() => {
        const info = window.__pixelGatesPrototype.renderArm('oldPipeline');
        return info.glCounts;
      });
      // Re-render irAlignedTemplate so final visible canvas is clean IR for any manual inspection
      await page.evaluate(() => window.__pixelGatesPrototype.renderArm('irAlignedTemplate'));
      await settleFrames(page, 3);

      const irOrigVsAligned = computeM21LegacyRawMetrics(armPngs.irOriginal, armPngs.irAlignedTemplate, pixelmatch, { pixelmatchThreshold: 0.1 });
      perDpr[dprLabel] = {
        dpr,
        irOriginalVsIrAlignedDiff: {
          ...irOrigVsAligned,
          explanation: dpr === 2
            ? 'irOriginal 数据 SDF 用设备像素 (u_scale=dpr) 且 a_rect 为 snapped box，与基线 CSS px SDF + fill snapFrame/insetFill 未吸附 frame(rect) 在 DPR=2 下产生大量直边/圆角覆盖差'
            : 'DPR=1 时 u_scale=1，irOriginal 与对齐臂像素完全一致（差异为 0）',
        },
        windowDevicePixelRatio: await page.evaluate(() => window.devicePixelRatio),
        expectedPngSize: expectedDims,
        canvasInfo: armResults.oldPipeline.renderInfo.canvas,
        gpuInfo: armResults.oldPipeline.renderInfo ? await page.evaluate(() => window.__pixelGatesPrototype.gpuInfo) : null,
        contextAttributes: await page.evaluate(() => window.__pixelGatesPrototype.contextAttributes),
        pageErrors: [...pageErrors],
        consoleErrors: [...consoleErrors],
        oldPipeline: {
          glCounts: oldGlCountsSample,
          renderScale: armResults.oldPipeline.renderInfo.renderScale,
          vsChrome: summarizeVsChromeResult(oldOfficialVsChrome, oldBoxVsDom, null),
          m21LegacyRawVsChrome: computeM21LegacyRawMetrics(armPngs.oldPipeline, chromePng, pixelmatch, { pixelmatchThreshold: 0.1 }),
          files: {
            image: `${dprLabel}/oldPipeline.png`,
            vsChromeDiff: `${dprLabel}/oldPipeline-vsChrome-diff.png`,
          },
        },
        arms: armMetrics,
        comparisons: {
          'irOriginal.vsChrome': armMetrics.irOriginal.vsChrome,
          'irAlignedTemplate.vsChrome': armMetrics.irAlignedTemplate.vsChrome,
          'irOriginal.irVsOld': armMetrics.irOriginal.irVsOld,
          'irAlignedTemplate.irVsOld': armMetrics.irAlignedTemplate.irVsOld,
        },
        negativeControls: {
          slotShift2px: {
            slot: 'panel.title',
            dxCssPx: 2,
            deltaGt4Pixels: negShiftVsOld.diffGt4Pixels,
            maxDelta: negShiftVsOld.maxDelta,
            passGateAfterInjection: negShiftVsOld.pass,
            gateToothVerified: !negShiftVsOld.pass && negShiftVsOld.diffGt4Pixels > 0,
            glCounts: negShiftInfo.glCounts,
          },
          colorInvert: {
            slot: 'panel.title',
            deltaGt4Pixels: negColorVsOld.diffGt4Pixels,
            maxDelta: negColorVsOld.maxDelta,
            passGateAfterInjection: negColorVsOld.pass,
            gateToothVerified: !negColorVsOld.pass && negColorVsOld.diffGt4Pixels > 1000,
            glCounts: negColorInfo.glCounts,
          },
          boxPlus1px: {
            injectedBoxId: 'panel.title',
            injectedDeltaCssPx: 1,
            detectedMaxBoxDelta: boxNegControl.maxBoxDelta,
            detectedAt: boxNegControl.maxBoxDeltaAt,
            rectDiffCount: boxNegControl.rectDiffCount,
            passGateAfterInjection: boxNegControl.pass,
            gateToothVerified: !boxNegControl.pass && boxNegControl.maxBoxDelta > 0.5,
          },
          restoredCleanAfterNegativeControls: {
            deltaGt4Pixels: restoredVsClean.diffGt4Pixels,
            maxDelta: restoredVsClean.maxDelta,
            pass: restoredVsClean.pass,
          },
        },
        wrapperSelfCheck,
        domBoxesSampleCount: domBoxes.length,
      };

      await ctx.close();
    }

    const summary = buildOverallSummary(perDpr);
    const result = {
      mission: 'M47',
      schemaVersion: 1,
      state: args.state,
      startedAt,
      finishedAt: new Date().toISOString(),
      environment,
      config: {
        typoraRoot: args.typoraRoot,
        auditRoot: args.auditRoot,
        dprList: args.dprList,
        samples: args.samples,
        officialThresholds: OFFICIAL_GATE_THRESHOLDS,
        irVsOldThresholds: { deltaGt4: 0, maxDelta: 2 },
        officialAlgorithmSource: 'typora c8b2f04 tools/render-golden.mjs:362-439 (reference gradient >8 whitened on both, pixelmatch threshold 0.12, blobDelta=32, 4-connected)',
      },
      perDpr,
      summary,
    };

    const jsonPath = path.join(outDir, 'pixel-gates-results.json');
    fs.writeFileSync(jsonPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify(summary, null, 2));
    console.log(`[pixel-gates] wrote ${jsonPath}`);
    return result;
  } finally {
    if (browser) {
      try { await browser.close(); } catch { /* best effort */ }
    }
    await server.close();
  }
}

function buildOverallSummary(perDpr) {
  const summary = {};
  for (const [label, entry] of Object.entries(perDpr)) {
    summary[label] = {
      'irOriginal.vsChrome': {
        pass: entry.arms.irOriginal.vsChrome.pass,
        paint: entry.arms.irOriginal.vsChrome.paint,
        blob: entry.arms.irOriginal.vsChrome.blob,
        maxBoxDelta: entry.arms.irOriginal.vsChrome.maxBoxDeltaVsChrome,
        ink: entry.arms.irOriginal.vsChrome.ink,
        inkMass: entry.arms.irOriginal.vsChrome.inkMass,
        maxDeltaReference: entry.arms.irOriginal.vsChrome.maxDeltaReference,
      },
      'irAlignedTemplate.vsChrome': {
        pass: entry.arms.irAlignedTemplate.vsChrome.pass,
        paint: entry.arms.irAlignedTemplate.vsChrome.paint,
        blob: entry.arms.irAlignedTemplate.vsChrome.blob,
        maxBoxDelta: entry.arms.irAlignedTemplate.vsChrome.maxBoxDeltaVsChrome,
        ink: entry.arms.irAlignedTemplate.vsChrome.ink,
        inkMass: entry.arms.irAlignedTemplate.vsChrome.inkMass,
        maxDeltaReference: entry.arms.irAlignedTemplate.vsChrome.maxDeltaReference,
      },
      'irOriginal.irVsOld': {
        pass: entry.arms.irOriginal.irVsOld.pass,
        deltaGt4: entry.arms.irOriginal.irVsOld.deltaGt4Pixels,
        maxDelta: entry.arms.irOriginal.irVsOld.maxDelta,
        diffPixels: entry.arms.irOriginal.irVsOld.diffPixels,
      },
      'irAlignedTemplate.irVsOld': {
        pass: entry.arms.irAlignedTemplate.irVsOld.pass,
        deltaGt4: entry.arms.irAlignedTemplate.irVsOld.deltaGt4Pixels,
        maxDelta: entry.arms.irAlignedTemplate.irVsOld.maxDelta,
        diffPixels: entry.arms.irAlignedTemplate.irVsOld.diffPixels,
      },
      'oldPipeline.vsChrome': {
        pass: entry.oldPipeline.vsChrome.pass,
        paint: entry.oldPipeline.vsChrome.paint,
        blob: entry.oldPipeline.vsChrome.blob,
        maxDeltaReference: entry.oldPipeline.vsChrome.maxDeltaReference,
      },
      drawCounts: {
        oldPipeline: entry.oldPipeline.glCounts,
        irOriginal: entry.arms.irOriginal.glCounts,
        irAlignedTemplate: entry.arms.irAlignedTemplate.glCounts,
      },
      negativeControlsPass: Object.values(entry.negativeControls).every((nc) => nc.gateToothVerified !== false && nc.pass !== false),
      wrapperSelfCheckPass: Object.values(entry.wrapperSelfCheck).every((w) => w.pass),
    };
  }
  return summary;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  runPixelGates(process.argv.slice(2)).catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  });
}
