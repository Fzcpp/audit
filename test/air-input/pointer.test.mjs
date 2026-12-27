import test from 'node:test';
import assert from 'node:assert/strict';

import {
  airLayoutBox, collect, collectAll, ev, makeHarness, names, rect,
} from './helpers.mjs';

function basicScene(bridgeOptions = {}) {
  const h = makeHarness({ bridge: bridgeOptions });
  h.d.body.innerHTML = '<div id="stage"><button id="btn"><span id="label">Go</span></button><div id="side"></div></div>';
  h.stage = h.d.getElementById('stage');
  h.btn = h.d.getElementById('btn');
  h.label = h.d.getElementById('label');
  h.side = h.d.getElementById('side');
  h.setRect(h.stage, rect(0, 0, 400, 200));
  h.setRect(h.btn, rect(10, 10, 100, 40));
  h.setRect(h.label, rect(20, 20, 40, 20));
  h.setRect(h.side, rect(200, 10, 100, 40));
  return h;
}

function clickAt(h, x, y, timeStamp, extra = {}) {
  const down = { pointerId: 1, buttons: 1, timeStamp, ...extra };
  const up = { pointerId: 1, buttons: 0, timeStamp: timeStamp + 5, ...extra };
  return [h.bridge.handleInput(ev('pointerdown', x, y, down)), h.bridge.handleInput(ev('pointerup', x, y, up))];
}

test('pointerdown follows capture -> target -> bubble with normalized fields', () => {
  const h = basicScene();
  const log = [];
  const mark = (label) => (e) => log.push(`${label}:${e.eventPhase}`);
  h.d.addEventListener('pointerdown', mark('doc-cap'), true);
  h.stage.addEventListener('pointerdown', mark('stage-cap'), true);
  h.btn.addEventListener('pointerdown', mark('btn'));
  h.stage.addEventListener('pointerdown', mark('stage-bub'));
  h.d.addEventListener('pointerdown', mark('doc-bub'));
  let seen = null;
  h.btn.addEventListener('pointerdown', (e) => { seen = e; });
  const ok = h.bridge.handleInput(ev('pointerdown', 80, 20, {
    pointerId: 7, buttons: 1, ctrlKey: true, shiftKey: true, altKey: true, metaKey: true, timeStamp: 1200,
  }));
  assert.equal(ok, true);
  assert.deepEqual(log, ['doc-cap:1', 'stage-cap:1', 'btn:2', 'stage-bub:3', 'doc-bub:3']);
  assert.ok(seen);
  assert.equal(seen.type, 'pointerdown');
  assert.equal(seen.target, h.btn);
  assert.equal(seen.currentTarget, null);
  assert.equal(seen.bubbles, true);
  assert.equal(seen.cancelable, true);
  assert.equal(seen.defaultPrevented, false);
  assert.equal(seen.x, 80);
  assert.equal(seen.y, 20);
  assert.equal(seen.clientX, 80);
  assert.equal(seen.clientY, 20);
  assert.equal(seen.pointerId, 7);
  assert.equal(seen.pointerType, 'mouse');
  assert.equal(seen.isPrimary, true);
  assert.equal(seen.button, 0);
  assert.equal(seen.buttons, 1);
  assert.equal(seen.ctrlKey, true);
  assert.equal(seen.shiftKey, true);
  assert.equal(seen.altKey, true);
  assert.equal(seen.metaKey, true);
  assert.equal(seen.detail, 0);
  assert.equal(seen.timeStamp, 1200);
  const st = h.bridge.getState();
  assert.equal(st.pointers.length, 1);
  assert.equal(st.pointers[0].pointerId, 7);
  assert.equal(st.pointers[0].target, h.btn);
  assert.equal(st.lastHit.target, h.btn);
  assert.equal(st.lastEvent.type, 'pointerdown');
  assert.equal(st.stats.pointerdown, 1);
});

test('pointermove and pointerup hit-test independently and bubble to document', () => {
  const h = basicScene();
  const log = [];
  const doc = h.d;
  h.d.addEventListener('pointermove', (e) => log.push(['doc-move', e.target]));
  h.d.addEventListener('pointerup', (e) => log.push(['doc-up', e.target]));
  h.side.addEventListener('pointermove', (e) => log.push(['side-move', e.target, e.x, e.y, e.buttons]));
  h.side.addEventListener('pointerup', (e) => log.push(['side-up', e.target, e.buttons]));
  h.bridge.handleInput(ev('pointerdown', 80, 20, { pointerId: 3, buttons: 1 }));
  h.bridge.handleInput(ev('pointermove', 220, 20, { pointerId: 3, buttons: 1 }));
  h.bridge.handleInput(ev('pointerup', 225, 25, { pointerId: 3, buttons: 0 }));
  assert.deepEqual(log, [
    ['side-move', h.side, 220, 20, 1],
    ['doc-move', h.side],
    ['side-up', h.side, 0],
    ['doc-up', h.side],
  ]);
  const st = h.bridge.getState();
  assert.equal(st.pointers.length, 0);
  assert.equal(st.activeChain.length, 0);
  assert.equal(st.lastHit.target, h.side);
  assert.equal(st.stats.pointermove, 1);
  assert.equal(st.stats.pointerup, 1);
  assert.equal(st.stats.clicks, 0);
});

test('mouse-like pointer events synthesize compatibility mouse events in browser order', () => {
  const h = basicScene();
  const log = [];
  const push = (label) => (e) => log.push([label, e.target, e.x, e.y, e.button, e.buttons, e.detail]);
  h.btn.addEventListener('pointerdown', push('pointerdown'));
  h.btn.addEventListener('mousedown', push('mousedown'));
  h.btn.addEventListener('pointermove', push('pointermove'));
  h.btn.addEventListener('mousemove', push('mousemove'));
  h.btn.addEventListener('pointerup', push('pointerup'));
  h.btn.addEventListener('mouseup', push('mouseup'));
  h.btn.addEventListener('click', push('click'));
  assert.equal(h.bridge.handleInput(ev('pointerdown', 80, 20, { pointerId: 1, buttons: 1, timeStamp: 1000 })), true);
  assert.equal(h.bridge.handleInput(ev('pointermove', 82, 22, { pointerId: 1, buttons: 1, timeStamp: 1004 })), true);
  assert.equal(h.bridge.handleInput(ev('pointerup', 82, 22, { pointerId: 1, buttons: 0, timeStamp: 1008 })), true);
  assert.deepEqual(log.map((r) => r[0]), [
    'pointerdown', 'mousedown', 'pointermove', 'mousemove', 'pointerup', 'mouseup', 'click',
  ]);
  assert.deepEqual(log[1], ['mousedown', h.btn, 80, 20, 0, 1, 0]);
  assert.deepEqual(log[3], ['mousemove', h.btn, 82, 22, 0, 1, 0]);
  assert.deepEqual(log[5], ['mouseup', h.btn, 82, 22, 0, 0, 0]);
  assert.equal(log[6][1], h.btn);
  assert.equal(log[6][6], 1);
  const mouseDown = new Map();
  h.btn.addEventListener('mousedown', (e) => mouseDown.set('ev', e));
  h.bridge.handleInput(ev('pointerdown', 80, 20, { pointerId: 1, buttons: 1, timeStamp: 2000 }));
  assert.equal(mouseDown.get('ev').pointerId, undefined);
  assert.equal(h.bridge.getState().stats.compatMouse, 4);
});

