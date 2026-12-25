#!/usr/bin/env node
/**
 * audit 干净窗独占协议库 / CLI（docs/06 §4）。
 *
 * 提供：
 * - 严格排空（.team/chrome.lock 不存在、active slots=0、chrome.exe=0，连续干净轮次）
 * - 原子独占建锁（fs.openSync(lockPath,'wx')，写入 owner/pid/token/start/quiet 等）
 * - 持锁期健康检查（锁归属 token+pid、slots、chrome 进程树闭包与 foreignChrome）
 * - 子进程 runner 注入（测试用假 child；CLI 才使用真实 spawn）
 * - 尾部核验（postChromeCount、postSlotsBeforeRelease、contexts、退出码）→ 按 token 改名释放
 * - preLock / preWindow / postWindow 探针漂移与 host load 门 → computeWindowValid
 *
 * 安全边界：本模块默认不读取真实 `.team/`，也不主动启动 Chrome；调用方必须显式传入
 * teamDir / lockPath + slotsDir 与 probeChrome 函数（CLI 才会装配系统探针与 spawn）。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { evaluateCleanWindow, DEFAULT_WINDOW_POLICY as PERF_GATE_WINDOW_POLICY } from '../../src/perf-gate/window-validator.mjs';

export const CLEAN_WINDOW_VERSION = 1;

export const CLEAN_WINDOW_DEFAULTS = Object.freeze({
  drainPollMs: 15000,
  drainMaxMs: 1500000,
  drainConsecutiveClean: 2,
  drainMinCleanIntervalMs: 5000,
  preLockProbeMaxDeviation: 0.20,
  windowProbeMaxDeviation: 0.25,
  prePostDriftThreshold: 0.25,
  loadMaxPct: 60,
  healthPollMs: 350,
  postChromeWaitMs: 15000,
  postChromePollMs: 250,
});

// 阈值只准收紧、绝不放宽：调用方传入更严的值生效，更松的值会被钳回默认硬门。
function clampUpperThreshold(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return value < fallback ? value : fallback;
}

function resolveMinSampleCounts(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const out = {};
  for (const block of Object.keys(PERF_GATE_WINDOW_POLICY.minSampleCounts)) {
    const def = PERF_GATE_WINDOW_POLICY.minSampleCounts[block];
    const raw = Object.prototype.hasOwnProperty.call(src, block) ? src[block] : undefined;
    out[block] = typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? Math.max(def, raw) : def;
  }
  return out;
}

function sampleCountsMeetMinimum(sampleCounts, minCounts) {
  if (!sampleCounts || typeof sampleCounts !== 'object' || Array.isArray(sampleCounts)) return false;
  for (const block of Object.keys(minCounts)) {
    if (!Object.prototype.hasOwnProperty.call(sampleCounts, block)) return false;
    const v = sampleCounts[block];
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v < 0) return false;
    if (v < minCounts[block]) return false;
  }
  return true;
}

function ratioWithinPolicy(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

// ---------------------------------------------------------------------------
// lock 文件读写与释放
// ---------------------------------------------------------------------------

function sanitizeLockValue(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[\r\n;]/g, '_');
}

function parseMaybeInt(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return value;
}

const LOCK_INT_KEYS = new Set(['pid', 'quiet', 'slotsBeforeLock', 'chromeBeforeLock']);

/**
 * 解析 chrome.lock 内容（支持 `key=value; key=value` 与 JSON 两种形式）。
 * @param {string} text
 */
export function parseLockContent(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return normalizeLockObject(parsed);
    } catch {
      return null;
    }
  }
  const out = {};
  const segments = trimmed.split(/[;\r\n]+/);
  for (const segment of segments) {
    const raw = segment.trim();
    if (!raw) continue;
    const eq = raw.indexOf('=');
    if (eq <= 0) continue;
    const key = raw.slice(0, eq).trim();
    let value = raw.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    // 只对白名单整型字段转 Number；token/owner/task/start/startIso 永远是字符串，防纯数字 token 丢精度。
    if (key) out[key] = LOCK_INT_KEYS.has(key) ? parseMaybeInt(value) : value;
  }
  if (Object.keys(out).length === 0) return null;
  return normalizeLockObject(out);
}

function normalizeLockObject(obj) {
  const lock = { ...obj };
  if (lock.start === undefined && lock.startIso !== undefined) lock.start = lock.startIso;
  if (lock.startIso === undefined && lock.start !== undefined) lock.startIso = lock.start;
  for (const key of LOCK_INT_KEYS) {
    if (lock[key] !== undefined) lock[key] = parseMaybeInt(lock[key]);
  }
  lock.pid = lock.pid === undefined ? null : parseMaybeInt(lock.pid);
  lock.token = lock.token === undefined ? null : String(lock.token);
  lock.owner = lock.owner === undefined ? null : String(lock.owner);
  lock.task = lock.task === undefined ? null : String(lock.task);
  if (lock.start !== undefined && lock.start !== null) lock.start = String(lock.start);
  if (lock.startIso !== undefined && lock.startIso !== null) lock.startIso = String(lock.startIso);
  return lock;
}

/** 生成 chrome.lock 文本内容。 */
export function formatLockContent(lock) {
  const pairs = [
    ['owner', sanitizeLockValue(lock.owner)],
    ['task', sanitizeLockValue(lock.task)],
    ['pid', sanitizeLockValue(lock.pid)],
    ['token', sanitizeLockValue(lock.token)],
    ['start', sanitizeLockValue(lock.startIso ?? lock.start)],
    ['startIso', sanitizeLockValue(lock.startIso ?? lock.start)],
    ['quiet', sanitizeLockValue(lock.quiet === undefined ? 1 : lock.quiet)],
    ['slotsBeforeLock', sanitizeLockValue(lock.slotsBeforeLock)],
    ['chromeBeforeLock', sanitizeLockValue(lock.chromeBeforeLock)],
  ];
  return pairs.map(([k, v]) => `${k}=${v}`).join('; ') + '\n';
}

/** 读取 lock 文件（不抛错）。 */
export function readLockFile(lockPath) {
  try {
    const content = fs.readFileSync(lockPath, 'utf8');
    const lock = parseLockContent(content);
    return { exists: true, path: lockPath, content, lock, error: lock ? null : 'LOCK_UNPARSEABLE' };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, path: lockPath, content: null, lock: null, error: null };
    }
    return { exists: false, path: lockPath, content: null, lock: null, error: err && err.message ? err.message : String(err) };
  }
}

/** 核对 lock 内容是否属于给定 pid + token。 */
export function lockMatchesOwner(lock, owner) {
  if (!lock || typeof lock !== 'object') return false;
  if (!owner || typeof owner !== 'object') return false;
  if (owner.pid === undefined || owner.pid === null || owner.token === undefined || owner.token === null) return false;
  const samePid = Number(lock.pid) === Number(owner.pid);
  const sameToken = typeof lock.token === 'string' && typeof owner.token === 'string'
    && lock.token.length > 0 && lock.token === owner.token;
  return samePid && sameToken;
}

/**
 * 用 'wx' 原子创建独占锁。
 * @param {{ lockPath: string, owner?: string, task?: string, pid?: number, token?: string, now?: (() => number) | number, slotsBeforeLock?: number, chromeBeforeLock?: number, quiet?: number }} options
 */
export function createExclusiveLock(options = {}) {
  const lockPath = options.lockPath;
  if (!lockPath || typeof lockPath !== 'string') {
    return { ok: false, code: 'INVALID_LOCK_PATH', message: 'lockPath is required' };
  }
  const nowFn = typeof options.now === 'function' ? options.now : () => (typeof options.now === 'number' ? options.now : Date.now());
  const startMs = nowFn();
  const startIso = options.startIso || new Date(startMs).toISOString();
  const token = options.token || crypto.randomBytes(16).toString('hex');
  const pid = options.pid === undefined ? process.pid : options.pid;
  const owner = options.owner || 'audit';
  const task = options.task || 'clean-window';
  const lockInfo = {
    owner,
    task,
    pid,
    token,
    startMs,
    startIso,
    quiet: options.quiet === undefined ? 1 : options.quiet,
    slotsBeforeLock: options.slotsBeforeLock === undefined ? 0 : options.slotsBeforeLock,
    chromeBeforeLock: options.chromeBeforeLock === undefined ? 0 : options.chromeBeforeLock,
  };
  const content = formatLockContent(lockInfo);

  let fd;
  try {
    fd = fs.openSync(lockPath, 'wx');
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      return { ok: false, code: 'LOCK_EXISTS', message: `lock already exists: ${lockPath}`, lockPath };
    }
    return { ok: false, code: 'LOCK_OPEN_FAILED', message: err && err.message ? err.message : String(err), lockPath };
  }
  try {
    fs.writeFileSync(fd, content, 'utf8');
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.renameSync(lockPath, `${lockPath}.failed-${startMs}`); } catch { /* ignore */ }
    return { ok: false, code: 'LOCK_WRITE_FAILED', message: err && err.message ? err.message : String(err), lockPath };
  }
  try { fs.closeSync(fd); } catch { /* ignore */ }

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
    start: startIso,
    quiet: lockInfo.quiet,
    slotsBeforeLock: lockInfo.slotsBeforeLock,
    chromeBeforeLock: lockInfo.chromeBeforeLock,
    content,
  };
}

/**
 * 按 pid + token 校验产权后释放锁（默认 Rename 为 `.released-<timestamp>`，不删除）。
 * @param {{ lockPath: string, pid: number, token: string, now?: (() => number) | number, mode?: 'rename'|'delete' }} options
 */
