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
import { GAP_SCENES, NAMED_SCENES, box, makeRng, randomScene } from './corpus.mjs';
import {
  createStyleRecord,
  STYLE_U32,
  DISPLAY,
  POSITION,
  writeStyleF32,
  writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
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

const runNamed = (name) => async () => {
  const ex = await kernelPromise;
  const kernel = makeKernelHandle(ex);
  const scene = NAMED_SCENES.find((s) => s.name === name);
  assert.ok(scene, `named corpus scene ${name}`);
  runParity(kernel, scene.nodes, scene.probes, name);
};

test('parity: overlapping siblings, child above parent, text to element, document root', runNamed('overlap'));
test('parity: z-index, stacking contexts (opacity/isolation/transform), static/flex', runNamed('stacking'));
test('parity: display none/contents, hidden attr, hidden input, template, rev1 override', runNamed('display'));
test('parity: pointer-events / visibility computed inheritance', runNamed('pointer-visibility'));
test('parity: clipRect, multi-rect and overflow containing-block escapes', runNamed('clip-overflow'));
test('parity: transforms (origin, inverse, singular, percent, localMatrix chain, baked shift)', runNamed('transforms'));
test('parity: rounded rects (radii, overlap scaling, transform, multi-rect)', runNamed('rounded'));
test('parity: position overrides, multiple roots, flex item z, depth-safe trees', runNamed('overrides-roots'));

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

test('parity: gap scenes (unresolved origin fallback, tiny transform values, transform-ref context, localMatrix precedence, f32 wire values, radius longhands)', async () => {
  const ex = await kernelPromise;
  const kernel = makeKernelHandle(ex);
  for (const scene of GAP_SCENES) {
    runParity(kernel, scene.nodes, scene.probes, scene.name);
  }
});

test('parity: deep chain depth limit and multi-root order', async () => {
  const ex = await kernelPromise;
  const kernel = makeKernelHandle(ex);
  const deep = [];
  for (let i = 0; i < 260; i += 1) {
    deep.push({
      id: `d${i}`,
      parent: i === 0 ? null : `d${i - 1}`,
      style: {},
      boxes: [box(0, 0, 50, 50)],
    });
  }
  runParity(kernel, deep, [[10, 10], [60, 10], [0, 0]], 'deep-chain');
  const multi = [
    { id: 'r0', parent: null, style: {}, boxes: [box(0, 0, 100, 100)] },
    { id: 'r1', parent: null, style: {}, boxes: [box(50, 50, 100, 100)] },
    { id: 'r2', parent: null, kind: 'text', boxes: [box(10, 10, 20, 20)] },
    { id: 'r3', parent: null, kind: 'comment' },
  ];
  runParity(kernel, multi, [[10, 10], [60, 60], [120, 120], [70, 20]], 'multi-root');
});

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
