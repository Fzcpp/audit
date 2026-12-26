#!/usr/bin/env node
// M380: M1 formal bundle assembly CLI (audit-m1-measurement-bundle/1 +
// optional audit-m1-formal-gate-report/1 + M1 evaluator verdict).
//
// Pure Node: reads JSON inputs, calls M347 assembleM1FormalMeasurementBundle,
// optionally the M1 producer produceM1FormalGateReport and an independent M1
// evaluateM1FormalGateReport cross-check. Never launches a browser, never
// modifies input files, never touches lock/slot files or hard-gate thresholds.
//
// Input sources (canonical camelCase keys only; snake_case aliases rejected):
//   --outer-meta <path|->       clean-window outerMeta raw JSON (required)
//   --manifest <path|->         bound formal environment manifest JSON (required)
//   --visual <path|->           visual evidence JSON (required); EITHER an
//                               audit-m1-visual-evidence/1 adapter result OR a
//                               raw arms container { box, vsChrome, irVsOld }
//   --mountir <path|->          mountIR container { coldMount, hudL1, glDraw,
//                               scroll } (mutually exclusive with the four
//                               separate section flags)
//     OR all four required: --cold-mount --hud-l1 --gl-draw --scroll
//   --environment <path|->      companion environment JSON (required)
//   --evidence-layers <path|->  companion evidenceLayers JSON (required)
//   --disclosure <path|->       companion disclosure JSON (required)
//   --generated-at <iso>        assembly/report generatedAt (defaults to now)
//
// Outputs:
//   default mode: --out (default '-') = audit-m1-measurement-bundle/1 JSON
//   --report:     --out (default '-') = audit-m1-formal-gate-report/1 JSON,
//                 optional --bundle-out (assembled bundle JSON) and
//                 --verdict-out (--verdict-format json|markdown).
// Exit codes: 0 = bundle assembled ok, or report produced and formal PASS;
// 1 = report produced + schema-valid but M1 evaluator REJECTs it;
// 2 = usage / IO / bad JSON / assembly rejection / producer rejection /
// evaluator cross-check mismatch / refused reports write (nothing is written
// on exit 2).
//
// Fail-closed write policy (aligned with tools/m1/produce-formal-gate-report.mjs):
// writing any output under a `reports/` directory is refused unless
// `--allow-reports-write` is passed explicitly. Every output target is
// validated (reports gate, input-overwrite guard, distinct target paths) before
// anything is written, and every artifact is generated in memory before the
// first byte hits disk. Inputs are read-only; returned results are deep-frozen
// independent copies.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { assembleM1FormalMeasurementBundle } from './formal-bundle-assembly.mjs';
import { produceM1FormalGateReport } from './formal-gate-producer.mjs';
import { evaluateM1FormalGateReport, renderM1FormalVerdictMarkdown } from './formal-gate-evaluator.mjs';
import { checkWritableTarget } from './produce-formal-gate-report.mjs';

