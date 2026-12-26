#!/usr/bin/env node
// M391: formal clean-window outerMeta preflight validator CLI (docs/06 §4.3).
//
// Pure Node, read-only: reads one outerMeta JSON document (file or stdin),
// runs the formal validators in memory and prints a structured verdict. Never
// launches a browser, never writes files (no reports/, no lock/slot files),
// never touches .team/chrome.lock and never relaxes any hard-gate threshold.
//
// Checks (all fail-closed; the 27-field list is single-sourced):
//   m1: 27 required own fields + M369 verifyM1WindowOuterMeta
//       (evaluateCleanWindow recomputation + self-report conflict checks).
//   m2: 27 required own fields + M360 verifyWindowOuterMeta + M344
//       validateColdDeckOuterMeta (optional expectedColdSamples binding) +
//       M339 validateOuterMeta (through validateM2ReportSchema, errors filtered
//       to outerMeta.*) + M346 verifyOuterMeta (through
//       produceM2FormalGateReport with a fixed synthetic probe bundle, errors
//       filtered to outerMeta.*).
//
// Input handling: own enumerable fields are snapshotted exactly once into a
// fresh strict-JSON tree (throwing getters, cycles, depth > 64, non-finite
// numbers, undefined values, dangerous keys, symbol keys and non-plain objects
// are structured snapshot failures, never exceptions). Validators see the
// snapshot, so caller objects are never mutated. The returned verdict is
// deep-frozen. Exit codes: 0 = pass, 1 = validation rejection, 2 = usage / IO /
// bad JSON / unknown argument.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { M1_FORMAL_REQUIRED_OUTER_META_FIELDS } from '../m1/formal-gate-schema.mjs';
import { verifyM1WindowOuterMeta } from '../m1/formal-window-orchestrator.mjs';
import {
  M2_FORMAL_GAMES,
  M2_FORMAL_MILESTONE,
  M2_FORMAL_REPORT_KIND,
  M2_FORMAL_REQUIRED_OUTER_META_FIELDS,
  M2_FORMAL_SCHEMA_VERSION,
  validateM2ReportSchema,
} from '../m2/formal-gate-schema.mjs';
import { validateColdDeckOuterMeta } from '../m2/cold-deck-timing.mjs';
import { verifyWindowOuterMeta } from '../m2/formal-window-orchestrator.mjs';
import {
  M2_MEASUREMENT_BUNDLE_KIND,
  M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  produceM2FormalGateReport,
} from '../m2/formal-gate-producer.mjs';

export const MILESTONES = Object.freeze(['m1', 'm2', 'both']);

export const CHECK_OUTERMETA_EXIT_CODES = Object.freeze({
  OK: 0,
  REJECTED: 1,
  ERROR: 2,
});

const MAX_SNAPSHOT_DEPTH = 64;
const MAX_ARRAY_LENGTH = 1_000_000;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PROBE_GENERATED_AT = '2026-12-26T00:00:00.000Z';
const ALLOWED_OPTION_KEYS = Object.freeze(['milestone', 'expectedColdSamples']);

export const USAGE = `usage: node tools/harness/check-outermeta.mjs --outer-meta <path|-> [--milestone m1|m2|both] [--expected-cold-samples <n>] [--json] [--help]

正式干净窗外层 outerMeta 预检 CLI（docs/06 §4.3；纯 Node，只读输入，不启动浏览器，不写盘）：
  --outer-meta <path|->       待校验的 outerMeta JSON 文件路径，或 - 从 stdin 读取（必需）
  --milestone m1|m2|both      校验口径（默认 m1）：
                                m1   = 27 必需字段 + verifyM1WindowOuterMeta（evaluateCleanWindow 复核 + 自报冲突）
                                m2   = 27 必需字段 + verifyWindowOuterMeta + validateColdDeckOuterMeta
                                       + validateM2ReportSchema 的 outerMeta 路径（M339 validateOuterMeta）
                                       + produceM2FormalGateReport 的 outerMeta 路径（M346 verifyOuterMeta）
                                both = 同时执行 m1 与 m2 全部检查
  --expected-cold-samples <n> M2 冷卡组同窗绑定：提供时把同一非负整数同时传给
                               verifyWindowOuterMeta 与 validateColdDeckOuterMeta 的 expectedColdSamples；
                               缺省不绑定；仅 m2/both 可用
  --json                      输出机器可读 JSON（stdout）：{ ok, milestone, checks, problems }
  --help, -h                  显示本帮助

退出码：0=预检通过；1=校验拒绝（缺字段/类型错/自报冲突/探针超限/窗口重算失败等）；
2=用法错误/未知参数/IO 失败/坏 JSON（stdout 无输出，错误写到 stderr）。
只读输入、返回深冻结；不修改硬门阈值、不写 reports/、不触碰 .team/chrome.lock。`;

