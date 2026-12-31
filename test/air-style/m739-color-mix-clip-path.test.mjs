import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
} from '../../src/air-style/value-core-adapter.mjs';
import { splitValueTokens } from '../../src/air-style/value-tokenize.mjs';
import { normalizeStyleRecordV2Only } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { doc, el } from './helpers.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))),
  ),
  {},
).exports;
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const initialProvider = getValueCoreAdapterProvider();
before(() => {
  setValueCoreAdapterProvider(() => VALUE_CORE_ADAPTER);
});
after(() => {
  setValueCoreAdapterProvider(initialProvider);
});
const expandShorthand = (prop, value) => VALUE_CORE_ADAPTER.expandShorthand(prop, value);
const parseColor = (text) => VALUE_CORE_ADAPTER.parseColor(text);
const parseClipPath = (text) => VALUE_CORE_ADAPTER.parseClipPath(text);
const parseFilterList = (text, options) => VALUE_CORE_ADAPTER.parseFilterList(text, options);
const parseGradient = (text, options) => VALUE_CORE_ADAPTER.parseGradient(text, options);
const parseShadowList = (text, options) => VALUE_CORE_ADAPTER.parseShadowList(text, options);
const resolveClipPath = (shape, box) => VALUE_CORE_ADAPTER.resolveClipPath(shape, box);

const VP = { width: 1000, height: 800 };

// Kernel colour channels are f32: literals like 0.3 come back as
// 0.30000001192092896, so comparisons carry f32 quantization slack.
function closeColor(actual, expected, eps = 1e-6) {
  assert.ok(actual, 'color present');
  for (const k of ['r', 'g', 'b', 'a']) {
    assert.ok(Math.abs(actual[k] - expected[k]) < eps, `${k}: ${actual[k]} != ${expected[k]}`);
  }
}

function closeNum(actual, expected, eps = 1e-6) {
  assert.ok(Number.isFinite(actual), 'finite');
  assert.ok(Math.abs(actual - expected) < eps, `${actual} != ${expected}`);
}

test('M739 parseColor resolves color-mix(in srgb) broadly with CSS weights', () => {
  closeColor(parseColor('color-mix(in srgb, red 30%, blue)'), { r: 0.3, g: 0, b: 0.7, a: 1 });
  closeColor(parseColor('color-mix(in srgb, red, blue 40%)'), { r: 0.6, g: 0, b: 0.4, a: 1 });
  closeColor(parseColor('color-mix(in srgb, red 50%, transparent 50%)'), { r: 1, g: 0, b: 0, a: 0.5 });
  // CSS Color 5 §3.5: percentages summing to !=100% are normalized to sum
  // 100% (here 25/25 -> 50/50 weights); when sum < 100% the resulting alpha
  // is multiplied by sum/100. Premultiplied interpolation (§12.3) of the
  // renormalized weights gives (0.5,0,0.5) at alpha 1, then alpha x0.5.
  closeColor(parseColor('color-mix(in srgb, red 25%, blue 25%)'), { r: 0.5, g: 0, b: 0.5, a: 0.5 });
  // percentages before the color token
  closeColor(parseColor('color-mix(in srgb, 30% red, blue)'), { r: 0.3, g: 0, b: 0.7, a: 1 });
  // function + hex/named sides and case-insensitivity
  closeColor(parseColor('COLOR-MIX(IN SRGB, rgb(255,0,0) 30%, #0000ff)'), { r: 0.3, g: 0, b: 0.7, a: 1 });
  // premultiplied alpha (same semantics as the former gradient-stop path)
  closeColor(
    parseColor('color-mix(in srgb, rgba(255,0,0,0.5) 50%, blue 50%)'),
    { r: 1 / 3, g: 0, b: 2 / 3, a: 0.75 },
    1e-6,
  );
});

