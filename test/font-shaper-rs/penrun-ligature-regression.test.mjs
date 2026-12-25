import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadFontShaper } from '../../src/font-shaper-rs/index.mjs';
import { createFontShaperAdvanceProvider, createFontShaperGlyphProvider } from '../../src/font-shaper-rs/l1-bridge.mjs';
import { createAdvanceCache } from '../../src/text-l1/advance-cache.mjs';
import { measureSlotText, penRun } from '../../src/text-l1/pen-run.mjs';
import { packTextRun } from '../../src/text-pack/pack-text-slots.mjs';
import { buildCustomTtf } from './ttf-builder.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(TEST_DIR, '../../crates/audit-font-shaper/dist/audit_font_shaper.wasm');
const WASM_BYTES = fs.readFileSync(WASM_PATH);

function ligaFont() {
  return buildCustomTtf({
    unitsPerEm: 1000,
    glyph0Advance: 500,
    charAdvances: { A: 600, V: 620, '\u0301': 450 },
    kernUnits: { '65,769': -100, '65,86': -50 },
    gsubLigature: true,
  });
}

function plainFont() {
  return buildCustomTtf({
    unitsPerEm: 1000,
    glyph0Advance: 500,
    charAdvances: { A: 600, V: 620, '\u0301': 450 },
    kernUnits: { '65,769': -100, '65,86': -50 },
  });
}

// R2 P1 font: the ONLY GSUB ligature rule is f+f+i -> one glyph. There are no
// ff/fi pair rules, so checkShaping([f,f]) and ([f,i]) are ok while
// ([f,f,i]) is unsupported-ligature (41). An adjacent-pair probe can never
// see it; only a sliding-window (multi-cp suffix) probe can.
function ffiFont() {
  return buildCustomTtf({
    unitsPerEm: 1000,
    glyph0Advance: 500,
    charAdvances: { f: 440, i: 300 },
    kernUnits: {},
    gsubLigatureFFI: true,
  });
}

// P1 regression: the bare penRunSpec / advancesRef direct-concatenation paths must not
// silently meter a GSUB ligature sequence as ordinary dual-glyph widths (tier 1).
// penRun only calls the per-code-point resolveBaseAdvance(fk, cp), so the bridge ref
// must carry per-cp poisoning for code points that participate in an unsupported
// GSUB substitution (returned as undefined -> advance-missing -> tier 2).
test('P1 regression: bare penRunSpec direct-concat ligature AV falls to tier 2 (never tier 1 wrong width)', () => {
  const provider = createFontShaperAdvanceProvider({ wasmBytes: WASM_BYTES, fontBytes: ligaFont(), fontKey: 'liga', fontKeyId: 3, fontSizePx: 16 });
  try {
    const pen = penRun({ text: 'AV', ...provider.penRunSpec, fontKeyId: 3, whiteSpace: 'nowrap' });
    assert.equal(pen.tier, 2, `ligature AV via bare penRunSpec must refuse L1, got tier=${pen.tier} width=${pen.width}`);
    assert.equal(pen.fastPath, false);
    assert.equal(pen.reason, 'advance-missing');
    assert.equal(pen.needsLayout, false);
    // Control: reverse direction is not substituted by this font and stays tier 1.
    const ok = penRun({ text: 'VA', ...provider.penRunSpec, fontKeyId: 3, whiteSpace: 'nowrap' });
    assert.equal(ok.tier, 1);
    assert.equal(ok.fastPath, true);
  } finally {
    provider.dispose();
  }
});

test('P1 regression: bare advancesRef direct-concat ligature AV falls to tier 2 in penRun and measureSlotText', () => {
  const provider = createFontShaperAdvanceProvider({ wasmBytes: WASM_BYTES, fontBytes: ligaFont(), fontKey: 'liga', fontKeyId: 3, fontSizePx: 16 });
  try {
    const pen = penRun({ text: 'AV', fontKeyId: 3, advancesRef: provider.advancesRef, advanceResolverArg: 'fontKeyId_cp', whiteSpace: 'nowrap' });
    assert.equal(pen.tier, 2, `ligature AV via provider.advancesRef must refuse L1, got tier=${pen.tier} width=${pen.width}`);
    assert.equal(pen.fastPath, false);
    assert.equal(pen.reason, 'advance-missing');
    const slot = measureSlotText({ fontKeyId: 3, advancesRef: provider.advancesRef, advanceResolverArg: 'fontKeyId_cp', kerningResolver: provider.kerningResolver, whiteSpace: 'nowrap', intrinsicWidthIsolation: true }, 'AV');
    assert.equal(slot.tier, 2);
    assert.equal(slot.needsLayout, true);
    // Bare callable provider (perCharAdvanceResolver path) must also refuse.
    const bare = penRun({ text: 'AV', fontKeyId: 3, advancesRef: provider, advanceResolverArg: 'fontKeyId_cp', whiteSpace: 'nowrap' });
    assert.equal(bare.tier, 2);
    assert.equal(bare.reason, 'advance-missing');
    // Per-char controls: VA stays tier 1 through the same object ref.
    const okPen = penRun({ text: 'VA', fontKeyId: 3, advancesRef: provider.advancesRef, advanceResolverArg: 'fontKeyId_cp', whiteSpace: 'nowrap' });
    assert.equal(okPen.tier, 1);
  } finally {
    provider.dispose();
  }
});

