/**
 * M507 PARSE-1c JS inline core adapter + style.mjs wiring tests (M571 CSSOM kernel-only).
 *
 * Self-contained Node suite (no cargo): instantiates the committed unified core
 * `crates/audit-core/dist/audit_core.wasm` (adapter unit tests and CSSOM
 * behavior, including `serializeEntries`), and exercises:
 *   1. ABI / version / export-surface validation and fail-closed typed
 *      errors for missing / partial / non-callable / wrong-ABI / invalid
 *      memory bindings;
 *   2. >= 100-case rich CSS corpus against direct kernel `parseCssText` /
 *      `expandNewProperty` / `serializeEntries` results plus setProperty
 *      sequences, same-value no-change, removeProperty and cssText round-trip;
 *   3. bound-path kernel delegation proof: counting wrapper adapter and spied
 *      wasm exports prove style.mjs delegates parse/expand/serialize to the
 *      kernel adapter; a trap adapter proves entries are consumed verbatim
 *      without JS re-parsing; unbound calls fail closed with
 *      InlineCoreAdapterError(MISSING_EXPORTS);
 *   4. adapter fail-closed on simulated kernel OOB / misaligned / bad UTF-8
 *      / limit / malformed output / staging failure never falls back to the
 *      JS parser (entries stay untouched, typed InlineCoreAdapterError);
 *   5. VStyleDeclaration brand identity (`instanceof`, prototype), unbound
 *      fail-closed contract and production hit-style exclusion / kernel
 *      hit-test compatibility.
 */

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  VStyleDeclaration,
  createStyleDeclaration,
  parseStyleTextToEntries,
  serializeStyleEntries,
} from '../../src/air-vnode/style.mjs';
import * as styleModule from '../../src/air-vnode/style.mjs';
import {
  INLINE_CORE_ADAPTER_ABI_VERSION,
  INLINE_CORE_ADAPTER_ERROR,
  INLINE_CORE_ADAPTER_NAME,
  INLINE_CORE_REQUIRED_EXPORTS,
  InlineCoreAdapterError,
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  resolveInlineCoreAdapter,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { readHitStyleExclusion } from '../../src/air-input/hit1-pack.mjs';
import { createHitCoreAdapter } from '../../src/air-input/hit-core-adapter.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { toCamelStyleProp } from '../../src/air-vnode/helpers.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const STYLE_SOURCE_PATH = fileURLToPath(new URL('../../src/air-vnode/style.mjs', import.meta.url));

const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
const wasmModule = new WebAssembly.Module(wasmBytes);
const instance = new WebAssembly.Instance(wasmModule, {});
const ex = instance.exports;
const binding = { exports: ex, memory: ex.memory };

const v5Instance = new WebAssembly.Instance(wasmModule, {});
const v5Ex = v5Instance.exports;
const v5Binding = { exports: v5Ex, memory: v5Ex.memory };
const v5Adapter = createInlineCoreAdapter(v5Binding);

const initialProvider = getInlineCoreAdapterProvider();
afterEach(() => {
  setInlineCoreAdapterProvider(initialProvider);
});

function expectAdapterError(fn, code, label) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof InlineCoreAdapterError, `${label}: expected InlineCoreAdapterError, got ${err && err.name}`);
    assert.equal(err.code, code, `${label}: error code ${err.code} != ${code}`);
    return true;
  });
}

function withProvider(provider, fn) {
  const previous = getInlineCoreAdapterProvider();
  setInlineCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setInlineCoreAdapterProvider(previous);
  }
}

// ---------------------------------------------------------------------------
// 1. ABI / version / exports validation
// ---------------------------------------------------------------------------

test('M507 adapter: committed unified core wasm binds, ABI version 1, required exports callable', () => {
  assert.equal(INLINE_CORE_ADAPTER_ABI_VERSION, 1);
  assert.equal(ex.air_style_inline_abi_version() >>> 0, INLINE_CORE_ADAPTER_ABI_VERSION);
  assert.equal(WebAssembly.Module.imports(wasmModule).length, 0);

  const adapter = createInlineCoreAdapter(binding);
  assert.equal(adapter.name, INLINE_CORE_ADAPTER_NAME);
  assert.equal(adapter.abiVersion, 1);
  assert.equal(adapter.exports, ex);
  assert.equal(adapter.memory, ex.memory);
  assert.equal(typeof adapter.parseCssText, 'function');
  assert.equal(typeof adapter.expandNewProperty, 'function');
  assert.equal(typeof adapter.validateLonghand, 'function');
  assert.equal(typeof adapter.isDynamic, 'function');

  // Raw exports object (no wrapper handle) is accepted too.
  const raw = createInlineCoreAdapter(ex);
  assert.equal(raw.parseCssText('color: red').length, 1);
  assert.deepEqual(raw.parseCssText('color: red'), [['color', 'red', '']]);

  // Methods round-trip the kernel surface.
  assert.deepEqual(adapter.parseCssText('margin: 1px 2px'), [
    ['marginTop', '1px', ''],
    ['marginRight', '2px', ''],
    ['marginBottom', '1px', ''],
    ['marginLeft', '2px', ''],
  ]);
  assert.deepEqual(adapter.parseCssText(''), []);
  assert.equal(adapter.validateLonghand('marginTop', '1px'), true);
  assert.equal(adapter.validateLonghand('marginTop', 'banana'), false);
  assert.equal(adapter.isDynamic('var(--x)'), true);
  assert.equal(adapter.isDynamic('red'), false);

  // expandNewProperty computes ONLY the new declaration on an empty kernel
  // state (no existing entries involved): shorthand expansion, invalid
  // rejection, radius normalization of the NEW value only, and dynamic
  // pass-through all come from the kernel.
  const expanded = adapter.expandNewProperty('margin', '1px 2px', '');
  assert.equal(expanded.invalid, false);
  assert.deepEqual(expanded.entries, [
    ['marginTop', '1px', ''],
    ['marginRight', '2px', ''],
    ['marginBottom', '1px', ''],
    ['marginLeft', '2px', ''],
  ]);
  const invalid = adapter.expandNewProperty('margin-top', 'banana', '');
  assert.equal(invalid.invalid, true);
  assert.deepEqual(invalid.entries, []);
  const radius = adapter.expandNewProperty('borderTopLeftRadius', '1px 1px', '');
  assert.equal(radius.invalid, false);
  assert.deepEqual(radius.entries, [['borderTopLeftRadius', '1px', '']]);
  const badRadius = adapter.expandNewProperty('borderTopLeftRadius', '1px 2px 3px', '');
  assert.equal(badRadius.invalid, true);
  const dynamic = adapter.expandNewProperty('margin', 'var(--x)', 'important');
  assert.equal(dynamic.invalid, false);
  assert.deepEqual(dynamic.entries, [
    ['marginTop', 'var(--x)', 'important'],
    ['marginRight', 'var(--x)', 'important'],
    ['marginBottom', 'var(--x)', 'important'],
    ['marginLeft', 'var(--x)', 'important'],
  ]);
  // Empty / whitespace value on an empty kernel state -> invalid (clear is
  // handled in style.mjs without a kernel call).
  assert.equal(adapter.expandNewProperty('color', '', '').invalid, true);
  // Custom property case preserved verbatim.
  assert.deepEqual(adapter.expandNewProperty('--Custom', '1', '').entries, [['--Custom', '1', '']]);
});

