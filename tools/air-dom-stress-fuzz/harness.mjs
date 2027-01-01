/**
 * DOMP0FUZZ browser harness: static HTTP server + single headless Chrome + CDP page sessions.
 *
 * Bridge contract (M828 recon):
 *   - The fixture app.js runs in both arms with byte-identical source. Its top-level
 *     `window.__fuzz*` functions are attached to each arm's own window (real page window in
 *     the original arm; VirtualDocument's virtual window in the audit arm, executed through
 *     the webhost script evaluator).
 *   - A `Page.addScriptToEvaluateOnNewDocument` hook patches the REAL page `console.info` and
 *     captures the second argument whenever the first is `'__DOMFUZZ_BIND__'`. app.js emits
 *     exactly one such line after init: `console.info('__DOMFUZZ_BIND__', window)`. In the
 *     audit arm the webhost console proxy forwards raw args to the real page console, so the
 *     captured object is the virtual window; in the original arm it is the real window.
 *   - CDP then resolves `window.__domFuzzTarget` to a RemoteObject objectId and drives the
 *     fixture through `Runtime.callFunctionOn` (same JS entry points on both arms).
 *
 * One Chrome instance, at most two page targets (one per arm); all operations are strictly
 * sequential on the single Node event loop (never parallel arms).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import cp from 'node:child_process';
import { acquireBrowserSlot, buildChromeArgs, createCdpClient, extractDevToolsWsUrl, removeDirWithRetry } from '../air-demo/run-headless.mjs';

export const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.br': 'application/octet-stream',
  '.apr1': 'application/octet-stream',
  '.faf1': 'application/octet-stream',
  '.ico': 'image/x-icon',
});

/**
 * Start a tiny static server mapping `/orig/` -> origDir, `/audit/` -> auditRootDir
 * (where auditRootDir contains `<fixtureId>/...` and `__engine/...`).
 */
export function startFuzzServer({ origDir, auditRootDir }) {
  const mount = new Map([
    ['/orig/', path.resolve(origDir)],
    ['/audit/', path.resolve(auditRootDir)],
  ]);
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);
      let root = null;
      let rel = '';
      for (const [prefix, dir] of mount) {
        if (pathname.startsWith(prefix)) {
          root = dir;
          rel = pathname.slice(prefix.length);
          break;
        }
      }
      if (root === null) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      const fileAbs = path.resolve(root, rel);
      if (!(fileAbs === root || fileAbs.startsWith(root + path.sep))) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('forbidden');
        return;
      }
      let stat;
      try { stat = fs.statSync(fileAbs); } catch { stat = null; }
      if (!stat || !stat.isFile()) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      const ext = path.extname(fileAbs).toLowerCase();
      const type = MIME_TYPES[ext] || 'application/octet-stream';
      res.writeHead(200, { 'content-type': type, 'content-length': stat.size, 'cache-control': 'no-store' });
      fs.createReadStream(fileAbs).pipe(res);
    } catch (err) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(`server error: ${err && err.message ? err.message : String(err)}`);
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      let closed = false;
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => {
          if (closed) { r(); return; }
          closed = true;
          try { server.closeAllConnections?.(); } catch { /* ignore */ }
          try { server.close(() => r()); } catch { r(); }
        }),
      });
    });
  });
}

/** Init script installed on the real page before any page script runs. */
export const BIND_HOOK_SCRIPT = `(function () {
  try {
    var orig = console.info.bind(console);
    console.info = function () {
      try {
        if (arguments.length >= 2 && arguments[0] === '__DOMFUZZ_BIND__') {
          window.__domFuzzTarget = arguments[1];
        }
      } catch (e) {}
      return orig.apply(null, arguments);
    };
  } catch (e) {}
})();`;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchOk(url) {
  try {
    const res = await fetch(url);
    if (res.ok) { try { await res.arrayBuffer(); } catch { /* ignore */ } }
    return res.status;
  } catch {
    return 0;
  }
}

export class FuzzBrowserPage {
  constructor(cdp, sessionId) {
    this.cdp = cdp;
    this.sessionId = sessionId;
  }

  send(method, params = {}) {
    return this.cdp.send(method, params, this.sessionId);
  }

  async evalExpr(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r && r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`page evaluate failed: ${(d.exception && d.exception.description) || d.text || 'unknown'}`);
    }
    return r && r.result ? r.result.value : undefined;
  }

  async navigate(url) {
    await this.send('Page.navigate', { url });
  }

  async getTargetObjectId() {
    const r = await this.send('Runtime.evaluate', { expression: 'window.__domFuzzTarget || null', returnByValue: false, awaitPromise: false });
    if (r && r.exceptionDetails) throw new Error('target lookup threw');
    const res = r && r.result;
    if (!res || !res.objectId) return null;
    if (res.subtype === 'null' || res.type === 'undefined') return null;
    return res.objectId;
  }

  async callOnTarget(objectId, functionDeclaration, args = []) {
    const r = await this.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
      awaitPromise: true,
    });
    if (r && r.exceptionDetails) {
      const d = r.exceptionDetails;
      const text = (d.exception && d.exception.description) || d.text || 'call threw';
      const err = new Error(`target call failed: ${text}`);
      err.pageException = true;
      throw err;
    }
    return r && r.result ? r.result.value : undefined;
  }
}

/**
 * Launch ONE headless Chrome, acquire a browser slot, and open up to two page targets
 * (one per arm). The returned controller has `pageFor(armUrl)` (creates the target on
 * first use and navigates there), `close()`, `getPid()`, `chromeVersion`.
 */