function hasOwn(obj, key) {
  try {
    return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    return Object.getPrototypeOf(value) === Object.prototype;
  } catch {
    return false;
  }
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function describeValue(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'symbol') return 'symbol';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function safeErrorMessage(error) {
  try {
    if (error && typeof error.message === 'string') return error.message;
    return String(error);
  } catch {
    return '[unprintable error]';
  }
}

// ---------------------------------------------------------------------------
// Strict JSON single-read snapshot (own enumerable properties exactly once)
// ---------------------------------------------------------------------------

function snapshotOuterMeta(input) {
  const problems = [];
  const stack = new Set();
  const pushProblem = (code, problemPath, message) => {
    problems.push(`${code}@${problemPath || '$'}: ${message}`);
  };

  const walk = (value, currentPath, depth) => {
    if (value === null) return null;
    const type = typeof value;
    if (type === 'string' || type === 'boolean') return value;
    if (type === 'number') {
      if (!Number.isFinite(value)) {
        pushProblem('invalid-number', currentPath, `${currentPath || '$'} 必须为有限数值（收到 ${describeValue(value)}）`);
        return undefined;
      }
      return value;
    }
    if (type !== 'object') {
      pushProblem('invalid-type', currentPath, `${currentPath || '$'} 必须为 JSON 值（收到 ${type}）`);
      return undefined;
    }
    if (depth > MAX_SNAPSHOT_DEPTH) {
      pushProblem('too-deep', currentPath, `${currentPath || '$'} 超过最大嵌套深度 ${MAX_SNAPSHOT_DEPTH}`);
      return undefined;
    }
    if (stack.has(value)) {
      pushProblem('cyclic-input', currentPath, `${currentPath || '$'} 存在循环引用（拒绝非 JSON 输入）`);
      return undefined;
    }
    stack.add(value);
    try {
      let isArr;
      try {
        isArr = Array.isArray(value);
      } catch {
        pushProblem('unreadable-field', currentPath, `${currentPath || '$'} 无法判定数组形态`);
        return undefined;
      }
      let symbols = [];
      try {
        symbols = Object.getOwnPropertySymbols(value);
      } catch {
        symbols = [];
      }
      if (symbols.length > 0) {
        pushProblem('unexpected-symbol-key', currentPath, `${currentPath || '$'} 含 symbol 键（拒绝非 JSON 输入）`);
      }
      if (isArr) {
        let keys;
        try {
          keys = Object.keys(value);
        } catch {
          pushProblem('unreadable-field', currentPath, `${currentPath || '$'} 无法枚举数组键`);
          return undefined;
        }
        let len;
        try {
          len = value.length;
        } catch {
          pushProblem('unreadable-field', currentPath, `${currentPath || '$'} length 无法读取（getter/Proxy 抛错）`);
          return undefined;
        }
        if (typeof len !== 'number' || !Number.isInteger(len) || len < 0 || len > MAX_ARRAY_LENGTH) {
          pushProblem('invalid-type', currentPath, `${currentPath || '$'} 数组长度非法`);
          return undefined;
        }
        for (const key of keys) {
          if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= len) {
            pushProblem('unexpected-field', `${currentPath || '$'}.${key}`, `${currentPath || '$'}.${key} 不是合法数组下标（拒绝额外属性）`);
          }
        }
        const out = [];
        for (let i = 0; i < len; i += 1) {
          const itemPath = `${currentPath || ''}[${i}]`;
          let hasItem;
          try {
            hasItem = Object.prototype.hasOwnProperty.call(value, i);
          } catch {
            hasItem = false;
          }
          if (!hasItem) {
            pushProblem('invalid-type', itemPath, `${itemPath} 不能为稀疏数组空洞`);
            out.push(null);
            continue;
          }
          let item;
          try {
            item = value[i];
          } catch {
            pushProblem('unreadable-field', itemPath, `${itemPath} 无法读取（getter 抛错）`);
            out.push(null);
            continue;
          }
          const cloned = walk(item, itemPath, depth + 1);
          out.push(cloned === undefined ? null : cloned);
        }
        return out;
      }
      if (!isPlainObject(value)) {
        let protoName = 'unknown';
        try {
          const proto = Object.getPrototypeOf(value);
          protoName = proto === null ? 'null' : (proto && proto.constructor && proto.constructor.name) || 'custom';
        } catch {
          protoName = 'unreadable';
        }
        pushProblem(
          'non-plain-object',
          currentPath,
          `${currentPath || '$'} 必须为普通对象（收到原型 ${protoName}；拒绝原型继承、Object.create(null) 与类实例）`,
        );
        return undefined;
      }
      let keys;
      try {
        keys = Object.keys(value);
      } catch {
        pushProblem('unreadable-field', currentPath, `${currentPath || '$'} 无法枚举键（getter/Proxy 抛错）`);
        return undefined;
      }
      const out = {};
      for (const key of keys) {
        const childPath = currentPath ? `${currentPath}.${key}` : key;
        if (DANGEROUS_KEYS.has(key)) {
          pushProblem('forbidden-key', childPath, `${childPath} 为不安全键名，拒绝输入`);
          continue;
        }
        let child;
        try {
          child = value[key];
        } catch {
          pushProblem('unreadable-field', childPath, `${childPath} 无法读取（getter 抛错）`);
          continue;
        }
        if (child === undefined) {
          pushProblem('invalid-type', childPath, `${childPath} 不能为 undefined（非 JSON 值）`);
          continue;
        }
        const cloned = walk(child, childPath, depth + 1);
        if (cloned !== undefined) {
          Object.defineProperty(out, key, { value: cloned, enumerable: true, writable: true, configurable: true });
        }
      }
      return out;
    } finally {
      stack.delete(value);
    }
  };

  const value = walk(input, '', 0);
  if (problems.length > 0) return { ok: false, value: null, problems };
  return { ok: true, value, problems: [] };
}

