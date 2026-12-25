#!/usr/bin/env node
// M58 glyph-atlas + text-batch browser runner.
//
// Two modes:
// 1. Default (Windows / local orchestrator): refuses to launch any local browser. Copies the
//    prototype + runner to a fresh isolated dir on audit-tencent (~/audit-work/m58-text-batch-<ts>/),
//    runs `timeout 300 /usr/local/bin/audit-with-browser-lock node ... --local` over SSH with
//    NODE_PATH=/opt/audit-runner-tools/node_modules and PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright,
//    copies back JSON/PNG artifacts into audit/reports/text-batch/, then removes the remote dir.
// 2. --local: executes the browser run right here (intended for Linux audit-tencent).
//    Opens exactly ONE Chromium instance, runs DPR=1 and DPR=2 sequentially closing each context
//    before opening the next, and closes browser + HTTP server in finally.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(__dirname, '..', '..');
const PROTO_DIR = path.join(AUDIT_DIR, 'prototypes', 'text-batch');
const DEFAULT_REPORT_DIR = path.join(AUDIT_DIR, 'reports', 'text-batch');

export const USAGE = `Usage: node tools/text-batch/run-text-batch.mjs [--local|--remote] [--report-dir <dir>] [--help]

Modes:
  (default) / --remote  Copy the prototype to audit-tencent and run it there under
                        /usr/local/bin/audit-with-browser-lock, then pull the report back.
  --local               Run the browser probe in this process (Linux audit host).
  --help, -h            Print this help and exit 0.

Options:
  --report-dir <dir>    Directory for JSON/PNG artifacts. Accepts --report-dir=<dir>.
                        Falls back to $TEXT_BATCH_REPORT_DIR, then audit/reports/text-batch/.
                        Trial runs must pass an explicit temporary directory.
Exit codes: 0 = help or successful run, 1 = runtime failure, 2 = usage error.`;

function usageError(message) {
  const err = new Error(message);
  err.code = 'E_USAGE';
  return err;
}

function expandLeadingTilde(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith(`~${path.sep}`) || p.startsWith('~/')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

export function resolveReportDir({ cliDir = null, envDir = null, defaultDir = DEFAULT_REPORT_DIR, cwd = process.cwd() } = {}) {
  const chosen = cliDir || envDir || defaultDir;
  return path.resolve(cwd, expandLeadingTilde(chosen));
}

export function parseRunnerArgs(argv = process.argv.slice(2), env = process.env) {
  let mode = 'remote';
  let cliDir = null;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--local') {
      mode = 'local';
    } else if (arg === '--remote') {
      mode = 'remote';
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--report-dir') {
      const next = argv[i + 1];
      if (next === undefined || next === '' || next.startsWith('-')) {
        throw usageError('--report-dir requires a directory value\n' + USAGE);
      }
      cliDir = next;
      i += 1;
    } else if (arg.startsWith('--report-dir=')) {
      const value = arg.slice('--report-dir='.length);
      if (!value) throw usageError('--report-dir requires a directory value\n' + USAGE);
      cliDir = value;
    } else {
      throw usageError(`unknown argument: ${arg}\n` + USAGE);
    }
  }
  const envDir = typeof env?.TEXT_BATCH_REPORT_DIR === 'string' && env.TEXT_BATCH_REPORT_DIR !== ''
    ? env.TEXT_BATCH_REPORT_DIR
    : null;
  return { mode, help, cliDir, reportDir: resolveReportDir({ cliDir, envDir }) };
}

export function resolveStaticFile(rawPathname, rootDir = PROTO_DIR) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPathname || '/');
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const rel = decoded.replace(/^\/+/, '') || 'index.html';
  const full = path.resolve(rootDir, rel);
  if (full === rootDir) return path.join(rootDir, 'index.html');
  if (!full.startsWith(`${rootDir}${path.sep}`)) return null;
  return full;
}

const CLI_ARGS = process.argv.slice(2);
let REPORT_DIR = DEFAULT_REPORT_DIR;
let REPORT_JSON = path.join(REPORT_DIR, 'text-batch-results.json');
let REPORT_ENV_JSON = path.join(REPORT_DIR, 'environment.json');
function setReportDir(dir) {
  REPORT_DIR = dir;
  REPORT_JSON = path.join(REPORT_DIR, 'text-batch-results.json');
  REPORT_ENV_JSON = path.join(REPORT_DIR, 'environment.json');
}

const REMOTE_HOST = process.env.AUDIT_REMOTE_HOST || 'audit-tencent';
const REMOTE_NODE_MODULES = '/opt/audit-runner-tools/node_modules';
const REMOTE_BROWSERS_PATH = '/opt/audit-runner-tools/ms-playwright';
const REMOTE_LOCK_WRAPPER = '/usr/local/bin/audit-with-browser-lock';

const VIEWPORT = Object.freeze({ width: 960, height: 640 });
const DPR_LIST = Object.freeze([1, 2]);

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
});

function normalizeLf(text) {
  return String(text).replace(/\r\n?/g, '\n');
}

function writeJsonLf(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, normalizeLf(`${JSON.stringify(data, null, 2)}\n`), 'utf8');
}

function round(value, digits = 6) {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function quantileSorted(sorted, q) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))));
  return sorted[idx];
}

