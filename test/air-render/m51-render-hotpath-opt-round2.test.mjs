// M51: render hot-path optimization round 2 — parity and gating tests.
//
// Pins the round-2 optimizations in src/air-render while proving byte/stats
// parity with the pre-M51 semantics:
// - expander carrier-key fast rejects (batch.mjs): plain BOX/GLYPH/gradient
//   specs return the identity element without running the expander bodies,
//   while every carrier family (outer, fields-nested, prototype-nested)
//   still expands to the same instance list;
// - createInstanceFields bound reader, deduped reads and the bounded
//   parseColor string memo keep packed instance bytes identical and return
//   fresh, mutation-safe color arrays;
// - renderer canonicalization carrier probe: plain items skip the per-frame
//   repack sweep, while every repack trigger (shadows, outline, text stroke,
//   form-control, per-side borders, resolved clip shapes, conic kinds, role
//   bands, tree-inherited clips) still repacks;
// - computeBatchesInto option hoisting keeps batch grouping parity;
// - _trackInstanceClips local-state accounting matches the per-instance
//   reference accounting.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const priorValueProvider = getValueCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
setValueCoreAdapterProvider(valueCoreAdapter);
test.after(() => {
  setValueCoreAdapterProvider(priorValueProvider);
});
import {
  RenderBatcher,
  GradientTableBuilder,
  ClipShapeTableBuilder,
  groupInstances,
  writeRenderInstance,
  expandShadowSpecs,
  expandBoxShadowSpecs,
  expandOutlineSpecs,
  expandFormControlSpecs,
  expandPerSideBorderSpecs,
  expandGlyphTextShadowSpecs,
  normalizeTextStrokeSpec,
  normalizePerSideBorderWidths,
  parseColor,
} from '../../src/air-render/batch.mjs';
import { INSTANCE_FLAGS } from '../../src/air-render/shaders.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL2 } from './mock-gl.mjs';

const STRIDE = INSTANCE_STRIDE_FLOATS;
const CLIP_OFFSET = 32; // aClipRect.x offset floats
const PARAMS_OFFSET = 20; // aParams.kind offset floats
const TEX = { handle: {} };

function bytesOf(view) {
  return Buffer.from(view.buffer, view.byteOffset, view.byteLength);
}

function plainBox(extra = {}) {
  return { kind: RENDER_KIND.BOX, rect: [0, 0, 10, 10], color: [1, 0, 0, 1], borderWidth: 1, borderColor: [0, 0, 0, 1], ...extra };
}

function plainGlyph(extra = {}) {
  return { kind: RENDER_KIND.GLYPH, rect: [0, 0, 20, 20], color: [1, 1, 1, 1], uvRect: [0, 0, 1, 1], ...extra };
}

function plainLinear(extra = {}) {
  return { kind: RENDER_KIND.LINEAR_GRAD, rect: [0, 0, 20, 20], angle: 90, stops: [[1, 0, 0, 1, 0], [0, 0, 1, 1, 1]], ...extra };
}

