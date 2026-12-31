/**
 * Node harness for the linked style kernel namespace in the unified core.
 *
 * Loads `crates/audit-core/dist-v5/audit_core.wasm` (core ABI 5; the standalone
 * `crates/audit-style-kernel/dist/audit_style_kernel.wasm` is retired), stages
 * the APR1 rules blob + AST1 tree blob through the `air_style_*` exports and
 * returns the per-node 128-word records, row error codes and the side-table
 * dump decoded through the magic-dispatching reference decoder (non-canonical
 * UST1 v1 live payload; legacy SST1 v2 decoder kept for migration tests).
 * Test-only helper (reads the wasm file through node:fs).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { UST1_FLAG_CANONICAL_SORTED_ROWS, decodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { CORE_WASM_RELATIVE_PATH } from '../../src/air-kernel-core/core-loader.mjs';

export const WASM_PATH = fileURLToPath(
  new URL(`../../${CORE_WASM_RELATIVE_PATH}`, import.meta.url),
);

export function loadWasmBytes() {
  return new Uint8Array(readFileSync(WASM_PATH));
}

let cachedInstance = null;

export async function instantiateKernel() {
  if (cachedInstance) return cachedInstance;
  const bytes = loadWasmBytes();
  const { instance } = await WebAssembly.instantiate(bytes, {});
  cachedInstance = instance;
  return instance;
}

function writeInput(exports, bytes) {
  const ptr = exports.air_style_input_ensure(bytes.length);
  if (ptr === 0) {
    throw new Error(`air_style_input_ensure(${bytes.length}) returned 0 (over 64 MiB arena cap)`);
  }
  const view = new Uint8Array(exports.memory.buffer, ptr, bytes.length);
  view.set(bytes);
  return ptr;
}

/**
 * Run one full-pipeline resolve in a fresh wasm session.
 * @param {Uint8Array} rulesBytes APR1 v1 rule table
 * @param {Uint8Array} treeBytes AST1 tree snapshot
 * @returns {{status:number, rulesStatus:number, treeStatus:number, nodeCount:number, records:Uint32Array[], errors:number[], sideBytes:Uint8Array, sideTables:object}}
 */
export async function runKernel(rulesBytes, treeBytes) {
  const instance = await instantiateKernel();
  const exports = instance.exports;
  const session = exports.air_style_session_new();
  try {
    const rulesPtr = writeInput(exports, rulesBytes);
    const rulesStatus = exports.air_style_register_rules(session, rulesPtr, rulesBytes.length);
    const treePtr = writeInput(exports, treeBytes);
    const treeStatus = exports.air_style_set_tree(session, treePtr, treeBytes.length);
    let status = 0;
    if (rulesStatus === 0 && treeStatus === 0) {
      status = exports.air_style_resolve(session);
    }
    const nodeCount = exports.air_style_node_count(session);
    const records = [];
    const stylesPtr = exports.air_style_styles_ptr(session);
    if (nodeCount > 0 && stylesPtr !== 0) {
      // Copy out after resolve; memory may have grown during resolve.
      const flat = new Uint32Array(exports.memory.buffer, stylesPtr, nodeCount * 128);
      for (let i = 0; i < nodeCount; i += 1) {
        records.push(flat.slice(i * 128, (i + 1) * 128));
      }
    }
    const errors = [];
    const errorsPtr = exports.air_style_errors_ptr(session);
    if (nodeCount > 0 && errorsPtr !== 0) {
      const errView = new Uint32Array(exports.memory.buffer, errorsPtr, nodeCount);
      for (let i = 0; i < nodeCount; i += 1) errors.push(errView[i]);
    }
    let sideBytes = new Uint8Array(0);
    const sidePtr = exports.air_style_side_bytes_ptr(session);
    const sideLen = exports.air_style_side_bytes_len(session);
    if (sidePtr !== 0 && sideLen > 0) {
      sideBytes = new Uint8Array(exports.memory.buffer, sidePtr, sideLen).slice();
    }
    const sideTables = sideLen > 0 ? decodeSideTables(sideBytes) : null;
    const recomputedCount = exports.air_style_recomputed_count(session);
    return { status, rulesStatus, treeStatus, nodeCount, records, errors, sideBytes, sideTables, recomputedCount };
  } finally {
    exports.air_style_session_free(session);
  }
}

