import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './wasm-default.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createLayoutEngine, styleFieldsPartsSnapshot } from '../../src/air-layout/engine.mjs';
import { createStyleDeclaration, VStyleDeclaration } from '../../src/air-vnode/style.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

// M865 STYLEFIELDPLAIN: the styleFieldsParts memo block (STYLE_FIELDS_CACHE)
// must only serve VStyleDeclaration receivers, where skipping cssText
// serialization and the getPropertyValue sweep pays for the trace replay.
// Plain objects, typed rows, non-brand receivers and forged prototypes go
// straight through the allocation-free uncached walker with zero WeakMap
// reads/writes, and every in-place mutation still matches a fresh uncached
// reference walk byte for byte.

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
const REF_NON_WS = /\S/;
const V2_WORDS = 128;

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
      if (record.byteLength >= V2_WORDS * 4) return new Uint32Array(record, 0, V2_WORDS);
      return null;
    }
    if (ArrayBuffer.isView(record)) {
      if (record.byteLength >= V2_WORDS * 4) return new Uint32Array(record.buffer, record.byteOffset, V2_WORDS);
      return null;
    }
    if (record.buffer instanceof ArrayBuffer && (!record.u32 || !record.f32)) {
      if (record.buffer.byteLength >= V2_WORDS * 4) return new Uint32Array(record.buffer, 0, V2_WORDS);
      return null;
    }
    if (record.u32 && typeof record.u32.length === 'number' && record.u32.length >= V2_WORDS) return record.u32;
  } catch (_e) { /* ignore */ }
  return null;
}
function refRecordBitsText(record) {
  const v2 = refRawV2Words(record);
  if (!v2) return 'rec-v1-unsupported';
  let s = '';
  for (let i = 0; i < V2_WORDS; i++) s += (v2[i] >>> 0).toString(36) + '.';
  return s;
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
  if (refIsStyleRecordLike(v)) return 'SR:' + refRecordBitsText(v) + '|' + refStyleFieldsPartsText(v);
  if (ArrayBuffer.isView(v)) {
    const len = Math.min(v.length, 64);
    let s = 'TA:';
    for (let i = 0; i < len; i++) s += String(v[i]) + ',';
    return s;
  }
  if (v instanceof ArrayBuffer || Object.prototype.toString.call(v) === '[object ArrayBuffer]') {
    return 'AB:' + new Uint32Array(v, 0, Math.min(V2_WORDS, Math.floor(v.byteLength / 4))).join(',');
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
function refFieldValue(v) {
  if (v === undefined || v === null || v === '') return v;
  const t = typeof v;
  return t === 'string' || t === 'number' || t === 'boolean' ? v : refScalarValue(v, 3);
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
      const val = refFieldValue(source[key]);
      if (val !== null && val !== undefined && val !== '') sink.push(key, val);
    }
    const css = source.cssText;
    if (typeof css === 'string' && css) sink.push('#css', css);
    if (typeof source.getPropertyValue === 'function') {
      const gp = source.getPropertyValue;
      for (let i = 0; i < REF_GP_PROPS.length; i++) {
        try {
          const v = gp.call(source, REF_GP_PROPS[i]);
          if (typeof v === 'string' && REF_NON_WS.test(v)) sink.push('gp:' + REF_GP_PROPS[i], v);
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
function refStyleFieldsPartsText(source) {
  const parts = [];
  refStyleFieldsParts(source, parts, 0);
  return parts.join('|');
}
function freshUncachedSnapshot(source) {
  const parts = [];
  refStyleFieldsParts(source, parts, 0);
  return parts;
}
function assertMatchesFresh(actual, source, label) {
  const expected = freshUncachedSnapshot(source);
  assert.deepEqual(actual, expected, label);
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), label + ' (byte-identical)');
}

const FAULT_PROBE_MESSAGES = new Map([
  ['getPropertyValue throws on selected props', 'gp-probe-boom'],
  ['direct key getter throws after warm cache', 'aspect-getter-boom'],
]);

function hasCauseMessage(err, message) {
  for (let cur = err; cur; cur = cur.cause) {
    if (cur instanceof Error && typeof cur.message === 'string' && cur.message.includes(message)) return true;
  }
  return false;
}

function isFailClosedEngineError(message) {
  return (err) => Boolean(
    err instanceof Error
    && (err.name === 'LayoutEngineError' || err.name === 'TypeError' || err.name === 'InlineCoreAdapterError')
    && hasCauseMessage(err, message),
  );
}

let sharedAdapter = null;
function sharedInlineAdapter() {
  if (sharedAdapter === null) {
    const wasmBytes = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
    const instance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
    sharedAdapter = createInlineCoreAdapter({ exports: instance.exports, memory: instance.exports.memory });
  }
  return sharedAdapter;
}
function withInlineAdapter(adapter, fn) {
  const prior = getInlineCoreAdapterProvider();
  setInlineCoreAdapterProvider(adapter);
  try {
    return fn(adapter);
  } finally {
    setInlineCoreAdapterProvider(prior);
  }
}

function defineMargins(target, value) {
  Object.defineProperty(target, 'margins', {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function setEntryRaw(decl, name, value) {
  const entries = decl._entries;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i][0] === name) { entries[i][1] = value; return; }
  }
  entries.push([name, value, '']);
}

function makeNestedMargins() {
  const m1 = { marginLeft: '3px', marginBottom: '5px' };
  const m2 = { marginRight: '2px' };
  const m3 = { marginTop: '6px' };
  const m4 = { marginLeft: '7px' };
  m1.margins = m2;
  m2.margins = m3;
  m3.margins = m4;
  return { m1, m2, m3, m4 };
}

function seedPlain() {
  const { m1, m2, m3, m4 } = makeNestedMargins();
  const bytes = new Uint8Array([1, 2, 3]);
  const rec = encodeStyleRecordV2({ display: 'block', width: 10, marginTop: 2 });
  return {
    target: {
      aspectRatio: '16 / 9',
      verticalAlign: 'middle',
      textOverflow: 'ellipsis',
      order: 2,
      margin: '4px 6px',
      marginTop: '4px',
      marginLeft: '8px',
      top: '1px',
      mt: '4px',
      'margin-right': '4px',
      cssText: 'margin-left: 8px; order: 2',
      margins: m1,
    },
    refs: { m1, m2, m3, m4, bytes, rec, childDecl: null },
  };
}

function seedVStyle() {
  const decl = createStyleDeclaration();
  decl.cssText = 'margin: 4px 6px; margin-top: 4px; margin-left: 8px; margin-right: 4px; top: 1px; aspect-ratio: 16 / 9; vertical-align: middle; text-overflow: ellipsis; order: 2';
  const { target: plainSeed, refs } = seedPlain();
  defineMargins(decl, plainSeed.margins);
  refs.childDecl = createStyleDeclaration();
  refs.childDecl.cssText = 'margin-top: 11px';
  return { target: decl, refs };
}

function seedVsLike() {
  const { target: plainTarget, refs } = seedPlain();
  const map = {
    margin: '4px 6px',
    'margin-top': '4px',
    'margin-left': '8px',
    order: '2',
    'aspect-ratio': '16 / 9',
    'vertical-align': 'middle',
  };
  const target = {
    _entries: [['marginTop', '4px', ''], ['order', '2', '']],
    cssText: 'margin-top: 4px; margin-left: 8px',
    ...plainTarget,
    getPropertyValue(prop) {
      return Object.prototype.hasOwnProperty.call(map, prop) ? map[prop] : '';
    },
    _map: map,
  };
  refs.map = map;
  return { target, refs };
}

const KINDS = ['plain', 'vstyle', 'vslike'];

function seedFor(kind) {
  if (kind === 'plain') return seedPlain();
  if (kind === 'vstyle') return seedVStyle();
  return seedVsLike();
}

function setProp(target, kind, key, value) {
  if (kind === 'vstyle' && (typeof value !== 'string' && typeof value !== 'number')) {
    setEntryRaw(target, key, value);
    return;
  }
  target[key] = value;
}

const MUTATIONS = [
  ['marginTop direct edit', (o, kind) => setProp(o, kind, 'marginTop', '13px')],
  ['aspectRatio direct edit', (o, kind) => setProp(o, kind, 'aspectRatio', '4 / 3')],
  ['verticalAlign direct edit', (o, kind) => setProp(o, kind, 'verticalAlign', 'top')],
  ['textOverflow direct edit', (o, kind) => setProp(o, kind, 'textOverflow', 'clip')],
  ['order numeric edit', (o) => { o.order = 9; }],
  ['margin shorthand edit', (o, kind) => setProp(o, kind, 'margin', '1px 2px 3px 4px')],
  ['marginLeft zero number', (o) => { o.marginLeft = 0; }],
  ['top inset edit', (o) => { o.top = '12px'; }],
  ['margin-top kebab alias write', (o) => { o['margin-top'] = '15px'; }],
  ['marginLeft delete', (o) => { delete o.marginLeft; }],
  ['aspectRatio delete', (o) => { delete o.aspectRatio; }],
  ['verticalAlign empty string', (o) => { o.verticalAlign = ''; }],
  ['textOverflow null', (o) => { o.textOverflow = null; }],
  ['order undefined', (o) => { o.order = undefined; }],
  ['marginBottom false boolean', (o, kind) => { if (kind === 'vstyle') setEntryRaw(o, 'marginBottom', false); else o.marginBottom = false; }],
  ['order NaN value', (o, kind) => { if (kind === 'vstyle') setEntryRaw(o, 'order', NaN); else o.order = NaN; }],
  ['order NaN repeated then numeric', (o, kind) => {
    if (kind === 'vstyle') { setEntryRaw(o, 'order', NaN); setEntryRaw(o, 'order', 3); } else { o.order = NaN; o.order = 3; }
  }],
  ['object value in aspectRatio', (o, kind) => setProp(o, kind, 'aspectRatio', { b: 2, a: 1 })],
  ['in-place nested object value edit', (o, kind) => {
    const val = { b: 2, a: 1 };
    setProp(o, kind, 'order', val);
    styleFieldsPartsSnapshot(o);
    val.a = 99;
  }],
  ['array value in verticalAlign', (o, kind) => setProp(o, kind, 'verticalAlign', [1, 'x', null])],
  ['margins sub-object replacement', (o) => { defineMargins(o, { marginTop: '21px', marginRight: '22px' }); }],
  ['margins in-place field edit', (o, kind, refs) => { refs.m1.marginLeft = '31px'; }],
  ['margins nested child replacement', (o, kind, refs) => { refs.m1.margins = { marginTop: '41px' }; }],
  ['margins depth-3 field edit', (o, kind, refs) => { refs.m3.marginTop = '61px'; }],
  ['margins depth-4 inner field edit via parent serialization', (o, kind, refs) => { refs.m4.marginLeft = '71px'; }],
  ['margins depth-5 append below recursion cap', (o, kind, refs) => { refs.m4.margins = { marginTop: 'deep5' }; }],
  ['margins self-reference guard', (o) => { defineMargins(o, o); }],
  ['margins two-node cycle', (o, kind, refs) => { refs.m1.margins = o; }],
  ['margins set to string primitive', (o) => { defineMargins(o, '4px'); }],
  ['margins set to null', (o) => { defineMargins(o, null); }],
  ['margins replaced with VStyleDeclaration instance', (o, kind, refs) => {
    if (!refs.childDecl) {
      const child = createStyleDeclaration();
      child.cssText = 'margin-top: 11px';
      refs.childDecl = child;
    }
    defineMargins(o, refs.childDecl);
  }],
  ['cssText wholesale replacement', (o) => { o.cssText = 'margin-top: 55px; vertical-align: bottom'; }],
  ['entry priority-only change to important', (o, kind) => {
    if (kind === 'vstyle') {
      for (const e of o._entries) if (e[0] === 'marginTop') e[2] = 'important';
    } else if (typeof o.setProperty === 'function') {
      o.setProperty('margin-top', '4px', 'important');
    } else {
      o.marginTop = '4px';
      o.cssText = 'margin-top: 4px !important';
    }
  }],
  ['_entries in-place triple value edit', (o, kind) => {
    if (kind === 'vstyle') {
      const idx = o._entries.findIndex((e) => e[0] === 'marginLeft');
      if (idx >= 0) o._entries[idx][1] = '44px';
      else o._entries[0][1] = '44px';
    } else {
      o.marginLeft = '44px';
    }
  }],
  ['_entries array replacement with equal triples then mutated copy', (o, kind) => {
    if (kind === 'vstyle') {
      o._entries = o._entries.map((e) => [e[0], e[1], e[2]]);
      for (const e of o._entries) if (e[0] === 'top') e[1] = '88px';
    } else {
      o.top = '88px';
    }
  }],
  ['_entries pop removes trailing declaration', (o, kind) => {
    if (kind === 'vstyle') o._entries.pop();
    else delete o.order;
  }],
  ['_entries push tableLayout longhand', (o, kind) => {
    if (kind === 'vstyle') o._entries.push(['tableLayout', 'fixed', '']);
    else o.tableLayout = 'fixed';
  }],
  ['_entries reorder via reverse', (o, kind) => {
    if (kind === 'vstyle') o._entries.reverse();
    else {
      const entries = Object.entries(o).reverse();
      for (const k of Object.keys(o)) delete o[k];
      for (const [k, v] of entries) o[k] = v;
    }
  }],
  ['marginAll and mixed-case alias additions', (o, kind) => {
    if (kind === 'vstyle') { o._entries.push(['marginAll', '73px', '']); o._entries.push(['MARGINLEFT', '74px', '']); }
    else { o.marginAll = '73px'; o[' MarginTop '] = '71px'; o.MARGINLEFT = '72px'; }
  }],
  ['numeric string own keys ignored by alias walk', (o, kind) => {
    if (kind === 'vstyle') { o._entries.push(['0', '5px', '']); }
    else { o['0'] = '5px'; o['123'] = '6px'; }
  }],
  ['unrelated non-margin expando key added', (o, kind) => {
    if (kind === 'vstyle') Object.defineProperty(o, 'noteExpand', { value: 'x', enumerable: true, configurable: true });
    else o.noteExpand = 'x';
  }],
  ['getPropertyValue replaced returning non-empty values', (o, kind) => {
    const custom = function getPropertyValue(prop) {
      return prop === 'order' ? '77' : (prop === 'margin' ? ' 8px ' : '');
    };
    if (kind === 'vstyle') {
      Object.defineProperty(o, 'getPropertyValue', { value: custom, writable: true, configurable: true, enumerable: false });
    } else {
      o.getPropertyValue = custom;
    }
  }],
  ['getPropertyValue throws on selected props', (o, kind) => {
    const throwingGp = function getPropertyValue(prop) {
      if (prop === 'margin-top' || prop === 'order') throw new Error('gp-probe-boom');
      return prop === 'vertical-align' ? 'middle' : '';
    };
    if (kind === 'vstyle') {
      Object.defineProperty(o, 'getPropertyValue', { value: throwingGp, writable: true, configurable: true, enumerable: false });
    } else {
      o.getPropertyValue = throwingGp;
    }
  }],
  ['direct key getter throws after warm cache', (o, kind) => {
    if (kind === 'vstyle') {
      const idx = o._entries.findIndex((e) => e[0] === 'aspectRatio');
      if (idx >= 0) o._entries.splice(idx, 1);
    }
    Object.defineProperty(o, 'aspectRatio', {
      get() { throw new Error('aspect-getter-boom'); },
      enumerable: true,
      configurable: true,
    });
  }],
  ['typed array field value assignment', (o, kind, refs) => {
    setProp(o, kind, 'margin', refs.bytes);
  }],
  ['typed array bytes mutated in place', (o, kind, refs) => {
    setProp(o, kind, 'margin', refs.bytes);
    styleFieldsPartsSnapshot(o);
    refs.bytes[1] = 42;
  }],
  ['StyleRecord value mutated via expando and words', (o, kind, refs) => {
    refs.rec.marginTop = '4px';
    setProp(o, kind, 'borderSpacing', refs.rec);
    styleFieldsPartsSnapshot(o);
    refs.rec[5] = 0x3f800000;
    refs.rec.marginTop = '19px';
  }],
  ['non-enumerable marginTop own property', (o, kind) => {
    if (kind === 'vstyle') {
      const idx = o._entries.findIndex((e) => e[0] === 'marginTop');
      if (idx >= 0) o._entries.splice(idx, 1);
    }
    Object.defineProperty(o, 'marginTop', {
      value: '88px', enumerable: false, configurable: true, writable: true,
    });
  }],
];

function trackWeakMapOps(trackedKeys) {
  const origGet = WeakMap.prototype.get;
  const origSet = WeakMap.prototype.set;
  let gets = 0;
  let sets = 0;
  WeakMap.prototype.get = function trackedGet(key) {
    if (trackedKeys.has(key)) gets++;
    return origGet.call(this, key);
  };
  WeakMap.prototype.set = function trackedSet(key, value) {
    if (trackedKeys.has(key)) sets++;
    return origSet.call(this, key, value);
  };
  return {
    stats: () => ({ gets, sets }),
    restore: () => {
      WeakMap.prototype.get = origGet;
      WeakMap.prototype.set = origSet;
    },
  };
}

test(`in-place mutation probes (${MUTATIONS.length}) match fresh uncached output on plain, VStyleDeclaration and VStyleDeclaration-like receivers`, () => {
  assert.ok(MUTATIONS.length >= 41, 'at least 41 adversarial mutation probes');
  withInlineAdapter(sharedInlineAdapter(), () => {
    for (const kind of KINDS) {
      for (const [name, mutate] of MUTATIONS) {
        const { target, refs } = seedFor(kind);
        assertMatchesFresh(styleFieldsPartsSnapshot(target), target, `${kind} seed before ${name}`);
        for (let i = 0; i < 3; i++) {
          assertMatchesFresh(styleFieldsPartsSnapshot(target), target, `${kind} warm #${i} before ${name}`);
        }
        mutate(target, kind, refs);
        if (FAULT_PROBE_MESSAGES.has(name)) {
          const expectedMessage = FAULT_PROBE_MESSAGES.get(name);
          assert.throws(() => styleFieldsPartsSnapshot(target), isFailClosedEngineError(expectedMessage), `${kind} fault after ${name}`);
          assert.throws(() => styleFieldsPartsSnapshot(target), isFailClosedEngineError(expectedMessage), `${kind} repeat fault after ${name}`);
          continue;
        }
        assertMatchesFresh(styleFieldsPartsSnapshot(target), target, `${kind} after mutation: ${name}`);
        assertMatchesFresh(styleFieldsPartsSnapshot(target), target, `${kind} repeat after mutation: ${name}`);
      }
    }
  });
});

test('VStyleDeclaration memo hits skip serializeEntries replay and stay fresh across all mutation probes', () => {
  withInlineAdapter(sharedInlineAdapter(), (adapter) => {
    const origSerialize = adapter.serializeEntries;
    let serializeCalls = 0;
    adapter.serializeEntries = function countedSerialize(...args) {
      serializeCalls++;
      return origSerialize.apply(this, args);
    };
    try {
      for (let i = 0; i < MUTATIONS.length; i++) {
        const { target, refs } = seedFor('vstyle');
        styleFieldsPartsSnapshot(target);
        serializeCalls = 0;
        const firstHit = styleFieldsPartsSnapshot(target);
        assert.equal(serializeCalls, 0, `VStyleDeclaration warm call ${i} must replay template without serializeEntries`);
        assertMatchesFresh(firstHit, target, `clean memo hit #${i}`);
        MUTATIONS[i][1](target, 'vstyle', refs);
        if (FAULT_PROBE_MESSAGES.has(MUTATIONS[i][0])) {
          const expectedMessage = FAULT_PROBE_MESSAGES.get(MUTATIONS[i][0]);
          assert.throws(() => styleFieldsPartsSnapshot(target), isFailClosedEngineError(expectedMessage), `VStyleDeclaration fault #${i} (${MUTATIONS[i][0]})`);
          continue;
        }
        assertMatchesFresh(styleFieldsPartsSnapshot(target), target, `VStyleDeclaration post-mutation #${i} (${MUTATIONS[i][0]})`);
      }
    } finally {
      adapter.serializeEntries = origSerialize;
    }
  });
});

test('plain objects and non-VStyleDeclaration receivers never touch the template memo WeakMap', () => {
  withInlineAdapter(sharedInlineAdapter(), () => {
    const plainA = { marginTop: '2px', aspectRatio: '1 / 1', margins: { marginLeft: '3px', margins: { marginTop: '4px' } } };
    const plainB = { cssText: 'margin: 1px', order: 1 };
    const vsLike = seedVsLike().target;
    const typed = encodeStyleRecordV2({ display: 'block', width: 10 });
    typed.marginTop = '2px';
    const buf = typed.buffer;
    const u32Wrap = { u32: new Uint32Array(128), marginTop: '5px' };
    u32Wrap.u32.set(typed.subarray(0, 128));

    class SubDecl extends VStyleDeclaration {}
    const sub = new SubDecl();
    const protoForged = { marginTop: '9px', _entries: [['marginTop', '9px', '']] };

    const nonMemoTargets = [plainA, plainB, plainA.margins, plainA.margins.margins, vsLike, typed, buf, u32Wrap, sub, protoForged];
    const tracker = trackWeakMapOps(new Set(nonMemoTargets));
    try {
      for (let round = 0; round < 4; round++) {
        for (const obj of nonMemoTargets) {
          assertMatchesFresh(styleFieldsPartsSnapshot(obj), obj, `non-memo target round ${round}`);
        }
        plainA.marginTop = String(10 + round) + 'px';
        plainA.margins.marginLeft = String(20 + round) + 'px';
      }
      assert.deepEqual(tracker.stats(), { gets: 0, sets: 0 }, 'non-memo receivers never read/write the WeakMap');
    } finally {
      tracker.restore();
    }

    const plainWithDecl = { marginTop: '1px' };
    const childDecl = seedVStyle().target;
    defineMargins(plainWithDecl, childDecl);
    const outerTracker = trackWeakMapOps(new Set([plainWithDecl]));
    const innerTracker = trackWeakMapOps(new Set([childDecl]));
    try {
      for (let i = 0; i < 3; i++) assertMatchesFresh(styleFieldsPartsSnapshot(plainWithDecl), plainWithDecl);
      assert.deepEqual(outerTracker.stats(), { gets: 0, sets: 0 }, 'plain parent stays out of the memo');
      const inner = innerTracker.stats();
      assert.ok(inner.gets >= 1 && inner.sets >= 1, 'nested VStyleDeclaration still uses its own memo');
    } finally {
      outerTracker.restore();
      innerTracker.restore();
    }

    const plainSelf = { marginTop: '1px' };
    plainSelf.margins = plainSelf;
    const selfTracker = trackWeakMapOps(new Set([plainSelf]));
    try {
      for (let i = 0; i < 2; i++) assertMatchesFresh(styleFieldsPartsSnapshot(plainSelf), plainSelf);
      assert.deepEqual(selfTracker.stats(), { gets: 0, sets: 0 }, 'self-referential plain margins never revisit the memo');
    } finally {
      selfTracker.restore();
    }
  });
});

test('plain-object path bypasses WeakMap writes and replay inside layoutTree', () => {
  const styleObj = { aspectRatio: '16 / 9', marginTop: '2px', margins: { marginLeft: '3px' } };
  const child = {
    tag: 'DIV', nodeType: 1, children: [], childNodes: [],
    record: encodeStyleRecordV2({ display: 'block', width: 50, height: 20 }),
    style: styleObj,
  };
  const root = {
    tag: 'DIV', nodeType: 1, children: [child], childNodes: [child],
    record: encodeStyleRecordV2({ display: 'block', width: 200, height: 100 }),
  };
  const opts = { getStyleRecord: (n) => n.record, viewport: { width: 200, height: 100 } };
  const engine = createLayoutEngine();
  const tracker = trackWeakMapOps(new Set([styleObj, styleObj.margins]));
  try {
    const r1 = engine.layoutTree(root, opts);
    const r2 = engine.layoutTree(root, opts);
    assert.equal(r1, r2, 'clean repeat hits result cache');
    styleObj.marginTop = '11px';
    const r3 = engine.layoutTree(root, opts);
    assert.notEqual(r3, r1, 'plain style field edit misses result cache');
    styleObj.margins.marginLeft = '12px';
    const r4 = engine.layoutTree(root, opts);
    assert.notEqual(r4, r3, 'nested plain margins edit misses result cache');
    styleObj.margins = { marginLeft: '40px' };
    const r5 = engine.layoutTree(root, opts);
    assert.notEqual(r5, r4, 'plain margins replacement misses result cache');
    const fresh = createLayoutEngine().layoutTree(root, opts);
    assert.deepEqual(r5.nodes.get(child), fresh.nodes.get(child), 'boxes match fresh engine');
    assert.deepEqual(tracker.stats(), { gets: 0, sets: 0 }, 'plain style and margins never read/write the template memo');
  } finally {
    tracker.restore();
  }
});

// rust-layout.mjs readMarginAutoFromStyleFields recurses style.margins without a
// cycle guard (out of scope here; reported as a finding), so cyclic margins are
// verified through styleFieldsPartsSnapshot above and excluded from layoutTree.
const LAYOUT_CYCLE_PROBES = new Set(['margins self-reference guard', 'margins two-node cycle']);
const LAYOUT_MUTATIONS = MUTATIONS.filter(([name]) => !LAYOUT_CYCLE_PROBES.has(name) && !FAULT_PROBE_MESSAGES.has(name));

test('plain layoutTree cache stays fresh across mutation probes with boxes equal to a fresh engine', () => {
  assert.ok(LAYOUT_MUTATIONS.length >= 40);
  withInlineAdapter(sharedInlineAdapter(), () => {
    for (const [name, mutate] of LAYOUT_MUTATIONS) {
      const { target: styleObj, refs } = seedPlain();
      const child = {
        tag: 'DIV', nodeType: 1, children: [], childNodes: [],
        record: encodeStyleRecordV2({ display: 'block', width: 60, height: 24 }),
        style: styleObj,
      };
      const root = {
        tag: 'DIV', nodeType: 1, children: [child], childNodes: [child],
        record: encodeStyleRecordV2({ display: 'block', width: 200, height: 120 }),
      };
      const opts = { getStyleRecord: (n) => n.record, viewport: { width: 200, height: 120 } };
      const engine = createLayoutEngine();
      engine.layoutTree(root, opts);
      const before = styleFieldsPartsSnapshot(styleObj);
      mutate(styleObj, 'plain', refs);
      const after = styleFieldsPartsSnapshot(styleObj);
      assertMatchesFresh(after, styleObj, `plain layout styleFields after ${name}`);
      const beforePasses = engine.getStats().layoutPasses;
      const got = engine.layoutTree(root, opts);
      const partsChanged = JSON.stringify(before) !== JSON.stringify(after);
      if (partsChanged) {
        assert.equal(engine.getStats().layoutPasses, beforePasses + 1, `layout cache must miss after ${name}`);
      }
      const fresh = createLayoutEngine().layoutTree(root, opts);
      assert.deepEqual(got.nodes.get(child), fresh.nodes.get(child), `layout box matches fresh engine after ${name}`);
    }
  });
});

test('VStyleDeclaration template memo still engages (WeakMap used) and preserves mutation freshness', () => {
  withInlineAdapter(sharedInlineAdapter(), () => {
    const decl = createStyleDeclaration();
    decl.cssText = 'margin-top: 4px; aspect-ratio: 16 / 9; vertical-align: middle; order: 2';
    defineMargins(decl, { marginLeft: '5px' });
    const tracker = trackWeakMapOps(new Set([decl]));
    try {
      const first = styleFieldsPartsSnapshot(decl);
      const second = styleFieldsPartsSnapshot(decl);
      assertMatchesFresh(first, decl, 'vstyle first');
      assertMatchesFresh(second, decl, 'vstyle memo hit');
      const stats = tracker.stats();
      assert.ok(stats.gets >= 1 && stats.sets >= 1, 'VStyleDeclaration does use STYLE_FIELDS_CACHE WeakMap');

      decl.marginTop = '12px';
      assertMatchesFresh(styleFieldsPartsSnapshot(decl), decl, 'vstyle proxy prop edit');
      const idx = decl._entries.findIndex((e) => e[0] === 'marginTop');
      decl._entries[idx][1] = '14px';
      assertMatchesFresh(styleFieldsPartsSnapshot(decl), decl, 'vstyle in-place _entries value edit');
      decl._entries[idx][2] = 'important';
      assertMatchesFresh(styleFieldsPartsSnapshot(decl), decl, 'vstyle priority-only edit updates #css');
      defineMargins(decl, { marginLeft: '19px' });
      assertMatchesFresh(styleFieldsPartsSnapshot(decl), decl, 'vstyle margins expando swap');
    } finally {
      tracker.restore();
    }
  });
});

test('VStyleDeclaration fails closed with typed error when the inline adapter is absent or disposed', () => {
  const prior = getInlineCoreAdapterProvider();
  const adapter = createInlineCoreAdapter((() => {
    const wasmBytes = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
    const instance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
    return { exports: instance.exports, memory: instance.exports.memory };
  })());
  setInlineCoreAdapterProvider(adapter);
  const decl = createStyleDeclaration();
  decl.cssText = 'margin-top: 6px; order: 3';
  try {
    styleFieldsPartsSnapshot(decl);
    setInlineCoreAdapterProvider(null);
    const tracker = trackWeakMapOps(new Set([decl]));
    try {
      assert.throws(
        () => styleFieldsPartsSnapshot(decl),
        (err) => err instanceof Error
          && err.code === 'INLINE_CORE_ADAPTER_MISSING_EXPORTS'
          && /serialize_entries/.test(err.message),
        'unbound adapter fails closed on cssText serialization instead of fallback walker',
      );
      assert.deepEqual(tracker.stats(), { gets: 0, sets: 0 }, 'no WeakMap access while adapter unbound');
    } finally {
      tracker.restore();
    }
    setInlineCoreAdapterProvider(adapter);
    assertMatchesFresh(styleFieldsPartsSnapshot(decl), decl, 'rebound adapter recovers exact output');
    adapter.dispose();
    const tracker2 = trackWeakMapOps(new Set([decl]));
    try {
      assert.throws(
        () => styleFieldsPartsSnapshot(decl),
        (err) => err instanceof Error && err.code === 'INLINE_CORE_ADAPTER_DISPOSED',
        'disposed adapter fails closed instead of uncached walker fallback',
      );
      assert.deepEqual(tracker2.stats(), { gets: 0, sets: 0 }, 'no WeakMap access while adapter disposed');
    } finally {
      tracker2.restore();
    }
  } finally {
    setInlineCoreAdapterProvider(prior);
  }
});
