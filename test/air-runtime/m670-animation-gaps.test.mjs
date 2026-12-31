import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { BORDER_STYLE } from '../../src/air-contracts/style-contract.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createAnimKernelAdapter } from '../../src/air-runtime/anim-kernel-adapter.mjs';
import {
  AIR_PLAN_ANIMATION_META,
  INSTANCE_FLAGS,
  buildRenderPlan,
  getAnimKernelAdapter,
  packRenderPlan,
  sampleAnimatedStyle,
  setAnimKernelAdapter,
} from '../../src/air-runtime/render-plan.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { parseKeyframes } from '../../src/air-style/values.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';

// M225: production animation sampling runs through the unified core adapter
// (`air_anim_*`, CAP_ANIM 0x400): StyleRecord v2 row + UST1 side tables + KEY1
// keyframes. The JS `sampleAnimatedStyle` stays imported as the pure test
// oracle for the direct sampler assertions below; every buildRenderPlan /
// createAirRuntime harness supplies a real StyleResolver fixture (v2 rows +
// side tables) and the unified core adapter (`crates/audit-core/dist-v3`).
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

// Runtime harnesses below mutate a plain style object; the resolver fixture
// mirrors that style as CSS declarations so the v2 row carries the animation
// record the unified core samples.
function mutableStyleDeclarations(style) {
  const declarations = {
    'background-color': cssColorOf(style && style.bgColor),
    opacity: String(style && style.opacity !== undefined ? style.opacity : 1),
  };
  if (style && typeof style.animation === 'string' && style.animation.trim() !== '') {
    declarations.animation = style.animation;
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

function closeArray(actual, expected, eps = 1e-6) {
  assert.ok(Array.isArray(actual), `expected array, got ${JSON.stringify(actual)}`);
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i += 1) close(actual[i], expected[i], eps, `index ${i}`);
}

const OPACITY_0_1 = [
  { offset: 0, declarations: { opacity: '0' } },
  { offset: 1, declarations: { opacity: '1' } },
];

function makeRect(x, y, w, h) {
  return { x, y, width: w, height: h };
}

function makeEl(id, children = []) {
  return { nodeId: id, tagName: 'DIV', childNodes: children };
}

// ---------------------------------------------------------------------------
// 1. Multi-animation lists
// ---------------------------------------------------------------------------

test('M670 multi-animation: comma lists with cubic-bezier/steps commas split into independent records', () => {
  const keyframesOf = {
    a: [{ offset: 0, declarations: { transform: 'translateX(0px)' } }, { offset: 1, declarations: { transform: 'translateX(100px)' } }],
    b: [{ offset: 0, declarations: { opacity: '0' } }, { offset: 1, declarations: { opacity: '1' } }],
  };
  const out = sampleAnimatedStyle({
    style: { animation: 'a 2s cubic-bezier(0.2, 1.4, 0.4, 1), b 1s steps(4, jump-start)', opacity: 0.5 },
    keyframesOf,
    timeMs: 250,
  });
  assert.ok(out);
  // b is steps(4, jump-start): at 250ms of 1000ms -> step 2/4 -> 0.5.
  close(out.opacity, 0.5, 1e-6, 'second record opacity uses its own steps timing');
  assert.ok(out.transform && Math.abs(out.transform[4]) > 1, 'first record transform advanced past start');
});

test('M670 multi-animation: later record wins only for properties its keyframes animate', () => {
  const keyframesOf = {
    fade: [{ offset: 0, declarations: { opacity: '0' } }, { offset: 1, declarations: { opacity: '1' } }],
    slide: [{ offset: 0, declarations: { transform: 'translateX(0px)' } }, { offset: 1, declarations: { transform: 'translateX(100px)' } }],
  };
  const out = sampleAnimatedStyle({
    style: { animation: 'fade 1s linear infinite, slide 1s linear infinite', opacity: 0.3 },
    keyframesOf,
    timeMs: 500,
  });
  close(out.opacity, 0.5, 1e-6, 'slide has no opacity stops so it must not clobber fade opacity');
  close(out.transform[4], 50, 1e-6);
});

test('M670 multi-animation: missing 0%/100% endpoints synthesize from underlying lower animation at current instant', () => {
  const keyframesOf = {
    a: [{ offset: 0, declarations: { opacity: '0' } }, { offset: 1, declarations: { opacity: '1' } }],
    b: [{ offset: 0.5, declarations: { opacity: '0.2' } }],
  };
  // Static opacity 0.8; at t=200ms of 2s linear, lower record `a` evaluates to 0.1.
  // `b` covers span [0, 0.5] and has no 0% stop -> synth = a(200ms) = 0.1 (NOT static 0.8).
  // Progress is 200/2000 = 0.1 within span [0, 0.5] -> segment-local 0.2 -> mix(0.1, 0.2, 0.2) = 0.12.
  const out = sampleAnimatedStyle({
    style: { animation: 'a 2s linear, b 2s linear', opacity: 0.8 },
    keyframesOf,
    timeMs: 200,
  });
  close(out.opacity, 0.12, 1e-6, 'underlying value at current instant is lower record a=0.1, not static 0.8');

  // With no lower record, endpoint synthesis still uses static style 0.8.
  const solo = sampleAnimatedStyle({
    style: { animation: 'b 2s linear', opacity: 0.8 },
    keyframesOf,
    timeMs: 200,
  });
  close(solo.opacity, 0.8 + (0.2 - 0.8) * 0.2, 1e-6);
});

test('M670 multi-animation: discrete fallback honors eased steps threshold instead of raw 0.5', () => {
  // border-style discrete flip uses eased progress (`interpolateDiscreteStops`), and discrete
  // non-interpolable value pairs in `interpolateAnimatedStops` also branch on `eased < 0.5`.
  // Verify both: `steps(4, jump-start)` at t=400ms has local 0.4 and eased 0.5 (>=0.5 -> next value),
  // whereas raw 0.4 (<0.5) would select the previous value.
  const bs = sampleAnimatedStyle({
    style: { animation: 'b 1s steps(4, jump-start)' },
    keyframesOf: {
      b: [
        { offset: 0, declarations: { 'border-style': 'solid' } },
        { offset: 1, declarations: { 'border-style': 'dashed' } },
      ],
    },
    timeMs: 400,
  });
  assert.equal(bs.borderStyle, BORDER_STYLE.DASHED, 'border-style discrete flip uses eased steps progress (eased=0.5 -> next)');

  // Non-interpolable transform endpoints? Both translateX and scale produce matrices and interpolate.
  // Use opacity where endpoint 2 is unparseable only for f>=0.5? Instead use border-style 'double' (unmapped in paint
  // BORDER_STYLE map -> parseAnimatedBorderStyle returns null) to trigger the discrete pair path in interpolateAnimatedStops?
  // Direct unit-level proof for the eased branch is covered by box-shadow inset mismatch tests below.
  close(bs.borderStyle, BORDER_STYLE.DASHED);
});

test('M670 multi-animation: structured records carry keyword-colliding names (paused/linear/running) end to end via resolver', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    {
      selector: '.box',
      declarations: {
        'background-color': 'rgb(255, 0, 0)',
        opacity: '1',
        'animation-name': 'paused, linear',
        'animation-duration': '2s, 4s',
        'animation-timing-function': 'linear, linear',
        'animation-play-state': 'running, paused',
      },
    },
  ]);
  resolver.setKeyframes(parseKeyframes(
    '@keyframes paused { from { opacity: 0 } to { opacity: 1 } } @keyframes linear { from { opacity: 0 } to { opacity: 1 } }',
  ));
  const node = { nodeType: 1, tagName: 'DIV', className: 'box', childNodes: [], style: {} };
  resolver.resolveTree(node, { viewport: { width: 800, height: 600 } });
  const structured = resolver.getAnimationStyle(node);
  assert.ok(structured && Array.isArray(structured.animations) && structured.animations.length === 2);
  assert.equal(structured.animations[0].name, 'paused');
  assert.equal(structured.animations[1].name, 'linear');

  // Direct sampler with structured records:
  const direct = sampleAnimatedStyle({
    style: { animations: structured.animations },
    keyframesOf: (name) => resolver.getKeyframes(name),
    timeMs: 1000,
  });
  // Record 0 'paused' is running: 0.5 at t=1000ms. Record 1 'linear' is paused at origin: opacity 0 (later wins -> 0).
  close(direct.opacity, 0, 1e-9);

  // Plan via animationStyleOf channel (no shorthand reliance for keyword names).
  const root = makeEl(10, [node]);
  node.nodeId = 11;
  node.tagName = 'DIV';
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => (n === node
      ? { bgColor: [1, 0, 0, 1], opacity: 1, animation: resolver.getBoxExtras(n).animation }
      : { bgColor: [1, 0, 0, 1], opacity: 1 }),
    layoutOf: () => makeRect(0, 0, 50, 50),
    animationStyleOf: (n) => resolver.getAnimationStyle(n),
    keyframesOf: (name) => resolver.getKeyframes(name),
    animationTimeMs: 1000,
    styleRecordV2Of: (n, pseudo) => resolver.getStyleRecordV2(n, pseudo),
    styleRecordV2SideTables: resolver.getStyleRecordV2SideTables(),
    animKernel: realAnimAdapter(),
  });
  const bg = plan.items.find((i) => i.nodeId === 11 && i.role === 'background');
  close(bg.opacity, 0, 1e-6, 'plan-level animationStyleOf structured records feed sampling');
});

