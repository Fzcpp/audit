// Executed on Tencent Cloud INSIDE `audit-with-browser-lock`.
// Serves the staged game site/ trees over a local static server, then runs
// the SAME declared trajectory three times:
//   - arm "native"       : plain Chromium DOM (Oracle pass 1)
//   - arm "native-again" : plain Chromium DOM (determinism self-check)
//   - arm "bridge-guard" : audit bridge installer injected before game code
// After every step it records a bounded observable-state snapshot plus
// pageErrors/consoleErrors. Before each snapshot it waits for finite
// animations to settle (M301 A1, ./settle-wait.mjs is staged alongside
// this file by the orchestrator): finite animations are awaited via
// getAnimations()+finished, infinite ones are seeked to a fixed phase
// anchor, paused for the snapshot read, and waited on until the pause
// commits (ready + rendering frames; M310) before the read; resumed
// after — three-arm symmetric, so a float phase or an entrance tail
// can no longer be sampled mid-flight.
// Writes raw JSON to argv[3], then closes
// browser and server. Input payload: argv[2] JSON file:
//   { games: [{ id, entry, steps, probes, screenSelectors }],
//     sites: { <id>: "</tmp/.../sites/<id>" },
//     bundleScript, snapshotScript, stepTimeoutMs, viewport }
//
// Bridge-arm honesty (M265 review P1-1): the bridge-guard arm is only
// a bridge measurement when the installer actually ran. The worker
// reads back __m2InstallError/__m2BridgeStats at arm end and, when the
// arm is 'bridge-guard', derives installStatus + ok from them: a
// missing install (stats null / installError present) marks the arm
// failed (ok=false) instead of silently degrading to native-vs-native.
// The pure verdict lives in ./bridge-verdict.mjs so Node unit tests
// can pin the "missing stats must fail" contract without launching a
// browser or resolving the remote-only playwright path.

import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { bridgeArmVerdict } from './bridge-verdict.mjs';
import { settleWaitInPage, resumeInfiniteInPage, seekInfiniteInPage, SETTLE_EVALUATE_MS } from './settle-wait.mjs';

const require = createRequire('/opt/audit-runner-tools/node_modules/');
const { chromium } = require('playwright');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.wasm': 'application/wasm', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg',
  '.wav': 'audio/wav', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

