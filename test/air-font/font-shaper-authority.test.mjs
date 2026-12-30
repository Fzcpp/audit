import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  AIR_CORE_ABI_VERSION,
  AIR_CORE_ABI_VERSION_V4,
  AIR_CORE_SUPPORTED_ABI_VERSIONS,
  AIR_CORE_CAPABILITY,
  AIR_CORE_KNOWN_CAPABILITIES,
  AIR_CORE_KNOWN_CAPABILITIES_V4,
  FONT_AUTHORITY_ABI_VERSION,
  FONT_AUTHORITY_METRIC_ALGO_VERSION,
  FONT_AUTHORITY_NAMESPACE,
  FONT_AUTHORITY_REQUIRED_FUNCTIONS,
  FONT_AUTHORITY_REQUIRED_EXPORTS,
  FONT_AUTHORITY_SHAPING_OK,
  FONT_AUTHORITY_SHAPING_UNSUPPORTED_LIGATURE,
  FONT_AUTHORITY_SHAPING_UNSUPPORTED_CONTEXTUAL,
  FONT_AUTHORITY_GLYPH_BBOX_STATUS,
  FONT_AUTHORITY_PARSE_CODES,
  FONT_AUTHORITY_ERROR,
  FONT_ASSET_METRICS_MAPPING,
  FontShaperAuthorityError,
  FontShaperAuthority,
  createFontShaperAuthority,
  resolveFontShaperAuthority,
  isFontShaperAuthority,
  validateFontShaperAuthorityExports,
  default as defaultExport,
} from '../../src/air-font/font-shaper-authority.mjs';
import { buildMinimalTtf } from './fixture.mjs';
import { buildCustomTtf } from './ttf-builder.mjs';
import {
  encodeFontAsset,
  decodeFontAsset,
  advanceForCodePoint,
  kernForPair,
} from '../../src/air-font/font-asset.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { createFontShaper } from '../../src/air-font/font-shaper.mjs';

const MODULE_URL = new URL('../../src/air-font/font-shaper-authority.mjs', import.meta.url);
const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url)),
);
const MINIMAL_TTF = buildMinimalTtf();

function freshExports() {
  return new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
}

function funcsOnlyOf(exportsObj) {
  const out = {};
  for (const key of Object.keys(exportsObj)) {
    if (key !== 'memory') out[key] = exportsObj[key];
  }
  return out;
}

function closeTo(actual, expected, epsilon = 1e-4) {
  assert.ok(Number.isFinite(actual), `expected finite number, got ${String(actual)}`);
  assert.ok(Math.abs(actual - expected) <= epsilon, `expected ${actual} to be within ${epsilon} of ${expected}`);
}

function expectError(fn, code, check) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof FontShaperAuthorityError, `expected FontShaperAuthorityError(${code}), got ${error && error.name}: ${error && error.message}`);
    assert.equal(error.name, 'FontShaperAuthorityError');
    assert.equal(error.code, code, `error code ${error.code} != ${code}: ${error.message}`);
    assert.equal(error.errorCode, code);
    if (check) {
      const result = check(error);
      assert.notEqual(result, false, `extra check failed for ${code}: ${error.message}`);
    }
    return true;
  });
}

function unifiedExports(baseExports, { abi = 1, caps = 0x7e, abiFn, capsFn, extra } = {}) {
  const out = { ...baseExports };
  if (abiFn !== undefined) out.air_core_abi_version = abiFn;
  else if (abi !== undefined) out.air_core_abi_version = () => abi;
  if (capsFn !== undefined) out.air_core_capabilities = capsFn;
  else if (caps !== undefined) out.air_core_capabilities = () => caps;
  if (extra) {
    for (const [key, value] of Object.entries(extra)) out[key] = value;
  }
  return out;
}

// In-memory mock of the 15 fs_* exports backed by a real WebAssembly.Memory
// (so buffer growth / detachment behaves like the real wasm memory).
function createMockCore(options = {}) {
  const memory = options.memory || new WebAssembly.Memory({ initial: 1 });
  const metrics = {
    unitsPerEm: options.unitsPerEm !== undefined ? options.unitsPerEm : 1000,
    fontHash: options.fontHash !== undefined ? options.fontHash : 0x12345678,
    ascenderPx: options.ascenderPx !== undefined ? options.ascenderPx : 15,
    descenderPx: options.descenderPx !== undefined ? options.descenderPx : -5,
    lineHeightPx: options.lineHeightPx !== undefined ? options.lineHeightPx : 24,
  };
  const advances = options.advances || { 65: 9.5, 86: 10.25 };
  const defaultAdvance = options.defaultAdvance !== undefined ? options.defaultAdvance : 4.5;
  const kerns = options.kerns || { '65,86': -1.5, '86,65': -0.5 };
  const state = {
    inputPtr: options.inputPtr !== undefined ? options.inputPtr : 1024,
    inputCapacity: 0,
    outputPtr: options.outputPtr !== undefined ? options.outputPtr : 8192,
    ensureCount: 0,
    parsed: null,
    stagedCodePoints: null,
    calls: [],
  };

  const baseImpl = {
    fs_input_ptr() {
      state.calls.push(['fs_input_ptr']);
      return state.inputPtr;
    },
    fs_input_capacity() {
      state.calls.push(['fs_input_capacity']);
      let capacity = state.inputCapacity;
      if (options.capacityDelta) capacity += options.capacityDelta;
      if (options.shortfallOnEnsureCall !== undefined && state.ensureCount === options.shortfallOnEnsureCall) capacity -= 1;
      return capacity;
    },
    fs_input_ensure_capacity(n) {
      state.calls.push(['fs_input_ensure_capacity', n]);
      state.ensureCount += 1;
      if (options.ensureThrows) throw new Error('mock ensure boom');
      if (options.growOnEnsure) {
        const oldPages = memory.buffer.byteLength / 65536;
        memory.grow(1);
        state.inputPtr = oldPages * 65536 + 128;
      }
      state.inputCapacity = n;
      if (Object.prototype.hasOwnProperty.call(options, 'ensureReturnsRaw')) return options.ensureReturnsRaw;
      return state.inputPtr + (options.ensureReturnOffset || 0);
    },
    fs_parse_face(faceIndex, fontSizePx) {
      state.calls.push(['fs_parse_face', faceIndex, fontSizePx]);
      if (options.parseThrows) throw new Error('mock parse boom');
      let code = options.parseCode !== undefined ? options.parseCode : 0;
      if (typeof code === 'function') code = code(faceIndex, fontSizePx, state);
      if (code === 0) {
        const bytes = new Uint8Array(memory.buffer, state.inputPtr, state.inputCapacity).slice();
        state.parsed = { faceIndex, fontSizePx, bytes };
      }
      return code;
    },
    fs_units_per_em() {
      state.calls.push(['fs_units_per_em']);
      return metrics.unitsPerEm;
    },
    fs_font_hash() {
      state.calls.push(['fs_font_hash']);
      return metrics.fontHash;
    },
    fs_ascender_px() {
      state.calls.push(['fs_ascender_px']);
      return metrics.ascenderPx;
    },
    fs_descender_px() {
      state.calls.push(['fs_descender_px']);
      return metrics.descenderPx;
    },
    fs_line_height_px() {
      state.calls.push(['fs_line_height_px']);
      return metrics.lineHeightPx;
    },
    fs_advance_of(cp) {
      state.calls.push(['fs_advance_of', cp]);
      return Object.prototype.hasOwnProperty.call(advances, cp) ? advances[cp] : defaultAdvance;
    },
    fs_kern_of(left, right) {
      state.calls.push(['fs_kern_of', left, right]);
      const key = `${left},${right}`;
      return Object.prototype.hasOwnProperty.call(kerns, key) ? kerns[key] : 0;
    },
    fs_glyph_bbox(cp) {
      state.calls.push(['fs_glyph_bbox', cp]);
      let status = options.bboxStatus !== undefined ? options.bboxStatus : 0;
      if (typeof status === 'function') status = status(cp);
      else if (status && typeof status === 'object') {
        status = Object.prototype.hasOwnProperty.call(status, cp) ? status[cp] : (status.default !== undefined ? status.default : 0);
      }
      if (status === 0 && options.writeOutput !== false) {
        const box = options.bboxValues && Object.prototype.hasOwnProperty.call(options.bboxValues, cp)
          ? options.bboxValues[cp]
          : (Array.isArray(options.bboxValues) ? options.bboxValues : [1, -2, 30, 40]);
        const dv = new DataView(memory.buffer, state.outputPtr, 16);
        for (let i = 0; i < 4; i += 1) dv.setFloat32(i * 4, box[i], true);
      }
      return status;
    },
    fs_output_ptr() {
      state.calls.push(['fs_output_ptr']);
      return state.outputPtr;
    },
    fs_fill_advances(count) {
      state.calls.push(['fs_fill_advances', count]);
      if (options.fillThrows) throw new Error('mock fill boom');
      const cps = [];
      if (count > 0) {
        const dv = new DataView(memory.buffer, state.inputPtr, count * 4);
        for (let i = 0; i < count; i += 1) cps.push(dv.getUint32(i * 4, true));
      }
      state.stagedCodePoints = cps;
      if (count > 0 && options.writeOutput !== false) {
        const dv = new DataView(memory.buffer, state.outputPtr, count * 4);
        for (let i = 0; i < count; i += 1) {
          const value = Object.prototype.hasOwnProperty.call(advances, cps[i]) ? advances[cps[i]] : defaultAdvance;
          dv.setFloat32(i * 4, value, true);
        }
      }
      return count + (options.fillWrittenDelta || 0);
    },
    fs_check_shaping(count) {
      state.calls.push(['fs_check_shaping', count]);
      if (options.shapeThrows) throw new Error('mock shape boom');
      const cps = [];
      if (count > 0) {
        const dv = new DataView(memory.buffer, state.inputPtr, count * 4);
        for (let i = 0; i < count; i += 1) cps.push(dv.getUint32(i * 4, true));
      }
      state.stagedCodePoints = cps;
      if (typeof options.shapingCode === 'function') return options.shapingCode(cps);
      return options.shapingCode !== undefined ? options.shapingCode : 0;
    },
  };

  const overrides = options.overrides || {};
  const exportsObj = { memory };
  for (const name of FONT_AUTHORITY_REQUIRED_FUNCTIONS) {
    if (Object.prototype.hasOwnProperty.call(overrides, name)) {
      const override = overrides[name];
      exportsObj[name] = typeof override === 'function'
        ? (...args) => override(...args)
        : () => override;
    } else {
      exportsObj[name] = baseImpl[name];
    }
  }
  return {
    memory,
    exports: exportsObj,
    funcsOnly: funcsOnlyOf(exportsObj),
    state,
    calls: state.calls,
  };
}

// ---------------------------------------------------------------------------
// Source hygiene and module contract
// ---------------------------------------------------------------------------

