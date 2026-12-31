import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { VISIBILITY } from '../../src/air-contracts/style-contract.mjs';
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

function close(actual, expected, eps = 1e-6, msg) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= eps,
    msg || `expected ${actual} ~= ${expected}`,
  );
}

const VP = { width: 400, height: 300 };
const CORE_WASM_PATH = new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url);
let cachedCore = null;
let cachedAnimAdapter = null;
function realAdapter() {
  if (cachedAnimAdapter === null) {
    if (cachedCore === null) cachedCore = loadCoreWasm({ wasmBytes: readFileSync(CORE_WASM_PATH), abi: 3 });
    cachedAnimAdapter = createAnimKernelAdapter({ core: cachedCore });
  }
  return cachedAnimAdapter;
}
function resolverSampling(resolver, res) {
  return {
    styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
    styleRecordV2SideTables: res.sideTablesV2,
    keyframesOf: (name) => resolver.getKeyframes(name),
    animKernel: realAdapter(),
  };
}
function makeResolver(rules, frames) {
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  if (frames !== undefined && frames !== null) {
    const entries = frames instanceof Map ? [...frames.entries()] : Object.entries(frames);
    resolver.setKeyframes(entries.map(([name, list]) => ({ name, frames: list })));
  }
  return resolver;
}

function makeRect(x, y, w, h) {
  return { x, y, width: w, height: h };
}

function makeEl(id, children = []) {
  return { nodeId: id, tagName: 'DIV', childNodes: children };
}

const pair = (from, to) => [
  { offset: 0, declarations: from },
  { offset: 1, declarations: to },
];

// ---------------------------------------------------------------------------
// F4: animated border-radius (uniform 4-tuple; % and elliptical fail closed)
// ---------------------------------------------------------------------------

test('M684 border-radius: lengths interpolate to a uniform 4-tuple; static synthesis fills missing endpoints', () => {
  const mid = sampleAnimatedStyle({
    style: { animation: 'a 1s linear' },
    keyframesOf: { a: pair({ 'border-radius': '0px' }, { 'border-radius': '20px' }) },
    timeMs: 500,
  });
  assert.deepEqual(mid.radius, [10, 10, 10, 10]);

  // Missing 0%: synthesizes from static radius/top corner (10), mixing toward 30.
  const synth = sampleAnimatedStyle({
    style: { animation: 'a 1s linear', radius: [10, 4, 6, 8] },
    keyframesOf: { a: [{ offset: 1, declarations: { 'border-radius': '30px' } }] },
    timeMs: 500,
  });
  assert.deepEqual(synth.radius, [20, 20, 20, 20], 'missing endpoint synthesizes from static top radius, uniform model');

  // Multi-token shorthand: representative top token drives the uniform tuple.
  const multi = sampleAnimatedStyle({
    style: { animation: 'a 1s linear' },
    keyframesOf: { a: pair({ 'border-radius': '0px 99px' }, { 'border-radius': '20px 99px' }) },
    timeMs: 500,
  });
  assert.deepEqual(multi.radius, [10, 10, 10, 10]);
});

test('M684 border-radius: percentage and elliptical values fail closed to absent/static', () => {
  const pct = sampleAnimatedStyle({
    style: { animation: 'a 1s linear', radius: [3, 3, 3, 3] },
    keyframesOf: { a: pair({ 'border-radius': '0%' }, { 'border-radius': '20%' }) },
    timeMs: 500,
  });
  assert.equal(pct, null, 'percentage radii have no sampler box base and must not resolve against viewport/fontSize');

  const slash = sampleAnimatedStyle({
    style: { animation: 'a 1s linear' },
    keyframesOf: { a: pair({ 'border-radius': '0px' }, { 'border-radius': '10px / 20px' }) },
    timeMs: 500,
  });
  // Elliptical endpoint is dropped from the stop list; the remaining stop mixes to static (0).
  assert.deepEqual(slash.radius, [0, 0, 0, 0]);
});

