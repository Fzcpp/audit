import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

import * as air from '../../src/air-contracts/index.mjs';
import {
  AIR_DIR_ENTRY_BYTES,
  AIR_FORMAT_VERSION,
  AIR_HEADER_BYTES,
  AIR_SECTION_ALIGN,
  AIR_MAGIC,
  AIR_NIL_INDEX,
  ATTR_RECORD_BYTES,
  NODE_FLAGS,
  NODE_RECORD_BYTES,
  NODE_U32,
  SECTION_KIND,
  STRINGS_HEADER_U32,
  TEXT_SLOT_KIND,
  TEXT_SLOT_RECORD_BYTES,
  AirFormatError,
  decodeAirDirectory,
  encodeAirHeader,
  encodeDirEntry,
  validateSectionDirectory,
} from '../../src/air-contracts/abi.mjs';
import {
  DIRTY,
  HOST_INPUT_EVENT_OPTIONAL_FIELDS,
  HOST_INPUT_EVENT_REQUIRED_FIELDS,
  mergeDirtyMask,
} from '../../src/air-contracts/vnode-contract.mjs';
import {
  ALIGN,
  AUX_NONE,
  BOX_SIZING,
  BORDER_STYLE,
  DISPLAY,
  FLEX_DIRECTION,
  FLEX_WRAP,
  JUSTIFY,
  OVERFLOW,
  POINTER_EVENTS,
  POSITION,
  STYLE_STRIDE_U32,
  STYLE_U32,
  STYLE_U32_KIND,
  TEXT_ALIGN,
  TEXT_TRANSFORM,
  UNIT,
  VISIBILITY,
  WHITE_SPACE,
  createStyleRecord,
  readStyleF32,
  readStyleI32,
  readStyleU32,
  writeStyleDefaults,
  writeStyleF32,
  writeStyleI32,
  writeStyleU32,
} from '../../src/air-contracts/style-contract.mjs';
import {
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_BYTES,
  INSTANCE_STRIDE_FLOATS,
  QUAD_ATTRIB,
  RENDER_KIND,
  writeInstance,
} from '../../src/air-contracts/instance-layout.mjs';
import { PLATFORM_METHODS, validatePlatform } from '../../src/air-contracts/platform-contract.mjs';
import {
  AUDIT_ENGINE_TAG,
  AUDIT_GLOBAL_NAME,
  DIAGNOSTIC_REQUIRED_FIELDS,
  LAST_FRAME_REQUIRED_FIELDS,
  LAST_FRAME_TIMING_FIELDS,
  TIMING_REQUIRED_FIELDS,
  validateDiagnosticsSnapshot,
} from '../../src/air-contracts/diagnostics-contract.mjs';
import { validateAllContracts } from '../../src/air-contracts/validate.mjs';

const SRC_DIR_URL = new URL('../../src/air-contracts/', import.meta.url);
const DECISIONS_URL = new URL('../../docs/DECISIONS.md', import.meta.url);

function readSrcFile(name) {
  return readFileSync(new URL(name, SRC_DIR_URL), 'utf8');
}

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function alignUp(n, align = AIR_SECTION_ALIGN) {
  return Math.ceil(n / align) * align;
}

function buildStringsSection(strings) {
  const enc = new TextEncoder();
  const chunks = strings.map((s) => enc.encode(s));
  const headerBytes = (STRINGS_HEADER_U32 + 1 + strings.length) * 4;
  const total = headerBytes + chunks.reduce((a, c) => a + c.length, 0);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, strings.length, true);
  let pos = headerBytes;
  dv.setUint32(4, pos, true);
  chunks.forEach((c, i) => {
    out.set(c, pos);
    pos += c.length;
    dv.setUint32(4 + (i + 1) * 4, pos, true);
  });
  return out;
}

function buildSampleAirFile() {
  const strBytes = buildStringsSection(['div', 'boxhead', '你好']);
  const nodeBytes = new Uint8Array(2 * NODE_RECORD_BYTES);
  const ndv = new DataView(nodeBytes.buffer);
  ndv.setUint32(0, AIR_NIL_INDEX, true);
  ndv.setUint32(4, 1, true);
  ndv.setUint32(12, 0, true);

  const offStrings = alignUp(AIR_HEADER_BYTES + 3 * AIR_DIR_ENTRY_BYTES);
  const offNodes = alignUp(offStrings + strBytes.byteLength);
  const offMeta = alignUp(offNodes + nodeBytes.byteLength);
  const metaBytes = new Uint8Array(16);
  const fileBytes = new Uint8Array(offMeta + metaBytes.byteLength);

  const entries = [
    { kind: SECTION_KIND.STRINGS, offset: offStrings, byteLength: strBytes.byteLength, itemCount: 3, aux: 0 },
    { kind: SECTION_KIND.NODES, offset: offNodes, byteLength: nodeBytes.byteLength, itemCount: 2, aux: 0 },
    { kind: SECTION_KIND.META, offset: offMeta, byteLength: metaBytes.byteLength, itemCount: 1, aux: 7 },
  ];
  fileBytes.set(encodeAirHeader(3), 0);
  entries.forEach((e, i) => {
    fileBytes.set(encodeDirEntry(e), AIR_HEADER_BYTES + i * AIR_DIR_ENTRY_BYTES);
  });
  fileBytes.set(strBytes, offStrings);
  fileBytes.set(nodeBytes, offNodes);
  fileBytes.set(metaBytes, offMeta);
  return { fileBytes, entries };
}

