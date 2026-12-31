import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const coreAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousProvider);
});

// M901: WAAPI animate()/getAnimations() (random-dice floater/hud, sheep ghost)
// + layout measurement readback (random-dice stage/hud Three camera fit).

function docWithClock(start = 1000) {
  const d = createVirtualDocument();
  let now = start;
  d.setAnimationClock(() => now);
  return { d, advance(ms) { now += ms; }, now: () => now };
}

// ---- WAAPI: no-throw surface (games call without try/catch) ----

test('M901 animate() returns a controller without throwing and writes style', () => {
  const { d } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const anim = el.animate(
    [
      { transform: 'translateY(0px) scale(1)', opacity: 0 },
      { transform: 'translateY(-12px) scale(1.2)', opacity: 1 },
    ],
    { duration: 780, easing: 'ease-out', fill: 'forwards' },
  );
  assert.ok(anim, 'animate returns Animation-like controller');
  assert.equal(typeof anim.cancel, 'function');
  assert.equal(typeof anim.play, 'function');
  assert.equal(typeof anim.pause, 'function');
  assert.equal(anim.playState, 'running');
  assert.equal(anim.target, el);
  assert.equal(anim.effect.target, el);
  // initial frame applied synchronously
  assert.equal(el.style.opacity, '0');
  assert.match(el.style.transform, /translateY\(0px\)/);
});

test('M901 getAnimations().cancel() is safe and idempotent (hud/floater pattern)', () => {
  const { d } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  el.style.opacity = '0.5';
  const anim = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 700 });
  assert.equal(el.getAnimations().length, 1);
  assert.equal(el.getAnimations()[0], anim);
  for (const a of el.getAnimations()) a.cancel();
  assert.equal(anim.playState, 'idle');
  assert.equal(el.style.opacity, '0.5', 'cancel restores pre-animation value');
  assert.equal(el.getAnimations().length, 0);
  // idempotent: repeated cancel never throws
  anim.cancel(); anim.cancel();
  assert.equal(anim.playState, 'idle');
});

test('M901 getAnimations on element with no animations returns []', () => {
  const { d } = docWithClock();
  const el = d.createElement('div');
  assert.deepEqual(el.getAnimations(), []);
  assert.deepEqual(d.getAnimations(), []);
});

test('M901 sheep ghost pattern: animate + onfinish + cancel via handle', () => {
  const { d, advance } = docWithClock();
  const ghost = d.createElement('img');
  d.body.appendChild(ghost);
  let finished = 0;
  const anim = ghost.animate(
    [
      { transform: 'translate(0px, 0px) scale(1)', opacity: 1 },
      { transform: 'translate(60px, 90px) scale(0.64)', opacity: 0.95 },
    ],
    { duration: 340, easing: 'cubic-bezier(.3,.72,.26,1)', fill: 'forwards' },
  );
  anim.onfinish = () => { finished += 1; };
  advance(400);
  d.tickAnimations();
  assert.equal(anim.playState, 'finished');
  assert.equal(finished, 1);
  // cancel after finish keeps fill styles (browser: cancel removes effect;
  // second cancel is a no-op for paint but state goes idle)
  anim.cancel();
  assert.equal(anim.playState, 'idle');
});

test('M901 interpolation drives style through the clock and fill=forwards sticks', () => {
  const { d, advance } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const anim = el.animate(
    [{ transform: 'translateY(0px)', opacity: 0 }, { transform: 'translateY(-40px)', opacity: 1 }],
    { duration: 1000, fill: 'forwards' },
  );
  advance(500);
  d.tickAnimations();
  assert.equal(el.style.opacity, '0.5');
  assert.match(el.style.transform, /translateY\(-20px\)/);
  advance(600);
  d.tickAnimations();
  assert.equal(anim.playState, 'finished');
  assert.equal(el.style.opacity, '1');
  assert.match(el.style.transform, /translateY\(-40px\)/);
  // finished fill animations stay listed (browser behavior)
  assert.equal(el.getAnimations().length, 1);
  anim.cancel();
  assert.equal(el.getAnimations().length, 0);
  assert.equal(el.style.opacity, '', 'cancel after fill removes animated value');
});

test('M901 play/pause/currentTime/playState + finished promise', async () => {
  const { d, advance } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const anim = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000 });
  advance(250);
  assert.equal(anim.currentTime, 250);
  anim.pause();
  assert.equal(anim.playState, 'paused');
  advance(500);
  assert.equal(anim.currentTime, 250, 'paused currentTime frozen');
  anim.play();
  assert.equal(anim.playState, 'running');
  advance(800);
  d.tickAnimations();
  assert.equal(anim.playState, 'finished');
  const done = await anim.finished;
  assert.equal(done, anim);
});

