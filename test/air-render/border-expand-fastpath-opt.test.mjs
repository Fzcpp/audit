// M902: BORDEREXPANDFAST differential test for the optimized
// expandKernelStreamPerSideBorders path in src/air-render/renderer.mjs.
// The unoptimized reference implementation below is a verbatim copy of the
// baseline algorithm (per-instance predicate sweep, subarray/set copy, inline
// key array literal). Every scenario runs through the real renderer.drawPlan
// with a kernel-expanded stream and compares the uploaded instance bytes
// bit-for-bit (Uint8Array over the Float32 buffer, covering -0 and NaN
// payloads) against the reference output / original input bytes.
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWebGL2Renderer, KERNEL_EXPANDED_INSTANCE_STREAM } from '../../src/air-render/renderer.mjs';
import { writeInstanceWithPerSideBorders } from '../../src/air-render/batch.mjs';
import { packRenderPlan } from '../../src/air-runtime/render-plan-pack.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL2 } from './mock-gl.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '..', '..');
const RENDERER_SOURCE = readFileSync(join(REPO_ROOT, 'src', 'air-render', 'renderer.mjs'), 'utf8');

const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const priorProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(createValueCoreAdapter({
  exports: coreInstance.exports,
  memory: coreInstance.exports.memory,
}));
afterEach(() => { setValueCoreAdapterProvider(priorProvider); });

const VP = Object.freeze({ width: 800, height: 600, dpr: 1 });
const STRIDE = INSTANCE_STRIDE_FLOATS;

function plainItem(nodeId, extra = {}) {
  return {
    kind: RENDER_KIND.BOX,
    role: 'box',
    nodeId,
    rect: [10, 20, 100, 40],
    radius: [4, 4, 4, 4],
    radiusY: [4, 4, 4, 4],
    color: [0.1, 0.2, 0.3, 1],
    borderColor: [1, 0.8, 0.2, 1],
    borderWidth: 1,
    extra: [1, 0, 0, 0],
    borderStyle: 1,
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: [0, 0, VP.width, VP.height],
    uvRect: [0, 0, 1, 1],
    texOrAtlasPage: 0,
    textureRef: 0,
    auxHandle: -1,
    opacity: 1,
    flags: 0,
    ...extra,
  };
}

const widthOnlyItem = (id) => plainItem(id, {
  borderWidths: [1, 2, 3, 4], borderWidth: 4, extra: [4, 0, 0, 0],
});
const colorOnlyItem = (id) => plainItem(id, {
  borderWidths: [1, 1, 1, 1], borderWidth: 1,
  borderColors: [[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, 1], [1, 1, 0, 1]],
});
const bothItem = (id) => plainItem(id, {
  borderWidths: [1, 2, 3, 4], borderWidth: 4, extra: [4, 0, 0, 0],
  borderColors: [[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, 1], [1, 1, 0, 1]],
});
const uniformItem = (id) => plainItem(id, {
  borderWidths: [2, 2, 2, 2], borderWidth: 2, extra: [2, 0, 0, 0],
  borderColors: [[1, 0, 0, 1], [1, 0, 0, 1], [1, 0, 0, 1], [1, 0, 0, 1]],
});

// Test-side knowledge of whether a row's item satisfies the baseline
// planItemHasNonUniformBorderWidths / planItemHasNonUniformBorderColors
// guardrails (plain box, positive rect, no shadow/outline/form-control).
function rowNeedsExpansion(item) {
  if (!item || typeof item !== 'object') return false;
  if (Array.isArray(item.borderWidths) && item.borderWidths.length >= 4) {
    const [t, r, b, l] = item.borderWidths.map((w) => Math.max(0, Number.isFinite(Number(w)) ? Number(w) : 0));
    if (!(t === r && r === b && b === l) && (t > 0 || r > 0 || b > 0 || l > 0)) return true;
  }
  if (Array.isArray(item.borderColors) && item.borderColors.length >= 4) {
    const norm = item.borderColors.map((c) => {
      const arr = Array.isArray(c) ? c.map(Number) : [0, 0, 0, 0];
      return arr[3] > 0 ? [arr[0], arr[1], arr[2], arr[3]] : [0, 0, 0, 0];
    });
    const first = norm[0];
    for (let i = 1; i < 4; i += 1) {
      if (norm[i][0] !== first[0] || norm[i][1] !== first[1] || norm[i][2] !== first[2] || norm[i][3] !== first[3]) return true;
    }
  }
  return false;
}

