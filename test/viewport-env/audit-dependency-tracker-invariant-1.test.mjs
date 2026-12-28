import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EnvDependencyRegistry,
  DependencyTracker,
} from '../../src/viewport-env/dependency-tracker.mjs';
import {
  ENV_W,
  ENV_H,
  ENV_ROOT_PX,
  ENV_HOVER,
  createEnvState,
} from '../../src/viewport-env/env-state.mjs';

// M1146: public-contract hardening for EnvDependencyRegistry.
// Each test names the original-code failure it locks against. Valid inputs
// are asserted alongside so the hardening cannot silently narrow the API.

function newRegistry(extra = {}) {
  return new EnvDependencyRegistry({
    envState: { width: 800, height: 600, rootPx: 16 },
    ...extra,
  });
}

function assertTypeError(fn, pattern) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof TypeError, `expected TypeError, got ${err?.constructor?.name}: ${err?.message}`);
    if (pattern) assert.match(String(err.message), pattern);
    return true;
  });
}

test('M1146 constructor: Symbol.prototype-less hostile proxies become default env; throwing getters never leak', () => {
  // Throwing getter on .width: EnvState validation would throw TypeError
  // with the original getter error escaping through `options.width`.
  // Hardened constructor reads via safe accessors and falls back to defaults.
  const hostile = {};
  Object.defineProperty(hostile, 'width', {
    get() { throw new Error('getter boom'); },
    enumerable: true,
  });
  const reg = new EnvDependencyRegistry(hostile);
  assert.equal(reg.envState.width, 1024, 'throwing width getter falls back to default width');
  assert.equal(reg.envState.height, 768);

  // Throwing getter on envState identity check must not throw.
  const thief = {};
  Object.defineProperty(thief, '__isEnvState', {
    get() { throw new Error('isEnvState boom'); },
  });
  const reg2 = new EnvDependencyRegistry({ envState: thief });
  assert.ok(reg2.envState.width >= 0);
});

test('M1146 constructor: BigInt / object-coercing env values reject with TypeError, not RangeError crash', () => {
  assertTypeError(
    () => new EnvDependencyRegistry({ envState: { width: 10n, height: 600 } }),
    /width/,
  );
});

test('M1146 registerTemplate: empty-string and boolean templateIds reject (TypeError), valid ids still work', () => {
  const reg = newRegistry();
  assertTypeError(() => reg.registerTemplate(''), /templateId/);
  assertTypeError(() => reg.registerTemplate(true), /templateId/);
  assertTypeError(() => reg.registerTemplate(null), /templateId/);
  assertTypeError(() => reg.registerTemplate(undefined), /templateId/);
  assertTypeError(() => reg.registerTemplate(Symbol('x')), /templateId/);
  assert.equal(reg.size, 0, 'rejected ids never enter the registry');
  const rec = reg.registerTemplate('tpl-ok', { mediaQueries: ['(min-width: 600px)'] });
  assert.equal(rec.templateId, 'tpl-ok');
  assert.equal(reg.hasTemplate('tpl-ok'), true);
  // Numeric ids remain valid (Map keyed, String-compared in error paths).
  const numRec = reg.registerTemplate(42, { mediaQueries: ['(min-width: 600px)'] });
  assert.equal(numRec.templateId, 42);
});

test('M1146 registerTemplate: hostile options (throwing getters) reject with TypeError and leave registry unchanged', () => {
  const reg = newRegistry();
  const evil = {};
  Object.defineProperty(evil, 'mediaQueries', {
    get() { throw new Error('mediaQueries boom'); },
  });
  assertTypeError(() => reg.registerTemplate('tpl-evil', evil), /registerTemplate|mediaQueries/);
  assert.equal(reg.hasTemplate('tpl-evil'), false);
  assert.equal(reg.size, 0);
});

