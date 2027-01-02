import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as trackerModule from '../../src/air-composite/gl-state-tracker.mjs';
import {
  isFullyTrackedContext,
  readTrackedDrawFramebuffer,
  readTrackedReadFramebuffer,
  readTrackedScissorBox,
  readTrackedViewport,
  snapshotPipelineGLState,
  snapshotTrackedGLState,
} from '../../src/air-composite/gl-state-tracker.mjs';
import { createMockGL, GL_CONSTANTS as E } from './helpers.mjs';

const BASELINE_SHA = '3d1e00104e53cfb7e27ea7e451675942821802d4';

const MUTATOR_NAMES = [
  'bindFramebuffer',
  'viewport',
  'scissor',
  'useProgram',
  'bindVertexArray',
  'bindRenderbuffer',
  'deleteRenderbuffer',
  'activeTexture',
  'bindTexture',
  'clearColor',
  'enable',
  'disable',
  'blendFunc',
  'blendFuncSeparate',
  'blendEquation',
  'blendEquationSeparate',
  'deleteFramebuffer',
  'deleteProgram',
  'deleteTexture',
  'deleteVertexArray',
  'pixelStorei',
  'depthMask',
  'depthFunc',
  'cullFace',
  'frontFace',
  'colorMask',
  'blendColor',
];

const PROXY_BINDING_NAMES = new Set(['bindFramebuffer', 'deleteFramebuffer']);

