import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  M1_FORMAL_SCHEMA_VERSION,
  M1_FORMAL_REPORT_KIND,
  M1_FORMAL_GOLDEN_KIND,
  M1_FORMAL_REQUIRED_OUTER_META_FIELDS,
  M1_FORMAL_EVIDENCE_LAYER_KEYS,
  M1_FORMAL_VERIFIED_FIELDS,
  validateM1ReportSchema,
} from '../../tools/m1/formal-gate-schema.mjs';
import {
  makeGoodReport,
  makeValidOuterMeta,
  cloneReport,
  setPath,
  deletePath,
} from './helpers.mjs';

function expectedRenderScale(dpr, width, height, maxRenderScale = 2, maxPixels = 2200000) {
  let s = Math.min(maxRenderScale, Math.max(1, dpr));
  while (s > 1 && width * s * (height * s) > maxPixels) s *= 0.9;
  return s;
}

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));

function errorsOf(result) {
  assert.ok(Array.isArray(result.errors), 'schema result exposes errors array');
  return result.errors;
}

function assertRejected(result, path, label = '') {
  assert.equal(result.ok, false, `${label} schema 必须拒绝`);
  const errors = errorsOf(result);
  assert.ok(errors.length > 0, `${label} 必须有错误条目`);
  if (path) {
    assert.ok(
      errors.some((e) => e.path === path),
      `${label} 应报告路径 ${path}，实际 ${JSON.stringify(errors.map((e) => e.path))}`,
    );
  }
}

function assertHasPath(result, path, label = '') {
  assert.equal(result.ok, false, `${label} schema 必须拒绝`);
  assert.ok(
    errorsOf(result).some((e) => e.path === path),
    `${label} 应报告路径 ${path}，实际 ${JSON.stringify(errorsOf(result).map((e) => e.path))}`,
  );
}

test('schema: 合成 good 报告通过校验且返回稳定字段', () => {
  const report = makeGoodReport();
  const result = validateM1ReportSchema(report);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.errorCount, 0);
  assert.deepEqual(result.errors, []);
  assert.equal(result.schemaVersion, M1_FORMAL_SCHEMA_VERSION);
  assert.equal(M1_FORMAL_SCHEMA_VERSION, 'audit-m1-formal-gate-report/1');
  assert.equal(M1_FORMAL_REPORT_KIND, 'audit-m1-formal-gate-report');
  assert.equal(M1_FORMAL_GOLDEN_KIND, 'official-golden');
  assert.equal(report.disclosure.golden.goldenKind, 'official-golden');
  assert.deepEqual([...M1_FORMAL_EVIDENCE_LAYER_KEYS], ['measured', 'estimatedOrInference', 'unverified']);
  assert.ok(Array.isArray(M1_FORMAL_REQUIRED_OUTER_META_FIELDS));
  assert.ok(M1_FORMAL_REQUIRED_OUTER_META_FIELDS.includes('lockCreatedByWrapper'));
  assert.ok(M1_FORMAL_REQUIRED_OUTER_META_FIELDS.includes('scriptExitCode'));
});

test('schema: 缺任一顶层必需段/字段均以 missing-field 拒绝', () => {
  const topLevel = [
    'schemaVersion',
    'kind',
    'milestone',
    'generatedAt',
    'windowValid',
    'exclusiveWindow',
    'outerMeta',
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
  ];
  for (const key of topLevel) {
    const report = cloneReport((r) => deletePath(r, key));
    const result = validateM1ReportSchema(report);
    assertHasPath(result, key, `删除 ${key}`);
    const err = result.errors.find((e) => e.path === key);
    assert.equal(err.code, 'missing-field', `删除 ${key} 应为 missing-field，实际 ${err.code}`);
  }
});

test('schema: 报告身份字段拒绝非 M1 正式报告（版本/kind/milestone/generatedAt）', () => {
  const cases = [
    ['schemaVersion', 1, 'audit-batch-prototype-report 旧报告版本'],
    ['schemaVersion', 'audit-m1-formal-gate-report/2', '未知版本'],
    ['kind', 'audit-batch-prototype-report', 'batch 原型报告 kind'],
    ['kind', '', '空 kind'],
    ['milestone', 'M2', '错误里程碑'],
    ['generatedAt', '', '空生成时间'],
    ['generatedAt', 'not-a-date', '不可解析时间'],
  ];
  for (const [path, value, label] of cases) {
    const report = cloneReport((r) => setPath(r, path, value));
    const result = validateM1ReportSchema(report);
    assertRejected(result, path, label);
  }
});

