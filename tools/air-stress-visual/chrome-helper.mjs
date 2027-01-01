/**
 * Chrome/CDP/static-server helpers for the stress-visual dual-arm runner.
 *
 * Reuses tools/air-demo/run-headless.mjs (buildChromeArgs, createCdpClient, acquireBrowserSlot,
 * extractDevToolsWsUrl, terminateChromeChild, removeDirWithRetry) and tools/air-demo/serve.mjs
 * (URL path resolver) so slot/lock/rename-release discipline and path-traversal guards match the
 * repo's other browser tools. Node built-ins only.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import cp from 'node:child_process';
import {
  buildChromeArgs,
  createCdpClient,
  acquireBrowserSlot,
  extractDevToolsWsUrl,
  terminateChromeChild,
  removeDirWithRetry,
  resolveChromePath,
} from '../air-demo/run-headless.mjs';
import { resolveRequestPath, MIME_TYPES } from '../air-demo/serve.mjs';

export const EXTRA_MIME_TYPES = Object.freeze({
  '.apr1': 'application/octet-stream',
  '.faf1': 'application/octet-stream',
  '.lock': 'application/octet-stream',
});

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Build the dual-arm mount table for the static server:
 *   /orig/                -> <origFixturesRoot>/  (fixtures source sites; <fid>/index.html)
 *   /audit/               -> <adapterBuildRoot>/  (<fid>/index.html|game/index.html, __engine/)
 *   /audit/__engine/      -> <adapterBuildRoot>/__engine/
 *   /__engine/            -> <adapterBuildRoot>/__engine/   (fallback)
 * Mount paths: `/orig` first, zero-width mount `/orig/<fid>/` -> <origRoot>/<fid>, `/audit/<fid>/`
 * -> <adapterBuildRoot>/<fid>, then `/audit` and `/audit/__engine` and `/__engine`.
 */
export function buildStressMounts({ origRoot, adapterBuildRoot, fixtureIds }) {
  const mounts = [];
  for (const fid of fixtureIds) {
    mounts.push({ prefix: `/orig/${fid}/`, dir: path.join(origRoot, fid) });
  }
  for (const fid of fixtureIds) {
    mounts.push({ prefix: `/audit/${fid}/`, dir: path.join(adapterBuildRoot, fid) });
  }
  mounts.push({ prefix: '/audit/__engine/', dir: path.join(adapterBuildRoot, '__engine') });
  mounts.push({ prefix: '/audit', dir: adapterBuildRoot });
  mounts.push({ prefix: '/__engine', dir: path.join(adapterBuildRoot, '__engine') });
  return mounts;
}

/**
 * Start a local static HTTP server with the given mounts (path-traversal-safe via serve.mjs
 * resolveRequestPath) and a request log of non-200 responses.
 */