test('M507 adapter: fail-closed typed errors on invalid/partial/mismatched bindings', () => {
  for (const name of INLINE_CORE_REQUIRED_EXPORTS) {
    assert.equal(typeof ex[name], 'function', `wasm must export ${name}`);
  }

  expectAdapterError(() => createInlineCoreAdapter(null), INLINE_CORE_ADAPTER_ERROR.INVALID_OPTIONS, 'null binding');
  expectAdapterError(() => createInlineCoreAdapter('x'), INLINE_CORE_ADAPTER_ERROR.INVALID_OPTIONS, 'string binding');
  expectAdapterError(
    () => createInlineCoreAdapter({ exports: null }),
    INLINE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'null exports',
  );

  // Missing / partial surface.
  expectAdapterError(() => createInlineCoreAdapter({}), INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS, 'empty binding');
  const partial = { ...ex };
  delete partial.air_style_inline_set_property;
  expectAdapterError(
    () => createInlineCoreAdapter({ exports: partial }),
    INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'partial exports',
  );
  const nonCallable = { ...ex, air_style_inline_parse_css_text: 42 };
  expectAdapterError(
    () => createInlineCoreAdapter({ exports: nonCallable }),
    INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'non-callable export',
  );

  // Wrong ABI version.
  const wrongAbi = { ...ex, air_style_inline_abi_version: () => 2 };
  expectAdapterError(
    () => createInlineCoreAdapter({ exports: wrongAbi }),
    INLINE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
    'wrong ABI version',
  );
  const throwingAbi = { ...ex, air_style_inline_abi_version: () => { throw new Error('boom'); } };
  expectAdapterError(
    () => createInlineCoreAdapter({ exports: throwingAbi }),
    INLINE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
    'throwing ABI probe',
  );

  // Invalid memory.
  const noMemory = { ...ex, memory: undefined };
  expectAdapterError(
    () => createInlineCoreAdapter({ exports: noMemory }),
    INLINE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
    'missing memory',
  );
  expectAdapterError(
    () => createInlineCoreAdapter({ exports: { ...ex }, memory: { buffer: null } }),
    INLINE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
    'invalid memory buffer',
  );

  // Provider surface validation.
  expectAdapterError(
    () => setInlineCoreAdapterProvider(123),
    INLINE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'non-object provider',
  );
  setInlineCoreAdapterProvider(null);
  assert.equal(getInlineCoreAdapterProvider(), null);
  assert.equal(resolveInlineCoreAdapter(), null);

  // Provider cache: same binding object -> same adapter instance.
  setInlineCoreAdapterProvider(binding);
  const first = resolveInlineCoreAdapter();
  const second = resolveInlineCoreAdapter();
  assert.ok(first);
  assert.equal(first, second);
  assert.equal(getInlineCoreAdapterProvider(), binding);
  // Function provider resolving to null -> unbound.
  setInlineCoreAdapterProvider(() => null);
  assert.equal(resolveInlineCoreAdapter(), null);
  // Function provider resolving to binding -> cached adapter.
  setInlineCoreAdapterProvider(() => binding);
  assert.equal(resolveInlineCoreAdapter(), first);
  setInlineCoreAdapterProvider(null);
});

// ---------------------------------------------------------------------------
// 2. Kernel-model corpus checks: CSSOM behavior vs direct kernel adapter calls
// ---------------------------------------------------------------------------

function canonicalStyleNameForModel(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (s.startsWith('--')) return s;
  if (s.toLowerCase() === 'cssfloat' || s.toLowerCase() === 'css-float') return 'float';
  if (s.includes('-')) return toCamelStyleProp(s.toLowerCase());
  if (/^(?:webkit|moz|ms|o)[A-Z]/.test(s)) return s[0].toUpperCase() + s.slice(1);
  if (/^[A-Z]+$/.test(s) || /^[A-Z][a-z]+$/.test(s)) return s.toLowerCase();
  return toCamelStyleProp(s);
}

function normalizePriorityForModel(p) {
  return String(p == null ? '' : p).trim().toLowerCase() === 'important' ? 'important' : '';
}

function modelTriplesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1] || (a[i][2] || '') !== (b[i][2] || '')) return false;
  }
  return true;
}

const MODEL_SHORTHAND_LONGHANDS = {
  margin: ['marginTop', 'marginRight', 'marginBottom', 'marginLeft'],
  padding: ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'],
  inset: ['top', 'right', 'bottom', 'left'],
  borderWidth: ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'],
  borderStyle: ['borderTopStyle', 'borderRightStyle', 'borderBottomStyle', 'borderLeftStyle'],
  borderColor: ['borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor'],
  borderRadius: ['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius'],
  overflow: ['overflowX', 'overflowY'],
  gap: ['rowGap', 'columnGap'],
  background: ['backgroundImage', 'backgroundPositionX', 'backgroundPositionY', 'backgroundSize', 'backgroundRepeat', 'backgroundAttachment', 'backgroundOrigin', 'backgroundClip', 'backgroundColor'],
  border: ['borderTopWidth', 'borderTopStyle', 'borderTopColor', 'borderRightWidth', 'borderRightStyle', 'borderRightColor', 'borderBottomWidth', 'borderBottomStyle', 'borderBottomColor', 'borderLeftWidth', 'borderLeftStyle', 'borderLeftColor'],
  borderTop: ['borderTopWidth', 'borderTopStyle', 'borderTopColor'],
  borderRight: ['borderRightWidth', 'borderRightStyle', 'borderRightColor'],
  borderBottom: ['borderBottomWidth', 'borderBottomStyle', 'borderBottomColor'],
  borderLeft: ['borderLeftWidth', 'borderLeftStyle', 'borderLeftColor'],
};

function modelSetProperty(entries, name, value, priority, kernelAdapter) {
  const camel = canonicalStyleNameForModel(name);
  if (camel === '') return { entries, changed: false };
  const prio = normalizePriorityForModel(priority);
  const raw = String(value == null ? '' : value);
  const v = raw.trim() === '' ? '' : raw;
  const longhands = MODEL_SHORTHAND_LONGHANDS[camel];
  if (v === '') {
    const next = longhands
      ? entries.filter((e) => !longhands.includes(e[0]))
      : entries.filter((e) => e[0] !== camel);
    return { entries: next, changed: next.length !== entries.length };
  }
  const res = kernelAdapter.expandNewProperty(camel, v, prio);
  if (res.invalid) return { entries, changed: false };
  const expanded = res.entries;
  let next;
  if (longhands) {
    let at = -1;
    const rest = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (longhands.includes(e[0])) { if (at < 0) at = rest.length; continue; }
      rest.push(e);
    }
    if (at < 0) at = rest.length;
    next = [...rest.slice(0, at), ...expanded, ...rest.slice(at)];
  } else {
    const e = expanded[0];
    if (!e) return { entries, changed: false };
    next = entries.map((x) => [x[0], x[1], x[2] || '']);
    const idx = next.findIndex((x) => x[0] === camel);
    if (idx >= 0) next[idx] = [camel, e[1], e[2] || ''];
    else next.push([camel, e[1], e[2] || '']);
  }
  return { entries: next, changed: !modelTriplesEqual(next, entries) };
}

function modelDeclarationFromEntries(entries) {
  const decl = createStyleDeclaration();
  decl._entries = entries.map((e) => [e[0], e[1], e[2] || '']);
  return decl;
}

function snapshotModelEntries(entries) {
  return snapshotDeclaration(modelDeclarationFromEntries(entries));
}

