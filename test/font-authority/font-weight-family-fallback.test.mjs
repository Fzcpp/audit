import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createFontMetricsAuthority,
  REJECT_REASONS,
} from '../../src/font-authority/index.mjs';
import { buildCustomTtf, buildTtc } from '../font-shaper-rs/ttf-builder.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const WASM_BYTES = fs.readFileSync(path.join(AUDIT_DIR, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm'));

// --- Minimal local SFNT assembly with an OS/2 table so each fixture face carries a
// real usWeightClass / fsSelection that fingerprinting can read back. ---

function assembleSfntLocal(tables) {
  const sorted = tables.slice().sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const numTables = sorted.length;
  let entrySelector = 0;
  while ((1 << (entrySelector + 1)) <= numTables) entrySelector += 1;
  const searchRange = (1 << entrySelector) * 16;
  const rangeShift = numTables * 16 - searchRange;
  const headerSize = 12 + numTables * 16;
  const totalSize = headerSize + sorted.reduce((s, [, data]) => s + ((data.length + 3) & ~3), 0);
  const out = new Uint8Array(totalSize);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000);
  dv.setUint16(4, numTables);
  dv.setUint16(6, searchRange);
  dv.setUint16(8, entrySelector);
  dv.setUint16(10, rangeShift);
  let offset = headerSize;
  sorted.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    out.set(Uint8Array.from(tag, (c) => c.charCodeAt(0)), rec);
    dv.setUint32(rec + 8, offset);
    dv.setUint32(rec + 12, data.length);
    out.set(data, offset);
    offset += (data.length + 3) & ~3;
  });
  return out;
}

function fontWithOs2({ advance, weightClass, fsSelection }) {
  const ttf = buildCustomTtf({
    unitsPerEm: 1000,
    charAdvances: { A: advance, V: advance, '0': 600, ' ': 250 },
  });
  const dv = new DataView(ttf.buffer, ttf.byteOffset, ttf.byteLength);
  const numTables = dv.getUint16(4, false);
  const tables = [];
  for (let i = 0; i < numTables; i += 1) {
    const rec = 12 + i * 16;
    const tag = String.fromCharCode(ttf[rec], ttf[rec + 1], ttf[rec + 2], ttf[rec + 3]);
    const offset = dv.getUint32(rec + 8, false);
    const length = dv.getUint32(rec + 12, false);
    tables.push([tag, ttf.slice(offset, offset + length)]);
  }
  const os2 = new Uint8Array(96);
  const odv = new DataView(os2.buffer);
  odv.setUint16(0, 4, false); // version
  odv.setUint16(4, weightClass, false); // usWeightClass
  odv.setUint16(62, fsSelection, false); // fsSelection: bit0 italic, bit5 oblique, bit6 regular, bit7 bold
  tables.push(['OS/2', os2]);
  return assembleSfntLocal(tables);
}

function fsSelectionFor(spec) {
  let bits = 0;
  if (spec.style === 'italic') bits |= 0x0001;
  else if (spec.style === 'oblique') bits |= 0x0020;
  else bits |= 0x0040;
  if (spec.weight >= 700) bits |= 0x0080;
  return bits;
}

// specs: [{ weight, style, advance, id, key, family?, bindWeight?, bindStyle? }]
// All faces live in one TTC (shared file hash) so several faces of one authority coexist.
// bindOrder optionally lists TTC face indexes in a different bind order.
function boundAuthority(specs, bindOrder = null) {
  const ttc = buildTtc(specs.map((s) => fontWithOs2({
    advance: s.advance,
    weightClass: s.weight,
    fsSelection: fsSelectionFor(s),
  })));
  const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES });
  const order = bindOrder || specs.map((_, i) => i);
  for (const idx of order) {
    const s = specs[idx];
    const res = auth.bindFontFace(ttc, {
      faceIndex: idx,
      fontSizePx: 16,
      fontKeyId: s.id,
      fontKey: s.key,
      fontFamily: s.family || 'Test Sans',
      ...(s.bindWeight !== undefined ? { fontWeight: s.bindWeight } : {}),
      ...(s.bindStyle !== undefined ? { fontStyle: s.bindStyle } : {}),
    });
    assert.equal(res.ok, true, `bind ${s.key} (face ${idx}): ${res.message || res.reasonCode || 'failed'}`);
  }
  return { auth, ttc };
}

