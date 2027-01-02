// M1051 RPPACKLOOPOPT: differential tests comparing packRenderPlan outer-loop and
// clip-input packing against the fixed baseline commit bit-for-bit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { packRenderPlan } from '../../src/air-runtime/render-plan-pack.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { ClipShapeTableBuilder } from '../../src/air-render/batch.mjs';

const BASELINE_SHA = 'd5cdd9610067f89296de41a19c8292cc3259489e';
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../..');
const PACK_REL = 'src/air-runtime/render-plan-pack.mjs';

async function loadBaseline() {
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:${PACK_REL}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.ok(source.includes('export function packRenderPlan'), 'baseline source exports packRenderPlan');
  const rebased = source.replace(/from '(\.{1,2}\/[^']+)'/g, (_m, rel) => {
    const abs = path.resolve(REPO_ROOT, 'src/air-runtime', rel);
    return `from '${pathToFileURL(abs).href}'`;
  });
  const dir = path.join(REPO_ROOT, 'out', `m1051-baseline-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'render-plan-pack-baseline.mjs');
  try {
    writeFileSync(file, rebased, 'utf8');
    const mod = await import(pathToFileURL(file).href);
    assert.equal(typeof mod.packRenderPlan, 'function');
    return { mod, dir };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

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

function pick(rng, list) {
  return list[Math.floor(rng() * list.length) % list.length];
}

function rand(rng, lo, hi) {
  return lo + (hi - lo) * rng();
}

const WEIRD = [0, -0, 1, -1, 0.5, -0.5, NaN, Infinity, -Infinity, undefined, null, '3.5', 'bad'];
const FLAGS_POOL = [0, 1, 2, 3, 4, 8, 12, 16, 64, 128, 129, -1, undefined, NaN, -0];
const KIND_POOL = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, '1', undefined];
const ORIGINS = ['center', 'left top', '25% 75%', '10px 20px', '50%', [3, 4], { x: '50%', y: 5 }, 'bad-token', null, undefined];

const SHAPES = [
  { type: 'polygon', fillRule: 'nonzero', points: [[0, 0], [40, 0], [20, 30]] },
  { type: 'polygon', fillRule: 'evenodd', points: [[0, 0], [30, 0], [30, 20], [0, 20]] },
  { type: 'circle', center: [20, 20], radius: 12 },
  { type: 'inset', rect: [2, 3, 30, 24], round: { horizontal: [2, 2, 2, 2], vertical: [2, 2, 2, 2] } },
  { type: 'bogus' },
];

function quadValue(rng, fallbacks) {
  const m = rng();
  if (m < 0.14) return undefined;
  if (m < 0.24) return null;
  if (m < 0.34) return [pick(rng, WEIRD), pick(rng, WEIRD), pick(rng, WEIRD), pick(rng, WEIRD)];
  if (m < 0.42) return new Float32Array([rand(rng, -2, 2), rand(rng, 0, 1), rand(rng, -1, 2), rand(rng, 0, 1)]);
  if (m < 0.48) return [0, -0, NaN, Infinity];
  if (fallbacks) return [rand(rng, -30, 300), rand(rng, -30, 300), rand(rng, 0, 200), rand(rng, 0, 200)];
  return [rand(rng, 0, 1), rand(rng, 0, 1), rand(rng, 0, 1), pick(rng, [1, 0.5, 0, -0])];
}

const OBSERVED_KEYS = [
  'rect', 'matrix', 'radius', 'radiusY', 'color', 'borderColor', 'extra', 'clipRect',
  'glyphUvs', 'uvRect', 'kind', 'texOrAtlasPage', 'textureRef', 'auxHandle', 'flags',
  'role', 'aExtra', 'borderStyle', 'borderWidths', 'textStroke', 'transformOrigin',
  'origin', 'originPx', 'originX', 'originY', 'resolvedClipPath', 'clipPath',
  'clipSlot', 'clipHandle', 'nodeId', 'clipBox', 'fields',
];

function observeItem(item, label, log, mode) {
  if (mode === 0) return item;
  const proxy = {};
  for (const key of OBSERVED_KEYS) {
    let desc = Object.getOwnPropertyDescriptor(item, key);
    if (!desc && mode === 1) continue;
    let value = desc ? desc.value : undefined;
    Object.defineProperty(proxy, key, {
      configurable: true,
      enumerable: Boolean(desc && desc.enumerable),
      get() {
        if (mode === 2) log.push(`${label}.${key}`);
        else log.push(`${label}.${key}:${value === undefined ? 'u' : typeof value}`);
        return value;
      },
    });
  }
  if (mode === 1) {
    return new Proxy(item, {
      get(target, prop, receiver) {
        log.push(`${label}#${String(prop)}`);
        return Reflect.get(target, prop, receiver);
      },
      getOwnPropertyDescriptor(target, prop) {
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
      has(target, prop) {
        return Reflect.has(target, prop);
      },
    });
  }
  return proxy;
}

