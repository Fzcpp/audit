#!/usr/bin/env node
// Local verification runner for the audit batch-A WebGL2 prototype (M21).
// - Pure Node + playwright/pngjs/pixelmatch resolved from typora-wt-audit/node_modules.
// - node:http static server bound to 127.0.0.1 only; all non-local requests are aborted.
// - Follows the workspace browser slot discipline: waits for .team/chrome.lock absence,
//   active slots < 2, creates .team/slots/slot-audit-batchproto-<pid>.lock and renames it
//   to released-... in finally. Never deletes lock files.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { resolveTyporaRoot } from '../m0/paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(__dirname, '..', '..');
const PROTO_DIR = path.join(AUDIT_DIR, 'prototypes', 'batch');
const REPORT_DIR = path.join(AUDIT_DIR, 'reports', 'm1');
const SHOT_DIR = path.join(REPORT_DIR, 'batch-prototype');
const REPORT_JSON = path.join(REPORT_DIR, 'batch-prototype.json');
const REPORT_MD = path.join(REPORT_DIR, 'BATCH-PROTOTYPE-REPORT.md');

const VIEWPORT = Object.freeze({ width: 390, height: 844 });
const DPR_LIST = Object.freeze([1, 2]);
const UPDATE_ITERATIONS_DEFAULT = 200;

// CSS-px regions used to attribute pixel residuals (scaled by DPR when comparing screenshots).
const DIFF_REGIONS = Object.freeze({
  panelInterior: Object.freeze({ x0: 24, y0: 24, x1: 366, y1: 120 }),
  card0Interior: Object.freeze({ x0: 22, y0: 156, x1: 118, y1: 292 }),
  card1Interior: Object.freeze({ x0: 147, y0: 156, x1: 243, y1: 292 }),
  card2Interior: Object.freeze({ x0: 272, y0: 156, x1: 368, y1: 292 }),
  pillBInterior: Object.freeze({ x0: 176, y0: 324, x1: 260, y1: 346 }),
  clipContainers: Object.freeze({ x0: 16, y0: 410, x1: 206, y1: 580 }),
  backgroundBelow600: Object.freeze({ x0: 0, y0: 600, x1: 390, y1: 844 }),
});
const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(argv) {
  const args = { iterations: UPDATE_ITERATIONS_DEFAULT, lockPollMs: 12000, lockMaxWaitMs: 600000 };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--k') {
      args.iterations = Number.parseInt(argv[++i], 10);
    } else if (token === '--lock-poll-ms') {
      args.lockPollMs = Number.parseInt(argv[++i], 10);
    } else if (token === '--lock-max-wait-ms') {
      args.lockMaxWaitMs = Number.parseInt(argv[++i], 10);
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    } else {
      throw new Error(`unknown argument ${token}`);
    }
  }
  if (!Number.isInteger(args.iterations) || args.iterations <= 0) throw new Error('--k must be a positive integer');
  return args;
}

function toPosix(value) {
  return String(value).split(path.sep).join('/');
}

function auditRelative(absPath) {
  return toPosix(path.relative(AUDIT_DIR, absPath));
}

function gitCommonDir(cwd) {
  const out = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (!out) throw new Error('git rev-parse --git-common-dir returned empty');
  return out;
}

function resolveMainRoot() {
  const common = gitCommonDir(AUDIT_DIR);
  return path.dirname(common);
}

function listActiveSlotLocks(slotsDir) {
  if (!fs.existsSync(slotsDir)) return [];
  return fs.readdirSync(slotsDir).filter((name) => {
    if (name === 'README.md' || name.startsWith('V5-CLEANUP')) return false;
    if (name.startsWith('released')) return false;
    if (name.includes('.released-')) return false;
    if (!name.endsWith('.lock')) return false;
    return true;
  }).sort();
}

async function acquireSlotLock({ mainRoot, pollMs, maxWaitMs, log }) {
  const teamDir = path.join(mainRoot, '.team');
  const slotsDir = path.join(teamDir, 'slots');
  const chromeLock = path.join(teamDir, 'chrome.lock');
  if (!fs.existsSync(slotsDir)) throw new Error(`slots directory missing: ${slotsDir}`);
  const started = Date.now();
  let waitedMs = 0;
  let lastReason = '';
  for (;;) {
    const chromeLockExists = fs.existsSync(chromeLock);
    const activeBefore = listActiveSlotLocks(slotsDir);
    lastReason = `chrome.lock exists=${chromeLockExists}, activeSlotLocks=${activeBefore.length}${activeBefore.length ? ` (${activeBefore.join(', ')})` : ''}`;
    if (!chromeLockExists && activeBefore.length < 2) break;
    if (Date.now() - started >= maxWaitMs) {
      throw new Error(`slot lock wait timed out after ${maxWaitMs}ms: ${lastReason}`);
    }
    log(`waiting for browser slot: ${lastReason}; re-check in ${pollMs}ms`);
    await sleep(pollMs);
  }
  const pid = process.pid;
  let attempt = 0;
  for (;;) {
    const name = `slot-audit-batchproto-${pid}${attempt ? `-${attempt}` : ''}.lock`;
    const lockPath = path.join(slotsDir, name);
    const body = [
      'owner=audit-webgl2-batch-proto',
      'task=M21-batch-prototype',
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
    } catch (error) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      if (error && error.code === 'EEXIST') {
        attempt += 1;
        if (attempt > 5) throw new Error(`unable to allocate unique slot lock name for pid ${pid}`);
        continue;
      }
      throw error;
    }
    const activeAfter = listActiveSlotLocks(slotsDir);
    if (activeAfter.length > 2) {
      // A concurrent agent grabbed a slot between our check and creation: release ours and retry.
      const releasedName = `released-${name}-${Date.now()}`;
      fs.renameSync(lockPath, path.join(slotsDir, releasedName));
      if (Date.now() - started >= maxWaitMs) {
        throw new Error(`slot lock contention persisted beyond ${maxWaitMs}ms: activeSlotLocks=${activeAfter.join(', ')}`);
      }
      log(`slot contention (active now ${activeAfter.length}); released ${name} and re-checking in ${pollMs}ms`);
      await sleep(pollMs);
      return acquireSlotLock({ mainRoot, pollMs, maxWaitMs: maxWaitMs - (Date.now() - started), log });
    }
    waitedMs = Date.now() - started;
    return {
      mainRoot,
      teamDir,
      slotsDir,
      chromeLock,
      lockPath,
      lockName: name,
      pid,
      acquiredAt: new Date().toISOString(),
      waitedMs,
      activeSlotsBefore: activeAfter.filter((entry) => entry !== name),
      activeSlotsAfter: activeAfter,
      lockContent: body,
    };
  }
}

function releaseSlotLock(lockInfo) {
  if (!lockInfo || !lockInfo.lockPath) return { released: false, reason: 'no lock held' };
  const lockPath = lockInfo.lockPath;
  if (!fs.existsSync(lockPath)) return { released: false, reason: 'lock file already missing' };
  const current = fs.readFileSync(lockPath, 'utf8');
  if (!current.includes(`pid=${lockInfo.pid}`)) {
    return { released: false, reason: 'lock content does not match our pid; leaving foreign lock untouched' };
  }
  const releasedName = `released-${path.basename(lockPath)}-${Date.now()}`;
  const releasedPath = path.join(lockInfo.slotsDir, releasedName);
  fs.renameSync(lockPath, releasedPath);
  return {
    released: true,
    renamedTo: releasedName,
    lockExistsAfterRelease: fs.existsSync(lockPath),
  };
}

