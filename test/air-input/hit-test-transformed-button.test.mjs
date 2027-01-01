import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createHitCoreAdapter } from '../../src/air-input/hit-core-adapter.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { POINTER_EVENTS } from '../../src/air-contracts/style-contract.mjs';
import { encodeStyleRecordV2, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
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

// Self-contained harness: real VirtualDocument + per-node layout/style maps.
// Plain-object style records mirror what `styleOf` callers / computed-style
// providers hand to hit-test; keys appear in camelCase, kebab-case, or mixed.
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

// ---------------------------------------------------------------------------
// pointer-events: none full-screen overlay over a button (mission core)
// ---------------------------------------------------------------------------

test('M1266 full-viewport pointer-events none overlay (camelCase) passes through to button below', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<button id="cta"></button><div id="vignette"></div><div id="grain"></div>';
  const cta = s.d.getElementById('cta');
  const vignette = s.d.getElementById('vignette');
  const grain = s.d.getElementById('grain');
  s.set(cta, 100, 100, 120, 44);
  s.set(vignette, 0, 0, 800, 600);
  s.set(grain, 0, 0, 800, 600);
  s.style(vignette, { pointerEvents: 'none' });
  s.style(grain, { pointerEvents: 'none' });
  assert.equal(s.idAt(160, 122), 'cta', 'click lands on the button under two full-screen none overlays');
  assert.equal(s.idAt(100, 100), 'cta', 'button top-left corner still hits');
  assert.equal(s.idAt(219.9, 143.9), 'cta', 'button bottom-right interior hits');
  // Off-button area inside the overlays: nothing hittable there (body/html have no box).
  assert.equal(s.idAt(500, 400), null, 'overlay body itself is never a target');
});

test('M1266 full-viewport pointer-events none overlay (kebab-case key) passes through to button below', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<button id="cta"></button><div id="film"></div>';
  const cta = s.d.getElementById('cta');
  const film = s.d.getElementById('film');
  s.set(cta, 100, 100, 120, 44);
  s.set(film, 0, 0, 800, 600);
  s.style(film, { 'pointer-events': 'none' });
  assert.equal(s.idAt(160, 122), 'cta', 'kebab-case none overlay passes through');
  assert.equal(s.idAt(500, 400), null, 'overlay body itself is never a target');
});

test('M1266 inline-style pointerEvents none set on the virtual element itself passes through', () => {
  const d = createVirtualDocument();
  const layout = new Map();
  d.body.innerHTML = '<button id="cta"></button><div id="vignette"></div>';
  const cta = d.getElementById('cta');
  const vignette = d.getElementById('vignette');
  vignette.style.pointerEvents = 'none';
  assert.equal(vignette.style.pointerEvents, 'none', 'virtual inline style round-trips');
  layout.set(cta, { x: 100, y: 100, width: 120, height: 44 });
  layout.set(vignette, { x: 0, y: 0, width: 800, height: 600 });
  const hit = hitCoreAdapter.hitTestDocument({
    doc: d, x: 160, y: 122,
    getLayoutOf: (n) => layout.get(n) || null,
  });
  assert.equal(hit?.target?.id, 'cta', 'default styleOf path reads the inline none');
});

test('M1266 stylesheet-class style record with pointer-events none passes through', () => {
  // A "class style record": the resolved (computed) declaration block for
  // `.vignette { position:absolute; inset:0; pointer-events:none }`, supplied
  // through styleOf exactly like a computed-style provider would.
  const s = makeScene();
  s.d.body.innerHTML = '<button id="cta"></button><div id="vignette"></div>';
  const cta = s.d.getElementById('cta');
  const vignette = s.d.getElementById('vignette');
  s.set(cta, 100, 100, 120, 44);
  s.set(vignette, 0, 0, 800, 600);
  s.style(vignette, {
    position: 'absolute', inset: '0', opacity: '0.6',
    'pointer-events': 'none', 'z-index': '50',
  });
  assert.equal(s.idAt(160, 122), 'cta', 'class-record none overlay (with z-index) passes through');
});

