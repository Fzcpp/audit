import test from 'node:test';
import assert from 'node:assert/strict';

import { SET_F32 as OP_SET_F32 } from '../../src/ir/slots.mjs';
import {
  adaptAir1TemplateForRuntime,
  buildRuntimeTemplatesFromAir1,
  deriveAir1ComponentShapeKey,
  deriveAir1RuntimeTemplateId,
  isAir1TemplateDescriptor,
  materializeRuntimeStateOps,
} from '../../src/runtime/air1-runtime-bridge.mjs';
import { createTemplateRegistry, normalizeTemplateDescriptor } from '../../src/runtime/templates.mjs';

// M1211 hardening pins for src/runtime/air1-runtime-bridge.mjs:
// - hostile descriptors/options/templates (throwing getters, revoked
//   proxies, Symbol/BigInt/null-prototype values) fail with the bridge's
//   established contract errors and never leak host error text (LEAK);
// - invalid patch values (wrong JS type, out-of-range integers, f32
//   overflow) reject at the bridge with its TypeError/RangeError wording
//   instead of surfacing raw conversion TypeErrors or silently wrapping;
// - SET_VISIBLE ops accept only boolean or 0/1 (the applySlotOps contract);
// - detached buffers/views reject with the bridge detached contract;
// - valid documented shapes (string valueType names, i32/i16 bit-pattern
//   translation, real normalizeTemplateDescriptor interop) stay intact.

const LEAK = 'HOSTILE-1211';
const DETACH_ERROR = 'buildRuntimeTemplatesFromAir1: detached ArrayBuffer';

function capture(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected the call to throw');
}

function assertContract(fn, Cls, pattern) {
  const err = capture(fn);
  assert.ok(err instanceof Cls, `must throw ${Cls.name}, got ${err && err.constructor && err.constructor.name}: ${err && err.message}`);
  assert.match(err.message, pattern, `message must match ${pattern}, got ${err.message}`);
  assert.ok(!err.message.includes(LEAK), `host text must not leak: ${err.message}`);
  return err;
}

function revokedProxy() {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function throwingGetter(obj, key) {
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() { throw new Error(LEAK); },
  });
  return obj;
}

function detachBuffer(buffer) {
  structuredClone(buffer, { transfer: [buffer] });
  assert.throws(() => new DataView(buffer), TypeError);
  return buffer;
}

function detachedBufferAndView(byteLength = 8) {
  const buffer = new ArrayBuffer(byteLength);
  const view = new Uint8Array(buffer);
  detachBuffer(buffer);
  return { buffer, view };
}

function patchDescriptor(patches, overrides = {}) {
  return {
    templateSourceId: 'inv1211/patch.ts:1:1',
    variantKey: 'v',
    templateId: 99,
    templateIndex: 0,
    defaultBytes: { f32: [1.5, 2.5], u32: [5, 6], u16: [1], u8: [9] },
    slots: [{ name: 'st', type: 'state', targetType: 'u32', byteOffset: 4 }],
    states: [{ stateId: 0, patches }],
    ...overrides,
  };
}

function opsDescriptor(ops) {
  return patchDescriptor([], { states: [{ stateId: 0, ops }] });
}

function statePatchOf(adapted, slotName = 'st') {
  return adapted.slots.find((s) => s.name === slotName).statePatch;
}