function resolveRunnerRequire() {
  const candidates = [];
  if (process.env.NODE_PATH) {
    for (const part of process.env.NODE_PATH.split(path.delimiter)) {
      if (part) candidates.push(path.join(part, 'noop.js'));
    }
  }
  if (fs.existsSync(path.join(REMOTE_NODE_MODULES, 'playwright'))) {
    candidates.push(path.join(REMOTE_NODE_MODULES, 'noop.js'));
  }
  candidates.push(path.join(os.tmpdir(), 'noop.js'));
  const errors = [];
  for (const anchor of candidates) {
    try {
      const req = createRequire(anchor);
      const playwright = req('playwright');
      const { PNG } = req('pngjs');
      const pixelmatchMod = req('pixelmatch');
      const pixelmatch = typeof pixelmatchMod === 'function' ? pixelmatchMod : pixelmatchMod.default;
      return { playwright, PNG, pixelmatch };
    } catch (error) {
      errors.push(`${anchor}: ${error.message}`);
    }
  }
  throw new Error(`Cannot resolve playwright/pngjs/pixelmatch from runner anchors:\n${errors.join('\n')}`);
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const full = resolveStaticFile(url.pathname, PROTO_DIR);
      if (full === null) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const ext = path.extname(full).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(fs.readFileSync(full));
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

// Baseline ink-mass metric aligned with typora tools/ink-mass.mjs (background estimated from ring mode).
function estimateBackground(png, rect) {
  const x0 = Math.max(0, Math.round(rect.x));
  const y0 = Math.max(0, Math.round(rect.y));
  const x1 = Math.min(png.width, Math.round(rect.x + rect.width));
  const y1 = Math.min(png.height, Math.round(rect.y + rect.height));
  const tally = new Map();
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const at = (y * png.width + x) * 4;
      const key = (png.data[at] << 16) | (png.data[at + 1] << 8) | png.data[at + 2];
      tally.set(key, (tally.get(key) || 0) + 1);
    }
  }
  let bestKey = 0;
  let bestCount = -1;
  for (const [key, count] of tally) {
    if (count > bestCount) { bestCount = count; bestKey = key; }
  }
  return [(bestKey >> 16) & 255, (bestKey >> 8) & 255, bestKey & 255];
}

function inkMetrics(png, rect, bgColorOverride) {
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(png.width, Math.ceil(rect.x + rect.width));
  const y1 = Math.min(png.height, Math.ceil(rect.y + rect.height));
  const bg = bgColorOverride || estimateBackground(png, rect);
  let mass = 0;
  let litPixels = 0;
  let sumGray = 0;
  const lumas = [];
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const at = (y * png.width + x) * 4;
      const r = png.data[at];
      const g = png.data[at + 1];
      const b = png.data[at + 2];
      const delta = (Math.abs(r - bg[0]) + Math.abs(g - bg[1]) + Math.abs(b - bg[2])) / 3;
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sumGray += luma;
      lumas.push(luma);
      if (delta > 8) {
        mass += delta;
        litPixels += 1;
      }
    }
  }
  lumas.sort((a, b) => a - b);
  const meanLuma = lumas.length ? sumGray / lumas.length : 0;
  // Thresholded bright-ink count relative to background luma (dark background -> bright glyphs).
  const bgLuma = 0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2];
  let brightCount = 0;
  for (const l of lumas) if (l - bgLuma > 32) brightCount += 1;
  return {
    inkMass: round(mass, 2),
    litPixelCount: litPixels,
    brightInkPixelCount: brightCount,
    meanLuma: round(meanLuma, 4),
    bgLuma: round(bgLuma, 2),
    pixelCount: lumas.length,
  };
}

function compareSlotRegions(irPng, domPng, rectCss, dpr, bgRgb) {
  const rectDev = {
    x: rectCss.x * dpr,
    y: rectCss.y * dpr,
    width: rectCss.width * dpr,
    height: rectCss.height * dpr,
  };
  const irM = inkMetrics(irPng, rectDev, bgRgb);
  const domM = inkMetrics(domPng, rectDev, bgRgb);

  // Mean absolute gray difference (0..255) inside identical slot region.
  const x0 = Math.max(0, Math.floor(rectDev.x));
  const y0 = Math.max(0, Math.floor(rectDev.y));
  const x1 = Math.min(irPng.width, Math.ceil(rectDev.x + rectDev.width));
  const y1 = Math.min(irPng.height, Math.ceil(rectDev.y + rectDev.height));
  let absGraySum = 0;
  let absRgbSum = 0;
  let diffGt32 = 0;
  let maxGrayDiff = 0;
  const count = Math.max(1, (x1 - x0) * (y1 - y0));
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const at = (y * irPng.width + x) * 4;
      const ga = 0.2126 * irPng.data[at] + 0.7152 * irPng.data[at + 1] + 0.0722 * irPng.data[at + 2];
      const gb = 0.2126 * domPng.data[at] + 0.7152 * domPng.data[at + 1] + 0.0722 * domPng.data[at + 2];
      const dg = Math.abs(ga - gb);
      absGraySum += dg;
      if (dg > maxGrayDiff) maxGrayDiff = dg;
      if (dg > 32) diffGt32 += 1;
      absRgbSum += (
        Math.abs(irPng.data[at] - domPng.data[at])
        + Math.abs(irPng.data[at + 1] - domPng.data[at + 1])
        + Math.abs(irPng.data[at + 2] - domPng.data[at + 2])
      ) / 3;
    }
  }

  const inkMassRatio = domM.inkMass > 0 ? irM.inkMass / domM.inkMass : (irM.inkMass === 0 ? 1 : null);
  const inkMassDiff = inkMassRatio !== null ? Math.abs(inkMassRatio - 1) : null;
  const inkPixelsRatio = domM.brightInkPixelCount > 0 ? irM.brightInkPixelCount / domM.brightInkPixelCount : null;

  // Best integer translation alignment offset in device px (horizontal & vertical cross-correlation
  // on binary ink masks) to separate pure placement shift from glyph AA/kerning differences.
  const { bestDx, bestDy, bestOverlapRatio } = findBestInkShift(irPng, domPng, rectDev, bgRgb);

  return {
    regionDevPx: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
    irInkMass: irM.inkMass,
    domInkMass: domM.inkMass,
    inkMassRatio: inkMassRatio !== null ? round(inkMassRatio, 4) : null,
    inkMassDiff: inkMassDiff !== null ? round(inkMassDiff, 4) : null,
    irBrightInkPixels: irM.brightInkPixelCount,
    domBrightInkPixels: domM.brightInkPixelCount,
    brightInkPixelRatio: inkPixelsRatio !== null ? round(inkPixelsRatio, 4) : null,
    meanAbsGrayDiff: round(absGraySum / count, 4),
    meanAbsRgbDiff: round(absRgbSum / count, 4),
    maxAbsGrayDiff: round(maxGrayDiff, 2),
    pixelsGrayDiffGt32: diffGt32,
    bestAlignmentShiftCssPx: { dx: round(bestDx / dpr, 3), dy: round(bestDy / dpr, 3) },
    bestShiftInkOverlapRatio: round(bestOverlapRatio, 4),
  };
}

