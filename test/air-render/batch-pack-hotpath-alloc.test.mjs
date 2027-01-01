// M724: BATCHPACK — per-frame pack/upload hot-path temporary-allocation reduction
// in src/air-render/batch.mjs.
//
// The pack hot path (RenderBatcher.push -> expandShadowSpecs ->
// writeRenderInstance -> createInstanceFields, plus computeBatchesInto and the
// gradient/clip table builders) must stay byte/field-identical while no longer
// allocating avoidable per-item temporaries: no per-instance `pick` closure in
// createInstanceFields, no per-GLYPH `readBoxWidth` closure, no per-BOX IIFEs in
// normalizeOutlinePackSpec, no `for...of` iterators on the pack writer / texture
// unwrap / Gaussian taps / clip normalizer, and no `.map` closures for the
// 8-length radius interleave or the clip polygon key.
//
// This test pins:
//  1. A full golden digest over 35 representative specs (BOX / outline /
//     box-shadow / per-side border / GLYPH stroke / text-shadow / text-gradient
//     / linear+radial+conic gradient / form-control / clip polygon+inset+circle
//     / nested fields / plan item / texture) through createInstanceFields,
//     RenderBatcher.push+build, groupInstances, writeInstanceWithTextShadow,
//     expandShadowSpecs, GradientTableBuilder, ClipShapeTableBuilder and the
//     small helpers. The digest was captured from the pre-M724 implementation
//     and must match bit-for-bit (packed binary layout byte-identical).
//  2. Repeated and varying inputs produce identical bytes for identical inputs
//     (frame-to-frame determinism, no cross-frame table leaks).
//  3. Source-level guards: the hot functions contain no per-item closures or
//     iterator-producing loops (mutation check — reintroducing them turns this
//     test red).
//
// Pure Node (uses the committed unified core wasm for the value-core color
// adapter), LF only, no browser, no cargo.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as batchNs from '../../src/air-render/batch.mjs';
import {
  createInstanceFields,
  expandShadowSpecs,
  writeInstanceWithTextShadow,
  textShadowGaussianTaps,
  textShadowBlurSteps,
  unwrapTextureHandle,
  normalizeResolvedClipShape,
  RenderBatcher,
  GradientTableBuilder,
  ClipShapeTableBuilder,
  groupInstances,
} from '../../src/air-render/batch.mjs';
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

const RENDER_KIND = Object.freeze({
  BOX: 1, LINEAR_GRAD: 2, RADIAL_GRAD: 3, TEXTURE_QUAD: 4, GLYPH: 5,
  ART_TEXT_QUAD: 6, SVG_QUAD: 7, BACKDROP_BLUR: 8, LAYER_QUAD: 9,
});
const STRIDE = 44;

// Captured from the pre-M724 implementation (HEAD) over the identical `collect`
// harness below; byte-identical packed output requires the same digest.
const GOLDEN_SHA256 = 'e9a3bce8c35320403afab35739ad682da7c6f1a8ec791634a119480644dab684';