async function loadBaselineTracker() {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const mirrorRoot = path.join(repoRoot, 'out', `gl-mutator-baseline-1033-${process.pid}-${Date.now()}`);
  try {
    cpSync(path.join(repoRoot, 'src'), path.join(mirrorRoot, 'src'), { recursive: true });
    const source = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-composite/gl-state-tracker.mjs`], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    assert.ok(source.includes('original.apply(gl, arguments)'), 'baseline oracle is the pre-change tracker');
    const baselineFile = path.join(mirrorRoot, 'src', 'air-composite', 'gl-state-tracker.mjs');
    writeFileSync(baselineFile, source, 'utf8');
    return await import(pathToFileURL(baselineFile).href);
  } finally {
    rmSync(mirrorRoot, { recursive: true, force: true });
  }
}

function createRecordingEnv() {
  const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  const gl = env.gl;
  const rawCalls = [];
  let nextThrow = null;
  const rawFunctions = new Map();
  for (const name of [...MUTATOR_NAMES, 'bindBuffer']) {
    if (typeof gl[name] !== 'function') {
      gl[name] = function fallbackRaw() { return null; };
    }
    gl[name] = function recordingRaw() {
      if (nextThrow) {
        const err = nextThrow;
        nextThrow = null;
        throw err;
      }
      rawCalls.push({ name, thisArg: this, args: Array.from(arguments) });
      return { method: name, seq: rawCalls.length };
    };
    rawFunctions.set(name, gl[name]);
  }
  return {
    gl,
    rawCalls,
    rawFunctions,
    setThrowNext(err) {
      nextThrow = err;
    },
    takeCalls() {
      const out = rawCalls.splice(0, rawCalls.length);
      return out;
    },
  };
}

function assertSameRawCalls(callsA, glA, callsB, glB, label) {
  assert.equal(callsA.length, callsB.length, `${label}: raw call count parity`);
  for (let i = 0; i < callsA.length; i += 1) {
    const a = callsA[i];
    const b = callsB[i];
    assert.equal(a.name, b.name, `${label}[${i}] method`);
    assert.equal(a.thisArg, glA, `${label}[${i}] original this === gl (current)`);
    assert.equal(b.thisArg, glB, `${label}[${i}] original this === gl (baseline)`);
    assert.equal(a.args.length, b.args.length, `${label}[${i}] exact forwarded arguments.length`);
    assert.deepEqual(a.args, b.args, `${label}[${i}] exact forwarded argument values`);
  }
}

test('gl-mutator-wrapper-opt a: 0..12 args forwarding, undefined holes, this binding and return parity vs fixed baseline', async () => {
  const baseline = await loadBaselineTracker();
  const cur = createRecordingEnv();
  const ref = createRecordingEnv();
  snapshotTrackedGLState(cur.gl);
  baseline.snapshotTrackedGLState(ref.gl);
  assert.equal(isFullyTrackedContext(cur.gl), true);

  const sym = Symbol('arg-sym');
  const obj = { tag: 'shared-obj' };
  const pool = [undefined, null, 0, -1, 3.5, NaN, obj, 'tail', E.BLEND, E.FRAMEBUFFER];
  const foreignThis = { receiver: 'foreign' };

  for (const name of [...MUTATOR_NAMES, 'bindBuffer']) {
    const wrappedCur = cur.gl[name];
    const wrappedRef = ref.gl[name];
    if (name === 'bindBuffer') {
      assert.equal(wrappedCur, cur.rawFunctions.get(name), 'non-tracked bindBuffer is not wrapped by tracker');
      continue;
    }
    assert.equal(wrappedCur.name, 'trackedGLStateMutator', `${name} keeps function name`);
    assert.equal(wrappedRef.name, 'trackedGLStateMutator', `${name} baseline function name`);
    assert.equal(wrappedCur.length, 12, `${name} explicit fixed-parameter signature`);

    for (let argc = 0; argc <= 12; argc += 1) {
      const args = [];
      for (let j = 0; j < argc; j += 1) {
        args.push(pool[(argc * 3 + j * 5) % pool.length]);
      }
      if (argc >= 2 && argc % 2 === 0) args[1] = undefined;
      if (argc >= 5) args[3] = undefined;

      for (const mode of ['direct', 'call-foreign', 'apply-sparse']) {
        cur.takeCalls();
        ref.takeCalls();
        let rCur;
        let rRef;
        if (mode === 'direct') {
          rCur = { ok: true, value: wrappedCur(...args) };
          rRef = { ok: true, value: wrappedRef(...args) };
        } else if (mode === 'call-foreign') {
          rCur = { ok: true, value: wrappedCur.call(foreignThis, ...args) };
          rRef = { ok: true, value: wrappedRef.call(foreignThis, ...args) };
        } else {
          const sparse = new Array(argc);
          for (let j = 0; j < argc; j += 1) {
            if (j % 3 !== 1) sparse[j] = args[j];
          }
          rCur = { ok: true, value: wrappedCur.apply(foreignThis, sparse) };
          rRef = { ok: true, value: wrappedRef.apply(foreignThis, sparse) };
        }
        assert.deepEqual(rCur, rRef, `${name} argc=${argc} mode=${mode} return value parity`);
        assertSameRawCalls(cur.takeCalls(), cur.gl, ref.takeCalls(), ref.gl, `${name} argc=${argc} ${mode}`);
      }

      const extractedCur = cur.gl[name];
      const extractedRef = ref.gl[name];
      cur.takeCalls();
      ref.takeCalls();
      const vCur = extractedCur(args[0], args[1]);
      const vRef = extractedRef(args[0], args[1]);
      assert.deepEqual(vCur, vRef, `${name} detached call return parity`);
      assertSameRawCalls(cur.takeCalls(), cur.gl, ref.takeCalls(), ref.gl, `${name} detached argc=2`);
    }
  }

  for (const name of ['viewport', 'scissor', 'clearColor']) {
    cur.takeCalls();
    assert.throws(() => cur.gl[name](sym, 7, 33, 44), (err) => err instanceof TypeError);
    const calls = cur.takeCalls();
    assert.equal(calls.length, 1, `${name}: raw GL call ran once before update coercion throw`);
    assert.equal(calls[0].name, name);
    assert.deepEqual(calls[0].args, [sym, 7, 33, 44]);
  }

  const boom = new Error('underlying GL failure');
  cur.setThrowNext(boom);
  ref.setThrowNext(boom);
  assert.throws(() => cur.gl.useProgram(obj), (err) => err === boom, 'exact underlying throw propagates (current)');
  assert.throws(() => ref.gl.useProgram(obj), (err) => err === boom, 'exact underlying throw propagates (baseline)');
  assert.equal(cur.rawCalls.length, 0, 'throwing original is not recorded twice');
  assert.equal(ref.rawCalls.length, 0);
});

test('gl-mutator-wrapper-opt b: Symbol coercion and hostile enum getter errors propagate after single raw GL call', async () => {
  const baseline = await loadBaselineTracker();
  const cur = createRecordingEnv();
  const ref = createRecordingEnv();
  snapshotTrackedGLState(cur.gl);
  baseline.snapshotTrackedGLState(ref.gl);

  for (const name of ['viewport', 'scissor', 'clearColor']) {
    const symArg = Symbol(`poison-${name}`);
    const args = [symArg, 7, 33, 44];
    cur.takeCalls();
    ref.takeCalls();
    assert.throws(() => cur.gl[name](...args), (err) => err instanceof TypeError, `${name}: Symbol coercion throws TypeError`);
    const curCalls = cur.takeCalls();
    assert.equal(curCalls.length, 1, `${name}: original GL method ran exactly once before update throw`);
    assert.equal(curCalls[0].name, name);
    assert.deepEqual(curCalls[0].args, args);
    const vRef = ref.gl[name](...args);
    assertSameRawCalls([curCalls[0]], cur.gl, ref.takeCalls(), ref.gl, `${name} raw call parity`);
    assert.ok(vRef && typeof vRef === 'object', `${name}: legacy baseline swallowed update throw`);
  }

  for (const gl of [cur.gl, ref.gl]) {
    for (const key of ['FRAMEBUFFER', 'DRAW_FRAMEBUFFER', 'READ_FRAMEBUFFER', 'TEXTURE_2D', 'TEXTURE0']) {
      Object.defineProperty(gl, key, {
        configurable: true,
        get() {
          throw new Error(`hostile enum getter ${key}`);
        },
      });
    }
  }

  for (const [name, args] of [['bindFramebuffer', [0x8d40, { fb: 1 }]], ['bindTexture', [0x0de1, { tex: 2 }]]]) {
    cur.takeCalls();
    ref.takeCalls();
    assert.throws(() => cur.gl[name](...args), (err) => {
      assert.equal(err.name, 'RenderContractError');
      assert.equal(err.code, 'GLTRACKER_ENUM_READ_FAILED');
      assert.ok(err.cause && err.cause.message.includes('hostile enum getter'), 'cause preserves hostile getter error');
      return true;
    }, `${name} surfaces hostile enum getter failure`);
    const curCalls = cur.takeCalls();
    assert.equal(curCalls.length, 1, `${name}: original GL method still ran exactly once`);
    assert.doesNotThrow(() => ref.gl[name](...args), `${name}: baseline swallowed enum getter throw`);
    ref.takeCalls();
  }

  const nonEnumOps = [
    ['deleteFramebuffer', [{ fb: 1 }]],
    ['activeTexture', [0x84c3]],
    ['enable', [E.BLEND]],
    ['viewport', [1, 2, 30, 40]],
    ['scissor', [3, 4, 20, 10]],
    ['blendFuncSeparate', [E.SRC_ALPHA, E.ONE, E.ZERO, E.ONE_MINUS_SRC_ALPHA]],
  ];
  for (const [name, args] of nonEnumOps) {
    cur.takeCalls();
    ref.takeCalls();
    const rCur = cur.gl[name](...args);
    const rRef = ref.gl[name](...args);
    assert.deepEqual(rCur, rRef, `${name} returns original result`);
    assertSameRawCalls(cur.takeCalls(), cur.gl, ref.takeCalls(), ref.gl, `${name} non-enum update`);
  }
});

test('gl-mutator-wrapper-opt c: invalidatesProxy branch and viewport/scissor memo invalidation order match baseline', async () => {
  const baseline = await loadBaselineTracker();
  const cur = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const ref = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });

  const attachProxyMarkers = (gl) => {
    const originalViewport = gl.viewport;
    const originalScissor = gl.scissor;
    const marker = {
      bypass: false,
      mapping: { x: 10, y: 20, scaleX: 0.5, scaleY: 0.5 },
      nativeW: 320,
      nativeH: 240,
      wrappedViewport: null,
      wrappedScissor: null,
    };
    const proxiedViewport = function proxiedViewport(x, y, w, h) {
      if (marker.bypass) return originalViewport.call(this, x, y, w, h);
      return originalViewport.call(this, marker.mapping.x + x, marker.mapping.y + y, w * marker.mapping.scaleX, h * marker.mapping.scaleY);
    };
    const proxiedScissor = function proxiedScissor(x, y, w, h) {
      if (marker.bypass) return originalScissor.call(this, x, y, w, h);
      return originalScissor.call(this, marker.mapping.x + x, marker.mapping.y + y, w * marker.mapping.scaleX, h * marker.mapping.scaleY);
    };
    marker.wrappedViewport = proxiedViewport;
    marker.wrappedScissor = proxiedScissor;
    Object.defineProperty(proxiedViewport, '__airViewportProxyState', { value: marker, configurable: true });
    Object.defineProperty(proxiedScissor, '__airScissorProxyState', { value: marker, configurable: true });
    Object.defineProperty(gl, '__airViewportProxyState', { value: marker, configurable: true });
    Object.defineProperty(gl, '__airScissorProxyState', { value: marker, configurable: true });
    gl.viewport = proxiedViewport;
    gl.scissor = proxiedScissor;
    return marker;
  };

  const markerCur = attachProxyMarkers(cur.gl);
  const markerRef = attachProxyMarkers(ref.gl);
  snapshotPipelineGLState(cur.gl);
  snapshotPipelineGLState(ref.gl);

  const fbA = { name: 'fbA' };
  const fbB = { name: 'fbB' };
  const sequence = [
    ['viewport', [0, 0, 320, 240]],
    ['readViewport', []],
    ['scissor', [5, 6, 50, 60]],
    ['readScissor', []],
    ['bindFramebuffer', [E.FRAMEBUFFER, fbA]],
    ['readFb', []],
    ['viewport', [10, 12, 100, 80]],
    ['bindFramebuffer', [E.DRAW_FRAMEBUFFER, fbB]],
    ['bindFramebuffer', [E.READ_FRAMEBUFFER, null]],
    ['readFb', []],
    ['scissor', [7, 8, 90, 70]],
    ['bindFramebuffer', [E.FRAMEBUFFER, null]],
    ['deleteFramebuffer', [fbA]],
    ['readFb', []],
    ['readViewport', []],
    ['readScissor', []],
  ];

  const runStep = (mod, gl, op, args) => {
    switch (op) {
      case 'readViewport': return mod.readTrackedViewport(gl);
      case 'readScissor': return mod.readTrackedScissorBox(gl);
      case 'readFb': return [mod.readTrackedDrawFramebuffer(gl), mod.readTrackedReadFramebuffer(gl)];
      default: return gl[op](...args);
    }
  };

  for (let round = 0; round < 3; round += 1) {
    for (const [op, args] of sequence) {
      const rCur = runStep(trackerModule, cur.gl, op, args);
      const rRef = runStep(baseline, ref.gl, op, args);
      assert.deepEqual(rCur, rRef, `round ${round} ${op}: tracked read / call result matches baseline`);
      assert.deepEqual(
        trackerModule.snapshotTrackedGLState(cur.gl),
        baseline.snapshotTrackedGLState(ref.gl),
        `round ${round} ${op}: full snapshot matches baseline`,
      );
      assert.equal(markerCur.wrappedViewport === undefined, markerRef.wrappedViewport === undefined);
    }
  }

  assert.equal(PROXY_BINDING_NAMES.has('bindFramebuffer'), true);
  assert.equal(PROXY_BINDING_NAMES.has('deleteFramebuffer'), true);
});

test('gl-mutator-wrapper-opt d: public export surface unchanged (20 exports, all functions)', () => {
  const keys = Object.keys(trackerModule).sort();
  assert.equal(keys.length, 20, `expected 20 exports, got ${keys.join(',')}`);
  for (const key of keys) {
    assert.equal(typeof trackerModule[key], 'function', `${key} stays a function export`);
  }
});

test('gl-mutator-wrapper-opt e: static source teeth forbid bare arguments escape in makeTrackedMutator', () => {
  const sourcePath = fileURLToPath(new URL('../../src/air-composite/gl-state-tracker.mjs', import.meta.url));
  const rawSource = readFileSync(sourcePath, 'utf8');
  assert.ok(!rawSource.includes('\r'), 'source stays pure LF');

  const start = rawSource.indexOf('function makeTrackedMutator(');
  const end = rawSource.indexOf('function installStateWrappers(', start);
  assert.ok(start >= 0 && end > start, 'makeTrackedMutator section located');
  const section = rawSource.slice(start, end);
  const codeOnly = section.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

  const hasForbiddenArgumentsEscape = (text) => {
    if (/\.apply\s*\(\s*gl\s*,\s*arguments\b/.test(text)) return true;
    const re = /\barguments\b/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const tail = text.slice(m.index);
      if (!/^arguments\.length\b/.test(tail)) return true;
    }
    return false;
  };

  assert.equal(hasForbiddenArgumentsEscape(codeOnly), false, 'no bare arguments value escapes makeTrackedMutator');
  assert.ok(!codeOnly.includes('.apply(gl, arguments)'), 'no original.apply(gl, arguments) remains');
  assert.equal(hasForbiddenArgumentsEscape('result = original.apply(gl, arguments);'), true, 'negative control: apply(arguments) rejected');
  assert.equal(hasForbiddenArgumentsEscape('update(arguments);'), true, 'negative control: passing bare arguments rejected');
  assert.equal(hasForbiddenArgumentsEscape('const n = arguments.length;'), false, 'positive control: arguments.length allowed');

  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const baselineSource = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-composite/gl-state-tracker.mjs`], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const baseStart = baselineSource.indexOf('function makeTrackedMutator(');
  const baseEnd = baselineSource.indexOf('function installStateWrappers(', baseStart);
  const baselineSection = baselineSource.slice(baseStart, baseEnd);
  assert.equal(hasForbiddenArgumentsEscape(baselineSection), true, 'deleting the optimization turns this check red');

  for (let n = 0; n <= 8; n += 1) {
    const caseRe = new RegExp(`case ${n}: result = original\\.call\\(gl(?:,[^)]*)?\\); break;`, 'g');
    const matches = codeOnly.match(caseRe) || [];
    assert.equal(matches.length, 2, `case ${n} fixed-arity original.call forwarding present in both branches`);
  }
  assert.equal((codeOnly.match(/original\.apply\(gl, rest\)/g) || []).length, 2, '>8 default branch forwards via local rest array');
  assert.equal((codeOnly.match(/dropProxyViewportMemo\(state\);\s*dropProxyScissorMemo\(state\);/g) || []).length, 1,
    'dropProxyViewportMemo then dropProxyScissorMemo order kept only in invalidatesProxy branch');
});