test('M1266 StyleRecord v2 pointer-events NONE overlay passes through', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<button id="cta"></button><div id="vignette"></div>';
  const cta = s.d.getElementById('cta');
  const vignette = s.d.getElementById('vignette');
  const rec = encodeStyleRecordV2({ display: 'block' });
  rec[STYLE_V2_PAINT_WORD.POINTER_EVENTS] = POINTER_EVENTS.NONE;
  s.set(cta, 100, 100, 120, 44);
  s.set(vignette, 0, 0, 800, 600);
  vignette.styleRecordV2 = rec;
  // Scene harness styleOf returns null for vignette (no map entry), so the
  // default styleOf path must be used for the record to be seen.
  const hit = hitCoreAdapter.hitTestDocument({
    doc: s.d, x: 160, y: 122,
    getLayoutOf: (n) => s.layout.get(n) || null,
  });
  assert.equal(hit?.target?.id, 'cta', 'enum NONE v2 word overlay passes through');
});

// ---------------------------------------------------------------------------
// pointer-events key-convention robustness (hit-core kernel style analysis)
// ---------------------------------------------------------------------------

test('M1266 pointer-events key conventions (camelCase/kebab-case/empty string) pass through to the button', () => {
  const cases = [
    ['camelCase none', { pointerEvents: 'none' }, 'cta'],
    ['kebab-case none', { 'pointer-events': 'none' }, 'cta'],
    ['camelCase auto', { pointerEvents: 'auto' }, 'overlay'],
    ['kebab-case auto', { 'pointer-events': 'auto' }, 'overlay'],
    ['empty camelCase falls through to kebab none', { pointerEvents: '', 'pointer-events': 'none' }, 'cta'],
    ['empty string is undeclared', { 'pointer-events': '' }, 'overlay'],
    ['enum NONE', { pointerEvents: POINTER_EVENTS.NONE }, 'cta'],
    ['kebab enum NONE', { 'pointer-events': POINTER_EVENTS.NONE }, 'cta'],
    ['enum AUTO', { pointerEvents: POINTER_EVENTS.AUTO }, 'overlay'],
  ];
  for (const [name, style, expected] of cases) {
    const s = makeScene();
    s.d.body.innerHTML = '<button id="cta"></button><div id="overlay"></div>';
    const cta = s.d.getElementById('cta');
    const overlay = s.d.getElementById('overlay');
    s.set(cta, 100, 100, 120, 44);
    s.set(overlay, 0, 0, 800, 600);
    s.style(overlay, style);
    assert.equal(s.idAt(160, 122), expected, name);
  }
});

test('M1266 kebab-case visibility/display conventions are read symmetrically', () => {
  const cases = [
    ['visibility hidden', { visibility: 'hidden' }, null],
    ['display none', { display: 'none' }, null],
    ['display NONE case-insensitive', { display: 'NONE' }, null],
  ];
  for (const [name, style, expected] of cases) {
    const s = makeScene();
    s.d.body.innerHTML = '<button id="cta"></button>';
    const cta = s.d.getElementById('cta');
    s.set(cta, 100, 100, 120, 44);
    s.style(cta, style);
    assert.equal(s.idAt(160, 122), expected, name);
  }
});

// ---------------------------------------------------------------------------
// Descendant semantics: none overlay with a re-enabled child button
// ---------------------------------------------------------------------------

