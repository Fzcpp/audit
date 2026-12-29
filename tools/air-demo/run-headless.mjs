/**
 * AIR1 static demo headless Chrome smoke gate runner (Node built-ins only).
 *
 * Launches local Chrome headless with an isolated temporary `--user-data-dir` under OS Temp,
 * attaches over Chrome DevTools Protocol using Node's built-in `WebSocket` + `fetch` (no Playwright,
 * no third-party dependencies), loads the demo from `serve.mjs` over HTTP, waits for real rAF frames
 * and `window.__airDemoReady === true`, then captures:
 *   - `Page.captureScreenshot` PNG bytes (and optional `--screenshot <path>` copy, OS Temp default)
 *   - `collectAirBrowserEvidenceInPage` probe (`window.__audit`, canvas count, visible non-canvas, ...)
 *   - hidden evidence JSON from `<html data-air-demo-evidence="...">` (cross-checked with probe)
 *   - CDP `Runtime.consoleAPICalled` / `Runtime.exceptionThrown` / `Log.entryAdded` errors
 *
 * Evaluates air-gate (`assertNoDomUiEvidence`, `checkDiagnosticsSnapshot`,
 * `validateDiagnosticsSnapshot`, `evaluateRenderRunGate`, `runBrowserGate`, PNG decode pixel probes)
 * plus `buildDemoReport`, writes deterministic report JSON (no timestamps), and exits 0 on pass / 1
 * on any failure (fail-closed on missing Chrome, WebSocket/CDP failure, timeout, missing diagnostics).
 *
 * Browser channel discipline:
 *   - Functional deterministic gate (not a perf window; report sets `windowValid=false`, `perfClaim=false`).
 *   - Refuses to start when main-root `.team/air-perf-active` or `.team/chrome.lock` exists (unless
 *     `--ignore-browser-locks` is explicitly passed for hermetic unit tests with a mocked launcher).
 *   - Acquires one `.team/slots/` slot via atomic `wx` create when `.team/slots` exists; releases via
 *     `renameSync` to `released-<name>-<ts>` (never `rm` on `.team`), per audit AGENTS.md §5.
 *
 * Usage / CLI flags:
 *   node audit/tools/air-demo/run-headless.mjs
 *     [--chrome <path>]            (env CHROME; default C:/Program Files/Google/Chrome/Application/chrome.exe)
 *     [--url <demoUrl>]            (default starts local static server on 127.0.0.1:0)
 *     [--out <report.json>]        (default <os.tmpdir()>/air1-static-demo/report.json)
 *     [--screenshot <shot.png>]    (default <os.tmpdir()>/air1-static-demo/screenshot.png)
 *     [--timeout-ms <ms>]          (default 20000 overall boot/frame wait; per-CDP-call timeout 10000)
 *     [--keep-profile]             (keep temp Chrome profile for debugging; cleaned by default)
 *     [--no-font]                  (disable optional font loading -> boxes-only sample)
 *     [--legacy-wasm]              (LEGACY opt-in: boot the standalone layout/shaper wasm path;
 *                                  default is the unified audit_core.wasm(.br) + unifiedCore)
 *     [--dump-dom]                 (strict evidence cross-check: CDP outerHTML + native --dump-dom)
 *     [--ignore-browser-locks]     (skip .team lock/slot guard; for tests only)
 *
 * Environment:
 *   CHROME   path to Chrome executable (fallback when --chrome omitted)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startStaticServer } from './serve.mjs';
import { buildDemoReport, stableStringify, extractHiddenEvidenceFromDom } from './eval.mjs';
import { buildBrowserProbeScript } from '../air-gate/browser-gate.mjs';
import { buildExpectedPixelProbes } from '../../demo/air1-static/boot.mjs';

const MODULE_PATH = fileURLToPath(import.meta.url);

export const DEFAULT_CHROME_PATH = process.platform === 'win32'
  ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
  : (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');

export const DEFAULT_TIMEOUT_MS = 20000;
export const DEFAULT_CDP_CALL_TIMEOUT_MS = 10000;

/**
 * Locate main checkout root that actually contains `.team/`.
 *
 * Search order (deliberately `.team`-first):
 *   1. Walk upward from `startDir` (explicit `options.cwd` / `process.cwd()`).
 *   2. Walk upward from this module's own directory (`import.meta.url`).
 *   3. `git rev-parse --git-common-dir` parent (legacy fallback).
 *   4. Walk looking for `.git`, then `startDir` itself.
 *
 * Steps 1-2 must precede the git fallback: `audit/` is its own nested git
 * checkout in the main checkout (`audit/.git` exists), so git-common-dir
 * from inside `audit/` resolves to the inner repo and would silently miss
 * the outer `.team/chrome.lock` / `air-perf-active` guards (P2-3). The
 * module-location walk also covers non-git cwd invocations
 * (`node /path/to/run-headless.mjs` from a temp dir), where step 1 finds
 * nothing but step 2 still locates the checkout's `.team`.
 */