function selectedFontKeyId(auth, spec) {
  const resolved = auth.toPenRunSpec('A', spec);
  return resolved.fontKeyId;
}

// Bind order leaves the 400 normal face active (last bound) for relative-weight cases.
const MAIN_SPECS = [
  { weight: 100, style: 'normal', advance: 500, id: 101, key: 'w100n' },
  { weight: 500, style: 'normal', advance: 650, id: 105, key: 'w500n' },
  { weight: 700, style: 'normal', advance: 700, id: 107, key: 'w700n' },
  { weight: 900, style: 'normal', advance: 800, id: 109, key: 'w900n' },
  { weight: 400, style: 'italic', advance: 610, id: 114, key: 'w400i' },
  { weight: 700, style: 'italic', advance: 710, id: 117, key: 'w700i' },
  { weight: 400, style: 'oblique', advance: 620, id: 124, key: 'w400o' },
  { weight: 400, style: 'normal', advance: 600, id: 104, key: 'w400n' },
];

test('numeric weights and bold/normal keywords select the CSS Fonts 4 matching face', () => {
  const { auth } = boundAuthority(MAIN_SPECS);
  const cases = [
    [{ fontFamily: 'Test Sans', fontWeight: 100 }, 101],
    [{ fontFamily: 'Test Sans', fontWeight: 400 }, 104],
    [{ fontFamily: 'Test Sans', fontWeight: 500 }, 105],
    [{ fontFamily: 'Test Sans', fontWeight: 700 }, 107],
    [{ fontFamily: 'Test Sans', fontWeight: 900 }, 109],
    [{ fontFamily: 'Test Sans', fontWeight: 'normal' }, 104],
    [{ fontFamily: 'Test Sans', fontWeight: 'bold' }, 107],
    [{ fontFamily: 'Test Sans', fontWeight: 'BOLD' }, 107],
    [{ fontFamily: 'Test Sans', fontWeight: '700' }, 107],
    [{ fontFamily: 'Test Sans', fontWeight: ' 400 ' }, 104],
    // 400..500 band: ascending from target to 500 first.
    [{ fontFamily: 'Test Sans', fontWeight: 450 }, 105],
    // Below 400: descending below first (100), not the nearer-above 400.
    [{ fontFamily: 'Test Sans', fontWeight: 300 }, 101],
    // Above 500: ascending above first.
    [{ fontFamily: 'Test Sans', fontWeight: 600 }, 107],
    [{ fontFamily: 'Test Sans', fontWeight: 800 }, 109],
  ];
  for (const [spec, expectedId] of cases) {
    assert.equal(selectedFontKeyId(auth, spec), expectedId, `spec ${JSON.stringify(spec)}`);
    assert.equal(auth.penRun('A', spec).fastPath, true, `penRun fastPath for ${JSON.stringify(spec)}`);
  }
});