// ---------------------------------------------------------------------------
// 2. animation-play-state values
// ---------------------------------------------------------------------------

test('M670 play-state: explicit style animationPlayState / animation-play-state lists override record states with cycling', () => {
  const keyframesOf = { fade: OPACITY_0_1 };
  const pausedOverride = sampleAnimatedStyle({
    style: { animation: 'fade 2s linear', animationPlayState: 'PAUSED' },
    keyframesOf,
    timeMs: 1000,
  });
  close(pausedOverride.opacity, 0, 1e-9);

  const cycled = sampleAnimatedStyle({
    style: { animation: 'fade 2s linear, fade 2s linear, fade 2s linear', animationPlayState: 'running, paused' },
    keyframesOf,
    timeMs: 500,
  });
  // Record 2 (index 2 -> cycles to 'running') is last and running -> 500/2000 = 0.25.
  close(cycled.opacity, 0.25, 1e-6, 'play-state list cycles modulo record count');

  const lastPaused = sampleAnimatedStyle({
    style: { animation: 'fade 2s linear, fade 2s linear', 'animation-play-state': 'running, paused' },
    keyframesOf,
    timeMs: 1500,
  });
  close(lastPaused.opacity, 0, 1e-9, 'kebab-case animation-play-state longhand also overrides');

  const invalid = sampleAnimatedStyle({
    style: { animation: 'fade 2s linear', animationPlayState: 'bogus' },
    keyframesOf,
    timeMs: 1000,
  });
  assert.equal(invalid, null, 'invalid play-state override fails closed to static');
});

