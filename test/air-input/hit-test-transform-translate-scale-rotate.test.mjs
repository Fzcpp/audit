import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createHitCoreAdapter } from '../../src/air-input/hit-core-adapter.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const CORE = loadCoreWasm({
  bytes: readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
  abi: 5,
});
const hitCoreAdapter = createHitCoreAdapter({ core: CORE });
const inlineCoreAdapter = createInlineCoreAdapter({
  exports: CORE.exports,
  memory: CORE.memory,
});
const previousInlineProvider = getInlineCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider(inlineCoreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
  hitCoreAdapter.dispose();
});

function makeScene() {
  const d = createVirtualDocument();
  const layout = new Map();
  const styles = new Map();
  return {
    d,
    layout,
    styles,
    set(node, x, y, width, height, extra = {}) {
      layout.set(node, { x, y, width, height, ...extra });
      return node;
    },
    setRaw(node, raw) {
      layout.set(node, raw);
      return node;
    },
    style(node, value) {
      styles.set(node, value);
      return node;
    },
    hit(x, y, extra = {}) {
      return hitCoreAdapter.hitTestDocument({
        doc: d,
        x,
        y,
        getLayoutOf: (n) => layout.get(n) || null,
        styleOf: (n) => (styles.has(n) ? styles.get(n) : null),
        ...extra,
      });
    },
    idAt(x, y, extra = {}) {
      const res = this.hit(x, y, extra);
      if (!res) return null;
      return res.target.id || res.target.tagName || `nodeType:${res.target.nodeType}`;
    },
  };
}

test('M1071 translate(50px,30px) via style.transform hits visual box and misses pre-transform layout box', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="btn"></div>';
  const btn = s.d.getElementById('btn');
  s.set(btn, 100, 100, 80, 40);
  s.style(btn, { transform: 'translate(50px, 30px)' });

  // Visual box moves from [100,180)x[100,140) to [150,230)x[130,170).
  assert.equal(s.idAt(170, 145), "btn", 'point inside shifted visual box hits');
  assert.deepEqual(s.hit(170, 145).path.map((n) => n.id || n.tagName), ['HTML', 'BODY', 'btn']);
  assert.equal(s.idAt(120, 115), null, 'center of pre-transform layout box now misses');
  assert.equal(s.idAt(149.9, 145), null, 'left of shifted visual box misses');
  assert.equal(s.idAt(229.999, 169.999), "btn", 'half-open bottom-right interior hits');
  assert.equal(s.idAt(230, 145), null, 'shifted right edge is half-open');
  assert.equal(s.idAt(170, 170), null, 'shifted bottom edge is half-open');
});

test('M1071 translate(50px,30px) carried directly on box transform/matrix/localMatrix fields', () => {
  for (const carrier of [
    { transform: 'translate(50px, 30px)' },
    { transform: [1, 0, 0, 1, 50, 30] },
    { matrix: { a: 1, b: 0, c: 0, d: 1, e: 50, f: 30 } },
    { localMatrix: [1, 0, 0, 1, 50, 30] },
  ]) {
    const s = makeScene();
    s.d.body.innerHTML = '<div id="moved"></div>';
    const moved = s.d.getElementById('moved');
    s.set(moved, 100, 100, 80, 40, carrier);
    assert.equal(s.idAt(170, 145), "moved", `visual hit for ${JSON.stringify(carrier)}`);
    assert.equal(s.idAt(120, 115), null, `old layout rect miss for ${JSON.stringify(carrier)}`);
  }
});

