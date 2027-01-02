import test from 'node:test';
import assert from 'node:assert/strict';
import { instrumentGL } from '../../src/gpu-uploader/renderer-stats.mjs';
import { createMockGL } from './helpers.mjs';

test('instrumentGL: 3 external Three draws + 4 UI instanced draws -> uiDrawCalls === 4, externalDrawCalls === 3', () => {
  const rawGl = createMockGL();
  const gl = instrumentGL(rawGl);

  // External Three frame renders 3 draws via markExternalThreeFrame (using both facade and raw gl).
  gl.markExternalThreeFrame(() => {
    gl.drawElements(rawGl.TRIANGLES, 36, rawGl.UNSIGNED_SHORT, 0);
    rawGl.drawElements(rawGl.TRIANGLES, 12, rawGl.UNSIGNED_SHORT, 0);
    gl.drawArrays(rawGl.TRIANGLES, 0, 3);
  });

  // UI renders 4 instanced draws inside explicit ui-ir scope.
  gl.enterScope('ui-ir');
  for (let i = 0; i < 4; i += 1) {
    gl.drawArraysInstanced(rawGl.TRIANGLE_STRIP, 0, 4, 8);
  }
  gl.exitScope();

  const stats = gl.getFrameStats();
  assert.equal(stats.uiDrawCalls, 4);
  assert.equal(stats.externalDrawCalls, 3);
  assert.equal(stats.drawArraysInstanced, 4);
  assert.equal(stats.drawElements, 2);
  assert.equal(stats.drawArrays, 1);
  assert.equal(stats.uiDrawArraysInstanced, 4);
  assert.equal(stats.externalDrawArrays, 1);
  assert.equal(stats.externalDrawElements, 2);
  assert.equal(stats.drawCalls, 7);
  assert.equal(stats.glDrawCallsTotal, 7);
  assert.equal(stats.instancesDrawn, 32);
  assert.equal(stats.uiInstancesDrawn, 32);
  assert.equal(gl.getScope(), 'ui-ir', 'scope restored after frame');
});

test('instrumentGL: all four draw entry points counted separately in UI and external buckets; never only drawArrays*', () => {
  const gl = instrumentGL(createMockGL());
  gl.enterScope('audit-ui'); // audit-ui treated as UI per 03 §0.3
  gl.drawArrays(0, 0, 4);
  gl.drawArraysInstanced(0, 0, 4, 10);
  gl.drawElements(0, 6, 0, 0);
  gl.drawElementsInstanced(0, 6, 0, 0, 5);
  gl.exitScope();

  let s = gl.getFrameStats();
  assert.equal(s.drawArrays, 1);
  assert.equal(s.drawArraysInstanced, 1);
  assert.equal(s.drawElements, 1);
  assert.equal(s.drawElementsInstanced, 1);
  assert.equal(s.uiDrawCalls, 4);
  assert.equal(s.externalDrawCalls, 0);

  // Negative self-check per 03 §0.3: injecting 5 draws inside UI scope must increase UI draw count by exactly 5.
  gl.enterScope('ui-ir');
  for (let i = 0; i < 5; i += 1) gl.drawArrays(0, 0, 3);
  gl.exitScope();
  s = gl.getFrameStats();
  assert.equal(s.uiDrawCalls, 9, 'injected +5 UI draws are caught (no fake-green zero-draw)');

  gl.enterScope('game');
  gl.drawElements(0, 6, 0, 0);
  gl.drawElementsInstanced(0, 6, 0, 0, 2);
  gl.exitScope();
  s = gl.getFrameStats();
  assert.equal(s.uiDrawCalls, 9, 'game scope draws excluded from UI');
  assert.equal(s.externalDrawCalls, 2, 'game scope draws counted in external bucket');
  assert.equal(s.drawElementsInstanced, 2);
});

