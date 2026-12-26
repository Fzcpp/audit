// M440: CSS decimal number parser fast path (M410 plan Variant A) replacing the
// hot-path std FromStr/dec2flt monomorphizations in style.rs, layout/mod.rs,
// compiled_style.rs, box_model.rs, grid.rs and intrinsic.rs. `numparse` keeps a
// cold `parse::<f64/f32>()` fallback outside the Clinger exact domain, so every
// decimal/overflow/underflow/alphabetic form stays bit-exact with std; the
// f64 + `as f32` path in fs_parse_number (M306 P1-1) is preserved.
//
// Fixture hashes, rects and parity outcomes below were captured from the M434
// baseline artifact (525,702 B / sha256 1128cfad...f47a) and pass on both the
// baseline and M440 wasm. M440 provenance (offline --locked rebuilds, two fresh
// CARGO_TARGET_DIRs byte-identical): 527,621 B / sha256
// da426b5f5bd40a8d7240b8cfa9861431e6fdb89dbd6f45b0b3888bc4144e1bf5. M429
// budget-only policy: this file pins the 584,723 B budget and structural
// invariants, not exact size/sha.
//
// Mutation checks run while preparing this change (offline wasm rebuilds):
// - M306 P1-1 regression: pointing fs_parse_number at parse_f32 (direct f32
//   rounding instead of f64 + `as f32`) fails font-signature-parity.test.mjs
//   and the FontSignature parity test below.
// - Grammar relaxation: dropping scan_number's trailing-byte rejection makes
//   '10pxx' / '1e 2px' parse instead of falling back; fails the fixture hash
//   and the negative-grammar assertions below.
// Pre-existing baseline divergences deliberately not asserted here (status=2 on
// both the M434 base artifact and M440): fontStyle 'oblique 1.7976931348623157e308turn',
// 'oblique 5e-324deg' and 'oblique 1e-400turn' — the JS oracle's parseAngleBits
// regex rejects exponent notation while Rust fs_parse_angle_bits accepts it.
// M440 preserves that baseline behavior (bit-exact requirement).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { AUDIT_STATUS_OK, createAuditKernelSession } from '../../kernel/session.mjs';
import { createOwnKernelLayoutBridge } from '../../src/layout-l2-own/bridge.mjs';
import { computeFontMetricsId } from '../../src/lk2/style-font-id.mjs';
import { makeFixedTextProvider, readOwnWasm } from './helpers.mjs';

const VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });
const FONT = makeFixedTextProvider({ advance: 10, spaceAdvance: 8, lineHeight: 20 });
const WASM_BUDGET = 584723;
const FIXTURE_HASH = '74a08b51c5a277ed52aab8a6905679f67132ecd58e0998576be4a0c8811bbb13';

