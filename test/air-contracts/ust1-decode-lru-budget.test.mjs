import test from 'node:test';
import assert from 'node:assert/strict';

import {
  UST1_FNV1A32_OFFSET_BASIS,
  UST1_FNV1A32_PRIME,
  decodeUst1FrozenShared,
  encodeUst1,
} from '../../src/air-contracts/ust1-codec.mjs';

const CODEC_MODULE_URL = new URL('../../src/air-contracts/ust1-codec.mjs', import.meta.url).href;
const MAX_BYTES = 16 * 1024 * 1024;
const LARGE_PAYLOAD_LEN = 600000;

const BASELINE_EXPORTS = Object.freeze([
  'UST1_FLAG_CANONICAL_SORTED_ROWS',
  'UST1_FLAG_HAS_STRING_POOL',
  'UST1_FNV1A32_OFFSET_BASIS',
  'UST1_FNV1A32_PRIME',
  'UST1_GRID_AUTO_FLOW_COLUMN',
  'UST1_GRID_AUTO_FLOW_DENSE',
  'UST1_GRID_AUTO_FLOW_KNOWN',
  'UST1_GRID_AUTO_FLOW_ROW',
  'UST1_GRID_CANONICAL_BASE_FIELD_MASK',
  'UST1_GRID_CANONICAL_FIELD_MASK',
  'UST1_GRID_EXT_AUTO_COLUMNS',
  'UST1_GRID_EXT_AUTO_FLOW',
  'UST1_GRID_EXT_AUTO_ROWS',
  'UST1_GRID_EXT_FLAGS',
  'UST1_GRID_EXT_PLACEMENT',
  'UST1_GRID_FLAGS_KNOWN',
  'UST1_GRID_FLAG_EXPLICIT',
  'UST1_GRID_KNOWN_FIELD_MASK',
  'UST1_GRID_LINE_AUTO',
  'UST1_GRID_LINE_INTEGER',
  'UST1_GRID_LINE_NAMED',
  'UST1_GRID_LINE_SPAN',
  'UST1_GRID_LINE_SPAN_NAMED',
  'UST1_GRID_PAYLOAD_FIELD_MASK',
  'UST1_HEADER_WORDS',
  'UST1_KNOWN_FLAGS',
  'UST1_MAGIC_BYTES',
  'UST1_MAGIC_WORD',
  'UST1_MAX_CHILDREN',
  'UST1_MAX_ROWS_PER_TABLE',
  'UST1_MAX_TRACK_DEPTH',
  'UST1_MAX_WORDS',
  'UST1_ROWS_BASE_OFFSET_WORDS',
  'UST1_SCHEMA_REV',
  'UST1_STYLE_SCHEMA_REV',
  'UST1_TABLE_COUNT',
  'UST1_TABLE_DIR_ENTRY_WORDS',
  'UST1_TABLE_DIR_OFFSET_WORDS',
  'UST1_TABLE_DIR_WORDS',
  'UST1_TABLE_KIND',
  'UST1_TABLE_VERSION',
  'UST1_TEXT_EXTRAS_CANONICAL_FIELD_MASK',
  'UST1_TEXT_EXTRAS_EXT_BORDER_COLORS',
  'UST1_TEXT_EXTRAS_EXT_FONT_CHAIN_ID',
  'UST1_TEXT_EXTRAS_KNOWN_FIELD_MASK',
  'UST1_TEXT_EXTRAS_PAYLOAD_FIELD_MASK',
  'UST1_VERSION',
  'asv2ToUst1',
  'decodeUst1',
  'decodeUst1Clearable',
  'decodeUst1FrozenShared',
  'encodeUst1',
  'getUst1String',
  'ust1GridTracksFieldMask',
  'ust1TextExtrasFieldMask',
  'ust1ToAsv2',
  'validateUst1',
]);

let freshModuleSeq = 0;

function freshCodec() {
  freshModuleSeq += 1;
  return import(`${CODEC_MODULE_URL}?m934-fresh=${freshModuleSeq}`);
}

function emptyTables() {
  return {
    gradients: [],
    shadows: [],
    transforms: [],
    clipShapes: [],
    filters: [],
    backdropFilters: [],
    backgroundLayers: [],
    gridTracks: [],
    animations: [],
    textExtras: [],
    tableStyles: [],
    images: [],
  };
}

function pad3(value) {
  return String(value).padStart(3, '0');
}

function stagedAt(bytes, offset, padding = 0) {
  const backing = new Uint8Array(offset + bytes.length + padding);
  backing.fill(0x5a);
  backing.set(bytes, offset);
  return { backing, view: backing.subarray(offset, offset + bytes.length) };
}

