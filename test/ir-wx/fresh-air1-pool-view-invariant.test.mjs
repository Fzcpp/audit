import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildContainer,
  buildStringsSection,
  openContainer,
} from '../../src/ir/container.mjs';
import { SEC_STRINGS } from '../../src/ir-loader/format.mjs';
import {
  listAir1StringPoolSections,
  openAir1StringPoolReader,
} from '../../src/ir-wx/air1-pool-view.mjs';

function twoPoolContainer() {
  return buildContainer([
    buildStringsSection(['pool-A'], SEC_STRINGS, 0),
    buildStringsSection(['pool-B-longer'], SEC_STRINGS, 0),
  ]);
}

test('fresh: mutated container.sections swap cannot cross-read the other pool (position/index invariant)', () => {
  const cont = openContainer(new Uint8Array(twoPoolContainer().slice()));
  // IrContainer.sections is frozen (M1107), so build the swapped view as a
  // NEW unfrozen array on a prototype-preserving shallow clone instead of
  // mutating the frozen original in place.
  const swapped = [...cont.sections];
  const tmp = swapped[0];
  swapped[0] = swapped[1];
  swapped[1] = tmp;
  // IrContainer methods (viewU8 etc.) live on the prototype, so spread alone
  // would lose them; Object.create + assign keeps prototype and own fields.
  const swappedCont = Object.assign(Object.create(Object.getPrototypeOf(cont)), cont, { sections: swapped });
  assert.equal(Object.isFrozen(swappedCont.sections), false, 'fixture array must be mutable to model a hostile swap');

  assert.throws(
    () => openAir1StringPoolReader(swappedCont, { sectionIndex: 0 }),
    (err) => err instanceof Error && /does not match its position/.test(err.message),
    'sectionIndex=0 on swapped sections must refuse, not silently read pool-B',
  );
  assert.throws(
    () => openAir1StringPoolReader(swappedCont, { sectionIndex: 1 }),
    /does not match its position/,
  );
  assert.throws(
    () => listAir1StringPoolSections(swappedCont),
    (err) => /does not match its position/.test(err.message),
    'listing swapped sections must refuse instead of reporting crossed indices',
  );
  // The frozen original is untouched and still opens both pools correctly.
  assert.equal(openAir1StringPoolReader(cont, { sectionIndex: 0 }).materializeString(0), 'pool-A');
  assert.equal(openAir1StringPoolReader(cont, { sectionIndex: 1 }).materializeString(0), 'pool-B-longer');
});

test('fresh: unmutated two-pool container still opens each section by index and refuses ambiguity without one', () => {
  const cont = openContainer(new Uint8Array(twoPoolContainer().slice()));
  assert.equal(openAir1StringPoolReader(cont, { sectionIndex: 0 }).materializeString(0), 'pool-A');
  assert.equal(openAir1StringPoolReader(cont, { sectionIndex: 1 }).materializeString(0), 'pool-B-longer');
  assert.throws(() => openAir1StringPoolReader(cont), /pass options.sectionIndex/);
  const listed = listAir1StringPoolSections(cont);
  assert.deepEqual(listed.map((s) => s.index), [0, 1]);
});

test('fresh: fake container-like whose section.index disagrees with viewU8 position fails closed', () => {
  const bytes = buildStringsSection(['hello', 'x'], SEC_STRINGS, 0).bytes;
  const fake = {
    sections: [{ index: 5, sectionType: SEC_STRINGS, flags: 0, elementStride: 0, elementCount: 2, byteOffset: 100, byteLength: bytes.byteLength }],
    viewU8(i) { return bytes; },
  };
  assert.throws(
    () => openAir1StringPoolReader(fake),
    /does not match its position/,
  );
  assert.throws(() => listAir1StringPoolSections(fake), /does not match its position/);
});

test('fresh: expectedVersion is honored for pre-opened containers, not silently ignored', () => {
  const buf = buildContainer([buildStringsSection(['a'], SEC_STRINGS, 0)]);
  const cont = openContainer(new Uint8Array(buf.slice()));
  assert.equal(cont.formatVersion, 1);

  assert.throws(
    () => openAir1StringPoolReader(cont, { expectedVersion: 99999 }),
    (err) => /formatVersion 1 does not match expectedVersion 99999/.test(err.message),
  );
  assert.throws(
    () => listAir1StringPoolSections(cont, { expectedVersion: 2 }),
    /does not match expectedVersion 2/,
  );
  assert.equal(openAir1StringPoolReader(cont, { expectedVersion: 1 }).materializeString(0), 'a');
  assert.equal(openAir1StringPoolReader(cont, { expectedVersion: undefined }).materializeString(0), 'a');
  // Raw bytes path keeps openContainer semantics.
  assert.throws(
    () => openAir1StringPoolReader(new Uint8Array(buf.slice()), { expectedVersion: 99999 }),
    /unsupported formatVersion/,
  );
});

test('fresh: container-like without a readable formatVersion refuses a pinned expectedVersion', () => {
  const bytes = buildStringsSection(['z'], SEC_STRINGS, 0).bytes;
  const fake = {
    sections: [{ index: 0, sectionType: SEC_STRINGS, flags: 0, elementStride: 0, elementCount: 1, byteOffset: 0, byteLength: bytes.byteLength }],
    viewU8() { return bytes; },
  };
  assert.equal(openAir1StringPoolReader(fake).materializeString(0), 'z', 'unpinned fake containers still open');
  assert.throws(
    () => openAir1StringPoolReader(fake, { expectedVersion: 1 }),
    /does not match expectedVersion 1/,
    'undefined formatVersion must not equal a pinned expectation',
  );
});

