// M1 formal gate report dry evaluator (docs/06 §2.3/§8 M1 hard gates, docs/01 INV-20).
// Pure JS, read-only, no node:* imports, no DOM/browser access, no file writes.
//
// Verdict = strict formal report schema (formal-gate-schema.mjs)
//          AND outerMeta-backed clean-window verification (evaluateCleanWindow via evaluateM1Gates)
//          AND all 17 M1 hard gates under the official M1_THRESHOLDS.
// Missing fields, invalid windows, notApplicable gate exemptions (e.g. ink/inkMass skipped via
// self-reported capabilities.textRendering=false), or self-declared windowValid=true without a
// passing outerMeta cross-check are rejected (fail-closed; no false green).

import { M1_THRESHOLDS, M1_GATE_IDS, evaluateM1Gates } from '../../src/perf-gate/evaluator.mjs';
import {
  validateM1ReportSchema,
  M1_FORMAL_GATE_FIELDS,
  M1_FORMAL_VERIFIED_FIELDS,
  M1_FORMAL_GOLDEN_KIND,
} from './formal-gate-schema.mjs';
import {
  M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH,
  summarizeM1BootPrewarmDisclosure,
  validateM1BootPrewarmDisclosure,
} from './boot-prewarm-disclosure.mjs';

export {
  M1_FORMAL_GATE_FIELDS,
  M1_FORMAL_VERIFIED_FIELDS,
  M1_FORMAL_GOLDEN_KIND,
};

export const M1_FORMAL_VERDICT_SCHEMA_VERSION = 'audit-m1-formal-gate-verdict/1';
export const M1_FORMAL_REQUIRED_GATE_COUNT = Object.keys(M1_GATE_IDS).length;

