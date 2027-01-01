/**
 * M799 INLCA inline-core-adapter hotpath dealloc tests.
 *
 * Pure-Node unit tests over the committed unified core wasm
 * (`crates/audit-core/dist/audit_core.wasm`): every adapter output is compared
 * against an independent direct-kernel reference oracle (Buffer UTF-8 staging
 * + raw `air_style_inline_*` exports + Buffer/DataView entry decode) on varied
 * inline style inputs, plus per-binding parse-cache isolation/invalidation,
 * fresh-copy guarantees and scratch-staging parity. No wall-clock assertions.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  INLINE_CORE_ADAPTER_ERROR,
  InlineCoreAdapterError,
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  resolveInlineCoreAdapter,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const wasmModule = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));

function newKernel() {
  const ex = new WebAssembly.Instance(wasmModule, {}).exports;
  return { ex, adapter: createInlineCoreAdapter({ exports: ex, memory: ex.memory }) };
}

function makeCountingKernel() {
  const ex = new WebAssembly.Instance(wasmModule, {}).exports;
  const counts = { parse: 0, parseEmpty: 0, ensure: 0 };
  const wrapped = {
    ...ex,
    air_style_input_ensure(bytes) {
      counts.ensure += 1;
      return ex.air_style_input_ensure(bytes);
    },
    air_style_inline_parse_css_text(ptr, len) {
      if (ptr === 0 && len === 0) counts.parseEmpty += 1;
      else counts.parse += 1;
      return ex.air_style_inline_parse_css_text(ptr, len);
    },
  };
  return { ex, counts, adapter: createInlineCoreAdapter({ exports: wrapped, memory: ex.memory }) };
}

// ---------------------------------------------------------------------------
// Independent direct-kernel reference oracle (Buffer UTF-8 + raw exports)
// ---------------------------------------------------------------------------

function refStage(ex, strings) {
  const blobs = strings.map((s) => Buffer.from(s, 'utf8'));
  let total = 0;
  const offsets = [];
  for (const b of blobs) {
    offsets.push(total);
    total = (total + b.length + 3) & ~3;
  }
  if (total === 0) return strings.map(() => ({ ptr: 0, len: 0 }));
  const base = ex.air_style_input_ensure(total) >>> 0;
  assert.notEqual(base, 0, 'reference staging failed');
  const view = new Uint8Array(ex.memory.buffer, base, total);
  return blobs.map((b, i) => {
    if (b.length === 0) return { ptr: 0, len: 0 };
    view.set(b, offsets[i]);
    return { ptr: base + offsets[i], len: b.length };
  });
}

function refReadEntries(ex) {
  const count = ex.air_style_inline_entry_count() >>> 0;
  if (count === 0) return [];
  const stride = ex.air_style_inline_entry_stride_u32() >>> 0;
  const ptr = ex.air_style_inline_entry_ptr() >>> 0;
  const poolPtr = ex.air_style_inline_text_pool_ptr() >>> 0;
  const poolLen = ex.air_style_inline_text_pool_len() >>> 0;
  const view = new DataView(ex.memory.buffer, ptr, count * stride * 4);
  const pool = Buffer.from(ex.memory.buffer, poolPtr, poolLen);
  const out = [];
  for (let i = 0; i < count; i++) {
    const base = i * stride * 4;
    const nameOff = view.getUint32(base, true);
    const nameLen = view.getUint32(base + 4, true);
    const valueOff = view.getUint32(base + 8, true);
    const valueLen = view.getUint32(base + 12, true);
    const prioOff = view.getUint32(base + 16, true);
    const prioLen = view.getUint32(base + 20, true);
    out.push([
      pool.toString('utf8', nameOff, nameOff + nameLen),
      pool.toString('utf8', valueOff, valueOff + valueLen),
      prioLen ? pool.toString('utf8', prioOff, prioOff + prioLen) : '',
    ]);
  }
  return out;
}

function refParseCssText(ex, text) {
  const bytes = Buffer.from(text, 'utf8');
  let ptr = 0;
  let len = 0;
  if (bytes.length > 0) {
    ptr = ex.air_style_input_ensure(bytes.length) >>> 0;
    assert.notEqual(ptr, 0, 'reference parse staging failed');
    new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    len = bytes.length;
  }
  const status = ex.air_style_inline_parse_css_text(ptr, len) >>> 0;
  if (status === 1) return [];
  assert.equal(status, 0, `reference parse_css_text status ${status}`);
  return refReadEntries(ex);
}

function refExpandNewProperty(ex, name, value, priority) {
  const spans = refStage(ex, [name, value, priority]);
  const clearStatus = ex.air_style_inline_parse_css_text(0, 0) >>> 0;
  assert.equal(clearStatus, 1, 'reference clear status');
  const status = ex.air_style_inline_set_property(
    spans[0].ptr, spans[0].len,
    spans[1].ptr, spans[1].len,
    spans[2].ptr, spans[2].len,
  ) >>> 0;
  if (status === 2 || status === 5) return { invalid: true, entries: [] };
  assert.equal(status, 0, `reference set_property status ${status}`);
  const entries = refReadEntries(ex);
  if (entries.length === 0) return { invalid: true, entries: [] };
  return { invalid: false, entries };
}

function refValidateLonghand(ex, name, value) {
  const spans = refStage(ex, [name, value]);
  const result = ex.air_style_inline_validate_longhand(
    spans[0].ptr, spans[0].len,
    spans[1].ptr, spans[1].len,
  ) >>> 0;
  if (result === 1) return true;
  if (result === 0) return false;
  throw new Error(`reference validate_longhand status ${result}`);
}

function refIsDynamic(ex, value) {
  const spans = refStage(ex, [value]);
  const result = ex.air_style_inline_is_dynamic(spans[0].ptr, spans[0].len) >>> 0;
  if (result === 1) return true;
  if (result === 0) return false;
  throw new Error(`reference is_dynamic status ${result}`);
}

function refSerializeEntries(ex, entries) {
  const clearStatus = ex.air_style_inline_parse_css_text(0, 0) >>> 0;
  assert.equal(clearStatus, 1, 'reference serialize clear status');
  for (const entry of entries) {
    const name = entry[0];
    const value = entry[1] === undefined || entry[1] === null ? '' : String(entry[1]);
    const priority = entry[2] === undefined || entry[2] === null ? '' : String(entry[2]);
    const spans = refStage(ex, [name, value, priority]);
    const status = ex.air_style_inline_set_property(
      spans[0].ptr, spans[0].len,
      spans[1].ptr, spans[1].len,
      spans[2].ptr, spans[2].len,
    ) >>> 0;
    if (status !== 0 && status !== 2 && status !== 5) {
      throw new Error(`reference serialize set_property status ${status}`);
    }
  }
  const status = ex.air_style_inline_serialize_entries() >>> 0;
  assert.equal(status, 0, `reference serialize_entries status ${status}`);
  const ptr = ex.air_style_inline_serialize_result_ptr() >>> 0;
  const len = ex.air_style_inline_serialize_result_len() >>> 0;
  if (len === 0) return '';
  return Buffer.from(ex.memory.buffer, ptr, len).toString('utf8');
}

// ---------------------------------------------------------------------------
// Input corpora
// ---------------------------------------------------------------------------

const CSS_CORPUS = [
  '',
  '   ',
  ';',
  'color: red',
  'color:red',
  'color: red ',
  ' COLOR : RED ',
  'color: red !important',
  'Color: Blue',
  'margin: 1px 2px',
  'margin: 1px 2px 3px 4px',
  'padding: 0',
  'border: 1px solid red',
  'border-top: 2px dashed rgba(0, 0, 0, 0.5)',
  'background: red url(a.png) no-repeat',
  'background-color: #ff00aa',
  'font-family: "Café", sans-serif',
  'font: 12px/1.5 "Noto Sans", sans-serif',
  'content: "你好世界"',
  'content: "😀"',
  '--x: var(--y)',
  '--emoji-😀: "🚀"',
  '--中文: 值',
  'color: var(--x, red)',
  'margin-top: banana; width: 12px',
  'color: red; ; ;',
  'color: red !important; color: blue',
  'margin/*c*/: 1px',
  'width: calc(100% - 2px)',
  'transform: translate(1px, 2px) rotate(45deg)',
  'flex: 1 1 0%',
  'border-radius: 1px 2px / 3px 4px',
  'grid-template-columns: repeat(2, minmax(0, 1fr))',
  'color:',
  ': red',
  'color: red; color:',
  'font-size: 12px !IMPORTANT',
];
for (let i = 0; i < 24; i++) {
  CSS_CORPUS.push(`--k${'x'.repeat(i)}: v${'😀'.repeat(i % 4)}${i}`);
}

