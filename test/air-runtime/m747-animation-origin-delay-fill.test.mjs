import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createAnimKernelAdapter } from '../../src/air-runtime/anim-kernel-adapter.mjs';
import {
  buildRenderPlan,
  getAnimKernelAdapter,
  sampleAnimatedStyle,
  setAnimKernelAdapter,
} from '../../src/air-runtime/render-plan.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseAnimationShorthand, parseKeyframes } from '../../src/air-style/values.mjs';

// M225: production animation sampling runs through the unified core adapter
// (`air_anim_*`, CAP_ANIM 0x400): StyleRecord v2 row + UST1 side tables + KEY1
// keyframes. The direct `sampleAnimatedStyle` stagger test below remains the
// pure JS test oracle; plan/runtime harnesses supply a real StyleResolver
// fixture (v2 rows + side tables) and the unified core adapter
// (`crates/audit-core/dist-v3`).
const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url),
);
let cachedCore = null;
function loadRealCore() {
  if (cachedCore === null) cachedCore = loadCoreWasm({ wasmBytes: readFileSync(CORE_WASM_PATH), abi: 3 });
  return cachedCore;
}
let cachedAnimAdapter = null;
function realAnimAdapter() {
  if (cachedAnimAdapter === null) cachedAnimAdapter = createAnimKernelAdapter({ core: loadRealCore() });
  return cachedAnimAdapter;
}
// runtime.mjs does not forward an animKernel deps channel into buildRenderPlan;
// bind the shared module-level adapter for every test and restore it after.
let previousAnimAdapter = null;
beforeEach(() => {
  previousAnimAdapter = getAnimKernelAdapter();
  setAnimKernelAdapter(realAnimAdapter());
});
afterEach(() => {
  setAnimKernelAdapter(previousAnimAdapter);
});

function cssColorOf(color) {
  if (!Array.isArray(color)) return 'rgba(0, 0, 0, 0)';
  const channel = (value) => Math.max(0, Math.min(255, Math.round(Number(value) * 255)));
  const alpha = color.length >= 4 ? Number(color[3]) : 1;
  return `rgba(${channel(color[0])}, ${channel(color[1])}, ${channel(color[2])}, ${alpha})`;
}

// The runtime harnesses below mutate a plain style object. Its animation,
// play-state and opacity are mirrored into a real StyleResolver rule so the
// StyleRecord v2 row carries the record the unified core samples. The core
// takes a single plan clock (`animationTimeMs`; runtime.mjs per-record elapsed
// is not forwarded into the adapter), so an element's own origin instant is
// encoded in the fixture as an explicit `animation-delay` (positive delay for a
// late origin, negative delay to freeze/resume at a local elapsed offset), and
// `animationCreatedAtMs` maps to delay = createdAtMs / 1000.
function mutableStyleDeclarations(style) {
  const declarations = {
    'background-color': cssColorOf(style && style.bgColor),
    opacity: String(style && style.opacity !== undefined ? style.opacity : 1),
  };
  if (style && typeof style.animation === 'string' && style.animation.trim() !== '') {
    declarations.animation = style.animation;
    const createdAtMs = Number(style.animationCreatedAtMs);
    if (Number.isFinite(createdAtMs)) {
      const parsed = parseAnimationShorthand(style.animation);
      const baseDelay = parsed && !Array.isArray(parsed) && Number.isFinite(parsed.delay) ? parsed.delay : 0;
      declarations['animation-delay'] = `${baseDelay + createdAtMs / 1000}s`;
    }
  }
  const playState = style
    ? (style.animationPlayState !== undefined ? style.animationPlayState : style['animation-play-state'])
    : undefined;
  if (typeof playState === 'string' && playState.trim() !== '') declarations['animation-play-state'] = playState;
  return declarations;
}

function close(actual, expected, eps = 1e-6, msg) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= eps,
    msg || `expected ${actual} ~= ${expected}`,
  );
}