// Specs carrying one representative of every carrier family the fast rejects
// must keep expanding.
function carrierSpecs() {
  return [
    plainBox({ rect: [0, 0, 10, 10] }),
    plainGlyph(),
    plainLinear(),
    plainBox({ boxShadow: [{ x: 1, y: 2, blur: 3, spread: 0, color: 'rgba(0, 0, 0, 0.5)' }] }),
    plainBox({ fields: { boxShadow: [{ x: 1, y: 1, blur: 2, color: '#000' }] } }),
    plainBox({ boxShadows: [{ x: 2, y: 0, blur: 0, color: '#123456' }] }),
    plainBox({ outline: { width: 2, color: '#0f0', offset: 1 } }),
    plainBox({ fields: { outlineWidth: 3, outlineColor: '#00f', outlineOffset: -1 } }),
    plainBox({ borderWidths: [1, 2, 3, 4], borderColor: '#abc', borderWidth: 4 }),
    plainBox({ borderWidthLeft: 3, borderColor: '#abc', borderWidth: 3 }),
    plainBox({ formControl: { kind: 'range', fraction: 0.5, accentColor: [0, 0, 1, 1] } }),
    plainBox({ fields: { formControl: { kind: 'checkbox', checked: true, accentColor: [0, 1, 0, 1] } } }),
    plainGlyph({ textShadow: [{ x: 2, y: 2, blur: 0, color: [1, 0, 0, 0.5] }] }),
    plainGlyph({ textStroke: { width: 1.5, color: '#000' } }),
    plainGlyph({ fields: { strokeWidth: 2, strokeColor: '#fff' } }),
    plainGlyph({ textGradient: { kind: 'linear', angle: 90, stops: [[1, 0, 0, 1, 0], [0, 0, 1, 1, 1]] } }),
    plainBox({ resolvedClipPath: { type: 'inset', rect: { x: 0, y: 0, w: 8, h: 8 } } }),
    { kind: RENDER_KIND.BOX, role: 'outline', rect: [0, 0, 10, 1], color: [1, 0, 0, 1], extra: [2, 0, 0, 0] },
    plainBox({ kind: 'conic', rect: [0, 0, 20, 20], stops: [[1, 0, 0, 1, 0], [0, 0, 1, 1, 1]] }),
    { kind: RENDER_KIND.RADIAL_GRAD, rect: [0, 0, 20, 20], radius: 5, stops: [[1, 0, 0, 1, 0], [0, 0, 1, 1, 1]] },
  ];
}

function writeReference(specs) {
  const gradBuilder = new GradientTableBuilder();
  const clipBuilder = new ClipShapeTableBuilder();
  const expansions = [];
  let expandedCount = 0;
  for (const spec of specs) {
    const expansion = expandShadowSpecs(spec);
    expansions.push(expansion);
    expandedCount += expansion.length;
  }
  const data = new Float32Array(expandedCount * STRIDE);
  let index = 0;
  for (const expansion of expansions) {
    for (const item of expansion) {
      writeRenderInstance(data, index, item, gradBuilder, clipBuilder);
      index += 1;
    }
  }
  return {
    data,
    count: index,
    gradTable: gradBuilder.build(),
    clipTable: clipBuilder.build(),
  };
}

test('M51 expander fast paths: plain BOX/GLYPH/gradient specs stay identity across every expander', () => {
  const specs = [
    plainBox(),
    plainBox({ fields: { unrelated: 1 } }),
    plainGlyph(),
    plainLinear(),
    { kind: RENDER_KIND.RADIAL_GRAD, rect: [0, 0, 20, 20], radius: 5, stops: [[1, 0, 0, 1, 0], [0, 0, 1, 1, 1]] },
    { kind: RENDER_KIND.TEXTURE_QUAD, rect: [0, 0, 16, 16], color: [1, 1, 1, 1], uvRect: [0, 0, 1, 1] },
  ];
  for (const spec of specs) {
    for (const [name, fn] of [
      ['expandShadowSpecs', expandShadowSpecs],
      ['expandBoxShadowSpecs', expandBoxShadowSpecs],
      ['expandOutlineSpecs', expandOutlineSpecs],
      ['expandFormControlSpecs', expandFormControlSpecs],
      ['expandPerSideBorderSpecs', expandPerSideBorderSpecs],
      ['expandGlyphTextShadowSpecs', expandGlyphTextShadowSpecs],
    ]) {
      const out = fn(spec);
      assert.equal(out.length, 1, `${name} keeps a plain spec as identity`);
      assert.equal(out[0], spec, `${name} returns the original spec object`);
    }
    assert.equal(normalizeTextStrokeSpec(spec), null, 'no stroke carrier -> null stroke');
    assert.equal(normalizePerSideBorderWidths(spec), null, 'no per-side carrier -> null widths');
  }
  // Non-object inputs stay identity everywhere.
  for (const bad of [null, undefined, 42, 'x', [1, 2, 3], new Float32Array(4)]) {
    assert.deepEqual(expandShadowSpecs(bad), [bad]);
    assert.deepEqual(expandBoxShadowSpecs(bad), [bad]);
    assert.deepEqual(expandOutlineSpecs(bad), [bad]);
    assert.deepEqual(expandFormControlSpecs(bad), [bad]);
    assert.deepEqual(expandPerSideBorderSpecs(bad), [bad]);
    assert.deepEqual(expandGlyphTextShadowSpecs(bad), [bad]);
    assert.equal(normalizeTextStrokeSpec(bad), null);
  }
});

