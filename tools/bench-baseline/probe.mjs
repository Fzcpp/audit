import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  PROBE_METHOD_SEGMENTED_V2,
  PROBE_METHOD_LEGACY,
  KERNEL_PROBE_V2_METHOD,
  CPU_PROBE_V2_METHOD,
  normalizeProbeMethod,
  median,
  upperMedian,
  runCvGatedWarmup,
  runSegmentedPasses,
} from './probe-sampling.mjs';

const PROBE_MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROBE_AUDIT_ROOT = path.resolve(PROBE_MODULE_DIR, '..', '..');

export const KERNEL_PROBE_ASSET_RELATIVE_PATHS = Object.freeze({
  framesRelPath: path.join('out', 'captured-idle-frames.json'),
  wasmRelDir: path.join('out', 'analysis-41fca03'),
  baselineRelPath: path.join('out', 'b18-step2d', 'throughput-baseline-405bc22.json'),
  wasmVersion: '41fca03',
});

export const KERNEL_PROBE_ENV_VARS = Object.freeze({
  frames: 'AUDIT_KERNEL_PROBE_FRAMES_JSON',
  wasmDir: 'AUDIT_KERNEL_PROBE_WASM_DIR',
  baselineJson: 'AUDIT_KERNEL_PROBE_BASELINE_JSON',
  perfRoot: 'AUDIT_TYPORA_PERF_ROOT',
});

function isNonEmptyFile(p) {
  try { return Boolean(p) && fs.existsSync(p) && fs.statSync(p).isFile() && fs.statSync(p).size > 0; } catch { return false; }
}

function getMainCheckoutRootForProbe(auditDir) {
  const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: path.dirname(path.resolve(auditDir)),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000,
  }).trim();
  if (!commonDir) throw new Error('git rev-parse --git-common-dir returned empty path');
  return path.dirname(commonDir);
}

function candidateSiblingRoots(auditDir, env) {
  const roots = [];
  const push = (r) => {
    if (r && !roots.includes(r)) roots.push(path.resolve(r));
  };
  push(path.resolve(auditDir, '..'));
  for (const key of ['AUDIT_TYPORA_ROOT', 'AUDIT_LAYOUT_ROOT']) {
    if (env[key]) push(path.resolve(env[key], '..'));
  }
  if (env[KERNEL_PROBE_ENV_VARS.perfRoot]) push(path.resolve(env[KERNEL_PROBE_ENV_VARS.perfRoot], '..'));
  try {
    push(getMainCheckoutRootForProbe(auditDir));
  } catch {
  }
  return roots;
}

function tryResolveTyporaRootForAssets({ cliTyporaRoot, env, auditDir, siblingRoots }) {
  const candidates = [];
  if (cliTyporaRoot) candidates.push(path.resolve(cliTyporaRoot));
  if (env.AUDIT_TYPORA_ROOT) candidates.push(path.resolve(env.AUDIT_TYPORA_ROOT));
  candidates.push(path.resolve(auditDir, '..', 'typora-wt-audit'));
  for (const s of siblingRoots) candidates.push(path.join(s, 'typora-wt-audit'));
  for (const root of candidates) {
    if (fs.existsSync(path.join(root, 'package.json'))) return root;
  }
  return null;
}

export function resolveKernelProbeAssetPaths(options = {}) {
  const cwd = options.cwd || process.cwd();
  const explicitPaths = options.paths || {};
  const requestedWasmVersion = explicitPaths.wasmVersion || options.wasmVersion || KERNEL_PROBE_ASSET_RELATIVE_PATHS.wasmVersion;
  if (options.framesPath && options.wasmDir && options.baselineJson) {
    return {
      framesPath: path.resolve(cwd, options.framesPath),
      wasmDir: path.resolve(cwd, options.wasmDir),
      baselineJson: path.resolve(cwd, options.baselineJson),
      wasmVersion: requestedWasmVersion,
    };
  }
  const env = options.env || process.env;
  const auditDir = path.resolve(options.auditDir || PROBE_AUDIT_ROOT);
  const resolveFromCwd = (p) => (p ? path.resolve(cwd, String(p)) : undefined);

  const direct = {
    framesPath: resolveFromCwd(options.framesPath || explicitPaths.framesPath || env[KERNEL_PROBE_ENV_VARS.frames]),
    wasmDir: resolveFromCwd(options.wasmDir || explicitPaths.wasmDir || env[KERNEL_PROBE_ENV_VARS.wasmDir]),
    baselineJson: resolveFromCwd(options.baselineJson || explicitPaths.baselineJson || env[KERNEL_PROBE_ENV_VARS.baselineJson]),
  };
  if (direct.framesPath && direct.wasmDir && direct.baselineJson) {
    return { ...direct, wasmVersion: requestedWasmVersion };
  }

  const roots = candidateSiblingRoots(auditDir, env);
  const typoraRoot = tryResolveTyporaRootForAssets({ cliTyporaRoot: options.typoraRoot, env, auditDir, siblingRoots: roots });

  if (!direct.framesPath) {
    const rel = KERNEL_PROBE_ASSET_RELATIVE_PATHS.framesRelPath;
    const candidates = [];
    if (options.framesPath || explicitPaths.framesPath || env[KERNEL_PROBE_ENV_VARS.frames]) {
      candidates.push(resolveFromCwd(options.framesPath || explicitPaths.framesPath || env[KERNEL_PROBE_ENV_VARS.frames]));
    }
    if (typoraRoot) candidates.push(path.join(typoraRoot, rel));
    if (options.layoutRoot || env.AUDIT_LAYOUT_ROOT) candidates.push(path.join(path.resolve(options.layoutRoot || env.AUDIT_LAYOUT_ROOT), rel));
    for (const r of roots) candidates.push(path.join(r, 'typora-wt-layout', rel));
    candidates.push(path.resolve(auditDir, rel));
    direct.framesPath = candidates.find(isNonEmptyFile) || candidates[0] || path.resolve(auditDir, rel);
  }

  if (!direct.wasmDir) {
    const relDir = KERNEL_PROBE_ASSET_RELATIVE_PATHS.wasmRelDir;
    const candidates = [];
    if (options.wasmDir || explicitPaths.wasmDir || env[KERNEL_PROBE_ENV_VARS.wasmDir]) {
      candidates.push(resolveFromCwd(options.wasmDir || explicitPaths.wasmDir || env[KERNEL_PROBE_ENV_VARS.wasmDir]));
    }
    if (typoraRoot) candidates.push(path.join(typoraRoot, relDir));
    if (options.layoutRoot || env.AUDIT_LAYOUT_ROOT) candidates.push(path.join(path.resolve(options.layoutRoot || env.AUDIT_LAYOUT_ROOT), relDir));
    for (const r of roots) candidates.push(path.join(r, 'typora-wt-layout', relDir));
    candidates.push(path.resolve(auditDir, relDir));
    const wasmFileName = `wasm-${requestedWasmVersion}.wasm`;
    direct.wasmDir = candidates.find((d) => d && isNonEmptyFile(path.join(d, wasmFileName))) || candidates[0] || path.resolve(auditDir, relDir);
  }

  if (!direct.baselineJson) {
    const rel = KERNEL_PROBE_ASSET_RELATIVE_PATHS.baselineRelPath;
    const candidates = [];
    if (options.baselineJson || explicitPaths.baselineJson || env[KERNEL_PROBE_ENV_VARS.baselineJson]) {
      candidates.push(resolveFromCwd(options.baselineJson || explicitPaths.baselineJson || env[KERNEL_PROBE_ENV_VARS.baselineJson]));
    }
    if (env[KERNEL_PROBE_ENV_VARS.perfRoot]) candidates.push(path.join(path.resolve(env[KERNEL_PROBE_ENV_VARS.perfRoot]), rel));
    for (const r of roots) candidates.push(path.join(r, 'typora-perf', rel));
    if (typoraRoot) candidates.push(path.join(typoraRoot, rel));
    candidates.push(path.resolve(auditDir, rel));
    direct.baselineJson = candidates.find(isNonEmptyFile) || candidates[0] || path.resolve(auditDir, rel);
  }

  return { ...direct, wasmVersion: requestedWasmVersion };
}

