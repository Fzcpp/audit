import test from 'node:test';
import assert from 'node:assert/strict';
import { instrumentGL, UI_SCOPE, EXTERNAL_THREE_SCOPE } from '../../src/gpu-uploader/renderer-stats.mjs';
import { createMockGL } from './helpers.mjs';

test('invariant1187: resetFrameCounters returns the zeroed post-reset snapshot', () => {
  const gl = instrumentGL(createMockGL());
  gl.drawArraysInstanced(0, 0, 4, 3);
  const pre = gl.getFrameStats();
  assert.equal(pre.uiDrawCalls, 1);
  assert.equal(pre.frameIndex, 0);
  const returned = gl.resetFrameCounters();
  assert.equal(returned.uiDrawCalls, 0, 'resetFrameCounters must return the fresh zeroed snapshot');
  assert.equal(returned.drawArraysInstanced, 0);
  assert.equal(returned.instancesDrawn, 0);
  assert.equal(gl.getFrameStats().uiDrawCalls, 0);
});

test('invariant1187: exitExternalThree only pops an external-three frame', () => {
  const gl = instrumentGL(createMockGL());
  gl.enterScope('game');
  gl.exitExternalThree();
  assert.equal(gl.getScope(), 'game', 'exitExternalThree must not pop an unrelated scope');
  gl.drawArrays(0, 0, 3);
  const stats = gl.getFrameStats();
  assert.equal(stats.externalDrawCalls, 1);
  assert.equal(stats.uiDrawCalls, 0);
  gl.exitScope();

  // Nested external frames pop one at a time.
  gl.enterExternalThree();
  gl.enterExternalThree();
  assert.equal(gl.getScope(), EXTERNAL_THREE_SCOPE);
  gl.exitExternalThree();
  assert.equal(gl.getScope(), EXTERNAL_THREE_SCOPE);
  gl.exitExternalThree();
  assert.equal(gl.getScope(), UI_SCOPE);

  // Popping at the default frame is a no-op.
  gl.exitExternalThree();
  assert.equal(gl.getScope(), UI_SCOPE);
  assert.deepEqual(gl.getScopeStack(), [UI_SCOPE]);
});

test('invariant1187: reserved UI scopes can never become external buckets', () => {
  for (const reserved of ['ui-ir', 'audit-ui', 'ui', 'ui-ir-frame']) {
    const gl = instrumentGL(createMockGL(), { externalScopes: [reserved] });
    gl.enterScope(reserved);
    gl.drawArrays(0, 0, 3);
    gl.exitScope();
    const stats = gl.getFrameStats();
    assert.equal(stats.externalDrawCalls, 0, `${reserved} must stay in the UI bucket`);
    assert.equal(stats.uiDrawCalls, 1);
  }
  // Building the set from a single reserved string must be neutralised too.
  const gl2 = instrumentGL(createMockGL(), { externalScopes: 'audit-ui' });
  gl2.enterScope('audit-ui');
  gl2.drawArrays(0, 0, 3);
  gl2.exitScope();
  assert.equal(gl2.getFrameStats().uiDrawCalls, 1);
  assert.equal(gl2.getFrameStats().externalDrawCalls, 0);
});