test('M901 cancelled finished promise rejects with AbortError (sink-attached)', async () => {
  const { d } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const anim = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000 });
  const observed = anim.finished.then(
    () => 'resolved',
    (err) => err,
  );
  anim.cancel();
  const err = await observed;
  assert.equal(err.name, 'AbortError');
});

test('M901 numeric duration, string duration, PropertyIndexedKeyframes', () => {
  const { d, advance } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const a1 = el.animate([{ opacity: 0 }, { opacity: 1 }], 500);
  assert.equal(a1.effect.getTiming().duration, 500);
  a1.cancel();
  const a2 = el.animate({ opacity: [0, 1], transform: ['translateY(0px)', 'translateY(10px)'] }, { duration: '1s' });
  assert.equal(a2.effect.getTiming().duration, 1000);
  assert.equal(a2.effect.keyframes.length, 2);
  advance(500);
  d.tickAnimations();
  assert.equal(el.style.opacity, '0.5');
  a2.cancel();
});

test('M901 zero-duration animation finishes without hanging', async () => {
  const { d } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const anim = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 0, fill: 'forwards' });
  await anim.finished;
  assert.equal(anim.playState, 'finished');
  assert.equal(el.style.opacity, '1');
});

test('M901 commitStyles bakes values; finish() jumps to end', () => {
  const { d, advance } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const anim = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000 });
  advance(500);
  d.tickAnimations();
  assert.equal(el.style.opacity, '0.5');
  anim.commitStyles();
  assert.equal(anim.playState, 'idle');
  assert.equal(el.style.opacity, '0.5', 'commitStyles keeps interpolated value');
  const anim2 = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000, fill: 'forwards' });
  anim2.finish();
  assert.equal(anim2.playState, 'finished');
  assert.equal(el.style.opacity, '1');
});

test('M901 style writes enqueue dirty through existing path', () => {
  const { d } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  d.flushDirtyBatch({ notify: false });
  el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000 });
  const batch = d.flushDirtyBatch({ notify: false });
  assert.ok(batch.some((r) => r.node === el), 'animation style write dirties the element');
});

test('M901 document.getAnimations lists across elements; cancel all', () => {
  const { d } = docWithClock();
  const a = d.createElement('div');
  const b = d.createElement('div');
  d.body.append(a, b);
  a.animate([{ opacity: 0 }], { duration: 100 });
  b.animate([{ opacity: 0 }], { duration: 100 });
  assert.equal(d.getAnimations().length, 2);
  for (const anim of d.getAnimations()) anim.cancel();
  assert.equal(d.getAnimations().length, 0);
});

// ---- Layout measurement readback (stage.ts / hud.ts) ----

test('M901 canvas clientWidth/clientHeight + rect feed Three fit inputs', () => {
  const { d } = docWithClock();
  const canvas = d.createElement('canvas');
  canvas.setAttribute('id', 'game');
  d.body.appendChild(canvas);
  d._layoutProvider = (node) => (node === canvas ? { x: 0, y: 0, width: 960, height: 540 } : null);
  // stage.ts resize(): w = max(1, canvas.clientWidth), h = max(1, canvas.clientHeight)
  const w = Math.max(1, canvas.clientWidth);
  const h = Math.max(1, canvas.clientHeight);
  assert.equal(w, 960);
  assert.equal(h, 540);
  assert.equal(canvas.offsetWidth, 960);
  assert.equal(canvas.offsetHeight, 540);
  const rect = canvas.getBoundingClientRect();
  assert.deepEqual(rect, { x: 0, y: 0, width: 960, height: 540, left: 0, top: 0, right: 960, bottom: 540 });
});

test('M901 hud insets pattern: offsetWidth gate + rect edges', () => {
  const { d } = docWithClock();
  const left = d.createElement('div');
  const topbar = d.createElement('div');
  const bottombar = d.createElement('div');
  d.body.append(left, topbar, bottombar);
  const rects = new Map([
    [left, { left: 0, top: 60, width: 120, height: 200 }],
    [topbar, { left: 0, top: 0, width: 960, height: 48 }],
    [bottombar, { left: 0, top: 470, width: 960, height: 70 }],
  ]);
  d._layoutProvider = { getRect: (n) => rects.get(n) || null };
  assert.ok(left.offsetWidth, 'non-zero gate passes');
  assert.equal(left.getBoundingClientRect().right, 120);
  assert.equal(topbar.getBoundingClientRect().bottom, 48);
  assert.equal(bottombar.offsetHeight, 70);
  assert.equal(bottombar.getBoundingClientRect().top, 470);
});

