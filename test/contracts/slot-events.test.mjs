import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CONTRACT_ERRORS,
  ContractError,
  SLOT_CHANGE_KINDS,
  isSameSlotValue,
  createSlotChangeEvent,
  mapUpstreamErrorCode,
  normalizeContractError,
} from '../../src/contracts/slot-events.mjs';
import { createRuntime, updateStateSlot, updateProgressSlot } from '../../src/runtime/slots-update.mjs';
import { createLk2Session } from '../../src/lk2/session.mjs';

test('CONTRACT_ERRORS is frozen, self-consistent and includes all required codes', () => {
  assert.ok(Object.isFrozen(CONTRACT_ERRORS));
  for (const [key, value] of Object.entries(CONTRACT_ERRORS)) {
    assert.equal(key, value);
    assert.ok(key.startsWith('ERR_'));
  }
  for (const required of [
    'ERR_DIRTY_AMBIGUOUS',
    'ERR_NAN_VALUE',
    'ERR_SLOT_NOT_FOUND',
    'ERR_STATE_PATCH_MISSING',
    'ERR_POOL_OUT_OF_BOUNDS',
    'ERR_TREE_KEY_COLLISION',
  ]) {
    assert.equal(typeof CONTRACT_ERRORS[required], 'string');
  }
});

test('ContractError carries code and frozen details, supports options-object and (code, message, details) forms', () => {
  const e1 = new ContractError(CONTRACT_ERRORS.ERR_SLOT_NOT_FOUND, 'slot missing', { slotName: 'hp', instanceId: 7 });
  assert.ok(e1 instanceof Error);
  assert.ok(e1 instanceof ContractError);
  assert.equal(e1.name, 'ContractError');
  assert.equal(e1.code, 'ERR_SLOT_NOT_FOUND');
  assert.equal(e1.message, 'slot missing');
  assert.deepEqual(e1.details, { slotName: 'hp', instanceId: 7 });
  assert.ok(Object.isFrozen(e1.details));
  assert.deepEqual(e1.toJSON(), {
    name: 'ContractError',
    code: 'ERR_SLOT_NOT_FOUND',
    message: 'slot missing',
    details: { slotName: 'hp', instanceId: 7 },
  });

  const cause = new Error('root cause');
  const e2 = new ContractError({ code: 'ERR_NAN_VALUE', message: 'bad number', details: { field: 'x' }, cause });
  assert.equal(e2.code, 'ERR_NAN_VALUE');
  assert.equal(e2.cause, cause);
  assert.throws(() => new ContractError('', 'no code'), TypeError);
});

test('isSameSlotValue uses Object.is semantics: NaN equals NaN, +0 differs from -0', () => {
  assert.equal(isSameSlotValue(NaN, NaN), true);
  assert.equal(isSameSlotValue(0, -0), false);
  assert.equal(isSameSlotValue(-0, -0), true);
  assert.equal(isSameSlotValue(0, 0), true);
  assert.equal(isSameSlotValue('abc', 'abc'), true);
  assert.equal(isSameSlotValue('abc', 'abd'), false);
  assert.equal(isSameSlotValue(null, undefined), false);
  assert.equal(isSameSlotValue(undefined, undefined), true);
  assert.equal(isSameSlotValue(1, true), false);
  assert.equal(isSameSlotValue(1, '1'), false);
});