function makeSpecs() {
  return [
    ['box-array', { rect: [10, 20, 30, 40], color: [0.25, 0.5, 0.75, 1], radius: 4 }],
    ['box-obj', { rect: { x: 1, y: 2, w: 3, h: 4 }, color: '#ff8800', borderColor: 'rgba(0, 0, 0, 0.5)', borderWidth: 2 }],
    ['box-8radii', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], radius: [1, 2, 3, 4, 5, 6, 7, 8] }],
    ['box-radii-y', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], radius: [1, 2, 3, 4], radiusY: [5, 6, 7, 8] }],
    ['box-outline-obj', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], radius: 2, outline: { width: 2, color: [1, 0, 0, 1], offset: 3, style: 'dashed' } }],
    ['box-outline-flat', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], outlineWidth: 1.5, outlineColor: '#00ff00', outlineOffset: -2, outlineStyle: 'dotted' }],
    ['box-outline-role', { role: 'outline', rect: [0, 0, 10, 10], extra: [2, 1, 4, 0], color: [0, 0, 1, 1] }],
    ['box-boxshadow', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], boxShadow: [{ x: 1, y: 2, blur: 3, spread: 1, color: [0, 0, 0, 0.5] }, { offsetX: -1, offsetY: 0, blur: 0, spread: 0, color: [0, 0, 0, 0.25], inset: true }] }],
    ['box-perside', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], borderWidths: [1, 2, 3, 4], borderColors: [[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, 1], [1, 1, 0, 1]] }],
    ['box-shadow-obj', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], shadow: { blur: 4, spread: 2, offsetX: 1, offsetY: -1, inset: true, color: [0, 0, 0, 0.5] } }],
    ['box-matrix-origin', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], matrix: [1, 0.5, -0.5, 1, 4, 5], origin: 'bottom center' }],
    ['box-origin-obj', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], origin: { x: '25%', y: '10px' } }],
    ['box-opacity', { rect: [0, 0, 10, 10], color: [1, 0, 0, 1], opacity: 0.5 }],
    ['box-aParams', { aPosSize: [1, 2, 3, 4], aColor: [0.1, 0.2, 0.3, 0.4], aParams: [1, 2, -1, 0], aMatLoc1: [1, 0, 0, 1], aMatLoc2: [0, 0, 0, 0], aExtra: [1, 2, 3, 4], aBorderColor: [0, 0, 0, 0], aClipRect: [0, 0, -1, 0], aUVRect: [0, 0, 1, 1] }],
    ['glyph-stroke-obj', { kind: RENDER_KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], textStroke: { width: 2, color: [1, 0, 0, 1] } }],
    ['glyph-stroke-flat', { kind: RENDER_KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], strokeWidth: '1.6px', strokeColor: '#ff0000', sdfRadiusPx: 0.75 }],
    ['glyph-stroke-raw-bit', { kind: RENDER_KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], flags: 16 }],
    ['glyph-textshadow', { kind: RENDER_KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], textShadow: [{ x: 1, y: 2, blur: 4, color: [0, 0, 0, 0.5] }, { x: -1, y: 0, blur: 0, color: 'rgba(255,0,0,0.5)' }] }],
    ['glyph-textgradient', { kind: RENDER_KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], textGradient: { kind: 'linear', angle: 45, stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] }, textGradientFrame: [0, 0, 100, 50] }],
    ['glyph-textgradient-noframe', { kind: RENDER_KIND.GLYPH, rect: [5, 6, 10, 10], color: [1, 1, 1, 1], textGradient: [{ pos: 0.2, color: [1, 0, 0, 1] }, { pos: 0.8, color: [0, 0, 1, 1] }] }],
    ['linear-grad', { kind: RENDER_KIND.LINEAR_GRAD, rect: [0, 0, 100, 100], gradient: { kind: 'linear', angle: 30, stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] } }],
    ['linear-grad-rep', { kind: RENDER_KIND.LINEAR_GRAD, rect: [0, 0, 100, 100], color: [1, 1, 1, 1], gradient: { kind: 'linear', angle: 90, repeating: true, stops: [[0, [1, 0, 0, 1]], [0.5, [0, 1, 0, 1]], [1, [0, 0, 1, 1]]] } }],
    ['radial-grad', { kind: RENDER_KIND.RADIAL_GRAD, rect: [0, 0, 200, 100], color: [1, 1, 1, 1], gradient: { kind: 'radial', rx: 80, ry: 40, centerX: 100, centerY: 50, stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] } }],
    ['conic-grad', { kind: 'conic', rect: [0, 0, 100, 100], color: [1, 1, 1, 1], gradient: { kind: 'conic', fromAngleDeg: 45, center: { x: '25%', y: 'center' }, stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] } }],
    ['form-range', { role: 'form-control', rect: [0, 0, 100, 20], color: [0.5, 0.5, 0.5, 1], borderColor: [0.1, 0.2, 0.3, 1], radius: 10, extra: [0, 0.25, 0, 1] }],
    ['form-checkbox', { rect: [0, 0, 16, 16], color: [1, 1, 1, 1], accentColor: [0, 0.5, 1, 1], formControlKind: 'checkbox', checked: true }],
    ['form-radio', { rect: [0, 0, 16, 16], color: [1, 1, 1, 1], borderColor: [0.2, 0.2, 0.2, 1], formControl: { kind: 'radio', checked: true, dotScale: 0.5 } }],
    ['clip-polygon', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], resolvedClipPath: { type: 'polygon', fillRule: 'evenodd', points: [[0, 0], [10, 0], [10, 10], [0, 10]] } }],
    ['clip-inset', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], resolvedClipPath: { type: 'inset', rect: [1, 1, 8, 8], round: { horizontal: [1, 2, 3, 4], vertical: [4, 3, 2, 1] } } }],
    ['clip-circle', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], resolvedClipPath: { type: 'circle', center: [5, 5], radius: 4 } }],
    ['clip-slot', { rect: [0, 0, 10, 10], color: [1, 1, 1, 1], clipSlot: 3 }],
    ['nested-fields', { fields: { rect: [1, 2, 3, 4], color: [0.1, 0.2, 0.3, 1], radius: [1, 1, 1, 1], kind: 1 }, extra: [1, 0, 0, 0] }],
    ['plan-item', { role: 'box', rect: [0, 0, 50, 20], color: [0.2, 0.4, 0.6, 1], radius: [4, 4, 4, 4], extra: [2, 0, 0, 0], opacity: 0.8 }],
    ['texture-meta', { kind: RENDER_KIND.TEXTURE_QUAD, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], texOrAtlasPage: 2, aUVRect: [0.1, 0.2, 0.3, 0.4] }],
  ];
}

