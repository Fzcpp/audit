// M746: hot-path allocation cuts in render-plan-style.mjs keep the plain-style
// plain-object output (exact key order, array/typed-array shapes, fresh
// per-call arrays) and the v2 host-extras merge output byte-for-byte equal to
// the pre-optimization behavior. Behavior is pinned through the exported
// normalizeStyle / mergeV2HostExtrasFields surfaces with the committed unified
// core value-core adapter bound.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  mergeV2HostExtrasFields,
  normalizeStyle,
} from '../../src/air-runtime/render-plan-style.mjs';
import { SIDE_TABLE_REF_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';

const wasmBytes = readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const realExports = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {}).exports;
const adapter = createValueCoreAdapter({ exports: realExports, memory: realExports.memory });
const INITIAL_PROVIDER = getValueCoreAdapterProvider();

test.beforeEach(() => {
  setValueCoreAdapterProvider(adapter);
});

test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

const PLAIN_STYLE_URL = '../../src/air-runtime/render-plan-style.mjs';

test('plain-style normalization keeps exact key order and value shapes', () => {
  const style = {
    fontSize: 16,
    borderWidths: [2, -1, 3.5, 4],
    paddingWidths: [5, 6, 7, 8],
    color: [0.1, 0.2, 0.3, 0.4],
    bgColor: [0.2, 0.3, 0.4, 0.5],
    borderColor: [0.5, 0.5, 0.5, 1],
    borderStyle: 'solid',
    radius: 4,
    opacity: 0.5,
    zIndex: 2,
    overflow: 'hidden',
    fontWeight: 700,
    lineHeight: 1.5,
    letterSpacing: 0.5,
    fontFamily: 'Arial',
    textAlign: 'center',
    textTransform: 'uppercase',
    whiteSpace: 'pre',
    wordBreak: 'keep-all',
    overflowWrap: 'anywhere',
    fontVariantNumeric: ['tabular-nums'],
    transform: [1, 0, 0, 1, 2, 3],
    flags: 1,
  };
  const out = normalizeStyle(style);
  assert.deepEqual(Object.keys(out), [
    'bgColor', 'color', 'borderColor', 'borderWidths', 'borderWidth', 'borderStyle',
    'radius', 'radiusRaw', 'opacity', 'zIndex', 'display', 'visibility', 'visibilityExplicit',
    'overflowX', 'overflowY', 'transform', 'transformRef', 'shadowRef', 'textShadowRef',
    'gradRef', 'backgroundLayers', 'textGradient', 'bgImageResId', 'objectFit', 'objectPosition',
    'backdropBlur', 'flags', 'fontSize', 'letterSpacing', 'fontFamilyStrId', 'lineHeight',
    'fontWeight', 'fontStyle', 'fontFamily', 'fontFamilyList', 'fontFamilyCss', 'clipPath',
    'resolvedClipPath', 'clipBox', 'filter', 'backdropFilter', 'mixBlendMode', 'isolation',
    'fontVariantNumeric', 'animation', 'transition', 'backgroundClip', 'textFillColor',
    'textStroke', 'textOverflow', 'textDecoration', 'selectionStyle', 'transformOrigin',
    'paddingWidths', 'whiteSpace', 'wordBreak', 'overflowWrap', 'textAlign', 'textTransform',
  ]);
  assert.deepEqual(out.borderWidths, [2, 0, 3.5, 4]);
  assert.equal(out.borderWidth, 4);
  assert.deepEqual(out.paddingWidths, [5, 6, 7, 8]);
  assert.deepEqual(out.color, [0.1, 0.2, 0.3, 0.4]);
  assert.deepEqual(out.radius, [4, 4, 4, 4]);
  assert.equal(out.radiusRaw, null);
  assert.deepEqual(out.textShadowRef, []);
  assert.deepEqual(out.filter, []);
  assert.deepEqual(out.backdropFilter, []);
  assert.equal(out.whiteSpace, 'pre');
  assert.equal(out.wordBreak, 'keep-all');
  assert.equal(out.overflowWrap, 'anywhere');
  assert.equal(out.textAlign, 'center');
  assert.equal(out.textTransform, 'uppercase');
  assert.equal(out.fontStyle, 'normal');
  assert.equal('animationPlayState' in out, false);
  assert.equal('animations' in out, false);
  assert.equal('transitions' in out, false);
  assert.equal('animationCreatedAtMs' in out, false);
  assert.equal('createdAtMs' in out, false);
  assert.equal('animationStartAtMs' in out, false);
});

