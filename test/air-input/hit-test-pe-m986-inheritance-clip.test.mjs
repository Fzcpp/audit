import test from 'node:test';
import assert from 'node:assert/strict';

import { hitTestDocument, readStyleInfo } from '../../src/air-input/hit-test.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import {
  OVERFLOW, POINTER_EVENTS, STYLE_U32, VISIBILITY,
  createStyleRecord, writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';

function makeScene() {
  const d = createVirtualDocument();
  const layout = new Map();
  return {
    d,
    layout,
    set(node, x, y, width, height, extra = {}) {
      layout.set(node, { x, y, width, height, ...extra });
      return node;
    },
    hit(x, y, extra = {}) {
      return hitTestDocument({
        doc: d,
        x,
        y,
        getLayoutOf: (n) => layout.get(n) || null,
        ...extra,
      });
    },
  };
}

// (a) CRITICAL: parent `pointer-events: none` subtree rule (CSS inheritance).
// - full-screen HUD overlay passes through to the canvas underneath
// - undeclared child inherits `none` (skipped); explicit `auto` child hits
// - explicit `inherit` behaves like undeclared; explicit `none` blocked
test('M986 full-screen pointer-events none overlay passes through; explicit auto child hits', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="canvas"></div><div id="hud"><span id="kid"></span><span id="btn"></span></div>';
  const canvas = s.d.getElementById('canvas');
  const hud = s.d.getElementById('hud');
  const kid = s.d.getElementById('kid');
  const btn = s.d.getElementById('btn');
  hud.style.pointerEvents = 'none';
  s.set(canvas, 0, 0, 800, 600);
  s.set(hud, 0, 0, 800, 600);
  s.set(kid, 0, 0, 100, 100);
  s.set(btn, 200, 0, 100, 100);
  // HUD itself + undeclared child never win; hit lands on the canvas below.
  assert.equal(s.hit(10, 10).target, canvas, 'undeclared child inherits none');
  assert.equal(s.hit(400, 300).target, canvas, 'overlay body passes through');
  // Explicit re-enable: only the `auto` child catches its corner.
  btn.style.pointerEvents = 'auto';
  assert.equal(s.hit(210, 10).target, btn, 'explicit auto hits through parent none');
  assert.equal(s.hit(10, 10).target, canvas, 'sibling kid still inherits none');
  // `inherit` keyword copies the parent value (none here).
  kid.style.pointerEvents = 'inherit';
  assert.equal(s.hit(10, 10).target, canvas, 'explicit inherit inherits none');
  // Explicit `none` stays blocked; clearing `btn` re-inherits none.
  kid.style.pointerEvents = 'none';
  assert.equal(s.hit(10, 10).target, canvas);
  btn.style.pointerEvents = '';
  assert.equal(s.hit(210, 10).target, canvas, 'cleared declaration re-inherits none');
  // `initial` resolves to the property initial value (auto) -- stops the chain.
  kid.style.pointerEvents = 'initial';
  assert.equal(s.hit(10, 10).target, kid, 'initial resolves to auto');
});

// (a2) Multi-level inheritance: intermediate `auto` re-enables its subtree only.
test('M986 deep inheritance: middle auto re-enables grandchild, sibling branch stays none', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="under"></div><div id="outer"><div id="mid"><span id="leaf"></span></div><span id="uncle"></span></div>';
  const under = s.d.getElementById('under');
  const outer = s.d.getElementById('outer');
  const mid = s.d.getElementById('mid');
  const leaf = s.d.getElementById('leaf');
  const uncle = s.d.getElementById('uncle');
  outer.style.pointerEvents = 'none';
  mid.style.pointerEvents = 'auto';
  s.set(under, 0, 0, 400, 400);
  s.set(outer, 0, 0, 400, 400);
  s.set(mid, 0, 0, 200, 200);
  s.set(leaf, 10, 10, 50, 50);
  s.set(uncle, 300, 10, 50, 50);
  assert.equal(s.hit(20, 20).target, leaf, 'grandchild inherits the mid auto');
  assert.equal(s.hit(150, 150).target, mid);
  assert.equal(s.hit(310, 20).target, under, 'uncle branch still inherits outer none');
  assert.equal(s.hit(350, 350).target, under, 'outer body itself never a target');
});