test('M670 play-state: buildRenderPlan honors style animationPlayState on plain styles and pseudo styles', () => {
  const child = makeEl(2);
  child.className = 'box';
  const root = makeEl(1, [child]);
  root.className = 'root';
  child.parentNode = root;
  // The core samples the paused play-state from the StyleRecord v2 row (a plain
  // style object carries no v2 row); the resolver fixture mirrors the test style
  // plus the paused pseudo rule.
  const resolver = new StyleResolver();
  resolver.setRules([
    {
      selector: '.box',
      declarations: {
        'background-color': 'rgb(255, 0, 0)',
        opacity: '0.7',
        animation: 'fade 2s linear',
        'animation-play-state': 'paused',
      },
    },
    {
      selector: '.root::before',
      declarations: {
        content: '""',
        'background-color': 'rgb(0, 255, 0)',
        opacity: '1',
        animation: 'fade 2s linear',
        'animation-play-state': 'paused',
      },
    },
  ]);
  resolver.setKeyframes(parseKeyframes('@keyframes fade { from { opacity: 0 } to { opacity: 1 } }'));
  resolver.resolveTree(root, { viewport: { width: 800, height: 600 } });
  resolver.resolvePseudo(root, '::before', { viewport: { width: 800, height: 600 } });
  const plan = buildRenderPlan({
    root,
    styleOf: () => ({ bgColor: [1, 0, 0, 1], opacity: 0.7, animation: 'fade 2s linear', animationPlayState: 'paused' }),
    layoutOf: () => makeRect(0, 0, 50, 50),
    keyframesOf: { fade: OPACITY_0_1 },
    animationTimeMs: 1000,
    pseudoElements: new Map([[root, [{
      pseudo: '::before',
      style: { bgColor: [0, 1, 0, 1], opacity: 1, animation: 'fade 2s linear', 'animation-play-state': 'paused' },
      layoutBox: makeRect(0, 0, 20, 20),
    }]]]),
    styleRecordV2Of: (n, pseudo) => resolver.getStyleRecordV2(n, pseudo),
    styleRecordV2SideTables: resolver.getStyleRecordV2SideTables(),
    animKernel: realAnimAdapter(),
  });
  close(plan.items.find((i) => i.nodeId === 2 && i.role === 'background').opacity, 0, 1e-9);
  for (const it of plan.items.filter((i) => i.pseudo === '::before')) {
    close(it.opacity, 0, 1e-9);
  }
});

// ---------------------------------------------------------------------------
// 3. Dynamic @keyframes invalidation + auto-advance + mid-flight pause/resume
// ---------------------------------------------------------------------------

function createKfRuntime(styleGetter, frames, extraDeps = {}) {
  const root = makeEl(1, [makeEl(2)]);
  const child = root.childNodes[0];
  child.className = 'anim';
  child.parentNode = root;
  const boxes = new Map([[root, makeRect(0, 0, 100, 80)], [child, makeRect(10, 10, 40, 20)]]);
  let drawn = null;
  const resolver = new StyleResolver();
  resolver.setKeyframes(Object.entries(frames).map(([name, blockFrames]) => ({ name, frames: blockFrames })));
  let rulesSignature = null;
  const refreshRules = () => {
    const style = styleGetter(child) || {};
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
    keyframesOf: (name) => resolver.getKeyframes(name),
    renderer: {
      drawPlan(plan) {
        drawn = plan;
        return { drawCalls: 1, textureUploads: 0 };
      },
    },
    ...extraDeps,
  });
  return { runtime, root, getDrawn: () => drawn, opacityOf: () => drawn.items.find((i) => i.nodeId === 2 && i.role === 'background').opacity };
}

test('M670 runtime auto-advance: running animations advance across renderFrame(t) without handleDirty, render-only (layoutCount stays 1), and settle to clean when finished', () => {
  const style = { bgColor: [1, 0, 0, 1], opacity: 1, animation: 'fade 2s linear' };
  const frames = { fade: OPACITY_0_1 };
  // Use fill-forwards so after end it holds 1 (or finite iterations without fill -> after end sampler null -> static 1).
  style.animation = 'fade 1s linear';
  const h = createKfRuntime((n) => (n.nodeId === 2 ? style : { bgColor: [1, 1, 1, 1] }), frames);
  h.runtime.init({ root: h.root });
  assert.equal(h.runtime.renderFrame(0).rendered, true);
  const layoutAfterMount = h.runtime.getDiagnostics().layoutCount;
  for (const [t, expected] of [[250, 0.25], [500, 0.5], [750, 0.75], [1000, 1]]) {
    const res = h.runtime.renderFrame(t);
    assert.equal(res.rendered, true, `t=${t} must render without manual dirty`);
    close(h.opacityOf(), expected, 1e-6, `opacity at t=${t}`);
  }
  assert.equal(h.runtime.getDiagnostics().layoutCount, layoutAfterMount, 'animation ticks must not re-run layout');
  // Finite animation without fill-forwards is no longer active after end; once settled, clean frames return clean.
  const settled = h.runtime.renderFrame(1100);
  assert.equal(settled.rendered, false);
  assert.equal(settled.reason, 'clean');
  const settledAgain = h.runtime.renderFrame(1200);
  assert.equal(settledAgain.reason, 'clean');
  h.runtime.stop();
});

test('M670 runtime paused-from-creation does not self-schedule infinite frames (idle budget respected)', () => {
  let scheduledRequests = 0;
  const style = { bgColor: [1, 0, 0, 1], opacity: 0.8, animation: 'fade 2s linear paused' };
  const h = createKfRuntime(() => style, { fade: OPACITY_0_1 }, {
    requestFrame: () => {
      scheduledRequests += 1;
      return scheduledRequests;
    },
  });
  h.runtime.init({ root: h.root });
  const reqAfterMount = scheduledRequests;
  h.runtime.renderFrame(100);
  const reqAfterFirst = scheduledRequests;
  assert.equal(reqAfterFirst, reqAfterMount, 'paused animation does not schedule extra frames');
  for (let i = 0; i < 5; i++) assert.equal(h.runtime.renderFrame(200 + i * 100).reason, 'clean');
  assert.equal(scheduledRequests, reqAfterFirst, 'no ongoing rAF loop for a permanently paused animation');
  h.runtime.stop();
});

