import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { loadFontShaper } from '../../src/font-shaper-rs/index.mjs';
import { encodeRfa1, readHheaVerticalUnits, fnv1a32Bytes, RFA1_HEADER_BYTES } from './rfa1-encoder.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_AUDIT_ROOT = path.resolve(MODULE_DIR, '..', '..');
export const DEFAULT_WASM_PATH = path.join(DEFAULT_AUDIT_ROOT, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');
export const DEFAULT_FONT_BAKE_MANIFEST_PATH = path.join(DEFAULT_AUDIT_ROOT, 'reports', 'font-bake', 'font-bake-manifest.json');

export const RFA1_KERN_SCOPES = Object.freeze(['ascii-only', 'ascii+common', 'top-n', 'all']);
export const DEFAULT_KERN_SCOPE = 'ascii+common';
export const DEFAULT_KERN_TOP_N = 512;
export const ASCII_PRINTABLE_START = 0x20;
export const ASCII_PRINTABLE_END = 0x7e;
export const CJK_COMMON_START = 0x4e00;
export const CJK_COMMON_END = 0x9fff;

const MAX_CODE_POINT = 0x10ffff;

function assertCodePoint(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > MAX_CODE_POINT) {
    throw new RangeError(`${label} must be an integer code point in [0, 0x10FFFF], got ${value}`);
  }
  if (value >= 0xd800 && value <= 0xdfff) {
    throw new RangeError(`${label}: surrogate code point U+${value.toString(16).toUpperCase()} (0x${value.toString(16)}) is not a valid character`);
  }
  return value;
}

function parseIntToken(raw) {
  const s = String(raw).trim();
  if (/^0x[0-9a-f]+$/i.test(s)) return parseInt(s.slice(2), 16);
  if (/^u\+[0-9a-f]+$/i.test(s)) return parseInt(s.slice(2), 16);
  if (/^\d+$/.test(s)) return Number(s);
  return null;
}

function expandRange(startRaw, endRaw, label) {
  const start = typeof startRaw === 'string' ? parseIntToken(startRaw) : startRaw;
  const end = typeof endRaw === 'string' ? parseIntToken(endRaw) : endRaw;
  if (start === null || end === null) throw new RangeError(`${label}: invalid range bounds ${startRaw}..${endRaw}`);
  assertCodePoint(start, `${label} start`);
  assertCodePoint(end, `${label} end`);
  if (start <= 0xdfff && end >= 0xd800) {
    throw new RangeError(`${label}: range ${start}..${end} overlaps surrogate code points U+D800..U+DFFF (not valid characters)`);
  }
  if (end < start) throw new RangeError(`${label}: range end ${end} < start ${start}`);
  if (end - start + 1 > MAX_CODE_POINT + 1) throw new RangeError(`${label}: range too large`);
  const out = [];
  for (let cp = start; cp <= end; cp += 1) out.push(cp);
  return out;
}

export function parseCodePointsSpec(spec) {
  if (spec == null) return [];
  if (typeof spec !== 'string') return collectCodePointsInput(spec);
  const text = spec.trim();
  if (!text) return [];
  const out = [];
  // Numeric range operand: decimal / 0x hex / U+ hex.
  const operandRe = /^(?:0x[0-9a-f]+|u\+[0-9a-f]+|\d+)$/i;
  const isOperator = (tok) => tok === '..' || tok === '-' || tok === '~';
  // Tokenize: keep numbers intact; operators and '.' are single tokens so a
  // malformed range ('65..67..69', '65..', '..65') can never be silently
  // re-interpreted as literal characters.
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/[\s,;]/.test(ch)) { i += 1; continue; }
    if (text.startsWith('..', i)) { tokens.push('..'); i += 2; continue; }
    if (ch === '-' || ch === '~') { tokens.push(ch); i += 1; continue; }
    if (ch === '.') { tokens.push('.'); i += 1; continue; }
    const rest = text.slice(i);
    const numM = rest.match(/^(?:0x[0-9a-f]+|u\+[0-9a-f]+|\d+)/i);
    if (numM) { tokens.push(numM[0]); i += numM[0].length; continue; }
    // One token per code point, not per UTF-16 code unit: a bare astral
    // literal must keep its full surrogate pair (lone halves are not
    // characters and the range state machine below rejects them).
    const cp = text.codePointAt(i);
    const chunk = cp > 0xffff ? text.slice(i, i + 2) : ch;
    tokens.push(chunk);
    i += chunk.length;
  }
  let pending = null;
  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t];
    if (tok === '.') {
      throw new RangeError(`codePoints spec: malformed token "${tok}" (did you mean ".." for a range?)`);
    }
    if (isOperator(tok)) {
      if (pending === null || pending.operator !== null) {
        throw new RangeError(`codePoints spec: dangling range operator "${tok}" without a start bound`);
      }
      pending.operator = tok;
      continue;
    }
    if (!operandRe.test(tok)) {
      if (pending !== null && pending.operator !== null) {
        throw new RangeError('codePoints spec: range is missing its end bound');
      }
      if (pending !== null) { out.push(pending.value); pending = null; }
      // A single literal character operand (e.g. 'A', '中', or one astral
      // character tokenized as a full code point). A two-code-unit token
      // that is not a valid surrogate pair is a lone surrogate and is
      // refused rather than baked as an unmapped slot.
      const cp = tok.codePointAt(0);
      if (cp >= 0xd800 && cp <= 0xdfff) {
        throw new RangeError(`codePoints spec: lone surrogate U+${cp.toString(16).toUpperCase()} is not a valid character`);
      }
      out.push(cp);
      continue;
    }
    const value = parseIntToken(tok);
    assertCodePoint(value, 'codePoints spec');
    if (pending === null) {
      pending = { value, operator: null };
      continue;
    }
    if (pending.operator !== null) {
      out.push(...expandRange(pending.value, value, 'codePoints spec'));
      pending = null;
      continue;
    }
    out.push(pending.value);
    pending = { value, operator: null };
  }
  if (pending !== null) {
    if (pending.operator !== null) {
      throw new RangeError('codePoints spec: range is missing its end bound');
    }
    out.push(pending.value);
  }
  return Array.from(new Set(out)).sort((a, b) => a - b);
}