test('M901 provider boxes table {boxes: Map} feeds rects without getRect', () => {
  const { d } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  d._layoutProvider = { boxes: new Map([[el, { left: 10, top: 20, width: 300, height: 150 }]]) };
  assert.equal(el.clientWidth, 300);
  assert.equal(el.clientHeight, 150);
  assert.deepEqual(el.getBoundingClientRect(), { x: 10, y: 20, width: 300, height: 150, left: 10, top: 20, right: 310, bottom: 170 });
});

test('M901 fractional provider boxes: rect keeps fraction, offset/client round', () => {
  const { d } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  d._layoutProvider = () => ({ x: 4.6, y: 5.4, width: 100.6, height: 50.4 });
  assert.equal(el.getBoundingClientRect().width, 100.6);
  assert.equal(el.offsetWidth, 101);
  assert.equal(el.clientHeight, 50);
  assert.equal(el.offsetLeft, 5);
  assert.equal(el.offsetTop, 5);
});

test('M901 no provider still returns zero rect (existing contract preserved)', () => {
  const { d } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  assert.equal(el.clientWidth, 0);
  assert.equal(el.offsetHeight, 0);
  assert.deepEqual(el.getBoundingClientRect(), { x: 0, y: 0, width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 });
});

test('M901-fix playbackRate option: negative rate plays from end and finishes at start', async () => {
  const { d, advance } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const anim = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000, playbackRate: -1, fill: 'forwards' });
  assert.equal(anim.playbackRate, -1);
  assert.equal(anim.playState, 'running');
  assert.equal(anim.currentTime, 1000, 'negative rate starts at end time');
  assert.equal(el.style.opacity, '1', 'starts at end keyframe');
  advance(400);
  d.tickAnimations();
  assert.equal(anim.currentTime, 600);
  assert.equal(el.style.opacity, '0.6');
  advance(700);
  d.tickAnimations();
  assert.equal(anim.playState, 'finished');
  assert.equal(anim.currentTime, 0, 'negative-rate finish freezes currentTime at 0, not end');
  assert.equal(el.style.opacity, '0', 'fill keeps start keyframe after reverse finish');
  assert.equal(await anim.finished, anim);
});

test('M901-fix reverse() from idle starts running at end (never instantly finished)', () => {
  const { d, advance } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const anim = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000 });
  anim.cancel();
  assert.equal(anim.playState, 'idle');
  anim.reverse();
  assert.equal(anim.playbackRate, -1);
  assert.equal(anim.playState, 'running', 'reverse from idle must not instantly finish');
  assert.equal(anim.currentTime, 1000);
  advance(1200);
  d.tickAnimations();
  assert.equal(anim.playState, 'finished');
  assert.equal(anim.currentTime, 0);
});

test('M901-fix seek beyond end while paused stays paused; play() then finishes promptly', async () => {
  const { d, advance } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const anim = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000 });
  anim.pause();
  anim.currentTime = 5000;
  assert.equal(anim.playState, 'paused', 'currentTime setter does not change playState');
  assert.equal(anim.currentTime, 5000);
  anim.play();
  advance(10);
  d.tickAnimations();
  assert.equal(anim.playState, 'finished');
  assert.equal(await anim.finished, anim);
});

test('M901-fix currentTime setter: idle is a no-op (stays idle/null)', () => {
  const { d } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const anim = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000 });
  anim.cancel();
  anim.currentTime = 500;
  assert.equal(anim.playState, 'idle');
  assert.equal(anim.currentTime, null);
});

test('M901-fix restore base survives seek (base captured before first write)', () => {
  const { d, advance } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  el.style.opacity = '0.3';
  const anim = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000 });
  advance(500);
  d.tickAnimations();
  assert.equal(el.style.opacity, '0.5');
  anim.currentTime = 800;
  assert.equal(el.style.opacity, '0.8');
  anim.cancel();
  assert.equal(el.style.opacity, '0.3', 'cancel restores pre-animation base after seek');
});

test('M901 boxes table keyed by nodeId feeds getClientRects consistently', () => {
  const { d } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  d._layoutProvider = { boxes: { [String(el.nodeId)]: { left: 1, top: 2, width: 30, height: 40 } } };
  assert.equal(el.clientWidth, 30);
  assert.equal(el.getClientRects().length, 1);
  assert.equal(el.getClientRects()[0].width, 30);
  assert.equal(el.getBoundingClientRect().height, 40);
});

test('M901 pick pattern: rect.left/top/width normalize pointer coords', () => {
  const { d } = docWithClock();
  const canvas = d.createElement('canvas');
  d.body.appendChild(canvas);
  d._layoutProvider = () => ({ left: 100, top: 50, width: 800, height: 400 });
  const rect = canvas.getBoundingClientRect();
  const ndcX = ((500 - rect.left) / rect.width) * 2 - 1;
  assert.equal(ndcX, 0);
});
