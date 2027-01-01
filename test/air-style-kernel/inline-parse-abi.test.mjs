/**
 * M501 PARSE-1c: inline CSSOM parse + shorthand expansion ABI contract tests.
 *
 * Reads the committed unified core wasm
 * (`crates/audit-core/dist/audit_core.wasm`, which links the `inline-parse`
 * kernel) and verifies the bounded
 * `air_style_inline_*` C ABI over `src/inline.rs` + `src/inline_grammar.rs`
 * (Rust port of `src/air-vnode/style.mjs` parseCssText/_applyCssText/_setProp
 * /SHORTHAND_LONGHANDS expansion and the retired `style-grammar.mjs` longhand
 * grammar registry, now `crates/audit-style-kernel/src/inline_grammar.rs`).
 *
 * ABI layout (all little-endian u32 words):
 *   entry record stride 8 words (32 bytes):
 *     [nameOff, nameLen, valueOff, valueLen, prioOff, prioLen, flags, 0]
 *   flags: bit0 = priority is `important`, bit1 = custom (`--`) property
 *   string pool: UTF-8 bytes; offsets/lengths are UTF-8 byte spans into the
 *     pool; empty strings report offset 0 / length 0
 * Status codes: 0 ok, 1 empty input, 2 invalid declaration (set_property),
 * 3 invalid UTF-8, 4 bounded limit, 5 no change (set_property),
 * 11 out-of-bounds, 12 misaligned.
 *
 * The JS oracle (`src/air-vnode/style.mjs`) is imported here in the test only
 * (never from `src/`) and drives a >= 80-case generated plus hand-written
 * differential corpus; the longhand registry is read from the Rust
 * `inline_grammar.rs` source so the corpus always covers every property.
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createStyleDeclaration } from '../../src/air-vnode/style.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);

const INLINE_ABI_VERSION = 1;
const INLINE_OK = 0;
const INLINE_ERR_EMPTY = 1;
const INLINE_ERR_INVALID = 2;
const INLINE_ERR_BAD_INPUT = 3;
const INLINE_ERR_LIMIT = 4;
const INLINE_NO_CHANGE = 5;
const STATUS_OUT_OF_BOUNDS = 11;
const STATUS_INPUT_MISALIGNED = 12;
const ENTRY_STRIDE_U32 = 8;
const ENTRY_FLAG_IMPORTANT = 1;
const ENTRY_FLAG_CUSTOM = 2;

const INLINE_EXPORTS = [
  'air_style_inline_abi_version',
  'air_style_inline_parse_css_text',
  'air_style_inline_set_property',
  'air_style_inline_validate_longhand',
  'air_style_inline_is_dynamic',
  'air_style_inline_entry_count',
  'air_style_inline_entry_stride_u32',
  'air_style_inline_entry_ptr',
  'air_style_inline_text_pool_ptr',
  'air_style_inline_text_pool_len',
  'air_style_inline_error_code',
];

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function loadModule(path) {
  const bytes = new Uint8Array(readFileSync(path));
  assert.ok(bytes.length > 0, `${path} must exist and be non-empty`);
  return { bytes, module: new WebAssembly.Module(bytes) };
}

const inlineProfile = loadModule(WASM_PATH);
const ex = new WebAssembly.Instance(inlineProfile.module, {}).exports;

// The style.mjs JS oracle is kernel-only now, so bind it to its own wasm
// instance: sharing `ex` would let oracle calls reset the state under test.
const oracleEx = new WebAssembly.Instance(inlineProfile.module, {}).exports;
const initialInlineProvider = getInlineCoreAdapterProvider();
before(() => {
  setInlineCoreAdapterProvider({ exports: oracleEx, memory: oracleEx.memory });
});
after(() => {
  setInlineCoreAdapterProvider(initialInlineProvider);
});

function stageText(text) {
  const bytes = encoder.encode(text);
  const ptr = ex.air_style_input_ensure(bytes.length) >>> 0;
  if (bytes.length > 0) {
    assert.notEqual(ptr, 0, `air_style_input_ensure(${bytes.length}) returned 0`);
    new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  }
  return { ptr, len: bytes.length };
}

function stageBytes(bytes) {
  const ptr = ex.air_style_input_ensure(bytes.length) >>> 0;
  if (bytes.length > 0) {
    assert.notEqual(ptr, 0, `air_style_input_ensure(${bytes.length}) returned 0`);
    new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  }
  return { ptr, len: bytes.length };
}

/** Stage up to three UTF-8 strings into one Style-slot window (4-byte aligned). */
function stageSpans(strings) {
  const encoded = strings.map((s) => encoder.encode(s));
  const total = encoded.reduce((n, b) => n + b.length + 4, 16);
  const base = ex.air_style_input_ensure(total) >>> 0;
  assert.notEqual(base, 0);
  const mem = new Uint8Array(ex.memory.buffer, base, total);
  const spans = [];
  let off = 0;
  for (const b of encoded) {
    off = (off + 3) & ~3;
    mem.set(b, off);
    spans.push({ ptr: base + off, len: b.length });
    off += b.length;
  }
  return spans;
}

