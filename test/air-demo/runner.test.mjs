import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import {
  resolveChromePath,
  buildChromeArgs,
  buildHeadlessPageUrl,
  extractDevToolsWsUrl,
  parseRunnerArgs,
  formatRunnerHelp,
  terminateChromeChild,
  acquireBrowserSlot,
  runHeadlessDemo,
  findMainRepoRoot,
  captureInChrome,
  crossCheckHiddenEvidence,
  isActiveSlotName,
  countActiveBrowserSlots,
  DEFAULT_CHROME_PATH,
} from '../../tools/air-demo/run-headless.mjs';
import { buildDemoReport, stableStringify, extractHiddenEvidenceFromDom } from '../../tools/air-demo/eval.mjs';
import { buildExpectedPixelProbes } from '../../demo/air1-static/boot.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';
import { createValidDiagnostics, makePassingImage, makePassingProbe } from './fixtures.mjs';

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('runner: resolveChromePath prefers option, then CHROME env, then default; fails closed on missing', () => {
  const opts = resolveChromePath({
    chromePath: '/opt/chrome-custom',
    env: { CHROME: '/opt/chrome-env' },
    existsSync: (p) => p === '/opt/chrome-custom',
    statSync: () => ({ isFile: () => true }),
  });
  assert.equal(opts.ok, true);
  assert.equal(opts.source, 'option');
  assert.equal(opts.path, path.resolve('/opt/chrome-custom'));

  const fromEnv = resolveChromePath({
    env: { CHROME: '/opt/chrome-env' },
    existsSync: (p) => p === '/opt/chrome-env',
    statSync: () => ({ isFile: () => true }),
  });
  assert.equal(fromEnv.ok, true);
  assert.equal(fromEnv.source, 'env.CHROME');

  const fromDefault = resolveChromePath({
    env: {},
    existsSync: (p) => p === DEFAULT_CHROME_PATH,
    statSync: () => ({ isFile: () => true }),
  });
  assert.equal(fromDefault.ok, true);
  assert.equal(fromDefault.source, 'default');

  const missing = resolveChromePath({
    chromePath: 'C:/nonexistent/chrome-does-not-exist.exe',
    existsSync: () => false,
  });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /not found/);

  const dirPath = resolveChromePath({
    chromePath: '/tmp',
    existsSync: () => true,
    statSync: () => ({ isFile: () => false }),
  });
  assert.equal(dirPath.ok, false);
  assert.match(dirPath.reason, /not a file/);
});

test('runner: buildChromeArgs includes headless, swiftshader, window size, ephemeral CDP and profile', () => {
  const args = buildChromeArgs({
    userDataDir: '/tmp/profile-123',
    width: 800,
    height: 600,
    url: 'http://127.0.0.1:1234/',
  });
  assert.ok(args.includes('--headless=new'));
  assert.ok(args.includes('--use-angle=swiftshader'));
  assert.ok(args.includes('--enable-unsafe-swiftshader'));
  assert.ok(args.includes('--window-size=800,600'));
  assert.ok(args.includes('--user-data-dir=/tmp/profile-123'));
  assert.ok(args.includes('--remote-debugging-port=0'));
  assert.equal(args[args.length - 1], 'http://127.0.0.1:1234/');
  assert.ok(!args.some((a) => a.startsWith('--remote-debugging-port=9222')), 'must not hardcode a fixed debug port');
});

test('runner: extractDevToolsWsUrl parses Chrome stderr banner safely', () => {
  assert.equal(
    extractDevToolsWsUrl('noise\nDevTools listening on ws://127.0.0.1:54321/devtools/browser/abc-123\nmore'),
    'ws://127.0.0.1:54321/devtools/browser/abc-123',
  );
  assert.equal(extractDevToolsWsUrl('no banner here'), null);
  assert.equal(extractDevToolsWsUrl(null), null);
});