// (b) Invalid/unknown values fail safe to the CSS initial (`auto`/`visible`).
test('M986 invalid pointer-events and visibility strings fail safe to initial auto/visible', () => {
  assert.equal(readStyleInfo({ pointerEvents: 'bogus-token' }).pointerEventsNone, false);
  assert.equal(readStyleInfo({ pointerEvents: 'visiblestroke' }).pointerEventsNone, false);
  assert.equal(readStyleInfo({ pointerEvents: 'visiblePainted' }).pointerEventsNone, false);
  assert.equal(readStyleInfo({ pointerEvents: 'all' }).pointerEventsNone, false);
  assert.equal(readStyleInfo({ pointerEvents: 'NONE' }).pointerEventsNone, true, 'case-insensitive none');
  assert.equal(readStyleInfo({ pointerEvents: ' none ' }).pointerEventsNone, true, 'trimmed none');
  assert.equal(readStyleInfo({ pointerEvents: 999 }).pointerEventsNone, false, 'unknown enum slot -> auto');
  assert.equal(readStyleInfo({ pointerEvents: NaN }).pointerEventsNone, false, 'NaN -> auto');
  assert.equal(readStyleInfo({ pointerEvents: 'inherit' }).pointerEventsNone, false);
  assert.equal(readStyleInfo({ visibility: 'bogus-token' }).visibilityHidden, false);
  assert.equal(readStyleInfo({ visibility: 'HIDDEN' }).visibilityHidden, true);
  // Traversal: a child carrying an unrecognised token is hittable (initial auto).
  const s = makeScene();
  s.d.body.innerHTML = '<div id="overlay"><span id="kid"></span></div>';
  const overlay = s.d.getElementById('overlay');
  const kid = s.d.getElementById('kid');
  overlay.style.pointerEvents = 'none';
  // Virtual style storage demotes unknown keywords to `inherit`; the plain-object
  // path below proves the raw resolver fail-safe without the demotion.
  assert.equal(kid.style.pointerEvents, '', 'undeclared kid in virtual doc');
  kid.style.pointerEvents = 'visiblePainted';
  s.set(overlay, 0, 0, 200, 200);
  s.set(kid, 0, 0, 100, 100);
  assert.equal(s.hit(10, 10).target, kid, 'non-none keyword re-enables');
  assert.equal(s.hit(10, 10, { styleOf: (n) => (n === kid ? { pointerEvents: 'bogus-token' } : null) }).target, kid,
    'raw unknown token -> initial auto (fail-safe)');
});

// (c) visibility inheritance: hidden parent + visible child hits; undeclared
// child of a hidden parent stays hidden; collapse behaves like hidden.
test('M986 visibility inherits; explicit visible descendant hits through hidden ancestor', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="parent"><span id="plain"></span><span id="shown"></span><span id="dead"></span></div>';
  const parent = s.d.getElementById('parent');
  const plain = s.d.getElementById('plain');
  const shown = s.d.getElementById('shown');
  const dead = s.d.getElementById('dead');
  parent.style.visibility = 'hidden';
  shown.style.visibility = 'visible';
  dead.style.visibility = 'collapse';
  s.set(parent, 0, 0, 400, 200);
  s.set(plain, 0, 0, 100, 100);
  s.set(shown, 150, 0, 100, 100);
  s.set(dead, 300, 0, 100, 100);
  assert.equal(s.hit(10, 10), null, 'undeclared child inherits hidden');
  const shownHit = s.hit(160, 10);
  assert.equal(shownHit.target, shown, 'explicit visible child of hidden parent hits');
  assert.deepEqual(shownHit.path, [s.d.documentElement, s.d.body, parent, shown]);
  assert.equal(s.hit(310, 10), null, 'collapse child never hits');
  // Deep: visible grandchild under a hidden middle still hits.
  const s2 = makeScene();
  s2.d.body.innerHTML = '<div id="top"><div id="mid"><span id="leaf"></span></div></div>';
  const top = s2.d.getElementById('top');
  const mid = s2.d.getElementById('mid');
  const leaf = s2.d.getElementById('leaf');
  top.style.visibility = 'hidden';
  leaf.style.visibility = 'visible';
  s2.set(top, 0, 0, 200, 200);
  s2.set(mid, 0, 0, 200, 200);
  s2.set(leaf, 10, 10, 50, 50);
  assert.equal(s2.hit(20, 20).target, leaf, 'visible leaf under hidden chain hits');
  assert.equal(s2.hit(150, 150), null, 'mid inherits hidden from top');
});

