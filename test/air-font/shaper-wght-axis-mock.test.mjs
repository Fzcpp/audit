import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  AirFontShaper,
  FONT_SHAPER_ERROR,
  FONT_SHAPER_VARIATION_FUNCTION,
  FontShaperError,
  createFontShaper,
  validateFontShaperExports,
} from '../../src/air-font/font-shaper.mjs';

// M1022: variable-font wght axis coordinates in the JS shaper bridge.
// Pure Node, mock wasm exports only (no Chrome, no real wasm binary needed
// for the mock tests; one real-wasm regression test pins the pinned ABI).
//
// Audit finding (mission task 1): the pinned wasm
// (crates/audit-font-shaper/dist/audit_font_shaper.wasm, 14 fs_* exports)
// has NO variation export at all: fs_parse_face(face_index, sizePx) only.
// Its Rust FaceMetrics::parse never calls ttf-parser's set_variation, so
// every weight shapes at the font's default (.notdef-era) outlines. The
// ABI must not change (wasm pin). Closing that visual gap needs the tracked
// Rust follow-up (add fs_set_variation, store coords in FaceMetrics,
// rebuild+repin wasm), which is out of this JS-only scope; this bridge
// reports it honestly via wghtApplied=false on the pinned wasm. The bridge now:
//   - canonicalizes variations (explicit list wins; non-400 weight
//     synthesizes wght), validates tags/values fail-closed,
//   - includes the variation key in every metrics/advance/kern cache key
//     and in the shared loaded-state triple (weight 900 can never reuse
//     weight-400 results), and
//   - applies coordinates through the OPTIONAL fs_set_variation export
//     when a future wasm build provides it (absent => default outlines,
//     static-safe, wghtApplied=false).

function tagCode(tag) {
  return ((tag.charCodeAt(0) << 24) | (tag.charCodeAt(1) << 16)
    | (tag.charCodeAt(2) << 8) | tag.charCodeAt(3)) >>> 0;
}

// Minimal fake wasm exports. `state.currentWght` models the Rust side:
// advances scale with the last applied variation (advance = 12 * wght/400
// at size 20), so a bridge that forgets to apply (or collides caches)
// produces visibly wrong numbers.
function makeMockExports({ withVariationSetter = true, setterRejects = null } = {}) {
  const state = {
    parses: [],
    variationCalls: [],
    currentWght: 400,
    currentTag: null,
    advanceCalls: 0,
  };
  const buffer = new ArrayBuffer(64 * 1024);
  const exportsObj = {
    memory: { buffer },
    fs_input_capacity: () => 64 * 1024,
    fs_input_ensure_capacity: () => 256,
    fs_input_ptr: () => 256,
    fs_parse_face: (faceIndex, sizePx) => {
      state.parses.push({ faceIndex, sizePx });
      state.currentWght = 400;
      state.currentTag = null;
      return 0;
    },
    fs_units_per_em: () => 1000,
    fs_font_hash: () => 7,
    fs_ascender_px: () => 800,
    fs_descender_px: () => -200,
    fs_line_height_px: () => 1100,
    fs_advance_of: (cp) => {
      state.advanceCalls += 1;
      return 12 * (state.currentWght / 400);
    },
    fs_kern_of: () => -1 * (state.currentWght / 400),
    fs_output_ptr: () => 0,
    fs_fill_advances: (count) => {
      const ptr = 0;
      const dv = new DataView(buffer, ptr, count * 4);
      for (let i = 0; i < count; i += 1) dv.setFloat32(i * 4, 12 * (state.currentWght / 400), true);
      return count;
    },
    fs_check_shaping: () => 0,
  };
  if (withVariationSetter) {
    exportsObj[FONT_SHAPER_VARIATION_FUNCTION] = (tag, value) => {
      state.variationCalls.push({ tag: tag >>> 0, value });
      if (setterRejects && setterRejects.has(tag >>> 0)) return 2;
      if ((tag >>> 0) === tagCode('wght')) {
        state.currentWght = value;
        state.currentTag = 'wght';
      }
      return 0;
    };
  }
  return { exportsObj, state };
}

