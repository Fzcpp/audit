import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  drainForExclusiveLock,
  createLockObject,
  releaseLockObject,
  checkLockOwnershipAtPath,
  getChromeProcessCount,
  listActiveSlots,
  sleepMs,
} from './os-tools.mjs';
import { runKernelStepProbe, runCpuLoopProbeInFreshProcess, isKernelProbeResult, classifyPreLockProbeResult } from './probe.mjs';
import {
  PROBE_METHOD_SEGMENTED_V2,
  KERNEL_PROBE_V2_METHOD,
  CPU_PROBE_V2_METHOD,
  normalizeProbeMethod,
} from './probe-sampling.mjs';
import { evaluateWindowValid, resolveWindowPolicy } from './lock-lib.mjs';
import { resolveTyporaRoot, resolveGamesRoot, checkTyporaBaselineIntegrity, loadBaselineManifest, getMainCheckoutRoot } from './paths.mjs';
import { buildClashRoyaleBaseline } from './build-and-serve.mjs';
import { writeJsonAtomic } from './runner.mjs';
import {
  extractCustomRunnerWindowFields,
  validateOuterMetaAgainstM1Schema,
} from './m1-runner-hook.mjs';

export const PROTOCOL_POLICY = Object.freeze({
  drainTimeoutMs: 20 * 60 * 1000,
  drainIntervalMs: 15000,
  drainConfirmRounds: 2,
  drainConfirmGapMs: 5000,
  postChromeDrainMaxMs: 15000,
  preLockProbeMaxAttempts: 3,
  preLockProbeMaxDeviationPct: 25,
  postProbeRunsFixed: 1,
  probeRatioMin: 0.75,
  probeRatioMax: 1.25,
  driftRatioMin: 0.75,
  driftRatioMax: 1.25,
  maxLoadPct: 60,
  probeMethod: PROBE_METHOD_SEGMENTED_V2,
  probeMethodFrozenRules: KERNEL_PROBE_V2_METHOD,
  cpuProbeMethodFrozenRules: CPU_PROBE_V2_METHOD,
  minSampleCounts: Object.freeze({ 'cold-deck': 8, 'cold-battle': 8, 'steady-deck': 16, 'steady-battle': 16 }),
});

function defaultChromeExecutable(env = process.env) {
  if (env.CHROME) return env.CHROME;
  if (process.platform === 'win32' && env.PROGRAMFILES) {
    return path.join(env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe');
  }
  return '';
}

export function parseWrapperArgs(argv) {
  const out = {
    runTag: 'attempt-1',
    workDir: '',
    resultOut: '',
    outerMetaOut: '',
    typoraRoot: '',
    gamesRoot: '',
    chromePath: defaultChromeExecutable(),
    drainTimeoutSec: 1200,
    coldPairs: 8,
    steadyPairs: 8,
    steadyCycles: 2,
    tracePairs: 2,
    seed: 1592594996,
    skipTraceDiagnostic: false,
    skipBuild: false,
    probeMethod: PROBE_METHOD_SEGMENTED_V2,
    runnerScript: '',
    runnerArgs: [],
    sampleCountsJson: '',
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
    if (a === '--run-tag') out.runTag = needValue(a);
    else if (a === '--work-dir') out.workDir = needValue(a);
    else if (a === '--result-out') out.resultOut = needValue(a);
    else if (a === '--outer-meta-out') out.outerMetaOut = needValue(a);
    else if (a === '--typora-root') out.typoraRoot = needValue(a);
    else if (a === '--games-root') out.gamesRoot = needValue(a);
    else if (a === '--chrome') out.chromePath = needValue(a);
    else if (a === '--drain-timeout-sec') out.drainTimeoutSec = needNumber(a);
    else if (a === '--cold-pairs') out.coldPairs = needNumber(a);
    else if (a === '--steady-pairs') out.steadyPairs = needNumber(a);
    else if (a === '--steady-cycles') out.steadyCycles = needNumber(a);
    else if (a === '--trace-pairs') out.tracePairs = needNumber(a);
    else if (a === '--seed') out.seed = needNumber(a);
    else if (a === '--skip-trace-diagnostic') out.skipTraceDiagnostic = true;
    else if (a === '--skip-build') out.skipBuild = true;
    else if (a === '--probe-method') out.probeMethod = normalizeProbeMethod(needValue(a));
    else if (a === '--runner-script') out.runnerScript = needValue(a);
    else if (a === '--runner-args') {
      if (i + 1 >= argv.length) throw new Error(`参数 --runner-args 需要一个值`);
      i += 1;
      out.runnerArgs.push(String(argv[i]));
    } else if (a === '--runner-args-json') {
      const raw = needValue(a);
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (e) {
        throw new Error(`参数 --runner-args-json 必须是 JSON 字符串数组: ${String(e && e.message || e)}`);
      }
      if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === 'string')) {
        throw new Error('参数 --runner-args-json 必须是 JSON 字符串数组');
      }
      out.runnerArgs.push(...parsed);
    } else if (a === '--sample-counts-json') out.sampleCountsJson = needValue(a);
    else throw new Error(`未知 wrapper 参数: ${a}`);
  }
  if (!out.runnerScript && (out.runnerArgs.length > 0 || out.sampleCountsJson)) {
    throw new Error('--runner-args / --runner-args-json / --sample-counts-json 只能与 --runner-script 一起使用（默认 clash-royale 四块基线语义保持不变）');
  }
  return out;
}

function runNodeChild(args, { env = process.env, logFile = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const logFd = logFile ? fs.openSync(logFile, 'a') : null;
    const writeLog = (chunk, toStdout) => {
      if (logFd !== null) {
        try { fs.writeSync(logFd, chunk); } catch { /* ignore */ }
      }
      if (toStdout) process.stdout.write(chunk);
    };
    child.stdout.on('data', (d) => writeLog(d, true));
    child.stderr.on('data', (d) => writeLog(d, true));
    child.on('error', (err) => {
      writeLog(Buffer.from(`\n[wrapper] spawn error: ${err.message}\n`), true);
      if (logFd !== null) { try { fs.closeSync(logFd); } catch { /* ignore */ } }
      resolve({ exitCode: 127, signal: null, error: String(err.message || err) });
    });
    child.on('close', (code, signal) => {
      if (logFd !== null) { try { fs.closeSync(logFd); } catch { /* ignore */ } }
      resolve({ exitCode: typeof code === 'number' ? code : 1, signal, error: null });
    });
  });
}