test('pointerdown preventDefault suppresses focus, click and compatibility mouse events', () => {
  const h = basicScene();
  const log = [];
  collectAll(h.btn, ['pointerdown', 'pointermove', 'pointerup', 'mousedown', 'mouseup', 'click', 'mousemove'], log);
  h.btn.addEventListener('pointerdown', (e) => e.preventDefault());
  const downOk = h.bridge.handleInput(ev('pointerdown', 80, 20, { pointerId: 1, buttons: 1, timeStamp: 1000 }));
  assert.equal(downOk, false);
  assert.deepEqual(names(log), ['pointerdown']);
  let st = h.bridge.getState();
  assert.equal(st.activeChain[0], h.btn);
  assert.equal(st.activeChain.includes(h.stage), true);
  assert.equal(st.activeChain.includes(h.d.documentElement), true);
  assert.equal(h.d.activeElement, h.d.body);
  assert.equal(h.btn.matches(':active'), true);
  assert.equal(h.stage.matches(':active'), true);

  const moveOk = h.bridge.handleInput(ev('pointermove', 84, 20, { pointerId: 1, buttons: 1, timeStamp: 1004 }));
  assert.equal(moveOk, true);
  const upOk = h.bridge.handleInput(ev('pointerup', 84, 20, { pointerId: 1, buttons: 0, timeStamp: 1008 }));
  assert.equal(upOk, true);
  assert.deepEqual(names(log), ['pointerdown', 'pointermove', 'pointerup']);
  st = h.bridge.getState();
  assert.equal(st.activeChain.length, 0);
  assert.equal(st.stats.clicks, 0);
  assert.equal(st.stats.compatMouse, 0);
  assert.equal(h.d.activeElement, h.d.body);
});

test('touch pointerType skips compatibility mouse events and synthesizes tap click', () => {
  const h = basicScene();
  const log = [];
  collectAll(h.btn, ['pointerdown', 'pointermove', 'pointerup', 'mousedown', 'mousemove', 'mouseup', 'click'], log);
  h.bridge.handleInput(ev('pointerdown', 80, 20, {
    pointerId: 11, pointerType: 'touch', buttons: 1, timeStamp: 2000,
  }));
  let st = h.bridge.getState();
  assert.equal(st.hovered, h.btn);
  assert.equal(st.pointers[0].pointerType, 'touch');
  assert.equal(st.pointers[0].isPrimary, true);
  h.bridge.handleInput(ev('pointermove', 82, 20, {
    pointerId: 11, pointerType: 'touch', buttons: 1, timeStamp: 2004,
  }));
  h.bridge.handleInput(ev('pointerup', 82, 20, {
    pointerId: 11, pointerType: 'touch', buttons: 0, timeStamp: 2008,
  }));
  assert.deepEqual(names(log), ['pointerdown', 'pointermove', 'pointerup', 'click']);
  const click = log[log.length - 1];
  assert.equal(click.pointerType, 'touch');
  assert.equal(click.pointerId, 11);
  assert.equal(click.detail, 1);
  assert.equal(click.cancelable, true);
  st = h.bridge.getState();
  assert.equal(st.hovered, null);
  assert.equal(st.stats.compatMouse, 0);
  assert.equal(st.stats.clicks, 1);
  assert.equal(h.d.activeElement, h.btn);
});

test('node.setPointerCapture retargets subsequent pointermove/pointerup and click follows capture', () => {
  const h = basicScene({ clickThresholdPx: 10 });
  h.setRect(h.side, rect(110, 10, 100, 40));
  const log = [];
  collectAll(h.btn, ['pointerdown', 'gotpointercapture', 'pointermove', 'pointerup', 'lostpointercapture', 'click'], log);
  h.btn.addEventListener('pointerdown', (e) => {
    assert.equal(e.target.setPointerCapture(e.pointerId), true);
  });
  h.bridge.handleInput(ev('pointerdown', 108, 20, { pointerId: 5, buttons: 1, timeStamp: 3000 }));
  let st = h.bridge.getState();
  assert.deepEqual(st.captures.map((c) => [c.pointerId, c.target]), [[5, h.btn]]);
  assert.equal(h.bridge.hasPointerCapture(5, h.btn), true);
  assert.equal(h.bridge.hasPointerCapture(5, h.side), false);
  assert.equal(h.bridge.hasPointerCapture(5), true);
  assert.deepEqual(names(log), ['pointerdown', 'gotpointercapture']);

  h.bridge.handleInput(ev('pointermove', 114, 20, { pointerId: 5, buttons: 1, timeStamp: 3004 }));
  st = h.bridge.getState();
  assert.equal(log[2].type, 'pointermove');
  assert.equal(log[2].target, h.btn);
  assert.equal(st.lastHit.target, h.side);
  assert.equal(st.hovered, h.btn, 'hover follows the capture target instead of the raw hit');

  h.bridge.handleInput(ev('pointerup', 114, 20, { pointerId: 5, buttons: 0, timeStamp: 3008 }));
  assert.deepEqual(names(log), ['pointerdown', 'gotpointercapture', 'pointermove', 'pointerup', 'lostpointercapture', 'click']);
  assert.equal(log[3].target, h.btn);
  assert.equal(log[3].x, 114);
  assert.equal(log[4].target, h.btn);
  assert.equal(log[5].target, h.btn);
  assert.equal(log[5].detail, 1);
  st = h.bridge.getState();
  assert.equal(st.captures.length, 0);
  assert.equal(st.pointers.length, 0);
  assert.equal(st.hovered, h.side, 'hover is recomputed from the release position after capture ends');
  assert.equal(h.btn._hasPseudo('hover'), false);
  assert.equal(h.side._hasPseudo('hover'), true);
});

