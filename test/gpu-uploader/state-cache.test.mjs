import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createGLStateCache } from '../../src/gpu-uploader/state-cache.mjs';
import { createMockGL } from './helpers.mjs';

test('state-cache: 50 identical program/blendFunc/stencilFunc calls each hit underlying gl once, invalidateAll resumes calls', () => {
  const gl = createMockGL();
  const cache = createGLStateCache(gl);
  const prog = { name: 'batch-a' };

  for (let i = 0; i < 50; i += 1) {
    cache.useProgram(prog);
    cache.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    cache.stencilFunc(gl.EQUAL, 3, 0xff);
  }

  assert.equal(gl.callsTo('useProgram').length, 1);
  assert.equal(gl.callsTo('blendFunc').length, 1);
  assert.equal(gl.callsTo('stencilFunc').length, 1);
  assert.equal(gl.calls.length, 3);
  assert.equal(cache.skippedRedundantCalls, 147);
  assert.equal(cache.snapshot().skippedRedundantCalls, 147);

  cache.invalidateAll();
  for (let i = 0; i < 50; i += 1) {
    cache.useProgram(prog);
    cache.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    cache.stencilFunc(gl.EQUAL, 3, 0xff);
  }
  assert.equal(gl.callsTo('useProgram').length, 2);
  assert.equal(gl.callsTo('blendFunc').length, 2);
  assert.equal(gl.callsTo('stencilFunc').length, 2);
  assert.equal(gl.calls.length, 6);
});

