import test from 'node:test';
import assert from 'node:assert/strict';
import { createGLStateCache } from '../../src/gpu-uploader/state-cache.mjs';
import { createInstanceBufferUploader } from '../../src/gpu-uploader/buffer-uploader.mjs';
import { createMockGL } from './helpers.mjs';

test('state-cache VAO: bindVertexArray deduped, ELEMENT_ARRAY_BUFFER tracked per VAO, ARRAY_BUFFER global across VAOs', () => {
  const gl = createMockGL();
  const c = createGLStateCache(gl);
  const vao1 = { vao: 1 };
  const vao2 = { vao: 2 };
  const e0 = { eb: 0 };
  const e1 = { eb: 1 };
  const e2 = { eb: 2 };
  const ab1 = { ab: 1 };

  c.bindVertexArray(null);
  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, e0);
  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, e0);
  assert.equal(gl.callsTo('bindBuffer').length, 1);

  c.bindVertexArray(vao1);
  c.bindVertexArray(vao1);
  assert.equal(gl.callsTo('bindVertexArray').length, 2);

  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, e1);
  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, e1);
  assert.equal(gl.callsTo('bindBuffer').length, 2, 'vao1 does not inherit default VAO element binding skip');

  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, e2);
  c.bindVertexArray(vao2);
  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, e1);
  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, e1);
  assert.equal(gl.callsTo('bindBuffer').length, 4);

  gl.resetCalls();
  c.bindVertexArray(vao1);
  assert.equal(gl.callsTo('bindVertexArray').length, 1, 'switching back to vao1 re-issues bindVertexArray');
  assert.equal(gl.boundBuffers.get('element'), e2, 'real VAO switch restores vao1 element buffer e2');
  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, e2);
  assert.equal(gl.callsTo('bindBuffer').length, 0, 'cache knows vao1 already has e2 bound, avoids redundant bindBuffer');

  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, e1);
  assert.equal(gl.callsTo('bindBuffer').length, 1);

  c.bindBuffer(gl.ARRAY_BUFFER, ab1);
  c.bindVertexArray(vao2);
  gl.resetCalls();
  c.bindBuffer(gl.ARRAY_BUFFER, ab1);
  assert.equal(gl.callsTo('bindBuffer').length, 0, 'ARRAY_BUFFER binding is global, deduped across VAO switches');

  gl.resetCalls();
  gl.bindBuffer(gl.ARRAY_BUFFER, { external: true });
  gl.resetCalls();
  c.invalidateAll();
  assert.equal(c.snapshot().bindVertexArrayKnown, false);
  assert.equal(c.snapshot().bindVertexArray, null);
  assert.deepEqual(c.snapshot().bindBuffer, {});

  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, e1);
  assert.equal(gl.callsTo('bindBuffer').length, 1, 'after invalidateAll element buffer bind is not falsely skipped');
});

test('state-cache VAO: vertexAttribPointer cache keyed by VAO and bound ARRAY_BUFFER handle', () => {
  const gl = createMockGL();
  const c = createGLStateCache(gl);
  const vao1 = { vao: 1 };
  const b1 = { buf: 'b1' };
  const b2 = { buf: 'b2' };

  c.bindVertexArray(null);
  c.bindBuffer(gl.ARRAY_BUFFER, b1);
  c.vertexAttribPointer(0, 4, gl.FLOAT, false, 64, 0);
  c.vertexAttribPointer(0, 4, gl.FLOAT, false, 64, 0);
  assert.equal(gl.callsTo('vertexAttribPointer').length, 1, 'identical attrib pointer with same ARRAY_BUFFER skipped');

  c.bindBuffer(gl.ARRAY_BUFFER, b2);
  c.vertexAttribPointer(0, 4, gl.FLOAT, false, 64, 0);
  assert.equal(gl.callsTo('vertexAttribPointer').length, 2, 'same args after ARRAY_BUFFER change MUST re-issue vertexAttribPointer');

  c.bindBuffer(gl.ARRAY_BUFFER, b1);
  c.bindVertexArray(vao1);
  c.vertexAttribPointer(0, 4, gl.FLOAT, false, 64, 0);
  c.vertexAttribPointer(0, 4, gl.FLOAT, false, 64, 0);
  assert.equal(gl.callsTo('vertexAttribPointer').length, 3, 'vao1 gets its own pointer to b1, repeat skipped');

  c.bindBuffer(gl.ARRAY_BUFFER, b2);
  c.vertexAttribPointer(0, 4, gl.FLOAT, false, 64, 0);
  assert.equal(gl.callsTo('vertexAttribPointer').length, 4);

  gl.resetCalls();
  c.bindVertexArray(null);
  assert.equal(gl.callsTo('bindVertexArray').length, 1);
  gl.resetCalls();
  c.vertexAttribPointer(0, 4, gl.FLOAT, false, 64, 0);
  assert.equal(gl.callsTo('vertexAttribPointer').length, 0, 'default VAO attrib 0 already points to b2 -> skipped');

  c.bindBuffer(gl.ARRAY_BUFFER, b1);
  c.vertexAttribPointer(0, 4, gl.FLOAT, false, 64, 0);
  assert.equal(gl.callsTo('vertexAttribPointer').length, 1);

  c.invalidateAll();
  gl.resetCalls();
  c.vertexAttribPointer(0, 4, gl.FLOAT, false, 64, 0);
  assert.equal(gl.callsTo('vertexAttribPointer').length, 1, 'invalidateAll clears attrib pointer cache');
});

