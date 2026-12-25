import test from 'node:test';
import assert from 'node:assert/strict';

import {
  M1_VISUAL_EVIDENCE_SCHEMA_VERSION,
  M1_VISUAL_EVIDENCE_KIND,
  M1_GOLDEN_KIND,
  normalizeVisualEvidence,
  adaptVisualEvidenceToBundleSection,
} from '../../tools/m1/visual-evidence-adapter.mjs';
import {
  M1_FORMAL_ENV_MANIFEST_SCHEMA_VERSION,
  M1_FORMAL_CHROME_MAJOR,
  validateM1FormalEnvManifest,
  assertSameFormalEnv,
} from '../../tools/m1/formal-env-manifest.mjs';
import { M1_THRESHOLDS } from '../../src/perf-gate/evaluator.mjs';
import { validateM1ReportSchema, computeM1ExpectedRenderScale } from '../../tools/m1/formal-gate-schema.mjs';
import { produceM1FormalGateReport } from '../../tools/m1/formal-gate-producer.mjs';
import {
  makeGoodReport,
  makeValidOuterMeta,
  makeValidMeasurementBundle,
  makeFormalEnvManifest,
  makeLinuxReferenceEnvManifest,
  makeVisualEvidenceInput,
  cloneBundle,
  deepFreeze,
} from './helpers.mjs';

const FIXED_GENERATED_AT = '2026-12-25T00:00:00.000Z';

function hasError(result, code, pathPrefix) {
  return result.errors.some((e) => e.code === code && (pathPrefix === undefined || e.path.startsWith(pathPrefix)));
}

function errorPaths(result) {
  return result.errors.map((e) => `${e.code}@${e.path}`);
}

// ---------------------------------------------------------------- manifest

test('manifest: 合法正式环境（Windows Chrome 159 + AMD D3D11 + 字体指纹）通过', () => {
  const res = validateM1FormalEnvManifest(makeFormalEnvManifest());
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.schemaVersion, M1_FORMAL_ENV_MANIFEST_SCHEMA_VERSION);
  assert.equal(res.derived.chromeMajor, 159);
  assert.equal(res.derived.osPlatform, 'win32');
  assert.ok(res.derived.gpuText.includes('AMD'));
  assert.ok(res.derived.gpuText.includes('D3D11'));
  assert.equal(M1_FORMAL_CHROME_MAJOR, 159);
});

test('manifest: 远程 Linux 参考环境（Chromium 140 SwiftShader）被正式口径拒绝', () => {
  const res = validateM1FormalEnvManifest(makeLinuxReferenceEnvManifest());
  assert.equal(res.ok, false);
  assert.ok(hasError(res, 'env-mismatch', 'os.platform'), errorPaths(res).join(', '));
  assert.ok(hasError(res, 'env-mismatch', 'chrome.version'), errorPaths(res).join(', '));
  assert.ok(hasError(res, 'env-mismatch', 'gpu'), errorPaths(res).join(', '));
});

test('manifest: 缺字体指纹正式校验拒绝；requireFontFingerprint=false 时仅警告', () => {
  const noFont = makeFormalEnvManifest((m) => { delete m.fonts; });
  const strict = validateM1FormalEnvManifest(noFont);
  assert.equal(strict.ok, false);
  assert.ok(hasError(strict, 'missing-field', 'fonts'), errorPaths(strict).join(', '));

  const relaxed = validateM1FormalEnvManifest(noFont, { requireFontFingerprint: false });
  assert.equal(relaxed.ok, true, JSON.stringify(relaxed.errors));
  assert.ok(relaxed.warnings.length > 0);
});

