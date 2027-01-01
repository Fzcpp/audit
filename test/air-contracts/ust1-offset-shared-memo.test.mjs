import test from 'node:test';
import assert from 'node:assert/strict';

import {
  UST1_FNV1A32_OFFSET_BASIS,
  UST1_FNV1A32_PRIME,
  decodeUst1,
  decodeUst1FrozenShared,
  encodeUst1,
} from '../../src/air-contracts/ust1-codec.mjs';

const emptyTables = () => ({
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
});

// Deterministic pair of valid UST1 streams with equal byteLength (388) and
// equal memo FNV-1a-32 hash (0x03f8a867) over their little-endian u32 words.
// Searching for this pair in-test would take ~12378 + 13183 encodes, so the
// concrete strings are pinned here and re-verified at runtime via the
// exported FNV constants and decodeUst1 rather than trusted blindly.
const COLLISION_A = { hex: '0000305a', styleCount: 0 };
const COLLISION_B = { hex: '0000337f', styleCount: 1 };

function collisionStream({ hex, styleCount }) {
  return encodeUst1({ tables: emptyTables(), strings: [hex, `collide-${hex}`], styleCount });
}

function memoHashOf(bytes) {
  assert.equal(bytes.byteOffset % 4, 0);
  assert.equal(bytes.byteLength % 4, 0);
  const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2);
  let hash = UST1_FNV1A32_OFFSET_BASIS;
  for (let i = 0; i < words.length; i += 1) {
    hash = Math.imul(hash ^ words[i], UST1_FNV1A32_PRIME) >>> 0;
  }
  return hash >>> 0;
}

function stream(styleCount) {
  return encodeUst1({ tables: emptyTables(), strings: [`s-${styleCount}`], styleCount });
}

function stagedAt(bytes, offset, padding = 0) {
  const backing = new Uint8Array(offset + bytes.length + padding);
  backing.set(bytes, offset);
  return { backing, view: backing.subarray(offset, offset + bytes.length) };
}

function assertDeepFrozen(value, label) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true, `${label}: must be frozen`);
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], `${label}.${key}`);
}

test('M850 identical UST1 bytes at different arena byteOffsets hit the shared memo reference', () => {
  const bytes = stream(11);
  const first = decodeUst1FrozenShared(bytes);
  assertDeepFrozen(first, 'baseline shared');
  const baseline = decodeUst1(bytes);

  // Same content staged in fresh backing buffers at aligned offsets 0, 4, 64, 512.
  for (const offset of [0, 4, 64, 512]) {
    const { view } = stagedAt(bytes, offset, 16);
    assert.equal(view.byteOffset, offset);
    const hit = decodeUst1FrozenShared(view);
    assert.equal(hit, first, `aligned offset ${offset} must hit the same shared reference`);
  }

  // Unaligned views (offset 1, 3, 5) also hit through the byte-wise hash path.
  for (const offset of [1, 3, 5]) {
    const { view } = stagedAt(bytes, offset, 3);
    assert.equal(view.byteOffset, offset);
    const hit = decodeUst1FrozenShared(view);
    assert.equal(hit, first, `unaligned offset ${offset} must hit the same shared reference`);
  }

  // A fresh copy and an ArrayBuffer carry the same content too.
  assert.equal(decodeUst1FrozenShared(bytes.slice()), first);
  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  assert.equal(decodeUst1FrozenShared(arrayBuffer), first);

  // The memo hit is the shared frozen value, while decodeUst1 stays isolated.
  assert.deepEqual(first, baseline);
  for (const offset of [64, 5]) {
    const { view } = stagedAt(bytes, offset, 8);
    const clone = decodeUst1(view);
    assert.notEqual(clone, first, 'decodeUst1 must return an isolated clone on offset-view hit');
    assert.deepEqual(clone, baseline);
  }
});

test('M850 same byteLength with different content never false-hits across offsets', () => {
  const a = stream(21);
  const b = stream(22);
  assert.equal(a.length, b.length, 'fixture streams must share a byte length');

  const firstA = decodeUst1FrozenShared(a);
  assert.equal(firstA.styleCount, 21);
  const firstB = decodeUst1FrozenShared(b);
  assert.equal(firstB.styleCount, 22);
  assert.notEqual(firstB, firstA, 'different content with equal byteLength must not reuse the reference');

  // Staging both streams at nonzero, differing offsets changes nothing.
  const stagedA = stagedAt(a, 32, 16);
  const stagedB = stagedAt(b, 128, 16);
  assert.equal(decodeUst1FrozenShared(stagedA.view), firstA);
  assert.equal(decodeUst1FrozenShared(stagedB.view), firstB);
  assert.notEqual(decodeUst1FrozenShared(stagedB.view), firstA);

  // Fresh decodes agree with the shared values for both streams.
  assert.deepEqual(firstA, decodeUst1(a));
  assert.deepEqual(firstB, decodeUst1(b));

  // In-place overwrite on one staged view invalidates only its own content.
  stagedA.view.set(b);
  const sharedAfterOverwrite = decodeUst1FrozenShared(stagedA.view);
  assert.equal(sharedAfterOverwrite, firstB, 'overwritten view must decode as the new content');
  assert.equal(sharedAfterOverwrite.styleCount, 22);
  assert.equal(firstA.styleCount, 21, 'previously returned shared value stays intact');

  // The original untouched stream at another offset still hits its own entry.
  const restagedA = stagedAt(a, 96, 0);
  assert.equal(decodeUst1FrozenShared(restagedA.view).styleCount, 21);
  assert.notEqual(decodeUst1FrozenShared(restagedA.view), firstB);
});