function startServer(rootByGame) {
  const stats = { requests: 0 };
  const server = http.createServer((req, res) => {
    stats.requests += 1;
    const raw = String(req.url || '/').split('?')[0];
    const parts = raw.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
    const gameId = parts[0];
    const root = rootByGame[gameId];
    if (!root) { res.writeHead(404); res.end('unknown game'); return; }
    let rel = parts.slice(1).join('/');
    if (!rel) rel = 'index.html';
    const norm = path.posix.normalize(rel);
    if (norm.startsWith('..')) { res.writeHead(403); res.end('traversal'); return; }
    const abs = path.join(root, norm);
    try {
      let target = abs;
      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) target = path.join(target, 'index.html');
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        res.writeHead(404); res.end('not found'); return;
      }
      const body = fs.readFileSync(target);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(body);
    } catch {
      res.writeHead(500); res.end('error');
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}`, stats });
    });
  });
}

function logLine(...args) {
  console.error('[m2-worker]', ...args);
}

// bridgeArmVerdict is imported from ./bridge-verdict.mjs (pure module)
// so Node unit tests pin the "missing stats must fail" contract without
// loading this file's playwright-only createRequire path.

async function withStepTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（>${ms}ms）`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runArm(browser, game, arm, payload) {
  logLine(`arm start game=${game.id} arm=${arm} steps=${game.steps.length}`);
  const context = await browser.newContext({
    viewport: { width: payload.viewport.width, height: payload.viewport.height },
    deviceScaleFactor: payload.viewport.deviceScaleFactor || 1,
  });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (err) => {
    if (pageErrors.length < 50) pageErrors.push({ message: String(err && err.message ? err.message : err).slice(0, 400) });
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error' && consoleErrors.length < 50) {
      consoleErrors.push({ message: String(msg.text()).slice(0, 400) });
    }
  });
  const steps = [];
  const timeoutMs = payload.stepTimeoutMs || 20000;
  let flowError = null;
  try {
    if (arm === 'bridge-guard') {
      await page.addInitScript(payload.bundleScript);
    }
    await page.addInitScript(`globalThis.__m2SnapshotFn = ${payload.snapshotScript};`);
    const url = `${payload.serverUrl}/${game.id}/${game.entry}`;
    logLine(`goto ${url}`);
    await withStepTimeout(page.goto(url, { waitUntil: 'load', timeout: 90000 }), 95000, `goto(${game.id})`);
    logLine(`goto done game=${game.id} arm=${arm}`);
    await page.waitForTimeout(800);
    try {
      const diag = await page.evaluate(() => ({
        title: document.title,
        readyState: document.readyState,
        bodyText: String(document.body ? document.body.innerText || '' : '').slice(0, 200),
        hasScreenTitle: !!document.querySelector('#screen-title'),
        hasScrTitle: !!document.querySelector('#scr-title'),
      }));
      logLine(`diag game=${game.id} arm=${arm} ${JSON.stringify(diag)} pageErrors=${pageErrors.length}`);
    } catch (e) {
      logLine(`diag FAIL game=${game.id}: ${String(e && e.message ? e.message : e).slice(0, 300)}`);
    }
    if (game.readySelector) {
      try {
        await page.waitForSelector(game.readySelector, { state: 'visible', timeout: 30000 });
        logLine(`ready game=${game.id} arm=${arm} selector=${game.readySelector}`);
      } catch (e) {
        logLine(`ready WAIT FAIL game=${game.id} arm=${arm} selector=${game.readySelector}: ${String(e && e.message ? e.message : e).slice(0, 300)}`);
      }
    }
    for (let i = 0; i < game.steps.length; i += 1) {
      const s = game.steps[i];
      const rec = { index: i, name: s.name, action: s.action, ok: true };
      logLine(`step ${i}/${game.steps.length} ${s.name} (${s.action}) game=${game.id} arm=${arm}`);
      try {
        if (s.action === 'waitMs') {
          await page.waitForTimeout(Math.min(5000, Number(s.ms) || 0));
        } else if (s.action === 'click') {
          await page.locator(s.selector).first().click({ timeout: timeoutMs, force: s.force === true });
          // M310: optional declared post-click condition (e.g. boxhead
          // start-game: an async Game.create() transitions loading ->
          // in-game). Waiting here keeps the snapshot out of the
          // in-flight loading state instead of racing it.
          if (typeof s.waitFor === 'string' && s.waitFor) {
            await page.waitForSelector(s.waitFor, { state: 'attached', timeout: timeoutMs });
          }
        } else if (s.action === 'hover') {
          await page.locator(s.selector).first().hover({ timeout: timeoutMs });
        } else if (s.action === 'pressKey') {
          // keyboard.press takes no timeout option; bound it with the
          // same race the goto/snapshot paths use (P2-4).
          await withStepTimeout(page.keyboard.press(s.key), timeoutMs, `pressKey(${s.name})`);
        } else if (s.action === 'mouseMove') {
          await page.mouse.move(Number(s.x) || 0, Number(s.y) || 0);
        } else if (s.action === 'waitFor') {
          await page.waitForSelector(s.expect, { state: 'visible', timeout: timeoutMs });
        } else {
          throw new Error(`unknown action ${s.action}`);
        }
        // M301 A1 settle wait (replaces the fixed 320ms wait that caught
        // finite entrance tails mid-flight): await finite animations
        // (+ double rAF) with a bounded timeout, three-arm symmetric.
        // A settle failure must never fail the step — the snapshot
        // still records whatever state exists, honestly.
        try {
          const settleResult = await withStepTimeout(page.evaluate(settleWaitInPage, SETTLE_EVALUATE_MS), SETTLE_EVALUATE_MS + 1500, `settle(${s.name})`);
          // Observability (M301-R1 P2-3): settleWaitInPage resolves
          // silently when its internal deadline fires, so the outer
          // settle FAIL line below cannot prove the fallback never
          // ran. Log any internal timeout as its own line.
          if (settleResult && settleResult.timedOut) {
            rec.settleTimedOut = true;
            rec.settleTimedOutCount = settleResult.timedOutCount || 1;
            logLine(`settle TIMEOUT ${s.name} count=${rec.settleTimedOutCount} (internal deadline fallback; snapshotting anyway)`);
          }
        } catch (err) {
          logLine(`settle FAIL ${s.name} (${String(err && err.message ? err.message : err).slice(0, 160)}); snapshotting anyway`);
        }
        await page.waitForTimeout(80);
      } catch (err) {
        rec.ok = false;
        rec.error = { message: String(err && err.message ? err.message : err).slice(0, 500) };
        logLine(`step FAIL ${s.name}: ${rec.error.message.slice(0, 200)}`);
      }
      // Infinite animations (e.g. clash .brand-crown float) are SEEKED
      // to a fixed phase anchor and paused only for the rect-bearing
      // read, then resumed — three-arm symmetric. Pausing in place
      // would freeze each arm at its own phase (stable but unequal,
      // sweep run1: Δ≈5px), so the anchor is what makes the read
      // equal. M310: the seek now waits for the pending pause task to
      // commit (animation.ready) plus >= 2 rAF frames and re-anchors
      // currentTime=0 before returning; a phase that still has not
      // committed at the frame cap is logged as `seek PENDING` instead
      // of being silently read at an arbitrary phase. Seek failures
      // degrade to the raw read, never to a failed step.
      try {
        const seekResult = await withStepTimeout(page.evaluate(seekInfiniteInPage), 8000, `seek(${s.name})`);
        if (seekResult && seekResult.pending) {
          rec.seekPending = seekResult.pending;
          logLine(`seek PENDING ${s.name} pending=${seekResult.pending}/${seekResult.seeked} frames=${seekResult.frames} ready=${seekResult.ready} (infinite-animation phase not committed; snapshotting anyway)`);
        }
      } catch (err) {
        rec.seekError = String(err && err.message ? err.message : err).slice(0, 200);
        logLine(`seek FAIL ${s.name} (${rec.seekError.slice(0, 160)}); snapshotting anyway`);
      }
      try {
        rec.snapshot = await withStepTimeout(page.evaluate((spec) => globalThis.__m2SnapshotFn(spec), {
          rootSelector: 'body',
          screenSelectors: game.screenSelectors || [],
          probeNames: game.probes || [],
          genericSelectors: game.genericSelectors || [],
        }), 30000, `snapshot(${s.name})`);
      } catch (err) {
        rec.snapshot = { error: String(err && err.message ? err.message : err).slice(0, 300) };
        logLine(`snapshot FAIL ${s.name}: ${rec.snapshot.error.slice(0, 200)}`);
      } finally {
        try {
          await page.evaluate(resumeInfiniteInPage);
        } catch { /* ignore: next step re-pauses what still runs */ }
      }
      steps.push(rec);
    }
    logLine(`arm done game=${game.id} arm=${arm} steps=${steps.length}`);
  } catch (err) {
    flowError = String(err && err.stack ? err.stack : err).slice(0, 800);
  } finally {
    let readback = null;
    try {
      readback = await page.evaluate(() => {
        const s = globalThis.__m2BridgeStats;
        return {
          installError: globalThis.__m2InstallError || null,
          bridgeStats: s ? JSON.parse(JSON.stringify(s)) : null,
        };
      });
    } catch { readback = null; }
    const verdict = bridgeArmVerdict(arm, readback);
    if (arm === 'bridge-guard' && !verdict.ok) {
      logLine(`bridge arm INVALID game=${game.id} status=${verdict.installStatus} installError=${String(verdict.installError).slice(0, 200)}`);
    }
    await context.close().catch(() => {});
    return {
      gameId: game.id,
      arm,
      steps,
      pageErrors,
      consoleErrors,
      flowError,
      bridgeStats: verdict.bridgeStats,
      installStatus: verdict.installStatus,
      installError: verdict.installError,
      bridgeArmOk: verdict.ok,
      // A completed arm always ran its declared trajectory; an arm
      // that died before/at navigation has steps.length < expected
      // and/or a flowError. compare.mjs treats such arms as missing
      // (unknown pageErrors), never as a measured zero (P2-1).
      completedArm: flowError == null && steps.length === game.steps.length,
      expectedSteps: game.steps.length,
    };
  }
}