test('M1146 registerTemplate: opts.envMask hardening — NaN/Infinity/BigInt/object never poison envMask or leak non-TypeError', () => {
  const reg = newRegistry();
  // NaN mask must be ignored (0 bits), not NaN-poisoned.
  const recNaN = reg.registerTemplate('tpl-nan', { mediaQueries: ['(min-width: 600px)'], envMask: NaN });
  assert.equal(recNaN.envMask & ENV_H, 0, 'NaN envMask ignored');
  assert.equal(recNaN.envMask & ENV_W, ENV_W);
  assert.ok(Number.isFinite(recNaN.envMask));

  // BigInt mask: Number(undefined) path — must not throw RangeError from bitwise ops later.
  const recBig = reg.registerTemplate('tpl-big', { mediaQueries: ['(min-width: 600px)'], envMask: 10n });
  assert.ok(Number.isFinite(recBig.envMask), 'BigInt envMask coerced to finite number or ignored');
  const res = reg.applyEnvChange({ width: 900 });
  assert.ok(res, 'applyEnvChange after BigInt mask does not crash');

  // Throwing envMask getter: TypeError from registerTemplate, registry unchanged.
  const evil = {};
  Object.defineProperty(evil, 'envMask', {
    get() { throw new Error('envMask boom'); },
  });
  assertTypeError(() => reg.registerTemplate('tpl-evilmask', evil));
  assert.equal(reg.hasTemplate('tpl-evilmask'), false);
});

test('M1146 registerTemplate: cyclic / self-referencing declarations and deeply nested styles do not hang or crash', () => {
  const reg = newRegistry();
  const cyclic = { width: '10rem' };
  cyclic.self = cyclic;
  // Original code recursed Object.values infinitely -> RangeError stack overflow.
  const rec = reg.registerTemplate('tpl-cyc', { declarations: cyclic });
  assert.ok(rec.envMask & ENV_ROOT_PX, 'top-level rem still detected before the cycle');
  assert.ok(Number.isFinite(rec.envMask));

  const deep = { a: { b: { c: { d: { 'padding-top': 'env(safe-area-inset-top)' } } } } };
  const rec2 = reg.registerTemplate('tpl-deep', { declarations: deep });
  assert.ok(Number.isFinite(rec2.envMask));

  const arrCycle = [];
  arrCycle.push(arrCycle);
  arrCycle.push('10rem');
  const rec3 = reg.registerTemplate('tpl-arrcyc', { declarations: arrCycle });
  assert.ok(rec3.envMask & ENV_ROOT_PX);
});

test('M1146 registerTemplate: prototype-pollution keys in options do not mutate Object.prototype', () => {
  const reg = newRegistry();
  const protoBefore = Object.prototype.polluted;
  const payload = JSON.parse('{"__proto__":{"polluted":"yes"},"mediaQueries":["(min-width: 600px)"]}');
  const rec = reg.registerTemplate('tpl-proto', payload);
  assert.equal(Object.prototype.polluted, protoBefore, 'Object.prototype untouched');
  assert.equal({}.polluted, undefined);
  assert.ok(rec.envMask & ENV_W);
});

test('M1146 registerTemplate: input mutation isolation — caller array/object mutated after register does not leak', () => {
  const reg = newRegistry();
  const queries = ['(min-width: 600px)'];
  const rec = reg.registerTemplate('tpl-iso', { mediaQueries: queries });
  queries[0] = '(max-width: 1px)';
  queries.push('(hover: none)');
  assert.deepEqual(reg.getTemplate('tpl-iso').mediaQueries, ['(min-width: 600px)']);
  // Mutating the returned record must not corrupt internal entry.
  rec.envMask = 0;
  rec.mediaQueries[0] = 'bogus';
  const stored = reg.getTemplate('tpl-iso');
  assert.equal(stored.envMask & ENV_W, ENV_W);
  assert.equal(stored.mediaQueries[0], '(min-width: 600px)');
});

test('M1146 registerTemplate: idempotent re-register with hostile-equal inputs returns same record without recompile', () => {
  const reg = newRegistry();
  const first = reg.registerTemplate('tpl-idem', { mediaQueries: ['(min-width: 600px)'] });
  const second = reg.registerTemplate('tpl-idem', { mediaQueries: ['(min-width: 600px)'] });
  assert.equal(first, second);
});

