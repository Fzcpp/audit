// M1209 l1-bridge invariant hardening: public-contract edge cases that
// must hold after hardening (RED on the unhardened source for the hardened
// cases; valid-input pins stay GREEN both before and after).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFontShaperAdvanceProvider, FontShaperBridgeError } from '../../src/font-shaper-rs/l1-bridge.mjs';
import { buildCustomTtf, buildTtc } from './ttf-builder.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SHAPER_WASM_BYTES = fs.readFileSync(path.resolve(TEST_DIR, '../../crates/audit-font-shaper/dist/audit_font_shaper.wasm'));

const closeTo = (actual, expected, eps = 1e-4, msg = '') => {
  assert.ok(Math.abs(actual - expected) < eps, `${msg || 'closeTo'}: expected ${actual} close to ${expected} (eps ${eps})`);
};

function detachBuffer(buffer) {
  structuredClone(buffer, { transfer: [buffer] });
  assert.throws(() => new DataView(buffer), TypeError);
  return buffer;
}

const kernTtf = () => buildCustomTtf({
  unitsPerEm: 1000,
  ascender: 800,
  descender: -200,
  charAdvances: { A: 700, V: 750 },
  kernUnits: { '65,86': -100 },
});

test('checkShaping fails closed for unknown fontKeyId and non-array code points; known font stays ok', () => {
  const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: kernTtf(), fontKeyId: 7, fontSizePx: 16 });
  try {
    assert.deepEqual(p.advancesRef.checkShaping(7, [65, 86]), { code: 0, ok: true, reason: 'ok' }, 'known font pins the valid-input contract');
    const unknown = p.advancesRef.checkShaping(9999, [65, 86]);
    assert.equal(unknown.ok, false, 'unknown fontKeyId must fail closed, never report shapeable');
    assert.equal(unknown.code, 41);
    assert.equal(p.advancesRef.checkShaping(7, 65).ok, false, 'non-array codePoints fail closed');
    assert.equal(p.advancesRef.checkShaping(7, 'AV').ok, false, 'string codePoints fail closed');
  } finally {
    p.dispose();
  }
});

test('resolveBaseAdvance with no arguments returns undefined instead of defaulting to code point 0', () => {
  const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: kernTtf(), fontKeyId: 7, fontSizePx: 16 });
  try {
    assert.equal(p.resolveBaseAdvance(), undefined, 'no-argument lookup must not silently resolve cp 0');
    assert.equal(p.resolveBaseAdvance(undefined), undefined, 'explicit undefined must not shift into the single-codepoint overload');
    closeTo(p.resolveBaseAdvance(65), 11.2, 1e-5, 'single-codepoint overload still uses the default font');
    closeTo(p.resolveBaseAdvance(7, 65), 11.2, 1e-5, 'two-argument overload unchanged');
  } finally {
    p.dispose();
  }
});

test('registerFontForSize rejects invalid sizes and its size beats opts.fontSizePx', () => {
  const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontSizePx: 16 });
  const ttf = kernTtf();
  try {
    for (const bad of ['abc', -4, NaN, Infinity, null, undefined, {}]) {
      assert.throws(() => p.registerFontForSize('bad-size', ttf, bad), RangeError, `registerFontForSize(${String(bad)}) must throw RangeError`);
    }
    assert.equal(p.listFonts().length, 0, 'rejected sizes register nothing');
    p.registerFontForSize('sz24', ttf, 24, { fontSizePx: 16, fontKeyId: 21 });
    const registered = p.listFonts().find((f) => f.fontKey === 'sz24');
    assert.equal(registered.fontSizePx, 24, 'explicit registerFontForSize size wins over opts.fontSizePx');
    closeTo(p.resolveBaseAdvance(21, 65), (700 * 24) / 1000, 1e-5);
  } finally {
    p.dispose();
  }
});

