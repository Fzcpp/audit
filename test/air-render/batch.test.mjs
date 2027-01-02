import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  RenderBatcher,
  GradientTableBuilder,
  groupInstances,
  buildGradientTable,
  writeRenderInstance,
  createInstanceFields,
  nextPowerOfTwo,
  parseColor,
  normalizeStops,
} from '../../src/air-render/batch.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const priorValueProvider = getValueCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
setValueCoreAdapterProvider(valueCoreAdapter);
test.after(() => {
  setValueCoreAdapterProvider(priorValueProvider);
});
import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_STRIDE_BYTES,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
  writeInstance,
} from '../../src/air-contracts/instance-layout.mjs';

function makeRawInstances(specs) {
  const out = new Float32Array(specs.length * INSTANCE_STRIDE_FLOATS);
  specs.forEach((s, i) => writeRenderInstance(out, i, s));
  return out;
}

function isPow2(n) {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

test('nextPowerOfTwo rounds positive integers up to powers of two', () => {
  assert.equal(nextPowerOfTwo(1), 1);
  assert.equal(nextPowerOfTwo(2), 2);
  assert.equal(nextPowerOfTwo(3), 4);
  assert.equal(nextPowerOfTwo(40 * 256), 16384);
  assert.equal(nextPowerOfTwo(0), 1);
});

test('consecutive instances with same kind, texture and gradTable merge into one batch', () => {
  const b = new RenderBatcher();
  const input = [
    { kind: RENDER_KIND.BOX, x: 0, y: 0, w: 10, h: 10, texturePage: 2 },
    { kind: RENDER_KIND.BOX, x: 20, y: 0, w: 10, h: 10, texturePage: 2 },
    { kind: RENDER_KIND.BOX, x: 40, y: 0, w: 10, h: 10, texturePage: 2 },
  ];
  const res = b.batch(input);
  assert.equal(res.drawCalls, 1);
  assert.equal(res.batches.length, 1);
  assert.equal(res.instanceCount, 3);
  assert.equal(res.batches[0].firstInstance, 0);
  assert.equal(res.batches[0].count, 3);
  assert.equal(res.batches[0].byteOffset, 0);
  assert.equal(res.batches[0].byteLength, 3 * INSTANCE_STRIDE_BYTES);
  assert.equal(res.batches[0].kind, RENDER_KIND.BOX);
  assert.equal(res.batches[0].texturePage, 2);
});

test('batches split on texture page change and never merge non-adjacent pages (order preserved)', () => {
  const pages = [0, 0, 1, 0, 0, 1, 1];
  const specs = pages.map((p, i) => ({ kind: 1, x: i * 10, y: 0, w: 5, h: 5, texturePage: p }));
  const raw = makeRawInstances(specs);
  const g = groupInstances(raw, specs.length, { textures: ['texA', 'texB'] });
  assert.equal(g.drawCalls, 1, 'non-textured BOX instances merge across texture pages');
  assert.deepEqual(g.batches.map((x) => [x.texturePage, x.count]), [[-1, specs.length]]);
  assert.equal(g.batches[0].firstInstance, 0);

  const b = new RenderBatcher();
  const res = b.batch(raw, { textures: ['texA', 'texB'] });
  const off = INSTANCE_ATTRIBS.find((a) => a.name === 'aPosSize').offsetFloats;
  const xs = [];
  for (let i = 0; i < res.instanceCount; i += 1) xs.push(res.instances[i * INSTANCE_STRIDE_FLOATS + off]);
  assert.deepEqual(xs, specs.map((_, i) => i * 10), 'layering/draw order must never be reordered');
  assert.equal(res.instanceCount, specs.length, 'merged batches keep total instance count unchanged');

  const texturedSpecs = pages.map((p, i) => ({ kind: RENDER_KIND.TEXTURE_QUAD, x: i * 10, y: 0, w: 5, h: 5, texturePage: p }));
  const tg = groupInstances(makeRawInstances(texturedSpecs), texturedSpecs.length, { textures: ['texA', 'texB'] });
  assert.deepEqual(tg.batches.map((x) => [x.texturePage, x.count]), [[0, 2], [1, 1], [0, 2], [1, 2]], 'textured quads still split on texture page change');
});

test('without textures table, raw instances still split on texOrAtlasPage param changes', () => {
  const raw = new Float32Array(4 * INSTANCE_STRIDE_FLOATS);
  const pOff = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;
  for (let i = 0; i < 4; i += 1) raw[i * INSTANCE_STRIDE_FLOATS + pOff] = RENDER_KIND.TEXTURE_QUAD;
  raw[0 * INSTANCE_STRIDE_FLOATS + pOff + 1] = 0;
  raw[1 * INSTANCE_STRIDE_FLOATS + pOff + 1] = 0;
  raw[2 * INSTANCE_STRIDE_FLOATS + pOff + 1] = 3;
  raw[3 * INSTANCE_STRIDE_FLOATS + pOff + 1] = 3;
  const g = groupInstances(raw);
  assert.equal(g.drawCalls, 2);
  assert.equal(g.batches[0].count, 2);
  assert.equal(g.batches[1].texturePage, 3);
});

test('different texture handles or explicit programs split batches', () => {
  const texA = { id: 'A' };
  const texB = { id: 'B' };
  const progMain = { id: 'main' };
  const progOther = { id: 'other' };
  const items = [
    { kind: 1, x: 0, texture: texA, program: progMain },
    { kind: 2, x: 10, texture: texA, program: progMain },
    { kind: 1, x: 20, texture: texB, program: progMain },
    { kind: 1, x: 30, texture: texA, program: progOther },
  ];
  const b = new RenderBatcher();
  const res = b.batch(items);
  assert.equal(res.drawCalls, 3);
  assert.equal(res.batches[0].count, 2, 'different kinds sharing program/texture/gradTable merge');
  assert.equal(res.batches[0].texture, texA);
  assert.equal(res.batches[1].texture, texB);
  assert.equal(res.batches[2].program, progOther);
});

test('gradTable reference switch splits batches while stopBase differences on same table merge', () => {
  const tableA = { name: 'grad-A' };
  const tableB = { name: 'grad-B' };
  const items = [
    { kind: RENDER_KIND.LINEAR_GRAD, angle: 90, stopBase: 0, stopCount: 2, gradTable: tableA },
    { kind: RENDER_KIND.LINEAR_GRAD, angle: 180, stopBase: 2, stopCount: 3, gradTable: tableA },
    { kind: RENDER_KIND.LINEAR_GRAD, angle: 90, stopBase: 0, stopCount: 2, gradTable: tableB },
  ];
  const b = new RenderBatcher();
  const res = b.batch(items);
  assert.equal(res.drawCalls, 2);
  assert.equal(res.batches[0].count, 2);
  assert.equal(res.batches[0].gradTable, tableA);
  assert.equal(res.batches[1].count, 1);
  assert.equal(res.batches[1].gradTable, tableB);

  const shared = new RenderBatcher().batch(items.map(({ gradTable, ...rest }) => rest), { gradTable: tableA });
  assert.equal(shared.drawCalls, 1, 'single gradTable option merges all');
});

test('auxHandle indexes gradTables array for gradient instances when provided', () => {
  const tableA = { name: 'A' };
  const tableB = { name: 'B' };
  const items = [
    { kind: RENDER_KIND.LINEAR_GRAD, auxHandle: 0, stopBase: 0, stopCount: 2 },
    { kind: RENDER_KIND.LINEAR_GRAD, auxHandle: 0, stopBase: 2, stopCount: 2 },
    { kind: RENDER_KIND.LINEAR_GRAD, auxHandle: 1, stopBase: 0, stopCount: 2 },
  ];
  const g = groupInstances(items, undefined, { gradTables: [tableA, tableB] });
  assert.equal(g.drawCalls, 2);
  assert.equal(g.batches[0].gradTable, tableA);
  assert.equal(g.batches[1].gradTable, tableB);
});

test('GradientTableBuilder encodes non-premultiplied RGBA + pos texel pairs and deduplicates stops', () => {
  const builder = new GradientTableBuilder({ initialTexels: 16 });
  const stops = [
    { color: [1, 0, 0, 1], pos: 0 },
    { color: [0, 0, 1, 0.5], pos: 1 },
  ];
  const v0 = builder.version;
  const base0 = builder.addStops(stops);
  const base1 = builder.addStops([{ color: [0, 1, 0, 1], pos: 0 }, { color: [1, 1, 0, 1], pos: 1 }]);
  const baseAgain = builder.addStops(stops);
  assert.equal(base0, 0);
  assert.equal(base1, 2);
  assert.equal(baseAgain, 0, 'identical stops reuse cached stopBase');
  assert.ok(builder.version > v0);

  const table = builder.build();
  assert.equal(table.height, 1);
  assert.equal(table.stopCount, 4);
  assert.equal(table.usedTexels, 8);
  assert.ok(isPow2(table.width), 'texture storage width is power of two');
  assert.ok(isPow2(table.data.length), 'backing Float32Array length is power of two');
  assert.deepEqual(Array.from(table.data.slice(0, 16)), [
    1, 0, 0, 1, 0, 0, 0, 0,
    0, 0, 1, 0.5, 1, 0, 0, 0,
  ]);
  assert.equal(table.data[16], 0);
  assert.equal(table.data[17], 1);
});

test('GradientTableBuilder grows Float32Array in power-of-two steps and reuses buffer when not growing', () => {
  const builder = new GradientTableBuilder({ initialTexels: 8 });
  const firstData = builder.data;
  builder.addStops([[1, 0, 0, 1, 0], [0, 1, 0, 1, 1]]);
  assert.equal(builder.data, firstData);
  for (let i = 0; i < 20; i += 1) {
    builder.addStops([[(i * 0.137) % 1, 0.1 * (i % 7), 0.5, 1, 0], [0.2, 0.3, 0.4, 0.5, 1]]);
  }
  assert.ok(builder.data.length > firstData.length);
  assert.ok(isPow2(builder.data.length));
  assert.ok(isPow2(builder.capacityTexels));
  assert.ok(builder.capacityTexels * 4 === builder.data.length);
});

test('buildGradientTable helper builds table from list of stop arrays', () => {
  const t = buildGradientTable([
    [[1, 0, 0, 1, 0], [0, 0, 1, 1, 1]],
    [{ color: [0, 1, 0, 1], offset: 0 }, { color: [1, 1, 1, 1], offset: 1 }],
  ]);
  assert.equal(t.stopCount, 4);
  assert.equal(t.height, 1);
});

test('inline stops on linear and radial gradient specs write documented slots via contract layout', () => {
  const b = new RenderBatcher();
  const res = b.batch([
    { kind: RENDER_KIND.LINEAR_GRAD, x: 0, y: 0, w: 100, h: 20, angle: 90, borderWidth: 3, stops: [[1, 0, 0, 1, 0], [0, 1, 0, 1, 1]] },
    { kind: RENDER_KIND.RADIAL_GRAD, x: 0, y: 30, w: 40, h: 40, stops: [{ color: '#00f', pos: 0 }, { color: '#0f0', pos: 1 }] },
  ]);
  assert.equal(res.drawCalls, 1, 'inline stops interned into shared gradient table so both gradients merge');
  const exOff = INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra').offsetFloats;
  const uvOff = INSTANCE_ATTRIBS.find((a) => a.name === 'aUVRect').offsetFloats;
  const p0 = 0;
  const p1 = INSTANCE_STRIDE_FLOATS;
  assert.deepEqual(Array.from(res.instances.slice(p0 + exOff, p0 + exOff + 4)), [90, 0, 2, 3]);
  assert.equal(res.instances[p1 + uvOff], 2, 'radial stopBase points after first 2 stops');
  assert.equal(res.instances[p1 + uvOff + 1], 2, 'radial stopCount in aUVRect.y');
  assert.equal(res.gradTable.stopCount, 4);
});

test('RenderBatcher CPU buffer grows in power-of-two sizes and reuses allocation across frames', () => {
  const b = new RenderBatcher({ initialCapacity: 16 });
  assert.ok(isPow2(b.capacityInstances));
  assert.ok(isPow2(b.instances.length));

  const small = Array.from({ length: 10 }, (_, i) => ({ kind: 1, x: i, w: 5, h: 5 }));
  b.batch(small);
  const dataRef = b.instances;
  const capRef = b.capacityInstances;

  b.batch(small.slice(0, 5));
  assert.equal(b.instances, dataRef, 'shrinking count reuses same Float32Array');
  assert.equal(b.capacityInstances, capRef);

  b.batch(small.map((s) => ({ ...s })).concat(Array.from({ length: 50 }, (_, i) => ({ kind: 1, x: i + 100, w: 5, h: 5 }))));
  assert.ok(b.capacityInstances >= 60);
  assert.ok(isPow2(b.capacityInstances));
  assert.ok(isPow2(b.instances.length));
  const grownRef = b.instances;

  b.batch(small);
  assert.equal(b.instances, grownRef, 'after growth subsequent small frames never reallocate');
});

test('RenderBatcher supports Float32Array subarray views with byteOffset and (data, count, options) signature', () => {
  const backing = new Float32Array(12 * INSTANCE_STRIDE_FLOATS);
  const sub = backing.subarray(4 * INSTANCE_STRIDE_FLOATS, 8 * INSTANCE_STRIDE_FLOATS);
  for (let i = 0; i < 4; i += 1) writeInstance(sub, i, { aPosSize: [i + 100, 0, 8, 8], aParams: [1, 0, -1, 0] });

  const b = new RenderBatcher();
  const res = b.batch(sub, 3, { textures: ['t0'] });
  assert.equal(res.instanceCount, 3);
  assert.equal(res.drawCalls, 1);
  assert.equal(res.instances[0], 100);
  assert.equal(res.instances[2 * INSTANCE_STRIDE_FLOATS], 102);
  assert.equal(sub.byteOffset, 4 * INSTANCE_STRIDE_BYTES, 'caller subarray never mutated or offset wrong');
});

test('RenderBatcher streaming push + build produces identical batches and reuses batch objects', () => {
  const b = new RenderBatcher();
  b.beginFrame();
  b.push({ kind: 1, x: 1, w: 10, h: 10, texturePage: 0 });
  b.push({ kind: 1, x: 2, w: 10, h: 10, texturePage: 0 });
  b.push({ kind: 1, x: 3, w: 10, h: 10, texturePage: 1 });
  const r1 = b.build({ textures: ['a', 'b'] });
  assert.equal(r1.drawCalls, 1);
  assert.deepEqual(r1.batches.map((x) => x.count), [3]);
  const firstBatchObj = r1.batches[0];

  b.reset();
  b.push({ kind: 1, x: 1, w: 10, h: 10, texturePage: 0 });
  b.push({ kind: 1, x: 2, w: 10, h: 10, texturePage: 0 });
  const r2 = b.build({ textures: ['a', 'b'] });
  assert.equal(r2.drawCalls, 1);
  assert.equal(r2.batches[0], firstBatchObj, 'batch metadata objects pooled across frames');
  assert.equal(r2.batches.length, 1, 'stale batches beyond drawCalls removed');
});

test('explicit scissor metadata forces batch split while clipRect values stay merged in shader', () => {
  const b = new RenderBatcher();
  const items = [
    { kind: 1, x: 0, w: 10, h: 10, clipRect: [0, 0, 50, 50] },
    { kind: 1, x: 20, w: 10, h: 10, clipRect: [5, 5, 50, 50] },
  ];
  assert.equal(b.batch(items).drawCalls, 1, 'different aClipRect values merge in shader-clipped uber batch');

  const g = groupInstances(items, undefined, {
    meta: [{ scissor: [0, 0, 10, 10] }, { scissor: [20, 0, 10, 10] }],
  });
  assert.equal(g.drawCalls, 2);
});

test('writeRenderInstance wraps contract writeInstance and applies safe defaults', () => {
  const target = new Float32Array(2 * INSTANCE_STRIDE_FLOATS);
  writeRenderInstance(target, 1, { kind: RENDER_KIND.TEXTURE_QUAD, x: 10, y: 20, w: 30, h: 40 });
  const base = INSTANCE_STRIDE_FLOATS;
  const get = (name, comp) => {
    const a = INSTANCE_ATTRIBS.find((x) => x.name === name);
    return target[base + a.offsetFloats + comp];
  };
  assert.equal(get('aPosSize', 0), 10);
  assert.equal(get('aPosSize', 2), 30);
  assert.deepEqual([get('aMatLoc1', 0), get('aMatLoc1', 3)], [1, 1]);
  assert.deepEqual([get('aUVRect', 0), get('aUVRect', 1), get('aUVRect', 2), get('aUVRect', 3)], [0, 0, 1, 1]);
  assert.equal(get('aColor', 3), 1);
  assert.equal(get('aClipRect', 2), -1, 'default clip disabled via w < 0');
  assert.deepEqual(createInstanceFields({ color: 'rgba(255, 0, 0, 0.5)' }).aColor, [1, 0, 0, 0.5]);
});

test('parseColor and normalizeStops handle hex, rgb/rgba strings and CSS non-decreasing stop positions', () => {
  assert.deepEqual(parseColor('#ff0000'), [1, 0, 0, 1]);
  assert.deepEqual(parseColor('#00ff0080')[3].toFixed(3), (128 / 255).toFixed(3));
  assert.deepEqual(parseColor('rgb(0, 128, 255)'), [0, Math.fround(128 / 255), 1, 1]);
  assert.deepEqual(parseColor('transparent'), [0, 0, 0, 0]);
  // CSS Images 3.4.1: explicit out-of-order stops clamp non-decreasing, never reorder colors.
  const clamped = normalizeStops([{ color: '#fff', pos: 1 }, { color: '#000', pos: 0 }]);
  assert.equal(clamped[0].pos, 1);
  assert.equal(clamped[1].pos, 1);
  assert.deepEqual(clamped[0].color, [1, 1, 1, 1], 'first color keeps its position/color pairing');
  assert.deepEqual(clamped[1].color, [0, 0, 0, 1]);
});

test('batch() accepts contract writeInstance style field objects and single instance objects', () => {
  const b = new RenderBatcher();
  const r1 = b.batch([{ aPosSize: [1, 2, 3, 4], aParams: [1, 0, -1, 0] }, { aPosSize: [5, 6, 7, 8], aParams: [1, 0, -1, 0] }]);
  assert.equal(r1.instanceCount, 2);
  assert.equal(r1.instances[0], 1);
  assert.equal(r1.instances[INSTANCE_STRIDE_FLOATS], 5);

  const r2 = b.batch({ fields: { aPosSize: [9, 8, 7, 6], aParams: [1, 0, -1, 0] } });
  assert.equal(r2.instanceCount, 1);
  assert.equal(r2.instances[0], 9);
});

test('RenderBatcher.uploadGradTable uploads via texStorage2D and texSubImage2D on mock gl and caches texture object', async () => {
  const { createMockGL2 } = await import('./mock-gl.mjs');
  const gl = createMockGL2();
  const b = new RenderBatcher();
  b.batch([
    { kind: RENDER_KIND.LINEAR_GRAD, stops: [[1, 0, 0, 1, 0], [0, 0, 1, 1, 1]] },
  ]);
  const tex1 = b.uploadGradTable(gl);
  const tex2 = b.uploadGradTable(gl);
  assert.ok(tex1 && tex1 === tex2, 'same mock gl reuses uploaded gradient texture');
  assert.equal(gl.callsOf('texStorage2D').length, 1, 'immutable storage allocated once');
  assert.equal(gl.callsOf('texParameteri').length, 4, 'NEAREST and CLAMP_TO_EDGE set for RGBA32F data texture');
  assert.ok(gl.callsOf('texSubImage2D').length >= 1);
});
