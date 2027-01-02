// M1125 DECODEKERNELIOOPT: differential parity and allocation-cut teeth for
// decodeKernelOutputs in src/air-runtime/render-plan-core.mjs.
//
// Compares the current decodeKernelOutputs against a fixed git BASE_SHA oracle
// over synthetic and kernel-derived output tables (sizes 0, 1, odd strides,
// large tables, NaN/-0/Infinity/MAX_VALUE float payloads, groups, filters with
// matrices and steps, text shadows, clip tables, pseudo descriptors, text
// metadata, draw-map reordering, and malformed fail-closed tables).
// Also pins allocation teeth (no per-row .map/.slice churn in filter decode),
// ownership/freshness across calls, and mutation negative controls.
// Timing figures reported are informational only (windowValid=false).

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import * as prodModule from '../../src/air-runtime/render-plan-core.mjs';

const BASE_SHA = '08545378c8c2ad42298a8ea8341310e2301d4efe';
const MODULE_REL = 'src/air-runtime/render-plan-core.mjs';
const MODULE_ABS = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..', MODULE_REL);
const MODULE_DIR = path.dirname(MODULE_ABS);

function loadHookedModule(tag, source) {
  const dir = mkdtempSync(path.join(tmpdir(), `m1125-${tag}-`));
  const rewritten = source.replace(
    /(from\s+['"])(\.{1,2}\/[^'"]+)(['"])/g,
    (_m, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(MODULE_DIR, spec)).href}${post}`,
  );
  const file = path.join(dir, 'hook.mjs');
  writeFileSync(file, `export { decodeKernelOutputs as __decodeKernelOutputs, reconstructFilterStateDescriptor as __reconstructFilterStateDescriptor };\n${rewritten}`, 'utf8');
  return { promise: import(pathToFileURL(file).href), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const baseSrc = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_REL}`], {
  cwd: path.resolve(MODULE_DIR, '..', '..'),
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
const curSrc = readFileSync(MODULE_ABS, 'utf8');

const baseLoaded = loadHookedModule('base', baseSrc);
const curLoaded = loadHookedModule('cur', curSrc);
const baseMod = await baseLoaded.promise;
const curMod = await curLoaded.promise;
test.after(() => {
  baseLoaded.cleanup();
  curLoaded.cleanup();
});

const mutatorLoaded = loadHookedModule('mutant', curSrc.replace(
  'const items = decodeItemRows(itemWords);',
  'const items = decodeItemRows(itemWords); for (let i = 0; i < items.length; i += 1) items[i].rect[0] += 1;',
));
const mutantMod = await mutatorLoaded.promise;
const mapMutantLoaded = loadHookedModule('map-mutant', curSrc.replace(
  'const filterStates = decodeFilterStateRows(out.filterStates);',
  'const filterStates = decodeFilterStateRows(out.filterStates).map((s) => ({ ...s }));',
));
const mapMutantMod = await mapMutantLoaded.promise;
test.after(() => {
  mutatorLoaded.cleanup();
  mapMutantLoaded.cleanup();
});

const BLEND_CODES = Object.keys(prodModule.BLEND_MODE_BY_CODE).map(Number).filter(Number.isInteger);
const BLEND0 = BLEND_CODES[0] ?? 0;

function makeSyntheticOut({ n = 64, g = 4, f = 3, seed = 1, s2i = false, pseudoMeta = true } = {}) {
  const itemWords = new Float32Array(Math.max(0, n * 72 + (n > 2 ? 5 : 0)));
  const itemMatrixWords = new Float32Array(Math.max(0, n * 8 + (n > 1 ? 3 : 0)));
  for (let i = 0; i < n; i += 1) {
    const b = i * 72;
    itemWords[b] = 1;
    itemWords[b + 1] = 1;
    itemWords[b + 2] = (i + 1) * (seed % 3 + 1);
    for (let k = 0; k < 4; k += 1) {
      itemWords[b + 3 + k] = ((i * 13 + k * 7) % 97) - 20 + (seed % 5) * 0.125;
      itemWords[b + 7 + k] = k + (i % 3);
      itemWords[b + 11 + k] = (k + 1) * 0.25;
      itemWords[b + 15 + k] = 0.75 - k * 0.1;
      itemWords[b + 40 + k] = k === 0 ? 2.5 : k;
    }
    itemWords[b + 19] = 1.5;
    itemWords[b + 39] = 0.5 + (i % 4) * 0.1;
    if (i % 3 === 0) itemWords[b + 44] = 1, itemWords[b + 45] = 1, itemWords[b + 46] = 2, itemWords[b + 47] = 3, itemWords[b + 48] = 4;
    if (i % 5 === 1) itemWords[b + 62] = 1, itemWords[b + 63] = 5, itemWords[b + 64] = 6, itemWords[b + 65] = 7, itemWords[b + 66] = 8;
    if (i % 4 === 2) itemWords[b + 68] = (i % 2) + 1;
    const mb = i * 8;
    itemMatrixWords[mb] = 1;
    itemMatrixWords[mb + 3] = 1;
    itemMatrixWords[mb + 6] = i % 2 ? 0 : (i + 1);
    itemMatrixWords[mb + 7] = 2.5;
  }
  const usedOpenClose = new Set();
  const groupWords = new Float32Array(g * 12);
  let nextIdx = 0;
  for (let gi = 0; gi < g && n >= 2; gi += 1) {
    while (usedOpenClose.has(nextIdx)) nextIdx += 1;
    const openIdx = nextIdx;
    itemWords[openIdx * 72 + 1] = 11;
    usedOpenClose.add(openIdx);
    nextIdx += 1;
    while (usedOpenClose.has(nextIdx)) nextIdx += 1;
    const closeIdx = nextIdx;
    itemWords[closeIdx * 72 + 1] = 12;
    usedOpenClose.add(closeIdx);
    nextIdx += 1;
    const gb = gi * 12;
    groupWords[gb] = gi + 100;
    groupWords[gb + 1] = itemWords[openIdx * 72 + 2];
    groupWords[gb + 2] = openIdx;
    groupWords[gb + 3] = closeIdx;
    groupWords[gb + 4] = openIdx + 1;
    groupWords[gb + 5] = closeIdx;
    groupWords[gb + 6] = 0.75;
    groupWords[gb + 7] = BLEND0;
    groupWords[gb + 8] = gi % 2;
    groupWords[gb + 9] = gi % 3 === 0 ? 1 : 0;
    groupWords[gb + 10] = gi % 3;
  }

  const filterIdx = [];
  for (let i = 0; i < n && filterIdx.length < f; i += 1) {
    if (!usedOpenClose.has(i)) {
      itemWords[i * 72 + 1] = 7;
      filterIdx.push(i);
    }
  }
  const fn = filterIdx.length;
  const filterStates = new Float32Array(fn * 8);
  const filterMatrices = new Float32Array(fn * 20);
  const filterSteps = new Float32Array(fn * 4 * 2);
  const filterStepMatrices = new Float32Array(fn * 16 * 2);
  const filterFunctions = new Float32Array(fn * 12 * 3);
  for (let k = 0; k < fn; k += 1) {
    const ii = filterIdx[k];
    const sb = k * 8;
    filterStates[sb] = ii;
    filterStates[sb + 1] = 2;
    filterStates[sb + 2] = 3;
    filterStates[sb + 3] = 2.5;
    filterStates[sb + 4] = 0.9;
    filterStates[sb + 5] = 1;
    const mb = k * 20;
    filterMatrices[mb] = ii;
    for (let m = 1; m <= 9; m += 1) filterMatrices[mb + m] = m % 4 === 1 ? 1 : 0;
    filterMatrices[mb + 13] = 0.9;
    filterMatrices[mb + 14] = 2.5;
    filterMatrices[mb + 15] = 1;
    for (let st = 0; st < 2; st += 1) {
      const fb = (k * 2 + st) * 4;
      filterSteps[fb] = ii;
      filterSteps[fb + 1] = 1 - st; // out of order to exercise sorting
      filterSteps[fb + 2] = 1 + st;
      filterSteps[fb + 3] = 2 + st;
      const smb = (k * 2 + st) * 16;
      filterStepMatrices[smb] = ii;
      filterStepMatrices[smb + 1] = 1 - st;
      for (let m = 0; m < 9; m += 1) filterStepMatrices[smb + 2 + m] = m === st || m === 4 ? 1 : 0;
    }
    for (let fi = 0; fi < 3; fi += 1) {
      const ffb = (k * 3 + fi) * 12;
      filterFunctions[ffb] = ii;
      filterFunctions[ffb + 1] = 2 - fi; // out of order
      filterFunctions[ffb + 2] = fi === 0 ? 11 : (fi === 1 ? 10 : 2); // drop-shadow, url, brightness
      filterFunctions[ffb + 3] = 1.25;
      filterFunctions[ffb + 4] = 1.5;
      filterFunctions[ffb + 5] = 2.5;
      filterFunctions[ffb + 6] = 3.5;
      filterFunctions[ffb + 7] = 0.1;
      filterFunctions[ffb + 8] = 0.2;
      filterFunctions[ffb + 9] = 0.3;
      filterFunctions[ffb + 10] = 0.4;
      filterFunctions[ffb + 11] = fi === 1 ? 1 : 0;
    }
  }

  const textShadows = new Float32Array((n > 3 ? 2 : 0) * 8);
  if (textShadows.length > 0) {
    const target = filterIdx[0] !== undefined ? 0 : 0;
    const freeIdx = n > 3 ? ((filterIdx[0] + 1) % n) : 0;
    for (let s = 0; s < 2; s += 1) {
      const b = s * 8;
      textShadows[b] = freeIdx;
      textShadows[b + 1] = 1 + s;
      textShadows[b + 2] = 2 + s;
      textShadows[b + 3] = 3;
      textShadows[b + 4] = 0.1;
      textShadows[b + 5] = 0.2;
      textShadows[b + 6] = 0.3;
      textShadows[b + 7] = 0.4;
    }
  }

  const instances = new Float32Array(n * 40);
  const drawItems = new Uint32Array(n);
  for (let i = 0; i < n; i += 1) {
    drawItems[i] = seed % 2 === 0 ? (n - 1 - i) : i;
    instances[i * 40] = i;
  }
  const batchWords = new Uint32Array(8);
  batchWords[0] = 0; batchWords[1] = n;

  const nodeTextShadowMeta = new Map();
  const s2d = {
    strings: ['https://example.test/a.png'],
    nodeBindings: new Map(),
    styleRowsByStringId: new Map(),
    nodeMirrorInfo: new Map(),
  };

  const prepared = {
    viewport: { width: 640, height: 480, scrollX: 1, scrollY: 2, dpr: 1 },
    runsInfo: [],
    nodeTextShadowMeta,
    pseudoTextShadowMeta: new Map(),
    pseudoItemMeta: pseudoMeta ? new Map() : null,
    ust1Words: null,
    stats: { items: n },
    s2d,
  };

  const out = {
    planVersion: 1,
    itemCount: n,
    instanceCount: n,
    batchCount: 1,
    itemWords,
    itemMatrixWords,
    instances,
    batchWords,
    gradTable: null,
    clipTable: null,
    drawItems,
    textShadows,
    imageItems: new Float32Array(0),
    imageItemCount: 0,
    groups: groupWords,
    groupCount: g,
    filterStates,
    filterStateCount: fn,
    filterSteps,
    filterStepCount: fn * 2,
    filterFunctions,
    filterFunctionCount: fn * 3,
    filterMatrices,
    filterMatrixCount: fn,
    filterMatrixAvailable: true,
    filterStepMatrices,
    filterStepMatrixCount: fn * 2,
    filterStepMatrixAvailable: true,
    bgLayerInfo: new Float32Array(0),
    bgLayerInfoCount: 0,
    s2iAvailable: s2i,
    itemInstanceRanges: new Uint32Array(n * 2),
    itemInstanceRangeCount: n,
    itemInstanceRangeStride: 2,
    bgGeometry: new Float32Array(0),
    bgGeometryCount: 0,
    bgGeometryAvailable: false,
    bgConic: new Float32Array(0),
    bgConicCount: 0,
    bgConicAvailable: false,
    prepared,
  };
  if (s2i) {
    for (let i = 0; i < n; i += 1) {
      out.itemInstanceRanges[i * 2] = i;
      out.itemInstanceRanges[i * 2 + 1] = 1;
    }
  }
  return out;
}

function cloneOut(out) {
  const copy = { ...out, prepared: { ...out.prepared } };
  for (const key of Object.keys(copy)) {
    const v = copy[key];
    if (ArrayBuffer.isView(v)) copy[key] = new v.constructor(v);
  }
  return copy;
}

function outcome(fn) {
  try {
    const r = fn();
    return { ok: true, value: r };
  } catch (err) {
    return { ok: false, name: err && err.name, code: err && err.code, message: err && err.message };
  }
}

function stripNonEnumerableMeta(res) {
  if (!res || typeof res !== 'object' || !res.plan) return res;
  const { plan, drawPlan, ...rest } = res;
  const cleanPlan = { ...plan };
  const cleanDrawPlan = { ...drawPlan };
  return { ...rest, plan: cleanPlan, drawPlan: cleanDrawPlan };
}

function assertParity(aOut, bOut, label) {
  const a = outcome(() => stripNonEnumerableMeta(baseMod.__decodeKernelOutputs(cloneOut(aOut))));
  const b = outcome(() => stripNonEnumerableMeta(bOut()));
  assert.deepStrictEqual(b, a, label);
}

test('M1125 export surface and decodeKernelOutputs arity stay unchanged', () => {
  console.log('test: M1125 export surface and decodeKernelOutputs arity stay unchanged');
  assert.equal(typeof prodModule.createRenderPlanCoreAdapter, 'function');
  assert.equal(Object.keys(prodModule).length, 99);
  assert.equal(curMod.__decodeKernelOutputs.length, baseMod.__decodeKernelOutputs.length);
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
});

test('M1125 differential parity across sizes 0/1/odd/large, non-identity draw maps and s2i', () => {
  console.log('test: M1125 differential parity across sizes 0/1/odd/large, non-identity draw maps and s2i');
  const sizes = [0, 1, 2, 3, 5, 17, 64, 129, 257];
  for (const n of sizes) {
    for (const seed of [0, 1, 2, 3]) {
      const out = makeSyntheticOut({ n, g: Math.floor(n / 8), f: Math.floor(n / 11), seed, s2i: seed % 2 === 1, pseudoMeta: seed % 3 !== 0 });
      assertParity(out, () => curMod.__decodeKernelOutputs(cloneOut(out)), `n=${n} seed=${seed}`);
    }
  }
});

test('M1125 differential parity for NaN, -0, Infinity and MAX_VALUE float payloads and malformed tables', () => {
  console.log('test: M1125 differential parity for NaN, -0, Infinity and MAX_VALUE float payloads and malformed tables');
  const special = [NaN, -0, Infinity, -Infinity, Number.MAX_VALUE, -Number.MAX_VALUE, 1e-44, -1e-44, 16777217];
  for (let s = 0; s < special.length; s += 1) {
    const out = makeSyntheticOut({ n: 23, g: 1, f: 2, seed: s, s2i: false });
    const val = special[s];
    out.itemWords[3] = val;
    out.itemWords[11] = val;
    out.itemWords[39] = val;
    out.itemWords[40] = val;
    out.itemMatrixWords[0] = val;
    out.itemMatrixWords[6] = val;
    out.filterStates[3] = val;
    out.filterMatrices[1] = val;
    out.filterMatrices[13] = val;
    assertParity(out, () => curMod.__decodeKernelOutputs(cloneOut(out)), `special=${String(val)}`);

    // Malformed fail-closed mutations
    const m1 = cloneOut(out);
    m1.groups[2] = 999999;
    assertParity(m1, () => curMod.__decodeKernelOutputs(cloneOut(m1)), `bad open ${val}`);
    const m2 = cloneOut(out);
    m2.groups[7] = 9999;
    assertParity(m2, () => curMod.__decodeKernelOutputs(cloneOut(m2)), `bad blend ${val}`);
    const m3 = cloneOut(out);
    m3.filterMatrices[16] = 1;
    assertParity(m3, () => curMod.__decodeKernelOutputs(cloneOut(m3)), `bad reserved ${val}`);
    const m4 = cloneOut(out);
    m4.s2iAvailable = true;
    m4.itemInstanceRangeCount = m4.itemCount + 1;
    assertParity(m4, () => curMod.__decodeKernelOutputs(cloneOut(m4)), `bad s2i ${val}`);
  }
});

test('M1125 allocation/iteration teeth: zero .map calls and fewer slice copies in decode', () => {
  console.log('test: M1125 allocation/iteration teeth: zero .map calls and fewer slice copies in decode');
  const out = makeSyntheticOut({ n: 200, g: 12, f: 40, seed: 2 });
  const origMap = Array.prototype.map;
  const origSlice = Array.prototype.slice;
  const measure = (mod) => {
    const counts = { mapCalls: 0, mapInvocations: 0, filterRowSlices: 0, totalSlices: 0 };
    Array.prototype.map = function (cb, thisArg) {
      counts.mapCalls += 1;
      return origMap.call(this, function (...args) {
        counts.mapInvocations += 1;
        return cb.apply(this, args);
      }, thisArg);
    };
    Array.prototype.slice = function (...args) {
      counts.totalSlices += 1;
      if (this.length > 0 && this[0] && typeof this[0] === 'object' && ('functionIndex' in this[0] || 'stepIndex' in this[0])) {
        counts.filterRowSlices += 1;
      }
      return origSlice.apply(this, args);
    };
    try {
      mod.__decodeKernelOutputs(cloneOut(out));
    } finally {
      Array.prototype.map = origMap;
      Array.prototype.slice = origSlice;
    }
    return counts;
  };

  const baseCounts = measure(baseMod);
  const curCounts = measure(curMod);
  assert.ok(baseCounts.mapCalls >= 80, `baseline exercises .map (${baseCounts.mapCalls})`);
  assert.ok(baseCounts.filterRowSlices >= 80, `baseline slices filter rows (${baseCounts.filterRowSlices})`);
  assert.equal(curCounts.mapCalls, 0, 'optimized decode makes zero Array.prototype.map calls');
  assert.equal(curCounts.filterRowSlices, 0, 'optimized decode never slices filter row lists');

  // Teeth: a mutant that reintroduces .map is caught by the zero-.map budget.
  const mutantCounts = measure(mapMutantMod);
  assert.ok(mutantCounts.mapCalls > 0, 'map-reintroducing mutant exceeds zero-.map budget');

  // Informational bounded timing ratio only (windowValid=false).
  for (let i = 0; i < 10; i += 1) {
    baseMod.__decodeKernelOutputs(out);
    curMod.__decodeKernelOutputs(out);
  }
  const t0 = performance.now();
  for (let i = 0; i < 80; i += 1) baseMod.__decodeKernelOutputs(out);
  const baseMs = performance.now() - t0;
  const t1 = performance.now();
  for (let i = 0; i < 80; i += 1) curMod.__decodeKernelOutputs(out);
  const curMs = performance.now() - t1;
  console.log(`[M1125 decode timing windowValid=false] baseMs=${baseMs.toFixed(1)} curMs=${curMs.toFixed(1)} ratio=${(curMs / baseMs).toFixed(3)}`);
});

test('M1125 ownership and freshness: decoded arrays never alias or leak across calls', () => {
  console.log('test: M1125 ownership and freshness: decoded arrays never alias or leak across calls');
  const out = makeSyntheticOut({ n: 40, g: 3, f: 4, seed: 4 });
  const first = curMod.__decodeKernelOutputs(cloneOut(out));
  assert.notStrictEqual(first.items[0].rect, first.items[1].rect);
  assert.notStrictEqual(first.items[0].rect, out.itemWords);
  first.items[0].rect[0] = -987654;
  first.items[0].matrix[0] = -12345;
  first.filterMatrices[0].matrix[0] = -777;
  first.filterStates[0].alpha = -0.5;
  first.plan.boxes[0].rect[0] = -555;

  const second = curMod.__decodeKernelOutputs(cloneOut(out));
  const baseFresh = baseMod.__decodeKernelOutputs(cloneOut(out));
  assert.deepStrictEqual(stripNonEnumerableMeta(second), stripNonEnumerableMeta(baseFresh), 'later decode unaffected by prior result mutation');
});

test('M1125 mutation negative control: value-mutated decode diverges from BASE_SHA oracle', () => {
  console.log('test: M1125 mutation negative control: value-mutated decode diverges from BASE_SHA oracle');
  const out = makeSyntheticOut({ n: 16, g: 2, f: 2, seed: 5 });
  assert.deepStrictEqual(
    stripNonEnumerableMeta(curMod.__decodeKernelOutputs(cloneOut(out))),
    stripNonEnumerableMeta(baseMod.__decodeKernelOutputs(cloneOut(out))),
    'optimized matches baseline before mutant check',
  );
  assert.notDeepStrictEqual(
    stripNonEnumerableMeta(mutantMod.__decodeKernelOutputs(cloneOut(out))),
    stripNonEnumerableMeta(baseMod.__decodeKernelOutputs(cloneOut(out))),
    'mutant that shifts item rect[0] is caught by differential parity',
  );
});

function f32Bits(value) {
  const f = new Float32Array(1);
  const u = new Uint32Array(f.buffer);
  f[0] = value;
  return u[0] >>> 0;
}

function makeShadowAndClipRichOut() {
  const out = makeSyntheticOut({ n: 40, g: 0, f: 0, seed: 6, s2i: true });
  out.groups = new Float32Array(0);
  out.filterStates = new Float32Array(0);
  out.filterSteps = new Float32Array(0);
  out.filterFunctions = new Float32Array(0);
  out.filterMatrices = new Float32Array(0);
  out.filterStepMatrices = new Float32Array(0);
  out.filterMatrixAvailable = true;
  out.filterStepMatrixAvailable = true;

  out.textShadows = new Float32Array(3 * 8);
  out.textShadows[0] = 0; out.textShadows[1] = 1; out.textShadows[2] = 2; out.textShadows[3] = 3;
  out.textShadows[4] = 0.2; out.textShadows[5] = 0.3; out.textShadows[6] = 0.4; out.textShadows[7] = 0.4599;
  out.textShadows[8] = 5; out.textShadows[9] = 4; out.textShadows[10] = 5; out.textShadows[11] = 6;
  out.textShadows[12] = 0.5; out.textShadows[13] = 0.6; out.textShadows[14] = 0.7; out.textShadows[15] = 0.8;
  out.textShadows[16] = 5; out.textShadows[17] = 7; out.textShadows[18] = 8; out.textShadows[19] = 9;
  out.textShadows[20] = 0.5; out.textShadows[21] = 0.6; out.textShadows[22] = 0.7; out.textShadows[23] = 0.8;

  out.prepared.nodeTextShadowMeta.set(out.itemWords[2], {
    opacity: 0.73,
    layers: [
      { x: 1.5, y: 2.5, blur: 3.5, color: [0.2, 0.3, 0.4, 0.63] },
    ],
  });

  const clipData = new Float32Array(16 * 4);
  clipData[0] = 1; clipData[1] = 1; clipData[2] = 3;
  clipData[4] = 0; clipData[5] = 0; clipData[8] = 10; clipData[9] = 0; clipData[12] = 5; clipData[13] = 8;
  clipData[16] = 2; clipData[17] = 0; clipData[18] = 0;
  for (let k = 4; k < 16; k += 1) clipData[16 + k] = k;
  out.clipTable = { data: clipData, width: 4, height: 4 };

  for (let i = 0; i < 4; i += 1) {
    const b = i * 72;
    out.itemWords[b] = 6;
    out.itemWords[b + 1] = 6;
    out.itemWords[b + 37] = i % 3;
    out.itemWords[b + 38] = 128;
  }

  const decoB = 6 * 72;
  out.itemWords[decoB] = 3; out.itemWords[decoB + 1] = 9; out.itemWords[decoB + 70] = (1 << 5) | (2 << 8);
  const selB = 7 * 72;
  out.itemWords[selB] = 3; out.itemWords[selB + 1] = 10;
  const selB2 = 8 * 72;
  out.itemWords[selB2] = 3; out.itemWords[selB2 + 1] = 10; out.itemWords[selB2 + 68] = 1;
  const gradB = 9 * 72;
  out.itemWords[gradB] = 3; out.itemWords[gradB + 1] = 3; out.itemWords[gradB + 70] = 7;

  out.prepared.pseudoItemMeta = new Map();
  const pmKey = (nid, pc, op, r0, r1, r2, r3) => `${nid}:${pc}:${f32Bits(op)}:${f32Bits(r0)}:${f32Bits(r1)}:${f32Bits(r2)}:${f32Bits(r3)}`;
  const pb = 11 * 72;
  out.itemWords[pb] = 1; out.itemWords[pb + 1] = 8; out.itemWords[pb + 68] = 1; out.itemWords[pb + 39] = 0.8;
  out.prepared.pseudoItemMeta.set(pmKey(out.itemWords[pb + 2], 1, out.itemWords[pb + 39], out.itemWords[pb + 3], out.itemWords[pb + 4], out.itemWords[pb + 5], out.itemWords[pb + 6]), {
    text: 'hello', fontSize: 14, letterSpacing: 0.5,
  });

  const mkGrad = () => ({
    kind: 'linear-gradient',
    angle: { value: 45, unit: 'deg' },
    stops: [{ color: [1, 0, 0, 1], offset: { value: 0, unit: 'percent' } }],
    repeating: false,
  });
  out.prepared.runsInfo = [
    { nodeId: out.itemWords[decoB + 2], pseudoCode: 0, nodeMeta: { decorations: [{ lineCode: 1, styleCode: 0, thickness: 2, offset: 1 }], fontSize: 20, selectionRecord: { backgroundColor: [0.1, 0.2, 0.3, 0.4], color: [1, 1, 1, 1] }, textGradient: { normalized: mkGrad() } }, text: 'abc', rect: { x: 0, y: 0, w: 30, h: 10 }, glyphCount: 3, meta: {} },
    { nodeId: out.itemWords[selB + 2], pseudoCode: 0, nodeMeta: { decorations: [{ lineCode: 1, styleCode: 2, thickness: 1.5 }], fontSize: 18 }, text: 'sel', rect: { x: 5, y: 5, w: 20, h: 10 }, glyphCount: 3, meta: {} },
  ];
  out.itemWords[gradB + 2] = out.itemWords[decoB + 2];

  out.bgGeometryAvailable = true;
  out.bgGeometryCount = 4;
  out.bgGeometry = new Float32Array(4 * 24);
  for (let layer = 0; layer < 2; layer += 1) {
    for (let tile = 0; tile < 2; tile += 1) {
      const b = (layer * 2 + tile) * 24;
      out.bgGeometry[b] = 500 + layer; out.bgGeometry[b + 1] = 0; out.bgGeometry[b + 2] = 1;
      out.bgGeometry[b + 3] = tile; out.bgGeometry[b + 4] = 2;
      out.bgGeometry[b + 5] = 2; out.bgGeometry[b + 6] = 1;
      out.bgGeometry[b + 7] = 1; out.bgGeometry[b + 8] = 2; out.bgGeometry[b + 9] = 1; out.bgGeometry[b + 10] = 1;
      for (let k = 0; k < 12; k += 1) out.bgGeometry[b + 12 + k] = k + 0.5;
    }
  }

  out.bgConicAvailable = true;
  out.bgConicCount = 1;
  out.bgConic = new Float32Array(16 + 16);
  const cb = out.bgConic;
  cb[0] = out.itemWords[pb + 2]; cb[1] = 0; cb[2] = 1; cb[3] = 3; cb[4] = 0;
  cb[5] = 10; cb[6] = 45; cb[7] = 2; cb[8] = 0; cb[9] = 1; cb[10] = 0; cb[11] = 0; cb[12] = 1; cb[13] = 1; cb[14] = 0; cb[15] = 0;
  for (let s = 0; s < 2; s += 1) {
    const sb = 16 + s * 8;
    cb[sb] = s * 0.5;
    cb[sb + 1] = 0.2; cb[sb + 2] = 0.3; cb[sb + 3] = 0.4; cb[sb + 4] = 1;
    cb[sb + 5] = 0; cb[sb + 6] = 0; cb[sb + 7] = 0;
  }

  out.bgLayerInfo = new Float32Array(2 * 12);
  for (let l = 0; l < 2; l += 1) {
    const b = l * 12;
    out.bgLayerInfo[b] = 12 + l; out.bgLayerInfo[b + 1] = out.itemWords[pb + 2]; out.bgLayerInfo[b + 2] = l; out.bgLayerInfo[b + 3] = 2;
    out.bgLayerInfo[b + 4] = 1; out.bgLayerInfo[b + 5] = l + 1; out.bgLayerInfo[b + 6] = 1; out.bgLayerInfo[b + 7] = 0; out.bgLayerInfo[b + 8] = 1;
    out.bgLayerInfo[b + 9] = 1; out.bgLayerInfo[b + 10] = 1;
  }
  out.itemWords[12 * 72 + 1] = 4;
  out.itemWords[13 * 72 + 1] = 4;
  out.imageItems = new Float32Array(2 * 12);
  for (let k = 0; k < 2; k += 1) {
    const b = k * 12;
    out.imageItems[b] = 12 + k; out.imageItems[b + 1] = out.itemWords[pb + 2]; out.imageItems[b + 2] = 4;
    out.imageItems[b + 3] = 0; out.imageItems[b + 4] = k + 1; out.imageItems[b + 5] = k; out.imageItems[b + 6] = 2;
    out.imageItems[b + 7] = 1; out.imageItems[b + 8] = 1; out.imageItems[b + 9] = 1;
  }
  out.prepared.s2d.nodeMirrorInfo.set(`${out.itemWords[pb + 2]}:1`, {
    nodeId: out.itemWords[pb + 2], pseudoCode: 1, pseudo: '::before',
    layers: [
      { type: 'gradient', gradient: mkGrad() },
      { type: 'url', url: 'https://example.test/a.png' },
    ],
    row108: 0, row114: 0, row119: 0,
  });
  return out;
}

test('M1125 rich text-shadow, clip-path, decoration, selection, image/layer, bgGeometry and conic parity', () => {
  console.log('test: M1125 rich text-shadow, clip-path, decoration, selection, image/layer, bgGeometry and conic parity');
  for (const flipDraw of [false, true]) {
    const out = makeShadowAndClipRichOut();
    if (flipDraw) {
      for (let i = 0; i < out.drawItems.length; i += 1) out.drawItems[i] = out.drawItems.length - 1 - i;
    }
    assertParity(out, () => curMod.__decodeKernelOutputs(cloneOut(out)), `rich flipDraw=${flipDraw}`);
  }
});

test('M1125 NaN functionIndex and stepIndex sort order matches native V8 Array#sort in BASE_SHA', () => {
  const name = 'M1125 NaN functionIndex and stepIndex sort order matches native V8 Array#sort in BASE_SHA';
  console.log(`test: ${name}`);
  // End-to-end through decodeKernelOutputs: filter-function rows carry functionIndex = Math.round(words[base+1]).
  const keySets = [
    [3, NaN, 1],
    [3, NaN, 1, 2],
    [3, 1, NaN, 2],
    [NaN, 3, NaN, 1, 2, -1, 0],
  ];
  for (let ksIdx = 0; ksIdx < keySets.length; ksIdx += 1) {
    const keys = keySets[ksIdx];
    const out = makeSyntheticOut({ n: 16, g: 0, f: 1, seed: ksIdx + 1 });
    const itemIndex = Math.round(out.filterStates[0]);
    out.filterFunctions = new Float32Array(keys.length * 12);
    out.filterFunctionCount = keys.length;
    for (let i = 0; i < keys.length; i += 1) {
      const b = i * 12;
      out.filterFunctions[b] = itemIndex;
      out.filterFunctions[b + 1] = keys[i];
      // mix url (kind 10, resourceId 0 -> undefined value) and brightness (kind 2) with distinct value tags
      out.filterFunctions[b + 2] = i % 2 === 0 ? 2 : 10;
      out.filterFunctions[b + 3] = 10 + i;
      out.filterFunctions[b + 11] = 0; // resourceId = 0 so url value is undefined, matching reviewer repro
    }
    const expected = baseMod.__decodeKernelOutputs(cloneOut(out));
    const actual = curMod.__decodeKernelOutputs(cloneOut(out));
    assert.deepStrictEqual(stripNonEnumerableMeta(actual), stripNonEnumerableMeta(expected), `decodeKernelOutputs functionIndex keys=${keys.join(',')}`);
    const item = actual.items[itemIndex];
    const expectedItem = expected.items[itemIndex];
    assert.deepStrictEqual(item.filterState.functions, expectedItem.filterState.functions, 'filterState.functions deepStrictEqual');
    assert.deepStrictEqual(item.filter.steps, item.filterState.steps, 'item.filter.steps aliases filterState.steps');

    const stepMatrixByKey = new Map();
    for (let i = 0; i < keys.length; i += 1) {
      const inner = stepMatrixByKey.get(0) || new Map();
      inner.set(keys[i], { matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1], offset: [0, 0, 0] });
      stepMatrixByKey.set(0, inner);
    }

    // End-to-end stepIndex NaN parity through decodeKernelOutputs (baseline fail-closed cross-check throws identically).
    const out2 = makeSyntheticOut({ n: 16, g: 0, f: 1, seed: ksIdx + 3 });
    const ii2 = Math.round(out2.filterStates[0]);
    const sKeys = [3, NaN, 1, 2];
    out2.filterSteps = new Float32Array(sKeys.length * 4);
    out2.filterStepCount = sKeys.length;
    out2.filterStepMatrices = new Float32Array(sKeys.length * 16);
    out2.filterStepMatrixCount = sKeys.length;
    for (let i = 0; i < sKeys.length; i += 1) {
      const fb = i * 4;
      out2.filterSteps[fb] = ii2;
      out2.filterSteps[fb + 1] = sKeys[i];
      out2.filterSteps[fb + 2] = 1;
      out2.filterSteps[fb + 3] = 40 + i;
      const mb = i * 16;
      out2.filterStepMatrices[mb] = ii2;
      out2.filterStepMatrices[mb + 1] = sKeys[i];
      out2.filterStepMatrices[mb + 2] = 1;
      out2.filterStepMatrices[mb + 6] = 1;
      out2.filterStepMatrices[mb + 10] = 1;
    }
    assertParity(out2, () => curMod.__decodeKernelOutputs(cloneOut(out2)), `decodeKernelOutputs stepIndex keys=${sKeys.join(',')}`);

    // Direct helper fuzz over NaN/duplicate indices for both functionIndex and stepIndex
    const state = { flags: 1 };
    const matrixRow = { alpha: 1, blurPx: 0, matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1], offset: [0, 0, 0] };
    const fRows = keys.map((k, idx) => ({
      itemIndex: 0, functionIndex: k, kind: idx % 3 === 0 ? 11 : (idx % 3 === 1 ? 10 : 2),
      value: 100 + idx, offsetX: idx, offsetY: idx + 1, blur: idx + 2, r: 0.1, g: 0.2, b: 0.3, a: 0.4, resourceId: idx % 2,
    }));
    const sRows = keys.map((k, idx) => ({ itemIndex: 0, stepIndex: k, kind: 1, value: 200 + idx }));
    const directBase = baseMod.__reconstructFilterStateDescriptor(state, sRows, fRows, ['u0', 'u1'], 0, matrixRow, stepMatrixByKey);
    const directCur = curMod.__reconstructFilterStateDescriptor(state, sRows, fRows, ['u0', 'u1'], 0, matrixRow, stepMatrixByKey);
    assert.deepStrictEqual(directCur, directBase, `direct helper keys=${keys.join(',')}`);
  }
});