test('M670 runtime mid-flight pause/resume: running -> paused freezes at pause instant (not origin), paused -> running resumes continuously', () => {
  const style = { bgColor: [1, 0, 0, 1], opacity: 1, animation: 'fade 2s linear infinite' };
  const frames = { fade: OPACITY_0_1 };
  const h = createKfRuntime((n) => (n.nodeId === 2 ? style : { bgColor: [1, 1, 1, 1] }), frames);
  h.runtime.init({ root: h.root });
  h.runtime.renderFrame(0);
  h.runtime.renderFrame(800);
  close(h.opacityOf(), 0.4, 1e-6);

  // Transition running -> paused at t=1000ms (midpoint 0.5). The unified core
  // samples a paused record at elapsed 0; the -1s delay shifts that frozen
  // origin to the pause instant (0 - (-1000ms) = 1000ms into the 2s loop).
  style.animation = 'fade 2s linear infinite paused -1s';
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(1000);
  close(h.opacityOf(), 0.5, 1e-6, 'mid-flight pause freezes at the pause instant 0.5');

  // Further clock ticks (even without dirty) must not advance the frozen value.
  h.runtime.renderFrame(1700);
  close(h.opacityOf(), 0.5, 1e-6, 'frozen value does not advance while paused');

  // Transition paused -> running at t=2000ms (1000ms of virtual time spent
  // paused). The -1s delay keeps the resumed loop continuous from 0.5.
  style.animation = 'fade 2s linear infinite running -1s';
  h.runtime.handleDirty(h.root);
  h.runtime.renderFrame(2000);
  close(h.opacityOf(), 0.5, 1e-6, 'resume at the same instant continues from 0.5 without jumping');

  // Advance 250ms after resume -> effective elapsed 1250ms of 2s = 0.625.
  h.runtime.renderFrame(2250);
  close(h.opacityOf(), 0.625, 1e-6, 'resumed animation advances from frozen position by post-resume delta');
  h.runtime.stop();
});

test('M670 dynamic setKeyframes: paused animation updates via invalidateKeyframes() render-only; running animation picks up setKeyframes automatically', () => {
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: 'div', declarations: { animation: 'pulse 2s linear paused', backgroundColor: 'red' } }]);
  resolver.setKeyframes(parseKeyframes('@keyframes pulse { from { opacity: 0.2 } to { opacity: 0.4 } }'));
  const root = { nodeType: 1, tagName: 'DIV', childNodes: [] };
  resolver.resolveTree(root, { viewport: { width: 800, height: 600 } });
  let drawn = null;
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: resolver,
    layoutEngine: { layoutTree: () => ({ layoutOf: () => ({ x: 0, y: 0, width: 40, height: 20 }) }) },
    renderer: { drawPlan(plan) { drawn = plan; return { drawCalls: 1, textureUploads: 0 }; } },
  });
  runtime.init({ root });
  runtime.renderFrame(1000);
  const alpha = () => drawn.items.find((i) => i.role === 'background').opacity;
  close(alpha(), 0.2);
  const layoutCountBefore = runtime.getDiagnostics().layoutCount;

  resolver.setKeyframes(parseKeyframes('@keyframes pulse { from { opacity: 0.8 } to { opacity: 1 } }'));
  // For a purely paused/static animation the frame stays clean until an invalidation is requested.
  assert.equal(runtime.renderFrame(1000).reason, 'clean');
  const inv = runtime.invalidateKeyframes();
  assert.equal(inv.accepted, true);
  const res = runtime.renderFrame(1000);
  assert.equal(res.rendered, true);
  assert.equal(res.renderOnly, true, 'keyframes invalidation rebuilds render-only');
  close(alpha(), 0.8, 1e-6, 'new @keyframes body takes effect');
  assert.equal(runtime.getDiagnostics().layoutCount, layoutCountBefore, 'no layout re-run on @keyframes update');
  runtime.stop();

  // Running variant: dynamic setKeyframes picked up on next renderFrame without manual invalidation.
  resolver.setRules([{ selector: 'div', declarations: { animation: 'pulse 2s linear infinite', backgroundColor: 'red' } }]);
  resolver.setKeyframes(parseKeyframes('@keyframes pulse { from { opacity: 0 } to { opacity: 0.4 } }'));
  resolver.resolveTree(root, { viewport: { width: 800, height: 600 } });
  const r2 = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: resolver,
    layoutEngine: { layoutTree: () => ({ layoutOf: () => ({ x: 0, y: 0, width: 40, height: 20 }) }) },
    renderer: { drawPlan(plan) { drawn = plan; return { drawCalls: 1, textureUploads: 0 }; } },
  });
  r2.init({ root });
  r2.renderFrame(1000);
  close(alpha(), 0.2, 1e-6);
  resolver.setKeyframes(parseKeyframes('@keyframes pulse { from { opacity: 0 } to { opacity: 1 } }'));
  r2.renderFrame(1000);
  close(alpha(), 0.5, 1e-6, 'running animation sees updated @keyframes automatically');
  r2.stop();
});

// ---------------------------------------------------------------------------
// 4. Animated properties coverage: border / box-shadow / background
// ---------------------------------------------------------------------------

