import test from 'node:test';
import assert from 'node:assert/strict';

import {
  readTrackedConstantParameter,
  readTrackedMaxTextureSize,
} from '../../src/air-composite/gl-state-tracker.mjs';
import * as fboPool from '../../src/air-composite/fbo-pool.mjs';

const PNAME = {
  MAX_TEXTURE_SIZE: 0x0d33,
  MAX_VIEWPORT_DIMS: 0x0d3a,
  MAX_RENDERBUFFER_SIZE: 0x84e8,
  MAX_TEXTURE_IMAGE_UNITS: 0x8872,
  VIEWPORT: 0x0ba2,
  FRAMEBUFFER_BINDING: 0x8ca6,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
  READ_FRAMEBUFFER_BINDING: 0x8ca8,
  CURRENT_PROGRAM: 0x8b8d,
};

function createMockGl(options = {}) {
  const calls = [];
  const state = {
    viewport: options.viewport || [0, 0, 640, 480],
    framebufferBinding: options.framebufferBinding ?? 7,
    readFramebufferBinding: options.readFramebufferBinding ?? 9,
    currentProgram: options.currentProgram ?? 3,
  };
  const gl = {
    MAX_TEXTURE_SIZE: PNAME.MAX_TEXTURE_SIZE,
    MAX_VIEWPORT_DIMS: PNAME.MAX_VIEWPORT_DIMS,
    MAX_RENDERBUFFER_SIZE: PNAME.MAX_RENDERBUFFER_SIZE,
    MAX_TEXTURE_IMAGE_UNITS: PNAME.MAX_TEXTURE_IMAGE_UNITS,
    VIEWPORT: PNAME.VIEWPORT,
    FRAMEBUFFER_BINDING: PNAME.FRAMEBUFFER_BINDING,
    READ_FRAMEBUFFER_BINDING: PNAME.READ_FRAMEBUFFER_BINDING,
    CURRENT_PROGRAM: PNAME.CURRENT_PROGRAM,
    getParameter(pname) {
      calls.push(pname);
      switch (pname) {
        case PNAME.MAX_TEXTURE_SIZE:
          if (options.maxTextureSizeError) throw new Error('getParameter failed');
          return options.maxTextureSize ?? 4096;
        case PNAME.MAX_VIEWPORT_DIMS:
          return new Int32Array([8192, 8192]);
        case PNAME.MAX_RENDERBUFFER_SIZE:
          return 8192;
        case PNAME.MAX_TEXTURE_IMAGE_UNITS:
          return 16;
        case PNAME.VIEWPORT:
          return state.viewport.slice();
        case PNAME.FRAMEBUFFER_BINDING:
          return state.framebufferBinding;
        case PNAME.READ_FRAMEBUFFER_BINDING:
          return state.readFramebufferBinding;
        case PNAME.CURRENT_PROGRAM:
          return state.currentProgram;
        default:
          return 0;
      }
    },
  };
  return { gl, calls, state };
}

function countOf(calls, pname) {
  return calls.filter((entry) => entry === pname).length;
}

test('MAX_TEXTURE_SIZE queried 20 times issues one underlying getParameter per context', () => {
  const { gl, calls } = createMockGl({ maxTextureSize: 4096 });
  for (let i = 0; i < 20; i += 1) {
    assert.equal(readTrackedConstantParameter(gl, PNAME.MAX_TEXTURE_SIZE), 4096);
  }
  assert.equal(countOf(calls, PNAME.MAX_TEXTURE_SIZE), 1);
  assert.equal(calls.length, 1);
});

test('readTrackedMaxTextureSize shares the constant whitelist cache with readTrackedConstantParameter', () => {
  const { gl, calls } = createMockGl({ maxTextureSize: 2048 });
  assert.equal(readTrackedMaxTextureSize(gl), 2048);
  for (let i = 0; i < 19; i += 1) {
    assert.equal(readTrackedMaxTextureSize(gl), 2048);
    assert.equal(readTrackedConstantParameter(gl, PNAME.MAX_TEXTURE_SIZE), 2048);
  }
  assert.equal(countOf(calls, PNAME.MAX_TEXTURE_SIZE), 1);
  assert.equal(calls.length, 1);
});

test('every whitelisted MAX_* hardware limit is cached once per context', () => {
  const { gl, calls } = createMockGl();
  const expected = [
    [PNAME.MAX_VIEWPORT_DIMS, [8192, 8192]],
    [PNAME.MAX_RENDERBUFFER_SIZE, 8192],
    [PNAME.MAX_TEXTURE_IMAGE_UNITS, 16],
  ];
  for (const [pname, value] of expected) {
    for (let i = 0; i < 5; i += 1) {
      const raw = readTrackedConstantParameter(gl, pname);
      const normalized = raw && raw.constructor === Int32Array ? Array.from(raw) : raw;
      assert.deepEqual(normalized, value);
    }
    assert.equal(countOf(calls, pname), 1, `pname ${pname} must be queried once`);
  }
});

test('whitelisted array values are cloned on read so callers cannot corrupt the cache', () => {
  const { gl, calls } = createMockGl();
  const first = readTrackedConstantParameter(gl, PNAME.MAX_VIEWPORT_DIMS);
  first[0] = 1;
  first[1] = 2;
  const second = readTrackedConstantParameter(gl, PNAME.MAX_VIEWPORT_DIMS);
  assert.deepEqual(Array.from(second), [8192, 8192]);
  assert.notEqual(first, second);
  assert.equal(countOf(calls, PNAME.MAX_VIEWPORT_DIMS), 1);
});