test('state-cache: all 15 setters dedupe only exact same state and update on change', () => {
  const gl = createMockGL();
  const c = createGLStateCache(gl);
  const p1 = { p: 1 };
  const p2 = { p: 2 };
  const fb1 = { f: 1 };
  const fb2 = { f: 2 };
  const b1 = { b: 1 };
  const b2 = { b: 2 };
  const t1 = { t: 1 };
  const t2 = { t: 2 };

  c.useProgram(p1);
  c.useProgram(p1);
  c.useProgram(p2);
  c.useProgram(null);
  c.useProgram(null);
  assert.equal(gl.callsTo('useProgram').length, 3);
  assert.equal(c.snapshot().program, null);

  c.blendEquation(gl.FUNC_ADD);
  c.blendEquation(gl.FUNC_ADD);
  c.blendEquation(0x800a);
  assert.equal(gl.callsTo('blendEquation').length, 2);

  c.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
  c.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
  c.stencilOp(gl.KEEP, gl.REPLACE, gl.KEEP);
  assert.equal(gl.callsTo('stencilOp').length, 2);

  c.stencilMask(0xff);
  c.stencilMask(0xff);
  c.stencilMask(0x0f);
  assert.equal(gl.callsTo('stencilMask').length, 2);

  c.colorMask(true, true, true, true);
  c.colorMask(true, true, true, true);
  c.colorMask(true, false, true, true);
  assert.equal(gl.callsTo('colorMask').length, 2);

  c.viewport(0, 0, 390, 844);
  c.viewport(0, 0, 390, 844);
  c.viewport(0, 0, 780, 1688);
  assert.equal(gl.callsTo('viewport').length, 2);

  c.scissor(1, 2, 3, 4);
  c.scissor(1, 2, 3, 4);
  c.scissor(1, 2, 3, 5);
  assert.equal(gl.callsTo('scissor').length, 2);

  c.bindVertexArray(null);
  c.bindBuffer(gl.ARRAY_BUFFER, b1);
  c.bindBuffer(gl.ARRAY_BUFFER, b1);
  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b2);
  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b2);
  c.bindBuffer(gl.ARRAY_BUFFER, b1);
  assert.equal(gl.callsTo('bindBuffer').length, 2, 'different bind targets are tracked independently');

  // enable / disable per capability
  c.enable(gl.BLEND);
  c.enable(gl.BLEND);
  c.enable(gl.STENCIL_TEST);
  c.disable(gl.STENCIL_TEST);
  c.disable(gl.STENCIL_TEST);
  c.disable(gl.BLEND);
  c.disable(gl.BLEND);
  assert.equal(gl.callsTo('enable').length, 2);
  assert.equal(gl.callsTo('disable').length, 2);

  // Texture units are independent: switching unit invalidates target binding context only for that unit.
  c.activeTexture(gl.TEXTURE0);
  c.activeTexture(gl.TEXTURE0);
  c.bindTexture(gl.TEXTURE_2D, t1);
  c.bindTexture(gl.TEXTURE_2D, t1);
  c.activeTexture(gl.TEXTURE0 + 1);
  c.bindTexture(gl.TEXTURE_2D, t2);
  c.bindTexture(gl.TEXTURE_2D, t2);
  c.activeTexture(gl.TEXTURE0);
  c.bindTexture(gl.TEXTURE_2D, t1); // still bound on unit 0!
  assert.equal(gl.callsTo('activeTexture').length, 3);
  assert.equal(gl.callsTo('bindTexture').length, 2);

  c.bindTexture(gl.TEXTURE_2D, t2); // differs on unit 0 now
  assert.equal(gl.callsTo('bindTexture').length, 3);

  // Framebuffer target semantics: FRAMEBUFFER sets both draw+read, DRAW_FRAMEBUFFER/READ_FRAMEBUFFER independent.
  gl.resetCalls();
  c.bindFramebuffer(gl.FRAMEBUFFER, fb1);
  c.bindFramebuffer(gl.FRAMEBUFFER, fb1);
  c.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fb1);
  c.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fb2);
  c.bindFramebuffer(gl.READ_FRAMEBUFFER, fb1);
  c.bindFramebuffer(gl.FRAMEBUFFER, fb1); // draw is fb2, read is fb1 -> must call
  c.bindFramebuffer(gl.FRAMEBUFFER, fb1); // now both fb1 -> skip
  assert.equal(gl.callsTo('bindFramebuffer').length, 3);
  assert.deepEqual(gl.callsTo('bindFramebuffer').map((c) => c.args), [
    [gl.FRAMEBUFFER, fb1],
    [gl.DRAW_FRAMEBUFFER, fb2],
    [gl.FRAMEBUFFER, fb1],
  ]);
  assert.equal(gl.boundFramebuffers.draw, fb1);
  assert.equal(gl.boundFramebuffers.read, fb1);

  const snap = c.snapshot();
  assert.deepEqual(snap.blendFunc, null);
  assert.equal(snap.blendEquation, 0x800a);
  assert.equal(snap.activeTexture, gl.TEXTURE0);
  assert.equal(snap.stencilFunc, null);
  assert.deepEqual(snap.stencilOp, [gl.KEEP, gl.REPLACE, gl.KEEP]);
  assert.deepEqual(snap.viewport, [0, 0, 780, 1688]);
});

test('state-cache: calls underlying methods with gl as receiver, invalidation is total, snapshots are detached', () => {
  const gl = createMockGL();
  const seenThis = [];
  for (const name of ['useProgram', 'enable', 'bindTexture', 'activeTexture']) {
    gl[name] = function (...args) {
      seenThis.push(this);
      gl.calls.push({ method: name, args });
    };
  }
  const cache = createGLStateCache(gl);
  cache.useProgram('prog');
  cache.enable(gl.BLEND);
  cache.activeTexture(gl.TEXTURE2 || gl.TEXTURE0 + 2);
  cache.bindTexture(gl.TEXTURE_2D, { tex: 1 });
  assert.equal(seenThis.length, 4);
  for (const receiver of seenThis) assert.equal(receiver, gl);

  cache.bindBuffer(gl.ARRAY_BUFFER, { buf: 1 });
  const snap1 = cache.snapshot();
  snap1.viewport = [999];
  cache.viewport(1, 2, 3, 4);
  snap1.viewport[0] = 777;
  assert.deepEqual(cache.snapshot().viewport, [1, 2, 3, 4]);

  const appliedBefore = cache.snapshot().appliedCalls;
  cache.invalidateAll();
  const afterInvalidate = cache.snapshot();
  assert.equal(afterInvalidate.programKnown, false);
  assert.equal(afterInvalidate.framebufferKnown, false);
  assert.deepEqual(afterInvalidate.enabledCaps, []);
  assert.deepEqual(afterInvalidate.disabledCaps, []);
  assert.deepEqual(afterInvalidate.bindBuffer, {});
  assert.deepEqual(afterInvalidate.bindTexture, {});
  assert.equal(afterInvalidate.invalidations, 1);

  cache.useProgram('prog');
  cache.enable(gl.BLEND);
  assert.equal(cache.snapshot().appliedCalls, appliedBefore + 2);
});