test('manifest: 缺字段/畸形/Chrome 版本不可解析均 fail-closed 不抛异常', () => {
  for (const bad of [null, undefined, [], 'x', 42]) {
    const res = validateM1FormalEnvManifest(bad);
    assert.equal(res.ok, false);
    assert.ok(res.errors.length > 0);
  }
  const badChrome = validateM1FormalEnvManifest(makeFormalEnvManifest((m) => { m.chrome.version = 'abc'; }));
  assert.equal(badChrome.ok, false);
  assert.ok(hasError(badChrome, 'invalid-value', 'chrome.version'));

  const wrongMajor = validateM1FormalEnvManifest(makeFormalEnvManifest((m) => { m.chrome.version = '160.0.0.0'; }));
  assert.equal(wrongMajor.ok, false);
  assert.ok(hasError(wrongMajor, 'env-mismatch', 'chrome.version'));

  const hostile = makeFormalEnvManifest();
  Object.defineProperty(hostile, 'chrome', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  let res;
  assert.doesNotThrow(() => { res = validateM1FormalEnvManifest(hostile); });
  assert.equal(res.ok, false);
});

test('manifest: assertSameFormalEnv 拒绝跨环境混用（Linux 臂混入 Windows 正式臂）', () => {
  const arms = [
    { name: 'box', env: makeFormalEnvManifest() },
    { name: 'vsChrome', env: makeFormalEnvManifest() },
    { name: 'irVsOld', env: makeLinuxReferenceEnvManifest() },
  ];
  const res = assertSameFormalEnv(arms);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.code === 'env-mismatch' && e.path.includes('irVsOld')), JSON.stringify(res.errors));

  const same = assertSameFormalEnv([
    { name: 'box', env: makeFormalEnvManifest() },
    { name: 'vsChrome', env: makeFormalEnvManifest() },
  ]);
  assert.equal(same.ok, true, JSON.stringify(same.errors));

  const missing = assertSameFormalEnv([{ name: 'box' }]);
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((e) => e.code === 'missing-field'));
});

// ---------------------------------------------------------------- adapter happy path

test('adapter: 合法 Chrome box + official golden vsChrome + old-pipeline irVsOld 输出测量段且不改输入', () => {
  const input = deepFreeze(makeVisualEvidenceInput());
  const snapshot = JSON.stringify(input);
  const res = adaptVisualEvidenceToBundleSection(input);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.deepEqual(res.errors, []);
  assert.equal(res.schemaVersion, M1_VISUAL_EVIDENCE_SCHEMA_VERSION);
  assert.equal(M1_VISUAL_EVIDENCE_KIND, 'audit-m1-visual-evidence');
  assert.equal(JSON.stringify(input), snapshot, 'adapter 不得修改输入');

  assert.deepEqual(res.measurements.box, { maxBoxDelta: 0.31, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0 });
  assert.deepEqual(res.measurements.vsChrome, { paint: 0.002, blob: 5, inkMass: 0.06, ink: 0.41 });
  assert.deepEqual(res.measurements.irVsOld, { deltaGt4: 0, maxDelta: 2 });
  assert.equal(res.measurements.disclosure.golden.provenance, 'official-chrome');
  assert.equal(res.measurements.disclosure.golden.goldenKind, 'official-golden');
  assert.deepEqual(res.measurements.disclosure.golden, { provenance: 'official-chrome', goldenKind: 'official-golden' });
  for (const dpr of [1, 2]) {
    assert.equal(res.measurements.disclosure.dprReadback[dpr].devicePixelRatio, dpr);
    assert.equal(res.measurements.disclosure.dprReadback[dpr].renderScale, dpr === 1 ? 1 : 2);
  }
  assert.equal(res.verdicts.box.pass, true);
  assert.equal(res.verdicts.vsChrome.pass, true);
  assert.equal(res.verdicts.irVsOld.pass, true);
});

