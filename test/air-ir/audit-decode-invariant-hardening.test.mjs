import test from 'node:test';
import assert from 'node:assert/strict';

import { SECTION_KIND as K } from '../../src/air-contracts/abi.mjs';
import {
  AirFormatError,
  AIR_ERROR_CODES,
  decodeAirPackage,
  encodeAirPackage,
  kindName as kindNameForTest,
} from '../../src/air-ir/index.mjs';

function samplePackage() {
  return encodeAirPackage({
    sections: [
      { kind: K.STRINGS, value: ['hello', 'world'] },
      {
        kind: K.NODES,
        value: [
          {
            parent: 0, firstChild: 0, nextSibling: 0,
            tagId: 7, flags: 0, textStrId: 0, styleClassId: 0,
            attrStart: 0, attrCount: 0, aux: 0,
          },
        ],
      },
    ],
  });
}

function assertAirError(fn, code) {
  let err = null;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'expected AirFormatError');
  assert.ok(err instanceof AirFormatError, `expected AirFormatError, got ${err.constructor.name}: ${err.message}`);
  assert.equal(err.name, 'AirFormatError');
  if (code) assert.equal(err.code, code, `expected code ${code}, got ${err.code} (${err.message})`);
  return err;
}

function revokedLike() {
  return new Proxy({}, {
    get() { throw new TypeError('revoked proxy'); },
    getPrototypeOf() { throw new TypeError('revoked proxy'); },
  });
}

test('invariant: caller buffer mutation after decode does not change getSection results', () => {
  const pkg = samplePackage();
  const dec = decodeAirPackage(pkg);
  const entry = dec.sections[0];
  assert.equal(entry.kind, K.STRINGS);
  const contentOffset = entry.offset + (2 + 2) * 4;
  assert.equal(String.fromCharCode(pkg[contentOffset]), 'h');
  pkg[contentOffset] = 0x58;
  assert.deepEqual(dec.getSection(K.STRINGS).value, ['hello', 'world']);
});

test('invariant: caller buffer corruption after decode does not break a previously valid package', () => {
  const pkg = samplePackage();
  const dec = decodeAirPackage(pkg);
  const dv = new DataView(pkg.buffer, pkg.byteOffset, pkg.byteLength);
  dv.setUint32(16 + 12, 99, true);
  const nodes = dec.getSection(K.NODES);
  assert.equal(nodes.itemCount, 1);
  assert.equal(nodes.value[0].tagId, 7);
  assert.equal(dec.hasSection(K.NODES), true);
});

test('invariant: returned header and sections are immutable snapshots', () => {
  const dec = decodeAirPackage(samplePackage());
  assert.ok(Object.isFrozen(dec.header));
  assert.ok(Object.isFrozen(dec.sections));
  for (const s of dec.sections) assert.ok(Object.isFrozen(s), 'section entry must be frozen');
  assert.throws(() => { dec.header.sectionCount = 999; }, TypeError);
  assert.throws(() => { dec.sections[0].kind = 999; }, TypeError);
  assert.throws(() => { dec.sections.push({ kind: 999 }); }, TypeError);
  assert.equal(dec.header.sectionCount, 2);
  assert.equal(dec.sections[0].kind, K.STRINGS);
  assert.equal(dec.getSection(K.STRINGS).value[0], 'hello');
});

test('invariant: mutating a getSection result does not poison later calls', () => {
  const dec = decodeAirPackage(samplePackage());
  const first = dec.getSection(K.STRINGS);
  first.kind = 999;
  first.itemCount = 999;
  first.value.push('evil');
  const second = dec.getSection(K.STRINGS);
  assert.equal(second.kind, K.STRINGS);
  assert.equal(second.itemCount, 2);
  assert.deepEqual(second.value, ['hello', 'world']);
});

