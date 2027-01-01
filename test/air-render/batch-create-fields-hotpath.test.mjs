// M778: BATCHFIELDS — per-instance allocation and call reduction for
// createInstanceFields / pickOwn in src/air-render/batch.mjs.
//
// The Chrome CPU profile on R11 main screens put createInstanceFields
// (60.6ms SELF on sheep) and pickOwn (43.5ms sheep + 28.4ms clash) at the top
// of pure-JS render self time. M778 cuts per-instance temporaries without
// changing any output field value or instance layout:
//  - pickOwn reads each level's property once (own-property guard first, then
//    a single read) instead of re-reading the value after the undefined check;
//  - createInstanceFields preallocates its 11-key output literal in final key
//    order, caches keys that were previously read 2-4 times per instance
//    (opacity / tx / ty / w / h / texturePage / glyphUvs / blur / spread /
//    role), skips the normalizeOutlinePackSpec call for BOX specs that carry
//    no outline key (same reads, same degrade), drops the redundant shadow
//    aExtra copy, and hands gradient-stop slots / origin tokens back through
//    module-level scratch objects consumed synchronously by the caller.
//
// This test pins:
//  1. A golden sha256 over ~80 representative specs (boxes, nested fields,
//     plan items, origin tokens, shadows, glyph stroke/text-gradient, linear /
//     radial / conic gradients, outline, form-control, clip shapes, texture
//     pages, throw cases) through createInstanceFields + RenderBatcher +
//     groupInstances, captured from the pre-M778 implementation — output must
//     stay bit-for-bit identical.
//  2. Output shape: fixed key order, fresh per-call arrays (no scratch/shared
//     array leaks across calls; mutating one result never affects the next).
//  3. pickOwn semantics: own-property precedence, nested fields fallback,
//     inherited keys ignored, one getter read per key per instance.
//  4. Hostile getters keep the pre-change throw/degrade contract.
//  5. Source guards (mutation teeth): single read per level in pickOwn, no
//     duplicated pickOwn reads in createInstanceFields, no per-instance
//     closures/iterators, preallocated fields literal, outline fast path.
//
// Pure Node (uses the committed unified core wasm for the value-core color
// adapter), LF only, no browser, no cargo.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createInstanceFields,
  RenderBatcher,
  GradientTableBuilder,
  ClipShapeTableBuilder,
  groupInstances,
} from '../../src/air-render/batch.mjs';
import { INSTANCE_FLAGS } from '../../src/air-render/shaders.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '..', '..');
const BATCH_SOURCE = readFileSync(join(REPO_ROOT, 'src', 'air-render', 'batch.mjs'), 'utf8');
const DIST_WASM_PATH = join(REPO_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm');
const DIST_WASM_MODULE = new WebAssembly.Module(new Uint8Array(readFileSync(DIST_WASM_PATH)));

const initialProvider = getValueCoreAdapterProvider();

function makeRealAdapter() {
  const instance = new WebAssembly.Instance(DIST_WASM_MODULE, {});
  return createValueCoreAdapter({ exports: instance.exports, memory: instance.exports.memory });
}

function withRealAdapter(fn) {
  const prev = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(makeRealAdapter());
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(prev);
  }
}

afterEach(() => {
  setValueCoreAdapterProvider(initialProvider);
});

const KIND = Object.freeze({ BOX: 1, LINEAR_GRAD: 2, RADIAL_GRAD: 3, TEXTURE_QUAD: 4, GLYPH: 5 });
const STRIDE = 44;

// Captured from the pre-M778 implementation over the identical `collect`
// harness below; byte-identical field objects and packed instances require
// the same digest.
const GOLDEN_SHA256 = '49d2abe5fdfdc035d9dec17b3b84e977d3b751d3ed5bd03ed017f3b18780f10c';

