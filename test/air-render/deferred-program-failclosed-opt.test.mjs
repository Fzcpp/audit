// M1151 (ADR-037): DEFERREDFAILCLOSED — deferred builtin program handle in
// src/air-render/renderer.mjs has a single-handle lifecycle with zero compile fallback:
//   1) Normal 'pending' within DEFERRED_LINK_TIMEOUT_MS (15000ms): non-blocking skip
//      returning `{ instanceCount, drawCalls: 0, deferredProgramPending: true }` from
//      drawPlan (satisfying assertDrawResult without touching getUniformLocation /
//      useProgram / draw), then materializing the EXACT SAME handle's program once ready.
//   2) linkState 'failed' or ready handle yielding no program / throwing in takeProgram:
//      cancel/cleanup once (ownership-aware via isProgramTransferred), release handle,
//      and throw typed DeferredProgramError (`PROGRAM_LINK_FAILED` / `PROGRAM_TAKE_FAILED`)
//      — NEVER calling compileShaderProgram or linkProgram again. Failure is sticky so
//      later frames cannot proceed with a null program, and dispose never double-cancels.
//   3) Pending past 15000ms budget: timeout guard throws typed `PROGRAM_LINK_TIMEOUT`
//      and cancels once — NEVER recompiles synchronously.
// Includes fixed 40-hex BASE_SHA source checks, sha256 body pins, and source-mutation
// negatives proving fallback-on-failure and cancel-without-fail mutations turn RED.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { createMockGL2 } from './mock-gl.mjs';

const BASE_SHA = '83beec11e242087dfedd7d91367e2ef024e801d9';
const MATERIALIZE_BODY_SHA256 = 'd6a528aed479a17a8d5f814e5b7faaefd3215415bfd9179348410aa06194c8c0';
const LINK_STATE_BODY_SHA256 = '40a74e9b18d42acd8552221fd9b85ccb25262747bbe889e276066a95b6728cdb';
const RENDERER_REL = 'src/air-render/renderer.mjs';
const WORKTREE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const RENDERER_FILE = path.join(WORKTREE_ROOT, 'src', 'air-render', 'renderer.mjs');
const RENDERER_DIR = path.dirname(RENDERER_FILE);
const PARALLEL_LINK_INTERNAL = Symbol.for('air.parallelLink.internal');
const DEFERRED_HANDLE_KEY = Symbol.for('air.renderer.deferredProgramHandle');
const COMPLETION_STATUS_KHR = 0x91b1;

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sliceBetween(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker);
  assert.notEqual(start, -1, `start marker found: ${startMarker}`);
  const end = text.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `end marker found after start: ${endMarker}`);
  return text.slice(start, end);
}