test('M1266 none overlay: undeclared child inherits none, explicit auto child button hits', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="backdrop"></div><div id="hud"><span id="label"></span><button id="ok"></button></div>';
  const backdrop = s.d.getElementById('backdrop');
  const hud = s.d.getElementById('hud');
  const label = s.d.getElementById('label');
  const ok = s.d.getElementById('ok');
  s.set(backdrop, 0, 0, 800, 600);
  s.set(hud, 0, 0, 800, 600);
  s.set(label, 10, 10, 100, 30);
  s.set(ok, 200, 100, 120, 44);
  s.style(hud, { 'pointer-events': 'none' });
  assert.equal(s.idAt(50, 20), 'backdrop', 'undeclared child of none overlay inherits none');
  assert.equal(s.idAt(260, 122), 'backdrop', 'still-transparent button area falls through before opt-in');
  s.style(ok, { 'pointer-events': 'auto' });
  assert.equal(s.idAt(260, 122), 'ok', 'explicit auto button inside none overlay hits');
  assert.equal(s.idAt(50, 20), 'backdrop', 'sibling label still inherits none');
});

// ---------------------------------------------------------------------------
// CSS transform on the button: translate / skew / matrix / rotate
// ---------------------------------------------------------------------------

test('M1266 translated button: hit follows the visual box, old layout box misses', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<button id="cta"></button>';
  const cta = s.d.getElementById('cta');
  s.set(cta, 100, 100, 120, 44);
  s.style(cta, { transform: 'translate(50px, 30px)' });
  // Visual box: [150,270) x [130,174).
  assert.equal(s.idAt(210, 152), 'cta', 'center of visual box hits');
  assert.equal(s.idAt(150, 130), 'cta', 'visual top-left corner (closed) hits');
  assert.equal(s.idAt(269.9, 173.9), 'cta', 'visual bottom-right interior hits');
  assert.equal(s.idAt(270, 152), null, 'visual right edge half-open');
  assert.equal(s.idAt(160, 174), null, 'visual bottom edge half-open');
  assert.equal(s.idAt(149.9, 152), null, 'left of visual box misses');
  assert.equal(s.idAt(160, 129.9), null, 'above visual box misses');
  assert.equal(s.idAt(120, 115), null, 'old layout center now misses');
});

test('M1266 skewX button: client point inverse-maps through the shear matrix', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<button id="skewed"></button>';
  const btn = s.d.getElementById('skewed');
  // Layout box [0,100)x[0,50), center (50,25). skewX(45deg): x' = x + tan45*(y-25), y' = y.
  // Visual quad corners: TL(-25,0) TR(75,0) BR(125,50) BL(25,50).
  s.set(btn, 0, 0, 100, 50);
  s.style(btn, { transform: 'skewX(45deg)' });
  assert.equal(s.idAt(0, 25), 'skewed', 'mid-height point stays on the axis');
  assert.equal(s.idAt(60, 5), 'skewed', 'top edge sheared left: (60,5) inside quad');
  assert.equal(s.idAt(90, 5), null, 'top-right cut by shear misses');
  assert.equal(s.idAt(110, 45), 'skewed', 'bottom edge sheared right: (110,45) inside quad');
  assert.equal(s.idAt(10, 45), null, 'bottom-left cut by shear misses');
  // Mid-height (y=25, the origin row) is unshifted: x=-20 stays outside.
  assert.equal(s.idAt(-20, 25), null, 'origin row is unshifted by skewX');
  // Above the origin the top edge shifts left of the layout box: TL corner (-25,0).
  assert.equal(s.idAt(-20, 2), 'skewed', 'near TL corner left of layout box hits via shear');
});

test('M1266 skewY button: client point inverse-maps through the shear matrix', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<button id="skewedY"></button>';
  const btn = s.d.getElementById('skewedY');
  // Layout box [0,100)x[0,50), center (50,25). skewY(45deg): x' = x, y' = y + tan45*(x-50).
  // Visual corners: TL(0,-50) TR(100,0) BR(100,100) BL(0,50).
  s.set(btn, 0, 0, 100, 50);
  s.style(btn, { transform: 'skewY(45deg)' });
  assert.equal(s.idAt(50, 25), 'skewedY', 'center hits');
  assert.equal(s.idAt(90, 55), 'skewedY', 'right side sheared down: (90,55) inside quad');
  assert.equal(s.idAt(90, 10), null, 'right-top cut by shear misses');
  assert.equal(s.idAt(10, 0), 'skewedY', 'left side sheared up: (10,0) inside quad (local y=40)');
  assert.equal(s.idAt(10, 45), null, 'left-bottom cut by shear misses');
});