export const RAW_VISUAL_ARM_NAMES = Object.freeze(['box', 'vsChrome', 'irVsOld']);
export const VISUAL_EVIDENCE_MARKER_KEYS = Object.freeze(['schemaVersion', 'kind', 'ok', 'measurements', 'errors']);
export const SECTION_INPUT_KEYS = Object.freeze(['coldMount', 'hudL1', 'glDraw', 'scroll']);
export const SOURCE_ALLOWED_KEYS = Object.freeze([
  'outerMeta',
  'generatedAt',
  'manifest',
  'visual',
  'mountir',
  ...SECTION_INPUT_KEYS,
  'environment',
  'evidenceLayers',
  'disclosure',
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

export const USAGE = `usage: node tools/m1/assemble-m1-bundle.mjs --outer-meta <path|-> --manifest <path|-> --visual <path|-> (--mountir <path|-> | --cold-mount <path|-> --hud-l1 <path|-> --gl-draw <path|-> --scroll <path|->) --environment <path|-> --evidence-layers <path|-> --disclosure <path|-> [options]

纯 Node M1 正式 bundle 装配 CLI（不启动浏览器，不修改输入文件，不放宽硬门阈值）：
  --outer-meta <path|->          干净窗 outerMeta 原始元数据 JSON（必需）
  --manifest <path|->            绑定正式环境清单 manifest JSON（必需）
  --visual <path|->              视觉证据 JSON（必需）：直接是 audit-m1-visual-evidence/1 adapter 结果，
                                 或是 { box, vsChrome, irVsOld } 原始三臂容器
  --mountir <path|->             mountIR 容器 JSON { coldMount, hudL1, glDraw, scroll }
  分离测量段（与 --mountir 二选一；全部必需）：
  --cold-mount <path|->          coldMount 测量段 JSON
  --hud-l1 <path|->              hudL1 测量段 JSON
  --gl-draw <path|->             glDraw 测量段 JSON
  --scroll <path|->              scroll 测量段 JSON
  --environment <path|->         伴生正式环境声明 JSON（必需）
  --evidence-layers <path|->     伴生证据分层 JSON（必需）
  --disclosure <path|->          伴生披露 JSON（必需）
  --generated-at <iso>           装配/报告 generatedAt（默认当前时间）
  --out <path|->                 主输出（默认模式为 bundle JSON；--report 模式为报告 JSON；默认 - 写到 stdout）
  --report                       额外调用 M1 producer 产出 audit-m1-formal-gate-report/1 并用 M1 evaluator 裁决
  --bundle-out <path|->          --report 模式下额外输出装配后的 bundle JSON
  --verdict-out <path|->         --report 模式下额外输出 evaluator 裁决（JSON 或 Markdown）
  --verdict-format json|markdown 裁决输出格式（默认 json；仅 --report 模式）
  --allow-reports-write          显式允许写入 reports/ 目录（默认拒绝）
  --help, -h                     显示本帮助

退出码：0=装配成功（--report 模式为报告产出且正式门 PASS）；1=报告产出但 evaluator REJECT；
2=用法/IO/坏 JSON/装配或 producer 拒绝/交叉复核不一致/未授权写 reports/（exit 2 不写任何输出）。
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

export function verdictFingerprint(verdict) {
  if (!isPlainObject(verdict)) return 'invalid';
  const safe = {
    formalPass: verdict.formalPass === true,
    accepted: verdict.accepted === true,
    reportSchemaVersion: verdict.reportSchemaVersion === undefined ? null : verdict.reportSchemaVersion,
    schema: isPlainObject(verdict.schema)
      ? {
        ok: verdict.schema.ok === true,
        errorCount: verdict.schema.errorCount === undefined ? null : verdict.schema.errorCount,
      }
      : null,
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
        verifiedWindowValid: verdict.window.verifiedWindowValid,
        verifiedExclusiveWindow: verdict.window.verifiedExclusiveWindow,
        selfDeclaredWindowValid: verdict.window.selfDeclaredWindowValid,
        selfDeclaredExclusiveWindow: verdict.window.selfDeclaredExclusiveWindow,
        conflict: verdict.window.conflict,
        outerMetaPresent: verdict.window.outerMetaPresent,
        failedChecks: verdict.window.failedChecks,
      }
      : null,
    thresholds: verdict.thresholds === undefined ? null : verdict.thresholds,
    golden: isPlainObject(verdict.disclosure) && isPlainObject(verdict.disclosure.golden)
      ? {
        provenance: verdict.disclosure.golden.provenance === undefined ? null : verdict.disclosure.golden.provenance,
        goldenKind: verdict.disclosure.golden.goldenKind === undefined ? null : verdict.disclosure.golden.goldenKind,
      }
      : null,
    bootPrewarm: isPlainObject(verdict.disclosure) && verdict.disclosure.bootPrewarm !== undefined
      ? verdict.disclosure.bootPrewarm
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
 * Pure: assemble the M347 audit-m1-measurement-bundle/1 from parsed JSON
 * sources and, when `options.report === true`, run the M1 producer plus an
 * independent M1 evaluator cross-check. Never touches the filesystem, never
 * mutates inputs, never throws for malformed data; the returned object is
 * deep-frozen. `options.evaluator` is a test-only seam overriding the M1
 * evaluator used for the cross-check (defaults to evaluateM1FormalGateReport).
 *
 * @param {{
 *   outerMeta: unknown, manifest: unknown, visual: unknown,
 *   mountir?: unknown, coldMount?: unknown, hudL1?: unknown, glDraw?: unknown, scroll?: unknown,
 *   environment: unknown, evidenceLayers: unknown, disclosure: unknown,
 *   generatedAt?: string,
 * }} sources
 * @param {{ report?: boolean, evaluator?: (report: object) => object }} [options]
 * @returns {{ ok: boolean, stage: string, reportRequested: boolean,
 *   bundle: object | null, outerMeta: object | null,
 *   report: object | null, schema: object | null, verdict: object | null,
 *   formalPass: boolean | null, crossCheck: object | null,
 *   errors: Array<{ source: string, code: string, path: string, message: string }>,
 *   warnings: string[] }}
 */
export function assembleM1Bundle(sources, options = {}) {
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
    pushError(errors, 'invalid-type', '$', `装配源必须为普通对象（{ outerMeta, manifest, visual, ... }；收到 ${describe(sources)}）`);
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
    if (DANGEROUS_KEYS.has(key)) {
      pushError(errors, 'forbidden-key', key, `输入禁止携带不安全键名 ${key}`);
    } else if (FORBIDDEN_SELF_ATTESTATION_KEYS.includes(key)) {
      pushError(errors, 'forbidden-self-attestation-field', key, `输入禁止携带裁决自报字段 ${key}（结论只能由 M1 evaluator 现场裁决）`);
    } else if (key.includes('_')) {
      pushError(errors, 'snake-case-alias', key, `输入根字段 ${key} 为 snake_case/下划线键名；只接受 canonical camelCase 字段`);
    } else if (!SOURCE_ALLOWED_KEYS.includes(key)) {
      pushError(errors, 'unexpected-field', key, `未知输入字段 ${key}（只接受 ${SOURCE_ALLOWED_KEYS.join(', ')}）`);
    }
  }

  const outerMetaField = readOwnOnce(sources, 'outerMeta', errors);
  const manifestField = readOwnOnce(sources, 'manifest', errors);
  const visualField = readOwnOnce(sources, 'visual', errors);
  const mountirField = readOwnOnce(sources, 'mountir', errors);
  const sectionFields = {};
  for (const key of SECTION_INPUT_KEYS) sectionFields[key] = readOwnOnce(sources, key, errors);
  const environmentField = readOwnOnce(sources, 'environment', errors);
  const evidenceLayersField = readOwnOnce(sources, 'evidenceLayers', errors);
  const disclosureField = readOwnOnce(sources, 'disclosure', errors);
  const generatedAtField = readOwnOnce(sources, 'generatedAt', errors);

  for (const [field, key] of [
    [outerMetaField, 'outerMeta'],
    [manifestField, 'manifest'],
    [visualField, 'visual'],
    [environmentField, 'environment'],
    [evidenceLayersField, 'evidenceLayers'],
    [disclosureField, 'disclosure'],
  ]) {
    if (!field.present && field.readable) {
      pushError(errors, 'missing-input', key, `缺少必需输入 ${key}（M1 正式 bundle 装配必需来源）`);
    }
  }

  const presentSections = SECTION_INPUT_KEYS.filter((key) => sectionFields[key].present);
  if (mountirField.present && presentSections.length > 0) {
    pushError(
      errors,
      'duplicate-input',
      'mountir',
      `mountir 与分离测量段 ${presentSections.join(', ')} 不能同时提供（拒绝重复/矛盾来源）`,
    );
  } else if (!mountirField.present) {
    for (const key of SECTION_INPUT_KEYS) {
      if (!sectionFields[key].present && sectionFields[key].readable) {
        pushError(errors, 'missing-input', key, `缺少必需输入 ${key}（--mountir 容器或分离段 --cold-mount/--hud-l1/--gl-draw/--scroll 二选一）`);
      }
    }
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

  const visualValue = visualField.value;
  if (!isPlainObject(visualValue)) {
    pushError(errors, 'invalid-type', 'visual', `visual 必须为 visualEvidence adapter 结果或 { box, vsChrome, irVsOld } 原始三臂容器对象（收到 ${describe(visualValue)}）`);
    return fail('input');
  }
  try {
    if (Object.getOwnPropertySymbols(visualValue).length > 0) {
      pushError(errors, 'unexpected-symbol-key', 'visual', 'visual 含 symbol 键（拒绝非 JSON 输入）');
    }
  } catch {
    pushError(errors, 'unreadable-field', 'visual', 'visual own keys 不可读（getter/Proxy 抛错）');
    return fail('input');
  }
  let visualKeys = [];
  try {
    visualKeys = Object.keys(visualValue);
  } catch {
    pushError(errors, 'unreadable-field', 'visual', 'visual 键无法枚举（getter/Proxy 抛错）');
    return fail('input');
  }
  const rawPresent = RAW_VISUAL_ARM_NAMES.filter((name) => visualKeys.includes(name));
  const markerPresent = VISUAL_EVIDENCE_MARKER_KEYS.filter((key) => visualKeys.includes(key));

  const defineField = (target, key, value) => {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  };
  const m347Input = {};
  defineField(m347Input, 'outerMeta', outerMetaField.value);
  defineField(m347Input, 'manifest', manifestField.value);
  defineField(m347Input, 'environment', environmentField.value);
  defineField(m347Input, 'evidenceLayers', evidenceLayersField.value);
  defineField(m347Input, 'disclosure', disclosureField.value);
  if (cliGeneratedAt !== null) defineField(m347Input, 'generatedAt', cliGeneratedAt);
  if (mountirField.present) {
    defineField(m347Input, 'mountir', mountirField.value);
  } else {
    for (const key of SECTION_INPUT_KEYS) defineField(m347Input, key, sectionFields[key].value);
  }

  if (rawPresent.length > 0) {
    if (markerPresent.length > 0) {
      pushError(
        errors,
        'ambiguous-visual-source',
        'visual',
        `visual 同时含原始视觉臂键（${rawPresent.join(', ')}）与 adapter 结果键（${markerPresent.join(', ')}）；无法判定来源，拒绝歧义输入`,
      );
    } else {
      for (const key of visualKeys) {
        if (DANGEROUS_KEYS.has(key)) {
          pushError(errors, 'forbidden-key', `visual.${key}`, `visual.${key} 为不安全键名，拒绝输入`);
        } else if (key.includes('_')) {
          pushError(errors, 'snake-case-alias', `visual.${key}`, `visual.${key} 为 snake_case/下划线键名；只接受 canonical camelCase 字段`);
        } else if (!RAW_VISUAL_ARM_NAMES.includes(key)) {
          pushError(errors, 'unexpected-field', `visual.${key}`, `原始视觉臂容器只接受 ${RAW_VISUAL_ARM_NAMES.join(', ')}（收到 ${key}）`);
        }
      }
      for (const arm of RAW_VISUAL_ARM_NAMES) {
        if (!visualKeys.includes(arm)) {
          pushError(errors, 'missing-visual-arm', `visual.${arm}`, `原始视觉臂容器缺少 ${arm}（box/vsChrome/irVsOld 三臂缺一不可，或改用 visualEvidence adapter 结果）`);
          continue;
        }
        let value;
        try {
          value = visualValue[arm];
        } catch {
          pushError(errors, 'unreadable-field', `visual.${arm}`, `visual.${arm} 无法读取（getter 抛错）`);
          continue;
        }
        defineField(m347Input, arm, value);
      }
    }
  } else {
    defineField(m347Input, 'visualEvidence', visualValue);
  }

  if (errors.length > 0) return fail('input');

  let assembled = null;
  try {
    assembled = assembleM1FormalMeasurementBundle(m347Input);
  } catch (error) {
    pushError(errors, 'assembly-threw', '$', `assembleM1FormalMeasurementBundle 抛错：${safeErrorMessage(error)}`);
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
    else pushError(errors, 'assembly-failed', '$', 'assembleM1FormalMeasurementBundle 未通过（无具体错误）');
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
    produced = produceM1FormalGateReport({
      outerMeta: verifiedOuterMeta,
      bundle,
      generatedAt: bundle.generatedAt,
    });
  } catch (error) {
    pushError(errors, 'producer-threw', '$', `produceM1FormalGateReport 抛错：${safeErrorMessage(error)}`);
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
    else pushError(errors, 'producer-failed', '$', 'produceM1FormalGateReport 未通过（无具体错误）');
    return fail('producer', { bundle, outerMeta: verifiedOuterMeta });
  }

  let directVerdict = null;
  try {
    directVerdict = evaluatorOverride !== null
      ? evaluatorOverride(produced.report)
      : evaluateM1FormalGateReport(produced.report);
  } catch (error) {
    pushError(errors, 'evaluator-threw', '$', `evaluator 抛错：${safeErrorMessage(error)}`);
    return fail('evaluate', { bundle, outerMeta: verifiedOuterMeta });
  }
  if (!verdictFingerprintsMatch(produced.verdict, directVerdict)) {
    pushError(
      errors,
      'evaluator-verdict-mismatch',
      'verdict',
      '独立 M1 evaluator 现场裁决与 producer 内嵌 verdict 不一致（拒绝矛盾裁决）',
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
    manifestPath: null,
    visualPath: null,
    mountirPath: null,
    coldMountPath: null,
    hudL1Path: null,
    glDrawPath: null,
    scrollPath: null,
    environmentPath: null,
    evidenceLayersPath: null,
    disclosurePath: null,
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
    '--manifest': 'manifestPath',
    '--visual': 'visualPath',
    '--mountir': 'mountirPath',
    '--cold-mount': 'coldMountPath',
    '--hud-l1': 'hudL1Path',
    '--gl-draw': 'glDrawPath',
    '--scroll': 'scrollPath',
    '--environment': 'environmentPath',
    '--evidence-layers': 'evidenceLayersPath',
    '--disclosure': 'disclosurePath',
    '--generated-at': 'generatedAt',
    '--out': 'outPath',
    '--bundle-out': 'bundleOutPath',
    '--verdict-out': 'verdictOutPath',
  };
  const seenFlags = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (hasOwn(valueFlags, token)) {
      if (seenFlags.has(token)) throw new Error(`${token} 重复提供（同一参数只允许出现一次）`);
      seenFlags.add(token);
      args[valueFlags[token]] = takeValue(token, argv[i + 1]);
      i += 1;
    } else if (token === '--verdict-format') {
      if (seenFlags.has(token)) throw new Error(`${token} 重复提供（同一参数只允许出现一次）`);
      seenFlags.add(token);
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
    if (!args.manifestPath) throw new Error('missing --manifest <path|->');
    if (!args.visualPath) throw new Error('missing --visual <path|->');
    if (!args.environmentPath) throw new Error('missing --environment <path|->');
    if (!args.evidenceLayersPath) throw new Error('missing --evidence-layers <path|->');
    if (!args.disclosurePath) throw new Error('missing --disclosure <path|->');
    const sectionPaths = [args.coldMountPath, args.hudL1Path, args.glDrawPath, args.scrollPath];
    const anySection = sectionPaths.some((p) => p !== null);
    if (args.mountirPath !== null && anySection) {
      throw new Error('--mountir 不能与 --cold-mount/--hud-l1/--gl-draw/--scroll 同时使用（mountir 容器与分离测量段二选一）');
    }
    if (args.mountirPath === null) {
      const required = [
        ['--cold-mount', args.coldMountPath],
        ['--hud-l1', args.hudL1Path],
        ['--gl-draw', args.glDrawPath],
        ['--scroll', args.scrollPath],
      ];
      if (required.every(([, value]) => value === null)) {
        throw new Error('missing --mountir <path|-> or section inputs (--cold-mount/--hud-l1/--gl-draw/--scroll)');
      }
      for (const [flag, value] of required) {
        if (value === null) throw new Error(`missing ${flag} <path|->（与 --mountir 容器二选一）`);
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
    [args.manifestPath, 'manifest'],
    [args.visualPath, 'visual'],
    [args.mountirPath, 'mountir'],
    [args.coldMountPath, 'cold-mount'],
    [args.hudL1Path, 'hud-l1'],
    [args.glDrawPath, 'gl-draw'],
    [args.scrollPath, 'scroll'],
    [args.environmentPath, 'environment'],
    [args.evidenceLayersPath, 'evidence-layers'],
    [args.disclosurePath, 'disclosure'],
  ].filter(([inputPath]) => inputPath !== null);
}

function sourceKeyForLabel(label) {
  switch (label) {
    case 'outer-meta': return 'outerMeta';
    case 'manifest': return 'manifest';
    case 'visual': return 'visual';
    case 'mountir': return 'mountir';
    case 'cold-mount': return 'coldMount';
    case 'hud-l1': return 'hudL1';
    case 'gl-draw': return 'glDraw';
    case 'scroll': return 'scroll';
    case 'environment': return 'environment';
    case 'evidence-layers': return 'evidenceLayers';
    case 'disclosure': return 'disclosure';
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
      const tmpPath = `${file.resolvedPath}.m380tmp-${process.pid}-${i}`;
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
  const result = assembleM1Bundle(sources, assembleOptions);
  if (!result.ok) {
    const headline = result.stage === 'producer'
      ? 'M1 formal report producer rejected input'
      : result.stage === 'evaluate'
        ? 'M1 evaluator cross-check rejected report'
        : result.stage === 'assemble'
          ? 'M1 formal bundle assembly rejected input'
          : 'M1 formal bundle assembly input rejected';
    stderr.write(`error: ${headline} (${result.errors.length} issue(s)); no output emitted\n`);
    stderr.write(`${JSON.stringify({ ok: false, stage: result.stage, errors: result.errors, warnings: result.warnings }, null, 2)}\n`);
    return 2;
  }

  const bundleJson = `${JSON.stringify(result.bundle, null, 2)}\n`;
  const reportJson = args.report ? `${JSON.stringify(result.report, null, 2)}\n` : null;
  const verdictText = args.report
    ? (args.verdictFormat === 'markdown'
      ? renderM1FormalVerdictMarkdown(result.verdict)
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
