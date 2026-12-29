import test from 'node:test';
import assert from 'node:assert/strict';
import { cubicBezier, steps } from '../../src/transition/easing.mjs';
import {
  ColorTransitionTrack,
  DirtySpanCollector,
  TransitionTrack,
  interpolateHue,
  mixCssColor,
  mixRgba,
  interpolateCssColor,
  parseCssColor,
} from '../../src/transition/color-tween.mjs';
import { parseEasing } from '../../src/transition/easing.mjs';

// M64 round-2 hot-path parity guards. Each test pins ONE round-2
// optimization (exact arithmetic, allocation removal, Map-join ranks)
// against its pre-optimization reference formula so a drift turns red.
// Timing/color values are compared bit-exactly (Object.is), except where
// noted (cubic-bezier interior uses the same tolerance as hotpath-opt).

function referenceBezier(x1, y1, x2, y2, x) {
  if (x === 0) return 0;
  if (x === 1) return 1;
  const px = (t) => { const o = 1 - t; return 3 * o * o * t * x1 + 3 * o * t * t * x2 + t * t * t; };
  const py = (t) => { const o = 1 - t; return 3 * o * o * t * y1 + 3 * o * t * t * y2 + t * t * t; };
  let lo = 0, hi = 1;
  for (let i = 0; i < 70; i += 1) { const m = (lo + hi) / 2; if (px(m) < x) lo = m; else hi = m; }
  return py((lo + hi) / 2);
}

test('M64: cubic-bezier fallback guard (next in-range check) keeps solver parity incl. steep tangents', () => {
  const curves = [
    [0.25, 0.1, 0.25, 1], [0.42, 0, 1, 1], [0, 0, 0.58, 1], [0.42, 0, 0.58, 1],
    [1, 0, 0, 1], [0, 0.8, 0.2, 1], [0.68, -0.55, 0.26, 1.55], [0, 1, 1, 0],
    [0.5, 1.5, 0.5, -0.5], [0.68, 0, 1, 0.01],
  ];
  for (const [x1, y1, x2, y2] of curves) {
    const fn = cubicBezier(x1, y1, x2, y2);
    assert.equal(fn(0), 0);
    assert.equal(fn(1), 1);
    const tol = (x1 === 1 && x2 === 0) ? 5e-6 : 1e-6;
    for (let i = 1; i < 200; i += 1) {
      const x = i / 200;
      assert.ok(Math.abs(fn(x) - referenceBezier(x1, y1, x2, y2, x)) <= tol, `bezier(${x1},${y1},${x2},${y2})(${x})`);
    }
  }
  assert.equal(cubicBezier(1, 0, 0, 1)(0.5), 0.5);
  for (const mag of [1e15, 1e300, 1e308]) {
    const fn = cubicBezier(0.5, mag, 0.5, mag);
    for (const x of [0.25, 0.5, 0.75]) assert.ok(Number.isFinite(fn(x)), `steep ${mag} (${x}) finite`);
  }
  assert.ok(Math.abs(cubicBezier(0.5, 1e307, 0.5, 1e307)(-1) + 2e307) <= 1e292);
  assert.ok(Math.abs(cubicBezier(0.5, 1e307, 0.5, 1e307)(2) - (1 - 2e307)) <= 1e292);
  assert.equal(cubicBezier(0.5, 1e308, 0.5, 1e308)(-1), -Infinity);
  assert.throws(() => cubicBezier(0.5, 0, 0.5, 1)(NaN), TypeError);
});

