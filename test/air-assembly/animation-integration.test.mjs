import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';


import { createAir1RuntimeAssembly } from './helpers.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseKeyframes } from '../../src/air-style/values.mjs';
import { sampleAnimatedStyle } from '../air-runtime/oracle/render-plan-oracle.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  decodeDrawInstances,
} from './helpers.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';
import { installAnimKernelAdapterForTest } from './real-core-test-helper.mjs';

const WASM = readFontShaperWasm();
const VP = { width: 800, height: 600 };

// M225/M318: production @keyframes sampling routes through the unified core
// (`air_anim_*`); absent an injected adapter the plan keeps the static style
// (no JS fallback). Bind the committed dist-v3 core for the assembly tests
// exactly like air-web-boot / wx-air-boot do.
let releaseAnimKernelAdapter = null;
before(() => {
  releaseAnimKernelAdapter = installAnimKernelAdapterForTest();
});
after(() => {
  if (typeof releaseAnimKernelAdapter === 'function') releaseAnimKernelAdapter();
});

function close(actual, expected, eps = 1e-6, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, msg || `expected ${actual} ~= ${expected}`);
}

// Minimal inline node/doc fixtures (air-style/helpers.mjs shapes) kept local
// because the air-assembly hygiene gate only allows node:/src/./ imports here.
function fakeEl(tagName, className) {
  return {
    nodeId: 2,
    tagName: String(tagName).toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className,
    attributes: {},
    style: {},
    flags: 0,
  };
}