async function main() {
  const inputPath = process.argv[2];
  const outPath = process.argv[3];
  const payload = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const { server, url } = await startServer(payload.sites);
  payload.serverUrl = url;
  logLine(`static server ${url} sites=${Object.keys(payload.sites).join(',')}`);
  const executablePath = payload.chromePath || '/opt/audit-runner-tools/ms-playwright/chromium-1187/chrome-linux/chrome';
  logLine(`launching chromium ${executablePath}`);
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  logLine('chromium launched');
  const startedAt = new Date().toISOString();
  try {
    const traces = [];
    const totalArms = payload.games.length * 3;
    let completedArmCount = 0;
    const baseEnvironment = (envInfo) => ({
      host: 'tencent-cloud audit-tencent (Linux x86_64)',
      browserLock: 'audit-with-browser-lock',
      executablePath,
      // partial unless EVERY arm completed its declared trajectory:
      // a fault-isolation placeholder (or a mid-trajectory flowError
      // arm) is present in `traces` but not completed (P2-1).
      partial: completedArmCount < totalArms,
      completedArms: completedArmCount,
      totalArms,
      ...(envInfo || {}),
    });
    // Incremental persistence (P2-4): each arm lands in its OWN
    // file (arms/<game>__<arm>.json, O(1) write per arm) instead of
    // rewriting the full growing raw.json after every arm (~79MB
    // final file, O(n^2) I/O on the shared host). raw.json itself is
    // written once at the end; a hard kill mid-sweep leaves the
    // per-arm files plus no raw.json, which the orchestrator fetches
    // and merges into { traces } (mergeArmFiles), marking the run
    // partial from completedArmCount < totalArms (M281-R3 P2-2).
    const armsDir = `${outPath}.arms`;
    const writeArmFile = (trace) => {
      fs.mkdirSync(armsDir, { recursive: true });
      const safe = `${trace.gameId}__${trace.arm}`.replace(/[^A-Za-z0-9._-]/g, '_');
      const tmp = path.join(armsDir, `${safe}.json.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(trace), 'utf8');
      fs.renameSync(tmp, path.join(armsDir, `${safe}.json`));
    };
    const writeRaw = (envInfo) => {
      fs.writeFileSync(outPath, JSON.stringify({
        startedAt,
        finishedAt: new Date().toISOString(),
        environment: baseEnvironment(envInfo),
        traces,
      }), 'utf8');
    };
    for (const game of payload.games) {
      for (const arm of ['native', 'native-again', 'bridge-guard']) {
        let trace;
        try {
          trace = await runArm(browser, game, arm, payload);
        } catch (err) {
          // Per-arm fault isolation (M281 run1: a browser/context
          // crash mid-sweep lost every earlier arm's traces because
          // raw.json was only written at the very end). Record the
          // arm as flowError and keep sweeping; the per-arm file
          // persists progress so a later hard kill still leaves a
          // usable partial artifact. The placeholder is marked
          // completedArm:false — pageErrors: [] here is UNKNOWN,
          // never a measured zero (compare.mjs missing caliber).
          logLine(`ARM CRASH game=${game.id} arm=${arm}: ${String(err && err.message ? err.message : err).slice(0, 300)}`);
          trace = {
            gameId: game.id, arm, steps: [], pageErrors: [], consoleErrors: [],
            flowError: String(err && err.message ? err.message : err).slice(0, 800),
            bridgeStats: null, installStatus: 'missing-stats', installError: null, bridgeArmOk: arm !== 'bridge-guard',
            completedArm: false, expectedSteps: game.steps.length,
          };
        }
        traces.push(trace);
        if (trace.completedArm === true) completedArmCount += 1;
        writeArmFile(trace);
      }
    }
    const envInfo = await browser.newContext().then(async (c) => {
      const p = await c.newPage();
      const info = await p.evaluate(() => ({
        userAgent: navigator.userAgent,
        platform: navigator.platform,
        devicePixelRatio: window.devicePixelRatio,
      }));
      await c.close();
      return info;
    }).catch(() => ({}));
    writeRaw(envInfo);
  } finally {
    await browser.close().catch(() => {});
    server.close();
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