test('M684 border-radius end-to-end: plan items carry the animated radius; no-clock plans stay byte-identical', () => {
  const node = makeEl(2);
  const root = makeEl(1, [node]);
  node.className = 'anim';
  root.className = 'root';
  node.parentNode = root;
  const resolver = makeResolver([
    { selector: '.root', declarations: { 'background-color': 'rgb(255, 255, 255)' } },
    {
      selector: '.anim',
      declarations: {
        'background-color': 'rgb(255, 0, 0)',
        'border-radius': '2px',
        animation: 'a 1s linear',
      },
    },
  ], { a: pair({ 'border-radius': '0px' }, { 'border-radius': '20px' }) });
  const res = resolver.resolveTree(root, { viewport: VP });
  const opts = {
    root,
    styleOf: (n) => (n === node
      ? { bgColor: [1, 0, 0, 1], radius: [2, 2, 2, 2], animation: 'a 1s linear' }
      : { bgColor: [1, 1, 1, 1] }),
    layoutOf: () => makeRect(0, 0, 50, 50),
    ...resolverSampling(resolver, res),
  };
  const plan = buildRenderPlan({ ...opts, animationTimeMs: 500 });
  assert.deepEqual(plan.items.find((i) => i.nodeId === 2).radius, [10, 10, 10, 10]);

  const legacy = buildRenderPlan(opts);
  assert.deepEqual(legacy.items.find((i) => i.nodeId === 2).radius, [2, 2, 2, 2], 'no clock keeps static radius');
});

// ---------------------------------------------------------------------------
// F5: animated visibility (CSS rule: visible throughout a visible-ended segment)
// ---------------------------------------------------------------------------

test('M684 visibility: any visible endpoint keeps the whole segment visible; exact ends are authored', () => {
  const kf = { a: pair({ visibility: 'visible' }, { visibility: 'hidden' }) };
  assert.equal(sampleAnimatedStyle({ style: { animation: 'a 1s linear infinite' }, keyframesOf: kf, timeMs: 250 }).visibility, VISIBILITY.VISIBLE);
  assert.equal(sampleAnimatedStyle({ style: { animation: 'a 1s linear infinite' }, keyframesOf: kf, timeMs: 750 }).visibility, VISIBILITY.VISIBLE, 'not a 0.5 discrete flip: visible endpoint wins until the segment end');
  assert.equal(sampleAnimatedStyle({ style: { animation: 'a 1s linear infinite' }, keyframesOf: kf, timeMs: 1000 }).visibility, VISIBILITY.VISIBLE, 'iteration rollover restarts at the visible start');

  const kfRev = { a: pair({ visibility: 'hidden' }, { visibility: 'visible' }) };
  assert.equal(sampleAnimatedStyle({ style: { animation: 'a 1s linear infinite' }, keyframesOf: kfRev, timeMs: 250 }).visibility, VISIBILITY.VISIBLE, 'hidden->visible segment is visible from the start');

  // Neither endpoint visible: discrete flip at eased 0.5.
  const kfNone = { a: pair({ visibility: 'hidden' }, { visibility: 'collapse' }) };
  assert.equal(sampleAnimatedStyle({ style: { animation: 'a 1s linear' }, keyframesOf: kfNone, timeMs: 250 }).visibility, VISIBILITY.HIDDEN);
  assert.equal(sampleAnimatedStyle({ style: { animation: 'a 1s linear' }, keyframesOf: kfNone, timeMs: 750 }).visibility, VISIBILITY.COLLAPSE);

  // Forwards fill lands on the authored end state (hidden), unlike the active segment.
  const filled = sampleAnimatedStyle({
    style: { animation: 'a 1s linear forwards' },
    keyframesOf: kf,
    timeMs: 2000,
  });
  assert.equal(filled.visibility, VISIBILITY.HIDDEN);

  // M684 r1: at eased 0 (exact segment start) the visible-throughout rule yields the
  // authored first-stop value; strictly inside the segment the visible endpoint wins.
  const hvInfinite = { a: pair({ visibility: 'hidden' }, { visibility: 'visible' }) };
  assert.equal(sampleAnimatedStyle({ style: { animation: 'a 1s linear infinite' }, keyframesOf: hvInfinite, timeMs: 0 }).visibility, VISIBILITY.HIDDEN, 'hidden->visible at t=0 is the authored hidden, not visible-throughout');
  const threeStop = [
    { offset: 0, declarations: { visibility: 'hidden' } },
    { offset: 0.5, declarations: { visibility: 'visible' } },
    { offset: 1, declarations: { visibility: 'hidden' } },
  ];
  assert.equal(sampleAnimatedStyle({ style: { animation: 'a 1s linear infinite' }, keyframesOf: { a: threeStop }, timeMs: 0 }).visibility, VISIBILITY.HIDDEN, 'three-stop at t=0 stays authored hidden');
  assert.equal(sampleAnimatedStyle({ style: { animation: 'a 1s linear infinite' }, keyframesOf: { a: threeStop }, timeMs: 250 }).visibility, VISIBILITY.VISIBLE, 'three-stop inside the segment is visible');
  assert.equal(sampleAnimatedStyle({ style: { animation: 'a 1s linear 2s backwards' }, keyframesOf: hvInfinite, timeMs: 1000 }).visibility, VISIBILITY.HIDDEN, 'backwards fill before delay is the authored hidden');
  assert.equal(sampleAnimatedStyle({ style: { animation: 'a 1s linear 2s backwards' }, keyframesOf: hvInfinite, timeMs: 2250 }).visibility, VISIBILITY.VISIBLE, 'active phase after delay is visible');

  // Invalid visibility values fail the property (other properties still sample).
  const bogus = sampleAnimatedStyle({
    style: { animation: 'a 1s linear' },
    keyframesOf: { a: pair({ visibility: 'visible', opacity: '0' }, { visibility: 'bogus', opacity: '1' }) },
    timeMs: 500,
  });
  close(bogus.opacity, 0.5);
  assert.equal(bogus.visibility, undefined, 'unparseable visibility endpoint must not invent a value');
});