test('invariant1187: non-numeric instance counts fail closed while valid numeric counts stay exact', () => {
  const raw = createMockGL();
  const gl = instrumentGL(raw);
  for (const call of [
    () => gl.drawArraysInstanced(0, 0, 4, Symbol('n')),
    () => gl.drawElementsInstanced(0, 6, 0, 0, Symbol('n')),
  ]) {
    assert.throws(call, (err) => {
      assert.equal(err.name, 'RendererStatsError');
      assert.equal(err.code, 'RSTATS_INVALID_COUNT');
      assert.ok(err.cause instanceof TypeError);
      return true;
    });
  }
  assert.equal(raw.callsTo('drawArraysInstanced').length, 0, 'failed conversion never reaches raw GL');
  assert.equal(raw.callsTo('drawElementsInstanced').length, 0);
  let stats = gl.getFrameStats();
  assert.equal(stats.instancesDrawn, 0);
  assert.equal(stats.uiInstancesDrawn, 0);
  assert.equal(stats.drawCalls, 0, 'failed conversion leaves draw counters untouched');

  // Non-positive and NaN numeric counts draw normally with zero instances.
  gl.drawArraysInstanced(0, 0, 4, 0);
  gl.drawArraysInstanced(0, 0, 4, NaN);
  assert.equal(gl.getFrameStats().drawCalls, 2);
  assert.equal(gl.getFrameStats().instancesDrawn, 0);

  // Fractional counts floor instead of leaking fractional instance totals.
  gl.drawArraysInstanced(0, 0, 4, 2.9);
  stats = gl.getFrameStats();
  assert.equal(stats.instancesDrawn, 2);
  assert.ok(Number.isInteger(stats.instancesDrawn));

  // BigInt counts convert to numbers without throwing.
  assert.doesNotThrow(() => gl.drawArraysInstanced(0, 0, 4, 3n));
  stats = gl.getFrameStats();
  assert.equal(stats.instancesDrawn, 5);
});

test('invariant1187: program-switch detection uses Object.is so NaN/+-0 stay stable', () => {
  const gl = instrumentGL(createMockGL());
  gl.useProgram(NaN);
  gl.useProgram(NaN);
  assert.equal(gl.getFrameStats().programSwitches, 1, 'rebinding the same NaN token is not a switch');

  const gl2 = instrumentGL(createMockGL());
  gl2.useProgram(-0);
  gl2.useProgram(-0);
  assert.equal(gl2.getFrameStats().programSwitches, 1);
  gl2.useProgram(0);
  assert.equal(gl2.getFrameStats().programSwitches, 2, '-0 -> +0 is a real switch');
});

test('invariant1187: buffer byte counters never go negative or poison totals', () => {
  const gl = instrumentGL(createMockGL());
  // Numeric size form: a negative size must clamp to zero bytes.
  // The mock throws RangeError on negative Uint8Array length, so observe
  // through a minimal hand-rolled context instead of the typed-array mock.
  const minimalCalls = [];
  const minimal = {
    FRAMEBUFFER: 0x8d40, DRAW_FRAMEBUFFER: 0x8ca9, READ_FRAMEBUFFER: 0x8ca8,
    bufferData(...a) { minimalCalls.push(a); },
    bufferSubData(...a) { minimalCalls.push(a); },
  };
  const mgl = instrumentGL(minimal);
  mgl.bufferData(0, -16, 0);
  mgl.bufferData(0, NaN, 0);
  mgl.bufferData(0, Infinity, 0);
  mgl.bufferData(0, 2.7, 0);
  assert.equal(mgl.getFrameStats().bufferData, 4);
  assert.equal(mgl.getFrameStats().bufferDataBytes, 2, 'only the floored positive size counts');
  assert.equal(minimalCalls.length, 4, 'underlying calls still executed');

  // The 5-arg bufferSubData overload must floor/validate its length operand.
  mgl.bufferSubData(0, 0, new Uint8Array(4), 0, 1.9);
  mgl.bufferSubData(0, 0, new Uint8Array(4), 0, -3);
  assert.equal(mgl.getFrameStats().bufferSubDataBytes, 1);

  // A throwing byteLength getter fails closed with a typed cause error rather
  // than silently degrading byte accounting to 0 bytes.
  const hostile = {};
  Object.defineProperty(hostile, 'byteLength', { get() { throw new Error('byteLength boom'); } });
  const beforeCount = mgl.getFrameStats().bufferData;
  assert.throws(() => mgl.bufferData(0, hostile, 0), (err) => {
    assert.equal(err.code, 'RSTATS_SOURCE_BYTES_UNMEASURED');
    assert.equal(err.cause?.message, 'byteLength boom');
    return true;
  });
  assert.equal(mgl.getFrameStats().bufferDataBytes, 2, 'byte totals unchanged after failed byteLength read');
  assert.equal(mgl.getFrameStats().bufferData, beforeCount, 'failed byteLength read never records an upload');
});