function findBestInkShift(irPng, domPng, rectDev, bgRgb) {
  const x0 = Math.max(4, Math.floor(rectDev.x));
  const y0 = Math.max(4, Math.floor(rectDev.y));
  const x1 = Math.min(irPng.width - 4, Math.ceil(rectDev.x + rectDev.width));
  const y1 = Math.min(irPng.height - 4, Math.ceil(rectDev.y + rectDev.height));
  const isInk = (png, x, y) => {
    const at = (y * png.width + x) * 4;
    const luma = 0.2126 * png.data[at] + 0.7152 * png.data[at + 1] + 0.0722 * png.data[at + 2];
    const bgLuma = 0.2126 * bgRgb[0] + 0.7152 * bgRgb[1] + 0.0722 * bgRgb[2];
    return luma - bgLuma > 32 ? 1 : 0;
  };
  let bestOverlap = -1;
  let bestDx = 0;
  let bestDy = 0;
  let domInkTotal = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) domInkTotal += isInk(domPng, x, y);
  }
  const maxShift = Math.min(6, Math.round(Math.min(rectDev.width, rectDev.height) * 0.25));
  for (let dy = -maxShift; dy <= maxShift; dy += 1) {
    for (let dx = -maxShift; dx <= maxShift; dx += 1) {
      let overlap = 0;
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          if (isInk(domPng, x, y) && isInk(irPng, x + dx, y + dy)) overlap += 1;
        }
      }
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }
  return {
    bestDx,
    bestDy,
    bestOverlapRatio: domInkTotal > 0 ? bestOverlap / domInkTotal : 0,
  };
}

function diffTwoPngs(pngA, pngB, threshold = 32) {
  let diffPixelsGtThreshold = 0;
  let maxChannelDelta = 0;
  let nonBackgroundPixels = 0;
  const bg = [14, 17, 28]; // approx (0.055,0.067,0.11)*255
  const total = pngA.width * pngA.height;
  for (let i = 0; i < pngA.data.length; i += 4) {
    const dr = Math.abs(pngA.data[i] - pngB.data[i]);
    const dg = Math.abs(pngA.data[i + 1] - pngB.data[i + 1]);
    const db = Math.abs(pngA.data[i + 2] - pngB.data[i + 2]);
    const maxD = Math.max(dr, dg, db);
    if (maxD > maxChannelDelta) maxChannelDelta = maxD;
    if (maxD > threshold) diffPixelsGtThreshold += 1;
    const bgDr = Math.abs(pngA.data[i] - bg[0]);
    const bgDg = Math.abs(pngA.data[i + 1] - bg[1]);
    const bgDb = Math.abs(pngA.data[i + 2] - bg[2]);
    if (Math.max(bgDr, bgDg, bgDb) > 16) nonBackgroundPixels += 1;
  }
  return {
    diffPixelsGtThreshold,
    threshold,
    maxChannelDelta,
    totalPixels: total,
    diffFraction: round(diffPixelsGtThreshold / total, 6),
    nonBackgroundPixels,
    nonBackgroundFraction: round(nonBackgroundPixels / total, 6),
  };
}