export function collectCodePointsInput(input, label = 'codePoints') {
  if (input == null) return [];
  const out = [];
  const pushValue = (item) => {
    if (typeof item === 'number') {
      out.push(assertCodePoint(item, label));
      return;
    }
    if (typeof item === 'string') {
      const trimmed = item.trim();
      const num = parseIntToken(trimmed);
      if (num !== null) {
        out.push(assertCodePoint(num, label));
        return;
      }
      const chars = Array.from(item);
      if (chars.length === 0) return;
      if (chars.length !== 1) throw new RangeError(`${label}: string item "${item}" must be a single character or code point number`);
      out.push(assertCodePoint(chars[0].codePointAt(0), label));
      return;
    }
    if (item && typeof item === 'object') {
      const start = item.start !== undefined ? item.start : item.startCodePoint;
      const end = item.end !== undefined ? item.end : item.endCodePoint;
      if (start !== undefined && end !== undefined) {
        out.push(...expandRange(start, end, label));
        return;
      }
      if (item.codePoint !== undefined) {
        out.push(assertCodePoint(item.codePoint, label));
        return;
      }
    }
    if (Array.isArray(item) && item.length === 2) {
      out.push(...expandRange(item[0], item[1], label));
      return;
    }
    throw new TypeError(`${label}: unsupported code point item ${String(item)}`);
  };

  if (typeof input === 'string') {
    for (const ch of input) out.push(assertCodePoint(ch.codePointAt(0), label));
  } else if (Array.isArray(input)) {
    const allNumbers = input.every((x) => typeof x === 'number');
    if (allNumbers) {
      for (const n of input) out.push(assertCodePoint(n, label));
    } else {
      for (const item of input) pushValue(item);
    }
  } else if (ArrayBuffer.isView(input) && !(input instanceof DataView)) {
    for (let i = 0; i < input.length; i += 1) out.push(assertCodePoint(Number(input[i]), label));
  } else if (typeof input[Symbol.iterator] === 'function') {
    for (const item of input) pushValue(item);
  } else if (input && typeof input === 'object') {
    pushValue(input);
  } else {
    throw new TypeError(`${label} must be an array, typed array, string, or iterable of code points/ranges`);
  }
  return out;
}

export function extractCodePointsFromJson(json, sourceLabel = 'json') {
  if (Array.isArray(json)) return collectCodePointsInput(json, sourceLabel);
  if (json && typeof json === 'object') {
    if (json.charset && Array.isArray(json.charset.codePoints)) {
      return collectCodePointsInput(json.charset.codePoints, `${sourceLabel}.charset.codePoints`);
    }
    if (Array.isArray(json.codePoints) || (json.codePoints && typeof json.codePoints.length === 'number')) {
      return collectCodePointsInput(json.codePoints, `${sourceLabel}.codePoints`);
    }
    if (json.ranges) return collectCodePointsInput(json.ranges, `${sourceLabel}.ranges`);
    if (typeof json.characters === 'string') return collectCodePointsInput(json.characters, `${sourceLabel}.characters`);
    if (typeof json.text === 'string') return collectCodePointsInput(json.text, `${sourceLabel}.text`);
    if (json.charset && typeof json.charset.han === 'object' && json.charset.han && typeof json.charset.han.characters === 'string') {
      return collectCodePointsInput(json.charset.han.characters, `${sourceLabel}.charset.han.characters`);
    }
  }
  throw new RangeError(`${sourceLabel}: JSON does not contain codePoints (array / {codePoints} / M56 manifest charset.codePoints) or characters text`);
}

