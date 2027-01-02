import test from 'node:test';
import assert from 'node:assert/strict';

import {
  validateDiagnosticsSnapshot,
  DIAGNOSTIC_REQUIRED_FIELDS,
  LAST_FRAME_REQUIRED_FIELDS,
  TIMING_REQUIRED_FIELDS,
} from '../../src/air-contracts/diagnostics-contract.mjs';

function makeValidSnapshot() {
  return {
    engine: 'air-native',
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
      { kind: 'image', rect: [0, 60, 64, 64], instanceIndex: 2 },
    ],
    lastFrame: {
      frameMs: null,
      layoutMs: 1.25,
      buildMs: null,
      uploadMs: null,
      drawMs: 0.8,
      instanceCount: 3,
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

function throwingGetter(obj, key) {
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`boom:${key}`);
    },
  });
  return obj;
}

function assertStructuredFailure(snap, label) {
  let result;
  assert.doesNotThrow(() => {
    result = validateDiagnosticsSnapshot(snap);
  }, `${label}: non-exceptional validation failure must not throw`);
  assert.equal(result.ok, false, `${label}: must fail validation`);
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0, `${label}: must carry errors`);
  assert.ok(result.errors.every((e) => typeof e === 'string'), `${label}: errors must be strings`);
  return result;
}

function assertTypedFailClosed(snap, label, expectedField) {
  let returned = false;
  assert.throws(
    () => {
      const r = validateDiagnosticsSnapshot(snap);
      returned = true;
      return r;
    },
    (err) => {
      assert.ok(err instanceof Error, `${label}: must throw an Error`);
      assert.equal(err.name, 'DiagnosticsContractError', `${label}: typed error name`);
      assert.ok(typeof err.code === 'string' && err.code.startsWith('ERR_DIAGNOSTICS_'), `${label}: typed error code`);
      assert.ok(err.cause instanceof Error, `${label}: must preserve original cause`);
      assert.ok(err.details && typeof err.details.field === 'string', `${label}: structured field detail`);
      if (expectedField !== undefined) {
        assert.ok(
          err.details.field === expectedField || err.details.field.startsWith(`${expectedField}.`),
          `${label}: field detail ${err.details.field} must match ${expectedField}`,
        );
      }
      return true;
    },
    `${label}: internal/getter/proxy fault must throw typed fail-closed error`,
  );
  assert.equal(returned, false, `${label}: fallback return value must never be produced`);
}

test('honest baseline still passes after hardening', () => {
  assert.deepEqual(validateDiagnosticsSnapshot(makeValidSnapshot()), { ok: true, errors: [] });
});

test('throwing getters on every top-level field fail closed with typed cause errors', () => {
  for (const key of DIAGNOSTIC_REQUIRED_FIELDS) {
    const snap = makeValidSnapshot();
    throwingGetter(snap, key);
    assertTypedFailClosed(snap, `top-level getter ${key}`, key);
  }
});

test('throwing getters inside nested objects fail closed with typed cause errors', () => {
  const alpha = makeValidSnapshot();
  throwingGetter(alpha.nonBlankSample, 'alphaPixelRatio');
  assertTypedFailClosed(alpha, 'alphaPixelRatio getter', 'nonBlankSample.alphaPixelRatio');

  for (const key of LAST_FRAME_REQUIRED_FIELDS) {
    const snap = makeValidSnapshot();
    throwingGetter(snap.lastFrame, key);
    assertTypedFailClosed(snap, `lastFrame.${key} getter`, `lastFrame.${key}`);
  }

  for (const key of TIMING_REQUIRED_FIELDS) {
    const snap = makeValidSnapshot();
    throwingGetter(snap.timing, key);
    assertTypedFailClosed(snap, `timing.${key} getter`, `timing.${key}`);
  }

  for (const key of ['kind', 'rect', 'text', 'instanceIndex']) {
    const snap = makeValidSnapshot();
    throwingGetter(snap.renderedRuns[0], key);
    assertTypedFailClosed(snap, `renderedRuns[0].${key} getter`, `renderedRuns[0].${key}`);
  }
});

test('BigInt and circular engine values fail closed instead of throwing on serialize', () => {
  const big = makeValidSnapshot();
  big.engine = 10n;
  const rBig = assertStructuredFailure(big, 'BigInt engine');
  assert.ok(rBig.errors.some((e) => e.includes('engine')), 'BigInt engine error must name engine');

  const circular = {};
  circular.self = circular;
  const cyc = makeValidSnapshot();
  cyc.engine = circular;
  assertStructuredFailure(cyc, 'circular engine');

  const sym = makeValidSnapshot();
  sym.engine = Symbol('air');
  assertStructuredFailure(sym, 'Symbol engine');

  const fn = makeValidSnapshot();
  fn.engine = () => 'air-native';
  assertStructuredFailure(fn, 'function engine');

  const boxed = makeValidSnapshot();
  boxed.engine = new String('air-native');
  assertStructuredFailure(boxed, 'boxed String engine');
});

test('BigInt timing / counter values are rejected, never thrown', () => {
  const counter = makeValidSnapshot();
  counter.frameCount = 10n;
  assertStructuredFailure(counter, 'BigInt frameCount');

  const timing = makeValidSnapshot();
  timing.timing.mountMs = 10n;
  assertStructuredFailure(timing, 'BigInt timing.mountMs');

  const last = makeValidSnapshot();
  last.lastFrame.drawMs = 10n;
  assertStructuredFailure(last, 'BigInt lastFrame.drawMs');

  const rect = makeValidSnapshot();
  rect.renderedRuns[0].rect = [0, 0, 10n, 10];
  assertStructuredFailure(rect, 'BigInt rect element');
});

