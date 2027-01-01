import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readFileSync } from 'node:fs';
import './wasm-default.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createLayoutEngine, styleFieldsPartsSnapshot } from '../../src/air-layout/engine.mjs';
import { createStyleDeclaration } from '../../src/air-vnode/style.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

// M848 STYLEFIELDSOPT: memoize per-node style field snapshot serialization.
// The WeakMap template cache must be observationally identical to the
// uncached reference walker in every case, must never serve stale values after
// in-place mutation of records or VStyleDeclaration entries, and must keep
// sink push order / nested margins depth semantics unchanged.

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
    for (let i = 0; i < keys.length && i < 64; i++) s += keys[i] + ':' + refScalarText(v[keys[i]], depth - 1) + ',';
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
    for (let i = 0; i < REF_STYLE_DIRECT_KEYS.length; i++) {
      const key = REF_STYLE_DIRECT_KEYS[i];
      const v = source[key];
      if (v === undefined || v === null || v === '') continue;
      const t = typeof v;
      const val = t === 'string' || t === 'number' || t === 'boolean' ? v : refScalarValue(v, 3);
      if (val !== null && val !== undefined && val !== '') sink.push(key, val);
    }
    const css = source.cssText;
    if (typeof css === 'string' && css) sink.push('#css', css);
    if (typeof source.getPropertyValue === 'function') {
      const gp = source.getPropertyValue;
      for (let i = 0; i < REF_GP_PROPS.length; i++) {
        try {
          const v = gp.call(source, REF_GP_PROPS[i]);
          if (typeof v === 'string' && v.trim()) sink.push('gp:' + REF_GP_PROPS[i], v);
        } catch (_e) { /* ignore */ }
      }
    }
    try {
      const keys = Object.keys(source);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const c0 = key.charCodeAt(0);
        if (c0 >= 48 && c0 <= 57) continue;
        if (!REF_MARGIN_LOWER_KEYS.has(key.trim().toLowerCase())) continue;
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
function refParts(source) {
  const parts = [];
  refStyleFieldsParts(source, parts, 0);
  return parts;
}

test('reused record produces exact reference output across N calls', () => {
  const record = encodeStyleRecordV2({ display: 'block', width: 120, marginTop: 4 });
  record.marginTop = '6px';
  const expected = refParts(record);
  assert.deepEqual(styleFieldsPartsSnapshot(record), expected);
  for (let i = 0; i < 25; i++) {
    assert.deepEqual(styleFieldsPartsSnapshot(record), expected, 'call #' + i);
  }
  assert.ok(expected.includes('marginTop'), 'object expando margin field participates');
});

test('two distinct equal-content records stay isolated and correct', () => {
  const a = { marginTop: '4px', aspectRatio: '16 / 9', cssText: 'color: red' };
  const b = { marginTop: '4px', aspectRatio: '16 / 9', cssText: 'color: red' };
  const firstA = styleFieldsPartsSnapshot(a);
  const firstB = styleFieldsPartsSnapshot(b);
  assert.deepEqual(firstA, refParts(a));
  assert.deepEqual(firstB, refParts(b));
  a.marginTop = '9px';
  assert.deepEqual(styleFieldsPartsSnapshot(a), refParts(a), 'a reflects its own edit');
  assert.deepEqual(styleFieldsPartsSnapshot(b), refParts(b), 'b is untouched by a');
  b.aspectRatio = '1 / 2';
  assert.deepEqual(styleFieldsPartsSnapshot(b), refParts(b));
  assert.deepEqual(styleFieldsPartsSnapshot(a), refParts(a), 'a unaffected by b');
});

test('in-place mutated object records never hit stale cache', () => {
  const src = { marginTop: '2px', order: 1, margins: { marginLeft: '3px' } };
  assert.deepEqual(styleFieldsPartsSnapshot(src), refParts(src));
  assert.deepEqual(styleFieldsPartsSnapshot(src), refParts(src), 'unchanged second call');
  src.marginTop = '5px';
  assert.deepEqual(styleFieldsPartsSnapshot(src), refParts(src), 'direct field edit');
  delete src.marginTop;
  assert.deepEqual(styleFieldsPartsSnapshot(src), refParts(src), 'field delete');
  src.verticalAlign = 'bottom';
  assert.deepEqual(styleFieldsPartsSnapshot(src), refParts(src), 'new field add');
  src.order = NaN;
  assert.deepEqual(styleFieldsPartsSnapshot(src), refParts(src), 'NaN numeric field');
  src.order = NaN;
  assert.deepEqual(styleFieldsPartsSnapshot(src), refParts(src), 'NaN stays NaN');
  src.order = 2;
  assert.deepEqual(styleFieldsPartsSnapshot(src), refParts(src), 'NaN to number');
  src.margins.marginLeft = '7px';
  assert.deepEqual(styleFieldsPartsSnapshot(src), refParts(src), 'nested margins edit');
  src.margins = { marginLeft: '8px' };
  assert.deepEqual(styleFieldsPartsSnapshot(src), refParts(src), 'margins object swap');
  src.order = { b: 2, a: 1 };
  assert.deepEqual(styleFieldsPartsSnapshot(src), refParts(src), 'object value field');
  src.order.a = 9;
  assert.deepEqual(styleFieldsPartsSnapshot(src), refParts(src), 'nested object value edit');
});

test('in-place mutated typed-array record words never serve stale fields', () => {
  const row = encodeStyleRecordV2({ display: 'block', width: 40, marginTop: 1 });
  assert.deepEqual(styleFieldsPartsSnapshot(row), refParts(row));
  row[0] = 1;
  row[5] = 0x3f800000;
  assert.deepEqual(styleFieldsPartsSnapshot(row), refParts(row), 'word edits stay identical (numeric keys skipped)');
  row.marginTop = '4px';
  const withExpando = refParts(row);
  assert.deepEqual(styleFieldsPartsSnapshot(row), withExpando);
  row.marginTop = '8px';
  assert.deepEqual(styleFieldsPartsSnapshot(row), refParts(row), 'expando edit on typed row refetched');
});

test('sink push order and nested margins depth behavior match the walker', () => {
  const l0 = { marginTop: '0', margins: null };
  const l1 = { marginTop: '1', margins: null };
  const l2 = { marginTop: '2', margins: null };
  const l3 = { marginTop: '3', margins: null };
  const l4 = { marginTop: '4' };
  l0.margins = l1; l1.margins = l2; l2.margins = l3; l3.margins = l4;
  const expected = [
    'marginTop', '0',
    'margins', '{marginTop:1,margins:{marginTop:2,margins:{marginTop:3,margins:obj,},},}',
    'marginTop', '0',
    'marginTop', '1',
    'margins', '{marginTop:2,margins:{marginTop:3,margins:{marginTop:4,},},}',
    'marginTop', '1',
    'marginTop', '2',
    'margins', '{marginTop:3,margins:{marginTop:4,},}',
    'marginTop', '2',
    'marginTop', '3',
    'margins', '{marginTop:4,}',
    'marginTop', '3',
  ];
  assert.deepEqual(styleFieldsPartsSnapshot(l0), expected);
  assert.deepEqual(styleFieldsPartsSnapshot(l0), refParts(l0), 'cached deep walk equals reference');
  l3.marginTop = '33';
  assert.deepEqual(styleFieldsPartsSnapshot(l0), refParts(l0), 'deep mutation still honored');
  l0.margins = l0;
  assert.deepEqual(styleFieldsPartsSnapshot(l0), refParts(l0), 'self-referential margins guarded');
});

test('non-enumerable refBox on clip shapes is not enumerated into snapshot parts', () => {
  const shape = { type: 'circle', radius: '50%' };
  Object.defineProperty(shape, 'refBox', { value: 'padding-box', enumerable: false, configurable: true, writable: true });
  Object.defineProperty(shape, 'marginTop', { value: '3px', enumerable: true, configurable: true, writable: true });
  const first = styleFieldsPartsSnapshot(shape);
  assert.deepEqual(first, refParts(shape));
  assert.equal(first.includes('refBox'), false, 'non-enumerable refBox never enters parts');
  assert.ok(first.includes('marginTop'), 'enumerable margin field still seen');
  assert.deepEqual(styleFieldsPartsSnapshot(shape), first, 'repeat call stable');
});

test('VStyleDeclaration real entries cache respects in-place _entries mutation', () => {
  const wasmBytes = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
  const prior = getInlineCoreAdapterProvider();
  const instance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
  const adapter = createInlineCoreAdapter({ exports: instance.exports, memory: instance.exports.memory });
  setInlineCoreAdapterProvider(adapter);
  try {
    const decl = createStyleDeclaration();
    decl.cssText = 'margin-top: 4px; aspect-ratio: 16 / 9; vertical-align: middle; order: 2';
    const first = styleFieldsPartsSnapshot(decl);
    assert.deepEqual(first, styleFieldsPartsSnapshot(decl), 'repeat cached hit equals');
    assert.ok(first.includes('marginTop') && first.includes('gp:order'), 'parts shape preserved');
    decl.marginTop = '9px';
    const second = styleFieldsPartsSnapshot(decl);
    assert.ok(second.includes('9px'), 'setProperty-style edit reflected');
    assert.equal(second.includes('4px'), false, 'no stale 4px value');
    decl._entries[0][1] = '11px';
    const third = styleFieldsPartsSnapshot(decl);
    assert.ok(third.includes('11px'), 'in-place _entries value edit detected');
    decl._entries.push(['order', '7', '']);
    const fourth = styleFieldsPartsSnapshot(decl);
    assert.deepEqual(fourth, styleFieldsPartsSnapshot(decl), 'entries append reflected and stable');
  } finally {
    setInlineCoreAdapterProvider(prior);
  }
});

test('layout engine cache detects in-place record and VStyle edits with memo active', () => {
  const child = {
    tag: 'DIV', nodeType: 1, children: [], childNodes: [],
    record: encodeStyleRecordV2({ display: 'block', width: 50, height: 20, marginTop: 2 }),
  };
  const root = {
    tag: 'DIV', nodeType: 1, children: [child], childNodes: [child],
    record: encodeStyleRecordV2({ display: 'block', width: 200, height: 100 }),
  };
  const opts = { getStyleRecord: (n) => n.record, viewport: { width: 200, height: 100 } };
  const engine = createLayoutEngine();
  const r1 = engine.layoutTree(root, opts);
  assert.equal(engine.layoutTree(root, opts), r1, 'clean repeat hits');
  child.record.set(encodeStyleRecordV2({ display: 'block', width: 80, height: 20, marginTop: 2 }));
  const r2 = engine.layoutTree(root, opts);
  assert.notEqual(r2, r1, 'in-place record word change misses');
  assert.equal(engine.getStats().layoutPasses, 2, 'in-place word change reran layout once');
  const fresh = createLayoutEngine().layoutTree(root, opts);
  assert.deepEqual(r2.nodes.get(child), fresh.nodes.get(child), 'boxes match a fresh engine');
});

test('memo block is self-contained and engine source stays pure ESM/LF', () => {
  const enginePath = new URL('../../src/air-layout/engine.mjs', import.meta.url);
  const src = fs.readFileSync(enginePath, 'utf8');
  assert.equal(src.includes('\r'), false, 'engine.mjs pure LF');
  assert.equal(/^\s*import\b.*\bnode:/m.test(src), false, 'no node: imports');
  assert.equal(/new\s+Text(?:Encoder|Decoder)\s*\(/.test(src), false, 'no TextEncoder/Decoder');
  assert.equal(/\beval\s*\(/.test(src), false, 'no eval');
  assert.equal(/new\s+Function\s*\(/.test(src), false, 'no new Function');
  assert.ok(src.includes('const STYLE_FIELDS_CACHE = new WeakMap()'), 'WeakMap template cache present');
  assert.ok(src.includes('const v2WordsFillCache = new WeakMap()'), 'fillV2Words WeakMap memo present');
});