const HAND_CORPUS = [
  // box shorthands 1-4 tokens
  'margin: 1px',
  'margin: 1px 2px',
  'margin: 1px 2px 3px',
  'margin: 1px 2px 3px 4px',
  'padding: 0.5rem 1rem 1.5rem 2rem',
  'inset: 1px 2px 3px',
  'border-width: thin medium thick 1px',
  'border-style: solid dashed',
  'border-color: red green blue #fff',
  'margin: 1px 2px 3px 4px 5px',
  // overflow / gap
  'overflow: hidden',
  'overflow: hidden auto',
  'gap: 4px',
  'gap: 4px 8px',
  'gap: 1px 2px 3px',
  // border-radius plain + slash + glued slash
  'border-radius: 1px',
  'border-radius: 1px 2px',
  'border-radius: 1px 2px 3px 4px',
  'border-radius: 1px 2px / 3px 4px',
  'border-radius: 1px/2px',
  'border-radius: 1px 1px 1px 1px',
  'border-radius: 2px 2px / 2px 2px',
  'border-radius: 1px / 2px / 3px',
  // border + sides
  'border: 1px solid red',
  'border: red',
  'border: solid',
  'border: 2px',
  'border: 1px solid',
  'border-top: 1px solid red',
  'border-right: 2px dashed blue',
  'border-bottom: 1px',
  'border-left: thin dotted currentcolor',
  'border: 0; border-radius: 0',
  'border: 1px solid red; border-top: 2px dashed',
  'border: 1px 2px solid red',
  // background single + multi layer
  'background: red',
  'background: none',
  'background: url(a.png)',
  'background: url(a.png) center/cover',
  'background: url(a.png) center / cover',
  'background: url(a.png) 0 0 / cover no-repeat',
  'background: url(a.png) top left / cover',
  'background: url(a.png) left 10px top 20px / 50% auto no-repeat',
  'background: url(a.png) center / 50% 50% repeat-x',
  'background: url(a.png) center / 50% 50% repeat-x fixed content-box padding-box #fff',
  'background: url(a.png) center / cover no-repeat, linear-gradient(red, blue) padding-box content-box fixed #fff',
  'background: url(a.png) no-repeat center center / cover, url(b.png) left top / 50% auto no-repeat fixed padding-box content-box blue',
  'background: url(a.png), url(b.png) #fff',
  'background: linear-gradient(red, blue) #fff',
  'background: #fff url(a.png)',
  'background: url(a.png) bottom right / 100% 100%',
  'background: url(a.png) center center / auto',
  'background: red, url(a.png)',
  // !important case variants
  'margin-top: 10px !IMPORTANT; color: blue ! important ; padding: 1px !important !important',
  'color: red !ImPoRtAnT',
  'margin: 1px 2px !important; padding: 3px',
  'color: red !importantx',
  // comments
  '/* c */ color: red; /* x */ margin: 1px 2px 3px 4px',
  '/* a;b:c:d */ color: /* warm */ red; margin-top: 1px',
  'color: u/**/rl(x); margin-top: 1px',
  'color: red; /* never closed',
  // url() with ; and :
  'background: url(data:image/png;base64,AAA;BBB) no-repeat',
  'background: url("a;b.png") no-repeat; color: #abcd',
  'background-image: url(data:image/png;base64,AAA); content: "a;b:c"; color: red',
  'content: "a;b:c"; color: red',
  '--x: a;b; color: red',
  // escapes
  'content: "\\"quoted\\""; color: red',
  'color: r\\65 d; margin-top: 1px',
  'content: "\\72 l"; color: red',
  '--x: trail\\; color: red',
  // custom property case sensitivity
  '--Custom: 1; --custom: 2; COLOR: RED; WebkitTransform: scale(2); webkitTransform: scale(3); css-float: left',
  '--Foo: 1; --foo: 2',
  '--x: ; color: red',
  // vendor prefixes
  '-webkit-transform: scale(1); -moz-transform: scale(2); -ms-transform: scale(3)',
  'WebkitTransform: scale(2); webkitTransform: scale(3)',
  // invalid declarations dropped
  'margin-top: banana; width: 10; padding: 1px 2px 3px 4px 5px; color: rgb(1,2,3)',
  'color: red; ; ;   ; margin-top: 2px',
  'co lor: red; color: blue',
  'font: 12px serif; unknown-prop: anything; --x: ; color:',
  'garbage; color: red; : noval; width: ; height: 5px; --x:;',
  'color red; margin-top: 1px',
  // override at first-seen index
  'color: red; margin-top: 1px; color: blue; margin-top: 2px !important',
  'margin: 1px; padding: 2px; margin: 3px',
  'margin-top: 1px; color: red; margin-top: 3px',
  // dynamic / CSS-wide pass-through
  'margin: var(--x)',
  'padding: calc(1px + 2px)',
  'border: inherit',
  'border: var(--w) solid red',
  'gap: env(x)',
  'width: calc(100% - 10px)',
  'color: inherit',
  'display: block; color: initial',
  // misc longhands
  'font-weight: bold; font-size: 12px; line-height: 1.5; opacity: 0.5',
  'display: inline flex; position: absolute; z-index: 10; pointer-events: none',
  'transform: translate(10px) scale(2); transform-origin: center center',
  'content: "\\"quoted\\""',
  '--x: "/* not a comment */"; color: red',
  '--x: \\/*y; --q: "a\\"b"; color: red',
  'COLOR: RED; Font-Weight: BOLD; cssFloat: left; css-float: right',
  'margin-top: 1px; margin-right: 2px; margin-bottom: 3px; margin-left: 4px',
  'border-top-left-radius: 1px 2px; border-top-right-radius: 3px',
  'background-color: transparent; background-image: none; background-repeat: repeat',
];

function buildGeneratedCorpus() {
  let seed = 0x507c0de;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const lens = ['0', '1px', '2.5px', '-4px', '10%', '50%', '-12.5%', '1e2px', '1.5rem', '2em', '10cqw', '100dvh', 'auto', 'min-content', 'fit-content', 'normal', 'var(--x)', 'calc(1px + 2px)'];
  const colors = ['red', 'blue', 'transparent', 'currentcolor', '#fff', '#a1b2c3', '#abcd', 'rgb(1, 2, 3)', 'rgba(0,0,0,0.5)', 'hsl(120 50% 50%)', 'rebeccapurple', 'banana'];
  const styles = ['none', 'hidden', 'solid', 'dashed', 'dotted', 'double', 'groove', 'ridge', 'inset', 'outset'];
  const widths = ['thin', 'medium', 'thick', '1px', '0', '2.5px', '-1px', '50%'];
  const boxValues = (n) => Array.from({ length: n }, () => pick(lens)).join(' ');
  const bgImgs = ['none', 'url(a.png)', 'url("a;b.png")', 'linear-gradient(red, blue)', 'radial-gradient(circle, red, blue)', 'conic-gradient(red, blue)', 'image-set(url(a.png) 1x)'];
  const bgPos = ['left', 'right', 'top', 'bottom', 'center', '10px', '50%', 'left 10px', 'top 20px', 'left 10px top 20px', 'center top', 'bottom right', '0 0'];
  const bgSizes = ['auto', 'cover', 'contain', '50%', '50% auto', '10px 20px'];
  const bgRepeats = ['repeat', 'repeat-x', 'repeat-y', 'no-repeat', 'space', 'round'];
  const bgAttach = ['scroll', 'fixed', 'local'];
  const bgBoxes = ['border-box', 'padding-box', 'content-box', 'text'];
  const bgLayer = (isLast) => {
    const parts = [];
    if (rand() < 0.8) parts.push(pick(bgImgs));
    if (rand() < 0.7) parts.push(pick(bgPos));
    if (rand() < 0.5) parts.push(rand() < 0.5 ? '/' : ' /');
    if (rand() < 0.5) parts.push(pick(bgSizes));
    if (rand() < 0.5) parts.push(pick(bgRepeats));
    if (rand() < 0.4) parts.push(pick(bgAttach));
    if (rand() < 0.5) parts.push(pick(bgBoxes));
    if (isLast && rand() < 0.6) parts.push(pick(colors));
    return parts.join(' ').trim();
  };
  const props = [
    ['margin', () => boxValues(1 + Math.floor(rand() * 5))],
    ['padding', () => boxValues(1 + Math.floor(rand() * 5))],
    ['inset', () => boxValues(1 + Math.floor(rand() * 5))],
    ['border-width', () => Array.from({ length: 1 + Math.floor(rand() * 5) }, () => pick(widths)).join(' ')],
    ['border-style', () => Array.from({ length: 1 + Math.floor(rand() * 5) }, () => pick(styles)).join(' ')],
    ['border-color', () => Array.from({ length: 1 + Math.floor(rand() * 5) }, () => pick(colors)).join(' ')],
    ['overflow', () => pick(['visible', 'hidden', 'clip', 'scroll', 'auto', 'hidden auto', 'a b c'])],
    ['gap', () => pick(['normal', '4px', '4px 8px', '10% 1em', '1px 2px 3px', '-1px'])],
    ['border-radius', () => {
      const h = boxValues(1 + Math.floor(rand() * 5));
      if (rand() < 0.5) return h;
      const v = boxValues(1 + Math.floor(rand() * 5));
      return rand() < 0.5 ? `${h} / ${v}` : `${h}/${v}`;
    }],
    ['border', () => {
      const n = 1 + Math.floor(rand() * 3);
      const parts = [];
      for (let i = 0; i < n; i += 1) parts.push(pick([pick(widths), pick(styles), pick(colors)]));
      return parts.join(' ');
    }],
    ['border-top', () => `${pick(widths)} ${pick(styles)} ${pick(colors)}`],
    ['background', () => {
      const layers = 1 + Math.floor(rand() * 3);
      return Array.from({ length: layers }, (_, i) => bgLayer(i === layers - 1)).join(', ');
    }],
    ['color', () => pick(colors)],
    ['width', () => pick(lens)],
    ['font-weight', () => pick(['100', '400', '700', '1000', 'bold', 'normal', 'bolder', '1001'])],
    ['display', () => pick(['block', 'inline flex', 'none', 'inline-block', 'table-row', 'grid', 'bogus'])],
    ['transform', () => pick(['translate(10px) scale(2)', 'none', 'rotate(45deg)', 'matrix(1,0,0,1,0,0)', 'bogus(1)'])],
    ['opacity', () => pick(['0.5', '1', '50%', '-0.1', '2', 'normal'])],
  ];
  const cases = [];
  for (let i = 0; i < 90; i += 1) {
    const declCount = 1 + Math.floor(rand() * 4);
    const decls = [];
    for (let d = 0; d < declCount; d += 1) {
      const [name, gen] = pick(props);
      const prio = rand() < 0.15 ? ' !important' : '';
      decls.push(`${name}: ${gen()}${prio}`);
    }
    cases.push(decls.join('; '));
  }
  return cases;
}

