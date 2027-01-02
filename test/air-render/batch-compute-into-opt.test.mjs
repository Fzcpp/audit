// M1127 (BATCHCOMPUTEOPT): per-instance loop optimization in computeBatchesInto
// (src/air-render/batch.mjs) must preserve exact batch boundaries, instance
// membership/order/count, sort/mix flags, option/meta lookup semantics (including
// getters and callback call counts), and pool reuse relative to a fixed-sha
// baseline module materialized from git into os.tmpdir().

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentBatch from '../../src/air-render/batch.mjs';
import { groupInstances, RenderBatcher } from '../../src/air-render/batch.mjs';
import { INSTANCE_STRIDE_FLOATS, INSTANCE_ATTRIBS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { CONIC_GRAD_KIND } from '../../src/air-render/shaders.mjs';

const BASE_SHA = '08545378c8c2ad42298a8ea8341310e2301d4efe';
const SOURCE_REL = 'src/air-render/batch.mjs';
const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '..', '..');
const STRIDE = INSTANCE_STRIDE_FLOATS;
const OFF_PARAMS = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;
const OFF_FLAGS = OFF_PARAMS + 3;

assert.match(BASE_SHA, /^[0-9a-f]{40}$/);

function materializeModule(sourceText, label) {
  let code = sourceText;
  for (const spec of [
    '../air-contracts/instance-layout.mjs',
    './shaders.mjs',
    '../air-style/value-core-adapter.mjs',
  ]) {
    const targetUrl = pathToFileURL(resolve(REPO_ROOT, 'src/air-render', spec)).href;
    code = code.split(`'${spec}'`).join(`'${targetUrl}'`);
  }
  const tempDir = mkdtempSync(join(tmpdir(), `m1127-${label}-`));
  const filePath = join(tempDir, 'batch.mjs');
  writeFileSync(filePath, code, 'utf8');
  return {
    url: pathToFileURL(filePath).href,
    cleanup: () => rmSync(tempDir, { recursive: true, force: true }),
  };
}

const baselineRaw = execFileSync('git', ['show', `${BASE_SHA}:${SOURCE_REL}`], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
});
const currentRaw = readFileSync(join(REPO_ROOT, SOURCE_REL), 'utf8');
assert.ok(baselineRaw.includes('function computeBatchesInto('));

const baselineHandle = materializeModule(baselineRaw, 'baseline');
const baselineMod = await import(baselineHandle.url);
test.after(() => baselineHandle.cleanup());

const texA = { id: 'texA' };
const texB = { id: 'texB' };
const texWrap = { texture: { handle: texA } };
const pA = { id: 'pA' };
const pB = { id: 'pB' };
const gA = { id: 'gA' };
const gB = { id: 'gB' };
const SC_A = [0, 0, 320, 200];
const SC_B = [10, 10, 100, 50];
const SC_A2 = [0, 0, 320, 200];