export async function startStressStaticServer({ mounts, host = '127.0.0.1', port = 0, onRequest = null } = {}) {
  const requestErrors = [];
  const server = http.createServer((req, res) => {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('method not allowed');
      return;
    }
    const reqUrl = req.url || '/';
    const resolved = resolveRequestPath(reqUrl, { mounts });
    if (!resolved.ok) {
      requestErrors.push({ url: reqUrl, status: resolved.status || 404, reason: resolved.reason || '' });
      res.writeHead(resolved.status || 404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(resolved.reason || 'not found');
      return;
    }
    if (resolved.virtualJson) {
      const body = Buffer.from(JSON.stringify(resolved.virtualJson), 'utf8');
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(body.byteLength), 'cache-control': 'no-store' });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }
    let stat;
    try {
      stat = fs.statSync(resolved.filePath);
    } catch {
      requestErrors.push({ url: reqUrl, status: 404, reason: 'missing-file' });
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('not found');
      return;
    }
    if (!stat.isFile()) {
      requestErrors.push({ url: reqUrl, status: 404, reason: 'not-a-file' });
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('not found');
      return;
    }
    const ext = path.extname(resolved.filePath).toLowerCase();
    const contentType = EXTRA_MIME_TYPES[ext] || MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, { 'content-type': contentType, 'content-length': String(stat.size), 'cache-control': 'no-store' });
    if (method === 'HEAD') { res.end(); return; }
    fs.createReadStream(resolved.filePath).pipe(res);
    if (typeof onRequest === 'function') {
      try { onRequest(reqUrl, 200); } catch { /* ignore */ }
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const addr = server.address();
  const boundPort = addr && typeof addr === 'object' ? addr.port : port;
  return {
    url: `http://${host}:${boundPort}`,
    host,
    port: boundPort,
    server,
    requestErrors,
    async close() {
      try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch { /* ignore */ }
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Batch-build the 6 fixtures with tools/browser-adapter/build-game-adapter.mjs CLI.
 * Fixtures live under <fixturesRoot>/<fid>/index.html; the builder expects
 * <gamesRoot>/<fid>/site/index.html, so we materialize a staging games-root by copying each
 * fixture once (deterministic, inside our own out dir), write lowpoly.json, then invoke the CLI.
 */
export function stageFixtureGamesRoot({ fixturesRoot, fixtureIds, stagingGamesRoot }) {
  fs.mkdirSync(stagingGamesRoot, { recursive: true });
  for (const fid of fixtureIds) {
    const siteDir = path.join(stagingGamesRoot, fid, 'site');
    fs.mkdirSync(siteDir, { recursive: true });
    fs.copyFileSync(path.join(fixturesRoot, fid, 'index.html'), path.join(siteDir, 'index.html'));
    fs.writeFileSync(
      path.join(stagingGamesRoot, fid, 'lowpoly.json'),
      `${JSON.stringify({ id: fid, title: `stress-visual fixture ${fid}`, entry: 'index.html' }, null, 2)}\n`,
      'utf8',
    );
  }
  return stagingGamesRoot;
}

export function buildFixturesViaCli({ repoRoot, fixturesRoot, fixtureIds, adapterBuildRoot, fontPath, gameIds }) {
  const stagingGamesRoot = path.join(adapterBuildRoot, '_games-root');
  stageFixtureGamesRoot({ fixturesRoot, fixtureIds, stagingGamesRoot });
  const builder = path.join(repoRoot, 'tools', 'browser-adapter', 'build-game-adapter.mjs');
  const args = [
    builder,
    '--games', (gameIds || fixtureIds).join(','),
    '--games-root', stagingGamesRoot,
    '--engine-root', repoRoot,
    '--out-root', adapterBuildRoot,
    '--font', fontPath,
    '--font-family', 'DengXian',
  ];
  const res = cp.spawnSync(process.execPath, ['--max-old-space-size=1536', ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 180000,
    windowsHide: true,
  });
  const stdout = String(res.stdout || '');
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  const built = [];
  for (const line of lines) {
    try {
      const j = JSON.parse(line);
      if (j && typeof j.game === 'string') built.push(j);
    } catch { /* ignore non-JSON */ }
  }
  return {
    ok: res.status === 0 && built.length === (gameIds || fixtureIds).length && built.every((b) => b.ok === true),
    status: res.status,
    built,
    stdout: stdout.slice(-4000),
    stderr: String(res.stderr || '').slice(-4000),
    gamesRoot: stagingGamesRoot,
  };
}

/**
 * Serve an audit adapter page that forwards `?still=1` into the VirtualDocument base URL.
 *
 * The adapter host page does `bootAirAdapter(scene)` with `gameBase: './game/'`. The virtual
 * location is created from `new URL('./game/', location.href)` so the outer page query is
 * dropped. To let fixture scripts inside VirtualDocument observe `location.search === '?still=1'`
 * (the builder emits `<fid>/index.html` verbatim, and the builder is read-only to this task), the
 * runner serves a transformed host document at `/audit/<fid>/index.still.html` that:
 *   - keeps every asset URL/relative script path identical (script base stays `/audit/<fid>/`),
 *   - sets scene.gameBase = './game/?still=1' in the bootAirAdapter(...) inline call, which
 *     resolves to `<origin>/audit/<fid>/game/?still=1` (search = '?still=1'; fetch('index.html')
 *     resolves to `.../game/index.html` with no query, so the static server serves it normally),
 *   - adds `<base href="/audit/<fid>/">` is NOT needed because relative resolution from
 *     `/audit/<fid>/index.still.html` to `./game/?still=1` is already under `/audit/<fid>/game/`.
 * The transform is textual and verified (must find bootAirAdapter( call and scene JSON).
 */
export function createStillAdapterHostHtml(originalHtml, { still = true } = {}) {
  const html = String(originalHtml);
  const marker = 'bootAirAdapter(';
  const idx = html.indexOf(marker);
  if (idx < 0) {
    throw new Error('adapter host html does not contain bootAirAdapter( call; cannot apply still=1 forwarding');
  }
  if (html.includes('still=1')) {
    return { html, applied: false, alreadyHadStill: true };
  }
  const needle = '"gameBase":"./game/"';
  if (!html.includes(needle)) {
    throw new Error('adapter host html lacks "gameBase":"./game/" in bootAirAdapter config; cannot forward still=1');
  }
  const out = html.replace(needle, '"gameBase":"./game/?still=1"');
  return { html: out, applied: true, alreadyHadStill: false };
}

/**
 * Minimal headless Chrome session over CDP (one Chrome instance, one page target, isolated
 * fresh BrowserContext per arm via Target.createBrowserContext). Serial only.
 */
export class ChromeSession {
  constructor() {
    this.child = null;
    this.cdp = null;
    this.sessionId = null;
    this.userDataDir = null;
    this.exitInfo = { exited: false, code: null };
    this.pageErrors = [];
    this.consoleErrors = [];
    this.exceptions = [];
  }

  async start({ chromePath, width, height, callTimeoutMs = 20000 } = {}) {
    const resolved = resolveChromePath({ chromePath });
    if (!resolved.ok) throw new Error(`Chrome executable not found: ${resolved.reason || chromePath}`);
    this.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-stress-visual-profile-'));
    const chromeArgs = buildChromeArgs({ userDataDir: this.userDataDir, width, height, url: 'about:blank' });
    this.child = cp.spawn(resolved.path, chromeArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderrText = '';
    this.exitInfo = { exited: false, code: null };
    const exitPromise = new Promise((resolve) => {
      const settle = (code) => {
        if (this.exitInfo.exited) return;
        this.exitInfo.exited = true;
        this.exitInfo.code = code === undefined || code === null ? null : code;
        resolve(this.exitInfo);
      };
      this.child.once('error', () => settle(null));
      this.child.once('exit', (code) => settle(code));
      this.child.once('close', (code) => settle(code));
    });
    this.exitPromise = exitPromise;
    if (this.child.stderr) this.child.stderr.on('data', (d) => { stderrText = (stderrText + String(d)).slice(-131072); });
    if (this.child.stdout) this.child.stdout.on('data', () => {});
    const wsDeadline = Date.now() + 20000;
    let wsUrl = null;
    while (!wsUrl && Date.now() < wsDeadline) {
      wsUrl = extractDevToolsWsUrl(stderrText);
      if (!wsUrl) {
        try {
          const lines = fs.readFileSync(path.join(this.userDataDir, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
          if (lines.length >= 2 && lines[0] && lines[1]) wsUrl = `ws://127.0.0.1:${lines[0]}${lines[1]}`;
        } catch { /* not written yet */ }
      }
      if (wsUrl) break;
      if (this.exitInfo.exited) throw new Error(`Chrome exited early code=${this.exitInfo.code}`);
      await sleep(50);
    }
    if (!wsUrl) throw new Error('timed out waiting for Chrome DevTools WebSocket URL');
    this.cdp = createCdpClient(wsUrl, { callTimeoutMs });
    await this.cdp.connect();
    const targets = await this.cdp.send('Target.getTargets');
    const pageTarget = (targets && Array.isArray(targets.targetInfos) ? targets.targetInfos : []).find((t) => t && t.type === 'page');
    if (!pageTarget) throw new Error('Chrome has no page target');
    const attach = await this.cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
    this.sessionId = attach && attach.sessionId;
    this.cdp.on('Runtime.exceptionThrown', (p) => {
      const d = (p && p.exceptionDetails) || {};
      this.exceptions.push(String(d.exception && d.exception.description ? d.exception.description : (d.text || 'exception')).slice(0, 800));
    });
    this.cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p && p.type === 'error') {
        const text = (Array.isArray(p.args) ? p.args : []).map((a) => (a && a.value !== undefined ? String(a.value) : (a && a.description ? a.description : ''))).join(' ').slice(0, 500);
        this.consoleErrors.push(text);
      }
    });
    this.cdp.on('Log.entryAdded', (p) => {
      const e = (p && p.entry) || {};
      if (e.level === 'error') this.consoleErrors.push(String(e.text || '').slice(0, 500));
    });
    return this;
  }

  async createContext(width, height, deviceScaleFactor = 1) {
    const res = await this.cdp.send('Target.createBrowserContext', { disposeOnDetach: true });
    const browserContextId = res && res.browserContextId;
    if (!browserContextId) throw new Error('Target.createBrowserContext did not return browserContextId');
    const t = await this.cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
    const targetId = t && t.targetId;
    if (!targetId) throw new Error('Target.createTarget did not return targetId');
    const attach = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const sessionId = attach && attach.sessionId;
    await this.cdp.send('Page.enable', {}, sessionId);
    await this.cdp.send('Runtime.enable', {}, sessionId);
    await this.cdp.send('Log.enable', {}, sessionId);
    await this.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false }, sessionId);
    return { browserContextId, targetId, sessionId };
  }

  async disposeContext(ctx) {
    if (!ctx) return;
    try { await this.cdp.send('Target.closeTarget', { targetId: ctx.targetId }); } catch { /* ignore */ }
    try { await this.cdp.send('Target.disposeBrowserContext', { browserContextId: ctx.browserContextId }); } catch { /* ignore */ }
  }

  async navigate(ctx, url) {
    await this.cdp.send('Page.navigate', { url }, ctx.sessionId);
  }

  async evaluate(ctx, expression, { awaitPromise = true } = {}) {
    const r = await this.cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise }, ctx.sessionId);
    if (r && r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`evaluate exception: ${d.text || ''} ${d.exception && d.exception.description ? d.exception.description : ''}`.slice(0, 600));
    }
    const v = r && r.result ? r.result.value : undefined;
    if (typeof v === 'string') {
      try { return JSON.parse(v); } catch { return v; }
    }
    return v === undefined ? null : v;
  }

  async screenshot(ctx) {
    const res = await this.cdp.send('Page.captureScreenshot', { format: 'png' }, ctx.sessionId);
    const b64 = res && typeof res.data === 'string' ? res.data : '';
    if (!b64) throw new Error('Page.captureScreenshot returned no PNG data');
    return Buffer.from(b64, 'base64');
  }

  async dispatchMouseMoved(ctx, x, y) {
    try {
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }, ctx.sessionId);
    } catch { /* non-fatal: hover avoidance is best-effort */ }
  }

  async close() {
    try { if (this.cdp) this.cdp.close(); } catch { /* ignore */ }
    if (this.child && this.child.pid) {
      // Hard kill whole Chrome process tree per AGENTS.md §5.4 (no lingering children).
      try { cp.spawnSync('taskkill', ['/F', '/T', '/PID', String(this.child.pid)], { stdio: 'ignore', timeout: 8000 }); } catch { /* ignore */ }
      try { await terminateChromeChild(this.child, this.exitPromise, 3000); } catch { /* ignore */ }
    }
    if (this.userDataDir) {
      try { removeDirWithRetry(this.userDataDir); } catch { /* ignore */ }
      this.userDataDir = null;
    }
  }
}

export { acquireBrowserSlot, removeDirWithRetry };
