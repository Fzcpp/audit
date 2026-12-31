import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createValueCoreAdapter } from '../../src/air-style/value-core-adapter.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const wasmExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH))),
  {},
).exports;
const adapter = createValueCoreAdapter({ exports: wasmExports, memory: wasmExports.memory });

const parseColor = (text, options) => adapter.parseColor(text, options);
const parseShadowList = (text, options) => adapter.parseShadowList(text, options);

// The kernel's resolveVars takes a Map/plain object of custom properties
// (callback lookups are not supported). Materialize every custom property
// reachable from the text through the test's pure lookup function, following
// nested var() chains (a resolved value may reference another custom property
// absent from the outer text) up to a small depth cap.
const VAR_CHAIN_DEPTH = 8;
const resolveVars = (text, lookup) => {
  const vars = {};
  const seen = new Set();
  let frontier = new Set(text.match(/--[\w-]+/g) ?? []);
  for (let depth = 0; depth < VAR_CHAIN_DEPTH && frontier.size > 0; depth += 1) {
    const next = new Set();
    for (const name of frontier) {
      if (seen.has(name)) continue;
      seen.add(name);
      const value = lookup(name);
      if (value === undefined) continue;
      vars[name] = value;
      for (const nested of String(value).match(/--[\w-]+/g) ?? []) {
        if (!seen.has(nested)) next.add(nested);
      }
    }
    frontier = next;
  }
  return adapter.resolveVars(text, vars);
};

// Kernel channels are f32: 1e-6 absolute tolerance covers f32 rounding of
// the double-precision spec expectations.
const F32_EPS = 1e-6;

function closeColor(actual, expected, eps = 1e-6) {
  assert.ok(actual, `color present (expected ${JSON.stringify(expected)})`);
  assert.deepEqual(Object.keys(actual).sort(), ['a', 'b', 'g', 'r'], 'color object shape is {r,g,b,a}');
  for (const k of ['r', 'g', 'b', 'a']) {
    assert.ok(Number.isFinite(actual[k]), `${k} is finite`);
    assert.ok(actual[k] >= 0 && actual[k] <= 1, `${k} in [0,1]: ${actual[k]}`);
    assert.ok(Math.abs(actual[k] - expected[k]) <= eps, `${k}: ${actual[k]} != ${expected[k]}`);
  }
}

test('M1254 premultiplied: #ff0000 35% + transparent stays saturated rgb(255,0,0)@0.35 (flippy-knife blade glow)', () => {
  const c = parseColor('color-mix(in srgb, #ff0000 35%, transparent)');
  closeColor(c, { r: 1, g: 0, b: 0, a: 0.35 });
  // the classic non-premultiplied bug darkens to rgb(89,0,0)@0.35 (r=0.35)
  assert.ok(Math.abs(c.r - 0.35) > 0.1, `r=${c.r} must not be the non-premultiplied 0.35`);
});

test('M1254 premultiplied with translucent operands un-premultiplies each channel', () => {
  // rgba(255,0,0,0.5) 50% + blue 50%: premul red .25, blue .5, alpha .75
  // => r=.25/.75=1/3, b=.5/.75=2/3 (non-premul would give r=.25, b=.5)
  closeColor(
    parseColor('color-mix(in srgb, rgba(255,0,0,0.5) 50%, blue 50%)'),
    { r: 1 / 3, g: 0, b: 2 / 3, a: 0.75 },
    F32_EPS,
  );
  // reversed operand order must not change premultiplied result
  closeColor(
    parseColor('color-mix(in srgb, blue 50%, rgba(255,0,0,0.5) 50%)'),
    { r: 1 / 3, g: 0, b: 2 / 3, a: 0.75 },
    F32_EPS,
  );
  // both translucent: rgb(100% 0% 0%/.7) 25% + rgb(0% 100% 0%/.2) 75%
  // premul: r=.175, g=.15, alpha=.325 => r=.175/.325, g=.15/.325 (CSS Color 5 §3.5 worked example)
  closeColor(
    parseColor('color-mix(in srgb, rgb(100% 0% 0% / 0.7) 25%, rgb(0% 100% 0% / 0.2) 75%)'),
    { r: 0.175 / 0.325, g: 0.15 / 0.325, b: 0, a: 0.325 },
  );
});