test('M64: steps single-scaled reuse is bit-identical to the two-floor reference for every position/before flag', () => {
  const positions = ['jump-start', 'jump-end', 'jump-none', 'jump-both', 'start', 'end'];
  for (const pos of positions) {
    for (const n of [1, 2, 4, 7]) {
      if (pos === 'jump-none' && n < 2) continue;
      const fn = steps(n, pos);
      const jumps = pos === 'jump-none' ? n - 1 : (pos === 'jump-both' ? n + 1 : n);
      const inc = pos === 'jump-start' || pos === 'jump-both' || pos === 'start';
      for (let i = -20; i <= 40; i += 1) {
        for (const before of [false, true]) {
          const x = i / 20;
          let cs = Math.floor(x * n);
          if (inc) cs += 1;
          if (before === true) { const sc = x * n; if (sc - Math.floor(sc) === 0) cs -= 1; }
          if (x >= 0 && cs < 0) cs = 0;
          if (x <= 1 && cs > jumps) cs = jumps;
          assert.ok(Object.is(fn(x, before), cs / jumps), `steps(${n}, ${pos})(${x}, ${before})`);
        }
      }
      // Infinity short-circuit unchanged.
      assert.equal(fn(Infinity), 1);
      assert.equal(fn(-Infinity), 0);
    }
  }
});

test('M64: mixRgba interior opaque premul fast path is bit-identical to pre-round2 premul formula; non-opaque keeps premul', () => {
  function refPremul(a, b, t, out) {
    if (Number.isNaN(t)) throw new TypeError('NaN');
    if (t === 0) { out[0] = a[0]; out[1] = a[1]; out[2] = a[2]; out[3] = a[3]; return out; }
    if (t === 1) { out[0] = b[0]; out[1] = b[1]; out[2] = b[2]; out[3] = b[3]; return out; }
    const aA = a[3];
    const bA = b[3];
    const outA = aA + (bA - aA) * t;
    const pR = a[0] * aA + (b[0] * bA - a[0] * aA) * t;
    const pG = a[1] * aA + (b[1] * bA - a[1] * aA) * t;
    const pB = a[2] * aA + (b[2] * bA - a[2] * aA) * t;
    if (outA > 0) { out[0] = pR / outA; out[1] = pG / outA; out[2] = pB / outA; }
    else { out[0] = 0; out[1] = 0; out[2] = 0; }
    out[3] = outA;
    return out;
  }
  const cases = [
    [[1, 0, 0, 1], [0, 0, 1, 1]],
    [[0.2, 0.4, 0.6, 1], [0.9, 0.1, 0.3, 1]],
    [[0, 0, 0, 1], [1, 1, 1, 1]],
    [[1, 0.5, 0.25, 1], [0.25, 0.5, 1, 1]],
    [[0.3333333333333333, 0.6666666666666666, 0.1111111111111111, 1], [0.5, 0.25, 0.75, 1]],
    // non-opaque: premul must still dominate (hidden RGB never bleeds)
    [[1, 0, 0, 0], [0, 0, 1, 1]],
    [[0.2, 0.4, 0.6, 0], [0.9, 0.1, 0.3, 0.5]],
    [[0.2, 0.4, 0.6, 0.25], [0.9, 0.1, 0.3, 0.75]],
    [[0, 0, 0, 0], [1, 1, 1, 0]],
  ];
  const got = [0, 0, 0, 0];
  const exp = [0, 0, 0, 0];
  for (const [a, b] of cases) {
    for (let i = 0; i <= 20; i += 1) {
      const t = i / 20;
      mixRgba(a, b, t, got, true);
      refPremul(a, b, t, exp);
      for (let c = 0; c < 4; c += 1) {
        assert.ok(Object.is(got[c], exp[c]), `mixRgba premul ${a}->${b} t=${t} ch${c}: ${got[c]} vs ${exp[c]}`);
      }
    }
    // endpoint exactness on the fast-path boundary
    mixRgba(a, b, 0, got, true);
    assert.deepEqual(got.slice(), a);
    mixRgba(a, b, 1, got, true);
    assert.deepEqual(got.slice(), b);
    // NaN guard unchanged
    assert.throws(() => mixRgba(a, b, NaN, got, true), TypeError);
    assert.throws(() => mixRgba(a, b, NaN, got, false), TypeError);
    // straight mode unaffected by the premul guard
    mixRgba(a, b, 0.5, got, false);
    assert.ok(Object.is(got[0], a[0] + (b[0] - a[0]) * 0.5));
  }
  // Non-finite t with opaque endpoints must still follow the premul branch
  // (outA becomes NaN -> RGB forced to 0), matching the pre-round2 formula.
  for (const [a, b] of [[[1, 0, 0, 1], [0, 0, 1, 1]], [[0.2, 0.4, 0.6, 1], [0.9, 0.1, 0.3, 1]]]) {
    for (const t of [Infinity, -Infinity]) {
      mixRgba(a, b, t, got, true);
      refPremul(a, b, t, exp);
      for (let c = 0; c < 4; c += 1) {
        assert.ok(Object.is(got[c], exp[c]), `mixRgba premul non-finite t=${t} ch${c}: ${got[c]} vs ${exp[c]}`);
      }
    }
  }
});

