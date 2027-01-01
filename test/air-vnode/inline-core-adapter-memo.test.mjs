/**
 * INLINEDECODEMEMO differential and memory-safety tests for the inline style
 * UTF-8 encode / triple-assembly memo in `src/air-vnode/inline-core-adapter.mjs`.
 *
 * Pure Node tests against the committed unified core wasm
 * (`crates/audit-core/dist/audit_core.wasm`). Coverage:
 *   - ASCII, CJK, emoji (surrogate pairs), lone surrogates (fail-closed
 *     INVALID_UTF8 with no kernel side effects and no cache poisoning),
 *     percent / calc / var / url strings, CSS-wide / important values;
 *   - long strings crossing the scratch resize boundary (64 KiB retain cap)
 *     and the per-entry encode-cache byte budget;
 *   - repeated tuples vs the baseline uncached encodeSpans implementation
 *     (copied verbatim from `audit-tower-base` encodeIntoScratch/encodeSpans):
 *     identical staged bytes and identical WASM arguments on every call;
 *   - byte-verified staged input inside recording export wrappers for
 *     `air_style_inline_parse_css_text` / `set_property` / `validate_longhand`
 *     / `is_dynamic`;
 *   - `memory.grow` triggered inside `air_style_input_ensure` (real wasm memory
 *     and a standalone WebAssembly.Memory) detaches old views: staged bytes
 *     must land in the latest `memory.buffer` with exact byte equality and
 *     fresh span pointers;
 *   - memo hit/miss counters, FIFO entry bound, byte-budget eviction, oversize
 *     skip, non-colliding tuple keys, and `clearInlineCoreAdapterEncodeCache`;
 *   - real kernel end-to-end parity on repeated cssText / expandNewProperty /
 *     validateLonghand / isDynamic / serializeEntries sequences interleaved
 *     with buffer-growing writes.
 * No wall-clock assertions (ADR-032).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  INLINE_CORE_ADAPTER_ERROR,
  InlineCoreAdapterError,
  clearInlineCoreAdapterEncodeCache,
  createInlineCoreAdapter,
  getInlineCoreAdapterEncodeCacheStats,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const WASM_BYTES = new Uint8Array(readFileSync(WASM_URL));
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);

function newKernelInstance() {
  return new WebAssembly.Instance(WASM_MODULE, {}).exports;
}

// ---------------------------------------------------------------------------
// Baseline (uncached) encoder copied verbatim from audit-tower-base
// src/air-vnode/inline-core-adapter.mjs encodeIntoScratch / encodeSpans.
// ---------------------------------------------------------------------------

function baselineEncodeIntoScratch(buf, pos, str, operation) {
  const len = str.length;
  for (let i = 0; i < len; i++) {
    let cp = str.charCodeAt(i);
    if (cp < 0x80) {
      buf[pos++] = cp;
      continue;
    }
    if (cp < 0x800) {
      buf[pos++] = 0xc0 | (cp >> 6);
      buf[pos++] = 0x80 | (cp & 0x3f);
      continue;
    }
    if (cp >= 0xd800 && cp <= 0xdbff) {
      if (i + 1 < len) {
        const lo = str.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
          i++;
          buf[pos++] = 0xf0 | (cp >> 18);
          buf[pos++] = 0x80 | ((cp >> 12) & 0x3f);
          buf[pos++] = 0x80 | ((cp >> 6) & 0x3f);
          buf[pos++] = 0x80 | (cp & 0x3f);
          continue;
        }
        throw new InlineCoreAdapterError(
          INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8,
          'input contains an unpaired UTF-16 high surrogate',
          { operation },
        );
      }
      throw new InlineCoreAdapterError(
        INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8,
        'input ends with an unpaired UTF-16 high surrogate',
        { operation },
      );
    }
    if (cp >= 0xdc00 && cp <= 0xdfff) {
      throw new InlineCoreAdapterError(
        INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8,
        'input contains an unpaired UTF-16 low surrogate',
        { operation },
      );
    }
    buf[pos++] = 0xe0 | (cp >> 12);
    buf[pos++] = 0x80 | ((cp >> 6) & 0x3f);
    buf[pos++] = 0x80 | (cp & 0x3f);
  }
  return pos;
}

function baselineEncodeSpans(s0, s1, s2, count, operation) {
  let bound = s0.length * 3 + 4;
  if (count > 1) bound += s1.length * 3 + 4;
  if (count > 2) bound += s2.length * 3 + 4;
  const buf = new Uint8Array(bound);
  const offsets = [];
  const lengths = [];
  let pos = baselineEncodeIntoScratch(buf, 0, s0, operation);
  offsets[0] = 0;
  lengths[0] = pos;
  pos = (pos + 3) & ~3;
  if (count > 1) {
    const off = pos;
    pos = baselineEncodeIntoScratch(buf, pos, s1, operation);
    offsets[1] = off;
    lengths[1] = pos - off;
    pos = (pos + 3) & ~3;
  }
  if (count > 2) {
    const off = pos;
    pos = baselineEncodeIntoScratch(buf, pos, s2, operation);
    offsets[2] = off;
    lengths[2] = pos - off;
    pos = (pos + 3) & ~3;
  }
  return {
    window: Array.from(buf.subarray(0, pos)),
    total: pos,
    offsets,
    lengths,
  };
}

// ---------------------------------------------------------------------------
// Reference kernels using TextEncoder staging + raw exports.
// ---------------------------------------------------------------------------

function readRawEntries(ex) {
  const count = ex.air_style_inline_entry_count() >>> 0;
  if (count === 0) return [];
  const stride = ex.air_style_inline_entry_stride_u32() >>> 0;
  const ptr = ex.air_style_inline_entry_ptr() >>> 0;
  const poolPtr = ex.air_style_inline_text_pool_ptr() >>> 0;
  const poolLen = ex.air_style_inline_text_pool_len() >>> 0;
  const dv = new DataView(ex.memory.buffer, ptr, count * stride * 4);
  const pool = new Uint8Array(ex.memory.buffer, poolPtr, poolLen);
  const out = [];
  for (let i = 0; i < count; i++) {
    const b = i * stride * 4;
    const no = dv.getUint32(b, true);
    const nl = dv.getUint32(b + 4, true);
    const vo = dv.getUint32(b + 8, true);
    const vl = dv.getUint32(b + 12, true);
    const po = dv.getUint32(b + 16, true);
    const pl = dv.getUint32(b + 20, true);
    out.push([
      Buffer.from(pool.subarray(no, no + nl)).toString('utf8'),
      Buffer.from(pool.subarray(vo, vo + vl)).toString('utf8'),
      pl ? Buffer.from(pool.subarray(po, po + pl)).toString('utf8') : '',
    ]);
  }
  return out;
}

function refParseWithWasm(ex, css) {
  const bytes = new TextEncoder().encode(css);
  let ptr = 0;
  if (bytes.length > 0) {
    ptr = ex.air_style_input_ensure(bytes.length) >>> 0;
    new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  }
  const st = ex.air_style_inline_parse_css_text(ptr, bytes.length) >>> 0;
  if (st === 1) return [];
  assert.equal(st, 0);
  return readRawEntries(ex);
}

function refStageStrings(ex, strings) {
  const parts = strings.map((s) => new TextEncoder().encode(s));
  const off = [];
  let total = 0;
  for (const b of parts) {
    off.push(total);
    total = (total + b.length + 3) & ~3;
  }
  const base = total > 0 ? (ex.air_style_input_ensure(total) >>> 0) : 0;
  const dst = total > 0 ? new Uint8Array(ex.memory.buffer, base, total) : null;
  const ptrs = [];
  const lens = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].length === 0) {
      ptrs.push(0);
      lens.push(0);
    } else {
      dst.set(parts[i], off[i]);
      ptrs.push(base + off[i]);
      lens.push(parts[i].length);
    }
  }
  return { ptrs, lens };
}

function refExpandWithWasm(ex, name, value, priority) {
  const { ptrs, lens } = refStageStrings(ex, [name, value, priority]);
  assert.equal(ex.air_style_inline_parse_css_text(0, 0) >>> 0, 1);
  const st = ex.air_style_inline_set_property(ptrs[0], lens[0], ptrs[1], lens[1], ptrs[2], lens[2]) >>> 0;
  if (st === 2 || st === 5) return { invalid: true, entries: [] };
  assert.equal(st, 0);
  const entries = readRawEntries(ex);
  return entries.length === 0 ? { invalid: true, entries: [] } : { invalid: false, entries };
}

function refValidateWithWasm(ex, name, value) {
  const { ptrs, lens } = refStageStrings(ex, [name, value]);
  const result = ex.air_style_inline_validate_longhand(ptrs[0], lens[0], ptrs[1], lens[1]) >>> 0;
  assert.ok(result === 0 || result === 1);
  return result === 1;
}

function refIsDynamicWithWasm(ex, value) {
  const { ptrs, lens } = refStageStrings(ex, [value]);
  const result = ex.air_style_inline_is_dynamic(ptrs[0], lens[0]) >>> 0;
  assert.ok(result === 0 || result === 1);
  return result === 1;
}

function refSerializeWithWasm(ex, entries) {
  assert.equal(ex.air_style_inline_parse_css_text(0, 0) >>> 0, 1);
  for (const [n, v, p] of entries) {
    const { ptrs, lens } = refStageStrings(ex, [n, v, p]);
    ex.air_style_inline_set_property(ptrs[0], lens[0], ptrs[1], lens[1], ptrs[2], lens[2]);
  }
  assert.equal(ex.air_style_inline_serialize_entries() >>> 0, 0);
  const ptr = ex.air_style_inline_serialize_result_ptr() >>> 0;
  const len = ex.air_style_inline_serialize_result_len() >>> 0;
  return len === 0 ? '' : Buffer.from(new Uint8Array(ex.memory.buffer, ptr, len)).toString('utf8');
}

// ---------------------------------------------------------------------------
// Recording wrapper: logs every staged span (ptr/len/bytes) per kernel call.
// ---------------------------------------------------------------------------

function makeRecordingKernel() {
  const ex = newKernelInstance();
  const calls = [];
  const checkSpan = (ptr, len) => {
    if (len === 0) return { ptr: 0, len: 0, bytes: [] };
    assert.equal(ptr % 4, 0, `span pointer ${ptr} must stay 4-byte aligned`);
    assert.ok(ptr + len <= ex.memory.buffer.byteLength, 'span must lie inside wasm memory');
    return { ptr, len, bytes: Array.from(new Uint8Array(ex.memory.buffer, ptr, len)) };
  };
  const wrapped = {
    ...ex,
    air_style_input_ensure(n) {
      return ex.air_style_input_ensure(n) >>> 0;
    },
    air_style_inline_parse_css_text(ptr, len) {
      if (ptr === 0 && len === 0) {
        calls.push({ fn: 'parse_css_text', empty: true, spans: [checkSpan(ptr, len)] });
        return ex.air_style_inline_parse_css_text(0, 0) >>> 0;
      }
      calls.push({ fn: 'parse_css_text', empty: false, spans: [checkSpan(ptr, len)] });
      return ex.air_style_inline_parse_css_text(ptr, len) >>> 0;
    },
    air_style_inline_set_property(np, nl, vp, vl, pp, pl) {
      calls.push({
        fn: 'set_property',
        spans: [checkSpan(np, nl), checkSpan(vp, vl), checkSpan(pp, pl)],
      });
      return ex.air_style_inline_set_property(np, nl, vp, vl, pp, pl) >>> 0;
    },
    air_style_inline_validate_longhand(np, nl, vp, vl) {
      calls.push({ fn: 'validate_longhand', spans: [checkSpan(np, nl), checkSpan(vp, vl)] });
      return ex.air_style_inline_validate_longhand(np, nl, vp, vl) >>> 0;
    },
    air_style_inline_is_dynamic(p, l) {
      calls.push({ fn: 'is_dynamic', spans: [checkSpan(p, l)] });
      return ex.air_style_inline_is_dynamic(p, l) >>> 0;
    },
  };
  const adapter = createInlineCoreAdapter({ exports: wrapped, memory: ex.memory });
  return { ex, adapter, calls };
}

// ---------------------------------------------------------------------------
// Real wasm kernel wrapper that grows memory inside air_style_input_ensure and
// logs staged span bytes read back from the latest memory.buffer.
// ---------------------------------------------------------------------------

function makeGrowingTracingKernel({ growPerEnsure = true } = {}) {
  const real = newKernelInstance();
  const memory = real.memory;
  const ensureCalls = [];
  const stagedInputs = [];
  let manualGrowPages = 0;
  const exportsObj = {
    ...real,
    air_style_input_ensure(bytes) {
      const size = Number(bytes) >>> 0;
      const beforeBuffer = memory.buffer;
      const base = real.air_style_input_ensure(size) >>> 0;
      if (size > 0) {
        const pages = (growPerEnsure ? 1 : 0) + manualGrowPages;
        manualGrowPages = 0;
        if (pages > 0) memory.grow(pages);
      }
      ensureCalls.push({
        bytes: size,
        base,
        grew: memory.buffer !== beforeBuffer,
        bufferByteLengthAfter: memory.buffer.byteLength,
      });
      return base;
    },
    air_style_inline_parse_css_text(ptr, len) {
      if (ptr !== 0 && len > 0) {
        stagedInputs.push({ kind: 'parse_css_text', spans: [{ ptr, len, bytes: Array.from(new Uint8Array(memory.buffer, ptr, len)) }] });
      } else {
        stagedInputs.push({ kind: 'parse_css_text_empty', spans: [] });
      }
      return real.air_style_inline_parse_css_text(ptr, len) >>> 0;
    },
    air_style_inline_set_property(np, nl, vp, vl, pp, pl) {
      stagedInputs.push({
        kind: 'set_property',
        spans: [
          { ptr: np, len: nl, bytes: nl > 0 ? Array.from(new Uint8Array(memory.buffer, np, nl)) : [] },
          { ptr: vp, len: vl, bytes: vl > 0 ? Array.from(new Uint8Array(memory.buffer, vp, vl)) : [] },
          { ptr: pp, len: pl, bytes: pl > 0 ? Array.from(new Uint8Array(memory.buffer, pp, pl)) : [] },
        ],
      });
      return real.air_style_inline_set_property(np, nl, vp, vl, pp, pl) >>> 0;
    },
    air_style_inline_validate_longhand(np, nl, vp, vl) {
      stagedInputs.push({
        kind: 'validate_longhand',
        spans: [
          { ptr: np, len: nl, bytes: nl > 0 ? Array.from(new Uint8Array(memory.buffer, np, nl)) : [] },
          { ptr: vp, len: vl, bytes: vl > 0 ? Array.from(new Uint8Array(memory.buffer, vp, vl)) : [] },
        ],
      });
      return real.air_style_inline_validate_longhand(np, nl, vp, vl) >>> 0;
    },
    air_style_inline_is_dynamic(p, l) {
      stagedInputs.push({
        kind: 'is_dynamic',
        spans: [{ ptr: p, len: l, bytes: l > 0 ? Array.from(new Uint8Array(memory.buffer, p, l)) : [] }],
      });
      return real.air_style_inline_is_dynamic(p, l) >>> 0;
    },
  };
  const adapter = createInlineCoreAdapter({ exports: exportsObj, memory });
  return {
    ex: real,
    memory,
    adapter,
    ensureCalls,
    stagedInputs,
    growNextCalls(pages) { manualGrowPages = pages; },
  };
}

// ---------------------------------------------------------------------------
// Corpora
// ---------------------------------------------------------------------------

const TEXT_SAMPLES = [
  '',
  'color: red',
  'margin: 1px 2px 3px 4px; padding: 0',
  'font-family: "Café", "Noto Sans CJK 中文", sans-serif',
  'content: "你好世界 🚀✨"',
  '--主题-😀: "值 🎨"; --x: 100%',
  'width: calc(100% - 2.5rem) !important',
  'background: url("https://example.com/a%20b/图😀.png?x=1&y=2#frag") no-repeat center / 100% 100%',
  'background-image: url(data:image/svg+xml;utf8,<svg%20xmlns="http://www.w3.org/2000/svg"/>)',
  'transform: translate(calc(50% - 10px), var(--dy, 0%))',
  'content: "混合标点「」【】——……％％％＠＃＄％"',
  'color: rgb(12, 34, 56); border: 1px solid rgba(0, 0, 0, 0.5)',
  'name with spaces 空 格 ',
  'a',
  'é',
  '中',
  '😀',
  '\u0000',
  '100% 50% 25% 75%',
  'var(--x, url(%2F%2Fexample.test/%E4%B8%AD.png))',
];

const PAIR_SAMPLES = [
  ['color', 'red'],
  ['marginTop', 'calc(100% - 1px)'],
  ['--中文', '值 😀 100%'],
  ['backgroundImage', 'url("img/图%20片.png")'],
  ['fontFamily', '"Noto Sans", sans-serif'],
  ['content', '"🚀🎉"'],
  ['', ''],
  ['width', ''],
  ['--x', 'var(--y, 50%)'],
];

const TRIPLE_SAMPLES = [
  ['margin', '1px 2px 3px 4px', ''],
  ['color', 'red', 'important'],
  ['--中文', '值 100% 😀', ''],
  ['background', 'url(a.png) no-repeat', 'important'],
  ['content', '"🎨 字体"', ''],
  ['', '', ''],
  ['color', '', ''],
  ['--p', 'x', 'important'],
];

const LONE_SURROGATE_SAMPLES = [
  'x\ud800y',
  'ab\ud800',
  'a\udc00b',
  '\udc00',
  '\ud800',
  '\udfff',
  '\ud800\ud800',
  'ok😀\udc00tail',
  'ok\ud800tail',
];

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('INLINEDECODEMEMO repeated tuples stage byte-identical spans vs baseline encodeSpans and return identical results', () => {
  clearInlineCoreAdapterEncodeCache();
  const refEx = newKernelInstance();
  const ops = [
    { name: 'parse', count: 1, items: TEXT_SAMPLES.map((t) => [t, '', '']) },
    { name: 'dynamic', count: 1, items: TEXT_SAMPLES.map((t) => [t, '', '']) },
    { name: 'validate', count: 2, items: PAIR_SAMPLES },
    { name: 'expand', count: 3, items: TRIPLE_SAMPLES },
  ];
  const expectedFn = {
    parse: 'parse_css_text',
    dynamic: 'is_dynamic',
    validate: 'validate_longhand',
    expand: 'set_property',
  };

  for (let pass = 0; pass < 3; pass++) {
    // Fresh binding per pass: parse-result memo is per binding, while the
    // encode memo is module-level, so passes 2/3 exercise encode-cache hits.
    const k = makeRecordingKernel();
    for (const { name, count, items } of ops) {
      for (let idx = 0; idx < items.length; idx++) {
        const strings = items[idx];
        const baseline = baselineEncodeSpans(strings[0], strings[1], strings[2], count, name);
        const expectedBytes = [];
        for (let s = 0; s < count; s++) {
          expectedBytes.push(strings[s].length === 0 ? null : Array.from(new TextEncoder().encode(strings[s])));
        }
        k.calls.length = 0;

        let actual;
        if (name === 'parse') actual = k.adapter.parseCssText(strings[0]);
        else if (name === 'dynamic') actual = k.adapter.isDynamic(strings[0]);
        else if (name === 'validate') actual = k.adapter.validateLonghand(strings[0], strings[1]);
        else actual = k.adapter.expandNewProperty(strings[0], strings[1], strings[2]);

        const calls = k.calls.filter((c) => c.fn === expectedFn[name]);
        assert.equal(calls.length, 1, `${name} pass ${pass}: exactly one kernel call for ${JSON.stringify(strings)}`);
        const call = calls[0];
        for (let s = 0; s < count; s++) {
          assert.equal(call.spans[s].len, baseline.lengths[s] || 0, `${name} span ${s} length == baseline`);
          if (expectedBytes[s] === null) {
            assert.equal(call.spans[s].len, 0, `${name} empty span ${s}`);
          } else {
            assert.deepEqual(call.spans[s].bytes, expectedBytes[s], `${name} span ${s} bytes == TextEncoder`);
          }
        }
        // Offsets are 4-byte aligned relative to the first non-empty span's base.
        const nonEmpty = call.spans.filter((x) => x.len > 0);
        if (nonEmpty.length > 1) {
          const basePtr = nonEmpty[0].ptr;
          let rel = 0;
          for (let s = 0; s < count; s++) {
            const span = call.spans[s];
            if (span.len === 0) continue;
            assert.equal(span.ptr - basePtr, rel, `${name} span ${s} aligned offset`);
            rel = (rel + span.len + 3) & ~3;
          }
        }

        if (name === 'parse') {
          assert.deepEqual(actual, refParseWithWasm(refEx, strings[0]), `parse return for ${JSON.stringify(strings[0])}`);
        } else if (name === 'dynamic') {
          assert.equal(actual, refIsDynamicWithWasm(refEx, strings[0]), `dynamic return for ${JSON.stringify(strings[0])}`);
        } else if (name === 'validate') {
          assert.equal(actual, refValidateWithWasm(refEx, strings[0], strings[1]), `validate return for ${JSON.stringify(strings)}`);
        } else {
          assert.deepEqual(actual, refExpandWithWasm(refEx, strings[0], strings[1], strings[2]), `expand return for ${JSON.stringify(strings)}`);
        }
      }
    }
  }
  clearInlineCoreAdapterEncodeCache();
});

test('INLINEDECODEMEMO memo hits are observed for repeated triples and single spans; parse result memo bypasses both encode and wasm', () => {
  clearInlineCoreAdapterEncodeCache();
  const k = makeRecordingKernel();
  const css = 'color: red; font-family: "中文 😀"; width: calc(100% - 2px); --u: url(a%20b.png)';
  const first = k.adapter.parseCssText(css);
  const callsAfterFirst = k.calls.length;
  const statsAfterFirst = getInlineCoreAdapterEncodeCacheStats();
  assert.equal(statsAfterFirst.stores, 1, 'parse cssText encoded once and stored');
  assert.equal(statsAfterFirst.entries, 1);

  for (let i = 0; i < 25; i++) {
    assert.deepEqual(k.adapter.parseCssText(css), first);
  }
  const statsAfterRepeats = getInlineCoreAdapterEncodeCacheStats();
  assert.equal(statsAfterRepeats.hits, 0, 'parse result memo hit never re-encodes');
  assert.equal(k.calls.length, callsAfterFirst, 'parse result memo hit skips all wasm calls');

  // expandNewProperty has no result memo: repeated identical triples hit the
  // encode memo and still enter the kernel (clear + set_property).
  const expandRef = refExpandWithWasm(newKernelInstance(), 'background', 'url("图%20片.png") no-repeat', 'important');
  const expand1 = k.adapter.expandNewProperty('background', 'url("图%20片.png") no-repeat', 'important');
  assert.deepEqual(expand1, expandRef);
  const beforeExpand = getInlineCoreAdapterEncodeCacheStats();
  const callsBeforeExpand = k.calls.length;
  for (let i = 0; i < 20; i++) {
    assert.deepEqual(k.adapter.expandNewProperty('background', 'url("图%20片.png") no-repeat', 'important'), expandRef);
  }
  const afterExpand = getInlineCoreAdapterEncodeCacheStats();
  assert.equal(afterExpand.hits - beforeExpand.hits, 20, 'each repeated expand hits the encoded triple window');
  assert.equal(afterExpand.stores - beforeExpand.stores, 0, 'repeat does not re-store');
  assert.equal(k.calls.length - callsBeforeExpand, 40, 'each expand still clears and calls set_property');

  // isDynamic (1 span, no result memo): repeat hits the single-string memo.
  k.adapter.isDynamic('calc(100% - 2px)');
  const beforeDyn = getInlineCoreAdapterEncodeCacheStats();
  const callsBeforeDyn = k.calls.length;
  for (let i = 0; i < 10; i++) k.adapter.isDynamic('calc(100% - 2px)');
  const afterDyn = getInlineCoreAdapterEncodeCacheStats();
  assert.equal(afterDyn.hits - beforeDyn.hits, 10, 'repeated isDynamic hits the single-span memo');
  assert.equal(k.calls.length - callsBeforeDyn, 10, 'isDynamic always enters the kernel');
  clearInlineCoreAdapterEncodeCache();
});

test('INLINEDECODEMEMO lone surrogates fail closed with INVALID_UTF8 and never poison cache or kernel state', () => {
  clearInlineCoreAdapterEncodeCache();
  const k = makeRecordingKernel();
  k.adapter.serializeEntries([['color', 'red', '']]);
  clearInlineCoreAdapterEncodeCache();
  assert.ok((k.ex.air_style_inline_entry_count() >>> 0) > 0);

  for (const bad of LONE_SURROGATE_SAMPLES) {
    assert.throws(
      () => baselineEncodeSpans(bad, '', '', 1, 'baseline'),
      (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8,
      `baseline rejects ${JSON.stringify(bad)}`,
    );
    for (let round = 0; round < 3; round++) {
      const cases = [
        () => k.adapter.parseCssText(bad),
        () => k.adapter.isDynamic(bad),
        () => k.adapter.expandNewProperty('color', bad, ''),
        () => k.adapter.expandNewProperty(bad, 'red', ''),
        () => k.adapter.expandNewProperty('color', 'red', bad),
        () => k.adapter.validateLonghand('color', bad),
        () => k.adapter.validateLonghand(bad, 'red'),
        () => k.adapter.serializeEntries([['color', bad, '']]),
      ];
      for (const fn of cases) {
        assert.throws(fn, (err) => {
          assert.ok(err instanceof InlineCoreAdapterError);
          assert.equal(err.code, INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8);
          return true;
        });
      }
    }
  }
  const statsBad = getInlineCoreAdapterEncodeCacheStats();
  assert.equal(statsBad.entries, 0, 'no lone-surrogate tuple is ever stored');
  assert.equal(statsBad.stores, 0, 'no lone-surrogate call performs an encode-cache store');

  // Kernel state and memo remain clean; valid calls still work after failures.
  assert.deepEqual(k.adapter.parseCssText('content: "ok 😀"'), [['content', '"ok 😀"', '']]);
  assert.deepEqual(
    k.adapter.expandNewProperty('color', 'blue', 'important'),
    { invalid: false, entries: [['color', 'blue', 'important']] },
  );
  const stats = getInlineCoreAdapterEncodeCacheStats();
  assert.ok(stats.stores >= 2, 'valid strings stored after lone-surrogate failures');
  clearInlineCoreAdapterEncodeCache();
});

function safeSliceCodePoints(str, maxUnits) {
  let out = '';
  let units = 0;
  for (const ch of str) {
    if (units + ch.length > maxUnits) break;
    out += ch;
    units += ch.length;
  }
  return out;
}

test('INLINEDECODEMEMO long strings cross scratch resize boundaries and byte budgets cleanly', () => {
  clearInlineCoreAdapterEncodeCache();
  const k = makeRecordingKernel();
  const refEx = newKernelInstance();
  const lengths = [
    0, 1, 2, 3, 4, 5, 7, 8, 63, 64, 65, 127, 128, 129, 255, 256, 257, 511, 512, 513,
    1023, 4095, 4096, 17000, 21840, 21846, 21900, 32768, 65535, 65536, 70000,
  ];
  for (const n of lengths) {
    const ascii = 'x'.repeat(n);
    const cjk = '中'.repeat(Math.floor(n / 3)) + '尾';
    const emojiAll = '😀'.repeat(Math.floor(n / 4)) + '🎨';
    const emoji = safeSliceCodePoints(emojiAll, n);
    const mixed = `--len${n}: ${ascii.slice(0, Math.min(n, 512))} url(https://cdn.example.com/${safeSliceCodePoints(cjk, 64)}/100%25.png?emoji=${encodeURIComponent('🎉')})`;

    assert.deepEqual(k.adapter.parseCssText(mixed), refParseWithWasm(refEx, mixed), `parse mixed n=${n}`);
    assert.deepEqual(k.adapter.parseCssText(cjk), refParseWithWasm(refEx, cjk), `parse cjk n=${n}`);
    const longValue = `${emoji}%`;
    assert.deepEqual(
      k.adapter.expandNewProperty('--long', longValue, 'important'),
      refExpandWithWasm(refEx, '--long', longValue, 'important'),
      `expand n=${n}`,
    );
    const dyn = `calc(${safeSliceCodePoints(ascii, Math.min(n, 5000))}px + var(--w))`;
    assert.equal(k.adapter.isDynamic(dyn), refIsDynamicWithWasm(refEx, dyn), `isDynamic n=${n}`);
    assert.equal(k.adapter.validateLonghand('--long', longValue), refValidateWithWasm(refEx, '--long', longValue));
  }

  // Per-entry byte budget: entries larger than 256 KiB packed bytes are never cached.
  const huge = 'z'.repeat(270 * 1024);
  const beforeHuge = getInlineCoreAdapterEncodeCacheStats();
  for (let i = 0; i < 3; i++) {
    const res = k.adapter.expandNewProperty('--huge', huge, 'important');
    assert.equal(res.invalid, false);
    assert.equal(res.entries[0][1], huge);
  }
  const afterHuge = getInlineCoreAdapterEncodeCacheStats();
  assert.equal(afterHuge.entries, beforeHuge.entries, 'oversize entry not added to encode cache');
  assert.equal(afterHuge.stores, beforeHuge.stores, 'oversize entry performs no store');
  assert.equal(afterHuge.skips - beforeHuge.skips, 3, 'each oversize call skips the encode cache');
  assert.ok(afterHuge.bytes <= afterHuge.byteLimit, 'byte budget respected');
  clearInlineCoreAdapterEncodeCache();
});

test('INLINEDECODEMEMO memory.grow inside air_style_input_ensure stages cached bytes into the fresh wasm buffer', () => {
  clearInlineCoreAdapterEncodeCache();
  const k = makeGrowingTracingKernel({ growPerEnsure: true });
  const css = 'content: "你好 😀"; --url: url(https://example.com/%E4%B8%AD.png)';
  const value = 'var(--bg, url("图 😀.png")) 100%';
  const triple = ['--custom', '10px calc(100% - 2px) 😀', 'important'];

  // First call = encode miss, stages into memory and grows inside ensure.
  const r1 = k.adapter.parseCssText(css);
  assert.ok(k.ensureCalls.length >= 1, 'ensure called on parse');
  assert.ok(k.ensureCalls[0].grew, 'memory.grow happened inside ensure');
  assert.deepEqual(k.stagedInputs[0].spans[0].bytes, Array.from(new TextEncoder().encode(css)));
  assert.deepEqual(r1, refParseWithWasm(newKernelInstance(), css));

  const pagesAfterFirst = k.memory.buffer.byteLength / 65536;
  const assertFreshSpans = (fromIndex) => {
    for (let i = fromIndex; i < k.stagedInputs.length; i++) {
      for (const span of k.stagedInputs[i].spans) {
        if (span.len > 0) {
          assert.ok(span.ptr > 0 && span.ptr + span.len <= k.memory.buffer.byteLength, 'span inside grown memory');
          assert.equal(span.ptr % 4, 0, 'aligned span pointer');
        }
      }
    }
  };

  // Repeat calls have no result memo in expand/validate/dynamic, so each one
  // is a genuine encode-memo HIT staged into a freshly grown memory buffer.
  const hitsBefore = getInlineCoreAdapterEncodeCacheStats().hits;
  for (let round = 0; round < 4; round++) {
    let mark = k.stagedInputs.length;
    assert.equal(k.adapter.isDynamic(value), true);
    assert.equal(k.stagedInputs[mark].kind, 'is_dynamic');
    assert.deepEqual(k.stagedInputs[mark].spans[0].bytes, Array.from(new TextEncoder().encode(value)));
    assertFreshSpans(mark);

    mark = k.stagedInputs.length;
    assert.equal(k.adapter.validateLonghand('--custom', value), true);
    assert.equal(k.stagedInputs[mark].kind, 'validate_longhand');
    assert.deepEqual(k.stagedInputs[mark].spans[0].bytes, Array.from(new TextEncoder().encode('--custom')));
    assert.deepEqual(k.stagedInputs[mark].spans[1].bytes, Array.from(new TextEncoder().encode(value)));
    assertFreshSpans(mark);

    mark = k.stagedInputs.length;
    k.growNextCalls(2);
    const exRes = k.adapter.expandNewProperty(triple[0], triple[1], triple[2]);
    assert.equal(exRes.invalid, false);
    assert.deepEqual(exRes.entries, [['--custom', triple[1], 'important']]);
    const setCall = k.stagedInputs.slice(mark).find((x) => x.kind === 'set_property');
    assert.ok(setCall, 'set_property called after explicit memory.grow');
    assert.deepEqual(setCall.spans[0].bytes, Array.from(new TextEncoder().encode(triple[0])));
    assert.deepEqual(setCall.spans[1].bytes, Array.from(new TextEncoder().encode(triple[1])));
    assert.deepEqual(setCall.spans[2].bytes, Array.from(new TextEncoder().encode(triple[2])));
    assertFreshSpans(mark);
  }
  assert.ok(getInlineCoreAdapterEncodeCacheStats().hits - hitsBefore >= 9, 'repeats were encode-memo hits (3 each for isDynamic / validate / expand)');
  assert.ok(k.memory.buffer.byteLength / 65536 > pagesAfterFirst, 'memory pages actually increased across rounds');

  // Corrupt the staged Style slot right after a cache-hit stage: the next
  // cache hit must rewrite exact bytes into wasm memory from the JS-heap
  // cache (no cached view over wasm memory, no dirty in-place reuse).
  const lastEnsure = k.ensureCalls[k.ensureCalls.length - 1];
  assert.ok(lastEnsure.base > 0 && lastEnsure.bytes >= value.length);
  new Uint8Array(k.memory.buffer, lastEnsure.base, lastEnsure.bytes).fill(0x41);
  const markAfterCorrupt = k.stagedInputs.length;
  assert.equal(k.adapter.isDynamic(value), true);
  const reStaged = k.stagedInputs.slice(markAfterCorrupt).find((x) => x.kind === 'is_dynamic');
  assert.ok(reStaged, 'isDynamic re-entered the kernel after corruption');
  assert.deepEqual(reStaged.spans[0].bytes, Array.from(new TextEncoder().encode(value)), 'cache hit rewrote exact bytes over corrupted wasm slot');
  clearInlineCoreAdapterEncodeCache();
});

test('INLINEDECODEMEMO encode cache is bounded (FIFO entry limit + byte limit + non-colliding tuple keys)', () => {
  clearInlineCoreAdapterEncodeCache();
  const k = makeRecordingKernel();

  // Tuple keys must not collide across ("ab","c") vs ("a","bc") or nested delimiters,
  // nor across arities (1-span vs 2-span vs 3-span).
  k.adapter.validateLonghand('ab', 'c');
  k.adapter.validateLonghand('a', 'bc');
  k.adapter.validateLonghand('a\u0000b', 'c');
  k.adapter.validateLonghand('a', 'b\u0000c');
  const before = getInlineCoreAdapterEncodeCacheStats();
  assert.equal(before.entries, 4, 'distinct tuple strings stay distinct keys');
  k.adapter.validateLonghand('ab', 'c');
  k.adapter.validateLonghand('a', 'bc');
  k.adapter.isDynamic('ab');
  k.adapter.expandNewProperty('ab', '', '');

  const after = getInlineCoreAdapterEncodeCacheStats();
  assert.equal(after.hits - before.hits, 2, 'pair keys hit');
  assert.equal(after.misses - before.misses, 2, 'single and triple arities are distinct keys');
  assert.equal(after.entries, before.entries + 2, 'single and triple arities stored as distinct entries');

  clearInlineCoreAdapterEncodeCache();
  const limit = getInlineCoreAdapterEncodeCacheStats().entryLimit;
  assert.ok(limit > 0 && limit <= 512, 'entry limit is bounded');
  const total = limit + 40;
  for (let i = 0; i < total; i++) {
    k.adapter.validateLonghand('--k', `v${i}`);
  }
  let stats = getInlineCoreAdapterEncodeCacheStats();
  assert.equal(stats.entries, limit, 'entry count never exceeds entryLimit');
  assert.equal(stats.evictions, 40, 'oldest FIFO entries evicted once full');
  assert.ok(stats.bytes <= stats.byteLimit);

  const hitsBefore = stats.hits;
  k.adapter.validateLonghand('--k', `v${total - 1}`);
  assert.equal(getInlineCoreAdapterEncodeCacheStats().hits - hitsBefore, 1, 'newest key survives eviction');
  const missesBefore = getInlineCoreAdapterEncodeCacheStats().misses;
  k.adapter.validateLonghand('--k', 'v0');
  assert.equal(getInlineCoreAdapterEncodeCacheStats().misses - missesBefore, 1, 'oldest evicted key misses');

  // Byte budget eviction: 32 KiB single-span entries fill the byte budget
  // before the entry limit.
  clearInlineCoreAdapterEncodeCache();
  const chunk = 'q'.repeat(32 * 1024);
  for (let i = 0; i < 80; i++) {
    k.adapter.isDynamic(`${chunk}${i}`);
  }
  stats = getInlineCoreAdapterEncodeCacheStats();
  assert.ok(stats.bytes <= stats.byteLimit, `bytes ${stats.bytes} <= byteLimit ${stats.byteLimit}`);
  assert.ok(stats.entries < stats.entryLimit, 'byte budget binds before entry budget for 32 KiB strings');
  assert.ok(stats.evictions > 0, 'byte-budget eviction happened');

  clearInlineCoreAdapterEncodeCache();
  stats = getInlineCoreAdapterEncodeCacheStats();
  assert.equal(stats.entries, 0);
  assert.equal(stats.bytes, 0);
  assert.equal(stats.hits, 0);
  assert.equal(stats.misses, 0);
  assert.equal(stats.stores, 0);
  assert.equal(stats.evictions, 0);
  assert.equal(stats.skips, 0);
});

test('INLINEDECODEMEMO real kernel parity for interleaved parse / expand / validate / serialize / dynamic loops', () => {
  clearInlineCoreAdapterEncodeCache();
  const adapter = createInlineCoreAdapter(newKernelInstance());
  const ref = newKernelInstance();

  const scripts = [
    'color: red; margin: 1px 2px',
    'content: "中文 😀"; --u: url(a%20b.png)',
    'width: calc(100% - var(--pad, 0px))',
    'background: #123456 url("x.png") no-repeat; opacity: 0.5',
    'padding: 1px 2px 3px 4px !important',
  ];
  for (let round = 0; round < 4; round++) {
    for (let i = 0; i < scripts.length; i++) {
      const css = scripts[(i + round) % scripts.length];
      assert.deepEqual(adapter.parseCssText(css), refParseWithWasm(ref, css));
      const [n, v, p] = [
        ['margin', `${round + 1}px ${round + 2}px`, ''],
        ['color', 'rgb(1, 2, 3)', 'important'],
        ['--c', `值 ${round} 😀`, ''],
      ][(i + round) % 3];
      assert.deepEqual(adapter.expandNewProperty(n, v, p), refExpandWithWasm(ref, n, v, p));
      assert.equal(adapter.validateLonghand('marginTop', `${round}px`), refValidateWithWasm(ref, 'marginTop', `${round}px`));
      assert.equal(adapter.isDynamic(`calc(${round}px + var(--x))`), refIsDynamicWithWasm(ref, `calc(${round}px + var(--x))`));
      const list = [
        ['color', 'red', ''],
        ['margin', `${round}px 2px`, 'important'],
        ['content', `"😀${round}"`, ''],
      ];
      assert.equal(adapter.serializeEntries(list), refSerializeWithWasm(ref, list));
    }
  }
  clearInlineCoreAdapterEncodeCache();
});

test('INLINEDECODEMEMO standalone WebAssembly.Memory mock always writes cached bytes into the latest buffer view', () => {
  clearInlineCoreAdapterEncodeCache();
  const mem = new WebAssembly.Memory({ initial: 2, maximum: 64 });
  let nextSlot = 256;
  let bufferGenerations = 0;
  const log = [];
  const noop = () => 0;
  const mockExports = {
    memory: mem,
    air_style_input_ensure(n) {
      mem.grow(1);
      bufferGenerations += 1;
      const need = nextSlot + n + 16;
      if (need > mem.buffer.byteLength) {
        const pages = Math.ceil(need / 65536) + 1;
        mem.grow(pages - mem.buffer.byteLength / 65536);
      }
      const ptr = nextSlot;
      nextSlot = (nextSlot + n + 63) & ~63;
      return ptr;
    },
    air_style_inline_abi_version: () => 1,
    air_style_inline_parse_css_text(ptr, len) {
      log.push({ fn: 'parse', ptr, len, bytes: len ? Array.from(new Uint8Array(mem.buffer, ptr, len)) : [] });
      return len === 0 ? 1 : 0;
    },
    air_style_inline_set_property(np, nl, vp, vl, pp, pl) {
      log.push({
        fn: 'set',
        spans: [
          [np, nl, nl ? Array.from(new Uint8Array(mem.buffer, np, nl)) : []],
          [vp, vl, vl ? Array.from(new Uint8Array(mem.buffer, vp, vl)) : []],
          [pp, pl, pl ? Array.from(new Uint8Array(mem.buffer, pp, pl)) : []],
        ],
      });
      return nl > 0 && vl > 0 ? 0 : 2;
    },
    air_style_inline_validate_longhand(np, nl, vp, vl) {
      log.push({
        fn: 'validate',
        name: nl ? Array.from(new Uint8Array(mem.buffer, np, nl)) : [],
        value: vl ? Array.from(new Uint8Array(mem.buffer, vp, vl)) : [],
      });
      return 1;
    },
    air_style_inline_is_dynamic(p, l) {
      log.push({ fn: 'dynamic', bytes: l ? Array.from(new Uint8Array(mem.buffer, p, l)) : [] });
      return 1;
    },
    air_style_inline_entry_count: () => 0,
    air_style_inline_entry_stride_u32: noop,
    air_style_inline_entry_ptr: noop,
    air_style_inline_text_pool_ptr: noop,
    air_style_inline_text_pool_len: noop,
    air_style_inline_error_code: noop,
  };
  const adapter = createInlineCoreAdapter({ exports: mockExports, memory: mem });
  const css = 'background: url("图 😀 %20.png")';
  adapter.parseCssText(css);
  assert.equal(getInlineCoreAdapterEncodeCacheStats().entries, 1, 'parse stored one encoded 1-span entry');
  assert.deepEqual(log[0].bytes, Array.from(new TextEncoder().encode(css)), 'parse staged exact bytes');
  const logAfterParse = log.length;

  // Repeat parse is served by the parse-result memo: no ensure, no log entry.
  adapter.parseCssText(css);
  assert.equal(log.length, logAfterParse, 'parse memo hit skips wasm');

  const gensBefore = bufferGenerations;
  const name = '--w';
  const value = 'calc(100% - 1px) 😀';
  const priority = 'important';
  for (let i = 0; i < 4; i++) {
    adapter.expandNewProperty(name, value, priority);
  }
  assert.ok(bufferGenerations > gensBefore, 'mock memory grew across repeated expands');
  // Cached single-span bytes must be re-staged into the newest buffer generation.
  for (let i = 0; i < 3; i++) {
    assert.equal(adapter.isDynamic('var(--shared-w)'), true);
  }
  const setCalls = log.filter((x) => x.fn === 'set');
  assert.equal(setCalls.length, 4);
  for (const call of setCalls) {
    assert.deepEqual(call.spans[0][2], Array.from(new TextEncoder().encode(name)));
    assert.deepEqual(call.spans[1][2], Array.from(new TextEncoder().encode(value)));
    assert.deepEqual(call.spans[2][2], Array.from(new TextEncoder().encode(priority)));
    for (const [ptr, len] of call.spans) {
      if (len > 0) {
        assert.equal(ptr % 4, 0, 'aligned span pointer');
        assert.ok(ptr + len <= mem.buffer.byteLength, 'span inside grown memory');
      }
    }
  }
  const dynCalls = log.filter((x) => x.fn === 'dynamic');
  assert.equal(dynCalls.length, 3);
  for (const dc of dynCalls) {
    assert.deepEqual(dc.bytes, Array.from(new TextEncoder().encode('var(--shared-w)')));
  }
  const stats = getInlineCoreAdapterEncodeCacheStats();
  assert.equal(stats.hits, 5, '4 identical triples (3 hits) + 3 identical single spans (2 hits after 1 miss)');
  assert.equal(stats.stores, 3, 'one parse entry + one triple entry + one dynamic entry');
  clearInlineCoreAdapterEncodeCache();
});