test('adapter: 输出段注入 measurement bundle 后经 producer 仍可产出 evaluator PASS 的正式报告', () => {
  const adapted = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput());
  assert.equal(adapted.ok, true, JSON.stringify(adapted.errors));

  const bundle = cloneBundle((b) => {
    const good = makeGoodReport();
    b.box = structuredClone(adapted.measurements.box);
    b.vsChrome = structuredClone(adapted.measurements.vsChrome);
    b.irVsOld = structuredClone(adapted.measurements.irVsOld);
    b.disclosure.golden = structuredClone(adapted.measurements.disclosure.golden);
    b.disclosure.dprReadback = structuredClone(adapted.measurements.disclosure.dprReadback);
    b.environment = structuredClone(good.environment);
  });
  const produced = produceM1FormalGateReport({
    outerMeta: makeValidOuterMeta(),
    bundle,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(validateM1ReportSchema(produced.report).ok, true);
  assert.equal(produced.report.box.maxBoxDelta, 0.31);
  assert.equal(produced.report.vsChrome.paint, 0.002);
  assert.equal(produced.report.irVsOld.deltaGt4, 0);
  assert.equal(produced.verdict.formalPass, true, JSON.stringify(produced.verdict.rejectedReasons));

  // 未注入适配段的基线 bundle 同样应通过（适配器未改变既有语义）。
  const baseline = produceM1FormalGateReport({
    outerMeta: makeValidOuterMeta(),
    bundle: makeValidMeasurementBundle(),
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(baseline.ok, true, JSON.stringify(baseline.errors));
  assert.equal(baseline.verdict.formalPass, true);
});

// ---------------------------------------------------------------- fail-closed negatives

test('adapter: 缺任一证据臂 / 缺 DPR / 缺 ink 四件套均 fail-closed 不造数', () => {
  const cases = [
    ['缺 box 臂', (i) => { delete i.box; }, 'missing-evidence', 'box'],
    ['缺 vsChrome 臂', (i) => { delete i.vsChrome; }, 'missing-evidence', 'vsChrome'],
    ['缺 irVsOld 臂', (i) => { delete i.irVsOld; }, 'missing-evidence', 'irVsOld'],
    ['缺 manifest', (i) => { delete i.manifest; }, 'missing-input', 'manifest'],
    ['box 缺 DPR2', (i) => { delete i.box.perDpr[2]; }, 'missing-dpr', 'box.perDpr.2'],
    ['vsChrome 缺 DPR1', (i) => { delete i.vsChrome.perDpr[1]; }, 'missing-dpr', 'vsChrome.perDpr.1'],
    ['irVsOld 缺 DPR2', (i) => { delete i.irVsOld.perDpr[2]; }, 'missing-dpr', 'irVsOld.perDpr.2'],
    ['缺 ink', (i) => { delete i.vsChrome.perDpr[1].ink; }, 'missing-metric', 'vsChrome.perDpr.1.ink'],
    ['缺 inkMass', (i) => { delete i.vsChrome.perDpr[2].inkMass; }, 'missing-metric', 'vsChrome.perDpr.2.inkMass'],
    ['缺 paint', (i) => { delete i.vsChrome.perDpr[1].paint; }, 'missing-metric', 'vsChrome.perDpr.1.paint'],
    ['缺 blob', (i) => { delete i.vsChrome.perDpr[1].blob; }, 'missing-metric', 'vsChrome.perDpr.1.blob'],
    ['缺 maxBoxDelta', (i) => { delete i.box.perDpr[1].maxBoxDelta; }, 'missing-metric', 'box.perDpr.1.maxBoxDelta'],
    ['缺 rectDiffCount', (i) => { delete i.box.perDpr[2].rectDiffCount; }, 'missing-metric', 'box.perDpr.2.rectDiffCount'],
    ['缺 deltaGt4', (i) => { delete i.irVsOld.perDpr[1].deltaGt4; }, 'missing-metric', 'irVsOld.perDpr.1.deltaGt4'],
    ['缺 maxDelta', (i) => { delete i.irVsOld.perDpr[2].maxDelta; }, 'missing-metric', 'irVsOld.perDpr.2.maxDelta'],
  ];
  for (const [label, mutate, code, path] of cases) {
    const res = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput(mutate));
    assert.equal(res.ok, false, label);
    assert.equal(res.measurements, null, `${label} 不得产出测量段`);
    assert.ok(hasError(res, code, path), `${label}: ${errorPaths(res).join(', ')}`);
  }
});

test('adapter: golden provenance 非 official-chrome（伪造/缺失）一律拒绝', () => {
  for (const [label, value] of [
    ['typora 自产 golden', 'typora'],
    ['audit 自产', 'audit'],
    ['空字符串', ''],
    ['缺失', undefined],
    ['数字', 42],
  ]) {
    const res = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
      if (value === undefined) delete i.vsChrome.goldenProvenance;
      else i.vsChrome.goldenProvenance = value;
    }));
    assert.equal(res.ok, false, label);
    assert.equal(res.measurements, null, label);
    assert.ok(hasError(res, 'golden-provenance-invalid', 'vsChrome.goldenProvenance'), `${label}: ${errorPaths(res).join(', ')}`);
  }
});

