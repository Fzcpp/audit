// M949: text-run memo clone parity, identity/isolation, and getOwnPropertyDescriptors elimination.
// Pure Node; all helpers are self-contained here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';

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

// Pre-M949 cloneTextRunMemoValue oracle: descriptors + per-key whitelist.
function baselineCloneTextRunMemoValue(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 8) return value;
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) out[i] = baselineCloneTextRunMemoValue(value[i], depth + 1);
    return out;
  }
  if (ArrayBuffer.isView(value)) {
    if (value instanceof DataView) {
      return new DataView(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    }
    return value.slice();
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const descriptor = descriptors[key];
    if (!descriptor || !('value' in descriptor)) continue;
    if (typeof key === 'string' && DEEP_KEYS.has(key)) {
      descriptor.value = baselineCloneTextRunMemoValue(descriptor.value, depth + 1);
    } else if (Array.isArray(descriptor.value)) {
      descriptor.value = descriptor.value.slice();
    } else if (typeof key === 'symbol' && descriptor.value && typeof descriptor.value === 'object') {
      const symVal = descriptor.value;
      const proto = Object.getPrototypeOf(symVal);
      if (proto === Object.prototype || proto === null) descriptor.value = { ...symVal };
    }
  }
  return Object.create(Object.getPrototypeOf(value), descriptors);
}

function assertDeepParity(actual, expected, label = 'root', pairMap = new Map()) {
  if (expected === null || typeof expected !== 'object') {
    assert.ok(Object.is(actual, expected), `${label}: primitive mismatch (${String(actual)} vs ${String(expected)})`);
    return;
  }
  if (actual === null || typeof actual !== 'object') {
    assert.fail(`${label}: expected object, got ${String(actual)}`);
  }
  if (pairMap.has(actual)) {
    assert.equal(pairMap.get(actual), expected, `${label}: sharing/aliasing topology mismatch`);
    return;
  }
  pairMap.set(actual, expected);

  assert.equal(Array.isArray(actual), Array.isArray(expected), `${label}: array-ness mismatch`);
  assert.equal(ArrayBuffer.isView(actual), ArrayBuffer.isView(expected), `${label}: view-ness mismatch`);
  if (ArrayBuffer.isView(expected)) {
    assert.equal(Object.getPrototypeOf(actual), Object.getPrototypeOf(expected), `${label}: view proto`);
    assert.equal(actual.byteLength, expected.byteLength, `${label}: byteLength`);
    assert.equal(actual.byteOffset, expected.byteOffset, `${label}: byteOffset`);
    if (actual instanceof DataView) {
      assert.equal(expected instanceof DataView, true, `${label}: DataView type`);
      const ba = new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength);
      const bb = new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength);
      assert.deepEqual(Array.from(ba), Array.from(bb), `${label}: DataView bytes`);
    } else {
      assert.equal(actual.length, expected.length, `${label}: typed length`);
      assert.deepEqual(Array.from(actual), Array.from(expected), `${label}: typed elements`);
    }
    return;
  }
  assert.equal(Object.getPrototypeOf(actual), Object.getPrototypeOf(expected), `${label}: prototype identity`);
  const ka = Reflect.ownKeys(actual);
  const kb = Reflect.ownKeys(expected);
  assert.deepEqual(ka, kb, `${label}: own keys (order + identity)`);
  for (let i = 0; i < ka.length; i += 1) {
    const da = Object.getOwnPropertyDescriptor(actual, ka[i]);
    const db = Object.getOwnPropertyDescriptor(expected, kb[i]);
    assert.equal(da.enumerable, db.enumerable, `${label}[${String(ka[i])}]: enumerable`);
    assert.equal(da.configurable, db.configurable, `${label}[${String(ka[i])}]: configurable`);
    if ('value' in db) {
      assert.ok('value' in da, `${label}[${String(ka[i])}]: expected data descriptor`);
      assert.equal(da.writable, db.writable, `${label}[${String(ka[i])}]: writable`);
      assertDeepParity(da.value, db.value, `${label}.${String(ka[i])}`, pairMap);
    } else {
      assert.ok(!('value' in da), `${label}[${String(ka[i])}]: expected accessor descriptor`);
      assert.equal(da.get, db.get, `${label}[${String(ka[i])}]: getter identity`);
      assert.equal(da.set, db.set, `${label}[${String(ka[i])}]: setter identity`);
    }
  }
}

