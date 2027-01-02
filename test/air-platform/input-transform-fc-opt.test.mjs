import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

import {
  SUPPORTED_INPUT_TYPES,
  TOUCH_POINTER_ID_OFFSET,
  expandTouchChangedTouches,
  normalizePointerLike,
} from '../../src/air-platform/input-transform.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const MODULE_REL = 'src/air-platform/input-transform.mjs';
const SRC_URL = new URL(`../../${MODULE_REL}`, import.meta.url);
const RECT = { left: 10, top: 20, width: 320, height: 200 };

function loadDataModule(source, tag) {
  return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}#${tag}`);
}

function captureThrow(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected function to throw typed fail-closed error, but it returned a fallback value');
}

test('source obeys ADR-037: LF only, no node: imports, no swallow catches, unchanged exports vs BASE_SHA', async () => {
  const source = readFileSync(SRC_URL, 'utf8');
  assert.equal(source.includes('\r'), false, 'source must be pure LF');
  assert.equal(/from\s+['"]node:/.test(source), false, 'zero node: imports in src');
  assert.equal(/\brequire\s*\(/.test(source), false, 'no CommonJS require');
  assert.equal(/catch\s*\{/.test(source), false, 'bare catch without binding is forbidden');
  assert.equal(/catch\s*\([^)]*\)\s*\{\s*\}/.test(source), false, 'empty catch blocks are forbidden');

  const catchBlocks = source.match(/catch\s*\([^)]*\)\s*\{[\s\S]*?\n  \}/g) || [];
  assert.ok(catchBlocks.length > 0, 'typed catch wrappers with cause remain');
  for (const block of catchBlocks) {
    assert.ok(block.includes('throw '), `every catch block must throw fail-closed: ${block}`);
    assert.ok(block.includes('cause'), `every catch block must attach cause: ${block}`);
  }

  const baseSource = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_REL}`], { encoding: 'utf8' });
  assert.ok(baseSource.length > 1000, 'BASE_SHA resolves to baseline module');
  const [baseMod, curMod] = await Promise.all([
    loadDataModule(baseSource, 'base'),
    loadDataModule(source, 'current'),
  ]);
  assert.deepEqual(Object.keys(curMod).sort(), Object.keys(baseMod).sort());
  for (const key of Object.keys(baseMod)) {
    if (typeof baseMod[key] === 'function') {
      assert.equal(curMod[key].length, baseMod[key].length, `${key}.length unchanged`);
    } else {
      assert.deepEqual(curMod[key], baseMod[key], `${key} export value unchanged`);
    }
  }
  assert.equal(SUPPORTED_INPUT_TYPES.length, 14);
  assert.equal(TOUCH_POINTER_ID_OFFSET, 1000);
});

test('valid-input behavior matches BASE_SHA for pointer, mouse, touch, wheel, keyboard and expansion', async () => {
  const baseSource = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_REL}`], { encoding: 'utf8' });
  const baseMod = await loadDataModule(baseSource, 'parity-base');
  const events = [
    { type: 'pointerdown', clientX: 50, clientY: 70, button: 0, buttons: 1, pointerId: 7, pointerType: 'pen', timeStamp: 12 },
    { type: 'pointerup', clientX: 10, clientY: 20, pointerId: 3 },
    { type: 'mousedown', clientX: 15, clientY: 25, button: 2 },
    { type: 'wheel', clientX: 110, clientY: 120, deltaX: -2, deltaY: 40, deltaMode: 1, timeStamp: 33 },
    { type: 'keydown', key: 'KeyA', code: 'KeyA', ctrlKey: true, timeStamp: 5 },
    { type: 'touchstart', touches: [{ clientX: 30, clientY: 40, identifier: 2 }], changedTouches: [{ clientX: 30, clientY: 40, identifier: 2 }], timeStamp: 9 },
    { type: 'dblclick', clientX: 1, clientY: 2 },
  ];
  for (const ev of events) {
    assert.deepEqual(normalizePointerLike(ev, { canvasRect: RECT, now: 500 }), baseMod.normalizePointerLike(ev, { canvasRect: RECT, now: 500 }));
    assert.deepEqual(expandTouchChangedTouches(ev, { canvasRect: RECT, now: 500 }), baseMod.expandTouchChangedTouches(ev, { canvasRect: RECT, now: 500 }));
  }
});