test('M64: interpolateHue scratch fixup is value-identical to the allocating fixup wrapper (incl. method aliases)', () => {
  const methods = ['shorter', 'longer', 'increasing', 'decreasing', undefined, 'shorter hue', 'LONGER'];
  const pairs = [[350, 10], [10, 350], [0, 120], [120, 0], [10, 10], [10, 370], [-120, 780], [0, 180], [180, 0]];
  for (const m of methods) {
    for (const [h1, h2] of pairs) {
      for (const t of [0, 0.25, 0.5, 0.75, 1, 1.5, -0.5]) {
        // reference: allocate (fixupHueAngles via mixCssColor hsl path is not
        // exported here; recompute the fixup from the spec formula inline)
        const norm = (d) => { const r = d % 360; return r === 0 ? 0 : (r < 0 ? r + 360 : r); };
        let t1 = norm(h1);
        let t2 = norm(h2);
        const mm = m === undefined ? 'shorter' : String(m).trim().toLowerCase().replace(/\s+hue$/, '');
        const d = t2 - t1;
        if (mm === 'shorter') { if (d > 180) t1 += 360; else if (d < -180) t2 += 360; }
        else if (mm === 'longer') { if (d > 0 && d < 180) t1 += 360; else if (d > -180 && d <= 0) t2 += 360; }
        else if (mm === 'increasing') { if (t2 < t1) t2 += 360; }
        else if (mm === 'decreasing') { if (t1 < t2) t1 += 360; }
        const expected = norm(t1 + (t2 - t1) * t);
        assert.ok(Object.is(interpolateHue(h1, h2, t, m), expected), `hue ${h1}->${h2} t=${t} m=${m}`);
      }
    }
  }
  assert.throws(() => interpolateHue(0, 120, NaN), TypeError);
  assert.throws(() => interpolateHue(0, 120, 0.5, 'bogus'), RangeError);
});

