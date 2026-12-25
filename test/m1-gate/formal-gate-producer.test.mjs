import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  M1_MEASUREMENT_SECTION_NAMES,
  normalizeM1MeasurementBundle,
  produceM1FormalGateReport,
} from '../../tools/m1/formal-gate-producer.mjs';
import { validateM1ReportSchema } from '../../tools/m1/formal-gate-schema.mjs';
import { evaluateM1FormalGateReport } from '../../tools/m1/formal-gate-evaluator.mjs';
import {
  makeGoodReport,
  makeValidOuterMeta,
  makeValidMeasurementBundle,
  cloneBundle,
  deletePath,
  deepFreeze,
} from './helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const FIXED_GENERATED_AT = '2026-12-25T00:00:00.000Z';

function produce(overrides = {}) {
  return produceM1FormalGateReport({
    outerMeta: makeValidOuterMeta(),
    bundle: makeValidMeasurementBundle(),
    generatedAt: FIXED_GENERATED_AT,
    ...overrides,
  });
}

function hasError(result, code, path) {
  return result.errors.some((e) => e.code === code && (path === undefined || e.path === path));
}

test('producer: 合法 outerMeta + 合法 bundle 产出 audit-m1-formal-gate-report/1 并 round-trip 通过既有 evaluator', () => {
  const input = deepFreeze({
    outerMeta: makeValidOuterMeta(),
    bundle: makeValidMeasurementBundle(),
    generatedAt: FIXED_GENERATED_AT,
  });
  const snapshot = JSON.stringify(input);
  const result = produceM1FormalGateReport(input);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(JSON.stringify(input), snapshot, 'producer 不得修改输入');

  assert.deepEqual(result.report, makeGoodReport());
  assert.equal(result.report.schemaVersion, 'audit-m1-formal-gate-report/1');
  assert.equal(result.report.kind, 'audit-m1-formal-gate-report');
  assert.equal(result.report.milestone, 'M1');
  assert.equal(result.report.windowValid, true);
  assert.equal(result.report.exclusiveWindow, true);

  assert.equal(result.schema.ok, true, JSON.stringify(result.schema.errors));
  assert.equal(validateM1ReportSchema(result.report).ok, true);
  const roundTripped = JSON.parse(JSON.stringify(result.report));
  assert.deepEqual(roundTripped, makeGoodReport());

  assert.equal(result.verdict.formalPass, true, JSON.stringify(result.verdict.rejectedReasons));
  assert.equal(result.verdict.accepted, true);
  assert.equal(result.verdict.window.source, 'outerMeta-verified');
  assert.equal(result.verdict.window.verifiedWindowValid, true);
  assert.equal(result.verdict.window.verifiedExclusiveWindow, true);
  assert.deepEqual(result.verdict.window.failedChecks, []);
  assert.equal(result.verdict.summary.totalCount, 17);
  assert.equal(result.verdict.summary.passedCount, 17);
  assert.deepEqual(result.verdict.rejectedReasons, []);
  assert.equal(result.report.disclosure.golden.goldenKind, 'official-golden');
  assert.equal(result.verdict.disclosure.golden.goldenKind, 'official-golden');
  assert.equal(result.verdict.summary.goldenKind, 'official-golden');
  assert.equal(result.verdict.summary.goldenProvenance, 'official-chrome');

  const evaluatedAgain = evaluateM1FormalGateReport(roundTripped);
  assert.equal(evaluatedAgain.formalPass, result.verdict.formalPass);
  assert.deepEqual(evaluatedAgain.gates, result.verdict.gates);
  assert.deepEqual(evaluatedAgain.summary, result.verdict.summary);
});