test('P1 regression: FontShaper.toPenRunSpec poison survives spread (ligature refuses L1 in penRun)', async () => {
  const shaper = await loadFontShaper(WASM_BYTES);
  shaper.openFont(ligaFont(), { fontSizePx: 16 });
  // Direct poisoned spec: penRun must refuse tier 1 for AV.
  const spec = shaper.toPenRunSpec('AV');
  const pen = penRun(spec);
  assert.equal(pen.tier, 2, `FontShaper.toPenRunSpec AV must refuse L1, got tier=${pen.tier} width=${pen.width}`);
  assert.equal(pen.fastPath, false);
  assert.equal(pen.reason, 'advance-missing');
  // A spread copy (the pattern used by production callers) must poison too.
  const spread = penRun({ ...shaper.toPenRunSpec('AV') });
  assert.equal(spread.tier, 2);
  // Control via shaper itself: VA not substituted -> tier 1.
  const okPen = penRun(shaper.toPenRunSpec('VA'));
  assert.equal(okPen.tier, 1);
  assert.equal(okPen.fastPath, true);
});

test('P1 regression: FontShaper.advanceOf with prev refuses ligature pairs (undefined) but VA stays numeric', async () => {
  const shaper = await loadFontShaper(WASM_BYTES);
  shaper.openFont(ligaFont(), { fontSizePx: 16 });
  const resolver = shaper.toAdvanceResolver({ mode: 'cp_prev' });
  // advanceOf(fontKeyId, cp, prev): AV ligature pair must refuse, VA must meter.
  assert.equal(resolver.advanceOf(0, 86, 65), undefined, 'A followed by V is a GSUB ligature: advanceOf must refuse');
  const va = resolver.advanceOf(0, 65, 86);
  assert.equal(typeof va, 'number');
  assert.ok(Number.isFinite(va));
  // cp_prev advanceResolver (fk absent): the window now holds [V,A] from
  // the advanceOf calls above, so a no-prev step cannot prove its prefix
  // and fails closed; the prev-qualified AV step must refuse as well.
  assert.equal(resolver.advanceResolver(65), undefined);
  assert.equal(resolver.advanceResolver(86, 65), undefined);
});

test('P1 regression: combining mark advanceOf / perChar stays 0 through every advanceOf shape', async () => {
  const provider = createFontShaperAdvanceProvider({ wasmBytes: WASM_BYTES, fontBytes: plainFont(), fontKey: 'plain', fontKeyId: 3, fontSizePx: 16 });
  try {
    // advanceOf(fk, combiningCp, prev=A): base 0 + kern suppressed to 0.
    assert.equal(provider.advanceOf(3, 0x0301, 65), 0);
    // advanceOf(fk, A, prev=combining): kern suppressed to 0, base A advance.
    const aAfterComb = provider.advanceOf(3, 65, 0x0301);
    assert.ok(Math.abs(aAfterComb - 9.6) < 1e-4, `expected plain A advance 9.6, got ${aAfterComb}`);
    // perCharAdvanceResolver with prev = combining must equal plain base.
    const per = provider.perCharAdvanceResolver(3, 65, 0x0301);
    assert.ok(Math.abs(per - 9.6) < 1e-4);
  } finally {
    provider.dispose();
  }
});

test('P1 regression: ligature middle sequence XAV poisons via bare penRunSpec; non-hit controls stay tier 1', () => {
  const provider = createFontShaperAdvanceProvider({ wasmBytes: WASM_BYTES, fontBytes: ligaFont(), fontKey: 'liga', fontKeyId: 3, fontSizePx: 16 });
  try {
    const pen = penRun({ text: 'XAV', ...provider.penRunSpec, fontKeyId: 3, whiteSpace: 'nowrap' });
    assert.equal(pen.tier, 2, `XAV contains AV ligature mid-run, must refuse L1, got tier=${pen.tier} width=${pen.width}`);
    assert.equal(pen.reason, 'advance-missing');
    // Control: reversing both pairs (VAX) has no AV hit and stays tier 1.
    const ok = penRun({ text: 'VAX', ...provider.penRunSpec, fontKeyId: 3, whiteSpace: 'nowrap' });
    assert.equal(ok.tier, 1);
  } finally {
    provider.dispose();
  }
});