test('dynamic VIEWPORT forwards every read and never returns a stale value', () => {
  const { gl, calls, state } = createMockGl({ viewport: [0, 0, 640, 480] });
  const seen = [];
  for (let i = 0; i < 5; i += 1) {
    state.viewport = [i, i + 1, 640 + i, 480 + i];
    const value = readTrackedConstantParameter(gl, PNAME.VIEWPORT);
    seen.push(Array.from(value));
  }
  assert.deepEqual(seen, [
    [0, 1, 640, 480],
    [1, 2, 641, 481],
    [2, 3, 642, 482],
    [3, 4, 643, 483],
    [4, 5, 644, 484],
  ]);
  assert.equal(countOf(calls, PNAME.VIEWPORT), 5);
});

test('dynamic FRAMEBUFFER_BINDING / READ_FRAMEBUFFER_BINDING / CURRENT_PROGRAM forward on every read', () => {
  const { gl, calls, state } = createMockGl({ framebufferBinding: 1, readFramebufferBinding: 2, currentProgram: 3 });
  for (let i = 0; i < 4; i += 1) {
    state.framebufferBinding = 10 + i;
    state.readFramebufferBinding = 20 + i;
    state.currentProgram = 30 + i;
    assert.equal(readTrackedConstantParameter(gl, PNAME.FRAMEBUFFER_BINDING), 10 + i);
    assert.equal(readTrackedConstantParameter(gl, PNAME.READ_FRAMEBUFFER_BINDING), 20 + i);
    assert.equal(readTrackedConstantParameter(gl, PNAME.CURRENT_PROGRAM), 30 + i);
  }
  assert.equal(countOf(calls, PNAME.FRAMEBUFFER_BINDING), 4);
  assert.equal(countOf(calls, PNAME.READ_FRAMEBUFFER_BINDING), 4);
  assert.equal(countOf(calls, PNAME.CURRENT_PROGRAM), 4);
});

test('constant caches are isolated per GL context', () => {
  const a = createMockGl({ maxTextureSize: 4096 });
  const b = createMockGl({ maxTextureSize: 8192 });
  assert.equal(readTrackedConstantParameter(a.gl, PNAME.MAX_TEXTURE_SIZE), 4096);
  assert.equal(readTrackedConstantParameter(b.gl, PNAME.MAX_TEXTURE_SIZE), 8192);
  assert.equal(readTrackedConstantParameter(a.gl, PNAME.MAX_TEXTURE_SIZE), 4096);
  assert.equal(readTrackedConstantParameter(b.gl, PNAME.MAX_TEXTURE_SIZE), 8192);
  assert.equal(countOf(a.calls, PNAME.MAX_TEXTURE_SIZE), 1);
  assert.equal(countOf(b.calls, PNAME.MAX_TEXTURE_SIZE), 1);
});

test('a throwing constant query is not cached and surfaces as RenderContractError', () => {
  const { gl, calls } = createMockGl({ maxTextureSize: 4096, maxTextureSizeError: true });
  assert.throws(() => readTrackedConstantParameter(gl, PNAME.MAX_TEXTURE_SIZE), (err) => {
    assert.equal(err.name, 'RenderContractError');
    return true;
  });
  assert.equal(countOf(calls, PNAME.MAX_TEXTURE_SIZE), 1);
  gl.getParameter = ((original) => (pname) => (pname === PNAME.MAX_TEXTURE_SIZE ? 4096 : original(pname)))(gl.getParameter);
  assert.equal(readTrackedConstantParameter(gl, PNAME.MAX_TEXTURE_SIZE), 4096);
  assert.equal(readTrackedConstantParameter(gl, PNAME.MAX_TEXTURE_SIZE), 4096);
});

test('null gl or null pname yields undefined while missing getParameter fails closed', () => {
  assert.equal(readTrackedConstantParameter(null, PNAME.MAX_TEXTURE_SIZE), undefined);
  assert.throws(() => readTrackedConstantParameter({}, PNAME.MAX_TEXTURE_SIZE), (err) => {
    assert.equal(err.name, 'RenderContractError');
    assert.equal(err.code, 'GLTRACKER_GET_PARAMETER_MISSING');
    return true;
  });
  const { gl, calls } = createMockGl();
  assert.equal(readTrackedConstantParameter(gl, null), undefined);
  assert.equal(readTrackedConstantParameter(gl, undefined), undefined);
  assert.equal(calls.length, 0);
});

test('fbo-pool module export surface is unchanged', () => {
  assert.equal(typeof fboPool.createFboPool, 'function');
  assert.equal(fboPool.FBO_COLOR_BYTES_PER_PIXEL, 4);
  assert.equal(fboPool.FBO_DEPTH_STENCIL_BYTES_PER_PIXEL, 4);
  assert.equal(fboPool.FBO_DEFAULT_BUCKET_SIZE, 32);
  assert.equal(fboPool.FBO_DEFAULT_MAX_SLOTS, 64);
  assert.equal(fboPool.FBO_DEFAULT_MAX_BYTES, 256 * 1024 * 1024);
  assert.deepEqual(Array.from(fboPool.FBO_COLOR_FORMATS), ['rgba8', 'rgba16f', 'rgba32f']);
  assert.deepEqual(Array.from(fboPool.FBO_DEPTH_FORMATS), ['depth24_stencil8', 'depth32f_stencil8']);
});