function buildTree() {
  const children = [];
  const add = (key, style, extra = {}) => children.push({ key, tag: 'div', style, ...extra });

  const widthTokens = [
    '0', '0px', '-0px', '-0.0px', '1.', '1.px', '.5', '.5px', '1.e2px', '12.5px', '0.1px',
    '-12.5px', '1e1px', '2.5E+1px', '2.5e-1px', '5e-1px', '1e-3px', '1.0000000596046448px',
    '123456789012345678901234567890px', '1e400px', '1e-400px', '1e39px', 'NaNpx', 'infpx',
    '1e', '1e+', '1e-', '.', '.e5', '1.e', '--1', '1e--2', '1e2e3', '1.2.3', '1_0', '0x10',
    'auto', 'normal', 'none', ' 12.5px ', '12.5 px', '12.5\tpx', '10pxx', '1e 2px', '1e+ 2px', '1 e2px',
  ];
  widthTokens.forEach((tok, i) => add(`w${i}`, { display: 'block', width: tok, height: '10px', boxSizing: 'border-box' }));

  const marginTokens = ['-12.5px', '+2.5px', '-1e1px', '-0.1px', '-1.0000000596046448px', '-.5px', '1e2px', '-0px', '-1e', '--2px', '1e--2px'];
  marginTokens.forEach((tok, i) => add(`m${i}`, { display: 'block', width: '10px', height: '10px', marginLeft: tok, boxSizing: 'border-box' }));

  const unitTokens = [
    '50%', '33.333333%', '1e1%', '1.0000000596046448%', '1.5em', '2.25rem', '10ch', '12.5ch',
    'calc(50% - 2em)', 'calc(1e1px + 2.5px)', 'min(25%, 100px)', 'max(10px, 12.5px)',
    'clamp(10px, 1.5em, 30px)', '1.0000000596046448em', '0.1rem', '0.5e1em',
  ];
  unitTokens.forEach((tok, i) => add(`u${i}`, { display: 'block', width: tok, height: '10px', boxSizing: 'border-box' }));
  add('uc0', { display: 'block', width: '10ch', chWidth: '7.5px', height: '10px', boxSizing: 'border-box' });
  add('uc1', { display: 'block', width: '12.5ch', chWidth: '1e1px', height: '10px', boxSizing: 'border-box' });

  const lhTokens = ['1.5', '1.5e0', '1.0000000596046448', '4.0', '4', '20px', '2e1px', 'normal', '1e', '1e+', '0.5e1', '0', '-0', '1.0000000596046448px'];
  lhTokens.forEach((tok, i) => add(`lh${i}`, { display: 'block', width: '100px', fontSize: '20px', lineHeight: tok, boxSizing: 'border-box' }, { text: 'ag' }));

  const arTokens = ['16 / 9', '1.5 / 1', '2e1/1e1', '.5/.25', '16 / 0', '1e/9', '1 / 1e', '1e400 / 1', '4/3', '1.0000000596046448 / 1', ' 16 / 9 '];
  arTokens.forEach((tok, i) => add(`ar${i}`, { display: 'block', width: '160px', aspectRatio: tok, boxSizing: 'border-box' }));

  const clampTokens = ['2', '2.5', '1e0', '1e', '0.5', '3.0', '-1', '1.0000000596046448'];
  clampTokens.forEach((tok, i) => add(`lc${i}`, { display: 'block', width: '60px', fontSize: '10px', lineHeight: '20px', overflow: 'hidden', webkitLineClamp: tok, boxSizing: 'border-box' }, { text: 'aaaa bbbb cccc dddd' }));

  const gridTokens = ['10.5px 1fr', '10% 2fr', 'minmax(10px, 1.5fr) 2.5fr', '.5fr 1.5fr', '1e1px 1fr', '1e px 1fr', '33.333% 1fr', '1e1% 2e-1fr', 'minmax(1e1px, 1e0fr) 1fr', 'repeat(2, 1.5fr)'];
  gridTokens.forEach((tok, i) => children.push({
    key: `g${i}`, tag: 'div',
    style: { display: 'grid', width: '300px', gridTemplateColumns: tok, columnGap: '1.5px', rowGap: '1e0px', boxSizing: 'border-box' },
    children: [
      { key: `g${i}a`, tag: 'div', style: { display: 'block', height: '10px' } },
      { key: `g${i}b`, tag: 'div', style: { display: 'block', height: '10px' } },
    ],
  }));

  const ibTokens = ['50%', '1e1%', '50.5%', '1e%', 'NaN%', 'inf%', 'auto'];
  ibTokens.forEach((tok, i) => children.push({
    key: `ib${i}`, tag: 'span',
    style: { display: 'inline-block', width: tok, height: '10px', boxSizing: 'border-box', fontSize: '10px' },
    text: 'ab',
  }));

  return {
    templateId: 'm440.numparse.fixture',
    nodes: [{
      key: 'root', tag: 'div',
      style: { display: 'block', width: '600px', height: '4000px', boxSizing: 'border-box', fontSize: '10px', lineHeight: '20px', chWidth: '7.5px' },
      children,
    }],
  };
}

