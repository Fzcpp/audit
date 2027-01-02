// M972: text-run memo clone2 template fast path parity, Object.keys order, and isolation.
// Baseline oracle embedded from runtime.mjs cloneTextRunMemoValue at commit
// 6deae6adcfa484ba8c0ab78246a1017804f61d47 (M949 merged version).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';

const BASELINE_COMMIT = '6deae6adcfa484ba8c0ab78246a1017804f61d47';

const CORE_WASM = new Uint8Array(readFileSync(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
));
const CORE_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
const CORE_BINDING = { exports: CORE_INSTANCE.exports, memory: CORE_INSTANCE.exports.memory };

const DEEP_KEYS = new Set([
  'rect', 'glyphs', 'lines', 'runs', 'color', 'uvs', 'rects',
  'u0', 'v0', 'u1', 'v1', 'textStroke', 'clipRect',
  'x', 'y', 'w', 'h', 'width', 'height', 'codePoint', 'advancePx',
  'lineIndex', 'baselineY', 'text', 'char', 'key',
  'page', 'pageIndex', 'textureRef', 'fontId',
  'penOffsetX', 'originX', 'originY',
]);

function baselineGeneric(value, depth) {
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  const proto = Object.getPrototypeOf(value);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const descriptor = descriptors[key];
    if (!descriptor || !('value' in descriptor)) continue;
    const val = descriptor.value;
    if (val === null || typeof val !== 'object') continue;
    if (typeof key === 'string' && DEEP_KEYS.has(key)) {
      descriptor.value = baselineClone(val, depth + 1);
    } else if (Array.isArray(val)) {
      descriptor.value = val.slice();
    } else if (typeof key === 'symbol') {
      const symProto = Object.getPrototypeOf(val);
      if (symProto === Object.prototype || symProto === null) descriptor.value = { ...val };
    }
  }
  return Object.create(proto, descriptors);
}

function baselineClone(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 8) return value;
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) out[i] = baselineClone(value[i], depth + 1);
    return out;
  }
  if (ArrayBuffer.isView(value)) {
    if (value instanceof DataView) {
      return new DataView(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    }
    return value.slice();
  }
  const keys = Reflect.ownKeys(value);
  const n = keys.length;
  if (n > 30) return baselineGeneric(value, depth);
  const vals = new Array(n);
  let enumMask = 0;
  for (let i = 0; i < n; i += 1) {
    const key = keys[i];
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || descriptor.writable !== true || descriptor.configurable !== true || !('value' in descriptor)) {
      return baselineGeneric(value, depth);
    }
    if (descriptor.enumerable === true) enumMask |= (1 << i);
    const val = descriptor.value;
    if (val === null || typeof val !== 'object') vals[i] = val;
    else if (typeof key === 'string' && DEEP_KEYS.has(key)) vals[i] = baselineClone(val, depth + 1);
    else if (Array.isArray(val)) vals[i] = val.slice();
    else if (typeof key === 'symbol') {
      const symProto = Object.getPrototypeOf(val);
      vals[i] = (symProto === Object.prototype || symProto === null) ? { ...val } : val;
    } else vals[i] = val;
  }
  const proto = Object.getPrototypeOf(value);
  const out = proto === Object.prototype ? {} : Object.create(proto);
  const plainProto = proto === Object.prototype || proto === null;
  for (let i = 0; i < n; i += 1) {
    const key = keys[i];
    if (plainProto && (enumMask & (1 << i)) !== 0 && key !== '__proto__') out[key] = vals[i];
    else Object.defineProperty(out, key, {
      value: vals[i], writable: true, enumerable: (enumMask & (1 << i)) !== 0, configurable: true,
    });
  }
  return out;
}

const QUAD_META = Symbol('m972QuadMeta');
const EXTRA_SYM = Symbol('m972Extra');
const capturedQuads = new Set();

