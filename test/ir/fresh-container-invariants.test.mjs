import test from 'node:test';
import assert from 'node:assert/strict';
import {
  IrContainer,
  MAGIC,
  MAGIC_BYTES,
  align4,
  buildContainer,
  buildStringPool,
  buildStringsSection,
  createStringPool,
  encodeStringPool,
  decodeStringPool,
  getString,
  openContainer,
  stringPoolByteLength,
} from '../../src/ir/container.mjs';

// A genuine Uint8Array view cannot be made read-only: integer-indexed exotic
// objects reject accessor shadowing and freeze, and .buffer/.subarray expose
// the live store. A Proxy facade would restore write rejection only by
// breaking ArrayBuffer.isView/structuredClone/buildContainer acceptance.
// MAGIC_BYTES therefore stays a plain view (like LK2_MAGIC_BYTES); safety
// comes from internal callers using the MAGIC string, never this export.
test('MAGIC_BYTES keeps the plain Uint8Array view contract and cannot corrupt module builds', () => {
  assert.deepEqual(Array.from(MAGIC_BYTES), [0x41, 0x49, 0x52, 0x31]);
  assert.equal(MAGIC_BYTES instanceof Uint8Array, true);
  assert.equal(ArrayBuffer.isView(MAGIC_BYTES), true);
  assert.equal(MAGIC_BYTES.constructor, Uint8Array);
  assert.equal(Object.prototype.toString.call(MAGIC_BYTES), '[object Uint8Array]');
  assert.equal(MAGIC_BYTES.length, 4);
  assert.equal(MAGIC_BYTES.byteLength, 4);
  assert.deepEqual(Array.from(structuredClone(MAGIC_BYTES)), [0x41, 0x49, 0x52, 0x31]);
  assert.deepEqual(Array.from(Uint8Array.from(MAGIC_BYTES)), [0x41, 0x49, 0x52, 0x31]);
  assert.deepEqual([...MAGIC_BYTES], [0x41, 0x49, 0x52, 0x31]);

  // buildContainer must accept MAGIC_BYTES itself as section bytes (base behavior).
  const ab = buildContainer([{ sectionType: 1, bytes: MAGIC_BYTES }]);
  const opened = openContainer(ab);
  assert.equal(opened.sectionCount, 1);
  assert.deepEqual(Array.from(opened.viewU8(0)), [0x41, 0x49, 0x52, 0x31]);

  // Every mutation channel is probed; none may reach module internals.
  // (The export itself is a plain view, so writes to it are the caller's own
  // copy-on-write problem — restore it afterwards for later assertions.)
  const attacks = [
    () => { MAGIC_BYTES[0] = 0x58; },
    () => MAGIC_BYTES.fill(0x58),
    () => MAGIC_BYTES.set([0x58]),
    () => MAGIC_BYTES.copyWithin(0, 1),
    () => MAGIC_BYTES.sort(),
    () => MAGIC_BYTES.reverse(),
    () => { new Uint8Array(MAGIC_BYTES.buffer)[0] = 0x58; },
    () => { MAGIC_BYTES.subarray(0, 2)[0] = 0x58; },
    () => { new DataView(MAGIC_BYTES.buffer).setUint8(0, 0x58); },
  ];
  for (const attack of attacks) {
    try { attack(); } catch { /* read-only channels may throw; both are fine */ }
    MAGIC_BYTES.set([0x41, 0x49, 0x52, 0x31]);
    const after = buildContainer([{ sectionType: 1, bytes: Uint8Array.of(1, 2, 3, 4) }]);
    assert.equal(openContainer(after).magic, 'AIR1', 'module magic must survive caller mutation of the export');
    assert.equal(MAGIC, 'AIR1');
  }
  MAGIC_BYTES.set([0x41, 0x49, 0x52, 0x31]);
  assert.deepEqual(Array.from(MAGIC_BYTES), [0x41, 0x49, 0x52, 0x31]);
});

test('align4 rejects non-finite, fractional and unsafe integers instead of silently rounding', () => {
  assert.equal(align4(0), 0);
  assert.equal(align4(1), 4);
  assert.equal(align4(4), 4);
  assert.equal(align4(5), 8);
  assert.equal(align4(Number.MAX_SAFE_INTEGER), 9007199254740992);
  assert.throws(() => align4(NaN), /align4/i);
  assert.throws(() => align4(Infinity), /align4/i);
  assert.throws(() => align4(-Infinity), /align4/i);
  assert.throws(() => align4(2.5), /align4/i);
  assert.throws(() => align4(-1), /align4/i);
  assert.throws(() => align4(2 ** 53), /align4/i, '2**53 is not a safe integer and must not pass as an exact offset');
  assert.throws(() => align4(2 ** 53 + 2), /align4/i);
  assert.throws(() => align4('8'), /align4/i);
});

test('IrContainer sections are frozen copies: external mutation cannot corrupt later views', () => {
  const ab = buildContainer([
    { sectionType: 1, elementStride: 4, bytes: new Float32Array([1, 2]) },
    { sectionType: 2, bytes: Uint8Array.of(5, 6, 7, 8) },
  ]);
  const c = openContainer(ab);
  assert.equal(Object.isFrozen(c.sections), true);
  assert.equal(Object.isFrozen(c.sections[0]), true);
  assert.throws(() => { c.sections[0].byteLength = 9999; }, TypeError);
  assert.throws(() => { c.sections[0].byteOffset = 0; }, TypeError);
  assert.throws(() => { c.sections.push({ sectionType: 99 }); }, TypeError);

  // Views and lookups still reflect the on-disk directory, not the attack.
  assert.equal(c.section(0).byteLength, 8);
  assert.equal(c.viewU8(0).byteLength, 8);
  assert.equal(c.viewF32(0).length, 2);
  assert.equal(c.sectionCount, 2);
  assert.equal(c.sections.length, 2);
  assert.equal(c.hasSection(99), false);
  assert.throws(() => c.section(2), /out of range/i);
});