function memoHash(bytes) {
  assert.equal(bytes.byteOffset % 4, 0);
  assert.equal(bytes.byteLength % 4, 0);
  const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2);
  let hash = UST1_FNV1A32_OFFSET_BASIS;
  for (let i = 0; i < words.length; i += 1) {
    hash = Math.imul(hash ^ words[i], UST1_FNV1A32_PRIME) >>> 0;
  }
  return hash >>> 0;
}

function assertDeepFrozen(value, label, seen = new Set()) {
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, `${label}: must be frozen`);
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], `${label}.${key}`, seen);
}

function largeStream(codec, index) {
  const tag = `lg-${pad3(index)}`;
  const payload = `${tag}|${'x'.repeat(LARGE_PAYLOAD_LEN - tag.length - 1)}`;
  const bytes = codec.encodeUst1(
    { tables: emptyTables(), strings: [tag, `m-${tag}`, payload], styleCount: 1000 + index },
    { canonical: false },
  );
  return { bytes, tag, payload };
}

test('M934 80-stream working set keeps the same shared references on repeat passes', async (t) => {
  const codec = await freshCodec();
  const streams = [];
  for (let i = 0; i < 80; i += 1) {
    const label = `ws-${pad3(i)}`;
    streams.push(codec.encodeUst1(
      { tables: emptyTables(), strings: [label, `${label}-tag`], styleCount: i },
      { canonical: false },
    ));
  }

  const round1 = streams.map((bytes) => codec.decodeUst1FrozenShared(bytes));
  assert.equal(new Set(round1).size, 80, '80 distinct streams must decode to 80 distinct references');
  for (let i = 0; i < 80; i += 1) {
    assert.equal(round1[i].styleCount, i);
    assert.deepEqual(round1[i].strings, [`ws-${pad3(i)}`, `ws-${pad3(i)}-tag`]);
    assertDeepFrozen(round1[i], `round1[${i}]`);
  }

  let identityHits = 0;
  const round2 = new Array(80);
  for (let i = 0; i < 80; i += 1) {
    round2[i] = codec.decodeUst1FrozenShared(streams[i]);
    assert.equal(round2[i], round1[i], `round2 stream ${i} must hit the same shared reference`);
    identityHits += 1;
  }
  for (let round = 2; round < 4; round += 1) {
    for (let i = 0; i < 80; i += 1) {
      assert.equal(codec.decodeUst1FrozenShared(streams[i]), round1[i], `round ${round} stream ${i} must stay shared`);
      identityHits += 1;
    }
  }
  t.diagnostic(`M934 80-stream working set: 80 round-1 misses, ${identityHits}/240 identity hits over rounds 2-4 (100%)`);
});

test('M934 unaligned byteOffset views (1..3) hit the same shared memo reference', async () => {
  const codec = await freshCodec();
  const bytes = codec.encodeUst1(
    { tables: emptyTables(), strings: ['align-a', 'align-b'], styleCount: 37 },
    { canonical: false },
  );
  const baseline = codec.decodeUst1FrozenShared(bytes);
  assertDeepFrozen(baseline, 'unaligned baseline');
  assert.equal(baseline.styleCount, 37);

  for (const offset of [1, 2, 3]) {
    const { view } = stagedAt(bytes, offset, 2);
    assert.equal(view.byteOffset, offset);
    const hit = codec.decodeUst1FrozenShared(view);
    assert.equal(hit, baseline, `unaligned offset ${offset} must hit the shared reference`);
  }

  const copy = bytes.slice();
  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  assert.equal(codec.decodeUst1FrozenShared(copy), baseline);
  assert.equal(codec.decodeUst1FrozenShared(arrayBuffer), baseline);
});