export async function openFuzzBrowser({ chromePath, width = 1000, height = 900, slotOptions = null, log = () => {} }) {
  let slot = null;
  if (slotOptions !== false) {
    slot = await acquireBrowserSlot(slotOptions || {
      mainRoot: 'D:/Projects2027/lowpoly-game',
      cwd: 'D:/Projects2027/lowpoly-game',
      maxSlots: 2,
      slotWaitMs: 2000,
      owner: 'wk-m828-domp0fuzz',
    });
    if (!slot.ok) throw new Error(`browser slot refused: ${slot.reason || 'unknown'}`);
  }
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm828-fuzz-profile-'));
  let child = null;
  let cdp = null;
  let closed = false;

  const killChromeTree = () => {
    if (!child || !child.pid) return;
    try { cp.spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true }); } catch { /* ignore */ }
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    try { if (cdp) cdp.close(); } catch { /* ignore */ }
    killChromeTree();
    await sleep(150);
    try { removeDirWithRetry(userDataDir); } catch { /* ignore */ }
    if (slot && typeof slot.release === 'function') {
      try { await slot.release(); } catch { /* ignore */ }
    }
  };

  try {
    const chromeArgs = buildChromeArgs({ userDataDir, width, height, url: 'about:blank' });
    child = cp.spawn(chromePath, chromeArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderrText = '';
    child.stderr.on('data', (d) => { stderrText = (stderrText + String(d)).slice(-131072); });
    child.stdout.on('data', () => {});
    let spawnError = null;
    let exited = false;
    let exitCode = null;
    child.once('error', (err) => { spawnError = err; exited = true; });
    child.once('exit', (code) => { exited = true; exitCode = code; });
    child.once('close', (code) => { exited = true; exitCode = code; });

    const deadline = Date.now() + 15000;
    let wsUrl = null;
    while (!wsUrl && Date.now() < deadline) {
      if (spawnError) throw new Error(`Chrome spawn failed: ${spawnError.message || String(spawnError)}`);
      wsUrl = extractDevToolsWsUrl(stderrText);
      if (!wsUrl) {
        try {
          const lines = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
          if (lines.length >= 2 && lines[0] && lines[1]) wsUrl = `ws://127.0.0.1:${lines[0]}${lines[1]}`;
        } catch { /* not ready */ }
      }
      if (wsUrl) break;
      if (exited) throw new Error(`Chrome exited early code=${exitCode}`);
      await sleep(50);
    }
    if (!wsUrl) throw new Error('timeout waiting for Chrome DevTools WebSocket');

    cdp = createCdpClient(wsUrl, { callTimeoutMs: 30000 });
    await cdp.connect();

    const createPage = async () => {
      const res = await cdp.send('Target.createTarget', { url: 'about:blank' });
      const attach = await cdp.send('Target.attachToTarget', { targetId: res.targetId, flatten: true });
      const sid = attach.sessionId;
      await cdp.send('Page.enable', {}, sid);
      await cdp.send('Runtime.enable', {}, sid);
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sid);
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: BIND_HOOK_SCRIPT }, sid);
      return new FuzzBrowserPage(cdp, sid);
    };

    // Reuse the initial blank page target as the first arm page.
    const targetList = await cdp.send('Target.getTargets');
    const initial = (targetList.targetInfos || []).find((t) => t && t.type === 'page');
    let firstPage = null;
    if (initial) {
      const attach = await cdp.send('Target.attachToTarget', { targetId: initial.targetId, flatten: true });
      const sid = attach.sessionId;
      await cdp.send('Page.enable', {}, sid);
      await cdp.send('Runtime.enable', {}, sid);
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sid);
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: BIND_HOOK_SCRIPT }, sid);
      firstPage = new FuzzBrowserPage(cdp, sid);
    }

    const pagesByUrl = new Map();
    const getOrCreatePage = async (armKey) => {
      let p = pagesByUrl.get(armKey);
      if (p) return p;
      if (pagesByUrl.size === 0 && firstPage) p = firstPage;
      else p = await createPage();
      pagesByUrl.set(armKey, p);
      return p;
    };

    let chromeVersion = null;
    try {
      chromeVersion = await (await getOrCreatePage('__probe__')).evalExpr('navigator.userAgent');
      pagesByUrl.delete('__probe__');
    } catch { /* ignore */ }

    return {
      chromeVersion,
      pageFor: getOrCreatePage,
      close,
      getPid: () => (child ? child.pid : null),
    };
  } catch (err) {
    try { if (cdp) cdp.close(); } catch { /* ignore */ }
    killChromeTree();
    await sleep(150);
    try { removeDirWithRetry(userDataDir); } catch { /* ignore */ }
    if (slot && typeof slot.release === 'function') {
      try { await slot.release(); } catch { /* ignore */ }
    }
    throw err;
  }
}

/** Self-check that the orig + audit pages serve 200 before launching Chrome. */
export async function selfCheckUrls(baseUrl, fixtureId) {
  const urls = [
    `${baseUrl}/orig/index.html`,
    `${baseUrl}/orig/app.js`,
    `${baseUrl}/orig/styles.css`,
    `${baseUrl}/audit/${fixtureId}/index.html`,
    `${baseUrl}/audit/${fixtureId}/game/app.js`,
    `${baseUrl}/audit/__engine/air-adapter.bundle.mjs`,
  ];
  const results = [];
  for (const url of urls) {
    const status = await fetchOk(url);
    results.push({ url, status, ok: status === 200 });
  }
  return { ok: results.every((r) => r.ok), results };
}

export { sleep };