async function runLocalBrowser() {
  const { playwright, PNG, pixelmatch } = resolveRunnerRequire();
  fs.mkdirSync(REPORT_DIR, { recursive: true });

  const { server, origin } = await startStaticServer();
  let browser = null;
  const pageErrors = [];
  const consoleErrors = [];
  const result = {
    mission: 'M58',
    title: 'WebGL2 glyph atlas and text batch prototype (Linux Chromium 140)',
    environmentLabel: '腾讯云 Linux Chromium 140 非独占参考窗实测，非 M1 正式达标窗',
    startedAt: new Date().toISOString(),
    runner: {
      nodeVersion: process.version,
      platform: `${os.type()} ${os.release()} ${os.arch()}`,
      cpuModel: os.cpus()[0] ? os.cpus()[0].model : null,
      cpuCount: os.cpus().length,
      totalMemMiB: Math.round(os.totalmem() / 1024 / 1024),
      playwrightVersion: null,
      chromiumVersion: null,
      browserLockWrapper: REMOTE_LOCK_WRAPPER,
      nonExclusiveReferenceWindow: true,
    },
    perDpr: {},
    dpr1: null,
    dpr2: null,
    pageErrors,
    consoleErrors,
    gates: {},
  };

  try {
    try {
      const req = createRequire(path.join(REMOTE_NODE_MODULES, 'noop.js'));
      result.runner.playwrightVersion = req('playwright/package.json').version;
    } catch { result.runner.playwrightVersion = 'unknown'; }

    browser = await playwright.chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--enable-unsafe-swiftshader', '--disable-background-networking', '--no-first-run'],
    });
    result.runner.chromiumVersion = browser.version();

    for (const dpr of DPR_LIST) {
      console.error('[m58] running DPR=' + dpr);
      const context = await browser.newContext({
        viewport: { ...VIEWPORT },
        deviceScaleFactor: dpr,
      });
      try {
        const page = await context.newPage();
        page.on('pageerror', (err) => pageErrors.push(`[dpr=${dpr}] ${String(err && err.message ? err.message : err)}`));
        page.on('console', (msg) => {
          if (msg.type() === 'error') consoleErrors.push(`[dpr=${dpr}] ${msg.text()}`);
        });
        await page.goto(`${origin}/index.html`, { waitUntil: 'load' });
        try {
          await page.waitForFunction(() => document.documentElement.dataset.prototypeReady === '1' || document.documentElement.dataset.prototypeError, null, { timeout: 30000 });
        } catch (waitErr) {
          const diag = await page.evaluate(() => ({
            prototypeError: window.__textBatchError || document.documentElement.dataset.prototypeError || null,
            readyAttr: document.documentElement.dataset.prototypeReady || null,
            hasApi: Boolean(window.__textBatch),
          })).catch(() => ({ evaluateFailed: true }));
          console.error('Page init diagnostics:', JSON.stringify({ diag, pageErrors, consoleErrors }, null, 2));
          throw waitErr;
        }
        const protoErr = await page.evaluate(() => window.__textBatchError || document.documentElement.dataset.prototypeError || null);
        if (protoErr) {
          console.error('Prototype reported init error:', protoErr, pageErrors, consoleErrors);
          throw new Error(`prototype init failed: ${protoErr}`);
        }
        await page.evaluate(async () => { await document.fonts.ready; });

        const envInfo = await page.evaluate(() => {
          const api = window.__textBatch;
          const gl = api.renderer.gl;
          const dbg = gl.getExtension('WEBGL_debug_renderer_info');
          return {
            userAgent: navigator.userAgent,
            devicePixelRatio: window.devicePixelRatio,
            canvasWidth: document.getElementById('ir-canvas').width,
            canvasHeight: document.getElementById('ir-canvas').height,
            webglVendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
            webglRenderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
            maxVertexAttribs: gl.getParameter(gl.MAX_VERTEX_ATTRIBS),
            maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
            prebakeStats: api.atlas.snapshot(),
            glyphSample: (() => {
              const g = api.atlas.getGlyph('0', 32, 700);
              return g ? { u0: g.u0, v0: g.v0, u1: g.u1, v1: g.v1, w: g.w, h: g.h, advance: g.advance, bearingX: g.bearingX, bearingY: g.bearingY, atlasPage: g.atlasPage } : null;
            })(),
          };
        });

        // Scenario 1: mixed CN+EN panel (IR canvas vs native Chrome DOM with identical CSS fonts)
        await page.evaluate(() => {
          const api = window.__textBatch;
          api.loadPanel();
          api.prepareDomComparison();
        });

        const stageLocator = page.locator('#stage');
        await page.evaluate(() => window.__textBatch.setLayerVisibility('ir'));
        await page.waitForTimeout(60);
        const irShotBuffer = await stageLocator.screenshot({ type: 'png', animations: 'disabled', timeout: 20000 });
        const irPngPath = path.join(REPORT_DIR, `panel-ir-dpr${dpr}.png`);
        fs.writeFileSync(irPngPath, irShotBuffer);

        await page.evaluate(() => window.__textBatch.setLayerVisibility('dom'));
        await page.waitForTimeout(60);
        const domShotBuffer = await stageLocator.screenshot({ type: 'png', animations: 'disabled', timeout: 20000 });
        const domPngPath = path.join(REPORT_DIR, `panel-dom-dpr${dpr}.png`);
        fs.writeFileSync(domPngPath, domShotBuffer);

        await page.evaluate(() => window.__textBatch.setLayerVisibility('both'));
        await page.waitForTimeout(40);
        const bothShotBuffer = await stageLocator.screenshot({ type: 'png', animations: 'disabled', timeout: 20000 });
        const bothPngPath = path.join(REPORT_DIR, `panel-combined-dpr${dpr}.png`);
        fs.writeFileSync(bothPngPath, bothShotBuffer);

        const slotRects = await page.evaluate(() => window.__textBatch.getSlotRects());
        const irPng = PNG.sync.read(irShotBuffer);
        const domPng = PNG.sync.read(domShotBuffer);

        const bgRgb = [
          Math.round(0.055 * 255),
          Math.round(0.067 * 255),
          Math.round(0.11 * 255),
        ];
        const slotsComparison = [];
        let boxMaxAbsError = 0;
        let boxAllPass = true;
        for (const slot of slotRects) {
          const irR = slot.irSlotRect;
          const domR = slot.domRect;
          const errs = domR
            ? [Math.abs(irR.x - domR.x), Math.abs(irR.y - domR.y), Math.abs(irR.width - domR.width), Math.abs(irR.height - domR.height)]
            : [Infinity];
          const maxErr = Math.max(...errs);
          if (maxErr > boxMaxAbsError) boxMaxAbsError = maxErr;
          const pass = maxErr <= 0.5;
          if (!pass) boxAllPass = false;
          const cmp = compareSlotRegions(irPng, domPng, slot.irSlotRect, dpr, bgRgb);
          slotsComparison.push({
            id: slot.id,
            boxMaxAbsErrorPx: round(maxErr, 4),
            boxPassLe0_5: pass,
            irSlotRect: slot.irSlotRect,
            domRect: slot.domRect && {
              x: round(slot.domRect.x, 3),
              y: round(slot.domRect.y, 3),
              width: round(slot.domRect.width, 3),
              height: round(slot.domRect.height, 3),
            },
            domTextWidthCssPx: slot.domTextWidth,
            irPenAdvanceSumCssPx: slot.irPenAdvanceSum,
            advanceWidthDiffCssPx: slot.domTextWidth !== null && slot.irPenAdvanceSum !== null
              ? round(slot.irPenAdvanceSum - slot.domTextWidth, 3)
              : null,
            irInkRect: slot.irInkRect ? {
              x: round(slot.irInkRect.x, 2),
              y: round(slot.irInkRect.y, 2),
              width: round(slot.irInkRect.width, 2),
              height: round(slot.irInkRect.height, 2),
            } : null,
            domComputedStyle: slot.computed,
            ...cmp,
          });
        }

        const fullPanelDiff = (() => {
          const diffPng = new PNG({ width: irPng.width, height: irPng.height });
          const diffCount = pixelmatch(irPng.data, domPng.data, diffPng.data, irPng.width, irPng.height, { threshold: 0.1 });
          return {
            pixelmatchPixels: diffCount,
            pixelmatchRatio: round(diffCount / (irPng.width * irPng.height), 6),
            note: 'Full screenshot includes panel card backgrounds drawn by different renderers; per-slot metrics above are the primary comparison.',
          };
        })();

        // Premultiply no-black-fringe check via pixel readback
        await page.evaluate(() => window.__textBatch.setLayerVisibility('ir'));
        const fringeCheck = await page.evaluate(() => window.__textBatch.verifyPremultiplyNoBlackFringe());

        // Explicit multi-atlas-page batch splitting verification on real WebGL2
        await page.evaluate(() => window.__textBatch.loadPanel());
        const multiPageCheck = await page.evaluate(() => window.__textBatch.demonstrateMultiPage());
        const mpShotBuffer = await stageLocator.screenshot({ type: 'png', animations: 'disabled', timeout: 20000 });
        fs.writeFileSync(path.join(REPORT_DIR, `multipage-dpr${dpr}.png`), mpShotBuffer);
        const runsHaveNoMixedPages = multiPageCheck.runs.every((r) => Number.isInteger(r.atlasPage) && r.count > 0);

        // Scenario 3: negative control + non-empty screen fraction (reuse panel baseline)
        await page.evaluate(() => {
          const api = window.__textBatch;
          api.loadPanel();
          api.prepareDomComparison();
          api.setLayerVisibility('ir');
        });
        await page.waitForTimeout(40);
        const normalShotBuf = await stageLocator.screenshot({ type: 'png', animations: 'disabled', timeout: 20000 });
        fs.writeFileSync(path.join(REPORT_DIR, `negative-base-dpr${dpr}.png`), normalShotBuf);
        const normalPng = PNG.sync.read(normalShotBuf);

        // Shift slot 0 ("圣水消耗 3") by +3 CSS px and render once
        const shiftRenderInfo = await page.evaluate(() => {
          const res = window.__textBatch.applyNegativeShift(3, 0);
          return { drawCalls: res.drawCalls, uploadedRanges: res.uploadedRanges, glDelta: res.glDelta };
        });
        await page.waitForTimeout(40);
        const shiftedShotBuf = await stageLocator.screenshot({ type: 'png', animations: 'disabled', timeout: 20000 });
        const shiftedPngPath = path.join(REPORT_DIR, `negative-shift3px-dpr${dpr}.png`);
        fs.writeFileSync(shiftedPngPath, shiftedShotBuf);
        const shiftedPng = PNG.sync.read(shiftedShotBuf);

        // Restrict the negative-control pixel diff to slot 0's neighborhood to isolate teeth proof.
        const slot0Rect = slotRects[0].irSlotRect;
        const negX0 = Math.max(0, Math.floor((slot0Rect.x - 6) * dpr));
        const negY0 = Math.max(0, Math.floor((slot0Rect.y - 6) * dpr));
        const negX1 = Math.min(normalPng.width, Math.ceil((slot0Rect.x + slot0Rect.width + 6) * dpr));
        const negY1 = Math.min(normalPng.height, Math.ceil((slot0Rect.y + slot0Rect.height + 6) * dpr));
        let slot0DiffGt32 = 0;
        let maxDiff = 0;
        for (let y = negY0; y < negY1; y += 1) {
          for (let x = negX0; x < negX1; x += 1) {
            const at = (y * normalPng.width + x) * 4;
            const d = Math.max(
              Math.abs(normalPng.data[at] - shiftedPng.data[at]),
              Math.abs(normalPng.data[at + 1] - shiftedPng.data[at + 1]),
              Math.abs(normalPng.data[at + 2] - shiftedPng.data[at + 2]),
            );
            if (d > 32) slot0DiffGt32 += 1;
            if (d > maxDiff) maxDiff = d;
          }
        }
        const wholeDiff = diffTwoPngs(normalPng, shiftedPng, 32);
        await page.evaluate(() => {
          window.__textBatch.restoreSlotX(0);
          window.__textBatch.renderPanelRestored = window.__textBatch.renderer.render();
        });

        console.error('[m58] DPR=' + dpr + ' scenarios 1 & 3 done, starting HUD L1 burst');
        // Scenario 2a: pure 4 numeric L1 slots on page 0 -> single instanced draw call
        const pureL1Check = await page.evaluate(() => {
          const api = window.__textBatch;
          api.loadPanel();
          const mount = api.mountPureL1Slots();
          const res = api.updateL1Step(7);
          return {
            mount,
            update7: {
              drawCalls: res.drawCalls,
              drawArraysInstanced: res.drawArraysInstanced,
              instancesDrawn: res.instancesDrawn,
              bufferSubDataCalls: res.glDelta.bufferSubDataCalls,
              bufferSubDataBytes: res.glDelta.bufferSubDataBytes,
              texSubImage2DCalls: res.glDelta.texSubImage2DCalls,
              texImage2DCalls: res.glDelta.texImage2DCalls,
            },
          };
        });
        const hudResult = await page.evaluate(async (pureL1) => {
          const api = window.__textBatch;
          api.mountHudL1();
          api.renderer.render();
          const atlasBefore = api.atlas.snapshot();
          const raf = await api.runL1RafBurst(600, { samplePerStep: true });
          const rafAfterRender = api.renderer.render();

          // Restore clean starting HUD state before timing
          api.mountHudL1();
          api.renderer.render();

          const batch = api.measureL1BatchK({ K: 100, rounds: 80, warmupRounds: 20, stepBase: 1000 });

          // Also measure with draw submission inside the synchronous block (CPU submit cost incl. draw calls)
          const batchWithDraw = (() => {
            let cursor = 20000;
            for (let w = 0; w < 5; w += 1) { api.runL1BatchBlock(cursor, 100, { includeDraw: true }); cursor += 100; }
            api.renderer.render();
            const samples = [];
            for (let r = 0; r < 30; r += 1) {
              samples.push(api.runL1BatchBlock(cursor, 100, { includeDraw: true }));
              cursor += 100;
            }
            const perSlot = samples.map((s) => s.perSlotJsMs + s.drawMsForKFrames / (100 * 4)).sort((a, b) => a - b);
            const drawOnly = samples.map((s) => s.drawMsForKFrames / 100).sort((a, b) => a - b);
            return {
              perSlotJsWithDrawP50: perSlot[Math.floor(perSlot.length * 0.5)],
              perSlotJsWithDrawP95: perSlot[Math.floor(perSlot.length * 0.95)],
              perFrameDrawSubmitMsP50: drawOnly[Math.floor(drawOnly.length * 0.5)],
              perFrameDrawSubmitMsP95: drawOnly[Math.floor(drawOnly.length * 0.95)],
            };
          })();

          const perStepDt = raf.perStep.map((s) => s.jsAndDrawSubmitMs).sort((a, b) => a - b);
          const perStepSubCalls = raf.perStep.map((s) => s.bufferSubDataCalls).sort((a, b) => a - b);
          const perStepSubBytes = raf.perStep.map((s) => s.bufferSubDataBytes).sort((a, b) => a - b);
          const perStepDrawCalls = raf.perStep.map((s) => s.drawCalls).sort((a, b) => a - b);
          const nonZeroSubSteps = raf.perStep.filter((s) => s.bufferSubDataCalls > 0).length;
          const maxMeasurePerStep = Math.max(...raf.perStep.map((s) => s.measureTextDelta));
          const maxTexSubPerStep = Math.max(...raf.perStep.map((s) => s.texSubImage2DDelta));


          const atlasAfter = api.atlas.snapshot();
          return {
            pureL1OnPage0: pureL1,
            prebakedDigitsChars: 15,
            prebakedOnPage0AllAtlasPage0: [0,1,2,3,4,5,6,7,8,9].concat(['.',':','%','+','-']).every((ch) => {
              const g = api.atlas.getGlyph(String(ch), 32, 700) || api.atlas.getGlyph(String(ch), 16, 400);
              return g && g.atlasPage === 0;
            }),
            rafBurst: {
              steps: raf.steps,
              rafCompletedSteps: raf.rafCompletedSteps,
              measureTextTotal: raf.measureTextTotal,
              measureTextMaxPerStep: maxMeasurePerStep,
              fillTextTotal: raf.fillTextTotal,
              texSubImage2DTotal: raf.texSubImage2DTotal,
              texSubImage2DMaxPerStep: maxTexSubPerStep,
              texImage2DTotal: raf.texImage2DTotal,
              kernelCalls: raf.kernelCalls,
              kernelScopeNote: raf.scopeNote,
              perStepJsAndDrawSubmitMs: {
                p50: perStepDt[Math.floor(perStepDt.length * 0.5)],
                p95: perStepDt[Math.floor(perStepDt.length * 0.95)],
                max: perStepDt[perStepDt.length - 1],
              },
              bufferSubDataCalls: {
                p50: perStepSubCalls[Math.floor(perStepSubCalls.length * 0.5)],
                p95: perStepSubCalls[Math.floor(perStepSubCalls.length * 0.95)],
                min: perStepSubCalls[0],
                max: perStepSubCalls[perStepSubCalls.length - 1],
                nonZeroStepCount: nonZeroSubSteps,
              },
              bufferSubDataBytes: {
                p50: perStepSubBytes[Math.floor(perStepSubBytes.length * 0.5)],
                p95: perStepSubBytes[Math.floor(perStepSubBytes.length * 0.95)],
                min: perStepSubBytes[0],
                max: perStepSubBytes[perStepSubBytes.length - 1],
              },
              drawCallsPerStep: {
                p50: perStepDrawCalls[Math.floor(perStepDrawCalls.length * 0.5)],
                p95: perStepDrawCalls[Math.floor(perStepDrawCalls.length * 0.95)],
              },
              rafAfterRenderSnapshot: rafAfterRender,
            },
            batchK: batch,
            batchKWithDrawSubmit: batchWithDraw,
            atlasBefore: { pageCount: atlasBefore.pageCount, cachedGlyphs: atlasBefore.cachedGlyphs, version: atlasBefore.version },
            atlasAfter: { pageCount: atlasAfter.pageCount, cachedGlyphs: atlasAfter.cachedGlyphs, version: atlasAfter.version },
          };
        }, pureL1Check);

        await page.evaluate(() => { window.__textBatch.mountHudL1(); window.__textBatch.renderer.render(); });
        await page.waitForTimeout(40);
        const hudShotBuf = await stageLocator.screenshot({ type: 'png', animations: 'disabled', timeout: 20000 });
        fs.writeFileSync(path.join(REPORT_DIR, `hud-l1-dpr${dpr}.png`), hudShotBuf);

        const nonBgPanelCount = (() => {
          let c = 0;
          for (let i = 0; i < normalPng.data.length; i += 4) {
            const r = normalPng.data[i], g = normalPng.data[i + 1], b = normalPng.data[i + 2];
            if (Math.max(Math.abs(r - 14), Math.abs(g - 17), Math.abs(b - 28)) > 20) c += 1;
          }
          return c / (normalPng.width * normalPng.height);
        })();

        const dprSummary = {
          dpr,
          envInfo,
          scenario1Panel: {
            boxMaxAbsErrorPx: round(boxMaxAbsError, 4),
            boxTolerancePx: 0.5,
            boxAllPass,
            slots: slotsComparison,
            fullScreenshotPixelmatch: fullPanelDiff,
            premultiplyFringeCheck: fringeCheck,
            inkMassMeanRatio: round(slotsComparison.reduce((a, s) => a + (s.inkMassRatio || 0), 0) / slotsComparison.length, 4),
            inkMassMeanDiff: round(slotsComparison.reduce((a, s) => a + (s.inkMassDiff || 0), 0) / slotsComparison.length, 4),
            inkMassDiffMax: round(Math.max(...slotsComparison.map((s) => s.inkMassDiff || 0)), 4),
            meanAbsGrayDiffAvg: round(slotsComparison.reduce((a, s) => a + s.meanAbsGrayDiff, 0) / slotsComparison.length, 4),
            nonBackgroundFraction: round(nonBgPanelCount, 6),
          },
          scenarioMultiPage: {
            ...multiPageCheck,
            runsHaveNoMixedPages: runsHaveNoMixedPages && new Set(multiPageCheck.runs.map((r) => r.atlasPage)).size >= 2,
          },
          scenario3NegativeControl: {
            shiftPx: 3,
            shiftedSlotId: slotRects[0].id,
            shiftRenderInfo,
            slot0Neighborhood: {
              widthPx: negX1 - negX0,
              heightPx: negY1 - negY0,
              diffPixelsGt32: slot0DiffGt32,
              maxChannelDelta: maxDiff,
            },
            wholeCanvasDiff: wholeDiff,
            nonBackgroundFraction: round(nonBgPanelCount, 6),
            hasTeeth: slot0DiffGt32 > 100 && wholeDiff.diffPixelsGtThreshold > 100,
            nonEmptyScreenshotPass: nonBgPanelCount > 0.02,
          },
          scenario2HudL1: hudResult,
          screenshots: {
            panelIr: path.basename(irPngPath),
            panelDom: path.basename(domPngPath),
            panelCombined: path.basename(bothPngPath),
            hudL1: `hud-l1-dpr${dpr}.png`,
            negativeShift3px: path.basename(shiftedPngPath),
            multipage: `multipage-dpr${dpr}.png`,
          },
        };

        result.perDpr[`dpr${dpr}`] = dprSummary;
        result[`dpr${dpr}`] = dprSummary;
      } finally {
        await context.close();
      }
    }

    // Aggregate cross-DPR gates (explicit, never wash cross-engine AA with maxDelta<=2)
    const d1 = result.dpr1;
    const d2 = result.dpr2;
    result.gates = {
      boxLe0_5BothDpr: d1.scenario1Panel.boxAllPass && d2.scenario1Panel.boxAllPass,
      boxMaxAbsErrorBothDpr: Math.max(d1.scenario1Panel.boxMaxAbsErrorPx, d2.scenario1Panel.boxMaxAbsErrorPx),
      measureTextZeroInL1: [d1, d2].every((x) => x.scenario2HudL1.rafBurst.measureTextTotal === 0 && x.scenario2HudL1.batchK.measureTextDeltaTotal === 0),
      kernelCallsZero: [d1, d2].every((x) => x.scenario2HudL1.rafBurst.kernelCalls === 0),
      texSubImage2DZeroWhenNoMiss: [d1, d2].every((x) => x.scenario2HudL1.rafBurst.texSubImage2DTotal === 0 && x.scenario2HudL1.batchK.texSubImage2DDeltaTotal === 0),
      batchKPerSlotJsLe0_05: {
        dpr1Mean: d1.scenario2HudL1.batchK.perSlotJsMs.mean,
        dpr2Mean: d2.scenario2HudL1.batchK.perSlotJsMs.mean,
        passBothMean: d1.scenario2HudL1.batchK.perSlotJsMs.mean <= 0.05 && d2.scenario2HudL1.batchK.perSlotJsMs.mean <= 0.05,
        passBothP95: d1.scenario2HudL1.batchK.perSlotJsMs.p95 <= 0.05 && d2.scenario2HudL1.batchK.perSlotJsMs.p95 <= 0.05,
      },
      negativeControlTeethBothDpr: d1.scenario3NegativeControl.hasTeeth && d2.scenario3NegativeControl.hasTeeth,
      nonBackgroundOver2PctBothDpr: d1.scenario3NegativeControl.nonBackgroundFraction > 0.02 && d2.scenario3NegativeControl.nonBackgroundFraction > 0.02,
      premultiplyNoBlackFringeBothDpr: d1.scenario1Panel.premultiplyFringeCheck.pass && d2.scenario1Panel.premultiplyFringeCheck.pass,
      multiPageSplitVerifiedBothDpr: d1.scenarioMultiPage.runsHaveNoMixedPages && d2.scenarioMultiPage.runsHaveNoMixedPages,
      inkMassNote: 'Cross-engine Skia DOM vs WebGL2 textured quad comparison: report inkMassRatio/inkMassDiff and placement residuals honestly; do NOT apply internal target-A maxDelta<=2 gate.',
    };

    result.finishedAt = new Date().toISOString();
    writeJsonLf(REPORT_JSON, result);
    writeJsonLf(REPORT_ENV_JSON, {
      label: result.environmentLabel,
      runner: result.runner,
      dpr1Env: result.dpr1.envInfo,
      pageErrors,
      consoleErrors,
    });
    return result;
  } finally {
    if (browser) await browser.close();
    await closeServer(server);
  }
}