test('invariant: kindName never throws for hostile kinds', () => {
  const dec = decodeAirPackage(samplePackage());
  assert.equal(dec.kindName(K.STRINGS), 'STRINGS');
  assert.equal(dec.kindName(999), 'UNKNOWN(999)');
  assert.equal(dec.kindName(null), 'UNKNOWN(null)');
  assert.equal(dec.kindName(undefined), 'UNKNOWN(undefined)');
  assert.equal(dec.kindName(true), 'UNKNOWN(true)');
  assert.equal(dec.kindName('1'), 'UNKNOWN(1)');
  assert.equal(dec.kindName(1n), 'UNKNOWN(1)');
  assert.equal(dec.kindName(-0), 'UNKNOWN(0)');
  assert.equal(dec.kindName(1.5), 'UNKNOWN(1.5)');
  assert.equal(dec.kindName(NaN), 'UNKNOWN(NaN)');
  assert.equal(dec.kindName(Infinity), 'UNKNOWN(Infinity)');
  assert.equal(dec.kindName([1, 2]), 'UNKNOWN(1,2)');
  assert.equal(dec.kindName({}), 'UNKNOWN([object Object])');
  assert.equal(dec.kindName(Symbol('k')), 'UNKNOWN(Symbol(k))');
  assert.equal(dec.kindName({ toString() { throw new Error('boom'); } }), 'UNKNOWN([object Object])');
  const getterObj = {};
  Object.defineProperty(getterObj, 'toString', { get() { throw new Error('getter boom'); } });
  assert.equal(dec.kindName(getterObj), 'UNKNOWN([object Object])');
  const symPrim = {};
  symPrim[Symbol.toPrimitive] = () => { throw new Error('symprim boom'); };
  assert.equal(dec.kindName(symPrim), 'UNKNOWN([object Object])');
  // Canonical safe-string rule (sections.mjs safeDescribe): intrinsic tag
  // when String() throws, unprintable only when the tag also throws.
  assert.equal(dec.kindName(revokedLike()), 'UNKNOWN((unprintable value))');
  assert.equal(kindNameForTest(revokedLike()), 'UNKNOWN((unprintable value))');
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  assert.equal(dec.kindName(revoked.proxy), 'UNKNOWN((unprintable value))');
  assert.equal(kindNameForTest(revoked.proxy), 'UNKNOWN((unprintable value))');
});

test('invariant: hasSection/getSection accept hostile kinds without throwing', () => {
  const dec = decodeAirPackage(samplePackage());
  const hosts = [
    Symbol('x'), 1n, null, undefined, NaN, Infinity, -Infinity, -0, 1.5,
    'STRINGS', '1', 'constructor', '__proto__', {}, [], true,
    { toString() { throw new Error('boom'); } },
    { valueOf() { throw new Error('boom'); } },
    revokedLike(),
  ];
  for (const kind of hosts) {
    assert.equal(dec.hasSection(kind), false, `hasSection(${typeof kind})`);
    assert.equal(dec.getSection(kind), null, `getSection(${typeof kind})`);
  }
  assert.equal(dec.hasSection(K.STRINGS), true);
  assert.equal(dec.hasSection(1.0), true);
  assert.equal(dec.hasSection(), false);
  assert.equal(dec.getSection(), null);
});

test('invariant: hostile byte inputs throw AirFormatError bad-input, never a bare TypeError/Error', () => {
  assertAirError(() => decodeAirPackage(null), AIR_ERROR_CODES.BAD_INPUT);
  assertAirError(() => decodeAirPackage(undefined), AIR_ERROR_CODES.BAD_INPUT);
  assertAirError(() => decodeAirPackage('AIR2'), AIR_ERROR_CODES.BAD_INPUT);
  assertAirError(() => decodeAirPackage(42), AIR_ERROR_CODES.BAD_INPUT);
  assertAirError(() => decodeAirPackage({}), AIR_ERROR_CODES.BAD_INPUT);
  assertAirError(() => decodeAirPackage([65, 73, 82]), AIR_ERROR_CODES.BAD_INPUT);
  assertAirError(() => decodeAirPackage(revokedLike()), AIR_ERROR_CODES.BAD_INPUT);
  const pkg = samplePackage();
  const throwingLength = new Proxy(pkg, {
    get(target, prop) {
      if (prop === 'byteLength') throw new Error('length boom');
      return Reflect.get(target, prop, target);
    },
  });
  assertAirError(() => decodeAirPackage(throwingLength), AIR_ERROR_CODES.BAD_INPUT);
});

