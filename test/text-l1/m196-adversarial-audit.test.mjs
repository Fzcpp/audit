// M196 secondary adversarial audit (penRun cache + zero-alloc boundaries).
// Regression targets confirmed by probe (each was RED before the fix):
//  1. measureSlotText/penRun/diffPenPositions must never let a hostile
//     previousPen / out / spec getter abort measurement (M151 contract):
//     same-count hostile widths/codePoints, hostile epoch, hostile
//     slot.previousPen/slot.out/spec.out, plain-array out, diff options=null.
//  2. AdvanceCache construction must degrade hostile kerning-table and
//     generation-source getters instead of throwing at construction, and
//     _syncGeneration must never let a throwing epoch getter escape later ops.
//  3. A resolver/kerning callback that bumps the generation mid-resolution
//     must not poison the char/kern caches with stale-generation values,
//     and penRun must not assemble tier-1 geometry from mixed generations.
import test from 'node:test';
import assert from 'node:assert/strict';
import { penRun, measureSlotText, diffPenPositions } from '../../src/text-l1/pen-run.mjs';
import { AdvanceCache, kerningPairKey } from '../../src/text-l1/advance-cache.mjs';
import { FontGenerationController } from '../../src/text-l1/font-generation.mjs';

const advMap = new Map([[65, 10], [86, 11], [66, 10]]);
const base = {
  fontKeyId: 1,
  advancesRef: advMap,
  availWidth: 100,
  fixedWidth: true,
  intrinsicWidthIsolation: true,
  whiteSpace: 'nowrap',
};
const goodPen = measureSlotText(base, 'AV').pen;

function hostileProp(obj, prop) {
  const copy = { ...obj };
  Object.defineProperty(copy, prop, {
    enumerable: true,
    get() { throw new Error(`${prop} boom`); },
  });
  return copy;
}

test('M196-1a: hostile previousPen widths/codePoints at same count degrade without throwing; unreadable codePoints mean missing-pen', () => {
  // Throwing widths: sameWidths can no longer be proven. By the module's
  // own contract canPatch requires same topology + L1, and positionsOnly
  // additionally requires proven widths; an unreadable widths field must
  // therefore never claim positions-only/translation-only, though the
  // topology-level canPatch flag keeps its defined meaning.
  const prevW = hostileProp(goodPen, 'widths');
  const mW = measureSlotText(base, 'AB', { previousPen: prevW });
  assert.equal(mW.tier, 1, 'widths: measurement itself stays tier 1');
  assert.ok(mW.delta, 'widths: delta still reported');
  assert.equal(mW.delta.positionsOnly, false, 'widths: unreadable widths must not claim positions-only');
  assert.equal(mW.delta.translationOnly, false);
  assert.notEqual(mW.delta.reason, 'translation-only');
  const dW = diffPenPositions(prevW, goodPen);
  assert.equal(dW.positionsOnly, false);
  assert.equal(dW.translationOnly, false);

  // Throwing codePoints: topology itself is unreadable -> missing-pen.
  const prevC = hostileProp(goodPen, 'codePoints');
  const mC = measureSlotText(base, 'AB', { previousPen: prevC });
  assert.equal(mC.tier, 1);
  assert.equal(mC.delta.reason, 'missing-pen', 'codePoints: unreadable previous pen degrades to missing-pen');
  const dC = diffPenPositions(prevC, goodPen);
  assert.equal(dC.reason, 'missing-pen');
  assert.equal(dC.canPatch, false);
});

test('M196-1b: hostile previousPen epoch degrades generation comparison instead of aborting', () => {
  const prev = hostileProp(goodPen, 'epoch');
  // An unreadable generation tag cannot prove same-generation, so the
  // diff must report generation-changed (never patchable), not abort and
  // not silently claim position-unchanged.
  const d = diffPenPositions(prev, goodPen);
  assert.equal(d.reason, 'generation-changed');
  assert.equal(d.canPatch, false);
  const m = measureSlotText(base, 'AV', { previousPen: prev, epoch: 5 });
  assert.equal(m.tier, 2, 'unreadable previous generation must not diff as patchable');
  assert.equal(m.reason, 'font-generation-mismatch');
});