// Verbatim baseline algorithm (pre-M902): per-instance predicate sweep,
// `for (const k of [...inline literal...])`, `outBuf.set(instances.subarray(...))`.
function baselineExpandKernelStreamPerSideBorders(instances, drawCount, planItems, metaItems, ranges, needFlags) {
  if (!ArrayBuffer.isView(instances) || drawCount <= 0) return null;
  const stride = INSTANCE_STRIDE_FLOATS;
  const itemsArr = Array.isArray(planItems) && planItems.length > 0 ? planItems : (Array.isArray(metaItems) ? metaItems : null);
  if (!itemsArr) return null;
  const ownerOfInst = new Int32Array(drawCount).fill(-1);
  const countOfRow = new Int32Array(Math.max(itemsArr.length, 0));
  let rangesOk = false;
  if (ranges && (ArrayBuffer.isView(ranges) || Array.isArray(ranges)) && ranges.length >= itemsArr.length * 2) {
    let expectedStart = 0;
    let valid = true;
    for (let r = 0; r < itemsArr.length; r += 1) {
      const st = Number(ranges[r * 2]) >>> 0;
      const ct = Number(ranges[r * 2 + 1]) >>> 0;
      if (st !== expectedStart || ct < 1) { valid = false; break; }
      expectedStart += ct;
      countOfRow[r] = ct;
    }
    if (valid && expectedStart === drawCount) {
      for (let r = 0; r < itemsArr.length; r += 1) {
        const st = Number(ranges[r * 2]) >>> 0;
        const ct = Number(ranges[r * 2 + 1]) >>> 0;
        for (let k = 0; k < ct; k += 1) ownerOfInst[st + k] = r;
      }
      rangesOk = true;
    }
  }
  if (!rangesOk) {
    if (itemsArr.length !== drawCount) return null;
    for (let i = 0; i < drawCount; i += 1) { ownerOfInst[i] = i; countOfRow[i] = 1; }
  }

  let outBuf = new Float32Array(Math.max(drawCount, 16) * stride);
  let outCount = 0;
  let outMeta = [];
  let anyExpanded = false;
  const ensureCap = (extraInstances) => {
    if ((outCount + extraInstances) * stride > outBuf.length) {
      const grown = new Float32Array(Math.max(outBuf.length * 2, (outCount + extraInstances + 16) * stride));
      grown.set(outBuf.subarray(0, outCount * stride));
      outBuf = grown;
    }
  };
  const pushOrig = (srcOff, mItem) => {
    ensureCap(1);
    outBuf.set(instances.subarray(srcOff, srcOff + stride), outCount * stride);
    outMeta.push(mItem);
    outCount += 1;
  };
  for (let i = 0; i < drawCount; i += 1) {
    const rowIdx = ownerOfInst[i];
    const it = rowIdx >= 0 ? itemsArr[rowIdx] : null;
    const rowInstCount = rowIdx >= 0 ? countOfRow[rowIdx] : 1;
    const need = it && rowInstCount === 1 && needFlags[rowIdx] === true;
    if (!need) { pushOrig(i * stride, it); continue; }
    const o = i * stride;
    const spec = {
      kind: Math.round(Number(instances[o + 20]) || RENDER_KIND.BOX),
      role: typeof it.role === 'string' ? it.role : undefined,
      rect: Array.from(instances.subarray(o, o + 4)),
      radius: Array.from(instances.subarray(o + 12, o + 16)),
      radiusY: Array.from(instances.subarray(o + 40, o + 44)),
      color: Array.from(instances.subarray(o + 16, o + 20)),
      aPosSize: instances.subarray(o, o + 4),
      aMatLoc1: instances.subarray(o + 4, o + 8),
      aMatLoc2: instances.subarray(o + 8, o + 12),
      aRadius: instances.subarray(o + 12, o + 16),
      aColor: Array.from(instances.subarray(o + 16, o + 20)),
      aParams: instances.subarray(o + 20, o + 24),
      aExtra: instances.subarray(o + 24, o + 28),
      aBorderColor: Array.from(instances.subarray(o + 28, o + 32)),
      aClipRect: instances.subarray(o + 32, o + 36),
      aUVRect: instances.subarray(o + 36, o + 40),
      aRadiusY: instances.subarray(o + 40, o + 44),
    };
    for (const k of ['borderWidths', 'borderColors', 'borderWidthTop', 'borderWidthRight', 'borderWidthBottom', 'borderWidthLeft']) {
      if (it[k] !== undefined) spec[k] = it[k];
    }
    spec.borderWidth = it.borderWidth !== undefined ? Number(it.borderWidth) : (Number(instances[o + 24]) || 0);
    if (it.borderColor !== undefined) spec.borderColor = it.borderColor;
    if (it.extra !== undefined && it.aExtra === undefined) spec.extra = spec.aExtra;
    ensureCap(24);
    let next;
    try {
      next = writeInstanceWithPerSideBorders(outBuf, outCount, spec);
    } catch (_e) {
      pushOrig(o, it);
      continue;
    }
    if (!Number.isInteger(next) || next <= outCount + 1) {
      if (next === outCount + 1) { outMeta.push(it); outCount = next; }
      continue;
    }
    const added = next - outCount;
    for (let m = 0; m < added; m += 1) outMeta.push(it);
    outCount = next;
    anyExpanded = true;
  }
  if (!anyExpanded) return null;
  return { instances: outBuf.subarray(0, outCount * stride), instanceCount: outCount, meta: outMeta };
}

