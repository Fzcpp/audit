import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { ByteWriter } from '../../src/ir/bytes.mjs';
import {
  FLAG_DISABLE_TEMPLATE,
  FLAG_TYPED_STYLE,
  FLAG_WARM_TEMPLATE,
  LK2_HEADER_FIXED_SIZE,
  LK2_KIND_DELTA,
  LK2_KIND_FULL,
  LK2_OPCODES,
  LK2_VERSION,
  ROOT_SENTINEL,
  STYLE_FIELD_COUNT,
  STYLE_FIELD_KEYS,
  buildDeltaFrame,
  buildDeltaInsertTemplate,
  buildFullFrame,
  compileDeltaFrame,
  compileFullFrame,
  computeFontMetricsId,
  computeFontMetricsKey,
  computeStyleFontMetricsId,
  encodeLk2Header,
  encodeNodeRecord,
  encodeStyleRecord,
  encodeTextBundle,
  filterFontSignatureInputs,
  fnv1a32Bytes,
  normalizeDeltaOps,
  normalizeFullPayload,
  normalizeNodeRecord,
  normalizeStyle,
  normalizeTextBundle,
  patchNodeIds,
  validateLk2Header,
  validateTypedStyleRecord,
} from '../../src/lk2/frame.mjs';
import { AUDIT_DIR, importExternalFontSignature, requireExternalSource, requireTypora } from './helpers.mjs';

function createCursor(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  let pos = 0;
  const need = (n) => {
    if (pos + n > bytes.byteLength) throw new Error(`cursor truncated at ${pos} need ${n} length ${bytes.byteLength}`);
  };
  const cursor = {
    get pos() { return pos; },
    set pos(value) { pos = value; },
    u8() { need(1); return view.getUint8(pos++); },
    u16() { need(2); const v = view.getUint16(pos, true); pos += 2; return v; },
    u32() { need(4); const v = view.getUint32(pos, true); pos += 4; return v; },
    f32() { need(4); const v = view.getFloat32(pos, true); pos += 4; return v; },
    f64() { need(8); const v = view.getFloat64(pos, true); pos += 8; return v; },
    varint() {
      let value = 0;
      let mult = 1;
      for (let i = 0; i < 5; i += 1) {
        const byte = cursor.u8();
        if (i === 4 && byte > 0x0f) throw new Error('varint overflow');
        value += (byte & 0x7f) * mult;
        if ((byte & 0x80) === 0) return value >>> 0;
        mult *= 128;
      }
      throw new Error('unterminated varint');
    },
    str() {
      const len = cursor.varint();
      need(len);
      const out = decoder.decode(bytes.subarray(pos, pos + len));
      pos += len;
      return out;
    },
    bool() {
      const b = cursor.u8();
      if (b !== 0 && b !== 1) throw new Error(`bad bool byte ${b}`);
      return b === 1;
    },
    optF32() { return cursor.bool() ? cursor.f32() : null; },
    optString() { return cursor.bool() ? cursor.str() : null; },
    optU32() { return cursor.bool() ? cursor.varint() : null; },
    optF32Array() {
      if (!cursor.bool()) return null;
      const count = cursor.varint();
      const out = [];
      for (let i = 0; i < count; i += 1) out.push(cursor.f32());
      return out;
    },
  };
  return cursor;
}

function parseTaggedValue(r) {
  const tag = r.u8();
  if (tag === 0) return null;
  if (tag === 1) return r.str();
  if (tag === 2) return r.f64();
  if (tag === 3) return r.bool();
  throw new Error(`bad tagged value tag ${tag}`);
}

function parseStyleRecord(r) {
  const marker = r.u8();
  const schemaRev = r.u8();
  const fontMetricsId = r.u32();
  const knownCount = r.varint();
  const fields = [];
  for (let i = 0; i < knownCount; i += 1) fields.push([r.varint(), parseTaggedValue(r)]);
  const extraCount = r.varint();
  const extras = [];
  for (let i = 0; i < extraCount; i += 1) extras.push([r.str(), parseTaggedValue(r)]);
  return { marker, schemaRev, fontMetricsId, fields, extras };
}

function parseFontMetricsPayload(r) {
  return {
    ascent: r.f32(),
    descent: r.f32(),
    strutAscent: r.f32(),
    normalLineHeight: r.optF32(),
    lineAscent: r.f32(),
    lineBoxHeight: r.f32(),
    primaryNormalLineHeight: r.optF32(),
    primaryLineAscent: r.optF32(),
  };
}

function parseOptFontMetrics(r) {
  return r.bool() ? parseFontMetricsPayload(r) : null;
}

function parseTextMetricsPayload(r) {
  return {
    width: r.f32(),
    ascent: r.f32(),
    descent: r.f32(),
    normalLineHeight: r.optF32(),
    xHeight: r.f32(),
    strutAscent: r.f32(),
    lineAscent: r.f32(),
    lineBoxHeight: r.f32(),
  };
}

function parseFirstLineText(r) {
  return {
    width: r.f32(),
    ascent: r.f32(),
    descent: r.f32(),
    normalLineHeight: r.optF32(),
    trimWidth: r.optF32(),
    strutAscent: r.f32(),
    naturalLineHeight: r.optF32(),
    lineAscent: r.f32(),
    lineBoxHeight: r.f32(),
    advances: r.optF32Array(),
  };
}

function parseInlineEntry(r) {
  const kind = r.u8();
  if (kind === 1) return { kind: 'element', nodeId: r.varint() };
  if (kind !== 0) throw new Error(`bad inline kind ${kind}`);
  return {
    kind: 'text',
    width: r.f32(),
    ascent: r.f32(),
    descent: r.f32(),
    normalLineHeight: r.optF32(),
    trimWidth: r.optF32(),
    strutAscent: r.f32(),
    text: r.optString(),
    textOffset: r.optU32(),
    advances: r.optF32Array(),
    lineAscent: r.f32(),
    lineBoxHeight: r.f32(),
    advanceOnly: r.bool(),
    naturalLineHeight: r.optF32(),
    firstLine: r.bool() ? parseFirstLineText(r) : null,
  };
}

function parseTextBundle(r) {
  const text = r.str();
  let inline = null;
  if (r.bool()) {
    const count = r.varint();
    inline = [];
    for (let i = 0; i < count; i += 1) inline.push(parseInlineEntry(r));
  }
  const textMetrics = r.bool() ? parseTextMetricsPayload(r) : null;
  const fontMetrics = parseOptFontMetrics(r);
  const metricsRev = r.u32();
  return { text, inline, textMetrics, fontMetrics, metricsRev };
}

function parseNodeRecord(r) {
  const id = r.varint();
  const parentRaw = r.varint();
  const order = r.varint();
  const styleId = r.varint();
  const textRef = r.varint();
  const tag = r.str();
  const colSpan = r.varint();
  const rowSpan = r.varint();
  const flags = r.u8();
  const intrinsic = (flags & 1) ? [r.f32(), r.f32()] : null;
  let firstLine = null;
  if (flags & 2) {
    firstLine = { styleId: r.varint(), fontMetrics: parseOptFontMetrics(r) };
  }
  return {
    id,
    parentId: parentRaw === ROOT_SENTINEL ? null : parentRaw,
    order,
    styleId,
    textRef,
    tag,
    colSpan,
    rowSpan,
    flags,
    intrinsic,
    firstLine,
    transformContainingBlock: (flags & 4) !== 0,
  };
}