test('M196-1c: hostile slot/spec accessors degrade to no-out / no-previousPen instead of throwing', () => {
  const slotPrev = { ...base };
  Object.defineProperty(slotPrev, 'previousPen', {
    enumerable: true,
    get() { throw new Error('slot.prev boom'); },
  });
  const m1 = measureSlotText(slotPrev, 'AV');
  assert.equal(m1.tier, 1);
  assert.equal(m1.delta, null, 'unreadable previousPen behaves as absent');

  const slotOut = { ...base };
  Object.defineProperty(slotOut, 'out', {
    enumerable: true,
    get() { throw new Error('slot.out boom'); },
  });
  const m2 = measureSlotText(slotOut, 'AV');
  assert.equal(m2.tier, 1, 'unreadable out falls back to fresh buffers');
  assert.equal(m2.pen.width, 21);

  const specOut = { ...base, text: 'AV' };
  Object.defineProperty(specOut, 'out', {
    enumerable: true,
    get() { throw new Error('spec.out boom'); },
  });
  const r = penRun(specOut);
  assert.equal(r.width, 21);
  assert.equal(r.tier, 1);
});

test('M196-1d: malformed out and diff options are contained (plain arrays, throwing getters, null options)', () => {
  const plain = penRun({
    ...base, text: 'AV',
    out: { codePoints: [0, 0], x: [0, 0], widths: [0, 0] },
  });
  assert.equal(plain.width, 21, 'plain-array out is rejected and fresh typed buffers are used');
  assert.ok(plain.codePoints instanceof Uint32Array);

  const throwingOut = { x: new Float32Array(8), widths: new Float32Array(8) };
  Object.defineProperty(throwingOut, 'codePoints', {
    enumerable: true,
    get() { throw new Error('out.cp boom'); },
  });
  const r2 = penRun({ ...base, text: 'AV', out: throwingOut });
  assert.equal(r2.width, 21);

  const d = diffPenPositions(goodPen, goodPen, null);
  assert.equal(d.reason, 'position-unchanged');
  const d2 = diffPenPositions(goodPen, goodPen, 42);
  assert.equal(d2.canPatch, true);
});

test('M196-2a: AdvanceCache construction degrades hostile kerning tables and lookup options', () => {
  const throwingForEach = new (class extends Map {
    forEach() { throw new Error('forEach boom'); }
  })([[65 * 0x110000 + 86, -2]]);
  const cache = new AdvanceCache({ kerningTable: throwingForEach });
  assert.equal(cache.hasKerning, true, 'table input still registers kerning capability');
  assert.equal(cache.advance(65, 86), 0, 'unbuildable kern index degrades to kern 0');

  // hostile wrapped table inside an otherwise normal cache: lookup must stay alive
  const cache2 = new AdvanceCache({ advanceTable: advMap });
  cache2.setKerning(1, 65, 86, -3);
  assert.equal(cache2.getKerning(1, 65, 86), -3);
});

test('M196-2b: hostile generation source getters never escape construction or cache operations', () => {
  const gen = {};
  Object.defineProperty(gen, 'epoch', {
    enumerable: true,
    get() { throw new Error('epoch boom'); },
  });
  const cache = new AdvanceCache({ generation: gen, advanceTable: advMap });
  cache.setCharAdvance(1, 65, 10);
  assert.equal(cache.getCharAdvance(1, 65), 10);
  // resolveBaseAdvance through penRun must not throw either
  const r = penRun({ ...base, advancesRef: cache, text: 'AV' });
  assert.equal(r.width, 21);
});

test('M196-3a: resolver that bumps generation mid-resolution does not poison the char cache', () => {
  const ctrl = new FontGenerationController({ epoch: 1, metricsRev: 1, prebakedVerified: true });
  let bumped = false;
  let calls86 = 0;
  const resolver = (fk, cp) => {
    if (cp === 86) {
      calls86 += 1;
      if (!bumped) { bumped = true; ctrl.invalidate('mid-resolve'); return 11; }
      return ctrl.epoch === 1 ? 11 : 99;
    }
    return 10;
  };
  const cache = new AdvanceCache({
    generation: ctrl,
    advanceResolver: resolver,
    advanceResolverArg: 'fontKeyId_cp',
  });
  cache.resolveBaseAdvance(1, 65);
  assert.equal(cache.resolveBaseAdvance(1, 86), 11, 'in-flight value is still returned to its caller');
  assert.equal(cache.peekCharAdvance(1, 86), undefined,
    'value resolved across a generation bump must not be stored under the new generation');
  assert.equal(cache.resolveBaseAdvance(1, 86), 99, 'next lookup re-resolves against the new generation');
  assert.equal(calls86, 2);
  assert.equal(cache.generationDrops, 1);
});