const QUAD_META = Symbol('m949QuadMeta');
const EXTRA_SYM = Symbol('m949Extra');

class TestQuad {
  constructor(x, y, w, h, u0, v0, u1, v1, color, clipRect, pageIndex, key, codePoint) {
    this.x = x;
    this.y = y;
    this.w = w;
    this.h = h;
    this.u0 = u0;
    this.v0 = v0;
    this.u1 = u1;
    this.v1 = v1;
    this.color = color;
    this.clipRect = clipRect;
    Object.defineProperty(this, QUAD_META, {
      value: { pageIndex, key, codePoint }, writable: true, enumerable: false, configurable: true,
    });
  }

  get pageIndex() { return this[QUAD_META].pageIndex; }
  set pageIndex(value) { this[QUAD_META].pageIndex = value; }
  get key() { return this[QUAD_META].key; }
  set key(value) { this[QUAD_META].key = value; }
  get codePoint() { return this[QUAD_META].codePoint; }
  set codePoint(value) { this[QUAD_META].codePoint = value; }
}

// Prototype getters fire during checkRawRunFields on every hit with `this` = the cloned run
// inside that hit's raw result, letting tests observe and mutate each hit's clone directly.
function makeCaptureProto(captureSet) {
  return {
    get textFillColor() {
      captureSet.add(this);
      return undefined;
    },
    get customExtra() {
      return this._customExtra;
    },
    set customExtra(value) {
      this._customExtra = value;
    },
  };
}

function makeRunsPayload(text, proto, { withExotic = false } = {}) {
  const quads = [];
  for (let i = 0; i < 6; i += 1) {
    const q = new TestQuad(
      i * 13, 2, 12, 15, 0.01 * (i + 1), 0.02, 0.03, 0.04,
      [1, 0.8 - i * 0.05, 0.5, 1], null, i % 2, `glyph-${i}`, text.codePointAt(i % text.length),
    );
    if (i === 0) {
      Object.defineProperty(q, 'textStroke', {
        value: { width: 1.5, color: [0.2, 0.4, 0.6, 1] }, writable: true, enumerable: false, configurable: true,
      });
    }
    quads.push(q);
  }
  const run = Object.assign(Object.create(proto || Object.prototype), {
    text,
    rect: [0, 0, 200, 20],
    color: [1, 1, 1, 1],
    glyphs: quads,
    selectionRanges: [{ start: 0, end: 2 }],
  });
  const payload = {
    runs: [run],
    extraHolder: { arr: [1, 2, 3], plain: { shared: true } },
    rect: [1, 2, 30, 40],
    color: [0.5, 0.6, 0.7, 1],
    typed: new Float32Array([0.25, 0.5, 0.75, 1]),
    dv: new DataView(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer, 2, 4),
    [EXTRA_SYM]: { note: 'symMeta', codePoint: 65 },
  };
  if (withExotic) {
    const nullProto = Object.create(null);
    nullProto.rect = { x: 3, y: 4, w: 5, h: 6 };
    nullProto.color = [0.1, 0.2, 0.3, 1];
    payload.nullProto = nullProto;

    const bigObj = { rect: { x: 1, y: 2, w: 3, h: 4 } };
    for (let i = 0; i < 35; i += 1) bigObj[`field${i}`] = { idx: i };
    payload.bigObj = bigObj;

    const nonWritable = {};
    Object.defineProperty(nonWritable, 'rect', {
      value: { x: 1, y: 2, w: 3, h: 4 }, writable: false, enumerable: true, configurable: false,
    });
    Object.defineProperty(nonWritable, 'nonEnumFixed', {
      value: [1, 2, 3], writable: true, enumerable: false, configurable: true,
    });
    payload.nonWritable = nonWritable;
    run.nonWritableSelf = nonWritable;

    const nonDeepTarget = { ownProp: 1 };
    Object.defineProperty(nonDeepTarget, 'computed', {
      get() { return 1234; }, enumerable: true, configurable: true,
    });
    payload.nonDeepTarget = nonDeepTarget;

    let depthChain = { leaf: true, x: 1 };
    for (let i = 0; i < 10; i += 1) depthChain = { x: i, child: depthChain };
    payload.depthChain = depthChain;

    payload.nonPlainObj = new (class CustomBox {
      constructor() { this.rect = { x: 9, y: 9, w: 9, h: 9 }; this.tag = 'cb'; }
    })();

    Object.defineProperty(payload, '__proto__', {
      value: { w: 77 }, enumerable: true, writable: true, configurable: true,
    });
  }
  return payload;
}