async function runPostChromeDrain(teamDir, maxWaitMs) {
  const start = Date.now();
  let count = getChromeProcessCount();
  while (count !== 0 && Date.now() - start < maxWaitMs) {
    await sleepMs(500);
    count = getChromeProcessCount();
  }
  return { postChromeCount: count, postChromeDrainWaitMs: Date.now() - start };
}

export function summarizeOuterMeta(outerMeta) {
  return {
    runTag: outerMeta.runTag,
    windowValid: outerMeta.windowValid,
    failedChecks: outerMeta.windowValidFailedChecks,
    drainTimedOut: outerMeta.drainTimedOut,
    waitForQuietSec: outerMeta.waitForQuietSec,
    slotsBeforeLock: outerMeta.slotsBeforeLock,
    preSlotsBeforeLock: outerMeta.preSlotsBeforeLock,
    postSlotsBeforeRelease: outerMeta.postSlotsBeforeRelease,
    preChromeCount: outerMeta.preChromeCount,
    postChromeCount: outerMeta.postChromeCount,
    foreignChromeMax: outerMeta.foreignChromeMax,
    lockCreatedByWrapper: outerMeta.lockCreatedByWrapper,
    lockHeldThroughout: outerMeta.lockHeldThroughout,
    lockReleased: outerMeta.lockReleased,
    lockExistsAfterRelease: outerMeta.lockExistsAfterRelease,
    scriptExitCode: outerMeta.scriptExitCode,
    pageErrorsTotal: outerMeta.pageErrorsTotal,
    probesPass: outerMeta.probesPass,
    inLockPostDriftRatio: outerMeta.inLockPostDriftRatio,
    outerPostDriftRatio: outerMeta.outerPostDriftRatio,
    postDriftRatio: outerMeta.postDriftRatio ?? outerMeta.inLockPostDriftRatio ?? null,
  };
}

export function runKernelProbeForWindow({ label, thresholdPct, method = PROTOCOL_POLICY.probeMethod, typoraRoot, ...rest }) {
  return runKernelStepProbe({ label, thresholdPct, method, typoraRoot, ...rest });
}

export const OUTER_CPU_PROBE_FAILURE_EXIT_CODE = 94;
export const OUTER_CPU_PROBE_ISOLATION = 'fresh-node-child-process';

export function createFailedOuterCpuProbe({ label, method = PROTOCOL_POLICY.probeMethod, error, exitCode = null, signal = null, timedOut = false } = {}) {
  return {
    mode: 'node-cpu-probe-child-failed',
    method: normalizeProbeMethod(method),
    label: String(label || 'outer-cpu-probe'),
    ts: new Date().toISOString(),
    primaryMs: null,
    primaryUs: null,
    maxDeviationPct: null,
    hostLoadPctDuringProbe: null,
    thresholdPct: CPU_PROBE_V2_METHOD.thresholdPct,
    pass: false,
    childProcessFailed: true,
    error: String(error || 'unknown cpu-probe-child failure'),
    childExitCode: exitCode ?? null,
    childSignal: signal ?? null,
    timedOut: timedOut === true,
  };
}

export function runOuterCpuProbe({ label, method = PROTOCOL_POLICY.probeMethod, ...options } = {}) {
  const normalizedMethod = normalizeProbeMethod(method);
  const res = runCpuLoopProbeInFreshProcess({ label, method: normalizedMethod, ...options });
  if (res.ok) {
    return {
      ok: true,
      probe: res.probe,
      error: null,
      exitCode: 0,
      signal: null,
      timedOut: false,
      childPid: res.childPid ?? null,
      isolation: OUTER_CPU_PROBE_ISOLATION,
    };
  }
  return {
    ok: false,
    probe: createFailedOuterCpuProbe({
      label,
      method: normalizedMethod,
      error: res.error,
      exitCode: res.exitCode,
      signal: res.signal,
      timedOut: res.timedOut,
    }),
    error: res.error,
    exitCode: res.exitCode ?? null,
    signal: res.signal ?? null,
    timedOut: res.timedOut === true,
    childPid: res.childPid ?? null,
    isolation: OUTER_CPU_PROBE_ISOLATION,
  };
}

export function computeOuterPostDriftRatio({ outerPreProbe, outerPostProbe } = {}) {
  const pre = outerPreProbe && outerPreProbe.ok === true ? outerPreProbe.probe : null;
  const post = outerPostProbe && outerPostProbe.ok === true ? outerPostProbe.probe : null;
  const preMs = pre && typeof pre.primaryMs === 'number' && Number.isFinite(pre.primaryMs) && pre.primaryMs > 0 ? pre.primaryMs : null;
  const postMs = post && typeof post.primaryMs === 'number' && Number.isFinite(post.primaryMs) && post.primaryMs > 0 ? post.primaryMs : null;
  if (preMs === null || postMs === null) return null;
  return +(postMs / preMs).toFixed(4);
}

export function composePostDriftRatio(inLockPostDriftRatio, outerPostDriftRatio) {
  const d1 = typeof inLockPostDriftRatio === 'number' && Number.isFinite(inLockPostDriftRatio) ? inLockPostDriftRatio : null;
  const d2 = typeof outerPostDriftRatio === 'number' && Number.isFinite(outerPostDriftRatio) ? outerPostDriftRatio : null;
  if (d1 !== null && d2 !== null) return Math.abs(d1 - 1) >= Math.abs(d2 - 1) ? d1 : d2;
  return d1 !== null ? d1 : d2;
}

export function recordOuterCpuProbeFailure(outerMeta, { stage, result }) {
  const isPre = stage === 'outerPreCpu';
  const message = `outer ${isPre ? 'pre' : 'post'} CPU 探针（fresh 子进程）失败: ${result.error}`;
  outerMeta.outerCpuProbeFailure = {
    ...(outerMeta.outerCpuProbeFailure || {}),
    stage,
    error: result.error,
    exitCode: result.exitCode ?? null,
    signal: result.signal ?? null,
    timedOut: result.timedOut === true,
  };
  outerMeta.fatalError = outerMeta.fatalError ? `${outerMeta.fatalError}; ${message}` : message;
  if (!isPre && outerMeta.runnerScriptExitCode === undefined) {
    outerMeta.runnerScriptExitCode = outerMeta.scriptExitCode;
  }
  outerMeta.scriptExitCode = OUTER_CPU_PROBE_FAILURE_EXIT_CODE;
  return outerMeta;
}

