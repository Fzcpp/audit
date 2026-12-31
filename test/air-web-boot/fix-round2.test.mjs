import test from 'node:test';
import assert from 'node:assert/strict';

import { AIR_WEB_BOOT_ERROR as CODES } from '../../src/air-web-boot/index.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { STYLE_U32, readStyleF32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import {
  createFakeEnv,
  createFakeHost,
  createMockGL2,
  readFontShaperWasm,
  createRecordingEvaluator,
  createStubAssemblyFactory,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

const WASM = readFontShaperWasm();

function createRealBoot(options = {}) {
  const gl = options.gl || createMockGL2({});
  const envBundle = options.envBundle || createFakeEnv({ gl });
  const evaluator = options.evaluator || createRecordingEvaluator();
  const boot = createAirGameBoot({
    env: envBundle.env,
    host: options.host,
    baseUrl: options.baseUrl,
    fetchText: options.fetchText,
    fetchBytes: options.fetchBytes,
    shaperWasmBytes: WASM,
    viewport: options.viewport,
    options: {
      html: options.html,
      mode: options.mode,
      evaluator: evaluator.evaluate,
      ...(options.bootOptions || {}),
    },
  });
  return { boot, envBundle, gl, evaluator };
}

function paintBoxes(boot) {
  const ctx = boot.lastComposite;
  if (!ctx || !ctx.plan || !Array.isArray(ctx.plan.boxes)) return [];
  return ctx.plan.boxes.filter((box) => box && box.role === 'background');
}

function boxWithSize(boxes, width, height) {
  return boxes.find((box) => (
    box.rect && Math.round(box.rect[2]) === width && Math.round(box.rect[3]) === height
  )) || null;
}

function assertRgba(actual, expected, label) {
  assert.ok(Array.isArray(actual) || ArrayBuffer.isView(actual), `${label}: expected color array, got ${JSON.stringify(actual)}`);
  assert.equal(actual.length >= 4, true, `${label}: color must have 4 channels`);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Math.abs(Number(actual[i]) - expected[i]) <= 1e-3, `${label}: channel ${i} expected ${expected[i]}, got ${actual[i]}`);
  }
}

function dispatchPointerMove(envBundle, x, y, timeStamp) {
  envBundle.screenCanvas.dispatch('pointermove', {
    clientX: x, clientY: y, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp,
  });
}

function dispatchClick(envBundle, x, y, pointerId, timeStamp) {
  envBundle.screenCanvas.dispatch('pointerdown', {
    clientX: x, clientY: y, button: 0, buttons: 1, pointerId, pointerType: 'mouse', timeStamp,
  });
  envBundle.screenCanvas.dispatch('pointerup', {
    clientX: x, clientY: y, button: 0, buttons: 0, pointerId, pointerType: 'mouse', timeStamp: timeStamp + 4,
  });
}

function fireHostResize(envBundle, width, height, dpr = 1) {
  envBundle.setViewport({ width, height, dpr });
  const listeners = envBundle.windowListeners.get('resize') || [];
  for (const fn of listeners.slice()) fn({ type: 'resize' });
}

// ---------------------------------------------------------------------------
// P1-1: StyleResolver integration (hover/focus paint, sibling selectors,
//       between-render inline style masking)
// ---------------------------------------------------------------------------

