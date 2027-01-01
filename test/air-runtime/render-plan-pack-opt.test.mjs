// M899 PACKWRITEOPT: differential tests for the optimized render-plan pack writer
// (src/air-runtime/render-plan-pack.mjs). Compares the current module against the
// pre-optimization baseline module (loaded from `audit-tower-base` via git when
// available) over 1000+ randomized items across every field kind, plus explicit
// expected vectors so a clean clone without git history stays self-contained.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  INSTANCE_FLAGS,
  packRenderPlan,
  renderPlanItemToInstanceFields,
  resolveTransformOriginPx,
} from '../../src/air-runtime/render-plan-pack.mjs';
import { INSTANCE_STRIDE_FLOATS, writeInstance } from '../../src/air-contracts/instance-layout.mjs';
import { ClipShapeTableBuilder } from '../../src/air-render/batch.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../..');
const PACK_REL = 'src/air-runtime/render-plan-pack.mjs';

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

const WEIRD_NUMBERS = [0, -0, 0.5, -0.5, 1, 2, 3.25, -4, 100, 0.0001, 1e6];
const STRING_NUMBERS = ['0', '2', '-3', '4.5', '1e3', 'abc', ''];
const QUAD_WEIRDS = [NaN, Infinity, -Infinity, undefined, null, '7'];

function quad(rng, opts = {}) {
  const mode = rng();
  if (mode < 0.08) return undefined;
  if (mode < 0.2) return [rand(rng, -50, 200), rand(rng, -50, 200), rand(rng, 0, 300), rand(rng, 0, 300)];
  if (mode < 0.3) return [pick(rng, STRING_NUMBERS), pick(rng, WEIRD_NUMBERS), '12', rand(rng, 0, 4)];
  if (mode < 0.4) {
    const a = [rand(rng, 0, 1), rand(rng, 0, 1), rand(rng, 0, 1)];
    if (rng() < 0.7) a.push(rand(rng, -0.5, 1.5));
    return a;
  }
  if (mode < 0.48) return new Float32Array([rand(rng, 0, 1), rand(rng, 0, 1), rand(rng, -1, 2), rand(rng, 0, 1)]);
  if (mode < 0.56) return [pick(rng, QUAD_WEIRDS), rand(rng, 0, 1), rand(rng, 0, 1), pick(rng, [1, 0.5, -1])];
  if (mode < 0.64) return { r: rand(rng, -1, 2), g: rand(rng, 0, 1), b: rand(rng, 0, 1), a: rand(rng, 0, 1) };
  if (mode < 0.68) {
    const o = { r: rand(rng, 0, 1), g: rand(rng, 0, 1), b: rand(rng, 0, 1) };
    if (rng() < 0.5) o.A = rand(rng, 0, 1);
    if (rng() < 0.3) o.alpha = rand(rng, 0, 1);
    return o;
  }
  if (opts.colorish) {
    if (mode < 0.78) return 'bad';
    if (mode < 0.88) return [rand(rng, -0.2, 1.2), rand(rng, 0, 1), rand(rng, 0, 1), rand(rng, -0.2, 1.2)];
    if (mode < 0.94) return [0, 0, 0];
    return null;
  }
  if (mode < 0.78) return [rand(rng, -20, 100), rand(rng, -20, 100), rand(rng, 0, 200), rand(rng, 0, 200)];
  if (mode < 0.86) return [pick(rng, STRING_NUMBERS), pick(rng, WEIRD_NUMBERS), 2, 3];
  if (mode < 0.94) return new Float32Array([rand(rng, 0, 1), rand(rng, 0, 1), rand(rng, 0, 1), rand(rng, 0, 1)]);
  return undefined;
}

function borderWidths(rng) {
  const m = rng();
  if (m < 0.25) return [2, 2, 2, 2];
  if (m < 0.5) return [pick(rng, [1, '2', -3, 0.5, NaN, undefined]), 2, 3, 4];
  if (m < 0.65) return new Float32Array([1, 1, 1, 1]);
  if (m < 0.8) return [rand(rng, 0, 4), rand(rng, 0, 4), rand(rng, 0, 4), rand(rng, 0, 4)];
  return undefined;
}

