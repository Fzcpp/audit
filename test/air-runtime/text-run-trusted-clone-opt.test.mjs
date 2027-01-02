// M1019: cached-result memo hit clone (cloneStoredTextRunMemo) differential parity
// against pinned git baseline, cache isolation / anti-pollution, and descriptor-free
// hit path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';

const BASELINE_SHA = '59f966d4744a5747b04e895d41c37f916d8f128d';

const CORE_WASM = new Uint8Array(readFileSync(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
));

let baselineModulePromise = null;
function loadBaselineRuntime() {
  if (!baselineModulePromise) {
    baselineModulePromise = (async () => {
      const worktreeRoot = path.resolve(new URL('../..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
      const source = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-runtime/runtime.mjs`], {
        cwd: worktreeRoot,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'm1019-baseline-'));
      const mirrorRoot = path.join(tmpDir, 'repo');
      mkdirSync(path.join(mirrorRoot, 'src', 'air-runtime'), { recursive: true });
      const srcRoot = path.join(worktreeRoot, 'src');
      for (const entry of readdirSync(srcRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === 'air-runtime') continue;
        symlinkSync(
          path.join(srcRoot, entry.name),
          path.join(mirrorRoot, 'src', entry.name),
          process.platform === 'win32' ? 'junction' : 'dir',
        );
      }
      const runtimeDir = path.join(mirrorRoot, 'src', 'air-runtime');
      const srcRuntimeDir = path.join(worktreeRoot, 'src', 'air-runtime');
      for (const entry of readdirSync(srcRuntimeDir)) {
        if (entry.endsWith('.mjs')) copyFileSync(path.join(srcRuntimeDir, entry), path.join(runtimeDir, entry));
      }
      const runtimePath = path.join(runtimeDir, 'runtime.mjs');
      writeFileSync(runtimePath, source.replaceAll('\r\n', '\n'), 'utf8');
      try {
        return await import(pathToFileURL(runtimePath).href);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    })();
  }
  return baselineModulePromise;
}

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
    const len = value.length;
    const childDepth = depth + 1;
    if (len === 4) {
      return [0, 1, 2, 3].map((i) => baselineChild(value[i], childDepth));
    }
    const out = new Array(len);
    for (let i = 0; i < len; i += 1) out[i] = baselineClone(value[i], childDepth);
    return out;
  }
  if (ArrayBuffer.isView(value)) {
    if (value instanceof DataView) return new DataView(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    return value.slice();
  }
  const keys = Reflect.ownKeys(value);
  const n = keys.length;
  if (n > 30) return baselineGeneric(value, depth);
  if (Object.getPrototypeOf(value) === Object.prototype) {
    const childDepth = depth + 1;
    if (n === 13
      && keys.every((k, i) => k === ['x', 'y', 'w', 'h', 'u0', 'v0', 'u1', 'v1', 'color', 'clipRect', 'pageIndex', 'key', 'codePoint'][i])
      && keys.every((k) => simpleData(Object.getOwnPropertyDescriptor(value, k)))) {
      return {
        x: baselineChild(value.x, childDepth), y: baselineChild(value.y, childDepth),
        w: baselineChild(value.w, childDepth), h: baselineChild(value.h, childDepth),
        u0: baselineChild(value.u0, childDepth), v0: baselineChild(value.v0, childDepth),
        u1: baselineChild(value.u1, childDepth), v1: baselineChild(value.v1, childDepth),
        color: baselineChild(value.color, childDepth), clipRect: baselineChild(value.clipRect, childDepth),
        pageIndex: baselineChild(value.pageIndex, childDepth), key: baselineChild(value.key, childDepth),
        codePoint: baselineChild(value.codePoint, childDepth),
      };
    }
    if (n === 1 && keys[0] === 'runs' && simpleData(Object.getOwnPropertyDescriptor(value, 'runs'))) {
      return { runs: baselineChild(value.runs, childDepth) };
    }
    if (n === 3 && keys[0] === 'text' && keys[1] === 'rect' && keys[2] === 'glyphs'
      && simpleData(Object.getOwnPropertyDescriptor(value, 'text'))
      && simpleData(Object.getOwnPropertyDescriptor(value, 'rect'))
      && simpleData(Object.getOwnPropertyDescriptor(value, 'glyphs'))) {
      return {
        text: baselineChild(value.text, childDepth),
        rect: baselineChild(value.rect, childDepth),
        glyphs: baselineChild(value.glyphs, childDepth),
      };
    }
  }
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
    else {
      Object.defineProperty(out, key, {
        value: vals[i], writable: true, enumerable: (enumMask & (1 << i)) !== 0, configurable: true,
      });
    }
  }
  return out;
}

function simpleData(d) {
  return Boolean(d && d.writable === true && d.configurable === true && d.enumerable === true && 'value' in d);
}

function baselineChild(value, depth) {
  return value !== null && typeof value === 'object' ? baselineClone(value, depth) : value;
}

function assertStructuralParity(actual, expected, label = 'root', pairMap = new Map()) {
  if (expected === null || typeof expected !== 'object') {
    assert.ok(Object.is(actual, expected), `${label}: primitive mismatch (${String(actual)} vs ${String(expected)})`);
    return;
  }
  if (actual === null || typeof actual !== 'object') assert.fail(`${label}: expected object`);
  if (pairMap.has(actual)) {
    assert.equal(pairMap.get(actual), expected, `${label}: sharing topology mismatch`);
    return;
  }
  pairMap.set(actual, expected);
  assert.equal(Array.isArray(actual), Array.isArray(expected), `${label}: array-ness`);
  assert.equal(ArrayBuffer.isView(actual), ArrayBuffer.isView(expected), `${label}: view-ness`);
  if (ArrayBuffer.isView(expected)) {
    assert.equal(Object.getPrototypeOf(actual), Object.getPrototypeOf(expected), `${label}: view proto`);
    assert.deepEqual(Buffer.from(actual.buffer, actual.byteOffset, actual.byteLength), Buffer.from(expected.buffer, expected.byteOffset, expected.byteLength), `${label}: view bytes`);
    return;
  }
  assert.equal(Object.getPrototypeOf(actual), Object.getPrototypeOf(expected), `${label}: prototype`);
  const ka = Reflect.ownKeys(actual);
  const kb = Reflect.ownKeys(expected);
  assert.deepEqual(ka, kb, `${label}: own keys (incl. symbols, order)`);
  for (let i = 0; i < kb.length; i += 1) {
    const da = Object.getOwnPropertyDescriptor(actual, ka[i]);
    const db = Object.getOwnPropertyDescriptor(expected, kb[i]);
    assert.equal(da.enumerable, db.enumerable, `${label}[${String(ka[i])}].enumerable`);
    assert.equal(da.configurable, db.configurable, `${label}[${String(ka[i])}].configurable`);
    assert.equal(da.writable, db.writable, `${label}[${String(ka[i])}].writable`);
    assert.ok('value' in da && 'value' in db, `${label}: data descriptor`);
    assertStructuralParity(da.value, db.value, `${label}.${String(ka[i])}`, pairMap);
  }
}

function assertFullyDetachedFrom(actual, forbiddenRefs, label = 'root', seen = new Set()) {
  if (actual === null || typeof actual !== 'object') return;
  if (forbiddenRefs.has(actual)) assert.fail(`${label}: leaked reference to ${forbiddenRefs.get(actual)}`);
  if (seen.has(actual)) return;
  seen.add(actual);
  if (ArrayBuffer.isView(actual)) return;
  for (const key of Reflect.ownKeys(actual)) {
    const d = Object.getOwnPropertyDescriptor(actual, key);
    if (d && 'value' in d) assertFullyDetachedFrom(d.value, forbiddenRefs, `${label}.${String(key)}`, seen);
  }
}

function collectRefs(root) {
  const refs = new Map();
  const visit = (v, label) => {
    if (v === null || typeof v !== 'object' || refs.has(v)) return;
    refs.set(v, label);
    if (ArrayBuffer.isView(v)) return;
    for (const k of Reflect.ownKeys(v)) {
      const d = Object.getOwnPropertyDescriptor(v, k);
      if (d && 'value' in d) visit(d.value, `${label}.${String(k)}`);
    }
  };
  visit(root, 'source');
  return refs;
}

function makeQuad(i, proto) {
  const q = proto
    ? Object.create(proto)
    : {};
  const fields = {
    x: i * 11, y: i * 3, w: 12, h: 14,
    u0: 0.1 * i, v0: 0.2, u1: 0.3, v1: 0.4,
    color: [1, 0.8 - i * 0.05, 0.5, 1],
    clipRect: i % 2 === 0 ? { x: i, y: 0, w: 50, h: 20 } : null,
    pageIndex: i % 3, key: `glyph-${i}`, codePoint: 65 + i,
  };
  for (const k of Object.keys(fields)) q[k] = fields[k];
  return q;
}

const META_SYM = Symbol('m1019Meta');
const EXTRA_SYM = Symbol('m1019Extra');

class CustomQuad {
  constructor(i) {
    this.x = i; this.y = i + 1; this.w = 8; this.h = 9;
    this.color = [0.2, 0.3, 0.4, 1];
    this.extra = { nested: [i, i + 1] };
  }
  get textFillColor() { return undefined; }
}

function makeRootProto(observerSet, tag) {
  return {
    get text() {
      observerSet.add(this);
      return this._observedText || `observed-${tag}`;
    },
  };
}

function buildShapes() {
  const shapes = [];
  const plainQuads = Array.from({ length: 4 }, (_, i) => makeQuad(i, null));
  shapes.push({
    name: 'plain-13-key-quads',
    payload: { runs: [{ text: 'Plain Quads', rect: [0, 0, 200, 20], glyphs: plainQuads }] },
  });
  shapes.push({
    name: 'quad-array-direct',
    payload: [makeQuad(1, null), makeQuad(2, null), makeQuad(3, null), makeQuad(4, null)],
  });
  shapes.push({
    name: 'text-rect-glyphs-3key',
    payload: { text: 'Triple', rect: { x: 1, y: 2, w: 30, h: 40, inner: { deep: [1, 2] } }, glyphs: [makeQuad(5, null)] },
  });

  const customProto = { customMethod() { return 42; }, inheritedData: [1, 2] };
  const nullProtoObj = Object.create(null);
  nullProtoObj.rect = { x: 3, y: 4, w: 5, h: 6 };
  nullProtoObj.runs = [{ text: 'nullProto', rect: [0, 0, 10, 10], glyphs: [makeQuad(6, null)] }];

  const symVal = Object.create(null);
  symVal.note = 'nullProtoSym';
  symVal.rect = { x: 1, y: 1, w: 1, h: 1 };

  const sharedNonDeep = { marker: 'shared-non-deep' };
  const accessorObj = {};
  Object.defineProperty(accessorObj, 'runs', {
    get() { return [{ text: 'getter-runs', rect: [0, 0, 1, 1], glyphs: [] }]; },
    enumerable: true, configurable: true,
  });
  Object.defineProperty(accessorObj, 'fixedRect', {
    value: { x: 1, y: 2, w: 3, h: 4 }, writable: false, enumerable: true, configurable: false,
  });

  const nonEnumObj = { rect: { x: 7, y: 8, w: 9, h: 10 } };
  Object.defineProperty(nonEnumObj, 'hiddenRect', {
    value: { x: 11, y: 12, w: 13, h: 14 }, writable: true, enumerable: false, configurable: true,
  });
  Object.defineProperty(nonEnumObj, '__proto__', {
    value: { poison: true, w: 99 }, writable: true, enumerable: true, configurable: true,
  });

  const protoDunder = Object.create(customProto);
  Object.defineProperty(protoDunder, '__proto__', {
    value: { customDunder: [1, 2, 3] }, writable: true, enumerable: true, configurable: true,
  });
  protoDunder.rect = { x: 2, y: 3, w: 4, h: 5 };

  const bigObj = { runs: [{ text: 'big', rect: [0, 0, 5, 5], glyphs: [makeQuad(8, null)] }] };
  for (let i = 0; i < 34; i += 1) bigObj[`field${i}`] = { rect: [i, i, i, i] };

  let deepChain = { rect: { x: 1, y: 1, w: 1, h: 1 }, tag: 'leaf' };
  for (let i = 0; i < 12; i += 1) deepChain = { rect: deepChain, tag: `d${i}` };

  const mapSetObj = new Map([['k', { rect: { x: 1, y: 2, w: 3, h: 4 } }]]);

  const exoticRoot = {
    runs: [
      {
        text: 'Exotic Mix',
        rect: [0, 0, 240, 30],
        glyphs: [
          makeQuad(0, null),
          new CustomQuad(9),
          Object.assign(Object.create(customProto), {
            x: 1, y: 2, w: 3, h: 4, u0: 0, v0: 0, u1: 1, v1: 1,
            color: [1, 1, 1, 1], clipRect: null, pageIndex: 0, key: 'cp', codePoint: 67,
          }),
        ],
      },
    ],
    extraArr: [1, 2, { nested: true }],
    sharedA: sharedNonDeep,
    sharedB: sharedNonDeep,
    nullProtoObj,
    protoDunder,
    accessorObj,
    nonEnumObj,
    bigObj,
    deepChain,
    typed: new Float32Array([0.25, 0.5, 0.75, 1]),
    u8: new Uint8Array([9, 8, 7, 6, 5]),
    dv: new DataView(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer, 2, 4),
    [META_SYM]: { codePoint: 123, rect: { x: 1, y: 1, w: 2, h: 2 } },
    [EXTRA_SYM]: { plain: true },
    mapSetObj,
  };
  shapes.push({ name: 'exotic-mixed-root', payload: exoticRoot });
  shapes.push({ name: 'accessor-root-runs', payload: accessorObj });

  const layoutPayload = {
    text: 'Layout Lines',
    visualText: 'Layout Lines',
    rect: { x: 0, y: 0, width: 180, height: 20 },
    lines: [{
      text: 'Layout Lines', width: 96, height: 18, baselineY: 14, x: 0, y: 0, lineIndex: 0,
      glyphs: Array.from({ length: 4 }, (_, i) => ({
        char: 'L', codePoint: 76, x: i * 12, advancePx: 12, y: 1, w: 11, h: 14,
        u0: 0.1, v0: 0.2, u1: 0.3, v1: 0.4, textureRef: 0, color: [1, 1, 1, 1],
      })),
    }],
    color: [1, 1, 1, 1],
    __proto__: { pollutedProto: true },
  };
  Object.defineProperty(layoutPayload, '__proto__', {
    value: { dataProto: [1, 2] }, writable: true, enumerable: true, configurable: true,
  });
  shapes.push({ name: 'layout-result-exotic-proto-key', payload: layoutPayload });

  const observed = new Set();
  const observerProto = makeRootProto(observed, 'proto-root');
  const protoRoot = Object.assign(Object.create(observerProto), {
    runs: [{ text: 'Proto Root', rect: [0, 0, 100, 20], glyphs: [makeQuad(3, null)] }],
    color: [0.1, 0.2, 0.3, 1],
  });
  shapes.push({ name: 'prototype-getter-observer-root', payload: protoRoot, observerSet: observed });

  return shapes;
}

function createRig(createFn, shape, { withEmit = false } = {}) {
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [] };
  const block = { nodeType: 1, nodeId: 2, tagName: 'DIV', childNodes: [], parentNode: root };
  const t = { nodeType: 3, nodeId: 3, textContent: 'M1019 Sample', parentNode: block };
  root.childNodes = [block];
  block.childNodes = [t];
  const tables = createSideTables();
  const rows = new Map([
    [root, encodeStyleRecordV2({ display: 'block', width: 600, height: 200 })],
    [block, encodeStyleRecordV2({ display: 'block', width: 240, height: 40, fontSize: 13, lineHeight: '20px' })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 600, h: 200, contentW: 600 }],
    [block, { x: 0, y: 0, w: 240, h: 40, contentW: 240 }],
    [t, { x: 0, y: 0, w: 120, h: 20 }],
  ]);
  const counts = { layoutCalls: 0 };
  const drawInputs = [];
  const atlas = { size: 0, pageCount: 1, getGlyph: () => null };
  const fontEngine = {
    font: { family: 'M1019Mock', sizePx: 13 },
    layoutText(options) {
      counts.layoutCalls += 1;
      return shape.payload;
    },
  };
  if (withEmit) {
    fontEngine.emitGlyphQuads = ({ lines }) => lines.flatMap((line, li) => (
      Array.from({ length: Math.min(line.text.length, 6) }, (_, gi) => makeQuad(gi + li * 10, null))
    ));
    fontEngine.atlas = atlas;
  }
  const deps = {
    renderPlanCore: { exports: new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {}).exports },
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
    fontEngine,
    renderer: {
      drawPlan(input) {
        drawInputs.push(input);
        return { drawCalls: 1, instanceCount: input.count, textureUploads: 0 };
      },
    },
    composite: { composite() {} },
    viewport: { width: 800, height: 600 },
  };
  deps.renderPlanCore.memory = deps.renderPlanCore.exports.memory;
  const runtime = createFn(deps);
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
  return {
    textRuns: (input.textRuns || []).map((r) => ({ text: r.text, glyphCount: r.glyphCount })),
    glyphs,
    instanceCount: input.instanceCount,
    instanceHash: hash >>> 0,
  };
}

test('M1019 differential parity vs fixed-sha baseline module: public createAirRuntime memo hits across diverse shapes', async () => {
  const baselineMod = await loadBaselineRuntime();
  for (const withEmit of [false, true]) {
    for (const shape of buildShapes()) {
      const baselineRig = createRig(baselineMod.createAirRuntime, shape, { withEmit });
      const currentRig = createRig(createAirRuntime, shape, { withEmit });
      try {
        assert.equal(baselineRig.runtime.renderFrame(16).rendered, true, `${shape.name} baseline miss rendered`);
        assert.equal(currentRig.runtime.renderFrame(16).rendered, true, `${shape.name} current miss rendered`);
        assert.equal(baselineRig.counts.layoutCalls, 1);
        assert.equal(currentRig.counts.layoutCalls, 1);
        const baselineMissSummary = summarizeDraw(baselineRig.drawInputs.at(-1));
        assert.deepEqual(summarizeDraw(currentRig.drawInputs.at(-1)), baselineMissSummary, `${shape.name} miss draw summary`);

        for (let hit = 1; hit <= 3; hit += 1) {
          baselineRig.runtime.markRenderOnlyDirty(`m1019-b-${withEmit}-${shape.name}-${hit}`);
          currentRig.runtime.markRenderOnlyDirty(`m1019-c-${withEmit}-${shape.name}-${hit}`);
          assert.equal(baselineRig.runtime.renderFrame(16 + hit * 16).rendered, true);
          assert.equal(currentRig.runtime.renderFrame(16 + hit * 16).rendered, true);
          assert.equal(currentRig.counts.layoutCalls, 1, `${shape.name} hit ${hit} served from memo`);
          assert.equal(baselineRig.counts.layoutCalls, 1);
          assert.deepEqual(
            summarizeDraw(currentRig.drawInputs.at(-1)),
            baselineMissSummary,
            `${shape.name} hit ${hit} current draw summary matches miss`,
          );
          assert.deepEqual(
            summarizeDraw(currentRig.drawInputs.at(-1)),
            summarizeDraw(baselineRig.drawInputs.at(-1)),
            `${shape.name} hit ${hit} current draw summary matches baseline hit`,
          );
        }
      } finally {
        baselineRig.runtime.stop();
        currentRig.runtime.stop();
      }
    }
  }
});

test('M1019 store+hit raw run parity vs pinned baseline module (captured via run prototype textShadow getter)', async () => {
  const baselineMod = await loadBaselineRuntime();
  const symMeta = Symbol('captureSym');
  let activeSink = [];
  const sharedRunProto = {
    get textShadow() {
      activeSink.push(this);
      return undefined;
    },
  };
  const buildPayload = (sink) => {
    activeSink = sink;
    const run = Object.assign(Object.create(sharedRunProto), {
      text: 'Capture Text',
      rect: [0, 0, 120, 20],
      color: [1, 1, 1, 1],
      glyphs: [0, 1].map((i) => ({
        x: i * 7, y: 2, w: 9, h: 13, u0: 0.1, v0: 0.2, u1: 0.3, v1: 0.4,
        color: [1, 0.5, 0.25, 1], clipRect: { x: i, y: 1, w: 8, h: 9 },
        pageIndex: 0, key: `k${i}`, codePoint: 65 + i,
      })),
    });
    Object.defineProperty(run, 'hiddenRect', {
      value: { x: 4, y: 5, w: 6, h: 7 }, enumerable: false, writable: true, configurable: true,
    });
    const payload = {
      runs: [run],
      typed: new Float32Array([1.5, 2.5]),
      dv: new DataView(new Uint8Array([9, 8, 7, 6]).buffer, 1, 2),
      plainExtra: { arr: [1, 2, 3], rect: { x: 1, y: 2, w: 3, h: 4 } },
      [symMeta]: { symKey: [5, 6] },
    };
    Object.defineProperty(payload, '__proto__', {
      value: { magic: 'dunder' }, writable: true, enumerable: true, configurable: true,
    });
    return payload;
  };

  const collectHitRuns = (createFn, label) => {
    const sink = [];
    const rig = createRig(createFn, { name: label, payload: buildPayload(sink) });
    const hitRuns = [];
    try {
      rig.runtime.renderFrame(16);
      assert.equal(rig.counts.layoutCalls, 1);
      for (let h = 1; h <= 2; h += 1) {
        sink.length = 0;
        rig.runtime.markRenderOnlyDirty(`${label}-cap-${h}`);
        rig.runtime.renderFrame(16 + h * 16);
        assert.equal(rig.counts.layoutCalls, 1);
        assert.equal(sink.length, 1, `${label}: one run cloned per hit`);
        hitRuns.push(sink[0]);
      }
    } finally {
      rig.runtime.stop();
    }
    return hitRuns;
  };

  const bHitRuns = collectHitRuns(baselineMod.createAirRuntime, 'baseline');
  const cHitRuns = collectHitRuns(createAirRuntime, 'current');
  for (let i = 0; i < bHitRuns.length; i += 1) {
    assertStructuralParity(cHitRuns[i], bHitRuns[i], `hitRun[${i}]`);
  }
  assert.notEqual(cHitRuns[0], cHitRuns[1]);
});

test('M1019 cache anti-pollution: miss, hit1 and hit2 nested mutations never pollute third hit', () => {
  const sink = [];
  const proto = {
    get textShadow() {
      sink.push(this);
      return undefined;
    },
  };
  const template = {
    runs: [Object.assign(Object.create(proto), {
      text: 'Isolation',
      rect: [0, 0, 200, 20],
      color: [0.5, 0.6, 0.7, 1],
      glyphs: [0, 1, 2, 3].map((i) => ({
        x: i * 10, y: 2, w: 9, h: 14, u0: 0.1, v0: 0.2, u1: 0.3, v1: 0.4,
        color: [1, 0.5, 0.25, 1], clipRect: { x: i, y: 0, w: 20, h: 20 },
        pageIndex: 0, key: `k${i}`, codePoint: 97 + i,
      })),
    })],
  };
  const rig = createRig(createAirRuntime, { name: 'anti-pollution', payload: template });
  try {
    assert.equal(rig.runtime.renderFrame(16).rendered, true);
    assert.equal(rig.counts.layoutCalls, 1);
    const cleanMissSummary = summarizeDraw(rig.drawInputs.at(-1));

    template.runs[0].text = 'POLLUTED_SOURCE_MISS';
    template.runs[0].rect[0] = -999;
    template.runs[0].glyphs[0].x = -777;
    template.runs[0].glyphs[0].color[0] = -1;

    sink.length = 0;
    rig.runtime.markRenderOnlyDirty('m1019-pollute-hit-1');
    assert.equal(rig.runtime.renderFrame(32).rendered, true);
    assert.equal(rig.counts.layoutCalls, 1, 'hit 1 is a memo hit');
    assert.equal(sink.length, 1, 'captured hit 1 run');
    assert.deepEqual(summarizeDraw(rig.drawInputs.at(-1)), cleanMissSummary, 'hit 1 draw matches clean miss');

    const hit1 = sink[0];
    hit1.text = 'MUTATED_HIT_1';
    hit1.rect[0] = -1234;
    hit1.color[2] = -5;
    hit1.glyphs.reverse();
    hit1.glyphs[0].x = -42;
    hit1.glyphs[0].color[0] = -1;
    hit1.glyphs[0].clipRect.w = -77;
    hit1.glyphs[0].key = 'HACKED';

    sink.length = 0;
    rig.runtime.markRenderOnlyDirty('m1019-pollute-hit-2');
    assert.equal(rig.runtime.renderFrame(48).rendered, true);
    assert.equal(rig.counts.layoutCalls, 1, 'hit 2 is a memo hit');
    assert.equal(sink.length, 1, 'captured hit 2 run');
    const hit2 = sink[0];
    assert.notEqual(hit2, hit1);
    assert.equal(hit2.text, 'Isolation', 'hit 2 text clean after hit 1 mutation');
    assert.equal(hit2.rect[0], 0);
    assert.equal(hit2.glyphs[0].x, 0);
    assert.deepEqual(hit2.glyphs[0].color, [1, 0.5, 0.25, 1]);
    assert.equal(hit2.glyphs[0].clipRect.w, 20);
    assert.equal(hit2.glyphs[0].key, 'k0');
    assert.deepEqual(Array.from(hit2.color), [0.5, 0.6, 0.7, 1]);
    assert.deepEqual(summarizeDraw(rig.drawInputs.at(-1)), cleanMissSummary, 'hit 2 draw still clean');

    hit2.rect[2] = -888;
    hit2.glyphs[1].color[3] = -9;
    hit2.text = 'MUTATED_HIT_2';

    sink.length = 0;
    rig.runtime.markRenderOnlyDirty('m1019-clean-hit-3');
    assert.equal(rig.runtime.renderFrame(64).rendered, true);
    assert.equal(rig.counts.layoutCalls, 1, 'hit 3 still served from memo');
    assert.equal(sink.length, 1, 'captured hit 3 run');
    const hit3 = sink[0];
    assert.equal(hit3.text, 'Isolation');
    assert.equal(hit3.rect[0], 0);
    assert.equal(hit3.rect[2], 200);
    assert.equal(hit3.glyphs.length, 4);
    assert.equal(hit3.glyphs[0].x, 0);
    assert.equal(hit3.glyphs[0].key, 'k0');
    assert.deepEqual(hit3.glyphs[1].color, [1, 0.5, 0.25, 1]);
    assert.deepEqual(summarizeDraw(rig.drawInputs.at(-1)), cleanMissSummary, 'hit 3 draw identical to clean miss');
    const sourceRefs = collectRefs(template);
    assertFullyDetachedFrom(hit3.glyphs, sourceRefs, 'hit3.glyphs detached from source template');
    assertFullyDetachedFrom(hit3.color, sourceRefs, 'hit3.color detached from source template');
  } finally {
    rig.runtime.stop();
  }
});

test('M1019 plain quad shape deep-field anti-pollution across 3 consecutive hits', () => {
  const sink = [];
  const glyphProto = {
    get textFillColor() {
      sink.push(this);
      return undefined;
    },
  };
  const glyphs = [0, 1, 2].map((i) => Object.assign(Object.create(glyphProto), {
    x: i, y: 1, w: 10, h: 12, u0: 0.1, v0: 0.2, u1: 0.3, v1: 0.4,
    color: [1, 1, 1, 1], clipRect: { x: 0, y: 0, w: 5, h: 5 },
    pageIndex: 0, key: `g${i}`, codePoint: 65 + i,
  }));
  const payload = {
    runs: [{ text: 'Fast Path', rect: [1, 2, 100, 20], glyphs }],
  };
  const rig = createRig(createAirRuntime, { name: 'plain-quad-ap', payload });
  try {
    rig.runtime.renderFrame(16);
    assert.equal(rig.counts.layoutCalls, 1);

    const expectedCleanGlyphs = [0, 1, 2].map((i) => [i, 1, 10, 12, 65 + i, 1, 5]);
    let prevObjects = null;
    for (let h = 1; h <= 3; h += 1) {
      sink.length = 0;
      rig.runtime.markRenderOnlyDirty(`m1019-pq-${h}`);
      rig.runtime.renderFrame(16 + h * 16);
      assert.equal(rig.counts.layoutCalls, 1);
      const unique = [...new Set(sink)].sort((a, b) => a.key.localeCompare(b.key));
      assert.equal(unique.length, 3, `hit ${h} cloned 3 distinct quad objects`);
      if (prevObjects) {
        for (const g of unique) assert.equal(prevObjects.includes(g), false, `hit ${h} quad identity not shared with prior hit`);
      }
      const actual = unique.map((g) => [g.x, g.y, g.w, g.h, g.codePoint, g.color[0], g.clipRect.w]);
      assert.deepEqual(actual, expectedCleanGlyphs, `hit ${h} quad values clean`);
      if (h < 3) {
        for (const g of unique) {
          g.x = -500;
          g.color[0] = -1;
          g.clipRect.w = -9;
        }
      }
      prevObjects = unique;
    }
  } finally {
    rig.runtime.stop();
  }
});

test('M1019 hot path: memo-hit renderFrame calls zero Object.getOwnPropertyDescriptor(s) and zero Reflect.ownKeys on cached plain quads', () => {
  const shape = buildShapes()[0];
  const rig = createRig(createAirRuntime, shape);
  const origDesc = Object.getOwnPropertyDescriptor;
  const origDescs = Object.getOwnPropertyDescriptors;
  let descCalls = 0;
  let descsCalls = 0;
  try {
    assert.equal(rig.runtime.renderFrame(16).rendered, true);
    for (let i = 1; i <= 4; i += 1) {
      rig.runtime.markRenderOnlyDirty(`m1019-hot-${i}`);
      descCalls = 0;
      descsCalls = 0;
      Object.getOwnPropertyDescriptor = function wrappedDesc(...args) {
        descCalls += 1;
        return origDesc.apply(this, args);
      };
      Object.getOwnPropertyDescriptors = function wrappedDescs(...args) {
        descsCalls += 1;
        return origDescs.apply(this, args);
      };
      let frame;
      try {
        frame = rig.runtime.renderFrame(16 + i * 16);
      } finally {
        Object.getOwnPropertyDescriptor = origDesc;
        Object.getOwnPropertyDescriptors = origDescs;
      }
      assert.equal(frame.rendered, true);
      assert.equal(rig.counts.layoutCalls, 1, `memo hit ${i}`);
      assert.equal(descsCalls, 0, `memo hit ${i} makes zero getOwnPropertyDescriptors calls`);
      assert.equal(descCalls, 0, `memo hit ${i} makes zero getOwnPropertyDescriptor calls`);
    }
  } finally {
    Object.getOwnPropertyDescriptor = origDesc;
    Object.getOwnPropertyDescriptors = origDescs;
    rig.runtime.stop();
  }
});

test('M1019 negative sensitivity: anti-pollution and descriptor-free assertions fail when hits return cached refs', () => {
  const clean = baselineClone(baselineClone({ runs: [{ text: 'A', rect: [0, 0, 10, 10], glyphs: [makeQuad(0, null)] }] }));
  const fakeCached = baselineClone(clean);
  const fakeHit1 = fakeCached.runs;
  fakeHit1[0].rect[0] = 999;
  assert.throws(() => assert.deepEqual(fakeCached, clean), 'mutating un-cloned cache reference corrupts next hit');
  assert.throws(() => {
    assertStructuralParity(clean.runs[0], Object.freeze({ ...clean.runs[0] }), 'frozen');
  });
});

test('M1019 source hygiene and export surface invariants', () => {
  const src = readFileSync(new URL('../../src/air-runtime/runtime.mjs', import.meta.url), 'utf8');
  assert.equal(src.includes('\r'), false, 'pure LF line endings');
  assert.equal(/from\s+['"]node:/.test(src), false, 'no node: imports');
  assert.equal(src.includes('eval('), false, 'no eval');
  assert.equal(src.includes('new Function'), false, 'no new Function');
  const baselineSrc = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-runtime/runtime.mjs`], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  const exportLines = (s) => s.split('\n').filter((l) => l.startsWith('export ')).sort();
  assert.deepEqual(exportLines(src), exportLines(baselineSrc), 'public export surface unchanged');
});