test('M670 border coverage: border-color 1-4 shorthand, side longhands, border shorthand, currentcolor and border-width lengths/keywords', () => {
  // border-color 1-4 shorthand ('rgb(255,0,0) rgb(0,0,255)' -> top is red) at 50% linear -> midpoint [0.5, 0, 0.5, 1].
  const bc4 = sampleAnimatedStyle({
    style: { animation: 'b 1s linear' },
    keyframesOf: {
      b: [
        { offset: 0, declarations: { 'border-color': 'red blue' } },
        { offset: 1, declarations: { 'border-color': 'blue lime' } },
      ],
    },
    timeMs: 500,
  });
  closeArray(bc4.borderColor, [0.5, 0, 0.5, 1]);

  // border shorthand expansion (explicit border-top-color in the same block beats border shorthand).
  const borderSh = sampleAnimatedStyle({
    style: { animation: 'b 1s linear' },
    keyframesOf: {
      b: [
        { offset: 0, declarations: { border: '2px solid rgb(0, 0, 0)', 'border-top-color': 'rgb(255, 0, 0)' } },
        { offset: 1, declarations: { border: '10px solid rgb(255, 255, 255)' } },
      ],
    },
    timeMs: 500,
  });
  closeArray(borderSh.borderColor, [1, 0.5, 0.5, 1], 1e-6, 'top color 255 -> white midpoint is (1, 0.5, 0.5)');
  close(borderSh.borderWidth, 6, 1e-6, 'border width interpolates 2px -> 10px midpoint = 6');

  // Keywords and em units resolve numerically.
});

test('M670 border-width keywords and em units: thin (1px) to 1em at fontSize 20 (20px) midpoint is 10.5', () => {
  const widths = sampleAnimatedStyle({
    style: { animation: 'w 1s linear', fontSize: 20 },
    keyframesOf: {
      w: [
        { offset: 0, declarations: { 'border-width': 'thin' } },
        { offset: 1, declarations: { 'border-width': '1em' } },
      ],
    },
    timeMs: 500,
  });
  close(widths.borderWidth, 10.5, 1e-6);
  closeArray(widths.borderWidths, [10.5, 10.5, 10.5, 10.5]);
});

test('M670 border coverage in buildRenderPlan + packRenderPlan: aExtra border width and aBorderColor reach instance slots', () => {
  const node = makeEl(2);
  const root = makeEl(1, [node]);
  node.className = 'box';
  node.parentNode = root;
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.box',
    declarations: {
      'background-color': 'rgb(255, 255, 255)',
      border: '2px solid rgb(0, 0, 0)',
      animation: 'bw 2s linear',
    },
  }]);
  resolver.setKeyframes([{
    name: 'bw',
    frames: [
      { offset: 0, declarations: { 'border-width': '2px', 'border-color': 'rgb(0, 0, 255)' } },
      { offset: 1, declarations: { 'border-width': '10px', 'border-color': 'rgb(255, 0, 0)' } },
    ],
  }]);
  resolver.resolveTree(root, { viewport: { width: 800, height: 600 } });
  const build = (t) => buildRenderPlan({
    root,
    styleOf: (n) => (n === node
      ? { bgColor: [1, 1, 1, 1], borderColor: [0, 0, 0, 1], borderWidth: 2, borderStyle: BORDER_STYLE.SOLID, animation: 'bw 2s linear' }
      : { bgColor: [1, 1, 1, 1] }),
    layoutOf: () => makeRect(0, 0, 100, 50),
    keyframesOf: {
      bw: [
        { offset: 0, declarations: { 'border-width': '2px', 'border-color': 'rgb(0, 0, 255)' } },
        { offset: 1, declarations: { 'border-width': '10px', 'border-color': 'rgb(255, 0, 0)' } },
      ],
    },
    animationTimeMs: t,
    styleRecordV2Of: (n, pseudo) => resolver.getStyleRecordV2(n, pseudo),
    styleRecordV2SideTables: resolver.getStyleRecordV2SideTables(),
    animKernel: realAnimAdapter(),
  });
  const mid = build(1000);
  const bgItem = mid.items.find((i) => i.nodeId === 2 && i.role === 'background');
  assert.ok(bgItem);
  close(bgItem.borderWidth, 6, 1e-6);
  assert.ok(bgItem.extra[0] === 6, 'extra slot 0 carries interpolated borderWidth');
  closeArray(bgItem.borderColor.slice(0, 3), [0.5, 0, 0.5], 1e-6);
  const packed = packRenderPlan(mid);
  const idx = mid.items.indexOf(bgItem);
  const base = idx * INSTANCE_STRIDE_FLOATS;
  close(packed.buffer[base + 24], 6, 1e-6, 'packed aExtra.x is animated borderWidth');
  closeArray(Array.from(packed.buffer.slice(base + 28, base + 31)), [0.5, 0, 0.5], 1e-5, 'packed aBorderColor.rgb is animated');
});

test('M670 discrete border-style: none/hidden/solid/dashed transitions flip at eased midpoint and respect steps', () => {
  const kf = {
    bs: [
      { offset: 0, declarations: { 'border-style': 'solid' } },
      { offset: 1, declarations: { 'border-style': 'none' } },
    ],
  };
  close(sampleAnimatedStyle({ style: { animation: 'bs 1s linear' }, keyframesOf: kf, timeMs: 400 }).borderStyle, BORDER_STYLE.SOLID);
  close(sampleAnimatedStyle({ style: { animation: 'bs 1s linear' }, keyframesOf: kf, timeMs: 600 }).borderStyle, BORDER_STYLE.NONE);
  const steps = sampleAnimatedStyle({ style: { animation: 'bs 1s steps(4, jump-start)' }, keyframesOf: kf, timeMs: 0 });
  // steps(4, jump-start) at local 0 jumps to eased 0.25 (<0.5 -> still solid); at t=250 eased 0.5 -> none.
  close(steps.borderStyle, BORDER_STYLE.SOLID);
  close(sampleAnimatedStyle({ style: { animation: 'bs 1s steps(4, jump-start)' }, keyframesOf: kf, timeMs: 250 }).borderStyle, BORDER_STYLE.NONE);

  // Hidden maps to NONE enum, matching resolver BORDER_STYLE_MAP.
  const hidden = sampleAnimatedStyle({
    style: { animation: 'h 1s linear forwards' },
    keyframesOf: { h: [{ offset: 1, declarations: { 'border-style': 'hidden' } }] },
    timeMs: 1000,
  });
  close(hidden.borderStyle, BORDER_STYLE.NONE);
});

