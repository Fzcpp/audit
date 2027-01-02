import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { CANVAS_HOST_ERROR_CODES as CODES } from '../../src/air-canvas-host/errors.mjs';
import {
  createFakeHostCanvasFactory,
  createVirtualCanvasElement,
} from './helpers.mjs';
import { VirtualDocument } from '../../src/air-vnode/document.mjs';

// M601 G4: attribute parsing mirrors the air-vnode unsigned-long reflection
// (leading whitespace skipped, leading digit run parsed). One fresh backend
// per case so each backing size is directly observable.
function backingSizeForWidthAttr(rawWidth, { height = 10, propWidth = 300 } = {}) {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: propWidth, height });
  el.setAttribute('width', rawWidth);
  backend.getContext(el, '2d');
  return factory.created[0].width;
}

test('M601 G4 attribute digit-run parsing matches the vnode reflection', () => {
  assert.equal(backingSizeForWidthAttr('1e3'), 1, '"1e3" reads the leading digit run, not Number() 1000');
  assert.equal(backingSizeForWidthAttr('0x20'), 1, '"0x20" reads leading 0, clamped to 1px backing');
  assert.equal(backingSizeForWidthAttr('42px'), 42, '"42px" reads 42 like the element width getter (was 300)');
  assert.equal(backingSizeForWidthAttr(' 42 '), 42, 'leading whitespace is skipped');
  assert.equal(backingSizeForWidthAttr('42.9'), 42, 'fractional text floors through the digit run');
  assert.equal(backingSizeForWidthAttr('007'), 7, 'leading zeros parse');
  assert.equal(backingSizeForWidthAttr('3.5e1'), 3, '"3.5e1" reads leading digit run 3');
  assert.equal(backingSizeForWidthAttr('640'), 640, 'canonical integer attributes are unchanged');
});

// Plain-object element (no reflected getter): attribute and property are
// independent, so fall-through semantics are directly observable.
function backingWidthForPlain(attrValue, propWidth) {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = {
    tagName: 'CANVAS',
    width: propWidth,
    height: 10,
    attributes: new Map([['width', attrValue], ['height', '10']]),
    getContext() { return null; },
  };
  backend.getContext(el, '2d');
  return factory.created[0].width;
}

test('M601 G4 attributes without a leading digit fall through to property then default', () => {
  assert.equal(backingWidthForPlain('-5', 123), 123, 'negative text has no digit run: property wins');
  assert.equal(backingWidthForPlain('+42', 123), 123, 'signed text has no leading digit: property wins');
  assert.equal(backingWidthForPlain('  ', 123), 123, 'whitespace-only falls through (was a silent 1px clamp)');
  assert.equal(backingWidthForPlain('abc', 123), 123, 'junk attribute falls through to the property');
  assert.equal(backingWidthForPlain('', 123), 123, 'empty attribute falls through');
  assert.equal(backingWidthForPlain('abc', undefined), 300, 'no digit run and no property: 300 default');
});

test('M601 G4 backend backing agrees with the real air-vnode VElement width getter', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory, adoptHostCanvasElement: true });
  const doc = new VirtualDocument(null, { canvasBackend: backend });
  for (const raw of ['1e3', '0x20', '42px', ' 42 ', '-5', '640']) {
    const el = doc.createElement('canvas');
    el.setAttribute('width', raw);
    el.setAttribute('height', '10');
    backend.getContext(el, '2d');
    const host = backend.getHostCanvas(el);
    assert.equal(host.width, Math.max(1, el.width), `attr ${JSON.stringify(raw)}: backing matches VElement reflection`);
    assert.notEqual(host, el, 'VElement canvas mints via factory, never adopted');
  }
});

test('M601 G4 "0x20" zero clamp is observable via zeroClampedSyncs', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 10, height: 10 });
  el.setAttribute('width', '0x20');
  backend.getContext(el, '2d');
  assert.equal(factory.created[0].width, 1);
  assert.ok(backend.getStats().zeroClampedSyncs >= 1, 'digit-run 0 clamp is counted');
});

// M601 G8: opt-in maxCanvasSize cap.
test('M601 G8 over-cap create throws SIZE_EXCEEDED before minting', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory, maxCanvasSize: 64 });
  const el = createVirtualCanvasElement({ width: 500, height: 10 });
  assert.throws(
    () => backend.getContext(el, '2d'),
    (err) => err.code === CODES.SIZE_EXCEEDED && err.details.width === 500 && err.details.maxSize === 64,
  );
  assert.equal(factory.created.length, 0, 'no backing minted for an over-cap request');
  assert.equal(backend.getStats().errors, 1);
});

test('M601 G8 cap allows sizes at the limit and is per-axis', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory, maxCanvasSize: 64 });
  const el = createVirtualCanvasElement({ width: 64, height: 64 });
  backend.getContext(el, '2d');
  assert.equal(factory.created[0].width, 64);
  el.setAttribute('height', '65');
  assert.throws(() => backend.getContext(el, '2d'), (err) => err.code === CODES.SIZE_EXCEEDED);
  assert.equal(factory.created[0].height, 64, 'previous size untouched after rejected resize');
});

test('M601 G8 default (no cap) still allows huge attributes byte-identically', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 100000, height: 100000 });
  backend.getContext(el, '2d');
  assert.equal(factory.created[0].width, 100000);
  assert.equal(factory.created[0].height, 100000);
});