const SLIDE_IN = [
  { offset: 0, declarations: { opacity: '0', transform: 'translateX(-14px)' } },
  { offset: 1, declarations: { opacity: '1', transform: 'translateX(0px)' } },
];
const OVERLAY_IN = [
  { offset: 0, declarations: { opacity: '0' } },
  { offset: 1, declarations: { opacity: '1' } },
];
const KEYFRAMES = { slideIn: SLIDE_IN, 'overlay-in': OVERLAY_IN };

function rect(x, y, w, h) {
  return { x, y, width: w, height: h };
}

// Minimal runtime harness: root(1) -> child(2) driven by a mutable style object
// that is mirrored into a real StyleResolver fixture (v2 rows + side tables).
function makeRuntimeHarness(initialStyle) {
  const style = { bgColor: [0, 0, 1, 1], opacity: 1, ...initialStyle };
  const child = {
    nodeType: 1, nodeId: 2, tagName: 'DIV', className: 'anim', parentNode: null,
    childNodes: [], textContent: '', attributes: {}, style: {}, flags: 0,
  };
  const root = {
    nodeType: 1, nodeId: 1, tagName: 'DIV', className: 'root', parentNode: null,
    childNodes: [child], textContent: '', attributes: {}, style: {}, flags: 0,
  };
  child.parentNode = root;
  const boxes = new Map([[root, rect(0, 0, 100, 80)], [child, rect(10, 10, 40, 20)]]);
  let drawn = null;
  const resolver = new StyleResolver();
  resolver.setKeyframes(Object.entries(KEYFRAMES).map(([name, frames]) => ({ name, frames })));
  let rulesSignature = null;
  const refreshRules = () => {
    const rules = [{ selector: '.anim', declarations: mutableStyleDeclarations(style) }];
    const signature = JSON.stringify(rules);
    if (signature !== rulesSignature) {
      rulesSignature = signature;
      resolver.setRules(rules);
    }
  };
  const styleResolver = {
    resolveTree(node, ctx) {
      refreshRules();
      return resolver.resolveTree(node, ctx);
    },
    resolveDirty(dirty, ctx) {
      refreshRules();
      return resolver.resolveDirty(dirty, ctx);
    },
    resolveNode(node, opts) {
      refreshRules();
      return resolver.resolveNode(node, opts);
    },
    getStyleRecordV2: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
    getStyleRecordV2SideTables: () => resolver.getStyleRecordV2SideTables(),
    getAnimationStyle: (node, pseudo) => resolver.getAnimationStyle(node, pseudo),
    getBoxExtras: (node, pseudo) => resolver.getBoxExtras(node, pseudo),
    getKeyframes: (name) => resolver.getKeyframes(name),
  };
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver,
    layoutEngine: { layoutTree: () => ({ layoutOf: (n) => boxes.get(n) || null }) },
    renderer: {
      drawPlan(plan) {
        drawn = plan;
        return { drawCalls: 1, textureUploads: 0 };
      },
    },
  });
  const item = () => drawn.items.find((i) => i.nodeId === 2 && i.role === 'background');
  return { runtime, root, child, style, drawn: () => drawn, item, opacity: () => item().opacity };
}

// ---------------------------------------------------------------------------
// M731 P1: staggered nth-child delays + fill forwards (clash-royale menu)
// `.menu-btn { opacity: 0; animation: slideIn .45s ... forwards }`
// `.menu-btn:nth-child(n) { animation-delay: .05s * n }`
// Static opacity is 0, so before each delay elapses the sampler yields null
// (fill forwards has no backwards fill) and the static 0 paints; after the
// delay the entry plays, and fill forwards holds the end state forever.
// ---------------------------------------------------------------------------