function makeSpecs() {
  return [
    ['box-basic', { rect: [10, 20, 30, 40], color: [0.25, 0.5, 0.75, 1], radius: 4 }],
    ['box-w-h', { x: 1, y: 2, w: 30, h: 40, color: [1, 0, 0, 1] }],
    ['box-width-height', { x: '3', y: '4px', width: 30, height: 40 }],
    ['box-w-override', { x: 1, y: 2, w: 0, width: 99, h: 0, height: 88 }],
    ['box-rect-obj', { rect: { x: 1, y: 2, w: 3, h: 4 }, color: '#ff8800', borderColor: 'rgba(0, 0, 0, 0.5)', borderWidth: 2 }],
    ['box-8radii', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], radius: [1, 2, 3, 4, 5, 6, 7, 8] }],
    ['box-radii-y', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], radius: [1, 2, 3, 4], radiusY: [5, 6, 7, 8] }],
    ['box-radius-only-y', { rect: [0, 0, 1, 1], radiusY: [1, 2, 3, 4] }],
    ['box-radius-radii', { rect: [0, 0, 1, 1], radii: [1, 2, 3, 4] }],
    ['box-radius-object', { rect: [0, 0, 1, 1], radius: { tl: 1, tr: 2, br: 3, bl: 4 } }],
    ['box-origin-str', { rect: [0, 0, 10, 10], origin: 'bottom center' }],
    ['box-origin-str1v', { rect: [0, 0, 10, 10], origin: ' top ' }],
    ['box-origin-str-comma', { rect: [0, 0, 10, 10], origin: ', 10% , 20%' }],
    ['box-origin-str-4tok', { rect: [0, 0, 10, 10], origin: 'left top 50px 60px' }],
    ['box-origin-str-empty', { rect: [0, 0, 10, 10], origin: '   ', originX: 7, originY: 8 }],
    ['box-origin-arr', { rect: [0, 0, 10, 10], origin: ['left', 'center'] }],
    ['box-origin-arr1', { rect: [0, 0, 10, 10], origin: ['20%'] }],
    ['box-origin-arr-num', { rect: [0, 0, 10, 10], origin: [3, 4] }],
    ['box-origin-arr-rev', { rect: [0, 0, 10, 10], origin: ['center', 'top'] }],
    ['box-origin-tokens-arr', { rect: [0, 0, 10, 10], origin: ['50%', '25%'] }],
    ['box-origin-obj', { rect: [0, 0, 10, 10], origin: { x: '25%', y: '10px' } }],
    ['box-origin-obj-partial', { rect: [0, 0, 10, 10], origin: { x: 5 } }],
    ['box-origin-obj-empty', { rect: [0, 0, 10, 10], origin: {}, originX: 7, originY: 9 }],
    ['box-origin-bad', { rect: [0, 0, 10, 10], origin: 'wat', originX: 7, originY: 9 }],
    ['box-transformOrigin', { rect: [0, 0, 10, 10], transformOrigin: 'right bottom' }],
    ['box-matrix', { rect: [0, 0, 10, 10], matrix: [1, 0.5, -0.5, 1, 4, 5], origin: 'bottom center' }],
    ['box-matrix-tx', { rect: [0, 0, 10, 10], matrix: [1, 0, 0, 1, 4, 5], tx: 10, ty: 20, origin: 'center center' }],
    ['box-tx-ty', { rect: [0, 0, 10, 10], tx: '3px', ty: 4, originX: 1, originY: 2 }],
    ['box-aMatLoc2', { rect: [0, 0, 10, 10], aMatLoc2: [1, 2, 3, 4], tx: 9 }],
    ['box-aMatLoc1', { rect: [0, 0, 10, 10], aMatLoc1: [2, 0, 0, 2] }],
    ['box-matrix-4', { rect: [0, 0, 10, 10], matrix: [2, 0, 0, 2] }],
    ['box-opacity', { color: [1, 0, 0, 1], opacity: 0.5 }],
    ['plan-box-opacity', { role: 'box', rect: [0, 0, 50, 20], color: [0.2, 0.4, 0.6, 1], radius: [4, 4, 4, 4], extra: [2, 0, 0, 0], opacity: 0.8 }],
    ['box-aParams', { aPosSize: [1, 2, 3, 4], aColor: [0.1, 0.2, 0.3, 0.4], aParams: [1, 2, -1, 0], aMatLoc1: [1, 0, 0, 1], aMatLoc2: [0, 0, 0, 0], aExtra: [1, 2, 3, 4], aBorderColor: [0, 0, 0, 0], aClipRect: [0, 0, -1, 0], aUVRect: [0, 0, 1, 1] }],
    ['box-aRadius', { rect: [0, 0, 10, 10], aRadius: 6, aRadiusY: 3 }],
    ['box-border-obj', { rect: [0, 0, 2, 2], border: [3, 0, 0, 0] }],
    ['box-border-scalar', { rect: [0, 0, 2, 2], border: '2px' }],
    ['box-shadow-obj', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], shadow: { blur: 4, spread: 2, offsetX: 1, offsetY: -1, inset: true, color: [0, 0, 0, 0.5] } }],
    ['box-shadow-flags', { rect: [0, 0, 10, 10], flags: INSTANCE_FLAGS.OUTER_SHADOW, blur: 6, shadowBlur: 3, spread: 1, shadowSpread: 2, offset: [1, 2] }],
    ['box-shadow-flags-inset', { rect: [0, 0, 10, 10], flags: INSTANCE_FLAGS.INSET_SHADOW, shadowBlur: 3, shadowSpread: 2, offsetX: 1, offsetY: 2 }],
    ['box-outerShadow', { rect: [0, 0, 10, 10], outerShadow: true, blur: 2 }],
    ['box-insetShadow', { rect: [0, 0, 10, 10], insetShadow: true, spread: 1 }],
    ['glyph-stroke-obj', { kind: KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], textStroke: { width: 2, color: [1, 0, 0, 1] } }],
    ['glyph-stroke-flat', { kind: KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], strokeWidth: '1.6px', strokeColor: '#ff0000', sdfRadiusPx: 0.75 }],
    ['glyph-stroke-raw-bit', { kind: KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], flags: 16 }],
    ['glyph-stroke-shadow-skip', { kind: KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], flags: INSTANCE_FLAGS.OUTER_SHADOW, textStroke: { width: 2, color: [1, 0, 0, 1] } }],
    ['glyph-textgradient', { kind: KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], textGradient: { kind: 'linear', angle: 45, stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] }, textGradientFrame: [0, 0, 100, 50] }],
    ['glyph-textgradient-noframe', { kind: KIND.GLYPH, rect: [5, 6, 10, 10], color: [1, 1, 1, 1], textGradient: [{ pos: 0.2, color: [1, 0, 0, 1] }, { pos: 0.8, color: [0, 0, 1, 1] }] }],
    ['linear-grad', { kind: KIND.LINEAR_GRAD, rect: [0, 0, 100, 100], gradient: { kind: 'linear', angle: 30, stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] } }],
    ['linear-grad-rep', { kind: KIND.LINEAR_GRAD, rect: [0, 0, 100, 100], color: [1, 1, 1, 1], gradient: { kind: 'linear', angle: 90, repeating: true, stops: [[0, [1, 0, 0, 1]], [0.5, [0, 1, 0, 1]], [1, [0, 0, 1, 1]]] } }],
    ['linear-grad-repeat-flat', { kind: KIND.LINEAR_GRAD, rect: [0, 0, 10, 10], repeating: true, stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]] }],
    ['box-plan-extra-lin', { role: 'box', rect: [0, 0, 10, 10], extra: [45, 0, 2, 0], kind: KIND.LINEAR_GRAD, gradient: { stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]] } }],
    ['box-aParams-kind', { rect: [0, 0, 1, 1], aParams: [2, 0, -1, 0], gradient: { stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]] } }],
    ['radial-grad', { kind: KIND.RADIAL_GRAD, rect: [0, 0, 200, 100], color: [1, 1, 1, 1], gradient: { kind: 'radial', rx: 80, ry: 40, centerX: 100, centerY: 50, stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] } }],
    ['conic-grad', { kind: 'conic', rect: [0, 0, 100, 100], color: [1, 1, 1, 1], gradient: { kind: 'conic', fromAngleDeg: 45, center: { x: '25%', y: 'center' }, stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] } }],
    ['form-range', { role: 'form-control', rect: [0, 0, 100, 20], color: [0.5, 0.5, 0.5, 1], borderColor: [0.1, 0.2, 0.3, 1], radius: 10, extra: [0, 0.25, 0, 1] }],
    ['form-control-flat', { rect: [0, 0, 16, 16], color: [1, 1, 1, 1], accentColor: [0, 0.5, 1, 1], formControlKind: 'checkbox', checked: true }],
    ['texture-meta', { kind: KIND.TEXTURE_QUAD, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], texOrAtlasPage: 2, aUVRect: [0.1, 0.2, 0.3, 0.4] }],
    ['texture-page', { kind: KIND.TEXTURE_QUAD, rect: [0, 0, 1, 1], texturePage: 3, aUVRect: [0.1, 0.2, 0.3, 0.4] }],
    ['texture-page2', { kind: KIND.TEXTURE_QUAD, rect: [0, 0, 1, 1], page: 5 }],
    ['texture-uv-alias', { kind: KIND.TEXTURE_QUAD, rect: [0, 0, 1, 1], uvRect: [0, 0, 0.5, 0.5] }],
    ['glyph-uvs', { kind: KIND.GLYPH, rect: [0, 0, 1, 1], glyphUvs: [0, 0, 1, 1] }],
    ['glyph-uvs-null-uv', { kind: KIND.GLYPH, rect: [0, 0, 1, 1], uvRect: null, glyphUvs: [0, 0, 1, 1] }],
    ['nested-fields', { fields: { rect: [1, 2, 3, 4], color: [0.1, 0.2, 0.3, 1], radius: [1, 1, 1, 1], kind: 1 }, extra: [1, 0, 0, 0] }],
    ['nested-outer-undef', { rect: [1, 2, 3, 4], color: undefined, fields: { color: [0.5, 0.5, 0.5, 1] } }],
    ['nested-outer-wins', { rect: [1, 2, 3, 4], color: [1, 0, 0, 1], fields: { color: [0.5, 0.5, 0.5, 1] } }],
    ['nested-outline', { fields: { rect: [0, 0, 4, 4], outlineWidth: 1, outlineColor: [1, 0, 0, 1] } }],
    ['outline-obj', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], radius: 2, outline: { width: 2, color: [1, 0, 0, 1], offset: 3, style: 'dashed' } }],
    ['outline-flat', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], outlineWidth: 1.5, outlineColor: '#00ff00', outlineOffset: -2, outlineStyle: 'dotted' }],
    ['outline-role', { role: 'outline', rect: [0, 0, 10, 10], extra: [2, 1, 4, 0], color: [0, 0, 1, 1] }],
    ['outline-present-invalid', { rect: [0, 0, 10, 10], outlineStyle: 'dotted' }],
    ['box-boxshadow', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], boxShadow: [{ x: 1, y: 2, blur: 3, spread: 1, color: [0, 0, 0, 0.5] }] }],
    ['box-perside', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], borderWidths: [1, 2, 3, 4], borderColors: [[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, 1], [1, 1, 0, 1]] }],
    ['clip-polygon', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], resolvedClipPath: { type: 'polygon', fillRule: 'evenodd', points: [[0, 0], [10, 0], [10, 10], [0, 10]] } }],
    ['clip-inset', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], resolvedClipPath: { type: 'inset', rect: [1, 1, 8, 8], round: { horizontal: [1, 2, 3, 4], vertical: [4, 3, 2, 1] } } }],
    ['clip-slot', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], clipSlot: 3 }],
    ['legacy-shadow-throw', { role: 'shadow', rect: [0, 0, 10, 10], extra: [0, 0.5, 4, 2], opacity: 0.5, shadow: { blur: 4, spread: 2 } }],
    ['legacy-gradient-throw', { kind: KIND.LINEAR_GRAD, role: 'box', rect: [0, 0, 10, 10], extra: [2, 0.5, 0, 0], opacity: 0.5, gradient: { kind: 'linear', stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]] } }],
    ['color-string', { rect: [0, 0, 1, 1], color: '#ff8800', borderColor: 'rgb(1,2,3)' }],
    ['color-obj', { rect: [0, 0, 1, 1], color: { r: 0.1, g: 0.2, b: 0.3 } }],
    ['color-missing', { rect: [0, 0, 1, 1] }],
    ['bad-color-throw', { rect: [0, 0, 1, 1], color: 'notacolor' }],
    ['fromStyleFlags-throw', { rect: [0, 0, 1, 1], fromStyleFlags: true }],
    ['empty-spec', {}],
    ['null-spec', null],
    ['non-object-spec', 42],
  ];
}

