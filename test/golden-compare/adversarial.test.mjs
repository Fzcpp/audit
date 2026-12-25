import test from 'node:test';
import assert from 'node:assert/strict';

import {
  resolveThresholds,
  computePaintBlob,
  computeInkShift,
  compareBoxTree,
  evaluateGolden,
  resolveModeTextSource,
} from '../../tools/golden-compare/compare-metrics.mjs';
import { parseArgs, runCompare, main, USAGE } from '../../tools/golden-compare/run-golden-compare.mjs';

function makePng(width, height, fill = [255, 255, 255, 255]) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = fill[0]; data[i * 4 + 1] = fill[1]; data[i * 4 + 2] = fill[2]; data[i * 4 + 3] = fill[3];
  }
  return { width, height, data };
}
function setPx(png, x, y, rgba) {
  const at = (y * png.width + x) * 4;
  png.data[at] = rgba[0]; png.data[at + 1] = rgba[1]; png.data[at + 2] = rgba[2]; png.data[at + 3] = rgba[3] ?? 255;
}
function fillRect(png, x0, y0, w, h, rgba) {
  for (let y = y0; y < y0 + h; y += 1) for (let x = x0; x < x0 + w; x += 1) setPx(png, x, y, rgba);
}
function clonePng(png) { return { width: png.width, height: png.height, data: new Uint8Array(png.data) }; }
const stubCount = (a, b, o, w, h) => {
  let n = 0;
  for (let i = 0; i < w * h; i += 1) if (a[i * 4] !== b[i * 4] || a[i * 4 + 1] !== b[i * 4 + 1] || a[i * 4 + 2] !== b[i * 4 + 2]) n += 1;
  return n;
};

test('对抗：阈值宽松别名在主名更严时也拒绝（paintMax/blob/ink/boxTolerance 别名不被静默忽略）', () => {
  assert.throws(() => resolveThresholds({ paintMax: 0.001, threshold: 0.01 }), RangeError);
  assert.throws(() => resolveThresholds({ blobMax: 8, blob: 100 }), RangeError);
  assert.throws(() => resolveThresholds({ inkMax: 0.2, ink: 1 }), RangeError);
  assert.throws(() => resolveThresholds({ boxTolerancePx: 0.2, tolerance: 3 }), RangeError);
  assert.throws(() => resolveThresholds({ inkMassMax: 0.05, inkMass: 0.2 }), RangeError);
  // 合规双写（两边都在帽内）仍允许：取首个键值
  assert.equal(resolveThresholds({ paintMax: 0.001, threshold: 0.002 }).paintMax, 0.001);
  assert.equal(resolveThresholds({ blobMax: 8, blob: 9 }).blobMax, 8);
  // 单别名宽松照旧拒绝（既有口径回归）
  assert.throws(() => resolveThresholds({ threshold: 0.01 }), RangeError);
});

test('对抗：pixelmatch 非法返回值拒绝判门（负数/小数/NaN/Infinity/超界/字符串）', () => {
  const p = makePng(8, 8, [0, 0, 0, 255]);
  for (const bad of [-5, 1.5, NaN, Infinity, 99999, '3']) {
    assert.throws(() => computePaintBlob(p, p, { pixelmatch: () => bad }), RangeError, `pixelmatch=>${String(bad)}`);
  }
  const ok = computePaintBlob(p, p, { pixelmatch: () => 0 });
  assert.equal(ok.paint, 0);
  // evaluateGolden 经同一校验：负返回值不得洗绿
  const golden = { nodes: [{ path: 'body', layout: [0, 0, 64, 64], lines: [] }] };
  const boxes = { nodes: [{ path: 'body', layout: [0, 0, 64, 64], lines: [] }] };
  const q = makePng(64, 64, [20, 30, 40, 255]);
  assert.throws(() => evaluateGolden({ golden, referencePng: q, actualPng: clonePng(q), candidateBoxes: boxes, pixelmatch: () => -100 }), RangeError);
});

