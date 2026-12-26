import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_GATE_THRESHOLDS,
  evaluateCaseGate,
  findFlatTextRegions,
  countDuplicateRenderedTexts,
} from '../../tools/visual-regression/checks.mjs';
import { collectAuditBadgeClickableInPage } from '../../tools/visual-regression/main-screen-gate.mjs';

function makeImage(w, h, rgb) {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    data[i * 4] = rgb[0];
    data[i * 4 + 1] = rgb[1];
    data[i * 4 + 2] = rgb[2];
    data[i * 4 + 3] = 255;
  }
  return { width: w, height: h, data };
}

function fillRect(img, rect, rgb) {
  const [rx, ry, rw, rh] = rect;
  for (let y = ry; y < ry + rh; y += 1) {
    for (let x = rx; x < rx + rw; x += 1) {
      if (x < 0 || y < 0 || x >= img.width || y >= img.height) continue;
      const i = (y * img.width + x) * 4;
      img.data[i] = rgb[0];
      img.data[i + 1] = rgb[1];
      img.data[i + 2] = rgb[2];
      img.data[i + 3] = 255;
    }
  }
}

function drawStrokes(img, rect, rgb = [16, 32, 15]) {
  const [x, y, w, h] = rect;
  for (let sx = x + 2; sx < x + w - 2; sx += 4) {
    fillRect(img, [sx, y + 2, 2, h - 4], rgb);
  }
}

function goodMetrics(overrides = {}) {
  return {
    recall: 1,
    fabricatedTexts: [],
    textOverlapCount: 0,
    comparableRatio: 0.9,
    paintRatio: 0.001,
    blobMax: 10,
    degradedSnapshot: false,
    pageErrorsAfterClick: 0,
    ...overrides,
  };
}

test('M492 CP2-01 findFlatTextRegions：原版有清晰笔画、Audit 变纯绿块 → 判 1 处文字墨迹丢失', () => {
  const rect = [10, 10, 60, 20];
  const orig = makeImage(100, 60, [166, 225, 92]);
  drawStrokes(orig, rect);
  const audit = makeImage(100, 60, [166, 225, 92]);
  const flat = findFlatTextRegions([{ text: '3D胶囊', rect }], orig, audit);
  assert.equal(flat.length, 1);
  assert.equal(flat[0].text, '3D胶囊');
  assert.ok(flat[0].origSpread >= 60);
  assert.ok(flat[0].auditSpread < 18 && flat[0].auditStdDev < 4);
});

test('M492 CP2-02 findFlatTextRegions：Audit 同样保留笔画 → 不误报', () => {
  const rect = [10, 10, 60, 20];
  const orig = makeImage(100, 60, [166, 225, 92]);
  drawStrokes(orig, rect);
  const audit = makeImage(100, 60, [166, 225, 92]);
  drawStrokes(audit, [10, 11, 60, 20], [20, 40, 18]);
  assert.equal(findFlatTextRegions([{ text: '3D胶囊', rect }], orig, audit).length, 0);
});

test('M492 CP2-03 findFlatTextRegions：原版本身无清晰笔画（平滑渐变/模糊）→ 不要求 Audit 有墨迹', () => {
  const orig = makeImage(100, 60, [120, 120, 120]);
  const audit = makeImage(100, 60, [120, 120, 120]);
  assert.equal(findFlatTextRegions([{ text: '平滑背景', rect: [10, 10, 40, 20] }], orig, audit).length, 0);
});

test('M492 CP2-04 findFlatTextRegions：过滤过小/过大/越界外/非法 rect 且不越界抛错', () => {
  const orig = makeImage(50, 50, [200, 220, 200]);
  drawStrokes(orig, [0, 0, 50, 50]);
  const audit = makeImage(50, 50, [200, 220, 200]);
  const items = [
    { text: '窄', rect: [0, 0, 4, 20] },
    { text: '矮', rect: [0, 0, 20, 6] },
    { text: '超大', rect: [0, 0, 500, 500] },
    { text: '坏rect', rect: 'oops' },
    { text: 'NaN', rect: [0, 0, NaN, 20] },
    { text: '越界但有交', rect: [-40, -40, 60, 60] },
    null,
  ];
  const flat = findFlatTextRegions(items, orig, audit);
  assert.equal(flat.length, 1);
  assert.equal(flat[0].text, '越界但有交');
  assert.deepEqual(findFlatTextRegions(null, orig, audit), []);
});

