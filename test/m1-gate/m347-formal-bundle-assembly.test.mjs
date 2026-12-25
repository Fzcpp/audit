import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  M1_BUNDLE_ASSEMBLY_SCHEMA_VERSION,
  M1_BUNDLE_ASSEMBLY,
  M1_GOLDEN_KIND_OFFICIAL,
  M1_ASSEMBLY_SECTION_NAMES,
  assembleM1FormalMeasurementBundle,
} from '../../tools/m1/formal-bundle-assembly.mjs';
import {
  M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  normalizeM1MeasurementBundle,
  produceM1FormalGateReport,
} from '../../tools/m1/formal-gate-producer.mjs';
import { validateM1ReportSchema } from '../../tools/m1/formal-gate-schema.mjs';
import { normalizeVisualEvidence } from '../../tools/m1/visual-evidence-adapter.mjs';
import {
  makeFormalEnvManifest,
  makeLinuxReferenceEnvManifest,
  makeGoodReport,
  makeValidOuterMeta,
  makeValidMeasurementBundle,
  deepFreeze,
} from './helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const FIXED_GENERATED_AT = '2026-12-25T00:00:00.000Z';

function makeRawVisualArms(manifest = makeFormalEnvManifest()) {
  return {
    box: {
      source: 'chrome-dom-boxes',
      environment: structuredClone(manifest),
      perDpr: {
        1: { maxBoxDelta: 0.25, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, compared: 211, textMismatches: 0 },
        2: { maxBoxDelta: 0.25, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, compared: 211, textMismatches: 0 },
      },
    },
    vsChrome: {
      goldenProvenance: 'official-chrome',
      goldenKind: 'official-golden',
      goldenEnvironment: structuredClone(manifest),
      perDpr: {
        1: {
          paint: 0.001,
          blob: 0,
          ink: 0.1,
          inkMass: 0.05,
          textRectsCount: 5,
          evaluatedInkMassBands: 3,
          textMismatches: 0,
        },
        2: {
          paint: 0.001,
          blob: 0,
          ink: 0.1,
          inkMass: 0.05,
          textRectsCount: 5,
          evaluatedInkMassBands: 3,
          textMismatches: 0,
        },
      },
    },
    irVsOld: {
      arm: 'old-pipeline',
      settled: true,
      environment: structuredClone(manifest),
      perDpr: {
        1: { deltaGt4: 0, maxDelta: 1 },
        2: { deltaGt4: 0, maxDelta: 1 },
      },
    },
  };
}

function makeM347Input(mutator) {
  const b = makeValidMeasurementBundle();
  const arms = makeRawVisualArms();
  const input = {
    outerMeta: makeValidOuterMeta(),
    generatedAt: FIXED_GENERATED_AT,
    manifest: makeFormalEnvManifest(),
    box: arms.box,
    vsChrome: arms.vsChrome,
    irVsOld: arms.irVsOld,
    coldMount: structuredClone(b.coldMount),
    hudL1: structuredClone(b.hudL1),
    glDraw: structuredClone(b.glDraw),
    scroll: structuredClone(b.scroll),
    environment: structuredClone(b.environment),
    evidenceLayers: structuredClone(b.evidenceLayers),
    disclosure: {
      ...structuredClone(b.disclosure),
      golden: { provenance: 'official-chrome', goldenKind: 'official-golden' },
    },
  };
  if (typeof mutator === 'function') mutator(input);
  return input;
}

function makeAdapterResultInput(mutator) {
  const manifest = makeFormalEnvManifest();
  const arms = makeRawVisualArms(manifest);
  const adapterResult = normalizeVisualEvidence({ manifest, ...arms });
  assert.equal(adapterResult.ok, true, 'base visual-evidence adapter must accept the m347 fixture arms');
  const shaped = structuredClone(adapterResult);
  shaped.measurements.disclosure.golden = {
    ...(shaped.measurements.disclosure.golden || {}),
    provenance: 'official-chrome',
    goldenKind: 'official-golden',
  };
  return makeM347Input((input) => {
    delete input.box;
    delete input.vsChrome;
    delete input.irVsOld;
    input.visualEvidence = shaped;
    if (typeof mutator === 'function') mutator(input);
  });
}

function expectedBundle() {
  const b = makeValidMeasurementBundle();
  const bundle = structuredClone(b);
  bundle.generatedAt = FIXED_GENERATED_AT;
  bundle.disclosure = {
    ...bundle.disclosure,
    golden: { ...bundle.disclosure.golden, provenance: 'official-chrome', goldenKind: 'official-golden' },
  };
  return bundle;
}

function expectedReport() {
  const report = makeGoodReport();
  report.disclosure = {
    ...report.disclosure,
    golden: { ...report.disclosure.golden, provenance: 'official-chrome', goldenKind: 'official-golden' },
  };
  return report;
}

function hasError(result, code, path) {
  return result.errors.some((e) => (code === undefined || e.code === code)
    && (path === undefined || e.path === path));
}

function expectReject(input, expected, label) {
  let result;
  assert.doesNotThrow(() => {
    result = assembleM1FormalMeasurementBundle(input);
  }, `${label}: 不得抛异常`);
  assert.equal(result.ok, false, `${label}: 必须 fail-closed 拒绝`);
  assert.equal(result.bundle, null, label);
  assert.equal(result.outerMeta, null, label);
  assert.ok(result.errors.length > 0, `${label}: 必须给出结构化错误`);
  if (expected && expected.code !== undefined) {
    assert.ok(
      result.errors.some((e) => e.code === expected.code && (expected.path === undefined || e.path === expected.path)),
      `${label}: 期望错误 ${expected.code}${expected.path ? ` @ ${expected.path}` : ''}，实际 ${JSON.stringify(result.errors.map((e) => `${e.code}@${e.path}`))}`,
    );
  }
  return result;
}

function rejectWithMutation(label, mutate, expected) {
  const input = makeM347Input(mutate);
  return expectReject(input, expected, label);
}

function rejectWithAdapterResultMutation(label, mutate, expected) {
  const input = makeAdapterResultInput(mutate);
  return expectReject(input, expected, label);
}