function normBatches(bs) {
  return bs.map((b) => ({
    firstInstance: b.firstInstance, instanceOffset: b.instanceOffset, count: b.count, instanceCount: b.instanceCount,
    byteOffset: b.byteOffset, byteLength: b.byteLength, kind: b.kind, texturePage: b.texturePage,
    program: b.program, programKey: b.programKey, texture: b.texture, textureKey: b.textureKey,
    hasGradient: b.hasGradient, hasClipPath: b.hasClipPath, scissor: b.scissor,
  }));
}

function collect() {
  const specs = makeSpecs();
  const out = {};
  out.fields = [];
  for (const [name, spec] of specs) {
    const gb = new GradientTableBuilder();
    const cb = new ClipShapeTableBuilder();
    let res = null;
    let err = null;
    try {
      res = createInstanceFields(spec, gb, cb);
    } catch (e) {
      err = String((e && e.message) || e);
    }
    out.fields.push([name, res, err, gb.stopCount, Array.from(gb.data.subarray(0, gb.stopCount * 8)), cb.shapeCount]);
  }
  const sequence = [
    [specs[0][1], { program: 'p1', texture: null, scissor: [0, 0, 10, 10] }],
    [specs[1][1], { program: 'p1', texture: null, scissor: [0, 0, 10, 10] }],
    [specs[18][1], { program: 'p2', texture: { glTexture: 7 }, scissor: null }],
    [specs[19][1], { program: 'p2', texture: { glTexture: 7 }, scissor: null }],
    [specs[8][1], undefined],
    [specs[5][1], { program: 'p1', texture: null, scissor: [0, 0, 10, 10] }],
    [specs[25][1], { program: 'p3', texture: null, scissor: [0, 0, 10, 10] }],
    [specs[24][1], undefined],
    [specs[23][1], undefined],
  ];
  const batcher = new RenderBatcher({ initialCapacity: 2 });
  for (const [spec, m] of sequence) batcher.push(spec, m);
  const built = batcher.build();
  out.batcher = {
    count: built.count,
    instanceCount: built.instanceCount,
    drawCalls: built.drawCalls,
    capacityInstances: built.capacityInstances,
    instanceBufferBytes: built.instanceBufferBytes,
    instances: Array.from(built.instances.subarray(0, built.count * STRIDE)),
    batches: normBatches(built.batches),
    gradTable: { stopCount: built.gradTable.stopCount, width: built.gradTable.width, height: built.gradTable.height, usedTexels: built.gradTable.usedTexels, version: built.gradTable.version, data: Array.from(built.gradTable.data.subarray(0, built.gradTable.stopCount * 8)) },
    clipTable: { shapeCount: built.clipTable.shapeCount, usedRows: built.clipTable.usedRows, width: built.clipTable.width, height: built.clipTable.height, version: built.clipTable.version },
  };
  const batcher2 = new RenderBatcher({ initialCapacity: 2 });
  for (const [spec, m] of sequence) batcher2.push(spec, m);
  const built2 = batcher2.build();
  out.batcherRepeatIdentical = JSON.stringify(Array.from(built2.instances.subarray(0, built2.count * STRIDE))) === JSON.stringify(out.batcher.instances)
    && JSON.stringify(normBatches(built2.batches)) === JSON.stringify(out.batcher.batches);
  const grouped = groupInstances(sequence.map(([spec]) => spec), sequence.length, { gradientTableBuilder: new GradientTableBuilder(), clipTableBuilder: new ClipShapeTableBuilder() });
  out.grouped = {
    count: grouped.count,
    instanceCount: grouped.instanceCount,
    drawCalls: grouped.drawCalls,
    instances: Array.from(grouped.instances.subarray(0, grouped.count * STRIDE)),
    batches: normBatches(grouped.batches),
    gradTable: { stopCount: grouped.gradTable.stopCount, data: Array.from(grouped.gradTable.data.subarray(0, grouped.gradTable.stopCount * 8)) },
    clipTable: { shapeCount: grouped.clipTable.shapeCount, width: grouped.clipTable.width },
  };
  const target = new Float32Array(STRIDE * 48);
  const log = [];
  let idx = 0;
  for (const [name, spec] of specs) {
    idx = writeInstanceWithTextShadow(target, idx, spec, new GradientTableBuilder(), (item, i) => log.push([name, i, item && typeof item === 'object' ? (item.role || null) : null]), new ClipShapeTableBuilder());
  }
  out.writeShadow = { idx, log, target: Array.from(target.subarray(0, idx * STRIDE)) };
  out.expand = specs.map(([name, spec]) => {
    const ex = expandShadowSpecs(spec);
    return [name, ex.length, ex.map((it) => (it && typeof it === 'object' ? (it.role || (it.fields ? 'fields' : 'plain')) : typeof it))];
  });
  const gb = new GradientTableBuilder();
  const gseq = [
    [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }],
    [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }],
    [[[1, 0, 0, 1], [0, 1, 0, 1]]],
    [[[0, 1, 0, 1], [0, 0, 1, 1]]],
    [{ offset: 0.5, color: [0.2, 0.3, 0.4, 0.5] }, { color: [1, 1, 1, 1] }],
  ];
  out.gradSeq = gseq.map((arg) => gb.addStops(arg));
  out.gradSeqData = Array.from(gb.data.subarray(0, gb.stopCount * 8));
  out.gradSeqCount = gb.stopCount;
  const cb = new ClipShapeTableBuilder({ initialRows: 2 });
  const shapes = [
    { type: 'polygon', fillRule: 'evenodd', points: [[0, 0], [10, 0], [10, 10]] },
    { type: 'polygon', fillRule: 'evenodd', points: [[0, 0], [10, 0], [10, 10]] },
    { type: 'polygon', fillRule: 'nonzero', points: [[0, 0], [10, 0], [10, 10]] },
    { type: 'inset', rect: [1, 2, 8, 8], round: { horizontal: [1, 2, 3, 4], vertical: [4, 3, 2, 1] } },
    { type: 'circle', center: [5, 5], radius: 4 },
    { type: 'ellipse', center: [5, 5], radiusX: 4, radiusY: 2 },
    { type: 'circle', center: [0, 0], radius: 0 },
  ];
  out.clipSeq = shapes.map((s) => cb.addShape(s));
  out.clipSeqCount = cb.shapeCount;
  out.clipSeqData = Array.from(cb.data.subarray(0, cb.shapeCount * (cb.data.length / cb.capacityRows)));
  out.clipSeqShapes = Array.from({ length: cb.shapeCount }, (_, i) => cb.shapeAt(i));
  out.gaussTaps = [0, 0.3, 0.5, 2, 10, 1000, NaN].map((b) => [b, [0, 0.5, 1, NaN].map((a) => textShadowGaussianTaps(b, a))]);
  out.blurSteps = [0, 2, 8, 100].map((b) => textShadowBlurSteps(b, 0.5));
  out.unwrap = [
    null, 5, 'tex', { texture: 7 }, { glTexture: { handle: 9 } }, { texture: { texture: { texture: 1 } } },
    { texture: { texture: { texture: { texture: 2 } } } }, { handle: null }, { other: 1 },
  ].map((v) => unwrapTextureHandle(v));
  out.clipNorm = shapes.map((s) => normalizeResolvedClipShape(s));
  out.radiiPair = [
    [1, 2, 3, 4, 5, 6, 7, 8], [2], [1, 2], { tl: 1, tr: 2, br: 3, bl: 4 },
  ].map((r) => createInstanceFields({ rect: [0, 0, 1, 1], color: [1, 1, 1, 1], radius: r }));
  out.names = Object.keys(batchNs).sort();
  return out;
}