test('M64: shared EMPTY_SEEN leaves no residue across repeated, cross-endpoint, failed, and reentrant currentColor interpolations', () => {
  const out = new Float32Array(4);
  // currentColor resolution through a string context (adds + deletes the key)
  const r1 = interpolateCssColor('currentColor', '#0000ff', 0.5, { currentColor: '#ff0000', out });
  const r1Snap = [...r1];
  assert.deepEqual(r1Snap, [...mixCssColor('#ff0000', '#0000ff', 0.5, new Float32Array(4))]);
  // object-wrapper context (adds object keys; must be cleared after the parse)
  const wrapper = { currentColor: '#00ff00' };
  const expectWrapper = [...mixCssColor('#00ff00', '#0000ff', 0.25, new Float32Array(4))];
  for (let i = 0; i < 5; i += 1) {
    const r2 = interpolateCssColor('currentColor', '#0000ff', 0.25, { currentColor: wrapper, out });
    assert.deepEqual([...r2], expectWrapper, `reused wrapper call ${i + 1}`);
  }
  // Both endpoints currentColor through the same object-wrapper context in ONE
  // call: the FROM parse leaves the wrapper key behind unless cleared per parse,
  // so FROM residue must not leak into TO.
  const both = interpolateCssColor('currentColor', 'currentColor', 0.5, { currentColor: { currentColor: '#336699' }, out });
  assert.deepEqual([...both], [...mixCssColor('#336699', '#336699', 0.5, new Float32Array(4))]);
  // Fresh wrapper per call: more calls than CSS_CURRENT_COLOR_MAX_DEPTH (16) must
  // all succeed (wrapper keys used to accumulate across calls).
  for (let i = 0; i < 25; i += 1) {
    const r3 = interpolateCssColor('currentColor', '#0000ff', 0.5, { currentColor: { currentColor: '#ff0000' }, out });
    assert.deepEqual([...r3], r1Snap, `fresh wrapper call ${i + 1}`);
  }
  // Failed string-context parses: repeating the same invalid context keeps the
  // original invalid-color error (used to flip to a cyclic/unresolved error),
  // and more distinct invalid contexts than the depth limit must not poison
  // later valid calls.
  for (let i = 0; i < 20; i += 1) {
    assert.throws(
      () => interpolateCssColor('currentColor', '#0000ff', 0.5, { currentColor: `bogusX${i}`, out }),
      (err) => err instanceof RangeError && /unsupported or invalid CSS color/.test(err.message) && err.message.includes(`bogusX${i}`),
      `distinct invalid string context ${i}`,
    );
  }
  for (let i = 0; i < 20; i += 1) {
    assert.throws(
      () => interpolateCssColor('currentColor', '#0000ff', 0.5, { currentColor: 'bogusX', out }),
      (err) => err instanceof RangeError && /unsupported or invalid CSS color "bogusX"/.test(err.message),
      `repeated invalid string context ${i}`,
    );
  }
  // valid context after failures still resolves normally
  const again = interpolateCssColor('currentColor', '#0000ff', 0.5, { currentColor: '#ff0000', out });
  assert.deepEqual([...again], r1Snap);
  // TO-endpoint failure after a FROM wrapper success must clear both parses
  const toFailWrapper = { currentColor: '#00ff00' };
  assert.throws(
    () => interpolateCssColor('currentColor', 'currentColor', 0.5, { currentColor: toFailWrapper, toCurrentColor: 'not-a-color', out }),
    (err) => err instanceof RangeError && /unsupported or invalid CSS color/.test(err.message),
  );
  assert.deepEqual([...interpolateCssColor('currentColor', '#0000ff', 0.25, { currentColor: toFailWrapper, out })], expectWrapper);
  // cyclic context still throws RangeError with the documented message (and the failure does not poison later calls)
  const cyclic = {};
  cyclic.currentColor = cyclic;
  assert.throws(
    () => interpolateCssColor('currentColor', '#0000ff', 0.5, { currentColor: cyclic, out }),
    (err) => err instanceof RangeError && /cyclic or unresolved currentColor reference/.test(err.message),
  );
  // over-depth context (21 wrappers > 16) still throws the depth error and leaves no residue
  let deep = { currentColor: '#ff0000' };
  for (let i = 0; i < 20; i += 1) deep = { currentColor: deep };
  assert.throws(
    () => interpolateCssColor('currentColor', '#0000ff', 0.5, { currentColor: deep, out }),
    (err) => err instanceof RangeError && /currentColor resolution depth exceeded/.test(err.message),
  );
  // Reentrant interpolation from a context-wrapper getter: the nested call must
  // use its own seen set so the outer chain still detects the self-cycle instead
  // of clearing the outer resolution's bookkeeping mid-walk.
  let nestedOk = false;
  let getterCalls = 0;
  let selfWrapper;
  selfWrapper = {
    get currentColor() {
      getterCalls += 1;
      if (getterCalls > 6) return '#000000';
      const nested = interpolateCssColor('currentColor', '#ffffff', 0.5, { currentColor: '#0000ff' });
      nestedOk = nested.length === 4 && nested[0] === 0.5 && nested[1] === 0.5 && nested[2] === 1 && nested[3] === 1;
      return selfWrapper;
    },
  };
  assert.throws(
    () => interpolateCssColor('currentColor', '#0000ff', 0.5, { currentColor: selfWrapper, out }),
    (err) => err instanceof RangeError && /cyclic or unresolved currentColor reference/.test(err.message),
    'getter self-cycle detected while outer seen set intact',
  );
  assert.ok(getterCalls >= 1, 'context-wrapper getter ran');
  assert.ok(nestedOk, 'nested reentrant interpolation resolved independently');
  // a nested interpolation that throws inside a getter is also isolated
  let nestedThrowCaught = false;
  const thrower = {
    get currentColor() {
      try {
        interpolateCssColor('currentColor', '#000000', 0.5, { currentColor: 'bogusNested' });
      } catch (err) {
        nestedThrowCaught = err instanceof RangeError && /unsupported or invalid CSS color/.test(err.message);
      }
      return '#00ff00';
    },
  };
  const afterThrower = interpolateCssColor('currentColor', '#0000ff', 0.5, { currentColor: thrower, out });
  assert.ok(nestedThrowCaught, 'nested failing interpolation propagated inside getter');
  assert.deepEqual([...afterThrower], [...mixCssColor('#00ff00', '#0000ff', 0.5, new Float32Array(4))]);
  const ok = interpolateCssColor('#ff0000', '#0000ff', 0.5, { out });
  assert.equal(ok, out);
  assert.ok([...ok].every(Number.isFinite));
  // parseCssColor (fresh Set owner) unaffected
  assert.deepEqual(parseCssColor('#ff0000'), [1, 0, 0, 1]);
});

