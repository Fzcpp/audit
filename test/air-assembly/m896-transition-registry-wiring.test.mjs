import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

import { createAir1RuntimeAssembly } from './helpers.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { createTransitionRegistry } from '../air-runtime/oracle/render-plan-oracle.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  decodeDrawInstances,
  decodeNewInstances,
} from './helpers.mjs';
import { installAnimKernelAdapterForTest } from './real-core-test-helper.mjs';

const WASM = readFontShaperWasm();

// M225/M318: transition and @keyframes sampling route through the unified
// core (`air_anim_*`); the assembly-owned registry and buildRenderPlan both
// resolve the module-level adapter (no JS fallback). Bind the committed
// dist-v3 core for these assembly tests like air-web-boot / wx-air-boot do.
let releaseAnimKernelAdapter = null;
before(() => {
  releaseAnimKernelAdapter = installAnimKernelAdapterForTest();
});
after(() => {
  if (typeof releaseAnimKernelAdapter === 'function') releaseAnimKernelAdapter();
});

// The registry compares normalized paint values keyed by node identity. It
// exposes no before/after shorthand strings, so the only observable
// transition effect an assembly consumer can assert is the painted instance
// color/alpha interpolating between frames instead of snapping.
const DECL = '.a { width: 100px; height: 40px; background: #ff0000; opacity: 1;'
  + ' transition: opacity 1s linear; }';

function close(actual, expected, eps = 1e-6, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, msg || `expected ${actual} ~= ${expected}`);
}

function alphaOf(gl) {
  const instances = decodeDrawInstances(gl);
  assert.equal(instances.length, 1, 'exactly one painted box instance');
  return instances[0].color[3];
}

function buildAssembly(cssTexts, extra = {}) {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div class="a"></div>',
    cssTexts,
    ...extra,
  });
  return { gl, platform, handle };
}

function mutateOpacity(handle, value) {
  const node = handle.doc.querySelector('.a');
  assert.ok(node, 'fixture element exists');
  node.style.opacity = String(value);
  // Deliver the vnode dirty batch to the runtime before the next frame so
  // the style change lands in the same frame the transition starts.
  const flushed = handle.flushDirty();
  assert.ok(flushed.length > 0, 'style write enqueues a deliverable dirty record');
  return node;
}

// ---------------------------------------------------------------------------
// Default wiring: an assembly-owned registry makes transitions animate
// ---------------------------------------------------------------------------

test('m896 default assembly owns a transition registry exposed on the handle', () => {
  const { handle } = buildAssembly([DECL]);
  try {
    assert.ok(handle.transitionRegistry, 'default handle carries a registry');
    assert.equal(typeof handle.transitionRegistry.advance, 'function');
    assert.equal(handle.transitionRegistry, handle.animation.transitionRegistry);
    assert.equal(handle.animation.transitionOwned, true);
    const stats = handle.getStats();
    assert.equal(stats.transitions.enabled, true);
    assert.equal(stats.transitions.owned, true);
    // Clean animation-provider surface for boot consumers.
    assert.equal(handle.animation.keyframesOf, null);
    assert.equal(handle.animation.animationStyleOf, null);
    assert.equal(handle.animation.transitionStyleOf, null);
    assert.equal(handle.animation.animationStartMs, null);
    assert.equal(handle.animation.transitionStartMs, null);
    assert.equal(handle.animation.animationAutoPlay, null);
    assert.equal(stats.animation.keyframesProvider, 'resolver');
    assert.equal(stats.animation.transitionStyleProvider, null);
  } finally {
    handle.dispose();
  }
});