test('M684 visibility end-to-end: forwards-hidden culls the subtree; mid-segment stays painted', () => {
  const grandchild = makeEl(3);
  const child = makeEl(2, [grandchild]);
  const root = makeEl(1, [child]);
  root.className = 'root';
  child.className = 'anim';
  grandchild.className = 'gc';
  child.parentNode = root;
  grandchild.parentNode = child;
  const resolver = makeResolver([
    { selector: '.root', declarations: { 'background-color': 'rgb(255, 255, 255)' } },
    {
      selector: '.anim',
      declarations: { 'background-color': 'rgb(255, 0, 0)', animation: 'a 1s linear forwards' },
    },
    { selector: '.gc', declarations: { 'background-color': 'rgb(255, 255, 255)' } },
  ], { a: pair({ visibility: 'visible' }, { visibility: 'hidden' }) });
  const res = resolver.resolveTree(root, { viewport: VP });
  const sampling = resolverSampling(resolver, res);
  const build = (t) => buildRenderPlan({
    root,
    styleOf: (n) => (n === child
      ? { bgColor: [1, 0, 0, 1], animation: 'a 1s linear forwards' }
      : { bgColor: [1, 1, 1, 1] }),
    layoutOf: () => makeRect(0, 0, 50, 50),
    ...sampling,
    styleRecordV2Of: (n, pseudo) => (n === grandchild ? null : resolver.getStyleRecordV2(n, pseudo)),
    animationTimeMs: t,
  });
  const midIds = build(750).items.map((i) => i.nodeId);
  assert.ok(midIds.includes(2) && midIds.includes(3), 'visible-ended segment paints child and descendants');
  const endIds = build(1500).items.map((i) => i.nodeId);
  assert.deepEqual(endIds, [1], 'forwards-filled hidden culls the animated subtree');
});

// ---------------------------------------------------------------------------
// F12: percentage lengths inside box-shadow are invalid per CSS
// ---------------------------------------------------------------------------

