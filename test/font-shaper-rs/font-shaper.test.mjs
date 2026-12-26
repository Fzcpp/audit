import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FontShaper,
  FontShaperError,
  loadFontShaper,
} from '../../src/font-shaper-rs/index.mjs';
import { createAdvanceCache } from '../../src/text-l1/advance-cache.mjs';
import { penRun } from '../../src/text-l1/pen-run.mjs';
import { encodeTextBundle, normalizeTextBundle } from '../../src/lk2/frame.mjs';
import { buildMinimalTtf } from './fixture.mjs';
import { buildCustomTtf, buildTtc } from './ttf-builder.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(__dirname, '../../crates/audit-font-shaper/dist/audit_font_shaper.wasm');
const WASM_BYTES = fs.readFileSync(WASM_PATH);

function closeTo(actual, expected, epsOrMessage = 1e-4, message = '') {
  const eps = typeof epsOrMessage === 'number' ? epsOrMessage : 1e-4;
  const label = typeof epsOrMessage === 'string' ? epsOrMessage : message;
  assert.ok(Math.abs(actual - expected) < eps, `${label || 'closeTo'}: expected ${actual} to be close to ${expected} (eps ${eps})`);
}

async function openFixtureShaper(options) {
  const shaper = await loadFontShaper(WASM_BYTES);
  const meta = shaper.openFont(buildMinimalTtf(), options);
  return { shaper, meta };
}

test('wasm binary is committed, self-contained and instantiates via Uint8Array, ArrayBuffer and Instance', async () => {
  assert.ok(WASM_BYTES.byteLength > 1000);
  const s1 = await loadFontShaper(WASM_BYTES);
  const s2 = await loadFontShaper(WASM_BYTES.buffer.slice(WASM_BYTES.byteOffset, WASM_BYTES.byteOffset + WASM_BYTES.byteLength));
  const { instance } = await WebAssembly.instantiate(WASM_BYTES, {});
  const s3 = await loadFontShaper(instance);
  const s4 = await loadFontShaper(instance.exports);
  for (const s of [s1, s2, s3, s4]) {
    assert.ok(s instanceof FontShaper);
    s.openFont(buildMinimalTtf(), { fontSizePx: 16 });
    closeTo(s.getAdvance(65), 9.6);
  }
  // Instances are isolated: re-opening in one does not clobber the other.
  s1.openFont(buildMinimalTtf({ unitsPerEm: 2000 }), { fontSizePx: 16 });
  closeTo(s1.getAdvance(65), 4.8);
  closeTo(s2.getAdvance(65), 9.6);
});

test('openFont metrics, getAdvance, getAdvances and getKerning match mathematical expectations', async () => {
  const { shaper, meta } = await openFixtureShaper({ fontSizePx: 16 });
  assert.equal(meta.unitsPerEm, 1000);
  assert.equal(meta.fontSizePx, 16);
  assert.equal(typeof meta.fontHash, 'number');
  assert.ok(Number.isInteger(meta.fontHash) && meta.fontHash >= 0 && meta.fontHash <= 0xffffffff);
  closeTo(meta.ascenderPx, 12.8);
  closeTo(meta.descenderPx, -3.2);
  closeTo(meta.lineHeightPx, 16.0);

  closeTo(shaper.getAdvance(65), 9.6);
  closeTo(shaper.getAdvance('A'), 9.6);
  closeTo(shaper.getAdvance(86), 9.92);
  closeTo(shaper.getAdvance(0x4e00), 16.0);
  closeTo(shaper.getAdvance(0x1f600), 8.0);

  closeTo(shaper.getKerning(65, 86), -0.8);
  closeTo(shaper.getKerning(86, 65), -0.48);
  assert.equal(shaper.getKerning(65, 65), 0);

  const out = new Float32Array(4);
  const returned = shaper.getAdvances([65, 0x1f600, 0x4e00], out);
  assert.equal(returned, out);
  assert.deepEqual(Array.from(out), [Math.fround(9.6), 8, 16, 0]);
  assert.deepEqual(Array.from(shaper.getAdvances('A😀中'), (v) => Math.round(v * 1000) / 1000), [9.6, 8, 16]);

  const mapTable = shaper.buildAdvanceTable([65, 'V', 0x4e00]);
  assert.ok(mapTable instanceof Map);
  closeTo(mapTable.get(65), 9.6);
  closeTo(mapTable.get(86), 9.92);
  closeTo(mapTable.get(0x4e00), 16);

  // Large batch forces buffer growth and reuse; values stay exact.
  const big = new Array(5000).fill(65);
  const bigOut = shaper.getAdvances(big);
  assert.equal(bigOut.length, 5000);
  for (let i = 0; i < bigOut.length; i += 50) closeTo(bigOut[i], 9.6);
});