test('producer: disclosure.golden.goldenKind 必填 official-golden（dom-mirror 拒绝 / 缺失由 schema 拒绝 / 伴随输入冲突拒绝）', () => {
  const domMirror = produce({ bundle: cloneBundle((b) => { b.disclosure.golden.goldenKind = 'dom-mirror'; }) });
  assert.equal(domMirror.ok, false);
  assert.equal(domMirror.report, null);
  assert.equal(domMirror.schema, null);
  assert.equal(domMirror.verdict, null);
  assert.ok(hasError(domMirror, 'golden-kind-invalid', 'disclosure.golden.goldenKind'), JSON.stringify(domMirror.errors));
  assert.equal(domMirror.errors.find((e) => e.path === 'disclosure.golden.goldenKind').source, 'producer');

  for (const [label, value] of [['空串', ''], ['大写变体', 'OFFICIAL-GOLDEN'], ['数字', 42], ['null', null], ['对象', { kind: 'official-golden' }]]) {
    const res = produce({ bundle: cloneBundle((b) => { b.disclosure.golden.goldenKind = value; }) });
    assert.equal(res.ok, false, label);
    assert.equal(res.report, null, label);
    assert.equal(res.verdict, null, label);
    assert.ok(hasError(res, 'golden-kind-invalid', 'disclosure.golden.goldenKind'), `${label}: ${JSON.stringify(res.errors)}`);
  }

  // 缺失 goldenKind 不冻结在 producer 护栏，交由 schema 报 missing-field（同一路径）。
  const missing = produce({ bundle: cloneBundle((b) => { delete b.disclosure.golden.goldenKind; }) });
  assert.equal(missing.ok, false);
  assert.equal(missing.report, null);
  assert.equal(missing.verdict, null);
  assert.equal(missing.schema.ok, false);
  const missingErr = missing.errors.find((e) => e.path === 'disclosure.golden.goldenKind');
  assert.ok(missingErr, JSON.stringify(missing.errors));
  assert.equal(missingErr.code, 'missing-field');
  assert.equal(missingErr.source, 'schema');

  // golden 整段缺失仍由 schema 报 missing-field @ disclosure.golden。
  const noGolden = produce({ bundle: cloneBundle((b) => { delete b.disclosure.golden; }) });
  assert.equal(noGolden.ok, false);
  assert.equal(noGolden.report, null);
  assert.ok(noGolden.errors.some((e) => e.path === 'disclosure.golden' && e.code === 'missing-field'), JSON.stringify(noGolden.errors));

  // 伴随输入与 bundle 的 goldenKind 矛盾 → conflict 拒绝。
  const goodDisclosure = structuredClone(makeGoodReport().disclosure);
  const conflictDisclosure = structuredClone(goodDisclosure);
  conflictDisclosure.golden.goldenKind = 'dom-mirror';
  const conflict = produce({ bundle: makeValidMeasurementBundle(), disclosure: conflictDisclosure });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.report, null);
  assert.equal(conflict.verdict, null);
  assert.ok(hasError(conflict, 'conflict', 'disclosure'), JSON.stringify(conflict.errors));

  // 伴随输入单独提供 official-golden disclosure（bundle 不含 disclosure）→ 透传到 report/verdict/summary。
  const bundleOnly = cloneBundle((b) => { delete b.disclosure; });
  const fromCompanion = produce({ bundle: bundleOnly, disclosure: structuredClone(goodDisclosure) });
  assert.equal(fromCompanion.ok, true, JSON.stringify(fromCompanion.errors));
  assert.deepEqual(fromCompanion.report.disclosure.golden, { provenance: 'official-chrome', goldenKind: 'official-golden' });
  assert.deepEqual(fromCompanion.verdict.disclosure.golden, { provenance: 'official-chrome', goldenKind: 'official-golden' });
  assert.equal(fromCompanion.verdict.summary.goldenKind, 'official-golden');
  assert.equal(fromCompanion.verdict.summary.goldenProvenance, 'official-chrome');
  assert.equal(fromCompanion.verdict.formalPass, true, JSON.stringify(fromCompanion.verdict.rejectedReasons));
});

test('producer: environment/evidenceLayers/disclosure 可由伴随输入提供，一致时接受、冲突时拒绝', () => {
  const good = makeGoodReport();
  const companions = {
    environment: structuredClone(good.environment),
    evidenceLayers: structuredClone(good.evidenceLayers),
    disclosure: structuredClone(good.disclosure),
  };
  const bundleOnly = cloneBundle((b) => {
    delete b.environment;
    delete b.evidenceLayers;
    delete b.disclosure;
  });

  const fromCompanions = produce({ bundle: bundleOnly, ...structuredClone(companions) });
  assert.equal(fromCompanions.ok, true, JSON.stringify(fromCompanions.errors));
  assert.deepEqual(fromCompanions.report, makeGoodReport());

  const sameBoth = produce({ bundle: makeValidMeasurementBundle(), ...structuredClone(companions) });
  assert.equal(sameBoth.ok, true, JSON.stringify(sameBoth.errors));
  assert.deepEqual(sameBoth.report, makeGoodReport());

  const conflictEnvironment = structuredClone(companions.environment);
  conflictEnvironment.chrome.version = '160.0.0.0';
  const conflict = produce({ bundle: makeValidMeasurementBundle(), environment: conflictEnvironment });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.report, null);
  assert.equal(conflict.verdict, null);
  assert.ok(hasError(conflict, 'conflict', 'environment'), JSON.stringify(conflict.errors));

  const missingEnvironment = produce({ bundle: bundleOnly });
  assert.equal(missingEnvironment.ok, false);
  assert.ok(hasError(missingEnvironment, 'missing-input', 'environment'));
  assert.equal(missingEnvironment.report, null);
});