function findAncestorWithTeam(startDir) {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 32; i += 1) {
    try {
      const teamPath = path.join(cur, '.team');
      if (fs.existsSync(teamPath) && fs.statSync(teamPath).isDirectory()) return cur;
    } catch {
      // Unreadable ancestor: keep walking.
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function findMainRepoRoot(startDir = process.cwd()) {
  const fromCwd = findAncestorWithTeam(startDir);
  if (fromCwd) return fromCwd;
  const fromModule = findAncestorWithTeam(path.dirname(MODULE_PATH));
  if (fromModule) return fromModule;
  try {
    const commonDir = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: startDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    if (commonDir) return path.dirname(path.resolve(commonDir));
  } catch {
    // Fallback: walk up looking for .git.
  }
  let cur = path.resolve(startDir);
  for (let i = 0; i < 32; i += 1) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(startDir);
}

/**
 * Resolve Chrome executable path. Returns `{ ok, path, source, reason }`.
 * `existsSyncFn` / `statSyncFn` injectable for pure tests.
 */
export function resolveChromePath(options = {}) {
  const env = options.env || process.env;
  const explicit = options.chromePath !== undefined && options.chromePath !== null && options.chromePath !== ''
    ? options.chromePath
    : null;
  const candidate = explicit || (typeof env.CHROME === 'string' && env.CHROME.trim() ? env.CHROME.trim() : DEFAULT_CHROME_PATH);
  const source = explicit ? 'option' : (env.CHROME ? 'env.CHROME' : 'default');
  if (!candidate || typeof candidate !== 'string') {
    return { ok: false, path: null, source, reason: 'Chrome path empty' };
  }
  const exists = options.existsSync || fs.existsSync;
  const stat = options.statSync || fs.statSync;
  try {
    if (!exists(candidate)) {
      return { ok: false, path: candidate, source, reason: `Chrome executable not found at ${candidate}` };
    }
    if (!stat(candidate).isFile()) {
      return { ok: false, path: candidate, source, reason: `Chrome path is not a file: ${candidate}` };
    }
  } catch (err) {
    return { ok: false, path: candidate, source, reason: `Chrome path check failed: ${err && err.message ? err.message : String(err)}` };
  }
  return { ok: true, path: path.resolve(candidate), source, reason: null };
}

/**
 * Build headless Chrome CLI arguments (pure, deterministic given inputs).
 */
export function buildChromeArgs(options = {}) {
  const userDataDir = options.userDataDir || '/tmp/air-demo-profile';
  const width = Number.isInteger(options.width) && options.width > 0 ? options.width : 800;
  const height = Number.isInteger(options.height) && options.height > 0 ? options.height : 600;
  const extraArgs = Array.isArray(options.extraArgs) ? options.extraArgs : [];

  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu-sandbox',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    `--window-size=${width},${height}`,
    '--force-device-scale-factor=1',
    '--high-dpi-support=1',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--metrics-recording-only',
    '--mute-audio',
    '--hide-scrollbars',
    ...extraArgs,
    options.url || 'about:blank',
  ];
  return args;
}

export function buildHeadlessPageUrl(url, options = {}) {
  const query = [];
  if (options.disableFont) query.push('disableFont=1');
  if (options.legacyWasm) query.push('legacy-wasm=1');
  if (query.length === 0) return url;
  return url + (String(url).includes('?') ? '&' : '?') + query.join('&');
}

export function parseRunnerArgs(argv = process.argv.slice(2)) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case '--chrome': options.chromePath = next(); break;
      case '--url': options.url = next(); break;
      case '--out': options.reportPath = next(); break;
      case '--screenshot': options.screenshotPath = next(); break;
      case '--timeout-ms': options.timeoutMs = Number(next()); break;
      case '--keep-profile': options.keepProfile = true; break;
      case '--no-font': options.disableFont = true; break;
      case '--legacy-wasm': options.legacyWasm = true; break;
      case '--dump-dom': options.dumpDom = true; break;
      case '--ignore-browser-locks': options.ignoreBrowserLocks = true; break;
      case '--help':
      case '-h': options.help = true; break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

export function formatRunnerHelp() {
  return [
    'Usage: node audit/tools/air-demo/run-headless.mjs [options]',
    '  --chrome <path>          Chrome executable (default: $CHROME or ' + DEFAULT_CHROME_PATH + ')',
    '  --url <url>              Existing demo URL (default: start embedded static server)',
    '  --out <file.json>        Report JSON output path (default: OS Temp/air1-static-demo/report.json)',
    '  --screenshot <file.png>  Screenshot PNG output path (default: OS Temp/air1-static-demo/screenshot.png)',
    '  --timeout-ms <ms>        Wait budget for frames/readiness (default: 20000)',
    '  --keep-profile           Keep temporary Chrome user-data-dir',
    '  --no-font                Disable optional text label rendering',
    '  --legacy-wasm            Legacy opt-in: boot the standalone layout/shaper wasm path (default: unified audit_core.wasm(.br))',
    '  --dump-dom               Strict cross-check of hidden evidence (CDP outerHTML + native --dump-dom)',
    '  --ignore-browser-locks   Skip .team lock/slot guard (testing only)',
    'Exit codes: 0 = smoke gate PASS, 1 = FAIL (fail-closed).',
  ].join('\n');
}

/**
 * Whether a `.team/slots/` entry name counts as an active slot.
 *
 * Mirrors `tools/harness/clean-window.mjs` `listActiveSlots`: every file-like
 * entry counts except dotfiles, `released*` names, and README/cleanup
 * markers. Sibling workers create `.slot` and extensionless names
 * (`w-m492-debug-17020.slot`, `1.slot`), so filtering to `.lock` would
 * undercount and over-subscribe beyond the cap (P2-2).
 */
export function isActiveSlotName(name) {
  if (typeof name !== 'string' || name.length === 0) return false;
  if (name.startsWith('.')) return false;
  const lower = name.toLowerCase();
  if (lower.includes('released')) return false;
  if (lower.startsWith('readme') || lower.includes('v5-cleanup') || lower.includes('cleanup-marker') || lower === 'cleanup') return false;
  return true;
}

export function listActiveSlotNames(slotsDir, options = {}) {
  const io = options.io || fs;
  let entries;
  try {
    entries = io.readdirSync(slotsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const active = [];
  for (const ent of entries || []) {
    let name;
    let isFileLike = true;
    if (typeof ent === 'string') {
      name = ent;
    } else if (ent && typeof ent === 'object') {
      name = ent.name;
      if (typeof ent.isFile === 'function' && typeof ent.isSymbolicLink === 'function') {
        try {
          isFileLike = ent.isFile() === true || ent.isSymbolicLink() === true;
        } catch {
          isFileLike = false;
        }
      } else if (typeof ent.isFile === 'function') {
        try { isFileLike = ent.isFile() === true; } catch { isFileLike = false; }
      }
    } else {
      continue;
    }
    if (!isActiveSlotName(name)) continue;
    // String-only directory listings (older fake-io shapes) cannot prove
    // file-ness from the entry; fall back to statSync when available.
    if (typeof ent === 'string' && typeof io.statSync === 'function') {
      try { isFileLike = io.statSync(path.join(slotsDir, name)).isFile(); } catch { isFileLike = false; }
    }
    if (!isFileLike) continue;
    active.push(name);
  }
  active.sort();
  return active;
}

export function countActiveBrowserSlots(slotsDir, options = {}) {
  return listActiveSlotNames(slotsDir, options).length;
}

/**
 * Atomic slot acquisition + rename-release guard (audit AGENTS.md §5.3/§5.4).
 * Never touches `chrome.lock`; refuses if `chrome.lock` or `air-perf-active` exists.
 * Post-create recount rolls back when the active count exceeds `maxSlots`
 * (check-then-create race), and release verifies slot ownership before rename.
 */
export async function acquireBrowserSlot(options = {}) {
  if (options.ignoreBrowserLocks) {
    return { ok: true, slotPath: null, release: async () => ({ released: false, skipped: true }) };
  }
  const mainRoot = options.mainRoot || findMainRepoRoot(options.cwd || process.cwd());
  const teamDir = path.join(mainRoot, '.team');
  const lockPath = path.join(teamDir, 'chrome.lock');
  const perfFlagPath = path.join(teamDir, 'air-perf-active');
  const slotsDir = path.join(teamDir, 'slots');
  const io = options.io || fs;
  const exists = options.existsSync || (options.io && typeof options.io.existsSync === 'function' ? options.io.existsSync.bind(options.io) : fs.existsSync);

  const checkLocks = () => {
    if (exists(lockPath)) return { ok: false, reason: `chrome.lock exists at ${lockPath}; refusing browser run` };
    if (exists(perfFlagPath)) return { ok: false, reason: `air-perf-active exists at ${perfFlagPath}; refusing browser run` };
    return { ok: true };
  };

  const initialCheck = checkLocks();
  if (!initialCheck.ok) return { ok: false, reason: initialCheck.reason, release: async () => {} };

  if (!exists(slotsDir)) {
    // No .team/slots in standalone checkouts: still enforce chrome.lock/air-perf-active absence.
    return { ok: true, slotPath: null, release: async () => ({ released: false, reason: 'no-slots-dir' }) };
  }

  const maxSlots = Number.isInteger(options.maxSlots) ? options.maxSlots : 2;
  const deadline = Date.now() + (options.slotWaitMs ?? 0);
  const owner = options.owner || 'air-demo-m535';
  const pid = Number.isInteger(options.pid) ? options.pid : process.pid;
  const token = options.token || `token=${owner}; pid=${pid}; start=${new Date().toISOString()}`;
  const slotContent = `${token}\nexport owner=${owner}; pid=${pid}; task=M535-air1-static-demo; start=${new Date().toISOString()}\n`;
  const slotName = `slot-${owner}-${pid}-${Date.now()}.lock`;
  const slotPath = path.join(slotsDir, slotName);

  const countActiveSlots = () => countActiveBrowserSlots(slotsDir, { io });

  const rollbackSlot = () => {
    try { io.renameSync(slotPath, path.join(slotsDir, `released-${path.basename(slotPath)}-${Date.now()}`)); }
    catch { /* best effort */ }
  };

  for (;;) {
    const lc = checkLocks();
    if (!lc.ok) return { ok: false, reason: lc.reason, release: async () => {} };
    if (countActiveSlots() < maxSlots) {
      try {
        io.writeFileSync(slotPath, slotContent, { flag: 'wx' });
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          if (Date.now() >= deadline) {
            return { ok: false, reason: `active browser slots full (max ${maxSlots}) at ${slotsDir}`, release: async () => {} };
          }
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        return { ok: false, reason: `slot create failed: ${err.message}`, release: async () => {} };
      }
      // Post-create recount: a concurrent worker may have taken the last
      // slot between the count and our wx create. Roll back if over cap.
      const afterCheck = checkLocks();
      if (!afterCheck.ok) {
        rollbackSlot();
        return { ok: false, reason: afterCheck.reason, release: async () => {} };
      }
      if (countActiveSlots() > maxSlots) {
        rollbackSlot();
        if (Date.now() >= deadline) {
          return { ok: false, reason: `active browser slots full (max ${maxSlots}) at ${slotsDir}`, release: async () => {} };
        }
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      break;
    }
    if (Date.now() >= deadline) {
      return { ok: false, reason: `active browser slots full (max ${maxSlots}) at ${slotsDir}`, release: async () => {} };
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  let released = false;
  return {
    ok: true,
    slotPath,
    release: async () => {
      if (released) return { released: false, alreadyReleased: true };
      // Verify ownership before rename: refuse to rename a slot file whose
      // content no longer carries our pid/token (AGENTS.md §5.4).
      let content = '';
      try {
        content = String(io.readFileSync(slotPath, 'utf8'));
      } catch (err) {
        return { released: false, error: `slot ownership read failed: ${err && err.message ? err.message : String(err)}`, reason: 'ownership-unverifiable' };
      }
      if (!content.includes(token) || !content.includes(`pid=${pid}`)) {
        return { released: false, reason: 'ownership-mismatch', error: 'slot ownership mismatch; refusing rename' };
      }
      released = true;
      try {
        const target = path.join(slotsDir, `released-${path.basename(slotPath)}-${Date.now()}`);
        io.renameSync(slotPath, target);
        return { released: true, target };
      } catch (err) {
        return { released: false, error: err && err.message ? err.message : String(err) };
      }
    },
  };
}

/**
 * Minimal Chrome DevTools Protocol client over Node built-in WebSocket.
 */
export function createCdpClient(webSocketUrl, options = {}) {
  const WebSocketCtor = options.WebSocket || globalThis.WebSocket;
  if (typeof WebSocketCtor !== 'function') {
    throw new Error('createCdpClient requires global WebSocket (Node >= 22) or options.WebSocket injection');
  }
  const callTimeoutMs = options.callTimeoutMs || DEFAULT_CDP_CALL_TIMEOUT_MS;
  let seq = 0;
  let ws = null;
  const pending = new Map();
  const listeners = new Map();

  function on(event, fn) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);
    return () => listeners.get(event).delete(fn);
  }

  function emit(event, params, sessionId) {
    const set = listeners.get(event);
    if (set) for (const fn of set) {
      try { fn(params, sessionId); } catch { /* listener isolation */ }
    }
  }

  function connect() {
    return new Promise((resolve, reject) => {
      try {
        ws = new WebSocketCtor(webSocketUrl);
      } catch (err) {
        reject(err);
        return;
      }
      const timer = setTimeout(() => {
        reject(new Error(`CDP WebSocket connect timed out after ${callTimeoutMs}ms`));
        try { ws.close(); } catch { /* ignore */ }
      }, callTimeoutMs);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(client);
      });
      ws.addEventListener('error', (ev) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${ev && ev.message ? ev.message : 'connection failed'}`));
      });
      ws.addEventListener('close', () => {
        for (const [, p] of pending) {
          clearTimeout(p.timer);
          p.reject(new Error('CDP WebSocket closed while request in flight'));
        }
        pending.clear();
      });
      ws.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
        } catch {
          return;
        }
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(`CDP ${p.method} error: ${msg.error.message || JSON.stringify(msg.error)}`));
          else p.resolve(msg.result);
          return;
        }
        if (msg.method) emit(msg.method, msg.params || {}, msg.sessionId);
      });
    });
  }

  function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      if (!ws || ws.readyState !== 1) {
        reject(new Error(`CDP WebSocket not open for ${method}`));
        return;
      }
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${callTimeoutMs}ms`));
      }, callTimeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  function close() {
    if (ws) {
      try { ws.close(); } catch { /* ignore */ }
      ws = null;
    }
  }

  const client = { connect, send, on, close };
  return client;
}

async function fetchJson(fetchFn, url, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read browser-level DevTools WebSocket URL from stderr banner or DevToolsActivePort file.
 */
export function extractDevToolsWsUrl(stderrText) {
  if (typeof stderrText !== 'string') return null;
  const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrText);
  return m ? m[1] : null;
}

/**
 * Cross-check hidden evidence parsed out of serialized DOM (`outerHTML`)
 * against the direct in-page readbacks. Pure so unit tests can pin the
 * mismatch branches (P2-4). `context` names the channel in messages:
 * `cdp-dom` for the `documentElement.outerHTML` read, `dump-dom` for the
 * native `--dump-dom` subprocess output.
 *
 * Full agreement required: evidence is present, `ready === true`,
 * `status === 'ready'`, `framesRendered` matches the live demo state, and
 * `diagnostics.frameCount` matches the probe diagnostics frame count.
 * Returns a list of mismatch strings (empty when consistent).
 */
export function crossCheckHiddenEvidence(extracted, refs = {}) {
  const mismatches = [];
  const context = refs.context || 'dump-dom';
  const ev = extracted && extracted.evidence ? extracted.evidence : null;
  if (!extracted || !extracted.ok || !ev) {
    mismatches.push(`${context} hidden evidence extraction failed: ${extracted ? extracted.reason : 'missing'}`);
    return mismatches;
  }
  if (ev.ready !== true) mismatches.push(`${context} hidden evidence ready must be true, got ${JSON.stringify(ev.ready)}`);
  if (ev.status !== 'ready') mismatches.push(`${context} hidden evidence status must be ready, got ${JSON.stringify(ev.status)}`);
  const demoState = refs.demoState || null;
  if (demoState && Number.isFinite(demoState.framesRendered) && ev.framesRendered !== demoState.framesRendered) {
    mismatches.push(`${context} hidden evidence framesRendered=${ev.framesRendered} disagrees with demoState.framesRendered=${demoState.framesRendered}`);
  }
  const probeDiag = refs.probe && refs.probe.diagnostics ? refs.probe.diagnostics : null;
  const evDiag = ev.diagnostics && typeof ev.diagnostics === 'object' ? ev.diagnostics : null;
  if (probeDiag && evDiag) {
    if (evDiag.frameCount !== probeDiag.frameCount) {
      mismatches.push(`${context} hidden evidence diagnostics.frameCount=${evDiag.frameCount} disagrees with probe frameCount=${probeDiag.frameCount}`);
    }
    if (evDiag.ready !== probeDiag.ready) {
      mismatches.push(`${context} hidden evidence diagnostics.ready=${evDiag.ready} disagrees with probe ready=${probeDiag.ready}`);
    }
  } else if (probeDiag && !demoState) {
    // No live frame reference at all: frame consistency cannot be proven.
    mismatches.push(`${context} hidden evidence lacks diagnostics to cross-check against probe`);
  }
  if (refs.hiddenEvidence && ev.status !== refs.hiddenEvidence.status) {
    mismatches.push(`${context} hidden evidence status=${ev.status} disagrees with direct attribute status=${refs.hiddenEvidence.status}`);
  }
  return mismatches;
}

function attachPartialEvidence(err, partial, extra = {}) {
  if (err && typeof err === 'object') {
    err.partial = {
      demoState: partial.demoState ?? null,
      probe: partial.probe ?? null,
      screenshotBytes: partial.screenshotBytes ?? null,
      consoleMessages: [...(partial.consoleMessages || [])],
      pageErrors: [...(partial.pageErrors || [])],
      hiddenEvidence: partial.hiddenEvidence ?? null,
      chromeVersion: partial.chromeVersion ?? null,
      timedOut: partial.timedOut === true,
      stderrTail: extra.stderrTail || '',
    };
  }
  return err;
}

/**
 * Spawn Chrome and capture CDP evidence. All child handles cleaned up in `finally`.
 * On failure the thrown error carries a `partial` snapshot of evidence
 * collected before the failure (probe, demoState, console/page errors,
 * screenshot bytes when present) so `runHeadlessDemo` can still build a
 * fail-closed report from it instead of discarding everything (P2-1).
 * `deps` supports injected `spawnFn`, `fetchFn`, `cdpFactory`, `sleepFn` for mocked tests.
 */
export async function captureInChrome(options, deps = {}) {
  const spawnFn = deps.spawn || spawn;
  const fetchFn = deps.fetch || fetch;
  const cdpFactory = deps.cdpFactory || createCdpClient;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const tmpRoot = options.tempRoot || os.tmpdir();
  const userDataDir = options.userDataDir || fs.mkdtempSync(path.join(tmpRoot, 'air1-demo-profile-'));
  const ownsUserDataDir = !options.userDataDir;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;

  const chromeArgs = buildChromeArgs({
    userDataDir,
    width: 800,
    height: 600,
    url: 'about:blank',
    extraArgs: options.extraChromeArgs,
  });

  let child = null;
  let stderrText = '';
  let stdoutText = '';
  let exited = false;
  let exitCode = null;
  let spawnError = null;
  let exitPromise = new Promise(() => {});
  let cdp = null;
  // Evidence collected so far; preserved into the structured error when a
  // later CDP step fails so `runHeadlessDemo` keeps probe/console/state.
  const partial = {
    demoState: null,
    probe: null,
    screenshotBytes: null,
    consoleMessages: [],
    pageErrors: [],
    hiddenEvidence: null,
    chromeVersion: null,
  };

  try {
    // `spawnFn` inside the try: synchronous throws (EINVAL/UNKNOWN on
    // Windows wrappers) must still hit the finally cleanup below instead
    // of leaking the temp profile (P2-1).
    child = spawnFn(options.chromePath, chromeArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    exitPromise = new Promise((resolve) => {
      const settle = (code, signal) => {
        if (exited) return;
        exited = true;
        exitCode = code !== undefined && code !== null ? code : (spawnError ? -1 : null);
        resolve({ code: exitCode, signal: signal || null });
      };
      // On Windows a failed exec emits 'error' then 'close', never 'exit'.
      // Without an 'error' listener Node crashes the whole process with
      // "Unhandled 'error' event" before any finally can run.
      child.once('error', (err) => {
        if (!spawnError) spawnError = err;
        settle(typeof child.exitCode === 'number' ? child.exitCode : null, null);
      });
      child.once('exit', (code, signal) => settle(code, signal));
      child.once('close', (code, signal) => settle(code, signal));
    });
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (d) => { stderrText = (stderrText + d.toString()).slice(-131072); });
    }
    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (d) => { stdoutText = (stdoutText + d.toString()).slice(-32768); });
    }

    // Wait for DevTools WebSocket URL banner.
    const wsDeadline = Date.now() + Math.min(timeoutMs, 15000);
    let wsUrl = null;
    while (!wsUrl && Date.now() < wsDeadline) {
      if (spawnError) {
        const spawnErr = new Error(`Chrome spawn failed: ${spawnError.message || String(spawnError)}`);
        spawnErr.code = spawnError.code || 'CHROME_SPAWN_ERROR';
        spawnErr.partial = { ...partial, chromeArgs, stderrTail: stderrText.slice(-400) };
        throw spawnErr;
      }
      wsUrl = extractDevToolsWsUrl(stderrText);
      if (wsUrl) break;
      const portFile = path.join(userDataDir, 'DevToolsActivePort');
      try {
        const content = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
        if (content.length >= 2 && content[0] && content[1]) {
          wsUrl = `ws://127.0.0.1:${content[0]}${content[1]}`;
          break;
        }
      } catch {
        // File not written yet.
      }
      if (exited) {
        if (spawnError) {
          const spawnErr = new Error(`Chrome spawn failed: ${spawnError.message || String(spawnError)}`);
          spawnErr.code = spawnError.code || 'CHROME_SPAWN_ERROR';
          spawnErr.partial = { ...partial, chromeArgs, stderrTail: stderrText.slice(-400) };
          throw spawnErr;
        }
        throw new Error(`Chrome exited prematurely with code ${exitCode}; stderr: ${stderrText.slice(-600)}`);
      }
      await sleep(50);
    }
    if (spawnError) {
      const spawnErr = new Error(`Chrome spawn failed: ${spawnError.message || String(spawnError)}`);
      spawnErr.code = spawnError.code || 'CHROME_SPAWN_ERROR';
      spawnErr.partial = { ...partial, chromeArgs, stderrTail: stderrText.slice(-400) };
      throw spawnErr;
    }
    if (!wsUrl) throw new Error(`Timed out waiting for Chrome DevTools endpoint; stderr: ${stderrText.slice(-600)}`);

    const versionUrl = new URL('/json/version', wsUrl.replace(/^ws:/, 'http:')).href;
    let chromeVersion = null;
    try {
      const verInfo = await fetchJson(fetchFn, versionUrl, 5000);
      chromeVersion = verInfo && verInfo.Browser ? String(verInfo.Browser) : null;
      partial.chromeVersion = chromeVersion;
    } catch {
      // Version metadata optional; WS URL is enough.
    }

    cdp = cdpFactory(wsUrl, { callTimeoutMs: DEFAULT_CDP_CALL_TIMEOUT_MS, WebSocket: deps.WebSocket });
    await cdp.connect();

    const targets = await cdp.send('Target.getTargets');
    const pageTarget = (targets.targetInfos || []).find((t) => t.type === 'page');
    if (!pageTarget) throw new Error('No page target found in Chrome');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });

    const consoleMessages = partial.consoleMessages;
    const pageErrors = partial.pageErrors;
    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        const text = (p.args || []).map((a) => a.value !== undefined ? String(a.value) : (a.description || '')).join(' ');
        consoleMessages.push({ type: 'error', text });
      }
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      const d = p.exceptionDetails || {};
      pageErrors.push(d.exception && d.exception.description ? d.exception.description : (d.text || 'uncaught exception'));
    });
    cdp.on('Log.entryAdded', (p) => {
      const entry = p.entry || {};
      if (entry.level === 'error') {
        consoleMessages.push({ type: 'error', text: entry.text || 'log error' });
      }
    });

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Log.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 800, height: 600, deviceScaleFactor: 1, mobile: false }, sessionId);

    const pageUrl = buildHeadlessPageUrl(options.url, options);
    await cdp.send('Page.navigate', { url: pageUrl }, sessionId);

    const bootDeadline = Date.now() + timeoutMs;
    let demoState = null;
    let timedOut = false;

    while (Date.now() < bootDeadline) {
      const evalRes = await cdp.send('Runtime.evaluate', {
        expression: 'JSON.stringify({ readyFlag: window.__airDemoReady === true, state: window.__airDemoState || null })',
        returnByValue: true,
      }, sessionId);
      const rawVal = evalRes && evalRes.result && evalRes.result.value;
      if (typeof rawVal === 'string') {
        try {
          const parsed = JSON.parse(rawVal);
          if (parsed.state) {
            demoState = parsed.state;
            partial.demoState = demoState;
          }
          if (parsed.readyFlag && parsed.state && parsed.state.status === 'ready') break;
          if (parsed.state && parsed.state.status === 'error') break;
        } catch {
          // Retry next poll.
        }
      }
      await sleep(100);
    }

    if (!demoState || demoState.status !== 'ready' || demoState.ready !== true) {
      timedOut = demoState === null || demoState.status !== 'error';
      partial.timedOut = timedOut;
    }

    // Capture probe via official browser-gate in-page collector script.
    const probeExpr = buildBrowserProbeScript({ canvasId: 'air-canvas' });
    const probeRes = await cdp.send('Runtime.evaluate', { expression: probeExpr, returnByValue: true }, sessionId);
    const probe = probeRes && probeRes.result ? probeRes.result.value : null;
    partial.probe = probe;

    // Ensure screenshot is taken after a compositor-presented frame.
    await cdp.send('Runtime.evaluate', {
      expression: 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',
      awaitPromise: true,
      returnByValue: true,
    }, sessionId);

    const shotRes = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, sessionId);
    const screenshotBytes = shotRes && shotRes.data ? new Uint8Array(Buffer.from(shotRes.data, 'base64')) : null;
    partial.screenshotBytes = screenshotBytes;

    // Also read DOM attribute directly through CDP (non-query DOM channel: documentElement attribute get).
    let hiddenEvidence = null;
    try {
      const attrRes = await cdp.send('Runtime.evaluate', {
        expression: 'document.documentElement.getAttribute("data-air-demo-evidence") || ""',
        returnByValue: true,
      }, sessionId);
      const b64 = attrRes && attrRes.result ? attrRes.result.value : '';
      if (b64) {
        hiddenEvidence = JSON.parse(new TextDecoder().decode(Uint8Array.from(Buffer.from(b64, 'base64'))));
      }
    } catch {
      hiddenEvidence = null;
    }
    partial.hiddenEvidence = hiddenEvidence;

    // `--dump-dom` inside the live CDP session: serialize the post-ready
    // DOM via CDP and cross-check its embedded evidence against the direct
    // attribute/state/probe readbacks. The native `--dump-dom` subprocess
    // pass runs later in `runHeadlessDemo`; see `runDumpDomPass`.
    if (options.dumpDom) {
      const domRes = await cdp.send('Runtime.evaluate', { expression: 'document.documentElement.outerHTML', returnByValue: true }, sessionId);
      const html = domRes && domRes.result ? domRes.result.value : '';
      const extracted = extractHiddenEvidenceFromDom(typeof html === 'string' ? html : '');
      for (const mismatch of crossCheckHiddenEvidence(extracted, {
        context: 'cdp-dom',
        demoState,
        probe,
        hiddenEvidence,
      })) {
        pageErrors.push(mismatch);
      }
    }

    return {
      chromePath: options.chromePath,
      chromeVersion,
      chromeArgs,
      demoState,
      probe,
      screenshotBytes,
      consoleMessages,
      pageErrors,
      timedOut,
      hiddenEvidence,
      stderrTail: stderrText.slice(-400),
    };
  } catch (err) {
    // Preserve whatever evidence was already collected (probe, state,
    // console/page errors, screenshot) on the structured error so the
    // caller builds its fail-closed report from real partial evidence
    // instead of discarding it when a late CDP step rejects.
    if (err && typeof err === 'object' && !err.partial) {
      attachPartialEvidence(err, partial, { stderrTail: stderrText.slice(-400) });
    } else if (err && typeof err === 'object' && err.partial) {
      err.partial = {
        demoState: partial.demoState ?? err.partial.demoState ?? null,
        probe: partial.probe ?? err.partial.probe ?? null,
        screenshotBytes: partial.screenshotBytes ?? err.partial.screenshotBytes ?? null,
        consoleMessages: partial.consoleMessages.length ? [...partial.consoleMessages] : (err.partial.consoleMessages || []),
        pageErrors: partial.pageErrors.length ? [...partial.pageErrors] : (err.partial.pageErrors || []),
        hiddenEvidence: partial.hiddenEvidence ?? err.partial.hiddenEvidence ?? null,
        chromeVersion: partial.chromeVersion ?? err.partial.chromeVersion ?? null,
        timedOut: partial.timedOut === true || err.partial.timedOut === true,
        stderrTail: err.partial.stderrTail || stderrText.slice(-400),
      };
    }
    throw err;
  } finally {
    try { if (cdp) cdp.close(); } catch { /* ignore */ }
    try {
      await terminateChromeChild(child, exitPromise, options.killTimeoutMs ?? 3000, { spawnError, exited });
    } catch { /* ignore */ }
    if (ownsUserDataDir && !options.keepProfile) {
      removeDirWithRetry(userDataDir);
    }
  }
}