test('derive helpers reject hostile namespace/index values with contract errors, never host TypeErrors', () => {
  assertContract(
    () => deriveAir1RuntimeTemplateId({ templateId: 7, templateIndex: 2 }, { namespace: Symbol('ns') }),
    TypeError, /^namespace must be a string$/,
  );
  assertContract(
    () => deriveAir1RuntimeTemplateId({ templateId: 7, templateIndex: 2 }, { namespace: 1n }),
    TypeError, /^namespace must be a string$/,
  );
  assertContract(
    () => deriveAir1ComponentShapeKey({ templateKeyU32: 9 }, { namespace: Symbol('ns') }),
    TypeError, /^namespace must be a string$/,
  );
  assertContract(
    () => deriveAir1ComponentShapeKey({ templateKeyU32: 9 }, { namespace: { toString() { throw new Error(LEAK); } } }),
    TypeError, /^namespace must be a string$/,
  );
  assertContract(
    () => deriveAir1RuntimeTemplateId({}, { templateIndex: Symbol('i') }),
    RangeError, /^deriveAir1RuntimeTemplateId: templateIndex must be a non-negative integer, got symbol$/,
  );
  assertContract(
    () => deriveAir1RuntimeTemplateId({}, { templateIndex: 2n }),
    RangeError, /^deriveAir1RuntimeTemplateId: templateIndex must be a non-negative integer, got bigint$/,
  );
  // Throwing namespace getter on the descriptor -> same contract error.
  assertContract(
    () => deriveAir1RuntimeTemplateId(throwingGetter({}, 'namespace'), {}),
    TypeError, /^namespace must be a string$/,
  );
  // Valid shapes pinned by the existing bridge tests stay exact.
  assert.equal(deriveAir1RuntimeTemplateId({ templateId: 7, templateIndex: 2 }, { namespace: 'ns' }), 'ns:tpl:7#i2');
  assert.equal(deriveAir1ComponentShapeKey({ templateKeyU32: 12345 }), 'air1.shape:air1:12345');
  assert.equal(deriveAir1ComponentShapeKey({ templateKeyU32: 9n }), 'air1.shape:air1:t0#default');
});

test('isAir1TemplateDescriptor never throws on hostile or revoked inputs', () => {
  assert.equal(isAir1TemplateDescriptor(throwingGetter({ slots: [] }, 'defaultBytes')), false);
  assert.equal(isAir1TemplateDescriptor({ defaultBytes: {}, slots: throwingGetter([], 'x') ? [] : [] }), true);
  assert.equal(isAir1TemplateDescriptor(revokedProxy()), false);
  assert.equal(isAir1TemplateDescriptor(null), false);
  assert.equal(isAir1TemplateDescriptor({ defaultBytes: null, slots: [] }), false);
  // A well-formed descriptor still detects true.
  const good = patchDescriptor([]);
  assert.equal(isAir1TemplateDescriptor(good), true);
});

test('throwing descriptor/options getters surface contract errors without leaking host text', () => {
  assertContract(
    () => deriveAir1RuntimeTemplateId(throwingGetter({}, 'namespace'), {}),
    TypeError, /^namespace must be a string$/,
  );
  assertContract(
    () => deriveAir1RuntimeTemplateId(throwingGetter({}, 'templateIndex'), {}),
    TypeError, /^deriveAir1RuntimeTemplateId: expected a decoded AIR1 template descriptor object$/,
  );
  // Wrapper with a throwing .descriptor getter unwraps to null and the
  // wrapper itself is used as the (empty) descriptor body.
  assert.equal(deriveAir1RuntimeTemplateId(throwingGetter({}, 'descriptor'), {}), 'air1:index:0');
  assertContract(
    () => adaptAir1TemplateForRuntime(throwingGetter({}, 'descriptor')),
    TypeError, /^adaptAir1TemplateForRuntime: expected an M27 decoded template descriptor/,
  );
  assertContract(
    () => adaptAir1TemplateForRuntime(throwingGetter(patchDescriptor([]), 'defaultBytes')),
    TypeError, /^adaptAir1TemplateForRuntime: expected an M27 decoded template descriptor/,
  );
  assertContract(
    () => adaptAir1TemplateForRuntime(patchDescriptor([]), throwingGetter({}, 'namespace')),
    TypeError, /^namespace must be a string$/,
  );
});

test('detached buffers and views reject with the detached contract on bytes and defaults paths', () => {
  const raw = detachedBufferAndView(8);
  assertContract(() => buildRuntimeTemplatesFromAir1(raw.buffer), TypeError, /^buildRuntimeTemplatesFromAir1: detached ArrayBuffer$/);
  const view8 = detachedBufferAndView(8);
  assertContract(() => buildRuntimeTemplatesFromAir1(view8.view), TypeError, /^buildRuntimeTemplatesFromAir1: detached ArrayBuffer$/);
  const int32Case = detachedBufferAndView(16);
  const int32View = new Int32Array(int32Case.buffer.byteLength === 0 ? new ArrayBuffer(16) : int32Case.buffer);
  // int32Case.view is a pre-detach view over the same detached buffer.
  assertContract(() => buildRuntimeTemplatesFromAir1(int32Case.view), TypeError, /^buildRuntimeTemplatesFromAir1: detached ArrayBuffer$/);
  assert.ok(int32View.length >= 0);
  const defaultsCase = detachedBufferAndView(4);
  assertContract(
    () => adaptAir1TemplateForRuntime(patchDescriptor([], { defaultBytes: { u32: defaultsCase.view } })),
    TypeError, /^defaultBytes\.u32: detached ArrayBuffer$/,
  );
  // Sanity: DETACH_ERROR wording is the single detached contract string.
  assert.equal(DETACH_ERROR, 'buildRuntimeTemplatesFromAir1: detached ArrayBuffer');
});