test('producer: bundle.measurements 容器归一化、顶层/容器重复段一致接受、冲突拒绝', () => {
  const nested = makeValidMeasurementBundle();
  const sections = {};
  for (const name of M1_MEASUREMENT_SECTION_NAMES) {
    sections[name] = nested[name];
    delete nested[name];
  }
  nested.measurements = sections;
  const nestedRes = produce({ bundle: nested });
  assert.equal(nestedRes.ok, true, JSON.stringify(nestedRes.errors));
  assert.deepEqual(nestedRes.report, makeGoodReport());

  const bothEqual = makeValidMeasurementBundle();
  const mirrored = {};
  for (const name of M1_MEASUREMENT_SECTION_NAMES) mirrored[name] = structuredClone(bothEqual[name]);
  bothEqual.measurements = mirrored;
  const equalRes = produce({ bundle: bothEqual });
  assert.equal(equalRes.ok, true, JSON.stringify(equalRes.errors));
  assert.deepEqual(equalRes.report, makeGoodReport());

  const conflict = cloneBundle((b) => {
    b.measurements = { box: structuredClone(b.box) };
    b.measurements.box.maxBoxDelta = 0.4;
  });
  const conflictRes = produce({ bundle: conflict });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.report, null);
  assert.ok(hasError(conflictRes, 'bundle-duplicate-conflict', 'box'), JSON.stringify(conflictRes.errors));
});

test('normalizer: normalizeM1MeasurementBundle 克隆并归一化 7 个测量段，拒绝旧行内报告', () => {
  const bundle = makeValidMeasurementBundle();
  const norm = normalizeM1MeasurementBundle(bundle);
  assert.equal(norm.ok, true, JSON.stringify(norm.errors));
  assert.equal(norm.schemaVersion, M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION);
  assert.equal(norm.identityOk, true);
  assert.deepEqual(Object.keys(norm.measurements).sort(), [...M1_MEASUREMENT_SECTION_NAMES].sort());
  for (const name of M1_MEASUREMENT_SECTION_NAMES) {
    assert.deepEqual(norm.measurements[name], bundle[name]);
  }
  norm.measurements.box.maxBoxDelta = 99;
  assert.notEqual(bundle.box.maxBoxDelta, 99, 'normalizer 输出必须与输入隔离');

  const legacy = normalizeM1MeasurementBundle(JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/mountir/mountir-results.json`, 'utf8')));
  assert.equal(legacy.ok, false);
  assert.equal(legacy.identityOk, false);
  assert.ok(hasError(legacy, 'bundle-schema-unsupported', 'bundle.schemaVersion'));
});

test('producer: 归档 reports/baseline/outerMeta-attempt-5.json 现场复核通过并产出 schema 合法正式报告', () => {
  const archived = JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/baseline/outerMeta-attempt-5.json`, 'utf8'));
  const result = produceM1FormalGateReport({
    outerMeta: archived,
    bundle: makeValidMeasurementBundle(),
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.report.outerMeta, archived);
  assert.equal(validateM1ReportSchema(result.report).ok, true);
  assert.equal(result.verdict.formalPass, true, JSON.stringify(result.verdict.rejectedReasons));
  assert.equal(result.verdict.window.source, 'outerMeta-verified');
  assert.equal(result.verdict.window.verifiedWindowValid, true);
  assert.equal(result.verdict.window.verifiedExclusiveWindow, true);
  assert.deepEqual(result.verdict.window.failedChecks, []);
});

