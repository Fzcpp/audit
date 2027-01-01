/**
 * Single-Chrome CDP session manager using isolated browser contexts sequentially.
 * Reuses tools/air-demo/run-headless.mjs helpers (read-only import).
 */

import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildChromeArgs,
  createCdpClient,
  extractDevToolsWsUrl,
} from '../air-demo/run-headless.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class ChromeSession {
  constructor(options = {}) {
    this.chromePath = options.chromePath;
    this.width = options.width || 1280;
    this.height = options.height || 720;
    this.extraArgs = Array.isArray(options.extraArgs) ? options.extraArgs : [];
    this.callTimeoutMs = options.callTimeoutMs || 30000;
    this.userDataDir = null;
    this.child = null;
    this.cdp = null;
    this.stderrTail = '';
    this.spawnError = null;
    this.browserVersion = null;
  }

  async launch() {
    this.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-stress-chrome-'));
    const args = buildChromeArgs({
      userDataDir: this.userDataDir,
      width: this.width,
      height: this.height,
      url: 'about:blank',
      extraArgs: this.extraArgs,
    });
    // Remove conflicting angle flags when uncapped extraArgs specifies a different ANGLE backend.
    const finalArgs = dedupeChromeArgs(args);
    const child = cp.spawn(this.chromePath, finalArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    this.spawnError = null;
    let exited = false;
    child.once('error', (err) => { this.spawnError = err; exited = true; });
    child.once('exit', () => { exited = true; });
    child.stderr.on('data', (d) => { this.stderrTail = (this.stderrTail + String(d)).slice(-131072); });
    child.stdout.on('data', () => {});

    const deadline = Date.now() + 20000;
    let wsUrl = null;
    while (!wsUrl && Date.now() < deadline) {
      if (this.spawnError) throw new Error(`Chrome spawn failed: ${this.spawnError.message}`);
      wsUrl = extractDevToolsWsUrl(this.stderrTail);
      if (!wsUrl) {
        try {
          const lines = fs.readFileSync(path.join(this.userDataDir, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
          if (lines.length >= 2 && lines[0] && lines[1]) wsUrl = `ws://127.0.0.1:${lines[0]}${lines[1]}`;
        } catch {}
      }
      if (wsUrl) break;
      if (exited) throw new Error(`Chrome exited before DevTools ready; stderr: ${this.stderrTail.slice(-600)}`);
      await sleep(50);
    }
    if (!wsUrl) throw new Error(`DevTools endpoint timeout; stderr: ${this.stderrTail.slice(-600)}`);
    this.cdp = createCdpClient(wsUrl, { callTimeoutMs: this.callTimeoutMs });
    await this.cdp.connect();
    try {
      const ver = await this.cdp.send('Browser.getVersion');
      this.browserVersion = ver && ver.product ? String(ver.product) : null;
    } catch {}
    return this;
  }

  async withIsolatedContext(fn) {
    const { browserContextId } = await this.cdp.send('Target.createBrowserContext', { disposeOnDetach: false });
    let targetId = null;
    let sessionId = null;
    try {
      const created = await this.cdp.send('Target.createTarget', { url: 'about:blank', browserContextId, width: this.width, height: this.height });
      targetId = created.targetId;
      const attach = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true });
      sessionId = attach.sessionId;
      await this.cdp.send('Page.enable', {}, sessionId);
      await this.cdp.send('Runtime.enable', {}, sessionId);
      try { await this.cdp.send('Performance.enable', {}, sessionId); } catch {}
      await this.cdp.send('Emulation.setDeviceMetricsOverride', {
        width: this.width, height: this.height, deviceScaleFactor: 1, mobile: false,
      }, sessionId);
      const session = new CdpPageSession(this.cdp, sessionId, { width: this.width, height: this.height });
      return await fn(session);
    } finally {
      if (targetId) {
        try { await this.cdp.send('Target.closeTarget', { targetId }); } catch {}
      }
      try { await this.cdp.send('Target.disposeBrowserContext', { browserContextId }); } catch {}
    }
  }

  async close() {
    if (this.cdp) {
      try { this.cdp.close(); } catch {}
      this.cdp = null;
    }
    if (this.child && this.child.pid) {
      try {
        cp.spawnSync('taskkill', ['/F', '/T', '/PID', String(this.child.pid)], { stdio: 'ignore', timeout: 10000 });
      } catch {}
      await sleep(300);
      try { process.kill(this.child.pid, 0); } catch {}
      this.child = null;
    }
    if (this.userDataDir) {
      removeDirWithRetrySafe(this.userDataDir);
      this.userDataDir = null;
    }
  }
}