test('M1254 var(--blade) resolves before mixing and feeds the box-shadow color slot', () => {
  const lookup = (name) => ({ '--blade': '#dbe7ef' })[name];
  const resolved = resolveVars('0 0 20px color-mix(in srgb, var(--blade) 35%, transparent)', lookup);
  assert.equal(resolved, '0 0 20px color-mix(in srgb, #dbe7ef 35%, transparent)');
  const blade = parseColor('#dbe7ef');
  const direct = parseColor(resolved.slice('0 0 20px '.length));
  closeColor(direct, { r: blade.r, g: blade.g, b: blade.b, a: 0.35 });
  // non-premultiplied bug would scale every channel by 0.35:
  assert.ok(Math.abs(direct.r - blade.r * 0.35) > 0.1, 'channels must not be darkened by alpha');

  const shadows = parseShadowList(resolved);
  assert.ok(shadows && shadows.length === 1, 'shadow layer parses');
  assert.equal(shadows[0].offsetX, 0);
  assert.equal(shadows[0].offsetY, 0);
  assert.equal(shadows[0].blur, 20);
  closeColor(shadows[0].color, { r: blade.r, g: blade.g, b: blade.b, a: 0.35 });

  // var() with fallback inside the mix resolves through the same path
  const withFallback = resolveVars('color-mix(in srgb, var(--missing, #ff0000) 35%, transparent)', lookup);
  closeColor(parseColor(withFallback), { r: 1, g: 0, b: 0, a: 0.35 });
  // unresolved var() stays null (parseColor does not resolve vars; declaration drops upstream)
  assert.equal(parseColor('color-mix(in srgb, var(--blade) 35%, transparent)'), null);
  assert.equal(resolveVars('color-mix(in srgb, var(--missing) 35%, transparent)', lookup), null);
});

test('M181 nested var() chain resolves when the inner custom property is absent from the outer text', () => {
  const lookup = (name) => ({ '--a': 'var(--b)', '--b': 'red' })[name];
  // --a's value references --b, which never appears in the declaration text;
  // the local materializer must follow the chain before calling the kernel.
  const resolved = resolveVars('color-mix(in srgb, var(--a) 50%, blue)', lookup);
  assert.equal(resolved, 'color-mix(in srgb, red 50%, blue)');
  closeColor(parseColor(resolved), { r: 0.5, g: 0, b: 0.5, a: 1 });
  // fallback inside a nested value also resolves through the chain
  const withFallback = resolveVars('color-mix(in srgb, var(--a, green) 50%, blue)', (name) => (
    ({ '--a': 'var(--missing, green)' })[name]
  ));
  assert.equal(withFallback, 'color-mix(in srgb, green 50%, blue)');
  // CSS named `green` is #008000: 50/50 srgb mix with blue is (0, 128/255/2, 0.5).
  closeColor(parseColor(withFallback), { r: 0, g: 64 / 255, b: 0.5, a: 1 });
});

test('M1254 omitted percentage defaults to 100% - other (both orders, saturated premul)', () => {
  // #00ff00 omitted + #0000ff 25% => 75% lime: opaque operands => plain 75/25
  closeColor(parseColor('color-mix(in srgb, #00ff00, #0000ff 25%)'), { r: 0, g: 0.75, b: 0.25, a: 1 });
  closeColor(parseColor('color-mix(in srgb, #0000ff 25%, #00ff00)'), { r: 0, g: 0.75, b: 0.25, a: 1 });
  // omitted other side against transparent keeps hue saturated at the mixed alpha
  closeColor(parseColor('color-mix(in srgb, #ff0000 35%, transparent)'), { r: 1, g: 0, b: 0, a: 0.35 });
  closeColor(parseColor('color-mix(in srgb, transparent, #00ff00 25%)'), { r: 0, g: 1, b: 0, a: 0.25 });
  // both omitted => 50/50
  closeColor(parseColor('color-mix(in srgb, red, blue)'), { r: 0.5, g: 0, b: 0.5, a: 1 });
});