test('M51 expander carriers still expand: outer, fields-nested and prototype-nested declarations', () => {
  const shadow = [{ x: 1, y: 2, blur: 3, spread: 0, color: 'rgba(0, 0, 0, 0.5)' }];
  const outline = { width: 2, color: '#0f0', offset: 1 };
  const stroke = { width: 1.5, color: '#000' };
  const textShadow = [{ x: 2, y: 2, blur: 0, color: [1, 0, 0, 0.5] }];
  const cases = [
    ['boxShadow outer', plainBox({ boxShadow: shadow }), 'box', 2],
    ['boxShadows outer', plainBox({ boxShadows: shadow }), 'box', 2],
    ['boxShadow fields', plainBox({ fields: { boxShadow: shadow } }), 'box', 2],
    ['outline outer', plainBox({ outline }), 'box', 2],
    ['outline flat alias', plainBox({ outlineWidth: 2, outlineColor: '#0f0' }), 'box', 2],
    ['outline fields', plainBox({ fields: { outline } }), 'box', 2],
    ['outline fields flat alias', plainBox({ fields: { outlineWidth: 2, outlineColor: '#0f0' } }), 'box', 2],
    ['formControl outer', plainBox({ formControl: { kind: 'range', fraction: 0.5, accentColor: [0, 0, 1, 1] } }), 'box', 2],
    ['formControl fields', plainBox({ fields: { formControl: { kind: 'range', fraction: 0.25, accentColor: [0, 1, 0, 1] } } }), 'box', 2],
    ['per-side borderWidths', plainBox({ borderWidths: [0, 0, 0, 3] }), 'perSide', 2],
    ['per-side longhand', plainBox({ borderWidthTop: 2 }), 'perSide', 2],
    ['per-side fields', plainBox({ fields: { borderWidths: [0, 0, 2, 0] } }), 'perSide', 2],
    ['glyph textShadow', plainGlyph({ textShadow }), 'glyph', 2],
    ['glyph textStroke box', plainGlyph({ textStroke: stroke }), 'glyph', 2],
    ['glyph stroke flat aliases', plainGlyph({ strokeWidth: 1.5, strokeColor: '#000' }), 'glyph', 2],
    ['glyph stroke fields nested', plainGlyph({ fields: { textStroke: stroke } }), 'glyph', 2],
  ];
  for (const [label, spec, route, expectedLength] of cases) {
    let out;
    if (route === 'box') out = expandShadowSpecs(spec);
    else if (route === 'perSide') out = expandPerSideBorderSpecs(spec);
    else out = expandShadowSpecs(spec);
    assert.equal(out.length, expectedLength, `${label}: expanded length`);
  }

  // Prototype-nested carriers: the inner box/text shadow expanders read the
  // nested fields object by direct property access, so a prototype-carried
  // layer must still expand (the fast reject probes nested keys with `in`).
  const protoShadowSpec = plainBox({ fields: Object.create({ boxShadow: shadow }) });
  assert.equal(expandShadowSpecs(protoShadowSpec).length, 2, 'prototype-nested boxShadow expands');
  assert.equal(expandBoxShadowSpecs(protoShadowSpec).length, 2, 'expandBoxShadowSpecs honors prototype-nested layers');
  const protoTextShadow = plainGlyph({ fields: Object.create({ textShadow }) });
  assert.equal(expandShadowSpecs(protoTextShadow).length, 2, 'prototype-nested textShadow expands');
  assert.equal(expandGlyphTextShadowSpecs(protoTextShadow).length, 2, 'expandGlyphTextShadowSpecs honors prototype-nested layers');

  // Hostile specs never throw from the fast rejects.
  const throwing = new Proxy(plainBox(), {
    getOwnPropertyDescriptor() { throw new Error('hostile descriptor trap'); },
    has() { throw new Error('hostile has trap'); },
    get() { throw new Error('hostile get trap'); },
  });
  assert.doesNotThrow(() => expandShadowSpecs(throwing));
  assert.equal(expandShadowSpecs(throwing).length, 1, 'hostile proxy degrades to identity');
});

