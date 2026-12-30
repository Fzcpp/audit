// M1417 regression: the real air-assembly path always supplies box-extras /
// background-layer / pseudo-background / pseudo-extras providers and publishes
// pseudo-element descriptors, so the M1400 clean render-only plan cache rejected
// every idle frame (planBuilds 1,2,3,4 with planReuses 0). A versioned provider
// bundle (`deps.getRenderPlanProviderVersion`) now lets clean render-only frames
// reuse the cached plan while assembly's resolver epoch token is unchanged, and
// any style/rule/pseudo/DOM mutation moves the token and rebuilds. Callers that
// pass unversioned providers, invalid tokens, or an SVG resource resolver keep the
// M1400 conservative rebuild path. Pure Node; no Chrome, no browser tooling.
import '../air-layout/wasm-default.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { RENDER_KIND } from '../../src/air-contracts/index.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import {
  createTransitionRegistryOracle as createTransitionRegistry,
  getAnimKernelAdapter,
  setAnimKernelAdapter,
} from '../../src/air-runtime/render-plan.mjs';
import { createAnimKernelAdapter } from '../../src/air-runtime/anim-kernel-adapter.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';

// M228/M273/M287: the assembly no longer compiles CSS text at runtime and no
// longer falls back to the deleted 0.5em metrics heuristic. Tests bake their
// stylesheets offline into the APR1 rule table and supply a baked FAF1
// FontAsset (0.5em advances) covering the code points in their markup. Loaded
// with dynamic import() so the air-runtime test static import allowlist (node:
// and ../../src/<module>/ specifiers) stays untouched.
const { bakeCssTextsToPrecompiledTable } = await import('../../tools/air-compiler/bake-rules.mjs');
const { encodeFontAsset } = await import('../../src/air-font/font-asset.mjs');

const VIEWPORT = { width: 400, height: 200, dpr: 1 };
const CORE_WASM_BYTES = new Uint8Array(readFileSync(
  new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url),
));
let cachedCore = null;
function loadRealCore() {
  if (cachedCore === null) cachedCore = loadCoreWasm({ wasmBytes: CORE_WASM_BYTES, abi: 3 });
  return cachedCore;
}

const TEST_FONT_ASSET_CACHE = new Map();
function testFontAssetFor(sources) {
  const seen = new Set();
  for (let cp = 0x20; cp <= 0x7e; cp += 1) seen.add(cp);
  const addString = (value) => {
    if (typeof value !== 'string') return;
    for (const ch of value) {
      const cp = ch.codePointAt(0);
      if (!Number.isInteger(cp) || cp < 0x20 || (cp >= 0xd800 && cp <= 0xdfff)) continue;
      seen.add(cp);
    }
  };
  for (const source of sources) {
    if (Array.isArray(source)) {
      for (const item of source) addString(item);
    } else {
      addString(source);
    }
  }
  const codePoints = Array.from(seen).sort((a, b) => a - b);
  const key = codePoints.join(',');
  let bytes = TEST_FONT_ASSET_CACHE.get(key);
  if (!bytes) {
    bytes = encodeFontAsset({
      version: 2,
      unitsPerEm: 1000,
      fontSizePx: 1000,
      ascenderUnits: 800,
      descenderUnits: 200,
      lineGapUnits: 0,
      faceIndex: 0,
      fontHash: 0x05ec1735,
      codePoints,
      advancesUnits: codePoints.map(() => 500),
    });
    TEST_FONT_ASSET_CACHE.set(key, bytes);
  }
  return bytes;
}