test('M1146 registerInstance: empty-string / boolean / Symbol instanceIds reject; unknown template still Error', () => {
  const reg = newRegistry();
  reg.registerTemplate('tpl-a', { mediaQueries: ['(min-width: 600px)'] });
  assertTypeError(() => reg.registerInstance({ instanceId: '', templateId: 'tpl-a' }), /instanceId/);
  assertTypeError(() => reg.registerInstance({ instanceId: true, templateId: 'tpl-a' }), /instanceId/);
  assertTypeError(() => reg.registerInstance({ instanceId: null, templateId: 'tpl-a' }), /instanceId/);
  assertTypeError(() => reg.registerInstance(''), /instanceId|templateId/);
  // Unknown template keeps plain Error (not TypeError) — documented behaviour.
  assert.throws(
    () => reg.registerInstance({ instanceId: 'i1', templateId: 'nope' }),
    (err) => err instanceof Error && !(err instanceof TypeError),
  );
  // Throwing templateId getter -> TypeError, no leaked custom error message type.
  const evil = { instanceId: 'i-evil' };
  Object.defineProperty(evil, 'templateId', {
    get() { throw new Error('templateId boom'); },
  });
  assertTypeError(() => reg.registerInstance(evil));
  assert.equal(reg.instances.has('i-evil'), false);
});

test('M1146 registerInstance: spec as non-object primitive with maybeOptions still validated', () => {
  const reg = newRegistry();
  reg.registerTemplate('tpl-a', { mediaQueries: ['(min-width: 600px)'] });
  // Legacy call form: registerInstance(id, {templateId}) keeps working.
  const out = reg.registerInstance('inst-legacy', { templateId: 'tpl-a' });
  assert.equal(out.instanceId, 'inst-legacy');
  assert.deepEqual(reg.getInstancesForTemplate('tpl-a'), ['inst-legacy']);
});

test('M1146 describeInstanceDeps hardening: throwing viewportDependencies iterable rejects cleanly', () => {
  const reg = newRegistry();
  reg.registerTemplate('tpl-a', { mediaQueries: ['(min-width: 600px)'] });
  const evilSet = new Set(['width']);
  // Poison iteration by replacing [Symbol.iterator].
  evilSet[Symbol.iterator] = function* () { throw new Error('iter boom'); };
  const spec = { instanceId: 'i-poison', templateId: 'tpl-a', viewportDependencies: evilSet };
  // Should not leak the raw iterator error as an unexpected crash mid-registration;
  // either TypeError or a clean registration with no partial state.
  let threwTypeError = false;
  try {
    reg.registerInstance(spec);
  } catch (err) {
    threwTypeError = err instanceof TypeError;
    assert.ok(threwTypeError, `expected TypeError, got ${err?.constructor?.name}`);
  }
  if (threwTypeError) assert.equal(reg.instances.has('i-poison'), false);
});

test('M1146 applyEnvChange: Symbol / BigInt / throwing-getter patches reject with TypeError and registry stays consistent', () => {
  const reg = newRegistry();
  reg.registerTemplate('tpl-w', { mediaQueries: ['(min-width: 900px)'] });

  assertTypeError(() => reg.applyEnvChange(Symbol('patch')), /applyEnvChange/);
  assertTypeError(() => reg.applyEnvChange(42), /applyEnvChange/);
  assertTypeError(() => reg.applyEnvChange('width=900'), /applyEnvChange/);
  assertTypeError(() => reg.applyEnvChange(10n), /applyEnvChange/);

  const evil = {};
  Object.defineProperty(evil, 'width', {
    get() { throw new Error('width boom'); },
  });
  assertTypeError(() => reg.applyEnvChange(evil));

  assert.equal(reg.envState.width, 800, 'width unchanged after rejected patches');
  assert.equal(reg.envState.height, 600);
  assert.equal(reg.size, 1);

  // Valid patch still works afterwards.
  const res = reg.applyEnvChange({ width: 1000 });
  assert.deepEqual(res.mediaFlips, [
    { templateId: 'tpl-w', query: '(min-width: 900px)', from: false, to: true },
  ]);
});

test('M1146 applyEnvChange: __proto__ / constructor keys in patch do not pollute prototype or env', () => {
  const reg = newRegistry();
  reg.registerTemplate('tpl-w', { mediaQueries: ['(min-width: 900px)'] });
  const payload = JSON.parse('{"__proto__":{"polluted":"yes"},"width":1000}');
  // JSON.parse creates own __proto__ data property; Object.entries exposes it.
  // The tracker must not assign it onto any plain {} in a polluting way.
  let threw = false;
  try {
    reg.applyEnvChange(payload);
  } catch (err) {
    threw = true;
    assert.ok(err instanceof TypeError || err instanceof RangeError, `unexpected error type ${err?.constructor?.name}`);
  }
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal({}.polluted, undefined);
  if (!threw) {
    // If accepted, width applied but prototype clean; if rejected, also fine.
    assert.ok(reg.envState.width === 800 || reg.envState.width === 1000);
  } else {
    assert.equal(reg.envState.width, 800, 'rejected polluting patch leaves width unchanged');
  }

  // '__proto__' as feature name via setFeature must fail closed.
  assert.throws(() => reg.applyEnvChange({ feature: '__proto__', value: { polluted: 1 } }));
  assert.equal(Object.prototype.polluted, undefined);
});

