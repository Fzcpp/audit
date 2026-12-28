import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CONTRACT_ERRORS,
  ContractError,
  createSlotChangeEvent,
  normalizeContractError,
} from '../../src/contracts/slot-events.mjs';

// Invariant hardening probes for the slot-events public contract (M1168).
// Every hostile input must fail with the module's documented error type
// (ContractError with its ERR_* code, or TypeError for a malformed
// ContractError envelope itself) - never a leaked getter/proxy TypeError or
// a raw getter error - and must never mutate the caller's objects.

function throwsContractError(fn, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof ContractError, `expected ContractError, got ${err?.constructor?.name}`);
    assert.equal(err.code, code);
    return true;
  });
}

test('M1168-A: createSlotChangeEvent reads each init field exactly once (getter flip cannot bypass validation)', () => {
  const counts = { instanceId: 0, slotName: 0, kind: 0, oldValue: 0, newValue: 0, timestamp: 0 };
  const init = {
    get instanceId() { counts.instanceId += 1; return 1; },
    get slotName() { counts.slotName += 1; return 'label'; },
    get kind() { counts.kind += 1; return 'text'; },
    get oldValue() { counts.oldValue += 1; return counts.oldValue === 1 ? 'a' : 'b'; },
    get newValue() { counts.newValue += 1; return 'b'; },
    get timestamp() { counts.timestamp += 1; return 5; },
  };
  const event = createSlotChangeEvent(init);
  assert.equal(event.oldValue, 'a', 'stored oldValue must be the single validated read');
  assert.equal(event.changed, true);
  for (const [key, count] of Object.entries(counts)) {
    assert.equal(count, 1, `${key} must be read exactly once, read ${count} times`);
  }
});

test('M1168-B: a throwing init getter fails with ContractError, never the raw getter error', () => {
  const boom = new Error('getter-boom');
  const init = {
    get instanceId() { throw boom; },
    slotName: 'x', kind: 'text', newValue: 'a', timestamp: 0,
  };
  assert.throws(() => createSlotChangeEvent(init), (err) => {
    assert.ok(err instanceof ContractError);
    assert.equal(err.code, CONTRACT_ERRORS.ERR_INVALID_INSTANCE_ID);
    assert.notEqual(err, boom);
    assert.equal(err.cause, boom);
    return true;
  });

  const initKind = {
    instanceId: 1, slotName: 'x',
    get kind() { throw boom; },
    newValue: 'a', timestamp: 0,
  };
  throwsContractError(() => createSlotChangeEvent(initKind), CONTRACT_ERRORS.ERR_INVALID_SLOT_KIND);

  const initTime = {
    instanceId: 1, slotName: 'x', kind: 'text', newValue: 'a',
    get timestamp() { throw boom; },
  };
  throwsContractError(() => createSlotChangeEvent(initTime), CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE);
});

test('M1168-C: a throwing offset component getter (object or array index) fails with ContractError', () => {
  const boom = new Error('offset-boom');
  const hostileObj = { get x() { throw boom; }, y: 2 };
  assert.throws(
    () => createSlotChangeEvent({ instanceId: 1, slotName: 'o', kind: 'offset', newValue: hostileObj, timestamp: 0 }),
    (err) => {
      assert.ok(err instanceof ContractError);
      assert.equal(err.code, CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE);
      assert.equal(err.cause, boom);
      return true;
    },
  );

  const hostileArr = new Proxy([1, 2], {
    get(target, prop) {
      if (prop === '0') throw boom;
      return Reflect.get(target, prop);
    },
  });
  throwsContractError(
    () => createSlotChangeEvent({ instanceId: 1, slotName: 'o', kind: 'offset', newValue: hostileArr, timestamp: 0 }),
    CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE,
  );

  // A revoked offset proxy must also reject with ContractError, not TypeError.
  const revoked = Proxy.revocable({ x: 1, y: 2 }, {});
  revoked.revoke();
  throwsContractError(
    () => createSlotChangeEvent({ instanceId: 1, slotName: 'o', kind: 'offset', newValue: revoked.proxy, timestamp: 0 }),
    CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE,
  );
});

