import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as currentExports from '../../src/air-contracts/style-side-tables-kernel-codec.mjs';
import {
  decodeSct1ContentTable,
  decodeSideTables,
  decodeStyleCustomPropsTable,
  decodeStyleExtrasTable,
  decodeUst1SideTables,
  STYLE_KERNEL_SCT1_HEADER_BYTES,
  STYLE_KERNEL_SCT1_ROW_BYTES,
  STYLE_KERNEL_SCX1_HEADER_BYTES,
  STYLE_KERNEL_SCX1_ROW_BYTES,
  STYLE_KERNEL_SCR1_ENTRY_BYTES,
  STYLE_KERNEL_SCR1_HEADER_BYTES,
  STYLE_KERNEL_SST1_STRING_POOLS,
  STYLE_KERNEL_SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES,
  STYLE_KERNEL_SST1_VERSION,
  STYLE_KERNEL_SIDE_TABLE_COUNT,
  STYLE_KERNEL_SST1_GRID_LINE_NAMES_POOL,
} from '../../src/air-contracts/style-side-tables-kernel-codec.mjs';
import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';

const BASELINE_SHA = '59f966d4744a5747b04e895d41c37f916d8f128d';
const SOURCE_REL = 'src/air-contracts/style-side-tables-kernel-codec.mjs';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const HOOK_NAMES = [
  'cloneSideCodecValue',
  'memoizeSideCodec',
];