function runRemoteOrchestrated() {
  const stamp = `${Date.now()}-${process.pid}`;
  const remoteDir = `~/audit-work/m58-text-batch-${stamp}`;
  const localTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm58-text-batch-bundle-'));
  const bundleProto = path.join(localTmp, 'prototypes', 'text-batch');
  const bundleTools = path.join(localTmp, 'tools', 'text-batch');
  fs.mkdirSync(bundleProto, { recursive: true });
  fs.mkdirSync(bundleTools, { recursive: true });
  for (const file of fs.readdirSync(PROTO_DIR)) {
    fs.copyFileSync(path.join(PROTO_DIR, file), path.join(bundleProto, file));
  }
  fs.copyFileSync(fileURLToPath(import.meta.url), path.join(bundleTools, 'run-text-batch.mjs'));

  const ssh = (command, timeoutMs = 360000) => execFileSync('ssh', ['-o', 'BatchMode=yes', REMOTE_HOST, command], {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });

  try {
    ssh(`mkdir -p ${remoteDir}/prototypes/text-batch ${remoteDir}/tools/text-batch ${remoteDir}/reports/text-batch`);
    execFileSync('scp', ['-o', 'BatchMode=yes', '-r', bundleProto, `${REMOTE_HOST}:${remoteDir}/prototypes/`], { stdio: 'inherit', timeout: 60000 });
    execFileSync('scp', ['-o', 'BatchMode=yes', '-r', bundleTools, `${REMOTE_HOST}:${remoteDir}/tools/`], { stdio: 'inherit', timeout: 60000 });

    const remoteCmd = [
      `cd ${remoteDir}/tools/text-batch`,
      '&& NODE_PATH=/opt/audit-runner-tools/node_modules',
      'PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright',
      `timeout 300 ${REMOTE_LOCK_WRAPPER} node run-text-batch.mjs --local --report-dir ${remoteDir}/reports/text-batch`,
    ].join(' ');

    let stdout = '';
    let lastErr = null;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        stdout = ssh(remoteCmd, 360000);
        lastErr = null;
        break;
      } catch (error) {
        lastErr = error;
        if (error.status !== 75 || attempt === 4) throw error;
        console.log(`[m58] remote browser lock timeout (exit 75), retrying in 15s (attempt ${attempt + 1})`);
        execFileSync('node', ['-e', 'setTimeout(()=>{}, 15000)']);
      }
    }
    if (lastErr) throw lastErr;
    process.stdout.write(stdout);

    fs.mkdirSync(REPORT_DIR, { recursive: true });
    execFileSync('scp', ['-o', 'BatchMode=yes', `${REMOTE_HOST}:${remoteDir}/reports/text-batch/*`, REPORT_DIR], { stdio: 'inherit', timeout: 120000 });
    console.log(`[m58] Pulled reports into ${REPORT_DIR}`);
  } finally {
    ssh(`rm -rf ${remoteDir}`).toString();
    console.log(`[m58] Cleaned remote dir ${remoteDir}`);
    fs.rmSync(localTmp, { recursive: true, force: true });
    try {
      const leftover = ssh("ps -eo pid,args | grep -E 'm58-text-batch|chrome-headless-shell' | grep -v grep || true");
      if (leftover.trim()) console.log(`[m58] Note on remaining matching processes (shared machine check):\n${leftover}`);
      else console.log('[m58] Verified no leftover browser/runner processes on remote.');
    } catch { /* non-fatal */ }
  }
}

function main() {
  let parsed;
  try {
    parsed = parseRunnerArgs(CLI_ARGS, process.env);
  } catch (err) {
    if (err && err.code === 'E_USAGE') {
      console.error(err.message);
      process.exitCode = 2;
      return undefined;
    }
    throw err;
  }
  if (parsed.help) {
    console.log(USAGE);
    process.exitCode = 0;
    return undefined;
  }
  setReportDir(parsed.reportDir);
  if (parsed.mode === 'local') {
    return runLocalBrowser().then((res) => {
      console.log(JSON.stringify({ ok: true, gates: res.gates }, null, 2));
    }).catch((err) => {
      console.error(err && err.stack ? err.stack : err);
      process.exitCode = 1;
    });
  }
  runRemoteOrchestrated();
  return undefined;
}

const isMainModule = (() => {
  try {
    return process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isMainModule) {
  main();
}