function runBoth(instances, count, optsFactory, label) {
  const baseOpts = optsFactory();
  const curOpts = optsFactory();
  const baseRes = baselineMod.groupInstances(instances, count, baseOpts);
  const curRes = groupInstances(instances, count, curOpts);
  assert.deepStrictEqual(curRes.batches, baseRes.batches, `${label}: batches deepStrictEqual`);
  assert.equal(curRes.drawCalls, baseRes.drawCalls, `${label}: drawCalls`);
  assert.equal(curRes.count, baseRes.count, `${label}: count`);
  assert.equal(curRes.instanceCount, baseRes.instanceCount, `${label}: instanceCount`);
  // Instance membership / order coverage: contiguous non-overlapping slices summing to count.
  const ranges = curRes.batches.map((b) => [b.firstInstance, b.count, b.instanceCount, b.byteOffset, b.byteLength]);
  assert.deepStrictEqual(ranges, baseRes.batches.map((b) => [b.firstInstance, b.count, b.instanceCount, b.byteOffset, b.byteLength]), `${label}: membership slices`);
  let cursor = 0;
  for (const b of curRes.batches) {
    assert.equal(b.firstInstance, cursor, `${label}: contiguous firstInstance`);
    assert.equal(b.instanceOffset, cursor, `${label}: contiguous instanceOffset`);
    assert.equal(b.count, b.instanceCount, `${label}: count === instanceCount`);
    assert.ok(b.count > 0, `${label}: non-empty batch`);
    assert.equal(b.byteLength, b.count * 176, `${label}: byteLength`);
    cursor += b.count;
  }
  assert.equal(cursor, curRes.count, `${label}: total instances covered`);
  // Deep equality via RenderBatcher pool reuse too.
  const rbBase = new baselineMod.RenderBatcher({ initialCapacity: 64 });
  const rbCur = new RenderBatcher({ initialCapacity: 64 });
  rbBase.batch(instances, count, optsFactory());
  rbCur.batch(instances, count, optsFactory());
  assert.deepStrictEqual(rbCur.build(optsFactory()).batches, rbBase.build(optsFactory()).batches, `${label}: RenderBatcher pooled parity`);
  return { curRes, baseRes };
}

function packKinds(kinds, pages, auxes, flags) {
  const n = kinds.length;
  const data = new Float32Array(n * STRIDE);
  for (let i = 0; i < n; i += 1) {
    const b = i * STRIDE;
    data[b + OFF_PARAMS] = kinds[i];
    data[b + OFF_PARAMS + 1] = pages ? pages[i] : 0;
    data[b + OFF_PARAMS + 2] = auxes ? auxes[i] : -1;
    data[b + OFF_FLAGS] = flags ? flags[i] : 0;
  }
  return data;
}