// Build a kernel-expanded stream from rows: [{ item, count }].
function buildKernelStream(rows) {
  const total = rows.reduce((acc, r) => acc + r.count, 0);
  const buf = new Float32Array(total * STRIDE);
  const ranges = new Uint32Array(rows.length * 2);
  let cursor = 0;
  for (let r = 0; r < rows.length; r += 1) {
    const row = rows[r];
    const packed = packRenderPlan({ items: [row.item], gradTable: null });
    const one = packed.buffer instanceof Float32Array ? packed.buffer : new Float32Array(packed.buffer);
    assert.equal(one.length, STRIDE, 'single-item pack keeps one instance');
    ranges[r * 2] = cursor;
    ranges[r * 2 + 1] = row.count;
    for (let k = 0; k < row.count; k += 1) {
      buf.set(one, (cursor + k) * STRIDE);
    }
    cursor += row.count;
  }
  const items = rows.map((r) => r.item);
  return { buf, items, ranges, total };
}

function drawKernelStream(rows, mutateBuf) {
  const { buf, items, ranges, total } = buildKernelStream(rows);
  if (mutateBuf) mutateBuf(buf);
  const before = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
  const packed = {
    buffer: buf,
    instanceCount: total,
    strideFloats: STRIDE,
    gradTable: null,
    instanceStream: KERNEL_EXPANDED_INSTANCE_STREAM,
    itemInstanceRanges: ranges,
    itemInstanceRangeCount: rows.length,
  };
  const input = {
    items,
    instances: buf,
    count: total,
    instanceCount: total,
    itemInstanceRanges: ranges,
    gradTable: null,
  };
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: VP.width, height: VP.height });
  renderer.drawPlan(input, packed, { viewport: VP });
  const after = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  assert.deepEqual(after, before, 'input instance buffer must not be mutated by drawPlan');
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  assert.ok(draws.length >= 1, 'at least one instanced draw');
  let drawn = 0;
  for (const d of draws) drawn += d.instances;
  const withBuffer = draws[0].vaoAttribs.find((a) => a.location === 1 && a.buffer && a.buffer.bytes && a.buffer.bytes.byteLength > 0);
  assert.ok(withBuffer, 'instance VBO bytes present');
  const raw = withBuffer.buffer.bytes;
  const uploaded = raw.slice();
  return { uploaded, drawn, inputBytes: before, total };
}