function makeMockPlatform() {
  const p = {};
  for (const name of PLATFORM_METHODS) p[name] = () => null;
  return p;
}

function makeValidSnapshot() {
  return {
    engine: 'air-native',
    ready: true,
    frameCount: 12,
    layoutCount: 4,
    drawnBoxes: 30,
    drawnTextRuns: 8,
    drawnGlyphs: 120,
    drawCalls: 5,
    nonBlankSample: { alphaPixelRatio: 0.42 },
    renderedRuns: [
      { kind: 'box', rect: [0, 0, 100, 50], instanceIndex: 0 },
      { kind: 'text', rect: [10, 10, 80, 20], text: 'hello', instanceIndex: 1 },
      { kind: 'image', rect: [0, 60, 64, 64], instanceIndex: 2 },
    ],
    lastFrame: {
      frameMs: null,
      layoutMs: 1.25,
      buildMs: null,
      uploadMs: null,
      drawMs: 0.8,
      instanceCount: 3,
      drawCalls: 2,
      textureUploads: 0,
    },
    timing: {
      bootPrewarmMs: 42.5,
      mountMs: null,
      firstFrameMs: null,
    },
  };
}

test('AIR1 v2 constants match the frozen binary layout', () => {
  assert.deepEqual([...AIR_MAGIC], [0x41, 0x49, 0x52, 0x32]);
  assert.equal(String.fromCharCode(...AIR_MAGIC), 'AIR2');
  assert.equal(AIR_FORMAT_VERSION, 2);
  assert.equal(AIR_HEADER_BYTES, 16);
  assert.equal(AIR_DIR_ENTRY_BYTES, 24);
  assert.equal(AIR_SECTION_ALIGN, 8);
  assert.equal(STRINGS_HEADER_U32, 1);
});

test('encodeAirHeader writes exact little-endian offsets and rejects invalid inputs', () => {
  const h = encodeAirHeader(5, 1);
  assert.equal(h.byteLength, 16);
  const dv = new DataView(h.buffer);
  assert.deepEqual([...h.subarray(0, 4)], [...AIR_MAGIC]);
  assert.equal(dv.getUint16(4, true), 2);
  assert.equal(dv.getUint16(6, true), 1);
  assert.equal(dv.getUint32(8, true), 5);
  assert.equal(dv.getUint32(12, true), 16);
  assert.throws(() => encodeAirHeader(-1), AirFormatError);
  assert.throws(() => encodeAirHeader(1.5), AirFormatError);
  assert.throws(() => encodeAirHeader(0, 0x10000), AirFormatError);
});

test('encodeDirEntry produces 24B little-endian record with reserved=0 and enforces alignment', () => {
  const e = encodeDirEntry({ kind: 2, offset: 88, byteLength: 80, itemCount: 2, aux: 3 });
  assert.equal(e.byteLength, 24);
  const dv = new DataView(e.buffer);
  assert.equal(dv.getUint32(0, true), 2);
  assert.equal(dv.getUint32(4, true), 88);
  assert.equal(dv.getUint32(8, true), 80);
  assert.equal(dv.getUint32(12, true), 2);
  assert.equal(dv.getUint32(16, true), 3);
  assert.equal(dv.getUint32(20, true), 0);
  assert.throws(() => encodeDirEntry({ kind: 2, offset: 20, byteLength: 8, itemCount: 1 }), AirFormatError);
});

test('valid 3-section AIR2 binary round-trips through decodeAirDirectory', () => {
  const { fileBytes, entries } = buildSampleAirFile();
  const decoded = decodeAirDirectory(fileBytes);
  assert.equal(decoded.version, 2);
  assert.equal(decoded.flags, 0);
  assert.equal(decoded.sectionCount, 3);
  assert.deepEqual(decoded.sections, entries);
});

test('STRINGS section layout convention (count + count+1 offsets + UTF-8 payload) holds', () => {
  const words = ['div', '', '你好'];
  const sec = buildStringsSection(words);
  const dv = new DataView(sec.buffer);
  const count = dv.getUint32(0, true);
  assert.equal(count, 3);
  const offsets = [];
  for (let i = 0; i <= count; i++) offsets.push(dv.getUint32(4 + i * 4, true));
  assert.equal(offsets[0], (count + 2) * 4);
  assert.equal(offsets[count], sec.byteLength);
  const dec = new TextDecoder();
  for (let i = 0; i < count; i++) {
    assert.equal(dec.decode(sec.subarray(offsets[i], offsets[i + 1])), words[i]);
  }
});