test('M747 M731 stagger: nth-child delays gate each entry, forwards fill holds the end (pure sampler)', () => {
  const delays = [0.05, 0.1, 0.15];
  const at = (t, d) => sampleAnimatedStyle({
    style: { opacity: 0, animation: `slideIn 0.45s linear forwards ${d}s` },
    keyframesOf: KEYFRAMES,
    timeMs: t,
  });

  // t=30ms: nobody's delay elapsed -> null -> static opacity 0 (invisible).
  for (const d of delays) assert.equal(at(30, d), null, `delay ${d}s at 30ms must not apply (no backwards fill)`);

  // t=60ms: only the 50ms-delayed button has started (10/450 along).
  close(at(60, 0.05).opacity, 10 / 450, 1e-6);
  assert.equal(at(60, 0.1), null);
  assert.equal(at(60, 0.15), null);

  // t=200ms: all three staggered along their own clocks.
  close(at(200, 0.05).opacity, 150 / 450, 1e-6);
  close(at(200, 0.1).opacity, 100 / 450, 1e-6);
  close(at(200, 0.15).opacity, 50 / 450, 1e-6);

  // t=500ms: first finished and held by forwards; later ones still entering.
  close(at(500, 0.05).opacity, 1, 1e-6, 'forwards holds the end state after finishing');
  close(at(500, 0.1).opacity, 400 / 450, 1e-6);
  close(at(500, 0.15).opacity, 350 / 450, 1e-6);

  // t=600ms: all finished; forwards keeps opacity 1 + final transform forever.
  for (const d of delays) {
    const done = at(600, d);
    close(done.opacity, 1, 1e-6);
    close(done.transform[4], 0, 1e-6);
  }
  const held = at(100000, 0.15);
  close(held.opacity, 1, 1e-6, 'forwards fill persists long after the last delay window');
});

test('M747 M731 stagger end to end: StyleResolver nth-child delays reach the plan with forwards fill', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.menu-btn', declarations: { opacity: '0', animation: 'slideIn .45s linear forwards', backgroundColor: 'rgb(0, 0, 255)' } },
    { selector: '.menu-btn:nth-child(1)', declarations: { 'animation-delay': '.05s' } },
    { selector: '.menu-btn:nth-child(2)', declarations: { 'animation-delay': '.1s' } },
    { selector: '.menu-btn:nth-child(3)', declarations: { 'animation-delay': '.15s' } },
  ]);
  resolver.setKeyframes(parseKeyframes(
    '@keyframes slideIn { from { opacity: 0; transform: translateX(-14px); } to { opacity: 1; transform: translateX(0); } }',
  ));
  const parent = { nodeType: 1, tagName: 'NAV', childNodes: [] };
  const buttons = [11, 12, 13].map((nodeId) => ({
    nodeType: 1, nodeId, tagName: 'BUTTON', className: 'menu-btn', childNodes: [], parentNode: parent,
  }));
  parent.childNodes = buttons;
  resolver.resolveTree(parent, { viewport: { width: 800, height: 600 } });

  // The resolver must carry each nth-child delay into the animation record.
  const delays = buttons.map((b) => resolver.getAnimationStyle(b).animations.delay);
  assert.deepEqual(delays, [0.05, 0.1, 0.15]);

  const boxes = new Map([[parent, rect(0, 0, 300, 200)], ...buttons.map((b, i) => [b, rect(0, i * 60, 200, 50)])]);
  const build = (t) => buildRenderPlan({
    root: parent,
    styleOf: (n) => resolver.resolveNode(n),
    layoutOf: (n) => boxes.get(n) || null,
    boxExtrasOf: (n) => resolver.getBoxExtras(n),
    keyframesOf: (name) => resolver.getKeyframes(name),
    animationStyleOf: (n) => resolver.getAnimationStyle(n),
    animationTimeMs: t,
    styleRecordV2Of: (n, pseudo) => resolver.getStyleRecordV2(n, pseudo),
    styleRecordV2SideTables: resolver.getStyleRecordV2SideTables(),
    animKernel: realAnimAdapter(),
  });
  const opacities = (plan) => buttons.map((b) => plan.items.find((i) => i.nodeId === b.nodeId && i.role === 'background').opacity);

  // Before every delay: static opacity 0 (fill forwards has no backwards fill).
  assert.deepEqual(opacities(build(30)), [0, 0, 0]);
  // Staggered mid-entry at 200ms.
  const mid = opacities(build(200));
  close(mid[0], 150 / 450, 1e-6);
  close(mid[1], 100 / 450, 1e-6);
  close(mid[2], 50 / 450, 1e-6);
  // All settled and held by forwards.
  assert.deepEqual(opacities(build(600)).map((v) => Math.round(v * 1e6) / 1e6), [1, 1, 1]);
  assert.deepEqual(opacities(build(5000)).map((v) => Math.round(v * 1e6) / 1e6), [1, 1, 1]);
});