function parseFullFrame(bytes) {
  const header = validateLk2Header(bytes);
  assert.equal(header.kind, LK2_KIND_FULL);
  const r = createCursor(bytes);
  r.pos = header.bodyOffset;
  const rootCount = r.varint();
  const roots = [];
  for (let i = 0; i < rootCount; i += 1) roots.push(r.varint());
  const styleCount = r.varint();
  const styles = new Map();
  for (let i = 0; i < styleCount; i += 1) {
    const id = r.varint();
    styles.set(id, parseStyleRecord(r));
  }
  const textCount = r.varint();
  const texts = new Map();
  for (let i = 0; i < textCount; i += 1) {
    const id = r.varint();
    texts.set(id, parseTextBundle(r));
  }
  const nodeCount = r.varint();
  const nodes = [];
  for (let i = 0; i < nodeCount; i += 1) nodes.push(parseNodeRecord(r));
  assert.equal(r.pos, bytes.byteLength, 'full frame trailing bytes');
  return { header, roots, styles, texts, nodes };
}

function parseDeltaFrame(bytes) {
  const header = validateLk2Header(bytes);
  assert.equal(header.kind, LK2_KIND_DELTA);
  const r = createCursor(bytes);
  r.pos = header.bodyOffset;
  const opCount = r.varint();
  const ops = [];
  for (let i = 0; i < opCount; i += 1) {
    const op = r.u8();
    if (op === 0x01) ops.push({ op, viewport: { width: r.f32(), height: r.f32(), dpr: r.f32() } });
    else if (op === 0x02) ops.push({ op, record: parseNodeRecord(r) });
    else if (op === 0x03) ops.push({ op, nodeId: r.varint() });
    else if (op === 0x04) { const nodeId = r.varint(); const parentRaw = r.varint(); ops.push({ op, nodeId, parentId: parentRaw === ROOT_SENTINEL ? null : parentRaw, order: r.varint() }); }
    else if (op === 0x05) ops.push({ op, nodeId: r.varint(), styleId: r.varint() });
    else if (op === 0x06) ops.push({ op, nodeId: r.varint(), textRef: r.varint() });
    else if (op === 0x07) {
      const parentRaw = r.varint();
      const count = r.varint();
      const childIds = [];
      for (let k = 0; k < count; k += 1) childIds.push(r.varint());
      ops.push({ op, parentId: parentRaw === ROOT_SENTINEL ? null : parentRaw, childIds });
    } else if (op === 0x08) {
      const kind = r.u8();
      const hasNode = r.u8();
      ops.push({ op, kind, nodeId: hasNode === 1 ? r.varint() : null });
    } else if (op === 0x09) ops.push({ op, styleId: r.varint(), style: parseStyleRecord(r) });
    else if (op === 0x0a) ops.push({ op, textId: r.varint(), bundle: parseTextBundle(r) });
    else if (op === 0x0b) ops.push({ op });
    else throw new Error(`bad delta opcode 0x${op.toString(16)}`);
  }
  assert.equal(r.pos, bytes.byteLength, 'delta frame trailing bytes');
  return { header, ops };
}

function assertThrowsCode(fn, code, pattern) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof Error);
    if (code) assert.equal(error.code, code, `expected code ${code}, got ${error.code}: ${error.message}`);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const EMPTY_TEXT = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };

test('LK2 header layout matches v2.rs fixed 24-byte prefix and validates input', () => {
  const treeKey = 'ir:l2:测试';
  const bytes = encodeLk2Header({
    kind: 'delta',
    flags: FLAG_TYPED_STYLE,
    frameId: 0x89abcdef,
    viewport: { width: 800.5, height: 600.25, dpr: 2 },
    treeKey,
  });
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.deepEqual(Array.from(bytes.subarray(0, 4)), [0x4c, 0x4b, 0x32, 0x00]);
  assert.equal(view.getUint16(4, true), LK2_VERSION);
  assert.equal(bytes[6], LK2_KIND_DELTA);
  assert.equal(bytes[7], FLAG_TYPED_STYLE);
  assert.equal(view.getUint32(8, true), 0x89abcdef);
  assert.equal(view.getFloat32(12, true), Math.fround(800.5));
  assert.equal(view.getFloat32(16, true), Math.fround(600.25));
  assert.equal(view.getFloat32(20, true), 2);
  assert.equal(bytes[24], Buffer.byteLength(treeKey, 'utf8'));
  assert.deepEqual(Array.from(bytes.subarray(25)), Array.from(Buffer.from(treeKey, 'utf8')));
  const header = validateLk2Header(bytes);
  assert.equal(header.kind, LK2_KIND_DELTA);
  assert.equal(header.typedStyle, true);
  assert.equal(header.frameId, 0x89abcdef);
  assert.equal(header.treeKey, treeKey);
  assert.equal(header.bodyOffset, 25 + Buffer.byteLength(treeKey, 'utf8'));

  const fullHeader = encodeLk2Header({ kind: 0, flags: FLAG_TYPED_STYLE | FLAG_DISABLE_TEMPLATE, frameId: 7, viewport: { w: 1, h: 2, dpr: 1 }, treeKey: 'k' });
  assert.equal(fullHeader[6], LK2_KIND_FULL);
  assert.equal(fullHeader[7], 0x06);
  assert.equal(LK2_HEADER_FIXED_SIZE, 24);

  assertThrowsCode(() => encodeLk2Header({ kind: 'delta', flags: FLAG_TYPED_STYLE | FLAG_WARM_TEMPLATE, viewport: VIEWPORT, treeKey: 'k' }), 'UNSUPPORTED_FLAGS', /warm/i);
  assertThrowsCode(() => encodeLk2Header({ kind: 'delta', flags: 0, viewport: VIEWPORT, treeKey: 'k' }), 'INVALID_FLAGS', /typed_style/i);
  assertThrowsCode(() => encodeLk2Header({ kind: 'delta', flags: 0x08, viewport: VIEWPORT, treeKey: 'k' }), 'INVALID_FLAGS', /unknown bits/i);
  assertThrowsCode(() => encodeLk2Header({ kind: 'weird', flags: 0x04, viewport: VIEWPORT, treeKey: 'k' }), 'INVALID_KIND', /kind/i);
  assertThrowsCode(() => encodeLk2Header({ kind: 1, flags: 0x04, frameId: -1, viewport: VIEWPORT, treeKey: 'k' }), 'OUT_OF_RANGE', /frameId/i);
  assertThrowsCode(() => encodeLk2Header({ kind: 1, flags: 0x04, viewport: { width: 800, height: 600 }, treeKey: 'k' }), 'MISSING_FIELD', /dpr/);
  assertThrowsCode(() => encodeLk2Header({ kind: 1, flags: 0x04, viewport: { width: -1, height: 600, dpr: 1 }, treeKey: 'k' }), 'OUT_OF_RANGE', /width/);
  assertThrowsCode(() => encodeLk2Header({ kind: 1, flags: 0x04, viewport: { width: 800, height: 600, dpr: 0 }, treeKey: 'k' }), 'OUT_OF_RANGE', /dpr/);
  assertThrowsCode(() => encodeLk2Header({ kind: 1, flags: 0x04, viewport: { width: Number.NaN, height: 600, dpr: 1 }, treeKey: 'k' }), 'INVALID_NUMBER', /width/);
  assertThrowsCode(() => encodeLk2Header({ kind: 1, flags: 0x04, viewport: { width: 1e39, height: 600, dpr: 1 }, treeKey: 'k' }), 'OUT_OF_RANGE', /f32/);
  assertThrowsCode(() => encodeLk2Header({ kind: 1, flags: 0x04, viewport: VIEWPORT, treeKey: 5 }), 'INVALID_TYPE', /treeKey/);
});