test('schema: windowValid/exclusiveWindow 必须是严格布尔 true（拒绝 false/字符串/1/null）', () => {
  for (const field of ['windowValid', 'exclusiveWindow']) {
    for (const value of [false, 'true', 1, 0, null, undefined, {}]) {
      const report = cloneReport((r) => {
        if (value === undefined) delete r[field];
        else r[field] = value;
      });
      const result = validateM1ReportSchema(report);
      assertHasPath(result, field, `${field}=${JSON.stringify(value)}`);
    }
  }
});

test('schema: 硬门指标字段拒绝字符串/NaN/Infinity/负数/非整数/缺子字段', () => {
  const mutations = [
    ['coldMount.frameMs', '18'],
    ['coldMount.frameMs', -1],
    ['coldMount.frameMs', Number.NaN],
    ['coldMount.frameMs', Number.POSITIVE_INFINITY],
    ['coldMount.frameMs.max', { samples: [1, 2] }],
    ['coldMount.frameMs.max', { max: '18', samples: [18] }],
    ['coldMount.rowT', -0.1],
    ['coldMount.wallToSettled', '45'],
    ['coldMount.syncMs', Number.NaN],

    ['hudL1.kernelStep', '0'],
    ['hudL1.kernelStep', 0.5],
    ['hudL1.kernelStep', -1],
    ['hudL1.measureText', 0.1],
    ['hudL1.measureText', Number.POSITIVE_INFINITY],
    ['hudL1.slotJsMs.samples', { median: 0.01, max: 0.02 }],
    ['hudL1.slotJsMs.samples', []],
    ['hudL1.slotJsMs.samples', [0.01, '0.02']],
    ['hudL1.slotJsMs.median', -0.01],

    ['box.maxBoxDelta', Number.NaN],
    ['box.rectDiffCount', -1],
    ['box.rectDiffCount', 0.5],
    ['box.onlyReference', '0'],
    ['box.onlyAdapted', undefined],

    ['vsChrome.paint', -0.001],
    ['vsChrome.paint', '0.001'],
    ['vsChrome.blob', 16.5],
    ['vsChrome.blob', Number.POSITIVE_INFINITY],
    ['vsChrome.inkMass', undefined],
    ['vsChrome.ink', '0.1'],

    ['irVsOld.deltaGt4', 0.5],
    ['irVsOld.deltaGt4', '0'],
    ['irVsOld.maxDelta', -1],

    ['glDraw.battleNoBackdrop', '40'],
    ['glDraw.battleTwoBackdrops', -5],
    ['glDraw.scrollPrebakedBackdrop', Number.NaN],
    ['glDraw.scrollLiveBackdrop', undefined],

    ['scroll.liveBackdrop.drawMsMean', '2.2'],
    ['scroll.prebakedBackdrop.drawMsMean', -0.2],
    ['scroll.gpuMs', undefined],
    ['scroll.frameIntervalP95', '20.1'],
  ];
  for (const [path, value] of mutations) {
    const report = cloneReport((r) => {
      if (value === undefined) deletePath(r, path);
      else setPath(r, path, value);
    });
    const result = validateM1ReportSchema(report);
    assertHasPath(result, path, `${path}=${String(value)}`);
  }
});

test('schema: 必需门子字段逐项缺失均被拒绝', () => {
  const gatePaths = [
    'coldMount.frameMs',
    'hudL1.kernelStep',
    'hudL1.measureText',
    'hudL1.slotJsMs.median',
    'hudL1.slotJsMs.max',
    'hudL1.slotJsMs.samples',
    'box.maxBoxDelta',
    'box.rectDiffCount',
    'box.onlyReference',
    'box.onlyAdapted',
    'vsChrome.paint',
    'vsChrome.blob',
    'vsChrome.inkMass',
    'vsChrome.ink',
    'irVsOld.deltaGt4',
    'irVsOld.maxDelta',
    'glDraw.battleNoBackdrop',
    'glDraw.battleTwoBackdrops',
    'glDraw.scrollPrebakedBackdrop',
    'glDraw.scrollLiveBackdrop',
    'scroll.liveBackdrop.drawMsMean',
    'scroll.prebakedBackdrop.drawMsMean',
  ];
  for (const path of gatePaths) {
    const report = cloneReport((r) => deletePath(r, path));
    const result = validateM1ReportSchema(report);
    assertHasPath(result, path, `删除 ${path}`);
    const err = result.errors.find((e) => e.path === path);
    assert.equal(err.code, 'missing-field', `删除 ${path} 应为 missing-field，实际 ${err.code}`);
  }
});