const BATCHER_NAMES = new Set([
  'box-basic', 'box-rect-obj', 'glyph-textgradient', 'glyph-textgradient-noframe', 'box-perside',
  'outline-flat', 'form-control-flat', 'form-range', 'conic-grad', 'box-8radii', 'box-shadow-obj',
  'plan-box-opacity', 'linear-grad-rep', 'radial-grad', 'empty-spec', 'nested-fields',
]);

function collect() {
  const specs = makeSpecs();
  const out = { fields: [], batcher: null, grouped: null };
  for (const [name, spec] of specs) {
    const gb = new GradientTableBuilder();
    let res = null;
    let err = null;
    let keys = null;
    try {
      res = createInstanceFields(spec, gb);
      keys = Object.keys(res);
    } catch (e) {
      err = `${e && e.name}: ${e && e.message}`;
    }
    out.fields.push([name, res, keys, err, Array.from(gb.data.subarray(0, gb.stopCount * 8))]);
  }
  const batcherSpecs = specs.filter(([name]) => BATCHER_NAMES.has(name)).map(([, spec]) => spec);
  const batcher = new RenderBatcher({ initialCapacity: 4 });
  const pushErrors = [];
  for (const [name, spec] of specs) {
    if (!BATCHER_NAMES.has(name)) continue;
    try {
      batcher.push(spec, undefined);
    } catch (e) {
      pushErrors.push([name, e && e.name, e && e.message]);
    }
  }
  const built = batcher.build();
  out.batcher = {
    pushErrors,
    count: built.count,
    instanceCount: built.instanceCount,
    drawCalls: built.drawCalls,
    capacityInstances: built.capacityInstances,
    instanceBufferBytes: built.instanceBufferBytes,
    instances: Array.from(built.instances.subarray(0, built.count * STRIDE)),
    batches: built.batches.map((b) => [
      b.firstInstance, b.instanceOffset, b.count, b.kind, b.texturePage,
      b.program, b.programKey, b.hasGradient, b.hasClipPath,
    ]),
    gradTable: {
      stopCount: built.gradTable.stopCount,
      version: built.gradTable.version,
      data: Array.from(built.gradTable.data.subarray(0, built.gradTable.stopCount * 8)),
    },
    clipTable: {
      shapeCount: built.clipTable.shapeCount,
      usedRows: built.clipTable.usedRows,
      version: built.clipTable.version,
    },
  };
  try {
    const grouped = groupInstances(batcherSpecs, batcherSpecs.length, {
      gradientTableBuilder: new GradientTableBuilder(),
      clipTableBuilder: new ClipShapeTableBuilder(),
    });
    out.grouped = {
      count: grouped.count,
      instanceCount: grouped.instanceCount,
      drawCalls: grouped.drawCalls,
      instances: Array.from(grouped.instances.subarray(0, grouped.count * STRIDE)),
    };
  } catch (e) {
    out.grouped = { error: `${e && e.name}: ${e && e.message}` };
  }
  return out;
}

