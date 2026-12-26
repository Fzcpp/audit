#!/usr/bin/env node
// M370: M2 formal bundle assembly CLI (audit-m2-measurement-bundle/1 +
// optional audit-m2-formal-gate-report/1 + M339 evaluator verdict).
//
// Pure Node: reads JSON inputs, calls M354 assembleM2FormalMeasurementBundle,
// optionally M346 produceM2FormalGateReport and an independent M339
// evaluateM2FormalGateReport cross-check. Never launches a browser, never
// modifies input files, never touches lock/slot files or hard-gate thresholds.
//
// Input sources (canonical camelCase keys only; snake_case aliases rejected):
//   --outer-meta <path|->   clean-window outerMeta raw JSON (required)
//   --bundle <path|->       single-file M354 assembly input JSON:
//                           { coldDeck, p0, pageErrors, circuitDrill,
//                             environment, evidenceLayers, disclosure,
//                             tierCounts?, intervalRuling?, generatedAt?,
//                             outerMeta? }
//   OR separate arm files (all seven required, mutually exclusive with --bundle):
//     --cold-deck --p0 --page-errors --circuit-drill --environment
//     --evidence-layers --disclosure (+ optional --tier-counts --interval-ruling)
//   A bundleInput.outerMeta / generatedAt duplicate that conflicts with the
//   separately supplied --outer-meta / --generated-at is rejected fail-closed.
//
// Outputs:
//   default mode: --out (default '-') = audit-m2-measurement-bundle/1 JSON
//   --report:     --out (default '-') = audit-m2-formal-gate-report/1 JSON,
//                 optional --bundle-out (assembled bundle JSON) and
//                 --verdict-out (--verdict-format json|markdown).
// Exit codes: 0 = bundle assembled ok, or report produced and formal PASS;
// 1 = report produced + schema-valid but M339 evaluator REJECTs it;
// 2 = usage / IO / JSON / assembly rejection / producer rejection / evaluator
// cross-check mismatch / refused reports write (nothing is written on exit 2).
//
// Fail-closed write policy (aligned with tools/m2/produce-formal-gate-report.mjs):
// writing any output under a `reports/` directory is refused unless
// `--allow-reports-write` is passed explicitly. Every output target is
// validated (reports gate, input-overwrite guard, distinct target paths)
// before anything is written, and every artifact is generated in memory before
// the first byte hits disk.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { assembleM2FormalMeasurementBundle } from './formal-bundle-assembly.mjs';
import { produceM2FormalGateReport } from './formal-gate-producer.mjs';
import { evaluateM2FormalGateReport, renderM2FormalVerdictMarkdown } from './formal-gate-evaluator.mjs';
import { checkWritableTarget } from './produce-formal-gate-report.mjs';

export const ARM_INPUT_KEYS = Object.freeze([
  'coldDeck',
  'p0',
  'pageErrors',
  'circuitDrill',
  'environment',
  'evidenceLayers',
  'disclosure',
]);
export const OPTIONAL_PART_KEYS = Object.freeze(['tierCounts', 'intervalRuling']);
export const SOURCE_ALLOWED_KEYS = Object.freeze([
  'outerMeta',
  'bundleInput',
  'generatedAt',
  ...ARM_INPUT_KEYS,
  ...OPTIONAL_PART_KEYS,
]);

const FORBIDDEN_SELF_ATTESTATION_KEYS = Object.freeze([
  'formalPass',
  'accepted',
  'verdict',
  'gatePass',
  'milestonePass',
  'milestoneGo',
  'formalGatePass',
  'allGatesPass',
  'pass',
]);
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_CANONICAL_DEPTH = 64;
const MAX_CANONICAL_ARRAY_LENGTH = 1_000_000;

