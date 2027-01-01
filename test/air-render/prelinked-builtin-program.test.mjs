import test from 'node:test';
import assert from 'node:assert/strict';

import {
  startParallelProgramCompileLink,
  startParallelProgramLinkWarmup,
} from '../../src/air-render/parallel-link.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { createMockGL2 } from './mock-gl.mjs';

function createLinkMockGl({ linkOk = true } = {}) {
  const COMPLETION_STATUS_KHR = 0x91b1;
  let idSeq = 1;
  const deletedPrograms = [];
  const deletedShaders = [];
  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    LINK_STATUS: 0x8b82,
    COMPLETION_STATUS_KHR,
    linkOk,
    defaultCompletion: true,
    deletedPrograms,
    deletedShaders,
    programs: [],
    createShader(type) {
      return { id: idSeq++, kind: 'Shader', type, source: '', deleted: false };
    },
    shaderSource(shader, src) {
      shader.source = src;
    },
    compileShader(shader) {
      shader.compiled = true;
    },
    createProgram() {
      const p = { id: idSeq++, kind: 'Program', deleted: false, shaders: [] };
      gl.programs.push(p);
      return p;
    },
    attachShader(program, shader) {
      program.shaders.push(shader);
    },
    linkProgram(program) {
      program.linked = true;
    },
    getExtension(name) {
      return name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null;
    },
    getProgramParameter(program, pname) {
      if (pname === gl.LINK_STATUS) return linkOk;
      if (pname === COMPLETION_STATUS_KHR) return gl.defaultCompletion;
      return true;
    },
    deleteProgram(p) {
      if (p) {
        p.deleted = true;
        deletedPrograms.push(p);
      }
    },
    deleteShader(s) {
      if (s) {
        s.deleted = true;
        deletedShaders.push(s);
      }
    },
  };
  return gl;
}

function createManualTimers() {
  const queue = [];
  return {
    setTimeoutFn(fn, ms) {
      const entry = { fn, ms, cancelled: false };
      queue.push(entry);
      return entry;
    },
    clearTimeoutFn(id) {
      if (id && typeof id === 'object') id.cancelled = true;
    },
    // Runs the timers pending at call time once; timers scheduled by those
    // callbacks stay queued for a later flush (so repeated polls need another flush).
    flushOnce() {
      const pending = queue.splice(0, queue.length);
      for (const entry of pending) {
        if (!entry.cancelled) {
          entry.cancelled = true;
          entry.fn();
        }
      }
      return pending.length;
    },
  };
}

