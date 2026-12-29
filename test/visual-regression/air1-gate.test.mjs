import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import {
  DEFAULT_GATE_THRESHOLDS,
  resolveGateThresholds,
  computeRecall,
  findFabricatedTexts,
  countTextOverlaps,
  evaluateCaseGate,
  AIR1_ADAPTER_KIND,
  AIR1_ADAPTER_SCHEMA,
} from '../../tools/visual-regression/checks.mjs';
import {
  classifyAdapterKind,
  evaluateAir1Boot,
  deriveAir1TextEvidence,
  evaluateAir1Texts,
  evaluateAir1PixelDiff,
  resolveFlowStepText,
  resolveFlowExpectText,
  findAir1ClickablePoint,
  renderedTextContains,
  AIR1_SCHEMA,
  AIR1_PIXEL_DEFAULTS,
} from '../../tools/visual-regression/air1.mjs';
import { FLOW_CASES } from '../../tools/visual-regression/flow-cases.mjs';
import {
  runAir1GameFlow,
  renderedTextSignature,
} from '../../tools/visual-regression/main-screen-gate.mjs';
import { collectAir1SnapshotInPage } from '../../tools/visual-regression/air1.mjs';
import { computeVisualDiff } from '../../tools/air-visual-diff/diff.mjs';

function solidImage(width, height, rgb) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = rgb[0]; data[i * 4 + 1] = rgb[1]; data[i * 4 + 2] = rgb[2]; data[i * 4 + 3] = 255;
  }
  return { width, height, data };
}

function paintRect(image, x, y, w, h, rgb) {
  for (let yy = y; yy < y + h; yy += 1) {
    for (let xx = x; xx < x + w; xx += 1) {
      const o = (yy * image.width + xx) * 4;
      image.data[o] = rgb[0]; image.data[o + 1] = rgb[1]; image.data[o + 2] = rgb[2];
    }
  }
  return image;
}

const air1GoodSnap = () => ({
  ready: true,
  kind: 'air1-webgl2',
  schema: 'audit-air1-adapter/1',
  error: null,
  datasetState: 'ready',
  hasAirCanvas: true,
  renderedText: [
    { text: '开始游戏', rect: [520, 640, 240, 56], source: 'webgl' },
    { text: '皇室战争', rect: [100, 60, 220, 44], source: 'webgl' },
  ],
});

const air1GoodSources = () => [
  { text: '皇室战争', rect: [100, 60, 220, 44] },
  { text: '开始游戏', rect: [520, 640, 240, 56] },
];

test('AIR1 A1 classifyAdapterKind：air1-webgl2 判 air1，缺省/overlay/未知一律 missing-adapter fail-closed', () => {
  assert.deepEqual(classifyAdapterKind(air1GoodSnap()).adapterKind, 'air1');
  assert.equal(classifyAdapterKind(air1GoodSnap()).schemaOk, true);
  assert.equal(classifyAdapterKind({}).adapterKind, 'missing-adapter');
  assert.equal(classifyAdapterKind({ kind: 'overlay' }).adapterKind, 'missing-adapter');
  assert.equal(classifyAdapterKind({ kind: 'something-else' }).adapterKind, 'missing-adapter');
  assert.equal(classifyAdapterKind(null).adapterKind, 'missing-adapter');
  assert.equal(classifyAdapterKind({}).schemaOk, false);
  assert.equal(AIR1_ADAPTER_KIND, 'air1-webgl2');
  assert.equal(AIR1_ADAPTER_SCHEMA, 'audit-air1-adapter/1');
  assert.equal(AIR1_SCHEMA, 'audit-air1-adapter/1');
});

// ---- boot 硬门 ----
test('AIR1 A2 boot 好样例：ready+dataset ready+schema 对+renderedText 数组 → bootError null', () => {
  const r = evaluateAir1Boot(air1GoodSnap());
  assert.equal(r.bootError, null);
  assert.equal(r.adapterKind, 'air1');
  assert.equal(r.datasetState, 'ready');
  assert.equal(r.renderedTextCount, 2);
});