export function readCodePointsFromFile(filePath) {
  const resolved = path.resolve(String(filePath));
  const raw = fs.readFileSync(resolved, 'utf8');
  const trimmed = raw.trim();
  if (resolved.toLowerCase().endsWith('.json') || trimmed.startsWith('[') || trimmed.startsWith('{')) {
    const json = JSON.parse(raw);
    return extractCodePointsFromJson(json, resolved);
  }
  return collectCodePointsInput(trimmed, resolved);
}

export function normalizeCodePointSet(options = {}) {
  const set = new Set();
  const addAll = (list) => {
    for (const cp of list) set.add(cp);
  };

  if (options.ranges) addAll(collectCodePointsInput(options.ranges, 'ranges'));
  if (options.hanRanges) addAll(collectCodePointsInput(options.hanRanges, 'hanRanges'));
  if (options.includeCjk === true || options.cjk === true) {
    addAll(expandRange(CJK_COMMON_START, CJK_COMMON_END, 'cjk'));
  }

  const fromFiles = options.codePointsFrom ?? options.codepointsFrom;
  if (fromFiles != null) {
    const list = Array.isArray(fromFiles) ? fromFiles : [fromFiles];
    for (const f of list) addAll(readCodePointsFromFile(f));
  }

  if (options.codePoints != null) {
    addAll(collectCodePointsInput(options.codePoints, 'codePoints'));
    if (options.appendToDefaultAscii === true) {
      addAll(expandRange(ASCII_PRINTABLE_START, ASCII_PRINTABLE_END, 'default ASCII'));
    }
  } else if (options.codepoints != null) {
    if (typeof options.codepoints === 'string') addAll(parseCodePointsSpec(options.codepoints));
    else addAll(collectCodePointsInput(options.codepoints, 'codepoints'));
    if (options.appendToDefaultAscii === true) {
      addAll(expandRange(ASCII_PRINTABLE_START, ASCII_PRINTABLE_END, 'default ASCII'));
    }
  } else if (set.size === 0) {
    addAll(expandRange(ASCII_PRINTABLE_START, ASCII_PRINTABLE_END, 'default ASCII'));
  } else if (options.appendToDefaultAscii === true) {
    addAll(expandRange(ASCII_PRINTABLE_START, ASCII_PRINTABLE_END, 'default ASCII'));
  }

  const sorted = Array.from(set).sort((a, b) => a - b);
  if (sorted.length === 0) throw new RangeError('codePoints resolved to an empty set');
  return sorted;
}

export function selectKernPool(codePoints, kernScope = DEFAULT_KERN_SCOPE, kernTopN = DEFAULT_KERN_TOP_N) {
  if (!RFA1_KERN_SCOPES.includes(kernScope)) {
    throw new RangeError(`kernScope must be one of ${RFA1_KERN_SCOPES.join(' | ')}, got ${kernScope}`);
  }
  if (!Number.isInteger(kernTopN) || kernTopN < 0 || kernTopN > 0x100000) {
    throw new RangeError(`kernTopN must be a non-negative integer, got ${kernTopN}`);
  }
  if (kernScope === 'ascii-only') {
    return codePoints.filter((cp) => cp >= ASCII_PRINTABLE_START && cp <= ASCII_PRINTABLE_END);
  }
  if (kernScope === 'all') return codePoints.slice();
  if (kernScope === 'top-n') return codePoints.slice(0, kernTopN);
  return codePoints.slice(0, kernTopN);
}

export function computeSha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function toUint8Bytes(input, label) {
  if (input == null) throw new TypeError(`${label} is required`);
  if (input instanceof Uint8Array) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && input instanceof SharedArrayBuffer)) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError(`${label} must be Uint8Array or ArrayBuffer`);
}

function decodeUtf16Be(bytes, start, byteLength) {
  let out = '';
  for (let i = 0; i + 1 < byteLength; i += 2) {
    out += String.fromCharCode((bytes[start + i] << 8) | bytes[start + i + 1]);
  }
  return out;
}