function readEntries() {
  const count = ex.air_style_inline_entry_count() >>> 0;
  const stride = ex.air_style_inline_entry_stride_u32() >>> 0;
  const ptr = ex.air_style_inline_entry_ptr() >>> 0;
  const poolPtr = ex.air_style_inline_text_pool_ptr() >>> 0;
  const poolLen = ex.air_style_inline_text_pool_len() >>> 0;
  if (count === 0) {
    // A successful call with zero surviving entries still reports the
    // record stride; only fail-closed clears reset it to 0.
    assert.ok(stride === 0 || stride === ENTRY_STRIDE_U32);
    assert.equal(ptr, 0);
    assert.equal(poolLen, 0);
    return [];
  }
  assert.equal(stride, ENTRY_STRIDE_U32);
  assert.notEqual(ptr, 0);
  const view = new DataView(ex.memory.buffer);
  const pool = poolLen ? new Uint8Array(ex.memory.buffer, poolPtr, poolLen) : new Uint8Array(0);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const base = ptr + i * stride * 4;
    const word = (k) => view.getUint32(base + k * 4, true);
    const text = (off, len) => (len ? decoder.decode(pool.slice(off, off + len)) : '');
    const nameOff = word(0);
    const nameLen = word(1);
    const valueOff = word(2);
    const valueLen = word(3);
    const prioOff = word(4);
    const prioLen = word(5);
    const flags = word(6);
    assert.equal(word(7), 0, 'reserved word must be 0');
    assert.ok(nameOff + nameLen <= pool.length);
    assert.ok(valueOff + valueLen <= pool.length);
    assert.ok(prioOff + prioLen <= pool.length);
    out.push({
      name: text(nameOff, nameLen),
      value: text(valueOff, valueLen),
      priority: text(prioOff, prioLen),
      flags,
    });
  }
  return out;
}

function wasmParse(css) {
  const { ptr, len } = stageText(css);
  const status = ex.air_style_inline_parse_css_text(ptr, len) >>> 0;
  return { status, entries: readEntries() };
}

function wasmSet(name, value, priority) {
  const [n, v, p] = stageSpans([name, value, priority]);
  const status = ex.air_style_inline_set_property(
    n.ptr, n.len, v.ptr, v.len, p.ptr, p.len,
  ) >>> 0;
  return { status, entries: readEntries() };
}

function wasmValidate(name, value) {
  const [n, v] = stageSpans([name, value]);
  return ex.air_style_inline_validate_longhand(n.ptr, n.len, v.ptr, v.len) >>> 0;
}

function wasmDynamic(text) {
  const { ptr, len } = stageText(text);
  return ex.air_style_inline_is_dynamic(ptr, len) >>> 0;
}

function triples(entries) {
  return entries.map((e) => [e.name, e.value, e.priority]);
}

function oracleApply(css) {
  const d = createStyleDeclaration();
  d.cssText = css;
  return d._entriesArray();
}

function assertParseParity(css) {
  const wasm = wasmParse(css);
  assert.equal(wasm.status, INLINE_OK, `parse status for ${JSON.stringify(css)}`);
  assert.equal(ex.air_style_inline_error_code() >>> 0, 0);
  assert.deepEqual(
    triples(wasm.entries),
    oracleApply(css),
    `parse entries mismatch for ${JSON.stringify(css)}`,
  );
  return wasm.entries;
}

test('M501 unified core: 0 imports, 11 inline exports, ABI version 1', () => {
  assert.deepEqual(
    WebAssembly.Module.imports(inlineProfile.module),
    [],
    'unified core must have 0 imports',
  );
  const names = WebAssembly.Module.exports(inlineProfile.module).map((entry) => entry.name);
  for (const name of INLINE_EXPORTS) {
    assert.ok(names.includes(name), `unified core must export ${name}`);
  }
  assert.equal(ex.air_style_inline_abi_version() >>> 0, INLINE_ABI_VERSION);
  assert.equal(ex.air_style_abi_version() >>> 0, 1);
  for (const name of INLINE_EXPORTS) {
    assert.equal(typeof ex[name], 'function', `${name} must be a function`);
  }
});

test('M501 parseCssText: comments, quotes, url(), escapes, !important, custom/vendor names', () => {
  // Comments stripped; later declarations override at first-seen index.
  assertParseParity('/* c */ color: red; /* x */ margin: 1px 2px 3px 4px');
  assertParseParity('margin: 1px; padding: 2px; margin: 3px');

  // Top-level semicolons/colons inside quotes and url() stay intact.
  assertParseParity('content: "a;b:c"; color: red');
  assertParseParity('background: url(data:image/png;base64,AAA;BBB) no-repeat');
  assertParseParity('background: url("a;b.png") no-repeat; color: #abcd');
  assertParseParity('--x: a;b; color: red');

  // CSS escapes in values and names survive untouched.
  assertParseParity('content: "\\"quoted\\""; color: red');
  assertParseParity('color: r\\65 d; margin-top: 1px');
  const escaped = wasmParse('content: "\\72 l"; color: red');
  assert.equal(escaped.status, INLINE_OK);
  assert.equal(escaped.entries[0].name, 'content');
  assert.equal(escaped.entries[0].value, '"\\72 l"');

  // !important variants: case-insensitive, JS-whitespace padded, only the
  // last top-level bang counts; quoted `!` is literal.
  assertParseParity('margin-top: 10px !IMPORTANT; color: blue ! important ; padding: 1px !important !important');
  const imp = wasmParse('color: red !ImPoRtAnT');
  assert.equal(imp.status, INLINE_OK);
  assert.equal(imp.entries[0].priority, 'important');
  assert.equal(imp.entries[0].flags & ENTRY_FLAG_IMPORTANT, ENTRY_FLAG_IMPORTANT);
  const quotedBang = wasmParse('content: "a !important"; color: red');
  assert.equal(quotedBang.entries[0].priority, '');
  assert.equal(quotedBang.entries[0].value, '"a !important"');
  // A malformed trailing bang is not stripped; the declaration keeps the
  // literal text (and `color` rejects it, so it is dropped by the grammar).
  assert.deepEqual(triples(wasmParse('color: red !importantx').entries), []);
  const notImportant = wasmParse('unknown-prop: red !importantx');
  assert.equal(notImportant.entries[0].name, 'unknownProp');
  assert.equal(notImportant.entries[0].priority, '');
  assert.equal(notImportant.entries[0].value, 'red !importantx');

  // Custom properties are case-sensitive; standard names case-insensitive;
  // vendor camel keys canonicalize to the `Webkit*` form; cssFloat -> float.
  const custom = wasmParse('--Custom: 1; --custom: 2; COLOR: RED; WebkitTransform: scale(2); webkitTransform: scale(3); css-float: left');
  assert.equal(custom.status, INLINE_OK);
  assert.deepEqual(triples(custom.entries), [
    ['--Custom', '1', ''],
    ['--custom', '2', ''],
    ['color', 'RED', ''],
    ['WebkitTransform', 'scale(3)', ''],
    ['float', 'left', ''],
  ]);
  assert.equal(custom.entries[0].flags & ENTRY_FLAG_CUSTOM, ENTRY_FLAG_CUSTOM);
  assert.equal(custom.entries[1].flags & ENTRY_FLAG_CUSTOM, ENTRY_FLAG_CUSTOM);
  assert.equal(custom.entries[2].flags & ENTRY_FLAG_CUSTOM, 0);
  assertParseParity('--Custom: 1; --custom: 2; COLOR: RED; WebkitTransform: scale(2); webkitTransform: scale(3); css-float: left');

  // Empty name/value declarations dropped; names with whitespace dropped;
  // invalid declarations dropped while valid ones survive.
  assertParseParity('font: 12px serif; unknown-prop: anything; --x: ; color:');
  assertParseParity('margin-top: banana; width: 10; padding: 1px 2px 3px 4px 5px; color: rgb(1,2,3)');
  assertParseParity('color: red; ; ;   ; margin-top: 2px');
  assertParseParity('co lor: red; color: blue');
  const noColon = wasmParse('color red; margin-top: 1px');
  assert.deepEqual(triples(noColon.entries), [['marginTop', '1px', '']]);

  // Later override keeps the first-seen index.
  const order = wasmParse('color: red; margin-top: 1px; color: blue; margin-top: 2px !important');
  assert.deepEqual(triples(order.entries), [
    ['color', 'blue', ''],
    ['marginTop', '2px', 'important'],
  ]);
});