test('AIR1 A3 boot 负例集（删断言即转红）：无 ready 超时/dataset 缺失/error/schema 错/renderedText 缺失全 fail', () => {
  const timeout = evaluateAir1Boot(air1GoodSnap(), { timedOut: true });
  assert.ok(timeout.bootError && timeout.bootError.includes('超时'));
  const noDataset = evaluateAir1Boot({ ...air1GoodSnap(), datasetState: null });
  assert.ok(noDataset.bootError && noDataset.bootError.includes('dataset'));
  const errState = evaluateAir1Boot({ ...air1GoodSnap(), datasetState: 'error' });
  assert.ok(errState.bootError && errState.bootError.includes('error'));
  const adapterErr = evaluateAir1Boot({ ...air1GoodSnap(), error: 'wasm load failed' });
  assert.ok(adapterErr.bootError && adapterErr.bootError.includes('wasm load failed'));
  const badSchema = evaluateAir1Boot({ ...air1GoodSnap(), schema: 'audit-air1-adapter/2' });
  assert.ok(badSchema.bootError && badSchema.bootError.includes('schema'));
  const noRt = evaluateAir1Boot({ ...air1GoodSnap(), renderedText: null });
  assert.ok(noRt.bootError && noRt.bootError.includes('renderedText'));
});

// ---- 文本证据：只认 renderedText，禁止 DOM 降级 ----
test('AIR1 A4 文本证据：好样例三硬门全过（recall=1/编造=0/重叠=0），source 全量纳入编造拦截', () => {
  const ev = deriveAir1TextEvidence(air1GoodSnap());
  assert.equal(ev.degraded, false);
  assert.equal(ev.renderedTexts.length, 2);
  assert.ok(ev.renderedTexts.every((t) => t.source === 'webgl'), 'AIR1 每项强制 source=webgl');
  const texts = evaluateAir1Texts(air1GoodSources(), ev, '皇室战争 开始游戏', DEFAULT_GATE_THRESHOLDS);
  assert.equal(texts.recall, 1);
  assert.equal(texts.fabricatedTexts.length, 0);
  assert.equal(texts.textOverlapCount, 0);
  assert.equal(texts.duplicateRenderedCount, 0);
  assert.equal(texts.emptyRenderedText, false);
});

test('AIR1 A5 禁止 DOM 降级：renderedText 缺失/为空 → degraded+empty，recall 按空候选算 0，不读 domTexts', () => {
  const missing = deriveAir1TextEvidence({
    kind: 'air1-webgl2', schema: 'audit-air1-adapter/1', datasetState: 'ready',
    renderedText: null,
    domTexts: [{ text: '开始游戏', rect: [520, 640, 240, 56], source: 'dom' }],
  });
  assert.equal(missing.degraded, true);
  assert.equal(missing.emptyRenderedText, true);
  assert.equal(missing.renderedTexts.length, 0, 'domTexts 不得进入 AIR1 文本证据');
  const empty = deriveAir1TextEvidence({ renderedText: [] });
  assert.equal(empty.emptyRenderedText, true);
  assert.equal(empty.degraded, true);
  const texts = evaluateAir1Texts(air1GoodSources(), missing, '', DEFAULT_GATE_THRESHOLDS);
  assert.equal(texts.recall, 0);
  assert.equal(texts.emptyRenderedText, true);
});

test('AIR1 A6 编造拦截：AIR1 注入原版不存在的 webgl 文本 → fabricated 非空（label/乱码串不放过）', () => {
  const snap = air1GoodSnap();
  snap.renderedText = snap.renderedText.concat([
    { text: 'label', rect: [10, 300, 80, 24], source: 'webgl' },
    { text: '夔鼍赑屃魑魅', rect: [10, 330, 160, 24], source: 'webgl' },
  ]);
  const ev = deriveAir1TextEvidence(snap);
  const texts = evaluateAir1Texts(air1GoodSources(), ev, '皇室战争 开始游戏', DEFAULT_GATE_THRESHOLDS);
  const names = texts.fabricatedTexts.map((f) => f.text);
  assert.ok(names.includes('label'));
  assert.ok(names.includes('夔鼍赑屃魑魅'));
  // findFabricatedTexts 直调口径一致（纯函数双证）
  const direct = findFabricatedTexts(ev.webglTexts, air1GoodSources(), '皇室战争 开始游戏');
  assert.equal(direct.length, texts.fabricatedTexts.length);
});