export function releaseExclusiveLock(options = {}) {
  const lockPath = options.lockPath;
  if (!lockPath || typeof lockPath !== 'string') {
    return { released: false, code: 'INVALID_LOCK_PATH', lockExistsAfterRelease: null, foreignLock: false, releasedPath: null };
  }
  const read = readLockFile(lockPath);
  if (!read.exists) {
    return { released: false, code: 'LOCK_MISSING', lockExistsAfterRelease: false, foreignLock: false, releasedPath: null };
  }
  if (!read.lock) {
    return { released: false, code: 'LOCK_UNREADABLE', lockExistsAfterRelease: true, foreignLock: true, releasedPath: null };
  }
  if (!lockMatchesOwner(read.lock, { pid: options.pid, token: options.token })) {
    return {
      released: false,
      code: 'FOREIGN_LOCK',
      lockExistsAfterRelease: fs.existsSync(lockPath),
      foreignLock: true,
      releasedPath: null,
      lock: read.lock,
    };
  }
  const nowFn = typeof options.now === 'function' ? options.now : () => (typeof options.now === 'number' ? options.now : Date.now());
  const ts = nowFn();
  if (options.mode === 'delete') {
    try {
      fs.unlinkSync(lockPath);
    } catch (err) {
      return {
        released: false,
        code: 'DELETE_FAILED',
        lockExistsAfterRelease: fs.existsSync(lockPath),
        foreignLock: false,
        releasedPath: null,
        message: err && err.message ? err.message : String(err),
      };
    }
    return {
      released: true,
      code: 'RELEASED',
      lockExistsAfterRelease: fs.existsSync(lockPath),
      foreignLock: false,
      releasedPath: null,
      mode: 'delete',
    };
  }
  let releasedPath = `${lockPath}.released-${ts}`;
  let suffix = 1;
  while (fs.existsSync(releasedPath)) {
    releasedPath = `${lockPath}.released-${ts}-${suffix}`;
    suffix += 1;
  }
  try {
    fs.renameSync(lockPath, releasedPath);
  } catch (err) {
    return {
      released: false,
      code: 'RENAME_FAILED',
      lockExistsAfterRelease: fs.existsSync(lockPath),
      foreignLock: false,
      releasedPath: null,
      message: err && err.message ? err.message : String(err),
    };
  }
  return {
    released: true,
    code: 'RELEASED',
    lockExistsAfterRelease: fs.existsSync(lockPath),
    foreignLock: false,
    releasedPath,
    mode: 'rename',
  };
}

// ---------------------------------------------------------------------------
// slots / 进程 / foreign chrome
// ---------------------------------------------------------------------------