test('P1 regression: packTextRun via bridge glyph provider refuses ligature AV at tier 2 (production path)', () => {
  const provider = createFontShaperAdvanceProvider({ wasmBytes: WASM_BYTES, fontBytes: ligaFont(), fontKey: 'liga', fontKeyId: 3, fontSizePx: 16 });
  try {
    const gp = createFontShaperGlyphProvider(provider, { fontKeyId: 3, fontSizePx: 16 });
    const target = new Float32Array(64 * 32);
    const packed = packTextRun({ text: 'AV', fontKeyId: 3, fontSizePx: 16 }, gp, { targetF32: target });
    assert.equal(packed.tier, 2, `packTextRun ligature AV must refuse L1, got tier=${packed.tier} width=${packed.width} reason=${packed.reason}`);
    assert.equal(packed.needsLayout, true);
    // The packer surfaces the refused ligature member as glyph-uv-missing
    // (the V glyph cannot be synthesized); penRun underneath reported
    // advance-missing. Either way: tier 2, never the plain-width tier 1.
    assert.notEqual(packed.reason, 'ok');
    const ok = packTextRun({ text: 'VA', fontKeyId: 3, fontSizePx: 16 }, gp, { targetF32: new Float32Array(64 * 32) });
    assert.equal(ok.tier, 1);
    assert.equal(ok.reason, 'ok');
  } finally {
    provider.dispose();
  }
});

// R2 P1: a >=3-component ligature ('ffi' here, no ff/fi pair rules) must refuse
// L1 on every direct-concat path. The pair probe alone reports ok for both
// adjacent pairs, so only the sliding-window suffix probe catches it.
test('R2 P1: three-component ligature ffi (no pair rules) refuses L1 in penRun (tier 2)', () => {
  const provider = createFontShaperAdvanceProvider({ wasmBytes: WASM_BYTES, fontBytes: ffiFont(), fontKey: 'ffi', fontKeyId: 3, fontSizePx: 16 });
  try {
    // Ground truth at the Rust layer: triple matches, both pairs do not.
    assert.equal(provider.advancesRef.checkShaping(3, [102, 102, 105]).code, 41);
    assert.equal(provider.advancesRef.checkShaping(3, [102, 102]).code, 0);
    assert.equal(provider.advancesRef.checkShaping(3, [102, 105]).code, 0);
    const pen = penRun({ text: 'ffi', ...provider.penRunSpec, fontKeyId: 3, whiteSpace: 'nowrap' });
    assert.equal(pen.tier, 2, `ffi ligature via bare penRunSpec must refuse L1, got tier=${pen.tier} width=${pen.width}`);
    assert.equal(pen.fastPath, false);
    assert.equal(pen.reason, 'advance-missing');
    // Controls: the pairs alone are NOT substituted by this font and stay tier 1.
    const ff = penRun({ text: 'ff', ...provider.penRunSpec, fontKeyId: 3, whiteSpace: 'nowrap' });
    assert.equal(ff.tier, 1);
    const fi = penRun({ text: 'fi', ...provider.penRunSpec, fontKeyId: 3, whiteSpace: 'nowrap' });
    assert.equal(fi.tier, 1);
    // Mid-run triple (iffi) also refuses; a non-matching 4-cp control stays tier 1.
    const mid = penRun({ text: 'iffi', ...provider.penRunSpec, fontKeyId: 3, whiteSpace: 'nowrap' });
    assert.equal(mid.tier, 2);
    const ctrl = penRun({ text: 'fifi', ...provider.penRunSpec, fontKeyId: 3, whiteSpace: 'nowrap' });
    assert.equal(ctrl.tier, 1);
  } finally {
    provider.dispose();
  }
});