test('typed StyleRecord encodes 0xFF/schema 2/FNV id and sorted known + extra TaggedValues', () => {
  assert.equal(STYLE_FIELD_COUNT, 90);
  assert.equal(new Set(STYLE_FIELD_KEYS).size, 90);
  assert.equal(STYLE_FIELD_KEYS[0], 'display');
  assert.equal(STYLE_FIELD_KEYS[3], 'width');
  assert.equal(STYLE_FIELD_KEYS[87], 'opacity');
  assert.equal(STYLE_FIELD_KEYS[89], 'zIndex');

  const style = {
    width: '200px',
    display: 'block',
    opacity: 0.5,
    zIndex: 9,
    '--custom': true,
    extra: 'x',
    unknown: null,
    skipped: undefined,
  };
  const bytes = encodeStyleRecord(style);
  assert.equal(bytes[0], 0xff);
  assert.equal(bytes[1], 2);
  assert.equal(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(2, true), computeFontMetricsId(style));
  const parsed = parseStyleRecord(createCursor(bytes));
  assert.equal(parsed.marker, 0xff);
  assert.equal(parsed.schemaRev, 2);
  assert.equal(parsed.fontMetricsId, computeFontMetricsId(style));
  assert.deepEqual(parsed.fields, [[0, 'block'], [3, '200px'], [87, 0.5], [89, 9]]);
  assert.deepEqual(parsed.extras, [['--custom', true], ['extra', 'x'], ['unknown', null]]);
  const validated = validateTypedStyleRecord(bytes);
  assert.equal(validated.valid, true);
  assert.equal(validated.fieldCount, 4);
  assert.equal(validated.extraCount, 3);
  assert.equal(validated.byteLength, bytes.byteLength);

  // 仅含空样式字段与显式 0 的合法透传
  const emptyExplicit = encodeStyleRecord({}, { fontMetricsId: 0 });
  assert.equal(parseStyleRecord(createCursor(emptyExplicit)).fontMetricsId, 0);
  assertThrowsCode(() => encodeStyleRecord({ width: '10px' }, { fontMetricsId: 0 }), 'FONT_METRICS_ID_MISMATCH', /computed/i);
  assertThrowsCode(() => encodeStyleRecord(style, { fontMetricsId: 123 }), 'FONT_METRICS_ID_MISMATCH', /computed/i);
  const matching = encodeStyleRecord(style, { fontMetricsId: computeFontMetricsId(style) });
  assert.deepEqual(Array.from(matching), Array.from(bytes));

  assert.throws(() => encodeStyleRecord({ width: Number.NaN }), /non-finite/i);
  assert.throws(() => encodeStyleRecord({ width: Infinity }), /non-finite/i);
  assert.throws(() => encodeStyleRecord({ width: { nested: true } }), /unsupported TaggedValue/i);
  assert.throws(() => encodeStyleRecord({ width: [1] }), /unsupported TaggedValue/i);
  assert.deepEqual(normalizeStyle(null), {});
  assert.deepEqual(normalizeStyle({ b: -0, a: undefined, c: true }), { b: 0, c: true });
});

test('font_metrics_id matches canonical L2FS1 wire-string semantics and external font-signature oracle', async (t) => {
  const BASE_KEY_PREFIX = '["L2FS1",["sans-serif"],["px",1098907648],["w",400],["n"],["pct",1120403456],["px",0],["px",0],"none",[],';
  const BASE_KEY_SUFFIX = ',"auto","ltr",[],[]]';
  assert.equal(
    computeFontMetricsKey({}),
    '["L2FS1",["sans-serif"],["px",1098907648],["w",400],["n"],["pct",1120403456],["px",0],["px",0],"none",[],["entries"],"auto","ltr",[],[]]',
  );
  assert.equal(computeFontMetricsId({}), 1908394347);
  assert.equal(computeFontMetricsId({ fontSize: '14px' }), 1276101545);
  assert.equal(computeStyleFontMetricsId({ fontWeight: 700 }), computeFontMetricsId({}));
  assert.equal(fnv1a32Bytes(new Uint8Array(0)), 0);
  assert.equal(fnv1a32Bytes(Uint8Array.of(0x61)), 0xe40c292c);

  // Rust field_span_from_value only exposes string values (wire tag=1); non-string font/extra values hash as absent.
  const defaultId = computeFontMetricsId({});
  assert.equal(computeFontMetricsId({ display: 'block', fontWeight: 700 }), computeFontMetricsId({ display: 'block' }));
  assert.equal(computeFontMetricsId({ fontSize: 14 }), defaultId);
  assert.equal(computeFontMetricsId({ letterSpacing: 2 }), defaultId);
  assert.equal(computeFontMetricsId({ fontKerning: true }), defaultId);
  assert.equal(computeFontMetricsId({ fontWeight: null }), defaultId);
  assert.equal(computeFontMetricsId({ lang: 5 }), defaultId);
  assert.equal(computeFontMetricsId({ writingMode: 1 }), defaultId);
  assert.equal(computeFontMetricsId({ fontFeatureSettings: 123 }), defaultId);
  assert.equal(computeFontMetricsId({ fontFamily: 42, fontSize: 14, fontWeight: 700, fontStyle: true }), defaultId);
  assert.deepEqual(filterFontSignatureInputs({ fontSize: 14, fontFamily: 'Arial', fontWeight: true, fontWeightString: 'x' }), { fontFamily: 'Arial', fontWeightString: 'x' });

  // Rust fs_normalize_feature_value parses i64 exactly (BigInt, not JS parseInt rounding); out-of-i64 integers go Raw.
  assert.equal(
    computeFontMetricsKey({ fontFeatureSettings: '"tnum" 9007199254740993' }),
    `${BASE_KEY_PREFIX}["entries","tnum 9007199254740993"]${BASE_KEY_SUFFIX}`,
  );
  assert.equal(
    computeFontMetricsKey({ fontFeatureSettings: '"tnum" 9223372036854775807' }),
    `${BASE_KEY_PREFIX}["entries","tnum 9223372036854775807"]${BASE_KEY_SUFFIX}`,
  );
  assert.equal(
    computeFontMetricsKey({ fontFeatureSettings: '"tnum" -9223372036854775808' }),
    `${BASE_KEY_PREFIX}["entries","tnum -9223372036854775808"]${BASE_KEY_SUFFIX}`,
  );
  assert.equal(
    computeFontMetricsKey({ fontFeatureSettings: '"tnum" 9223372036854775808' }),
    `${BASE_KEY_PREFIX}["raw","\\"tnum\\" 9223372036854775808"]${BASE_KEY_SUFFIX}`,
  );
  assert.equal(
    computeFontMetricsKey({ fontFeatureSettings: '"tnum" -9223372036854775809' }),
    `${BASE_KEY_PREFIX}["raw","\\"tnum\\" -9223372036854775809"]${BASE_KEY_SUFFIX}`,
  );
  assert.equal(
    computeFontMetricsKey({ fontFeatureSettings: '"tnum" 007' }),
    `${BASE_KEY_PREFIX}["entries","tnum 7"]${BASE_KEY_SUFFIX}`,
  );
  // Wire-semantics computed hash is accepted as an explicit override; mismatches are still rejected.
  const numericStyleBytes = encodeStyleRecord({ fontSize: 14 }, { fontMetricsId: defaultId });
  assert.equal(new DataView(numericStyleBytes.buffer, numericStyleBytes.byteOffset, numericStyleBytes.byteLength).getUint32(2, true), defaultId);
  assertThrowsCode(() => encodeStyleRecord({ fontSize: 14 }, { fontMetricsId: 123 }), 'FONT_METRICS_ID_MISMATCH', /computed/i);

  const oracle = await importExternalFontSignature(t);
  if (!oracle) return;
  const styles = [
    {},
    { fontSize: '14px' },
    { fontSize: '16px' },
    { fontSize: '13.5px', lineHeight: '20px' },
    { fontFamily: 'Arial, sans-serif' },
    { fontFamily: '"Inter", "Noto Sans CJK SC", system-ui' },
    { fontFamily: "'Times New Roman', serif" },
    { fontWeight: 'bold' },
    { fontWeight: 500 },
    { fontWeight: 700 },
    { fontSize: 14 },
    { letterSpacing: 2 },
    { fontKerning: true },
    { lang: 5 },
    { writingMode: 1 },
    { fontWeight: null },
    { fontWeight: 'lighter' },
    { fontStyle: 'italic' },
    { fontStyle: 'oblique 10deg' },
    { fontStyle: 'oblique 0.25turn' },
    { fontStretch: 'condensed' },
    { fontStretch: '112.5%' },
    { letterSpacing: '2px' },
    { letterSpacing: 'normal' },
    { wordSpacing: '1.5px' },
    { textTransform: 'uppercase' },
    { fontVariantNumeric: 'tabular-nums slashed-zero' },
    { fontVariantNumeric: 'tnum' },
    { fontVariantNumeric: 'bogus' },
    { fontFeatureSettings: '"liga" 0, "kern" on' },
    { fontKerning: 'none' },
    { direction: 'rtl' },
    { writingMode: 'vertical-rl' },
    { textOrientation: 'upright' },
    { unicodeBidi: 'embed' },
    { lang: 'zh-CN' },
    { opticalSizing: 'none' },
    { variationSettings: '"wght" 700' },
    { synthesis: 'none' },
    {
      fontSize: '13px',
      fontFamily: 'Arial, sans-serif',
      fontWeight: '700',
      fontStyle: 'italic',
      fontVariantNumeric: 'tnum',
      fontFeatureSettings: '"tnum"',
      letterSpacing: '0.5px',
      wordSpacing: '2px',
      textTransform: 'lowercase',
      direction: 'rtl',
      writingMode: 'vertical-rl',
      lang: 'en',
    },
  ];
  for (const style of styles) {
    const wireStyle = filterFontSignatureInputs(style);
    const expected = oracle.fontSignatureOf(wireStyle);
    assert.equal(computeFontMetricsKey(style), expected.key, `key mismatch for ${JSON.stringify(style)}`);
    assert.equal(computeFontMetricsId(style), expected.hash32 >>> 0, `hash mismatch for ${JSON.stringify(style)}`);
  }
});