test('M1071 box-carried transform also works with no style object and explicit getLayoutOf + node.style.transform', () => {
  // Node records carrying transform directly on node.localMatrix (layout rect has only geometry).
  const s = makeScene();
  s.d.body.innerHTML = '<div id="card"></div>';
  const card = s.d.getElementById('card');
  card.localMatrix = [1, 0, 0, 1, 50, 30];
  s.set(card, 0, 0, 40, 40);
  assert.equal(s.idAt(65, 45), "card", "node.localMatrix translates hit region");
  assert.equal(s.idAt(65, 15), null, "node.localMatrix old position misses");

  // Inline VStyleDeclaration string values via defaultStyleOfNode (styleOf omitted).
  const d = createVirtualDocument();
  d.body.innerHTML = '<button id="hoverBtn"></button>';
  const btn = d.getElementById('hoverBtn');
  btn.style.transform = 'translateY(-2px)';
  const hit = hitCoreAdapter.hitTestDocument({
    doc: d,
    x: 30,
    y: 18.5,
    getLayoutOf: () => ({ x: 20, y: 20, width: 60, height: 20 }),
  });
  assert.equal(hit?.target?.id, 'hoverBtn', 'hover translateY(-2px) shifts top edge to 18');
  const miss = hitCoreAdapter.hitTestDocument({
    doc: d,
    x: 30,
    y: 38.5,
    getLayoutOf: (n) => (n === btn ? { x: 20, y: 20, width: 60, height: 20 } : null),
  });
  assert.equal(miss, null, 'old bottom strip [38,40) is outside shifted [18,38) box');
});

test('M1071 hover button translateY(-2px) exact shifted strip boundaries', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="btn"></div>';
  const btn = s.d.getElementById('btn');
  s.set(btn, 20, 50, 120, 32);
  s.style(btn, { transform: 'translateY(-2px)' });
  // Visual box y in [48, 80).
  assert.equal(s.idAt(50, 48), "btn", 'shifted top edge included');
  assert.equal(s.idAt(50, 47.999), null, 'above shifted top edge misses');
  assert.equal(s.idAt(50, 79.999), "btn");
  assert.equal(s.idAt(50, 80), null, 'old bottom edge now outside');
  assert.equal(s.idAt(50, 81), null, 'old bottom strip misses');
});

test('M1071 scale(2) enlarges clickable area around default 50% 50% transform-origin', () => {
  for (const carrier of ['style', 'box']) {
    const s = makeScene();
    s.d.body.innerHTML = '<div id="pop"></div>';
    const pop = s.d.getElementById('pop');
    // Layout box [100,140)x[100,120), center (120,110); scale(2) -> [80,160)x[90,130).
    if (carrier === 'style') {
      s.set(pop, 100, 100, 40, 20);
      s.style(pop, { transform: 'scale(2)' });
    } else {
      s.set(pop, 100, 100, 40, 20, { transform: 'scale(2)' });
    }
    assert.equal(s.idAt(85, 95), "pop", `${carrier}: top-left enlarged ring hits`);
    assert.equal(s.idAt(155, 125), "pop", `${carrier}: bottom-right enlarged ring hits`);
    assert.equal(s.idAt(120, 110), "pop", `${carrier}: center still hits`);
    assert.equal(s.idAt(79.9, 110), null, `${carrier}: outside enlarged left edge`);
    assert.equal(s.idAt(160, 110), null, `${carrier}: half-open enlarged right edge`);
    assert.equal(s.idAt(120, 89.9), null, `${carrier}: above enlarged top edge`);
    assert.equal(s.idAt(120, 130), null, `${carrier}: half-open enlarged bottom edge`);
  }
});

test('M1071 scale(2) respects explicit transform-origin on style and box records', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = s.d.getElementById('a');
  const b = s.d.getElementById('b');
  s.set(a, 100, 100, 40, 20);
  s.style(a, { transform: 'scale(2)', transformOrigin: '0 0' });
  // About top-left (100,100): [100,180)x[100,140).
  assert.equal(s.idAt(175, 135), "a", 'top-left origin enlarged region hits');
  assert.equal(s.idAt(90, 110), null, 'no expansion to the left of origin 0 0');

  s.set(b, 300, 300, 40, 20, { transform: 'scale(2)', transformOrigin: 'right bottom' });
  // About bottom-right (340,320): [260,340)x[280,320).
  assert.equal(s.idAt(265, 285), "b", 'box transformOrigin keyword origin works');
  assert.equal(s.idAt(345, 305), null, 'outside right bottom origin');
});