export const USAGE = `usage: node tools/m2/assemble-formal-bundle.mjs --outer-meta <path|-> (--bundle <path|-> | <arm inputs>) [options]

纯 Node M2 正式 bundle 装配 CLI（不启动浏览器，不修改输入文件，不放宽硬门阈值）：
  --outer-meta <path|->          干净窗 outerMeta 原始元数据 JSON（必需）
  --bundle <path|->              单文件 M354 装配输入 JSON（coldDeck/p0/pageErrors/circuitDrill/
                                 environment/evidenceLayers/disclosure，可选 tierCounts/intervalRuling/generatedAt/outerMeta）
  分离臂输入（与 --bundle 二选一；全部必需）：
  --cold-deck <path|->           M344 coldDeck 报告或 canonical coldDeck 节 JSON
  --p0 <path|->                  M343 p0 报告或 canonical p0 节 JSON
  --page-errors <path|->         M349 构建结果或 canonical pageErrors 节 JSON
  --circuit-drill <path|->       M340/M352 circuit-drill/1 段或扁平 circuitDrill 节 JSON
  --environment <path|->         正式环境 manifest JSON（别名 --env）
  --evidence-layers <path|->     证据分层 JSON
  --disclosure <path|->          披露 JSON
  --tier-counts <path|->         结构披露 tierCounts JSON（可选）
  --interval-ruling <path|->     声明的区间裁决 JSON（可选；仅 canonical coldDeck 路径）
  --generated-at <iso>           装配/报告 generatedAt（默认当前时间；与 bundle-input 内 generatedAt 冲突拒绝）
  --out <path|->                 主输出（默认模式为 bundle JSON；--report 模式为报告 JSON；默认 - 写到 stdout）
  --report                       额外调用 M346 producer 产出 audit-m2-formal-gate-report/1 并用 M339 evaluator 裁决
  --bundle-out <path|->          --report 模式下额外输出装配后的 bundle JSON
  --verdict-out <path|->         --report 模式下额外输出 evaluator 裁决（JSON 或 Markdown）
  --verdict-format json|markdown 裁决输出格式（默认 json；仅 --report 模式）
  --allow-reports-write          显式允许写入 reports/ 目录（默认拒绝）
  --help, -h                     显示本帮助

退出码：0=装配成功（--report 模式为报告产出且正式门 PASS）；1=报告产出但 evaluator REJECT；
2=用法/IO/JSON/装配或 producer 拒绝/未授权写 reports/（exit 2 不写任何输出）。
默认输出到 stdout（-）或普通路径（如 out/）；未传 --allow-reports-write 时任何落在 reports/ 下的
--out / --bundle-out / --verdict-out 均被拒绝且零落盘。`;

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

function describe(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value.length > 120 ? `${value.slice(0, 117)}...` : value);
  if (type === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (type === 'boolean') return String(value);
  if (type === 'symbol' || type === 'bigint' || type === 'function') return type;
  try {
    if (Array.isArray(value)) return 'array';
  } catch {
    return '[unreadable]';
  }
  return type;
}

function safeErrorMessage(error) {
  try {
    if (error && typeof error.message === 'string' && error.message.length > 0) return error.message.slice(0, 800);
  } catch {
    // fall through
  }
  try {
    return String(error).slice(0, 800);
  } catch {
    return '[unprintable error]';
  }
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

function pushError(errors, code, errorPath, message) {
  errors.push({
    source: 'assemble-cli',
    code,
    path: errorPath === undefined || errorPath === '' ? '$' : String(errorPath),
    message,
  });
}

function readOwnOnce(obj, key, errors) {
  if (!hasOwn(obj, key)) return { present: false, readable: true, value: undefined };
  try {
    return { present: true, readable: true, value: obj[key] };
  } catch {
    pushError(errors, 'unreadable-field', key, `${key} 无法读取（getter 抛错）`);
    return { present: true, readable: false, value: undefined };
  }
}

// Strict canonical JSON text (sorted object keys, rejects non-JSON values,
// cycles, sparse/extra-property arrays and non-plain objects). Used only to
// compare a bundleInput-embedded outerMeta / generatedAt with the separately
// supplied CLI input without trusting either copy.
function canonicalStrictString(value) {
  try {
    const seen = new Set();
    const walk = (node, depth) => {
      if (node === null) return 'null';
      const type = typeof node;
      if (type === 'string') return JSON.stringify(node);
      if (type === 'boolean') return node ? 'true' : 'false';
      if (type === 'number') {
        if (!Number.isFinite(node)) throw new Error('non-finite');
        return JSON.stringify(node);
      }
      if (type !== 'object') throw new Error('non-json');
      if (depth > MAX_CANONICAL_DEPTH) throw new Error('too-deep');
      if (seen.has(node)) throw new Error('cyclic');
      seen.add(node);
      try {
        if (Array.isArray(node)) {
          const len = node.length;
          if (!Number.isInteger(len) || len < 0 || len > MAX_CANONICAL_ARRAY_LENGTH) throw new Error('bad-array');
          const keys = Object.keys(node);
          for (const key of keys) {
            if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= len) throw new Error('extra-array-prop');
          }
          const parts = [];
          for (let i = 0; i < len; i += 1) {
            if (!hasOwn(node, i)) throw new Error('sparse-array');
            parts.push(walk(node[i], depth + 1));
          }
          return `[${parts.join(',')}]`;
        }
        if (!isPlainObject(node)) throw new Error('non-plain');
        if (Object.getOwnPropertySymbols(node).length > 0) throw new Error('symbol-key');
        const keys = Object.keys(node).sort();
        const parts = [];
        for (const key of keys) {
          parts.push(`${JSON.stringify(key)}:${walk(node[key], depth + 1)}`);
        }
        return `{${parts.join(',')}}`;
      } finally {
        seen.delete(node);
      }
    };
    return { ok: true, text: walk(value, 0) };
  } catch {
    return { ok: false, text: null };
  }
}