// Self-contained minimal WebGL2 mock (the air-runtime source-scan gate restricts
// test imports to node: and ../../src/<module>/ specifiers). Records instanced draws
// so frame draw counts can be asserted without decoding instance attributes.
function createMockGL2() {
  const state = {
    draws: [],
    enabledCaps: new Set(),
    colorMask: [true, true, true, true],
    stencilMask: 0xff,
    stencilFunc: { func: 0x0207, ref: 0, mask: 0xff },
    stencilOp: { sfail: 0x1e00, dpfail: 0x1e00, dppass: 0x1e00 },
  };
  let nextId = 1;
  const makeHandle = (kind) => ({ __mockGlObject: true, kind, id: nextId++ });
  const constants = {
    DEPTH_TEST: 0x0b71,
    CULL_FACE: 0x0b44,
    SCISSOR_TEST: 0x0c11,
    STENCIL_TEST: 0x0b90,
    BLEND: 0x0be2,
    ONE: 1,
    ZERO: 0,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    FUNC_ADD: 0x8006,
    COLOR_BUFFER_BIT: 0x4000,
    DEPTH_BUFFER_BIT: 0x0100,
    BLEND_COLOR: 0x8005,
    COLOR_CLEAR_VALUE: 0x0c22,
    CULL_FACE_MODE: 0x0b45,
    FRONT_FACE: 0x0b46,
    DEPTH_FUNC: 0x0b74,
    DEPTH_WRITEMASK: 0x0b72,
    BACK: 0x0405,
    CCW: 0x0900,
    LESS: 0x0201,
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406,
    UNSIGNED_BYTE: 0x1401,
    TRIANGLES: 0x0004,
    TRIANGLE_STRIP: 0x0005,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    NEAREST: 0x2600,
    LINEAR: 0x2601,
    NEAREST_MIPMAP_NEAREST: 0x2700,
    LINEAR_MIPMAP_NEAREST: 0x2701,
    NEAREST_MIPMAP_LINEAR: 0x2702,
    LINEAR_MIPMAP_LINEAR: 0x2703,
    CLAMP_TO_EDGE: 0x812f,
    REPEAT: 0x2901,
    MIRRORED_REPEAT: 0x8370,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    RGBA32F: 0x8814,
    R8: 0x8229,
    RED: 0x1903,
    SRGB8: 0x8c41,
    SRGB8_ALPHA8: 0x8c43,
    MAX_TEXTURE_SIZE: 0x0d33,
    VERTEX_ARRAY_BINDING: 0x85b5,
    ARRAY_BUFFER_BINDING: 0x8894,
    ACTIVE_TEXTURE: 0x84e0,
    TEXTURE_BINDING_2D: 0x8069,
    CURRENT_PROGRAM: 0x8b8d,
    VIEWPORT: 0x0ba2,
    COLOR_WRITEMASK: 0x0c23,
    BLEND_SRC_RGB: 0x80c9,
    BLEND_DST_RGB: 0x80c8,
    BLEND_SRC_ALPHA: 0x80cb,
    BLEND_DST_ALPHA: 0x80ca,
    BLEND_EQUATION_RGB: 0x8009,
    BLEND_EQUATION_ALPHA: 0x883d,
    SCISSOR_BOX: 0x0c10,
    STENCIL_VALUE_MASK: 0x0b93, STENCIL_REF: 0x0b97, STENCIL_FUNC: 0x0b92,
    STENCIL_FAIL: 0x0b94, STENCIL_PASS_DEPTH_FAIL: 0x0b95, STENCIL_PASS_DEPTH_PASS: 0x0b96,
    STENCIL_WRITEMASK: 0x0b98, EQUAL: 0x0202, ALWAYS: 0x0207, KEEP: 0x1e00, INVERT: 0x150a, REPLACE: 0x1e01,
    UNPACK_ALIGNMENT: 0x0cf5,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    UNPACK_SKIP_PIXELS: 0x9248,
    UNPACK_SKIP_ROWS: 0x924c,
    FRAMEBUFFER: 0x8d40,
    DRAW_FRAMEBUFFER: 0x8ca9,
    READ_FRAMEBUFFER: 0x8ca8,
    FRAMEBUFFER_BINDING: 0x8ca6,
    DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
    READ_FRAMEBUFFER_BINDING: 0x8ca8,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
  };
  const gl = {
    ...constants,
    state,
    drawingBufferWidth: VIEWPORT.width,
    drawingBufferHeight: VIEWPORT.height,
    createVertexArray: () => makeHandle('VertexArray'),
    bindVertexArray: () => {},
    deleteVertexArray: () => {},
    createBuffer: () => makeHandle('Buffer'),
    bindBuffer: () => {},
    deleteBuffer: () => {},
    bufferData: () => {},
    bufferSubData: () => {},
    enableVertexAttribArray: () => {},
    disableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribDivisor: () => {},
    drawArrays: (mode, first, count) => {
      state.draws.push({ type: 'drawArrays', mode, first, count, instances: 1 });
    },
    drawArraysInstanced: (mode, first, count, instanceCount) => {
      state.draws.push({ type: 'drawArraysInstanced', mode, first, count, instances: instanceCount });
    },
    createShader: (type) => makeHandle('Shader', type),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: () => {},
    createProgram: () => makeHandle('Program'),
    attachShader: () => {},
    detachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    deleteProgram: () => {},
    useProgram: () => {},
    getUniformLocation: (program, name) => ({ __mockUniform: true, name }),
    uniform1i: () => {},
    uniform1f: () => {},
    uniform2f: () => {},
    uniform3f: () => {},
    uniform4f: () => {},
    viewport: () => {},
    clearColor: () => {},
    clear: () => {},
    enable: (cap) => state.enabledCaps.add(cap),
    disable: (cap) => state.enabledCaps.delete(cap),
    isEnabled: (cap) => state.enabledCaps.has(cap),
    blendFunc: () => {},
    blendFuncSeparate: () => {},
    blendEquation: () => {},
    blendEquationSeparate: () => {},
    colorMask: (r, g, b, a) => {
      state.colorMask = [Boolean(r), Boolean(g), Boolean(b), Boolean(a)];
    },
    stencilMask: (mask) => {
      state.stencilMask = Number(mask) & 0xff;
    },
    stencilFunc: (func, ref, mask) => {
      state.stencilFunc = { func, ref: Number(ref) & 0xff, mask: Number(mask) & 0xff };
    },
    stencilOp: (sfail, dpfail, dppass) => {
      state.stencilOp = { sfail, dpfail, dppass };
    },
    scissor: () => {},
    activeTexture: () => {},
    bindTexture: () => {},
    createTexture: () => makeHandle('Texture'),
    deleteTexture: () => {},
    texStorage2D: () => {},
    texSubImage2D: () => {},
    texParameteri: () => {},
    pixelStorei: () => {},
    bindFramebuffer: () => {},
    createFramebuffer: () => makeHandle('Framebuffer'),
    deleteFramebuffer: () => {},
    checkFramebufferStatus: () => constants.FRAMEBUFFER_COMPLETE,
    framebufferTexture2D: () => {},
    getError: () => 0,
    getParameter: (pname) => {
      switch (pname) {
        case constants.COLOR_CLEAR_VALUE: return [0, 0, 0, 0];
        case constants.CULL_FACE_MODE: return constants.BACK;
        case constants.FRONT_FACE: return constants.CCW;
        case constants.DEPTH_FUNC: return constants.LESS;
        case constants.DEPTH_WRITEMASK: return true;
        case constants.VIEWPORT: return [0, 0, VIEWPORT.width, VIEWPORT.height];
        case constants.COLOR_WRITEMASK: return state.colorMask.slice();
        case constants.ACTIVE_TEXTURE: return constants.TEXTURE0;
        case constants.MAX_TEXTURE_SIZE: return 4096;
        case constants.UNPACK_ALIGNMENT: return 4;
        case constants.UNPACK_FLIP_Y_WEBGL: return false;
        case constants.UNPACK_PREMULTIPLY_ALPHA_WEBGL: return false;
        case constants.UNPACK_SKIP_PIXELS: return 0;
        case constants.UNPACK_SKIP_ROWS: return 0;
        case constants.STENCIL_WRITEMASK: return state.stencilMask;
        case constants.STENCIL_FUNC: return state.stencilFunc.func;
        case constants.STENCIL_REF: return state.stencilFunc.ref;
        case constants.STENCIL_VALUE_MASK: return state.stencilFunc.mask;
        case constants.STENCIL_FAIL: return state.stencilOp.sfail;
        case constants.STENCIL_PASS_DEPTH_FAIL: return state.stencilOp.dpfail;
        case constants.STENCIL_PASS_DEPTH_PASS: return state.stencilOp.dppass;
        default: return null;
      }
    },
  };
  return gl;
}

function makeFakeGlyph(codePoint, font) {
  const sizePx = Number.isFinite(Number(font && font.sizePx)) && Number(font.sizePx) > 0
    ? Number(font.sizePx)
    : 16;
  const width = Math.ceil(sizePx) + 4;
  const height = Math.ceil(sizePx) + 4;
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 31 + codePoint) & 0xff;
  const family = (font && font.family) || 'font';
  const weight = font && font.weight !== undefined ? Number(font.weight) : 400;
  const style = (font && font.style) || 'normal';
  return {
    key: `${family}|${weight}|${style}|${sizePx}|${codePoint}`,
    codePoint,
    family,
    weight,
    style,
    sizePx,
    width,
    height,
    bearingX: 2,
    baselineY: height - 2,
    padding: 2,
    data,
    advancePx: sizePx * 0.5,
  };
}

