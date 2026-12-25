import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installM34Hooks } from './page-hooks.mjs';
import {
  buildClashRoyaleBaseline,
  verifyPrebuiltClashRoyaleBaseline,
  createMemorySnapshotFromDir,
  startSnapshotServer,
} from './build-and-serve.mjs';
import { sampleLoadAverage } from './probe.mjs';
import { checkLockOwnershipAtPath, makeForeignCounter } from './os-tools.mjs';
import { FOUR_BLOCKS, abbaSequence } from './stats.mjs';
import { aggregateFourBlocks, validateFourBlockAggregate } from './aggregate.mjs';
import { resolveTyporaRoot, resolveGamesRoot, checkTyporaBaselineIntegrity, loadBaselineManifest } from './paths.mjs';

const BLOCK_SPECS_LOCAL = Object.freeze({
  'cold-deck': { clickSel: '[data-action="play"]', targetSel: '#screen-deck' },
  'cold-battle': { clickSel: '#start-battle', targetSel: '#screen-battle' },
  'steady-deck': { clickSel: '[data-action="play"]', targetSel: '#screen-deck' },
  'steady-battle': { clickSel: '#start-battle', targetSel: '#screen-battle' },
  pause: { clickSel: '#pause-btn', targetSel: '#pause-modal' },
  quitToTitle: { clickSel: '#quit-battle-btn', targetSel: '#screen-title' },
});

function defaultChromeExecutable(env = process.env) {
  if (env.CHROME) return env.CHROME;
  if (process.platform === 'win32' && env.PROGRAMFILES) {
    return path.join(env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe');
  }
  return '';
}

export function loadPlaywrightFromTypora(typoraRoot) {
  const req = createRequire(path.join(typoraRoot, 'package.json'));
  const resolved = req.resolve('playwright');
  const mod = req('playwright');
  return { chromium: mod.chromium, playwrightResolvedFrom: resolved, typoraNodeModules: path.join(typoraRoot, 'node_modules') };
}

export function parseCli(argv) {
  const out = {
    mode: 'formal',
    jsonOut: '',
    buildOut: '',
    typoraRoot: '',
    gamesRoot: '',
    chromePath: defaultChromeExecutable(),
    token: '',
    lockPid: 0,
    chromeLockPath: '',
    coldPairs: 8,
    steadyPairs: 8,
    steadyCycles: 2,
    tracePairs: 2,
    seed: 1592594996,
    holdAfterSettleMs: 120,
    skipTraceDiagnostic: false,
    reuseBuild: false,
    expectedBuildJsonPath: '',
  };
  let i = 2;
  const needValue = (flag) => {
    if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('--')) {
      throw new Error(`参数 ${flag} 需要一个值`);
    }
    i += 1;
    return argv[i];
  };
  const needNumber = (flag) => {
    const raw = needValue(flag);
    const v = Number(raw);
    if (!Number.isFinite(v)) throw new Error(`参数 ${flag} 必须是有限数字，收到 ${raw}`);
    return v;
  };
  for (; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--smoke') out.mode = 'smoke';
    else if (a === '--reuse-build') out.reuseBuild = true;
    else if (a === '--expected-build-json') out.expectedBuildJsonPath = needValue(a);
    else if (a === '--formal') out.mode = 'formal';
    else if (a === '--json-out') out.jsonOut = needValue(a);
    else if (a === '--build-out') out.buildOut = needValue(a);
    else if (a === '--typora-root') out.typoraRoot = needValue(a);
    else if (a === '--games-root') out.gamesRoot = needValue(a);
    else if (a === '--chrome') out.chromePath = needValue(a);
    else if (a === '--token') out.token = needValue(a);
    else if (a === '--lock-pid') out.lockPid = needNumber(a);
    else if (a === '--chrome-lock-path') out.chromeLockPath = needValue(a);
    else if (a === '--cold-pairs') out.coldPairs = needNumber(a);
    else if (a === '--steady-pairs') out.steadyPairs = needNumber(a);
    else if (a === '--steady-cycles') out.steadyCycles = needNumber(a);
    else if (a === '--trace-pairs') out.tracePairs = needNumber(a);
    else if (a === '--seed') out.seed = needNumber(a);
    else if (a === '--skip-trace-diagnostic') out.skipTraceDiagnostic = true;
    else throw new Error(`未知参数: ${a}`);
  }
  return out;
}

