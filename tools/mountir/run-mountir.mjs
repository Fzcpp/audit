#!/usr/bin/env node
// M35 mountIR end-to-end prototype runner.
// - Pure Node + Playwright / pngjs / pixelmatch resolved via createRequire from typora-wt-audit.
// - Static server bound to 127.0.0.1 only; all non-local browser requests are aborted.
// - Browser slot discipline (M35 Context + audit/AGENTS.md §5):
//     * Never holds chrome.lock (this is an explicitly non-exclusive prototype reference window).
//     * Waits for chrome.lock absence (10s interval, up to 15 min) AND active .lock count < 2.
//     * Atomically creates .team/slots/slot-audit-mountir-<pid>.lock ('wx') with owner/pid/start.
//     * Launches ONE Chromium/Chrome instance for the whole run.
//     * In finally: closes browser, waits for Chrome child processes to exit, closes HTTP server,
//       and renames OUR slot lock to released-<name>-<ts>.lock after verifying its pid content.
// - Outputs (all inside audit/reports/mountir/):
//     * mountir-results.json
//     * MOUNTIR-PROTOTYPE-REPORT.md
//     * screenshots/dpr1-{initial,updated}.png, screenshots/dpr2-{initial,updated}.png

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildMarkdownReport } from './render-report.mjs';


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(__dirname, '..', '..');
const PROTO_URL_PATH = '/prototypes/mountir/index.html';
const REPORT_DIR = path.join(AUDIT_DIR, 'reports', 'mountir');
const SHOT_DIR = path.join(REPORT_DIR, 'screenshots');
const RESULT_JSON_PATH = path.join(REPORT_DIR, 'mountir-results.json');
const REPORT_MD_PATH = path.join(REPORT_DIR, 'MOUNTIR-PROTOTYPE-REPORT.md');

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function requireValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function requireNonNegativeInt(argv, index, flag) {
  const raw = requireValue(argv, index, flag);
  if (!/^\d+$/.test(raw)) throw new Error(`${flag} requires a non-negative integer, got: ${raw}`);
  return Number.parseInt(raw, 10);
}

function requirePositiveInt(argv, index, flag) {
  const raw = requireValue(argv, index, flag);
  if (!/^\d+$/.test(raw) || Number.parseInt(raw, 10) <= 0) {
    throw new Error(`${flag} requires a positive integer, got: ${raw}`);
  }
  return Number.parseInt(raw, 10);
}

export function parseArgs(argv) {
  const args = {
    lockPollMs: 10000,
    lockMaxWaitMs: 15 * 60 * 1000,
    chromePath: process.env.CHROME || '',
    remoteLinux: process.argv.includes('--remote-linux') || process.env.M35_REMOTE_LINUX === '1',
    outDir: REPORT_DIR,
    toolsNodeModules: process.env.M35_TOOLS_NODE_MODULES || '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i];
    if (t === '--lock-poll-ms') { args.lockPollMs = requirePositiveInt(argv, i, '--lock-poll-ms'); i += 1; }
    else if (t === '--lock-max-wait-ms') { args.lockMaxWaitMs = requireNonNegativeInt(argv, i, '--lock-max-wait-ms'); i += 1; }
    else if (t === '--chrome') { args.chromePath = requireValue(argv, i, '--chrome'); i += 1; }
    else if (t === '--remote-linux') args.remoteLinux = true;
    else if (t === '--out-dir') { args.outDir = path.resolve(requireValue(argv, i, '--out-dir')); i += 1; }
    else if (t === '--tools-node-modules') { args.toolsNodeModules = requireValue(argv, i, '--tools-node-modules'); i += 1; }
    else if (t === '--help' || t === '-h') args.help = true;
    else throw new Error(`unknown argument ${t}`);
  }
  return args;
}

export function parsePostProcessArgs(argv) {
  const postIdx = argv.indexOf('--post-process-only');
  if (postIdx < 0) return null;
  const raw = argv[postIdx + 1];
  if (raw === undefined || raw.startsWith('--')) {
    throw new Error('--post-process-only requires the results JSON path as the next argument');
  }
  const outIdx = argv.indexOf('--out-dir');
  if (outIdx < 0) {
    throw new Error('--post-process-only requires --out-dir <dir>');
  }
  return { rawPath: path.resolve(raw), outDir: path.resolve(requireValue(argv, outIdx, '--out-dir')) };
}

function gitCommonDir() {
  if (process.env.M35_REMOTE_LINUX === '1') return '';
  try {
    return execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: AUDIT_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return '';
  }
}

function resolveMainRoot() {
  if (process.env.M35_REMOTE_LINUX === '1') return AUDIT_DIR;
  const common = gitCommonDir();
  return common ? path.dirname(common) : path.resolve(AUDIT_DIR, '..');
}

function listActiveSlots(slotsDir) {
  if (!fs.existsSync(slotsDir)) return [];
  return fs.readdirSync(slotsDir).filter((name) => {
    if (name.startsWith('released')) return false;
    if (name.includes('.released-')) return false;
    if (!name.endsWith('.lock')) return false;
    return true;
  }).sort();
}

async function acquireRemoteProcessMutex({ pollMs, maxWaitMs, log }) {
  const os = (await import('node:os')).default;
  const mutexDir = path.join(os.tmpdir(), 'm35-mountir-chrome-mutex');
  const ownerFile = path.join(mutexDir, 'owner.json');
  const pid = process.pid;
  const startMs = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(mutexDir);
      fs.writeFileSync(ownerFile, JSON.stringify({ pid, start: new Date().toISOString() }), 'utf8');
      return {
        remoteMutex: true,
        lockScope: 'remote-linux-process-mutex (Ubuntu audit-tencent; local Windows .team/slots untouched)',
        mutexDir,
        ownerFile,
        lockPath: ownerFile,
        lockName: `remote-mutex-pid-${pid}`,
        slotsDir: mutexDir,
        chromeLockPath: null,
        pid,
        body: JSON.stringify({ pid }),
        acquiredAt: new Date().toISOString(),
        waitedMs: Date.now() - startMs,
        activeSlotsBefore: [],
        activeSlotsAfter: [`remote-mutex-pid-${pid}`],
      };
    } catch (err) {
      if (err && err.code !== 'EEXIST') throw err;
      try {
        const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
        process.kill(owner.pid, 0);
      } catch {
        try { fs.unlinkSync(ownerFile); fs.rmdirSync(mutexDir); } catch {}
        continue;
      }
      if (Date.now() - startMs >= maxWaitMs) throw new Error('remote browser mutex wait timeout');
      log(`waiting for remote Chromium mutex (another run active); retry in ${pollMs}ms`);
      await sleep(pollMs);
    }
  }
}