function functionBody(name, terminator = '\n}\n') {
  const start = BATCH_SOURCE.indexOf(name);
  assert.ok(start >= 0, `${name} present in batch.mjs`);
  const end = BATCH_SOURCE.indexOf(terminator, start);
  assert.ok(end > start, `${name} body terminator found`);
  return BATCH_SOURCE.slice(start, end + terminator.length);
}

function stripLineComments(code) {
  return code.split('\n').map((line) => line.replace(/\/\/.*$/, '')).join('\n');
}

test('M724 golden: packed fields/instances/tables are byte-identical to the pre-M724 digest', () => {
  withRealAdapter(() => {
    const out = collect();
    const digest = createHash('sha256').update(JSON.stringify(out)).digest('hex');
    assert.equal(digest, GOLDEN_SHA256);
    assert.equal(out.batcherRepeatIdentical, true);
    // Key layout invariants (redundant with the digest, kept as readable pins).
    assert.equal(out.batcher.count, 14);
    assert.equal(out.batcher.drawCalls, 6);
    assert.equal(out.grouped.count, 14);
    assert.equal(out.writeShadow.idx, 69);
    assert.deepEqual(out.fields.find((f) => f[0] === 'box-8radii')[1].aRadius, [1, 3, 5, 7]);
    assert.deepEqual(out.fields.find((f) => f[0] === 'box-8radii')[1].aRadiusY, [2, 4, 6, 8]);
    assert.equal(out.fields.every((f) => f[2] === null), true);
  });
});