function hasOwn(obj, key) {
  try {
    return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function safeGet(obj, key) {
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function isPlainObject(value) {
  try {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
  }
}

function ownValue(obj, key) {
  if (!isPlainObject(obj) || !hasOwn(obj, key)) return undefined;
  return safeGet(obj, key);
}

function safeText(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    const json = JSON.stringify(value);
    if (typeof json === 'string') return json;
  } catch {
    // fall through to string conversion
  }
  try {
    return String(value);
  } catch {
    return '[unprintable]';
  }
}

function mdCell(value) {
  return safeText(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function renderM1FormalVerdictMarkdown(verdict) {
  const v = isPlainObject(verdict) ? verdict : {};
  const pass = v.formalPass === true;
  const schema = isPlainObject(v.schema) ? v.schema : {};
  const windowInfo = isPlainObject(v.window) ? v.window : {};
  const summary = isPlainObject(v.summary) ? v.summary : {};
  const gates = Array.isArray(v.gates) ? v.gates : [];
  const reasons = Array.isArray(v.rejectedReasons) ? v.rejectedReasons : [];

  const lines = [];
  lines.push('# M1 正式门报告 dry 裁决');
  lines.push('');
  lines.push(`- 结论：**${pass ? 'PASS（正式门通过）' : 'REJECT（拒绝）'}**`);
  lines.push(`- 裁决 schema：\`${M1_FORMAL_VERDICT_SCHEMA_VERSION}\``);
  lines.push(`- 报告 schema：\`${safeText(v.reportSchemaVersion ?? '—')}\`（校验 ${schema.ok === true ? '通过' : `失败 ${safeText(schema.errorCount ?? 0)} 项`}）`);
  lines.push(`- 窗口：windowValid=${safeText(windowInfo.windowValid)}，exclusiveWindow=${safeText(windowInfo.exclusiveWindow)}，source=${safeText(windowInfo.source)}，outerMetaPresent=${safeText(windowInfo.outerMetaPresent)}`);
  const golden = isPlainObject(v.disclosure) && isPlainObject(v.disclosure.golden) ? v.disclosure.golden : {};
  lines.push(`- golden：provenance=${safeText(ownValue(golden, 'provenance') ?? '—')}，goldenKind=${safeText(ownValue(golden, 'goldenKind') ?? '—')}`);
  const boot = isPlainObject(v.disclosure) && isPlainObject(v.disclosure.bootPrewarm) ? v.disclosure.bootPrewarm : null;
  if (boot === null) {
    lines.push('- bootPrewarm：未披露（disclosure.bootPrewarm 缺省；可选扩展，不影响既有 schema）');
  } else {
    const timings = isPlainObject(ownValue(boot, 'timingsMs')) ? ownValue(boot, 'timingsMs') : {};
    const neg = isPlainObject(ownValue(boot, 'negativeVerification')) ? ownValue(boot, 'negativeVerification') : {};
    const boundary = isPlainObject(ownValue(boot, 'boundary')) ? ownValue(boot, 'boundary') : {};
    const msText = (value) => (typeof value === 'number' && Number.isFinite(value) ? String(value) : '—');
    const valText = (value) => (value === undefined ? '—' : safeText(value));
    lines.push(`- bootPrewarm：bootPrewarmMs=${msText(ownValue(boot, 'bootPrewarmMs'))}，moduleLoadMs=${msText(ownValue(timings, 'moduleLoadMs'))}，wasmLayoutMs=${msText(ownValue(timings, 'wasmLayoutMs'))}，wasmFontMs=${msText(ownValue(timings, 'wasmFontMs'))}，kernelEmptyStepMs=${msText(ownValue(timings, 'kernelEmptyStepMs'))}，webglShaderMs=${msText(ownValue(timings, 'webglShaderMs'))}，templateLevelWarmupPoints=${valText(ownValue(neg, 'templateLevelWarmupPoints'))}，wasmInstantiateCallsDuringMountIR=${valText(ownValue(neg, 'wasmInstantiateCallsDuringMountIR'))}，includedIn20msGate=${valText(ownValue(boundary, 'includedIn20msGate') ?? ownValue(boot, 'includedIn20msGate'))}（单列披露，不计入 ≤20ms 冷挂载门）`);
  }
  lines.push(`- 门统计：共 ${safeText(summary.totalCount ?? 0)} 项，pass=${safeText(summary.passedCount ?? 0)}，fail=${safeText(summary.failedCount ?? 0)}，not-measured=${safeText(summary.notMeasuredCount ?? 0)}，notApplicable=${safeText(summary.notApplicableCount ?? 0)}，missing=${safeText(summary.missingCount ?? 0)}，partial=${safeText(summary.partial)}`);
  if (reasons.length === 0) {
    lines.push('- 拒绝原因：无');
  } else {
    const reasonText = reasons
      .map((reason) => {
        const code = safeText(ownValue(reason, 'code'));
        const message = safeText(ownValue(reason, 'message'));
        return message ? `${code}（${message}）` : code;
      })
      .join('；');
    lines.push(`- 拒绝原因：${reasonText}`);
  }
  lines.push('');
  lines.push('## 硬门明细');
  lines.push('');
  lines.push('| 门 ID | 检查项 | 阈值 | 实测值 | 状态 | 原因说明 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const gate of gates) {
    const g = isPlainObject(gate) ? gate : {};
    const measured = ownValue(g, 'measured');
    const measuredText = measured === null || measured === undefined ? '—' : mdCell(measured);
    lines.push(`| \`${mdCell(ownValue(g, 'gateId'))}\` | ${mdCell(ownValue(g, 'label'))} | ${mdCell(ownValue(g, 'threshold'))} | ${measuredText} | ${mdCell(ownValue(g, 'status'))} | ${mdCell(ownValue(g, 'message'))} |`);
  }
  lines.push('');
  if (boot !== null) {
    lines.push('## bootPrewarmMs 分项清单（单列披露，不计入 ≤20ms 冷挂载门）');
    lines.push('');
    lines.push('| 分项 | ms |');
    lines.push('| --- | --- |');
    const items = Array.isArray(ownValue(boot, 'items')) ? ownValue(boot, 'items') : [];
    if (items.length > 0) {
      for (const item of items) {
        const entry = isPlainObject(item) ? item : {};
        const key = ownValue(entry, 'msKey') ?? ownValue(entry, 'id') ?? 'item';
        const ms = ownValue(entry, 'ms');
        lines.push(`| \`${mdCell(key)}\` | ${mdCell(ms === undefined || ms === null ? '—' : ms)} |`);
      }
    } else {
      const timings = isPlainObject(ownValue(boot, 'timingsMs')) ? ownValue(boot, 'timingsMs') : {};
      for (const key of ['moduleLoadMs', 'wasmLayoutMs', 'wasmFontMs', 'kernelEmptyStepMs', 'webglShaderMs']) {
        const ms = ownValue(timings, key);
        lines.push(`| \`${key}\` | ${mdCell(ms === undefined || ms === null ? '—' : ms)} |`);
      }
    }
    const bootMs = ownValue(boot, 'bootPrewarmMs');
    lines.push(`| \`bootPrewarmMs\` | ${mdCell(bootMs === undefined || bootMs === null ? '—' : bootMs)} |`);
    lines.push('');
  }
  return lines.join('\n');
}

function readReportExtras(report) {
  const disclosure = ownValue(report, 'disclosure');
  const evidenceLayers = ownValue(report, 'evidenceLayers');
  const schemaVersionRaw = ownValue(report, 'schemaVersion');
  const reportSchemaVersion = typeof schemaVersionRaw === 'string' || typeof schemaVersionRaw === 'number'
    ? schemaVersionRaw
    : null;
  const bootPrewarmPresent = isPlainObject(disclosure) && hasOwn(disclosure, 'bootPrewarm');
  let bootPrewarm = null;
  let bootPrewarmValid = null;
  let bootPrewarmErrors = [];
  let bootPrewarmSummary = null;
  if (bootPrewarmPresent) {
    const rawBoot = ownValue(disclosure, 'bootPrewarm');
    const bootResult = validateM1BootPrewarmDisclosure(rawBoot, {
      basePath: M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH,
      source: 'evaluator',
    });
    bootPrewarmValid = bootResult.ok;
    bootPrewarmErrors = bootResult.errors;
    bootPrewarm = bootResult.ok ? bootResult.value : (rawBoot === undefined ? null : rawBoot);
    bootPrewarmSummary = bootResult.ok ? summarizeM1BootPrewarmDisclosure(bootResult.value) : null;
  }
  return {
    reportSchemaVersion,
    tierCounts: isPlainObject(disclosure) ? (ownValue(disclosure, 'tierCounts') ?? null) : null,
    dprReadback: isPlainObject(disclosure) ? (ownValue(disclosure, 'dprReadback') ?? null) : null,
    golden: isPlainObject(disclosure) ? (ownValue(disclosure, 'golden') ?? null) : null,
    glCounting: isPlainObject(disclosure) ? (ownValue(disclosure, 'glCounting') ?? null) : null,
    bootPrewarmPresent,
    bootPrewarmValid,
    bootPrewarmErrors,
    bootPrewarm,
    bootPrewarmSummary,
    evidenceLayers: isPlainObject(evidenceLayers) ? evidenceLayers : null,
  };
}

/**
 * 按 docs/06 §2.3/§8 M1 硬门 dry 裁决 M1 正式门报告。
 *
 * @param {object} report 报告纯数据（必须含规范 schema 与 outerMeta 原始元数据）
 * @param {object} [options] 保留参数；options.thresholds / options.outerMeta / requireExclusiveWindow 均不放宽正式门
 * @returns {object} 裁决结果（formalPass=true 仅在 schema、outerMeta 复核与 17 项硬门全部通过时成立）
 */
export function evaluateM1FormalGateReport(report, options = {}) {
  const schema = validateM1ReportSchema(report);
  const safeReport = isPlainObject(report) ? report : {};
  // 官方阈值锁定：不向 evaluateM1Gates 传递 options.thresholds；outerMeta 只认报告自带的原始元数据。
  const gateResult = evaluateM1Gates(safeReport, {});
  const evidence = isPlainObject(gateResult.windowEvidence) ? gateResult.windowEvidence : {};
  const reportOuterMeta = ownValue(safeReport, 'outerMeta');
  const outerMetaPresent = isPlainObject(reportOuterMeta);

  const windowInfo = {
    windowValid: gateResult.windowValid === true,
    exclusiveWindow: gateResult.exclusiveWindow === true,
    source: typeof gateResult.windowEvidenceSource === 'string' ? gateResult.windowEvidenceSource : 'unknown',
    verifiedWindowValid: evidence.verifiedWindowValid === true || evidence.verifiedWindowValid === false ? evidence.verifiedWindowValid : null,
    verifiedExclusiveWindow: evidence.verifiedExclusiveWindow === true || evidence.verifiedExclusiveWindow === false ? evidence.verifiedExclusiveWindow : null,
    selfDeclaredWindowValid: evidence.selfDeclaredWindowValid === true || evidence.selfDeclaredWindowValid === false ? evidence.selfDeclaredWindowValid : null,
    selfDeclaredExclusiveWindow: evidence.selfDeclaredExclusiveWindow === true || evidence.selfDeclaredExclusiveWindow === false ? evidence.selfDeclaredExclusiveWindow : null,
    failedChecks: Array.isArray(evidence.failedChecks) ? evidence.failedChecks.slice() : [],
    conflict: evidence.conflict === true,
    message: typeof evidence.message === 'string' ? evidence.message : '',
    outerMetaPresent,
  };

  const gates = Array.isArray(gateResult.gates) ? gateResult.gates : [];
  const failedGates = gates.filter((g) => isPlainObject(g) && g.status === 'fail');
  const notMeasuredGates = gates.filter((g) => isPlainObject(g) && g.status === 'not-measured');
  const notApplicableGates = gates.filter((g) => isPlainObject(g) && g.status === 'notApplicable');

  const extras = readReportExtras(safeReport);
  const goldenDisclosure = isPlainObject(extras.golden) ? extras.golden : null;
  const goldenProvenance = goldenDisclosure && typeof ownValue(goldenDisclosure, 'provenance') === 'string'
    ? ownValue(goldenDisclosure, 'provenance')
    : null;
  const goldenKind = goldenDisclosure && typeof ownValue(goldenDisclosure, 'goldenKind') === 'string'
    ? ownValue(goldenDisclosure, 'goldenKind')
    : null;

  const rejectedReasons = [];
  if (!schema.ok) {
    rejectedReasons.push({
      code: 'schema-invalid',
      message: `M1 正式门报告 schema 校验失败（${schema.errorCount} 项）`,
      paths: schema.errors.map((e) => e.path),
    });
  }
  if (goldenKind !== M1_FORMAL_GOLDEN_KIND) {
    rejectedReasons.push({
      code: 'golden-kind-invalid',
      message: `vsChrome golden 必须是官方黄金语料（goldenKind=${JSON.stringify(M1_FORMAL_GOLDEN_KIND)}），当前 goldenKind=${goldenKind === null ? 'missing' : JSON.stringify(goldenKind)}；dom-mirror 等合成参考证据不得通过正式门`,
      goldenKind,
    });
  }
  if (extras.bootPrewarmPresent === true && extras.bootPrewarmValid !== true) {
    const first = Array.isArray(extras.bootPrewarmErrors) && extras.bootPrewarmErrors.length > 0
      ? extras.bootPrewarmErrors[0]
      : null;
    rejectedReasons.push({
      code: 'boot-prewarm-invalid',
      message: `disclosure.bootPrewarm 分项非法/缺项（fail-closed，不得伪造成 0）：${first ? `[${first.code}] ${first.message}` : 'invalid'}`,
      errors: Array.isArray(extras.bootPrewarmErrors) ? extras.bootPrewarmErrors : [],
    });
  }
  if (!outerMetaPresent) {
    rejectedReasons.push({
      code: 'outer-meta-missing',
      message: '报告缺少可复核的 outerMeta 原始干净窗元数据（禁止仅凭自报 windowValid=true 采信）',
    });
  }
  if (!outerMetaPresent || windowInfo.source !== 'outerMeta-verified') {
    rejectedReasons.push({
      code: 'window-not-outer-meta-verified',
      message: `窗口证据来源为 ${windowInfo.source}，正式裁决要求 outerMeta-verified`,
    });
  }
  if (outerMetaPresent && (windowInfo.conflict || (windowInfo.selfDeclaredWindowValid === true && windowInfo.verifiedWindowValid !== true))) {
    rejectedReasons.push({
      code: 'self-reported-window-conflict',
      message: '报告自报 windowValid=true 与 outerMeta 现场复核结果冲突',
      failedChecks: windowInfo.failedChecks.slice(),
    });
  }
  if (!windowInfo.windowValid) {
    rejectedReasons.push({
      code: 'window-invalid',
      message: `干净窗复核未通过：${windowInfo.failedChecks.join(', ') || 'windowValid=false'}`,
      failedChecks: windowInfo.failedChecks.slice(),
    });
  }
  if (!windowInfo.exclusiveWindow) {
    rejectedReasons.push({
      code: 'exclusive-window-unverified',
      message: '独占计时窗锁证据未满足（exclusiveWindow=false）',
    });
  }
  if (failedGates.length > 0) {
    rejectedReasons.push({
      code: 'gate-failed',
      message: `硬门未通过：${failedGates.map((g) => g.gateId).join(', ')}`,
      failedGateIds: failedGates.map((g) => g.gateId),
    });
  }
  if (notMeasuredGates.length > 0) {
    rejectedReasons.push({
      code: 'gate-not-measured',
      message: `门未在有效窗口内测量：${notMeasuredGates.map((g) => g.gateId).join(', ')}`,
      notMeasuredGateIds: notMeasuredGates.map((g) => g.gateId),
    });
  }
  if (notApplicableGates.length > 0 || gateResult.notApplicableCount > 0) {
    const notApplicableGateIds = notApplicableGates.map((g) => g.gateId);
    rejectedReasons.push({
      code: 'gate-not-applicable',
      message: `正式 M1 硬门不允许 notApplicable 豁免（17/17 门必须实测）：${notApplicableGateIds.join(', ') || `notApplicableCount=${gateResult.notApplicableCount}`}`,
      notApplicableGateIds,
      notApplicableCount: gateResult.notApplicableCount,
    });
  }
  if (gateResult.missingCount > 0) {
    rejectedReasons.push({
      code: 'gate-missing',
      message: `存在缺失指标门（missingCount=${gateResult.missingCount}）`,
      missingCount: gateResult.missingCount,
    });
  }

  const bootSummary = extras.bootPrewarmSummary;
  const summary = {
    overallPass: gateResult.overallPass === true,
    gateSubsetPass: gateResult.gateSubsetPass === true,
    partial: gateResult.partial === true,
    scope: gateResult.scope,
    totalCount: gateResult.totalCount,
    passedCount: gateResult.passedCount,
    failedCount: gateResult.failedCount,
    missingCount: gateResult.missingCount,
    notApplicableCount: gateResult.notApplicableCount,
    notMeasuredCount: gateResult.notMeasuredCount,
    applicableCount: gateResult.applicableCount,
    windowValid: windowInfo.windowValid,
    exclusiveWindow: windowInfo.exclusiveWindow,
    windowEvidenceSource: windowInfo.source,
    goldenProvenance,
    goldenKind,
    bootPrewarmMeasured: bootSummary !== null ? bootSummary.measured === true : false,
    bootPrewarmMs: bootSummary !== null ? bootSummary.bootPrewarmMs : null,
    templateLevelWarmupPoints: bootSummary !== null ? bootSummary.templateLevelWarmupPoints : null,
    wasmInstantiateCallsDuringMountIR: bootSummary !== null ? bootSummary.wasmInstantiateCallsDuringMountIR : null,
    bootPrewarmIncludedIn20msGate: bootSummary !== null ? bootSummary.includedIn20msGate : null,
    bootPrewarm: bootSummary !== null ? { ...bootSummary, timingsMs: { ...bootSummary.timingsMs } } : null,
  };

  const gateDisclosure = isPlainObject(gateResult.disclosure) ? gateResult.disclosure : {};
  const disclosure = {
    rowT: gateDisclosure.rowT ?? null,
    wallToSettled: gateDisclosure.wallToSettled ?? null,
    syncMs: gateDisclosure.syncMs ?? null,
    gpuMs: gateDisclosure.gpuMs ?? null,
    frameIntervalP95: gateDisclosure.frameIntervalP95 ?? null,
    tierCounts: extras.tierCounts,
    dprReadback: extras.dprReadback,
    golden: extras.golden,
    glCounting: extras.glCounting,
    bootPrewarm: extras.bootPrewarm,
    evidenceLayers: extras.evidenceLayers,
  };

  const formalPass = schema.ok === true
    && gateResult.overallPass === true
    && gateResult.partial !== true
    && gateResult.totalCount === M1_FORMAL_REQUIRED_GATE_COUNT
    && gates.length === M1_FORMAL_REQUIRED_GATE_COUNT
    && gateResult.passedCount === M1_FORMAL_REQUIRED_GATE_COUNT
    && gateResult.failedCount === 0
    && gateResult.missingCount === 0
    && gateResult.notMeasuredCount === 0
    && gateResult.notApplicableCount === 0
    && windowInfo.windowValid === true
    && windowInfo.exclusiveWindow === true
    && windowInfo.source === 'outerMeta-verified'
    && outerMetaPresent === true
    && goldenKind === M1_FORMAL_GOLDEN_KIND
    && rejectedReasons.length === 0;

  const verdict = {
    verdictSchemaVersion: M1_FORMAL_VERDICT_SCHEMA_VERSION,
    reportSchemaVersion: extras.reportSchemaVersion,
    formalPass,
    accepted: formalPass,
    schema,
    window: windowInfo,
    gates,
    summary,
    rejectedReasons,
    thresholds: gateResult.thresholds || M1_THRESHOLDS,
    disclosure,
    verifiedFields: M1_FORMAL_VERIFIED_FIELDS.slice(),
    warnings: Array.isArray(gateResult.warnings) ? gateResult.warnings.slice() : [],
  };
  verdict.summaryMarkdown = renderM1FormalVerdictMarkdown(verdict);
  // options 参数仅为 API 兼容保留，不参与阈值/窗口放宽。
  void options;
  return verdict;
}