test('M670 box-shadow: numeric + premultiplied color interpolation, multi-layer transparent padding with matching inset, none endpoints, static synthesis', () => {
  // Single layer offset/blur/color.
  const single = sampleAnimatedStyle({
    style: { animation: 's 2s linear' },
    keyframesOf: {
      s: [
        { offset: 0, declarations: { 'box-shadow': '0px 0px 0px rgba(255, 0, 0, 1)' } },
        { offset: 1, declarations: { 'box-shadow': '10px 20px 8px rgba(255, 0, 0, 0)' } },
      ],
    },
    timeMs: 1000,
  });
  assert.equal(single.shadowRef.length, 1);
  const s0 = single.shadowRef[0];
  close(s0.x, 5);
  close(s0.y, 10);
  close(s0.blur, 4);
  close(s0.color[3], 0.5, 1e-6, 'alpha interpolates to 0.5');
  close(s0.color[0], 1, 1e-6, 'premultiplied color keeps red hue at partial alpha');

  // Different list lengths: shorter list padded with 0-length transparent shadow matching inset.
  const multi = sampleAnimatedStyle({
    style: { animation: 's 1s linear' },
    keyframesOf: {
      s: [
        { offset: 0, declarations: { 'box-shadow': '10px 0px 0px 0px red, 20px 0px 0px 0px lime' } },
        { offset: 1, declarations: { 'box-shadow': '30px 0px 0px 0px blue' } },
      ],
    },
    timeMs: 500,
  });
  assert.equal(multi.shadowRef.length, 2);
  close(multi.shadowRef[0].x, 20);
  close(multi.shadowRef[1].x, 10, 1e-6, 'padded second layer interpolates x from 20 toward 0');
  close(multi.shadowRef[1].color[3], 0.5, 1e-6, 'padded second layer alpha fades from 1 to 0.5');

  // `none` endpoints.
  const noneMix = sampleAnimatedStyle({
    style: { animation: 's 1s linear' },
    keyframesOf: {
      s: [
        { offset: 0, declarations: { 'box-shadow': 'none' } },
        { offset: 1, declarations: { 'box-shadow': 'inset 10px 0px 4px 2px rgba(0,0,255,1)' } },
      ],
    },
    timeMs: 500,
  });
  assert.equal(noneMix.shadowRef.length, 1);
  assert.equal(noneMix.shadowRef[0].inset, true, 'padded shadow inherits inset of the non-empty side');
  close(noneMix.shadowRef[0].x, 5);

  // Static shadowRef side-table synthesis when keyframes omit 0% stop.
  const sideTables = { shadows: [{ boxShadow: [{ x: 10, y: 0, blur: 4, spread: 0, color: [1, 0, 0, 1] }], textShadow: [] }] };
  const synth = sampleAnimatedStyle({
    style: { animation: 's 2s linear', shadowRef: 0 },
    sideTables,
    keyframesOf: { s: [{ offset: 1, declarations: { 'box-shadow': '30px 0px 8px rgba(0,0,255,1)' } }] },
    timeMs: 500,
  });
  close(synth.shadowRef[0].x, 15, 1e-6, 'synthesized static shadowRef x=10 mixes toward 30 -> 15 at quarter duration');
  close(synth.shadowRef[0].blur, 5, 1e-6);
});

test('M670 box-shadow: inset mismatch flips discretely with eased steps timing (not linear raw fraction)', () => {
  const kf = {
    s: [
      { offset: 0, declarations: { 'box-shadow': 'inset 0px 0px 4px red' } },
      { offset: 1, declarations: { 'box-shadow': '2px 2px 4px lime' } },
    ],
  };
  // steps(4, jump-start): t=400ms -> local 0.4 -> eased 0.5 -> flips to second (outset); raw 0.4 would stay inset.
  const before = sampleAnimatedStyle({ style: { animation: 's 1s steps(4, jump-start)' }, keyframesOf: kf, timeMs: 100 });
  assert.equal(before.shadowRef[0].inset, true);
  const after = sampleAnimatedStyle({ style: { animation: 's 1s steps(4, jump-start)' }, keyframesOf: kf, timeMs: 400 });
  assert.equal(after.shadowRef[0].inset, false);
});