test('producer: 缺 outerMeta / 缺测量段 / 缺嵌套字段全部 fail-closed 且不产出报告', () => {
  const missingOuter = produce({ outerMeta: undefined });
  assert.equal(missingOuter.ok, false);
  assert.equal(missingOuter.report, null);
  assert.equal(missingOuter.verdict, null);
  assert.ok(hasError(missingOuter, 'missing-input', 'outerMeta'));

  for (const name of M1_MEASUREMENT_SECTION_NAMES) {
    const res = produce({ bundle: cloneBundle((b) => { delete b[name]; }) });
    assert.equal(res.ok, false, `缺少 ${name} 必须拒绝`);
    assert.equal(res.report, null);
    assert.equal(res.verdict, null);
    assert.ok(hasError(res, 'missing-measurement', name), `${name}: ${JSON.stringify(res.errors)}`);
  }

  const missingNested = produce({ bundle: cloneBundle((b) => { deletePath(b, 'hudL1.slotJsMs.samples'); }) });
  assert.equal(missingNested.ok, false);
  assert.equal(missingNested.report, null);
  assert.equal(missingNested.schema.ok, false);
  assert.ok(
    missingNested.errors.some((e) => e.path === 'hudL1.slotJsMs.samples' && e.source === 'schema'),
    JSON.stringify(missingNested.errors),
  );

  const missingTier = produce({ bundle: cloneBundle((b) => { delete b.disclosure.tierCounts; }) });
  assert.equal(missingTier.ok, false);
  assert.equal(missingTier.report, null);
  assert.ok(missingTier.errors.some((e) => e.path === 'disclosure.tierCounts'), JSON.stringify(missingTier.errors));
});