export const KERNEL_PROBE_ASSET_PATHS = Object.freeze(resolveKernelProbeAssetPaths());

const PROBE_ORDERS = Object.freeze(['517a423', 'd1', 'd2', 'stageR', '41fca03']);
const IDX_TIMER = [26, 27, 28, 30, 31, 32, 34, 35, 36];
const IDX_ELIXIR = [29, 33, 37];
const IDX_DECK = [6];
const IDX_BATTLE = [7];
const IDX_IDLE16 = [22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37];

const LKO2_STATUS_OFFSET = 6;
const LKO2_STATUS_OK = 0;

const kernelProbeAssetCache = new Map();

function sumIdx(times, idxs) {
  let s = 0;
  for (const i of idxs) s += times[i];
  return s;
}

function hrtNs() {
  return typeof process !== 'undefined' && process.hrtime && typeof process.hrtime.bigint === 'function'
    ? Number(process.hrtime.bigint())
    : performance.now() * 1e6;
}

function nowMsMonotonic() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Number(process.hrtime.bigint()) / 1e6;
}

export function kernelProbeAssetsAvailable(paths = null) {
  const resolved = paths && paths.framesPath && paths.baselineJson && paths.wasmDir
    ? paths
    : resolveKernelProbeAssetPaths({ paths: paths || {} });
  const required = [
    resolved.framesPath,
    resolved.baselineJson,
    ...PROBE_ORDERS.map((n) => path.join(resolved.wasmDir, `wasm-${n}.wasm`)),
  ];
  return required.every(isNonEmptyFile);
}

export function kernelProbeV2MissingAssets(paths = null, wasmVersion = KERNEL_PROBE_V2_METHOD.wasmVersion) {
  const resolved = paths && paths.framesPath && paths.baselineJson && paths.wasmDir
    ? paths
    : resolveKernelProbeAssetPaths({ paths: paths || {} });
  const required = [
    resolved.framesPath,
    resolved.baselineJson,
    path.join(resolved.wasmDir, `wasm-${wasmVersion}.wasm`),
  ];
  return required.filter((p) => !isNonEmptyFile(p));
}

export function kernelProbeV2AssetsAvailable(paths = null, wasmVersion = KERNEL_PROBE_V2_METHOD.wasmVersion) {
  return kernelProbeV2MissingAssets(paths, wasmVersion).length === 0;
}

export function isKernelProbeResult(probe, method = null) {
  if (!probe || typeof probe !== 'object') return false;
  if (probe.fallback === true || probe.fallbackFrom || probe.fallbackReason) return false;
  if (typeof probe.mode !== 'string' || !probe.mode.startsWith('kernel_step-')) return false;
  if (method && probe.method !== method) return false;
  return true;
}

export function classifyPreLockProbeResult(probe, { method = null, thresholdPct = 25 } = {}) {
  if (!probe || typeof probe !== 'object') {
    return { accepted: false, retryable: true, hardRefuse: true, reason: 'probe-missing' };
  }
  if (probe.fallback === true || probe.fallbackFrom || probe.fallbackReason || probe.mode === 'cpu-loop-v2-fallback') {
    return {
      accepted: false,
      retryable: false,
      hardRefuse: true,
      reason: `probe-fallback:${probe.fallbackReason || probe.fallbackFrom || probe.mode || 'unknown'}`,
    };
  }
  if (!isKernelProbeResult(probe, method)) {
    return {
      accepted: false,
      retryable: false,
      hardRefuse: true,
      reason: `not-kernel-probe:${probe.mode || 'unknown'}${method ? `(expected=${method})` : ''}`,
    };
  }
  const ratioValues = Array.isArray(probe.ratioValues) ? probe.ratioValues : Object.values(probe.ratios || {});
  if (!ratioValues.length) {
    return { accepted: false, retryable: false, hardRefuse: true, reason: 'ratioValues-missing' };
  }
  const maxDev = Number(probe.maxDeviationPct);
  if (!Number.isFinite(maxDev)) {
    return { accepted: false, retryable: true, hardRefuse: false, reason: 'maxDeviationPct-invalid' };
  }
  if (probe.pass === false) {
    return { accepted: false, retryable: true, hardRefuse: false, reason: `pass=false(maxDeviationPct=${maxDev})` };
  }
  if (!(maxDev < thresholdPct)) {
    return { accepted: false, retryable: true, hardRefuse: false, reason: `maxDeviationPct=${maxDev}>=${thresholdPct}` };
  }
  return { accepted: true, retryable: false, hardRefuse: false, reason: 'ok' };
}

