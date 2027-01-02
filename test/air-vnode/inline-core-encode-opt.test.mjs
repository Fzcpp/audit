/**
 * INLINEENCODE hot-path correctness tests for `src/air-vnode/inline-core-adapter.mjs`.
 *
 * Pure Node tests (no browser, no cargo, no wall-clock thresholds):
 *   - staged UTF-8 bytes, span pointers/lengths and kernel results match an
 *     independent Buffer (UTF-8) + raw-export reference across 1/2/3-span
 *     shapes, alignment boundaries and non-ASCII text, on both cold misses and
 *     warm encode-cache hits (including a cache sized to force wrap-around);
 *   - FIFO eviction with the O(1) ring queue + head cursor evicts exactly the
 *     oldest inserted entries in insertion order (never an entry a hit touched),
 *     respects entry and byte budgets, never aliases entries across wrap or
 *     clear(), and reports exact occupancy/counters;
 *   - `decodeAsciiRun` (16-byte unrolled ASCII runs + tail) and `decodeUtf8Range`
 *     decode exact strings and reject malformed UTF-8 fail-closed with typed
 *     MALFORMED_OUTPUT errors, including spans with mixed ASCII/multibyte runs
 *     and non-zero pool offsets;
 *   - lone surrogates fail closed with INVALID_UTF8 and never insert into the
 *     encode cache, and module export surface stays exact.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as adapterModule from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  INLINE_CORE_ADAPTER_ERROR,
  INLINE_CORE_REQUIRED_EXPORTS,
  InlineCoreAdapterError,
  clearInlineCoreAdapterEncodeCache,
  createInlineCoreAdapter,
  getInlineCoreAdapterEncodeCacheStats,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const WASM_MODULE = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));

function newKernelInstance() {
  return new WebAssembly.Instance(WASM_MODULE, {}).exports;
}

/** Recording wrapper that captures every span passed to the kernel exports. */
function makeTracingKernel() {
  const ex = newKernelInstance();
  const calls = [];
  const span = (ptr, len) => ({
    ptr: len > 0 ? ptr >>> 0 : 0,
    len: len >>> 0,
    bytes: len > 0 ? Buffer.from(new Uint8Array(ex.memory.buffer, ptr, len)) : Buffer.alloc(0),
  });
  const wrapped = {
    ...ex,
    air_style_inline_parse_css_text(ptr, len) {
      calls.push({ fn: 'parse_css_text', spans: [span(ptr, len)] });
      return ex.air_style_inline_parse_css_text(ptr, len) >>> 0;
    },
    air_style_inline_set_property(np, nl, vp, vl, pp, pl) {
      calls.push({
        fn: 'set_property',
        spans: [span(np, nl), span(vp, vl), span(pp, pl)],
      });
      return ex.air_style_inline_set_property(np, nl, vp, vl, pp, pl) >>> 0;
    },
    air_style_inline_validate_longhand(np, nl, vp, vl) {
      calls.push({ fn: 'validate_longhand', spans: [span(np, nl), span(vp, vl)] });
      return ex.air_style_inline_validate_longhand(np, nl, vp, vl) >>> 0;
    },
    air_style_inline_is_dynamic(p, l) {
      calls.push({ fn: 'is_dynamic', spans: [span(p, l)] });
      return ex.air_style_inline_is_dynamic(p, l) >>> 0;
    },
  };
  return {
    ex,
    calls,
    adapter: createInlineCoreAdapter({ exports: wrapped, memory: ex.memory }),
  };
}

// ---------------------------------------------------------------------------
// Independent Buffer-based UTF-8 reference oracle
// ---------------------------------------------------------------------------