test('M684 box-shadow: percentage lengths reject the value instead of resolving against an unrelated base', () => {
  const out = sampleAnimatedStyle({
    style: { animation: 'a 1s linear' },
    keyframesOf: {
      a: pair(
        { 'box-shadow': '0px 0px 0px red' },
        { 'box-shadow': '10% 0px 0px blue' },
      ),
    },
    timeMs: 500,
  });
  assert.deepEqual(out.shadowRef, [], 'malformed (percentage) endpoint discretely selects the empty endpoint at/after eased 0.5');

  const early = sampleAnimatedStyle({
    style: { animation: 'a 1s linear' },
    keyframesOf: {
      a: pair(
        { 'box-shadow': '0px 0px 0px red' },
        { 'box-shadow': '10% 0px 0px blue' },
      ),
    },
    timeMs: 250,
  });
  assert.equal(early.shadowRef.length, 1, 'before the discrete midpoint the valid endpoint still paints');
  close(early.shadowRef[0].color[0], 1);

  // M684 r1: percentages inside color functions are legal colors and must still
  // interpolate — only percentage LENGTH positions are invalid. A blanket '%'
  // guard would discard these and flip discretely at eased 0.5 instead.
  const rgbPct = sampleAnimatedStyle({
    style: { animation: 'a 1s linear' },
    keyframesOf: {
      a: pair(
        { 'box-shadow': '0px 0px 0px rgb(100%,0%,0%)' },
        { 'box-shadow': '0px 0px 0px blue' },
      ),
    },
    timeMs: 250,
  });
  assert.equal(rgbPct.shadowRef.length, 1, 'percentage color must not reject the shadow value');
  close(rgbPct.shadowRef[0].color[0], 0.75, 1e-6, 'rgb(100%,0%,0%) -> blue at t=250 premultiplies to 0.75 red');
  close(rgbPct.shadowRef[0].color[2], 0.25, 1e-6, 'blue channel at t=250');

  const rgbAlpha = sampleAnimatedStyle({
    style: { animation: 'a 1s linear' },
    keyframesOf: {
      a: pair(
        { 'box-shadow': '0px 0px 0px rgb(255 0 0 / 50%)' },
        { 'box-shadow': '0px 0px 0px blue' },
      ),
    },
    timeMs: 250,
  });
  assert.equal(rgbAlpha.shadowRef.length, 1, 'percentage alpha inside rgb() must not reject the shadow value');
  close(rgbAlpha.shadowRef[0].color[3], 0.625, 1e-6, 'alpha 0.5 -> 1 at t=250');
  close(rgbAlpha.shadowRef[0].color[0], 0.6, 1e-6, 'premultiplied red at t=250');

  // Percentage inside calc() in a length position is still a percentage length.
  const calcPct = sampleAnimatedStyle({
    style: { animation: 'a 1s linear' },
    keyframesOf: {
      a: pair(
        { 'box-shadow': '0px 0px 0px red' },
        { 'box-shadow': 'calc(10% + 2px) 0px 0px blue' },
      ),
    },
    timeMs: 500,
  });
  assert.deepEqual(calcPct.shadowRef, [], 'calc() percentage length endpoint rejects like a bare % length');
});

// ---------------------------------------------------------------------------
// F1: zero-duration infinite animations still drive frames (clean-frame edge)
// ---------------------------------------------------------------------------