function loadBaselineFields(rebased) {
  return {
    timer9MedUs: rebased.newBaseline.timer9MedUs,
    elixir3MedUs: rebased.newBaseline.elixir3MedUs,
    idle16TotalUs: rebased.newBaseline.idle16TotalUs,
    deckUs: rebased.newBaseline.deckUs,
    battleUs: rebased.newBaseline.battleUs,
    aggregate18Us: rebased.newBaseline.aggregate18Us,
  };
}

function getKernelProbeAssets(paths = resolveKernelProbeAssetPaths(), orders = PROBE_ORDERS) {
  const key = `${paths.framesPath}|${paths.wasmDir}|${paths.baselineJson}|${orders.join(',')}`;
  if (kernelProbeAssetCache.has(key)) return kernelProbeAssetCache.get(key);
  const rebased = JSON.parse(fs.readFileSync(paths.baselineJson, 'utf8'));
  const captured = JSON.parse(fs.readFileSync(paths.framesPath, 'utf8'));
  const frames = captured.frames.map((f) => Uint8Array.from(Buffer.from(f.input, 'base64')));
  const mods = Object.fromEntries(orders.map((n) => [
    n,
    new WebAssembly.Module(fs.readFileSync(path.join(paths.wasmDir, `wasm-${n}.wasm`))),
  ]));
  const entry = { frames, mods, baseline: loadBaselineFields(rebased), wasmVersion: paths.wasmVersion || KERNEL_PROBE_ASSET_RELATIVE_PATHS.wasmVersion };
  kernelProbeAssetCache.set(key, entry);
  return entry;
}

function runKernelPassTimes(api, frames, timesUs, clockNow = nowMsMonotonic) {
  let allStatusOk = true;
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i];
    const ptr = api.alloc(frame.length);
    new Uint8Array(api.memory.buffer, ptr, frame.length).set(frame);
    const t0 = clockNow();
    api.kernel_step(ptr, frame.length);
    timesUs[i] = clockNow() - t0;
    const outPtr = api.result_ptr();
    const status = outPtr ? new Uint8Array(api.memory.buffer, outPtr + LKO2_STATUS_OFFSET, 1)[0] : -1;
    if (status !== LKO2_STATUS_OK) allStatusOk = false;
  }
  return allStatusOk;
}

function readTotalCpuTicks() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    const t = c.times || {};
    idle += Number(t.idle) || 0;
    total += (Number(t.user) || 0) + (Number(t.nice) || 0) + (Number(t.sys) || 0) + (Number(t.idle) || 0) + (Number(t.irq) || 0);
  }
  return { idle, total };
}

function cpuBusyPctBetween(a, b) {
  if (!a || !b) return null;
  const dt = b.total - a.total;
  const di = b.idle - a.idle;
  return dt > 0 ? +(Math.max(0, Math.min(100, 100 * (1 - di / dt)))).toFixed(2) : null;
}

export function summarizeKernelSegments(segSummary, baseline, thresholdPct = KERNEL_PROBE_V2_METHOD.thresholdPct) {
  const current = {
    runs: segSummary.reduce((n, s) => n + (Number(s.passCount) || 1), 0),
    timer9MedUs: +median(segSummary.map((s) => s.timer)).toFixed(1),
    elixir3MedUs: +median(segSummary.map((s) => s.elixir)).toFixed(1),
    deckUs: +median(segSummary.map((s) => s.deck)).toFixed(1),
    battleUs: +median(segSummary.map((s) => s.battle)).toFixed(1),
    idle16TotalUs: +median(segSummary.map((s) => s.idle16)).toFixed(1),
  };
  current.aggregate18Us = +(current.idle16TotalUs + current.deckUs + current.battleUs).toFixed(1);

  const pairs = {
    timer9MedUs: [current.timer9MedUs, baseline.timer9MedUs],
    elixir3MedUs: [current.elixir3MedUs, baseline.elixir3MedUs],
    idle16TotalUs: [current.idle16TotalUs, baseline.idle16TotalUs],
    deckUs: [current.deckUs, baseline.deckUs],
    battleUs: [current.battleUs, baseline.battleUs],
    aggregate18Us: [current.aggregate18Us, baseline.aggregate18Us],
  };
  const ratios = Object.fromEntries(Object.entries(pairs).map(([k, [cur, base]]) => [k, +(cur / base).toFixed(4)]));
  const ratioValues = Object.values(ratios);
  const deviationsPct = Object.fromEntries(Object.entries(ratios).map(([k, r]) => [k, +((r - 1) * 100).toFixed(1)]));
  const maxDeviationPct = +Math.max(...Object.values(deviationsPct).map((x) => Math.abs(x))).toFixed(2);
  const lower = (100 - thresholdPct) / 100;
  const upper = (100 + thresholdPct) / 100;
  const pass = ratioValues.every((r) => r >= lower && r <= upper);
  return { current, ratios, ratioValues, deviationsPct, maxDeviationPct, primaryUs: current.aggregate18Us, pass };
}