function createFakePlatform(options = {}) {
  const state = {
    viewport: { ...(options.viewport || { ...VIEWPORT }) },
    gl: options.gl || createMockGL2(),
    nextFrameId: 1,
    clock: 1000,
    queue: new Map(),
    published: [],
  };
  const platform = {
    getScreenCanvas() {
      return { id: 'air-canvas', width: state.viewport.width, height: state.viewport.height };
    },
    getWebGL2Context() {
      return state.gl;
    },
    getViewport() {
      return { ...state.viewport };
    },
    now() {
      state.clock += 1;
      return state.clock;
    },
    requestFrame(cb) {
      const id = state.nextFrameId;
      state.nextFrameId += 1;
      state.queue.set(id, cb);
      return id;
    },
    cancelFrame(id) {
      state.queue.delete(id);
    },
    loadFont(family) {
      return Promise.resolve({ family });
    },
    rasterizeGlyph(codePoint, font) {
      return makeFakeGlyph(codePoint, font);
    },
    decodeImage(src) {
      return Promise.resolve({ image: { src }, width: 1, height: 1 });
    },
    fetchBytes() {
      return Promise.resolve(new Uint8Array([0]));
    },
    onInput() {
      return () => {};
    },
    onResize() {
      return () => {};
    },
    createDocumentShim(factory) {
      return typeof factory === 'function' ? factory(platform) : {};
    },
    publishDiagnostics(snapshot) {
      state.published.push(snapshot);
      return snapshot;
    },
  };
  return platform;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildAssembly(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.viewport || { ...VIEWPORT },
  });
  const html = options.html === undefined ? '' : options.html;
  const cssTexts = Array.isArray(options.cssTexts) ? options.cssTexts : [];
  const handle = createAir1RuntimeAssembly({
    renderPlanMode: 'js',
    platform,
    html,
    precompiledRules: bakeCssTextsToPrecompiledTable(cssTexts).table,
    fontAsset: testFontAssetFor([html, cssTexts]),
  });
  const plans = [];
  const originalDrawPlan = handle.renderer.drawPlan;
  handle.renderer.drawPlan = function captureDrawPlan(input, packed, ctx) {
    plans.push({ input, packed, ctx });
    return originalDrawPlan.call(handle.renderer, input, packed, ctx);
  };
  return { gl, platform, handle, plans };
}

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // Ignore cleanup errors in tests that already asserted.
  }
}

function primaryBackgroundOf(plan) {
  return (plan.items || []).find((item) => (
    item && item.role === 'background' && Array.isArray(item.color)
  )) || null;
}

function shadowItemsOf(plan) {
  return (plan.items || []).filter((item) => item && item.role === 'shadow');
}

function insetClip(px) {
  const len = () => ({ type: 'length', value: px, unit: 'px' });
  return { type: 'inset', top: len(), right: len(), bottom: len(), left: len(), round: null };
}

function circleClip(radiusPx) {
  return {
    type: 'circle',
    cx: null,
    cy: null,
    r: { type: 'length', value: radiusPx, unit: 'px' },
  };
}

function createProviderRig(options = {}) {
  const node = { nodeType: 1, nodeId: 10, tagName: 'DIV', className: 'box', childNodes: [] };
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [node] };
  node.parentNode = root;
  const styles = new Map([
    [root, { bgColor: [0.04, 0.05, 0.08, 1] }],
    [node, { bgColor: [0.2, 0.2, 0.2, 1] }],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: VIEWPORT.width, height: VIEWPORT.height }],
    [node, { x: 10, y: 10, width: 100, height: 40 }],
  ]);
  const plans = [];
  const log = { resolveTree: 0, layoutTree: 0, drawPlan: 0, boxExtrasCalls: 0 };
  const styleResolver = {
    resolveTree() {
      log.resolveTree += 1;
      return { styles, sideTables: {} };
    },
    resolveDirty() {
      return { styles, sideTables: {} };
    },
    styleOf: (target) => styles.get(target) || null,
  };
  const layoutEngine = {
    layoutTree() {
      log.layoutTree += 1;
      return { nodes: boxes };
    },
  };
  const renderer = {
    drawPlan(input) {
      log.drawPlan += 1;
      plans.push(input);
      return { drawCalls: 1, instanceCount: input.count };
    },
  };
  const deps = {
    renderPlanMode: 'js',
    styleResolver,
    layoutEngine,
    renderer,
    viewport: { ...VIEWPORT },
    now: () => 1000,
  };
  if (options.boxExtrasOf !== undefined) deps.boxExtrasOf = options.boxExtrasOf;
  if (options.backgroundLayersOf !== undefined) deps.backgroundLayersOf = options.backgroundLayersOf;
  if (options.pseudoBackgroundLayersOf !== undefined) deps.pseudoBackgroundLayersOf = options.pseudoBackgroundLayersOf;
  if (options.pseudoBoxExtrasOf !== undefined) deps.pseudoBoxExtrasOf = options.pseudoBoxExtrasOf;
  if (options.pseudoElements !== undefined) deps.pseudoElements = options.pseudoElements;
  if (options.resourceMap !== undefined) deps.resourceMap = options.resourceMap;
  if (options.transitionRegistry !== undefined) deps.transitionRegistry = options.transitionRegistry;
  if (options.getVersion !== undefined) deps.getRenderPlanProviderVersion = options.getVersion;
  const runtime = createAirRuntime(deps);
  runtime.init({ root });
  return { runtime, deps, root, node, styles, boxes, plans, log, render: (timestamp = 16) => runtime.renderFrame(timestamp) };
}

function renderOnly(target, timestamp) {
  target.runtime.markRenderOnlyDirty('renderonly-provider-version-cache');
  if (typeof target.render === 'function') return target.render(timestamp);
  return target.renderFrame(timestamp);
}

function clippedBackgroundOf(plan) {
  return (plan.items || []).find((item) => (
    item && item.role === 'background' && item.clipPath
  )) || null;
}

// Mirrors boot's doc-sync resolver wrapper: injects the live node `_pseudo` Set as the
// resolver's pseudoStates default so pure-assembly hover/active selectors recompute the
// same way the boot path does.
function attachPseudoStateBridge(handle) {
  const resolver = handle.styleResolver;
  const pseudoStatesOf = (node) => (node && node._pseudo instanceof Set ? node._pseudo : null);
  const entries = [
    ['resolveTree', 1],
    ['resolveDirty', 1],
    ['resolveNode', 1],
    ['resolvePseudo', 2],
  ];
  for (const [name, optionsIndex] of entries) {
    const original = resolver[name];
    if (typeof original !== 'function') continue;
    resolver[name] = function wrappedWithPseudoStates(...args) {
      while (args.length <= optionsIndex) args.push(undefined);
      const base = args[optionsIndex] && typeof args[optionsIndex] === 'object' ? args[optionsIndex] : {};
      if (base.pseudoStates === undefined || base.pseudoStates === null) {
        args[optionsIndex] = { ...base, pseudoStates: pseudoStatesOf };
      }
      return original.apply(this, args);
    };
  }
}