test('m896 declared opacity transition interpolates instead of snapping', () => {
  const { gl, handle } = buildAssembly([DECL]);
  try {
    handle.renderFrame(0);
    close(alphaOf(gl), 1, 1e-6, 'baseline paints the computed opacity verbatim');

    const node = mutateOpacity(handle, 0);
    let cursor = gl.state.draws.length;
    const started = handle.renderFrame(100);
    assert.equal(started.rendered, true);
    let instances = decodeNewInstances(gl, cursor);
    assert.equal(instances.length, 1);
    close(instances[0].color[3], 1, 1e-9, 'change instant paints the before-change value');

    cursor = gl.state.draws.length;
    const mid = handle.renderFrame(600);
    assert.equal(mid.rendered, true, 'running track keeps frames advancing');
    instances = decodeNewInstances(gl, cursor);
    assert.equal(instances.length, 1);
    close(instances[0].color[3], 0.5, 1e-9, 'halfway through the 1s linear track');

    cursor = gl.state.draws.length;
    const end = handle.renderFrame(1100);
    assert.equal(end.rendered, true);
    instances = decodeNewInstances(gl, cursor);
    assert.equal(instances.length, 1);
    close(instances[0].color[3], 0, 1e-9, 'settled track paints the new computed value');

    const inspected = handle.transitionRegistry.inspect(node);
    assert.ok(inspected, 'registry tracked the element');
    assert.equal(inspected.tracks.length, 0, 'settled tracks are dropped');
    assert.equal(handle.transitionRegistry.size > 0, true);
    assert.equal(handle.getStats().transitions.size > 0, true);
  } finally {
    handle.dispose();
  }
});

// ---------------------------------------------------------------------------
// Explicit / disabled wiring
// ---------------------------------------------------------------------------

test('m896 explicit caller registry wins and is never cleared on dispose', () => {
  const caller = createTransitionRegistry();
  const { gl, handle } = buildAssembly([DECL], { transitionRegistry: caller });
  try {
    assert.equal(handle.transitionRegistry, caller, 'caller registry wins by identity');
    assert.equal(handle.animation.transitionRegistry, caller);
    assert.equal(handle.animation.transitionOwned, false);
    const stats = handle.getStats();
    assert.equal(stats.transitions.enabled, true);
    assert.equal(stats.transitions.owned, false);

    handle.renderFrame(0);
    mutateOpacity(handle, 0);
    handle.renderFrame(100);
    assert.ok(caller.inspect(handle.doc.querySelector('.a')), 'explicit registry received the visit');
  } finally {
    handle.dispose();
  }
  assert.equal(caller.size > 0, true, 'caller-owned registry survives assembly dispose');
});

test('m896 transitionRegistry:false disables sampling (snap preserved)', () => {
  const { gl, handle } = buildAssembly([DECL], { transitionRegistry: false });
  try {
    assert.equal(handle.transitionRegistry, null);
    assert.equal(handle.animation.transitionRegistry, null);
    assert.equal(handle.animation.transitionOwned, false);
    assert.equal(handle.getStats().transitions.enabled, false);
    assert.equal(handle.getStats().transitions.size, 0);

    handle.renderFrame(0);
    close(alphaOf(gl), 1, 1e-6);
    mutateOpacity(handle, 0);
    const cursor = gl.state.draws.length;
    handle.renderFrame(100);
    const instances = decodeNewInstances(gl, cursor);
    assert.equal(instances.length, 1);
    close(instances[0].color[3], 0, 1e-9, 'disabled sampling paints the new value immediately');
  } finally {
    handle.dispose();
  }
});

test('m896 transitions:false is an alias for disabling sampling', () => {
  const { handle } = buildAssembly([DECL], { transitions: false });
  try {
    assert.equal(handle.transitionRegistry, null);
    assert.equal(handle.getStats().transitions.enabled, false);
  } finally {
    handle.dispose();
  }
});

test('m896 invalid transitionRegistry option fails closed', () => {
  assert.throws(
    () => buildAssembly([DECL], { transitionRegistry: {} }),
    (err) => err && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
  );
  assert.throws(
    () => buildAssembly([DECL], { transitionRegistry: 'registry' }),
    (err) => err && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
  );
});

// ---------------------------------------------------------------------------
// Provider forwarding + clocks
// ---------------------------------------------------------------------------