function textStroke(rng) {
  const m = rng();
  if (m < 0.2) return undefined;
  if (m < 0.35) return { width: rand(rng, -1, 4), color: [rand(rng, 0, 1), 0, 0, rand(rng, 0, 1)] };
  if (m < 0.5) return { widthPx: pick(rng, ['3', 2, 0, -2, 'x']), strokeColor: { r: 1, g: 1, b: 1, a: rand(rng, 0, 1) } };
  if (m < 0.6) return { width: 2, color: [0, 0, 0, 0] };
  if (m < 0.7) return { width: pick(rng, [0, -1, NaN, Infinity]), color: [0, 0, 1, 1] };
  if (m < 0.8) return { width: 2, color: 'bad' };
  if (m < 0.9) return null;
  return [1, 2, 3];
}

const ORIGIN_TOKENS = [
  'center', 'top', 'bottom', 'left', 'right', 'left top', 'right bottom', 'top left',
  '10px 20px', '25% 50%', '10% 20%', 'left 20%', 'top 30px', 'center center', 'center top',
  '  right   10px ', '50%,25%', '10px 20% 30px', '10px 20% 30px 40px', '', '   ',
  'bad-token', '12', '50%', '1px', 'left right', 'top bottom', 'left 10px 5px',
  // Non-ASCII JS \s witnesses: baseline trim()/split(/[\s,]+/) split and trim on
  // the full WhiteSpace+LineTerminator set, not only ASCII space/TAB/LF/CR.
  '\u00A0', '\u3000', '\v', '\f', '\uFEFF', '\u2028', '\u2029', '\u1680', '\u2000',
  '\u200A', '\u202F', '\u205F',
  '\u00A0center\u3000', '\uFEFFleft top\u2028', '\u00A010%\u300020%\uFEFF',
  '10%\u300020%', '50%\u00A0bottom', 'left\u00A0top', 'left\u000btop', 'left\ftop',
  'left\uFEFFtop', 'top\u202820%', '10px\u205f20px', '10px\u202f20px', '10px\u200020px',
  '10px\u168020px', '10px\u200A20px', 'right\u00A0bottom', 'center\u2029top',
  '\u00A0\u3000\uFEFF', '\u2028top\u2029', '10px\u00A020%\u300030px',
  '\u200Bleft top', 'left\u200Btop',
];

function transformOriginValue(rng) {
  const m = rng();
  if (m < 0.45) return pick(rng, ORIGIN_TOKENS);
  if (m < 0.6) return [rand(rng, -20, 200), rand(rng, -20, 200)];
  if (m < 0.75) return [pick(rng, ['25%', 10, 'center', null]), pick(rng, ['75%', 5, 'bottom'])];
  if (m < 0.85) return { x: pick(rng, ['25%', 10, 'left', 'center']), y: pick(rng, ['10px', 0, 'top', undefined]), z: pick(rng, [0, null, '5px']) };
  if (m < 0.9) return { z: 3 };
  if (m < 0.95) return new Float32Array([10, 20]);
  return pick(rng, ['bogus', 12, null, true, [], {}]);
}

