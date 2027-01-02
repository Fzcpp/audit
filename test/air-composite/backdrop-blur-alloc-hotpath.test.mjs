import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as passModule from '../../src/air-composite/backdrop-blur-pass.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_PATH = path.resolve(HERE, '../../src/air-composite/backdrop-blur-pass.mjs');
const source = readFileSync(SRC_PATH, 'utf8').replace(/\r\n?/g, '\n');

function sliceBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

test('backdrop-blur-pass source keeps browser-safe, LF-only hygiene and the public export surface', () => {
  assert.equal(source.includes('\r'), false, 'source must be LF-only');
  assert.equal(/from\s+['"]node:/.test(source), false, 'src must not import node: builtins');
  assert.equal(/require\s*\(/.test(source), false, 'src must not call require');
  assert.equal(source.includes('TextEncoder'), false);
  assert.equal(source.includes('TextDecoder'), false);
  assert.deepEqual(Object.keys(passModule).sort(), [
    'BACKDROP_BLUR_ERROR_CODES',
    'BACKDROP_BLUR_PASS_ORDER',
    'BACKDROP_LIVE_CANVAS_CONTRACT',
    'BACKDROP_SUPPORTED_MASK_TYPES',
    'clampSourceTextureToEdge',
    'collectBackdropBlurItems',
    'computeBackdropBlurRegion',
    'createBackdropBlurPass',
    'createBackdropBlurPassError',
    'extractBackdropSegmentItems',
    'getSnapshotSourceMeta',
    'isBackdropBlurItem',
    'registerSnapshotSourceMeta',
    'resolveBackdropBlurUnits',
    'resolveSnapshotSegmentItems',
    'resolveSourceValidRect',
    'sanitizeSourceBounds',
    'unregisterSnapshotSourceMeta',
  ]);
  assert.deepEqual(passModule.BACKDROP_BLUR_PASS_ORDER, [
    'snapshot-bounds-from-current-target',
    'blur-snapshot-chain',
    'rounded-mask-composite-back',
  ]);
});

test('HOTC07: restoreGLState allocates no per-GL-call closures and drains steps through shared step helpers', () => {
  const restoreBody = sliceBetween('function restoreGLState(gl, saved) {', 'function sameGlVec4(a, b) {');
  assert.equal(restoreBody.includes('attempt(() =>'), false, 'restoreGLState must not allocate per-call closures');
  assert.equal(/const attempt\s*=\s*\(/.test(restoreBody), false, 'restoreGLState must not build an attempt closure');
  assert.equal(restoreBody.includes("['BLEND', 'SCISSOR_TEST', 'STENCIL_TEST', 'DEPTH_TEST']"), false, 'cap key list must live once in GL_CAP_KEYS');
  assert.ok(restoreBody.includes('runGLStepsFrom('), 'restoreGLState must drain restore steps via runGLStepsFrom');
  assert.ok(restoreBody.includes('GL_CAP_KEYS'), 'restoreGLState must iterate the frozen GL_CAP_KEYS');
  const capsBlock = sliceBetween('const GL_CAP_KEYS =', 'function attemptGLStep(');
  assert.ok(capsBlock.includes("Object.freeze(['BLEND', 'SCISSOR_TEST', 'STENCIL_TEST', 'DEPTH_TEST'])"));
  assert.equal(capsBlock.includes('BLEND'), true);
});

test('HOTC07: step drain attempts every step in order, rethrows the first error, and preserves arity/this-binding', () => {
  const snippet = sliceBetween('function attemptGLStep(', 'function readTrackedCapsForRestore(gl) {');
  const enumCalls = [];
  const fakeEnumOf = (target, key) => {
    enumCalls.push(key);
    if (key === 'BAD_ENUM') throw new Error('enum lookup failed');
    return 0x0be2;
  };
  const build = new Function('enumOf', `${snippet}\nreturn { attemptGLStep, runGLStepsFrom };`);
  const { runGLStepsFrom } = build(fakeEnumOf);

  const calls = [];
  const gl = {
    ok0() { calls.push(['ok0', this === gl, arguments.length]); },
    ok2(a, b) { calls.push(['ok2', this === gl, arguments.length, a, b]); },
    ok4(a, b, c, d) { calls.push(['ok4', this === gl, arguments.length, a, b, c, d]); },
    boom() { calls.push(['boom', this === gl, arguments.length]); throw new Error('first'); },
    boomSecond() { calls.push(['boomSecond', this === gl, arguments.length]); throw new Error('second'); },
    enable(cap) { calls.push(['enable', this === gl, arguments.length, cap]); },
    absent: null,
  };
  const steps = [
    ['absent', [1, 2]],
    ['ok0', []],
    ['ok4', ['a', 0, 0x0be2, 1]],
    ['boom', [0x8d40, 7]],
    ['boomSecond', [1]],
    ['enable', null, 'BLEND'],
    ['enable', null, 'BAD_ENUM'],
    ['ok2', ['after', 2]],
    ['ok0', []],
  ];
  const box = { error: null };
  assert.throws(
    () => runGLStepsFrom(gl, steps, box, 0),
    (err) => err === box.error && err.message === 'first',
  );
  assert.deepEqual(enumCalls, ['BLEND', 'BAD_ENUM']);
  assert.deepEqual(calls, [
    ['ok0', true, 0],
    ['ok4', true, 4, 'a', 0, 0x0be2, 1],
    ['boom', true, 2],
    ['boomSecond', true, 1],
    ['enable', true, 1, 0x0be2],
    ['ok2', true, 2, 'after', 2],
    ['ok0', true, 0],
  ]);
  const clean = { error: null };
  assert.equal(runGLStepsFrom(gl, [['ok0', []], ['ok4', ['x', null, undefined, 4]]], clean, 0), null);
  assert.equal(clean.error, null);
});

test('HOTC07: pure exported helpers keep their semantics', () => {
  const rect = passModule.resolveSourceValidRect({ sourceBounds: [0, 0, 10, 10], sourceWidth: 20, sourceHeight: 20 });
  assert.deepEqual(Array.from(rect), [0, 0, 0.5, 0.5]);
  assert.deepEqual(Array.from(passModule.resolveSourceValidRect({})), [0, 0, 1, 1]);
  const zero = passModule.resolveBackdropBlurUnits(0, 1);
  assert.equal(zero.blurPx, 0);
  assert.equal(zero.blurSigma, 0);
  assert.equal(zero.blurIsZero, true);
  const scaled = passModule.resolveBackdropBlurUnits(7, 2);
  assert.equal(scaled.blurPx, 14);
  assert.equal(scaled.blurSigma, 14);
  assert.equal(scaled.kernelSigma, 7);
  assert.equal(scaled.blurIsZero, false);
  assert.equal(typeof passModule.createBackdropBlurPass, 'function');
  assert.equal(passModule.BACKDROP_BLUR_ERROR_CODES.MASK_POINTS_EXCEEDED, 'ERR_AIR_BACKDROP_BLUR_MASK_POINTS_EXCEEDED');
  assert.equal(Object.isFrozen(passModule.BACKDROP_BLUR_PASS_ORDER), true);
  assert.equal(Object.isFrozen(passModule.BACKDROP_BLUR_ERROR_CODES), true);
});