const CORPUS = [...HAND_CORPUS, ...buildGeneratedCorpus()];

const PROBE_PROPS = [
  'color', 'margin', 'margin-top', 'marginTop', 'padding', 'border-radius', 'borderRadius',
  'background', 'background-image', 'overflow', 'gap', 'border', 'border-top', 'borderTop',
  '--Custom', '--custom', '--Foo', '--foo', 'WebkitTransform', '-webkit-transform',
  'cssFloat', 'float', 'width', 'height', 'display', 'transform', 'content', 'fontWeight',
];

function snapshotDeclaration(decl) {
  const entries = decl._entriesArray();
  const items = [];
  for (let i = 0; i < decl.length; i += 1) items.push(decl.item(i));
  const values = {};
  const priorities = {};
  for (const p of PROBE_PROPS) {
    values[p] = decl.getPropertyValue(p);
    priorities[p] = decl.getPropertyPriority(p);
  }
  const has = {};
  for (const p of ['margin', 'margin-top', 'color', '--Custom', 'background', 'cssText', 'length']) {
    has[p] = p in decl;
  }
  return {
    entries,
    cssText: decl.cssText,
    length: decl.length,
    items,
    values,
    priorities,
    has,
    keys: Object.keys(decl),
  };
}

test(`M571 CSSOM: >= 100 rich CSS corpus cases match direct kernel adapter results (${CORPUS.length} cases)`, () => {
  assert.ok(CORPUS.length >= 100, `corpus must have >= 100 cases, got ${CORPUS.length}`);
  withProvider(v5Binding, () => {
    let nonEmpty = 0;
    for (const css of CORPUS) {
      const wantEntries = v5Adapter.parseCssText(css);
      const wantCssText = v5Adapter.serializeEntries(wantEntries);

      const bound = createStyleDeclaration();
      bound.cssText = css;
      const got = snapshotDeclaration(bound);
      assert.deepEqual(got, snapshotModelEntries(wantEntries), `kernel model mismatch for ${JSON.stringify(css)}`);
      assert.equal(got.cssText, wantCssText, `cssText must come from kernel serializeEntries for ${JSON.stringify(css)}`);
      if (got.entries.length > 0) nonEmpty += 1;

      // cssText setter always tracks the exact kernel parseCssText result.
      const bound2 = createStyleDeclaration();
      bound2.cssText = wantCssText;
      assert.deepEqual(bound2._entriesArray(), v5Adapter.parseCssText(wantCssText), `round-trip entries mismatch for ${JSON.stringify(css)}`);
      assert.equal(bound2.cssText, v5Adapter.serializeEntries(bound2._entriesArray()), `round-trip cssText mismatch for ${JSON.stringify(css)}`);
      assert.deepEqual(parseStyleTextToEntries(css), wantEntries, 'parseStyleTextToEntries delegates to adapter.parseCssText');
      assert.equal(serializeStyleEntries(wantEntries), wantCssText, 'serializeStyleEntries delegates to adapter.serializeEntries');
    }
    assert.ok(nonEmpty >= 100, `expected >= 100 productive corpus cases, got ${nonEmpty}`);
  });
});