test('M1254 sum < 100% renormalizes weights and multiplies alpha by sum/100 WITHOUT darkening channels', () => {
  // CSS Color 5: percentages renormalize to 50/50, alpha multiplier = 0.5,
  // channels are the (premultiplied) mix of the renormalized weights.
  closeColor(parseColor('color-mix(in srgb, red 25%, blue 25%)'), { r: 0.5, g: 0, b: 0.5, a: 0.5 });
  // purple 30% + plum 30% shape from the spec: equal mix, alpha 0.6 (here red/blue)
  closeColor(parseColor('color-mix(in srgb, red 30%, blue 30%)'), { r: 0.5, g: 0, b: 0.5, a: 0.6 });
  // translucent operands: premultiplied mixing happens on the renormalized
  // weights, then alpha is multiplied. rgba(red,.5) 25% + blue 25% =>
  // renormalized 50/50 premul mix r=1/3,b=2/3,a=.75, alpha x0.5 => a=.375.
  closeColor(
    parseColor('color-mix(in srgb, rgba(255,0,0,0.5) 25%, blue 25%)'),
    { r: 1 / 3, g: 0, b: 2 / 3, a: 0.375 },
  );
  // spec §3.5 alpha-multiplier worked shape: 20% semi-opaque red + 60% semi-opaque green.
  // Renormalized 25/75 premul: r=.125, g=.15, a=.275; alpha mult 0.8 => a=.22;
  // channels un-premultiply against .275 (the multiplier cancels): r=.125/.275, g=.15/.275.
  closeColor(
    parseColor('color-mix(in srgb, rgba(255,0,0,0.5) 20%, rgba(0,255,0,0.2) 60%)'),
    { r: 0.125 / 0.275, g: 0.15 / 0.275, b: 0, a: 0.22 },
  );
  // same in srgb-linear: linear-light premultiplied mix, then alpha multiplier.
  // premulA=.75; linear red=(1*.5*.5)/.75=1/3, blue=(1*1*.5)/.75=2/3, gamma-encoded.
  const lin = parseColor('color-mix(in srgb-linear, rgba(255,0,0,0.5) 25%, blue 25%)');
  assert.ok(lin, 'srgb-linear under-total mix parses');
  assert.ok(Math.abs(lin.a - 0.375) <= F32_EPS, `alpha ${lin.a} == 0.375`);
  const enc = (c) => 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  assert.ok(Math.abs(lin.r - enc(1 / 3)) <= F32_EPS, `red ${lin.r} == enc(1/3)=${enc(1 / 3)}`);
  assert.ok(Math.abs(lin.b - enc(2 / 3)) <= F32_EPS, `blue ${lin.b} == enc(2/3)=${enc(2 / 3)}`);
});

test('M1254 sum > 100% renormalizes weights with alpha multiplier 1 (no >1 alpha)', () => {
  // both sides within [0,100] but summing over 100: weights renormalize, alpha stays 1
  closeColor(parseColor('color-mix(in srgb, red 80%, blue 80%)'), { r: 0.5, g: 0, b: 0.5, a: 1 });
  closeColor(parseColor('color-mix(in srgb, red 75%, blue 50%)'), { r: 0.6, g: 0, b: 0.4, a: 1 });
  closeColor(parseColor('color-mix(in srgb, red 100%, blue 100%)'), { r: 0.5, g: 0, b: 0.5, a: 1 });
});

test('M1254 degenerate sums and negative percentages fail safe to null; >100% sides renormalize (M739/M749 contract)', () => {
  // Existing contract (M739/M749 parity oracle): percentages above 100 on a
  // side are renormalized by the sum instead of rejected, so
  // `red 150%, blue 50%` is a 75/25 mix and `red 120%, blue` (omitted side
  // defaults to max(0, 100-120)=0) is solid red. Spec grammar restricts mix
  // percentages to [0,100], but tightening that here would break the
  // field-mapper parity oracle; not changed in this mission.
  closeColor(parseColor('color-mix(in srgb, red 150%, blue 50%)'), { r: 0.75, g: 0, b: 0.25, a: 1 });
  closeColor(parseColor('color-mix(in srgb, red 120%, blue)'), { r: 1, g: 0, b: 0, a: 1 });
  // boundary 100% stays valid
  closeColor(parseColor('color-mix(in srgb, red 100%, blue 0%)'), { r: 1, g: 0, b: 0, a: 1 });
  // negative and zero-sum stay invalid (existing contract, unchanged)
  assert.equal(parseColor('color-mix(in srgb, red -10%, blue)'), null);
  assert.equal(parseColor('color-mix(in srgb, red 0%, blue 0%)'), null);
});

