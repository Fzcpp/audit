/**
 * Single-Chrome, single-page CDP session helpers for the stress runner.
 * Process tree teardown is intentionally idempotent: taskkill /F /T /PID is
 * invoked from the runner's finally block, followed by profile dir removal.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  buildChromeArgs,
  createCdpClient,
  extractDevToolsWsUrl,
  terminateChromeChild,
} from '../air-demo/run-headless.mjs';
import { RAF_RING_CAPACITY } from './page-scripts.mjs';

export const VIEWPORT = Object.freeze({ width: 1280, height: 800 });
export const DEFAULT_CDP_TIMEOUT_MS = 30000;

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Build Chrome args for real-GPU stress runs: reuse buildChromeArgs then swap
 * swiftshader for ANGLE D3D11; optionally uncapped vsync.
 */
export function buildStressChromeArgs({ userDataDir, uncapped }) {
  const base = buildChromeArgs({
    userDataDir,
    width: VIEWPORT.width,
    height: VIEWPORT.height,
    url: 'about:blank',
    extraArgs: [
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
    ],
  });
  const filtered = base.filter((arg) => (
    arg !== '--use-angle=swiftshader'
    && arg !== '--enable-unsafe-swiftshader'
  ));
  // Insert GPU flags before the trailing url argument.
  const urlArg = filtered.pop();
  const extra = ['--use-angle=d3d11', '--ignore-gpu-blocklist'];
  if (uncapped) extra.push('--disable-gpu-vsync', '--disable-frame-rate-limit');
  return [...filtered, ...extra, urlArg];
}

export function killChromeTree(pid) {
  if (!Number.isInteger(pid)) return;
  try {
    spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', timeout: 10000 });
  } catch { /* best effort */ }
}

export function removeProfileDir(dir) {
  if (typeof dir !== 'string') return false;
  try {
    const tmp = path.resolve(osTmpDir());
    const resolved = path.resolve(dir);
    const rel = path.relative(tmp, resolved);
    if (!rel.startsWith('air-game-stress-profile-')) return false;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
        return true;
      } catch {
        spawnSync('powershell', ['-NoProfile', '-Command', `Start-Sleep -Milliseconds ${250 * (attempt + 1)}`], { stdio: 'ignore', timeout: 5000 });
      }
    }
    try { fs.rmSync(resolved, { recursive: true, force: true }); return true; } catch { return false; }
  } catch {
    return false;
  }
}

function osTmpDir() {
  return os.tmpdir();
}

/**
 * Launch headless Chrome and attach to its initial page target.
 * Returns handle with { child, cdp, sessionId, wsUrl, chromeVersion, close() }.
 */