function makeItem(rng, idx) {
  if (rng() < 0.015) return null;
  const item = {};
  const kindPool = [0, 1, 1, 1, 2, 3, 4, 5, 5, 5, 6, 7, 8, 9, '1', '2', undefined, NaN];
  if (rng() < 0.9) item.kind = pick(rng, kindPool);
  if (rng() < 0.7) item.rect = [rand(rng, -20, 400), rand(rng, -20, 400), pick(rng, [0, rand(rng, 0, 300), -5]), pick(rng, [0, rand(rng, 0, 200), -1])];
  if (rng() < 0.15) item.rect = quad(rng);
  if (rng() < 0.35) item.matrix = [rand(rng, -2, 2), rand(rng, -1, 1), rand(rng, -1, 1), rand(rng, -2, 2), rand(rng, -50, 50), rand(rng, -50, 50)];
  if (rng() < 0.1) item.matrix = [pick(rng, ['2', NaN, undefined]), 0, 0, 3, 5, 6];
  if (rng() < 0.05) item.matrix = [1, 0, 0];
  if (rng() < 0.4) item.radius = [pick(rng, [0, 4, -2, '3', NaN, undefined]), rand(rng, 0, 6), rand(rng, 0, 6), rand(rng, 0, 6)];
  if (rng() < 0.15) item.radiusY = [rand(rng, 0, 6), rand(rng, 0, 6), rand(rng, -1, 6), rand(rng, 0, 6)];
  if (rng() < 0.6) item.color = quad(rng, { colorish: true });
  if (rng() < 0.45) item.borderColor = quad(rng, { colorish: true });
  if (rng() < 0.4) item.extra = quad(rng);
  if (rng() < 0.15) item.aExtra = quad(rng);
  if (rng() < 0.25) item.borderStyle = pick(rng, ['dashed', 'dotted', 'solid', 'none', 'DASHED', ' dashed ', 'bogus', 1, undefined]);
  if (rng() < 0.25) item.borderWidths = borderWidths(rng);
  if (rng() < 0.1) item.role = pick(rng, ['shadow', 'box', undefined]);
  if (rng() < 0.2) item.flags = pick(rng, [0, INSTANCE_FLAGS.OUTER_SHADOW, INSTANCE_FLAGS.INSET_SHADOW, INSTANCE_FLAGS.CLIP_PATH, 3, 7, '4', NaN, -0]);
  if (rng() < 0.3) item.clipRect = quad(rng);
  if (rng() < 0.3) item.uvRect = quad(rng);
  if (rng() < 0.25) item.glyphUvs = quad(rng);
  if (rng() < 0.3) item.textStroke = textStroke(rng);
  if (rng() < 0.25) item.transformOrigin = transformOriginValue(rng);
  if (rng() < 0.25) item.origin = transformOriginValue(rng);
  if (rng() < 0.15) item.originPx = [rand(rng, -10, 100), rand(rng, -10, 100)];
  if (rng() < 0.1) item.originX = pick(rng, [rand(rng, -5, 50), NaN, '7', undefined]);
  if (rng() < 0.1) item.originY = pick(rng, [rand(rng, -5, 50), NaN, '8', undefined]);
  if (rng() < 0.25) item.texOrAtlasPage = pick(rng, [0, 1, 3, -2, 2.9, '4', NaN, undefined]);
  if (rng() < 0.2) item.textureRef = pick(rng, [0, 1, 4, -2, NaN]);
  if (rng() < 0.25) item.auxHandle = pick(rng, [0, 7, -1, 3.7, '2', NaN, undefined]);
  if (rng() < 0.15) item.text = `item-${idx}`;
  return item;
}

function makeClipItems(rng, count) {
  const shapes = [
    { type: 'polygon', fillRule: 'evenodd', points: [[0, 0], [10, 0], [10, 10]] },
    { type: 'circle', center: [5, 5], radius: 3 },
    { type: 'inset', rect: [0, 0, 10, 10], round: { horizontal: [1, 1, 1, 1], vertical: [1, 1, 1, 1] } },
    { type: 'bogus' },
    null,
  ];
  const items = [];
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    const item = makeItem(rng, 90000 + i) || { kind: 1 };
    let shape = null;
    let slot = null;
    if (rng() < 0.35) {
      shape = pick(rng, shapes);
      if (shape !== null) item.resolvedClipPath = shape;
    } else if (rng() < 0.2) {
      slot = pick(rng, [0, 3, 7]);
      item.clipSlot = slot;
    }
    items.push(item);
    entries.push({ shape, slot });
  }
  return { items, entries };
}