test('AIR1 A7 contractSource=dom 也强制 webgl 纳入编造（防借 dom 名义躲拦截）', () => {
  const ev = deriveAir1TextEvidence({
    renderedText: [{ text: '夔鼍赑屃魑魅', rect: [10, 10, 160, 24], source: 'dom' }],
  });
  assert.equal(ev.renderedTexts[0].source, 'webgl');
  assert.equal(ev.renderedTexts[0].contractSource, 'dom');
  const fabricated = findFabricatedTexts(ev.webglTexts, air1GoodSources(), '');
  assert.equal(fabricated.length, 1);
});

test('AIR1 A8 recall 几何口径不放宽：文字对但位置远离 → recall=0', () => {
  const ev = deriveAir1TextEvidence({
    renderedText: [{ text: '开始游戏', rect: [10, 10, 240, 56], source: 'webgl' }],
  });
  const sources = [{ text: '开始游戏', rect: [520, 640, 240, 56] }];
  assert.equal(evaluateAir1Texts(sources, ev, '', DEFAULT_GATE_THRESHOLDS).recall, 0);
  assert.equal(computeRecall(sources, ev.renderedTexts).recall, 0);
});

test('AIR1 A9 重叠=0 不放宽：高交叠异文对 → textOverlapCount>0', () => {
  const ev = deriveAir1TextEvidence({
    renderedText: [
      { text: '开始游戏', rect: [100, 100, 200, 40], source: 'webgl' },
      { text: '皇室战争', rect: [180, 112, 200, 40], source: 'webgl' },
    ],
  });
  const texts = evaluateAir1Texts([], ev, '', DEFAULT_GATE_THRESHOLDS);
  assert.ok(texts.textOverlapCount > 0);
  assert.ok(countTextOverlaps(ev.renderedTexts).textOverlapCount > 0);
});

// ---- 像素门 tol24 ----
test('AIR1 A10 像素门好样例：同图 diffRatio=0 pass；阈值钉住 tol24/diffRatioMax/meanAbsMax', () => {
  assert.deepEqual({ ...AIR1_PIXEL_DEFAULTS }, { tolerance: 24, diffRatioMax: 0.02, meanAbsMax: 4 });
  assert.equal(DEFAULT_GATE_THRESHOLDS.air1Tolerance, 24);
  assert.equal(DEFAULT_GATE_THRESHOLDS.air1DiffRatioMax, 0.02);
  assert.equal(DEFAULT_GATE_THRESHOLDS.air1MeanAbsMax, 4);
  const img = solidImage(64, 48, [30, 32, 40]);
  const r = evaluateAir1PixelDiff(img, solidImage(64, 48, [30, 32, 40]), DEFAULT_GATE_THRESHOLDS);
  assert.equal(r.pass, true, JSON.stringify(r.reasons));
  assert.equal(r.metrics.diffRatio, 0);
  assert.equal(r.metrics.tolerance, 24);
  // 与 computeVisualDiff 直调同口径（复用证据）
  const direct = computeVisualDiff(img, solidImage(64, 48, [30, 32, 40]), { tolerance: 24 });
  assert.equal(r.metrics.diffRatio, direct.diffRatio);
  assert.equal(r.metrics.inkMass, direct.inkMass);
  assert.equal(r.metrics.maxDelta, direct.maxChannelDiff);
});

test('AIR1 A11 像素门负例：白屏（整帧纯白 vs 原版深色）→ diffRatio=1 pass=false；小错位带可过', () => {
  const orig = solidImage(128, 96, [20, 24, 30]);
  paintRect(orig, 40, 30, 48, 20, [230, 200, 60]);
  const blank = solidImage(128, 96, [255, 255, 255]);
  const rBlank = evaluateAir1PixelDiff(orig, blank, DEFAULT_GATE_THRESHOLDS);
  assert.equal(rBlank.pass, false);
  assert.ok(rBlank.reasons.some((s) => s.includes('diffRatio')));
  assert.ok(rBlank.metrics.diffRatio > 0.5);
  // 仅改 1% 像素（<=24 容忍外的少量差异）应过门（证明门不是恒红）
  const near = solidImage(128, 96, [20, 24, 30]);
  paintRect(near, 40, 30, 48, 20, [230, 200, 60]);
  paintRect(near, 0, 0, 4, 4, [200, 10, 10]); // 16px / 12288 ≈ 0.13%
  const rNear = evaluateAir1PixelDiff(orig, near, DEFAULT_GATE_THRESHOLDS);
  assert.equal(rNear.pass, true, JSON.stringify(rNear.reasons));
});