test('M492 CP2-05 findFlatTextRegions：支持 minOrigSpread 自定义与部分文字对比度保留', () => {
  const rect = [10, 10, 40, 20];
  const orig = makeImage(80, 40, [180, 200, 180]);
  drawStrokes(orig, rect, [60, 80, 60]);
  const audit = makeImage(80, 40, [180, 200, 180]);
  drawStrokes(audit, rect, [100, 120, 100]);
  assert.equal(findFlatTextRegions([{ text: '测试', rect }], orig, audit).length, 0);
  assert.ok(Array.isArray(findFlatTextRegions([{ text: '测试', rect }], orig, audit, { minOrigSpread: 60 })));
});

test('M492 CP2-06 countDuplicateRenderedTexts：同字同 rect 双 source（中心距 0 被旧重叠豁免）计 1', () => {
  const r = { duplicateCount: 0 };
  void r;
  const res = countDuplicateRenderedTexts([
    { text: '新手指南', rect: [100, 100, 120, 20], source: 'webgl' },
    { text: '新手指南', rect: [100, 100, 120, 20], source: 'dom' },
  ]);
  assert.equal(res.duplicateCount, 1);
  assert.deepEqual(res.samples, ['新手指南']);
});

test('M492 CP2-07 countDuplicateRenderedTexts：不同字相邻/同矩形不计，长度<2 或单字符不计', () => {
  const r = countDuplicateRenderedTexts([
    { text: '开始游戏', rect: [10, 10, 100, 30] },
    { text: '退出游戏', rect: [10, 10, 100, 30] },
    { text: 'A', rect: [200, 10, 30, 30] },
    { text: 'A', rect: [200, 10, 30, 30] },
  ]);
  assert.equal(r.duplicateCount, 0);
});

test('M492 CP2-08 countDuplicateRenderedTexts：擦边重叠比 <0.8 不计，>=0.8 计', () => {
  const a = { text: '开始闯关', rect: [0, 0, 100, 20] };
  assert.equal(countDuplicateRenderedTexts([a, { ...a, rect: [25, 0, 100, 20] }]).duplicateCount, 0);
  assert.equal(countDuplicateRenderedTexts([a, { ...a, rect: [20, 0, 100, 20] }]).duplicateCount, 1);
});

test('M492 CP2-09 countDuplicateRenderedTexts：一方 occluded:true 跳过、规范化空白后相等也计', () => {
  const a = { text: '开始  闯关', rect: [0, 0, 100, 20] };
  const b = { text: '开始 闯关', rect: [0, 0, 100, 20], occluded: true };
  assert.equal(countDuplicateRenderedTexts([a, b]).duplicateCount, 0);
  b.occluded = false;
  assert.equal(countDuplicateRenderedTexts([a, b]).duplicateCount, 1);
  assert.equal(countDuplicateRenderedTexts(null).duplicateCount, 0);
});

test('M492 CP2-10 evaluateCaseGate：旧调用方未传 3 个新字段时三个新检查默认 true 且 pass 不变', () => {
  const th = { ...DEFAULT_GATE_THRESHOLDS };
  assert.equal(th.recallMin, 0.98);
  assert.equal(th.paintRatioMax, 0.08);
  assert.equal(th.blobMaxPixels, 2500);
  const ev = evaluateCaseGate(goodMetrics());
  assert.equal(ev.pass, true);
  assert.equal(ev.checks.textInkPass, true);
  assert.equal(ev.checks.duplicateTextPass, true);
  assert.equal(ev.checks.badgePass, true);
});

test('M492 CP2-11 evaluateCaseGate：flatTextCount>0 → textInkPass=false 且整体 pass=false 并给出原因', () => {
  const ev = evaluateCaseGate(goodMetrics({ flatTextCount: 1, flatTextSamples: [{ text: '3D' }] }));
  assert.equal(ev.checks.textInkPass, false);
  assert.equal(ev.checks.recallPass, true);
  assert.equal(ev.pass, false);
  assert.ok(ev.reasons.some((s) => s.includes('可见文字墨迹丢失')));
});

test('M492 CP2-12 evaluateCaseGate：flatTextCount=0 显式传入 → textInkPass=true 且 pass=true', () => {
  const ev = evaluateCaseGate(goodMetrics({ flatTextCount: 0 }));
  assert.equal(ev.checks.textInkPass, true);
  assert.equal(ev.pass, true);
});

test('M492 CP2-13 evaluateCaseGate：duplicateRenderedCount>0 → duplicateTextPass=false 且整体 fail', () => {
  const ev = evaluateCaseGate(goodMetrics({ duplicateRenderedCount: 19, duplicateRenderedSamples: ['新手指南'] }));
  assert.equal(ev.checks.duplicateTextPass, false);
  assert.equal(ev.pass, false);
  assert.ok(ev.reasons.some((s) => s.includes('重复渲染')));
  assert.equal(evaluateCaseGate(goodMetrics({ duplicateRenderedCount: 0 })).pass, true);
});