test('M1071 rotate(90deg) on non-square box hits exact visual quad, misses original layout rect', () => {
  for (const styleForm of ['rotate(90deg)', 'matrix(0, 1, -1, 0, 0, 0)', [0, 1, -1, 0, 0, 0]]) {
    const s = makeScene();
    s.d.body.innerHTML = '<div id="badge"></div>';
    const badge = s.d.getElementById('badge');
    // Layout box [100,200)x[50,90), center (150,70); rotate(90deg) clockwise -> [130,170)x[20,120].
    s.set(badge, 100, 50, 100, 40);
    s.style(badge, { transform: styleForm });
    assert.equal(s.idAt(150, 25), "badge", `near visual top tip hits (${JSON.stringify(styleForm)})`);
    assert.equal(s.idAt(150, 115), "badge", 'near visual bottom tip hits');
    assert.equal(s.idAt(165, 70), "badge", 'visual right wing hits');
    assert.equal(s.idAt(135, 70), "badge", 'visual left wing hits');
    assert.equal(s.idAt(105, 55), null, 'original top-left corner no longer hits');
    assert.equal(s.idAt(195, 85), null, 'original bottom-right corner no longer hits');
    assert.equal(s.idAt(125, 60), null, 'inside AABB left strip but outside rotated quad misses');
    assert.equal(s.idAt(175, 60), null, 'outside rotated quad right misses');
    // Half-open boundary mapping: local left/top (x=100,y=50) -> (170,20) closed; local bottom (y=90) -> x'=130 open.
    assert.equal(s.idAt(170, 20), "badge", 'local top-left corner maps to closed edge');
    assert.equal(s.idAt(170.01, 20), null, 'past closed edge misses');
    assert.equal(s.idAt(130, 50), null, 'local bottom edge maps to open edge');
  }
});

test('M1071 matrix(a,b,c,d,tx,ty) string and object box forms apply exact affine inverse mapping', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="m1"></div><div id="m2"></div>';
  const m1 = s.d.getElementById('m1');
  const m2 = s.d.getElementById('m2');
  s.set(m1, 0, 0, 40, 20);
  s.style(m1, { transform: 'matrix(1, 0, 0, 1, 50, 30)' });
  assert.equal(s.idAt(60, 40), "m1", 'matrix string translate hits new position');
  assert.equal(s.idAt(10, 10), null, 'matrix string translate misses old position');

  s.set(m2, 100, 100, 40, 20, { transform: { a: 1, b: 0, c: 0, d: 1, tx: 50, ty: 30 } });
  assert.equal(s.idAt(170, 145), "m2", 'matrix object {a,b,c,d,tx,ty} on box hits new position');
  assert.equal(s.idAt(110, 110), null, 'matrix object on box misses old position');
});

test('M1071 ancestor localMatrix composes down subtree (parent * child) for hit and miss', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="scene"><div id="parent"><span id="child"></span></div></div>';
  const scene = s.d.getElementById('scene');
  const parent = s.d.getElementById('parent');
  const child = s.d.getElementById('child');
  // scene has a background rect below y=350 (away from probes) and no localMatrix;
  // parent has localMatrix scale(2) + translate(100, 0) -> x' = 2x + 100, y' = 2y.
  s.set(scene, 0, 350, 600, 50);
  s.set(parent, 0, 350, 200, 50, { localMatrix: [2, 0, 0, 2, 100, -700] });
  s.set(child, 50, 370, 20, 10);
  // raw child [50,70)x[370,380) -> local transform (2x+100, 2y-700) maps parent [0,200)x[350,400)
  // to [100,500)x[0,100); child maps to [200,240)x[40,60).
  const res = s.hit(210, 50);
  assert.equal(res?.target?.id, 'child', 'descendant hit through ancestor localMatrix at visual position');
  assert.deepEqual(res.path.map((n) => n.id || n.tagName), ['HTML', 'BODY', 'scene', 'parent', 'child']);

  // (60, 375) is inside child's raw untransformed box [50,70)x[370,380) and outside parent visual box [100,500)x[0,100).
  assert.equal(s.idAt(60, 375), 'scene', 'child original layout position misses child (lands on scene behind it)');
  assert.equal(s.idAt(239.9, 59.9), "child", 'transformed child bottom-right interior hits');
  assert.equal(s.idAt(240, 50), 'parent', 'transformed child right edge half-open (falls through to parent, not child)');
});