function makeRichItem(rng, index, label, log, getterMode) {
  const item = {};
  const has = (p) => rng() < p;
  item.kind = pick(rng, KIND_POOL);
  if (has(0.88)) item.rect = quadValue(rng, true);
  if (has(0.55)) {
    item.matrix = has(0.85)
      ? [rand(rng, -2, 2), rand(rng, -1, 1), rand(rng, -1, 1), rand(rng, -2, 2), rand(rng, -40, 40), rand(rng, -40, 40)]
      : [pick(rng, WEIRD), 1, 0, 1, pick(rng, WEIRD), 6];
  }
  if (has(0.55)) item.radius = [pick(rng, [0, 2, 6, -3, '4', NaN]), 3, 5, 7];
  if (has(0.25)) item.radiusY = [4, 5, 6, 7];
  if (has(0.8)) item.color = quadValue(rng, false);
  if (has(0.6)) item.borderColor = quadValue(rng, false);
  if (has(0.5)) item.extra = has(0.3) ? [0, pick(rng, [1, 2]), 0, 0] : quadValue(rng, false);
  if (has(0.25)) item.aExtra = [0, pick(rng, [1, 2]), 0, 0];
  if (has(0.35)) item.borderStyle = pick(rng, ['solid', 'dashed', 'dotted', 'none', 'DASHED', 1]);
  if (has(0.3)) item.borderWidths = has(0.5) ? [1, 2, 3, 4] : [2, 2, 2, 2];
  if (has(0.25)) item.flags = pick(rng, FLAGS_POOL);
  if (has(0.15)) item.role = pick(rng, ['shadow', 'box', 'text']);
  if (item.kind === 2 || has(0.25)) {
    item.glyphUvs = quadValue(rng, false);
    if (has(0.6)) {
      item.textStroke = has(0.5)
        ? { width: pick(rng, [1.5, 2, 0, -1]), color: [0.2, 0.4, 0.6, 1] }
        : { widthPx: '2', strokeColor: { r: 1, g: 0, b: 0, a: 1 } };
    }
  }
  if (has(0.35)) item.uvRect = quadValue(rng, false);
  if (has(0.35)) item.clipRect = quadValue(rng, true);
  if (has(0.25)) item.texOrAtlasPage = pick(rng, [0, 1, 3, -1, 2.5, undefined]);
  if (has(0.15)) item.textureRef = pick(rng, [0, 2, 4]);
  if (has(0.25)) item.auxHandle = pick(rng, [-1, 0, 5, 2.5, undefined]);
  if (has(0.25)) item.transformOrigin = pick(rng, ORIGINS);
  else if (has(0.2)) item.origin = pick(rng, ORIGINS);
  if (has(0.2)) item.originPx = [rand(rng, -10, 10), rand(rng, -10, 10)];
  else if (has(0.1)) item.originX = pick(rng, [2, -3, '4']);
  if (has(0.2)) item.clipBox = has(0.6)
    ? [index * 10, (index % 5) * 20, 40, 30]
    : { x: index * 10, y: 0, w: 50, h: 40 };
  if (has(0.25)) {
    item.resolvedClipPath = pick(rng, SHAPES);
    item.clipPath = { type: 'polygon' };
  } else if (has(0.2)) {
    item.clipPath = { type: 'circle', radius: 10 };
  }
  if (has(0.18)) item.clipSlot = pick(rng, [0, 2, 5, -1, undefined]);
  else if (has(0.1)) item.clipHandle = pick(rng, [1, 4, 9]);
  if (has(0.35)) item.nodeId = index % 8;
  if (has(0.12)) {
    item.fields = { clipSlot: pick(rng, [0, 3]), clipPath: { type: 'inset' } };
  }
  return observeItem(item, label, log, getterMode);
}