function makeLinesPayload(text, { withExotic = false } = {}) {
  const lineGlyphs = [];
  for (let i = 0; i < text.length && i < 8; i += 1) {
    const ch = text[i];
    lineGlyphs.push({
      char: ch,
      codePoint: ch.codePointAt(0),
      x: i * 12,
      advancePx: 12,
      y: 1,
      w: 11,
      h: 14,
      uvs: new Float32Array([0.1, 0.2, 0.3, 0.4]),
      textureRef: 0,
      color: [0.9, 0.7, 0.3, 1],
    });
  }
  const payload = {
    text,
    visualText: text,
    rect: { x: 0, y: 0, width: 200, height: 20 },
    lines: [{ text, width: 96, height: 18, baselineY: 14, x: 0, y: 0, lineIndex: 0, glyphs: lineGlyphs }],
    color: [1, 1, 1, 1],
    [EXTRA_SYM]: { note: 'symMeta', codePoint: 65 },
  };
  if (withExotic) {
    const bigObj = {};
    for (let i = 0; i < 35; i += 1) bigObj[`field${i}`] = { idx: i };
    payload.bigObj = bigObj;
    const acc = {};
    Object.defineProperty(acc, 'getterOnly', { get() { return 99; }, enumerable: true, configurable: true });
    payload.acc = acc;
  }
  return payload;
}

function createRig({ mode = 'runs', text = 'Alpha Bravo', withExotic = false } = {}) {
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [] };
  const block = { nodeType: 1, nodeId: 2, tagName: 'DIV', childNodes: [], parentNode: root };
  const t = { nodeType: 3, nodeId: 3, textContent: text, parentNode: block };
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
  const runCaptures = new Set();
  const proto = mode === 'runs' ? makeCaptureProto(runCaptures) : null;
  const templatePayload = mode === 'runs'
    ? makeRunsPayload(text, proto, { withExotic })
    : makeLinesPayload(text, { withExotic });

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
      font: { family: 'M949Mock', sizePx: 13 },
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
  return { runtime, templatePayload, runCaptures, counts, drawInputs, root, block, t, rows, boxes, tables };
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
  return {
    textRuns: input.textRuns.map((r) => ({
      text: r.text, rect: Array.from(r.rect), glyphCount: r.glyphCount, nodeId: r.nodeId,
    })),
    glyphs,
    instanceCount: input.instanceCount,
    instanceHash: hash >>> 0,
  };
}