test('weight 400 prefers 500 over lighter and heavier faces (400-500 band rule)', () => {
  const band = boundAuthority([
    { weight: 300, style: 'normal', advance: 550, id: 203, key: 'b300' },
    { weight: 500, style: 'normal', advance: 650, id: 205, key: 'b500' },
    { weight: 700, style: 'normal', advance: 700, id: 207, key: 'b700' },
  ]).auth;
  assert.equal(selectedFontKeyId(band, { fontFamily: 'Test Sans', fontWeight: 400 }), 205, '400 -> 500 before 300');
  assert.equal(selectedFontKeyId(band, { fontFamily: 'Test Sans', fontWeight: 450 }), 205, '450 -> 500');

  const noMedium = boundAuthority([
    { weight: 300, style: 'normal', advance: 550, id: 213, key: 'c300' },
    { weight: 700, style: 'normal', advance: 700, id: 217, key: 'c700' },
  ]).auth;
  assert.equal(selectedFontKeyId(noMedium, { fontFamily: 'Test Sans', fontWeight: 400 }), 213, '400 -> 300 (descending below) before 700');

  const onlyHeavy = boundAuthority([
    { weight: 500, style: 'normal', advance: 650, id: 225, key: 'd500' },
    { weight: 700, style: 'normal', advance: 700, id: 227, key: 'd700' },
  ]).auth;
  assert.equal(selectedFontKeyId(onlyHeavy, { fontFamily: 'Test Sans', fontWeight: 400 }), 225, '400 -> 500');
});

test('weights below 400 and above 500 follow descending-below / ascending-above order', () => {
  const heavy = boundAuthority([
    { weight: 400, style: 'normal', advance: 600, id: 304, key: 'h400' },
    { weight: 900, style: 'normal', advance: 800, id: 309, key: 'h900' },
  ]).auth;
  assert.equal(selectedFontKeyId(heavy, { fontFamily: 'Test Sans', fontWeight: 600 }), 309, '600 -> 900 (ascending above beats nearer 400)');
  assert.equal(selectedFontKeyId(heavy, { fontFamily: 'Test Sans', fontWeight: 800 }), 309, '800 -> 900');

  const mid = boundAuthority([
    { weight: 500, style: 'normal', advance: 650, id: 405, key: 'm500' },
    { weight: 700, style: 'normal', advance: 700, id: 407, key: 'm700' },
  ]).auth;
  assert.equal(selectedFontKeyId(mid, { fontFamily: 'Test Sans', fontWeight: 800 }), 407, '800 -> 700 (nothing above, descending below)');

  const light = boundAuthority([
    { weight: 100, style: 'normal', advance: 500, id: 501, key: 'l100' },
    { weight: 400, style: 'normal', advance: 600, id: 504, key: 'l400' },
  ]).auth;
  assert.equal(selectedFontKeyId(light, { fontFamily: 'Test Sans', fontWeight: 300 }), 501, '300 -> 100 (descending below)');
  assert.equal(selectedFontKeyId(light, { fontFamily: 'Test Sans', fontWeight: 100 }), 501, '100 exact');
});

test('italic/oblique matching prefers the requested style, then falls back within the family', () => {
  const auth = boundAuthority(MAIN_SPECS).auth;
  const cases = [
    [{ fontFamily: 'Test Sans', fontWeight: 400, fontStyle: 'italic' }, 114],
    [{ fontFamily: 'Test Sans', fontWeight: 700, fontStyle: 'italic' }, 117],
    [{ fontFamily: 'Test Sans', fontWeight: 900, fontStyle: 'italic' }, 117],
    [{ fontFamily: 'Test Sans', fontWeight: 400, fontStyle: 'oblique' }, 124],
    [{ fontFamily: 'Test Sans', fontWeight: 400, fontStyle: 'oblique 14deg' }, 124],
    [{ fontFamily: 'Test Sans', fontWeight: 400, fontStyle: 'normal' }, 104],
    [{ fontFamily: 'Test Sans', fontWeight: 700, fontStyle: 'normal' }, 107],
    // Style-only requests rank with the default 400 weight.
    [{ fontFamily: 'Test Sans', fontStyle: 'italic' }, 114],
    [{ fontFamily: 'Test Sans', fontStyle: 'oblique' }, 124],
    [{ fontFamily: 'Test Sans', fontStyle: 'oblique 14deg' }, 124],
    [{ fontFamily: 'Test Sans', fontStyle: 'normal' }, 104],
  ];
  for (const [spec, expectedId] of cases) {
    assert.equal(selectedFontKeyId(auth, spec), expectedId, `spec ${JSON.stringify(spec)}`);
  }

  // No italic/oblique faces: the normal faces of the family serve the request.
  const normalsOnly = boundAuthority([
    { weight: 400, style: 'normal', advance: 600, id: 604, key: 'n400' },
    { weight: 700, style: 'normal', advance: 700, id: 607, key: 'n700' },
  ]).auth;
  assert.equal(selectedFontKeyId(normalsOnly, { fontFamily: 'Test Sans', fontWeight: 700, fontStyle: 'italic' }), 607, 'italic 700 -> normal 700 when no italic exists');
  assert.equal(selectedFontKeyId(normalsOnly, { fontFamily: 'Test Sans', fontWeight: 400, fontStyle: 'oblique' }), 604, 'oblique 400 -> normal 400 when no oblique exists');
});