test('M934 hash-colliding entries share a bucket yet never cross-hit and evict cleanly', async () => {
  const codec = await freshCodec();
  const empty = emptyTables();
  const a = codec.encodeUst1({ tables: empty, strings: ['0000305a', 'collide-0000305a'], styleCount: 0 }, { canonical: false });
  const b = codec.encodeUst1({ tables: empty, strings: ['0000337f', 'collide-0000337f'], styleCount: 1 }, { canonical: false });
  assert.equal(a.byteLength, b.byteLength);
  assert.equal(memoHash(a), memoHash(b), 'fixture streams must share the memo hash');
  assert.notDeepEqual(Array.from(a), Array.from(b));

  const firstA = codec.decodeUst1FrozenShared(a);
  const firstB = codec.decodeUst1FrozenShared(b);
  assert.notEqual(firstA, firstB);
  assert.equal(firstA.styleCount, 0);
  assert.equal(firstB.styleCount, 1);
  assert.deepEqual(firstA.strings, ['0000305a', 'collide-0000305a']);
  assert.deepEqual(firstB.strings, ['0000337f', 'collide-0000337f']);
  assert.equal(codec.decodeUst1FrozenShared(a), firstA);
  assert.equal(codec.decodeUst1FrozenShared(b), firstB);

  const fillers = [];
  const fillerRefs = [];
  for (let i = 0; i < 256; i += 1) {
    const bytes = codec.encodeUst1(
      { tables: emptyTables(), strings: [`fill-${pad3(i)}`], styleCount: 5000 + i },
      { canonical: false },
    );
    fillers.push(bytes);
    fillerRefs.push(codec.decodeUst1FrozenShared(bytes));
  }

  // Both colliding entries counted toward the 256-entry budget, so the two
  // newest fillers evicted them (first entry shrinks the bucket, second
  // empties and deletes it).
  for (let i = 0; i < 256; i += 1) {
    assert.equal(codec.decodeUst1FrozenShared(fillers[i]), fillerRefs[i], `filler ${i} must stay retained`);
  }
  const secondB = codec.decodeUst1FrozenShared(b);
  assert.notEqual(secondB, firstB, 'colliding entry B must miss after its bucket was evicted');
  assert.equal(secondB.styleCount, 1);
  assert.deepEqual(secondB.strings, ['0000337f', 'collide-0000337f']);
  const secondA = codec.decodeUst1FrozenShared(a);
  assert.notEqual(secondA, firstA, 'colliding entry A must miss after its bucket was evicted');
  assert.notEqual(secondA, secondB);
  assert.equal(secondA.styleCount, 0);
  assert.deepEqual(secondA.strings, ['0000305a', 'collide-0000305a']);
  assert.equal(codec.decodeUst1FrozenShared(a), secondA);
  assert.equal(codec.decodeUst1FrozenShared(b), secondB);
});

test('M934 entry-count budget evicts the oldest entries beyond 256', async () => {
  const codec = await freshCodec();
  const streams = [];
  const firstRefs = [];
  for (let i = 0; i < 300; i += 1) {
    const label = `cnt-${pad3(i)}`;
    const bytes = codec.encodeUst1(
      { tables: emptyTables(), strings: [label], styleCount: i },
      { canonical: false },
    );
    streams.push(bytes);
    firstRefs.push(codec.decodeUst1FrozenShared(bytes));
  }
  for (let i = 0; i < 300; i += 1) {
    assert.equal(firstRefs[i].styleCount, i);
    assert.equal(firstRefs[i].strings[0], `cnt-${pad3(i)}`);
  }

  for (let i = 44; i < 300; i += 1) {
    assert.equal(codec.decodeUst1FrozenShared(streams[i]), firstRefs[i], `stream ${i} must stay retained`);
  }
  for (let i = 0; i < 44; i += 1) {
    const again = codec.decodeUst1FrozenShared(streams[i]);
    assert.notEqual(again, firstRefs[i], `stream ${i} must have been evicted at the 256-entry cap`);
    assert.equal(again.styleCount, i);
    assert.equal(again.strings[0], `cnt-${pad3(i)}`);
  }
  // Re-inserting 0..43 pushed out the oldest 44 of the retained window
  // (44..87); 88..299 keep their shared references.
  for (let i = 88; i < 300; i += 1) {
    assert.equal(codec.decodeUst1FrozenShared(streams[i]), firstRefs[i], `stream ${i} must still be retained`);
  }
  for (let i = 44; i < 88; i += 1) {
    assert.notEqual(codec.decodeUst1FrozenShared(streams[i]), firstRefs[i], `stream ${i} must now be evicted`);
  }
});

