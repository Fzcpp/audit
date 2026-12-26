#!/usr/bin/env node
/**
 * 正式干净窗锁协议驱动（docs/06 §4 / §4.3，M378）。
 *
 * 把干净窗协议原语（tools/harness/clean-window.mjs）与 M360/M369 正式窗编排器
 * 之间的“外层锁协议闭环”补齐为纯 Node、可注入、可测试的驱动：
 *
 *   preLock 探针（锁外，< preLock tolerance）
 *     → drain（默认 15s 轮询，连续 2 轮干净且间隔 ≥5s，最长 25min；lock/slots/chrome 均 0）
 *     → atomic wx 创建 chrome.lock（owner/task/pid/token/start/quiet/slotsBeforeLock/chromeBeforeLock）
 *     → 锁后复查（slots/chrome 非 0 即 abort 并按归属 rename 释放）
 *     → preWindow 探针（锁内、相对冻结基线 ±25%）
 *     → runInWindow 注入回调（串联 M360/M369 编排器的窗内测量驱动或其它窗内任务；
 *       超时/抛错 fail-closed）
 *     → postWindow 探针（锁内、相对冻结基线 ±25%，并计算 inLock post/pre 漂移比）
 *     → 负载聚合（load < 60%）
 *     → postChromeCount（持锁等待 chrome 归零，最多 15s）
 *     → 按 pid+token 归属 rename 释放（`.released-<ts>`，绝不删除、绝不动外来锁）
 *     → 27 字段 outerMeta + computeWindowValid / evaluateCleanWindow 双复核
 *
 * 注入边界（全部 I/O 与时间源可注入）：
 *   fs           node:fs 兼容对象（existsSync/readFileSync/openSync/closeSync/renameSync/
 *                readdirSync/writeFileSync|writeSync）；driver 自身绝不调用 unlink/rm
 *   probeChrome  async (ctx) => number | processes[] | { totalChrome, ownChrome, foreignChrome }
 *   listSlots    (slotsDir) => string[]（缺省由注入 fs 按 clean-window 同口径过滤）
 *   runProbes    async (phase, ctx)（preLock / preWindow / postWindow；可返回 number|number[]|{values}|{value}）
 *   runOuterProbe（可选）async (phase, ctx)（outerPre / outerPost；锁外 post/pre 漂移比）
 *   runHostLoad  （可选）async (phase, ctx)
 *   runInWindow  async (ctx) => 窗内任务结果（见下）
 *   now / sleep / setTimeout / clearTimeout / token / pid
 *
 * 安全边界：
 *   - 必须显式传 teamDir 或 lockPath + slotsDir；绝不默认解析真实 `.team/`。
 *   - 纯 Node：不启动浏览器、不写 reports/、不改任何硬门阈值（调用方只能收紧，
 *     阈值一律被 clamp 回 clean-window / src/perf-gate 默认硬门）。
 *   - 不伪造任何窗口数字：探针/负载/context/pageErrors/sampleCounts/退出码缺失时
 *     保持 null/false，windowValid 必然 false（fail-closed）。
 *   - 任何锁后异常路径（探针抛错、窗内任务抛错/超时、驱动内部异常）都在 finally
 *     中按归属释放锁并返回结构化结果；释放只 rename，绝不删除。
 *
 * 27 字段 outerMeta 与 wrapper.mjs / M344 validateColdDeckOuterMeta /
 * M339 tools/m2/formal-gate-schema.mjs validateOuterMeta / M360 verifyWindowOuterMeta /
 * M369 verifyM1WindowOuterMeta 兼容（字段来源 single-source：
 * M1_FORMAL_REQUIRED_OUTER_META_FIELDS）。
 *
 * 窗内任务结果契约（runInWindow 返回值）：可返回任意对象；驱动只读取以下自有字段
 * （缺字段保持 null/false，绝不补 0 假绿）：
 *   exitCode | scriptExitCode  number≥0（否则按 ok/formalPass/overallPass 布尔映射 0/1）
 *   ok                       boolean（无 exitCode 时 ok ? 0 : 1）
 *   fatalError               非空字符串/true → 记录 fatalError
 *   pageErrorsTotal | pageErrors  number | array
 *   contextsOpenAtEnd | openContextsAtEnd  number
 *   openContextsAfterClose   number
 *   contextLeakMax           number（缺省且两 context 数均给出时取 max）
 *   contextTrackingValid     boolean
 *   functionalPass | functionalOk  boolean
 *   sampleCounts             { 'cold-deck', 'cold-battle', 'steady-deck', 'steady-battle', ... }
 *   loadSamples | hostLoadSamples | loadSample   number | number[]
 *   lockMissingDuringRunCount  number≥0（与本驱动巡检计数取 max）
 *   foreignChromeMax         number≥0（与本驱动探针取 max）
 *   foreignProbeInvalid / foreignAccountingConsistent / foreignLockDetected  boolean
 *   lockHeldThroughout / lockHeldThroughoutOuterRun  boolean（false 即视为锁失效）
 *   browserRootPid | rootPid number（后续 foreign 归属用）
 *
 * 与 M360/M369 串联说明：M360/M369 的 outer-meta 阶段要求读取“窗口结束并释放后”的
 * 最终 outerMeta；因此推荐把编排器的窗内测量驱动（或 runner 子进程）放进 runInWindow，
 * 驱动返回的 outerMeta 直接交给编排器的 readOuterMeta / verify*WindowOuterMeta。
 */

import fsDefault from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  CLEAN_WINDOW_DEFAULTS,
  aggregateProbeValues,
  computeWindowValid,
  evaluateProbeDeviation,
  formatLockContent,
  lockMatchesOwner,
  normalizeChromeProbeResult,
  parseLockContent,
  waitForChromeZero,
} from './clean-window.mjs';
import { evaluateCleanWindow, DEFAULT_WINDOW_POLICY } from '../../src/perf-gate/window-validator.mjs';
import { M1_FORMAL_REQUIRED_OUTER_META_FIELDS } from '../m1/formal-gate-schema.mjs';

export const FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION = 1;
export const FORMAL_WINDOW_LOCK_DRIVER_TOOL = 'audit-formal-window-lock-driver';

export const FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS = M1_FORMAL_REQUIRED_OUTER_META_FIELDS;

export const FORMAL_WINDOW_LOCK_DEFAULTS = Object.freeze({
  drainPollMs: CLEAN_WINDOW_DEFAULTS.drainPollMs,
  drainMaxMs: CLEAN_WINDOW_DEFAULTS.drainMaxMs,
  drainConsecutiveClean: CLEAN_WINDOW_DEFAULTS.drainConsecutiveClean,
  drainMinCleanIntervalMs: CLEAN_WINDOW_DEFAULTS.drainMinCleanIntervalMs,
  preLockProbeMaxDeviation: CLEAN_WINDOW_DEFAULTS.preLockProbeMaxDeviation,
  windowProbeMaxDeviation: CLEAN_WINDOW_DEFAULTS.windowProbeMaxDeviation,
  prePostDriftThreshold: CLEAN_WINDOW_DEFAULTS.prePostDriftThreshold,
  loadMaxPct: CLEAN_WINDOW_DEFAULTS.loadMaxPct,
  healthPollMs: CLEAN_WINDOW_DEFAULTS.healthPollMs,
  postChromeWaitMs: CLEAN_WINDOW_DEFAULTS.postChromeWaitMs,
  postChromePollMs: CLEAN_WINDOW_DEFAULTS.postChromePollMs,
  inWindowTimeoutMs: 0,
});

export const FORMAL_WINDOW_LOCK_EXIT_CODES = Object.freeze({
  SUCCESS: 0,
  IN_WINDOW_ERROR: 1,
  OUTER_PROBE_FAILED: 94,
  PRE_LOCK_PROBE_FAILED: 95,
  DRIVER_ERROR: 96,
  POST_LOCK_NOT_CLEAN: 97,
  LOCK_CREATE_FAILED: 98,
  DRAIN_TIMEOUT: 99,
  INTERRUPTED: 130,
  IN_WINDOW_TIMEOUT: 124,
  WINDOW_PROBE_FAILED: 93,
});

const PROBE_AGGREGATE_MODES = new Set(['median', 'mean', 'min', 'max', 'first', 'single']);

const NOT_ATTEMPTED_RELEASE = Object.freeze({
  released: false,
  code: 'NOT_ATTEMPTED',
  lockExistsAfterRelease: null,
  foreignLock: false,
  releasedPath: null,
  mode: 'rename',
});

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function messageOf(err) {
  if (err && typeof err.message === 'string' && err.message.length > 0) return err.message;
  try {
    return String(err);
  } catch {
    return 'unknown-error';
  }
}

// 上限阈值只准收紧，绝不放宽（与 clean-window.mjs 同口径）。
function clampUpperThreshold(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return value < fallback ? value : fallback;
}