test('M51 groupInstances / RenderBatcher byte parity across carrier families', () => {
  const specs = carrierSpecs().concat(plainBox({ rect: [3, 4, 12, 8], color: '#123456', radius: 3 }));
  const reference = writeReference(specs);
  const grouped = groupInstances(specs);
  const batched = new RenderBatcher({ initialCapacity: 512 }).batch(specs);
  assert.equal(grouped.instanceCount, reference.count, 'groupInstances expansion count');
  assert.equal(batched.instanceCount, reference.count, 'RenderBatcher expansion count');
  assert.equal(
    Buffer.compare(bytesOf(grouped.instances.subarray(0, grouped.instanceCount * STRIDE)), bytesOf(reference.data)),
    0,
    'groupInstances bytes match the reference writer',
  );
  assert.equal(
    Buffer.compare(bytesOf(batched.instances.subarray(0, batched.count * STRIDE)), bytesOf(reference.data)),
    0,
    'RenderBatcher bytes match the reference writer',
  );
  assert.equal(grouped.gradTable.stopCount, reference.gradTable.stopCount);
  assert.equal(Buffer.compare(bytesOf(grouped.gradTable.data), bytesOf(reference.gradTable.data)), 0, 'gradient table parity');
  assert.equal(grouped.clipTable.shapeCount, reference.clipTable.shapeCount);
  assert.equal(Buffer.compare(bytesOf(grouped.clipTable.data), bytesOf(reference.clipTable.data)), 0, 'clip table parity');
  assert.deepEqual(
    grouped.batches.map((b) => [b.firstInstance, b.count, b.kind, b.hasGradient, b.hasClipPath]),
    batched.batches.map((b) => [b.firstInstance, b.count, b.kind, b.hasGradient, b.hasClipPath]),
    'batch grouping parity',
  );
});

test('M51 parseColor string memo: identical values, fresh arrays, unchanged error split and currentColor path', () => {
  const first = parseColor('#ff8800');
  const second = parseColor('#ff8800');
  assert.deepEqual(second, first, 'repeated string colors parse identically');
  assert.notEqual(first, second, 'each call returns a fresh array');
  second[0] = 0.125;
  assert.deepEqual(parseColor('#ff8800'), first, 'mutating a returned array never corrupts the memo');

  const named = parseColor('red');
  assert.deepEqual(parseColor('red'), named, 'named colors memoize identically');
  assert.notEqual(parseColor('red'), named);

  assert.throws(() => parseColor('#zz'), RangeError, 'invalid functional/hex shape still throws RangeError');
  assert.throws(() => parseColor('not-a-color'), TypeError, 'unsupported color still throws TypeError');
  assert.throws(() => parseColor('currentColor'), TypeError, 'bare currentColor still throws TypeError');

  const resolved = parseColor('currentColor', { r: 0.25, g: 0.5, b: 0.75, a: 1 });
  assert.deepEqual(resolved, [0.25, 0.5, 0.75, 1], 'currentColor resolves through the canonical second argument');
  assert.deepEqual(parseColor('currentColor', { r: 0.25, g: 0.5, b: 0.75, a: 1 }), resolved);

  // Array inputs are never memoized and stay fresh.
  const arr = [0.1, 0.2, 0.3, 0.4];
  const fromArrayA = parseColor(arr);
  const fromArrayB = parseColor(arr);
  assert.deepEqual(fromArrayA, [0.1, 0.2, 0.3, 0.4]);
  assert.notEqual(fromArrayA, fromArrayB);
});