test('R2 P1: ffi refuses L1 in packTextRun via glyph provider, fi control stays tier 1 (incl. consecutive packs)', () => {
  const provider = createFontShaperAdvanceProvider({ wasmBytes: WASM_BYTES, fontBytes: ffiFont(), fontKey: 'ffi', fontKeyId: 3, fontSizePx: 16 });
  try {
    const gp = createFontShaperGlyphProvider(provider, { fontKeyId: 3, fontSizePx: 16 });
    const packed = packTextRun({ text: 'ffi', fontKeyId: 3, fontSizePx: 16 }, gp, { targetF32: new Float32Array(64 * 32) });
    assert.equal(packed.tier, 2, `packTextRun ffi ligature must refuse L1, got tier=${packed.tier} width=${packed.width} reason=${packed.reason}`);
    assert.equal(packed.needsLayout, true);
    assert.notEqual(packed.reason, 'ok');
    const ok = packTextRun({ text: 'fi', fontKeyId: 3, fontSizePx: 16 }, gp, { targetF32: new Float32Array(64 * 32) });
    assert.equal(ok.tier, 1, `packTextRun fi control must stay tier 1, got tier=${ok.tier} reason=${ok.reason}`);
    assert.equal(ok.reason, 'ok');
    // Consecutive packs on the same provider must not leak burst state:
    // fi again stays tier 1 and ffi again stays tier 2.
    const ok2 = packTextRun({ text: 'fi', fontKeyId: 3, fontSizePx: 16 }, gp, { targetF32: new Float32Array(64 * 32) });
    assert.equal(ok2.tier, 1);
    const packed2 = packTextRun({ text: 'ffi', fontKeyId: 3, fontSizePx: 16 }, gp, { targetF32: new Float32Array(64 * 32) });
    assert.equal(packed2.tier, 2);
  } finally {
    provider.dispose();
  }
});

test('R2 P1: long runs without GSUB matches keep metering honestly (no blanket refusal)', () => {
  // A font with NO GSUB table must never fail closed past the window.
  const plain = createFontShaperAdvanceProvider({
    wasmBytes: WASM_BYTES,
    fontBytes: buildCustomTtf({ unitsPerEm: 1000, glyph0Advance: 500, charAdvances: { f: 440, i: 300 } }),
    fontKey: 'plainfi', fontKeyId: 4, fontSizePx: 16,
  });
  try {
    const longPen = penRun({ text: 'f'.repeat(20) + 'i', ...plain.penRunSpec, fontKeyId: 4, whiteSpace: 'nowrap' });
    assert.equal(longPen.tier, 1, `no-GSUB long run must stay tier 1, got tier=${longPen.tier} reason=${longPen.reason}`);
    assert.equal(longPen.reason, 'ok');
  } finally {
    plain.dispose();
  }
  // An ffi font's long non-matching repetition: the triple fires inside the
  // window well before overflow, so tier 2 here comes from the suffix probe,
  // not from a blanket overflow refusal.
  const provider = createFontShaperAdvanceProvider({ wasmBytes: WASM_BYTES, fontBytes: ffiFont(), fontKey: 'ffi', fontKeyId: 3, fontSizePx: 16 });
  try {
    const pen = penRun({ text: 'f'.repeat(20) + 'i', ...provider.penRunSpec, fontKeyId: 3, whiteSpace: 'nowrap' });
    assert.equal(pen.tier, 2);
    assert.equal(pen.reason, 'advance-missing');
  } finally {
    provider.dispose();
  }
});

// R3 P1-1: includeKerning:false bare callable advancesRef. penRun calls the
// callable with prev=-1 for every cp; the per-char resolver must carry the
// same sliding-window burst poisoning as the object advancesRef, so a
// >=3-component ligature (ffi) refuses L1 instead of metering as ordinary
// triple widths. Kern-on bare callable stays tier 2 via the historical
// no-prev refusal; the kern-off fi control stays tier 1.
test('R3 P1-1: ffi refuses L1 via kern-off bare callable advancesRef; fi control tier 1', () => {
  const provider = createFontShaperAdvanceProvider({
    wasmBytes: WASM_BYTES, fontBytes: ffiFont(), fontKey: 'ffi-nokern', fontKeyId: 9, fontSizePx: 16, includeKerning: false,
  });
  try {
    const pen = penRun({ text: 'ffi', fontKeyId: 9, advancesRef: provider, advanceResolverArg: 'fontKeyId_cp', whiteSpace: 'nowrap' });
    assert.equal(pen.tier, 2, `ffi via kern-off bare callable must refuse L1, got tier=${pen.tier} width=${pen.width}`);
    assert.equal(pen.fastPath, false);
    assert.equal(pen.reason, 'advance-missing');
    assert.equal(pen.needsLayout, false);
    const fi = penRun({ text: 'fi', fontKeyId: 9, advancesRef: provider, advanceResolverArg: 'fontKeyId_cp', whiteSpace: 'nowrap' });
    assert.equal(fi.tier, 1, `fi control via kern-off bare callable must stay tier 1, got tier=${fi.tier} reason=${fi.reason}`);
    assert.equal(fi.fastPath, true);
    // Consecutive runs on the same provider must not leak burst state.
    const fi2 = penRun({ text: 'fi', fontKeyId: 9, advancesRef: provider, advanceResolverArg: 'fontKeyId_cp', whiteSpace: 'nowrap' });
    assert.equal(fi2.tier, 1);
    const ffi2 = penRun({ text: 'ffi', fontKeyId: 9, advancesRef: provider, advanceResolverArg: 'fontKeyId_cp', whiteSpace: 'nowrap' });
    assert.equal(ffi2.tier, 2);
    assert.equal(ffi2.reason, 'advance-missing');
  } finally {
    provider.dispose();
  }
  // Kern-on bare callable remains tier 2 (no-prev kern-loss refusal).
  const kernProvider = createFontShaperAdvanceProvider({
    wasmBytes: WASM_BYTES, fontBytes: ffiFont(), fontKey: 'ffi-kern', fontKeyId: 10, fontSizePx: 16,
  });
  try {
    const pen = penRun({ text: 'ffi', fontKeyId: 10, advancesRef: kernProvider, advanceResolverArg: 'fontKeyId_cp', whiteSpace: 'nowrap' });
    assert.equal(pen.tier, 2);
    assert.equal(pen.reason, 'advance-missing');
  } finally {
    kernProvider.dispose();
  }
});