test('M501 shorthand expansion: every SHORTHAND_LONGHANDS family matches the JS oracle', () => {
  const handCases = [
    // box 1-4 tokens (margin/padding/inset/border-width/style/color)
    'margin: 1px',
    'margin: 1px 2px',
    'margin: 1px 2px 3px',
    'margin: 1px 2px 3px 4px',
    'padding: 1px 2px 3px 4px',
    'inset: 1px 2px 3px',
    'border-width: thin medium thick 1px',
    'border-style: solid dashed',
    'border-color: red green blue #fff',
    // overflow / gap (1-2 tokens)
    'overflow: hidden',
    'overflow: hidden auto',
    'gap: 4px',
    'gap: 4px 8px',
    // border-radius (plain, slash, glued slash, corner normalization)
    'border-radius: 1px',
    'border-radius: 1px 2px',
    'border-radius: 1px 2px 3px 4px',
    'border-radius: 1px 2px / 3px 4px',
    'border-radius: 1px/2px',
    'border-radius: 1px 1px 1px 1px',
    'border-radius: 2px 2px / 2px 2px',
    // border + four sides (width/style/color triple, defaults)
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
    // background single + multi layer, glued and spaced slash, boxes, color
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
    // dynamic / CSS-wide pass-through shorthand (skips per-longhand validation)
    'margin: var(--x)',
    'padding: calc(1px + 2px)',
    'border: inherit',
    'border: var(--w) solid red',
    'gap: env(x)',
    // invalid shorthands ignored wholesale
    'margin: 1px 2px 3px 4px 5px',
    'border-radius: 1px / 2px / 3px',
    'border-radius: 1px 2px 3px 4px 5px',
    'border: 1px 2px solid red',
    'background: red, url(a.png)',
    'background: url(a.png) center/cover no-repeat',
  ];
  for (const css of handCases) {
    const entries = assertParseParity(css);
    if (css === 'margin: 1px 2px 3px 4px 5px' || css === 'border-radius: 1px / 2px / 3px') {
      assert.deepEqual(entries, [], `${css} must be ignored`);
    }
  }

  // Explicit longhand-name checks for every SHORTHAND_LONGHANDS family.
  assert.deepEqual(
    triples(wasmParse('margin: 1px 2px 3px').entries).map(([n, v]) => `${n}=${v}`),
    ['marginTop=1px', 'marginRight=2px', 'marginBottom=3px', 'marginLeft=2px'],
  );
  assert.deepEqual(
    triples(wasmParse('border-radius: 1px 2px / 3px').entries).map(([n, v]) => `${n}=${v}`),
    ['borderTopLeftRadius=1px 3px', 'borderTopRightRadius=2px 3px', 'borderBottomRightRadius=1px 3px', 'borderBottomLeftRadius=2px 3px'],
  );
  assert.deepEqual(
    triples(wasmParse('border: 1px solid red').entries).map(([n]) => n),
    [
      'borderTopWidth', 'borderTopStyle', 'borderTopColor',
      'borderRightWidth', 'borderRightStyle', 'borderRightColor',
      'borderBottomWidth', 'borderBottomStyle', 'borderBottomColor',
      'borderLeftWidth', 'borderLeftStyle', 'borderLeftColor',
    ],
  );
  assert.deepEqual(
    triples(wasmParse('overflow: auto hidden; gap: 1px 2px').entries).map(([n, v]) => `${n}=${v}`),
    ['overflowX=auto', 'overflowY=hidden', 'rowGap=1px', 'columnGap=2px'],
  );
  assert.deepEqual(
    triples(wasmParse('background: url(a.png)').entries).map(([n, v]) => `${n}=${v}`),
    [
      'backgroundImage=url(a.png)', 'backgroundPositionX=0%', 'backgroundPositionY=0%',
      'backgroundSize=auto', 'backgroundRepeat=repeat', 'backgroundAttachment=scroll',
      'backgroundOrigin=border-box', 'backgroundClip=border-box', 'backgroundColor=transparent',
    ],
  );
});