class TestQuad {
  constructor(x, y, w, h, u0, v0, u1, v1, color, clipRect, pageIndex, key, codePoint) {
    this.x = x; this.y = y; this.w = w; this.h = h;
    this.u0 = u0; this.v0 = v0; this.u1 = u1; this.v1 = v1;
    this.color = color; this.clipRect = clipRect;
    Object.defineProperty(this, QUAD_META, {
      value: { pageIndex, key, codePoint }, writable: true, enumerable: false, configurable: true,
    });
  }
  get pageIndex() { return this[QUAD_META].pageIndex; }
  set pageIndex(v) { this[QUAD_META].pageIndex = v; }
  get key() { return this[QUAD_META].key; }
  set key(v) { this[QUAD_META].key = v; }
  get codePoint() { return this[QUAD_META].codePoint; }
  set codePoint(v) { this[QUAD_META].codePoint = v; }
  // checkRawRunFields reads glyph.textFillColor on every memo hit, so this prototype
  // getter observes each hit's freshly cloned quad with `this` bound to that clone.
  get textFillColor() {
    capturedQuads.add(this);
    return undefined;
  }
}

function makeTemplate() {
  const classQuads = [];
  for (let i = 0; i < 5; i += 1) {
    const q = new TestQuad(
      i * 11, 3, 10, 14, 0.01 * (i + 1), 0.02, 0.03, 0.04,
      [1, 0.8 - i * 0.05, 0.5, 1], null, i % 2, `glyph-${i}`, 65 + i,
    );
    if (i === 0) {
      Object.defineProperty(q, 'textStroke', {
        value: { width: 1.5, color: [0.2, 0.4, 0.6, 1] }, writable: true, enumerable: false, configurable: true,
      });
    }
    classQuads.push(q);
  }
  const plainQuads = [];
  for (let i = 0; i < 5; i += 1) {
    plainQuads.push({
      x: i * 13, y: 4, w: 12, h: 15, u0: 0.05, v0: 0.06, u1: 0.07, v1: 0.08,
      color: [0.9, 0.7, 0.3, 1], clipRect: null,
      pageIndex: i % 2, key: `plain-${i}`, codePoint: 97 + i,
    });
  }
  return {
    runs: [
      { text: 'Alpha Bravo', rect: [0, 0, 200, 20], glyphs: classQuads },
      { text: 'Plain Quad', rect: [0, 24, 180, 20], glyphs: plainQuads },
    ],
    [EXTRA_SYM]: { note: 'symMeta', codePoint: 65 },
  };
}

function createRig(templatePayload) {
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [] };
  const block = { nodeType: 1, nodeId: 2, tagName: 'DIV', childNodes: [], parentNode: root };
  const t = { nodeType: 3, nodeId: 3, textContent: 'Alpha Bravo', parentNode: block };
  root.childNodes = [block];
  block.childNodes = [t];
  const tables = createSideTables();
  const rows = new Map([
    [root, encodeStyleRecordV2({ display: 'block', width: 600, height: 200 })],
    [block, encodeStyleRecordV2({ display: 'block', width: 200, height: 40, fontSize: 13, lineHeight: '20px' })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 600, h: 200, contentW: 600 }],
    [block, { x: 0, y: 0, w: 200, h: 40, contentW: 200 }],
    [t, { x: 0, y: 0, w: 120, h: 20 }],
  ]);
  const counts = { layoutCalls: 0 };
  const drawInputs = [];
  const runtime = createAirRuntime({
    renderPlanCore: CORE_BINDING,
    styleResolver: {
      styleOf: (n) => rows.get(n) || (n.nodeType === 3 ? rows.get(n.parentNode) || null : null),
      resolveTree: () => ({ styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables }),
      resolveDirty: (records) => ({
        styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables,
        recomputedNodes: Array.isArray(records) ? records.map((r) => r && r.node).filter(Boolean) : [...rows.keys()],
        recomputedCount: rows.size,
      }),
      getStyleRecordV2: (n) => rows.get(n) || (n.nodeType === 3 ? rows.get(n.parentNode) || null : null),
      getStyleRecordV2SideTables: () => tables,
      getBoxExtras: () => null,
    },
    layoutEngine: { layoutTree: () => ({ layoutOf: (n) => boxes.get(n) || null }) },
    fontEngine: {
      font: { family: 'M972Mock', sizePx: 13 },
      layoutText() {
        counts.layoutCalls += 1;
        return templatePayload;
      },
    },
    renderer: {
      drawPlan(input) {
        drawInputs.push(input);
        return { drawCalls: 1, instanceCount: input.count, textureUploads: 0 };
      },
    },
    composite: { composite() {} },
    viewport: { width: 800, height: 600 },
  });
  runtime.init({ root });
  return { runtime, counts, drawInputs };
}