function rowsOf(res) {
  const s = res.boxesSoA;
  const out = {};
  for (let i = 0; i < s.boxCount; i += 1) {
    out[String(s.nodeKeys[i])] = [s.x[i], s.y[i], s.w[i], s.h[i], s.contentW[i], s.contentH[i], s.lineCount[i]]
      .map((v) => (Number.isFinite(v) ? Math.fround(v) : String(v)));
  }
  return out;
}

test('M440 wasm budget + structural invariants (budget-only policy): <= 584,723 B, valid header, 0 imports / 23 exports', () => {
  const bytes = readOwnWasm();
  assert.ok(bytes.byteLength > 8, `audit_layout_kernel.wasm must be non-empty, got ${bytes.byteLength}`);
  assert.equal(bytes.subarray(0, 4).toString('hex'), '0061736d', 'wasm magic must be 0x0061736d');
  assert.equal(bytes.subarray(4, 8).toString('hex'), '01000000', 'wasm version must be 1');
  assert.ok(bytes.byteLength <= WASM_BUDGET, `wasm size budget ${WASM_BUDGET} exceeded: ${bytes.byteLength}`);
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, 'wasm has 0 external imports');
  assert.equal(WebAssembly.Module.exports(mod).length, 23, 'wasm keeps the 23 frozen ABI exports');
});