test('M64: scalar advance() single-local fast path matches valueAt across kinds, endpoints, delays, and NaN-easing degradation', () => {
  const configs = [
    { kind: 'linear', easing: 'linear', from: 2, to: 12, duration: 100, delay: 0 },
    { kind: 'linear', easing: 'ease-in-out', from: -5, to: 5, duration: 200, delay: 30 },
    { kind: 'linear', easing: 'steps(4, jump-start)', from: 0, to: 40, duration: 100, delay: 50 },
    { kind: 'discrete', easing: 'linear', from: 0, to: 1, duration: 100, delay: 0 },
    { kind: 'visibility', easing: 'linear', from: 0, to: 1, duration: 100, delay: 0 },
    { kind: 'display', easing: 'linear', from: 0, to: 7, duration: 100, delay: 0 },
    { kind: 'integer', easing: 'linear', from: -3, to: 3, duration: 100, delay: 0 },
    { kind: 'linear', easing: 'linear', from: 0, to: 10, duration: 0, delay: 20 },
    { kind: 'linear', easing: 'linear', from: 0, to: 10, duration: 100, delay: -50 },
  ];
  for (const cfg of configs) {
    const view = new Float32Array([999]);
    const tr = new TransitionTrack();
    tr.configure(view, 0, cfg.from, cfg.to, { duration: cfg.duration, delay: cfg.delay, easingFn: parseEasing(cfg.easing), kind: cfg.kind }, 0);
    for (const now of [-100, -1, 0, 1, 25, 49.999, 50, 99, 100, 130, 200, 1000]) {
      const expected = tr.valueAt(now);
      const changed = tr.advance(now);
      assert.ok(Object.is(view[0], Math.fround(expected)) || Object.is(view[0], expected), `kind=${cfg.kind} now=${now} view=${view[0]} expected=${expected}`);
      assert.equal(tr.currentVal, expected, `currentVal kind=${cfg.kind} now=${now}`);
      assert.equal(tr.finished, now - cfg.delay >= cfg.duration, `finished kind=${cfg.kind} now=${now}`);
      assert.equal(typeof changed, 'boolean');
      // advance is idempotent at the same instant after the first call
      tr.advance(now);
      assert.equal(tr.currentVal, expected);
    }
  }
  // degraded-NaN easing: advance throws TypeError and writes nothing (view holds prior value)
  const v = new Float32Array([3]);
  const tr = new TransitionTrack();
  let bad = false;
  tr.configure(v, 0, 0, 10, { duration: 100, delay: 0, easingFn: () => (bad ? NaN : 0.5), kind: 'linear' }, 0);
  assert.equal(v[0], 5);
  bad = true;
  assert.throws(() => tr.advance(50), TypeError);
  assert.equal(v[0], 5, 'NaN-easing advance writes nothing');
  // -0/+0 reported-equality: sameFloat semantics preserved through advance
  const vz = new Float32Array([1]);
  const trz = new TransitionTrack();
  trz.configure(vz, 0, -0, 5, { duration: 100, delay: 0, easingFn: parseEasing('linear'), kind: 'linear' }, 0);
  trz.advance(0);
  assert.equal(trz.advance(0), false, 'identical re-advance reports no change');
});