test('对抗：重复 path 判失败且计数不为负（黄金侧与候选侧重复均拒绝，后到者不得洗绿）', () => {
  const one = { path: 'body/div[1]', layout: [10, 20, 100, 40], lines: [{ text: 'A' }] };
  const goldenDup = { nodes: [{ ...one }, { ...one }] };
  const candOne = { nodes: [{ ...one }] };
  const r1 = compareBoxTree(goldenDup, candOne);
  assert.equal(r1.onlyReference, 0, '重复黄金 path 不得出现负 onlyReference');
  assert.deepEqual(r1.duplicateGoldenPaths, ['body/div[1]']);
  assert.equal(r1.pass, false);

  const goldenOne = { nodes: [{ ...one }] };
  const candGoodThenBad = { nodes: [{ ...one }, { path: 'body/div[1]', layout: [99, 20, 100, 40], lines: [{ text: 'A' }] }] };
  const r2 = compareBoxTree(goldenOne, candGoodThenBad);
  assert.deepEqual(r2.duplicateCandidatePaths, ['body/div[1]']);
  assert.equal(r2.pass, false, '候选重复（先对后错）不得 pass');

  const candBadThenGood = { nodes: [{ path: 'body/div[1]', layout: [99, 20, 100, 40], lines: [{ text: 'A' }] }, { ...one }] };
  const r3 = compareBoxTree(goldenOne, candBadThenGood);
  assert.equal(r3.mismatches, 0, '后到者胜出时盒差可为 0');
  assert.equal(r3.pass, false, '但重复本身判失败，先错后对不得靠覆盖洗绿');

  // evaluateGolden 聚合重复候选为 structure fail
  const ref = makePng(64, 64, [20, 30, 40, 255]);
  const golden = { nodes: [{ path: 'body', layout: [0, 0, 64, 64], lines: [] }] };
  const dupBoxes = { nodes: [{ path: 'body', layout: [0, 0, 64, 64], lines: [] }, { path: 'body', layout: [0, 0, 64, 64], lines: [] }] };
  const agg = evaluateGolden({ golden, referencePng: ref, actualPng: clonePng(ref), candidateBoxes: dupBoxes, pixelmatch: () => 0 });
  assert.equal(agg.pass, false);
  assert.ok(agg.reasons.includes('structure'));
});

test('对抗：布局非有限/非数值/缺分量判 mismatch 不放行（NaN 布局不得 PASS）', () => {
  const withGolden = (layout) => ({ nodes: [{ path: 'body/div[1]', layout, lines: [] }] });
  const cand = { nodes: [{ path: 'body/div[1]', layout: [10, 20, 100, 40], lines: [] }] };
  for (const badLayout of [[NaN, 20, 100, 40], ['10', 20, 100, 40], [10, 20, 100], [10, 20, undefined, 40], [null, 20, 100, 40]]) {
    const r = compareBoxTree(withGolden(badLayout), cand);
    assert.equal(r.pass, false, `badLayout=${JSON.stringify(badLayout)}`);
    assert.equal(r.mismatches, 1);
    assert.equal(r.mismatchDetails[0].invalidLayout, true);
  }
  // 正常整数/小数布局仍 pass（无回归）
  const ok = compareBoxTree(cand, cand);
  assert.equal(ok.pass, true);
});

test('对抗：两侧空白 textRect 不得误报 shiftWorst=4；单侧有墨仍判位移失败', () => {
  const blank = makePng(60, 40, [255, 255, 255, 255]);
  const rBlank = computeInkShift({ nodes: [{ path: 'p', textRects: [[10, 10, 30, 18]] }] }, blank, { referencePng: clonePng(blank), text: true });
  assert.equal(rBlank.shiftWorst, 0, '两侧空白：位移应为 0');
  assert.equal(rBlank.pass, true);
  assert.equal(rBlank.samples[0].worst, 0);

  const refInk = makePng(60, 40, [255, 255, 255, 255]);
  fillRect(refInk, 12, 12, 3, 12, [0, 0, 0, 255]); fillRect(refInk, 20, 13, 4, 11, [0, 0, 0, 255]); fillRect(refInk, 30, 12, 2, 12, [0, 0, 0, 255]);
  const actBlank = makePng(60, 40, [255, 255, 255, 255]);
  const rMissing = computeInkShift({ nodes: [{ path: 'p', textRects: [[10, 10, 30, 18]] }] }, actBlank, { referencePng: refInk, text: true });
  assert.ok(rMissing.shiftWorst > 0.5, '参考有墨、候选空白（丢字）须超 ink 门');
  assert.equal(rMissing.pass, false);

  const rExtra = computeInkShift({ nodes: [{ path: 'p', textRects: [[10, 10, 30, 18]] }] }, refInk, { referencePng: actBlank, text: true });
  assert.ok(rExtra.shiftWorst > 0.5, '参考空白、候选有墨（多字）须超 ink 门');
  assert.equal(rExtra.pass, false);
});