export function verdictFingerprint(verdict) {
  if (!isPlainObject(verdict)) return 'invalid';
  const safe = {
    formalPass: verdict.formalPass === true,
    accepted: verdict.accepted === true,
    summary: isPlainObject(verdict.summary) ? verdict.summary : null,
    gates: Array.isArray(verdict.gates)
      ? verdict.gates.map((gate) => ({
        gateId: gate && gate.gateId,
        status: gate && gate.status,
        reason: gate && gate.reason !== undefined ? gate.reason : null,
      }))
      : null,
    rejectedReasons: Array.isArray(verdict.rejectedReasons)
      ? verdict.rejectedReasons.map((reason) => (reason && reason.code !== undefined ? reason.code : null))
      : null,
    window: isPlainObject(verdict.window)
      ? {
        windowValid: verdict.window.windowValid,
        exclusiveWindow: verdict.window.exclusiveWindow,
        source: verdict.window.source,
        conflict: verdict.window.conflict,
        outerMetaPresent: verdict.window.outerMetaPresent,
        failedChecks: verdict.window.failedChecks,
      }
      : null,
    interval: isPlainObject(verdict.interval)
      ? {
        frameMs: verdict.interval.frameMs,
        wallToSettled: verdict.interval.wallToSettled,
        upperEdgeUsed: verdict.interval.upperEdgeUsed,
        noGo: verdict.interval.noGo,
      }
      : null,
  };
  try {
    return JSON.stringify(safe);
  } catch {
    return 'unserializable';
  }
}

export function verdictFingerprintsMatch(producedVerdict, evaluatorVerdict) {
  return verdictFingerprint(producedVerdict) === verdictFingerprint(evaluatorVerdict);
}

/**
 * Pure: assemble the M354 bundle from parsed JSON sources and, when
 * `options.report === true`, run the M346 producer plus an independent M339
 * evaluator cross-check. Never touches the filesystem, never mutates inputs,
 * never throws for malformed data; the returned object is deep-frozen.
 * `options.evaluator` is a test-only seam overriding the M339 evaluator used
 * for the cross-check (defaults to evaluateM2FormalGateReport).
 *
 * @param {{
 *   outerMeta: unknown,
 *   bundleInput?: unknown,
 *   coldDeck?: unknown, p0?: unknown, pageErrors?: unknown, circuitDrill?: unknown,
 *   environment?: unknown, evidenceLayers?: unknown, disclosure?: unknown,
 *   tierCounts?: unknown, intervalRuling?: unknown, generatedAt?: string,
 * }} sources
 * @param {{ report?: boolean, evaluator?: (report: object) => object }} [options]
 * @returns {{ ok: boolean, stage: string, reportRequested: boolean,
 *   bundle: object | null, outerMeta: object | null,
 *   report: object | null, schema: object | null, verdict: object | null,
 *   formalPass: boolean | null, crossCheck: object | null,
 *   errors: Array<{ source: string, code: string, path: string, message: string }>,
 *   warnings: string[] }}
 */