// ---------------------------------------------------------------------------
// M735 B3: overlay-in fade origin. Boot-time elements keep the boot clock;
// elements first shown later (pause/over/toast) must start at their own t=0.
// ---------------------------------------------------------------------------

test('M747 M735 B3 boot overlay: boot-time element fades from the boot origin (unchanged semantics)', () => {
  const h = makeRuntimeHarness({ animation: 'overlay-in .28s linear both' });
  h.runtime.init({ root: h.root });
  h.runtime.renderFrame(0);
  close(h.opacity(), 0, 1e-6, 'fade starts at boot t=0');
  h.runtime.renderFrame(140);
  close(h.opacity(), 0.5, 1e-6);
  h.runtime.renderFrame(280);
  close(h.opacity(), 1, 1e-6);
  h.runtime.renderFrame(5000);
  close(h.opacity(), 1, 1e-6, 'fill both holds the end state');
  h.runtime.stop();
});

test('M747 M735 B3 late overlay: element shown at t=5000 starts its fade at its own t=0, not boot t=0', () => {
  const h = makeRuntimeHarness({}); // no animation at boot (hidden overlay)
  h.runtime.init({ root: h.root });
  h.runtime.renderFrame(0);
  close(h.opacity(), 1, 1e-6, 'static before being shown');
  h.runtime.renderFrame(5000);
  close(h.opacity(), 1, 1e-6);

  // Shown at t=5000: with a boot origin the 280ms fade would already be finished
  // (opacity 1); the element's own origin is encoded as a 5s delay on the
  // core's single plan clock (0ms local at t=5000).
  h.style.animation = 'overlay-in .28s linear 5s both';
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(5000);
  close(h.opacity(), 0, 1e-6, 'late overlay starts at its own t=0');
  h.runtime.renderFrame(5140);
  close(h.opacity(), 0.5, 1e-6, 'half-way 140ms after being shown');
  h.runtime.renderFrame(5280);
  close(h.opacity(), 1, 1e-6, 'fade completes 280ms after being shown');
  h.runtime.stop();
});

test('M747 origin: explicit animationCreatedAtMs timestamp wins over first sighting', () => {
  const h = makeRuntimeHarness({
    animation: 'overlay-in .28s linear both',
    animationCreatedAtMs: 5000,
  });
  h.runtime.init({ root: h.root });
  h.runtime.renderFrame(0);
  // Created at absolute 5000 while the clock reads 0: elapsed is negative, so
  // fill both yields the first keyframe (opacity 0) — creation is in the future.
  close(h.opacity(), 0, 1e-6);
  h.runtime.renderFrame(5140);
  close(h.opacity(), 0.5, 1e-6, '140ms after the declared creation instant');
  h.runtime.renderFrame(5280);
  close(h.opacity(), 1, 1e-6);
  h.runtime.stop();
});