test('runner: parseRunnerArgs and formatRunnerHelp document flags/env', () => {
  const opts = parseRunnerArgs([
    '--chrome', 'C:/chrome.exe', '--url', 'http://127.0.0.1:99/', '--timeout-ms', '1234',
    '--no-font', '--keep-profile', '--dump-dom', '--ignore-browser-locks',
  ]);
  assert.equal(opts.chromePath, 'C:/chrome.exe');
  assert.equal(opts.url, 'http://127.0.0.1:99/');
  assert.equal(opts.timeoutMs, 1234);
  assert.equal(opts.disableFont, true);
  assert.equal(opts.keepProfile, true);
  assert.equal(opts.dumpDom, true);
  assert.equal(opts.ignoreBrowserLocks, true);

  assert.throws(() => parseRunnerArgs(['--unknown-flag']), /unknown argument/);
  assert.throws(() => parseRunnerArgs(['--legacy-wasm']), /已退役/);
  assert.throws(() => parseRunnerArgs(['--legacy-wasm=1']), /unknown argument/);
  assert.throws(() => buildHeadlessPageUrl('http://127.0.0.1:1/', { legacyWasm: true }), /已退役/);
  assert.equal(buildHeadlessPageUrl('http://127.0.0.1:1/'), 'http://127.0.0.1:1/');
  assert.equal(buildHeadlessPageUrl('http://127.0.0.1:1/', { disableFont: true }), 'http://127.0.0.1:1/?disableFont=1');
  assert.equal(buildHeadlessPageUrl('http://127.0.0.1:1/?x=1', { disableFont: true }), 'http://127.0.0.1:1/?x=1&disableFont=1');
  const help = formatRunnerHelp();
  assert.match(help, /--chrome/);
  assert.match(help, /\$CHROME/);
  assert.match(help, /--timeout-ms/);
  assert.equal(help.includes('--legacy-wasm'), false);
});

test('runner: terminateChromeChild kills stubborn child and resolves', async () => {
  let sigtermSent = false;
  let sigkillSent = false;
  let resolveExit;
  const exitPromise = new Promise((r) => { resolveExit = r; });
  const fakeChild = {
    exitCode: null,
    kill(sig) {
      if (sig === 'SIGTERM') sigtermSent = true;
      if (sig === 'SIGKILL') { sigkillSent = true; fakeChild.exitCode = 1; resolveExit({ code: 1, signal: null }); }
    },
  };
  const res = await terminateChromeChild(fakeChild, exitPromise, 20);
  assert.equal(res.terminated, true);
  assert.equal(sigtermSent, true);
  assert.equal(sigkillSent, true);
});

test('runner: terminateChromeChild returns promptly for error/close-settled child without exit event', async () => {
  const fakeChild = {
    exitCode: null,
    killCount: 0,
    kill() { this.killCount += 1; },
  };
  const spawnError = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
  const started = Date.now();
  const res = await terminateChromeChild(fakeChild, Promise.resolve({ code: -1, signal: null }), 3000, { spawnError, exited: true });
  assert.ok(Date.now() - started < 1000, 'must not wait out the kill timeout for an already-settled spawn error');
  assert.equal(res.terminated, true);
  assert.equal(res.exitCode, -1);
  assert.equal(fakeChild.killCount, 0, 'settled child must not be signalled');
});

test('runner: acquireBrowserSlot refuses when chrome.lock or air-perf-active exists', async () => {
  const fakeFs = {
    existsSync: (p) => String(p).endsWith('chrome.lock'),
  };
  const lockRefusal = await acquireBrowserSlot({ mainRoot: '/fake', io: { ...fs, ...fakeFs } });
  assert.equal(lockRefusal.ok, false);
  assert.match(lockRefusal.reason, /chrome\.lock/);

  const perfFakeFs = {
    existsSync: (p) => String(p).endsWith('air-perf-active'),
  };
  const perfRefusal = await acquireBrowserSlot({ mainRoot: '/fake', io: { ...fs, ...perfFakeFs } });
  assert.equal(perfRefusal.ok, false);
  assert.match(perfRefusal.reason, /air-perf-active/);
});