test('gpu-uploader source modules are pure LF, browser-safe JS (no node:, eval, Function, DOM/Node globals, CR bytes)', () => {
  const names = ['state-cache.mjs', 'buffer-uploader.mjs', 'renderer-stats.mjs'];
  for (const name of names) {
    const url = new URL(`../../src/gpu-uploader/${name}`, import.meta.url);
    const raw = readFileSync(url, 'utf8');
    const text = raw.replace(/\r\n?/g, '\n');
    assert.equal(raw.includes('\r'), false, `${name} must use LF line endings`);
    assert.equal(raw, text);
    assert.equal(/(?:from|import)\s*['"]node:/.test(text), false, `${name} must not import node:*`);
    assert.equal(/import\s*\(\s*['"]node:/.test(text), false, `${name} must not dynamically import node:*`);
    assert.equal(text.includes('eval('), false, `${name} must not use eval(`);
    assert.equal(text.includes('new Function'), false, `${name} must not use new Function`);
    assert.equal(text.includes('TextEncoder'), false, `${name} must not reference TextEncoder`);
    assert.equal(text.includes('TextDecoder'), false, `${name} must not reference TextDecoder`);
    const hostWindow = new RegExp('\\b' + 'win' + 'dow\\b');
    const hostDocument = new RegExp('\\b' + 'docu' + 'ment\\b');
    assert.equal(hostWindow.test(text), false, `${name} must not reference host window global`);
    assert.equal(hostDocument.test(text), false, `${name} must not reference host document global`);
    assert.equal(/\bprocess\s*\./.test(text), false, `${name} must not reference process.*`);
  }
});

test('barrel index.mjs exports the three factories and uploader composes with instrumentGL cleanly', async () => {
  const mod = await import('../../src/gpu-uploader/index.mjs');
  assert.equal(typeof mod.createGLStateCache, 'function');
  assert.equal(typeof mod.createInstanceBufferUploader, 'function');
  assert.equal(typeof mod.instrumentGL, 'function');

  const raw = createMockGL();
  const gl = mod.instrumentGL(raw);
  const uploader = mod.createInstanceBufferUploader(gl, { capacityInstances: 8, strideBytes: 64 });
  gl.resetFrameCounters();
  // Steady-state frame with no dirty writes: zero bufferSubData, zero bufferData.
  uploader.writeInstance(1, new Float32Array([5, 6, 7, 8]), 0, 16);
  const r = uploader.flushUploads();
  assert.equal(r.calls, 1);
  uploader.flushUploads();
  assert.equal(gl.getFrameStats().bufferData, 0);
  assert.equal(gl.getFrameStats().bufferSubData, 1);

  // 3 external Three draws + 4 UI instanced draws (default scope ui-ir without explicit enterScope).
  gl.resetFrameCounters();
  gl.markExternalThreeFrame(() => {
    raw.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  });
  gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 10);
  gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 10);
  gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 10);
  gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 10);
  const s = gl.getFrameStats();
  assert.equal(s.uiDrawCalls, 4);
  assert.equal(s.externalDrawCalls, 3);
});