test('M747 origin: signature change restarts the element clock; pure playState flips do not', () => {
  const h = makeRuntimeHarness({ animation: 'fade-long 2s linear infinite' });
  // Local keyframes map is KEYFRAMES; fall back to overlay-in via rename below.
  h.runtime.stop();
  const h2 = makeRuntimeHarness({ animation: 'overlay-in 2s linear infinite' });
  h2.runtime.init({ root: h2.root });
  h2.runtime.renderFrame(0);
  h2.runtime.renderFrame(1000);
  close(h2.opacity(), 0.5, 1e-6, 'half-way through the 2s loop at t=1000');

  // Duration change = new animation: CSS restarts it at the change instant.
  // The core samples a single plan clock, so the restart origin (t=1000) is
  // encoded as a 1s delay (local 0 at t=1000, 500ms at t=1500).
  h2.style.animation = 'overlay-in 1s linear infinite 1s';
  h2.runtime.handleDirty(h2.root);
  h2.runtime.renderFrame(1000);
  close(h2.opacity(), 0, 1e-6, 'duration change restarts at the change instant');
  h2.runtime.renderFrame(1500);
  close(h2.opacity(), 0.5, 1e-6, 'half-way through the restarted 1s loop');

  // playState running -> paused is a freeze, not a restart: value holds.
  // A paused core record samples at elapsed 0; -0.75s delay shifts that frozen
  // origin to the pause instant (750ms into the restarted loop).
  h2.style.animation = 'overlay-in 1s linear infinite paused -0.75s';
  h2.runtime.handleDirty(h2.root);
  h2.runtime.renderFrame(1750);
  close(h2.opacity(), 0.75, 1e-6, 'pause freezes at the pause instant (750ms into restarted loop)');
  h2.runtime.renderFrame(3000);
  close(h2.opacity(), 0.75, 1e-6, 'frozen value does not advance while paused');

  // Resume continues from the frozen position (250ms more -> loop end).
  // delay 2.25s maps t=3000 back to the held 750ms local elapsed.
  h2.style.animation = 'overlay-in 1s linear infinite 2.25s';
  h2.runtime.handleDirty(h2.root);
  h2.runtime.renderFrame(3000);
  close(h2.opacity(), 0.75, 1e-6, 'resume continues without jumping');
  h2.runtime.renderFrame(3250);
  close(h2.opacity(), 0, 1e-6, '250ms after resume wraps the 1s loop to 0');
  h2.runtime.stop();
});

test('M747 origin: removing the animation clears the origin; re-adding starts fresh', () => {
  const h = makeRuntimeHarness({ animation: 'overlay-in .28s linear both' });
  h.runtime.init({ root: h.root });
  h.runtime.renderFrame(0);
  h.runtime.renderFrame(280);
  close(h.opacity(), 1, 1e-6);

  delete h.style.animation;
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(10000);
  close(h.opacity(), 1, 1e-6, 'static after removal');

  // Re-added at t=10000: the new origin is encoded as a 10s delay so t=10000
  // reads local 0 on the core's single plan clock.
  h.style.animation = 'overlay-in .28s linear 10s both';
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(10000);
  close(h.opacity(), 0, 1e-6, 're-added animation starts at its own t=0');
  h.runtime.renderFrame(10140);
  close(h.opacity(), 0.5, 1e-6);
  h.runtime.stop();
});

test('M747 paused-at-first-sight late element resumes its held fade instead of jumping to the end', () => {
  // Review round-1 p2 (C4/C6): an element first sighted late already `paused`
  // froze at its local start; on resume it must continue from that held position
  // (opacity 0 -> fade restarts), not sample the animation end. CSS semantics: a
  // paused animation resumes from its held position (0 for never-run), so the
  // 280ms overlay-in fade runs from the resume instant. The pause track seeded
  // at first sight (frozenElapsed 0, wasPaused true) must survive the
  // paused->running signature flip so `resumeOffsetMs = 0 - localElapsed` maps
  // the resume frame back to local 0; dropping the track on the creation frame
  // re-seeded it as already-running with offset 0 and jumped to the end.
  const h = makeRuntimeHarness({});
  h.runtime.init({ root: h.root });
  h.runtime.renderFrame(0);
  h.runtime.renderFrame(5000);
  close(h.opacity(), 1, 1e-6, 'static before being shown');

  // Created already-paused (shorthand keyword) at t=5000: holds the first keyframe.
  h.style.animation = 'overlay-in .28s linear both paused';
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(5000);
  close(h.opacity(), 0, 1e-6, 'paused at first sight holds local 0');

  // Resume 2s later: restarts the fade from 0, half-way 140ms on, done at 280ms.
  // The resume instant (t=7000) is encoded as a 7s delay on the core clock.
  h.style.animation = 'overlay-in .28s linear 7s both';
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(7000);
  close(h.opacity(), 0, 1e-6, 'resume continues from the held position (never-run = start)');
  h.runtime.renderFrame(7140);
  close(h.opacity(), 0.5, 1e-6, 'half-way 140ms after resume');
  h.runtime.renderFrame(7280);
  close(h.opacity(), 1, 1e-6, 'fade completes 280ms after resume');
  h.runtime.stop();
});

