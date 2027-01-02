// M475 CLIPSTATE: verify the stencil clip stack (air-render/stencil-clip.mjs)
// and the fragment shader clip-discard state (air-render/shaders.mjs) return
// every GL state field to its entry baseline after rounded inline-box clip
// runs, so a following unclipped sibling (e.g. text) can never be discarded or
// stencil-rejected by a leaked clip state.
//
// Invariant under test: consecutive clipped rounded boxes (drawClipped and
// push/pop nesting) followed by unclipped sibling text leave STENCIL_TEST,
// stencilFunc/ref/mask, stencilOp, stencilMask, colorMask, scissor box/test,
// DEPTH_TEST/BLEND/CULL_FACE enables and the clip stack depth/mask byte-identical
// to the baseline captured before the first clipped box. The shader also gates
// its clip discard strictly on per-instance attributes (aClipRect, aParams.w
// CLIP_PATH flag, aParams.z slot) and never reads stencil/scissor state, so a
// clipped box cannot change how a following sibling text fragment evaluates.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createStencilClipStack } from '../../src/air-render/stencil-clip.mjs';
import {
  MAIN_FRAGMENT_SHADER,
  MAIN_VERTEX_SHADER,
  INSTANCE_FLAGS,
} from '../../src/air-render/shaders.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { ClipShapeTableBuilder, writeRenderInstance } from '../../src/air-render/batch.mjs';
import {
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';

function readGlState(gl) {
  return {
    stencilTest: gl.isEnabled(gl.STENCIL_TEST),
    depthTest: gl.isEnabled(gl.DEPTH_TEST),
    blend: gl.isEnabled(gl.BLEND),
    cullFace: gl.isEnabled(gl.CULL_FACE),
    scissorTest: gl.isEnabled(gl.SCISSOR_TEST),
    colorMask: gl.getParameter(gl.COLOR_WRITEMASK).slice(),
    scissorBox: gl.getParameter(gl.SCISSOR_BOX).slice(),
    stencilMask: gl.getParameter(gl.STENCIL_WRITEMASK),
    stencilFunc: {
      func: gl.getParameter(gl.STENCIL_FUNC),
      ref: gl.getParameter(gl.STENCIL_REF),
      mask: gl.getParameter(gl.STENCIL_VALUE_MASK),
    },
    stencilOp: {
      sfail: gl.getParameter(gl.STENCIL_FAIL),
      dpfail: gl.getParameter(gl.STENCIL_PASS_DEPTH_FAIL),
      dppass: gl.getParameter(gl.STENCIL_PASS_DEPTH_PASS),
    },
  };
}

function roundedInsetShape(x) {
  return {
    kind: 'inset',
    rect: [x, 10, 100, 40],
    radii: [[12, 12], [12, 12], [12, 12], [12, 12]],
  };
}

function roundedClipPath(x) {
  return {
    type: 'inset',
    rect: { x, y: 10, w: 100, h: 40 },
    round: { horizontal: [12, 12, 12, 12], vertical: [12, 12, 12, 12] },
  };
}

function buildPlan(specs, batchScissors) {
  const clipBuilder = new ClipShapeTableBuilder();
  const data = new Float32Array(specs.length * INSTANCE_STRIDE_FLOATS);
  specs.forEach((spec, i) => writeRenderInstance(data, i, spec, undefined, clipBuilder));
  const batchesInfo = [{ firstInstance: 0, count: specs.length }];
  if (batchScissors) batchesInfo[0].scissor = batchScissors;
  return {
    instances: data,
    count: specs.length,
    clipTable: clipBuilder.build(),
    batchesInfo,
  };
}

test('CLIPSTATE: three rounded drawClipped boxes leave GL state and stack at baseline before unclipped sibling text', () => {
  const gl = createMockGL2();
  gl.scissor(0, 0, 800, 600);
  const stack = createStencilClipStack(gl, { drawGeometry: () => {} });
  const baseline = readGlState(gl);
  const contentStates = [];
  for (let i = 0; i < 3; i += 1) {
    stack.drawClipped(roundedInsetShape(10 + i * 120), () => {
      contentStates.push(readGlState(gl));
    });
    assert.deepEqual(readGlState(gl), baseline, `after rounded box ${i}: GL state must equal baseline`);
    assert.equal(stack.getState().depth, 0, `after rounded box ${i}: stack depth 0`);
    assert.equal(stack.getActiveMask(), 0, `after rounded box ${i}: active mask 0`);
  }
  assert.equal(contentStates.length, 3);
  for (const [i, state] of contentStates.entries()) {
    assert.equal(state.stencilTest, true, `box ${i}: content runs under STENCIL_TEST`);
    assert.equal(state.stencilFunc.func, gl.EQUAL, `box ${i}: content tests EQUAL`);
    assert.equal(state.stencilFunc.ref, 1, `box ${i}: content ref is level bit 0`);
    assert.equal(state.stencilFunc.mask, 1, `box ${i}: content mask is level bit 0`);
    assert.equal(state.stencilMask, 0, `box ${i}: content never mutates stencil`);
    assert.deepEqual(state.colorMask, [true, true, true, true], `box ${i}: color writes restored for content`);
  }
  // Unclipped sibling text after the three boxes sees the exact baseline state.
  assert.deepEqual(readGlState(gl), baseline, 'unclipped sibling text starts from baseline GL state');
  assert.equal(readGlState(gl).stencilTest, false, 'STENCIL_TEST disabled before sibling text');
  assert.equal(readGlState(gl).stencilFunc.func, gl.ALWAYS, 'stencilFunc back to ALWAYS');
  assert.equal(readGlState(gl).stencilMask, 0xff, 'stencilMask back to 0xff');
  assert.equal(readGlState(gl).scissorTest, false, 'SCISSOR_TEST disabled before sibling text');
});

test('CLIPSTATE: nested push/pop of three rounded clips restores exact baseline and pop order is LIFO', () => {
  const gl = createMockGL2();
  gl.enable(gl.SCISSOR_TEST);
  gl.scissor(3, 4, 50, 60);
  gl.stencilFunc(gl.EQUAL, 7, 0x55);
  gl.stencilMask(0x33);
  gl.colorMask(true, false, true, false);
  const stack = createStencilClipStack(gl, { drawGeometry: () => {} });
  const baseline = readGlState(gl);
  const pushes = [0, 1, 2].map((i) => stack.push(roundedInsetShape(10 + i * 120)));
  assert.deepEqual(pushes.map((p) => p.bit), [1, 2, 4], 'levels own distinct bit planes');
  assert.equal(stack.getState().depth, 3);
  assert.equal(stack.getActiveMask(), 0b111);
  assert.deepEqual(readGlState(gl), baseline, 'every push restores ambient state');
  const pops = [stack.pop(), stack.pop(), stack.pop()];
  assert.deepEqual(pops.map((p) => p.bit), [4, 2, 1], 'pop order is LIFO');
  assert.equal(stack.getState().depth, 0);
  assert.equal(stack.getActiveMask(), 0);
  assert.deepEqual(readGlState(gl), baseline, 'final pop restores custom ambient state byte-identically');
});

test('CLIPSTATE: a hostile setClipScissor hook cannot leak scissor state past the clip run', () => {
  const gl = createMockGL2();
  gl.scissor(0, 0, 800, 600);
  const stack = createStencilClipStack(gl, {
    drawGeometry: () => {},
    setClipScissor: (bounds) => {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(bounds[0], bounds[1], bounds[2], bounds[3]);
    },
  });
  const baseline = readGlState(gl);
  for (let i = 0; i < 3; i += 1) stack.drawClipped(roundedInsetShape(10 + i * 120), () => {});
  assert.deepEqual(readGlState(gl), baseline, 'setClipScissor hook state is restored by the stack');
});

test('CLIPSTATE: clipped rounded boxes followed by unclipped sibling text in one plan restore renderer GL state', () => {
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  try {
    const specs = [
      { kind: RENDER_KIND.BOX, rect: [10, 10, 100, 40], color: [1, 0, 0, 1], resolvedClipPath: roundedClipPath(10) },
      { kind: RENDER_KIND.BOX, rect: [130, 10, 100, 40], color: [1, 0, 0, 1], resolvedClipPath: roundedClipPath(130) },
      { kind: RENDER_KIND.BOX, rect: [250, 10, 100, 40], color: [1, 0, 0, 1], resolvedClipPath: roundedClipPath(250) },
      { kind: RENDER_KIND.GLYPH, rect: [20, 200, 80, 16], color: [1, 1, 1, 1], texturePage: 0, uvRect: [0, 0, 1, 1] },
      { kind: RENDER_KIND.GLYPH, rect: [140, 200, 80, 16], color: [1, 1, 1, 1], texturePage: 0, uvRect: [0, 0, 1, 1] },
    ];
    const plan = buildPlan(specs);
    const contentDraws = [];
    const maskDraws = [];
    const origInstanced = gl.drawArraysInstanced;
    gl.drawArraysInstanced = (...args) => {
      contentDraws.push({ instanceCount: args[3], state: readGlState(gl) });
      return origInstanced(...args);
    };
    const origArrays = gl.drawArrays;
    gl.drawArrays = (...args) => {
      maskDraws.push(args);
      return origArrays(...args);
    };
    renderer.beginFrame({ clear: false });
    const baseline = readGlState(gl);
    renderer.drawPlan(plan, undefined, { textures: [{ id: 'atlas' }] });
    assert.deepEqual(readGlState(gl), baseline, 'renderer GL state equals baseline after clipped boxes + sibling text');
    assert.equal(maskDraws.length, 0, 'M500 builtin shader clip draws no stencil mask geometry');
    assert.deepEqual(contentDraws.map((d) => d.instanceCount), [5],
      'builtin shader-only clip draws the three clipped boxes and two unclipped text runs in one instanced draw');
    const boxDraw = contentDraws[0];
    assert.equal(boxDraw.state.stencilTest, false, 'builtin shader clip run does not enable STENCIL_TEST');
    assert.equal(boxDraw.state.stencilFunc.func, gl.ALWAYS, 'builtin shader clip run keeps stencilFunc ALWAYS');
    assert.equal(boxDraw.state.stencilMask, 0xff, 'builtin shader clip run keeps full stencil mask');
    assert.deepEqual(boxDraw.state.colorMask, [true, true, true, true], 'builtin shader clip run has full color mask');
    const textDraw = contentDraws[0];
    assert.equal(textDraw.state.stencilTest, false, 'sibling text run has STENCIL_TEST disabled');
    assert.equal(textDraw.state.stencilFunc.func, gl.ALWAYS, 'sibling text run has stencilFunc ALWAYS');
    assert.equal(textDraw.state.stencilMask, 0xff, 'sibling text run has full stencil mask');
    assert.deepEqual(textDraw.state.colorMask, [true, true, true, true], 'sibling text run has full color mask');
    // The sibling text instance carries no clip attributes: shader clip path is inert.
    const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
    const textGLDraw = draws[draws.length - 1];
    const paramsLoc = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').location;
    const clipLoc = INSTANCE_ATTRIBS.find((a) => a.name === 'aClipRect').location;
    const boxGLDraw = draws[0];
    const boxParams = fetchInstancedAttribute(boxGLDraw, paramsLoc, 0);
    const boxClipRect = fetchInstancedAttribute(boxGLDraw, clipLoc, 0);
    assert.equal(Math.round(boxParams[3]) & INSTANCE_FLAGS.CLIP_PATH, INSTANCE_FLAGS.CLIP_PATH,
      'coalesced clipped box run carries the CLIP_PATH flag');
    assert.ok(Math.round(boxParams[2]) >= 0, 'coalesced clipped box run carries a clip table slot');
    assert.ok(boxClipRect[2] < 0 || boxClipRect[3] < 0,
      'resolvedClipPath instances leave the aClipRect sentinel disabled; the shader reads uClipTable');
    const aParams = fetchInstancedAttribute(textGLDraw, paramsLoc, 3);
    const aClipRect = fetchInstancedAttribute(textGLDraw, clipLoc, 3);
    assert.equal(Math.round(aParams[3]) & INSTANCE_FLAGS.CLIP_PATH, 0, 'sibling text has no CLIP_PATH flag');
    assert.ok(aClipRect[2] < 0 || aClipRect[3] < 0, 'sibling text aClipRect is the disabled sentinel');
    renderer.endFrame();
  } finally {
    renderer.dispose();
  }
});

test('CLIPSTATE: scissor batch followed by unclipped sibling text does not inherit stencil or scissor state', () => {
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  try {
    const specs = [
      { kind: RENDER_KIND.BOX, rect: [10, 10, 100, 40], color: [1, 0, 0, 1], clipRect: [10, 10, 100, 40], resolvedClipPath: roundedClipPath(10) },
      { kind: RENDER_KIND.BOX, rect: [130, 10, 100, 40], color: [1, 0, 0, 1], clipRect: [130, 10, 100, 40], resolvedClipPath: roundedClipPath(130) },
      { kind: RENDER_KIND.BOX, rect: [250, 10, 100, 40], color: [1, 0, 0, 1], clipRect: [250, 10, 100, 40], resolvedClipPath: roundedClipPath(250) },
      { kind: RENDER_KIND.GLYPH, rect: [20, 200, 80, 16], color: [1, 1, 1, 1], texturePage: 0, uvRect: [0, 0, 1, 1] },
      { kind: RENDER_KIND.GLYPH, rect: [140, 200, 80, 16], color: [1, 1, 1, 1], texturePage: 0, uvRect: [0, 0, 1, 1] },
    ];
    const clipBuilder = new ClipShapeTableBuilder();
    const data = new Float32Array(specs.length * INSTANCE_STRIDE_FLOATS);
    specs.forEach((spec, i) => writeRenderInstance(data, i, spec, undefined, clipBuilder));
    const plan = {
      instances: data,
      count: specs.length,
      clipTable: clipBuilder.build(),
      batchesInfo: [
        { firstInstance: 0, count: 3, scissor: [0, 0, 400, 300] },
        { firstInstance: 3, count: 2 },
      ],
    };
    const draws = [];
    const origInstanced = gl.drawArraysInstanced;
    gl.drawArraysInstanced = (...args) => {
      draws.push({ instanceCount: args[3], state: readGlState(gl) });
      return origInstanced(...args);
    };
    renderer.beginFrame({ clear: false });
    renderer.drawPlan(plan, undefined, { textures: [{ id: 'atlas' }] });
    const textRun = draws[draws.length - 1];
    assert.equal(textRun.instanceCount, 2, 'sibling text run draws both glyphs');
    assert.equal(textRun.state.stencilTest, false, 'sibling text run not stencil-tested');
    assert.equal(textRun.state.scissorTest, false, 'sibling text batch disables SCISSOR_TEST');
    assert.equal(textRun.state.stencilFunc.func, gl.ALWAYS, 'sibling text stencilFunc ALWAYS');
    assert.equal(textRun.state.stencilMask, 0xff, 'sibling text stencilMask 0xff');
    renderer.endFrame();
    assert.equal(gl.isEnabled(gl.STENCIL_TEST), false, 'endFrame leaves STENCIL_TEST disabled');
    assert.equal(gl.isEnabled(gl.SCISSOR_TEST), false, 'endFrame leaves SCISSOR_TEST disabled');
  } finally {
    renderer.dispose();
  }
});

test('CLIPSTATE: shader clip discard is per-instance only (no stencil/scissor state, no global clip uniform)', () => {
  assert.ok(!/stencil/i.test(MAIN_FRAGMENT_SHADER), 'fragment shader has no stencil test state');
  assert.ok(!/scissor/i.test(MAIN_FRAGMENT_SHADER), 'fragment shader has no scissor state');
  assert.ok(!/stencil/i.test(MAIN_VERTEX_SHADER), 'vertex shader has no stencil test state');
  assert.ok(!/scissor/i.test(MAIN_VERTEX_SHADER), 'vertex shader has no scissor state');
  // The only clip discard gates on the per-instance aClipRect sentinel and the
  // per-instance CLIP_PATH flag + clip table slot, never on shared clip state.
  assert.ok(MAIN_FRAGMENT_SHADER.includes('if (vClipRect.z >= 0.0 && vClipRect.w >= 0.0) {'),
    'aClipRect gate checks the per-instance disabled sentinel');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float clipCov = ((flags & FLAG_CLIP_PATH) != 0)'),
    'clip coverage is gated on the per-instance CLIP_PATH flag');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('? clipShapeCoverage(vLayoutPos, int(vClipSlot + 0.5)) : 1.0;'),
    'clip coverage reads the per-instance slot');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('if (clipCov <= 0.0) discard;'),
    'clip discard only fires on per-instance coverage');
  assert.ok(MAIN_FRAGMENT_SHADER.indexOf('if (vClipRect.z >= 0.0 && vClipRect.w >= 0.0) {')
    < MAIN_FRAGMENT_SHADER.indexOf('int kind = int(vParams.x + 0.5);'),
  'clipRect discard runs before any kind branch');
  assert.ok(MAIN_VERTEX_SHADER.includes('vClipSlot = aParams.z;'), 'clip slot is a per-instance varying');
  assert.ok(MAIN_VERTEX_SHADER.includes('vLayoutPos = screenPos + uClipScroll;'),
    'layout position is derived per vertex from the uniform scroll only');
  // uClipTable is indexed by the per-instance slot; no uniform can redirect it.
  assert.ok(MAIN_FRAGMENT_SHADER.includes('texelFetch(uClipTable, ivec2(0, slot), 0)'),
    'clip table header fetch is keyed by the per-instance slot');
});