// ---------------------------------------------------------------------------
// Problem formatting helpers
// ---------------------------------------------------------------------------

function dedupeStrings(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const text = typeof item === 'string' ? item : String(item);
    if (!seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  }
  return out;
}

function formatStructuredError(error) {
  if (error === null || typeof error !== 'object') return String(error);
  const code = typeof error.code === 'string' ? error.code : 'error';
  const errorPath = typeof error.path === 'string' && error.path.length > 0 ? error.path : null;
  const message = typeof error.message === 'string' ? error.message : '';
  return errorPath ? `${code}@${errorPath}: ${message}` : `${code}: ${message}`;
}

function isOuterMetaPath(errorPath) {
  return errorPath === 'outerMeta'
    || (typeof errorPath === 'string' && (errorPath.startsWith('outerMeta.') || errorPath.startsWith('outerMeta[')));
}

// ---------------------------------------------------------------------------
// Individual checks (each returns { ok, problems })
// ---------------------------------------------------------------------------

function runRequiredFieldsCheck(snapshot, fields) {
  if (!isPlainObject(snapshot)) {
    return {
      ok: false,
      problems: [`outerMeta 必须为普通对象（收到 ${describeValue(snapshot)}），无法核对 ${fields.length} 个必需字段`],
    };
  }
  const problems = [];
  for (const field of fields) {
    if (!hasOwn(snapshot, field) || snapshot[field] === undefined) {
      problems.push(`缺少必需字段 outerMeta.${field}（正式 outerMeta ${fields.length} 字段形状）`);
    }
  }
  return { ok: problems.length === 0, problems };
}