export function readFontFamilyName(fontBytes, faceIndex = 0) {
  const b = toUint8Bytes(fontBytes, 'fontBytes');
  try {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    if (b.byteLength < 12) return '';
    let base = 0;
    if (dv.getUint32(0, false) === 0x74746366) {
      if (faceIndex < 0 || faceIndex >= dv.getUint32(8, false)) return '';
      base = dv.getUint32(12 + faceIndex * 4, false);
    } else if (faceIndex !== 0) {
      return '';
    }
    const numTables = dv.getUint16(base + 4, false);
    for (let i = 0; i < numTables; i += 1) {
      const rec = base + 12 + i * 16;
      if (b[rec] !== 0x6e || b[rec + 1] !== 0x61 || b[rec + 2] !== 0x6d || b[rec + 3] !== 0x65) continue;
      const tOff = dv.getUint32(rec + 8, false);
      const count = dv.getUint16(tOff + 2, false);
      const strBase = tOff + dv.getUint16(tOff + 4, false);
      let best = '';
      let bestScore = -1;
      for (let r = 0; r < count; r += 1) {
        const nr = tOff + 6 + r * 12;
        const platform = dv.getUint16(nr, false);
        const encoding = dv.getUint16(nr + 2, false);
        const nameId = dv.getUint16(nr + 6, false);
        const length = dv.getUint16(nr + 8, false);
        const offset = dv.getUint16(nr + 10, false);
        if (nameId !== 16 && nameId !== 1) continue;
        const s = strBase + offset;
        if (s + length > b.byteLength) continue;
        let value = '';
        let score = 0;
        if (platform === 3 && (encoding === 1 || encoding === 10)) {
          value = decodeUtf16Be(b, s, length).replace(/\0+$/g, '');
          score = nameId === 16 ? 40 : 30;
        } else if (platform === 0) {
          value = decodeUtf16Be(b, s, length).replace(/\0+$/g, '');
          score = nameId === 16 ? 35 : 25;
        } else if (platform === 1 && encoding === 0) {
          value = Buffer.from(b.subarray(s, s + length)).toString('latin1').replace(/\0+$/g, '');
          score = nameId === 16 ? 20 : 10;
        }
        if (value && score > bestScore) {
          best = value;
          bestScore = score;
        }
      }
      return best;
    }
  } catch {
    return '';
  }
  return '';
}

async function getFontShaperForWasm(wasmInput) {
  if (!wasmInput) return loadFontShaper(fs.readFileSync(DEFAULT_WASM_PATH));
  return loadFontShaper(wasmInput);
}