test('对抗：明数组 data 静默吞值拒绝（须为 Uint8Array/Uint8ClampedArray）', () => {
  const good = makePng(4, 4, [255, 255, 255, 255]);
  const plain = { width: 4, height: 4, data: new Array(64).fill(255) };
  assert.throws(() => computePaintBlob(plain, good, { pixelmatch: stubCount }), TypeError);
  const filled = makePng(4, 4, [255, 255, 255, 255]);
  filled.data = new Array(64).fill(255);
  filled.data[0] = 999;
  assert.throws(() => computePaintBlob(filled, good, { pixelmatch: stubCount }), TypeError);
  // TypedArray 视图（含 byteOffset 子数组）仍可用
  const big = new Uint8Array(1000); big.fill(255);
  const view = { width: 4, height: 4, data: big.subarray(100, 164) };
  const r = computePaintBlob(view, good, { pixelmatch: stubCount });
  assert.equal(r.paint, 0);
});

test('对抗：mode 空串拒绝而非降级 conformance（非法模式诚实抛错）', () => {
  const ref = makePng(64, 64, [20, 30, 40, 255]);
  const golden = { nodes: [{ path: 'body', layout: [0, 0, 64, 64], lines: [] }] };
  assert.throws(() => evaluateGolden({ golden, referencePng: ref, actualPng: clonePng(ref), candidateBoxes: golden, pixelmatch: () => 0, mode: '' }), RangeError);
  // 未传 mode 默认 golden 仍可用（既有口径无回归）
  const r = evaluateGolden({ golden, referencePng: ref, actualPng: clonePng(ref), candidateBoxes: golden, pixelmatch: () => 0 });
  assert.equal(r.mode, 'golden');
  assert.equal(r.pass, true);
});

test('对抗：CLI parseArgs 缺值/非法数显式报错；USAGE 不再宣传未实现开关', () => {
  assert.throws(() => parseArgs(['--reference']), /缺少值/);
  assert.throws(() => parseArgs(['--reference', '--golden', 'g.json']), /缺少值/);
  assert.throws(() => parseArgs(['--wait-ms', 'abc']), /--wait-ms/);
  assert.throws(() => parseArgs(['--timeout-ms', '0']), /--timeout-ms/);
  assert.throws(() => parseArgs(['--reference-fresh']), /未知参数/);
  assert.ok(!USAGE.includes('reference-fresh'), '帮助文案不得再宣传未实现的 --reference-fresh');
  // 正常形式无回归
  const cfg = parseArgs(['--reference', 'a.png', '--mode=golden', '--wait-ms', '120']);
  assert.equal(cfg.reference, 'a.png');
  assert.equal(cfg.mode, 'golden');
  assert.equal(cfg.waitMs, 120);
});

test('对抗补强：冻结输入不被修改、重复调用结果稳定（别名/顺序无关）', () => {
  const ref = makePng(20, 20, [0, 0, 0, 255]);
  const act = clonePng(ref);
  fillRect(act, 5, 5, 4, 4, [255, 255, 255, 255]);
  const beforeA = [...act.data];
  const r1 = computePaintBlob(act, ref, { pixelmatch: stubCount });
  const r2 = computePaintBlob(act, ref, { pixelmatch: stubCount });
  assert.equal(r1.paint, r2.paint);
  assert.equal(r1.largest, r2.largest);
  assert.deepEqual([...act.data], beforeA, '输入 PNG 不得被修改');
  // 冻结合对象：golden/boxes 只读属性
  const golden = Object.freeze({ nodes: Object.freeze([]) });
  assert.equal(resolveThresholds({}).paintMax, 0.005);
  assert.ok(Object.isFrozen(golden));
});

test('R1 P1-A：两侧同色均匀填充 shiftWorst=0（同色均匀不误报位移）', () => {
  const table = { nodes: [{ path: 'p', textRects: [[10, 10, 30, 18]] }] };
  const mk = (rgba) => { const p = makePng(60, 40, [255, 255, 255, 255]); fillRect(p, 10, 10, 30, 18, rgba); return p; };
  const refBlack = mk([0, 0, 0, 255]);
  const rSame = computeInkShift(table, clonePng(refBlack), { referencePng: clonePng(refBlack), text: true });
  assert.equal(rSame.shiftWorst, 0);
  assert.equal(rSame.pass, true);
  const refGray = mk([128, 128, 128, 255]);
  const rGray = computeInkShift(table, clonePng(refGray), { referencePng: clonePng(refGray), text: true });
  assert.equal(rGray.shiftWorst, 0);
  assert.equal(rGray.pass, true);
});