test('M739 parseColor color-mix supports srgb-linear and nesting, rejects unsupported spaces', () => {
  const linear = parseColor('color-mix(in srgb-linear, red, blue)');
  // linear-light midpoint of 1 and 0 is 0.5 -> gamma ~0.73536, twice the
  // naive gamma-space 0.5: proves the linear branch really linearises.
  const gammaMid = 1.055 * Math.pow(0.5, 1 / 2.4) - 0.055;
  closeColor(linear, { r: gammaMid, g: 0, b: gammaMid, a: 1 }, 1e-6);
  assert.ok(linear.r > 0.6);
  // nesting resolves recursively
  closeColor(
    parseColor('color-mix(in srgb, color-mix(in srgb, red, blue), blue)'),
    { r: 0.25, g: 0, b: 0.75, a: 1 },
  );
  const nestedGradient = parseGradient('linear-gradient(color-mix(in srgb, red, color-mix(in srgb, red, blue)), blue)');
  assert.ok(nestedGradient);
  closeColor(nestedGradient.stops[0].color, { r: 0.75, g: 0, b: 0.25, a: 1 });
  // M1502: hsl mix space is supported (red + blue in hsl = magenta); still
  // unsupported interpolation spaces / malformed mixes fail safe to null.
  closeColor(parseColor('color-mix(in hsl, red, blue)'), { r: 1, g: 0, b: 1, a: 1 });
  assert.equal(parseColor('color-mix(in display-p3, red, blue)'), null);
  assert.equal(parseColor('color-mix(in srgb, red -50%, blue 50%)'), null);
  assert.equal(parseColor('color-mix(in srgb, red 0%, blue 0%)'), null);
  assert.equal(parseColor('color-mix(in srgb, red)'), null);
  assert.equal(parseColor('color-mix(in srgb, red, blue, green)'), null);
  assert.equal(parseColor('color-mix(red, blue)'), null);
  // Non-string input fails closed with a typed kernel adapter error.
  assert.throws(
    () => parseColor(null),
    (error) => error instanceof ValueCoreAdapterError
      && error.code === 'VALUE_CORE_ADAPTER_INPUT_INVALID',
  );
});

test('M739 color-mix reaches every color context (random-dice declaration shapes)', () => {
  const cyan = { r: 0, g: 1, b: 1, a: 1 };
  const line = { r: 0x33 / 255, g: 0x44 / 255, b: 0x66 / 255, a: 1 };
  const mix = (p) => ({
    r: cyan.r * p + line.r * (1 - p),
    g: cyan.g * p + line.g * (1 - p),
    b: cyan.b * p + line.b * (1 - p),
    a: 1,
  });
  closeColor(parseColor('color-mix(in srgb, cyan 42%, #334466)'), mix(0.42));
  // box-shadow with color-mix (random-dice: 4 declarations)
  const shadows = parseShadowList('0 1px 0 color-mix(in srgb, cyan 24%, transparent)');
  assert.ok(shadows);
  closeColor(shadows[0].color, { r: 0, g: 1, b: 1, a: 0.24 });
  // filter drop-shadow with color-mix (random-dice: 1 declaration)
  const filters = parseFilterList('drop-shadow(0 0 6px color-mix(in srgb, red 60%, transparent))', {
    lengthCtx: { parentFontSize: 16, rootFontSize: 16, viewport: VP, percentBase: VP.width },
  });
  assert.ok(filters);
  closeColor(filters[0].color, { r: 1, g: 0, b: 0, a: 0.6 });
  // shorthand expansion recognises color-mix as the border/background color
  const border = expandShorthand('border', '1px solid color-mix(in srgb, cyan 42%, #334466)');
  assert.ok(border);
  assert.equal(border['border-top-color'], 'color-mix(in srgb, cyan 42%, #334466)');
  const background = expandShorthand('background', 'color-mix(in srgb, red 30%, blue)');
  assert.ok(background);
  assert.equal(background['background-color'], 'color-mix(in srgb, red 30%, blue)');
  // gradient stop still resolves (unchanged behaviour)
  const g = parseGradient('linear-gradient(color-mix(in srgb, red 30%, blue) 25%, blue)');
  closeColor(g.stops[0].color, { r: 0.3, g: 0, b: 0.7, a: 1 });
});