test('family lists fall back past unavailable families to the next bound family', () => {
  const { auth } = boundAuthority([
    { weight: 400, style: 'normal', advance: 600, id: 301, key: 'yahei', family: 'Microsoft YaHei' },
    { weight: 400, style: 'normal', advance: 700, id: 302, key: 'fallback', family: 'Fallback Sans' },
    { weight: 400, style: 'normal', advance: 800, id: 303, key: 'gensans', family: 'sans-serif' },
    { weight: 400, style: 'normal', advance: 900, id: 304, key: 'genmono', family: 'monospace' },
  ]);
  assert.equal(selectedFontKeyId(auth, { fontFamily: '"Custom", "Microsoft YaHei", sans-serif' }), 301, 'unavailable Custom -> Microsoft YaHei');
  assert.equal(selectedFontKeyId(auth, { fontFamily: 'Custom, Missing, Fallback Sans' }), 302, 'falls through two unavailable families');
  assert.equal(selectedFontKeyId(auth, { fontFamily: 'Custom, sans-serif' }), 303, 'bound sans-serif face');
  assert.equal(selectedFontKeyId(auth, { fontFamily: 'Custom, monospace' }), 304, 'bound monospace face');
  assert.equal(selectedFontKeyId(auth, { fontFamily: '"custom", "MICROSOFT YAHEI"' }), 301, 'case-insensitive quoted tokens');
  assert.equal(auth.penRun('A', { fontFamily: '"Custom", "Microsoft YaHei", sans-serif' }).fastPath, true);
});

test('generic families resolve deterministically through the active face family', () => {
  const { auth } = boundAuthority([
    { weight: 700, style: 'normal', advance: 700, id: 407, key: 'g700', family: 'Microsoft YaHei' },
    { weight: 400, style: 'normal', advance: 600, id: 401, key: 'g400', family: 'Microsoft YaHei' },
  ]);
  assert.equal(selectedFontKeyId(auth, { fontFamily: 'Nope, sans-serif' }), 401, 'unbound generic -> active family default weight');
  assert.equal(selectedFontKeyId(auth, { fontFamily: 'Nope, sans-serif', fontWeight: 700 }), 407, 'generic + bold -> bold face of active family');
  assert.equal(selectedFontKeyId(auth, { fontFamily: 'Nope, monospace' }), 401, 'monospace generic resolves the same deterministic way');
  for (let i = 0; i < 5; i += 1) {
    assert.equal(selectedFontKeyId(auth, { fontFamily: 'Nope, sans-serif' }), 401, `repeat ${i} stays deterministic`);
  }
});

test('quoted family names containing commas parse as a single family token', () => {
  const { auth } = boundAuthority([
    { weight: 400, style: 'normal', advance: 600, id: 501, key: 'commaface', family: '"Foo, Bar"' },
  ]);
  assert.equal(selectedFontKeyId(auth, { fontFamily: '"Foo, Bar", sans-serif' }), 501);
});