test('invariant: valid inputs still decode through every documented entry point', () => {
  const pkg = samplePackage();
  const fromView = decodeAirPackage(pkg);
  assert.equal(fromView.header.version, 2);
  assert.equal(fromView.header.sectionCount, 2);
  assert.deepEqual(fromView.sections.map((s) => s.kind), [K.STRINGS, K.NODES]);
  assert.deepEqual(fromView.getSection(K.STRINGS).value, ['hello', 'world']);
  assert.equal(fromView.getSection(K.NODES).value[0].tagId, 7);
  assert.equal(fromView.hasSection(K.BLOB), false);
  assert.equal(fromView.getSection(K.BLOB), null);
  assert.deepEqual(Object.keys(fromView), ['header', 'sections', 'getSection', 'hasSection', 'kindName']);
  assert.deepEqual(Object.keys(fromView.getSection(K.STRINGS)), ['kind', 'byteLength', 'itemCount', 'aux', 'offset', 'value']);
  const fromBuffer = decodeAirPackage(pkg.buffer.slice(pkg.byteOffset, pkg.byteOffset + pkg.byteLength));
  assert.deepEqual(fromBuffer.getSection(K.STRINGS).value, ['hello', 'world']);
  const wrapped = new Uint8Array(pkg.byteLength + 5);
  wrapped.set(pkg, 5);
  const fromOffset = decodeAirPackage(wrapped.subarray(5));
  assert.deepEqual(fromOffset.getSection(K.STRINGS).value, ['hello', 'world']);
});

test('invariant: empty package snapshots stay stable', () => {
  const dec = decodeAirPackage(encodeAirPackage({ sections: [] }));
  assert.equal(dec.header.sectionCount, 0);
  assert.deepEqual(dec.sections, []);
  assert.ok(Object.isFrozen(dec.sections));
  assert.equal(dec.getSection(K.STRINGS), null);
  assert.equal(dec.hasSection(K.STRINGS), false);
});

class EvilSliceUint8Array extends Uint8Array {
  slice() { return this; }
}

function resourcesPackage() {
  return encodeAirPackage({
    sections: [
      {
        kind: K.RESOURCES,
        value: {
          descriptors: [
            { id: 1, kind: 2, offset: 0, byteLength: 3, aux: 0 },
            { id: 2, kind: 3, offset: 3, byteLength: 3, aux: 0 },
          ],
          blob: new Uint8Array([1, 2, 3, 4, 5, 6]),
        },
      },
    ],
  });
}

test('invariant: subclassed slice() override cannot defeat the private byte snapshot', () => {
  const pkg = samplePackage();
  const evil = new EvilSliceUint8Array(pkg.length);
  evil.set(pkg);
  const dec = decodeAirPackage(evil);
  const entry = dec.sections[0];
  assert.equal(entry.kind, K.STRINGS);
  const contentOffset = entry.offset + (2 + 2) * 4;
  assert.equal(String.fromCharCode(evil[contentOffset]), 'h');
  evil[contentOffset] = 0x58;
  assert.deepEqual(dec.getSection(K.STRINGS).value, ['hello', 'world']);
});

test('invariant: errors thrown during decode with hostile name/message are normalized to BAD_INPUT', () => {
  const pkg = samplePackage();
  class ThrowingNameError extends Error {}
  Object.defineProperty(ThrowingNameError.prototype, 'name', {
    get() { throw new Error('name-boom'); },
  });
  class ThrowingMessageError extends Error {}
  Object.defineProperty(ThrowingMessageError.prototype, 'message', {
    get() { throw new Error('message-boom'); },
  });
  
  const thrownValues = [
    revokedLike(),
    { name: 'AirFormatError', message: 'fake-spoof' },
    new ThrowingNameError('name-boom-instance'),
    new ThrowingMessageError('hidden'),
    Object.assign(new Error('x'), { message: { toString() { throw new Error('msg-toString-boom'); } } }),
    'plain string boom',
    new Error('benign boom'),
  ];
  for (const thrown of thrownValues) {
    const hostile = new Proxy(pkg, {
      get(target, prop) {
        if (prop === 'byteLength') throw thrown;
        return Reflect.get(target, prop, target);
      },
    });
    assertAirError(() => decodeAirPackage(hostile), AIR_ERROR_CODES.BAD_INPUT);
  }
});

test('invariant: decodeAirPackage AirFormatErrors keep their original code', () => {
  const pkg = samplePackage();
  const badMagic = pkg.slice();
  badMagic[0] = 0x00;
  let err = null;
  try { decodeAirPackage(badMagic); } catch (e) { err = e; }
  assert.ok(err instanceof AirFormatError, `expected AirFormatError, got ${err && err.constructor.name}`);
  assert.equal(err.name, 'AirFormatError');
  assert.notEqual(err.code, AIR_ERROR_CODES.BAD_INPUT);
});