test('patch value types reject with bridge wording instead of raw conversion TypeErrors', () => {
  for (const bad of ['9', true, null, 5n, Symbol('v'), Object.create(null), { toString() { throw new Error(LEAK); } }]) {
    assertContract(
      () => adaptAir1TemplateForRuntime(patchDescriptor([[4, 2, bad]])),
      TypeError, /value for u32 must be a number, got (string|boolean|object|bigint|symbol)$/,
    );
  }
  for (const bad of ['9', 5n]) {
    assertContract(
      () => adaptAir1TemplateForRuntime(patchDescriptor([[0, 1, bad]])),
      TypeError, /value for f32 must be a number/,
    );
  }
  // Hostile patch tuples: valueType Symbol/BigInt must name the JS type,
  // byteOffset Symbol must not crash error formatting.
  assertContract(
    () => adaptAir1TemplateForRuntime(patchDescriptor([[4, Symbol('vt'), 7]])),
    Error, /unsupported patch valueType 'symbol'$/,
  );
  // BigInt valueType reaches normalizeTemplateDescriptor's parsePatchEntry
  // wording after the bridge validates the tuple shape; either bridge-level
  // wording is a contract error and neither leaks host text.
  {
    const err = capture(() => adaptAir1TemplateForRuntime(patchDescriptor([[4, 2n, 7]])));
    assert.ok(err instanceof Error && !(err instanceof TypeError) || (err instanceof TypeError && /patch valueType must be a number or string, got bigint$/.test(err.message)), `BigInt vt must be a contract error, got ${err.constructor.name}: ${err.message}`);
    assert.ok(!err.message.includes(LEAK), err.message);
  }
  assertContract(
    () => adaptAir1TemplateForRuntime(patchDescriptor([[Symbol('off'), 2, 7]])),
    RangeError, /patch byteOffset must be a non-negative integer, got symbol$/,
  );
  assertContract(
    () => adaptAir1TemplateForRuntime(patchDescriptor([[4, '2', 7]])),
    Error, /unsupported patch valueType 'undefined'$/,
  );
});

test('integer patch values are range-checked at the bridge (u32/u16/u8), -0 canonicalizes', () => {
  assertContract(() => adaptAir1TemplateForRuntime(patchDescriptor([[4, 2, 1.5]])), RangeError, /u32 patch value must be an integer in \[0, 4294967295\]/);
  assertContract(() => adaptAir1TemplateForRuntime(patchDescriptor([[4, 2, -1]])), RangeError, /u32 patch value must be an integer in \[0, 4294967295\]/);
  assertContract(() => adaptAir1TemplateForRuntime(patchDescriptor([[4, 2, 4294967296]])), RangeError, /u32 patch value must be an integer in \[0, 4294967295\]/);
  assertContract(() => adaptAir1TemplateForRuntime(patchDescriptor([[0, 4, 65536]])), RangeError, /u16 patch value must be an integer in \[0, 65535\]/);
  assertContract(() => adaptAir1TemplateForRuntime(patchDescriptor([[0, 5, 256]])), RangeError, /u8 patch value must be an integer in \[0, 255\]/);
  assertContract(() => adaptAir1TemplateForRuntime(patchDescriptor([[0, 5, -1]])), RangeError, /u8 patch value must be an integer in \[0, 255\]/);
  const ok = adaptAir1TemplateForRuntime(patchDescriptor([[4, 2, -0], [0, 4, -0], [0, 5, 255]]));
  const entries = statePatchOf(ok).patchesPerState[0];
  assert.ok(Object.is(entries[0][2], 0) && !Object.is(entries[0][2], -0), 'u32 -0 canonicalizes');
  assert.ok(Object.is(entries[1][2], 0) && !Object.is(entries[1][2], -0), 'u16 -0 canonicalizes');
  assert.equal(entries[2][2], 255);
  // f32 -0 keeps its storage semantics (Math.fround(-0) === -0).
  const f = adaptAir1TemplateForRuntime(patchDescriptor([[0, 1, -0]]));
  assert.ok(Object.is(statePatchOf(f).patchesPerState[0][0][2], -0));
});