test('unknown families without a generic fallback still reject FONT_NOT_BOUND', () => {
  const { auth } = boundAuthority([
    { weight: 400, style: 'normal', advance: 600, id: 601, key: 'only', family: 'Microsoft YaHei' },
  ]);
  const decision = auth.routeFor('A', { fontFamily: 'Other Font' });
  assert.notEqual(decision.route, 'l1-direct');
  assert.equal(decision.reasonCode, REJECT_REASONS.FONT_NOT_BOUND);
  const pen = auth.penRun('A', { fontFamily: 'Other Font' });
  assert.equal(pen.fastPath, false);
  assert.equal(pen.reason, REJECT_REASONS.FONT_NOT_BOUND);
});

test('selection is deterministic across repeated calls and bind order', () => {
  const { auth } = boundAuthority(MAIN_SPECS);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(selectedFontKeyId(auth, { fontFamily: 'Test Sans', fontWeight: 600 }), 107, `repeat ${i}`);
  }

  const pair = [
    { weight: 400, style: 'normal', advance: 600, id: 701, key: 'p400' },
    { weight: 900, style: 'normal', advance: 800, id: 709, key: 'p900' },
  ];
  const forward = boundAuthority(pair).auth;
  const reversed = boundAuthority(pair, [1, 0]).auth;
  for (const candidate of [forward, reversed]) {
    assert.equal(selectedFontKeyId(candidate, { fontFamily: 'Test Sans', fontWeight: 600 }), 709, '600 -> 900 regardless of bind order');
    assert.equal(selectedFontKeyId(candidate, { fontFamily: 'Test Sans', fontWeight: 400 }), 701);
  }

  // Same weight+style tie inside one family: lowest faceIndex wins in both bind orders.
  const tie = [
    { weight: 400, style: 'normal', advance: 600, id: 801, key: 't0' },
    { weight: 400, style: 'normal', advance: 900, id: 802, key: 't1' },
  ];
  assert.equal(selectedFontKeyId(boundAuthority(tie).auth, { fontFamily: 'Test Sans', fontWeight: 400 }), 801);
  assert.equal(selectedFontKeyId(boundAuthority(tie, [1, 0]).auth, { fontFamily: 'Test Sans', fontWeight: 400 }), 801);
});

test('unbound sizes derive the CSS-matched face deterministically in both bind orders', () => {
  const reversedOrder = MAIN_SPECS.map((_, i) => MAIN_SPECS.length - 1 - i);
  for (const bindOrder of [null, reversedOrder]) {
    const { auth } = boundAuthority(MAIN_SPECS, bindOrder);
    assert.equal(selectedFontKeyId(auth, { fontFamily: 'Test Sans', fontWeight: 700, fontSizePx: 24 }), 107, '700 @24px');
    assert.equal(selectedFontKeyId(auth, { fontFamily: 'Test Sans', fontStyle: 'italic', fontSizePx: 24 }), 114, 'style-only italic @24px');
    assert.equal(selectedFontKeyId(auth, { fontFamily: 'Test Sans', fontStyle: 'oblique', fontSizePx: 24 }), 124, 'style-only oblique @24px');
    assert.equal(selectedFontKeyId(auth, { fontWeight: 700, fontSizePx: 24 }), 107, 'weight-only 700 @24px');
    assert.equal(selectedFontKeyId(auth, { fontWeight: 900, fontStyle: 'italic', fontSizePx: 24 }), 117, 'weight+style-only @24px');
    assert.equal(
      auth.penRun('A', { fontFamily: 'Test Sans', fontWeight: 700, fontSizePx: 24 }).fastPath,
      true,
      '24px penRun fastPath',
    );
  }

  const pair = [
    { weight: 400, style: 'normal', advance: 600, id: 701, key: 'p400' },
    { weight: 900, style: 'normal', advance: 800, id: 709, key: 'p900' },
  ];
  for (const bindOrder of [[0, 1], [1, 0]]) {
    const auth = boundAuthority(pair, bindOrder).auth;
    assert.equal(
      selectedFontKeyId(auth, { fontFamily: 'Test Sans', fontWeight: 600, fontSizePx: 24 }),
      709,
      `family 600 @24px bind order ${bindOrder}`,
    );
    assert.equal(
      selectedFontKeyId(auth, { fontWeight: 600, fontSizePx: 24 }),
      709,
      `weight-only 600 @24px bind order ${bindOrder}`,
    );
    assert.equal(
      selectedFontKeyId(auth, { fontFamily: 'Test Sans', fontWeight: 400, fontSizePx: 24 }),
      701,
      `family 400 @24px bind order ${bindOrder}`,
    );
  }
});