test('M51 renderer canonicalization probe: plain items skip repack, every carrier family still repacks', () => {
  const shadow = [{ x: 1, y: 2, blur: 3, spread: 0, color: 'rgba(0, 0, 0, 0.5)' }];
  const outline = { width: 2, color: '#0f0', offset: 1 };
  const cases = [
    ['plain box', { ...plainBox(), flags: 0 }, {}, false, 1],
    ['plain glyph', { ...plainGlyph(), flags: 0 }, {}, false, 1],
    ['plain linear gradient (inline stops)', { ...plainLinear(), flags: 0 }, {}, false, 1],
    ['plain radial gradient', { kind: RENDER_KIND.RADIAL_GRAD, rect: [0, 0, 20, 20], color: [1, 0, 0, 1], radius: 5, flags: 0 }, {}, false, 1],
    ['boxShadow', { ...plainBox({ boxShadow: shadow }), flags: 0 }, {}, true, 2],
    ['fields-nested boxShadow', { ...plainBox({ fields: { boxShadow: shadow } }), flags: 0 }, {}, true, 2],
    ['outline', { ...plainBox({ outline }), flags: 0 }, {}, true, 2],
    ['fields-nested outline aliases', { ...plainBox({ fields: { outlineWidth: 2, outlineColor: '#0f0' } }), flags: 0 }, {}, true, 2],
    ['glyph textShadow', { ...plainGlyph({ textShadow: [{ x: 2, y: 2, blur: 0, color: [1, 0, 0, 0.5] }] }), flags: 0 }, {}, true, 2],
    ['glyph textStroke', { ...plainGlyph({ textStroke: { width: 1.5, color: '#000' } }), flags: 0 }, {}, true, 2],
    ['glyph fields-nested stroke', { ...plainGlyph({ fields: { strokeWidth: 2, strokeColor: '#fff' } }), flags: 0 }, {}, true, 2],
    ['box formControl', { ...plainBox({ formControl: { kind: 'range', fraction: 0.5, accentColor: [0, 0, 1, 1] } }), flags: 0 }, {}, true, 2],
    ['fields-nested formControl', { ...plainBox({ fields: { formControl: { kind: 'checkbox', checked: true, accentColor: [0, 1, 0, 1] } } }), flags: 0 }, {}, true, 1],
    ['non-uniform borderWidths', { ...plainBox({ borderWidths: [1, 2, 3, 4] }), flags: 0 }, {}, true, 5],
    ['fields-nested borderWidths', { ...plainBox({ fields: { borderWidths: [0, 0, 0, 3], borderWidth: 3 } }), flags: 0 }, {}, true, 2],
    ['resolvedClipPath', { ...plainBox({ resolvedClipPath: { type: 'inset', rect: { x: 0, y: 0, w: 8, h: 8 } } }), flags: 0 }, {}, true, 1],
    ['role outline band', { kind: RENDER_KIND.BOX, role: 'outline', rect: [0, 0, 10, 1], color: [1, 0, 0, 1], extra: [2, 0, 0, 0], flags: 0 }, {}, true, 1],
    ['role outline band already flagged', { kind: RENDER_KIND.BOX, role: 'outline', rect: [0, 0, 10, 1], color: [1, 0, 0, 1], extra: [2, 3, 0, 0], flags: INSTANCE_FLAGS.OUTLINE }, {}, false, 1],
    ['role outline band fields-flagged', { kind: RENDER_KIND.BOX, rect: [0, 0, 10, 1], color: [1, 0, 0, 1], extra: [2, 3, 0, 0], flags: 0, fields: { role: 'outline', flags: INSTANCE_FLAGS.OUTLINE } }, {}, false, 1],
    ['role form-control without slots', { kind: RENDER_KIND.BOX, role: 'form-control', rect: [0, 0, 10, 10], color: [1, 0, 0, 1], flags: 0 }, {}, true, 1],
    ['role form-control already flagged', { kind: RENDER_KIND.BOX, role: 'form-control', rect: [0, 0, 10, 10], color: [1, 0, 0, 1], extra: [3, 1, 0.5, 0], flags: INSTANCE_FLAGS.FORM_CONTROL }, {}, false, 1],
    ['role form-control fields unflagged', { kind: RENDER_KIND.BOX, rect: [0, 0, 10, 10], color: [1, 0, 0, 1], extra: [3, 1, 0.5, 0], flags: 0, fields: { role: 'form-control' } }, {}, true, 1],
    ['numeric conic kind without stopBase', { ...plainBox({ kind: 10 }), stops: [[1, 0, 0, 1, 0], [0, 0, 1, 1, 1]], flags: 0 }, {}, true, 1],
    ['numeric conic kind with stopBase', { ...plainBox({ kind: 10 }), stops: [[1, 0, 0, 1, 0], [0, 0, 1, 1, 1]], stopBase: 0, stopCount: 2, flags: 0 }, {}, false, 1],
    ['conic kind string', { ...plainBox({ kind: 'conic' }), stops: [[1, 0, 0, 1, 0], [0, 0, 1, 1, 1]], flags: 0 }, {}, true, 1],
    ['linear gradient with interned stopBase', { ...plainBox({ kind: RENDER_KIND.LINEAR_GRAD }), gradient: { stopBase: 0, stopCount: 2 }, flags: 0 }, {}, false, 1],
    ['clipSlot alone (no shape/signal)', { ...plainBox({ clipSlot: 0 }), flags: 0 }, {}, false, 1],
    ['clipHandle alone (no shape/signal)', { ...plainBox({ clipHandle: 0 }), flags: 0 }, {}, false, 1],
  ];
  for (const [label, item, extras, expectedRepack, expectedDrawn] of cases) {
    const gl = createMockGL2();
    const renderer = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
    let repackCalls = 0;
    const originalRepack = renderer._repackLegacyPlanItems.bind(renderer);
    renderer._repackLegacyPlanItems = (...args) => { repackCalls += 1; return originalRepack(...args); };
    try {
      const buffer = new Float32Array(STRIDE * 8);
      renderer.beginFrame({ clear: false });
      renderer.drawPlan({ items: [item], instances: buffer, count: 1, gradTable: null, clipTable: null, ...extras }, undefined, {
        textures: { get: () => TEX },
        viewport: { width: 400, height: 300, dpr: 1 },
      });
      const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
      let drawn = 0;
      for (const d of draws) drawn += d.instances;
      assert.equal(repackCalls > 0, expectedRepack, `${label}: repack gating`);
      assert.equal(drawn, expectedDrawn, `${label}: drawn instance count`);
    } finally {
      renderer.dispose();
    }
  }
});