export function assembleFormalBundle(sources, options = {}) {
  const errors = [];
  const warnings = [];
  let reportRequested = false;
  let evaluatorOverride = null;

  const fail = (stage, extra = {}) => deepFreeze({
    ok: false,
    stage,
    reportRequested,
    bundle: extra.bundle !== undefined ? extra.bundle : null,
    outerMeta: extra.outerMeta !== undefined ? extra.outerMeta : null,
    report: null,
    schema: null,
    verdict: null,
    formalPass: null,
    crossCheck: null,
    errors,
    warnings,
  });

  if (options !== undefined && !isPlainObject(options)) {
    pushError(errors, 'invalid-options', 'options', `options 必须为普通对象（收到 ${describe(options)}）`);
    return fail('input');
  }
  const opts = options === undefined ? {} : options;
  let optionKeys = [];
  try {
    optionKeys = Object.keys(opts);
  } catch {
    pushError(errors, 'unreadable-field', 'options', 'options 键无法枚举（getter/Proxy 抛错）');
    return fail('input');
  }
  for (const key of optionKeys) {
    if (key === 'report') {
      const field = readOwnOnce(opts, 'report', errors);
      if (field.readable && field.present) {
        if (typeof field.value !== 'boolean') {
          pushError(errors, 'invalid-option', 'options.report', `options.report 必须为布尔值（收到 ${describe(field.value)}）`);
        } else {
          reportRequested = field.value;
        }
      }
    } else if (key === 'evaluator') {
      const field = readOwnOnce(opts, 'evaluator', errors);
      if (field.readable && field.present) {
        if (typeof field.value !== 'function') {
          pushError(errors, 'invalid-option', 'options.evaluator', `options.evaluator 必须为函数（收到 ${describe(field.value)}）`);
        } else {
          evaluatorOverride = field.value;
        }
      }
    } else {
      pushError(errors, 'unexpected-option', `options.${key}`, `未知 options 字段 ${key}（只接受 report 或 evaluator）`);
    }
  }
  if (evaluatorOverride !== null && !reportRequested) {
    pushError(errors, 'invalid-option', 'options.evaluator', 'options.evaluator 仅在 report=true 时可用');
  }

  if (!isPlainObject(sources)) {
    pushError(errors, 'invalid-type', '$', `装配源必须为普通对象（{ outerMeta, bundleInput? | 各臂段 }；收到 ${describe(sources)}）`);
    return fail('input');
  }
  try {
    if (Object.getOwnPropertySymbols(sources).length > 0) {
      pushError(errors, 'unexpected-symbol-key', '$', '装配源含 symbol 键（拒绝非 JSON 输入）');
    }
  } catch {
    pushError(errors, 'unreadable-field', '$', '装配源 own keys 不可读（getter/Proxy 抛错）');
  }
  let sourceKeys = [];
  try {
    sourceKeys = Object.keys(sources);
  } catch {
    pushError(errors, 'unreadable-field', '$', '装配源键无法枚举（getter/Proxy 抛错）');
    return fail('input');
  }
  for (const key of sourceKeys) {
    if (FORBIDDEN_SELF_ATTESTATION_KEYS.includes(key)) {
      pushError(errors, 'forbidden-self-attestation-field', key, `输入禁止携带裁决自报字段 ${key}（结论只能由 M339 evaluator 现场裁决）`);
    } else if (key.includes('_')) {
      pushError(errors, 'snake-case-alias', key, `输入根字段 ${key} 为 snake_case/下划线键名；只接受 canonical camelCase 字段`);
    } else if (!SOURCE_ALLOWED_KEYS.includes(key)) {
      pushError(errors, 'unexpected-field', key, `未知输入字段 ${key}（只接受 ${SOURCE_ALLOWED_KEYS.join(', ')}）`);
    }
  }

  const outerMetaField = readOwnOnce(sources, 'outerMeta', errors);
  if (!outerMetaField.present && outerMetaField.readable) {
    pushError(errors, 'missing-input', 'outerMeta', '缺少必需输入 outerMeta（干净窗原始元数据须单独提供）');
  }
  const bundleInputField = readOwnOnce(sources, 'bundleInput', errors);
  const partFields = {};
  for (const key of [...ARM_INPUT_KEYS, ...OPTIONAL_PART_KEYS]) {
    partFields[key] = readOwnOnce(sources, key, errors);
  }
  const generatedAtField = readOwnOnce(sources, 'generatedAt', errors);

  const presentParts = [...ARM_INPUT_KEYS, ...OPTIONAL_PART_KEYS].filter((key) => partFields[key].present);
  if (bundleInputField.present && presentParts.length > 0) {
    pushError(
      errors,
      'duplicate-input',
      presentParts[0],
      `bundleInput 与分离臂输入 ${presentParts.join(', ')} 不能同时提供（拒绝重复/矛盾来源）`,
    );
  }

  let cliGeneratedAt = null;
  if (generatedAtField.present && generatedAtField.readable) {
    const value = generatedAtField.value;
    if (typeof value !== 'string' || value.trim().length === 0 || Number.isNaN(Date.parse(value))) {
      pushError(errors, 'invalid-generated-at', 'generatedAt', `generatedAt 必须为可解析时间字符串（收到 ${describe(value)}）`);
    } else {
      cliGeneratedAt = value;
    }
  }

  if (errors.length > 0) return fail('input');

  const merged = {};
  const defineField = (target, key, value) => {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  };

  if (bundleInputField.present) {
    const rawBundleInput = bundleInputField.value;
    if (!isPlainObject(rawBundleInput)) {
      pushError(errors, 'invalid-type', 'bundleInput', `bundleInput 必须为普通对象（M354 装配输入；收到 ${describe(rawBundleInput)}）`);
      return fail('input');
    }
    try {
      if (Object.getOwnPropertySymbols(rawBundleInput).length > 0) {
        pushError(errors, 'unexpected-symbol-key', 'bundleInput', 'bundleInput 含 symbol 键（拒绝非 JSON 输入）');
      }
    } catch {
      pushError(errors, 'unreadable-field', 'bundleInput', 'bundleInput own keys 不可读（getter/Proxy 抛错）');
    }
    let bundleInputKeys = [];
    try {
      bundleInputKeys = Object.keys(rawBundleInput);
    } catch {
      pushError(errors, 'unreadable-field', 'bundleInput', 'bundleInput 键无法枚举（getter/Proxy 抛错）');
      return fail('input');
    }
    let embeddedOuterMeta = { present: false, readable: true, value: undefined };
    let embeddedGeneratedAt = { present: false, readable: true, value: undefined };
    for (const key of bundleInputKeys) {
      if (DANGEROUS_KEYS.has(key)) {
        pushError(errors, 'forbidden-key', `bundleInput.${key}`, `bundleInput.${key} 为不安全键名，拒绝输入`);
        continue;
      }
      let value;
      try {
        value = rawBundleInput[key];
      } catch {
        pushError(errors, 'unreadable-field', `bundleInput.${key}`, `bundleInput.${key} 无法读取（getter 抛错）`);
        continue;
      }
      if (key === 'outerMeta') {
        embeddedOuterMeta = { present: true, readable: true, value };
        continue;
      }
      if (key === 'generatedAt') {
        embeddedGeneratedAt = { present: true, readable: true, value };
        defineField(merged, key, value);
        continue;
      }
      defineField(merged, key, value);
    }
    if (embeddedOuterMeta.present) {
      const left = canonicalStrictString(outerMetaField.value);
      const right = canonicalStrictString(embeddedOuterMeta.value);
      if (!left.ok) {
        pushError(errors, 'invalid-type', 'outerMeta', 'outerMeta 非严格 JSON，无法与 bundleInput.outerMeta 规范化比较');
      } else if (!right.ok) {
        pushError(errors, 'invalid-type', 'bundleInput.outerMeta', 'bundleInput.outerMeta 非严格 JSON，无法规范化比较');
      } else if (left.text !== right.text) {
        pushError(
          errors,
          'outer-meta-conflict',
          'bundleInput.outerMeta',
          'bundleInput 内嵌 outerMeta 与 --outer-meta 内容不一致（拒绝矛盾窗口证据）',
        );
      }
    }
    if (cliGeneratedAt !== null) {
      if (embeddedGeneratedAt.present) {
        if (typeof embeddedGeneratedAt.value === 'string' && embeddedGeneratedAt.value !== cliGeneratedAt) {
          pushError(
            errors,
            'conflict',
            'generatedAt',
            'generatedAt 同时由 --generated-at 与 bundleInput.generatedAt 提供且内容不一致（拒绝矛盾输入）',
          );
        }
      } else {
        defineField(merged, 'generatedAt', cliGeneratedAt);
      }
    }
    defineField(merged, 'outerMeta', outerMetaField.value);
  } else {
    defineField(merged, 'outerMeta', outerMetaField.value);
    for (const key of [...ARM_INPUT_KEYS, ...OPTIONAL_PART_KEYS]) {
      if (partFields[key].present) defineField(merged, key, partFields[key].value);
    }
    if (cliGeneratedAt !== null) defineField(merged, 'generatedAt', cliGeneratedAt);
  }

  if (errors.length > 0) return fail('input');

  let assembled = null;
  try {
    assembled = assembleM2FormalMeasurementBundle(merged);
  } catch (error) {
    pushError(errors, 'assembly-threw', '$', `assembleM2FormalMeasurementBundle 抛错：${safeErrorMessage(error)}`);
    return fail('assemble');
  }
  if (assembled && Array.isArray(assembled.warnings)) {
    for (const warning of assembled.warnings) {
      if (typeof warning === 'string') warnings.push(warning);
    }
  }
  if (!assembled || assembled.ok !== true) {
    const assembleErrors = assembled && Array.isArray(assembled.errors) ? assembled.errors.slice() : [];
    if (assembleErrors.length > 0) errors.push(...assembleErrors);
    else pushError(errors, 'assembly-failed', '$', 'assembleM2FormalMeasurementBundle 未通过（无具体错误）');
    return fail('assemble');
  }
  const bundle = assembled.bundle;
  const verifiedOuterMeta = assembled.outerMeta;

  if (!reportRequested) {
    return deepFreeze({
      ok: true,
      stage: 'complete',
      reportRequested: false,
      bundle,
      outerMeta: verifiedOuterMeta,
      report: null,
      schema: null,
      verdict: null,
      formalPass: null,
      crossCheck: null,
      errors: [],
      warnings,
    });
  }

  let produced = null;
  try {
    produced = produceM2FormalGateReport({
      outerMeta: verifiedOuterMeta,
      bundle,
      generatedAt: bundle.generatedAt,
    });
  } catch (error) {
    pushError(errors, 'producer-threw', '$', `produceM2FormalGateReport 抛错：${safeErrorMessage(error)}`);
    return fail('producer', { bundle, outerMeta: verifiedOuterMeta });
  }
  if (produced && Array.isArray(produced.warnings)) {
    for (const warning of produced.warnings) {
      if (typeof warning === 'string') warnings.push(warning);
    }
  }
  if (!produced || produced.ok !== true) {
    const producerErrors = produced && Array.isArray(produced.errors) ? produced.errors.slice() : [];
    if (producerErrors.length > 0) errors.push(...producerErrors);
    else pushError(errors, 'producer-failed', '$', 'produceM2FormalGateReport 未通过（无具体错误）');
    return fail('producer', { bundle, outerMeta: verifiedOuterMeta });
  }

  let directVerdict = null;
  try {
    directVerdict = evaluatorOverride !== null
      ? evaluatorOverride(produced.report)
      : evaluateM2FormalGateReport(produced.report);
  } catch (error) {
    pushError(errors, 'evaluator-threw', '$', `evaluator 抛错：${safeErrorMessage(error)}`);
    return fail('evaluate', { bundle, outerMeta: verifiedOuterMeta });
  }
  if (!verdictFingerprintsMatch(produced.verdict, directVerdict)) {
    pushError(
      errors,
      'evaluator-verdict-mismatch',
      'verdict',
      '独立 M339 evaluator 现场裁决与 producer 内嵌 verdict 不一致（拒绝矛盾裁决）',
    );
    return fail('evaluate', { bundle, outerMeta: verifiedOuterMeta });
  }

  return deepFreeze({
    ok: true,
    stage: 'complete',
    reportRequested: true,
    bundle,
    outerMeta: verifiedOuterMeta,
    report: produced.report,
    schema: produced.schema,
    verdict: produced.verdict,
    formalPass: produced.verdict.formalPass === true,
    crossCheck: {
      performed: true,
      match: true,
      producerFormalPass: produced.verdict.formalPass === true,
      evaluatorFormalPass: directVerdict.formalPass === true,
    },
    errors: [],
    warnings,
  });
}