test('M1254/M1502 interpolation space gate: srgb/srgb-linear + lab/oklab/lch/oklch/hsl/hwb supported, xyz/display-p3 null', () => {
  closeColor(parseColor('color-mix(in srgb, red, blue)'), { r: 0.5, g: 0, b: 0.5, a: 1 });
  assert.ok(parseColor('color-mix(in srgb-linear, red, blue)'), 'srgb-linear supported');
  for (const space of ['xyz', 'display-p3']) {
    assert.equal(parseColor(`color-mix(in ${space}, red, blue)`), null, `${space} unsupported -> null`);
  }
  // M1502: rectangular (lab/oklab) and polar (lch/oklch/hsl/hwb) spaces now
  // parse; every channel is finite in [0,1] and opaque operands keep alpha 1.
  for (const space of ['hsl', 'oklab', 'oklch', 'lab', 'lch', 'hwb']) {
    const mixed = parseColor(`color-mix(in ${space}, red, blue)`);
    assert.ok(mixed, `${space} supported -> parses`);
    for (const k of ['r', 'g', 'b', 'a']) {
      assert.ok(Number.isFinite(mixed[k]) && mixed[k] >= 0 && mixed[k] <= 1, `${space}.${k} finite in [0,1]: ${mixed[k]}`);
    }
    assert.equal(mixed.a, 1, `${space} opaque operands keep alpha 1`);
  }
  // Channel mixing spot checks: hsl red+blue is magenta; oklab midpoint is
  // the CSS Color 4 Oklab red/blue midpoint, not the srgb purple 0.5.
  closeColor(parseColor('color-mix(in hsl, red, blue)'), { r: 1, g: 0, b: 1, a: 1 }, F32_EPS);
  const oklabMid = parseColor('color-mix(in oklab, red, blue)');
  closeColor(oklabMid, { r: 0.5504410676, g: 0.3256206764, b: 0.6365006972, a: 1 }, 1e-5);
  assert.ok(Math.abs(oklabMid.r - 0.5) > 0.04, `oklab midpoint r=${oklabMid.r} differs from srgb purple 0.5`);
  // missing `in` keyword entirely
  assert.equal(parseColor('color-mix(red, blue)'), null);
  // legacy spellings kept (M739 contract)
  closeColor(parseColor('color-mix(in srgb gamma, red, blue)'), { r: 0.5, g: 0, b: 0.5, a: 1 });
  assert.ok(parseColor('color-mix(in srgb linear, red, blue)'), 'legacy srgb linear supported');
});

test('M1254 computed color object shape matches parseColor callers ({r,g,b,a} floats in [0,1])', () => {
  const samples = [
    '#ff0000',
    'rgb(255 0 0 / 0.5)',
    'red',
    'transparent',
    'color-mix(in srgb, #dbe7ef 35%, transparent)',
    'color-mix(in srgb-linear, red 25%, blue 25%)',
    'color-mix(in srgb, transparent, transparent)',
  ];
  for (const css of samples) {
    const c = parseColor(css);
    assert.ok(c, `${css} parses`);
    closeColor(c, c, 0); // identity: shape + range invariants
  }
  // fully transparent mix: alpha 0, channels 0 (no NaN from 0/0 un-premultiply)
  closeColor(parseColor('color-mix(in srgb, transparent, transparent)'), { r: 0, g: 0, b: 0, a: 0 });
  closeColor(parseColor('color-mix(in srgb, transparent 0%, red 100%)'), { r: 1, g: 0, b: 0, a: 1 });
});