test('adapter: goldenKind 只接受 official-golden（dom-mirror/缺失/变体/非字符串一律 golden-kind-invalid）', () => {
  const cases = [
    ['dom-mirror 合成参考证据', 'dom-mirror'],
    ['official-chrome 同值', 'official-chrome'],
    ['typora', 'typora'],
    ['audit', 'audit'],
    ['空字符串', ''],
    ['大写变体', 'OFFICIAL-GOLDEN'],
    ['尾部空格', 'official-golden '],
    ['前缀空格', ' official-golden'],
    ['数字', 42],
    ['null', null],
    ['布尔', true],
    ['数组', ['official-golden']],
    ['对象', { kind: 'official-golden' }],
    ['缺失', undefined],
  ];
  for (const [label, value] of cases) {
    const res = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
      if (value === undefined) delete i.vsChrome.goldenKind;
      else i.vsChrome.goldenKind = value;
    }));
    assert.equal(res.ok, false, label);
    assert.equal(res.measurements, null, `${label}: 不得产出测量段`);
    assert.ok(hasError(res, 'golden-kind-invalid', 'vsChrome.goldenKind'), `${label}: ${errorPaths(res).join(', ')}`);
  }

  // dom-mirror 证据即便 provenance 仍写 official-chrome 字面量、环境完全一致也拒绝。
  const domMirror = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.vsChrome.goldenKind = 'dom-mirror';
    i.vsChrome.goldenSource = 'runner-authored DOM mirror ... NOT the official golden corpus';
  }));
  assert.equal(domMirror.ok, false);
  assert.equal(domMirror.measurements, null);
  assert.deepEqual(
    domMirror.errors.filter((e) => e.code === 'golden-kind-invalid').map((e) => e.path),
    ['vsChrome.goldenKind'],
  );
});

test('adapter: goldenKind 与 goldenProvenance 独立校验；official-golden 通过路径输出 disclosure.golden.goldenKind', () => {
  assert.equal(M1_GOLDEN_KIND, 'official-golden');
  const okRes = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput());
  assert.equal(okRes.ok, true, JSON.stringify(okRes.errors));
  assert.deepEqual(okRes.measurements.disclosure.golden, { provenance: 'official-chrome', goldenKind: 'official-golden' });
  assert.equal(okRes.verdicts.vsChrome.pass, true);

  // official-golden + 非 official-chrome provenance：仍按 provenance 规则拒绝，不报 golden-kind-invalid。
  const badProv = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.vsChrome.goldenProvenance = 'typora';
  }));
  assert.equal(badProv.ok, false);
  assert.equal(badProv.measurements, null);
  assert.ok(hasError(badProv, 'golden-provenance-invalid', 'vsChrome.goldenProvenance'), errorPaths(badProv).join(', '));
  assert.equal(badProv.errors.some((e) => e.code === 'golden-kind-invalid'), false);

  // dom-mirror + 正确 provenance：只报 golden-kind-invalid。
  const badKind = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.vsChrome.goldenKind = 'dom-mirror';
  }));
  assert.equal(badKind.ok, false);
  assert.ok(hasError(badKind, 'golden-kind-invalid', 'vsChrome.goldenKind'), errorPaths(badKind).join(', '));
  assert.equal(badKind.errors.some((e) => e.code === 'golden-provenance-invalid'), false);
});