test('schema: 证据分层 evidenceLayers 三档必须为字符串数组且 measured 非空', () => {
  for (const key of ['measured', 'estimatedOrInference', 'unverified']) {
    const report = cloneReport((r) => deletePath(r, `evidenceLayers.${key}`));
    assertHasPath(validateM1ReportSchema(report), `evidenceLayers.${key}`, `删除 ${key}`);
  }
  const badLayers = [
    ['evidenceLayers', []],
    ['evidenceLayers', null],
    ['evidenceLayers.measured', 'measured'],
    ['evidenceLayers.measured', []],
    ['evidenceLayers.unverified', 'none'],
    ['evidenceLayers.estimatedOrInference', [1, 2]],
    ['evidenceLayers.unverified', ['ok', '']],
  ];
  for (const [path, value] of badLayers) {
    const report = cloneReport((r) => setPath(r, path, value));
    assertHasPath(validateM1ReportSchema(report), path, `${path}=${JSON.stringify(value)}`);
  }
  const emptyUnverified = cloneReport((r) => { r.evidenceLayers.unverified = []; r.evidenceLayers.estimatedOrInference = []; });
  assert.equal(validateM1ReportSchema(emptyUnverified).ok, true, '未验证档可为空数组，但 measured 必须非空');
});

test('schema: disclosure 强制 DPR 双测回读、golden 原版 Chrome 溯源、GL 剔除 Three、tierCounts', () => {
  const deleteCases = [
    'disclosure.dprReadback.1',
    'disclosure.dprReadback.2',
    'disclosure.golden',
    'disclosure.golden.provenance',
    'disclosure.golden.goldenKind',
    'disclosure.glCounting',
    'disclosure.glCounting.source',
    'disclosure.glCounting.threeExcluded',
    'disclosure.glCounting.method',
    'disclosure.tierCounts',
    'disclosure.tierCounts.slotPatch',
    'disclosure.tierCounts.componentLocal',
    'disclosure.tierCounts.domFallback',
    'disclosure.tierCounts.pinnedL3',
  ];
  for (const path of deleteCases) {
    const report = cloneReport((r) => deletePath(r, path));
    assertHasPath(validateM1ReportSchema(report), path, `删除 ${path}`);
  }
  const badValues = [
    ['disclosure.dprReadback.2.devicePixelRatio', 1],
    ['disclosure.dprReadback.1.devicePixelRatio', '1'],
    ['disclosure.dprReadback.2.renderScale', 0],
    ['disclosure.dprReadback.2.renderScale', '2'],
    ['disclosure.dprReadback', []],
    ['disclosure.golden.provenance', 'typora'],
    ['disclosure.golden.provenance', ''],
    ['disclosure.golden.goldenKind', 'dom-mirror'],
    ['disclosure.golden.goldenKind', ''],
    ['disclosure.golden.goldenKind', 'OFFICIAL-GOLDEN'],
    ['disclosure.golden.goldenKind', 42],
    ['disclosure.golden.goldenKind', null],
    ['disclosure.glCounting.threeExcluded', false],
    ['disclosure.glCounting.threeExcluded', 'true'],
    ['disclosure.glCounting.source', ''],
    ['disclosure.glCounting.method', ''],
    ['disclosure.tierCounts.domFallback', -1],
    ['disclosure.tierCounts.pinnedL3', 0.5],
    ['disclosure.tierCounts.pinnedL3', '0'],
  ];
  for (const [path, value] of badValues) {
    const report = cloneReport((r) => setPath(r, path, value));
    assertHasPath(validateM1ReportSchema(report), path, `${path}=${JSON.stringify(value)}`);
  }
});