// ---------------------------------------------------------------------------
// SST1 decoder (must mirror crates/audit-style-kernel/src/side_tables.rs)
// ---------------------------------------------------------------------------

class LeReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.offset = 0;
  }
  ensure(n) {
    if (this.offset + n > this.bytes.length) throw new Error('SST1 truncated');
  }
  ascii(n) {
    this.ensure(n);
    let s = '';
    for (let i = 0; i < n; i += 1) s += String.fromCharCode(this.bytes[this.offset + i]);
    this.offset += n;
    return s;
  }
  u8() {
    this.ensure(1);
    const v = this.bytes[this.offset];
    this.offset += 1;
    return v;
  }
  u32() {
    this.ensure(4);
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }
  f64() {
    this.ensure(8);
    const v = this.view.getFloat64(this.offset, true);
    this.offset += 8;
    return v;
  }
  color() {
    return [this.f64(), this.f64(), this.f64(), this.f64()];
  }
  string() {
    const units = this.u32();
    this.ensure(units * 2);
    let out = '';
    for (let i = 0; i < units; i += 1) {
      const offset = this.offset + i * 2;
      out += String.fromCharCode(this.bytes[offset] | (this.bytes[offset + 1] << 8));
    }
    this.offset += units * 2;
    return out;
  }
  length() {
    const value = this.f64();
    const unit = this.u32();
    const hasPxTerm = this.u8();
    const out = { value, unit };
    if (hasPxTerm === 1) out.pxTerm = this.f64();
    return out;
  }
  axis() {
    const kind = this.u32();
    const keyword = this.u32();
    const unit = this.u32();
    const value = this.f64();
    const hasPxTerm = this.u8();
    const out = { kind, keyword, unit, value };
    if (hasPxTerm === 1) out.pxTerm = this.f64();
    return out;
  }
}

export const SST1_VERSION = 2;
export const SST1_STRING_POOLS = Object.freeze(['resources', 'fontFamilies', 'keyframes', 'properties']);

function referenceUstLength(len) {
  const out = { value: len.value, unit: len.unit };
  if (len.pxTerm !== undefined) out.pxTerm = len.pxTerm;
  return out;
}

function referenceUstAxis(axis) {
  const out = { kind: axis.kind, keyword: axis.keyword, unit: axis.unit, value: axis.value };
  if (axis.pxTerm !== undefined) out.pxTerm = axis.pxTerm;
  return out;
}

/**
 * Reference UST1 side-table decoder (test-side mirror of
 * `decodeUst1SideTables` in the bridge, built on the JS UST1 codec).
 */