// ---------------------------------------------------------------------------
// Real air-assembly integration
// ---------------------------------------------------------------------------

test('real assembly: idle clean render-only ticks reuse the cached plan while draws keep running', async () => {
  const { gl, handle, plans } = buildAssembly({
    html: '<div id="box" class="box">Hi</div><div id="panel" class="panel"></div>',
    cssTexts: [
      '.box { width:120px; height:40px; background-color:#ff0000; '
        + 'background-image: linear-gradient(#ff0000, #0000ff); '
        + 'box-shadow: 0 2px 4px rgba(0,0,0,0.5); clip-path: inset(2px); }',
      '.box::before { content: "X"; display:block; width:12px; height:12px; background-color:#00aa00; }',
      '.panel { width: 50px; height: 50px; background-color: #123456; }',
    ],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const first = handle.renderFrame(16);
    assert.equal(first.rendered, true, first.error || 'first frame failed');
    assert.equal(first.renderOnly, false);
    let stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 1);
    assert.equal(stats.planReuses, 0);
    assert.equal(stats.layoutCount, 1);

    const initialPlan = plans.at(-1).input;
    assert.equal(shadowItemsOf(initialPlan).length, 1, 'box-shadow emitted as a shadow item');
    assert.equal(shadowItemsOf(initialPlan)[0].shadow.blur, 4);
    assert.equal(primaryBackgroundOf(initialPlan).color[0], 1);
    assert.equal(primaryBackgroundOf(initialPlan).clipPath.type, 'inset');
    assert.ok(initialPlan.items.some((item) => item.role === 'gradient'), 'gradient background layer emitted');
    assert.ok(initialPlan.backgroundLayers.length >= 1, 'backgroundLayers mirror populated');
    const backgroundCount = initialPlan.items.filter((item) => item.role === 'background').length;
    assert.ok(backgroundCount >= 2, 'element background + ::before pseudo background');
    assert.ok(initialPlan.items.some((item) => item.kind === RENDER_KIND.GLYPH), 'pseudo content glyphs emitted');

    const resolver = handle.styleResolver;
    const generationBefore = resolver.generation;
    const recomputedBefore = resolver.stats.recomputedCount;
    const cacheSizeBefore = resolver._cache.size;
    const pseudoCacheSizeBefore = resolver._pseudoCache.size;
    const drawCallsAfterFirst = plans.length;
    const glDrawsAfterFirst = gl.state.draws.length;
    let previousItems = initialPlan.items;

    for (let i = 1; i <= 4; i += 1) {
      const drawCallsBefore = plans.length;
      const glDrawsBefore = gl.state.draws.length;
      const request = handle.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
      assert.equal(request.accepted, true);
      const res = handle.renderFrame(16 + i * 16);
      assert.equal(res.rendered, true, res.error || `idle frame ${i} failed`);
      assert.equal(res.renderOnly, true, `idle frame ${i} is render-only`);
      stats = handle.runtime.getStats();
      assert.equal(stats.planBuilds, 1, `idle frame ${i} must not rebuild the plan`);
      assert.equal(stats.planReuses, i, `idle frame ${i} reuses the cached plan`);
      assert.equal(stats.layoutCount, 1, 'layout stays skipped on idle frames');
      assert.equal(plans.length, drawCallsBefore + 1, `idle frame ${i} still draws/presents`);
      assert.ok(gl.state.draws.length > glDrawsBefore, `idle frame ${i} still issues GL draws`);
      const drawInput = plans.at(-1).input;
      assert.notEqual(drawInput.items, previousItems, 'each frame gets a fresh item array');
      previousItems = drawInput.items;
      assert.equal(shadowItemsOf(drawInput).length, 1, 'reused plan keeps the box-shadow item');
      assert.equal(primaryBackgroundOf(drawInput).color[0], 1, 'reused plan keeps the red background');
      assert.equal(drawInput.items.filter((item) => item.role === 'background').length, backgroundCount);
      assert.ok(drawInput.backgroundLayers.length >= 1, 'reused plan keeps background layers');
    }

    assert.equal(plans.length, drawCallsAfterFirst + 4, 'draw count grows once per frame');
    assert.ok(gl.state.draws.length > glDrawsAfterFirst, 'GL draw list grows over idle frames');
    assert.equal(resolver.generation, generationBefore, 'idle reuse never bumps resolver generation');
    assert.equal(resolver.stats.recomputedCount, recomputedBefore, 'idle reuse recomputes zero style entries');
    assert.equal(resolver._cache.size, cacheSizeBefore, 'resolver cache stays stable across idle reuse');
    assert.equal(resolver._pseudoCache.size, pseudoCacheSizeBefore, 'pseudo cache stays stable across idle reuse');
    stats = handle.runtime.getStats();
    assert.equal(stats.renderedFrames, 5);
    assert.equal(stats.renderOnlyFrames, 4);
  } finally {
    closeHandle(handle);
  }
});

test('real assembly: class change bumps version, rebuilds with new background and box-shadow, then reuses', async () => {
  const { handle, plans } = buildAssembly({
    html: '<div id="box" class="box">Hi</div>',
    cssTexts: [
      '.box { width:120px; height:40px; background-color:#ff0000; box-shadow: 0 2px 4px rgba(0,0,0,0.5); }',
      '.box.alert { background-color:#00ff00; box-shadow: 0 4px 8px rgba(255,255,0,0.8); }',
    ],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    assert.equal(handle.renderFrame(16).rendered, true);
    for (let i = 1; i <= 2; i += 1) {
      assert.equal(renderOnly(handle, 16 + i * 16).renderOnly, true);
    }
    let stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 1);
    assert.equal(stats.planReuses, 2);
    const beforePlan = plans.at(-1).input;
    assert.deepEqual(primaryBackgroundOf(beforePlan).color, [1, 0, 0, 1]);
    assert.equal(shadowItemsOf(beforePlan)[0].shadow.y, 2);
    assert.equal(shadowItemsOf(beforePlan)[0].shadow.blur, 4);

    const box = handle.doc.querySelector('#box');
    box.className = 'box alert';
    const classFrame = handle.renderFrame(100);
    assert.equal(classFrame.rendered, true, classFrame.error || 'class frame failed');
    assert.equal(classFrame.renderOnly, false, 'class dirty record escalates out of the render-only path');
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 2, 'class change bumps the version and rebuilds the plan');
    assert.equal(stats.planReuses, 2);
    const classPlan = plans.at(-1).input;
    assert.deepEqual(primaryBackgroundOf(classPlan).color, [0, 1, 0, 1], 'new class background reaches the plan');
    const classShadow = shadowItemsOf(classPlan)[0];
    assert.equal(classShadow.shadow.y, 4, 'new box-shadow offset reaches the plan');
    assert.equal(classShadow.shadow.blur, 8, 'new box-shadow blur reaches the plan');
    assert.deepEqual(classShadow.shadow.color, [1, 1, 0, 0.8]);
    assert.equal(stats.layoutCount, 2);

    const idleAfterClass = renderOnly(handle, 116);
    assert.equal(idleAfterClass.rendered, true);
    assert.equal(idleAfterClass.renderOnly, true);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 2, 'unchanged frames after restyle reuse the rebuilt plan');
    assert.equal(stats.planReuses, 3);
    assert.deepEqual(primaryBackgroundOf(plans.at(-1).input).color, [0, 1, 0, 1]);
    assert.equal(shadowItemsOf(plans.at(-1).input)[0].shadow.blur, 8);

    assert.equal(renderOnly(handle, 132).renderOnly, true);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 2);
    assert.equal(stats.planReuses, 4);
  } finally {
    closeHandle(handle);
  }
});