// (c2) Stacking: higher z-index wins regardless of DOM order; display:none prunes.
test('M986 higher z-index wins over later sibling; display none prunes the subtree', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="first"></div><div id="second"></div><div id="gone"><span id="goneKid"></span></div>';
  const first = s.d.getElementById('first');
  const second = s.d.getElementById('second');
  const gone = s.d.getElementById('gone');
  const goneKid = s.d.getElementById('goneKid');
  first.style.zIndex = '5';
  second.style.zIndex = '1';
  gone.style.display = 'none';
  gone.style.zIndex = '99';
  s.set(first, 0, 0, 100, 100);
  s.set(second, 0, 0, 100, 100);
  s.set(gone, 0, 0, 100, 100);
  s.set(goneKid, 0, 0, 100, 100);
  assert.equal(s.hit(10, 10).target, first, 'z=5 earlier sibling beats z=1 later sibling; display:none z=99 pruned');
  first.style.display = 'none';
  assert.equal(s.hit(10, 10).target, second, 'fallen-back winner after first pruned');
});

// (d) overflow clip: hidden/scroll/auto/clip ancestors clip overflowing
// descendants; visible does not; per-axis clip; self-hit inside own box kept.
test('M986 overflow hidden clips overflowing descendant; visible does not; per-axis clip', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="clipper"><div id="kid"></div></div>';
  const clipper = s.d.getElementById('clipper');
  const kid = s.d.getElementById('kid');
  clipper.style.overflow = 'hidden';
  s.set(clipper, 0, 0, 100, 100);
  s.set(kid, 50, 50, 200, 200);
  assert.equal(s.hit(60, 60).target, kid, 'inside clip region hits kid');
  assert.equal(s.hit(150, 60), null, 'horizontally clipped outside clipper misses');
  assert.equal(s.hit(60, 150), null, 'vertically clipped outside clipper misses');
  assert.equal(s.hit(10, 10).target, clipper, 'clipper own box still hits itself');
  // visible overflow: kid partially outside still hits.
  clipper.style.overflow = 'visible';
  assert.equal(s.hit(150, 60).target, kid, 'visible overflow does not clip');
  // per-axis: only x clips.
  clipper.style.overflowX = 'hidden';
  clipper.style.overflowY = 'visible';
  assert.equal(s.hit(150, 60), null, 'overflow-x hidden clips x overflow');
  assert.equal(s.hit(60, 150)?.target, kid, 'overflow-y visible leaves y overflow hittable');
});

// (d2) Containing-block escape: absolute descendant whose containing block lies
// outside the clip ancestor is NOT clipped by an inner overflow box; when the
// clip ancestor IS the containing block (positioned), it does clip.
test('M986 overflow clip escapes only when containing block is outside the clip box', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="cb"><div id="clipper"><div id="kid"></div></div></div>';
  const cb = s.d.getElementById('cb');
  const clipper = s.d.getElementById('clipper');
  const kid = s.d.getElementById('kid');
  cb.style.position = 'relative';
  clipper.style.overflow = 'hidden';
  kid.style.position = 'absolute';
  s.set(cb, 0, 0, 400, 400);
  s.set(clipper, 0, 0, 100, 100);
  s.set(kid, 150, 50, 100, 100);
  assert.equal(s.hit(160, 60)?.target, kid, 'absolute escapes inner overflow (CB is outer)');
  // Now the clipper itself is positioned: it becomes the containing block.
  clipper.style.position = 'relative';
  assert.equal(s.hit(160, 60)?.target, cb, 'positioned clipper is the CB: kid clipped, hit falls to CB box');
  assert.equal(s.hit(60, 60)?.target, clipper, 'inside clipper box (outside kid box) hits clipper itself');
  // fixed descendant escapes an untransformed overflow ancestor entirely.
  kid.style.position = 'fixed';
  assert.equal(s.hit(160, 60).target, kid, 'fixed escapes overflow clip');
});