test('M724 repeated and varying inputs: identical frames produce identical bytes, tables reset per frame', () => {
  withRealAdapter(() => {
    const specs = makeSpecs();
    const frameInputs = [
      specs[0][1], specs[1][1], specs[4][1], specs[7][1], specs[8][1], specs[14][1],
      specs[17][1], specs[18][1], specs[20][1], specs[22][1], specs[23][1], specs[24][1],
      specs[27][1], specs[28][1], specs[31][1], specs[33][1],
    ];
    const batcher = new RenderBatcher({ initialCapacity: 4 });
    const frames = [];
    for (let frame = 0; frame < 4; frame += 1) {
      batcher.reset();
      // Vary order/content across frames, then repeat frame 0's input at frame 3.
      const inputs = frame === 1 ? frameInputs.slice().reverse()
        : (frame === 2 ? frameInputs.slice(0, 7) : frameInputs);
      for (const item of inputs) batcher.push(item);
      const built = batcher.build();
      frames.push({
        count: built.count,
        bytes: Array.from(built.instances.subarray(0, built.count * STRIDE)),
        batches: normBatches(built.batches),
        grad: Array.from(built.gradTable.data.subarray(0, built.gradTable.stopCount * 8)),
        gradStops: built.gradTable.stopCount,
        clipShapes: built.clipTable.shapeCount,
      });
    }
    assert.deepEqual(frames[3], frames[0], 'frame 0 repeated after differing frames yields identical bytes and tables');
    assert.notDeepEqual(frames[1].bytes, frames[0].bytes, 'reversed frame differs');
    assert.notDeepEqual(frames[2].bytes, frames[0].bytes, 'partial frame differs');
    assert.equal(frames[3].gradStops, frames[0].gradStops);
    assert.equal(frames[3].clipShapes, frames[0].clipShapes);

    // groupInstances with the same input array twice gives identical output.
    const g1 = groupInstances(frameInputs.slice(), frameInputs.length);
    const g2 = groupInstances(frameInputs.slice(), frameInputs.length);
    assert.deepEqual(
      Array.from(g1.instances.subarray(0, g1.count * STRIDE)),
      Array.from(g2.instances.subarray(0, g2.count * STRIDE)),
    );
    assert.deepEqual(normBatches(g1.batches), normBatches(g2.batches));

    // writeInstanceWithTextShadow repeated on the same spec writes the same bytes.
    const t1 = new Float32Array(STRIDE * 8);
    const t2 = new Float32Array(STRIDE * 8);
    const n1 = writeInstanceWithTextShadow(t1, 0, specs[17][1], new GradientTableBuilder(), null, new ClipShapeTableBuilder());
    const n2 = writeInstanceWithTextShadow(t2, 0, specs[17][1], new GradientTableBuilder(), null, new ClipShapeTableBuilder());
    assert.equal(n1, n2);
    assert.deepEqual(Array.from(t1.subarray(0, n1 * STRIDE)), Array.from(t2.subarray(0, n2 * STRIDE)));
  });
});