test('producer: 无效 outerMeta 与自报矛盾声明均拒绝（禁止自报 windowValid=true 洗绿）', () => {
  const baseProbes = makeValidOuterMeta().probes;
  const badProbe = produce({
    outerMeta: makeValidOuterMeta({
      probes: { ...baseProbes, postWindow: { pass: true, ratioValues: [1.4] } },
    }),
  });
  assert.equal(badProbe.ok, false);
  assert.equal(badProbe.report, null);
  assert.equal(badProbe.verdict, null);
  const windowErr = badProbe.errors.find((e) => e.code === 'outer-meta-window-invalid');
  assert.ok(windowErr, JSON.stringify(badProbe.errors));
  assert.equal(windowErr.path, 'outerMeta');
  assert.ok(Array.isArray(windowErr.failedChecks));
  assert.ok(windowErr.failedChecks.includes('postWindowProbeWithin25Pct'), JSON.stringify(windowErr.failedChecks));

  const declaredFalse = produce({ outerMeta: makeValidOuterMeta({ windowValid: false }) });
  assert.equal(declaredFalse.ok, false);
  assert.ok(hasError(declaredFalse, 'outer-meta-window-declaration-conflict', 'outerMeta.windowValid'));

  const exclusiveFalse = produce({ outerMeta: makeValidOuterMeta({ exclusiveWindow: false }) });
  assert.equal(exclusiveFalse.ok, false);
  assert.ok(hasError(exclusiveFalse, 'outer-meta-window-declaration-conflict', 'outerMeta.exclusiveWindow'));

  const failedList = produce({ outerMeta: makeValidOuterMeta({ windowValidFailedChecks: ['probesPass'] }) });
  assert.equal(failedList.ok, false);
  assert.ok(hasError(failedList, 'outer-meta-failed-checks-conflict', 'outerMeta.windowValidFailedChecks'));

  const checksFalse = produce({ outerMeta: makeValidOuterMeta({ windowValidChecks: { probesPass: false } }) });
  assert.equal(checksFalse.ok, false);
  assert.ok(hasError(checksFalse, 'outer-meta-failed-checks-conflict', 'outerMeta.windowValidChecks.probesPass'));

  const fatal = produce({ outerMeta: makeValidOuterMeta({ fatalError: 'boom' }) });
  assert.equal(fatal.ok, false);
  assert.ok(hasError(fatal, 'outer-meta-fatal-error', 'outerMeta.fatalError'));

  const attempt1 = JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/baseline/outerMeta-attempt-1.json`, 'utf8'));
  const attempt1Res = produce({ outerMeta: attempt1 });
  assert.equal(attempt1Res.ok, false);
  assert.equal(attempt1Res.report, null);
  assert.ok(
    attempt1Res.errors.some((e) => e.code === 'outer-meta-window-invalid' || e.code === 'outer-meta-failed-checks-conflict'),
    JSON.stringify(attempt1Res.errors),
  );
});

test('producer: bundle 窗口声明矛盾 / 豁免字段 / 内嵌 outerMeta 冲突 / 降倍率均拒绝', () => {
  const conflictMutations = [
    ['windowValid=false', (b) => { b.windowValid = false; }],
    ['chromeLockHeld=false', (b) => { b.chromeLockHeld = false; }],
    ['exclusivity.chromeLockHeld=false', (b) => { b.exclusivity = { chromeLockHeld: false, exclusiveWindowValid: true }; }],
    ['non-exclusive declaration', (b) => { b.windowDeclaration = '非独占参考窗'; }],
    ['windowValidFailedChecks non-empty', (b) => { b.windowValidFailedChecks = ['probesPass']; }],
  ];
  for (const [label, mutate] of conflictMutations) {
    const res = produce({ bundle: cloneBundle(mutate) });
    assert.equal(res.ok, false, label);
    assert.equal(res.report, null, label);
    assert.ok(res.errors.some((e) => e.code === 'bundle-window-conflict'), `${label}: ${JSON.stringify(res.errors)}`);
  }

  const exemptionMutations = [
    ['capabilities', (b) => { b.capabilities = { textRendering: false }; }, 'bundle.capabilities'],
    ['notApplicable', (b) => { b.notApplicable = ['ink']; }, 'bundle.notApplicable'],
    ['vsChrome.inkApplicable', (b) => { b.vsChrome.inkApplicable = false; }, 'bundle.vsChrome.inkApplicable'],
    ['textMode disabled', (b) => { b.textMode = 'disabled'; }, 'bundle.textMode'],
  ];
  for (const [label, mutate, path] of exemptionMutations) {
    const res = produce({ bundle: cloneBundle(mutate) });
    assert.equal(res.ok, false, label);
    assert.equal(res.report, null, label);
    assert.ok(hasError(res, 'forbidden-exemption-field', path), `${label}: ${JSON.stringify(res.errors)}`);
  }

  const embeddedConflict = cloneBundle((b) => { b.outerMeta = makeValidOuterMeta({ scriptExitCode: 1 }); });
  const conflictRes = produce({ bundle: embeddedConflict });
  assert.equal(conflictRes.ok, false);
  assert.ok(hasError(conflictRes, 'outer-meta-conflict', 'bundle.outerMeta'), JSON.stringify(conflictRes.errors));

  const embeddedEqual = cloneBundle((b) => { b.outerMeta = makeValidOuterMeta(); });
  const equalRes = produce({ bundle: embeddedEqual });
  assert.equal(equalRes.ok, true, JSON.stringify(equalRes.errors));

  const downscale = produce({
    bundle: cloneBundle((b) => {
      b.disclosure.dprReadback[1].renderScale = 0.25;
      b.disclosure.dprReadback[2].renderScale = 0.5;
    }),
  });
  assert.equal(downscale.ok, false);
  assert.equal(downscale.report, null);
  assert.ok(downscale.errors.some((e) => e.path === 'disclosure.dprReadback.1.renderScale'));
  assert.ok(downscale.errors.some((e) => e.path === 'disclosure.dprReadback.2.renderScale'));
});

test('producer: 现有 reports/mountir、gl-gate、text-pixel-gate、m1/batch-prototype 不能充当正式 bundle', () => {
  const legacyPaths = [
    'reports/mountir/mountir-results.json',
    'reports/gl-gate/gl-gate-verify.json',
    'reports/text-pixel-gate/text-pixel-gate-results.json',
    'reports/m1/batch-prototype.json',
  ];
  for (const rel of legacyPaths) {
    const doc = JSON.parse(fs.readFileSync(`${AUDIT_DIR}/${rel}`, 'utf8'));
    const res = produce({ bundle: doc });
    assert.equal(res.ok, false, rel);
    assert.equal(res.report, null, rel);
    assert.equal(res.schema, null, rel);
    assert.equal(res.verdict, null, rel);
    assert.ok(hasError(res, 'bundle-schema-unsupported', 'bundle.schemaVersion'), `${rel}: ${JSON.stringify(res.errors)}`);
  }
});

test('producer: 超硬门测量仍产出诚实报告但 evaluator 判 REJECT（不假绿）', () => {
  const result = produce({
    bundle: cloneBundle((b) => {
      b.coldMount.frameMs = { max: 25.5, samples: [20, 22, 25.5] };
      b.vsChrome.inkMass = 0.2;
    }),
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.ok(result.report);
  assert.equal(result.report.coldMount.frameMs.max, 25.5);
  assert.equal(result.verdict.formalPass, false);
  assert.equal(result.verdict.accepted, false);
  const gateFailed = result.verdict.rejectedReasons.find((r) => r.code === 'gate-failed');
  assert.ok(gateFailed, JSON.stringify(result.verdict.rejectedReasons));
  assert.ok(gateFailed.failedGateIds.includes('cold-mount-frame-ms'));
  assert.ok(gateFailed.failedGateIds.includes('vs-chrome-ink-mass'));
});

test('producer: 非对象/畸形/抛错 getter/循环引用输入安全拒绝且不抛异常', () => {
  for (const bad of [null, undefined, [], 'x', 42]) {
    const res = produceM1FormalGateReport(bad);
    assert.equal(res.ok, false);
    assert.equal(res.report, null);
    assert.ok(res.errors.length > 0);
  }

  const nullBundle = produce({ bundle: null });
  assert.equal(nullBundle.ok, false);
  assert.ok(hasError(nullBundle, 'invalid-type', 'bundle'));

  const stringSection = produce({ bundle: cloneBundle((b) => { b.box = 'nope'; }) });
  assert.equal(stringSection.ok, false);
  assert.ok(stringSection.errors.some((e) => e.path === 'box'), JSON.stringify(stringSection.errors));

  const throwingMeta = {};
  Object.defineProperty(throwingMeta, 'drainTimedOut', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  let threw = false;
  let throwingRes;
  try {
    throwingRes = produce({ outerMeta: throwingMeta });
  } catch {
    threw = true;
  }
  assert.equal(threw, false, '抛错 getter 不得穿透 producer');
  assert.equal(throwingRes.ok, false);
  assert.ok(throwingRes.errors.some((e) => e.code === 'unreadable-field' && e.path === 'outerMeta.drainTimedOut'));

  const protoKeyInput = JSON.parse('{"outerMeta": {"__proto__": {"polluted": true}}}');
  const protoRes = produce({ outerMeta: protoKeyInput.outerMeta });
  assert.equal(protoRes.ok, false);
  assert.ok(protoRes.errors.some((e) => e.code === 'forbidden-key'));

  const cyclic = makeValidOuterMeta();
  cyclic.self = cyclic;
  const cyclicRes = produce({ outerMeta: cyclic });
  assert.equal(cyclicRes.ok, false);
  assert.ok(cyclicRes.errors.some((e) => e.code === 'cyclic-input'));
});

test('producer: generatedAt 默认生成可解析时间，非法值拒绝', () => {
  const auto = produceM1FormalGateReport({ outerMeta: makeValidOuterMeta(), bundle: makeValidMeasurementBundle() });
  assert.equal(auto.ok, true, JSON.stringify(auto.errors));
  assert.equal(typeof auto.report.generatedAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(auto.report.generatedAt)));

  const bad = produce({ generatedAt: 'not-a-date' });
  assert.equal(bad.ok, false);
  assert.ok(hasError(bad, 'invalid-generated-at', 'generatedAt'));

  const viaOptions = produceM1FormalGateReport(
    { outerMeta: makeValidOuterMeta(), bundle: makeValidMeasurementBundle() },
    { generatedAt: FIXED_GENERATED_AT },
  );
  assert.equal(viaOptions.ok, true, JSON.stringify(viaOptions.errors));
  assert.equal(viaOptions.report.generatedAt, FIXED_GENERATED_AT);
});

test('producer: options 不参与阈值/窗口放宽（thresholds/requireExclusiveWindow 覆盖无效）', () => {
  const bundle = cloneBundle((b) => {
    b.coldMount.frameMs = { max: 30, samples: [28, 29, 30] };
  });
  const res = produceM1FormalGateReport(
    { outerMeta: makeValidOuterMeta(), bundle, generatedAt: FIXED_GENERATED_AT },
    { thresholds: { coldMountFrameMs: 100 }, requireExclusiveWindow: false },
  );
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.verdict.formalPass, false);
  assert.equal(res.verdict.thresholds.coldMountFrameMs, 20);
  const gate = res.verdict.gates.find((g) => g.gateId === 'cold-mount-frame-ms');
  assert.equal(gate.status, 'fail');
});