test('R1 P1-A：两侧异色均匀填充须判负（黑 vs 白 / 灰 vs 白，剖面全零不得洗绿）', () => {
  const table = { nodes: [{ path: 'p', textRects: [[10, 10, 30, 18]] }] };
  const mk = (rgba) => { const p = makePng(60, 40, [255, 255, 255, 255]); fillRect(p, 10, 10, 30, 18, rgba); return p; };
  const refBlack = mk([0, 0, 0, 255]);
  const actWhite = makePng(60, 40, [255, 255, 255, 255]);
  const rBW = computeInkShift(table, actWhite, { referencePng: refBlack, text: true });
  assert.ok(rBW.shiftWorst > 0.5, `黑填充 vs 白填充 shiftWorst=${rBW.shiftWorst} 应超 ink 门 0.5`);
  assert.equal(rBW.pass, false);

  const refGray = mk([128, 128, 128, 255]);
  const rGW = computeInkShift(table, actWhite, { referencePng: refGray, text: true });
  assert.ok(rGW.shiftWorst > 0.5, `灰填充 vs 白填充 shiftWorst=${rGW.shiftWorst} 应超 ink 门 0.5`);
  assert.equal(rGW.pass, false);

  // 反向（参考白、候选黑填充）同样判负
  const rWB = computeInkShift(table, refBlack, { referencePng: actWhite, text: true });
  assert.ok(rWB.shiftWorst > 0.5);
  assert.equal(rWB.pass, false);
});

test('R1 P1-A：evaluateGolden 端到端——异色均匀填充经真像素差 pixelmatch 仍须 ink 判负', () => {
  const refBlack = makePng(60, 40, [255, 255, 255, 255]);
  fillRect(refBlack, 10, 10, 30, 18, [0, 0, 0, 255]);
  const actWhite = makePng(60, 40, [255, 255, 255, 255]);
  const golden = { nodes: [{ path: 'body', layout: [0, 0, 60, 40], textRects: [[10, 10, 30, 18]], lines: [] }] };
  const boxes = { nodes: [{ path: 'body', layout: [0, 0, 60, 40], lines: [] }] };
  const r = evaluateGolden({ golden, referencePng: refBlack, actualPng: actWhite, candidateBoxes: boxes, pixelmatch: stubCount });
  assert.equal(r.metrics.paint, 0, 'textRects 遮罩后 paint=0（口径如实）');
  assert.ok(r.metrics.ink > 0.5, `ink 报告不得为 0，实测 ${r.metrics.ink}`);
  assert.equal(r.pass, false);
  assert.ok(r.reasons.includes('ink'));
  // 单侧填充（参考有黑笔画、候选空白）维持既有判负
  const refInk = makePng(60, 40, [255, 255, 255, 255]);
  fillRect(refInk, 12, 12, 3, 12, [0, 0, 0, 255]); fillRect(refInk, 20, 13, 4, 11, [0, 0, 0, 255]);
  const r2 = evaluateGolden({ golden, referencePng: refInk, actualPng: clonePng(actWhite), candidateBoxes: boxes, pixelmatch: stubCount });
  assert.equal(r2.pass, false);
  assert.ok(r2.reasons.includes('ink'));
});

test('R1 P1-B：库层空/非字符串 mode 一律拒绝（resolveModeTextSource + evaluateGolden 含维度不一致路径）', () => {
  const ref = makePng(64, 64, [20, 30, 40, 255]);
  const golden = { nodes: [{ path: 'body', layout: [0, 0, 64, 64], lines: [] }] };
  for (const bad of ['', 0, false, {}]) {
    assert.throws(() => resolveModeTextSource(bad, golden, golden), RangeError, `mode=${String(bad)}`);
  }
  // undefined/null 仍默认 golden（既有兼容口径）
  assert.equal(resolveModeTextSource(undefined, golden, golden).label, 'golden');
  assert.equal(resolveModeTextSource(null, golden, golden).label, 'golden');
  assert.throws(() => evaluateGolden({ golden, referencePng: ref, actualPng: clonePng(ref), candidateBoxes: golden, pixelmatch: () => 0, mode: '' }), RangeError);
  assert.throws(() => evaluateGolden({ golden, referencePng: ref, actualPng: clonePng(ref), candidateBoxes: golden, pixelmatch: () => 0, mode: 0 }), RangeError);
  // 维度不一致时也必须先拒绝非法 mode（不得以 dimensions fail 静默带过）
  const small = makePng(32, 32, [20, 30, 40, 255]);
  assert.throws(() => evaluateGolden({ golden, referencePng: ref, actualPng: small, candidateBoxes: golden, pixelmatch: () => 0, mode: '' }), RangeError);
  const dimFail = evaluateGolden({ golden, referencePng: ref, actualPng: small, candidateBoxes: golden, pixelmatch: () => 0, mode: 'golden' });
  assert.equal(dimFail.pass, false);
  assert.ok(dimFail.reasons.includes('dimensions'));
});