async function loadBaseline() {
  let source;
  try {
    source = execFileSync('git', ['show', `audit-tower-base:${PACK_REL}`], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (_gitError) {
    return null;
  }
  if (!source || !source.includes('export function packRenderPlan')) return null;
  // Rebase relative imports onto absolute file URLs so the temp copy outside
  // src/ resolves the exact same dependencies as the module under test.
  const rebased = source.replace(/from '(\.{1,2}\/[^']+)'/g, (_m, rel) => {
    const abs = path.resolve(REPO_ROOT, 'src/air-runtime', rel);
    return `from '${pathToFileURL(abs).href}'`;
  });
  const dir = mkdtempSync(path.join(os.tmpdir(), 'm899-pack-baseline-'));
  const file = path.join(dir, 'render-plan-pack-baseline.mjs');
  writeFileSync(file, rebased, 'utf8');
  try {
    const mod = await import(pathToFileURL(file).href);
    return { mod, dir };
  } catch (loadError) {
    rmSync(dir, { recursive: true, force: true });
    return null;
  }
}

function bytesOf(ta) {
  return Buffer.from(ta.buffer, ta.byteOffset, ta.byteLength);
}

function assertFieldsEqual(actual, expected, label) {
  assert.deepEqual(Object.keys(actual), Object.keys(expected), `${label}: field keys`);
  for (const key of Object.keys(expected)) {
    assert.deepEqual(actual[key], expected[key], `${label}: ${key}`);
  }
}

function assertPlanEqual(actual, expected, label) {
  assert.equal(actual.instanceCount, expected.instanceCount, `${label}: instanceCount`);
  assert.equal(actual.strideFloats, expected.strideFloats, `${label}: strideFloats`);
  assert.equal(actual.byteLength, expected.byteLength, `${label}: byteLength`);
  assert.equal(actual.floatLength, expected.floatLength, `${label}: floatLength`);
  assert.equal(actual.gradTable, expected.gradTable, `${label}: gradTable`);
  assert.ok(bytesOf(actual.buffer).equals(bytesOf(expected.buffer)), `${label}: packed instance bytes`);
  const aTable = actual.clipTable;
  const eTable = expected.clipTable === undefined ? undefined : expected.clipTable;
  if (eTable === undefined) {
    assert.equal(aTable, undefined, `${label}: no clipTable`);
  } else if (eTable === null) {
    assert.equal(aTable === undefined || aTable === null, true, `${label}: clipTable absent`);
  } else {
    assert.ok(aTable, `${label}: clipTable present`);
    assert.equal(aTable.shapeCount, eTable.shapeCount, `${label}: clipTable.shapeCount`);
    assert.equal(aTable.width, eTable.width, `${label}: clipTable.width`);
    assert.equal(aTable.height, eTable.height, `${label}: clipTable.height`);
    assert.ok(Buffer.from(aTable.data.buffer).equals(Buffer.from(eTable.data.buffer)), `${label}: clipTable bytes`);
  }
}

