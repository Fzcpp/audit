/**
 * M201 audit-hit-kernel parity harness: wasm `air_hit_*` namespace (HIT1
 * blob + hit-test traversal) vs the canonical M194 JS oracle
 * (`src/air-input/hit-test.mjs`). Every scene is built from one declarative
 * spec into both a HIT1 blob and a fake JS DOM, then probed through
 * `hitTestDocument` / `collectHitElementsAtPoint` and through the wasm
 * kernel (single hit + path, collectAll hit list + path of topmost hit).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STATUS_OK,
  buildHit1,
  buildParityScene,
  oracleAt,
} from './pack.mjs';
import { EXPECTED_FUNCTION_EXPORTS, EXPECTED_NON_FUNCTION_EXPORTS, loadKernel, makeKernelHandle } from './kernel.mjs';
import {
  DISPLAY,
  POSITION,
  STYLE_U32,
  createStyleRecord,
  writeStyleF32,
  writeStyleU32,
} from '../../src/air-contracts/style-contract.mjs';
import { collectHitElementsAtPoint, hitTestDocument } from '../../src/air-input/hit-test.mjs';

const kernelPromise = loadKernel().then((loaded) => {
  assert.deepEqual(
    WebAssembly.Module.imports(loaded.module),
    [],
    'standalone hit kernel must have 0 imports',
  );
  const names = WebAssembly.Module.exports(loaded.module).map((e) => e.name).sort();
  const expected = [...EXPECTED_FUNCTION_EXPORTS, ...EXPECTED_NON_FUNCTION_EXPORTS].sort();
  assert.deepEqual(names, expected, 'exact air_hit_* export surface');
  return loaded.exports;
});

function box(x, y, w, h, clip) {
  return clip ? { x, y, w, h, clip } : { x, y, w, h };
}

function runParity(kernel, specNodes, probes, label) {
  const { js, hit1 } = buildParityScene(specNodes);
  const handle = kernel.ex.air_hit_session_new();
  assert.notEqual(handle, 0, `${label}: session_new`);
  const setStatus = kernel.setScene(handle, hit1.words);
  assert.equal(setStatus, STATUS_OK, `${label}: set_scene status ${setStatus}`);

  for (const [x, y] of probes) {
    const expected = oracleAt(js, x, y);
    const single = kernel.test(handle, x, y, 0);
    assert.equal(single.status, STATUS_OK, `${label} @(${x},${y}): single status`);
    assert.equal(single.lastStatus, STATUS_OK, `${label} @(${x},${y}): last_status`);
    const gotTarget = single.hits.count > 0 ? single.hits.values[0] : null;
    assert.equal(gotTarget, expected.single ? expected.single.target : null,
      `${label} @(${x},${y}): single target`);
    assert.equal(single.hits.count, gotTarget === null ? 0 : 1,
      `${label} @(${x},${y}): single hit count`);
    const gotPath = single.path.values;
    const expPath = expected.single ? expected.single.path : [];
    assert.deepEqual(gotPath, expPath, `${label} @(${x},${y}): single path`);
    assert.equal(single.path.count, expPath.length, `${label} @(${x},${y}): path count`);
    if (single.hits.count === 0) assert.equal(single.hits.ptr, 0, `${label}: null hits ptr at 0`);
    if (single.path.count === 0) assert.equal(single.path.ptr, 0, `${label}: null path ptr at 0`);

    const collect = kernel.test(handle, x, y, 1);
    assert.equal(collect.status, STATUS_OK, `${label} @(${x},${y}): collect status`);
    assert.deepEqual(collect.hits.values, expected.collect, `${label} @(${x},${y}): collect hits`);
    assert.deepEqual(collect.path.values, expPath, `${label} @(${x},${y}): collect path (topmost)`);
  }
  assert.equal(kernel.ex.air_hit_session_free(handle), STATUS_OK, `${label}: free`);
}

test('parity: overlapping siblings, child above parent, text to element, document root', async () => {
  const ex = await kernelPromise;
  const kernel = makeKernelHandle(ex);
  const scene = [
    { id: 'doc', parent: null, kind: 'document' },
    { id: 'html', parent: 'doc', style: {}, boxes: [box(0, 0, 300, 300)] },
    { id: 'body', parent: 'html', style: {}, boxes: [box(0, 0, 300, 300)] },
    { id: 'back', parent: 'body', style: {}, boxes: [box(0, 0, 100, 100)] },
    { id: 'front', parent: 'body', style: {}, boxes: [box(50, 50, 100, 100)] },
    { id: 'label', parent: 'body', style: {}, boxes: [box(200, 0, 80, 30)] },
    { id: 'txt', parent: 'label', kind: 'text', boxes: [box(200, 0, 80, 30)] },
  ];
  runParity(kernel, scene, [
    [10, 10], [60, 60], [120, 120], [55, 55], [150, 150], [250, 10], [299, 29], [300, 0], [0, 300],
  ], 'overlap');
});

test('parity: z-index, stacking contexts (opacity/isolation/transform), static/flex', async () => {
  const ex = await kernelPromise;
  const kernel = makeKernelHandle(ex);
  const scene = [
    { id: 'body', parent: null, style: {}, boxes: [box(0, 0, 300, 300)] },
    { id: 'ctx', parent: 'body', style: { position: 'relative', zIndex: 5, opacity: 0.5 }, boxes: [box(0, 0, 200, 200)] },
    { id: 'kid', parent: 'ctx', style: { position: 'relative', zIndex: 10 }, boxes: [box(0, 0, 100, 100)] },
    { id: 'sib', parent: 'body', style: { position: 'relative', zIndex: 5 }, boxes: [box(0, 0, 200, 200)] },
    { id: 'neg', parent: 'body', style: { position: 'relative', zIndex: -1 }, boxes: [box(0, 0, 200, 200)] },
    { id: 'staticZ', parent: 'body', style: { zIndex: 5 }, boxes: [box(0, 0, 120, 120)] },
    { id: 'plain', parent: 'body', style: {}, boxes: [box(0, 0, 120, 120)] },
    { id: 'iso', parent: 'body', style: { position: 'relative', isolation: true }, boxes: [box(150, 0, 100, 100)] },
    { id: 'isoKid', parent: 'iso', style: { position: 'relative', zIndex: 10 }, boxes: [box(150, 0, 100, 100)] },
    { id: 'isoSib', parent: 'body', style: { position: 'relative', zIndex: 3 }, boxes: [box(150, 0, 100, 100)] },
    { id: 'flexParent', parent: 'body', style: { display: 'grid' }, boxes: [box(0, 150, 200, 100)] },
    { id: 'flexKid', parent: 'flexParent', style: { zIndex: 5 }, boxes: [box(0, 150, 100, 100)] },
    { id: 'flexSib', parent: 'body', style: {}, boxes: [box(0, 150, 200, 100)] },
    { id: 'tr', parent: 'body', style: { transform: { matrix: [1, 0, 0, 1, 0, 0] }, position: 'relative' }, boxes: [box(200, 150, 80, 80)] },
    { id: 'trKid', parent: 'tr', style: { position: 'relative', zIndex: 10 }, boxes: [box(200, 150, 80, 80)] },
    { id: 'trSib', parent: 'body', style: { position: 'relative', zIndex: 3 }, boxes: [box(200, 150, 80, 80)] },
  ];
  runParity(kernel, scene, [
    [10, 10], [50, 50], [110, 10], [10, 110], [160, 10], [190, 90],
    [10, 160], [160, 160], [210, 160], [240, 190], [120, 120], [280, 280],
  ], 'stacking');
});

test('parity: display none/contents, hidden attr, hidden input, template, rev1 override', async () => {
  const ex = await kernelPromise;
  const kernel = makeKernelHandle(ex);
  const scene = [
    { id: 'body', parent: null, style: {}, boxes: [box(0, 0, 300, 300)] },
    { id: 'under', parent: 'body', style: {}, boxes: [box(0, 0, 100, 100)] },
    { id: 'gone', parent: 'body', style: { display: 'none' }, boxes: [box(0, 0, 100, 100)] },
    { id: 'goneKid', parent: 'gone', style: {}, boxes: [box(0, 0, 100, 100)] },
    { id: 'contents', parent: 'body', style: { display: 'contents' }, boxes: [box(0, 0, 300, 300)] },
    { id: 'inner', parent: 'contents', style: {}, boxes: [box(10, 10, 30, 30)] },
    { id: 'contentsTxt', parent: 'contents', kind: 'text', boxes: [box(60, 10, 30, 30)] },
    { id: 'hidAttr', parent: 'body', hiddenAttr: true, boxes: [box(100, 0, 50, 50)] },
    { id: 'hidAttrSpec', parent: 'body', hiddenAttr: true, style: {}, boxes: [box(100, 0, 50, 50)] },
    { id: 'hidInput', parent: 'body', hiddenInput: true, boxes: [box(150, 0, 50, 50)] },
    { id: 'tpl', parent: 'body', template: true, boxes: [box(200, 0, 50, 50)] },
    { id: 'tplKid', parent: 'tpl', style: {}, boxes: [box(200, 0, 50, 50)] },
    { id: 'revNone', parent: 'body', style: { display: 'block', rev1: { displayOverride: 'none' } }, boxes: [box(0, 100, 60, 60)] },
    { id: 'revContents', parent: 'body', style: { display: 'block', rev1: { displayOverride: 'contents' } }, boxes: [box(0, 100, 60, 60)] },
    { id: 'revContentKid', parent: 'revContents', style: {}, boxes: [box(10, 110, 20, 20)] },
    { id: 'revFlex', parent: 'body', style: { display: 'block', zIndex: 4, rev1: { displayOverride: 'flex' } }, boxes: [box(100, 100, 60, 60)] },
    { id: 'revFlexSib', parent: 'body', style: {}, boxes: [box(100, 100, 60, 60)] },
    { id: 'dno', parent: 'body', displayNoneOverride: true, boxes: [box(200, 100, 60, 60)] },
    { id: 'dnoKid', parent: 'dno', style: {}, boxes: [box(200, 100, 60, 60)] },
  ];
  runParity(kernel, scene, [
    [10, 10], [20, 20], [70, 20], [110, 10], [190, 10], [210, 10],
    [20, 120], [140, 120], [230, 120], [5, 5], [50, 50], [250, 250],
  ], 'display');
});

test('parity: pointer-events / visibility computed inheritance', async () => {
  const ex = await kernelPromise;
  const kernel = makeKernelHandle(ex);
  const scene = [
    { id: 'body', parent: null, style: {}, boxes: [box(0, 0, 300, 200)] },
    { id: 'bottom', parent: 'body', style: {}, boxes: [box(0, 0, 100, 100)] },
    { id: 'overlay', parent: 'body', style: { pointerEvents: 'none' }, boxes: [box(0, 0, 100, 100)] },
    { id: 'peInherit', parent: 'overlay', boxes: [box(0, 0, 100, 100)] },
    { id: 'peAuto', parent: 'overlay', style: { pointerEvents: 'auto' }, boxes: [box(0, 0, 30, 30)] },
    { id: 'hiddenBox', parent: 'body', style: { visibility: 'hidden' }, boxes: [box(120, 0, 100, 100)] },
    { id: 'visKidInherit', parent: 'hiddenBox', boxes: [box(120, 0, 50, 50)] },
    { id: 'visKidVisible', parent: 'hiddenBox', style: { visibility: 'visible' }, boxes: [box(170, 0, 50, 50)] },
    { id: 'collapseBox', parent: 'body', style: { visibility: 'collapse' }, boxes: [box(220, 0, 50, 50)] },
    { id: 'textPE', parent: 'overlay', kind: 'text', boxes: [box(50, 50, 30, 30)] },
    { id: 'textVisOwn', parent: 'hiddenBox', kind: 'text', style: { visibility: 'visible' }, boxes: [box(120, 50, 30, 30)] },
    { id: 'textVisInherit', parent: 'hiddenBox', kind: 'text', boxes: [box(120, 80, 30, 30)] },
    { id: 'textDisplayNone', parent: 'bottom', kind: 'text', style: { display: 'none' }, boxes: [box(0, 0, 50, 50)] },
  ];
  runParity(kernel, scene, [
    [10, 10], [40, 40], [60, 60], [125, 10], [180, 10], [230, 10],
    [130, 60], [130, 90], [10, 90], [50, 90], [70, 70], [90, 10],
  ], 'pointer-visibility');
});

test('parity: clipRect, multi-rect and overflow containing-block escapes', async () => {
  const ex = await kernelPromise;
  const kernel = makeKernelHandle(ex);
  const scene = [
    { id: 'under', parent: null, style: {}, boxes: [box(0, 0, 600, 600)] },
    { id: 'outer', parent: 'under', style: {}, boxes: [box(0, 0, 300, 300, [0, 0, 100, 100])] },
    { id: 'mid', parent: 'outer', style: {}, boxes: [box(0, 0, 300, 300, [50, 50, 100, 100])] },
    { id: 'leaf', parent: 'mid', style: {}, boxes: [box(0, 0, 300, 300)] },
    { id: 'multi', parent: 'under', style: {}, boxes: [box(400, 0, 50, 50), box(460, 0, 50, 50, [460, 0, 50, 50])] },
    { id: 'clipper', parent: 'under', style: { overflow: 'hidden' }, boxes: [box(200, 200, 100, 100)] },
    { id: 'clipperKid', parent: 'clipper', style: { transform: { matrix: [1, 0, 0, 1, 150, 0] } }, boxes: [box(200, 200, 100, 100)] },
    { id: 'ovx', parent: 'under', style: { overflow: 'visible', overflowX: 'hidden', overflowY: 'visible' }, boxes: [box(0, 300, 100, 100)] },
    { id: 'ovxKid', parent: 'ovx', style: {}, boxes: [box(50, 350, 200, 200)] },
    { id: 'absClipper', parent: 'under', style: { overflow: 'hidden' }, boxes: [box(200, 350, 100, 100)] },
    { id: 'absKid', parent: 'absClipper', style: { position: 'absolute' }, boxes: [box(350, 350, 100, 100)] },
    { id: 'absClipperRel', parent: 'under', style: { overflow: 'hidden', position: 'relative' }, boxes: [box(0, 400, 100, 100)] },
    { id: 'absKidRel', parent: 'absClipperRel', style: { position: 'absolute' }, boxes: [box(150, 400, 100, 100)] },
    { id: 'fixedClipper', parent: 'under', style: { overflow: 'hidden' }, boxes: [box(300, 350, 100, 100)] },
    { id: 'fixedKid', parent: 'fixedClipper', style: { position: 'fixed' }, boxes: [box(450, 350, 100, 100)] },
    { id: 'fixedClipT', parent: 'under', style: { overflow: 'hidden', transform: { matrix: [1, 0, 0, 1, 1, 0] } }, boxes: [box(300, 450, 100, 100)] },
    { id: 'fixedKidT', parent: 'fixedClipT', style: { position: 'fixed' }, boxes: [box(450, 450, 100, 100)] },
    { id: 'nestedOuter', parent: 'under', style: { overflow: 'hidden', position: 'relative' }, boxes: [box(0, 520, 200, 80)] },
    { id: 'nestedInner', parent: 'nestedOuter', style: { overflow: 'hidden' }, boxes: [box(20, 520, 80, 60)] },
    { id: 'nestedAbsKid', parent: 'nestedInner', style: { position: 'absolute' }, boxes: [box(120, 520, 60, 40)] },
  ];
  runParity(kernel, scene, [
    [25, 25], [120, 120], [50, 50], [99.5, 99.5], [100, 100], [10, 10],
    [410, 10], [445, 10], [470, 10], [360, 250], [250, 250], [150, 60],
    [80, 450], [10, 60], [380, 380], [220, 420], [480, 380], [350, 480],
    [250, 480], [330, 500], [130, 540], [50, 540], [30, 540],
  ], 'clip-overflow');
});

test('parity: transforms (origin, inverse, singular, percent, localMatrix chain, baked shift)', async () => {
  const ex = await kernelPromise;
  const kernel = makeKernelHandle(ex);
  const scene = [
    { id: 'under', parent: null, style: {}, boxes: [box(0, 0, 600, 600)] },
    { id: 'btn', parent: 'under', style: { transform: { matrix: [1, 0, 0, 1, 50, 30] } }, boxes: [box(100, 100, 80, 40)] },
    { id: 'pop', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0] } }, boxes: [box(250, 100, 40, 20)] },
    { id: 'tl', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: '0 0' } }, boxes: [box(350, 100, 40, 20)] },
    { id: 'br', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: 'right bottom' } }, boxes: [box(450, 100, 40, 20)] },
    { id: 'pct', parent: 'under', style: { transform: { matrix: [1, 0, 0, 1, 0, 0], pctW: [50, 0], pctH: [0, 0], origin: [0, 0] } }, boxes: [box(100, 200, 80, 40)] },
    { id: 'rot', parent: 'under', style: { transform: { matrix: [0, 1, -1, 0, 0, 0] } }, boxes: [box(250, 200, 100, 40)] },
    { id: 'flat', parent: 'under', style: { transform: { matrix: [0, 0, 0, 0, 0, 0] } }, boxes: [box(400, 200, 60, 60)] },
    { id: 'ident', parent: 'under', style: { transform: { matrix: [1, 0, 0, 1, 0, 0] } }, boxes: [box(500, 200, 60, 60)] },
    { id: 'lmRoot', parent: 'under', style: {}, localMatrix: { matrix: [2, 0, 0, 2, 0, 0] }, boxes: [box(0, 300, 100, 100)] },
    { id: 'lmMid', parent: 'lmRoot', style: {}, localMatrix: { matrix: [1, 0, 0, 1, 50, 30] }, boxes: [box(0, 300, 60, 60)] },
    { id: 'lmLeaf', parent: 'lmMid', style: {}, boxes: [box(10, 310, 20, 10)] },
    { id: 'lmParent2', parent: 'under', style: {}, localMatrix: { matrix: [1, 0, 0, 1, 100, 0] }, boxes: [box(0, 450, 200, 100)] },
    { id: 'lmChildT', parent: 'lmParent2', style: { transform: { matrix: [2, 0, 0, 2, 0, 0] } }, boxes: [box(20, 470, 20, 20)] },
    { id: 'baked', parent: 'under', style: { transform: { matrix: [1, 0, 0, 1, 50, 30], bakedShift: [50, 30] } }, boxes: [box(350, 420, 80, 40)] },
    { id: 'visParent', parent: 'under', style: { visibility: 'hidden', transform: { matrix: [1, 0, 0, 1, 50, 30] } }, boxes: [box(450, 420, 80, 40)] },
    { id: 'visText', parent: 'visParent', kind: 'text', style: { visibility: 'visible' }, boxes: [box(450, 420, 80, 40)] },
    { id: 'pctOrigin', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: '25% 75%' } }, boxes: [box(520, 100, 40, 20)] },
    { id: 'lmPct', parent: 'under', style: {}, localMatrix: { matrix: [1, 0, 0, 1, 0, 0], pctW: [50, 0], pctH: [0, 0] }, boxes: [box(520, 200, 80, 40)] },
  ];
  runParity(kernel, scene, [
    [170, 145], [120, 115], [149.9, 145], [229.999, 169.999], [230, 145],
    [285, 105], [269, 95], [305, 125], [355, 105], [375, 135], [390, 125],
    [150, 220], [180, 235], [270, 205], [300, 250], [340, 260], [400, 230],
    [540, 230], [130, 390], [90, 360], [70, 350], [119, 390], [161, 390],
    [115, 465], [145, 495], [109, 480], [30, 480], [380, 450], [490, 480],
    [520, 450], [530, 470], [500, 440],
    [512, 97], [509, 110], [570, 110], [540, 120], [580, 210], [530, 210], [560, 240],
  ], 'transforms');
});

test('parity: rounded rects (radii, overlap scaling, transform, multi-rect)', async () => {
  const ex = await kernelPromise;
  const kernel = makeKernelHandle(ex);
  const scene = [
    { id: 'under', parent: null, style: {}, boxes: [box(0, 0, 700, 300)] },
    { id: 'plain', parent: 'under', style: {}, boxes: [box(0, 0, 100, 100)] },
    { id: 'round', parent: 'under', style: { radius: 30 }, boxes: [box(120, 0, 100, 100)] },
    { id: 'big', parent: 'under', style: { radius: 80 }, boxes: [box(240, 0, 100, 100)] },
    { id: 'corners', parent: 'under', style: { radius: [10, 20, 30, 40] }, boxes: [box(360, 0, 100, 100)] },
    { id: 'moved', parent: 'under', style: { radius: 30, transform: { matrix: [1, 0, 0, 1, 200, 0] } }, boxes: [box(0, 120, 100, 100)] },
    { id: 'multiR', parent: 'under', style: { radius: 30 }, boxes: [box(240, 120, 100, 100), box(360, 120, 100, 100)] },
    { id: 'negR', parent: 'under', style: { radius: [-30, 0, 0, 0] }, boxes: [box(480, 120, 100, 100)] },
    { id: 'pctR', parent: 'under', style: { radius: 50 }, boxes: [box(0, 240, 100, 50)] },
  ];
  runParity(kernel, scene, [
    [5, 5], [12, 12], [50, 50], [125, 5], [132, 12], [170, 50], [50, 1],
    [245, 5], [260, 20], [290, 50], [365, 5], [370, 10], [365, 95], [455, 95],
    [205, 125], [212, 132], [405, 125], [412, 132], [455, 175], [485, 245],
    [505, 125], [512, 132], [5, 245], [50, 245], [50, 290],
  ], 'rounded');
});

test('parity: position overrides, multiple roots, flex item z, depth-safe trees', async () => {
  const ex = await kernelPromise;
  const kernel = makeKernelHandle(ex);
  const scene = [
    { id: 'r1', parent: null, style: {}, boxes: [box(0, 0, 100, 100)] },
    { id: 'r2', parent: null, style: {}, boxes: [box(50, 50, 100, 100)] },
    { id: 'absFixKid', parent: 'r1', style: {}, positionOverride: 'fixed', boxes: [box(200, 0, 50, 50)] },
    { id: 'absOverride', parent: 'r1', style: {}, positionOverride: 'absolute', boxes: [box(260, 0, 50, 50)] },
    { id: 'clipper', parent: 'r1', style: { overflow: 'hidden' }, boxes: [box(200, 100, 100, 100)] },
    { id: 'fixedEsc', parent: 'clipper', positionOverride: 'fixed', boxes: [box(350, 100, 50, 50)] },
    { id: 'absEsc', parent: 'clipper', positionOverride: 'absolute', boxes: [box(410, 100, 50, 50)] },
    { id: 'flexOwn', parent: 'r1', style: { display: 'flex', zIndex: 5 }, boxes: [box(0, 200, 80, 80)] },
    { id: 'flexOwnLater', parent: 'r1', style: {}, boxes: [box(0, 200, 80, 80)] },
  ];
  runParity(kernel, scene, [
    [10, 10], [70, 70], [210, 10], [270, 10], [240, 150], [370, 120],
    [430, 120], [40, 240], [160, 240], [150, 150], [350, 120], [410, 120],
  ], 'overrides-roots');
});

test('parity: StyleRecord word110 TRANSFORM_REF presence is a stacking-context marker', async () => {
  const ex = await kernelPromise;
  const kernel = makeKernelHandle(ex);

  function kernelSpec(withRef) {
    const ctxStyle = { position: 'relative' };
    if (withRef) ctxStyle.transformRef = 1;
    return [
      { id: 'body', parent: null, style: {}, boxes: [box(0, 0, 200, 200)] },
      { id: 'ctx', parent: 'body', style: ctxStyle, boxes: [box(0, 0, 200, 200)] },
      { id: 'kid', parent: 'ctx', style: { position: 'relative', zIndex: 10 }, boxes: [box(0, 0, 100, 100)] },
      { id: 'sib', parent: 'body', style: { position: 'relative', zIndex: 5 }, boxes: [box(0, 0, 200, 200)] },
    ];
  }

  function recordOracleScene(withRef) {
    const rec = createStyleRecord();
    writeStyleU32(rec, STYLE_U32.DISPLAY, DISPLAY.BLOCK);
    writeStyleU32(rec, STYLE_U32.POSITION, POSITION.RELATIVE);
    writeStyleF32(rec, STYLE_U32.OPACITY, 1);
    writeStyleU32(rec, STYLE_U32.TRANSFORM_REF, withRef ? 1 : 0xffffffff);
    const mkEl = (tag) => ({
      nodeType: 1,
      _tagLower: tag,
      tagName: tag.toUpperCase(),
      childNodes: [],
      parentNode: null,
    });
    const body = mkEl('div');
    const ctx = mkEl('div');
    const kid = mkEl('div');
    const sib = mkEl('div');
    body.style = {};
    ctx.styleRecord = rec;
    kid.style = { position: 'relative', zIndex: 10 };
    sib.style = { position: 'relative', zIndex: 5 };
    body.childNodes = [ctx, sib];
    ctx.parentNode = body;
    sib.parentNode = body;
    ctx.childNodes = [kid];
    kid.parentNode = ctx;
    const layout = new Map([
      [body, { x: 0, y: 0, width: 200, height: 200 }],
      [ctx, { x: 0, y: 0, width: 200, height: 200 }],
      [kid, { x: 0, y: 0, width: 100, height: 100 }],
      [sib, { x: 0, y: 0, width: 200, height: 200 }],
    ]);
    for (const node of [body, ctx, kid, sib]) {
      const raw = layout.get(node);
      node._layoutRect = () => raw;
    }
    const indices = new Map([[body, 0], [ctx, 1], [kid, 2], [sib, 3]]);
    const styleOf = (n) => n.styleRecord ?? n.style ?? null;
    const getLayoutOf = (n) => layout.get(n) ?? null;
    if (withRef) {
      Object.defineProperty(body, '_transformSideTables', {
        value: { transform: [null, [1, 0, 0, 1, 0, 0]] },
        configurable: true,
      });
    }
    const single = hitTestDocument({ doc: body, x: 10, y: 10, getLayoutOf, styleOf });
    const collect = collectHitElementsAtPoint(body, 10, 10);
    return {
      target: single ? indices.get(single.target) : null,
      path: single ? single.path.map((n) => indices.get(n)) : [],
      collect: collect.map((n) => indices.get(n)),
    };
  }

  for (const withRef of [true, false]) {
    const expected = recordOracleScene(withRef);
    const built = buildHit1(kernelSpec(withRef));
    const handle = ex.air_hit_session_new();
    assert.equal(kernel.setScene(handle, built.words), STATUS_OK);
    const single = kernel.test(handle, 10, 10, 0);
    assert.equal(single.status, STATUS_OK);
    const gotTarget = single.hits.count > 0 ? single.hits.values[0] : null;
    assert.equal(gotTarget, expected.target, `word110=${withRef}: target`);
    assert.deepEqual(single.path.values, expected.path, `word110=${withRef}: path`);
    const collect = kernel.test(handle, 10, 10, 1);
    assert.deepEqual(collect.hits.values, expected.collect, `word110=${withRef}: collect`);
    assert.equal(expected.target, withRef ? 3 : 2, 'record oracle expectation sanity');
    assert.equal(ex.air_hit_session_free(handle), STATUS_OK);
  }
});

// ---- deterministic random corpus -----------------------------------------

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function randomScene(seed) {
  const rnd = makeRng(seed);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const nodes = [];
  const elementIds = [];
  const count = 5 + Math.floor(rnd() * 8);
  nodes.push({ id: 'n0', parent: null, style: pick([{}, {}, { overflow: 'hidden' }]), boxes: [box(0, 0, 220, 220)] });
  elementIds.push('n0');

  const randomMatrix = () => pick([
    [1, 0, 0, 1, 30, -20],
    [2, 0, 0, 2, 0, 0],
    [0, 1, -1, 0, 0, 0],
    [1.5, 0.2, -0.3, 0.8, 10, 5],
    [1, 0, 0, 1, 0, 0],
    [0, 0, 0, 0, 0, 0],
    [1, 0, 0, 1, -15, 25],
  ]);
  const randomOrigin = () => pick([
    undefined, undefined, '0 0', '100% 100%', [10, 15], 'center', 'left top', 'right bottom', '25% 75%',
  ]);

  for (let i = 1; i < count; i += 1) {
    const id = `n${i}`;
    const parent = pick(elementIds);
    const kindRoll = rnd();
    const kind = kindRoll < 0.08 ? 'text' : (kindRoll < 0.1 ? 'comment' : 'element');
    const spec = { id, parent, kind };
    if (kind === 'comment') {
      nodes.push(spec);
      continue;
    }
    const boxes = [];
    const boxCount = kind === 'text' ? 1 : pick([0, 1, 1, 1, 2]);
    for (let b = 0; b < boxCount; b += 1) {
      const x = pick([-20, 0, 20, 40, 60, 100, 150, 190]);
      const y = pick([-20, 0, 20, 40, 60, 100, 150, 190]);
      const w = pick([20, 40, 60, 100, 140]);
      const h = pick([20, 40, 60, 100, 140]);
      let clip;
      if (rnd() < 0.15) {
        clip = [pick([0, 20, 50]), pick([0, 20, 50]), pick([30, 60, 100]), pick([30, 60, 100])];
      }
      boxes.push(box(x, y, w, h, clip));
    }
    spec.boxes = boxes;

    const hasStyle = kind === 'text' ? rnd() < 0.4 : rnd() < 0.85;
    if (hasStyle) {
      const style = {};
      if (rnd() < 0.85) {
        style.display = pick(['block', 'block', 'block', 'flex', 'grid', 'inline-block', 'none', 'contents']);
      }
      if (rnd() < 0.85) {
        style.position = pick(['static', 'static', 'relative', 'absolute', 'fixed', 'sticky']);
      }
      if (rnd() < 0.85) {
        style.overflow = pick(['visible', 'visible', 'hidden', 'clip', 'auto', 'scroll']);
      }
      if (rnd() < 0.2) style.overflowX = pick(['visible', 'hidden', 'auto', 'clip']);
      if (rnd() < 0.2) style.overflowY = pick(['visible', 'hidden', 'auto', 'clip']);
      if (rnd() < 0.8) style.zIndex = pick([0, 0, 0, 1, 2, -1, 5]);
      if (rnd() < 0.75) style.opacity = pick([1, 1, 1, 0.5]);
      if (rnd() < 0.7) style.visibility = pick(['visible', 'visible', 'hidden']);
      if (rnd() < 0.7) style.pointerEvents = pick(['auto', 'auto', 'none']);
      if (rnd() < 0.4) style.radius = pick([0, 10, 30, 80, [10, 20, 30, 40]]);
      if (rnd() < 0.08) style.isolation = true;
      if (rnd() < 0.15) {
        style.rev1 = {
          displayOverride: pick(['none', 'contents', 'flex', 'block', 'table-cell']),
          transformPctFlags: pick([0, 5]),
        };
      }
      if (rnd() < 0.28) {
        const transform = { matrix: randomMatrix() };
        if (rnd() < 0.35) {
          transform.pctW = pick([[50, 0], [0, 20], [10, 10]]).map(Math.fround);
        }
        const origin = randomOrigin();
        if (origin !== undefined) transform.origin = origin;
        style.transform = transform;
      }
      spec.style = style;
    } else {
      if (rnd() < 0.3) spec.hiddenAttr = true;
      if (rnd() < 0.2) spec.hiddenInput = true;
      if (rnd() < 0.08) spec.template = true;
    }
    if (kind === 'element' && !spec.style && rnd() < 0.12) {
      spec.positionOverride = pick(['fixed', 'absolute']);
    } else if (kind === 'element' && spec.style && rnd() < 0.1) {
      spec.positionOverride = pick(['fixed', 'absolute']);
    }
    if (kind === 'element' && !spec.style?.transform && rnd() < 0.18) {
      spec.localMatrix = {
        matrix: pick([
          [1, 0, 0, 1, 20, 10],
          [2, 0, 0, 2, 0, 0],
          [1, 0, 0, 1, -10, 15],
        ]),
      };
    }
    if (kind === 'text') {
      // Text style rows are distinct from the parent's; own transform only
      // when a style row exists.
      if (spec.style && spec.style.transform) {
        // keep
      } else if (spec.style && rnd() < 0.15) {
        spec.style.transform = { matrix: randomMatrix() };
      }
    }
    nodes.push(spec);
    if (kind === 'element') elementIds.push(id);
  }
  return nodes;
}

test('parity: deterministic random corpus (150 scenes x 16 probes)', async () => {
  const ex = await kernelPromise;
  const kernel = makeKernelHandle(ex);
  const rng = makeRng(0xC0FFEE);
  for (let sceneIdx = 0; sceneIdx < 150; sceneIdx += 1) {
    const seed = 1000 + sceneIdx;
    const spec = randomScene(seed);
    const probes = [];
    for (let p = 0; p < 16; p += 1) {
      probes.push([
        Math.round(rng() * 240 - 20),
        Math.round(rng() * 240 - 20),
      ]);
    }
    runParity(kernel, spec, probes, `random-${seed}`);
  }
});
