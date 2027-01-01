import test from 'node:test';
import assert from 'node:assert/strict';
import './wasm-default.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createLayoutEngine, styleFieldsPartsSnapshot } from '../../src/air-layout/engine.mjs';

// M457: styleFieldsParts fast paths must keep the exact fingerprint part list
// (values, order, key spelling) of the pre-optimization reference walker.

const REF_STYLE_DIRECT_KEYS = [
  'aspectRatio', 'aspect-ratio', 'verticalAlign', 'vertical-align',
  'textOverflow', 'text-overflow', 'alignSelf', 'align-self', 'alignContent', 'align-content',
  'order', 'tableLayout', 'table-layout', 'borderCollapse', 'border-collapse', 'borderSpacing',
  'border-spacing', 'captionSide', 'caption-side', 'emptyCells', 'empty-cells',
  'margin',
  'top', 'mt', 'marginTop', 'margin-top',
  'right', 'mr', 'marginRight', 'margin-right',
  'bottom', 'mb', 'marginBottom', 'margin-bottom',
  'left', 'ml', 'marginLeft', 'margin-left',
  'block-start', 'block-end', 'inline-start', 'inline-end', 'marginAll', 'margins',
];
const REF_MARGIN_LOWER_KEYS = new Set([
  'margin', 'marginall',
  'top', 'mt', 'margintop', 'margin-top',
  'right', 'mr', 'marginright', 'margin-right',
  'bottom', 'mb', 'marginbottom', 'margin-bottom',
  'left', 'ml', 'marginleft', 'margin-left',
  'block-start', 'block-end', 'inline-start', 'inline-end',
]);
const REF_GP_PROPS = [
  'aspect-ratio', 'vertical-align', 'text-overflow', 'align-self', 'align-content', 'order',
  'table-layout', 'border-collapse', 'border-spacing', 'caption-side', 'empty-cells',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
];
const REF_V2_WORDS = 128;