test('M51 renderer tree-ancestry clip gating is preserved when the item carries no clip key', () => {
  const shape = { type: 'inset', rect: { x: 0, y: 0, w: 10, h: 10 } };
  const child = { ...plainBox(), nodeId: 2, flags: 0 };
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  let repackCalls = 0;
  const originalRepack = renderer._repackLegacyPlanItems.bind(renderer);
  renderer._repackLegacyPlanItems = (...args) => { repackCalls += 1; return originalRepack(...args); };
  try {
    const buffer = new Float32Array(STRIDE * 4);
    renderer.beginFrame({ clear: false });
    renderer.drawPlan({
      items: [child],
      instances: buffer,
      count: 1,
      gradTable: null,
      clipTable: null,
      nodeParentIds: { 2: 1 },
      nodeClipShapes: { 1: shape },
    }, undefined, { textures: { get: () => TEX }, viewport: { width: 400, height: 300, dpr: 1 } });
    assert.equal(repackCalls, 1, 'a nodeId child of a clipped ancestor repacks even without carrier keys');
    const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
    assert.equal(draws.reduce((sum, d) => sum + d.instances, 0), 1, 'inherited clip child still draws');
  } finally {
    renderer.dispose();
  }

  // Unrelated ancestor id: no inherited shape, plain fast path, no repack.
  const gl2 = createMockGL2();
  const renderer2 = createWebGL2Renderer({ gl: gl2, width: 400, height: 300, dpr: 1 });
  let repackCalls2 = 0;
  const originalRepack2 = renderer2._repackLegacyPlanItems.bind(renderer2);
  renderer2._repackLegacyPlanItems = (...args) => { repackCalls2 += 1; return originalRepack2(...args); };
  try {
    const other = { ...plainBox(), nodeId: 3, flags: 0 };
    const buffer = new Float32Array(STRIDE * 4);
    renderer2.beginFrame({ clear: false });
    renderer2.drawPlan({
      items: [other],
      instances: buffer,
      count: 1,
      gradTable: null,
      clipTable: null,
      nodeParentIds: { 3: 2 },
      nodeClipShapes: { 1: shape },
    }, undefined, { textures: { get: () => TEX }, viewport: { width: 400, height: 300, dpr: 1 } });
    assert.equal(repackCalls2, 0, 'unrelated ancestry keeps the plain no-repack fast path');
  } finally {
    renderer2.dispose();
  }
});