test('IrContainer constructor copies caller section objects instead of aliasing them', () => {
  const ab = buildContainer([{ sectionType: 1, bytes: Uint8Array.of(1, 2, 3, 4) }]);
  const c = openContainer(ab);
  const callerMeta = { ...c.section(0) };
  const direct = new IrContainer(
    c.bytes,
    {
      formatVersion: c.formatVersion,
      headerSize: c.headerSize,
      flags: c.flags,
      schemaHash: c.schemaHash,
      engineHash: c.engineHash,
      fontProfileHash: c.fontProfileHash,
    },
    [callerMeta],
  );
  callerMeta.byteLength = 9999;
  callerMeta.byteOffset = 0;
  assert.equal(direct.section(0).byteLength, 4, 'later caller mutation must not leak into the container');
  assert.equal(direct.viewU8(0).byteLength, 4);
  assert.throws(() => new IrContainer(c.bytes, {}, null), /sections must be an array/i);
});

test('createStringPool copies typed inputs and validates plain-array values before coercion', () => {
  const offsetsIn = Uint32Array.of(0, 2, 2);
  const unitsIn = Uint16Array.of(0x61, 0x62);
  const pool = createStringPool(offsetsIn, unitsIn);
  assert.equal(pool.offsets === offsetsIn, false, 'offsets must be a copy, not an alias');
  assert.equal(pool.units === unitsIn, false, 'units must be a copy, not an alias');
  offsetsIn[1] = 99;
  unitsIn[0] = 0x7a;
  assert.equal(pool.offsets[1], 2);
  assert.equal(getString(pool, 0), 'ab', 'corrupting the caller arrays after creation must not change the pool');

  const poolFromArrays = createStringPool([0, 2], [0x61, 0x62]);
  assert.deepEqual(Array.from(poolFromArrays.offsets), [0, 2]);
  assert.throws(() => createStringPool([0, 1.5, 2], [0x61, 0x62]), /offsets\[1\]/i);
  assert.throws(() => createStringPool([0, NaN, 2], [0x61, 0x62]), /offsets\[1\]/i);
  assert.throws(() => createStringPool([0, null, 2], [0x61, 0x62]), /offsets\[1\]/i);
  assert.throws(() => createStringPool([0, 2], [-1, 0x62]), /units\[0\]/i);
  assert.throws(() => createStringPool([0, 2], [65.9, 0x62]), /units\[0\]/i);
  assert.throws(() => createStringPool([0, 2], [null, 0x62]), /units\[0\]/i);
  assert.throws(() => createStringPool([0, 2], [undefined, 0x62]), /units\[0\]/i);
  // Downstream helpers inherit the same rejection instead of silently truncating.
  assert.throws(() => encodeStringPool({ offsets: [0, 1.5, 2], units: [0x61, 0x62] }), /offsets\[1\]/i);
  assert.throws(() => stringPoolByteLength({ offsets: [0, NaN, 2], units: [0x61, 0x62] }), /offsets\[1\]/i);
});

test('getString rejects corrupt plain-array offsets with negative, fractional or NaN bounds', () => {
  assert.throws(
    () => getString({ offsets: [-1, 1], units: [0x61, 0x62] }, 0),
    /corrupt offsets/i,
    'a negative start must not silently return an empty string',
  );
  assert.throws(
    () => getString({ offsets: [0.5, 1.5], units: Uint16Array.of(0x61, 0x62) }, 0),
    /corrupt offsets/i,
  );
  assert.throws(
    () => getString({ offsets: [0, NaN], units: [0x61, 0x62] }, 0),
    /corrupt offsets/i,
  );
  // Valid pools, including empty strings and a zero-string pool boundary, still behave.
  const pool = buildStringPool(['ab', '']);
  assert.equal(getString(pool, 0), 'ab');
  assert.equal(getString(pool, 1), '');
  assert.throws(() => getString(pool, 2), /out of range/i);
  assert.throws(() => getString({ offsets: [0], units: [] }, 0), /out of range/i);
});

test('buildStringsSection validates sectionType and flags as u16 instead of deferring to buildContainer', () => {
  assert.throws(() => buildStringsSection(['a'], NaN), /sectionType.*u16/i);
  assert.throws(() => buildStringsSection(['a'], 70000), /sectionType.*u16/i);
  assert.throws(() => buildStringsSection(['a'], 1.5), /sectionType.*u16/i);
  assert.throws(() => buildStringsSection(['a'], -1), /sectionType.*u16/i);
  assert.throws(() => buildStringsSection(['a'], 1, NaN), /flags.*u16/i);
  assert.throws(() => buildStringsSection(['a'], 1, 70000), /flags.*u16/i);

  const good = buildStringsSection(['a', 'b'], 77, 3);
  assert.equal(good.sectionType, 77);
  assert.equal(good.flags, 3);
  const ab = buildContainer([good]);
  const decoded = decodeStringPool(openContainer(ab).viewU8(0));
  assert.equal(getString(decoded, 0), 'a');
  assert.equal(getString(decoded, 1), 'b');
});