function runM1OrchestratorCheck(snapshot) {
  let result;
  try {
    result = verifyM1WindowOuterMeta(snapshot);
  } catch (error) {
    return { ok: false, problems: [`verifyM1WindowOuterMeta 异常：${safeErrorMessage(error)}`] };
  }
  const errors = result && Array.isArray(result.errors) ? result.errors : [];
  const problems = dedupeStrings(errors.map(formatStructuredError));
  const ok = result !== null
    && typeof result === 'object'
    && result.ok === true
    && result.structureOk === true
    && result.windowValid === true
    && result.exclusiveWindow === true
    && problems.length === 0;
  if (!ok && problems.length === 0) {
    problems.push(
      `verifyM1WindowOuterMeta 拒绝（ok=${result && result.ok}, structureOk=${result && result.structureOk}, `
      + `windowValid=${result && result.windowValid}, exclusiveWindow=${result && result.exclusiveWindow}, `
      + `failedChecks=${Array.isArray(result && result.failedChecks) ? result.failedChecks.join(',') : 'unknown'}）`,
    );
  }
  return { ok, problems };
}

function runM2WindowCheck(snapshot, expectedColdSamples) {
  let result;
  try {
    result = verifyWindowOuterMeta(snapshot, expectedColdSamples === null ? {} : { expectedColdSamples });
  } catch (error) {
    return { ok: false, problems: [`verifyWindowOuterMeta 异常：${safeErrorMessage(error)}`] };
  }
  const errors = result && Array.isArray(result.errors) ? result.errors : [];
  const problems = dedupeStrings(errors.map(formatStructuredError));
  const ok = result !== null
    && typeof result === 'object'
    && result.ok === true
    && result.structureOk === true
    && result.windowValid === true
    && result.exclusiveWindow === true
    && problems.length === 0;
  if (!ok && problems.length === 0) {
    problems.push(
      `verifyWindowOuterMeta 拒绝（ok=${result && result.ok}, structureOk=${result && result.structureOk}, `
      + `windowValid=${result && result.windowValid}, exclusiveWindow=${result && result.exclusiveWindow}）`,
    );
  }
  return { ok, problems };
}

function runM344Check(snapshot, expectedColdSamples) {
  let result;
  try {
    result = validateColdDeckOuterMeta(snapshot, expectedColdSamples === null ? {} : { expectedColdSamples });
  } catch (error) {
    return { ok: false, problems: [`validateColdDeckOuterMeta 异常：${safeErrorMessage(error)}`] };
  }
  const rawProblems = result && Array.isArray(result.problems) ? result.problems : [];
  const problems = dedupeStrings(rawProblems.map((p) => String(p)));
  const ok = result !== null
    && typeof result === 'object'
    && result.structOk === true
    && result.windowValid === true
    && result.exclusiveWindow === true
    && problems.length === 0;
  if (!ok && problems.length === 0) {
    problems.push(
      `validateColdDeckOuterMeta 拒绝（structOk=${result && result.structOk}, `
      + `windowValid=${result && result.windowValid}, exclusiveWindow=${result && result.exclusiveWindow}, `
      + `failedChecks=${Array.isArray(result && result.failedChecks) ? result.failedChecks.join(',') : 'unknown'}）`,
    );
  }
  return { ok, problems };
}