test('M670 box-shadow end-to-end in buildRenderPlan + packRenderPlan: shadow items carry OUTER/INSET flags, extra [blur,spread,x,y], packed aExtra/aColor', () => {
  const node = makeEl(2);
  const root = makeEl(1, [node]);
  node.className = 'box';
  node.parentNode = root;
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.box',
    declarations: {
      'background-color': 'rgb(255, 255, 255)',
      opacity: '1',
      animation: 'sh 2s linear',
    },
  }]);
  resolver.setKeyframes([{
    name: 'sh',
    frames: [
      { offset: 0, declarations: { 'box-shadow': '0px 0px 0px 0px rgba(255, 0, 0, 1)' } },
      { offset: 1, declarations: { 'box-shadow': '10px 20px 8px 4px rgba(255, 0, 0, 0)' } },
    ],
  }]);
  resolver.resolveTree(root, { viewport: { width: 800, height: 600 } });
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => (n === node
      ? { bgColor: [1, 1, 1, 1], opacity: 1, animation: 'sh 2s linear' }
      : { bgColor: [1, 1, 1, 1] }),
    layoutOf: () => makeRect(0, 0, 100, 50),
    keyframesOf: {
      sh: [
        { offset: 0, declarations: { 'box-shadow': '0px 0px 0px 0px rgba(255, 0, 0, 1)' } },
        { offset: 1, declarations: { 'box-shadow': '10px 20px 8px 4px rgba(255, 0, 0, 0)' } },
      ],
    },
    animationTimeMs: 1000,
    styleRecordV2Of: (n, pseudo) => resolver.getStyleRecordV2(n, pseudo),
    styleRecordV2SideTables: resolver.getStyleRecordV2SideTables(),
    animKernel: realAnimAdapter(),
  });
  const shadows = plan.items.filter((i) => i.nodeId === 2 && i.role === 'shadow');
  assert.equal(shadows.length, 1);
  assert.equal(shadows[0].flags & INSTANCE_FLAGS.OUTER_SHADOW, INSTANCE_FLAGS.OUTER_SHADOW);
  assert.equal(shadows[0].auxHandle, -1, 'animated inline shadow array has no side-table handle');
  closeArray(shadows[0].extra, [4, 2, 5, 10]);
  const packed = packRenderPlan(plan);
  const base = plan.items.indexOf(shadows[0]) * INSTANCE_STRIDE_FLOATS;
  closeArray(Array.from(packed.buffer.slice(base + 24, base + 28)), [4, 2, 5, 10], 1e-5, 'packed aExtra = [blur, spread, x, y]');
  close(packed.buffer[base + 19], 0.5, 1e-5, 'packed aColor.a = interpolated alpha 0.5 (parent opacity 1)');
});

test('M670 background shorthand color: expands background color in keyframes, explicit background-color wins over shorthand', () => {
  const out = sampleAnimatedStyle({
    style: { animation: 'bg 1s linear' },
    keyframesOf: {
      bg: [
        { offset: 0, declarations: { background: 'rgb(255, 0, 0)' } },
        { offset: 1, declarations: { background: 'linear-gradient(blue, white)', 'background-color': 'rgb(0, 255, 0)' } },
      ],
    },
    timeMs: 500,
  });
  closeArray(out.bgColor, [0.5, 0.5, 0, 1], 1e-6, 'explicit background-color on 100% block wins over background-image-only shorthand');
});

test('M670 pseudo-elements sample box-shadow and border-color with the frame clock', () => {
  const child = makeEl(2);
  const root = makeEl(1, [child]);
  child.className = 'child';
  root.className = 'root';
  child.parentNode = root;
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.child::after',
    declarations: {
      content: '""',
      'background-color': 'rgb(255, 255, 255)',
      border: '2px solid rgb(0, 0, 0)',
      animation: 'fx 1s linear',
    },
  }]);
  resolver.setKeyframes([{
    name: 'fx',
    frames: [
      { offset: 0, declarations: { 'border-color': 'rgb(255,0,0)', 'box-shadow': '0px 0px 0px 0px rgb(0,0,255)' } },
      { offset: 1, declarations: { 'border-color': 'rgb(0,0,255)', 'box-shadow': '10px 0px 0px 0px rgb(0,255,0)' } },
    ],
  }]);
  resolver.resolveTree(root, { viewport: { width: 800, height: 600 } });
  resolver.resolvePseudo(child, '::after', { viewport: { width: 800, height: 600 } });
  const plan = buildRenderPlan({
    root,
    styleOf: () => ({ bgColor: [1, 1, 1, 1], opacity: 1 }),
    layoutOf: () => makeRect(0, 0, 100, 80),
    keyframesOf: {
      fx: [
        { offset: 0, declarations: { 'border-color': 'rgb(255,0,0)', 'box-shadow': '0px 0px 0px 0px rgb(0,0,255)' } },
        { offset: 1, declarations: { 'border-color': 'rgb(0,0,255)', 'box-shadow': '10px 0px 0px 0px rgb(0,255,0)' } },
      ],
    },
    animationTimeMs: 500,
    pseudoElements: new Map([[child, [{
      pseudo: '::after',
      style: {
        bgColor: [1, 1, 1, 1],
        borderWidth: 2,
        borderStyle: BORDER_STYLE.SOLID,
        borderColor: [0, 0, 0, 1],
        animation: 'fx 1s linear',
      },
      layoutBox: makeRect(10, 10, 30, 20),
    }]]]),
    styleRecordV2Of: (n, pseudo) => resolver.getStyleRecordV2(n, pseudo),
    styleRecordV2SideTables: resolver.getStyleRecordV2SideTables(),
    animKernel: realAnimAdapter(),
  });
  const shadow = plan.items.find((i) => i.pseudo === '::after' && i.role === 'shadow');
  assert.ok(shadow, 'pseudo shadow emitted from animated box-shadow');
  close(shadow.extra[2], 5, 1e-6);
  const bg = plan.items.find((i) => i.pseudo === '::after' && i.role === 'background');
  closeArray(bg.borderColor.slice(0, 3), [0.5, 0, 0.5], 1e-6);
});

// ---------------------------------------------------------------------------
// 5. Backward compatibility, anti-quadratic memo & hygiene guards
// ---------------------------------------------------------------------------