test('schema: disclosure.golden.goldenKind 必填 official-golden（缺失 missing-field / dom-mirror invalid-value / 非法类型 invalid-type）', () => {
  assert.equal(M1_FORMAL_GOLDEN_KIND, 'official-golden');
  assert.ok(M1_FORMAL_VERIFIED_FIELDS.includes('disclosure.golden.goldenKind'));
  assert.equal(validateM1ReportSchema(makeGoodReport()).ok, true);

  const missing = validateM1ReportSchema(cloneReport((r) => deletePath(r, 'disclosure.golden.goldenKind')));
  const missingErr = missing.errors.find((e) => e.path === 'disclosure.golden.goldenKind');
  assert.ok(missingErr, `缺失 goldenKind 应报告路径 disclosure.golden.goldenKind，实际 ${JSON.stringify(missing.errors.map((e) => e.path))}`);
  assert.equal(missingErr.code, 'missing-field');

  const invalid = [
    ['dom-mirror 合成参考证据', 'dom-mirror', 'invalid-value'],
    ['official-chrome 同值但非 goldenKind', 'official-chrome', 'invalid-value'],
    ['空字符串', '', 'invalid-value'],
    ['大写变体', 'OFFICIAL-GOLDEN', 'invalid-value'],
    ['尾部空格', 'official-golden ', 'invalid-value'],
    ['数字', 42, 'invalid-type'],
    ['null', null, 'invalid-type'],
    ['布尔', true, 'invalid-type'],
    ['数组', ['official-golden'], 'invalid-type'],
    ['对象', { kind: 'official-golden' }, 'invalid-type'],
  ];
  for (const [label, value, expectedCode] of invalid) {
    const result = validateM1ReportSchema(cloneReport((r) => setPath(r, 'disclosure.golden.goldenKind', value)));
    assertHasPath(result, 'disclosure.golden.goldenKind', label);
    const err = result.errors.find((e) => e.path === 'disclosure.golden.goldenKind');
    assert.equal(err.code, expectedCode, `${label}: code`);
    if (label.startsWith('dom-mirror')) {
      assert.match(err.message, /official-golden/);
      assert.match(err.message, /dom-mirror/);
    }
  }

  // 原型继承的 goldenKind 不是自有字段（missing-field），不得绕过必填校验。
  const inherited = cloneReport((r) => {
    const golden = Object.create({ goldenKind: 'official-golden' });
    golden.provenance = 'official-chrome';
    r.disclosure.golden = golden;
  });
  const inheritedResult = validateM1ReportSchema(inherited);
  assertHasPath(inheritedResult, 'disclosure.golden.goldenKind', '原型继承 goldenKind');
  assert.equal(inheritedResult.errors.find((e) => e.path === 'disclosure.golden.goldenKind').code, 'missing-field');

  // Object.create(null) 自有字段仍被正常接受（纯 JSON 对象原型无关）。
  const nullProto = cloneReport((r) => {
    const golden = Object.create(null);
    golden.provenance = 'official-chrome';
    golden.goldenKind = 'official-golden';
    r.disclosure.golden = golden;
  });
  const nullProtoResult = validateM1ReportSchema(nullProto);
  assert.equal(nullProtoResult.ok, true, JSON.stringify(nullProtoResult.errors));

  // 抛错 getter 不穿透，fail-closed 报 unreadable-field。
  const hostile = makeGoodReport();
  Object.defineProperty(hostile.disclosure.golden, 'goldenKind', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('boom'); },
  });
  let hostileResult;
  assert.doesNotThrow(() => { hostileResult = validateM1ReportSchema(hostile); });
  assert.equal(hostileResult.ok, false);
  assertHasPath(hostileResult, 'disclosure.golden.goldenKind', 'getter 抛错');
  assert.equal(hostileResult.errors.find((e) => e.path === 'disclosure.golden.goldenKind').code, 'unreadable-field');

  // golden 整段缺失 / provenance 缺失仍各自在既有路径报 missing-field（不因 goldenKind 改变）。
  assertHasPath(validateM1ReportSchema(cloneReport((r) => deletePath(r, 'disclosure.golden'))), 'disclosure.golden', '缺 golden 段');
  assertHasPath(validateM1ReportSchema(cloneReport((r) => deletePath(r, 'disclosure.golden.provenance'))), 'disclosure.golden.provenance', '缺 provenance');

  // golden 非对象时不被当作通过；仍报 disclosure.golden invalid-type。
  const goldenNull = validateM1ReportSchema(cloneReport((r) => { r.disclosure.golden = null; }));
  assertHasPath(goldenNull, 'disclosure.golden', 'golden=null');
  assert.equal(goldenNull.errors.find((e) => e.path === 'disclosure.golden').code, 'invalid-type');
});