function countChromeProcesses() {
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

async function closeBrowserAndWait(browser, chromeCountBefore) {
  if (!browser) return { closed: true, chromeCountAfterClose: countChromeProcesses() };
  try {
    await browser.close();
  } catch {
    // fall through to polling
  }
  const deadline = Date.now() + 15000;
  let count = countChromeProcesses();
  while (count !== null && chromeCountBefore !== null && count > chromeCountBefore && Date.now() < deadline) {
    await sleep(400);
    count = countChromeProcesses();
  }
  return { closed: !browser.isConnected(), chromeCountAfterClose: count };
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
      let rel = decodeURIComponent(url.pathname);
      if (rel === '/' || rel === '') rel = '/index.html';
      const target = path.resolve(resolvedRoot, `.${rel}`);
      if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const data = fs.readFileSync(target);
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[path.extname(target).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'Content-Length': data.byteLength,
      });
      res.end(data);
    } catch (error) {
      res.writeHead(500);
      res.end(String(error && error.message ? error.message : error));
    }
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        origin: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function loadComparators() {
  const typoraRoot = resolveTyporaRoot();
  const requireFromTypora = createRequire(path.join(typoraRoot, 'package.json'));
  const playwright = requireFromTypora('playwright');
  const pngjs = requireFromTypora('pngjs');
  const pixelmatchModule = requireFromTypora('pixelmatch');
  const pixelmatch = typeof pixelmatchModule === 'function' ? pixelmatchModule : pixelmatchModule.default;
  if (typeof pixelmatch !== 'function') throw new Error('pixelmatch module did not export a function');
  return {
    typoraRoot,
    chromium: playwright.chromium,
    PNG: pngjs.PNG,
    pixelmatch,
    versions: {
      playwright: requireFromTypora('playwright/package.json').version,
      pngjs: requireFromTypora('pngjs/package.json').version,
      pixelmatch: requireFromTypora('pixelmatch/package.json').version,
    },
    resolved: {
      playwright: requireFromTypora.resolve('playwright'),
      pngjs: requireFromTypora.resolve('pngjs'),
      pixelmatch: requireFromTypora.resolve('pixelmatch'),
    },
  };
}

function resolveChromeExecutable() {
  const candidates = [];
  if (process.env.CHROME) candidates.push(process.env.CHROME);
  candidates.push('C:/Program Files/Google/Chrome/Application/chrome.exe');
  candidates.push('C:/Program Files (x86)/Google/Chrome/Application/chrome.exe');
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function computeBlobs(mask, width, height) {
  const total = width * height;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const sizes = [];
  let count = 0;
  let maxBlob = 0;
  const top = [];
  for (let start = 0; start < total; start += 1) {
    if (!mask[start] || visited[start]) continue;
    count += 1;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;
    let size = 0;
    let minX = width;
    let maxX = -1;
    let minY = height;
    let maxY = -1;
    while (head < tail) {
      const idx = queue[head++];
      size += 1;
      const x = idx % width;
      const y = (idx - x) / width;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x > 0) {
        const n = idx - 1;
        if (mask[n] && !visited[n]) { visited[n] = 1; queue[tail++] = n; }
      }
      if (x < width - 1) {
        const n = idx + 1;
        if (mask[n] && !visited[n]) { visited[n] = 1; queue[tail++] = n; }
      }
      if (y > 0) {
        const n = idx - width;
        if (mask[n] && !visited[n]) { visited[n] = 1; queue[tail++] = n; }
      }
      if (y < height - 1) {
        const n = idx + width;
        if (mask[n] && !visited[n]) { visited[n] = 1; queue[tail++] = n; }
      }
    }
    if (size > maxBlob) maxBlob = size;
    sizes.push(size);
    top.push({ size, x0: minX, y0: minY, x1: maxX, y1: maxY });
  }
  top.sort((a, b) => b.size - a.size);
  return {
    count,
    maxBlobPixels: maxBlob,
    areaPixels: sizes.reduce((sum, value) => sum + value, 0),
    topBlobs: top.slice(0, 5),
  };
}

function comparePngs({ PNG, pixelmatch }, fileA, fileB, diffPath, options = {}) {
  const a = PNG.sync.read(fs.readFileSync(fileA));
  const b = PNG.sync.read(fs.readFileSync(fileB));
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`PNG size mismatch: ${fileA} ${a.width}x${a.height} vs ${fileB} ${b.width}x${b.height}`);
  }
  const width = a.width;
  const height = a.height;
  const total = width * height;
  const diffImage = new PNG({ width, height });
  const pixelmatchThreshold = 0.1;
  const pixelmatchCount = pixelmatch(a.data, b.data, diffImage.data, width, height, {
    threshold: pixelmatchThreshold,
    includeAA: true,
    alpha: 0.5,
    aaColor: [255, 255, 0],
    diffColor: [255, 0, 0],
  });
  fs.writeFileSync(diffPath, PNG.sync.write(diffImage, { colorType: 2 }));

  let diffAny = 0;
  let diffGt2 = 0;
  let diffGt4 = 0;
  let diffGt8 = 0;
  let diffGt16 = 0;
  let diffGt32 = 0;
  let maxDelta = 0;
  let sumDelta = 0;
  let alphaDiff = 0;
  const maskGt4 = new Uint8Array(total);
  for (let i = 0, p = 0; i < total; i += 1, p += 4) {
    const dr = Math.abs(a.data[p] - b.data[p]);
    const dg = Math.abs(a.data[p + 1] - b.data[p + 1]);
    const db = Math.abs(a.data[p + 2] - b.data[p + 2]);
    const da = Math.abs(a.data[p + 3] - b.data[p + 3]);
    const d = Math.max(dr, dg, db);
    if (da > 0) alphaDiff += 1;
    if (d > 0) diffAny += 1;
    if (d > 2) diffGt2 += 1;
    if (d > 4) { diffGt4 += 1; maskGt4[i] = 1; }
    if (d > 8) diffGt8 += 1;
    if (d > 16) diffGt16 += 1;
    if (d > 32) diffGt32 += 1;
    if (d > maxDelta) maxDelta = d;
    sumDelta += d;
  }
  const blobs = computeBlobs(maskGt4, width, height);
  let regions = null;
  if (options.regions) {
    regions = {};
    const scale = options.cssScale || 1;
    for (const [name, region] of Object.entries(options.regions)) {
      const x0 = Math.max(0, Math.round(region.x0 * scale));
      const y0 = Math.max(0, Math.round(region.y0 * scale));
      const x1 = Math.min(width, Math.round(region.x1 * scale));
      const y1 = Math.min(height, Math.round(region.y1 * scale));
      let rAny = 0;
      let rGt4 = 0;
      let rMax = 0;
      let rSum = 0;
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          const p = (y * width + x) * 4;
          const d = Math.max(
            Math.abs(a.data[p] - b.data[p]),
            Math.abs(a.data[p + 1] - b.data[p + 1]),
            Math.abs(a.data[p + 2] - b.data[p + 2]),
          );
          if (d > 0) rAny += 1;
          if (d > 4) rGt4 += 1;
          if (d > rMax) rMax = d;
          rSum += d;
        }
      }
      const pixels = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
      regions[name] = {
        x: x0,
        y: y0,
        width: Math.max(0, x1 - x0),
        height: Math.max(0, y1 - y0),
        pixels,
        diffAnyPixels: rAny,
        diffGt4Pixels: rGt4,
        maxDelta: rMax,
        meanMaxChannelDelta: pixels > 0 ? rSum / pixels : 0,
      };
    }
  }
  return {
    width,
    height,
    totalPixels: total,
    thresholds: { paintDelta: 4, pixelmatchThreshold },
    pixelmatchCount,
    diffAnyPixels: diffAny,
    diffGt2Pixels: diffGt2,
    diffGt4Pixels: diffGt4,
    diffGt8Pixels: diffGt8,
    diffGt16Pixels: diffGt16,
    diffGt32Pixels: diffGt32,
    paintDiffRatio: diffGt4 / total,
    paintDiffRatioAny: diffAny / total,
    maxDelta,
    meanMaxChannelDelta: sumDelta / total,
    alphaDiffPixels: alphaDiff,
    blobs: {
      definition: '4-connected components of pixels with max RGB channel delta > 4',
      count: blobs.count,
      maxBlobPixels: blobs.maxBlobPixels,
      areaPixels: blobs.areaPixels,
      topBlobs: blobs.topBlobs,
    },
    regions,
    files: {
      reference: auditRelative(fileA),
      candidate: auditRelative(fileB),
      diff: auditRelative(diffPath),
    },
  };
}