const EXPAND_CORPUS = [
  ['margin', '1px 2px', ''],
  ['margin', 'var(--x)', 'important'],
  ['color', 'red', ''],
  ['color', 'red', 'important'],
  ['color', 'banana', ''],
  ['padding', '1px 2px 3px 4px', ''],
  ['border', '1px solid red', ''],
  ['background', 'red url(a.png) no-repeat', ''],
  ['borderTopLeftRadius', '1px 1px', ''],
  ['borderTopLeftRadius', '1px 2px 3px', ''],
  ['--custom-prop', 'value 值 😀', ''],
  ['--中文', '值', 'important'],
  ['width', 'calc(100% - 2px)', ''],
  ['font', '12px/1.5 "Noto Sans", sans-serif', ''],
  ['color', '', ''],
  ['', 'red', ''],
  ['color', 'red', 'bogus'],
  ['content', '"你好😀"', ''],
];
for (let i = 0; i < 16; i++) {
  EXPAND_CORPUS.push([`--p${'q'.repeat(i)}`, `v${'é'.repeat(i)}${i}`, '']);
}

const VALIDATE_CORPUS = [
  ['marginTop', '1px'],
  ['marginTop', 'banana'],
  ['color', 'red'],
  ['color', '#fff'],
  ['width', 'calc(100% - 1px)'],
  ['width', 'var(--w)'],
  ['fontSize', '12px'],
  ['fontSize', '12'],
  ['padding', '1px 2px'],
  ['--x', 'anything 值 😀'],
  ['', ''],
  ['color', ''],
  ['display', 'flex'],
  ['display', 'banana'],
];