function refStageSpans(ex, strings) {
  const parts = strings.map((s) => Buffer.from(s, 'utf8'));
  const offsets = [];
  let total = 0;
  for (const b of parts) {
    offsets.push(total);
    total = (total + b.length + 3) & ~3;
  }
  const base = total > 0 ? ex.air_style_input_ensure(total) >>> 0 : 0;
  const view = total > 0 ? new Uint8Array(ex.memory.buffer, base, total) : null;
  return parts.map((b, i) => {
    if (b.length === 0) return { ptr: 0, len: 0, bytes: Buffer.alloc(0) };
    view.set(b, offsets[i]);
    return { ptr: base + offsets[i], len: b.length, bytes: Buffer.from(b) };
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
    const b = i * stride * 4;
    const no = view.getUint32(b, true);
    const nl = view.getUint32(b + 4, true);
    const vo = view.getUint32(b + 8, true);
    const vl = view.getUint32(b + 12, true);
    const po = view.getUint32(b + 16, true);
    const pl = view.getUint32(b + 20, true);
    out.push([
      pool.toString('utf8', no, no + nl),
      pool.toString('utf8', vo, vo + vl),
      pl > 0 ? pool.toString('utf8', po, po + pl) : '',
    ]);
  }
  return out;
}

function refParse(ex, css) {
  const bytes = Buffer.from(css, 'utf8');
  let ptr = 0;
  if (bytes.length > 0) {
    ptr = ex.air_style_input_ensure(bytes.length) >>> 0;
    new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  }
  const status = ex.air_style_inline_parse_css_text(ptr, bytes.length) >>> 0;
  if (status === 1) return [];
  assert.equal(status, 0);
  return refReadEntries(ex);
}

function refExpand(ex, name, value, priority) {
  const s = refStageSpans(ex, [name, value, priority]);
  assert.equal(ex.air_style_inline_parse_css_text(0, 0) >>> 0, 1);
  const st = ex.air_style_inline_set_property(
    s[0].ptr, s[0].len, s[1].ptr, s[1].len, s[2].ptr, s[2].len,
  ) >>> 0;
  if (st === 2 || st === 5) return { invalid: true, entries: [] };
  assert.equal(st, 0);
  const entries = refReadEntries(ex);
  return entries.length === 0 ? { invalid: true, entries: [] } : { invalid: false, entries };
}

function refValidate(ex, name, value) {
  const s = refStageSpans(ex, [name, value]);
  const r = ex.air_style_inline_validate_longhand(s[0].ptr, s[0].len, s[1].ptr, s[1].len) >>> 0;
  return r === 1;
}

function refDynamic(ex, value) {
  const s = refStageSpans(ex, [value]);
  const r = ex.air_style_inline_is_dynamic(s[0].ptr, s[0].len) >>> 0;
  return r === 1;
}

// ---------------------------------------------------------------------------
// Mock core for pure decodeUtf8Range / decodeAsciiRun verification
// ---------------------------------------------------------------------------

function makePoolMockKernel() {
  const mem = new WebAssembly.Memory({ initial: 2, maximum: 16 });
  const state = {
    entries: [],
    poolBytes: new Uint8Array(0),
    entryPtr: 1024,
    poolPtr: 64 * 1024,
  };
  const writePool = () => {
    const chunks = [];
    const meta = [];
    for (const [name, value, prio] of state.entries) {
      const nb = Buffer.from(name, 'utf8');
      const vb = Buffer.from(value, 'utf8');
      const pb = Buffer.from(prio, 'utf8');
      const no = chunks.reduce((acc, c) => acc + c.length, 0);
      chunks.push(nb);
      const vo = no + nb.length;
      chunks.push(vb);
      const po = vo + vb.length;
      chunks.push(pb);
      meta.push([no, nb.length, vo, vb.length, po, pb.length, (prio ? 1 : 0) | (name.startsWith('--') ? 2 : 0), 0]);
    }
    const total = chunks.reduce((acc, c) => acc + c.length, 0);
    const all = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { all.set(c, off); off += c.length; }
    state.poolBytes = all;
    new Uint8Array(mem.buffer, state.poolPtr, total).set(all);
    const dv = new DataView(mem.buffer);
    for (let i = 0; i < meta.length; i++) {
      for (let k = 0; k < 8; k++) dv.setUint32(state.entryPtr + i * 32 + k * 4, meta[i][k], true);
    }
  };
  const ex = {
    memory: mem,
    air_style_input_ensure: () => 512,
    air_style_inline_abi_version: () => 1,
    air_style_inline_parse_css_text: () => (state.entries.length > 0 ? 0 : 1),
    air_style_inline_set_property: () => 0,
    air_style_inline_validate_longhand: () => 1,
    air_style_inline_is_dynamic: () => 0,
    air_style_inline_entry_count: () => state.entries.length,
    air_style_inline_entry_stride_u32: () => 8,
    air_style_inline_entry_ptr: () => (state.entries.length > 0 ? state.entryPtr : 0),
    air_style_inline_text_pool_ptr: () => (state.poolBytes.length > 0 ? state.poolPtr : 0),
    air_style_inline_text_pool_len: () => state.poolBytes.length,
    air_style_inline_error_code: () => 0,
  };
  return {
    ex,
    state,
    writePool,
    adapter: createInlineCoreAdapter({ exports: ex, memory: mem }),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('INLINEENCODE module export surface is unchanged', () => {
  assert.deepEqual(Object.keys(adapterModule).sort(), [
    'INLINE_CORE_ADAPTER_ABI_VERSION',
    'INLINE_CORE_ADAPTER_ERROR',
    'INLINE_CORE_ADAPTER_NAME',
    'INLINE_CORE_REQUIRED_EXPORTS',
    'InlineCoreAdapterError',
    'clearInlineCoreAdapterEncodeCache',
    'createInlineCoreAdapter',
    'getInlineCoreAdapterEncodeCacheStats',
    'getInlineCoreAdapterProvider',
    'resolveInlineCoreAdapter',
    'setInlineCoreAdapterProvider',
  ]);
});

test('INLINEENCODE encodeSpans staged bytes, lengths and returns match Buffer oracle on misses and warm hits', () => {
  clearInlineCoreAdapterEncodeCache();
  const k = makeTracingKernel();
  const ref = newKernelInstance();

  const pairs = [
    ['color', 'red'],
    ['marginTop', '12px'],
    ['--theme-bg', 'url("https://example.com/img.png?a=1&b=2")'],
    ['fontFamily', '"Café 中文 😀", sans-serif'],
    ['content', '"🚀🎨✨"'],
    ['', 'value-with-empty-name'],
    ['name-without-value', ''],
    ['a', 'b'],
    ['ab', 'cd'],
    ['abc', 'defg'],
    ['abcd', 'efghi'],
  ];
  const singles = [
    'var(--x)',
    'var(--y, calc(100% - 2px))',
    '',
    'a',
    'ab',
    'abc',
    'abcd',
    '你好',
    '😀🚀',
    'background: url(data:image/svg+xml;utf8,<svg%20xmlns="http://www.w3.org/2000/svg"/>)',
  ];
  const triples = [
    ['color', 'red', 'important'],
    ['margin', '1px 2px 3px 4px', ''],
    ['--custom', '值 😀 100%', 'important'],
    ['', '', ''],
    ['color', '', 'important'],
    ['background', 'url(a.png) no-repeat', 'important'],
    ['border-radius', '1px 2px / 3px 4px', ''],
  ];

  // 3 passes: pass 0 cold misses, passes 1..2 encode-cache hits.
  for (let pass = 0; pass < 3; pass++) {
    for (const [n, v] of pairs) {
      k.calls.length = 0;
      const got = k.adapter.validateLonghand(n, v);
      const want = refValidate(ref.ex ?? ref, n, v);
      assert.equal(got, want, `validateLonghand(${JSON.stringify(n)}, ${JSON.stringify(v)}) pass ${pass}`);
      const call = k.calls.find((c) => c.fn === 'validate_longhand');
      assert.ok(call);
      for (let i = 0; i < 2; i++) {
        const expected = Buffer.from(i === 0 ? n : v, 'utf8');
        assert.equal(call.spans[i].len, expected.length);
        assert.deepEqual(call.spans[i].bytes, expected);
        if (expected.length > 0) assert.equal(call.spans[i].ptr % 4, 0, '4-byte aligned span');
      }
      if (n.length > 0 && v.length > 0) {
        assert.equal(call.spans[1].ptr - call.spans[0].ptr, (call.spans[0].len + 3) & ~3);
      }
    }
    for (const v of singles) {
      k.calls.length = 0;
      assert.equal(k.adapter.isDynamic(v), refDynamic(ref, v));
      const call = k.calls.find((c) => c.fn === 'is_dynamic');
      assert.ok(call);
      const expected = Buffer.from(v, 'utf8');
      assert.equal(call.spans[0].len, expected.length);
      assert.deepEqual(call.spans[0].bytes, expected);
      if (expected.length > 0) assert.equal(call.spans[0].ptr % 4, 0);
    }
    for (const [n, v, p] of triples) {
      k.calls.length = 0;
      assert.deepEqual(
        k.adapter.expandNewProperty(n, v, p),
        refExpand(ref, n, v, p),
      );
      const call = k.calls.find((c) => c.fn === 'set_property');
      assert.ok(call);
      const inputs = [n, v, p];
      for (let i = 0; i < 3; i++) {
        const expected = Buffer.from(inputs[i], 'utf8');
        assert.equal(call.spans[i].len, expected.length);
        assert.deepEqual(call.spans[i].bytes, expected);
      }
    }
    for (const css of [
      '',
      '   ',
      'color: red; margin: 1px 2px',
      'content: "中文 😀"; font-family: "Café", sans-serif',
      'width: calc(100% - 2px) !important; --x: var(--y)',
    ]) {
      const callsBefore = k.calls.length;
      const got = k.adapter.parseCssText(css);
      const want = refParse(ref, css);
      assert.deepEqual(got, want, `parseCssText ${JSON.stringify(css)} pass ${pass}`);
      if (css.trim().length > 0) {
        const freshCalls = k.calls.slice(callsBefore).filter((c) => c.fn === 'parse_css_text');
        // Parse may hit per-binding result memo; when it staged, verify exact bytes.
        for (const call of freshCalls) {
          assert.deepEqual(call.spans[0].bytes, Buffer.from(css, 'utf8'));
        }
      }
    }
  }

  const stats = getInlineCoreAdapterEncodeCacheStats();
  assert.ok(stats.hits > 0, 'warm passes hit the encode cache');
  assert.equal(stats.entries, stats.stores, 'no eviction occurred for small corpus');
  clearInlineCoreAdapterEncodeCache();
});

test('INLINEENCODE FIFO ring eviction evicts oldest inserted entries in exact order across head wrap-around', () => {
  clearInlineCoreAdapterEncodeCache();
  const k = makeTracingKernel();
  const stats0 = getInlineCoreAdapterEncodeCacheStats();
  const limit = stats0.entryLimit;
  assert.ok(limit > 0);

  // Insert `limit` unique single-span keys; none evicted yet.
  for (let i = 0; i < limit; i++) {
    k.adapter.isDynamic(`single-${i}`);
  }
  let s = getInlineCoreAdapterEncodeCacheStats();
  assert.equal(s.entries, limit);
  assert.equal(s.evictions, 0);
  assert.equal(s.misses, limit);

  // Touch keys 10..20 (hits must NOT move FIFO insertion order).
  for (let i = 10; i <= 20; i++) k.adapter.isDynamic(`single-${i}`);
  s = getInlineCoreAdapterEncodeCacheStats();
  assert.equal(s.entries, limit);
  assert.equal(s.evictions, 0);

  // Insert keys `limit` .. `limit + limit - 1` -> wraps head through 0 at least once.
  for (let i = limit; i < limit * 2; i++) {
    k.adapter.isDynamic(`single-${i}`);
    const cur = getInlineCoreAdapterEncodeCacheStats();
    assert.equal(cur.entries, limit, `entries stay at limit after inserting ${i}`);
    assert.ok(cur.evictions >= i - limit + 1);
  }
  s = getInlineCoreAdapterEncodeCacheStats();
  assert.equal(s.entries, limit);
  assert.equal(s.evictions, limit, 'exactly the first `limit` oldest entries were evicted');

  // Keys 0..limit-1 are gone (evicted in exact FIFO order despite hits on 10..20);
  // keys `limit`..`2*limit-1` are still cached.
  for (let i = 0; i < limit; i++) {
    const beforeMisses = getInlineCoreAdapterEncodeCacheStats().misses;
    k.adapter.isDynamic(`single-${i}`);
    assert.equal(getInlineCoreAdapterEncodeCacheStats().misses - beforeMisses, 1, `key ${i} was evicted`);
  }
  // Those re-inserts evicted the next oldest originals (`single-limit`..`single-2*limit-1`).
  for (let i = limit; i < limit * 2; i++) {
    const beforeMisses = getInlineCoreAdapterEncodeCacheStats().misses;
    k.adapter.isDynamic(`single-${i}`);
    assert.equal(getInlineCoreAdapterEncodeCacheStats().misses - beforeMisses, 1, `re-inserted FIFO order evicted key ${i}`);
  }

  // Arity separation in FIFO eviction: 1/2/3-span entries coexist and evict cleanly.
  clearInlineCoreAdapterEncodeCache();
  for (let i = 0; i < limit + 7; i++) {
    k.adapter.isDynamic(`arity1-${i % 97}`);
    k.adapter.validateLonghand('width', `px-${i}`);
    k.adapter.expandNewProperty('margin', `${i}px`, i % 2 ? 'important' : '');
  }
  s = getInlineCoreAdapterEncodeCacheStats();
  assert.ok(s.entries <= s.entryLimit, 'entry count bounded');
  assert.ok(s.bytes <= s.byteLimit, 'byte count bounded');
  assert.ok(s.evictions > 0, 'mixed arity evictions occurred');
  // Values are still exact for everything in cache (sample a recent key).
  const ref = newKernelInstance();
  assert.equal(k.adapter.validateLonghand('width', `px-${limit + 6}`), refValidate(ref, 'width', `px-${limit + 6}`));

  // clear() mid-epoch must fully reset head cursor and ring occupancy.
  clearInlineCoreAdapterEncodeCache();
  s = getInlineCoreAdapterEncodeCacheStats();
  assert.equal(s.entries, 0);
  assert.equal(s.bytes, 0);
  assert.equal(s.evictions, 0);
  for (let i = 0; i < limit * 2 + 5; i++) {
    k.adapter.isDynamic(`post-clear-${i}`);
  }
  s = getInlineCoreAdapterEncodeCacheStats();
  assert.equal(s.entries, limit, 'post-clear ring wraps cleanly back to capacity');
  assert.equal(s.evictions, limit + 5, 'post-clear evictions counted exactly');
  clearInlineCoreAdapterEncodeCache();
});

test('INLINEENCODE byte-budget eviction frees ring slots and never double-counts bytes', () => {
  clearInlineCoreAdapterEncodeCache();
  const k = makeTracingKernel();
  const ref = newKernelInstance();
  const big = 'x'.repeat(64 * 1024); // 64 KiB per entry; ~32 entries fill 2 MiB byte budget
  const limit = getInlineCoreAdapterEncodeCacheStats().entryLimit;
  const rounds = limit + 40;
  for (let i = 0; i < rounds; i++) {
    const v = `${big}-${i}`;
    assert.equal(k.adapter.isDynamic(v), refDynamic(ref, v));
    const s = getInlineCoreAdapterEncodeCacheStats();
    assert.ok(s.bytes <= s.byteLimit, `bytes ${s.bytes} <= byteLimit ${s.byteLimit}`);
    assert.ok(s.entries < s.entryLimit, 'byte budget binds before entry budget');
    assert.ok(s.bytes >= 0, 'byte accounting never goes negative');
  }
  const s = getInlineCoreAdapterEncodeCacheStats();
  assert.ok(s.evictions > 0, 'byte-budget evictions happened');
  assert.equal(s.entries, Math.floor(s.byteLimit / big.length) - 1, 'exact resident entry count for uniform byte sizes');
  clearInlineCoreAdapterEncodeCache();
});

test('INLINEENCODE lone surrogates fail closed with INVALID_UTF8 and never touch cache or staging', () => {
  clearInlineCoreAdapterEncodeCache();
  const k = makeTracingKernel();
  const badSamples = ['\ud800', '\udc00', 'ok\ud800tail', 'ok\udc00tail', 'ab\ud800', '\udfff'];
  for (const bad of badSamples) {
    const nonClearCases = [
      () => k.adapter.parseCssText(bad),
      () => k.adapter.isDynamic(bad),
      () => k.adapter.validateLonghand('color', bad),
      () => k.adapter.validateLonghand(bad, 'red'),
      () => k.adapter.expandNewProperty(bad, 'red', ''),
    ];
    for (const fn of nonClearCases) {
      const beforeCalls = k.calls.length;
      assert.throws(fn, (err) => {
        assert.ok(err instanceof InlineCoreAdapterError);
        assert.equal(err.code, INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8);
        return true;
      });
      assert.equal(k.calls.length, beforeCalls, 'lone-surrogate failure never reaches kernel');
    }
    const clearFirstCases = [
      () => k.adapter.expandNewProperty('color', bad, ''),
      () => k.adapter.expandNewProperty('color', 'red', bad),
      () => k.adapter.serializeEntries([['color', bad, '']]),
    ];
    for (const fn of clearFirstCases) {
      const beforeCalls = k.calls.length;
      assert.throws(fn, (err) => {
        assert.ok(err instanceof InlineCoreAdapterError);
        assert.equal(err.code, INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8);
        return true;
      });
      assert.ok(
        k.calls.slice(beforeCalls).every((c) => c.fn === 'parse_css_text' && c.spans[0].len === 0),
        'only the pre-encode kernel clear may run before encodeSpans throws',
      );
    }
  }
  const s = getInlineCoreAdapterEncodeCacheStats();
  assert.equal(s.entries, 0);
  assert.equal(s.stores, 0);
  clearInlineCoreAdapterEncodeCache();
});

test('INLINEENCODE decodeAsciiRun + decodeUtf8Range decode exact ASCII/multibyte strings across boundaries', () => {
  const k = makePoolMockKernel();
  const asciiSamples = [
    'a',
    'ab',
    'abc',
    'abcd',
    'abcde',
    'abcdefghijklmno',
    'abcdefghijklmnop',
    'abcdefghijklmnopq',
    '0123456789abcdef'.repeat(15) + 'Z',
    '0123456789abcdef'.repeat(20),
    'font-family',
    'rgba(12, 34, 56, 0.75)',
    'calc(100% - var(--spacing-xl, 2.5rem))',
    'v',
  ];
  const mixedSamples = [
    '中文 café 😀 ümlaut αβγ 🚀🎨',
    `${'a'.repeat(16)}中文${'b'.repeat(17)}😀${'c'.repeat(31)}`,
    `${'x'.repeat(255)}é${'y'.repeat(15)}中`,
    `${'z'.repeat(4095)}🚀`,
  ].map((s) => (s.length > 0 ? s : 'v'));
  const priorities = ['', 'important'];

  for (let idx = 0; idx < asciiSamples.length + mixedSamples.length; idx++) {
    const value = idx < asciiSamples.length ? asciiSamples[idx] : mixedSamples[idx - asciiSamples.length];
    const prio = priorities[idx % priorities.length];
    k.state.entries = [[`--prop${idx}-width`, value, prio]];
    k.writePool();
    // parseCssText on non-empty unique text stages then decodes pool entries.
    const css = `--v${idx}: ${idx};`;
    const got = k.adapter.parseCssText(css);
    assert.deepEqual(got, [[`--prop${idx}-width`, value, prio]]);
  }

  // Non-zero pool offsets with non-4-aligned name lengths exercise unaligned start indices.
  k.state.entries = [
    ['color', 'red', ''],
    ['--x', 'a'.repeat(19), 'important'],
    ['--y', `${'q'.repeat(16)}中${'w'.repeat(16)}`, ''],
  ];
  k.writePool();
  const entries = k.adapter.parseCssText('color: red');
  assert.deepEqual(entries, [
    ['color', 'red', ''],
    ['--x', 'a'.repeat(19), 'important'],
    ['--y', `${'q'.repeat(16)}中${'w'.repeat(16)}`, ''],
  ]);
});

test('INLINEENCODE decodeUtf8Range fails closed with MALFORMED_OUTPUT on malformed kernel pool bytes', () => {
  const k = makePoolMockKernel();
  const badByteSequences = [
    [0xff], // invalid lead byte
    [0x80], // bare continuation byte
    [0xc3], // truncated 2-byte sequence
    [0xe4, 0xb8], // truncated 3-byte sequence
    [0xf0, 0x9f, 0x98], // truncated 4-byte sequence
    [0xc0, 0x80], // overlong encoding
    [0xed, 0xa0, 0x80], // UTF-8 encoded surrogate U+D800
    [0xc3, 0x28], // invalid continuation byte
    [0xf4, 0x90, 0x80, 0x80], // above U+10FFFF
  ];
  for (const seq of badByteSequences) {
    k.state.entries = [['color', 'red', '']];
    k.writePool();
    // Overwrite value bytes in the pool with the malformed sequence.
    const valueOff = 5; // after 'color'
    const poolBase = k.state.poolPtr;
    for (let i = 0; i < seq.length; i++) {
      new Uint8Array(k.ex.memory.buffer)[poolBase + valueOff + i] = seq[i];
    }
    // Keep valueLen equal to seq.length.
    const dv = new DataView(k.ex.memory.buffer);
    dv.setUint32(k.state.entryPtr + 12, seq.length, true);
    // Use fresh text so the parse result cache is bypassed and readEntries runs.
    assert.throws(
      () => k.adapter.parseCssText(`color: ${Math.random()}; --u: ${seq.length};`),
      (err) => {
        assert.ok(err instanceof InlineCoreAdapterError);
        assert.equal(err.code, INLINE_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT);
        return true;
      },
    );
  }
});

test('INLINEENCODE source stays pure browser-safe ESM with no TextEncoder or node: imports', () => {
  const src = readFileSync(
    fileURLToPath(new URL('../../src/air-vnode/inline-core-adapter.mjs', import.meta.url)),
    'utf8',
  ).replace(/\r\n?/g, '\n');
  const stripNoise = (t) => t
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  const code = stripNoise(src);
  assert.doesNotMatch(code, /\bTextEncoder\b/);
  assert.doesNotMatch(code, /\bTextDecoder\b/);
  assert.doesNotMatch(src, /from\s+['"]node:/);
  assert.doesNotMatch(src, /\beval\s*\(|new\s+Function\s*\(/);
  assert.equal(INLINE_CORE_REQUIRED_EXPORTS.length, 12);
});