export async function terminateChromeChild(child, exitPromise, timeoutMs = 3000, options = {}) {
  if (!child) return { terminated: false, reason: 'no-child' };
  let done = false;
  let settledExit = null;
  if (exitPromise) {
    exitPromise.then((info) => { done = true; settledExit = info; }).catch(() => { done = true; });
  }
  // Failed-spawn children settle via 'error'/'close' with `exitCode` still
  // null; the exitPromise + spawnError flags tell us not to wait/kill.
  if (options.exited || options.spawnError) done = true;
  if (child.exitCode !== null && child.exitCode !== undefined) done = true;
  if (!done) {
    try { child.kill('SIGTERM'); } catch { /* already dead */ }
    const winner = await Promise.race([
      exitPromise.then((info) => ({ settled: true, info })).catch(() => ({ settled: true })),
      new Promise((r) => setTimeout(() => r({ settled: false }), timeoutMs)),
    ]);
    if (winner && winner.settled) {
      done = true;
      settledExit = winner.info || settledExit;
    }
  }
  if (!done && child.exitCode === null) {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    if (exitPromise) {
      const winner = await Promise.race([
        exitPromise.then((info) => ({ settled: true, info })).catch(() => ({ settled: true })),
        new Promise((r) => setTimeout(() => r({ settled: false }), 1500)),
      ]);
      if (winner && winner.settled) settledExit = winner.info || settledExit;
    }
  }
  const exitCode = (child.exitCode !== null && child.exitCode !== undefined)
    ? child.exitCode
    : (settledExit && settledExit.code !== undefined && settledExit.code !== null
      ? settledExit.code
      : (options.spawnError ? -1 : null));
  return { terminated: true, exitCode };
}

