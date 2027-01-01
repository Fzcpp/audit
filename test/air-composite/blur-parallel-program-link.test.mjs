import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';

const { createCompositePrograms } = await import(srcModuleUrl('blur.mjs'));

// M885 BLURPARALLELLINK: createCompositePrograms posts all eight shader
// compiles / program links first and only then queries COMPILE_STATUS and
// LINK_STATUS, so the driver can compile and link in parallel instead of
// blocking on each program's LINK_STATUS before posting the next one.
// Failure messages, cleanup and the per-context cache are unchanged.

const PROGRAM_KEYS = ['copy', 'gaussianH', 'gaussianV', 'down', 'up', 'composite', 'groupLayer', 'shadow'];

function firstCallIndex(calls, method, pname) {
  return calls.findIndex((c) => c.method === method && c.args[1] === pname);
}

function lastCallIndex(calls, method) {
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    if (calls[i].method === method) return i;
  }
  return -1;
}

test('blur parallel link: all 8 linkProgram calls precede the first LINK_STATUS / COMPILE_STATUS query', () => {
  const env = createMockGL();
  const gl = env.gl;
  const createdShaders = [];
  const origCreateShader = gl.createShader;
  gl.createShader = function countedCreateShader(type) {
    const shader = origCreateShader.call(this, type);
    createdShaders.push(shader);
    return shader;
  };

  const programs = createCompositePrograms(gl);
  assert.ok(programs, 'programs created');
  const calls = env.calls;

  assert.equal(env.callsTo('createProgram').length, 8);
  assert.equal(env.callsTo('createShader').length, 16);
  assert.equal(env.callsTo('compileShader').length, 16);
  assert.equal(env.callsTo('attachShader').length, 16);
  assert.equal(env.callsTo('linkProgram').length, 8);

  const lastLink = lastCallIndex(calls, 'linkProgram');
  const firstLinkStatus = firstCallIndex(calls, 'getProgramParameter', GL.LINK_STATUS);
  const firstCompileStatus = firstCallIndex(calls, 'getShaderParameter', GL.COMPILE_STATUS);
  assert.ok(lastLink >= 0, 'linkProgram was issued');
  assert.ok(firstLinkStatus > lastLink, 'no LINK_STATUS query happens before all 8 programs are posted');
  assert.ok(firstCompileStatus > lastLink, 'no COMPILE_STATUS query happens before all 8 programs are posted');

  // Phase 2 checks each program sequentially, in posting order, against the
  // program and shader handles created for it.
  const linkStatusPrograms = env.callsTo('getProgramParameter')
    .filter((c) => c.args[1] === GL.LINK_STATUS)
    .map((c) => c.args[0]);
  assert.equal(linkStatusPrograms.length, 8);
  assert.deepEqual(linkStatusPrograms, Array.from(env.state.programs));
  assert.deepEqual(
    env.callsTo('getShaderParameter').map((c) => c.args[0]),
    createdShaders,
    'COMPILE_STATUS is checked against the created vertex/fragment shaders in pairs',
  );
  assert.equal(env.callsTo('getShaderParameter').length, 16);

  // All 16 shaders are released exactly once, after COMPILE_STATUS and before
  // each program's LINK_STATUS query, matching the baseline release order.
  assert.equal(env.callsTo('deleteShader').length, 16);
  assert.equal(env.state.shaders.size, 0, 'every shader handle released');
  assert.equal(env.callsTo('deleteProgram').length, 0, 'no program deleted on success');
  const deleteShaderIdx = env.calls.findIndex((c) => c.method === 'deleteShader');
  const firstDeleteLinkStatusIdx = env.calls.findIndex(
    (c) => c.method === 'getProgramParameter' && c.args[1] === GL.LINK_STATUS,
  );
  assert.ok(deleteShaderIdx > firstCompileStatus, 'shaders are released after COMPILE_STATUS checks start');
  assert.ok(deleteShaderIdx < firstDeleteLinkStatusIdx, 'the first program releases its shaders before LINK_STATUS');

  // Seed uploads run only after every LINK_STATUS check passed.
  const lastLinkStatus = lastCallIndex(calls, 'getProgramParameter');
  const firstUniformLoc = env.calls.findIndex((c) => c.method === 'getUniformLocation');
  assert.ok(firstUniformLoc > lastLinkStatus, 'seedPremultiplyDefaults runs after all LINK_STATUS checks');
  assert.deepEqual(
    env.callsTo('getUniformLocation').map((c) => c.args[1]),
    ['u_premultiply', 'u_premultiplyBg', 'u_maskPointsTex'],
  );

  // Identical shape to the baseline programs object.
  assert.deepEqual(Object.keys(programs), [...PROGRAM_KEYS, 'locations']);
  for (const key of PROGRAM_KEYS) {
    assert.equal(programs[key].__mockKind, 'program', `${key} holds a program handle`);
  }
  assert.ok(programs.locations instanceof Map, 'locations cache map present');
  assert.equal(env.state.programs.size, 8, 'all 8 programs stay alive on success');
  assert.equal(env.state.currentProgram, null, 'creation leaves the caller program restored');
  assert.deepEqual(env.errors, []);

  // Second call returns the cached singleton with zero GL traffic.
  env.clearCalls();
  const again = createCompositePrograms(gl);
  assert.equal(again, programs, 'second call returns the cached programs object');
  assert.equal(env.calls.length, 0, 'cached call issues no GL calls');
});