test('bridge set/releasePointerCapture switches targets, validates input and reverts hit-testing', () => {
  const h = basicScene({ clickThresholdPx: 10 });
  h.setRect(h.side, rect(110, 10, 100, 40));
  const btnLog = [];
  const stageLog = [];
  const noteBtn = (e) => btnLog.push([e.type, e.target]);
  const noteStage = (e) => stageLog.push([e.type, e.target]);
  h.btn.addEventListener('gotpointercapture', noteBtn);
  h.btn.addEventListener('lostpointercapture', noteBtn);
  h.stage.addEventListener('gotpointercapture', noteStage);
  h.stage.addEventListener('lostpointercapture', noteStage);
  assert.equal(h.bridge.hasPointerCapture(8), false);
  h.bridge.handleInput(ev('pointerdown', 108, 20, { pointerId: 8, buttons: 1, timeStamp: 4000 }));
  assert.equal(h.bridge.setPointerCapture(8, h.btn), true);
  assert.equal(h.bridge.setPointerCapture(8, h.btn), true, 'same target is idempotent');
  assert.equal(h.bridge.setPointerCapture(8, h.stage), true);
  assert.equal(h.bridge.hasPointerCapture(8, h.stage), true);
  assert.equal(h.bridge.hasPointerCapture(8, h.btn), false);
  assert.deepEqual(btnLog, [['gotpointercapture', h.btn], ['lostpointercapture', h.btn]]);
  assert.deepEqual(stageLog, [
    ['gotpointercapture', h.btn],
    ['lostpointercapture', h.btn],
    ['gotpointercapture', h.stage],
  ]);
  assert.equal(h.bridge.releasePointerCapture(8, h.btn), false);
  assert.equal(h.bridge.hasPointerCapture(8, h.stage), true);
  assert.equal(h.bridge.releasePointerCapture(8, h.stage), true);
  assert.deepEqual(stageLog[stageLog.length - 1], ['lostpointercapture', h.stage]);
  assert.equal(stageLog.length, 4);
  assert.equal(h.bridge.releasePointerCapture(8), false);
  assert.equal(h.bridge.setPointerCapture('nope', h.btn), false);
  assert.equal(h.bridge.setPointerCapture(NaN, h.btn), false);
  assert.equal(h.bridge.setPointerCapture(8, {}), false);

  const sideMoves = [];
  h.side.addEventListener('pointermove', (e) => sideMoves.push(e.target));
  h.bridge.handleInput(ev('pointermove', 114, 20, { pointerId: 8, buttons: 1, timeStamp: 4004 }));
  assert.deepEqual(sideMoves, [h.side]);
  const clicks = [];
  h.d.addEventListener('click', (e) => clicks.push(e.target));
  h.bridge.handleInput(ev('pointerup', 114, 20, { pointerId: 8, buttons: 0, timeStamp: 4008 }));
  // M862：捕获已释放后裸命中跨 btn→side 松开（6px < 阈值 10），click 目标升共同祖先 stage。
  assert.deepEqual(clicks, [h.stage], 'released capture + cross-sibling release clicks the common ancestor');
});

test('capture on a disconnected node is auto-released on next pointer event', () => {
  const h = basicScene();
  const log = [];
  collectAll(h.side, ['pointermove', 'pointerup'], log);
  h.bridge.handleInput(ev('pointerdown', 80, 20, { pointerId: 9, buttons: 1, timeStamp: 5000 }));
  assert.equal(h.bridge.setPointerCapture(9, h.btn), true);
  const lostDoc = [];
  const lostNode = [];
  const order = [];
  h.d.addEventListener('lostpointercapture', (e) => {
    lostDoc.push(e);
    order.push(['lost', e.target, e.pointerId]);
  });
  h.btn.addEventListener('lostpointercapture', (e) => lostNode.push(e));
  h.d.addEventListener('pointermove', (e) => order.push(['move', e.target]));
  h.stage.removeChild(h.btn);
  assert.equal(h.bridge.hasPointerCapture(9, h.btn), true);
  h.bridge.handleInput(ev('pointermove', 220, 20, { pointerId: 9, buttons: 1, timeStamp: 5004 }));
  const st = h.bridge.getState();
  assert.equal(st.captures.length, 0);
  assert.equal(st.lastHit.target, h.side);
  assert.deepEqual(log.map((e) => [e.type, e.target]), [['pointermove', h.side]]);
  assert.equal(st.stats.captureReleases, 1);
  assert.equal(lostNode.length, 0, 'detached capture node must not receive lostpointercapture');
  assert.equal(lostDoc.length, 1, 'removed capture node releases lostpointercapture on the document');
  assert.equal(lostDoc[0].type, 'lostpointercapture');
  assert.equal(lostDoc[0].target, h.d);
  assert.equal(lostDoc[0].pointerId, 9);
  assert.equal(lostDoc[0].bubbles, true);
  assert.deepEqual(order, [['lost', h.d, 9], ['move', h.side]], 'lostpointercapture precedes the next pointermove');
});

test('click threshold: within threshold clicks, beyond threshold cancels, drag back does not click', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="pad"></div>';
  const pad = h.d.getElementById('pad');
  h.setRect(pad, rect(0, 0, 300, 300));
  const clicks = [];
  pad.addEventListener('click', (e) => clicks.push(e));
  const down = (x, y, ts) => h.bridge.handleInput(ev('pointerdown', x, y, { pointerId: 1, buttons: 1, timeStamp: ts }));
  const move = (x, y, ts) => h.bridge.handleInput(ev('pointermove', x, y, { pointerId: 1, buttons: 1, timeStamp: ts }));
  const up = (x, y, ts) => h.bridge.handleInput(ev('pointerup', x, y, { pointerId: 1, buttons: 0, timeStamp: ts }));

  down(50, 50, 1000);
  move(50, 54, 1004);
  up(50, 54, 1008);
  assert.equal(clicks.length, 1, 'exactly threshold distance (4px) still clicks');

  down(100, 100, 2000);
  move(100, 104.1, 2004);
  up(100, 104.1, 2008);
  assert.equal(clicks.length, 1, '4.1px exceeds default threshold');

  down(120, 120, 3000);
  move(140, 120, 3004);
  move(120, 120, 3008);
  up(120, 120, 3012);
  assert.equal(clicks.length, 1, 'moving away then back stays cancelled');
  assert.equal(h.bridge.getState().pointers.length, 0);

  const h2 = makeHarness({ bridge: { clickThresholdPx: 10 } });
  h2.d.body.innerHTML = '<div id="pad"></div>';
  const pad2 = h2.d.getElementById('pad');
  h2.setRect(pad2, rect(0, 0, 300, 300));
  let clicks2 = 0;
  pad2.addEventListener('click', () => { clicks2 += 1; });
  h2.bridge.handleInput(ev('pointerdown', 50, 50, { pointerId: 1, buttons: 1, timeStamp: 1000 }));
  h2.bridge.handleInput(ev('pointermove', 56, 58, { pointerId: 1, buttons: 1, timeStamp: 1004 }));
  h2.bridge.handleInput(ev('pointerup', 56, 58, { pointerId: 1, buttons: 0, timeStamp: 1008 }));
  assert.equal(clicks2, 1, 'custom 10px threshold accepts 10px diagonal');
});