test('M501 differential corpus: >= 80 generated CSS/shorthand cases match the JS oracle', () => {
  let seed = 0x501c0de;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const lens = ['0', '1px', '2.5px', '-4px', '10%', '50%', '-12.5%', '1e2px', '1.5rem', '2em', '10cqw', '100dvh', '3vmin', '0.5ch', 'auto', 'min-content', 'max-content', 'fit-content', 'stretch', 'normal', 'var(--x)', 'calc(1px + 2px)'];
  const colors = ['red', 'blue', 'transparent', 'currentcolor', '#fff', '#a1b2c3', '#abcd', 'rgb(1, 2, 3)', 'rgba(0,0,0,0.5)', 'hsl(120 50% 50%)', 'rebeccapurple', 'light-dark(red, blue)', 'banana'];
  const styles = ['none', 'hidden', 'solid', 'dashed', 'dotted', 'double', 'groove', 'ridge', 'inset', 'outset', 'wavy'];
  const widths = ['thin', 'medium', 'thick', '1px', '0', '2.5px', '-1px', '50%'];
  const boxValues = (n) => Array.from({ length: n }, () => pick(lens)).join(' ');
  const bgImgs = ['none', 'url(a.png)', 'url("a;b.png")', 'linear-gradient(red, blue)', 'radial-gradient(circle, red, blue)', 'repeating-linear-gradient(45deg, red, blue 10px)', 'conic-gradient(red, blue)', 'image-set(url(a.png) 1x)', 'cross-fade(url(a.png), red)', 'element(#x)', 'paint(foo)'];
  const bgPos = ['left', 'right', 'top', 'bottom', 'center', '10px', '50%', 'left 10px', 'top 20px', 'left 10px top 20px', 'center top', 'bottom right', '0 0'];
  const bgSizes = ['auto', 'cover', 'contain', '50%', '50% auto', '10px 20px', 'auto auto'];
  const bgRepeats = ['repeat', 'repeat-x', 'repeat-y', 'no-repeat', 'space', 'round', 'repeat no-repeat'];
  const bgAttach = ['scroll', 'fixed', 'local'];
  const bgBoxes = ['border-box', 'padding-box', 'content-box', 'text'];
  const bgColors = ['red', '#fff', 'transparent', 'rgb(1, 2, 3)', 'currentcolor', 'banana'];
  const bgLayer = (isLast) => {
    const parts = [];
    if (rand() < 0.8) parts.push(pick(bgImgs));
    if (rand() < 0.7) parts.push(pick(bgPos));
    if (rand() < 0.5) parts.push(rand() < 0.5 ? '/' : ' /');
    if (rand() < 0.5) parts.push(pick(bgSizes));
    if (rand() < 0.5) parts.push(pick(bgRepeats));
    if (rand() < 0.4) parts.push(pick(bgAttach));
    if (rand() < 0.5) parts.push(pick(bgBoxes));
    if (rand() < 0.3) parts.push(pick(bgBoxes));
    if (isLast && rand() < 0.6) parts.push(pick(bgColors));
    return parts.join(' ').trim();
  };
  const props = [
    ['margin', () => boxValues(1 + Math.floor(rand() * 5))],
    ['padding', () => boxValues(1 + Math.floor(rand() * 5))],
    ['inset', () => boxValues(1 + Math.floor(rand() * 5))],
    ['border-width', () => Array.from({ length: 1 + Math.floor(rand() * 5) }, () => pick(widths)).join(' ')],
    ['border-style', () => Array.from({ length: 1 + Math.floor(rand() * 5) }, () => pick(styles)).join(' ')],
    ['border-color', () => Array.from({ length: 1 + Math.floor(rand() * 5) }, () => pick(colors)).join(' ')],
    ['overflow', () => pick(['visible', 'hidden', 'clip', 'scroll', 'auto', 'overlay', 'hidden auto', 'auto scroll', 'a b c'])],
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
    ['border-right', () => `${pick(widths)} ${pick(colors)}`],
    ['border-bottom', () => pick([pick(styles), pick(widths), pick(colors), '1px solid red'])],
    ['border-left', () => `${pick(widths)} ${pick(styles)} ${pick(colors)}`],
    ['background', () => {
      const layers = 1 + Math.floor(rand() * 3);
      return Array.from({ length: layers }, (_, i) => bgLayer(i === layers - 1)).join(', ');
    }],
    ['color', () => pick(colors)],
    ['width', () => pick(lens)],
    ['font-weight', () => pick(['100', '400', '700', '1000', 'bold', 'normal', 'bolder', '0', '1001'])],
    ['display', () => pick(['block', 'inline flex', 'none', 'inline-block', 'table-row', 'grid', 'none block', 'bogus'])],
    ['transform', () => pick(['translate(10px) scale(2)', 'none', 'rotate(45deg)', 'matrix(1,0,0,1,0,0)', 'bogus(1)', 'translate(10px)rotate(5deg)'])],
    ['opacity', () => pick(['0.5', '1', '50%', '-0.1', '2', 'normal'])],
    ['line-height', () => pick(['1.5', 'normal', '20px', '150%', 'auto'])],
  ];
  const cases = [];
  for (let i = 0; i < 160; i += 1) {
    const declCount = 1 + Math.floor(rand() * 4);
    const decls = [];
    for (let d = 0; d < declCount; d += 1) {
      const [name, gen] = pick(props);
      const prio = rand() < 0.15 ? ' !important' : '';
      decls.push(`${name}: ${gen()}${prio}`);
    }
    cases.push(decls.join('; '));
  }
  assert.ok(cases.length >= 80, 'generated corpus must have at least 80 cases');
  let nonEmpty = 0;
  for (const css of cases) {
    const entries = assertParseParity(css);
    if (entries.length > 0) nonEmpty += 1;
  }
  assert.ok(nonEmpty >= 80, `expected >= 80 productive generated cases, got ${nonEmpty}`);
});