test('M440 CSS numeric grammar fixture (widths/margins/units/lineHeight/aspectRatio/lineClamp/grid/inline-block) stays bit-identical to M434 baseline', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const res = bridge.mount('m440', buildTree(), { treeKey: 'm440:fixture', viewport: VIEWPORT });
    assert.equal(res.status, AUDIT_STATUS_OK);
    assert.equal(res.ok, true);
    assert.equal(res.boxesSoA.boxCount, 146);
    const rows = rowsOf(res);
    assert.equal(createHash('sha256').update(JSON.stringify(rows)).digest('hex'), FIXTURE_HASH, '146-box fixture rows bit-identical to M434 baseline');

    // width tokens: exact fast-path values, slow-fallback boundaries, invalid fallback
    assert.equal(rows.w0[2], 0, 'width "0"');
    assert.equal(rows.w2[2], 0, 'width "-0px" accepted');
    assert.equal(rows.w3[2], 0, 'width "-0.0px" accepted');
    assert.equal(rows.w4[2], 1, 'width "1." accepted');
    assert.equal(rows.w5[2], 1, 'width "1.px" accepted');
    assert.equal(rows.w6[2], 0.5, 'width ".5" accepted');
    assert.equal(rows.w7[2], 0.5, 'width ".5px" accepted');
    assert.equal(rows.w8[2], 100, 'width "1.e2px" accepted');
    assert.equal(rows.w9[2], 12.5, 'width "12.5px"');
    assert.equal(rows.w10[2], Math.fround(0.1), 'width "0.1px" f32 bits');
    assert.equal(rows.w11[2], 0, 'width "-12.5px" parsed then clamped to 0');
    assert.equal(rows.w12[2], 10, 'width "1e1px"');
    assert.equal(rows.w13[2], 25, 'width "2.5E+1px"');
    assert.equal(rows.w14[2], 0.25, 'width "2.5e-1px"');
    assert.equal(rows.w15[2], 0.5, 'width "5e-1px"');
    assert.equal(rows.w16[2], Math.fround(0.001), 'width "1e-3px" f32 bits');
    // 17-digit decimal: direct f32 parse rounds up to 1.0000001192092896; Math.fround(Number())
    // (f64 double rounding) would give 1.0. style::length is the single-rounding f32 path.
    assert.equal(rows.w17[2], 1.0000001192092896, 'width "1.0000000596046448px" direct f32 rounding');
    assert.equal(rows.w18[2], Math.fround(123456789012345678901234567890), 'width 30-digit integer');
    assert.equal(rows.w19[2], 'Infinity', 'width "1e400px" overflow via slow fallback');
    assert.equal(rows.w20[2], 0, 'width "1e-400px" underflow to 0');
    assert.equal(rows.w21[2], 'Infinity', 'width "1e39px" f32 overflow');
    assert.equal(rows.w22[2], 0, 'width "NaNpx" slow fallback parses NaN, clamped to 0 box width');
    assert.equal(rows.w23[2], 'Infinity', 'width "infpx" slow fallback');
    for (const key of ['w24', 'w25', 'w26', 'w27', 'w28', 'w29', 'w30', 'w31', 'w32', 'w33', 'w34', 'w35', 'w36', 'w37', 'w38', 'w42', 'w43', 'w44', 'w45']) {
      assert.equal(rows[key][2], 600, `${key} malformed width falls back to auto fill`);
    }
    for (const key of ['w39', 'w40', 'w41']) assert.equal(rows[key][2], 12.5, `${key} surrounding whitespace/unit trim matches baseline`);

    // negative/positive decimal margins exercise parse_f32 directly (no clamp)
    assert.equal(rows.m0[0], -12.5, 'marginLeft "-12.5px"');
    assert.equal(rows.m1[0], 2.5, 'marginLeft "+2.5px"');
    assert.equal(rows.m2[0], -10, 'marginLeft "-1e1px"');
    assert.equal(rows.m3[0], Math.fround(-0.1), 'marginLeft "-0.1px"');
    assert.equal(rows.m4[0], -1.0000001192092896, 'marginLeft "-1.0000000596046448px" direct f32 rounding');
    assert.equal(rows.m5[0], -0.5, 'marginLeft "-.5px"');
    assert.equal(rows.m6[0], 100, 'marginLeft "1e2px"');
    assert.equal(rows.m7[0], 0, 'marginLeft "-0px"');
    for (const key of ['m8', 'm9', 'm10']) assert.equal(rows[key][0], 0, `${key} malformed margin falls back to 0`);

    // resolved_single_suffix (%/em/rem/ch) + calc() + chWidth parse
    assert.equal(rows.u0[2], 300, 'width 50%');
    assert.equal(rows.u1[2], 200, 'width 33.333333%');
    assert.equal(rows.u2[2], 60, 'width 1e1%');
    assert.equal(rows.u3[2], 6.000000476837158, 'width 1.0000000596046448%');
    assert.equal(rows.u4[2], 15, 'width 1.5em');
    assert.equal(rows.u5[2], 36, 'width 2.25rem');
    assert.equal(rows.u6[2], 600, 'width 10ch with chWidth 0 falls back to auto');
    assert.equal(rows.u7[2], 600, 'width 12.5ch with chWidth 0 falls back to auto');
    assert.equal(rows.u8[2], 280, 'width calc(50% - 2em)');
    assert.equal(rows.u9[2], 12.5, 'width calc(1e1px + 2.5px)');
    assert.equal(rows.u10[2], 100, 'width min(25%, 100px)');
    assert.equal(rows.u11[2], 12.5, 'width max(10px, 12.5px)');
    assert.equal(rows.u12[2], 15, 'width clamp(10px, 1.5em, 30px)');
    assert.equal(rows.u13[2], 10.000000953674316, 'width 1.0000000596046448em');
    assert.equal(rows.u14[2], 1.600000023841858, 'width 0.1rem');
    assert.equal(rows.u15[2], 50, 'width 0.5e1em');
    assert.equal(rows.uc0[2], 75, 'width 10ch with chWidth 7.5px');
    assert.equal(rows.uc1[2], 125, 'width 12.5ch with chWidth 1e1px');

    // line_height_kind: Factor / Absolute / Dynamic + direct f32 rounding
    assert.equal(rows.lh0[3], 30, 'lineHeight 1.5 factor');
    assert.equal(rows.lh1[3], 30, 'lineHeight 1.5e0 factor');
    assert.equal(rows.lh2[3], 20.000001907348633, 'lineHeight 1.0000000596046448 direct f32 factor');
    assert.equal(rows.lh3[3], 20, 'lineHeight 4.0 non-factor falls back to absolute clamped');
    assert.equal(rows.lh8[3], 24, 'lineHeight "1e" invalid -> Dynamic fallback 1.2*fontSize');
    assert.equal(rows.lh9[3], 24, 'lineHeight "1e+" invalid -> Dynamic fallback');
    assert.equal(rows.lh10[3], 20, 'lineHeight 0.5e1 = 5px absolute clamped to natural line box');
    assert.equal(rows.lh13[3], 20, 'lineHeight 1.0000000596046448px direct f32 absolute');

    // aspect-ratio split/trim + parse_f32
    assert.equal(rows.ar0[3], 90, 'aspectRatio 16 / 9');
    assert.equal(rows.ar1[3], 106.66667175292969, 'aspectRatio 1.5 / 1');
    assert.equal(rows.ar2[3], 80, 'aspectRatio 2e1/1e1');
    assert.equal(rows.ar3[3], 80, 'aspectRatio .5/.25');
    assert.equal(rows.ar4[3], 0, 'aspectRatio 16 / 0 ignored');
    assert.equal(rows.ar5[3], 0, 'aspectRatio 1e/9 ignored');
    assert.equal(rows.ar6[3], 0, 'aspectRatio 1 / 1e ignored');
    assert.equal(rows.ar8[3], 120, 'aspectRatio 4/3');
    assert.equal(rows.ar9[3], 159.99998474121094, 'aspectRatio 1.0000000596046448 / 1 direct f32 rounding');
    assert.equal(rows.ar10[3], 90, 'aspectRatio whitespace trimmed');

    // webkitLineClamp parse_f32
    assert.equal(rows.lc0[3], 40, 'webkitLineClamp 2');
    assert.equal(rows.lc1[3], 50, 'webkitLineClamp 2.5');
    assert.equal(rows.lc2[3], 20, 'webkitLineClamp 1e0');
    assert.equal(rows.lc3[3], 80, 'webkitLineClamp 1e invalid');
    assert.equal(rows.lc4[3], 10, 'webkitLineClamp 0.5');
    assert.equal(rows.lc5[3], 60, 'webkitLineClamp 3.0');
    assert.equal(rows.lc6[3], 79.9998779296875, 'webkitLineClamp -1 ignored');
    assert.equal(rows.lc7[3], 20.000001907348633, 'webkitLineClamp 1.0000000596046448');

    // grid track_min / parse_bare_track_token / minmax fr parse_f32
    assert.equal(rows.g0a[2], 10.5, 'grid 10.5px 1fr');
    assert.equal(rows.g0b[2], 288, 'grid 1fr remainder');
    assert.equal(rows.g1a[2], 30, 'grid 10% 2fr');
    assert.equal(rows.g2a[2], 111.9375, 'grid minmax(10px, 1.5fr) 2.5fr');
    assert.equal(rows.g3a[2], 74.625, 'grid .5fr 1.5fr');
    assert.equal(rows.g4a[2], 10, 'grid 1e1px 1fr');
    assert.equal(rows.g5a[2], 0, 'grid "1e px" invalid track token');
    assert.equal(rows.g5b[2], 0, 'grid malformed fr remainder');
    assert.equal(rows.g6a[2], 99.9990005493164, 'grid 33.333% 1fr');
    assert.equal(rows.g7a[2], 30, 'grid 1e1% 2e-1fr');
    assert.equal(rows.g8a[2], 149.25, 'grid minmax(1e1px, 1e0fr) 1fr');
    assert.equal(rows.g9a[2], 149.25, 'grid repeat(2, 1.5fr)');

    // inline-block percentage widths / intrinsic pure_percentage parity
    assert.equal(rows.ib0[2], 300, 'inline-block width 50%');
    assert.equal(rows.ib1[2], 60, 'inline-block width 1e1%');
    assert.equal(rows.ib2[2], 303, 'inline-block width 50.5%');
    assert.equal(rows.ib3[2], 20, 'inline-block width 1e% invalid -> content width');
    assert.equal(rows.ib4[2], 0, 'inline-block width NaN% baseline parity');
    assert.equal(rows.ib5[2], 600, 'inline-block width inf% baseline parity');
    assert.equal(rows.ib6[2], 20, 'inline-block width auto -> content width');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

async function mountWidths(tokens) {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const children = tokens.map((tok, i) => ({
      key: `c${i}`, tag: 'div',
      style: { display: 'block', width: tok, height: '10px', boxSizing: 'border-box' },
    }));
    const res = bridge.mount('w', {
      nodes: [{ key: 'root', tag: 'div', style: { display: 'block', width: '600px' }, children }],
    }, { treeKey: 'm440:widths', viewport: VIEWPORT });
    assert.equal(res.status, AUDIT_STATUS_OK);
    const s = res.boxesSoA;
    const byKey = new Map();
    for (let i = 0; i < s.boxCount; i += 1) byKey.set(String(s.nodeKeys[i]), s.w[i]);
    return tokens.map((tok, i) => [tok, byKey.get(`c${i}`)]);
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
}

test('M440 negative grammar teeth: malformed CSS number tokens are rejected (auto width 600), never silently truncated', async () => {
  const invalidTokens = [
    '1e', '1e+', '1e-', '.', '.e5', '1.e', '--1', '++1', '+-1', '1e--2', '1e2e3', '1.2.3', '1..2',
    '1_0', '0x10', 'auto', 'normal', 'none', '10pxx', '1e 2px', '1e+ 2px', '1 e2px', '1,000px',
    '+ 1px', '- 1px', '20 p x', '1e px', '1e+ px', '1e- px', '. px', '1.e px', '--1px', '1e--2px',
    '1.2.3px', '1_0px', '0x10px', '10 pxx', '1e2 e3px', 'Infinityxpx', '  ',
  ];
  const widths = await mountWidths(invalidTokens);
  for (const [tok, w] of widths) {
    assert.equal(w, 600, `malformed width ${JSON.stringify(tok)} must fall back to auto fill 600, got ${String(w)}`);
  }
});

test('M440 FontSignature f64->f32 double-rounding parity: boundary decimal/scientific/NaN/Inf/whitespace styles mount status=0', async () => {
  const cases = [
    { fontStyle: 'oblique 0.3turn' },
    { fontStyle: 'oblique 0.123456789turn' },
    { fontStyle: 'oblique 1.0000000596046448deg' },
    { fontSize: '1.0000000596046448px' },
    { fontSize: '1e39px' },
    { fontStretch: '1.0000000596046448%' },
    { letterSpacing: '1.0000000596046448px' },
    { fontSize: '1e400px' },
    { fontSize: '1e-400px' },
    { fontSize: '5e-324px' },
    { fontSize: '1e-45px' },
    { fontSize: '1e-46px' },
    { fontSize: '3.4028235e38px' },
    { fontSize: '3.4028236e38px' },
    { fontSize: '123456789012345678901234567890px' },
    { fontSize: '0.1px' },
    { fontSize: '.5px' },
    { fontSize: '1.px' },
    { fontSize: '1.e2px' },
    { fontSize: '+2e1px' },
    { fontSize: ' 12.5px ' },
    { fontSize: '12.5 px' },
    { fontSize: '12.5\tpx' },
    { fontSize: '-0px' },
    { fontSize: '-0.0px' },
    { fontSize: '0016px' },
    { fontSize: '1e+0002px' },
    { fontSize: '1.0000000596046448' },
    { fontSize: '1e39' },
    { fontSize: '1e400' },
    { fontSize: '1e-400' },
    { fontSize: 'NaN' },
    { fontSize: 'inf' },
    { fontSize: 'infpx' },
    { fontSize: 'NaNpx' },
    { fontSize: 'normal' },
    { fontSize: '' },
    { fontStyle: 'oblique 1e400deg' },
    { fontStyle: 'oblique -0deg' },
    { fontStyle: 'oblique .5rad' },
    { fontStyle: 'oblique 400grad' },
    { fontWeight: '350.5' },
    { fontWeight: '0.5' },
    { fontWeight: '1e3' },
    { fontWeight: '1e400' },
    { fontWeight: '1.0000000596046448' },
    { fontWeight: '-5' },
    { fontWeight: '1000.5' },
    { fontWeight: '.5' },
    { fontWeight: '001' },
    { fontWeight: 'NaN' },
    { fontWeight: 'inf' },
    { fontWeight: '350.4999999' },
    { fontStretch: '87.5%' },
    { fontStretch: '1e2%' },
    { fontStretch: '1.0000000596046448%' },
    { fontStretch: '1e400%' },
    { fontStretch: '0%' },
    { fontStretch: '.5%' },
    { fontStretch: '100 %' },
    { fontStretch: '1e-400%' },
    { letterSpacing: '0.5px' },
    { letterSpacing: '1e-2px' },
    { letterSpacing: '1e39px' },
    { letterSpacing: '1e400px' },
    { letterSpacing: '-0.0px' },
    { letterSpacing: '1.px' },
    { letterSpacing: '.5px' },
    { letterSpacing: 'normal' },
    { letterSpacing: '0' },
    { wordSpacing: '0.5px' },
    { wordSpacing: '1e-2px' },
    { wordSpacing: '1.0000000596046448px' },
    { wordSpacing: '-1.5px' },
    { fontSize: '1.0000000596046448px', fontStyle: 'oblique 0.3turn' },
    { fontSize: '1e39px', fontWeight: '350.5', fontStretch: '1.0000000596046448%', letterSpacing: '1e-2px' },
  ];
  const baseStyle = { display: 'block', width: '200px', height: '100px' };
  const childStyle = { display: 'block', width: '50px', height: '20px' };
  const session = await createAuditKernelSession(readOwnWasm());
  try {
    for (let i = 0; i < cases.length; i += 1) {
      const style = { ...baseStyle, ...cases[i] };
      const jsFontMetricsId = computeFontMetricsId(style);
      assert.equal(typeof jsFontMetricsId, 'number', `case ${i}: JS fontMetricsId computed`);
      const res = session.mountTree(`m440-font-${i}`, {
        viewport: VIEWPORT,
        nodes: [
          { key: 'root', tag: 'div', style },
          { key: 'child', tag: 'div', parentKey: 'root', style: childStyle },
        ],
      });
      assert.notEqual(res.status, 2, `case ${JSON.stringify(cases[i])}: must not be PROTOCOL_ERROR (Rust↔JS fontMetricsId parity)`);
      assert.equal(res.status, AUDIT_STATUS_OK, `case ${JSON.stringify(cases[i])}: status=0 (got ${res.status}, needsFull=${res.needsFull}, jsFontMetricsId=${jsFontMetricsId})`);
      assert.equal(res.needsFull, false, `case ${JSON.stringify(cases[i])}: needsFull=false`);
      assert.equal(res.boxCount, 2, `case ${JSON.stringify(cases[i])}: root+child boxes`);
      assert.deepEqual([...res.boxesSoA.nodeKeys].sort(), ['child', 'root'], `case ${JSON.stringify(cases[i])}: both node keys present`);
    }
  } finally {
    session.disposeAll();
  }
});