test('P1-1 hover and focus styles paint with the pseudo-state colors on text-containing buttons', async () => {
  const html = [
    '<html><head><style>',
    '#btn{width:100px;height:40px;background-color:#ff0000}',
    '#btn:hover{background-color:#00ff00}',
    '#btn:focus{background-color:#0000ff}',
    '</style></head><body><button id="btn">Start</button></body></html>',
  ].join('');
  const { boot, envBundle } = createRealBoot({ html });
  try {
    await boot.init();
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    const btn = boot.doc.getElementById('btn');
    assertRgba(boxWithSize(paintBoxes(boot), 100, 40).color, [1, 0, 0, 1], 'initial background');

    const rect = btn.getBoundingClientRect();
    dispatchPointerMove(envBundle, rect.x + rect.width / 2, rect.y + rect.height / 2, 20);
    assert.equal(btn._pseudo.has('hover'), true, 'real pointermove sets live :hover');
    const second = boot.render(32);
    assert.equal(second.rendered, true);
    assert.equal(btn._pseudo.has('hover'), true);
    const hoverBox = boxWithSize(paintBoxes(boot), 100, 40);
    assert.ok(hoverBox, 'hovered button box emitted');
    assertRgba(hoverBox.color, [0, 1, 0, 1], 'hover paint color (was stale red before the resolveNode wrap)');

    // Real pointer press focuses the button via air-input; :focus background must paint blue.
    envBundle.screenCanvas.dispatch('pointerdown', {
      clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2,
      button: 0, buttons: 1, pointerId: 2, pointerType: 'mouse', timeStamp: 40,
    });
    envBundle.screenCanvas.dispatch('pointerup', {
      clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2,
      button: 0, buttons: 0, pointerId: 2, pointerType: 'mouse', timeStamp: 44,
    });
    assert.equal(btn._pseudo.has('focus'), true, 'real pointer press sets live :focus');
    const third = boot.render(48);
    assert.equal(third.rendered, true);
    const focusBox = boxWithSize(paintBoxes(boot), 100, 40);
    assert.ok(focusBox, 'focused button box emitted');
    assertRgba(focusBox.color, [0, 0, 1, 1], 'focus paint color (was stale red before the resolveNode wrap)');
  } finally {
    boot.dispose();
  }
});

test('P1-1 sibling :hover combinator recomputes on text-less markup', async () => {
  const html = [
    '<html><head><style>',
    '#a{width:100px;height:40px;background:#ff0000}',
    '#b{width:50px;height:40px;background:#00ff00}',
    '#a:hover + #b{width:333px}',
    '</style></head><body><div id="a"></div><div id="b"></div></body></html>',
  ].join('');
  const { boot, envBundle } = createRealBoot({ html });
  try {
    await boot.init();
    boot.render(16);
    const a = boot.doc.getElementById('a');
    const b = boot.doc.getElementById('b');
    assert.equal(a.clientWidth, 100);
    assert.equal(b.clientWidth, 50);

    const rect = a.getBoundingClientRect();
    dispatchPointerMove(envBundle, rect.x + 20, rect.y + 20, 20);
    assert.equal(a._pseudo.has('hover'), true);
    const second = boot.render(32);
    assert.equal(second.rendered, true);
    assert.equal(b.clientWidth, 333, 'adjacent-sibling :hover rule applied to the sibling');

    dispatchPointerMove(envBundle, 600, 460, 40);
    assert.equal(a._pseudo.has('hover'), false);
    boot.render(48);
    assert.equal(b.clientWidth, 50, 'sibling width restored after hover leaves');
  } finally {
    boot.dispose();
  }
});

test('P1-1 sibling class/attribute and structural child-list changes recompute text-less sibling styles', async () => {
  const html = [
    '<html><head><style>',
    '.tab{width:100px;height:30px;background:#111111}',
    '.tab.active{background:#ff0000}',
    '.panel{width:640px;height:20px;background:#222222}',
    '.tab.active + .panel{width:333px}',
    '#t[data-open] + #p{height:44px}',
    '.item{width:10px;height:10px;background:#333333}',
    '.item:first-child{width:111px}',
    '.item:nth-child(2){width:222px}',
    '.item:last-child{width:333px}',
    '</style></head><body>',
    '<div id="t" class="tab"></div><div id="p" class="panel"></div>',
    '<div id="list"><div id="i1" class="item"></div><div id="i2" class="item"></div></div>',
    '</body></html>',
  ].join('');
  const { boot } = createRealBoot({ html });
  try {
    await boot.init();
    boot.render(16);
    const t = boot.doc.getElementById('t');
    const p = boot.doc.getElementById('p');
    assert.equal(p.clientWidth, 640);
    assert.equal(p.clientHeight, 20);

    t.className = 'tab active';
    const second = boot.render(32);
    assert.equal(second.rendered, true);
    assert.equal(p.clientWidth, 333, 'class mutation recomputed sibling combinator on text-less markup');

    t.setAttribute('data-open', '');
    boot.render(48);
    assert.equal(p.clientHeight, 44, 'attribute mutation recomputed attribute sibling selector');

    t.removeAttribute('data-open');
    boot.render(64);
    assert.equal(p.clientHeight, 20);

    const list = boot.doc.getElementById('list');
    const i1 = boot.doc.getElementById('i1');
    const i2 = boot.doc.getElementById('i2');
    assert.equal(i1.clientWidth, 111);
    assert.equal(i2.clientWidth, 333);
    const i0 = boot.doc.createElement('div');
    i0.id = 'i0';
    i0.className = 'item';
    list.insertBefore(i0, i1);
    boot.render(80);
    assert.equal(i0.clientWidth, 111, 'prepended first child matches :first-child');
    assert.equal(i1.clientWidth, 222, 'shifted second child matches :nth-child(2)');
    assert.equal(i2.clientWidth, 333, 'new last child matches :last-child');

    list.removeChild(i0);
    boot.render(96);
    assert.equal(i1.clientWidth, 111);
    assert.equal(i2.clientWidth, 333);
  } finally {
    boot.dispose();
  }
});