test('face weight/style come from the fingerprint unless bind options override them', () => {
  const { auth } = boundAuthority([
    { weight: 400, style: 'normal', advance: 600, id: 901, key: 'f400' },
    { weight: 700, style: 'italic', advance: 700, id: 907, key: 'f700i' },
  ]);
  assert.equal(auth.activeBinding.face.fingerprint.weightClass, 700, 'OS/2 usWeightClass read by fingerprint');
  assert.equal(auth.activeBinding.face.fontWeight, 700);
  assert.equal(auth.activeBinding.fontWeight, 700);
  assert.equal(auth.activeBinding.fontStyle, 'italic');
  assert.equal(auth.activeBinding.face.fontStyle, 'italic');

  const override = boundAuthority([
    { weight: 400, style: 'normal', advance: 600, id: 911, key: 'o400' },
    { weight: 400, style: 'normal', advance: 900, id: 912, key: 'o700', bindWeight: 700 },
  ]).auth;
  assert.equal(override.activeBinding.fontWeight, 700, 'bind-time fontWeight overrides the fingerprint weight');
  assert.equal(selectedFontKeyId(override, { fontFamily: 'Test Sans', fontWeight: 700 }), 912);
  assert.equal(selectedFontKeyId(override, { fontFamily: 'Test Sans', fontWeight: 400 }), 911);
});

test('explicit fontKeyId identity is not overridden by weight, style, or size', () => {
  const reversedOrder = MAIN_SPECS.map((_, i) => MAIN_SPECS.length - 1 - i);
  for (const bindOrder of [null, reversedOrder]) {
    const { auth } = boundAuthority(MAIN_SPECS, bindOrder);
    const label = bindOrder ? 'reversed bind order' : 'forward bind order';

    assert.equal(selectedFontKeyId(auth, { fontKeyId: 107 }), 107, `fontKeyId alone (${label})`);
    assert.equal(selectedFontKeyId(auth, { fontKeyId: 107, fontWeight: 400 }), 107, `fontKeyId + weight 400 (${label})`);
    assert.equal(selectedFontKeyId(auth, { fontKeyId: 104, fontWeight: 700 }), 104, `fontKeyId + weight 700 (${label})`);
    assert.equal(selectedFontKeyId(auth, { fontKeyId: 107, fontWeight: 'bold', fontStyle: 'italic' }), 107, `fontKeyId + bold italic (${label})`);
    assert.equal(selectedFontKeyId(auth, { fontKeyId: 114, fontStyle: 'normal' }), 114, `italic fontKeyId + normal style (${label})`);

    assert.equal(selectedFontKeyId(auth, { fontKeyId: 107, fontSizePx: 16 }), 107, `fontKeyId @16px (${label})`);
    assert.equal(selectedFontKeyId(auth, { fontKeyId: 104, fontWeight: 700, fontSizePx: 16 }), 104, `fontKeyId + weight @16px (${label})`);
    assert.equal(selectedFontKeyId(auth, { fontKeyId: 107, fontSizePx: 24 }), 107, `fontKeyId @24px (${label})`);
    assert.equal(
      selectedFontKeyId(auth, { fontKeyId: 104, fontWeight: 700, fontStyle: 'italic', fontSizePx: 24 }),
      104,
      `fontKeyId + weight/style @24px (${label})`,
    );
    assert.equal(auth.penRun('A', { fontKeyId: 107, fontSizePx: 24 }).fastPath, true, `fontKeyId penRun fastPath @24px (${label})`);

    const advance107 = auth.getAdvance(0x41, { fontKeyId: 107 });
    const advance104 = auth.getAdvance(0x41, { fontKeyId: 104 });
    assert.ok(Math.abs(advance107 - 11.2) < 0.05, `face 107 advance 11.2px @16px (${label}), got ${advance107}`);
    assert.ok(Math.abs(advance104 - 9.6) < 0.05, `face 104 advance 9.6px @16px (${label}), got ${advance104}`);
    assert.ok(Math.abs(advance107 - advance104) > 0.1, `107 and 104 advances stay distinct (${label})`);
    assert.ok(
      Math.abs(auth.getAdvance(0x41, { fontKeyId: 107, fontWeight: 400, fontSizePx: 16 }) - 11.2) < 0.05,
      `weight does not redirect explicit fontKeyId metrics (${label})`,
    );
    assert.ok(
      Math.abs(auth.getAdvance(0x41, { fontKeyId: 107, fontSizePx: 24 }) - 16.8) < 0.05,
      `face 107 advance derived @24px (${label})`,
    );
    assert.ok(Math.abs(auth.resolveBaseAdvance(107, 0x41) - 11.2) < 0.05, `resolveBaseAdvance(107) (${label})`);
    assert.ok(Math.abs(auth.resolveBaseAdvance(104, 0x41) - 9.6) < 0.05, `resolveBaseAdvance(104) (${label})`);
    assert.ok(Math.abs(auth.getBaseAdvanceFor(107, 0x41) - 11.2) < 0.05, `getBaseAdvanceFor(107) (${label})`);
    assert.ok(Math.abs(auth.getBaseAdvanceFor(104, 0x41) - 9.6) < 0.05, `getBaseAdvanceFor(104) (${label})`);
  }
});