test('failed re-registration preserves the previously registered font', () => {
  const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontSizePx: 16 });
  p.registerFont('keep', kernTtf(), { fontSizePx: 16 });
  try {
    assert.ok(p.measureRun('A', { fontKey: 'keep', fontSizePx: 16 }).ok);
    assert.throws(() => p.registerFont('keep', new Uint8Array([1, 2, 3])));
    const after = p.measureRun('A', { fontKey: 'keep', fontSizePx: 16 });
    assert.ok(after.ok, 'failed probe must not destroy the live registration');
    closeTo(after.width, 11.2, 1e-5);
    assert.equal(p.listFonts().length, 1);
  } finally {
    p.dispose();
  }
});

test('detached font buffers surface a stable bridge error, never a raw engine TypeError', () => {
  const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontSizePx: 16 });
  try {
    const view = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
    detachBuffer(view.buffer);
    assert.throws(
      () => p.registerFont('detached-view', view),
      (err) => err instanceof FontShaperBridgeError && err.code === 'INVALID_FONT_SOURCE',
      'detached Uint8Array must raise FontShaperBridgeError INVALID_FONT_SOURCE',
    );
    const buffer = detachBuffer(new ArrayBuffer(8));
    assert.throws(
      () => p.registerFont('detached-buffer', buffer),
      (err) => err instanceof FontShaperBridgeError && err.code === 'INVALID_FONT_SOURCE',
      'detached ArrayBuffer must raise FontShaperBridgeError INVALID_FONT_SOURCE',
    );
    assert.equal(p.listFonts().length, 0);
  } finally {
    p.dispose();
  }
});

test('faceIndex rejects booleans and arrays at register time and measure time; numeric strings still work', () => {
  const ttc = buildTtc([
    buildCustomTtf({ unitsPerEm: 1000, ascender: 800, descender: -200, charAdvances: { A: 600 } }),
    buildCustomTtf({ unitsPerEm: 2000, ascender: 1600, descender: -400, charAdvances: { A: 600 } }),
  ]);
  const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontSizePx: 16 });
  try {
    for (const bad of [true, false, [], [1], {}]) {
      assert.throws(() => p.registerFont('bad-face', ttc, { faceIndex: bad }), RangeError, `faceIndex ${JSON.stringify(bad)} must throw RangeError`);
    }
    p.registerFont('ttc0', ttc, { faceIndex: 0, fontSizePx: 16 });
    closeTo(p.measureRun('A', { fontKey: 'ttc0', fontSizePx: 16 }).width, 9.6, 1e-5, 'face 0 upem 1000 pin');
    closeTo(p.measureRun('A', { fontKey: 'ttc0', faceIndex: '1', fontSizePx: 16 }).width, 4.8, 1e-5, 'numeric-string faceIndex pin');
    assert.ok(Number.isNaN(p.measureRun('A', { fontKey: 'ttc0', faceIndex: true, fontSizePx: 16 }).width), 'boolean faceIndex override must not silently select face 1');
    assert.equal(p.measureRun('A', { fontKey: 'ttc0', faceIndex: true, fontSizePx: 16 }).reason, 'font-not-open');
  } finally {
    p.dispose();
  }
});

test('string and numeric fontKeyId alias to one slot; auto ids never collide with explicit string ids', () => {
  const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontSizePx: 16 });
  const ttf = kernTtf();
  try {
    p.registerFont('first', ttf, { fontKeyId: '3', fontSizePx: 16 });
    p.registerFont('second', ttf, { fontKeyId: 3, fontSizePx: 16 });
    assert.equal(p.listFonts().length, 1, 'numeric 3 re-registers the string-3 slot');
    assert.equal(p.listFonts()[0].fontKey, 'second');
    closeTo(p.resolveBaseAdvance('3', 65), 11.2, 1e-5);
    closeTo(p.resolveBaseAdvance(3, 65), 11.2, 1e-5);
  } finally {
    p.dispose();
  }

  const q = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontSizePx: 16 });
  try {
    q.registerFont('str-1', ttf, { fontKeyId: '1', fontSizePx: 16 });
    q.registerFont('auto', ttf, { fontSizePx: 16 });
    const ids = q.listFonts().map((f) => String(f.fontKeyId));
    assert.equal(new Set(ids).size, ids.length, 'auto id must not collide with explicit string id');
  } finally {
    q.dispose();
  }
});