test('P1-1 inline display/pointer-events masking is honored by input hit testing between renders', async () => {
  const html = '<html><body><button id="btn" style="width:100px;height:40px">Start</button><script>bind</script></body></html>';
  const clicks = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      const btn = record.win.document.getElementById('btn');
      btn.addEventListener('click', () => clicks.push('click'));
    },
  });
  const { boot, envBundle } = createRealBoot({ html, evaluator });
  try {
    await boot.init();
    boot.render(16);
    const btn = boot.doc.getElementById('btn');
    const rect = btn.getBoundingClientRect();
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;

    dispatchClick(envBundle, cx, cy, 1, 10);
    assert.equal(clicks.length, 1, 'baseline click reaches the button');

    // No boot.render() between the inline mutation and the next input event.
    btn.style.display = 'none';
    btn.style.pointerEvents = 'none';
    dispatchClick(envBundle, cx, cy, 2, 30);
    assert.equal(clicks.length, 1, 'inline display:none/pointer-events:none suppresses clicks before the next render');

    // Restoring inline visibility also takes effect immediately.
    btn.style.display = 'block';
    btn.style.pointerEvents = 'auto';
    dispatchClick(envBundle, cx, cy, 3, 50);
    assert.equal(clicks.length, 2, 'restored inline style allows clicks before the next render');

    // pointer-events:none alone blocks the button while still visible.
    btn.style.pointerEvents = 'none';
    dispatchClick(envBundle, cx, cy, 4, 70);
    assert.equal(clicks.length, 2, 'inline pointer-events:none masks the button immediately');

    boot.render(32);
    assert.equal(clicks.length, 2, 'render reflects the masked state consistently');
  } finally {
    boot.dispose();
  }
});

test('P1-1 single-tree resolver reads node._pseudo and stamps styleRecord directly on the same node', () => {
  const doc = buildDocumentFromHtml('<html><body><div id="a"></div></body></html>');
  const a = doc.getElementById('a');
  const VP = { width: 100, height: 100, dpr: 1 };
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '#a', declarations: { color: 'rgb(10, 20, 30)' } },
    { selector: '#a:hover', declarations: { color: 'rgb(200, 10, 10)' } },
    { selector: '#a::before', declarations: { content: '"h"', color: 'rgb(1, 2, 3)' } },
  ]);
  const originals = {
    resolveTree: resolver.resolveTree,
    resolveDirty: resolver.resolveDirty,
    resolveNode: resolver.resolveNode,
    resolvePseudo: resolver.resolvePseudo,
    getRootFontSize: resolver.getRootFontSize,
  };
  const base = resolver.resolveNode(a, { viewport: VP });
  assert.ok(base, 'resolveNode returns the record');
  assert.equal(a.styleRecord, base, 'resolveNode stamps the resolved StyleRecord on the same node');
  assert.ok(Math.abs(readStyleF32(base, STYLE_U32.COLOR_R) - 10 / 255) < 1e-4, 'base color applies');

  a.setPseudoState('hover', true);
  const hovered = resolver.resolveNode(a, { viewport: VP });
  assert.notEqual(hovered, base, 'default pseudoStates source reads node._pseudo without a wrapper');
  assert.equal(a.styleRecord, hovered, 'hovered record is re-stamped on the same node');
  assert.ok(Math.abs(readStyleF32(hovered, STYLE_U32.COLOR_R) - 200 / 255) < 1e-4, 'hover color applies');

  const pseudo = resolver.resolvePseudo(a, '::before', { viewport: VP });
  assert.ok(pseudo, 'resolvePseudo resolves on the same tree and reads _pseudo');
  assert.equal(a.styleRecord, hovered, 'element record stays stamped after pseudo resolve');
  assert.equal(typeof resolver.getRootFontSize(a, { viewport: VP }), 'number');

  const tree = resolver.resolveTree(doc.documentElement, { viewport: VP });
  assert.equal(tree.styles.get(a), a.styleRecord, 'resolveTree resolves the same node resolver stamps');
  assert.equal(resolver.resolveTree, originals.resolveTree, 'resolver methods are never wrapped');
  assert.equal(resolver.resolveDirty, originals.resolveDirty);
  assert.equal(resolver.resolveNode, originals.resolveNode);
  assert.equal(resolver.resolvePseudo, originals.resolvePseudo);
  assert.equal(resolver.getRootFontSize, originals.getRootFontSize);
});