test('M1146 applyEnvChange: -0 width after 0 is a valid no-change (no invented flip)', () => {
  const reg = newRegistry();
  reg.registerTemplate('tpl-w', { mediaQueries: ['(min-width: 900px)'] });
  const toZero = reg.applyEnvChange({ width: 0 });
  assert.equal(toZero.changedEnvBits & ENV_W, ENV_W, '800 -> 0 is a real change');
  assert.equal(reg.envState.width, 0);
  const res = reg.applyEnvChange({ width: -0 });
  assert.equal(res.changedEnvBits & ENV_W, 0, '0 -> -0 must not invent a width flip');
  assert.deepEqual(res.mediaFlips, []);
});

test('M1146 setViewport/setRootPx wrappers: hostile arguments surface as TypeError, env unchanged', () => {
  const reg = newRegistry();
  reg.registerTemplate('tpl-w', { mediaQueries: ['(min-width: 900px)'] });
  assertTypeError(() => reg.setViewport(Symbol('x')), /applyEnvChange|setViewport/);
  assertTypeError(() => reg.setViewport(10n), /applyEnvChange|setViewport/);
  assert.equal(reg.envState.width, 800);
  // setRootPx with BigInt must be TypeError, not RangeError from positive().
  assertTypeError(() => reg.setRootPx(16n));
  assert.equal(reg.envState.rootPx, 16);
  // Valid wrappers still work.
  const r = reg.setRootPx(20);
  assert.equal(r.changedEnvBits & ENV_ROOT_PX, ENV_ROOT_PX);
});

test('M1146 bindLayoutScheduler: hostile schedulers reject with TypeError; throwing viewports handled', () => {
  const reg = newRegistry();
  reg.registerTemplate('tpl-w', { mediaQueries: ['(min-width: 600px)'] });

  assertTypeError(
    () => reg.bindLayoutScheduler(null),
    /bindLayoutScheduler/,
  );
  assertTypeError(
    () => reg.bindLayoutScheduler({}),
    /bindLayoutScheduler/,
  );
  assertTypeError(
    () => reg.bindLayoutScheduler({ setViewport: 'not-a-function' }),
    /bindLayoutScheduler/,
  );
  const evilSched = {};
  Object.defineProperty(evilSched, 'setViewport', {
    get() { throw new Error('sched boom'); },
  });
  assertTypeError(() => reg.bindLayoutScheduler(evilSched));

  // Throwing viewport getter during sync must not leak a raw error mid-bind
  // leaving a half-bound scheduler.
  const sched = {
    viewport: null,
    setViewport() { return { changed: false }; },
  };
  Object.defineProperty(sched, 'viewport', {
    get() { throw new Error('viewport boom'); },
  });
  // Either bind succeeds ignoring the viewport, or throws TypeError with
  // scheduler left unbound.
  let bound = null;
  try {
    bound = reg.bindLayoutScheduler(sched);
  } catch (err) {
    assert.ok(err instanceof TypeError, `expected TypeError got ${err?.constructor?.name}`);
    assert.equal(reg.scheduler, null, 'failed bind leaves scheduler null');
  }
  if (bound) {
    assert.equal(reg.scheduler, sched);
    const unbindResult = bound.unbind();
    assert.equal(unbindResult, undefined);
  }
});