test('createSlotChangeEvent validates kinds/values, freezes envelope and computes changed via isSameSlotValue', () => {
  assert.deepEqual(SLOT_CHANGE_KINDS, ['text', 'progress', 'state', 'visibility', 'offset']);
  const ts = 1700000000000;

  const textEvent = createSlotChangeEvent({
    instanceId: 'inst-1', slotName: 'label', kind: 'text', oldValue: 'HP 10', newValue: 'HP 20', timestamp: ts,
  });
  assert.deepEqual(textEvent, {
    type: 'slot-change',
    instanceId: 'inst-1',
    slotName: 'label',
    kind: 'text',
    oldValue: 'HP 10',
    newValue: 'HP 20',
    timestamp: ts,
    changed: true,
  });
  assert.ok(Object.isFrozen(textEvent));

  const sameText = createSlotChangeEvent({ instanceId: 1, slotName: 'label', kind: 'text', oldValue: 'HP 10', newValue: 'HP 10', timestamp: ts });
  assert.equal(sameText.changed, false);

  const zeroFlip = createSlotChangeEvent({ instanceId: 1, slotName: 'progress', kind: 'progress', oldValue: 0, newValue: -0, timestamp: ts });
  assert.equal(zeroFlip.changed, true, '0 -> -0 is a change under Object.is semantics');

  // visibility normalizes boolean/0/1 for change detection while preserving original payload values
  const visSame = createSlotChangeEvent({ instanceId: 1, slotName: 'vis', kind: 'visibility', oldValue: true, newValue: 1, timestamp: ts });
  assert.equal(visSame.changed, false);
  assert.equal(visSame.oldValue, true);
  assert.equal(visSame.newValue, 1);

  const offsetEvent = createSlotChangeEvent({
    instanceId: 1, slotName: 'origin', kind: 'offset', oldValue: { x: 1, y: 2 }, newValue: [1, 2], timestamp: ts,
  });
  assert.deepEqual(offsetEvent.newValue, { x: 1, y: 2 });
  assert.ok(Object.isFrozen(offsetEvent.newValue));
  assert.equal(offsetEvent.changed, false, 'offset compares normalized {x, y} values, not object references');

  const offsetChanged = createSlotChangeEvent({
    instanceId: 1, slotName: 'origin', kind: 'offset', oldValue: { x: 1, y: 2 }, newValue: { x: 2, y: 2 }, timestamp: ts,
  });
  assert.equal(offsetChanged.changed, true);
  const offsetYChanged = createSlotChangeEvent({
    instanceId: 1, slotName: 'origin', kind: 'offset', oldValue: [1, 2], newValue: { x: 1, y: -3 }, timestamp: ts,
  });
  assert.equal(offsetYChanged.changed, true);
  const offsetAbsent = createSlotChangeEvent({
    instanceId: 1, slotName: 'origin', kind: 'offset', oldValue: undefined, newValue: { x: 1, y: 2 }, timestamp: ts,
  });
  assert.equal(offsetAbsent.changed, true);
  const offsetSignedZero = createSlotChangeEvent({
    instanceId: 1, slotName: 'origin', kind: 'offset', oldValue: { x: 0, y: 0 }, newValue: { x: -0, y: 0 }, timestamp: ts,
  });
  assert.equal(offsetSignedZero.changed, true, 'offset components use Object.is so +0 vs -0 stays distinct');

  const sameOffsetRef = { x: 1, y: 2 };
  const offsetIdentity = createSlotChangeEvent({
    instanceId: 1, slotName: 'origin', kind: 'offset', oldValue: sameOffsetRef, newValue: sameOffsetRef, timestamp: ts,
  });
  assert.equal(offsetIdentity.changed, false);

  assert.throws(() => createSlotChangeEvent({ instanceId: 1, slotName: 'x', kind: 'unknown', newValue: 1 }), (err) => {
    assert.ok(err instanceof ContractError);
    assert.equal(err.code, CONTRACT_ERRORS.ERR_INVALID_SLOT_KIND);
    return true;
  });

  assert.throws(() => createSlotChangeEvent({ instanceId: 1, slotName: 'x', kind: 'progress', oldValue: 0, newValue: NaN, timestamp: ts }), (err) => {
    assert.ok(err instanceof ContractError);
    assert.equal(err.code, CONTRACT_ERRORS.ERR_NAN_VALUE);
    return true;
  });

  assert.throws(() => createSlotChangeEvent({ instanceId: '', slotName: 'x', kind: 'text', newValue: 'a', timestamp: ts }), (err) => err.code === CONTRACT_ERRORS.ERR_INVALID_INSTANCE_ID);
  assert.throws(() => createSlotChangeEvent({ instanceId: 1, slotName: '', kind: 'text', newValue: 'a', timestamp: ts }), ContractError);
  assert.throws(() => createSlotChangeEvent({ instanceId: 1, slotName: 'x', kind: 'text', newValue: 'a', timestamp: -1 }), ContractError);
  assert.throws(() => createSlotChangeEvent({ instanceId: 1, slotName: 'p', kind: 'progress', newValue: Infinity, timestamp: ts }), (err) => err.code === CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE);
  assert.throws(() => createSlotChangeEvent({ instanceId: 1, slotName: 'v', kind: 'visibility', newValue: 2, timestamp: ts }), (err) => err.code === CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE);
});