test('decodeAirDirectory rejects bad magic, bad version, wrong headerBytes and truncations', () => {
  const base = buildSampleAirFile().fileBytes;

  const badMagic = new Uint8Array(base);
  badMagic[0] = 0x58;
  assert.throws(() => decodeAirDirectory(badMagic), AirFormatError);

  const badVer = new Uint8Array(base);
  new DataView(badVer.buffer).setUint16(4, 1, true);
  assert.throws(() => decodeAirDirectory(badVer), /version/);

  const badHdrLen = new Uint8Array(base);
  new DataView(badHdrLen.buffer).setUint32(12, 28, true);
  assert.throws(() => decodeAirDirectory(badHdrLen), /headerBytes/);

  assert.throws(() => decodeAirDirectory(base.subarray(0, 15)), AirFormatError);
  assert.throws(() => decodeAirDirectory(base.subarray(0, 16 + 24 * 2)), AirFormatError);
});

test('non-zero reserved field in directory entry is rejected by both decode and validate', () => {
  const { fileBytes } = buildSampleAirFile();
  const tampered = new Uint8Array(fileBytes);
  new DataView(tampered.buffer).setUint32(AIR_HEADER_BYTES + 20, 9, true);
  assert.throws(() => decodeAirDirectory(tampered), /reserved/);

  const v = validateSectionDirectory([{ kind: 1, offset: 64, byteLength: 16, itemCount: 1, aux: 0, reserved: 1 }], 256);
  assert.equal(v.ok, false);
});

test('out-of-bounds section ranges are rejected (offset+byteLength > fileByteLength and offset < 16)', () => {
  const { fileBytes } = buildSampleAirFile();
  const tampered = new Uint8Array(fileBytes);
  new DataView(tampered.buffer).setUint32(AIR_HEADER_BYTES + 8, tampered.byteLength + 100, true);
  assert.throws(() => decodeAirDirectory(tampered), AirFormatError);

  const oob = validateSectionDirectory([{ kind: 2, offset: 64, byteLength: 200, itemCount: 1 }], 128);
  assert.equal(oob.ok, false);
  assert.match(oob.errors.join(' '), /exceeds fileByteLength/);

  const inHeader = validateSectionDirectory([{ kind: 2, offset: 8, byteLength: 16, itemCount: 1 }], 128);
  assert.equal(inHeader.ok, false);
  assert.match(inHeader.errors.join(' '), /overlaps header\/directory/);
});

test('validateSectionDirectory alone rejects a section overlapping the directory', () => {
  const v = validateSectionDirectory([{ kind: 2, offset: 16, byteLength: 40, itemCount: 1, aux: 0, reserved: 0 }], 128);
  assert.equal(v.ok, false);
  assert.match(v.errors.join(' '), /overlaps header\/directory/);
});

test('overlapping sections and section overlapping directory are rejected', () => {
  const { fileBytes } = buildSampleAirFile();
  const overlap = new Uint8Array(fileBytes);
  const dv = new DataView(overlap.buffer);
  const firstOffset = dv.getUint32(AIR_HEADER_BYTES + 4, true);
  dv.setUint32(AIR_HEADER_BYTES + AIR_DIR_ENTRY_BYTES + 4, firstOffset, true);
  assert.throws(() => decodeAirDirectory(overlap), /overlap/);

  const vOverlap = validateSectionDirectory([
    { kind: 1, offset: 96, byteLength: 64, itemCount: 1 },
    { kind: 2, offset: 128, byteLength: 40, itemCount: 1 },
  ], 512);
  assert.equal(vOverlap.ok, false);

  const overlapDir = new Uint8Array(fileBytes);
  new DataView(overlapDir.buffer).setUint32(AIR_HEADER_BYTES + 4, 16, true);
  assert.throws(() => decodeAirDirectory(overlapDir), /overlaps header\/directory/);
});

test('misaligned section offsets are rejected by directory validation and decoding', () => {
  const { fileBytes } = buildSampleAirFile();
  const mis = new Uint8Array(fileBytes);
  new DataView(mis.buffer).setUint32(AIR_HEADER_BYTES + 4, 89, true);
  assert.throws(() => decodeAirDirectory(mis), AirFormatError);

  const v = validateSectionDirectory([{ kind: 2, offset: 92, byteLength: 40, itemCount: 1 }], 512);
  assert.equal(v.ok, false);
});