test('invariant1187: scope stack stays valid under re-entrant reset inside external frames', () => {
  const gl = instrumentGL(createMockGL());
  gl.enterScope('game');
  gl.markExternalThreeFrame(() => {
    gl.resetFrameCounters();
  });
  assert.equal(typeof gl.getScope(), 'string', 'scope must resolve to a string after re-entrant reset');
  assert.equal(gl.getScope(), UI_SCOPE);
  assert.deepEqual(gl.getScopeStack(), [UI_SCOPE]);

  // A re-entrant reset is an explicit frame boundary: the pre-reset draw is
  // zeroed with the old frame and draws afterwards classify against the
  // restored default scope (the external frame does not resurrect).
  const gl2 = instrumentGL(createMockGL());
  gl2.markExternalThreeFrame(() => {
    gl2.drawArrays(0, 0, 3);
    gl2.resetFrameCounters();
    gl2.drawElements(0, 6, 0, 0);
  });
  assert.equal(typeof gl2.getScope(), 'string');
  assert.equal(gl2.getScope(), UI_SCOPE);
  const stats = gl2.getFrameStats();
  assert.equal(stats.drawCalls, 1, 'pre-reset draw was zeroed with the frame');
  assert.equal(stats.uiDrawCalls + stats.externalDrawCalls, 1, 'post-reset draw classified exactly once');
});

test('invariant1187: onDraw receives a detached copy and cannot rewrite the underlying call', () => {
  const raw = createMockGL();
  let seen = null;
  const gl = instrumentGL(raw, {
    onDraw(name, args, scope) {
      seen = { name, scope, count: args[2] };
      args[2] = 999;
      args.push('injected');
    },
  });
  gl.drawArrays(0, 0, 3);
  assert.equal(seen.name, 'drawArrays');
  assert.equal(seen.count, 3);
  assert.equal(seen.scope, UI_SCOPE);
  assert.equal(raw.callsTo('drawArrays').length, 1);
  assert.equal(raw.callsTo('drawArrays')[0].args[2], 3, 'observer mutation must not reach the raw GL call');
  assert.equal(raw.callsTo('drawArrays')[0].args.length, 3);
});

test('invariant1187: options are captured at construction and null is tolerated', () => {
  assert.doesNotThrow(() => instrumentGL(createMockGL(), null), 'null options bag is tolerated as empty');

  const opts = { defaultScope: 'ui-ir' };
  const gl = instrumentGL(createMockGL(), opts);
  opts.defaultScope = 'game';
  gl.resetFrameCounters();
  assert.equal(gl.getScope(), UI_SCOPE, 'mutating the options bag after construction must not move the default scope');
  gl.drawArrays(0, 0, 3);
  assert.equal(gl.getFrameStats().uiDrawCalls, 1);
  assert.equal(gl.getFrameStats().externalDrawCalls, 0);

  // A custom defaultScope is still honoured and also captured.
  const opts2 = { defaultScope: 'game' };
  const gl2 = instrumentGL(createMockGL(), opts2);
  opts2.defaultScope = 'ui-ir';
  gl2.resetFrameCounters();
  assert.equal(gl2.getScope(), 'game');
});