test('click requires same down/up target without capture even within threshold (M862: crosses to common ancestor)', () => {
  const h = makeHarness({ bridge: { clickThresholdPx: 20 } });
  h.d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = h.d.getElementById('a');
  const b = h.d.getElementById('b');
  h.setRect(a, rect(0, 0, 100, 100));
  h.setRect(b, rect(100, 0, 100, 100));
  const clicks = [];
  h.d.addEventListener('click', (e) => clicks.push(e.target));
  h.bridge.handleInput(ev('pointerdown', 98, 50, { pointerId: 1, buttons: 1, timeStamp: 1000 }));
  assert.equal(h.bridge.getState().pointers[0].target, a);
  h.bridge.handleInput(ev('pointerup', 102, 50, { pointerId: 1, buttons: 0, timeStamp: 1010 }));
  // M862：a/b 同属 body，阈值内跨兄弟松开的 click 目标升为共同祖先 body
  // （与 Chrome 一致；此前口径为不合成，已被 M862 G1 取代并锁定于 m862-gaps）。
  assert.deepEqual(clicks, [h.d.body], 'down on a, up on b within threshold clicks the common ancestor');
  assert.equal(h.bridge.getState().lastHit.target, b);
  clicks.length = 0;

  h.bridge.handleInput(ev('pointerdown', 90, 50, { pointerId: 1, buttons: 1, timeStamp: 2000 }));
  h.bridge.handleInput(ev('pointermove', 95, 52, { pointerId: 1, buttons: 1, timeStamp: 2004 }));
  h.bridge.handleInput(ev('pointerup', 95, 52, { pointerId: 1, buttons: 0, timeStamp: 2008 }));
  assert.deepEqual(clicks, [a]);
});

test('click detail increments within interval and distance, resets on time gap or target change', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = h.d.getElementById('a');
  const b = h.d.getElementById('b');
  h.setRect(a, rect(0, 0, 100, 100));
  h.setRect(b, rect(200, 0, 100, 100));
  const details = [];
  h.d.addEventListener('click', (e) => details.push([e.target, e.detail]));
  clickAt(h, 50, 50, 1000);
  clickAt(h, 52, 50, 1200);
  clickAt(h, 50, 51, 1400);
  clickAt(h, 50, 50, 2000);
  clickAt(h, 250, 50, 2050);
  clickAt(h, 250, 50, 2060);
  clickAt(h, 50, 50, 6000);
  assert.deepEqual(details, [
    [a, 1], [a, 2], [a, 3], [a, 1], [b, 1], [b, 2], [a, 1],
  ]);
  assert.equal(h.bridge.getState().lastClick.detail, 1);
  assert.equal(h.bridge.getState().lastClick.target, a);

  const h2 = makeHarness({ bridge: { clickIntervalMs: 100 } });
  h2.d.body.innerHTML = '<div id="a"></div>';
  const a2 = h2.d.getElementById('a');
  h2.setRect(a2, rect(0, 0, 100, 100));
  const d2 = [];
  a2.addEventListener('click', (e) => d2.push(e.detail));
  clickAt(h2, 50, 50, 1000);
  clickAt(h2, 50, 50, 1050);
  clickAt(h2, 50, 50, 1200);
  assert.deepEqual(d2, [1, 2, 1]);
});

test('multi-pointer tracking: independent presses, union active chain, independent clicks', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = h.d.getElementById('a');
  const b = h.d.getElementById('b');
  h.setRect(a, rect(0, 0, 100, 100));
  h.setRect(b, rect(100, 0, 100, 100));
  const clicks = [];
  h.d.addEventListener('click', (e) => clicks.push([e.target, e.pointerId]));
  const touch = { pointerType: 'touch' };

  h.bridge.handleInput(ev('pointerdown', 10, 10, { ...touch, pointerId: 11, buttons: 1, timeStamp: 1000 }));
  h.bridge.handleInput(ev('pointerdown', 150, 10, { ...touch, pointerId: 12, buttons: 1, timeStamp: 1002 }));
  let st = h.bridge.getState();
  assert.equal(st.pointers.length, 2);
  assert.deepEqual(st.pointers.map((p) => p.pointerId).sort(), [11, 12]);
  assert.equal(st.pointers.find((p) => p.pointerId === 11).isPrimary, true);
  assert.equal(st.pointers.find((p) => p.pointerId === 12).isPrimary, false);
  assert.equal(st.activeChain.includes(a), true);
  assert.equal(st.activeChain.includes(b), true);
  assert.equal(st.hovered, b);
  assert.equal(h.d.activeElement, h.d.body, 'plain div targets are not focusable');

  h.bridge.handleInput(ev('pointerup', 10, 10, { ...touch, pointerId: 11, buttons: 0, timeStamp: 1010 }));
  st = h.bridge.getState();
  assert.equal(st.pointers.length, 1);
  assert.equal(st.pointers[0].pointerId, 12);
  assert.equal(st.activeChain.includes(a), false);
  assert.equal(st.activeChain.includes(b), true);
  assert.equal(st.hovered, b, 'second touch keeps hover until it ends');

  h.bridge.handleInput(ev('pointermove', 152, 10, { ...touch, pointerId: 12, buttons: 1, timeStamp: 1014 }));
  assert.equal(h.bridge.getState().pointers[0].x, 152);
  assert.equal(h.bridge.getState().pointers[0].moved, false);
  h.bridge.handleInput(ev('pointerup', 152, 10, { ...touch, pointerId: 12, buttons: 0, timeStamp: 1018 }));
  st = h.bridge.getState();
  assert.equal(st.pointers.length, 0);
  assert.equal(st.activeChain.length, 0);
  assert.equal(st.hovered, null);
  assert.deepEqual(clicks, [[a, 11], [b, 12]]);
});