function bytesOfFloatArray(arr) {
  return new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength).slice();
}

function assertScenario(name, rows, mutateBuf) {
  const { uploaded, drawn, inputBytes, total } = drawKernelStream(rows, mutateBuf);
  const { buf, items, ranges } = buildKernelStream(rows);
  if (mutateBuf) mutateBuf(buf);
  const needFlags = rows.map((r) => rowNeedsExpansion(r.item));
  const oracle = baselineExpandKernelStreamPerSideBorders(buf, total, items, items, ranges, needFlags);
  if (oracle === null) {
    assert.equal(drawn, total, `${name}: unexpanded instance count`);
    assert.deepEqual(uploaded.slice(0, inputBytes.byteLength), inputBytes, `${name}: unexpanded bytes identical to input`);
  } else {
    assert.equal(drawn, oracle.instanceCount, `${name}: expanded instance count matches baseline oracle`);
    const oracleBytes = bytesOfFloatArray(oracle.instances);
    assert.deepEqual(uploaded.slice(0, oracleBytes.byteLength), oracleBytes, `${name}: expanded bytes bit-identical to baseline oracle`);
  }
  return oracle;
}

test('M902 differential: identity ranges mixed rows match baseline oracle byte-for-byte', () => {
  const rows = [
    { item: plainItem(1), count: 1 },
    { item: widthOnlyItem(2), count: 1 },
    { item: plainItem(3), count: 1 },
    { item: colorOnlyItem(4), count: 1 },
    { item: bothItem(5), count: 1 },
    { item: uniformItem(6), count: 1 },
    { item: plainItem(7), count: 1 },
  ];
  const oracle = assertScenario('identity-mixed', rows);
  assert.ok(oracle !== null, 'non-uniform rows expanded');
  assert.equal(oracle.instanceCount, 3 * 5 + 4, '3 expanded(5 each) + 4 untouched = 19');
});

test('M902 differential: four border non-uniform combos each expand like baseline oracle', () => {
  const combos = [
    ['width-only', widthOnlyItem(11)],
    ['color-only', colorOnlyItem(12)],
    ['both', bothItem(13)],
    ['uniform (no expansion)', uniformItem(14)],
    ['none (no expansion)', plainItem(15)],
  ];
  for (const [label, item] of combos) {
    assertScenario(`combo-${label}`, [{ item, count: 1 }]);
  }
});

test('M902 differential: non-identity ranges keep multi-instance neighbors untouched and expand single rows', () => {
  const rows = [
    { item: plainItem(21), count: 2 },
    { item: widthOnlyItem(22), count: 1 },
    { item: bothItem(23), count: 2 }, // multi-instance row never expands
    { item: colorOnlyItem(24), count: 1 },
    { item: plainItem(25), count: 3 },
    { item: uniformItem(26), count: 1 },
    { item: bothItem(27), count: 1 },
  ];
  const oracle = assertScenario('non-identity-ranges', rows);
  assert.ok(oracle !== null, 'single-instance non-uniform rows expanded');
  assert.equal(oracle.instanceCount, 2 + 5 + 2 + 5 + 3 + 1 + 5, '2+5+2+5+3+1+5 = 23');
});