function refSafeGet(obj, key) {
  try { return obj ? obj[key] : undefined; } catch (_e) { return undefined; }
}
function refIsStyleRecordLike(value) {
  if (!value || typeof value !== 'object') return false;
  if (value instanceof ArrayBuffer || Object.prototype.toString.call(value) === '[object ArrayBuffer]') return true;
  if (ArrayBuffer.isView(value)) return true;
  const bufIsAB = value.buffer instanceof ArrayBuffer
    || Object.prototype.toString.call(value.buffer) === '[object ArrayBuffer]';
  if (bufIsAB && (!value.u32 || !value.f32)) return true;
  return !!value.f32 && !!value.u32 && ArrayBuffer.isView(value.f32) && ArrayBuffer.isView(value.u32);
}
function refRawV2Words(record) {
  try {
    if (record instanceof ArrayBuffer || Object.prototype.toString.call(record) === '[object ArrayBuffer]') {
      if (record.byteLength >= REF_V2_WORDS * 4) return new Uint32Array(record, 0, REF_V2_WORDS);
      return null;
    }
    if (ArrayBuffer.isView(record)) {
      if (record.byteLength >= REF_V2_WORDS * 4) {
        return new Uint32Array(record.buffer, record.byteOffset, REF_V2_WORDS);
      }
      return null;
    }
    if (record.buffer instanceof ArrayBuffer && (!record.u32 || !record.f32)) {
      if (record.buffer.byteLength >= REF_V2_WORDS * 4) return new Uint32Array(record.buffer, 0, REF_V2_WORDS);
      return null;
    }
    if (record.u32 && typeof record.u32.length === 'number' && record.u32.length >= REF_V2_WORDS) {
      return record.u32;
    }
  } catch (_e) { /* ignore */ }
  return null;
}
function refRecordBitsText(record) {
  const v2 = refRawV2Words(record);
  if (!v2) return 'rec-v1-unsupported';
  let s = '';
  for (let i = 0; i < REF_V2_WORDS; i++) s += (v2[i] >>> 0).toString(36) + '.';
  return s;
}
function refScalarValue(v, depth) {
  if (v == null) return v === null ? null : undefined;
  const t = typeof v;
  if (t !== 'object') return t === 'string' || t === 'number' || t === 'boolean' ? v : String(v);
  return refScalarText(v, depth);
}
function refFieldValue(v) {
  return v == null || v === '' ? null : refScalarValue(v, 3);
}
function refScalarText(v, depth) {
  if (v == null) return '';
  const t = typeof v;
  if (t === 'string') return v;
  if (t === 'number') return Number.isNaN(v) ? 'NaN' : String(v);
  if (t === 'boolean' || t === 'bigint') return String(v);
  if (t !== 'object') return '';
  if (refIsStyleRecordLike(v)) return 'SR:' + refRecordBitsText(v) + '|' + refStyleFieldsPartsText(v);
  if (ArrayBuffer.isView(v)) {
    const len = Math.min(v.length, 64);
    let s = 'TA:';
    for (let i = 0; i < len; i++) s += String(v[i]) + ',';
    return s;
  }
  if (v instanceof ArrayBuffer || Object.prototype.toString.call(v) === '[object ArrayBuffer]') {
    return 'AB:' + new Uint32Array(v, 0, Math.min(REF_V2_WORDS, Math.floor(v.byteLength / 4))).join(',');
  }
  if (depth <= 0) return 'obj';
  if (Array.isArray(v)) {
    let s = '[';
    for (let i = 0; i < v.length && i < 64; i++) s += refScalarText(v[i], depth - 1) + ',';
    return s + ']';
  }
  let s = '{';
  try {
    const keys = Object.keys(v).sort();
    for (let i = 0; i < keys.length && i < 64; i++) s += keys[i] + ':' + refScalarText(refSafeGet(v, keys[i]), depth - 1) + ',';
  } catch (_e) { return s + 'err'; }
  return s + '}';
}
function refStyleFieldsPartsText(source) {
  const parts = [];
  refStyleFieldsParts(source, parts, 0);
  return parts.join('|');
}
function refStyleFieldsParts(source, sink, depth) {
  if (source == null || depth > 3) return;
  if (typeof source === 'string') {
    if (source) sink.push('#css', source);
    return;
  }
  if (typeof source !== 'object') return;
  try {
    for (let i = 0; i < REF_STYLE_DIRECT_KEYS.length; i++) {
      const key = REF_STYLE_DIRECT_KEYS[i];
      const val = refFieldValue(source[key]);
      if (val !== null && val !== undefined && val !== '') sink.push(key, val);
    }
    const css = source.cssText;
    if (typeof css === 'string') {
      if (css) sink.push('#css', css);
    }
    if (typeof source.getPropertyValue === 'function') {
      const gp = source.getPropertyValue;
      for (let i = 0; i < REF_GP_PROPS.length; i++) {
        const prop = REF_GP_PROPS[i];
        try {
          const v = gp.call(source, prop);
          if (typeof v === 'string' && v.trim()) sink.push('gp:' + prop, v);
        } catch (_e) { /* ignore */ }
      }
    }
    try {
      const keys = Object.keys(source);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (!REF_MARGIN_LOWER_KEYS.has(key.trim().toLowerCase())) continue;
        const val = refFieldValue(source[key]);
        if (val !== null && val !== undefined && val !== '') sink.push(key, val);
      }
    } catch (_e) { /* ignore */ }
    const margins = source.margins;
    if (margins && typeof margins === 'object' && margins !== source) {
      refStyleFieldsParts(margins, sink, depth + 1);
    }
  } catch (_e) { sink.push('#err'); }
}
function refParts(source) {
  const parts = [];
  refStyleFieldsParts(source, parts, 0);
  return parts;
}

function cssStyleLike(entries) {
  return {
    cssText: entries.cssText || '',
    getPropertyValue(prop) {
      if (entries.throwOn === prop) throw new Error('boom');
      return entries.gp && entries.gp[prop] !== undefined ? entries.gp[prop] : '';
    },
  };
}

test('styleFieldsParts matches reference for string, number, null and empty sources', () => {
  const cases = [
    'color: red; margin: 4px',
    '',
    null,
    undefined,
    0,
    42,
    true,
    { },
    { aspectRatio: '16 / 9', verticalAlign: 'middle', textOverflow: 'ellipsis', order: 3 },
    { 'aspect-ratio': '2', 'vertical-align': 'top', 'margin-top': '1px', 'margin-left': 0 },
  ];
  for (const source of cases) {
    assert.deepEqual(styleFieldsPartsSnapshot(source), refParts(source), `case ${JSON.stringify(source)}`);
  }
});

test('styleFieldsParts matches reference for margin aliases in arbitrary case and whitespace', () => {
  const source = {
    margin: '1px 2px',
    ' marginTop ': '5px',
    'MarginTop': '6px',
    'MARGINLEFT': '7px',
    'margin-right': '8px',
    mb: 9,
    'BLOCK-START': '10px',
    inlineEnd: '11px',
    marginAll: '12px',
    unrelated: 'ignored',
    width: '100px',
  };
  assert.deepEqual(styleFieldsPartsSnapshot(source), refParts(source));
  // Repeated calls keep the same order and never leak memo state across keys.
  assert.deepEqual(styleFieldsPartsSnapshot(source), refParts(source));
  assert.deepEqual(
    styleFieldsPartsSnapshot({ 'MarginTop': '1px', 'margintop': '2px', ' MARGIN-TOP ': '3px' }),
    refParts({ 'MarginTop': '1px', 'margintop': '2px', ' MARGIN-TOP ': '3px' }),
  );
});