test('adapter: goldenKind 边界（原型继承不算自有 / Object.create(null) 接受 / getter 抛错 fail-closed）', () => {
  // 原型上的 goldenKind 不是自有字段：clonePlain 只复制自有可枚举键 → 缺失拒绝。
  const inheritedInput = makeVisualEvidenceInput();
  const vsInherited = Object.create({ goldenKind: 'official-golden' });
  for (const key of Object.keys(inheritedInput.vsChrome)) {
    if (key !== 'goldenKind') vsInherited[key] = inheritedInput.vsChrome[key];
  }
  inheritedInput.vsChrome = vsInherited;
  const inherited = adaptVisualEvidenceToBundleSection(inheritedInput);
  assert.equal(inherited.ok, false);
  assert.ok(hasError(inherited, 'golden-kind-invalid', 'vsChrome.goldenKind'), errorPaths(inherited).join(', '));

  // Object.create(null) 自有 goldenKind 正常接受。
  const nullProtoInput = makeVisualEvidenceInput();
  const vsNullProto = Object.create(null);
  for (const key of Object.keys(nullProtoInput.vsChrome)) vsNullProto[key] = nullProtoInput.vsChrome[key];
  nullProtoInput.vsChrome = vsNullProto;
  const nullProto = adaptVisualEvidenceToBundleSection(nullProtoInput);
  assert.equal(nullProto.ok, true, JSON.stringify(nullProto.errors));
  assert.equal(nullProto.measurements.disclosure.golden.goldenKind, 'official-golden');

  // throwing getter：不抛异常，unreadable-field 明确路径，不产出测量段。
  const hostileInput = makeVisualEvidenceInput();
  Object.defineProperty(hostileInput.vsChrome, 'goldenKind', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('boom'); },
  });
  let hostile;
  assert.doesNotThrow(() => { hostile = adaptVisualEvidenceToBundleSection(hostileInput); });
  assert.equal(hostile.ok, false);
  assert.equal(hostile.measurements, null);
  assert.ok(
    hostile.errors.some((e) => e.code === 'unreadable-field' && e.path === 'input.vsChrome.goldenKind'),
    errorPaths(hostile).join(', '),
  );
});

test('adapter: 跨环境混用拒绝（Linux 臂 / golden 环境不一致 / 臂间环境不一致）', () => {
  const linuxBox = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.box.environment = makeLinuxReferenceEnvManifest();
  }));
  assert.equal(linuxBox.ok, false);
  assert.equal(linuxBox.measurements, null);
  assert.ok(hasError(linuxBox, 'env-mismatch', 'box.environment'), errorPaths(linuxBox).join(', '));

  const linuxGolden = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.vsChrome.goldenEnvironment = makeLinuxReferenceEnvManifest();
  }));
  assert.equal(linuxGolden.ok, false);
  assert.ok(hasError(linuxGolden, 'env-mismatch', 'vsChrome.goldenEnvironment'), errorPaths(linuxGolden).join(', '));

  const driftedIr = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.irVsOld.environment = makeFormalEnvManifest((m) => { m.chrome.version = '159.0.9999.0'; });
  }));
  assert.equal(driftedIr.ok, false);
  assert.ok(
    driftedIr.errors.some((e) => e.code === 'env-mismatch' && e.path.startsWith('irVsOld.environment')),
    errorPaths(driftedIr).join(', '),
  );
});

test('adapter: box 必须来自 Chrome DOM（拒绝公式自洽冒充）；irVsOld 必须为 old-pipeline 停稳臂', () => {
  const formulaBox = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.box.source = 'formula-self-consistency';
  }));
  assert.equal(formulaBox.ok, false);
  assert.ok(hasError(formulaBox, 'box-source-invalid', 'box.source'), errorPaths(formulaBox).join(', '));

  const missingSource = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    delete i.box.source;
  }));
  assert.equal(missingSource.ok, false);
  assert.ok(hasError(missingSource, 'box-source-invalid', 'box.source'));

  const selfConsistency = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.irVsOld.arm = 'l1-self-consistency';
  }));
  assert.equal(selfConsistency.ok, false);
  assert.ok(hasError(selfConsistency, 'irvsold-arm-invalid', 'irVsOld.arm'), errorPaths(selfConsistency).join(', '));

  const unsettled = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.irVsOld.settled = false;
  }));
  assert.equal(unsettled.ok, false);
  assert.ok(hasError(unsettled, 'irvsold-not-settled', 'irVsOld.settled'), errorPaths(unsettled).join(', '));
});