test('schema: environment 强制 chrome/gpu/viewport 与 DPR=1/2 双测声明', () => {
  const deleteCases = [
    'environment.chrome',
    'environment.chrome.version',
    'environment.gpu',
    'environment.viewport',
    'environment.viewport.width',
    'environment.viewport.height',
    'environment.dprs',
  ];
  for (const path of deleteCases) {
    const report = cloneReport((r) => deletePath(r, path));
    assertHasPath(validateM1ReportSchema(report), path, `删除 ${path}`);
  }
  const badValues = [
    ['environment.chrome.version', ''],
    ['environment.gpu', { vendor: 'x' }],
    ['environment.gpu', { renderer: '', unmaskedRenderer: '' }],
    ['environment.viewport.width', 0],
    ['environment.viewport.height', -844],
    ['environment.dprs', [1]],
    ['environment.dprs', [2, 2]],
    ['environment.dprs', '1,2'],
  ];
  for (const [path, value] of badValues) {
    const report = cloneReport((r) => setPath(r, path, value));
    assertHasPath(validateM1ReportSchema(report), path, `${path}=${JSON.stringify(value)}`);
  }
  const rendererOnly = cloneReport((r) => { r.environment.gpu = { renderer: 'ANGLE (AMD)' }; });
  assert.equal(validateM1ReportSchema(rendererOnly).ok, true, '仅 renderer 也可作为 GPU 指纹');
});

test('schema: outerMeta 清洁窗原始字段逐项必需', () => {
  const required = [
    'drainTimedOut',
    'slotsBeforeLock',
    'preSlotsBeforeLock',
    'postSlotsBeforeRelease',
    'preChromeCount',
    'postChromeCount',
    'foreignChromeMax',
    'foreignAccountingConsistent',
    'lockCreatedByWrapper',
    'lockHeldThroughout',
    'lockMissingDuringRunCount',
    'outerLockMissingCount',
    'lockReleased',
    'lockExistsAfterRelease',
    'scriptExitCode',
    'pageErrorsTotal',
    'contextsOpenAtEnd',
    'openContextsAfterClose',
    'contextLeakMax',
    'contextTrackingValid',
    'probesPass',
    'preLockProbeRequired',
    'allLoadsOk',
    'maxLoadPctObserved',
    'functionalPass',
    'sampleCounts',
    'probes',
  ];
  for (const key of required) {
    const report = cloneReport((r) => deletePath(r, `outerMeta.${key}`));
    assertHasPath(validateM1ReportSchema(report), `outerMeta.${key}`, `删除 outerMeta.${key}`);
    assert.ok(M1_FORMAL_REQUIRED_OUTER_META_FIELDS.includes(key), `${key} 应列入导出必需字段`);
  }
});

test('schema: outerMeta 探针/样本计数/drift/context 子结构缺失或类型错误均拒绝', () => {
  const deleteCases = [
    'outerMeta.probes.preWindow',
    'outerMeta.probes.postWindow',
    'outerMeta.probes.preWindow.ratioValues',
    'outerMeta.probes.postWindow.pass',
    'outerMeta.probes.preLock',
    'outerMeta.probes.preLock.maxDeviationPct',
    'outerMeta.sampleCounts.cold-deck',
    'outerMeta.sampleCounts.cold-battle',
    'outerMeta.sampleCounts.steady-deck',
    'outerMeta.sampleCounts.steady-battle',
  ];
  for (const path of deleteCases) {
    const report = cloneReport((r) => deletePath(r, path));
    assertHasPath(validateM1ReportSchema(report), path, `删除 ${path}`);
  }
  const badValues = [
    ['outerMeta.preChromeCount', '0'],
    ['outerMeta.lockCreatedByWrapper', 'yes'],
    ['outerMeta.probes.preWindow.ratioValues', []],
    ['outerMeta.probes.postWindow.ratioValues', [1.0, '1.1']],
    ['outerMeta.probes.preLock.maxDeviationPct', '6.2'],
    ['outerMeta.probes.preLock.ratioValues', []],
    ['outerMeta.sampleCounts.cold-deck', '16'],
    ['outerMeta.sampleCounts.cold-deck', 16.5],
    ['outerMeta.maxLoadPctObserved', '8.5'],
    ['outerMeta.inLockPostDriftRatio', '1.05'],
  ];
  for (const [path, value] of badValues) {
    const report = cloneReport((r) => setPath(r, path, value));
    assertHasPath(validateM1ReportSchema(report), path, `${path}=${JSON.stringify(value)}`);
  }
  // 允许用 postDriftRatio 代替 inLock/outer 两字段，也允许 lockHeldThroughoutOuterRun 别名
  const aliasMeta = cloneReport((r) => {
    delete r.outerMeta.inLockPostDriftRatio;
    delete r.outerMeta.outerPostDriftRatio;
    delete r.outerMeta.lockHeldThroughout;
    r.outerMeta.lockHeldThroughoutOuterRun = true;
  });
  delete aliasMeta.outerMeta.postDriftRatio;
  assertHasPath(validateM1ReportSchema(aliasMeta), 'outerMeta.inLockPostDriftRatio', '缺少全部 drift 字段');
  const aliasMetaOk = cloneReport((r) => {
    delete r.outerMeta.inLockPostDriftRatio;
    delete r.outerMeta.outerPostDriftRatio;
    delete r.outerMeta.lockHeldThroughout;
    r.outerMeta.lockHeldThroughoutOuterRun = true;
  });
  assert.equal(validateM1ReportSchema(aliasMetaOk).ok, true, 'postDriftRatio + lockHeldThroughoutOuterRun 结构合法');
});