function fakeDoc(child) {
  const root = {
    nodeId: 1,
    tagName: '#DOCUMENT',
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  child.parentNode = root;
  root.childNodes.push(child);
  return root;
}

function wireResolver(css) {
  const compiled = compileCssTextsToRules([css]);
  const resolver = new StyleResolver();
  resolver.setRules(compiled.rules);
  resolver.setKeyframes(compiled.keyframes);
  return { compiled, resolver };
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
  return { gl, handle };
}

const FADE_CSS = '@keyframes fade { from { opacity: 0 } to { opacity: 1 } }'
  + ' .a { width: 100px; height: 40px; background: #ff0000; opacity: 1; animation: fade 2s linear; }';

test('m656 css-text keyframes flow through the resolver cascade into sampler input', () => {
  const { compiled, resolver } = wireResolver(
    '@keyframes fade { from { opacity: 0 } to { opacity: 1 } } .a { animation: fade 2s linear; }',
  );
  assert.equal(compiled.stats.keyframesCount, 1);
  const node = fakeEl('div', 'a');
  resolver.resolveTree(fakeDoc(node), { viewport: VP });
  const extras = resolver.getBoxExtras(node);
  assert.equal(extras.animation, 'fade 2s linear', 'cascade keeps the shorthand verbatim');
  const sampled = sampleAnimatedStyle({
    style: { opacity: 0.3, animation: extras.animation },
    keyframesOf: (name) => resolver.getKeyframes(name),
    timeMs: 1000,
  });
  assert.ok(sampled, 'resolver-registered frames must feed the sampler');
  close(sampled.opacity, 0.5, 1e-6, '2s linear fade midpoint');
});

test('m656 vendor-prefixed and camelCase keyframe declaration keys normalize to sampler keys', () => {
  const css = '@keyframes mix { from { opacity: 0; background-color: rgb(255, 0, 0); -webkit-transform: translateX(0px) }'
    + ' to { opacity: 1; background-color: rgb(0, 0, 255); -webkit-transform: translateX(10px) } }'
    + ' .a { animation: mix 1s linear; }';
  const { resolver } = wireResolver(css);
  const frames = resolver.getKeyframes('mix');
  assert.deepEqual(Object.keys(frames[0].declarations).sort(), ['background-color', 'opacity', 'transform']);
  const sampled = sampleAnimatedStyle({
    style: { opacity: 1, bgColor: [1, 0, 0, 1], transform: [1, 0, 0, 1, 0, 0], animation: 'mix 1s linear' },
    keyframesOf: (name) => resolver.getKeyframes(name),
    timeMs: 500,
  });
  assert.ok(sampled);
  close(sampled.opacity, 0.5);
  assert.deepEqual(sampled.bgColor, [0.5, 0, 0.5, 1]);
  close(sampled.transform[4], 5, 1e-6, 'vendor-prefixed transform keyframe interpolates');

  // Structured (programmatic) blocks take the same normalization path.
  const structured = new StyleResolver();
  structured.setKeyframes([{
    name: 'cam',
    frames: [
      { offset: 0, declarations: { backgroundColor: 'rgb(255, 0, 0)' } },
      { offset: 1, declarations: { backgroundColor: 'rgb(0, 0, 255)' } },
    ],
  }]);
  assert.deepEqual(Object.keys(structured.getKeyframes('cam')[0].declarations), ['background-color']);
  const camSampled = sampleAnimatedStyle({
    style: { bgColor: [1, 0, 0, 1], animation: 'cam 1s linear' },
    keyframesOf: (name) => structured.getKeyframes(name),
    timeMs: 500,
  });
  assert.ok(camSampled, 'camelCase keyframe property must reach the sampler');
  assert.deepEqual(camSampled.bgColor, [0.5, 0, 0.5, 1]);

  // The CSS-string registration path normalizes identically.
  const fromString = new StyleResolver();
  fromString.setKeyframes('@keyframes s { from { -webkit-transform: translateX(0px) } to { -webkit-transform: translateX(4px) } }');
  assert.deepEqual(Object.keys(fromString.getKeyframes('s')[0].declarations), ['transform']);
  assert.equal(parseKeyframes('@keyframes s { from { -webkit-transform: translateX(0px) } }')[0].frames[0].declarations.transform, 'translateX(0px)');
});

test('m656 all-caps keyframe property names animate through the sampler', () => {
  const css = '@keyframes caps { from { OPACITY: 0; Background-Color: rgb(255, 0, 0) }'
    + ' to { OPACITY: 1; Background-Color: rgb(0, 0, 255) } } .a { animation: caps 2s linear; }';
  const { resolver } = wireResolver(css);
  const frames = resolver.getKeyframes('caps');
  assert.deepEqual(Object.keys(frames[0].declarations).sort(), ['background-color', 'opacity']);
  assert.equal(frames[0].declarations.opacity, '0');
  const sampled = sampleAnimatedStyle({
    style: { opacity: 1, bgColor: [1, 0, 0, 1], animation: 'caps 2s linear' },
    keyframesOf: (name) => resolver.getKeyframes(name),
    timeMs: 1000,
  });
  assert.ok(sampled, 'OPACITY keyframe must reach the sampler as opacity');
  close(sampled.opacity, 0.5, 1e-6, '2s linear OPACITY midpoint');
  assert.deepEqual(sampled.bgColor, [0.5, 0, 0.5, 1]);

  // Structured registration takes the same path.
  const structured = new StyleResolver();
  structured.setKeyframes([{
    name: 'caps2',
    frames: [
      { offset: 0, declarations: { OPACITY: '0' } },
      { offset: 1, declarations: { OPACITY: '1' } },
    ],
  }]);
  assert.deepEqual(Object.keys(structured.getKeyframes('caps2')[0].declarations), ['opacity']);
  const caps2 = sampleAnimatedStyle({
    style: { opacity: 1, animation: 'caps2 1s linear' },
    keyframesOf: (name) => structured.getKeyframes(name),
    timeMs: 500,
  });
  assert.ok(caps2, 'structured OPACITY keyframe must reach the sampler');
  close(caps2.opacity, 0.5);

  // The CSS-string parse path normalizes identically.
  assert.equal(
    parseKeyframes('@keyframes c { from { OPACITY: 0 } }')[0].frames[0].declarations.opacity,
    '0',
  );
});

test('m656 assembly samples CSS keyframes against the frame timestamp end to end', () => {
  const { gl, handle } = buildAssembly([FADE_CSS]);
  try {
    assert.equal(handle.getStats().css.keyframesCount, 0, 'precompiled APR1 carries no static @keyframes; the resolver/provider supplies them');
    handle.renderFrame(1000);
    close(alphaOf(gl), 0.5, 1e-6, 'painted alpha at the 2s fade midpoint');
  } finally {
    handle.dispose();
  }
});

test('m656 assembly forwards animationStartMs as the sampling origin', () => {
  const { gl, handle } = buildAssembly([FADE_CSS], { animationStartMs: 1000 });
  try {
    handle.renderFrame(1500);
    close(alphaOf(gl), 0.25, 1e-6, 'elapsed 500ms from the pinned origin, not 1500ms');
  } finally {
    handle.dispose();
  }
});

test('m656 assembly forwards an explicit keyframesOf provider over the CSS registry', () => {
  const inverted = new Map([['fade', [
    { offset: 0, declarations: { opacity: '1' } },
    { offset: 1, declarations: { opacity: '0' } },
  ]]]);
  const { gl, handle } = buildAssembly([FADE_CSS], { keyframesOf: inverted });
  try {
    // t=1500 separates the inverted provider (0.25) from the CSS-text fade (0.75).
    handle.renderFrame(1500);
    close(alphaOf(gl), 0.25, 1e-6, 'provider frames win over the CSS-text fade');
  } finally {
    handle.dispose();
  }
});

test('m656 unknown animation name falls through to the static style end to end', () => {
  const css = '.a { width: 100px; height: 40px; background: #ff0000; opacity: 0.8; animation: missing 2s linear; }';
  const { gl, handle } = buildAssembly([css]);
  try {
    handle.renderFrame(1000);
    close(alphaOf(gl), 0.8, 1e-6, 'no registered frames keeps the static opacity');
  } finally {
    handle.dispose();
  }
});