test('M196-3b: kerning resolver that bumps generation mid-resolution does not poison the kern cache', () => {
  const ctrl = new FontGenerationController({ epoch: 1, metricsRev: 1, prebakedVerified: true });
  let bumped = false;
  let calls = 0;
  const kr = () => {
    calls += 1;
    if (!bumped) { bumped = true; ctrl.invalidate('mid-kern'); return -2; }
    return ctrl.epoch === 1 ? -2 : -7;
  };
  const cache = new AdvanceCache({ generation: ctrl, advanceTable: advMap, kerningResolver: kr });
  assert.equal(cache.getKerning(1, 65, 86), -2, 'in-flight kern is still returned');
  assert.equal(cache.getKerning(1, 65, 86), -7, 'stale kern must not be served from cache under the new generation');
  assert.equal(calls, 2);
});

test('M196-4a: explicit null previousPen/out on the slot falls back to deps (baseline ?? chain, published semantics)', () => {
  // Baseline computed the previous pen/out with `??`, so an explicit null
  // on the slot meant "inherit deps"; only `undefined`/absent rejected.
  const mPrev = measureSlotText({ ...base, previousPen: null }, 'AV', { previousPen: goodPen });
  assert.ok(mPrev.delta, 'null slot.previousPen must inherit deps.previousPen');
  assert.equal(mPrev.delta.reason, 'position-unchanged');

  const mPrevAlias = measureSlotText({ ...base, prevPen: null }, 'AV', { prevPen: goodPen });
  assert.ok(mPrevAlias.delta, 'null slot.prevPen must inherit deps.prevPen');
  assert.equal(mPrevAlias.delta.reason, 'position-unchanged');

  const mBothNull = measureSlotText(
    { ...base, previousPen: null, prevPen: null },
    'AV',
    { previousPen: null, prevPen: null },
  );
  assert.equal(mBothNull.delta, null, 'null on both levels still means no previous pen');

  const depsOut = { codePoints: new Uint32Array(4), x: new Float32Array(4), widths: new Float32Array(4) };
  const mOut = measureSlotText({ ...base, out: null }, 'AV', { out: depsOut });
  assert.equal(mOut.pen.codePoints.buffer, depsOut.codePoints.buffer, 'null slot.out must inherit the deps.out buffer');
  assert.equal(mOut.pen.widths.buffer, depsOut.widths.buffer);
  assert.equal(mOut.pen.width, 21);
});

test('M196-4b: AdvanceCache.generationTag is allocation-free while the generation is stable', () => {
  // Zero-allocation hot path (M119): resolveBaseAdvance runs per glyph and
  // penRunCore reads the tag twice per run, so neither may allocate on the
  // stable-generation path. A reused tag proves no per-call object exists;
  // a generation bump must still surface as a fresh tag (and a caller
  // mutating a tag must not corrupt the cache's own state).
  const ctrl = new FontGenerationController({ epoch: 1, metricsRev: 1, prebakedVerified: true });
  const cache = new AdvanceCache({ generation: ctrl, advanceTable: advMap });
  const tag1 = cache.generationTag();
  assert.equal(tag1.epoch, 1);
  assert.equal(tag1.metricsRev, 1);
  assert.equal(cache.generationTag(), tag1, 'stable generation reuses the tag object (zero allocation)');
  tag1.epoch = 999;
  assert.equal(cache.generationTag().epoch, 1, 'caller mutation must not corrupt cache state');
  ctrl.invalidate('m196-4b');
  const tag2 = cache.generationTag();
  assert.notEqual(tag2, tag1, 'generation bump surfaces as a fresh tag');
  assert.equal(tag2.epoch, 2);
  assert.equal(cache.generationTag(), tag2);

  const unbound = new AdvanceCache({ advanceTable: advMap });
  const u1 = unbound.generationTag();
  assert.equal(u1.epoch, undefined);
  assert.equal(u1.metricsRev, undefined);
  assert.equal(unbound.generationTag(), u1, 'unbound cache also reuses its stable tag');
});