test('m896 animation provider surface forwards options verbatim', () => {
  const keyframesOf = () => null;
  const getKeyframes = () => null;
  const animationStyleOf = () => null;
  const getAnimationStyle = () => null;
  const transitionStyleOf = () => null;
  const getTransitionStyle = () => null;
  const { handle } = buildAssembly([DECL], {
    keyframesOf,
    getKeyframes,
    animationStyleOf,
    getAnimationStyle,
    transitionStyleOf,
    getTransitionStyle,
    animationStartMs: 250,
    animationAutoPlay: false,
  });
  try {
    assert.equal(handle.animation.keyframesOf, keyframesOf);
    assert.equal(handle.animation.getKeyframes, getKeyframes);
    assert.equal(handle.animation.animationStyleOf, animationStyleOf);
    assert.equal(handle.animation.getAnimationStyle, getAnimationStyle);
    assert.equal(handle.animation.transitionStyleOf, transitionStyleOf);
    assert.equal(handle.animation.getTransitionStyle, getTransitionStyle);
    assert.equal(handle.animation.animationStartMs, 250);
    // No explicit transition origin: the animation origin applies.
    assert.equal(handle.animation.transitionStartMs, 250);
    assert.equal(handle.animation.animationAutoPlay, false);
    const stats = handle.getStats();
    assert.equal(stats.animation.keyframesProvider, 'explicit');
    assert.equal(stats.animation.animationStyleProvider, 'explicit');
    assert.equal(stats.animation.transitionStyleProvider, 'explicit');
    assert.equal(stats.animation.animationStartMs, 250);
    assert.equal(stats.animation.transitionStartMs, 250);
    assert.equal(stats.animation.animationAutoPlay, false);
  } finally {
    handle.dispose();
  }
});

test('m896 explicit transitionStartMs pins the transition clock origin', () => {
  const { gl, handle } = buildAssembly([DECL], { transitionStartMs: 1000 });
  try {
    assert.equal(handle.animation.transitionStartMs, 1000);
    assert.equal(handle.getStats().transitions.transitionStartMs, 1000);
    handle.renderFrame(1000);
    close(alphaOf(gl), 1, 1e-6);
    mutateOpacity(handle, 0);
    let cursor = gl.state.draws.length;
    handle.renderFrame(1100);
    let instances = decodeNewInstances(gl, cursor);
    close(instances[0].color[3], 1, 1e-9, 'track starts at the change instant on the pinned clock');
    cursor = gl.state.draws.length;
    handle.renderFrame(1600);
    instances = decodeNewInstances(gl, cursor);
    close(instances[0].color[3], 0.5, 1e-9, 'elapsed is measured from the pinned origin');
  } finally {
    handle.dispose();
  }
});

test('m896 structured transitionStyleOf provider drives the track', () => {
  // The CSS declaration carries no transition shorthand; the provider record
  // supplies the after-change spec instead (runtime plan channel).
  const css = '.a { width: 100px; height: 40px; background: #ff0000; opacity: 1; }';
  const records = [{ property: 'opacity', duration: 1, delay: 0, timingFunction: 'linear' }];
  const transitionStyleOf = () => ({ transitions: records });
  const { gl, handle } = buildAssembly([css], { transitionStyleOf });
  try {
    assert.equal(handle.animation.transitionStyleOf, transitionStyleOf);
    handle.renderFrame(0);
    close(alphaOf(gl), 1, 1e-6);
    mutateOpacity(handle, 0);
    handle.renderFrame(100);
    const cursor = gl.state.draws.length;
    const mid = handle.renderFrame(600);
    assert.equal(mid.rendered, true);
    const instances = decodeNewInstances(gl, cursor);
    assert.equal(instances.length, 1);
    close(instances[0].color[3], 0.5, 1e-9, 'structured record starts the opacity track');
  } finally {
    handle.dispose();
  }
});

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

test('m896 assembly-owned registry is cleared on dispose', () => {
  const { handle } = buildAssembly([DECL]);
  handle.renderFrame(0);
  const registry = handle.transitionRegistry;
  assert.equal(registry.size > 0, true, 'baseline entries recorded');
  handle.dispose();
  assert.equal(registry.size, 0, 'owned registry cleared with the assembly');
});

test('m896 keyframes animation still samples with the transition registry wired', () => {
  const fadeCss = '@keyframes fade { from { opacity: 0 } to { opacity: 1 } }'
    + ' .a { width: 100px; height: 40px; background: #ff0000; opacity: 1; animation: fade 2s linear; }';
  const { gl, handle } = buildAssembly([fadeCss]);
  try {
    assert.ok(handle.transitionRegistry, 'transition registry present alongside keyframes');
    handle.renderFrame(1000);
    close(alphaOf(gl), 0.5, 1e-6, 'keyframe sampling is unchanged by the registry wiring');
  } finally {
    handle.dispose();
  }
});