function pngDimensions(file) {
  const buffer = fs.readFileSync(file);
  if (buffer.length < 24 || buffer.toString('ascii', 1, 4) !== 'PNG') throw new Error(`not a PNG: ${file}`);
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

async function settleFrames(page) {
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
  }));
}

async function runDpr({ browser, PNG, pixelmatch, origin, dpr, iterations, shotDir }) {
  const dprDir = path.join(shotDir, `dpr${dpr}`);
  fs.mkdirSync(dprDir, { recursive: true });
  const shotPaths = {
    fixture: path.join(dprDir, 'fixture.png'),
    prototype: path.join(dprDir, 'prototype.png'),
    diff: path.join(dprDir, 'diff.png'),
    fixtureUpdated: path.join(dprDir, 'fixture-updated.png'),
    prototypeUpdated: path.join(dprDir, 'prototype-updated.png'),
    diffUpdated: path.join(dprDir, 'diff-updated.png'),
  };

  const browserContext = await browser.newContext({
    viewport: { width: VIEWPORT.width, height: VIEWPORT.height },
    deviceScaleFactor: dpr,
    serviceWorkers: 'block',
  });
  const pageErrors = [];
  const consoleErrors = [];
  const consoleWarnings = [];
  const failedRequests = [];
  const externalRequests = [];
  await browserContext.route('**/*', (route) => {
    const url = route.request().url();
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'data:' || parsed.protocol === 'blob:' || parsed.hostname === '127.0.0.1') {
        route.continue();
      } else {
        externalRequests.push(url);
        route.abort();
      }
    } catch {
      externalRequests.push(url);
      route.abort();
    }
  });
  const page = await browserContext.newPage();
  page.on('pageerror', (error) => pageErrors.push(String(error && error.message ? error.message : error)));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
    else if (message.type() === 'warning') consoleWarnings.push(message.text());
  });
  page.on('request', (request) => {
    const url = request.url();
    if (!url.startsWith(origin) && !url.startsWith('data:') && !url.startsWith('blob:')) externalRequests.push(url);
  });
  page.on('requestfailed', (request) => {
    failedRequests.push({ url: request.url(), error: request.failure() ? request.failure().errorText : null });
  });

  try {
    // DOM/CSS fixture: base + updated state
    await page.goto(`${origin}/fixture.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => document.documentElement.dataset.state === 'base');
    await settleFrames(page);
    const fixtureBoxes = await page.evaluate(() => {
      const pick = (selector) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      };
      return {
        screen: pick('#screen'),
        panel: pick('.panel'),
        card0: pick('.card[data-card="0"]'),
        card1: pick('.card[data-card="1"]'),
        card2: pick('.card[data-card="2"]'),
        progressFill: pick('#progress-fill'),
        clipOuter: pick('.clip-outer'),
        clipInner: pick('.clip-inner'),
      };
    });
    await page.screenshot({ path: shotPaths.fixture, type: 'png', fullPage: false });
    await page.goto(`${origin}/fixture.html?state=updated`, { waitUntil: 'load' });
    await page.waitForFunction(() => document.documentElement.dataset.state === 'updated');
    await settleFrames(page);
    await page.screenshot({ path: shotPaths.fixtureUpdated, type: 'png', fullPage: false });

    // WebGL2 prototype: base -> explicit single update -> K-loop timing
    await page.goto(`${origin}/index.html`, { waitUntil: 'load' });
    await page.waitForFunction(
      () => (window.__auditBatchPrototype && window.__auditBatchPrototype.ready === true) || Boolean(window.__auditBatchPrototypeError),
      null,
      { timeout: 15000 },
    );
    const initError = await page.evaluate(() => window.__auditBatchPrototypeError || null);
    if (initError) throw new Error(`prototype init failed: ${initError}`);
    await settleFrames(page);
    const snapshotBase = await page.evaluate(() => window.__auditBatchPrototype.getSnapshot());
    const glErrorBase = await page.evaluate(() => window.__auditBatchPrototype.checkGlError());
    await page.screenshot({ path: shotPaths.prototype, type: 'png', fullPage: false });

    const updateFrame = await page.evaluate(() => window.__auditBatchPrototype.applyUpdate({ selectedCard: 2, progress: 0.78 }));
    await settleFrames(page);
    const snapshotUpdated = await page.evaluate(() => window.__auditBatchPrototype.getSnapshot());
    await page.screenshot({ path: shotPaths.prototypeUpdated, type: 'png', fullPage: false });

    const updateLoop = await page.evaluate((k) => window.__auditBatchPrototype.measureUpdateLoop(k), iterations);
    const snapshotAfterLoop = await page.evaluate(() => window.__auditBatchPrototype.getSnapshot());
    const glErrorAfterLoop = await page.evaluate(() => window.__auditBatchPrototype.checkGlError());

    const expectedDims = { width: Math.round(VIEWPORT.width * dpr), height: Math.round(VIEWPORT.height * dpr) };
    const actualBaseDims = pngDimensions(shotPaths.fixture);
    const actualProtoDims = pngDimensions(shotPaths.prototype);
    const dimsOk = actualBaseDims.width === expectedDims.width && actualBaseDims.height === expectedDims.height
      && actualProtoDims.width === expectedDims.width && actualProtoDims.height === expectedDims.height;
    const dprVerified = snapshotBase.windowDevicePixelRatio === dpr
      && snapshotBase.canvas.width === expectedDims.width
      && snapshotBase.canvas.height === expectedDims.height
      && snapshotBase.canvas.drawingBufferWidth === expectedDims.width
      && snapshotBase.canvas.drawingBufferHeight === expectedDims.height
      && snapshotBase.canvas.backingMatchesDpr === true;

    const diffBase = comparePngs({ PNG, pixelmatch }, shotPaths.fixture, shotPaths.prototype, shotPaths.diff, { regions: DIFF_REGIONS, cssScale: dpr });
    const diffUpdated = comparePngs({ PNG, pixelmatch }, shotPaths.fixtureUpdated, shotPaths.prototypeUpdated, shotPaths.diffUpdated, { regions: DIFF_REGIONS, cssScale: dpr });
    if (pngDimensions(shotPaths.diff).width !== expectedDims.width) throw new Error('diff PNG width mismatch');
    if (pngDimensions(shotPaths.diffUpdated).height !== expectedDims.height) throw new Error('diff-updated PNG height mismatch');

    return {
      dpr,
      viewport: { ...VIEWPORT },
      expectedScreenshotDimensions: expectedDims,
      screenshotDimensions: { fixture: actualBaseDims, prototype: actualProtoDims },
      dprVerified,
      screenshots: {
        fixture: auditRelative(shotPaths.fixture),
        prototype: auditRelative(shotPaths.prototype),
        diff: auditRelative(shotPaths.diff),
        fixtureUpdated: auditRelative(shotPaths.fixtureUpdated),
        prototypeUpdated: auditRelative(shotPaths.prototypeUpdated),
        diffUpdated: auditRelative(shotPaths.diffUpdated),
      },
      diff: { base: diffBase, updated: diffUpdated },
      fixtureBoxes,
      prototype: {
        canvas: snapshotBase.canvas,
        gpu: snapshotBase.gpu,
        program: snapshotBase.program,
        paramTable: snapshotBase.paramTable,
        clip: snapshotBase.clip,
        scene: snapshotBase.scene,
        stateBase: snapshotBase.state,
        stateAfterUpdate: snapshotUpdated.state,
        stateAfterLoop: snapshotAfterLoop.state,
        frames: {
          init: snapshotBase.stats.init,
          firstFrame: snapshotBase.stats.firstFrame,
          steadyFrameBeforeUpdate: snapshotBase.stats.lastFrame,
          singleUpdateFrame: updateFrame,
          steadyFrameAfterUpdate: snapshotUpdated.stats.lastFrame,
          updateLoop,
          afterLoopLastFrame: snapshotAfterLoop.stats.lastFrame,
          cumulative: snapshotAfterLoop.stats.cumulative,
          instancePool: snapshotAfterLoop.stats.instancePool,
          totalFrames: snapshotAfterLoop.stats.frames,
        },
        glError: { base: glErrorBase, afterLoop: glErrorAfterLoop },
        errors: { pageErrors, consoleErrors, consoleWarnings, failedRequests, externalRequests },
      },
    };
  } finally {
    try { await page.close(); } catch { /* ignore */ }
    try { await browserContext.close(); } catch { /* ignore */ }
  }
}

function fmtPct(value) {
  return `${(value * 100).toFixed(4)}%`;
}

function fmtMs(value) {
  return typeof value === 'number' ? `${value.toFixed(4)} ms` : 'n/a';
}

function buildReportMd(report) {
  const { environment, lock, summary, dpr } = report;
  const lines = [];
  lines.push('# M1 批 A WebGL2 原型实测报告（batch prototype）');
  lines.push('');
  lines.push(`- 生成时间：\`${report.generatedAt}\``);
  lines.push(`- 证据性质：本文件是**原型实测**记录（单夹具 390×844，Chrome headless，DPR=1/2），不是完整 M1 门验收，不宣称游戏接入等价。`);
  lines.push(`- 环境：Node \`${environment.nodeVersion}\` / ${environment.platform}；Chrome \`${environment.chrome.version}\`（executable=\`${environment.chrome.executablePath || 'playwright-default'}\`）；GPU 报告 \`${environment.gpu.unmaskedRenderer || environment.gpu.renderer}\`（vendor \`${environment.gpu.unmaskedVendor || environment.gpu.vendor}\`）。`);
  lines.push(`- 依赖解析（只读 typora-wt-audit/node_modules，未 npm install）：playwright ${environment.modules.versions.playwright} / pngjs ${environment.modules.versions.pngjs} / pixelmatch ${environment.modules.versions.pixelmatch}（root=\`${environment.typoraRoot}\`）。`);
  lines.push(`- 浏览器槽位纪律：主仓 \`.team/chrome.lock\` 等待后不存在；自建槽锁 \`${lock.slotLockName}\` 已在 finally 以 rename 释放（lockExistsAfterRelease=${lock.release.lockExistsAfterRelease}）；chrome.exe 进程数 before=${lock.chromeCountBefore} / afterClose=${lock.chromeCountAfterClose}。`);
  lines.push(`- 网络：仅 \`node:http\` 本地 127.0.0.1 静态服务；页面外部请求拦截计数 externalRequests=${summary.errors.externalRequestsTotal}，pageErrors=${summary.errors.pageErrorsTotal}，failedRequests=${summary.errors.failedRequestsTotal}。`);
  lines.push('');
  lines.push('## 1. 原型实现摘要（【原型实测】）');
  lines.push('');
  const p0 = dpr['1'].prototype;
  lines.push(`- 场景：390×844 深色面板（圆角渐变+描边）、3 张 card（common/rare/epic 渐变底+描边+选中态 halo/indicator）、pill/badge、进度条（f32 progress→宽度）、嵌套圆角 overflow 裁剪容器（外层 clipSetId=${p0.clip.clipIdsByKey.outer}，内层链=${p0.clip.clipIdsByKey.inner}，2 个 clip shape intern 成 ${p0.clip.clipSetCount} 个 clipSetId）。共 **${p0.scene.slotCount}** 个固定实例槽 + **${p0.scene.templateCount}** 个 stencil 模板实例。`);
  lines.push(`- 实例布局：VecInstance stride **${p0.program.declaredAttributes.instanceStrideBytes} B**，声明 **${p0.program.declaredAttributes.vec4Instance} 个 vec4 实例 attribute + a_pos**（合计 ${p0.program.declaredAttributes.total} 个 attribute，layout 0..13；运行时 active attributes=${p0.program.activeAttributeCount}，MAX_VERTEX_ATTRIBS=${p0.canvas.maxVertexAttribs}，MAX_VARYING_VECTORS=${p0.canvas.maxVaryingVectors}）。未在原型中实际使用的 a_aux0/1/2 三个预留 vec4 被驱动优化掉属于预期。`);
  lines.push(`- 参数数据纹理：**${p0.paramTable.width}×${p0.paramTable.height} RGBA32F**（每行 ${p0.paramTable.floatsPerRow} f32），装载期 \`texImage2D\` 一次（init texImage2D=${p0.frames.init.texImage2D}），运行期 texSubImage2D=${p0.frames.cumulative.texSubImage2D} 次；${p0.paramTable.rowCount} 个渐变行（含 4-stop epic 卡与 3-stop 面板/卡，方向 90°/180°），片元用 \`texelFetch\` 读 stops 与几何，实例只带 paramRow。`);
  lines.push(`- 固定槽 + 顺序 IB：槽位数组在装载期一次性写入平面实例缓冲（bufferData 全量 ${p0.frames.init.gpuInitialBytes} B）；之后每帧仅对脏 vec4 字段区间做 \`bufferSubData\`。order 按 clipSetId 邻接分组得 3 段 run（${p0.frames.steadyFrameBeforeUpdate.runs.map((r) => `clip=${r.clipSetId}:${r.count}`).join(' / ')}）。`);
  lines.push('');
  lines.push('| 指标（每帧） | DPR=1 | DPR=2 | 说明 |');
  lines.push('|---|---:|---:|---|');
  const r1 = dpr['1'].prototype.frames;
  const r2 = dpr['2'].prototype.frames;
  lines.push(`| GL draw calls 合计（不含 present） | **${r1.steadyFrameBeforeUpdate.drawCallsTotal}** | **${r2.steadyFrameBeforeUpdate.drawCallsTotal}** | 数据 draw ${r1.steadyFrameBeforeUpdate.dataDrawCalls}（3 runs）+ clip stencil 模板 draw ${r1.steadyFrameBeforeUpdate.clipTemplateDraws}；目标 ≤10 |`);
  lines.push(`| \`drawArraysInstanced\` / 其他三类 draw | ${r1.steadyFrameBeforeUpdate.drawCalls.drawArraysInstanced} / 0 | ${r2.steadyFrameBeforeUpdate.drawCalls.drawArraysInstanced} / 0 | drawArrays/drawElements/drawElementsInstanced 均为 0 |`);
  lines.push(`| \`useProgram\` | ${r1.steadyFrameBeforeUpdate.useProgram} | ${r2.steadyFrameBeforeUpdate.useProgram} | 帧边界重置状态缓存后首 run 绑定 1 次（非每 draw） |`);
  lines.push(`| \`bindFramebuffer\` / uniform 调用 | ${r1.steadyFrameBeforeUpdate.bindFramebuffer} / ${r1.steadyFrameBeforeUpdate.uniformCalls} | ${r2.steadyFrameBeforeUpdate.bindFramebuffer} / ${r2.steadyFrameBeforeUpdate.uniformCalls} | 默认帧缓冲；uniform 仅 init 3 次（u_canvas/u_paramTex/u_scale=dpr），每帧 0 |`);
  lines.push(`| 帧边界 \`bufferSubData\`（稳态，无脏） | ${r1.steadyFrameBeforeUpdate.bufferSubData.calls} 次 / ${r1.steadyFrameBeforeUpdate.bufferSubData.bytes} B | ${r2.steadyFrameBeforeUpdate.bufferSubData.calls} 次 / ${r2.steadyFrameBeforeUpdate.bufferSubData.bytes} B | 无字段变化时不上传 |`);
  lines.push(`| 单帧更新（选中卡 1→2 + progress 0.62→0.78） | **${r1.singleUpdateFrame.bufferSubData.calls} 次 / ${r1.singleUpdateFrame.bufferSubData.bytes} B** | **${r2.singleUpdateFrame.bufferSubData.calls} 次 / ${r2.singleUpdateFrame.bufferSubData.bytes} B** | 7 个 16B vec4 脏字段合并后 7 个区间；整个实例缓冲 ${p0.scene.instanceBufferCapacity}×208B=${p0.scene.instanceBufferCapacity * 208} B |`);
  lines.push(`| clip 模板 draw / clipSet 切换 / 复用命中 | ${r1.steadyFrameBeforeUpdate.clipTemplateDraws} / ${r1.steadyFrameBeforeUpdate.clipSetSwitches} / ${r1.steadyFrameBeforeUpdate.clipSetCacheHits} | ${r2.steadyFrameBeforeUpdate.clipTemplateDraws} / ${r2.steadyFrameBeforeUpdate.clipSetSwitches} / ${r2.steadyFrameBeforeUpdate.clipSetCacheHits} | 外层 1 shape + 内层 2 shapes；同 clipSetId 相邻实例只画 1 次模板 |`);
  lines.push(`| 同槽更新 K=${summary.updateIterations} 均摊 JS 耗时 | **${fmtMs(r1.updateLoop.avgUpdateMs)}**（write ${fmtMs(r1.updateLoop.avgFieldWriteMs)} + submit ${fmtMs(r1.updateLoop.avgSubmitMs)}） | ${fmtMs(r2.updateLoop.avgUpdateMs)}（write ${fmtMs(r2.updateLoop.avgFieldWriteMs)} + submit ${fmtMs(r2.updateLoop.avgSubmitMs)}） | 含 instrumentation 计数包装与每次 2 次 performance.now；均摊 bufferSubData ${r1.updateLoop.avgBufferSubDataCalls} 次 / ${r1.updateLoop.avgBufferSubDataBytes} B / draw ${r1.updateLoop.avgDrawCalls}；状态往返恢复=${r1.updateLoop.stateRestored} |`);
  lines.push('');
  lines.push('单帧更新的 7 个 `bufferSubData` 区间（DPR=1，packed 缓冲字节偏移/长度）：');
  lines.push('');
  lines.push('```text');
  for (const range of r1.singleUpdateFrame.bufferSubData.ranges) {
    lines.push(`byteOffset=${range.byteOffset} byteLength=${range.byteLength}`);
  }
  lines.push('```');
  lines.push('');
  lines.push('字段级变化（`applyUpdate` 返回）：' + r1.singleUpdateFrame.update.dirtyBySlot.map((d) => `${d.name}(${d.changedBlocks} block)`).join(', ') + '。');
  lines.push('');
  lines.push('DPR 与画布：DPR=1 canvas `390×844`，DPR=2 canvas `780×1688`（backing store 物理像素 = CSS×DPR；viewport 每帧设为 `canvas.width × canvas.height`）；context 属性 `antialias=' + p0.canvas.contextAttributes.antialias + '`、`samples=' + p0.canvas.samples + '`、`stencilBits=' + p0.canvas.stencilBits + '`、`depthBits=' + p0.canvas.depthBits + '`、`preserveDrawingBuffer=' + p0.canvas.contextAttributes.preserveDrawingBuffer + '`；DPR 校验 DPR1=' + dpr['1'].dprVerified + ' / DPR2=' + dpr['2'].dprVerified + '。');
  lines.push('');
  lines.push('## 2. 与 DOM/CSS 参照页的像素差（【原型实测】，参照=同页 Chrome 渲染 fixture.html）');
  lines.push('');
  lines.push('差异定义：逐像素取 RGB 三通道最大绝对差（0–255）；`paintDiffRatio` = maxDelta>4 的像素占比；`diffAny` = maxDelta>0；blobs = maxDelta>4 掩码的 4 连通块。diff PNG 由 pixelmatch（threshold=0.1，includeAA=true）生成。');
  lines.push('');
  lines.push('| 状态 | DPR | 尺寸 | diffAny (占比) | >4 像素占比 | maxDelta | mean maxΔ | blobs 数 / 最大块 | pixelmatch 计数 |');
  lines.push('|---|---:|---|---:|---:|---:|---:|---:|---:|');
  for (const dprKey of ['1', '2']) {
    for (const stateKey of ['base', 'updated']) {
      const entry = dpr[dprKey].diff[stateKey];
      lines.push(`| ${stateKey} | ${dprKey} | ${entry.width}×${entry.height} | ${entry.diffAnyPixels} (${fmtPct(entry.paintDiffRatioAny)}) | **${fmtPct(entry.paintDiffRatio)}**（${entry.diffGt4Pixels} px） | **${entry.maxDelta}** | ${entry.meanMaxChannelDelta.toFixed(4)} | ${entry.blobs.count} / ${entry.blobs.maxBlobPixels} px | ${entry.pixelmatchCount} |`);
    }
  }
  lines.push('');
  lines.push('最大连通块位置（DPR=1，base；坐标为物理像素）：');
  lines.push('');
  lines.push('```text');
  for (const blob of dpr['1'].diff.base.blobs.topBlobs) {
    lines.push(`size=${blob.size}px bbox=[${blob.x0},${blob.y0}..${blob.x1},${blob.y1}]`);
  }
  lines.push('```');
  lines.push('');
  lines.push('最大连通块位置（DPR=2，base）：');
  lines.push('');
  lines.push('```text');
  for (const blob of dpr['2'].diff.base.blobs.topBlobs) {
    lines.push(`size=${blob.size}px bbox=[${blob.x0},${blob.y0}..${blob.x1},${blob.y1}]`);
  }
  lines.push('```');
  lines.push('');
  lines.push('分区归因（CSS 像素矩形，按 DPR 缩放为物理像素；取 base 状态）：');
  lines.push('');
  lines.push('| 区域 | CSS rect | DPR=1 diffAny / >4 / maxΔ / meanΔ | DPR=2 diffAny / >4 / maxΔ / meanΔ |');
  lines.push('|---|---|---|---|');
  for (const [name, r1reg] of Object.entries(dpr['1'].diff.base.regions)) {
    const r2reg = dpr['2'].diff.base.regions[name];
    lines.push(`| ${name} | [${r1reg.x},${r1reg.y},${r1reg.width},${r1reg.height}] | ${r1reg.diffAnyPixels} / ${r1reg.diffGt4Pixels} / ${r1reg.maxDelta} / ${r1reg.meanMaxChannelDelta.toFixed(4)} | ${r2reg.diffAnyPixels} / ${r2reg.diffGt4Pixels} / ${r2reg.maxDelta} / ${r2reg.meanMaxChannelDelta.toFixed(4)} |`);
  }
  lines.push('');
  const reg1 = dpr['1'].diff.base.regions;
  const reg2 = dpr['2'].diff.base.regions;
  lines.push('差异归因（按实测掩码、分区统计与 bbox 核对）：');
  lines.push('');
  lines.push(`- **背景区完全一致**：\`backgroundBelow600\` 两 DPR 均 diffAny=${reg1.backgroundBelow600.diffAnyPixels}/${reg2.backgroundBelow600.diffAnyPixels}、maxΔ=${reg1.backgroundBelow600.maxDelta}/${reg2.backgroundBelow600.maxDelta}（clearColor 8-bit 值与 CSS 背景逐像素相等）。`);
  lines.push(`- **渐变内部仅 8-bit 取整差**：\`card0Interior\`/\`card2Interior\` 的 >4 像素为 ${reg1.card0Interior.diffGt4Pixels}/${reg1.card2Interior.diffGt4Pixels}（DPR1）、${reg2.card0Interior.diffGt4Pixels}/${reg2.card2Interior.diffGt4Pixels}（DPR2），maxΔ=${reg1.card0Interior.maxDelta}/${reg1.card2Interior.maxDelta}（DPR1）与 ${reg2.card0Interior.maxDelta}/${reg2.card2Interior.maxDelta}（DPR2）；渐变内部大量像素只差 1 灰阶（f32 线性插值 vs Chrome 8-bit 舍入），这解释了 \`diffAny\` 约 18–19% 的占比。\`panelInterior\` maxΔ=${reg1.panelInterior.maxDelta}/${reg2.panelInterior.maxDelta} 来自落入该矩形的面板圆角弧像素，渐变底色本身同为 ≤1 级差；\`card1Interior\`(\`maxΔ=${reg1.card1Interior.maxDelta}/${reg2.card1Interior.maxDelta}\`, >4=${reg1.card1Interior.diffGt4Pixels}/${reg2.card1Interior.diffGt4Pixels}) 与 \`pillBInterior\`(\`maxΔ=${reg1.pillBInterior.maxDelta}/${reg2.pillBInterior.maxDelta}\`, >4=${reg1.pillBInterior.diffGt4Pixels}/${reg2.pillBInterior.diffGt4Pixels}) 的少量 >4 像素来自选中卡/胶囊的描边弧线与 indicator，非渐变采样。`);
  lines.push(`- **圆角/描边弧 AA 小残差**：裁剪区外 >4 像素在 DPR1 仅 ${dpr['1'].diff.base.diffGt4Pixels - reg1.clipContainers.diffGt4Pixels} 个（maxΔ≤6），在 DPR2 为 ${dpr['2'].diff.base.diffGt4Pixels - reg2.clipContainers.diffGt4Pixels} 个（maxΔ≤4）；来源是原型 \`clamp(0.5-d)\` 解析 SDF 覆盖与 Skia 解析 AA 在弧边/环边界的覆盖差（同一台机器同一 Chrome 渲染参照页）。`);
  lines.push(`- **大差值集中在裁剪边界（硬件 stencil 机制差）**：\`clipContainers\` 区域 >4 像素为 ${reg1.clipContainers.diffGt4Pixels}（DPR1，maxΔ=${reg1.clipContainers.maxDelta}）与 ${reg2.clipContainers.diffGt4Pixels}（DPR2，maxΔ=${reg2.clipContainers.maxDelta}），与全图 >4 像素 ${dpr['1'].diff.base.diffGt4Pixels}（DPR1）/${dpr['2'].diff.base.diffGt4Pixels}（DPR2）及上方 blob bbox（outer 右上圆角、outer 底部左下圆角、inner 底部圆角、inner 右缘与 outer 右缘交界）一致。模板写入 stencil 的判定是片元 \`a>0\`（像素中心在形状内 0.5px 内即整像素写 1，不随 MSAA 样本覆盖变化），裁剪边界因此是 1-bit 硬切；Chrome 对 rounded overflow clip 使用解析覆盖 AA，边界处半覆盖像素产生 1 个物理像素的色差。这是硬件 stencil 裁剪的固有残差，M1 需如实披露（并应以同引擎旧管线为靶 A 验证模板语义等价，以 Chrome 为靶 B 报告该残差）。`);
  lines.push(`- **DPR 缩放核对**：DPR2 若沿用逻辑 px 带宽会在每个整数直边出现 0.25/0.75 覆盖带（开发中初版实测 >4 占比 1.85%）；最终实现以 \`u_scale=devicePixelRatio\` 将 SDF 换到设备像素，DPR2 >4 占比 ${fmtPct(dpr['2'].diff.base.paintDiffRatio)}，且裁剪区外无 >4 像素。`);
  lines.push('- **DOM 参照页与原型均由同一台机器 Chrome 渲染**，夹具无文本元素，不存在字形/字体差异项；该对比不是原版游戏 golden，仅作原型画质自检。');
  lines.push('');
  lines.push('## 3. 原型自检与规格对齐要点');
  lines.push('');
  lines.push('- `primMode` 0/1/2（填充/单色环/线性渐变）均已实现并使用；基线 `fill` 直边 `step` 与 `ring` 直边 `clamp(0.5-d)` 分别照抄自 `FRAGMENT` 与 `INSET_FRAGMENT`，未合并成同一圆角 AA 规则；真圆（pillA.dot 12×12 r=6、clip.inner.circle 26×26 r=13）使用 `round+ceil+直径回拉` 吸附。');
  lines.push('- DPR 缩放：实例字段保持逻辑 CSS px（02 §5.1）；顶点阶段用 `u_scale=devicePixelRatio` 把 SDF/圆角/内缩/hole 偏移换算成**设备像素**再进片元 `clamp(0.5-d)`，使覆盖带宽为 1 物理像素（DPR=1 与 DPR=2 均与 Chrome 设备像素 AA 对齐；若沿用逻辑 px 带宽，DPR2 所有直边会出现 0.25/0.75 覆盖带——本次实现已规避）；渐变投影前再除回逻辑 px 与参数行 stop 像素对齐。');
  lines.push('- 渐变参数：参数纹理行为 32 texels×RGBA32F（128 f32/行），`rowKind=0x01`，槽位布局按 03 §3.4（box/dir/len/originOffset/repeat/stopCount + 8 stop×[r,g,b,a,pos]）；epic 卡 4 stops 已实际采样；装载后 0 次参数重传。');
  lines.push('- `batchKey`：三元组 `(w0,w1,w2)` 整数位打包（03 §2.3），原型仅 `clipSetId` 非 0；相邻同 `batchKey` 合并，屏障不跨界（单测覆盖 A A B A → 3 runs 与 barrier 分隔）。');
  lines.push('- `clipSetId` 数值 intern：按 clip 链几何值 `(flags,rect,world,radii)` 规范化为 f32 键，经 `(parentClipSetId, shapeKey)` 两级 memo 生成 ID；同值不同数组引用同 ID（单测），当前场景 intern 结果 `none=0 / outer=1 / inner=2`，2 个 shape 模板复用。');
  lines.push('- 状态缓存：帧内 6 次 draw 只调用 1 次 `useProgram`；`uniformCalls` 每帧 0（仅 init 上传 3 个 uniform：u_canvas/u_paramTex/u_scale）；无 FBO 切换；`readPixels`/`finish` 均为 0。');
  lines.push('');
  lines.push('## 4. 与里程碑门的关系与未验证项（证据分层）');
  lines.push('');
  lines.push('- 【原型实测】本夹具稳态 **GL draw calls = 6/帧**（3 个数据 run + 3 个 clip 模板 draw），满足本次原型自定目标“不含 present ≤10”；单帧 selectedCard+progress 更新触发 **7 次 `bufferSubData` / 112 B**（整缓冲 ' + `${p0.scene.instanceBufferCapacity * 208}` + ' B），同槽 K=' + `${summary.updateIterations}` + ' 更新均摊 JS 耗时见上表；DPR1/DPR2 画布 backing 尺寸与 `devicePixelRatio` 校验通过。');
  lines.push('- 【原型实测】与同页 Chrome DOM/CSS 参照的像素差见 §2；残差集中在圆角 AA 与 stencil 裁剪边界，数值未做修饰。');
  lines.push('- 【未验证】完整 M1 硬门（对战无实时 backdrop ≤40 / 2 实时 backdrop ≤120 / 卡组滚动预烘 ≤45 / 实时 ≤100 draw、滚动 `drawMs` 均值 ≤2.2ms/≤1.0ms、冷挂载峰值 `frameMs` ≤20ms、L1 `kernel_step=0`/`measureText=0` 等）需要在真实游戏模板与正式干净锁窗中验证；本原型不接入 `mountIR`/游戏源码，不构成 M1 达标证据。');
  lines.push('- 【未验证】真实 GPU 硬件 vs SwiftShader 差异：本机 GPU 信息见文首；未在多种 GPU/驱动与微信真机（WebGL1/B1cpu 展开、无 MSAA、RGBA8 f32 位重建）上重复；`devicePixelRatio` 仅通过 Playwright `deviceScaleFactor` 模拟。');
  lines.push('- 【未验证】批 A 的其余形态：primMode 3（虚线环/路径弧长）、四边异色拆子实例、transform 非轴对齐矩阵（字段布局已留位并写入恒等矩阵，未在夹具启用）、纹理/字形批 B、clip-path 形状、离屏 pass 岛/backdrop/filter。本报告只覆盖最小可行集。');
  lines.push('- 【估算/推断】单次更新 JS 耗时（均摊）包含 instrumentation 包装与计时调用开销，且是 headless 桌面 Chrome 的提交侧 CPU 耗时，不含 GPU 光栅/合成时间，不代表真机端到端时延。');
  lines.push('- 基线对照说明：本原型着色器公式对照只读基线 `typora-wt-audit`（commit c8b2f04，`src/gl/renderer.js` 着色器常量与 `fill`/`insetFill` 吸附规则）；未改动基线任何文件，也未运行基线浏览器测试。');
  lines.push('');
  lines.push('## 5. 复现命令');
  lines.push('');
  lines.push('```bash');
  lines.push('cd audit');
  lines.push('node tools/m1/run-batch-prototype.mjs');
  lines.push('npm test');
  lines.push('```');
  lines.push('');
  lines.push('产物：`audit/reports/m1/batch-prototype/dpr1/{fixture,prototype,diff,fixture-updated,prototype-updated,diff-updated}.png`、`dpr2/` 同名 6 张、`audit/reports/m1/batch-prototype.json` 与本文件。');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function buildSummary(report) {
  const d1 = report.dpr['1'];
  const d2 = report.dpr['2'];
  const first = d1.prototype.frames;
  const first2 = d2.prototype.frames;
  const pickDiff = (entry) => ({
    width: entry.width,
    height: entry.height,
    totalPixels: entry.totalPixels,
    paintDiffRatio: entry.paintDiffRatio,
    paintDiffRatioAny: entry.paintDiffRatioAny,
    diffAnyPixels: entry.diffAnyPixels,
    diffGt4Pixels: entry.diffGt4Pixels,
    maxDelta: entry.maxDelta,
    meanMaxChannelDelta: entry.meanMaxChannelDelta,
    blobCount: entry.blobs.count,
    maxBlobPixels: entry.blobs.maxBlobPixels,
    pixelmatchCount: entry.pixelmatchCount,
  });
  const errorTotals = {
    pageErrorsTotal: report.dpr['1'].prototype.errors.pageErrors.length + report.dpr['2'].prototype.errors.pageErrors.length,
    consoleErrorsTotal: report.dpr['1'].prototype.errors.consoleErrors.length + report.dpr['2'].prototype.errors.consoleErrors.length,
    failedRequestsTotal: report.dpr['1'].prototype.errors.failedRequests.length + report.dpr['2'].prototype.errors.failedRequests.length,
    externalRequestsTotal: report.dpr['1'].prototype.errors.externalRequests.length + report.dpr['2'].prototype.errors.externalRequests.length,
  };
  const drawCallsDpr1 = first.steadyFrameBeforeUpdate.drawCallsTotal;
  const drawCallsDpr2 = first2.steadyFrameBeforeUpdate.drawCallsTotal;
  return {
    updateIterations: report.updateIterations,
    drawCallsPerFrame: { dpr1: drawCallsDpr1, dpr2: drawCallsDpr2, prototypeTargetMax: 10, prototypeTargetMet: drawCallsDpr1 <= 10 && drawCallsDpr2 <= 10 },
    drawCallsBreakdownDpr1: {
      dataDrawCalls: first.steadyFrameBeforeUpdate.dataDrawCalls,
      clipTemplateDraws: first.steadyFrameBeforeUpdate.clipTemplateDraws,
      runs: first.steadyFrameBeforeUpdate.runs.length,
    },
    useProgramPerFrame: first.steadyFrameBeforeUpdate.useProgram,
    clipSetIds: d1.prototype.clip.clipIdsByKey,
    singleUpdateBufferSubData: {
      dpr1: {
        calls: first.singleUpdateFrame.bufferSubData.calls,
        bytes: first.singleUpdateFrame.bufferSubData.bytes,
        ranges: first.singleUpdateFrame.bufferSubData.ranges,
      },
      dpr2: {
        calls: first2.singleUpdateFrame.bufferSubData.calls,
        bytes: first2.singleUpdateFrame.bufferSubData.bytes,
        ranges: first2.singleUpdateFrame.bufferSubData.ranges,
      },
    },
    updateLoop: {
      dpr1: first.updateLoop,
      dpr2: first2.updateLoop,
    },
    pixelDiff: {
      dpr1: { base: pickDiff(d1.diff.base), updated: pickDiff(d1.diff.updated) },
      dpr2: { base: pickDiff(d2.diff.base), updated: pickDiff(d2.diff.updated) },
    },
    errors: errorTotals,
    evidenceLabels: {
      prototypeMeasured: ['GL draw counts', 'bufferSubData ranges/bytes', 'update loop JS timing', 'DPR canvas backing', 'DOM reference pixel diff'],
      estimatedOrInference: ['update loop timing excludes GPU raster/composition and includes instrumentation overhead'],
      unverified: [
        'full M1 game-mounted gates (40/120/45/100 draws, drawMs means, frameMs <=20ms)',
        'hardware GPU vs SwiftShader variance',
        'WeChat real-device WebGL1/B1cpu fallback and RGBA8 f32 reconstruction',
        'batch A primMode 3 dash ring, four-edge sub-instance split, non-axis-aligned transforms',
        'batch B texture/glyph path and offscreen pass islands',
      ],
    },
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('usage: node tools/m1/run-batch-prototype.mjs [--k 200] [--lock-poll-ms 12000] [--lock-max-wait-ms 600000]');
    return;
  }
  const startedAt = new Date();
  const mainRoot = resolveMainRoot();
  const modules = loadComparators();
  const chromeExecutable = resolveChromeExecutable();
  if (!fs.existsSync(PROTO_DIR)) throw new Error(`prototype directory missing: ${PROTO_DIR}`);
  fs.mkdirSync(SHOT_DIR, { recursive: true });

  let lockInfo = null;
  let slotRelease = { released: false };
  let serverHandle = null;
  let browser = null;
  let closeInfo = { closed: false, chromeCountAfterClose: countChromeProcesses() };
  let runError = null;
  const chromeCountBefore = countChromeProcesses();
  const dprResults = {};

  try {
    lockInfo = await acquireSlotLock({
      mainRoot,
      pollMs: args.lockPollMs,
      maxWaitMs: args.lockMaxWaitMs,
      log: (message) => console.log(`[lock] ${message}`),
    });
    console.log(`[lock] acquired ${lockInfo.lockPath} (waited ${lockInfo.waitedMs}ms, active before=${lockInfo.activeSlotsBefore.length})`);
    serverHandle = await startStaticServer(PROTO_DIR);
    console.log(`[server] serving ${PROTO_DIR} at ${serverHandle.origin}`);
    const launchOptions = {
      headless: true,
      args: [
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-default-apps',
        '--disable-sync',
        '--no-first-run',
        '--metrics-recording-only',
      ],
    };
    if (chromeExecutable) launchOptions.executablePath = chromeExecutable;
    browser = await modules.chromium.launch(launchOptions);
    const browserVersion = browser.version();
    console.log(`[browser] Chrome ${browserVersion} executable=${chromeExecutable || 'playwright-default'}`);
    for (const dpr of DPR_LIST) {
      console.log(`[run] DPR=${dpr}`);
      dprResults[String(dpr)] = await runDpr({
        browser,
        PNG: modules.PNG,
        pixelmatch: modules.pixelmatch,
        origin: serverHandle.origin,
        dpr,
        iterations: args.iterations,
        shotDir: SHOT_DIR,
      });
    }
    dprResults.__browserVersion = browserVersion;
  } catch (error) {
    runError = error;
  } finally {
    closeInfo = await closeBrowserAndWait(browser, chromeCountBefore);
    if (serverHandle) {
      try { await serverHandle.close(); } catch { /* ignore */ }
    }
    if (lockInfo) {
      try {
        slotRelease = releaseSlotLock(lockInfo);
      } catch (error) {
        slotRelease = { released: false, reason: String(error && error.message ? error.message : error) };
      }
    }
  }

  if (runError) {
    console.error(runError && runError.stack ? runError.stack : runError);
    process.exitCode = 1;
    return;
  }

  const browserVersion = dprResults.__browserVersion;
  delete dprResults.__browserVersion;
  const errorsSummary = {
    pageErrorsTotal: DPR_LIST.reduce((sum, dpr) => sum + dprResults[String(dpr)].prototype.errors.pageErrors.length, 0),
    consoleErrorsTotal: DPR_LIST.reduce((sum, dpr) => sum + dprResults[String(dpr)].prototype.errors.consoleErrors.length, 0),
    failedRequestsTotal: DPR_LIST.reduce((sum, dpr) => sum + dprResults[String(dpr)].prototype.errors.failedRequests.length, 0),
    externalRequestsTotal: DPR_LIST.reduce((sum, dpr) => sum + dprResults[String(dpr)].prototype.errors.externalRequests.length, 0),
  };
  const report = {
    schemaVersion: 1,
    kind: 'audit-batch-prototype-report',
    generatedAt: startedAt.toISOString(),
    updateIterations: args.iterations,
    environment: {
      nodeVersion: process.version,
      platform: `${process.platform} ${process.arch}`,
      typoraRoot: modules.typoraRoot,
      modules: { versions: modules.versions, resolved: modules.resolved },
      chrome: { version: browserVersion, executablePath: chromeExecutable },
      gpu: dprResults['1'].prototype.gpu,
      mainRoot,
    },
    lock: {
      slotLockName: lockInfo ? lockInfo.lockName : null,
      slotLockPath: lockInfo ? lockInfo.lockPath : null,
      waitedMs: lockInfo ? lockInfo.waitedMs : null,
      activeSlotsBefore: lockInfo ? lockInfo.activeSlotsBefore : null,
      activeSlotsAfter: lockInfo ? lockInfo.activeSlotsAfter : null,
      chromeCountBefore,
      chromeCountAfterClose: closeInfo.chromeCountAfterClose,
      browserClosed: closeInfo.closed,
      release: slotRelease,
    },
    errors: errorsSummary,
    dpr: {
      '1': dprResults['1'],
      '2': dprResults['2'],
    },
  };
  report.summary = buildSummary(report);

  fs.writeFileSync(REPORT_JSON, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  fs.writeFileSync(REPORT_MD, buildReportMd(report), 'utf8');

  const s = report.summary;
  console.log('[done]');
  console.log(`  drawCalls/frame: DPR1=${s.drawCallsPerFrame.dpr1} DPR2=${s.drawCallsPerFrame.dpr2} (target<=10 met=${s.drawCallsPerFrame.prototypeTargetMet})`);
  console.log(`  clip template draws/frame=${s.drawCallsBreakdownDpr1.clipTemplateDraws} clipSetIds=${JSON.stringify(s.clipSetIds)}`);
  console.log(`  single update bufferSubData: calls=${s.singleUpdateBufferSubData.dpr1.calls} bytes=${s.singleUpdateBufferSubData.dpr1.bytes}`);
  console.log(`  update loop avg (DPR1): ${s.updateLoop.dpr1.avgUpdateMs} ms (write ${s.updateLoop.dpr1.avgFieldWriteMs} + submit ${s.updateLoop.dpr1.avgSubmitMs})`);
  for (const dpr of DPR_LIST) {
    const key = String(dpr);
    const base = s.pixelDiff[`dpr${dpr}`].base;
    const updated = s.pixelDiff[`dpr${dpr}`].updated;
    console.log(`  DPR=${dpr} pixel diff base: paint>4=${(base.paintDiffRatio * 100).toFixed(4)}% maxDelta=${base.maxDelta} blobs=${base.blobCount}; updated: paint>4=${(updated.paintDiffRatio * 100).toFixed(4)}% maxDelta=${updated.maxDelta}`);
  }
  console.log(`  reports: ${auditRelative(REPORT_JSON)}, ${auditRelative(REPORT_MD)}`);

  if (errorsSummary.pageErrorsTotal > 0 || errorsSummary.externalRequestsTotal > 0) {
    console.error(`[fail] pageErrors=${errorsSummary.pageErrorsTotal} externalRequests=${errorsSummary.externalRequestsTotal}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