test('schema: 非对象、数组与抛错 getter 报告安全拒绝且不抛异常', () => {
  for (const bad of [null, undefined, [], 'report', 42, true]) {
    const result = validateM1ReportSchema(bad);
    assert.equal(result.ok, false);
    assert.equal(result.errorCount > 0, true);
    assert.equal(result.errors[0].code, 'invalid-report');
  }
  const hostile = makeGoodReport();
  Object.defineProperty(hostile, 'windowValid', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('boom'); },
  });
  let result;
  assert.doesNotThrow(() => { result = validateM1ReportSchema(hostile); });
  assert.equal(result.ok, false);
  assertHasPath(result, 'windowValid', 'getter 抛错');
  const nestedHostile = makeGoodReport();
  Object.defineProperty(nestedHostile.vsChrome, 'ink', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('boom'); },
  });
  assert.doesNotThrow(() => { result = validateM1ReportSchema(nestedHostile); });
  assert.equal(result.ok, false);
  assertHasPath(result, 'vsChrome.ink', '嵌套 getter 抛错');
  const proxyHostile = makeGoodReport();
  proxyHostile.evidenceLayers.measured = new Proxy([], {
    get(target, prop) {
      if (prop === 'length') throw new Error('boom');
      return Reflect.get(target, prop);
    },
  });
  assert.doesNotThrow(() => { result = validateM1ReportSchema(proxyHostile); });
  assert.equal(result.ok, false);
  assertHasPath(result, 'evidenceLayers.measured', '抛错数组 length');
});

test('schema: 拒绝 ink/inkMass 硬门的 capabilities/textMode/矢量豁免声明', () => {
  const cases = [
    ['capabilities.textRendering=false', (r) => { r.capabilities = { textRendering: false }; }, ['capabilities.textRendering']],
    ['capabilities.sceneHasText=false', (r) => { r.capabilities = { textRendering: false, sceneHasText: false }; }, ['capabilities.textRendering', 'capabilities.sceneHasText']],
    ['capabilities 非对象', (r) => { r.capabilities = 'none'; }, ['capabilities'], 'invalid-type'],
    ['textMode=disabled', (r) => { r.textMode = 'disabled'; }, ['textMode']],
    ['textMode 对象 disabled', (r) => { r.textMode = { ink: 'disabled', inkMass: 'disabled' }; }, ['textMode.ink', 'textMode.inkMass']],
    ['sceneKind=vector-only', (r) => { r.sceneKind = 'vector-only'; }, ['sceneKind']],
    ['sceneType=vector-only', (r) => { r.sceneType = 'vector-only'; }, ['sceneType']],
    ['pureVector=true', (r) => { r.pureVector = true; }, ['pureVector']],
    ['vectorOnly=true', (r) => { r.vectorOnly = true; }, ['vectorOnly']],
    ['hasText=false', (r) => { r.hasText = false; }, ['hasText']],
    ['notApplicable=true', (r) => { r.notApplicable = true; }, ['notApplicable']],
    ['notApplicable 对象', (r) => { r.notApplicable = { ink: true, inkMass: true }; }, ['notApplicable']],
    ['notApplicable 数组', (r) => { r.notApplicable = ['ink', 'inkMass']; }, ['notApplicable']],
    ['inkApplicable=false', (r) => { r.inkApplicable = false; }, ['inkApplicable']],
    ['inkMassApplicable=false', (r) => { r.inkMassApplicable = false; }, ['inkMassApplicable']],
    ['vsChrome.inkApplicable=false', (r) => { r.vsChrome.inkApplicable = false; }, ['vsChrome.inkApplicable']],
    ['vsChrome.inkMassApplicable=false', (r) => { r.vsChrome.inkMassApplicable = false; }, ['vsChrome.inkMassApplicable']],
  ];
  for (const [label, mutate, expectedPaths, expectedCode = 'exemption-not-allowed'] of cases) {
    const result = validateM1ReportSchema(cloneReport(mutate));
    assertRejected(result, expectedPaths[0], label);
    for (const path of expectedPaths) {
      assert.ok(
        result.errors.some((e) => e.path === path),
        `${label} 应报告 ${path}，实际 ${JSON.stringify(result.errors.map((e) => e.path))}`,
      );
    }
    const exemptionError = result.errors.find((e) => e.path === expectedPaths[0]);
    assert.equal(exemptionError.code, expectedCode, `${label} 应为 ${expectedCode}，实际 ${exemptionError.code}`);
  }
  const harmless = cloneReport((r) => {
    r.capabilities = { textRendering: true, sceneHasText: true };
    r.textMode = 'enabled';
    r.sceneKind = 'scroll';
    r.notApplicable = {};
  });
  const harmlessResult = validateM1ReportSchema(harmless);
  assert.equal(harmlessResult.ok, true, `非豁免声明应合法：${JSON.stringify(harmlessResult.errors)}`);
});