test('M1266 matrix() array on the button maps the client point into local rect', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<button id="btn"></button>';
  const btn = s.d.getElementById('btn');
  // matrix(1, 0, 1, 1, 10, 20): x' = x + y + 10, y' = y + 20 (before origin bake;
  // origin is the box center (70,60), so the bake folds the shear about the center).
  // Local (x,y) -> document: dx = x-70+dy', precisely x' = x + (y-60) + 10, y' = y + 20.
  // Layout box [50,90)x[50,70): visual corners (50,70)->(0,70)? compute directly:
  // TL(50,50)->(50-10+10, 70) = (50,70); TR(90,50)->(90,70); BR(90,70)->(110,90); BL(50,70)->(70,90).
  s.set(btn, 50, 50, 40, 20);
  s.style(btn, { transform: [1, 0, 1, 1, 10, 20] });
  assert.equal(s.idAt(70, 80), 'btn', 'visual center hits');
  assert.equal(s.idAt(55, 72), 'btn', 'inside sheared quad near top-left');
  assert.equal(s.idAt(52, 88), null, 'bottom-left cut by shear misses');
  assert.equal(s.idAt(108, 72), null, 'top-right cut by shear misses');
  assert.equal(s.idAt(105, 88), 'btn', 'inside sheared quad near bottom-right');
});

test('M1266 rotate(45deg) button: exact quad hit, AABB corners miss', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<button id="dial"></button>';
  const btn = s.d.getElementById('dial');
  s.set(btn, 100, 100, 80, 40);
  s.style(btn, { transform: 'rotate(45deg)', transformOrigin: '0 0' });
  // Center (140,120). Visual tips: top (140+14.14..., ...) -> half-diag along 45deg.
  // Diagonal half-length = sqrt(40^2+20^2) = 44.72. Tips at center +/- 44.72*(cos,sin) variants.
  // Origin '0 0' = layout box top-left (100,100): rotation pivots about that corner.
  // Layout box [100,180)x[100,140). Visual corners: TL(100,100) TR(156.6,156.6)
  // BR(128.3,184.9) BL(71.7,128.3); right edge midpoint (180,120) -> (142.4,170.7).
  // Local center (140,120) maps to (114.1,142.4); the layout center itself is outside.
  assert.equal(s.idAt(100, 100), 'dial', 'pivot corner is the closed local TL corner');
  assert.equal(s.idAt(114, 142), 'dial', 'visual center hits');
  assert.equal(s.idAt(140, 120), null, 'layout center maps to local y=85.9, above the box');
  assert.equal(s.idAt(140, 80), null, 'directly above the pivot at 40px is outside the rotated quad');
  assert.equal(s.idAt(140, 168), 'dial', 'inside near right edge midpoint (142.4,170.7)');
  assert.equal(s.idAt(154, 154), 'dial', 'inside near TR corner (156.6,156.6)');
  assert.equal(s.idAt(157, 157), null, 'past TR corner tip (local x=180.7 half-open) misses');
  assert.equal(s.idAt(72, 101), null, 'AABB top-left corner (71.7,100) is outside the rotated quad');
});

test('M1266 transform carried on layout record (node.transform matrix string) skews the button', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<button id="btn"></button>';
  const btn = s.d.getElementById('btn');
  s.set(btn, 0, 0, 100, 50, { transform: 'skewX(45deg)' });
  assert.equal(s.idAt(60, 5), 'btn', 'top sheared point hits');
  assert.equal(s.idAt(90, 5), null, 'top-right cut misses');
  assert.equal(s.idAt(110, 45), 'btn', 'bottom sheared point hits');
});