test('M1146 bindLayoutScheduler binding.setViewport with hostile args: TypeError, scheduler not called with garbage', () => {
  const reg = newRegistry();
  reg.registerTemplate('tpl-w', { mediaQueries: ['(min-width: 600px)'] });
  let schedCalls = 0;
  const sched = {
    viewport: { width: 800, height: 600, dpr: 1, rootPx: 16, initialized: false },
    setViewport() { schedCalls += 1; return { changed: false }; },
  };
  const binding = reg.bindLayoutScheduler(sched);
  schedCalls = 0;
  assertTypeError(() => binding.setViewport(Symbol('w')));
  assertTypeError(() => binding.setViewport(10n, 600));
  assert.equal(schedCalls, 0, 'scheduler.setViewport never invoked with invalid geometry');
  // Valid object form still routes through applyEnvChange.
  const res = binding.setViewport({ width: 900 });
  assert.equal(res.changedEnvBits & ENV_W, ENV_W);
});

test('M1146 getTemplate/hasTemplate/unregister with hostile ids: no throw, no coercion surprise', () => {
  const reg = newRegistry();
  reg.registerTemplate('tpl-a', { mediaQueries: ['(min-width: 600px)'] });
  // Symbol ids: Map.get with Symbol is fine and returns nothing.
  assert.equal(reg.getTemplate(Symbol('x')), undefined);
  assert.equal(reg.hasTemplate(Symbol('x')), false);
  assert.equal(reg.unregisterTemplate(Symbol('x')), false);
  assert.equal(reg.unregisterInstance(Symbol('x')), false);
  assert.deepEqual(reg.getInstancesForTemplate(Symbol('x')), []);
  // Object ids with throwing toString must not be coerced by has/get paths.
  const evilId = {
    toString() { throw new Error('toString boom'); },
  };
  assert.equal(reg.getTemplate(evilId), undefined);
  assert.equal(reg.hasTemplate(evilId), false);
  assert.equal(reg.size, 1, 'hostile lookups never mutate the registry');
});

test('M1146 stats/result copies: mutating returned objects does not corrupt internal state', () => {
  const reg = newRegistry();
  reg.registerTemplate('tpl-w', { mediaQueries: ['(min-width: 600px)'] });
  reg.applyEnvChange({ width: 900 });
  const stats = reg.getStats();
  stats.evaluateCalls = 999999;
  assert.notEqual(reg.getStats().evaluateCalls, 999999);
  const actions = reg.getActions();
  actions.length = 0;
  assert.ok(reg.getActions().length > 0);
  reg.resetStats();
  assert.deepEqual(reg.getStats(), {
    evaluateCalls: 0, flipChecks: 0, affectedCount: 0, lastChangedBits: 0,
  });
});

test('M1146 registerTemplate: hostile declaration containers reject with TypeError (no silent swallow)', () => {
  const reg = newRegistry();
  const evilDecl = {};
  Object.defineProperty(evilDecl, 'width', {
    get() { throw new Error('decl boom'); },
    enumerable: true,
  });
  assertTypeError(() => reg.registerTemplate('tpl-evildecl', { declarations: evilDecl }));
  assert.equal(reg.hasTemplate('tpl-evildecl'), false);

  const evilFeatures = {};
  Object.defineProperty(evilFeatures, 'hover', {
    get() { throw new Error('feat boom'); },
    enumerable: true,
  });
  assertTypeError(() => reg.registerTemplate('tpl-evilfeat', { features: evilFeatures }));
  assert.equal(reg.hasTemplate('tpl-evilfeat'), false);

  const evilMq = { [Symbol.iterator]() { throw new Error('mqiter boom'); } };
  assertTypeError(() => reg.registerTemplate('tpl-evilmq', { mediaQueries: evilMq }), /registerTemplate/);
  assert.equal(reg.hasTemplate('tpl-evilmq'), false);
  assert.equal(reg.size, 0);
});

test('M1146 applyEnvChange: hostile features container rejects with TypeError and rolls back width', () => {
  const reg = newRegistry();
  reg.registerTemplate('tpl-w', { mediaQueries: ['(min-width: 900px)'] });
  const evilFeatures = {};
  Object.defineProperty(evilFeatures, 'hover', {
    get() { throw new Error('feat boom'); },
    enumerable: true,
  });
  assertTypeError(() => reg.applyEnvChange({ width: 1000, features: evilFeatures }));
  assert.equal(reg.envState.width, 800, 'width rolled back after hostile features rejection');
});