function runM339Check(snapshot) {
  // M339 validateOuterMeta is module-private; drive it through the exported
  // validateM2ReportSchema with a minimal probe report scaffold and attribute
  // only outerMeta-scoped errors (missing non-outerMeta sections are ignored).
  const probeReport = {
    schemaVersion: M2_FORMAL_SCHEMA_VERSION,
    kind: M2_FORMAL_REPORT_KIND,
    milestone: M2_FORMAL_MILESTONE,
    generatedAt: PROBE_GENERATED_AT,
    windowValid: true,
    exclusiveWindow: true,
    outerMeta: snapshot,
  };
  let schema;
  try {
    schema = validateM2ReportSchema(probeReport);
  } catch (error) {
    return { ok: false, problems: [`validateM2ReportSchema 异常：${safeErrorMessage(error)}`] };
  }
  const errors = schema && Array.isArray(schema.errors) ? schema.errors : [];
  if (!schema || !Array.isArray(schema.errors)) {
    return { ok: false, problems: ['validateM2ReportSchema 返回非预期结果（缺少 errors 数组）'] };
  }
  const outerErrors = errors.filter((e) => e !== null && typeof e === 'object' && isOuterMetaPath(e.path));
  const problems = dedupeStrings(outerErrors.map(formatStructuredError));
  const ok = problems.length === 0;
  if (!ok) return { ok: false, problems };
  return { ok: true, problems: [] };
}

const PROBE_SHA_A = 'a'.repeat(64);
const PROBE_SHA_B = 'b'.repeat(64);
const PROBE_SHA_C = 'c'.repeat(64);
const PROBE_SHA_D = 'd'.repeat(64);

// Fixed schema-valid M2 measurement bundle used ONLY as an in-memory probe
// scaffold to exercise M346 verifyOuterMeta through produceM2FormalGateReport.
// These synthetic numbers are never measured evidence and never leave process memory.
function buildM2ProbeBundle() {
  return {
    schemaVersion: M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
    kind: M2_MEASUREMENT_BUNDLE_KIND,
    coldDeck: {
      frameMs: { median: 15.2, p95: 18.4, samples: [12.1, 14.0, 15.2, 16.8, 18.4] },
      wallToSettled: { median: 30.5, p95: 38.2, samples: [25.0, 28.1, 30.5, 33.7, 38.2] },
      syncMs: 5.1,
      rowT: 23.4,
      nativeDist: {
        frameMs: { median: 18.1, p95: 21.7 },
        wallToSettled: { median: 24.0, p95: 29.3 },
        syncMs: 4.2,
        rowT: 19.8,
      },
    },
    p0: {
      games: ['clash-royale', 'boxhead'],
      snapshot: {
        ignoreRects: false,
        compared: 34,
        passed: 34,
        onlyReference: 0,
        onlyAdapted: 0,
        truncated: 0,
      },
      events: { compared: 28, passed: 28, truncated: 0 },
    },
    pageErrors: {
      perGame: M2_FORMAL_GAMES.map((gameId) => ({
        gameId,
        measured: true,
        pageErrors: 0,
        nonFavicon404: 0,
        unhandledRejections: 0,
        whiteScreens: 0,
        crashes: 0,
      })),
      pageErrorsTotal: 0,
      nonFavicon404Total: 0,
      unhandledRejectionsTotal: 0,
      whiteScreenCount: 0,
      crashCount: 0,
      missingGames: [],
    },
    circuitDrill: {
      windowMs: 1000,
      pinThreshold: 5,
      l3FallbackCount: 8,
      pinnedToL3: true,
      pinnedAtFallback: 6,
      irAttemptsWhilePinned: 0,
      offscreenUnpinVerified: true,
      pinnedAfterOffscreen: false,
      probeComplexity: {
        complexity: 'O(changed-slots)',
        wholeTreeSignaturePerFrame: false,
        changedSlotsCounts: [0, 100, 200, 400],
        probeIterations: [0, 100, 200, 400],
      },
    },
    env: {
      os: { platform: 'win32', arch: 'x64' },
      chrome: { version: '159.0.8154.113' },
      gpu: {
        vendor: 'Google Inc. (AMD)',
        renderer: 'WebKit WebGL',
        unmaskedRenderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)',
      },
      git: { sha: '0123456789abcdef0123456789abcdef01234567' },
      bundles: { runtimeSha256: PROBE_SHA_A, compatSha256: PROBE_SHA_B },
      wasm: { layoutKernelSha256: PROBE_SHA_C, fontSha256: PROBE_SHA_D },
    },
    evidenceLayers: {
      measured: ['synthetic M391 preflight probe fixture (not measured evidence)'],
      estimatedOrInference: [],
      unverified: ['synthetic probe fixture only; no real browser window claims'],
    },
    disclosure: {
      ignoreRects: false,
      regions: [{ gameId: 'random-dice', selector: '#floaters', scope: 'child-subtree' }],
      liveFields: [
        { probe: 'battleState', field: 'timerText' },
        { probe: 'hudState', field: 'timeText' },
      ],
    },
  };
}

