/**
 * M763: animation/transition record list construction in render-plan-anim-records.mjs
 * copies records into pre-sized arrays with a manual own-property loop instead of
 * object spread and closure-based map/filter chains. Behaviour stays identical:
 * field order, types, play-state override semantics, kernel-only shorthand path,
 * and fresh copies on every call (no shared mutable arrays/records returned).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  hasRunningAnimationRecord,
  resolveAnimationRecordsForStyle,
  resolveTransitionRecordsForStyle,
} from '../../src/air-runtime/render-plan-anim-records.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const WASM_MODULE = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));
const REAL_EXPORTS = new WebAssembly.Instance(WASM_MODULE, {}).exports;
const INITIAL_PROVIDER = getValueCoreAdapterProvider();

test.before(() => {
  setValueCoreAdapterProvider(REAL_EXPORTS);
});

test.afterEach(() => {
  setValueCoreAdapterProvider(REAL_EXPORTS);
});

test.after(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

test('structured animation records keep field order/types and are fresh copies', () => {
  const input = {
    name: 'fade',
    duration: 1,
    delay: 0.25,
    timingFunction: 'ease-in',
    iterationCount: 'infinite',
    direction: 'alternate',
    fillMode: 'both',
    playState: 'running',
  };
  const style = { animations: [input] };
  const first = resolveAnimationRecordsForStyle(style);
  assert.equal(first.length, 1);
  assert.notEqual(first, style.animations, 'returned list is a fresh array');
  assert.notEqual(first[0], input, 'returned record is a fresh object');
  assert.equal(JSON.stringify(first[0]), JSON.stringify(input), 'field order and types identical');
  assert.equal(first[0].iterationCount, 'infinite');
  first[0].duration = 99;
  first.push({ name: 'extra', duration: 9 });
  input.duration = 42;
  const second = resolveAnimationRecordsForStyle(style);
  assert.deepEqual(second, [input], 'output mutation never leaks back into the source');
  assert.notEqual(second, first);
  assert.notEqual(second[0], first[0]);
  assert.equal(second.length, 1);
});

test('animation-play-state override writes playState with spread-identical key order', () => {
  const style = {
    animations: [
      { name: 'a', duration: 0.5 },
      { playState: 'paused', name: 'b', duration: 0.5 },
    ],
    animationPlayState: 'paused, running',
  };
  const records = resolveAnimationRecordsForStyle(style);
  assert.equal(records.length, 2);
  assert.deepEqual(Object.keys(records[0]), ['name', 'duration', 'playState']);
  assert.deepEqual(Object.keys(records[1]), ['playState', 'name', 'duration']);
  assert.equal(JSON.stringify(records[0]), '{"name":"a","duration":0.5,"playState":"paused"}');
  assert.equal(JSON.stringify(records[1]), '{"playState":"running","name":"b","duration":0.5}');
  assert.equal(style.animations[0].playState, undefined, 'source record untouched');
  assert.equal(style.animations[1].playState, 'paused', 'source playState untouched');
  assert.notEqual(records[0], style.animations[0]);
  assert.notEqual(records[1], style.animations[1]);
});

test('array-form animation-play-state cycles modulo record count and rejects invalid tokens', () => {
  const style = {
    animations: [{ name: 'a', duration: 1 }, { name: 'b', duration: 1 }, { name: 'c', duration: 1 }],
    'animation-play-state': ['running', 'paused'],
  };
  const records = resolveAnimationRecordsForStyle(style);
  assert.deepEqual(records.map((r) => r.playState), ['running', 'paused', 'running']);

  assert.equal(resolveAnimationRecordsForStyle({ animations: [{ name: 'a', duration: 1 }], animationPlayState: [] }), null);
  assert.equal(resolveAnimationRecordsForStyle({ animations: [{ name: 'a', duration: 1 }], animationPlayState: 'paused, bouncy' }), null);
  assert.equal(resolveAnimationRecordsForStyle({ animations: [{ name: 'a', duration: 1 }], animationPlayState: 'paused, ' }), null);
  assert.equal(resolveAnimationRecordsForStyle({ animations: [{ name: 'a', duration: 1 }], animationPlayState: ' PAUSED ' })[0].playState, 'paused');
});

test('single non-array structured record object resolves to a one-element copy; invalid shapes fall back or null', () => {
  const single = { name: 'solo', duration: 2, timingFunction: 'linear' };
  const records = resolveAnimationRecordsForStyle({ animations: single });
  assert.equal(records.length, 1);
  assert.notEqual(records[0], single);
  assert.equal(JSON.stringify(records[0]), JSON.stringify(single));

  const nested = resolveAnimationRecordsForStyle({ animationStyle: { animations: [{ name: 'n', duration: 0.5 }] } });
  assert.equal(JSON.stringify(nested), '[{"name":"n","duration":0.5}]');

  assert.equal(resolveAnimationRecordsForStyle({ animations: [null] }), null);
  assert.equal(resolveAnimationRecordsForStyle({ animations: [[{ name: 'x' }]] }), null);
  assert.equal(resolveAnimationRecordsForStyle({ animations: 'fade' }), null);
  assert.equal(resolveAnimationRecordsForStyle({ animations: [] }), null);
  assert.equal(resolveAnimationRecordsForStyle({}), null);
  assert.equal(resolveAnimationRecordsForStyle(null), null);
});

test('kernel shorthand path still resolves through the bound value core adapter with play-state override', () => {
  const plain = resolveAnimationRecordsForStyle({ animation: 'spin 1s ease-in 0.2s 3 alternate forwards' });
  assert.equal(Array.isArray(plain), true);
  assert.equal(plain.length, 1);
  assert.equal(plain[0].name, 'spin');
  assert.equal(plain[0].direction, 'alternate');
  assert.equal(plain[0].fillMode, 'forwards');
  assert.equal(plain[0].playState, 'running');

  const paused = resolveAnimationRecordsForStyle({
    animation: 'spin 1s ease-in 0.2s 3 alternate forwards',
    animationPlayState: 'paused',
  });
  assert.equal(paused[0].playState, 'paused');
  assert.deepEqual(Object.keys(paused[0]), Object.keys(plain[0]));
  assert.notEqual(paused[0], plain[0]);
  assert.equal(plain[0].playState, 'running', 'previous result unaffected');
});

test('structured transition records keep field order/types and are fresh copies', () => {
  const items = [
    { property: 'opacity', duration: 0.25, delay: 0, timingFunction: 'ease' },
    { property: 'transform', duration: 0.5, delay: 0.1, timingFunction: 'linear' },
  ];
  const records = resolveTransitionRecordsForStyle({ transitions: items }, null);
  assert.equal(records.length, 2);
  assert.notEqual(records, items);
  assert.notEqual(records[0], items[0]);
  assert.equal(JSON.stringify(records[0]), JSON.stringify(items[0]));
  assert.equal(JSON.stringify(records[1]), JSON.stringify(items[1]));
  records[0].duration = 77;
  assert.equal(items[0].duration, 0.25);
  const again = resolveTransitionRecordsForStyle({ transitions: items }, null);
  assert.deepEqual(again, items);
  assert.notEqual(again, records);

  assert.deepEqual(resolveTransitionRecordsForStyle({ transitions: [] }, null), []);
  assert.deepEqual(
    resolveTransitionRecordsForStyle({ transitionStyle: { transitions: [{ property: 'opacity', duration: 0.2 }] } }, null),
    [{ property: 'opacity', duration: 0.2 }],
  );
});

test('transition shorthand decodes to fresh record list via bound kernel and invalid structured lists fall back', () => {
  const records = resolveTransitionRecordsForStyle({ transition: 'opacity 200ms linear 10ms, transform 0.5s' }, null);
  assert.equal(records.length, 2);
  assert.equal(JSON.stringify(Object.keys(records[0])), JSON.stringify(['property', 'duration', 'delay', 'timingFunction']));
  assert.equal(records[0].property, 'opacity');
  assert.ok(Math.abs(records[0].duration - 0.2) <= 1e-6);
  assert.ok(Math.abs(records[0].delay - 0.01) <= 1e-6);
  assert.equal(records[0].timingFunction, 'linear');
  assert.equal(records[1].property, 'transform');
  assert.ok(Math.abs(records[1].duration - 0.5) <= 1e-6);
  assert.notEqual(records[0], records[1]);

  const fallback = resolveTransitionRecordsForStyle(
    { transitions: [{ property: 'opacity', duration: 0.2 }, null], transition: 'opacity 1s linear' },
    null,
  );
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].property, 'opacity');
  assert.ok(Math.abs(fallback[0].duration - 1) <= 1e-6);
  assert.equal(resolveTransitionRecordsForStyle({ transitions: [{ property: 'opacity' }, null] }, null), null);
  assert.equal(resolveTransitionRecordsForStyle({ transition: 'not-a-transition !!!' }, null), null);
});

test('hasRunningAnimationRecord handles missing records without allocating or throwing', () => {
  assert.equal(hasRunningAnimationRecord({}, () => [], 0), false);
  assert.equal(hasRunningAnimationRecord(null, () => [], 0), false);
  assert.equal(hasRunningAnimationRecord({ animation: 'spin 1s linear infinite' }, () => null, 0), false);
  const frames = () => [
    { offset: 0, declarations: { opacity: '0' } },
    { offset: 1, declarations: { opacity: '1' } },
  ];
  assert.equal(hasRunningAnimationRecord({ animation: 'spin 1s linear infinite' }, frames, 100), true);
  assert.equal(hasRunningAnimationRecord({ animation: 'spin 1s linear infinite', animationPlayState: 'paused' }, frames, 100), false);
});