export function runKernelStepProbeV2(options = {}) {
  const label = String(options.label || 'kernel-step-probe-v2');
  const thresholdPct = Number(options.thresholdPct ?? KERNEL_PROBE_V2_METHOD.thresholdPct);
  const methodSpec = KERNEL_PROBE_V2_METHOD;
  const paths = resolveKernelProbeAssetPaths(options);
  const missingAssets = kernelProbeV2MissingAssets(paths, methodSpec.wasmVersion);
  if (missingAssets.length > 0) {
    const fb = runCpuLoopProbeV2({
      label: `${label}-cpu-fallback`,
      iterations: options.iterations ?? options.iterationsPerSegmentPass,
      iterationsPerSegmentPass: options.iterationsPerSegmentPass,
      scanPassesPerPass: options.scanPassesPerPass,
      segmentCount: options.segmentCount,
      passesPerSegment: options.passesPerSegment,
      baselineMs: options.baselineMs,
      thresholdPct,
    });
    return {
      ...fb,
      mode: 'cpu-loop-v2-fallback',
      method: methodSpec.methodId,
      fallback: true,
      assetsAvailable: false,
      missingAssets,
      ratioValues: [],
      fallbackFrom: methodSpec.methodId,
      fallbackReason: 'kernel-probe-assets-unavailable',
    };
  }
  const { frames, mods, baseline } = getKernelProbeAssets(paths, [methodSpec.wasmVersion]);
  const mod = mods[methodSpec.wasmVersion];
  const t0 = Date.now();
  const cpuTicks0 = readTotalCpuTicks();
  const tStartMs = nowMsMonotonic();
  const timesUs = new Float64Array(frames.length);

  const createInstanceExports = typeof options.createInstance === 'function'
    ? () => options.createInstance(mod)
    : () => new WebAssembly.Instance(mod, {}).exports;
  const runPassImpl = typeof options.runPassTimes === 'function'
    ? options.runPassTimes
    : (api) => runKernelPassTimes(api, frames, timesUs);

  const measureFreshInstancePass = () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const api = createInstanceExports();
      if (runPassImpl(api, timesUs)) {
        return {
          timer: sumIdx(timesUs, IDX_TIMER) * 1000,
          elixir: sumIdx(timesUs, IDX_ELIXIR) * 1000,
          deck: timesUs[IDX_DECK[0]] * 1000,
          battle: timesUs[IDX_BATTLE[0]] * 1000,
          idle16: sumIdx(timesUs, IDX_IDLE16) * 1000,
        };
      }
    }
    throw new Error(`runKernelStepProbeV2: ${methodSpec.wasmVersion} 回放出现 LKO2 status != 0（协议/状态错误），拒绝计入吞吐样本`);
  };

  const warm = runCvGatedWarmup((r) => {
    const p = measureFreshInstancePass();
    if (options.onWarmupRound) options.onWarmupRound(r, p);
    return p.idle16 + p.deck + p.battle;
  }, methodSpec);

  const segRun = runSegmentedPasses(measureFreshInstancePass, {
    segmentCount: methodSpec.segmentCount,
    passesPerSegment: methodSpec.passesPerSegment,
  });

  const segSummary = segRun.segments.map((seg) => seg.summary);
  const { current, ratios, ratioValues, deviationsPct, maxDeviationPct, pass } = summarizeKernelSegments(segSummary, baseline, thresholdPct);

  const segmentAggregatesUs = segSummary.map((s) => +(s.idle16 + s.deck + s.battle).toFixed(1));
  const segmentAggregateRatiosToWindowMedian = segmentAggregatesUs.map((v) => +(v / current.aggregate18Us).toFixed(4));

  const segIntraCvValues = segRun.segments.map((seg) => {
    const vals = seg.passes.map((p) => p.idle16 + p.deck + p.battle);
    const m = vals.reduce((a, b) => a + b, 0) / vals.length;
    return m > 0 ? (Math.sqrt(vals.reduce((s, x) => s + (x - m) ** 2, 0) / vals.length) / m) * 100 : 0;
  });
  const segIntraCvPct = +median(segIntraCvValues).toFixed(3);
  const hostLoadPctDuringProbe = cpuBusyPctBetween(cpuTicks0, readTotalCpuTicks());

  return {
    mode: `kernel_step-38frame-${methodSpec.wasmVersion}-segmented-median-v2`,
    method: methodSpec.methodId,
    deviationBasis: 'current-median-vs-frozen-baseline-405bc22（非 post/pre 比值；post/pre 见 wrapper outerMeta.inLockPostDriftRatio）',
    label,
    ts: new Date(t0).toISOString(),
    endedAt: new Date(t0 + Math.round(nowMsMonotonic() - tStartMs)).toISOString(),
    elapsedMs: +(nowMsMonotonic() - tStartMs).toFixed(2),
    frames: frames.length,
    rounds: methodSpec.segmentCount * methodSpec.passesPerSegment,
    warmupRounds: warm.warmupRounds,
    warmupConverged: warm.warmupConverged,
    warmupCvPct: warm.warmupCvPct,
    warmupCvMaxPct: +(methodSpec.warmupCvMax * 100).toFixed(2),
    warmupMinRounds: methodSpec.warmupMinRounds,
    warmupCvWindow: methodSpec.warmupCvWindow,
    warmupMaxRounds: methodSpec.warmupMaxRounds,
    warmupWindowValuesUs: warm.warmupWindowValues.map((v) => +Number(v).toFixed(1)),
    warmupMetric: 'aggregate18Us',
    segmentCount: methodSpec.segmentCount,
    passesPerSegment: methodSpec.passesPerSegment,
    totalMeasuredPasses: methodSpec.segmentCount * methodSpec.passesPerSegment,
    segmentAggregatesUs,
    rawPassAggregateUs: segRun.allPasses.map((p) => +(p.idle16 + p.deck + p.battle).toFixed(1)),
    rawSegmentTimer9Us: segRun.segments.map((seg) => seg.passes.map((p) => +p.timer.toFixed(1))),
    segmentAggregateRatiosToWindowMedian,
    maxSegmentSpreadPct: +(maxAbsSegmentSpread(segmentAggregatesUs)).toFixed(2),
    medianSegmentIntraCvPct: segIntraCvPct,
    current,
    baseline,
    ratios,
    ratioValues,
    deviationsPct,
    primaryUs: current.aggregate18Us,
    maxDeviationPct,
    thresholdPct,
    hostLoadPctDuringProbe,
    pass,
  };
}