test('TextBundle and NodeRecord encode exact v2.rs field order including optional payloads', () => {
  const bundle = {
    text: 'Hi',
    inline: [
      {
        kind: 'text',
        width: 24,
        ascent: 16,
        descent: 4,
        normalLineHeight: 24,
        trimWidth: 20,
        strutAscent: 16,
        text: 'Hi',
        textOffset: 3,
        advances: [12, 12],
        lineAscent: 16,
        lineBoxHeight: 24,
        advanceOnly: true,
        naturalLineHeight: 24,
        firstLine: {
          width: 24,
          ascent: 16,
          descent: 4,
          normalLineHeight: 24,
          trimWidth: 20,
          strutAscent: 16,
          naturalLineHeight: 24,
          lineAscent: 16,
          lineBoxHeight: 24,
          advances: [12, 12],
        },
      },
      { kind: 'element', nodeId: 7 },
    ],
    textMetrics: {
      width: 24,
      ascent: 16,
      descent: 4,
      normalLineHeight: 24,
      xHeight: 8,
      strutAscent: 16,
      lineAscent: 16,
      lineBoxHeight: 24,
    },
    fontMetrics: {
      ascent: 16,
      descent: 4,
      strutAscent: 16,
      normalLineHeight: 24,
      lineAscent: 16,
      lineBoxHeight: 24,
      primaryNormalLineHeight: 24,
      primaryLineAscent: 16,
    },
    metricsRev: 5,
  };
  const bytes = encodeTextBundle(bundle);
  const parsed = parseTextBundle(createCursor(bytes));
  const expected = normalizeTextBundle(bundle);
  assert.deepEqual(parsed, expected);
  assert.equal(parseTextBundle(createCursor(bytes)).metricsRev, 5);

  const emptyBytes = encodeTextBundle(EMPTY_TEXT);
  assert.deepEqual(Array.from(emptyBytes), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(parseTextBundle(createCursor(emptyBytes)), normalizeTextBundle(EMPTY_TEXT));
  assert.throws(() => encodeTextBundle({ text: 5 }), /text/i);
  assert.throws(() => encodeTextBundle({ inline: 'x' }), /inline/i);
  assert.throws(() => encodeTextBundle({ inline: [{ kind: 'element', nodeId: 0 }] }), /nodeId/i);
  assert.throws(() => encodeTextBundle({ inline: [{ kind: 'bogus' }] }), /kind/i);
  assert.throws(() => encodeTextBundle({ metricsRev: -1 }), /metricsRev/i);
  assert.throws(() => encodeTextBundle({ textMetrics: { width: Number.NaN } }), /width/);
  assert.throws(() => encodeTextBundle({ inline: [{ kind: 'text', advances: [1, Infinity] }] }), /advances/i);

  const record = {
    id: 0x1234,
    parentId: null,
    order: 9,
    styleId: 2,
    textRef: 3,
    tag: 'div',
    colSpan: 2,
    rowSpan: 3,
    intrinsic: [40.5, 20.25],
    firstLine: { styleId: 4, fontMetrics: bundle.fontMetrics },
    transformContainingBlock: true,
  };
  const nodeBytes = encodeNodeRecord(record);
  const node = parseNodeRecord(createCursor(nodeBytes));
  assert.equal(node.id, 0x1234);
  assert.equal(node.parentId, null);
  assert.equal(node.order, 9);
  assert.equal(node.styleId, 2);
  assert.equal(node.textRef, 3);
  assert.equal(node.tag, 'div');
  assert.equal(node.colSpan, 2);
  assert.equal(node.rowSpan, 3);
  assert.equal(node.flags, 0x07);
  assert.deepEqual(node.intrinsic, [40.5, 20.25]);
  assert.deepEqual(node.firstLine.styleId, 4);
  assert.deepEqual(node.firstLine.fontMetrics, bundle.fontMetrics);
  assert.equal(node.transformContainingBlock, true);

  // minimal defaults: order=0, colSpan=rowSpan=1, flags=0, root parent sentinel
  const minimal = encodeNodeRecord({ id: 1, parentId: ROOT_SENTINEL, styleId: 1, textRef: 1, tag: 'span' });
  const parsedMinimal = parseNodeRecord(createCursor(minimal));
  assert.deepEqual(parsedMinimal, {
    id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'span', colSpan: 1, rowSpan: 1,
    flags: 0, intrinsic: null, firstLine: null, transformContainingBlock: false,
  });

  assert.throws(() => encodeNodeRecord({ id: 0, styleId: 1, textRef: 1, tag: 'div' }), /NodeId/i);
  assert.throws(() => encodeNodeRecord({ id: ROOT_SENTINEL, styleId: 1, textRef: 1, tag: 'div' }), /NodeId/i);
  assert.throws(() => encodeNodeRecord({ id: 1, parentId: 0, styleId: 1, textRef: 1, tag: 'div' }), /NodeId|parent/i);
  assert.throws(() => encodeNodeRecord({ id: 1, parentId: 1, styleId: 1, textRef: 1, tag: 'div' }), /own parent/i);
  assert.throws(() => encodeNodeRecord({ id: 1, styleId: 0, textRef: 1, tag: 'div' }), /styleId/i);
  assert.throws(() => encodeNodeRecord({ id: 1, styleId: 1, textRef: 0, tag: 'div' }), /textRef/i);
  assert.throws(() => encodeNodeRecord({ id: 1, styleId: 1, textRef: 1, tag: 5 }), /tag/i);
  assert.throws(() => encodeNodeRecord({ id: 1, styleId: 1, textRef: 1, tag: 'div', flags: 0x08 }), /reserved|flags/i);
  assert.throws(() => encodeNodeRecord({ id: 1, styleId: 1, textRef: 1, tag: 'div', flags: 1 }), /intrinsic/i);
  assert.throws(() => encodeNodeRecord({ id: 1, styleId: 1, textRef: 1, tag: 'div', intrinsic: [1, 2], flags: 0 }), /intrinsic/i);
  assert.throws(() => encodeNodeRecord({ id: 1, styleId: 1, textRef: 1, tag: 'div', flags: 4, transformContainingBlock: false }), /transform_containing_block/i);
  assert.throws(() => encodeNodeRecord({ id: 1, styleId: 1, textRef: 1, tag: 'div', intrinsic: [Infinity, 1] }), /intrinsic/i);
});

test('Full frame builder encodes tables and validates topology/references', () => {
  const payload = {
    frameId: 42,
    flags: FLAG_TYPED_STYLE,
    viewport: { width: 800, height: 600, dpr: 2 },
    treeKey: 'ir:l2:full-test',
    roots: [1],
    styles: [
      { id: 1, style: { display: 'block', width: '200px', height: '100px' } },
      [2, { display: 'inline-block', width: '60px' }],
    ],
    texts: [
      { id: 1, bundle: EMPTY_TEXT },
      { id: 2, bundle: { ...EMPTY_TEXT, text: 'ok', metricsRev: 3 } },
    ],
    nodes: [
      { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
      { id: 2, parentId: 1, order: 0, styleId: 2, textRef: 2, tag: 'span', intrinsic: [40, 20], firstLine: { styleId: 2, fontMetrics: { ascent: 14, descent: 4, strutAscent: 14, lineAscent: 14, lineBoxHeight: 20 } } },
    ],
  };
  const bytes = buildFullFrame(payload);
  assert.ok(bytes instanceof Uint8Array);
  const parsed = parseFullFrame(bytes);
  assert.equal(parsed.header.frameId, 42);
  assert.equal(parsed.header.flags, FLAG_TYPED_STYLE);
  assert.equal(parsed.header.viewport.width, 800);
  assert.equal(parsed.header.viewport.dpr, 2);
  assert.equal(parsed.header.treeKey, 'ir:l2:full-test');
  assert.deepEqual(parsed.roots, [1]);
  assert.deepEqual(Array.from(parsed.styles.keys()), [1, 2]);
  assert.equal(parsed.styles.get(1).fontMetricsId, computeFontMetricsId(payload.styles[0].style));
  assert.deepEqual(parsed.styles.get(1).fields, [[0, 'block'], [3, '200px'], [4, '100px']]);
  assert.deepEqual(Array.from(parsed.texts.keys()), [1, 2]);
  assert.equal(parsed.texts.get(2).text, 'ok');
  assert.equal(parsed.texts.get(2).metricsRev, 3);
  assert.equal(parsed.nodes.length, 2);
  assert.equal(parsed.nodes[1].flags, 0x03);
  assert.deepEqual(parsed.nodes[1].intrinsic, [40, 20]);
  assert.equal(parsed.nodes[1].firstLine.styleId, 2);

  const compiled = compileFullFrame(payload);
  assert.deepEqual(compiled.state.roots, [1]);
  assert.equal(compiled.state.highWater, 2);
  assert.equal(compiled.state.styles.size, 2);
  assert.equal(compiled.state.texts.size, 2);
  assert.equal(compiled.state.nodes.get(1).order, 0);
  assert.deepEqual(compiled.bytes, bytes);

  // Empty Full frame is legal
  const empty = buildFullFrame({ viewport: VIEWPORT, treeKey: 'ir:l2:empty', roots: [], styles: [], texts: [], nodes: [] });
  const parsedEmpty = parseFullFrame(empty);
  assert.deepEqual(parsedEmpty.roots, []);
  assert.equal(parsedEmpty.styles.size, 0);
  assert.equal(parsedEmpty.nodes.length, 0);

  // roots order overrides root NodeRecord order; normalized state mirrors Rust session orders
  const twoRoots = normalizeFullPayload({
    viewport: VIEWPORT,
    treeKey: 'ir:l2:roots',
    roots: [2, 1],
    styles: [{ id: 1, style: { display: 'block' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [
      { id: 1, parentId: null, order: 5, styleId: 1, textRef: 1, tag: 'div' },
      { id: 2, parentId: null, order: 9, styleId: 1, textRef: 1, tag: 'div' },
    ],
  });
  assert.deepEqual(twoRoots.roots, [2, 1]);
  assert.equal(twoRoots.nodes.get(2).order, 0);
  assert.equal(twoRoots.nodes.get(1).order, 1);

  const base = {
    viewport: VIEWPORT, treeKey: 't', roots: [1],
    styles: [{ id: 1, style: { display: 'block' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [{ id: 1, parentId: null, styleId: 1, textRef: 1, tag: 'div' }],
  };
  assertThrowsCode(() => buildFullFrame({ ...base, flags: FLAG_WARM_TEMPLATE | FLAG_TYPED_STYLE }), 'UNSUPPORTED_FLAGS', /warm/);
  assertThrowsCode(() => buildFullFrame({ ...base, flags: 0 }), 'INVALID_FLAGS', /typed_style/);
  assertThrowsCode(() => buildFullFrame({ ...base, roots: [1, 1] }), 'DUPLICATE_ID', /duplicate root/i);
  assertThrowsCode(() => buildFullFrame({ ...base, roots: [] }), 'INVALID_NODE', /missing from roots/);
  assertThrowsCode(() => buildFullFrame({ ...base, roots: [2] }), 'UNKNOWN_NODE', /not present/);
  assertThrowsCode(() => buildFullFrame({ ...base, roots: [1], nodes: [{ ...base.nodes[0], parentId: 1 }] }), 'INVALID_NODE', /own parent/i);
  assertThrowsCode(() => buildFullFrame({ ...base, roots: [1, 2], nodes: [...base.nodes, { id: 2, parentId: 1, styleId: 1, textRef: 1, tag: 'div' }] }), 'INVALID_NODE', /root id 2 has parent/i);
  assertThrowsCode(() => buildFullFrame({ ...base, nodes: [{ id: 1, parentId: null, styleId: 1, textRef: 1, tag: 'div' }, { id: 2, parentId: 3, styleId: 1, textRef: 1, tag: 'div' }] }), 'UNKNOWN_PARENT', /missing parent/i);
  assertThrowsCode(() => buildFullFrame({ ...base, nodes: [{ id: 1, parentId: 2, styleId: 1, textRef: 1, tag: 'div' }, { id: 2, parentId: 1, styleId: 1, textRef: 1, tag: 'div' }], roots: [] }), 'INVALID_NODE', /unreachable|missing from roots/i);
  assertThrowsCode(() => buildFullFrame({ ...base, roots: [1, 2], nodes: [...base.nodes, { id: 1, parentId: null, styleId: 1, textRef: 1, tag: 'div' }] }), 'DUPLICATE_ID', /duplicate node_id/i);
  assertThrowsCode(() => buildFullFrame({ ...base, nodes: [{ ...base.nodes[0], styleId: 9 }] }), 'UNKNOWN_STYLE', /missing style_id/i);
  assertThrowsCode(() => buildFullFrame({ ...base, nodes: [{ ...base.nodes[0], textRef: 9 }] }), 'UNKNOWN_TEXT', /missing text_ref/i);
  assertThrowsCode(() => buildFullFrame({ ...base, nodes: [{ ...base.nodes[0], firstLine: { styleId: 9, fontMetrics: null } }] }), 'UNKNOWN_STYLE', /firstLine/i);
  assertThrowsCode(() => buildFullFrame({ ...base, styles: [{ id: 0, style: {} }] }), 'OUT_OF_RANGE', /style/i);
  assertThrowsCode(() => buildFullFrame({ ...base, styles: [{ id: 1, style: {} }, { id: 1, style: {} }] }), 'DUPLICATE_ID', /duplicate style_id/i);
  assertThrowsCode(() => buildFullFrame({ ...base, texts: [{ id: 1, bundle: EMPTY_TEXT }, { id: 1, bundle: EMPTY_TEXT }] }), 'DUPLICATE_ID', /duplicate text_id/i);
  assertThrowsCode(() => buildFullFrame({ ...base, nodes: 'bad' }), 'INVALID_TYPE', /nodes/);
  assertThrowsCode(() => fullWithNodeId(0), 'OUT_OF_RANGE', /NodeId/);
});

function fullWithNodeId(id) {
  return buildFullFrame({
    viewport: VIEWPORT, treeKey: 't', roots: [id],
    styles: [{ id: 1, style: { display: 'block' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [{ id, parentId: null, styleId: 1, textRef: 1, tag: 'div' }],
  });
}

test('Delta frame canonical ordering, all op payloads, and encoder validation', () => {
  const ops = [
    { op: 'SetText', nodeId: 2, textRef: 3 },
    { op: 'SetStyle', nodeId: 2, styleId: 3 },
    { op: 'InsertNode', record: { id: 3, parentId: 1, order: 2, styleId: 3, textRef: 3, tag: 'div' } },
    { op: 'InsertNode', record: { id: 2, parentId: 1, order: 1, styleId: 2, textRef: 3, tag: 'div' } },
    { op: 'SetChildrenOrder', parentId: 1, childIds: [3, 2] },
    { op: 'MoveNode', nodeId: 2, parentId: null, order: 7 },
    { op: 'RemoveSubtree', nodeId: 4 },
    { op: 'UpsertText', textId: 3, bundle: { ...EMPTY_TEXT, text: 'abc' } },
    { op: 'UpsertStyle', styleId: 2, style: { display: 'block' } },
    { op: 'Invalidate', kind: 2, nodeId: 1 },
    { op: 'SetViewport', viewport: { width: 400, height: 300, dpr: 2 } },
  ];
  const bytes = buildDeltaFrame({ frameId: 9, viewport: VIEWPORT, treeKey: 'ir:l2:delta', ops });
  const parsed = parseDeltaFrame(bytes);
  assert.equal(parsed.header.frameId, 9);
  assert.equal(parsed.header.viewport.width, 800);
  assert.deepEqual(parsed.ops.map((op) => op.op), [0x01, 0x09, 0x0a, 0x03, 0x04, 0x07, 0x02, 0x02, 0x05, 0x06, 0x08]);
  assert.deepEqual(parsed.ops[0].viewport, { width: 400, height: 300, dpr: 2 });
  assert.equal(parsed.ops[1].styleId, 2);
  assert.equal(parsed.ops[1].style.marker, 0xff);
  assert.equal(parsed.ops[2].textId, 3);
  assert.equal(parsed.ops[2].bundle.text, 'abc');
  assert.equal(parsed.ops[3].nodeId, 4);
  assert.equal(parsed.ops[4].nodeId, 2);
  assert.equal(parsed.ops[4].parentId, null);
  assert.equal(parsed.ops[4].order, 7);
  assert.deepEqual(parsed.ops[5].childIds, [3, 2]);
  assert.equal(parsed.ops[6].record.id, 2);
  assert.equal(parsed.ops[7].record.id, 3);
  assert.equal(parsed.ops[8].nodeId, 2);
  assert.equal(parsed.ops[8].styleId, 3);
  assert.equal(parsed.ops[9].nodeId, 2);
  assert.equal(parsed.ops[9].textRef, 3);
  assert.equal(parsed.ops[10].kind, 2);
  assert.equal(parsed.ops[10].nodeId, 1);

  const numericOps = normalizeDeltaOps([
    { op: LK2_OPCODES.SET_STYLE, nodeId: 1, styleId: 1 },
    { op: LK2_OPCODES.INSERT_NODE, record: { id: 2, parentId: 1, styleId: 1, textRef: 1, tag: 'div' } },
    { op: LK2_OPCODES.UPSERT_STYLE, styleId: 1, style: { display: 'block' } },
    { op: LK2_OPCODES.SET_VIEWPORT, width: 10, height: 20, dpr: 1 },
  ]);
  assert.deepEqual(numericOps.map((op) => op.op), [0x01, 0x09, 0x02, 0x05]);

  // Reset must be the only op, and encodes as a single 0x0B byte after ops_count=1
  const resetBytes = buildDeltaFrame({ frameId: 3, viewport: VIEWPORT, treeKey: 'ir:l2:reset', ops: [{ op: 'Reset' }] });
  const resetParsed = parseDeltaFrame(resetBytes);
  assert.deepEqual(resetParsed.ops, [{ op: 0x0b }]);
  assertThrowsCode(() => buildDeltaFrame({ viewport: VIEWPORT, treeKey: 't', ops: [{ op: 'Reset' }, { op: 'SetStyle', nodeId: 1, styleId: 1 }] }), 'INVALID_OP', /only op/i);

  // Empty delta: ops_count=0 and no body bytes
  const emptyDelta = compileDeltaFrame({ frameId: 4, viewport: VIEWPORT, treeKey: 't', ops: [] });
  assert.deepEqual(emptyDelta.ops, []);
  assert.deepEqual(parseDeltaFrame(emptyDelta.bytes).ops, []);

  // Same-id upsert immutability within one frame
  assertThrowsCode(() => buildDeltaFrame({
    viewport: VIEWPORT, treeKey: 't', ops: [
      { op: 'UpsertStyle', styleId: 1, style: { display: 'block' } },
      { op: 'UpsertStyle', styleId: 1, style: { display: 'flex' } },
    ],
  }), 'UPSERT_IMMUTABLE', /UpsertStyle 1/);
  const idempotentStyle = buildDeltaFrame({
    viewport: VIEWPORT, treeKey: 't', ops: [
      { op: 'UpsertStyle', styleId: 1, style: { display: 'block' } },
      { op: 'UpsertStyle', styleId: 1, style: { display: 'block' } },
    ],
  });
  assert.equal(parseDeltaFrame(idempotentStyle).ops.length, 2);
  assertThrowsCode(() => buildDeltaFrame({
    viewport: VIEWPORT, treeKey: 't', ops: [
      { op: 'UpsertText', textId: 1, bundle: EMPTY_TEXT },
      { op: 'UpsertText', textId: 1, bundle: { ...EMPTY_TEXT, text: 'x' } },
    ],
  }), 'UPSERT_IMMUTABLE', /UpsertText 1/);

  // InsertNode ids must be ascending and parent-before-child within the frame
  assertThrowsCode(() => buildDeltaFrame({
    viewport: VIEWPORT, treeKey: 't', ops: [
      { op: 'InsertNode', record: { id: 5, parentId: 1, styleId: 1, textRef: 1, tag: 'div' } },
      { op: 'InsertNode', record: { id: 5, parentId: 1, styleId: 1, textRef: 1, tag: 'div' } },
    ],
  }), 'INSERT_ORDER', /strictly ascending/i);
  assertThrowsCode(() => buildDeltaFrame({
    viewport: VIEWPORT, treeKey: 't', ops: [
      { op: 'InsertNode', record: { id: 5, parentId: 6, styleId: 1, textRef: 1, tag: 'div' } },
      { op: 'InsertNode', record: { id: 6, parentId: 1, styleId: 1, textRef: 1, tag: 'div' } },
    ],
  }), 'INSERT_ORDER', /parent 6.*smaller id/i);
  const parentFirst = buildDeltaFrame({
    viewport: VIEWPORT, treeKey: 't', ops: [
      { op: 'InsertNode', record: { id: 5, parentId: 4, styleId: 1, textRef: 1, tag: 'div' } },
      { op: 'InsertNode', record: { id: 4, parentId: 1, styleId: 1, textRef: 1, tag: 'div' } },
    ],
  });
  const parentFirstParsed = parseDeltaFrame(parentFirst);
  assert.deepEqual(parentFirstParsed.ops.map((op) => op.record.id), [4, 5]);
  assert.equal(parentFirstParsed.ops[1].record.parentId, 4);

  // Invalid enum / ranges
  assertThrowsCode(() => buildDeltaFrame({ viewport: VIEWPORT, treeKey: 't', ops: [{ op: 0x0d, nodeId: 1, templateId: 1 }] }), 'UNSUPPORTED_OP', /warm/i);
  assertThrowsCode(() => buildDeltaFrame({ viewport: VIEWPORT, treeKey: 't', ops: [{ op: 0x0c }] }), 'INVALID_OP', /unknown opcode/i);
  assertThrowsCode(() => buildDeltaFrame({ viewport: VIEWPORT, treeKey: 't', ops: [{ op: 'Nope' }] }), 'INVALID_OP', /unknown op name/i);
  assertThrowsCode(() => buildDeltaFrame({ viewport: VIEWPORT, treeKey: 't', ops: [{ op: 'MoveNode', nodeId: 1, order: 0 }] }), 'MISSING_FIELD', /parentId/);
  assertThrowsCode(() => buildDeltaFrame({ viewport: VIEWPORT, treeKey: 't', ops: [{ op: 'MoveNode', nodeId: 1, parentId: 0, order: 0 }] }), 'OUT_OF_RANGE', /parentId|NodeId/);
  assertThrowsCode(() => buildDeltaFrame({ viewport: VIEWPORT, treeKey: 't', ops: [{ op: 'SetStyle', nodeId: 1, styleId: 0 }] }), 'OUT_OF_RANGE', /styleId/);
  assertThrowsCode(() => buildDeltaFrame({ viewport: VIEWPORT, treeKey: 't', ops: [{ op: 'SetText', nodeId: 1, textRef: 0 }] }), 'OUT_OF_RANGE', /textRef/);
  assertThrowsCode(() => buildDeltaFrame({ viewport: VIEWPORT, treeKey: 't', ops: [{ op: 'SetChildrenOrder', parentId: 1, childIds: [2, 2] }] }), 'DUPLICATE_ID', /duplicate child/i);
  assertThrowsCode(() => buildDeltaFrame({ viewport: VIEWPORT, treeKey: 't', ops: [{ op: 'SetChildrenOrder', parentId: 1, childIds: [1] }] }), 'INVALID_OP', /own child/i);
  assertThrowsCode(() => buildDeltaFrame({ viewport: VIEWPORT, treeKey: 't', ops: [{ op: 'SetChildrenOrder', childIds: [] }] }), 'MISSING_FIELD', /parentId/);
  assertThrowsCode(() => buildDeltaFrame({ viewport: VIEWPORT, treeKey: 't', ops: [{ op: 'Invalidate', kind: 256 }] }), 'OUT_OF_RANGE', /kind/);
  assertThrowsCode(() => buildDeltaFrame({ viewport: VIEWPORT, treeKey: 't', ops: [{ op: 'Invalidate', kind: 1, hasNode: true }] }), 'MISSING_FIELD', /nodeId/);
  assertThrowsCode(() => buildDeltaFrame({ viewport: VIEWPORT, treeKey: 't', ops: [{ op: 'UpsertStyle', styleId: 1 }] }), 'MISSING_FIELD', /style/);
  assertThrowsCode(() => buildDeltaFrame({ viewport: VIEWPORT, treeKey: 't', ops: [{ op: 'UpsertText', textId: 1 }] }), 'MISSING_FIELD', /bundle/);
  assertThrowsCode(() => buildDeltaFrame({ treeKey: 't', ops: [] }), 'MISSING_FIELD', /viewport/);
  assertThrowsCode(() => buildDeltaFrame({ viewport: VIEWPORT, treeKey: 't', flags: 0x01, ops: [] }), 'UNSUPPORTED_FLAGS', /warm/);
});

test('5-byte LEB128 Insert template supports patchNodeIds for roots, local parents, and literals', () => {
  const tpl = buildDeltaInsertTemplate({
    frameId: 77,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:tpl',
    nodes: [
      { parentLocalIndex: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
      { parentLocalIndex: 0, order: 1, styleId: 1, textRef: 1, tag: 'span' },
      { parentId: 4, order: 2, styleId: 1, textRef: 1, tag: 'div' },
    ],
  });
  assert.equal(tpl.slots.length, 3);
  assert.deepEqual(tpl.slots[0], { localIndex: 0, nodeIdOffset: tpl.nodeIdOffsets[0], parentIdOffset: tpl.parentIdOffsets[0], localParentIndex: null });
  assert.deepEqual(tpl.slots[1], { localIndex: 1, nodeIdOffset: tpl.nodeIdOffsets[1], parentIdOffset: tpl.parentIdOffsets[1], localParentIndex: 0 });
  assert.equal(tpl.slots[2].localIndex, 2);
  assert.equal(tpl.slots[2].parentIdOffset, undefined);
  assert.equal(tpl.parentIdOffsets.length, 2);

  const patched = tpl.bytes.slice();
  patchNodeIds(patched, 100, tpl.slots);
  const parsed = parseDeltaFrame(patched);
  assert.deepEqual(parsed.ops.map((op) => op.op), [0x02, 0x02, 0x02]);
  assert.equal(parsed.ops[0].record.id, 100);
  assert.equal(parsed.ops[0].record.parentId, null);
  assert.equal(parsed.ops[1].record.id, 101);
  assert.equal(parsed.ops[1].record.parentId, 100);
  assert.equal(parsed.ops[2].record.id, 102);
  assert.equal(parsed.ops[2].record.parentId, 4);
  // Original template still holds zero placeholders (patch copies are used on caller bytes only)
  assert.notDeepEqual(patched, tpl.bytes);

  const single = buildDeltaInsertTemplate({
    viewport: VIEWPORT, treeKey: 't', nodes: [{ parentId: 1, styleId: 2, textRef: 1, tag: 'div' }],
  });
  assert.equal(single.slots[0].parentIdOffset, undefined);
  const singlePatched = single.bytes.slice();
  patchNodeIds(singlePatched, 0xfffffffe, single.slots);
  const parsedSingle = parseDeltaFrame(singlePatched);
  assert.equal(parsedSingle.ops[0].record.id, 0xfffffffe);
  assert.equal(parsedSingle.ops[0].record.parentId, 1);

  assertThrowsCode(() => buildDeltaInsertTemplate({ viewport: VIEWPORT, treeKey: 't', nodes: [{ parentLocalIndex: 0, styleId: 1, textRef: 1, tag: 'div' }] }), 'OUT_OF_RANGE', /parentLocalIndex/);
  assertThrowsCode(() => buildDeltaInsertTemplate({ viewport: VIEWPORT, treeKey: 't', nodes: [{ parentLocalIndex: 0, parentId: 3, styleId: 1, textRef: 1, tag: 'div' }] }), 'INVALID_TYPE', /mutually exclusive/);
});

test('external v2.rs protocol constants and encoder order remain aligned', (t) => {
  const info = requireTypora(t);
  if (!info) return;
  const v2 = requireExternalSource(t, info, 'layout-kernel/src/v2.rs');
  if (v2 === null) return;
  assert.ok(v2.includes('const MAGIC_IN: &[u8; 4] = b"LK2\\0";'));
  assert.ok(v2.includes('const VERSION: u16 = 2;'));
  assert.ok(v2.includes('const STYLE_TYPED_MARKER: u8 = 0xFF;'));
  assert.ok(v2.includes('pub const STYLE_SCHEMA_REV: u8 = 2;'));
  assert.ok(v2.includes('const NODE_FLAG_INTRINSIC: u8 = 0x01;'));
  assert.ok(v2.includes('const NODE_FLAG_FIRST_LINE: u8 = 0x02;'));
  const order = [
    'magic "LK2\\0"(4)', 'version u16=2', 'kind u8(0=Full,1=Delta)', 'flags u8(0x01 warm,0x02 disable_template,0x04 typed_style)',
    'frame_id u32', 'viewport {width f32, height f32, dpr f32}', 'tree_key str',
  ];
  let last = -1;
  for (const token of order) {
    const at = v2.indexOf(token);
    assert.ok(at > last, `v2.rs header order token ${token}`);
    last = at;
  }
  const bundleStart = v2.indexOf('fn decode_text_bundle');
  const bundleEnd = v2.indexOf('struct ParsedNode', bundleStart);
  const bundleSrc = v2.slice(bundleStart, bundleEnd);
  let cursor = -1;
  for (const token of ['let text = r.string()?', 'let inline = if r.bool_()?', 'let text_metrics = if r.bool_()?', 'let font_metrics = if r.bool_()?', 'let metrics_rev = r.u32le()?']) {
    const at = bundleSrc.indexOf(token);
    assert.ok(at > cursor, `decode_text_bundle order ${token}`);
    cursor = at;
  }
  const nodeStart = v2.indexOf('fn decode_node_record');
  const nodeEnd = v2.indexOf('fn style_key_mask', nodeStart);
  const nodeSrc = v2.slice(nodeStart, nodeEnd);
  cursor = -1;
  for (const token of ['let id = r.varint()?', 'let parent_raw = r.varint()?', 'let order = r.varint()?', 'let style_id = r.varint()?', 'let text_ref = r.varint()?', 'let tag = r.string()?', 'let col_span = r.varint()?', 'let row_span = r.varint()?', 'let flags = r.u8()?']) {
    const at = nodeSrc.indexOf(token);
    assert.ok(at > cursor, `decode_node_record order ${token}`);
    cursor = at;
  }
  const opLines = [
    '0x01 SetViewport', '0x02 InsertNode', '0x03 RemoveSubtree', '0x04 MoveNode', '0x05 SetStyle',
    '0x06 SetText', '0x07 SetChildrenOrder', '0x08 Invalidate', '0x09 UpsertStyle', '0x0A UpsertText', '0x0B Reset',
  ];
  for (const token of opLines) assert.ok(v2.includes(token), `v2.rs opcode doc ${token}`);
  assert.equal(STYLE_FIELD_COUNT, 90);
  assert.equal(STYLE_FIELD_KEYS[89], 'zIndex');
});

test('M153 adversarial: lone-surrogate font hashing follows wire replacement and sparse arrays reject honestly', () => {
  const loneHigh = { fontFamily: '\ud800abc' };
  const replacement = { fontFamily: '\ufffdabc' };
  assert.equal(computeFontMetricsKey(loneHigh), computeFontMetricsKey(replacement));
  assert.equal(computeFontMetricsId(loneHigh), computeFontMetricsId(replacement));
  assert.equal(computeFontMetricsId({ fontFamily: '\udc00x' }), computeFontMetricsId({ fontFamily: '\ufffdx' }));
  assert.equal(computeFontMetricsId({ fontFamily: 'a\ud800' }), computeFontMetricsId({ fontFamily: 'a\ufffd' }));
  const pairKey = computeFontMetricsKey({ fontFamily: '\ud800\udc00' });
  assert.ok(pairKey.includes('\\ud800\\udc00'), `valid pair must keep double escape, got ${pairKey}`);
  assert.notEqual(computeFontMetricsId({ fontFamily: '\ud800\udc00' }), computeFontMetricsId({ fontFamily: '\ufffd\ufffd' }));

  const recordBytes = encodeStyleRecord({ fontFamily: '\ud800abc' });
  const validated = validateTypedStyleRecord(recordBytes);
  assert.equal(validated.fontMetricsId, computeFontMetricsId(replacement));

  const sparseInline = [{ kind: 'element', nodeId: 1 }, , { kind: 'element', nodeId: 2 }];
  const normalized = normalizeTextBundle({ inline: sparseInline });
  assert.equal(normalized.inline.length, 3);
  assert.equal(0 in normalized.inline, true);
  assert.equal(1 in normalized.inline, false);
  assert.equal(2 in normalized.inline, true);
  assertThrowsCode(() => encodeTextBundle({ inline: sparseInline }), 'INVALID_TYPE', /sparse|inline/i);
  assertThrowsCode(() => normalizeDeltaOps((() => { const a = new Array(2); a[1] = { op: 'SetStyle', nodeId: 1, styleId: 1 }; return a; })()), 'INVALID_TYPE', /ops\[0\]/);
});

test('src/lk2 is browser-safe: no Node builtin imports, no eval/new Function, only local imports', () => {
  const lk2Dir = path.join(AUDIT_DIR, 'src', 'lk2');
  const files = readdirSync(lk2Dir).filter((name) => name.endsWith('.mjs')).sort();
  assert.ok(files.includes('frame.mjs'));
  assert.ok(files.includes('result.mjs'));
  assert.ok(files.includes('session.mjs'));
  for (const file of files) {
    const source = readFileSync(path.join(lk2Dir, file), 'utf8');
    assert.doesNotMatch(source, /from\s+['"]node:/, `${file}: node: import`);
    assert.doesNotMatch(source, /\brequire\s*\(/, `${file}: require()`);
    assert.doesNotMatch(source, /\beval\s*\(/, `${file}: eval()`);
    assert.doesNotMatch(source, /new\s+Function\b/, `${file}: new Function`);
    assert.doesNotMatch(source, /\bprocess\.env\b/, `${file}: process.env`);
    assert.doesNotMatch(source, /\bBuffer\b/, `${file}: Buffer`);
    for (const match of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const spec = match[1];
      assert.ok(spec.startsWith('.'), `${file}: non-relative import ${spec}`);
      assert.ok(!spec.includes('node:'), `${file}: node import ${spec}`);
    }
  }
});