const DYNAMIC_CORPUS = [
  'var(--x)',
  'red',
  '',
  'calc(1px + var(--y))',
  'env(safe-area-inset-top)',
  'attr(data-x)',
  '你好',
  '"var(--x)"',
];

const SERIALIZE_CORPUS = [
  [],
  [['color', 'red', '']],
  [['color', 'red', 'important']],
  [['margin', '1px 2px', '']],
  [['background', 'red url(a.png) no-repeat', '']],
  [['background', 'url("x y.png") center / cover no-repeat', '']],
  [['--x', 'a  b', ''], ['color', 'blue', '']],
  [['margin-top', 'banana', ''], ['width', '12px', '']],
  [['padding', '1px 2px 3px 4px', ''], ['color', 'red', 'important']],
  [['content', '"你好 😀"', ''], ['--中文', '值', '']],
  [['border', '1px solid red', ''], ['border-radius', '1px 2px', '']],
  [['color', 'red', ''], ['color', 'red', '']],
];
for (let i = 0; i < 10; i++) {
  SERIALIZE_CORPUS.push([
    [`--s${'k'.repeat(i)}`, `v${'x'.repeat(i * 3)}`, i % 2 ? 'important' : ''],
    ['color', `rgb(${i}, 0, 0)`, ''],
  ]);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('M799 parseCssText parity across varied inline CSS matches raw kernel oracle', () => {
  const k = newKernel();
  const ref = newKernel();
  for (const css of CSS_CORPUS) {
    const expected = refParseCssText(ref.ex, css);
    const actual = k.adapter.parseCssText(css);
    assert.deepEqual(actual, expected, `parseCssText mismatch for ${JSON.stringify(css)}`);
  }
  // Reverse replay hits the per-binding memo; outputs must stay identical.
  for (let i = CSS_CORPUS.length - 1; i >= 0; i--) {
    const css = CSS_CORPUS[i];
    if (css.length === 0) continue;
    assert.deepEqual(
      k.adapter.parseCssText(css),
      refParseCssText(ref.ex, css),
      `memo replay mismatch for ${JSON.stringify(css)}`,
    );
  }
  // Empty CSS text is never memoized: every call still delegates to the kernel.
  const k2 = makeCountingKernel();
  assert.deepEqual(k2.adapter.parseCssText(''), []);
  assert.deepEqual(k2.adapter.parseCssText(''), []);
  assert.equal(k2.counts.parseEmpty, 2, 'empty CSS text always delegates to the kernel');
  assert.equal(k2.counts.parse, 0);
});

test('M799 expandNewProperty / validateLonghand / isDynamic parity behaves like baseline', () => {
  const k = newKernel();
  const ref = newKernel();
  for (const [name, value, priority] of EXPAND_CORPUS) {
    const actual = k.adapter.expandNewProperty(name, value, priority);
    const expected = refExpandNewProperty(ref.ex, name, value, priority);
    assert.deepEqual(
      actual,
      expected,
      `expandNewProperty mismatch for ${JSON.stringify([name, value, priority])}`,
    );
  }
  const firstExpected = refExpandNewProperty(ref.ex, 'margin', '1px 2px', '');
  const first = k.adapter.expandNewProperty('margin', '1px 2px', '');
  first.entries[0][0] = 'polluted';
  first.invalid = true;
  const again = k.adapter.expandNewProperty('margin', '1px 2px', '');
  assert.deepEqual(again, firstExpected, 'mutation of a returned expansion never leaks into later calls');
  assert.notEqual(again, first);
  assert.notEqual(again.entries, first.entries);

  // String coercion of value/priority matches baseline (`null`/`undefined` -> '').
  assert.deepEqual(
    k.adapter.expandNewProperty('zIndex', null, undefined),
    refExpandNewProperty(ref.ex, 'zIndex', '', ''),
  );
  assert.deepEqual(
    k.adapter.expandNewProperty('opacity', 0.5, ''),
    refExpandNewProperty(ref.ex, 'opacity', '0.5', ''),
  );
  assert.throws(
    () => k.adapter.expandNewProperty(42, 'red', ''),
    (err) => err instanceof InlineCoreAdapterError
      && err.code === INLINE_CORE_ADAPTER_ERROR.INVALID_INPUT
      && err.message === 'expandNewProperty name must be a string',
    'non-string name stays INVALID_INPUT',
  );

  for (const [name, value] of VALIDATE_CORPUS) {
    assert.equal(
      k.adapter.validateLonghand(name, value),
      refValidateLonghand(ref.ex, name, value),
      `validateLonghand mismatch for ${name}=${value}`,
    );
  }
  assert.equal(k.adapter.validateLonghand(null, undefined), refValidateLonghand(ref.ex, '', ''));
  for (const value of DYNAMIC_CORPUS) {
    assert.equal(
      k.adapter.isDynamic(value),
      refIsDynamic(ref.ex, value),
      `isDynamic mismatch for ${JSON.stringify(value)}`,
    );
  }
  assert.equal(k.adapter.isDynamic(null), refIsDynamic(ref.ex, ''));
});

test('M799 serializeEntries parity matches raw kernel oracle (shorthand, unicode, invalid, coercion)', () => {
  const k = newKernel();
  const ref = newKernel();
  for (const entries of SERIALIZE_CORPUS) {
    const actual = k.adapter.serializeEntries(entries);
    const expected = refSerializeEntries(ref.ex, entries);
    assert.equal(actual, expected, `serializeEntries mismatch for ${JSON.stringify(entries)}`);
  }
  // No-arg form serializes the current kernel state left by the previous call.
  const last = SERIALIZE_CORPUS[SERIALIZE_CORPUS.length - 1];
  k.adapter.serializeEntries(last);
  assert.equal(k.adapter.serializeEntries(), refSerializeEntries(ref.ex, last));
  // Value/priority coercion parity.
  assert.equal(
    k.adapter.serializeEntries([['--coerce', 12, null], ['z-index', 5, 'important']]),
    refSerializeEntries(ref.ex, [['--coerce', 12, null], ['z-index', 5, 'important']]),
  );
  assert.throws(
    () => k.adapter.serializeEntries('nope'),
    (err) => err instanceof InlineCoreAdapterError
      && err.code === INLINE_CORE_ADAPTER_ERROR.INVALID_INPUT
      && err.message === 'serializeEntries entries must be an array of [name, value, priority] triples',
  );
  assert.throws(
    () => k.adapter.serializeEntries([['color', 'red', ''], 'bad']),
    (err) => err instanceof InlineCoreAdapterError
      && err.code === INLINE_CORE_ADAPTER_ERROR.INVALID_INPUT
      && err.message === 'serializeEntries entries must be an array of [name, value, priority] triples',
  );
  assert.throws(
    () => k.adapter.serializeEntries([['color', 'red', ''], [42, 'red', '']]),
    (err) => err instanceof InlineCoreAdapterError
      && err.code === INLINE_CORE_ADAPTER_ERROR.INVALID_INPUT
      && err.message === 'serializeEntries entry name must be a string',
  );
});

test('M799 scratch staging parity across lengths, multibyte text, and UTF-8 error ordering', () => {
  const k = newKernel();
  const ref = newKernel();
  const samples = [];
  for (let i = 0; i < 20; i++) {
    samples.push(`--v${i}: ${'a'.repeat(i)}${'é'.repeat(i % 3)}${'😀'.repeat(i % 2)}`);
  }
  samples.push(`content: "${'你'.repeat(40)}"`, `--big: ${'z'.repeat(2048)}`);
  for (const css of samples) {
    assert.deepEqual(k.adapter.parseCssText(css), refParseCssText(ref.ex, css), `mismatch ${css}`);
  }
  for (const s of ['x\ud800y', 'ab\ud800', 'a\udc00b', '\udc00']) {
    const calls = [
      (a) => a.parseCssText(s),
      (a) => a.expandNewProperty('color', s, ''),
      (a) => a.expandNewProperty(s, 'red', ''),
      (a) => a.validateLonghand('color', s),
      (a) => a.isDynamic(s),
      (a) => a.serializeEntries([['color', s, '']]),
    ];
    for (const call of calls) {
      assert.throws(() => call(k.adapter), (err) => {
        assert.ok(err instanceof InlineCoreAdapterError, 'typed error');
        assert.equal(err.code, INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8);
        return true;
      });
    }
  }
  // Encode-before-kernel ordering: bad UTF-8 on expand leaves prior kernel state untouched.
  assert.equal(
    k.adapter.serializeEntries([['color', 'red', '']]),
    refSerializeEntries(ref.ex, [['color', 'red', '']]),
  );
  assert.throws(
    () => k.adapter.expandNewProperty('margin', '1px \ud800', ''),
    (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8,
  );
  assert.equal(
    k.adapter.serializeEntries(),
    refSerializeEntries(ref.ex, [['color', 'red', '']]),
    'kernel state preserved after invalid-UTF-8 expand failure',
  );
});

test('M799 parse memo is per binding (WeakMap): hits skip kernel, mutation isolated, dispose fails closed', () => {
  const one = makeCountingKernel();
  const css = 'margin: 1px 2px; color: red !important; --x: var(--y)';
  const first = one.adapter.parseCssText(css);
  assert.equal(one.counts.parse, 1);
  assert.equal(one.counts.ensure, 1);
  // Caller mutation of the cache-miss result must not poison the memo.
  const reference = refParseCssText(newKernel().ex, css);
  assert.deepEqual(first, reference);
  first[0][0] = 'polluted';
  first[0][1] = 'polluted';
  first.push(['extra', 'x', '']);

  const second = one.adapter.parseCssText(css);
  assert.equal(one.counts.parse, 1, 'repeat parse served by per-binding memo');
  assert.equal(one.counts.ensure, 1, 'memo hit skips staging ensure');
  assert.deepEqual(second, reference, 'caller mutation did not pollute the memo');
  for (let i = 0; i < second.length; i++) {
    assert.notEqual(second[i], first[i], `entry ${i} is a fresh array`);
  }
  // Kernel thread-local state clobbered by another parse does not corrupt memo hits.
  one.adapter.parseCssText('padding: 9px');
  assert.equal(one.counts.parse, 2);
  assert.deepEqual(one.adapter.parseCssText(css), reference);
  assert.equal(one.counts.parse, 2, 'memo hit after unrelated kernel state change');

  const two = makeCountingKernel();
  const third = two.adapter.parseCssText(css);
  assert.equal(two.counts.parse, 1, 'different binding does not reuse another binding memo');
  assert.deepEqual(third, reference);
  one.adapter.parseCssText(css);
  assert.equal(one.counts.parse, 2, 'first binding memo intact after second binding parsed same text');

  const adapter2 = createInlineCoreAdapter({ exports: one.adapter.exports, memory: one.adapter.memory });
  assert.deepEqual(adapter2.parseCssText(css), reference, 'adapter on same binding shares the memo');
  assert.equal(one.counts.parse, 2);
  one.adapter.dispose();
  assert.throws(
    () => one.adapter.parseCssText(css),
    (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.DISPOSED,
    'disposed adapter fails closed even for cached text',
  );
  assert.equal(one.counts.parse, 2, 'disposed call did not enter the kernel');
  assert.deepEqual(adapter2.parseCssText(css), reference, 'live adapter on same binding still memo-hits');
});

test('M799 parse memo keeps FIFO-512 bound per binding and evicted keys re-enter the kernel', () => {
  const k = makeCountingKernel();
  const total = 600;
  for (let i = 0; i < total; i++) {
    const entries = k.adapter.parseCssText(`--k${i}: v${i}`);
    assert.equal(entries.length, 1);
    assert.equal(entries[0][0], `--k${i}`);
    assert.equal(entries[0][1], `v${i}`);
  }
  assert.equal(k.counts.parse, total);
  k.adapter.parseCssText(`--k${total - 1}: v${total - 1}`);
  k.adapter.parseCssText('--k88: v88');
  assert.equal(k.counts.parse, total, 'most recent and oldest retained keys memo-hit');
  k.adapter.parseCssText('--k87: v87');
  assert.equal(k.counts.parse, total + 1, 'evicted key 87 re-enters the kernel and evicts key 88');
  k.adapter.parseCssText('--k89: v89');
  assert.equal(k.counts.parse, total + 1, 'key 89 is still retained');
  k.adapter.parseCssText('--k88: v88');
  assert.equal(k.counts.parse, total + 2, 'key 88 was evicted by the new insert');
});

test('M799 kernel failures are never memoized and error details stay baseline-compatible', () => {
  const ex = new WebAssembly.Instance(wasmModule, {}).exports;
  let calls = 0;
  const failing = {
    ...ex,
    air_style_inline_parse_css_text(ptr, len) {
      if (ptr !== 0 || len !== 0) calls += 1;
      return 7;
    },
  };
  const adapter = createInlineCoreAdapter({ exports: failing, memory: ex.memory });
  for (let i = 0; i < 2; i++) {
    assert.throws(() => adapter.parseCssText('border-top: 1px solid red'), (err) => {
      assert.ok(err instanceof InlineCoreAdapterError);
      assert.equal(err.code, INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR);
      assert.equal(err.operation, 'parse_css_text');
      assert.equal(err.kernelStatus, 7);
      return true;
    });
  }
  assert.equal(calls, 2, 'each failing parse re-enters the kernel');
});

test('M799 provider resolution caches one adapter per binding object and caches failed bindings', () => {
  const previous = getInlineCoreAdapterProvider();
  try {
    const ex = new WebAssembly.Instance(wasmModule, {}).exports;
    const binding = { exports: ex, memory: ex.memory };
    setInlineCoreAdapterProvider(() => binding);
    const a1 = resolveInlineCoreAdapter();
    const a2 = resolveInlineCoreAdapter();
    assert.ok(a1 && a2);
    assert.equal(a1, a2, 'same binding object yields the cached adapter');
    assert.deepEqual(a1.parseCssText('color: red'), [['color', 'red', '']]);

    setInlineCoreAdapterProvider(binding);
    assert.equal(resolveInlineCoreAdapter(), a1, 'direct binding provider resolves to the cached adapter');

    const badBinding = { exports: { ...ex, air_style_inline_is_dynamic: undefined }, memory: ex.memory };
    setInlineCoreAdapterProvider(() => badBinding);
    let firstErr = null;
    try {
      resolveInlineCoreAdapter();
    } catch (err) {
      firstErr = err;
    }
    assert.ok(firstErr instanceof InlineCoreAdapterError);
    assert.equal(firstErr.code, INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS);
    let secondErr = null;
    try {
      resolveInlineCoreAdapter();
    } catch (err) {
      secondErr = err;
    }
    assert.equal(secondErr, firstErr, 'failed binding resolution rethrows the cached error');

    setInlineCoreAdapterProvider(null);
    assert.equal(resolveInlineCoreAdapter(), null);
  } finally {
    setInlineCoreAdapterProvider(previous);
  }
});