test('startParallelProgramCompileLink: takeProgram transfers ownership so later cancel never deletes program', async () => {
  const gl = createLinkMockGl();
  const timers = createManualTimers();
  const handle = startParallelProgramCompileLink(gl, 'void main(){ //vs', 'void main(){ //fs', {
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  assert.deepEqual(Object.keys(handle).sort(), ['cancel', 'done', 'getProgram', 'takeProgram']);
  assert.equal(handle.getProgram(), null, 'program not retained before link completes');
  timers.flushOnce();
  assert.equal(await handle.done, true);
  const program = gl.programs[0];
  assert.equal(handle.getProgram(), program, 'getProgram returns retained linked program');
  assert.equal(gl.deletedPrograms.length, 0, 'retained program is not deleted on link completion');
  assert.equal(gl.deletedShaders.length, 2, 'temporary shaders still released');

  const taken = handle.takeProgram();
  assert.equal(taken, program);
  assert.equal(handle.getProgram(), null);
  assert.equal(handle.takeProgram(), null, 'takeProgram is single-shot');

  handle.cancel();
  handle.cancel();
  assert.equal(gl.deletedPrograms.length, 0, 'cancel never deletes a transferred program');
  assert.equal(taken.deleted, false);
});

test('startParallelProgramCompileLink: cancel without takeProgram deletes retained program exactly once', async () => {
  const gl = createLinkMockGl();
  const timers = createManualTimers();
  const handle = startParallelProgramCompileLink(gl, 'vs', 'fs', {
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  timers.flushOnce();
  assert.equal(await handle.done, true);
  assert.equal(gl.deletedPrograms.length, 0);
  handle.cancel();
  handle.cancel();
  assert.equal(gl.deletedPrograms.length, 1);
  assert.equal(gl.deletedPrograms[0], gl.programs[0]);
  assert.equal(handle.getProgram(), null);
  assert.equal(handle.takeProgram(), null);
});

test('startParallelProgramCompileLink: link failure, timeout, and cancel before completion clean up and resolve false', async () => {
  const glFail = createLinkMockGl({ linkOk: false });
  const t1 = createManualTimers();
  const h1 = startParallelProgramCompileLink(glFail, 'vs', 'fs', {
    setTimeoutFn: t1.setTimeoutFn,
    clearTimeoutFn: t1.clearTimeoutFn,
  });
  t1.flushOnce();
  assert.equal(await h1.done, false);
  assert.equal(h1.takeProgram(), null);
  assert.equal(glFail.deletedPrograms.length, 1);
  assert.equal(glFail.deletedShaders.length, 2);

  const glTimeout = createLinkMockGl();
  glTimeout.defaultCompletion = false;
  const t2 = createManualTimers();
  let now = 0;
  const h2 = startParallelProgramCompileLink(glTimeout, 'vs', 'fs', {
    timeoutMs: 30,
    now: () => now,
    setTimeoutFn: t2.setTimeoutFn,
    clearTimeoutFn: t2.clearTimeoutFn,
  });
  now = 20;
  t2.flushOnce();
  now = 40;
  t2.flushOnce();
  assert.equal(await h2.done, false, 'timeout resolves false');
  assert.equal(h2.getProgram(), null);
  assert.equal(glTimeout.deletedPrograms.length, 1);
  h2.cancel();
  assert.equal(glTimeout.deletedPrograms.length, 1, 'no double delete after timeout');

  const glCancel = createLinkMockGl();
  const t3 = createManualTimers();
  const h3 = startParallelProgramCompileLink(glCancel, 'vs', 'fs', {
    setTimeoutFn: t3.setTimeoutFn,
    clearTimeoutFn: t3.clearTimeoutFn,
  });
  h3.cancel();
  assert.equal(await h3.done, false);
  assert.equal(glCancel.deletedPrograms.length, 1);
  assert.equal(glCancel.deletedShaders.length, 2);
});

test('startParallelProgramLinkWarmup keeps legacy default cleanup and handle shape', async () => {
  const gl = createLinkMockGl();
  const timers = createManualTimers();
  const handle = startParallelProgramLinkWarmup(gl, 'vs', 'fs', {
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  assert.deepEqual(Object.keys(handle).sort(), ['cancel', 'done']);
  assert.equal(handle.takeProgram, undefined);
  timers.flushOnce();
  assert.equal(await handle.done, true);
  assert.equal(gl.deletedPrograms.length, 1, 'legacy warmup deletes temporary program for cache warmup only');
  assert.equal(gl.deletedShaders.length, 2);

  const glKeep = createLinkMockGl();
  const tKeep = createManualTimers();
  const hKeep = startParallelProgramLinkWarmup(glKeep, 'vs', 'fs', {
    keepProgramOnSuccess: true,
    setTimeoutFn: tKeep.setTimeoutFn,
    clearTimeoutFn: tKeep.clearTimeoutFn,
  });
  tKeep.flushOnce();
  assert.equal(await hKeep.done, true);
  assert.equal(glKeep.deletedPrograms.length, 0);
  hKeep.cancel();
  assert.equal(glKeep.deletedPrograms.length, 1);
});

function makeRendererWith(opts) {
  const gl = createMockGL2();
  const preProgram = opts.program || gl.createProgram();
  const renderer = createWebGL2Renderer({ gl, width: 320, height: 240, dpr: 1, ...opts, program: preProgram });
  return { gl, renderer, preProgram };
}

test('renderer: prelinkedBuiltinProgram uses supplied program with zero recompile and keeps builtin clip active', () => {
  const gl = createMockGL2();
  const preProgram = gl.createProgram();
  gl.clearCallLog();
  const renderer = createWebGL2Renderer({
    gl,
    width: 320,
    height: 240,
    dpr: 1,
    program: preProgram,
    prelinkedBuiltinProgram: true,
  });
  try {
    assert.equal(renderer.program, preProgram);
    assert.equal(renderer._builtinShaderClipActive, true);
    assert.equal(renderer._ownsProgram, true, 'renderer owns prelinked program and disposes it');
    assert.equal(gl.callsOf('compileShader').length, 0, 'zero compileShader calls');
    assert.equal(gl.callsOf('createShader').length, 0, 'zero shader creation');
    assert.equal(gl.callsOf('linkProgram').length, 0, 'zero linkProgram calls');
    assert.equal(gl.callsOf('createProgram').length, 0, 'zero new program creation');
  } finally {
    renderer.dispose();
  }
  assert.ok(gl.callsOf('deleteProgram').some((args) => args[0] === preProgram), 'dispose deletes owned prelinked program');
});

test('renderer: explicit vertexShader or fragmentShader with prelinkedBuiltinProgram stays on legacy non-builtin path', () => {
  for (const extra of [{ vertexShader: 'custom vs' }, { fragmentShader: 'custom fs' }]) {
    const { gl, renderer, preProgram } = makeRendererWith({ ...extra, prelinkedBuiltinProgram: true });
    try {
      assert.equal(renderer.program, preProgram);
      assert.equal(renderer._builtinShaderClipActive, false, `${Object.keys(extra)[0]} prevents builtin clip`);
      assert.equal(renderer._ownsProgram, false, 'legacy caller-supplied program ownership unchanged');
    } finally {
      renderer.dispose();
    }
    assert.equal(gl.callsOf('compileShader').length, 0, 'supplied program still avoids compile');
  }
});

test('renderer: options.program without prelinkedBuiltinProgram preserves legacy _ownsProgram and clip flags', () => {
  const { gl, renderer, preProgram } = makeRendererWith({});
  assert.equal(renderer.program, preProgram);
  assert.equal(renderer._builtinShaderClipActive, false);
  assert.equal(renderer._ownsProgram, false, 'caller-supplied program remains caller-owned by default');
  assert.equal(gl.callsOf('compileShader').length, 0);
  renderer.dispose();
  assert.equal(gl.callsOf('deleteProgram').length, 0, 'legacy caller-owned program not deleted by dispose');
});

test('renderer: prelinkedOwnership token claimed on success and guards program deletion', () => {
  const gl = createMockGL2();
  const preProgram = gl.createProgram();
  const token = { claimed: false, deleted: false };
  const renderer = createWebGL2Renderer({
    gl,
    width: 320,
    height: 240,
    dpr: 1,
    program: preProgram,
    prelinkedBuiltinProgram: true,
    prelinkedOwnership: token,
  });
  assert.equal(token.claimed, true, 'token claimed once constructor completes');
  renderer.dispose();
  renderer.dispose();
  assert.equal(gl.callsOf('deleteProgram').filter((args) => args[0] === preProgram).length, 1);
  assert.equal(token.deleted, true);

  // Simulate caller disposing before renderer.dispose when boot still held the handle:
  // token.deleted prevents a second deleteProgram on the same program object.
  const gl2 = createMockGL2();
  const preProgram2 = gl2.createProgram();
  const token2 = { claimed: false, deleted: false };
  const r2 = createWebGL2Renderer({
    gl: gl2,
    width: 320,
    height: 240,
    dpr: 1,
    program: preProgram2,
    prelinkedBuiltinProgram: true,
    prelinkedOwnership: token2,
  });
  assert.equal(token2.claimed, true);
  token2.deleted = true;
  gl2.deleteProgram(preProgram2);
  r2.dispose();
  assert.equal(gl2.callsOf('deleteProgram').filter((args) => args[0] === preProgram2).length, 1);
});

test('renderer: constructor throwing after program assignment leaves prelinkedOwnership unclaimed', () => {
  const gl = createMockGL2();
  const preProgram = gl.createProgram();
  const token = { claimed: false, deleted: false };
  const origGetUniformLocation = gl.getUniformLocation;
  gl.getUniformLocation = () => { throw new Error('boom in uniform lookup'); };
  assert.throws(() => createWebGL2Renderer({
    gl,
    width: 320,
    height: 240,
    dpr: 1,
    program: preProgram,
    prelinkedBuiltinProgram: true,
    prelinkedOwnership: token,
  }), /boom in uniform lookup/);
  gl.getUniformLocation = origGetUniformLocation;
  assert.equal(token.claimed, false, 'failed constructor never claims ownership; caller/boot cleanup remains responsible');
  assert.equal(gl.callsOf('deleteProgram').filter((args) => args[0] === preProgram).length, 0);
});

test('renderer: prelinkedBuiltinProgram keeps shaderOnlyClip path equivalent to default builtin program', () => {
  const glDefault = createMockGL2();
  const defaultRenderer = createWebGL2Renderer({ gl: glDefault, width: 320, height: 240, dpr: 1 });
  const glPre = createMockGL2();
  const preProgram = glPre.createProgram();
  const preRenderer = createWebGL2Renderer({
    gl: glPre,
    width: 320,
    height: 240,
    dpr: 1,
    program: preProgram,
    prelinkedBuiltinProgram: true,
  });
  try {
    assert.equal(defaultRenderer._builtinShaderClipActive, true);
    assert.equal(preRenderer._builtinShaderClipActive, defaultRenderer._builtinShaderClipActive);
  } finally {
    defaultRenderer.dispose();
    preRenderer.dispose();
  }
});