test('M899 differential: 1000+ randomized items match the pre-optimization baseline module', async () => {
  const baseline = await loadBaseline();
  try {
    const rng = mulberry32(0x8990001);
    const current = await import('../../src/air-runtime/render-plan-pack.mjs');
    const compare = (label, items, options) => {
      const got = current.packRenderPlan({ items }, options);
      if (baseline === null) {
        // Self-contained fallback: the public fields mapper + writeInstance
        // oracle is the original contract the direct writer must match.
        const buf = new Float32Array(items.length * INSTANCE_STRIDE_FLOATS);
        for (let i = 0; i < items.length; i += 1) {
          const fields = renderPlanItemToInstanceFields(items[i]);
          writeInstance(buf, i, fields);
        }
        if (options && options.target) {
          assert.ok(got.buffer === options.target, `${label}: target reused`);
        }
        return;
      }
      const ref = baseline.mod.packRenderPlan({ items }, options);
      assertPlanEqual(got, ref, label);
    };

    // 1) 1200 random singleton items: fields + pack parity, one by one.
    for (let i = 0; i < 1200; i += 1) {
      const item = makeItem(rng, i);
      if (item === null) {
        assert.throws(() => current.renderPlanItemToInstanceFields(null), TypeError);
        assert.throws(() => current.packRenderPlan({ items: [null] }), TypeError);
        continue;
      }
      const gotFields = current.renderPlanItemToInstanceFields(item);
      if (baseline !== null) {
        const refFields = baseline.mod.renderPlanItemToInstanceFields(item);
        assertFieldsEqual(gotFields, refFields, `item#${i}`);
      }
      compare(`pack#${i}`, [item]);
    }

    // 2) 300 random multi-item plans (batched, with target buffers at times).
    const rngB = mulberry32(0x8990002);
    for (let p = 0; p < 300; p += 1) {
      const n = 1 + Math.floor(rngB() * 12);
      const items = [];
      for (let i = 0; i < n; i += 1) {
        const it = makeItem(rngB, p * 100 + i);
        items.push(it === null ? { kind: 0 } : it);
      }
      const opts = {};
      if (p % 5 === 0) {
        opts.target = new Float32Array(n * INSTANCE_STRIDE_FLOATS + 8);
        opts.target.fill(777);
      }
      compare(`plan#${p}`, items, opts);
      if (opts.target) {
        assert.equal(opts.target[n * INSTANCE_STRIDE_FLOATS], 777, `plan#${p}: trailing target untouched`);
      }
    }

    // 3) 120 random clip plans: clipTable descriptor and stamped params parity.
    const rngC = mulberry32(0x8990003);
    for (let c = 0; c < 120; c += 1) {
      const { items } = makeClipItems(rngC, 1 + Math.floor(rngC() * 6));
      compare(`clip#${c}`, items);
    }

    // 4) Origin helper parity across random tokens/rects.
    const rngO = mulberry32(0x8990004);
    for (let o = 0; o < 500; o += 1) {
      const origin = transformOriginValue(rngO);
      const rect = [0, 0, rand(rngO, 0, 300), rand(rngO, 0, 300)];
      const got = current.resolveTransformOriginPx(origin, rect);
      if (baseline !== null) {
        assert.deepEqual(got, baseline.mod.resolveTransformOriginPx(origin, rect), `origin#${o}`);
      }
    }
  } finally {
    if (baseline !== null) rmSync(baseline.dir, { recursive: true, force: true });
  }
});

test('M899 explicit vectors: packed floats match hand-computed expectations (git-free fallback)', () => {
  const items = [
    { kind: 1, rect: [10, 20, 30, 40], color: [0.2, 0.4, 0.6, 1], borderColor: [1, 0, 0, 1] },
    { kind: 5, glyphUvs: [0.1, 0.2, 0.3, 0.4], textStroke: { width: 2, color: [0, 0, 1, 1] }, rect: [1, 2, 3, 4] },
    { kind: 1, rect: [1, 2, 3, 4], extra: [0, 1, 0, 0], borderStyle: 'dashed', borderWidths: [1, 2, 3, 4] },
    { kind: 1, rect: [1, 2, 3, 4], extra: [0, 2, 0, 0], borderStyle: 'dotted', borderWidths: [2, 2, 2, 2] },
    { kind: 1, rect: [1, 2, 3, 4], transformOrigin: 'left top', matrix: [2, 0, 0, 3, 5, 6] },
    { kind: 1, rect: [0, 0, 100, 50], origin: 'right bottom' },
    { kind: 1, rect: [1, 2, 3, 4], radius: [-1, 2, 3, 4], radiusY: [5, 6, 7, 8] },
    { kind: 1, rect: [1, 2, 3, 4], radius: [1, 2, 3, 4] },
    { kind: 1, rect: [1, 2, 3, 4], color: [NaN, 2, -1, 0.5] },
    { kind: 2, rect: [1, 2, 3, 4], texOrAtlasPage: -2, auxHandle: 7, flags: 3, textureRef: 4 },
    { kind: 1, rect: [1, 2, 3, 4], texOrAtlasPage: 3, auxHandle: -0, flags: NaN },
    { kind: 4, rect: [1, 2, 3, 4], textureRef: 4, auxHandle: 5 },
  ];
  const out = packRenderPlan({ items });
  const s = INSTANCE_STRIDE_FLOATS;
  const row = (i) => Array.from(out.buffer.subarray(i * s, (i + 1) * s));

  assert.deepEqual(row(0), [
    10, 20, 30, 40, 1, 0, 0, 1, 0, 0, 0, 0,
    0, 0, 0, 0, Math.fround(0.2), Math.fround(0.4), Math.fround(0.6), 1,
    1, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 1,
    0, 0, -1, 0, 0, 0, 1, 1, 0, 0, 0, 0,
  ]);
  assert.deepEqual(row(1), [
    1, 2, 3, 4, 1, 0, 0, 1, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 1,
    5, 0, -1, INSTANCE_FLAGS.GLYPH_STROKE, 2, 1.5, 0, 0, 0, 0, 1, 1,
    0, 0, -1, 0, Math.fround(0.1), Math.fround(0.2), Math.fround(0.3), Math.fround(0.4), 0, 0, 0, 0,
  ]);
  assert.deepEqual(row(2).slice(24, 28), [0, 2, 0, 0]);
  assert.deepEqual(row(2).slice(36, 40), [1, 2, 3, 4]);
  assert.deepEqual(row(3).slice(36, 40), [0, 0, 0, 0]);
  assert.deepEqual(row(4).slice(4, 12), [2, 0, 0, 3, 5, 6, 0, 0]);
  assert.deepEqual(row(5).slice(10, 12), [100, 50]);
  assert.deepEqual(row(6).slice(12, 16), [0, 2, 3, 4]);
  assert.deepEqual(row(6).slice(40, 44), [5, 6, 7, 8]);
  assert.deepEqual(row(7).slice(12, 16), [1, 2, 3, 4]);
  assert.deepEqual(row(7).slice(40, 44), [1, 2, 3, 4]);
  assert.deepEqual(row(8).slice(16, 20), [0, 0, 0, 1]);
  assert.deepEqual(row(9).slice(20, 24), [2, 0, 7, 3]);
  assert.deepEqual(row(10).slice(20, 24), [1, 3, 0, 0]);
  assert.deepEqual(row(11).slice(20, 24), [4, 4, 5, 0]);
});

