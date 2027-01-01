import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL } from './helpers.mjs';
import { createBackdropBlurPass } from '../../src/air-composite/backdrop-blur-pass.mjs';
import { runBackdropPass } from '../../src/air-composite/blur.mjs';

const VIEWPORT = { width: 1024, height: 768 };
const TINT = [0.1, 0.2, 0.3, 0.08];

function makeSourceTexture(gl) {
  const texture = gl.createTexture();
  texture.storage = { levels: 1, internalformat: gl.RGBA8, width: VIEWPORT.width, height: VIEWPORT.height };
  return texture;
}

function panel(index, blur) {
  return {
    nodeId: `panel-${index}`,
    bounds: { x: 40 + index * 140, y: 50 + index * 80, width: 120, height: 80 },
    radius: 12,
    blur,
    opacity: 0.7 + index * 0.05,
  };
}

function isCompositeDraw(draw) {
  return Object.prototype.hasOwnProperty.call(draw.uniforms, 'u_opacity')
    && Object.prototype.hasOwnProperty.call(draw.uniforms, 'u_quadRect');
}

function isBlurChainDraw(draw) {
  return Object.prototype.hasOwnProperty.call(draw.uniforms, 'u_offset')
    || Object.prototype.hasOwnProperty.call(draw.uniforms, 'u_premultiply')
    || Object.prototype.hasOwnProperty.call(draw.uniforms, 'u_weights');
}

function compositeDraws(env) {
  return env.state.drawHistory.filter(isCompositeDraw);
}

function chainDraws(env) {
  return env.state.drawHistory.filter(isBlurChainDraw);
}

function baselineCompositeDraws(items) {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const source = makeSourceTexture(env.gl);
  const out = [];
  for (const item of items) {
    runBackdropPass({
      gl: env.gl,
      sourceTexture: source,
      region: [item.bounds.x, item.bounds.y, item.bounds.width, item.bounds.height],
      shapeRect: [item.bounds.x, item.bounds.y, item.bounds.width, item.bounds.height],
      radius: item.radius,
      verticalRadii: [item.radius, item.radius, item.radius, item.radius],
      blurPx: item.blur,
      opacity: item.opacity,
      tintColor: TINT,
      viewportWidth: VIEWPORT.width,
      viewportHeight: VIEWPORT.height,
      levels: 2,
      algorithm: 'kawase',
    });
    const draws = compositeDraws(env);
    out.push(draws[draws.length - 1]);
  }
  return out;
}

function makeEnv() {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  return env;
}

test('M586: five same-blur panels share one blur chain and keep composite semantics', () => {
  const env = makeEnv();
  const sourceTexture = makeSourceTexture(env.gl);
  const items = Array.from({ length: 5 }, (_, i) => panel(i, 16));
  const baseline = baselineCompositeDraws(items);
  const pass = createBackdropBlurPass({ gl: env.gl, viewport: VIEWPORT });
  const result = pass.apply({ items }, { sourceTexture, tintColor: TINT, viewport: VIEWPORT });

  assert.deepEqual(env.errors, []);
  const optimizedComposites = compositeDraws(env);
  const optimizedChains = chainDraws(env);
  assert.equal(optimizedComposites.length, 5);
  assert.equal(optimizedChains.length, 5, 'one shared dual-kawase chain = copy + 4 kawase passes');
  assert.ok(optimizedChains.length < 25, 'shared chain is far fewer than 5 independent chains');
  assert.equal(env.state.drawHistory.length, 10);
  assert.equal(result.passCount, 10);
  assert.equal(result.items[0].passCount, 6);
  assert.equal(result.items[0].result.sharedBackdrop, true);
  for (let i = 1; i < 5; i += 1) {
    assert.equal(result.items[i].result.sharedBackdropReused, true);
    assert.equal(result.items[i].passCount, 1);
  }
  const sharedTextures = new Set(optimizedComposites.map((draw) => draw.textures.u_texture));
  assert.equal(sharedTextures.size, 1);
  assert.notEqual(optimizedComposites[0].textures.u_texture, sourceTexture);

  const compared = [
    'u_quadRect', 'u_rect', 'u_shapeRect', 'u_radius', 'u_radiusY',
    'u_tintColor', 'u_opacity', 'u_premultiplyBg', 'u_maskType', 'u_maskData',
    'u_maskRadii', 'u_maskVerticalRadii', 'u_maskFillRule', 'u_maskPointCount', 'u_maskTexWidth',
  ];
  for (let i = 0; i < 5; i += 1) {
    assert.deepEqual(optimizedComposites[i].uniforms.u_window, [0, 0, VIEWPORT.width, VIEWPORT.height]);
    for (const field of compared) {
      assert.deepEqual(optimizedComposites[i].uniforms[field], baseline[i].uniforms[field], `item ${i} ${field}`);
    }
  }
});

test('M586: different blur sigma buckets do not reuse a shared chain', () => {
  const env = makeEnv();
  const sourceTexture = makeSourceTexture(env.gl);
  const items = [panel(0, 16), panel(1, 32)];
  const pass = createBackdropBlurPass({ gl: env.gl, viewport: VIEWPORT });
  const result = pass.apply({ items }, { sourceTexture, tintColor: TINT, viewport: VIEWPORT });

  assert.deepEqual(env.errors, []);
  assert.equal(chainDraws(env).length, 10, 'each sigma bucket runs its own chain once');
  const composites = compositeDraws(env);
  assert.equal(composites.length, 2);
  assert.notEqual(composites[0].textures.u_texture, composites[1].textures.u_texture);
  assert.equal(result.items[0].blurPx, 16);
  assert.equal(result.items[1].blurPx, 32);
  assert.notEqual(result.items[0].result.sharedBackdrop, true);
  assert.notEqual(result.items[1].result.sharedBackdropReused, true);
});

test('M586: next frame regenerates the blur chain with no cross-frame stale cache', () => {
  const env = makeEnv();
  const sourceTexture = makeSourceTexture(env.gl);
  const items = Array.from({ length: 3 }, (_, i) => panel(i, 16));
  const pass = createBackdropBlurPass({ gl: env.gl, viewport: VIEWPORT });

  const frame1 = pass.apply({ items }, { sourceTexture, tintColor: TINT, viewport: VIEWPORT });
  assert.equal(frame1.passCount, 8);
  assert.equal(chainDraws(env).length, 5);

  const beforeFrame2 = env.state.drawHistory.length;
  const frame2 = pass.apply({ items }, { sourceTexture, tintColor: TINT, viewport: VIEWPORT });
  const frame2Chains = env.state.drawHistory.slice(beforeFrame2).filter(isBlurChainDraw);
  assert.equal(frame2Chains.length, 5, 'same texture object still regenerates next apply() call');
  assert.equal(frame2.passCount, 8);

  const beforeFrame3 = env.state.drawHistory.length;
  const nextTexture = makeSourceTexture(env.gl);
  pass.apply({ items }, { sourceTexture: nextTexture, tintColor: TINT, viewport: VIEWPORT });
  const frame3Chains = env.state.drawHistory.slice(beforeFrame3).filter(isBlurChainDraw);
  assert.equal(frame3Chains.length, 5);
  assert.deepEqual(env.errors, []);
});