function makeFakeSlotsIo({ initialListing = [], existsResult = true } = {}) {
  const slotsDir = path.resolve('/fake/.team/slots');
  const renames = [];
  const unlinks = [];
  const files = new Map();
  for (const name of initialListing) files.set(name, `owner=other; pid=999\n`);
  let listingOverride = null;
  return {
    slotsDir,
    renames,
    unlinks,
    files,
    setListing(names) { listingOverride = names ? [...names] : null; },
    io: {
      existsSync: (p) => {
        if (existsResult === false) return false;
        const resolved = path.resolve(String(p));
        return resolved === slotsDir || files.has(path.basename(resolved));
      },
      readdirSync: (dir, opts) => {
        assert.equal(path.resolve(String(dir)), slotsDir);
        const names = listingOverride ? [...listingOverride] : [...files.keys()];
        if (opts && opts.withFileTypes) {
          return names.map((name) => ({
            name,
            isFile: () => true,
            isSymbolicLink: () => false,
          }));
        }
        return names;
      },
      statSync: () => ({ isFile: () => true }),
      writeFileSync: (p, content, opts) => {
        assert.equal(opts.flag, 'wx');
        const name = path.basename(String(p));
        if (files.has(name)) {
          const err = new Error('EEXIST');
          err.code = 'EEXIST';
          throw err;
        }
        files.set(name, String(content));
      },
      readFileSync: (p) => {
        const name = path.basename(String(p));
        if (!files.has(name)) {
          const err = new Error(`ENOENT ${p}`);
          err.code = 'ENOENT';
          throw err;
        }
        return files.get(name);
      },
      renameSync: (from, to) => {
        renames.push([from, to]);
        const fromName = path.basename(String(from));
        if (files.has(fromName)) {
          files.set(path.basename(String(to)), files.get(fromName));
          files.delete(fromName);
        }
      },
      unlinkSync: (p) => unlinks.push(p),
    },
  };
}

test('runner: acquireBrowserSlot rejects full slots and releases via rename (never unlink)', async () => {
  const fake = makeFakeSlotsIo({ initialListing: ['slot-other-1.lock', 'slot-other-2.lock', '1.slot.released-123'] });

  const full = await acquireBrowserSlot({ mainRoot: '/fake', io: fake.io, slotWaitMs: 0 });
  assert.equal(full.ok, false);
  assert.match(full.reason, /slots full/);

  fake.setListing(null);
  fake.files.delete('slot-other-1.lock');
  fake.files.delete('slot-other-2.lock');
  const held = await acquireBrowserSlot({ mainRoot: '/fake', io: fake.io });
  assert.equal(held.ok, true);
  assert.ok(fake.files.has(path.basename(held.slotPath)));
  const rel = await held.release();
  assert.equal(rel.released, true);
  assert.equal(fake.renames.length, 1);
  assert.equal(fake.renames[0][0], held.slotPath);
  assert.ok(path.basename(fake.renames[0][1]).startsWith('released-'));
  assert.equal(fake.unlinks.length, 0, 'slot must be released by renameSync, never unlinkSync');
});

test('runner: slot counting mirrors clean-window semantics (.slot and extensionless count as active)', async (t) => {
  const dir = makeTempDir(t, 'air-demo-slots-');
  const slotsDir = path.join(dir, '.team', 'slots');
  fs.mkdirSync(slotsDir, { recursive: true });
  for (const name of ['w-m492-debug-17020.slot', 'm107-r1-fix-worker.slot', '1.slot', 'extensionless-worker', 'released-slot-old.lock', 'README.md', '.hidden-slot']) {
    fs.writeFileSync(path.join(slotsDir, name), 'owner=other\n');
  }
  assert.equal(isActiveSlotName('w-m492-debug-17020.slot'), true);
  assert.equal(isActiveSlotName('extensionless-worker'), true);
  assert.equal(isActiveSlotName('released-x.lock'), false);
  assert.equal(countActiveBrowserSlots(slotsDir), 4);
  const held = await acquireBrowserSlot({ mainRoot: dir, slotWaitMs: 0 });
  assert.equal(held.ok, false, '.slot-holding workers must consume the cap');
  assert.match(held.reason, /slots full/);
});