test('fresh: viewU8 failure surfaces section context with the original error as cause', () => {
  const bytes = buildStringsSection(['hello', 'x'], SEC_STRINGS, 0).bytes;
  const boom = new RangeError('section index out of range: 0 (sectionCount=0)');
  const fake = {
    sections: [{ index: 0, sectionType: SEC_STRINGS, flags: 0, elementStride: 0, elementCount: 2, byteOffset: 100, byteLength: bytes.byteLength }],
    viewU8() { throw boom; },
  };
  assert.throws(
    () => openAir1StringPoolReader(fake),
    (err) => err instanceof Error
      && /section\[0\] view failed/.test(err.message)
      && err.cause === boom,
  );
});

test('fresh: non-finite and fractional selectors stay rejected on both entry points', () => {
  const buf = buildContainer([buildStringsSection(['a'], SEC_STRINGS, 0)]);
  for (const bad of [NaN, Infinity, -Infinity, 2 ** 53, 0.5, -1, '0', null, true]) {
    assert.throws(
      () => openAir1StringPoolReader(buf, { sectionIndex: bad }),
      RangeError,
      `sectionIndex=${String(bad)}`,
    );
  }
  // list ignores sectionIndex by design (it lists, it does not select).
  assert.equal(listAir1StringPoolSections(buf, { sectionIndex: 99 }).length, 1);
  // sectionType strictness: no coercion in either direction.
  assert.deepEqual(listAir1StringPoolSections(buf, { sectionType: NaN }), []);
  assert.deepEqual(listAir1StringPoolSections(buf, { sectionType: '2' }), []);
  assert.throws(() => openAir1StringPoolReader(buf, { sectionType: 4294967297 }), /no section with sectionType/);
});

test('fresh: repeated opens and lists never share mutable state', () => {
  const buf = buildContainer([buildStringsSection(['one', 'two'], SEC_STRINGS, 0)]);
  const r1 = openAir1StringPoolReader(buf);
  const r2 = openAir1StringPoolReader(buf);
  r1.materializeString(0);
  assert.equal(r1.cacheEntryCount, 1);
  assert.equal(r2.cacheEntryCount, 0, 'second reader cache starts empty');
  r1.dispose();
  assert.equal(r2.materializeString(1), 'two', 'disposing one reader leaves the other intact');

  const l1 = listAir1StringPoolSections(buf);
  const l2 = listAir1StringPoolSections(buf);
  assert.notEqual(l1, l2);
  assert.notEqual(l1[0], l2[0]);
  l1[0].elementCount = 999;
  assert.equal(l2[0].elementCount, 2, 'mutating one listing leaks nowhere');
  assert.equal(listAir1StringPoolSections(buf)[0].elementCount, 2);

  assert.equal(Object.isFrozen(r2.sectionInfo), true);
  assert.equal('sectionInfo' in r2 && Object.keys(r2).includes('sectionInfo'), false, 'sectionInfo stays non-enumerable');
});

test('fresh: allowNonStringsSection (strict true only) selects by index but never widens stride/type gates', () => {
  const dummySec = { sectionType: 0x0003, flags: 0, elementStride: 4, elementCount: 1, bytes: Uint8Array.of(1, 2, 3, 4) };
  const buf = buildContainer([dummySec]);
  // Truthy non-true must not widen the type gate.
  assert.throws(
    () => openAir1StringPoolReader(buf, { sectionIndex: 0, allowNonStringsSection: 1 }),
    /has sectionType 3, expected 2/,
  );
  // Even strict true does not widen the stride=0 gate.
  assert.throws(
    () => openAir1StringPoolReader(buf, { sectionIndex: 0, allowNonStringsSection: true }),
    /elementStride must be 0, got 4/,
  );
});

test('fresh: directory elementCount vs pool stringCount mismatch keeps its stable error code', () => {
  const buf = buildContainer([buildStringsSection(['a', 'b'], SEC_STRINGS, 0)]);
  const dv = new DataView(new Uint8Array(buf).buffer);
  const count = dv.getUint16(24, true);
  let dirOffset = -1;
  for (let i = 0; i < count; i += 1) {
    const off = 28 + i * 20;
    if (dv.getUint16(off, true) === SEC_STRINGS) dirOffset = off;
  }
  assert.ok(dirOffset >= 0);
  dv.setUint32(dirOffset + 8, 5, true);
  assert.throws(
    () => openAir1StringPoolReader(buf),
    (err) => err.code === 'AIR1_STRING_POOL_COUNT_MISMATCH'
      && /elementCount 5/.test(err.message)
      && /stringCount 2/.test(err.message),
  );
});

test('fresh: sliced (non-zero base offset) containers report agreeing absolute offsets in list and sectionInfo', () => {
  const buf = buildContainer([buildStringsSection(['zz'], SEC_STRINGS, 0)]);
  const backing = new Uint8Array(buf.byteLength + 32);
  backing.set(new Uint8Array(buf), 32);
  const sliced = backing.subarray(32);
  const listed = listAir1StringPoolSections(sliced);
  const reader = openAir1StringPoolReader(sliced);
  assert.equal(reader.materializeString(0), 'zz');
  assert.equal(listed[0].absoluteByteOffset, 32 + listed[0].byteOffset);
  assert.equal(reader.sectionInfo.absoluteByteOffset, listed[0].absoluteByteOffset);
  assert.equal(reader.sectionInfo.index, listed[0].index);
});