test('side quads cover scalar, 2/4-tuple, typed-array, short and hostile inputs', () => {
  const cases = [
    [{ borderWidth: 3, padding: 1.5 }, [3, 3, 3, 3], [1.5, 1.5, 1.5, 1.5]],
    [{ borderWidths: [1, 2], paddingWidths: [4, 5] }, [1, 2, 1, 2], [4, 5, 4, 5]],
    [{ borderWidths: [7], paddingWidths: [9] }, [7, 7, 7, 7], [9, 9, 9, 9]],
    [{ borderWidths: new Float32Array([1.5, 2.5, 3.5, 4.5]), paddingWidths: new Uint16Array([2, 3]) }, [1.5, 2.5, 3.5, 4.5], [2, 3, 2, 3]],
    [{ borderWidths: [1, 2, 3], paddingWidths: 'bad' }, [0, 0, 0, 0], [0, 0, 0, 0]],
    [{ borderWidths: [NaN, Infinity, -5, '6'], paddingWidths: [undefined, null, 1, 2] }, [0, 0, 0, 6], [0, 0, 1, 2]],
    [{ padding: -3, borderWidth: 0 }, [0, 0, 0, 0], [0, 0, 0, 0]],
    [{ borderWidthTop: 1, borderWidthRight: 2, borderWidthBottom: 3, borderWidthLeft: 4, paddingTop: 5, paddingRight: 6, paddingBottom: 7, paddingLeft: 8 }, [1, 2, 3, 4], [5, 6, 7, 8]],
    [{ borderWidthTop: 2 }, [2, 0, 0, 0], [0, 0, 0, 0]],
  ];
  for (const [style, borderWidths, paddingWidths] of cases) {
    const out = normalizeStyle(style);
    assert.deepEqual(out.borderWidths, borderWidths, JSON.stringify(style));
    assert.deepEqual(out.paddingWidths, paddingWidths, JSON.stringify(style));
    assert.equal(Array.isArray(out.borderWidths), true);
    assert.equal(Array.isArray(out.paddingWidths), true);
  }
});

test('optional animation fields stay absent unless declared and keep insertion order when present', () => {
  const out = normalizeStyle({
    animationPlayState: 'paused',
    animationStyle: { animations: [{ name: 'fade' }] },
    transitionStyle: { transitions: [{ property: 'opacity' }] },
    animationCreatedAtMs: 12,
    createdAtMs: '7',
    animationStartAtMs: 0,
  });
  const keys = Object.keys(out);
  for (const key of ['animationPlayState', 'animations', 'transitions', 'animationCreatedAtMs', 'createdAtMs', 'animationStartAtMs']) {
    assert.ok(keys.includes(key), `missing optional key ${key}`);
  }
  assert.ok(keys.indexOf('animationPlayState') > keys.indexOf('textTransform'));
  assert.deepEqual(out.animations, [{ name: 'fade' }]);
  assert.equal(out.animationCreatedAtMs, 12);
  assert.equal(out.createdAtMs, '7');
  const none = normalizeStyle({ fontSize: 12, animationStyle: {}, transitionStyle: {} });
  assert.equal('animations' in none, false);
  assert.equal('transitions' in none, false);
  assert.equal('animationCreatedAtMs' in none, false);
});

test('repeated plain normalizations return fresh arrays and never alias shared records', () => {
  const a = normalizeStyle({ fontSize: 12, filter: [{ fn: 'blur', px: 1 }], textShadow: [] });
  const b = normalizeStyle({ fontSize: 12, filter: [{ fn: 'blur', px: 1 }], textShadow: [] });
  assert.notEqual(a, b);
  assert.notEqual(a.filter, b.filter);
  assert.notEqual(a.filter[0], b.filter[0]);
  assert.notEqual(a.textShadowRef, b.textShadowRef);
  assert.deepEqual(a.filter, b.filter);
  a.filter.push({ fn: 'mutated' });
  a.textShadowRef.push({ x: 1 });
  const c = normalizeStyle({ fontSize: 12, filter: [{ fn: 'blur', px: 1 }], textShadow: [] });
  assert.deepEqual(c.filter, [{ fn: 'blur', px: 1 }]);
  assert.deepEqual(c.textShadowRef, []);
  const empty = normalizeStyle({ fontSize: 12 });
  empty.textShadowRef.push({ x: 9 });
  const empty2 = normalizeStyle({ fontSize: 12 });
  assert.deepEqual(empty2.textShadowRef, []);
  assert.deepEqual(empty2.filter, []);
  assert.deepEqual(empty2.backdropFilter, []);
});

test('default-style extras path merges through the shared empty explicit record', () => {
  const extras = {
    filter: [{ fn: 'blur', px: 2 }],
    objectFit: 'cover',
    fontStyle: 'italic',
    whiteSpace: 'nowrap',
    wordBreak: 'break-all',
    overflowWrap: 'anywhere',
    fontVariantNumeric: ['ordinal', 7],
    clipPath: { kind: 'inset' },
    transformOrigin: { x: 1, y: 2 },
  };
  const out = normalizeStyle(null, undefined, extras);
  assert.equal(out.fontFamily, null);
  assert.equal(out.objectFit, 'cover');
  assert.deepEqual(out.filter, [{ fn: 'blur', px: 2 }]);
  assert.equal(out.fontStyle, 'italic');
  assert.equal(out.whiteSpace, 'nowrap');
  assert.equal(out.wordBreak, 'break-all');
  assert.equal(out.overflowWrap, 'anywhere');
  assert.deepEqual(out.fontVariantNumeric, ['ordinal']);
  assert.deepEqual(out.clipPath, { kind: 'inset' });
  assert.deepEqual(out.transformOrigin, { x: 1, y: 2 });
  const second = normalizeStyle(null, undefined, { filter: [{ fn: 'brightness', v: 0.5 }] });
  assert.deepEqual(second.filter, [{ fn: 'brightness', v: 0.5 }]);
  assert.equal(second.objectFit, null);
  assert.equal(second.fontStyle, 'normal');
  assert.equal(second.whiteSpace, 'normal');
  assert.deepEqual(out.filter, [{ fn: 'blur', px: 2 }]);
});