test('real assembly: inline style and attribute mutations reach the rebuilt plan and then reuse', async () => {
  const { handle, plans } = buildAssembly({
    html: '<div id="box" class="box" data-state="idle">Hi</div>',
    cssTexts: [
      '.box { width:120px; height:40px; background-color:#ff0000; clip-path: inset(1px); }',
      '.box[data-state="hot"] { background-color:#0000ff; }',
    ],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    assert.equal(handle.renderFrame(16).rendered, true);
    let stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 1);
    assert.equal(primaryBackgroundOf(plans.at(-1).input).clipPath.type, 'inset');
    assert.deepEqual(primaryBackgroundOf(plans.at(-1).input).resolvedClipPath.rect, { x: 1, y: 1, w: 118, h: 38 });
    assert.equal(renderOnly(handle, 32).renderOnly, true);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 1);
    assert.equal(stats.planReuses, 1);

    const box = handle.doc.querySelector('#box');
    box.style.clipPath = 'inset(5px)';
    const styleFrame = handle.renderFrame(48);
    assert.equal(styleFrame.rendered, true, styleFrame.error || 'inline style frame failed');
    assert.equal(styleFrame.renderOnly, false);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 2, 'inline style change bumps the version and rebuilds');
    assert.equal(stats.planReuses, 1);
    const styledItem = primaryBackgroundOf(plans.at(-1).input);
    assert.equal(styledItem.clipPath.type, 'inset');
    assert.deepEqual(styledItem.resolvedClipPath.rect, { x: 5, y: 5, w: 110, h: 30 }, 'new clip reaches the plan');
    assert.equal(renderOnly(handle, 64).renderOnly, true);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 2);
    assert.equal(stats.planReuses, 2);

    box.setAttribute('data-state', 'hot');
    const attrFrame = handle.renderFrame(80);
    assert.equal(attrFrame.rendered, true, attrFrame.error || 'attribute frame failed');
    assert.equal(attrFrame.renderOnly, false);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 3, 'attribute change bumps the version and rebuilds');
    assert.equal(stats.planReuses, 2);
    const attrItem = primaryBackgroundOf(plans.at(-1).input);
    assert.deepEqual(attrItem.color, [0, 0, 1, 1], 'attribute selector background reaches the plan');
    assert.deepEqual(attrItem.resolvedClipPath.rect, { x: 5, y: 5, w: 110, h: 30 }, 'inline clip survives the rebuild');
    assert.equal(renderOnly(handle, 96).renderOnly, true);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 3);
    assert.equal(stats.planReuses, 3);
  } finally {
    closeHandle(handle);
  }
});

test('real assembly: hover pseudo-state change, on-demand refresh and pseudo epoch bump force rebuilds then reuse', async () => {
  const { handle, plans } = buildAssembly({
    html: '<div id="box" class="box">Hi</div>',
    cssTexts: [
      '.box { width:120px; height:40px; background-color:#ff0000; }',
      '.box:hover { box-shadow: 0 0 8px #ffffff; }',
    ],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    attachPseudoStateBridge(handle);
    assert.equal(handle.renderFrame(16).rendered, true);
    assert.equal(shadowItemsOf(plans.at(-1).input).length, 0, 'no shadow before hover');
    assert.equal(renderOnly(handle, 32).renderOnly, true);
    let stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 1);
    assert.equal(stats.planReuses, 1);

    const box = handle.doc.querySelector('#box');
    const resolver = handle.styleResolver;

    // Public pseudo-state change: PSEUDO_CLASS dirty record recomputes the box entry
    // with :hover and the rebuilt plan emits the white hover box-shadow.
    box.setPseudoState('hover', true);
    const hoverFrame = handle.renderFrame(48);
    assert.equal(hoverFrame.rendered, true, hoverFrame.error || 'hover frame failed');
    assert.equal(hoverFrame.renderOnly, false, 'hover dirty record escalates out of the render-only path');
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 2, 'hover pseudo-state change bumps the version and rebuilds');
    assert.equal(stats.planReuses, 1);
    const hoverShadow = shadowItemsOf(plans.at(-1).input)[0];
    assert.ok(hoverShadow, 'hover box-shadow reaches the plan');
    assert.equal(hoverShadow.shadow.blur, 8);
    assert.deepEqual(hoverShadow.shadow.color, [1, 1, 1, 1]);
    assert.equal(renderOnly(handle, 64).renderOnly, true);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 2);
    assert.equal(stats.planReuses, 2, 'unchanged frames after hover reuse the rebuilt plan');
    assert.equal(shadowItemsOf(plans.at(-1).input)[0].shadow.blur, 8);
    assert.equal(renderOnly(handle, 80).renderOnly, true);
    assert.equal(handle.runtime.getStats().planReuses, 3);

    // On-demand side-entry refresh without a dirty record (doc-sync refreshLiveStyle
    // pattern): clear :hover, re-resolve the box entry, then a render-only frame must
    // see the bumped recompute counter, rebuild without layout and drop the shadow.
    box._pseudo.delete('hover');
    const recomputedBefore = resolver.stats.recomputedCount;
    resolver.resolveNode(box, { viewport: handle.getViewport() });
    assert.ok(resolver.stats.recomputedCount > recomputedBefore, 'on-demand hover clear recomputes the element entry');
    const clearedFrame = renderOnly(handle, 96);
    assert.equal(clearedFrame.rendered, true, clearedFrame.error || 'hover-clear frame failed');
    assert.equal(clearedFrame.renderOnly, true, 'on-demand side-entry refresh rebuilds on the render-only path');
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 3, 'on-demand side-entry recompute bumps the version');
    assert.equal(stats.planReuses, 3);
    assert.equal(stats.layoutCount, 2, 'hover-clear rebuild skips layout');
    assert.equal(shadowItemsOf(plans.at(-1).input).length, 0, 'cleared hover shadow leaves the plan');
    assert.equal(renderOnly(handle, 112).renderOnly, true);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 3);
    assert.equal(stats.planReuses, 4);

    // Re-adding :hover through an on-demand refresh rebuilds with the shadow again.
    box._pseudo.add('hover');
    resolver.resolveNode(box, { viewport: handle.getViewport() });
    const readdedFrame = renderOnly(handle, 128);
    assert.equal(readdedFrame.rendered, true);
    assert.equal(readdedFrame.renderOnly, true);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 4, 're-added hover refresh bumps the version');
    assert.equal(stats.planReuses, 4);
    assert.equal(shadowItemsOf(plans.at(-1).input)[0].shadow.blur, 8);
    assert.equal(renderOnly(handle, 144).renderOnly, true);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 4);
    assert.equal(stats.planReuses, 5);

    // M1046 invalidation epoch: invalidatePseudoState bumps the folded pseudo epoch,
    // so the cached plan is invalidated even though the resolved entry is unchanged.
    const epochBefore = resolver._pseudoEpoch;
    resolver.invalidatePseudoState(new Map([[box, new Set(['hover'])]]));
    assert.ok(resolver._pseudoEpoch > epochBefore, 'invalidatePseudoState advances the pseudo epoch');
    const epochFrame = renderOnly(handle, 160);
    assert.equal(epochFrame.rendered, true);
    assert.equal(epochFrame.renderOnly, true);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 5, 'pseudo epoch bump invalidates the cached plan');
    assert.equal(stats.planReuses, 5);
    assert.equal(shadowItemsOf(plans.at(-1).input)[0].shadow.blur, 8, 'rebuilt plan keeps the hover extra');
    assert.equal(renderOnly(handle, 176).renderOnly, true);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 5);
    assert.equal(stats.planReuses, 6);
  } finally {
    closeHandle(handle);
  }
});

