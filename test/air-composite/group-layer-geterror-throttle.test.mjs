import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';

const { createLayerCompositor } = await import(srcModuleUrl('group-layer.mjs'));

function makeHostTarget(env, width, height) {
  const tex = env.createTexture();
  env.gl.bindTexture(GL.TEXTURE_2D, tex);
  env.gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, width, height);
  env.gl.bindTexture(GL.TEXTURE_2D, null);
  const fb = env.createFramebuffer();
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, fb);
  env.gl.framebufferTexture2D(GL.DRAW_FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, tex, 0);
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, null);
  return { tex, fb };
}

function installCountingGetError(env, script = []) {
  const queue = script.slice();
  const counter = {
    calls: 0,
    scripted: queue,
    reset() {
      counter.calls = 0;
      queue.length = 0;
    },
  };
  env.gl.getError = function getError() {
    counter.calls += 1;
    return queue.length > 0 ? queue.shift() : 0;
  };
  return counter;
}

function setup(compositorOptions = {}) {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool, ...compositorOptions });
  const host = makeHostTarget(env, 800, 600);
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);
  return { env, pool, comp, host };
}

function drawCssBlendGroups(comp, count, groupOptions = {}) {
  for (let i = 0; i < count; i += 1) {
    const handle = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blendMode: 'multiply', ...groupOptions });
    comp.endGroup(handle);
  }
}

// Baseline (pre-M476) drained gl.getError twice per CSS-blend composite draw:
// once before the backdrop snapshot and once after via assertNoGlError.
const BASELINE_GET_ERROR_PER_DRAW = 2;

test('M476: steady-state CSS-blend draws issue no per-draw gl.getError (throttled default)', () => {
  const { env, pool, comp } = setup();
  const counter = installCountingGetError(env);
  const draws = 64;

  drawCssBlendGroups(comp, draws);

  const baseline = draws * BASELINE_GET_ERROR_PER_DRAW;
  assert.equal(comp.getStats().compositeDraws, draws, 'all composite draws executed');
  assert.ok(
    counter.calls <= baseline * 0.1,
    `expected <= 10% of baseline getError calls (${baseline}), got ${counter.calls}`,
  );
  assert.ok(counter.calls <= Math.ceil(draws / 32), `throttled default should poll at most once per 32 snapshots, got ${counter.calls}`);
  assert.equal(pool.getStats().inUse, 0, 'no leaked FBOs');
  assert.deepEqual(env.errors, [], 'no GL errors');
});

test('M476: default-framebuffer blit backdrop path is throttled the same way', () => {
  const { env, comp } = setup();
  const counter = installCountingGetError(env);
  const draws = 64;

  drawCssBlendGroups(comp, draws, { parentFramebuffer: null });

  const baseline = draws * BASELINE_GET_ERROR_PER_DRAW;
  assert.equal(env.state.blitHistory.length, draws, 'each draw used the default-FB blit snapshot');
  assert.ok(
    counter.calls <= baseline * 0.1,
    `expected <= 10% of baseline getError calls (${baseline}), got ${counter.calls}`,
  );
  assert.deepEqual(env.errors, [], 'no GL errors');
});

test('M476: plain (non-CSS-blend) group draws never poll gl.getError', () => {
  const { env, comp } = setup();
  const counter = installCountingGetError(env);

  for (let i = 0; i < 64; i += 1) {
    const handle = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40] });
    comp.endGroup(handle);
  }

  assert.equal(comp.getStats().compositeDraws, 64);
  assert.equal(counter.calls, 0, 'no getError on the plain composite path');
});

test('M476: an injected GL error still surfaces under the throttled default', () => {
  const { env, pool, comp } = setup();
  const counter = installCountingGetError(env, [0x0502]);
  let thrown = null;

  try {
    for (let i = 0; i < 32; i += 1) {
      const handle = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blendMode: 'multiply' });
      comp.endGroup(handle);
    }
  } catch (err) {
    thrown = err;
  }

  assert.ok(thrown, 'the pending GL error must surface at the next sampled poll');
  assert.match(thrown.message, /drawCompositeQuad: GL error 0x502 during CSS blend backdrop snapshot via copyTexSubImage2D/);
  assert.equal(counter.calls, 1, 'error surfaced on the first poll');
  assert.equal(comp.getStackDepth(), 0, 'stack balanced after throw');
  assert.equal(pool.getStats().inUse, 0, 'layer + backdrop FBOs released after throw');
});

test('M476: glErrorCheck: strict restores the per-snapshot drain (baseline contract)', () => {
  const { env, comp } = setup({ glErrorCheck: 'strict' });
  const counter = installCountingGetError(env);

  drawCssBlendGroups(comp, 8);

  assert.equal(counter.calls, 8 * BASELINE_GET_ERROR_PER_DRAW, 'strict mode keeps pre+post snapshot drains');

  counter.reset();
  // Pre-snapshot drain reads 0; the snapshot itself raises the error, so the
  // post-snapshot assertNoGlError is the one that fails closed.
  counter.scripted.push(0, 0x0500);
  let thrown = null;
  try {
    const handle = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blendMode: 'multiply' });
    comp.endGroup(handle);
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown, 'strict mode fails closed on the injected error');
  assert.match(thrown.message, /drawCompositeQuad: GL error 0x500 during CSS blend backdrop snapshot/);
});

test('M476: strict mode still fails closed as RenderContractError when gl.getError throws', () => {
  const { env, comp } = setup({ glErrorCheck: 'strict' });
  installCountingGetError(env);
  env.gl.getError = function getError() {
    throw new Error('context lost');
  };

  const handle = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blendMode: 'multiply' });
  assert.throws(
    () => comp.endGroup(handle),
    (err) => err instanceof RenderContractError
      && err.code === 'GROUP_LAYER_GL_GETERROR_FAILED'
      && err.cause instanceof Error
      && err.cause.message === 'context lost'
      && /gl\.getError threw: context lost/.test(err.message),
    'throwing getError stays a RenderContractError',
  );
  assert.equal(comp.getStackDepth(), 0);
});

test('M476: glErrorCheck: off disables polling entirely', () => {
  const { env, comp } = setup({ glErrorCheck: 'off' });
  const counter = installCountingGetError(env);

  drawCssBlendGroups(comp, 64);

  assert.equal(counter.calls, 0, 'opt-out mode never calls gl.getError');
  assert.equal(comp.getStats().compositeDraws, 64);
});