function makeClipAncestry(rng, asMap) {
  const nodeParentIds = asMap ? new Map() : {};
  const nodeClipShapes = asMap ? new Map() : {};
  const set = (m, k, v) => { if (asMap) m.set(k, v); else m[k] = v; };
  set(nodeParentIds, 1, 0);
  set(nodeParentIds, 2, 1);
  set(nodeParentIds, 3, 2);
  set(nodeParentIds, 4, 1);
  set(nodeParentIds, 5, -1);
  set(nodeParentIds, 6, 7);
  set(nodeParentIds, 7, 6);
  set(nodeClipShapes, 0, SHAPES[0]);
  set(nodeClipShapes, 2, SHAPES[2]);
  set(nodeClipShapes, 4, pick(rng, SHAPES));
  return { nodeParentIds, nodeClipShapes };
}

function uint32View(buffer) {
  return new Uint32Array(buffer.buffer, buffer.byteOffset, buffer.length);
}

function snapshotResult(res) {
  const meta = {
    instanceCount: res.instanceCount,
    strideFloats: res.strideFloats,
    byteLength: res.byteLength,
    floatLength: res.floatLength,
    gradTable: res.gradTable === undefined ? null : res.gradTable,
    keys: Object.keys(res),
    hasClipTable: Object.prototype.hasOwnProperty.call(res, 'clipTable'),
  };
  let clipTable = null;
  if (res.clipTable) {
    clipTable = {
      width: res.clipTable.width,
      height: res.clipTable.height,
      usedRows: res.clipTable.usedRows,
      shapeCount: res.clipTable.shapeCount,
      maxPolygonPoints: res.clipTable.maxPolygonPoints,
      dataWords: Array.from(new Uint32Array(res.clipTable.data.buffer, res.clipTable.data.byteOffset, res.clipTable.data.length)),
    };
  } else if (res.clipTable === null) {
    clipTable = null;
  }
  return { words: Array.from(uint32View(res.buffer)), meta, clipTable };
}

function assertPackPairEqual(got, ref, label) {
  assert.ok(got.buffer instanceof Float32Array, `${label}: buffer constructor`);
  assert.equal(got.buffer.byteOffset, ref.buffer.byteOffset, `${label}: byteOffset`);
  assert.equal(got.buffer.length, ref.buffer.length, `${label}: buffer.length`);
  assert.deepEqual(uint32View(got.buffer), uint32View(ref.buffer), `${label}: Uint32 words`);
  const g = snapshotResult(got);
  const r = snapshotResult(ref);
  assert.deepEqual(g.meta, r.meta, `${label}: meta`);
  assert.deepEqual(g.clipTable, r.clipTable, `${label}: clipTable`);
}