function positiveOrFallback(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeOrFallback(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function nonNegativeIntOrFallback(value, fallback) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  if (!Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
    Object.freeze(value);
  }
  return value;
}

function safeExists(fsImpl, targetPath) {
  try {
    return fsImpl.existsSync(targetPath) === true;
  } catch {
    return null;
  }
}

function safeExistsFailClosed(fsImpl, targetPath) {
  try {
    return fsImpl.existsSync(targetPath) === true;
  } catch {
    return true;
  }
}

function safeNow(nowFn, fallback = 0) {
  try {
    const v = nowFn();
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Lock file I/O (injectable fs; create with 'wx', release by ownership rename)
// ---------------------------------------------------------------------------

function readLockFileWithFs(fsImpl, lockPath) {
  try {
    const content = fsImpl.readFileSync(lockPath, 'utf8');
    const lock = parseLockContent(content);
    return { exists: true, path: lockPath, content, lock, error: lock ? null : 'LOCK_UNPARSEABLE' };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, path: lockPath, content: null, lock: null, error: null };
    }
    return { exists: false, path: lockPath, content: null, lock: null, error: messageOf(err) };
  }
}

function nextFreePath(fsImpl, basePath) {
  let candidate = basePath;
  let suffix = 1;
  while (safeExists(fsImpl, candidate) === true && suffix < 10000) {
    candidate = `${basePath}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function createLockWithFs(fsImpl, {
  lockPath, owner, task, pid, token, startMs, quiet, slotsBeforeLock, chromeBeforeLock,
}) {
  const startIso = new Date(startMs).toISOString();
  const content = formatLockContent({
    owner,
    task,
    pid,
    token,
    startMs,
    startIso,
    quiet,
    slotsBeforeLock,
    chromeBeforeLock,
  });
  let fd;
  try {
    fd = fsImpl.openSync(lockPath, 'wx');
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      return { ok: false, code: 'LOCK_EXISTS', message: `lock already exists: ${lockPath}`, lockPath };
    }
    return { ok: false, code: 'LOCK_OPEN_FAILED', message: messageOf(err), lockPath };
  }
  try {
    if (typeof fsImpl.writeFileSync === 'function') {
      fsImpl.writeFileSync(fd, content, 'utf8');
    } else {
      fsImpl.writeSync(fd, content, 0, 'utf8');
    }
  } catch (err) {
    try { fsImpl.closeSync(fd); } catch { /* ignore */ }
    // 绝不删除：写坏的部分锁改名归档为 .failed-<ts>，保留证据。
    const failedPath = nextFreePath(fsImpl, `${lockPath}.failed-${startMs}`);
    try { fsImpl.renameSync(lockPath, failedPath); } catch { /* ignore */ }
    return { ok: false, code: 'LOCK_WRITE_FAILED', message: messageOf(err), lockPath };
  }
  try { fsImpl.closeSync(fd); } catch { /* ignore */ }
  return {
    ok: true,
    code: 'LOCK_CREATED',
    lockPath,
    owner,
    task,
    pid,
    token,
    startMs,
    startIso,
    quiet,
    slotsBeforeLock,
    chromeBeforeLock,
    content,
  };
}

function releaseLockByOwnership(fsImpl, lockPath, { pid, token, nowFn }) {
  const read = readLockFileWithFs(fsImpl, lockPath);
  if (!read.exists) {
    return { released: false, code: 'LOCK_MISSING', lockExistsAfterRelease: safeExists(fsImpl, lockPath), foreignLock: false, releasedPath: null, mode: 'rename' };
  }
  if (!read.lock) {
    return { released: false, code: 'LOCK_UNREADABLE', lockExistsAfterRelease: safeExists(fsImpl, lockPath), foreignLock: true, releasedPath: null, mode: 'rename' };
  }
  if (!lockMatchesOwner(read.lock, { pid, token })) {
    return {
      released: false,
      code: 'FOREIGN_LOCK',
      lockExistsAfterRelease: safeExists(fsImpl, lockPath),
      foreignLock: true,
      releasedPath: null,
      mode: 'rename',
    };
  }
  let ts;
  try {
    ts = nowFn();
  } catch {
    ts = Date.now();
  }
  if (typeof ts !== 'number' || !Number.isFinite(ts)) ts = Date.now();
  const releasedPath = nextFreePath(fsImpl, `${lockPath}.released-${ts}`);
  try {
    fsImpl.renameSync(lockPath, releasedPath);
  } catch (err) {
    return {
      released: false,
      code: 'RENAME_FAILED',
      lockExistsAfterRelease: safeExists(fsImpl, lockPath),
      foreignLock: false,
      releasedPath: null,
      mode: 'rename',
      message: messageOf(err),
    };
  }
  return {
    released: true,
    code: 'RELEASED',
    lockExistsAfterRelease: safeExists(fsImpl, lockPath),
    foreignLock: false,
    releasedPath,
    mode: 'rename',
  };
}

function listActiveSlotsWithFs(fsImpl, slotsDir) {
  if (!slotsDir) return [];
  let entries;
  try {
    entries = fsImpl.readdirSync(slotsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];
  const active = [];
  for (const ent of entries) {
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
      }
    } else {
      continue;
    }
    if (typeof name !== 'string' || name.length === 0) continue;
    const lower = name.toLowerCase();
    if (name.startsWith('.')) continue;
    if (lower.includes('released')) continue;
    if (lower.startsWith('readme') || lower.includes('v5-cleanup') || lower.includes('cleanup')) continue;
    if (!isFileLike) continue;
    active.push(name);
  }
  active.sort();
  return active;
}

function countSlotsSafe(fsImpl, slotsDir, listSlotsFn) {
  try {
    if (typeof listSlotsFn === 'function') {
      const listed = listSlotsFn(slotsDir);
      return Array.isArray(listed) ? listed.length : null;
    }
    return listActiveSlotsWithFs(fsImpl, slotsDir).length;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Chrome probe normalization
// ---------------------------------------------------------------------------

async function probeChromeNormalized(probeChrome, ctx) {
  if (typeof probeChrome !== 'function') {
    return { valid: false, totalChrome: null, ownChrome: null, foreignChrome: null, error: 'probeChrome is not a function' };
  }
  try {
    const value = await probeChrome(ctx);
    const rootPid = ctx && ctx.rootPid !== undefined ? ctx.rootPid : null;
    const normalized = normalizeChromeProbeResult(value, { rootPid });
    return { ...normalized, error: normalized.valid ? null : 'INVALID_PROBE_RESULT' };
  } catch (err) {
    return { valid: false, totalChrome: null, ownChrome: null, foreignChrome: null, error: messageOf(err) };
  }
}

// ---------------------------------------------------------------------------
// Probe raw normalization / evaluation (mirrors clean-window semantics)
// ---------------------------------------------------------------------------

function normalizeProbeRaw(raw) {
  if (raw === undefined || raw === null) return { provided: false, values: [] };
  if (typeof raw === 'number') return { provided: true, values: [raw] };
  if (Array.isArray(raw)) return { provided: true, values: raw.slice() };
  if (typeof raw === 'object' && raw.values !== undefined) {
    return { provided: true, values: Array.isArray(raw.values) ? raw.values.slice() : [raw.values] };
  }
  if (typeof raw === 'object' && raw.value !== undefined) {
    return { provided: true, values: [raw.value] };
  }
  return { provided: true, values: [raw] };
}

function emptyProbeResult(tolerance) {
  return {
    provided: false,
    values: [],
    value: null,
    ratio: null,
    ratioValues: [],
    rawRatios: [],
    deviation: null,
    deviationPct: null,
    pass: false,
    tolerance,
  };
}

function evaluateProbeRaw(raw, baseline, tolerance, aggregate, { strict = false } = {}) {
  const normalized = normalizeProbeRaw(raw);
  if (!normalized.provided) return emptyProbeResult(tolerance);
  let agg = null;
  try {
    agg = aggregateProbeValues(normalized.values, aggregate);
  } catch {
    agg = null;
  }
  const dev = evaluateProbeDeviation(agg, baseline);
  const ratio = dev ? dev.ratio : null;
  const rawRatios = normalized.values.map((v) => (
    typeof v === 'number' && Number.isFinite(v) && v > 0 && typeof baseline === 'number' && Number.isFinite(baseline) && baseline > 0
      ? v / baseline
      : null
  ));
  const pass = dev !== null && (strict === true ? dev.deviation < tolerance : dev.deviation <= tolerance);
  return {
    provided: true,
    values: normalized.values.slice(),
    value: agg,
    ratio,
    ratioValues: ratio !== null ? [ratio] : [],
    rawRatios,
    deviation: dev ? dev.deviation : null,
    deviationPct: dev ? dev.deviationPct : null,
    pass,
    tolerance,
  };
}

function probeMetaEntry(result) {
  if (!result || result.provided !== true) return null;
  return {
    provided: true,
    pass: result.pass === true,
    value: result.value,
    ratio: result.ratio,
    ratioValues: result.ratioValues.slice(),
    rawRatioValues: result.rawRatios.slice(),
    sampleValues: result.values.slice(),
    maxDeviationPct: result.deviationPct,
    tolerancePct: result.tolerance * 100,
  };
}

function ratiosWithinPolicy(ratioValues) {
  if (!Array.isArray(ratioValues) || ratioValues.length === 0) return false;
  for (const r of ratioValues) {
    if (typeof r !== 'number' || !Number.isFinite(r)) return false;
    if (r < DEFAULT_WINDOW_POLICY.probeRatioMin || r > DEFAULT_WINDOW_POLICY.probeRatioMax) return false;
  }
  return true;
}

async function collectProbeValue(provider, phase, ctx) {
  if (typeof provider === 'function') return await provider(phase, ctx);
  if (provider && typeof provider === 'object' && phase in provider) return provider[phase];
  return undefined;
}

function evaluateOuterProbeRaw(raw, aggregate) {
  const normalized = normalizeProbeRaw(raw);
  if (!normalized.provided) return { provided: false, value: null, values: [], valid: false };
  let agg = null;
  try {
    agg = aggregateProbeValues(normalized.values, aggregate);
  } catch {
    agg = null;
  }
  const valid = typeof agg === 'number' && Number.isFinite(agg) && agg > 0;
  return { provided: true, value: valid ? agg : null, values: normalized.values.slice(), valid };
}

function collectLoadValues(raw) {
  if (raw === undefined || raw === null) return [];
  if (typeof raw === 'number') return [raw];
  if (Array.isArray(raw)) return raw.flatMap((v) => collectLoadValues(v));
  if (typeof raw === 'object') {
    for (const key of ['loadSamples', 'hostLoadSamples', 'samples', 'values']) {
      if (raw[key] !== undefined) return collectLoadValues(raw[key]);
    }
    if (raw.loadAvgPct !== undefined) return [raw.loadAvgPct];
    if (raw.loadPct !== undefined) return [raw.loadPct];
  }
  return [raw];
}

// ---------------------------------------------------------------------------
// Drain loop (injectable fs / probe / clock; identical gate to clean-window)
// ---------------------------------------------------------------------------

async function drainWithFs({
  fsImpl, lockPath, slotsDir, probeChrome, listSlotsFn, nowFn, sleepFn,
  pollMs, maxWaitMs, requiredClean, minCleanIntervalMs, onSample, rootPid, maxRounds,
}) {
  const startMs = safeNow(nowFn);
  let cleanStreak = 0;
  let firstCleanAt = null;
  let lastCleanAt = null;
  let round = 0;
  const samples = [];
  try {
    for (;;) {
      const t = safeNow(nowFn, startMs);
      const lockExists = safeExistsFailClosed(fsImpl, lockPath);
      const listed = countSlotsSafe(fsImpl, slotsDir, listSlotsFn);
      const activeSlots = typeof listed === 'number' ? listed : null;
      const probe = await probeChromeNormalized(probeChrome, { phase: 'drain', round, rootPid });
      const chromeProcs = probe.valid ? probe.totalChrome : null;
      const sample = {
        round,
        t,
        elapsedMs: t - startMs,
        lockExists,
        activeSlots,
        chromeProcs,
        chromeProbeValid: probe.valid === true,
        chromeProbeError: probe.error || null,
      };
      samples.push(sample);
      if (typeof onSample === 'function') {
        try { onSample(sample); } catch { /* ignore callback error */ }
      }
      const clean = !lockExists && activeSlots === 0 && chromeProcs === 0;
      if (clean) {
        if (cleanStreak === 0) firstCleanAt = t;
        cleanStreak += 1;
        lastCleanAt = t;
      } else {
        cleanStreak = 0;
        firstCleanAt = null;
        lastCleanAt = null;
      }
      const intervalOk = requiredClean <= 1 || (firstCleanAt !== null && (t - firstCleanAt) >= minCleanIntervalMs);
      if (clean && cleanStreak >= requiredClean && intervalOk) {
        return {
          ok: true,
          code: 'DRAINED',
          drainTimedOut: false,
          samples,
          rounds: round + 1,
          elapsedMs: t - startMs,
          lastSample: sample,
          cleanSinceMs: firstCleanAt,
          cleanUntilMs: lastCleanAt,
        };
      }
      if (t - startMs >= maxWaitMs) {
        return {
          ok: false,
          code: 'DRAIN_TIMEOUT',
          drainTimedOut: true,
          samples,
          rounds: round + 1,
          elapsedMs: t - startMs,
          lastSample: sample,
          cleanSinceMs: firstCleanAt,
        };
      }
      round += 1;
      if (round > maxRounds) {
        return {
          ok: false,
          code: 'DRAIN_MAX_ROUNDS',
          drainTimedOut: true,
          samples,
          rounds: round,
          elapsedMs: safeNow(nowFn, startMs) - startMs,
          lastSample: sample,
        };
      }
      const remaining = maxWaitMs - (safeNow(nowFn, startMs) - startMs);
      const waitMs = Math.max(0, Math.min(pollMs, remaining > 0 ? remaining : 0));
      if (waitMs > 0) await sleepFn(waitMs);
    }
  } catch (err) {
    return {
      ok: false,
      code: 'DRAIN_ERROR',
      drainTimedOut: false,
      samples,
      rounds: round + 1,
      elapsedMs: Math.max(0, safeNow(nowFn, startMs) - startMs),
      lastSample: samples[samples.length - 1] || null,
      error: messageOf(err),
    };
  }
}

// ---------------------------------------------------------------------------
// In-window result extraction (never fabricates missing fields)
// ---------------------------------------------------------------------------

function ownField(obj, key) {
  if (!obj || typeof obj !== 'object') return undefined;
  try {
    return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function readNonNegInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function readBool(value) {
  return typeof value === 'boolean' ? value : null;
}

function extractSampleCounts(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  let keys;
  try {
    keys = Object.keys(raw);
  } catch {
    return null;
  }
  for (const key of keys) {
    let value;
    try { value = raw[key]; } catch { continue; }
    if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean' || value === null) {
      out[key] = value;
    }
  }
  return out;
}

function extractInWindowOutcome(rawResult) {
  const out = {
    scriptExitCode: null,
    fatalError: null,
    pageErrorsTotal: null,
    contextsOpenAtEnd: null,
    openContextsAfterClose: null,
    contextLeakMax: null,
    contextTrackingValid: null,
    functionalPass: null,
    sampleCounts: null,
    loadSamples: [],
    lockMissingDuringRunCount: null,
    foreignChromeMax: null,
    foreignProbeInvalid: false,
    foreignAccountingConsistent: null,
    foreignLockDetected: false,
    lockHeldThroughout: null,
    browserRootPid: null,
  };
  if (!rawResult || typeof rawResult !== 'object') return out;

  const exitRaw = ownField(rawResult, 'exitCode');
  const scriptExitRaw = ownField(rawResult, 'scriptExitCode');
  if (readNonNegInt(exitRaw) !== null) out.scriptExitCode = readNonNegInt(exitRaw);
  else if (readNonNegInt(scriptExitRaw) !== null) out.scriptExitCode = readNonNegInt(scriptExitRaw);
  else {
    const okBool = readBool(ownField(rawResult, 'ok'));
    const formalBool = readBool(ownField(rawResult, 'formalPass'));
    const overallBool = readBool(ownField(rawResult, 'overallPass'));
    if (okBool !== null) out.scriptExitCode = okBool ? 0 : 1;
    else if (formalBool !== null) out.scriptExitCode = formalBool ? 0 : 1;
    else if (overallBool !== null) out.scriptExitCode = overallBool ? 0 : 1;
  }

  const fatalRaw = ownField(rawResult, 'fatalError');
  if (typeof fatalRaw === 'string' && fatalRaw.length > 0) out.fatalError = fatalRaw;
  else if (fatalRaw === true) out.fatalError = 'in-window task reported fatalError=true';

  const pageErrorsRaw = ownField(rawResult, 'pageErrorsTotal');
  const pageErrorsField = ownField(rawResult, 'pageErrors');
  if (readNonNegInt(pageErrorsRaw) !== null) out.pageErrorsTotal = readNonNegInt(pageErrorsRaw);
  else if (Array.isArray(pageErrorsField)) out.pageErrorsTotal = pageErrorsField.length;
  else if (readNonNegInt(pageErrorsField) !== null) out.pageErrorsTotal = readNonNegInt(pageErrorsField);

  const ctxEndRaw = ownField(rawResult, 'contextsOpenAtEnd');
  const ctxEndAlt = ownField(rawResult, 'openContextsAtEnd');
  if (readNonNegInt(ctxEndRaw) !== null) out.contextsOpenAtEnd = readNonNegInt(ctxEndRaw);
  else if (readNonNegInt(ctxEndAlt) !== null) out.contextsOpenAtEnd = readNonNegInt(ctxEndAlt);

  const ctxAfterRaw = ownField(rawResult, 'openContextsAfterClose');
  if (readNonNegInt(ctxAfterRaw) !== null) out.openContextsAfterClose = readNonNegInt(ctxAfterRaw);

  const leakRaw = ownField(rawResult, 'contextLeakMax');
  if (readNonNegInt(leakRaw) !== null) out.contextLeakMax = readNonNegInt(leakRaw);
  else if (out.openContextsAfterClose !== null && out.contextsOpenAtEnd !== null) {
    out.contextLeakMax = Math.max(out.openContextsAfterClose, out.contextsOpenAtEnd);
  }

  out.contextTrackingValid = readBool(ownField(rawResult, 'contextTrackingValid'));
  const fnPass = readBool(ownField(rawResult, 'functionalPass'));
  const fnOk = readBool(ownField(rawResult, 'functionalOk'));
  out.functionalPass = fnPass !== null ? fnPass : fnOk;

  out.sampleCounts = extractSampleCounts(ownField(rawResult, 'sampleCounts'));

  const lockMissingRaw = ownField(rawResult, 'lockMissingDuringRunCount');
  out.lockMissingDuringRunCount = readNonNegInt(lockMissingRaw);

  const foreignMaxRaw = ownField(rawResult, 'foreignChromeMax');
  out.foreignChromeMax = readNonNegInt(foreignMaxRaw);

  if (ownField(rawResult, 'foreignProbeInvalid') === true) out.foreignProbeInvalid = true;
  const foreignConsistent = readBool(ownField(rawResult, 'foreignAccountingConsistent'));
  if (foreignConsistent !== null) out.foreignAccountingConsistent = foreignConsistent;
  if (ownField(rawResult, 'foreignLockDetected') === true) out.foreignLockDetected = true;

  const heldRaw = readBool(ownField(rawResult, 'lockHeldThroughout'));
  const heldOuterRaw = readBool(ownField(rawResult, 'lockHeldThroughoutOuterRun'));
  if (heldRaw === false || heldOuterRaw === false) out.lockHeldThroughout = false;
  else if (heldRaw === true || heldOuterRaw === true) out.lockHeldThroughout = true;

  const rootRaw = ownField(rawResult, 'browserRootPid');
  const rootAlt = ownField(rawResult, 'rootPid');
  if (typeof rootRaw === 'number' && Number.isFinite(rootRaw) && rootRaw > 0) out.browserRootPid = rootRaw;
  else if (typeof rootAlt === 'number' && Number.isFinite(rootAlt) && rootAlt > 0) out.browserRootPid = rootAlt;

  for (const key of ['loadSamples', 'hostLoadSamples', 'loadSample']) {
    const raw = ownField(rawResult, key);
    if (raw !== undefined) out.loadSamples.push(...collectLoadValues(raw));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Options validation
// ---------------------------------------------------------------------------

function normalizeOptions(options) {
  if (!isPlainObject(options)) throw new TypeError('runFormalWindowLockDriver options must be a plain object');
  const teamDir = options.teamDir ? path.resolve(String(options.teamDir)) : null;
  const lockPath = options.lockPath
    ? path.resolve(String(options.lockPath))
    : (teamDir ? path.join(teamDir, 'chrome.lock') : null);
  const slotsDir = options.slotsDir
    ? path.resolve(String(options.slotsDir))
    : (teamDir ? path.join(teamDir, 'slots') : null);
  if (!lockPath || !slotsDir) {
    throw new Error('runFormalWindowLockDriver requires explicit teamDir (or lockPath + slotsDir); refusing to default to a real .team directory');
  }
  if (typeof options.probeChrome !== 'function') {
    throw new TypeError('runFormalWindowLockDriver requires options.probeChrome (tests must inject a fake)');
  }
  if (typeof options.runInWindow !== 'function') {
    throw new TypeError('runFormalWindowLockDriver requires options.runInWindow');
  }
  const fsImpl = options.fs === undefined ? fsDefault : options.fs;
  if (!fsImpl || typeof fsImpl !== 'object') {
    throw new TypeError('options.fs must be a node:fs compatible object');
  }
  for (const method of ['existsSync', 'readFileSync', 'openSync', 'closeSync', 'renameSync', 'readdirSync']) {
    if (typeof fsImpl[method] !== 'function') throw new TypeError(`options.fs.${method} must be a function`);
  }
  if (typeof fsImpl.writeFileSync !== 'function' && typeof fsImpl.writeSync !== 'function') {
    throw new TypeError('options.fs must provide writeFileSync or writeSync');
  }
  if (options.listSlots !== undefined && typeof options.listSlots !== 'function') {
    throw new TypeError('options.listSlots must be a function');
  }
  if (options.runProbes !== undefined && !(typeof options.runProbes === 'function' || isPlainObject(options.runProbes))) {
    throw new TypeError('options.runProbes must be a function or phase-keyed object');
  }
  if (options.runOuterProbe !== undefined && typeof options.runOuterProbe !== 'function') {
    throw new TypeError('options.runOuterProbe must be a function');
  }
  if (options.runHostLoad !== undefined && typeof options.runHostLoad !== 'function') {
    throw new TypeError('options.runHostLoad must be a function');
  }
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const sleepFn = typeof options.sleep === 'function'
    ? options.sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const timerSet = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
  const timerClear = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
  const pid = typeof options.pid === 'number' && Number.isFinite(options.pid) ? options.pid : process.pid;
  let token;
  if (typeof options.token === 'function') token = options.token();
  else if (typeof options.token === 'string') token = options.token;
  else token = crypto.randomBytes(16).toString('hex');
  if (typeof token !== 'string' || token.length === 0) {
    throw new TypeError('options.token must resolve to a non-empty string');
  }
  const aggregate = options.probeAggregate === undefined ? 'median' : options.probeAggregate;
  if (typeof aggregate !== 'string' || !PROBE_AGGREGATE_MODES.has(aggregate)) {
    throw new TypeError(`options.probeAggregate must be one of ${[...PROBE_AGGREGATE_MODES].join(', ')}`);
  }
  const rawBaseline = options.probeBaseline ?? options.baselineProbe ?? options.baselineThroughput;
  const baseline = typeof rawBaseline === 'number' && Number.isFinite(rawBaseline) && rawBaseline > 0
    ? rawBaseline
    : null;
  const rawTimeout = options.inWindowTimeoutMs !== undefined ? options.inWindowTimeoutMs : options.runInWindowTimeoutMs;
  const inWindowTimeoutMs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 0;
  return {
    fsImpl,
    teamDir: teamDir || path.dirname(lockPath),
    lockPath,
    slotsDir,
    probeChrome: options.probeChrome,
    listSlots: options.listSlots || null,
    runProbes: options.runProbes,
    runOuterProbe: typeof options.runOuterProbe === 'function' ? options.runOuterProbe : null,
    runHostLoad: typeof options.runHostLoad === 'function' ? options.runHostLoad : null,
    runInWindow: options.runInWindow,
    nowFn,
    sleepFn,
    timerSet,
    timerClear,
    pid,
    token,
    owner: typeof options.owner === 'string' && options.owner.length > 0 ? options.owner : 'audit',
    task: typeof options.task === 'string' && options.task.length > 0 ? options.task : 'formal-window',
    windowId: typeof options.windowId === 'string' && options.windowId.length > 0 ? options.windowId : 'formal-window',
    quiet: options.quiet === undefined ? 1 : options.quiet,
    baseline,
    aggregate,
    inWindowTimeoutMs,
    initialRootPid: typeof options.rootPid === 'number' && Number.isFinite(options.rootPid) ? options.rootPid : null,
    loadSamplesStatic: options.loadSamples,
    onDrainSample: typeof options.onDrainSample === 'function' ? options.onDrainSample : null,
    preLockTolerance: clampUpperThreshold(options.preLockProbeMaxDeviation, CLEAN_WINDOW_DEFAULTS.preLockProbeMaxDeviation),
    windowTolerance: clampUpperThreshold(
      options.windowProbeMaxDeviation !== undefined ? options.windowProbeMaxDeviation : options.prePostDriftThreshold,
      CLEAN_WINDOW_DEFAULTS.windowProbeMaxDeviation,
    ),
    driftThreshold: clampUpperThreshold(options.prePostDriftThreshold, CLEAN_WINDOW_DEFAULTS.prePostDriftThreshold),
    loadMaxPct: clampUpperThreshold(options.loadMaxPct, CLEAN_WINDOW_DEFAULTS.loadMaxPct),
    drainPollMs: Math.min(
      positiveOrFallback(options.drainPollMs ?? options.pollIntervalMs, CLEAN_WINDOW_DEFAULTS.drainPollMs),
      CLEAN_WINDOW_DEFAULTS.drainPollMs,
    ),
    drainMaxMs: Math.min(
      nonNegativeOrFallback(options.drainMaxMs ?? options.maxWaitMs, CLEAN_WINDOW_DEFAULTS.drainMaxMs),
      CLEAN_WINDOW_DEFAULTS.drainMaxMs,
    ),
    drainConsecutiveClean: (() => {
      const raw = options.drainConsecutiveClean;
      const valid = typeof raw === 'number' && Number.isInteger(raw) && raw >= 1
        ? raw
        : CLEAN_WINDOW_DEFAULTS.drainConsecutiveClean;
      return Math.max(CLEAN_WINDOW_DEFAULTS.drainConsecutiveClean, valid);
    })(),
    drainMinCleanIntervalMs: Math.max(
      nonNegativeOrFallback(options.drainMinCleanIntervalMs, CLEAN_WINDOW_DEFAULTS.drainMinCleanIntervalMs),
      CLEAN_WINDOW_DEFAULTS.drainMinCleanIntervalMs,
    ),
    drainMaxRounds: nonNegativeIntOrFallback(options.drainMaxRounds, 100000),
    healthPollMs: Math.min(
      nonNegativeOrFallback(options.healthPollMs, CLEAN_WINDOW_DEFAULTS.healthPollMs),
      CLEAN_WINDOW_DEFAULTS.healthPollMs,
    ),
    postChromeWaitMs: Math.min(
      nonNegativeOrFallback(options.postChromeWaitMs, CLEAN_WINDOW_DEFAULTS.postChromeWaitMs),
      CLEAN_WINDOW_DEFAULTS.postChromeWaitMs,
    ),
    postChromePollMs: Math.min(
      positiveOrFallback(options.postChromePollMs, CLEAN_WINDOW_DEFAULTS.postChromePollMs),
      CLEAN_WINDOW_DEFAULTS.postChromePollMs,
    ),
  };
}

// ---------------------------------------------------------------------------
// Initial fail-closed outerMeta skeleton
// ---------------------------------------------------------------------------

function buildInitialOuterMeta(opts, startedAtMs, tokenSha256Prefix) {
  return {
    schemaVersion: FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION,
    tool: FORMAL_WINDOW_LOCK_DRIVER_TOOL,
    protocol: 'docs/06-4.3',
    windowId: opts.windowId,
    owner: opts.owner,
    task: opts.task,
    pid: opts.pid,
    tokenSha256Prefix,
    teamDir: opts.teamDir,
    lockPath: opts.lockPath,
    slotsDir: opts.slotsDir,
    startedAt: startedAtMs,
    startedAtIso: new Date(startedAtMs).toISOString(),
    endedAt: null,
    endedAtIso: null,
    durationMs: null,

    // ---- 27 required outerMeta fields (fail-closed defaults) ----
    drainTimedOut: false,
    slotsBeforeLock: null,
    preSlotsBeforeLock: null,
    postSlotsBeforeRelease: null,
    preChromeCount: null,
    postChromeCount: null,
    foreignChromeMax: null,
    foreignAccountingConsistent: false,
    lockCreatedByWrapper: false,
    lockHeldThroughout: false,
    lockHeldThroughoutOuterRun: false,
    lockMissingDuringRunCount: 0,
    outerLockMissingCount: 0,
    lockReleased: false,
    lockExistsAfterRelease: null,
    scriptExitCode: null,
    pageErrorsTotal: null,
    contextsOpenAtEnd: null,
    openContextsAfterClose: null,
    contextLeakMax: null,
    contextTrackingValid: null,
    probesPass: false,
    preLockProbeRequired: true,
    allLoadsOk: false,
    maxLoadPctObserved: null,
    functionalPass: null,
    sampleCounts: null,
    probes: {
      preLock: null,
      preWindow: null,
      postWindow: null,
      preLockProbeRequired: true,
      aggregate: opts.aggregate,
      baseline: opts.baseline,
    },

    // ---- protocol evidence / diagnostics ----
    preLockProbeProvided: false,
    preLockProbePass: null,
    preLockProbeValue: null,
    preLockProbeDrift: null,
    preLockProbeMaxDeviationPct: null,
    preWindowProbeValue: null,
    preWindowDrift: null,
    preWindowDriftPct: null,
    postWindowProbeValue: null,
    postWindowDrift: null,
    postWindowDriftPct: null,
    prePostDriftMax: null,
    prePostDriftMaxPct: null,
    preLockProbeMaxDeviation: opts.preLockTolerance,
    windowProbeMaxDeviation: opts.windowTolerance,
    prePostDriftThreshold: opts.driftThreshold,
    probeBaseline: opts.baseline,
    probeAggregate: opts.aggregate,
    inLockPostDriftRatio: null,
    postDriftRatio: null,
    outerProbeProvided: false,
    outerProbeFailed: false,
    outerPreProbeValue: null,
    outerPostProbeValue: null,
    loadSamples: [],
    loadAvgMaxPct: null,
    loadMaxPct: opts.loadMaxPct,
    drainRounds: null,
    drainSamples: [],
    drainElapsedMs: null,
    waitForQuietMs: null,
    waitForQuietSec: null,
    drainLastSample: null,
    chromeBeforeLock: null,
    lockedAt: null,
    releasedAt: null,
    releasedPath: null,
    releaseCode: null,
    releaseMode: 'rename',
    lockCreateCode: null,
    lockCreateError: null,
    foreignProbeInvalid: false,
    foreignLockDetected: false,
    foreignCheckCount: 0,
    preChromeOwn: null,
    preChromeForeign: null,
    browserRootPid: opts.initialRootPid,
    childError: null,
    fatalError: false,
    aborted: null,
    windowTask: null,
    perfGateRecheck: null,
    perfGateRecheckDivergence: null,
    windowValid: false,
    exclusiveWindow: false,
    windowValidFailedChecks: [],
    windowValidChecks: {},
    windowValidReasons: [],
    windowValidConditions: null,
    healthSamples: [],
  };
}

// ---------------------------------------------------------------------------
// Main driver
// ---------------------------------------------------------------------------

/**
 * 运行一次正式干净窗锁协议驱动（纯 Node，全部 I/O / 时间源 / 窗内任务可注入）。
 * @param {object} options
 * @returns {Promise<{ schemaVersion:number, tool:string, ok:boolean, windowValid:boolean, aborted:string|null, abortedMessage:string|null, outerMeta:object, release:object, drain:object, inWindow:object }>}
 */
export async function runFormalWindowLockDriver(options = {}) {
  const opts = normalizeOptions(options);
  const {
    fsImpl, lockPath, slotsDir, probeChrome, listSlots, runProbes, runOuterProbe, runHostLoad,
    runInWindow, nowFn, sleepFn, timerSet, timerClear, pid, token, owner, task, windowId,
  } = opts;
  const aggregate = opts.aggregate;
  const baseline = opts.baseline;
  const baselineValid = baseline !== null;

  const startedAtMs = safeNow(nowFn);
  const tokenSha256Prefix = crypto.createHash('sha256').update(token).digest('hex').slice(0, 12);
  const outerMeta = buildInitialOuterMeta(opts, startedAtMs, tokenSha256Prefix);

  const probeCtxBase = {
    windowId,
    teamDir: opts.teamDir,
    slotsDir,
    lockPath,
    now: nowFn,
    sleep: sleepFn,
  };
  const probeCtx = (phase) => ({ ...probeCtxBase, phase });

  // ---- mutable protocol state ----
  let aborted = null;
  let abortMessage = null;
  let scriptExitCode = null;
  const fatalErrors = [];
  const probeErrors = [];

  let browserRootPid = opts.initialRootPid;
  let lockCreated = false;
  let lockInfo = null;
  let lockHeld = true;
  let lockMissingDuringRunCount = 0;
  let outerLockMissingCount = 0;
  let lockCheckCount = 0;
  let foreignChromeMaxValue = 0;
  let foreignProbeInvalid = false;
  let foreignLockDetected = false;
  let foreignCheckCount = 0;
  const healthSamples = [];
  let releaseDone = false;
  let releaseResult = null;
  let drainResult = null;
  let preLockProbeResult = emptyProbeResult(opts.preLockTolerance);
  let preWindowProbeResult = emptyProbeResult(opts.windowTolerance);
  let postWindowProbeResult = emptyProbeResult(opts.windowTolerance);
  let outerPreResult = { provided: false, value: null, values: [], valid: false };
  let outerPostResult = { provided: false, value: null, values: [], valid: false };
  let outerPostEvaluated = false;
  let outerPostDriftRatioValue = null;
  const outerProbeRequested = typeof runOuterProbe === 'function';
  const loadSampleCollector = [];
  let inWindowState = {
    ran: false,
    timedOut: false,
    threw: false,
    error: null,
    exitCode: null,
    durationMs: null,
  };
  let inWindowOutcome = extractInWindowOutcome(null);
  let abortedBeforeInWindow = false;

  const addFatal = (msg) => {
    const text = String(msg || '').trim();
    if (text.length > 0 && !fatalErrors.includes(text)) fatalErrors.push(text);
  };

  const setAbort = (code, message, exitCode) => {
    if (aborted === null) {
      aborted = code;
      abortMessage = message || code;
    }
    if (typeof exitCode === 'number' && (scriptExitCode === null || scriptExitCode === 0)) scriptExitCode = exitCode;
  };

  // ---- health checks (serialized, never throw) ----
  let healthChain = Promise.resolve();
  const performHealthCheck = async (label, checkOpts = {}) => {
    lockCheckCount += 1;
    let lockPresent = false;
    let lockOwnerMatch = false;
    let readError = null;
    try {
      const read = readLockFileWithFs(fsImpl, lockPath);
      lockPresent = read.exists === true;
      if (read.exists && read.lock) lockOwnerMatch = lockMatchesOwner(read.lock, { pid, token });
      readError = read.error || null;
    } catch (err) {
      readError = messageOf(err);
    }
    const lockOk = lockPresent && lockOwnerMatch;
    if (lockPresent && !lockOwnerMatch) foreignLockDetected = true;
    if (!lockOk) {
      lockHeld = false;
      if (label === 'poll' || label === 'child-sample') lockMissingDuringRunCount += 1;
      else outerLockMissingCount += 1;
    }
    let activeSlots = null;
    try {
      activeSlots = countSlotsSafe(fsImpl, slotsDir, listSlots);
    } catch {
      activeSlots = null;
    }
    const checkRootPid = checkOpts.rootPid !== undefined ? checkOpts.rootPid : browserRootPid;
    const probe = await probeChromeNormalized(probeChrome, {
      ...probeCtx('health:' + label),
      phase: 'health',
      healthLabel: label,
      rootPid: checkRootPid,
    });
    let chromeTotal = null;
    let chromeOwn = null;
    let chromeForeign = null;
    if (!probe.valid) {
      foreignProbeInvalid = true;
      foreignChromeMaxValue = null;
    } else {
      chromeTotal = probe.totalChrome;
      chromeOwn = probe.ownChrome;
      chromeForeign = probe.foreignChrome;
      if (chromeForeign === null || chromeForeign === undefined) {
        foreignProbeInvalid = true;
        foreignChromeMaxValue = null;
      } else {
        foreignCheckCount += 1;
        if (foreignChromeMaxValue !== null) foreignChromeMaxValue = Math.max(foreignChromeMaxValue, chromeForeign);
      }
    }
    const sample = {
      label,
      t: safeNow(nowFn),
      lockPresent,
      lockOwnerMatch,
      lockOk,
      lockReadError: readError,
      activeSlots,
      chromeTotal,
      chromeOwn,
      chromeForeign,
      chromeProbeValid: probe.valid === true,
      chromeProbeError: probe.error || null,
    };
    healthSamples.push(sample);
    return sample;
  };

  const recordHealth = (label, checkOpts = {}) => {
    const run = healthChain
      .then(() => performHealthCheck(label, checkOpts))
      .catch((err) => ({
        label,
        t: safeNow(nowFn),
        lockPresent: false,
        lockOwnerMatch: false,
        lockOk: false,
        lockReadError: messageOf(err),
        activeSlots: null,
        chromeTotal: null,
        chromeOwn: null,
        chromeForeign: null,
        chromeProbeValid: false,
        chromeProbeError: messageOf(err),
      }));
    healthChain = run.then(() => {}, () => {});
    return run;
  };

  // ---- periodic health poller (only active during the in-window phase) ----
  let pollerStopped = true;
  let pollerLoopPromise = null;
  let pollerTimer = null;
  let pollerWake = null;
  const startPoller = () => {
    if (pollerLoopPromise || !(opts.healthPollMs > 0)) return;
    pollerStopped = false;
    pollerLoopPromise = (async () => {
      while (!pollerStopped) {
        await new Promise((resolve) => {
          if (pollerStopped) {
            resolve();
            return;
          }
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            if (pollerTimer !== null) {
              try { timerClear(pollerTimer); } catch { /* ignore */ }
              pollerTimer = null;
            }
            pollerWake = null;
            resolve();
          };
          pollerWake = done;
          try {
            pollerTimer = timerSet(done, opts.healthPollMs);
          } catch {
            done();
          }
        });
        if (pollerStopped) break;
        await recordHealth('poll');
      }
    })().catch(() => {});
  };
  const stopPoller = async () => {
    pollerStopped = true;
    if (pollerWake) pollerWake();
    if (pollerTimer !== null) {
      try { timerClear(pollerTimer); } catch { /* ignore */ }
      pollerTimer = null;
    }
    if (pollerLoopPromise) {
      await pollerLoopPromise;
      pollerLoopPromise = null;
    }
  };

  // ---- phase probe helpers ----
  const evaluatePhaseProbe = async (phase) => {
    if (!baselineValid) {
      return { result: emptyProbeResult(opts.windowTolerance), error: null };
    }
    try {
      const raw = await collectProbeValue(runProbes, phase, probeCtx(phase));
      return { result: evaluateProbeRaw(raw, baseline, opts.windowTolerance, aggregate), error: null };
    } catch (err) {
      return { result: emptyProbeResult(opts.windowTolerance), error: messageOf(err) };
    }
  };

  // ---- ownership-checked rename release (never deletes, never touches foreign locks) ----
  const ensureRelease = async (label) => {
    if (!lockCreated || releaseDone) return releaseResult;
    releaseDone = true;
    let finalHealth = null;
    try {
      finalHealth = await recordHealth(label || 'before-release');
    } catch {
      finalHealth = null;
    }
    outerMeta.postSlotsBeforeRelease = finalHealth && typeof finalHealth.activeSlots === 'number'
      ? finalHealth.activeSlots
      : countSlotsSafe(fsImpl, slotsDir, listSlots);
    let rel;
    try {
      rel = releaseLockByOwnership(fsImpl, lockPath, { pid, token, nowFn });
    } catch (err) {
      rel = {
        released: false,
        code: 'RELEASE_ERROR',
        lockExistsAfterRelease: safeExists(fsImpl, lockPath),
        foreignLock: false,
        releasedPath: null,
        mode: 'rename',
        message: messageOf(err),
      };
    }
    releaseResult = rel;
    outerMeta.lockReleased = rel.released === true;
    outerMeta.lockExistsAfterRelease = rel.lockExistsAfterRelease;
    outerMeta.releasedPath = rel.releasedPath || null;
    outerMeta.releaseCode = rel.code;
    try { outerMeta.releasedAt = nowFn(); } catch { outerMeta.releasedAt = null; }
    if (rel.foreignLock === true) {
      outerMeta.foreignLockDetected = true;
      foreignLockDetected = true;
      lockHeld = false;
    }
    if (!rel.released && (rel.code === 'LOCK_MISSING' || rel.code === 'LOCK_UNREADABLE' || rel.code === 'RELEASE_ERROR')) {
      lockHeld = false;
    }
    return rel;
  };

  // -------------------------------------------------------------------------
  // Flow: preLock probe (lock-outside) -> optional outerPre -> drain ->
  //       atomic lock -> post-lock recheck -> preWindow probe -> runInWindow
  //       -> tail (postWindow/load/postChrome) -> release -> outerPost
  // -------------------------------------------------------------------------
  try {
    if (!baselineValid) {
      setAbort('probe-baseline-invalid', 'probeBaseline 缺失或非正有限数：无法评估 preLock/preWindow/postWindow 探针漂移，fail-closed 不建锁', FORMAL_WINDOW_LOCK_EXIT_CODES.PRE_LOCK_PROBE_FAILED);
      outerMeta.preLockProbePass = false;
    }

    // 0. optional lock-outside outer pre probe (wrapper parity: outer post/pre drift)
    if (!aborted && outerProbeRequested) {
      try {
        const raw = await runOuterProbe('outerPre', probeCtx('outerPre'));
        outerPreResult = evaluateOuterProbeRaw(raw, aggregate);
      } catch (err) {
        outerPreResult = { provided: false, value: null, values: [], valid: false, error: messageOf(err) };
        addFatal(`outerPre probe threw: ${messageOf(err)}`);
      }
      outerMeta.outerPreProbeValue = outerPreResult.value;
      outerMeta.probes.outerPre = {
        provided: outerPreResult.provided === true,
        pass: outerPreResult.valid === true,
        value: outerPreResult.value,
        sampleValues: outerPreResult.values.slice(),
      };
      if (!outerPreResult.valid) {
        outerMeta.outerProbeFailed = true;
        addFatal(`outerPre probe 未产出正有限值：${outerPreResult.error || 'provided=' + outerPreResult.provided}`);
        setAbort('outer-pre-probe-failed', 'outerPre 探针缺失/无效，按协议不建锁', FORMAL_WINDOW_LOCK_EXIT_CODES.OUTER_PROBE_FAILED);
      }
    }

    // 1. lock-outside preLock probe: PASS 后建锁（docs/06 §4.3）
    if (!aborted) {
      if (!baselineValid) {
        preLockProbeResult = emptyProbeResult(opts.preLockTolerance);
      } else {
        try {
          const rawPreLock = await collectProbeValue(runProbes, 'preLock', probeCtx('preLock'));
          preLockProbeResult = evaluateProbeRaw(rawPreLock, baseline, opts.preLockTolerance, aggregate, { strict: true });
        } catch (err) {
          preLockProbeResult = emptyProbeResult(opts.preLockTolerance);
          probeErrors.push(`preLock probe threw: ${messageOf(err)}`);
          addFatal(`preLock probe threw: ${messageOf(err)}`);
        }
      }
      outerMeta.preLockProbeProvided = preLockProbeResult.provided === true;
      outerMeta.preLockProbeValue = preLockProbeResult.value;
      outerMeta.preLockProbeDrift = preLockProbeResult.deviation;
      outerMeta.preLockProbeMaxDeviationPct = preLockProbeResult.deviationPct;
      outerMeta.probes.preLock = probeMetaEntry(preLockProbeResult);
      const preLockOk = baselineValid
        && preLockProbeResult.provided === true
        && preLockProbeResult.pass === true
        && ratiosWithinPolicy(preLockProbeResult.ratioValues);
      outerMeta.preLockProbePass = preLockOk;
      if (!preLockOk) {
        setAbort(
          'pre-lock-probe-failed',
          baselineValid
            ? `preLock 探针未通过（maxDeviationPct=${preLockProbeResult.deviationPct}，tolerancePct=${opts.preLockTolerance * 100}）：不建锁`
            : 'probeBaseline 无效，preLock 探针未通过',
          FORMAL_WINDOW_LOCK_EXIT_CODES.PRE_LOCK_PROBE_FAILED,
        );
      }
    }

    // 2. strict drain: lock absent && active slots == 0 && chrome procs == 0
    if (!aborted) {
      drainResult = await drainWithFs({
        fsImpl,
        lockPath,
        slotsDir,
        probeChrome,
        listSlotsFn: listSlots,
        nowFn,
        sleepFn,
        pollMs: opts.drainPollMs,
        maxWaitMs: opts.drainMaxMs,
        requiredClean: opts.drainConsecutiveClean,
        minCleanIntervalMs: opts.drainMinCleanIntervalMs,
        onSample: opts.onDrainSample,
        rootPid: browserRootPid,
        maxRounds: opts.drainMaxRounds,
      });
      outerMeta.drainTimedOut = drainResult.drainTimedOut === true;
      outerMeta.drainRounds = typeof drainResult.rounds === 'number' ? drainResult.rounds : null;
      outerMeta.drainSamples = drainResult.samples.map((s) => ({ ...s }));
      outerMeta.drainElapsedMs = typeof drainResult.elapsedMs === 'number' ? drainResult.elapsedMs : null;
      outerMeta.waitForQuietMs = outerMeta.drainElapsedMs;
      outerMeta.waitForQuietSec = outerMeta.drainElapsedMs !== null ? outerMeta.drainElapsedMs / 1000 : null;
      outerMeta.drainLastSample = drainResult.lastSample ? { ...drainResult.lastSample } : null;
      if (!drainResult.ok) {
        if (drainResult.code === 'DRAIN_ERROR') {
          addFatal(`drain error: ${drainResult.error || 'unknown'}`);
          setAbort('drain-error', `drain 异常：${drainResult.error || 'unknown'}`, FORMAL_WINDOW_LOCK_EXIT_CODES.DRIVER_ERROR);
        } else {
          addFatal(`drain 未满足干净条件（${drainResult.code}）：lock/slots/chrome 未连续归零`);
          setAbort('drain-timeout', `drain 超时/未干净（${drainResult.code}），绝不带污染建锁`, FORMAL_WINDOW_LOCK_EXIT_CODES.DRAIN_TIMEOUT);
        }
      }
    }

    // 3. atomic wx lock creation (owner/task/pid/token/quiet)
    if (!aborted) {
      const slotsBeforeLock = countSlotsSafe(fsImpl, slotsDir, listSlots);
      outerMeta.slotsBeforeLock = slotsBeforeLock;
      const preCreateProbe = await probeChromeNormalized(probeChrome, {
        ...probeCtx('pre-lock-chrome'),
        phase: 'pre-lock-chrome',
        rootPid: browserRootPid,
      });
      const chromeBeforeLock = preCreateProbe.valid ? preCreateProbe.totalChrome : null;
      outerMeta.chromeBeforeLock = chromeBeforeLock;
      const lockCreatedAt = safeNow(nowFn);
      const create = createLockWithFs(fsImpl, {
        lockPath,
        owner,
        task,
        pid,
        token,
        startMs: lockCreatedAt,
        quiet: opts.quiet,
        slotsBeforeLock,
        chromeBeforeLock,
      });
      outerMeta.lockCreateCode = create.code;
      if (!create.ok) {
        if (create.message) outerMeta.lockCreateError = create.message;
        if (create.code === 'LOCK_EXISTS') {
          foreignLockDetected = true;
          outerMeta.foreignLockDetected = true;
          addFatal(`原子建锁失败：chrome.lock 已存在（${lockPath}），不触碰外来锁`);
          setAbort('lock-exists', 'chrome.lock 已存在（并发竞争 EEXIST），不触碰外来锁', FORMAL_WINDOW_LOCK_EXIT_CODES.LOCK_CREATE_FAILED);
        } else {
          addFatal(`原子建锁失败（${create.code}）：${create.message || ''}`);
          setAbort('lock-create-failed', `原子建锁失败（${create.code}）`, FORMAL_WINDOW_LOCK_EXIT_CODES.LOCK_CREATE_FAILED);
        }
      } else {
        lockCreated = true;
        lockInfo = create;
        outerMeta.slotsBeforeLock = slotsBeforeLock;
        outerMeta.chromeBeforeLock = chromeBeforeLock;
        outerMeta.lockCreatedByWrapper = true;
        outerMeta.lockedAt = lockCreatedAt;
        lockHeld = true;
      }
    }

    // 4+. post-lock protocol (always released in finally)
    if (lockCreated) {
      // 4. post-lock recheck: slots/chrome non-zero => abort + release
      const postLockHealth = await recordHealth('post-lock');
      outerMeta.preSlotsBeforeLock = postLockHealth.activeSlots;
      outerMeta.preChromeCount = postLockHealth.chromeProbeValid ? postLockHealth.chromeTotal : null;
      outerMeta.preChromeOwn = postLockHealth.chromeProbeValid ? postLockHealth.chromeOwn : null;
      outerMeta.preChromeForeign = postLockHealth.chromeProbeValid ? postLockHealth.chromeForeign : null;
      if (outerMeta.preSlotsBeforeLock !== 0 || outerMeta.preChromeCount !== 0) {
        addFatal(`建锁后复核非 0：preSlotsBeforeLock=${outerMeta.preSlotsBeforeLock} preChromeCount=${outerMeta.preChromeCount}`);
        setAbort('post-lock-not-clean', '建锁后复核 slots/chrome 非 0，立即按归属释放锁作废', FORMAL_WINDOW_LOCK_EXIT_CODES.POST_LOCK_NOT_CLEAN);
      }

      // 5. in-lock preWindow probe
      if (!aborted) {
        await recordHealth('pre-window');
        const preWindowEval = await evaluatePhaseProbe('preWindow');
        preWindowProbeResult = preWindowEval.result;
        if (preWindowEval.error) {
          probeErrors.push(`preWindow probe threw: ${preWindowEval.error}`);
          addFatal(`preWindow probe threw: ${preWindowEval.error}`);
        }
        outerMeta.preWindowProbeValue = preWindowProbeResult.value;
        outerMeta.preWindowDrift = preWindowProbeResult.deviation;
        outerMeta.preWindowDriftPct = preWindowProbeResult.deviationPct;
        outerMeta.probes.preWindow = probeMetaEntry(preWindowProbeResult);
        const preWindowOk = preWindowProbeResult.provided === true
          && preWindowProbeResult.pass === true
          && ratiosWithinPolicy(preWindowProbeResult.ratioValues);
        if (!preWindowOk) {
          setAbort(
            'pre-window-probe-failed',
            preWindowEval.error
              ? `preWindow 探针抛错：${preWindowEval.error}`
              : `preWindow 探针未通过（maxDeviationPct=${preWindowProbeResult.deviationPct}，tolerancePct=${opts.windowTolerance * 100}）`,
            FORMAL_WINDOW_LOCK_EXIT_CODES.WINDOW_PROBE_FAILED,
          );
          abortedBeforeInWindow = true;
        }
      }

      // 6. in-window run (injected callback; timeout/throw fail-closed)
      if (!aborted) {
        startPoller();
        await recordHealth('child-start');
        const abortController = new AbortController();
        const ctx = Object.freeze({
          windowId,
          teamDir: opts.teamDir,
          slotsDir,
          lockPath,
          owner,
          task,
          pid,
          lockInfo: Object.freeze({
            owner,
            task,
            pid,
            token,
            startIso: lockInfo ? lockInfo.startIso : null,
          }),
          now: nowFn,
          sleep: sleepFn,
          signal: abortController.signal,
          setBrowserRootPid(rootPidValue) {
            if (typeof rootPidValue === 'number' && Number.isFinite(rootPidValue) && rootPidValue > 0) {
              browserRootPid = rootPidValue;
            }
          },
          sampleHealth(label) {
            return recordHealth(label || 'child-sample', { rootPid: browserRootPid });
          },
          recordSample(label) {
            return recordHealth(label || 'child-sample', { rootPid: browserRootPid });
          },
          addLoadSample(value) {
            loadSampleCollector.push(...collectLoadValues(value));
          },
        });
        const taskStart = safeNow(nowFn);
        inWindowState.ran = true;
        let taskPromise;
        try {
          taskPromise = Promise.resolve(runInWindow(ctx));
        } catch (err) {
          taskPromise = Promise.reject(err);
        }
        // prevent unhandled rejection if timeout wins the race
        taskPromise.catch(() => {});
        let rawResult;
        let settled = false;
        if (opts.inWindowTimeoutMs > 0) {
          let timerId = null;
          let timeoutFired = false;
          const timeoutPromise = new Promise((resolve) => {
            try {
              timerId = timerSet(() => {
                timeoutFired = true;
                resolve({ __timeout: true });
              }, opts.inWindowTimeoutMs);
            } catch {
              timeoutFired = false;
              resolve({ __timeout: false });
            }
          });
          const outcome = await Promise.race([
            taskPromise.then((value) => ({ value }), (error) => ({ error })),
            timeoutPromise,
          ]);
          if (timerId !== null) {
            try { timerClear(timerId); } catch { /* ignore */ }
          }
          if (outcome && outcome.__timeout === true) {
            inWindowState.timedOut = true;
            inWindowState.error = `runInWindow timeout after ${opts.inWindowTimeoutMs}ms`;
            try { abortController.abort(); } catch { /* ignore */ }
            addFatal(`runInWindow 超时（${opts.inWindowTimeoutMs}ms），fail-closed`);
            setAbort('in-window-timeout', inWindowState.error, FORMAL_WINDOW_LOCK_EXIT_CODES.IN_WINDOW_TIMEOUT);
          } else if (outcome && Object.prototype.hasOwnProperty.call(outcome, 'error')) {
            inWindowState.threw = true;
            inWindowState.error = messageOf(outcome.error);
            addFatal(`runInWindow 抛错：${inWindowState.error}`);
            setAbort('in-window-error', inWindowState.error, FORMAL_WINDOW_LOCK_EXIT_CODES.IN_WINDOW_ERROR);
          } else if (outcome) {
            settled = true;
            rawResult = outcome.value;
          }
        } else {
          try {
            rawResult = await taskPromise;
            settled = true;
          } catch (err) {
            inWindowState.threw = true;
            inWindowState.error = messageOf(err);
            addFatal(`runInWindow 抛错：${inWindowState.error}`);
            setAbort('in-window-error', inWindowState.error, FORMAL_WINDOW_LOCK_EXIT_CODES.IN_WINDOW_ERROR);
          }
        }
        inWindowState.durationMs = Math.max(0, safeNow(nowFn) - taskStart);
        if (settled) {
          inWindowOutcome = extractInWindowOutcome(rawResult);
          if (inWindowOutcome.browserRootPid !== null) {
            browserRootPid = inWindowOutcome.browserRootPid;
            outerMeta.browserRootPid = browserRootPid;
          }
          if (inWindowOutcome.scriptExitCode !== null) scriptExitCode = inWindowOutcome.scriptExitCode;
          if (inWindowOutcome.fatalError) addFatal(`in-window task fatalError: ${inWindowOutcome.fatalError}`);
          if (inWindowOutcome.foreignProbeInvalid) {
            foreignProbeInvalid = true;
            foreignChromeMaxValue = null;
          }
          if (inWindowOutcome.foreignAccountingConsistent === false) {
            outerMeta.foreignAccountingConsistent = false;
          }
          if (inWindowOutcome.foreignLockDetected) {
            foreignLockDetected = true;
            outerMeta.foreignLockDetected = true;
          }
          if (inWindowOutcome.lockHeldThroughout === false) lockHeld = false;
          if (inWindowOutcome.lockMissingDuringRunCount !== null) {
            lockMissingDuringRunCount = Math.max(lockMissingDuringRunCount, inWindowOutcome.lockMissingDuringRunCount);
          }
          if (inWindowOutcome.foreignChromeMax !== null) {
            if (foreignChromeMaxValue === null) {
              // already invalid
            } else {
              foreignChromeMaxValue = Math.max(foreignChromeMaxValue, inWindowOutcome.foreignChromeMax);
            }
          }
        }
        inWindowState.exitCode = scriptExitCode;

        // 7. post-window measurements (still holding the lock)
        await recordHealth('post-child');
        const postWindowEval = await evaluatePhaseProbe('postWindow');
        postWindowProbeResult = postWindowEval.result;
        if (postWindowEval.error) {
          probeErrors.push(`postWindow probe threw: ${postWindowEval.error}`);
          addFatal(`postWindow probe threw: ${postWindowEval.error}`);
          setAbort('post-window-probe-error', `postWindow 探针抛错：${postWindowEval.error}`, FORMAL_WINDOW_LOCK_EXIT_CODES.DRIVER_ERROR);
        }
        outerMeta.postWindowProbeValue = postWindowProbeResult.value;
        outerMeta.postWindowDrift = postWindowProbeResult.deviation;
        outerMeta.postWindowDriftPct = postWindowProbeResult.deviationPct;
        outerMeta.probes.postWindow = probeMetaEntry(postWindowProbeResult);
        await recordHealth('post-window');

        // 8. host load aggregation (load < 60%)
        const loadSamples = [];
        loadSamples.push(...loadSampleCollector);
        loadSamples.push(...inWindowOutcome.loadSamples);
        if (opts.loadSamplesStatic !== undefined) loadSamples.push(...collectLoadValues(opts.loadSamplesStatic));
        if (runHostLoad) {
          try {
            const rawLoad = await runHostLoad('postWindow', probeCtx('postWindow'));
            loadSamples.push(...collectLoadValues(rawLoad));
          } catch {
            loadSamples.push(NaN);
          }
        }
        let maxLoad = -Infinity;
        let allValid = true;
        for (const v of loadSamples) {
          if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100) {
            allValid = false;
            continue;
          }
          if (v > maxLoad) maxLoad = v;
        }
        outerMeta.loadSamples = loadSamples.slice();
        outerMeta.loadAvgMaxPct = Number.isFinite(maxLoad) ? maxLoad : null;
        outerMeta.maxLoadPctObserved = outerMeta.loadAvgMaxPct;
        outerMeta.allLoadsOk = allValid && loadSamples.length > 0 && maxLoad < opts.loadMaxPct;

        // 9. stop poller before tail chrome wait
        await stopPoller();

        // 10. postChromeCount: wait for zero while still holding the lock (max 15s default)
        const lastHealth = healthSamples[healthSamples.length - 1] || null;
        const initialPostCount = lastHealth && lastHealth.chromeProbeValid ? lastHealth.chromeTotal : null;
        if (initialPostCount === 0) {
          outerMeta.postChromeCount = 0;
        } else if (initialPostCount === null) {
          outerMeta.postChromeCount = null;
        } else {
          const wait = await waitForChromeZero({
            probeChrome: (probeArgs) => probeChrome({
              ...probeCtx('post-chrome-wait'),
              phase: 'post-chrome-wait',
              rootPid: probeArgs && probeArgs.rootPid !== undefined ? probeArgs.rootPid : browserRootPid,
            }),
            initialCount: initialPostCount,
            maxWaitMs: opts.postChromeWaitMs,
            pollIntervalMs: opts.postChromePollMs,
            now: nowFn,
            sleep: sleepFn,
            rootPid: browserRootPid,
          });
          outerMeta.postChromeCount = wait.ok ? 0 : wait.count;
          outerMeta.postChromeWaitTimedOut = wait.timedOut === true;
          outerMeta.postChromeWaitAttempts = wait.attempts;
          outerMeta.postChromeWaitMs = wait.waitedMs;
        }
        await recordHealth('post-chrome-wait');
      }
    }
  } catch (err) {
    addFatal(`driver error: ${messageOf(err)}`);
    setAbort('driver-error', messageOf(err), FORMAL_WINDOW_LOCK_EXIT_CODES.DRIVER_ERROR);
  } finally {
    await stopPoller();
    if (lockCreated && !releaseDone) {
      try {
        await ensureRelease('before-release');
      } catch (err) {
        addFatal(`release error: ${messageOf(err)}`);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Optional lock-outside outerPost probe (after release) -> outer drift ratio
  // -------------------------------------------------------------------------
  if (outerProbeRequested && outerPreResult.valid && !outerPostEvaluated && !abortedBeforeInWindow) {
    outerPostEvaluated = true;
    try {
      const raw = await runOuterProbe('outerPost', probeCtx('outerPost'));
      outerPostResult = evaluateOuterProbeRaw(raw, aggregate);
    } catch (err) {
      outerPostResult = { provided: false, value: null, values: [], valid: false, error: messageOf(err) };
    }
    outerMeta.outerPostProbeValue = outerPostResult.value;
    outerMeta.probes.outerPost = {
      provided: outerPostResult.provided === true,
      pass: outerPostResult.valid === true,
      value: outerPostResult.value,
      sampleValues: outerPostResult.values.slice(),
    };
    if (!outerPostResult.valid) {
      outerMeta.outerProbeFailed = true;
      addFatal(`outerPost probe 未产出正有限值：${outerPostResult.error || 'provided=' + outerPostResult.provided}`);
      if (scriptExitCode === null || scriptExitCode === 0) scriptExitCode = FORMAL_WINDOW_LOCK_EXIT_CODES.OUTER_PROBE_FAILED;
    } else if (outerPreResult.valid && outerPreResult.value > 0) {
      const ratio = outerPostResult.value / outerPreResult.value;
      if (typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0) {
        outerPostDriftRatioValue = ratio;
        outerMeta.outerPostDriftRatio = ratio;
        outerMeta.outerProbeProvided = true;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Finalize 27-field outerMeta (fail-closed) + dual recomputation
  // -------------------------------------------------------------------------
  const endedAt = safeNow(nowFn, startedAtMs);

  // lock ownership / release tail state
  const lockHeldFinal = lockCreated === true
    && lockHeld === true
    && lockMissingDuringRunCount === 0
    && outerLockMissingCount === 0
    && foreignLockDetected === false;
  outerMeta.lockHeldThroughout = lockHeldFinal;
  outerMeta.lockHeldThroughoutOuterRun = lockHeldFinal;
  outerMeta.lockMissingDuringRunCount = lockMissingDuringRunCount;
  outerMeta.outerLockMissingCount = outerLockMissingCount;
  outerMeta.lockCheckCount = lockCheckCount;
  if (outerMeta.lockExistsAfterRelease === null) {
    outerMeta.lockExistsAfterRelease = safeExists(fsImpl, lockPath);
  }
  if (outerMeta.postSlotsBeforeRelease === null && lockCreated === true) {
    outerMeta.postSlotsBeforeRelease = countSlotsSafe(fsImpl, slotsDir, listSlots);
  }
  if (outerMeta.foreignChromeMax === null) {
    if (!foreignProbeInvalid && foreignCheckCount > 0 && typeof foreignChromeMaxValue === 'number'
      && Number.isFinite(foreignChromeMaxValue) && foreignChromeMaxValue >= 0) {
      outerMeta.foreignChromeMax = foreignChromeMaxValue;
    } else {
      outerMeta.foreignChromeMax = null;
    }
  }
  outerMeta.foreignProbeInvalid = foreignProbeInvalid === true;
  outerMeta.foreignLockDetected = foreignLockDetected === true || outerMeta.foreignLockDetected === true;
  outerMeta.foreignAccountingConsistent = outerMeta.foreignProbeInvalid === false
    && typeof outerMeta.foreignChromeMax === 'number'
    && Number.isFinite(outerMeta.foreignChromeMax)
    && outerMeta.foreignChromeMax >= 0
    && inWindowOutcome.foreignAccountingConsistent !== false;

  // pre/post probe derived evidence
  outerMeta.preWindowDriftPct = preWindowProbeResult.deviationPct;
  outerMeta.postWindowDriftPct = postWindowProbeResult.deviationPct;
  const driftValues = [preWindowProbeResult.deviation, postWindowProbeResult.deviation];
  outerMeta.prePostDriftMax = driftValues.every((v) => typeof v === 'number' && Number.isFinite(v))
    ? Math.max(preWindowProbeResult.deviation, postWindowProbeResult.deviation)
    : null;
  outerMeta.prePostDriftMaxPct = outerMeta.prePostDriftMax !== null ? outerMeta.prePostDriftMax * 100 : null;

  const inLockPostDriftRatio = (
    typeof preWindowProbeResult.value === 'number' && Number.isFinite(preWindowProbeResult.value) && preWindowProbeResult.value > 0
    && typeof postWindowProbeResult.value === 'number' && Number.isFinite(postWindowProbeResult.value) && postWindowProbeResult.value > 0
  ) ? postWindowProbeResult.value / preWindowProbeResult.value : null;
  outerMeta.inLockPostDriftRatio = inLockPostDriftRatio;
  let postDriftRatio = inLockPostDriftRatio;
  if (typeof outerPostDriftRatioValue === 'number' && outerPostDriftRatioValue > 0) {
    if (postDriftRatio === null) postDriftRatio = outerPostDriftRatioValue;
    else postDriftRatio = Math.abs(inLockPostDriftRatio - 1) >= Math.abs(outerPostDriftRatioValue - 1)
      ? inLockPostDriftRatio
      : outerPostDriftRatioValue;
  }
  outerMeta.postDriftRatio = postDriftRatio;

  const preLockOk = baselineValid
    && preLockProbeResult.provided === true
    && preLockProbeResult.pass === true
    && ratiosWithinPolicy(preLockProbeResult.ratioValues);
  const preWindowOk = preWindowProbeResult.provided === true
    && preWindowProbeResult.pass === true
    && ratiosWithinPolicy(preWindowProbeResult.ratioValues);
  const postWindowOk = postWindowProbeResult.provided === true
    && postWindowProbeResult.pass === true
    && ratiosWithinPolicy(postWindowProbeResult.ratioValues);
  const outerOk = !outerProbeRequested || outerMeta.outerProbeFailed !== true;
  outerMeta.preLockProbePass = preLockOk;
  outerMeta.probesPass = baselineValid === true && preLockOk && preWindowOk && postWindowOk && outerOk;
  outerMeta.preLockProbeRequired = true;
  outerMeta.probes.preLockProbeRequired = true;

  // in-window result fields (never fabricated)
  outerMeta.scriptExitCode = scriptExitCode;
  outerMeta.pageErrorsTotal = inWindowOutcome.pageErrorsTotal;
  outerMeta.contextsOpenAtEnd = inWindowOutcome.contextsOpenAtEnd;
  outerMeta.openContextsAfterClose = inWindowOutcome.openContextsAfterClose;
  outerMeta.contextLeakMax = inWindowOutcome.contextLeakMax;
  outerMeta.contextTrackingValid = inWindowOutcome.contextTrackingValid;
  outerMeta.functionalPass = inWindowOutcome.functionalPass;
  outerMeta.sampleCounts = inWindowOutcome.sampleCounts;
  outerMeta.childError = inWindowState.error;
  outerMeta.windowTask = {
    ran: inWindowState.ran === true,
    timedOut: inWindowState.timedOut === true,
    threw: inWindowState.threw === true,
    error: inWindowState.error,
    exitCode: inWindowState.exitCode,
    durationMs: inWindowState.durationMs,
  };
  outerMeta.drainTimedOut = outerMeta.drainTimedOut === true;
  outerMeta.aborted = aborted;
  outerMeta.abortedMessage = abortMessage;
  outerMeta.abortedBeforeInWindow = abortedBeforeInWindow;

  // probes pass gate: outer drift provided only when measured (never fabricated)
  if (!(typeof outerPostDriftRatioValue === 'number' && Number.isFinite(outerPostDriftRatioValue) && outerPostDriftRatioValue > 0)) {
    delete outerMeta.outerPostDriftRatio;
  }

  // dual recomputation: computeWindowValid (docs/06 §4.3) AND evaluateCleanWindow
  outerMeta.exclusiveWindow = outerMeta.lockCreatedByWrapper === true
    && outerMeta.lockHeldThroughout === true
    && outerMeta.lockMissingDuringRunCount === 0
    && outerMeta.outerLockMissingCount === 0;
  outerMeta.fatalError = fatalErrors.length > 0 ? fatalErrors.join('; ').slice(0, 2000) : false;
  outerMeta.endedAt = endedAt;
  outerMeta.endedAtIso = new Date(endedAt).toISOString();
  outerMeta.durationMs = endedAt - startedAtMs;
  outerMeta.healthSamples = healthSamples.map((s) => ({ ...s }));
  outerMeta.probeErrors = probeErrors.slice();

  const validation = computeWindowValid(outerMeta);
  let perfGate;
  try {
    perfGate = evaluateCleanWindow({ outerMeta });
  } catch (err) {
    perfGate = { windowValid: false, exclusiveWindow: false, failedChecks: ['evaluateCleanWindow-threw'], checks: { error: messageOf(err) } };
  }
  outerMeta.perfGateRecheck = {
    windowValid: perfGate.windowValid === true,
    exclusiveWindow: perfGate.exclusiveWindow === true,
    failedChecks: Array.isArray(perfGate.failedChecks) ? perfGate.failedChecks.slice() : [],
    checks: isPlainObject(perfGate.checks) ? { ...perfGate.checks } : {},
  };
  outerMeta.perfGateRecheckDivergence = validation.windowValid !== (perfGate.windowValid === true);
  outerMeta.windowValid = validation.windowValid === true && perfGate.windowValid === true;
  outerMeta.windowValidFailedChecks = (() => {
    const failed = [];
    for (const name of validation.failed || []) if (!failed.includes(name)) failed.push(name);
    for (const name of perfGate.failedChecks || []) if (!failed.includes(name)) failed.push(name);
    return failed;
  })();
  outerMeta.windowValidChecks = isPlainObject(perfGate.checks) ? { ...perfGate.checks } : {};
  outerMeta.windowValidReasons = Array.isArray(validation.reasons) ? validation.reasons.slice() : [];
  outerMeta.windowValidConditions = validation.conditions || null;
  outerMeta.exclusiveWindow = outerMeta.exclusiveWindow === true && perfGate.exclusiveWindow === true;

  const frozenOuterMeta = deepFreeze(outerMeta);
  const releaseSummary = deepFreeze({
    released: releaseResult ? releaseResult.released === true : false,
    code: releaseResult ? releaseResult.code : NOT_ATTEMPTED_RELEASE.code,
    lockExistsAfterRelease: releaseResult ? releaseResult.lockExistsAfterRelease : safeExists(fsImpl, lockPath),
    foreignLock: releaseResult ? releaseResult.foreignLock === true : false,
    releasedPath: releaseResult && releaseResult.releasedPath ? releaseResult.releasedPath : null,
    mode: releaseResult && releaseResult.mode ? releaseResult.mode : 'rename',
  });
  const drainSummary = deepFreeze({
    ran: drainResult !== null,
    ok: drainResult ? drainResult.ok === true : false,
    code: drainResult ? drainResult.code : 'NOT_RUN',
    drainTimedOut: drainResult ? drainResult.drainTimedOut === true : false,
    rounds: drainResult && typeof drainResult.rounds === 'number' ? drainResult.rounds : 0,
    elapsedMs: drainResult && typeof drainResult.elapsedMs === 'number' ? drainResult.elapsedMs : null,
    samples: drainResult ? drainResult.samples.map((s) => ({ ...s })) : [],
  });
  const inWindowSummary = deepFreeze({
    ran: inWindowState.ran === true,
    timedOut: inWindowState.timedOut === true,
    threw: inWindowState.threw === true,
    error: inWindowState.error,
    exitCode: inWindowState.exitCode,
    durationMs: inWindowState.durationMs,
  });

  return deepFreeze({
    schemaVersion: FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION,
    tool: FORMAL_WINDOW_LOCK_DRIVER_TOOL,
    ok: frozenOuterMeta.windowValid === true,
    windowValid: frozenOuterMeta.windowValid === true,
    aborted: aborted || null,
    abortedMessage: abortMessage || null,
    outerMeta: frozenOuterMeta,
    release: releaseSummary,
    drain: drainSummary,
    inWindow: inWindowSummary,
  });
}

export const FORMAL_WINDOW_LOCK_DRIVER = Object.freeze({
  schemaVersion: FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION,
  tool: FORMAL_WINDOW_LOCK_DRIVER_TOOL,
  requiredOuterMetaFields: FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS,
  defaults: FORMAL_WINDOW_LOCK_DEFAULTS,
  exitCodes: FORMAL_WINDOW_LOCK_EXIT_CODES,
  runFormalWindowLockDriver,
});

export default runFormalWindowLockDriver;