// (d3) StyleRecord overflow slots participate (enum path).
test('M986 StyleRecord overflow hidden slot clips descendants', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="clipper"><div id="kid"></div></div>';
  const clipper = s.d.getElementById('clipper');
  const kid = s.d.getElementById('kid');
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.OVERFLOW_X, OVERFLOW.HIDDEN);
  writeStyleU32(rec, STYLE_U32.OVERFLOW_Y, OVERFLOW.HIDDEN);
  clipper.styleRecord = rec;
  s.set(clipper, 0, 0, 100, 100);
  s.set(kid, 50, 50, 200, 200);
  assert.equal(s.hit(60, 60).target, kid);
  assert.equal(s.hit(150, 60), null, 'StyleRecord overflow hidden clips');
});

// (e) Never-throws: hostile getters, proxies and missing rects degrade safely.
test('M986 hostile style getters and missing rects never throw', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="hostile"><span id="kid"></span></div><div id="plain"></div>';
  const hostile = s.d.getElementById('hostile');
  const kid = s.d.getElementById('kid');
  const plain = s.d.getElementById('plain');
  s.set(hostile, 0, 0, 200, 200);
  s.set(kid, 10, 10, 50, 50);
  s.set(plain, 300, 0, 100, 100);
  const hostileStyle = new Proxy({}, {
    get(_t, prop) {
      if (prop === 'pointerEvents' || prop === 'pointer-events') throw new Error('boom pe');
      if (prop === 'visibility') throw new Error('boom vis');
      if (prop === 'overflow' || prop === 'overflowX' || prop === 'overflow-x') throw new Error('boom ov');
      if (prop === 'overflowY' || prop === 'overflow-y') throw new Error('boom oy');
      return undefined;
    },
  });
  let res;
  assert.doesNotThrow(() => {
    res = s.hit(20, 20, { styleOf: (n) => (n === hostile ? hostileStyle : null) });
  });
  assert.ok(res === null || res.target === hostile || res.target === kid, 'hostile style isolated');
  // Throwing layout hook for one node falls back to the other candidates.
  assert.doesNotThrow(() => {
    res = s.hit(310, 10, {
      getLayoutOf: (n) => {
        if (n === hostile) throw new Error('layout boom');
        return s.layout.get(n) || null;
      },
    });
  });
  assert.equal(res.target, plain);
  // readStyleInfo itself never throws on exploding getters.
  assert.doesNotThrow(() => readStyleInfo(hostileStyle));
  const info = readStyleInfo(hostileStyle);
  assert.equal(info.pointerEventsNone, false);
  assert.equal(info.visibilityHidden, false);
  // Enum sanity: AUTO slot reads hittable, NONE slot reads blocked.
  assert.equal(readStyleInfo({ pointerEvents: POINTER_EVENTS.AUTO }).pointerEventsNone, false);
  assert.equal(readStyleInfo({ pointerEvents: POINTER_EVENTS.NONE }).pointerEventsNone, true);
  assert.equal(readStyleInfo({ visibility: VISIBILITY.VISIBLE }).visibilityHidden, false);
  assert.equal(readStyleInfo({ visibility: VISIBILITY.HIDDEN }).visibilityHidden, true);
});

// Text nodes follow the same effective inheritance (parent chain decides).
test('M986 text hit respects effective pointer-events/visibility inheritance', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="wrap"><span id="span">hello</span></div>';
  const wrap = s.d.getElementById('wrap');
  const span = s.d.getElementById('span');
  const text = span.firstChild;
  s.set(span, 0, 0, 1, 1);
  s.set(text, 10, 10, 60, 20);
  wrap.style.pointerEvents = 'none';
  assert.equal(s.hit(20, 20), null, 'span+text inherit wrap none');
  span.style.pointerEvents = 'auto';
  assert.equal(s.hit(20, 20)?.target, span, 'span explicit auto re-enables its text');
  // Pointer-events axis done; visibility does not override pointer-events.
  span.style.pointerEvents = '';
  span.style.visibility = 'visible';
  assert.equal(s.hit(20, 20), null, 'visible span still inherits wrap pe none');
  span.style.visibility = '';
  wrap.style.pointerEvents = 'auto';
  wrap.style.visibility = 'hidden';
  assert.equal(s.hit(20, 20), null, 'span+text inherit wrap visibility hidden');
  span.style.visibility = 'visible';
  assert.equal(s.hit(20, 20)?.target, span, 'span explicit visible re-enables its text');
});