test('pointercancel releases capture and press, never clicks or synthesizes mouseup', () => {
  const h = basicScene();
  const log = [];
  const btnLog = [];
  collectAll(h.btn, ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click', 'mouseup', 'lostpointercapture'], log);
  collectAll(h.btn, ['gotpointercapture'], btnLog);
  h.btn.addEventListener('pointerdown', (e) => e.target.setPointerCapture(e.pointerId));
  h.bridge.handleInput(ev('pointerdown', 80, 20, { pointerType: 'touch', pointerId: 21, buttons: 1, timeStamp: 1000 }));
  h.bridge.handleInput(ev('pointermove', 82, 20, { pointerType: 'touch', pointerId: 21, buttons: 1, timeStamp: 1004 }));
  const ok = h.bridge.handleInput(ev('pointercancel', 82, 20, {
    pointerType: 'touch', pointerId: 21, buttons: 0, timeStamp: 1008,
  }));
  assert.equal(ok, true);
  assert.deepEqual(names(log), ['pointerdown', 'pointermove', 'pointercancel', 'lostpointercapture']);
  assert.equal(log[2].bubbles, true);
  assert.equal(log[2].cancelable, false);
  assert.equal(log[2].target, h.btn);
  assert.equal(btnLog.length, 1);
  const st = h.bridge.getState();
  assert.equal(st.pointers.length, 0);
  assert.equal(st.captures.length, 0);
  assert.equal(st.activeChain.length, 0);
  assert.equal(st.hovered, null);
  assert.equal(st.stats.pointercancel, 1);
  assert.equal(st.stats.clicks, 0);
});

test('pointercancel targets the original down target for mouse pointers and skips compat mouseup', () => {
  const h = basicScene();
  const log = [];
  collectAll(h.btn, ['pointerdown', 'pointerup', 'pointercancel', 'mouseup', 'click'], log);
  h.bridge.handleInput(ev('pointerdown', 80, 20, { pointerId: 1, buttons: 1, timeStamp: 1000 }));
  h.bridge.handleInput(ev('pointercancel', 220, 20, { pointerId: 1, buttons: 0, timeStamp: 1008 }));
  assert.deepEqual(names(log), ['pointerdown', 'pointercancel']);
  assert.equal(log[1].target, h.btn);
  assert.equal(log[1].pointerType, 'mouse');
  const st = h.bridge.getState();
  assert.equal(st.pointers.length, 0);
  assert.equal(st.activeChain.length, 0);
  assert.equal(st.hovered, h.side, 'hover follows the cancel position for mouse pointers');
  assert.equal(h.btn._hasPseudo('hover'), false);
  assert.equal(h.side._hasPseudo('hover'), true);
});

test('explicit mouse stream dispatches only mouse events, focuses and synthesizes clicks', () => {
  const h = basicScene();
  const mouseLog = [];
  const pointerLog = [];
  collectAll(h.btn, ['mousedown', 'mousemove', 'mouseup', 'click'], mouseLog);
  h.btn.addEventListener('pointerdown', (e) => pointerLog.push(e));
  h.bridge.handleInput(ev('mousedown', 80, 20, { button: 0, buttons: 1, timeStamp: 3000 }));
  assert.equal(h.d.activeElement, h.btn);
  h.bridge.handleInput(ev('mousemove', 82, 21, { button: 0, buttons: 1, timeStamp: 3004 }));
  h.bridge.handleInput(ev('mouseup', 82, 21, { button: 0, buttons: 0, timeStamp: 3008 }));
  assert.deepEqual(names(mouseLog), ['mousedown', 'mousemove', 'mouseup', 'click']);
  assert.equal(pointerLog.length, 0);
  assert.equal(mouseLog[3].detail, 1);
  assert.equal(mouseLog[3].target, h.btn);
  assert.equal(mouseLog[3].x, 82);
  assert.equal(mouseLog[3].y, 21);
  assert.equal(mouseLog[0].target, h.btn);
  assert.equal(h.bridge.getState().stats.mousedown, 1);
  assert.equal(h.bridge.getState().stats.mouseup, 1);
  assert.equal(h.bridge.getState().stats.clicks, 1);

  h.bridge.handleInput(ev('mousedown', 80, 20, { button: 0, buttons: 1, timeStamp: 4000 }));
  h.bridge.handleInput(ev('mousemove', 120, 20, { button: 0, buttons: 1, timeStamp: 4004 }));
  h.bridge.handleInput(ev('mouseup', 120, 20, { button: 0, buttons: 0, timeStamp: 4008 }));
  assert.equal(mouseLog.filter((e) => e.type === 'click').length, 1, 'mouse drag beyond threshold cancels click');
  assert.equal(h.bridge.getState().stats.clicks, 1);
});

test('explicit mouse events duplicating just-synthesized compatibility mouse events are ignored', () => {
  const h = basicScene();
  const log = [];
  collectAll(h.btn, ['mousedown', 'mousemove', 'mouseup', 'click'], log);
  h.bridge.handleInput(ev('pointerdown', 80, 20, { pointerId: 1, buttons: 1, timeStamp: 4000 }));
  h.bridge.handleInput(ev('pointermove', 82, 20, { pointerId: 1, buttons: 1, timeStamp: 4005 }));
  h.bridge.handleInput(ev('pointerup', 82, 20, { pointerId: 1, buttons: 0, timeStamp: 4010 }));
  assert.deepEqual(names(log), ['mousedown', 'mousemove', 'mouseup', 'click']);
  assert.equal(h.bridge.getState().stats.compatMouse, 3);

  const dupDown = h.bridge.handleInput(ev('mousedown', 80, 20, { button: 0, buttons: 1, timeStamp: 4000 }));
  const dupMove = h.bridge.handleInput(ev('mousemove', 82, 20, { button: 0, buttons: 1, timeStamp: 4005 }));
  const dupUp = h.bridge.handleInput(ev('mouseup', 82, 20, { button: 0, buttons: 0, timeStamp: 4010 }));
  assert.equal(dupDown, false);
  assert.equal(dupMove, false);
  assert.equal(dupUp, false);
  assert.deepEqual(names(log), ['mousedown', 'mousemove', 'mouseup', 'click']);
  assert.equal(h.bridge.getState().stats.suppressedDuplicates, 3);

  assert.equal(h.bridge.handleInput(ev('mousedown', 80, 20, { button: 0, buttons: 1, timeStamp: 4100 })), true);
  assert.equal(h.bridge.handleInput(ev('mouseup', 80, 20, { button: 0, buttons: 0, timeStamp: 4110 })), true);
  assert.deepEqual(names(log), ['mousedown', 'mousemove', 'mouseup', 'click', 'mousedown', 'mouseup', 'click']);
  assert.equal(log[log.length - 1].detail, 2, 'click detail continues across pointer/mouse channels');
  assert.equal(h.bridge.getState().stats.suppressedDuplicates, 3);
});

test('touchstart/touchmove/touchend map to pointer events and tap clicks; touchcancel maps to pointercancel', () => {
  const h = basicScene();
  const log = [];
  collectAll(h.btn, ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'mousedown', 'mousemove', 'mouseup', 'click'], log);
  h.bridge.handleInput({ type: 'touchstart', x: 80, y: 20, identifier: 31, buttons: 1, timeStamp: 5000 });
  let st = h.bridge.getState();
  assert.equal(st.pointers.length, 1);
  assert.equal(st.pointers[0].pointerId, 31);
  assert.equal(st.pointers[0].pointerType, 'touch');
  assert.equal(st.stats.touchstart, 1);
  assert.equal(st.stats.pointerdown, 1);
  assert.equal(st.hovered, h.btn);
  h.bridge.handleInput({ type: 'touchmove', x: 82, y: 20, identifier: 31, buttons: 1, timeStamp: 5004 });
  h.bridge.handleInput({ type: 'touchend', x: 82, y: 20, identifier: 31, buttons: 0, timeStamp: 5008 });
  assert.deepEqual(names(log), ['pointerdown', 'pointermove', 'pointerup', 'click']);
  assert.equal(log[0].pointerId, 31);
  assert.equal(log[0].pointerType, 'touch');
  assert.equal(log[2].button, 0);
  assert.equal(log[2].buttons, 0);
  assert.equal(log[3].pointerType, 'touch');
  assert.equal(log[3].detail, 1);
  st = h.bridge.getState();
  assert.equal(st.stats.touchend, 1);
  assert.equal(st.hovered, null);
  assert.equal(st.stats.compatMouse, 0);

  const log2 = [];
  collectAll(h.btn, ['pointerdown', 'pointerup', 'pointercancel', 'click'], log2);
  h.bridge.handleInput({ type: 'touchstart', x: 80, y: 20, pointerId: 41, buttons: 1, timeStamp: 6000 });
  h.bridge.handleInput({ type: 'touchmove', x: 95, y: 20, pointerId: 41, buttons: 1, timeStamp: 6004 });
  h.bridge.handleInput({ type: 'touchend', x: 95, y: 20, pointerId: 41, buttons: 0, timeStamp: 6008 });
  assert.deepEqual(names(log2), ['pointerdown', 'pointerup'], 'drag beyond threshold suppresses touch click');
  h.bridge.handleInput({ type: 'touchstart', x: 80, y: 20, pointerId: 42, buttons: 1, timeStamp: 7000 });
  h.bridge.handleInput({ type: 'touchcancel', x: 80, y: 20, pointerId: 42, buttons: 0, timeStamp: 7004 });
  assert.deepEqual(names(log2), ['pointerdown', 'pointerup', 'pointerdown', 'pointercancel']);
  assert.equal(h.bridge.getState().stats.touchcancel, 1);
  assert.equal(h.bridge.getState().stats.clicks, 1);
});