function maxAbsSegmentSpread(segmentValues) {
  if (!segmentValues.length) return 0;
  let min = Infinity;
  let max = -Infinity;
  for (const v of segmentValues) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const med = median(segmentValues);
  return med > 0 ? ((max - min) / med) * 100 : 0;
}

export function createCpuProbeWorkload(workArrayLength = CPU_PROBE_V2_METHOD.workArrayLength, seed = CPU_PROBE_V2_METHOD.workSeed) {
  const len = Math.max(256, 2 ** Math.round(Math.log2(Math.max(256, workArrayLength))));
  const work = new Uint32Array(len);
  let s = (seed >>> 0) || 1;
  for (let i = 0; i < len; i += 1) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    work[i] = s;
  }
  const mask = len - 1;
  let sink = 0;
  const runPass = (aluIterations = CPU_PROBE_V2_METHOD.aluIterationsPerPass, scanPasses = CPU_PROBE_V2_METHOD.scanPassesPerPass) => {
    let acc = 0;
    for (let i = 0; i < aluIterations; i += 1) {
      acc = (acc + Math.imul((i ^ (acc & 1023)) >>> 0, 2654435761)) | 0;
      acc ^= acc >>> 13;
    }
    for (let p = 0; p < scanPasses; p += 1) {
      const off = (p * 1024) & mask;
      for (let j = 0; j < len; j += 4) {
        acc = (acc ^ work[(j + off) & mask]) + ((acc << 3) | 1) | 0;
      }
    }
    sink ^= acc;
    if (sink === 0x7fffffff) globalThis.__probeSink = sink;
    return sink;
  };
  return { work, workLength: len, runPass };
}

function runLegacyCpuLoopOne(iterations) {
  let acc = 0;
  const start = nowMsMonotonic();
  for (let i = 0; i < iterations; i += 1) {
    acc = (acc + Math.imul((i ^ (acc & 1023)) >>> 0, 2654435761)) | 0;
    acc ^= acc >>> 13;
  }
  const ms = nowMsMonotonic() - start;
  if (acc === 0x7fffffff) globalThis.__probeSink = acc;
  return +ms.toFixed(3);
}

export function runCpuLoopProbeV2(options = {}) {
  const label = String(options.label || 'cpu-loop-probe-v2');
  const spec = CPU_PROBE_V2_METHOD;
  const aluIterations = Math.max(1000, Math.trunc(options.iterationsPerSegmentPass ?? options.iterations ?? spec.aluIterationsPerPass));
  const scanPasses = Math.max(1, Math.trunc(options.scanPassesPerPass ?? spec.scanPassesPerPass));
  const segmentCount = Math.max(1, Math.trunc(options.segmentCount ?? spec.segmentCount));
  const passesPerSegment = Math.max(1, Math.trunc(options.passesPerSegment ?? spec.passesPerSegment));
  if (segmentCount % 2 === 0 || passesPerSegment % 2 === 0) {
    throw new Error(`runCpuLoopProbeV2 要求奇数 segmentCount 与 passesPerSegment，收到 K=${segmentCount}, S=${passesPerSegment}`);
  }
  const thresholdPct = Number(options.thresholdPct ?? spec.thresholdPct);
  const t0 = Date.now();
  const cpuTicks0 = readTotalCpuTicks();
  const tStartMs = nowMsMonotonic();
  const workload = options.workload || createCpuProbeWorkload(spec.workArrayLength, spec.workSeed);
  const runOne = () => {
    const s = nowMsMonotonic();
    workload.runPass(aluIterations, scanPasses);
    return +(nowMsMonotonic() - s).toFixed(3);
  };

  const warm = runCvGatedWarmup(runOne, spec);
  const segRun = runSegmentedPasses(runOne, { segmentCount, passesPerSegment });
  const segMedians = segRun.segments.map((s) => +Number(s.summary.value).toFixed(3));
  const medMs = +median(segMedians).toFixed(3);
  const deviationsPct = segMedians.map((t) => +(((t - medMs) / medMs) * 100).toFixed(2));
  const maxDeviationPct = +Math.max(...deviationsPct.map((x) => Math.abs(x))).toFixed(2);
  const baselineMs = Number(options.baselineMs);
  const pass = Number.isFinite(baselineMs) && baselineMs > 0
    ? Math.abs(medMs / baselineMs - 1) * 100 < thresholdPct
    : true;
  const hostLoadPctDuringProbe = cpuBusyPctBetween(cpuTicks0, readTotalCpuTicks());

  return {
    mode: 'node-cpu-workload-fixed-segmented-median-v2',
    method: spec.methodId,
    label,
    ts: new Date(t0).toISOString(),
    endedAt: new Date(t0 + Math.round(nowMsMonotonic() - tStartMs)).toISOString(),
    elapsedMs: +(nowMsMonotonic() - tStartMs).toFixed(2),
    iterations: aluIterations * scanPasses * passesPerSegment,
    aluIterationsPerPass: aluIterations,
    scanPassesPerPass: scanPasses,
    workArrayLength: workload.workLength,
    segmentCount,
    passesPerSegment,
    warmupRounds: warm.warmupRounds,
    warmupConverged: warm.warmupConverged,
    warmupCvPct: warm.warmupCvPct,
    warmupMinRounds: spec.warmupMinRounds,
    warmupMaxRounds: spec.warmupMaxRounds,
    warmupCvWindow: spec.warmupCvWindow,
    warmupCvMaxPct: +(spec.warmupCvMax * 100).toFixed(2),
    warmupWindowValuesMs: warm.warmupWindowValues.map((v) => +Number(v).toFixed(3)),
    timesMs: segMedians,
    segmentPassTimesMs: segRun.segments.map((s) => s.passes.map((p) => p.value)),
    segmentMediansMs: segMedians,
    primaryMs: medMs,
    primaryUs: +(medMs * 1000).toFixed(1),
    maxDeviationPct,
    thresholdPct,
    hostLoadPctDuringProbe,
    pass,
  };
}

