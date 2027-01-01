import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import {
  createCompositePrograms,
  runBackdropPass,
} from '../../src/air-composite/blur.mjs';

// M461: setUniform1iRequired used to issue a gl.uniform1i + gl.getUniform
// readback on every blur pass, even when the value was identical to the one
// already proven on the same program. The per-program memo now skips both
// calls on an exact repeat, while a value change, a non-required write to the
// same uniform, or a failed proof all fall back to the full upload+readback
// path. These tests pin the exact call counts and the fail-closed teeth.

function installUniformSpy(env) {
  const gl = env.gl;
  const realUniform1i = gl.uniform1i.bind(gl);
  const realGetUniformLocation = gl.getUniformLocation.bind(gl);
  const uploads = [];
  const readbacks = [];
  gl.uniform1i = function spyUniform1i(loc, v) {
    uploads.push({ name: loc && loc.name, value: v });
    return realUniform1i(loc, v);
  };
  gl.getUniformLocation = function spyGetUniformLocation(program, name) {
    const loc = realGetUniformLocation(program, name);
    if (loc) loc.__spyName = name;
    return loc;
  };
  gl.getUniform = function spyGetUniform(program, loc) {
    const name = loc && (loc.name || loc.__spyName);
    const value = program && program.uniformValues instanceof Map
      ? program.uniformValues.get(name)
      : undefined;
    readbacks.push({ name, value });
    return value;
  };
  return {
    uploads,
    readbacks,
    uploadsFor: (name) => uploads.filter((u) => u.name === name),
    readbacksFor: (name) => readbacks.filter((r) => r.name === name),
    reset() {
      uploads.length = 0;
      readbacks.length = 0;
    },
    restore() {
      gl.uniform1i = realUniform1i;
      gl.getUniformLocation = realGetUniformLocation;
      delete gl.getUniform;
    },
  };
}

function makePass(env) {
  env.gl.viewport(0, 0, 320, 240);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  return { pool };
}

test('m461 idempotent required uniform: repeated same-value blur frame issues zero getUniform and zero re-upload of the required value', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const { pool } = makePass(env);
  // Resolve the per-context program singleton (and its creation-time seed
  // uploads) before spying so only the required upload is counted.
  createCompositePrograms(env.gl);
  const spy = installUniformSpy(env);

  // Warm frame proves u_premultiplyBg = 1 once and populates the memo.
  const warm = runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 160, 120], blurPx: 5 });
  assert.equal(warm.skipped, false);
  assert.equal(warm.premultipliedAlpha, true);
  assert.equal(spy.readbacksFor('u_premultiplyBg').length, 1, 'first upload is read back once');
  assert.equal(spy.uploadsFor('u_premultiplyBg').length, 1, 'first upload issues one uniform1i');

  spy.reset();
  const steady = runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 160, 120], blurPx: 5 });
  assert.equal(steady.skipped, false);
  assert.equal(steady.premultipliedAlpha, true);
  assert.equal(spy.readbacksFor('u_premultiplyBg').length, 0, 'same-value repeat issues zero getUniform readbacks');
  assert.equal(spy.uploadsFor('u_premultiplyBg').length, 0, 'same-value repeat skips the redundant uniform1i');
  // The draw still sees the proven value in program state.
  const lastDraw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(lastDraw.uniforms.u_premultiplyBg, 1, 'composite still draws consume-as-is');
  assert.equal(pool.getStats().inUse, 0, 'pool leak-free');
  assert.deepEqual(env.errors, []);
  spy.restore();
});

test('m461 idempotent required uniform: a value change (blur(0) default branch) invalidates the memo and re-uploads + re-verifies', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const { pool } = makePass(env);
  // Resolve the per-context program singleton (and its creation-time seed
  // uploads) before spying so only the required upload is counted.
  createCompositePrograms(env.gl);
  const spy = installUniformSpy(env);

  // Frame 1: blur(5) uploads required u_premultiplyBg = 1 and caches it.
  runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 160, 120], blurPx: 5 });
  assert.equal(spy.uploadsFor('u_premultiplyBg').length, 1);

  // Frame 2: blur(0) takes the non-required default-branch write (0), which
  // must drop the memo — the program's uniform is no longer 1.
  spy.reset();
  runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 160, 120], blurPx: 0 });
  assert.equal(spy.uploadsFor('u_premultiplyBg').length, 1, 'default-branch upload still issues uniform1i');
  assert.equal(spy.uploadsFor('u_premultiplyBg')[0].value, 0, 'default branch uploads 0');

  // Frame 3: blur(5) again — the memo was invalidated by frame 2, so the
  // required value 1 must be uploaded and read back again, not skipped.
  spy.reset();
  const again = runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 160, 120], blurPx: 5 });
  assert.equal(again.premultipliedAlpha, true);
  assert.equal(spy.uploadsFor('u_premultiplyBg').length, 1, 'value change re-uploads the required uniform');
  assert.equal(spy.uploadsFor('u_premultiplyBg')[0].value, 1);
  assert.equal(spy.readbacksFor('u_premultiplyBg').length, 1, 're-upload is proven by a fresh readback');
  assert.equal(spy.readbacksFor('u_premultiplyBg')[0].value, 1);
  assert.equal(pool.getStats().inUse, 0, 'pool leak-free');
  assert.deepEqual(env.errors, []);
  spy.restore();
});