test('M778 golden: createInstanceFields/RenderBatcher/groupInstances outputs match the pre-M778 digest', () => {
  withRealAdapter(() => {
    const out = collect();
    const json = JSON.stringify(out);
    const digest = createHash('sha256').update(json).digest('hex');
    assert.equal(digest, GOLDEN_SHA256);
    assert.equal(out.batcher.pushErrors.length, 0);
    assert.equal(out.batcher.count > 0, true);
    assert.equal(out.grouped.instances.length > 0, true);
    assert.equal(out.fields.filter((f) => f[3] !== null).map((f) => f[0]).join(','), 'legacy-shadow-throw,legacy-gradient-throw,bad-color-throw,fromStyleFlags-throw');
  });
});

test('M778 output shape: fixed key order, fresh arrays per call, no scratch leakage across calls', () => {
  withRealAdapter(() => {
    assert.equal(KIND.BOX, RENDER_KIND.BOX);
    assert.equal(KIND.LINEAR_GRAD, RENDER_KIND.LINEAR_GRAD);
    assert.equal(KIND.RADIAL_GRAD, RENDER_KIND.RADIAL_GRAD);
    assert.equal(KIND.TEXTURE_QUAD, RENDER_KIND.TEXTURE_QUAD);
    assert.equal(KIND.GLYPH, RENDER_KIND.GLYPH);

    const spec = { rect: [1, 2, 3, 4], color: [1, 0, 0, 1], radius: 2, borderColor: [0, 0, 0, 1], borderWidth: 1 };
    const a = createInstanceFields(spec);
    const b = createInstanceFields(spec);
    assert.deepEqual(Object.keys(a), [
      'aRadius', 'aRadiusY', 'aPosSize', 'aMatLoc1', 'aMatLoc2', 'aColor',
      'aParams', 'aExtra', 'aBorderColor', 'aClipRect', 'aUVRect',
    ]);
    assert.deepEqual(a, b);
    assert.notEqual(a, b);
    for (const key of Object.keys(a)) {
      assert.notEqual(a[key], b[key], `${key} is a fresh array per call`);
    }
    a.aColor[0] = 9;
    a.aPosSize[2] = 99;
    a.aExtra[0] = 77;
    const c = createInstanceFields(spec);
    assert.deepEqual(c, b);
    assert.deepEqual(createInstanceFields(spec).aColor, [1, 0, 0, 1]);

    // Gradient-stop scratch: a second gradient call must not rewrite the
    // arrays already produced for the first.
    const gb = new GradientTableBuilder();
    const g1 = createInstanceFields({
      kind: KIND.LINEAR_GRAD,
      rect: [0, 0, 10, 10],
      gradient: { angle: 30, stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]] },
    }, gb);
    const g1Before = JSON.stringify(g1);
    const g2 = createInstanceFields({
      kind: KIND.RADIAL_GRAD,
      rect: [0, 0, 10, 10],
      gradient: { rx: 4, ry: 2, stops: [[0, [0, 0, 0, 1]], [1, [1, 1, 1, 1]]] },
    }, gb);
    assert.equal(JSON.stringify(g1), g1Before);
    assert.deepEqual(g1.aExtra, [30, 0, 2, 0]);
    assert.deepEqual(g2.aUVRect, [2, 2, 0, 0]);
    const g3 = createInstanceFields({
      kind: KIND.LINEAR_GRAD,
      rect: [0, 0, 10, 10],
      gradient: { angle: 30, stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]] },
    }, new GradientTableBuilder());
    assert.deepEqual(g3.aExtra, g1.aExtra);

    // Origin token scratch: a later origin must not leak into an earlier result.
    const o1 = createInstanceFields({ rect: [0, 0, 10, 10], origin: 'bottom center' });
    const o1Before = JSON.stringify(o1);
    const o2 = createInstanceFields({ rect: [0, 0, 10, 10], origin: 'left top' });
    assert.equal(JSON.stringify(o1), o1Before);
    assert.deepEqual(o1.aMatLoc2, [0, 0, 5, 10]);
    assert.deepEqual(o2.aMatLoc2, [0, 0, 0, 0]);
  });
});