test('AIR1 A12 tol 防放水：传 air1Tolerance=200 被夹回 24（度量口径不可借 tol 放宽）', () => {
  const orig = solidImage(64, 48, [0, 0, 0]);
  const air = solidImage(64, 48, [100, 100, 100]); // delta=100：tol24 计 diff，tol200 不计
  const r = evaluateAir1PixelDiff(orig, air, { ...DEFAULT_GATE_THRESHOLDS, air1Tolerance: 200 });
  assert.equal(r.metrics.tolerance, 24);
  assert.ok(r.tolNote && r.tolNote.includes('夹回'));
  assert.equal(r.pass, false, 'delta=100 在 tol24 下整帧 diff 必须红');
  assert.equal(r.metrics.diffRatio, 1);
});

test('AIR1 A13 evaluateAir1PixelDiff 尺寸不一致抛错 fail-closed（上层判 boot fail）', () => {
  assert.throws(
    () => evaluateAir1PixelDiff(solidImage(32, 32, [0, 0, 0]), solidImage(16, 32, [0, 0, 0]), DEFAULT_GATE_THRESHOLDS),
    /size mismatch/,
  );
});

// ---- evaluateCaseGate AIR1 分支 ----
function air1GoodMetrics(overrides = {}) {
  return {
    adapterKind: 'air1',
    bootPrecheckPass: true,
    bootError: null,
    auditPageErrors: [],
    recall: 1,
    fabricatedTexts: [],
    textOverlapCount: 0,
    duplicateRenderedCount: 0,
    comparableRatio: 1,
    emptyRenderedText: false,
    degradedSnapshot: false,
    pageErrorsAfterClick: 0,
    air1PixelDiff: { pass: true, reasons: [], diffRatio: 0.001, meanAbsDiff: 0.5 },
    air1FlowPass: true,
    ...overrides,
  };
}

test('AIR1 A14 evaluateCaseGate AIR1 好样例 pass=true（旧 paint/blob/area 缺失不误伤 AIR1）', () => {
  const ev = evaluateCaseGate(air1GoodMetrics());
  assert.equal(ev.pass, true, JSON.stringify(ev.reasons));
  assert.equal(ev.checks.air1BootPass, true);
  assert.equal(ev.checks.air1TextPass, true);
  assert.equal(ev.checks.air1PixelPass, true);
  assert.equal(ev.checks.air1FlowPass, true);
});

test('AIR1 A15 AIR1 负例集：无 ready（bootPrecheck=false）/页面报错/空文本/像素红/flow null 全 fail', () => {
  const noBoot = evaluateCaseGate(air1GoodMetrics({ bootPrecheckPass: false }));
  assert.equal(noBoot.pass, false);
  assert.equal(noBoot.checks.air1BootPass, false);

  const pageErr = evaluateCaseGate(air1GoodMetrics({ auditPageErrors: ['boom'] }));
  assert.equal(pageErr.pass, false);
  assert.ok(pageErr.reasons.some((r) => r.includes('页面报错')));

  const emptyText = evaluateCaseGate(air1GoodMetrics({ emptyRenderedText: true, recall: 0, degradedSnapshot: true }));
  assert.equal(emptyText.pass, false);
  assert.ok(emptyText.reasons.some((r) => r.includes('为空')));

  const pixRed = evaluateCaseGate(air1GoodMetrics({
    air1PixelDiff: { pass: false, reasons: ['AIR1 tol24 diffRatio 0.5 > 0.02'], diffRatio: 0.5, meanAbsDiff: 40 },
  }));
  assert.equal(pixRed.pass, false);
  assert.equal(pixRed.checks.air1PixelPass, false);

  const noPix = evaluateCaseGate(air1GoodMetrics({ air1PixelDiff: null }));
  assert.equal(noPix.pass, false);
  assert.equal(noPix.checks.air1PixelPass, false);

  const flowNull = evaluateCaseGate(air1GoodMetrics({ air1FlowPass: null }));
  assert.equal(flowNull.pass, false);
  assert.equal(flowNull.checks.air1FlowPass, null);
  assert.ok(flowNull.reasons.some((r) => r.includes('notApplicable')));

  const flowFalse = evaluateCaseGate(air1GoodMetrics({ air1FlowPass: false, air1FlowReason: '签名未变' }));
  assert.equal(flowFalse.pass, false);
  assert.equal(flowFalse.checks.air1FlowPass, false);
});