test('source hygiene: pure JS, only the canonical local adapter import, no node builtins/eval/DOM/CRLF', () => {
  const rawBytes = fs.readFileSync(MODULE_URL);
  const text = rawBytes.toString('utf8');
  assert.equal(rawBytes.includes(0x0d), false, 'source must use LF line endings');
  const importSpecifiers = [...text.matchAll(/\bfrom\s+["']([^"']+)["']/g)].map((m) => m[1]);
  const staticImports = [...text.matchAll(/^\s*import\s[^;]*;\s*$/gm)].map((m) => m[0]);
  assert.equal(staticImports.length, importSpecifiers.length, 'every static import must have a literal from-clause');
  assert.deepEqual(importSpecifiers, ['./font-core-adapter.mjs'], 'only the canonical font-core-adapter kernel import is allowed');
  assert.equal(/\bimport\s*\(/.test(text), false, 'source must contain no dynamic import()');
  assert.equal(/\brequire\s*\(/.test(text), false, 'source must contain no require()');
  assert.equal(/\beval\s*\(/.test(text), false, 'source must contain no eval()');
  assert.equal(/\bnew\s+Function\b/.test(text), false, 'source must contain no new Function');
  const forbidden = [
    /\bnode:/,
    /\bdocument\b/,
    /\bwindow\b/,
    /\bHTMLElement\b/,
    /\bgetComputedStyle\b/,
    /\bMutationObserver\b/,
    /\bcustomElements\b/,
    /\bHTMLCanvasElement\b/,
    /\bgetContext\s*\(/,
    /\bmeasureText\s*\(/,
    /\bTextEncoder\b/,
    /\bTextDecoder\b/,
    /\bBuffer\b/,
    /[A-Za-z]:[\\/]/,
  ];
  for (const re of forbidden) {
    assert.equal(re.test(text), false, `source contains forbidden pattern ${re}`);
  }
});

test('module contract: constants, required export surface, error table and default export', () => {
  assert.equal(defaultExport, createFontShaperAuthority);
  // M273: canonical core adapter constants (core ABI v3 / caps 0x1ffe) replace the stale
  // v1 profile duplicated here before font-core-adapter accepted ABI 1|2|3 (M233 finding #3).
  assert.equal(AIR_CORE_ABI_VERSION, 3);
  assert.equal(AIR_CORE_ABI_VERSION_V4, 4);
  assert.deepEqual(AIR_CORE_SUPPORTED_ABI_VERSIONS, Object.freeze([1, 2, 3, 4, 5]));
  assert.deepEqual(AIR_CORE_CAPABILITY, Object.freeze({
    RESERVED: 1,
    LAYOUT: 2,
    STYLE: 4,
    RENDER: 8,
    FONT: 16,
    SHARED_MEMORY: 32,
    ZERO_COPY_ARENA: 64,
    TEXT: 0x80,
    HIT_TEST: 0x100,
    SVG: 0x200,
    ANIM: 0x400,
    RENDER_EXT: 0x800,
    ARENA_HANDOFF: 0x1000,
    RENDER_FILTERS_GROUPS: 0x2000,
    RENDER_RESOURCES: 0x4000,
    RENDER_FILTER_MATRIX: 0x400000,
    RENDER_BG_GEOMETRY: 0x800000,
  }));
  assert.equal(AIR_CORE_KNOWN_CAPABILITIES, 0x1ffe);
  assert.equal(AIR_CORE_KNOWN_CAPABILITIES_V4, 0x7ffe);
  assert.equal(FONT_AUTHORITY_ABI_VERSION, 1);
  assert.equal(FONT_AUTHORITY_METRIC_ALGO_VERSION, 1);
  assert.equal(FONT_AUTHORITY_NAMESPACE, 'font');
  assert.equal(FONT_AUTHORITY_SHAPING_OK, 0);
  assert.equal(FONT_AUTHORITY_SHAPING_UNSUPPORTED_LIGATURE, 41);
  assert.equal(FONT_AUTHORITY_SHAPING_UNSUPPORTED_CONTEXTUAL, 42);
  assert.deepEqual(FONT_AUTHORITY_GLYPH_BBOX_STATUS, Object.freeze({ OK: 0, NO_FACE: 1, NO_GLYPH: 2, NO_OUTLINE: 3 }));
  assert.equal(FONT_AUTHORITY_PARSE_CODES.OK, 0);
  assert.equal(FONT_AUTHORITY_PARSE_CODES.UNKNOWN_MAGIC, 1);
  assert.equal(FONT_AUTHORITY_PARSE_CODES.FACE_INDEX_OUT_OF_BOUNDS, 2);
  assert.equal(FONT_AUTHORITY_PARSE_CODES.UNSUPPORTED_CMAP_FORMAT, 9);

  assert.equal(FONT_AUTHORITY_REQUIRED_FUNCTIONS.length, 15);
  assert.equal(new Set(FONT_AUTHORITY_REQUIRED_FUNCTIONS).size, 15);
  for (const name of FONT_AUTHORITY_REQUIRED_FUNCTIONS) assert.ok(name.startsWith('fs_'));
  assert.ok(FONT_AUTHORITY_REQUIRED_FUNCTIONS.includes('fs_glyph_bbox'));
  assert.equal(FONT_AUTHORITY_REQUIRED_EXPORTS.length, 16);
  assert.equal(FONT_AUTHORITY_REQUIRED_EXPORTS[0], 'memory');

  const errorCodes = Object.values(FONT_AUTHORITY_ERROR);
  assert.equal(new Set(errorCodes).size, errorCodes.length);
  for (const code of errorCodes) assert.equal(typeof code, 'string');
  for (const field of ['unitsPerEm', 'ascent', 'descent', 'lineGap', 'xHeight', 'faceIndex', 'fontHash', 'advanceMode', 'advances', 'kernPairs']) {
    assert.equal(typeof FONT_ASSET_METRICS_MAPPING[field], 'string');
  }

  const real = freshExports();
  assert.deepEqual(validateFontShaperAuthorityExports(real), { ok: true, missing: [] });
  assert.deepEqual(validateFontShaperAuthorityExports(funcsOnlyOf(real)), { ok: false, missing: ['memory'] });
  assert.deepEqual(validateFontShaperAuthorityExports(null).missing.length, 16);
  const partial = { ...funcsOnlyOf(real), memory: real.memory };
  delete partial.fs_glyph_bbox;
  assert.deepEqual(validateFontShaperAuthorityExports(partial), { ok: false, missing: ['fs_glyph_bbox'] });

  const authority = createFontShaperAuthority(real);
  assert.ok(authority instanceof FontShaperAuthority);
  assert.ok(isFontShaperAuthority(authority));
  assert.equal(isFontShaperAuthority({}), false);
  assert.equal(isFontShaperAuthority(null), false);
});

// ---------------------------------------------------------------------------
// Real wasm behavior
// ---------------------------------------------------------------------------

test('real wasm: standalone raw exports report standalone mode and all query routes', () => {
  const real = freshExports();
  const authority = createFontShaperAuthority(real);
  assert.equal(authority.mode, 'standalone');
  assert.equal(authority.coreAbiVersion, null);
  assert.equal(authority.capabilities, null);
  assert.equal(authority.memory, real.memory);
  assert.equal(authority.exports, real);
  assert.equal(authority.hasFace, false);
  assert.equal(authority.faceIndex, null);
  assert.equal(authority.fontSizePx, null);
  expectError(() => authority.unitsPerEm(), FONT_AUTHORITY_ERROR.NO_FACE);
  expectError(() => authority.getAdvance(65), FONT_AUTHORITY_ERROR.NO_FACE);

  const metrics = authority.parseFace(MINIMAL_TTF, { fontSizePx: 20 });
  assert.equal(authority.hasFace, true);
  assert.equal(authority.faceIndex, 0);
  assert.equal(authority.fontSizePx, 20);
  assert.equal(metrics.unitsPerEm, 1000);
  assert.equal(metrics.fontHash, real.fs_font_hash() >>> 0);
  assert.equal(metrics.faceIndex, 0);
  assert.equal(metrics.fontSizePx, 20);
  assert.equal(metrics.ascent, 16);
  assert.equal(metrics.descent, 4);
  assert.equal(metrics.lineGap, 0);
  assert.equal(metrics.ascenderPx, 16);
  assert.equal(metrics.descenderPx, 4);
  assert.equal(metrics.descenderPxSigned, -4);
  assert.equal(metrics.lineHeightPx, 20);
  assert.equal(metrics.xHeight, null);
  assert.equal(metrics.hasXHeight, false);

  assert.equal(authority.unitsPerEm(), 1000);
  assert.equal(authority.fontHash(), real.fs_font_hash() >>> 0);
  assert.equal(authority.ascenderPx(), 16);
  assert.equal(authority.descenderPx(), 4);
  assert.equal(authority.descenderPxSigned(), -4);
  assert.equal(authority.lineHeightPx(), 20);
  assert.equal(authority.ascender(), 16);
  assert.equal(authority.descender(), 4);
  assert.equal(authority.lineHeight(), 20);

  assert.equal(authority.getAdvance(65), 12);
  closeTo(authority.getAdvance('V'), 12.4);
  assert.equal(authority.advanceOf(65), 12);
  assert.equal(authority.advance(65), 12);
  closeTo(authority.getKern(65, 86), -1);
  closeTo(authority.kernOf(65, 86), -1);
  closeTo(authority.kern(65, 86), -1);

  const batch = authority.getAdvances('AV');
  assert.ok(batch instanceof Float32Array);
  assert.equal(batch.length, 2);
  assert.equal(batch[0], 12);
  closeTo(batch[1], 12.4);
  const out = new Float32Array(2);
  const filled = authority.fillAdvances([65, 86], out);
  assert.equal(filled, out);
  assert.equal(out[0], 12);
  closeTo(out[1], 12.4);
  assert.deepEqual(Array.from(authority.getAdvances([])), []);

  const shaping = authority.checkShaping('AV');
  assert.deepEqual(shaping, { code: 0, ok: true, reason: 'ok', codePointCount: 2 });
});

test('real wasm: parseFace input forms, size changes and legacy-metric rescale', () => {
  const authority = createFontShaperAuthority(freshExports());
  for (const invoke of [
    () => authority.parseFace(MINIMAL_TTF, 20),
    () => authority.parseFace(MINIMAL_TTF, { fontSizePx: 20, faceIndex: 0 }),
    () => authority.parseFace({ bytes: MINIMAL_TTF, fontSizePx: 20 }),
    () => authority.parseFace({ fontBytes: MINIMAL_TTF, sizePx: 20 }),
    () => authority.parseFace({ data: MINIMAL_TTF, faceIndex: 0, fontSizePx: 20 }),
    () => authority.parseFace(MINIMAL_TTF.buffer.slice(0), { fontSizePx: 20 }),
  ]) {
    const m = invoke();
    assert.equal(m.unitsPerEm, 1000);
    assert.equal(m.fontSizePx, 20);
    assert.equal(authority.getAdvance(65), 12);
  }

  authority.parseFace(MINIMAL_TTF, { fontSizePx: 40 });
  assert.equal(authority.faceIndex, 0);
  assert.equal(authority.fontSizePx, 40);
  assert.equal(authority.ascenderPx(), 32);
  assert.equal(authority.descenderPx(), 8);
  assert.equal(authority.getAdvance(65), 24);

  authority.parseFace(MINIMAL_TTF, { fontSizePx: 20 });
  assert.equal(authority.getAdvance(65), 12);
});

test('real wasm: parseFace failures fail closed, clear state and map native codes', () => {
  const authority = createFontShaperAuthority(freshExports());
  authority.parseFace(MINIMAL_TTF, { fontSizePx: 20 });

  expectError(() => authority.parseFace(new Uint8Array([1, 2, 3, 4]), { fontSizePx: 20 }), FONT_AUTHORITY_ERROR.FACE_PARSE_FAILED, (error) => {
    assert.equal(error.nativeCode, 1);
    assert.equal(error.parseErrorCode, 1);
    assert.equal(error.reason, 'unknown-magic');
  });
  assert.equal(authority.hasFace, false);
  expectError(() => authority.getAdvance(65), FONT_AUTHORITY_ERROR.NO_FACE);

  authority.parseFace(MINIMAL_TTF, { fontSizePx: 20 });
  expectError(() => authority.parseFace(MINIMAL_TTF, { faceIndex: 1, fontSizePx: 20 }), FONT_AUTHORITY_ERROR.FACE_PARSE_FAILED, (error) => {
    assert.equal(error.nativeCode, 2);
    assert.equal(error.reason, 'face-index-out-of-bounds');
  });
  assert.equal(authority.hasFace, false);

  expectError(() => authority.parseFace(new Uint8Array(0)), FONT_AUTHORITY_ERROR.INVALID_FONT_BYTES);
  expectError(() => authority.parseFace('not bytes'), FONT_AUTHORITY_ERROR.INVALID_FONT_BYTES);
  expectError(() => authority.parseFace(MINIMAL_TTF, { faceIndex: -1 }), FONT_AUTHORITY_ERROR.INVALID_FACE_INDEX);
  expectError(() => authority.parseFace(MINIMAL_TTF, { faceIndex: 1.5 }), FONT_AUTHORITY_ERROR.INVALID_FACE_INDEX);
  expectError(() => authority.parseFace(MINIMAL_TTF, { faceIndex: 2 ** 32 }), FONT_AUTHORITY_ERROR.INVALID_FACE_INDEX);
  expectError(() => authority.parseFace(MINIMAL_TTF, { fontSizePx: 0 }), FONT_AUTHORITY_ERROR.INVALID_FONT_SIZE);
  expectError(() => authority.parseFace(MINIMAL_TTF, { fontSizePx: -1 }), FONT_AUTHORITY_ERROR.INVALID_FONT_SIZE);
  expectError(() => authority.parseFace(MINIMAL_TTF, { fontSizePx: Number.NaN }), FONT_AUTHORITY_ERROR.INVALID_FONT_SIZE);
  expectError(() => authority.parseFace(MINIMAL_TTF, { fontSizePx: Number.POSITIVE_INFINITY }), FONT_AUTHORITY_ERROR.INVALID_FONT_SIZE);
});

test('real wasm: glyphBBox returns real font-unit boxes and scoped status codes', () => {
  const withOutlines = buildCustomTtf({
    charAdvances: { A: 600, V: 620, f: 300, i: 280 },
    glyphBoxes: {
      A: { xMin: 10, yMin: -20, xMax: 110, yMax: 80 },
      V: [5, 0, 95, 100],
    },
  });
  const authority = createFontShaperAuthority(freshExports());
  authority.parseFace(withOutlines, { fontSizePx: 20 });
  const bboxA = authority.glyphBBox(65);
  assert.equal(bboxA.ok, true);
  assert.equal(bboxA.code, 0);
  assert.equal(bboxA.reason, 'ok');
  assert.equal(bboxA.codePoint, 65);
  assert.deepEqual(Array.from(bboxA.values), [10, -20, 110, 80]);
  assert.deepEqual(bboxA.bbox, { xMin: 10, yMin: -20, xMax: 110, yMax: 80, width: 100, height: 100 });
  const bboxV = authority.glyphBBox('V');
  assert.equal(bboxV.ok, true);
  assert.deepEqual(Array.from(bboxV.values), [5, 0, 95, 100]);

  const noGlyph = authority.glyphBBox(66);
  assert.equal(noGlyph.ok, false);
  assert.equal(noGlyph.code, 2);
  assert.equal(noGlyph.reason, 'no-glyph');
  assert.equal(noGlyph.bbox, null);
  assert.equal(authority.hasFace, true);

  const minimal = createFontShaperAuthority(freshExports());
  minimal.parseFace(MINIMAL_TTF, { fontSizePx: 20 });
  const noOutline = minimal.glyphBBox(65);
  assert.equal(noOutline.ok, false);
  assert.equal(noOutline.code, 3);
  assert.equal(noOutline.reason, 'no-outline');
  const minimalNoGlyph = minimal.glyphBBox(88);
  assert.equal(minimalNoGlyph.ok, false);
  assert.equal(minimalNoGlyph.code, 2);
  assert.equal(minimalNoGlyph.reason, 'no-glyph');
});

test('real wasm: checkShaping reports GSUB ligature code 41 and ok code 0', () => {
  const authority = createFontShaperAuthority(freshExports());
  authority.parseFace(buildCustomTtf({ charAdvances: { A: 600, V: 620 }, gsubLigature: true }), { fontSizePx: 20 });
  assert.deepEqual(authority.checkShaping('AV'), { code: 41, ok: false, reason: 'unsupported-ligature', codePointCount: 2 });
  assert.deepEqual(authority.checkShaping('VA'), { code: 0, ok: true, reason: 'ok', codePointCount: 2 });

  const ffi = createFontShaperAuthority(freshExports());
  ffi.parseFace(buildCustomTtf({ charAdvances: { f: 300, i: 280, l: 250 }, gsubLigatureFFI: true }), { fontSizePx: 20 });
  assert.deepEqual(ffi.checkShaping([102, 102, 105]), { code: 41, ok: false, reason: 'unsupported-ligature', codePointCount: 3 });
  assert.deepEqual(ffi.checkShaping([102, 105]), { code: 0, ok: true, reason: 'ok', codePointCount: 2 });
});

test('real wasm: toFontAssetMetrics maps to legacy FAF1 semantics and encodes a valid asset', () => {
  const authority = createFontShaperAuthority(freshExports());
  authority.parseFace(MINIMAL_TTF, { fontSizePx: 20 });
  const mapped = authority.toFontAssetMetrics();
  assert.deepEqual(authority.toLegacyFontAssetMetrics(), mapped);
  assert.equal(mapped.unitsPerEm, 1000);
  assert.equal(mapped.fontSizePx, 20);
  assert.equal(mapped.ascent, 16);
  assert.equal(mapped.descent, 4);
  assert.equal(mapped.lineGap, 0);
  assert.equal(mapped.xHeight, null);
  assert.equal(mapped.hasXHeight, false);
  assert.equal(mapped.faceIndex, 0);
  assert.equal(mapped.fontHash, authority.fontHash());
  assert.equal(mapped.advanceMode, 1);
  assert.equal(mapped.ascenderPx, 16);
  assert.equal(mapped.descenderPx, 4);
  assert.equal(mapped.descenderPxSigned, -4);
  assert.equal(mapped.ascenderUnits, 800);
  assert.equal(mapped.descenderUnits, -200);
  assert.equal(mapped.lineGapUnits, 0);
  assert.equal(mapped.lineHeightPx, 20);
  assert.equal(mapped.metricAlgoVersion, FONT_AUTHORITY_METRIC_ALGO_VERSION);
  assert.equal(mapped.source, 'font-shaper-authority');

  // toFontAssetMetrics maps to the legacy px FAF1 semantics (descenderUnits is a
  // signed -200 there, while v2 units require a magnitude >= 0), so pin the explicit
  // legacy v1 encode/decode path instead of the v2 default.
  const assetBytes = encodeFontAsset({
    unitsPerEm: mapped.unitsPerEm,
    fontSizePx: mapped.fontSizePx,
    ascent: mapped.ascent,
    descent: mapped.descent,
    lineGap: mapped.lineGap,
    xHeight: mapped.xHeight,
    faceIndex: mapped.faceIndex,
    fontHash: mapped.fontHash,
    codePoints: [65, 86],
    advances: [authority.getAdvance(65), authority.getAdvance(86)],
    kernPairs: [[65, 86, authority.getKern(65, 86)]],
  }, { version: 1 });
  const decoded = decodeFontAsset(assetBytes);
  assert.equal(decoded.xHeight, null);
  assert.equal(decoded.hasXHeight, false);
  assert.equal(decoded.unitsPerEm, 1000);
  assert.equal(decoded.fontSizePx, 20);
  assert.equal(decoded.ascent, 16);
  assert.equal(decoded.descent, 4);
  assert.equal(decoded.lineGap, 0);
  assert.equal(decoded.fontHash, authority.fontHash());
  assert.equal(decoded.faceIndex, 0);
  assert.equal(decoded.advanceMode, 1);
  assert.equal(advanceForCodePoint(decoded, 65), 12);
  closeTo(advanceForCodePoint(decoded, 86), 12.4);
  closeTo(kernForPair(decoded, 65, 86), -1);

  // Parity with the legacy AirFontShaper metrics/advance/kern output.
  const shaper = createFontShaper({ wasmBytes: WASM_BYTES });
  shaper.openFace(MINIMAL_TTF, { fontSizePx: 20 });
  const ref = shaper.getMetrics();
  for (const key of ['unitsPerEm', 'fontHash', 'ascent', 'descent', 'lineGap', 'ascenderUnits', 'descenderUnits', 'lineGapUnits', 'lineHeightPx', 'fontSizePx']) {
    assert.equal(mapped[key], ref[key], `mapped.${key} matches AirFontShaper`);
  }
  closeTo(authority.getAdvance(65), shaper.getAdvance(65), 1e-6);
  closeTo(authority.getAdvance(86), shaper.getAdvance(86), 1e-6);
  closeTo(authority.getKern(65, 86), shaper.getKern(65, 86), 1e-6);
});

test('real wasm: negative FAF1 lineGap maps from lineHeight - (ascent + descent)', () => {
  const ttf = buildCustomTtf({
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    lineGap: -50,
    charAdvances: { A: 600 },
  });
  const authority = createFontShaperAuthority(freshExports());
  authority.parseFace(ttf, { fontSizePx: 20 });
  const mapped = authority.toFontAssetMetrics();
  assert.equal(mapped.ascent, 16);
  assert.equal(mapped.descent, 4);
  closeTo(mapped.lineHeightPx, 19);
  closeTo(mapped.lineGap, -1);
  assert.equal(mapped.lineGapUnits, -50);
  // Legacy px FAF1 mapping: explicit v1 encode/decode (see the legacy-semantics test above).
  const decoded = decodeFontAsset(encodeFontAsset({
    unitsPerEm: mapped.unitsPerEm,
    fontSizePx: mapped.fontSizePx,
    ascent: mapped.ascent,
    descent: mapped.descent,
    lineGap: mapped.lineGap,
    xHeight: mapped.xHeight,
    faceIndex: mapped.faceIndex,
    fontHash: mapped.fontHash,
    codePoints: [65],
    advances: [authority.getAdvance(65)],
  }, { version: 1 }));
  closeTo(decoded.lineGap, -1);
  assert.equal(decoded.xHeight, null);
});

test('real wasm: toMetricsProvider feeds layoutText and fails closed on size mismatch', () => {
  const authority = createFontShaperAuthority(freshExports());
  const provider = authority.toMetricsProvider();
  assert.equal(provider.hasKerning, true);
  expectError(() => provider.getAdvance({ family: 'T', sizePx: 20 }, 65), FONT_AUTHORITY_ERROR.NO_FACE);

  authority.parseFace(MINIMAL_TTF, { fontSizePx: 20 });
  assert.equal(provider.getAdvance({ family: 'T', sizePx: 20 }, 65), 12);
  assert.equal(provider.getAdvance(65), 12);
  closeTo(provider.getKern({ family: 'T', sizePx: 20 }, 65, 86), -1);
  closeTo(provider.getKern(65, 86), -1);
  assert.equal(provider.getMetrics({ family: 'T', sizePx: 20 }).unitsPerEm, 1000);
  assert.equal(provider.getMetrics().ascent, 16);
  expectError(() => provider.getAdvance({ family: 'T', sizePx: 40 }, 65), FONT_AUTHORITY_ERROR.SIZE_MISMATCH);
  expectError(() => provider.getMetrics({ fontSizePx: 19 }), FONT_AUTHORITY_ERROR.SIZE_MISMATCH);

  const laid = layoutText({
    text: 'AV',
    font: { family: 'T', sizePx: 20 },
    lineHeightPx: 20,
    metricsProvider: provider,
  });
  closeTo(laid.lines[0].width, 12 + 12.4 - 1, 1e-3);

  authority.dispose();
  expectError(() => provider.getAdvance(65), FONT_AUTHORITY_ERROR.DISPOSED);
});

test('dispose and factory/resolver reuse semantics', () => {
  const authority = createFontShaperAuthority(freshExports());
  authority.parseFace(MINIMAL_TTF, { fontSizePx: 20 });
  assert.equal(createFontShaperAuthority(authority), authority);
  assert.equal(resolveFontShaperAuthority(authority), authority);
  assert.equal(authority.dispose(), true);
  assert.equal(authority.dispose(), false);
  assert.equal(authority.disposed, true);
  assert.equal(authority.hasFace, false);
  assert.equal(authority.getCapabilities().disposed, true);
  expectError(() => authority.parseFace(MINIMAL_TTF), FONT_AUTHORITY_ERROR.DISPOSED);
  expectError(() => authority.unitsPerEm(), FONT_AUTHORITY_ERROR.DISPOSED);
  expectError(() => authority.getAdvance(65), FONT_AUTHORITY_ERROR.DISPOSED);
  expectError(() => authority.getMetrics(), FONT_AUTHORITY_ERROR.DISPOSED);
  expectError(() => authority.glyphBBox(65), FONT_AUTHORITY_ERROR.DISPOSED);
  expectError(() => authority.checkShaping('AV'), FONT_AUTHORITY_ERROR.DISPOSED);
  expectError(() => authority.toFontAssetMetrics(), FONT_AUTHORITY_ERROR.DISPOSED);
  expectError(() => createFontShaperAuthority(authority), FONT_AUTHORITY_ERROR.DISPOSED);
  expectError(() => resolveFontShaperAuthority(authority), FONT_AUTHORITY_ERROR.DISPOSED);

  assert.equal(resolveFontShaperAuthority(undefined), null);
  assert.equal(resolveFontShaperAuthority(null), null);
  assert.equal(resolveFontShaperAuthority({}), null);
  assert.equal(resolveFontShaperAuthority({ unrelated: true }), null);
  assert.equal(resolveFontShaperAuthority({ exports: undefined, memory: null }), null);
  expectError(() => createFontShaperAuthority(undefined), FONT_AUTHORITY_ERROR.INVALID_SOURCE);
  expectError(() => createFontShaperAuthority(null), FONT_AUTHORITY_ERROR.INVALID_SOURCE);
  expectError(() => createFontShaperAuthority({}), FONT_AUTHORITY_ERROR.INVALID_SOURCE);
  expectError(() => createFontShaperAuthority(5), FONT_AUTHORITY_ERROR.INVALID_OPTIONS);
  expectError(() => createFontShaperAuthority('exports'), FONT_AUTHORITY_ERROR.INVALID_OPTIONS);
  expectError(() => resolveFontShaperAuthority(5), FONT_AUTHORITY_ERROR.INVALID_OPTIONS);
  expectError(() => resolveFontShaperAuthority('exports'), FONT_AUTHORITY_ERROR.INVALID_OPTIONS);
});

// ---------------------------------------------------------------------------
// Real wasm injection aliases
// ---------------------------------------------------------------------------

test('real wasm: injection aliases (raw exports, instance, wrapper, memory aliases) all route identically', () => {
  const variants = [
    () => {
      const real = freshExports();
      return createFontShaperAuthority(real);
    },
    () => {
      const real = freshExports();
      return createFontShaperAuthority({ exports: real });
    },
    () => {
      const real = freshExports();
      return createFontShaperAuthority({ fontExports: funcsOnlyOf(real), memory: real.memory });
    },
    () => {
      const real = freshExports();
      return createFontShaperAuthority({ wasmExports: funcsOnlyOf(real), sharedMemory: real.memory });
    },
    () => {
      const real = freshExports();
      return createFontShaperAuthority({ fontWasmExports: funcsOnlyOf(real), wasmMemory: real.memory });
    },
    () => {
      const real = freshExports();
      return createFontShaperAuthority({ coreExports: funcsOnlyOf(real), fontMemory: real.memory });
    },
    () => {
      const real = freshExports();
      return createFontShaperAuthority({ coreExports: funcsOnlyOf(real), coreMemory: real.memory });
    },
    () => {
      const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
      return createFontShaperAuthority(instance);
    },
    () => {
      const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
      return createFontShaperAuthority({ exports: instance });
    },
    () => {
      const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
      return createFontShaperAuthority({ fontInstance: instance });
    },
    () => {
      const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
      return createFontShaperAuthority({ wasmInstance: instance });
    },
    () => {
      const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
      return createFontShaperAuthority({ fontWasmInstance: instance });
    },
    () => {
      const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
      return createFontShaperAuthority({ instance });
    },
    () => {
      const real = freshExports();
      return createFontShaperAuthority({ fontExports: { exports: funcsOnlyOf(real), memory: real.memory } });
    },
    () => {
      const real = freshExports();
      const fns = funcsOnlyOf(real);
      return createFontShaperAuthority({ fontExports: fns, exports: fns, memory: real.memory, sharedMemory: real.memory });
    },
    () => {
      const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
      return createFontShaperAuthority({ fontExports: instance.exports, fontInstance: instance });
    },
  ];
  for (const make of variants) {
    const authority = make();
    assert.equal(authority.mode, 'standalone');
    const m = authority.parseFace(MINIMAL_TTF, { fontSizePx: 20 });
    assert.equal(m.unitsPerEm, 1000);
    assert.equal(authority.getAdvance(65), 12);
    closeTo(authority.getKern(65, 86), -1);
  }

  // When funcs-only exports are bound to a memory option, the caller's object is
  // never mutated; the bound exports object carries the shared memory.
  const real = freshExports();
  const fns = funcsOnlyOf(real);
  const bound = createFontShaperAuthority({ fontExports: fns, memory: real.memory });
  assert.equal(Object.prototype.hasOwnProperty.call(fns, 'memory'), false);
  assert.equal(bound.exports.memory, real.memory);
  assert.equal(bound.exports.fs_parse_face, fns.fs_parse_face);
});

// ---------------------------------------------------------------------------
// Mock routing, capacity checks and native return validation
// ---------------------------------------------------------------------------

test('mock routing: every query hits the matching fs_* export and parse stages bytes', () => {
  const mock = createMockCore();
  const authority = createFontShaperAuthority({ fontExports: mock.funcsOnly, memory: mock.memory });
  assert.equal(authority.mode, 'standalone');
  const ttfBytes = Uint8Array.from([9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
  const m = authority.parseFace(ttfBytes, { faceIndex: 3, fontSizePx: 24 });
  assert.ok(mock.state.parsed);
  assert.equal(mock.state.parsed.faceIndex, 3);
  assert.equal(mock.state.parsed.fontSizePx, 24);
  assert.deepEqual(Array.from(mock.state.parsed.bytes), Array.from(ttfBytes));
  assert.equal(m.unitsPerEm, 1000);
  assert.equal(m.fontHash, 0x12345678);
  assert.equal(m.faceIndex, 3);
  assert.equal(m.fontSizePx, 24);
  assert.equal(m.ascent, 15);
  assert.equal(m.descent, 5);
  assert.equal(m.lineGap, 4);
  assert.equal(m.ascenderUnits, Math.round(15 * 1000 / 24));
  assert.equal(m.descenderUnits, Math.round(-5 * 1000 / 24));
  assert.equal(m.lineGapUnits, Math.round(4 * 1000 / 24));

  assert.equal(authority.unitsPerEm(), 1000);
  assert.equal(authority.fontHash(), 0x12345678);
  assert.equal(authority.ascenderPx(), 15);
  assert.equal(authority.descenderPx(), 5);
  assert.equal(authority.descenderPxSigned(), -5);
  assert.equal(authority.lineHeightPx(), 24);
  assert.equal(authority.getAdvance(65), 9.5);
  assert.equal(authority.getAdvance('B'), 4.5);
  assert.equal(authority.getKern(65, 86), -1.5);
  assert.equal(authority.getKern(86, 65), -0.5);
  assert.equal(authority.getKern(65, 65), 0);
  assert.ok(mock.calls.some((call) => call[0] === 'fs_advance_of' && call[1] === 65));
  assert.ok(mock.calls.some((call) => call[0] === 'fs_kern_of' && call[1] === 65 && call[2] === 86));

  const advs = authority.getAdvances([86, 65]);
  assert.deepEqual(Array.from(advs), [10.25, 9.5]);
  assert.deepEqual(mock.state.stagedCodePoints, [86, 65]);
  assert.ok(mock.calls.some((call) => call[0] === 'fs_fill_advances' && call[1] === 2));

  const sharp = authority.checkShaping([65, 86, 88]);
  assert.deepEqual(sharp, { code: 0, ok: true, reason: 'ok', codePointCount: 3 });
  assert.deepEqual(mock.state.stagedCodePoints, [65, 86, 88]);
});

test('mock routing: parse spec forms and glyphBBox/status/shaping code mapping', () => {
  const mock = createMockCore({ shapingCode: (cps) => (cps[0] === 65 ? 41 : 42), bboxValues: { 65: [10, -20, 110, 80] } });
  const authority = createFontShaperAuthority(mock.exports);
  authority.parseFace({ bytes: Uint8Array.from([1, 2, 3]), faceIndex: 7, fontSizePx: 12 });
  assert.equal(mock.state.parsed.faceIndex, 7);
  assert.equal(mock.state.parsed.fontSizePx, 12);
  assert.equal(authority.faceIndex, 7);
  assert.equal(authority.fontSizePx, 12);

  const ok = authority.glyphBBox(65);
  assert.deepEqual(ok, {
    ok: true,
    code: 0,
    status: 0,
    reason: 'ok',
    codePoint: 65,
    bbox: { xMin: 10, yMin: -20, xMax: 110, yMax: 80, width: 100, height: 100 },
    values: ok.values,
  });
  assert.deepEqual(Array.from(ok.values), [10, -20, 110, 80]);

  const lig = authority.checkShaping('A');
  assert.deepEqual(lig, { code: 41, ok: false, reason: 'unsupported-ligature', codePointCount: 1 });
  const ctx = authority.checkShaping('B');
  assert.deepEqual(ctx, { code: 42, ok: false, reason: 'unsupported-contextual', codePointCount: 1 });

  const other = createMockCore({ shapingCode: 99 });
  const otherAuthority = createFontShaperAuthority(other.exports);
  otherAuthority.parseFace(Uint8Array.from([1]), { fontSizePx: 12 });
  assert.deepEqual(otherAuthority.checkShaping('A'), { code: 99, ok: false, reason: 'unknown', codePointCount: 1 });

  const noGlyphMock = createMockCore({ bboxStatus: { 65: 2 } });
  const noGlyphAuthority = createFontShaperAuthority(noGlyphMock.exports);
  noGlyphAuthority.parseFace(Uint8Array.from([1]), { fontSizePx: 12 });
  assert.equal(noGlyphAuthority.glyphBBox(65).reason, 'no-glyph');
  assert.equal(noGlyphAuthority.hasFace, true);

  const noOutlineMock = createMockCore({ bboxStatus: 3 });
  const noOutlineAuthority = createFontShaperAuthority(noOutlineMock.exports);
  noOutlineAuthority.parseFace(Uint8Array.from([1]), { fontSizePx: 12 });
  assert.equal(noOutlineAuthority.glyphBBox(65).reason, 'no-outline');
  assert.equal(noOutlineAuthority.hasFace, true);

  const noFaceMock = createMockCore({ bboxStatus: 1 });
  const noFaceAuthority = createFontShaperAuthority(noFaceMock.exports);
  noFaceAuthority.parseFace(Uint8Array.from([1]), { fontSizePx: 12 });
  const noFace = noFaceAuthority.glyphBBox(65);
  assert.equal(noFace.ok, false);
  assert.equal(noFace.reason, 'no-face');
  assert.equal(noFaceAuthority.hasFace, false);
  expectError(() => noFaceAuthority.getAdvance(65), FONT_AUTHORITY_ERROR.NO_FACE);

  const bogusMock = createMockCore({ bboxStatus: 9 });
  const bogusAuthority = createFontShaperAuthority(bogusMock.exports);
  bogusAuthority.parseFace(Uint8Array.from([1]), { fontSizePx: 12 });
  expectError(() => bogusAuthority.glyphBBox(65), FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN, (error) => {
    assert.equal(error.exportName, 'fs_glyph_bbox');
    assert.equal(error.reason, 'unexpected-status');
  });

  assert.deepEqual(authority.parseFace({ fontBytes: Uint8Array.from([4, 5]), sizePx: 10 }).fontSizePx, 10);
  assert.equal(authority.parseFace({ data: Uint8Array.from([6, 7]) }).fontSizePx, 16);
});

test('mock: input capacity validation failure modes fail closed before writing or calling parse', () => {
  const shortParse = createMockCore({ shortfallOnEnsureCall: 1 });
  const a1 = createFontShaperAuthority(shortParse.exports);
  expectError(() => a1.parseFace(Uint8Array.from([1, 2, 3, 4]), { fontSizePx: 20 }), FONT_AUTHORITY_ERROR.INPUT_CAPACITY, (error) => {
    assert.equal(error.requested, 4);
    assert.equal(error.capacity, 3);
  });
  assert.equal(shortParse.state.parsed, null);
  assert.equal(a1.hasFace, false);

  const shortCodePoints = createMockCore({ shortfallOnEnsureCall: 2 });
  const a2 = createFontShaperAuthority(shortCodePoints.exports);
  a2.parseFace(Uint8Array.from([1, 2, 3, 4]), { fontSizePx: 20 });
  expectError(() => a2.getAdvances([65, 86]), FONT_AUTHORITY_ERROR.INPUT_CAPACITY, (error) => {
    assert.equal(error.requested, 8);
    assert.equal(error.capacity, 7);
    assert.equal(error.count, 2);
  });
  assert.equal(shortCodePoints.state.stagedCodePoints, null);

  const ensureThrows = createMockCore({ ensureThrows: true });
  const a3 = createFontShaperAuthority(ensureThrows.exports);
  expectError(() => a3.parseFace(Uint8Array.from([1]), { fontSizePx: 20 }), FONT_AUTHORITY_ERROR.NATIVE_CALL_FAILED, (error) => {
    assert.equal(error.exportName, 'fs_input_ensure_capacity');
    assert.ok(error.cause instanceof Error);
  });

  const nonInteger = createMockCore({ ensureReturnsRaw: 'ptr' });
  const a4 = createFontShaperAuthority(nonInteger.exports);
  expectError(() => a4.parseFace(Uint8Array.from([1]), { fontSizePx: 20 }), FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN);

  const mismatched = createMockCore({ ensureReturnOffset: 4 });
  const a5 = createFontShaperAuthority(mismatched.exports);
  expectError(() => a5.parseFace(Uint8Array.from([1, 2, 3, 4]), { fontSizePx: 20 }), FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN, (error) => {
    assert.equal(error.reason, 'pointer-mismatch');
    assert.equal(error.ensurePtr, 1028);
    assert.equal(error.inputPtr, 1024);
  });
  assert.equal(mismatched.state.parsed, null);

  const outOfRange = createMockCore({ inputPtr: 65536 - 10 });
  const a6 = createFontShaperAuthority(outOfRange.exports);
  expectError(() => a6.parseFace(new Uint8Array(400), { fontSizePx: 20 }), FONT_AUTHORITY_ERROR.INPUT_OUT_OF_RANGE, (error) => {
    assert.equal(error.pointer, 65536 - 10);
    assert.equal(error.length, 400);
    assert.equal(error.memoryBytes, 65536);
  });
  assert.equal(outOfRange.state.parsed, null);

  const negativeCapacity = createMockCore({ overrides: { fs_input_capacity: -1 } });
  const a7 = createFontShaperAuthority(negativeCapacity.exports);
  expectError(() => a7.parseFace(Uint8Array.from([1]), { fontSizePx: 20 }), FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN, (error) => {
    assert.equal(error.exportName, 'fs_input_capacity');
  });
});

test('mock: ensure_capacity growth refreshes memory.buffer views for bytes and code points', () => {
  const mock = createMockCore({ growOnEnsure: true });
  const authority = createFontShaperAuthority(mock.exports);
  const initialBytes = mock.memory.buffer.byteLength;
  const ttfBytes = Uint8Array.from({ length: 512 }, (_, i) => i & 0xff);
  const m = authority.parseFace(ttfBytes, { fontSizePx: 20 });
  assert.ok(mock.memory.buffer.byteLength > initialBytes);
  assert.deepEqual(Array.from(mock.state.parsed.bytes), Array.from(ttfBytes));
  assert.equal(m.unitsPerEm, 1000);
  const advs = authority.getAdvances([65, 86]);
  assert.deepEqual(Array.from(advs), [9.5, 10.25]);
  assert.deepEqual(mock.state.stagedCodePoints, [65, 86]);
  const sharp = authority.checkShaping([86, 65]);
  assert.equal(sharp.ok, true);
  assert.deepEqual(mock.state.stagedCodePoints, [86, 65]);
});

test('mock: code point validation rejects bad inputs and empty output buffers fail closed', () => {
  const mock = createMockCore();
  const authority = createFontShaperAuthority(mock.exports);
  authority.parseFace(Uint8Array.from([1]), { fontSizePx: 12 });
  expectError(() => authority.getAdvance(-1), FONT_AUTHORITY_ERROR.INVALID_CODE_POINT);
  expectError(() => authority.getAdvance(1.5), FONT_AUTHORITY_ERROR.INVALID_CODE_POINT);
  expectError(() => authority.getAdvance(0x110000), FONT_AUTHORITY_ERROR.INVALID_CODE_POINT);
  expectError(() => authority.getAdvance('AV'), FONT_AUTHORITY_ERROR.INVALID_CODE_POINT);
  expectError(() => authority.getAdvance(''), FONT_AUTHORITY_ERROR.INVALID_CODE_POINT);
  expectError(() => authority.getKern(65, 1.5), FONT_AUTHORITY_ERROR.INVALID_CODE_POINT);
  expectError(() => authority.getAdvances(123), FONT_AUTHORITY_ERROR.INVALID_CODE_POINT);
  expectError(() => authority.checkShaping(123), FONT_AUTHORITY_ERROR.INVALID_CODE_POINT);
  expectError(() => authority.glyphBBox('AB'), FONT_AUTHORITY_ERROR.INVALID_CODE_POINT);
  expectError(() => authority.getAdvances([65], []), FONT_AUTHORITY_ERROR.INVALID_OUTPUT);
  expectError(() => authority.getAdvances([65], new Float32Array(0)), FONT_AUTHORITY_ERROR.INVALID_OUTPUT);

  const emptyOut = new Float32Array(0);
  assert.equal(authority.getAdvances([], emptyOut), emptyOut);
  const oneOut = new Float32Array(1);
  assert.equal(authority.getAdvances([65], oneOut), oneOut);
  assert.equal(oneOut[0], 9.5);
});

test('mock: fillAdvances mismatches and non-finite/native return validation fail closed', () => {
  const shortWrite = createMockCore({ fillWrittenDelta: -1 });
  const a1 = createFontShaperAuthority(shortWrite.exports);
  a1.parseFace(Uint8Array.from([1]), { fontSizePx: 12 });
  expectError(() => a1.getAdvances([65, 86]), FONT_AUTHORITY_ERROR.FILL_ADVANCES_FAILED, (error) => {
    assert.equal(error.expected, 2);
    assert.equal(error.written, 1);
  });

  const nanAdvance = createMockCore({ advances: { 65: Number.NaN } });
  const a2 = createFontShaperAuthority(nanAdvance.exports);
  a2.parseFace(Uint8Array.from([1]), { fontSizePx: 12 });
  expectError(() => a2.getAdvance(65), FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN, (error) => {
    assert.equal(error.exportName, 'fs_advance_of');
  });
  expectError(() => a2.getAdvances([65]), FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN, (error) => {
    assert.equal(error.exportName, 'fs_fill_advances');
    assert.equal(error.reason, 'non-finite-output');
  });

  const nanBBox = createMockCore({ bboxValues: { 65: [1, Number.NaN, 3, 4] } });
  const a3 = createFontShaperAuthority(nanBBox.exports);
  a3.parseFace(Uint8Array.from([1]), { fontSizePx: 12 });
  expectError(() => a3.glyphBBox(65), FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN, (error) => {
    assert.equal(error.exportName, 'fs_glyph_bbox');
  });

  const stringAdvance = createMockCore({ overrides: { fs_advance_of: '12' } });
  const a4 = createFontShaperAuthority(stringAdvance.exports);
  a4.parseFace(Uint8Array.from([1]), { fontSizePx: 12 });
  expectError(() => a4.getAdvance(65), FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN);

  const zeroUnits = createMockCore({ overrides: { fs_units_per_em: 0 } });
  const a5 = createFontShaperAuthority(zeroUnits.exports);
  expectError(() => a5.parseFace(Uint8Array.from([1]), { fontSizePx: 12 }), FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN, (error) => {
    assert.equal(error.reason, 'zero-units-per-em');
  });
  assert.equal(a5.hasFace, false);

  const infMetrics = createMockCore({ overrides: { fs_descender_px: Number.POSITIVE_INFINITY } });
  const a6 = createFontShaperAuthority(infMetrics.exports);
  expectError(() => a6.parseFace(Uint8Array.from([1]), { fontSizePx: 12 }), FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN);
  assert.equal(a6.hasFace, false);

  const stringParseCode = createMockCore({ parseCode: '0' });
  const a7 = createFontShaperAuthority(stringParseCode.exports);
  expectError(() => a7.parseFace(Uint8Array.from([1]), { fontSizePx: 12 }), FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN, (error) => {
    assert.equal(error.exportName, 'fs_parse_face');
  });

  const parseThrows = createMockCore({ parseThrows: true });
  const a8 = createFontShaperAuthority(parseThrows.exports);
  expectError(() => a8.parseFace(Uint8Array.from([1]), { fontSizePx: 12 }), FONT_AUTHORITY_ERROR.NATIVE_CALL_FAILED, (error) => {
    assert.equal(error.exportName, 'fs_parse_face');
  });

  const advanceThrows = createMockCore({ overrides: { fs_advance_of: () => { throw new Error('native boom'); } } });
  const a9 = createFontShaperAuthority(advanceThrows.exports);
  a9.parseFace(Uint8Array.from([1]), { fontSizePx: 12 });
  expectError(() => a9.getAdvance(65), FONT_AUTHORITY_ERROR.NATIVE_CALL_FAILED, (error) => {
    assert.equal(error.exportName, 'fs_advance_of');
    assert.ok(error.cause instanceof Error);
  });

  const signedHash = createMockCore({ fontHash: -0x01000000 });
  const a10 = createFontShaperAuthority(signedHash.exports);
  const m10 = a10.parseFace(Uint8Array.from([1]), { fontSizePx: 12 });
  assert.equal(m10.fontHash, 0xff000000);

  const parseCode4 = createMockCore({ parseCode: 4 });
  const a11 = createFontShaperAuthority(parseCode4.exports);
  expectError(() => a11.parseFace(Uint8Array.from([1]), { fontSizePx: 12 }), FONT_AUTHORITY_ERROR.FACE_PARSE_FAILED, (error) => {
    assert.equal(error.nativeCode, 4);
    assert.equal(error.reason, 'no-head-table');
  });
});

test('mock: output pointer bounds are checked for both fillAdvances and glyphBBox', () => {
  const mock = createMockCore({ outputPtr: 65536 - 2, writeOutput: false });
  const authority = createFontShaperAuthority(mock.exports);
  authority.parseFace(Uint8Array.from([1]), { fontSizePx: 12 });
  expectError(() => authority.glyphBBox(65), FONT_AUTHORITY_ERROR.OUTPUT_OUT_OF_RANGE, (error) => {
    assert.equal(error.exportName, 'fs_glyph_bbox');
    assert.equal(error.pointer, 65536 - 2);
    assert.equal(error.length, 16);
  });
  expectError(() => authority.getAdvances([65]), FONT_AUTHORITY_ERROR.OUTPUT_OUT_OF_RANGE, (error) => {
    assert.equal(error.exportName, 'fs_fill_advances');
    assert.equal(error.length, 4);
  });

  const badOutputPtr = createMockCore({ overrides: { fs_output_ptr: 'nope' } });
  const a2 = createFontShaperAuthority(badOutputPtr.exports);
  a2.parseFace(Uint8Array.from([1]), { fontSizePx: 12 });
  expectError(() => a2.glyphBBox(65), FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN, (error) => {
    assert.equal(error.exportName, 'fs_output_ptr');
  });
});

// ---------------------------------------------------------------------------
// Injection binding validation (missing exports, memory, conflicts)
// ---------------------------------------------------------------------------

test('injection errors: missing exports, invalid options/sources and memory failures', () => {
  const base = createMockCore();
  for (const name of FONT_AUTHORITY_REQUIRED_FUNCTIONS) {
    const partial = { ...base.exports };
    delete partial[name];
    expectError(() => createFontShaperAuthority({ exports: partial }), FONT_AUTHORITY_ERROR.MISSING_EXPORTS, (error) => {
      assert.deepEqual(error.missing, [name]);
    });
  }
  expectError(() => createFontShaperAuthority({ exports: { memory: base.memory } }), FONT_AUTHORITY_ERROR.MISSING_EXPORTS, (error) => {
    assert.equal(error.missing.length, 15);
  });
  expectError(() => createFontShaperAuthority({ fontExports: base.funcsOnly }), FONT_AUTHORITY_ERROR.MEMORY_INVALID, (error) => {
    assert.equal(error.reason, 'missing');
  });
  expectError(() => createFontShaperAuthority({ memory: base.memory }), FONT_AUTHORITY_ERROR.INVALID_SOURCE, (error) => {
    assert.equal(error.reason, 'memory-without-exports');
  });
  expectError(() => createFontShaperAuthority({ memory: base.memory, capabilities: 0x7e }), FONT_AUTHORITY_ERROR.INVALID_SOURCE, (error) => {
    assert.equal(error.reason, 'memory-without-exports');
  });
  expectError(() => createFontShaperAuthority({ fontExports: base.funcsOnly, memory: base.memory, wasmBytes: Uint8Array.from([1]) }), FONT_AUTHORITY_ERROR.INVALID_SOURCE, (error) => {
    assert.equal(error.reason, 'standalone-wasm-unsupported');
    assert.deepEqual(error.keys, ['wasmBytes']);
  });
  expectError(() => createFontShaperAuthority({ wasmModule: {} }), FONT_AUTHORITY_ERROR.INVALID_SOURCE);
  expectError(() => resolveFontShaperAuthority({ memory: base.memory }), FONT_AUTHORITY_ERROR.INVALID_SOURCE);

  const otherMemory = new WebAssembly.Memory({ initial: 1 });
  expectError(() => createFontShaperAuthority({ exports: base.exports, memory: otherMemory }), FONT_AUTHORITY_ERROR.MEMORY_MISMATCH, (error) => {
    assert.deepEqual(error.sources, ['exports.memory', 'options.memory']);
  });
  expectError(() => createFontShaperAuthority({ fontExports: base.funcsOnly, memory: base.memory, sharedMemory: otherMemory }), FONT_AUTHORITY_ERROR.MEMORY_MISMATCH);
  expectError(() => createFontShaperAuthority({ fontExports: { exports: base.funcsOnly, memory: base.memory }, memory: otherMemory }), FONT_AUTHORITY_ERROR.MEMORY_MISMATCH);
  // Same memory forwarded through several aliases is one binding.
  const same = createFontShaperAuthority({ fontExports: base.funcsOnly, exports: base.funcsOnly, memory: base.memory, sharedMemory: base.memory });
  assert.ok(isFontShaperAuthority(same));

  const exportsA = createMockCore().exports;
  const exportsB = createMockCore().exports;
  expectError(() => createFontShaperAuthority({ fontExports: exportsA, exports: exportsB }), FONT_AUTHORITY_ERROR.INJECTION_CONFLICT, (error) => {
    assert.deepEqual(error.conflict, ['fontExports', 'exports']);
  });
  const instanceA = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
  expectError(() => createFontShaperAuthority({ exports: base.funcsOnly, instance: instanceA }), FONT_AUTHORITY_ERROR.INJECTION_CONFLICT, (error) => {
    assert.deepEqual(error.conflict, ['exports', 'instance']);
  });
  expectError(() => createFontShaperAuthority({ core: base.funcsOnly, exports: base.funcsOnly, memory: base.memory }), FONT_AUTHORITY_ERROR.CORE_PROBES_MISSING);
  const otherBase = createMockCore();
  expectError(() => createFontShaperAuthority({ core: base.funcsOnly, exports: otherBase.funcsOnly }), FONT_AUTHORITY_ERROR.INJECTION_CONFLICT);
  expectError(() => createFontShaperAuthority({ exports: 5 }), FONT_AUTHORITY_ERROR.INVALID_EXPORTS);
  expectError(() => createFontShaperAuthority({ fontExports: null, memory: base.memory }), FONT_AUTHORITY_ERROR.INVALID_SOURCE);
});

test('injection errors: invalid memory shapes and hostile getters', () => {
  const base = createMockCore();
  const badMemories = [
    [[], 'MEMORY_INVALID'],
    [{}, 'MEMORY_INVALID'],
    [new ArrayBuffer(16), 'MEMORY_INVALID'],
    [new Uint8Array(16), 'MEMORY_INVALID'],
    [{ buffer: {} }, 'MEMORY_INVALID'],
    [{ buffer: new ArrayBuffer(0) }, 'MEMORY_INVALID'],
    [{ buffer: new Uint8Array(16) }, 'MEMORY_INVALID'],
    [{ get buffer() { throw new Error('buffer getter boom'); } }, 'MEMORY_INVALID'],
  ];
  for (const [memory, code] of badMemories) {
    expectError(() => createFontShaperAuthority({ fontExports: base.funcsOnly, memory }), FONT_AUTHORITY_ERROR[code]);
  }
  expectError(() => createFontShaperAuthority({ fontExports: base.funcsOnly, memory: { get buffer() { throw new Error('buffer boom'); } } }), FONT_AUTHORITY_ERROR.MEMORY_INVALID, (error) => {
    assert.equal(error.reason, 'buffer-getter');
  });

  // exports.memory getter throws
  const throwingExportMem = { ...base.funcsOnly };
  Object.defineProperty(throwingExportMem, 'memory', { enumerable: true, get() { throw new Error('mem getter'); } });
  expectError(() => createFontShaperAuthority(throwingExportMem), FONT_AUTHORITY_ERROR.MEMORY_INVALID, (error) => {
    assert.equal(error.reason, 'exports-memory-getter');
  });

  // a required export getter throws
  const throwingFn = { ...base.funcsOnly, memory: base.memory };
  Object.defineProperty(throwingFn, 'fs_advance_of', { enumerable: true, get() { throw new Error('fn getter'); } });
  expectError(() => createFontShaperAuthority(throwingFn), FONT_AUTHORITY_ERROR.INVALID_EXPORTS, (error) => {
    assert.equal(error.exportName, 'fs_advance_of');
  });

  // options getter throws
  const throwingOptions = {
    get fontExports() { throw new Error('option getter'); },
  };
  expectError(() => createFontShaperAuthority(throwingOptions), FONT_AUTHORITY_ERROR.INVALID_OPTIONS, (error) => {
    assert.equal(error.key, 'fontExports');
  });

  // wrapper memory getter throws
  expectError(() => createFontShaperAuthority({
    fontExports: {
      exports: base.funcsOnly,
      get memory() { throw new Error('wrapper memory getter'); },
    },
  }), FONT_AUTHORITY_ERROR.MEMORY_INVALID, (error) => {
    assert.equal(error.reason, 'wrapper-memory-getter');
  });
});

// ---------------------------------------------------------------------------
// Unified-core ABI / capability validation
// ---------------------------------------------------------------------------

test('unified core: valid probes/capabilities accepted in all aliases', () => {
  const variants = [
    () => {
      const mock = createMockCore();
      return createFontShaperAuthority(unifiedExports(mock.exports, { caps: 0x7e }));
    },
    () => {
      const mock = createMockCore();
      const un = unifiedExports(mock.funcsOnly, { caps: 0x7e });
      return createFontShaperAuthority({ fontCore: { exports: un, memory: mock.memory, capabilities: 0x7e } });
    },
    () => {
      const mock = createMockCore();
      const un = unifiedExports(mock.funcsOnly, { caps: 0x7e });
      return createFontShaperAuthority({ core: { exports: un, memory: mock.memory, capabilities: { mask: 0x7e } } });
    },
    () => {
      const mock = createMockCore();
      const un = unifiedExports(mock.funcsOnly, { caps: 0x30 });
      return createFontShaperAuthority({ unifiedCore: { exports: un, memory: mock.memory, capabilities: 0x30 } });
    },
    () => {
      const mock = createMockCore();
      const un = unifiedExports(mock.funcsOnly, { caps: 0x7e });
      return createFontShaperAuthority({ exports: un, memory: mock.memory, capabilities: 0x7e });
    },
    () => {
      const mock = createMockCore();
      const un = unifiedExports(mock.exports, {
        caps: 0x7e,
        extra: { air_layout_session_new: () => 0, air_style_abi_version: () => 1, air_render_abi_version: () => 3 },
      });
      return createFontShaperAuthority(un);
    },
    () => {
      const mock = createMockCore();
      const un = unifiedExports(mock.funcsOnly, { caps: 0x7e });
      return createFontShaperAuthority({ core: un, memory: mock.memory, capabilities: { mask: 0x7e } });
    },
  ];
  for (const make of variants) {
    const authority = make();
    assert.equal(authority.mode, 'unified-core');
    assert.equal(authority.coreAbiVersion, 1);
    assert.equal(authority.getCapabilities().unifiedCore, true);
    assert.ok((authority.capabilities & 0x10) !== 0);
    authority.parseFace(Uint8Array.from([1, 2, 3]), { fontSizePx: 20 });
    assert.equal(authority.unitsPerEm(), 1000);
    assert.equal(authority.getAdvance(65), 9.5);
  }

  // Standalone mock without probes is not unified-core.
  const plain = createMockCore();
  const standalone = createFontShaperAuthority({ fontExports: plain.funcsOnly, memory: plain.memory });
  assert.equal(standalone.mode, 'standalone');
  assert.equal(standalone.getCapabilities().unifiedCore, false);
  assert.equal(standalone.capabilities, null);
  assert.equal(standalone.coreAbiVersion, null);
  const shape = standalone.getCapabilities();
  assert.equal(shape.namespace, 'font');
  assert.equal(shape.injected, true);
  assert.equal(shape.abiVersion, 1);
  assert.equal(shape.metricAlgoVersion, 1);
  assert.deepEqual(shape.requiredExports, FONT_AUTHORITY_REQUIRED_EXPORTS);
  assert.deepEqual(standalone.describe(), shape);
});

test('unified core: missing probes and capability/version mismatches fail closed', () => {
  const mock = createMockCore();
  const base = mock.funcsOnly;

  const missingBoth = createMockCore();
  expectError(() => createFontShaperAuthority({ core: { exports: missingBoth.funcsOnly, memory: missingBoth.memory } }), FONT_AUTHORITY_ERROR.CORE_PROBES_MISSING, (error) => {
    assert.deepEqual(error.missing, ['air_core_abi_version', 'air_core_capabilities']);
    assert.equal(error.explicitCore, true);
  });

  const noCaps = createMockCore();
  expectError(() => createFontShaperAuthority({ exports: { ...noCaps.funcsOnly, air_core_abi_version: () => 1 }, memory: noCaps.memory }), FONT_AUTHORITY_ERROR.CORE_PROBES_MISSING, (error) => {
    assert.deepEqual(error.missing, ['air_core_capabilities']);
  });

  const noAbi = createMockCore();
  expectError(() => createFontShaperAuthority({ exports: { ...noAbi.funcsOnly, air_core_capabilities: () => 0x7e }, memory: noAbi.memory }), FONT_AUTHORITY_ERROR.CORE_PROBES_MISSING, (error) => {
    assert.deepEqual(error.missing, ['air_core_abi_version']);
  });

  for (const prefix of ['air_layout_x', 'air_style_x', 'air_render_x', 'air_core_x']) {
    const other = createMockCore();
    expectError(() => createFontShaperAuthority({ exports: { ...other.funcsOnly, [prefix]: () => 0 }, memory: other.memory }), FONT_AUTHORITY_ERROR.CORE_PROBES_MISSING);
  }

  const capsWithoutProbes = createMockCore();
  expectError(() => createFontShaperAuthority({ fontExports: capsWithoutProbes.funcsOnly, memory: capsWithoutProbes.memory, capabilities: 0x7e }), FONT_AUTHORITY_ERROR.CORE_PROBES_MISSING);

  for (const abi of [6, 0, '1', 1.5, Number.NaN, null]) {
    const m = createMockCore();
    expectError(() => createFontShaperAuthority(unifiedExports(m.exports, { abi })), FONT_AUTHORITY_ERROR.CORE_ABI_VERSION_MISMATCH, (error) => {
      assert.equal(error.expected, 3);
      assert.deepEqual([...error.details.supported], [1, 2, 3, 4, 5]);
    });
  }
  // M256: core ABI v3 (known mask 0x1ffe incl. CAP_ARENA_HANDOFF) is accepted
  // through the shared font-core-adapter kernel; ABI 1/2 remain accepted.
  {
    const m = createMockCore();
    const v3 = createFontShaperAuthority(unifiedExports(m.exports, { abi: 3, caps: 0x1ffe }));
    assert.equal(v3.coreAbiVersion, 3);
    assert.equal(v3.capabilities, 0x1ffe);
    v3.dispose();
    const v2 = createFontShaperAuthority(unifiedExports(m.exports, { abi: 2, caps: 0xffe }));
    assert.equal(v2.coreAbiVersion, 2);
    assert.equal(v2.capabilities, 0xffe);
    v2.dispose();
  }
  // M376: core ABI v4 (known mask 0x7ffe) is accepted; v3 keeps rejecting
  // bits above 0x1ffe and v4 rejects bits above 0x7ffe.
  {
    const m = createMockCore();
    const v4 = createFontShaperAuthority(unifiedExports(m.exports, { abi: 4, caps: 0x7ffe }));
    assert.equal(v4.coreAbiVersion, 4);
    assert.equal(v4.capabilities, 0x7ffe);
    v4.dispose();
    expectError(
      () => createFontShaperAuthority(unifiedExports(m.exports, { abi: 3, caps: 0x7ffe })),
      FONT_AUTHORITY_ERROR.CAPABILITIES_INVALID,
      (error) => error.reason === 'unknown-bits' && error.unknownBits === 0x6000,
    );
    expectError(
      () => createFontShaperAuthority(unifiedExports(m.exports, { abi: 4, caps: 0xfffe })),
      FONT_AUTHORITY_ERROR.CAPABILITIES_INVALID,
      (error) => error.reason === 'unknown-bits' && error.unknownBits === 0x8000,
    );
  }
  // M444/M456: core ABI v5 (known mask 0x3fffffe) is accepted; v4 rejects bits
  // above 0x7ffe and v5 rejects bits above 0x3fffffe.
  {
    const m = createMockCore();
    const v5 = createFontShaperAuthority(unifiedExports(m.exports, { abi: 5, caps: 0x3fffffe }));
    assert.equal(v5.coreAbiVersion, 5);
    assert.equal(v5.capabilities, 0x3fffffe);
    v5.dispose();
    expectError(
      () => createFontShaperAuthority(unifiedExports(m.exports, { abi: 4, caps: 0xfffffe })),
      FONT_AUTHORITY_ERROR.CAPABILITIES_INVALID,
      (error) => error.reason === 'unknown-bits' && error.unknownBits === 0xff8000,
    );
    expectError(
      () => createFontShaperAuthority(unifiedExports(m.exports, { abi: 5, caps: 0x7fffffe })),
      FONT_AUTHORITY_ERROR.CAPABILITIES_INVALID,
      (error) => error.reason === 'unknown-bits' && error.unknownBits === 0x4000000,
    );
  }
  {
    const m = createMockCore();
    expectError(() => createFontShaperAuthority(unifiedExports(m.exports, { abiFn: () => { throw new Error('abi boom'); } })), FONT_AUTHORITY_ERROR.CORE_PROBE_FAILED, (error) => {
      assert.equal(error.probe, 'air_core_abi_version');
      assert.ok(error.cause instanceof Error);
    });
    expectError(() => createFontShaperAuthority(unifiedExports(m.exports, { capsFn: () => { throw new Error('caps boom'); } })), FONT_AUTHORITY_ERROR.CORE_PROBE_FAILED, (error) => {
      assert.equal(error.probe, 'air_core_capabilities');
    });
  }

  const invalidMasks = [
    -1,
    0x100000000,
    1.5,
    '126',
    Number.NaN,
    0x7f, // reserved bit 0
    0x10fe, // unknown bit 12
    0x1ff,
  ];
  for (const caps of invalidMasks) {
    const m = createMockCore();
    expectError(() => createFontShaperAuthority(unifiedExports(m.exports, { caps })), FONT_AUTHORITY_ERROR.CAPABILITIES_INVALID);
  }
  for (const caps of [0x6e, 0x00, 0x2e, 0x0e, 0x2e]) {
    const m = createMockCore();
    expectError(() => createFontShaperAuthority(unifiedExports(m.exports, { caps })), FONT_AUTHORITY_ERROR.CAPABILITY_MISSING, (error) => {
      assert.equal(error.requiredBit, AIR_CORE_CAPABILITY.FONT);
      assert.equal(error.namespace, 'font');
    });
  }

  // Wrapper capability masks must be valid and agree with the export probe.
  {
    const m = createMockCore();
    const un = unifiedExports(m.funcsOnly, { caps: 0x7e });
    expectError(() => createFontShaperAuthority({ core: { exports: un, memory: m.memory, capabilities: 0x6e } }), FONT_AUTHORITY_ERROR.CAPABILITY_MISSING);
    expectError(() => createFontShaperAuthority({ core: { exports: un, memory: m.memory, capabilities: 0x7f } }), FONT_AUTHORITY_ERROR.CAPABILITIES_INVALID);
    expectError(() => createFontShaperAuthority({ core: { exports: un, memory: m.memory, capabilities: 0x30 } }), FONT_AUTHORITY_ERROR.CAPABILITIES_INVALID, (error) => {
      assert.equal(error.expected, 0x7e);
      assert.equal(error.actual, 0x30);
    });
    expectError(() => createFontShaperAuthority({ core: { exports: un, memory: m.memory, capabilities: '0x7e' } }), FONT_AUTHORITY_ERROR.CAPABILITIES_INVALID);
    expectError(() => createFontShaperAuthority({ core: { exports: un, memory: m.memory, capabilities: { mask: 'x' } } }), FONT_AUTHORITY_ERROR.CAPABILITIES_INVALID);
    expectError(() => createFontShaperAuthority({ exports: un, memory: m.memory, capabilities: 0x7e, airCoreCapabilities: 0x30 }), FONT_AUTHORITY_ERROR.CAPABILITIES_INVALID, (error) => {
      assert.equal(error.expected, 0x7e);
      assert.equal(error.actual, 0x30);
    });
  }
});

test('unified core: wrapper capabilities getter throwing fails closed', () => {
  const m = createMockCore();
  const un = unifiedExports(m.funcsOnly, { caps: 0x7e });
  const wrapper = { exports: un, memory: m.memory };
  Object.defineProperty(wrapper, 'capabilities', { enumerable: true, get() { throw new Error('caps getter'); } });
  expectError(() => createFontShaperAuthority({ core: wrapper }), FONT_AUTHORITY_ERROR.CAPABILITIES_INVALID, (error) => {
    assert.equal(error.source, 'core.capabilities');
  });

  // raw exports with core probes whose getter throws
  const probeGetters = { ...m.funcsOnly, memory: m.memory };
  Object.defineProperty(probeGetters, 'air_core_abi_version', { enumerable: true, get() { throw new Error('probe getter'); } });
  expectError(() => createFontShaperAuthority(probeGetters), FONT_AUTHORITY_ERROR.INVALID_EXPORTS, (error) => {
    assert.equal(error.exportName, 'air_core_abi_version');
  });
});

// ---------------------------------------------------------------------------
// Legacy font-asset mapping with mock values
// ---------------------------------------------------------------------------

test('mock: toFontAssetMetrics applies abs/rounding semantics and negative lineGap', () => {
  const mock = createMockCore({ ascenderPx: -15, descenderPx: 5, lineHeightPx: 18, fontSizePx: 24, unitsPerEm: 1000, fontHash: 0x89abcdef });
  const authority = createFontShaperAuthority({ exports: mock.exports });
  authority.parseFace(Uint8Array.from([1, 2, 3]), { faceIndex: 5, fontSizePx: 24 });
  const mapped = authority.toFontAssetMetrics();
  assert.equal(mapped.unitsPerEm, 1000);
  assert.equal(mapped.fontSizePx, 24);
  assert.equal(mapped.ascent, 15);
  assert.equal(mapped.descent, 5);
  assert.equal(mapped.ascentPx, 15);
  assert.equal(mapped.descentPx, 5);
  assert.equal(mapped.descenderPxSigned, 5);
  closeTo(mapped.lineGap, -2);
  assert.equal(mapped.lineGapUnits, Math.round(-2 * 1000 / 24));
  assert.equal(mapped.ascenderUnits, Math.round(15 * 1000 / 24));
  assert.equal(mapped.descenderUnits, Math.round(-5 * 1000 / 24));
  assert.equal(mapped.xHeight, null);
  assert.equal(mapped.hasXHeight, false);
  assert.equal(mapped.faceIndex, 5);
  assert.equal(mapped.fontHash, 0x89abcdef);
  assert.equal(mapped.advanceMode, 1);
  assert.equal(mapped.metricAlgoVersion, FONT_AUTHORITY_METRIC_ALGO_VERSION);
  assert.equal(mapped.source, 'font-shaper-authority');

  const provider = authority.toMetricsProvider();
  assert.equal(provider.getAdvance({ sizePx: 24 }, 65), 9.5);
  assert.equal(provider.getMetrics({ sizePx: 24 }).faceIndex, 5);
  expectError(() => provider.getAdvance({ sizePx: 12 }, 65), FONT_AUTHORITY_ERROR.SIZE_MISMATCH);

  // Legacy mapping is exported as a documented correspondence table.
  assert.equal(FONT_ASSET_METRICS_MAPPING.xHeight.includes('null'), true);
  assert.equal(FONT_ASSET_METRICS_MAPPING.advanceMode.includes('1'), true);
});

test('mock: public FontShaperAuthority constructor accepts a binding and rejects empty options', () => {
  const mock = createMockCore();
  const authority = new FontShaperAuthority(mock.exports);
  assert.ok(isFontShaperAuthority(authority));
  authority.parseFace(Uint8Array.from([1]), { fontSizePx: 16 });
  assert.equal(authority.unitsPerEm(), 1000);
  expectError(() => new FontShaperAuthority({}), FONT_AUTHORITY_ERROR.INVALID_SOURCE);
  expectError(() => new FontShaperAuthority(undefined), FONT_AUTHORITY_ERROR.INVALID_OPTIONS);
});

// ---------------------------------------------------------------------------
// Shared engine coordination and memory-aliased caller buffers
// ---------------------------------------------------------------------------

test('shared engine: authorities on one injected memory fail closed instead of cross-reading', () => {
  const real = freshExports();
  const a = createFontShaperAuthority(real);
  const b = createFontShaperAuthority(real);

  const ma = a.parseFace(MINIMAL_TTF, { fontSizePx: 20 });
  assert.equal(ma.ascenderPx, 16);
  assert.equal(a.getMetrics().ascenderPx, 16);
  const mb = b.parseFace(MINIMAL_TTF, { fontSizePx: 40 });
  assert.equal(mb.ascenderPx, 32);

  // A still believes it parsed 20px while the shared native engine holds B's 40px face.
  expectError(() => a.getMetrics(), FONT_AUTHORITY_ERROR.ENGINE_STATE_CONFLICT, (error) => {
    assert.equal(error.operation, 'getMetrics');
    assert.equal(error.reason, 'shared-engine-owner-changed');
    assert.equal(error.fontSizePx, 20);
    assert.equal(error.faceIndex, 0);
  });
  assert.equal(a.hasFace, false);
  expectError(() => a.getAdvance(65), FONT_AUTHORITY_ERROR.NO_FACE);

  // The current owner still reads its own 40px metrics.
  assert.equal(b.getMetrics().ascenderPx, 32);
  assert.equal(b.getAdvance(65), 24);

  // Re-parsing hands ownership back; the previous owner then fails closed.
  const ma2 = a.parseFace(MINIMAL_TTF, { fontSizePx: 20 });
  assert.equal(ma2.ascenderPx, 16);
  assert.equal(a.getAdvance(65), 12);
  expectError(() => b.ascenderPx(), FONT_AUTHORITY_ERROR.ENGINE_STATE_CONFLICT, (error) => {
    assert.equal(error.operation, 'ascenderPx');
    assert.equal(error.reason, 'shared-engine-owner-changed');
    assert.equal(error.fontSizePx, 40);
  });
  assert.equal(b.hasFace, false);

  // A failed parse by another authority also invalidates the prior owner.
  const c = createFontShaperAuthority(real);
  const d = createFontShaperAuthority(real);
  c.parseFace(MINIMAL_TTF, { fontSizePx: 20 });
  expectError(() => d.parseFace(new Uint8Array([1, 2, 3, 4]), { fontSizePx: 20 }), FONT_AUTHORITY_ERROR.FACE_PARSE_FAILED);
  expectError(() => c.unitsPerEm(), FONT_AUTHORITY_ERROR.ENGINE_STATE_CONFLICT, (error) => {
    assert.equal(error.operation, 'unitsPerEm');
    assert.equal(error.reason, 'shared-engine-owner-changed');
  });
  assert.equal(c.hasFace, false);
});

test('shared engine: raw fs_parse_face and legacy AirFontShaper switches fail closed', () => {
  const real = freshExports();
  const authority = createFontShaperAuthority(real);
  authority.parseFace(MINIMAL_TTF, { fontSizePx: 20 });

  const legacy = createFontShaper({ exports: real });
  legacy.openFace(MINIMAL_TTF, { fontSizePx: 40 });
  expectError(() => authority.getMetrics(), FONT_AUTHORITY_ERROR.ENGINE_STATE_CONFLICT, (error) => {
    assert.equal(error.operation, 'getMetrics');
    assert.equal(error.reason, 'native-state-changed');
    assert.equal(error.expected.fontHash, error.actual.fontHash);
    assert.equal(error.expected.ascenderRaw, 16);
    assert.equal(error.actual.ascenderRaw, 32);
  });
  assert.equal(authority.hasFace, false);
  const recovered = authority.parseFace(MINIMAL_TTF, { fontSizePx: 20 });
  assert.equal(recovered.ascenderPx, 16);

  // Raw direct fs_parse_face of a different font changes the native hash.
  const otherTtf = buildCustomTtf({ unitsPerEm: 2048, ascender: 1600, descender: -400, charAdvances: { A: 600 } });
  const real2 = freshExports();
  const a2 = createFontShaperAuthority(real2);
  a2.parseFace(MINIMAL_TTF, { fontSizePx: 20 });
  const ptr = real2.fs_input_ensure_capacity(otherTtf.byteLength);
  new Uint8Array(real2.memory.buffer, ptr, otherTtf.byteLength).set(otherTtf);
  assert.equal(real2.fs_parse_face(0, 20), 0);
  expectError(() => a2.getAdvance(65), FONT_AUTHORITY_ERROR.ENGINE_STATE_CONFLICT, (error) => {
    assert.equal(error.operation, 'getAdvance');
    assert.equal(error.reason, 'native-state-changed');
    assert.notEqual(error.expected.fontHash, error.actual.fontHash);
  });
  assert.equal(a2.hasFace, false);
});

test('memory aliasing: font bytes view into shared memory survives ensure_capacity growth', () => {
  const mock = createMockCore({ growOnEnsure: true });
  const authority = createFontShaperAuthority(mock.exports);
  const initialBytes = mock.memory.buffer.byteLength;
  const source = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const aliased = new Uint8Array(mock.memory.buffer, 4096, source.length);
  aliased.set(source);

  const m = authority.parseFace(aliased, { fontSizePx: 20 });
  assert.ok(mock.memory.buffer.byteLength > initialBytes);
  assert.equal(aliased.length, 0, 'source view detached by memory.grow');
  assert.deepEqual(Array.from(mock.state.parsed.bytes), Array.from(source));
  assert.equal(m.unitsPerEm, 1000);
  assert.equal(m.fontSizePx, 20);
  assert.equal(authority.getAdvance(65), 9.5);

  // Detached sources fail with a typed error instead of a raw TypeError.
  const buffer = new ArrayBuffer(16);
  const view = new Uint8Array(buffer);
  view.set([1, 2, 3]);
  buffer.transfer();
  expectError(() => authority.parseFace(view, { fontSizePx: 20 }), FONT_AUTHORITY_ERROR.INVALID_FONT_BYTES, (error) => {
    assert.equal(error.reason, 'unreadable-buffer');
  });
  expectError(() => authority.parseFace(buffer, { fontSizePx: 20 }), FONT_AUTHORITY_ERROR.INVALID_FONT_BYTES, (error) => {
    assert.equal(error.reason, 'unreadable-buffer');
  });
});

test('memory aliasing: getAdvances rejects memory-aliased output and wraps write failures', () => {
  const mock = createMockCore({ growOnEnsure: true });
  const authority = createFontShaperAuthority(mock.exports);
  authority.parseFace(Uint8Array.from([1, 2, 3]), { fontSizePx: 20 });

  const aliasedOut = new Float32Array(mock.memory.buffer, 4096, 2);
  expectError(() => authority.getAdvances([65, 86], aliasedOut), FONT_AUTHORITY_ERROR.INVALID_OUTPUT, (error) => {
    assert.equal(error.reason, 'memory-aliased-output');
    assert.equal(error.length, 2);
    assert.equal(error.byteOffset, 4096);
  });

  const out = new Float32Array(2);
  assert.equal(authority.getAdvances([65, 86], out), out);
  assert.deepEqual(Array.from(out), [9.5, 10.25]);

  const target = new Float32Array(2);
  const hostile = createMockCore({
    overrides: {
      fs_fill_advances: (count) => {
        target.buffer.transfer();
        return count;
      },
    },
  });
  const hostileAuthority = createFontShaperAuthority(hostile.exports);
  hostileAuthority.parseFace(Uint8Array.from([1]), { fontSizePx: 20 });
  expectError(() => hostileAuthority.getAdvances([65, 86], target), FONT_AUTHORITY_ERROR.INVALID_OUTPUT, (error) => {
    assert.equal(error.reason, 'output-write-failed');
    assert.ok(error.cause instanceof Error);
  });
});