test('M739 kernel: color-mix survives cascade into color/bg/border slots; invalid mix falls through', () => {
  const harness = createKernelTestHarness([
    { selector: '.a', declarations: { color: 'color-mix(in srgb, red 40%, blue)', backgroundColor: 'red' } },
    { selector: '.a', declarations: { backgroundColor: 'color-mix(in srgb, lime 25%, blue)' } },
    { selector: '.b', declarations: { color: 'blue' } },
    { selector: '.b', declarations: { color: 'color-mix(in display-p3, red, blue)' } },
    { selector: '.c', declarations: { border: '1px solid color-mix(in srgb, cyan 42%, #334466)' } },
    { selector: '.d', declarations: { color: 'color-mix(in hsl, red, blue)' } },
  ]);
  try {
    const a = el('div', { className: 'a' });
    const b = el('div', { className: 'b' });
    const c = el('div', { className: 'c' });
    const d = el('div', { className: 'd' });
    const res = harness.resolveTree(doc([a, b, c, d]), { viewport: VP });
    assert.equal(res.nodeErrors.length, 0);
    const recA = normalizeStyleRecordV2Only({ words: res.stylesV2.get(a), tables: res.sideTablesV2 });
    closeNum(recA.color[0], 0.4);
    closeNum(recA.color[2], 0.6);
    closeNum(recA.bgColor[0], 0);
    closeNum(recA.bgColor[1], 0.25);
    closeNum(recA.bgColor[2], 0.75);
    // invalid (display-p3) mix declaration is ignored: the valid lower one wins
    const recB = normalizeStyleRecordV2Only({ words: res.stylesV2.get(b), tables: res.sideTablesV2 });
    closeNum(recB.color[2], 1);
    closeNum(recB.color[0], 0);
    // M1502: a supported hsl mix declaration is retained in the color slot (magenta)
    const recD = normalizeStyleRecordV2Only({ words: res.stylesV2.get(d), tables: res.sideTablesV2 });
    closeNum(recD.color[0], 1);
    closeNum(recD.color[1], 0);
    closeNum(recD.color[2], 1);
    // border shorthand color-mix reaches the border color slot
    const recC = normalizeStyleRecordV2Only({ words: res.stylesV2.get(c), tables: res.sideTablesV2 });
    const line = { r: 0x33 / 255, g: 0x44 / 255, b: 0x66 / 255 };
    closeNum(recC.borderColor[0], 0 * 0.42 + line.r * 0.58);
    closeNum(recC.borderColor[1], 1 * 0.42 + line.g * 0.58);
    closeNum(recC.borderColor[2], 1 * 0.42 + line.b * 0.58);
    assert.equal(recA.borderStyle, 0);
  } finally {
    harness.dispose();
  }
});

test('M739 kernel: var() inside color-mix (random-dice --cyan shape) resolves', () => {
  const harness = createKernelTestHarness([
    {
      selector: 'html',
      declarations: { '--cyan': '#00ffff', '--line': '#334466', '--panel-2': '#10131c' },
    },
    { selector: '.box', declarations: { backgroundColor: 'color-mix(in srgb, var(--cyan) 14%, var(--panel-2))' } },
    { selector: '.bad', declarations: { backgroundColor: 'color-mix(in srgb, var(--missing), blue)' } },
  ]);
  try {
    const html = el('html', { children: [] });
    const box = el('div', { className: 'box' });
    const bad = el('div', { className: 'bad' });
    html.childNodes.push(box, bad);
    box.parentNode = html;
    bad.parentNode = html;
    const res = harness.resolveTree(doc([html]), { viewport: VP });
    assert.equal(res.nodeErrors.length, 0);
    const rec = normalizeStyleRecordV2Only({ words: res.stylesV2.get(box), tables: res.sideTablesV2 });
    const p2 = { r: 0x10 / 255, g: 0x13 / 255, b: 0x1c / 255 };
    closeNum(rec.bgColor[0], 0 * 0.14 + p2.r * 0.86);
    closeNum(rec.bgColor[1], 1 * 0.14 + p2.g * 0.86);
    closeNum(rec.bgColor[2], 1 * 0.14 + p2.b * 0.86);
    // unresolved var() -> declaration dropped -> transparent default stays
    const badRec = normalizeStyleRecordV2Only({ words: res.stylesV2.get(bad), tables: res.sideTablesV2 });
    closeNum(badRec.bgColor[3], 0);
  } finally {
    harness.dispose();
  }
});

test('M739 resolveClipPath resolves polygon calc coordinates per axis (M731 P0)', () => {
  const shape = parseClipPath('polygon(0px 0px, calc(100% - 8.32px) 0px, 100% 8.32px, 0px calc(100% - 8.32px))');
  assert.ok(shape);
  // parse stays symbolic (shape unchanged / not mutated by resolution)
  assert.equal(shape.points[1].x.unit, 'calc');
  const resolved = resolveClipPath(shape, { width: 200, height: 100 });
  assert.equal(resolved.type, 'polygon');
  assert.equal(resolved.fillRule, 'nonzero');
  closeNum(resolved.points[0].x, 0);
  closeNum(resolved.points[1].x, 191.68);
  closeNum(resolved.points[1].y, 0);
  closeNum(resolved.points[2].x, 200);
  closeNum(resolved.points[2].y, 8.32);
  // y calc uses height axis as percent base (100% of 100 - 8.32), not width
  closeNum(resolved.points[3].y, 91.68);
  assert.equal(shape.points[1].x.unit, 'calc');
  // evenodd preserved; percent/em lengths resolve with axis bases
  const even = resolveClipPath(parseClipPath('polygon(evenodd, 0 0, 100% 0, 0 100%)'), { width: 200, height: 100 });
  assert.equal(even.fillRule, 'evenodd');
});

