import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_ENGINE_TAG,
  AUDIT_GLOBAL_NAME,
  DIAGNOSTIC_REQUIRED_FIELDS,
  LAST_FRAME_REQUIRED_FIELDS,
  TIMING_REQUIRED_FIELDS,
  validateDiagnosticsSnapshot,
} from '../../src/air-contracts/diagnostics-contract.mjs';

const BASE_SHA='ab8841a04ba8dea0a0abfa7f72010018c4ba61b2';
const SRC_PATH = fileURLToPath(new URL('../../src/air-contracts/diagnostics-contract.mjs', import.meta.url));

function makeValidSnapshot() {
  return {
    engine: AUDIT_ENGINE_TAG,
    ready: true,
    frameCount: 12,
    layoutCount: 4,
    drawnBoxes: 30,
    drawnTextRuns: 8,
    drawnGlyphs: 120,
    drawCalls: 5,
    nonBlankSample: { alphaPixelRatio: 0.42 },
    renderedRuns: [
      { kind: 'box', rect: [0, 0, 100, 50], instanceIndex: 0 },
      { kind: 'text', rect: [10, 10, 80, 20], text: 'hello', instanceIndex: 1 },
    ],
    lastFrame: {
      frameMs: null,
      layoutMs: 1.25,
      buildMs: null,
      uploadMs: null,
      drawMs: 0.8,
      instanceCount: 2,
      drawCalls: 2,
      textureUploads: 0,
    },
    timing: {
      bootPrewarmMs: 42.5,
      mountMs: null,
      firstFrameMs: null,
    },
  };
}

function assertTypedCauseError(fn, label, causeCheck, fieldCheck) {
  let returned;
  let didReturn = false;
  assert.throws(
    () => {
      returned = fn();
      didReturn = true;
      return returned;
    },
    (err) => {
      assert.equal(err.name, 'DiagnosticsContractError', `${label}: typed error class name`);
      assert.ok(typeof err.code === 'string' && err.code.startsWith('ERR_DIAGNOSTICS_'), `${label}: typed error code`);
      assert.ok(err.cause instanceof Error, `${label}: cause must be the original Error`);
      assert.equal(typeof err.message, 'string');
      assert.ok(err.message.length > 0, `${label}: non-empty message`);
      assert.ok(err.details && typeof err.details.field === 'string', `${label}: details.field present`);
      if (causeCheck) causeCheck(err.cause);
      if (fieldCheck) fieldCheck(err.details.field);
      return true;
    },
    `${label}: must fail closed by throwing typed error with cause`,
  );
  assert.equal(didReturn, false, `${label}: fallback return path must never be reached`);
  assert.equal(returned, undefined, `${label}: no fallback object produced`);
}

test('L0 / contract spec behavior preserved: valid snapshot and non-exceptional validation failures never throw', () => {
  assert.ok(BASE_SHA.length === 40);
  const valid = makeValidSnapshot();
  assert.deepEqual(validateDiagnosticsSnapshot(valid), { ok: true, errors: [] });

  const unmeasured = makeValidSnapshot();
  for (const key of TIMING_REQUIRED_FIELDS) unmeasured.timing[key] = null;
  for (const key of LAST_FRAME_REQUIRED_FIELDS) {
    if (key.endsWith('Ms')) unmeasured.lastFrame[key] = null;
  }
  assert.deepEqual(validateDiagnosticsSnapshot(unmeasured), { ok: true, errors: [] });

  const negativeRect = makeValidSnapshot();
  negativeRect.renderedRuns[0].rect = [0, 0, -5, 10];
  assert.deepEqual(validateDiagnosticsSnapshot(negativeRect), { ok: true, errors: [] });

  for (const bad of [null, undefined, 42, 'snap', true, 10n, Symbol('s'), [], () => {}]) {
    const r = validateDiagnosticsSnapshot(bad);
    assert.equal(r.ok, false);
    assert.ok(Array.isArray(r.errors) && r.errors.length > 0);
  }

  const mutatedInvalid = makeValidSnapshot();
  delete mutatedInvalid.engine;
  mutatedInvalid.frameCount = -1;
  mutatedInvalid.nonBlankSample.alphaPixelRatio = 1.5;
  const rInvalid = validateDiagnosticsSnapshot(mutatedInvalid);
  assert.equal(rInvalid.ok, false);
  assert.ok(rInvalid.errors.some((e) => e.includes('engine')));
  assert.ok(rInvalid.errors.some((e) => e.includes('frameCount')));
  assert.ok(rInvalid.errors.some((e) => e.includes('alphaPixelRatio')));

  assert.equal(AUDIT_GLOBAL_NAME, '__audit');
  assert.equal(validateDiagnosticsSnapshot.length, 1);
});

