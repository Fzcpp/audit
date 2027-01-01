/**
 * M460: the kernel resolver caches decoded UST1 side tables against a content
 * fingerprint of `out.sideBytes` (byte length + FNV-1a + wasm side-row counts,
 * 8-entry LRU, exact byte compare on hit). The adapter slices a fresh
 * `Uint8Array` from wasm memory on every `readOutputs()`, so hits must key on
 * bytes, never object identity; a single changed byte re-decodes, and cached
 * graphs are frozen so caller mutations cannot poison the cache.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { doc, el } from './helpers.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

let cachedCoreModule = null;
function coreModule() {
  if (cachedCoreModule === null) {
    cachedCoreModule = new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL)));
  }
  return cachedCoreModule;
}

// Wrap the real wasm exports so the test can capture every UST1 side-table
// dump the adapter reads (`air_style_side_bytes_ptr` + `_len`) and prove each
// read hands the resolver a distinct Uint8Array buffer.
function instrumentedCore() {
  const instance = new WebAssembly.Instance(coreModule(), {});
  const real = instance.exports;
  const reads = [];
  const wrapped = {};
  for (const key of Object.keys(real)) {
    if (key === 'air_style_side_bytes_ptr') {
      wrapped[key] = (...args) => {
        const ptr = real.air_style_side_bytes_ptr(...args);
        const len = real.air_style_side_bytes_len(...args);
        reads.push(len > 0 ? new Uint8Array(real.memory.buffer, ptr, len).slice() : new Uint8Array(0));
        return ptr;
      };
    } else {
      wrapped[key] = real[key];
    }
  }
  return { core: { exports: wrapped, memory: real.memory }, reads };
}

function makeHarness() {
  const { core, reads } = instrumentedCore();
  const harness = createKernelTestHarness(
    [{ selector: '.card', declarations: { backgroundImage: 'url(a.png)', fontFamily: 'FooFont', color: '#112233' } }],
    { core },
  );
  const card = el('div', { className: 'card', style: { backgroundImage: 'url(a.png)' } });
  const root = doc([card]);
  return { harness, reads, card, root };
}

function imageUrlOf(tables) {
  const imgRow = tables.images[0];
  if (!imgRow) return null;
  return tables.resources[imgRow.resourceId - 1] ?? null;
}

test('M460 identical sideBytes across resolves decode once and reuse the cached graph', () => {
  const { harness, reads, root } = makeHarness();
  try {
    const first = harness.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(harness.stats.sideTableDecodeCount, 1, 'first resolve decodes the UST1 stream');
    assert.equal(harness.stats.sideTableCacheHitCount, 0);
    assert.equal(reads.length, 1);
    const firstTables = first.sideTablesV2;
    assert.equal(imageUrlOf(firstTables), 'a.png');
    assert.deepEqual(firstTables.resources, ['a.png']);

    const second = harness.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(reads.length, 2, 'every resolve still reads the side bytes from wasm');
    assert.notEqual(reads[0], reads[1], 'adapter hands out a fresh Uint8Array per read');
    assert.deepEqual(Array.from(reads[0]), Array.from(reads[1]), 'stream content is byte-identical');
    assert.equal(harness.stats.sideTableDecodeCount, 1, 'identical bytes skip decodeSideTables');
    assert.equal(harness.stats.sideTableCacheHitCount, 1, 'second pass is a cache hit');
    assert.equal(second.sideTablesV2, firstTables, 'cache returns the same decoded graph');
    assert.equal(imageUrlOf(second.sideTablesV2), 'a.png');
  } finally {
    harness.dispose();
  }
});

test('M460 changing a single side-table byte invalidates the cache and re-decodes', () => {
  const { harness, reads, card, root } = makeHarness();
  try {
    const first = harness.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(imageUrlOf(first.sideTablesV2), 'a.png');
    assert.equal(harness.stats.sideTableDecodeCount, 1);

    card.style.backgroundImage = 'url(b.png)';
    const second = harness.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(harness.stats.sideTableDecodeCount, 2, 'changed bytes re-decode');
    assert.equal(harness.stats.sideTableCacheHitCount, 0);
    assert.notEqual(second.sideTablesV2, first.sideTablesV2, 'stale graph is never reused');
    assert.equal(imageUrlOf(second.sideTablesV2), 'b.png', 'new values come from the new stream');
    assert.equal(imageUrlOf(first.sideTablesV2), 'a.png', 'earlier graph is untouched');

    // The byte diff is real, not a whole-stream re-encode: same length, few bytes.
    const before = reads[0];
    const after = reads[reads.length - 1];
    assert.equal(before.length, after.length, 'URL swap keeps the stream length');
    let diff = 0;
    for (let i = 0; i < before.length; i += 1) if (before[i] !== after[i]) diff += 1;
    assert.ok(diff > 0, 'at least one side-byte differs');

    // Reverting to the original content reuses the still-cached original graph
    // (the LRU holds both streams) without decoding again.
    card.style.backgroundImage = 'url(a.png)';
    const third = harness.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(harness.stats.sideTableDecodeCount, 2, 'reverted content hits the cached original');
    assert.equal(harness.stats.sideTableCacheHitCount, 1);
    assert.equal(third.sideTablesV2, first.sideTablesV2, 'same content, different buffer, same graph');
    assert.equal(imageUrlOf(third.sideTablesV2), 'a.png');
    const fourth = harness.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(harness.stats.sideTableDecodeCount, 2, 'stable content keeps hitting the cache');
    assert.equal(harness.stats.sideTableCacheHitCount, 2);
    assert.equal(fourth.sideTablesV2, first.sideTablesV2);
  } finally {
    harness.dispose();
  }
});

test('M460 cached side tables are frozen so caller mutations cannot poison the cache', () => {
  const { harness, root } = makeHarness();
  try {
    const first = harness.resolveTree(root, { viewport: VIEWPORT });
    const tables = first.sideTablesV2;
    assert.equal(Object.isFrozen(tables), true, 'container is frozen');
    assert.equal(Object.isFrozen(tables.resources), true, 'string pools are frozen');
    assert.equal(Object.isFrozen(tables.images), true, 'typed rows are frozen');
    assert.equal(Object.isFrozen(tables.images[0]), true, 'nested row objects are frozen');
    assert.throws(() => { tables.resources.push('evil.png'); }, TypeError, 'mutation throws in strict mode');
    assert.throws(() => { tables.images[0].resourceId = 99; }, TypeError, 'nested mutation throws in strict mode');
    assert.equal(imageUrlOf(tables), 'a.png', 'cached graph is intact after the rejected mutation');

    const second = harness.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(harness.stats.sideTableCacheHitCount, 1);
    assert.equal(second.sideTablesV2, tables);
    assert.equal(imageUrlOf(second.sideTablesV2), 'a.png');
  } finally {
    harness.dispose();
  }
});

test('M460 side-table cache is bounded to 8 entries and invalidateAll/dispose clear it', () => {
  const { harness, card, root } = makeHarness();
  try {
    // 9 distinct streams in sequence: the first falls out of the 8-entry LRU.
    for (let i = 0; i < 9; i += 1) {
      card.style.backgroundImage = `url(img-${i}.png)`;
      const res = harness.resolveTree(root, { viewport: VIEWPORT });
      assert.equal(imageUrlOf(res.sideTablesV2), `img-${i}.png`);
    }
    assert.equal(harness.stats.sideTableDecodeCount, 9, 'each distinct stream decodes once');
    assert.equal(harness.stats.sideTableCacheHitCount, 0);

    // The most recent stream is still cached...
    card.style.backgroundImage = 'url(img-8.png)';
    const latest = harness.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(harness.stats.sideTableDecodeCount, 9, 'newest entry still hits');
    assert.equal(harness.stats.sideTableCacheHitCount, 1);
    assert.equal(imageUrlOf(latest.sideTablesV2), 'img-8.png');

    // ...while the evicted first stream must decode again.
    card.style.backgroundImage = 'url(img-0.png)';
    const oldest = harness.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(harness.stats.sideTableDecodeCount, 10, 'evicted entry re-decodes');
    assert.equal(imageUrlOf(oldest.sideTablesV2), 'img-0.png');

    harness.invalidateAll();
    card.style.backgroundImage = 'url(img-0.png)';
    const afterInvalidate = harness.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(harness.stats.sideTableDecodeCount, 11, 'invalidateAll clears the side-table cache');
    assert.equal(imageUrlOf(afterInvalidate.sideTablesV2), 'img-0.png');
  } finally {
    harness.dispose();
  }
  assert.equal(harness.stats.sideTableDecodeCount, 11, 'dispose does not decode again');
});
