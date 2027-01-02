import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

import { createGlStateGuard } from '../../src/air-platform/gl-state-guard.mjs';
import { MOCK_GL_CONSTANTS as C, createMockGl } from './helpers.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const SRC_URL = new URL('../../src/air-platform/gl-state-guard.mjs', import.meta.url);

function captureError(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected function to throw, but it returned normally (fallback swallowed failure)');
}

test('source has zero swallow catches, pure LF, zero node: imports, and unchanged public API arity vs BASE_SHA', () => {
  const source = readFileSync(SRC_URL, 'utf8');
  assert.equal(source.includes('\r'), false, 'source must use pure LF');
  assert.equal(/^\s*import\s+.*from\s+['"]node:/m.test(source), false, 'zero new node: imports in src');
  assert.equal(/catch\s*\{\s*\}/.test(source), false, 'empty catch blocks are forbidden by ADR-037');
  assert.equal(/catch\s*\(/.test(source), true, 'typed rethrow catch blocks remain');
  const catchBlocks = source.match(/catch\s*\([^)]*\)\s*\{[\s\S]*?\n  \}/g) || [];
  for (const block of catchBlocks) {
    assert.ok(block.includes('throw '), `every catch block must rethrow (fail-closed): ${block}`);
  }

  const baseSource = execFileSync('git', ['show', `${BASE_SHA}:src/air-platform/gl-state-guard.mjs`], {
    encoding: 'utf8',
  });
  assert.ok(baseSource.length > 1000, `BASE_SHA ${BASE_SHA} must resolve to the baseline module`);

  const loadModule = async (text, tag) => import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}#${tag}`);
  return Promise.all([loadModule(baseSource, 'base'), loadModule(source, 'current')]).then(([baseMod, curMod]) => {
    assert.deepEqual(Object.keys(curMod).sort(), Object.keys(baseMod).sort());
    for (const key of Object.keys(baseMod)) {
      if (typeof baseMod[key] === 'function') {
        assert.equal(curMod[key].length, baseMod[key].length, `${key}.length must stay unchanged`);
      } else {
        assert.deepEqual(curMod[key], baseMod[key], `${key} export value unchanged`);
      }
    }
    const baseGuard = baseMod.createGlStateGuard({ gl: createMockGl() });
    const curGuard = curMod.createGlStateGuard({ gl: createMockGl() });
    assert.deepEqual(Object.keys(curGuard).sort(), Object.keys(baseGuard).sort());
    for (const key of Object.keys(baseGuard)) {
      if (typeof baseGuard[key] === 'function') {
        assert.equal(curGuard[key].length, baseGuard[key].length, `guard.${key}.length must stay unchanged`);
      }
    }
  });
});

test('mutation negative: throwing gl.getParameter throws typed error with cause and never runs partial-snapshot or UI-apply fallback', () => {
  const gl = createMockGl();
  const boom = new Error('host getParameter exploded');
  const queried = [];
  gl.getParameter = (param) => {
    queried.push(param);
    if (param === C.BLEND) throw boom;
    return true;
  };
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND', 'DEPTH_TEST'] });
  const beforeCalls = gl.calls.length;
  const err = captureError(() => guard.beforeUiPass());
  assert.equal(err.code, 'GL_STATE_SNAPSHOT_CAPTURE_FAILED');
  assert.equal(err.cause, boom);
  assert.equal(err.param, C.BLEND);
  assert.equal(err.paramName, 'BLEND');
  assert.deepEqual(queried, [C.BLEND], 'must stop at first failed read instead of skipping to remaining params');
  assert.equal(gl.calls.length, beforeCalls, 'UI apply and partial restore must NEVER be invoked after capture failure');
  assert.equal(guard.isActive(), false);
  assert.equal(guard.getStats().snapshotCaptures, 0);
  assert.equal(guard.getStats().snapshotErrors, 1);
});

test('mutation negative: missing gl.getParameter throws coded TypeError and never skips capture to apply UI state', () => {
  const gl = createMockGl({ getParameter: undefined });
  delete gl.getParameter;
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND'] });
  const beforeCalls = gl.calls.length;
  const err = captureError(() => guard.beforeUiPass());
  assert.ok(err instanceof TypeError);
  assert.equal(err.code, 'GL_STATE_GET_PARAMETER_UNAVAILABLE');
  assert.equal(gl.calls.length, beforeCalls, 'applyUiState fallback must NEVER be invoked when getParameter is missing');
  assert.equal(guard.isActive(), false);
});

test('mutation negative: throwing gl constant getter and throwing options.width getter never fall back to built-in table or drawingBuffer', () => {
  const gl1 = createMockGl();
  const constBoom = new Error('DEPTH_TEST getter exploded');
  Object.defineProperty(gl1, 'DEPTH_TEST', {
    configurable: true,
    get() {
      throw constBoom;
    },
  });
  const guard1 = createGlStateGuard({ gl: gl1, snapshotKeys: [] });
  assert.equal(captureError(() => guard1.beforeUiPass()), constBoom, 'original error must propagate without swallow');
  assert.equal(gl1.calls.some((c) => c[0] === 'disable' && c[1] === C.DEPTH_TEST), false, 'built-in constant fallback never invoked');
  assert.equal(gl1.calls.some((c) => c[0] === 'enable' && c[1] === C.BLEND), false, 'applyUiState stops at the throwing constant read instead of continuing');

  const gl2 = createMockGl({ drawingBufferWidth: 512, drawingBufferHeight: 256 });
  const widthBoom = new Error('options.width getter exploded');
  const options = { gl: gl2, snapshotKeys: [] };
  Object.defineProperty(options, 'width', {
    enumerable: true,
    get() {
      throw widthBoom;
    },
  });
  const guard2 = createGlStateGuard(options);
  assert.equal(captureError(() => guard2.beforeUiPass()), widthBoom);
  assert.equal(gl2.calls.some((c) => c[0] === 'viewport'), false, 'drawingBuffer width fallback never invoked');
});

test('mutation negative: applyUiState failure never swallows restore failure and never leaks stack state', () => {
  const gl = createMockGl();
  const applyBoom = new Error('viewport host failure');
  const restoreBoom = new Error('disable restore failure');
  gl.viewport = () => {
    throw applyBoom;
  };
  const originalEnable = gl.enable.bind(gl);
  gl.enable = (cap) => {
    if (cap === C.DEPTH_TEST) throw restoreBoom;
    return originalEnable(cap);
  };
  const guard = createGlStateGuard({ gl, snapshotKeys: ['DEPTH_TEST'] });
  const err = captureError(() => guard.beforeUiPass());
  assert.equal(err.code, 'GL_STATE_APPLY_AND_RESTORE_FAILED');
  assert.equal(err.cause, applyBoom, 'cause must be the original apply error');
  assert.equal(err.restoreError.code, 'GL_STATE_RESTORE_ERRORS');
  assert.equal(err.restoreError.cause, restoreBoom, 'restore aggregate cause is first restore failure');
  assert.equal(guard.isActive(), false, 'failed pass must not stay on the active stack');
  assert.equal(guard.getStats().activeDepth, 0);

  const gl2 = createMockGl();
  gl2.viewport = () => {
    throw applyBoom;
  };
  const guard2 = createGlStateGuard({ gl: gl2, snapshotKeys: ['BLEND'] });
  assert.equal(captureError(() => guard2.beforeUiPass()), applyBoom);
  assert.equal(gl2.getParameter(C.BLEND), false, 'pre-pass state restored when restore succeeds');
  assert.equal(guard2.isActive(), false);
});

test('mutation negative: runUiPass clock and callback failures propagate fail-closed with deterministic finally restore', () => {
  const gl1 = createMockGl();
  const clockBoom = new Error('clock failed on entry');
  let clockCalls = 0;
  let callbackRan = false;
  const guard1 = createGlStateGuard({
    gl: gl1,
    snapshotKeys: ['BLEND'],
    now: () => {
      clockCalls += 1;
      throw clockBoom;
    },
  });
  assert.equal(captureError(() => guard1.runUiPass(() => {
    callbackRan = true;
    return 'fallback-result';
  })), clockBoom);
  assert.equal(callbackRan, false, 'callback fallback never runs when entry clock fails');
  assert.equal(clockCalls, 1);
  assert.equal(guard1.getStats().beforeCount, 0, 'no snapshot/UI pass started after clock failure');

  const gl2 = createMockGl();
  const lateClockBoom = new Error('clock failed after callback');
  let tick = 0;
  const guard2 = createGlStateGuard({
    gl: gl2,
    snapshotKeys: ['BLEND'],
    now: () => {
      tick += 1;
      if (tick === 2) throw lateClockBoom;
      return 100;
    },
  });
  assert.equal(captureError(() => guard2.runUiPass(() => 'must-not-return')), lateClockBoom);
  assert.equal(gl2.getParameter(C.BLEND), false, 'finally restores pre-pass GL state even when clock throws');
  assert.equal(guard2.getStats().activeDepth, 0);

  const gl3 = createMockGl();
  const cbBoom = new Error('callback boom');
  const restoreBoom = new Error('depthMask restore boom');
  const originalDepthMask = gl3.depthMask.bind(gl3);
  gl3.depthMask = (flag) => {
    if (flag === true) throw restoreBoom;
    return originalDepthMask(flag);
  };
  const guard3 = createGlStateGuard({ gl: gl3, snapshotKeys: ['DEPTH_WRITEMASK'] });
  const err3 = captureError(() => guard3.runUiPass(() => {
    throw cbBoom;
  }));
  assert.equal(err3.code, 'GL_STATE_CALLBACK_AND_RESTORE_FAILED');
  assert.equal(err3.cause, cbBoom);
  assert.equal(err3.restoreError.code, 'GL_STATE_RESTORE_ERRORS');
  assert.equal(err3.restoreError.cause, restoreBoom);
  assert.equal(guard3.getStats().failures, 1);
  assert.equal(guard3.getStats().activeDepth, 0);

  const gl4 = createMockGl();
  gl4.state.set(C.BLEND, false);
  const guard4 = createGlStateGuard({ gl: gl4, snapshotKeys: ['BLEND'] });
  assert.equal(captureError(() => guard4.runUiPass(() => {
    throw 0;
  })), 0, 'falsy thrown value is rethrown verbatim without truthiness fallback');
  assert.equal(gl4.getParameter(C.BLEND), false);
  assert.equal(guard4.getStats().activeDepth, 0);
});

test('baseline sha constant matches fixed mission base commit and stays reachable in repository', () => {
  assert.equal(BASE_SHA.length, 40);
  const kind = execFileSync('git', ['cat-file', '-t', BASE_SHA], { encoding: 'utf8' }).trim();
  assert.equal(kind, 'commit');
});