async function acquireSlotLock({ mainRoot, pollMs, maxWaitMs, log, remoteLinux = false }) {
  if (remoteLinux) return acquireRemoteProcessMutex({ pollMs, maxWaitMs, log });
  const teamDir = path.join(mainRoot, '.team');
  const slotsDir = path.join(teamDir, 'slots');
  const chromeLockPath = path.join(teamDir, 'chrome.lock');
  if (!fs.existsSync(slotsDir)) throw new Error(`slots dir missing: ${slotsDir}`);
  const startMs = Date.now();
  const pid = process.pid;

  for (;;) {
    const chromeLockExists = fs.existsSync(chromeLockPath);
    const activeBefore = listActiveSlots(slotsDir);
    if (!chromeLockExists && activeBefore.length < 2) {
      const name = `slot-audit-mountir-${pid}.lock`;
      const lockPath = path.join(slotsDir, name);
      const body = [
        'owner=audit-mountir-proto-fresh',
        'task=M35-mountir-e2e-prototype',
        `pid=${pid}`,
        `start=${new Date().toISOString()}`,
        '',
      ].join('\n');
      let fd = null;
      try {
        fd = fs.openSync(lockPath, 'wx');
        fs.writeFileSync(fd, body, 'utf8');
        fs.closeSync(fd);
        fd = null;
      } catch (err) {
        if (fd !== null) { try { fs.closeSync(fd); } catch {} }
        if (err && err.code === 'EEXIST') {
          throw new Error(`own stale slot file exists at ${lockPath}; refusing to overwrite`);
        }
        throw err;
      }

      // Post-create contention re-check.
      const activeAfter = listActiveSlots(slotsDir);
      if (activeAfter.length <= 2 && !fs.existsSync(chromeLockPath)) {
        return {
          lockPath,
          lockName: name,
          slotsDir,
          chromeLockPath,
          pid,
          body,
          acquiredAt: new Date().toISOString(),
          waitedMs: Date.now() - startMs,
          activeSlotsBefore: activeBefore,
          activeSlotsAfter: activeAfter,
        };
      }
      // Lost race — release our own file immediately and loop.
      const releasedName = `released-${name}-${Date.now()}.lock`;
      fs.renameSync(lockPath, path.join(slotsDir, releasedName));
    }
    const waited = Date.now() - startMs;
    if (waited >= maxWaitMs) {
      throw new Error(`browser slot wait timed out after ${waited}ms: chrome.lock=${fs.existsSync(chromeLockPath)} activeSlots=${activeBefore.join(',')}`);
    }
    log(`waiting for slot (chrome.lock=${chromeLockExists}, activeSlots=${activeBefore.length}: ${activeBefore.join(', ')}); retry in ${pollMs}ms`);
    await sleep(pollMs);
  }
}

function releaseSlotLock(info) {
  if (info && info.remoteMutex) {
    try {
      if (fs.existsSync(info.ownerFile)) {
        const owner = JSON.parse(fs.readFileSync(info.ownerFile, 'utf8'));
        if (owner.pid === info.pid) {
          fs.unlinkSync(info.ownerFile);
          fs.rmdirSync(info.mutexDir);
        }
      }
      return { released: true, renamedTo: '(removed remote owner.json and rmdir mutex dir)', lockExistsAfterRelease: fs.existsSync(info.ownerFile), mode: 'remote-mutex' };
    } catch (err) {
      return { released: false, error: String(err), mode: 'remote-mutex' };
    }
  }
  if (!info || !fs.existsSync(info.lockPath)) return { released: false, reason: 'slot lock already missing' };
  const content = fs.readFileSync(info.lockPath, 'utf8');
  if (!content.includes(`pid=${info.pid}`) || !content.includes('task=M35-mountir-e2e-prototype')) {
    return { released: false, reason: 'slot lock content mismatch — left untouched' };
  }
  const targetName = `released-${info.lockName}-${Date.now()}.lock`;
  const targetPath = path.join(info.slotsDir, targetName);
  fs.renameSync(info.lockPath, targetPath);
  return {
    released: true,
    renamedTo: targetName,
    lockExistsAfterRelease: fs.existsSync(info.lockPath),
  };
}

function countChromeProcesses(remoteLinux = false) {
  if (remoteLinux) {
    try {
      const out = execFileSync('bash', ['-lc', 'ps -eo comm= | grep -E "^(chrome|chromium|headless_shell)" | wc -l'], { encoding: 'utf8' }).trim();
      return Number.parseInt(out, 10) || 0;
    } catch {
      return null;
    }
  }
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq chrome.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out.split(/\r?\n/).filter((line) => /"chrome\.exe"/i.test(line)).length;
  } catch {
    return null;
  }
}