test('M778 pickOwn: own-property precedence, nested fields fallback, inherited keys ignored, single read per key', () => {
  withRealAdapter(() => {
    const inherited = Object.create({ color: [1, 0, 0, 1], rect: [0, 0, 5, 5] });
    const fInherited = createInstanceFields(inherited);
    assert.deepEqual(fInherited.aPosSize, [0, 0, 0, 0]);
    assert.deepEqual(fInherited.aColor, [1, 1, 1, 1]);

    const nested = createInstanceFields({ color: undefined, rect: [0, 0, 1, 1], fields: { color: [0, 0, 1, 1] } });
    assert.deepEqual(nested.aColor, [0, 0, 1, 1]);
    const outerWins = createInstanceFields({ color: [1, 0, 0, 1], rect: [0, 0, 1, 1], fields: { color: [0, 0, 1, 1] } });
    assert.deepEqual(outerWins.aColor, [1, 0, 0, 1]);

    let opacityReads = 0;
    const shadowed = createInstanceFields({
      rect: [0, 0, 1, 1],
      shadow: { blur: 2, spread: 0 },
      get opacity() { opacityReads += 1; return 0.5; },
    });
    assert.equal(opacityReads, 1, 'opacity read once even with a shadow spec');
    assert.deepEqual(shadowed.aColor, [0, 0, 0, 0.25]);

    let txReads = 0;
    let widthReads = 0;
    const translated = createInstanceFields({
      x: 1, y: 2, w: 3, h: 4, rect: undefined,
      get tx() { txReads += 1; return 5; },
      get width() { widthReads += 1; return 9; },
    });
    assert.equal(txReads, 1, 'tx read once');
    assert.equal(widthReads, 0, 'width not read when w is defined');
    assert.deepEqual(translated.aPosSize, [1, 2, 3, 4]);
    assert.deepEqual(translated.aMatLoc2, [5, 0, 0, 0]);

    let wReads = 0;
    const wh = createInstanceFields({ x: 1, y: 2, get w() { wReads += 1; return 3; }, h: 4 });
    assert.equal(wReads, 1, 'w read once');
    assert.deepEqual(wh.aPosSize, [1, 2, 3, 4]);

    let texReads = 0;
    const tex = createInstanceFields({ kind: KIND.TEXTURE_QUAD, rect: [0, 0, 1, 1], get texturePage() { texReads += 1; return 3; } });
    assert.equal(texReads, 1, 'texturePage read once');
    assert.equal(tex.aParams[1], 3);

    let uvReads = 0;
    const glyphUv = createInstanceFields({ kind: KIND.GLYPH, rect: [0, 0, 1, 1], uvRect: null, get glyphUvs() { uvReads += 1; return [0, 0, 0.5, 0.5]; } });
    assert.equal(uvReads, 1, 'glyphUvs read once');
    assert.deepEqual(glyphUv.aUVRect, [0, 0, 0.5, 0.5]);

    let blurReads = 0;
    const shadowFlag = createInstanceFields({ rect: [0, 0, 1, 1], flags: INSTANCE_FLAGS.OUTER_SHADOW, get blur() { blurReads += 1; return 4; } });
    assert.equal(blurReads, 1, 'blur read once');
    assert.deepEqual(shadowFlag.aExtra, [4, 0, 0, 0]);

    let roleReads = 0;
    const plain = createInstanceFields({ rect: [0, 0, 1, 1], get role() { roleReads += 1; return 'box'; } });
    assert.equal(roleReads, 2, 'role read twice for a plain BOX spec (outline normalizer + form-control check), same as before');
    assert.equal(plain.aParams[0], KIND.BOX);
  });
});