export function decodeUst1SideTables(bytes) {
  const decoded = decodeUst1(bytes);
  if ((decoded.header.flags & UST1_FLAG_CANONICAL_SORTED_ROWS) !== 0) {
    throw new Error('canonical UST1 stream cannot be mapped to insertion-order row ids');
  }
  const tables = decoded.tables;
  const strings = decoded.strings;
  const ids = {
    resources: new Set(),
    fontFamilies: new Set(),
    keyframes: new Set(),
    properties: new Set(),
    gridLineNames: new Set(),
  };
  // One deduplicated UST1 pool: a StringId may be claimed by several categories.
  const referenced = new Set();
  const claim = (category, id) => {
    if (id === 0) return;
    if (id > strings.length) throw new Error(`string reference ${id} out of range (limit ${strings.length})`);
    ids[category].add(id);
    referenced.add(id);
  };
  for (const row of tables.images) claim('resources', row.resourceId);
  for (const kind of ['filters', 'backdropFilters']) {
    for (const row of tables[kind]) for (const step of row.steps) claim('resources', step.resourceId);
  }
  for (const row of tables.textExtras) claim('fontFamilies', row.fontFamilyId);
  for (const row of tables.animations) {
    for (const entry of row.entries) {
      claim('keyframes', entry.keyframesRef);
      claim('properties', entry.propertyId);
    }
  }
  const claimTrackNames = (node) => {
    for (const id of node.nameIds) claim('gridLineNames', id);
    if (node.min !== null && node.min !== undefined) claimTrackNames(node.min);
    if (node.max !== null && node.max !== undefined) claimTrackNames(node.max);
    if (node.fitValue !== null && node.fitValue !== undefined) claimTrackNames(node.fitValue);
    for (const child of node.tracks) claimTrackNames(child);
  };
  for (const row of tables.gridTracks) {
    for (const lineKey of ['columnStart', 'columnEnd', 'rowStart', 'rowEnd']) {
      const line = row[lineKey];
      if (line) claim('gridLineNames', line.name);
    }
    for (const list of [row.tracks, row.columnTracks, row.rowTracks, row.autoColumns, row.autoRows]) {
      if (!Array.isArray(list)) continue;
      for (const node of list) claimTrackNames(node);
    }
  }
  for (let id = 1; id <= strings.length; id += 1) {
    if (!referenced.has(id)) throw new Error(`string id ${id} is not referenced by any category`);
  }
  const build = (category) => {
    const list = Array.from(ids[category]).sort((a, b) => a - b);
    return {
      pool: list.map((id) => strings[id - 1]),
      map: new Map(list.map((id, index) => [id, index + 1])),
    };
  };
  const pools = {
    resources: build('resources'),
    fontFamilies: build('fontFamilies'),
    keyframes: build('keyframes'),
    properties: build('properties'),
    gridLineNames: build('gridLineNames'),
  };
  const remap = (category, id) => (id === 0 ? 0 : pools[category].map.get(id));

  const out = {};
  out.gradients = tables.gradients.map((row) => ({
    kind: row.kind,
    angle: referenceUstLength(row.angle),
    center: { x: referenceUstLength(row.center.x), y: referenceUstLength(row.center.y) },
    end: { x: referenceUstLength(row.end.x), y: referenceUstLength(row.end.y) },
    shape: row.shape,
    sizeKind: row.sizeKind,
    sizeX: referenceUstLength(row.sizeX),
    sizeY: referenceUstLength(row.sizeY),
    stops: row.stops.map((stop) => ({ offset: referenceUstLength(stop.offset), color: stop.color.slice() })),
  }));
  out.shadows = tables.shadows.map((row) => ({
    target: row.target,
    boxLayers: row.boxLayers === undefined ? 0 : row.boxLayers,
    textLayers: row.textLayers === undefined ? 0 : row.textLayers,
    layers: row.layers.map((layer) => ({
      offsetX: layer.offsetX,
      offsetY: layer.offsetY,
      blur: layer.blur,
      spread: layer.spread,
      color: layer.color.slice(),
      inset: layer.inset,
    })),
  }));
  out.transforms = tables.transforms.map((row) => ({
    matrix: row.matrix.slice(),
    originX: referenceUstLength(row.originX),
    originY: referenceUstLength(row.originY),
    originZ: referenceUstLength(row.originZ),
    translatePercentX: row.translatePercentX,
    translatePercentY: row.translatePercentY,
    translatePercentCrossX: row.translatePercentCrossX === undefined ? 0 : row.translatePercentCrossX,
    translatePercentCrossY: row.translatePercentCrossY === undefined ? 0 : row.translatePercentCrossY,
    perspective: referenceUstLength(row.perspective),
  }));
  out.clipShapes = tables.clipShapes.map((row) => ({
    kind: row.kind,
    fillRule: row.fillRule,
    points: row.points.map((point) => ({ x: referenceUstLength(point.x), y: referenceUstLength(point.y) })),
    insetTop: referenceUstLength(row.insetTop),
    insetRight: referenceUstLength(row.insetRight),
    insetBottom: referenceUstLength(row.insetBottom),
    insetLeft: referenceUstLength(row.insetLeft),
    roundHorizontal: row.roundHorizontal.map(referenceUstLength),
    roundVertical: row.roundVertical.map(referenceUstLength),
    radius: referenceUstAxis(row.radius),
    radiusX: referenceUstAxis(row.radiusX),
    radiusY: referenceUstAxis(row.radiusY),
    positionX: referenceUstAxis(row.positionX),
    positionY: referenceUstAxis(row.positionY),
    refBoxX: row.refBoxX,
    refBoxY: row.refBoxY,
    refBoxW: row.refBoxW,
    refBoxH: row.refBoxH,
  }));
  for (const kind of ['filters', 'backdropFilters']) {
    out[kind] = tables[kind].map((row) => ({
      steps: row.steps.map((step) => ({
        kind: step.kind,
        value: step.value,
        resourceId: remap('resources', step.resourceId),
        shadowRef: step.shadowRef,
        offsetX: step.offsetX,
        offsetY: step.offsetY,
        blur: step.blur,
        color: step.color.slice(),
      })),
    }));
  }
  out.backgroundLayers = tables.backgroundLayers.map((row) => ({
    layers: row.layers.map((layer) => ({
      kind: layer.kind,
      color: layer.color.slice(),
      gradientRef: layer.gradientRef,
      imageRef: layer.imageRef,
      sizeKind: layer.sizeKind,
      sizeX: referenceUstLength(layer.sizeX),
      sizeY: referenceUstLength(layer.sizeY),
      positionX: referenceUstAxis(layer.positionX),
      positionY: referenceUstAxis(layer.positionY),
      repeatX: layer.repeatX,
      repeatY: layer.repeatY,
      clip: layer.clip,
      origin: layer.origin,
      attachment: layer.attachment,
    })),
  }));
  const remapTrack = (node) => {
    const mapped = { ...node };
    mapped.min = node.min === null || node.min === undefined ? null : remapTrack(node.min);
    mapped.max = node.max === null || node.max === undefined ? null : remapTrack(node.max);
    mapped.fitValue = node.fitValue === null || node.fitValue === undefined ? null : remapTrack(node.fitValue);
    mapped.tracks = node.tracks.map(remapTrack);
    mapped.nameIds = node.nameIds.map((id) => remap('gridLineNames', id));
    return mapped;
  };
  const remapLine = (line) => ({ ...line, name: remap('gridLineNames', line.name) });
  out.gridTracks = tables.gridTracks.map((row) => {
    const raw = {
      axis: row.axis,
      tracks: row.tracks.map(remapTrack),
      columnTracks: (row.columnTracks ?? []).map(remapTrack),
      rowTracks: (row.rowTracks ?? []).map(remapTrack),
    };
    if (row.autoFlow !== undefined && row.autoFlow !== 0) raw.autoFlow = row.autoFlow;
    for (const lineKey of ['columnStart', 'columnEnd', 'rowStart', 'rowEnd']) {
      const line = row[lineKey];
      if (line && (line.kind !== 0 || line.value !== 0 || line.name !== 0)) {
        raw[lineKey] = remapLine(line);
      }
    }
    if (row.flags !== undefined && row.flags !== 0) raw.flags = row.flags;
    if (Array.isArray(row.autoColumns) && row.autoColumns.length !== 0) {
      raw.autoColumns = row.autoColumns.map(remapTrack);
    }
    if (Array.isArray(row.autoRows) && row.autoRows.length !== 0) {
      raw.autoRows = row.autoRows.map(remapTrack);
    }
    return raw;
  });
  out.animations = tables.animations.map((row) => ({
    entries: row.entries.map((entry) => ({
      entryKind: entry.entryKind,
      keyframesRef: remap('keyframes', entry.keyframesRef),
      propertyId: remap('properties', entry.propertyId),
      duration: entry.duration,
      delay: entry.delay,
      easingKind: entry.easingKind,
      easingKeyword: entry.easingKeyword,
      bezierX1: entry.bezierX1,
      bezierY1: entry.bezierY1,
      bezierX2: entry.bezierX2,
      bezierY2: entry.bezierY2,
      stepsCount: entry.stepsCount,
      stepsPosition: entry.stepsPosition,
      iterationKind: entry.iterationKind,
      iterationCount: entry.iterationCount,
      direction: entry.direction,
      fillMode: entry.fillMode,
      playState: entry.playState,
      easingStops: entry.easingStops.slice(),
    })),
  }));
  out.textExtras = tables.textExtras.map((row) => {
    if (row.fontChainId !== undefined && row.fontChainId !== 0) throw new Error('textExtras fontChainId unsupported');
    const mapped = {
      hasTextStroke: row.hasTextStroke,
      textStrokeWidth: row.textStrokeWidth,
      textStrokeColor: row.textStrokeColor.slice(),
      hasTextFillColor: row.hasTextFillColor,
      textFillColor: row.textFillColor.slice(),
      fontVariantNumericMask: row.fontVariantNumericMask,
      fontFamilyId: remap('fontFamilies', row.fontFamilyId),
      fontStyle: row.fontStyle,
      whiteSpace: row.whiteSpace,
      wordBreak: row.wordBreak,
      overflowWrap: row.overflowWrap,
    };
    if ((row.flexBasisKind === undefined ? 0 : row.flexBasisKind) !== 0) {
      mapped.flexBasisKind = row.flexBasisKind;
      mapped.flexBasisValue = row.flexBasisValue;
      mapped.flexBasisPxTerm = row.flexBasisPxTerm;
    }
    return mapped;
  });
  out.tableStyles = tables.tableStyles.map((row) => ({
    tableLayout: row.tableLayout,
    borderCollapse: row.borderCollapse,
    borderSpacingX: referenceUstLength(row.borderSpacingX),
    borderSpacingY: referenceUstLength(row.borderSpacingY),
    borderSpacingCount: row.borderSpacingCount,
    captionSide: row.captionSide,
    emptyCells: row.emptyCells,
  }));
  out.images = tables.images.map((row) => ({
    resourceId: remap('resources', row.resourceId),
    intrinsicWidth: row.intrinsicWidth,
    intrinsicHeight: row.intrinsicHeight,
    objectFit: row.objectFit,
    objectPositionX: referenceUstAxis(row.objectPositionX),
    objectPositionY: referenceUstAxis(row.objectPositionY),
  }));
  out.resources = pools.resources.pool;
  out.fontFamilies = pools.fontFamilies.pool;
  out.keyframes = pools.keyframes.pool;
  out.properties = pools.properties.pool;
  // Grid line names are a fifth UST1 category (M236). The key is only
  // exposed when the pool is non-empty so streams without named grid lines
  // keep the legacy four-pool decoded shape.
  if (pools.gridLineNames.pool.length > 0) out.gridLineNames = pools.gridLineNames.pool;
  return out;
}