export function dedupeChromeArgs(args) {
  const keyedPrefixes = ['--use-angle=', '--disable-gpu-vsync', '--disable-frame-rate-limit'];
  const lastIndex = new Map();
  for (let i = 0; i < args.length; i += 1) {
    for (const prefix of keyedPrefixes) {
      if (args[i] === prefix || args[i].startsWith(prefix)) lastIndex.set(prefix, i);
    }
  }
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    let skip = false;
    for (const prefix of keyedPrefixes) {
      if ((args[i] === prefix || args[i].startsWith(prefix)) && lastIndex.get(prefix) !== i) {
        skip = true;
        break;
      }
    }
    if (!skip) out.push(args[i]);
  }
  return out;
}

export function removeDirWithRetrySafe(dir) {
  for (let i = 0; i < 8; i += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    } catch {
      cp.spawnSync('cmd', ['/c', 'timeout', '/t', '1', '/nobreak', '>nul'], { stdio: 'ignore' });
    }
  }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  return !fs.existsSync(dir);
}

class CdpPageSession {
  constructor(cdp, sessionId, viewport) {
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.viewport = viewport;
    this.cdpConsoleErrors = [];
  }

  send(method, params = {}, timeoutMs = undefined) {
    if (timeoutMs && timeoutMs !== this.cdpCallTimeout) {
      return this.sendWithTimeout(method, params, timeoutMs);
    }
    return this.cdp.send(method, params, this.sessionId);
  }

  async sendWithTimeout(method, params, timeoutMs) {
    let timer;
    try {
      return await Promise.race([
        this.cdp.send(method, params, this.sessionId),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async addInitScript(source) {
    return this.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source }, this.sessionId);
  }

  async navigate(url) {
    return this.cdp.send('Page.navigate', { url }, this.sessionId);
  }

  async evaluateJson(expression, timeoutMs = 15000) {
    const r = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    }, timeoutMs);
    if (r && r.exceptionDetails) {
      const msg = r.exceptionDetails.exception && r.exceptionDetails.exception.description
        ? r.exceptionDetails.exception.description
        : (r.exceptionDetails.text || 'Runtime.evaluate exception');
      throw new Error(`page evaluate exception: ${String(msg).slice(0, 500)}`);
    }
    const raw = r && r.result ? r.result.value : undefined;
    if (typeof raw === 'string') return JSON.parse(raw);
    return raw === undefined ? null : raw;
  }

  async getMetricsMap() {
    const r = await this.cdp.send('Performance.getMetrics', {}, this.sessionId);
    return (r && Array.isArray(r.metrics)) ? r.metrics : [];
  }

  async dispatchClick(x, y) {
    // Batch the three mouse events into one connection flush so the browser
    // processes them in one main-thread turn (critical when audit frames are slow).
    const sends = [
      this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, this.sessionId),
      this.cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1,
      }, this.sessionId),
      this.cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1,
      }, this.sessionId),
    ];
    await Promise.all(sends);
  }

  async captureScreenshotPng(filePath) {
    const r = await this.cdp.send('Page.captureScreenshot', { format: 'png' }, this.sessionId);
    const b64 = r && typeof r.data === 'string' ? r.data : '';
    if (!b64) throw new Error('Page.captureScreenshot returned empty data');
    const bytes = Buffer.from(b64, 'base64');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, bytes);
    return bytes;
  }
}
