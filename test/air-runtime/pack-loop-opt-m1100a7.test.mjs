// M1100 PACKLOOPOPT: differential tests for clip ancestry tree resolution in
// render-plan-pack.mjs against the fixed BASE_SHA module, cross-call ownership
// isolation, and mutation negative controls. Pure Node, no wall-clock asserts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  INSTANCE_FLAGS,
  packRenderPlan,
  renderPlanItemToInstanceFields,
  resolveTransformOriginPx,
} from '../../src/air-runtime/render-plan-pack.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { ClipShapeTableBuilder } from '../../src/air-render/batch.mjs';

const BASE_SHA = 'c1d663e3cf6a770c863c3c716584494afbcc49d1';
const BASELINE_SOURCE_SHA256 = '52d5211e1aec7f2824bb140c32bf3c9f9fe8262e59a9078f0f08361a94cd06b1';
const BASELINE_SOURCE_BYTES = 45586;

const WORKTREE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PACK_REL = 'src/air-runtime/render-plan-pack.mjs';
const PACK_DIR = path.join(WORKTREE_ROOT, 'src', 'air-runtime');
const LIVE_PACK_FILE = path.join(PACK_DIR, 'render-plan-pack.mjs');

const POLY_A = { type: 'polygon', fillRule: 'nonzero', points: [[0, 0], [60, 0], [30, 45]] };
const POLY_B = { type: 'polygon', fillRule: 'evenodd', points: [[2, 3], [40, 3], [40, 30], [2, 30]] };
const CIRCLE_C = { type: 'circle', center: [12, 14], radius: 9 };
const INSET_D = { type: 'inset', rect: [1, 2, 25, 18], round: { horizontal: [2, 2, 2, 2], vertical: [2, 2, 2, 2] } };
const BOGUS_SHAPE = { type: 'bogus' };

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bytesOf(ta) {
  return Buffer.from(ta.buffer, ta.byteOffset, ta.byteLength);
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function importPackSource(source) {
  const rebased = source.replace(/from '(\.{1,2}\/[^']+)'/g, (_m, rel) => {
    const abs = path.resolve(PACK_DIR, rel);
    return `from '${pathToFileURL(abs).href}'`;
  });
  const url = `data:text/javascript;base64,${Buffer.from(rebased, 'utf8').toString('base64')}`;
  return import(url);
}

let cachedBaselineMod = null;
let cachedBaselineSource = '';