test('M601 G8 cap rejects lazy resize paths: syncElement and toDataURL', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory, maxCanvasSize: 100 });
  const el = createVirtualCanvasElement({ width: 50, height: 50 });
  backend.getContext(el, '2d');
  const v1 = backend.getDirtyVersion(el);
  el.setAttribute('width', '500');
  assert.throws(() => backend.syncElement(el), (err) => err.code === CODES.SIZE_EXCEEDED);
  assert.equal(factory.created[0].width, 50, 'backing keeps the previous size');
  const stats = backend.getStats();
  assert.equal(stats.sizeSyncs, 0, 'rejected sync records no size sync');
  assert.throws(() => backend.getDirtyVersion(el), (err) => err.code === CODES.SIZE_EXCEEDED);
  assert.equal(backend.getStats().sizeSyncs, 0, 'rejected version read records no size sync');
  assert.throws(() => backend.toDataURL(el), (err) => err.code === CODES.SIZE_EXCEEDED);
});

test('M601 G8 cap applies to the adopted-canvas path too', () => {
  const backend = createCanvasBackend({ env: {}, adoptHostCanvasElement: true, maxCanvasSize: 32 });
  const attrs = new Map([['width', '200'], ['height', '100']]);
  const el = {
    tagName: 'CANVAS',
    ownerDocument: { nodeType: 9 },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    setAttribute(name, value) { attrs.set(name, String(value)); },
    get width() { return Number(attrs.get('width')); },
    set width(v) { attrs.set('width', String(v)); },
    get height() { return Number(attrs.get('height')); },
    set height(v) { attrs.set('height', String(v)); },
    getContext() { return { canvas: el, fillRect() {} }; },
  };
  assert.throws(() => backend.getContext(el, '2d'), (err) => err.code === CODES.SIZE_EXCEEDED);
  assert.equal(backend.getStats().hostCanvasesCreated, 0, 'over-cap element is not adopted');
});

test('M601 G8 invalid maxCanvasSize throws INVALID_OPTIONS at creation', () => {
  for (const bad of [0, -1, NaN, Infinity, 'abc']) {
    assert.throws(
      () => createCanvasBackend({ createHostCanvas: createFakeHostCanvasFactory(), maxCanvasSize: bad }),
      (err) => err.code === CODES.INVALID_OPTIONS,
      `maxCanvasSize ${String(bad)} rejected`,
    );
  }
  assert.doesNotThrow(() => createCanvasBackend({ maxCanvasSize: null }));
  assert.doesNotThrow(() => createCanvasBackend({ maxCanvasSize: undefined }));
});

// ADR-037: getDirtyVersion fails closed with typed SIZE_SYNC_FAILED when sync-on-read fails.
test('M601 R1 getDirtyVersion throws typed SIZE_SYNC_FAILED when the backing setter throws', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 100, height: 50 });
  backend.getContext(el, '2d');
  backend.getDirtyVersion(el);
  const host = factory.created[0];
  const rootCause = new Error('frozen backing');
  Object.defineProperty(host, 'width', {
    configurable: true,
    get() { return 100; },
    set() { throw rootCause; },
  });
  el.setAttribute('width', '400');
  assert.throws(() => backend.getDirtyVersion(el), (err) => err.code === CODES.SIZE_SYNC_FAILED && err.cause === rootCause);
  assert.throws(() => backend.syncElement(el), (err) => err.code === CODES.SIZE_SYNC_FAILED);
});

// Edge matrix: null/undefined/empty/duplicate inputs stay safe.
test('M601 edge: null/undefined/empty reads and emoji-free duplicate inputs', () => {
  const backend = createCanvasBackend({ env: {} });
  assert.equal(backend.getDirtyVersion(null), null);
  assert.equal(backend.getDirtyVersion(undefined), null);
  assert.equal(backend.getDirtyVersion(''), null);
  assert.equal(backend.getDirtyVersion(0), null);
  assert.equal(backend.markDirty(null), false);
  assert.equal(backend.release(undefined), false);
  assert.equal(backend.getHostCanvas(null), null);

  const factory = createFakeHostCanvasFactory();
  const capped = createCanvasBackend({ createHostCanvas: factory, maxCanvasSize: 4096 });
  const el = createVirtualCanvasElement({ width: 0, height: 0 });
  capped.getContext(el, '2d');
  capped.getContext(el, '2d');
  assert.equal(capped.getStats().zeroClampedSyncs >= 1, true);
  assert.throws(() => capped.getContext(null, '2d'), (err) => err.code === CODES.INVALID_ELEMENT);
  capped.dispose();
  capped.dispose();
  assert.equal(capped.getStats().disposed, true, 'idempotent dispose');
});

// Perf guard: cap check stays O(1) per call; 1500 elements, repeated reads.
test('M601 perf: 1500 elements with cap enabled keep version reads linear', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory, maxCanvasSize: 4096 });
  const els = [];
  for (let i = 0; i < 1500; i += 1) {
    const el = createVirtualCanvasElement({ width: 10 + (i % 97), height: 10 });
    els.push(el);
    backend.getContext(el, '2d');
  }
  const started = Date.now();
  let sum = 0;
  for (let round = 0; round < 4; round += 1) {
    for (const el of els) sum += backend.getDirtyVersion(el);
  }
  const elapsed = Date.now() - started;
  assert.ok(sum > 0);
  assert.ok(elapsed < 3000, `6000 capped version reads over 1500 elements took ${elapsed}ms`);
  assert.equal(backend.getStats().trackedElements, 1500);
});