test('unknown explicit fontKeyId rejects FONT_NOT_BOUND and opts.fontKeyId pins identity', () => {
  const { auth } = boundAuthority(MAIN_SPECS);
  assert.equal(auth.getAdvance(0x41, { fontKeyId: 999 }), undefined);
  assert.equal(auth.toPenRunSpec('A', { fontKeyId: 999 }).authorityReasonCode, REJECT_REASONS.FONT_NOT_BOUND);
  assert.equal(auth.routeFor('A', { fontKeyId: 999 }).reasonCode, REJECT_REASONS.FONT_NOT_BOUND);

  const viaOpts = auth._resolveBindingForRequest({ fontWeight: 700 }, { fontKeyId: 107, fontSpecMustMatch: false });
  assert.equal(viaOpts.binding && viaOpts.binding.fontKeyId, 107, 'opts.fontKeyId pins the face when spec omits it');
  const missingOpts = auth._resolveBindingForRequest({ fontWeight: 400 }, { fontKeyId: 999, fontSpecMustMatch: false });
  assert.equal(missingOpts.binding, undefined);
  assert.equal(missingOpts.error && missingOpts.error.reasonCode, REJECT_REASONS.FONT_NOT_BOUND, 'unknown opts.fontKeyId rejects');
});

test('relative weights and weight-only requests resolve against the active family', () => {
  const { auth } = boundAuthority(MAIN_SPECS); // active face is the 400 normal face
  assert.equal(selectedFontKeyId(auth, { fontFamily: 'Test Sans', fontWeight: 'bolder' }), 107, 'bolder from 400 -> 700 face');
  assert.equal(selectedFontKeyId(auth, { fontFamily: 'Test Sans', fontWeight: 'lighter' }), 101, 'lighter from 400 -> 100 face');
  assert.equal(selectedFontKeyId(auth, { fontWeight: 700 }), 107, 'weight-only request uses the active family');
  assert.equal(selectedFontKeyId(auth, { fontWeight: 900, fontStyle: 'italic' }), 117, 'weight+style-only request uses the active family');
  assert.equal(selectedFontKeyId(auth, { fontFamily: 'Test Sans', fontWeight: 'heavy' }), 104, 'invalid weight keyword falls back to the 400 face deterministically');
});