export function applyOuterWindowVerdict(outerMeta, { policy = PROTOCOL_POLICY, method = PROTOCOL_POLICY.probeMethod } = {}) {
  const resolvedPolicy = resolveWindowPolicy(policy);
  const probes = outerMeta && outerMeta.probes && typeof outerMeta.probes === 'object' ? outerMeta.probes : {};
  const normalizeProbe = (p) => {
    if (!p || typeof p !== 'object') return p ?? null;
    const ratioValues = Array.isArray(p.ratioValues) && p.ratioValues.length > 0
      ? p.ratioValues
      : Object.values(p.ratios && typeof p.ratios === 'object' ? p.ratios : {});
    return { ...p, ratioValues };
  };
  const preWindow = normalizeProbe(probes.preWindow);
  const postWindow = normalizeProbe(probes.postWindow);
  const preLock = normalizeProbe(probes.preLock);
  outerMeta.probes = { ...probes, preWindow, postWindow, preLock };
  outerMeta.preLockProbeRequired = true;
  const ratioOk = (p) => Array.isArray(p?.ratioValues) && p.ratioValues.length > 0
    && p.ratioValues.every((r) => typeof r === 'number' && Number.isFinite(r));
  const preLockDevOk = !!preLock && typeof preLock.maxDeviationPct === 'number'
    && Number.isFinite(preLock.maxDeviationPct)
    && preLock.maxDeviationPct < resolvedPolicy.preLockProbeMaxDeviationPct;
  const probesPass = isKernelProbeResult(preWindow, method) && preWindow.pass === true && ratioOk(preWindow)
    && isKernelProbeResult(postWindow, method) && postWindow.pass === true && ratioOk(postWindow)
    && isKernelProbeResult(preLock, method) && preLock.pass !== false && ratioOk(preLock) && preLockDevOk;
  outerMeta.probesPass = probesPass;
  const evalMeta = {
    ...outerMeta,
    probes: { preWindow, postWindow, preLock },
    preLockProbeRequired: true,
    probesPass,
    contextTrackingValid: outerMeta.contextTrackingValid === true,
    functionalPass: outerMeta.functionalPass === true,
  };
  const verdict = evaluateWindowValid(evalMeta, policy);
  outerMeta.windowValid = verdict.windowValid;
  outerMeta.windowValidFailedChecks = verdict.failedChecks;
  outerMeta.windowValidChecks = verdict.checks;
  return verdict;
}

export const DEFAULT_WRAPPER_DEPS = Object.freeze({
  getMainCheckoutRoot: () => getMainCheckoutRoot(),
  resolveTyporaRoot: (args) => resolveTyporaRoot(args),
  resolveGamesRoot: (args) => resolveGamesRoot(args),
  loadBaselineManifest: () => loadBaselineManifest(),
  checkTyporaBaselineIntegrity: (root, manifest) => checkTyporaBaselineIntegrity(root, manifest),
  runKernelProbeForWindow: (args) => runKernelProbeForWindow(args),
  runOuterCpuProbe: (args) => runOuterCpuProbe(args),
  getChromeProcessCount: () => getChromeProcessCount(),
  listActiveSlots: (dir) => listActiveSlots(dir),
  drainForExclusiveLock: (args) => drainForExclusiveLock(args),
  runNodeChild: (args, opts) => runNodeChild(args, opts),
  runPostChromeDrain: (teamDir, maxWaitMs) => runPostChromeDrain(teamDir, maxWaitMs),
});