test('per-font kerning:false at registration disables kerning like fontKerning:none', () => {
  const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontSizePx: 16 });
  try {
    p.registerFont('kern-off', kernTtf(), { kerning: false, fontSizePx: 16 });
    closeTo(p.measureRun('AV', { fontKey: 'kern-off', fontSizePx: 16 }).width, 23.2, 1e-5, 'kerning:false registration yields unkerned 23.2px');
    closeTo(p.measureRun('AV', { fontKey: 'kern-off', fontSizePx: 16, includeKerning: true }).width, 21.6, 1e-5, 'per-call includeKerning:true still opts back in');
  } finally {
    p.dispose();
  }
});

test('TextBundle top-level advances are independent of the inline copy', () => {
  const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: kernTtf(), fontKeyId: 7, fontSizePx: 16 });
  try {
    const bundle = p.buildTextBundle('AV', { fontKeyId: 7, fontSizePx: 16 });
    assert.notEqual(bundle.advances, bundle.inline[0].advances, 'bundle advances must not alias the inline array');
    assert.deepEqual(Array.from(bundle.advances), Array.from(bundle.inline[0].advances), 'values stay equal at build time');
    const inlineFirst = bundle.inline[0].advances[0];
    bundle.advances[0] = 999;
    assert.equal(bundle.inline[0].advances[0], inlineFirst, 'mutating the top-level array must not rewrite the inline copy');
  } finally {
    p.dispose();
  }
});

test('getFontMetrics returns null (never NaN fields) for an invalid explicit font size', () => {
  const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: kernTtf(), fontKeyId: 7, fontSizePx: 16 });
  try {
    assert.equal(p.getFontMetrics({ fontKeyId: 7, fontSizePx: 'abc' }), null);
    assert.equal(p.getFontMetrics({ fontKeyId: 7, fontSizePx: '-5px' }), null);
    const valid = p.getFontMetrics({ fontKeyId: 7, fontSizePx: 16 });
    assert.ok(valid && Number.isFinite(valid.ascent), 'valid size still returns finite metrics');
  } finally {
    p.dispose();
  }
});

test('per-entry pixel caches and face-meta map stay bounded under many sizes and bogus faces', () => {
  const mockShaper = {
    face: { unitsPerEm: 1000, fontHash: 42, ascenderPx: 12, descenderPx: -3, lineHeightPx: 15, fontSizePx: 16, faceIndex: 0 },
    openFont(bytes, { faceIndex = 0, fontSizePx = 16 } = {}) {
      this.face = { unitsPerEm: 1000, fontHash: 42, ascenderPx: fontSizePx * 0.75, descenderPx: -fontSizePx * 0.1875, lineHeightPx: fontSizePx * 0.9375, fontSizePx, faceIndex };
      return this.face;
    },
    getAdvance() { return this.face.fontSizePx * 0.5; },
    getKerning() { return 0; },
    checkShaping() { return { code: 0, ok: true, reason: 'ok' }; },
  };
  const p = createFontShaperAdvanceProvider({ shaper: mockShaper, fontSizePx: 16 });
  try {
    for (let i = 0; i < 700; i += 1) p.measureRun('A', { fontSizePx: 10 + i * 0.5 });
    for (let i = 0; i < 200; i += 1) p.measureRun('A', { faceIndex: 1000 + i, fontSizePx: 16 });
    const entry = p._bridgeCore.entries[0];
    assert.ok(entry.pxAdvCache.size <= 512, `pxAdvCache size buckets bounded, got ${entry.pxAdvCache.size}`);
    assert.ok(entry.pxKernCache.size <= 512, `pxKernCache size buckets bounded, got ${entry.pxKernCache.size}`);
    assert.ok(entry._faceMetaMap.size <= 64, `face-meta entries bounded, got ${entry._faceMetaMap.size}`);
    closeTo(p.measureRun('A', { fontSizePx: 16 }).width, 8, 1e-5, 'measurement still correct after cache saturation');
  } finally {
    p.dispose();
  }
});