test('M1266 translated button under a pointer-events none overlay still receives the click', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<button id="cta"></button><div id="vignette"></div>';
  const cta = s.d.getElementById('cta');
  const vignette = s.d.getElementById('vignette');
  s.set(cta, 100, 100, 120, 44);
  s.set(vignette, 0, 0, 800, 600);
  s.style(cta, { transform: 'translate(50px, 30px)' });
  s.style(vignette, { 'pointer-events': 'none' });
  assert.equal(s.idAt(210, 152), 'cta', 'visual box center hits through overlay');
  assert.equal(s.idAt(120, 115), null, 'pre-transform position is not hittable through overlay');
});

// ---------------------------------------------------------------------------
// display:none / visibility:hidden elements are skipped
// ---------------------------------------------------------------------------

test('M1266 display none button is skipped and the click falls through', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="under"></div><button id="cta"></button>';
  const under = s.d.getElementById('under');
  const cta = s.d.getElementById('cta');
  s.set(under, 0, 0, 400, 300);
  s.set(cta, 100, 100, 120, 44);
  s.style(cta, { display: 'none' });
  assert.equal(s.idAt(160, 122), 'under', 'display none button skipped, underlay wins');
  s.style(cta, { display: 'block' });
  assert.equal(s.idAt(160, 122), 'cta', 'display block button hits again');
});

test('M1266 display none parent prunes its whole subtree', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="under"></div><div id="gone"><button id="kid"></button></div>';
  const under = s.d.getElementById('under');
  const gone = s.d.getElementById('gone');
  const kid = s.d.getElementById('kid');
  s.set(under, 0, 0, 400, 300);
  s.set(gone, 0, 0, 400, 300);
  s.set(kid, 100, 100, 120, 44);
  s.style(gone, { display: 'none' });
  assert.equal(s.idAt(160, 122), 'under', 'child of display none parent never hits');
});

test('M1266 visibility hidden button is skipped; explicit visible child still hits', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="under"></div><button id="cta"></button><div id="wrap"><button id="kid"></button></div>';
  const under = s.d.getElementById('under');
  const cta = s.d.getElementById('cta');
  const wrap = s.d.getElementById('wrap');
  const kid = s.d.getElementById('kid');
  s.set(under, 0, 0, 600, 400);
  s.set(cta, 100, 100, 120, 44);
  s.set(wrap, 300, 100, 200, 100);
  s.set(kid, 320, 120, 120, 44);
  s.style(cta, { visibility: 'hidden' });
  assert.equal(s.idAt(160, 122), 'under', 'visibility hidden button skipped');
  s.style(wrap, { visibility: 'hidden' });
  assert.equal(s.idAt(380, 142), 'under', 'kid inherits hidden from wrap');
  s.style(kid, { visibility: 'visible' });
  assert.equal(s.idAt(380, 142), 'kid', 'explicit visible kid hits through hidden wrap');
});

test('M1266 visibility collapse button is skipped like hidden', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="under"></div><button id="cta"></button>';
  const under = s.d.getElementById('under');
  const cta = s.d.getElementById('cta');
  s.set(under, 0, 0, 400, 300);
  s.set(cta, 100, 100, 120, 44);
  s.style(cta, { visibility: 'collapse' });
  assert.equal(s.idAt(160, 122), 'under', 'collapse button skipped');
});

test('M1266 transformed + display none / visibility hidden combinations stay skipped', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="under"></div><button id="a"></button><button id="b"></button>';
  const under = s.d.getElementById('under');
  const a = s.d.getElementById('a');
  const b = s.d.getElementById('b');
  s.set(under, 0, 0, 800, 600);
  s.set(a, 100, 100, 120, 44);
  s.set(b, 300, 100, 120, 44);
  s.style(a, { transform: 'translate(50px, 30px)', display: 'none' });
  s.style(b, { transform: 'translate(50px, 30px)', visibility: 'hidden' });
  assert.equal(s.idAt(210, 152), 'under', 'translated display none button skipped at visual box');
  assert.equal(s.idAt(410, 152), 'under', 'translated visibility hidden button skipped at visual box');
  assert.equal(s.idAt(160, 122), 'under', 'old layout position of a also skipped');
});