test('M949 clone parity (runs): memo hits match baseline clone descriptors, prototypes, symbols, TypedArrays, and depth limit', () => {
  const rig = createRig({ mode: 'runs', withExotic: true });
  try {
    assert.equal(rig.runtime.renderFrame(16).rendered, true);
    assert.equal(rig.counts.layoutCalls, 1);
    const templateRun = rig.templatePayload.runs[0];
    assert.equal(rig.runCaptures.size, 1, 'miss run observed once');
    for (let i = 1; i <= 4; i += 1) {
      rig.runtime.markRenderOnlyDirty(`m949-parity-${i}`);
      assert.equal(rig.runtime.renderFrame(16 + i * 16).rendered, true);
      assert.equal(rig.counts.layoutCalls, 1, `memo hit ${i} avoided layoutText`);
    }
    assert.equal(rig.runCaptures.size, 5, 'each hit passed a fresh cloned run through normalization');
    const hitRuns = [...rig.runCaptures].slice(1);
    assert.equal(new Set(hitRuns).size, 4, 'four distinct cloned run identities');

    const expectedTemplate = baselineCloneTextRunMemoValue(rig.templatePayload);
    const expectedRunTemplate = expectedTemplate.runs[0];

    for (let i = 0; i < hitRuns.length; i += 1) {
      const expectedHitRun = baselineCloneTextRunMemoValue(expectedRunTemplate);
      assertDeepParity(hitRuns[i], expectedHitRun, `runs hit[${i}].runs[0]`);

      assert.notEqual(hitRuns[i], templateRun, 'cloned run !== miss run');
      assert.notEqual(hitRuns[i].rect, templateRun.rect, 'rect cloned');
      assert.notEqual(hitRuns[i].color, templateRun.color, 'color cloned');
      assert.notEqual(hitRuns[i].glyphs, templateRun.glyphs, 'glyphs cloned');
      assert.notEqual(hitRuns[i].glyphs[0], templateRun.glyphs[0], 'quad cloned');
      assert.equal(Object.getPrototypeOf(hitRuns[i].glyphs[0]), TestQuad.prototype, 'quad prototype preserved');
      assert.equal(hitRuns[i].glyphs[0].pageIndex, templateRun.glyphs[0].pageIndex, 'proto accessor pageIndex');
      assert.equal(hitRuns[i].glyphs[0].key, templateRun.glyphs[0].key, 'quad key');
      assert.equal(hitRuns[i].glyphs[0].codePoint, templateRun.glyphs[0].codePoint, 'quad codePoint');
      assert.notEqual(hitRuns[i].glyphs[0][QUAD_META], templateRun.glyphs[0][QUAD_META], 'symbol meta object shallow-copied');
      assert.ok(Object.prototype.hasOwnProperty.call(hitRuns[i].glyphs[0], 'textStroke'), 'non-enum textStroke kept own');
      assert.equal(Object.getOwnPropertyDescriptor(hitRuns[i].glyphs[0], 'textStroke').enumerable, false);

      // Non-whitelisted own fields preserve baseline reference-sharing semantics.
      assert.equal(hitRuns[i].nonWritableSelf, expectedRunTemplate.nonWritableSelf);
    }
  } finally {
    rig.runtime.stop();
  }
});

