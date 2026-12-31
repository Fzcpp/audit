/**
 * M507 PARSE-1c JS inline core adapter + style.mjs wiring tests.
 *
 * Self-contained Node suite (no cargo): instantiates the committed
 * `crates/audit-style-kernel/dist-inline-parse/audit_style_kernel.wasm`
 * via WebAssembly.instantiate and exercises:
 *   1. ABI / version / export-surface validation and fail-closed typed
 *      errors for missing / partial / non-callable / wrong-ABI / invalid
 *      memory bindings;
 *   2. >= 100-case rich CSS corpus differential parity between the
 *      adapter-wired `createStyleDeclaration()` (provider bound) and the
 *      unbound JS oracle declaration (fresh instances), plus setProperty
 *      sequences, same-value no-change, removeProperty and cssText
 *      round-trip;
 *   3. bound-path zero-JS-parser proof: counting wrapper adapter proves
 *      style.mjs delegates every write to the adapter; a trap adapter
 *      proves entries are consumed verbatim without JS re-parsing; a
 *      source-order check pins the bound early-return ahead of the JS
 *      parser bodies;
 *   4. adapter fail-closed on simulated kernel OOB / misaligned / bad UTF-8
 *      / limit / malformed output / staging failure never falls back to the
 *      JS parser (entries stay untouched, typed InlineCoreAdapterError);
 *   5. unbound VStyleDeclaration brand identity (`instanceof`, prototype)
 *      and hit-test `readStyleInfo` compatibility unchanged.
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
import { readStyleInfo, hitTestDocument } from '../../src/air-input/hit-test.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-style-kernel/dist-inline-parse/audit_style_kernel.wasm', import.meta.url),
);
const STYLE_SOURCE_PATH = fileURLToPath(new URL('../../src/air-vnode/style.mjs', import.meta.url));

const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
const wasmModule = new WebAssembly.Module(wasmBytes);
const instance = new WebAssembly.Instance(wasmModule, {});
const ex = instance.exports;
const binding = { exports: ex, memory: ex.memory };

afterEach(() => {
  setInlineCoreAdapterProvider(null);
});

function expectAdapterError(fn, code, label) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof InlineCoreAdapterError, `${label}: expected InlineCoreAdapterError, got ${err && err.name}`);
    assert.equal(err.code, code, `${label}: error code ${err.code} != ${code}`);
    return true;
  });
}

function withProvider(provider, fn) {
  setInlineCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setInlineCoreAdapterProvider(null);
  }
}

// ---------------------------------------------------------------------------
// 1. ABI / version / exports validation
// ---------------------------------------------------------------------------

test('M507 adapter: committed inline-parse wasm binds, ABI version 1, required exports callable', () => {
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
// 2. Differential corpus: bound kernel path vs unbound JS oracle
// ---------------------------------------------------------------------------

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

test(`M507 parity: >= 100 rich CSS corpus cases match the unbound JS oracle (${CORPUS.length} cases)`, () => {
  assert.ok(CORPUS.length >= 100, `corpus must have >= 100 cases, got ${CORPUS.length}`);
  let nonEmpty = 0;
  for (const css of CORPUS) {
    setInlineCoreAdapterProvider(null);
    const oracle = createStyleDeclaration();
    oracle.cssText = css;
    const want = snapshotDeclaration(oracle);

    setInlineCoreAdapterProvider(binding);
    const bound = createStyleDeclaration();
    bound.cssText = css;
    const got = snapshotDeclaration(bound);
    setInlineCoreAdapterProvider(null);

    assert.deepEqual(got, want, `bound vs oracle mismatch for ${JSON.stringify(css)}`);
    if (got.entries.length > 0) nonEmpty += 1;

    // cssText round-trip: re-parsing the serialized form is idempotent on both paths.
    setInlineCoreAdapterProvider(null);
    const oracle2 = createStyleDeclaration();
    oracle2.cssText = want.cssText;
    setInlineCoreAdapterProvider(binding);
    const bound2 = createStyleDeclaration();
    bound2.cssText = want.cssText;
    setInlineCoreAdapterProvider(null);
    assert.equal(bound2.cssText, oracle2.cssText, `round-trip cssText mismatch for ${JSON.stringify(css)}`);
    assert.deepEqual(bound2._entriesArray(), oracle2._entriesArray(), `round-trip entries mismatch for ${JSON.stringify(css)}`);
  }
  assert.ok(nonEmpty >= 100, `expected >= 100 productive corpus cases, got ${nonEmpty}`);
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

  for (const seq of sequences) {
    setInlineCoreAdapterProvider(null);
    let oracleChanges = 0;
    const oracle = createStyleDeclaration(() => { oracleChanges += 1; });
    setInlineCoreAdapterProvider(binding);
    let boundChanges = 0;
    const bound = createStyleDeclaration(() => { boundChanges += 1; });
    setInlineCoreAdapterProvider(null);

    for (const step of seq) {
      let oracleRet;
      let boundRet;
      setInlineCoreAdapterProvider(null);
      if (step[0] === 'set') oracleRet = oracle.setProperty(step[1], step[2], step[3]);
      else if (step[0] === 'prop') { oracle[step[1]] = step[2]; oracleRet = undefined; }
      else if (step[0] === 'remove') oracleRet = oracle.removeProperty(step[1]);
      else if (step[0] === 'css') { oracle.cssText = step[1]; oracleRet = undefined; }
      const want = snapshotDeclaration(oracle);

      setInlineCoreAdapterProvider(binding);
      if (step[0] === 'set') boundRet = bound.setProperty(step[1], step[2], step[3]);
      else if (step[0] === 'prop') { bound[step[1]] = step[2]; boundRet = undefined; }
      else if (step[0] === 'remove') boundRet = bound.removeProperty(step[1]);
      else if (step[0] === 'css') { bound.cssText = step[1]; boundRet = undefined; }
      const got = snapshotDeclaration(bound);
      setInlineCoreAdapterProvider(null);

      assert.deepEqual(got, want, `step mismatch ${JSON.stringify(step)} in ${JSON.stringify(seq)}`);
      assert.equal(boundRet, oracleRet, `return mismatch ${JSON.stringify(step)} in ${JSON.stringify(seq)}`);
      assert.equal(boundChanges, oracleChanges, `onChange count mismatch after ${JSON.stringify(step)} in ${JSON.stringify(seq)}`);
    }
  }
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
    validateLonghand(n, v) { counts.validateLonghand += 1; return real.validateLonghand(n, v); },
    isDynamic(v) { counts.isDynamic += 1; return real.isDynamic(v); },
  };
}

test('M507 bound path delegates every CSSOM write to the adapter (counting wrapper)', () => {
  const real = createInlineCoreAdapter(binding);
  const counts = { parseCssText: 0, expandNewProperty: 0, validateLonghand: 0, isDynamic: 0 };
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
    assert.equal(decl.cssText.includes('margin-left: 4px'), true);
  });

  // Provider function form resolves on each write too.
  const counts2 = { parseCssText: 0, expandNewProperty: 0, validateLonghand: 0, isDynamic: 0 };
  const counting2 = makeCountingAdapter(real, counts2);
  withProvider(() => counting2, () => {
    const decl = createStyleDeclaration();
    decl.cssText = 'padding: 1px';
    decl.setProperty('padding', '2px');
    assert.equal(counts2.parseCssText, 1);
    assert.equal(counts2.expandNewProperty, 1);
  });
});

test('M507 bound path consumes adapter entries verbatim (trap adapter proves no JS re-parse/validation)', () => {
  const trap = {
    name: INLINE_CORE_ADAPTER_NAME,
    abiVersion: 1,
    parseCssText() { return [['trapProp', 'trapValue', 'important']]; },
    expandNewProperty(n) { return { invalid: false, entries: [[n, 'setValue', '']] }; },
    validateLonghand() { return true; },
  };
  withProvider(trap, () => {
    const decl = createStyleDeclaration();
    decl.cssText = 'margin: 1px 2px 3px 4px 5px; color: banana';
    assert.deepEqual(decl._entriesArray(), [['trapProp', 'trapValue', 'important']]);
    assert.equal(decl.cssText, 'trap-prop: trapValue !important');
    assert.equal(decl.getPropertyValue('trapProp'), 'trapValue');

    decl.setProperty('color', 'red');
    assert.deepEqual(decl._entriesArray(), [
      ['trapProp', 'trapValue', 'important'],
      ['color', 'setValue', ''],
    ]);
    assert.equal(decl.cssText, 'trap-prop: trapValue !important; color: setValue');
  });

  // Invalid declarations are dropped by the kernel as a normal CSSOM outcome
  // (no throw), while the raw JS helper parseStyleTextToEntries is unchanged.
  withProvider(binding, () => {
    const decl = createStyleDeclaration();
    assert.doesNotThrow(() => { decl.cssText = 'margin-top: banana; width: 12px'; });
    assert.deepEqual(decl._entriesArray(), [['width', '12px', '']]);
    assert.equal(decl.getPropertyValue('margin-top'), '');
    assert.doesNotThrow(() => decl.setProperty('margin-top', 'banana'));
    assert.deepEqual(decl._entriesArray(), [['width', '12px', '']]);
  });
  assert.deepEqual(parseStyleTextToEntries('margin-top: banana; width: 12px'), [
    ['marginTop', 'banana', ''],
    ['width', '12px', ''],
  ]);
  assert.equal(serializeStyleEntries([['marginTop', 'banana', '']]), 'margin-top: banana');
});

test('M507 bound-path source order: bound branch returns before the JS parser bodies', () => {
  const source = readFileSync(STYLE_SOURCE_PATH, 'utf8');
  const applyStart = source.indexOf('_applyCssText(value) {');
  const setStart = source.indexOf('_setProp(camelName, value, priority) {');
  assert.ok(applyStart > 0, '_applyCssText must exist');
  assert.ok(setStart > 0, '_setProp must exist');

  const applyBody = source.slice(applyStart, source.indexOf('_setProp(camelName, value, priority) {'));
  const resolveIdx = applyBody.indexOf('resolveInlineCoreAdapter()');
  const adapterIdx = applyBody.indexOf('adapter.parseCssText(');
  const jsParseIdx = applyBody.indexOf('const parsed = parseCssText(value);');
  assert.ok(resolveIdx >= 0 && adapterIdx > resolveIdx, '_applyCssText must resolve adapter then call adapter.parseCssText');
  assert.ok(jsParseIdx > adapterIdx, '_applyCssText JS parseCssText call must come after the bound branch');
  const between = applyBody.slice(adapterIdx, jsParseIdx);
  assert.ok(between.includes('return;'), '_applyCssText bound branch must return before the JS parser');

  const setEnd = source.indexOf('_entriesArray() {');
  const setBody = source.slice(setStart, setEnd);
  const setResolveIdx = setBody.indexOf('resolveInlineCoreAdapter()');
  const adapterSetIdx = setBody.indexOf('adapter.expandNewProperty(');
  const jsExpandIdx = setBody.indexOf('this._expandForWrite(camelName, value, prio)');
  assert.ok(setResolveIdx >= 0 && adapterSetIdx > setResolveIdx, '_setProp must resolve adapter then call adapter.expandNewProperty');
  assert.ok(jsExpandIdx > adapterSetIdx, '_setProp JS expander must come after the bound branch');
  assert.ok(setBody.slice(adapterSetIdx, jsExpandIdx).includes('return;'), '_setProp bound branch must return before the JS body');

  // The pure JS oracle helpers stay present for unbound usage and parity tests.
  for (const helper of ['function parseCssText(', 'function expandShorthandValue(', 'function expandBackgroundValue(']) {
    assert.ok(source.includes(helper), `style.mjs must keep ${helper} for the unbound JS path`);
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

test('M507 unbound: VStyleDeclaration brand identity and named exports unchanged', () => {
  assert.equal(getInlineCoreAdapterProvider(), null);
  assert.equal(resolveInlineCoreAdapter(), null);

  const decl = createStyleDeclaration();
  assert.ok(decl instanceof VStyleDeclaration);
  assert.equal(Object.getPrototypeOf(decl), VStyleDeclaration.prototype);
  assert.equal(new VStyleDeclaration() instanceof VStyleDeclaration, true);

  decl.cssText = 'color: red; margin: 1px 2px';
  assert.equal(decl.cssText, 'color: red; margin-top: 1px; margin-right: 2px; margin-bottom: 1px; margin-left: 2px');
  assert.equal(decl.getPropertyValue('margin'), '1px 2px');
  assert.equal(decl.length, 5);
  assert.equal(decl.item(0), 'color');
  assert.equal('margin' in decl, true);
  assert.equal('width' in decl, false);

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

test('M507 hit-test compatibility: readStyleInfo / hitTestDocument unchanged unbound and bound', () => {
  const read = (provider, css, prop, value) => {
    setInlineCoreAdapterProvider(provider);
    try {
      const doc = createVirtualDocument();
      const el = doc.createElement('div');
      doc.body.appendChild(el);
      if (css !== null) el.style.cssText = css;
      if (prop !== null) el.style[prop] = value;
      assert.ok(el.style instanceof VStyleDeclaration);
      return readStyleInfo(el.style);
    } finally {
      setInlineCoreAdapterProvider(null);
    }
  };

  const css = 'display: none; visibility: hidden; overflow: hidden';
  const unboundInfo = read(null, css, null, null);
  const boundInfo = read(binding, css, null, null);
  for (const info of [unboundInfo, boundInfo]) {
    assert.equal(info.displayNone, true);
    assert.equal(info.visibilityHidden, true);
    assert.equal(info.overflowClipX, true);
    assert.equal(info.overflowClipY, true);
  }
  assert.equal(boundInfo.displayNone, unboundInfo.displayNone);
  assert.equal(boundInfo.visibilityHidden, unboundInfo.visibilityHidden);

  // Property assignment path through the bound adapter feeds hit-test reads.
  const assigned = read(binding, null, 'display', 'none');
  assert.equal(assigned.displayNone, true);

  // Basic hitTestDocument run still resolves targets.
  setInlineCoreAdapterProvider(binding);
  try {
    const doc = createVirtualDocument();
    doc.body.innerHTML = '<div id="back"></div><div id="front"></div>';
    const back = doc.getElementById('back');
    const front = doc.getElementById('front');
    back.style.cssText = 'display: block';
    front.style.setProperty('display', 'block');
    const layout = new Map([[back, { x: 0, y: 0, width: 100, height: 100 }], [front, { x: 50, y: 50, width: 100, height: 100 }]]);
    const hit = hitTestDocument({ doc, x: 60, y: 60, getLayoutOf: (n) => layout.get(n) || null });
    assert.ok(hit);
    assert.equal(hit.target, front);
  } finally {
    setInlineCoreAdapterProvider(null);
  }
});

// ---------------------------------------------------------------------------
// 6. Review round 1 P1 regressions: lossless stored state
// ---------------------------------------------------------------------------

test('M507 r1: radius longhands stay verbatim (no re-normalization of stored entries on later writes)', () => {
  const radiusProps = [
    'border-top-left-radius',
    'border-top-right-radius',
    'border-bottom-right-radius',
    'border-bottom-left-radius',
  ];
  const radiusValues = ['1px 1px', '50% 50%', '0px 0px', '1px  2px', '10px 20px'];
  const prioVariants = ['', ' !important'];
  for (const prop of radiusProps) {
    for (const val of radiusValues) {
      for (const prio of prioVariants) {
        const css = `${prop}: ${val}${prio}; color: red`;

        // Direct declaration path: cssText then unrelated writes.
        setInlineCoreAdapterProvider(null);
        const oracle = createStyleDeclaration();
        oracle.cssText = css;
        oracle.setProperty('color', 'blue');
        oracle.setProperty('padding', '2px');
        const want = snapshotDeclaration(oracle);

        setInlineCoreAdapterProvider(binding);
        const bound = createStyleDeclaration();
        bound.cssText = css;
        bound.setProperty('color', 'blue');
        bound.setProperty('padding', '2px');
        const got = snapshotDeclaration(bound);
        setInlineCoreAdapterProvider(null);
        assert.deepEqual(got, want, `radius verbatim mismatch for ${JSON.stringify(css)}`);

        // VirtualDocument path: cssText then Proxy-set and setProperty.
        const docO = createVirtualDocument();
        const elO = docO.createElement('div');
        docO.body.appendChild(elO);
        elO.style.cssText = css;
        elO.style.color = 'blue';
        elO.style.setProperty('padding', '2px');
        const wantDoc = { cssText: elO.style.cssText, attr: elO.getAttribute('style'), entries: elO.style._entriesArray() };

        setInlineCoreAdapterProvider(binding);
        const docB = createVirtualDocument();
        const elB = docB.createElement('div');
        docB.body.appendChild(elB);
        elB.style.cssText = css;
        elB.style.color = 'blue';
        elB.style.setProperty('padding', '2px');
        const gotDoc = { cssText: elB.style.cssText, attr: elB.getAttribute('style'), entries: elB.style._entriesArray() };
        setInlineCoreAdapterProvider(null);
        assert.deepEqual(gotDoc, wantDoc, `radius VirtualDocument mismatch for ${JSON.stringify(css)}`);
      }
    }
  }

  // Direct setProperty on a radius longhand: stored '1px 1px' normalizes to
  // '1px' on the NEW value (kernel semantics), and a later unrelated write
  // must not alter it again.
  setInlineCoreAdapterProvider(null);
  const oracle2 = createStyleDeclaration();
  oracle2.setProperty('border-top-left-radius', '1px 1px');
  oracle2.setProperty('color', 'blue');
  setInlineCoreAdapterProvider(binding);
  const bound2 = createStyleDeclaration();
  bound2.setProperty('border-top-left-radius', '1px 1px');
  bound2.setProperty('color', 'blue');
  setInlineCoreAdapterProvider(null);
  assert.deepEqual(bound2._entriesArray(), oracle2._entriesArray());
  assert.equal(bound2.cssText, oracle2.cssText);

  // cssText-stored multi-token radius value stays verbatim ('1px 1px' not
  // collapsed to '1px'): the kernel parse output preserves it and later
  // writes never re-run the value through set_property.
  setInlineCoreAdapterProvider(binding);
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
  setInlineCoreAdapterProvider(null);
});

test('M507 r1: dynamic pass-through entries survive >= 5 unrelated writes with 0 throws and full parity', () => {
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
  for (const css of dynamicCases) {
    setInlineCoreAdapterProvider(null);
    let oracleChanges = 0;
    const oracle = createStyleDeclaration(() => { oracleChanges += 1; });
    oracle.cssText = css;
    setInlineCoreAdapterProvider(binding);
    let boundChanges = 0;
    const bound = createStyleDeclaration(() => { boundChanges += 1; });
    let threw = null;
    try {
      bound.cssText = css;
    } catch (err) {
      threw = err;
    }
    assert.equal(threw, null, `bound cssText threw for ${JSON.stringify(css)}: ${threw && threw.message}`);
    assert.deepEqual(snapshotDeclaration(bound), snapshotDeclaration(oracle), `initial parity for ${JSON.stringify(css)}`);

    for (const [kind, name, value] of laterWrites) {
      setInlineCoreAdapterProvider(null);
      if (kind === 'set') oracle.setProperty(name, value);
      else oracle[name] = value;
      const want = snapshotDeclaration(oracle);

      setInlineCoreAdapterProvider(binding);
      let stepErr = null;
      try {
        if (kind === 'set') bound.setProperty(name, value);
        else bound[name] = value;
      } catch (err) {
        stepErr = err;
      }
      const got = snapshotDeclaration(bound);
      setInlineCoreAdapterProvider(null);
      assert.equal(stepErr, null, `bound write ${name}=${value} threw after ${JSON.stringify(css)}: ${stepErr && stepErr.message}`);
      assert.deepEqual(got, want, `step parity for ${JSON.stringify(css)} after ${name}=${value}`);
    }
    assert.equal(boundChanges, oracleChanges, `onChange count parity for ${JSON.stringify(css)}`);
  }

  // Also via VirtualDocument: cssText with dynamic pass-through, then writes.
  setInlineCoreAdapterProvider(null);
  const docO = createVirtualDocument();
  const elO = docO.createElement('div');
  docO.body.appendChild(elO);
  elO.style.cssText = 'margin: var(--x) red; border-top-left-radius: var(--a) var(--b) var(--c)';
  elO.style.color = 'blue';
  elO.style.setProperty('padding', '2px');
  const wantDoc = { cssText: elO.style.cssText, entries: elO.style._entriesArray() };

  setInlineCoreAdapterProvider(binding);
  const docB = createVirtualDocument();
  const elB = docB.createElement('div');
  docB.body.appendChild(elB);
  elB.style.cssText = 'margin: var(--x) red; border-top-left-radius: var(--a) var(--b) var(--c)';
  elB.style.color = 'blue';
  elB.style.setProperty('padding', '2px');
  const gotDoc = { cssText: elB.style.cssText, entries: elB.style._entriesArray() };
  setInlineCoreAdapterProvider(null);
  assert.deepEqual(gotDoc, wantDoc);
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