test('M501 set_property: trim clear, invalid no-change, dynamic pass-through, same-value, placement', () => {
  // Reset to a known state via cssText, then compare step-by-step with the
  // JS oracle (state persists across calls like a live style object).
  const reset = () => {
    const r = wasmParse('color: red');
    assert.equal(r.status, INLINE_OK);
  };

  // Whitespace-only value clears; absent clear is a no-change status.
  reset();
  assert.equal(wasmSet('color', '   ', '').status, INLINE_OK);
  assert.equal(ex.air_style_inline_entry_count() >>> 0, 0);
  reset();
  assert.equal(wasmSet('padding', ' \t\n ', '').status, INLINE_NO_CHANGE);
  assert.deepEqual(triples(readEntries()), [['color', 'red', '']]);

  // Invalid value ignored with unchanged output.
  reset();
  const before = triples(readEntries());
  const invalid = wasmSet('marginTop', 'banana', '');
  assert.equal(invalid.status, INLINE_ERR_INVALID);
  assert.equal(ex.air_style_inline_error_code() >>> 0, INLINE_ERR_INVALID);
  assert.deepEqual(triples(invalid.entries), before);

  // Same value + priority -> no-change status, entries intact.
  reset();
  assert.equal(wasmSet('color', 'red', '').status, INLINE_NO_CHANGE);
  assert.equal(wasmSet('color', 'red', 'important').status, INLINE_OK);
  assert.equal(wasmSet('color', 'red', 'IMPORTANT').status, INLINE_NO_CHANGE);

  // Shorthand empty clears every longhand; placement is the first replaced
  // longhand index.
  reset();
  assert.equal(wasmSet('margin-top', '1px', '').status, INLINE_OK);
  assert.equal(wasmSet('margin-left', '2px', '').status, INLINE_OK);
  const placed = wasmSet('margin', '4px', 'IMPORTANT');
  assert.equal(placed.status, INLINE_OK);
  assert.deepEqual(triples(placed.entries), [
    ['color', 'red', ''],
    ['marginTop', '4px', 'important'],
    ['marginRight', '4px', 'important'],
    ['marginBottom', '4px', 'important'],
    ['marginLeft', '4px', 'important'],
  ]);
  // Same shorthand value again -> no change.
  assert.equal(wasmSet('margin', '4px', 'important').status, INLINE_NO_CHANGE);
  // Clear removes all four longhands.
  const cleared = wasmSet('margin', '', '');
  assert.equal(cleared.status, INLINE_OK);
  assert.deepEqual(triples(cleared.entries), [['color', 'red', '']]);
  // Clearing again -> no change.
  assert.equal(wasmSet('margin', '', '').status, INLINE_NO_CHANGE);

  // Placement after an intervening property keeps first-replaced index.
  reset();
  assert.equal(wasmSet('margin', '1px', '').status, INLINE_OK);
  assert.equal(wasmSet('color', 'blue', '').status, INLINE_OK);
  assert.equal(wasmSet('margin-left', '2px', '').status, INLINE_OK);
  const moved = wasmSet('margin', '3px', '');
  assert.deepEqual(triples(moved.entries), [
    ['color', 'blue', ''],
    ['marginTop', '3px', ''],
    ['marginRight', '3px', ''],
    ['marginBottom', '3px', ''],
    ['marginLeft', '3px', ''],
  ]);

  // Dynamic pass-through skips per-longhand validation; CSS-wide too.
  reset();
  const dyn = wasmSet('margin', 'var(--x)', '');
  assert.equal(dyn.status, INLINE_OK);
  assert.deepEqual(triples(dyn.entries).slice(1, 5), [
    ['marginTop', 'var(--x)', ''],
    ['marginRight', 'var(--x)', ''],
    ['marginBottom', 'var(--x)', ''],
    ['marginLeft', 'var(--x)', ''],
  ]);
  assert.equal(wasmSet('border', 'inherit', '').status, INLINE_OK);
  assert.equal(ex.air_style_inline_entry_count() >>> 0, 4 + 12 + 1);
  // Dynamic longhand pass-through.
  assert.equal(wasmSet('width', 'calc(100% - 10px)', '').status, INLINE_OK);

  // Corner radius longhand normalizes 1-2 tokens; 3 tokens invalid.
  reset();
  const rad = wasmSet('borderTopLeftRadius', '1px 1px', '');
  assert.equal(rad.status, INLINE_OK);
  assert.deepEqual(triples(rad.entries), [
    ['color', 'red', ''],
    ['borderTopLeftRadius', '1px', ''],
  ]);
  assert.equal(wasmSet('borderTopLeftRadius', '1px 2px 3px', '').status, INLINE_ERR_INVALID);
  assert.equal(wasmSet('borderTopLeftRadius', '1px 2px', '').status, INLINE_OK);
  assert.equal(readEntries()[1].value, '1px 2px');

  // Full parity sweep against the JS oracle across step sequences.
  const seqs = [
    [['margin', '1px 2px', ''], ['margin-top', '3px', ''], ['margin', '4px', 'IMPORTANT']],
    [['color', 'red', ''], ['color', 'red', '']],
    [['margin', '1px', ''], ['margin', '', '']],
    [['margin', 'var(--x)', ''], ['margin', 'var(--x)', '']],
    [['border', '1px solid red', ''], ['border-top', '2px dashed blue', '']],
    [['border', '', ''], ['border-top', '', '']],
    [['border-radius', '1px 2px / 3px', ''], ['border-top-left-radius', '2px 2px', '']],
    [['background', 'url(a.png) center/cover no-repeat', ''], ['background-color', 'red', '']],
    [['background', 'url(a.png) center/cover no-repeat', ''], ['background', 'url(a.png) center/cover no-repeat', '']],
    [['padding', '1px', 'important'], ['padding', '1px', 'important']],
    [['padding', '1px', ''], ['padding', '1px', 'important']],
    [['width', '10px', ''], ['width', 'banana', '']],
    [['margin-top', 'banana', ''], ['color', 'red', '']],
    [['gap', '1px 2px', ''], ['gap', '3px', '']],
    [['overflow', 'auto hidden', ''], ['overflow-x', 'scroll', '']],
    [['inset', '1px 2px 3px 4px', ''], ['top', '5px', '']],
    [['--Custom', '1', ''], ['--Custom', '2', 'important']],
    [['color', 'red', 'IMPORTANT'], ['color', 'blue', 'important']],
    [['margin', '1px 2px 3px', ''], ['margin', '1px 2px 3px 4px 5px', '']],
    [['border-width', 'thin medium', ''], ['border-width', '', '']],
    [['border-radius', '1px 2px', ''], ['border-radius', '1px 2px 3px 4px 5px', '']],
    [['background', 'red', ''], ['background', 'none', '']],
    [['border-top-left-radius', '1px 1px', ''], ['border-top-left-radius', '2px 3px', '']],
    [['margin-top', '10px', ''], ['margin-top', '', '']],
    [['margin', '1px', ''], ['color', 'red', ''], ['margin-left', '2px', ''], ['margin', '3px', '']],
  ];
  for (const seq of seqs) {
    reset();
    const oracle = createStyleDeclaration();
    oracle.cssText = 'color: red';
    for (const [name, value, priority] of seq) {
      const w = wasmSet(name, value, priority);
      oracle.setProperty(name, value, priority);
      assert.deepEqual(
        triples(w.entries),
        oracle._entriesArray(),
        `setProperty mismatch for ${JSON.stringify(seq)} step ${JSON.stringify([name, value, priority])}`,
      );
    }
  }
});