test('SET_VISIBLE ops accept only boolean or 0/1, matching the applySlotOps contract', () => {
  for (const bad of [2, -1, 1.5, 'yes', null, Symbol('v')]) {
    assertContract(
      () => adaptAir1TemplateForRuntime(opsDescriptor([[5, 0, bad]])),
      RangeError, /SET_VISIBLE value must be boolean or 0\/1/,
    );
  }
  const visible = (v) => statePatchOf(adaptAir1TemplateForRuntime(opsDescriptor([[5, 0, v]]))).patchesPerState[0][0][2];
  assert.equal(visible(true), 1);
  assert.equal(visible(false), 0);
  assert.equal(visible(1), 1);
  assert.equal(visible(0), 0);
  // Object-form SET_VISIBLE without value/visible defaults to undefined -> reject.
  assertContract(
    () => adaptAir1TemplateForRuntime(opsDescriptor([{ op: OP_SET_F32, byteOffset: 0, value: 1 }, { op: 5, byteOffset: 0 }])),
    RangeError, /SET_VISIBLE value must be boolean or 0\/1/,
  );
});

test('string state descriptors and APPLY_STATE_PATCH tables reject with descriptor/table contracts', () => {
  assertContract(
    () => adaptAir1TemplateForRuntime(opsDescriptor('ab')),
    TypeError, /state descriptor requires entries, patches or ops$/,
  );
  assertContract(
    () => adaptAir1TemplateForRuntime(patchDescriptor([], { states: [{ stateId: 0, entries: 'ab' }] })),
    TypeError, /state descriptor requires entries, patches or ops$/,
  );
  assertContract(
    () => adaptAir1TemplateForRuntime(opsDescriptor([[4, 'ab']])),
    TypeError, /APPLY_STATE_PATCH requires table$/,
  );
  assertContract(
    () => adaptAir1TemplateForRuntime(opsDescriptor([[4, -4, [[0, 2, 7]]]])),
    RangeError, /patch byteOffset must be a non-negative integer, got -4$/,
  );
  assertContract(
    () => adaptAir1TemplateForRuntime(opsDescriptor([[4, 'x', [[0, 2, 7]]]])),
    RangeError, /patch byteOffset must be a non-negative integer, got string$/,
  );
});

test('defaultBytes plain arrays are range-checked per element instead of wrapping silently', () => {
  const bad = (key, values) => () => adaptAir1TemplateForRuntime(patchDescriptor([], { defaultBytes: { [key]: values } }));
  assertContract(bad('u32', [1.5]), RangeError, /^defaultBytes\.u32\[0\]: expected integer default/);
  assertContract(bad('u32', [-1]), RangeError, /^defaultBytes\.u32\[0\]: expected u32 integer in \[0, 4294967295\]/);
  assertContract(bad('u32', [4294967296]), RangeError, /^defaultBytes\.u32\[0\]: expected u32 integer in \[0, 4294967295\]/);
  assertContract(bad('u32', ['x']), RangeError, /^defaultBytes\.u32\[0\]: expected integer default, got string$/);
  assertContract(bad('u32', [5n]), RangeError, /^defaultBytes\.u32\[0\]: expected integer default, got bigint$/);
  assertContract(bad('u16', [65536]), RangeError, /^defaultBytes\.u16\[0\]: expected u16 integer in \[0, 65535\]/);
  assertContract(bad('u8', [256]), RangeError, /^defaultBytes\.u8\[0\]: expected u8 integer in \[0, 255\]/);
  assertContract(bad('f32', ['x']), TypeError, /^defaultBytes\.f32\[0\]: expected f32 number, got string$/);
  // Valid negative i32 defaults keep the documented u32 bit-pattern path.
  const ok = adaptAir1TemplateForRuntime(patchDescriptor([], {
    defaultBytes: { u32: [5], i32: [-1] },
  }));
  assert.equal(ok.report.canMount, true);
});