test('M902 differential: large drawCount with a single non-uniform item matches baseline oracle', () => {
  const rows = [];
  for (let i = 0; i < 1500; i += 1) {
    rows.push({ item: i === 777 ? bothItem(1000 + i) : plainItem(1000 + i), count: 1 });
  }
  const oracle = assertScenario('large-single-nonuniform', rows);
  assert.ok(oracle !== null, 'single non-uniform item expanded');
  assert.equal(oracle.instanceCount, 1500 + 4, '1499 + 5 expanded instances');
});

test('M902 differential: no non-uniform item keeps byte identity and takes the zero-expansion fast path', () => {
  const rows = [];
  for (let i = 0; i < 300; i += 1) {
    rows.push({ item: i % 2 === 0 ? plainItem(2000 + i) : uniformItem(2000 + i), count: 1 });
  }
  const oracle = assertScenario('no-expansion', rows);
  assert.equal(oracle, null, 'baseline also returns null when nothing expands');
});

test('M902 differential: -0 / NaN payload / subnormal / infinity bits survive untouched copies', () => {
  const rows = [
    { item: plainItem(31), count: 1 },
    { item: plainItem(32), count: 1 },
    { item: bothItem(33), count: 1 },
    { item: plainItem(34), count: 1 },
  ];
  const mutate = (buf) => {
    const u32 = new Uint32Array(buf.buffer, buf.byteOffset, buf.length);
    // Instance 0 slot: -0, custom quiet NaN payload, negative NaN payload, signaling NaN.
    u32.set([0x80000000, 0x7fc01234, 0xffc00001, 0x7f800001], 0);
    // Instance 1 slot: subnormal, +Inf, -Inf, max finite.
    u32.set([0x00000001, 0x7f800000, 0xff800000, 0x7f7fffff], STRIDE);
    // Instance 3 (after expansion) slot: more payloads.
    u32.set([0x80000001, 0x7fa5a5a5, 0xffa5a5a5, 0x7f800002], STRIDE * 3);
  };
  const oracle = assertScenario('nan-negzero', rows, mutate);
  assert.ok(oracle !== null, 'expansion forced by the non-uniform row');
  const { uploaded } = drawKernelStream(rows, mutate);
  const u32 = new Uint32Array(uploaded.buffer, uploaded.byteOffset, Math.floor(uploaded.byteLength / 4));
  assert.equal(u32[0], 0x80000000, '-0 bit pattern preserved');
  assert.equal(u32[1], 0x7fc01234, 'custom quiet NaN payload preserved');
  assert.equal(u32[2], 0xffc00001, 'negative NaN payload preserved');
  assert.equal(u32[3], 0x7f800001, 'signaling NaN payload preserved');
  assert.equal(u32[STRIDE], 0x00000001, 'subnormal preserved');
  assert.equal(u32[STRIDE + 1], 0x7f800000, '+Inf preserved');
  assert.equal(u32[STRIDE + 2], 0xff800000, '-Inf preserved');
  assert.equal(u32[STRIDE + 3], 0x7f7fffff, 'max finite preserved');
});

test('M902 differential: all-tricky-bit no-expansion stream uploads original bytes unchanged', () => {
  const rows = [
    { item: plainItem(41), count: 1 },
    { item: uniformItem(42), count: 1 },
  ];
  const mutate = (buf) => {
    const u32 = new Uint32Array(buf.buffer, buf.byteOffset, buf.length);
    u32.set([0x80000000, 0x7fc01234, 0xffc00001, 0x7f800001], 0);
    u32.set([0x00000001, 0x7f800000, 0xff800000, 0x80000000], STRIDE);
  };
  const oracle = assertScenario('nan-negzero-no-expansion', rows, mutate);
  assert.equal(oracle, null, 'nothing expands');
});