test('bad font bytes, faceIndex out of bounds and invalid fontSize return non-zero error codes without crashing', async () => {
  const shaper = await loadFontShaper(WASM_BYTES);
  for (const bad of [new Uint8Array(0), new Uint8Array([1, 2, 3]), Uint8Array.from('not a font', (c) => c.charCodeAt(0)), new Uint8Array(512)]) {
    assert.throws(() => shaper.openFont(bad), (err) => {
      assert.ok(err instanceof FontShaperError);
      assert.notEqual(err.code, 0);
      return true;
    });
  }
  const ttf = buildMinimalTtf();
  assert.throws(() => shaper.openFont(ttf, { faceIndex: 1 }), (err) => {
    assert.ok(err instanceof FontShaperError);
    assert.equal(err.code, 2);
    return true;
  });
  assert.throws(() => shaper.openFont(ttf, { fontSizePx: -1 }), RangeError);
  assert.throws(() => shaper.openFont(ttf, { fontSizePx: Number.NaN }), RangeError);

  // Survives errors and parses again cleanly.
  const meta = shaper.openFont(ttf, { fontSizePx: 20 });
  assert.equal(meta.unitsPerEm, 1000);
  closeTo(shaper.getAdvance(65), 12);
  const res = shaper.tryOpenFont(ttf, { faceIndex: 99 });
  assert.equal(res.ok, false);
  assert.notEqual(res.errorCode, 0);
});

test('GPO/GPOS kern table priority and fallback work through wasm', async () => {
  const shaper = await loadFontShaper(WASM_BYTES);
  shaper.openFont(buildMinimalTtf({ includeKern: true, includeGpos: true }), { fontSizePx: 16 });
  closeTo(shaper.getKerning(65, 86), -0.64);
  closeTo(shaper.getKerning(86, 65), -0.48);
});

test('buildTextBundleAdvances("A😀中") has length strictly 3 and feeds LK2 TextBundle encoding', async () => {
  const { shaper } = await openFixtureShaper({ fontSizePx: 16 });
  const bundle = shaper.buildTextBundleAdvances('A\uD83D\uDE00中');
  assert.equal(bundle.text, 'A\uD83D\uDE00中');
  assert.equal(bundle.advances.length, 3);
  closeTo(bundle.advances[0], 9.6);
  closeTo(bundle.advances[1], 8.0);
  closeTo(bundle.advances[2], 16.0);

  const avBundle = shaper.buildTextBundleAdvances('AV');
  assert.equal(avBundle.advances.length, 2);
  closeTo(avBundle.advances[0], 9.6);
  closeTo(avBundle.advances[1], 9.92 - 0.8, 1e-4, 'second character step includes AV kerning');

  const kerned = shaper.buildTextBundleAdvances('AV', { includeKerning: false });
  closeTo(kerned.advances[1], 9.92);

  const lkBundle = {
    text: bundle.text,
    inline: [{ kind: 'text', text: bundle.text, width: bundle.advances.reduce((a, b) => a + b, 0), advances: bundle.advances }],
    textMetrics: { width: bundle.advances.reduce((a, b) => a + b, 0), ascent: 12.8, descent: -3.2, lineBoxHeight: 16 },
  };
  const normalized = normalizeTextBundle(lkBundle);
  assert.equal(normalized.inline[0].advances.length, 3);
  assert.ok(encodeTextBundle(lkBundle).byteLength > 0);
});