// ---------------------------------------------------------------------------
// M1497: focus/hover paint dirty survives synchronous geometry reads
// ---------------------------------------------------------------------------

function boxesWithSize(boxes, width, height) {
  return boxes
    .filter((box) => box && box.rect && Math.round(box.rect[2]) === width && Math.round(box.rect[3]) === height)
    .sort((a, b) => a.rect[0] - b.rect[0]);
}

test('M1497 press-focus paints blue on the next render and click-to-click focus switching repaints both buttons', async () => {
  const html = [
    '<html><head><style>',
    '#btnA{position:absolute;left:0px;top:0px;width:100px;height:40px;background-color:#ff0000}',
    '#btnB{position:absolute;left:200px;top:0px;width:100px;height:40px;background-color:#ff0000}',
    '#btnA:focus{background-color:#0000ff}',
    '#btnB:focus{background-color:#0000ff}',
    '</style></head><body><button id="btnA">A</button><button id="btnB">B</button></body></html>',
  ].join('');
  const { boot, envBundle, gl } = createRealBoot({ html });
  try {
    await boot.init();
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    let buttons = boxesWithSize(paintBoxes(boot), 100, 40);
    assert.equal(buttons.length, 2, 'both buttons emitted background boxes');
    assertRgba(buttons[0].color, [1, 0, 0, 1], 'btnA initial background');
    assertRgba(buttons[1].color, [1, 0, 0, 1], 'btnB initial background');

    const btnA = boot.doc.getElementById('btnA');
    const btnB = boot.doc.getElementById('btnB');
    const rectA = btnA.getBoundingClientRect();
    const rectB = btnB.getBoundingClientRect();
    assert.equal(rectA.x, 0);
    assert.equal(rectB.x, 200);

    dispatchClick(envBundle, rectA.x + rectA.width / 2, rectA.y + rectA.height / 2, 1, 20);
    assert.equal(btnA._pseudo.has('focus'), true, 'clicking btnA focuses it');
    const focusA = boot.render(32);
    assert.equal(focusA.rendered, true, 'focus change paints on the next render');
    buttons = boxesWithSize(paintBoxes(boot), 100, 40);
    assertRgba(buttons[0].color, [0, 0, 1, 1], 'btnA focused background is blue');
    assertRgba(buttons[1].color, [1, 0, 0, 1], 'btnB stays red');

    const statsAfterFocusA = boot.runtimeHandle.getStats();
    const drawsAfterFocusA = gl.callsOf('drawArraysInstanced').length;
    const idleAfterA = boot.render(48);
    assert.equal(idleAfterA.rendered, false, 'clean render after the focus paint skips');
    assert.equal(idleAfterA.assembly.reason, 'clean');
    assert.equal(gl.callsOf('drawArraysInstanced').length, drawsAfterFocusA, 'idle render after focus paint issues no draw');
    const statsAfterIdleA = boot.runtimeHandle.getStats();
    assert.equal(statsAfterIdleA.planBuilds, statsAfterFocusA.planBuilds, 'idle render after focus paint builds no plan');
    assert.equal(statsAfterIdleA.layoutCount, statsAfterFocusA.layoutCount, 'idle render after focus paint runs no layout');

    dispatchClick(envBundle, rectB.x + rectB.width / 2, rectB.y + rectB.height / 2, 2, 60);
    assert.equal(btnA._pseudo.has('focus'), false, 'clicking btnB blurs btnA');
    assert.equal(btnB._pseudo.has('focus'), true, 'clicking btnB focuses it');
    const focusB = boot.render(64);
    assert.equal(focusB.rendered, true, 'focus switch paints on the next render');
    buttons = boxesWithSize(paintBoxes(boot), 100, 40);
    assertRgba(buttons[0].color, [1, 0, 0, 1], 'btnA returns to red when focus moves to btnB');
    assertRgba(buttons[1].color, [0, 0, 1, 1], 'btnB focused background is blue');

    const statsAfterFocusB = boot.runtimeHandle.getStats();
    const drawsAfterFocusB = gl.callsOf('drawArraysInstanced').length;
    const idleAfterB = boot.render(80);
    assert.equal(idleAfterB.rendered, false, 'clean render after the focus switch skips');
    assert.equal(idleAfterB.assembly.reason, 'clean');
    assert.equal(gl.callsOf('drawArraysInstanced').length, drawsAfterFocusB, 'idle render after the focus switch issues no draw');
    const statsAfterIdleB = boot.runtimeHandle.getStats();
    assert.equal(statsAfterIdleB.planBuilds, statsAfterFocusB.planBuilds, 'idle render after the focus switch builds no plan');
    assert.equal(statsAfterIdleB.layoutCount, statsAfterFocusB.layoutCount, 'idle render after the focus switch runs no layout');
  } finally {
    boot.dispose();
  }
});