test('hostile proxies and revoked proxies fail closed with typed cause errors', () => {
  const hostile = new Proxy(makeValidSnapshot(), {
    get(target, key) {
      if (key === 'engine') throw new Error('proxy boom');
      return target[key];
    },
  });
  assertTypedFailClosed(hostile, 'proxy throwing on engine get', 'engine');

  const { proxy, revoke } = Proxy.revocable(makeValidSnapshot(), {});
  revoke();
  assertTypedFailClosed(proxy, 'revoked proxy snapshot', 'snapshot');

  const revokedRuns = makeValidSnapshot();
  const inner = Proxy.revocable([{ kind: 'box', rect: [0, 0, 1, 1], instanceIndex: 0 }], {});
  inner.revoke();
  revokedRuns.renderedRuns = inner.proxy;
  assertTypedFailClosed(revokedRuns, 'revoked proxy renderedRuns', 'renderedRuns');
});

test('sparse rect holes are rejected (Array.every must not skip empty slots)', () => {
  const holes = makeValidSnapshot();
  const rect = new Array(4);
  rect[0] = 0;
  rect[1] = 0;
  rect[3] = 10;
  holes.renderedRuns[0].rect = rect;
  const r = assertStructuredFailure(holes, 'sparse rect with hole at index 2');
  assert.ok(r.errors.some((e) => e.includes('rect')), 'hole error must name rect');
});

test('throwing rect element getter fails closed with typed cause error', () => {
  const snap = makeValidSnapshot();
  const rect = [0, 0, 10, 10];
  throwingGetter(rect, '2');
  snap.renderedRuns[0].rect = rect;
  assertTypedFailClosed(snap, 'rect[2] throwing getter', 'renderedRuns[0].rect[2]');
});

test('inherited fields never satisfy own-field presence requirements', () => {
  const snap = Object.create(makeValidSnapshot());
  assertStructuredFailure(snap, 'all fields inherited via prototype');

  const engineOnly = makeValidSnapshot();
  const proto = Object.create(null);
  proto.engine = 'air-native';
  Object.setPrototypeOf(engineOnly, proto);
  delete engineOnly.engine;
  const r = assertStructuredFailure(engineOnly, 'engine inherited only');
  assert.ok(r.errors.some((e) => e.includes('missing required field: engine')));
});

test('preserved leniencies: occluded via prototype and non-enumerable still banned, negative size tolerated', () => {
  const protoRun = makeValidSnapshot();
  const run = Object.create({ occluded: true });
  run.kind = 'box';
  run.rect = [0, 0, 1, 1];
  run.instanceIndex = 0;
  protoRun.renderedRuns = [run];
  const rProto = assertStructuredFailure(protoRun, 'occluded via prototype');
  assert.ok(rProto.errors.some((e) => e.includes('occluded')));

  const hidden = makeValidSnapshot();
  Object.defineProperty(hidden.renderedRuns[0], 'occluded', { enumerable: false, value: false });
  assertStructuredFailure(hidden, 'non-enumerable occluded');

  const neg = makeValidSnapshot();
  neg.renderedRuns[0].rect = [0, 0, -5, 10];
  assert.equal(
    validateDiagnosticsSnapshot(neg).ok,
    true,
    'negative rect width/height stays tolerated by the frozen contract (gate-level check lives in render-run-check)',
  );
});

test('extra fields and self-reference do not affect verdict; results are fresh objects', () => {
  const snap = makeValidSnapshot();
  snap.self = snap;
  snap.extra = { anything: true };
  assert.deepEqual(validateDiagnosticsSnapshot(snap), { ok: true, errors: [] });

  const a = validateDiagnosticsSnapshot(makeValidSnapshot());
  const b = validateDiagnosticsSnapshot(makeValidSnapshot());
  assert.notEqual(a, b);
  assert.notEqual(a.errors, b.errors);
  a.errors.push('caller mutation');
  assert.deepEqual(b.errors, [], 'mutating one result must not leak into another');
});

test('validator returns structured failures for non-exceptional invalid inputs and throws on faults', () => {
  const circular = {};
  circular.self = circular;
  const structuredCases = [
    ['null', null],
    ['undefined', undefined],
    ['BigInt engine', { ...makeValidSnapshot(), engine: 1n }],
    ['circular engine', { ...makeValidSnapshot(), engine: circular }],
    ['array snapshot', []],
    ['function snapshot', () => {}],
    ['symbol snapshot', Symbol('snap')],
  ];
  for (const [label, snap] of structuredCases) {
    assertStructuredFailure(snap, label);
  }

  const exceptionalCases = [
    ['revoked top proxy', (() => { const p = Proxy.revocable(makeValidSnapshot(), {}); p.revoke(); return p.proxy; })(), 'snapshot'],
    ['throwing timing getter', throwingGetter(makeValidSnapshot(), 'timing'), 'timing'],
    ['throwing renderedRuns getter', throwingGetter(makeValidSnapshot(), 'renderedRuns'), 'renderedRuns'],
    ['throwing nonBlankSample getter', throwingGetter(makeValidSnapshot(), 'nonBlankSample'), 'nonBlankSample'],
  ];
  for (const [label, snap, field] of exceptionalCases) {
    assertTypedFailClosed(snap, label, field);
  }
});