test('M196-3c: penRun never assembles tier-1 geometry from mixed generations (cache bound to controller)', () => {
  const ctrl = new FontGenerationController({ epoch: 1, metricsRev: 1, prebakedVerified: true });
  let bumped = false;
  const resolver = (fk, cp) => {
    if (cp === 86 && !bumped) { bumped = true; ctrl.invalidate('mid-run'); return 11; }
    if (cp === 86) return ctrl.epoch === 1 ? 11 : 99;
    return 10;
  };
  const cache = new AdvanceCache({
    generation: ctrl,
    advanceResolver: resolver,
    advanceResolverArg: 'fontKeyId_cp',
  });
  const r = penRun({
    text: 'AV',
    fontKeyId: 1,
    advancesRef: cache,
    availWidth: 100,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
  });
  assert.equal(r.tier, 2, 'mid-run generation bump must reject the mixed-generation run');
  assert.equal(r.needsLayout, true);
  assert.equal(cache.peekCharAdvance(1, 86), undefined);
  // The following clean run under the new generation is tier 1 with new values.
  const r2 = penRun({
    text: 'AV',
    fontKeyId: 1,
    advancesRef: cache,
    availWidth: 200,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
  });
  assert.equal(r2.tier, 1);
  assert.equal(r2.widths[1], 99);
});

test('M196-4c: resolver pre-writing the shared generationTag cannot mask a mid-run generation bump', () => {
  // generationTag() reuses one object while the generation is stable
  // (zero allocation, M196-4b). penRunCore must snapshot the tag's scalar
  // values, never hold the shared object: a resolver that bumps
  // epoch/metricsRev on the held tag to the *next* values and then
  // invalidates would otherwise make the before/after reads agree on
  // mixed-generation geometry (tier 1, reason ok), defeating M196-3c.
  function runTampered(bothFields) {
    const ctrl = new FontGenerationController({ epoch: 1, metricsRev: 1, prebakedVerified: true });
    let bumped = false;
    let cache;
    const resolver = (fk, cp) => {
      if (cp === 86 && !bumped) {
        bumped = true;
        const tag = cache.generationTag();
        tag.epoch = ctrl.epoch + 1;
        if (bothFields) {
          tag.metricsRev = ctrl.metricsRev + 1;
          ctrl.invalidate({ metricsRev: ctrl.metricsRev + 1 });
        } else {
          ctrl.invalidate('prewrite-epoch');
        }
        return 11;
      }
      if (cp === 86) return ctrl.epoch === 1 ? 11 : 99;
      return 10;
    };
    cache = new AdvanceCache({
      generation: ctrl,
      advanceResolver: resolver,
      advanceResolverArg: 'fontKeyId_cp',
    });
    const r = penRun({
      text: 'AV',
      fontKeyId: 1,
      advancesRef: cache,
      availWidth: 100,
      fixedWidth: true,
      intrinsicWidthIsolation: true,
      whiteSpace: 'nowrap',
    });
    assert.equal(r.tier, 2, bothFields
      ? 'epoch+metricsRev pre-write must not mask the mid-run bump'
      : 'epoch pre-write must not mask the mid-run bump');
    assert.equal(r.reason, 'font-generation-mismatch');
    assert.equal(r.needsLayout, true);
    assert.equal(cache.peekCharAdvance(1, 86), undefined, 'stale-generation value still not cached');
    const r2 = penRun({
      text: 'AV',
      fontKeyId: 1,
      advancesRef: cache,
      availWidth: 200,
      fixedWidth: true,
      intrinsicWidthIsolation: true,
      whiteSpace: 'nowrap',
    });
    assert.equal(r2.tier, 1, 'clean run under the new generation is tier 1 again');
    assert.equal(r2.widths[1], 99);
  }
  runTampered(false);
  runTampered(true);
});