test('M155 A16 missing-adapter fail-closed：无 adapterKind / overlay 指标一律红，不回退旧口径', () => {
  const noAdapter = evaluateCaseGate({
    recall: 1, fabricatedTexts: [], textOverlapCount: 0,
    paintRatio: 0.01, blobMax: 10, comparableRatio: 1,
    degradedSnapshot: false, pageErrorsAfterClick: 0,
  });
  assert.equal(noAdapter.pass, false);
  assert.ok(noAdapter.reasons.some((r) => r.includes('missing-adapter')));
  assert.equal(noAdapter.checks.air1BootPass, false);
  assert.equal(noAdapter.checks.air1TextPass, false);
  assert.equal(noAdapter.checks.air1PixelPass, false);
  assert.equal(noAdapter.checks.air1FlowPass, null);

  const overlayKind = evaluateCaseGate({
    adapterKind: 'overlay', recall: 1, fabricatedTexts: [], textOverlapCount: 0,
    paintRatio: 0.01, blobMax: 10, comparableRatio: 1, degradedSnapshot: false,
  });
  assert.equal(overlayKind.pass, false);
  assert.ok(overlayKind.reasons.some((r) => r.includes('missing-adapter')));
});

// ---- 阈值只准收紧 ----
test('AIR1 A17 阈值只准收紧：air1DiffRatioMax/air1MeanAbsMax 放宽被夹回，收紧生效', () => {
  const relaxed = resolveGateThresholds({ air1DiffRatioMax: 0.5, air1MeanAbsMax: 99 });
  assert.equal(relaxed.thresholds.air1DiffRatioMax, 0.02);
  assert.equal(relaxed.thresholds.air1MeanAbsMax, 4);
  assert.ok(relaxed.notes.length >= 2);
  const tightened = resolveGateThresholds({ air1DiffRatioMax: 0.005 });
  assert.equal(tightened.thresholds.air1DiffRatioMax, 0.005);
  assert.equal(DEFAULT_GATE_THRESHOLDS.recallMin, 0.98, 'recall 阈值不放宽');
  assert.equal(DEFAULT_GATE_THRESHOLDS.comparableAreaMinRatio, 1, '整帧对拍下限恒 1');
});

test('AIR1 A17b air1Tolerance 经 resolve 夹回/透传均不改变 evaluate 口径（恒 24）', () => {
  const r = resolveGateThresholds({ air1Tolerance: 200 });
  assert.equal(r.thresholds.air1Tolerance, 200, 'resolve 层透传（度量口径字段）');
  const orig = solidImage(32, 32, [0, 0, 0]);
  const air = solidImage(32, 32, [100, 100, 100]);
  const px = evaluateAir1PixelDiff(orig, air, r.thresholds);
  assert.equal(px.metrics.tolerance, 24, 'evaluate 层只认 24，防借 tol 放水');
  assert.equal(px.pass, false);
});