test('real assembly: setRules and resolver.invalidate bump the version and rebuild then reuse', async () => {
  const { handle, plans } = buildAssembly({
    html: '<div id="box" class="box">Hi</div>',
    cssTexts: ['.box { width:120px; height:40px; background-color:#ff0000; }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    assert.equal(handle.renderFrame(16).rendered, true);
    for (let i = 1; i <= 2; i += 1) assert.equal(renderOnly(handle, 16 + i * 16).renderOnly, true);
    let stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 1);
    assert.equal(stats.planReuses, 2);
    assert.deepEqual(primaryBackgroundOf(plans.at(-1).input).color, [1, 0, 0, 1]);

    const resolver = handle.styleResolver;
    const generationBefore = resolver.generation;
    resolver.setRules([{
      selector: '.box',
      declarations: [
        { prop: 'width', value: '120px' },
        { prop: 'height', value: '40px' },
        { prop: 'background-color', value: '#00ff00' },
      ],
    }]);
    assert.ok(resolver.generation > generationBefore, 'setRules bumps resolver generation');
    const rulesFrame = renderOnly(handle, 64);
    assert.equal(rulesFrame.rendered, true, rulesFrame.error || 'setRules frame failed');
    assert.equal(rulesFrame.renderOnly, true);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 2, 'setRules invalidates the cached plan');
    assert.equal(stats.planReuses, 2);

    handle.runtime.handleDirty([{ node: handle.root, mask: null }]);
    const resolvedFrame = handle.renderFrame(80);
    assert.equal(resolvedFrame.rendered, true, resolvedFrame.error || 'full resolve frame failed');
    assert.equal(resolvedFrame.renderOnly, false);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 3);
    assert.deepEqual(primaryBackgroundOf(plans.at(-1).input).color, [0, 1, 0, 1], 'new rules reach the plan');
    assert.equal(renderOnly(handle, 96).renderOnly, true);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 3);
    assert.equal(stats.planReuses, 3);

    const box = handle.doc.querySelector('#box');
    const generationBeforeInvalidate = resolver.generation;
    resolver.invalidate(box);
    assert.ok(resolver.generation > generationBeforeInvalidate, 'invalidate bumps resolver generation');
    const invalidateFrame = renderOnly(handle, 112);
    assert.equal(invalidateFrame.rendered, true);
    assert.equal(invalidateFrame.renderOnly, true);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 4, 'resolver.invalidate invalidates the cached plan');
    assert.equal(stats.planReuses, 3);
    assert.equal(renderOnly(handle, 128).renderOnly, true);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 4);
    assert.equal(stats.planReuses, 4);
  } finally {
    closeHandle(handle);
  }
});

test('real assembly: idle transition sampling reuses, running transition frames rebuild until settle', async () => {
  // M225 production transition sampling runs through the unified core animation
  // kernel; runtime.mjs does not forward animKernel, so this real-assembly test
  // binds the shared module-level adapter (dist-v3 core, ABI 3).
  const previousAdapter = getAnimKernelAdapter();
  setAnimKernelAdapter(createAnimKernelAdapter({ core: loadRealCore() }));
  let handle = null;
  try {
    const built = buildAssembly({
      html: '<div id="box" class="box">Hi</div>',
      cssTexts: [
        '.box { width:120px; height:40px; background-color:#ff0000; transition: background-color 200ms linear; }',
        '.box.alert { background-color:#00ff00; }',
      ],
    });
    handle = built.handle;
    const { plans } = built;
    assert.equal((await handle.ready).ok, true);
    assert.equal(handle.renderFrame(0).rendered, true);
    let stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 1);
    for (let i = 1; i <= 2; i += 1) {
      const res = renderOnly(handle, i * 16);
      assert.equal(res.rendered, true);
      assert.equal(res.renderOnly, true);
    }
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 1, 'idle transition registry reuses the cached plan');
    assert.equal(stats.planReuses, 2);

    const box = handle.doc.querySelector('#box');
    box.className = 'box alert';
    const startFrame = handle.renderFrame(100);
    assert.equal(startFrame.rendered, true, startFrame.error || 'transition start frame failed');
    assert.equal(startFrame.renderOnly, false);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 2, 'class change starts the transition via a rebuilt plan');
    assert.equal(stats.planReuses, 2);

    for (const timestamp of [140, 180, 220, 260]) {
      const res = renderOnly(handle, timestamp);
      assert.equal(res.rendered, true, `running transition frame ${timestamp} failed`);
      assert.equal(res.renderOnly, true, `running transition frame ${timestamp} is render-only`);
    }
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 6, 'running transition frames rebuild the plan to sample the track');
    assert.equal(stats.planReuses, 2, 'running transitions must never reuse a frozen plan');

    const settledFrame = renderOnly(handle, 340);
    assert.equal(settledFrame.rendered, true, settledFrame.error || 'settle frame failed');
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 7, 'the settling frame advances and clears the track');
    assert.equal(stats.planReuses, 2);
    assert.deepEqual(primaryBackgroundOf(plans.at(-1).input).color, [0, 1, 0, 1], 'transition reached the new colour');

    const idleAfterSettle = renderOnly(handle, 360);
    assert.equal(idleAfterSettle.rendered, true);
    assert.equal(idleAfterSettle.renderOnly, true);
    stats = handle.runtime.getStats();
    assert.equal(stats.planBuilds, 7, 'settled idle frames reuse the cached plan again');
    assert.equal(stats.planReuses, 3);
    assert.deepEqual(primaryBackgroundOf(plans.at(-1).input).color, [0, 1, 0, 1]);
  } finally {
    if (handle !== null) closeHandle(handle);
    setAnimKernelAdapter(previousAdapter);
  }
});