test('M778 hostile getters: throw/degrade contract unchanged', () => {
  withRealAdapter(() => {
    assert.throws(() => createInstanceFields({ rect: [0, 0, 1, 1], get color() { throw new Error('color-boom'); } }), /color-boom/);
    assert.throws(() => createInstanceFields({ get fields() { throw new Error('fields-boom'); } }), /fields-boom/);
    const baseline = createInstanceFields({ rect: [0, 0, 1, 1], color: [1, 1, 1, 1] });
    assert.deepEqual(
      createInstanceFields({ rect: [0, 0, 1, 1], color: [1, 1, 1, 1], get resolvedClipPath() { throw new Error('clip-boom'); } }),
      baseline,
    );
    assert.deepEqual(
      createInstanceFields({ rect: [0, 0, 1, 1], color: [1, 1, 1, 1], get role() { throw new Error('role-boom'); } }),
      baseline,
    );
    const saved = getValueCoreAdapterProvider();
    setValueCoreAdapterProvider(null);
    try {
      assert.throws(
        () => createInstanceFields({ rect: [0, 0, 1, 1], color: '#ff0000' }),
        (e) => e && e.name === 'ValueCoreAdapterError',
      );
    } finally {
      setValueCoreAdapterProvider(saved);
    }
  });
});

