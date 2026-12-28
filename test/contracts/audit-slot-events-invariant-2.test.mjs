import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CONTRACT_ERRORS,
  ContractError,
  createSlotChangeEvent,
  normalizeContractError,
} from '../../src/contracts/slot-events.mjs';

// M1168 round-2 regressions (review rev-m1168-wpp P2-1/P2-2/P2-3):
// - P2-1: the positional ContractError form and normalizeContractError keep
//   the historical `details.cause` entry (resolved exactly once).
// - P2-2: snapshotDetails preserves enumerable symbol-keyed entries.
// - P2-3: a getter that throws `undefined` is a given-but-invalid value
//   (explicit threw flag), never the omitted case.

test('M1168-I: positional ContractError preserves the resolved details.cause entry, read exactly once', () => {
  const root = new Error('root');
  let reads = 0;
  const info = {
    get cause() { reads += 1; return reads === 1 ? root : undefined; },
    a: 1,
  };
  const err = new ContractError('ERR_X', 'm', info);
  assert.equal(err.cause, root);
  assert.equal(reads, 1, 'details.cause must be read exactly once');
  assert.equal(err.details.cause, root, 'frozen details keep the resolved cause entry');
  assert.ok(Object.prototype.hasOwnProperty.call(err.details, 'cause'));
  assert.equal(err.details.a, 1);
  assert.ok(Object.isFrozen(err.details));

  // A non-Error cause value also survives in details (as in the base spread).
  const stringCause = new ContractError('ERR_X', 'm', { cause: 'str', b: 2 });
  assert.equal(stringCause.details.cause, 'str');
  assert.equal(stringCause.cause, undefined);

  // A non-enumerable cause stays out of details, while .cause still resolves.
  const hidden = {};
  Object.defineProperty(hidden, 'cause', { value: root, enumerable: false });
  const hiddenErr = new ContractError('ERR_X', 'm', hidden);
  assert.equal(hiddenErr.cause, root);
  assert.equal(Object.prototype.hasOwnProperty.call(hiddenErr.details, 'cause'), false);

  // A throwing cause getter still supplies .cause and leaves no details entry.
  const boom = new Error('cause-boom');
  const throwing = { get cause() { throw boom; }, ok: 2 };
  const throwingErr = new ContractError('ERR_X', 'm', throwing);
  assert.equal(throwingErr.cause, boom);
  assert.equal(Object.prototype.hasOwnProperty.call(throwingErr.details, 'cause'), false);
  assert.equal(throwingErr.details.ok, 2);
});

test('M1168-J: normalizeContractError keeps details.cause pointing at the original reason', () => {
  const orig = new Error('boom');
  const normalized = normalizeContractError(orig);
  assert.ok(normalized instanceof ContractError);
  assert.equal(normalized.cause, orig);
  assert.equal(normalized.details.cause, orig, 'details.cause must carry the original error');

  // The object-form constructor also keeps an enumerable details.cause.
  const viaObject = new ContractError({ code: 'ERR_X', message: 'm', details: { cause: orig, a: 5 } });
  assert.equal(viaObject.details.cause, orig);
  assert.equal(viaObject.details.a, 5);
});

test('M1168-K: snapshotDetails preserves enumerable symbol-keyed entries (positional, object, normalize fallback)', () => {
  const sym = Symbol('k');
  const positional = new ContractError('ERR_X', 'm', { a: 1, [sym]: 99 });
  assert.equal(positional.details[sym], 99);
  assert.equal(positional.details.a, 1);
  assert.equal(Object.getOwnPropertySymbols(positional.details).length, 1);

  const viaObject = new ContractError({ code: 'ERR_X', message: 'm', details: { [sym]: 7 } });
  assert.equal(viaObject.details[sym], 7);

  const fromFallback = normalizeContractError(new Error('x'), 'ERR_INVALID_SLOT_VALUE', { keep: 1, [sym]: 42 });
  assert.equal(fromFallback.details[sym], 42);
  assert.equal(fromFallback.details.keep, 1);

  // Non-enumerable symbol entries stay out, exactly like string keys.
  const hidden = {};
  Object.defineProperty(hidden, sym, { value: 5, enumerable: false });
  const hiddenErr = new ContractError('ERR_X', 'm', hidden);
  assert.equal(Object.prototype.hasOwnProperty.call(hiddenErr.details, sym), false);
});

test('M1168-L: a getter throwing undefined is a given-but-invalid value, never the omitted case', () => {
  // Timestamp: must reject with the documented code, never fall back to Date.now().
  assert.throws(
    () => createSlotChangeEvent({
      instanceId: 1, slotName: 'x', kind: 'text', newValue: 'a',
      get timestamp() { throw undefined; },
    }),
    (err) => {
      assert.ok(err instanceof ContractError);
      assert.equal(err.code, CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE);
      return true;
    },
  );

  // InstanceId: the field's ContractError code, not a silent validation of undefined.
  assert.throws(
    () => createSlotChangeEvent({
      get instanceId() { throw undefined; },
      slotName: 'x', kind: 'text', newValue: 'a', timestamp: 0,
    }),
    (err) => {
      assert.ok(err instanceof ContractError);
      assert.equal(err.code, CONTRACT_ERRORS.ERR_INVALID_INSTANCE_ID);
      return true;
    },
  );

  // Offset component: same treatment as an Error throw.
  assert.throws(
    () => createSlotChangeEvent({
      instanceId: 1, slotName: 'o', kind: 'offset', timestamp: 0,
      newValue: { get x() { throw undefined; }, y: 2 },
    }),
    (err) => {
      assert.ok(err instanceof ContractError);
      assert.equal(err.code, CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE);
      return true;
    },
  );
});