// ---- AIR1 文本证据只认 renderedText（旧 merge 级序已退役）----
test('M155 A18 deriveAir1TextEvidence：只认 renderedText 数组，契约外项强制 webgl', () => {
  const ev = deriveAir1TextEvidence({
    renderedText: [{ text: '开始游戏', rect: [1, 2, 3, 4], source: 'webgl' }],
    domTexts: [{ text: '不应出现', rect: [0, 0, 1, 1], source: 'dom' }],
  });
  assert.equal(ev.snapshotLevel, 'renderedText');
  assert.equal(ev.degraded, false);
  assert.deepEqual(ev.renderedTexts.map((t) => t.text), ['开始游戏']);
  assert.equal(ev.webglTexts.length, 1);
  const missing = deriveAir1TextEvidence({ renderedText: null, domTexts: [{ text: 'x', rect: [0, 0, 1, 1] }] });
  assert.equal(missing.degraded, true);
  assert.equal(missing.emptyRenderedText, true);
  assert.equal(missing.renderedTexts.length, 0, 'DOM 文本不得进入 AIR1 证据');
});

// ---- collect 快照：refresh 语义由 collectAir1SnapshotInPage 保持 ----
test('M155 A19 collectAir1SnapshotInPage refresh 语义：ready 时先 refresh 再重读被替换的 adapter 对象', async () => {
  const savedWindow = globalThis.window;
  const savedDocument = globalThis.document;
  const savedNodeFilter = globalThis.NodeFilter;
  globalThis.NodeFilter = { SHOW_TEXT: 4, FILTER_REJECT: 2, FILTER_ACCEPT: 1 };
  globalThis.window = {
    __auditAdapter: {
      ready: true, kind: 'air1-webgl2', schema: 'audit-air1-adapter/1', error: null,
      renderedText: [{ text: '开始游戏', rect: [520, 640, 240, 56], source: 'webgl' }],
      refresh() {
        globalThis.window.__auditAdapter = {
          ready: true, kind: 'air1-webgl2', schema: 'audit-air1-adapter/1', error: null,
          renderedText: [{ text: '开始闯关', rect: [100, 200, 80, 25], source: 'webgl' }],
          refresh: globalThis.window.__auditAdapter.refresh,
        };
      },
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  };
  globalThis.document = {
    body: { nodeType: 1 },
    documentElement: { dataset: { auditAdapterState: 'ready' } },
    createTreeWalker: () => ({ nextNode: () => null }),
    getElementById: () => ({ id: 'air-canvas' }),
  };
  try {
    const air1Snap = await collectAir1SnapshotInPage();
    assert.deepEqual(air1Snap.renderedText, [{ text: '开始闯关', rect: [100, 200, 80, 25], source: 'webgl' }],
      'refresh 后必须重读 window.__auditAdapter 而非旧引用');
    assert.equal(air1Snap.kind, 'air1-webgl2');
    assert.equal(air1Snap.schema, 'audit-air1-adapter/1');
    assert.equal(air1Snap.datasetState, 'ready');
    assert.equal(air1Snap.hasAirCanvas, true);
    assert.equal(air1Snap.error, null);

    globalThis.window.__auditAdapter = {
      ready: false, kind: 'air1-webgl2', schema: 'audit-air1-adapter/1', error: null,
      renderedText: [],
      refresh() { throw new Error('must not call when not ready'); },
    };
    const notReady = await collectAir1SnapshotInPage();
    assert.deepEqual(notReady.renderedText, [], 'ready=false 时不调用 refresh');
  } finally {
    if (savedWindow === undefined) delete globalThis.window; else globalThis.window = savedWindow;
    if (savedDocument === undefined) delete globalThis.document; else globalThis.document = savedDocument;
    if (savedNodeFilter === undefined) delete globalThis.NodeFilter; else globalThis.NodeFilter = savedNodeFilter;
  }
});

// ---- flow 映射纯函数 ----
test('AIR1 A20 flow 文案映射：9 款每步 text 非空、expectText 非空，resolveFlowStepText/expectText 解析正确', () => {
  const ids = Object.keys(FLOW_CASES);
  assert.equal(ids.length, 9);
  for (const id of ids) {
    const flow = FLOW_CASES[id];
    assert.equal(typeof flow.expectText, 'string', `${id} expectText 须非空`);
    assert.ok(flow.expectText.trim().length > 0);
    for (const step of flow.steps) {
      assert.equal(typeof step.text, 'string', `${id} step.text 须非空: ${JSON.stringify(step)}`);
      assert.ok(step.text.trim().length > 0);
      assert.equal(resolveFlowStepText(step), step.text);
    }
    assert.equal(resolveFlowExpectText(flow), flow.expectText);
  }
  // 无 text 时 selector 启发式兜底
  assert.equal(resolveFlowStepText({ selector: '#tutorial-start' }), '教程开始');
  assert.equal(resolveFlowStepText({ selector: '#btn-campaign' }), '战役模式');
  assert.equal(resolveFlowStepText({ selector: '.some-unknown' }), null);
  assert.equal(resolveFlowExpectText({ expect: { visible: ['#hud'] } }), '暂停');
});

test('AIR1 A21 findAir1ClickablePoint：精确优先于包含，rect 中心正确；无命中返回 null', () => {
  const rt = [
    { text: '开始游戏大厅', rect: [0, 0, 200, 40], source: 'webgl' },
    { text: '开始游戏', rect: [520, 640, 240, 56], source: 'webgl' },
  ];
  const hit = findAir1ClickablePoint(rt, '开始游戏');
  assert.deepEqual({ x: hit.x, y: hit.y }, { x: 640, y: 668 });
  assert.equal(hit.text, '开始游戏');
  assert.equal(findAir1ClickablePoint(rt, '不存在的文案'), null);
  assert.equal(findAir1ClickablePoint(null, '开始游戏'), null);
  assert.equal(renderedTextContains(rt, '开始游戏'), true);
  assert.equal(renderedTextContains(rt, '暂停'), false);
  assert.equal(renderedTextSignature(rt).includes('开始游戏'), true);
});

// ---- 合成浏览器 runAir1GameFlow ----
async function createAir1SyntheticBrowser(initialRenderedText, onClick) {
  const vm = await import('node:vm');
  const calls = { clicks: [] };
  const state = {
    __auditAdapter: {
      ready: true, kind: 'air1-webgl2', schema: 'audit-air1-adapter/1', error: null,
      renderedText: JSON.parse(JSON.stringify(initialRenderedText)),
    },
  };
  const sandbox = {
    window: state,
    document: {
      documentElement: { dataset: { auditAdapterState: 'ready' } },
      getElementById: (id) => (id === 'air-canvas' ? { id } : null),
      querySelector: () => null,
      body: { classList: [] },
    },
  };
  sandbox.window.document = sandbox.document;
  const evalInPage = (fn, arg) => {
    const fnSrc = `(${fn.toString()})`;
    const script = arg === undefined ? `${fnSrc}()` : `${fnSrc}(${JSON.stringify(arg)})`;
    return vm.runInNewContext(script, sandbox);
  };
  const pageListeners = [];
  const page = {
    on(evt, fn) { if (evt === 'pageerror') pageListeners.push(fn); },
    off(evt, fn) {
      const idx = pageListeners.indexOf(fn);
      if (idx >= 0) pageListeners.splice(idx, 1);
    },
    async goto() {},
    async waitForTimeout() {},
    async waitForFunction(fn, arg, opts = {}) {
      const deadline = Date.now() + Math.min(opts && opts.timeout ? opts.timeout : 1000, 250);
      for (;;) {
        let value = false;
        try { value = evalInPage(fn, arg); } catch { value = false; }
        if (value) return value;
        if (Date.now() > deadline) throw new Error('synthetic waitForFunction timeout');
        await new Promise((r) => setTimeout(r, 3));
      }
    },
    async evaluate(fn, arg) { return evalInPage(fn, arg); },
    mouse: {
      async click(x, y) {
        calls.clicks.push({ x, y });
        if (onClick) onClick(state, x, y);
      },
    },
  };
  const context = {
    async addInitScript() {},
    async newPage() { return page; },
    async close() {},
  };
  const browser = {
    async newContext(opts) { calls.lastContextOpts = opts; return context; },
  };
  return { browser, calls, state };
}

test('AIR1 A22 合成浏览器 runAir1GameFlow：文案 rect 中心真实点击 + 签名变化 + expectText 出现 → pass', async () => {
  const { browser, calls } = await createAir1SyntheticBrowser(
    [{ text: '开始奔跑', rect: [200, 300, 240, 56], source: 'webgl' }],
    (state, x, y) => {
      assert.equal(x, 320);
      assert.equal(y, 328);
      state.__auditAdapter.renderedText = [
        { text: '暂停', rect: [10, 10, 80, 30], source: 'webgl' },
        { text: '第1圈', rect: [100, 10, 120, 30], source: 'webgl' },
      ];
    },
  );
  const res = await runAir1GameFlow(
    browser,
    { auditUrl: 'http://synthetic/audit/metro-dash/index.html', bootTimeoutMs: 25000 },
    FLOW_CASES['metro-dash'],
    'metro-dash',
  );
  assert.equal(res.flowPass, true, `AIR1 合成正例应通过，实得 reason=${res.reason} failed=${JSON.stringify(res.failed)}`);
  assert.equal(res.stepsRun, 1);
  assert.deepEqual(calls.clicks, [{ x: 320, y: 328 }]);
  assert.equal(res.expectTextSeen, true);
  assert.equal(res.notApplicable, false);
});

test('AIR1 A23 合成浏览器：点击后签名不变 / 文案找不到 / pageerror 均 fail-closed 不伪造', async () => {
  // 签名不变（onClick 不改 renderedText）
  const noChange = await createAir1SyntheticBrowser(
    [{ text: '开始奔跑', rect: [200, 300, 240, 56], source: 'webgl' }],
    null,
  );
  const resNoChange = await runAir1GameFlow(
    noChange.browser,
    { auditUrl: 'http://synthetic/audit/metro-dash/index.html' },
    FLOW_CASES['metro-dash'],
    'metro-dash',
  );
  assert.equal(resNoChange.flowPass, false);
  assert.ok(resNoChange.reason.includes('未变化'));

  // 文案找不到（renderedText 无目标）
  const missing = await createAir1SyntheticBrowser(
    [{ text: '无关文案', rect: [200, 300, 240, 56], source: 'webgl' }],
    null,
  );
  const resMissing = await runAir1GameFlow(
    missing.browser,
    { auditUrl: 'http://synthetic/audit/metro-dash/index.html' },
    FLOW_CASES['metro-dash'],
    'metro-dash',
  );
  assert.equal(resMissing.flowPass, false);
  assert.ok(resMissing.reason.includes('未在 renderedText'));
  assert.equal(missing.calls.clicks.length, 0, '找不到文案不得点击');

  // 无 text 字段且无启发式 → notApplicable
  const unmapped = await runAir1GameFlow(
    noChange.browser,
    { auditUrl: 'http://synthetic/audit/x/index.html' },
    { steps: [{ selector: '.unknown-widget' }], expect: { visible: ['#hud'] } },
    'metro-dash',
  );
  assert.equal(unmapped.flowPass, false);
  assert.equal(unmapped.notApplicable, true);
});

test('AIR1 A24 air1.mjs 浏览器侧函数无 eval/new Function 且零 DOM selector 查询（flow 只认 renderedText）', () => {
  const srcPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tools/visual-regression/air1.mjs');
  const src = fs.readFileSync(srcPath, 'utf8');
  assert.equal(new RegExp('\\beval\\s*\\(').test(src), false);
  assert.equal(new RegExp('\\bnew\\s+Function\\s*\\(').test(src), false);
  assert.equal(src.includes('querySelector'), false, 'AIR1 探针不得查 DOM selector');
  assert.equal(src.includes('visibility'), false, 'AIR1 模块不得隐藏 canvas（禁止 visibility:hidden 旧步）');
});

test('AIR1 A25 动态 import air1.mjs 无副作用（干净临时目录子进程可加载）', async () => {
  const os = await import('node:os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'air1-clean-import-'));
  try {
    const toolPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tools/visual-regression/air1.mjs');
    const script = `import(${JSON.stringify(new URL(`file://${toolPath.replace(/\\/g, '/')}`).href)}).then((m) => { console.log('LOADED', m.AIR1_PIXEL_DEFAULTS.tolerance); }).catch((e) => { console.error(e); process.exit(9); });`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: tmp, encoding: 'utf8', timeout: 15000,
    });
    assert.equal(r.status, 0, `子进程应自行退出 exit 0，实得 status=${r.status} stderr=${r.stderr}`);
    assert.ok(String(r.stdout).includes('LOADED 24'), String(r.stdout));
    assert.deepEqual(fs.readdirSync(tmp), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