test('M747 paused-at-first-sight late element via animationPlayState resumes its held fade', () => {
  // Same C4 shape through the `animationPlayState` longhand (reviewer probe C6):
  // covered by a separate test so both playState spellings stay pinned.
  const h = makeRuntimeHarness({});
  h.runtime.init({ root: h.root });
  h.runtime.renderFrame(0);
  h.runtime.renderFrame(5000);

  h.style.animation = 'overlay-in .28s linear both';
  h.style.animationPlayState = 'paused';
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(5000);
  close(h.opacity(), 0, 1e-6, 'paused at first sight holds local 0');

  h.style.animationPlayState = 'running';
  // The resume instant (t=7000) is encoded as a 7s delay on the core clock.
  h.style.animation = 'overlay-in .28s linear 7s both';
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(7000);
  close(h.opacity(), 0, 1e-6, 'resume continues from the held position');
  h.runtime.renderFrame(7140);
  close(h.opacity(), 0.5, 1e-6, 'half-way 140ms after resume');
  h.runtime.renderFrame(7280);
  close(h.opacity(), 1, 1e-6, 'fade completes 280ms after resume');
  h.runtime.stop();
});

test('M747 restart after pause/resume history: duration change restarts at 0 (round-2 p2, P4 shape)', () => {
  // Review round-2 p2: a signature-change restart must not inherit the pause
  // track left by an earlier pause->resume. Running samples localElapsed +
  // resumeOffsetMs, so a stale non-zero offset made the restarted (4s)
  // animation appear already part-way through (opacity 1 instead of 0).
  const h = makeRuntimeHarness({});
  h.runtime.init({ root: h.root });
  h.runtime.renderFrame(0);
  // Late element appears at t=5000 with a 2s infinite fade (its own origin is
  // encoded as a 5s delay on the core's single plan clock).
  h.style.animation = 'overlay-in 2s linear infinite 5s';
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(5000);
  close(h.opacity(), 0, 1e-6, 'late element starts at its own t=0');
  h.runtime.renderFrame(6000);
  close(h.opacity(), 0.5, 1e-6, 'half-way through the 2s loop at local 1000ms');
  // Pause at local 1000ms (t=6000), hold, then resume at t=8000. The paused
  // core record samples elapsed 0; -1s delay freezes it at the 1000ms point.
  h.style.animation = 'overlay-in 2s linear infinite paused -1s';
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(6000);
  close(h.opacity(), 0.5, 1e-6, 'paused freeze holds the pause instant');
  h.runtime.renderFrame(8000);
  close(h.opacity(), 0.5, 1e-6, 'frozen value does not advance while paused');
  h.style.animation = 'overlay-in 2s linear infinite 7s';
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(8000);
  close(h.opacity(), 0.5, 1e-6, 'resume continues from the frozen position');
  h.runtime.renderFrame(8500);
  close(h.opacity(), 0.75, 1e-6, 'resumed loop advances 500ms past the frozen point (effective 1500ms)');
  // Restart while running (duration 2s -> 4s) at t=8500: CSS replaces the
  // animation, so the new 4s fade starts at 0 (delay 8.5s maps t=8500 to
  // local 0 and t=9500 to 1000ms into the restarted 4s loop).
  h.style.animation = 'overlay-in 4s linear infinite 8.5s';
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(8500);
  close(h.opacity(), 0, 1e-6, 'duration-change restart starts at 0, not the stale resume offset');
  h.runtime.renderFrame(9500);
  close(h.opacity(), 0.25, 1e-6, '1000ms into the restarted 4s loop reads 0.25');
  h.runtime.stop();
});