export function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

async function clickNavAndWait(page, blockKey, mode) {
  const preInfo = await page.evaluate((b) => globalThis.__m34Hooks.prepareClickTarget(b), blockKey);
  if (preInfo.targetVisibleBefore) return { alreadyVisible: true, preInfo, result: null };
  await page.evaluate(
    (arg) => globalThis.__m34Hooks.armClickWindow(arg.blockKey, arg.preInfo, { mode: arg.mode, capMs: 2400, minFramesForPeak: 2, postSettleHoldMs: 60 }),
    { blockKey, preInfo, mode },
  );
  await page.mouse.click(preInfo.x, preInfo.y, { delay: 0 });
  await page.waitForFunction(() => globalThis.__m34Hooks.isWindowDone(), null, { timeout: 10000 });
  const result = await page.evaluate(() => globalThis.__m34Hooks.collectWindowResult());
  return { alreadyVisible: false, preInfo, result };
}

async function measureOneClick(page, block, mode, holdAfterSettleMs, prePageLoad, tagPrefix) {
  const spec = BLOCK_SPECS_LOCAL[block];
  const preInfo = await page.evaluate((b) => globalThis.__m34Hooks.prepareClickTarget(b), block);
  if (preInfo.targetVisibleBefore) {
    throw new Error(`点击前目标屏已可见，不能作为切屏样本 (${block}, ${spec.targetSel})`);
  }
  await page.evaluate(
    (arg) => globalThis.__m34Hooks.armClickWindow(arg.block, arg.preInfo, { mode: arg.mode, capFrames: arg.capFrames, capMs: arg.capMs, minFramesForPeak: 6, postSettleHoldMs: arg.holdAfterSettleMs }),
    { block, preInfo, mode, capFrames: block.includes('battle') ? 70 : 60, capMs: block.includes('battle') ? 3000 : 2400, holdAfterSettleMs },
  );
  await page.mouse.click(preInfo.x, preInfo.y, { delay: 0 });
  await page.waitForFunction(() => globalThis.__m34Hooks.isWindowDone(), null, { timeout: spec.targetSel === '#screen-battle' ? 9000 : 7500 });
  const result = await page.evaluate(() => globalThis.__m34Hooks.collectWindowResult());
  const readbackAfter = await page.evaluate(() => globalThis.__m34Hooks.getPageReadback());
  return {
    sampleId: `${tagPrefix || mode}-${block}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    block,
    mode,
    clickSel: result.clickSel || spec.clickSel,
    targetSel: result.targetSel || spec.targetSel,
    clickPoint: { x: preInfo.x, y: preInfo.y },
    syncMs: result.syncMs,
    syncFallbackToPointerUp: result.syncFallbackToPointerUp,
    pointerUpSyncMs: result.pointerUpSyncMs,
    rowT: result.rowT,
    wallToSettled: result.wallToSettled,
    wallToSettledBeforeGlFinish: result.wallToSettledBeforeGlFinish,
    settled: result.settled,
    cappedOut: result.cappedOut,
    assertOk: result.assertOk,
    targetVisibleEnd: result.targetVisibleEnd,
    boxDeltaMax: result.boxDeltaMax,
    frameCount: result.rows.length,
    peak: result.peak,
    peakTraceSum: result.peakTraceSum,
    rafInterval: result.rafInterval,
    t0Source: result.t0Source,
    clickDispatchT0MinusPointerUpStartMs: result.clickDispatchT0MinusPointerUpStartMs,
    traceOnInPage: result.traceOnInPage,
    readbackAfter: {
      screens: readbackAfter.screens,
      canvasWidth: readbackAfter.canvasWidth,
      canvasHeight: readbackAfter.canvasHeight,
      devicePixelRatio: readbackAfter.devicePixelRatio,
      gpuVendor: readbackAfter.gpuVendor,
      gpuRenderer: readbackAfter.gpuRenderer,
      traceFlagTruthy: readbackAfter.traceFlagTruthy,
      handChildCount: readbackAfter.handChildCount,
      deckSlotChildCount: readbackAfter.deckSlotChildCount,
    },
    loadPct: prePageLoad?.loadAvg ?? null,
    framesDigest: result.rows.slice(0, 16).map((r) => [r.t, r.frameMs, r.layoutMs, r.paintMs, r.collectMs, r.drawMs, r.layoutsDelta, r.runBuilds, r.visible ? 1 : 0]),
  };
}

async function quitToTitle(page, mode) {
  await clickNavAndWait(page, 'pause', mode);
  await page.waitForTimeout(150);
  await clickNavAndWait(page, 'quitToTitle', mode);
  await page.waitForFunction(
    () => globalThis.__m34Hooks.readNavVisible('#screen-title'),
    null,
    { timeout: 10000 },
  );
}

export async function runBenchmark(options) {
  const log = options.log || ((s) => process.stdout.write(`${s}\n`));
  const typoraRoot = options.typoraRoot || resolveTyporaRoot({ cliArg: options.typoraRootCli });
  const gamesRoot = options.gamesRoot || resolveGamesRoot({ cliArg: options.gamesRootCli });
  const manifest = loadBaselineManifest();
  const baselineCheckBefore = checkTyporaBaselineIntegrity(typoraRoot, manifest);
  if (!baselineCheckBefore.ok) throw new Error(`锁定基线完整性检查失败: ${JSON.stringify(baselineCheckBefore)}`);
  const gameHead = execFileSync('git', ['-C', path.join(gamesRoot, 'clash-royale'), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const gameStatusClean = execFileSync('git', ['-C', path.join(gamesRoot, 'clash-royale'), 'status', '--porcelain'], { encoding: 'utf8' }).trim() === '';

  const buildOut = options.buildOut;
  if (!buildOut) throw new Error('必须指定 buildOut（指向 worktree 内 audit/out/... 或系统临时目录）');
  let expectedBuild = null;
  if (options.expectedBuildJsonPath && fs.existsSync(options.expectedBuildJsonPath)) {
    expectedBuild = JSON.parse(fs.readFileSync(options.expectedBuildJsonPath, 'utf8'));
  }
  const buildInfo = options.reuseBuild
    ? verifyPrebuiltClashRoyaleBaseline({ typoraRoot, gamesRoot, outDir: buildOut, viewport: '390x844', expectedBuild })
    : buildClashRoyaleBaseline({ typoraRoot, gamesRoot, outDir: buildOut, viewport: '390x844' });
  if (!buildInfo.sha256VerificationPass) {
    throw new Error(`构建新鲜度或标记校验失败: ${JSON.stringify({ freshMtimePass: buildInfo.freshMtimePass, markerPass: buildInfo.markerPass, bootUsesBundle: buildInfo.bootUsesBundle })}`);
  }

  const { chromium, playwrightResolvedFrom } = loadPlaywrightFromTypora(typoraRoot);
  const snapshotMap = createMemorySnapshotFromDir(buildInfo.outDir);
  const server = await startSnapshotServer(snapshotMap, {
    '/favicon.ico': { body: Buffer.alloc(0), contentType: 'image/x-icon' },
  });
  // /favicon.ico 空 body 在 startSnapshotServer 中会被 if (!body) 拒绝（Buffer.alloc(0) 为 truthy，但长度 0，安全返回 200）

  let browser = null;
  let rootPid = null;
  const knownPids = new Set();
  const foreignCounter = options.teamDir && options.token && options.mode === 'formal' ? makeForeignCounter({
    rootPidRef: () => rootPid,
    knownPidsRef: () => [...knownPids],
  }) : null;

  const refreshPids = async () => {
    if (!browser) return;
    try {
      const cdp = await browser.newBrowserCDPSession();
      const info = await cdp.send('SystemInfo.getProcessInfo');
      const list = info?.processInfo || [];
      knownPids.clear();
      for (const p of list) if (p?.id) knownPids.add(p.id);
      const b = list.find((p) => p.type === 'browser');
      if (b?.id) rootPid = b.id;
    } catch { /* ignore */ }
  };

  const outResult = {
    schemaVersion: 1,
    mission: 'M34',
    mode: options.mode || 'bare',
    label: options.label || 'c8b2f04-four-blocks',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    seed: options.seed ?? 1592594996,
    seedSource: '1592594996（audit 06 §2.1 统一默认 seed；LCG 1664525/1013904223，与历史 phase1 默认 seed 一致）',
    viewport: { width: 390, height: 844 },
    dpr: 1,
    gameCommit: gameHead,
    gameGitStatusClean: gameStatusClean,
    playwrightResolvedFrom,
    baselineIntegrityBefore: baselineCheckBefore,
    build: buildInfo,
    environment: {},
    bare: null,
    traceDiagnostic: null,
    loadSamples: [],
    fatalError: null,
  };

  const liveContexts = new Set();
  let maxConcurrentContexts = 0;
  let contextLeakMax = 0;
  const openCountNow = () => (browser ? browser.contexts().length : 0);

  const newTrackedContext = async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
    liveContexts.add(ctx);
    maxConcurrentContexts = Math.max(maxConcurrentContexts, openCountNow());
    return ctx;
  };
  const closeTrackedContext = async (ctx) => {
    if (!ctx) return;
    try { await ctx.close(); } catch { /* ignore */ }
    liveContexts.delete(ctx);
    contextLeakMax = Math.max(contextLeakMax, liveContexts.size);
  };

  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: options.chromePath || defaultChromeExecutable() || undefined,
      args: [
        `--m34-baseline-token=${options.token || 'smoke'}`,
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
      ],
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });
    outResult.environment.chromeVersion = browser.version();
    outResult.environment.chromeExecutable = options.chromePath || defaultChromeExecutable() || '';
    outResult.environment.host = {
      platform: process.platform,
      release: process.version,
      node: process.version,
      arch: process.arch,
      cpuModel: (await import('node:os')).cpus()[0]?.model || 'unknown',
      cpuCount: (await import('node:os')).cpus().length,
      totalMemGB: +((await import('node:os')).totalmem() / 2 ** 30).toFixed(2),
    };
    await refreshPids();

    const bareRecords = [];
    const barePageErrors = [];
    const bareConsoleErrors = [];
    const bareBadResponses = [];
    let lockMissingDuringRunCount = 0;
    let lockChecksCount = 0;
    const checkLock = (tag) => {
      if (options.mode !== 'formal') return true;
      lockChecksCount += 1;
      const ok = checkLockOwnershipAtPath(options.chromeLockPath, { pid: options.lockPid, token: options.token });
      if (!ok) lockMissingDuringRunCount += 1;
      return ok;
    };
    checkLock('runner-first-check');

    const openReadyPage = async (tag, pageMode) => {
      checkLock(`open-${tag}`);
      const ctx = await newTrackedContext();
      const page = await ctx.newPage();
      page.on('pageerror', (err) => {
        barePageErrors.push({ tag, message: String(err && err.message || err) });
        log(`[pageerror:${tag}] ${String(err && err.message || err).slice(0, 400)}`);
      });
      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          bareConsoleErrors.push({ tag, text: String(msg.text()).slice(0, 300) });
          log(`[console.error:${tag}] ${String(msg.text()).slice(0, 300)}`);
        }
      });
      page.on('response', (r) => {
        if (r.status() >= 400) {
          bareBadResponses.push({ tag, url: r.url(), status: r.status() });
          log(`[http:${r.status()}:${tag}] ${r.url()}`);
        }
      });
      await page.addInitScript(installM34Hooks, { mode: pageMode, seed: outResult.seed });
      await page.goto(server.origin + '/', { waitUntil: 'load', timeout: 120000 });
      try {
        await page.waitForFunction(() => globalThis.__typora && globalThis.__typora.lastFrame, null, { timeout: 90000 });
      } catch (err) {
        log(`[openReadyPage] 等待 __typora.lastFrame 超时 (${tag})，pageErrors=${JSON.stringify(barePageErrors.slice(-5))} badResponses=${JSON.stringify(bareBadResponses.slice(-10))} consoleErr=${JSON.stringify(bareConsoleErrors.slice(-8))}`);
        throw err;
      }
      await page.waitForFunction(() => {
        const doc = globalThis.__typora && globalThis.__typora.dom && globalThis.__typora.dom.window.document;
        if (!doc) return false;
        const t = doc.querySelector('#screen-title');
        const l = doc.querySelector('#loading');
        return !!(t && !t.hidden && (!l || l.hidden));
      }, null, { timeout: 120000 });
      await page.waitForTimeout(1200);
      return { ctx, page, tag };
    };

    const closePageCtx = async (h) => {
      if (h?.ctx) await closeTrackedContext(h.ctx);
    };

    const coldPerArm = options.coldPairs ?? 8;
    const steadyPairs = options.steadyPairs ?? 8;
    const steadyCycles = options.steadyCycles ?? 2;

    const coldOrder = abbaSequence(coldPerArm * 2);
    const coldIdx = { A: 0, B: 0 };
    for (let step = 0; step < coldOrder.length; step += 1) {
      const letter = coldOrder[step];
      const pairIndex = coldIdx[letter]++;
      const ls = await sampleLoadAverage({ label: `cold-step${step}-${letter}`, seconds: 2 });
      outResult.loadSamples.push({ tag: ls.label, loadAvg: ls.loadAvg, loadMaxSubwindow: ls.loadMaxSubwindow });
      const h = await openReadyPage(`cold-step${step}-${letter}`, 'bare');
      try {
        const cd = await measureOneClick(h.page, 'cold-deck', 'bare', options.holdAfterSettleMs ?? 120, ls, 'bare');
        cd.pairLabel = letter;
        cd.pairIndex = pairIndex;
        cd.seqIndex = step;
        bareRecords.push(cd);
        if (foreignCounter) foreignCounter.check(`cold-deck-${step}-${letter}`);
        log(`[bare] cold-deck ${step + 1}/${coldOrder.length} (${letter}#${pairIndex}) frameMs=${cd.peak?.frameMs} syncMs=${cd.syncMs} rowT=${cd.rowT} wall=${cd.wallToSettled} ok=${cd.assertOk} load=${ls.loadAvg}%`);

        await h.page.waitForTimeout(1200);

        const cb = await measureOneClick(h.page, 'cold-battle', 'bare', options.holdAfterSettleMs ?? 120, ls, 'bare');
        cb.pairLabel = letter;
        cb.pairIndex = pairIndex;
        cb.seqIndex = step;
        bareRecords.push(cb);
        if (foreignCounter) foreignCounter.check(`cold-battle-${step}-${letter}`);
        log(`[bare] cold-battle ${step + 1}/${coldOrder.length} (${letter}#${pairIndex}) frameMs=${cb.peak?.frameMs} syncMs=${cb.syncMs} rowT=${cb.rowT} wall=${cb.wallToSettled} ok=${cb.assertOk}`);
      } finally {
        await closePageCtx(h);
      }
      checkLock(`after-cold-step-${step}`);
    }

    for (let p = 0; p < steadyPairs; p += 1) {
      const letterOrder = (p % 4 === 0 || p % 4 === 3) ? ['A', 'B'] : ['B', 'A'];
      for (const letter of letterOrder) {
        const ls = await sampleLoadAverage({ label: `steady-p${p}-${letter}`, seconds: 2 });
        outResult.loadSamples.push({ tag: ls.label, loadAvg: ls.loadAvg, loadMaxSubwindow: ls.loadMaxSubwindow });
        const h = await openReadyPage(`steady-p${p}-${letter}`, 'bare');
        try {
          await clickNavAndWait(h.page, 'cold-deck', 'bare');
          await h.page.waitForTimeout(1000);
          await clickNavAndWait(h.page, 'cold-battle', 'bare');
          await h.page.waitForTimeout(1000);
          await quitToTitle(h.page, 'bare');
          await h.page.waitForTimeout(700);
          for (let c = 0; c < steadyCycles; c += 1) {
            const wd = await measureOneClick(h.page, 'steady-deck', 'bare', options.holdAfterSettleMs ?? 120, ls, 'bare');
            wd.pairLabel = letter;
            wd.pairIndex = p * steadyCycles + c;
            wd.cycle = c;
            bareRecords.push(wd);
            log(`[bare] steady-deck p${p + 1}-${letter} c${c} frameMs=${wd.peak?.frameMs} syncMs=${wd.syncMs} rowT=${wd.rowT} wall=${wd.wallToSettled} ok=${wd.assertOk}`);
            await h.page.waitForTimeout(1000);
            const wb = await measureOneClick(h.page, 'steady-battle', 'bare', options.holdAfterSettleMs ?? 120, ls, 'bare');
            wb.pairLabel = letter;
            wb.pairIndex = p * steadyCycles + c;
            wb.cycle = c;
            bareRecords.push(wb);
            log(`[bare] steady-battle p${p + 1}-${letter} c${c} frameMs=${wb.peak?.frameMs} syncMs=${wb.syncMs} rowT=${wb.rowT} wall=${wb.wallToSettled} ok=${wb.assertOk}`);
            await h.page.waitForTimeout(800);
            if (c < steadyCycles - 1) {
              await quitToTitle(h.page, 'bare');
              await h.page.waitForTimeout(700);
            }
          }
          if (foreignCounter) foreignCounter.check(`steady-p${p}-${letter}`);
        } finally {
          await closePageCtx(h);
        }
      }
      checkLock(`after-steady-pair-${p}`);
    }

      const bareAggregate = aggregateFourBlocks(bareRecords, { mode: 'bare', label: 'c8b2f04-bare-uninstrumented' });
    const bareValidation = validateFourBlockAggregate(bareAggregate, { checkMinimums: options.mode === 'formal' });

    let traceDiag = null;
    if (!options.skipTraceDiagnostic) {
      const traceRecords = [];
      const tracePairs = options.tracePairs ?? 2;
      for (let p = 0; p < tracePairs; p += 1) {
        const errsBefore = barePageErrors.length;
        const h = await openReadyPage(`trace-diag-${p}`, 'trace');
        try {
          const cd = await measureOneClick(h.page, 'cold-deck', 'trace', options.holdAfterSettleMs ?? 120, null, 'trace');
          traceRecords.push({ ...cd, pairIndex: p, pairLabel: 'TRACE_DIAG' });
          await h.page.waitForTimeout(1000);
          const cb = await measureOneClick(h.page, 'cold-battle', 'trace', options.holdAfterSettleMs ?? 120, null, 'trace');
          traceRecords.push({ ...cb, pairIndex: p, pairLabel: 'TRACE_DIAG' });
          await h.page.waitForTimeout(1000);
          await quitToTitle(h.page, 'trace');
          await h.page.waitForTimeout(700);
          const wd = await measureOneClick(h.page, 'steady-deck', 'trace', options.holdAfterSettleMs ?? 120, null, 'trace');
          traceRecords.push({ ...wd, pairIndex: p, pairLabel: 'TRACE_DIAG' });
          await h.page.waitForTimeout(1000);
          const wb = await measureOneClick(h.page, 'steady-battle', 'trace', options.holdAfterSettleMs ?? 120, null, 'trace');
          traceRecords.push({ ...wb, pairIndex: p, pairLabel: 'TRACE_DIAG' });
          log(`[trace-diagnostic] pair ${p + 1}/${tracePairs} 完成 frameMs=${[cd, cb, wd, wb].map((x) => x.peak?.frameMs).join('/')} K=${[cd, cb, wd, wb].map((x) => x.peakTraceSum?.kernelMs).join('/')}`);
        } finally {
          traceDiag ??= { records: traceRecords, pageErrors: [] };
          traceDiag.pageErrors.push(...barePageErrors.slice(errsBefore));
          await closePageCtx(h);
        }
      }
      const tAgg = aggregateFourBlocks(traceRecords, { mode: 'trace', label: 'trace-diagnostic-instrumented' });
      tAgg.diagnosticNotice = '插桩诊断（__typoraLayoutTrace=[] 开启，走 kernelDetail 分支，含 prepMs/kernelMs/wasmMs/applyMs）：仅作结构与 Lp-K-C-D 参考，绝不与裸跑 frameMs 混算，也不作为口径 A 裁决数字。';
      traceDiag = { records: traceRecords, summary: tAgg, pageErrors: traceDiag.pageErrors };
    }

    for (const ctx of [...liveContexts]) await closeTrackedContext(ctx);
    await browser.close();
    browser = null;

    const maxLoadPctObserved = outResult.loadSamples.length
      ? Math.max(...outResult.loadSamples.map((x) => (typeof x.loadAvg === 'number' ? x.loadAvg : 0)))
      : null;
    const pageErrorsTotal = barePageErrors.length;
    outResult.environment.gpuVendor = bareRecords[0]?.readbackAfter?.gpuVendor || null;
    outResult.environment.gpuRenderer = bareRecords[0]?.readbackAfter?.gpuRenderer || null;
    const functionalChecks = {
      pageErrorsTotal,
      barePageErrors: barePageErrors.slice(0, 20),
      bareConsoleErrorsCount: bareConsoleErrors.length,
      bareConsoleErrorsSample: bareConsoleErrors.slice(0, 10),
      badResponsesCount: bareBadResponses.length,
      badResponsesSample: bareBadResponses.slice(0, 10),
      bareValidation,
      allBlocksSampled: FOUR_BLOCKS.every((b) => bareAggregate.blocks[b].sampleCount > 0),
      allKeptSamplesSettled: bareRecords.filter((r) => r.assertOk && r.targetVisibleEnd).every((r) => r.settled === true),
      contextsOpenAtEnd: openCountNow(),
      openContextsAfterClose: openCountNow(),
      contextLeakMax,
      maxConcurrentContexts,
      singleContextAtATimeVerified: maxConcurrentContexts <= 1,
    };
    const baselineCheckAfter = checkTyporaBaselineIntegrity(typoraRoot, manifest);
    outResult.bare = {
      ...bareAggregate,
      records: bareRecords,
      contextLeakMax,
      openContextsAtEnd: functionalChecks.contextsOpenAtEnd,
      openContextsAfterClose: functionalChecks.openContextsAfterClose,
      contextTrackingValid: true,
      lockMissingDuringRunCount,
      lockChecksCount,
      pageErrorsTotal,
      functionalPass: pageErrorsTotal === 0 && bareValidation.ok && functionalChecks.allKeptSamplesSettled,
      functionalChecks,
      baselineIntegrityAfter: baselineCheckAfter,
    };
    outResult.traceDiagnostic = traceDiag;
    outResult.loadMetrics = {
      maxLoadPctObserved,
      loadSampleCount: outResult.loadSamples.length,
      allLoadsOk: maxLoadPctObserved !== null ? maxLoadPctObserved < 60 : true,
    };
    if (foreignCounter) {
      const fsSummary = foreignCounter.summary();
      outResult.foreignSummary = fsSummary;
      outResult.foreignChromeMax = fsSummary.foreignChromeMax;
      outResult.foreignAccountingConsistent = fsSummary.foreignAccountingConsistent;
    }
    outResult.finishedAt = new Date().toISOString();
    return outResult;
  } catch (e) {
    outResult.fatalError = String(e && e.stack || e);
    outResult.finishedAt = new Date().toISOString();
    outResult.partialBareErrors = [];
    throw Object.assign(e, { partialResult: outResult });
  } finally {
    for (const ctx of [...liveContexts]) {
      try { await ctx.close(); } catch { /* ignore */ }
      liveContexts.delete(ctx);
    }
    if (browser) {
      try { await browser.close(); } catch { /* ignore */ }
    }
    try { await server.close(); } catch { /* ignore */ }
  }
}