test('pointerdown on a non-extensible target still dispatches without capture convenience methods', () => {
  const h = basicScene();
  const seen = [];
  h.btn.addEventListener('pointerdown', (e) => seen.push([e.type, e.target, e.x, e.y]));
  Object.preventExtensions(h.btn);
  assert.equal(h.bridge.handleInput(ev('pointerdown', 80, 20, { pointerId: 1, buttons: 1, timeStamp: 1000 })), true);
  assert.deepEqual(seen, [['pointerdown', h.btn, 80, 20]]);
  assert.equal(h.btn.setPointerCapture, undefined);
  assert.equal(h.bridge.getState().pointers.length, 1);
  assert.equal(h.bridge.handleInput(ev('pointerup', 80, 20, { pointerId: 1, buttons: 0, timeStamp: 1010 })), true);
  assert.equal(h.bridge.getState().lastClick.detail, 1);
});

test('handleInput returns false for prevented primary events, unknown types and invalid input', () => {
  const h = basicScene();
  h.btn.addEventListener('pointerdown', (e) => e.preventDefault(), { once: true });
  assert.equal(h.bridge.handleInput(ev('pointerdown', 80, 20, { pointerId: 1, buttons: 1, timeStamp: 1000 })), false);
  assert.equal(h.bridge.handleInput(ev('pointerup', 80, 20, { pointerId: 1, buttons: 0, timeStamp: 1005 })), true);
  h.btn.addEventListener('wheel', (e) => e.preventDefault(), { once: true });
  assert.equal(h.bridge.handleInput(ev('wheel', 80, 20, { deltaY: 10, timeStamp: 1010 })), false);
  assert.equal(h.bridge.handleInput(ev('wheel', 80, 20, { deltaY: 10, timeStamp: 1011 })), true);
  assert.equal(h.bridge.handleInput({ type: 'focus', x: 0, y: 0 }), false);
  assert.equal(h.bridge.handleInput(null), false);
  assert.equal(h.bridge.handleInput({}), false);
  assert.equal(h.bridge.handleInput({ type: '' }), false);
  const st = h.bridge.getState();
  assert.equal(st.stats.ignored, 1);
  assert.equal(st.stats.invalid, 3);
  assert.equal(st.stats.handled, 4);
});