test('M739 resolveClipPath inset calc offsets and round radius scaling', () => {
  const shape = parseClipPath('inset(calc(10% + 2px) 20px round calc(50% - 4px) 10px / 8px)');
  const resolved = resolveClipPath(shape, { width: 200, height: 100 });
  // top/bottom % resolves against the height axis (10% of 100 + 2 = 12)
  closeNum(resolved.top, 12);
  closeNum(resolved.right, 20);
  closeNum(resolved.bottom, 12);
  closeNum(resolved.left, 20);
  // corner-overlap scaling: inner box 160x76; horizontal top sum 96+10=106
  // <= 160 and vertical sums 8+8=16 <= 76, so no scaling applies here
  closeNum(resolved.round.horizontal[0], 96);
  closeNum(resolved.round.vertical[0], 8);
  // oversized radii scale down so adjacent sums fit the edges
  const big = resolveClipPath(parseClipPath('inset(0px round 80px)'), { width: 100, height: 50 });
  closeNum(big.round.horizontal[0], 25);
  closeNum(big.round.horizontal[1], 25);
  closeNum(big.round.horizontal[2], 25);
  closeNum(big.round.horizontal[3], 25);
});

test('M739 resolveClipPath circle/ellipse radii clamp negative calc to 0 and keywords resolve', () => {
  const neg = resolveClipPath(parseClipPath('circle(calc(50% - 2000px))'), { width: 100, height: 100 });
  assert.equal(neg.radius, 0);
  const negEllipse = resolveClipPath(parseClipPath('ellipse(calc(10% - 500px) 20px at center)'), { width: 100, height: 100 });
  assert.equal(negEllipse.radiusX, 0);
  closeNum(negEllipse.centerX, 50);
  closeNum(negEllipse.centerY, 50);
  // circle % radius uses sqrt(w^2+h^2)/sqrt(2) base: 50% of 100 = 50 on square
  const circ = resolveClipPath(parseClipPath('circle(50% at 30% 40%)'), { width: 100, height: 100 });
  closeNum(circ.radius, 50);
  closeNum(circ.centerX, 30);
  closeNum(circ.centerY, 40);
  // keyword radii + calc position (R1 P1-1: circle side distance is cross-axis;
  // center on the top edge -> closest-side = 0, not the X distance 55)
  const kw = resolveClipPath(parseClipPath('circle(closest-side at calc(25% + 5px) top)'), { width: 200, height: 100 });
  closeNum(kw.centerX, 55);
  closeNum(kw.centerY, 0);
  closeNum(kw.radius, 0);
  const far = resolveClipPath(parseClipPath('ellipse(farthest-side farthest-side at 25% 25%)'), { width: 200, height: 100 });
  closeNum(far.radiusX, 150);
  closeNum(far.radiusY, 75);
});

test('M739 resolveClipPath fails safe on bad box/shape and kernel keeps calc clip-path symbolic', () => {
  // Non-object shape fails closed with a typed kernel adapter error.
  assert.throws(
    () => resolveClipPath(null, { width: 100, height: 100 }),
    (error) => error instanceof ValueCoreAdapterError
      && error.code === 'VALUE_CORE_ADAPTER_INPUT_INVALID',
  );
  assert.equal(resolveClipPath(parseClipPath('polygon(0 0, 1px 1px, 2px 2px)'), { width: 0, height: 100 }), null);
  assert.equal(resolveClipPath({ type: 'bogus' }, { width: 100, height: 100 }), null);
  const harness = createKernelTestHarness([
    {
      selector: '.clip',
      declarations: { clipPath: 'polygon(0px 0px, calc(100% - 8.32px) 0px, 100% 100%, 0px calc(100% - 8.32px))' },
    },
  ]);
  try {
    const node = el('div', { className: 'clip' });
    const res = harness.resolveTree(doc([node]), { viewport: VP });
    assert.equal(res.nodeErrors.length, 0);
    const box = harness.getComputedBox(node);
    assert.ok(box);
    // side record stays symbolic; consumption goes through resolveClipPath
    assert.equal(box.clipPath.type, 'polygon');
    const rawClipRow = res.sideTablesV2.clipShapes[0];
    assert.equal(rawClipRow.points[1].x.unit, 8, 'calc-unit clip token in UST1 row');
    assert.ok(Math.abs(rawClipRow.points[1].x.value - 100) < 1e-6);
    assert.ok(Math.abs(rawClipRow.points[1].x.pxTerm + 8.32) < 1e-4);
    // getComputedBox decodes the linear calc token into the symbolic calc length
    // shape consumed by clipLengthToCss, so no resolution is needed here.
    assert.deepEqual(box.clipPath.points[1].x, {
      type: 'length',
      value: 0,
      unit: 'calc',
      expression: 'calc(100% - 8.32px)',
    });
  } finally {
    harness.dispose();
  }
});