test('M64: advance() rejects non-finite/string/null nowMs with RangeError before writing, for every kind', () => {
  const badTimes = [NaN, Infinity, -Infinity, '50', null, undefined, {}, true];
  const kinds = ['linear', 'number', 'float', 'discrete', 'enum', 'visibility', 'display', 'integer'];
  for (const kind of kinds) {
    for (const easing of ['linear', 'ease-in-out']) {
      const view = new Float32Array([0]);
      const tr = new TransitionTrack();
      tr.configure(view, 0, 2, 12, { duration: 100, delay: 20, easingFn: parseEasing(easing), kind }, 0);
      // Establish a mid-flight observable state, then snapshot it.
      tr.advance(70);
      const snap = {
        view0: view[0],
        currentVal: tr.currentVal,
        reportedValue: tr.reportedValue,
        finished: tr.finished,
      };
      for (const bad of badTimes) {
        assert.throws(() => tr.advance(bad), RangeError, `kind=${kind} easing=${easing} advance(${String(bad)})`);
        assert.equal(view[0], snap.view0, `view untouched kind=${kind} easing=${easing} bad=${String(bad)}`);
        assert.equal(tr.currentVal, snap.currentVal, `currentVal untouched kind=${kind} bad=${String(bad)}`);
        assert.equal(tr.reportedValue, snap.reportedValue, `reportedValue untouched kind=${kind} bad=${String(bad)}`);
        assert.equal(tr.finished, snap.finished, `finished untouched kind=${kind} bad=${String(bad)}`);
      }
      // After all rejections the track still advances normally.
      const expected = tr.valueAt(100);
      const changed = tr.advance(100);
      assert.equal(typeof changed, 'boolean');
      assert.ok(Object.is(view[0], Math.fround(expected)) || Object.is(view[0], expected), `post-reject advance kind=${kind} easing=${easing}`);
      assert.equal(tr.currentVal, expected);
    }
  }
  // duration <= 0 path also rejects before touching the view (used to eagerly
  // write toVal for +/-Infinity, and fromVal for null/undefined).
  const vz = new Float32Array([9]);
  const tz = new TransitionTrack();
  tz.configure(vz, 0, 1, 5, { duration: 0, delay: 0, easingFn: parseEasing('linear'), kind: 'linear' }, 0);
  assert.equal(vz[0], 5);
  for (const bad of badTimes) {
    assert.throws(() => tz.advance(bad), RangeError, `duration=0 advance(${String(bad)})`);
    assert.equal(vz[0], 5, `duration=0 view untouched advance(${String(bad)})`);
  }
  // The guard fires before any view access: an unconfigured track (null view)
  // rejects non-finite times with RangeError like the pre-round2 valueAt path.
  const fresh = new TransitionTrack();
  assert.throws(() => fresh.advance(NaN), RangeError);
  assert.throws(() => fresh.advance(Infinity), RangeError);
});