test('runner: acquireBrowserSlot rolls back after create when post-create recount exceeds cap', async () => {
  const fake = makeFakeSlotsIo({ initialListing: ['other-1.slot'] });
  let createdName = null;
  const baseWrite = fake.io.writeFileSync;
  fake.io.writeFileSync = (p, content, opts) => {
    baseWrite(p, content, opts);
    createdName = path.basename(String(p));
    // A racing worker takes the remaining slot after our wx create.
    fake.files.set('racer.slot', 'owner=racer; pid=2\n');
    fake.files.set('racer2.slot', 'owner=racer2; pid=3\n');
    fake.setListing([...fake.files.keys()]);
  };
  const res = await acquireBrowserSlot({ mainRoot: '/fake', io: fake.io, slotWaitMs: 0 });
  assert.equal(res.ok, false);
  assert.match(res.reason, /slots full/);
  assert.ok(createdName, 'slot file was created before rollback');
  assert.equal(fake.renames.length, 1, 'over-cap slot must be rolled back via rename');
  assert.equal(path.basename(fake.renames[0][0]), createdName);
  assert.ok(path.basename(fake.renames[0][1]).startsWith('released-'));
});

test('runner: slot release refuses ownership mismatch and never renames foreign slot', async () => {
  const fake = makeFakeSlotsIo({ initialListing: [] });
  const held = await acquireBrowserSlot({ mainRoot: '/fake', io: fake.io });
  assert.equal(held.ok, true);
  // Another pid/owner overwrites the slot file content before release.
  fake.files.set(path.basename(held.slotPath), 'owner=someone-else; pid=424242\n');
  const rel = await held.release();
  assert.equal(rel.released, false);
  assert.equal(rel.reason, 'ownership-mismatch');
  assert.equal(fake.renames.length, 0, 'mismatched slot must not be renamed away');
  assert.ok(fake.files.has(path.basename(held.slotPath)), 'foreign slot file stays in place');
});

test('runner: runHeadlessDemo fails closed (exit 1, deterministic report) when Chrome missing', async (t) => {
  const dir = makeTempDir(t, 'air-missing-chrome-');
  const reportPath = path.join(dir, 'report.json');
  const res = await runHeadlessDemo({
    chromePath: path.join(dir, 'no-chrome.exe'),
    reportPath,
    ignoreBrowserLocks: true,
  });
  assert.equal(res.exitCode, 1);
  assert.equal(res.report.pass, false);
  assert.ok(fs.existsSync(reportPath));
  const saved = fs.readFileSync(reportPath, 'utf8');
  // Determinism without vacuity: two independent builds of the same failure
  // capture must serialize byte-identical, and contain no timestamp fields.
  const again = await buildDemoReport({
    chromePath: null,
    demoState: null,
    probe: null,
    screenshotBytes: null,
    consoleMessages: [],
    pageErrors: [`chrome-path-fail-closed: ${res.report.chromePathError}`],
    timedOut: false,
  }, { probes: buildExpectedPixelProbes() });
  again.chromePathError = res.report.chromePathError;
  again.chromePathCandidate = res.report.chromePathCandidate;
  assert.equal(stableStringify(again) + '\n', saved);
  assert.ok(!saved.includes('"timestamp"'), 'deterministic report must not contain timestamps');
  assert.ok(!/"startedAt"|"finishedAt"|"durationMs"/.test(saved), 'report must not carry wall-clock fields');
  assert.match(res.report.chromePathError || '', /not found/);
});