test('M507 parity: setProperty (camel/kebab/--custom), removeProperty, same-value no-change, onChange counts', () => {
  const sequences = [
    [['set', 'color', 'red', ''], ['set', 'color', 'red', ''], ['set', 'color', 'red', 'important']],
    [['set', 'margin', '1px 2px', ''], ['set', 'margin-top', '3px', ''], ['set', 'margin', '4px', 'IMPORTANT']],
    [['set', 'margin', '1px', ''], ['set', 'margin', '', '']],
    [['set', 'margin', 'var(--x)', ''], ['set', 'margin', 'var(--x)', '']],
    [['set', 'border', '1px solid red', ''], ['set', 'border-top', '2px dashed blue', '']],
    [['set', 'border', '', ''], ['set', 'border-top', '', '']],
    [['set', 'border-radius', '1px 2px / 3px', ''], ['set', 'border-top-left-radius', '2px 2px', '']],
    [['set', 'background', 'url(a.png) center/cover no-repeat', ''], ['set', 'background-color', 'red', '']],
    [['set', 'background', 'url(a.png) center/cover no-repeat', ''], ['set', 'background', 'url(a.png) center/cover no-repeat', '']],
    [['set', 'padding', '1px', 'important'], ['set', 'padding', '1px', 'important']],
    [['set', 'padding', '1px', ''], ['set', 'padding', '1px', 'important']],
    [['set', 'width', '10px', ''], ['set', 'width', 'banana', '']],
    [['set', 'margin-top', 'banana', ''], ['set', 'color', 'red', '']],
    [['set', 'gap', '1px 2px', ''], ['set', 'gap', '3px', '']],
    [['set', 'overflow', 'auto hidden', ''], ['set', 'overflow-x', 'scroll', '']],
    [['set', 'inset', '1px 2px 3px 4px', ''], ['set', 'top', '5px', '']],
    [['set', '--Custom', '1', ''], ['set', '--Custom', '2', 'important'], ['set', '--custom', '3', '']],
    [['set', 'color', 'red', 'IMPORTANT'], ['set', 'color', 'blue', 'important']],
    [['set', 'margin', '1px 2px 3px', ''], ['set', 'margin', '1px 2px 3px 4px 5px', '']],
    [['set', 'border-width', 'thin medium', ''], ['set', 'border-width', '', '']],
    [['set', 'border-radius', '1px 2px', ''], ['set', 'border-radius', '1px 2px 3px 4px 5px', '']],
    [['set', 'background', 'red', ''], ['set', 'background', 'none', '']],
    [['set', 'border-top-left-radius', '1px 1px', ''], ['set', 'border-top-left-radius', '2px 3px', '']],
    [['set', 'margin-top', '10px', ''], ['set', 'margin-top', '', '']],
    [['set', 'margin', '1px', ''], ['set', 'color', 'red', ''], ['set', 'margin-left', '2px', ''], ['set', 'margin', '3px', '']],
    [['prop', 'marginTop', '4px'], ['prop', 'margin', '1px 2px'], ['prop', 'color', 'red']],
    [['prop', '-webkit-transform', 'scale(2)'], ['prop', 'WebkitTransform', 'scale(3)']],
    [['prop', '--Custom', 'v1'], ['prop', '--custom', 'v2']],
    [['set', 'margin', '1px 2px', ''], ['remove', 'margin'], ['remove', 'color'], ['set', 'margin-top', '5px', '']],
    [['set', 'color', 'red', 'important'], ['remove', 'color'], ['remove', 'color']],
    [['css', 'color: red; margin: 1px 2px'], ['set', 'color', 'blue', ''], ['css', 'padding: 2px; color: green !important']],
    [['css', 'color: red'], ['css', ''], ['set', 'margin', '1px', '']],
    [['set', 'color', 'red', ''], ['remove', 'margin-top'], ['css', 'color: red']],
  ];

  withProvider(v5Binding, () => {
    for (const seq of sequences) {
      let modelEntries = [];
      let modelChanges = 0;
      let boundChanges = 0;
      const bound = createStyleDeclaration(() => { boundChanges += 1; });

      for (const step of seq) {
        let boundRet;
        if (step[0] === 'set') {
          const r = modelSetProperty(modelEntries, step[1], step[2], step[3], v5Adapter);
          modelEntries = r.entries;
          if (r.changed) modelChanges += 1;
          boundRet = bound.setProperty(step[1], step[2], step[3]);
        } else if (step[0] === 'prop') {
          const r = modelSetProperty(modelEntries, step[1], step[2], '', v5Adapter);
          modelEntries = r.entries;
          if (r.changed) modelChanges += 1;
          bound[step[1]] = step[2];
          boundRet = undefined;
        } else if (step[0] === 'remove') {
          const prev = modelEntries;
          const scratch = modelDeclarationFromEntries(prev);
          const ret = scratch.removeProperty(step[1]);
          modelEntries = scratch._entriesArray();
          if (!modelTriplesEqual(prev, modelEntries)) modelChanges += 1;
          boundRet = bound.removeProperty(step[1]);
          assert.equal(boundRet, ret, `removeProperty return mismatch ${JSON.stringify(step)}`);
        } else if (step[0] === 'css') {
          const next = v5Adapter.parseCssText(step[1]);
          if (!modelTriplesEqual(next, modelEntries)) modelChanges += 1;
          modelEntries = next;
          bound.cssText = step[1];
          boundRet = undefined;
        }
        const got = snapshotDeclaration(bound);
        assert.deepEqual(got, snapshotModelEntries(modelEntries), `step mismatch ${JSON.stringify(step)} in ${JSON.stringify(seq)}`);
        assert.equal(boundChanges, modelChanges, `onChange count mismatch after ${JSON.stringify(step)} in ${JSON.stringify(seq)}`);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Bound-path zero JS parser proof
// ---------------------------------------------------------------------------

function makeCountingAdapter(real, counts) {
  return {
    name: INLINE_CORE_ADAPTER_NAME,
    abiVersion: real.abiVersion,
    exports: real.exports,
    memory: real.memory,
    parseCssText(v) { counts.parseCssText += 1; return real.parseCssText(v); },
    expandNewProperty(n, v, p) { counts.expandNewProperty += 1; return real.expandNewProperty(n, v, p); },
    serializeEntries(e) { counts.serializeEntries += 1; return real.serializeEntries(e); },
    validateLonghand(n, v) { counts.validateLonghand += 1; return real.validateLonghand(n, v); },
    isDynamic(v) { counts.isDynamic += 1; return real.isDynamic(v); },
  };
}

test('M571 bound path delegates every CSSOM write to the adapter (counting wrapper)', () => {
  const real = v5Adapter;
  const counts = { parseCssText: 0, expandNewProperty: 0, serializeEntries: 0, validateLonghand: 0, isDynamic: 0 };
  const counting = makeCountingAdapter(real, counts);

  withProvider(counting, () => {
    const decl = createStyleDeclaration();
    decl.cssText = 'margin: 1px 2px; color: red !important; background: url(a.png) center/cover no-repeat';
    assert.equal(counts.parseCssText, 1);
    assert.equal(counts.expandNewProperty, 0);

    decl.setProperty('margin-top', '3px');
    decl.marginLeft = '4px';
    decl.setProperty('--Custom', 'v');
    assert.equal(counts.expandNewProperty, 3);
    assert.equal(counts.parseCssText, 1);
    assert.equal(decl.getPropertyValue('--Custom'), 'v');
    assert.equal(decl.getPropertyValue('margin-top'), '3px');
    assert.equal(counts.serializeEntries, 0);
    assert.equal(decl.cssText.includes('margin-left: 4px'), true);
    assert.equal(counts.serializeEntries, 1);
  });

  // Provider function form resolves on each write too.
  const counts2 = { parseCssText: 0, expandNewProperty: 0, serializeEntries: 0, validateLonghand: 0, isDynamic: 0 };
  const counting2 = makeCountingAdapter(real, counts2);
  withProvider(() => counting2, () => {
    const decl = createStyleDeclaration();
    decl.cssText = 'padding: 1px';
    decl.setProperty('padding', '2px');
    assert.equal(counts2.parseCssText, 1);
    assert.equal(counts2.expandNewProperty, 1);
  });
});

test('M571 bound path consumes adapter entries verbatim (trap adapter proves no JS re-parse/validation)', () => {
  const trapCalls = { serialize: [] };
  const trap = {
    name: INLINE_CORE_ADAPTER_NAME,
    abiVersion: 1,
    parseCssText() { return [['trapProp', 'trapValue', 'important']]; },
    expandNewProperty(n) { return { invalid: false, entries: [[n, 'setValue', '']] }; },
    serializeEntries(entries) { trapCalls.serialize.push(entries); return 'trap-serialized'; },
    validateLonghand() { return true; },
  };
  withProvider(trap, () => {
    const decl = createStyleDeclaration();
    decl.cssText = 'margin: 1px 2px 3px 4px 5px; color: banana';
    assert.deepEqual(decl._entriesArray(), [['trapProp', 'trapValue', 'important']]);
    assert.equal(decl.cssText, 'trap-serialized');
    assert.deepEqual(trapCalls.serialize, [[['trapProp', 'trapValue', 'important']]]);
    assert.equal(decl.getPropertyValue('trapProp'), 'trapValue');

    decl.setProperty('color', 'red');
    assert.deepEqual(decl._entriesArray(), [
      ['trapProp', 'trapValue', 'important'],
      ['color', 'setValue', ''],
    ]);
    assert.equal(decl.cssText, 'trap-serialized');
  });

  // Invalid declarations are dropped by the kernel as a normal CSSOM outcome
  // (no throw); parseStyleTextToEntries and serializeStyleEntries also delegate
  // straight to the bound kernel adapter.
  withProvider(v5Binding, () => {
    const decl = createStyleDeclaration();
    assert.doesNotThrow(() => { decl.cssText = 'margin-top: banana; width: 12px'; });
    assert.deepEqual(decl._entriesArray(), [['width', '12px', '']]);
    assert.equal(decl.getPropertyValue('margin-top'), '');
    assert.doesNotThrow(() => decl.setProperty('margin-top', 'banana'));
    assert.deepEqual(decl._entriesArray(), [['width', '12px', '']]);
    assert.deepEqual(parseStyleTextToEntries('margin-top: banana; width: 12px'), [
      ['width', '12px', ''],
    ]);
    assert.deepEqual(parseStyleTextToEntries('margin-top: banana; width: 12px'), v5Adapter.parseCssText('margin-top: banana; width: 12px'));
    assert.equal(serializeStyleEntries([['marginTop', 'banana', '']]), '');
  });
});

test('M571 CSSOM delegation: bound calls hit kernel wasm exports, unbound calls throw MISSING_EXPORTS', () => {
  const counts = { parseCssText: 0, setProperty: 0, serializeEntries: 0 };
  const wrappedExports = new Proxy({}, {
    get(target, prop, receiver) {
      if (prop === 'air_style_inline_parse_css_text') {
        return (ptr, len) => {
          if (ptr !== 0 || len !== 0) counts.parseCssText += 1;
          return v5Ex.air_style_inline_parse_css_text(ptr, len);
        };
      }
      if (prop === 'air_style_inline_set_property') {
        return (...args) => {
          counts.setProperty += 1;
          return v5Ex.air_style_inline_set_property(...args);
        };
      }
      if (prop === 'air_style_inline_serialize_entries') {
        return () => {
          counts.serializeEntries += 1;
          return v5Ex.air_style_inline_serialize_entries();
        };
      }
      return Reflect.get(v5Ex, prop, receiver);
    },
  });
  const spyBinding = { exports: wrappedExports, memory: v5Ex.memory };

  withProvider(spyBinding, () => {
    const decl = createStyleDeclaration();
    decl.cssText = 'margin: 1px 2px; color: red';
    assert.equal(counts.parseCssText, 1);

    const setBefore = counts.setProperty;
    decl.setProperty('padding', '1px 2px');
    assert.equal(counts.setProperty - setBefore, 1, 'setProperty delegates to one kernel set_property expansion');

    const serBefore = counts.serializeEntries;
    const setBeforeSer = counts.setProperty;
    assert.equal(decl.cssText, v5Adapter.serializeEntries(decl._entriesArray()));
    assert.ok(counts.serializeEntries > serBefore, 'cssText getter calls kernel serialize_entries export');
    assert.ok(counts.setProperty > setBeforeSer, 'serializeEntries stages entries through kernel set_property');

    assert.deepEqual(parseStyleTextToEntries('color: blue'), [['color', 'blue', '']]);
    assert.equal(serializeStyleEntries([['color', 'blue', '']]), 'color: blue');
  });

  // Unbound (provider null): every CSSOM parse/write/serialize entry point fails closed.
  withProvider(null, () => {
    assert.equal(getInlineCoreAdapterProvider(), null);
    const isMissingExports = (err) => err instanceof InlineCoreAdapterError
      && err.code === INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS;
    const decl = createStyleDeclaration();
    assert.throws(() => { decl.cssText = 'color: red'; }, isMissingExports);
    assert.throws(() => decl.setProperty('color', 'red'), isMissingExports);
    assert.throws(() => { decl.color = 'red'; }, isMissingExports);
    assert.throws(() => decl.cssText, isMissingExports);
    assert.throws(() => parseStyleTextToEntries('color: red'), isMissingExports);
    assert.throws(() => serializeStyleEntries([['color', 'red', '']]), isMissingExports);
    assert.deepEqual(decl._entriesArray(), []);
  });

  // style.mjs no longer imports style-grammar or ships JS parser/expander bodies.
  const source = readFileSync(STYLE_SOURCE_PATH, 'utf8');
  assert.equal(source.includes('style-grammar'), false);
  for (const deadBody of ['function parseCssText(', 'function expandShorthandValue(', '_expandForWrite(']) {
    assert.equal(source.includes(deadBody), false, `style.mjs must not contain ${deadBody}`);
  }
});

// ---------------------------------------------------------------------------
// 4. Adapter fail-closed: kernel/ABI failures never fall back to the JS parser
// ---------------------------------------------------------------------------

test('M507 fail-closed: kernel status failures throw typed errors, no JS parser fallback', () => {
  const statusCases = [
    [11, INLINE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS],
    [12, INLINE_CORE_ADAPTER_ERROR.MISALIGNED],
    [3, INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8],
    [4, INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED],
    [7, INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR],
  ];
  for (const [status, code] of statusCases) {
    const wrapped = { ...ex, air_style_inline_parse_css_text: () => status };
    const adapter = createInlineCoreAdapter({ exports: wrapped, memory: wrapped.memory });
    expectAdapterError(() => adapter.parseCssText('color: red'), code, `parse status ${status}`);

    const setWrapped = {
      ...ex,
      air_style_inline_parse_css_text: () => 1,
      air_style_inline_entry_count: () => 0,
      air_style_inline_set_property: () => status,
    };
    const setAdapter = createInlineCoreAdapter({ exports: setWrapped, memory: setWrapped.memory });
    expectAdapterError(() => setAdapter.expandNewProperty('color', 'red', ''), code, `expandNewProperty status ${status}`);

    // Through style.mjs: typed error bubbles, declaration entries stay untouched.
    setInlineCoreAdapterProvider({ exports: wrapped, memory: wrapped.memory });
    const decl = createStyleDeclaration();
    expectAdapterError(() => { decl.cssText = 'color: red'; }, code, `bound cssText status ${status}`);
    assert.deepEqual(decl._entriesArray(), []);
    setInlineCoreAdapterProvider({ exports: setWrapped, memory: setWrapped.memory });
    const decl2 = createStyleDeclaration();
    decl2._entries = [['color', 'blue', '']];
    expectAdapterError(() => decl2.setProperty('color', 'red'), code, `bound setProperty status ${status}`);
    assert.deepEqual(decl2._entriesArray(), [['color', 'blue', '']]);
    setInlineCoreAdapterProvider(null);
  }

  // validate_longhand / is_dynamic typed statuses too.
  const badValidate = { ...ex, air_style_inline_validate_longhand: () => 11 };
  const va = createInlineCoreAdapter({ exports: badValidate, memory: badValidate.memory });
  expectAdapterError(() => va.validateLonghand('color', 'red'), INLINE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS, 'validate OOB');
  const badDynamic = { ...ex, air_style_inline_is_dynamic: () => 12 };
  const da = createInlineCoreAdapter({ exports: badDynamic, memory: badDynamic.memory });
  expectAdapterError(() => da.isDynamic('var(--x)'), INLINE_CORE_ADAPTER_ERROR.MISALIGNED, 'dynamic misaligned');
});

test('M507 fail-closed: staging failure, invalid UTF-8 input, malformed output buffers', () => {
  // air_style_input_ensure returns 0.
  const noStage = { ...ex, air_style_input_ensure: () => 0 };
  const na = createInlineCoreAdapter({ exports: noStage, memory: noStage.memory });
  expectAdapterError(() => na.parseCssText('color: red'), INLINE_CORE_ADAPTER_ERROR.STAGING_FAILED, 'staging 0');

  // Lone UTF-16 surrogates are rejected before staging (kernel status 3 parity).
  const adapter = createInlineCoreAdapter(binding);
  expectAdapterError(() => adapter.parseCssText('\ud800'), INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8, 'lone high surrogate');
  expectAdapterError(() => adapter.parseCssText('red\udc00'), INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8, 'lone low surrogate');
  expectAdapterError(
    () => adapter.expandNewProperty('color', 'red\ud800', ''),
    INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8,
    'expandNewProperty lone surrogate',
  );
  expectAdapterError(
    () => adapter.validateLonghand('color', '\ud800'),
    INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8,
    'validate lone surrogate',
  );
  expectAdapterError(
    () => adapter.expandNewProperty(null, 'red', ''),
    INLINE_CORE_ADAPTER_ERROR.INVALID_INPUT,
    'expandNewProperty non-string name',
  );

  // Through style.mjs: surrogate input throws typed INVALID_UTF8, no JS fallback.
  setInlineCoreAdapterProvider(binding);
  const decl = createStyleDeclaration();
  expectAdapterError(() => { decl.cssText = 'color: red\ud800'; }, INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8, 'bound lone surrogate');
  assert.deepEqual(decl._entriesArray(), []);
  expectAdapterError(() => decl.setProperty('color', 'red\ud800'), INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8, 'bound setProperty surrogate');
  setInlineCoreAdapterProvider(null);

  // Malformed output buffers: entry pointer null with count 1.
  const nullPtr = {
    ...ex,
    air_style_inline_entry_count: () => 1,
    air_style_inline_entry_stride_u32: () => 8,
    air_style_inline_entry_ptr: () => 0,
    air_style_inline_text_pool_ptr: () => 4,
    air_style_inline_text_pool_len: () => 4,
  };
  const np = createInlineCoreAdapter({ exports: nullPtr, memory: nullPtr.memory });
  expectAdapterError(() => np.parseCssText('color: red'), INLINE_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT, 'null entry ptr');

  // Wrong stride with count 1.
  const badStride = {
    ...ex,
    air_style_inline_entry_count: () => 1,
    air_style_inline_entry_stride_u32: () => 4,
    air_style_inline_entry_ptr: () => 4,
    air_style_inline_text_pool_ptr: () => 4,
    air_style_inline_text_pool_len: () => 4,
  };
  const bs = createInlineCoreAdapter({ exports: badStride, memory: badStride.memory });
  expectAdapterError(() => bs.parseCssText('color: red'), INLINE_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT, 'bad stride');

  // Provider bound to an invalid binding: style.mjs fails closed, no fallback.
  setInlineCoreAdapterProvider({});
  const broken = createStyleDeclaration();
  expectAdapterError(
    () => { broken.cssText = 'color: red'; },
    INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'invalid provider binding',
  );
  assert.deepEqual(broken._entriesArray(), []);
  expectAdapterError(
    () => broken.setProperty('color', 'red'),
    INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'invalid provider binding setProperty',
  );
  setInlineCoreAdapterProvider(null);
});

// ---------------------------------------------------------------------------
// 5. Unbound brand identity + hit-test compatibility
// ---------------------------------------------------------------------------

test('M571 unbound fail-closed + brand identity and named exports unchanged', () => {
  withProvider(null, () => {
    assert.equal(getInlineCoreAdapterProvider(), null);
    assert.equal(resolveInlineCoreAdapter(), null);

    const decl = createStyleDeclaration();
    assert.ok(decl instanceof VStyleDeclaration);
    assert.equal(Object.getPrototypeOf(decl), VStyleDeclaration.prototype);
    assert.equal(new VStyleDeclaration() instanceof VStyleDeclaration, true);

    const isMissingExports = (err) => err instanceof InlineCoreAdapterError
      && err.code === INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS;
    assert.throws(() => { decl.cssText = 'color: red; margin: 1px 2px'; }, isMissingExports);
    assert.throws(() => decl.setProperty('color', 'red'), isMissingExports);
    assert.throws(() => decl.cssText, isMissingExports);
    assert.throws(() => parseStyleTextToEntries('color: red'), isMissingExports);
    assert.throws(() => serializeStyleEntries([]), isMissingExports);

    // Local pure reads/deletes still work unbound on pre-seeded entries.
    const seeded = modelDeclarationFromEntries([
      ['color', 'red', ''],
      ['marginTop', '1px', ''],
      ['marginRight', '2px', ''],
      ['marginBottom', '1px', ''],
      ['marginLeft', '2px', ''],
    ]);
    assert.equal(seeded.getPropertyValue('margin'), '1px 2px');
    assert.equal(seeded.length, 5);
    assert.equal(seeded.item(0), 'color');
    assert.equal('margin' in seeded, true);
    assert.equal('width' in seeded, false);
    assert.throws(() => seeded.cssText, isMissingExports);
  });

  // Bound to dist: full kernel-backed CSSOM round-trip works.
  withProvider(v5Binding, () => {
    const decl = createStyleDeclaration();
    decl.cssText = 'color: red; margin: 1px 2px';
    assert.equal(decl.cssText, 'color: red; margin-top: 1px; margin-right: 2px; margin-bottom: 1px; margin-left: 2px');
    assert.equal(decl.getPropertyValue('margin'), '1px 2px');
    assert.equal(decl.length, 5);
    assert.equal(decl.item(0), 'color');
  });

  // style.mjs keeps its exact public export surface (adapter/provider exports
  // live in inline-core-adapter.mjs only).
  const styleExports = Object.keys(styleModule).sort();
  assert.deepEqual(styleExports, [
    'VStyleDeclaration',
    'createStyleDeclaration',
    'parseStyleTextToEntries',
    'serializeStyleEntries',
  ]);
});

test('M507 hit-test compatibility: style-record reads and kernel hit testing stay unchanged unbound and bound', () => {
  const read = (provider, css, prop, value) => {
    return withProvider(provider, () => {
      const doc = createVirtualDocument();
      const el = doc.createElement('div');
      doc.body.appendChild(el);
      if (css !== null) el.style.cssText = css;
      if (prop !== null) el.style[prop] = value;
      assert.ok(el.style instanceof VStyleDeclaration);
      return withProvider(null, () => readHitStyleExclusion(el.style));
    });
  };

  const css = 'display: none; visibility: hidden; overflow: hidden';
  const boundInfo = read(v5Binding, css, null, null);
  assert.equal(boundInfo.displayNone, true);
  assert.equal(boundInfo.visibilityHidden, true);

  // Unbound declarations fail closed on CSS writes; style-record reads still work on pre-seeded entries.
  withProvider(null, () => {
    const doc = createVirtualDocument();
    const el = doc.createElement('div');
    assert.throws(
      () => { el.style.cssText = css; },
      (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    );
    el.style._entries = v5Adapter.parseCssText(css);
    const info = readHitStyleExclusion(el.style);
    assert.equal(info.displayNone, true);
    assert.equal(info.visibilityHidden, true);
  });

  // Property assignment path through the bound adapter feeds hit-style exclusion reads.
  const assigned = read(v5Binding, null, 'display', 'none');
  assert.equal(assigned.displayNone, true);

  // Basic kernel hit test run still resolves targets (overlapping boxes: front wins).
  withProvider(v5Binding, () => {
    const doc = createVirtualDocument();
    doc.body.innerHTML = '<div id="back"></div><div id="front"></div>';
    const back = doc.getElementById('back');
    const front = doc.getElementById('front');
    back.style.cssText = 'display: block';
    front.style.setProperty('display', 'block');
    const layout = new Map([[back, { x: 0, y: 0, width: 100, height: 100 }], [front, { x: 50, y: 50, width: 100, height: 100 }]]);
    const adapter = createHitCoreAdapter({ core: { exports: ex, memory: ex.memory } });
    try {
      const hit = adapter.hitTestDocument({ doc, x: 60, y: 60, getLayoutOf: (n) => layout.get(n) || null });
      assert.ok(hit);
      assert.equal(hit.target, front);
      assert.equal(hit.path[0], doc.documentElement);
      assert.equal(hit.path[hit.path.length - 1], front);
      assert.deepEqual(hit.path.slice(1, -1), [doc.body]);
    } finally {
      adapter.dispose();
    }
  });

  // CSS overflow clipping stays intact through the production packer + kernel:
  // the hidden parent's computed overflow words clip a child placed outside the box.
  withProvider(v5Binding, () => {
    const doc = createVirtualDocument();
    doc.body.innerHTML = '<div id="clip"><div id="inner"></div></div>';
    const clip = doc.getElementById('clip');
    const inner = doc.getElementById('inner');
    clip.style.cssText = 'overflow: hidden';
    inner.style.cssText = 'display: block';
    const layout = new Map([
      [clip, { x: 0, y: 0, width: 100, height: 50 }],
      [inner, { x: 0, y: 200, width: 80, height: 40 }],
    ]);
    const adapter = createHitCoreAdapter({ core: { exports: ex, memory: ex.memory } });
    try {
      const miss = adapter.hitTestDocument({ doc, x: 10, y: 210, getLayoutOf: (n) => layout.get(n) || null });
      assert.equal(miss, null, 'overflow:hidden parent clips the child positioned outside its box');
      const inside = adapter.hitTestDocument({ doc, x: 10, y: 20, getLayoutOf: (n) => layout.get(n) || null });
      assert.ok(inside);
      assert.equal(inside.target, clip, 'point inside the clipped parent box still hits the parent');
    } finally {
      adapter.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Review round 1 P1 regressions: lossless stored state
// ---------------------------------------------------------------------------

test('M571 r1: radius longhands stay verbatim (no re-normalization of stored entries on later writes)', () => {
  const radiusProps = [
    'border-top-left-radius',
    'border-top-right-radius',
    'border-bottom-right-radius',
    'border-bottom-left-radius',
  ];
  const radiusValues = ['1px 1px', '50% 50%', '0px 0px', '1px  2px', '10px 20px'];
  const prioVariants = ['', ' !important'];
  withProvider(v5Binding, () => {
    for (const prop of radiusProps) {
      for (const val of radiusValues) {
        for (const prio of prioVariants) {
          const css = `${prop}: ${val}${prio}; color: red`;
          const initial = v5Adapter.parseCssText(css);
          let modelEntries = modelSetProperty(initial, 'color', 'blue', '', v5Adapter).entries;
          modelEntries = modelSetProperty(modelEntries, 'padding', '2px', '', v5Adapter).entries;
          const wantCssText = v5Adapter.serializeEntries(modelEntries);

          // Direct declaration path: cssText then unrelated writes.
          const bound = createStyleDeclaration();
          bound.cssText = css;
          bound.setProperty('color', 'blue');
          bound.setProperty('padding', '2px');
          assert.deepEqual(snapshotDeclaration(bound), snapshotModelEntries(modelEntries), `radius verbatim mismatch for ${JSON.stringify(css)}`);
          assert.equal(bound.cssText, wantCssText);

          // VirtualDocument path: cssText then Proxy-set and setProperty.
          const docB = createVirtualDocument();
          const elB = docB.createElement('div');
          docB.body.appendChild(elB);
          elB.style.cssText = css;
          elB.style.color = 'blue';
          elB.style.setProperty('padding', '2px');
          assert.deepEqual(
            { cssText: elB.style.cssText, attr: elB.getAttribute('style'), entries: elB.style._entriesArray() },
            { cssText: wantCssText, attr: wantCssText, entries: modelEntries },
            `radius VirtualDocument mismatch for ${JSON.stringify(css)}`,
          );

          const camel = toCamelStyleProp(prop);
          const stored = bound._entriesArray().find((e) => e[0] === camel);
          assert.equal(stored[1], val, `stored longhand stays verbatim ${val}`);
        }
      }
    }

    // Direct setProperty on a radius longhand: '1px 1px' normalizes to '1px' on
    // the NEW value (kernel expandNewProperty semantics), and a later unrelated
    // write must not alter it again.
    const modelOne = modelSetProperty([], 'border-top-left-radius', '1px 1px', '', v5Adapter).entries;
    const modelOneAfter = modelSetProperty(modelOne, 'color', 'blue', '', v5Adapter).entries;
    const bound2 = createStyleDeclaration();
    bound2.setProperty('border-top-left-radius', '1px 1px');
    bound2.setProperty('color', 'blue');
    assert.deepEqual(bound2._entriesArray(), modelOneAfter);
    assert.deepEqual(bound2._entriesArray()[0], ['borderTopLeftRadius', '1px', '']);
    assert.equal(bound2.cssText, v5Adapter.serializeEntries(modelOneAfter));

    // cssText-stored multi-token radius value stays verbatim ('1px 1px' not
    // collapsed to '1px') in stored entries and local shorthand reads, while
    // cssText serialization canonicalizes via the kernel serializer.
    const kept = createStyleDeclaration();
    kept.cssText = 'border-top-left-radius: 1px 1px; color: red';
    assert.deepEqual(kept._entriesArray(), [
      ['borderTopLeftRadius', '1px 1px', ''],
      ['color', 'red', ''],
    ]);
    kept.setProperty('color', 'blue');
    kept.setProperty('padding', '2px');
    assert.deepEqual(kept._entriesArray(), [
      ['borderTopLeftRadius', '1px 1px', ''],
      ['color', 'blue', ''],
      ['paddingTop', '2px', ''],
      ['paddingRight', '2px', ''],
      ['paddingBottom', '2px', ''],
      ['paddingLeft', '2px', ''],
    ]);
    assert.equal(kept.getPropertyValue('border-top-left-radius'), '1px 1px');
  });
});

test('M571 r1: dynamic pass-through entries survive >= 5 unrelated writes with 0 throws and kernel model parity', () => {
  const dynamicCases = [
    'margin: var(--x) red',
    'border-style: calc(1px + 2px) 1px 2px',
    'border-color: calc(1px + 2px) 1px 2px',
    'border-top-left-radius: var(--a) var(--b) var(--c)',
    'padding: env(safe-area-inset-top) 1px',
    'gap: var(--a) var(--b)',
    'border-width: clamp(1px, 2px, 3px) 4px 5px 6px',
    'margin-top: var(--a) var(--b) var(--c)',
    'border-radius: var(--a) var(--b) / var(--c) var(--d)',
    'background-color: var(--bg, red)',
  ];
  const laterWrites = [
    ['set', 'color', 'blue'],
    ['set', 'background-color', '#fff'],
    ['set', 'padding', '3px 4px'],
    ['set', 'opacity', '0.5'],
    ['set', 'margin-top', '7px'],
    ['prop', 'display', 'block'],
    ['set', 'gap', '1px 2px'],
    ['set', 'border-top-left-radius', '1px 1px'],
  ];
  withProvider(v5Binding, () => {
    for (const css of dynamicCases) {
      let modelEntries = v5Adapter.parseCssText(css);
      let modelChanges = 1;
      let boundChanges = 0;
      const bound = createStyleDeclaration(() => { boundChanges += 1; });
      assert.doesNotThrow(() => { bound.cssText = css; }, `bound cssText threw for ${JSON.stringify(css)}`);
      assert.deepEqual(snapshotDeclaration(bound), snapshotModelEntries(modelEntries), `initial parity for ${JSON.stringify(css)}`);

      for (const [kind, name, value] of laterWrites) {
        let stepErr = null;
        try {
          if (kind === 'set') {
            const r = modelSetProperty(modelEntries, name, value, '', v5Adapter);
            modelEntries = r.entries;
            if (r.changed) modelChanges += 1;
            bound.setProperty(name, value);
          } else {
            const r = modelSetProperty(modelEntries, name, value, '', v5Adapter);
            modelEntries = r.entries;
            if (r.changed) modelChanges += 1;
            bound[name] = value;
          }
        } catch (err) {
          stepErr = err;
        }
        assert.equal(stepErr, null, `bound write ${name}=${value} threw after ${JSON.stringify(css)}: ${stepErr && stepErr.message}`);
        assert.deepEqual(snapshotDeclaration(bound), snapshotModelEntries(modelEntries), `step parity for ${JSON.stringify(css)} after ${name}=${value}`);
      }
      assert.equal(boundChanges, modelChanges, `onChange count parity for ${JSON.stringify(css)}`);
    }

    // Also via VirtualDocument: cssText with dynamic pass-through, then writes.
    const css = 'margin: var(--x) red; border-top-left-radius: var(--a) var(--b) var(--c)';
    let modelEntries = v5Adapter.parseCssText(css);
    modelEntries = modelSetProperty(modelEntries, 'color', 'blue', '', v5Adapter).entries;
    modelEntries = modelSetProperty(modelEntries, 'padding', '2px', '', v5Adapter).entries;

    const docB = createVirtualDocument();
    const elB = docB.createElement('div');
    docB.body.appendChild(elB);
    elB.style.cssText = css;
    elB.style.color = 'blue';
    elB.style.setProperty('padding', '2px');
    assert.deepEqual(
      { cssText: elB.style.cssText, entries: elB.style._entriesArray() },
      { cssText: v5Adapter.serializeEntries(modelEntries), entries: modelEntries },
    );
  });
});

test('M507 r1: bound setProperty issues at most 1 kernel set_property call regardless of entry count', () => {
  let kernelSetCalls = 0;
  let kernelParseCalls = 0;
  const wrappedExports = {};
  for (const key of Object.keys(ex)) {
    const value = ex[key];
    if (typeof value === 'function') {
      wrappedExports[key] = (...args) => {
        if (key === 'air_style_inline_set_property') kernelSetCalls += 1;
        else if (key === 'air_style_inline_parse_css_text') kernelParseCalls += 1;
        return value.apply(ex, args);
      };
    } else {
      wrappedExports[key] = value;
    }
  }
  const wrappedBinding = { exports: wrappedExports, memory: ex.memory };
  withProvider(wrappedBinding, () => {
    const decl = createStyleDeclaration();
    const parts = [];
    for (let i = 0; i < 50; i += 1) parts.push(`--p${i}: ${i}`);
    decl.cssText = parts.join('; ');
    assert.equal(decl.length, 50);
    assert.equal(kernelParseCalls, 1);
    kernelSetCalls = 0;
    decl.setProperty('color', 'red');
    assert.equal(kernelSetCalls, 1, 'one kernel set_property call per bound setProperty, not one per stored entry');
    assert.equal(decl.length, 51);
    kernelSetCalls = 0;
    decl.setProperty('margin', '1px 2px');
    assert.equal(kernelSetCalls, 1, 'shorthand setProperty still one kernel call');
    assert.equal(decl.length, 55);
    // Same-value write still exactly one kernel call (kernel reports no-change).
    kernelSetCalls = 0;
    decl.setProperty('color', 'red');
    assert.equal(kernelSetCalls, 1);
    assert.equal(decl.length, 55);
    // Clear path needs zero kernel set_property calls.
    kernelSetCalls = 0;
    decl.setProperty('margin', '');
    assert.equal(kernelSetCalls, 0, 'clearing a shorthand uses pure JS filter, zero kernel set_property calls');
    assert.equal(decl.length, 51);
  });
});