test('mutation negative: throwing type and clientX getters throw typed errors with cause and never return null or default coords', () => {
  const typeBoom = new Error('type getter exploded');
  const typeEv = {
    get type() { throw typeBoom; },
  };
  const errType = captureThrow(() => normalizePointerLike(typeEv, { canvasRect: RECT }));
  assert.ok(errType instanceof TypeError);
  assert.equal(errType.code, 'INPUT_TRANSFORM_FIELD_READ_FAILED');
  assert.equal(errType.cause, typeBoom);
  assert.throws(() => normalizePointerLike(typeEv, { canvasRect: RECT }), (err) => (
    err instanceof TypeError && err.code === errType.code && err.cause === typeBoom
  ));

  const cxBoom = new Error('clientX getter exploded');
  const coordEv = {
    type: 'pointerdown',
    get clientX() { throw cxBoom; },
    clientY: 30,
    timeStamp: 7,
  };
  const errCoord = captureThrow(() => normalizePointerLike(coordEv, { canvasRect: RECT }));
  assert.ok(errCoord instanceof TypeError);
  assert.equal(errCoord.code, 'INPUT_TRANSFORM_FIELD_READ_FAILED');
  assert.equal(errCoord.cause, cxBoom);
  assert.equal(errCoord.message.includes('clientX'), true);
});

test('mutation negative: throwing now() and canvasRect getters throw typed errors with cause and never fall back to 0 timestamp or zero origin', () => {
  const nowBoom = new Error('now clock exploded');
  const errNow = captureThrow(() => normalizePointerLike(
    { type: 'pointerdown', clientX: 20, clientY: 30 },
    { canvasRect: RECT, now: () => { throw nowBoom; } },
  ));
  assert.ok(errNow instanceof TypeError);
  assert.equal(errNow.code, 'INPUT_TRANSFORM_NOW_FAILED');
  assert.equal(errNow.cause, nowBoom);

  const rectBoom = new Error('canvasRect getter exploded');
  const opts = { now: 99 };
  Object.defineProperty(opts, 'canvasRect', {
    get() { throw rectBoom; },
  });
  const errRect = captureThrow(() => normalizePointerLike(
    { type: 'pointerdown', clientX: 20, clientY: 30, timeStamp: 4 },
    opts,
  ));
  assert.ok(errRect instanceof TypeError);
  assert.equal(errRect.code, 'INPUT_TRANSFORM_FIELD_READ_FAILED');
  assert.equal(errRect.cause, rectBoom);
});

test('mutation negative: expandTouchChangedTouches propagates hostile length/touch getter errors and never falls back to rawEv single-event path', () => {
  const lenBoom = new Error('changedTouches.length exploded');
  const throwingList = {};
  Object.defineProperty(throwingList, 'length', { get() { throw lenBoom; } });
  const rawEv = {
    type: 'touchend',
    clientX: 40,
    clientY: 50,
    changedTouches: throwingList,
    timeStamp: 11,
  };
  const errLen = captureThrow(() => expandTouchChangedTouches(rawEv, { canvasRect: RECT }));
  assert.ok(errLen instanceof TypeError);
  assert.equal(errLen.code, 'INPUT_TRANSFORM_FIELD_READ_FAILED');
  assert.equal(errLen.cause, lenBoom);

  const touchBoom = new Error('touch.clientY exploded');
  const badTouch = { identifier: 3, clientX: 40 };
  Object.defineProperty(badTouch, 'clientY', { get() { throw touchBoom; } });
  const errTouch = captureThrow(() => expandTouchChangedTouches(
    { type: 'touchstart', changedTouches: [badTouch], timeStamp: 12 },
    { canvasRect: RECT },
  ));
  assert.ok(errTouch instanceof TypeError);
  assert.equal(errTouch.code, 'INPUT_TRANSFORM_FIELD_READ_FAILED');
  assert.equal(errTouch.cause, touchBoom);
});