test('M684 clean-frame: zero-duration infinite animation re-renders on explicit frames instead of sticking clean', () => {
  const root = makeEl(1, [makeEl(2)]);
  const child = root.childNodes[0];
  root.className = 'root';
  child.className = 'child';
  child.parentNode = root;
  const boxes = new Map([[root, makeRect(0, 0, 100, 80)], [child, makeRect(10, 10, 40, 20)]]);
  const frames = { z: pair({ opacity: '0' }, { opacity: '0.7' }) };
  const previousAdapter = getAnimKernelAdapter();
  setAnimKernelAdapter(realAdapter());
  try {
    let drawn = null;
    const resolver = makeResolver([
      { selector: '.root', declarations: { 'background-color': 'rgb(255, 255, 255)' } },
      {
        selector: '.child',
        declarations: {
          'background-color': 'rgb(255, 0, 0)',
          opacity: '1',
          animation: 'z 0s linear infinite forwards',
        },
      },
    ], frames);
    const runtime = createAirRuntime({
      renderPlanMode: 'js',
      styleResolver: resolver,
      layoutEngine: { layoutTree: () => ({ layoutOf: (n) => boxes.get(n) || null }) },
      keyframesOf: (name) => resolver.getKeyframes(name),
      renderer: {
        drawPlan(plan) {
          drawn = plan;
          return { drawCalls: 1, textureUploads: 0 };
        },
      },
    });
    runtime.init({ root });
    runtime.renderFrame(0);
    const opacityOf = () => drawn.items.find((i) => i.nodeId === 2 && i.role === 'background').opacity;
    close(opacityOf(), 0.7, 1e-6, 'zero-duration forwards fill applies at t=0');
    const layoutCount = runtime.getDiagnostics().layoutCount;
    const res = runtime.renderFrame(100);
    assert.equal(res.rendered, true, 'zero-duration infinite must not stick at clean');
    assert.equal(res.renderOnly, true);
    close(opacityOf(), 0.7, 1e-6);
    assert.equal(runtime.renderFrame(200).rendered, true);
    assert.equal(runtime.getDiagnostics().layoutCount, layoutCount, 'animation ticks stay render-only');
    runtime.stop();

    // Contrast: the same record finite (no infinite) settles to clean after its fill frame.
    let drawn2 = null;
    const finiteResolver = makeResolver([
      { selector: '.root', declarations: { 'background-color': 'rgb(255, 255, 255)' } },
      {
        selector: '.child',
        declarations: {
          'background-color': 'rgb(255, 0, 0)',
          opacity: '1',
          animation: 'z 0s linear forwards',
        },
      },
    ], frames);
    const rt2 = createAirRuntime({
      renderPlanMode: 'js',
      styleResolver: finiteResolver,
      layoutEngine: { layoutTree: () => ({ layoutOf: (n) => boxes.get(n) || null }) },
      keyframesOf: (name) => finiteResolver.getKeyframes(name),
      renderer: {
        drawPlan(plan) {
          drawn2 = plan;
          return { drawCalls: 1, textureUploads: 0 };
        },
      },
    });
    rt2.init({ root });
    rt2.renderFrame(0);
    assert.equal(rt2.renderFrame(100).reason, 'clean', 'finite zero-duration animation does not self-drive forever');
    rt2.stop();
  } finally {
    setAnimKernelAdapter(previousAdapter);
  }
});

// ---------------------------------------------------------------------------
// Backward compatibility: new keys are additive-only (mutation teeth)
// ---------------------------------------------------------------------------

test('M684 backward compat: radius/visibility keys appear only when animated; static plans byte-identical', () => {
  const opacityOnly = sampleAnimatedStyle({
    style: { animation: 'a 1s linear' },
    keyframesOf: { a: pair({ opacity: '0' }, { opacity: '1' }) },
    timeMs: 500,
  });
  assert.deepEqual(Object.keys(opacityOnly), ['opacity'], 'opacity-only animation gains no radius/visibility keys');

  const node = makeEl(2);
  const root = makeEl(1, [node]);
  const opts = {
    root,
    styleOf: (n) => (n === node
      ? { bgColor: [1, 0, 0, 1], radius: [4, 4, 4, 4], animation: 'a 1s linear' }
      : { bgColor: [1, 1, 1, 1] }),
    layoutOf: () => makeRect(0, 0, 50, 50),
  };
  const legacy = buildRenderPlan(opts);
  const kfOnly = buildRenderPlan({ ...opts, keyframesOf: { a: pair({ 'border-radius': '9px', visibility: 'hidden' }, { 'border-radius': '10px', visibility: 'visible' }) } });
  assert.deepEqual(kfOnly, legacy, 'keyframes without a clock keep plans byte-identical');
});