test('M934 byte budget keeps exactly the newest 27 large streams and evicts by exact byte count', async (t) => {
  const codec = await freshCodec();
  const LARGE_COUNT = 40;
  const prepared = [];
  for (let i = 0; i < LARGE_COUNT; i += 1) prepared.push(largeStream(codec, i));
  const S = prepared[0].bytes.byteLength;
  assert.ok(S > 590000 && S < 610000, `large fixture is ~600 KB, got ${S}`);
  for (let i = 1; i < LARGE_COUNT; i += 1) {
    assert.equal(prepared[i].bytes.byteLength, S, `large stream ${i} must share fixture size`);
  }
  const fit = Math.floor(MAX_BYTES / S);
  assert.equal(fit, 27, '16 MiB holds 27 six-hundred-KB streams, not 28');
  assert.ok(fit * S <= MAX_BYTES);
  assert.ok((fit + 1) * S > MAX_BYTES);
  assert.ok(LARGE_COUNT * S > MAX_BYTES * 1.4, 'fixture working set must exceed the byte budget');

  // Reuse one staging buffer so every decode would expose aliasing against a
  // later overwrite; the 40 streams total ~24 MB > 16 MiB budget.
  const staging = new Uint8Array(S);
  const refs = new Array(LARGE_COUNT);
  for (let i = 0; i < LARGE_COUNT; i += 1) {
    staging.set(prepared[i].bytes);
    refs[i] = codec.decodeUst1FrozenShared(staging);
  }
  for (let i = 0; i < LARGE_COUNT; i += 1) {
    assert.equal(refs[i].styleCount, 1000 + i);
    assert.deepEqual(refs[i].strings, [prepared[i].tag, `m-${prepared[i].tag}`, prepared[i].payload]);
  }

  const retainedStart = LARGE_COUNT - fit;
  assert.equal(retainedStart, 13);
  for (let i = retainedStart; i < LARGE_COUNT; i += 1) {
    staging.set(prepared[i].bytes);
    assert.equal(codec.decodeUst1FrozenShared(staging), refs[i], `large stream ${i} must hit within the byte budget`);
  }
  // The 16 MiB byte budget only fits 27 of the 40 large streams, so the
  // first 13 (wider than the 8 a 32-entry cap would allow) must already be
  // evicted right after the first pass.
  for (let i = 0; i < retainedStart; i += 1) {
    staging.set(prepared[i].bytes);
    assert.notEqual(
      codec.decodeUst1FrozenShared(staging),
      refs[i],
      `large stream ${i} must be evicted by the byte budget right after the first pass`,
    );
  }
  t.diagnostic(
    `M934 byte budget: stream ${S} B, ${MAX_BYTES} B budget retains ${fit} entries (${fit * S} B <= budget; ${(fit + 1) * S} B > budget), 40 streams = ${LARGE_COUNT * S} B`,
  );

  for (let i = 0; i < retainedStart; i += 1) {
    staging.set(prepared[i].bytes);
    const again = codec.decodeUst1FrozenShared(staging);
    assert.notEqual(again, refs[i], `large stream ${i} must stay evicted by the byte budget`);
    assert.equal(again.styleCount, 1000 + i);
    assert.deepEqual(again.strings, [prepared[i].tag, `m-${prepared[i].tag}`, prepared[i].payload]);
  }
  // Re-inserting 0..12 pushed out 13..25; 26..39 still hit their shared refs.
  for (let i = 26; i < LARGE_COUNT; i += 1) {
    staging.set(prepared[i].bytes);
    assert.equal(codec.decodeUst1FrozenShared(staging), refs[i], `large stream ${i} must stay retained`);
  }
  for (let i = retainedStart; i < 26; i += 1) {
    staging.set(prepared[i].bytes);
    assert.notEqual(codec.decodeUst1FrozenShared(staging), refs[i], `large stream ${i} must miss after the second eviction wave`);
  }
  staging.set(prepared[13].bytes);
  const evicted13 = codec.decodeUst1FrozenShared(staging);
  assert.equal(evicted13.styleCount, 1013);
  assert.deepEqual(evicted13.strings, [prepared[13].tag, `m-${prepared[13].tag}`, prepared[13].payload]);
});

test('M934 streams above the 16 MiB byte budget bypass the memo and stay fresh', async () => {
  const codec = await freshCodec();
  const tag = 'oversize';
  const payloadLength = MAX_BYTES + 4096;
  const payload = `${tag}|${'y'.repeat(payloadLength - tag.length - 1)}`;
  const bytes = codec.encodeUst1(
    { tables: emptyTables(), strings: ['ov', payload], styleCount: 9 },
    { canonical: false },
  );
  assert.ok(bytes.byteLength > MAX_BYTES, `oversized fixture must exceed the byte budget, got ${bytes.byteLength}`);

  const first = codec.decodeUst1FrozenShared(bytes);
  const second = codec.decodeUst1FrozenShared(bytes.slice());
  assert.notEqual(second, first, 'streams above the byte budget must not be memoized');
  for (const value of [first, second]) {
    assert.equal(value.styleCount, 9);
    assert.deepEqual(value.strings, ['ov', payload]);
    assertDeepFrozen(value, 'oversized shared value');
  }
});

test('M934 module export surface is unchanged', async () => {
  const codec = await import(CODEC_MODULE_URL);
  assert.deepEqual(Object.keys(codec).sort(), [...BASELINE_EXPORTS]);
  assert.equal(BASELINE_EXPORTS.length, 57);
});