export async function main(argv = process.argv) {
  const cli = parseCli(argv);
  try {
    const result = await runBenchmark({
      mode: cli.mode,
      typoraRoot: cli.typoraRoot || undefined,
      gamesRoot: cli.gamesRoot || undefined,
      buildOut: cli.buildOut,
      chromePath: cli.chromePath,
      token: cli.token,
      lockPid: cli.lockPid,
      chromeLockPath: cli.chromeLockPath,
      teamDir: cli.chromeLockPath ? path.dirname(cli.chromeLockPath) : '',
      coldPairs: cli.coldPairs,
      steadyPairs: cli.steadyPairs,
      steadyCycles: cli.steadyCycles,
      tracePairs: cli.tracePairs,
      seed: cli.seed,
      holdAfterSettleMs: cli.holdAfterSettleMs,
      skipTraceDiagnostic: cli.skipTraceDiagnostic,
      reuseBuild: cli.reuseBuild,
      expectedBuildJsonPath: cli.expectedBuildJsonPath,
    });
    if (cli.jsonOut) writeJsonAtomic(cli.jsonOut, result);
    else writeJsonAtomic(path.resolve('audit/out/baseline-build/runner-result-latest.json'), result);
    return result;
  } catch (e) {
    if (cli.jsonOut && e.partialResult) writeJsonAtomic(cli.jsonOut, e.partialResult);
    throw e;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().then(
    (r) => { process.exitCode = (r?.fatalError || r?.bare?.functionalPass === false) ? 1 : 0; },
    (e) => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exitCode = 1; },
  );
}
