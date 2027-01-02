/**
 * M909 keyboard bridge: key/code/keyCode/which/charCode/location derivation,
 * normalization, repeat + modifier tracking, keypress synthesis, hostile inputs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  createAirInputBridge as createAirInputBridgeCore,
  BRIDGE_INPUT_TYPES,
  KEY_EVENT_TYPES,
} from '../../src/air-input/bridge.mjs';
import { getHitCore } from './helpers.mjs';
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

function scene(html, extra = {}) {
  const d = createVirtualDocument(null);
  if (html) d.body.innerHTML = html;
  return d;
}
function rect(x, y, w, h) { return { x, y, width: w, height: h }; }
function pointerClick(b, x, y, t) {
  b.handleInput({ type: 'pointerdown', x, y, button: 0, buttons: 1, pointerId: 1, timeStamp: t });
  b.handleInput({ type: 'pointerup', x, y, button: 0, buttons: 0, pointerId: 1, timeStamp: t + 1 });
}
function down(b, init, t = 1000) { return b.handleInput({ type: 'keydown', timeStamp: t, ...init }); }
function up(b, init, t = 1100) { return b.handleInput({ type: 'keyup', timeStamp: t, ...init }); }
function capture(el, types, log) {
  for (const type of types) {
    el.addEventListener(type, (e) => log.push({
      type, key: e.key, code: e.code, keyCode: e.keyCode, which: e.which,
      charCode: e.charCode, location: e.location, repeat: e.repeat,
      ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey,
      isComposing: e.isComposing, target: e.target, defaultPrevented: e.defaultPrevented,
      getModifierState: typeof e.getModifierState === 'function' ? e.getModifierState : null,
    }));
  }
}

// --- K1: WASD / arrows / space / enter / digits keyCode + which + charCode ---
test('M909 K1: WASD/arrows/space/enter/digits derive keyCode/which (charCode 0 on keydown/keyup)', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown', 'keyup'], log);
  const cases = [
    [{ key: 'w', code: 'KeyW' }, 87, 'KeyW'],
    [{ key: 'a', code: 'KeyA' }, 65, 'KeyA'],
    [{ key: 's', code: 'KeyS' }, 83, 'KeyS'],
    [{ key: 'd', code: 'KeyD' }, 68, 'KeyD'],
    [{ key: 'ArrowUp', code: 'ArrowUp' }, 38, 'ArrowUp'],
    [{ key: 'ArrowDown', code: 'ArrowDown' }, 40, 'ArrowDown'],
    [{ key: 'ArrowLeft', code: 'ArrowLeft' }, 37, 'ArrowLeft'],
    [{ key: 'ArrowRight', code: 'ArrowRight' }, 39, 'ArrowRight'],
    [{ key: ' ', code: 'Space' }, 32, 'Space'],
    [{ key: 'Enter', code: 'Enter' }, 13, 'Enter'],
    [{ key: '1', code: 'Digit1' }, 49, 'Digit1'],
    [{ key: '9', code: 'Digit9' }, 57, 'Digit9'],
    [{ key: '0', code: 'Digit0' }, 48, 'Digit0'],
    [{ key: 'Tab', code: 'Tab' }, 9, 'Tab'],
    [{ key: 'Escape', code: 'Escape' }, 27, 'Escape'],
    [{ key: 'Backspace', code: 'Backspace' }, 8, 'Backspace'],
    [{ key: 'F5', code: 'F5' }, 116, 'F5'],
    [{ key: '5', code: 'Numpad5' }, 101, 'Numpad5'],
  ];
  let t = 1000;
  for (const [init, keyCode, code] of cases) {
    log.length = 0;
    down(bridge, init, t);
    assert.equal(log[0].type, 'keydown');
    assert.equal(log[0].keyCode, keyCode, `${code} keydown keyCode`);
    assert.equal(log[0].which, keyCode, `${code} keydown which`);
    assert.equal(log[0].charCode, 0, `${code} keydown charCode`);
    assert.equal(log[0].code, code, `${code} code passthrough`);
    up(bridge, init, t + 5);
    assert.equal(log[1].type, 'keyup');
    assert.equal(log[1].keyCode, keyCode, `${code} keyup keyCode`);
    assert.equal(log[1].which, keyCode, `${code} keyup which`);
    t += 100;
  }
  bridge.dispose();
});

// --- K2: key-only and code-only derivation ---
test('M909 K2: code-only derives key; key-only derives code (incl. Shift case)', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown'], log);
  // code-only
  down(bridge, { code: 'KeyW' }, 1000);
  assert.equal(log.at(-1).key, 'w');
  assert.equal(log.at(-1).keyCode, 87);
  up(bridge, { code: 'KeyW' }, 1005);
  down(bridge, { code: 'ArrowLeft' }, 1100);
  assert.equal(log.at(-1).key, 'ArrowLeft');
  up(bridge, { code: 'ArrowLeft' }, 1105);
  down(bridge, { code: 'Space' }, 1200);
  assert.equal(log.at(-1).key, ' ');
  up(bridge, { code: 'Space' }, 1205);
  down(bridge, { code: 'Digit3' }, 1300);
  assert.equal(log.at(-1).key, '3');
  assert.equal(log.at(-1).keyCode, 51);
  up(bridge, { code: 'Digit3' }, 1305);
  // shift + code-only -> uppercase key
  down(bridge, { code: 'KeyA', shiftKey: true }, 1400);
  assert.equal(log.at(-1).key, 'A');
  up(bridge, { code: 'KeyA' }, 1405);
  // key-only
  down(bridge, { key: 'w' }, 1500);
  assert.equal(log.at(-1).code, 'KeyW');
  assert.equal(log.at(-1).keyCode, 87);
  up(bridge, { key: 'w' }, 1505);
  down(bridge, { key: 'ArrowDown' }, 1600);
  assert.equal(log.at(-1).code, 'ArrowDown');
  assert.equal(log.at(-1).keyCode, 40);
  up(bridge, { key: 'ArrowDown' }, 1605);
  down(bridge, { key: '7' }, 1700);
  assert.equal(log.at(-1).code, 'Digit7');
  assert.equal(log.at(-1).keyCode, 55);
  up(bridge, { key: '7' }, 1705);
  down(bridge, { key: '!' }, 1800);
  assert.equal(log.at(-1).code, 'Digit1');
  assert.equal(log.at(-1).keyCode, 49);
  up(bridge, { key: '!' }, 1805);
  down(bridge, { key: ' ' }, 1900);
  assert.equal(log.at(-1).code, 'Space');
  assert.equal(log.at(-1).keyCode, 32);
  up(bridge, { key: ' ' }, 1905);
  bridge.dispose();
});

// --- K3: legacy aliases normalize ---
test('M909 K3: Spacebar/Esc/Del/Ins/Left/Right/Up/Down/Return normalize', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown'], log);
  const cases = [
    [{ key: 'Spacebar', code: 'Space' }, ' ', 'Space', 32],
    [{ key: 'Space', code: 'Space' }, ' ', 'Space', 32],
    [{ key: 'Esc' }, 'Escape', 'Escape', 27],
    [{ key: 'Del' }, 'Delete', 'Delete', 46],
    [{ key: 'Ins' }, 'Insert', 'Insert', 45],
    [{ key: 'Left' }, 'ArrowLeft', 'ArrowLeft', 37],
    [{ key: 'Right' }, 'ArrowRight', 'ArrowRight', 39],
    [{ key: 'Up' }, 'ArrowUp', 'ArrowUp', 38],
    [{ key: 'Down' }, 'ArrowDown', 'ArrowDown', 40],
    [{ key: 'Return' }, 'Enter', 'Enter', 13],
  ];
  let t = 1000;
  for (const [init, key, code, keyCode] of cases) {
    log.length = 0;
    down(bridge, init, t);
    assert.equal(log[0].key, key, `${init.key} -> ${key}`);
    assert.equal(log[0].code, code);
    assert.equal(log[0].keyCode, keyCode);
    up(bridge, { key, code }, t + 5);
    t += 100;
  }
  bridge.dispose();
});

// --- K4: location derivation + explicit precedence ---
test('M909 K4: location derives from code; explicit location wins', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown'], log);
  down(bridge, { key: '5', code: 'Numpad5' }, 1000);
  assert.equal(log.at(-1).location, 3);
  up(bridge, { key: '5', code: 'Numpad5' }, 1005);
  down(bridge, { key: 'Shift', code: 'ShiftRight' }, 1100);
  assert.equal(log.at(-1).location, 2);
  up(bridge, { key: 'Shift', code: 'ShiftRight' }, 1105);
  down(bridge, { key: 'Shift', code: 'ShiftLeft' }, 1200);
  assert.equal(log.at(-1).location, 1);
  up(bridge, { key: 'Shift', code: 'ShiftLeft' }, 1205);
  down(bridge, { key: 'a', code: 'KeyA' }, 1300);
  assert.equal(log.at(-1).location, 0);
  up(bridge, { key: 'a', code: 'KeyA' }, 1305);
  down(bridge, { key: 'a', code: 'KeyA', location: 3 }, 1400);
  assert.equal(log.at(-1).location, 3, 'explicit location wins over derived');
  up(bridge, { key: 'a', code: 'KeyA' }, 1405);
  // key-only Shift defaults left
  down(bridge, { key: 'Shift' }, 1500);
  assert.equal(log.at(-1).code, 'ShiftLeft');
  assert.equal(log.at(-1).location, 1);
  up(bridge, { key: 'Shift' }, 1505);
  bridge.dispose();
});

// --- K5: explicit legacy fields win over derivation ---
test('M909 K5: explicit keyCode/which/charCode win; out-of-range falls back to derivation', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown'], log);
  down(bridge, { key: 'a', code: 'KeyA', keyCode: 9999, which: 65 }, 1000);
  assert.equal(log.at(-1).keyCode, 65, 'out-of-range keyCode derives');
  assert.equal(log.at(-1).which, 65, 'explicit which wins');
  up(bridge, { key: 'a', code: 'KeyA' }, 1005);
  down(bridge, { key: 'a', code: 'KeyA', keyCode: 13 }, 1100);
  assert.equal(log.at(-1).keyCode, 13, 'in-range explicit keyCode wins');
  assert.equal(log.at(-1).which, 13, 'which follows effective keyCode');
  up(bridge, { key: 'a', code: 'KeyA' }, 1105);
  down(bridge, { key: 'a', code: 'KeyA', charCode: 97 }, 1200);
  assert.equal(log.at(-1).charCode, 97, 'explicit charCode wins on keydown');
  up(bridge, { key: 'a', code: 'KeyA' }, 1205);
  bridge.dispose();
});

// --- K6: repeat derivation + explicit precedence ---
test('M909 K6: repeat derives from held set; keyup never repeats; explicit wins', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown', 'keyup', 'keypress'], log);
  down(bridge, { key: 'a', code: 'KeyA' }, 1000);
  assert.equal(log.at(-1).type, 'keypress');
  assert.equal(log[0].repeat, false, 'first keydown not repeat');
  down(bridge, { key: 'a', code: 'KeyA' }, 1010);
  assert.equal(log.filter((e) => e.type === 'keydown').at(-1).repeat, true, 'held keydown repeats');
  down(bridge, { key: 'a', code: 'KeyA', repeat: false }, 1020);
  assert.equal(log.filter((e) => e.type === 'keydown').at(-1).repeat, false, 'explicit repeat=false wins');
  up(bridge, { key: 'a', code: 'KeyA' }, 1030);
  assert.equal(log.filter((e) => e.type === 'keyup').at(-1).repeat, false, 'keyup never repeats');
  down(bridge, { key: 'a', code: 'KeyA' }, 1040);
  assert.equal(log.filter((e) => e.type === 'keydown').at(-1).repeat, false, 'fresh press after keyup not repeat');
  up(bridge, { key: 'a', code: 'KeyA' }, 1050);
  // host sends only keyup for a never-pressed key: no crash, repeat false
  up(bridge, { key: 'z', code: 'KeyZ' }, 1060);
  assert.equal(log.filter((e) => e.type === 'keyup').at(-1).repeat, false);
  bridge.dispose();
});

// --- K7: modifier state tracking across keydown/keyup ---
test('M909 K7: held modifiers infer flags; getModifierState covers locks; Shift keyup clears', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown', 'keyup'], log);
  down(bridge, { key: 'Shift', code: 'ShiftLeft' }, 1000);
  assert.equal(log.at(-1).shiftKey, true, 'Shift keydown reports shiftKey');
  assert.equal(log.at(-1).getModifierState('Shift'), true);
  down(bridge, { key: 'a', code: 'KeyA' }, 1010);
  assert.equal(log.at(-1).shiftKey, true, 'host-omitted shiftKey inferred from held Shift');
  assert.equal(log.at(-1).key, 'a', 'key passthrough (host owns casing without shiftKey)');
  up(bridge, { key: 'a', code: 'KeyA' }, 1020);
  assert.equal(log.at(-1).shiftKey, true, 'still held on A keyup');
  up(bridge, { key: 'Shift', code: 'ShiftLeft' }, 1030);
  assert.equal(log.at(-1).shiftKey, false, 'Shift keyup itself reports released');
  assert.equal(log.at(-1).getModifierState('Shift'), false);
  down(bridge, { key: 'a', code: 'KeyA' }, 1040);
  assert.equal(log.at(-1).shiftKey, false, 'no phantom shift after release');
  up(bridge, { key: 'a', code: 'KeyA' }, 1050);
  // Ctrl held inference + locks via host flags
  down(bridge, { key: 'Control', code: 'ControlLeft' }, 1100);
  assert.equal(log.at(-1).ctrlKey, true);
  assert.equal(log.at(-1).getModifierState('Control'), true);
  down(bridge, { key: 'a', code: 'KeyA', capsLock: true, numLock: true }, 1110);
  assert.equal(log.at(-1).ctrlKey, true, 'held Control inferred');
  assert.equal(log.at(-1).getModifierState('CapsLock'), true);
  assert.equal(log.at(-1).getModifierState('NumLock'), true);
  assert.equal(log.at(-1).getModifierState('ScrollLock'), false);
  assert.equal(log.at(-1).getModifierState('AltGraph'), false, 'AltGraph = Alt&&Ctrl');
  assert.equal(log.at(-1).getModifierState('Function'), false);
  assert.equal(log.at(-1).getModifierState('Nope'), false);
  up(bridge, { key: 'a', code: 'KeyA' }, 1120);
  up(bridge, { key: 'Control', code: 'ControlLeft' }, 1130);
  bridge.dispose();
});

// --- K8: keypress synthesis rules ---
test('M909 K8: keypress follows printable keydown (not arrows/Tab/F/modifier chords), charCode correct, order kd->kp->ku', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown', 'keyup', 'keypress'], log);
  const pressCount = () => log.filter((e) => e.type === 'keypress').length;
  down(bridge, { key: 'a', code: 'KeyA' }, 1000);
  assert.equal(pressCount(), 1);
  const kp = log.filter((e) => e.type === 'keypress').at(-1);
  assert.equal(kp.charCode, 97);
  assert.equal(kp.keyCode, 97, 'keypress keyCode = charCode');
  assert.equal(kp.which, 97);
  up(bridge, { key: 'a', code: 'KeyA' }, 1005);
  assert.deepEqual(log.map((e) => e.type), ['keydown', 'keypress', 'keyup'], 'kd->kp->ku order');
  log.length = 0;
  for (const init of [
    { key: 'ArrowUp', code: 'ArrowUp' },
    { key: 'Tab', code: 'Tab' },
    { key: 'Escape', code: 'Escape' },
    { key: 'F1', code: 'F1' },
    { key: 'Backspace', code: 'Backspace' },
    { key: 'Shift', code: 'ShiftLeft' },
    { key: 'a', code: 'KeyA', ctrlKey: true },
    { key: 'a', code: 'KeyA', altKey: true },
    { key: 'a', code: 'KeyA', metaKey: true },
  ]) {
    const before = pressCount();
    down(bridge, init, 2000);
    assert.equal(pressCount(), before, `${init.key} ctrl=${!!init.ctrlKey} must not synthesize keypress`);
    up(bridge, init, 2010);
  }
  log.length = 0;
  down(bridge, { key: 'Enter', code: 'Enter' }, 3000);
  assert.equal(pressCount(), 1, 'Enter synthesizes keypress');
  assert.equal(log.filter((e) => e.type === 'keypress').at(-1).charCode, 13);
  up(bridge, { key: 'Enter', code: 'Enter' }, 3005);
  log.length = 0;
  down(bridge, { key: ' ', code: 'Space' }, 3100);
  assert.equal(pressCount(), 1, 'Space synthesizes keypress');
  assert.equal(log.filter((e) => e.type === 'keypress').at(-1).charCode, 32);
  up(bridge, { key: ' ', code: 'Space' }, 3105);
  // Shift-held printable still synthesizes keypress (Shift does not block)
  log.length = 0;
  down(bridge, { key: 'Shift', code: 'ShiftLeft' }, 3200);
  down(bridge, { key: 'A', code: 'KeyA' }, 3210);
  assert.equal(pressCount(), 1);
  assert.equal(log.filter((e) => e.type === 'keypress').at(-1).charCode, 65);
  up(bridge, { key: 'A', code: 'KeyA' }, 3220);
  up(bridge, { key: 'Shift', code: 'ShiftLeft' }, 3230);
  bridge.dispose();
});

// --- K9: explicit keypress de-dup against synthesized ---
test('M909 K9: explicit keypress after synthesized is swallowed once; standalone explicit passes through', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown', 'keyup', 'keypress'], log);
  down(bridge, { key: 'a', code: 'KeyA' }, 1000);
  assert.equal(log.filter((e) => e.type === 'keypress').length, 1, 'synthesized once');
  const r = bridge.handleInput({ type: 'keypress', key: 'a', code: 'KeyA', timeStamp: 1002 });
  assert.equal(r, true, 'swallowed explicit returns true (documented)');
  assert.equal(log.filter((e) => e.type === 'keypress').length, 1, 'no double dispatch');
  assert.equal(bridge.getState().stats.suppressedDuplicates, 1);
  up(bridge, { key: 'a', code: 'KeyA' }, 1010);
  // standalone explicit (no preceding keydown slot)
  const r2 = bridge.handleInput({ type: 'keypress', key: 'b', code: 'KeyB', timeStamp: 1100 });
  assert.equal(r2, true);
  assert.equal(log.filter((e) => e.type === 'keypress').length, 2, 'standalone explicit dispatched');
  const kp = log.filter((e) => e.type === 'keypress').at(-1);
  assert.equal(kp.charCode, 98);
  assert.equal(kp.keyCode, 98);
  assert.equal(kp.which, 98);
  // second explicit without slot passes again (slot consumed)
  bridge.handleInput({ type: 'keypress', key: 'b', code: 'KeyB', timeStamp: 1200 });
  assert.equal(log.filter((e) => e.type === 'keypress').length, 3);
  bridge.dispose();
});

// --- K10: keydown preventDefault suppresses keypress + explicit swallowed ---
test('M909 K10: keydown preventDefault suppresses synthesized keypress and swallows following explicit', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown', 'keyup', 'keypress'], log);
  b1.addEventListener('keydown', (e) => { if (e.key === 'a') e.preventDefault(); }, { once: true });
  assert.equal(down(bridge, { key: 'a', code: 'KeyA' }, 1000), false);
  assert.equal(log.filter((e) => e.type === 'keypress').length, 0, 'no synthesized keypress');
  const r = bridge.handleInput({ type: 'keypress', key: 'a', code: 'KeyA', timeStamp: 1002 });
  assert.equal(r, true, 'explicit after prevented keydown swallowed');
  assert.equal(log.filter((e) => e.type === 'keypress').length, 0);
  up(bridge, { key: 'a', code: 'KeyA' }, 1010);
  bridge.dispose();
});

// --- K11: focus targeting input vs body vs canvas ---
test('M909 K11: target is focused input/canvas/button; body fallback; bubbles to doc+view; stopPropagation honored', () => {
  const d = scene('<input id="inp"><canvas id="cv"></canvas><button id="btn">b</button><div id="plain">p</div>');
  const inp = d.getElementById('inp');
  const cv = d.getElementById('cv');
  const btn = d.getElementById('btn');
  const plain = d.getElementById('plain');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  const seen = [];
  d.addEventListener('keydown', (e) => seen.push(['doc', e.target.id || 'body']));

  inp.focus();
  down(bridge, { key: 'a', code: 'KeyA' }, 1000);
  assert.equal(seen.at(-1)[1], 'inp');
  up(bridge, { key: 'a', code: 'KeyA' }, 1005);

  cv.setAttribute('tabindex', '0');
  cv.focus();
  down(bridge, { key: 'ArrowUp', code: 'ArrowUp' }, 1100);
  assert.equal(seen.at(-1)[1], 'cv', 'canvas receives keys when focused');
  up(bridge, { key: 'ArrowUp', code: 'ArrowUp' }, 1105);

  plain.focus();
  down(bridge, { key: 'x', code: 'KeyX' }, 1200);
  assert.equal(seen.at(-1)[1], 'body', 'non-focusable activeElement falls back to body');
  up(bridge, { key: 'x', code: 'KeyX' }, 1205);

  btn.focus();
  const order = [];
  btn.addEventListener('keydown', (e) => { order.push('btn'); e.stopPropagation(); });
  d.addEventListener('keydown', () => order.push('doc'));
  down(bridge, { key: 'a', code: 'KeyA' }, 1300);
  assert.deepEqual(order, ['btn'], 'stopPropagation stops bubbling to document');
  up(bridge, { key: 'a', code: 'KeyA' }, 1305);
  bridge.dispose();
});

// --- K12: stopImmediatePropagation + throwing listener ADR-037 fail-closed ---
test('M909 K12: stopImmediatePropagation halts same-target listeners; throwing listener fails closed typed, state intact', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const calls = [];
  b1.addEventListener('keydown', (e) => { calls.push('first'); e.stopImmediatePropagation(); });
  b1.addEventListener('keydown', () => calls.push('second'));
  down(bridge, { key: 'a', code: 'KeyA' }, 1000);
  assert.deepEqual(calls, ['first'], 'stopImmediatePropagation blocks sibling listeners');
  up(bridge, { key: 'a', code: 'KeyA' }, 1005);

  const d2 = scene('<button id="b1">1</button>');
  const bb = d2.getElementById('b1');
  const bridge2 = createAirInputBridge({ doc: d2, getLayoutOf: () => null });
  bb.focus();
  const seen = [];
  bb.addEventListener('keydown', () => { throw new Error('boom'); });
  bb.addEventListener('keydown', (e) => seen.push(e.key));
  assert.throws(() => down(bridge2, { key: 'a', code: 'KeyA' }, 1000), (err) => {
    assert.equal(err.name, 'AirInputBridgeError');
    assert.equal(err.code, 'AIR_INPUT_DISPATCH_FAILED');
    assert.equal(err.message, 'air-input: target.dispatchEvent failed');
    assert.equal(err.cause && err.cause.message, 'boom');
    return true;
  });
  assert.deepEqual(seen, [], 'ADR-037: throwing listener is not isolated/swallowed; sibling listeners do not run after failure');
  // internal state not corrupted: clean non-throwing target still dispatches with correct fields
  bb.removeEventListener('keydown', bb._listeners.get('keydown')[0].listener);
  const log = [];
  capture(bb, ['keydown'], log);
  down(bridge2, { key: 'b', code: 'KeyB' }, 1100);
  assert.equal(log.at(-1).keyCode, 66);
  bridge.dispose();
  bridge2.dispose();
});

// --- K13: hostile inputs never crash internal state ---
test('M909 K13: missing/NaN/cyclic inputs safe; ADR-037 throwing key getter fails closed typed', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown', 'keyup', 'keypress'], log);
  assert.doesNotThrow(() => bridge.handleInput({ type: 'keydown', timeStamp: 1000 }));
  assert.doesNotThrow(() => bridge.handleInput({ type: 'keydown', key: 123, code: null, keyCode: 'x', timeStamp: NaN }));
  assert.doesNotThrow(() => bridge.handleInput({ type: 'keyup', key: 'a', code: 'KeyA', repeat: 'yes' }));
  log.length = 0;
  assert.throws(() => bridge.handleInput({
    type: 'keydown',
    get key() { throw new Error('hostile getter'); },
    timeStamp: 1000,
  }), (err) => {
    assert.equal(err.code, 'AIR_INPUT_EVENT_FIELD_READ_FAILED');
    assert.equal(err.cause.message, 'hostile getter');
    return true;
  });
  const cyclic = { type: 'keydown', key: 'c', code: 'KeyC', timeStamp: 1000 };
  cyclic.self = cyclic;
  assert.doesNotThrow(() => bridge.handleInput(cyclic));
  // bridge still functional after hostile inputs
  log.length = 0;
  down(bridge, { key: 'd', code: 'KeyD' }, 2000);
  assert.equal(log.filter((e) => e.type === 'keydown').at(-1).keyCode, 68);
  up(bridge, { key: 'd', code: 'KeyD' }, 2005);
  assert.equal(bridge.getState().disposed, false);
  bridge.dispose();
});

// --- K14: game-style listeners (window/document/element keyCode + key checks) ---
test('M909 K14: game-style keyCode/which/key listeners on document see WASD+arrows+space+enter', () => {
  const d = scene('<canvas id="game" tabindex="0"></canvas>');
  const cv = d.getElementById('game');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  cv.focus();
  const pressed = [];
  d.addEventListener('keydown', (e) => {
    if (e.keyCode === 87 || e.key === 'w' || e.key === 'W') pressed.push('up-w');
    if (e.keyCode === 38 || e.key === 'ArrowUp') pressed.push('up-arrow');
    if (e.keyCode === 32 || e.key === ' ') pressed.push('space');
    if (e.which === 13 || e.key === 'Enter') pressed.push('enter');
    if (e.keyCode === 65) pressed.push('a-code');
  });
  for (const init of [
    { key: 'w', code: 'KeyW' },
    { key: 'W', code: 'KeyW', shiftKey: true },
    { key: 'ArrowUp', code: 'ArrowUp' },
    { key: ' ', code: 'Space' },
    { key: 'Enter', code: 'Enter' },
    { code: 'KeyA' },
    { keyCode: 87 },
  ]) {
    down(bridge, init, 1000);
    up(bridge, init, 1005);
  }
  assert.deepEqual(pressed, ['up-w', 'up-w', 'up-arrow', 'space', 'enter', 'a-code', 'up-w']);
  bridge.dispose();
});

// --- K15: BRIDGE_INPUT_TYPES / KEY_EVENT_TYPES surface ---
test('M909 K15: BRIDGE_INPUT_TYPES includes keypress; KEY_EVENT_TYPES frozen triple', () => {
  assert.ok(BRIDGE_INPUT_TYPES.includes('keypress'));
  assert.ok(BRIDGE_INPUT_TYPES.includes('keydown'));
  assert.ok(BRIDGE_INPUT_TYPES.includes('keyup'));
  assert.deepEqual([...KEY_EVENT_TYPES], ['keydown', 'keyup', 'keypress']);
});

// --- K16: modifier inference does not leak after disconnect/dispose ---
test('M909 K16: disconnect clears held modifiers (no phantom shift next press)', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const cbs = new Set();
  const platform = { onInput(cb) { cbs.add(cb); return () => cbs.delete(cb); } };
  const bridge = createAirInputBridge({ doc: d, platform, getLayoutOf: () => null });
  assert.equal(bridge.connect(), true);
  b1.focus();
  const log = [];
  capture(b1, ['keydown', 'keyup'], log);
  down(bridge, { key: 'Shift', code: 'ShiftLeft' }, 1000);
  assert.equal(log.at(-1).shiftKey, true);
  assert.equal(bridge.disconnect(), true);
  assert.equal(bridge.connect(), true);
  down(bridge, { key: 'a', code: 'KeyA' }, 1100);
  assert.equal(log.at(-1).shiftKey, false, 'disconnect cleared held Shift');
  up(bridge, { key: 'a', code: 'KeyA' }, 1105);
  bridge.dispose();
});

// --- K17: repeat + keypress interplay for held key ---
test('M909 K17: held key auto-repeat synthesizes keypress per repeat; first press keypress repeat=false', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown', 'keypress'], log);
  down(bridge, { key: 'a', code: 'KeyA' }, 1000);
  down(bridge, { key: 'a', code: 'KeyA' }, 1050);
  down(bridge, { key: 'a', code: 'KeyA' }, 1100);
  const presses = log.filter((e) => e.type === 'keypress');
  assert.equal(presses.length, 3, 'each keydown (incl. repeats) synthesizes one keypress');
  assert.equal(presses[0].repeat, false);
  assert.equal(presses[1].repeat, true);
  assert.equal(presses[2].repeat, true);
  up(bridge, { key: 'a', code: 'KeyA' }, 1150);
  bridge.dispose();
});

// --- K18 (ADR-037): throwing legacy-field getters fail closed (no fallback keyCode) ---
test('M909 K18: throwing keyCode/which/charCode/location getters propagate typed AIR_INPUT_EVENT_FIELD_READ_FAILED', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown'], log);
  for (const field of ['keyCode', 'which', 'charCode', 'location']) {
    assert.throws(() => bridge.handleInput({
      type: 'keydown',
      key: 'w',
      code: 'KeyW',
      timeStamp: 1000,
      get [field]() { throw new Error(`boom-${field}`); },
    }), (err) => {
      assert.equal(err.name, 'AirInputBridgeError');
      assert.equal(err.code, 'AIR_INPUT_EVENT_FIELD_READ_FAILED');
      assert.equal(err.cause.message, `boom-${field}`);
      return true;
    });
    assert.equal(log.length, 0, `throwing ${field} getter must abort before dispatch`);
    const st = bridge.getState();
    assert.equal(st.stats.errors, field === 'keyCode' ? 1 : st.stats.errors);
    assert.ok(st.stats.lastError && st.stats.lastError.code === 'AIR_INPUT_EVENT_FIELD_READ_FAILED');
    log.length = 0;
  }
  bridge.dispose();
});

// --- K19 (r2 P2): key-only modifier keyup releases the held flag ---
test('M909 K19: key-only Shift/Control keyup reports flag released (no phantom held)', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown', 'keyup'], log);
  down(bridge, { key: 'Shift', code: 'ShiftLeft' }, 1000);
  assert.equal(log.at(-1).shiftKey, true);
  assert.equal(log.at(-1).getModifierState('Shift'), true);
  up(bridge, { key: 'Shift' }, 1010);
  assert.equal(log.at(-1).type, 'keyup');
  assert.equal(log.at(-1).shiftKey, false, 'key-only Shift keyup releases shift');
  assert.equal(log.at(-1).getModifierState('Shift'), false);
  down(bridge, { key: 'Control', code: 'ControlLeft' }, 1020);
  assert.equal(log.at(-1).ctrlKey, true);
  up(bridge, { key: 'Control' }, 1030);
  assert.equal(log.at(-1).ctrlKey, false, 'key-only Control keyup releases ctrl');
  assert.equal(log.at(-1).getModifierState('Control'), false);
  bridge.dispose();
});

// --- K20 (r2 P3): repeat from held-set membership, not input adjacency ---
test('M909 K20: overlapping hold (A,B,A) and pointer-gapped repeat report repeat=true', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown'], log);
  const repeats = () => log.filter((e) => e.type === 'keydown').map((e) => e.repeat);
  down(bridge, { key: 'a', code: 'KeyA' }, 1000);
  down(bridge, { key: 'b', code: 'KeyB' }, 1010);
  down(bridge, { key: 'a', code: 'KeyA' }, 1020);
  assert.deepEqual(repeats(), [false, false, true], 'A held across B press repeats');
  up(bridge, { key: 'a', code: 'KeyA' }, 1030);
  up(bridge, { key: 'b', code: 'KeyB' }, 1040);
  down(bridge, { key: 'a', code: 'KeyA' }, 1100);
  bridge.handleInput({ type: 'pointermove', x: 10, y: 10, pointerId: 1, timeStamp: 1110 });
  down(bridge, { key: 'a', code: 'KeyA' }, 1120);
  assert.deepEqual(repeats(), [false, false, true, false, true], 'pointer gap does not kill repeat');
  up(bridge, { key: 'a', code: 'KeyA' }, 1130);
  bridge.dispose();
});

// --- K21 (r2 P4a): explicit keypress which/keyCode win over charCode derivation ---
test('M909 K21: explicit keypress which/keyCode beat charCode; defaults still derive', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keypress'], log);
  bridge.handleInput({ type: 'keypress', key: 'a', code: 'KeyA', which: 65, keyCode: 65, timeStamp: 1000 });
  assert.equal(log.at(-1).which, 65, 'explicit which wins');
  assert.equal(log.at(-1).keyCode, 65, 'explicit keyCode wins');
  assert.equal(log.at(-1).charCode, 97, 'charCode derived from key');
  bridge.handleInput({ type: 'keypress', key: 'b', code: 'KeyB', timeStamp: 1100 });
  assert.equal(log.at(-1).which, 98, 'no explicit -> charCode derivation');
  assert.equal(log.at(-1).keyCode, 98);
  assert.equal(log.at(-1).charCode, 98);
  bridge.dispose();
});

// --- K22 (r2 P4b): slot matching prefers code identity over bare key equality ---
test('M909 K22: keypress slot matches by code; key-only fallback still dedups', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown', 'keyup', 'keypress'], log);
  const presses = () => log.filter((e) => e.type === 'keypress');
  // H probe: Digit1 keydown slot must not swallow Numpad1 keypress (same key '1')
  down(bridge, { key: '1', code: 'Digit1' }, 1000);
  assert.equal(presses().length, 1, 'synthesized Digit1 keypress');
  const rH = bridge.handleInput({ type: 'keypress', key: '1', code: 'Numpad1', timeStamp: 1002 });
  assert.equal(rH, true);
  assert.equal(presses().length, 2, 'Numpad1 explicit keypress dispatched, not swallowed');
  assert.equal(presses().at(-1).code, 'Numpad1');
  up(bridge, { key: '1', code: 'Digit1' }, 1010);
  up(bridge, { key: '1', code: 'Numpad1' }, 1015);
  // K probe: late explicit 'a' keypress after B keydown must not double-dispatch
  down(bridge, { key: 'a', code: 'KeyA' }, 1100);
  down(bridge, { key: 'b', code: 'KeyB' }, 1110);
  assert.equal(presses().length, 4, 'A and B synthesized keypresses');
  const rK = bridge.handleInput({ type: 'keypress', key: 'a', code: 'KeyA', timeStamp: 1112 });
  assert.equal(rK, true);
  assert.equal(presses().length, 5, 'late A explicit dispatched (slot holds B)');
  assert.equal(bridge.getState().stats.suppressedDuplicates, 0, 'no cross-code swallow');
  up(bridge, { key: 'a', code: 'KeyA' }, 1120);
  up(bridge, { key: 'b', code: 'KeyB' }, 1125);
  // fallback: code-ful keydown + key-only host keypress still dedups once
  down(bridge, { key: 'c', code: 'KeyC' }, 1200);
  assert.equal(presses().length, 6);
  const rF = bridge.handleInput({ type: 'keypress', key: 'c', timeStamp: 1202 });
  assert.equal(rF, true);
  assert.equal(presses().length, 6, 'key-only explicit swallowed by key fallback');
  assert.equal(bridge.getState().stats.suppressedDuplicates, 1);
  up(bridge, { key: 'c', code: 'KeyC' }, 1210);
  bridge.dispose();
});

// --- K23 (r3 P2-1): held repeat survives an intervening tap's keyup ---
test('M909 K23: A held across B tap (B-down, B-up) still repeats on A-down', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown'], log);
  const repeats = () => log.map((e) => e.repeat);
  down(bridge, { key: 'a', code: 'KeyA' }, 1000);
  down(bridge, { key: 'b', code: 'KeyB' }, 1010);
  up(bridge, { key: 'b', code: 'KeyB' }, 1020);
  down(bridge, { key: 'a', code: 'KeyA' }, 1030);
  assert.deepEqual(repeats(), [false, false, true], 'intervening keyup does not kill held-A repeat');
  up(bridge, { key: 'a', code: 'KeyA' }, 1040);
  // longer gap: A, B-up, C-up, A also repeats (keyups never evict held entries)
  down(bridge, { key: 'a', code: 'KeyA' }, 1100);
  down(bridge, { key: 'b', code: 'KeyB' }, 1110);
  down(bridge, { key: 'c', code: 'KeyC' }, 1120);
  up(bridge, { key: 'b', code: 'KeyB' }, 1130);
  up(bridge, { key: 'c', code: 'KeyC' }, 1140);
  down(bridge, { key: 'a', code: 'KeyA' }, 1150);
  assert.deepEqual(repeats(), [false, false, true, false, false, false, true], 'held-A repeat survives two tap releases');
  up(bridge, { key: 'a', code: 'KeyA' }, 1160);
  // after release, a fresh press is not a repeat (stale entries never resurrect)
  down(bridge, { key: 'a', code: 'KeyA' }, 1170);
  assert.equal(repeats().at(-1), false, 'fresh press after keyup not repeat');
  up(bridge, { key: 'a', code: 'KeyA' }, 1180);
  bridge.dispose();
});

// --- K24 (r3 P2-2): dual Shift/Control codeful — distinct physical keys ---
test('M909 K24: ShiftLeft+Right are distinct; releasing one keeps the other held', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown', 'keyup'], log);
  const downs = () => log.filter((e) => e.type === 'keydown');
  down(bridge, { key: 'Shift', code: 'ShiftLeft' }, 1000);
  down(bridge, { key: 'Shift', code: 'ShiftRight' }, 1010);
  assert.deepEqual(downs().map((e) => e.repeat), [false, false], 'second physical Shift is not a repeat');
  assert.deepEqual(downs().map((e) => e.getModifierState('Shift')), [true, true]);
  up(bridge, { key: 'Shift', code: 'ShiftLeft' }, 1020);
  const leftUp = log.filter((e) => e.type === 'keyup').at(-1);
  assert.equal(leftUp.shiftKey, true, 'ShiftRight still held on ShiftLeft keyup');
  assert.equal(leftUp.getModifierState('Shift'), true);
  down(bridge, { key: 'a', code: 'KeyA' }, 1030);
  assert.equal(downs().at(-1).shiftKey, true, 'held ShiftRight still applies to next keydown');
  assert.equal(downs().at(-1).getModifierState('Shift'), true);
  up(bridge, { key: 'a', code: 'KeyA' }, 1040);
  up(bridge, { key: 'Shift', code: 'ShiftRight' }, 1050);
  assert.equal(log.filter((e) => e.type === 'keyup').at(-1).shiftKey, false, 'both Shifts released');
  // Control dual pair behaves the same
  log.length = 0;
  down(bridge, { key: 'Control', code: 'ControlLeft' }, 1100);
  down(bridge, { key: 'Control', code: 'ControlRight' }, 1110);
  assert.deepEqual(downs().map((e) => e.repeat), [false, false], 'second physical Control is not a repeat');
  up(bridge, { key: 'Control', code: 'ControlRight' }, 1120);
  assert.equal(log.filter((e) => e.type === 'keyup').at(-1).ctrlKey, true, 'ControlLeft still held');
  down(bridge, { key: 'a', code: 'KeyA' }, 1130);
  assert.equal(downs().at(-1).ctrlKey, true);
  up(bridge, { key: 'a', code: 'KeyA' }, 1140);
  up(bridge, { key: 'Control', code: 'ControlLeft' }, 1150);
  assert.equal(log.filter((e) => e.type === 'keyup').at(-1).ctrlKey, false);
  bridge.dispose();
});

// --- K25 (r3 P2-3): key-only keydown slot matched by physical code ---
test('M909 K25: key-only keydown + codeful explicit keypress of same press dedups once', () => {
  const d = scene('<button id="b1">1</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  const log = [];
  capture(b1, ['keydown', 'keyup', 'keypress'], log);
  const presses = () => log.filter((e) => e.type === 'keypress');
  down(bridge, { key: 'a' }, 1000);
  assert.equal(presses().length, 1, 'synthesized keypress for key-only keydown');
  assert.equal(presses()[0].code, 'KeyA', 'derived physical code on synthesized keypress');
  const r = bridge.handleInput({ type: 'keypress', key: 'a', code: 'KeyA', timeStamp: 1002 });
  assert.equal(r, true);
  assert.equal(presses().length, 1, 'codeful explicit same-press keypress swallowed');
  assert.equal(bridge.getState().stats.suppressedDuplicates, 1);
  up(bridge, { key: 'a', code: 'KeyA' }, 1010);
  // opposite mix: codeful keydown + key-only explicit keypress still dedups (K22 fallback re-pinned)
  down(bridge, { key: 'b', code: 'KeyB' }, 1100);
  assert.equal(presses().length, 2);
  bridge.handleInput({ type: 'keypress', key: 'b', timeStamp: 1102 });
  assert.equal(presses().length, 2, 'key-only explicit swallowed after codeful keydown');
  up(bridge, { key: 'b', code: 'KeyB' }, 1110);
  bridge.dispose();
});