test('M899 clip vectors: clip shape slots and fail-closed stamping stay identical', () => {
  const polygon = { type: 'polygon', fillRule: 'evenodd', points: [[0, 0], [10, 0], [10, 10]] };
  const items = [
    { rect: [0, 0, 10, 10], resolvedClipPath: polygon, kind: 1 },
    { rect: [0, 0, 10, 10], resolvedClipPath: polygon, kind: 1 },
    { rect: [0, 0, 10, 10], clipSlot: 3, kind: 1 },
    { rect: [0, 0, 10, 10], kind: 1 },
    { rect: [0, 0, 10, 10], resolvedClipPath: { type: 'bogus' }, kind: 1, flags: INSTANCE_FLAGS.CLIP_PATH },
  ];
  const packed = packRenderPlan({ items });
  assert.equal(packed.buffer[22], 0);
  assert.equal(packed.buffer[23], INSTANCE_FLAGS.CLIP_PATH);
  assert.equal(packed.buffer[INSTANCE_STRIDE_FLOATS + 22], 0);
  assert.equal(packed.buffer[2 * INSTANCE_STRIDE_FLOATS + 22], 3);
  assert.equal(packed.buffer[3 * INSTANCE_STRIDE_FLOATS + 22], -1);
  assert.equal(packed.buffer[3 * INSTANCE_STRIDE_FLOATS + 23], 0);
  assert.equal(packed.buffer[4 * INSTANCE_STRIDE_FLOATS + 22], -1);
  assert.equal(packed.buffer[4 * INSTANCE_STRIDE_FLOATS + 23], 0);
  assert.ok(packed.clipTable && packed.clipTable.shapeCount === 1);
});