test('M1071 multi-level localMatrix chain composes world = rootLocal * parentLocal * leafLocal in correct order', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="rootM"><div id="midM"><span id="leaf"></span></div></div>';
  const rootM = s.d.getElementById('rootM');
  const midM = s.d.getElementById('midM');
  const leaf = s.d.getElementById('leaf');
  // root localMatrix = scale(2): [2,0,0,2,0,0]; mid localMatrix = translate(50,30): [1,0,0,1,50,30].
  // Correct world = scale(2) ∘ translate(50,30) => (x,y) -> (2x+100, 2y+60).
  // Wrong reverse order would give (2x+50, 2y+30) — test points separate the two!
  s.set(rootM, 0, 0, 100, 100, { localMatrix: [2, 0, 0, 2, 0, 0] });
  s.set(midM, 0, 0, 60, 60, { localMatrix: [1, 0, 0, 1, 50, 30] });
  s.set(leaf, 10, 10, 20, 10);
  // Leaf raw [10,30)x[10,20) -> visual [120,160)x[80,100).
  // rootM visual is [0,200)x[0,200), midM visual is [100,220)x[60,180).
  assert.equal(s.idAt(130, 90), "leaf", 'world = root * mid * leaf maps leaf to [120,160)x[80,100)');
  assert.equal(s.idAt(90, 60), 'rootM', 'wrong multiplication order point (90,60) hits rootM, never leaf');
  assert.equal(s.idAt(70, 50), 'rootM', 'alternate wrong-order position (70,50) also misses leaf');
  assert.equal(s.idAt(119, 90), 'midM', 'outside leaf left edge hits midM, not leaf');
  assert.equal(s.idAt(161, 90), 'midM', 'outside leaf right edge hits midM, not leaf');
});

test('M1071 localMatrix ancestor frame composes with descendant own transform in parent-local order', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="p"><div id="c"></div></div>';
  const p = s.d.getElementById('p');
  const c = s.d.getElementById('c');
  s.set(p, 0, 0, 200, 200, { localMatrix: [1, 0, 0, 1, 100, 0] });
  s.set(c, 20, 20, 20, 20);
  s.style(c, { transform: 'scale(2)' });
  // Parent localMatrix T(100,0) moves child layout center from (30,30) to (130,30).
  // scale(2) in parent-local space about center (130,30) maps raw [20,40)^2 to [110,150)x[10,50).
  assert.equal(s.idAt(115, 15), "c", 'inside scaled visual box beyond translated-only bounds');
  assert.equal(s.idAt(145, 45), "c", 'bottom-right scaled corner hits');
  assert.equal(s.idAt(109, 30), "p", 'outside scaled child box hits translated parent instead');
  assert.equal(s.idAt(30, 30), null, 'untransformed layout position far outside misses both');
});