test('adapter: ink 未实测护栏（空 textRects / 缺实测带 / textMismatches>0）拒绝', () => {
  const emptyRects = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.vsChrome.perDpr[1].textRectsCount = 0;
  }));
  assert.equal(emptyRects.ok, false);
  assert.ok(hasError(emptyRects, 'ink-unmeasured', 'vsChrome.perDpr.1.textRectsCount'), errorPaths(emptyRects).join(', '));

  const noBands = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.vsChrome.perDpr[2].evaluatedInkMassBands = 0;
  }));
  assert.equal(noBands.ok, false);
  assert.ok(hasError(noBands, 'ink-unmeasured', 'vsChrome.perDpr.2.evaluatedInkMassBands'), errorPaths(noBands).join(', '));

  const textMismatch = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.vsChrome.perDpr[1].textMismatches = 1;
    i.box.perDpr[1].textMismatches = 1;
  }));
  assert.equal(textMismatch.ok, false);
  assert.equal(textMismatch.measurements, null);
  assert.ok(textMismatch.errors.some((e) => e.code === 'text-mismatch'), errorPaths(textMismatch).join(', '));
});

test('adapter: 畸形数值（字符串/NaN/负数/非整数计数）拒绝且不抛异常', () => {
  const badPaint = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.vsChrome.perDpr[1].paint = '0.001';
  }));
  assert.equal(badPaint.ok, false);
  assert.ok(hasError(badPaint, 'invalid-metric', 'vsChrome.perDpr.1.paint'), errorPaths(badPaint).join(', '));

  const nanInk = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.vsChrome.perDpr[1].ink = Number.NaN;
  }));
  assert.equal(nanInk.ok, false);

  const negDelta = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.box.perDpr[1].maxBoxDelta = -0.1;
  }));
  assert.equal(negDelta.ok, false);
  assert.ok(hasError(negDelta, 'invalid-metric', 'box.perDpr.1.maxBoxDelta'));

  const floatBlob = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.vsChrome.perDpr[2].blob = 5.5;
  }));
  assert.equal(floatBlob.ok, false);
  assert.ok(hasError(floatBlob, 'invalid-metric', 'vsChrome.perDpr.2.blob'));

  for (const bad of [null, undefined, [], 'x', 42]) {
    let res;
    assert.doesNotThrow(() => { res = adaptVisualEvidenceToBundleSection(bad); });
    assert.equal(res.ok, false);
    assert.equal(res.measurements, null);
  }
});