export function removeDirWithRetry(dirPath) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return { removed: !fs.existsSync(dirPath), path: dirPath };
    } catch {
      // Windows may briefly hold file handles after process exit; retry synchronously via short sleep.
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150); } catch { /* ignore */ }
    }
  }
  return { removed: !fs.existsSync(dirPath), path: dirPath };
}

/**
 * Optional native `--dump-dom` subprocess helper for `--dump-dom` mode.
 *
 * Empirical finding (Chrome 159 headless on Windows, 2026-12-27): neither `--virtual-time-budget=8000`
 * nor `--timeout=5000` with `--dump-dom` waits for async `fetch` + rAF work — Chrome dumps on `load`
 * (`status: "booting"`, `framesRendered: 0`) and exits 0 within ~0.9s. Therefore `--dump-dom` mode does:
 *   1. Inside the live CDP session, serializes the post-ready DOM
 *      (`document.documentElement.outerHTML`) and strictly cross-checks its
 *      embedded evidence against the direct readbacks (`ready === true`,
 *      `status === 'ready'`, frames/frameCount agree) — see
 *      `crossCheckHiddenEvidence` with context `cdp-dom`.
 *   2. Runs this native `--dump-dom` subprocess pass and applies the same
 *      strict cross-check to its output (context `dump-dom`). A native dump
 *      that fires on load before boot finishes therefore fails the gate
 *      fail-closed instead of passing on mere presence of the attribute.
 */
