import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as engineExports from '../../src/air-layout/engine.mjs';
import { styleFieldsPartsSnapshot } from '../../src/air-layout/engine.mjs';

// HOTC01: the styleFieldsParts hot path must keep the exact fingerprint part
// list (order, keys, raw values, duplicates) of the reference walker while
// avoiding per-node/per-call temp arrays, closures and trimmed substrings.

const REF_DIRECT_KEYS = [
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
const REF_MARGIN_LOWER = new Set([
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
const REF_GP_SINK_KEYS = REF_GP_PROPS.map((prop) => 'gp:' + prop);

function refSafeGet(obj, key) {
  try { return obj ? obj[key] : undefined; } catch (_e) { return undefined; }
}
function refScalarValue(v, depth) {
  if (v == null) return v === null ? null : undefined;
  const t = typeof v;
  if (t !== 'object') return t === 'string' || t === 'number' || t === 'boolean' ? v : String(v);
  return refScalarText(v, depth);
}
function refScalarText(v, depth) {
  if (v == null) return '';
  const t = typeof v;
  if (t === 'string') return v;
  if (t === 'number') return Number.isNaN(v) ? 'NaN' : String(v);
  if (t === 'boolean' || t === 'bigint') return String(v);
  if (t !== 'object') return '';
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
function refStyleFieldsParts(source, sink, depth) {
  if (source == null || depth > 3) return;
  if (typeof source === 'string') {
    if (source) sink.push('#css', source);
    return;
  }
  if (typeof source !== 'object') return;
  try {
    for (let i = 0; i < REF_DIRECT_KEYS.length; i++) {
      const key = REF_DIRECT_KEYS[i];
      const v = source[key];
      if (v === undefined || v === null || v === '') continue;
      const t = typeof v;
      const val = t === 'string' || t === 'number' || t === 'boolean' ? v : refScalarValue(v, 3);
      if (val !== null && val !== undefined && val !== '') sink.push(key, val);
    }
    const css = source.cssText;
    if (typeof css === 'string') {
      if (css) sink.push('#css', css);
    }
    if (typeof source.getPropertyValue === 'function') {
      const gp = source.getPropertyValue;
      for (let i = 0; i < REF_GP_PROPS.length; i++) {
        try {
          const v = gp.call(source, REF_GP_PROPS[i]);
          if (typeof v === 'string' && v.trim()) sink.push(REF_GP_SINK_KEYS[i], v);
        } catch (_e) { /* ignore */ }
      }
    }
    try {
      const keys = Object.keys(source);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const c0 = key.charCodeAt(0);
        if (c0 >= 48 && c0 <= 57) continue;
        if (!REF_MARGIN_LOWER.has(key.trim().toLowerCase())) continue;
        const v = source[key];
        if (v === undefined || v === null || v === '') continue;
        const t = typeof v;
        const val = t === 'string' || t === 'number' || t === 'boolean' ? v : refScalarValue(v, 3);
        if (val !== null && val !== undefined && val !== '') sink.push(key, val);
      }
    } catch (_e) { /* ignore */ }
    const margins = source.margins;
    if (margins && typeof margins === 'object' && margins !== source) {
      refStyleFieldsParts(margins, sink, depth + 1);
    }
  } catch (_e) { sink.push('#err'); }
}
function refSnapshot(source) {
  const parts = [];
  refStyleFieldsParts(source, parts, 0);
  return parts;
}

function makeGpSource(map) {
  return {
    getPropertyValue(prop) { return map[prop]; },
  };
}

test('styleFieldsPartsSnapshot matches reference walker across edge-case sources', () => {
  const nested = { marginTop: '9px', margins: { top: '1px', left: '2px' } };
  const selfRef = { top: '3px', marginLeft: '4px' };
  selfRef.margins = selfRef;
  const deep = { marginTop: 'd0' };
  let cur = deep;
  for (let i = 1; i <= 5; i++) {
    const next = { marginTop: 'd' + i };
    cur.margins = next;
    cur = next;
  }
  const thrower = {};
  Object.defineProperty(thrower, 'aspectRatio', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  const gpThrow = makeGpSource({ 'align-self': 'center' });
  gpThrow.getPropertyValue = function getPropertyValue(prop) {
    if (prop === 'order') throw new Error('gp-boom');
    if (prop === 'align-self') return 'center';
    return '';
  };
  const fixtures = [
    null,
    undefined,
    '',
    '   ',
    'color: red',
    0,
    5,
    true,
    false,
    [],
    { cssText: 'display:block', margin: '1px', marginTop: '2px', top: '3px', 'margin-top': '4px' },
    { aspectRatio: { b: 2, a: 1 }, order: [1, 'x', null], verticalAlign: NaN, alignSelf: 'flex-start', marginBottom: '7px' },
    { 'block-start': '5px', 'inline-end': '6px', marginAll: '7px', margins: nested },
    selfRef,
    deep,
    thrower,
    gpThrow,
  ];
  for (let i = 0; i < fixtures.length; i++) {
    const src = fixtures[i];
    assert.deepEqual(styleFieldsPartsSnapshot(src), refSnapshot(src), 'fixture #' + i);
  }
});

test('getPropertyValue loop keeps raw values and skips whitespace-only results', () => {
  const src = makeGpSource({
    'aspect-ratio': '   ',
    'vertical-align': ' middle ',
    'text-overflow': '\u00a0\u2028\ufeff\t\n\r\v\f',
    'align-self': 'stretch',
    'align-content': '0',
    'order': '',
    'table-layout': '\u200b',
    'border-collapse': 5,
    'border-spacing': null,
    'caption-side': 'a b',
    'empty-cells': 'show',
    'margin': '0 auto',
    'margin-top': ' 1px',
    'margin-right': '2px',
    'margin-bottom': '3px',
    'margin-left': '\t4px\t',
  });
  assert.deepEqual(styleFieldsPartsSnapshot(src), [
    'gp:vertical-align', ' middle ',
    'gp:align-self', 'stretch',
    'gp:align-content', '0',
    'gp:table-layout', '\u200b',
    'gp:caption-side', 'a b',
    'gp:empty-cells', 'show',
    'gp:margin', '0 auto',
    'gp:margin-top', ' 1px',
    'gp:margin-right', '2px',
    'gp:margin-bottom', '3px',
    'gp:margin-left', '\t4px\t',
  ]);
});

test('getPropertyValue throwing entries are skipped without aborting the loop', () => {
  const src = makeGpSource({});
  src.getPropertyValue = function getPropertyValue(prop) {
    if (prop === 'aspect-ratio') throw new Error('gp-boom');
    if (prop === 'order') return '1';
    return '';
  };
  assert.deepEqual(styleFieldsPartsSnapshot(src), ['gp:order', '1']);
});

test('duplicate direct/margin key pushes stay in walker order', () => {
  const src = { marginTop: '1px', top: '2px', margin: '3px' };
  assert.deepEqual(styleFieldsPartsSnapshot(src), [
    'margin', '3px', 'top', '2px', 'marginTop', '1px',
    'marginTop', '1px', 'top', '2px', 'margin', '3px',
  ]);
});

test('snapshot returns a fresh array on every call', () => {
  const src = { marginTop: '1px', cssText: 'color:red' };
  const a = styleFieldsPartsSnapshot(src);
  const b = styleFieldsPartsSnapshot(src);
  assert.notEqual(a, b);
  assert.deepEqual(a, b);
});

test('engine.mjs keeps pure JS module surface and LF source', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const enginePath = path.join(here, '..', '..', 'src', 'air-layout', 'engine.mjs');
  const src = fs.readFileSync(enginePath, 'utf8');
  assert.equal(src.includes('\r'), false, 'engine.mjs must be pure LF');
  assert.equal(/from\s+['"]node:/.test(src), false, 'engine.mjs must not import node: modules');
  assert.equal(/new\s+Text(?:Encoder|Decoder)\s*\(/.test(src), false);
  assert.deepEqual(Object.keys(engineExports).sort(), [
    'LAYOUT_ENGINE_NAME',
    'LAYOUT_ENGINE_SOURCE',
    'createLayoutEngine',
    'createWasmLayoutAdapter',
    'styleFieldsPartsSnapshot',
  ]);
});