test('M501 validate_longhand / is_dynamic agree with the production parse path across all registered properties', () => {
  // The registered longhand set is the Rust `LONGHAND_GRAMMAR_PROPERTIES`
  // const in crates/audit-style-kernel/src/inline_grammar.rs; read it from
  // source so the corpus below always covers every registered property.
  const registrySource = readFileSync(
    new URL('../../crates/audit-style-kernel/src/inline_grammar.rs', import.meta.url),
    'utf8',
  );
  const registryBlock = registrySource.match(
    /pub const LONGHAND_GRAMMAR_PROPERTIES: \[&str; \d+\] = \[([\s\S]*?)\];/,
  );
  assert.ok(registryBlock, 'inline_grammar.rs must declare LONGHAND_GRAMMAR_PROPERTIES');
  const LONGHAND_GRAMMAR_PROPERTIES = [
    ...registryBlock[1].matchAll(/"([A-Za-z0-9-]+)"/g),
  ].map((m) => m[1]);
  assert.equal(LONGHAND_GRAMMAR_PROPERTIES.length, 130, 'registered longhand count');
  const kernelInstance = new WebAssembly.Instance(inlineProfile.module, {}).exports;
  const kernel = createInlineCoreAdapter({ exports: kernelInstance, memory: kernelInstance.memory });
  const kebab = (name) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

  const vals = [
    'inherit', 'var(--x)', 'calc(1px + 2px)', '', '   ', '10px', '-5px', '0', '50%', 'auto', 'none',
    'red', '#fff', 'rgb(1,2,3)', 'currentcolor', 'solid', 'dashed', '1px solid red', '10px 20px', 'banana',
    '10', '1.5', '1000', '0.5', '50deg', 'oblique 10deg', 'translate(10px) scale(2)', 'translate(10px)rotate(5deg)',
    'block', 'inline flex', 'normal', '100cqw', '2rem', '1e2px', '1.5e-1rem', 'thin', 'medium',
    'cover', 'contain', 'center', 'left top', 'repeat-x', 'scroll', 'border-box', 'url(a.png)', 'linear-gradient(red, blue)',
    'url(a.png), url(b.png)', '0 0 / cover', '1px 2px', 'hidden', 'visible', 'visiblepainted', '1px 2px 3px 4px 5px',
    'min-content', 'fit-content', 'stretch', '-webkit-fill-available', 'invert', 'space-between', 'safe center',
    'underline overline', 'inside', 'fill', 'all', 'both', 'collapse', 'separate', 'show', 'top',
    'horizontal-tb', 'isolate', 'multiply', 'smooth', 'flat', 'preserve-3d', 'translate(10px)',
    'matrix(1,0,0,1,0,0)', 'repeat', 'content-box', 'text', '0%', '10% 20%', '50% 50% / cover',
    'red 50%', 'url(a.png) 0 0 / cover no-repeat', '1px 2px 3px 4px', 'auto auto', 'cover cover', 'left 10px top 20px',
    'repeat repeat-x', 'border-box text', 'fixed', 'local', 'no-repeat round', '20px', 'normal normal', '1px solid',
    '0.5px', '+10px', '.5px', '1e3px', '10PX', '10Q', '10svw', '10lvh', '10dvh', '10cqw', '10vmin', '10vb', '10vi',
    '10cqmin', '10cqmax', '10rlh', '10cap', '10ic', '10lh', '10ex', '10ch', '10rem', '10em', '10pt', '10pc', '10in',
    '10cm', '10mm', '10px ', ' 10px', 'url(a.png) left top / 10px 20px repeat no-repeat fixed border-box content-box red',
    'url(a.png) center / cover no-repeat', 'left 10px top 20px', 'top 10px left 20px', '10px top', 'center top',
    'left 10px', 'top 10px', 'bottom 10px right 20px', 'linear-gradient(red, blue) 0 0 / cover no-repeat',
    'url(a.png),,url(b.png)', 'url(a.png), ', 'none, none', 'none, url(a.png)',
    'repeat-x, repeat-y', 'fixed, local', 'text, border-box', 'border-box, text, content-box', 'red, blue',
    'left 10px top 20px / 50% auto', '1px 2px 3px 4px 5px 6px', '-0', '0.0', '00', '1e', '1e+', '1.e2px',
    '10dvh', '10lvh', '10svh', '10cqh', '10cqi', '10cqb', '10vi', '10vb', '10vmax', '10vmin',
    '-100%', 'calc(100% - 10px)', 'min(10px, 20px)', 'clamp(1px, 2px, 3px)', 'attr(data-x)', 'env(safe-area-inset-top)',
    'fit-content(100px)', 'var(--a)', 'var(--a, 10px)', 'var(--a) 10px', '10px var(--a)', '10px calc(1px + 2px)',
  ];
  // Cross-ABI contract: a non-empty declaration survives parse_css_text
  // exactly when validate_longhand reports it valid (both are the production
  // kernel path; style.mjs drives the same pair on every write).
  let checks = 0;
  for (const prop of LONGHAND_GRAMMAR_PROPERTIES) {
    for (const val of vals) {
      const got = wasmValidate(prop, val);
      const direct = kernel.validateLonghand(prop, val) ? 1 : 0;
      assert.equal(got, direct, `validate_longhand(${prop}, ${JSON.stringify(val)})`);
      if (val.trim() !== '') {
        const survived = kernel.parseCssText(`${kebab(prop)}: ${val}`).some(([name]) => name === prop);
        assert.equal(
          survived,
          got === 1,
          `parse_css_text survival must match validate_longhand for ${prop}: ${JSON.stringify(val)}`,
        );
      }
      checks += 1;
    }
  }
  assert.equal(checks, LONGHAND_GRAMMAR_PROPERTIES.length * vals.length);
  assert.ok(checks > 20000, 'expected > 20000 validate checks');

  // Unregistered properties are permissive; empty value is always valid.
  assert.equal(wasmValidate('unknownProperty', 'anything'), 1);
  assert.equal(wasmValidate('marginTop', ''), 1);
  assert.equal(wasmValidate('marginTop', 'banana'), 0);
  assert.equal(wasmValidate('width', '10'), 0);
  assert.equal(wasmValidate('width', '0'), 1);
  assert.equal(wasmValidate('paddingTop', '-1px'), 0);
  assert.equal(wasmValidate('marginTop', '-5px'), 1);
  assert.equal(ex.air_style_inline_error_code() >>> 0, 0);

  const dynVals = [
    'inherit', 'initial', 'unset', 'revert', 'revert-layer', 'REVERT-LAYER', '  var(--x)', 'var(--x)',
    'env(x)', 'calc(1px)', 'clamp(1px,2px,3px)', 'min(1px,2px)', 'max(1px,2px)', 'attr(x)', 'fit-content(10px)',
    '-var(--x)', '-webkit-calc(1px)', 'calc (1px)', 'red', '', '   ', '"var("', 'calc(', 'fit-content (1px)', 'var',
    'VAR(--x)', 'CaLC(1px)', 'env(', 'min(', 'max(', 'attr(', 'fit-content(', 'inherit ', ' inherit',
  ];
  for (const val of dynVals) {
    const got = wasmDynamic(val);
    const direct = kernel.isDynamic(val) ? 1 : 0;
    assert.equal(got, direct, `is_dynamic(${JSON.stringify(val)})`);
    // Dynamic/CSS-wide pass-through implies every registered longhand
    // accepts the value (style.mjs relies on this for shorthand expansion).
    if (got === 1) {
      assert.equal(wasmValidate('marginTop', val), 1, `dynamic pass-through ${JSON.stringify(val)}`);
    }
  }
});