test('M1497 synchronous getBoundingClientRect/getComputedStyle reads between pointerdown and render keep the focus paint pending', async () => {
  const html = [
    '<html><head><style>',
    '#btn{width:100px;height:40px;background-color:#ff0000}',
    '#btn:focus{background-color:#0000ff}',
    '#probe{width:10px;height:10px;background-color:#222222}',
    '</style></head><body><button id="btn">Start</button><div id="probe"></div></body></html>',
  ].join('');
  const { boot, envBundle, gl } = createRealBoot({ html });
  try {
    await boot.init();
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    const btn = boot.doc.getElementById('btn');
    const probe = boot.doc.getElementById('probe');
    const rect = btn.getBoundingClientRect();
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;

    envBundle.screenCanvas.dispatch('pointerdown', {
      clientX: cx, clientY: cy, button: 0, buttons: 1, pointerId: 2, pointerType: 'mouse', timeStamp: 40,
    });
    assert.equal(btn._pseudo.has('focus'), true, 'pointerdown focuses the button');

    // Reads between pointerdown and render(): getComputedStyle resolves the focused style,
    // and a mutated node's getBoundingClientRect triggers the synchronous dirty geometry
    // flush. Neither read may consume the pending focus paint.
    assert.equal(boot.window.getComputedStyle(btn).backgroundColor, 'rgb(0, 0, 255)', 'computed style sees the focus color');

    const flushesBefore = boot.layout.getStats().geometryFlushes;
    probe.style.width = '30px';
    const probeRect = probe.getBoundingClientRect();
    assert.equal(probeRect.width, 30, 'dirty rect read flushed layout synchronously');
    assert.ok(boot.layout.getStats().geometryFlushes > flushesBefore, 'geometry flush ran during the read');
    assert.equal(boot.doc.hasPendingDirty(), false, 'the synchronous read drained the live dirty records');
    assert.equal(boot.window.getComputedStyle(btn).backgroundColor, 'rgb(0, 0, 255)');

    envBundle.screenCanvas.dispatch('pointerup', {
      clientX: cx, clientY: cy, button: 0, buttons: 0, pointerId: 2, pointerType: 'mouse', timeStamp: 44,
    });
    const drawsBefore = gl.callsOf('drawArraysInstanced').length;
    const third = boot.render(48);
    assert.equal(third.rendered, true, 'focus paint frame is not skipped after synchronous geometry reads');
    assert.ok(gl.callsOf('drawArraysInstanced').length > drawsBefore, 'the focus paint frame draws');
    const focusBox = boxWithSize(paintBoxes(boot), 100, 40);
    assert.ok(focusBox, 'focused button box emitted');
    assertRgba(focusBox.color, [0, 0, 1, 1], 'focus paint color survives intermediate synchronous reads');

    const idle = boot.render(64);
    assert.equal(idle.rendered, false, 'clean render after the focus paint skips');
    assert.equal(idle.assembly.reason, 'clean');
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// P1-2: layout feedback resize invalidation and viewport forwarding
// ---------------------------------------------------------------------------

test('P1-2 resize recomputes layout before game resize listeners and updates percent boxes', async () => {
  const html = [
    '<html><head><style>#r{width:50%;height:50px;background:#ff0000}</style></head>',
    '<body><div id="r"></div><script>watch</script></body></html>',
  ].join('');
  const resized = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      win.addEventListener('resize', () => {
        const r = win.document.getElementById('r');
        resized.push({ clientWidth: r.clientWidth, innerWidth: win.innerWidth });
      });
    },
  });
  const { boot, envBundle } = createRealBoot({ html, evaluator });
  try {
    await boot.init();
    boot.render(16);
    const r = boot.doc.getElementById('r');
    assert.equal(r.clientWidth, 320);
    assert.equal(typeof boot.layout.invalidateBoxes, 'function', 'layout feedback exports invalidateBoxes');
    assert.deepEqual(resized, []);

    fireHostResize(envBundle, 1000, 600, 1);
    assert.deepEqual(boot.viewport, { width: 1000, height: 600, dpr: 1 });
    assert.equal(r.clientWidth, 500, 'clientWidth inside game resize listener reads the fresh 50% box');
    assert.deepEqual(resized, [{ clientWidth: 500, innerWidth: 1000 }]);
    const plan = boot.lastComposite.plan.boxes.find((box) => box.rect && Math.round(box.rect[2]) === 500 && Math.round(box.rect[3]) === 50);
    assert.ok(plan, 'layout snapshot refreshed to 500px wide');
    assert.equal(boot.layout.getRect(r).width, 500);
    assert.equal(boot.screenCanvas.width, 1000);

    const next = boot.render(32);
    assert.equal(next.rendered, false, 'the synchronous resize layout refresh already rendered the frame');
    assert.equal(next.assembly.reason, 'clean');
    assert.equal(r.clientWidth, 500);
  } finally {
    boot.dispose();
  }
});

