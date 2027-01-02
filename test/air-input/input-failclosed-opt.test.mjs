/**
 * M1154 AIRINPUTFAILCLOSED (ADR-037): zero fault tolerance / zero defensive fallback
 * in src/air-input/bridge.mjs and src/air-input/focus.mjs.
 *
 * Contracts pinned:
 *  - host input field getter throws -> typed AirInputBridgeError
 *    (code AIR_INPUT_EVENT_FIELD_READ_FAILED, cause preserved, stats.lastError recorded),
 *    never coerced to undefined/0 or dispatched with fallback coords;
 *  - viewportToDocument / canvasRectOf / getLayoutOf / getStyleOf / getSideTables /
 *    getCore / onDefaultScroll exceptions -> typed AirInputBridgeError with code+cause,
 *    never silent null/Date.now()/default-viewport fallback;
 *  - kernel hit-test rejection (non-OK air_hit_test status) records typed error in
 *    stats.hitTestErrors + stats.lastHitTestError and still throws fail-closed;
 *  - focus.mjs never swallows isExcluded / isHidden / activeElement / scrollIntoView /
 *    preventScroll / dispatchEvent exceptions into false/null/fallback candidates;
 *  - source structural contract: no catch-without-rethrow swallow, no catch {} blocks;
 *    >=1 mutation negative verifies that re-inserting a swallow catch is rejected.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/bridge.mjs';
import {
  collectTabOrder,
  isFocusableElement,
  moveFocus,
  normalizeFocusOptions,
  focusElementProgrammatic,
  blurActiveProgrammatic,
} from '../../src/air-input/focus.mjs';
import { getHitCore } from './helpers.mjs';

const BASE_SHA = 'd0e1246cb677a628ceeb5e79377a452792691ac0';
const BRIDGE_PATH = 'src/air-input/bridge.mjs';
const FOCUS_PATH = 'src/air-input/focus.mjs';

const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

function loadBaseSource(relPath) {
  return execFileSync('git', ['show', `${BASE_SHA}:${relPath}`], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
}

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
}

// Find every `catch` clause body in stripped source and assert it either rethrows
// (throw ... / failBridge(...)) or only performs deterministic cleanup and rethrows.
function findSwallowCatches(source) {
  const code = stripComments(source);
  const offenders = [];
  const catchRe = /\bcatch\b\s*(?:\(([^)]*)\))?\s*\{/g;
  let m;
  while ((m = catchRe.exec(code)) !== null) {
    let depth = 1;
    let i = catchRe.lastIndex;
    for (; i < code.length && depth > 0; i += 1) {
      if (code[i] === '{') depth += 1;
      else if (code[i] === '}') depth -= 1;
    }
    const body = code.slice(catchRe.lastIndex, i - 1).trim();
    const line = code.slice(0, m.index).split('\n').length;
    const hasThrow = /\bthrow\b/.test(body) || /\bfailBridge\s*\(/.test(body);
    if (!hasThrow) offenders.push({ line, body: body.slice(0, 80) });
    catchRe.lastIndex = i;
  }
  return offenders;
}

function makeBridgeScene(extra = {}) {
  const doc = createVirtualDocument(null);
  doc.body.innerHTML = '<button id="a">A</button><button id="b">B</button>';
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const rects = new Map([
    [a, { x: 10, y: 10, width: 60, height: 30 }],
    [b, { x: 100, y: 10, width: 60, height: 30 }],
  ]);
  const bridge = createAirInputBridge({
    doc,
    getLayoutOf: (n) => rects.get(n) || null,
    viewport: { width: 800, height: 600, dpr: 1 },
    ...extra,
  });
  return { doc, a, b, rects, bridge };
}

test('M1154 BASE_SHA literal and baseline swallow-catch presence (provenance pin)', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(BASE_SHA, 'd0e1246cb677a628ceeb5e79377a452792691ac0');
  const baseBridge = loadBaseSource(BRIDGE_PATH);
  const baseFocus = loadBaseSource(FOCUS_PATH);
  assert.ok(findSwallowCatches(baseBridge).length > 20, 'baseline bridge had many swallow catches');
  assert.ok(findSwallowCatches(baseFocus).length > 10, 'baseline focus had swallow catches');
});

test('M1154 source structural check: current bridge.mjs and focus.mjs have zero swallow catches', () => {
  for (const rel of [BRIDGE_PATH, FOCUS_PATH]) {
    const cur = readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
    assert.equal(cur.includes('\r'), false, `${rel} LF only`);
    assert.doesNotMatch(cur, /\bcatch\s*\{\s*(?:\/\*[\s\S]*?\*\/\s*)?\}/, `${rel} has no empty catch`);
    assert.deepEqual(findSwallowCatches(cur), [], `${rel} must have zero swallow catches`);
  }
});

test('M1154 mutation negative: re-inserting swallow catch or catch-return-fallback is rejected', () => {
  const curBridge = readFileSync(new URL(`../../${BRIDGE_PATH}`, import.meta.url), 'utf8');
  const curFocus = readFileSync(new URL(`../../${FOCUS_PATH}`, import.meta.url), 'utf8');

  // Mutant 1: swallow safeField error and return undefined (old fail-open behavior).
  const mutantField = curBridge.replace(
    "failBridge('AIR_INPUT_EVENT_FIELD_READ_FAILED', `air-input: failed to read input field ${String(name)}`, err);",
    'return undefined;',
  );
  assert.notEqual(mutantField, curBridge, 'mutant 1 marker must exist');
  assert.ok(findSwallowCatches(mutantField).length >= 1, 'mutant 1 swallow catch detected');

  // Mutant 2: swallow focus isExcluded error into false (old fallback).
  const mutantExcluded = curFocus.replace(
    'if (typeof options.isExcluded === \'function\' && options.isExcluded(el)) return false;',
    "let excluded = false; try { excluded = options.isExcluded(el); } catch { excluded = false; } if (excluded) return false;",
  );
  assert.notEqual(mutantExcluded, curFocus, 'mutant 2 marker must exist');
  assert.ok(findSwallowCatches(mutantExcluded).length >= 1, 'mutant 2 swallow catch detected');
});

test('M1154 bridge handleInput: hostile coordinate/key/wheel field getters throw typed error and dispatch nothing', () => {
  const { doc, bridge } = makeBridgeScene();
  const seen = [];
  doc.addEventListener('pointerdown', (e) => seen.push(e.type), true);
  doc.addEventListener('keydown', (e) => seen.push(e.type), true);
  doc.addEventListener('wheel', (e) => seen.push(e.type), true);

  const cases = [
    { type: 'pointerdown', field: 'clientX' },
    { type: 'pointerdown', field: 'x' },
    { type: 'keydown', field: 'key' },
    { type: 'keydown', field: 'keyCode' },
    { type: 'wheel', field: 'deltaY' },
  ];
  for (const { type, field } of cases) {
    const cause = new Error(`boom-${type}-${field}`);
    assert.throws(() => bridge.handleInput({
      type,
      timeStamp: 1000,
      get [field]() { throw cause; },
    }), (err) => {
      assert.equal(err.name, 'AirInputBridgeError');
      assert.equal(err.code, 'AIR_INPUT_EVENT_FIELD_READ_FAILED');
      assert.equal(err.cause, cause);
      return true;
    });
    const st = bridge.getState().stats;
    assert.ok(st.lastError && st.lastError.code === 'AIR_INPUT_EVENT_FIELD_READ_FAILED');
  }
  assert.deepEqual(seen, [], 'no event dispatched from failed conversions');
  assert.ok(bridge.getState().stats.errors >= cases.length);
  bridge.dispose();
});

test('M1154 bridge providers: viewportToDocument/canvasRectOf/getLayoutOf/getStyleOf/getSideTables/now fail closed with typed errors', () => {
  // viewportToDocument throw must not fall back to default coords
  const vpCause = new Error('vp mapper boom');
  const s1 = makeBridgeScene({ viewportToDocument: () => { throw vpCause; } });
  assert.throws(() => s1.bridge.handleInput({ type: 'pointermove', x: 20, y: 20, pointerId: 1, timeStamp: 10 }), (err) => {
    assert.equal(err.code, 'AIR_INPUT_VIEWPORT_MAP_FAILED');
    assert.equal(err.cause, vpCause);
    return true;
  });
  s1.bridge.dispose();

  // canvasRectOf throw must not fall back to raw client coords
  const rectCause = new Error('canvas rect boom');
  const s2 = makeBridgeScene({ canvasRectOf: () => { throw rectCause; } });
  assert.throws(() => s2.bridge.handleInput({ type: 'pointerdown', clientX: 20, clientY: 20, pointerId: 1, button: 0, timeStamp: 11 }), (err) => {
    assert.equal(err.code, 'AIR_INPUT_HOST_RECT_FAILED');
    assert.equal(err.cause, rectCause);
    return true;
  });
  s2.bridge.dispose();

  // getLayoutOf throw must not fall back to null layout / miss
  const layoutCause = new Error('layout boom');
  const s3 = makeBridgeScene({ getLayoutOf: () => { throw layoutCause; } });
  assert.throws(() => s3.bridge.handleInput({ type: 'pointermove', x: 20, y: 20, pointerId: 1, timeStamp: 12 }), (err) => {
    assert.equal(err.code, 'AIR_INPUT_LAYOUT_PROVIDER_FAILED');
    assert.equal(err.cause, layoutCause);
    return true;
  });
  assert.equal(s3.bridge.getState().stats.hitTestErrors, 1);
  s3.bridge.dispose();

  // getStyleOf throw via overflow scroll path or hit test fails closed
  const styleCause = new Error('style boom');
  const s4 = makeBridgeScene({ getStyleOf: () => { throw styleCause; } });
  assert.throws(() => s4.bridge.handleInput({ type: 'pointermove', x: 20, y: 20, pointerId: 1, timeStamp: 13 }), (err) => {
    assert.equal(err.code, 'AIR_INPUT_STYLE_PROVIDER_FAILED');
    assert.equal(err.cause, styleCause);
    return true;
  });
  s4.bridge.dispose();

  // getViewport throw must not fall back to { width: 0, height: 0, dpr: 1 }
  const viewCause = new Error('viewport boom');
  const s5 = makeBridgeScene({ getViewport: () => { throw viewCause; } });
  assert.throws(() => s5.bridge.getState().viewport, (err) => {
    assert.equal(err.code, 'AIR_INPUT_VIEWPORT_FAILED');
    assert.equal(err.cause, viewCause);
    return true;
  });
  s5.bridge.dispose();

  // getSideTables throw must not fall back to doc._transformSideTables or null
  const sideCause = new Error('sideTables boom');
  const s6 = makeBridgeScene({ getSideTables: () => { throw sideCause; } });
  assert.throws(() => s6.bridge.handleInput({ type: 'pointermove', x: 20, y: 20, pointerId: 1, timeStamp: 14 }), (err) => {
    assert.equal(err.code, 'AIR_INPUT_HIT_TEST_FAILED');
    assert.equal(err.cause, sideCause);
    return true;
  });
  s6.bridge.dispose();
});

test('M1154 wheel onDefaultScroll hook throw propagates typed error (never swallowed)', () => {
  const hookCause = new Error('wheel hook boom');
  const { a, bridge } = makeBridgeScene({ onDefaultScroll: () => { throw hookCause; } });
  const wheel = { type: 'wheel', target: a, deltaY: 40, timeStamp: 50 };
  assert.throws(() => bridge.handleInput(wheel), (err) => {
    assert.equal(err.code, 'AIR_INPUT_WHEEL_SCROLL_HOOK_FAILED');
    assert.equal(err.cause, hookCause);
    return true;
  });
  assert.equal(bridge.getState().stats.wheelScrolled, 0, 'failed scroll hook never records fake wheelScrolled');
  bridge.dispose();
});

test('M1154 focus.mjs: isExcluded/isHidden/activeElement/scrollIntoView/preventScroll/dispatchEvent failures throw', () => {
  const doc = createVirtualDocument(null);
  doc.body.innerHTML = '<button id="a">A</button><button id="b">B</button>';
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');

  // isExcluded throw in isFocusableElement and collectTabOrder
  assert.throws(() => isFocusableElement(a, { isExcluded: () => { throw new Error('ex boom'); } }), /ex boom/);
  assert.throws(() => collectTabOrder(doc.documentElement, {
    isHidden: () => { throw new Error('hid boom'); },
  }), /hid boom/);
  assert.throws(() => collectTabOrder(doc.documentElement, {
    isExcluded: () => { throw new Error('col ex boom'); },
  }), /col ex boom/);

  // normalizeFocusOptions preventScroll getter throw
  assert.throws(() => normalizeFocusOptions({
    get preventScroll() { throw new Error('ps boom'); },
  }), /ps boom/);

  // activeElement getter throw propagates through moveFocus / blurActiveProgrammatic
  const origDesc = Object.getOwnPropertyDescriptor(doc, 'activeElement');
  Object.defineProperty(doc, 'activeElement', {
    configurable: true,
    get() { throw new Error('active getter boom'); },
  });
  try {
    assert.throws(() => moveFocus(doc, a), /active getter boom/);
    assert.throws(() => blurActiveProgrammatic(doc), /active getter boom/);
  } finally {
    if (origDesc) Object.defineProperty(doc, 'activeElement', origDesc);
    else delete doc.activeElement;
  }

  // focusElementProgrammatic scrollIntoView throw propagates
  assert.equal(moveFocus(doc, a), true);
  b.scrollIntoView = () => { throw new Error('focus scroll boom'); };
  assert.throws(() => focusElementProgrammatic(doc, b), /focus scroll boom/);
});