test('styleFieldsParts matches reference for getPropertyValue and nested margins', () => {
  const gpSource = cssStyleLike({
    cssText: 'margin: 2px; vertical-align: middle;',
    gp: {
      margin: '2px',
      'margin-top': '3px',
      'vertical-align': 'middle',
      'text-overflow': '   ',
      order: '4',
    },
  });
  assert.deepEqual(styleFieldsPartsSnapshot(gpSource), refParts(gpSource));

  const nested = {
    aspectRatio: '1 / 1',
    margins: {
      marginTop: '4px',
      margins: { marginLeft: '8px', margins: { marginBottom: '2px', margins: { marginRight: '1px' } } },
    },
  };
  assert.deepEqual(styleFieldsPartsSnapshot(nested), refParts(nested));

  const throwingGp = cssStyleLike({ throwOn: 'margin-top', gp: { margin: '1px' } });
  assert.deepEqual(styleFieldsPartsSnapshot(throwingGp), refParts(throwingGp));
});

test('styleFieldsParts matches reference for typed records, arrays and object values', () => {
  const record = encodeStyleRecordV2({ display: 'block', width: 120, marginTop: 4 });
  const sources = [
    record,
    { record, aspectRatio: record, verticalAlign: [1, 2, { x: 'y' }] },
    { order: { b: 2, a: 1 }, margins: record },
    { margin: new Uint8Array([1, 2, 3]), top: '5px' },
    { margin: { auto: true }, left: 0, right: false },
    new Uint32Array(128),
  ];
  for (const source of sources) {
    assert.deepEqual(styleFieldsPartsSnapshot(source), refParts(source));
  }
});

test('styleFieldsParts reflects field mutations immediately (no stale cache)', () => {
  const source = { aspectRatio: '16 / 9', marginTop: '2px' };
  assert.deepEqual(styleFieldsPartsSnapshot(source), refParts(source));
  source.marginTop = '9px';
  assert.deepEqual(styleFieldsPartsSnapshot(source), refParts(source));
  delete source.marginTop;
  source.verticalAlign = 'bottom';
  assert.deepEqual(styleFieldsPartsSnapshot(source), refParts(source));
  source.margins = { marginLeft: '3px' };
  assert.deepEqual(styleFieldsPartsSnapshot(source), refParts(source));
  source.margins.marginLeft = '7px';
  assert.deepEqual(styleFieldsPartsSnapshot(source), refParts(source));
});

test('styleFieldsPartsSnapshot returns a fresh mutable array per call', () => {
  const source = { aspectRatio: '1', marginTop: '2px' };
  const first = styleFieldsPartsSnapshot(source);
  first.push('polluted');
  const second = styleFieldsPartsSnapshot(source);
  assert.deepEqual(second, refParts(source));
  assert.notEqual(second, first);
});

test('styleFieldsParts memo stays correct across many distinct key spellings', () => {
  const source = {};
  for (let i = 0; i < 700; i++) {
    source[`MarginTop${i}x`] = '1px';
    source[`margin-${i}top`] = '2px';
  }
  source[' marginTop '] = '3px';
  source.marginLeft = '4px';
  assert.deepEqual(styleFieldsPartsSnapshot(source), refParts(source));
});

test('layout engine cache reflects plain style object mutations and stays stable when clean', () => {
  const makeStyle = (spec) => encodeStyleRecordV2(spec);
  const child = {
    tag: 'DIV',
    nodeType: 1,
    children: [],
    childNodes: [],
    record: makeStyle({ display: 'block', width: 50, height: 20 }),
    style: { aspectRatio: '16 / 9', marginTop: '2px' },
  };
  const root = {
    tag: 'DIV',
    nodeType: 1,
    children: [child],
    childNodes: [child],
    record: makeStyle({ display: 'block', width: 200, height: 100 }),
  };
  const opts = { getStyleRecord: (n) => n.record, viewport: { width: 200, height: 100 } };
  const engine = createLayoutEngine();

  const first = engine.layoutTree(root, opts);
  assert.equal(engine.layoutTree(root, opts), first, 'clean repeat hits');
  assert.equal(engine.getStats().cacheHits, 1);

  child.style.marginTop = '8px';
  const second = engine.layoutTree(root, opts);
  assert.notEqual(second, first, 'style field mutation misses the result cache');
  assert.equal(engine.getStats().layoutPasses, 2);
  assert.equal(engine.getStats().cacheMisses, 2);

  child.style.margins = { marginLeft: '4px' };
  const third = engine.layoutTree(root, opts);
  assert.notEqual(third, second, 'nested margins mutation misses the result cache');
  assert.equal(engine.getStats().layoutPasses, 3);
});