test('M949 clone parity (lines & exotic keys): prototypes, symbols, null-proto, depth cutoff, accessors, and >30 keys match baseline', () => {
  const capturedRoots = new Set();
  const rootProto = {
    get text() {
      capturedRoots.add(this);
      return 'Root Observer';
    },
  };
  const rich = {
    lines: [{
      text: 'Root Observer', width: 96, height: 18, baselineY: 14, x: 0, y: 0, lineIndex: 0,
      glyphs: Array.from({ length: 4 }, (_, i) => ({
        char: 'R', codePoint: 82, x: i * 12, advancePx: 12, y: 1, w: 11, h: 14,
        u0: 0.1, v0: 0.2, u1: 0.3, v1: 0.4, textureRef: 0, color: [1, 1, 1, 1],
      })),
    }],
    color: [1, 1, 1, 1],
    rect: { x: 0, y: 0, width: 200, height: 20 },
    [EXTRA_SYM]: { note: 'symMeta', codePoint: 65 },
  };
  Object.setPrototypeOf(rich, rootProto);

  const extras = makeRunsPayload('Root Observer', null, { withExotic: true });
  for (const k of Reflect.ownKeys(extras)) {
    if (k === 'runs') continue;
    Object.defineProperty(rich, k, Object.getOwnPropertyDescriptor(extras, k));
  }

  const rootNode = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [] };
  const block = { nodeType: 1, nodeId: 2, tagName: 'DIV', childNodes: [], parentNode: rootNode };
  const t = { nodeType: 3, nodeId: 3, textContent: 'Root Observer', parentNode: block };
  rootNode.childNodes = [block];
  block.childNodes = [t];
  const tables = createSideTables();
  const rows = new Map([
    [rootNode, encodeStyleRecordV2({ display: 'block', width: 600, height: 200 })],
    [block, encodeStyleRecordV2({ display: 'block', width: 200, height: 40, fontSize: 13, lineHeight: '20px' })],
  ]);
  const boxes = new Map([
    [rootNode, { x: 0, y: 0, w: 600, h: 200, contentW: 600 }],
    [block, { x: 0, y: 0, w: 200, h: 40, contentW: 200 }],
    [t, { x: 0, y: 0, w: 120, h: 20 }],
  ]);
  const runtime = createAirRuntime({
    renderPlanCore: CORE_BINDING,
    styleResolver: {
      styleOf: (n) => rows.get(n) || (n.nodeType === 3 ? rows.get(n.parentNode) || null : null),
      resolveTree: () => ({ styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables }),
      resolveDirty: () => ({
        styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables,
        recomputedNodes: [...rows.keys()], recomputedCount: rows.size,
      }),
      getStyleRecordV2: (n) => rows.get(n) || (n.nodeType === 3 ? rows.get(n.parentNode) || null : null),
      getStyleRecordV2SideTables: () => tables,
      getBoxExtras: () => null,
    },
    layoutEngine: { layoutTree: () => ({ layoutOf: (n) => boxes.get(n) || null }) },
    fontEngine: { font: { family: 'M949Mock', sizePx: 13 }, layoutText() { return rich; } },
    renderer: { drawPlan(input) { return { drawCalls: 1, instanceCount: input.count, textureUploads: 0 }; } },
    composite: { composite() {} },
    viewport: { width: 800, height: 600 },
  });
  runtime.init({ root: rootNode });
  try {
    assert.equal(runtime.renderFrame(16).rendered, true);
    assert.equal(capturedRoots.size, 1, 'miss root observed');
    for (let i = 1; i <= 3; i += 1) {
      runtime.markRenderOnlyDirty(`root-observer-hit-${i}`);
      assert.equal(runtime.renderFrame(16 + i * 16).rendered, true);
    }
    assert.equal(capturedRoots.size, 4, 'root prototype getter observed 3 distinct memo-hit raw roots');
    const hitRoots = [...capturedRoots].slice(1);

    const expectedStore = baselineCloneTextRunMemoValue(rich);
    for (let i = 0; i < hitRoots.length; i += 1) {
      const hitRoot = hitRoots[i];
      assert.notEqual(hitRoot, rich, 'hit root !== original layout result');
      const expectedHit = baselineCloneTextRunMemoValue(expectedStore);
      assertDeepParity(hitRoot, expectedHit, `hitRoot[${i}]`);
      assert.notEqual(hitRoot.rect, rich.rect, 'root rect cloned');
      assert.notEqual(hitRoot.lines, rich.lines, 'root lines cloned');
      assert.notEqual(hitRoot[EXTRA_SYM], rich[EXTRA_SYM], 'root symbol meta cloned');
      assert.equal(
        Object.getOwnPropertyDescriptor(hitRoot, '__proto__').value.w,
        77,
        '__proto__ data property preserved without prototype mutation',
      );
      assert.equal(Object.getPrototypeOf(hitRoot), rootProto, 'prototype untouched by __proto__ data key');
    }
  } finally {
    runtime.stop();
  }
});