test('state-cache VAO: enableVertexAttribArray / disableVertexAttribArray deduped per VAO', () => {
  const gl = createMockGL();
  const c = createGLStateCache(gl);
  const vao1 = { vao: 1 };

  c.bindVertexArray(null);
  c.enableVertexAttribArray(3);
  c.enableVertexAttribArray(3);
  assert.equal(gl.callsTo('enableVertexAttribArray').length, 1);

  c.bindVertexArray(vao1);
  c.enableVertexAttribArray(3);
  c.enableVertexAttribArray(3);
  assert.equal(gl.callsTo('enableVertexAttribArray').length, 2, 'enable state is per-VAO');

  c.disableVertexAttribArray(3);
  c.disableVertexAttribArray(3);
  assert.equal(gl.callsTo('disableVertexAttribArray').length, 1);

  c.bindVertexArray(null);
  c.enableVertexAttribArray(3);
  assert.equal(gl.callsTo('enableVertexAttribArray').length, 2, 'default VAO still has attrib 3 enabled');

  c.invalidateAll();
  c.enableVertexAttribArray(3);
  assert.equal(gl.callsTo('enableVertexAttribArray').length, 3, 'after invalidateAll enable re-issued');
});

test('VBO growth reuses WebGLBuffer handles so VAO vertexAttribPointer bindings stay valid across bufferData', () => {
  const gl = createMockGL();
  const cache = createGLStateCache(gl);
  const vao = { myVao: true };
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 4,
    strideBytes: 64,
    stateCache: cache,
  });

  cache.bindVertexArray(vao);
  cache.bindBuffer(gl.ARRAY_BUFFER, uploader.buffer);
  cache.vertexAttribPointer(0, 4, gl.FLOAT, false, 64, 0);
  cache.vertexAttribPointer(1, 4, gl.FLOAT, false, 64, 32);
  cache.enableVertexAttribArray(0);
  cache.enableVertexAttribArray(1);

  const instHandle = uploader.buffer;
  const orderHandleBefore = (() => {
    uploader.setOrderIndex(new Uint32Array([0, 1, 2, 3]));
    return uploader.orderBuffer;
  })();

  for (let round = 1; round <= 4; round += 1) {
    uploader.writeInstance(round * 20, new Float32Array([round, round + 1, round + 2, round + 3]), 0, 16);
    uploader.flushUploads();
    uploader.setOrderIndex(Uint32Array.from({ length: round * 30 }, (_, i) => i + round));
  }

  assert.equal(uploader.buffer, instHandle, 'instance VBO handle reused across 4 growths');
  assert.equal(uploader.orderBuffer, orderHandleBefore, 'order VBO handle reused across growths');
  assert.equal(gl.callsTo('createBuffer').length, 2, 'exactly 2 WebGLBuffer objects created in total (instance + order)');

  const attrib0 = gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING);
  const attrib1 = gl.getVertexAttrib(1, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING);
  assert.equal(attrib0, instHandle, 'VAO attrib 0 still bound to the same WebGLBuffer object');
  assert.equal(attrib1, instHandle, 'VAO attrib 1 still bound to the same WebGLBuffer object');
  assert.equal(uploader.buffer.gpuBytes.length, uploader.byteLength);
});