function compareOne(baselineMod, label, items, options, config = {}) {
  const logA = [];
  const logB = [];
  const makeLogs = (sink, tag) => items.map((it, i) => (
    it && typeof it === 'object' ? cloneWithLog(it, `${tag}${i}`, sink) : it
  ));
  function cloneWithLog(obj, tag, sink) {
    const shallow = {};
    for (const k of Object.keys(obj)) shallow[k] = obj[k];
    return observeItem(shallow, tag, sink, config.getterMode || 2);
  }
  const itemsA = makeLogs(logA, 'i');
  const itemsB = makeLogs(logB, 'i');
  const planExtra = config.ancestry || null;
  const planA = planExtra ? { items: itemsA, ...planExtra, gradTable: config.gradTable } : { items: itemsA, gradTable: config.gradTable };
  const planB = planExtra ? { items: itemsB, ...planExtra, gradTable: config.gradTable } : { items: itemsB, gradTable: config.gradTable };
  const targetA = config.targetLength !== undefined ? new Float32Array(config.targetLength) : undefined;
  const targetB = config.targetLength !== undefined ? new Float32Array(config.targetLength) : undefined;
  if (targetA) targetA.fill(-7);
  if (targetB) targetB.fill(-7);
  const writerLogA = [];
  const writerLogB = [];
  const buildOptions = (target, writerLog, sink, builder) => {
    const opts = {};
    if (target) opts.target = target;
    if (config.customWriter) {
      opts.writeInstance = (buf, i, fields) => {
        writerLog.push([i, Object.keys(fields), fields.aParams.slice(), fields.aExtra.slice()]);
        for (let k = 0; k < fields.aPosSize.length; k += 1) buf[i * INSTANCE_STRIDE_FLOATS + k] = fields.aPosSize[k] || 0;
        buf[i * INSTANCE_STRIDE_FLOATS + 12] = fields.aParams[0] || 0;
        buf[i * INSTANCE_STRIDE_FLOATS + 13] = fields.aParams[1] || 0;
        buf[i * INSTANCE_STRIDE_FLOATS + 14] = fields.aParams[2] || 0;
        buf[i * INSTANCE_STRIDE_FLOATS + 15] = fields.aParams[3] || 0;
      };
    }
    if (builder) opts.clipTableBuilder = builder;
    if (config.suppliedClipTable) opts.clipTable = config.suppliedClipTable;
    return opts;
  };
  const sinkProxyA = { log: [] };
  const sinkProxyB = { log: [] };
  const builderA = config.spyBuilder ? makeSpiedBuilder(sinkProxyA.log) : null;
  const builderB = config.spyBuilder ? makeSpiedBuilder(sinkProxyB.log) : null;
  const optsA = buildOptions(targetA, writerLogA, logA, builderA);
  const optsB = buildOptions(targetB, writerLogB, logB, builderB);
  const ref = baselineMod.packRenderPlan(planA, optsA);
  const got = packRenderPlan(planB, optsB);
  assertPackPairEqual(got, ref, label);
  assert.deepEqual(logB, logA, `${label}: getter call sequence`);
  assert.deepEqual(writerLogB, writerLogA, `${label}: custom writer call sequence`);
  assert.deepEqual(sinkProxyB.log, sinkProxyA.log, `${label}: ensureClipBuilder/addShape sequence`);
  return { got, ref };
}

function makeSpiedBuilder(log) {
  const inner = new ClipShapeTableBuilder();
  return {
    addShape(shape) {
      const slot = inner.addShape(shape);
      log.push(`add:${shape && shape.type}:${slot}`);
      return slot;
    },
    build() {
      log.push('build');
      return inner.build();
    },
  };
}

test('M1051 direct writer: 240 multi-morph plans match baseline bit-for-bit with identical getter order', async () => {
  const baseline = await loadBaseline();
  try {
    const rng = mulberry32(0x1051c001);
    for (let p = 0; p < 240; p += 1) {
      const n = 1 + Math.floor(rng() * 14);
      const items = [];
      const seedLog = [];
      for (let i = 0; i < n; i += 1) {
        items.push(makeRichItem(rng, p * 20 + i, `i${i}`, seedLog, p % 3 === 0 ? 0 : 2));
      }
      const ancestry = p % 4 === 0 ? makeClipAncestry(rng, p % 8 === 0) : null;
      compareOne(baseline.mod, `plan#${p}`, items, undefined, {
        getterMode: p % 3 === 0 ? 2 : 0,
        ancestry,
        gradTable: p % 5 === 0 ? { width: 4, height: 2, data: [0, 1, 2, 3] } : null,
      });
    }
  } finally {
    rmSync(baseline.dir, { recursive: true, force: true });
  }
});

