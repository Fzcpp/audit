import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createValueCoreAdapter } from '../../src/air-style/value-core-adapter.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
  ),
  {},
).exports;
const ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const evaluateTimingFunction = (spec, progress) => ADAPTER.evaluateTimingFunction(spec, progress);

test('cubic-bezier accuracy < 1e-6 across 40,200 adversarial samples (x1/x2 at 0 or 1, overshooting y1/y2)', () => {
  // Reference oracle: bracket x(t) with a 10,000-cell scan (x is non-decreasing since x1,x2 in [0,1])
  // then bisect t to machine precision (<1e-16 interval width), evaluate y(t).
  function referenceY(x1, y1, x2, y2, x) {
    if (x === 0) return 0;
    if (x === 1) return 1;
    const polyX = (t) => {
      const omt = 1 - t;
      return 3 * omt * omt * t * x1 + 3 * omt * t * t * x2 + t * t * t;
    };
    let prevT = 0;
    let t = 1;
    for (let i = 1; i <= 10000; i += 1) {
      const cand = i / 10000;
      if (polyX(cand) >= x) { t = cand; break; }
      prevT = cand;
    }
    let lo = prevT;
    let hi = t;
    for (let k = 0; k < 60; k += 1) {
      const mid = (lo + hi) / 2;
      if (polyX(mid) < x) lo = mid;
      else hi = mid;
    }
    const tt = (lo + hi) / 2;
    const omt = 1 - tt;
    return 3 * omt * omt * tt * y1 + 3 * omt * tt * tt * y2 + tt * tt * tt;
  }

  let maxErr = 0;
  let samples = 0;
  for (let s = 0; s < 200; s += 1) {
    const x1 = s % 20 === 0 ? 0 : (s % 17 === 0 ? 1 : ((s * 37 % 1000) / 1000));
    const x2 = s % 23 === 0 ? 0 : (s % 19 === 0 ? 1 : ((s * 53 % 1000) / 1000));
    const y1 = ((s * 91 % 3000) - 1000) / 1000;
    const y2 = ((s * 57 % 3000) - 1000) / 1000;
    const spec = `cubic-bezier(${x1}, ${y1}, ${x2}, ${y2})`;
    assert.equal(evaluateTimingFunction(spec, 0), 0);
    assert.equal(evaluateTimingFunction(spec, 1), 1);
    for (let i = 0; i <= 200; i += 1) {
      const x = i / 200;
      const expected = referenceY(x1, y1, x2, y2, x);
      const got = evaluateTimingFunction(spec, x);
      assert.equal(typeof got, 'number', `finite number expected for ${spec} at ${x}, got ${got}`);
      const err = Math.abs(got - expected);
      if (err > maxErr) maxErr = err;
      samples += 1;
    }
  }
  assert.equal(samples, 40200);
  assert.ok(maxErr < 1e-6, `cubic-bezier max y error ${maxErr} must be < 1e-6`);
});