async function loadBaselineMod() {
  if (cachedBaselineMod === null) {
    cachedBaselineSource = execFileSync('git', ['show', `${BASE_SHA}:${PACK_REL}`], {
      cwd: WORKTREE_ROOT,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.ok(cachedBaselineSource.includes('export function packRenderPlan'), 'baseline exports packRenderPlan');
    cachedBaselineMod = await importPackSource(cachedBaselineSource);
  }
  return cachedBaselineMod;
}

function snapshotPackResult(res) {
  assert.ok(res !== null && typeof res === 'object', 'pack result is an object');
  const keys = Reflect.ownKeys(res);
  const descriptors = {};
  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(res, key);
    descriptors[String(key)] = {
      enumerable: desc.enumerable,
      configurable: desc.configurable,
      writable: desc.writable,
    };
  }
  let clipTable = res.clipTable === undefined ? '__undefined__' : null;
  if (res.clipTable !== undefined && res.clipTable !== null) {
    const ct = res.clipTable;
    clipTable = {
      keys: Object.keys(ct),
      width: ct.width,
      height: ct.height,
      usedRows: ct.usedRows,
      shapeCount: ct.shapeCount,
      version: ct.version,
      maxPolygonPoints: ct.maxPolygonPoints,
      dataSha256: sha256Hex(bytesOf(ct.data)),
      dataByteLength: bytesOf(ct.data).byteLength,
    };
  }
  return {
    keys: keys.map(String),
    descriptors,
    isFrozen: Object.isFrozen(res),
    protoIsObjectPrototype: Object.getPrototypeOf(res) === Object.prototype,
    bufferIsFloat32: res.buffer instanceof Float32Array,
    bufferByteOffset: res.buffer.byteOffset,
    bufferLength: res.buffer.length,
    instanceCount: res.instanceCount,
    strideFloats: res.strideFloats,
    byteLength: res.byteLength,
    floatLength: res.floatLength,
    gradTable: res.gradTable === undefined ? '__undefined__' : res.gradTable,
    bufferSha256: sha256Hex(bytesOf(res.buffer)),
    clipTable,
  };
}

function assertSameThrown(runRef, runGot, label) {
  let refErr = null;
  let gotErr = null;
  let refVal;
  let gotVal;
  try { refVal = runRef(); } catch (err) { refErr = err; }
  try { gotVal = runGot(); } catch (err) { gotErr = err; }
  if (refErr === null && gotErr === null) return { refVal, gotVal };
  assert.ok(refErr !== null && gotErr !== null, `${label}: both sides throw (ref=${refErr}, got=${gotErr})`);
  assert.equal(gotErr.constructor, refErr.constructor, `${label}: error constructor`);
  assert.equal(gotErr.message, refErr.message, `${label}: error message`);
  assert.equal(gotErr.name, refErr.name, `${label}: error name`);
  return null;
}

function comparePackWithBaseline(baseMod, label, makePlan, makeOptions) {
  const pair = assertSameThrown(
    () => baseMod.packRenderPlan(makePlan(), makeOptions ? makeOptions() : undefined),
    () => packRenderPlan(makePlan(), makeOptions ? makeOptions() : undefined),
    label,
  );
  if (pair === null) return null;
  const gotSnap = snapshotPackResult(pair.gotVal);
  const refSnap = snapshotPackResult(pair.refVal);
  assert.deepStrictEqual(gotSnap, refSnap, `${label}: pack result deepStrictEqual snapshot`);
  assert.ok(bytesOf(pair.gotVal.buffer).equals(bytesOf(pair.refVal.buffer)), `${label}: Buffer.compare packed bytes`);
  if (pair.gotVal.clipTable && pair.refVal.clipTable) {
    assert.ok(
      bytesOf(pair.gotVal.clipTable.data).equals(bytesOf(pair.refVal.clipTable.data)),
      `${label}: clipTable.data bytes identical`,
    );
  }
  return pair.gotVal;
}

function buildAncestryMaps(entries, shapes, useMapParents, useMapShapes) {
  const parents = useMapParents ? new Map() : {};
  const nodeShapes = useMapShapes ? new Map() : {};
  for (const [k, v] of entries) {
    if (useMapParents) parents.set(k, v);
    else parents[String(k)] = v;
  }
  for (const [k, v] of shapes) {
    if (useMapShapes) nodeShapes.set(k, v);
    else nodeShapes[String(k)] = v;
  }
  return { nodeParentIds: parents, nodeClipShapes: nodeShapes };
}

function customWriterSpy(log) {
  return (buffer, index, fields) => {
    log.push({ index, keys: Object.keys(fields), aParams: fields.aParams.slice() });
    const base = index * INSTANCE_STRIDE_FLOATS;
    for (let k = 0; k < 4; k += 1) buffer[base + k] = fields.aPosSize[k] || 0;
    for (let k = 0; k < 4; k += 1) buffer[base + 20 + k] = fields.aParams[k] || 0;
  };
}

test('M1100 integrity: fixed 40-hex BASE_SHA, pinned baseline sha256/bytes, unchanged exports/arities, LF pure ESM', async () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(BASE_SHA, 'c1d663e3cf6a770c863c3c716584494afbcc49d1');

  const gitSize = Number(execFileSync('git', ['cat-file', '-s', `${BASE_SHA}:${PACK_REL}`], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim());
  assert.equal(gitSize, BASELINE_SOURCE_BYTES, 'git cat-file size of pinned baseline module');
  assert.ok(gitSize > 0);

  const baselineSource = execFileSync('git', ['show', `${BASE_SHA}:${PACK_REL}`], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(Buffer.byteLength(baselineSource, 'utf8'), BASELINE_SOURCE_BYTES, 'baseline utf8 byte length');
  assert.equal(sha256Hex(Buffer.from(baselineSource, 'utf8')), BASELINE_SOURCE_SHA256, 'pinned baseline source sha256');

  const base = await loadBaselineMod();
  const liveNs = await import('../../src/air-runtime/render-plan-pack.mjs');
  assert.deepStrictEqual(Object.keys(liveNs).sort(), Object.keys(base).sort(), 'export names unchanged');
  assert.deepStrictEqual(Object.keys(liveNs).sort(), [
    'INSTANCE_FLAGS', 'packRenderPlan', 'renderPlanItemToInstanceFields', 'resolveTransformOriginPx',
  ]);
  for (const key of Object.keys(base)) {
    if (typeof base[key] === 'function') {
      assert.equal(typeof liveNs[key], 'function', `${key} still function`);
      assert.equal(liveNs[key].length, base[key].length, `${key}.length unchanged`);
      assert.equal(liveNs[key].prototype === undefined, base[key].prototype === undefined);
    } else {
      assert.deepStrictEqual(liveNs[key], base[key], `${key} constant deepStrictEqual`);
      assert.equal(Object.isFrozen(liveNs[key]), Object.isFrozen(base[key]));
    }
  }
  assert.equal(liveNs.packRenderPlan.length, 1, 'packRenderPlan.length stays 1');

  const liveSrc = readFileSync(LIVE_PACK_FILE, 'utf8');
  assert.equal(liveSrc.includes('\r'), false, 'render-plan-pack.mjs uses pure LF line endings');
  assert.equal(/from\s+['"]node:/.test(liveSrc), false, 'render-plan-pack.mjs has zero node: imports');
  assert.equal(/import\s*\(\s*['"]node:/.test(liveSrc), false, 'no dynamic node: imports');
  assert.equal(/\beval\s*\(|new\s+Function\s*\(/.test(liveSrc), false, 'no eval / new Function');
});

test('M1100 differential: 900 randomized tree-ancestry plans match fixed BASE_SHA byte-for-byte across option shapes', async () => {
  const base = await loadBaselineMod();
  const rng = mulberry32(0x1100a701);
  const shapesPool = [POLY_A, POLY_B, CIRCLE_C, INSET_D, BOGUS_SHAPE];
  const weirdIds = [0, 1, 2, 5, 10, -0, '0', '1', '05', '1e2', '0x10', ' 7 ', '+8', -3, '-3', 100.5, '100.5'];

  for (let iter = 0; iter < 900; iter += 1) {
    const useMapParents = rng() < 0.5;
    const useMapShapes = rng() < 0.5;
    const parentEntries = [];
    const shapeEntries = [];
    const nNodes = 1 + Math.floor(rng() * 28);
    for (let i = 0; i < nNodes; i += 1) {
      const k = rng() < 0.75 ? i : weirdIds[Math.floor(rng() * weirdIds.length)];
      const pr = rng();
      let p;
      if (pr < 0.15) p = -1;
      else if (pr < 0.22) p = '-1';
      else if (pr < 0.38) p = String(Math.floor(rng() * (nNodes + 4)));
      else if (pr < 0.43) p = null;
      else if (pr < 0.48) p = undefined;
      else if (pr < 0.52) p = true;
      else if (pr < 0.56) p = 'oops';
      else if (pr < 0.6) p = k;
      else p = Math.floor(rng() * (nNodes + 4));
      parentEntries.push([k, p]);
      if (rng() < 0.16) {
        shapeEntries.push([k, shapesPool[Math.floor(rng() * shapesPool.length)]]);
      }
    }
    if (rng() < 0.1) parentEntries.push(['hiddenKey', 0]);

    const templateItems = [];
    const itemCount = Math.floor(rng() * 34);
    for (let j = 0; j < itemCount; j += 1) {
      const it = {
        kind: 1 + (j % 5),
        rect: [j * 7, j % 3, 20 + j, 30],
        color: [0.1 * (j % 10), 0.2, 0.3, 1],
      };
      if (rng() < 0.8) it.nodeId = rng() < 0.35 ? String(weirdIds[Math.floor(rng() * weirdIds.length)]) : weirdIds[Math.floor(rng() * weirdIds.length)];
      if (rng() < 0.14) it.resolvedClipPath = shapesPool[Math.floor(rng() * shapesPool.length)];
      if (rng() < 0.08) it.clipPath = rng() < 0.5 ? 'clip-a' : { type: 'circle' };
      if (rng() < 0.08) it.clipSlot = rng() < 0.75 ? Math.floor(rng() * 6) : -1;
      if (rng() < 0.06) it.clipHandle = 3;
      if (rng() < 0.08) it.fields = { clipSlot: 4, clipPath: 'from-fields' };
      templateItems.push(it);
    }

    const useParents = rng() < 0.95;
    const useShapes = rng() < 0.95;
    const ancestryProto = rng() < 0.15
      ? { [weirdIds[iter % weirdIds.length]]: 0 }
      : null;
    const gradTable = rng() < 0.3 ? { width: 2, height: 1, stops: [0, 1] } : (rng() < 0.2 ? undefined : null);
    const mode = iter % 7;

    const makePlan = () => {
      const items = templateItems.map((it) => ({ ...it }));
      const plan = { items };
      if (gradTable !== undefined) plan.gradTable = gradTable;
      const maps = buildAncestryMaps(parentEntries, shapeEntries, useMapParents, useMapShapes);
      if (ancestryProto && typeof maps.nodeParentIds === 'object' && !(maps.nodeParentIds instanceof Map)) {
        Object.setPrototypeOf(maps.nodeParentIds, ancestryProto);
      }
      if (useParents) plan.nodeParentIds = maps.nodeParentIds;
      if (useShapes) plan.nodeClipShapes = maps.nodeClipShapes;
      return plan;
    };

    const makeOptions = () => {
      if (mode === 0) return undefined;
      if (mode === 1) return {};
      if (mode === 2) return Object.freeze({});
      if (mode === 3) {
        const t = new Float32Array(40 * INSTANCE_STRIDE_FLOATS + 6);
        t.fill(-11);
        return { target: t };
      }
      if (mode === 4) return { writeInstance: customWriterSpy([]) };
      if (mode === 5) {
        return { clipTable: { width: 129, height: 1, usedRows: 0, shapeCount: 0, version: 1, maxPolygonPoints: 64, data: new Float32Array(516) } };
      }
      const b = new ClipShapeTableBuilder();
      return { clipTableBuilder: b };
    };

    comparePackWithBaseline(base, `random-tree#${iter} mode=${mode}`, makePlan, makeOptions);
  }
});

test('M1100 boundaries: 1024/2048-step walk budget, ordering sensitivity and deep chains match BASE_SHA exactly', async () => {
  const base = await loadBaselineMod();
  for (const chainLen of [1023, 1024, 1025, 2047, 2048, 2049]) {
    for (const shapeAt of [1024, 2048, -1]) {
      const nodeParentIds = new Map();
      const nodeClipShapes = new Map();
      for (let d = 0; d <= chainLen; d += 1) nodeParentIds.set(d, d + 1);
      if (shapeAt >= 0) nodeClipShapes.set(shapeAt, POLY_A);
      const orders = (chainLen === 1024 || chainLen === 2048) ? ['asc', 'desc', 'interleave'] : ['desc'];
      for (const order of orders) {
        const ids = [];
        if (order === 'asc') for (let d = 0; d <= chainLen; d += 1) ids.push(d);
        else if (order === 'desc') for (let d = chainLen; d >= 0; d -= 1) ids.push(d);
        else {
          for (let d = 0; d <= Math.floor(chainLen / 2); d += 1) {
            ids.push(d);
            ids.push(chainLen - d);
          }
        }
        const makePlan = () => ({
          nodeParentIds: new Map(nodeParentIds),
          nodeClipShapes: new Map(nodeClipShapes),
          items: ids.map((id) => ({ kind: 1, nodeId: id, rect: [id, 0, 10, 10] })),
        });
        comparePackWithBaseline(base, `len=${chainLen} shapeAt=${shapeAt} order=${order}`, makePlan);
      }
    }
  }

  // Non-numeric parent tokens that regex-reject (avoid Number() conversion path).
  const weirdParents = {
    nodeParentIds: { a: '1e1', b: ' 2 ', c: '0x10', d: '+3', e: '3.5', f: '', g: ' ', h: 5, 5: -1, 100: 10 },
    nodeClipShapes: { 10: POLY_B },
    items: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((nodeId) => ({ kind: 1, nodeId, rect: [0, 0, 4, 4] })),
  };
  comparePackWithBaseline(base, 'weird string parents', () => weirdParents);
});

test('M1100 exceptions and hostile inputs: invalid plans/items/getters throw identically to BASE_SHA', async () => {
  const base = await loadBaselineMod();
  const nonObjectItems = [null, undefined, 0, 1, 'text', true, false, Symbol('it')];
  for (const bad of nonObjectItems) {
    comparePackWithBaseline(
      base,
      `bad item ${String(bad)}`,
      () => ({ items: [{ kind: 1, nodeId: 2, rect: [0, 0, 5, 5] }, bad], nodeParentIds: { 2: -1 }, nodeClipShapes: {} }),
      undefined,
    );
    comparePackWithBaseline(
      base,
      `bad item custom writer ${String(bad)}`,
      () => ({ items: [bad, { kind: 1, nodeId: 2 }], nodeParentIds: { 2: -1 }, nodeClipShapes: { 2: POLY_A } }),
      () => ({ writeInstance(buffer, i) { buffer[i * INSTANCE_STRIDE_FLOATS] = i + 1; } }),
    );
  }

  for (const badPlan of [null, undefined, 0, '', 'abc', true, [], [1], new Float32Array(8), {}, { items: null }, { items: 'nope' }]) {
    comparePackWithBaseline(base, `bad plan ${String(badPlan)}`, () => badPlan);
  }

  comparePackWithBaseline(
    base,
    'undersized target',
    () => ({ items: new Array(3).fill(null).map((_, i) => ({ kind: 1, rect: [i, 0, 4, 4], nodeId: i })) }),
    () => ({ target: new Float32Array(2 * INSTANCE_STRIDE_FLOATS) }),
  );

  const throwingPlan = {
    get nodeParentIds() { throw new Error('hostile nodeParentIds'); },
    items: [{ kind: 1, rect: [1, 2, 3, 4] }],
  };
  comparePackWithBaseline(base, 'throwing plan.nodeParentIds getter', () => throwingPlan);

  const throwingParentMap = new Proxy(new Map(), {
    get(target, prop, receiver) {
      if (prop === 'get') {
        return () => { throw new Error('map.get trap'); };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  comparePackWithBaseline(
    base,
    'hostile Map.get trap',
    () => ({
      nodeParentIds: throwingParentMap,
      nodeClipShapes: { 0: POLY_A },
      items: [{ kind: 1, nodeId: 3, rect: [0, 0, 10, 10] }],
    }),
  );

  const hostileItem = {};
  Object.defineProperty(hostileItem, 'nodeId', {
    get() { throw new Error('nodeId getter trap'); },
  });
  comparePackWithBaseline(
    base,
    'throwing item.nodeId getter with signal',
    () => ({
      items: [hostileItem, { kind: 1, nodeId: 1, rect: [0, 0, 5, 5], resolvedClipPath: POLY_B }],
      nodeParentIds: { 1: -1 },
      nodeClipShapes: { 0: POLY_A },
    }),
    () => ({ clipTableBuilder: { addShape() { return 0; }, build() { return new ClipShapeTableBuilder().build(); } } }),
  );

  assert.throws(() => packRenderPlan({ items: [null] }), /renderPlanItemToInstanceFields: item is required/);
  assert.throws(() => base.packRenderPlan({ items: [null] }), /renderPlanItemToInstanceFields: item is required/);
});

test('M1100 cross-call isolation: returned buffers and memo state never leak across frames or mutations', async () => {
  const base = await loadBaselineMod();
  const nodeParentIds = new Map([[1, -1], [2, 1], [3, 2]]);
  const nodeClipShapes = new Map([[1, POLY_A]]);
  const makeItems = () => [1, 2, 3].map((id) => ({ kind: 1, nodeId: id, rect: [id, 0, 10, 10] }));

  const firstA = packRenderPlan({ items: makeItems(), nodeParentIds, nodeClipShapes });
  const firstB = base.packRenderPlan({ items: makeItems(), nodeParentIds, nodeClipShapes });
  assert.deepStrictEqual(snapshotPackResult(firstA), snapshotPackResult(firstB));
  const firstBytesCopy = Buffer.from(bytesOf(firstA.buffer));

  const secondA = packRenderPlan({ items: makeItems(), nodeParentIds, nodeClipShapes });
  assert.notEqual(firstA, secondA, 'result object identity is fresh per call');
  assert.notEqual(firstA.buffer, secondA.buffer, 'default packed Float32Array is fresh per call');
  assert.notEqual(firstA.buffer.buffer, secondA.buffer.buffer, 'underlying ArrayBuffer is fresh per call');

  // Caller mutates first call's returned buffer & result fields: second call must be unaffected.
  firstA.buffer.fill(1234.5);
  firstA.instanceCount = 999;
  firstA.floatLength = 0;
  const thirdA = packRenderPlan({ items: makeItems(), nodeParentIds, nodeClipShapes });
  assert.ok(bytesOf(thirdA.buffer).equals(firstBytesCopy), 'mutating call #1 buffer does not affect call #3');
  assert.equal(thirdA.instanceCount, 3);
  assert.equal(thirdA.floatLength, 3 * INSTANCE_STRIDE_FLOATS);

  // Mutating caller-owned ancestry maps between calls must produce fresh results (no cross-call cache pollution).
  nodeClipShapes.set(1, POLY_B);
  nodeClipShapes.set(2, CIRCLE_C);
  nodeParentIds.set(3, 2);
  const freshMapsA = { nodeParentIds: new Map(nodeParentIds), nodeClipShapes: new Map(nodeClipShapes) };
  const freshMapsB = { nodeParentIds: new Map(nodeParentIds), nodeClipShapes: new Map(nodeClipShapes) };
  const fourthA = packRenderPlan({ items: makeItems(), ...freshMapsA });
  const fourthB = base.packRenderPlan({ items: makeItems(), ...freshMapsB });
  assert.deepStrictEqual(snapshotPackResult(fourthA), snapshotPackResult(fourthB));
  assert.ok(!bytesOf(fourthA.buffer).equals(firstBytesCopy), 'mutating ancestry map changes the next pack result');
  const allTampered = new Float32Array(firstA.buffer.length).fill(Math.fround(1234.5));
  assert.ok(bytesOf(firstA.buffer).equals(bytesOf(allTampered)), 'call #1 mutated buffer still holds caller writes');

  // Explicit caller-owned target is reused by identity just like baseline, never shared implicitly.
  const target = new Float32Array(16 * INSTANCE_STRIDE_FLOATS).fill(-5);
  const tPack = packRenderPlan({ items: makeItems() }, { target });
  assert.equal(tPack.buffer, target);
  const tPack2 = packRenderPlan({ items: makeItems() }, { target });
  assert.equal(tPack2.buffer, target);
  assert.equal(tPack.buffer[15 * INSTANCE_STRIDE_FLOATS], -5, 'trailing target region untouched');

  // Fields mapper outputs stay independent per call.
  const item = { kind: 1, rect: [1, 2, 3, 4], color: [0.2, 0.3, 0.4, 1] };
  const f1 = renderPlanItemToInstanceFields(item);
  const f2 = renderPlanItemToInstanceFields(item);
  assert.notEqual(f1, f2);
  assert.notEqual(f1.aParams, f2.aParams);
  f1.aParams[2] = 777;
  assert.equal(f2.aParams[2], -1);
});

test('M1100 public fields & origin helpers stay deepStrictEqual with BASE_SHA over edge corpus', async () => {
  const base = await loadBaselineMod();
  const rng = mulberry32(0x1100a702);
  const weird = [0, -0, 1, -1, 0.5, NaN, Infinity, -Infinity, '2.5', 'bad', null, undefined];
  for (let i = 0; i < 250; i += 1) {
    const item = {
      kind: rng() < 0.5 ? 1 : 5,
      rect: [rng() * 100, rng() * 50, rng() * 80, rng() * 60],
      radius: [rng() * 10, 2, 3, 4],
      color: [rng(), rng(), rng(), rng()],
      borderColor: [rng(), rng(), rng()],
      transformOrigin: rng() < 0.5 ? 'center' : '10px 20%',
    };
    if (i % 7 === 0) item.matrix = [weird[i % weird.length], 0, 0, 1, 3, 4];
    if (i % 11 === 0) item.textStroke = { width: 2, color: [0, 0, 1, 1] };
    const g = renderPlanItemToInstanceFields(item);
    const r = base.renderPlanItemToInstanceFields(item);
    assert.deepStrictEqual(g, r, `fields #${i}`);
    assert.deepStrictEqual(Object.keys(g), Object.keys(r));
    assert.notEqual(g.aParams, r.aParams);
    assert.notEqual(g.aMatLoc1, r.aMatLoc1);
  }
  for (const origin of ['center', 'left top', '25% 75%', '10px 20px', 'bad', [1, 2], { x: '25%', y: 3 }, null, undefined, 42]) {
    assert.deepStrictEqual(resolveTransformOriginPx(origin, [0, 0, 100, 50]), base.resolveTransformOriginPx(origin, [0, 0, 100, 50]));
  }
});

test('M1100 complexity probe: deep shared ancestry resolves with O(N) map lookups, not O(N^2) (no wall-clock assert)', () => {
  const N = 1200;
  const inner = new Map();
  let lookups = 0;
  const nodeParentIds = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'get') {
        return (key) => { lookups += 1; return Map.prototype.get.call(target, key); };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const nodeClipShapes = new Map([[0, POLY_A]]);
  for (let i = 1; i < N; i += 1) inner.set(i, i - 1);
  const items = [];
  for (let i = N - 1; i >= 0; i -= 1) items.push({ kind: 1, nodeId: i, rect: [i, 0, 10, 10] });

  const packed = packRenderPlan({ items, nodeParentIds, nodeClipShapes });
  assert.equal(packed.instanceCount, N);
  assert.equal(packed.clipTable.shapeCount, 1, 'all N descendants share the root clip shape');
  for (let i = 0; i < N; i += 1) {
    assert.equal(packed.buffer[i * INSTANCE_STRIDE_FLOATS + 22], 0, `instance ${i} clip slot 0`);
    assert.equal(packed.buffer[i * INSTANCE_STRIDE_FLOATS + 23] & INSTANCE_FLAGS.CLIP_PATH, INSTANCE_FLAGS.CLIP_PATH);
  }
  assert.ok(
    lookups < N * 30,
    `ancestry Map.get count (${lookups}) stays linear (O(N)), not quadratic (baseline walks ~${Math.floor(N * (N + 1) / 2)} steps)`,
  );
});

test('M1100 mutation negative controls: perturbed packing logic fails against BASE_SHA and expected outputs', async () => {
  const base = await loadBaselineMod();
  const liveSrc = readFileSync(LIVE_PACK_FILE, 'utf8');

  const marker = 'export function packRenderPlan(plan, options = {}) {';
  const markerIdx = liveSrc.indexOf(marker);
  assert.ok(markerIdx > 0, 'located packRenderPlan body in live source');
  const head = liveSrc.slice(0, markerIdx);
  const tail = liveSrc.slice(markerIdx);

  const mutations = [
    {
      label: 'corrupt packed float slot (offset +3 +1)',
      kind: 'buffer',
      make: (src) => {
        const target = '  return result;\n}';
        const at = src.lastIndexOf(target);
        if (at < 0) return src;
        return src.slice(0, at) + '  result.buffer[3] = (result.buffer[3] || 0) + 1;\n  return result;\n}' + src.slice(at + target.length);
      },
    },
    {
      label: 'drop CLIP_PATH flag bit in custom writer clip stamping',
      kind: 'clip-flag',
      make: (src) => src.replace(
        'params[3] = Math.round(finiteOr(params[3], 0)) | clipPathFlag;\n            } else {',
        'params[3] = Math.round(finiteOr(params[3], 0)) & ~clipPathFlag;\n            } else {',
      ),
    },
    {
      label: 'corrupt memoized result on cache hit (returns null instead of cached value)',
      kind: 'memo-hit',
      make: (src) => {
        const from = 'const result = (len > 0 && baseOffset + tailCost > 2048) ? null : tailValue;';
        const idx = src.indexOf(from);
        if (idx < 0) return src;
        return src.slice(0, idx) + 'const result = isMemoHit ? null : tailValue;' + src.slice(idx + from.length);
      },
    },
  ];

  const sharedItems = [
    { kind: 1, rect: [0, 0, 10, 10], resolvedClipPath: POLY_A },
    { kind: 1, rect: [20, 0, 10, 10], resolvedClipPath: POLY_B },
    { kind: 5, rect: [40, 0, 12, 8], glyphUvs: [0.1, 0.2, 0.3, 0.4] },
  ];

  for (const mut of mutations) {
    const mutatedSrc = mut.make(liveSrc);
    assert.notEqual(mutatedSrc, liveSrc, `${mut.label}: mutation actually replaced source text`);
    const mutMod = await importPackSource(mutatedSrc);

    if (mut.kind === 'memo-hit') {
      const nodeParentIds = new Map([[2, 1], [1, -1]]);
      const nodeClipShapes = new Map([[1, POLY_A]]);
      const mk = () => ({
        nodeParentIds: new Map(nodeParentIds),
        nodeClipShapes: new Map(nodeClipShapes),
        items: [{ kind: 1, nodeId: 1, rect: [0, 0, 10, 10] }, { kind: 1, nodeId: 2, rect: [5, 0, 10, 10] }],
      });
      const refOut = base.packRenderPlan(mk());
      const mutOut = mutMod.packRenderPlan(mk());
      assert.ok(!bytesOf(mutOut.buffer).equals(bytesOf(refOut.buffer)), 'mutant with wrong memo hit result diverges from BASE_SHA');
      const curOut = packRenderPlan(mk());
      assert.ok(bytesOf(curOut.buffer).equals(bytesOf(refOut.buffer)), 'live module matches BASE_SHA on memo-hit scenario');
      continue;
    }

    const runOpts = mut.kind === 'clip-flag'
      ? { writeInstance(buf, i, fields) { for (let k = 0; k < 4; k += 1) buf[i * INSTANCE_STRIDE_FLOATS + 20 + k] = fields.aParams[k] || 0; } }
      : undefined;

    const ref = base.packRenderPlan({ items: sharedItems }, runOpts);
    const gotMut = mutMod.packRenderPlan({ items: sharedItems.map((it) => ({ ...it })) }, runOpts);
    assert.ok(!bytesOf(gotMut.buffer).equals(bytesOf(ref.buffer)), `${mut.label}: mutated module bytes differ from baseline`);

    const gotLive = packRenderPlan({ items: sharedItems.map((it) => ({ ...it })) }, runOpts);
    assert.deepStrictEqual(snapshotPackResult(gotLive), snapshotPackResult(ref), `${mut.label}: live module matches baseline`);
    assert.notDeepStrictEqual(snapshotPackResult(gotMut), snapshotPackResult(gotLive), `${mut.label}: differential assertion rejects mutant`);
  }
});