function functionBody(source, startMarker, terminator) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `${startMarker} present in batch.mjs`);
  const end = source.indexOf(terminator, start);
  assert.ok(end > start, `terminator found after ${startMarker}`);
  return source.slice(start, end + terminator.length);
}

function stripLineComments(code) {
  return code.split('\n').map((line) => line.replace(/\/\/.*$/, '')).join('\n');
}

test('M778 source guards: single-read pickOwn, deduped reads, preallocated fields literal, outline fast path', () => {
  const pickBody = stripLineComments(functionBody(BATCH_SOURCE, 'function pickOwn(spec, inner, key) {', '\n}\n'));
  assert.equal((pickBody.match(/spec\[key\]/g) || []).length, 1, 'pickOwn reads spec[key] once');
  assert.equal((pickBody.match(/inner\[key\]/g) || []).length, 1, 'pickOwn reads inner[key] once');
  assert.equal(pickBody.includes('ownProperty.call(spec, key)'), true, 'own-property guard kept for outer spec');
  assert.equal(pickBody.includes('ownProperty.call(inner, key)'), true, 'own-property guard kept for nested fields');
  assert.equal((pickBody.match(/=>/g) || []).length, 0, 'pickOwn has no closures');
  assert.equal(/for\s*\(/.test(pickBody), false, 'pickOwn has no loops');

  const cif = stripLineComments(functionBody(BATCH_SOURCE, 'export function createInstanceFields(', '\n}\n\n// M852'));
  assert.equal((cif.match(/=>/g) || []).length, 0, 'createInstanceFields has no arrow closures');
  assert.equal(/\.(map|forEach|filter|reduce)\(/.test(cif), false, 'createInstanceFields uses no array closure helpers');
  assert.equal(/for\s*\(\s*const\s/.test(cif), false, 'createInstanceFields uses no for...of');
  assert.equal(/\bpick\s*\(/.test(cif), false, 'createInstanceFields uses no per-instance pick closure');
  for (const key of ['opacity', 'tx', 'ty', 'w', 'h', 'texturePage', 'glyphUvs', 'blur', 'spread']) {
    const reads = cif.split(`pickOwn(spec, inner, '${key}')`).length - 1;
    assert.equal(reads, 1, `createInstanceFields reads '${key}' through pickOwn exactly once`);
  }
  const roleReads = cif.split("pickOwn(spec, inner, 'role')").length - 1;
  assert.equal(roleReads, 2, 'role is read for the legacy shadow check and once for outline/form-control');
  assert.equal(cif.includes('hasAnyCarrierKey(spec, inner, OUTLINE_KEYS)'), true, 'outline carrier probe gates normalizeOutlinePackSpec');
  assert.equal(cif.includes('if (outlineCandidate) {'), true, 'normalizeOutlinePackSpec call is gated by the carrier probe');
  const litStart = cif.indexOf('const fields = {');
  assert.ok(litStart >= 0, 'fields literal present');
  const lit = cif.slice(litStart, cif.indexOf('};', litStart));
  const order = ['aRadius', 'aRadiusY', 'aPosSize', 'aMatLoc1', 'aMatLoc2', 'aColor', 'aParams', 'aExtra', 'aBorderColor', 'aClipRect', 'aUVRect'];
  let cursor = -1;
  for (const key of order) {
    const at = lit.indexOf(`${key}: null`);
    assert.ok(at > cursor, `fields literal declares ${key} in final key order`);
    cursor = at;
  }
  assert.equal(/return \{\s*stopBase:/.test(BATCH_SOURCE), false, 'resolveGradientStopsFor no longer allocates a pair object');
  assert.equal(BATCH_SOURCE.includes('GRADIENT_STOP_SLOTS.stopBase ='), true, 'gradient stop slots use the module scratch');
  assert.equal(BATCH_SOURCE.includes('ORIGIN_TOKEN_PAIR.xTok = xTok;'), true, 'origin tokens use the module scratch');
  assert.equal(/return \{ xTok, yTok \}/.test(BATCH_SOURCE), false, 'originTokensOf no longer allocates a pair object');
});