test('blur parallel link: LINK_STATUS failure on the 3rd program throws the baseline error and deletes every created program', () => {
  const env = createMockGL();
  const gl = env.gl;
  const origGetProgramParameter = gl.getProgramParameter;
  let linkQueries = 0;
  gl.getProgramParameter = function failingThirdLink(program, pname) {
    if (pname === GL.LINK_STATUS) {
      linkQueries += 1;
      if ((linkQueries - 1) % 8 === 2) {
        program.infoLog = 'third link failed';
        return false;
      }
    }
    return origGetProgramParameter.call(this, program, pname);
  };

  let caught = null;
  try {
    createCompositePrograms(gl);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error, 'creation throws');
  assert.equal(caught.message, 'blur: program link failed: third link failed');
  assert.equal(linkQueries, 3, 'checks stop at the first failing program');
  assert.equal(env.callsTo('linkProgram').length, 8, 'all 8 programs had been posted before any check');
  assert.equal(env.callsTo('createProgram').length, 8);
  assert.equal(env.callsTo('deleteProgram').length, 8, 'every created program (including unchecked ones) is deleted');
  assert.equal(env.callsTo('deleteShader').length, 16, 'every created shader is deleted exactly once');
  assert.equal(env.state.programs.size, 0, 'no program handle leaked');
  assert.equal(env.state.shaders.size, 0, 'no shader handle leaked');
  assert.equal(env.callsTo('getUniformLocation').length, 0, 'seed uploads never run after a link failure');
  assert.equal(env.callsTo('useProgram').length, 0, 'program binding is untouched on failure');
  assert.deepEqual(env.errors, []);

  // PROGRAM_CACHE stays empty: the next call retries creation from scratch
  // instead of returning a partial object, and throws again while the failure
  // is installed.
  let second = null;
  try {
    createCompositePrograms(gl);
  } catch (err) {
    second = err;
  }
  assert.ok(second instanceof Error, 'no cached entry after failure');
  assert.equal(second.message, 'blur: program link failed: third link failed');
  assert.equal(env.callsTo('createProgram').length, 16, 'second attempt creates a fresh batch of 8 programs');
  assert.equal(env.state.programs.size, 0, 'second failed attempt cleans up too');
  assert.equal(env.state.shaders.size, 0, 'second failed attempt releases shaders too');

  // Once the driver links again, creation succeeds and caches normally.
  gl.getProgramParameter = origGetProgramParameter;
  const programs = createCompositePrograms(gl);
  assert.ok(programs, 'creation succeeds after the transient failure clears');
  assert.equal(createCompositePrograms(gl), programs, 'successful retry is cached');
  assert.equal(env.state.programs.size, 8);
});

test('blur parallel link: shader COMPILE_STATUS failure in Phase 2 throws the baseline compile error and deletes all programs and shaders', () => {
  const env = createMockGL();
  const gl = env.gl;
  const origCompileShader = gl.compileShader;
  let compileCalls = 0;
  gl.compileShader = function failingFourthProgramFragment(shader) {
    compileCalls += 1;
    origCompileShader.call(this, shader);
    if (compileCalls === 8) {
      // 4th program ("down") fragment shader fails to compile in Phase 2.
      shader.compiled = false;
      shader.infoLog = 'bad fragment';
    }
  };

  let caught = null;
  try {
    createCompositePrograms(gl);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error, 'creation throws');
  assert.equal(caught.message, 'blur: shader compile failed: bad fragment');
  assert.equal(env.callsTo('linkProgram').length, 8, 'all 8 programs posted before checks');
  assert.equal(env.callsTo('deleteProgram').length, 8, 'all 8 programs deleted on compile failure');
  assert.equal(env.callsTo('deleteShader').length, 16, 'all 16 shaders deleted exactly once');
  assert.equal(env.state.programs.size, 0, 'no program handle leaked');
  assert.equal(env.state.shaders.size, 0, 'no shader handle leaked');
  assert.equal(env.callsTo('getUniformLocation').length, 0, 'seed uploads never run after a compile failure');

  // No cache entry: retry with a healthy compile recreates all programs.
  gl.compileShader = origCompileShader;
  const programs = createCompositePrograms(gl);
  assert.ok(programs, 'healthy retry succeeds');
  assert.equal(env.callsTo('createProgram').length, 16, 'failed attempt is not cached');
});

test('blur parallel link: context without getShaderParameter keeps optional-channel semantics and links all 8 programs', () => {
  const env = createMockGL();
  const gl = env.gl;
  delete gl.getShaderParameter;
  const programs = createCompositePrograms(gl);
  assert.ok(programs, 'programs created');
  assert.equal(env.callsTo('getShaderParameter').length, 0);
  assert.equal(env.callsTo('linkProgram').length, 8);
  assert.equal(env.callsTo('deleteShader').length, 16);
  assert.equal(env.state.programs.size, 8);
  assert.deepEqual(Object.keys(programs), [...PROGRAM_KEYS, 'locations']);
});