test('state-cache VAO R1 P2-1: UNKNOWN currentVao never dedupes or pollutes default/vao1 element buffer buckets', () => {
  const gl = createMockGL();
  const c = createGLStateCache(gl);
  const vao1 = { vao: 1 };
  const elemDefault = { eb: 'default' };
  const elemVao1 = { eb: 'vao1' };
  const elemTarget = { eb: 'target' };
  const elemOther = { eb: 'other' };

  c.bindVertexArray(null);
  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elemDefault);
  c.bindVertexArray(vao1);
  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elemVao1);
  c.invalidateAll();

  assert.equal(gl.boundVertexArray, vao1, 'raw GL still has vao1 bound after invalidateAll');
  assert.equal(c.snapshot().bindVertexArrayKnown, false);
  assert.equal(c.snapshot().bindVertexArray, null);

  gl.resetCalls();
  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elemTarget);
  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elemTarget);
  assert.equal(gl.callsTo('bindBuffer').length, 2, 'UNKNOWN VAO never skips ELEMENT_ARRAY_BUFFER binds');
  assert.equal(gl.boundBuffers.get('element'), elemTarget);
  assert.equal(c.snapshot().bindBuffer[String(gl.ELEMENT_ARRAY_BUFFER)], undefined, 'UNKNOWN VAO element binding is not reported as known');

  c.bindVertexArray(null);
  assert.equal(gl.boundBuffers.get('element'), elemDefault, 'real default VAO still has elemDefault bound');
  gl.resetCalls();
  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elemTarget);
  assert.equal(gl.callsTo('bindBuffer').length, 1, 'switching to default VAO re-issues bindBuffer instead of skipping');
  assert.equal(gl.boundBuffers.get('element'), elemTarget);

  // Second pass: populate real buckets after invalidateAll, then go UNKNOWN again and verify vao1/null buckets are untouched.
  c.bindVertexArray(vao1);
  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elemVao1);
  c.bindVertexArray(null);
  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elemDefault);
  c.invalidateAll();

  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elemOther);
  c.bindVertexArray(vao1);
  assert.equal(gl.boundBuffers.get('element'), elemVao1, 'switching back to vao1 restores vao1 element binding in GL');
  gl.resetCalls();
  c.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elemOther);
  assert.equal(gl.callsTo('bindBuffer').length, 1, 'vao1 cache was not polluted by UNKNOWN-period writes');
  assert.equal(gl.boundBuffers.get('element'), elemOther);

  // Fresh cache that never called bindVertexArray at all is also UNKNOWN.
  const gl2 = createMockGL();
  const fresh = createGLStateCache(gl2);
  fresh.bindBuffer(gl2.ELEMENT_ARRAY_BUFFER, elemDefault);
  fresh.bindBuffer(gl2.ELEMENT_ARRAY_BUFFER, elemDefault);
  assert.equal(gl2.callsTo('bindBuffer').length, 2);
  assert.deepEqual(fresh.snapshot().bindBuffer, {});
});

test('state-cache VAO R1 P2-1: UNKNOWN currentVao never dedupes or pollutes vertexAttribPointer/enable/disable', () => {
  const gl = createMockGL();
  const c = createGLStateCache(gl);
  const vao1 = { vao: 1 };
  const bOld = { buf: 'old' };
  const bNew = { buf: 'new' };

  c.bindVertexArray(null);
  c.bindBuffer(gl.ARRAY_BUFFER, bOld);
  c.vertexAttribPointer(0, 4, gl.FLOAT, false, 64, 0);
  c.disableVertexAttribArray(1);

  c.bindVertexArray(vao1);
  c.bindBuffer(gl.ARRAY_BUFFER, bOld);
  c.vertexAttribPointer(0, 4, gl.FLOAT, false, 64, 0);
  c.enableVertexAttribArray(1);
  c.invalidateAll();

  c.bindBuffer(gl.ARRAY_BUFFER, bNew);
  c.vertexAttribPointer(0, 4, gl.FLOAT, false, 64, 0);
  c.vertexAttribPointer(0, 4, gl.FLOAT, false, 64, 0);
  c.disableVertexAttribArray(1);
  c.disableVertexAttribArray(1);
  c.enableVertexAttribArray(2);
  c.enableVertexAttribArray(2);

  assert.equal(gl.callsTo('vertexAttribPointer').length, 4, 'UNKNOWN VAO issues every vertexAttribPointer');
  assert.equal(gl.callsTo('disableVertexAttribArray').length, 3, 'UNKNOWN VAO issues every disableVertexAttribArray');
  assert.equal(gl.callsTo('enableVertexAttribArray').length, 3, 'UNKNOWN VAO issues every enableVertexAttribArray');

  c.bindVertexArray(null);
  assert.equal(gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING), bOld, 'default VAO attrib 0 still points to bOld');
  gl.resetCalls();
  c.vertexAttribPointer(0, 4, gl.FLOAT, false, 64, 0);
  assert.equal(gl.callsTo('vertexAttribPointer').length, 1, 'default VAO vertexAttribPointer re-issued after bindVertexArray(null)');
  assert.equal(gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING), bNew);
  c.vertexAttribPointer(0, 4, gl.FLOAT, false, 64, 0);
  assert.equal(gl.callsTo('vertexAttribPointer').length, 1, 'once currentVao is known (null), repeat is deduped again');

  gl.resetCalls();
  c.enableVertexAttribArray(1);
  assert.equal(gl.callsTo('enableVertexAttribArray').length, 1, 'default VAO enableVertexAttribArray re-issued, not skipped from UNKNOWN writes');
  c.enableVertexAttribArray(1);
  assert.equal(gl.callsTo('enableVertexAttribArray').length, 1);

  c.disableVertexAttribArray(1);
  c.disableVertexAttribArray(1);
  assert.equal(gl.callsTo('disableVertexAttribArray').length, 1, 'disable dedupes within known default VAO bucket');

  // Verify vao1 bucket was not polluted by UNKNOWN-period attrib writes either.
  c.bindVertexArray(vao1);
  assert.equal(gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING), bNew, 'vao1 attrib 0 was changed during UNKNOWN period');
  gl.resetCalls();
  c.bindBuffer(gl.ARRAY_BUFFER, bOld);
  c.vertexAttribPointer(0, 4, gl.FLOAT, false, 64, 0);
  assert.equal(gl.callsTo('vertexAttribPointer').length, 1, 'vao1 attrib pointer cache reflects pre-invalidate knowledge only, re-issues after invalidateAll');
});