export async function runWrapper(options, deps = {}) {
  const cli = options;
  const D = { ...DEFAULT_WRAPPER_DEPS, ...(deps || {}) };
  const customRunnerScript = cli.runnerScript ? path.resolve(cli.runnerScript) : '';
  const runnerArgsList = Array.isArray(cli.runnerArgs) ? cli.runnerArgs.map((x) => String(x)) : [];
  if (!customRunnerScript && (runnerArgsList.length > 0 || cli.sampleCountsJson)) {
    throw new Error('--runner-args / --runner-args-json / --sample-counts-json 只能与 --runner-script 一起使用（默认 clash-royale 四块基线语义保持不变）');
  }
  if (customRunnerScript && (!fs.existsSync(customRunnerScript) || !fs.statSync(customRunnerScript).isFile())) {
    throw new Error(`--runner-script 不存在或不是文件: ${customRunnerScript}`);
  }
  const runnerKind = customRunnerScript ? 'custom-m1' : 'clash-royale-baseline';
  let sampleCountsSidecar = null;
  if (cli.sampleCountsJson) {
    const sidecarPath = path.resolve(cli.sampleCountsJson);
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
    } catch (e) {
      throw new Error(`--sample-counts-json 无法读取或不是合法 JSON: ${sidecarPath}: ${String(e && e.message || e)}`);
    }
    const container = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    const counts = container && container.sampleCounts && typeof container.sampleCounts === 'object' && !Array.isArray(container.sampleCounts)
      ? container.sampleCounts
      : container;
    if (!counts || typeof counts !== 'object' || Array.isArray(counts)) {
      throw new Error(`--sample-counts-json 必须为 JSON 对象（四块键或 M1 场景键）: ${sidecarPath}`);
    }
    sampleCountsSidecar = counts;
  }

  const mainRoot = D.getMainCheckoutRoot();
  const teamDir = path.join(mainRoot, '.team');
  const chromeLockPath = path.join(teamDir, 'chrome.lock');
  const workDir = path.resolve(cli.workDir);
  fs.mkdirSync(workDir, { recursive: true });
  const runnerLogFile = path.join(workDir, 'runner-console.log');
  const runnerJsonOut = path.join(workDir, 'runner-result.json');
  const outerMetaOut = path.resolve(cli.outerMetaOut || path.join(workDir, 'outerMeta.json'));
  const resultOut = path.resolve(cli.resultOut || path.join(workDir, customRunnerScript ? 'm1-clean-window-result.json' : 'c8b2f04-four-blocks.json'));

  const typoraRoot = cli.typoraRoot || D.resolveTyporaRoot({ cliArg: '' });
  const gamesRoot = cli.gamesRoot || D.resolveGamesRoot({ cliArg: '' });
  const manifest = D.loadBaselineManifest();
  const baselineBeforeBuild = D.checkTyporaBaselineIntegrity(typoraRoot, manifest);
  if (!baselineBeforeBuild.ok) throw new Error(`锁定基线未通过完整性检查: ${JSON.stringify(baselineBeforeBuild)}`);

  // 1. 锁外准备（所有构建、打包、sha256 核验全部在锁外完成，锁内零构建）
  // 自定义 M1 runner 模式不构建 clash-royale 基线包，由 runner 自己准备被测产物。
  const buildOut = path.join(workDir, 'build', 'clash-royale');
  let buildInfo = null;
  const buildManifestPath = path.join(workDir, 'lock-outside-build-manifest.json');
  if (!customRunnerScript && !cli.skipBuild) {
    process.stdout.write(`[wrapper] 锁外构建 clash-royale → ${buildOut}\n`);
    buildInfo = buildClashRoyaleBaseline({ typoraRoot, gamesRoot, outDir: buildOut, viewport: '390x844' });
    if (!buildInfo.sha256VerificationPass) {
      throw new Error(`锁外构建产物新鲜度/标记/wasm 校验未通过`);
    }
    writeJsonAtomic(buildManifestPath, buildInfo);
  }

  const token = crypto.randomBytes(16).toString('hex');
  const wrapperPid = process.pid;
  const probeMethod = normalizeProbeMethod(cli.probeMethod);
  const startedAtMs = Date.now();
  const outerMeta = {
    schemaVersion: 1,
    mission: runnerKind === 'custom-m1' ? 'M1' : 'M34',
    runnerKind,
    runnerScript: customRunnerScript || null,
    runnerArgs: runnerArgsList.slice(),
    runTag: cli.runTag,
    startedAt: new Date(startedAtMs).toISOString(),
    startedAtMs,
    finishedAt: null,
    finishedAtMs: null,
    wrapperPid,
    tokenSha256Prefix: crypto.createHash('sha256').update(token).digest('hex').slice(0, 12),
    typoraRoot,
    gamesRoot,
    chromePath: cli.chromePath,
    buildInfo,
    baselineBeforeLock: baselineBeforeBuild,
    drainTimedOut: false,
    waitForQuietSec: 0,
    outerDrainLog: [],
    drainLastSample: null,
    slotsBeforeLock: null,
    preSlotsBeforeLock: null,
    postSlotsBeforeRelease: null,
    preChromeCount: -1,
    postChromeCount: -1,
    foreignChromeMax: 0,
    lockCreatedByWrapper: false,
    lockHeldThroughout: false,
    lockHeldThroughoutOuterRun: false,
    lockMissingDuringRunCount: 0,
    outerLockMissingCount: 0,
    outerLockChecksCount: 0,
    lockReleased: false,
    lockExistsAfterRelease: null,
    scriptExitCode: 99,
    pageErrorsTotal: 0,
    contextsOpenAtEnd: -1,
    openContextsAfterClose: -1,
    contextLeakMax: -1,
    contextTrackingValid: false,
    probesPass: false,
    probes: {
      preLockAttempts: [],
      preLock: null,
      preWindow: null,
      postWindow: null,
      outerPreCpu: null,
      outerPostCpu: null,
      policy: PROTOCOL_POLICY,
    },
    outerCpuProbeTransport: null,
    outerCpuProbeFailure: null,
    inLockPostDriftRatio: null,
    outerPostDriftRatio: null,
    postDriftRatio: null,
    allLoadsOk: true,
    maxLoadPctObserved: null,
    functionalPass: false,
    sampleCounts: {},
    m1Hook: null,
    fatalError: null,
    windowValid: false,
    windowValidFailedChecks: [],
    windowValidChecks: {},
  };

  // 锁前 CPU 探针（纯 Node 确定性工作负载，采样次数与取值规则跑窗前冻结）
  // M231：每次在全新短生命周期 Node 子进程跑同一冻结 segmented-median-v2 探针，避免长驻进程跨 V8 MemoryReducer idle reduce GC 后掉档造成伪漂移
  const outerPreProbe = D.runOuterCpuProbe({ label: `outer-pre-cpu-${cli.runTag}`, method: probeMethod });
  const outerPreCpu = outerPreProbe.probe;
  outerMeta.probes.outerPreCpu = outerPreCpu;
  outerMeta.outerCpuProbeTransport = {
    isolation: OUTER_CPU_PROBE_ISOLATION,
    pre: { childPid: outerPreProbe.childPid ?? null, exitCode: outerPreProbe.exitCode ?? null, ok: outerPreProbe.ok },
    post: null,
  };
  if (!outerPreProbe.ok) {
    recordOuterCpuProbeFailure(outerMeta, { stage: 'outerPreCpu', result: outerPreProbe });
    outerMeta.lockExistsAfterRelease = fs.existsSync(chromeLockPath);
    outerMeta.finishedAtMs = Date.now();
    outerMeta.finishedAt = new Date(outerMeta.finishedAtMs).toISOString();
    const verdict = applyOuterWindowVerdict(outerMeta, { method: probeMethod });
    writeJsonAtomic(outerMetaOut, outerMeta);
    writeJsonAtomic(resultOut, { outerMeta, verdict, summary: null, reason: outerMeta.fatalError });
    process.stdout.write(`[wrapper] outer-pre CPU 探针子进程失败，未建锁退出: ${outerPreProbe.error}\n`);
    return { outerMeta, verdict, exitCode: OUTER_CPU_PROBE_FAILURE_EXIT_CODE };
  }
  process.stdout.write(`[wrapper] outer-pre CPU 探针 fresh 子进程 pid=${outerPreProbe.childPid} primaryMs=${outerPreCpu.primaryMs} maxDev=${outerPreCpu.maxDeviationPct}% hostLoad=${outerPreCpu.hostLoadPctDuringProbe ?? '?'}%\n`);

  // 2. 严格排空循环（最长 20min；连续 2 轮间隔 5s 满足才放行）
  const drain = await D.drainForExclusiveLock({
    teamDir,
    timeoutMs: Number(cli.drainTimeoutSec || 1200) * 1000,
    intervalMs: PROTOCOL_POLICY.drainIntervalMs,
    confirmRounds: PROTOCOL_POLICY.drainConfirmRounds,
    confirmGapMs: PROTOCOL_POLICY.drainConfirmGapMs,
    log: (line) => process.stdout.write(line + '\n'),
  });
  outerMeta.drainTimedOut = drain.drainTimedOut;
  outerMeta.waitForQuietSec = drain.waitForQuietSec;
  outerMeta.outerDrainLog = drain.samples.map((s) => ({
    ts: s.ts, elapsedSec: s.elapsedSec, lockExists: s.lockExists, activeSlots: s.activeSlots, chromeProcs: s.chromeProcs, ok: s.ok,
  }));
  outerMeta.drainLastSample = drain.lastSample;

  if (drain.drainTimedOut) {
    outerMeta.fatalError = `drainTimedOut: 等待 ${drain.waitForQuietSec}s 后仍未满足 chrome.lock 不存在 && activeSlots==0 && chrome.exe==0`;
    outerMeta.lockExistsAfterRelease = fs.existsSync(chromeLockPath);
    outerMeta.scriptExitCode = 99;
    outerMeta.finishedAtMs = Date.now();
    outerMeta.finishedAt = new Date(outerMeta.finishedAtMs).toISOString();
    const verdict = applyOuterWindowVerdict(outerMeta, { method: probeMethod });
    writeJsonAtomic(outerMetaOut, outerMeta);
    writeJsonAtomic(resultOut, { outerMeta, verdict, summary: null, reason: outerMeta.fatalError });
    process.stdout.write(JSON.stringify(summarizeOuterMeta(outerMeta), null, 2) + '\n');
    return { outerMeta, verdict, exitCode: 99 };
  }

  // 锁外 pre-lock kernel_step 水位预探针（建锁前检查宿主吞吐基线，最多 3 次尝试；不通过则不建锁）
  const preLockMaxAttempts = PROTOCOL_POLICY.preLockProbeMaxAttempts;
  let preLockRefusalReason = '';
  for (let attempt = 1; attempt <= preLockMaxAttempts; attempt += 1) {
    const p = D.runKernelProbeForWindow({
      label: `pre-lock-${cli.runTag}-${attempt}`,
      thresholdPct: PROTOCOL_POLICY.preLockProbeMaxDeviationPct,
      method: probeMethod,
      typoraRoot,
    });
    outerMeta.probes.preLockAttempts.push(p);
    const decision = classifyPreLockProbeResult(p, { method: probeMethod, thresholdPct: PROTOCOL_POLICY.preLockProbeMaxDeviationPct });
    process.stdout.write(`[wrapper] pre-lock probe ${attempt}/${preLockMaxAttempts} method=${probeMethod} mode=${p?.mode || 'unknown'} maxDev=${p?.maxDeviationPct}% pass=${p?.pass} decision=${decision.accepted ? 'accepted' : `refused:${decision.reason}`} hostLoadDuring=${p?.hostLoadPctDuringProbe ?? '?'}%\n`);
    if (decision.accepted) {
      outerMeta.probes.preLock = p;
      break;
    }
    if (decision.hardRefuse) {
      preLockRefusalReason = decision.reason;
      process.stdout.write(`[wrapper] pre-lock 探针诚实拒绝建锁（不重试）: ${decision.reason}\n`);
      break;
    }
    if (attempt < preLockMaxAttempts) await sleepMs(15000);
  }
  if (!outerMeta.probes.preLock) {
    outerMeta.fatalError = preLockRefusalReason
      ? `pre-lock kernel_step 探针诚实拒绝（不建锁）: ${preLockRefusalReason}（缺少冻结探针资产或发生 CPU 回退时不得进入正式计时窗）`
      : `pre-lock kernel_step 探针连续 ${preLockMaxAttempts} 次 maxDeviationPct >= ${PROTOCOL_POLICY.preLockProbeMaxDeviationPct}%（宿主水位未回稳），未建锁直接退出`;
    outerMeta.lockCreatedByWrapper = false;
    outerMeta.lockExistsAfterRelease = fs.existsSync(chromeLockPath);
    outerMeta.scriptExitCode = 95;
    outerMeta.finishedAtMs = Date.now();
    outerMeta.finishedAt = new Date(outerMeta.finishedAtMs).toISOString();
    const verdict = applyOuterWindowVerdict(outerMeta, { method: probeMethod });
    writeJsonAtomic(outerMetaOut, outerMeta);
    writeJsonAtomic(resultOut, { outerMeta, verdict, reason: outerMeta.fatalError });
    process.stdout.write(`[wrapper] pre-lock 探针未过，未建锁退出。outerMeta 已写 ${outerMetaOut}\n`);
    return { outerMeta, verdict, exitCode: 95 };
  }

  // 原子建锁前最后一刻读取槽位数
  outerMeta.slotsBeforeLock = D.listActiveSlots(path.join(teamDir, 'slots')).count;
  const lockObj = createLockObject(teamDir, {
    owner: runnerKind === 'custom-m1' ? 'audit-m1-custom-runner' : 'audit-m34-baseline',
    task: runnerKind === 'custom-m1' ? 'M1' : 'M34',
    pid: wrapperPid,
    token,
    slotsBeforeLock: outerMeta.slotsBeforeLock,
    chromeBeforeLock: D.getChromeProcessCount(),
  });

  if (!lockObj.ok) {
    outerMeta.fatalError = `原子创建 chrome.lock 失败（并发竞争 EEXIST）: ${lockObj.error || ''}`;
    outerMeta.lockCreatedByWrapper = false;
    outerMeta.lockExistsAfterRelease = fs.existsSync(chromeLockPath);
    outerMeta.scriptExitCode = 98;
    outerMeta.finishedAtMs = Date.now();
    outerMeta.finishedAt = new Date(outerMeta.finishedAtMs).toISOString();
    const verdict = applyOuterWindowVerdict(outerMeta, { method: probeMethod });
    writeJsonAtomic(outerMetaOut, outerMeta);
    writeJsonAtomic(resultOut, { outerMeta, verdict, reason: outerMeta.fatalError });
    return { outerMeta, verdict, exitCode: 98 };
  }

  outerMeta.lockCreatedByWrapper = true;
  let outerTimer = null;
  let runnerResult = null;

  try {
    // 持锁期后台只读核验锁文件（每 2s 读一次本地小文件，开销可忽略）
    outerTimer = setInterval(() => {
      try {
        outerMeta.outerLockChecksCount += 1;
        if (!checkLockOwnershipAtPath(chromeLockPath, { pid: wrapperPid, token })) {
          outerMeta.outerLockMissingCount += 1;
        }
      } catch {
        outerMeta.outerLockMissingCount += 1;
      }
    }, 2000);

    // 建锁后立即复核槽位与 Chrome 进程（此时尚未启动任何 Chrome）
    outerMeta.preSlotsBeforeLock = D.listActiveSlots(path.join(teamDir, 'slots')).count;
    outerMeta.preChromeCount = D.getChromeProcessCount();
    process.stdout.write(`[wrapper] 建锁后立即复核 preSlotsBeforeLock=${outerMeta.preSlotsBeforeLock} preChromeCount=${outerMeta.preChromeCount}\n`);

    // 锁内 pre-window kernel_step 探针（单窗固定采样协议，事先冻结，不与 post 不对称重跑）
    const preWindow = D.runKernelProbeForWindow({ label: `pre-window-${cli.runTag}`, thresholdPct: 25, method: probeMethod, typoraRoot });
    outerMeta.probes.preWindow = preWindow;
    process.stdout.write(`[wrapper] in-lock preWindow method=${probeMethod} maxDev=${preWindow.maxDeviationPct}% aggregate18Us=${preWindow.current?.aggregate18Us} hostLoadDuring=${preWindow.hostLoadPctDuringProbe ?? '?'}%\n`);

    if (outerMeta.preChromeCount !== 0 || outerMeta.preSlotsBeforeLock !== 0) {
      outerMeta.fatalError = `建锁后复核非 0: preChromeCount=${outerMeta.preChromeCount} preSlotsBeforeLock=${outerMeta.preSlotsBeforeLock}，按协议立即释放锁作废`;
      outerMeta.scriptExitCode = 97;
    } else {
      // 启动内层 runner（唯一 Chrome 实例，跑完关闭 browser 后退出）
      // 默认沿用 clash-royale 四块基线 runner.mjs；--runner-script 时改为自定义 M1 runner（参数经 --runner-args 透传，契约走 M1_WRAPPER_* 环境变量）。
      let runnerArgs;
      if (customRunnerScript) {
        runnerArgs = [customRunnerScript, ...runnerArgsList];
      } else {
        runnerArgs = [
          fileURLToPath(new URL('./runner.mjs', import.meta.url)),
          '--formal',
          '--build-out', buildOut,
          '--json-out', runnerJsonOut,
          '--typora-root', typoraRoot,
          '--games-root', gamesRoot,
          '--token', token,
          '--lock-pid', String(wrapperPid),
          '--chrome-lock-path', chromeLockPath,
          '--cold-pairs', String(cli.coldPairs),
          '--steady-pairs', String(cli.steadyPairs),
          '--steady-cycles', String(cli.steadyCycles),
          '--trace-pairs', String(cli.tracePairs),
          '--seed', String(cli.seed),
        ];
        if (cli.chromePath) runnerArgs.push('--chrome', cli.chromePath);
        if (cli.skipTraceDiagnostic) runnerArgs.push('--skip-trace-diagnostic');
        if (buildInfo && fs.existsSync(buildManifestPath)) {
          runnerArgs.push('--reuse-build', '--expected-build-json', buildManifestPath);
        }
      }
      process.stdout.write(`[wrapper] 启动持锁${customRunnerScript ? '自定义 M1 runner' : ' runner'}（pid/token 受外层监控）\n`);
      const childEnv = { ...process.env };
      if (cli.chromePath) childEnv.CHROME = cli.chromePath;
      else delete childEnv.CHROME;
      if (customRunnerScript) {
        childEnv.M1_WRAPPER_RUNNER_JSON_OUT = runnerJsonOut;
        childEnv.M1_WRAPPER_WORK_DIR = workDir;
        childEnv.M1_WRAPPER_RUN_TAG = cli.runTag;
        childEnv.M1_WRAPPER_TOKEN = token;
        childEnv.M1_WRAPPER_LOCK_PID = String(wrapperPid);
        childEnv.M1_WRAPPER_CHROME_LOCK_PATH = chromeLockPath;
        childEnv.M1_WRAPPER_TYPORA_ROOT = typoraRoot;
        childEnv.M1_WRAPPER_GAMES_ROOT = gamesRoot;
        childEnv.M1_WRAPPER_RUNNER_SCRIPT = customRunnerScript;
        delete childEnv.M1_WRAPPER_CHROME_PATH;
        if (cli.chromePath) childEnv.M1_WRAPPER_CHROME_PATH = cli.chromePath;
        delete childEnv.M1_WRAPPER_SAMPLE_COUNTS_JSON;
        if (cli.sampleCountsJson) childEnv.M1_WRAPPER_SAMPLE_COUNTS_JSON = path.resolve(cli.sampleCountsJson);
      }
      const childRes = await D.runNodeChild(runnerArgs, {
        env: childEnv,
        logFile: runnerLogFile,
      });
      outerMeta.scriptExitCode = childRes.exitCode;
      if (childRes.error) outerMeta.fatalError = `runner spawn error: ${childRes.error}`;
      if (fs.existsSync(runnerJsonOut)) {
        try {
          runnerResult = JSON.parse(fs.readFileSync(runnerJsonOut, 'utf8'));
        } catch (e) {
          outerMeta.fatalError = (outerMeta.fatalError ? outerMeta.fatalError + '; ' : '') + `读取 runner JSON 失败: ${e.message}`;
        }
      } else {
        outerMeta.fatalError = (outerMeta.fatalError ? outerMeta.fatalError + '; ' : '') + `runner 未产出 ${runnerJsonOut}`;
      }
      if (runnerResult?.fatalError) {
        outerMeta.fatalError = (outerMeta.fatalError ? outerMeta.fatalError + '; ' : '') + String(runnerResult.fatalError).slice(0, 1500);
      }
    }
  } catch (e) {
    outerMeta.fatalError = `wrapper 持锁期异常: ${String(e && e.stack || e)}`;
    outerMeta.scriptExitCode = 96;
  } finally {
    if (outerTimer) { clearInterval(outerTimer); outerTimer = null; }

    // 尾态核验（全部在仍持锁状态下完成）
    const chromeDrain = await D.runPostChromeDrain(teamDir, PROTOCOL_POLICY.postChromeDrainMaxMs);
    outerMeta.postChromeCount = chromeDrain.postChromeCount;
    outerMeta.postChromeDrainWaitMs = chromeDrain.postChromeDrainWaitMs;
    outerMeta.postSlotsBeforeRelease = D.listActiveSlots(path.join(teamDir, 'slots')).count;

    if (runnerResult && customRunnerScript) {
      const ex = extractCustomRunnerWindowFields(runnerResult, { sampleCountsSidecar });
      outerMeta.pageErrorsTotal = ex.pageErrorsTotal;
      outerMeta.lockMissingDuringRunCount = ex.lockMissingDuringRunCount;
      outerMeta.contextsOpenAtEnd = ex.contextsOpenAtEnd;
      outerMeta.openContextsAfterClose = ex.openContextsAfterClose;
      outerMeta.contextLeakMax = ex.contextLeakMax;
      outerMeta.contextTrackingValid = ex.contextTrackingValid;
      outerMeta.functionalPass = ex.functionalPass;
      outerMeta.sampleCounts = ex.sampleCounts;
      outerMeta.allLoadsOk = ex.allLoadsOk;
      outerMeta.maxLoadPctObserved = ex.maxLoadPctObserved;
      outerMeta.foreignChromeMax = ex.foreignChromeMax;
      outerMeta.foreignAccountingConsistent = ex.foreignAccountingConsistent;
      if (ex.foreignCheckCount !== null) outerMeta.foreignCheckCount = ex.foreignCheckCount;
      if (ex.foreignProcessListFailureCount !== null) outerMeta.foreignProcessListFailureCount = ex.foreignProcessListFailureCount;
      if (ex.environment) outerMeta.runnerEnvironment = ex.environment;
      if (ex.gameCommit) outerMeta.gameCommit = ex.gameCommit;
      outerMeta.baselineIntegrityAfter = ex.baselineIntegrityAfter || null;
      outerMeta.m1Hook = {
        runnerKind: 'custom-m1',
        runnerScript: customRunnerScript,
        runnerArgs: runnerArgsList.slice(),
        sampleCountsProvenance: ex.sampleCountsProvenance,
        sampleCountsMissingBlocks: ex.sampleCountsMissingBlocks,
        sampleCountsInvalidEntries: ex.sampleCountsInvalidEntries,
        problems: ex.problems,
      };
      if (ex.problems.length > 0) {
        const msg = `custom M1 runner 结果缺失/无效字段: ${ex.problems.join('; ')}`;
        outerMeta.fatalError = outerMeta.fatalError ? `${outerMeta.fatalError}; ${msg}` : msg;
      }
    } else if (customRunnerScript) {
      outerMeta.allLoadsOk = false;
      outerMeta.foreignAccountingConsistent = false;
      outerMeta.m1Hook = {
        runnerKind: 'custom-m1',
        runnerScript: customRunnerScript,
        runnerArgs: runnerArgsList.slice(),
        sampleCountsProvenance: null,
        sampleCountsMissingBlocks: null,
        sampleCountsInvalidEntries: null,
        resultPresent: false,
        problems: [`runner 未产出可解析的结果 JSON（${runnerJsonOut}）`],
      };
    } else if (runnerResult) {
      const b = runnerResult.bare || {};
      outerMeta.pageErrorsTotal = typeof b.pageErrorsTotal === 'number' ? b.pageErrorsTotal : 0;
      outerMeta.lockMissingDuringRunCount = b.lockMissingDuringRunCount ?? 0;
      outerMeta.contextsOpenAtEnd = b.openContextsAtEnd ?? -1;
      outerMeta.openContextsAfterClose = b.openContextsAfterClose ?? -1;
      outerMeta.contextLeakMax = b.contextLeakMax ?? -1;
      outerMeta.contextTrackingValid = b.contextTrackingValid === true;
      outerMeta.functionalPass = b.functionalPass === true;
      outerMeta.sampleCounts = b.sampleCounts || {};
      outerMeta.allLoadsOk = runnerResult.loadMetrics?.allLoadsOk !== false;
      outerMeta.maxLoadPctObserved = runnerResult.loadMetrics?.maxLoadPctObserved ?? null;
      outerMeta.foreignChromeMax = typeof runnerResult.foreignChromeMax === 'number' ? runnerResult.foreignChromeMax : 0;
      if (runnerResult.foreignSummary) {
        outerMeta.foreignCheckCount = runnerResult.foreignSummary.foreignCheckCount;
        outerMeta.foreignProcessListFailureCount = runnerResult.foreignSummary.foreignProcessListFailureCount;
        outerMeta.foreignAccountingConsistent = runnerResult.foreignSummary.foreignAccountingConsistent;
      }
      if (runnerResult.bare?.build) outerMeta.buildInfoRunner = runnerResult.bare.build;
      outerMeta.servedIntegrityNote = '内存快照 HTTP 服务 sha 核对见 runner 侧记录；构建 sha 与 served sha 由 server 侧强一致保证。';
      outerMeta.runnerEnvironment = runnerResult.environment;
      outerMeta.gameCommit = runnerResult.gameCommit;
      outerMeta.baselineIntegrityAfter = runnerResult.bare?.baselineIntegrityAfter || null;
    }

    // 锁内 post-window kernel_step 探针（单窗固定采样协议，事先冻结规则，无论结果好坏绝不补跑）
    if (outerMeta.lockCreatedByWrapper) {
      const postWindow = D.runKernelProbeForWindow({ label: `post-window-${cli.runTag}`, thresholdPct: 25, method: probeMethod, typoraRoot });
      outerMeta.probes.postWindow = postWindow;
      const preW = outerMeta.probes.preWindow;
      outerMeta.inLockPostDriftRatio = preW && preW.primaryUs && postWindow.primaryUs
        ? +(postWindow.primaryUs / preW.primaryUs).toFixed(4)
        : null;
      process.stdout.write(`[wrapper] in-lock postWindow method=${probeMethod} maxDev=${postWindow.maxDeviationPct}% post/pre=${outerMeta.inLockPostDriftRatio} hostLoadDuring=${postWindow.hostLoadPctDuringProbe ?? '?'}%\n`);
    }

    // 释放前再次核对锁所有权，只有 token/pid 一致才执行 rename
    const stillOwnsBeforeRelease = checkLockOwnershipAtPath(chromeLockPath, { pid: wrapperPid, token });
    if (!stillOwnsBeforeRelease) {
      outerMeta.outerLockMissingCount += 1;
      outerMeta.lockHeldThroughout = false;
      outerMeta.lockHeldThroughoutOuterRun = false;
    }

    const rel = releaseLockObject(lockObj);
    outerMeta.lockReleased = rel.lockReleased === true;
    outerMeta.lockExistsAfterRelease = fs.existsSync(chromeLockPath);
    outerMeta.lockReleaseInfo = rel;

    // 锁已释放后跑锁外 CPU post 探针（M231：同样在全新短生命周期 Node 子进程执行，避免长驻进程 idle GC 伪漂移）
    const outerPostProbe = D.runOuterCpuProbe({ label: `outer-post-cpu-${cli.runTag}`, method: probeMethod });
    const outerPostCpu = outerPostProbe.probe;
    outerMeta.probes.outerPostCpu = outerPostCpu;
    if (outerMeta.outerCpuProbeTransport) {
      outerMeta.outerCpuProbeTransport.post = { childPid: outerPostProbe.childPid ?? null, exitCode: outerPostProbe.exitCode ?? null, ok: outerPostProbe.ok };
    }
    outerMeta.outerPostDriftRatio = computeOuterPostDriftRatio({ outerPreProbe, outerPostProbe });
    if (!outerPostProbe.ok) {
      recordOuterCpuProbeFailure(outerMeta, { stage: 'outerPostCpu', result: outerPostProbe });
      process.stdout.write(`[wrapper] outer-post CPU 探针子进程失败: ${outerPostProbe.error}\n`);
    } else {
      process.stdout.write(`[wrapper] outer-post CPU 探针 fresh 子进程 pid=${outerPostProbe.childPid} primaryMs=${outerPostCpu.primaryMs} maxDev=${outerPostCpu.maxDeviationPct}% hostLoad=${outerPostCpu.hostLoadPctDuringProbe ?? '?'}% outerPostDriftRatio=${outerMeta.outerPostDriftRatio}\n`);
    }
    // 综合 postDriftRatio：取锁内 post/pre 与锁外 post/pre 中偏离 1 更大的那个（保守原则）
    outerMeta.postDriftRatio = composePostDriftRatio(outerMeta.inLockPostDriftRatio, outerMeta.outerPostDriftRatio);

    const innerMissing = outerMeta.lockMissingDuringRunCount || 0;
    const outerMissing = outerMeta.outerLockMissingCount || 0;
    outerMeta.lockHeldThroughout = stillOwnsBeforeRelease && innerMissing === 0 && outerMissing === 0 && outerMeta.lockCreatedByWrapper === true;
    outerMeta.lockHeldThroughoutOuterRun = outerMeta.lockHeldThroughout;

    // 合并锁内外 windowValid 硬条件：docs/06 §4.3 + runner 内 bare 聚合检查
    const verdict = applyOuterWindowVerdict(outerMeta, { method: probeMethod });
    outerMeta.finishedAtMs = Date.now();
    outerMeta.finishedAt = new Date(outerMeta.finishedAtMs).toISOString();

    // 自定义 M1 runner 模式：额外按 M219 schema 自检 outerMeta（只诊断不改动冻结的 windowValid 判定）
    if (customRunnerScript) {
      outerMeta.m1SchemaValidation = validateOuterMetaAgainstM1Schema(outerMeta);
    }

    writeJsonAtomic(outerMetaOut, outerMeta);

    const fullReport = {
      schemaVersion: 1,
      mission: runnerKind === 'custom-m1' ? 'M1' : 'M34',
      runnerKind,
      title: customRunnerScript
        ? `M1 自定义 runner 干净窗（${cli.runTag}）`
        : `typora c8b2f04 clash-royale 四块切屏干净窗基线重测（${cli.runTag}）`,
      generatedAt: outerMeta.finishedAt,
      windowValid: outerMeta.windowValid,
      windowValidLabel: outerMeta.windowValid ? '干净窗（windowValid=true）' : '无效窗仅参考（windowValid=false）',
      windowValidFailedChecks: outerMeta.windowValidFailedChecks,
      outerMeta,
      verdict,
      buildVerification: buildInfo,
      bare: runnerResult ? runnerResult.bare : null,
      traceDiagnostic: runnerResult ? runnerResult.traceDiagnostic : null,
      environment: runnerResult ? runnerResult.environment : null,
      loadSamples: runnerResult ? runnerResult.loadSamples : null,
      probes: outerMeta.probes,
      baselineIntegrity: {
        beforeBuild: baselineBeforeBuild,
        afterRun: outerMeta.baselineIntegrityAfter || null,
      },
      ...(customRunnerScript ? {
        m1Runner: {
          script: customRunnerScript,
          args: runnerArgsList.slice(),
          result: runnerResult,
        },
      } : {}),
    };
    writeJsonAtomic(resultOut, fullReport);
    process.stdout.write(`[wrapper] outerMeta 已写入 ${outerMetaOut}\n`);
    process.stdout.write(`[wrapper] 完整报告 JSON 已写入 ${resultOut}\n`);
    process.stdout.write(`WINDOW_VALID=${outerMeta.windowValid} SUMMARY=${JSON.stringify(summarizeOuterMeta(outerMeta))}\n`);

    return {
      outerMeta,
      verdict,
      result: fullReport,
      exitCode: outerMeta.windowValid && outerMeta.scriptExitCode === 0 ? 0 : 1,
    };
  }
}

export async function main(argv = process.argv) {
  const cli = parseWrapperArgs(argv);
  const r = await runWrapper(cli);
  process.exitCode = r.exitCode === 0 ? 0 : (r.exitCode === 99 ? 99 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((e) => {
    process.stderr.write(`[wrapper] FATAL: ${String(e && e.stack || e)}\n`);
    process.exitCode = 1;
  });
}