test('m347: module is pure JS (no node:* imports, no disk/browser/process access) and LF-only', () => {
  const source = fs.readFileSync(`${AUDIT_DIR}/tools/m1/formal-bundle-assembly.mjs`, 'utf8');
  assert.ok(!/\bfrom\s+['"]node:/.test(source), '不得导入 node:* 内置模块');
  assert.ok(!/\brequire\s*\(/.test(source), '不得使用 require');
  assert.ok(!/\bwriteFile|\bappendFile|\bmkdir|\bcreateWriteStream|\bchild_process|\bplaywright|\bchrome\.lock/.test(source), '不得写盘/起浏览器/碰锁');
  assert.ok(!source.includes('\r'), 'formal-bundle-assembly.mjs 必须为纯 LF');
  assert.deepEqual(M1_ASSEMBLY_SECTION_NAMES, ['coldMount', 'hudL1', 'glDraw', 'scroll']);
  assert.equal(M1_BUNDLE_ASSEMBLY_SCHEMA_VERSION, 'audit-m1-bundle-assembly/1');
  assert.equal(M1_BUNDLE_ASSEMBLY.goldenKind, 'official-golden');
  assert.equal(M1_GOLDEN_KIND_OFFICIAL, 'official-golden');
  assert.ok(Object.isFrozen(M1_BUNDLE_ASSEMBLY));
});

test('m347: 正常装配（原始三臂取足）产出 canonical bundle，并通过 producer/schema/evaluator 17/17', () => {
  const input = makeM347Input();
  const snapshot = JSON.stringify(input);
  deepFreeze(input);
  const result = assembleM1FormalMeasurementBundle(input);

  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.schemaVersion, 'audit-m1-bundle-assembly/1');
  assert.equal(result.bundleSchemaVersion, M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION);
  assert.equal(JSON.stringify(input), snapshot, '装配不得修改输入');
  assert.deepEqual(result.outerMeta, makeValidOuterMeta());

  assert.deepEqual(result.bundle, expectedBundle());
  assert.equal(result.bundle.schemaVersion, 'audit-m1-measurement-bundle/1');
  assert.equal(result.bundle.generatedAt, FIXED_GENERATED_AT);
  assert.deepEqual(Object.keys(result.bundle), [
    'schemaVersion',
    'generatedAt',
    'environment',
    'evidenceLayers',
    'disclosure',
    'coldMount',
    'hudL1',
    'box',
    'vsChrome',
    'irVsOld',
    'glDraw',
    'scroll',
  ]);
  assert.equal('outerMeta' in result.bundle, false, 'outerMeta 必须由 producer 单独 --outer-meta 传入');
  assert.equal('windowValid' in result.bundle, false);
  assert.equal('exclusiveWindow' in result.bundle, false);
  assert.equal('windowValid' in result, false, '装配不得重算/输出 windowValid');

  const normalized = normalizeM1MeasurementBundle(result.bundle);
  assert.equal(normalized.ok, true, JSON.stringify(normalized.errors));

  const produced = produceM1FormalGateReport({
    outerMeta: result.outerMeta,
    bundle: result.bundle,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(produced.schema.ok, true, JSON.stringify(produced.schema.errors));
  assert.equal(validateM1ReportSchema(produced.report).ok, true);
  assert.equal(produced.verdict.formalPass, true, JSON.stringify(produced.verdict.rejectedReasons));
  assert.equal(produced.verdict.summary.totalCount, 17);
  assert.equal(produced.verdict.summary.passedCount, 17);
  assert.deepEqual(produced.report, expectedReport());
});

test('m347: adapter 结果路径（显式 goldenKind=official-golden）通过，缺 goldenKind 的 base adapter 结果拒绝', () => {
  const input = makeAdapterResultInput();
  const result = assembleM1FormalMeasurementBundle(input);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.bundle, expectedBundle());
  const produced = produceM1FormalGateReport({
    outerMeta: result.outerMeta,
    bundle: result.bundle,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(produced.verdict.formalPass, true);

  rejectWithAdapterResultMutation('adapter result 缺 goldenKind（base adapter 输出）', (inp) => {
    delete inp.visualEvidence.measurements.disclosure.golden.goldenKind;
  }, { code: 'golden-kind-missing', path: 'visualEvidence.measurements.disclosure.golden.goldenKind' });

  rejectWithAdapterResultMutation('adapter result goldenKind=dom-mirror', (inp) => {
    inp.visualEvidence.measurements.disclosure.golden.goldenKind = 'dom-mirror';
  }, { code: 'golden-kind-invalid', path: 'visualEvidence.measurements.disclosure.golden.goldenKind' });

  rejectWithAdapterResultMutation('adapter result ok=false', (inp) => {
    inp.visualEvidence.ok = false;
  }, { code: 'visual-evidence-not-ok', path: 'visualEvidence.ok' });

  rejectWithAdapterResultMutation('adapter result errors 非空但 ok=true', (inp) => {
    inp.visualEvidence.errors = [{ code: 'x', path: 'x', message: 'x' }];
  }, { code: 'visual-evidence-not-ok', path: 'visualEvidence.errors' });

  rejectWithAdapterResultMutation('adapter result schemaVersion 不符', (inp) => {
    inp.visualEvidence.schemaVersion = 'audit-m1-visual-evidence/0';
  }, { code: 'invalid-value', path: 'visualEvidence.schemaVersion' });

  rejectWithAdapterResultMutation('adapter result kind 不符', (inp) => {
    inp.visualEvidence.kind = 'other';
  }, { code: 'invalid-value', path: 'visualEvidence.kind' });

  rejectWithAdapterResultMutation('adapter result vsChrome.ink 负值篡改', (inp) => {
    inp.visualEvidence.measurements.vsChrome.ink = -0.1;
  }, { code: 'invalid-value', path: 'visualEvidence.measurements.vsChrome.ink' });

  rejectWithAdapterResultMutation('adapter result box.maxBoxDelta 字符串篡改', (inp) => {
    inp.visualEvidence.measurements.box.maxBoxDelta = '0.25';
  }, { code: 'invalid-type', path: 'visualEvidence.measurements.box.maxBoxDelta' });

  rejectWithAdapterResultMutation('adapter result box 多出未知字段篡改', (inp) => {
    inp.visualEvidence.measurements.box.extra = 1;
  }, { code: 'unexpected-field', path: 'visualEvidence.measurements.box.extra' });

  rejectWithAdapterResultMutation('adapter result vsChrome 带豁免字段 inkApplicable=false', (inp) => {
    inp.visualEvidence.measurements.vsChrome.inkApplicable = false;
  }, { code: 'forbidden-exemption-field', path: 'visualEvidence.measurements.vsChrome.inkApplicable' });

  rejectWithAdapterResultMutation('adapter result dprReadback renderScale 与 manifest viewport 不符', (inp) => {
    inp.visualEvidence.measurements.disclosure.dprReadback['2'].renderScale = 1.5;
  }, { code: 'dpr-readback-mismatch', path: 'visualEvidence.measurements.disclosure.dprReadback.2.renderScale' });

  rejectWithAdapterResultMutation('adapter result provenance 非 official-chrome', (inp) => {
    inp.visualEvidence.measurements.disclosure.golden.provenance = 'dom-mirror';
  }, { code: 'golden-provenance-invalid', path: 'visualEvidence.measurements.disclosure.golden.provenance' });
});

test('m347: mountir 容器作为测量段来源；重复来源/未知容器字段/非对象容器拒绝', () => {
  const containerInput = makeM347Input((inp) => {
    inp.mountir = {
      coldMount: inp.coldMount,
      hudL1: inp.hudL1,
      glDraw: inp.glDraw,
      scroll: inp.scroll,
    };
    delete inp.coldMount;
    delete inp.hudL1;
    delete inp.glDraw;
    delete inp.scroll;
  });
  const res = assembleM1FormalMeasurementBundle(containerInput);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.deepEqual(res.bundle, expectedBundle());

  rejectWithMutation('顶层与 mountir 容器重复提供 coldMount', (inp) => {
    inp.mountir = { coldMount: structuredClone(inp.coldMount) };
  }, { code: 'duplicate-input', path: 'mountir.coldMount' });

  rejectWithMutation('visualEvidence 与原始 arm 同时提供（重复来源）', (inp) => {
    inp.visualEvidence = { ok: true, schemaVersion: 'audit-m1-visual-evidence/1', kind: 'audit-m1-visual-evidence', measurements: {} };
  }, { code: 'duplicate-input' });

  rejectWithMutation('mountir 容器含未知字段 windowValid', (inp) => {
    inp.mountir = { coldMount: structuredClone(inp.coldMount), windowValid: false };
    delete inp.coldMount;
  }, { code: 'unexpected-field', path: 'mountir.windowValid' });

  rejectWithMutation('mountir 容器非对象', (inp) => {
    inp.mountir = [];
  }, { code: 'invalid-type', path: 'mountir' });

  rejectWithMutation('根未知字段 windowValid=false', (inp) => {
    inp.windowValid = false;
  }, { code: 'unexpected-field', path: 'windowValid' });

  rejectWithMutation('根未知字段 exclusivity', (inp) => {
    inp.exclusivity = { windowValid: false };
  }, { code: 'unexpected-field', path: 'exclusivity' });

  rejectWithMutation('根豁免字段 capabilities', (inp) => {
    inp.capabilities = { textRendering: false };
  }, { code: 'forbidden-exemption-field', path: 'capabilities' });
});

test('m347: goldenKind 强约束（原始 vsChrome 臂 / disclosure.golden / 溯源字段冲突）', () => {
  rejectWithMutation('vsChrome.goldenKind=dom-mirror', (inp) => {
    inp.vsChrome.goldenKind = 'dom-mirror';
  }, { code: 'golden-kind-invalid', path: 'vsChrome.goldenKind' });

  rejectWithMutation('vsChrome.goldenKind 缺失', (inp) => {
    delete inp.vsChrome.goldenKind;
  }, { code: 'golden-kind-missing', path: 'vsChrome.goldenKind' });

  for (const bad of ['OFFICIAL-GOLDEN', 'official-chrome', '', 'dom-mirror']) {
    rejectWithMutation(`vsChrome.goldenKind=${JSON.stringify(bad)}`, (inp) => {
      inp.vsChrome.goldenKind = bad;
    }, { code: 'golden-kind-invalid', path: 'vsChrome.goldenKind' });
  }

  rejectWithMutation('vsChrome.goldenKind 非字符串', (inp) => {
    inp.vsChrome.goldenKind = true;
  }, { code: 'invalid-type', path: 'vsChrome.goldenKind' });

  rejectWithMutation('vsChrome.goldenProvenance=dom-mirror', (inp) => {
    inp.vsChrome.goldenProvenance = 'dom-mirror';
  }, { code: 'golden-provenance-invalid', path: 'vsChrome.goldenProvenance' });

  rejectWithMutation('disclosure.golden.goldenKind=dom-mirror', (inp) => {
    inp.disclosure.golden.goldenKind = 'dom-mirror';
  }, { code: 'golden-kind-invalid', path: 'disclosure.golden.goldenKind' });

  rejectWithMutation('disclosure.golden 缺 goldenKind', (inp) => {
    delete inp.disclosure.golden.goldenKind;
  }, { code: 'golden-kind-missing', path: 'disclosure.golden.goldenKind' });

  rejectWithMutation('disclosure.golden.provenance=dom-mirror', (inp) => {
    inp.disclosure.golden.provenance = 'dom-mirror';
  }, { code: 'golden-provenance-invalid', path: 'disclosure.golden.provenance' });

  rejectWithMutation('goldenSource 在臂与 disclosure 间不一致', (inp) => {
    inp.vsChrome.goldenSource = 'corpus://official-a';
    inp.disclosure.golden.goldenSource = 'corpus://official-b';
  }, { code: 'golden-identity-conflict', path: 'disclosure.golden.goldenSource' });

  rejectWithMutation('goldenCorpusHash 在臂与 disclosure 间不一致', (inp) => {
    inp.vsChrome.goldenCorpusHash = 'aaaa';
    inp.disclosure.golden.goldenCorpusHash = 'bbbb';
  }, { code: 'golden-identity-conflict', path: 'disclosure.golden.goldenCorpusHash' });

  const sameSourceInput = makeM347Input((inp) => {
    inp.vsChrome.goldenSource = 'corpus://official-a';
    inp.vsChrome.goldenCorpusHash = 'aaaa';
    inp.disclosure.golden.goldenSource = 'corpus://official-a';
    inp.disclosure.golden.goldenCorpusHash = 'aaaa';
  });
  const sameRes = assembleM1FormalMeasurementBundle(sameSourceInput);
  assert.equal(sameRes.ok, true, JSON.stringify(sameRes.errors));
  assert.equal(sameRes.bundle.disclosure.golden.goldenSource, 'corpus://official-a');
  assert.equal(sameRes.bundle.disclosure.golden.goldenCorpusHash, 'aaaa');

  rejectWithMutation('goldenSource 非字符串', (inp) => {
    inp.vsChrome.goldenSource = 42;
  }, { code: 'invalid-type', path: 'vsChrome.goldenSource' });
});

test('m347: 必需输入/视觉臂缺失一律 fail-closed 拒绝，不产出部分输出', () => {
  const requiredRoot = [
    'outerMeta',
    'manifest',
    'environment',
    'evidenceLayers',
    'disclosure',
    'coldMount',
    'hudL1',
    'glDraw',
    'scroll',
  ];
  for (const key of requiredRoot) {
    rejectWithMutation(`缺少 ${key}`, (inp) => {
      delete inp[key];
    }, { code: 'missing-input', path: key });
  }
  for (const arm of ['box', 'vsChrome', 'irVsOld']) {
    rejectWithMutation(`缺少视觉证据臂 ${arm}`, (inp) => {
      delete inp[arm];
    }, { code: 'missing-evidence', path: arm });
  }
  rejectWithMutation('缺少视觉三臂且无 visualEvidence', (inp) => {
    delete inp.box;
    delete inp.vsChrome;
    delete inp.irVsOld;
  }, { code: 'missing-evidence' });
  rejectWithMutation('visualEvidence 缺 measurements', (inp) => {
    delete inp.box;
    delete inp.vsChrome;
    delete inp.irVsOld;
    inp.visualEvidence = {
      ok: true,
      schemaVersion: 'audit-m1-visual-evidence/1',
      kind: 'audit-m1-visual-evidence',
    };
  }, { code: 'missing-field', path: 'visualEvidence.measurements' });
});

test('m347: 各视觉臂缺失/畸形/类型错误均拒绝（box / vsChrome / irVsOld）', () => {
  const cases = [
    ['box 缺 perDpr.1.maxBoxDelta', (inp) => { delete inp.box.perDpr[1].maxBoxDelta; }, { code: 'missing-metric', path: 'box.perDpr.1.maxBoxDelta' }],
    ['box maxBoxDelta 负值', (inp) => { inp.box.perDpr[1].maxBoxDelta = -0.1; }, { code: 'invalid-metric', path: 'box.perDpr.1.maxBoxDelta' }],
    ['box maxBoxDelta NaN', (inp) => { inp.box.perDpr[1].maxBoxDelta = NaN; }, { code: 'invalid-number', path: 'box.perDpr.1.maxBoxDelta' }],
    ['box maxBoxDelta Infinity', (inp) => { inp.box.perDpr[1].maxBoxDelta = Infinity; }, { code: 'invalid-number', path: 'box.perDpr.1.maxBoxDelta' }],
    ['box maxBoxDelta 字符串', (inp) => { inp.box.perDpr[1].maxBoxDelta = '0.25'; }, { code: 'invalid-metric', path: 'box.perDpr.1.maxBoxDelta' }],
    ['box rectDiffCount 非整数', (inp) => { inp.box.perDpr[1].rectDiffCount = 1.5; }, { code: 'invalid-metric', path: 'box.perDpr.1.rectDiffCount' }],
    ['box source 公式自洽', (inp) => { inp.box.source = 'formula-self-consistency'; }, { code: 'box-source-invalid', path: 'box.source' }],
    ['box 缺 DPR2', (inp) => { delete inp.box.perDpr[2]; }, { code: 'missing-dpr', path: 'box.perDpr.2' }],
    ['box textMismatches > 0', (inp) => { inp.box.perDpr[1].textMismatches = 2; }, { code: 'text-mismatch', path: 'box.perDpr.1.textMismatches' }],
    ['box 缺 environment', (inp) => { delete inp.box.environment; }, { code: 'missing-evidence', path: 'box.environment' }],
    ['vsChrome perDpr.1.blob 非整数', (inp) => { inp.vsChrome.perDpr[1].blob = 1.5; }, { code: 'invalid-metric', path: 'vsChrome.perDpr.1.blob' }],
    ['vsChrome perDpr.1.paint 负值', (inp) => { inp.vsChrome.perDpr[1].paint = -0.001; }, { code: 'invalid-metric', path: 'vsChrome.perDpr.1.paint' }],
    ['vsChrome perDpr.2 ink NaN', (inp) => { inp.vsChrome.perDpr[2].ink = NaN; }, { code: 'invalid-number', path: 'vsChrome.perDpr.2.ink' }],
    ['vsChrome perDpr.1.textRectsCount=0', (inp) => { inp.vsChrome.perDpr[1].textRectsCount = 0; }, { code: 'ink-unmeasured', path: 'vsChrome.perDpr.1.textRectsCount' }],
    ['vsChrome perDpr.1.evaluatedInkMassBands=0', (inp) => { inp.vsChrome.perDpr[1].evaluatedInkMassBands = 0; }, { code: 'ink-unmeasured', path: 'vsChrome.perDpr.1.evaluatedInkMassBands' }],
    ['vsChrome perDpr.2 缺失', (inp) => { delete inp.vsChrome.perDpr[2]; }, { code: 'missing-dpr', path: 'vsChrome.perDpr.2' }],
    ['vsChrome 缺 goldenEnvironment', (inp) => { delete inp.vsChrome.goldenEnvironment; }, { code: 'missing-evidence', path: 'vsChrome.goldenEnvironment' }],
    ['vsChrome perDpr.1.textMismatches=1', (inp) => { inp.vsChrome.perDpr[1].textMismatches = 1; }, { code: 'text-mismatch', path: 'vsChrome.perDpr.1.textMismatches' }],
    ['irVsOld settled=false', (inp) => { inp.irVsOld.settled = false; }, { code: 'irvsold-not-settled', path: 'irVsOld.settled' }],
    ['irVsOld arm 非 old-pipeline', (inp) => { inp.irVsOld.arm = 'l1-self'; }, { code: 'irvsold-arm-invalid', path: 'irVsOld.arm' }],
    ['irVsOld deltaGt4 非整数', (inp) => { inp.irVsOld.perDpr[1].deltaGt4 = 1.5; }, { code: 'invalid-metric', path: 'irVsOld.perDpr.1.deltaGt4' }],
    ['irVsOld maxDelta 字符串', (inp) => { inp.irVsOld.perDpr[2].maxDelta = '1'; }, { code: 'invalid-metric', path: 'irVsOld.perDpr.2.maxDelta' }],
    ['irVsOld perDpr 缺失', (inp) => { delete inp.irVsOld.perDpr; }, { code: 'missing-evidence', path: 'irVsOld.perDpr' }],
    ['irVsOld 缺 environment', (inp) => { delete inp.irVsOld.environment; }, { code: 'missing-evidence', path: 'irVsOld.environment' }],
  ];
  for (const [label, mutate, expected] of cases) {
    rejectWithMutation(label, mutate, expected);
  }
});

test('m347: mountir 节 / glDraw / scroll 臂缺失、畸形、null 不完整臂全部拒绝', () => {
  const cases = [
    ['coldMount.frameMs null', (inp) => { inp.coldMount.frameMs = null; }, { code: 'invalid-type', path: 'coldMount.frameMs' }],
    ['coldMount.frameMs NaN', (inp) => { inp.coldMount.frameMs = NaN; }, { code: 'invalid-number', path: 'coldMount.frameMs' }],
    ['coldMount.frameMs 负值', (inp) => { inp.coldMount.frameMs = -1; }, { code: 'invalid-value', path: 'coldMount.frameMs' }],
    ['coldMount.frameMs.samples 空数组', (inp) => { inp.coldMount.frameMs.samples = []; }, { code: 'invalid-value', path: 'coldMount.frameMs.samples' }],
    ['coldMount.frameMs.samples 含字符串', (inp) => { inp.coldMount.frameMs.samples = [1, 'x']; }, { code: 'invalid-type', path: 'coldMount.frameMs.samples[1]' }],
    ['coldMount.frameMs.samples 含 NaN', (inp) => { inp.coldMount.frameMs.samples = [1, NaN]; }, { code: 'invalid-number', path: 'coldMount.frameMs.samples[1]' }],
    ['coldMount.frameMs 缺 max', (inp) => { delete inp.coldMount.frameMs.max; }, { code: 'missing-field', path: 'coldMount.frameMs.max' }],
    ['coldMount.rowT 负值', (inp) => { inp.coldMount.rowT = -1; }, { code: 'invalid-value', path: 'coldMount.rowT' }],
    ['coldMount.wallToSettled Infinity', (inp) => { inp.coldMount.wallToSettled = Infinity; }, { code: 'invalid-number', path: 'coldMount.wallToSettled' }],
    ['coldMount.syncMs 字符串', (inp) => { inp.coldMount.syncMs = '5.1'; }, { code: 'invalid-type', path: 'coldMount.syncMs' }],
    ['coldMount 缺 rowT', (inp) => { delete inp.coldMount.rowT; }, { code: 'missing-field', path: 'coldMount.rowT' }],
    ['hudL1.kernelStep 非整数', (inp) => { inp.hudL1.kernelStep = 0.5; }, { code: 'invalid-value', path: 'hudL1.kernelStep' }],
    ['hudL1.measureText 负值', (inp) => { inp.hudL1.measureText = -1; }, { code: 'invalid-value', path: 'hudL1.measureText' }],
    ['hudL1.slotJsMs null', (inp) => { inp.hudL1.slotJsMs = null; }, { code: 'invalid-type', path: 'hudL1.slotJsMs' }],
    ['hudL1.slotJsMs.samples 空数组', (inp) => { inp.hudL1.slotJsMs.samples = []; }, { code: 'invalid-value', path: 'hudL1.slotJsMs.samples' }],
    ['hudL1.slotJsMs.samples 缺失', (inp) => { delete inp.hudL1.slotJsMs.samples; }, { code: 'missing-field', path: 'hudL1.slotJsMs.samples' }],
    ['hudL1.slotJsMs.median 缺失', (inp) => { delete inp.hudL1.slotJsMs.median; }, { code: 'missing-field', path: 'hudL1.slotJsMs.median' }],
    ['hudL1.slotJsMs.max 负值', (inp) => { inp.hudL1.slotJsMs.max = -0.1; }, { code: 'invalid-value', path: 'hudL1.slotJsMs.max' }],
    ['glDraw 缺 battleTwoBackdrops', (inp) => { delete inp.glDraw.battleTwoBackdrops; }, { code: 'missing-field', path: 'glDraw.battleTwoBackdrops' }],
    ['glDraw battleTwoBackdrops=null（M336 原型 not-measured 不完整臂）', (inp) => { inp.glDraw.battleTwoBackdrops = null; }, { code: 'invalid-type', path: 'glDraw.battleTwoBackdrops' }],
    ['glDraw scrollPrebakedBackdrop=null', (inp) => { inp.glDraw.scrollPrebakedBackdrop = null; }, { code: 'invalid-type', path: 'glDraw.scrollPrebakedBackdrop' }],
    ['glDraw scrollLiveBackdrop=null', (inp) => { inp.glDraw.scrollLiveBackdrop = null; }, { code: 'invalid-type', path: 'glDraw.scrollLiveBackdrop' }],
    ['glDraw battleNoBackdrop 负值', (inp) => { inp.glDraw.battleNoBackdrop = -1; }, { code: 'invalid-value', path: 'glDraw.battleNoBackdrop' }],
    ['glDraw battleNoBackdrop 字符串', (inp) => { inp.glDraw.battleNoBackdrop = '12'; }, { code: 'invalid-type', path: 'glDraw.battleNoBackdrop' }],
    ['glDraw battleNoBackdrop Infinity', (inp) => { inp.glDraw.battleNoBackdrop = Infinity; }, { code: 'invalid-number', path: 'glDraw.battleNoBackdrop' }],
    ['glDraw.counting.threeExcluded=false', (inp) => { inp.glDraw.counting = { source: 'wrapped-context', method: 'uiPass', threeExcluded: false }; }, { code: 'gl-three-not-excluded', path: 'glDraw.counting.threeExcluded' }],
    ['glDraw.counting.threeExcluded 非布尔', (inp) => { inp.glDraw.counting = { source: 'wrapped-context', method: 'uiPass', threeExcluded: 'true' }; }, { code: 'invalid-type', path: 'glDraw.counting.threeExcluded' }],
    ['scroll.liveBackdrop.drawMsMean=null（M336 原型 not-measured）', (inp) => { inp.scroll.liveBackdrop.drawMsMean = null; }, { code: 'invalid-type', path: 'scroll.liveBackdrop.drawMsMean' }],
    ['scroll.prebakedBackdrop.drawMsMean=null', (inp) => { inp.scroll.prebakedBackdrop.drawMsMean = null; }, { code: 'invalid-type', path: 'scroll.prebakedBackdrop.drawMsMean' }],
    ['scroll 缺 liveBackdrop', (inp) => { delete inp.scroll.liveBackdrop; }, { code: 'missing-field', path: 'scroll.liveBackdrop' }],
    ['scroll.liveBackdrop.drawMsMean 负值', (inp) => { inp.scroll.liveBackdrop.drawMsMean = -0.1; }, { code: 'invalid-value', path: 'scroll.liveBackdrop.drawMsMean' }],
    ['scroll.prebakedBackdrop 非对象', (inp) => { inp.scroll.prebakedBackdrop = 0.8; }, { code: 'invalid-type', path: 'scroll.prebakedBackdrop' }],
    ['scroll.gpuMs=null', (inp) => { inp.scroll.gpuMs = null; }, { code: 'invalid-type', path: 'scroll.gpuMs' }],
    ['scroll.gpuMs 字符串', (inp) => { inp.scroll.gpuMs = '1.1'; }, { code: 'invalid-type', path: 'scroll.gpuMs' }],
    ['scroll.frameIntervalP95 NaN', (inp) => { inp.scroll.frameIntervalP95 = NaN; }, { code: 'invalid-number', path: 'scroll.frameIntervalP95' }],
    ['scroll 缺 frameIntervalP95', (inp) => { delete inp.scroll.frameIntervalP95; }, { code: 'missing-field', path: 'scroll.frameIntervalP95' }],
    ['coldMount 带豁免字段 textMode', (inp) => { inp.coldMount.textMode = 'disabled'; }, { code: 'forbidden-exemption-field', path: 'coldMount.textMode' }],
  ];
  for (const [label, mutate, expected] of cases) {
    rejectWithMutation(label, mutate, expected);
  }
});

test('m347: 伴生 environment / evidenceLayers / disclosure 畸形与类型错误全部拒绝', () => {
  const cases = [
    ['environment 缺 chrome', (inp) => { delete inp.environment.chrome; }, { code: 'missing-field', path: 'environment.chrome' }],
    ['environment.chrome.version 空串', (inp) => { inp.environment.chrome.version = ''; }, { code: 'invalid-type', path: 'environment.chrome.version' }],
    ['environment 缺 gpu', (inp) => { delete inp.environment.gpu; }, { code: 'missing-field', path: 'environment.gpu' }],
    ['environment.gpu 无 renderer 指纹', (inp) => { inp.environment.gpu = { vendor: 'x' }; }, { code: 'missing-field', path: 'environment.gpu' }],
    ['environment.viewport.width=0', (inp) => { inp.environment.viewport.width = 0; }, { code: 'invalid-value', path: 'environment.viewport.width' }],
    ['environment 缺 viewport', (inp) => { delete inp.environment.viewport; }, { code: 'missing-field', path: 'environment.viewport' }],
    ['environment.dprs 缺 DPR2', (inp) => { inp.environment.dprs = [1]; }, { code: 'invalid-value', path: 'environment.dprs' }],
    ['environment.dprs 含字符串', (inp) => { inp.environment.dprs = [1, 2, '3']; }, { code: 'invalid-type', path: 'environment.dprs[2]' }],
    ['environment.dprs 缺失', (inp) => { delete inp.environment.dprs; }, { code: 'missing-field', path: 'environment.dprs' }],
    ['evidenceLayers.measured 空数组', (inp) => { inp.evidenceLayers.measured = []; }, { code: 'invalid-value', path: 'evidenceLayers.measured' }],
    ['evidenceLayers 缺 measured', (inp) => { delete inp.evidenceLayers.measured; }, { code: 'missing-field', path: 'evidenceLayers.measured' }],
    ['evidenceLayers.unverified 非数组', (inp) => { inp.evidenceLayers.unverified = 'x'; }, { code: 'invalid-type', path: 'evidenceLayers.unverified' }],
    ['evidenceLayers.measured 含非字符串', (inp) => { inp.evidenceLayers.measured = [123]; }, { code: 'invalid-type', path: 'evidenceLayers.measured[0]' }],
    ['evidenceLayers 缺 estimatedOrInference', (inp) => { delete inp.evidenceLayers.estimatedOrInference; }, { code: 'missing-field', path: 'evidenceLayers.estimatedOrInference' }],
    ['disclosure 缺 tierCounts', (inp) => { delete inp.disclosure.tierCounts; }, { code: 'missing-field', path: 'disclosure.tierCounts' }],
    ['disclosure.tierCounts 缺 slotPatch', (inp) => { delete inp.disclosure.tierCounts.slotPatch; }, { code: 'missing-field', path: 'disclosure.tierCounts.slotPatch' }],
    ['disclosure.tierCounts 负值', (inp) => { inp.disclosure.tierCounts.pinnedL3 = -1; }, { code: 'invalid-value', path: 'disclosure.tierCounts.pinnedL3' }],
    ['disclosure.tierCounts 非整数', (inp) => { inp.disclosure.tierCounts.componentLocal = 1.5; }, { code: 'invalid-value', path: 'disclosure.tierCounts.componentLocal' }],
    ['disclosure.dprReadback 缺 2', (inp) => { delete inp.disclosure.dprReadback['2']; }, { code: 'missing-field', path: 'disclosure.dprReadback.2' }],
    ['disclosure.dprReadback.1.devicePixelRatio 不匹配', (inp) => { inp.disclosure.dprReadback['1'].devicePixelRatio = 2; }, { code: 'invalid-value', path: 'disclosure.dprReadback.1.devicePixelRatio' }],
    ['disclosure.dprReadback.1.renderScale 降倍率', (inp) => { inp.disclosure.dprReadback['1'].renderScale = 0.5; }, { code: 'dpr-readback-mismatch', path: 'disclosure.dprReadback.1.renderScale' }],
    ['disclosure.dprReadback.2.renderScale 放大', (inp) => { inp.disclosure.dprReadback['2'].renderScale = 4; }, { code: 'dpr-readback-mismatch', path: 'disclosure.dprReadback.2.renderScale' }],
    ['disclosure.dprReadback.2.renderScale=0', (inp) => { inp.disclosure.dprReadback['2'].renderScale = 0; }, { code: 'invalid-value', path: 'disclosure.dprReadback.2.renderScale' }],
    ['disclosure 缺 golden', (inp) => { delete inp.disclosure.golden; }, { code: 'missing-field', path: 'disclosure.golden' }],
    ['disclosure.golden.provenance 缺失', (inp) => { delete inp.disclosure.golden.provenance; }, { code: 'missing-field', path: 'disclosure.golden.provenance' }],
    ['disclosure 缺 glCounting', (inp) => { delete inp.disclosure.glCounting; }, { code: 'missing-field', path: 'disclosure.glCounting' }],
    ['disclosure.glCounting.threeExcluded=false', (inp) => { inp.disclosure.glCounting.threeExcluded = false; }, { code: 'gl-three-not-excluded', path: 'disclosure.glCounting.threeExcluded' }],
    ['disclosure.glCounting.threeExcluded 缺失', (inp) => { delete inp.disclosure.glCounting.threeExcluded; }, { code: 'missing-field', path: 'disclosure.glCounting.threeExcluded' }],
    ['disclosure.glCounting.threeExcluded 字符串', (inp) => { inp.disclosure.glCounting.threeExcluded = 'true'; }, { code: 'invalid-type', path: 'disclosure.glCounting.threeExcluded' }],
    ['disclosure.glCounting.source 空串', (inp) => { inp.disclosure.glCounting.source = ''; }, { code: 'invalid-type', path: 'disclosure.glCounting.source' }],
    ['disclosure.glCounting 缺 method', (inp) => { delete inp.disclosure.glCounting.method; }, { code: 'missing-field', path: 'disclosure.glCounting.method' }],
    ['disclosure 带豁免字段 textMode', (inp) => { inp.disclosure.textMode = 'disabled'; }, { code: 'forbidden-exemption-field', path: 'disclosure.textMode' }],
  ];
  for (const [label, mutate, expected] of cases) {
    rejectWithMutation(label, mutate, expected);
  }
});

test('m347: manifest 正式环境约束（非 win32/非 Chrome159/非 AMD D3D11/缺字体或视口拒绝）', () => {
  rejectWithMutation('manifest 非对象', (inp) => { inp.manifest = 'manifest'; }, { code: 'invalid-type', path: 'manifest' });
  rejectWithMutation('manifest chrome.version 非 159', (inp) => { inp.manifest.chrome.version = '140.0.7339.16'; }, { code: 'env-mismatch', path: 'manifest.chrome.version' });
  rejectWithMutation('manifest os.platform=linux', (inp) => { inp.manifest.os.platform = 'linux'; }, { code: 'env-mismatch', path: 'manifest.os.platform' });
  rejectWithMutation('manifest GPU SwiftShader', (inp) => {
    inp.manifest.gpu.unmaskedRenderer = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';
  }, { code: 'env-mismatch', path: 'manifest.gpu' });
  rejectWithMutation('manifest 缺字体指纹', (inp) => { delete inp.manifest.fonts; }, { code: 'missing-field', path: 'manifest.fonts' });
  rejectWithMutation('manifest 缺 viewport', (inp) => { delete inp.manifest.viewport; }, { code: 'missing-field', path: 'manifest.viewport' });
  rejectWithMutation('manifest 为 Linux 参照环境', (inp) => { inp.manifest = makeLinuxReferenceEnvManifest(); }, { code: 'env-mismatch' });
  rejectWithMutation('manifest chrome.version 极值 NaN', (inp) => { inp.manifest.chrome.version = NaN; }, { code: 'invalid-number', path: 'manifest.chrome.version' });
  rejectWithMutation('manifest dprs 缺 2', (inp) => { inp.manifest.dprs = [1]; }, { code: 'invalid-value', path: 'manifest.dprs' });
});

test('m347: 跨臂环境指纹不一致一律拒绝（chrome / gpu / os / viewport / dprs / 伴生 environment）', () => {
  rejectWithMutation('box.environment.chrome.version 不同', (inp) => {
    inp.box.environment.chrome.version = '159.0.8154.999';
  }, { code: 'env-fingerprint-mismatch', path: 'box.environment.chrome.version' });

  rejectWithMutation('vsChrome.goldenEnvironment GPU 不同（SwiftShader）', (inp) => {
    inp.vsChrome.goldenEnvironment.gpu.unmaskedRenderer = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';
  }, { code: 'env-fingerprint-mismatch', path: 'vsChrome.goldenEnvironment.gpu' });

  rejectWithMutation('irVsOld.environment.os.platform=linux', (inp) => {
    inp.irVsOld.environment.os.platform = 'linux';
  }, { code: 'env-fingerprint-mismatch', path: 'irVsOld.environment.os.platform' });

  rejectWithMutation('box.environment.viewport 不同', (inp) => {
    inp.box.environment.viewport.width = 800;
  }, { code: 'env-fingerprint-mismatch', path: 'box.environment.viewport.width' });

  rejectWithMutation('irVsOld.environment.dprs 不同', (inp) => {
    inp.irVsOld.environment.dprs = [1];
  }, { code: 'env-fingerprint-mismatch', path: 'irVsOld.environment.dprs' });

  rejectWithMutation('vsChrome.goldenEnvironment 缺 gpu', (inp) => {
    delete inp.vsChrome.goldenEnvironment.gpu;
  }, { code: 'missing-field', path: 'vsChrome.goldenEnvironment.gpu' });

  rejectWithMutation('伴生 environment.chrome.version 不同', (inp) => {
    inp.environment.chrome.version = '159.0.8154.999';
  }, { code: 'env-fingerprint-mismatch', path: 'environment.chrome.version' });

  rejectWithMutation('伴生 environment.gpu 不同', (inp) => {
    inp.environment.gpu.unmaskedRenderer = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';
  }, { code: 'env-fingerprint-mismatch', path: 'environment.gpu' });

  rejectWithMutation('伴生 environment.viewport.width 不同', (inp) => {
    inp.environment.viewport.width = 800;
  }, { code: 'env-fingerprint-mismatch', path: 'environment.viewport.width' });

  rejectWithMutation('伴生 environment.platform=linux', (inp) => {
    inp.environment.platform = 'linux';
  }, { code: 'env-fingerprint-mismatch', path: 'environment.platform' });

  rejectWithMutation('伴生 environment.os.platform=linux', (inp) => {
    inp.environment.os = { platform: 'linux' };
  }, { code: 'env-fingerprint-mismatch', path: 'environment.os.platform' });

  rejectWithMutation('伴生 environment.dprs 与 manifest 不同', (inp) => {
    inp.environment.dprs = [1, 2, 3];
  }, { code: 'env-fingerprint-mismatch', path: 'environment.dprs' });

  rejectWithMutation('伴生 environment 为 Linux 参照环境', (inp) => {
    inp.environment = makeLinuxReferenceEnvManifest();
  }, { code: 'env-fingerprint-mismatch' });

  rejectWithAdapterResultMutation('adapter 结果路径伴生 environment 跨环境', (inp) => {
    inp.environment.chrome.version = '159.0.8154.999';
  }, { code: 'env-fingerprint-mismatch', path: 'environment.chrome.version' });

  rejectWithAdapterResultMutation('adapter 结果路径 disclosure dprReadback 与 adapter 不一致', (inp) => {
    inp.disclosure.dprReadback['2'].renderScale = 1.5;
  }, { code: 'dpr-readback-mismatch', path: 'disclosure.dprReadback.2.renderScale' });
});

test('m347: outerMeta 消费/透传与自报冲突（不重算 windowValid，只校验自报冲突）', () => {
  const archived = JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/baseline/outerMeta-attempt-5.json`, 'utf8'));
  const archivedInput = makeM347Input((inp) => {
    inp.outerMeta = structuredClone(archived);
  });
  const archivedRes = assembleM1FormalMeasurementBundle(archivedInput);
  assert.equal(archivedRes.ok, true, JSON.stringify(archivedRes.errors));
  assert.deepEqual(archivedRes.outerMeta, archived);
  assert.deepEqual(archivedRes.warnings, []);
  const archivedProduced = produceM1FormalGateReport({
    outerMeta: archivedRes.outerMeta,
    bundle: archivedRes.bundle,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(archivedProduced.ok, true, JSON.stringify(archivedProduced.errors));
  assert.equal(archivedProduced.verdict.formalPass, true);

  const attempt1 = JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/baseline/outerMeta-attempt-1.json`, 'utf8'));
  const attempt1Res = expectReject(makeM347Input((inp) => {
    inp.outerMeta = structuredClone(attempt1);
  }), undefined, 'archived attempt-1 脏窗');
  assert.ok(
    hasError(attempt1Res, 'outer-meta-window-declaration-conflict', 'outerMeta.windowValid')
      || hasError(attempt1Res, 'outer-meta-failed-checks-conflict', 'outerMeta.windowValidFailedChecks'),
    JSON.stringify(attempt1Res.errors),
  );

  rejectWithMutation('outerMeta 自报 windowValid=true 但 postWindow 探针超限', (inp) => {
    inp.outerMeta.windowValid = true;
    inp.outerMeta.probes.postWindow = { pass: true, ratioValues: [1.4] };
  }, { code: 'outer-meta-self-report-conflict', path: 'outerMeta.windowValid' });

  rejectWithMutation('outerMeta 自报 probesPass=true 但 postWindow 探针超限', (inp) => {
    inp.outerMeta.probes.postWindow = { pass: true, ratioValues: [1.4] };
  }, { code: 'outer-meta-self-report-conflict', path: 'outerMeta.probesPass' });

  rejectWithMutation('outerMeta 自报 allLoadsOk=true 但 maxLoadPctObserved=70', (inp) => {
    inp.outerMeta.maxLoadPctObserved = 70;
  }, { code: 'outer-meta-self-report-conflict', path: 'outerMeta.allLoadsOk' });

  rejectWithMutation('outerMeta.windowValid=false 自报非正式', (inp) => {
    inp.outerMeta.windowValid = false;
  }, { code: 'outer-meta-window-declaration-conflict', path: 'outerMeta.windowValid' });

  rejectWithMutation('outerMeta.exclusiveWindow=false 自报非独占', (inp) => {
    inp.outerMeta.exclusiveWindow = false;
  }, { code: 'outer-meta-window-declaration-conflict', path: 'outerMeta.exclusiveWindow' });

  rejectWithMutation('outerMeta.windowValid 非布尔', (inp) => {
    inp.outerMeta.windowValid = 'true';
  }, { code: 'invalid-type', path: 'outerMeta.windowValid' });

  rejectWithMutation('outerMeta.windowValidChecks 含 false', (inp) => {
    inp.outerMeta.windowValidChecks = { probesPass: false };
  }, { code: 'outer-meta-failed-checks-conflict', path: 'outerMeta.windowValidChecks.probesPass' });

  rejectWithMutation('outerMeta.windowValidChecks 自报 true 与复核失败矛盾', (inp) => {
    inp.outerMeta.probes.postWindow = { pass: true, ratioValues: [1.4] };
    inp.outerMeta.windowValidChecks = { postWindowProbeWithin25Pct: true };
  }, { code: 'outer-meta-self-report-conflict', path: 'outerMeta.windowValidChecks.postWindowProbeWithin25Pct' });

  rejectWithMutation('outerMeta.windowValidFailedChecks 非空', (inp) => {
    inp.outerMeta.windowValidFailedChecks = ['probesPass'];
  }, { code: 'outer-meta-failed-checks-conflict', path: 'outerMeta.windowValidFailedChecks' });

  rejectWithMutation('outerMeta.windowValidFailedChecks 空数组但复核检出失败', (inp) => {
    inp.outerMeta.probes.postWindow = { pass: true, ratioValues: [1.4] };
    inp.outerMeta.windowValidFailedChecks = [];
  }, { code: 'outer-meta-self-report-conflict', path: 'outerMeta.windowValidFailedChecks' });

  rejectWithMutation('outerMeta.fatalError 非空', (inp) => {
    inp.outerMeta.fatalError = 'boom';
  }, { code: 'outer-meta-fatal-error', path: 'outerMeta.fatalError' });

  rejectWithMutation('outerMeta 缺 preLockProbeRequired', (inp) => {
    delete inp.outerMeta.preLockProbeRequired;
  }, { code: 'missing-field', path: 'outerMeta.preLockProbeRequired' });

  rejectWithMutation('outerMeta 缺 probes（probesPass 自报 true 与复核冲突）', (inp) => {
    delete inp.outerMeta.probes;
  }, { code: 'outer-meta-self-report-conflict', path: 'outerMeta.probesPass' });

  rejectWithMutation('outerMeta 缺 probes 且 probesPass=false（schema 拒绝缺字段）', (inp) => {
    delete inp.outerMeta.probes;
    inp.outerMeta.probesPass = false;
  }, { code: 'missing-field', path: 'outerMeta.probes' });

  rejectWithMutation('outerMeta 非对象 null', (inp) => {
    inp.outerMeta = null;
  }, { code: 'invalid-type', path: 'outerMeta' });

  rejectWithMutation('outerMeta 为数组', (inp) => {
    inp.outerMeta = [];
  }, { code: 'invalid-type', path: 'outerMeta' });

  // 一致但脏的 outerMeta：自报无冲突 => 只透传并告警，不重算 windowValid；由 producer 裁决拒绝
  const consistentDirtyInput = makeM347Input((inp) => {
    inp.outerMeta.maxLoadPctObserved = 70;
    inp.outerMeta.allLoadsOk = false;
  });
  const consistentDirty = assembleM1FormalMeasurementBundle(consistentDirtyInput);
  assert.equal(consistentDirty.ok, true, JSON.stringify(consistentDirty.errors));
  assert.ok(consistentDirty.bundle);
  assert.equal(consistentDirty.warnings.length, 1);
  assert.match(consistentDirty.warnings[0], /windowValid=false/);
  assert.equal('windowValid' in consistentDirty.bundle, false);
  const dirtyProduced = produceM1FormalGateReport({
    outerMeta: consistentDirty.outerMeta,
    bundle: consistentDirty.bundle,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(dirtyProduced.ok, false);
  assert.ok(dirtyProduced.errors.some((e) => e.code === 'outer-meta-window-invalid'), JSON.stringify(dirtyProduced.errors));
});

test('m347: snake_case 别名在根/臂/节/伴生/outerMeta 全部拒绝（即使 canonical 同时存在）', () => {
  const cases = [
    ['根 cold_mount', (inp) => { inp.cold_mount = structuredClone(inp.coldMount); }, 'cold_mount'],
    ['根 outer_meta', (inp) => { inp.outer_meta = structuredClone(inp.outerMeta); }, 'outer_meta'],
    ['根 generated_at', (inp) => { inp.generated_at = FIXED_GENERATED_AT; }, 'generated_at'],
    ['根 visual_evidence', (inp) => { inp.visual_evidence = {}; }, 'visual_evidence'],
    ['根 evidence_layers', (inp) => { inp.evidence_layers = structuredClone(inp.evidenceLayers); }, 'evidence_layers'],
    ['根 vs_chrome', (inp) => { inp.vs_chrome = structuredClone(inp.vsChrome); }, 'vs_chrome'],
    ['根 gl_draw', (inp) => { inp.gl_draw = structuredClone(inp.glDraw); }, 'gl_draw'],
    ['mountir.cold_mount', (inp) => {
      inp.mountir = { cold_mount: structuredClone(inp.coldMount) };
    }, 'mountir.cold_mount'],
    ['box.per_dpr', (inp) => { inp.box.per_dpr = structuredClone(inp.box.perDpr); }, 'box.per_dpr'],
    ['box.perDpr.1.max_box_delta', (inp) => { inp.box.perDpr[1].max_box_delta = 0.25; }, 'box.perDpr.1.max_box_delta'],
    ['vsChrome.golden_kind', (inp) => {
      inp.vsChrome.golden_kind = inp.vsChrome.goldenKind;
      delete inp.vsChrome.goldenKind;
    }, 'vsChrome.golden_kind'],
    ['vsChrome.perDpr.1.ink_mass', (inp) => { inp.vsChrome.perDpr[1].ink_mass = 0.05; }, 'vsChrome.perDpr.1.ink_mass'],
    ['irVsOld.perDpr.1.delta_gt4', (inp) => { inp.irVsOld.perDpr[1].delta_gt4 = 0; }, 'irVsOld.perDpr.1.delta_gt4'],
    ['coldMount.frame_ms', (inp) => {
      inp.coldMount.frame_ms = inp.coldMount.frameMs;
      delete inp.coldMount.frameMs;
    }, 'coldMount.frame_ms'],
    ['coldMount.row_t', (inp) => { inp.coldMount.row_t = 23.4; }, 'coldMount.row_t'],
    ['hudL1.kernel_step', (inp) => { inp.hudL1.kernel_step = 0; }, 'hudL1.kernel_step'],
    ['hudL1.slot_js_ms', (inp) => { inp.hudL1.slot_js_ms = structuredClone(inp.hudL1.slotJsMs); }, 'hudL1.slot_js_ms'],
    ['glDraw.battle_no_backdrop', (inp) => { inp.glDraw.battle_no_backdrop = 12; }, 'glDraw.battle_no_backdrop'],
    ['scroll.prebaked_backdrop', (inp) => { inp.scroll.prebaked_backdrop = structuredClone(inp.scroll.prebakedBackdrop); }, 'scroll.prebaked_backdrop'],
    ['scroll.liveBackdrop.draw_ms_mean', (inp) => { inp.scroll.liveBackdrop.draw_ms_mean = 1.4; }, 'scroll.liveBackdrop.draw_ms_mean'],
    ['scroll.gpu_ms', (inp) => { inp.scroll.gpu_ms = 1.1; }, 'scroll.gpu_ms'],
    ['disclosure.tier_counts', (inp) => {
      inp.disclosure.tier_counts = structuredClone(inp.disclosure.tierCounts);
    }, 'disclosure.tier_counts'],
    ['disclosure.dpr_readback.1.render_scale', (inp) => { inp.disclosure.dprReadback['1'].render_scale = 1; }, 'disclosure.dprReadback.1.render_scale'],
    ['disclosure.golden.golden_kind', (inp) => { inp.disclosure.golden.golden_kind = 'official-golden'; }, 'disclosure.golden.golden_kind'],
    ['disclosure.glCounting.three_excluded', (inp) => { inp.disclosure.glCounting.three_excluded = true; }, 'disclosure.glCounting.three_excluded'],
    ['environment.gpu.unmasked_renderer', (inp) => { inp.environment.gpu.unmasked_renderer = 'x'; }, 'environment.gpu.unmasked_renderer'],
    ['evidenceLayers.estimated_or_inference', (inp) => { inp.evidenceLayers.estimated_or_inference = []; }, 'evidenceLayers.estimated_or_inference'],
    ['outerMeta.window_valid', (inp) => { inp.outerMeta.window_valid = true; }, 'outerMeta.window_valid'],
    ['outerMeta.probes.pre_window', (inp) => { inp.outerMeta.probes.pre_window = structuredClone(inp.outerMeta.probes.preWindow); }, 'outerMeta.probes.pre_window'],
    ['outerMeta.probes.preWindow.ratio_values', (inp) => { inp.outerMeta.probes.preWindow.ratio_values = [1]; }, 'outerMeta.probes.preWindow.ratio_values'],
  ];
  for (const [label, mutate, aliasPath] of cases) {
    rejectWithMutation(label, mutate, { code: 'snake-case-alias', path: aliasPath });
  }
  rejectWithAdapterResultMutation('adapter result measurements.vsChrome.ink_mass', (inp) => {
    inp.visualEvidence.measurements.vsChrome.ink_mass = 0.1;
  }, { code: 'snake-case-alias', path: 'visualEvidence.measurements.vsChrome.ink_mass' });
});

test('m347: 原型继承 / Object.create(null) / 类实例 / 抛错 getter / 循环 / 危险键 / 稀疏数组 / 非 JSON 值全部拒绝', () => {
  const base = makeM347Input();
  expectReject(Object.create(base), { code: 'non-plain-object', path: '$' }, '根对象原型继承');
  expectReject(Object.assign(Object.create(null), base), { code: 'non-plain-object', path: '$' }, '根 Object.create(null)');

  class InputClass { constructor() { Object.assign(this, makeM347Input()); } }
  expectReject(new InputClass(), { code: 'non-plain-object', path: '$' }, '根类实例');

  for (const bad of [null, [], 'x', 42, new Date(), () => {}]) {
    let res;
    assert.doesNotThrow(() => { res = assembleM1FormalMeasurementBundle(bad); });
    assert.equal(res.ok, false);
    assert.ok(res.errors.length > 0);
  }
  let undefRes;
  assert.doesNotThrow(() => { undefRes = assembleM1FormalMeasurementBundle(undefined); });
  assert.equal(undefRes.ok, false);
  assert.ok(hasError(undefRes, 'missing-input'));

  rejectWithMutation('嵌套 coldMount 原型继承', (inp) => {
    inp.coldMount = Object.create(inp.coldMount);
  }, { code: 'non-plain-object', path: 'coldMount' });

  rejectWithMutation('嵌套 coldMount Object.create(null)', (inp) => {
    const plainNull = Object.create(null);
    for (const key of Object.keys(inp.coldMount)) plainNull[key] = inp.coldMount[key];
    inp.coldMount = plainNull;
  }, { code: 'non-plain-object', path: 'coldMount' });

  rejectWithMutation('嵌套 environment Object.create(null)', (inp) => {
    const plainNull = Object.create(null);
    for (const key of Object.keys(inp.environment)) plainNull[key] = inp.environment[key];
    inp.environment = plainNull;
  }, { code: 'non-plain-object', path: 'environment' });

  rejectWithMutation('嵌套 box.perDpr.1 原型继承', (inp) => {
    inp.box.perDpr[1] = Object.create(inp.box.perDpr[1]);
  }, { code: 'non-plain-object', path: 'box.perDpr.1' });

  rejectWithMutation('嵌套 outerMeta Object.create(null)', (inp) => {
    const plainNull = Object.create(null);
    for (const key of Object.keys(inp.outerMeta)) plainNull[key] = inp.outerMeta[key];
    inp.outerMeta = plainNull;
  }, { code: 'non-plain-object', path: 'outerMeta' });

  rejectWithMutation('抛错 getter (coldMount.rowT)', (inp) => {
    Object.defineProperty(inp.coldMount, 'rowT', {
      enumerable: true,
      configurable: true,
      get() { throw new Error('boom'); },
    });
  }, { code: 'unreadable-field', path: 'coldMount.rowT' });

  rejectWithMutation('抛错 getter (根 disclosure)', (inp) => {
    Object.defineProperty(inp, 'disclosure', {
      enumerable: true,
      configurable: true,
      get() { throw new Error('boom'); },
    });
  }, { code: 'unreadable-field', path: 'disclosure' });

  rejectWithMutation('抛错 getter (outerMeta.probesPass)', (inp) => {
    Object.defineProperty(inp.outerMeta, 'probesPass', {
      enumerable: true,
      configurable: true,
      get() { throw new Error('boom'); },
    });
  }, { code: 'unreadable-field', path: 'outerMeta.probesPass' });

  rejectWithMutation('循环引用', (inp) => {
    inp.coldMount.self = inp.coldMount;
  }, { code: 'cyclic-input', path: 'coldMount.self' });

  rejectWithMutation('__proto__ 自有键', (inp) => {
    Object.defineProperty(inp, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }, { code: 'forbidden-key', path: '__proto__' });

  rejectWithMutation('嵌套 constructor 键', (inp) => {
    Object.defineProperty(inp.box, 'constructor', {
      value: 1,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }, { code: 'forbidden-key', path: 'box.constructor' });

  rejectWithMutation('嵌套 prototype 键', (inp) => {
    Object.defineProperty(inp.glDraw, 'prototype', {
      value: 1,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }, { code: 'forbidden-key', path: 'glDraw.prototype' });

  rejectWithMutation('own undefined 值', (inp) => {
    inp.coldMount.rowT = undefined;
  }, { code: 'invalid-type', path: 'coldMount.rowT' });

  rejectWithMutation('函数值', (inp) => {
    inp.scroll.gpuMs = () => 1;
  }, { code: 'invalid-type', path: 'scroll.gpuMs' });

  rejectWithMutation('BigInt 值', (inp) => {
    inp.scroll.gpuMs = 1n;
  }, { code: 'invalid-type', path: 'scroll.gpuMs' });

  rejectWithMutation('symbol 键', (inp) => {
    inp.coldMount[Symbol('tag')] = 'x';
  }, { code: 'unexpected-symbol-key', path: 'coldMount' });

  rejectWithMutation('稀疏数组（samples 空洞）', (inp) => {
    // eslint-disable-next-line no-sparse-arrays
    inp.coldMount.frameMs.samples = [1, , 2];
  }, { code: 'invalid-type', path: 'coldMount.frameMs.samples[1]' });

  rejectWithMutation('数组额外属性', (inp) => {
    const samples = [1, 2];
    samples.extra = 'x';
    inp.coldMount.frameMs.samples = samples;
  }, { code: 'unexpected-field', path: 'coldMount.frameMs.samples.extra' });

  // 非抛错 getter 仍按值读取（不是拒绝条件，但不得因原型/访问器泄漏而改变语义）
  const getterInput = makeM347Input((inp) => {
    Object.defineProperty(inp.coldMount, 'rowT', {
      enumerable: true,
      configurable: true,
      get() { return 23.4; },
    });
  });
  const getterRes = assembleM1FormalMeasurementBundle(getterInput);
  assert.equal(getterRes.ok, true, JSON.stringify(getterRes.errors));
  assert.equal(getterRes.bundle.coldMount.rowT, 23.4);
});

test('m347: 输出为深冻结独立副本；输入不被变异；拒绝结果同样冻结', () => {
  const input = makeM347Input();
  const snapshot = JSON.stringify(input);
  const result = assembleM1FormalMeasurementBundle(input);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(JSON.stringify(input), snapshot);

  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.bundle));
  assert.ok(Object.isFrozen(result.bundle.environment));
  assert.ok(Object.isFrozen(result.bundle.environment.gpu));
  assert.ok(Object.isFrozen(result.bundle.evidenceLayers));
  assert.ok(Object.isFrozen(result.bundle.evidenceLayers.measured));
  assert.ok(Object.isFrozen(result.bundle.disclosure));
  assert.ok(Object.isFrozen(result.bundle.disclosure.tierCounts));
  assert.ok(Object.isFrozen(result.bundle.disclosure.dprReadback));
  assert.ok(Object.isFrozen(result.bundle.disclosure.dprReadback['1']));
  assert.ok(Object.isFrozen(result.bundle.disclosure.golden));
  assert.ok(Object.isFrozen(result.bundle.disclosure.glCounting));
  assert.ok(Object.isFrozen(result.bundle.coldMount));
  assert.ok(Object.isFrozen(result.bundle.coldMount.frameMs));
  assert.ok(Object.isFrozen(result.bundle.coldMount.frameMs.samples));
  assert.ok(Object.isFrozen(result.bundle.hudL1));
  assert.ok(Object.isFrozen(result.bundle.hudL1.slotJsMs));
  assert.ok(Object.isFrozen(result.bundle.hudL1.slotJsMs.samples));
  assert.ok(Object.isFrozen(result.bundle.box));
  assert.ok(Object.isFrozen(result.bundle.vsChrome));
  assert.ok(Object.isFrozen(result.bundle.irVsOld));
  assert.ok(Object.isFrozen(result.bundle.glDraw));
  assert.ok(Object.isFrozen(result.bundle.scroll));
  assert.ok(Object.isFrozen(result.bundle.scroll.liveBackdrop));
  assert.ok(Object.isFrozen(result.outerMeta));
  assert.ok(Object.isFrozen(result.outerMeta.probes));
  assert.ok(Object.isFrozen(result.outerMeta.probes.preWindow));
  assert.ok(Object.isFrozen(result.outerMeta.probes.preWindow.ratioValues));
  assert.ok(Object.isFrozen(result.errors));
  assert.ok(Object.isFrozen(result.warnings));

  assert.throws(() => { result.bundle.box.maxBoxDelta = 99; }, TypeError);
  assert.throws(() => { result.bundle.coldMount.frameMs.samples.push(1); }, TypeError);
  assert.throws(() => { result.outerMeta.drainTimedOut = true; }, TypeError);
  assert.throws(() => { result.bundle.disclosure.golden.goldenKind = 'dom-mirror'; }, TypeError);

  assert.notEqual(result.bundle.environment, input.environment);
  assert.notEqual(result.bundle.evidenceLayers, input.evidenceLayers);
  assert.notEqual(result.bundle.disclosure, input.disclosure);
  assert.notEqual(result.bundle.coldMount, input.coldMount);
  assert.notEqual(result.bundle.coldMount.frameMs.samples, input.coldMount.frameMs.samples);
  assert.notEqual(result.bundle.box, input.box);
  assert.notEqual(result.bundle.glDraw, input.glDraw);
  assert.notEqual(result.outerMeta, input.outerMeta);
  assert.notEqual(result.outerMeta.probes, input.outerMeta.probes);

  input.box.perDpr[1].maxBoxDelta = 9;
  input.coldMount.rowT = 99;
  input.environment.gpu.unmaskedRenderer = 'changed';
  input.outerMeta.probes.preWindow.pass = false;
  input.disclosure.golden.goldenKind = 'dom-mirror';
  assert.deepEqual(result.bundle, expectedBundle());
  assert.deepEqual(result.outerMeta, makeValidOuterMeta());

  const adapterInput = makeAdapterResultInput();
  const adapterResult = assembleM1FormalMeasurementBundle(adapterInput);
  assert.equal(adapterResult.ok, true, JSON.stringify(adapterResult.errors));
  adapterInput.visualEvidence.measurements.vsChrome.ink = 99;
  adapterInput.visualEvidence.measurements.disclosure.golden.goldenKind = 'dom-mirror';
  assert.equal(adapterResult.bundle.vsChrome.ink, 0.1);
  assert.equal(adapterResult.bundle.disclosure.golden.goldenKind, 'official-golden');

  const failResult = assembleM1FormalMeasurementBundle(makeM347Input((inp) => {
    inp.vsChrome.goldenKind = 'dom-mirror';
  }));
  assert.equal(failResult.ok, false);
  assert.equal(failResult.bundle, null);
  assert.equal(failResult.outerMeta, null);
  assert.ok(Object.isFrozen(failResult));
  assert.ok(Object.isFrozen(failResult.errors));
  assert.ok(Object.isFrozen(failResult.warnings));
  assert.ok(failResult.errors.every((e) => typeof e.code === 'string' && typeof e.path === 'string' && typeof e.message === 'string'));
});

test('m347: 每个臂/伴生对象都拒绝原型继承、Object.create(null)、抛错 getter 与 NaN/Infinity', () => {
  const objectKeys = [
    'manifest',
    'box',
    'vsChrome',
    'irVsOld',
    'coldMount',
    'hudL1',
    'glDraw',
    'scroll',
    'environment',
    'evidenceLayers',
    'disclosure',
    'outerMeta',
  ];
  for (const key of objectKeys) {
    rejectWithMutation(`${key} 原型继承`, (inp) => {
      inp[key] = Object.create(inp[key]);
    }, { code: 'non-plain-object', path: key });

    rejectWithMutation(`${key} Object.create(null)`, (inp) => {
      const nullProto = Object.create(null);
      for (const k of Object.keys(inp[key])) nullProto[k] = inp[key][k];
      inp[key] = nullProto;
    }, { code: 'non-plain-object', path: key });
  }

  const getterCases = [
    ['manifest', 'chrome', 'manifest.chrome'],
    ['box', 'source', 'box.source'],
    ['vsChrome', 'goldenKind', 'vsChrome.goldenKind'],
    ['irVsOld', 'settled', 'irVsOld.settled'],
    ['coldMount', 'rowT', 'coldMount.rowT'],
    ['hudL1', 'kernelStep', 'hudL1.kernelStep'],
    ['glDraw', 'battleNoBackdrop', 'glDraw.battleNoBackdrop'],
    ['scroll', 'gpuMs', 'scroll.gpuMs'],
    ['environment', 'chrome', 'environment.chrome'],
    ['evidenceLayers', 'measured', 'evidenceLayers.measured'],
    ['disclosure', 'tierCounts', 'disclosure.tierCounts'],
    ['outerMeta', 'probesPass', 'outerMeta.probesPass'],
  ];
  for (const [armKey, fieldKey, expectedPath] of getterCases) {
    rejectWithMutation(`${armKey}.${fieldKey} 抛错 getter`, (inp) => {
      Object.defineProperty(inp[armKey], fieldKey, {
        enumerable: true,
        configurable: true,
        get() { throw new Error('boom'); },
      });
    }, { code: 'unreadable-field', path: expectedPath });
  }

  const numericCases = [
    ['irVsOld.perDpr.1.maxDelta = Infinity', (inp) => { inp.irVsOld.perDpr[1].maxDelta = Infinity; }, 'irVsOld.perDpr.1.maxDelta'],
    ['irVsOld.perDpr.2.deltaGt4 = NaN', (inp) => { inp.irVsOld.perDpr[2].deltaGt4 = NaN; }, 'irVsOld.perDpr.2.deltaGt4'],
    ['hudL1.slotJsMs.median = NaN', (inp) => { inp.hudL1.slotJsMs.median = NaN; }, 'hudL1.slotJsMs.median'],
    ['hudL1.slotJsMs.max = Infinity', (inp) => { inp.hudL1.slotJsMs.max = Infinity; }, 'hudL1.slotJsMs.max'],
    ['environment.viewport.width = NaN', (inp) => { inp.environment.viewport.width = NaN; }, 'environment.viewport.width'],
    ['environment.viewport.height = Infinity', (inp) => { inp.environment.viewport.height = Infinity; }, 'environment.viewport.height'],
    ['disclosure.tierCounts.slotPatch = NaN', (inp) => { inp.disclosure.tierCounts.slotPatch = NaN; }, 'disclosure.tierCounts.slotPatch'],
    ['disclosure.dprReadback.1.renderScale = Infinity', (inp) => { inp.disclosure.dprReadback['1'].renderScale = Infinity; }, 'disclosure.dprReadback.1.renderScale'],
    ['box.perDpr.1.maxBoxDelta = -Infinity', (inp) => { inp.box.perDpr[1].maxBoxDelta = -Infinity; }, 'box.perDpr.1.maxBoxDelta'],
    ['glDraw.battleNoBackdrop = -Infinity', (inp) => { inp.glDraw.battleNoBackdrop = -Infinity; }, 'glDraw.battleNoBackdrop'],
    ['scroll.liveBackdrop.drawMsMean = Infinity', (inp) => { inp.scroll.liveBackdrop.drawMsMean = Infinity; }, 'scroll.liveBackdrop.drawMsMean'],
    ['outerMeta.probes.preWindow.ratioValues[0] = NaN', (inp) => { inp.outerMeta.probes.preWindow.ratioValues[0] = NaN; }, 'outerMeta.probes.preWindow.ratioValues[0]'],
    ['manifest.viewport.width = NaN', (inp) => { inp.manifest.viewport.width = NaN; }, 'manifest.viewport.width'],
  ];
  for (const [label, mutate, expectedPath] of numericCases) {
    rejectWithMutation(label, mutate, { code: 'invalid-number', path: expectedPath });
  }
});

test('m347: 细粒度边界——多臂错误同时汇总、生成时间可注入/默认、options 不参与放宽', () => {
  const multi = assembleM1FormalMeasurementBundle(makeM347Input((inp) => {
    inp.box.perDpr[1].maxBoxDelta = -1;
    inp.coldMount.rowT = -2;
    inp.glDraw.battleTwoBackdrops = null;
    inp.disclosure.glCounting.threeExcluded = false;
    inp.outerMeta.probesPass = true;
    inp.outerMeta.probes.postWindow = { pass: true, ratioValues: [1.5] };
  }));
  assert.equal(multi.ok, false);
  assert.ok(multi.errors.length >= 5, JSON.stringify(multi.errors));
  assert.ok(hasError(multi, 'invalid-metric', 'box.perDpr.1.maxBoxDelta'));
  assert.ok(hasError(multi, 'invalid-value', 'coldMount.rowT'));
  assert.ok(hasError(multi, 'invalid-type', 'glDraw.battleTwoBackdrops'));
  assert.ok(hasError(multi, 'gl-three-not-excluded', 'disclosure.glCounting.threeExcluded'));
  assert.ok(hasError(multi, 'outer-meta-self-report-conflict', 'outerMeta.probesPass'));

  const noGeneratedAt = makeM347Input((inp) => {
    delete inp.generatedAt;
  });
  const autoRes = assembleM1FormalMeasurementBundle(noGeneratedAt);
  assert.equal(autoRes.ok, true, JSON.stringify(autoRes.errors));
  assert.equal(typeof autoRes.bundle.generatedAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(autoRes.bundle.generatedAt)));

  const viaOptions = assembleM1FormalMeasurementBundle(noGeneratedAt, { generatedAt: FIXED_GENERATED_AT });
  assert.equal(viaOptions.ok, true, JSON.stringify(viaOptions.errors));
  assert.equal(viaOptions.bundle.generatedAt, FIXED_GENERATED_AT);

  rejectWithMutation('generatedAt 不可解析', (inp) => {
    inp.generatedAt = 'not-a-date';
  }, { code: 'invalid-generated-at', path: 'generatedAt' });

  rejectWithMutation('generatedAt 空串', (inp) => {
    inp.generatedAt = '   ';
  }, { code: 'invalid-generated-at', path: 'generatedAt' });

  // 超硬门数值不洗绿：装配照实输出，producer 产出诚实报告但 evaluator 判 REJECT
  const overGate = makeM347Input((inp) => {
    inp.coldMount.frameMs = { max: 25.5, samples: [20, 22, 25.5] };
    inp.vsChrome.perDpr[1].ink = 0.9;
    inp.vsChrome.perDpr[2].ink = 0.9;
  });
  const overRes = assembleM1FormalMeasurementBundle(overGate);
  assert.equal(overRes.ok, true, JSON.stringify(overRes.errors));
  assert.equal(overRes.bundle.coldMount.frameMs.max, 25.5);
  assert.equal(overRes.bundle.vsChrome.ink, 0.9);
  const overProduced = produceM1FormalGateReport({
    outerMeta: overRes.outerMeta,
    bundle: overRes.bundle,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(overProduced.ok, true, JSON.stringify(overProduced.errors));
  assert.equal(overProduced.verdict.formalPass, false);
  assert.ok(overProduced.verdict.rejectedReasons.some((r) => r.code === 'gate-failed'));

  // options 传入宽松阈值/窗口参数不会放宽任何检查
  const loose = assembleM1FormalMeasurementBundle(makeM347Input((inp) => {
    inp.vsChrome.goldenKind = 'dom-mirror';
  }), { thresholds: { ink: 99 }, requireExclusiveWindow: false });
  assert.equal(loose.ok, false);
  assert.ok(hasError(loose, 'golden-kind-invalid'));
});