test('adapter: 阈值锁定不放宽（box≤0.5 / ink≤0.5 / inkMass≤0.15 / irVsOld 超限诚实判 fail 不洗绿）', () => {
  assert.equal(M1_THRESHOLDS.box, 0.5);
  assert.equal(M1_THRESHOLDS.vsChrome.ink, 0.5);
  assert.equal(M1_THRESHOLDS.vsChrome.inkMass, 0.15);
  assert.equal(M1_THRESHOLDS.vsChrome.paint, 0.005);
  assert.equal(M1_THRESHOLDS.vsChrome.blob, 16);
  assert.equal(M1_THRESHOLDS.irVsOld.deltaGt4, 0);
  assert.equal(M1_THRESHOLDS.irVsOld.maxDelta, 2);

  // 超限值是诚实实测：适配器照实输出，verdict 判 fail（不得夹逼/清零洗绿）。
  const overBox = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.box.perDpr[2].maxBoxDelta = 0.9;
  }));
  assert.equal(overBox.ok, true, JSON.stringify(overBox.errors));
  assert.equal(overBox.measurements.box.maxBoxDelta, 0.9);
  assert.equal(overBox.verdicts.box.pass, false);

  const overInk = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.vsChrome.perDpr[1].ink = 0.9;
  }));
  assert.equal(overInk.ok, true, JSON.stringify(overInk.errors));
  assert.equal(overInk.measurements.vsChrome.ink, 0.9);
  assert.equal(overInk.verdicts.vsChrome.pass, false);
  assert.equal(overInk.verdicts.vsChrome.failingMetrics.includes('ink'), true);

  const overIr = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.irVsOld.perDpr[1].deltaGt4 = 3;
    i.irVsOld.perDpr[2].maxDelta = 5;
  }));
  assert.equal(overIr.ok, true, JSON.stringify(overIr.errors));
  assert.equal(overIr.measurements.irVsOld.deltaGt4, 3);
  assert.equal(overIr.measurements.irVsOld.maxDelta, 5);
  assert.equal(overIr.verdicts.irVsOld.pass, false);

  // 边界值恰好等于阈值应 pass（<= 语义不放宽也不收紧）。
  const atLimit = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.box.perDpr[2].maxBoxDelta = 0.5;
    i.vsChrome.perDpr[2].ink = 0.5;
    i.vsChrome.perDpr[2].inkMass = 0.15;
    i.vsChrome.perDpr[2].paint = 0.005;
    i.vsChrome.perDpr[2].blob = 16;
    i.irVsOld.perDpr[2].maxDelta = 2;
  }));
  assert.equal(atLimit.ok, true, JSON.stringify(atLimit.errors));
  assert.equal(atLimit.verdicts.box.pass, true);
  assert.equal(atLimit.verdicts.vsChrome.pass, true);
  assert.equal(atLimit.verdicts.irVsOld.pass, true);
});

test('adapter: normalizeVisualEvidence 拒绝旧行内报告形状（mountir/text-pixel-gate 不能直接充当视觉证据）', () => {
  for (const bad of [[], {}, { schemaVersion: 'audit-mountir-results/1' }]) {
    const res = normalizeVisualEvidence(bad);
    assert.equal(res.ok, false);
    assert.equal(res.measurements, null);
    assert.ok(res.errors.length > 0);
  }
  const missingManifest = normalizeVisualEvidence(makeVisualEvidenceInput((i) => { delete i.manifest; }));
  assert.equal(missingManifest.ok, false);
  assert.ok(hasError(missingManifest, 'missing-input', 'manifest'));
});

test('P2-1: manifest=null 等畸形 manifest 均 fail-closed 不抛异常（旧行 383 TypeError 复现）', () => {
  for (const bad of [null, 42, 'x', []]) {
    const input = makeVisualEvidenceInput();
    input.manifest = bad;
    let res;
    assert.doesNotThrow(() => { res = adaptVisualEvidenceToBundleSection(input); }, `manifest=${String(bad)}`);
    assert.equal(res.ok, false, `manifest=${String(bad)}`);
    assert.equal(res.measurements, null, `manifest=${String(bad)}`);
    assert.ok(res.errors.length > 0, `manifest=${String(bad)}`);
  }
});

test('P2-1: hostile dprs 数组（includes 抛错）不抛异常，校验 fail-closed', () => {
  const hostileDprs = [1, 2];
  hostileDprs.includes = () => { throw new Error('boom'); };
  const manifest = makeFormalEnvManifest();
  manifest.dprs = hostileDprs;
  let res;
  assert.doesNotThrow(() => { res = validateM1FormalEnvManifest(manifest); });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.path === 'dprs'), JSON.stringify(res.errors));
});

test('P2-1: options.thresholds 抛出 getter 时 fail-closed 不抛异常', () => {
  const opts = {};
  Object.defineProperty(opts, 'thresholds', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  let res;
  assert.doesNotThrow(() => { res = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput(), opts); });
  assert.equal(res.ok, false);
  assert.equal(res.measurements, null);
});