test('viewportToDocument receives viewport (incl. dpr) and raw event, and remaps hit/event coords', () => {
  const calls = [];
  const h = makeHarness({
    platform: { width: 800, height: 600, dpr: 2 },
    bridge: {
      viewportToDocument(x, y, ctx) {
        calls.push([x, y, ctx.viewport.width, ctx.viewport.height, ctx.viewport.dpr]);
        assert.equal(ctx.event.type, 'pointerdown');
        return { x: x / ctx.viewport.dpr, y: y / ctx.viewport.dpr };
      },
    },
  });
  h.d.body.innerHTML = '<div id="target"></div>';
  const target = h.d.getElementById('target');
  h.setRect(target, rect(10, 10, 50, 50));
  const seen = [];
  target.addEventListener('pointerdown', (e) => seen.push([e.x, e.y, e.clientX, e.clientY]));
  const raw = ev('pointerdown', 40, 60, { pointerId: 1, buttons: 1, timeStamp: 1000 });
  assert.equal(h.bridge.handleInput(raw), true);
  assert.deepEqual(calls, [[40, 60, 800, 600, 2]]);
  assert.deepEqual(seen, [[20, 30, 20, 30]]);
  assert.equal(h.bridge.getState().viewport.dpr, 2);
  assert.equal(h.bridge.getState().lastHit.target, target);

  const h2 = makeHarness({
    bridge: { viewportToDocument: (x, y) => [x + 100, y + 50] },
  });
  h2.d.body.innerHTML = '<div id="a"></div>';
  const a = h2.d.getElementById('a');
  h2.setRect(a, rect(110, 60, 20, 20));
  let got = null;
  a.addEventListener('pointerdown', (e) => { got = [e.x, e.y]; });
  h2.bridge.handleInput(ev('pointerdown', 10, 10, { pointerId: 1, buttons: 1, timeStamp: 1000 }));
  assert.deepEqual(got, [110, 60]);
});

test('viewportToDocument returning null maps to no target (root element) and clears hover', () => {
  const h = makeHarness({
    bridge: {
      viewportToDocument(x, y) {
        return x < 0 || y < 0 ? null : { x, y };
      },
    },
  });
  h.d.body.innerHTML = '<div id="a"></div>';
  const a = h.d.getElementById('a');
  h.setRect(a, rect(0, 0, 100, 100));
  h.bridge.handleInput(ev('pointermove', 10, 10, { pointerId: 1, buttons: 0, timeStamp: 1000 }));
  assert.equal(h.bridge.getState().hovered, a);
  const seen = [];
  h.d.documentElement.addEventListener('pointerdown', (e) => seen.push([e.target, e.x, e.y]));
  const ok = h.bridge.handleInput(ev('pointerdown', -5, 10, { pointerId: 1, buttons: 1, timeStamp: 1004 }));
  assert.equal(ok, true);
  assert.equal(h.bridge.getState().lastHit, null);
  assert.equal(h.bridge.getState().hovered, null);
  assert.deepEqual(seen, [[h.d.documentElement, -5, 10]]);
  assert.equal(h.bridge.getState().pointers[0].target, h.d.documentElement);
});

test('capture keeps hover on the capture chain and release recomputes it without a trailing move', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = h.d.getElementById('a');
  const b = h.d.getElementById('b');
  h.setRect(a, rect(0, 0, 100, 100));
  h.setRect(b, rect(200, 0, 100, 100));
  h.bridge.handleInput(ev('pointerdown', 20, 20, { pointerId: 1, buttons: 1, timeStamp: 1000 }));
  assert.equal(h.bridge.getState().hovered, a);
  assert.equal(h.bridge.setPointerCapture(1, a), true);

  h.bridge.handleInput(ev('pointermove', 250, 20, { pointerId: 1, buttons: 1, timeStamp: 1004 }));
  let st = h.bridge.getState();
  assert.equal(st.lastHit.target, b, 'raw hit-testing still sees the pointer over b');
  assert.equal(st.hovered, a, 'hover stays on the capture target while captured');
  assert.equal(a._hasPseudo('hover'), true);
  assert.equal(b._hasPseudo('hover'), false);

  h.bridge.handleInput(ev('pointerup', 220, 20, { pointerId: 1, buttons: 0, timeStamp: 1008 }));
  st = h.bridge.getState();
  assert.equal(st.captures.length, 0);
  assert.equal(st.hovered, b, 'release over b moves hover to b');
  assert.equal(a._hasPseudo('hover'), false);
  assert.equal(b._hasPseudo('hover'), true);
});

test('pointerup over another element recomputes hover from the release hit without pointermove', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = h.d.getElementById('a');
  const b = h.d.getElementById('b');
  h.setRect(a, rect(0, 0, 100, 100));
  h.setRect(b, rect(200, 0, 100, 100));
  h.bridge.handleInput(ev('pointerdown', 20, 20, { pointerId: 1, buttons: 1, timeStamp: 1000 }));
  assert.equal(h.bridge.setPointerCapture(1, a), true);
  assert.equal(h.bridge.getState().hovered, a);
  h.bridge.handleInput(ev('pointerup', 220, 20, { pointerId: 1, buttons: 0, timeStamp: 1008 }));
  const st = h.bridge.getState();
  assert.equal(st.hovered, b);
  assert.equal(a._hasPseudo('hover'), false);
  assert.equal(b._hasPseudo('hover'), true);
});

test('multi-touch hover tracks each active touch target and falls back to remaining touches', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = h.d.getElementById('a');
  const b = h.d.getElementById('b');
  h.setRect(a, rect(0, 0, 100, 100));
  h.setRect(b, rect(100, 0, 100, 100));
  const touch = (type, x, pointerId, timeStamp) => h.bridge.handleInput(ev(type, x, 10, {
    pointerType: 'touch',
    pointerId,
    buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
    timeStamp,
  }));
  touch('pointerdown', 20, 11, 1000);
  assert.equal(h.bridge.getState().hovered, a);
  touch('pointerdown', 150, 12, 1004);
  assert.equal(h.bridge.getState().hovered, b, 'latest touch target wins');
  touch('pointerup', 150, 12, 1008);
  assert.equal(h.bridge.getState().hovered, a, 'lifting the latest touch falls back to the remaining touch');
  assert.equal(a._hasPseudo('hover'), true);
  assert.equal(b._hasPseudo('hover'), false);
  touch('pointermove', 160, 11, 1012);
  // M637 隐式触摸捕获：活动 touch 的 move 重定向到其按下目标（a），不再按裸命中跟随 b。
  assert.equal(h.bridge.getState().hovered, a, 'implicit touch capture keeps the remaining touch hover on its down target');
  touch('pointercancel', 160, 11, 1016);
  assert.equal(h.bridge.getState().hovered, null);
  assert.equal(a._hasPseudo('hover'), false);
  assert.equal(b._hasPseudo('hover'), false);
});