export function decodeSideTables(bytes) {
  if (bytes.length >= 4) {
    const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    if (magic === 'UST1') return decodeUst1SideTables(bytes);
    if (magic === 'SST1') return decodeSst1(bytes);
  }
  throw new Error('bad side-table magic');
}

export function decodeSst1(bytes) {
  const r = new LeReader(bytes);
  const magic = r.ascii(4);
  if (magic !== 'SST1') throw new Error(`bad SST1 magic ${magic}`);
  const version = r.u32();
  if (version !== SST1_VERSION) throw new Error(`bad SST1 version ${version}`);
  const tableCount = r.u32();
  if (tableCount !== 12) throw new Error(`bad SST1 table count ${tableCount}`);
  const tables = {};
  // gradients
  const gradients = [];
  for (let i = 0, n = r.u32(); i < n; i += 1) {
    const kind = r.u32();
    const angle = { value: r.f64(), unit: r.u32() };
    const center = { x: r.length(), y: r.length() };
    const end = { x: r.length(), y: r.length() };
    const shape = r.u32();
    const sizeKind = r.u32();
    const sizeX = r.length();
    const sizeY = r.length();
    const stops = [];
    for (let j = 0, sn = r.u32(); j < sn; j += 1) {
      stops.push({ offset: r.length(), color: r.color() });
    }
    gradients.push({ kind, angle, center, end, shape, sizeKind, sizeX, sizeY, stops });
  }
  tables.gradients = gradients;
  // shadows
  const shadows = [];
  for (let i = 0, n = r.u32(); i < n; i += 1) {
    const target = r.u32();
    const boxLayers = r.u32();
    const textLayers = r.u32();
    const layers = [];
    for (let j = 0, ln = r.u32(); j < ln; j += 1) {
      layers.push({
        offsetX: r.f64(),
        offsetY: r.f64(),
        blur: r.f64(),
        spread: r.f64(),
        color: r.color(),
        inset: r.u8() === 1,
      });
    }
    shadows.push({ target, boxLayers, textLayers, layers });
  }
  tables.shadows = shadows;
  // transforms
  const transforms = [];
  for (let i = 0, n = r.u32(); i < n; i += 1) {
    const matrix = [r.f64(), r.f64(), r.f64(), r.f64(), r.f64(), r.f64()];
    const originX = r.length();
    const originY = r.length();
    const originZ = r.length();
    const translatePercentX = r.f64();
    const translatePercentY = r.f64();
    const translatePercentCrossX = r.f64();
    const translatePercentCrossY = r.f64();
    const perspective = r.length();
    transforms.push({
      matrix, originX, originY, originZ,
      translatePercentX, translatePercentY, translatePercentCrossX, translatePercentCrossY,
      perspective,
    });
  }
  tables.transforms = transforms;
  // clipShapes
  const clipShapes = [];
  for (let i = 0, n = r.u32(); i < n; i += 1) {
    const kind = r.u32();
    const fillRule = r.u32();
    const points = [];
    for (let j = 0, pn = r.u32(); j < pn; j += 1) {
      points.push({ x: r.length(), y: r.length() });
    }
    const insetTop = r.length();
    const insetRight = r.length();
    const insetBottom = r.length();
    const insetLeft = r.length();
    const roundHorizontal = [];
    for (let j = 0, hn = r.u32(); j < hn; j += 1) roundHorizontal.push(r.length());
    const roundVertical = [];
    for (let j = 0, vn = r.u32(); j < vn; j += 1) roundVertical.push(r.length());
    const radius = r.axis();
    const radiusX = r.axis();
    const radiusY = r.axis();
    const positionX = r.axis();
    const positionY = r.axis();
    const refBoxX = r.f64();
    const refBoxY = r.f64();
    const refBoxW = r.f64();
    const refBoxH = r.f64();
    clipShapes.push({
      kind, fillRule, points, insetTop, insetRight, insetBottom, insetLeft,
      roundHorizontal, roundVertical, radius, radiusX, radiusY,
      positionX, positionY, refBoxX, refBoxY, refBoxW, refBoxH,
    });
  }
  tables.clipShapes = clipShapes;
  for (const kindName of ['filters', 'backdropFilters']) {
    const rows = [];
    for (let i = 0, n = r.u32(); i < n; i += 1) {
      const steps = [];
      for (let j = 0, sn = r.u32(); j < sn; j += 1) {
        steps.push({
          kind: r.u32(),
          value: r.f64(),
          resourceId: r.u32(),
          shadowRef: r.u32(),
          offsetX: r.f64(),
          offsetY: r.f64(),
          blur: r.f64(),
          color: r.color(),
        });
      }
      rows.push({ steps });
    }
    tables[kindName] = rows;
  }
  // backgroundLayers
  const backgroundLayers = [];
  for (let i = 0, n = r.u32(); i < n; i += 1) {
    const layers = [];
    for (let j = 0, ln = r.u32(); j < ln; j += 1) {
      layers.push({
        kind: r.u32(),
        color: r.color(),
        gradientRef: r.u32(),
        imageRef: r.u32(),
        sizeKind: r.u32(),
        sizeX: r.length(),
        sizeY: r.length(),
        positionX: r.axis(),
        positionY: r.axis(),
        repeatX: r.u32(),
        repeatY: r.u32(),
        clip: r.u32(),
        origin: r.u32(),
        attachment: r.u32(),
      });
    }
    backgroundLayers.push({ layers });
  }
  tables.backgroundLayers = backgroundLayers;
  // gridTracks
  const readTrackNode = () => {
    const kind = r.u32();
    const unit = r.u32();
    const value = r.f64();
    const pxTerm = r.u8() === 1 ? r.f64() : 0;
    const countKind = r.u32();
    const count = r.u32();
    const min = r.u8() === 1 ? readTrackNode() : null;
    const max = r.u8() === 1 ? readTrackNode() : null;
    const fitValue = r.u8() === 1 ? readTrackNode() : null;
    const tracks = [];
    for (let i = 0, n = r.u32(); i < n; i += 1) tracks.push(readTrackNode());
    const nameIds = [];
    for (let i = 0, n = r.u32(); i < n; i += 1) nameIds.push(r.u32());
    return { kind, unit, value, pxTerm, countKind, count, min, max, fitValue, tracks, nameIds };
  };
  const readTrackList = () => {
    const out = [];
    for (let i = 0, n = r.u32(); i < n; i += 1) out.push(readTrackNode());
    return out;
  };
  const readGridLine = () => ({ kind: r.u32(), value: r.u32(), name: r.u32() });
  const gridTracks = [];
  for (let i = 0, n = r.u32(); i < n; i += 1) {
    const axis = r.u32();
    const tracks = readTrackList();
    const columnTracks = readTrackList();
    const rowTracks = readTrackList();
    const autoFlow = r.u32();
    const columnStart = readGridLine();
    const columnEnd = readGridLine();
    const rowStart = readGridLine();
    const rowEnd = readGridLine();
    const flags = r.u32();
    const autoColumns = readTrackList();
    const autoRows = readTrackList();
    gridTracks.push({
      axis, tracks, columnTracks, rowTracks, autoFlow,
      columnStart, columnEnd, rowStart, rowEnd, flags, autoColumns, autoRows,
    });
  }
  tables.gridTracks = gridTracks;
  const animations = [];
  for (let i = 0, n = r.u32(); i < n; i += 1) {
    const entries = [];
    for (let j = 0, en = r.u32(); j < en; j += 1) {
      const entry = {
        entryKind: r.u32(),
        keyframesRef: r.u32(),
        propertyId: r.u32(),
        duration: r.f64(),
        delay: r.f64(),
        easingKind: r.u32(),
        easingKeyword: r.u32(),
        bezierX1: r.f64(),
        bezierY1: r.f64(),
        bezierX2: r.f64(),
        bezierY2: r.f64(),
        stepsCount: r.u32(),
        stepsPosition: r.u32(),
        iterationKind: r.u32(),
        iterationCount: r.f64(),
        direction: r.u32(),
        fillMode: r.u32(),
        playState: r.u32(),
      };
      const easingStops = [];
      for (let k = 0, sn = r.u32(); k < sn; k += 1) easingStops.push(r.f64());
      entry.easingStops = easingStops;
      entries.push(entry);
    }
    animations.push({ entries });
  }
  tables.animations = animations;
  // textExtras
  const textExtras = [];
  for (let i = 0, n = r.u32(); i < n; i += 1) {
    const row = {
      hasTextStroke: r.u8() === 1,
      textStrokeWidth: r.f64(),
      textStrokeColor: r.color(),
      hasTextFillColor: r.u8() === 1,
      textFillColor: r.color(),
      fontVariantNumericMask: r.u32(),
      fontFamilyId: r.u32(),
      fontStyle: r.u32(),
      whiteSpace: r.u32(),
      wordBreak: r.u32(),
      overflowWrap: r.u32(),
    };
    const flexBasisKind = r.u32();
    if (flexBasisKind !== 0) {
      row.flexBasisKind = flexBasisKind;
      row.flexBasisValue = r.f64();
      row.flexBasisPxTerm = r.f64();
    }
    textExtras.push(row);
  }
  tables.textExtras = textExtras;
  // tableStyles
  const tableStyles = [];
  for (let i = 0, n = r.u32(); i < n; i += 1) {
    tableStyles.push({
      tableLayout: r.u32(),
      borderCollapse: r.u32(),
      borderSpacingX: r.length(),
      borderSpacingY: r.length(),
      borderSpacingCount: r.u32(),
      captionSide: r.u32(),
      emptyCells: r.u32(),
    });
  }
  tables.tableStyles = tableStyles;
  // images
  const images = [];
  for (let i = 0, n = r.u32(); i < n; i += 1) {
    images.push({
      resourceId: r.u32(),
      intrinsicWidth: r.f64(),
      intrinsicHeight: r.f64(),
      objectFit: r.u32(),
      objectPositionX: r.axis(),
      objectPositionY: r.axis(),
    });
  }
  tables.images = images;
  // SST1 v2 string intern pools: resources, fontFamilies, keyframes, properties.
  const poolCount = r.u32();
  if (poolCount !== SST1_STRING_POOLS.length && poolCount !== SST1_STRING_POOLS.length + 1) {
    throw new Error(`bad SST1 string pool count ${poolCount}`);
  }
  for (const pool of SST1_STRING_POOLS) {
    const list = [];
    for (let i = 0, n = r.u32(); i < n; i += 1) list.push(r.string());
    tables[pool] = list;
  }
  if (poolCount === SST1_STRING_POOLS.length + 1) {
    const list = [];
    for (let i = 0, n = r.u32(); i < n; i += 1) list.push(r.string());
    tables.gridLineNames = list;
  }
  if (r.offset !== bytes.length) {
    throw new Error(`SST1 trailing bytes: ${bytes.length - r.offset}`);
  }
  return tables;
}
