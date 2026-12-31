// M530: literal `vw` / `vh` filter lengths in the Rust values kernel.
//
// Instantiates the committed unified core wasm (`crates/audit-core/dist-v5/audit_core.wasm`)
// through `node:fs`
// and compares `value-core-adapter` `parseFilterList` against the JS oracle
// `src/air-style/values.mjs` `parseFilterList` across >= 40 cases: vw, vh,
// negative and decimal lengths, mixed filter chains, drop-shadow offsets,
// viewports 800x600 / 375x812 / 0x0, missing / unusable viewports and
// percent filter lengths (which must be rejected by both sides).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createValueCoreAdapter } from '../../src/air-style/value-core-adapter.mjs';
import { parseFilterList as oracleParseFilterList } from '../../src/air-style/values.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
const wasmModule = new WebAssembly.Module(wasmBytes);
const realExports = new WebAssembly.Instance(wasmModule, {}).exports;
const adapter = createValueCoreAdapter({ exports: realExports, memory: realExports.memory });

const EPS = 1e-5;

function approxEqual(actual, expected, eps = EPS) {
  return typeof actual === 'number' && typeof expected === 'number'
    && Math.abs(actual - expected) <= eps * Math.max(1, Math.abs(expected));
}

function deepClose(actual, expected, path = '') {
  if (expected === null || typeof expected !== 'object') {
    if (typeof expected === 'number') {
      assert.ok(
        approxEqual(actual, expected),
        `${path}: expected ~${expected}, got ${actual}`,
      );
      return;
    }
    assert.equal(actual, expected, `${path}: value mismatch`);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${path}: expected array, got ${JSON.stringify(actual)}`);
    assert.equal(actual.length, expected.length, `${path}: length mismatch`);
    for (let i = 0; i < expected.length; i += 1) deepClose(actual[i], expected[i], `${path}[${i}]`);
    return;
  }
  assert.ok(actual && typeof actual === 'object', `${path}: expected object, got ${JSON.stringify(actual)}`);
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), `${path}: key mismatch`);
  for (const key of Object.keys(expected)) deepClose(actual[key], expected[key], `${path}.${key}`);
}

const VP_800 = { viewport: { width: 800, height: 600 } };
const VP_375 = { viewport: { width: 375, height: 812 } };
const VP_ZERO = { viewport: { width: 0, height: 0 } };

const VALID_CASES = [
  // blur vw/vh across viewports
  ['blur(2vw)', { lengthCtx: VP_800 }],
  ['blur(2vw)', { lengthCtx: VP_375 }],
  ['blur(2vw)', { lengthCtx: VP_ZERO }],
  ['blur(2vh)', { lengthCtx: VP_800 }],
  ['blur(2vh)', { lengthCtx: VP_375 }],
  ['blur(2vh)', { lengthCtx: VP_ZERO }],
  ['blur(3.5vh)', { lengthCtx: VP_800 }],
  ['blur(0.5vw)', { lengthCtx: VP_375 }],
  ['blur(0vw)', { lengthCtx: VP_800 }],
  ['blur(0vh)', { lengthCtx: VP_375 }],
  ['blur(100vw)', { lengthCtx: VP_375 }],
  ['blur(1.25vh)', { lengthCtx: VP_375 }],
  ['blur(-0vw)', { lengthCtx: VP_800 }],
  ['blur(2vw)', { lengthCtx: { ...VP_800, parentFontSize: 16, rootFontSize: 16 } }],
  // mixed chains with px/em/rem/vw/vh
  ['blur(2vw) brightness(120%)', { lengthCtx: VP_800 }],
  ['blur(2vh) contrast(0.8) saturate(1.4)', { lengthCtx: VP_375 }],
  ['blur(2vw) blur(1vh)', { lengthCtx: VP_800 }],
  ['brightness(110%) blur(1.5vw) grayscale(50%)', { lengthCtx: VP_800 }],
  ['blur(2vw) sepia(0.3) hue-rotate(45deg)', { lengthCtx: VP_375 }],
  ['blur(2vw) opacity(0.5) invert(20%)', { lengthCtx: VP_ZERO }],
  ['blur(2vw) blur(2em)', { lengthCtx: VP_800 }],
  ['blur(1vw) blur(1rem)', { lengthCtx: VP_375 }],
  ['blur(2vw) brightness(120%) drop-shadow(1vw 2vh 3px rgb(0,0,0,0.5))', { lengthCtx: VP_800 }],
  // drop-shadow vw/vh offsets and blur
  ['drop-shadow(2vw 1vh)', { lengthCtx: VP_800 }],
  ['drop-shadow(2vw 1vh 4px)', { lengthCtx: VP_800 }],
  ['drop-shadow(2vw 1vh 4px rgb(0, 0, 0, 0.5))', { lengthCtx: VP_800 }],
  ['drop-shadow(2vw -1vh 4px rgb(0,0,0,0.5))', { lengthCtx: VP_800 }],
  ['drop-shadow(-2vw 1vh 4px rgb(0,0,0,0.5))', { lengthCtx: VP_375 }],
  ['drop-shadow(-3.5vw -2.5vh)', { lengthCtx: VP_375 }],
  ['drop-shadow(1vw 1vh 2vw)', { lengthCtx: VP_800 }],
  ['drop-shadow(2vw 1vh 0.5vh red)', { lengthCtx: VP_375 }],
  ['drop-shadow(2vw 1vh 4px) blur(1vw)', { lengthCtx: VP_800 }],
  ['drop-shadow(2vw 1vh 4px) drop-shadow(1vw -1vh 2px)', { lengthCtx: VP_375 }],
  ['drop-shadow(2vw 1vh 4px rgb(0,0,0,0.5)) blur(2vh) brightness(110%)', { lengthCtx: VP_800 }],
  ['drop-shadow(0vw 0vh 0px)', { lengthCtx: VP_ZERO }],
  ['drop-shadow(2vw 1vh 4px currentcolor)', { lengthCtx: VP_800, currentColor: { r: 0.2, g: 0.4, b: 0.6, a: 1 } }],
  // calc with vw/vh still resolves (regression guard)
  ['blur(calc(2vw))', { lengthCtx: VP_800 }],
  ['blur(calc(1vh))', { lengthCtx: VP_375 }],
  ['blur(calc(2vw + 4px))', { lengthCtx: VP_800 }],
  // plain px/em/rem baselines unaffected
  ['blur(4px)', { lengthCtx: VP_800 }],
  ['blur(2em)', { lengthCtx: VP_800 }],
  ['blur(2rem)', { lengthCtx: VP_800 }],
  ['blur(2ch)', { lengthCtx: VP_800 }],
  ['drop-shadow(2px 3px 4px rgba(0,0,0,0.5))', { lengthCtx: VP_800 }],
];

const NULL_CASES = [
  // percent filter lengths are rejected on both sides
  ['blur(10%)', { lengthCtx: VP_800 }],
  ['blur(10%)', { lengthCtx: VP_375 }],
  ['blur(10%)', { lengthCtx: VP_ZERO }],
  ['blur(10%)', {}],
  ['drop-shadow(10%, 0, 2px)', { lengthCtx: VP_800 }],
  ['drop-shadow(10% 0 2px)', { lengthCtx: VP_800 }],
  ['drop-shadow(0 10% 2px)', { lengthCtx: VP_375 }],
  ['drop-shadow(2px 3px 10%)', { lengthCtx: VP_800 }],
  // negative blur radius rejected; negative drop-shadow blur rejected
  ['blur(-2vw)', { lengthCtx: VP_800 }],
  ['blur(-2vh)', { lengthCtx: VP_375 }],
  ['blur(-1px)', { lengthCtx: VP_800 }],
  ['drop-shadow(2vw 1vh -4px)', { lengthCtx: VP_800 }],
  // missing / unusable viewport fails closed
  ['blur(2vw)', {}],
  ['blur(2vw)', undefined],
  ['blur(2vw)', { lengthCtx: {} }],
  ['blur(2vh)', { lengthCtx: {} }],
  ['blur(2vw)', { lengthCtx: { viewport: { width: -1, height: 600 } } }],
  ['blur(2vw)', { lengthCtx: { viewport: { width: 800, height: -1 } } }],
  ['blur(2vh)', { lengthCtx: { viewport: { width: 800, height: -0.5 } } }],
  ['drop-shadow(2vw 1vh)', {}],
  ['drop-shadow(2vw 1vh)', { lengthCtx: { viewport: { width: -1, height: -1 } } }],
  // calc viewport terms still fail closed without a usable viewport
  ['blur(calc(2vw))', {}],
  ['blur(calc(2vw))', { lengthCtx: {} }],
  ['blur(calc(2vw))', { lengthCtx: { viewport: { width: -1, height: 600 } } }],
];

test('M530 kernel adapter matches oracle for literal vw/vh filter lengths', () => {
  assert.ok(VALID_CASES.length >= 40, `expected >= 40 valid cases, got ${VALID_CASES.length}`);
  for (const [text, options] of VALID_CASES) {
    const kernel = adapter.parseFilterList(text, options);
    const oracle = oracleParseFilterList(text, options);
    const label = `${text} @ ${JSON.stringify(options ?? null)}`;
    assert.notEqual(oracle, null, `${label}: oracle should resolve`);
    assert.notEqual(kernel, null, `${label}: kernel should resolve`);
    deepClose(kernel, oracle, label);
  }
});

test('M530 kernel adapter matches oracle fail-closed cases (percent and unusable viewport)', () => {
  for (const [text, options] of NULL_CASES) {
    const kernel = adapter.parseFilterList(text, options);
    const oracle = oracleParseFilterList(text, options);
    const label = `${text} @ ${JSON.stringify(options ?? null)}`;
    assert.equal(oracle, null, `${label}: oracle should reject`);
    assert.equal(kernel, null, `${label}: kernel should reject`);
  }
});

test('M530 kernel adapter resolves representative vw/vh values against viewport dims', () => {
  const blur2vw = adapter.parseFilterList('blur(2vw)', { lengthCtx: VP_800 });
  assert.equal(blur2vw[0].type, 'blur');
  assert.ok(approxEqual(blur2vw[0].value, 16), `blur(2vw)@800x600 = 16, got ${blur2vw[0].value}`);

  const blur2vh = adapter.parseFilterList('blur(2vh)', { lengthCtx: VP_800 });
  assert.ok(approxEqual(blur2vh[0].value, 12), `blur(2vh)@800x600 = 12, got ${blur2vh[0].value}`);

  const shadow = adapter.parseFilterList('drop-shadow(2vw -1vh 4px rgb(0,0,0,0.5))', { lengthCtx: VP_800 });
  assert.equal(shadow[0].type, 'drop-shadow');
  assert.ok(approxEqual(shadow[0].offsetX, 16), `offsetX = 16, got ${shadow[0].offsetX}`);
  assert.ok(approxEqual(shadow[0].offsetY, -6), `offsetY = -6, got ${shadow[0].offsetY}`);
  assert.ok(approxEqual(shadow[0].blur, 4), `blur = 4, got ${shadow[0].blur}`);
  assert.ok(approxEqual(shadow[0].color.a, 0.5), `alpha = 0.5, got ${shadow[0].color.a}`);

  const zero = adapter.parseFilterList('blur(2vw)', { lengthCtx: VP_ZERO });
  assert.equal(zero[0].value, 0, '0x0 viewport resolves 2vw to 0px');

  assert.equal(adapter.parseFilterList('blur(2vw)', {}), null, 'missing lengthCtx fails closed');
  assert.equal(adapter.parseFilterList('blur(10%)', { lengthCtx: VP_800 }), null, 'percent fails closed');
});
