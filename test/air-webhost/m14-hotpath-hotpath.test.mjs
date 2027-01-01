/**
 * M14 host-shim-hotpath (webhost side): storage ownKeys fast path and
 * console formatting single-pass keep their observable contracts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStorage } from '../../src/air-webhost/storage.mjs';
import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { formatConsoleArgs } from '../../src/air-webhost/console.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

test('M14 storage Object.keys returns stored names in insertion order (builtins follow)', () => {
  const s = createMemoryStorage();
  s.setItem('zeta', '1');
  s.setItem('alpha', '2');
  s.setItem('mid', '3');
  // Contract (storage-spec): stored keys come first, builtin surface after.
  assert.deepEqual(Object.keys(s).slice(0, 3), ['zeta', 'alpha', 'mid']);
  assert.equal(Object.keys(s).includes('getItem'), true);
  assert.equal(Object.keys(s).includes('length'), true);
  s.setItem('alpha', '2b');
  assert.deepEqual(Object.keys(s).slice(0, 3), ['zeta', 'alpha', 'mid']);
  assert.equal(s.getItem('alpha'), '2b');
  s.removeItem('zeta');
  assert.deepEqual(Object.keys(s).slice(0, 2), ['alpha', 'mid']);
  assert.equal(Object.keys(s).includes('zeta'), false);
  assert.equal(s.length, 2);
  assert.equal(s.key(0), 'alpha');
  assert.equal(s.key(1), 'mid');
  assert.equal(s.key(2), null);
});

test('M14 storage named access shadowing builtins still resolves to the store', () => {
  const s = createMemoryStorage();
  s.length; // builtin read stays numeric
  assert.equal(typeof s.length, 'number');
  s.custom = 'v';
  assert.equal(s.custom, 'v');
  assert.equal(s.getItem('custom'), 'v');
  assert.ok('custom' in s);
  delete s.custom;
  assert.equal(s.getItem('custom'), null);
  assert.equal('custom' in s, false);
});

test('M14 formatConsoleArgs non-format first argument joins inspected args with spaces', () => {
  assert.equal(formatConsoleArgs([]), '');
  assert.equal(formatConsoleArgs([42, 'x', true]), '42 x true');
  assert.equal(formatConsoleArgs([null, undefined]), 'null undefined');
  assert.equal(formatConsoleArgs([{ a: 1 }]), '{ a: 1 }');
  assert.equal(formatConsoleArgs(['%s=%d', 'hp', 7]), 'hp=7');
  assert.equal(formatConsoleArgs(['plain']), 'plain');
});

test('M14 host resize with equal safe-area insets (fresh objects) stays a no-op', () => {
  const doc = createVirtualDocument();
  const host = createAirWebHost({
    doc,
    viewport: { width: 800, height: 600, dpr: 2, safeArea: { top: 0, right: 0, bottom: 0, left: 0 } },
  });
  let resizes = 0;
  host.window.addEventListener('resize', () => { resizes += 1; });
  host.resize({ width: 800, height: 600, dpr: 2, safeArea: { top: 0, right: 0, bottom: 0, left: 0 } });
  assert.equal(resizes, 0);
  host.resize({ width: 801, height: 600, dpr: 2, safeArea: { top: 0, right: 0, bottom: 0, left: 0 } });
  assert.equal(resizes, 1);
  assert.equal(host.window.innerWidth, 801);
  host.resize({ width: 801, height: 600, dpr: 2, safeArea: { top: 1, right: 0, bottom: 0, left: 0 } });
  assert.equal(resizes, 2);
});

test('M14 r2 storage exposes no own symbols (ownKeys fast path has no deletable surface)', () => {
  const s = createMemoryStorage();
  s.setItem('alpha', '1');
  s.setItem('beta', '2');
  assert.deepEqual(Object.getOwnPropertySymbols(s), []);
  assert.equal(Reflect.ownKeys(s).some((k) => typeof k === 'symbol'), false);
  // Even if a caller hunts for symbols to delete, enumeration stays intact.
  for (const sym of Object.getOwnPropertySymbols(s)) delete s[sym];
  assert.deepEqual(Object.keys(s).slice(0, 2), ['alpha', 'beta']);
});

test('M14 r2 host resize fires when nested viewport key set changes (undefined-valued key)', () => {
  const doc = createVirtualDocument();
  const host = createAirWebHost({
    doc,
    viewport: { width: 800, height: 600, dpr: 2, viewport: { a: undefined } },
  });
  let resizes = 0;
  host.window.addEventListener('resize', () => { resizes += 1; });
  host.resize({ width: 800, height: 600, dpr: 2, viewport: { b: 1 } });
  assert.equal(resizes, 1);
  host.resize({ width: 800, height: 600, dpr: 2, viewport: { b: 1 } });
  assert.equal(resizes, 1);
});

test('M14 r2 host resize treats reordered-but-equal plain safeArea as no change', () => {
  const doc = createVirtualDocument();
  const host = createAirWebHost({
    doc,
    viewport: { width: 800, height: 600, dpr: 2, safeArea: { top: 0, left: 1 } },
  });
  let resizes = 0;
  host.window.addEventListener('resize', () => { resizes += 1; });
  host.resize({ width: 800, height: 600, dpr: 2, safeArea: { left: 1, top: 0 } });
  assert.equal(resizes, 0);
  host.resize({ width: 800, height: 600, dpr: 2, safeArea: { left: 1, top: 2 } });
  assert.equal(resizes, 1);
});

test('M14 r2 host resize detects non-plain field values via JSON fallback (Date)', () => {
  const doc = createVirtualDocument();
  const host = createAirWebHost({
    doc,
    viewport: { width: 800, height: 600, dpr: 2, safeArea: new Date(1) },
  });
  let resizes = 0;
  host.window.addEventListener('resize', () => { resizes += 1; });
  host.resize({ width: 800, height: 600, dpr: 2, safeArea: new Date(2) });
  assert.equal(resizes, 1);
});

test('M14 host getViewport copy is isolated from internal state', () => {
  const doc = createVirtualDocument();
  const host = createAirWebHost({ doc, viewport: { width: 320, height: 480, dpr: 1 } });
  const copy = host.getViewport();
  copy.width = 9999;
  assert.equal(host.window.innerWidth, 320);
  assert.equal(host.getViewport().width, 320);
});