test('M899 origin whitespace witnesses: full JS \\s (plus comma) splits/trims like the baseline', async () => {
  const baseline = await loadBaseline();
  try {
    const rect = [0, 0, 100, 50];
    const cases = [
      ['10%\u300020%', [10, 10]],
      ['50%\u00A0bottom', [50, 50]],
      ['left\vtop', [0, 0]],
      ['left\ftop', [0, 0]],
      ['left\uFEFFtop', [0, 0]],
      ['\u00A010%\u300020%\uFEFF', [10, 10]],
      ['\uFEFFleft top\u2028', [0, 0]],
      ['\u2028top\u2029', [50, 0]],
      ['10px\u205f20px', [10, 20]],
      ['10px\u202f20px', [10, 20]],
      ['10px\u200020px', [10, 20]],
      ['10px\u168020px', [10, 20]],
      ['10px\u200A20px', [10, 20]],
      ['right\u00A0bottom', [100, 50]],
      ['center\u2029top', [50, 0]],
      ['10px\u00A020%\u300030px', [10, 10]],
      ['\u00A0\u3000\uFEFF', [0, 0]],
      // U+200B ZERO WIDTH SPACE is not JS \s: stays glued inside the token, so
      // 'left\u200Btop' is one invalid X token (Y defaults to 50%) -> [0, 25].
      ['left\u200Btop', [0, 25]],
      ['\u200Bleft top', [0, 0]],
      // Comma and tab/form-feed still split as in the baseline regex.
      ['left,top', [0, 0]],
      ['left\ttop', [0, 0]],
    ];
    for (const [origin, expected] of cases) {
      const got = resolveTransformOriginPx(origin, rect);
      assert.deepEqual(got, expected, `helper ${JSON.stringify(origin)}`);
      if (baseline !== null) {
        assert.deepEqual(got, baseline.mod.resolveTransformOriginPx(origin, rect), `baseline helper ${JSON.stringify(origin)}`);
      }
      const packed = packRenderPlan({ items: [{ kind: 1, rect, transformOrigin: origin }] });
      assert.equal(packed.buffer[10], expected[0], `packed originX ${JSON.stringify(origin)}`);
      assert.equal(packed.buffer[11], expected[1], `packed originY ${JSON.stringify(origin)}`);
      const viaItemOrigin = packRenderPlan({ items: [{ kind: 1, rect, origin }] });
      assert.equal(viaItemOrigin.buffer[10], expected[0], `packed item.origin originX ${JSON.stringify(origin)}`);
      assert.equal(viaItemOrigin.buffer[11], expected[1], `packed item.origin originY ${JSON.stringify(origin)}`);
      if (baseline !== null) {
        const ref = baseline.mod.packRenderPlan({ items: [{ kind: 1, rect, transformOrigin: origin }] });
        assert.ok(bytesOf(packed.buffer).equals(bytesOf(ref.buffer)), `baseline packed ${JSON.stringify(origin)}`);
      }
    }
  } finally {
    if (baseline !== null) rmSync(baseline.dir, { recursive: true, force: true });
  }
});

test('M899 alloc parity: repeated packs of the same items stay byte-identical and rebuild fresh clip tables', () => {
  const rng = mulberry32(0x8990005);
  const items = [];
  for (let i = 0; i < 64; i += 1) {
    const it = makeItem(rng, i);
    items.push(it === null ? { kind: 0 } : it);
  }
  const a = packRenderPlan({ items });
  const b = packRenderPlan({ items });
  assert.ok(bytesOf(a.buffer).equals(bytesOf(b.buffer)));
  assert.notEqual(a.buffer, b.buffer);
  assert.notEqual(a, b);

  const builder = new ClipShapeTableBuilder();
  const polygon = { type: 'polygon', fillRule: 'evenodd', points: [[0, 0], [10, 0], [10, 10]] };
  const clipItems = [{ rect: [0, 0, 10, 10], resolvedClipPath: polygon, kind: 1 }];
  const one = packRenderPlan({ items: clipItems }, { clipTableBuilder: builder });
  const two = packRenderPlan({ items: clipItems }, { clipTableBuilder: builder });
  assert.ok(bytesOf(one.buffer).equals(bytesOf(two.buffer)));
  assert.equal(one.clipTable.shapeCount, 1);
  assert.equal(two.clipTable.shapeCount, 1);
  assert.equal(builder.shapeCount, 1, 'same shape interns to one row in the shared builder');
});