test('real mutation negative: throwing top-level and nested getters throw typed error with exact cause, never fallback', () => {
  const injectedTop = new TypeError('injected top getter crash');
  const top = makeValidSnapshot();
  Object.defineProperty(top, 'lastFrame', {
    enumerable: true,
    configurable: true,
    get() {
      throw injectedTop;
    },
  });
  assertTypedCauseError(
    () => validateDiagnosticsSnapshot(top),
    'top.lastFrame getter',
    (cause) => assert.equal(cause, injectedTop),
    (field) => assert.equal(field, 'lastFrame'),
  );

  const injectedNested = new RangeError('injected nested timing crash');
  const nested = makeValidSnapshot();
  Object.defineProperty(nested.timing, 'mountMs', {
    enumerable: true,
    configurable: true,
    get() {
      throw injectedNested;
    },
  });
  assertTypedCauseError(
    () => validateDiagnosticsSnapshot(nested),
    'timing.mountMs getter',
    (cause) => assert.equal(cause, injectedNested),
    (field) => assert.equal(field, 'timing.mountMs'),
  );

  const injectedRun = new Error('injected run kind crash');
  const runsSnap = makeValidSnapshot();
  Object.defineProperty(runsSnap.renderedRuns[0], 'kind', {
    enumerable: true,
    configurable: true,
    get() {
      throw injectedRun;
    },
  });
  assertTypedCauseError(
    () => validateDiagnosticsSnapshot(runsSnap),
    'renderedRuns[0].kind getter',
    (cause) => assert.equal(cause, injectedRun),
    (field) => assert.equal(field, 'renderedRuns[0].kind'),
  );
});

test('real mutation negative: hostile proxy traps (get, has, getOwnPropertyDescriptor) fail closed with cause', () => {
  const getTrapErr = new Error('trap:get');
  const getTrap = new Proxy(makeValidSnapshot(), {
    get(target, prop, receiver) {
      if (prop === 'ready') throw getTrapErr;
      return Reflect.get(target, prop, receiver);
    },
  });
  assertTypedCauseError(
    () => validateDiagnosticsSnapshot(getTrap),
    'proxy get trap',
    (cause) => assert.equal(cause, getTrapErr),
    (field) => assert.equal(field, 'ready'),
  );

  const hasTrapErr = new Error('trap:has');
  const runWithHasTrap = new Proxy(
    { kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 0 },
    {
      has(target, prop) {
        if (prop === 'occluded') throw hasTrapErr;
        return Reflect.has(target, prop);
      },
    },
  );
  const hasSnap = makeValidSnapshot();
  hasSnap.renderedRuns[0] = runWithHasTrap;
  assertTypedCauseError(
    () => validateDiagnosticsSnapshot(hasSnap),
    'proxy has trap',
    (cause) => assert.equal(cause, hasTrapErr),
    (field) => assert.equal(field, 'renderedRuns[0].occluded'),
  );

  const ownTrapErr = new Error('trap:getOwnPropertyDescriptor');
  const ownTrap = new Proxy(makeValidSnapshot(), {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === 'engine') throw ownTrapErr;
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  assertTypedCauseError(
    () => validateDiagnosticsSnapshot(ownTrap),
    'proxy getOwnPropertyDescriptor trap',
    (cause) => assert.equal(cause, ownTrapErr),
    (field) => assert.equal(field, 'engine'),
  );

  const revoked = Proxy.revocable(makeValidSnapshot(), {});
  revoked.revoke();
  assertTypedCauseError(
    () => validateDiagnosticsSnapshot(revoked.proxy),
    'revoked snapshot proxy',
    (cause) => assert.ok(cause instanceof TypeError),
  );
});

test('static contract: source has no swallow catch, no READ_FAILED sentinel, no node: imports, no bare globalThis, stable exports', async () => {
  const src = readFileSync(SRC_PATH, 'utf8');
  assert.ok(!src.includes('\r\n'), 'source must use LF');
  assert.ok(!/catch\s*\{/u.test(src), 'bare catch {} forbidden');
  assert.ok(!/catch\s*\(\s*[^)]+\s*\)\s*\{[^}]*\breturn\b/iu.test(src), 'catch returning fallback forbidden');
  assert.ok(!src.includes('READ_FAILED\n') && !src.includes('Symbol(\'diagnostics-contract:read-failed\')'));
  assert.ok(!/\bfrom\s+['"]node:/u.test(src), 'no node: imports in src');
  assert.ok(!/\bglobalThis\b/u.test(src), 'no bare globalThis in src');

  const mod = await import('../../src/air-contracts/diagnostics-contract.mjs');
  const expectedExports = [
    'AUDIT_ENGINE_TAG',
    'AUDIT_GLOBAL_NAME',
    'DIAGNOSTIC_REQUIRED_FIELDS',
    'LAST_FRAME_REQUIRED_FIELDS',
    'LAST_FRAME_TIMING_FIELDS',
    'RENDERED_RUN_KINDS',
    'TIMING_REQUIRED_FIELDS',
    'validateDiagnosticsSnapshot',
  ];
  assert.deepEqual(Object.keys(mod).sort(), expectedExports.sort());
  assert.deepEqual(Object.keys(mod), Object.keys(mod));
  assert.equal(DIAGNOSTIC_REQUIRED_FIELDS.length, 12);
  assert.equal(LAST_FRAME_REQUIRED_FIELDS.length, 8);
  assert.equal(TIMING_REQUIRED_FIELDS.length, 3);
});