export async function runDumpDomPass(options = {}, deps = {}) {
  const spawnFn = deps.spawn || spawn;
  const tmpRoot = options.tempRoot || os.tmpdir();
  const profileDir = fs.mkdtempSync(path.join(tmpRoot, 'air1-demo-dumpdom-'));
  const budget = Number.isInteger(options.virtualTimeBudget) ? options.virtualTimeBudget : 8000;
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    `--window-size=${options.width || 800},${options.height || 600}`,
    `--virtual-time-budget=${budget}`,
    '--dump-dom',
    options.url,
  ];
  try {
    return await new Promise((resolve) => {
      let stdout = '';
      let settled = false;
      const child = spawnFn(options.chromePath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        resolve({ ok: false, stdout, reason: `dump-dom timed out after ${budget + 10000}ms` });
      }, budget + 10000);
      if (child.stdout && child.stdout.on) child.stdout.on('data', (d) => { stdout += d.toString(); });
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, stdout, reason: `dump-dom spawn error: ${err.message}` });
      });
      child.once('exit', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: code === 0 && stdout.length > 0, stdout, exitCode: code, reason: code === 0 ? null : `dump-dom exited ${code}` });
      });
      child.once('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: code === 0 && stdout.length > 0, stdout, exitCode: code === undefined ? null : code, reason: code === 0 ? null : `dump-dom exited ${code}` });
      });
    });
  } finally {
    removeDirWithRetry(profileDir);
  }
}