/** 列出 slots 目录中的活跃非计时槽（过滤 released / README / V5-CLEANUP 等非槽文件）。 */
export function listActiveSlots(slotsDir) {
  if (!slotsDir) return [];
  let entries;
  try {
    entries = fs.readdirSync(slotsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const active = [];
  for (const ent of entries) {
    const name = ent.name;
    const lower = name.toLowerCase();
    if (name.startsWith('.')) continue;
    if (lower.includes('released')) continue;
    if (lower.startsWith('readme') || lower.includes('v5-cleanup') || lower.includes('cleanup')) continue;
    if (!ent.isFile() && !ent.isSymbolicLink()) continue;
    active.push(name);
  }
  active.sort();
  return active;
}

export function countActiveSlots(slotsDir) {
  return listActiveSlots(slotsDir).length;
}

export function isChromeProcessName(name) {
  if (typeof name !== 'string') return false;
  const base = name.toLowerCase().trim().split(/[\\/]/).pop().trim();
  return base === 'chrome' || base === 'chrome.exe'
    || base === 'chromium' || base === 'chromium.exe'
    || base === 'google-chrome' || base === 'google chrome';
}

export function countChromeProcesses(processes) {
  if (!Array.isArray(processes)) return null;
  let count = 0;
  for (const proc of processes) {
    if (!proc || typeof proc !== 'object') continue;
    const name = proc.name ?? proc.comm ?? proc.image ?? proc.processName ?? '';
    if (isChromeProcessName(name)) count += 1;
  }
  return count;
}

/**
 * 浏览器 root PID 的 OS 进程树后代闭包（含 crashpad 等子进程）。
 * 只统计进程表中真实存在且进程名为 chrome/chromium 的进程；rootPid 不在进程表中时不凭空认领任何 own；
 * rootPid 本身若非 chrome（cmd/node 启动器）不计入 own，其真实 chrome 后代仍按树闭包统计。
 * @param {Array<{pid:number, ppid:number, name?:string}>} processes
 * @param {number} rootPid
 */
export function computeOwnChromeProcessClosure(processes, rootPid) {
  if (!Array.isArray(processes) || rootPid === undefined || rootPid === null) {
    return { pids: [], count: 0, rootPresent: false, rootIsChrome: false };
  }
  const root = Number(rootPid);
  if (!Number.isFinite(root)) {
    return { pids: [], count: 0, rootPresent: false, rootIsChrome: false };
  }
  const childrenByPpid = new Map();
  const byPid = new Map();
  for (const proc of processes) {
    if (!proc || typeof proc !== 'object') continue;
    const pid = Number(proc.pid);
    const ppid = Number(proc.ppid);
    if (!Number.isFinite(pid)) continue;
    byPid.set(pid, proc);
    if (!childrenByPpid.has(ppid)) childrenByPpid.set(ppid, []);
    childrenByPpid.get(ppid).push(pid);
  }
  if (!byPid.has(root)) {
    return { pids: [], count: 0, rootPresent: false, rootIsChrome: false };
  }
  const procName = (proc) => proc.name ?? proc.comm ?? proc.image ?? proc.processName ?? '';
  const visited = new Set();
  const queue = [root];
  while (queue.length > 0) {
    const pid = queue.shift();
    if (visited.has(pid)) continue;
    visited.add(pid);
    const kids = childrenByPpid.get(pid) || [];
    for (const kid of kids) if (!visited.has(kid)) queue.push(kid);
  }
  const ownPids = [];
  for (const pid of visited) {
    const proc = byPid.get(pid);
    if (!proc) continue;
    if (isChromeProcessName(procName(proc))) ownPids.push(pid);
  }
  return {
    pids: ownPids,
    count: ownPids.length,
    rootPresent: true,
    rootIsChrome: isChromeProcessName(procName(byPid.get(root))),
  };
}

export function computeForeignChromeCount({ totalChrome, ownChrome }) {
  if (!Number.isInteger(totalChrome) || totalChrome < 0) return null;
  if (!Number.isInteger(ownChrome) || ownChrome < 0) return null;
  if (ownChrome > totalChrome) return null;
  return totalChrome - ownChrome;
}

/**
 * 把 probeChrome 的返回值归一成 { totalChrome, ownChrome, foreignChrome }。
 * 支持 number / processes 数组 / { totalChrome, ownChrome, foreignChrome }。
 * ownChrome > totalChrome 或自相矛盾时返回 valid:false（不静默夹成 0）。
 */
export function normalizeChromeProbeResult(probeValue, options = {}) {
  const rootPid = options.rootPid ?? null;
  if (typeof probeValue === 'number') {
    if (!Number.isInteger(probeValue) || probeValue < 0) {
      return { valid: false, totalChrome: null, ownChrome: null, foreignChrome: null };
    }
    const own = probeValue === 0 ? 0 : (Number.isInteger(options.ownChrome) ? options.ownChrome : 0);
    const foreign = computeForeignChromeCount({ totalChrome: probeValue, ownChrome: own });
    if (foreign === null) return { valid: false, totalChrome: probeValue, ownChrome: own, foreignChrome: null };
    return { valid: true, totalChrome: probeValue, ownChrome: own, foreignChrome: foreign };
  }
  if (Array.isArray(probeValue)) {
    const total = countChromeProcesses(probeValue);
    if (total === null) return { valid: false, totalChrome: null, ownChrome: null, foreignChrome: null };
    let own = 0;
    if (rootPid !== null && rootPid !== undefined) {
      own = computeOwnChromeProcessClosure(probeValue, rootPid).count;
    } else if (Number.isInteger(options.ownChrome)) {
      own = options.ownChrome;
    }
    const foreign = computeForeignChromeCount({ totalChrome: total, ownChrome: own });
    if (foreign === null) return { valid: false, totalChrome: total, ownChrome: own, foreignChrome: null };
    return { valid: true, totalChrome: total, ownChrome: own, foreignChrome: foreign };
  }
  if (probeValue && typeof probeValue === 'object') {
    if (Array.isArray(probeValue.processes)) {
      const fromProcesses = normalizeChromeProbeResult(probeValue.processes, {
        rootPid: probeValue.rootPid ?? rootPid,
        ownChrome: probeValue.ownChrome ?? options.ownChrome,
      });
      if (!fromProcesses.valid) return fromProcesses;
      if (probeValue.totalChrome !== undefined || probeValue.totalChromeCount !== undefined) {
        const t = probeValue.totalChrome ?? probeValue.totalChromeCount;
        if (!Number.isInteger(t) || t < 0) return { valid: false, totalChrome: null, ownChrome: null, foreignChrome: null };
        const f = computeForeignChromeCount({ totalChrome: t, ownChrome: fromProcesses.ownChrome });
        if (f === null) return { valid: false, totalChrome: t, ownChrome: fromProcesses.ownChrome, foreignChrome: null };
        fromProcesses.totalChrome = t;
        fromProcesses.foreignChrome = f;
      }
      return fromProcesses;
    }
    const totalRaw = probeValue.totalChrome ?? probeValue.totalChromeCount ?? probeValue.chromeCount;
    const ownRaw = probeValue.ownChrome ?? probeValue.ownChromeCount;
    const foreignRaw = probeValue.foreignChrome ?? probeValue.foreignChromeCount;
    const total = Number.isInteger(totalRaw) && totalRaw >= 0 ? totalRaw : null;
    if (total === null) return { valid: false, totalChrome: null, ownChrome: null, foreignChrome: null };
    if (Number.isInteger(ownRaw) && ownRaw >= 0) {
      const foreign = computeForeignChromeCount({ totalChrome: total, ownChrome: ownRaw });
      if (foreign === null) return { valid: false, totalChrome: total, ownChrome: ownRaw, foreignChrome: null };
      return { valid: true, totalChrome: total, ownChrome: ownRaw, foreignChrome: foreign };
    }
    if (Number.isInteger(foreignRaw) && foreignRaw >= 0) {
      if (foreignRaw > total) return { valid: false, totalChrome: total, ownChrome: null, foreignChrome: foreignRaw };
      const own = total - foreignRaw;
      const foreign = computeForeignChromeCount({ totalChrome: total, ownChrome: own });
      return { valid: foreign !== null, totalChrome: total, ownChrome: own, foreignChrome: foreign };
    }
    const own = total === 0 ? 0 : (Number.isInteger(options.ownChrome) ? options.ownChrome : 0);
    const foreign = computeForeignChromeCount({ totalChrome: total, ownChrome: own });
    if (foreign === null) return { valid: false, totalChrome: total, ownChrome: own, foreignChrome: null };
    return { valid: true, totalChrome: total, ownChrome: own, foreignChrome: foreign };
  }
  return { valid: false, totalChrome: null, ownChrome: null, foreignChrome: null };
}

// ---------------------------------------------------------------------------
// 排空与等待
// ---------------------------------------------------------------------------

function resolvePaths(options) {
  const teamDir = options.teamDir ? path.resolve(options.teamDir) : null;
  const lockPath = options.lockPath
    ? path.resolve(options.lockPath)
    : (teamDir ? path.join(teamDir, 'chrome.lock') : null);
  const slotsDir = options.slotsDir
    ? path.resolve(options.slotsDir)
    : (teamDir ? path.join(teamDir, 'slots') : null);
  return { teamDir, lockPath, slotsDir };
}

async function safeProbeChrome(probeChrome, options = {}) {
  if (typeof probeChrome !== 'function') {
    return { valid: false, totalChrome: null, ownChrome: null, foreignChrome: null, error: 'probeChrome is not a function' };
  }
  try {
    const value = await probeChrome(options);
    const normalized = normalizeChromeProbeResult(value, options);
    return { ...normalized, error: normalized.valid ? null : 'INVALID_PROBE_RESULT' };
  } catch (err) {
    return {
      valid: false,
      totalChrome: null,
      ownChrome: null,
      foreignChrome: null,
      error: err && err.message ? err.message : String(err),
    };
  }
}

/**
 * 严格排空循环：lock 不存在、active slots=0、chrome 进程=0，连续满足后才返回 ok。
 */
export async function drainForExclusiveLock(options = {}) {
  const { lockPath, slotsDir } = resolvePaths(options);
  if (!lockPath || !slotsDir) throw new Error('drainForExclusiveLock requires teamDir or lockPath+slotsDir');
  const nowFn = typeof options.now === 'function' ? options.now : () => (typeof options.now === 'number' ? options.now : Date.now());
  const sleepFn = typeof options.sleep === 'function' ? options.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const pollMs = options.pollIntervalMs ?? CLEAN_WINDOW_DEFAULTS.drainPollMs;
  const maxWaitMs = options.maxWaitMs ?? CLEAN_WINDOW_DEFAULTS.drainMaxMs;
  const requiredClean = options.requiredConsecutiveClean ?? CLEAN_WINDOW_DEFAULTS.drainConsecutiveClean;
  const minCleanIntervalMs = options.minCleanIntervalMs ?? CLEAN_WINDOW_DEFAULTS.drainMinCleanIntervalMs;
  if (typeof options.probeChrome !== 'function') {
    throw new Error('drainForExclusiveLock requires options.probeChrome');
  }

  const startMs = nowFn();
  let cleanStreak = 0;
  let firstCleanAt = null;
  let lastCleanAt = null;
  let round = 0;
  const samples = [];
  const maxRounds = options.maxRounds ?? 100000;

  for (;;) {
    const t = nowFn();
    const lockExists = fs.existsSync(lockPath);
    const activeSlots = countActiveSlots(slotsDir);
    const probe = await safeProbeChrome(options.probeChrome, { rootPid: options.rootPid ?? null });
    const chromeProcs = probe.valid ? probe.totalChrome : null;
    const sample = {
      round,
      t,
      elapsedMs: t - startMs,
      lockExists,
      activeSlots,
      chromeProcs,
      chromeProbeValid: probe.valid,
      chromeProbeError: probe.error,
    };
    samples.push(sample);
    if (typeof options.onSample === 'function') {
      try { options.onSample(sample); } catch { /* ignore callback error */ }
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
        elapsedMs: nowFn() - startMs,
        lastSample: sample,
      };
    }
    const remaining = maxWaitMs - (nowFn() - startMs);
    const waitMs = Math.max(0, Math.min(pollMs, remaining > 0 ? remaining : 0));
    if (waitMs > 0) await sleepFn(waitMs);
  }
}

/**
 * 关闭浏览器后轮询等待 chrome 进程归零（最多 maxWaitMs）。
 */
export async function waitForChromeZero(options = {}) {
  const nowFn = typeof options.now === 'function' ? options.now : () => (typeof options.now === 'number' ? options.now : Date.now());
  const sleepFn = typeof options.sleep === 'function' ? options.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const maxWaitMs = options.maxWaitMs ?? CLEAN_WINDOW_DEFAULTS.postChromeWaitMs;
  const pollMs = options.pollIntervalMs ?? CLEAN_WINDOW_DEFAULTS.postChromePollMs;
  const startMs = nowFn();
  let attempts = 0;
  const samples = [];
  let first = true;
  for (;;) {
    let count = null;
    let probeValid = false;
    if (first && Number.isInteger(options.initialCount)) {
      count = options.initialCount;
      probeValid = true;
      first = false;
    } else {
      first = false;
      const probe = await safeProbeChrome(options.probeChrome, { rootPid: options.rootPid ?? null });
      probeValid = probe.valid;
      count = probe.valid ? probe.totalChrome : null;
    }
    attempts += 1;
    const t = nowFn();
    samples.push({ attempt: attempts, t, elapsedMs: t - startMs, count, probeValid });
    if (count === 0) {
      return { ok: true, count: 0, attempts, waitedMs: t - startMs, timedOut: false, samples };
    }
    if (!probeValid && count === null) {
      if (t - startMs >= maxWaitMs) {
        return { ok: false, count: null, attempts, waitedMs: t - startMs, timedOut: false, probeError: 'INVALID_PROBE', samples };
      }
    } else if (t - startMs >= maxWaitMs) {
      return { ok: false, count, attempts, waitedMs: t - startMs, timedOut: true, samples };
    }
    const remaining = maxWaitMs - (t - startMs);
    const waitMs = Math.max(0, Math.min(pollMs, remaining > 0 ? remaining : 0));
    if (waitMs > 0) await sleepFn(waitMs);
    else if (maxWaitMs === 0) {
      // 0ms 等待：只测一次
      if (attempts >= 1) {
        return { ok: false, count, attempts, waitedMs: t - startMs, timedOut: true, samples };
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 探针漂移与负载门
// ---------------------------------------------------------------------------

export function aggregateProbeValues(values, mode = 'median') {
  const list = Array.isArray(values) ? values : [values];
  if (list.length === 0) return null;
  for (const v of list) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  }
  const sorted = list.slice().sort((a, b) => a - b);
  if (mode === 'median') {
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }
  if (mode === 'mean') return sorted.reduce((a, b) => a + b, 0) / sorted.length;
  if (mode === 'min') return sorted[0];
  if (mode === 'max') return sorted[sorted.length - 1];
  if (mode === 'first' || mode === 'single') return list[0];
  throw new Error(`unknown probe aggregate mode: ${mode}`);
}

export function evaluateProbeDeviation(value, baseline) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  if (typeof baseline !== 'number' || !Number.isFinite(baseline) || baseline <= 0) return null;
  const ratio = value / baseline;
  const deviation = Math.abs(ratio - 1);
  return {
    value,
    baseline,
    ratio,
    deviation,
    deviationPct: deviation * 100,
    within25: ratio >= 0.75 && ratio <= 1.25,
  };
}

// ---------------------------------------------------------------------------
// windowValid 判定（docs/06 §4.3 全部硬条件）
// ---------------------------------------------------------------------------

/**
 * 计算 windowValid。严格按 docs/06 §4.3 全项，缺字段/null/非零一律 false。
 */
export function computeWindowValid(record = {}) {
  if (!isPlainObjectLike(record)) record = {};
  const conditions = {};
  const add = (name, ok, actual, expected) => {
    conditions[name] = { ok: Boolean(ok), actual, expected };
  };
  const isZero = (v) => v === 0;
  const isTrue = (v) => v === true;
  const isFalse = (v) => v === false;

  add('drainTimedOut', isFalse(record.drainTimedOut), record.drainTimedOut, false);
  add('slotsBeforeLock', isZero(record.slotsBeforeLock), record.slotsBeforeLock, 0);
  add('preSlotsBeforeLock', isZero(record.preSlotsBeforeLock), record.preSlotsBeforeLock, 0);
  add('preChromeCount', isZero(record.preChromeCount), record.preChromeCount, 0);
  add('lockCreatedByWrapper', isTrue(record.lockCreatedByWrapper), record.lockCreatedByWrapper, true);
  add('lockHeldThroughout', isTrue(record.lockHeldThroughout), record.lockHeldThroughout, true);
  add('lockMissingDuringRunCount', isZero(record.lockMissingDuringRunCount), record.lockMissingDuringRunCount, 0);
  add('lockReleased', isTrue(record.lockReleased), record.lockReleased, true);
  add('lockExistsAfterRelease', isFalse(record.lockExistsAfterRelease), record.lockExistsAfterRelease, false);
  add('postChromeCount', isZero(record.postChromeCount), record.postChromeCount, 0);
  add('postSlotsBeforeRelease', isZero(record.postSlotsBeforeRelease), record.postSlotsBeforeRelease, 0);
  add('openContextsAfterClose', isZero(record.openContextsAfterClose), record.openContextsAfterClose, 0);
  add('contextsOpenAtEnd', isZero(record.contextsOpenAtEnd), record.contextsOpenAtEnd, 0);
  add('contextLeakMax', isZero(record.contextLeakMax), record.contextLeakMax, 0);
  add('contextTrackingValid', isTrue(record.contextTrackingValid), record.contextTrackingValid, true);
  add('foreignChromeMax', isZero(record.foreignChromeMax), record.foreignChromeMax, 0);
  add('foreignProbeInvalid', isFalse(record.foreignProbeInvalid), record.foreignProbeInvalid, false);
  add('foreignLockDetected', isFalse(record.foreignLockDetected), record.foreignLockDetected, false);
  add('foreignAccountingConsistent', isTrue(record.foreignAccountingConsistent), record.foreignAccountingConsistent, true);
  add('scriptExitCode', isZero(record.scriptExitCode), record.scriptExitCode, 0);
  add('fatalError', isFalse(record.fatalError), record.fatalError, false);
  add('pageErrorsTotal', isZero(record.pageErrorsTotal), record.pageErrorsTotal, 0);
  add('functionalPass', isTrue(record.functionalPass), record.functionalPass, true);

  // 配置了冻结基线时锁前探针是必需项（PASS 后才能建锁）；未配置基线时沿用旧语义（可省略，但 probesPass 仍会失败）。
  const preLockRequired = record.preLockProbeRequired === true;
  const preLockOk = preLockRequired ? isTrue(record.preLockProbePass) : record.preLockProbePass !== false;
  add('preLockProbePass', preLockOk, record.preLockProbePass, preLockRequired ? true : 'true|omitted');

  // 硬门阈值只准收紧：记录里的阈值若比默认更松，一律钳回默认值。
  const driftThreshold = clampUpperThreshold(record.prePostDriftThreshold, CLEAN_WINDOW_DEFAULTS.prePostDriftThreshold);
  const preDrift = record.preWindowDrift;
  const postDrift = record.postWindowDrift;
  const driftValid = typeof preDrift === 'number' && Number.isFinite(preDrift) && preDrift >= 0
    && typeof postDrift === 'number' && Number.isFinite(postDrift) && postDrift >= 0;
  const driftMax = driftValid ? Math.max(preDrift, postDrift) : null;
  add('preWindowDrift', driftValid && preDrift <= driftThreshold, preDrift, `<= ${driftThreshold}`);
  add('postWindowDrift', driftValid && postDrift <= driftThreshold, postDrift, `<= ${driftThreshold}`);
  add('prePostDriftMax', driftMax !== null && driftMax <= driftThreshold, driftMax, `<= ${driftThreshold}`);
  add('probesPass', isTrue(record.probesPass), record.probesPass, true);

  // probes 容器与 src/perf-gate/window-validator 同口径现场复核（防只用 probesPass 布尔自报洗绿）。
  const probeMin = PERF_GATE_WINDOW_POLICY.probeRatioMin;
  const probeMax = PERF_GATE_WINDOW_POLICY.probeRatioMax;
  const probes = isPlainObjectLike(record.probes) ? record.probes : {};
  const probeEntryOk = (entry) => {
    if (!isPlainObjectLike(entry) || entry.pass !== true) return false;
    const ratios = entry.ratioValues;
    if (!Array.isArray(ratios) || ratios.length === 0) return false;
    for (const r of ratios) if (!ratioWithinPolicy(r, probeMin, probeMax)) return false;
    return true;
  };
  const preWindowProbeEntry = probes.preWindow;
  const postWindowProbeEntry = probes.postWindow;
  add('probesPreWindow', probeEntryOk(preWindowProbeEntry), preWindowProbeEntry ?? null, `pass=true & ratioValues in [${probeMin}, ${probeMax}]`);
  add('probesPostWindow', probeEntryOk(postWindowProbeEntry), postWindowProbeEntry ?? null, `pass=true & ratioValues in [${probeMin}, ${probeMax}]`);
  let preLockProbeEntryOk;
  if (probes.preLock === undefined || probes.preLock === null) {
    preLockProbeEntryOk = record.preLockProbeRequired !== true;
  } else {
    const pl = probes.preLock;
    const devPct = isPlainObjectLike(pl) ? pl.maxDeviationPct : undefined;
    const ratios = isPlainObjectLike(pl) && Array.isArray(pl.ratioValues) ? pl.ratioValues : [];
    preLockProbeEntryOk = isPlainObjectLike(pl)
      && pl.pass !== false
      && typeof devPct === 'number' && Number.isFinite(devPct)
      && Math.abs(devPct) < PERF_GATE_WINDOW_POLICY.preLockProbeMaxDeviationPct
      && ratios.length > 0
      && ratios.every((r) => ratioWithinPolicy(r, probeMin, probeMax));
  }
  add('probesPreLock', preLockProbeEntryOk, probes.preLock ?? null, 'preLock present & pass/maxDeviationPct<25/ratioValues OR not required');

  // 锁内 post/pre 与锁外 post/pre 漂移比（docs/06 §4.3 + src/perf-gate 24 项同口径）。
  const inLockDrift = record.inLockPostDriftRatio !== undefined && record.inLockPostDriftRatio !== null
    ? record.inLockPostDriftRatio
    : record.postDriftRatio;
  const outerDrift = record.outerPostDriftRatio !== undefined && record.outerPostDriftRatio !== null
    ? record.outerPostDriftRatio
    : record.postDriftRatio;
  const ratioMin = PERF_GATE_WINDOW_POLICY.driftRatioMin;
  const ratioMax = PERF_GATE_WINDOW_POLICY.driftRatioMax;
  add('inLockPostDriftRatio', ratioWithinPolicy(inLockDrift, ratioMin, ratioMax), inLockDrift, `[${ratioMin}, ${ratioMax}]`);
  add('outerPostDriftRatio', ratioWithinPolicy(outerDrift, ratioMin, ratioMax), outerDrift, `[${ratioMin}, ${ratioMax}]`);

  const loadMaxPct = clampUpperThreshold(record.loadMaxPct, CLEAN_WINDOW_DEFAULTS.loadMaxPct);
  const loadMax = record.loadAvgMaxPct;
  const maxLoadObserved = record.maxLoadPctObserved !== undefined ? record.maxLoadPctObserved : record.loadAvgMaxPct;
  add('loadAvgMaxPct', typeof loadMax === 'number' && Number.isFinite(loadMax) && loadMax >= 0 && loadMax < loadMaxPct, loadMax, `< ${loadMaxPct}`);
  add('maxLoadPctObserved', typeof maxLoadObserved === 'number' && Number.isFinite(maxLoadObserved) && maxLoadObserved >= 0 && maxLoadObserved < loadMaxPct, maxLoadObserved, `< ${loadMaxPct}`);
  add('allLoadsOk', isTrue(record.allLoadsOk), record.allLoadsOk, true);

  const minCounts = resolveMinSampleCounts(record.minSampleCounts);
  add('sampleCountsMeetMinimum', sampleCountsMeetMinimum(record.sampleCounts, minCounts), record.sampleCounts ?? null, minCounts);

  const failed = Object.keys(conditions).filter((name) => !conditions[name].ok);
  const reasons = failed.map((name) => ({
    code: name,
    message: `${name}: actual=${JSON.stringify(conditions[name].actual)} expected=${JSON.stringify(conditions[name].expected)}`,
  }));
  const exclusiveWindow = record.lockCreatedByWrapper === true
    && record.lockHeldThroughout === true
    && (record.lockMissingDuringRunCount ?? 0) === 0;
  return {
    windowValid: failed.length === 0,
    exclusiveWindow,
    conditions,
    failed,
    reasons,
  };
}

// ---------------------------------------------------------------------------
// 完整干净窗流程
// ---------------------------------------------------------------------------

function defaultNow() {
  return Date.now();
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function collectProbeValue(provider, phase, ctx) {
  if (typeof provider === 'function') {
    return await provider(phase, ctx);
  }
  if (provider && typeof provider === 'object' && phase in provider) {
    return provider[phase];
  }
  return undefined;
}

function normalizeProbeRaw(raw) {
  if (raw === undefined || raw === null) return { provided: false, values: [] };
  if (typeof raw === 'number') return { provided: true, values: [raw] };
  if (Array.isArray(raw)) return { provided: true, values: raw };
  if (typeof raw === 'object' && raw.values !== undefined) {
    return { provided: true, values: Array.isArray(raw.values) ? raw.values : [raw.values] };
  }
  if (typeof raw === 'object' && raw.value !== undefined) {
    return { provided: true, values: [raw.value] };
  }
  return { provided: true, values: [raw] };
}

function collectLoadValues(raw) {
  if (raw === undefined || raw === null) return [];
  if (typeof raw === 'number') return [raw];
  if (Array.isArray(raw)) return raw.flatMap((v) => collectLoadValues(v));
  if (typeof raw === 'object') {
    const keys = ['loadSamples', 'hostLoadSamples', 'samples', 'values'];
    for (const key of keys) {
      if (raw[key] !== undefined) return collectLoadValues(raw[key]);
    }
    if (raw.loadAvgPct !== undefined) return [raw.loadAvgPct];
    if (raw.loadPct !== undefined) return [raw.loadPct];
  }
  return [raw];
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

function evaluateProbeSamples(raw, baseline, tolerance, aggregate, options = {}) {
  const normalized = normalizeProbeRaw(raw);
  if (!normalized.provided) return emptyProbeResult(tolerance);
  const agg = aggregateProbeValues(normalized.values, aggregate);
  const dev = evaluateProbeDeviation(agg, baseline);
  const ratio = dev ? dev.ratio : null;
  const rawRatios = normalized.values.map((v) => (
    typeof v === 'number' && Number.isFinite(v) && v > 0 && typeof baseline === 'number' && baseline > 0
      ? v / baseline
      : null
  ));
  const pass = dev !== null && (options.strict === true ? dev.deviation < tolerance : dev.deviation <= tolerance);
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

// 写进 outerMeta.probes 的形状必须能被 src/perf-gate/window-validator 的 evaluateCleanWindow 直接现场复核。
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

/**
 * 运行一次干净窗：排空 → 独占建锁 → 子进程 → pre/post 探针/负载 → 释放 → windowValid。
 * @param {object} options
 */
export async function runCleanWindow(options = {}) {
  const { teamDir, lockPath, slotsDir } = resolvePaths(options);
  if (!lockPath || !slotsDir) {
    throw new Error('runCleanWindow requires explicit teamDir (or lockPath + slotsDir); refusing to touch a default real .team directory');
  }
  if (typeof options.probeChrome !== 'function') {
    throw new Error('runCleanWindow requires options.probeChrome (tests must inject a fake; CLI supplies system probe)');
  }
  if (typeof options.runChild !== 'function' && typeof options.spawnChild !== 'function') {
    throw new Error('runCleanWindow requires options.runChild or options.spawnChild');
  }
  const nowFn = typeof options.now === 'function' ? options.now : defaultNow;
  const sleepFn = typeof options.sleep === 'function' ? options.sleep : defaultSleep;
  const pid = options.pid === undefined ? process.pid : options.pid;
  const token = options.token || crypto.randomBytes(16).toString('hex');
  const owner = options.owner || 'audit';
  const task = options.task || 'clean-window';
  const probeAggregate = options.probeAggregate || 'median';
  const baselineProbeRaw = options.probeBaseline ?? options.baselineProbe ?? options.baselineThroughput;
  const baselineProbe = typeof baselineProbeRaw === 'number' && Number.isFinite(baselineProbeRaw) && baselineProbeRaw > 0 ? baselineProbeRaw : null;
  const preLockTolerance = clampUpperThreshold(options.preLockProbeMaxDeviation, CLEAN_WINDOW_DEFAULTS.preLockProbeMaxDeviation);
  const windowTolerance = clampUpperThreshold(
    options.windowProbeMaxDeviation !== undefined ? options.windowProbeMaxDeviation : options.prePostDriftThreshold,
    CLEAN_WINDOW_DEFAULTS.windowProbeMaxDeviation,
  );
  const driftThreshold = clampUpperThreshold(options.prePostDriftThreshold, CLEAN_WINDOW_DEFAULTS.prePostDriftThreshold);
  const loadMaxPct = clampUpperThreshold(options.loadMaxPct, CLEAN_WINDOW_DEFAULTS.loadMaxPct);
  const postChromeWaitMs = options.postChromeWaitMs ?? CLEAN_WINDOW_DEFAULTS.postChromeWaitMs;
  const postChromePollMs = options.postChromePollMs ?? CLEAN_WINDOW_DEFAULTS.postChromePollMs;
  const healthPollMs = options.healthPollMs ?? CLEAN_WINDOW_DEFAULTS.healthPollMs;
  const timerSet = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
  const timerClear = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
  const drainPollMs = options.drainPollMs ?? options.pollIntervalMs ?? CLEAN_WINDOW_DEFAULTS.drainPollMs;
  const drainMaxMs = options.drainMaxMs ?? options.maxWaitMs ?? CLEAN_WINDOW_DEFAULTS.drainMaxMs;

  const startedAt = nowFn();
  const outerMeta = {
    schemaVersion: CLEAN_WINDOW_VERSION,
    tool: 'audit-clean-window',
    owner,
    task,
    pid,
    teamDir: teamDir || path.dirname(lockPath),
    lockPath,
    slotsDir,
    startedAt,
    // 默认失败关闭；后续步骤填充
    drainTimedOut: null,
    slotsBeforeLock: null,
    preSlotsBeforeLock: null,
    preChromeCount: null,
    lockCreatedByWrapper: false,
    lockHeldThroughout: false,
    lockMissingDuringRunCount: 0,
    lockReleased: false,
    lockExistsAfterRelease: null,
    postChromeCount: null,
    postSlotsBeforeRelease: null,
    openContextsAfterClose: null,
    contextsOpenAtEnd: null,
    foreignChromeMax: null,
    foreignProbeInvalid: false,
    foreignLockDetected: false,
    scriptExitCode: null,
    fatalError: false,
    pageErrorsTotal: null,
    preLockProbeProvided: false,
    preLockProbePass: null,
    preLockProbeValue: null,
    preLockProbeDrift: null,
    preWindowProbeValue: null,
    preWindowDrift: null,
    postWindowProbeValue: null,
    postWindowDrift: null,
    prePostDriftMax: null,
    prePostDriftThreshold: driftThreshold,
    windowProbeMaxDeviation: windowTolerance,
    preLockProbeMaxDeviation: preLockTolerance,
    preLockProbeRequired: baselineProbe !== null,
    probesPass: false,
    loadSamples: [],
    loadAvgMaxPct: null,
    maxLoadPctObserved: null,
    loadMaxPct,
    allLoadsOk: false,
    // 与 src/perf-gate/window-validator 对齐的现场复核字段（默认全部失败关闭）
    probes: {
      preLock: null,
      preWindow: null,
      postWindow: null,
      preLockProbeRequired: baselineProbe !== null,
      aggregate: probeAggregate,
      baseline: baselineProbe,
    },
    inLockPostDriftRatio: null,
    outerPostDriftRatio: null,
    outerProbeProvided: false,
    postDriftRatio: null,
    functionalPass: null,
    contextLeakMax: null,
    contextTrackingValid: null,
    sampleCounts: null,
    foreignAccountingConsistent: false,
    exclusiveWindow: false,
    perfGateRecheck: null,
    perfGateRecheckDivergence: null,
  };

  let aborted = null;
  let lockInfo = null;
  let drainResult = null;
  let releaseResult = null;
  let childResult = null;
  let childError = null;
  let healthSamples = [];
  let lockHeld = true;
  let lockMissingCount = 0;
  let foreignChromeMax = 0;
  let foreignProbeInvalid = false;
  let lockCheckCount = 0;
  let foreignLockDetected = false;
  let browserRootPid = options.rootPid ?? null;
  let postChromeWait = null;
  let preLockProbeResult = emptyProbeResult(preLockTolerance);

  const finalizeWindowVerdict = (meta) => {
    meta.exclusiveWindow = meta.lockCreatedByWrapper === true
      && meta.lockHeldThroughout === true
      && meta.lockMissingDuringRunCount === 0;
    meta.foreignAccountingConsistent = meta.foreignProbeInvalid === false
      && typeof meta.foreignChromeMax === 'number'
      && Number.isFinite(meta.foreignChromeMax)
      && meta.foreignChromeMax >= 0;
    const validation = computeWindowValid(meta);
    const perfGate = evaluateCleanWindow({ outerMeta: meta });
    meta.perfGateRecheck = {
      windowValid: perfGate.windowValid,
      exclusiveWindow: perfGate.exclusiveWindow,
      failedChecks: perfGate.failedChecks.slice(),
      checks: perfGate.checks,
    };
    meta.perfGateRecheckDivergence = validation.windowValid !== perfGate.windowValid;
    meta.windowValid = validation.windowValid && perfGate.windowValid;
    meta.windowValidFailed = validation.failed;
    meta.windowValidReasons = validation.reasons;
    meta.windowValidConditions = validation.conditions;
    return { validation, perfGate };
  };

  const probeCtx = { now: nowFn, sleep: sleepFn };

  // ---- 1. 锁前探针（配置基线时必需；未提供或失败都不得建锁）----
  if (baselineProbe !== null) {
    const rawPreLock = await collectProbeValue(options.runProbes, 'preLock', { ...probeCtx, phase: 'preLock' });
    preLockProbeResult = evaluateProbeSamples(rawPreLock, baselineProbe, preLockTolerance, probeAggregate, { strict: true });
    if (preLockProbeResult.provided) {
      outerMeta.preLockProbeProvided = true;
      outerMeta.preLockProbeValue = preLockProbeResult.value;
      outerMeta.preLockProbeDrift = preLockProbeResult.deviation;
      outerMeta.preLockProbeMaxDeviationPct = preLockProbeResult.deviationPct;
      outerMeta.preLockProbePass = preLockProbeResult.pass;
      outerMeta.probes.preLock = probeMetaEntry(preLockProbeResult);
      if (!outerMeta.preLockProbePass) {
        aborted = 'pre-lock-probe-failed';
      }
    } else {
      outerMeta.preLockProbePass = null;
      outerMeta.probes.preLock = null;
      aborted = 'pre-lock-probe-failed';
    }
  } else {
    outerMeta.preLockProbePass = null;
  }
  if (aborted) {
    outerMeta.fatalError = false;
    outerMeta.lockExistsAfterRelease = fs.existsSync(lockPath);
    outerMeta.endedAt = nowFn();
    finalizeWindowVerdict(outerMeta);
    return { ok: false, windowValid: outerMeta.windowValid, aborted, outerMeta };
  }

  // ---- 2. 严格排空 ----
  const drain = await drainForExclusiveLock({
    lockPath,
    slotsDir,
    probeChrome: options.probeChrome,
    now: nowFn,
    sleep: sleepFn,
    pollIntervalMs: drainPollMs,
    maxWaitMs: drainMaxMs,
    requiredConsecutiveClean: options.drainConsecutiveClean ?? CLEAN_WINDOW_DEFAULTS.drainConsecutiveClean,
    minCleanIntervalMs: options.drainMinCleanIntervalMs ?? CLEAN_WINDOW_DEFAULTS.drainMinCleanIntervalMs,
    onSample: options.onDrainSample,
    rootPid: browserRootPid,
  });
  drainResult = drain;
  outerMeta.drainTimedOut = drain.drainTimedOut;
  outerMeta.drainRounds = drain.rounds;
  outerMeta.drainSamples = drain.samples;
  outerMeta.drainElapsedMs = drain.elapsedMs;
  if (!drain.ok) {
    aborted = 'drain-timeout';
    outerMeta.lockExistsAfterRelease = fs.existsSync(lockPath);
    outerMeta.endedAt = nowFn();
    finalizeWindowVerdict(outerMeta);
    return { ok: false, windowValid: outerMeta.windowValid, aborted, outerMeta };
  }

  const slotsBeforeLock = countActiveSlots(slotsDir);
  outerMeta.slotsBeforeLock = slotsBeforeLock;
  const preLockProbeChrome = await safeProbeChrome(options.probeChrome, { rootPid: browserRootPid });
  const chromeBeforeLock = preLockProbeChrome.valid ? preLockProbeChrome.totalChrome : null;
  outerMeta.chromeBeforeLock = chromeBeforeLock;

  // ---- 3. 原子建锁（wx）----
  const lockCreatedAt = nowFn();
  const create = createExclusiveLock({
    lockPath,
    owner,
    task,
    pid,
    token,
    now: () => lockCreatedAt,
    slotsBeforeLock,
    chromeBeforeLock,
  });
  if (!create.ok) {
    aborted = 'lock-create-failed';
    outerMeta.lockCreateCode = create.code;
    outerMeta.lockCreateError = create.message;
    outerMeta.lockExistsAfterRelease = fs.existsSync(lockPath);
    outerMeta.endedAt = nowFn();
    finalizeWindowVerdict(outerMeta);
    return { ok: false, windowValid: outerMeta.windowValid, aborted, outerMeta };
  }
  lockInfo = create;
  outerMeta.lockedAt = lockCreatedAt;
  outerMeta.lockCreatedByWrapper = true;
  outerMeta.lockHeldThroughout = true;

  const performHealthCheck = async (label, opts = {}) => {
    lockCheckCount += 1;
    const read = readLockFile(lockPath);
    const lockPresent = read.exists;
    const ownerMatch = read.lock ? lockMatchesOwner(read.lock, { pid, token }) : false;
    if (lockPresent && !ownerMatch) foreignLockDetected = true;
    const lockOk = lockPresent && ownerMatch;
    if (!lockOk) {
      lockHeld = false;
      lockMissingCount += 1;
    }
    const activeSlots = countActiveSlots(slotsDir);
    const probe = await safeProbeChrome(options.probeChrome, { rootPid: opts.rootPid ?? browserRootPid });
    if (!probe.valid) {
      foreignProbeInvalid = true;
      foreignChromeMax = null;
    } else if (foreignChromeMax !== null) {
      if (probe.foreignChrome === null || probe.foreignChrome === undefined) {
        foreignProbeInvalid = true;
        foreignChromeMax = null;
      } else {
        foreignChromeMax = Math.max(foreignChromeMax, probe.foreignChrome);
      }
    }
    const sample = {
      label,
      t: nowFn(),
      lockPresent,
      lockOwnerMatch: ownerMatch,
      lockOk,
      activeSlots,
      chromeTotal: probe.valid ? probe.totalChrome : null,
      chromeOwn: probe.valid ? probe.ownChrome : null,
      chromeForeign: probe.valid ? probe.foreignChrome : null,
      chromeProbeValid: probe.valid,
      chromeProbeError: probe.error,
    };
    healthSamples.push(sample);
    return sample;
  };

  // 所有健康检查串行化，避免周期巡检与子进程 sampleHealth 并发交错破坏计数/顺序。
  let healthChain = Promise.resolve();
  const recordHealth = (label, opts = {}) => {
    const run = healthChain.then(() => performHealthCheck(label, opts));
    healthChain = run.then(() => {}, () => {});
    return run;
  };

  // 持锁期间的主动周期巡检器（覆盖 preWindow、child 运行期、postWindow）。
  let pollerStopped = true;
  let pollerLoopPromise = null;
  let pollerTimer = null;
  let pollerWake = null;
  const startPoller = () => {
    if (pollerLoopPromise || !(healthPollMs > 0)) return;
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
              timerClear(pollerTimer);
              pollerTimer = null;
            }
            pollerWake = null;
            resolve();
          };
          pollerWake = done;
          pollerTimer = timerSet(done, healthPollMs);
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
      timerClear(pollerTimer);
      pollerTimer = null;
    }
    if (pollerLoopPromise) {
      await pollerLoopPromise;
      pollerLoopPromise = null;
    }
  };

  // 建锁后立即复核（preChromeCount / preSlotsBeforeLock）
  const postLockHealth = await recordHealth('post-lock');
  outerMeta.preSlotsBeforeLock = postLockHealth.activeSlots;
  outerMeta.preChromeCount = postLockHealth.chromeProbeValid ? postLockHealth.chromeTotal : null;
  outerMeta.preChromeOwn = postLockHealth.chromeProbeValid ? postLockHealth.chromeOwn : null;
  outerMeta.preChromeForeign = postLockHealth.chromeProbeValid ? postLockHealth.chromeForeign : null;

  const cleanupRelease = async (reasonLabel) => {
    if (releaseResult) return releaseResult;
    const finalHealth = await recordHealth(reasonLabel || 'before-release');
    outerMeta.postSlotsBeforeRelease = finalHealth.activeSlots;
    const release = releaseExclusiveLock({ lockPath, pid, token, now: nowFn });
    releaseResult = release;
    outerMeta.lockReleased = release.released;
    outerMeta.releasedPath = release.releasedPath || null;
    outerMeta.lockExistsAfterRelease = release.lockExistsAfterRelease;
    outerMeta.releaseCode = release.code;
    if (release.foreignLock) {
      outerMeta.foreignLockDetected = true;
      lockHeld = false;
    }
    outerMeta.releasedAt = nowFn();
    return release;
  };

  if (outerMeta.preSlotsBeforeLock !== 0 || outerMeta.preChromeCount !== 0) {
    aborted = 'post-lock-not-clean';
    await cleanupRelease('before-release');
    outerMeta.lockHeldThroughout = lockHeld;
    outerMeta.lockMissingDuringRunCount = lockMissingCount;
    outerMeta.foreignChromeMax = foreignChromeMax;
    outerMeta.foreignProbeInvalid = foreignProbeInvalid;
    outerMeta.foreignLockDetected = foreignLockDetected;
    outerMeta.scriptExitCode = null;
    outerMeta.fatalError = false;
    outerMeta.healthSamples = healthSamples;
    outerMeta.endedAt = nowFn();
    finalizeWindowVerdict(outerMeta);
    return { ok: false, windowValid: outerMeta.windowValid, aborted, outerMeta };
  }

  // ---- 4. 锁内 preWindow 探针 ----
  const evaluatePhaseProbe = async (phase) => {
    if (baselineProbe === null) return emptyProbeResult(windowTolerance);
    const raw = await collectProbeValue(options.runProbes, phase, {
      ...probeCtx,
      phase,
      teamDir,
      lockPath,
      slotsDir,
      health: healthSamples,
    });
    return evaluateProbeSamples(raw, baselineProbe, windowTolerance, probeAggregate);
  };

  let preWindowProbe = emptyProbeResult(windowTolerance);
  let postWindowProbe = emptyProbeResult(windowTolerance);
  const runHostLoadCollector = async (phase, extra) => {
    const values = [];
    if (typeof options.runHostLoad === 'function') {
      try {
        const raw = await options.runHostLoad(phase, {
          ...probeCtx,
          phase,
          teamDir,
          lockPath,
          slotsDir,
        });
        values.push(...collectLoadValues(raw));
      } catch {
        values.push(NaN);
      }
    }
    if (extra !== undefined) values.push(...collectLoadValues(extra));
    return values;
  };

  try {
    startPoller();
    await recordHealth('pre-window');
    preWindowProbe = await evaluatePhaseProbe('preWindow');
    outerMeta.preWindowProbeValue = preWindowProbe.value;
    outerMeta.preWindowDrift = preWindowProbe.deviation;
    outerMeta.probes.preWindow = probeMetaEntry(preWindowProbe);

    // ---- 5. 子进程（测试用假 child；CLI 注入 spawnChild）----
    const loadSampleCollector = [];
    const childCtx = {
      teamDir,
      lockPath,
      slotsDir,
      lockInfo: {
        owner,
        task,
        pid,
        startIso: lockInfo.startIso,
      },
      setBrowserRootPid(rootPid) {
        browserRootPid = rootPid;
        outerMeta.browserRootPid = rootPid;
      },
      sampleHealth: (label) => recordHealth(label || 'child-sample', { rootPid: browserRootPid }),
      recordSample: (label) => recordHealth(label || 'child-sample', { rootPid: browserRootPid }),
      addLoadSample: (value) => loadSampleCollector.push(...collectLoadValues(value)),
      now: nowFn,
      sleep: sleepFn,
    };
    outerMeta.childStartedAt = nowFn();
    const childRunner = typeof options.runChild === 'function' ? options.runChild : options.spawnChild;
    let childPromise = null;
    try {
      childPromise = Promise.resolve(childRunner(childCtx));
    } catch (err) {
      childError = err && err.message ? err.message : String(err);
      childResult = { exitCode: 1, fatalError: true };
    }
    if (childPromise) {
      // 短 child 也至少在其运行窗口内穿插一次即时巡检（周期 timer 可能尚未触发）。
      await recordHealth('poll:child-start');
      try {
        childResult = await childPromise;
      } catch (err) {
        childError = err && err.message ? err.message : String(err);
        childResult = { exitCode: 1, fatalError: true };
      }
    }
    outerMeta.childFinishedAt = nowFn();
    if (childResult && !isPlainObjectLike(childResult)) {
      childResult = { exitCode: null, rawResult: childResult };
    }
    if (!childResult || typeof childResult !== 'object') childResult = {};
    if (childResult.browserRootPid !== undefined || childResult.rootPid !== undefined) {
      browserRootPid = childResult.browserRootPid ?? childResult.rootPid;
      outerMeta.browserRootPid = browserRootPid;
    }

    // ---- 6. 子进程结束后的持锁探针 / 健康检查 ----
    await recordHealth('post-child', { rootPid: browserRootPid });
    postWindowProbe = await evaluatePhaseProbe('postWindow');
    outerMeta.postWindowProbeValue = postWindowProbe.value;
    outerMeta.postWindowDrift = postWindowProbe.deviation;
    outerMeta.probes.postWindow = probeMetaEntry(postWindowProbe);
    const inLockPostDriftRatio = (
      typeof preWindowProbe.value === 'number' && Number.isFinite(preWindowProbe.value) && preWindowProbe.value > 0
      && typeof postWindowProbe.value === 'number' && Number.isFinite(postWindowProbe.value) && postWindowProbe.value > 0
    ) ? postWindowProbe.value / preWindowProbe.value : null;
    outerMeta.inLockPostDriftRatio = inLockPostDriftRatio;
    outerMeta.outerPostDriftRatio = null;
    outerMeta.postDriftRatio = inLockPostDriftRatio;

    // host load：子进程结果 + 注入 provider + 收集器
    const loadSamples = [];
    loadSamples.push(...loadSampleCollector);
    for (const key of ['loadSamples', 'hostLoadSamples', 'loadSample']) {
      if (childResult[key] !== undefined) loadSamples.push(...collectLoadValues(childResult[key]));
    }
    if (options.loadSamples !== undefined) loadSamples.push(...collectLoadValues(options.loadSamples));
    loadSamples.push(...await runHostLoadCollector('postWindow', undefined));
    outerMeta.loadSamples = loadSamples;
    if (loadSamples.length > 0) {
      let maxLoad = -Infinity;
      let allValid = true;
      for (const v of loadSamples) {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100) {
          allValid = false;
          continue;
        }
        if (v > maxLoad) maxLoad = v;
      }
      outerMeta.loadAvgMaxPct = Number.isFinite(maxLoad) ? maxLoad : null;
      outerMeta.allLoadsOk = allValid && loadSamples.length > 0 && maxLoad < loadMaxPct;
    } else {
      outerMeta.loadAvgMaxPct = null;
      outerMeta.allLoadsOk = false;
    }
    outerMeta.maxLoadPctObserved = outerMeta.loadAvgMaxPct;

    // 周期巡检覆盖到 postWindow 结束；进入尾态 postChrome 轮询前停止，避免与尾态探针交错。
    await stopPoller();

    // postChromeCount：尾态实测 + 允许轮询等待归零最多 15s
    const postChildHealth = healthSamples[healthSamples.length - 1];
    const initialPostCount = postChildHealth && postChildHealth.chromeProbeValid ? postChildHealth.chromeTotal : null;
    if (initialPostCount === 0) {
      postChromeWait = { ok: true, count: 0, attempts: 1, waitedMs: 0, timedOut: false };
      outerMeta.postChromeCount = 0;
    } else if (initialPostCount === null) {
      outerMeta.postChromeCount = null;
      outerMeta.postChromeWaitTimedOut = false;
    } else {
      postChromeWait = await waitForChromeZero({
        probeChrome: options.probeChrome,
        initialCount: initialPostCount,
        maxWaitMs: postChromeWaitMs,
        pollIntervalMs: postChromePollMs,
        now: nowFn,
        sleep: sleepFn,
        rootPid: browserRootPid,
      });
      outerMeta.postChromeCount = postChromeWait.ok ? 0 : postChromeWait.count;
      outerMeta.postChromeWaitTimedOut = Boolean(postChromeWait.timedOut);
      outerMeta.postChromeWaitAttempts = postChromeWait.attempts;
      outerMeta.postChromeWaitMs = postChromeWait.waitedMs;
      await recordHealth('post-chrome-wait', { rootPid: browserRootPid });
    }
  } catch (err) {
    childError = childError || (err && err.message ? err.message : String(err));
    outerMeta.fatalError = true;
  } finally {
    await stopPoller();
  }

  // ---- 7. 收尾字段（即使异常也释放锁并落 outerMeta）----
  const finalPostHealth = healthSamples[healthSamples.length - 1] || null;
  if (outerMeta.postChromeCount === null && finalPostHealth && finalPostHealth.chromeProbeValid) {
    outerMeta.postChromeCount = finalPostHealth.chromeTotal;
  }

  const resultObj = childResult && typeof childResult === 'object' ? childResult : {};
  if (typeof resultObj.exitCode === 'number' || typeof resultObj.scriptExitCode === 'number') {
    outerMeta.scriptExitCode = resultObj.exitCode !== undefined ? resultObj.exitCode : resultObj.scriptExitCode;
  }
  if (resultObj.fatalError !== undefined) {
    outerMeta.fatalError = Boolean(resultObj.fatalError) || outerMeta.fatalError === true;
  }
  // 子进程未上报的页面错误/上下文泄漏字段保持 null（绝不默认 0 假绿）；computeWindowValid 对 null 判 false。
  let pageErrorsTotalRaw = null;
  if (resultObj.pageErrorsTotal !== undefined) pageErrorsTotalRaw = resultObj.pageErrorsTotal;
  else if (Array.isArray(resultObj.pageErrors)) pageErrorsTotalRaw = resultObj.pageErrors.length;
  else if (typeof resultObj.pageErrors === 'number') pageErrorsTotalRaw = resultObj.pageErrors;
  outerMeta.pageErrorsTotal = pageErrorsTotalRaw;

  outerMeta.openContextsAfterClose = resultObj.openContextsAfterClose !== undefined ? resultObj.openContextsAfterClose : null;
  let openAtEndRaw = null;
  if (resultObj.contextsOpenAtEnd !== undefined) openAtEndRaw = resultObj.contextsOpenAtEnd;
  else if (resultObj.openContextsAtEnd !== undefined) openAtEndRaw = resultObj.openContextsAtEnd;
  outerMeta.contextsOpenAtEnd = openAtEndRaw;
  outerMeta.contextTrackingValid = typeof resultObj.contextTrackingValid === 'boolean' ? resultObj.contextTrackingValid : null;
  let contextLeakRaw = null;
  if (typeof resultObj.contextLeakMax === 'number') contextLeakRaw = resultObj.contextLeakMax;
  else if (typeof outerMeta.openContextsAfterClose === 'number' && typeof outerMeta.contextsOpenAtEnd === 'number') {
    contextLeakRaw = Math.max(outerMeta.openContextsAfterClose, outerMeta.contextsOpenAtEnd);
  }
  outerMeta.contextLeakMax = contextLeakRaw;
  outerMeta.functionalPass = typeof resultObj.functionalPass === 'boolean'
    ? resultObj.functionalPass
    : (typeof resultObj.functionalOk === 'boolean' ? resultObj.functionalOk : null);
  outerMeta.sampleCounts = isPlainObjectLike(resultObj.sampleCounts) ? { ...resultObj.sampleCounts } : null;

  const preLockPassed = baselineProbe === null
    ? outerMeta.preLockProbePass !== false
    : (preLockProbeResult.provided === true && preLockProbeResult.pass === true);
  outerMeta.probesPass = Boolean(
    baselineProbe !== null
    && preLockPassed
    && preWindowProbe.provided === true && preWindowProbe.pass === true
    && postWindowProbe.provided === true && postWindowProbe.pass === true,
  );
  outerMeta.preWindowDriftPct = preWindowProbe.deviation !== null && preWindowProbe.deviation !== undefined ? preWindowProbe.deviation * 100 : null;
  outerMeta.postWindowDriftPct = postWindowProbe.deviation !== null && postWindowProbe.deviation !== undefined ? postWindowProbe.deviation * 100 : null;
  const driftValues = [preWindowProbe.deviation, postWindowProbe.deviation];
  outerMeta.prePostDriftMax = driftValues.every((v) => typeof v === 'number' && Number.isFinite(v))
    ? Math.max(preWindowProbe.deviation, postWindowProbe.deviation)
    : null;
  outerMeta.prePostDriftMaxPct = outerMeta.prePostDriftMax !== null ? outerMeta.prePostDriftMax * 100 : null;
  outerMeta.probeBaseline = baselineProbe;
  outerMeta.preLockProbeMaxDeviation = preLockTolerance;
  outerMeta.windowProbeMaxDeviation = windowTolerance;
  outerMeta.childError = childError;

  // 释放锁（按 token 核验产权；若被外来锁替换则不动）
  await cleanupRelease('before-release');

  outerMeta.lockHeldThroughout = lockHeld;
  outerMeta.lockMissingDuringRunCount = lockMissingCount;
  outerMeta.lockCheckCount = lockCheckCount;
  outerMeta.foreignChromeMax = foreignChromeMax;
  outerMeta.foreignProbeInvalid = foreignProbeInvalid;
  outerMeta.foreignLockDetected = foreignLockDetected || Boolean(releaseResult && releaseResult.foreignLock);
  outerMeta.healthSamples = healthSamples;
  outerMeta.endedAt = nowFn();
  outerMeta.durationMs = outerMeta.endedAt - startedAt;

  if (outerMeta.postSlotsBeforeRelease === null || outerMeta.postSlotsBeforeRelease === undefined) {
    outerMeta.postSlotsBeforeRelease = countActiveSlots(slotsDir);
  }

  finalizeWindowVerdict(outerMeta);

  return {
    ok: outerMeta.windowValid,
    windowValid: outerMeta.windowValid,
    aborted: null,
    outerMeta,
  };
}

function isPlainObjectLike(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// 系统探针 / CLI（只有直接执行 CLI 才会用到；测试全部注入假实现）
// ---------------------------------------------------------------------------

/** 只读列出 OS 进程 [{pid, ppid, name}]。 */
export function listSystemProcessesDefault() {
  if (process.platform === 'win32') {
    try {
      const ps = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress';
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000,
      }).trim();
      if (!out) return [];
      const parsed = JSON.parse(out);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      return list.map((p) => ({
        pid: Number(p.ProcessId),
        ppid: Number(p.ParentProcessId),
        name: String(p.Name || ''),
      })).filter((p) => Number.isFinite(p.pid));
    } catch {
      try {
        const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
        const procs = [];
        for (const line of out.split(/\r?\n/)) {
          const m = line.match(/^"([^"]+)","(\d+)"/);
          if (m) procs.push({ pid: Number(m[2]), ppid: -1, name: m[1] });
        }
        return procs;
      } catch {
        return [];
      }
    }
  }
  try {
    const out = execFileSync('ps', ['-eo', 'pid=,ppid=,comm='], { encoding: 'utf8', timeout: 15000 });
    const procs = [];
    for (const line of out.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 3) {
        const pid = Number(parts[0]);
        const ppid = Number(parts[1]);
        const name = parts.slice(2).join(' ');
        if (Number.isFinite(pid)) procs.push({ pid, ppid: Number.isFinite(ppid) ? ppid : -1, name });
      }
    }
    return procs;
  } catch {
    return [];
  }
}