test('P1-2 explicit plain-object viewport stays live after host resize for assembly and renderer', async () => {
  const html = [
    '<html><head><style>#r{width:50%;height:40px;background:#0088ff}</style></head>',
    '<body><div id="r"></div></body></html>',
  ].join('');
  const { boot, envBundle } = createRealBoot({
    html,
    viewport: { width: 640, height: 480, dpr: 1 },
  });
  try {
    await boot.init();
    boot.render(16);
    const r = boot.doc.getElementById('r');
    assert.equal(r.clientWidth, 320);
    assert.deepEqual(boot.runtimeHandle.getStats().viewport, { width: 640, height: 480, dpr: 1 });
    assert.equal(boot.runtimeHandle.renderer.pixelWidth, 640, 'renderer starts at explicit viewport');

    fireHostResize(envBundle, 1000, 600, 1);
    assert.deepEqual(boot.viewport, { width: 1000, height: 600, dpr: 1 });
    assert.equal(boot.screenCanvas.width, 1000);
    assert.deepEqual(boot.runtimeHandle.getStats().viewport, { width: 1000, height: 600, dpr: 1 }, 'assembly viewport follows resize');
    assert.equal(boot.runtimeHandle.renderer.pixelWidth, 1000, 'renderer resized to the live viewport');
    assert.equal(r.clientWidth, 500);

    const after = boot.render(32);
    assert.equal(after.rendered, false, 'the synchronous resize layout refresh already rendered the frame');
    assert.equal(after.assembly.reason, 'clean');
    assert.deepEqual(boot.runtimeHandle.getStats().viewport, { width: 1000, height: 600, dpr: 1 });
    assert.equal(boot.runtimeHandle.renderer.pixelWidth, 1000);
    assert.equal(r.clientWidth, 500, 'percentage layout uses the resized viewport after render');
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// P1-3: WebGL2 context attributes for owned host / game getContext requests
// ---------------------------------------------------------------------------

function createContextSpyFactory(gl) {
  const calls = [];
  const seen = [];
  const canvas = {
    id: '',
    width: 0,
    height: 0,
    style: {},
    getContext(kind, attrs) {
      seen.push({ kind, attrs: attrs && typeof attrs === 'object' ? { ...attrs } : attrs });
      if (kind === 'webgl2') return gl;
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect() {
      return { left: 0, top: 0, width: this.width, height: this.height, right: this.width, bottom: this.height };
    },
  };
  function createHost(env, options) {
    const record = {
      argc: arguments.length,
      options: options && typeof options === 'object'
        ? {
          ...options,
          contextAttributes: options.contextAttributes && typeof options.contextAttributes === 'object'
            ? { ...options.contextAttributes }
            : options.contextAttributes,
        }
        : options,
      host: null,
    };
    calls.push(record);
    const base = createFakeHost({ gl });
    const host = base.host;
    const contextAttributes = {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: true,
      desynchronized: false,
      powerPreference: 'high-performance',
      ...(options && options.contextAttributes ? options.contextAttributes : {}),
    };
    let glContext = null;
    host.getScreenCanvas = () => canvas;
    host.getContextAttributes = () => ({ ...contextAttributes });
    host.getWebGL2Context = () => {
      if (glContext) return glContext;
      glContext = canvas.getContext('webgl2', { ...contextAttributes });
      if (!glContext) throw new Error('WebGL2 required: no fallback');
      return glContext;
    };
    host.onResize = () => () => {};
    record.host = host;
    return host;
  }
  return { createHost, calls, seen, canvas };
}

test('P1-3 owned host defaults to depth/antialias and forwards game WebGL2 context attributes', async () => {
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const spy = createContextSpyFactory(gl);
  const html = '<html><body><canvas id="gl" width="300" height="150"></canvas><script>setup</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const canvas = record.win.document.getElementById('gl');
      record.win.__gl = canvas.getContext('webgl2', {
        depth: true,
        antialias: false,
        preserveDrawingBuffer: true,
        powerPreference: 'low-power',
      });
    },
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    options: {
      html,
      evaluator: evaluator.evaluate,
      deps: { createBrowserHost: spy.createHost },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    assert.equal(spy.calls.length, 2, 'owned host recreated once to apply game-requested context attributes');
    assert.deepEqual(spy.calls[0].options.contextAttributes, { depth: true, antialias: true, preserveDrawingBuffer: true }, 'default owned host requests 3D-appropriate depth/antialias and a preserved drawing buffer (M609)');
    assert.equal(spy.calls[1].argc, 2);
    assert.equal(spy.calls[1].options.canvas, spy.canvas, 'recreated host reuses the existing screen canvas');
    assert.equal(spy.calls[1].options.contextAttributes.depth, true);
    assert.equal(spy.calls[1].options.contextAttributes.antialias, false);
    assert.equal(spy.calls[1].options.contextAttributes.preserveDrawingBuffer, true);
    assert.equal(spy.calls[1].options.contextAttributes.powerPreference, 'low-power');
    assert.ok(spy.seen.length >= 1, 'screen canvas getContext was called');
    const attrs = spy.seen[spy.seen.length - 1].attrs;
    assert.equal(spy.seen[spy.seen.length - 1].kind, 'webgl2');
    assert.equal(attrs.depth, true, 'screen canvas receives depth:true');
    assert.equal(attrs.antialias, false, 'game-requested antialias:false wins over the boot default');
    assert.equal(attrs.preserveDrawingBuffer, true, 'game-requested preserveDrawingBuffer forwarded');
    assert.equal(attrs.powerPreference, 'low-power');
    assert.equal(boot.window.__gl, gl);
    assert.equal(boot.getSharedWebGLContext(), gl);
    assert.equal(boot.platform, spy.calls[1].host, 'boot platform switched to the recreated host');
  } finally {
    boot.dispose();
  }
});

test('P1-3 game getContext(webgl2, {depth:true, antialias:true}) reaches the screen canvas without needless recreation', async () => {
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const spy = createContextSpyFactory(gl);
  const html = '<html><body><canvas id="gl" width="64" height="32"></canvas><script>setup</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const canvas = record.win.document.getElementById('gl');
      record.win.__gl = canvas.getContext('webgl2', { depth: true, antialias: true });
    },
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    options: {
      html,
      evaluator: evaluator.evaluate,
      deps: { createBrowserHost: spy.createHost },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    assert.equal(spy.calls.length, 1, 'matching context attributes need no host recreation');
    assert.deepEqual(spy.calls[0].options.contextAttributes, { depth: true, antialias: true, preserveDrawingBuffer: true });
    assert.ok(spy.seen.length >= 1);
    const attrs = spy.seen[0].attrs;
    assert.equal(attrs.depth, true);
    assert.equal(attrs.antialias, true);
    assert.equal(boot.window.__gl, gl);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// P1-4: init resize/microtask dispose race and narrow render-only dirty mask
// ---------------------------------------------------------------------------

test('P1-4 dispose during synchronous host.onResize subscription rejects init as DISPOSED and unsubscribes', async () => {
  const envBundle = createFakeEnv();
  const hostBundle = createFakeHost({ gl: envBundle.gl });
  let offCalls = 0;
  hostBundle.host.onResize = (cb) => {
    cb({ width: 320, height: 200, dpr: 1 });
    return () => { offCalls += 1; };
  };
  let boot = null;
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.addEventListener('resize', () => {
        if (boot && typeof boot.dispose === 'function') boot.dispose();
      });
    },
  });
  const stubAssembly = createStubAssemblyFactory();
  boot = createAirGameBoot({
    env: envBundle.env,
    host: hostBundle.host,
    baseUrl: undefined,
    options: {
      html: '<html><body><p>x</p><script>watch</script></body></html>',
      evaluator: evaluator.evaluate,
      deps: { createAssembly: stubAssembly },
    },
  });
  const p = boot.init();
  await assert.rejects(p, (err) => {
    assert.equal(err.code, CODES.DISPOSED);
    return true;
  });
  assert.equal(boot.disposed, true);
  assert.equal(boot.state, 'disposed');
  assert.equal(boot.getDiagnostics().state, 'disposed');
  assert.equal(offCalls, 1, 'resize unsubscribe returned after dispose is still invoked');
  assert.equal(stubAssembly.instances[0].record.disposeCalls, 1);
  assert.throws(() => boot.render(16), (err) => err.code === CODES.DISPOSED);
});

test('P1-4 dispose in a microtask queued from host.onResize makes init reject instead of resolving ready', async () => {
  const envBundle = createFakeEnv();
  const hostBundle = createFakeHost({ gl: envBundle.gl });
  let offCalls = 0;
  let disposedScheduled = false;
  let boot = null;
  hostBundle.host.onResize = (cb) => {
    cb({ width: 400, height: 300, dpr: 1 });
    if (!disposedScheduled) {
      disposedScheduled = true;
      // Queue dispose after runInit's synchronous tail but before init()'s await continuation.
      Promise.resolve().then(() => boot.dispose());
    }
    return () => { offCalls += 1; };
  };
  const stubAssembly = createStubAssemblyFactory();
  boot = createAirGameBoot({
    env: envBundle.env,
    host: hostBundle.host,
    baseUrl: undefined,
    options: {
      html: '<html><body><p>x</p></body></html>',
      deps: { createAssembly: stubAssembly },
    },
  });
  await assert.rejects(boot.init(), (err) => {
    assert.equal(err.code, CODES.DISPOSED);
    return true;
  });
  assert.equal(boot.disposed, true);
  assert.equal(boot.state, 'disposed');
  assert.equal(boot.getDiagnostics().state, 'disposed');
  assert.equal(offCalls, 1, 'resize subscription removed by dispose');
  assert.throws(() => boot.render(16), (err) => err.code === CODES.DISPOSED);
});

test('P1-4 webgl2-3d per-frame redraw uses a narrow dirty mask instead of full style invalidation', async () => {
  const items = [];
  for (let i = 0; i < 60; i += 1) {
    items.push(`<div class="hud" style="width:20px;height:12px;background:#00ff00">${i}</div>`);
  }
  const html = `<html><body><canvas id="gl" width="300" height="150"></canvas>${items.join('')}<script>loop</script></body></html>`;
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const gl = win.document.getElementById('gl').getContext('webgl2');
      const tick = () => {
        gl.clear(gl.COLOR_BUFFER_BIT);
        win.requestAnimationFrame(tick);
      };
      win.requestAnimationFrame(tick);
    },
  });
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    options: { html, evaluator: evaluator.evaluate },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    const resolver = boot.runtimeHandle.styleResolver;
    const totalElements = 1 + 60;
    boot.render(16);
    resolver.resetStats();
    const drawsBefore = gl.callsOf('drawArraysInstanced').length;
    const second = boot.render(32);
    const third = boot.render(48);
    assert.equal(second.rendered, true, 'frame 2 still renders the AIR1 overlay');
    assert.equal(third.rendered, true, 'frame 3 still renders the AIR1 overlay');
    assert.ok(gl.callsOf('drawArraysInstanced').length > drawsBefore, 'overlay draw calls still submitted each frame');
    assert.ok(
      resolver.stats.recomputedCount <= 4,
      `expected narrow style recompute (<=4 StyleRecords over 2 frames), got ${resolver.stats.recomputedCount}`,
    );
    assert.ok(
      resolver.stats.recomputedCount < totalElements,
      'must not invalidate every element in the DOM every frame',
    );
  } finally {
    boot.dispose();
  }
});