/**
 * Full runner orchestration. Returns `{ report, exitCode, reportPath, screenshotPath, slot }`.
 */
export async function runHeadlessDemo(options = {}, deps = {}) {
  const resolvedOpts = { ...options };
  const env = options.env || process.env;
  const chromeResolution = resolveChromePath({
    chromePath: options.chromePath,
    env,
    existsSync: options.existsSync,
    statSync: options.statSync,
  });

  const tempRoot = options.tempRoot || os.tmpdir();
  const defaultOutDir = path.join(tempRoot, 'air1-static-demo');
  const reportPath = options.reportPath || path.join(defaultOutDir, 'report.json');
  const screenshotPath = options.screenshotPath || path.join(defaultOutDir, 'screenshot.png');

  let screenshotBytesOut = null;
  const writeOutputs = (report) => {
    fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true });
    fs.writeFileSync(reportPath, stableStringify(report) + '\n', 'utf8');
    if (screenshotBytesOut) {
      fs.mkdirSync(path.dirname(path.resolve(screenshotPath)), { recursive: true });
      fs.writeFileSync(screenshotPath, screenshotBytesOut);
    }
  };

  if (!chromeResolution.ok) {
    const report = await buildDemoReport({
      chromePath: null,
      demoState: null,
      probe: null,
      screenshotBytes: null,
      consoleMessages: [],
      pageErrors: [`chrome-path-fail-closed: ${chromeResolution.reason}`],
      timedOut: false,
    }, { probes: buildExpectedPixelProbes() });
    report.chromePathError = chromeResolution.reason;
    report.chromePathCandidate = chromeResolution.path;
    writeOutputs(report);
    return { report, exitCode: 1, reportPath, screenshotPath };
  }

  const acquireSlotFn = deps.acquireBrowserSlot || acquireBrowserSlot;
  const slot = await acquireSlotFn({
    mainRoot: options.mainRoot,
    cwd: options.cwd || process.cwd(),
    ignoreBrowserLocks: options.ignoreBrowserLocks === true,
    maxSlots: options.maxSlots ?? 2,
    slotWaitMs: options.slotWaitMs ?? 0,
    owner: 'air-demo-m535',
  });
  if (!slot.ok) {
    const report = await buildDemoReport({
      chromePath: chromeResolution.path,
      demoState: null,
      probe: null,
      screenshotBytes: null,
      consoleMessages: [],
      pageErrors: [`browser-slot-guard-refused: ${slot.reason}`],
      timedOut: false,
    }, { probes: buildExpectedPixelProbes() });
    report.browserSlotError = slot.reason;
    writeOutputs(report);
    return { report, exitCode: 1, reportPath, screenshotPath, slot };
  }

  let server = null;
  let captured = null;
  let report;
  try {
    let url = options.url;
    if (!url) {
      server = await startStaticServer({ port: 0, host: '127.0.0.1' });
      url = server.url + '/';
    }

    // If `--no-font` requested, run a static server that does not expose font candidates so
    // `resolveOptionalFont` naturally skips text.
    if (options.disableFont && server) {
      await server.close();
      server = await startStaticServer({ port: 0, host: '127.0.0.1', fontDirs: [] });
      url = server.url + '/';
    }

    if (deps.captureFn) {
      captured = await deps.captureFn({ ...resolvedOpts, chromePath: chromeResolution.path, url });
    } else {
      captured = await captureInChrome({ ...resolvedOpts, chromePath: chromeResolution.path, url }, deps);
    }

    if (captured && captured.screenshotBytes) screenshotBytesOut = captured.screenshotBytes;

    // Native `--dump-dom` second pass (see runDumpDomPass notes): strict
    // cross-check of its embedded evidence against the captured state.
    if (options.dumpDom && !deps.captureFn) {
      const dump = await runDumpDomPass({ chromePath: chromeResolution.path, url: buildHeadlessPageUrl(url, resolvedOpts) }, deps);
      if (!dump.ok) {
        captured.pageErrors = [...(captured.pageErrors || []), `dump-dom pass failed: ${dump.reason}`];
      } else {
        const extracted = extractHiddenEvidenceFromDom(dump.stdout);
        for (const mismatch of crossCheckHiddenEvidence(extracted, {
          context: 'dump-dom',
          demoState: captured.demoState || null,
          probe: captured.probe || null,
          hiddenEvidence: captured.hiddenEvidence || null,
        })) {
          captured.pageErrors = [...(captured.pageErrors || []), mismatch];
        }
      }
    }

    report = await buildDemoReport(captured, { probes: buildExpectedPixelProbes() });
  } catch (err) {
    // Preserve partial evidence attached by captureInChrome (probe/state/
    // console) instead of discarding it; the report still fails closed via
    // the runner-exception page error below.
    const partial = err && typeof err === 'object' && err.partial && typeof err.partial === 'object' ? err.partial : {};
    const partialPageErrors = Array.isArray(partial.pageErrors) ? partial.pageErrors : [];
    const partialConsole = Array.isArray(partial.consoleMessages) ? partial.consoleMessages : [];
    if (partial.screenshotBytes) screenshotBytesOut = partial.screenshotBytes;
    report = await buildDemoReport({
      chromePath: chromeResolution.path,
      chromeVersion: typeof partial.chromeVersion === 'string' ? partial.chromeVersion : null,
      demoState: partial.demoState || null,
      probe: partial.probe || null,
      screenshotBytes: partial.screenshotBytes || null,
      consoleMessages: partialConsole,
      pageErrors: [...partialPageErrors, `runner exception: ${err && err.message ? err.message : String(err)}`],
      timedOut: partial.timedOut === true,
      hiddenEvidence: partial.hiddenEvidence || null,
      stderrTail: partial.stderrTail || '',
    }, { probes: buildExpectedPixelProbes() });
    report.exception = err && err.stack ? String(err.stack).split('\n').slice(0, 5).join(' | ') : String(err);
    if (err && err.code) report.captureErrorCode = String(err.code);
  } finally {
    if (server) {
      try { await server.close(); } catch { /* ignore */ }
    }
    if (slot && typeof slot.release === 'function') {
      try { await slot.release(); } catch { /* ignore */ }
    }
  }

  writeOutputs(report);
  return { report, exitCode: report.pass ? 0 : 1, reportPath, screenshotPath, slot };
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_PATH) {
  (async () => {
    let options;
    try {
      options = parseRunnerArgs(process.argv.slice(2));
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      console.error(formatRunnerHelp());
      process.exit(1);
      return;
    }
    if (options.help) {
      console.log(formatRunnerHelp());
      process.exit(0);
      return;
    }
    try {
      const result = await runHeadlessDemo(options);
      console.log(stableStringify({
        pass: result.report.pass,
        exitCode: result.exitCode,
        chromePath: result.report.chromePath,
        chromeVersion: result.report.chromeVersion,
        glInfo: result.report.glInfo,
        diagnostics: result.report.diagnostics,
        zeroDom: result.report.zeroDom,
        screenshot: result.report.screenshot,
        browserGate: result.report.browserGate,
        failedChecks: result.report.failedChecks,
        reasons: result.report.reasons.slice(0, 10),
        reportPath: result.reportPath,
        screenshotPath: result.screenshotPath,
      }));
      process.exit(result.exitCode);
    } catch (err) {
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    }
  })();
}