test('M739 R1 P1-1 circle side radii use cross-axis min/max (incl. default radius)', () => {
  const box = { width: 200, height: 100 };
  // center: distances 100/100 (x) and 50/50 (y) -> closest 50, farthest 100
  closeNum(resolveClipPath(parseClipPath('circle(closest-side at center)'), box).radius, 50);
  closeNum(resolveClipPath(parseClipPath('circle(farthest-side at center)'), box).radius, 100);
  // at 50% 10%: distances 100/100 (x) and 10/90 (y) -> closest 10, farthest 100
  closeNum(resolveClipPath(parseClipPath('circle(closest-side at 50% 10%)'), box).radius, 10);
  closeNum(resolveClipPath(parseClipPath('circle(farthest-side at 50% 10%)'), box).radius, 100);
  // default radius is closest-side: bare circle(at ...) and circle() affected too
  closeNum(resolveClipPath(parseClipPath('circle(at center)'), box).radius, 50);
  closeNum(resolveClipPath(parseClipPath('circle()'), box).radius, 50);
  closeNum(resolveClipPath(parseClipPath('circle(at 50% 10%)'), box).radius, 10);
  // off-center x binding for closest-side at top edge stays 0 (cy = 0)
  closeNum(resolveClipPath(parseClipPath('circle(closest-side at 10% 0%)'), box).radius, 0);
  // ellipse per-axis handling is unchanged: x farthest = max(100,100), y closest = min(10,90)
  const ell = resolveClipPath(parseClipPath('ellipse(farthest-side closest-side at 50% 10%)'), box);
  closeNum(ell.radiusX, 100);
  closeNum(ell.radiusY, 10);
  // corner keywords are axis-free and unchanged
  closeNum(resolveClipPath(parseClipPath('circle(closest-corner at center)'), box).radius, Math.hypot(100, 50));
  closeNum(resolveClipPath(parseClipPath('circle(farthest-corner at center)'), box).radius, Math.hypot(100, 50));
});

test('M739 R1 P1-2 resolveClipPath is the value core adapter leaf (resolver.mjs export retired)', () => {
  assert.equal(typeof resolveClipPath, 'function');
  assert.equal(resolveClipPath(parseClipPath('circle(10px at center)'), { width: 100, height: 100 }).radius, 10);
});

test('M739 R1 nits: legacy srgb spellings kept, deep nesting fails safe', () => {
  closeColor(parseColor('color-mix(in srgb gamma, red, blue)'), { r: 0.5, g: 0, b: 0.5, a: 1 });
  const legacyLinear = parseColor('color-mix(in srgb linear, red, blue)');
  const modernLinear = parseColor('color-mix(in srgb-linear, red, blue)');
  assert.ok(legacyLinear);
  closeColor(legacyLinear, modernLinear, 1e-9);
  assert.ok(legacyLinear.r > 0.6);
  // nesting beyond VAR_MAX_DEPTH (10) fails safe to null instead of unbounded recursion
  let deep = 'red';
  for (let i = 0; i < 30; i += 1) deep = `color-mix(in srgb, ${deep}, blue)`;
  assert.equal(parseColor(deep), null);
});

test('M739 token helper: color-mix survives splitValueTokens as one token', () => {
  const toks = splitValueTokens('1px solid color-mix(in srgb, cyan 42%, #334466)');
  assert.equal(toks.length, 3);
  assert.equal(toks[2], 'color-mix(in srgb, cyan 42%, #334466)');
});
