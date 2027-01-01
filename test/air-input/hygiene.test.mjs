import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = join(here, '..', '..', 'src', 'air-input');

function srcFiles() {
  return readdirSync(srcDir).filter((f) => f.endsWith('.mjs')).sort();
}

function stripCommentsAndStrings(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

test('air-input source has the expected module set, non-empty, LF-only line endings', () => {
  const files = srcFiles();
  assert.deepEqual(files, [
    'bridge.mjs', 'focus.mjs', 'geometry.mjs', 'hit-core-adapter.mjs', 'hit1-pack.mjs', 'transform.mjs',
  ]);
  for (const file of files) {
    const raw = readFileSync(join(srcDir, file), 'utf8');
    assert.ok(raw.length > 0, `${file} must not be empty`);
    assert.equal(raw.includes('\r'), false, `${file} must use LF line endings`);
    assert.ok(raw.endsWith('\n'), `${file} should end with a newline`);
  }
});

test('air-input source has zero node: imports, zero bare imports, no eval/new Function/require, no drive letters', () => {
  for (const file of srcFiles()) {
    const raw = readFileSync(join(srcDir, file), 'utf8');
    assert.doesNotMatch(raw, /\bfrom\s*['"]node:/, `${file}: no node: imports`);
    assert.doesNotMatch(raw, /import\s*\(\s*['"]node:/, `${file}: no dynamic node: imports`);
    assert.doesNotMatch(raw, /\brequire\s*\(/, `${file}: no require()`);
    assert.doesNotMatch(raw, /\beval\s*\(/, `${file}: no eval()`);
    assert.doesNotMatch(raw, /\bnew\s+Function\s*\(/, `${file}: no new Function()`);
    assert.doesNotMatch(raw, /process\.exit/, `${file}: must not exit the process`);
    assert.doesNotMatch(raw, /playwright/i, `${file}: must not reference playwright`);
    assert.doesNotMatch(raw, /[A-Za-z]:[\\/]/, `${file}: no drive-letter literal`);
    for (const m of raw.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const spec = m[1];
      const allowed = spec.startsWith('./')
        || spec.startsWith('../air-contracts/')
        || spec.startsWith('../air-kernel-core/')
        || spec.startsWith('../air-vnode/');
      assert.ok(allowed, `${file}: disallowed import specifier ${spec}`);
    }
    for (const m of raw.matchAll(/import\s*\(\s*['"]([^'"]+)['"]/g)) {
      assert.fail(`${file}: runtime sources must not use dynamic import(${m[1]})`);
    }
  }
});

test('air-input source references zero bare host globals', () => {
  const forbidden = [
    'window', 'document', 'navigator', 'performance', 'localStorage', 'sessionStorage',
    'HTMLElement', 'HTMLCanvasElement', 'WebGL2RenderingContext', 'ImageData', 'OffscreenCanvas',
    'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'elementFromPoint',
    'MutationObserver', 'customElements', 'TextEncoder', 'TextDecoder', 'AbortController', 'AbortSignal',
    'DOMParser', 'XMLHttpRequest', 'fetch', 'console', 'globalThis',
  ];
  for (const file of srcFiles()) {
    const raw = readFileSync(join(srcDir, file), 'utf8');
    const code = stripCommentsAndStrings(raw);
    for (const token of forbidden) {
      const re = new RegExp(`\\b${token}\\b`);
      assert.equal(re.test(code), false, `${file}: forbidden bare host global "${token}"`);
    }
  }
});

test('air-input concrete modules export the documented surface without side effects', async () => {
  const globalsBefore = new Set(Object.getOwnPropertyNames(globalThis));
  const mod = {
    ...(await import('../../src/air-input/bridge.mjs')),
    ...(await import('../../src/air-input/geometry.mjs')),
    ...(await import('../../src/air-input/transform.mjs')),
    ...(await import('../../src/air-input/hit1-pack.mjs')),
    ...(await import('../../src/air-input/hit-core-adapter.mjs')),
    ...(await import('../../src/air-input/focus.mjs')),
  };
  const expectedFunctions = [
    'createAirInputBridge',
    'createHitCoreAdapter',
    'validateHitCore',
    'packHit1',
    'defaultHitStyleOfNode',
    'defaultHitLayoutOf',
    'readHitStyleExclusion',
    'normalizeRect',
    'normalizeLayoutBox',
    'rectContainsPoint',
    'intersectRects',
    'normalizeViewport',
    'elementChainOf',
    'compareStackKeys',
    'finiteNumber',
    'normalizeTransformMatrix',
    'multiplyTransforms',
    'isIdentityTransform',
    'inverseTransform',
    'transformPoint',
    'inverseTransformPoint',
    'resolveTransformOrigin',
    'composeTransformMatrix',
    'transformRectAabb',
    'getHitRect',
    'resolveTransformRef',
    'readStyleTransform',
    'tabIndexAttribute',
    'isNaturallyFocusable',
    'tabIndexOf',
    'isFocusableElement',
    'isActivatableElement',
    'collectTabOrder',
    'nextTabTarget',
    'nearestFocusable',
  ];
  for (const name of expectedFunctions) {
    assert.equal(typeof mod[name], 'function', `missing exported function ${name}`);
  }
  for (const name of [
    'DEFAULT_CLICK_THRESHOLD_PX', 'DEFAULT_CLICK_INTERVAL_MS', 'COMPAT_MOUSE_POINTER_TYPES',
    'POINTER_EVENT_TYPES', 'MOUSE_EVENT_TYPES', 'TOUCH_EVENT_TYPES', 'TOUCH_TO_POINTER_MAP', 'BRIDGE_INPUT_TYPES',
    'IDENTITY_TRANSFORM', 'DEFAULT_TRANSFORM_ORIGIN', 'TRANSFORM_DETERMINANT_EPSILON',
  ]) {
    assert.ok(name in mod, `missing exported constant ${name}`);
  }
  assert.deepEqual([...mod.IDENTITY_TRANSFORM], [1, 0, 0, 1, 0, 0]);
  assert.deepEqual([...mod.DEFAULT_TRANSFORM_ORIGIN], [0.5, 0.5]);
  assert.equal(mod.DEFAULT_CLICK_THRESHOLD_PX, 4);
  assert.equal(mod.DEFAULT_CLICK_INTERVAL_MS, 500);
  assert.deepEqual([...mod.POINTER_EVENT_TYPES], ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']);
  assert.deepEqual([...mod.MOUSE_EVENT_TYPES], ['mousedown', 'mousemove', 'mouseup']);
  assert.deepEqual([...mod.TOUCH_EVENT_TYPES], ['touchstart', 'touchmove', 'touchend', 'touchcancel']);
  assert.deepEqual({ ...mod.TOUCH_TO_POINTER_MAP }, {
    touchstart: 'pointerdown', touchmove: 'pointermove', touchend: 'pointerup', touchcancel: 'pointercancel',
  });
  for (const type of [
    'pointerdown', 'pointermove', 'pointerup', 'pointercancel',
    'mousedown', 'mousemove', 'mouseup',
    'touchstart', 'touchmove', 'touchend', 'touchcancel',
    'wheel', 'keydown', 'keyup',
  ]) {
    assert.ok(mod.BRIDGE_INPUT_TYPES.includes(type), `BRIDGE_INPUT_TYPES missing ${type}`);
  }
  assert.deepEqual([...mod.COMPAT_MOUSE_POINTER_TYPES], ['mouse', 'pen']);
  for (const name of Object.getOwnPropertyNames(globalThis)) {
    if (!globalsBefore.has(name)) {
      assert.fail(`importing air-input added global ${name}`);
    }
  }
});

test('createAirInputBridge validates doc and returns the documented API surface', async () => {
  const { createAirInputBridge } = await import('../../src/air-input/bridge.mjs');
  const { createVirtualDocument } = await import('../../src/air-vnode/document.mjs');
  assert.throws(() => createAirInputBridge(), TypeError);
  assert.throws(() => createAirInputBridge({}), TypeError);
  assert.throws(() => createAirInputBridge({ doc: null }), TypeError);
  const doc = createVirtualDocument();
  const bridge = createAirInputBridge({ doc });
  for (const key of ['connect', 'disconnect', 'handleInput', 'getState', 'dispose']) {
    assert.equal(typeof bridge[key], 'function', `bridge.${key} must be a function`);
  }
  assert.equal(typeof bridge.setPointerCapture, 'function');
  assert.equal(typeof bridge.releasePointerCapture, 'function');
  assert.equal(typeof bridge.hasPointerCapture, 'function');
  const state = bridge.getState();
  assert.equal(state.connected, false);
  assert.equal(state.disposed, false);
  assert.deepEqual(state.viewport, { width: 0, height: 0, dpr: 1 });
  assert.equal(state.activeElement, doc.body);
  assert.equal(state.hovered, null);
  assert.equal(state.lastHit, null);
  assert.deepEqual(state.pointers, []);
  assert.deepEqual(state.captures, []);
  assert.equal(bridge.handleInput(null), false);
  assert.throws(() => bridge.connect(), TypeError, 'connect without platform.onInput throws');
});

test('bridge.mjs documents the mouse/pointer dual dispatch, touch mapping and capture policies', () => {
  const text = readFileSync(join(srcDir, 'bridge.mjs'), 'utf8');
  assert.match(text, /指针事件是主通道/);
  assert.match(text, /compatMouse/);
  assert.match(text, /touchstart\/touchmove\/touchend\/touchcancel/);
  assert.match(text, /setPointerCapture/);
  assert.match(text, /clickThresholdPx/);
  assert.match(text, /viewportToDocument/);
  assert.match(text, /DIRTY\.PSEUDO_CLASS/);
});