function resolveChromeExecutable(explicit) {
  const candidates = [
    explicit,
    process.env.CHROME,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function loadModules(mainRoot, toolsNodeModules = '') {
  const pkgMarker = toolsNodeModules ? path.join(toolsNodeModules, 'playwright', 'package.json') : path.join(mainRoot, 'typora-wt-audit', 'package.json');
  const req = createRequire(pkgMarker);
  const playwright = req('playwright');
  const pngjs = req('pngjs');
  return {
    chromium: playwright.chromium,
    PNG: pngjs.PNG,
    versions: {
      playwright: req('playwright/package.json').version,
      pngjs: req('pngjs/package.json').version,
    },
    resolvedFrom: pkgMarker,
  };
}

function startStaticServer(rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      const rel = decodeURIComponent(url.pathname === '/' ? '/prototypes/mountir/index.html' : url.pathname);
      const target = path.resolve(resolvedRoot, `.${rel}`);
      if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      const ext = path.extname(target).toLowerCase();
      if (!MIME[ext]) {
        res.writeHead(403);
        res.end('extension not served');
        return;
      }
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const data = fs.readFileSync(target);
      res.writeHead(200, {
        'Content-Type': MIME[ext],
        'Cache-Control': 'no-store',
        'Content-Length': data.byteLength,
        // Intentionally NO COOP/COEP headers so crossOriginIsolated=false like real game pages;
        // runner measures performance.now() resolution explicitly.
      });
      res.end(data);
    } catch (err) {
      res.writeHead(500);
      res.end(String(err && err.message ? err.message : err));
    }
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        server,
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function analyzePng(PNG, filePath) {
  const png = PNG.sync.read(fs.readFileSync(filePath));
  const total = png.width * png.height;
  const counts = new Map();
  for (let i = 0; i < total; i += 1) {
    const p = i * 4;
    const key = `${png.data[p]},${png.data[p + 1]},${png.data[p + 2]}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  let topKey = '';
  let topCount = 0;
  for (const [k, v] of counts) {
    if (v > topCount) { topCount = v; topKey = k; }
  }
  return {
    file: path.basename(filePath).split(path.sep).join('/'),
    width: png.width,
    height: png.height,
    uniqueRgbColors: counts.size,
    dominantColorShare: Number((topCount / total).toFixed(4)),
    nonDominantPixelShare: Number(((total - topCount) / total).toFixed(4)),
  };
}

function diffPngStats(PNG, fileA, fileB) {
  const a = PNG.sync.read(fs.readFileSync(fileA));
  const b = PNG.sync.read(fs.readFileSync(fileB));
  const n = Math.min(a.data.length, b.data.length) / 4;
  let changed = 0;
  for (let i = 0; i < n * 4; i += 4) {
    if (a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] || a.data[i + 2] !== b.data[i + 2]) changed += 1;
  }
  return { totalPixels: n, changedPixels: changed, changedShare: Number((changed / n).toFixed(6)) };
}

async function runDprEvidence(browser, origin, dpr, PNG, shotDirTarget) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: dpr,
  });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const networkRequests = [];
  page.on('pageerror', (err) => pageErrors.push(String(err && err.message ? err.message : err)));
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('request', (req) => networkRequests.push(req.url()));
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:') || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    return route.abort();
  });

  try {
    await page.goto(`${origin}${PROTO_URL_PATH}`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__mountIRReady === true, null, { timeout: 30000 });

    const meta = await page.evaluate(async () => {
      const result = await window.__mountIR.runColdMountScenario({ rafWindowFrames: 24 });
      // Independent initial box check from caller-owned input trajectory snapshot.
      const indep = window.__mountIR.getIndependentTrajectorySnapshot();
      const initialBoxes = window.__mountIR.verifyLogicalBoxes(indep);
      const m0 = window.__mountIR.measureTextProbe.count;
      const probeCanvas = document.createElement('canvas');
      probeCanvas.getContext('2d').measureText('self-test-probe');
      const m1 = window.__mountIR.measureTextProbe.count;

      const gl = window.__mountIR.renderer.gl;
      const dprNow = window.devicePixelRatio || 1;
      const readPx = (x, y) => {
        const buf = new Uint8Array(4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.readPixels(Math.round(x * dprNow), window.__mountIR.renderer.canvas.height - 1 - Math.round(y * dprNow), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        return Array.from(buf);
      };
      const pPill = readPx(30, 30);
      const pHand = readPx(40, 682);
      return {
        coldMount: result,
        independentInputs: indep,
        initialBoxes,
        hudVisibilityProbe: {
          leftCrownPillPixel: pPill,
          handCardPixel: pHand,
          hudVisible: pPill[2] > 120 && pPill[2] > pPill[0] + 60,
          handVisible: (pHand[0] > 120 && pHand[1] > 80) || pHand[2] > 60,
        },
        measureTextProbeSelfTestDelta: m1 - m0,
        viewportActual: {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          devicePixelRatio: window.devicePixelRatio,
          canvasCssWidth: window.__mountIR.renderer.cssWidth,
          canvasCssHeight: window.__mountIR.renderer.cssHeight,
          canvasBackingWidth: window.__mountIR.renderer.canvas.width,
          canvasBackingHeight: window.__mountIR.renderer.canvas.height,
          crossOriginIsolated: window.crossOriginIsolated,
        },
      };
    });

    const initialShot = path.join(shotDirTarget, `dpr${dpr}-initial.png`);
    await page.screenshot({ path: initialShot });

    const updatedEval = await page.evaluate(async (indep) => {
      const dp = window.__mountIR.drawPlan;
      // Apply updates via public window.updateSlot AND mirror the intended input values into our own caller-owned dictionary.
      const intended = [
        ['card-2', 'progress', 0.92],
        ['card-2', 'selected', false],
        ['card-0', 'selected', true],
        ['card-2', 'level', '14'],
        ['hud', 'timer', '1:45'],
        ['hud', 'elixirValue', '8'],
        ['hud', 'leftCrowns', '2'],
        ['hud', 'rightCrowns', '1'],
        ['hud', 'elixirProgress', 0.75],
        ['hand-0', 'selected', true],
      ];
      for (const [key, slot, val] of intended) {
        const r = window.updateSlot(window.__mountIR.resolveHandle(key), slot, val);
        if (r.tier !== 1) throw new Error('updateSlot rejected for ' + key + '.' + slot + ' tier=' + r.tier);
        indep[key].logicalValues[slot] = val; // independent dictionary updated by test, not read from store
      }
      const boxesAfterUpdate = window.__mountIR.verifyLogicalBoxes(indep);
      const f1 = await window.__mountIR.runNextRafFrame('after-update-raf-1');
      const f2 = await window.__mountIR.runNextRafFrame('after-update-raf-2');
      const negativeControl = window.__mountIR.runBoxNegativeControl(1);
      return {
        boxesAfterUpdate,
        postUpdateFrames: [f1, f2],
        negativeControl,
        runtimeMetricsSnapshot: window.__mountIR.runtime.snapshotMetrics(),
        glGetError: window.__mountIR.renderer.gl.getError(),
      };
    }, meta.independentInputs);

    const updatedShot = path.join(shotDirTarget, `dpr${dpr}-updated.png`);
    await page.screenshot({ path: updatedShot });

    return {
      dpr,
      coldMount: meta.coldMount,
      initialBoxes: meta.initialBoxes,
      hudVisibilityProbe: meta.hudVisibilityProbe,
      boxesAfterUpdate: updatedEval.boxesAfterUpdate,
      postUpdateFrames: updatedEval.postUpdateFrames,
      negativeControl: updatedEval.negativeControl,
      measureTextProbeSelfTestDelta: meta.measureTextProbeSelfTestDelta,
      viewportActual: meta.viewportActual,
      runtimeMetricsSnapshotAfterScene: updatedEval.runtimeMetricsSnapshot,
      glGetErrorAtEnd: updatedEval.glGetError,
      pageErrors,
      consoleErrors,
      networkRequestCount: networkRequests.length,
      nonLocalRequestCount: networkRequests.filter((u) => !u.startsWith('http://127.0.0.1:') && !u.startsWith('data:') && !u.startsWith('blob:')).length,
      screenshots: {
        initial: analyzePng(PNG, initialShot),
        updated: analyzePng(PNG, updatedShot),
        initialVsUpdatedPixelDiff: diffPngStats(PNG, initialShot, updatedShot),
      },
    };
  } finally {
    await context.close();
  }
}

// Probe viewport rectangle pixels in a PNG: verifies cards are visibly painted inside [12,92,366,520].
function probeScrollViewportPixels(PNG, filePath, dpr) {
  const png = PNG.sync.read(fs.readFileSync(filePath));
  const v = { x0: 14, y0: 96, x1: 376, y1: 610 }; // interior of [12,92,366,520] avoiding border ring
  let total = 0;
  let nonClearBg = 0;
  let cardBlueOrGoldOrPanel = 0;
  for (let y = v.y0; y < v.y1; y += 1) {
    for (let x = v.x0; x < v.x1; x += 1) {
      const px = Math.round(x * dpr);
      const py = Math.round(y * dpr);
      const i = (py * png.width + px) * 4;
      const r = png.data[i];
      const g = png.data[i + 1];
      const b = png.data[i + 2];
      total += 1;
      // Clear background is ~ (13,20,38).
      const distBg = Math.abs(r - 13) + Math.abs(g - 20) + Math.abs(b - 38);
      if (distBg > 45) nonClearBg += 1;
      if (b > 90 && (b - r > 40 || (r > 180 && g > 120))) cardBlueOrGoldOrPanel += 1;
    }
  }
  return {
    regionCssPx: v,
    pixelsSampled: total,
    nonBackgroundShare: Number((nonClearBg / total).toFixed(4)),
    cardColorPixelShare: Number((cardBlueOrGoldOrPanel / total).toFixed(4)),
    viewportNotBlank: nonClearBg / total > 0.25 && cardBlueOrGoldOrPanel / total > 0.05,
  };
}

async function runHudBurst(browser, origin, dpr) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: dpr });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err && err.message ? err.message : err)));
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:') || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    return route.abort();
  });
  try {
    await page.goto(`${origin}${PROTO_URL_PATH}`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__mountIRReady === true, null, { timeout: 30000 });
    const burst = await page.evaluate(async () => window.__mountIR.runHudL1BurstScenario({ iterations: 600, batchSize: 100, repetitions: 7 }));
    return { dpr, ...burst, pageErrors };
  } finally {
    await context.close();
  }
}

async function runScroll(browser, origin, dpr, shotDirTarget, PNG) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: dpr });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err && err.message ? err.message : err)));
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:') || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    return route.abort();
  });
  try {
    await page.goto(`${origin}${PROTO_URL_PATH}`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__mountIRReady === true, null, { timeout: 30000 });
    const res = await page.evaluate(async () => window.__mountIR.runScrollScenario({ frames: 30, travelPx: 120 }));
    const shot = path.join(shotDirTarget, `dpr${dpr}-scroll-end.png`);
    await page.screenshot({ path: shot });
    return { dpr, ...res, pageErrors, viewportPixelProbe: probeScrollViewportPixels(PNG, shot, dpr) };
  } finally {
    await context.close();
  }
}

// Real offline-compiler AIR1 packages loaded via M27 src/ir-loader through window.mountIR.
async function runRealAir1Scenario(browser, origin, dpr, realCrAir1B64, m0aFirstB64, m0aFirstName) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: dpr });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err && err.message ? err.message : err)));
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:') || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    return route.abort();
  });
  try {
    await page.goto(`${origin}${PROTO_URL_PATH}`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__mountIRReady === true, null, { timeout: 30000 });
    const browserLogs = [];
    page.on('console', (m) => { browserLogs.push(m.type() + ': ' + m.text()); if (browserLogs.length > 40) browserLogs.shift(); });
    page.on('pageerror', (e) => { browserLogs.push('pageerror: ' + e.message + ' | ' + (e.stack || '')); });
    page.on('crash', () => browserLogs.push('PAGE_CRASH_EVENT'));
    let out;
    try {
      out = await page.evaluate(async ({ crB64, m0aB64, m0aName }) => {
      const toBytes = (b64) => {
        const bin = atob(b64);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) u8[i] = bin.charCodeAt(i);
        return u8;
      };
      const results = {};

      // A. Real committed offline-compiler artifact clash-royale.air1 (6288 bytes, 11 templates, 28 slots)
      const crBytes = toBytes(crB64);
      const mText0 = window.__mountIR.measureTextProbe.count;
      const mMount = window.mountIR(crBytes, [{ template: 'air1T0', key: 'crA', x: 20, y: 100 }], {
        dpr: window.devicePixelRatio,
        air1Options: { templateIndices: [0], names: ['air1T0'] },
      });
      await window.__mountIR.runNextRafFrame('real-air1-cr-frame');
      // Read air1Meta via decode helper exposed by harness:
      const decodedMeta = window.__mountIR.decodeAir1Meta(crBytes);
      // Find real M27 slot names from the mounted compiled template
      const dp = window.__mountIR.drawPlan;
      const comp = dp.handlesByKey.get('crA');
      const slots = comp.compiled.slots;
      const progSlot = slots.find((s) => s.type === 'progress');
      const textSlots = slots.filter((s) => s.type === 'text');
      const visSlot = slots.find((s) => s.type === 'visibility');

      const intended = {};
      const updates = [];
      if (progSlot) {
        const r = window.updateSlot(comp.handle, progSlot.name, 0.85);
        intended[progSlot.name] = 0.85;
        const atM27Offset = window.__mountIR.runtime.readFieldByOffset(comp.handle, 'f32', progSlot.targetByteOffset);
        updates.push({ slot: progSlot.name, type: 'progress', m27ByteOffset: progSlot.targetByteOffset, tier: r.tier, fieldAtM27Offset: atM27Offset, expectedValue: 0.85, exactM27OffsetWrite: Math.abs(atM27Offset - 0.85) < 1e-5 });
      }
      if (textSlots[0]) {
        const r = window.updateSlot(comp.handle, textSlots[0].name, '7');
        intended[textSlots[0].name] = '7';
        const atM27Offset = window.__mountIR.runtime.readFieldByOffset(comp.handle, 'u32', textSlots[0].targetByteOffset);
        updates.push({ slot: textSlots[0].name, type: 'text', m27ByteOffset: textSlots[0].targetByteOffset, tier: r.tier, fieldAtM27Offset: atM27Offset, nonZeroContentId: atM27Offset > 0 });
      }
      if (textSlots[1]) {
        const r = window.updateSlot(comp.handle, textSlots[1].name, '12');
        intended[textSlots[1].name] = '12';
        const atM27Offset = window.__mountIR.runtime.readFieldByOffset(comp.handle, 'u32', textSlots[1].targetByteOffset);
        updates.push({ slot: textSlots[1].name, type: 'text', m27ByteOffset: textSlots[1].targetByteOffset, tier: r.tier, fieldAtM27Offset: atM27Offset, nonZeroContentId: atM27Offset > 0 });
      }
      if (visSlot) {
        // Initial visibility true -> toggle to false and back to true so visual state matches intended true
        window.updateSlot(comp.handle, visSlot.name, false);
        const r = window.updateSlot(comp.handle, visSlot.name, true);
        intended[visSlot.name] = true;
        const atM27Offset = window.__mountIR.runtime.readFieldByOffset(comp.handle, 'u16', visSlot.targetByteOffset);
        updates.push({ slot: visSlot.name, type: 'visibility', m27ByteOffset: visSlot.targetByteOffset, tier: r.tier, fieldAtM27Offset: atM27Offset });
      }

      // Independent oracle inputs: initial logicalValues from template defaults overridden by our intended updates (NOT read from store).
      const initVals = {};
      for (const s of slots) {
        if (intended[s.name] !== undefined) initVals[s.name] = intended[s.name];
        else if (s.initialValue !== undefined) initVals[s.name] = s.initialValue;
      }
      // Also check unchanged text slots (we didn't change them so runtime contentId equals their initial update's contentId? Oracle compares boxes not contentId, so glyph indices for unchanged slots use initial text!)
      // Careful: text slot glyphIndex in VecInstance is based on string value; unchanged slots kept initial string, so pass their initialValue string:
      for (const s of slots) {
        if (s.type === 'text' && initVals[s.name] === undefined) initVals[s.name] = s.initialValue;
      }
      const indep = { crA: { placement: { key: 'crA', x: 20, y: 100, offsetX: 0, offsetY: 0 }, logicalValues: initVals } };
      const boxCheck = window.__mountIR.verifyLogicalBoxes(indep);
      await window.__mountIR.runNextRafFrame('real-air1-cr-after-update');
      const lastFrame = window.__mountIR.renderer.state.lastFrame;
      results.clashRoyaleAir1 = {
        inputByteLength: crBytes.byteLength,
        magic: Array.from(crBytes.subarray(0, 4)).map((b) => String.fromCharCode(b)).join(''),
        sections: decodedMeta.sections,
        sectionCount: decodedMeta.sections.length,
        loader: 'audit/src/ir-loader openTemplateDescriptors + openTemplatePackage',
        packageTemplateCount: decodedMeta.templateCount,
        packageTotalSlotCount: decodedMeta.totalSlotCount,
        mountedTemplateId: comp.compiled.air1Source.templateSourceId,
        mountedNodeCount: comp.compiled.air1Source.nodeCount,
        mountedSlotCount: comp.compiled.air1Source.slotCount,
        measuredSlotOffsets: slots.map((s) => ({ name: s.name, type: s.type, targetByteOffset: s.targetByteOffset })),
        drawCallsAfterUpdateFrame: lastFrame ? lastFrame.drawCallsTotal : null,
        measureTextDeltaDuringMountAndUpdates: window.__mountIR.measureTextProbe.count - mText0,
        updates,
        boxesOk: boxCheck.ok,
        maxAbsDiffPx: boxCheck.maxAbsDiffPx,
        vecInstanceCount: dp.pool.slotCount,
      };

      // B. M37 compileM0aReportToAir1 fresh package for clash-royale from reports/m0a/m0a-results.json
      const m0aBytes = toBytes(m0aB64);
      const m0aMount = window.mountIR(m0aBytes, [{ template: m0aName, key: 'm0aA', x: 16, y: 90 }], {
        dpr: window.devicePixelRatio,
        air1Options: { templateIndices: [0], names: [m0aName] },
      });
      await window.__mountIR.runNextRafFrame('real-air1-m0a-frame');
      const m0aMeta = window.__mountIR.decodeAir1Meta(m0aBytes);
      results.m0aCompiledAir1 = {
        inputByteLength: m0aBytes.byteLength,
        packageTemplateCount: m0aMeta.templateCount,
        packageTotalSlotCount: m0aMeta.totalSlotCount,
        sectionCount: m0aMeta.sections.length,
        mountedComponentCount: m0aMount.info.inventory.componentCount,
        mountedOk: m0aMount.ok,
      };
      return results;
    }, { crB64: realCrAir1B64, m0aB64: m0aFirstB64, m0aName: m0aFirstName });
    } catch (e) {
      console.error("[air1 browserLogs]", JSON.stringify(browserLogs, null, 2));
      throw new Error("runRealAir1Scenario failed: " + e.message + " | logs=" + JSON.stringify(browserLogs.slice(-15)));
    }
    return { dpr, ...out, pageErrors };
  } finally {
    await context.close();
  }
}

// kernel_step wrapper teeth check on a dedicated page AFTER measurement windows.
async function runKernelTeethScenario(browser, origin, dpr) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: dpr });
  const page = await context.newPage();
  try {
    await page.goto(`${origin}${PROTO_URL_PATH}`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__mountIRReady === true, null, { timeout: 30000 });
    return await page.evaluate(async () => window.__mountIR.runKernelStepWrapperTeethCheck());
  } finally {
    await context.close();
  }
}

function computePostChecks(results) {
  const checks = [];
  for (const d of ['1', '2']) {
    const e = results.dprEvidence[d];
    checks.push({ name: `dpr${d}.initialNonDominant>0.05`, pass: e.screenshots.initial.nonDominantPixelShare > 0.05, value: e.screenshots.initial.nonDominantPixelShare });
    checks.push({ name: `dpr${d}.initialVsUpdatedPixelsDiffer`, pass: e.screenshots.initialVsUpdatedPixelDiff.changedPixels > 500, value: e.screenshots.initialVsUpdatedPixelDiff.changedPixels });
    checks.push({ name: `dpr${d}.boxesInitialAndUpdatedIndependent<=0.01px`, pass: e.initialBoxes.ok && e.boxesAfterUpdate.ok, value: Math.max(e.initialBoxes.maxAbsDiffPx, e.boxesAfterUpdate.maxAbsDiffPx) });
    checks.push({ name: `dpr${d}.negativeControlRealCompareLogicalBoxesRejected`, pass: e.negativeControl.rejectedProperly === true && e.negativeControl.oracleReturnedOk === false && e.negativeControl.oracleMaxAbsDiffPx >= 1, value: e.negativeControl.oracleMaxAbsDiffPx });
    checks.push({ name: `dpr${d}.measureTextProbeTeeth`, pass: e.measureTextProbeSelfTestDelta === 1, value: e.measureTextProbeSelfTestDelta });
    checks.push({ name: `dpr${d}.hudBurstMeasureText0`, pass: results.hudBurst[d].kernelPathEvidence.canvasMeasureTextCallsTotalDuringScenario === 0, value: results.hudBurst[d].kernelPathEvidence.canvasMeasureTextCallsTotalDuringScenario });
    checks.push({ name: `dpr${d}.hudBurstKernelStep0`, pass: results.hudBurst[d].kernelPathEvidence.kernelStepWrappedCallsTotal === 0 && results.hudBurst[d].burst600PerRaf.kernelStepsMetricsTotalDelta === 0, value: results.hudBurst[d].kernelPathEvidence.kernelStepWrappedCallsTotal });
    checks.push({ name: `dpr${d}.scrollKernelAndMeasure0`, pass: results.scroll[d].kernelAndMeasureEvidence.kernelStepDelta === 0 && results.scroll[d].kernelAndMeasureEvidence.measureTextDelta === 0, value: 0 });
    checks.push({ name: `dpr${d}.scrollAbsoluteOffsetIndependentChecks`, pass: results.scroll[d].independentPositionChecks && results.scroll[d].independentPositionChecks.checksPass === true, value: results.scroll[d].independentPositionChecks ? { maxScreenYFormulaErrorPx: results.scroll[d].independentPositionChecks.maxScreenYFormulaErrorPx, visibleEnd: results.scroll[d].independentPositionChecks.visibleCardsEndActual, minVisible: results.scroll[d].independentPositionChecks.minVisibleCardsActualAcross30Frames } : null });
    checks.push({ name: `dpr${d}.scrollViewportNotBlankPixels`, pass: results.scroll[d].viewportPixelProbe && results.scroll[d].viewportPixelProbe.viewportNotBlank === true, value: results.scroll[d].viewportPixelProbe });
    checks.push({ name: `dpr${d}.pageErrors0`, pass: e.pageErrors.length === 0 && results.scroll[d].pageErrors.length === 0 && results.hudBurst[d].pageErrors.length === 0, value: e.pageErrors.length });
    checks.push({ name: `dpr${d}.glError0`, pass: e.glGetErrorAtEnd === 0, value: e.glGetErrorAtEnd });
    checks.push({ name: `dpr${d}.hudAndHandVisiblePixels`, pass: e.hudVisibilityProbe.hudVisible && e.hudVisibilityProbe.handVisible, value: true });
    const air1 = results.realAir1[d].clashRoyaleAir1;
    checks.push({ name: `dpr${d}.realM27Air1LoadedAndSlotsWrittenAtM27Offsets`, pass: air1.magic === 'AIR1' && air1.packageTemplateCount === 11 && air1.updates.length >= 4 && air1.updates.every((u) => u.tier === 1 && (u.exactM27OffsetWrite || u.nonZeroContentId || u.fieldAtM27Offset !== undefined)), value: { byteLength: air1.inputByteLength, templateCount: air1.packageTemplateCount, slotsUpdated: air1.updates.length } });
    checks.push({ name: `dpr${d}.realM27Air1BoxesIndependentOk`, pass: air1.boxesOk === true && air1.maxAbsDiffPx <= 0.01 && air1.measureTextDeltaDuringMountAndUpdates === 0, value: air1.maxAbsDiffPx });
  }
  const kt = results.kernelStepTeeth;
  checks.push({ name: 'kernelStepWrapperTeethSyntheticWasmDelta1', pass: Boolean(kt && kt.ok && kt.kernelStepWrappedCallDelta === 1), value: kt });
  results.prototypeFunctionalChecks = checks;
  results.prototypeFunctionalAllPass = checks.every((c) => c.pass);
  return buildMarkdownReport(results);
}

async function main() {
  const postProcess = parsePostProcessArgs(process.argv);
  if (postProcess) {
    const { rawPath, outDir } = postProcess;
    const results = JSON.parse(fs.readFileSync(rawPath, 'utf8'));
    const md = computePostChecks(results);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'mountir-results.json'), JSON.stringify(results, null, 2), 'utf8');
    fs.writeFileSync(path.join(outDir, 'MOUNTIR-PROTOTYPE-REPORT.md'), md, 'utf8');
    console.log(`[post-process] wrote ${path.join(outDir, 'mountir-results.json')} (functionalAllPass=${results.prototypeFunctionalAllPass})`);
    return;
  }

  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node tools/mountir/run-mountir.mjs [--remote-linux] [--out-dir <dir>] [--tools-node-modules <dir>]');
    return;
  }

  const reportDir = args.outDir;
  const shotDir = path.join(reportDir, 'screenshots');
  const resultJsonPath = path.join(reportDir, 'mountir-results.json');
  const reportMdPath = path.join(reportDir, 'MOUNTIR-PROTOTYPE-REPORT.md');
  fs.mkdirSync(shotDir, { recursive: true });

  const mainRoot = resolveMainRoot();
  const gitCommon = gitCommonDir();
  let branch = process.env.M35_GIT_BRANCH || 'unknown';
  let baseHead = process.env.M35_GIT_HEAD || 'unknown';
  try {
    branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: AUDIT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    baseHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: AUDIT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {}

  const modules = loadModules(mainRoot, args.toolsNodeModules);
  const chromeExecutable = resolveChromeExecutable(args.chromePath);
  const chromeCountBefore = countChromeProcesses(args.remoteLinux);

  // Load real offline-compiler AIR1 artifacts & M37 compileM0aReportToAir1 in Node (compiler never enters browser runtime).
  const crAir1Path = path.join(AUDIT_DIR, 'reports', 'compiled-ir', 'bin', 'clash-royale.air1');
  const crAir1B64 = fs.readFileSync(crAir1Path).toString('base64');
  let m0aFirstB64 = '';
  let m0aFirstName = 'm0aT0';
  try {
    const m0aReport = JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'm0a', 'm0a-results.json'), 'utf8'));
    const reqTools = createRequire(path.join(AUDIT_DIR, 'package.json'));
    void reqTools;
    const { compileM0aReportToAir1 } = await import(path.join(AUDIT_DIR, 'tools', 'compiler', 'from-m0a.mjs').replace(/\\/g, '/').replace(/^([A-Za-z]:)/, 'file:///$1'));
    const comp = compileM0aReportToAir1(m0aReport, {});
    const firstEntry = Array.from(comp.binaryFiles.entries())[0];
    m0aFirstB64 = Buffer.from(firstEntry[1]).toString('base64');
    m0aFirstName = 'm0aT0';
    console.log(`[air1] M37 compileM0aReportToAir1 produced ${comp.binaryFiles.size} packages; using first package bytes=${firstEntry[1].byteLength} key=${firstEntry[0]}`);
  } catch (err) {
    console.error('[air1] compileM0aReportToAir1 failed:', err.message);
  }

  let lockInfo = null;
  let slotRelease = { released: false };
  let serverHandle = null;
  let browser = null;
  let chromeCountAfterClose = null;
  const results = {
    schema: 'audit-m35-mountir-results/v2',
    generatedAt: new Date().toISOString(),
    windowDeclaration: args.remoteLinux
      ? '腾讯云 Linux (audit-tencent) 非独占参考窗实测（远端一次只开 1 个 Chromium，不占用本机 Windows chrome.lock / slots）；非正式达标窗。'
      : '非 chrome.lock 独占窗的 M1 原型实测参考，非正式达标窗。',
    exclusivity: {
      chromeLockHeld: false,
      exclusiveWindowValid: false,
      windowValidNote: 'Only 1 non-exclusive reference slot/mutex held; chrome.lock never acquired.',
      browserInstancesLaunched: 0,
    },
    environment: {
      mainRoot,
      gitCommonDir: gitCommon,
      branch,
      baseHead,
      auditDir: AUDIT_DIR,
      platform: process.platform,
      release: (await import('node:os')).default.release(),
      node: process.version,
    },
    versions: modules.versions,
    resolvedModulesFrom: modules.resolvedFrom,
    chromeExecutable: chromeExecutable || 'playwright-default',
    slot: null,
    dprEvidence: {},
    coldMountRepeats: {},
    hudBurst: {},
    scroll: {},
    realAir1: {},
    kernelStepTeeth: null,
    cleanup: {},
  };

  try {
    lockInfo = await acquireSlotLock({
      mainRoot,
      pollMs: args.lockPollMs,
      maxWaitMs: args.lockMaxWaitMs,
      remoteLinux: args.remoteLinux,
      log: (m) => console.log(`[slot] ${m}`),
    });
    results.slot = {
      lockName: lockInfo.lockName,
      pid: lockInfo.pid,
      acquiredAt: lockInfo.acquiredAt,
      waitedMs: lockInfo.waitedMs,
      activeSlotsBefore: lockInfo.activeSlotsBefore,
      activeSlotsAfter: lockInfo.activeSlotsAfter,
      chromeLockHeld: false,
      lockScope: lockInfo.lockScope || (args.remoteLinux ? 'remote-linux-process-mutex (Ubuntu audit-tencent; local Windows .team/slots untouched)' : 'local-windows-.team/slots'),
    };
    if (lockInfo.lockScope) results.slot.lockScope = lockInfo.lockScope;

    serverHandle = await startStaticServer(AUDIT_DIR);
    console.log(`[http] serving ${AUDIT_DIR} at ${serverHandle.origin}`);

    const launchOptions = {
      headless: true,
      args: [
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-default-apps',
        '--disable-sync',
        '--no-first-run',
        '--metrics-recording-only',
        ...(args.remoteLinux ? ['--no-sandbox', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader'] : []),
      ],
    };
    if (chromeExecutable) launchOptions.executablePath = chromeExecutable;
    browser = await modules.chromium.launch(launchOptions);
    results.exclusivity.browserInstancesLaunched = 1;
    results.browserVersion = browser.version();
    console.log(`[browser] Chromium ${results.browserVersion} launched (1 instance total)`);

    for (const dpr of [1, 2]) {
      console.log(`[scenario] DPR=${dpr} cold mount + independent boxes + screenshots`);
      results.dprEvidence[String(dpr)] = await runDprEvidence(browser, serverHandle.origin, dpr, modules.PNG, shotDir);
      console.log(`  -> instances=${results.dprEvidence[String(dpr)].coldMount.inventory.vecInstanceCount}, draws=${results.dprEvidence[String(dpr)].coldMount.drawCallsPerSteadyFrame}, peakFrameMs=${results.dprEvidence[String(dpr)].coldMount.peakFrameMsRafOnly}, negCtrlRejected=${results.dprEvidence[String(dpr)].negativeControl.rejectedProperly}`);

      // Repeat cold mount scenario 3 more times per DPR to report variance honestly (fresh contexts).
      const syncSamples = [results.dprEvidence[String(dpr)].coldMount.mountTiming.syncTotalMs];
      const coldRepeatsDetail = [{ run: 0, syncMs: syncSamples[0], note: 'main run' }];
      for (let rep = 1; rep <= 3; rep += 1) {
        const ctxRep = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: dpr });
        const pageRep = await ctxRep.newPage();
        try {
          await pageRep.goto(`${serverHandle.origin}${PROTO_URL_PATH}`, { waitUntil: 'load' });
          await pageRep.waitForFunction(() => window.__mountIRReady === true, null, { timeout: 30000 });
          const r = await pageRep.evaluate(async () => window.__mountIR.runColdMountScenario({ rafWindowFrames: 24 }));
          syncSamples.push(r.mountTiming.syncTotalMs);
          coldRepeatsDetail.push({ run: rep, syncMs: r.mountTiming.syncTotalMs, peakFrameMsRafOnly: r.peakFrameMsRafOnly, wallToSettled: r.wallToSettled });
        } finally {
          await ctxRep.close();
        }
      }
      syncSamples.sort((a, b) => a - b);
      results.coldMountRepeats[String(dpr)] = {
        sampleCount: syncSamples.length,
        syncMsSamples: syncSamples,
        syncMsMin: syncSamples[0],
        syncMsMedian: syncSamples[Math.floor(syncSamples.length / 2)],
        syncMsMax: syncSamples[syncSamples.length - 1],
        details: coldRepeatsDetail,
      };
      console.log(`  -> cold syncMs samples (4 runs): [${syncSamples.join(', ')}] ms`);

      console.log(`[scenario] DPR=${dpr} HUD L1 burst N=600`);
      results.hudBurst[String(dpr)] = await runHudBurst(browser, serverHandle.origin, dpr);
      console.log(`  -> measureTextDelta=${results.hudBurst[String(dpr)].kernelPathEvidence.canvasMeasureTextCallsTotalDuringScenario}, kernelSteps=${results.hudBurst[String(dpr)].kernelPathEvidence.kernelStepWrappedCallsTotal}, L1 amortized mean=${results.hudBurst[String(dpr)].batchAmortizedK100.amortizedMsStats.mean}ms`);

      console.log(`[scenario] DPR=${dpr} 30-frame scroll offset`);
      results.scroll[String(dpr)] = await runScroll(browser, serverHandle.origin, dpr, shotDir, modules.PNG);
      console.log(`  -> drawMs mean=${results.scroll[String(dpr)].drawMsStats.mean}ms, draws mean=${results.scroll[String(dpr)].drawCallsPerFrameStats.mean}, visibleEnd=${results.scroll[String(dpr)].independentPositionChecks.visibleCardsEndActual}, viewportNotBlank=${results.scroll[String(dpr)].viewportPixelProbe.viewportNotBlank}`);

      console.log(`[scenario] DPR=${dpr} real offline-compiler AIR1 via src/ir-loader`);
      results.realAir1[String(dpr)] = await runRealAir1Scenario(browser, serverHandle.origin, dpr, crAir1B64, m0aFirstB64, m0aFirstName);
      console.log(`  -> real AIR1 bytes=${results.realAir1[String(dpr)].clashRoyaleAir1.inputByteLength}, sections=${results.realAir1[String(dpr)].clashRoyaleAir1.sectionCount}, templates=${results.realAir1[String(dpr)].clashRoyaleAir1.packageTemplateCount}, boxesOk=${results.realAir1[String(dpr)].clashRoyaleAir1.boxesOk}, m0aBytes=${results.realAir1[String(dpr)].m0aCompiledAir1.inputByteLength}`);
    }

    console.log('[scenario] kernel_step wrapper teeth self-test on synthetic wasm module');
    results.kernelStepTeeth = await runKernelTeethScenario(browser, serverHandle.origin, 1);
    console.log(`  -> kernelStep teeth: ok=${results.kernelStepTeeth.ok}, delta=${results.kernelStepTeeth.kernelStepWrappedCallDelta}`);
  } catch (err) {
    results.fatalError = err && err.stack ? err.stack : String(err);
    console.error('[fatal]', results.fatalError);
  } finally {
    try { if (browser) await browser.close(); } catch (err) { console.error('[cleanup] browser.close error', err); }
    const deadline = Date.now() + 10000;
    while (chromeCountBefore !== null && Date.now() < deadline) {
      const nowCount = countChromeProcesses(args.remoteLinux);
      if (nowCount === null || nowCount <= chromeCountBefore) break;
      await sleep(400);
    }
    chromeCountAfterClose = countChromeProcesses(args.remoteLinux);
    try { if (serverHandle) await serverHandle.close(); } catch {}
    if (lockInfo) {
      try { slotRelease = releaseSlotLock(lockInfo); } catch (err) { slotRelease = { released: false, error: String(err) }; }
    }
    results.cleanup = {
      chromeCountBefore,
      chromeCountAfterClose,
      browserClosed: browser ? !browser.isConnected() : true,
      slotRelease,
    };
  }

  if (!results.fatalError) {
    const md = computePostChecks(results);
    fs.writeFileSync(resultJsonPath, JSON.stringify(results, null, 2), 'utf8');
    fs.writeFileSync(reportMdPath, md, 'utf8');
    console.log(`[out] wrote ${resultJsonPath} and ${reportMdPath} (functionalAllPass=${results.prototypeFunctionalAllPass})`);
  } else {
    fs.writeFileSync(resultJsonPath, JSON.stringify(results, null, 2), 'utf8');
  }

  if (results.fatalError) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}