test('M1051 clip paths and ensureClipBuilder: addShape/build sequences, fail-closed slots and supplied tables match', async () => {
  const baseline = await loadBaseline();
  try {
    const rng = mulberry32(0x1051c002);
    const supplied = new ClipShapeTableBuilder().build();
    for (let p = 0; p < 120; p += 1) {
      const items = [];
      const seedLog = [];
      const n = 2 + Math.floor(rng() * 12);
      for (let i = 0; i < n; i += 1) {
        const item = makeRichItem(rng, 5000 + p * 30 + i, `i${i}`, seedLog, 0);
        if (p % 3 === 0) {
          delete item.resolvedClipPath;
          delete item.clipSlot;
          delete item.clipHandle;
          item.nodeId = undefined;
          delete item.nodeId;
          if (i % 4 === 0) {
            item.resolvedClipPath = SHAPES[i % 4];
            item.clipBox = { x: 0, y: 0, w: 100, h: 100 };
          } else if (i % 4 === 1) {
            item.clipBox = { x: 5, y: 5, w: 20, h: 20 };
          } else if (i % 4 === 2) {
            item.rect = [500, 500, 10, 10];
            item.clipPath = 'none';
          } else {
            item.clipBox = [NaN, 0, 10, 10];
            item.clipPath = { type: 'circle' };
          }
        }
        items.push(item);
      }
      compareOne(baseline.mod, `clip-spy#${p}`, items, undefined, {
        getterMode: p % 2 === 0 ? 2 : 1,
        spyBuilder: p % 4 === 0,
        suppliedClipTable: p % 5 === 0 ? supplied : undefined,
        ancestry: p % 6 === 0 ? makeClipAncestry(rng, false) : null,
      });
      compareOne(baseline.mod, `clip-custom-writer#${p}`, items, undefined, {
        getterMode: 2,
        customWriter: true,
        spyBuilder: p % 3 === 0,
        suppliedClipTable: p % 7 === 0 ? supplied : undefined,
      });

      const sharedOptsA = p % 8 === 0 ? Object.freeze({}) : {};
      const sharedOptsB = p % 8 === 0 ? Object.freeze({}) : {};
      const sRef1 = baseline.mod.packRenderPlan({ items }, sharedOptsA);
      const sRef2 = baseline.mod.packRenderPlan({ items: items.slice(0, 3) }, { ...sharedOptsA });
      const sGot1 = packRenderPlan({ items }, sharedOptsB);
      const sGot2 = packRenderPlan({ items: items.slice(0, 3) }, { ...sharedOptsB });
      assertPackPairEqual(sGot1, sRef1, `shared-options#${p}:first`);
      assertPackPairEqual(sGot2, sRef2, `shared-options#${p}:second`);
    }
  } finally {
    rmSync(baseline.dir, { recursive: true, force: true });
  }
});