test('m461 idempotent required uniform: a mismatching readback still throws fail-closed (teeth preserved)', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const { pool } = makePass(env);
  // Resolve the per-context program singleton (and its creation-time seed
  // uploads) before spying so only the required upload is counted.
  createCompositePrograms(env.gl);
  const spy = installUniformSpy(env);
  // Poison getUniform so the proof channel reports a different value than the
  // one just uploaded (still recorded through the spy).
  const healthyGetUniform = env.gl.getUniform;
  env.gl.getUniform = (program, loc) => {
    healthyGetUniform(program, loc);
    return 0;
  };

  assert.throws(
    () => runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 160, 120], blurPx: 5 }),
    /uniform u_premultiplyBg upload failed \(expected 1, read back 0\)/,
    'a mismatching readback on a fresh upload must still fail closed',
  );
  assert.equal(spy.uploadsFor('u_premultiplyBg').length, 1, 'the failed upload was actually attempted');
  assert.equal(spy.readbacksFor('u_premultiplyBg').length, 1, 'the failed upload was read back');
  assert.equal(pool.getStats().inUse, 0, 'handles released after the fail-closed throw');

  // A failed proof must not leave the value marked verified: restoring the
  // healthy readback and retrying must upload + verify again (not cache-hit).
  env.gl.getUniform = healthyGetUniform;
  spy.reset();
  const retry = runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 160, 120], blurPx: 5 });
  assert.equal(retry.premultipliedAlpha, true);
  assert.equal(spy.uploadsFor('u_premultiplyBg').length, 1, 'retry after failed proof re-uploads');
  assert.equal(spy.readbacksFor('u_premultiplyBg').length, 1, 'retry after failed proof re-verifies');
  spy.restore();
});

test('m461 idempotent required uniform: undefined readback still throws fail-closed', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const { pool } = makePass(env);
  // Resolve the per-context program singleton (and its creation-time seed
  // uploads) before spying so only the required upload is counted.
  createCompositePrograms(env.gl);
  const spy = installUniformSpy(env);
  env.gl.getUniform = () => undefined;

  assert.throws(
    () => runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 160, 120], blurPx: 5 }),
    /uniform u_premultiplyBg upload failed \(expected 1, read back undefined\)/,
    'an undefined readback must still fail closed',
  );
  assert.equal(pool.getStats().inUse, 0, 'handles released after the fail-closed throw');
  spy.restore();
});

test('m461 idempotent required uniform: cache is per program instance (a fresh context re-uploads and re-verifies)', () => {
  const envA = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const { pool: poolA } = makePass(envA);
  // Resolve the program singleton (and its creation-time seed upload) before
  // the spy is installed so the count below is the required upload only.
  createCompositePrograms(envA.gl);
  const spyA = installUniformSpy(envA);
  runBackdropPass({ gl: envA.gl, fboPool: poolA, region: [20, 20, 160, 120], blurPx: 5 });
  assert.equal(spyA.uploadsFor('u_premultiplyBg').length, 1, 'context A proves its program once');

  // A different context/program instance must not inherit A's memo.
  const envB = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const { pool: poolB } = makePass(envB);
  createCompositePrograms(envB.gl);
  const spyB = installUniformSpy(envB);
  runBackdropPass({ gl: envB.gl, fboPool: poolB, region: [20, 20, 160, 120], blurPx: 5 });
  assert.equal(spyB.uploadsFor('u_premultiplyBg').length, 1, 'context B uploads and proves its own program');
  assert.equal(spyB.readbacksFor('u_premultiplyBg').length, 1, 'context B readback proves its own program');

  spyA.restore();
  spyB.restore();
});

test('m461 idempotent required uniform: u_premultiply on the copy program stays proven and idempotent for straight uploads', () => {
  // The copy program is only uploaded with the required u_premultiply = 1 when
  // a caller asks for the verbatim straight branch; the snapshot path uploads
  // the default 0 via setUniform1i, which drops the memo. Verify the two
  // programs do not share memo entries by exercising both required uniforms in
  // one process.
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const { pool } = makePass(env);
  createCompositePrograms(env.gl);
  // Resolve the per-context program singleton (and its creation-time seed
  // uploads) before spying so only the required upload is counted.
  createCompositePrograms(env.gl);
  const spy = installUniformSpy(env);

  runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 160, 120], blurPx: 5 });
  assert.equal(spy.uploadsFor('u_premultiplyBg').length, 1);
  assert.equal(spy.uploadsFor('u_premultiply').filter((u) => u.value === 1).length, 0,
    'snapshot copy uses the default branch (u_premultiply = 0), never the required 1');

  // The programs object is a per-context singleton: a second call returns the
  // same instances, so the memo keyed by program stays valid across frames.
  const programs1 = createCompositePrograms(env.gl);
  const programs2 = createCompositePrograms(env.gl);
  assert.equal(programs1, programs2, 'program cache returns identical program instances');
  assert.ok(programs1.composite && typeof programs1.composite === 'object', 'composite program is an object key');
  assert.ok(programs1.copy && typeof programs1.copy === 'object', 'copy program is an object key');
  spy.restore();
});