test('M1168-D: a revoked or hostile init fails with a contract error type, never raw proxy TypeError', () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  // A revoked init degrades to the first field validation failure: it must
  // never surface the proxy's own "proxy revoked" TypeError.
  assert.throws(() => createSlotChangeEvent(revoked.proxy), (err) => {
    assert.ok(err instanceof ContractError);
    assert.equal(err.code, CONTRACT_ERRORS.ERR_INVALID_INSTANCE_ID);
    assert.doesNotMatch(err.message, /revoked/);
    return true;
  });
  // A present-but-non-object init keeps the documented TypeError.
  assert.throws(() => createSlotChangeEvent(null), (err) => {
    assert.ok(err instanceof TypeError);
    assert.match(err.message, /createSlotChangeEvent: expected an options object/);
    return true;
  });

  const hostileIsArray = new Proxy({}, {
    getPrototypeOf() { throw new Error('proto-boom'); },
  });
  throwsContractError(
    () => createSlotChangeEvent(hostileIsArray),
    CONTRACT_ERRORS.ERR_INVALID_INSTANCE_ID,
  );
});

test('M1168-E: ContractError never leaks a throwing details/code getter and reads cause exactly once', () => {
  const boom = new Error('detail-boom');
  const hostileDetails = {};
  Object.defineProperty(hostileDetails, 'bad', {
    enumerable: true,
    get() { throw boom; },
  });
  Object.defineProperty(hostileDetails, 'good', { enumerable: true, value: 7 });
  const err = new ContractError('ERR_X', 'm', hostileDetails);
  assert.equal(err.details.good, 7);
  assert.equal('bad' in err.details, false, 'a throwing details entry must be omitted, not leaked');

  // Object-form init with a throwing code getter degrades to the TypeError
  // for a missing/invalid code instead of leaking the getter error.
  const hostileInit = {};
  Object.defineProperty(hostileInit, 'code', { get() { throw boom; } });
  assert.throws(() => new ContractError(hostileInit), (caught) => {
    assert.ok(caught instanceof TypeError);
    assert.notEqual(caught, boom);
    return true;
  });

  // The cause is resolved once: a flip-flopping cause getter cannot both
  // set .cause and disappear from it depending on re-reads.
  let reads = 0;
  const root = new Error('root');
  const info = {
    get cause() { reads += 1; return reads === 1 ? root : undefined; },
  };
  const withCause = new ContractError('ERR_X', 'm', info);
  assert.equal(withCause.cause, root);
  assert.equal(reads, 1, 'details.cause must be read exactly once');

  // A revoked details object degrades to empty details instead of TypeError.
  const revoked = Proxy.revocable({ a: 1 }, {});
  revoked.revoke();
  const fromRevoked = new ContractError('ERR_X', 'm', revoked.proxy);
  assert.deepEqual(fromRevoked.details, {});

  // Details stay isolated from later caller mutation (shallow snapshot).
  const caller = { nested: { a: 1 }, n: 1 };
  const snapshot = new ContractError('ERR_X', 'm', caller);
  caller.n = 2;
  caller.added = 3;
  assert.equal(snapshot.details.n, 1);
  assert.equal('added' in snapshot.details, false);
});