export async function bakeRustFontAdvanceTable(options = {}) {
  if (options == null || typeof options !== 'object') throw new TypeError('bakeRustFontAdvanceTable options must be an object');
  if (options.fontBytes === undefined || options.fontBytes === null) {
    throw new TypeError('fontBytes is required (bakeRustFontAdvanceTable never bundles font files; read font bytes via CLI --font or pass them in)');
  }
  const fontBytes = toUint8Bytes(options.fontBytes, 'fontBytes');
  const faceIndex = options.faceIndex !== undefined ? Number(options.faceIndex) : 0;
  const fontSizePx = options.fontSizePx !== undefined ? Number(options.fontSizePx) : 16;
  if (!Number.isInteger(faceIndex) || faceIndex < 0 || faceIndex > 0xffffffff) {
    throw new RangeError(`faceIndex must be an integer in [0, 2^32-1], got ${options.faceIndex}`);
  }
  if (!Number.isFinite(fontSizePx) || fontSizePx < 0) {
    throw new RangeError(`fontSizePx must be a non-negative finite number, got ${options.fontSizePx}`);
  }

  const includeKerning = options.includeKerning !== undefined ? Boolean(options.includeKerning) : true;
  const kernScope = options.kernScope !== undefined ? options.kernScope : DEFAULT_KERN_SCOPE;
  const kernTopN = options.kernTopN !== undefined ? Number(options.kernTopN) : DEFAULT_KERN_TOP_N;
  if (includeKerning) selectKernPool([ASCII_PRINTABLE_START], kernScope, kernTopN);

  const letterSpacingInput = options.letterSpacing !== undefined ? options.letterSpacing : (options.letterSpacingPx !== undefined ? options.letterSpacingPx : 0);
  const letterSpacingPx = Number(letterSpacingInput);
  if (!Number.isFinite(letterSpacingPx)) throw new RangeError(`letterSpacing must be a finite number, got ${letterSpacingInput}`);

  const codePoints = normalizeCodePointSet(options);
  const kernPool = includeKerning ? selectKernPool(codePoints, kernScope, kernTopN) : [];

  // Binding honesty: the requested faceIndex must be the face the shaper
  // actually opened. The real FontShaper.openFont return value carries no
  // faceIndex (the live FontShaper#face state does), so accept either
  // source but require one of them; a shaper that cannot report the face
  // it opened cannot prove the binding and is refused. The fake-shaper
  // test seam (options.shaper) may instead declare trust via
  // options.trustShaperFaceIndex === true.
  const reportedFaceIndex = (value) => {
    if (value === undefined || value === null) return undefined;
    const n = Number(value);
    return Number.isInteger(n) && n >= 0 && n <= 0xffffffff ? n : undefined;
  };
  const checkReportedFaceIndex = (faceMeta, shaper) => {
    let reported = reportedFaceIndex(faceMeta && faceMeta.faceIndex);
    if (reported === undefined && shaper && shaper.face) {
      reported = reportedFaceIndex(shaper.face.faceIndex);
    }
    if (reported === undefined) {
      if (options.trustShaperFaceIndex === true) return faceIndex;
      throw new RangeError(`faceIndex mismatch: FontShaper did not report the opened faceIndex (requested ${faceIndex}); refusing to bake an unverifiable face binding`);
    }
    if (reported !== faceIndex) {
      throw new RangeError(`faceIndex mismatch: requested ${faceIndex} but FontShaper opened face ${reported}`);
    }
    return reported;
  };

  const tStart = performance.now();
  const shaper = options.shaper || (await getFontShaperForWasm(options.wasmBytes));
  const faceMeta = shaper.openFont(fontBytes, { faceIndex, fontSizePx });
  const computedFontHash = fnv1a32Bytes(fontBytes) >>> 0;
  if ((faceMeta.fontHash >>> 0) !== computedFontHash) {
    throw new RangeError(`fontHash mismatch: FontShaper reported 0x${(faceMeta.fontHash >>> 0).toString(16)} but fontBytes FNV-1a32 is 0x${computedFontHash.toString(16)} (refusing to bake a forged binding)`);
  }
  // Confirm the opened face before any advance/kern work or encoding:
  // a shaper bound to the wrong face must never produce a table.
  const confirmedFaceIndex = checkReportedFaceIndex(faceMeta, shaper);

  const tFaceDone = performance.now();
  const advs = shaper.getAdvances(codePoints);
  if (advs.length !== codePoints.length) {
    throw new RangeError(`getAdvances returned ${advs.length} advances for ${codePoints.length} code points (refusing to zero-fill missing slots)`);
  }
  const advanceF32 = new Float32Array(codePoints.length);
  advanceF32.set(advs);
  const tAdvanceDone = performance.now();

  let kernLeftU32 = new Uint32Array(0);
  let kernRightU32 = new Uint32Array(0);
  let kernF32 = new Float32Array(0);
  let kernQueries = 0;
  let kernPairsNonZero = 0;
  let kernMs = 0;

  if (includeKerning && kernPool.length > 0) {
    const p = kernPool.length;
    const leftTmp = new Uint32Array(p * p);
    const rightTmp = new Uint32Array(p * p);
    const valTmp = new Float32Array(p * p);
    const tKernStart = performance.now();
    let outIdx = 0;
    for (let i = 0; i < p; i += 1) {
      const l = kernPool[i];
      for (let j = 0; j < p; j += 1) {
        const r = kernPool[j];
        const kv = shaper.getKerning(l, r);
        kernQueries += 1;
        if (kv !== 0) {
          leftTmp[outIdx] = l;
          rightTmp[outIdx] = r;
          valTmp[outIdx] = kv === 0 ? 0 : kv;
          outIdx += 1;
        }
      }
    }
    kernMs = performance.now() - tKernStart;
    kernPairsNonZero = outIdx;
    kernLeftU32 = leftTmp.slice(0, outIdx);
    kernRightU32 = rightTmp.slice(0, outIdx);
    kernF32 = valTmp.slice(0, outIdx);
  }

  const kernPairs = new Array(kernPairsNonZero);
  for (let i = 0; i < kernPairsNonZero; i += 1) {
    kernPairs[i] = [kernLeftU32[i], kernRightU32[i], kernF32[i]];
  }

  const fontHash = faceMeta.fontHash >>> 0;
  const unitsPerEm = faceMeta.unitsPerEm >>> 0;
  const hhea = readHheaVerticalUnits(fontBytes, faceIndex);
  const lineGapPx = Math.fround(Math.fround(Math.fround(fontSizePx) * Math.fround(hhea.lineGapUnits)) / Math.fround(unitsPerEm));
  const glyph0AdvancePx = shaper.exports.fs_advance_of(0xd800);
  const tBeforeEncode = performance.now();

  const fontSha256 = computeSha256Hex(fontBytes);
  if (options.fontSha256 !== undefined && options.fontSha256 !== null && String(options.fontSha256).toLowerCase() !== fontSha256) {
    throw new RangeError('fontSha256 mismatch: supplied digest does not match the fontBytes SHA-256 (refusing to bake a forged binding)');
  }

  const bytes = encodeRfa1({
    faceIndex: confirmedFaceIndex,
    fontSizePx,
    unitsPerEm,
    ascentPx: faceMeta.ascenderPx,
    descentPx: faceMeta.descenderPx,
    lineGapPx,
    normalLineHeightPx: faceMeta.lineHeightPx,
    letterSpacingPx,
    glyph0AdvancePx,
    fontHash,
    fontSha256,
    codePoints,
    advances: advanceF32,
    kernPairs,
    includeKerning,
    fontBytes,
  });
  const tEnd = performance.now();

  const family = options.family !== undefined && options.family !== null
    ? String(options.family)
    : (options.fontFamily !== undefined && options.fontFamily !== null ? String(options.fontFamily) : readFontFamilyName(fontBytes, faceIndex));

  const mappedCodePointCount = countMappedFlags(bytes);

  const roundMs = (ms) => Math.round(ms * 1000) / 1000;
  const totalMs = roundMs(tEnd - tStart);
  const meta = {
    schema: 'audit.rfa1-meta/v1',
    format: 'RFA1',
    version: 1,
    extension: '.rfa1',
    model: 'per-codepoint advance + GPOS/kern pair adjustment (single face, glyph0 fallback, no GSUB liga)',
    fontFamily: family,
    family,
    faceIndex,
    fontSizePx: Math.fround(fontSizePx),
    unitsPerEm,
    fontHash,
    fontSha256,
    fontByteLength: fontBytes.byteLength,
    letterSpacingPx: Math.fround(letterSpacingPx),
    ascentPx: faceMeta.ascenderPx,
    descentPx: faceMeta.descenderPx,
    lineGapPx,
    normalLineHeightPx: faceMeta.lineHeightPx,
    glyph0AdvancePx,
    metrics: {
      ascentPx: faceMeta.ascenderPx,
      descentPx: faceMeta.descenderPx,
      lineGapPx,
      normalLineHeightPx: faceMeta.lineHeightPx,
      lineHeightPx: faceMeta.lineHeightPx,
      glyph0AdvancePx,
    },
    characterCount: codePoints.length,
    codePointCount: codePoints.length,
    advanceCount: codePoints.length,
    glyphCount: codePoints.length,
    mappedCodePointCount,
    unmappedCodePointCount: codePoints.length - mappedCodePointCount,
    includeKerning,
    hasKerning: kernPairsNonZero > 0,
    kernScope: includeKerning ? kernScope : 'disabled',
    kernPoolSize: kernPool.length,
    kernQueries,
    kernCandidatePairCount: kernPool.length * kernPool.length,
    kernPairCount: kernPairsNonZero,
    kernCount: kernPairsNonZero,
    fileByteLength: bytes.byteLength,
    byteLength: bytes.byteLength,
    bytes: bytes.byteLength,
    sizeKB: Math.round((bytes.byteLength / 1024) * 1000) / 1000,
    timing: {
      faceParseMs: roundMs(tFaceDone - tStart),
      advanceMs: roundMs(tAdvanceDone - tFaceDone),
      kernMs: roundMs(kernMs),
      encodeMs: roundMs(tEnd - tBeforeEncode),
      totalMs,
    },
  };

  return {
    bytes,
    rfa1Bytes: bytes,
    meta,
    metaJson: `${JSON.stringify(meta, null, 2)}\n`,
    stats: meta.timing,
  };
}