/** 默认 probeChrome：从系统进程表过滤 chrome 进程（只读）。 */
export function probeChromeProcessesDefault() {
  const all = listSystemProcessesDefault();
  return all.filter((p) => isChromeProcessName(p.name));
}

/** 采样宿主 CPU 负载（百分比 0-100，200ms 窗口）。 */
export async function sampleHostLoadPctDefault(windowMs = 200) {
  const snap = () => {
    const cpus = os.cpus();
    let idle = 0;
    let total = 0;
    for (const cpu of cpus) {
      for (const key of Object.keys(cpu.times)) total += cpu.times[key];
      idle += cpu.times.idle;
    }
    return { idle, total };
  };
  const a = snap();
  await new Promise((resolve) => setTimeout(resolve, windowMs));
  const b = snap();
  const totalDelta = b.total - a.total;
  const idleDelta = b.idle - a.idle;
  if (totalDelta <= 0) return 0;
  const busy = 1 - idleDelta / totalDelta;
  return Math.max(0, Math.min(100, busy * 100));
}

function parseCliArgs(argv) {
  const args = {
    teamDir: null,
    task: 'clean-window',
    owner: 'audit',
    cmd: null,
    out: null,
    probeBaseline: null,
    probeCmd: null,
    drainMaxMs: null,
    drainPollMs: null,
    postChromeWaitMs: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--team-dir') args.teamDir = argv[++i];
    else if (arg === '--task') args.task = argv[++i];
    else if (arg === '--owner') args.owner = argv[++i];
    else if (arg === '--cmd') args.cmd = argv[++i];
    else if (arg === '--out') args.out = argv[++i];
    else if (arg === '--probe-baseline') args.probeBaseline = Number(argv[++i]);
    else if (arg === '--probe-cmd') args.probeCmd = argv[++i];
    else if (arg === '--drain-max-ms') args.drainMaxMs = Number(argv[++i]);
    else if (arg === '--drain-poll-ms') args.drainPollMs = Number(argv[++i]);
    else if (arg === '--post-chrome-wait-ms') args.postChromeWaitMs = Number(argv[++i]);
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function runProbeCommandDefault(cmd) {
  const res = spawnSync(cmd, { shell: true, encoding: 'utf8', timeout: 120000 });
  if (res.status !== 0) throw new Error(`probe command exited with ${res.status}${res.stderr ? `: ${res.stderr.trim()}` : ''}`);
  const lines = String(res.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  const last = lines.length ? lines[lines.length - 1].trim() : '';
  const value = Number(last);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`probe command did not print a positive number: ${JSON.stringify(last)}`);
  return value;
}

async function runCli(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    console.error(`[clean-window] ${err.message}`);
    return 2;
  }
  if (args.help) {
    console.log('usage: node tools/harness/clean-window.mjs --team-dir <dir> --cmd "<command>" [--out <outerMeta.json>] [--probe-baseline N --probe-cmd "<cmd>"]');
    return 0;
  }
  if (!args.teamDir || !args.cmd) {
    console.error('[clean-window] --team-dir and --cmd are required (never defaults to real .team)');
    return 2;
  }
  const realProbes = {
    listProcesses: listSystemProcessesDefault,
    probeChrome: probeChromeProcessesDefault,
    sampleHostLoadPct: sampleHostLoadPctDefault,
  };
  const spawnChild = (ctx) => new Promise((resolve) => {
    const child = spawn(args.cmd, { shell: true, stdio: 'inherit', env: process.env, cwd: process.cwd() });
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      resolve(result);
    };
    child.on('error', (err) => finish({ exitCode: 1, fatalError: true, childError: err.message }));
    child.on('exit', (code, signal) => {
      const exitCode = code !== null && code !== undefined ? code : (signal ? 128 : 1);
      // CLI 未测量页面错误/context 泄漏，不伪造 0：保持未上报（null），交由上层/未来 wrapper 注入。
      finish({ exitCode, fatalError: false });
    });
  });
  const result = await runCleanWindow({
    teamDir: args.teamDir,
    task: args.task,
    owner: args.owner,
    probeChrome: realProbes.probeChrome,
    runHostLoad: () => realProbes.sampleHostLoadPct(),
    runChild: spawnChild,
    probeBaseline: args.probeBaseline !== null && Number.isFinite(args.probeBaseline) ? args.probeBaseline : undefined,
    runProbes: args.probeCmd ? async (phase) => {
      if (phase === 'preLock' || phase === 'preWindow' || phase === 'postWindow') return runProbeCommandDefault(args.probeCmd);
      return undefined;
    } : undefined,
    drainMaxMs: Number.isFinite(args.drainMaxMs) ? args.drainMaxMs : undefined,
    drainPollMs: Number.isFinite(args.drainPollMs) ? args.drainPollMs : undefined,
    postChromeWaitMs: Number.isFinite(args.postChromeWaitMs) ? args.postChromeWaitMs : undefined,
    rootPid: null,
  });
  const payload = JSON.stringify(result.outerMeta, null, 2) + '\n';
  if (args.out) {
    const outAbs = path.resolve(args.out);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, payload, 'utf8');
    console.log(`[clean-window] ${result.windowValid ? 'windowValid=true' : 'windowValid=false'} → ${outAbs}`);
  } else {
    process.stdout.write(payload);
  }
  return result.windowValid ? 0 : 1;
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : null;
if (invokedPath && import.meta.url === invokedPath) {
  runCli().then((code) => { process.exitCode = code; }).catch((err) => {
    console.error(`[clean-window] fatal: ${err && err.message ? err.message : err}`);
    process.exitCode = 2;
  });
}