test('M1051 target buffer reuse, shared options, cross-call isolation and special float bits match baseline', async () => {
  const baseline = await loadBaseline();
  try {
    const rng = mulberry32(0x1051c003);
    const specialQuads = [
      [0, -0, NaN, Infinity],
      [-Infinity, -0, 0, NaN],
      ['0', '-0', '12.25', null],
      [1e-42, -1e-42, 3.4028235e38, -3.4028235e38],
    ];
    const itemsA = [];
    const itemsB = [];
    for (let i = 0; i < 64; i += 1) {
      const a = makeRichItem(rng, i, `a${i}`, [], 0);
      a.rect = specialQuads[i % specialQuads.length];
      a.extra = specialQuads[(i + 1) % specialQuads.length];
      a.color = specialQuads[(i + 2) % specialQuads.length];
      a.matrix = [1, 0, 0, 1, specialQuads[i % 4][1], specialQuads[i % 4][2]];
      itemsA.push(a);
      itemsB.push({
        kind: (i % 3) + 1,
        rect: [i, -0, 10 + i, 20 + i],
        resolvedClipPath: SHAPES[i % 3],
        clipSlot: i % 5 === 0 ? i : undefined,
        color: [0.1 * (i % 10), 0.2, 0.3, 1],
      });
    }

    for (const customWriter of [false, true]) {
      const optsA = {};
      const optsB = {};
      const tA1 = new Float32Array(80 * INSTANCE_STRIDE_FLOATS);
      const tB1 = new Float32Array(80 * INSTANCE_STRIDE_FLOATS);
      optsA.target = tA1;
      optsB.target = tB1;
      if (customWriter) {
        optsA.writeInstance = (buf, i, f) => buf.set(f.aPosSize, i * INSTANCE_STRIDE_FLOATS);
        optsB.writeInstance = (buf, i, f) => buf.set(f.aPosSize, i * INSTANCE_STRIDE_FLOATS);
      }
      const refFirst = baseline.mod.packRenderPlan({ items: itemsA }, optsA);
      const refFirstWords = Array.from(uint32View(refFirst.buffer));
      const refSecond = baseline.mod.packRenderPlan({ items: itemsB }, optsB);
      const refSecondWords = Array.from(uint32View(refSecond.buffer));

      const gotTargetA = new Float32Array(80 * INSTANCE_STRIDE_FLOATS);
      const gotTargetB = new Float32Array(80 * INSTANCE_STRIDE_FLOATS);
      const gotOptsA = { target: gotTargetA };
      const gotOptsB = { target: gotTargetB };
      if (customWriter) {
        gotOptsA.writeInstance = optsA.writeInstance;
        gotOptsB.writeInstance = optsB.writeInstance;
      }
      const gotFirst = packRenderPlan({ items: itemsA }, gotOptsA);
      assert.equal(gotFirst.buffer, gotTargetA, 'target buffer reused by identity');
      assertPackPairEqual(gotFirst, { ...refFirst, buffer: tA1 }, 'first pack with target');
      assert.deepEqual(Array.from(uint32View(gotFirst.buffer)), refFirstWords, 'first target words match baseline');

      const gotSecond = packRenderPlan({ items: itemsB }, gotOptsB);
      assert.deepEqual(Array.from(uint32View(gotSecond.buffer)), refSecondWords, 'second target words match baseline');

      const firstFresh = packRenderPlan({ items: itemsA });
      const refFresh = baseline.mod.packRenderPlan({ items: itemsA });
      const savedWords = Array.from(uint32View(firstFresh.buffer));
      const firstBytes = Buffer.from(firstFresh.buffer.buffer, firstFresh.buffer.byteOffset, firstFresh.buffer.byteLength);
      packRenderPlan({ items: itemsB });
      packRenderPlan({ items: itemsA.slice(0, 5).map((it) => ({ ...it, rect: [999, 888, 777, 666] })) });
      assert.deepEqual(Array.from(uint32View(firstFresh.buffer)), savedWords, 'later packs do not overwrite prior returned buffer');
      assert.ok(firstBytes.equals(Buffer.from(firstFresh.buffer.buffer)), 'prior returned buffer bytes unchanged');
      assert.deepEqual(uint32View(firstFresh.buffer), uint32View(refFresh.buffer), 'fresh buffers byte-identical to baseline');
      const another = packRenderPlan({ items: itemsA });
      assert.notEqual(another.buffer, firstFresh.buffer, 'fresh packs allocate distinct ArrayBuffers');
      assert.equal(firstFresh.buffer.byteOffset, 0);
      assert.equal(firstFresh.byteLength, firstFresh.instanceCount * firstFresh.strideFloats * 4);
      assert.equal(firstFresh.floatLength, firstFresh.instanceCount * firstFresh.strideFloats);
    }

    assert.throws(
      () => packRenderPlan({ items: itemsA }, { target: new Float32Array(10) }),
      /target Float32Array length 10 < required/,
    );
    assert.throws(() => packRenderPlan({ items: [null] }), TypeError);
    assert.throws(() => baseline.mod.packRenderPlan({ items: [null] }), TypeError);
  } finally {
    rmSync(baseline.dir, { recursive: true, force: true });
  }
});