test('M1127 import allowlist, exports, arities and LF pure-ESM hygiene unchanged', () => {
  console.log('test: M1127 import allowlist, exports, arities and LF pure-ESM hygiene unchanged');
  assert.deepStrictEqual(Object.keys(currentBatch).sort(), Object.keys(baselineMod).sort());
  assert.equal(groupInstances.length, baselineMod.groupInstances.length);
  assert.equal(currentBatch.RenderBatcher.length, baselineMod.RenderBatcher.length);
  for (const name of Object.keys(currentBatch)) {
    if (typeof currentBatch[name] === 'function') {
      assert.equal(currentBatch[name].length, baselineMod[name].length, `${name}.length`);
    }
  }
  const imports = [...currentRaw.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepStrictEqual(imports.sort(), [
    '../air-contracts/instance-layout.mjs',
    '../air-style/value-core-adapter.mjs',
    './shaders.mjs',
  ]);
  assert.ok(!currentRaw.includes('\r'), 'LF only');
  assert.ok(!/\bnode:/.test(currentRaw), 'no node: imports');
  assert.ok(!currentRaw.includes('eval(') && !currentRaw.includes('new Function'), 'no eval / new Function');
  assert.ok(!currentRaw.includes('TextEncoder') && !currentRaw.includes('TextDecoder'), 'no TextEncoder/TextDecoder');
});

test('M1127 non-integer kind floats, negative zero, NaN, flags and empty inputs match baseline', () => {
  console.log('test: M1127 non-integer kind floats, negative zero, NaN, flags and empty inputs match baseline');
  const kinds = [1, 1.49, 1.5, -0.49, -0.5, -0, 0, -0.6, NaN, NaN, 4.4, 4.6, 9.4, 9.6, Infinity, -Infinity, CONIC_GRAD_KIND, 2.5, 2.49];
  const pages = [0, -0, NaN, -1, 0.5, 1, 2, -1.5, NaN, 0, 1, 2, 3, 4, 0, 1, 2, 3, -0];
  const auxes = [-1, 0, 1, 2, 0.5, -0.5, NaN, 1, -1, 2, 0, 1, 2, 3, 4, -1, 0, 1, 2];
  const flags = [0, 256, 128, 384, 255.6, -128.5, 256.4, 0, 128, 256, 0, 128, 0, 0, 256, 128, 0, 384, -0];
  const data = packKinds(kinds, pages, auxes, flags);
  runBoth(data, data.length / STRIDE, () => ({
    textures: [texA, texB],
    gradTables: [gA, gB, texWrap],
    gradTable: gA,
    program: pA,
    scissor: SC_A,
  }), 'edge floats');
  runBoth(data, 0, () => ({ meta: [{ program: pA }] }), 'zero count');
  runBoth(data, 0, () => ({ meta: new Proxy([], { get() { throw new Error('must not read meta on count=0'); } }) }), 'zero count skips meta');
});

test('M1127 missing meta entries, sparse meta, primitive meta, scissor and texture permutations match', () => {
  console.log('test: M1127 missing meta entries, sparse meta, primitive meta, scissor and texture permutations match');
  const n = 64;
  const kinds = Array.from({ length: n }, (_, i) => [1, 4, 5, 2, 3, CONIC_GRAD_KIND, 6, 8][i % 8]);
  const data = packKinds(kinds, kinds.map((_, i) => i % 4), kinds.map((k, i) => (k === 2 || k === 3 || k === CONIC_GRAD_KIND ? i % 5 : -1)), kinds.map((_, i) => (i % 9 === 0 ? 256 : 0)));

  runBoth(data, n, () => {
    const meta = new Array(n + 4);
    for (let i = 0; i < n; i += 1) {
      if (i % 7 === 0) continue; // hole
      if (i % 11 === 0) { meta[i] = null; continue; }
      if (i % 13 === 0) { meta[i] = 'primitive'; continue; }
      if (i % 17 === 0) { meta[i] = Object.create({ texture: texB, program: pB }); meta[i].scissor = SC_A2; continue; }
      meta[i] = {
        texture: i % 5 === 0 ? texWrap : (i % 3 === 0 ? null : undefined),
        program: i % 4 === 0 ? pB : undefined,
        programKey: i % 6 === 0 ? NaN : (i % 8 === 0 ? -0 : undefined),
        gradTable: i % 10 === 0 ? null : (i % 5 === 1 ? gB : undefined),
        scissor: i % 3 === 0 ? SC_A : (i % 3 === 1 ? SC_A2 : (i % 6 === 2 ? SC_B : undefined)),
      };
    }
    return { meta, textures: [texA, texB, { handle: texA }, null], program: pA, scissor: SC_B };
  }, 'mixed meta');

  const perms = [
    [texA, texB, texWrap],
    [texB, texA, null],
    new Map([[0, texA], [1, texB], [2, texA]]),
    { 0: texA, 1: texB, 2: texWrap, 3: texA },
    (page) => (page === 0 ? texA : (page === 1 ? texB : undefined)),
    { get: (page) => (page % 2 === 0 ? texA : texB) },
  ];
  for (let p = 0; p < perms.length; p += 1) {
    runBoth(data, n, () => ({
      textures: perms[p],
      programs: p % 2 === 0 ? [pA, pB, pA, pB] : new Map([[1, pA], [4, pB]]),
      gradTables: p % 2 === 0 ? [gA, gB, gA, gB, gA] : { 0: gA, 1: gB },
      gradTable: gB,
      scissor: p % 3 === 0 ? SC_A : undefined,
    }), `texture/program table variant ${p}`);
  }
});

test('M1127 gradTableFor / resolveProgram callback parity and meta getter call-count parity', () => {
  console.log('test: M1127 gradTableFor / resolveProgram callback parity and meta getter call-count parity');
  const n = 40;
  const data = packKinds(Array.from({ length: n }, (_, i) => (i % 3 === 0 ? 2 : (i % 3 === 1 ? 4 : 1))), null, Array.from({ length: n }, (_, i) => i % 4));
  const makeOpts = (log) => ({
    gradTableFor: (info) => {
      log.push(['grad', info.index, info.kind, info.texturePage, info.auxHandle, info.base]);
      return info.index % 4 === 0 ? gA : (info.index % 4 === 1 ? undefined : gB);
    },
    resolveProgram: (kind, i, buf, base) => {
      log.push(['prog', kind, i, base, buf === data]);
      return i % 5 === 0 ? pB : pA;
    },
    textures: (page) => {
      log.push(['tex', page]);
      return page === 0 ? texA : texB;
    },
    gradTable: gB,
    program: pA,
  });
  const baseLog = [];
  const curLog = [];
  const baseRes = baselineMod.groupInstances(data, n, makeOpts(baseLog));
  const curRes = groupInstances(data, n, makeOpts(curLog));
  assert.deepStrictEqual(curRes.batches, baseRes.batches);
  assert.deepStrictEqual(curLog, baseLog, 'callback arguments and call sequence identical');

  // Counted getters on meta: exact own-property read semantics preserved.
  const makeMeta = (counts) => Array.from({ length: n }, (_, i) => {
    const m = {};
    let prog = i % 4 === 0 ? pA : undefined;
    Object.defineProperty(m, 'program', {
      enumerable: true,
      configurable: true,
      get() { counts.program += 1; return prog; },
    });
    let texKey;
    Object.defineProperty(m, 'textureKey', {
      enumerable: true,
      configurable: true,
      get() { counts.textureKey += 1; return texKey; },
    });
    let tex = i % 6 === 0 ? texA : undefined;
    Object.defineProperty(m, 'texture', {
      enumerable: true,
      configurable: true,
      get() { counts.texture += 1; return tex; },
    });
    let gt;
    Object.defineProperty(m, 'gradTable', {
      enumerable: true,
      configurable: true,
      get() { counts.gradTable += 1; return gt; },
    });
    let pk = i % 7 === 0 ? pA : undefined;
    Object.defineProperty(m, 'programKey', {
      enumerable: true,
      configurable: true,
      get() { counts.programKey += 1; return pk; },
    });
    let sc = i % 3 === 0 ? SC_A : undefined;
    Object.defineProperty(m, 'scissor', {
      enumerable: true,
      configurable: true,
      get() { counts.scissor += 1; return sc; },
    });
    return m;
  });
  const bc = { program: 0, textureKey: 0, texture: 0, gradTable: 0, programKey: 0, scissor: 0 };
  const cc = { program: 0, textureKey: 0, texture: 0, gradTable: 0, programKey: 0, scissor: 0 };
  const b1 = baselineMod.groupInstances(data, n, { meta: makeMeta(bc), textures: [texA, texB], gradTable: gA });
  const c1 = groupInstances(data, n, { meta: makeMeta(cc), textures: [texA, texB], gradTable: gA });
  assert.deepStrictEqual(c1.batches, b1.batches);
  assert.deepStrictEqual(cc, bc, 'getter invocation counts match baseline exactly');
});

test('M1127 pool reuse across changing batch counts and switching keys preserves batch boundaries', () => {
  console.log('test: M1127 pool reuse across changing batch counts and switching keys preserves batch boundaries');
  const n = 90;
  const data = packKinds(
    Array.from({ length: n }, (_, i) => [1, 4, 5, 2, 3][i % 5]),
    Array.from({ length: n }, (_, i) => i % 3),
    Array.from({ length: n }, (_, i) => i % 4),
  );
  const meta = Array.from({ length: n }, (_, i) => ({
    texture: i % 4 === 0 ? texA : (i % 4 === 2 ? texB : undefined),
    program: i % 6 === 0 ? pB : pA,
    scissor: i % 15 < 5 ? SC_A : (i % 15 < 10 ? SC_B : null),
  }));
  const pool = [];
  const batches = [];
  const out = { batches, batchPool: pool, result: {} };
  for (let frame = 0; frame < 8; frame += 1) {
    const count = frame % 2 === 0 ? n : 23;
    const b = baselineMod.groupInstances(data, count, { ...out, meta });
    const c = groupInstances(data, count, { ...out, meta });
    assert.deepStrictEqual(c.batches, b.batches, `frame ${frame} count ${count}`);
    assert.equal(c.drawCalls, b.drawCalls);
    assert.deepStrictEqual(Object.keys(c.batches[0]), Object.keys(b.batches[0]), 'batch object key order / shape');
  }
});

test('M1127 flags read happens after resolveProgram/table/meta-getter side effects (baseline read order)', () => {
  console.log('test: M1127 flags read happens after resolveProgram/table/meta-getter side effects (baseline read order)');
  const n = 6;
  const kinds = [1, 5, 1, 5, 2, 1];
  // 1) resolveProgram writes flags before flag-read position on each instance.
  {
    const makeData = () => packKinds(kinds, [0, 0, 1, 1, 0, 0], [-1, -1, -1, -1, 0, -1], [0, 0, 0, 0, 0, 0]);
    const makeOpts = (buf) => ({
      textures: [texA],
      resolveProgram: (kind, i, data, base) => {
        if (i % 2 === 0) data[base + OFF_FLAGS] = 256;
        else data[base + OFF_FLAGS] = 128;
        return pA;
      },
    });
    const bData = makeData();
    const cData = makeData();
    const b = baselineMod.groupInstances(bData, n, makeOpts(bData));
    const c = groupInstances(cData, n, makeOpts(cData));
    assert.deepStrictEqual(c.batches, b.batches, 'resolveProgram flag writes visible at baseline flag read point');
  }
  // 2) meta `program` getter writes flags after meta read, still before flag-read position.
  {
    const makeData = () => packKinds(kinds, null, null, [0, 0, 0, 0, 0, 0]);
    const makeMeta = (buf) => kinds.map((_, i) => ({
      get program() {
        buf[i * STRIDE + OFF_FLAGS] = (i % 3 === 0 ? 256 : (i % 3 === 1 ? 128 : 0));
        return i % 2 === 0 ? pA : pB;
      },
    }));
    const bData = makeData();
    const cData = makeData();
    const b = baselineMod.groupInstances(bData, n, { meta: makeMeta(bData), program: pA });
    const c = groupInstances(cData, n, { meta: makeMeta(cData), program: pA });
    assert.deepStrictEqual(c.batches, b.batches, 'meta getter flag writes visible at baseline flag read point');
    assert.ok(b.batches.some((batch) => batch.hasGradient || batch.hasClipPath), 'test exercises gradient/clip flag effects');
  }
  // 3) gradTableFor callback mutates flags of a later instance (read position after callback).
  {
    const makeData = () => packKinds([2, 2, 2, 2], null, [0, 0, 0, 0], [0, 0, 0, 0]);
    const makeOpts = (buf) => ({
      gradTables: [gA, gB],
      gradTableFor: (info) => {
        if (info.index === 0) buf[STRIDE + OFF_FLAGS] = 256;
        return gA;
      },
    });
    const bData = makeData();
    const cData = makeData();
    const b = baselineMod.groupInstances(bData, 4, makeOpts(bData));
    const c = groupInstances(cData, 4, makeOpts(cData));
    assert.deepStrictEqual(c.batches, b.batches, 'gradTableFor flag mutation matches baseline read order');
  }
});

test('M1127 table kind classification is lazy: unconsulted Proxy table never triggers instanceof/getPrototypeOf', () => {
  console.log('test: M1127 table kind classification is lazy: unconsulted Proxy table never triggers instanceof/getPrototypeOf');
  const n = 5;
  const data = packKinds([4, 4, 1, 4, 4], [0, 0, 0, 0, 0]);

  // textures Proxy never consulted when every instance has an own non-null meta.texture.
  let texTraps = 0;
  const texProxy = new Proxy({ 0: texB }, {
    getPrototypeOf(t) { texTraps += 1; return Object.getPrototypeOf(t); },
    get(t, k, r) { texTraps += 1; return Reflect.get(t, k, r); },
  });
  const makeMetaAllTex = () => Array.from({ length: n }, () => ({ texture: texA }));
  const bTex = baselineMod.groupInstances(data, n, { textures: texProxy, meta: makeMetaAllTex() });
  const cTex = groupInstances(data, n, { textures: texProxy, meta: makeMetaAllTex() });
  assert.equal(texTraps, 0, 'unconsulted textures Proxy table must have zero traps');
  assert.deepStrictEqual(cTex.batches, bTex.batches);

  // Same unconsulted invariant for programs and gradTables proxies.
  let progTraps = 0;
  const progProxy = new Proxy({}, { getPrototypeOf(t) { progTraps += 1; return Object.getPrototypeOf(t); } });
  let gradTraps = 0;
  const gradProxy = new Proxy({}, { getPrototypeOf(t) { gradTraps += 1; return Object.getPrototypeOf(t); } });
  const gradData = packKinds([2, 2, 2], null, [0, 0, 0]);
  const makeMetaAllPg = () => Array.from({ length: 3 }, () => ({ program: pA, gradTable: gA }));
  const bPg = baselineMod.groupInstances(gradData, 3, { programs: progProxy, gradTables: gradProxy, meta: makeMetaAllPg() });
  const cPg = groupInstances(gradData, 3, { programs: progProxy, gradTables: gradProxy, meta: makeMetaAllPg() });
  assert.equal(progTraps, 0, 'unconsulted programs Proxy table must have zero getPrototypeOf traps');
  assert.equal(gradTraps, 0, 'unconsulted gradTables Proxy table must have zero getPrototypeOf traps');
  assert.deepStrictEqual(cPg.batches, bPg.batches);

  // Consulted on instance 1: Proxy table IS classified/used, traps > 0, parity holds.
  let consultedTraps = 0;
  const consultedProxy = new Proxy({ 0: texB, 1: texB }, {
    getPrototypeOf(t) { consultedTraps += 1; return Object.getPrototypeOf(t); },
    get(t, k, r) { return Reflect.get(t, k, r); },
  });
  const makeMetaSparseTex = () => Array.from({ length: n }, (_, i) => (i === 1 ? {} : { texture: texA }));
  const bCons = baselineMod.groupInstances(data, n, { textures: consultedProxy, meta: makeMetaSparseTex() });
  const cCons = groupInstances(data, n, { textures: consultedProxy, meta: makeMetaSparseTex() });
  assert.ok(consultedTraps > 0, 'consulted Proxy table is inspected');
  assert.deepStrictEqual(cCons.batches, bCons.batches, 'consulted Proxy table output matches baseline');
});

test('M1127 mutation negative: altered texture/grad merge condition diverges from baseline oracle', async () => {
  console.log('test: M1127 mutation negative: altered texture/grad merge condition diverges from baseline oracle');
  const needle = 'Object.is(open._gradKey, gradKey)';
  assert.ok(currentRaw.includes(needle), 'grad key comparison present in source');
  const mutated = currentRaw.replace(needle, 'true');
  assert.notEqual(mutated, currentRaw);
  const handle = materializeModule(mutated, 'mutant');
  try {
    const mutantMod = await import(handle.url);
    const n = 4;
    const data = packKinds([2, 2, 2, 2], [0, 0, 0, 0], [0, 1, 0, 1]);
    const base = baselineMod.groupInstances(data, n, { gradTables: [gA, gB] });
    const good = groupInstances(data, n, { gradTables: [gA, gB] });
    const bad = mutantMod.groupInstances(data, n, { gradTables: [gA, gB] });
    assert.equal(base.drawCalls, 4, 'baseline splits by grad table');
    assert.deepStrictEqual(good.batches, base.batches, 'current matches baseline');
    assert.throws(() => assert.deepStrictEqual(bad.batches, base.batches), assert.AssertionError, 'parity oracle catches mutated merge rule');
    assert.equal(bad.drawCalls, 1, 'mutant over-merges into a single batch');
  } finally {
    handle.cleanup();
  }
});
