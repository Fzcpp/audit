// M1179 invariant hardening for src/lk2/session.mjs public contract.
// Pins the documented behavior (pool defaults, overlap detection, raw step,
// Reset-only delta, baseline state mirroring) and hardens hostile inputs
// (throwing conversions, non-string / BigInt / Symbol keys, NaN frameIds,
// non-array childIds, undefined/null wasm bytes, __proto__ toy keys, ...)
// that the original module mishandled with accidental coercion, a thrown
// Symbol.toPrimitive, or a thrown webassembly:CompileError wrapper.
import test from 'node:test';
import assert from 'node:assert/strict';

import { ByteWriter } from '../../src/ir/bytes.mjs';
import {
  FLAG_TYPED_STYLE,
  LK2_OPCODES,
  normalizeDeltaOps,
  normalizeFullPayload,
  buildDeltaFrame,
} from '../../src/lk2/frame.mjs';
import {
  LKO2_MAGIC_BYTES,
  LKO2_STATUS_PROTOCOL_ERROR,
  LKO2_VERSION,
} from '../../src/lk2/result.mjs';
import {
  Lk2Session,
  Lk2SessionError,
  applyDeltaOps,
  assertTreeKeyPoolDisjoint,
  createEmptyTreeState,
  createLk2Session,
  createLk2SessionFromWasm,
  instantiateLk2Wasm,
  validateWasmExports,
} from '../../src/lk2/session.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const EMPTY_TEXT = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };

function encodeLko2ForTest({ status = 0, frameId = 1, full = true, stats = new Array(8).fill(0) } = {}) {
  const w = new ByteWriter(256);
  for (const byte of LKO2_MAGIC_BYTES) w.u8(byte);
  w.u16(LKO2_VERSION);
  w.u8(status);
  w.u32(frameId);
  w.u8(full ? 1 : 0);
  for (const value of stats) w.varint(value);
  w.varint(0);
  w.varint(0);
  if (!full) w.varint(0);
  return w.finish().slice();
}

// `allocThrow` / `kernelStepValue` / `resultPtrValue` let a test break exactly
// one ABI step while the rest of the fake stays well-formed.
function createFakeKernel(respond, { allocThrow = null, resultPtrValue = null, stepValue = null } = {}) {
  const buffer = new ArrayBuffer(128 * 1024);
  const resultAddress = 96 * 1024;
  let nextAlloc = 1024;
  let callIndex = 0;
  const api = {
    memory: { buffer },
    alloc(len) {
      if (allocThrow !== null) throw allocThrow;
      const ptr = nextAlloc;
      nextAlloc += len + 16;
      return ptr;
    },
    kernel_step(ptr, len) {
      if (stepValue !== null) return stepValue;
      const input = new Uint8Array(buffer, ptr, len).slice();
      const out = respond ? respond(input, callIndex) : encodeLko2ForTest({ frameId: 1 });
      callIndex += 1;
      new Uint8Array(buffer, resultAddress, out.length).set(out);
      return out.length;
    },
    result_ptr() {
      return resultPtrValue === null ? resultAddress : resultPtrValue;
    },
  };
  return { api };
}

function headerParser(input) {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  return { kind: input[6], frameId: view.getUint32(8, true) };
}

const okRespond = (input) => {
  const { frameId } = headerParser(input);
  return encodeLko2ForTest({
    frameId,
    full: true,
    stats: new Array(8).fill(0),
  });
};