test('M724 helpers: unwrap depth limit, 8-length radii interleave, polygon clip key dedupe, Gaussian taps shape', () => {
  withRealAdapter(() => {
    // unwrapTextureHandle walks up to 4 wrapper levels, then returns the value as-is.
    assert.equal(unwrapTextureHandle({ texture: { glTexture: { handle: 9 } } }), 9);
    assert.equal(unwrapTextureHandle({ texture: { texture: { texture: { texture: 2 } } } }), 2);
    assert.equal(unwrapTextureHandle({ texture: { texture: { texture: { texture: { texture: 3 } } } } }).texture, 3);
    assert.equal(unwrapTextureHandle({ handle: null }), null);
    assert.deepEqual(unwrapTextureHandle({ other: 1 }), { other: 1 });

    // 8-length interleaved radii: horizontal takes even indices, vertical odd.
    const f = createInstanceFields({ rect: [0, 0, 10, 10], color: [1, 1, 1, 1], radius: [1, 2, 3, 4, 5, 6, 7, 8] });
    assert.deepEqual(f.aRadius, [1, 3, 5, 7]);
    assert.deepEqual(f.aRadiusY, [2, 4, 6, 8]);

    // Clip polygon key dedupes identical vertex lists and separates differing ones.
    const cb = new ClipShapeTableBuilder({ initialRows: 2 });
    const p = { type: 'polygon', fillRule: 'evenodd', points: [[0, 0], [10, 0], [10, 10]] };
    assert.equal(cb.addShape(p), 0);
    assert.equal(cb.addShape({ type: 'polygon', fillRule: 'evenodd', points: [[0, 0], [10, 0], [10, 10]] }), 0);
    assert.equal(cb.addShape({ type: 'polygon', fillRule: 'evenodd', points: [[0, 0], [10, 0], [10, 11]] }), 1);
    assert.equal(cb.addShape({ type: 'polygon', fillRule: 'nonzero', points: [[0, 0], [10, 0], [10, 10]] }), 2);
    assert.equal(cb.shapeCount, 3);

    // Gaussian taps: sharp fallback is one zero-offset tap; blur >= 0.5 is the 24-tap kernel.
    assert.deepEqual(textShadowGaussianTaps(0, 0.5), [{ dx: 0, dy: 0, alphaFactor: 0.5 }]);
    const taps = textShadowGaussianTaps(4, 0.5);
    assert.equal(taps.length, 24);
    const sum = taps.reduce((acc, t) => acc + Math.pow(1 - t.alphaFactor, 1) / 0.5, 0);
    assert.ok(Number.isFinite(sum));
    assert.equal(taps.every((t) => Number.isFinite(t.dx) && Number.isFinite(t.dy) && t.alphaFactor >= 0 && t.alphaFactor <= 1), true);
  });
});