function runM346Check(snapshot) {
  let result;
  try {
    result = produceM2FormalGateReport({
      outerMeta: snapshot,
      bundle: buildM2ProbeBundle(),
      generatedAt: PROBE_GENERATED_AT,
    });
  } catch (error) {
    return { ok: false, problems: [`produceM2FormalGateReport 异常：${safeErrorMessage(error)}`] };
  }
  const errors = result && Array.isArray(result.errors) ? result.errors : [];
  const outerErrors = errors.filter((e) => e !== null && typeof e === 'object' && isOuterMetaPath(e.path));
  const otherErrors = errors.filter((e) => !(e !== null && typeof e === 'object' && isOuterMetaPath(e.path)));
  const problems = [];
  for (const e of outerErrors) problems.push(formatStructuredError(e));
  for (const e of otherErrors) problems.push(`probe-bundle: ${formatStructuredError(e)}`);
  const verdictOk = result !== null
    && typeof result === 'object'
    && result.verdict !== null
    && typeof result.verdict === 'object'
    && result.verdict.accepted === true
    && result.verdict.formalPass === true;
  const ok = result !== null
    && typeof result === 'object'
    && result.ok === true
    && outerErrors.length === 0
    && problems.length === 0
    && verdictOk;
  if (!ok && problems.length === 0) {
    const rejected = result && result.verdict && Array.isArray(result.verdict.rejectedReasons)
      ? result.verdict.rejectedReasons.map((r) => (r && typeof r.code === 'string' ? r.code : String(r))).join(',')
      : 'none';
    problems.push(
      `produceM2FormalGateReport 拒绝 outerMeta/probe 复核（ok=${result && result.ok}, `
      + `verdictAccepted=${result && result.verdict && result.verdict.accepted}, `
      + `formalPass=${result && result.verdict && result.verdict.formalPass}, rejectedReasons=${rejected}）`,
    );
  }
  return { ok, problems: dedupeStrings(problems) };
}

// ---------------------------------------------------------------------------
// Public pure API
// ---------------------------------------------------------------------------

function normalizeOptions(options) {
  if (options === undefined) return { milestone: 'm1', expectedColdSamples: null };
  if (!isPlainObject(options)) throw new TypeError('checkOuterMeta options 必须为普通对象');
  for (const key of Object.keys(options)) {
    if (!ALLOWED_OPTION_KEYS.includes(key)) {
      throw new RangeError(`未知 options 字段 ${key}（只接受 ${ALLOWED_OPTION_KEYS.join(', ')}；不接受阈值/窗口策略覆盖）`);
    }
  }
  const milestone = hasOwn(options, 'milestone') ? options.milestone : 'm1';
  if (!MILESTONES.includes(milestone)) {
    throw new RangeError(`milestone 必须为 ${MILESTONES.join('|')}（收到 ${describeValue(milestone)}）`);
  }
  let expectedColdSamples = null;
  if (hasOwn(options, 'expectedColdSamples') && options.expectedColdSamples !== null && options.expectedColdSamples !== undefined) {
    const raw = options.expectedColdSamples;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
      throw new RangeError(`expectedColdSamples 必须为非负整数（收到 ${describeValue(raw)}）`);
    }
    expectedColdSamples = raw;
  }
  if (expectedColdSamples !== null && milestone === 'm1') {
    throw new RangeError('expectedColdSamples 仅适用于 milestone m2 或 both');
  }
  return { milestone, expectedColdSamples };
}