// R3 P1-2: FontShaper.toAdvanceResolver(cp_prev) + AdvanceCache. The cache
// asks for base advances by cp with prev=-1 and deduplicates repeats, so
// the resolver's pair probe alone can never see a >=3-component rule. The
// resolver carries the noted window (suffix-completion probe + overflow
// fail-closed), and shaper.createAdvanceCache wraps its resolveBaseAdvance
// with the same probe so ffi refuses L1 through the cache.
test('R3 P1-2: ffi refuses L1 via toAdvanceResolver(cp_prev) AdvanceCache; fi control tier 1', async () => {
  const shaper = await loadFontShaper(WASM_BYTES);
  shaper.openFont(ffiFont(), { fontSizePx: 16 });
  // Ground truth at the Rust layer.
  assert.equal(shaper.checkShaping([102, 102, 105]).code, 41);
  assert.equal(shaper.checkShaping([102, 102]).code, 0);
  assert.equal(shaper.checkShaping([102, 105]).code, 0);
  const resolver = shaper.toAdvanceResolver({ mode: 'cp_prev' });
  // Bound to the bundle's generation source (the supported construction):
  // the cache re-resolves every cp, so the noted window sees the true run.
  // An unbound cache on a GSUB font fails closed instead (R4 P1-1).
  const cache = createAdvanceCache({ ...resolver, advanceResolverArg: 'cp_prev' });
  const pen = penRun({ text: 'ffi', fontKeyId: 0, advancesRef: cache, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
  assert.equal(pen.tier, 2, `ffi via AdvanceCache(cp_prev) must refuse L1, got tier=${pen.tier} width=${pen.width}`);
  assert.equal(pen.fastPath, false);
  assert.equal(pen.reason, 'advance-missing');
  const fi = penRun({ text: 'fi', fontKeyId: 0, advancesRef: cache, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
  assert.equal(fi.tier, 1, `fi control via AdvanceCache must stay tier 1, got tier=${fi.tier} reason=${fi.reason}`);
  // Built-in cache factory: same refusal through shaper.createAdvanceCache.
  const shaper2 = await loadFontShaper(WASM_BYTES);
  shaper2.openFont(ffiFont(), { fontSizePx: 16 });
  const own = shaper2.createAdvanceCache({});
  const pen2 = penRun({ text: 'ffi', fontKeyId: 0, advancesRef: own, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
  assert.equal(pen2.tier, 2, `ffi via shaper.createAdvanceCache must refuse L1, got tier=${pen2.tier} width=${pen2.width}`);
  assert.equal(pen2.reason, 'advance-missing');
  const fi2 = penRun({ text: 'fi', fontKeyId: 0, advancesRef: own, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
  assert.equal(fi2.tier, 1);
});

// R4 P1-1: the external cp_prev AdvanceCache path must be order-independent.
// AdvanceCache serves per-cp hits without calling the resolver, so the old
// fail-closed-on-history no-step rejected 'fi' outright on some orders and
// let 'ffi' meter as three plain advances on others. The resolver bundle now
// carries a read-counting generation source: a cache bound to it drops its
// stores every lookup and re-resolves every cp, so the window accumulates
// the true run and 'ffi' refuses while 'fi'/'ff' stay tier 1 — at every
// call order, including a fresh cache whose first run is 'fi'.
test('R4 P1-1: external cp_prev AdvanceCache is order-independent (fi->ffi, ff->fi->ffi, fresh fi)', async () => {
  async function externalCache(seq) {
    const shaper = await loadFontShaper(WASM_BYTES);
    shaper.openFont(ffiFont(), { fontSizePx: 16 });
    const resolver = shaper.toAdvanceResolver({ mode: 'cp_prev' });
    const cache = createAdvanceCache({ ...resolver, advanceResolverArg: 'cp_prev' });
    const out = {};
    for (const t of seq) {
      out[t] = penRun({ text: t, fontKeyId: 0, advancesRef: cache, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
    }
    return { shaper, cache, out };
  }
  {
    const { out } = await externalCache(['fi', 'ffi']);
    assert.equal(out.fi.tier, 1, `fresh fi must stay tier 1, got tier=${out.fi.tier} reason=${out.fi.reason}`);
    assert.equal(out.ffi.tier, 2, `ffi after fi must refuse L1, got tier=${out.ffi.tier} width=${out.ffi.width}`);
    assert.equal(out.ffi.reason, 'advance-missing');
  }
  {
    const { out } = await externalCache(['ff', 'fi', 'ffi']);
    assert.equal(out.ff.tier, 1);
    assert.equal(out.fi.tier, 1, `fi must stay tier 1 in ff->fi->ffi order, got tier=${out.fi.tier}`);
    assert.equal(out.ffi.tier, 2, `ffi in ff->fi->ffi order must refuse L1, got tier=${out.ffi.tier} width=${out.ffi.width}`);
    assert.equal(out.ffi.reason, 'advance-missing');
  }
  {
    const { out } = await externalCache(['ffi', 'fi']);
    assert.equal(out.ffi.tier, 2);
    assert.equal(out.fi.tier, 1);
  }
  {
    const { out } = await externalCache(['fi']);
    assert.equal(out.fi.tier, 1, `fresh-cache fi must stay tier 1, got tier=${out.fi.tier} reason=${out.fi.reason}`);
  }
  // Wrapped-cache entry: wrapAdvanceCache probes every cp even on hits,
  // and fillAdvances refuses the whole run with `out` untouched.
  {
    const shaper = await loadFontShaper(WASM_BYTES);
    shaper.openFont(ffiFont(), { fontSizePx: 16 });
    const resolver = shaper.toAdvanceResolver({ mode: 'cp_prev' });
    const bare = createAdvanceCache({
      advanceResolver: resolver.advanceResolver,
      advanceResolverArg: 'cp_prev',
      kerningResolver: resolver.kerningResolver,
    });
    const cache = shaper.wrapAdvanceCache(bare);
    const fi = penRun({ text: 'fi', fontKeyId: 0, advancesRef: cache, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
    assert.equal(fi.tier, 1, `wrapped cache fi must stay tier 1, got tier=${fi.tier}`);
    const ffi = penRun({ text: 'ffi', fontKeyId: 0, advancesRef: cache, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
    assert.equal(ffi.tier, 2, `wrapped cache ffi must refuse L1, got tier=${ffi.tier} width=${ffi.width}`);
    const outBuf = new Float32Array(3).fill(9);
    assert.equal(cache.fillAdvances(0, 'ffi', outBuf), -1, 'wrapped fillAdvances must refuse ffi');
    assert.deepEqual([...outBuf], [9, 9, 9], 'refused fillAdvances leaves out untouched');
    const okBuf = new Float32Array(2);
    assert.equal(cache.fillAdvances(0, 'fi', okBuf), 2, 'wrapped fillAdvances meters fi');
    assert.ok(okBuf[0] > 0 && okBuf[1] > 0);
  }
});

// R4 P1-2: bridge provider.createAdvanceCache must carry the same run-level
// guard. A fresh cache metered 'ffi' as three plain advances (tier 1) and
// fillAdvances returned the plain width sum; now the wrapped cache probes
// every cp (hits included), refuses suffix-completing rules at any order,
// and fillAdvances returns -1 with `out` untouched.
test('R4 P1-2: provider.createAdvanceCache refuses ffi at every order; fi stays tier 1', () => {
  function bridgeCache(seq) {
    const provider = createFontShaperAdvanceProvider({ wasmBytes: WASM_BYTES, fontBytes: ffiFont(), fontKey: 'ffi-bridge', fontKeyId: 3, fontSizePx: 16 });
    try {
      const cache = provider.createAdvanceCache({});
      const out = {};
      for (const t of seq) {
        out[t] = penRun({ text: t, fontKeyId: 3, advancesRef: cache, whiteSpace: 'nowrap' });
      }
      const buf = new Float32Array(3).fill(9);
      const fillResult = cache.fillAdvances(3, 'ffi', buf);
      return { out, fillResult, buf: [...buf] };
    } finally {
      provider.dispose();
    }
  }
  {
    const { out, fillResult, buf } = bridgeCache(['ffi', 'fi']);
    assert.equal(out.ffi.tier, 2, `fresh bridge ffi must refuse L1, got tier=${out.ffi.tier} width=${out.ffi.width}`);
    assert.equal(out.ffi.reason, 'advance-missing');
    assert.equal(out.fi.tier, 1);
    assert.equal(fillResult, -1, 'bridge fillAdvances must refuse ffi');
    assert.deepEqual(buf, [9, 9, 9], 'refused bridge fillAdvances leaves out untouched');
  }
  {
    const { out, fillResult } = bridgeCache(['fi', 'ffi']);
    assert.equal(out.fi.tier, 1, `bridge fi must stay tier 1, got tier=${out.fi.tier}`);
    assert.equal(out.ffi.tier, 2, `bridge ffi after fi must refuse L1, got tier=${out.ffi.tier} width=${out.ffi.width}`);
    assert.equal(fillResult, -1);
  }
  {
    const { out } = bridgeCache(['ff', 'fi', 'ffi']);
    assert.equal(out.ff.tier, 1);
    assert.equal(out.fi.tier, 1);
    assert.equal(out.ffi.tier, 2);
  }
});

// R5 P1-1: the unbound hand-built cache (no generation spread, no wrap —
// the exact construction in font-shaper.test.mjs) must not meter 'ffi'
// as three plain advances at any call order. The resolver's unbound
// no-prev steps fail closed AND leave no window residue, so a noted
// tail from one run joined by cache hits in the next can never
// resurrect the refused triple. Bound construction stays tier 1 for
// 'fi' (controls), unbound 'ffi'/'fi' both land at tier 2.
test('R5 P1-1: unbound external AdvanceCache fails closed (fi->ffi, ffi again, fresh ffi)', async () => {
  async function unboundCache() {
    const shaper = await loadFontShaper(WASM_BYTES);
    shaper.openFont(ffiFont(), { fontSizePx: 16 });
    const resolver = shaper.toAdvanceResolver({ mode: 'cp_prev' });
    const cache = createAdvanceCache({
      advanceResolver: resolver.advanceResolver,
      advanceResolverArg: 'cp_prev',
      kerningResolver: resolver.kerningResolver,
    });
    return { shaper, cache };
  }
  {
    const { cache } = await unboundCache();
    const fi = penRun({ text: 'fi', fontKeyId: 0, advancesRef: cache, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
    assert.equal(fi.tier, 2, `unbound fi must fail closed, got tier=${fi.tier} w=${fi.width}`);
    const ffi = penRun({ text: 'ffi', fontKeyId: 0, advancesRef: cache, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
    assert.equal(ffi.tier, 2, `unbound ffi after fi must refuse L1 (never plain-sum tier 1), got tier=${ffi.tier} w=${ffi.width}`);
    assert.equal(ffi.reason, 'advance-missing');
    const ffi2 = penRun({ text: 'ffi', fontKeyId: 0, advancesRef: cache, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
    assert.equal(ffi2.tier, 2);
    assert.equal(ffi2.reason, 'advance-missing');
  }
  {
    const { cache } = await unboundCache();
    const ffi = penRun({ text: 'ffi', fontKeyId: 0, advancesRef: cache, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
    assert.equal(ffi.tier, 2);
  }
  // Control: bound construction meters fi at tier 1 (same shaper/resolver).
  {
    const shaper = await loadFontShaper(WASM_BYTES);
    shaper.openFont(ffiFont(), { fontSizePx: 16 });
    const resolver = shaper.toAdvanceResolver({ mode: 'cp_prev' });
    const cache = createAdvanceCache({ ...resolver, advanceResolverArg: 'cp_prev' });
    const fi = penRun({ text: 'fi', fontKeyId: 0, advancesRef: cache, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
    assert.equal(fi.tier, 1, `bound fi control must stay tier 1, got tier=${fi.tier} reason=${fi.reason}`);
    const ffi = penRun({ text: 'ffi', fontKeyId: 0, advancesRef: cache, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
    assert.equal(ffi.tier, 2);
  }
});

// R5 P1-2: bound/wrapped cache public metering entries (fillAdvances,
// advanceOf prev chains) must carry the run-level probe, not just
// resolveBaseAdvance. A bound cache previously returned the plain
// three-width sum from fillAdvances and numeric steps from the
// pair-start advanceOf chain; a wrapped cache returned a numeric
// second step from the pair-start chain.
test('R5 P1-2: bound cache fillAdvances refuses ffi; advanceOf triple/pair-start chains refuse', async () => {
  const shaper = await loadFontShaper(WASM_BYTES);
  shaper.openFont(ffiFont(), { fontSizePx: 16 });
  const resolver = shaper.toAdvanceResolver({ mode: 'cp_prev' });
  const cache = createAdvanceCache({ ...resolver, advanceResolverArg: 'cp_prev' });
  // fillAdvances must refuse the whole run; out holds only the steps
  // written before the refusal (advance-cache semantics).
  const buf = new Float32Array(3).fill(9);
  assert.equal(cache.fillAdvances(0, 'ffi', buf), -1, 'bound fillAdvances must refuse ffi');
  assert.equal(buf[2], 9, 'refused fillAdvances leaves the completing step unwritten');
  const okBuf = new Float32Array(2);
  assert.equal(cache.fillAdvances(0, 'fi', okBuf), 2, 'bound fillAdvances meters fi');
  // Third step of the no-prev/pair/triple chain refuses at any order.
  assert.equal(typeof cache.advanceOf(0, 102), 'number');
  assert.equal(typeof cache.advanceOf(0, 102, 102), 'number');
  assert.equal(cache.advanceOf(0, 105, 102), undefined, 'bound advanceOf triple step must refuse');
  // Pair-start chain: (f,f) then (i,f) — the evidenced triple completes.
  assert.equal(typeof cache.advanceOf(0, 102, 102), 'number');
  assert.equal(cache.advanceOf(0, 105, 102), undefined, 'bound advanceOf pair-start step must refuse');
  // penRun mainline stays correct after the chain probes.
  const fi = penRun({ text: 'fi', fontKeyId: 0, advancesRef: cache, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
  assert.equal(fi.tier, 1);
  const ffi = penRun({ text: 'ffi', fontKeyId: 0, advancesRef: cache, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
  assert.equal(ffi.tier, 2);
});

test('R5 P1-2: wrapped cache advanceOf pair-start chain refuses at the completing step', async () => {
  const shaper = await loadFontShaper(WASM_BYTES);
  shaper.openFont(ffiFont(), { fontSizePx: 16 });
  const resolver = shaper.toAdvanceResolver({ mode: 'cp_prev' });
  const bare = createAdvanceCache({
    advanceResolver: resolver.advanceResolver,
    advanceResolverArg: 'cp_prev',
    kerningResolver: resolver.kerningResolver,
  });
  const cache = shaper.wrapAdvanceCache(bare);
  assert.equal(typeof cache.advanceOf(0, 102, 102), 'number');
  assert.equal(cache.advanceOf(0, 105, 102), undefined, 'wrapped advanceOf pair-start step must refuse');
  // no-prev/pair/triple chain also refuses at the third step.
  assert.equal(typeof cache.advanceOf(0, 102), 'number');
  assert.equal(typeof cache.advanceOf(0, 102, 102), 'number');
  assert.equal(cache.advanceOf(0, 105, 102), undefined);
  const fi = penRun({ text: 'fi', fontKeyId: 0, advancesRef: cache, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
  assert.equal(fi.tier, 1);
  const ffi = penRun({ text: 'ffi', fontKeyId: 0, advancesRef: cache, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
  assert.equal(ffi.tier, 2);
});

// M225: toAdvanceResolver()'s bundled generation source counts every epoch
// read (M124 R4: a bound AdvanceCache drops its stores on each lookup and
// re-resolves every cp so the noted window sees the true run). penRun's
// before/after generation snapshots must compare the source's stable
// logical generation, not two consecutive reads of that counter, or every
// bound cache degrades to font-generation-mismatch and masks advance-missing.
test('M225: bound toAdvanceResolver().generation keeps fi tier 1 and ffi reason advance-missing', async () => {
  const shaper = await loadFontShaper(WASM_BYTES);
  shaper.openFont(ffiFont(), { fontSizePx: 16 });
  const resolver = shaper.toAdvanceResolver({ mode: 'cp_prev' });
  const firstEpoch = resolver.generation.epoch;
  const secondEpoch = resolver.generation.epoch;
  assert.ok(secondEpoch > firstEpoch, 'default generation source stays read-counting (M124 R4)');
  const cache = createAdvanceCache({ ...resolver, advanceResolverArg: 'cp_prev' });

  const fi = penRun({ text: 'fi', fontKeyId: 0, advancesRef: cache, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
  assert.equal(fi.tier, 1, `bound fi must stay tier 1, got tier=${fi.tier} reason=${fi.reason}`);
  assert.equal(fi.fastPath, true);
  assert.equal(fi.reason, 'ok');

  const dropsBefore = cache.generationDrops;
  const ffi = penRun({ text: 'ffi', fontKeyId: 0, advancesRef: cache, advanceResolverArg: 'cp_prev', whiteSpace: 'nowrap' });
  assert.equal(ffi.tier, 2, `bound ffi must refuse L1, got tier=${ffi.tier} width=${ffi.width}`);
  assert.equal(ffi.fastPath, false);
  assert.equal(ffi.reason, 'advance-missing', `bound ffi must surface advance-missing, got ${ffi.reason}`);
  assert.ok(cache.generationDrops > dropsBefore, 'bound cache still drops its stores per lookup (M124 R4)');
  cache.resolveBaseAdvance(0, 102);
  cache.resolveBaseAdvance(0, 102);
  assert.equal(cache.stats.charHits, 0, 'read-counting bound cache never serves char hits');
});