test('schema: outerMeta 强制 preLockProbeRequired=true、probes.preLock、postSlotsBeforeRelease=0、foreignAccountingConsistent=true、outerLockMissingCount=0', () => {
  const deleteCases = [
    'outerMeta.preLockProbeRequired',
    'outerMeta.probes.preLock',
    'outerMeta.postSlotsBeforeRelease',
    'outerMeta.foreignAccountingConsistent',
    'outerMeta.outerLockMissingCount',
  ];
  for (const path of deleteCases) {
    const result = validateM1ReportSchema(cloneReport((r) => deletePath(r, path)));
    assertHasPath(result, path, `删除 ${path}`);
    const err = result.errors.find((e) => e.path === path);
    assert.equal(err.code, 'missing-field', `删除 ${path} 应为 missing-field，实际 ${err.code}`);
  }
  for (const key of ['preLockProbeRequired', 'postSlotsBeforeRelease', 'foreignAccountingConsistent', 'outerLockMissingCount']) {
    assert.ok(M1_FORMAL_REQUIRED_OUTER_META_FIELDS.includes(key), `${key} 应列入导出必需字段`);
  }
  const badValues = [
    ['outerMeta.preLockProbeRequired', false],
    ['outerMeta.preLockProbeRequired', 'true'],
    ['outerMeta.postSlotsBeforeRelease', 1],
    ['outerMeta.postSlotsBeforeRelease', -1],
    ['outerMeta.postSlotsBeforeRelease', '0'],
    ['outerMeta.foreignAccountingConsistent', false],
    ['outerMeta.foreignAccountingConsistent', 'true'],
    ['outerMeta.outerLockMissingCount', 1],
    ['outerMeta.outerLockMissingCount', '0'],
  ];
  for (const [path, value] of badValues) {
    const result = validateM1ReportSchema(cloneReport((r) => setPath(r, path, value)));
    assertHasPath(result, path, `${path}=${JSON.stringify(value)}`);
  }
  const preLockBad = [
    ['outerMeta.probes.preLock.maxDeviationPct', '6.2'],
    ['outerMeta.probes.preLock.maxDeviationPct', Number.NaN],
    ['outerMeta.probes.preLock.ratioValues', []],
    ['outerMeta.probes.preLock.ratioValues', [1.0, '1.1']],
    ['outerMeta.probes.preLock', 'ok'],
  ];
  for (const [path, value] of preLockBad) {
    assertHasPath(validateM1ReportSchema(cloneReport((r) => setPath(r, path, value))), path, `${path}=${String(value)}`);
  }
  const preLockPassBad = cloneReport((r) => { r.outerMeta.probes.preLock.pass = 'yes'; });
  assertHasPath(validateM1ReportSchema(preLockPassBad), 'outerMeta.probes.preLock.pass', 'preLock.pass 非布尔');
});