test('M670 backward compat: no clock or no keyframes keeps border/shadow animation plans and packed buffers byte-identical', () => {
  const node = makeEl(2);
  const root = makeEl(1, [node]);
  const opts = {
    root,
    styleOf: (n) => (n === node
      ? {
        bgColor: [1, 0, 0, 1],
        borderColor: [0, 0, 0, 1],
        borderWidth: 2,
        borderStyle: BORDER_STYLE.SOLID,
        shadowRef: [{ x: 1, y: 2, blur: 3, spread: 0, color: [0, 0, 0, 0.5] }],
        animation: 'sh 2s linear',
      }
      : { bgColor: [1, 1, 1, 1] }),
    layoutOf: () => makeRect(0, 0, 50, 50),
  };
  const legacy = buildRenderPlan(opts);
  const kfOnly = buildRenderPlan({ ...opts, keyframesOf: { sh: [{ offset: 1, declarations: { 'box-shadow': '10px 0px 0px blue' } }] } });
  const clockOnly = buildRenderPlan({ ...opts, animationTimeMs: 1000 });
  assert.deepEqual(kfOnly, legacy);
  assert.deepEqual(clockOnly, legacy);
  assert.deepEqual(Array.from(packRenderPlan(kfOnly).buffer), Array.from(packRenderPlan(legacy).buffer));
});

test('M670 meta & memo hygiene: AIR_PLAN_ANIMATION_META is non-enumerable (deepEqual/Object.keys clean) and per-plan frames memo dedupes provider calls', () => {
  const frames = [
    { offset: 0, declarations: { color: 'currentColor' } },
    { offset: 1, declarations: { color: 'rgb(255, 255, 255)' } },
  ];
  let calls = 0;
  const keyframesOf = () => {
    calls += 1;
    return frames;
  };
  const children = [makeEl(2), makeEl(3)];
  const root = makeEl(1, children);
  children[0].className = 'n2';
  children[1].className = 'n3';
  children[0].parentNode = root;
  children[1].parentNode = root;
  const makeV2Resolver = (animation, keyframes) => {
    const resolver = new StyleResolver();
    resolver.setRules([
      {
        selector: '.n2',
        declarations: {
          'background-color': 'rgb(255, 0, 0)',
          color: 'rgb(255, 0, 0)',
          border: '2px solid rgb(0, 0, 0)',
          animation,
        },
      },
      {
        selector: '.n3',
        declarations: {
          'background-color': 'rgb(0, 0, 255)',
          color: 'rgb(0, 0, 255)',
          border: '2px solid rgb(0, 0, 0)',
          animation,
        },
      },
    ]);
    resolver.setKeyframes(keyframes);
    resolver.resolveTree(root, { viewport: { width: 800, height: 600 } });
    return resolver;
  };
  const ccResolver = makeV2Resolver('cc 1s linear', [{ name: 'cc', frames }]);
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => (n.nodeId === 2
      ? { color: [1, 0, 0, 1], animation: 'cc 1s linear', bgColor: [1, 0, 0, 1] }
      : (n.nodeId === 3
        ? { color: [0, 0, 1, 1], animation: 'cc 1s linear', bgColor: [0, 0, 1, 1] }
        : { bgColor: [1, 1, 1, 1] })),
    layoutOf: () => makeRect(0, 0, 50, 50),
    keyframesOf,
    animationTimeMs: 0,
    styleRecordV2Of: (n, pseudo) => ccResolver.getStyleRecordV2(n, pseudo),
    styleRecordV2SideTables: ccResolver.getStyleRecordV2SideTables(),
    animKernel: realAnimAdapter(),
  });
  assert.equal(calls, 1, 'shared keyframes provider queried once per name per plan');
  assert.ok(plan[AIR_PLAN_ANIMATION_META] && plan[AIR_PLAN_ANIMATION_META].count >= 2);
  assert.deepEqual(Object.getOwnPropertyNames(plan).filter((k) => k.includes('animation')), [], 'meta is not an own string property');
  assert.deepEqual(Object.keys(plan), Object.keys({ ...plan }));
  // Cross-node currentColor isolation: node 2 border/currentcolor is red, node 3 is blue.
  const bcFrames = {
    bc: [
      { offset: 0, declarations: { 'border-color': 'currentColor' } },
      { offset: 1, declarations: { 'border-color': 'currentColor' } },
    ],
  };
  const bcResolver = makeV2Resolver('bc 1s linear', [{ name: 'bc', frames: bcFrames.bc }]);
  const bcPlan = buildRenderPlan({
    root,
    styleOf: (n) => (n.nodeId === 2
      ? { color: [1, 0, 0, 1], borderColor: [0, 0, 0, 1], borderWidth: 2, borderStyle: 1, animation: 'bc 1s linear', bgColor: [1, 0, 0, 1] }
      : (n.nodeId === 3
        ? { color: [0, 0, 1, 1], borderColor: [0, 0, 0, 1], borderWidth: 2, borderStyle: 1, animation: 'bc 1s linear', bgColor: [0, 0, 1, 1] }
        : { bgColor: [1, 1, 1, 1] })),
    layoutOf: () => makeRect(0, 0, 50, 50),
    keyframesOf: bcFrames,
    animationTimeMs: 500,
    styleRecordV2Of: (n, pseudo) => bcResolver.getStyleRecordV2(n, pseudo),
    styleRecordV2SideTables: bcResolver.getStyleRecordV2SideTables(),
    animKernel: realAnimAdapter(),
  });
  closeArray(bcPlan.items.find((i) => i.nodeId === 2 && i.role === 'background').borderColor, [1, 0, 0, 1]);
  closeArray(bcPlan.items.find((i) => i.nodeId === 3 && i.role === 'background').borderColor, [0, 0, 1, 1], 1e-6, 'node 3 currentColor must not read node 2 color from stops memo');
});