test('M64: DirtySpanCollector hash-join ranks preserve first-seen merged order for multi-view spans (and single-view fast path)', () => {
  function mergedOf(build) {
    const c = new DirtySpanCollector(8);
    build(c);
    const pool = [];
    for (let i = 0; i < 64; i += 1) pool.push([0, 0]);
    const outViews = new Array(64).fill(null);
    const n = c.mergeInto(pool, outViews);
    const out = [];
    for (let i = 0; i < n; i += 1) out.push([outViews[i].id, pool[i][0], pool[i][1]]);
    return out;
  }
  const vA = { id: 'A' };
  const vB = { id: 'B' };
  const vC = { id: 'C' };
  // Interleaved views: groups must appear in first-seen order A, B, C with
  // adjacent/overlapping ranges merged per view.
  const multi = mergedOf((c) => {
    c.add(vA, 0, 8);
    c.add(vB, 4, 12);
    c.add(vA, 8, 16);
    c.add(vC, 0, 4);
    c.add(vB, 20, 28);
    c.add(vC, 4, 12);
    c.add(vA, 32, 40);
    c.add(vB, 12, 20);
  });
  assert.deepEqual(multi, [
    ['A', 0, 16], ['A', 32, 40],
    ['B', 4, 28],
    ['C', 0, 12],
  ]);
  // reverse first-seen order flips group order
  const rev = mergedOf((c) => {
    c.add(vC, 0, 4);
    c.add(vB, 0, 4);
    c.add(vA, 0, 4);
  });
  assert.deepEqual(rev, [['C', 0, 4], ['B', 0, 4], ['A', 0, 4]]);
  // single-view collections (the hot path) take the fill(0) fast path
  const single = mergedOf((c) => {
    c.add(vA, 20, 28);
    c.add(vA, 0, 8);
    c.add(vA, 8, 16);
    c.add(vA, 40, 48);
  });
  assert.deepEqual(single, [['A', 0, 16], ['A', 20, 28], ['A', 40, 48]]);
  // empty collector merges to zero; empty spans ignored
  const empty = mergedOf((c) => { c.add(vA, 8, 8); c.add(vA, 16, 8); });
  assert.deepEqual(empty, []);
  // repeat merge is deterministic (the retained Map is cleared each merge)
  const c2 = new DirtySpanCollector(64);
  const view = new Float32Array(4);
  for (let k = 0; k < 20; k += 1) c2.add(view, k * 4, k * 4 + 4);
  const pool = [];
  for (let i = 0; i < 64; i += 1) pool.push([0, 0]);
  const ov = new Array(64).fill(null);
  const n1 = c2.mergeInto(pool, ov);
  const snap = pool.slice(0, n1).map((t) => [t[0], t[1]]);
  const n2 = c2.mergeInto(pool, ov);
  assert.equal(n2, n1);
  assert.deepEqual(pool.slice(0, n2).map((t) => [t[0], t[1]]), snap);
  assert.deepEqual(snap, [[0, 80]]);
});

test('M64: hslToSrgbUnitInto inlined thirds match the closure reference on a hue/sat/light grid', () => {
  // Reference: the pre-round2 closure form, reimplemented here.
  const clamp01 = (n) => (!(n > 0) ? 0 : (n >= 1 ? 1 : n));
  const normHue = (deg) => { if (!Number.isFinite(deg)) return 0; const r = deg % 360; if (r === 0) return 0; return r < 0 ? r + 360 : r; };
  function ref(hDeg, s, l) {
    const hue = normHue(hDeg);
    const a = s * Math.min(l, 1 - l);
    const f = (n) => { const k = (n + hue / 30) % 12; return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
    return [clamp01(f(0)), clamp01(f(8)), clamp01(f(4))];
  }
  // Exercise through interpolateCssColor hsl space with premul:false and equal
  // alpha so the mix degenerates to straight interpolation; instead pin the
  // endpoints directly: hsl(deg) at t=0/1 must equal ref(deg, s, l) exactly.
  const out = new Float32Array(4);
  for (let deg = -360; deg <= 720; deg += 7) {
    for (const [sPct, lPct] of [[100, 50], [50, 50], [0, 50], [100, 25], [25, 75], [100, 0], [100, 100]]) {
      const css = `hsl(${deg} ${sPct}% ${lPct}% / 1)`;
      const parsed = parseCssColor(css);
      const expected = ref(deg, sPct / 100, lPct / 100);
      for (let ch = 0; ch < 3; ch += 1) {
        assert.ok(Math.abs(parsed[ch] - expected[ch]) <= 1e-12, `${css} ch${ch}: ${parsed[ch]} vs ${expected[ch]}`);
      }
      // and through the interpolator at t=0 (exact from) via out-param;
      // Float32 storage adds one f32 rounding step (~1e-7), so pin the
      // fround of the plain-path value at 1e-6 (same convention as M35).
      const r = interpolateCssColor(css, '#000000', 0, { out });
      assert.equal(r, out);
      assert.ok(Math.abs(out[0] - Math.fround(parsed[0])) <= 1e-12, `${css} interp ch0: ${out[0]} vs fround(${parsed[0]})`);
      assert.ok(Math.abs(out[0] - expected[0]) <= 1e-6, `${css} interp ch0 near ref: ${out[0]} vs ${expected[0]}`);
    }
  }
});