function takeValue(token, next) {
  if (next === undefined || next.startsWith('--')) throw new Error(`${token} requires a value`);
  return next;
}

export function parseArgs(argv) {
  const args = {
    outerMetaPath: null,
    bundlePath: null,
    coldDeckPath: null,
    p0Path: null,
    pageErrorsPath: null,
    circuitDrillPath: null,
    environmentPath: null,
    evidenceLayersPath: null,
    disclosurePath: null,
    tierCountsPath: null,
    intervalRulingPath: null,
    generatedAt: null,
    outPath: null,
    report: false,
    bundleOutPath: null,
    verdictOutPath: null,
    verdictFormat: 'json',
    verdictFormatSet: false,
    allowReportsWrite: false,
    help: false,
  };
  const valueFlags = {
    '--outer-meta': 'outerMetaPath',
    '--bundle': 'bundlePath',
    '--cold-deck': 'coldDeckPath',
    '--p0': 'p0Path',
    '--page-errors': 'pageErrorsPath',
    '--circuit-drill': 'circuitDrillPath',
    '--evidence-layers': 'evidenceLayersPath',
    '--disclosure': 'disclosurePath',
    '--tier-counts': 'tierCountsPath',
    '--interval-ruling': 'intervalRulingPath',
    '--generated-at': 'generatedAt',
    '--out': 'outPath',
    '--bundle-out': 'bundleOutPath',
    '--verdict-out': 'verdictOutPath',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (hasOwn(valueFlags, token)) {
      args[valueFlags[token]] = takeValue(token, argv[i + 1]);
      i += 1;
    } else if (token === '--env' || token === '--environment') {
      if (args.environmentPath !== null) throw new Error('--env 与 --environment 不能同时提供（同一环境参数不得重复）');
      args.environmentPath = takeValue(token, argv[i + 1]);
      i += 1;
    } else if (token === '--verdict-format') {
      const value = takeValue(token, argv[i + 1]);
      if (value !== 'json' && value !== 'markdown') throw new Error('--verdict-format must be json or markdown');
      args.verdictFormat = value;
      args.verdictFormatSet = true;
      i += 1;
    } else if (token === '--report') {
      args.report = true;
    } else if (token === '--allow-reports-write') {
      args.allowReportsWrite = true;
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    } else {
      throw new Error(`unknown argument ${token}`);
    }
  }
  if (!args.help) {
    if (!args.outerMetaPath) throw new Error('missing --outer-meta <path|->');
    const armPaths = [
      args.coldDeckPath,
      args.p0Path,
      args.pageErrorsPath,
      args.circuitDrillPath,
      args.environmentPath,
      args.evidenceLayersPath,
      args.disclosurePath,
      args.tierCountsPath,
      args.intervalRulingPath,
    ];
    const anyArm = armPaths.some((p) => p !== null);
    if (args.bundlePath !== null && anyArm) {
      throw new Error('--bundle 不能与 --cold-deck/--p0/--page-errors/--circuit-drill/--environment/--evidence-layers/--disclosure/--tier-counts/--interval-ruling 同时使用（单文件 bundle-input 与分离臂输入二选一）');
    }
    if (args.bundlePath === null) {
      if (!anyArm) {
        throw new Error('missing --bundle <path|-> or arm inputs (--cold-deck/--p0/--page-errors/--circuit-drill/--environment/--evidence-layers/--disclosure)');
      }
      const required = [
        ['--cold-deck', args.coldDeckPath],
        ['--p0', args.p0Path],
        ['--page-errors', args.pageErrorsPath],
        ['--circuit-drill', args.circuitDrillPath],
        ['--environment', args.environmentPath],
        ['--evidence-layers', args.evidenceLayersPath],
        ['--disclosure', args.disclosurePath],
      ];
      for (const [flag, value] of required) {
        if (value === null) throw new Error(`missing ${flag} <path|->（与 --bundle 单文件输入二选一）`);
      }
    }
    if (!args.report) {
      if (args.bundleOutPath !== null) throw new Error('--bundle-out requires --report');
      if (args.verdictOutPath !== null) throw new Error('--verdict-out requires --report');
      if (args.verdictFormatSet) throw new Error('--verdict-format requires --report');
    }
  }
  return args;
}

