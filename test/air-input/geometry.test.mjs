import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compareStackKeys,
  elementChainOf,
  finiteNumber,
  intersectRects,
  normalizeLayoutBox,
  normalizeRect,
  normalizeViewport,
  rectContainsPoint,
} from '../../src/air-input/index.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import {
  DISPLAY, POINTER_EVENTS, STYLE_U32, VISIBILITY, createStyleRecord, writeStyleI32, writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { readStyleInfo } from '../../src/air-input/hit-test.mjs';

test('finiteNumber accepts only finite numbers', () => {
  assert.equal(finiteNumber(3), 3);
  assert.equal(finiteNumber(-0.5), -0.5);
  assert.equal(finiteNumber(NaN), null);
  assert.equal(finiteNumber(Infinity), null);
  assert.equal(finiteNumber('3'), null);
  assert.equal(finiteNumber(undefined), null);
});

test('normalizeRect accepts DOMRect, air-layout w/h, tuple and edge-only inputs', () => {
  assert.deepEqual(normalizeRect({ x: 1, y: 2, width: 3, height: 4 }), { x: 1, y: 2, width: 3, height: 4 });
  assert.deepEqual(normalizeRect({ x: 1, y: 2, w: 3, h: 4 }), { x: 1, y: 2, width: 3, height: 4 });
  assert.deepEqual(normalizeRect({ left: 5, top: 6, width: 7, height: 8 }), { x: 5, y: 6, width: 7, height: 8 });
  assert.deepEqual(normalizeRect({ left: 5, top: 6, right: 15, bottom: 26 }), { x: 5, y: 6, width: 10, height: 20 });
  assert.deepEqual(normalizeRect([5, 6, 7, 8]), { x: 5, y: 6, width: 7, height: 8 });
  assert.deepEqual(normalizeRect({ x: 0, y: 0, w: 0, h: 0 }), { x: 0, y: 0, width: 0, height: 0 });
});

test('normalizeRect rejects malformed, negative and non-object inputs', () => {
  assert.equal(normalizeRect(null), null);
  assert.equal(normalizeRect(undefined), null);
  assert.equal(normalizeRect('10,20'), null);
  assert.equal(normalizeRect([1, 2, 3]), null);
  assert.equal(normalizeRect({ x: 0, y: 0, width: -1, height: 4 }), null);
  assert.equal(normalizeRect({ x: 0, y: 0, width: NaN, height: 4 }), null);
  assert.equal(normalizeRect({ x: 0, y: 0 }), null);
  assert.equal(normalizeRect({ left: 0, top: 0, right: 5 }), null);
});

test('normalizeLayoutBox carries clipRect from clipRect/clip aliases and keeps w/h shape', () => {
  const a = normalizeLayoutBox({ x: 1, y: 2, w: 30, h: 40, clipRect: [0, 0, 10, 20] });
  assert.deepEqual(a, { x: 1, y: 2, width: 30, height: 40, clipRect: { x: 0, y: 0, width: 10, height: 20 } });
  const b = normalizeLayoutBox({ x: 1, y: 2, width: 30, height: 40, clipRect: { x: 5, y: 6, width: 7, height: 8 } });
  assert.deepEqual(b.clipRect, { x: 5, y: 6, width: 7, height: 8 });
  const c = normalizeLayoutBox({ x: 1, y: 2, width: 30, height: 40, clip: [1, 2, 3, 4] });
  assert.deepEqual(c.clipRect, { x: 1, y: 2, width: 3, height: 4 });
  const d = normalizeLayoutBox([1, 2, 3, 4]);
  assert.equal(d.clipRect, null);
  assert.equal(normalizeLayoutBox({ x: 0, y: 0, width: NaN, height: 1 }), null);
});

test('rectContainsPoint is half-open and rejects empty rects', () => {
  const r = { x: 10, y: 20, width: 100, height: 50 };
  assert.equal(rectContainsPoint(r, 10, 20), true);
  assert.equal(rectContainsPoint(r, 109.999, 69.999), true);
  assert.equal(rectContainsPoint(r, 110, 20), false);
  assert.equal(rectContainsPoint(r, 10, 70), false);
  assert.equal(rectContainsPoint(r, 9.999, 20), false);
  assert.equal(rectContainsPoint({ x: 0, y: 0, width: 0, height: 10 }, 0, 5), false);
  assert.equal(rectContainsPoint({ x: 0, y: 0, width: 10, height: 0 }, 5, 0), false);
  assert.equal(rectContainsPoint(null, 0, 0), false);
  assert.equal(rectContainsPoint(r, NaN, 20), false);
});

test('intersectRects returns overlap, null on empty intersection, passes through nulls', () => {
  const a = { x: 0, y: 0, width: 100, height: 100 };
  const b = { x: 50, y: 25, width: 100, height: 100 };
  assert.deepEqual(intersectRects(a, b), { x: 50, y: 25, width: 50, height: 75 });
  assert.equal(intersectRects(a, { x: 200, y: 0, width: 10, height: 10 }), null);
  assert.equal(intersectRects(a, { x: 100, y: 0, width: 10, height: 10 }), null);
  assert.equal(intersectRects(a, { x: 0, y: 100, width: 10, height: 10 }), null);
  assert.equal(intersectRects(a, null), a);
  assert.equal(intersectRects(null, b), b);
  assert.equal(intersectRects(null, null), null);
});