test('M1146 onEnvChange throw: surfaces as TypeError with cause, env and lastResult already committed', () => {
  const reg = new EnvDependencyRegistry({
    envState: { width: 800, height: 600, rootPx: 16 },
    onEnvChange() { throw new Error('listener boom'); },
  });
  reg.registerTemplate('tpl-w', { mediaQueries: ['(min-width: 600px)'] });
  let caught = null;
  try {
    reg.applyEnvChange({ width: 900 });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof TypeError, `expected TypeError, got ${caught?.constructor?.name}`);
  assert.equal(caught.cause?.message, 'listener boom');
  assert.equal(reg.envState.width, 900);
  assert.ok(reg.lastResult && reg.lastResult.changedEnvBits & ENV_W);
  assert.equal(reg.getTemplate('tpl-w').mediaQueryMatches[0], true);
});

test('M1146 scheduler forwarding: throwing setViewport restores record flags and propagates', () => {
  const reg = newRegistry();
  reg.registerTemplate('tpl-w', { mediaQueries: ['(min-width: 600px)'] });
  reg.registerInstance('i1', { templateId: 'tpl-w' });
  const record = {
    instanceId: 'i1',
    templateId: 'tpl-w',
    dependsOnViewport: 'ORIG-VP',
    dependsOnRootPx: 'ORIG-RP',
    viewportDependencies: new Set(),
    cbFollowsViewport: false,
  };
  const sched = {
    records: new Map([['i1', record]]),
    viewport: { initialized: false, width: 800, height: 600, dpr: 1, rootPx: 16 },
    setViewport() { throw new Error('sched boom'); },
  };
  reg.bindLayoutScheduler(sched);
  // bind itself syncs instance deps onto the record (ORIG-* sentinel values
  // are overwritten by _applyInstanceDependenciesToScheduler at bind time),
  // so capture the post-bind baseline before the throwing change.
  const baselineVp = record.dependsOnViewport;
  const baselineRp = record.dependsOnRootPx;
  const baselineVd = record.viewportDependencies;
  const baselineCb = record.cbFollowsViewport;
  assert.throws(() => reg.applyEnvChange({ width: 900 }), /sched boom/);
  assert.equal(record.dependsOnViewport, baselineVp, 'dependsOnViewport restored after scheduler throw');
  assert.equal(record.dependsOnRootPx, baselineRp, 'dependsOnRootPx restored after scheduler throw');
  assert.equal(record.viewportDependencies, baselineVd);
  assert.equal(record.cbFollowsViewport, baselineCb);
  assert.equal(reg.envState.width, 900, 'env change itself committed before forwarding');
  assert.equal(reg.lastResult, null, 'lastResult not yet assigned when forwarding throws');
});

test('M1146 valid-behavior anchors: normal register/apply/instance/scheduler flows unchanged', () => {
  const reg = newRegistry();
  reg.registerTemplate('tpl-w', { mediaQueries: ['(min-width: 900px)'] });
  reg.registerTemplate('tpl-h', { mediaQueries: ['(max-height: 650px)'] });
  reg.registerInstance('i-w', { templateId: 'tpl-w' });
  const res = reg.applyEnvChange({ width: 1000 });
  assert.equal(res.changedEnvBits & ENV_W, ENV_W);
  assert.deepEqual(res.affectedTemplateIds, ['tpl-w']);
  assert.equal(res.unaffectedCount, 1);
  const env = createEnvState({ width: 800, height: 600 });
  assert.equal(env.width, 800);
  // DependencyTracker alias still exported and identical.
  assert.equal(DependencyTracker, EnvDependencyRegistry);
});

test('M1146-R2 bindLayoutScheduler: invalid sync viewport (BigInt width) throws TypeError and leaves scheduler/binding null', () => {
  const reg = newRegistry();
  reg.registerTemplate('tpl-w', { mediaQueries: ['(min-width: 600px)'] });
  const sched = {
    viewport: { width: 10n, height: 600, dpr: 1, rootPx: 16, initialized: true },
    setViewport() { return { changed: false }; },
  };
  assertTypeError(() => reg.bindLayoutScheduler(sched));
  assert.equal(reg.scheduler, null, 'failed sync leaves scheduler unassigned');
  assert.equal(reg.schedulerBinding, null, 'failed sync leaves binding unassigned');
  assert.equal(reg.envState.width, 800, 'invalid sync patch rolled back by applyEnvChange');
  // A later valid bind still succeeds (rollback leaves no poisoned state).
  const good = {
    viewport: { width: 800, height: 600, dpr: 1, rootPx: 16, initialized: true },
    setViewport() { return { changed: false }; },
  };
  const binding = reg.bindLayoutScheduler(good);
  assert.equal(reg.scheduler, good);
  assert.equal(reg.schedulerBinding, binding);
});