function installClipRecords(view, records, flags = null) {
  for (let i = 0; i < records.length; i += 1) {
    const base = i * STRIDE;
    view[base + CLIP_OFFSET] = records[i][0];
    view[base + CLIP_OFFSET + 1] = records[i][1];
    view[base + CLIP_OFFSET + 2] = records[i][2];
    view[base + CLIP_OFFSET + 3] = records[i][3];
    if (flags) {
      view[base + PARAMS_OFFSET + 3] = flags[i] | 0;
    }
  }
}

function referenceTrack(prev, records, flags, hasClip) {
  let clipChanges = 0;
  let clippedInstances = 0;
  let hasPrev = prev.hasPrev;
  let cur = prev.clip.slice();
  for (let i = 0; i < records.length; i += 1) {
    if (hasClip && (flags[i] & INSTANCE_FLAGS.CLIP_PATH) !== 0) clippedInstances += 1;
    const [x, y, w, h] = records[i];
    const disabled = w < 0 || h < 0;
    const lx = disabled ? 0 : x;
    const ly = disabled ? 0 : y;
    const lw = disabled ? -1 : w;
    const lh = disabled ? 0 : h;
    if (hasPrev) {
      if (cur[0] !== lx || cur[1] !== ly || cur[2] !== lw || cur[3] !== lh) clipChanges += 1;
    }
    cur = [lx, ly, lw, lh];
    hasPrev = true;
  }
  return { clipChanges, clippedInstances, hasPrev, clip: cur };
}

test('M51 _trackInstanceClips local-state accounting matches per-instance reference accounting', () => {
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  try {
    const records = [
      [0, 0, 100, 80],
      [0, 0, 100, 80],
      [4, 4, 100, 80],
      [4, 4, -1, 80],
      [4, 4, 100, -3],
      [8, 9, 50, 40],
    ];
    const flags = [0, 0, 0, 0, 0, INSTANCE_FLAGS.CLIP_PATH | 0];
    const view = new Float32Array(STRIDE * records.length);
    installClipRecords(view, records, flags);

    let expected = { hasPrev: false, clip: [0, 0, 0, 0] };
    const first = referenceTrack(expected, records.slice(0, 3), flags, false);
    renderer._trackInstanceClips(view, 0, 3, false);
    assert.equal(renderer._stats.clipChanges, first.clipChanges, 'clipChanges after first range (unclipped)');
    assert.equal(renderer._hasLastClip, true);
    assert.deepEqual(Array.from(renderer._lastClip), first.clip, 'last clip record after first range');

    const second = referenceTrack(first, records.slice(3), flags.slice(3), true);
    renderer._trackInstanceClips(view, 3, 3, true);
    assert.equal(renderer._stats.clipChanges, first.clipChanges + second.clipChanges, 'clipChanges accumulates across ranges');
    assert.equal(renderer._stats.clippedInstances, second.clippedInstances, 'clippedInstances counts CLIP_PATH flags');
    assert.deepEqual(Array.from(renderer._lastClip), second.clip, 'last clip record after second range');

    // hasClip=false with an all-identical range never counts changes nor
    // clipped instances, and repeated identical ranges stay at zero changes.
    const prior = renderer._stats.clipChanges;
    const sameRecords = Array.from({ length: 4 }, () => [1, 2, 3, 4]);
    const sameView = new Float32Array(STRIDE * sameRecords.length);
    installClipRecords(sameView, sameRecords, null);
    renderer._trackInstanceClips(sameView, 0, 4, false);
    // First instance differs from the tracked [8, 9, 50, 40] record -> 1 change;
    // the remaining three match it.
    assert.equal(renderer._stats.clipChanges, prior + 1, 'transition into a new clip rect counts exactly one change');
    const after = renderer._stats.clipChanges;
    renderer._trackInstanceClips(sameView, 0, 4, false);
    assert.equal(renderer._stats.clipChanges, after, 'repeated identical range adds no clipChanges');
  } finally {
    renderer.dispose();
  }
});

