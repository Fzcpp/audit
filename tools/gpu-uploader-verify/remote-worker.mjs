// Executed on audit-tencent INSIDE `audit-with-browser-lock`.
// Serves unmodified ES module files over a loopback HTTP server, launches real Chromium
// with ANGLE + SwiftShader WebGL2, runs browser-scenario.mjs and writes raw result JSON.

import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const require = createRequire('/opt/audit-runner-tools/node_modules/');

export const CHROMIUM_EXECUTABLE = '/opt/audit-runner-tools/ms-playwright/chromium-1187/chrome-linux/chrome';
export const LAUNCH_ARGS = ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];

const ALLOWED_STATIC_PREFIXES = ['src/gpu-uploader/', 'tools/gpu-uploader-verify/'];

export function resolveStaticFile(rootDir, urlPath) {
  if (typeof urlPath !== 'string' || urlPath.includes('\\') || !urlPath.startsWith('/')) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return null;
  if (!decoded.endsWith('.mjs')) return null;
  const segments = decoded.split('/').filter((seg) => seg !== '');
  if (segments.some((seg) => seg === '.' || seg === '..')) return null;
  const relPosix = segments.join('/');
  if (!ALLOWED_STATIC_PREFIXES.some((prefix) => relPosix.startsWith(prefix))) return null;
  const rootResolved = path.resolve(rootDir);
  const abs = path.resolve(rootResolved, ...segments);
  if (abs !== rootResolved && !abs.startsWith(rootResolved + path.sep)) return null;
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
  return abs;
}

export function evaluateWorkerPass({ result, fatalError, pageErrors, consoleErrors, browserPids, remainingBrowserPids } = {}) {
  const tracked = Array.isArray(browserPids) && browserPids.length > 0 && browserPids.every((pid) => Number.isInteger(pid) && pid > 0);
  const remaining = Array.isArray(remainingBrowserPids) ? remainingBrowserPids : [-1];
  return Boolean(
    result
    && result.pass === true
    && fatalError === null
    && Array.isArray(pageErrors) && pageErrors.length === 0
    && Array.isArray(consoleErrors) && consoleErrors.length === 0
    && tracked
    && remaining.length === 0,
  );
}

function playwrightVersion() {
  try {
    return require('playwright/package.json').version;
  } catch {
    return 'unknown';
  }
}

function startStaticServer(rootDir) {
  const html = '<!doctype html><html><head><meta charset="utf-8"><title>M110 GPU Uploader WebGL2 Verify</title></head><body></body></html>';
  const server = http.createServer((req, res) => {
    try {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      if (urlPath === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (urlPath === '/' || urlPath === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }
      const abs = resolveStaticFile(rootDir, urlPath);
      if (!abs) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      const body = fs.readFileSync(abs);
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(body);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(err && err.message ? err.message : err));
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

async function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code !== 'ESRCH';
  }
}

async function main() {
  if (!process.argv[2] || !process.argv[3]) {
    throw new Error('Usage: node remote-worker.mjs <rootDir> <outPath>');
  }
  const rootDir = path.resolve(process.argv[2]);
  const outPath = path.resolve(process.argv[3]);
  const startedAt = new Date().toISOString();

  let browser = null;
  let context = null;
  let serverHandle = null;
  let browserPid = null;
  let browserPids = [];
  let browserVersion = null;
  let result = null;
  let fatalError = null;
  const pageErrors = [];
  const consoleErrors = [];

  const { chromium } = require('playwright');

  try {
    serverHandle = await startStaticServer(rootDir);
    browser = await chromium.launch({
      executablePath: CHROMIUM_EXECUTABLE,
      headless: true,
      args: LAUNCH_ARGS,
    });
    browserVersion = browser.version();

    context = await browser.newContext({ viewport: { width: 320, height: 240 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    try {
      const cdp = await browser.newBrowserCDPSession();
      const info = await cdp.send('SystemInfo.getProcessInfo');
      if (info && Array.isArray(info.processInfo)) {
        browserPids = info.processInfo.map((p) => p.id).filter((id) => typeof id === 'number');
        const mainProc = info.processInfo.find((p) => p.type === 'browser');
        browserPid = mainProc ? mainProc.id : (browserPids[0] || null);
      }
      await cdp.detach();
    } catch { /* PID tracking falls back to empty list */ }
    page.on('pageerror', (err) => pageErrors.push(String(err && err.stack ? err.stack : err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.goto(`http://127.0.0.1:${serverHandle.port}/`, { waitUntil: 'load' });
    result = await page.evaluate(async () => {
      const mod = await import('/tools/gpu-uploader-verify/browser-scenario.mjs');
      return mod.runWebGL2Verification();
    });
  } catch (err) {
    fatalError = err && err.stack ? String(err.stack) : String(err);
  } finally {
    if (context) {
      try { await context.close(); } catch { /* already closed */ }
    }
    if (browser) {
      try { await browser.close(); } catch { /* already closed */ }
    }
    if (serverHandle && serverHandle.server) {
      await new Promise((resolve) => serverHandle.server.close(() => resolve()));
    }
  }

  const trackedBrowserPids = browserPids.length > 0 ? browserPids.slice() : (browserPid ? [browserPid] : []);
  let remainingBrowserPids = trackedBrowserPids.slice();
  if (trackedBrowserPids.length > 0) {
    for (let i = 0; i < 30; i += 1) {
      const alive = [];
      for (const pid of trackedBrowserPids) if (await isPidAlive(pid)) alive.push(pid);
      remainingBrowserPids = alive;
      if (alive.length === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  const browserProcessExitedAfterClose = trackedBrowserPids.length > 0 && remainingBrowserPids.length === 0;

  const payload = {
    startedAt,
    finishedAt: new Date().toISOString(),
    environment: {
      hostAlias: 'audit-tencent',
      remoteOs: `${os.type()} ${os.release()} ${os.arch()}`,
      remoteNodeVersion: process.version,
      playwrightVersion: playwrightVersion(),
      chromiumVersion: browserVersion,
      chromiumExecutable: CHROMIUM_EXECUTABLE,
      chromiumLaunchArgs: LAUNCH_ARGS,
      browserLock: 'audit-with-browser-lock',
      browserLockTimeoutSec: Number(process.env.AUDIT_BROWSER_LOCK_TIMEOUT_SEC || 0),
      moduleLoading: 'loopback HTTP server serving unmodified ES module files (import() in Chromium page, zero source rewriting, zero node:* deps)',
      timingScope: 'Correctness / GPU readback verification inside serial lock; not a formal windowValid=true timing benchmark.',
    },
    browserPid,
    browserProcessPids: trackedBrowserPids,
    remainingBrowserProcessPidsAfterClose: remainingBrowserPids,
    browserProcessExitedAfterClose,
    fatalError,
    pageErrors,
    consoleErrors,
    result,
    pass: evaluateWorkerPass({
      result,
      fatalError,
      pageErrors,
      consoleErrors,
      browserPids: trackedBrowserPids,
      remainingBrowserPids,
    }),
  };

  fs.writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  process.stdout.write(`REMOTE_WORKER_PASS=${payload.pass}\n`);
  process.exit(payload.pass ? 0 : 1);
}

function isMainEntry() {
  return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(decodeURIComponent(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'));
}

if (isMainEntry()) {
  main().catch((err) => {
    console.error(err && err.stack ? err.stack : String(err));
    process.exit(1);
  });
}