test('lostpointercapture fires when touch cancel lifts the latest touch back to a remaining target', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = h.d.getElementById('a');
  const b = h.d.getElementById('b');
  h.setRect(a, rect(0, 0, 100, 100));
  h.setRect(b, rect(100, 0, 100, 100));
  const touch = (type, x, pointerId, timeStamp) => h.bridge.handleInput(ev(type, x, 10, {
    pointerType: 'touch', pointerId, buttons: type === 'pointercancel' ? 0 : 1, timeStamp,
  }));
  touch('pointerdown', 20, 21, 1000);
  touch('pointerdown', 150, 22, 1004);
  assert.equal(h.bridge.setPointerCapture(22, b), true);
  touch('pointermove', 30, 22, 1008);
  assert.equal(h.bridge.getState().hovered, b, 'captured touch keeps hover on its capture target');
  touch('pointercancel', 30, 22, 1012);
  assert.equal(h.bridge.getState().hovered, a, 'cancelling the captured touch falls back to the remaining touch');
  assert.equal(h.bridge.getState().captures.length, 0);
});

test('disconnect and dispose release captures with lostpointercapture', () => {
  const h = basicScene();
  const lost = [];
  h.d.addEventListener('lostpointercapture', (e) => lost.push([e.target, e.pointerId]));
  assert.equal(h.bridge.connect(), true);
  h.platform.emit(ev('pointerdown', 80, 20, { pointerId: 4, buttons: 1, timeStamp: 6000 }));
  assert.equal(h.bridge.setPointerCapture(4, h.btn), true);
  assert.equal(h.bridge.disconnect(), true);
  assert.deepEqual(lost, [[h.btn, 4]]);
  assert.equal(h.bridge.getState().captures.length, 0);
  assert.equal(h.bridge.getState().stats.captureReleases, 1);

  assert.equal(h.bridge.connect(), true);
  h.platform.emit(ev('pointerdown', 80, 20, { pointerId: 5, buttons: 1, timeStamp: 6100 }));
  assert.equal(h.bridge.setPointerCapture(5, h.stage), true);
  assert.equal(h.bridge.dispose(), true);
  assert.deepEqual(lost, [[h.btn, 4], [h.stage, 5]]);
  assert.equal(h.bridge.getState().stats.captureReleases, 2);
});

test('a new pointerdown for the same pointerId preempts capture with lostpointercapture', () => {
  const h = basicScene();
  const log = [];
  h.btn.addEventListener('lostpointercapture', (e) => log.push(['lost', e.target, e.pointerId]));
  h.btn.addEventListener('pointerdown', (e) => log.push(['down', e.target]));
  h.bridge.handleInput(ev('pointerdown', 80, 20, { pointerId: 6, buttons: 1, timeStamp: 7000 }));
  assert.equal(h.bridge.setPointerCapture(6, h.btn), true);
  h.bridge.handleInput(ev('pointerdown', 80, 20, { pointerId: 6, buttons: 1, timeStamp: 7004 }));
  assert.deepEqual(log, [['down', h.btn], ['lost', h.btn, 6], ['down', h.btn]]);
  assert.equal(h.bridge.getState().captures.length, 0);
});

test('unmapped viewportToDocument counts as a hit-test miss so hitTests === hits + misses', () => {
  const h = makeHarness({
    bridge: { viewportToDocument: (x, y) => (x < 0 ? null : { x, y }) },
  });
  h.d.body.innerHTML = '<div id="a"></div>';
  const a = h.d.getElementById('a');
  h.setRect(a, rect(0, 0, 100, 100));
  h.bridge.handleInput(ev('pointermove', 10, 10, { pointerId: 1, timeStamp: 1000 }));
  h.bridge.handleInput(ev('pointermove', -5, 10, { pointerId: 1, timeStamp: 1004 }));
  h.bridge.handleInput(ev('pointermove', 500, 500, { pointerId: 1, timeStamp: 1008 }));
  const st = h.bridge.getState().stats;
  assert.equal(st.hits, 1);
  assert.equal(st.misses, 2);
  assert.equal(st.hitTests, 3);
  assert.equal(st.hitTests, st.hits + st.misses);
});

test('dispose restores pre-existing capture method descriptors and removes only added methods', () => {
  const h = basicScene();
  const originalSet = function originalSet() { return 'orig'; };
  Object.defineProperty(h.btn, 'setPointerCapture', {
    value: originalSet,
    writable: false,
    configurable: true,
    enumerable: false,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(h.btn, 'releasePointerCapture'), false);
  h.bridge.handleInput(ev('pointerdown', 80, 20, { pointerId: 1, buttons: 1, timeStamp: 8000 }));
  assert.notEqual(h.btn.setPointerCapture, originalSet, 'partial pre-existing node is instrumented');
  assert.equal(typeof h.btn.releasePointerCapture, 'function');
  assert.equal(typeof h.btn.hasPointerCapture, 'function');
  assert.equal(h.btn.setPointerCapture(1), true);
  assert.equal(h.bridge.hasPointerCapture(1, h.btn), true);
  h.bridge.handleInput(ev('pointerup', 80, 20, { pointerId: 1, buttons: 0, timeStamp: 8010 }));
  assert.equal(h.bridge.hasPointerCapture(1, h.btn), false);

  assert.equal(h.bridge.dispose(), true);
  const desc = Object.getOwnPropertyDescriptor(h.btn, 'setPointerCapture');
  assert.equal(desc.value, originalSet);
  assert.equal(desc.writable, false);
  assert.equal(desc.configurable, true);
  assert.equal(desc.enumerable, false);
  assert.equal(Object.prototype.hasOwnProperty.call(h.btn, 'releasePointerCapture'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(h.btn, 'hasPointerCapture'), false);
});

test('nodes with all three capture methods pre-existing are left untouched across dispose', () => {
  const h = basicScene();
  const custom = {
    set: () => 'custom-set',
    release: () => 'custom-release',
    has: () => 'custom-has',
  };
  h.btn.setPointerCapture = custom.set;
  h.btn.releasePointerCapture = custom.release;
  h.btn.hasPointerCapture = custom.has;
  h.bridge.handleInput(ev('pointerdown', 80, 20, { pointerId: 1, buttons: 1, timeStamp: 9000 }));
  assert.equal(h.btn.setPointerCapture, custom.set);
  assert.equal(h.btn.releasePointerCapture, custom.release);
  assert.equal(h.btn.hasPointerCapture, custom.has);
  assert.equal(h.bridge.dispose(), true);
  assert.equal(h.btn.setPointerCapture, custom.set);
  assert.equal(h.btn.releasePointerCapture, custom.release);
  assert.equal(h.btn.hasPointerCapture, custom.has);
});