export function runKernelStepProbeLegacy(options = {}) {
  const label = String(options.label || 'kernel-step-probe');
  const thresholdPct = Number(options.thresholdPct ?? 25);
  const paths = resolveKernelProbeAssetPaths(options);
  if (!kernelProbeAssetsAvailable(paths)) {
    const fb = runCpuLoopProbe({ ...options, label: `${label}-cpu-fallback`, method: PROBE_METHOD_LEGACY });
    return {
      ...fb,
      fallback: true,
      assetsAvailable: false,
      ratioValues: [],
      fallbackFrom: PROBE_METHOD_LEGACY,
      fallbackReason: 'kernel-probe-assets-unavailable',
    };
  }
  const { frames, mods, baseline, wasmVersion } = getKernelProbeAssets(paths, PROBE_ORDERS);
  const rounds = Math.max(10, Math.trunc(options.rounds ?? 35));
  const warmupRounds = Math.min(rounds - 1, Math.trunc(options.warmupRounds ?? 5));
  const t0 = Date.now();
  const tStartNs = hrtNs();
  const timesUs = new Float64Array(frames.length);

  function runOnce(name) {
    const api = new WebAssembly.Instance(mods[name], {}).exports;
    for (let i = 0; i < frames.length; i += 1) {
      const frame = frames[i];
      const ptr = api.alloc(frame.length);
      new Uint8Array(api.memory.buffer, ptr, frame.length).set(frame);
      const t = hrtNs();
      api.kernel_step(ptr, frame.length);
      timesUs[i] = (hrtNs() - t) / 1000;
    }
    return timesUs;
  }

  const samples = Object.fromEntries(PROBE_ORDERS.map((n) => [n, { timer: [], elixir: [], deck: [], battle: [], total: [] }]));
  for (let round = 0; round < rounds; round += 1) {
    const order = round % 2 === 0 ? PROBE_ORDERS : [...PROBE_ORDERS].reverse();
    for (const name of order) {
      const times = runOnce(name);
      if (round < warmupRounds) continue;
      samples[name].timer.push(sumIdx(times, IDX_TIMER));
      samples[name].elixir.push(sumIdx(times, IDX_ELIXIR));
      samples[name].deck.push(sumIdx(times, IDX_DECK));
      samples[name].battle.push(sumIdx(times, IDX_BATTLE));
      samples[name].total.push(sumIdx(times, IDX_IDLE16));
    }
  }
  const byVersion = {};
  for (const name of PROBE_ORDERS) {
    const s = samples[name];
    byVersion[name] = {
      runs: s.timer.length,
      timer9MedUs: +upperMedian(s.timer).toFixed(1),
      elixir3MedUs: +upperMedian(s.elixir).toFixed(1),
      deckUs: +upperMedian(s.deck).toFixed(1),
      battleUs: +upperMedian(s.battle).toFixed(1),
      idle16TotalUs: +upperMedian(s.total).toFixed(1),
      aggregate18Us: +(upperMedian(s.total) + upperMedian(s.deck) + upperMedian(s.battle)).toFixed(1),
    };
  }
  const current = byVersion[wasmVersion];
  const pairs = {
    timer9MedUs: [current.timer9MedUs, baseline.timer9MedUs],
    elixir3MedUs: [current.elixir3MedUs, baseline.elixir3MedUs],
    idle16TotalUs: [current.idle16TotalUs, baseline.idle16TotalUs],
    deckUs: [current.deckUs, baseline.deckUs],
    battleUs: [current.battleUs, baseline.battleUs],
    aggregate18Us: [current.aggregate18Us, baseline.aggregate18Us],
  };
  const ratios = Object.fromEntries(Object.entries(pairs).map(([k, [cur, base]]) => [k, +(cur / base).toFixed(4)]));
  const ratioValues = Object.values(ratios);
  const deviationsPct = Object.fromEntries(Object.entries(ratios).map(([k, r]) => [k, +((r - 1) * 100).toFixed(1)]));
  const maxDeviationPct = Math.max(...Object.values(deviationsPct).map((x) => Math.abs(x)));
  const lower = (100 - thresholdPct) / 100;
  const upper = (100 + thresholdPct) / 100;
  const pass = ratioValues.every((r) => r >= lower && r <= upper);
  const elapsedMs = +( (hrtNs() - tStartNs) / 1e6 ).toFixed(2);
  return {
    mode: 'kernel_step-38frame-41fca03-vs-405bc22',
    method: PROBE_METHOD_LEGACY,
    deviationBasis: 'current-upperMedian-vs-frozen-baseline-405bc22（非 post/pre 比值；post/pre 见 wrapper outerMeta.inLockPostDriftRatio）',
    label,
    ts: new Date(t0).toISOString(),
    endedAt: new Date(t0 + Math.round(elapsedMs)).toISOString(),
    elapsedMs,
    frames: frames.length,
    rounds,
    warmupRounds,
    byVersion,
    rawMeasuredSamplesUs: Object.fromEntries(PROBE_ORDERS.map((n) => [n, {
      timer9: samples[n].timer.map((v) => +v.toFixed(1)),
      elixir3: samples[n].elixir.map((v) => +v.toFixed(1)),
      idle16: samples[n].total.map((v) => +v.toFixed(1)),
      deck: samples[n].deck.map((v) => +v.toFixed(1)),
      battle: samples[n].battle.map((v) => +v.toFixed(1)),
      aggregate18: samples[n].total.map((v, i) => +(v + samples[n].deck[i] + samples[n].battle[i]).toFixed(1)),
    }])),
    current,
    baseline,
    ratios,
    ratioValues,
    deviationsPct,
    primaryUs: current.aggregate18Us,
    maxDeviationPct,
    thresholdPct,
    pass,
  };
}