test('schema: dprReadback.renderScale 必须按 viewport/DPR 默认公式（min(2,max(1,dpr))，220 万像素预算），禁止降倍率', () => {
  assert.equal(expectedRenderScale(1, 390, 844), 1);
  assert.equal(expectedRenderScale(2, 390, 844), 2);
  const badValues = [
    ['disclosure.dprReadback.1.renderScale', 0.25],
    ['disclosure.dprReadback.2.renderScale', 0.5],
    ['disclosure.dprReadback.2.renderScale', 1],
    ['disclosure.dprReadback.2.renderScale', 1.99],
    ['disclosure.dprReadback.2.renderScale', 2.5],
    ['disclosure.dprReadback.1.renderScale', 2],
    ['disclosure.dprReadback.1.renderScale', 1.5],
  ];
  for (const [path, value] of badValues) {
    const result = validateM1ReportSchema(cloneReport((r) => setPath(r, path, value)));
    assertHasPath(result, path, `${path}=${value}`);
    const err = result.errors.find((e) => e.path === path);
    assert.equal(err.code, 'invalid-value', `${path}=${value} 应为 invalid-value，实际 ${err.code}`);
  }

  const bigViewport = { width: 1000, height: 1000 };
  const expectedBigDpr2 = expectedRenderScale(2, bigViewport.width, bigViewport.height);
  assert.ok(expectedBigDpr2 < 2 && expectedBigDpr2 >= 1, `1000x1000 DPR2 应触发像素预算收缩，实际 ${expectedBigDpr2}`);
  assert.ok(1000 * expectedBigDpr2 * 1000 * expectedBigDpr2 <= 2200000);
  const shrunkOk = cloneReport((r) => {
    r.environment.viewport = bigViewport;
    r.disclosure.dprReadback[2].renderScale = expectedBigDpr2;
  });
  const shrunkOkResult = validateM1ReportSchema(shrunkOk);
  assert.equal(shrunkOkResult.ok, true, JSON.stringify(shrunkOkResult.errors));

  for (const value of [2, 1.5, expectedBigDpr2 * 0.9]) {
    const shrunkBad = cloneReport((r) => {
      r.environment.viewport = bigViewport;
      r.disclosure.dprReadback[2].renderScale = value;
    });
    assertHasPath(validateM1ReportSchema(shrunkBad), 'disclosure.dprReadback.2.renderScale', `超预算视口 renderScale=${value}`);
  }

  const hugeDpr1 = cloneReport((r) => {
    r.environment.viewport = { width: 1500, height: 1000 };
    r.disclosure.dprReadback[2].renderScale = expectedRenderScale(2, 1500, 1000);
  });
  assert.ok(expectedRenderScale(2, 1500, 1000) >= 1 && expectedRenderScale(2, 1500, 1000) < 2);
  assert.equal(validateM1ReportSchema(hugeDpr1).ok, true, 'DPR1 renderScale=1 始终合法（公式不压到 1 以下）');
  const hugeDpr1Down = cloneReport((r) => {
    r.environment.viewport = { width: 1500, height: 1000 };
    r.disclosure.dprReadback[1].renderScale = 0.5;
    r.disclosure.dprReadback[2].renderScale = expectedRenderScale(2, 1500, 1000);
  });
  assertHasPath(validateM1ReportSchema(hugeDpr1Down), 'disclosure.dprReadback.1.renderScale', 'DPR1 降到 0.5');

  // 极大视口：boot.js 公式收缩结果可低于 1，如实记录公式值合法，改大/改小都拒绝
  const giantExpected = expectedRenderScale(2, 1920, 1080);
  assert.ok(giantExpected < 1, `1920x1080 DPR2 公式收缩应低于 1，实际 ${giantExpected}`);
  const giantOk = cloneReport((r) => {
    r.environment.viewport = { width: 1920, height: 1080 };
    r.disclosure.dprReadback[2].renderScale = giantExpected;
  });
  const giantOkResult = validateM1ReportSchema(giantOk);
  assert.equal(giantOkResult.ok, true, `如实记录公式收缩值应合法：${JSON.stringify(giantOkResult.errors)}`);
  for (const value of [2, 1, 0.5, giantExpected * 0.9]) {
    const giantBad = cloneReport((r) => {
      r.environment.viewport = { width: 1920, height: 1080 };
      r.disclosure.dprReadback[2].renderScale = value;
    });
    assertHasPath(validateM1ReportSchema(giantBad), 'disclosure.dprReadback.2.renderScale', `1920x1080 DPR2 renderScale=${value}`);
  }
});

test('schema: 已落盘非正式报告（batch 原型 / mountir 参考结果）被拒绝', () => {
  const batchRaw = fs.readFileSync(`${AUDIT_DIR}/reports/m1/batch-prototype.json`, 'utf8');
  const batch = JSON.parse(batchRaw);
  const batchResult = validateM1ReportSchema(batch);
  assert.equal(batchResult.ok, false);
  assert.ok(batchResult.errors.some((e) => e.path === 'schemaVersion' || e.path === 'kind'));
  assert.ok(batchResult.errors.some((e) => e.path === 'outerMeta'));
  assert.ok(batchResult.errors.some((e) => e.path === 'windowValid'));

  const mountir = JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/mountir/mountir-results.json`, 'utf8'));
  const mountirResult = validateM1ReportSchema(mountir);
  assert.equal(mountirResult.ok, false);
  assert.ok(mountirResult.errors.some((e) => e.path === 'outerMeta'));
});