test('instrumentGL: method counters for state/upload/texture/clear APIs and FBO switches are exact', () => {
  const raw = createMockGL();
  const gl = instrumentGL(raw);
  const prog = { p: 1 };
  const fbA = { f: 'a' };
  const fbB = { f: 'b' };

  gl.useProgram(prog);
  gl.useProgram(prog);
  gl.bindFramebuffer(raw.FRAMEBUFFER, fbA);
  gl.bindFramebuffer(raw.FRAMEBUFFER, fbA);
  gl.bindFramebuffer(raw.FRAMEBUFFER, fbB);
  gl.bindFramebuffer(raw.FRAMEBUFFER, null);

  gl.bufferData(raw.ARRAY_BUFFER, new Float32Array(10), raw.DYNAMIC_DRAW);
  gl.bufferSubData(raw.ARRAY_BUFFER, 4, new Float32Array([1, 2]));
  gl.bufferSubData(raw.ARRAY_BUFFER, 4, new Float32Array(10), 2, 3);

  gl.texImage2D(raw.TEXTURE_2D, 0, raw.RGBA, 1, 1, 0, raw.RGBA, raw.UNSIGNED_BYTE, null);
  gl.texSubImage2D(raw.TEXTURE_2D, 0, 0, 0, 1, 1, raw.RGBA, raw.UNSIGNED_BYTE, new Uint8Array(4));
  gl.texSubImage2D(raw.TEXTURE_2D, 0, 0, 0, 1, 1, raw.RGBA, raw.UNSIGNED_BYTE, new Uint8Array(4));
  gl.clear(raw.COLOR_BUFFER_BIT | raw.STENCIL_BUFFER_BIT);
  gl.uniform4f(null, 1, 2, 3, 4);

  const s = gl.getFrameStats();
  assert.equal(s.useProgram, 2);
  assert.equal(s.programSwitches, 1);
  assert.equal(s.bindFramebuffer, 4);
  assert.equal(s.fboSwitches, 3, 'fb switches: initial(null->fbA), fbA->fbB, fbB->null; duplicate fbA skipped');
  assert.equal(s.framebufferSwitches, 3);
  assert.equal(s.bufferSubData, 2);
  assert.equal(s.bufferSubDataBytes, 8 + 12);
  assert.equal(s.bufferData, 1);
  assert.equal(s.bufferDataBytes, 40);
  assert.equal(s.texImage2D, 1);
  assert.equal(s.texSubImage2D, 2);
  assert.equal(s.clear, 1);
  assert.equal(s.uniformCalls, 1);
  assert.equal(s.methodCounts.bufferSubData, 2);
});

test('instrumentGL: enterScope/exitScope nesting, markExternalThreeFrame exception safety and return value', () => {
  const gl = instrumentGL(createMockGL());
  const result = gl.markExternalThreeFrame(() => {
    gl.drawElements(0, 6, 0, 0);
    gl.enterScope('ui-ir');
    gl.drawArrays(0, 0, 3);
    gl.exitScope();
    gl.drawElements(0, 12, 0, 0);
    return 12345;
  });
  assert.equal(result, 12345);
  assert.equal(gl.getScope(), 'ui-ir');

  assert.throws(() => {
    gl.markExternalThreeFrame(() => {
      gl.drawArrays(0, 0, 3);
      throw new Error('boom');
    });
  }, /boom/);
  assert.equal(gl.getScope(), 'ui-ir', 'scope restored even when external frame throws');

  const s = gl.getFrameStats();
  assert.equal(s.externalDrawCalls, 3, '2 draws in first external frame + 1 draw before throw in second external frame');
  assert.equal(s.uiDrawCalls, 1, 'only the draw inside nested ui-ir counts as UI');
});

test('instrumentGL: resetFrameCounters zeroes per-frame stats without breaking wrapping; getFrameStats returns detached copies', () => {
  const gl = instrumentGL(createMockGL());
  gl.drawArraysInstanced(0, 0, 4, 3);
  gl.useProgram({ p: 1 });
  const s1 = gl.getFrameStats();
  assert.equal(s1.uiDrawCalls, 1);
  s1.uiDrawCalls = 999;
  assert.equal(gl.getFrameStats().uiDrawCalls, 1, 'getFrameStats snapshot is detached');

  gl.resetFrameCounters();
  const fresh = gl.getFrameStats();
  assert.equal(fresh.uiDrawCalls, 0);
  assert.equal(fresh.externalDrawCalls, 0);
  assert.equal(fresh.drawArraysInstanced, 0);
  assert.equal(fresh.useProgram, 0);
  assert.equal(fresh.bufferSubData, 0);
  assert.equal(fresh.fboSwitches, 0);

  gl.drawArraysInstanced(0, 0, 4, 2);
  gl.markExternalThreeFrame(() => gl.drawArraysInstanced(0, 0, 4, 5));
  const s2 = gl.getFrameStats();
  assert.equal(s2.uiDrawCalls, 1);
  assert.equal(s2.externalDrawCalls, 1);
  assert.equal(s2.drawArraysInstanced, 2);
  assert.equal(s2.uiInstancesDrawn, 2);
  assert.equal(s2.externalInstancesDrawn, 5);
});

test('instrumentGL: fails closed with typed cause error when gl methods cannot be redefined', () => {
  const raw = createMockGL();
  Object.defineProperty(raw, 'drawArrays', {
    configurable: false,
    writable: false,
    value: raw.drawArrays,
  });
  assert.throws(() => instrumentGL(raw), (err) => {
    assert.equal(err.code, 'RSTATS_GL_WRAP_FAILED');
    assert.ok(err.cause instanceof TypeError);
    return true;
  });

  const raw2 = createMockGL();
  const sealedGl = new Proxy(raw2, {
    defineProperty() {
      return false;
    },
  });
  assert.throws(() => instrumentGL(sealedGl), (err) => {
    assert.equal(err.code, 'RSTATS_GL_WRAP_FAILED');
    assert.ok(err.cause instanceof TypeError);
    return true;
  });
  assert.equal(raw2.callsTo('drawArraysInstanced').length, 0);
});