test('AdvanceCache integration via createAdvanceCache, toAdvanceResolver and raw cache', async () => {
  const { shaper } = await openFixtureShaper({ fontSizePx: 16 });

  const cache1 = shaper.createAdvanceCache({ fontKeyId: 7 });
  assert.ok(cache1 instanceof Object && typeof cache1.resolveBaseAdvance === 'function');
  closeTo(cache1.resolveBaseAdvance(7, 65), 9.6);
  closeTo(cache1.resolveBaseAdvance(7, 65), 9.6, 'second call hits cache');
  assert.ok(cache1.stats.charHits >= 1);
  closeTo(cache1.advanceOf(7, 86, 65), 9.92 - 0.8);

  const out = new Float32Array(3);
  assert.equal(cache1.fillAdvances(7, 'AV中', out), 3);
  closeTo(out[0], 9.6);
  closeTo(out[1], 9.92 - 0.8);
  closeTo(out[2], 16.0);

  const bridge = shaper.toAdvanceResolver();
  const cache2 = createAdvanceCache({
    advanceResolver: bridge.advanceResolver,
    advanceResolverArg: bridge.advanceResolverArg,
    kerningResolver: bridge.kerningResolver,
  });
  closeTo(cache2.resolveBaseAdvance(1, 65), 9.6);
  closeTo(cache2.advanceOf(1, 86, 65), 9.92 - 0.8);
  closeTo(cache2.advance(65, 86), -0.8);

  // Base-only resolver mode (no kerning added in advanceResolver, supplied via kerningResolver)
  const baseBridge = shaper.toAdvanceResolver({ includeKerning: false });
  const cache3 = createAdvanceCache({ ...baseBridge, advanceResolverArg: 'cp' });
  closeTo(cache3.resolveBaseAdvance(0, 86), 9.92);

  // pen-run consumption directly with advancesRef + kerning lookup
  const pen = penRun(shaper.toPenRunSpec('AVB'));
  assert.equal(pen.missingAdvance ?? false, false);
  closeTo(pen.width, 9.6 + (9.92 - 0.8) + 8.0, 1e-4);
});