const tempDirs = [];
test.after(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

async function loadMutantRenderer(mutateFn, label, tag) {
  const src = readFileSync(RENDERER_FILE, 'utf8');
  const fnStart = src.indexOf('function materializeDeferredBuiltinProgram(self) {');
  const fnEnd = src.indexOf('function deferredDrawPendingSkipResult(', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, 'materializeDeferredBuiltinProgram slice located');
  const body = src.slice(fnStart, fnEnd);
  const mutated = mutateFn(body);
  assert.notEqual(mutated, body, `${label}: mutation anchor matched`);
  const fullSource = src.slice(0, fnStart) + mutated + src.slice(fnEnd);
  const rewritten = fullSource.replace(/((?:from|import)\s*['"])(\.[^'"]+)(['"])/g, (_m, pre, rel, post) => {
    const abs = path.resolve(RENDERER_DIR, rel);
    return `${pre}${pathToFileURL(abs).href}${post}`;
  });
  const dir = mkdtempSync(path.join(tmpdir(), `m1151-fc-${tag}-`));
  tempDirs.push(dir);
  const file = path.join(dir, 'renderer-mut.mjs');
  writeFileSync(file, rewritten, 'utf8');
  return import(pathToFileURL(file).href);
}

function makeMockHandle({ linkState = 'pending', program = null, transferred = false, throwOnTake = null } = {}) {
  const state = { linkState, program, transferred };
  const counts = { cancel: 0, takeProgram: 0, deleteProgramFromCancel: 0 };
  const handle = {
    done: Promise.resolve(false),
    getProgram() { return state.program; },
    takeProgram() {
      counts.takeProgram += 1;
      if (throwOnTake) throw throwOnTake;
      const p = state.program;
      if (p) {
        state.program = null;
        state.transferred = true;
      }
      return p;
    },
    cancel() {
      counts.cancel += 1;
      if (state.transferred) return;
      if (state.program) {
        state.program = null;
        counts.deleteProgramFromCancel += 1;
      }
      state.linkState = state.linkState === 'ready' ? 'ready' : 'failed';
    },
  };
  handle[PARALLEL_LINK_INTERNAL] = Object.freeze({
    linkState: () => state.linkState,
    isDoneSettled: () => state.linkState === 'ready' || state.linkState === 'failed',
    isProgramTransferred: () => state.transferred,
    takePendingProgram: () => handle.takeProgram(),
  });
  return { handle, state, counts };
}

function drawOneQuad(renderer) {
  const buffer = new Float32Array(44);
  const result = renderer.drawPlan({ count: 1, instanceCount: 1, instances: buffer }, { instanceCount: 1, buffer, strideFloats: 44 });
  return result;
}

function assertZeroCompileOrLink(gl, label) {
  assert.equal(gl.callsOf('compileShader').length, 0, `${label}: zero compileShader fallback calls`);
  assert.equal(gl.callsOf('linkProgram').length, 0, `${label}: zero linkProgram fallback calls`);
  assert.equal(gl.callsOf('createProgram').length, 0, `${label}: zero createProgram fallback calls`);
  assert.equal(gl.callsOf('getUniformLocation').length, 0, `${label}: zero getUniformLocation calls on failed/pending program`);
}

test('M1151 oracle integrity: fixed 40-hex BASE_SHA, sha256 body pins, prototype/export/arities unchanged, LF pure ESM hygiene', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const src = readFileSync(RENDERER_FILE, 'utf8');
  const materializeBody = sliceBetween(src, 'function materializeDeferredBuiltinProgram(self) {', '\nfunction deferredDrawPendingSkipResult(');
  const linkStateBody = sliceBetween(src, 'function getDeferredLinkState(self) {', '\nfunction materializeDeferredBuiltinProgram(');
  assert.equal(sha256Hex(materializeBody), MATERIALIZE_BODY_SHA256, 'materializeDeferredBuiltinProgram body sha256 pin matches');
  assert.equal(sha256Hex(linkStateBody), LINK_STATE_BODY_SHA256, 'getDeferredLinkState body sha256 pin matches');
  assert.equal(src.includes('\r'), false, 'renderer.mjs uses pure LF');
  assert.equal(/from\s+['"]node:/.test(src), false, 'renderer.mjs has zero node: imports');
  assert.equal(/\beval\s*\(|new\s+Function\s*\(/.test(src), false, 'renderer.mjs uses no eval / new Function');
  assert.equal(src.includes('TextEncoder') || src.includes('TextDecoder'), false, 'renderer.mjs uses no TextEncoder/TextDecoder');

  assert.equal(materializeBody.includes('compileShaderProgram('), false, 'materialize body contains zero compileShaderProgram');
  assert.equal(linkStateBody.includes('compileShaderProgram('), false, 'getDeferredLinkState contains zero compileShaderProgram');
  assert.equal(createWebGL2Renderer.length, 1, 'createWebGL2Renderer fn.length unchanged');

  const baselineSrc = execFileSync('git', ['show', `${BASE_SHA}:${RENDERER_REL}`], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const baseMaterialize = sliceBetween(baselineSrc, 'function materializeDeferredBuiltinProgram(self) {', '\nfunction deferredDrawPendingSkipResult(');
  assert.ok(baseMaterialize.includes('compileShaderProgram(self.gl, MAIN_VERTEX_SHADER, MAIN_FRAGMENT_SHADER)'), 'BASE_SHA baseline materialize had sync compileShaderProgram fallback');
  assert.equal(baseMaterialize.includes('DEFERRED_LINK_TIMEOUT_MS'), false, 'BASE_SHA timeout threshold lives in getDeferredLinkState');
  assert.ok(baselineSrc.includes('const DEFERRED_LINK_TIMEOUT_MS = 5000;'), 'BASE_SHA had 5000ms budget');
  assert.throws(() => {
    assert.equal(baseMaterialize.includes('compileShaderProgram('), false, 'negative oracle: BASE_SHA must fail zero-fallback-compile assertion');
  }, assert.AssertionError);
});

test('M1151 (a) fail-closed: linkState failed throws typed PROGRAM_LINK_FAILED, cancels once, zero compileShaderProgram fallback, sticky across frames and dispose', () => {
  const gl = createMockGL2({});
  const mock = makeMockHandle({ linkState: 'failed', program: { fake: true } });
  const renderer = createWebGL2Renderer({ gl, width: 64, height: 64, [DEFERRED_HANDLE_KEY]: mock.handle });
  assert.equal(renderer.program, null, 'deferred constructor does not materialize synchronously');

  assert.throws(() => drawOneQuad(renderer), (err) => {
    assert.equal(err.name, 'DeferredProgramError');
    assert.equal(err.code, 'PROGRAM_LINK_FAILED');
    assert.match(err.message, /no fallback compile/);
    return true;
  });
  assert.equal(mock.counts.cancel, 1, 'failed handle cancelled exactly once');
  assert.equal(mock.counts.deleteProgramFromCancel, 1, 'unclaimed failed program cleaned once via cancel');
  assert.equal(renderer._deferredProgramHandle, null, 'handle released after failure');
  assert.equal(renderer.program, null, 'no fallback program assigned');

  assert.throws(() => renderer.beginFrame(), (err) => err && err.code === 'PROGRAM_LINK_FAILED', 'beginFrame rethrows sticky typed failure');
  assert.throws(() => drawOneQuad(renderer), (err) => err && err.code === 'PROGRAM_LINK_FAILED', 'subsequent drawPlan rethrows sticky typed failure');
  assert.equal(mock.counts.cancel, 1, 'repeated failures never cancel a second time');

  renderer.dispose();
  renderer.dispose();
  assert.equal(mock.counts.cancel, 1, 'dispose after failure never double-cancels');
  assertZeroCompileOrLink(gl, 'failed linkState lifecycle');
});

test('M1151 (b) fail-closed: timeout past 15000ms budget throws typed PROGRAM_LINK_TIMEOUT, cancels once, zero recompile, dispose does not double-cancel', () => {
  const gl = createMockGL2({});
  const mock = makeMockHandle({ linkState: 'pending', program: { pendingProgram: true } });
  const renderer = createWebGL2Renderer({ gl, width: 64, height: 64, [DEFERRED_HANDLE_KEY]: mock.handle });

  const withinBudget = drawOneQuad(renderer);
  assert.equal(withinBudget.deferredProgramPending, true);
  assert.equal(mock.counts.cancel, 0, 'pending within budget never cancels handle');

  renderer._deferredProgramStartedAtMs = Date.now() - 15001;
  assert.throws(() => drawOneQuad(renderer), (err) => {
    assert.equal(err.name, 'DeferredProgramError');
    assert.equal(err.code, 'PROGRAM_LINK_TIMEOUT');
    assert.match(err.message, /15000ms/);
    return true;
  });
  assert.equal(mock.counts.cancel, 1, 'timed-out handle cancelled exactly once');
  assert.equal(renderer.program, null, 'timeout never assigns fallback program');
  assert.equal(renderer._deferredProgramHandle, null);

  renderer._deferredProgramStartedAtMs = Date.now() - 15001;
  assert.throws(() => renderer.beginFrame(), (err) => err && err.code === 'PROGRAM_LINK_TIMEOUT', 'timeout stays sticky on beginFrame');
  assert.equal(mock.counts.cancel, 1, 'sticky timeout does not cancel again');
  renderer.dispose();
  assert.equal(mock.counts.cancel, 1, 'dispose after timeout never double-cancels');
  assertZeroCompileOrLink(gl, 'timeout lifecycle');
});

test('M1151 (c) fail-closed: ready handle yielding null or throwing in takeProgram fails closed with typed error and cause, single cancel, zero compile fallback', () => {
  {
    const gl = createMockGL2({});
    const mock = makeMockHandle({ linkState: 'ready', program: null });
    const renderer = createWebGL2Renderer({ gl, width: 64, height: 64, [DEFERRED_HANDLE_KEY]: mock.handle });
    assert.throws(() => renderer.beginFrame(), (err) => err && err.name === 'DeferredProgramError' && err.code === 'PROGRAM_LINK_FAILED');
    assert.equal(mock.counts.cancel, 1, 'null-producing handle cancelled once');
    renderer.dispose();
    assert.equal(mock.counts.cancel, 1);
    assertZeroCompileOrLink(gl, 'ready-null handle');
  }
  {
    const gl = createMockGL2({});
    const cause = new Error('driver takeProgram boom');
    const mock = makeMockHandle({ linkState: 'ready', program: { retained: true }, throwOnTake: cause });
    const renderer = createWebGL2Renderer({ gl, width: 64, height: 64, [DEFERRED_HANDLE_KEY]: mock.handle });
    assert.throws(() => renderer.beginFrame(), (err) => {
      assert.equal(err.name, 'DeferredProgramError');
      assert.equal(err.code, 'PROGRAM_TAKE_FAILED');
      assert.equal(err.cause, cause, 'original takeProgram error preserved as cause');
      return true;
    });
    assert.equal(mock.counts.cancel, 1, 'throwing handle cancelled once');
    assert.equal(renderer.program, null);
    renderer.dispose();
    assert.equal(mock.counts.cancel, 1);
    assertZeroCompileOrLink(gl, 'throwing takeProgram handle');
  }
});

test('M1151 (d) single-handle pending contract: non-blocking skip returns deferredProgramPending with assertDrawResult-compatible shape, then materializes SAME handle program once ready and dispose deletes it exactly once', () => {
  const gl = createMockGL2({});
  const linkedProgram = { __deferredProgram: true, uniforms: new Map() };
  const mock = makeMockHandle({ linkState: 'pending', program: linkedProgram });
  const origDeleteProgram = gl.deleteProgram.bind(gl);
  let deleteCalls = 0;
  gl.deleteProgram = (p) => { if (p === linkedProgram) deleteCalls += 1; return origDeleteProgram(p); };

  const renderer = createWebGL2Renderer({ gl, width: 64, height: 64, [DEFERRED_HANDLE_KEY]: mock.handle });
  for (let f = 0; f < 5; f += 1) {
    renderer.beginFrame();
    const out = drawOneQuad(renderer);
    assert.equal(out.deferredProgramPending, true);
    assert.equal(out.drawCalls, 0);
    assert.equal(out.instanceCount, 1, 'instanceCount non-zero so runtime assertDrawResult never throws');
    assert.ok(out.instanceCount > 0);
    renderer.endFrame();
  }
  assert.equal(renderer.program, null, 'program stays null while pending');
  assert.equal(renderer._uniforms, null, 'uniform locations stay null while pending');
  assert.equal(mock.counts.takeProgram, 0, 'takeProgram never called while pending');
  assert.equal(mock.counts.cancel, 0, 'cancel never called while pending within budget');
  assertZeroCompileOrLink(gl, 'pending skip phase');
  assert.equal(gl.state.draws.length, 0, 'zero draw calls issued while pending');

  mock.state.linkState = 'ready';
  mock.state.program = linkedProgram;
  const readyOut = drawOneQuad(renderer);
  assert.notEqual(readyOut.deferredProgramPending, true, 'ready draw no longer marked deferredProgramPending');
  assert.equal(renderer.program, linkedProgram, 'materialized exact program from same deferred handle');
  assert.ok(renderer._uniforms && typeof renderer._uniforms === 'object', 'uniforms collected once materialized');
  assert.equal(mock.counts.cancel, 0, 'successful materialization never cancels handle');

  renderer.dispose();
  assert.equal(deleteCalls, 1, 'dispose deletes materialized deferred program exactly once');
  assert.equal(gl.callsOf('compileShader').length, 0, 'zero compileShader across entire pending->ready lifecycle');
  assert.equal(gl.callsOf('linkProgram').length, 0, 'zero linkProgram across entire pending->ready lifecycle');
});

test('M1151 (e) ownership on dispose while pending: pending handle cancelled once via dispose; transferred ownership never double-cancelled; cancel throwing still cleans GL resources via finally and rethrows', () => {
  {
    const gl = createMockGL2({});
    const mock = makeMockHandle({ linkState: 'pending', program: { unclaimed: true } });
    const renderer = createWebGL2Renderer({ gl, width: 64, height: 64, [DEFERRED_HANDLE_KEY]: mock.handle });
    renderer.dispose();
    renderer.dispose();
    assert.equal(mock.counts.cancel, 1, 'dispose cancels unclaimed pending handle exactly once');
    assert.equal(mock.counts.deleteProgramFromCancel, 1, 'unclaimed pending program cleaned once');
    assert.equal(gl.callsOf('deleteVertexArray').length, 1, 'renderer VAO deleted once');
  }
  {
    const gl = createMockGL2({});
    const mock = makeMockHandle({ linkState: 'pending', program: { transferred: true }, transferred: true });
    mock.state.program = null;
    const renderer = createWebGL2Renderer({ gl, width: 64, height: 64, [DEFERRED_HANDLE_KEY]: mock.handle });
    renderer.dispose();
    assert.equal(mock.counts.cancel, 0, 'already-transferred handle never cancelled on dispose');
  }
  {
    const gl = createMockGL2({});
    const boom = new Error('cancel threw');
    const mock = makeMockHandle({ linkState: 'pending', program: { unclaimed: true } });
    mock.handle.cancel = () => { mock.counts.cancel += 1; throw boom; };
    const renderer = createWebGL2Renderer({ gl, width: 64, height: 64, [DEFERRED_HANDLE_KEY]: mock.handle });
    assert.throws(() => renderer.dispose(), (err) => err === boom, 'cancel error rethrown (never swallowed)');
    assert.equal(mock.counts.cancel, 1, 'throwing cancel invoked exactly once');
    assert.equal(gl.callsOf('deleteVertexArray').length, 1, 'try...finally still released VAO on cancel throw');
    assert.equal(gl.callsOf('deleteBuffer').length, 2, 'try...finally still released buffers on cancel throw');
  }
});

test('M1151 (f) mutation negatives: re-inserted compileShaderProgram fallback or swallowed failure mutant fails fail-closed assertions', async () => {
  const fallbackMutant = await loadMutantRenderer(
    (body) => body.replace(
      `    if (!prog) {
      throw deferredProgramError('PROGRAM_LINK_FAILED', 'air-render: deferred builtin program handle produced no linked program (no fallback compile)');
    }`,
      `    if (!prog) {
      prog = compileShaderProgram(self.gl, MAIN_VERTEX_SHADER, MAIN_FRAGMENT_SHADER);
    }`,
    ),
    'reinsert compileShaderProgram fallback',
    'fallback',
  );
  const glMut = createMockGL2({});
  const mockMut = makeMockHandle({ linkState: 'ready', program: null });
  const rendererMut = fallbackMutant.createWebGL2Renderer({ gl: glMut, width: 64, height: 64, [DEFERRED_HANDLE_KEY]: mockMut.handle });
  drawOneQuad(rendererMut);
  assert.ok(rendererMut.program, 'fallback-compile mutant assigns a second program');
  assert.ok(glMut.callsOf('compileShader').length > 0, 'fallback-compile mutant calls compileShader');
  assert.throws(() => {
    assert.equal(rendererMut.program, null, 'mutant must fail no-fallback-program invariant');
  }, assert.AssertionError);
  assert.throws(() => assertZeroCompileOrLink(glMut, 'mutant'), assert.AssertionError);
  rendererMut.dispose();

  const swallowMutant = await loadMutantRenderer(
    (body) => body.replace(
      '    throw deferredProgramError(\'PROGRAM_LINK_FAILED\', \'air-render: deferred builtin program link failed (no fallback compile)\');',
      '    self._deferredProgramHandle = null; self.program = { __fakeSwallow: true }; self._uniforms = { viewport: null, dpr: null, texture: null, gradTable: null, clipTable: null, clipScroll: null }; return;',
    ),
    'swallow failed linkState into fake program without throwing',
    'swallow',
  );
  const glSwallow = createMockGL2({});
  const mockSwallow = makeMockHandle({ linkState: 'failed', program: null });
  const rendererSwallow = swallowMutant.createWebGL2Renderer({ gl: glSwallow, width: 64, height: 64, [DEFERRED_HANDLE_KEY]: mockSwallow.handle });
  const swallowedOut = drawOneQuad(rendererSwallow);
  assert.ok(rendererSwallow.program && rendererSwallow.program.__fakeSwallow, 'swallow mutant silently installs fake program');
  assert.notEqual(swallowedOut.deferredProgramPending, true, 'swallow mutant reports draw success on failed link');
  assert.throws(() => {
    assert.throws(() => drawOneQuad(rendererSwallow), 'swallow mutant must fail fail-closed throw assertion');
  }, assert.AssertionError);
  rendererSwallow.dispose();
});

void COMPLETION_STATUS_KHR;