// ---------------------------------------------------------------------------
// Runtime-level provider-version contract
// ---------------------------------------------------------------------------

test('external caller passing deps.boxExtrasOf without a version token keeps the M1400 rebuild path', () => {
  let extrasCalls = 0;
  const rig = createProviderRig({
    boxExtrasOf: (node) => {
      extrasCalls += 1;
      return node.nodeId === 10 ? { clipPath: insetClip(2) } : null;
    },
  });
  assert.equal(rig.render(16).rendered, true);
  let stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 1);
  assert.equal(stats.planReuses, 0);
  const initialCalls = extrasCalls;
  assert.ok(initialCalls > 0, 'provider ran on the build frame');
  for (let i = 1; i <= 4; i += 1) {
    const res = renderOnly(rig, 16 + i * 16);
    assert.equal(res.rendered, true, `unversioned provider frame ${i} failed`);
    assert.equal(res.renderOnly, true, `unversioned provider frame ${i} stays render-only`);
    stats = rig.runtime.getStats();
    assert.equal(stats.planBuilds, 1 + i, `unversioned provider frame ${i} rebuilds the plan`);
    assert.equal(stats.planReuses, 0, `unversioned provider frame ${i} must not reuse`);
    assert.ok(extrasCalls > initialCalls, 'provider re-evaluated on every conservative rebuild');
    assert.equal(stats.layoutCount, 1, 'style/layout still skipped on the render-only rebuild');
  }
});

test('versioned provider bundle reuses while token is unchanged and rebuilds with new extras on token bump', () => {
  let version = 1;
  let extrasCalls = 0;
  let extras = {
    clipPath: insetClip(2),
    backdropFilter: [{ type: 'blur', value: 4 }],
  };
  const rig = createProviderRig({
    boxExtrasOf: (node) => {
      extrasCalls += 1;
      return node.nodeId === 10 ? extras : null;
    },
    getVersion: () => version,
  });
  assert.equal(rig.render(16).rendered, true);
  let stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 1);
  assert.equal(stats.planReuses, 0);
  const buildCalls = extrasCalls;
  assert.ok(buildCalls > 0);
  assert.equal(rig.plans.at(-1).backdropBlurs[0].blur, 4);
  assert.equal(clippedBackgroundOf(rig.plans.at(-1)).clipPath.type, 'inset');

  for (let i = 1; i <= 2; i += 1) {
    const res = renderOnly(rig, 16 + i * 16);
    assert.equal(res.rendered, true);
    assert.equal(res.renderOnly, true);
    stats = rig.runtime.getStats();
    assert.equal(stats.planBuilds, 1, `versioned frame ${i} must not rebuild`);
    assert.equal(stats.planReuses, i, `versioned frame ${i} reuses the cached plan`);
    assert.equal(extrasCalls, buildCalls, `versioned frame ${i} does not re-read the provider`);
  }

  version = 2;
  extras = {
    clipPath: circleClip(5),
    backdropFilter: [{ type: 'blur', value: 9 }],
  };
  const bumped = renderOnly(rig, 64);
  assert.equal(bumped.rendered, true, bumped.error || 'version bump frame failed');
  assert.equal(bumped.renderOnly, true);
  stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 2, 'changed version token rebuilds the plan');
  assert.equal(stats.planReuses, 2);
  assert.ok(extrasCalls > buildCalls, 'provider re-read on the version-bumped rebuild');
  assert.equal(rig.plans.at(-1).backdropBlurs[0].blur, 9, 'new blur reaches the plan');
  assert.equal(clippedBackgroundOf(rig.plans.at(-1)).clipPath.type, 'circle', 'new clip reaches the plan');

  const callsAfterBump = extrasCalls;
  for (let i = 1; i <= 2; i += 1) {
    assert.equal(renderOnly(rig, 64 + i * 16).renderOnly, true);
    stats = rig.runtime.getStats();
    assert.equal(stats.planBuilds, 2);
    assert.equal(stats.planReuses, 2 + i);
    assert.equal(extrasCalls, callsAfterBump, 'provider stays unread on reused frames');
  }
});

test('invalid provider version tokens keep the conservative rebuild path', () => {
  const variants = [
    ['undefined', () => undefined],
    ['null', () => null],
    ['NaN', () => Number.NaN],
    ['Infinity', () => Number.POSITIVE_INFINITY],
    ['object', () => ({ version: 1 })],
    ['array', () => [1]],
    ['empty string', () => ''],
    ['oversized string', () => 'x'.repeat(300)],
    ['throwing getter', () => {
      throw new Error('version unavailable');
    }],
  ];
  for (const [label, getVersion] of variants) {
    let extrasCalls = 0;
    const rig = createProviderRig({
      boxExtrasOf: (node) => {
        extrasCalls += 1;
        return node.nodeId === 10 ? { clipPath: insetClip(2) } : null;
      },
      getVersion,
    });
    assert.equal(rig.render(16).rendered, true, `${label}: initial frame failed`);
    assert.equal(rig.runtime.getStats().planBuilds, 1, `${label}: initial build`);
    const callsAfterBuild = extrasCalls;
    for (let i = 1; i <= 2; i += 1) {
      const res = renderOnly(rig, 16 + i * 16);
      assert.equal(res.rendered, true, `${label}: frame ${i} failed`);
      assert.equal(res.renderOnly, true, `${label}: frame ${i} render-only`);
      const stats = rig.runtime.getStats();
      assert.equal(stats.planBuilds, 1 + i, `${label}: invalid token rebuilds frame ${i}`);
      assert.equal(stats.planReuses, 0, `${label}: invalid token never reuses frame ${i}`);
      assert.ok(extrasCalls > callsAfterBuild, `${label}: provider re-evaluated`);
    }
  }
});