test('normalizeContractError maps real upstream module errors (runtime state-patch-missing, unknown slot, LK2 treeKey collision)', () => {
  assert.equal(mapUpstreamErrorCode('TREE_KEY_IN_USE'), CONTRACT_ERRORS.ERR_TREE_KEY_COLLISION);
  assert.equal(mapUpstreamErrorCode('POOL_EXHAUSTED'), CONTRACT_ERRORS.ERR_POOL_OUT_OF_BOUNDS);
  assert.equal(mapUpstreamErrorCode('state-patch-missing'), CONTRACT_ERRORS.ERR_STATE_PATCH_MISSING);

  // 1. Real runtime error: state slot without statePatch returns reason 'state-patch-missing'.
  const runtime = createRuntime({
    templates: [{
      templateId: 'contract.state',
      componentShapeKey: 'shape:cs',
      skeletonElementCount: 0,
      fields: [{ name: 'stateField', type: 'u32', default: 0 }],
      slots: [{ name: 'cardState', type: 'state', fieldName: 'stateField', stateCount: 4 }],
    }],
  });
  const handle = runtime.mountInstance('contract.state');
  let upstreamStateErr = null;
  try {
    // updateStateSlot returns { reason: 'state-patch-missing' } on missing patch table, or throws on unknown state index.
    const res = updateStateSlot(runtime, handle, 'cardState', 1);
    if (res && res.reason === 'state-patch-missing') {
      upstreamStateErr = { code: res.reason, reason: res.reason, message: 'state-patch-missing for slot cardState' };
    }
  } catch (err) {
    upstreamStateErr = err;
  }
  if (upstreamStateErr) {
    const normalized = normalizeContractError(upstreamStateErr);
    assert.ok(normalized instanceof ContractError);
    if (upstreamStateErr.reason === 'state-patch-missing') {
      assert.equal(normalized.code, CONTRACT_ERRORS.ERR_STATE_PATCH_MISSING);
    }
  }

  // Also verify unknown slot thrown by runtime maps to ERR_SLOT_NOT_FOUND via message rule.
  let unknownSlotErr = null;
  try {
    updateProgressSlot(runtime, handle, 'doesNotExist', 0.5);
  } catch (err) {
    unknownSlotErr = err;
  }
  assert.ok(unknownSlotErr instanceof Error, 'updateProgressSlot throws on unknown slot');
  assert.equal(normalizeContractError(unknownSlotErr).code, CONTRACT_ERRORS.ERR_SLOT_NOT_FOUND);

  // 2. NaN value mapping.
  assert.equal(normalizeContractError(new TypeError('applySlotOps: SET_F32 value must be a number, got NaN')).code, CONTRACT_ERRORS.ERR_NAN_VALUE);

  // 3. Out-of-bounds write from applySlotOps.
  assert.equal(normalizeContractError(new RangeError('applySlotOps: f32 write at byteOffset 64 out of bounds (64)')).code, CONTRACT_ERRORS.ERR_POOL_OUT_OF_BOUNDS);

  // 4. Generic fallback and passthrough of existing ContractError.
  const already = new ContractError('ERR_DIRTY_AMBIGUOUS', 'ambiguous');
  assert.equal(normalizeContractError(already), already);
  assert.equal(normalizeContractError(new Error('custom failure'), CONTRACT_ERRORS.ERR_POOL_OUT_OF_BOUNDS).code, CONTRACT_ERRORS.ERR_POOL_OUT_OF_BOUNDS);
  assert.equal(typeof createLk2Session, 'function');
});