test('R1 P1-B：CLI --mode= / --mode 空串在 parseArgs 层拒绝，不静默降级 golden', () => {
  assert.throws(() => parseArgs(['--mode=']), /--mode/);
  assert.throws(() => parseArgs(['--mode', '']), /--mode/);
  assert.throws(() => parseArgs(['--mode=   ']), /--mode/);
  // 合法模式与未传默认不变
  assert.equal(parseArgs(['--mode=conformance']).mode, 'conformance');
  assert.equal(parseArgs(['--mode', 'golden']).mode, 'golden');
  assert.equal(parseArgs([]).mode, 'golden');
});

test('R1 P1-B：runCompare 直传空 mode 拒绝，main 回用法错误码 2（含维度不一致 PNG）', async (t) => {
  const golden = { nodes: [{ path: 'body', layout: [0, 0, 64, 64], lines: [] }] };
  const ref = makePng(64, 64, [20, 30, 40, 255]);
  for (const badMode of ['', 0]) {
    await assert.rejects(
      () => runCompare({ golden, reference: ref, candidate: clonePng(ref), boxes: golden, pixelmatch: () => 0, mode: badMode }),
      /mode/,
    );
  }
  // 维度不一致时 runCompare 也不得吞空 mode（须抛用法错误而非 dimensions 的静默 fail）
  const small = makePng(32, 32, [20, 30, 40, 255]);
  await assert.rejects(
    () => runCompare({ golden, reference: ref, candidate: small, boxes: golden, pixelmatch: () => 0, mode: '' }),
    /mode/,
  );
  // main 经 parseArgs 拒绝空 mode → 退出码 2
  assert.equal(await main(['--reference', 'a.png', '--golden', 'g.json', '--candidate', 'b.png', '--mode=']), 2);
  assert.equal(await main(['--reference', 'a.png', '--golden', 'g.json', '--candidate', 'b.png', '--mode', '']), 2);
});

test('R1 F2：:: 伪元素重复双侧对称（均不计重复、均不判 fail）；structure reason 不重复', () => {
  const pseudo = { path: 'body::before', layout: [0, 0, 10, 10], lines: [] };
  const body = { path: 'body', layout: [0, 0, 64, 64], lines: [] };
  const rG = compareBoxTree({ nodes: [body, pseudo, { ...pseudo }] }, { nodes: [body, pseudo] });
  assert.deepEqual(rG.duplicateGoldenPaths, []);
  assert.equal(rG.pass, true, '黄金侧 :: 重复不得判 fail（与候选侧对称）');
  const rC = compareBoxTree({ nodes: [body, pseudo] }, { nodes: [body, pseudo, { ...pseudo }] });
  assert.deepEqual(rC.duplicateCandidatePaths, []);
  assert.equal(rC.pass, true, '候选侧 :: 重复不得判 fail（与黄金侧对称）');
  // 非 :: 重复仍双侧判 fail（既有口径不变）
  const dup = { path: 'body/div[1]', layout: [1, 2, 3, 4], lines: [] };
  assert.equal(compareBoxTree({ nodes: [dup, { ...dup }] }, { nodes: [dup] }).pass, false);
  assert.equal(compareBoxTree({ nodes: [dup] }, { nodes: [dup, { ...dup }] }).pass, false);
  // 候选侧缺 layout 的同 path 节点与合规节点共存时按可比较盒口径不计重复
  const noLayout = { path: 'body/div[1]', lines: [] };
  const rMix = compareBoxTree({ nodes: [dup] }, { nodes: [noLayout, { ...dup }] });
  assert.deepEqual(rMix.duplicateCandidatePaths, []);
  assert.equal(rMix.pass, true);

  // evaluateGolden：结构问题（重复 + onlyAdapted）齐发时 reasons 不得出现重复 structure
  const ref = makePng(64, 64, [20, 30, 40, 255]);
  const golden = { nodes: [{ path: 'body', layout: [0, 0, 64, 64], lines: [] }] };
  const messy = {
    nodes: [
      { path: 'body', layout: [0, 0, 64, 64], lines: [] },
      { path: 'body', layout: [0, 0, 64, 64], lines: [] },
      { path: 'body/div[9]', layout: [0, 0, 5, 5], lines: [] },
    ],
  };
  const agg = evaluateGolden({ golden, referencePng: ref, actualPng: clonePng(ref), candidateBoxes: messy, pixelmatch: () => 0 });
  assert.equal(agg.pass, false);
  assert.equal(agg.reasons.filter((x) => x === 'structure').length, 1, `reasons=${JSON.stringify(agg.reasons)}`);
  assert.equal(new Set(agg.reasons).size, agg.reasons.length, '所有 reason 标签不得重复');
});