test('provider identity replacement rejects reuse even when the version token is unchanged', () => {
  const rig = createProviderRig({
    pseudoBoxExtrasOf: () => null,
    getVersion: () => 'v1',
  });
  assert.equal(rig.render(16).rendered, true);
  assert.equal(renderOnly(rig, 32).renderOnly, true);
  let stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 1);
  assert.equal(stats.planReuses, 1);

  rig.deps.pseudoBoxExtrasOf = () => null;
  assert.equal(renderOnly(rig, 48).renderOnly, true);
  stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 2, 'replaced provider identity rejects reuse');
  assert.equal(stats.planReuses, 1);
  assert.equal(renderOnly(rig, 64).renderOnly, true);
  stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 2);
  assert.equal(stats.planReuses, 2, 'new provider identity stabilises and reuses');

  rig.deps.getRenderPlanProviderVersion = () => 'v1';
  assert.equal(renderOnly(rig, 80).renderOnly, true);
  stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 3, 'replaced version getter identity rejects reuse');
  assert.equal(stats.planReuses, 2);
  assert.equal(renderOnly(rig, 96).renderOnly, true);
  stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 3);
  assert.equal(stats.planReuses, 3);
});

test('versioned cache still invalidates on resource map swaps and viewport changes', () => {
  const versionedRig = createProviderRig({
    boxExtrasOf: (node) => (node.nodeId === 10 ? { clipPath: insetClip(2) } : null),
    getVersion: () => 1,
    resourceMap: { 'logo.png': { page: 1, uv: [0, 0, 1, 1] } },
  });
  assert.equal(versionedRig.render(16).rendered, true);
  assert.equal(renderOnly(versionedRig, 32).renderOnly, true);
  let stats = versionedRig.runtime.getStats();
  assert.equal(stats.planBuilds, 1);
  assert.equal(stats.planReuses, 1);

  versionedRig.deps.resourceMap['logo.png'] = { page: 2, uv: [0.25, 0.25, 0.75, 0.75] };
  assert.equal(renderOnly(versionedRig, 48).renderOnly, true);
  stats = versionedRig.runtime.getStats();
  assert.equal(stats.planBuilds, 2, 'in-place resource swap still invalidates a versioned plan');
  assert.equal(stats.planReuses, 1);
  assert.equal(renderOnly(versionedRig, 64).renderOnly, true);
  stats = versionedRig.runtime.getStats();
  assert.equal(stats.planBuilds, 2);
  assert.equal(stats.planReuses, 2);

  versionedRig.deps.viewport.width = 420;
  const resized = renderOnly(versionedRig, 80);
  assert.equal(resized.rendered, true);
  assert.equal(resized.renderOnly, true);
  stats = versionedRig.runtime.getStats();
  assert.equal(stats.planBuilds, 3, 'viewport change still invalidates a versioned plan');
  assert.equal(stats.planReuses, 2);
  assert.equal(versionedRig.plans.at(-1).viewport.width, 420);
  assert.equal(renderOnly(versionedRig, 96).renderOnly, true);
  stats = versionedRig.runtime.getStats();
  assert.equal(stats.planBuilds, 3);
  assert.equal(stats.planReuses, 3);
});

test('versioned bundle without provider channels still honours the version token', () => {
  let version = 1;
  const rig = createProviderRig({ getVersion: () => version });
  assert.equal(rig.render(16).rendered, true);
  assert.equal(renderOnly(rig, 32).renderOnly, true);
  let stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 1);
  assert.equal(stats.planReuses, 1);

  version = 2;
  assert.equal(renderOnly(rig, 48).renderOnly, true);
  stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 2, 'token bump invalidates even without provider channels');
  assert.equal(stats.planReuses, 1);
  assert.equal(renderOnly(rig, 64).renderOnly, true);
  stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 2);
  assert.equal(stats.planReuses, 2);
});

test('unversioned SVG resource resolver still disables reuse even with a valid provider version', () => {
  const plainMap = { 'logo.png': { page: 1, uv: [0, 0, 1, 1] } };
  const plainRig = createProviderRig({
    boxExtrasOf: (node) => (node.nodeId === 10 ? { clipPath: insetClip(2) } : null),
    getVersion: () => 'plain-svg-free',
    resourceMap: plainMap,
  });
  assert.equal(plainRig.render(16).rendered, true);
  assert.equal(renderOnly(plainRig, 32).renderOnly, true);
  let stats = plainRig.runtime.getStats();
  assert.equal(stats.planBuilds, 1, 'plain resource map keeps versioned reuse');
  assert.equal(stats.planReuses, 1);

  const svgMap = { 'logo.png': { page: 1, uv: [0, 0, 1, 1] }, svgResourceOf: () => null };
  const svgRig = createProviderRig({
    boxExtrasOf: (node) => (node.nodeId === 10 ? { clipPath: insetClip(2) } : null),
    getVersion: () => 'svg-conservative',
    resourceMap: svgMap,
  });
  assert.equal(svgRig.render(16).rendered, true);
  assert.equal(svgRig.runtime.getStats().planBuilds, 1);
  for (let i = 1; i <= 3; i += 1) {
    const res = renderOnly(svgRig, 16 + i * 16);
    assert.equal(res.rendered, true);
    assert.equal(res.renderOnly, true);
    stats = svgRig.runtime.getStats();
    assert.equal(stats.planBuilds, 1 + i, `svg resolver frame ${i} rebuilds the plan`);
    assert.equal(stats.planReuses, 0, `svg resolver frame ${i} must not reuse`);
  }

  const getSvgRig = createProviderRig({
    boxExtrasOf: (node) => (node.nodeId === 10 ? { clipPath: insetClip(2) } : null),
    getVersion: () => 'svg-get-conservative',
    resourceMap: { 'logo.png': { page: 1, uv: [0, 0, 1, 1] }, getSvgResource: () => null },
  });
  assert.equal(getSvgRig.render(16).rendered, true);
  assert.equal(renderOnly(getSvgRig, 32).renderOnly, true);
  stats = getSvgRig.runtime.getStats();
  assert.equal(stats.planBuilds, 2, 'getSvgResource resolver also disables reuse');
  assert.equal(stats.planReuses, 0);
});

test('unversioned transitionRegistry keeps the M1400 rebuild-on-clean-render-only contract', () => {
  const rig = createProviderRig({
    transitionRegistry: createTransitionRegistry(),
  });
  assert.equal(rig.render(16).rendered, true);
  assert.equal(rig.runtime.getStats().planBuilds, 1);
  for (let i = 1; i <= 2; i += 1) {
    const res = renderOnly(rig, 16 + i * 16);
    assert.equal(res.rendered, true);
    assert.equal(res.renderOnly, true);
    const stats = rig.runtime.getStats();
    assert.equal(stats.planBuilds, 1 + i, `unversioned registry frame ${i} rebuilds the plan`);
    assert.equal(stats.planReuses, 0, `unversioned registry frame ${i} stays conservative`);
  }
});