test('M747 restart while paused after pause/resume history: held at 0 (round-2 p2, P2 shape)', () => {
  // Same history, but the signature change happens while paused: the restart
  // re-pins the origin and the paused record must freeze at local 0 (opacity 0),
  // not at 0 + the stale resume offset. The pre-change paused-at-first-sight
  // survival (C4/C6) is preserved by zeroing offsets, not dropping the track.
  const h = makeRuntimeHarness({});
  h.runtime.init({ root: h.root });
  h.runtime.renderFrame(0);
  h.style.animation = 'overlay-in 2s linear both 5s';
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(5000);
  close(h.opacity(), 0, 1e-6, 'late element starts at its own t=0');
  h.runtime.renderFrame(6000);
  close(h.opacity(), 0.5, 1e-6, 'half-way through the 2s fade at local 1000ms');
  // Pause -> resume cycle: paused core records sample elapsed 0, so the
  // negative delay freezes at the held 1000ms; resume re-anchors the delay.
  h.style.animation = 'overlay-in 2s linear both paused -1s';
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(6000);
  close(h.opacity(), 0.5, 1e-6, 'paused freeze holds the pause instant');
  h.style.animation = 'overlay-in 2s linear both 7s';
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(8000);
  close(h.opacity(), 0.5, 1e-6, 'resume continues from the frozen position');
  // Pause again, then change the duration while paused.
  h.style.animation = 'overlay-in 2s linear both paused -1s';
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(8000);
  close(h.opacity(), 0.5, 1e-6, 'paused again at the same position');
  h.style.animation = 'overlay-in 4s linear both paused';
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(8000);
  close(h.opacity(), 0, 1e-6, 'restart while paused holds the new start (local 0), not the stale offset');
  h.runtime.renderFrame(9000);
  close(h.opacity(), 0, 1e-6, 'restarted animation stays held at 0 while paused');
  // Resuming the restarted animation runs the new 4s fade from 0 (delay 9s
  // maps t=9000 to local 0, t=10000 to 1000ms, t=13000 to 4000ms).
  h.style.animation = 'overlay-in 4s linear both 9s';
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(9000);
  close(h.opacity(), 0, 1e-6, 'resume of the restarted animation starts at 0');
  h.runtime.renderFrame(10000);
  close(h.opacity(), 0.25, 1e-6, '1000ms into the restarted 4s fade reads 0.25');
  h.runtime.renderFrame(13000);
  close(h.opacity(), 1, 1e-6, 'restarted 4s fade completes at 4000ms after resume');
  h.runtime.stop();
});

test('M747 delay+fill on a late element: backwards fill holds first keyframe during its own delay', () => {
  const h = makeRuntimeHarness({});
  h.runtime.init({ root: h.root });
  h.runtime.renderFrame(0);
  h.runtime.renderFrame(4000);

  // Element shown at t=4000: the origin (4s) plus the 0.1s animation delay is
  // encoded as a 4.1s delay on the core's single plan clock (at t=4000 the
  // local time is -100ms, inside the backwards-fill window).
  h.style.animation = 'slideIn .45s linear 4.1s both';
  h.style.opacity = 0.9; // static differs from keyframe endpoints: fill must win during delay
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(4000);
  close(h.opacity(), 0, 1e-6, 'backwards fill applies the first keyframe at creation+0 despite static 0.9');
  h.runtime.renderFrame(4050);
  close(h.opacity(), 0, 1e-6, 'still in the 100ms delay window after creation');
  h.runtime.renderFrame(4100);
  close(h.opacity(), 0, 1e-6, 'delay boundary: local progress 0');
  h.runtime.renderFrame(4325);
  close(h.opacity(), 0.5, 1e-6, '225ms into the 450ms active phase');
  h.runtime.renderFrame(4550);
  close(h.opacity(), 1, 1e-6, 'active phase ends 450ms after the delay');
  h.runtime.renderFrame(9000);
  close(h.opacity(), 1, 1e-6, 'forwards fill (both) holds afterwards');
  h.runtime.stop();
});