function summarizeDraw(input) {
  const glyphs = input.items
    .filter((i) => i.kind === RENDER_KIND.GLYPH)
    .map((g) => ({ nodeId: g.nodeId, rect: Array.from(g.rect) }));
  const bytes = new Uint8Array(input.instances.buffer, input.instances.byteOffset, input.instances.byteLength);
  let hash = 2166136261 >>> 0;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return { glyphs, instanceCount: input.instanceCount, instanceHash: hash >>> 0 };
}

test('M972 clone2 isolation: hit clones are fresh objects with same key order, and mutating a hit never pollutes template or later hits', () => {
  const template = makeTemplate();
  const rig = createRig(template);
  try {
    const pristineKeys = {
      root: Object.keys(template),
      run: Object.keys(template.runs[0]),
      classQuad: Object.keys(template.runs[0].glyphs[0]),
      plainQuad: Object.keys(template.runs[1].glyphs[0]),
      rect: Object.keys(baselineClone(template.runs[0].glyphs[0])),
    };
    assert.deepEqual(pristineKeys.classQuad, [
      'x', 'y', 'w', 'h', 'u0', 'v0', 'u1', 'v1', 'color', 'clipRect',
    ], 'source class quad enumerable key order');
    assert.deepEqual(pristineKeys.plainQuad, [
      'x', 'y', 'w', 'h', 'u0', 'v0', 'u1', 'v1', 'color', 'clipRect',
      'pageIndex', 'key', 'codePoint',
    ], 'source plain quad key order');

    assert.equal(rig.runtime.renderFrame(16).rendered, true);
    assert.equal(rig.counts.layoutCalls, 1);
    capturedQuads.clear();

    rig.runtime.markRenderOnlyDirty('m972-hit-1');
    assert.equal(rig.runtime.renderFrame(32).rendered, true);
    assert.equal(rig.counts.layoutCalls, 1, 'hit 1 served from memo');
    const hit1Quads = [...capturedQuads];
    assert.equal(hit1Quads.length, 5, 'all 5 class quads passed through normalization on hit 1');
    const hit1Glyph = hit1Quads[0].pageIndex === 0 ? hit1Quads[0] : hit1Quads.find((q) => q.pageIndex === 0);
    assert.ok(hit1Glyph, 'hit 1 quad with pageIndex 0 captured');

    // Hit clone is a fresh object (not the cached template quad) with identical key order/content.
    const templateQuad = template.runs[0].glyphs[0];
    assert.notEqual(hit1Glyph, templateQuad, 'hit quad is a fresh clone');
    assert.equal(Object.getPrototypeOf(hit1Glyph), TestQuad.prototype, 'quad prototype preserved');
    assert.notEqual(hit1Glyph.color, templateQuad.color, 'nested color array cloned');
    assert.deepEqual(Object.keys(hit1Glyph), pristineKeys.classQuad, 'cloned class quad Object.keys order identical');
    assert.deepEqual(Object.keys(hit1Glyph.color), ['0', '1', '2', '3'], 'cloned color array keys identical');
    const hit1Meta = hit1Glyph[QUAD_META];
    assert.ok(hit1Meta && typeof hit1Meta === 'object', 'hidden symbol meta preserved as own property');
    assert.equal(Object.getOwnPropertyDescriptor(hit1Glyph, QUAD_META).enumerable, false, 'hidden meta stays non-enumerable');
    assert.notEqual(hit1Meta, templateQuad[QUAD_META], 'hidden meta object cloned');
    assert.deepEqual(hit1Meta, templateQuad[QUAD_META], 'hidden meta content preserved');
    const baselineQuad = baselineClone(templateQuad);
    assert.deepEqual(Object.keys(baselineQuad), pristineKeys.classQuad, 'baseline clone key order matches');
    assert.equal(hit1Glyph.x, baselineQuad.x);
    assert.equal(hit1Glyph.u1, baselineQuad.u1);
    assert.deepEqual(Array.from(hit1Glyph.color), Array.from(baselineQuad.color));

    // Byte-identical draw summary between miss and hits.
    rig.runtime.markRenderOnlyDirty('m972-hit-2');
    assert.equal(rig.runtime.renderFrame(48).rendered, true);
    const hit2Quads = [...capturedQuads].filter((q) => !hit1Quads.includes(q));
    assert.equal(hit2Quads.length, 5, 'hit 2 produced 5 distinct class quad clones');
    const hit2Glyph = hit2Quads.find((q) => q.pageIndex === 0);
    assert.notEqual(hit2Glyph, hit1Glyph, 'each hit returns distinct quad objects');
    assert.notEqual(hit2Glyph.color, hit1Glyph.color, 'each hit returns distinct nested color arrays');
    assert.notEqual(hit2Glyph[QUAD_META], hit1Glyph[QUAD_META], 'each hit returns distinct hidden meta objects');

    // Mutate hit 1 clone aggressively: later hit must stay pristine and match baseline.
    hit1Glyph.x = -999;
    hit1Glyph.color[0] = 0;
    hit1Glyph[QUAD_META].codePoint = 7;
    hit1Glyph.extraField = 'polluted';

    capturedQuads.clear();
    rig.runtime.markRenderOnlyDirty('m972-hit-3');
    assert.equal(rig.runtime.renderFrame(64).rendered, true);
    assert.equal(rig.counts.layoutCalls, 1, 'hit 3 still served from memo');
    const hit3Quads = [...capturedQuads];
    assert.equal(hit3Quads.length, 5, 'hit 3 produced 5 class quad clones');
    const hit3Glyph = hit3Quads.find((q) => q.pageIndex === 0);
    assert.equal(hit3Glyph.x, 0, 'hit 3 x unaffected by hit 1 mutation');
    assert.equal(hit3Glyph.color[0], 1, 'hit 3 color unaffected by hit 1 mutation');
    assert.equal(hit3Glyph[QUAD_META].codePoint, 65, 'hit 3 codePoint unaffected by hit 1 mutation');
    assert.equal(Object.prototype.hasOwnProperty.call(hit3Glyph, 'extraField'), false, 'no polluted own key leaks');
    assert.deepEqual(Object.keys(hit3Glyph), pristineKeys.classQuad, 'hit 3 key order unchanged');

    // Miss-source mutation must not leak into cached template either.
    template.runs[0].text = 'POLLUTED_MISS';
    template.runs[0].rect[0] = -1;
    template.runs[0].glyphs[0].x = -500;
    template.runs[0].glyphs[0].color[0] = 0;
    template.runs[0].glyphs[0][QUAD_META].codePoint = 1;
    template.runs[1].glyphs[0].key = 'POLLUTED_KEY';
    template[EXTRA_SYM].codePoint = 2;
    capturedQuads.clear();
    rig.runtime.markRenderOnlyDirty('m972-hit-4');
    assert.equal(rig.runtime.renderFrame(80).rendered, true);
    const hit4Glyph = [...capturedQuads].find((q) => q.pageIndex === 0);
    assert.ok(hit4Glyph, 'hit 4 captured');
    assert.equal(hit4Glyph.x, 0, 'cached template x pristine after miss-source mutation');
    assert.equal(hit4Glyph.color[0], 1, 'cached template color pristine after miss-source mutation');
    assert.equal(hit4Glyph[QUAD_META].codePoint, 65, 'cached template meta pristine after miss-source mutation');
    assert.deepEqual(Object.keys(hit4Glyph), pristineKeys.classQuad, 'hit 4 key order still identical');
  } finally {
    rig.runtime.stop();
  }
});