function faceRecOf(handle) {
  const sym = Object.getOwnPropertySymbols(handle).find((s) => String(s).includes('airFontFaceRecord'));
  assert.ok(sym, 'handle carries the face record symbol');
  return handle[sym];
}

test('M1022 audit: pinned wasm ABI unchanged; fs_set_variation is optional, not required', () => {
  const { exportsObj } = makeMockExports({ withVariationSetter: false });
  const check = validateFontShaperExports(exportsObj);
  assert.equal(check.ok, true, 'shaper without the optional export must still validate');
  assert.deepEqual(check.missing, []);
  assert.equal(FONT_SHAPER_VARIATION_FUNCTION, 'fs_set_variation');

  const wasmPath = new URL('../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url);
  const bytes = new Uint8Array(fs.readFileSync(wasmPath));
  const mod = new WebAssembly.Module(bytes);
  const names = WebAssembly.Module.exports(mod).map((e) => e.name);
  assert.ok(!names.includes('fs_set_variation'), 'pinned wasm must not export fs_set_variation (ABI unchanged; Rust follow-up tracked, out of JS scope)');
  assert.ok(names.includes('fs_parse_face'));
});

test('M1022: weight 900 synthesizes wght and applies it after parse (mock setter)', () => {
  const { exportsObj, state } = makeMockExports();
  const shaper = new AirFontShaper(exportsObj);
  const face = shaper.openFace(new Uint8Array(16), { family: 'Var', weight: 900, sizePx: 20 });

  assert.deepEqual(face.variations, [{ tag: 'wght', value: 900 }]);
  assert.equal(face.variationKey, 'wght=900');
  assert.equal(face.wghtApplied, true);
  assert.equal(state.variationCalls.length, 1);
  assert.equal(state.variationCalls[0].tag, tagCode('wght'));
  assert.equal(state.variationCalls[0].value, 900);
  assert.equal(state.currentWght, 900);

  // Advance reflects the applied coordinate: 12 * 900/400 = 27.
  assert.equal(shaper.getAdvance(face, 65), 27);
});

test('M1022: explicit variations win over weight synthesis; default weight emits nothing', () => {
  const { exportsObj, state } = makeMockExports();
  const shaper = new AirFontShaper(exportsObj);

  const explicit = shaper.openFace(new Uint8Array(16), {
    family: 'Var2', weight: 900, sizePx: 20,
    variations: [{ tag: 'wght', value: 250 }],
  });
  assert.deepEqual(explicit.variations, [{ tag: 'wght', value: 250 }]);
  assert.equal(state.currentWght, 250);

  const plain = shaper.openFace(new Uint8Array(16), { family: 'Static', sizePx: 20 });
  assert.deepEqual(plain.variations, []);
  assert.equal(plain.variationKey, '');
  assert.equal(plain.wghtApplied, false);
  // No setter call for the static face (only the explicit one's single call).
  assert.equal(state.variationCalls.length, 1);
});

test('M1022: different weights on the SAME bytes never collide in advance/kern/metrics caches', () => {
  const { exportsObj, state } = makeMockExports();
  const shaper = new AirFontShaper(exportsObj);
  const bytes = new Uint8Array(16);
  const light = shaper.openFace(bytes, { family: 'VarFam', weight: 400, sizePx: 20 });
  const heavy = shaper.openFace(bytes, { family: 'VarFam', weight: 900, sizePx: 20 });

  assert.equal(shaper.getAdvance(light, 65), 12);
  assert.equal(shaper.getAdvance(heavy, 65), 27);
  // Same descriptor family, requested weight picks the right face.
  assert.equal(shaper.getAdvance({ family: 'VarFam', weight: 900, sizePx: 20 }, 65), 27);
  assert.equal(shaper.getAdvance({ family: 'VarFam', weight: 400, sizePx: 20 }, 65), 12);

  const recLight = faceRecOf(light);
  const recHeavy = faceRecOf(heavy);
  assert.ok(recHeavy.advanceCache.has('20|65|wght=900'), `heavy cache keys: ${[...recHeavy.advanceCache.keys()]}`);
  assert.ok(!recHeavy.advanceCache.has('20|65'));
  assert.ok(recLight.advanceCache.has('20|65'));

  const mHeavy = shaper.getMetrics(heavy);
  assert.equal(mHeavy.variationKey, 'wght=900');
  assert.deepEqual(mHeavy.variations, [{ tag: 'wght', value: 900 }]);
  assert.ok(recHeavy.metricsBySize.has('20+wght=900'));
  assert.equal(shaper.getKern(heavy, 65, 86), -2.25);
  assert.equal(shaper.getKern(light, 65, 86), -1);

  // Interleaving back to light re-parses and re-applies defaults correctly.
  assert.equal(shaper.getAdvance(light, 65), 12);
  assert.equal(state.currentWght, 400);
});

test('M1022: per-call descriptor variations re-shape the same face at another wght', () => {
  const { exportsObj, state } = makeMockExports();
  const shaper = new AirFontShaper(exportsObj);
  const face = shaper.openFace(new Uint8Array(16), { family: 'VarFam', weight: 400, sizePx: 20 });
  assert.equal(shaper.getAdvance(face, 65), 12);

  const bold = shaper.getAdvance({ family: 'VarFam', sizePx: 20, variations: [{ tag: 'wght', value: 900 }] }, 65);
  assert.equal(bold, 27);
  assert.equal(state.currentWght, 900);
  // Original face still resolves at its own (default) instance afterwards.
  assert.equal(shaper.getAdvance(face, 65), 12);
  assert.equal(state.currentWght, 400);
});

test('M1022: batch getAdvances fills from the wght-applied face and keys its cache', () => {
  const { exportsObj } = makeMockExports();
  const shaper = new AirFontShaper(exportsObj);
  const heavy = shaper.openFace(new Uint8Array(16), { family: 'VarFam', weight: 900, sizePx: 20 });
  const arr = shaper.getAdvances(heavy, [65, 86]);
  assert.equal(arr[0], 27);
  assert.equal(arr[1], 27);
  const rec = faceRecOf(heavy);
  assert.ok(rec.advanceCache.has('20|65|wght=900'));
  assert.ok(rec.advanceCache.has('20|86|wght=900'));
});

test('M1022: without fs_set_variation (pinned wasm) shaping stays default-safe and flagged', () => {
  const { exportsObj, state } = makeMockExports({ withVariationSetter: false });
  const shaper = new AirFontShaper(exportsObj);
  const heavy = shaper.openFace(new Uint8Array(16), { family: 'VarFam', weight: 900, sizePx: 20 });
  assert.equal(heavy.wghtApplied, false);
  assert.deepEqual(heavy.variations, [{ tag: 'wght', value: 900 }]);
  // Default outlines: advance stays at the 400 value, no throw.
  assert.equal(shaper.getAdvance(heavy, 65), 12);
  assert.equal(state.variationCalls.length, 0);
  // Even without a setter, wght=900 and wght=400 keep separate cache entries.
  const rec = faceRecOf(heavy);
  assert.ok(rec.advanceCache.has('20|65|wght=900'));
});

test('M1022: setter rejection leaves wghtApplied=false (never claims applied)', () => {
  const { exportsObj } = makeMockExports({ setterRejects: new Set([tagCode('wght')]) });
  const shaper = new AirFontShaper(exportsObj);
  const heavy = shaper.openFace(new Uint8Array(16), { family: 'VarFam', weight: 900, sizePx: 20 });
  assert.equal(heavy.wghtApplied, false);
  assert.equal(shaper.getAdvance(heavy, 65), 12);
});

test('M1022: invalid variation tags/values fail closed with INVALID_VARIATION', () => {
  const { exportsObj } = makeMockExports();
  const shaper = new AirFontShaper(exportsObj);
  const bytes = new Uint8Array(16);
  const bad = [
    [{ tag: 'wg', value: 900 }],
    [{ tag: 'wghtt', value: 900 }],
    [{ tag: 'wg\nh', value: 900 }],
    [{ tag: 'wght', value: NaN }],
    [{ tag: 'wght', value: Infinity }],
    [{ value: 900 }],
    'wght',
    [{ tag: 1234, value: 900 }],
  ];
  for (const variations of bad) {
    assert.throws(
      () => shaper.openFace(bytes, { family: 'Bad', variations }),
      (err) => err instanceof FontShaperError && err.code === FONT_SHAPER_ERROR.INVALID_VARIATION,
      `variations ${JSON.stringify(variations)} must throw INVALID_VARIATION`,
    );
  }
  // Bad per-call descriptor variations also fail closed (no silent default).
  shaper.openFace(bytes, { family: 'Good', sizePx: 20 });
  assert.throws(
    () => shaper.getAdvance({ family: 'Good', sizePx: 20, variations: [{ tag: 'x', value: 1 }] }, 65),
    (err) => err.code === FONT_SHAPER_ERROR.INVALID_VARIATION,
  );
});

test('M1022: variation forms (array pairs, map object, Map) canonicalize sorted with last-wins', () => {
  const { exportsObj } = makeMockExports();
  const shaper = new AirFontShaper(exportsObj);
  const a = shaper.openFace(new Uint8Array(16), { family: 'A', variations: [['wght', 700], ['wdth', 80]] });
  assert.deepEqual(a.variations, [{ tag: 'wdth', value: 80 }, { tag: 'wght', value: 700 }]);
  assert.equal(a.variationKey, 'wdth=80,wght=700');

  const b = shaper.openFace(new Uint8Array(16), { family: 'B', variations: { wght: 900 } });
  assert.deepEqual(b.variations, [{ tag: 'wght', value: 900 }]);

  const c = shaper.openFace(new Uint8Array(16), { family: 'C', variations: new Map([['wght', 100], ['wght', 950]]) });
  assert.deepEqual(c.variations, [{ tag: 'wght', value: 950 }]);
});

test('M1022: metricsBySize bound still evicts by variation-aware LRU order', () => {
  const { exportsObj } = makeMockExports();
  const shaper = new AirFontShaper(exportsObj, { metricsCacheLimit: 2 });
  const face = shaper.openFace(new Uint8Array(16), { family: 'M', sizePx: 16 });
  const rec = faceRecOf(face);
  shaper.getMetrics({ family: 'M', sizePx: 16 });
  shaper.getMetrics({ family: 'M', sizePx: 20 });
  shaper.getMetrics({ family: 'M', sizePx: 24, variations: [{ tag: 'wght', value: 900 }] });
  assert.equal(rec.metricsBySize.size, 2);
  assert.equal(rec.metricsBySize.has(16), false);
  assert.equal(rec.metricsBySize.has(20), true);
  assert.equal(rec.metricsBySize.has('24+wght=900'), true);
});

test('M1022: toMetricsProvider carries default variations and per-face variations', () => {
  const { exportsObj, state } = makeMockExports();
  const shaper = new AirFontShaper(exportsObj);
  shaper.openFace(new Uint8Array(16), { family: 'VarFam', weight: 400, sizePx: 20 });
  const provider = shaper.toMetricsProvider({ family: 'VarFam', sizePx: 20 });
  assert.equal(provider.getAdvance({ family: 'VarFam', sizePx: 20 }, 65), 12);
  assert.equal(provider.getAdvance({ family: 'VarFam', sizePx: 20, variations: [{ tag: 'wght', value: 900 }] }, 65), 27);
  assert.equal(state.currentWght, 900);

  const boldProvider = shaper.toMetricsProvider({
    family: 'VarFam', sizePx: 20, variations: [{ tag: 'wght', value: 900 }],
  });
  assert.equal(boldProvider.getAdvance({ family: 'VarFam', sizePx: 20 }, 65), 27);
  assert.equal(boldProvider.getMetrics({ family: 'VarFam', sizePx: 20 }).variationKey, 'wght=900');
});

test('M1022: real pinned wasm with fixture TTF keeps historical advances at weight 900 (default outlines)', () => {
  const wasmPath = new URL('../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url);
  const bytes = new Uint8Array(fs.readFileSync(wasmPath));
  const shaper = createFontShaper({ wasmBytes: bytes });
  // Minimal static TTF (same builder shape as font-shaper.test.mjs).
  const pushU16 = (a, v) => a.push((v >>> 8) & 0xff, v & 0xff);
  const pushI16 = (a, v) => pushU16(a, v < 0 ? v + 0x10000 : v);
  const pushU32 = (a, v) => a.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const bytesOf = (fn) => { const o = []; fn(o); return Uint8Array.from(o); };
  const cmap = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 2); pushU16(b, 3); pushU16(b, 1); pushU32(b, 20);
    pushU16(b, 0); pushU16(b, 3); pushU32(b, 20);
    pushU16(b, 4); pushU16(b, 48); pushU16(b, 0); pushU16(b, 8); pushU16(b, 2);
    pushU16(b, 2); pushU16(b, 0);
    for (const e of [65, 86, 0x4e00, 0xffff]) pushU16(b, e);
    pushU16(b, 0);
    for (const s of [65, 86, 0x4e00, 0xffff]) pushU16(b, s);
    for (const d of [-64, -84, -19965, 1]) pushI16(b, d);
    for (let i = 0; i < 4; i += 1) pushU16(b, 0);
  });
  const head = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU32(b, 0x00010000); pushU32(b, 0); pushU32(b, 0x5f0f3cf5);
    pushU16(b, 0x0003); pushU16(b, 1000);
    pushU32(b, 0); pushU32(b, 0); pushU32(b, 0); pushU32(b, 0);
    pushI16(b, 0); pushI16(b, -200); pushI16(b, 1000); pushI16(b, 800);
    pushU16(b, 0); pushU16(b, 8); pushI16(b, 2); pushI16(b, 0); pushI16(b, 0);
  });
  const hhea = bytesOf((b) => {
    pushU32(b, 0x00010000); pushI16(b, 800); pushI16(b, -200); pushI16(b, 0);
    pushU16(b, 1000); pushI16(b, 0); pushI16(b, 0); pushI16(b, 1000);
    pushI16(b, 1); pushI16(b, 0); pushI16(b, 0);
    for (let i = 0; i < 4; i += 1) pushI16(b, 0);
    pushI16(b, 0); pushU16(b, 4);
  });
  const maxp = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU16(b, 4);
    for (let i = 0; i < 13; i += 1) pushU16(b, 0);
  });
  const hmtx = bytesOf((b) => { for (const adv of [500, 600, 620, 1000]) { pushU16(b, adv); pushI16(b, 0); } });
  const loca = bytesOf((b) => { for (let i = 0; i <= 4; i += 1) pushU16(b, 0); });
  const tables = [
    ['cmap', cmap], ['glyf', new Uint8Array(0)], ['head', head], ['hhea', hhea],
    ['hmtx', hmtx], ['loca', loca], ['maxp', maxp],
  ].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const numTables = tables.length;
  let total = 12 + numTables * 16;
  const offsets = [];
  for (const [, d] of tables) { offsets.push(total); total += (d.byteLength + 3) & ~3; }
  const ttf = new Uint8Array(total);
  const dv = new DataView(ttf.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(4, numTables, false);
  dv.setUint16(6, 64, false);
  tables.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k += 1) ttf[rec + k] = tag.charCodeAt(k);
    dv.setUint32(rec + 8, offsets[i], false);
    dv.setUint32(rec + 12, data.byteLength, false);
    ttf.set(data, offsets[i]);
  });

  const light = shaper.openFace(ttf, { family: 'RealVar', weight: 400, fontSizePx: 20 });
  const heavy = shaper.openFace(ttf, { family: 'RealVar', weight: 900, fontSizePx: 20 });
  assert.equal(heavy.wghtApplied, false, 'pinned wasm has no variation setter (default instance until Rust follow-up rebuilds+repins wasm)');
  assert.deepEqual(heavy.variations, [{ tag: 'wght', value: 900 }]);
  // Static font: both weights meter identically (default outlines), as before M1022.
  assert.ok(Math.abs(shaper.getAdvance(light, 65) - 12) < 1e-4);
  assert.ok(Math.abs(shaper.getAdvance(heavy, 65) - 12) < 1e-4);
  assert.equal(shaper.getMetrics(heavy).variationKey, 'wght=900');
});
