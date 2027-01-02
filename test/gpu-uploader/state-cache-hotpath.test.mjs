import test from 'node:test';
import assert from 'node:assert/strict';
import { createGLStateCache } from '../../src/gpu-uploader/state-cache.mjs';

const ARRAY_BUFFER = 0x8892;
const ELEMENT_ARRAY_BUFFER = 0x8893;
const FRAMEBUFFER = 0x8d40;
const READ_FRAMEBUFFER = 0x8ca8;
const DRAW_FRAMEBUFFER = 0x8ca9;
const VERTEX_ARRAY_BINDING = 0x85b5;

function makeGl(overrides = {}) {
  const calls = [];
  const gl = {
    ARRAY_BUFFER,
    ELEMENT_ARRAY_BUFFER,
    FRAMEBUFFER,
    READ_FRAMEBUFFER,
    DRAW_FRAMEBUFFER,
    ...overrides,
  };
  for (const name of [
    'useProgram', 'bindFramebuffer', 'enable', 'disable', 'blendFunc', 'blendEquation',
    'stencilFunc', 'stencilOp', 'stencilMask', 'colorMask', 'viewport', 'scissor',
    'bindBuffer', 'bindVertexArray', 'vertexAttribPointer', 'enableVertexAttribArray',
    'disableVertexAttribArray', 'activeTexture', 'bindTexture',
  ]) {
    gl[name] = (...args) => {
      calls.push([name, ...args]);
    };
  }
  return { gl, calls, count: (name) => calls.filter((c) => c[0] === name).length };
}

function throwingConstant(name) {
  const desc = {
    get() {
      throw new Error(`constant ${name} unavailable`);
    },
  };
  return desc;
}

test('bindBuffer dedupes repeated ARRAY_BUFFER bindings on the hot path', () => {
  const { gl, count } = makeGl();
  const cache = createGLStateCache(gl);
  const bufA = { id: 'A' };
  const bufB = { id: 'B' };

  cache.bindBuffer(ARRAY_BUFFER, bufA);
  cache.bindBuffer(ARRAY_BUFFER, bufA);
  cache.bindBuffer(ARRAY_BUFFER, bufB);
  cache.bindBuffer(ARRAY_BUFFER, bufB);
  cache.bindBuffer(ARRAY_BUFFER, bufA);

  assert.equal(count('bindBuffer'), 3);
  assert.equal(cache.skippedRedundantCalls, 2);
});

test('bindBuffer with throwing ELEMENT_ARRAY_BUFFER getter fails closed with TypeError and cause', () => {
  const { gl, count } = makeGl();
  Object.defineProperty(gl, 'ELEMENT_ARRAY_BUFFER', throwingConstant('ELEMENT_ARRAY_BUFFER'));
  const cache = createGLStateCache(gl);
  const buf = { id: 'X' };

  assert.throws(
    () => cache.bindBuffer(ELEMENT_ARRAY_BUFFER, buf),
    (err) => err instanceof TypeError && err.cause && /ELEMENT_ARRAY_BUFFER/.test(err.cause.message),
  );
  assert.equal(count('bindBuffer'), 0);
});

test('vertexAttribPointer never dedupes when ARRAY_BUFFER constant is undefined', () => {
  const { gl, count } = makeGl({ ARRAY_BUFFER: undefined });
  const cache = createGLStateCache(gl);
  const vao = { id: 'vao' };
  const buf = { id: 'X' };

  cache.bindVertexArray(vao);
  cache.bindBuffer(0x8892, buf);
  cache.vertexAttribPointer(0, 3, 5126, false, 0, 0);
  cache.vertexAttribPointer(0, 3, 5126, false, 0, 0);

  assert.equal(count('vertexAttribPointer'), 2);
  assert.equal(count('bindBuffer'), 1, 'single raw bind fallback');
  assert.equal(cache.skippedRedundantCalls, 0);
});

test('vertexAttribPointer skips only when ARRAY_BUFFER binding is provable', () => {
  const { gl, count } = makeGl();
  const cache = createGLStateCache(gl);
  const vao = { id: 'vao' };
  const buf = { id: 'vb' };

  cache.bindVertexArray(vao);
  cache.bindBuffer(ARRAY_BUFFER, buf);

  cache.vertexAttribPointer(0, 3, 5126, false, 0, 0);
  cache.vertexAttribPointer(0, 3, 5126, false, 0, 0);
  assert.equal(count('vertexAttribPointer'), 1, 'identical pointer record skips');

  cache.vertexAttribPointer(0, 3, 5126, false, 12, 0);
  assert.equal(count('vertexAttribPointer'), 2, 'different stride re-issues');

  // After a scope invalidation the ARRAY_BUFFER binding becomes UNKNOWN and
  // the same pointer must be re-issued rather than skipped.
  cache.invalidate('buffers');
  cache.vertexAttribPointer(0, 3, 5126, false, 12, 0);
  assert.equal(count('vertexAttribPointer'), 3);
});