function countMappedFlags(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = dv.getUint32(48, true);
  const mappedOffset = RFA1_HEADER_BYTES + 8 * n;
  let count = 0;
  for (let i = 0; i < n; i += 1) count += bytes[mappedOffset + i];
  return count;
}

export function writeRfa1Artifacts(outDir, bakeResult, options = {}) {
  if (bakeResult == null || bakeResult.meta == null || bakeResult.bytes == null || bakeResult.metaJson == null) {
    throw new TypeError('writeRfa1Artifacts requires a bake result with meta, bytes and metaJson');
  }
  const resolvedOut = path.resolve(outDir);
  // Symlink hardening: an --out pointing through a symlink is fine, but a
  // symlink *file* at the target path must not redirect the write outside.
  const outStat = fs.existsSync(resolvedOut) ? fs.lstatSync(resolvedOut) : null;
  if (outStat && outStat.isFile()) {
    throw new RangeError(`output directory is not a directory: ${resolvedOut}`);
  }
  fs.mkdirSync(resolvedOut, { recursive: true });
  const realOut = fs.realpathSync(resolvedOut);
  let basename = options.basename;
  if (!basename) {
    basename = `${sanitizeFilePart(bakeResult.meta.family || 'font')}-${sanitizeFilePart(bakeResult.meta.faceIndex)}face-${sanitizeFilePart(bakeResult.meta.fontSizePx)}px`;
  }
  if (typeof basename !== 'string' || basename === '') {
    throw new TypeError('rfa1 basename must be a non-empty string');
  }
  // Validate the bare name before suffixing: '..' / '.' would otherwise
  // become '...rfa1' / '..rfa1' and slip past the directory-reference ban.
  assertBareFileName(basename, 'rfa1 basename');
  if (!basename.toLowerCase().endsWith('.rfa1')) basename += '.rfa1';
  const rfa1Path = resolveInsideOutDir(realOut, basename, 'rfa1 basename');
  const metaPath = resolveInsideOutDir(realOut, options.metaFileName || 'meta.json', 'meta file name');
  for (const candidate of [rfa1Path, metaPath]) {
    const st = fs.existsSync(candidate) ? fs.lstatSync(candidate) : null;
    if (st && st.isSymbolicLink()) {
      throw new RangeError(`refusing to write through a symlink output file: ${candidate}`);
    }
  }
  fs.writeFileSync(rfa1Path, bakeResult.bytes);
  fs.writeFileSync(metaPath, bakeResult.metaJson, 'utf8');
  return { rfa1Path, metaPath, outDir: resolvedOut };
}