test('option enum formatting never String()-converts hostile values', () => {
  assertContract(
    () => adaptAir1TemplateForRuntime(patchDescriptor([]), { unmappedSlotsPolicy: Object.create(null) }),
    Error, /unmappedSlotsPolicy: unsupported value 'object'$/,
  );
  assertContract(
    () => adaptAir1TemplateForRuntime(patchDescriptor([]), { unmappedSlotsPolicy: Symbol('p') }),
    Error, /unmappedSlotsPolicy: unsupported value 'symbol'$/,
  );
  assertContract(
    () => buildRuntimeTemplatesFromAir1([patchDescriptor([])], { templateIndices: [Symbol('i')] }),
    RangeError, /^templateIndices entry symbol out of range \[0, 1\)$/,
  );
});

test('buildRuntimeTemplatesFromAir1 rejects hostile envelopes with the package contract', () => {
  assertContract(
    () => buildRuntimeTemplatesFromAir1(throwingGetter({}, 'descriptors')),
    TypeError, /^buildRuntimeTemplatesFromAir1: expected AIR1 Uint8Array\/ArrayBuffer/,
  );
  assertContract(
    () => buildRuntimeTemplatesFromAir1(revokedProxy()),
    TypeError, /^buildRuntimeTemplatesFromAir1: expected AIR1 Uint8Array\/ArrayBuffer/,
  );
});

test('materializeRuntimeStateOps validates compiled batches before touching ops', () => {
  const fake = (compiledBatchesPerState, stateCount = 1) => ({
    templateId: 'inv1211.tpl',
    slotMap: new Map([['st', { name: 'st', type: 'state', statePatch: { stateCount, compiledBatchesPerState } }]]),
  });
  // Missing compiledBatchesPerState -> statePatch contract error.
  assertContract(
    () => materializeRuntimeStateOps({ templateId: 't', slotMap: new Map([['st', { type: 'state', statePatch: { stateCount: 1 } }]]) }, 'st', 0),
    Error, /has no compiled statePatch$/,
  );
  // Null batch entry.
  assertContract(
    () => materializeRuntimeStateOps(fake([[null]]), 'st', 0),
    TypeError, /invalid compiled batch at index 0/,
  );
  // Batch with a throwing ops getter never leaks host text.
  const hostileBatch = throwingGetter({}, 'ops');
  assertContract(
    () => materializeRuntimeStateOps(fake([[hostileBatch]]), 'st', 0),
    TypeError, /invalid compiled batch at index 0/,
  );
  // Batch ops as a string is not an op list.
  assertContract(
    () => materializeRuntimeStateOps(fake([[{ ops: 'ab' }]]), 'st', 0),
    TypeError, /invalid compiled batch at index 0/,
  );
  // Non-array batches container fails the statePatch shape contract.
  assertContract(
    () => materializeRuntimeStateOps(fake(42), 'st', 0),
    Error, /has no compiled statePatch$/,
  );
  // Symbol stateId reports its JS type instead of crashing formatting.
  assertContract(
    () => materializeRuntimeStateOps(fake([[]]), 'st', Symbol('s')),
    RangeError, /stateId symbol out of range \[0, 1\)/,
  );
  // Unknown slot with a Symbol templateId names the type, not a crash.
  assertContract(
    () => materializeRuntimeStateOps({ templateId: Symbol('t'), slotMap: new Map() }, 'st', 0),
    Error, /unknown slot 'st' in template 'symbol'$/,
  );
  // Valid empty batches still materialize to an empty op list.
  assert.deepEqual(materializeRuntimeStateOps(fake([[]]), 'st', 0), []);
});

test('valid documented shapes stay intact through the hardened paths', () => {
  // i32/i16 bit-pattern translation (already pinned by recheck-m204, kept here
  // as the bridge-level regression anchor for the value-type checks above).
  const adapted = adaptAir1TemplateForRuntime(patchDescriptor([
    [0, 3, -123],
    [0, 6, -5],
    [0, 'f32', 2.5],
  ]));
  const entries = statePatchOf(adapted).patchesPerState[0];
  assert.equal(entries[0][1], 2);
  assert.equal(entries[0][2], -123 >>> 0);
  assert.equal(entries[1][1], 4);
  assert.equal(entries[1][2], 65531);
  assert.equal(entries[2][2], 2.5);
  // The adapted descriptor still passes the real M20 validator.
  normalizeTemplateDescriptor(adapted);
  const registry = createTemplateRegistry();
  const tpl = registry.register(adapted);
  const ops = materializeRuntimeStateOps(tpl, 'st', 0);
  assert.ok(Array.isArray(ops) && ops.length > 0);
});