export async function launchChromeSession({ chromePath, userDataDir, uncapped, readyTimeoutMs = DEFAULT_CDP_TIMEOUT_MS, onStderr }) {
  const args = buildStressChromeArgs({ userDataDir, uncapped });
  let stderrText = '';
  let exited = false;
  let spawnError = null;
  const child = spawn(chromePath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const exitPromise = new Promise((resolve) => {
    const settle = (code, signal) => {
      if (exited) return;
      exited = true;
      resolve({ code: code ?? (spawnError ? -1 : null), signal: signal || null });
    };
    child.once('error', (err) => { spawnError = err; settle(null, null); });
    child.once('exit', (code, signal) => settle(code, signal));
    child.once('close', (code, signal) => settle(code, signal));
  });
  child.stderr?.on('data', (d) => {
    stderrText = (stderrText + String(d)).slice(-131072);
    if (typeof onStderr === 'function') onStderr(stderrText);
  });
  child.stdout?.on('data', () => {});

  const deadline = Date.now() + Math.min(readyTimeoutMs, 20000);
  let wsUrl = null;
  while (!wsUrl && Date.now() < deadline) {
    if (spawnError) throw new Error(`Chrome spawn failed: ${spawnError.message || spawnError}`);
    wsUrl = extractDevToolsWsUrl(stderrText);
    if (wsUrl) break;
    try {
      const content = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
      if (content.length >= 2 && content[0] && content[1]) {
        wsUrl = `ws://127.0.0.1:${content[0]}${content[1]}`;
        break;
      }
    } catch { /* not written yet */ }
    if (exited) throw new Error(`Chrome exited prematurely; stderr: ${stderrText.slice(-600)}`);
    await sleep(50);
  }
  if (!wsUrl) {
    killChromeTree(child.pid);
    throw new Error(`Timed out waiting for Chrome DevTools endpoint; stderr: ${stderrText.slice(-600)}`);
  }

  let chromeVersion = null;
  try {
    const versionUrl = new URL('/json/version', wsUrl.replace(/^ws:/, 'http:')).href;
    const res = await fetch(versionUrl, { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const info = await res.json();
      chromeVersion = info && info.Browser ? String(info.Browser) : null;
    }
  } catch { /* optional */ }

  const cdp = createCdpClient(wsUrl, { callTimeoutMs: DEFAULT_CDP_TIMEOUT_MS });
  await cdp.connect();
  const targets = await cdp.send('Target.getTargets');
  const pageTarget = (targets.targetInfos || []).find((t) => t.type === 'page')
    || (targets.targetInfos || [])[0];
  if (!pageTarget) throw new Error('No page target found in Chrome');
  const attach = await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
  const sessionId = attach && attach.sessionId;
  if (!sessionId) throw new Error('Target.attachToTarget returned no sessionId');
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Log.enable', {}, sessionId);
  await cdp.send('Performance.enable', {}, sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: VIEWPORT.width,
    height: VIEWPORT.height,
    deviceScaleFactor: 1,
    mobile: false,
  }, sessionId);

  return {
    child,
    cdp,
    sessionId,
    wsUrl,
    chromeVersion,
    stderrTail: () => stderrText.slice(-400),
    async close() {
      try { cdp.close(); } catch { /* ignore */ }
      try { await terminateChromeChild(child, exitPromise, 2500, { exited, spawnError }); } catch { /* ignore */ }
      if (child.pid) killChromeTree(child.pid);
    },
  };
}

/** Evaluate a JSON-string-producing expression; returns parsed JSON or { __evalError }. */
export async function evaluateJson(cdp, sessionId, expression, { timeout = DEFAULT_CDP_TIMEOUT_MS } = {}) {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: false,
  }, sessionId);
  if (res && res.exceptionDetails) {
    return { __evalError: res.exceptionDetails.text || 'evaluate exception' };
  }
  const raw = res && res.result ? res.result.value : undefined;
  if (typeof raw !== 'string') return { __evalError: 'non-string evaluate result' };
  try { return JSON.parse(raw); } catch (err) { return { __evalError: `JSON parse failed: ${err.message}` }; }
}

export async function captureScreenshot(cdp, sessionId) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, sessionId);
  if (!shot || !shot.data) throw new Error('Page.captureScreenshot returned no data');
  return Buffer.from(shot.data, 'base64');
}

export async function getPerformanceMetrics(cdp, sessionId) {
  const res = await cdp.send('Performance.getMetrics', {}, sessionId);
  const out = {};
  for (const m of (res && res.metrics) || []) {
    if (m && typeof m.name === 'string') out[m.name] = m.value;
  }
  return out;
}

export async function clickAt(cdp, sessionId, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }, sessionId);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 }, sessionId);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }, sessionId);
}

export async function mouseMove(cdp, sessionId, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }, sessionId);
}

export async function keyDown(cdp, sessionId, ev) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: ev.key,
    code: ev.code,
    windowsVirtualKeyCode: ev.keyCode,
    nativeVirtualKeyCode: ev.keyCode,
  }, sessionId);
}

export async function keyUp(cdp, sessionId, ev) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: ev.key,
    code: ev.code,
    windowsVirtualKeyCode: ev.keyCode,
    nativeVirtualKeyCode: ev.keyCode,
  }, sessionId);
}

export async function pressEnter(cdp, sessionId) {
  const ev = { key: 'Enter', code: 'Enter', keyCode: 13 };
  await keyDown(cdp, sessionId, ev);
  await sleep(30);
  await keyUp(cdp, sessionId, ev);
}

export { RAF_RING_CAPACITY };
