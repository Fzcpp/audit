import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as air from '../../src/air-contracts/index.mjs';
import {
  ANIMATION_STYLE_FIELDS,
  BOX_EXTRAS_FIELDS,
  validateAnimationRecord,
  validateAnimationRecords,
  validateAnimationStyleRecord,
  validateBoxExtrasRecord,
  validateTransitionRecord,
  validateTransitionRecords,
} from '../../src/air-contracts/side-records.mjs';
import { validateSideRecordContracts } from '../../src/air-contracts/validate.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { doc, el } from '../air-style/helpers.mjs';

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
});
const priorValueCoreProvider = getValueCoreAdapterProvider();
test.before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});
const parseAnimationShorthand = (text, options) => valueCoreAdapter.parseAnimationShorthand(text, options);
const parseTransitionShorthand = (text, options) => valueCoreAdapter.parseTransitionShorthand(text, options);

const VP = { width: 1000, height: 800 };

test('M752 animation/transition list validators accept producer comma-list shapes', () => {
  const multiAnim = parseAnimationShorthand('fade 1s, spin 2s linear infinite');
  assert.ok(Array.isArray(multiAnim) && multiAnim.length === 2);
  assert.equal(validateAnimationRecords(multiAnim, { strict: true }).ok, true);
  // singular entry point keeps rejecting a whole list (no silent one-record coercion)
  assert.equal(validateAnimationRecord(multiAnim, { strict: true }).ok, false);
  assert.equal(validateAnimationRecord(multiAnim).ok, false);

  const multiTransition = parseTransitionShorthand('opacity .2s, transform .3s ease-in');
  assert.equal(validateTransitionRecords(multiTransition, { strict: true }).ok, true);
  assert.equal(validateTransitionRecord(multiTransition, { strict: true }).ok, false);

  // single-record and absent forms stay accepted by the list entry points
  assert.equal(validateAnimationRecords({ name: 'fade', duration: 1 }, { strict: true }).ok, true);
  assert.equal(validateTransitionRecords({ property: 'opacity', duration: 0.2 }, { strict: true }).ok, true);
  assert.equal(validateAnimationRecords(null).ok, true);
  assert.equal(validateTransitionRecords(undefined).ok, true);
  // empty list is not a producer shape (undeclared is null, never [])
  assert.equal(validateAnimationRecords([]).ok, false);
  assert.equal(validateTransitionRecords([]).ok, false);
  assert.match(validateAnimationRecords([]).errors.join(' '), /at least one record/);
  // bad item is labelled with its index
  const badList = validateAnimationRecords([{ name: 'fade', duration: 1 }, { name: 'spin', duration: -1 }], { strict: true });
  assert.equal(badList.ok, false);
  assert.match(badList.errors.join(' '), /animation\[1\]\.duration/);
  const badTransition = validateTransitionRecords([{ property: 'opacity', duration: 0.2 }, { property: 'not a property' }]);
  assert.equal(badTransition.ok, false);
  assert.match(badTransition.errors.join(' '), /transition\[1\]\.property/);
  // hostile list inputs never throw
  const bomb = [{ name: 'fade', duration: 1 }];
  Object.defineProperty(bomb, '0', { enumerable: true, get() { throw new Error('boom'); } });
  assert.equal(validateAnimationRecords(bomb).ok, false);
  assert.equal(validateAnimationRecords(new Map()).ok, false);
});