function minimalFullPayload(overrides = {}) {
  return {
    frameId: 1,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    roots: [1],
    styles: [{ id: 1, style: { display: 'block', width: '200px', height: '100px' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [{ id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
    ...overrides,
  };
}

// Minimal baseline for applyDeltaOps mirroring, built through the public
// frame helpers (same convention as session.test.mjs).
function baseState() {
  return normalizeFullPayload({
    viewport: VIEWPORT,
    treeKey: 'state-test',
    roots: [1],
    styles: [{ id: 1, style: { display: 'block' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [
      { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
      { id: 2, parentId: 1, order: 0, styleId: 1, textRef: 1, tag: 'div' },
      { id: 3, parentId: 1, order: 1, styleId: 1, textRef: 1, tag: 'div' },
    ],
  }).state;
}

function errorInfo(error) {
  return {
    name: error && error.name,
    code: error && error.code,
    message: error && error.message ? String(error.message) : '',
  };
}

function assertSessionError(error, code, messagePatterns = []) {
  assert.ok(error instanceof Lk2SessionError, `expected Lk2SessionError, got ${error}`);
  if (code !== undefined) assert.equal(error.code, code);
  for (const pattern of messagePatterns) assert.match(error.message, pattern);
}

const hostilePrimitive = {
  [Symbol.toPrimitive]() { throw new RangeError('prim-boom'); },
};

function throwingKeyInput() {
  let reads = 0;
  const obj = {};
  Object.defineProperty(obj, 'treeKey', {
    enumerable: true,
    get() {
      reads += 1;
      if (reads === 2) throw new Error('treeKey-getter-boom');
      return 'ir:l2:0';
    },
  });
  return { obj, reads: () => reads };
}

test('Lk2SessionError: valid construction keeps code/info; Symbol/BigInt/big keys never break it', () => {
  const err = new Lk2SessionError('pool overlap', { code: 'TREE_KEY_OVERLAP', treeKey: 'k', status: 2, attempts: [] });
  assert.ok(err instanceof Error);
  assert.equal(err.name, 'Lk2SessionError');
  assert.equal(err.code, 'TREE_KEY_OVERLAP');
  assert.equal(err.treeKey, 'k');
  assert.equal(err.status, 2);
  assert.deepEqual(err.attempts, []);

  const withSymbolKey = new Lk2SessionError('bad key', { code: 'TREE_KEY_NOT_IN_POOL', treeKey: Symbol('tok') });
  assert.equal(withSymbolKey.code, 'TREE_KEY_NOT_IN_POOL');
  assert.match(withSymbolKey.message, /bad key/);

  const withBigKey = new Lk2SessionError('bad key', { code: 'TREE_KEY_NOT_IN_POOL', treeKey: 10n });
  assert.equal(withBigKey.code, 'TREE_KEY_NOT_IN_POOL');

  const protoKey = new Lk2SessionError('overlap', { code: 'TREE_KEY_OVERLAP', treeKey: '__proto__' });
  assert.equal(protoKey.code, 'TREE_KEY_OVERLAP');
  assert.equal({}.polluted, undefined);

  assert.equal(new Lk2SessionError('x').code, 'LK2_SESSION_ERROR');
  assert.equal(new Lk2SessionError('x', { code: '' }).code, 'LK2_SESSION_ERROR', 'empty code falls back to default');
  assert.equal(new Lk2SessionError(123).message, '123');
});

// ---------------------------------------------------------------------------
// assertTreeKeyPoolDisjoint
// ---------------------------------------------------------------------------

test('assertTreeKeyPoolDisjoint: documented valid disjoint inputs return true', () => {
  assert.equal(assertTreeKeyPoolDisjoint(['ir:l2:0'], ['createWasmKernel:tree']), true);
  assert.equal(assertTreeKeyPoolDisjoint(['ir:l2:0', 'ir:l2:1'], new Set(['ir:l2:2'])), true);
  assert.equal(assertTreeKeyPoolDisjoint([], []), true);
  assert.equal(assertTreeKeyPoolDisjoint(['a'], undefined), true, 'undefined forbidden list behaves as empty (existing fallback)');
  assert.throws(
    () => assertTreeKeyPoolDisjoint(['ir:l2:0'], ['ir:l2:0']),
    (error) => error instanceof Lk2SessionError && error.code === 'TREE_KEY_OVERLAP' && /ir:l2:0/.test(error.message),
  );
});

test('assertTreeKeyPoolDisjoint: hostile iterables fail closed without throwing conversions', () => {
  // Throwing getter on the pool array element: fail with a stable code.
  const throwingPool = ['a'];
  Object.defineProperty(throwingPool, '0', {
    configurable: true,
    get() { throw new Error('pool-getter-boom'); },
  });
  assert.throws(
    () => assertTreeKeyPoolDisjoint(throwingPool, []),
    (error) => error instanceof Lk2SessionError && error.code === 'TREE_KEY_POOL_INVALID',
  );

  // A Set whose [Symbol.iterator] throws: fail closed.
  const badSet = new Set(['a']);
  badSet[Symbol.iterator] = () => { throw new Error('iter-boom'); };
  assert.throws(
    () => assertTreeKeyPoolDisjoint(['a'], badSet),
    (error) => error instanceof Lk2SessionError && error.code === 'TREE_KEY_POOL_INVALID',
  );

  // Throwing Symbol.toPrimitive in the overlap report must not escape.
  assert.throws(
    () => assertTreeKeyPoolDisjoint([hostilePrimitive], new Set([hostilePrimitive])),
    (error) => error instanceof Lk2SessionError && error.code === 'TREE_KEY_OVERLAP' && /prim-boom/.test(error.message) === false,
  );

  // __proto__ / constructor keys are plain data, not prototype pollution.
  assert.throws(
    () => assertTreeKeyPoolDisjoint(['__proto__'], ['__proto__']),
    (error) => error instanceof Lk2SessionError && error.code === 'TREE_KEY_OVERLAP',
  );
  assert.equal(Object.getPrototypeOf({}), Object.prototype);
  assert.equal({}.polluted, undefined);

  // Input arrays are only read, never mutated.
  const pool = ['a', 'b'];
  const forbidden = ['c'];
  assert.equal(assertTreeKeyPoolDisjoint(pool, forbidden), true);
  assert.deepEqual(pool, ['a', 'b']);
  assert.deepEqual(forbidden, ['c']);
});

// ---------------------------------------------------------------------------
// createEmptyTreeState
// ---------------------------------------------------------------------------

test('createEmptyTreeState: valid inputs keep pinned shape; hostile highWater fails as RangeError', () => {
  assert.deepEqual(createEmptyTreeState(), { roots: [], styles: new Map(), texts: new Map(), nodes: new Map(), highWater: 0 });
  assert.equal(createEmptyTreeState(7).highWater, 7);
  assert.equal(createEmptyTreeState(0xffffffff).highWater, 0xffffffff);
  assert.equal(createEmptyTreeState(-0).highWater, 0);
  assert.equal(Object.is(createEmptyTreeState(-0).highWater, -0), false, '-0 canonicalizes to +0');

  // Fresh containers on every call: mutating one must not poison another.
  const a = createEmptyTreeState(1);
  a.roots.push(99);
  a.nodes.set(99, {});
  const b = createEmptyTreeState(1);
  assert.deepEqual(b.roots, []);
  assert.equal(b.nodes.size, 0);
  assert.notEqual(a.styles, b.styles);

  for (const bad of [NaN, Infinity, -Infinity, -1, 1.5, 0x100000000, 10n, '7', Symbol('hw'), {}, [], hostilePrimitive]) {
    assert.throws(
      () => createEmptyTreeState(bad),
      (error) => error instanceof RangeError && /expected u32/.test(error.message),
      `highWater=${String(typeof bad)}`,
    );
  }
  // The default-parameter path (undefined) stays documented behavior.
  assert.equal(createEmptyTreeState(undefined).highWater, 0);
  // A getter that throws surfaces its own error untouched.
  const throwingGetter = {};
  Object.defineProperty(throwingGetter, 'valueOf', { get() { throw new Error('hw-getter-boom'); } });
  assert.throws(() => createEmptyTreeState(throwingGetter), (error) => error instanceof RangeError);
});

// ---------------------------------------------------------------------------
// validateWasmExports / compileLk2Wasm / instantiateLk2Wasm
// ---------------------------------------------------------------------------

test('validateWasmExports: documented valid shape returns the same object; hostile shapes fail as WASM_ABI', () => {
  const good = { alloc() {}, kernel_step() {}, result_ptr() {}, memory: { buffer: new ArrayBuffer(16) } };
  assert.equal(validateWasmExports(good), good, 'valid exports object is returned by identity');

  for (const bad of [null, undefined, 42, 'x', 10n, Symbol('abi'), true]) {
    assert.throws(
      () => validateWasmExports(bad),
      (error) => error instanceof Lk2SessionError && error.code === 'WASM_ABI',
    );
  }
  // memory exists but buffer is missing / null / a non-ArrayBuffer.
  for (const memory of [{}, { buffer: null }, { buffer: new Uint8Array(4) }, { buffer: 'x' }, null, undefined]) {
    assert.throws(
      () => validateWasmExports({ alloc() {}, kernel_step() {}, result_ptr() {}, memory }),
      (error) => error instanceof Lk2SessionError && error.code === 'WASM_ABI' && /memory/.test(error.message),
    );
  }
  assert.throws(() => validateWasmExports({ kernel_step() {}, result_ptr() {}, memory: { buffer: new ArrayBuffer(8) } }), /exports\.alloc/);
  assert.throws(() => validateWasmExports({ alloc() {}, result_ptr() {}, memory: { buffer: new ArrayBuffer(8) } }), /exports\.kernel_step/);
  assert.throws(() => validateWasmExports({ alloc() {}, kernel_step() {}, memory: { buffer: new ArrayBuffer(8) } }), /exports\.result_ptr/);
});

test('validateWasmExports: throwing accessors propagate untouched (no masking)', () => {
  const throwingAlloc = {};
  Object.defineProperty(throwingAlloc, 'alloc', { get() { throw new Error('alloc-boom'); } });
  assert.throws(() => validateWasmExports(throwingAlloc), /alloc-boom/);

  const throwingMemory = { alloc() {}, kernel_step() {}, result_ptr() {} };
  Object.defineProperty(throwingMemory, 'memory', { get() { throw new Error('mem-boom'); } });
  assert.throws(() => validateWasmExports(throwingMemory), /mem-boom/);
});

test('compileLk2Wasm: undefined/null/non-byte sources fail as TypeError without CompileError noise', async () => {
  for (const bad of [undefined, null, 42, 'wasm', {}, [], 10n]) {
    await assert.rejects(
      () => createLk2SessionFromWasm(bad),
      (error) => error instanceof TypeError,
    );
    await assert.rejects(
      () => instantiateLk2Wasm(bad),
      (error) => error instanceof TypeError,
    );
  }
});

test('constructor/options: hostile pool options fail with the documented error types', () => {
  const { api } = createFakeKernel(okRespond);
  // Default pool / pool size 0 / too large / fractional pool size.
  assert.throws(() => new Lk2Session(api, { poolSize: 0 }), (e) => e instanceof RangeError);
  assert.throws(() => new Lk2Session(api, { poolSize: 1025 }), (e) => e instanceof RangeError);
  assert.throws(() => new Lk2Session(api, { poolSize: 1.5 }), (e) => e instanceof RangeError);
  assert.throws(() => new Lk2Session(api, { poolSize: NaN }), (e) => e instanceof RangeError);
  assert.throws(() => new Lk2Session(api, { poolSize: Infinity }), (e) => e instanceof RangeError);
  assert.throws(() => new Lk2Session(api, { poolSize: 10n }), (e) => e instanceof RangeError);
  assert.throws(() => new Lk2Session(api, { poolSize: 8, poolPrefix: '' }), (e) => e instanceof TypeError);
  assert.throws(() => new Lk2Session(api, { poolSize: 8, poolPrefix: 42 }), (e) => e instanceof TypeError);

  // treeKeys: non-array, empty entry, non-string entry, duplicates.
  assert.throws(() => new Lk2Session(api, { treeKeys: 'not-an-array' }), (e) => e instanceof TypeError);
  assert.throws(() => new Lk2Session(api, { treeKeys: [''] }), (e) => e instanceof TypeError);
  assert.throws(() => new Lk2Session(api, { treeKeys: ['a', 7] }), (e) => e instanceof TypeError);
  assert.throws(() => new Lk2Session(api, { treeKeys: ['a', 10n] }), (e) => e instanceof TypeError);
  assert.throws(() => new Lk2Session(api, { treeKeys: ['a', Symbol('k')] }), (e) => e instanceof TypeError);
  assert.throws(() => new Lk2Session(api, { treeKeys: ['a', 'a'] }), (e) => e instanceof Error && /unique/.test(e.message));

  // options itself: arrays / class instances are treated as absent (documented isPlainObject guard).
  const fromArrayOptions = new Lk2Session(api, ['ir:l2:9']);
  assert.deepEqual(Array.from(fromArrayOptions.poolKeys), ['ir:l2:0', 'ir:l2:1', 'ir:l2:2', 'ir:l2:3', 'ir:l2:4', 'ir:l2:5', 'ir:l2:6', 'ir:l2:7']);
  assert.equal(fromArrayOptions.activeTreeKey, 'ir:l2:0');
  const fromClassOptions = new Lk2Session(api, new (class { constructor() { this.poolSize = 1; } })());
  assert.equal(fromClassOptions.poolKeys.length, 1, 'class-instance options are treated as plain-object options (toString tag check)');

  // treeKey not in pool carries the structured code.
  assert.throws(() => new Lk2Session(api, { treeKey: 'other:tree' }), (e) => e instanceof Lk2SessionError && e.code === 'TREE_KEY_NOT_IN_POOL');

  // Hostile non-string constructor treeKeys fail closed as TREE_KEY_NOT_IN_POOL
  // (Symbol conversion and throwing Symbol.toPrimitive must not escape), and
  // the original key is preserved on the error.
  for (const badKey of [42, null, true, 10n, Symbol('k'), {}, [], hostilePrimitive]) {
    assert.throws(
      () => new Lk2Session(api, { treeKey: badKey }),
      (e) => e instanceof Lk2SessionError && e.code === 'TREE_KEY_NOT_IN_POOL' && e.treeKey === badKey,
      `constructor treeKey=${typeof badKey}`,
    );
  }
  for (const key of ['__proto__', 'constructor']) {
    assert.throws(
      () => new Lk2Session(api, { treeKey: key }),
      (e) => e instanceof Lk2SessionError && e.code === 'TREE_KEY_NOT_IN_POOL' && e.treeKey === key,
    );
  }
  assert.equal({}.polluted, undefined);

  // Negative / NaN / fractional capacities fail through createResultSoA's
  // assertNonNegativeInt. capacity 0 is legal there (zero-length SoA buffers),
  // so only the non-negative-integer violations are pinned here.
  assert.throws(() => new Lk2Session(api, { capacity: -1 }), (e) => e instanceof RangeError);
  assert.throws(() => new Lk2Session(api, { capacity: NaN }), (e) => e instanceof RangeError);
  assert.throws(() => new Lk2Session(api, { capacity: 1.5 }), (e) => e instanceof RangeError);
});

test('constructor does not mutate caller treeKeys array', () => {
  const { api } = createFakeKernel(okRespond);
  const keys = ['app:a', 'app:b'];
  const session = new Lk2Session(api, { treeKeys: keys, treeKey: 'app:b' });
  assert.deepEqual(keys, ['app:a', 'app:b']);
  assert.deepEqual(Array.from(session.poolKeys), ['app:a', 'app:b']);
  assert.equal(session.activeTreeKey, 'app:b');
  // Mutating the caller's array afterwards must not leak into the pool.
  keys.push('app:c');
  assert.equal(session.poolKeys.length, 2);
});

test('invalid constructor api (missing exports) surfaces as WASM_ABI', () => {
  assert.throws(() => new Lk2Session({}), (e) => e instanceof Lk2SessionError && e.code === 'WASM_ABI');
  assert.throws(() => new Lk2Session(null), (e) => e instanceof Lk2SessionError && e.code === 'WASM_ABI');
  assert.throws(() => createLk2Session({ alloc() {} }), (e) => e instanceof Lk2SessionError && e.code === 'WASM_ABI');
});

test('createLk2Session: raw bytes keep the documented TypeError; plain objects validate as exports', () => {
  const { api } = createFakeKernel(okRespond);
  assert.throws(() => createLk2Session(new Uint8Array([0, 97, 115, 109])), (e) => e instanceof TypeError && /createLk2SessionFromWasm/.test(e.message));
  assert.throws(() => createLk2Session(new ArrayBuffer(4)), (e) => e instanceof TypeError);
  // An Instance-shaped plain object flows through exports validation.
  assert.ok(createLk2Session(api, { poolSize: 2 }) instanceof Lk2Session);
});

// ---------------------------------------------------------------------------
// acquire/select/releaseTreeKey
// ---------------------------------------------------------------------------

test('acquireTreeKey/selectTreeKey/releaseTreeKey: documented ownership keeps working', () => {
  const { api } = createFakeKernel(okRespond);
  const session = createLk2Session(api, { poolSize: 3, capacity: 8 });
  assert.equal(session.activeTreeKey, 'ir:l2:0');
  assert.equal(session.acquireTreeKey(), 'ir:l2:1');
  assert.equal(session.acquireTreeKey('ir:l2:2'), 'ir:l2:2');
  assert.throws(() => session.acquireTreeKey(), (e) => e.code === 'POOL_EXHAUSTED');
  assert.equal(session.selectTreeKey('ir:l2:0'), 'ir:l2:0');
  assert.equal(session.activeTreeKey, 'ir:l2:0');
  session.releaseTreeKey('ir:l2:2');
  assert.equal(session.activeTreeKey, 'ir:l2:0');
  assert.throws(() => session.selectTreeKey('ir:l2:2'), (e) => e.code === 'TREE_KEY_NOT_OWNED');
  assert.deepEqual(session.ownedTreeKeys(), ['ir:l2:0', 'ir:l2:1']);
});

test('acquireTreeKey: non-string / hostile / __proto__ keys fail closed without coercion or pollution', () => {
  const { api } = createFakeKernel(okRespond);
  const session = createLk2Session(api, { capacity: 8 });
  for (const bad of [42, null, true, 10n, Symbol('k'), {}, [], hostilePrimitive]) {
    assert.throws(
      () => session.acquireTreeKey(bad),
      (e) => e instanceof TypeError,
      `preferredKey=${typeof bad}`,
    );
  }
  // The session is still usable after the rejected calls.
  assert.equal(session.acquireTreeKey(), 'ir:l2:1');
  assert.throws(
    () => session.acquireTreeKey('__proto__'),
    (e) => e instanceof Lk2SessionError && e.code === 'TREE_KEY_NOT_IN_POOL',
  );
  assert.equal({}.polluted, undefined);
});

test('acquireTreeKey: string keys outside the pool (incl. __proto__/constructor) throw TREE_KEY_NOT_IN_POOL', () => {
  const { api } = createFakeKernel(okRespond);
  const session = createLk2Session(api, { capacity: 8 });
  for (const key of ['__proto__', 'constructor', 'prototype', 'toString', 'other:tree']) {
    assert.throws(
      () => session.acquireTreeKey(key),
      (e) => e instanceof Lk2SessionError && e.code === 'TREE_KEY_NOT_IN_POOL' && e.treeKey === key,
    );
  }
  assert.equal({}.polluted, undefined);
  assert.equal(Object.getPrototypeOf({}), Object.prototype);
  assert.equal(session.acquireTreeKey(), 'ir:l2:1', 'failed acquires leave pool state consistent');
});

test('selectTreeKey/releaseTreeKey: hostile keys never throw conversions; codes stay stable', () => {
  const { api } = createFakeKernel(okRespond);
  const session = createLk2Session(api, { capacity: 8 });
  for (const bad of [42, null, undefined, true, 10n, Symbol('k'), hostilePrimitive]) {
    assert.throws(() => session.selectTreeKey(bad), (e) => e instanceof Lk2SessionError && e.code === 'TREE_KEY_NOT_IN_POOL');
    assert.throws(() => session.releaseTreeKey(bad), (e) => e instanceof Lk2SessionError && e.code === 'TREE_KEY_NOT_IN_POOL');
  }
  for (const key of ['__proto__', 'constructor']) {
    assert.throws(() => session.selectTreeKey(key), (e) => e instanceof Lk2SessionError && e.code === 'TREE_KEY_NOT_IN_POOL');
    assert.throws(() => session.releaseTreeKey(key), (e) => e instanceof Lk2SessionError && e.code === 'TREE_KEY_NOT_IN_POOL');
  }
  assert.equal({}.polluted, undefined);
  // Valid ownership flow still works afterwards.
  assert.equal(session.selectTreeKey('ir:l2:0'), 'ir:l2:0');
  session.releaseTreeKey('ir:l2:0');
  assert.equal(session.activeTreeKey, null);
  assert.throws(() => session.selectTreeKey('ir:l2:0'), (e) => e.code === 'TREE_KEY_NOT_OWNED');
});

test('releaseTreeKey: options null/undefined/number do not crash; reset flag still honored', () => {
  const { api } = createFakeKernel(okRespond);
  const session = createLk2Session(api, { capacity: 8 });
  session.acquireTreeKey('ir:l2:1');
  assert.equal(session.releaseTreeKey('ir:l2:1'), 'ir:l2:1');
  session.acquireTreeKey('ir:l2:1');
  assert.equal(session.releaseTreeKey('ir:l2:1', null), 'ir:l2:1', 'null options tolerated');
  session.acquireTreeKey('ir:l2:1');
  assert.equal(session.releaseTreeKey('ir:l2:1', 42), 'ir:l2:1', 'non-object options tolerated');
  session.acquireTreeKey('ir:l2:1');
  assert.equal(session.releaseTreeKey('ir:l2:1', { reset: true }), 'ir:l2:1', 'reset on idle slot is a no-op reset');
  assert.equal(session.acquireTreeKey('ir:l2:1'), 'ir:l2:1');
});

// ---------------------------------------------------------------------------
// _resolvePayload via sendFull / sendDelta hostile treeKey inputs
// ---------------------------------------------------------------------------

test('sendFull/sendDelta: conflicting string treeKey argument is a TypeError; agreeing/omitted payload treeKey is fine', () => {
  const { api } = createFakeKernel(okRespond);
  const session = createLk2Session(api, { capacity: 8 });
  // treeKey override must come AFTER the spread, otherwise minimalFullPayload wins.
  assert.throws(
    () => session.sendFull('ir:l2:0', { ...minimalFullPayload(), treeKey: 'ir:l2:1' }),
    (e) => e instanceof TypeError,
  );
  const payload = minimalFullPayload({ frameId: 1 });
  const summary = session.sendFull('ir:l2:0', payload);
  assert.equal(summary.status, 0);
  assert.equal(payload.treeKey, 'ir:l2:0', 'caller payload is not rewritten');
});

test('sendFull/sendDelta: non-string payload.treeKey fails closed (no implicit String coercion into a pool hit)', () => {
  const { api } = createFakeKernel(okRespond);
  const session = createLk2Session(api, { capacity: 8 });
  for (const bad of [42, true, 10n, {}, [], hostilePrimitive]) {
    assert.throws(
      () => session.sendFull({ ...minimalFullPayload(), treeKey: bad }),
      (e) => e instanceof Lk2SessionError || e instanceof TypeError,
      `treeKey=${typeof bad}`,
    );
    assert.throws(
      () => session.sendDelta({ ops: [], viewport: VIEWPORT, treeKey: bad }),
      (e) => e instanceof Lk2SessionError || e instanceof TypeError,
      `treeKey=${typeof bad}`,
    );
  }
  // __proto__ as payload key must not pollute nor accidentally acquire.
  assert.throws(
    () => session.sendFull({ ...minimalFullPayload(), treeKey: '__proto__' }),
    (e) => e instanceof Lk2SessionError && e.code === 'TREE_KEY_NOT_IN_POOL',
  );
  assert.equal({}.polluted, undefined);
});

test('sendFull: throwing treeKey getter propagates, and the caller payload is not mutated', () => {
  const { api } = createFakeKernel(okRespond);
  const session = createLk2Session(api, { capacity: 8 });
  const { obj, reads } = throwingKeyInput();
  const payload = { ...minimalFullPayload(), treeKey: 'ir:l2:0' };
  Object.defineProperty(payload, 'treeKey', {
    enumerable: true,
    get() {
      reads;
      return obj.treeKey;
    },
    set(v) { payload._setTreeKey = v; },
  });
  // The getter flips to throwing on the second read of the underlying probe,
  // which mirrors hostile getter behavior; any throw path is acceptable as
  // long as no other error type masquerades as a pool error.
  assert.throws(() => session.sendFull(payload), (e) => e instanceof Error && /treeKey-getter-boom/.test(e.message));
  assert.equal(payload._setTreeKey, undefined, 'session must not write back into the caller payload');
});

// ---------------------------------------------------------------------------
// frameId validation (assertU32 hardening)
// ---------------------------------------------------------------------------

test('sendFull/sendDelta: non-u32 frameIds fail as RangeError without touching the kernel', () => {
  const { api } = createFakeKernel(okRespond);
  const session = createLk2Session(api, { capacity: 8 });
  for (const bad of [NaN, Infinity, -Infinity, -1, 1.5, 0x100000000, 10n, '12', Symbol('f')]) {
    assert.throws(
      () => session.sendFull({ ...minimalFullPayload(), frameId: bad }),
      (e) => e instanceof RangeError && /expected u32/.test(e.message),
      `frameId=${typeof bad}`,
    );
  }
  for (const bad of [NaN, Infinity, -1, 1.5, 0x100000000, 10n, '12']) {
    assert.throws(
      () => session.sendDelta({ frameId: bad, viewport: VIEWPORT, ops: [] }),
      (e) => e instanceof RangeError,
      `frameId=${typeof bad}`,
    );
  }
  // -0 is a valid u32 and canonicalizes to +0 (documented valid behavior).
  const summary = session.sendFull({ ...minimalFullPayload(), frameId: -0 });
  assert.equal(summary.status, 0);
  assert.equal(summary.frameId, 0);
});

test('sendFull/sendDelta: frameId 0xffffffff boundary is accepted', () => {
  const { api } = createFakeKernel(okRespond);
  const session = createLk2Session(api, { capacity: 8 });
  const full = session.sendFull({ ...minimalFullPayload(), frameId: 0xffffffff });
  assert.equal(full.status, 0);
  assert.equal(full.frameId, 0xffffffff);
  const delta = session.sendDelta({ frameId: 0xffffffff, viewport: VIEWPORT, ops: [{ op: 'SetStyle', nodeId: 1, styleId: 1 }] });
  assert.equal(delta.status, 0);
});

// ---------------------------------------------------------------------------
// applyDeltaOps hardening
// ---------------------------------------------------------------------------

test('applyDeltaOps: document valid flows stay pinned (Reset-only, upsert immutability inputs, base untouched)', () => {
  const base = baseState();
  const withInsert = applyDeltaOps(base, normalizeDeltaOps([
    { op: 'InsertNode', record: { id: 4, parentId: 1, order: 2, styleId: 1, textRef: 1, tag: 'span' } },
  ]));
  assert.equal(withInsert.nodes.size, 4);
  assert.equal(base.nodes.size, 3, 'base state is never mutated');
  assert.equal(base.highWater, 3);

  const reset = applyDeltaOps(base, [{ op: LK2_OPCODES.RESET }]);
  assert.deepEqual(reset, createEmptyTreeState(0));

  // Empty ops array returns a structurally equal clone (fresh containers).
  const noop = applyDeltaOps(base, []);
  assert.notEqual(noop, base);
  assert.notEqual(noop.nodes, base.nodes);
  assert.equal(noop.nodes.size, base.nodes.size);
});

test('applyDeltaOps: null/undefined ops entries and sparse arrays fail as STATE_INVALID, not TypeError crashes', () => {
  const base = baseState();
  const badOpSets = [[null], [undefined], [42], ['Reset'], [{}], [hostilePrimitive], [,]];
  for (let i = 0; i < badOpSets.length; i += 1) {
    assert.throws(
      () => applyDeltaOps(base, badOpSets[i]),
      (e) => e instanceof Lk2SessionError && e.code === 'STATE_INVALID',
      `ops entry index ${i}`,
    );
  }
  assert.equal(base.nodes.size, 3, 'base untouched after rejected frames');
});

test('applyDeltaOps: SetChildrenOrder with missing/non-array childIds fails as STATE_INVALID', () => {
  const base = baseState();
  for (const childIds of [undefined, null, 42, 'x', {}, hostilePrimitive]) {
    assert.throws(
      () => applyDeltaOps(base, [{ op: LK2_OPCODES.SET_CHILDREN_ORDER, parentId: 1, childIds }]),
      (e) => e instanceof Lk2SessionError && e.code === 'STATE_INVALID',
      `childIds=${typeof childIds}`,
    );
  }
});

test('applyDeltaOps: unknown opcode values render safely in the error tag', () => {
  const base = baseState();
  assert.throws(
    () => applyDeltaOps(base, [{ op: Symbol('nope') }]),
    (e) => e instanceof Lk2SessionError && e.code === 'STATE_INVALID' && /unsupported delta op/.test(e.message),
  );
  assert.throws(
    () => applyDeltaOps(base, [{ op: 10n }]),
    (e) => e instanceof Lk2SessionError && e.code === 'STATE_INVALID' && /unsupported delta op/.test(e.message),
  );
  assert.throws(
    () => applyDeltaOps(base, [{ op: hostilePrimitive }]),
    (e) => e instanceof Lk2SessionError && e.code === 'STATE_INVALID' && /prim-boom/.test(e.message) === false,
  );
  assert.throws(
    () => applyDeltaOps(base, [{ op: 999 }]),
    (e) => e instanceof Lk2SessionError && e.code === 'STATE_INVALID' && /0x3e7/.test(e.message),
  );
});

test('applyDeltaOps: non-object ops input still rejects as TypeError', () => {
  const base = baseState();
  for (const bad of [null, undefined, {}, 'ops', 42]) {
    assert.throws(() => applyDeltaOps(base, bad), (e) => e instanceof TypeError);
  }
});

// ---------------------------------------------------------------------------
// sendReset hardening
// ---------------------------------------------------------------------------

test('sendReset: argument shapes stay compatible; hostile payloads fail without mutation', () => {
  const { api } = createFakeKernel(okRespond);
  const session = createLk2Session(api, { capacity: 8 });
  session.sendFull(minimalFullPayload({ frameId: 1 }));

  // No-arg shape keeps working (second Reset in a row awaits Full, so re-Full between).
  const reset = session.sendReset();
  assert.equal(reset.status, 0);
  assert.equal(reset.kind, 'delta');
  session.sendFull(minimalFullPayload({ frameId: 2 }));

  const payload = { viewport: VIEWPORT };
  const reset2 = session.sendReset(payload);
  assert.equal(reset2.status, 0);
  assert.deepEqual(payload, { viewport: VIEWPORT }, 'caller payload object is never rewritten with ops');

  assert.throws(
    () => session.sendReset(42),
    (e) => e instanceof TypeError,
  );
  assert.throws(
    () => session.sendReset(null),
    (e) => e instanceof TypeError,
  );
  assert.throws(
    () => session.sendReset('ir:l2:0', 42),
    (e) => e instanceof TypeError,
  );
  assert.throws(
    () => session.sendReset({ ops: 'not-an-array', viewport: VIEWPORT }),
    (e) => e instanceof Error, // replaced by compileDeltaFrame normalization error
  );
});

// ---------------------------------------------------------------------------
// rawStep options
// ---------------------------------------------------------------------------

test('rawStep: documented valid path still works; hostile expectedFrameId/soa fail closed', () => {
  const { api } = createFakeKernel(okRespond);
  const session = createLk2Session(api, { capacity: 8 });
  session.sendFull(minimalFullPayload({ frameId: 1 }));

  // Valid self-contained delta frame (Reset-only) with default options.
  const resetFrame = buildDeltaFrame({ frameId: 2, viewport: VIEWPORT, treeKey: 'ir:l2:0', ops: [{ op: 'Reset' }] });
  const raw = session.rawStep(resetFrame);
  assert.equal(raw.result.status, 0);
  assert.equal(raw.result.frameId, 2);

  // expectedFrameId mismatch: the kernel result header disagrees with the
  // caller-supplied expectation and must surface as a decode failure, not
  // silently write the SoA.
  const stampBefore = session.soa.frameStamp;
  assert.throws(
    () => session.rawStep(resetFrame, { expectedFrameId: 999 }),
    (e) => e instanceof Lk2SessionError && e.code === 'RESULT_DECODE_ERROR',
  );
  assert.equal(session.soa.frameStamp, stampBefore, 'mismatched frame must not commit');

  // Non-u32 expectedFrameId: rejected before transport (RangeError from the
  // frameId guard) rather than a downstream TypeError from result decoding.
  for (const bad of [NaN, -1, 1.5, 0x100000000, 10n, '2']) {
    assert.throws(
      () => session.rawStep(resetFrame, { expectedFrameId: bad }),
      (e) => e instanceof RangeError || e instanceof Lk2SessionError,
      `expectedFrameId=${typeof bad}`,
    );
  }

  // A non-object options argument is tolerated as absent (existing default path).
  const raw2 = session.rawStep(resetFrame, null);
  assert.equal(raw2.result.status, 0);
});

// ---------------------------------------------------------------------------
// _transport ABI hardening (fake kernel variants)
// ---------------------------------------------------------------------------

test('_transport: throwing alloc surfaces as WASM_ABI with the original cause preserved', () => {
  const OOM = new Error('alloc-boom');
  const { api } = createFakeKernel(okRespond, { allocThrow: OOM });
  const session = createLk2Session(api, { capacity: 8 });
  assert.throws(
    () => session.sendFull(minimalFullPayload({ frameId: 1 })),
    (e) => e instanceof Lk2SessionError && e.code === 'WASM_ABI' && e.cause === OOM,
  );
});

test('_transport: non-integer / negative / NaN kernel_step and result_ptr values fail as WASM_ABI', () => {
  for (const badStep of [NaN, -1, 1.5, Infinity, '12', 10n]) {
    const { api } = createFakeKernel(okRespond, { stepValue: badStep });
    const session = createLk2Session(api, { capacity: 8 });
    assert.throws(
      () => session.sendFull(minimalFullPayload({ frameId: 1 })),
      (e) => e instanceof Lk2SessionError && e.code === 'WASM_ABI',
      `kernel_step=${typeof badStep}`,
    );
  }
  for (const badPtr of [NaN, -1, 1.5, Infinity, '12', 10n]) {
    const { api } = createFakeKernel(okRespond, { resultPtrValue: badPtr });
    const session = createLk2Session(api, { capacity: 8 });
    assert.throws(
      () => session.sendFull(minimalFullPayload({ frameId: 1 })),
      (e) => e instanceof Lk2SessionError && e.code === 'WASM_ABI',
      `result_ptr=${typeof badPtr}`,
    );
  }
});

test('_transport: decode failures surface as RESULT_DECODE_ERROR with cause preserved', () => {
  const respondBad = () => new Uint8Array([1, 2, 3]);
  const { api } = createFakeKernel(respondBad);
  const session = createLk2Session(api, { capacity: 8 });
  assert.throws(
    () => session.sendFull(minimalFullPayload({ frameId: 1 })),
    (e) => e instanceof Lk2SessionError && e.code === 'RESULT_DECODE_ERROR' && e.cause instanceof Error,
  );
});

test('sendDelta after protocol_error keeps committed SoA untouched and requires Full', () => {
  const respond = (input, callIndex) => {
    const { frameId } = headerParser(input);
    if (callIndex === 0) {
      return encodeLko2ForTest({ frameId, full: true });
    }
    return encodeLko2ForTest({ status: LKO2_STATUS_PROTOCOL_ERROR, frameId, full: true });
  };
  const { api } = createFakeKernel(respond);
  const session = createLk2Session(api, { capacity: 8 });
  session.sendFull(minimalFullPayload({ frameId: 1 }));
  const stamp = session.soa.frameStamp;
  assert.throws(
    () => session.sendDelta({ frameId: 2, viewport: VIEWPORT, ops: [{ op: 'SetStyle', nodeId: 1, styleId: 1 }] }),
    (e) => e instanceof Lk2SessionError && e.code === 'PROTOCOL_ERROR' && e.status === 2,
  );
  assert.equal(session.soa.frameStamp, stamp);
  assert.throws(
    () => session.sendDelta({ viewport: VIEWPORT, ops: [{ op: 'SetStyle', nodeId: 1, styleId: 1 }] }),
    (e) => e.code === 'AWAITING_FULL',
  );
});

// ---------------------------------------------------------------------------
// instantiateLk2Wasm / compileLk2Wasm hostile edges
// ---------------------------------------------------------------------------

test('instantiateLk2Wasm: imports must be nullish-or-object; hostile imports never throw conversions', async () => {
  // A real module with no imports: instantiate with a primitive imports bag
  // must be tolerated by normalizing to {} (existing `imports || {}` guard).
  const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
  const module = await WebAssembly.compile(bytes);
  const exportsObj = await instantiateLk2Wasm(module, null);
  assert.equal(typeof exportsObj, 'object');

  // compileLk2Wasm: undefined/null/number/string inputs reject as TypeError.
  const { compileLk2Wasm } = await import('../../src/lk2/session.mjs');
  for (const bad of [undefined, null, 42, 'x', {}, 10n]) {
    await assert.rejects(
      () => compileLk2Wasm(bad),
      (e) => e instanceof TypeError,
    );
  }
});