test('M1168-F: normalizeContractError always returns a ContractError for hostile reasons and fallbacks', () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  assert.ok(normalizeContractError(revoked.proxy) instanceof ContractError);

  const hostileProto = new Proxy({}, {
    getPrototypeOf() { throw new Error('proto-boom'); },
  });
  assert.ok(normalizeContractError(hostileProto) instanceof ContractError);

  // An empty/invalid fallback code must not make normalization itself throw;
  // it falls back to the default contract code.
  for (const badFallback of ['', 123, null, undefined]) {
    const normalized = normalizeContractError(new Error('plain failure'), badFallback);
    assert.ok(normalized instanceof ContractError);
    assert.equal(normalized.code, CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE);
  }
  assert.equal(normalizeContractError(new Error('x'), 'ERR_POOL_OUT_OF_BOUNDS').code, CONTRACT_ERRORS.ERR_POOL_OUT_OF_BOUNDS);

  // Throwing fallbackDetails entries are omitted; the rest survives.
  const boom = new Error('fallback-boom');
  const fallbackDetails = {};
  Object.defineProperty(fallbackDetails, 'bad', { enumerable: true, get() { throw boom; } });
  Object.defineProperty(fallbackDetails, 'keep', { enumerable: true, value: 'yes' });
  const fromHostileFallback = normalizeContractError(new Error('x'), 'ERR_INVALID_SLOT_VALUE', fallbackDetails);
  assert.equal(fromHostileFallback.details.keep, 'yes');
  assert.equal('bad' in fromHostileFallback.details, false);

  // A revoked upstream code must not poison details or toJSON/JSON output:
  // only a JSON-safe string upstream code is carried through; anything else
  // is described without dereferencing the hostile value again.
  const upstreamRevoked = Proxy.revocable({}, {});
  upstreamRevoked.revoke();
  const poisoned = normalizeContractError({ code: upstreamRevoked.proxy, message: 'm' });
  assert.ok(poisoned instanceof ContractError);
  assert.equal(typeof poisoned.details.upstreamCode, 'string');
  assert.doesNotThrow(() => JSON.stringify(poisoned.toJSON()));
  assert.equal(normalizeContractError({ code: 42, message: 'm' }).details.upstreamCode, '42');
});

test('M1168-G: -0 never leaks through state/visibility payloads (progress preserves the signed zero flip)', () => {
  // u32 state ids and visibility 0/1 are canonical integers: -0 reads as 0
  // and must be stored as +0 so downstream Object.is checks stay stable.
  const stateEvent = createSlotChangeEvent({
    instanceId: 1, slotName: 's', kind: 'state', oldValue: 0, newValue: -0, timestamp: 0,
  });
  assert.ok(Object.is(stateEvent.newValue, 0) && !Object.is(stateEvent.newValue, -0));
  assert.equal(stateEvent.changed, false);

  const visEvent = createSlotChangeEvent({
    instanceId: 1, slotName: 'v', kind: 'visibility', oldValue: 0, newValue: -0, timestamp: 0,
  });
  assert.ok(Object.is(visEvent.newValue, 0) && !Object.is(visEvent.newValue, -0));
  assert.equal(visEvent.changed, false);

  // progress is a float channel: the -0 -> +0 flip stays a real change under
  // the documented Object.is semantics (pinned in slot-events.test.mjs).
  const progressEvent = createSlotChangeEvent({
    instanceId: 1, slotName: 'p', kind: 'progress', oldValue: 0, newValue: -0, timestamp: 0,
  });
  assert.ok(Object.is(progressEvent.newValue, -0));
  assert.equal(progressEvent.changed, true);
});

test('M1168-H: createSlotChangeEvent never mutates init or the offset payload', () => {
  const offset = { x: 1, y: 2 };
  const init = {
    instanceId: 1, slotName: 'o', kind: 'offset',
    oldValue: { x: 0, y: 0 }, newValue: offset, timestamp: 3,
  };
  const event = createSlotChangeEvent(init);
  assert.deepEqual(offset, { x: 1, y: 2 });
  assert.notEqual(event.newValue, offset, 'the stored offset is a frozen snapshot, not the caller object');
  assert.deepEqual(Object.keys(init).sort(), ['instanceId', 'kind', 'newValue', 'oldValue', 'slotName', 'timestamp']);

  // A frozen init must be accepted and still produce the frozen envelope.
  const frozenEvent = createSlotChangeEvent(Object.freeze({
    instanceId: 2, slotName: 't', kind: 'text', oldValue: 'a', newValue: 'b', timestamp: 0,
  }));
  assert.equal(frozenEvent.newValue, 'b');
  assert.ok(Object.isFrozen(frozenEvent));
});