test('M492 CP2-14 evaluateCaseGate：badgeClickable=false → badgePass=false 且整体 fail，true 时 pass', () => {
  const bad = evaluateCaseGate(goodMetrics({ badgeClickable: false, badgeClickHitTag: 'SECTION' }));
  assert.equal(bad.checks.badgePass, false);
  assert.equal(bad.pass, false);
  assert.ok(bad.reasons.some((s) => s.includes('badgeClickable=false') && s.includes('SECTION')));
  assert.equal(evaluateCaseGate(goodMetrics({ badgeClickable: true })).checks.badgePass, true);
});

test('M492 CP2-15 evaluateCaseGate：旧阈值硬门（recall/paintRatio/blob/area/overlap/fabricated）依然原样拦截', () => {
  assert.equal(evaluateCaseGate(goodMetrics({ recall: 0.9 })).checks.recallPass, false);
  assert.equal(evaluateCaseGate(goodMetrics({ paintRatio: 0.2 })).checks.paintPass, false);
  assert.equal(evaluateCaseGate(goodMetrics({ blobMax: 5000 })).checks.blobPass, false);
  assert.equal(evaluateCaseGate(goodMetrics({ comparableRatio: 0.2 })).checks.areaPass, false);
  assert.equal(evaluateCaseGate(goodMetrics({ textOverlapCount: 1 })).checks.overlapPass, false);
  assert.equal(evaluateCaseGate(goodMetrics({ fabricatedTexts: [{ text: 'label' }] })).checks.fabricatedPass, false);
});

function makeLinkStub(rect) {
  return {
    tagName: 'A',
    __rect: rect,
    getBoundingClientRect() { return { left: rect[0], top: rect[1], width: rect[2], height: rect[3] }; },
    contains(target) { return target === this; },
  };
}

function makeBadgeStub(link) {
  let hit = null;
  const badge = {
    __setHit(h) { hit = h; },
    querySelector: (sel) => (sel === 'a' ? link : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 20 }),
    contains: (target) => target === badge || target === link || (link && link.contains(target)),
  };
  if (typeof globalThis.document === 'undefined') {
    globalThis.document = { elementFromPoint: () => hit };
  } else {
    globalThis.document.elementFromPoint = () => hit;
  }
  badge.__doc = globalThis.document;
  return badge;
}

test('M492 CP2-16 collectAuditBadgeClickableInPage：无 badge / 链接尺寸为 0 / 被高 z-index 层遮挡均返回 false', async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  try {
    globalThis.document = { getElementById: () => null, elementFromPoint: () => null };
    globalThis.window = { getComputedStyle: () => ({ pointerEvents: 'auto' }) };
    assert.equal((await collectAuditBadgeClickableInPage()).badgeClickable, false);

    const link = makeLinkStub([100, 100, 44, 13]);
    const badge = makeBadgeStub(link);
    globalThis.document = {
      getElementById: (id) => (id === 'audit-ui-badge' ? badge : null),
      elementFromPoint: () => ({ tagName: 'SECTION', id: 'tutorial' }),
    };
    const occluded = await collectAuditBadgeClickableInPage();
    assert.equal(occluded.badgeClickable, false);
    assert.equal(occluded.hitTag, 'SECTION');

    link.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 });
    globalThis.document.elementFromPoint = () => link;
    assert.equal((await collectAuditBadgeClickableInPage()).badgeClickable, false);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('M492 CP2-17 collectAuditBadgeClickableInPage：链接在最上层命中自身为 true；命中 badge 但非链接也算 false', async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  try {
    const link = makeLinkStub([100, 100, 44, 13]);
    const badge = makeBadgeStub(link);
    let hitTarget = link;
    globalThis.document = {
      getElementById: (id) => (id === 'audit-ui-badge' ? badge : null),
      elementFromPoint: () => hitTarget,
    };
    globalThis.window = { getComputedStyle: () => ({ pointerEvents: 'auto' }) };
    const okRes = await collectAuditBadgeClickableInPage();
    assert.equal(okRes.badgeClickable, true);
    assert.equal(okRes.hitTag, 'A');

    hitTarget = badge;
    const badgeCover = await collectAuditBadgeClickableInPage();
    assert.equal(badgeCover.badgeClickable, false, '只有 badge 容器命中但 link.contains(hit) 为 false 必须判不可直接点');
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});