test('M1071 singular localMatrix or style transform (scale(0)) makes node unhittable and falls through', () => {
  for (const carrier of [
    { localMatrix: [0, 0, 0, 0, 0, 0] },
    { transform: 'scale(0)' },
  ]) {
    const s = makeScene();
    s.d.body.innerHTML = '<div id="under"></div><div id="flat"></div>';
    const under = s.d.getElementById('under');
    const flat = s.d.getElementById('flat');
    s.set(under, 0, 0, 100, 100);
    s.set(flat, 0, 0, 100, 100, carrier);
    assert.equal(s.idAt(50, 50), "under", `singular carrier ${JSON.stringify(carrier)} falls through`);
  }
});

test('M1071 border-radius rounded hit bounds apply in local coordinates and under transform; default stays rect contract', () => {
  // Rect contract without border-radius: corner (5,5) hits.
  const s = makeScene();
  s.d.body.innerHTML = '<div id="plain"></div><div id="round"></div><div id="movedRound"></div><div id="pctCircle"></div>';
  const plain = s.d.getElementById('plain');
  const round = s.d.getElementById('round');
  const movedRound = s.d.getElementById('movedRound');
  const pctCircle = s.d.getElementById('pctCircle');
  s.set(plain, 500, 0, 100, 100);
  assert.equal(s.idAt(505, 5), "plain", 'no border-radius keeps documented half-open rect contract');

  s.set(round, 0, 0, 100, 100);
  s.style(round, { borderRadius: '30px' });
  assert.equal(s.idAt(5, 5), null, 'rounded corner cuts out (5,5): dx=-25,dy=-25 ellipse radius 30');
  assert.equal(s.idAt(12, 12), "round", '(12,12) lies inside radius-30 quarter circle');
  assert.equal(s.idAt(50, 50), "round");
  assert.equal(s.idAt(50, 1), "round", 'top straight edge still hits');
  assert.equal(s.idAt(95, 95), null, 'bottom-right corner cut out');
  assert.equal(s.idAt(88, 88), "round", 'point inside bottom-right quarter circle hits');

  // Rounded hit bounds follow the element's transform (evaluated after inverse mapping into local box).
  // Give movedRound its own layout origin at (600,0) and translate to (800,0).
  s.set(movedRound, 600, 0, 100, 100, { transform: 'translate(200px, 0px)' });
  s.style(movedRound, { borderRadius: '30px' });
  assert.equal(s.idAt(805, 5), null, 'translated rounded corner still excludes cut-out');
  assert.equal(s.idAt(812, 12), "movedRound", 'translated rounded box interior point hits');
  assert.equal(s.idAt(605, 5), null, 'original untranslated position still misses');

  // Elliptical percentage border-radius on 100x50 box: '50%' -> rx=50, ry=25.
  s.set(pctCircle, 300, 0, 100, 50);
  s.style(pctCircle, { borderRadius: '50%' });
  assert.equal(s.idAt(301, 25), "pctCircle", 'ellipse leftmost midpoint hits');
  assert.equal(s.idAt(310, 3), null, 'ellipse near top-left outside curve misses');
  assert.equal(s.idAt(350, 25), "pctCircle", 'ellipse center hits');
});