test('normalizeViewport sanitizes defaults and supports innerWidth/devicePixelRatio aliases', () => {
  assert.deepEqual(normalizeViewport(null), { width: 0, height: 0, dpr: 1 });
  assert.deepEqual(normalizeViewport({ width: 800, height: 600, dpr: 2 }), { width: 800, height: 600, dpr: 2 });
  assert.deepEqual(normalizeViewport({ innerWidth: 320, innerHeight: 240, devicePixelRatio: 3 }), { width: 320, height: 240, dpr: 3 });
  assert.deepEqual(normalizeViewport({ width: -5, height: NaN, dpr: 0 }), { width: 0, height: 0, dpr: 1 });
  assert.deepEqual(normalizeViewport({ width: 10, height: 20, dpr: -2 }), { width: 10, height: 20, dpr: 1 });
});

test('elementChainOf walks elements to the top element and stops at document', () => {
  const d = createVirtualDocument();
  const outer = d.createElement('div');
  const inner = d.createElement('span');
  const text = d.createTextNode('hi');
  outer.appendChild(inner);
  inner.appendChild(text);
  d.body.appendChild(outer);
  assert.deepEqual(elementChainOf(inner), [inner, outer, d.body, d.documentElement]);
  assert.deepEqual(elementChainOf(outer), [outer, d.body, d.documentElement]);
  assert.deepEqual(elementChainOf(text), []);
  assert.deepEqual(elementChainOf(d), []);
  assert.deepEqual(elementChainOf(null), []);
});

test('compareStackKeys compares lexicographically with longer-prefix-wins', () => {
  assert.equal(compareStackKeys([2, 0, 1], [2, 0, 1]), 0);
  assert.equal(compareStackKeys([2, 5, 1], [2, 3, 9]), 1);
  assert.equal(compareStackKeys([1, 0, 9], [2, 0, 1]), -1);
  assert.equal(compareStackKeys([2, 0, 1, 1, 0, 2], [2, 0, 1]), 1);
  assert.equal(compareStackKeys([], [1, 0, 1]), -1);
  assert.equal(compareStackKeys(null, []), 0);
});

test('readStyleInfo handles CSS-style objects with camel/kebab keys and global keywords', () => {
  assert.deepEqual(readStyleInfo(null), { displayNone: false, visibilityHidden: false, pointerEventsNone: false, zIndex: 0, effectiveZ: 0, stackingContext: false });
  assert.deepEqual(
    readStyleInfo({ display: 'none', visibility: 'hidden', pointerEvents: 'none', zIndex: '7' }),
    { displayNone: true, visibilityHidden: true, pointerEventsNone: true, zIndex: 7, effectiveZ: 7, stackingContext: true },
  );
  assert.deepEqual(
    readStyleInfo({ 'pointer-events': 'none', 'z-index': '-3', visibility: 'collapse', display: 'block' }),
    { displayNone: false, visibilityHidden: true, pointerEventsNone: true, zIndex: -3, effectiveZ: -3, stackingContext: true },
  );
  assert.deepEqual(
    readStyleInfo({ display: 'block', visibility: 'visible', pointerEvents: 0, zIndex: 'auto' }),
    { displayNone: false, visibilityHidden: false, pointerEventsNone: false, zIndex: 0, effectiveZ: 0, stackingContext: false },
  );
  assert.deepEqual(
    readStyleInfo({ display: 'NONE', zIndex: 2.9 }),
    { displayNone: true, visibilityHidden: false, pointerEventsNone: false, zIndex: 2, effectiveZ: 2, stackingContext: true },
  );
});

test('readStyleInfo handles numeric style-contract enums and 80-word StyleRecords', () => {
  assert.deepEqual(
    readStyleInfo({ display: DISPLAY.NONE, visibility: VISIBILITY.HIDDEN, pointerEvents: POINTER_EVENTS.NONE, zIndex: 4 }),
    { displayNone: true, visibilityHidden: true, pointerEventsNone: true, zIndex: 4, effectiveZ: 4, stackingContext: true },
  );
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.DISPLAY, DISPLAY.NONE);
  writeStyleU32(rec, STYLE_U32.VISIBILITY, VISIBILITY.HIDDEN);
  writeStyleU32(rec, STYLE_U32.POINTER_EVENTS, POINTER_EVENTS.NONE);
  writeStyleI32(rec, STYLE_U32.Z_INDEX, -6);
  assert.deepEqual(readStyleInfo(rec), {
    displayNone: true, visibilityHidden: true, pointerEventsNone: true, zIndex: -6, effectiveZ: -6, stackingContext: true,
  });
  const defaults = createStyleRecord();
  assert.deepEqual(readStyleInfo(defaults), {
    displayNone: false, visibilityHidden: false, pointerEventsNone: false, zIndex: 0, effectiveZ: 0, stackingContext: false,
  });
  assert.deepEqual(readStyleInfo(defaults.buffer), {
    displayNone: false, visibilityHidden: false, pointerEventsNone: false, zIndex: 0, effectiveZ: 0, stackingContext: false,
  });
  assert.deepEqual(readStyleInfo(new Uint32Array(79)), {
    displayNone: false, visibilityHidden: false, pointerEventsNone: false, zIndex: 0, effectiveZ: 0, stackingContext: false,
  });
});