test('real system fonts (read-only): Windows arial/segoeui/msyh or Linux fallback candidates, skip only when absent', async (t) => {
  const windowsFonts = [
    ['C:/Windows/Fonts/arial.ttf', false],
    ['C:/Windows/Fonts/segoeui.ttf', false],
    ['C:/Windows/Fonts/msyh.ttc', true],
  ];
  const available = windowsFonts.filter(([p]) => fs.existsSync(p));
  if (process.platform === 'win32') {
    assert.ok(available.some(([p]) => p.endsWith('arial.ttf')), 'arial.ttf must exist on this Windows host');
  } else if (available.length === 0) {
    const linuxCandidates = [
      ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', false],
      ['/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf', false],
      ['/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', true],
    ];
    for (const [p, isCollection] of linuxCandidates) {
      if (fs.existsSync(p)) available.push([p, isCollection || p.endsWith('.ttc')]);
    }
  }
  if (available.length === 0) {
    t.skip('no system font found at known Windows/Linux paths');
    return;
  }
  t.diagnostic(`system fonts checked: ${available.map(([p]) => p).join(', ')}`);

  const shaper = await loadFontShaper(WASM_BYTES);
  const hashes = new Set();
  for (const [fontPath, isCollection] of available) {
    const bytes = fs.readFileSync(fontPath);
    const meta = shaper.openFont(bytes, { fontSizePx: 16 });
    assert.ok(meta.unitsPerEm > 0);
    assert.ok(meta.ascenderPx > 0);
    assert.ok(meta.lineHeightPx > 0);
    hashes.add(meta.fontHash);

    const aAdv = shaper.getAdvance('A');
    assert.ok(aAdv > 4 && aAdv < 20, `${fontPath} 'A' advance ${aAdv} is reasonable`);
    const wAdv = shaper.getAdvance('W');
    const iAdv = shaper.getAdvance('i');
    assert.ok(wAdv > iAdv, `'W' (${wAdv}) wider than 'i' (${iAdv})`);

    const metaAgain = shaper.openFont(bytes, { fontSizePx: 16 });
    assert.equal(metaAgain.fontHash, meta.fontHash, 'fontHash deterministic for same bytes');

    if (isCollection) {
      const alt = shaper.tryOpenFont(bytes, { faceIndex: 1, fontSizePx: 16 });
      assert.equal(alt.ok, true, 'TTC faceIndex 1 parses');
      shaper.openFont(bytes, { faceIndex: 0, fontSizePx: 16 });
      const oob = shaper.tryOpenFont(bytes, { faceIndex: 0xffff, fontSizePx: 16 });
      assert.equal(oob.ok, false, 'TTC out-of-bounds faceIndex returns non-zero');
      shaper.openFont(bytes, { faceIndex: 0, fontSizePx: 16 });
    }

    // CJK-capable faces (Windows msyh.ttc, Linux Noto Sans CJK TTC) cover 中; check advance and bundle.
    if (fontPath.includes('msyh') || fontPath.includes('NotoSansCJK')) {
      const cjkAdv = shaper.getAdvance('中');
      assert.ok(cjkAdv > 10 && cjkAdv <= 16.01, `${fontPath} '中' advance ${cjkAdv} ~ em size`);
      const bundle = shaper.buildTextBundleAdvances('A中');
      assert.equal(bundle.advances.length, 2);
    }

    // Re-parse and batch after many calls (shared buffer reuse)
    const advs = shaper.getAdvances(Array.from('Hello World', (ch) => ch.codePointAt(0)));
    assert.equal(advs.length, 11);
    for (const v of advs) assert.ok(v > 0);
  }
  assert.equal(hashes.size, available.length, 'different font binaries produce distinct font hashes');
});

test('M411: TTC faces with cmap format 14 UVS subtable open and keep per-face metrics', async () => {
  const face0 = buildCustomTtf({
    unitsPerEm: 1000,
    charAdvances: { A: 600, V: 620, 中: 1000 },
    kernUnits: { 'A,V': -40 },
    cmapFormat14: true,
  });
  const face1 = buildCustomTtf({
    unitsPerEm: 2000,
    charAdvances: { A: 600, V: 620, 中: 1000 },
    kernUnits: { 'A,V': -40 },
    cmapFormat14: true,
  });
  const ttc = buildTtc([face0, face1]);
  const shaper = await loadFontShaper(WASM_BYTES);
  const meta0 = shaper.openFont(ttc, { faceIndex: 0, fontSizePx: 16 });
  assert.equal(meta0.unitsPerEm, 1000);
  assert.ok(Math.abs(shaper.getAdvance('A') - 9.6) < 1e-4);
  assert.ok(Math.abs(shaper.getAdvance('中') - 16) < 1e-4);
  assert.ok(Math.abs(shaper.getKerning(65, 86) - -0.64) < 1e-4);
  const meta1 = shaper.openFont(ttc, { faceIndex: 1, fontSizePx: 16 });
  assert.equal(meta1.unitsPerEm, 2000);
  assert.ok(Math.abs(shaper.getAdvance('A') - 4.8) < 1e-4);
  assert.ok(Math.abs(shaper.getAdvance('中') - 8) < 1e-4);
  assert.ok(Math.abs(shaper.getKerning(65, 86) - -0.32) < 1e-4);
  const outOfBounds = shaper.tryOpenFont(ttc, { faceIndex: 2, fontSizePx: 16 });
  assert.equal(outOfBounds.ok, false);
  assert.equal(outOfBounds.errorCode, 2);
});