test('M51 computeBatchesInto option hoisting keeps meta/texture/program/gradTable/scissor grouping parity', () => {
  const gradA = new GradientTableBuilder();
  const gradB = new GradientTableBuilder();
  const gradStopA = gradA.addStops([[1, 0, 0, 1, 0], [0, 0, 1, 1, 1]]);
  const gradStopB = gradB.addStops([[0, 1, 0, 1, 0], [1, 1, 0, 1, 1]]);
  const texA = { handle: { id: 'A' } };
  const texB = { handle: { id: 'B' } };
  const programA = { id: 'pA' };
  const programB = { id: 'pB' };
  const specs = [
    plainBox({ rect: [0, 0, 10, 10] }),
    plainBox({ rect: [10, 0, 10, 10] }),
    plainBox({ rect: [20, 0, 10, 10] }),
    plainBox({ rect: [30, 0, 10, 10] }),
    plainBox({ rect: [40, 0, 10, 10] }),
    plainLinear({ rect: [0, 20, 10, 10], stops: [[1, 0, 0, 1, 0], [0, 0, 1, 1, 1]] }),
    plainLinear({ rect: [10, 20, 10, 10], stops: [[0, 1, 0, 1, 0], [1, 1, 0, 1, 1]] }),
  ];
  const meta = [
    { program: programA, texture: texA },
    { program: programA, texture: texA, scissor: [0, 0, 10, 10] },
    { program: programB, texture: texA },
    { program: programB, texture: texB },
    { program: programB, texture: texB, scissor: [0, 0, 10, 10] },
    { gradTable: gradA },
    { gradTable: gradB },
  ];
  const result = groupInstances(specs, undefined, { meta });
  assert.equal(result.drawCalls, 7, 'each program/texture/scissor/gradTable switch starts a new batch');
  const batches = result.batches;
  assert.deepEqual(batches.map((b) => b.count), [1, 1, 1, 1, 1, 1, 1]);
  assert.equal(batches[0].program, programA);
  assert.equal(batches[0].texture, texA.handle);
  assert.equal(batches[1].scissor[0], 0);
  assert.equal(batches[2].program, programB);
  assert.equal(batches[3].texture, texB.handle);
  assert.equal(batches[4].scissor[2], 10);
  assert.equal(batches[5].gradTable, gradA);
  assert.equal(batches[6].gradTable, gradB);

  // Same meta without overrides merges into one batch; textures table page
  // lookup supplies the handle when meta carries none.
  const merged = groupInstances(specs.slice(0, 3), undefined, { textures: { get: () => texA } });
  assert.equal(merged.drawCalls, 1, 'same program/texture/gradTable/scissor merge into one batch');
  assert.equal(merged.batches[0].texture, texA.handle);
  assert.equal(merged.batches[0].count, 3);

  // gradient stop base sanity (table builders above are the referenced ones).
  assert.equal(gradStopA, 0);
  assert.equal(gradStopB, 0);
});