function sanitizeFilePart(value) {
  return String(value).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^-+|-+$/g, '') || 'x';
}

function assertBareFileName(fileName, label) {
  if (typeof fileName !== 'string' || fileName === '') {
    throw new TypeError(`${label} must be a non-empty bare file name`);
  }
  // Bare file names only: a subdirectory component would pass containment
  // but fail at write time (no mkdir), and escapes via symlink need no
  // further help. '..foo.rfa1' stays legal (only a whole '..' segment is a
  // parent reference). Reject both '/' and '\\' on every platform: on
  // Windows path.sep is '\\' and '/' still separates, while on POSIX '\\'
  // is a legal file-name character yet unsafe to carry across platforms.
  // A bare '..' or '.' is a directory reference, never a file name.
  if (fileName === '..' || fileName === '.' || fileName.includes('/') || fileName.includes('\\')) {
    throw new RangeError(`${label} must be a bare file name inside the output directory, got "${fileName}"`);
  }
}

function resolveInsideOutDir(resolvedOut, fileName, label) {
  assertBareFileName(fileName, label);
  const candidate = path.resolve(resolvedOut, fileName);
  const rel = path.relative(resolvedOut, candidate);
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new RangeError(`${label} must stay inside the output directory, got "${fileName}"`);
  }
  return candidate;
}

export function parseRfa1CliArgs(argv = process.argv.slice(2)) {
  const options = {};
  const takeValue = (i, flag) => {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    if (eq !== -1) return { value: arg.slice(eq + 1), next: i };
    if (i + 1 >= argv.length) throw new Error(`missing value for ${flag}`);
    return { value: argv[i + 1], next: i + 1 };
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--font' || arg.startsWith('--font=')) {
      const { value, next } = takeValue(i, '--font');
      options.fontPath = path.resolve(value);
      i = next;
    } else if (arg === '--wasm' || arg.startsWith('--wasm=')) {
      const { value, next } = takeValue(i, '--wasm');
      options.wasmPath = path.resolve(value);
      i = next;
    } else if (arg === '--out' || arg.startsWith('--out=')) {
      const { value, next } = takeValue(i, '--out');
      options.outDir = path.resolve(value);
      i = next;
    } else if (arg === '--face-index' || arg.startsWith('--face-index=')) {
      const { value, next } = takeValue(i, '--face-index');
      options.faceIndex = Number(value);
      i = next;
    } else if (arg === '--font-size' || arg.startsWith('--font-size=') || arg === '--font-size-px' || arg.startsWith('--font-size-px=')) {
      const { value, next } = takeValue(i, '--font-size');
      options.fontSizePx = Number(value);
      i = next;
    } else if (arg === '--codepoints' || arg.startsWith('--codepoints=')) {
      const { value, next } = takeValue(i, '--codepoints');
      options.codepointsSpec = value;
      i = next;
    } else if (arg === '--codepoints-from' || arg.startsWith('--codepoints-from=')) {
      const { value, next } = takeValue(i, '--codepoints-from');
      options.codePointsFrom = options.codePointsFrom ? [...options.codePointsFrom, path.resolve(value)] : [path.resolve(value)];
      i = next;
    } else if (arg === '--kern-scope' || arg.startsWith('--kern-scope=')) {
      const { value, next } = takeValue(i, '--kern-scope');
      options.kernScope = value;
      i = next;
    } else if (arg === '--kern-top-n' || arg.startsWith('--kern-top-n=')) {
      const { value, next } = takeValue(i, '--kern-top-n');
      options.kernTopN = Number(value);
      i = next;
    } else if (arg === '--letter-spacing' || arg.startsWith('--letter-spacing=')) {
      const { value, next } = takeValue(i, '--letter-spacing');
      options.letterSpacing = Number(value);
      i = next;
    } else if (arg === '--family' || arg.startsWith('--family=')) {
      const { value, next } = takeValue(i, '--family');
      options.family = value;
      i = next;
    } else if (arg === '--out-name' || arg.startsWith('--out-name=')) {
      const { value, next } = takeValue(i, '--out-name');
      options.basename = value;
      i = next;
    } else if (arg === '--no-kern') {
      options.includeKerning = false;
    } else if (arg === '--cjk') {
      options.includeCjk = true;
    } else {
      throw new Error(`unknown CLI argument: ${arg}`);
    }
  }
  return options;
}