async function loadCodecVariant(source) {
  const moduleUrl = new URL(`../../${SOURCE_REL}`, import.meta.url);
  const rewritten = source.replace(
    /from\s+(['"])(\.{1,2}\/[^'"]+)\1/g,
    (_, quote, specifier) => `from ${quote}${new URL(specifier, moduleUrl).href}${quote}`,
  ) + `\nexport const __cloneOptHooks = { ${HOOK_NAMES.join(', ')} };\n`;
  return import(`data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`);
}

const baselineSource = execFileSync('git', ['show', `${BASELINE_SHA}:${SOURCE_REL}`], {
  cwd: ROOT,
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
});
const currentDiskSource = readFileSync(new URL(`../../${SOURCE_REL}`, import.meta.url), 'utf8');
const baselineMod = await loadCodecVariant(baselineSource);
const currentMod = await loadCodecVariant(currentDiskSource);
const baselineHooks = baselineMod.__cloneOptHooks;
const currentHooks = currentMod.__cloneOptHooks;

function createWriter() {
  const out = [];
  const u8 = (v) => out.push(v & 0xff);
  const u32 = (v) => out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  const f64 = (v) => {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setFloat64(0, v, true);
    out.push(...new Uint8Array(buf));
  };
  const bool = (v) => u8(v ? 1 : 0);
  const color = (r, g, b, a) => { f64(r); f64(g); f64(b); f64(a); };
  const len = (value, unit, pxTerm) => {
    f64(value);
    u32(unit);
    bool(pxTerm !== undefined);
    if (pxTerm !== undefined) f64(pxTerm);
  };
  const axis = (kind, keyword, unit, value, pxTerm) => {
    u32(kind);
    u32(keyword);
    u32(unit);
    f64(value);
    bool(pxTerm !== undefined);
    if (pxTerm !== undefined) f64(pxTerm);
  };
  const str = (s) => {
    u32(s.length);
    for (let i = 0; i < s.length; i += 1) {
      const c = s.charCodeAt(i);
      u8(c & 0xff);
      u8((c >>> 8) & 0xff);
    }
  };
  return { out, u8, u32, f64, bool, color, len, axis, str };
}

function emptySst1Fixture() {
  const poolCountOffset = 12 + STYLE_KERNEL_SIDE_TABLE_COUNT * 4;
  const bytes = new Uint8Array(poolCountOffset + 4 + 16);
  bytes.set([0x53, 0x53, 0x54, 0x31], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(4, STYLE_KERNEL_SST1_VERSION, true);
  view.setUint32(8, STYLE_KERNEL_SIDE_TABLE_COUNT, true);
  view.setUint32(poolCountOffset, 4, true);
  return bytes;
}

function richSst1Fixture() {
  const w = createWriter();
  const { u32, f64, bool, color, len, axis, str } = w;
  w.out.push(0x53, 0x53, 0x54, 0x31);
  u32(STYLE_KERNEL_SST1_VERSION);
  u32(STYLE_KERNEL_SIDE_TABLE_COUNT);

  u32(2);
  for (let i = 0; i < 2; i += 1) {
    u32(1 + i);
    f64(45 + i);
    u32(1);
    len(50, 2, 10);
    len(50, 2);
    len(0, 0);
    len(100, 2);
    u32(i);
    u32(i === 0 ? 3 : 0);
    len(80, 2, 5);
    len(60, 2);
    u32(3);
    for (let s = 0; s < 3; s += 1) {
      len(s * 50, 2);
      color(s * 0.2, 0.5, 1 - s * 0.25, 1);
    }
  }

  u32(2);
  for (let i = 0; i < 2; i += 1) {
    u32(1 + i);
    u32(1);
    u32(1);
    u32(2);
    for (let l = 0; l < 2; l += 1) {
      f64(1.5 + l);
      f64(-2.25);
      f64(4 + i);
      f64(0.5);
      color(0.1 * l, 0.2, 0.3, 0.75);
      bool(l === 1);
    }
  }

  u32(1);
  for (let k = 0; k < 6; k += 1) f64(k === 0 || k === 3 ? 1 : 0);
  len(0, 0);
  len(0, 2);
  len(10, 1, 12);
  f64(25);
  f64(-10);
  f64(1.5);
  f64(-2.5);
  len(500, 1, 20);

  u32(1);
  u32(1);
  u32(0);
  u32(3);
  for (let p = 0; p < 3; p += 1) {
    len(p * 25, 2, p);
    len(100 - p * 25, 2);
  }
  len(4, 1);
  len(4, 1, 4);
  len(4, 1);
  len(4, 1);
  u32(2);
  len(5, 1);
  len(6, 2);
  u32(1);
  len(7, 1);
  for (let a = 0; a < 5; a += 1) axis(a % 3, a === 0 ? 2 : 0, 1, a * 10, a % 2 === 0 ? a : undefined);
  f64(0.2);
  f64(0.3);
  f64(0.5);
  f64(0.6);

  for (let t = 0; t < 2; t += 1) {
    u32(2);
    for (let r = 0; r < 2; r += 1) {
      u32(3);
      for (let s = 0; s < 3; s += 1) {
        u32(s === 2 ? 12 : 1 + s);
        f64(1.25 + s);
        u32(s === 2 ? 0 : 1);
        u32(0);
        f64(0.5);
        f64(1.5);
        f64(2.5);
        color(0.25, 0.5, 0.75, 1);
      }
    }
  }

  u32(1);
  u32(2);
  for (let l = 0; l < 2; l += 1) {
    u32(l);
    color(0.9, 0.8, 0.7, 1);
    u32(0);
    u32(1);
    u32(1);
    len(100, 2);
    len(50, 2, 12);
    axis(0, 1, 0, 0);
    axis(1, 0, 2, 30, 4);
    u32(1);
    u32(0);
    u32(2);
    u32(1);
    u32(0);
  }

  const track = (kind, value, min, nameIds, children) => {
    u32(kind);
    u32(1);
    f64(value);
    bool(true);
    f64(1);
    u32(0);
    u32(1);
    bool(Boolean(min));
    if (min) track(1, 20, null, [], []);
    bool(false);
    bool(false);
    u32(children.length);
    for (const c of children) track(c.kind, c.value, null, [], []);
    u32(nameIds.length);
    for (const id of nameIds) u32(id);
  };
  const trackList = (nodes) => {
    u32(nodes.length);
    for (const n of nodes) track(n.kind, n.value, n.min, n.nameIds || [], n.children || []);
  };
  const line = (kind, value, name) => { u32(kind); u32(value); u32(name); };
  u32(1);
  u32(1);
  trackList([{ kind: 2, value: 1, min: true, nameIds: [1, 2], children: [{ kind: 1, value: 30 }] }]);
  trackList([]);
  trackList([{ kind: 3, value: 2, nameIds: [2] }]);
  u32(1);
  line(1, 1, 1);
  line(2, 0, 2);
  line(0, 1, 0);
  line(1, -1, 0);
  u32(0);
  trackList([]);
  trackList([{ kind: 0, value: 0, nameIds: [] }]);

  u32(2);
  for (let r = 0; r < 2; r += 1) {
    u32(2);
    for (let e = 0; e < 2; e += 1) {
      u32(e);
      u32(1);
      u32(2);
      f64(0.5);
      f64(0.1);
      u32(2);
      u32(0);
      f64(0.4);
      f64(0.0);
      f64(0.2);
      f64(1.0);
      u32(0);
      u32(0);
      u32(0);
      f64(1);
      u32(0);
      u32(1);
      u32(0);
      const stops = e === 0 ? [0, 0.5, 1] : [];
      u32(stops.length);
      for (const s of stops) f64(s);
    }
  }

  u32(2);
  for (let r = 0; r < 2; r += 1) {
    bool(r === 0);
    f64(1.25);
    color(0.1, 0.2, 0.3, 1);
    bool(true);
    color(0.4, 0.5, 0.6, 1);
    u32(3);
    u32(1);
    u32(1);
    u32(2);
    u32(1);
    u32(1);
    if (r === 1) {
      u32(3);
      f64(40);
      f64(12);
    } else {
      u32(0);
    }
  }

  u32(1);
  u32(1);
  u32(1);
  len(8, 1);
  len(8, 1, 3);
  u32(2);
  u32(1);
  u32(1);

  u32(2);
  for (let i = 0; i < 2; i += 1) {
    u32(1 + i);
    f64(640);
    f64(480);
    u32(1);
    axis(0, 1, 0, 0);
    axis(1, 0, 2, 50, 8);
  }

  u32(STYLE_KERNEL_SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES);
  const pools = {
    resources: ['hero.png', `${'长'.repeat(1500)}end😀`],
    fontFamilies: ['Inter'],
    keyframes: ['fadeIn'],
    properties: ['opacity'],
    [STYLE_KERNEL_SST1_GRID_LINE_NAMES_POOL]: ['main', 'sidebar'],
  };
  for (const poolName of STYLE_KERNEL_SST1_STRING_POOLS) {
    const pool = pools[poolName];
    u32(pool.length);
    for (const s of pool) str(s);
  }
  const gridNames = pools[STYLE_KERNEL_SST1_GRID_LINE_NAMES_POOL];
  u32(gridNames.length);
  for (const s of gridNames) str(s);
  return Uint8Array.from(w.out);
}

function richUst1Fixture(canonical = false) {
  const len = (value, unit) => ({ value, unit });
  const axis = (kind, keyword, unit, value) => ({ kind, keyword, unit, value });
  const track = (overrides = {}) => ({
    kind: 2,
    unit: 1,
    value: 120,
    pxTerm: 0,
    countKind: 0,
    count: 0,
    min: null,
    max: null,
    fitValue: null,
    tracks: [],
    nameIds: [],
    ...overrides,
  });
  const entry = (overrides = {}) => ({
    entryKind: 1,
    keyframesRef: 3,
    propertyId: 0,
    duration: 1,
    delay: 0.25,
    easingKind: 2,
    easingKeyword: 0,
    bezierX1: 0.25,
    bezierY1: 0.1,
    bezierX2: 0.25,
    bezierY2: 1,
    stepsCount: 0,
    stepsPosition: 0,
    iterationKind: 1,
    iterationCount: 3,
    direction: 1,
    fillMode: 3,
    playState: 1,
    easingStops: [],
    ...overrides,
  });
  const tables = createSideTables();
  tables.gradients.push({
    kind: 1,
    angle: len(90, 1),
    center: { x: len(50, 2), y: len(50, 2) },
    end: { x: len(0, 0), y: len(0, 0) },
    shape: 0,
    sizeKind: 0,
    sizeX: len(0, 0),
    sizeY: len(0, 0),
    stops: [
      { offset: len(0, 2), color: [1, 0, 0, 1] },
      { offset: len(100, 2), color: [0, 0, 1, 1] },
    ],
  });
  tables.shadows.push({
    target: 3,
    boxLayers: 1,
    textLayers: 1,
    layers: [
      { offsetX: 1, offsetY: 2, blur: 3, spread: 0, color: [0, 0, 0, 0.5], inset: false },
      { offsetX: 2, offsetY: 3, blur: 4, spread: 1, color: [0.2, 0.3, 0.4, 0.6], inset: true },
    ],
  });
  tables.transforms.push({
    matrix: [1, 0, 0, 1, 0, 0],
    originX: len(0, 1),
    originY: len(0, 1),
    originZ: len(0, 1),
    translatePercentX: 0,
    translatePercentY: 0,
    translatePercentCrossX: 0,
    translatePercentCrossY: 0,
    perspective: len(0, 0),
  });
  tables.filters.push({ steps: [{ kind: 1, value: 4, resourceId: 0, shadowRef: 0, offsetX: 0, offsetY: 0, blur: 0, color: [0, 0, 0, 0] }] });
  tables.images.push({
    resourceId: 1,
    intrinsicWidth: 320,
    intrinsicHeight: 200,
    objectFit: 1,
    objectPositionX: axis(1, 5, 0, 0),
    objectPositionY: axis(2, 0, 2, 25),
  });
  tables.textExtras.push({
    hasTextStroke: false,
    textStrokeWidth: 0,
    textStrokeColor: [0, 0, 0, 0],
    hasTextFillColor: true,
    textFillColor: [0.1, 0.2, 0.3, 1],
    fontVariantNumericMask: 1,
    fontFamilyId: 2,
    fontStyle: 0,
    whiteSpace: 0,
    wordBreak: 0,
    overflowWrap: 0,
    flexBasisKind: 0,
    flexBasisValue: 0,
    flexBasisPxTerm: 0,
  });
  tables.animations.push({
    entries: [
      entry(),
      entry({ entryKind: 2, keyframesRef: 0, propertyId: 4, easingKind: 1, easingKeyword: 1, bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0, iterationKind: 0, iterationCount: 0, direction: 0, fillMode: 0, playState: 0 }),
    ],
  });
  tables.gridTracks.push({
    axis: 1,
    tracks: [
      track({ kind: 9, unit: 0, value: 0, nameIds: [5] }),
      track({ kind: 9, unit: 0, value: 0, nameIds: [5] }),
      track({ kind: 6, unit: 0, value: 0, min: track({ value: 100 }), max: track({ kind: 3, unit: 0, value: 1 }) }),
    ],
    columnTracks: [],
    rowTracks: [],
    columnStart: { kind: 3, value: 1, name: 5 },
    columnEnd: { kind: 0, value: 0, name: 0 },
    rowStart: { kind: 0, value: 0, name: 0 },
    rowEnd: { kind: 0, value: 0, name: 0 },
    autoFlow: 0,
    flags: 1,
    autoColumns: [],
    autoRows: [],
  });
  return encodeUst1(
    { tables, strings: ['hero.png', 'Inter', 'fadeIn', 'opacity', 'main'], styleCount: 3 },
    { canonical },
  );
}

function richSct1Fixture() {
  const strings = ['raw"quote', 'text\\value', 'url(http://x)'];
  const poolParts = [];
  for (const s of strings) {
    const bytes = Buffer.from(s, 'utf8');
    const header = Buffer.alloc(4);
    header.writeUInt32LE(bytes.length, 0);
    poolParts.push(header, bytes);
  }
  const pool = Buffer.concat(poolParts);
  const nodeCount = 5;
  const bytes = new Uint8Array(STYLE_KERNEL_SCT1_HEADER_BYTES + pool.length + nodeCount * STYLE_KERNEL_SCT1_ROW_BYTES);
  bytes.set([0x53, 0x43, 0x54, 0x31], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(4, 1, true);
  view.setUint32(8, nodeCount, true);
  view.setUint32(12, strings.length, true);
  view.setUint32(16, pool.length, true);
  view.setUint32(20, 0, true);
  bytes.set(pool, STYLE_KERNEL_SCT1_HEADER_BYTES);
  const rowBase = STYLE_KERNEL_SCT1_HEADER_BYTES + pool.length;
  const setRow = (i, kind, rawId, textId, codes) => {
    const o = rowBase + i * STYLE_KERNEL_SCT1_ROW_BYTES;
    view.setUint32(o, kind, true);
    view.setUint32(o + 4, rawId, true);
    view.setUint32(o + 8, textId, true);
    view.setUint32(o + 12, codes, true);
  };
  setRow(0, 0, 0, 0, 0);
  setRow(1, 1, 1, 2, 0);
  setRow(2, 4, 3, 3, 0x87654321);
  setRow(3, 2, 0, 0, 0x18);
  setRow(4, 3, 2, 1, 0x12345678);
  return bytes;
}

function richScx1Fixture() {
  const nodeCount = 2;
  const bytes = new Uint8Array(STYLE_KERNEL_SCX1_HEADER_BYTES + nodeCount * STYLE_KERNEL_SCX1_ROW_BYTES);
  bytes.set([0x53, 0x43, 0x58, 0x31], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(4, 1, true);
  view.setUint32(8, nodeCount, true);
  view.setUint32(12, 0, true);
  view.setUint32(16, 0, true);
  view.setUint32(20, 0, true);
  for (let i = 0; i < nodeCount; i += 1) {
    const base = STYLE_KERNEL_SCX1_HEADER_BYTES + i * STYLE_KERNEL_SCX1_ROW_BYTES;
    view.setUint32(base + 1 * 4, 6 + i, true);
    view.setUint32(base + 3 * 4, i, true);
    view.setUint32(base + 5 * 4, 1, true);
    view.setUint32(base + 9 * 4, 10 + i, true);
    view.setUint32(base + 10 * 4, 20, true);
    view.setUint32(base + 11 * 4, 30, true);
    view.setUint32(base + 12 * 4, 255, true);
    view.setUint32(base + 13 * 4, 1, true);
    view.setUint32(base + 14 * 4, 1, true);
    view.setUint32(base + 46 * 4, i === 0 ? 5 : 10, true);
    for (const slot of [6, 7, 8, 15, 16, 17, 21, 25, 26, 28, 30, 42, 43, 44, 45]) {
      view.setFloat32(base + slot * 4, slot + i * 0.5, true);
    }
  }
  return bytes;
}

function richScr1Fixture() {
  const entries = [
    { rowIndex: 0, name: '--alpha', value: 'red' },
    { rowIndex: 0, name: '--beta', value: '10px' },
    { rowIndex: 2, name: '--gamma', value: '' },
  ];
  const poolParts = [];
  const ids = new Map();
  const intern = (s) => {
    if (s === '') return 0;
    if (ids.has(s)) return ids.get(s);
    const id = ids.size + 1;
    ids.set(s, id);
    const b = Buffer.from(s, 'utf8');
    const h = Buffer.alloc(4);
    h.writeUInt32LE(b.length, 0);
    poolParts.push(h, b);
    return id;
  };
  const interned = entries.map((e) => ({ ...e, nameId: intern(e.name), valueId: intern(e.value) }));
  const pool = Buffer.concat(poolParts);
  const bytes = new Uint8Array(
    STYLE_KERNEL_SCR1_HEADER_BYTES + entries.length * STYLE_KERNEL_SCR1_ENTRY_BYTES + pool.length,
  );
  bytes.set([0x53, 0x43, 0x52, 0x31], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(4, 1, true);
  view.setUint32(8, entries.length, true);
  view.setUint32(12, ids.size, true);
  view.setUint32(16, pool.length, true);
  interned.forEach((e, i) => {
    const o = STYLE_KERNEL_SCR1_HEADER_BYTES + i * STYLE_KERNEL_SCR1_ENTRY_BYTES;
    view.setUint32(o, e.rowIndex, true);
    view.setUint32(o + 4, e.nameId, true);
    view.setUint32(o + 8, e.valueId, true);
  });
  bytes.set(pool, STYLE_KERNEL_SCR1_HEADER_BYTES + entries.length * STYLE_KERNEL_SCR1_ENTRY_BYTES);
  return bytes;
}

function collectFrozenFlags(root) {
  const out = [];
  const seen = new Set();
  const walk = (node) => {
    if (node === null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    out.push(Object.isFrozen(node));
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        if (i in node) walk(node[i]);
      }
    } else {
      for (const key of Object.keys(node)) walk(node[key]);
    }
  };
  walk(root);
  return out;
}

function assertAllUnfrozen(root, label) {
  const seen = new Set();
  const stack = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (value === null || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    assert.equal(Object.isFrozen(value), false, `${label}: cloned nodes must be unfrozen`);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        if (i in value) stack.push(value[i]);
      }
    } else {
      for (const key of Object.keys(value)) stack.push(value[key]);
    }
  }
  return seen.size;
}

const PUBLIC_DECODERS = [
  { name: 'decodeSideTables(SST1)', fn: decodeSideTables, baseFn: baselineMod.decodeSideTables, bytes: richSst1Fixture(), mutableDeep: true },
  { name: 'decodeSideTables(UST1)', fn: decodeSideTables, baseFn: baselineMod.decodeSideTables, bytes: richUst1Fixture(false), mutableDeep: true },
  { name: 'decodeUst1SideTables', fn: decodeUst1SideTables, baseFn: baselineMod.decodeUst1SideTables, bytes: richUst1Fixture(false), mutableDeep: true },
  { name: 'decodeSct1ContentTable', fn: decodeSct1ContentTable, baseFn: baselineMod.decodeSct1ContentTable, bytes: richSct1Fixture(), mutableDeep: true },
  { name: 'decodeStyleExtrasTable(SCX1)', fn: decodeStyleExtrasTable, baseFn: baselineMod.decodeStyleExtrasTable, bytes: richScx1Fixture(), mutableDeep: false },
  { name: 'decodeStyleCustomPropsTable(SCR1)', fn: decodeStyleCustomPropsTable, baseFn: baselineMod.decodeStyleCustomPropsTable, bytes: richScr1Fixture(), mutableDeep: false },
];

test('M1021 baseline sha export surface and public decode outputs match pinned baseline across cache hits', () => {
  const basePublicKeys = Object.keys(baselineMod).filter((k) => k !== '__cloneOptHooks').sort();
  assert.deepStrictEqual(Object.keys(currentMod).filter((k) => k !== '__cloneOptHooks').sort(), basePublicKeys);
  assert.deepStrictEqual(Object.keys(currentExports).sort(), basePublicKeys);

  for (const item of PUBLIC_DECODERS) {
    const expected = item.baseFn(item.bytes.slice());
    assert.deepStrictEqual(item.fn(item.bytes), expected, `${item.name} miss matches baseline`);
    for (let round = 0; round < 12; round += 1) {
      const out = item.fn(round % 2 === 0 ? item.bytes : item.bytes.slice());
      assert.deepStrictEqual(out, expected, `${item.name} hit #${round} deepStrictEqual baseline`);
      assert.deepStrictEqual(out, item.baseFn(item.bytes), `${item.name} hit #${round} deepStrictEqual baseline decode`);
      assert.deepStrictEqual(collectFrozenFlags(out), collectFrozenFlags(item.baseFn(item.bytes)));
      assert.equal(Object.isFrozen(out), false);
      if (item.mutableDeep) assert.ok(assertAllUnfrozen(out, item.name) >= 10);
    }
  }
});

test('M1021 consecutive decodes return distinct mutable references and cross-tamper never pollutes cache', () => {
  for (const item of PUBLIC_DECODERS) {
    const clean = item.baseFn(item.bytes);
    const first = item.fn(item.bytes);
    const second = item.fn(item.bytes);
    assert.notEqual(second, first, `${item.name}: consecutive decodes return distinct root references`);
    assert.deepStrictEqual(first, clean);
    assert.deepStrictEqual(second, clean);
    assert.deepStrictEqual(collectFrozenFlags(first), collectFrozenFlags(second));

    if (item.mutableDeep) {
      assert.notEqual(second.rows !== undefined ? second.rows : second.gradients, first.rows !== undefined ? first.rows : first.gradients);
      const tamper = (node, depth = 0) => {
        if (depth > 12) return;
        if (Array.isArray(node)) {
          for (let i = 0; i < node.length; i += 1) tamper(node[i], depth + 1);
          node.push('tampered-tail');
          return;
        }
        if (node !== null && typeof node === 'object') {
          for (const key of Object.keys(node)) {
            const v = node[key];
            if (typeof v === 'number') node[key] = v + 9999;
            else if (typeof v === 'boolean') node[key] = !v;
            else if (typeof v === 'string') node[key] = v + '-tampered';
            else tamper(v, depth + 1);
          }
          node.injectedByTest = { bad: true };
        }
      };
      tamper(first);
      assert.notDeepStrictEqual(first, clean);
      assert.deepStrictEqual(second, clean, `${item.name}: already returned sibling clone is unaffected by first clone mutation`);
    } else if (item.name.includes('SCX1')) {
      first.version = -1;
      first.rows = [];
      first.strings = ['impossible'];
    } else {
      first.byRow.get(0).set('--alpha', 'corrupted');
      first.byRow.get(0).clear();
      first.byRow.set(99, new Map([['--bad', 'x']]));
      first.entryCount = -5;
      first.version = 0;
    }

    for (let round = 0; round < 8; round += 1) {
      assert.deepStrictEqual(item.fn(item.bytes), clean, `${item.name}: post-tamper decode #${round} matches clean baseline`);
    }
    assert.deepStrictEqual(second, clean);
  }

  const customBytes = PUBLIC_DECODERS[5].bytes;
  assert.throws(() => decodeStyleCustomPropsTable(customBytes, 1), (err) => err && err.code === 'STYLE_KERNEL_SCR1_INVALID');
  assert.deepStrictEqual(decodeStyleCustomPropsTable(customBytes, 3), baselineMod.decodeStyleCustomPropsTable(customBytes, 3));
  assert.deepStrictEqual(decodeStyleCustomPropsTable(customBytes), baselineMod.decodeStyleCustomPropsTable(customBytes));
});

test('M1021 SCX1 and SCR1 memo cache-hit frozen sharing and Object.isFrozen flags match baseline exactly', () => {
  const scxBytes = richScx1Fixture();
  const scxBaseA = baselineMod.decodeStyleExtrasTable(scxBytes);
  const scxBaseB = baselineMod.decodeStyleExtrasTable(scxBytes);
  const scxA = decodeStyleExtrasTable(scxBytes);
  const scxB = decodeStyleExtrasTable(scxBytes);
  assert.deepStrictEqual(scxA, scxBaseA);
  assert.deepStrictEqual(collectFrozenFlags(scxA), collectFrozenFlags(scxBaseA));
  assert.deepStrictEqual(collectFrozenFlags(scxB), collectFrozenFlags(scxBaseB));
  assert.notEqual(scxA, scxB);
  assert.equal(scxA.rows, scxB.rows);
  assert.equal(scxA.rows[0], scxB.rows[0]);
  assert.deepStrictEqual(scxA.rows[0], scxBaseA.rows[0]);
  assert.notEqual(scxA.rows, scxBaseA.rows);
  assert.equal(Object.isFrozen(scxA.rows), true);
  assert.equal(Object.isFrozen(scxA.rows[0]), true);
  assert.equal(Object.isFrozen(scxA.strings), true);

  const scrBytes = richScr1Fixture();
  const scrA = decodeStyleCustomPropsTable(scrBytes, 3);
  const scrB = decodeStyleCustomPropsTable(scrBytes, 3);
  assert.notEqual(scrA, scrB);
  assert.notEqual(scrA.byRow, scrB.byRow);
  assert.notEqual(scrA.byRow.get(0), scrB.byRow.get(0));
  assert.equal(scrA.strings, scrB.strings);
  assert.equal(scrA.entries, scrB.entries);
  assert.deepStrictEqual(collectFrozenFlags(scrA), collectFrozenFlags(baselineMod.decodeStyleCustomPropsTable(scrBytes, 3)));
});

test('M1021 memoizeSideCodec cache hits skip compute and cloneSideCodecValue clones stay isolated', () => {
  const kind = 'm1021-clone-hit-proof-r1';
  const bytes = Uint8Array.from({ length: 64 }, (_, i) => (i * 37) & 0xff);
  let computeCalls = 0;
  const compute = () => {
    computeCalls += 1;
    return { call: computeCalls, nested: { list: [{ v: 1 }, { v: 2 }], matrix: [[1, 2], [3, 4]] } };
  };
  const seen = [];
  for (let i = 0; i < 32; i += 1) {
    seen.push(currentHooks.memoizeSideCodec(kind, bytes, '', compute, currentHooks.cloneSideCodecValue));
  }
  assert.equal(computeCalls, 1);
  for (let i = 1; i < seen.length; i += 1) {
    assert.notEqual(seen[i], seen[i - 1]);
    assert.notEqual(seen[i].nested, seen[i - 1].nested);
    assert.notEqual(seen[i].nested.list[0], seen[i - 1].nested.list[0]);
    assert.notEqual(seen[i].nested.matrix[0], seen[i - 1].nested.matrix[0]);
  }
  assertAllUnfrozen(seen[1], 'memoizeSideCodec clone');
  seen[1].nested.list[0].v = -100;
  seen[1].nested.matrix[1].push(99);
  seen[1].call = 555;
  const fresh = currentHooks.memoizeSideCodec(kind, bytes.slice(), '', compute, currentHooks.cloneSideCodecValue);
  assert.equal(computeCalls, 1);
  assert.deepStrictEqual(fresh, { call: 1, nested: { list: [{ v: 1 }, { v: 2 }], matrix: [[1, 2], [3, 4]] } });
});

test('M1021 empty tables, sparse arrays, empty objects and deep nesting match baseline with in-operator hole parity', () => {
  const emptyBytes = emptySst1Fixture();
  const emptyA = decodeSideTables(emptyBytes);
  const emptyB = decodeSideTables(emptyBytes);
  assert.deepStrictEqual(emptyA, baselineMod.decodeSideTables(emptyBytes));
  assert.deepStrictEqual(emptyB, emptyA);
  assert.notEqual(emptyA, emptyB);
  for (const key of Object.keys(emptyA)) {
    assert.equal(Array.isArray(emptyA[key]), true);
    assert.equal(emptyA[key].length, baselineMod.decodeSideTables(emptyBytes)[key].length);
    assert.equal('0' in emptyA[key], '0' in baselineMod.decodeSideTables(emptyBytes)[key]);
  }

  const sparse = new Array(6);
  sparse[1] = { x: [1, { deep: true }] };
  sparse[4] = 'four';
  const objWithHidden = {};
  Object.defineProperty(objWithHidden, 'hidden', { value: { secret: 1 }, enumerable: false });
  Object.defineProperty(objWithHidden, 'shown', { value: [1, 2, 3], enumerable: true, writable: true });
  const template = { sparse, empty: {}, nestedEmpty: { a: [{}], b: [[{}]] }, objWithHidden, nil: null, undef: undefined, nan: NaN, str: 's' };
  const baseClone = baselineHooks.cloneSideCodecValue(template);
  const optClone = currentHooks.cloneSideCodecValue(template);
  assert.deepStrictEqual(optClone, baseClone);
  assert.deepStrictEqual(collectFrozenFlags(optClone), collectFrozenFlags(baseClone));
  assert.equal(optClone.sparse.length, 6);
  for (let i = 0; i < 6; i += 1) assert.equal(`${i}` in optClone.sparse, `${i}` in baseClone.sparse);
  assert.deepStrictEqual(Object.keys(optClone.objWithHidden), ['shown']);
  optClone.sparse[1].x[1].deep = false;
  assert.equal(template.sparse[1].x[1].deep, true);
});

test('M1021 invalid and error byte inputs throw identical errors to pinned baseline', () => {
  const sstBytes = richSst1Fixture();
  const badMagic = sstBytes.slice();
  badMagic[0] = 0x58;
  const badVersion = sstBytes.slice();
  new DataView(badVersion.buffer).setUint32(4, 1, true);
  const badBool = sstBytes.slice();
  badBool[44] = 2;
  const truncated = sstBytes.slice(0, sstBytes.length - 3);
  const trailing = new Uint8Array(sstBytes.length + 1);
  trailing.set(sstBytes);
  const canonicalUst = richUst1Fixture(true);
  const badSct1 = richSct1Fixture();
  const badSct1PoolBytes = new DataView(badSct1.buffer).getUint32(16, true);
  new DataView(badSct1.buffer).setUint32(STYLE_KERNEL_SCT1_HEADER_BYTES + badSct1PoolBytes + 12, 0x0b, true);

  const errorCases = [
    { fn: decodeSideTables, baseFn: baselineMod.decodeSideTables, bytes: badMagic },
    { fn: decodeSideTables, baseFn: baselineMod.decodeSideTables, bytes: badVersion },
    { fn: decodeSideTables, baseFn: baselineMod.decodeSideTables, bytes: badBool },
    { fn: decodeSideTables, baseFn: baselineMod.decodeSideTables, bytes: truncated },
    { fn: decodeSideTables, baseFn: baselineMod.decodeSideTables, bytes: trailing },
    { fn: decodeUst1SideTables, baseFn: baselineMod.decodeUst1SideTables, bytes: canonicalUst },
    { fn: decodeSct1ContentTable, baseFn: baselineMod.decodeSct1ContentTable, bytes: badSct1 },
    { fn: decodeStyleExtrasTable, baseFn: baselineMod.decodeStyleExtrasTable, bytes: sstBytes.slice(0, 10) },
    { fn: decodeStyleCustomPropsTable, baseFn: baselineMod.decodeStyleCustomPropsTable, bytes: new Uint8Array(4) },
  ];

  for (let caseIndex = 0; caseIndex < errorCases.length; caseIndex += 1) {
    const { fn, baseFn, bytes } = errorCases[caseIndex];
    let baseErr;
    try { baseFn(bytes); } catch (err) { baseErr = err; }
    let curErr;
    try { fn(bytes); } catch (err) { curErr = err; }
    assert.ok(baseErr, `baseline must throw for invalid input case #${caseIndex}`);
    assert.ok(curErr, `optimized module must throw for invalid input case #${caseIndex}`);
    assert.equal(curErr.constructor.name, baseErr.constructor.name);
    assert.equal(curErr.name, baseErr.name);
    assert.equal(curErr.code, baseErr.code);
    assert.equal(curErr.message, baseErr.message);
    assert.deepStrictEqual(curErr.details, baseErr.details);
  }
});