test('M724 allocation guards: hot pack functions carry no per-item closures or iterator loops', () => {
  // createInstanceFields: no per-instance closure, no array-closure helpers, no for...of.
  const cif = stripLineComments(functionBody('export function createInstanceFields(', '\n}\n\n// M852'));
  assert.equal((cif.match(/=>/g) || []).length, 0, 'createInstanceFields has no arrow closures');
  assert.equal(/\.(map|forEach|filter|reduce)\(/.test(cif), false, 'createInstanceFields uses no array closure helpers');
  assert.equal(/for\s*\(\s*const\s/.test(cif), false, 'createInstanceFields uses no for...of');
  assert.equal(/\bpick\s*\(/.test(cif), false, 'createInstanceFields no longer defines/uses a pick closure');

  // writeInstanceWithTextShadow: indexed loop, no for...of iterator, no closures.
  const wits = functionBody('export function writeInstanceWithTextShadow(');
  assert.equal(/for\s*\(\s*const\s/.test(wits), false, 'writeInstanceWithTextShadow uses no for...of');
  assert.equal((wits.match(/=>/g) || []).length, 0, 'writeInstanceWithTextShadow has no arrow closures');

  // textShadowGaussianTaps: preallocated array + indexed loop, no for...of.
  const taps = functionBody('export function textShadowGaussianTaps(');
  assert.equal(/for\s*\(\s*const\s/.test(taps), false, 'textShadowGaussianTaps uses no for...of');
  assert.equal(/\.push\(/.test(taps), false, 'textShadowGaussianTaps preallocates the taps array');

  // unwrapTextureHandle: indexed loop, no for...of.
  const unwrap = functionBody('export function unwrapTextureHandle(');
  assert.equal(/for\s*\(\s*const\s/.test(unwrap), false, 'unwrapTextureHandle uses no for...of');

  // normalizeRadiiPair: no .map closures for the 8-length interleave.
  const radiiPair = functionBody('function normalizeRadiiPair(');
  assert.equal(/\.map\(/.test(radiiPair), false, 'normalizeRadiiPair uses no .map closures');
  assert.equal((radiiPair.match(/=>/g) || []).length, 0, 'normalizeRadiiPair has no arrow closures');

  // _shapeKey: polygon key built by concatenation, no .map closure.
  const shapeKey = functionBody('  _shapeKey(normalized) {', '\n  }\n');
  assert.equal(/\.map\(/.test(shapeKey), false, '_shapeKey uses no .map closures');
  assert.equal((shapeKey.match(/=>/g) || []).length, 0, '_shapeKey has no arrow closures');

  // normalizeOutlinePackSpec: no IIFE / per-call closures.
  const outlinePack = functionBody('function normalizeOutlinePackSpec(');
  assert.equal(outlinePack.includes('(() =>'), false, 'normalizeOutlinePackSpec has no IIFE closures');
  assert.equal((outlinePack.match(/=>/g) || []).length, 0, 'normalizeOutlinePackSpec has no arrow closures');

  // glyph-gradient stops interning: no .map closure in createInstanceFields (covered above) — verify source text directly.
  assert.equal(/gradNorm\.stops\.map\(/.test(BATCH_SOURCE), false, 'glyph gradient stops are not mapped through a closure');
  assert.equal(/readBoxWidth/.test(BATCH_SOURCE), false, 'per-GLYPH readBoxWidth closure removed');
});