function inputSpecs(args) {
  return [
    [args.outerMetaPath, 'outer-meta'],
    [args.bundlePath, 'bundle-input'],
    [args.coldDeckPath, 'cold-deck'],
    [args.p0Path, 'p0'],
    [args.pageErrorsPath, 'page-errors'],
    [args.circuitDrillPath, 'circuit-drill'],
    [args.environmentPath, 'environment'],
    [args.evidenceLayersPath, 'evidence-layers'],
    [args.disclosurePath, 'disclosure'],
    [args.tierCountsPath, 'tier-counts'],
    [args.intervalRulingPath, 'interval-ruling'],
  ].filter(([inputPath]) => inputPath !== null);
}

function sourceKeyForLabel(label) {
  switch (label) {
    case 'outer-meta': return 'outerMeta';
    case 'bundle-input': return 'bundleInput';
    case 'cold-deck': return 'coldDeck';
    case 'p0': return 'p0';
    case 'page-errors': return 'pageErrors';
    case 'circuit-drill': return 'circuitDrill';
    case 'environment': return 'environment';
    case 'evidence-layers': return 'evidenceLayers';
    case 'disclosure': return 'disclosure';
    case 'tier-counts': return 'tierCounts';
    case 'interval-ruling': return 'intervalRuling';
    default: return null;
  }
}