test('M902 differential: empty plan items fall back without expanding or crashing', () => {
  const { buf, total } = buildKernelStream([{ item: plainItem(51), count: 1 }, { item: plainItem(52), count: 1 }]);
  assert.equal(total, 2);
  const before = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
  const packed = {
    buffer: buf,
    instanceCount: 2,
    strideFloats: STRIDE,
    gradTable: null,
    instanceStream: KERNEL_EXPANDED_INSTANCE_STREAM,
    itemInstanceRanges: new Uint32Array(0),
    itemInstanceRangeCount: 0,
  };
  const input = { items: [], instances: buf, count: 2, instanceCount: 2, itemInstanceRanges: new Uint32Array(0), gradTable: null };
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: VP.width, height: VP.height });
  renderer.drawPlan(input, packed, { viewport: VP });
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  assert.equal(draws.reduce((acc, d) => acc + d.instances, 0), 2, 'both instances drawn');
  assert.deepEqual(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), before, 'input buffer not mutated');
});

test('M902 zero-expansion fast path keeps kernel batches and never probes multi-instance rows', () => {
  let singleReads = 0;
  let multiReads = 0;
  const single = plainItem(61);
  Object.defineProperty(single, 'borderWidths', {
    configurable: true,
    enumerable: true,
    get() { singleReads += 1; return [1, 1, 1, 1]; },
  });
  const multi = plainItem(62);
  Object.defineProperty(multi, 'borderWidths', {
    configurable: true,
    enumerable: true,
    get() { multiReads += 1; return [1, 2, 3, 4]; },
  });
  const rows = [{ item: multi, count: 9 }, { item: single, count: 1 }];
  const { buf, items, ranges, total } = buildKernelStream(rows);
  const kernelBatches = [{ firstInstance: 0, instanceOffset: 0, count: total, instanceCount: total, kind: RENDER_KIND.BOX }];
  const packed = {
    buffer: buf,
    instanceCount: total,
    strideFloats: STRIDE,
    gradTable: null,
    instanceStream: KERNEL_EXPANDED_INSTANCE_STREAM,
    itemInstanceRanges: ranges,
    itemInstanceRangeCount: rows.length,
    batches: kernelBatches,
  };
  const input = { items, instances: buf, count: total, instanceCount: total, itemInstanceRanges: ranges, gradTable: null };
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: VP.width, height: VP.height });
  const stats = renderer.drawPlan(input, packed, { viewport: VP });
  assert.equal(multiReads, 0, 'multi-instance row predicate never probes borderWidths');
  assert.equal(singleReads, 1, 'single-instance row predicate probed exactly once');
  assert.equal(stats.drawCalls, 1, 'kernel-provided batch list reused (batchesSource untouched on zero expansion)');
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  assert.equal(draws.reduce((acc, d) => acc + d.instances, 0), total, 'all instances drawn');
});

test('M902 source pins: inline key-array literal removed, shared scratch precompute present', () => {
  assert.ok(RENDERER_SOURCE.includes('const BORDER_SPEC_EXTRA_KEYS = Object.freeze(['), 'module-level key constant defined');
  assert.equal(
    /for\s*\(\s*const\s+k\s+of\s+\[\s*'borderWidths'/.test(RENDERER_SOURCE),
    false,
    'per-expansion inline array literal removed',
  );
  const fnStart = RENDERER_SOURCE.indexOf('function expandKernelStreamPerSideBorders(');
  const fnEnd = RENDERER_SOURCE.indexOf('\nfunction isKernelExpandedStream', fnStart);
  assert.ok(fnStart >= 0 && fnEnd > fnStart, 'expandKernelStreamPerSideBorders present');
  const body = RENDERER_SOURCE.slice(fnStart, fnEnd);
  assert.ok(body.includes('BORDER_SPEC_EXTRA_KEYS'), 'key constant used inside expander');
  assert.ok(body.includes('if (!anyNeed) return null;'), 'zero-expansion fast path returns null');
  assert.ok(body.includes('outU32[dst + k] = inU32[srcOff + k]'), 'pushOrig copies bit patterns through Uint32 words');
  assert.equal(/for\s*\(const k of/.test(body), false, 'no per-expansion for-of over inline key arrays');
});