test('M850 memo-hash collision with equal byteLength is rejected by byte-by-byte verification', () => {
  const a = collisionStream(COLLISION_A);
  const b = collisionStream(COLLISION_B);
  assert.equal(a.length, b.length, 'collision fixtures must share a byte length');
  assert.equal(memoHashOf(a), memoHashOf(b), 'collision fixtures must share the memo hash');
  assert.notDeepEqual(Array.from(a), Array.from(b), 'collision fixtures must differ byte-wise');

  const sharedA = decodeUst1FrozenShared(a);
  assert.equal(sharedA.styleCount, COLLISION_A.styleCount);
  assert.deepEqual(sharedA.strings, [COLLISION_A.hex, `collide-${COLLISION_A.hex}`]);

  const sharedB = decodeUst1FrozenShared(b);
  assert.notEqual(sharedB, sharedA, 'hash collision must not return the other stream value');
  assert.equal(sharedB.styleCount, COLLISION_B.styleCount);
  assert.deepEqual(sharedB.strings, [COLLISION_B.hex, `collide-${COLLISION_B.hex}`]);
  assert.deepEqual(sharedB, decodeUst1(b));
  assertDeepFrozen(sharedB, 'collision shared B');

  // Same key reused by B must not leave A's stale entry reachable: decoding A
  // again re-verifies bytes and yields A's content (fresh reference allowed).
  const sharedAAgain = decodeUst1FrozenShared(a);
  assert.equal(sharedAAgain.styleCount, COLLISION_A.styleCount);
  assert.deepEqual(sharedAAgain.strings, [COLLISION_A.hex, `collide-${COLLISION_A.hex}`]);
  assert.notEqual(sharedAAgain, sharedB);
});

test('M850 decodeUst1 isolated clones never alias the shared frozen value or each other', () => {
  const bytes = stream(31);
  const { view } = stagedAt(bytes, 12, 4);
  const shared = decodeUst1FrozenShared(view);
  const sharedSnapshot = structuredClone(shared);

  const cloneA = decodeUst1(view);
  const cloneB = decodeUst1(bytes);
  assert.notEqual(cloneA, shared);
  assert.notEqual(cloneB, shared);
  assert.notEqual(cloneA, cloneB);
  assert.notEqual(cloneA.header, cloneB.header);
  assert.notEqual(cloneA.tables, cloneB.tables);
  assert.notEqual(cloneA.strings, cloneB.strings);

  cloneA.styleCount = 12345;
  cloneA.header.magic = 0;
  cloneA.strings.push('mutated');
  cloneA.tables.gradients.push({ bogus: true });

  assert.equal(cloneB.styleCount, 31);
  assert.equal(cloneB.header.magic, 0x31545355);
  assert.deepEqual(cloneB.strings, [`s-31`]);
  assert.deepEqual(cloneB.tables.gradients, []);
  assert.equal(Object.isFrozen(cloneB), false, 'decodeUst1 clones remain mutable');
  assert.equal(Object.isFrozen(cloneA), false);

  const sharedAfter = decodeUst1FrozenShared(bytes);
  assert.equal(sharedAfter, shared, 'shared reference unaffected by clone mutation');
  assert.deepEqual(sharedAfter, sharedSnapshot);
  assert.deepEqual(decodeUst1(bytes), sharedSnapshot);
});

test('M850 decodeUst1FrozenShared values are deeply frozen including nested rows', () => {
  const doc = encodeUst1(
    {
      tables: {
        ...emptyTables(),
        gradients: [{ kind: 1, angle: { unit: 1, value: 45, pxTerm: 0 }, center: { x: { unit: 8, value: 10, pxTerm: 5 }, y: { unit: 1, value: 20, pxTerm: 0 } }, end: { x: { unit: 1, value: 30, pxTerm: 0 }, y: { unit: 8, value: 0, pxTerm: 2 } }, shape: 1, sizeKind: 1, sizeX: { unit: 1, value: 100, pxTerm: 0 }, sizeY: { unit: 8, value: 50, pxTerm: 3 }, stops: [{ offset: { unit: 1, value: 0, pxTerm: 0 }, color: [1, 0, 0, 1] }, { offset: { unit: 8, value: 50, pxTerm: 2 }, color: [0, 0.5, 1, 0.25] }] }],
      },
      strings: ['grad'],
      styleCount: 3,
    },
    { canonical: false },
  );
  const { view } = stagedAt(doc, 28, 4);
  const shared = decodeUst1FrozenShared(view);
  assertDeepFrozen(shared, 'shared');
  assert.equal(Object.isFrozen(shared.header), true);
  assert.equal(Object.isFrozen(shared.directory), true);
  assert.equal(Object.isFrozen(shared.strings), true);
  assert.equal(Object.isFrozen(shared.tables), true);
  assert.equal(Object.isFrozen(shared.tables.gradients), true);
  assert.equal(Object.isFrozen(shared.tables.gradients[0]), true);
  assert.equal(Object.isFrozen(shared.tables.gradients[0].stops), true);
  assert.equal(Object.isFrozen(shared.tables.gradients[0].stops[0]), true);
  assert.equal(Object.isFrozen(shared.tables.gradients[0].stops[0].color), true);
  assert.equal(Object.isFrozen(shared.tables.gradients[0].stops[0].offset), true);
  assert.equal(Object.isFrozen(shared.tables.gradients[0].center.x), true);

  // At a completely different offset the very same frozen object is returned.
  const restaged = stagedAt(doc, 1024, 0);
  assert.equal(decodeUst1FrozenShared(restaged.view), shared);
});