test('P2-1: assertSameFormalEnv 对 env 内 throwing getter 不抛异常', () => {
  const hostileEnv = makeFormalEnvManifest();
  Object.defineProperty(hostileEnv, 'chrome', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  let res;
  assert.doesNotThrow(() => {
    res = assertSameFormalEnv([
      { name: 'box', env: makeFormalEnvManifest() },
      { name: 'vsChrome', env: hostileEnv },
    ]);
  });
  assert.equal(res.ok, false);
  assert.ok(res.errors.length > 0);
});

test('P2-2: 大视口（1920x1080）manifest 时 dprReadback.renderScale 按像素预算公式导出且 producer 端到端通过', () => {
  const input = makeVisualEvidenceInput((i) => {
    for (const env of [i.manifest, i.box.environment, i.vsChrome.goldenEnvironment, i.irVsOld.environment]) {
      env.viewport = { width: 1920, height: 1080 };
    }
  });
  const adapted = adaptVisualEvidenceToBundleSection(input);
  assert.equal(adapted.ok, true, JSON.stringify(adapted.errors));
  const expected2 = computeM1ExpectedRenderScale({ dpr: 2, width: 1920, height: 1080 });
  const expected1 = computeM1ExpectedRenderScale({ dpr: 1, width: 1920, height: 1080 });
  assert.equal(adapted.measurements.disclosure.dprReadback[1].renderScale, expected1);
  assert.equal(adapted.measurements.disclosure.dprReadback[2].renderScale, expected2);
  assert.ok(Math.abs(expected2 - 0.9565938) < 1e-6, `expected2=${expected2}`);

  const bundle = cloneBundle((b) => {
    b.box = structuredClone(adapted.measurements.box);
    b.vsChrome = structuredClone(adapted.measurements.vsChrome);
    b.irVsOld = structuredClone(adapted.measurements.irVsOld);
    b.disclosure.golden = structuredClone(adapted.measurements.disclosure.golden);
    b.disclosure.dprReadback = structuredClone(adapted.measurements.disclosure.dprReadback);
    b.environment = structuredClone(input.manifest);
  });
  const produced = produceM1FormalGateReport({
    outerMeta: makeValidOuterMeta(),
    bundle,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(validateM1ReportSchema(produced.report).ok, true);
  assert.equal(produced.verdict.formalPass, true, JSON.stringify(produced.verdict.rejectedReasons));
});

test('P2-3: assertSameFormalEnv 同主版不同补丁版 Chrome 漂移拒绝（固定完整版本一致性）', () => {
  const drift = assertSameFormalEnv([
    { name: 'box', env: makeFormalEnvManifest((m) => { m.chrome.version = '159.0.8154.113'; }) },
    { name: 'vsChrome', env: makeFormalEnvManifest((m) => { m.chrome.version = '159.0.9999.0'; }) },
  ]);
  assert.equal(drift.ok, false);
  assert.ok(
    drift.errors.some((e) => e.code === 'env-mismatch' && e.path.includes('vsChrome')),
    JSON.stringify(drift.errors),
  );

  const same = assertSameFormalEnv([
    { name: 'box', env: makeFormalEnvManifest((m) => { m.chrome.version = '159.0.8154.113'; }) },
    { name: 'vsChrome', env: makeFormalEnvManifest((m) => { m.chrome.version = '159.0.8154.113'; }) },
  ]);
  assert.equal(same.ok, true, JSON.stringify(same.errors));
});

test('adapter: options 阈值覆盖更宽松时拒绝（不放宽硬门）', () => {
  const loose = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput(), {
    thresholds: { box: 3, ink: 5 },
  });
  assert.equal(loose.ok, false);
  assert.equal(loose.measurements, null);
  assert.ok(loose.errors.some((e) => e.code === 'threshold-loosened' || e.code === 'invalid-metric'), JSON.stringify(loose.errors));

  const tighter = adaptVisualEvidenceToBundleSection(makeVisualEvidenceInput((i) => {
    i.box.perDpr[2].maxBoxDelta = 0.4;
  }), { thresholds: { box: 0.3 } });
  assert.equal(tighter.ok, true, JSON.stringify(tighter.errors));
  assert.equal(tighter.verdicts.box.pass, false, '更严阈值 0.3 下 0.4 应判 fail');
});