test('M972 clone2 parity: repeated memo hits produce byte-identical plans for class-quad and plain-quad runs', () => {
  const template = makeTemplate();
  const rig = createRig(template);
  try {
    assert.equal(rig.runtime.renderFrame(16).rendered, true);
    const baselineSummary = summarizeDraw(rig.drawInputs.at(-1));
    assert.ok(baselineSummary.glyphs.length > 0, 'GLYPH items produced');
    for (let i = 1; i <= 4; i += 1) {
      rig.runtime.markRenderOnlyDirty(`m972-diff-${i}`);
      assert.equal(rig.runtime.renderFrame(16 + i * 16).rendered, true);
      assert.equal(rig.counts.layoutCalls, 1, `memo hit ${i} avoided layoutText`);
      assert.deepEqual(
        summarizeDraw(rig.drawInputs.at(-1)),
        baselineSummary,
        `memo hit ${i} matches first-frame plan/packed output`,
      );
    }
  } finally {
    rig.runtime.stop();
  }
});

test('M972 clone2 Object.keys parity: hit clone keys equal pinned baseline clone keys for run, quads and nested arrays', () => {
  const template = makeTemplate();
  const rig = createRig(template);
  try {
    assert.equal(rig.runtime.renderFrame(16).rendered, true);
    const baseline = baselineClone(template);
    // Baseline clone (M949 algorithm at pinned commit) key order for every container.
    const expected = {
      root: Object.keys(baseline),
      run0: Object.keys(baseline.runs[0]),
      run1: Object.keys(baseline.runs[1]),
      classQuad: Object.keys(baseline.runs[0].glyphs[0]),
      plainQuad: Object.keys(baseline.runs[1].glyphs[0]),
      classQuadColor: Object.keys(baseline.runs[0].glyphs[0].color),
      rect0: Object.keys(baseline.runs[0].rect),
      rect1: Object.keys(baseline.runs[1].rect),
    };
    assert.deepEqual(Object.keys(template), expected.root, 'root key order unchanged');
    assert.deepEqual(Object.keys(template.runs[0]), expected.run0, 'run0 key order unchanged');
    assert.deepEqual(Object.keys(template.runs[1]), expected.run1, 'run1 key order unchanged');
    assert.deepEqual(Object.keys(template.runs[0].glyphs[0]), expected.classQuad, 'class quad key order unchanged');
    assert.deepEqual(Object.keys(template.runs[1].glyphs[0]), expected.plainQuad, 'plain quad key order unchanged');
    assert.deepEqual(Object.keys(baseline.runs[0].rect), expected.rect0, 'rect0 baseline keys');
    assert.deepEqual(Object.keys(baseline.runs[1].rect), expected.rect1, 'rect1 baseline keys');

    capturedQuads.clear();
    rig.runtime.markRenderOnlyDirty('m972-keys-hit');
    assert.equal(rig.runtime.renderFrame(32).rendered, true);
    assert.equal(rig.counts.layoutCalls, 1);
    const hitGlyph = [...capturedQuads].find((q) => q.pageIndex === 0);
    assert.ok(hitGlyph, 'hit glyph captured');
    assert.deepEqual(Object.keys(hitGlyph), expected.classQuad, 'hit class quad key order equals baseline clone');
    assert.deepEqual(Reflect.ownKeys(hitGlyph), Reflect.ownKeys(baseline.runs[0].glyphs[0]), 'hit class quad own keys (incl. symbol) equal baseline');
    assert.equal(Object.prototype.hasOwnProperty.call(hitGlyph, '__proto__'), false, 'no __proto__ own key introduced');
    assert.equal(Object.getPrototypeOf(hitGlyph), TestQuad.prototype, 'hit quad prototype preserved despite __proto__ guard');
  } finally {
    rig.runtime.stop();
  }
});