test('M1146-R2 bindLayoutScheduler: scheduler.setViewport throwing during sync restores scheduler/binding to null', () => {
  const reg = newRegistry();
  reg.registerTemplate('tpl-w', { mediaQueries: ['(min-width: 600px)'] });
  reg.registerInstance('i-w', { templateId: 'tpl-w' });
  const sched = {
    viewport: { width: 900, height: 600, dpr: 1, rootPx: 16, initialized: true },
    setViewport() { throw new Error('sched sync boom'); },
  };
  assert.throws(() => reg.bindLayoutScheduler(sched), /sched sync boom/);
  assert.equal(reg.scheduler, null, 'failed sync leaves scheduler unassigned');
  assert.equal(reg.schedulerBinding, null, 'failed sync leaves binding unassigned');
  // Env commit precedes scheduler forwarding in applyEnvChange; the bind
  // rollback covers the scheduler/binding pointers, not the env commit.
  assert.equal(reg.envState.width, 900);
  assert.equal(reg.lastResult, null, 'lastResult not yet assigned when forwarding throws');
});

test('M1146-R2 bindLayoutScheduler: onEnvChange throwing during sync surfaces TypeError with cause and restores null pointers', () => {
  const reg = new EnvDependencyRegistry({
    envState: { width: 800, height: 600, rootPx: 16 },
    onEnvChange() { throw new Error('listener boom'); },
  });
  reg.registerTemplate('tpl-w', { mediaQueries: ['(min-width: 600px)'] });
  const sched = {
    viewport: { width: 900, height: 600, dpr: 1, rootPx: 16, initialized: true },
    setViewport() { return { changed: false }; },
  };
  let caught = null;
  try {
    reg.bindLayoutScheduler(sched);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof TypeError, `expected TypeError, got ${caught?.constructor?.name}`);
  assert.equal(caught.cause?.message, 'listener boom');
  assert.equal(reg.scheduler, null, 'failed sync leaves scheduler unassigned');
  assert.equal(reg.schedulerBinding, null, 'failed sync leaves binding unassigned');
  assert.equal(reg.envState.width, 900, 'env change committed before onEnvChange fired');
  assert.ok(reg.lastResult && (reg.lastResult.changedEnvBits & ENV_W));
});

test('M1146-R2 bindLayoutScheduler: failed rebind restores the previous scheduler/binding pair', () => {
  const reg = newRegistry();
  reg.registerTemplate('tpl-w', { mediaQueries: ['(min-width: 600px)'] });
  const schedA = {
    viewport: { width: 800, height: 600, dpr: 1, rootPx: 16, initialized: true },
    setViewport() { return { changed: false }; },
  };
  const bindingA = reg.bindLayoutScheduler(schedA);
  assert.equal(reg.scheduler, schedA);
  assert.equal(reg.schedulerBinding, bindingA);
  const schedB = {
    viewport: { width: 10n, height: 600, dpr: 1, rootPx: 16, initialized: true },
    setViewport() { return { changed: false }; },
  };
  assertTypeError(() => reg.bindLayoutScheduler(schedB));
  assert.equal(reg.scheduler, schedA, 'failed rebind restores previous scheduler');
  assert.equal(reg.schedulerBinding, bindingA, 'failed rebind restores previous binding');
});

test('M1146-R2 bindLayoutScheduler unbind clears both scheduler and schedulerBinding', () => {
  const reg = newRegistry();
  reg.registerTemplate('tpl-w', { mediaQueries: ['(min-width: 600px)'] });
  const sched = {
    viewport: { width: 800, height: 600, dpr: 1, rootPx: 16, initialized: true },
    setViewport() { return { changed: false }; },
  };
  const binding = reg.bindLayoutScheduler(sched);
  assert.equal(reg.scheduler, sched);
  assert.equal(reg.schedulerBinding, binding);
  binding.unbind();
  assert.equal(reg.scheduler, null);
  assert.equal(reg.schedulerBinding, null, 'unbind does not leave a stale binding behind');
});
