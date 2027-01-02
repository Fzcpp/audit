/**
 * M1086 (BATCHNONTEXOPT): non-textured instances (BOX, gradients, border strips,
 * shadow/outline copies) do not sample uTexture in the built-in uber-shader, so
 * computeBatchesInto lets them merge across texture pages and across an open
 * batch's bound texture handle while keeping M1294's hard rule: two textured
 * instances with different texture handles (Object.is unequal) never share a
 * batch, and batch.texture always carries the locked texture handle so the
 * renderer's _resolveBatchTexture binds it and splitMixedPages does not re-split.
 *
 * Compares against the committed pre-M1086 module pinned by the fixed 40-char
 * git commit BASELINE_SHA (never HEAD / branch names). Pure Node, no Chrome/cargo.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentBatch from '../../src/air-render/batch.mjs';
import {
  groupInstances,
  RenderBatcher,
  writeRenderInstance,
  unwrapTextureHandle,
  isTexturedRenderKind,
} from '../../src/air-render/batch.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  RENDER_KIND,
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_ATTRIBS,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createMockGL2 } from './mock-gl.mjs';

const BASELINE_SHA = 'd502aa1cfbf4f3cce89b33993b61824aa411d7f9';
const SOURCE_REL = 'src/air-render/batch.mjs';
const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '..', '..');
const STRIDE = INSTANCE_STRIDE_FLOATS;
const OFF_PARAMS = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;
const OFF_POS = INSTANCE_ATTRIBS.find((a) => a.name === 'aPosSize').offsetFloats;

const priorProvider = getValueCoreAdapterProvider();
const wasmInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')))),
  {},
);
setValueCoreAdapterProvider(createValueCoreAdapter({ exports: wasmInstance.exports, memory: wasmInstance.exports.memory }));

function materializeModule(sourceText, label) {
  const relImports = [
    '../air-contracts/instance-layout.mjs',
    './shaders.mjs',
    '../air-style/value-core-adapter.mjs',
  ];
  let code = sourceText;
  for (const spec of relImports) {
    const targetUrl = pathToFileURL(resolve(REPO_ROOT, 'src/air-render', spec)).href;
    code = code.split(`'${spec}'`).join(`'${targetUrl}'`);
  }
  const tempDir = mkdtempSync(join(tmpdir(), `m1086-${label}-`));
  const filePath = join(tempDir, 'batch-under-test.mjs');
  writeFileSync(filePath, code, 'utf8');
  return { promise: import(pathToFileURL(filePath).href), cleanup: () => rmSync(tempDir, { recursive: true, force: true }) };
}

const baselineRaw = execFileSync('git', ['show', `${BASELINE_SHA}:${SOURCE_REL}`], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
});
assert.match(BASELINE_SHA, /^[0-9a-f]{40}$/, 'baseline ref is a fixed 40-char lowercase hex sha');
assert.ok(baselineRaw.includes('function computeBatchesInto('), 'baseline source contains computeBatchesInto');

const baselineHandle = materializeModule(baselineRaw, 'baseline');
const baselineMod = await baselineHandle.promise;

test.after(() => {
  setValueCoreAdapterProvider(priorProvider);
  baselineHandle.cleanup();
});

const texA = { id: 'atlas-A' };
const texB = { id: 'atlas-B' };
const texC = { id: 'atlas-C' };

function glyph(x, page, extra = {}) {
  return { kind: RENDER_KIND.GLYPH, x, y: 0, w: 12, h: 16, texturePage: page, ...extra };
}

function box(x, page = 0, extra = {}) {
  return { kind: RENDER_KIND.BOX, x, y: 0, w: 40, h: 20, texturePage: page, ...extra };
}

function packReference(specs) {
  const out = new Float32Array(specs.length * STRIDE);
  specs.forEach((spec, i) => writeRenderInstance(out, i, spec));
  return out;
}

function assertContiguousCoverage(batches, totalCount, label = '') {
  let cursor = 0;
  const sequence = [];
  for (const b of batches) {
    assert.equal(b.firstInstance, cursor, `${label}: batch firstInstance contiguous`);
    assert.equal(b.instanceOffset, b.firstInstance, `${label}: instanceOffset matches firstInstance`);
    assert.equal(b.instanceCount, b.count, `${label}: instanceCount matches count`);
    assert.equal(b.byteOffset, cursor * STRIDE * 4, `${label}: byteOffset contiguous`);
    assert.equal(b.byteLength, b.count * STRIDE * 4, `${label}: byteLength matches count`);
    for (let i = 0; i < b.count; i += 1) sequence.push(b.firstInstance + i);
    cursor += b.count;
  }
  assert.equal(cursor, totalCount, `${label}: batches cover all instances exactly once`);
  assert.deepEqual(sequence, Array.from({ length: totalCount }, (_, i) => i), `${label}: draw order 1:1 equals input order`);
}

function unwrapNonNull(value) {
  if (value === undefined || value === null) return null;
  const u = unwrapTextureHandle(value);
  return u !== null && u !== undefined ? u : null;
}

function lookupTexPage(options, page) {
  if (options.textures == null) return null;
  const table = options.textures;
  const raw = typeof table.get === 'function' ? table.get(page) : table[page];
  return unwrapNonNull(raw);
}

function resolveInstanceTexHandle(i, base, data, options, metaList, specs) {
  const metaItem = metaList && metaList[i] && typeof metaList[i] === 'object' ? metaList[i] : null;
  const specItem = specs && specs[i] && typeof specs[i] === 'object' ? specs[i] : null;
  const candidates = metaList && metaList !== specs ? [metaItem, specItem] : [specItem];
  for (const entry of candidates) {
    if (entry && typeof entry === 'object' && entry.texture !== undefined && entry.texture !== null) {
      const h = unwrapNonNull(entry.texture);
      if (h !== null) return h;
    }
  }
  return lookupTexPage(options, data[base + OFF_PARAMS + 1]);
}

function instanceNeedsBinding(i, data, options, metaList, specs) {
  const base = i * STRIDE;
  const kind = Math.round(data[base + OFF_PARAMS]);
  if (isTexturedRenderKind(kind)) return true;
  const metaItem = metaList && metaList[i] && typeof metaList[i] === 'object' ? metaList[i] : null;
  const specItem = specs && specs[i] && typeof specs[i] === 'object' ? specs[i] : null;
  const entries = metaList && metaList !== specs ? [metaItem, specItem] : [specItem];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.texture !== undefined && entry.texture !== null && unwrapNonNull(entry.texture) !== null) return true;
    if (entry.textureKey !== undefined && entry.textureKey !== null) return true;
  }
  return false;
}

function assertBatchTextureSafety(result, data, options = {}, meta, label = '', specs) {
  const batches = result.batches;
  const metaList = meta !== undefined ? meta : options.meta;
  assert.equal(result.drawCalls, batches.length, `${label}: drawCalls equals batch count`);
  assertContiguousCoverage(batches, result.count, label);
  for (const b of batches) {
    const bindingInstances = [];
    for (let i = b.firstInstance; i < b.firstInstance + b.count; i += 1) {
      const base = i * STRIDE;
      const kind = Math.round(data[base + OFF_PARAMS]);
      if (!instanceNeedsBinding(i, data, options, metaList, specs)) continue;
      const h = resolveInstanceTexHandle(i, base, data, options, metaList, specs);
      bindingInstances.push({ i, kind, page: data[base + OFF_PARAMS + 1], handle: h });
    }
    for (const entry of bindingInstances) {
      if (entry.handle !== null) {
        assert.ok(
          Object.is(b.texture, entry.handle),
          `${label}: handled instance ${entry.i} sits in a batch whose b.texture Object.is its handle`,
        );
      } else {
        assert.equal(
          b.texture,
          null,
          `${label}: unresolved-handle texture instance ${entry.i} must NOT land in a batch with non-null b.texture`,
        );
      }
      if (b.texture !== null) {
        // If renderer resolves by b.texture (non-null), it binds b.texture; also
        // verify the batch's page declaration cannot silently select a foreign
        // non-null page handle for an unresolved instance.
        assert.ok(entry.handle !== null && Object.is(entry.handle, b.texture), `${label}: non-null b.texture only on handled instances`);
      } else if (b.texturePage !== undefined && b.texturePage >= 0 && entry.handle === null) {
        // b.texturePage is >= 0 only when the unresolved texture instances in this
        // batch share that page; lookup on that page must not resolve a non-null handle.
        assert.equal(
          lookupTexPage(options, b.texturePage),
          null,
          `${label}: b.texturePage ${b.texturePage} resolves to null handle for unresolved instance ${entry.i}`,
        );
        assert.equal(entry.page, b.texturePage, `${label}: unresolved instance shares b.texturePage when b.texturePage >= 0`);
      }
    }
    for (let a = 0; a < bindingInstances.length; a += 1) {
      for (let c = a + 1; c < bindingInstances.length; c += 1) {
        const ha = bindingInstances[a].handle;
        const hc = bindingInstances[c].handle;
        if (ha !== null && hc !== null) {
          assert.ok(Object.is(ha, hc), `${label}: two textured instances in one batch share Object.is texture handle`);
        } else {
          assert.ok(ha === null && hc === null, `${label}: handled and unresolved-handle texture instances never share a batch`);
        }
      }
    }
  }
}

function batchShape(batches) {
  return batches.map((b) => ({
    firstInstance: b.firstInstance,
    count: b.count,
    kind: b.kind,
    texturePage: b.texturePage,
    program: b.program,
    texture: b.texture,
    gradTable: b.gradTable,
    scissor: b.scissor,
    hasGradient: b.hasGradient,
    hasClipPath: b.hasClipPath,
  }));
}

test('a) textureA -> other-page BOX -> same textureA merges into 1 batch with handle A (baseline 3 batches, specs and texPage bytes untouched)', () => {
  const specs = [
    glyph(0, 1, { texture: texA }),
    box(20, 0),
    glyph(80, 0, { texture: texA }),
  ];
  const specRefs = specs.slice();
  const snapshots = specs.map((s) => ({ ...s }));
  const baseline = baselineMod.groupInstances(specs, specs.length, {});
  assert.equal(baseline.drawCalls, 3, 'baseline splits textureA -> BOX(page0) -> textureA into 3 batches');
  assert.deepEqual(baseline.batches.map((b) => b.count), [1, 1, 1]);

  const current = groupInstances(specs, specs.length, {});
  assert.equal(current.drawCalls, 1, 'candidate merges into one batch');
  assert.equal(current.batches.length, 1);
  assert.equal(current.batches[0].texture, texA, 'merged batch binds locked handle A');
  assert.equal(current.batches[0].textureKey, texA);
  assert.equal(current.batches[0].count, 3);
  assert.equal(current.batches[0].firstInstance, 0);
  assertContiguousCoverage(current.batches, current.count, 'a');
  assertBatchTextureSafety(current, current.instances, {}, undefined, 'a', specs);

  for (let i = 0; i < specs.length; i += 1) {
    assert.ok(Object.is(specs[i], specRefs[i]), `spec reference ${i} unchanged`);
    assert.deepEqual(specs[i], snapshots[i], `spec object ${i} fields not mutated`);
  }
  assert.deepEqual(Array.from(current.instances), Array.from(baseline.instances), 'packed per-instance bytes (incl. texPage) identical to baseline');
  const perInstancePages = Array.from({ length: 3 }, (_, i) => current.instances[i * STRIDE + OFF_PARAMS + 1]);
  assert.deepEqual(perInstancePages, [1, 0, 0], 'glyph keeps its own texPage, BOX keeps texPage 0 (never rewritten to batch page)');
  assert.equal(current.batches[0].texturePage, -1, 'batch reports mixed texturePage via -1');

  // Also through RenderBatcher (shared computeBatchesInto path) and pre-packed TypedArray input.
  const rb = new RenderBatcher().batch(specs);
  assert.equal(rb.drawCalls, 1);
  assert.equal(rb.batches[0].texture, texA);

  const packed = packReference(specs);
  const packedBefore = packed.slice();
  const prepackedResult = groupInstances(packed, 3, {
    meta: [{ texture: texA }, undefined, { texture: texA }],
  });
  assert.equal(prepackedResult.drawCalls, 1, 'pre-packed TypedArray rows merge too');
  assert.equal(prepackedResult.batches[0].texture, texA);
  assert.deepEqual(prepackedResult.instances, packedBefore, 'pre-packed TypedArray bytes unchanged');
  assert.deepEqual(Array.from(packed), Array.from(packedBefore), 'caller TypedArray not mutated');
});

test('a2) cross-page BOX merges into page1 glyph + page0 glyph runs of the same handle, and adopts handle when non-textured leads', () => {
  // Non-textured leads: BOX(page2) -> glyph(page0, texA) -> BOX(page3) -> glyph(page0, texA).
  const leading = groupInstances([box(0, 2), glyph(50, 0, { texture: texA }), box(90, 3), glyph(150, 0, { texture: texA })]);
  assert.equal(leading.drawCalls, 1, 'non-textured run adopts first textured handle and keeps merging');
  assert.equal(leading.batches[0].texture, texA, 'adopted handle written to batch.texture');
  assert.equal(leading.batches[0].textureKey, texA, 'textureKey follows adopted handle');
  const leadingMeta = [undefined, { texture: texA }, undefined, { texture: texA }];
  assertBatchTextureSafety(leading, leading.instances, {}, leadingMeta, 'a2 leading');

  // With a textures table, a BOX's page-table lookup must not overwrite the open batch handle.
  const viaTableSpecs = [glyph(0, 2), box(30, 0), glyph(70, 2)];
  const viaTable = groupInstances(
    viaTableSpecs,
    undefined,
    { textures: { 2: texC, 0: texA } },
  );
  assert.equal(viaTable.drawCalls, 1, 'BOX page-table handle does not break page-2 glyph run');
  assert.equal(viaTable.batches[0].texture, texC, 'batch stays bound to texC (the textured glyph handle), not BOX page-0 handle texA');
  assertBatchTextureSafety(viaTable, viaTable.instances, { textures: { 2: texC, 0: texA } }, undefined, 'a2 table', viaTableSpecs);
});

test('b) textureA -> BOX -> textureB splits into 2 batches and never mixes handles A and B (incl. foreign-program backdrop safety)', () => {
  const specs = [
    glyph(0, 0, { texture: texA }),
    box(20, 0),
    glyph(70, 1, { texture: texB }),
    box(110, 1),
    glyph(160, 1, { texture: texB }),
  ];
  const result = groupInstances(specs);
  assert.equal(result.drawCalls, 2, 'texture switch splits after absorbing trailing BOX of run A into run A');
  assert.deepEqual(result.batches.map((b) => [b.count, b.texture]), [[2, texA], [3, texB]]);
  assertContiguousCoverage(result.batches, result.count, 'b');
  assertBatchTextureSafety(result, result.instances, {}, undefined, 'b', specs);

  // Explicit non-null texture on a non-textured BOX is still a binding constraint.
  const constrainedSpecs = [
    glyph(0, 0, { texture: texA }),
    box(20, 0, { texture: texB }),
  ];
  const constrainedBox = groupInstances(constrainedSpecs);
  assert.equal(constrainedBox.drawCalls, 2, 'BOX with explicit non-null texture keeps its own binding constraint');
  assertBatchTextureSafety(constrainedBox, constrainedBox.instances, {}, undefined, 'b constrained', constrainedSpecs);

  // Pure non-textured BOX batches spanning pages have texturePage -1 and no textured pages in renderer scan.
  const pureNonTex = groupInstances([box(0, 1), box(20, 2), box(40, 3)], undefined, { textures: { 1: texA, 2: texB, 3: texC } });
  assert.equal(pureNonTex.drawCalls, 1);
  assert.equal(pureNonTex.batches[0].texturePage, -1);
});

test('c) all non-textured instances on different texPages merge into 1 batch with byte-identical instance fields', () => {
  const specs = [
    box(0, 3),
    { kind: RENDER_KIND.LINEAR_GRAD, x: 30, y: 0, w: 40, h: 20, angle: 45, texturePage: 1 },
    box(80, 0),
    box(120, 7, { radius: 6 }),
  ];
  const baseline = baselineMod.groupInstances(specs, specs.length, { textures: [texA, texB, texC] });
  assert.ok(baseline.drawCalls > 1, 'baseline splits non-textured instances across texture pages');
  const current = groupInstances(specs, specs.length, { textures: [texA, texB, texC] });
  assert.equal(current.drawCalls, 1, 'all non-textured instances merge into one batch');
  assert.equal(current.batches[0].count, specs.length);
  assert.deepEqual(Array.from(current.instances), Array.from(baseline.instances), 'per-instance bytes match baseline exactly');
  for (let i = 0; i < specs.length; i += 1) {
    assert.equal(current.instances[i * STRIDE + OFF_PARAMS + 1], specs[i].texturePage, `instance ${i} retains original texPage`);
  }
});

test('d) program, scissor and gradTable differences still force batch splits for non-textured and textured instances alike', () => {
  const pA = { id: 'prog-A' };
  const pB = { id: 'prog-B' };
  const gA = { id: 'grad-A' };
  const gB = { id: 'grad-B' };
  const scA = [0, 0, 100, 100];
  const scB = [0, 0, 50, 50];

  // program switch
  const progSplit = groupInstances([box(0, 1), box(20, 2)], undefined, { meta: [{ program: pA }, { program: pB }] });
  assert.equal(progSplit.drawCalls, 2, 'different program splits even across non-textured instances');

  // scissor switch (value equality merges, value difference splits)
  const scissorMerge = groupInstances([box(0, 1), box(20, 2)], undefined, { meta: [{ scissor: scA }, { scissor: [0, 0, 100, 100] }] });
  assert.equal(scissorMerge.drawCalls, 1, 'equal-value scissor arrays still merge across pages');
  const scissorSplit = groupInstances([box(0, 1), box(20, 2)], undefined, { meta: [{ scissor: scA }, { scissor: scB }] });
  assert.equal(scissorSplit.drawCalls, 2, 'different scissor splits even across non-textured instances');

  // gradTable switch on non-textured gradients
  const gradSplit = groupInstances([
    { kind: RENDER_KIND.LINEAR_GRAD, x: 0, y: 0, w: 20, h: 10, texturePage: 0 },
    { kind: RENDER_KIND.LINEAR_GRAD, x: 30, y: 0, w: 20, h: 10, texturePage: 2 },
  ], undefined, { meta: [{ gradTable: gA }, { gradTable: gB }] });
  assert.equal(gradSplit.drawCalls, 2, 'different gradTable splits non-textured gradients across pages');
  const gradMerge = groupInstances([
    { kind: RENDER_KIND.LINEAR_GRAD, x: 0, y: 0, w: 20, h: 10, texturePage: 0 },
    { kind: RENDER_KIND.LINEAR_GRAD, x: 30, y: 0, w: 20, h: 10, texturePage: 2 },
  ], undefined, { meta: [{ gradTable: gA }, { gradTable: gA }] });
  assert.equal(gradMerge.drawCalls, 1, 'same gradTable merges non-textured gradients across pages');
  assert.equal(gradMerge.batches[0].gradTable, gA);

  // Non-textured instance cannot bridge into a textured batch with a different program/scissor/gradKey.
  const crossKindGuard = groupInstances([
    box(0, 0),
    glyph(30, 1, { texture: texA, program: pA }),
  ], undefined, { meta: [{ program: pB }, { program: pA }] });
  assert.equal(crossKindGuard.drawCalls, 2, 'program mismatch between BOX and glyph still splits');
});

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('e) 500 randomized mixed kind/texPage/program/scissor sequences preserve M1294 handle safety, 1:1 order, and exact baseline bytes', () => {
  const rand = mulberry32(0x1086c0de);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const kinds = [
    RENDER_KIND.BOX, RENDER_KIND.BOX, RENDER_KIND.LINEAR_GRAD, RENDER_KIND.RADIAL_GRAD,
    RENDER_KIND.TEXTURE_QUAD, RENDER_KIND.GLYPH, RENDER_KIND.ART_TEXT_QUAD, RENDER_KIND.SVG_QUAD, RENDER_KIND.LAYER_QUAD,
    RENDER_KIND.BACKDROP_BLUR,
  ];
  const handles = [texA, texB, texC];
  const pages = [0, 1, 2, 3];
  const programs = [null, { id: 'p0' }, { id: 'p1' }];
  const scissors = [null, [0, 0, 200, 200], [5, 5, 60, 60]];
  const gradTables = [undefined, { id: 'g0' }, { id: 'g1' }];

  for (let trial = 0; trial < 500; trial += 1) {
    const n = 1 + Math.floor(rand() * 36);
    // Deliberately vary sparse/missing-page texture tables: full table, only
    // page 0 present, pages 0 and 2 present, or no table at all. texturePage
    // spans 0..3, so pages 1..3 frequently resolve to texHandle === null.
    const tableMode = trial % 4;
    const textures = tableMode === 0
      ? [texA, texB, texC, texA]
      : (tableMode === 1 ? { 0: texA } : (tableMode === 2 ? { 0: texA, 2: texB } : undefined));
    const specs = [];
    const meta = [];
    for (let i = 0; i < n; i += 1) {
      const kind = pick(kinds);
      const page = pick(pages);
      const spec = {
        kind,
        x: i * 10,
        y: (trial % 7) * 3,
        w: 8 + (i % 5),
        h: 10 + (i % 4),
        texturePage: page,
      };
      const m = {};
      if (rand() < 0.35) {
        const h = pick(handles);
        if (rand() < 0.5) spec.texture = h;
        else m.texture = h;
      }
      if (rand() < 0.15) m.textureKey = pick(['k0', 'k1']);
      if (rand() < 0.2) m.program = pick(programs);
      if (rand() < 0.3) m.scissor = pick(scissors);
      if (kind === RENDER_KIND.LINEAR_GRAD || kind === RENDER_KIND.RADIAL_GRAD) {
        spec.stops = [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]];
        if (rand() < 0.4) m.gradTable = pick(gradTables);
      }
      specs.push(spec);
      meta.push(m);
    }

    // groupInstances reads overrides from options.meta[i] when meta is passed,
    // falling back to the spec object itself when options.meta[i] is undefined.
    const passMeta = trial % 2 === 0;
    if (passMeta) {
      for (let i = 0; i < n; i += 1) {
        const s = specs[i];
        if (s.texture !== undefined) { meta[i].texture = s.texture; delete s.texture; }
      }
    } else {
      for (let i = 0; i < n; i += 1) {
        const m = meta[i];
        if (m.program !== undefined) specs[i].program = m.program;
        if (m.scissor !== undefined) specs[i].scissor = m.scissor;
        if (m.gradTable !== undefined) specs[i].gradTable = m.gradTable;
        if (m.texture !== undefined) specs[i].texture = m.texture;
        if (m.textureKey !== undefined) specs[i].textureKey = m.textureKey;
      }
    }
    const opts = passMeta ? { textures, meta } : { textures };
    // Mirror groupInstances' meta assignment (inherited = callerMeta[i] when object,
    // else the spec item itself) so the checker inspects the exact same meta as computeBatchesInto.
    const effectiveMeta = passMeta
      ? meta.map((m, i) => (m && typeof m === 'object' ? m : specs[i]))
      : specs;
    const current = groupInstances(specs, specs.length, opts);
    assertBatchTextureSafety(current, current.instances, opts, effectiveMeta, `trial ${trial}`);

    // Per-instance bytes and sequence identity match the baseline exactly (only grouping changes).
    const baseline = baselineMod.groupInstances(specs, specs.length, { ...opts });
    assert.deepEqual(Array.from(current.instances), Array.from(baseline.instances), `trial ${trial}: instance bytes match baseline`);
    assert.equal(current.instanceCount, baseline.instanceCount, `trial ${trial}: instanceCount matches baseline`);

    // Real renderer drawPlan missing-texture parity: in 'throw' policy the
    // candidate must throw (or not throw) with the exact same error code and
    // page as the baseline; in 'skip' policy missingTextures must match baseline
    // (no missing page swallowed, none spuriously reported).
    const runDrawParity = (built, policy) => {
      const gl = createMockGL2();
      const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1, missingTexturePolicy: policy });
      r.beginFrame();
      let error = null;
      let missingTextures = null;
      try {
        const s = r.drawPlan({
          instances: built.instances,
          count: built.count,
          textures,
          batchesInfo: built.batches,
        });
        missingTextures = s.missingTextures;
      } catch (err) {
        error = { code: err && err.code, page: err && err.page };
      }
      r.endFrame();
      r.dispose();
      return { error, missingTextures };
    };
    const throwCur = runDrawParity(current, 'throw');
    const throwBase = runDrawParity(baseline, 'throw');
    assert.deepEqual(throwCur.error, throwBase.error, `trial ${trial}: drawPlan throw error code/page matches baseline`);
    if (trial % 10 === 0) {
      const skipCur = runDrawParity(current, 'skip');
      const skipBase = runDrawParity(baseline, 'skip');
      assert.equal(skipCur.missingTextures, skipBase.missingTextures, `trial ${trial}: drawPlan skip missingTextures matches baseline`);
    }

    // Also verify pre-packed TypedArray rows with explicit meta and shared batch pool reuse.
    const raw = packReference(specs);
    const pool = [];
    const preMeta = passMeta ? meta : specs;
    const g1 = groupInstances(raw, n, { textures, meta: preMeta, batchPool: pool });
    assertBatchTextureSafety(g1, g1.instances, { textures }, preMeta, `trial ${trial} prepacked#1`);
    const g2 = groupInstances(raw, n, { textures, meta: preMeta, batchPool: pool });
    assertBatchTextureSafety(g2, g2.instances, { textures }, preMeta, `trial ${trial} prepacked#2 (pool reuse)`);
    assert.deepEqual(batchShape(g2.batches), batchShape(g1.batches), `trial ${trial}: pooled batch objects carry no stale state`);
  }
});

test('f) renderer drawPlan consumes mixed batches natively: b.texture selects handle and splitMixedPages does not re-split', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 320, height: 240, dpr: 1 });
  try {
    const tex0 = gl.createTexture();
    const tex1 = gl.createTexture();
    // Shared handle across pages via explicit texture, BOX on page 0 in between:
    const mixed = groupInstances([
      glyph(0, 1, { texture: tex1 }),
      box(20, 0),
      glyph(60, 1, { texture: tex1 }),
    ], undefined, { textures: [tex0, tex1] });
    assert.equal(mixed.drawCalls, 1);
    r.beginFrame();
    const s1 = r.drawPlan({
      instances: mixed.instances,
      count: mixed.count,
      textures: [tex0, tex1],
      batchesInfo: mixed.batches,
    });
    r.endFrame();
    assert.equal(s1.drawCalls, 1, 'renderer draws merged batch in one call');
    assert.equal(s1.splitBatches, 0, 'renderer does not split merged mixed-page batch');
    const binds = gl.callsOf('bindTexture').filter(([t]) => t === gl.TEXTURE_2D).map(([, h]) => h);
    assert.ok(binds.includes(tex1), 'renderer binds b.texture handle tex1');

    // Pure non-textured batch with mixed pages and b.texture === null also stays 1 draw.
    const pureBoxes = groupInstances([box(0, 0), box(30, 1), box(60, 2)], undefined, { textures: [tex0, tex1] });
    assert.equal(pureBoxes.drawCalls, 1);
    gl.clearCallLog();
    r.beginFrame();
    const s2 = r.drawPlan({
      instances: pureBoxes.instances,
      count: pureBoxes.count,
      textures: [tex0, tex1],
      batchesInfo: pureBoxes.batches,
    });
    r.endFrame();
    assert.equal(s2.drawCalls, 1, 'pure non-textured mixed-page batch draws once');
    assert.equal(s2.splitBatches, 0, 'pure non-textured batch never triggers mixedPages split');
  } finally {
    r.dispose();
  }
});

test('g) unresolved texture pages keep baseline fail-closed behavior in drawPlan under throw and skip policies', () => {
  const gl0 = createMockGL2();
  const tex0 = gl0.createTexture();
  const tex1 = gl0.createTexture();
  const cases = [
    {
      name: 'BOX(page0 in table) -> GLYPH(page1 missing)',
      specs: [
        { kind: RENDER_KIND.BOX, x: 0, y: 0, w: 40, h: 20, texturePage: 0 },
        { kind: RENDER_KIND.GLYPH, x: 50, y: 0, w: 12, h: 16, texturePage: 1 },
      ],
      textures: [tex0],
      pageMap: { 0: tex0 },
    },
    {
      name: 'GLYPH(page1 missing) -> BOX -> GLYPH(page1 missing)',
      specs: [
        { kind: RENDER_KIND.GLYPH, x: 0, y: 0, w: 12, h: 16, texturePage: 1 },
        { kind: RENDER_KIND.BOX, x: 20, y: 0, w: 40, h: 20, texturePage: 0 },
        { kind: RENDER_KIND.GLYPH, x: 70, y: 0, w: 12, h: 16, texturePage: 1 },
      ],
      textures: [tex0],
      pageMap: { 0: tex0 },
    },
    {
      name: 'GLYPH(page1 missing) -> BOX -> GLYPH(page0 handled)',
      specs: [
        { kind: RENDER_KIND.GLYPH, x: 0, y: 0, w: 12, h: 16, texturePage: 1 },
        { kind: RENDER_KIND.BOX, x: 20, y: 0, w: 40, h: 20, texturePage: 1 },
        { kind: RENDER_KIND.GLYPH, x: 70, y: 0, w: 12, h: 16, texturePage: 0 },
      ],
      textures: [tex0],
      pageMap: { 0: tex0 },
    },
    {
      name: 'BOX(page0) -> GLYPH(page1 missing) -> BOX(page2 missing) -> GLYPH(page1 missing)',
      specs: [
        { kind: RENDER_KIND.BOX, x: 0, y: 0, w: 40, h: 20, texturePage: 0 },
        { kind: RENDER_KIND.GLYPH, x: 50, y: 0, w: 12, h: 16, texturePage: 1 },
        { kind: RENDER_KIND.BOX, x: 90, y: 0, w: 40, h: 20, texturePage: 2 },
        { kind: RENDER_KIND.GLYPH, x: 140, y: 0, w: 12, h: 16, texturePage: 1 },
      ],
      textures: [tex0, null, null, tex1],
      pageMap: { 0: tex0, 3: tex1 },
    },
  ];

  for (const scenario of cases) {
    for (const policy of ['throw', 'skip']) {
      for (const useBatchesInfo of [true, false]) {
        const runWith = (mod, groupOpts) => {
          const built = mod.groupInstances(scenario.specs, scenario.specs.length, groupOpts);
          const gl = createMockGL2();
          const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1, missingTexturePolicy: policy });
          r.beginFrame();
          gl.clearCallLog();
          let stats = null;
          let error = null;
          const plan = {
            instances: built.instances,
            count: built.count,
            textures: scenario.textures,
          };
          if (useBatchesInfo) plan.batchesInfo = built.batches;
          try {
            stats = r.drawPlan(plan);
          } catch (err) {
            error = { code: err && err.code, page: err && err.page };
          }
          r.endFrame();
          r.dispose();
          const draws = gl.callsOf('drawArraysInstanced').map((d) => d[3]);
          return {
            error,
            draws,
            summary: stats ? {
              drawCalls: stats.drawCalls,
              instanceCount: stats.instanceCount,
              skippedInstances: stats.skippedInstances,
              skippedBatches: stats.skippedBatches,
              missingTextures: stats.missingTextures,
              splitBatches: stats.splitBatches,
            } : null,
            batches: built.batches.map((b) => ({
              firstInstance: b.firstInstance,
              count: b.count,
              texture: b.texture,
              textureKey: b.textureKey,
              texturePage: b.texturePage,
            })),
          };
        };

        const groupOpts = { textures: scenario.pageMap };
        const want = runWith(baselineMod, groupOpts);
        const got = runWith(currentBatch, groupOpts);
        assert.deepEqual(
          got,
          want,
          `${scenario.name} [policy=${policy}, explicitBatches=${useBatchesInfo}] matches fixed-sha baseline drawPlan result`,
        );
        if (scenario.name.startsWith('BOX(page0 in table)')) {
          const checked = groupInstances(scenario.specs, scenario.specs.length, groupOpts);
          assertBatchTextureSafety(checked, checked.instances, groupOpts, undefined, 'g minimal', scenario.specs);
          if (policy === 'throw') {
            assert.deepEqual(got.error, { code: 'ERR_AIR_RENDER_TEXTURE_MISSING', page: 1 }, `${scenario.name} throw policy fails closed on page 1`);
          } else {
            assert.equal(got.summary.missingTextures, 1, `${scenario.name} skip counts missing page texture`);
            assert.equal(got.summary.skippedBatches, 1, `${scenario.name} skip skips the missing batch`);
          }
        }
      }
    }
  }
});

test('mutation negative: breaking the handle-identity check merges different texture handles and turns safety assertions red', async () => {
  const currentSource = readFileSync(join(REPO_ROOT, SOURCE_REL), 'utf8');
  const needle = 'Object.is(open._texInstanceHandle, currentTexHandle)\n          && Object.is(open.textureKey, textureKey)';
  assert.ok(currentSource.includes(needle), 'mutation target guard exists verbatim in batch.mjs');
  const mutatedSource = currentSource.replace(needle, 'true');
  assert.notEqual(mutatedSource, currentSource, 'mutation actually changes source');
  const handle = materializeModule(mutatedSource, 'mutant');
  try {
    const mutantMod = await handle.promise;
    const specs = [
      glyph(0, 0, { texture: texA }),
      glyph(40, 1, { texture: texB }),
    ];
    const opts = {};
    const mutantResult = mutantMod.groupInstances(specs, specs.length, opts);
    assert.equal(mutantResult.drawCalls, 1, 'mutant really violates M1294 by merging texA and texB into one batch');

    const goodResult = groupInstances(specs, specs.length, opts);
    assert.equal(goodResult.drawCalls, 2, 'unmutated module still flushes on texture switch');
    assertBatchTextureSafety(goodResult, goodResult.instances, opts, undefined, 'unmutated', specs);
    assert.throws(
      () => assertBatchTextureSafety(mutantResult, mutantResult.instances, opts, undefined, 'mutant', specs),
      (err) => err instanceof assert.AssertionError,
      'handle-safety invariant assertion turns red on the mutated merge rule',
    );
  } finally {
    handle.cleanup();
  }
});