test('M752 animationStyle envelope validator mirrors resolver getAnimationStyle output', () => {
  assert.deepEqual([...ANIMATION_STYLE_FIELDS], ['animations', 'transitions']);
  assert.equal(Object.isFrozen(ANIMATION_STYLE_FIELDS), true);
  assert.equal(validateAnimationStyleRecord(null).ok, true);
  assert.equal(validateAnimationStyleRecord({ animations: null, transitions: null }, { strict: true }).ok, true);
  assert.equal(validateAnimationStyleRecord({ animations: { name: 'fade', duration: 1 }, transitions: null }, { strict: true }).ok, true);

  const node = el('div', { className: 'x' });
  const resolver = createKernelTestHarness([{
    selector: '.x',
    declarations: { animation: 'fade 1s, spin 2s linear infinite', transition: 'opacity .2s, transform .3s' },
  }]);
  try {
    resolver.resolveTree(doc([node]), { viewport: VP });
    const style = resolver.getAnimationStyle(node);
    assert.ok(style && Array.isArray(style.animations) && style.animations.length === 2);
    assert.ok(Array.isArray(style.transitions) && style.transitions.length === 2);
    assert.deepEqual(validateAnimationStyleRecord(style, { strict: true }), { ok: true, errors: [] });
    assert.equal(validateAnimationStyleRecord({ ...style, bogus: 1 }, { strict: true }).ok, false);
    assert.equal(validateAnimationStyleRecord(style).ok, true, 'non-strict tolerates unknown envelope fields');
    const badSide = validateAnimationStyleRecord({ animations: [{ name: 'fade', duration: -1 }], transitions: null });
    assert.equal(badSide.ok, false);
    assert.match(badSide.errors.join(' '), /animationStyle\.animation\[0\]\.duration/);
    // real single-animation node: unwrapped single record on the animations side
    const single = el('div', { className: 'y' });
    const r2 = createKernelTestHarness([{ selector: '.y', declarations: { animation: 'pop 5s' } }]);
    try {
      r2.resolveTree(doc([single]), { viewport: VP });
      assert.equal(validateAnimationStyleRecord(r2.getAnimationStyle(single), { strict: true }).ok, true);
    } finally {
      r2.dispose();
    }
  } finally {
    resolver.dispose();
  }
});

test('M752 validateSideRecordContracts requires backgroundClip/textFillColor declarations', () => {
  assert.ok(BOX_EXTRAS_FIELDS.includes('backgroundClip'));
  assert.ok(BOX_EXTRAS_FIELDS.includes('textFillColor'));
  for (const dropped of ['backgroundClip', 'textFillColor']) {
    const mutated = validateSideRecordContracts({
      boxExtrasFields: BOX_EXTRAS_FIELDS.filter((f) => f !== dropped),
    });
    assert.equal(mutated.ok, false, `dropping ${dropped} must fail the self-check`);
    assert.match(mutated.errors.join(' '), new RegExp(`BOX_EXTRAS_FIELDS must declare ${dropped}`));
  }
  // canonical M732 shape is pinned by the self-check
  const noValidator = validateSideRecordContracts({
    validators: { validateBoxExtrasRecord: () => ({ ok: false, errors: ['injected'] }) },
  });
  assert.equal(noValidator.ok, false);
  assert.match(noValidator.errors.join(' '), /backgroundClip\/textFillColor/);
  assert.equal(air.validateSideRecordContracts().ok, true);
  assert.equal(air.validateAllContracts().ok, true);
});

test('M752 textFillColor object form is a closed shape in strict mode', () => {
  const withExtra = { textFillColor: { r: 1, g: 0, b: 0, a: 1, z: 9 } };
  assert.equal(validateBoxExtrasRecord(withExtra).ok, true, 'non-strict tolerates extra channels like siblings');
  const strictResult = validateBoxExtrasRecord(withExtra, { strict: true });
  assert.equal(strictResult.ok, false, 'strict rejects undeclared fill channels (mirrors textStroke.color)');
  assert.match(strictResult.errors.join(' '), /textFillColor/);
  assert.equal(validateBoxExtrasRecord({ textFillColor: { r: 1, g: 0, b: 0, a: 1 } }, { strict: true }).ok, true);
  // array form unaffected in either mode
  assert.equal(validateBoxExtrasRecord({ textFillColor: [1, 0, 0, 1] }, { strict: true }).ok, true);
  // hostile ownKeys on the object form fails closed in strict mode, never throws
  const bombColor = { r: 1, g: 0, b: 0, a: 1 };
  Object.defineProperty(bombColor, 'extra', { enumerable: true, get() { throw new Error('boom'); } });
  assert.equal(validateBoxExtrasRecord({ textFillColor: bombColor }, { strict: true }).ok, false);
});

test('M752 new validators are reachable from the barrel', () => {
  assert.equal(typeof air.validateAnimationRecords, 'function');
  assert.equal(typeof air.validateTransitionRecords, 'function');
  assert.equal(typeof air.validateAnimationStyleRecord, 'function');
  assert.deepEqual([...air.ANIMATION_STYLE_FIELDS], ['animations', 'transitions']);
});