test('record strides, NODE_U32 slots, NIL sentinel and NODE_FLAGS bitmasks are frozen and non-overlapping', () => {
  assert.equal(NODE_RECORD_BYTES, 40);
  assert.equal(ATTR_RECORD_BYTES, 8);
  assert.equal(TEXT_SLOT_RECORD_BYTES, 16);
  assert.equal(AIR_NIL_INDEX, 0xffffffff);

  const nodeVals = Object.values(NODE_U32);
  assert.equal(new Set(nodeVals).size, 10);
  assert.deepEqual([...nodeVals].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

  const flagVals = Object.values(NODE_FLAGS);
  assert.equal(new Set(flagVals).size, flagVals.length);
  for (const f of flagVals) assert.equal(f & (f - 1), 0);

  assert.deepEqual(Object.values(TEXT_SLOT_KIND).sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  assert.equal(Object.isFrozen(SECTION_KIND), true);
  assert.equal(Object.isFrozen(NODE_U32), true);
});

test('DIRTY masks are disjoint power-of-two bits and mergeDirtyMask clips unknown bits', () => {
  const vals = Object.values(DIRTY);
  assert.equal(new Set(vals).size, 8);
  for (const v of vals) assert.equal(v & (v - 1), 0);
  assert.equal(mergeDirtyMask(DIRTY.TEXT, DIRTY.STYLE), DIRTY.TEXT | DIRTY.STYLE);
  assert.equal(mergeDirtyMask(0x10000, DIRTY.ATTR), DIRTY.ATTR);
});

test('VNodeShape and HostInputEvent JSDoc typedefs stay consistent with exported field lists', () => {
  const src = readSrcFile('vnode-contract.mjs');
  const vnodeBlock = src.match(/@typedef \{Object\} VNodeShape([\s\S]*?)\*\//)[1];
  for (const f of ['nodeId', 'tagName', 'parentNode', 'childNodes', 'textContent', 'attributes', 'style', 'flags']) {
    assert.match(vnodeBlock, new RegExp(`\\* @property \\{[^}]+\\} ${f}\\b`), `VNodeShape missing JSDoc field ${f}`);
  }
  const inputBlock = src.match(/@typedef \{Object\} HostInputEvent([\s\S]*?)\*\//)[1];
  const props = [...inputBlock.matchAll(/@property \{[^}]+\} (\[?\w+\]?)/g)].map((m) => m[1].replace(/[[\]]/g, ''));
  for (const f of HOST_INPUT_EVENT_REQUIRED_FIELDS) {
    assert.ok(props.includes(f), `HostInputEvent JSDoc missing required field ${f}`);
    assert.match(inputBlock, new RegExp(`@property \\{[^}]+\\} ${f}\\b`), `${f} must be non-optional in JSDoc`);
  }
  for (const f of HOST_INPUT_EVENT_OPTIONAL_FIELDS) {
    assert.ok(props.includes(f), `HostInputEvent JSDoc missing optional field ${f}`);
    assert.ok(inputBlock.includes(`@property`) && new RegExp(`@property \\{[^}]+\\} \\[${f}\\]`).test(inputBlock), `${f} must be optional in JSDoc`);
  }
  for (const f of props) {
    assert.ok(HOST_INPUT_EVENT_REQUIRED_FIELDS.includes(f) || HOST_INPUT_EVENT_OPTIONAL_FIELDS.includes(f), `unlisted JSDoc field ${f}`);
  }
  assert.match(src, /onDirtyBatch\(cb/);
  assert.match(src, /rAF/);
  assert.match(src, /重入安全/);
});

test('STYLE_U32 has 80 unique non-overlapping indices 0..79 with DISPLAY at 0', () => {
  assert.equal(STYLE_STRIDE_U32, 80);
  assert.equal(STYLE_U32.DISPLAY, 0);
  const vals = Object.values(STYLE_U32);
  assert.equal(vals.length, 80);
  assert.equal(new Set(vals).size, 80);
  assert.deepEqual([...vals].sort((a, b) => a - b), Array.from({ length: 80 }, (_, i) => i));
});

test('all style enum objects are frozen with unique contiguous values starting at 0', () => {
  const enums = {
    DISPLAY, POSITION, UNIT, OVERFLOW, FLEX_DIRECTION, FLEX_WRAP, ALIGN,
    JUSTIFY, TEXT_ALIGN, WHITE_SPACE, TEXT_TRANSFORM, VISIBILITY, POINTER_EVENTS,
    BOX_SIZING, BORDER_STYLE,
  };
  for (const [name, en] of Object.entries(enums)) {
    assert.equal(Object.isFrozen(en), true, `${name} must be Object.freeze`);
    const vals = Object.values(en);
    assert.equal(new Set(vals).size, vals.length, `${name} duplicate enum values`);
    assert.deepEqual([...vals].sort((a, b) => a - b), Array.from({ length: vals.length }, (_, i) => i), `${name} must be 0..n-1`);
  }
  assert.equal(DISPLAY.BLOCK, 1);
  assert.equal(UNIT.AUTO, 2);
  assert.equal(UNIT.PX, 0);
  assert.equal(POINTER_EVENTS.AUTO, 0);
});

test('M709 DISPLAY appends table-* values 9..18 after CONTENTS without changing the 80-word stride', () => {
  const tableOrder = [
    ['TABLE', 9, 'table'],
    ['INLINE_TABLE', 10, 'inline-table'],
    ['TABLE_ROW_GROUP', 11, 'table-row-group'],
    ['TABLE_HEADER_GROUP', 12, 'table-header-group'],
    ['TABLE_FOOTER_GROUP', 13, 'table-footer-group'],
    ['TABLE_ROW', 14, 'table-row'],
    ['TABLE_CELL', 15, 'table-cell'],
    ['TABLE_COLUMN_GROUP', 16, 'table-column-group'],
    ['TABLE_COLUMN', 17, 'table-column'],
    ['TABLE_CAPTION', 18, 'table-caption'],
  ];
  for (const [name, value, cssKeyword] of tableOrder) {
    assert.equal(DISPLAY[name], value, `${name} value`);
    assert.equal(DISPLAY[cssKeyword.toUpperCase().replace(/-/g, '_')], value, `${cssKeyword} enum alias`);
  }
  assert.equal(DISPLAY.CONTENTS, 8, 'pre-M709 enum values stay pinned');
  assert.equal(Object.keys(DISPLAY).length, 19, 'DISPLAY has 0..18 contiguous values only');
  assert.deepEqual(
    Object.values(DISPLAY).sort((a, b) => a - b),
    Array.from({ length: 19 }, (_, i) => i),
  );
  assert.equal(STYLE_STRIDE_U32, 80);
  assert.equal(STYLE_U32.DISPLAY, 0);
  assert.equal(Object.keys(STYLE_U32).length, 80);
  const rec = createStyleRecord();
  assert.equal(rec.buffer.byteLength, 320);
  writeStyleU32(rec, STYLE_U32.DISPLAY, DISPLAY.TABLE_CELL);
  assert.equal(readStyleU32(rec, STYLE_U32.DISPLAY), DISPLAY.TABLE_CELL);
  assert.equal(rec.u32.length, 80);
});

test('UNIT/_U/_V pairing, margin/padding/border px float slots 23..34 and kind metadata are consistent', () => {
  const pairs = ['LEFT', 'TOP', 'RIGHT', 'BOTTOM', 'WIDTH', 'HEIGHT', 'MIN_W', 'MAX_W', 'MIN_H', 'MAX_H'];
  for (const p of pairs) {
    const u = STYLE_U32[`${p}_U`];
    const v = STYLE_U32[`${p}_V`];
    assert.equal(v, u + 1, `${p}_V must immediately follow ${p}_U`);
    assert.equal(STYLE_U32_KIND[`${p}_U`], 'unit');
    assert.equal(STYLE_U32_KIND[`${p}_V`], 'float');
  }
  for (const key of ['MT', 'ML', 'MR', 'MB', 'PT', 'PL', 'PR', 'PB', 'BT', 'BL', 'BR', 'BB']) {
    assert.ok(STYLE_U32[key] >= 23 && STYLE_U32[key] <= 34);
    assert.equal(STYLE_U32_KIND[key], 'float');
  }
  assert.equal(new Set(Object.values(STYLE_U32_KIND)).has('int32'), true);
  assert.equal(STYLE_U32_KIND.Z_INDEX, 'int32');
});

test('createStyleRecord and writeStyleDefaults produce documented defaults on shared 320B buffer', () => {
  const rec = createStyleRecord();
  assert.equal(rec.buffer.byteLength, 320);
  assert.equal(rec.f32.buffer, rec.buffer);
  assert.equal(rec.u32.buffer, rec.buffer);
  assert.equal(rec.f32.length, 80);
  assert.equal(rec.u32.length, 80);

  assert.equal(rec.u32[STYLE_U32.DISPLAY], DISPLAY.BLOCK);
  assert.equal(rec.u32[STYLE_U32.POSITION], POSITION.STATIC);
  assert.equal(readStyleF32(rec, STYLE_U32.OPACITY), 1);
  assert.equal(readStyleF32(rec, STYLE_U32.COLOR_A), 1);
  assert.equal(readStyleF32(rec, STYLE_U32.BG_COLOR_A), 0);
  assert.deepEqual(
    [STYLE_U32.BG_COLOR_R, STYLE_U32.BG_COLOR_G, STYLE_U32.BG_COLOR_B, STYLE_U32.BG_COLOR_A].map((idx) => readStyleF32(rec, idx)),
    [0, 0, 0, 0],
  );
  assert.equal(readStyleF32(rec, STYLE_U32.BORDER_COLOR_A), 1);
  assert.equal(readStyleF32(rec, STYLE_U32.FONT_SIZE), 16);
  assert.ok(Math.abs(readStyleF32(rec, STYLE_U32.LINE_HEIGHT) - 19.2) < 1e-5);
  assert.equal(readStyleF32(rec, STYLE_U32.FONT_WEIGHT), 400);
  assert.equal(readStyleU32(rec, STYLE_U32.OVERFLOW_X), OVERFLOW.VISIBLE);
  assert.equal(readStyleU32(rec, STYLE_U32.OVERFLOW_Y), OVERFLOW.VISIBLE);
  assert.equal(readStyleU32(rec, STYLE_U32.POINTER_EVENTS), POINTER_EVENTS.AUTO);
  assert.equal(readStyleI32(rec, STYLE_U32.Z_INDEX), 0);
  assert.equal(readStyleU32(rec, STYLE_U32.GRAD_REF), AUX_NONE);
  assert.equal(readStyleU32(rec, STYLE_U32.TRANSFORM_REF), AUX_NONE);
  assert.equal(readStyleU32(rec, STYLE_U32.AUX_SHADOW_REF), AUX_NONE);
  assert.equal(UNIT.AUTO, readStyleU32(rec, STYLE_U32.WIDTH_U));
  assert.equal(UNIT.NONE, readStyleU32(rec, STYLE_U32.MAX_W_U));
  assert.equal(UNIT.NONE, readStyleU32(rec, STYLE_U32.MAX_H_U));
  for (const key of ['LEFT_U', 'TOP_U', 'RIGHT_U', 'BOTTOM_U', 'HEIGHT_U', 'MIN_W_U', 'MIN_H_U']) {
    assert.equal(UNIT.AUTO, readStyleU32(rec, STYLE_U32[key]), `${key} default must be UNIT.AUTO`);
  }
  assert.equal(STYLE_U32_KIND.FLAGS, 'u32');
  assert.equal(readStyleU32(rec, STYLE_U32.FLAGS), 0);
});

test('StyleRecord helpers share float bits across u32/f32 views and int32 handles negative Z_INDEX', () => {
  const rec = createStyleRecord();
  writeStyleF32(rec, STYLE_U32.WIDTH_V, 123.5);
  assert.equal(readStyleF32(rec.u32, STYLE_U32.WIDTH_V), 123.5);
  assert.equal(new Float32Array(rec.u32.buffer)[STYLE_U32.WIDTH_V], 123.5);

  writeStyleI32(rec, STYLE_U32.Z_INDEX, -42);
  assert.equal(readStyleI32(rec, STYLE_U32.Z_INDEX), -42);
  assert.equal(rec.i32[STYLE_U32.Z_INDEX], -42);
  assert.equal(rec.u32[STYLE_U32.Z_INDEX], 0xffffffd6);

  rec.u32[STYLE_U32.FONT_WEIGHT] = 700;
  writeStyleDefaults(rec);
  assert.equal(readStyleF32(rec.u32, STYLE_U32.FONT_WEIGHT), 400, 'float slot FONT_WEIGHT is read via float view on shared bits');
  assert.equal(readStyleF32(rec, STYLE_U32.FONT_WEIGHT), 400);
});

test('INSTANCE_STRIDE and INSTANCE_ATTRIBS match exact non-overlapping layout within 44 floats', () => {
  assert.equal(INSTANCE_STRIDE_FLOATS, 44);
  assert.equal(INSTANCE_STRIDE_BYTES, 176);
  assert.equal(QUAD_ATTRIB.location, 0);
  assert.equal(QUAD_ATTRIB.size, 2);
  assert.equal(QUAD_ATTRIB.divisor, 0);

  assert.equal(INSTANCE_ATTRIBS.length, 11);
  let cursor = 0;
  for (let i = 0; i < INSTANCE_ATTRIBS.length; i++) {
    const a = INSTANCE_ATTRIBS[i];
    assert.equal(a.location, i + 1);
    assert.equal(a.divisor, 1);
    assert.equal(a.size, 4);
    assert.equal(a.offsetFloats, cursor, `${a.name} offsetFloats mismatch`);
    cursor += a.size;
    assert.equal(Object.isFrozen(a), true);
  }
  assert.equal(cursor, INSTANCE_STRIDE_FLOATS);

  assert.deepEqual(Object.values(RENDER_KIND).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(Object.isFrozen(RENDER_KIND), true);
});

test('writeInstance packs vec4 attributes into exact interleaved slots', () => {
  const buf = new Float32Array(2 * INSTANCE_STRIDE_FLOATS).fill(-999);
  writeInstance(buf, 1, {
    aPosSize: [10, 20, 300, 400],
    aColor: [0.1, 0.2, 0.3, 1],
    aParams: [RENDER_KIND.BOX, 0, -1, 0],
    aClipRect: [0, 0, -1, 0],
  });
  assert.equal(buf[0], -999, 'instance 0 must not be touched');
  const base = INSTANCE_STRIDE_FLOATS;
  assert.deepEqual([...buf.subarray(base, base + 4)], [10, 20, 300, 400]);
  assert.deepEqual([...buf.subarray(base + 16, base + 20)].map((x) => Number(x.toFixed(3))), [0.1, 0.2, 0.3, 1]);
  assert.deepEqual([...buf.subarray(base + 20, base + 24)], [RENDER_KIND.BOX, 0, -1, 0]);
  assert.deepEqual([...buf.subarray(base + 32, base + 36)], [0, 0, -1, 0]);
});

test('validatePlatform accepts complete AirHostPlatform and reports exact missing methods', () => {
  const p = makeMockPlatform();
  assert.deepEqual(validatePlatform(p), { ok: true, missing: [] });
  assert.equal(PLATFORM_METHODS.length, 13);

  delete p.getWebGL2Context;
  p.loadFont = 'not-a-function';
  assert.deepEqual(validatePlatform(p), { ok: false, missing: ['getWebGL2Context', 'loadFont'] });

  const empty = validatePlatform(null);
  assert.equal(empty.ok, false);
  assert.deepEqual(empty.missing, [...PLATFORM_METHODS]);
});

test('AirHostPlatform JSDoc typedef covers every PLATFORM_METHODS entry and forbids WebGL1/Canvas2D fallback', () => {
  const src = readSrcFile('platform-contract.mjs');
  const block = src.match(/@typedef \{Object\} AirHostPlatform([\s\S]*?)\*\//)[1];
  const jsdocProps = [...block.matchAll(/@property (?:\{(?:[^{}]|\{[^{}]*\})*\})\s+(\w+)/g)].map((m) => m[1]);
  assert.deepEqual([...jsdocProps].sort(), [...PLATFORM_METHODS].sort());
  assert.match(src, /fail-fast/);
  assert.match(src, /严禁[\s\S]*回退/);
  assert.match(src, /createDocumentShim/);
});

test('validateDiagnosticsSnapshot accepts honest baseline snapshot with null unmeasured timings', () => {
  const snap = makeValidSnapshot();
  assert.deepEqual(validateDiagnosticsSnapshot(snap), { ok: true, errors: [] });
  assert.equal(AUDIT_GLOBAL_NAME, '__audit');
  assert.equal(AUDIT_ENGINE_TAG, 'air-native');
});

test('validateDiagnosticsSnapshot rejects every omitted DIAGNOSTIC_REQUIRED_FIELDS entry', () => {
  for (const field of DIAGNOSTIC_REQUIRED_FIELDS) {
    const snap = makeValidSnapshot();
    delete snap[field];
    const r = validateDiagnosticsSnapshot(snap);
    assert.equal(r.ok, false, `removing ${field} must fail validation`);
  }
});

test('validateDiagnosticsSnapshot rejects self-reported occluded field on any renderedRun', () => {
  for (const val of [true, false, null, 0]) {
    const snap = makeValidSnapshot();
    snap.renderedRuns[1].occluded = val;
    const r = validateDiagnosticsSnapshot(snap);
    assert.equal(r.ok, false, `occluded=${val} must be rejected`);
    assert.match(r.errors.join(' '), /occluded/);
  }
});

test('validateDiagnosticsSnapshot rejects malformed renderedRuns and engine tag mismatch', () => {
  assert.equal(validateDiagnosticsSnapshot({ ...makeValidSnapshot(), engine: 'legacy-bridge' }).ok, false);
  assert.equal(validateDiagnosticsSnapshot({ ...makeValidSnapshot(), ready: 1 }).ok, false);

  const badKind = makeValidSnapshot();
  badKind.renderedRuns[0].kind = 'rect';
  assert.equal(validateDiagnosticsSnapshot(badKind).ok, false);

  const badRect = makeValidSnapshot();
  badRect.renderedRuns[0].rect = [0, 0, 10];
  assert.equal(validateDiagnosticsSnapshot(badRect).ok, false);

  const nanRect = makeValidSnapshot();
  nanRect.renderedRuns[0].rect = [0, 0, NaN, 10];
  assert.equal(validateDiagnosticsSnapshot(nanRect).ok, false);

  const badIdx = makeValidSnapshot();
  badIdx.renderedRuns[0].instanceIndex = -1;
  assert.equal(validateDiagnosticsSnapshot(badIdx).ok, false);
});

test('lastFrame timing fields require explicit null-or-finite-number, never omission', () => {
  for (const field of LAST_FRAME_TIMING_FIELDS) {
    const okNull = makeValidSnapshot();
    okNull.lastFrame[field] = null;
    assert.equal(validateDiagnosticsSnapshot(okNull).ok, true, `${field}=null must pass`);

    const okNum = makeValidSnapshot();
    okNum.lastFrame[field] = 0;
    assert.equal(validateDiagnosticsSnapshot(okNum).ok, true, `${field}=0 measured value is allowed`);

    const missing = makeValidSnapshot();
    delete missing.lastFrame[field];
    assert.equal(validateDiagnosticsSnapshot(missing).ok, false, `omitting ${field} must fail`);

    const undef = makeValidSnapshot();
    undef.lastFrame[field] = undefined;
    assert.equal(validateDiagnosticsSnapshot(undef).ok, false);

    const neg = makeValidSnapshot();
    neg.lastFrame[field] = -1;
    assert.equal(validateDiagnosticsSnapshot(neg).ok, false);

    const nan = makeValidSnapshot();
    nan.lastFrame[field] = NaN;
    assert.equal(validateDiagnosticsSnapshot(nan).ok, false);
  }
  assert.equal(LAST_FRAME_REQUIRED_FIELDS.length, 8);
});

test('timing fields (bootPrewarmMs/mountMs/firstFrameMs) enforce null-or-nonneg-number and presence', () => {
  for (const key of TIMING_REQUIRED_FIELDS) {
    const nullSnap = makeValidSnapshot();
    nullSnap.timing[key] = null;
    assert.equal(validateDiagnosticsSnapshot(nullSnap).ok, true);

    const missSnap = makeValidSnapshot();
    delete missSnap.timing[key];
    assert.equal(validateDiagnosticsSnapshot(missSnap).ok, false, `missing timing.${key} must fail`);

    const badType = makeValidSnapshot();
    badType.timing[key] = '12ms';
    assert.equal(validateDiagnosticsSnapshot(badType).ok, false);
  }
});

test('nonBlankSample.alphaPixelRatio bounds [0,1] and integer counters are strictly validated', () => {
  for (const bad of [-0.01, 1.01, NaN, Infinity, '0.5']) {
    const snap = makeValidSnapshot();
    snap.nonBlankSample.alphaPixelRatio = bad;
    assert.equal(validateDiagnosticsSnapshot(snap).ok, false);
  }
  for (const ok of [0, 1, 0.5]) {
    const snap = makeValidSnapshot();
    snap.nonBlankSample.alphaPixelRatio = ok;
    assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
  }
  for (const bad of [-1, 1.5, NaN]) {
    const snap = makeValidSnapshot();
    snap.frameCount = bad;
    assert.equal(validateDiagnosticsSnapshot(snap).ok, false);
  }
});

test('validateDiagnosticsSnapshot returns structured errors instead of throwing on primitives', () => {
  for (const bad of [null, undefined, 0, 'snap', true, []]) {
    const r = validateDiagnosticsSnapshot(bad);
    assert.equal(r.ok, false);
    assert.ok(Array.isArray(r.errors) && r.errors.length > 0);
  }
});

test('validateAllContracts cross-checks the whole frozen contract surface with ok:true', () => {
  assert.deepEqual(validateAllContracts(), { ok: true, errors: [] });
  const exported = air;
  for (const name of ['abi', 'vnode', 'style', 'instance', 'platform', 'diagnostics']) {
    assert.ok(name.length > 0);
  }
  assert.equal(typeof exported.createStyleRecord, 'function');
  assert.equal(typeof exported.decodeAirDirectory, 'function');
  assert.equal(typeof exported.validatePlatform, 'function');
  assert.equal(typeof exported.validateDiagnosticsSnapshot, 'function');
});

test('contract source files use zero node: imports, zero eval and zero DOM globals in executable code', () => {
  const files = readdirSync(SRC_DIR_URL).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.length >= 8, `expected 8+ modules in src/air-contracts, saw ${files.length}`);
  for (const file of files) {
    const raw = readSrcFile(file);
    const code = stripComments(raw);
    assert.doesNotMatch(code, /\bfrom\s+['"]node:/, `${file} must not import node:*`);
    assert.doesNotMatch(code, /import\s*\(\s*['"]node:/, `${file} must not dynamic-import node:*`);
    assert.doesNotMatch(code, /\beval\s*\(/, `${file} must not use eval`);
    assert.doesNotMatch(code, /\bnew\s+Function\s*\(/, `${file} must not use new Function`);
    for (const domToken of ['document', 'window', 'HTMLElement', 'getComputedStyle', 'elementFromPoint', 'navigator']) {
      assert.doesNotMatch(code, new RegExp(`\\b${domToken}\\b`), `${file} executable code must not reference ${domToken}`);
    }
  }
});

test('DECISIONS.md appends ADR-026 with all 2026-12-26 ironclad rulings and preserves ADR-001..ADR-025', () => {
  const doc = readFileSync(DECISIONS_URL, 'utf8').replace(/\r\n?/g, '\n');
  assert.match(doc, /^## ADR-026：AIR1 直驱与纯 WebGL2 零 DOM 运行时、本机性能窗与非微信日常测试口径（2026-12-26）$/m);
  for (let n = 1; n <= 25; n++) {
    const tag = `ADR-${String(n).padStart(3, '0')}`;
    assert.ok(doc.includes(`## ${tag}`), `historical ${tag} heading must remain intact`);
  }

  const adr26 = doc.slice(doc.indexOf('## ADR-026：'));
  for (const needle of [
    'overlay.mjs',
    'AIR1',
    'v2',
    'AIR2',
    'Virtual DOM',
    '零 DOM',
    'WebGL2',
    'fail-fast',
    '本机硬件 GPU',
    'windowValid=true',
    'bootPrewarmMs',
    '≤20ms',
    '腾讯云',
    '纯计算',
    '不做任何微信模拟器/真机校准',
    'Muse Ember 1.1',
    'DeepSeek V4.1 Flash',
    'Unsee K3.2 Flash',
    '里程碑汇报不停机',
    '40 分钟定时巡检',
    'ADR-025',
    'occluded',
    'null',
    'Context',
  ]) {
    assert.ok(adr26.includes(needle), `ADR-026 missing required keyword: ${needle}`);
  }
  assert.match(adr26, /Context/);
  assert.match(adr26, /Consequences/);
});
