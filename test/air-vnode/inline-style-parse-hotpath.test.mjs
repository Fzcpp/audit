/**
 * HOTC06 inline style declaration parse hotpath memo tests.
 *
 * `parseCssText(cssText)` memoizes pure CSS-text parse results in a bounded
 * module-level Map (capacity 512) keyed by the exact CSS text, bound to the
 * exporting binding identity. Returned `[camelName, value, priority]` triples
 * are fresh copies on every call so caller mutation cannot pollute the cache.
 * Kernel failures are never memoized.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  INLINE_CORE_ADAPTER_ERROR,
  InlineCoreAdapterError,
  createInlineCoreAdapter,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const wasmModule = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));

function makeCountingBinding() {
  const ex = new WebAssembly.Instance(wasmModule, {}).exports;
  const counts = { parse: 0 };
  const wrapped = {
    ...ex,
    air_style_inline_parse_css_text(ptr, len) {
      if (ptr !== 0 || len !== 0) counts.parse += 1;
      return ex.air_style_inline_parse_css_text(ptr, len);
    },
  };
  return {
    ex,
    counts,
    adapter: createInlineCoreAdapter({ exports: wrapped, memory: ex.memory }),
  };
}

test('HOTC06 repeated parseCssText of the same CSS text memo-hits and returns fresh copies', () => {
  const { counts, adapter } = makeCountingBinding();
  const css = 'margin: 1px 2px; color: red !important; --hotc06-x: var(--hotc06-y)';

  const first = adapter.parseCssText(css);
  assert.equal(counts.parse, 1, 'first parse enters the kernel once');
  assert.ok(first.length >= 4, 'sanity: declaration list is non-trivial');
  assert.deepEqual(first[0], ['marginTop', '1px', '']);

  const second = adapter.parseCssText(css);
  assert.equal(counts.parse, 1, 'repeat parse of same text is served from memo');
  assert.deepEqual(second, first);
  assert.notEqual(second, first);
  for (let i = 0; i < first.length; i++) {
    assert.notEqual(second[i], first[i], `entry ${i} is a fresh array`);
  }

  first[0][0] = 'polluted';
  first[0][1] = 'polluted';
  first.push(['extra', 'x', '']);
  first.length = Math.max(0, first.length - 1);

  const third = adapter.parseCssText(css);
  assert.equal(counts.parse, 1);
  assert.deepEqual(third, second, 'caller mutation did not pollute the memo');

  // Different text is a distinct key and enters the kernel again.
  adapter.parseCssText('margin: 1px 2px; color: blue');
  assert.equal(counts.parse, 2);
});

test('HOTC06 memo keys on the exact CSS text string (whitespace variants are distinct keys)', () => {
  const { counts, adapter } = makeCountingBinding();
  const a = adapter.parseCssText('color: red');
  const b = adapter.parseCssText('color:red');
  const c = adapter.parseCssText('color: red ');
  assert.equal(counts.parse, 3, 'each distinct CSS text string enters the kernel once');
  for (const entries of [a, b, c]) {
    assert.equal(entries.length, 1);
    assert.equal(entries[0][0], 'color');
    assert.equal(entries[0][1], 'red');
  }
  assert.deepEqual(adapter.parseCssText('color: red'), a);
  assert.deepEqual(adapter.parseCssText('color:red'), b);
  assert.deepEqual(adapter.parseCssText('color: red '), c);
  assert.equal(counts.parse, 3, 'all repeats memo-hit');
});

test('HOTC06 memo is bounded to 512 entries with FIFO eviction', () => {
  const { counts, adapter } = makeCountingBinding();
  const total = 600;
  for (let i = 0; i < total; i++) {
    const entries = adapter.parseCssText(`margin-top: ${i}px`);
    assert.equal(entries.length, 1);
    assert.equal(entries[0][1], `${i}px`);
  }
  assert.equal(counts.parse, total);

  // Keys 88..599 remain memoized; keys 0..87 were evicted in FIFO order.
  adapter.parseCssText(`margin-top: ${total - 1}px`);
  assert.equal(counts.parse, total, 'most recent key still memo-hits');
  adapter.parseCssText('margin-top: 88px');
  assert.equal(counts.parse, total, 'oldest retained key still memo-hits');

  adapter.parseCssText('margin-top: 87px');
  assert.equal(counts.parse, total + 1, 'evicted key re-enters the kernel and evicts key 88');
  adapter.parseCssText('margin-top: 89px');
  assert.equal(counts.parse, total + 1, 'key 89 is still retained and memo-hits');
  adapter.parseCssText('margin-top: 88px');
  assert.equal(counts.parse, total + 2, 'key 88 was evicted by the new insert');
});

test('HOTC06 memo is bound to the exporting binding identity', () => {
  const one = makeCountingBinding();
  const css = 'padding: 3px 4px';
  const r1 = one.adapter.parseCssText(css);
  one.adapter.parseCssText(css);
  assert.equal(one.counts.parse, 1);

  const two = makeCountingBinding();
  const r2 = two.adapter.parseCssText(css);
  assert.equal(two.counts.parse, 1, 'a different binding does not reuse another binding\'s memo');
  assert.deepEqual(r2, r1);
});

test('HOTC06 kernel failures are never memoized', () => {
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
    assert.throws(
      () => adapter.parseCssText('border-top: 1px solid red'),
      (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR,
    );
  }
  assert.equal(calls, 2, 'each failing parse re-enters the kernel');
});