test('M1071 M986 pointer-events, visibility, display:none and overflow/clipRect rules stay intact under transforms', () => {
  const s = makeScene();
  s.d.body.innerHTML = [
    '<div id="under"></div>',
    '<div id="peNone"><span id="peAuto"></span></div>',
    '<div id="visHidden"><span id="visShown"></span></div>',
    '<div id="gone"><span id="goneKid"></span></div>',
    '<div id="overflowClipper"><div id="overflowKid"></div></div>',
    '<div id="clippedBox"></div>',
  ].join('');
  const under = s.d.getElementById('under');
  const peNone = s.d.getElementById('peNone');
  const peAuto = s.d.getElementById('peAuto');
  const visHidden = s.d.getElementById('visHidden');
  const visShown = s.d.getElementById('visShown');
  const gone = s.d.getElementById('gone');
  const goneKid = s.d.getElementById('goneKid');
  const overflowClipper = s.d.getElementById('overflowClipper');
  const overflowKid = s.d.getElementById('overflowKid');
  const clippedBox = s.d.getElementById('clippedBox');

  s.set(under, 0, 0, 600, 600);
  s.set(overflowClipper, 0, 0, 0, 0); // reserve placement below
  s.set(peNone, 0, 0, 100, 100);
  s.style(peNone, { transform: 'translate(100px, 100px)', pointerEvents: 'none' });
  s.set(peAuto, 0, 0, 30, 30, { transform: 'translate(100px, 100px)' });
  s.style(peAuto, { pointerEvents: 'auto' });
  // Overlay itself passes through at both old and new positions; explicit auto child hits at its own position.
  assert.equal(s.idAt(50, 50), "under", 'pe:none overlay old position passes through to under');
  assert.equal(s.idAt(150, 150), 'under', 'pe:none overlay new position body also passes through to under');
  assert.equal(s.idAt(110, 110), "peAuto", 'explicit pointer-events:auto descendant hits through transformed none parent');
  assert.equal(s.idAt(10, 10), 'under', 'peAuto old position misses and falls through pe:none to under');

  s.set(visHidden, 300, 0, 100, 100);
  s.style(visHidden, { transform: 'translate(0px, 100px)', visibility: 'hidden' });
  s.set(visShown, 300, 0, 30, 30, { transform: 'translate(0px, 100px)' });
  s.style(visShown, { visibility: 'visible' });
  assert.equal(s.idAt(315, 115), "visShown", 'explicit visible child hits through transformed hidden parent');
  assert.equal(s.idAt(350, 10), 'under', 'hidden parent old position excluded (falls through to under)');

  s.set(gone, 400, 400, 50, 50, { localMatrix: [1, 0, 0, 1, 20, 20] });
  s.style(gone, { display: 'none' });
  s.set(goneKid, 400, 400, 50, 50);
  assert.equal(s.idAt(430, 430), 'under', 'display:none prunes transformed subtree (under wins)');

  s.set(overflowClipper, 200, 200, 100, 100);
  s.style(overflowClipper, { overflow: 'hidden' });
  s.set(overflowKid, 200, 200, 100, 100, { transform: 'translate(150px, 0px)' });
  // Kid visual box moves to [350,450)x[200,300), entirely outside untransformed clipper [200,300)x[200,300).
  assert.equal(s.idAt(360, 250), "under", 'overflow:hidden untransformed ancestor still clips translated kid at its visual point');

  s.set(clippedBox, 0, 300, 80, 80, { clipRect: [0, 300, 40, 80], transform: 'translate(100px, 0px)' });
  // Box visual [100,180)x[300,380); clipRect [0,40)x[300,380) -> AABB [100,140)x[300,380).
  assert.equal(s.idAt(120, 320), "clippedBox", 'inside translated clip hits');
  assert.equal(s.idAt(150, 320), "under", 'inside translated box but outside translated clip falls through');
});

test('M1071 non-transformed and identity transform parity with raw layout rects is exact', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = s.d.getElementById('a');
  const b = s.d.getElementById('b');
  s.set(a, 10, 10, 100, 50);
  s.set(b, 200, 10, 100, 50);
  const probes = [[10, 10], [109.9, 59.9], [110, 10], [9.9, 10], [50, 30], [150, 30], [200, 10]];
  const baseline = probes.map(([x, y]) => s.idAt(x, y) || null);
  for (const variant of ['none', 'matrix(1, 0, 0, 1, 0, 0)', [1, 0, 0, 1, 0, 0]]) {
    s.style(a, { transform: variant });
    s.set(b, 200, 10, 100, 50, { localMatrix: [1, 0, 0, 1, 0, 0] });
    const got = probes.map(([x, y]) => s.idAt(x, y) || null);
    assert.deepEqual(got, baseline, `identity variant ${JSON.stringify(variant)} matches baseline`);
  }
});