test('vertexAttribPointer fails closed when ARRAY_BUFFER getter throws', () => {
  const { gl, count } = makeGl();
  const cache = createGLStateCache(gl);
  const vao = { id: 'vao' };
  const buf = { id: 'vb' };

  cache.bindVertexArray(vao);
  cache.bindBuffer(ARRAY_BUFFER, buf);
  cache.vertexAttribPointer(0, 3, 5126, false, 0, 0);
  assert.equal(count('vertexAttribPointer'), 1);

  Object.defineProperty(gl, 'ARRAY_BUFFER', throwingConstant('ARRAY_BUFFER'));
  assert.throws(
    () => cache.vertexAttribPointer(0, 3, 5126, false, 0, 0),
    (err) => err instanceof TypeError && err.cause && /ARRAY_BUFFER/.test(err.cause.message),
  );
  assert.equal(count('vertexAttribPointer'), 1);
});

test('bindFramebuffer dedupe matches target constants and fails closed on throwing getter', () => {
  const { gl, count } = makeGl();
  const cache = createGLStateCache(gl);
  const fb = { id: 'fb' };

  cache.bindFramebuffer(DRAW_FRAMEBUFFER, fb);
  cache.bindFramebuffer(DRAW_FRAMEBUFFER, fb);
  assert.equal(count('bindFramebuffer'), 1);

  cache.bindFramebuffer(READ_FRAMEBUFFER, fb);
  cache.bindFramebuffer(READ_FRAMEBUFFER, fb);
  assert.equal(count('bindFramebuffer'), 2);

  cache.bindFramebuffer(FRAMEBUFFER, fb);
  assert.equal(count('bindFramebuffer'), 2, 'both sides equal already');

  Object.defineProperty(gl, 'DRAW_FRAMEBUFFER', throwingConstant('DRAW_FRAMEBUFFER'));
  assert.throws(
    () => cache.bindFramebuffer(DRAW_FRAMEBUFFER, fb),
    (err) => err instanceof TypeError && err.cause && /DRAW_FRAMEBUFFER/.test(err.cause.message),
  );
  assert.equal(count('bindFramebuffer'), 2);
});

test('snapshot records element buffer under the VAO only when constant is readable', () => {
  const { gl } = makeGl();
  const cache = createGLStateCache(gl);
  const vao = { id: 'vao' };
  const ebo = { id: 'ebo' };

  cache.bindVertexArray(vao);
  cache.bindBuffer(ELEMENT_ARRAY_BUFFER, ebo);

  const snap = cache.snapshot();
  assert.equal(snap.bindBuffer[String(ELEMENT_ARRAY_BUFFER)], ebo);
  assert.equal(snap.bindVertexArray, vao);

  Object.defineProperty(gl, 'ELEMENT_ARRAY_BUFFER', throwingConstant('ELEMENT_ARRAY_BUFFER'));
  assert.throws(
    () => cache.snapshot(),
    (err) => err instanceof TypeError && err.cause && /ELEMENT_ARRAY_BUFFER/.test(err.cause.message),
  );

  const bare = makeGl();
  delete bare.gl.ELEMENT_ARRAY_BUFFER;
  const cacheBare = createGLStateCache(bare.gl);
  cacheBare.bindVertexArray(vao);
  cacheBare.bindBuffer(ELEMENT_ARRAY_BUFFER, ebo);
  cacheBare.bindBuffer(ELEMENT_ARRAY_BUFFER, ebo);
  assert.equal(bare.count('bindBuffer'), 1, 'unclassified target still dedupes via bufferBindings');
  const snap3 = cacheBare.snapshot();
  assert.equal(snap3.bindBuffer[String(ELEMENT_ARRAY_BUFFER)], ebo);
});

test('hostile prototype-key targets fail closed on snapshot and __proto__ string stays own', () => {
  const { gl } = makeGl();
  const cache = createGLStateCache(gl);
  const target = { toString: () => '__proto__' };
  const buf = { id: 'hostile' };

  cache.bindBuffer(target, buf);
  assert.throws(() => cache.snapshot(), TypeError);

  const c2 = createGLStateCache(makeGl().gl);
  c2.bindBuffer('__proto__', buf);
  c2.bindBuffer('__proto__', buf);
  const snap = c2.snapshot();
  assert.equal(Object.getPrototypeOf(snap.bindBuffer), Object.prototype);
  assert.equal(Object.prototype.hasOwnProperty.call(snap.bindBuffer, '__proto__'), true);
  assert.equal(snap.bindBuffer.__proto__, buf);
});

test('attrib enable/disable dedupe is per (vao, index)', () => {
  const { gl, count } = makeGl();
  const cache = createGLStateCache(gl);
  const vao = { id: 'vao' };

  cache.bindVertexArray(vao);
  cache.enableVertexAttribArray(1);
  cache.enableVertexAttribArray(1);
  cache.disableVertexAttribArray(1);
  cache.disableVertexAttribArray(1);
  cache.enableVertexAttribArray(1);

  assert.equal(count('enableVertexAttribArray'), 2);
  assert.equal(count('disableVertexAttribArray'), 1);
  assert.equal(cache.skippedRedundantCalls, 2);
});