const CASE_INSENSITIVE_PATHS = process.platform === 'win32';

function pathComparisonKey(resolvedPath) {
  return CASE_INSENSITIVE_PATHS ? resolvedPath.toLowerCase() : resolvedPath;
}

function writeOutputFiles(files) {
  if (files.length === 0) return;
  const staged = [];
  try {
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      fs.mkdirSync(path.dirname(file.resolvedPath), { recursive: true });
      const tmpPath = `${file.resolvedPath}.m370tmp-${process.pid}-${i}`;
      fs.writeFileSync(tmpPath, file.content, 'utf8');
      staged.push({ tmpPath, resolvedPath: file.resolvedPath, renamed: false });
    }
    for (const entry of staged) {
      fs.renameSync(entry.tmpPath, entry.resolvedPath);
      entry.renamed = true;
    }
  } catch (error) {
    for (const entry of staged) {
      if (!entry.renamed) {
        try {
          fs.unlinkSync(entry.tmpPath);
        } catch {
          // ignore cleanup failure
        }
      }
    }
    throw error;
  }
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
    return 2;
  }
  if (args.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }

  const outTarget = args.outPath === null ? '-' : args.outPath;
  const stdoutTargets = [outTarget, args.bundleOutPath, args.verdictOutPath].filter((p) => p === '-').length;
  if (stdoutTargets > 1) {
    stderr.write('error: --out / --bundle-out / --verdict-out 最多只能有一个输出到 stdout (-)\n');
    return 2;
  }

  const specs = inputSpecs(args);
  const inputPaths = specs.map(([inputPath]) => inputPath);
  if (inputPaths.filter((p) => p === '-').length > 1) {
    stderr.write('error: 最多只有一个输入可以来自 stdin (-)\n');
    return 2;
  }

  let stdinCache = null;
  const readJson = (inputPath, label) => {
    let raw;
    if (inputPath === '-') {
      if (stdinCache === null) stdinCache = readStdin();
      raw = stdinCache;
    } else {
      raw = fs.readFileSync(path.resolve(cwd, inputPath), 'utf8');
    }
    try {
      return JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new Error(`invalid JSON in ${label} ${inputPath}: ${error.message}`);
    }
  };

  const sources = {};
  try {
    for (const [inputPath, label] of specs) {
      const value = readJson(inputPath, label);
      const key = sourceKeyForLabel(label);
      if (key !== null) sources[key] = value;
    }
  } catch (error) {
    stderr.write(`error: cannot read input: ${error.message}\n`);
    return 2;
  }
  if (args.generatedAt !== null) sources.generatedAt = args.generatedAt;

  const assembleOptions = { report: args.report };
  if (hasOwn(io, 'evaluator')) assembleOptions.evaluator = io.evaluator;
  const result = assembleFormalBundle(sources, assembleOptions);
  if (!result.ok) {
    const headline = result.stage === 'producer'
      ? 'M2 formal report producer rejected input'
      : result.stage === 'evaluate'
        ? 'M2 evaluator cross-check rejected report'
        : result.stage === 'assemble'
          ? 'M2 formal bundle assembly rejected input'
          : 'M2 formal bundle assembly input rejected';
    stderr.write(`error: ${headline} (${result.errors.length} issue(s)); no output emitted\n`);
    stderr.write(`${JSON.stringify({ ok: false, stage: result.stage, errors: result.errors, warnings: result.warnings }, null, 2)}\n`);
    return 2;
  }

  const bundleJson = `${JSON.stringify(result.bundle, null, 2)}\n`;
  const reportJson = args.report ? `${JSON.stringify(result.report, null, 2)}\n` : null;
  const verdictText = args.report
    ? (args.verdictFormat === 'markdown'
      ? renderM2FormalVerdictMarkdown(result.verdict)
      : `${JSON.stringify(result.verdict, null, 2)}\n`)
    : null;

  const fileOutputs = [];
  const stdoutChunks = [];
  const seenTargets = new Map();
  const planTarget = (targetPath, label, content) => {
    const guard = checkWritableTarget(targetPath, {
      cwd,
      label,
      inputPaths,
      allowReportsWrite: args.allowReportsWrite,
    });
    if (!guard.ok) {
      stderr.write(`error: ${guard.message}\n`);
      return false;
    }
    const resolvedKey = pathComparisonKey(guard.resolved);
    const overwrittenInput = inputPaths.find((inputPath) => inputPath && inputPath !== '-'
      && pathComparisonKey(path.resolve(cwd, inputPath)) === resolvedKey);
    if (overwrittenInput !== undefined) {
      stderr.write(`error: refusing to overwrite input file with ${label} (${guard.resolved})\n`);
      return false;
    }
    if (seenTargets.has(resolvedKey)) {
      stderr.write(`error: ${label} 与 ${seenTargets.get(resolvedKey)} 指向同一文件（${guard.resolved}）\n`);
      return false;
    }
    seenTargets.set(resolvedKey, label);
    fileOutputs.push({ label, resolvedPath: guard.resolved, content });
    return true;
  };

  if (!args.report) {
    if (outTarget === '-') stdoutChunks.push(bundleJson);
    else if (!planTarget(outTarget, '--out', bundleJson)) return 2;
  } else {
    if (outTarget === '-') stdoutChunks.push(reportJson);
    else if (!planTarget(outTarget, '--out', reportJson)) return 2;
    if (args.bundleOutPath !== null) {
      if (args.bundleOutPath === '-') stdoutChunks.push(bundleJson);
      else if (!planTarget(args.bundleOutPath, '--bundle-out', bundleJson)) return 2;
    }
    if (args.verdictOutPath !== null) {
      if (args.verdictOutPath === '-') stdoutChunks.push(verdictText);
      else if (!planTarget(args.verdictOutPath, '--verdict-out', verdictText)) return 2;
    }
  }

  try {
    writeOutputFiles(fileOutputs);
    for (const chunk of stdoutChunks) stdout.write(chunk);
  } catch (error) {
    stderr.write(`error: cannot write output: ${error.message}\n`);
    return 2;
  }

  stderr.write(`bundle: ok schema=${result.bundle.schemaVersion} warnings=${result.warnings.length}\n`);
  if (!args.report) return 0;

  const verdict = result.verdict;
  const rejected = verdict.rejectedReasons.map((reason) => reason.code).join(',') || 'none';
  stderr.write(`verdict: formalPass=${verdict.formalPass === true} gates=${verdict.summary.passedCount}/${verdict.summary.totalCount} rejected=${rejected}\n`);
  return verdict.formalPass === true ? 0 : 1;
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  process.exitCode = runCli(process.argv.slice(2));
}