export function runCpuLoopProbeLegacy({ label = 'cpu-loop-probe', iterations = 12000000, reps = 5 } = {}) {
  const t0 = Date.now();
  runLegacyCpuLoopOne(iterations);
  const timesMs = [];
  for (let i = 0; i < reps; i += 1) timesMs.push(runLegacyCpuLoopOne(iterations));
  const medMs = upperMedian(timesMs);
  const deviationsPct = timesMs.map((t) => +(((t - medMs) / medMs) * 100).toFixed(2));
  const maxDeviationPct = Math.max(...deviationsPct.map((x) => Math.abs(x)));
  return {
    mode: 'node-cpu-fixed-loop',
    method: PROBE_METHOD_LEGACY,
    label,
    ts: new Date(t0).toISOString(),
    elapsedMs: Date.now() - t0,
    iterations,
    timesMs,
    primaryMs: medMs,
    primaryUs: medMs * 1000,
    maxDeviationPct: +maxDeviationPct.toFixed(2),
    thresholdPct: 25,
    pass: true,
  };
}

export function runKernelStepProbe(options = {}) {
  const method = normalizeProbeMethod(options?.method);
  return method === PROBE_METHOD_LEGACY
    ? runKernelStepProbeLegacy(options)
    : runKernelStepProbeV2(options);
}

export function runCpuLoopProbe(options = {}) {
  const method = normalizeProbeMethod(options?.method);
  return method === PROBE_METHOD_LEGACY
    ? runCpuLoopProbeLegacy(options)
    : runCpuLoopProbeV2(options);
}

const CPU_PROBE_CHILD_MODES = Object.freeze({
  [PROBE_METHOD_SEGMENTED_V2]: 'node-cpu-workload-fixed-segmented-median-v2',
  [PROBE_METHOD_LEGACY]: 'node-cpu-fixed-loop',
});