test('invariant: lying buffer getter cannot make decode mix two byte sources', () => {
  const pkg = samplePackage();
  // Shadow bytes: same-length package copy with inflated dir aux fields; the
  // element bytes keep aux 0/0. If parse ran on the getter-visible buffer,
  // sections would report 777/888 while section contents come from the
  // elements — an incoherent decode mixing two byte sources.
  const shadow = pkg.slice();
  const sdv = new DataView(shadow.buffer);
  sdv.setUint32(16 + 0 * 24 + 16, 777, true);
  sdv.setUint32(16 + 1 * 24 + 16, 888, true);
  const holder = { buffer: shadow.buffer };
  class LyingBufferUint8Array extends Uint8Array {
    get buffer() { return holder.buffer; }
  }
  const lying = new LyingBufferUint8Array(pkg.length);
  lying.set(pkg);
  const dec = decodeAirPackage(lying);
  assert.deepEqual(dec.sections.map((s) => s.aux), [0, 0]);
  assert.equal(dec.getSection(K.STRINGS).aux, 0);
  assert.deepEqual(dec.getSection(K.STRINGS).value, ['hello', 'world']);
  assert.equal(dec.getSection(K.NODES).value[0].tagId, 7);
  // A shadow itemCount edit must not corrupt a successful decode either.
  const shadow2 = pkg.slice();
  new DataView(shadow2.buffer).setUint32(16 + 0 * 24 + 12, 99, true);
  holder.buffer = shadow2.buffer;
  const dec2 = decodeAirPackage(lying);
  assert.equal(dec2.sections[0].itemCount, 2);
  assert.deepEqual(dec2.getSection(K.STRINGS).value, ['hello', 'world']);
});

test('invariant: codeless AirFormatError passthrough gets a default code', () => {
  const pkg = samplePackage();
  const fake = Object.create(AirFormatError.prototype);
  fake.message = 'codeless fake';
  const hostile = new Proxy(pkg, {
    getPrototypeOf() { throw fake; },
  });
  let err1 = null;
  try { decodeAirPackage(hostile); } catch (e) { err1 = e; }
  // The proxy's prototype trap only fires on instanceof/getPrototypeOf, none
  // of which byte normalization performs, so the fake never surfaces here:
  // the proxy is not a view and normalizes to a fresh BAD_INPUT. The
  // codeless passthrough itself is exercised below via the .buffer getter.
  assert.ok(err1 instanceof AirFormatError, `expected AirFormatError, got ${err1 && err1.constructor.name}`);
  assert.notEqual(err1, fake);
  assert.equal(err1.code, AIR_ERROR_CODES.BAD_INPUT);
  // Frozen fake: assigning the default code throws (module strict mode), so
  // decode falls back to a fresh coded AirFormatError.
  const frozen = Object.freeze(Object.assign(Object.create(AirFormatError.prototype), { message: 'frozen fake' }));
  const hostileFrozen = new Proxy(pkg, {
    getPrototypeOf() { throw frozen; },
  });
  const err2 = assertAirError(() => decodeAirPackage(hostileFrozen), AIR_ERROR_CODES.BAD_INPUT);
  assert.notEqual(err2, frozen);
  assert.equal(err2.name, 'AirFormatError');
  // A codeless AirFormatError thrown by an evil .buffer getter is the same
  // passthrough: bytes normalization must surface it (coded BAD_VALUE),
  // not replace it with a fresh BAD_INPUT.
  class EvilBuffer extends Uint8Array {
    get buffer() { throw fake; }
  }
  const evil = new EvilBuffer(pkg.length);
  evil.set(pkg);
  let err3 = null;
  try { decodeAirPackage(evil); } catch (e) { err3 = e; }
  assert.equal(err3, fake);
  assert.equal(err3.code, AIR_ERROR_CODES.BAD_VALUE);
});

test('invariant: RESOURCES blob mutation does not poison later getSection calls', () => {
  const dec = decodeAirPackage(resourcesPackage());
  const first = dec.getSection(K.RESOURCES);
  assert.deepEqual([...first.value.blob], [1, 2, 3, 4, 5, 6]);
  assert.equal(first.value.descriptors.length, 2);
  first.value.blob[0] = 99;
  first.value.descriptors[0].id = 999;
  const second = dec.getSection(K.RESOURCES);
  assert.deepEqual([...second.value.blob], [1, 2, 3, 4, 5, 6]);
  assert.equal(second.value.descriptors[0].id, 1);
  assert.notEqual(second.value.blob, first.value.blob);
});