test('M501 hostile input: OOB/misaligned pointers, invalid UTF-8, empty input, nesting limit fail closed', () => {
  // Empty input: typed empty status, output cleared fail-closed.
  const seeded = wasmParse('color: red; margin: 1px');
  assert.equal(seeded.status, INLINE_OK);
  assert.ok(seeded.entries.length > 0);
  const empty = wasmParse('');
  assert.equal(empty.status, INLINE_ERR_EMPTY);
  assert.equal(ex.air_style_inline_error_code() >>> 0, INLINE_ERR_EMPTY);
  assert.deepEqual(empty.entries, []);
  assert.equal(ex.air_style_inline_entry_ptr() >>> 0, 0);
  assert.equal(ex.air_style_inline_entry_stride_u32() >>> 0, 0);
  assert.equal(ex.air_style_inline_text_pool_ptr() >>> 0, 0);
  assert.equal(ex.air_style_inline_text_pool_len() >>> 0, 0);
  const blank = wasmParse('   \t\n  ');
  assert.equal(blank.status, INLINE_ERR_EMPTY);
  assert.deepEqual(blank.entries, []);

  // Out-of-bounds span (pointer outside the Style slot window): status 11.
  assert.equal(ex.air_style_inline_parse_css_text(1, 4) >>> 0, STATUS_OUT_OF_BOUNDS);
  assert.equal(ex.air_style_inline_error_code() >>> 0, STATUS_OUT_OF_BOUNDS);
  assert.equal(ex.air_style_inline_entry_count() >>> 0, 0);
  assert.equal(ex.air_style_inline_entry_ptr() >>> 0, 0);
  assert.equal(ex.air_style_inline_parse_css_text(0xffffffff, 8) >>> 0, STATUS_OUT_OF_BOUNDS);
  // Span crossing the slot end.
  const staged = stageText('color: red;');
  assert.equal(
    ex.air_style_inline_parse_css_text(staged.ptr, staged.len + 0x10000000) >>> 0,
    STATUS_OUT_OF_BOUNDS,
  );

  // Misaligned in-window pointer: status 12.
  const padded = stageText('color: red;      ');
  assert.equal(ex.air_style_inline_parse_css_text(padded.ptr + 1, padded.len - 1) >>> 0, STATUS_INPUT_MISALIGNED);
  assert.equal(ex.air_style_inline_error_code() >>> 0, STATUS_INPUT_MISALIGNED);

  // len == 0 is accepted at any pointer without dereferencing -> empty status.
  assert.equal(ex.air_style_inline_parse_css_text(0, 0) >>> 0, INLINE_ERR_EMPTY);
  assert.equal(ex.air_style_inline_parse_css_text(0xffffffff, 0) >>> 0, INLINE_ERR_EMPTY);

  // Invalid UTF-8: typed bad-input status.
  const badUtf8 = stageBytes(new Uint8Array([0xff, 0xfe, 0x00]));
  assert.equal(ex.air_style_inline_parse_css_text(badUtf8.ptr, badUtf8.len) >>> 0, INLINE_ERR_BAD_INPUT);
  assert.equal(ex.air_style_inline_error_code() >>> 0, INLINE_ERR_BAD_INPUT);
  assert.equal(ex.air_style_inline_entry_count() >>> 0, 0);
  assert.equal(ex.air_style_inline_entry_stride_u32() >>> 0, 0);
  assert.equal(ex.air_style_inline_is_dynamic(badUtf8.ptr, badUtf8.len) >>> 0, INLINE_ERR_BAD_INPUT);

  // Stage the name/value spans and the invalid bytes in one window so no
  // staging call relocates the earlier pointers.
  const badLen = 3;
  const total = 4 + 8 + 8 + badLen + 8;
  const winBase = ex.air_style_input_ensure(total) >>> 0;
  const winMem = new Uint8Array(ex.memory.buffer, winBase, total);
  winMem.set(encoder.encode('color'), 0);
  winMem.set(encoder.encode('red'), 8);
  winMem.set(new Uint8Array([0xff, 0xfe, 0x00]), 16);
  const namePtr = winBase;
  const valuePtr = winBase + 8;
  const badPtr = winBase + 16;
  assert.equal(
    ex.air_style_inline_validate_longhand(namePtr, 5, badPtr, badLen) >>> 0,
    INLINE_ERR_BAD_INPUT,
  );
  assert.equal(ex.air_style_inline_error_code() >>> 0, INLINE_ERR_BAD_INPUT);
  assert.equal(
    ex.air_style_inline_set_property(namePtr, 5, badPtr, badLen, 0, 0) >>> 0,
    INLINE_ERR_BAD_INPUT,
  );
  assert.equal(ex.air_style_inline_entry_count() >>> 0, 0);

  // set_property pointer validation fail closed.
  assert.equal(
    ex.air_style_inline_set_property(1, 4, 1, 4, 0, 0) >>> 0,
    STATUS_OUT_OF_BOUNDS,
  );
  assert.equal(ex.air_style_inline_entry_count() >>> 0, 0);

  // Huge parenthesis nesting: typed limit status, cleared output.
  const seededAgain = wasmParse('color: red');
  assert.equal(seededAgain.status, INLINE_OK);
  const deep = `color: ${'('.repeat(400)}red${')'.repeat(400)}`;
  const deepRes = wasmParse(deep);
  assert.equal(deepRes.status, INLINE_ERR_LIMIT);
  assert.equal(ex.air_style_inline_error_code() >>> 0, INLINE_ERR_LIMIT);
  assert.deepEqual(deepRes.entries, []);
  assert.equal(ex.air_style_inline_entry_ptr() >>> 0, 0);

  // Oversized input (> 1 MiB): typed limit status, cleared output.
  const huge = `color: red;${' '.repeat(1024 * 1024 + 16)}`;
  const hugeRes = wasmParse(huge);
  assert.equal(hugeRes.status, INLINE_ERR_LIMIT);
  assert.deepEqual(hugeRes.entries, []);

  // Excessive shorthand token count: typed limit status.
  const manyTokens = `margin: ${Array.from({ length: 2000 }, () => '1px').join(' ')}`;
  assert.equal(wasmParse(manyTokens).status, INLINE_ERR_LIMIT);
  assert.equal(ex.air_style_inline_entry_count() >>> 0, 0);

  // Unclosed comment eats the tail (CSSOM tolerance) -> empty output, ok.
  const unclosed = wasmParse('color: red; /* never closed');
  assert.equal(unclosed.status, INLINE_OK);
  assert.deepEqual(triples(unclosed.entries), [['color', 'red', '']]);

  // Unclosed quote does not leak a bogus declaration.
  const unclosedQuote = wasmParse('content: "oops; color: red');
  assert.equal(unclosedQuote.status, INLINE_OK);
  assert.deepEqual(triples(unclosedQuote.entries), [['content', '"oops; color: red', '']]);
});