export function parseCpuLoopProbeChildOutput(stdout, { expectedMethod = null, expectedLabel = null } = {}) {
  const text = typeof stdout === 'string' ? stdout.trim() : '';
  if (!text) throw new Error('cpu-probe-child stdout is empty');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`cpu-probe-child output is not valid JSON: ${e.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('cpu-probe-child JSON root must be an object');
  }
  if (typeof parsed.mode !== 'string' || !parsed.mode) throw new Error('cpu-probe-child missing mode');
  if (typeof parsed.method !== 'string' || !parsed.method) throw new Error('cpu-probe-child missing method');
  if (expectedMethod && parsed.method !== expectedMethod) {
    throw new Error(`cpu-probe-child method mismatch: expected ${expectedMethod}, got ${parsed.method}`);
  }
  const expectedMode = CPU_PROBE_CHILD_MODES[parsed.method];
  if (!expectedMode) throw new Error(`cpu-probe-child unknown method ${parsed.method}`);
  if (parsed.mode !== expectedMode) {
    throw new Error(`cpu-probe-child mode mismatch: method=${parsed.method} expects ${expectedMode}, got ${parsed.mode}`);
  }
  if (typeof parsed.label !== 'string' || !parsed.label) throw new Error('cpu-probe-child missing label');
  if (expectedLabel && parsed.label !== expectedLabel) {
    throw new Error(`cpu-probe-child label mismatch: expected ${expectedLabel}, got ${parsed.label}`);
  }
  if (typeof parsed.primaryMs !== 'number' || !Number.isFinite(parsed.primaryMs) || parsed.primaryMs <= 0) {
    throw new Error('cpu-probe-child invalid primaryMs: must be a finite positive number');
  }
  if (typeof parsed.primaryUs !== 'number' || !Number.isFinite(parsed.primaryUs) || parsed.primaryUs <= 0) {
    throw new Error('cpu-probe-child invalid primaryUs: must be a finite positive number');
  }
  if (typeof parsed.maxDeviationPct !== 'number' || !Number.isFinite(parsed.maxDeviationPct) || parsed.maxDeviationPct < 0) {
    throw new Error('cpu-probe-child invalid maxDeviationPct: must be a finite non-negative number');
  }
  if (typeof parsed.pass !== 'boolean') {
    throw new Error('cpu-probe-child invalid pass: must be a boolean');
  }
  const hasHostLoad = Object.prototype.hasOwnProperty.call(parsed, 'hostLoadPctDuringProbe') && parsed.hostLoadPctDuringProbe !== undefined;
  if (!hasHostLoad) {
    // legacy 探针输出本身不含 hostLoadPctDuringProbe（保持冻结 JSON 结构不变）；v2 必须显式给出
    if (parsed.method === PROBE_METHOD_SEGMENTED_V2) {
      throw new Error('cpu-probe-child missing hostLoadPctDuringProbe: must be a finite number or null');
    }
  } else if (parsed.hostLoadPctDuringProbe !== null
    && (typeof parsed.hostLoadPctDuringProbe !== 'number' || !Number.isFinite(parsed.hostLoadPctDuringProbe))) {
    throw new Error('cpu-probe-child invalid hostLoadPctDuringProbe: must be a finite number or null');
  }
  if (!Array.isArray(parsed.timesMs) || parsed.timesMs.length === 0) {
    throw new Error('cpu-probe-child invalid timesMs: must be a non-empty array');
  }
  if (!parsed.timesMs.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    throw new Error('cpu-probe-child invalid timesMs: every element must be a finite number');
  }
  if (parsed.thresholdPct !== CPU_PROBE_V2_METHOD.thresholdPct) {
    throw new Error(`cpu-probe-child thresholdPct must stay frozen at ${CPU_PROBE_V2_METHOD.thresholdPct}, got ${parsed.thresholdPct}`);
  }
  if (parsed.method === PROBE_METHOD_SEGMENTED_V2) {
    const frozen = [
      ['aluIterationsPerPass', CPU_PROBE_V2_METHOD.aluIterationsPerPass],
      ['scanPassesPerPass', CPU_PROBE_V2_METHOD.scanPassesPerPass],
      ['workArrayLength', CPU_PROBE_V2_METHOD.workArrayLength],
      ['segmentCount', CPU_PROBE_V2_METHOD.segmentCount],
      ['passesPerSegment', CPU_PROBE_V2_METHOD.passesPerSegment],
    ];
    for (const [key, expected] of frozen) {
      if (parsed[key] !== expected) {
        throw new Error(`cpu-probe-child frozen parameter ${key} mismatch: expected ${expected}, got ${parsed[key]}`);
      }
    }
  }
  return parsed;
}

export function runCpuLoopProbeInFreshProcess(options = {}) {
  const label = String(options.label || 'cpu-loop-probe-v2');
  const method = normalizeProbeMethod(options.method);
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Math.trunc(Number(options.timeoutMs))
    : 120000;
  const childScriptPath = options.childScriptPath
    ? path.resolve(String(options.childScriptPath))
    : fileURLToPath(new URL('./cpu-probe-child.mjs', import.meta.url));
  const nodeExecutable = options.nodeExecutable ? String(options.nodeExecutable) : process.execPath;
  let result;
  try {
    result = spawnSync(nodeExecutable, [childScriptPath, label, method], {
      cwd: options.cwd || process.cwd(),
      env: options.env || process.env,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (e) {
    return {
      ok: false,
      probe: null,
      error: `cpu-probe-child spawn failed: ${String(e && e.message || e)}`,
      exitCode: null,
      signal: null,
      timedOut: false,
      childPid: null,
      stderrSnippet: '',
    };
  }
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const stderr = typeof result.stderr === 'string' ? result.stderr : '';
  const stderrSnippet = stderr.trim().slice(-400);
  const childPid = Number.isInteger(result.pid) && result.pid > 0 ? result.pid : null;
  const stderrSuffix = stderrSnippet ? ` (stderr: ${stderrSnippet})` : '';
  if (result.error) {
    const timedOut = result.error.code === 'ETIMEDOUT';
    const error = timedOut
      ? `cpu-probe-child timeout after ${timeoutMs}ms${stderrSuffix}`
      : `cpu-probe-child spawn error: ${result.error.message}${stderrSuffix}`;
    return {
      ok: false,
      probe: null,
      error,
      exitCode: typeof result.status === 'number' ? result.status : null,
      signal: result.signal || null,
      timedOut,
      childPid,
      stderrSnippet,
    };
  }
  if (result.signal) {
    return {
      ok: false,
      probe: null,
      error: `cpu-probe-child killed by signal ${result.signal}${stderrSuffix}`,
      exitCode: null,
      signal: result.signal,
      timedOut: false,
      childPid,
      stderrSnippet,
    };
  }
  if (result.status !== 0) {
    return {
      ok: false,
      probe: null,
      error: `cpu-probe-child exited with code ${result.status}${stderrSuffix}`,
      exitCode: result.status,
      signal: null,
      timedOut: false,
      childPid,
      stderrSnippet,
    };
  }
  try {
    const probe = parseCpuLoopProbeChildOutput(stdout, { expectedMethod: method, expectedLabel: label });
    return { ok: true, probe, error: null, exitCode: 0, signal: null, timedOut: false, childPid, stderrSnippet };
  } catch (e) {
    return {
      ok: false,
      probe: null,
      error: `cpu-probe-child output rejected: ${String(e && e.message || e)}`,
      exitCode: result.status,
      signal: null,
      timedOut: false,
      childPid,
      stderrSnippet,
    };
  }
}

export function sampleLoadAverageSync({ seconds = 0 } = {}) {
  const read = () => {
    let idle = 0;
    let total = 0;
    for (const c of os.cpus()) {
      const t = c.times || {};
      idle += Number(t.idle) || 0;
      total += (Number(t.user) || 0) + (Number(t.nice) || 0) + (Number(t.sys) || 0) + (Number(t.idle) || 0) + (Number(t.irq) || 0);
    }
    return { idle, total };
  };
  const a = read();
  if (seconds > 0) {
    const spinUntil = Date.now() + seconds * 1000;
    while (Date.now() < spinUntil) { /* caller should prefer async */ }
  }
  const b = read();
  const dt = b.total - a.total;
  const di = b.idle - a.idle;
  const load = dt > 0 ? +(Math.max(0, Math.min(100, 100 * (1 - di / dt)))).toFixed(2) : null;
  return { ts: new Date().toISOString(), loadPct: load };
}

export async function sampleLoadAverage({ label = '', seconds = 2 } = {}) {
  const t0 = Date.now();
  const read = () => {
    let idle = 0;
    let total = 0;
    for (const c of os.cpus()) {
      const t = c.times || {};
      idle += Number(t.idle) || 0;
      total += (Number(t.user) || 0) + (Number(t.nice) || 0) + (Number(t.sys) || 0) + (Number(t.idle) || 0) + (Number(t.irq) || 0);
    }
    return { idle, total };
  };
  const pct = (x, y) => {
    const dt = y.total - x.total;
    const di = y.idle - x.idle;
    return dt > 0 ? +(Math.max(0, Math.min(100, 100 * (1 - di / dt)))).toFixed(2) : null;
  };
  const half = Math.max(250, Math.round((seconds * 1000) / 2));
  const s0 = read();
  await new Promise((r) => setTimeout(r, half));
  const s1 = read();
  await new Promise((r) => setTimeout(r, half));
  const s2 = read();
  const l1 = pct(s0, s1);
  const l2 = pct(s1, s2);
  const vals = [l1, l2].filter((x) => x !== null);
  return {
    label,
    ts: new Date(t0).toISOString(),
    loadPct: vals.length ? [l1, l2] : [],
    loadAvg: vals.length ? +(vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2) : null,
    loadMaxSubwindow: vals.length ? Math.max(...vals) : null,
  };
}