test('runner: runHeadlessDemo fails closed when slot guard refuses (chrome.lock held)', async (t) => {
  const dir = makeTempDir(t, 'air-slot-lock-');
  fs.mkdirSync(path.join(dir, '.team'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.team', 'chrome.lock'), 'owner=other');

  const fakeChrome = path.join(dir, 'chrome.exe');
  fs.writeFileSync(fakeChrome, 'not really chrome');
  let captureCalled = false;
  const res = await runHeadlessDemo({
    chromePath: fakeChrome,
    mainRoot: dir,
    reportPath: path.join(dir, 'report.json'),
  }, {
    captureFn: async () => { captureCalled = true; return {}; },
  });
  assert.equal(res.exitCode, 1);
  assert.equal(captureCalled, false, 'capture must never run when chrome.lock exists');
  assert.match(res.report.browserSlotError, /chrome\.lock/);
});

test('runner: runHeadlessDemo passes with mocked captureFn, releases server & slot, and cleans profile', async (t) => {
  const dir = makeTempDir(t, 'air-mocked-pass-');
  const fakeChrome = path.join(dir, 'chrome.exe');
  fs.writeFileSync(fakeChrome, 'mock');
  const fakeTempRoot = path.join(dir, 'temp');
  fs.mkdirSync(fakeTempRoot, { recursive: true });

  const profileDir = path.join(fakeTempRoot, 'mock-profile');
  fs.mkdirSync(profileDir);
  fs.writeFileSync(path.join(profileDir, 'pref.txt'), 'x');

  const captureCalls = [];
  const res = await runHeadlessDemo({
    chromePath: fakeChrome,
    reportPath: path.join(dir, 'out', 'report.json'),
    screenshotPath: path.join(dir, 'out', 'shot.png'),
    tempRoot: fakeTempRoot,
    ignoreBrowserLocks: true,
  }, {
    captureFn: async (opts) => {
      captureCalls.push(opts);
      return {
        chromePath: fakeChrome,
        chromeVersion: 'Chrome/TestMock',
        demoState: {
          status: 'ready',
          ready: true,
          framesRendered: 3,
          font: { loaded: false, reason: 'test' },
          glInfo: { version: 'WebGL 2.0' },
          viewport: { width: 800, height: 600, dpr: 1 },
          expectedProbes: buildExpectedPixelProbes(),
        },
        probe: makePassingProbe(),
        screenshotBytes: encodePng(makePassingImage()),
        consoleMessages: [],
        pageErrors: [],
        timedOut: false,
      };
    },
  });

  assert.equal(captureCalls.length, 1);
  assert.match(captureCalls[0].url, /^http:\/\/127\.0\.0\.1:\d+\//);
  assert.equal(res.exitCode, 0);
  assert.equal(res.report.pass, true);
  assert.equal(res.report.windowValid, false);
  assert.equal(res.report.perfClaim, false);
  assert.ok(fs.existsSync(res.reportPath));
  assert.ok(fs.existsSync(res.screenshotPath));

  // Server was closed: its ephemeral port must no longer accept connections.
  await assert.rejects(fetch(captureCalls[0].url));
});

test('runner: runHeadlessDemo converts capture exception into fail-closed report and still releases slot', async (t) => {
  const dir = makeTempDir(t, 'air-mocked-throw-');
  const fakeChrome = path.join(dir, 'chrome.exe');
  fs.writeFileSync(fakeChrome, 'mock');
  let slotReleased = false;

  const res = await runHeadlessDemo({
    chromePath: fakeChrome,
    reportPath: path.join(dir, 'report.json'),
    ignoreBrowserLocks: true,
  }, {
    captureFn: async () => { throw new Error('simulated chrome crash'); },
    acquireBrowserSlot: async () => ({
      ok: true,
      slotPath: '/fake/slot.lock',
      release: async () => { slotReleased = true; return { released: true }; },
    }),
  });

  assert.equal(res.exitCode, 1);
  assert.equal(slotReleased, true, 'slot must be released in finally even when capture throws');
  assert.match(res.report.reasons.join('\n'), /simulated chrome crash/);
});

function makeFakeChromeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.kill = () => { child.killed = true; return true; };
  return child;
}

function makeFakeCdp({ onEvaluate } = {}) {
  const noopSleep = async () => {};
  return {
    listeners: new Map(),
    on(event, fn) {
      if (!this.listeners.has(event)) this.listeners.set(event, []);
      this.listeners.get(event).push(fn);
    },
    connect: async () => {},
    close: () => {},
    send: async (method, params = {}) => {
      if (method === 'Target.getTargets') return { targetInfos: [{ type: 'page', targetId: 'page-1' }] };
      if (method === 'Target.attachToTarget') return { sessionId: 'session-1' };
      if (method === 'Page.captureScreenshot') return { data: Buffer.from(encodePng(makePassingImage())).toString('base64') };
      if (method === 'Runtime.evaluate') {
        return onEvaluate ? onEvaluate(params.expression || '', method) : { result: { value: null } };
      }
      return {};
    },
    _noopSleep: noopSleep,
  };
}

test('runner: captureInChrome returns fail-closed partial evidence when screenshot CDP call rejects after probe', async (t) => {
  const dir = makeTempDir(t, 'air-partial-');
  const tempRoot = path.join(dir, 'tmp');
  fs.mkdirSync(tempRoot, { recursive: true });
  const child = makeFakeChromeChild();
  child.kill = () => { child.killed = true; child.exitCode = 1; child.emit('exit', 1, null); return true; };
  const readyState = {
    status: 'ready',
    ready: true,
    framesRendered: 3,
    font: { loaded: false, reason: 'test' },
    glInfo: { version: 'WebGL 2.0 (Mock)' },
    viewport: { width: 800, height: 600, dpr: 1 },
    expectedProbes: buildExpectedPixelProbes(),
  };
  const cdp = makeFakeCdp({
    onEvaluate(expr) {
      if (expr.includes('__airDemoReady')) {
        return { result: { value: JSON.stringify({ readyFlag: true, state: readyState }) } };
      }
      if (expr.includes('requestAnimationFrame')) throw new Error('CDP double-rAF evaluate timed out');
      if (expr.includes('collectAirBrowserEvidence') || expr.includes('__audit') || expr.includes('air-canvas')) {
        return { result: { value: makePassingProbe() } };
      }
      return { result: { value: null } };
    },
  });
  // Let the runner emit the DevTools banner on stderr.
  let spawnCalls = 0;
  const spawnFn = () => {
    spawnCalls += 1;
    queueMicrotask(() => child.stderr.emit('data', Buffer.from('DevTools listening on ws://127.0.0.1:9222/devtools/browser/test\n')));
    return child;
  };
  await assert.rejects(
    captureInChrome({
      chromePath: path.join(dir, 'chrome.exe'),
      url: 'http://127.0.0.1:9/',
      tempRoot,
      timeoutMs: 3000,
    }, {
      spawn: spawnFn,
      fetch: async () => { throw new Error('no http version endpoint in fake'); },
      cdpFactory: () => cdp,
      sleep: async () => {},
    }),
    (err) => {
      assert.match(err.message, /double-rAF/);
      assert.ok(err.partial, 'error must carry partial evidence');
      assert.equal(err.partial.demoState.status, 'ready');
      assert.ok(err.partial.probe, 'probe collected before the failure must be preserved');
      assert.equal(err.partial.probe.canvasId, 'air-canvas');
      return true;
    },
  );
  assert.equal(spawnCalls, 1);
  const leftovers = fs.readdirSync(tempRoot).filter((n) => n.startsWith('air1-demo-profile-'));
  assert.deepEqual(leftovers, [], 'temp profile must be removed even when a late CDP call fails');
});

test('runner: spawn async error event fails closed via runHeadlessDemo (exit 1, report written, slot released, profile removed)', async (t) => {
  const dir = makeTempDir(t, 'air-spawn-async-');
  const fakeChrome = path.join(dir, 'chrome.exe');
  fs.writeFileSync(fakeChrome, 'mock-not-real-chrome');
  const tempRoot = path.join(dir, 'tmp');
  fs.mkdirSync(tempRoot, { recursive: true });
  let slotReleased = false;
  const reportPath = path.join(dir, 'report.json');

  const spawnFn = () => {
    const child = makeFakeChromeChild();
    queueMicrotask(() => {
      const err = new Error(`spawn ${fakeChrome} ENOENT`);
      err.code = 'ENOENT';
      child.emit('error', err);
      child.emit('close', -4058, null);
    });
    return child;
  };

  const res = await runHeadlessDemo({
    chromePath: fakeChrome,
    reportPath,
    screenshotPath: path.join(dir, 'shot.png'),
    tempRoot,
    timeoutMs: 3000,
    killTimeoutMs: 50,
  }, {
    spawn: spawnFn,
    fetch: async () => { throw new Error('unreachable'); },
    acquireBrowserSlot: async () => ({
      ok: true,
      slotPath: path.join(dir, 'slot.lock'),
      release: async () => { slotReleased = true; return { released: true }; },
    }),
  });

  assert.equal(res.exitCode, 1);
  assert.equal(res.report.pass, false);
  assert.ok(fs.existsSync(reportPath), 'failure report must be written instead of crashing');
  assert.equal(slotReleased, true, 'slot must be rename-released in finally');
  const leftovers = fs.readdirSync(tempRoot).filter((n) => n.startsWith('air1-demo-profile-'));
  assert.deepEqual(leftovers, [], 'temp profile must be removed on async spawn error');
  assert.match(res.report.reasons.join('\n'), /spawn|ENOENT/);
});

test('runner: synchronous spawn throw fails closed via runHeadlessDemo (exit 1, report written, slot released, profile removed)', async (t) => {
  const dir = makeTempDir(t, 'air-spawn-sync-');
  const fakeChrome = path.join(dir, 'chrome.exe');
  fs.writeFileSync(fakeChrome, 'plain text not an executable');
  const tempRoot = path.join(dir, 'tmp');
  fs.mkdirSync(tempRoot, { recursive: true });
  let slotReleased = false;
  const reportPath = path.join(dir, 'report.json');

  const spawnFn = () => {
    const err = new Error('spawn UNKNOWN');
    err.code = 'UNKNOWN';
    throw err;
  };

  const res = await runHeadlessDemo({
    chromePath: fakeChrome,
    reportPath,
    screenshotPath: path.join(dir, 'shot.png'),
    tempRoot,
    timeoutMs: 3000,
    killTimeoutMs: 50,
  }, {
    spawn: spawnFn,
    acquireBrowserSlot: async () => ({
      ok: true,
      slotPath: path.join(dir, 'slot.lock'),
      release: async () => { slotReleased = true; return { released: true }; },
    }),
  });

  assert.equal(res.exitCode, 1);
  assert.equal(res.report.pass, false);
  assert.ok(fs.existsSync(reportPath), 'failure report must be written on sync spawn throw');
  assert.equal(slotReleased, true, 'slot must be released in finally on sync spawn throw');
  const leftovers = fs.readdirSync(tempRoot).filter((n) => n.startsWith('air1-demo-profile-'));
  assert.deepEqual(leftovers, [], 'temp profile must be removed on sync spawn throw');
  assert.match(res.report.reasons.join('\n'), /spawn UNKNOWN|runner exception/);
});

test('runner: findMainRepoRoot resolves outer .team from nested audit checkout and non-git cwd', async (t) => {
  const outer = makeTempDir(t, 'air-root-outer-');
  fs.mkdirSync(path.join(outer, '.team', 'slots'), { recursive: true });
  fs.writeFileSync(path.join(outer, '.team', 'chrome.lock'), 'owner=other\n');
  const innerAudit = path.join(outer, 'audit');
  fs.mkdirSync(path.join(innerAudit, 'tools', 'air-demo'), { recursive: true });
  // Simulate the inner audit repo having its own .git (nested checkout).
  fs.mkdirSync(path.join(innerAudit, '.git'), { recursive: true });
  fs.mkdirSync(path.join(innerAudit, 'tools', 'air-demo', 'deep'), { recursive: true });

  assert.equal(path.resolve(findMainRepoRoot(innerAudit)), path.resolve(outer), 'nested audit cwd must resolve outer .team root, not inner audit .git');
  assert.equal(path.resolve(findMainRepoRoot(path.join(innerAudit, 'tools', 'air-demo', 'deep'))), path.resolve(outer));

  // Non-git temp cwd with no .team anywhere: module-location walk cannot
  // apply inside this synthetic tree, but the cwd walk must still find the
  // outer .team when the temp tree lives under a .team ancestor. Simulate
  // by placing the "non-git cwd" inside the outer tree (no .git above it
  // except the fake inner one which must be skipped in favour of .team).
  const nonGitCwd = path.join(outer, 'somewhere', 'else');
  fs.mkdirSync(nonGitCwd, { recursive: true });
  assert.equal(path.resolve(findMainRepoRoot(nonGitCwd)), path.resolve(outer));

  // Guard integration: with chrome.lock in the outer root, slot acquisition
  // from the inner audit cwd must refuse.
  const refusal = await acquireBrowserSlot({ cwd: innerAudit, slotWaitMs: 0 });
  assert.equal(refusal.ok, false);
  assert.match(refusal.reason, /chrome\.lock/);
});

test('runner: crossCheckHiddenEvidence fails closed on mismatch and passes only on full agreement', () => {
  const demoState = { status: 'ready', ready: true, framesRendered: 3 };
  const probe = makePassingProbe();
  const goodEvidence = {
    status: 'ready',
    ready: true,
    framesRendered: 3,
    diagnostics: { ready: true, frameCount: 3 },
  };
  const goodHtml = `<html data-air-demo-evidence="${Buffer.from(JSON.stringify(goodEvidence)).toString('base64')}">`;
  const good = extractHiddenEvidenceFromDom(goodHtml);
  assert.equal(good.ok, true);
  assert.deepEqual(crossCheckHiddenEvidence(good, { context: 'dump-dom', demoState, probe, hiddenEvidence: goodEvidence }), []);

  // framesRendered disagreement between DOM evidence and live state.
  const badFrames = extractHiddenEvidenceFromDom(
    `<html data-air-demo-evidence="${Buffer.from(JSON.stringify({ ...goodEvidence, framesRendered: 1 })).toString('base64')}">`,
  );
  const frameMismatch = crossCheckHiddenEvidence(badFrames, { context: 'dump-dom', demoState, probe });
  assert.ok(frameMismatch.some((m) => /framesRendered/.test(m)), 'framesRendered mismatch must fail');

  // Not-ready / booting evidence (native dump on load) must fail.
  const booting = extractHiddenEvidenceFromDom(
    `<html data-air-demo-evidence="${Buffer.from(JSON.stringify({ status: 'booting', ready: false, framesRendered: 0, diagnostics: null })).toString('base64')}">`,
  );
  const bootMismatch = crossCheckHiddenEvidence(booting, { context: 'dump-dom', demoState, probe });
  assert.ok(bootMismatch.length >= 2, 'booting evidence must fail ready+status checks');

  // diagnostics.frameCount disagreement with probe.
  const badFrameCount = extractHiddenEvidenceFromDom(
    `<html data-air-demo-evidence="${Buffer.from(JSON.stringify({ ...goodEvidence, diagnostics: { ready: true, frameCount: 99 } })).toString('base64')}">`,
  );
  assert.ok(
    crossCheckHiddenEvidence(badFrameCount, { context: 'cdp-dom', demoState, probe }).some((m) => /frameCount/.test(m)),
    'frameCount mismatch must fail',
  );

  // Missing evidence extraction fails closed.
  assert.ok(crossCheckHiddenEvidence(extractHiddenEvidenceFromDom('<html></html>'), { context: 'dump-dom', demoState, probe }).length > 0);
});

test('runner: fixture sanity — helper builders are consistent with buildExpectedPixelProbes', () => {
  const img = makePassingImage();
  const probes = buildExpectedPixelProbes();
  assert.ok(probes.length >= 12);
  assert.equal(img.width, 800);
  assert.equal(img.height, 600);
  const diag = createValidDiagnostics();
  assert.equal(diag.engine, 'air-native');
});