test('mergeV2HostExtrasFields fills missing v2 channels only when words do not own them', () => {
  const makeStyle = () => ({
    fontSize: 14,
    color: [0.2, 0.2, 0.2, 1],
    filter: [],
    backdropFilter: [],
    clipPath: null,
    textStroke: null,
    textDecoration: null,
    selectionStyle: null,
  });
  const extras = {
    filter: [{ fn: 'brightness', v: 0.5 }],
    textStroke: { width: 1, color: [1, 1, 1, 1] },
    clipPath: { kind: 'inset' },
    resolvedClipPath: { k: 1 },
    clipBox: { x: 0 },
    textDecoration: { lines: ['underline'], style: 'solid', color: [1, 0, 0, 1], thickness: 1, offset: 0 },
  };
  const zeroWords = new Uint32Array(128);
  const filled = mergeV2HostExtrasFields(makeStyle(), extras, zeroWords);
  assert.deepEqual(filled.filter, [{ fn: 'brightness', v: 0.5 }]);
  assert.deepEqual(filled.textStroke, { width: 1, color: [1, 1, 1, 1] });
  assert.deepEqual(filled.clipPath, { kind: 'inset' });
  assert.deepEqual(filled.resolvedClipPath, { k: 1 });
  assert.deepEqual(filled.clipBox, { x: 0 });
  assert.deepEqual(filled.textDecoration, { lines: ['underline'], style: 'solid', color: [1, 0, 0, 1], thickness: 1, offset: 0 });

  for (const ref of [1, 9]) {
    const ownedWords = new Uint32Array(128);
    ownedWords[SIDE_TABLE_REF_WORD.filters] = ref;
    ownedWords[SIDE_TABLE_REF_WORD.backdropFilters] = ref;
    ownedWords[SIDE_TABLE_REF_WORD.textExtras] = ref;
    ownedWords[SIDE_TABLE_REF_WORD.clipShapes] = ref;
    const owned = mergeV2HostExtrasFields(makeStyle(), extras, ownedWords);
    assert.deepEqual(owned.filter, []);
    assert.deepEqual(owned.backdropFilter, []);
    assert.equal(owned.textStroke, null);
    assert.equal(owned.clipPath, null);
    assert.equal('resolvedClipPath' in owned, false);
    assert.equal('clipBox' in owned, false);
    assert.deepEqual(owned.textDecoration, { lines: ['underline'], style: 'solid', color: [1, 0, 0, 1], thickness: 1, offset: 0 });
  }

  for (const words of [undefined, null, new Uint32Array(10), { length: 128 }, 'x']) {
    const out = mergeV2HostExtrasFields(makeStyle(), extras, words);
    assert.deepEqual(out.filter, [{ fn: 'brightness', v: 0.5 }], String(words));
    assert.deepEqual(out.clipPath, { kind: 'inset' });
  }

  const untouched = makeStyle();
  untouched.filter = [{ fn: 'blur', px: 1 }];
  untouched.textStroke = { width: 2, color: [0, 0, 0, 1] };
  untouched.clipPath = { kind: 'circle' };
  const kept = mergeV2HostExtrasFields(untouched, extras, zeroWords);
  assert.equal(kept, untouched);
  assert.deepEqual(kept.filter, [{ fn: 'blur', px: 1 }]);
  assert.deepEqual(kept.textStroke, { width: 2, color: [0, 0, 0, 1] });
  assert.deepEqual(kept.clipPath, { kind: 'circle' });

  assert.equal(mergeV2HostExtrasFields(null, extras, zeroWords), null);
  const guarded = makeStyle();
  assert.equal(mergeV2HostExtrasFields(guarded, null, zeroWords), guarded);
  assert.equal(mergeV2HostExtrasFields(guarded, [1, 2], zeroWords), guarded);
});

test('module source stays pure LF with no node: imports or TextEncoder/TextDecoder', () => {
  const source = readFileSync(new URL(PLAIN_STYLE_URL, import.meta.url), 'utf8');
  assert.equal(source.includes('\r\n'), false);
  assert.equal(/from\s+['"]node:/.test(source), false);
  assert.equal(/\bTextEncoder\b|\bTextDecoder\b/.test(source), false);
});