function finalizeResult(milestone, checks) {
  const frozenChecks = checks.map((check) => ({
    id: check.id,
    ok: check.ok === true && check.problems.length === 0,
    problems: [...check.problems],
  }));
  const problems = [];
  for (const check of frozenChecks) {
    for (const problem of check.problems) problems.push(`[${check.id}] ${problem}`);
  }
  return deepFreeze({
    ok: frozenChecks.length > 0 && frozenChecks.every((check) => check.ok),
    milestone,
    checks: frozenChecks,
    problems,
  });
}

/**
 * Preflight-validate a clean-window outerMeta against the formal M1/M2 gates.
 * Pure and fail-closed: never mutates the input, never throws on hostile data,
 * returns a deep-frozen { ok, milestone, checks, problems } verdict.
 * @param {unknown} outerMeta raw outerMeta JSON value (object injection supported)
 * @param {{ milestone?: 'm1'|'m2'|'both', expectedColdSamples?: number|null }} [options]
 */
export function checkOuterMeta(outerMeta, options = {}) {
  const { milestone, expectedColdSamples } = normalizeOptions(options);
  const snapshot = snapshotOuterMeta(outerMeta);
  const checks = [];
  if (!snapshot.ok) {
    checks.push({ id: 'input.snapshot', ok: false, problems: snapshot.problems });
    return finalizeResult(milestone, checks);
  }
  checks.push({ id: 'input.snapshot', ok: true, problems: [] });
  const value = snapshot.value;
  const runM1 = milestone === 'm1' || milestone === 'both';
  const runM2 = milestone === 'm2' || milestone === 'both';

  if (runM1) {
    const fields = runRequiredFieldsCheck(value, M1_FORMAL_REQUIRED_OUTER_META_FIELDS);
    checks.push({ id: 'm1.requiredFields27', ok: fields.ok, problems: fields.problems });
    const verified = runM1OrchestratorCheck(value);
    checks.push({ id: 'm1.verifyM1WindowOuterMeta', ok: verified.ok, problems: verified.problems });
  }
  if (runM2) {
    const fields = runRequiredFieldsCheck(value, M2_FORMAL_REQUIRED_OUTER_META_FIELDS);
    checks.push({ id: 'm2.requiredFields27', ok: fields.ok, problems: fields.problems });
    const windowCheck = runM2WindowCheck(value, expectedColdSamples);
    checks.push({ id: 'm2.verifyWindowOuterMeta', ok: windowCheck.ok, problems: windowCheck.problems });
    const m344 = runM344Check(value, expectedColdSamples);
    checks.push({ id: 'm2.m344ValidateColdDeckOuterMeta', ok: m344.ok, problems: m344.problems });
    const m339 = runM339Check(value);
    checks.push({ id: 'm2.m339ValidateOuterMeta', ok: m339.ok, problems: m339.problems });
    const m346 = runM346Check(value);
    checks.push({ id: 'm2.m346VerifyOuterMeta', ok: m346.ok, problems: m346.problems });
  }
  return finalizeResult(milestone, checks);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function parseArgs(argv) {
  if (!Array.isArray(argv)) throw new Error('argv 必须为字符串数组');
  const args = {
    outerMetaPath: null,
    milestone: 'm1',
    expectedColdSamples: null,
    json: false,
    help: false,
  };
  const seen = new Set();
  const takeValue = (token, next) => {
    if (typeof next !== 'string' || next.length === 0 || next.startsWith('--')) {
      throw new Error(`${token} requires a value`);
    }
    return next;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--outer-meta' || token === '--milestone' || token === '--expected-cold-samples') {
      if (seen.has(token)) throw new Error(`${token} 重复提供（同一参数只允许出现一次）`);
      seen.add(token);
      const value = takeValue(token, argv[i + 1]);
      i += 1;
      if (token === '--outer-meta') {
        args.outerMetaPath = value;
      } else if (token === '--milestone') {
        if (!MILESTONES.includes(value)) {
          throw new Error(`--milestone must be one of ${MILESTONES.join('|')} (got ${JSON.stringify(value)})`);
        }
        args.milestone = value;
      } else {
        if (!/^(0|[1-9]\d*)$/.test(value)) {
          throw new Error(`--expected-cold-samples must be a non-negative integer (got ${JSON.stringify(value)})`);
        }
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed)) {
          throw new Error(`--expected-cold-samples out of safe integer range (got ${JSON.stringify(value)})`);
        }
        args.expectedColdSamples = parsed;
      }
    } else if (token === '--json') {
      args.json = true;
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    } else {
      throw new Error(`unknown argument ${token}`);
    }
  }
  if (!args.help) {
    if (args.outerMetaPath === null) throw new Error('missing --outer-meta <path|->');
    if (args.expectedColdSamples !== null && args.milestone === 'm1') {
      throw new Error('--expected-cold-samples 仅适用于 --milestone m2 或 both（m1 不使用冷卡组期望样本数）');
    }
  }
  return args;
}