test('M949 identity & anti-pollution: cache template never escapes and caller mutations never leak into later hits', () => {
  const rig = createRig({ mode: 'runs', text: 'Isolate Me' });
  try {
    assert.equal(rig.runtime.renderFrame(16).rendered, true);
    const template = rig.templatePayload;
    const originalRunProtoColor = [1, 1, 1, 1];

    // Mutate the original adapter output (returned on miss) — private cached template must be unaffected.
    template.runs[0].text = 'POLLUTED_MISS';
    template.runs[0].glyphs[0].color[0] = 0;
    template.runs[0].glyphs[0].x = -500;
    template.color[0] = 0.123;

    assert.equal(rig.runCaptures.size, 1);
    rig.runtime.markRenderOnlyDirty('hit1');
    assert.equal(rig.runtime.renderFrame(32).rendered, true);
    assert.equal(rig.runCaptures.size, 2, 'hit 1 observed one fresh cloned run');
    const hit1Run = [...rig.runCaptures][1];
    assert.equal(hit1Run.text, 'Isolate Me', 'mutating miss result did not pollute memo template');
    assert.equal(hit1Run.glyphs[0].x, 0, 'glyph x unchanged');
    assert.equal(hit1Run.glyphs[0].color[0], 1, 'glyph color unchanged');
    assert.deepEqual(Array.from(hit1Run.color), originalRunProtoColor);

    // Snapshot pristine baseline values, then aggressively mutate hit1's clone in place.
    hit1Run.text = 'MUTATED_HIT_1';
    hit1Run.rect[0] = 999;
    hit1Run.glyphs.reverse();
    hit1Run.glyphs[0].u0 = 42;
    hit1Run.glyphs[0].pageIndex = 99;
    hit1Run.glyphs[0][QUAD_META].codePoint = 7;
    hit1Run.glyphs[0].color[3] = 0;
    const stroked1 = hit1Run.glyphs.find((g) => Object.prototype.hasOwnProperty.call(g, 'textStroke'));
    assert.ok(stroked1);
    stroked1.textStroke.color[0] = 0;

    rig.runtime.markRenderOnlyDirty('hit2');
    assert.equal(rig.runtime.renderFrame(48).rendered, true);
    assert.equal(rig.counts.layoutCalls, 1, 'still served from memo cache (no re-layout)');
    assert.equal(rig.runCaptures.size, 3);
    const hit2Run = [...rig.runCaptures][2];
    assert.notEqual(hit2Run, hit1Run);
    assert.equal(hit2Run.text, 'Isolate Me');
    assert.equal(hit2Run.rect[0], 0);
    assert.equal(hit2Run.glyphs.length, 6);
    assert.equal(hit2Run.glyphs[0].u0, 0.01);
    assert.equal(hit2Run.glyphs[0].pageIndex, 0);
    assert.equal(hit2Run.glyphs[0].codePoint, 'Isolate Me'.codePointAt(0));
    assert.equal(hit2Run.glyphs[0].color[3], 1);
    const stroked2 = hit2Run.glyphs.find((g) => Object.prototype.hasOwnProperty.call(g, 'textStroke'));
    assert.ok(stroked2, 'stroked quad present on later hit');
    assert.equal(stroked2.textStroke.color[0], 0.2, 'nested textStroke color unaffected by hit1 mutation');
    assert.deepEqual(Array.from(hit2Run.color), originalRunProtoColor);
  } finally {
    rig.runtime.stop();
  }
});

test('M949 hot-path check: realistic memo-hit renderFrame makes zero Object.getOwnPropertyDescriptors calls', () => {
  const rig = createRig({ mode: 'runs', text: 'Hot Path Memo' });
  const origGetOwnPropertyDescriptors = Object.getOwnPropertyDescriptors;
  let calls = 0;
  try {
    assert.equal(rig.runtime.renderFrame(16).rendered, true);
    for (let i = 1; i <= 5; i += 1) {
      rig.runtime.markRenderOnlyDirty(`hot-${i}`);
      calls = 0;
      Object.getOwnPropertyDescriptors = function wrappedGetOwnPropertyDescriptors(...args) {
        calls += 1;
        return origGetOwnPropertyDescriptors.apply(this, args);
      };
      let res;
      try {
        res = rig.runtime.renderFrame(16 + i * 16);
      } finally {
        Object.getOwnPropertyDescriptors = origGetOwnPropertyDescriptors;
      }
      assert.equal(res.rendered, true, `memo frame ${i} rendered`);
      assert.equal(rig.counts.layoutCalls, 1, `memo frame ${i} was a cache hit`);
      assert.equal(calls, 0, `memo-hit renderFrame ${i} must not call Object.getOwnPropertyDescriptors`);
    }
  } finally {
    Object.getOwnPropertyDescriptors = origGetOwnPropertyDescriptors;
    rig.runtime.stop();
  }
});

test('M949 render-plan differential: repeated memo hits produce byte-identical plans and packed instances', () => {
  for (const mode of ['runs', 'lines']) {
    const text = 'Shared Determinism Text';
    const rig = createRig({ mode, text });
    try {
      assert.equal(rig.runtime.renderFrame(16).rendered, true);
      const baselineSummary = summarizeDraw(rig.drawInputs.at(-1));
      assert.ok(baselineSummary.glyphs.length > 0, `${mode}: produced GLYPH items`);

      for (let i = 1; i <= 3; i += 1) {
        rig.runtime.markRenderOnlyDirty(`diff-${mode}-${i}`);
        assert.equal(rig.runtime.renderFrame(16 + i * 16).rendered, true);
        assert.equal(rig.counts.layoutCalls, 1, `${mode}: memo hit served iteration ${i}`);
        assert.deepEqual(
          summarizeDraw(rig.drawInputs.at(-1)),
          baselineSummary,
          `${mode}: memo hit ${i} matches first-frame plan/packed output`,
        );
      }
    } finally {
      rig.runtime.stop();
    }
  }
});