export const RFA1_CLI_HELP = `Usage: node audit/tools/rust-font-baker/bake-rfa1.mjs --font <font.ttf|.ttc> --out <dir> [options]

Offline Rust FontShaper advance + kern prebake to .rfa1 + meta.json.
Pure Node + WebAssembly (instantiates crates/audit-font-shaper/dist/audit_font_shaper.wasm; never launches a browser).
--out must point to an explicit output directory (use a system temp directory for ad-hoc runs).

Options:
  --font <path>              Font file (.ttf/.otf/.ttc). Required.
  --out <dir>                Output directory for <name>.rfa1 and meta.json. Required.
  --wasm <path>              Path to audit_font_shaper.wasm (default: audit/crates/audit-font-shaper/dist/audit_font_shaper.wasm)
  --face-index <n>           Font face index (default 0; msyh.ttc supports 0/1)
  --font-size <px>           Font size in px (default 16)
  --codepoints <spec>        Code points / ranges, e.g. "0x20..0x7E,0x4E00..0x4EFF,U+4E2D" (default: ASCII 0x20..0x7E, or sets from --codepoints-from)
  --codepoints-from <path>   Read candidate code points from M56 font-bake-manifest.json, JSON {codePoints:[...]} or plain text (repeatable)
  --cjk                      Also include CJK Unified Ideographs U+4E00..U+9FFF in codePoints
  --kern-scope <scope>       ascii-only | ascii+common | top-n | all (default: ascii+common)
  --kern-top-n <n>           Max leading candidate code points in ascii+common / top-n (default: 512)
  --no-kern                  Disable kerning baking (flags bit0 = 0, kernCount = 0)
  --letter-spacing <px>      Default letterSpacing stored in header (default: 0; kept separate from advances)
  --family <name>            Override family label in meta.json (default: read from sfnt name table)
  --out-name <basename>      Output .rfa1 filename inside --out (default: <family>-<face>face-<size>px.rfa1)
`;

export async function runRfa1Cli(argv = process.argv.slice(2)) {
  const cli = parseRfa1CliArgs(argv);
  if (cli.help) {
    return { help: true };
  }
  if (!cli.fontPath) throw new Error('--font <path> is required (or pass --help)');
  if (!cli.outDir) throw new Error('--out <dir> is required so generated files never land in unexpected repository directories');
  if (!fs.existsSync(cli.fontPath)) throw new Error(`--font file not found: ${cli.fontPath}`);

  const fontBytes = fs.readFileSync(cli.fontPath);
  const wasmBytes = cli.wasmPath ? fs.readFileSync(cli.wasmPath) : undefined;

  let codePoints;
  if (cli.codepointsSpec !== undefined) {
    const set = new Set(parseCodePointsSpec(cli.codepointsSpec));
    if (cli.includeCjk) for (let cp = CJK_COMMON_START; cp <= CJK_COMMON_END; cp += 1) set.add(cp);
    if (cli.codePointsFrom) {
      for (const f of cli.codePointsFrom) for (const cp of readCodePointsFromFile(f)) set.add(cp);
    }
    codePoints = Array.from(set).sort((a, b) => a - b);
  } else {
    codePoints = normalizeCodePointSet({
      codePointsFrom: cli.codePointsFrom,
      includeCjk: cli.includeCjk,
    });
  }

  const result = await bakeRustFontAdvanceTable({
    wasmBytes,
    fontBytes,
    faceIndex: cli.faceIndex !== undefined ? cli.faceIndex : 0,
    fontSizePx: cli.fontSizePx !== undefined ? cli.fontSizePx : 16,
    codePoints,
    includeKerning: cli.includeKerning !== undefined ? cli.includeKerning : true,
    kernScope: cli.kernScope !== undefined ? cli.kernScope : DEFAULT_KERN_SCOPE,
    kernTopN: cli.kernTopN !== undefined ? cli.kernTopN : DEFAULT_KERN_TOP_N,
    letterSpacing: cli.letterSpacing !== undefined ? cli.letterSpacing : 0,
    family: cli.family,
  });

  const fontStem = path.basename(cli.fontPath, path.extname(cli.fontPath));
  const basename = cli.basename || `${fontStem}-face${result.meta.faceIndex}-${result.meta.fontSizePx}px.rfa1`;
  result.meta.fontFile = path.basename(cli.fontPath);
  result.meta.outputFile = path.basename(basename);
  result.metaJson = `${JSON.stringify(result.meta, null, 2)}\n`;
  const written = writeRfa1Artifacts(cli.outDir, result, { basename });

  return { ...result, ...written, help: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runRfa1Cli(process.argv.slice(2)).then((res) => {
    if (res.help) {
      process.stdout.write(RFA1_CLI_HELP);
      return;
    }
    process.stdout.write(`${JSON.stringify({
      rfa1Path: res.rfa1Path,
      metaPath: res.metaPath,
      fontFamily: res.meta.fontFamily,
      fontSizePx: res.meta.fontSizePx,
      faceIndex: res.meta.faceIndex,
      codePointCount: res.meta.codePointCount,
      kernPairCount: res.meta.kernPairCount,
      kernScope: res.meta.kernScope,
      bytes: res.meta.byteLength,
      sizeKB: res.meta.sizeKB,
      timing: res.meta.timing,
    }, null, 2)}\n`);
  }).catch((err) => {
    process.stderr.write(`${err && err.stack ? err.stack : String(err)}\n`);
    process.exitCode = 1;
  });
}