function readJsonInput(inputPath, { cwd, readStdin }) {
  let raw;
  if (inputPath === '-') {
    try {
      raw = readStdin();
    } catch (error) {
      throw new Error(`cannot read --outer-meta from stdin: ${safeErrorMessage(error)}`);
    }
  } else {
    const resolved = path.resolve(cwd, inputPath);
    try {
      raw = fs.readFileSync(resolved, 'utf8');
    } catch (error) {
      throw new Error(`cannot read --outer-meta ${inputPath}: ${safeErrorMessage(error)}`);
    }
  }
  if (typeof raw !== 'string') throw new Error('cannot read --outer-meta: input is not UTF-8 text');
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`invalid JSON in --outer-meta ${inputPath}: ${safeErrorMessage(error)}`);
  }
}

export function renderHumanResult(result) {
  const lines = [];
  lines.push(`outerMeta 预检: ${result.ok ? '通过 (PASS)' : '拒绝 (REJECT)'}`);
  lines.push(`里程碑: ${result.milestone}`);
  lines.push(`检查项 (${result.checks.length}):`);
  for (const check of result.checks) {
    lines.push(`  [${check.ok ? '通过' : '拒绝'}] ${check.id}`);
    for (const problem of check.problems) lines.push(`    - ${problem}`);
  }
  lines.push(`问题汇总: ${result.problems.length} 项`);
  return `${lines.join('\n')}\n`;
}

export function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const cwd = io.cwd || process.cwd();
  const readStdin = io.readStdin || (() => fs.readFileSync(0, 'utf8'));

  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    stderr.write(`error: ${error.message}\n${USAGE}\n`);
    return CHECK_OUTERMETA_EXIT_CODES.ERROR;
  }
  if (args.help) {
    stdout.write(`${USAGE}\n`);
    return CHECK_OUTERMETA_EXIT_CODES.OK;
  }

  let input;
  try {
    input = readJsonInput(args.outerMetaPath, { cwd, readStdin });
  } catch (error) {
    stderr.write(`error: ${error.message}\n`);
    return CHECK_OUTERMETA_EXIT_CODES.ERROR;
  }

  let result;
  try {
    result = checkOuterMeta(input, {
      milestone: args.milestone,
      expectedColdSamples: args.expectedColdSamples,
    });
  } catch (error) {
    stderr.write(`error: internal validation failure: ${safeErrorMessage(error)}\n`);
    return CHECK_OUTERMETA_EXIT_CODES.ERROR;
  }

  if (args.json) stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else stdout.write(renderHumanResult(result));
  return result.ok ? CHECK_OUTERMETA_EXIT_CODES.OK : CHECK_OUTERMETA_EXIT_CODES.REJECTED;
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  process.exitCode = runCli(process.argv.slice(2));
}