test('invariant1187: hostile option getters fail closed with typed cause errors', () => {
  const hostileScope = {};
  Object.defineProperty(hostileScope, 'defaultScope', { get() { throw new Error('defaultScope boom'); } });
  assert.throws(() => instrumentGL(createMockGL(), hostileScope), (err) => {
    assert.equal(err.code, 'RSTATS_INVALID_OPTIONS');
    assert.equal(err.cause?.message, 'defaultScope boom');
    return true;
  });

  const hostileOnDraw = {};
  Object.defineProperty(hostileOnDraw, 'onDraw', { get() { throw new Error('onDraw boom'); } });
  assert.throws(() => instrumentGL(createMockGL(), hostileOnDraw), (err) => {
    assert.equal(err.code, 'RSTATS_INVALID_OPTIONS');
    assert.equal(err.cause?.message, 'onDraw boom');
    return true;
  });
});

test('invariant1187: invalid externalScopes shapes fail with TypeError and never half-instrument blindly', () => {
  assert.throws(
    () => instrumentGL(createMockGL(), { externalScopes: 42 }),
    TypeError,
  );
  assert.throws(
    () => instrumentGL(createMockGL(), { externalScopes: ['ok-scope', 7] }),
    TypeError,
  );
  assert.throws(
    () => instrumentGL(createMockGL(), { externalScopes: [null] }),
    TypeError,
  );
  // Valid string/iterable forms keep working (documented behaviour).
  const gl = instrumentGL(createMockGL(), { externalScopes: ['custom-a', 'custom-b'] });
  gl.enterScope('custom-b');
  gl.drawArrays(0, 0, 3);
  gl.exitScope();
  assert.equal(gl.getFrameStats().externalDrawCalls, 1);
});

test('invariant1187: cumulative stats stay detached and isolated from frame resets', () => {
  const gl = instrumentGL(createMockGL());
  gl.drawArrays(0, 0, 3);
  const c1 = gl.getCumulativeStats();
  c1.methodCounts.drawArrays = 999;
  c1.uiMethodCounts.drawArrays = 999;
  c1.drawArrays = 999;
  const c2 = gl.getCumulativeStats();
  assert.equal(c2.methodCounts.drawArrays, 1, 'cumulative snapshot is detached');
  assert.equal(c2.uiMethodCounts.drawArrays, 1);
  assert.equal(c2.drawArrays, 1);

  gl.resetFrameCounters();
  gl.drawArrays(0, 0, 3);
  assert.equal(gl.getCumulativeStats().drawArrays, 2, 'cumulative survives frame reset');
  assert.equal(gl.getFrameStats().drawArrays, 1);
});

test('invariant1187: exported method-name tables stay frozen and internally consistent', async () => {
  const mod = await import('../../src/gpu-uploader/renderer-stats.mjs');
  assert.ok(Object.isFrozen(mod.DRAW_METHOD_NAMES));
  assert.ok(Object.isFrozen(mod.COUNTED_METHOD_NAMES));
  assert.ok(Object.isFrozen(mod.DEFAULT_EXTERNAL_SCOPES));
  for (const name of mod.DRAW_METHOD_NAMES) {
    assert.ok(mod.COUNTED_METHOD_NAMES.includes(name), `${name} must be counted`);
  }
  assert.throws(() => { mod.DRAW_METHOD_NAMES.push('drawArraysFake'); }, TypeError);
});

test('invariant1187: enterScope rejects non-string names without disturbing the stack', () => {
  const gl = instrumentGL(createMockGL());
  for (const bad of ['', null, undefined, 7, {}]) {
    assert.throws(() => gl.enterScope(bad), TypeError);
    assert.equal(gl.getScope(), UI_SCOPE);
    assert.deepEqual(gl.getScopeStack(), [UI_SCOPE]);
  }
  assert.throws(() => gl.markExternalThreeFrame(null), TypeError);
  assert.equal(gl.getScope(), UI_SCOPE);
});

test('invariant1187: getScopeStack returns a detached copy', () => {
  const gl = instrumentGL(createMockGL());
  gl.enterScope('game');
  const stack = gl.getScopeStack();
  stack.pop();
  stack.push('external-three');
  assert.deepEqual(gl.getScopeStack(), [UI_SCOPE, 'game']);
  assert.equal(gl.getScope(), 'game');
});
