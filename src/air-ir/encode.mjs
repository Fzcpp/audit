import {
  AIR_HEADER_BYTES,
  AIR_DIR_ENTRY_BYTES,
  AIR_SECTION_ALIGN,
  SECTION_KIND,
  encodeAirHeader,
  encodeDirEntry,
} from '../air-contracts/abi.mjs';
import { airError, AIR_ERROR_CODES, AirFormatError, isValueTrapError, messageReadThrows, plainDetailText } from './errors.mjs';
import { toByteView } from './strings.mjs';
import { encodeSection } from './sections.mjs';

function alignUp(value, align) {
  return Math.ceil(value / align) * align;
}

const KNOWN_KINDS = new Set(Object.values(SECTION_KIND));

function safeRead(input, key, label) {
  try {
    return input[key];
  } catch {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, `encodeAirPackage.${label} must be readable`);
  }
}

function describeValue(value) {
  try {
    return String(value);
  } catch {
    return typeof value;
  }
}

function safeMessage(err, fallback) {
  try {
    if (err && typeof err.message === 'string') return err.message;
  } catch {
    // fall through to the fixed fallback
  }
  return fallback;
}

function readProp(obj, key) {
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function isAirFormatError(err) {
  try {
    if (!(err instanceof AirFormatError)) return false;
  } catch {
    return false;
  }
  const name = readProp(err, 'name');
  if (name === 'AirFormatError') return true;
  const code = readProp(err, 'code');
  return typeof code === 'string';
}

function ensureAirErrorCode(err) {
  if (typeof readProp(err, 'code') === 'string') return true;
  try {
    err.code = AIR_ERROR_CODES.BAD_VALUE;
  } catch {
    return false;
  }
  return typeof readProp(err, 'code') === 'string';
}

const TYPED_ARRAY_PROTO = Object.getPrototypeOf(Uint8Array.prototype);
const GET_BUFFER = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'buffer').get;
const GET_BYTE_OFFSET = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'byteOffset').get;
const GET_BYTE_LENGTH = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'byteLength').get;
const DV_GET_BUFFER = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer').get;
const DV_GET_BYTE_OFFSET = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteOffset').get;
const DV_GET_BYTE_LENGTH = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength').get;

function materializeBytes(source, label) {
  if (source instanceof ArrayBuffer) {
    const copy = new Uint8Array(source).slice();
    return { bytes: copy, byteLength: copy.byteLength };
  }
  const isView = typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(source);
  if (!(source instanceof Uint8Array) && !isView) {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, `${label} must be a Uint8Array, ArrayBuffer, or typed-array view`);
  }
  let buffer;
  let byteOffset;
  let byteLength;
  if (source instanceof DataView) {
    buffer = DV_GET_BUFFER.call(source);
    byteOffset = DV_GET_BYTE_OFFSET.call(source);
    byteLength = DV_GET_BYTE_LENGTH.call(source);
  } else {
    buffer = GET_BUFFER.call(source);
    byteOffset = GET_BYTE_OFFSET.call(source);
    byteLength = GET_BYTE_LENGTH.call(source);
  }
  const copy = new Uint8Array(buffer, byteOffset, byteLength).slice();
  return { bytes: copy, byteLength: copy.byteLength };
}

function rethrowAirError(err, fallbackCode, wrapLabel, fallbackDetail, opts) {
  const bytesPath = !!(opts && opts.bytesPath);
  // Hostile traps / value-trap-marked errors and genuine codeless
  // AirFormatErrors thrown from inside a section value or meta become
  // BAD_VALUE here; a genuine protocol code (BAD_JSON, BAD_UTF8,
  // UNKNOWN_KIND, ...) and container-boundary BAD_INPUT pass through.
  if (isValueTrapError(err)) {
    const detail = safeMessage(err, fallbackDetail);
    throw airError(AIR_ERROR_CODES.BAD_VALUE, `${wrapLabel}: ${detail}`);
  }
  if (messageReadThrows(err)) {
    throw airError(AIR_ERROR_CODES.BAD_VALUE, `${wrapLabel}: ${safeMessage(err, fallbackDetail)}`);
  }
  if (isAirFormatError(err) && ensureAirErrorCode(err)) {
    const code = readProp(err, 'code');
    if (code === AIR_ERROR_CODES.BAD_INPUT && bytesPath && opts && opts.proxyBytes) {
      const detail = plainDetailText(err) || safeMessage(err, fallbackDetail);
      throw airError(AIR_ERROR_CODES.BAD_VALUE, `${wrapLabel}: ${detail}`);
    }
    if (code === AIR_ERROR_CODES.BAD_INPUT && !bytesPath) {
      // A BAD_INPUT raised inside a section value/meta means the value's
      // contents are bad (element traps, hostile traps), not the package
      // container: upgrade to BAD_VALUE. On the raw-bytes path BAD_INPUT is
      // the documented mistyped-bytes code and passes through.
      const detail = plainDetailText(err) || safeMessage(err, fallbackDetail);
      throw airError(AIR_ERROR_CODES.BAD_VALUE, `${wrapLabel}: ${detail}`);
    }
    throw err;
  }
  const detail = safeMessage(err, fallbackDetail);
  throw airError(fallbackCode, `${wrapLabel}: ${detail}`);
}

function assertUint32(value, label, code) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff || Object.is(value, -0)) {
    throw airError(code, `${label} must be a uint32, got ${describeValue(value)}`);
  }
  return value;
}

function readSectionField(section, key, index) {
  try {
    return section[key];
  } catch {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, `sections[${index}].${key} must be readable`);
  }
}

function isProxyLike(value) {
  // A Proxy wrapping a genuine typed-array view fails the intrinsic view
  // test (ArrayBuffer.isView is false) because the slots live on the
  // target, not the proxy. Reading the intrinsic %TypedArray% buffer
  // accessor on such a proxy forwards the get trap yet still throws the
  // incompatible-receiver TypeError naming the target's tag, whereas a
  // plain object simply has no buffer (undefined). That TypeError shape
  // is the discriminator between a proxy-wrapped view (BAD_VALUE on the
  // package bytes path) and a mistyped plain value (BAD_INPUT).
  try {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
    if (ArrayBuffer.isView(value)) return false;
    try {
      void value.buffer;
      return false;
    } catch (e) {
      let msg = '';
      try { msg = e && e.message; } catch { return false; }
      return typeof msg === 'string' && msg.includes('incompatible receiver');
    }
  } catch {
    return false;
  }
}

function hasSectionBytes(section, index) {
  try {
    return 'bytes' in section;
  } catch {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, `sections[${index}].bytes must be readable`);
  }
}

function sectionEntriesFromInput(input) {
  let inputIsArray = false;
  try {
    inputIsArray = Array.isArray(input);
  } catch {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeAirPackage expects { sections, meta? }');
  }
  if (input === undefined || input === null || typeof input !== 'object' || inputIsArray) {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeAirPackage expects { sections, meta? }');
  }
  const entries = [];

  const sectionsInput = safeRead(input, 'sections', 'sections');
  if (sectionsInput !== undefined) {
    let sectionsIsArray = false;
    try {
      sectionsIsArray = Array.isArray(sectionsInput);
    } catch {
      throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeAirPackage.sections must be an array');
    }
    if (!sectionsIsArray) {
      throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeAirPackage.sections must be an array');
    }
    let sectionCount;
    try {
      sectionCount = sectionsInput.length;
    } catch {
      throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeAirPackage.sections length must be readable');
    }
    if (!Number.isInteger(sectionCount) || sectionCount < 0) {
      throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeAirPackage.sections length must be a non-negative integer');
    }
    for (let i = 0; i < sectionCount; i++) {
      let s;
      try {
        s = sectionsInput[i];
      } catch {
        throw airError(AIR_ERROR_CODES.BAD_INPUT, `sections[${i}] must be readable`);
      }
      if (!s || typeof s !== 'object') {
        throw airError(AIR_ERROR_CODES.BAD_INPUT, `sections[${i}] must be an object`);
      }
      if (hasSectionBytes(s, i)) {
        const kind = readSectionField(s, 'kind', i);
        let bytes;
        let byteLength;
        let proxyBytes = false;
        try {
          const bytesSource = readSectionField(s, 'bytes', i);
          proxyBytes = isProxyLike(bytesSource);
          const view = toByteView(bytesSource, `sections[${i}].bytes`);
          const snapshotted = view.slice();
          const materialized = materializeBytes(snapshotted, `sections[${i}].bytes`);
          bytes = materialized.bytes;
          byteLength = materialized.byteLength;
        } catch (err) {
          rethrowAirError(err, AIR_ERROR_CODES.BAD_VALUE, `sections[${i}].bytes must be a readable byte view`, 'unreadable section bytes', { bytesPath: true, proxyBytes });
        }
        const itemCountRaw = readSectionField(s, 'itemCount', i);
        const auxRaw = readSectionField(s, 'aux', i);
        entries.push({
          kind,
          bytes,
          byteLength,
          itemCount: itemCountRaw ?? 0,
          aux: auxRaw ?? 0,
        });
      } else {
        const kind = readSectionField(s, 'kind', i);
        assertUint32(kind, `sections[${i}].kind`, AIR_ERROR_CODES.BAD_VALUE);
        const value = readSectionField(s, 'value', i);
        const auxRaw = readSectionField(s, 'aux', i);
        let enc;
        try {
          enc = encodeSection(kind, value);
        } catch (err) {
          rethrowAirError(err, AIR_ERROR_CODES.BAD_VALUE, `sections[${i}] could not be encoded`, 'unreadable section value');
        }
        entries.push({ kind, bytes: enc.bytes, itemCount: enc.itemCount, aux: auxRaw ?? 0 });
      }
    }
  }

  const meta = safeRead(input, 'meta', 'meta');
  if (meta !== undefined) {
    let enc;
    try {
      enc = encodeSection(SECTION_KIND.META, meta);
    } catch (err) {
      rethrowAirError(err, AIR_ERROR_CODES.BAD_VALUE, 'meta could not be encoded', 'unreadable meta');
    }
    entries.push({ kind: SECTION_KIND.META, bytes: enc.bytes, itemCount: enc.itemCount, aux: 0 });
  }

  return entries;
}

export function encodeAirPackage(input) {
  const entries = sectionEntriesFromInput(input);
  const seen = new Set();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    assertUint32(e.kind, `sections[${i}].kind`, AIR_ERROR_CODES.BAD_VALUE);
    if (!KNOWN_KINDS.has(e.kind)) {
      throw airError(AIR_ERROR_CODES.UNKNOWN_KIND, `sections[${i}].kind ${describeValue(e.kind)} is not a known AIR section kind`);
    }
    if (seen.has(e.kind)) {
      throw airError(AIR_ERROR_CODES.DUPLICATE_KIND, `duplicate section kind ${describeValue(e.kind)} in encodeAirPackage input`);
    }
    seen.add(e.kind);
    let bytes;
    let byteLength = e.byteLength;
    try {
      const view = toByteView(e.bytes, `sections[${i}].bytes`);
      let materialized;
      if (byteLength === undefined) {
        materialized = materializeBytes(view.slice(), `sections[${i}].bytes`);
      } else {
        materialized = materializeBytes(view, `sections[${i}].bytes`);
      }
      bytes = materialized.bytes;
      if (byteLength === undefined) byteLength = materialized.byteLength;
    } catch (err) {
      rethrowAirError(err, AIR_ERROR_CODES.BAD_VALUE, `sections[${i}].bytes must be a readable byte view`, 'unreadable section bytes', { bytesPath: true });
    }
    e.bytes = bytes;
    e.byteLength = byteLength;
    assertUint32(e.itemCount, `sections[${i}].itemCount`, AIR_ERROR_CODES.BAD_VALUE);
    assertUint32(e.aux, `sections[${i}].aux`, AIR_ERROR_CODES.BAD_VALUE);
    assertUint32(byteLength, `sections[${i}].byteLength`, AIR_ERROR_CODES.BAD_VALUE);
  }

  let flags = 0;
  if (input !== null && typeof input === 'object') {
    const flagsInput = safeRead(input, 'flags', 'flags');
    if (flagsInput !== undefined && flagsInput !== null) {
      if (!Number.isInteger(flagsInput) || flagsInput < 0 || flagsInput > 0xffff || Object.is(flagsInput, -0)) {
        throw airError(AIR_ERROR_CODES.BAD_VALUE, `encodeAirPackage.flags must be a uint16, got ${describeValue(flagsInput)}`);
      }
      flags = flagsInput >>> 0;
    }
  }
  const sectionCount = entries.length;
  const dirEnd = AIR_HEADER_BYTES + sectionCount * AIR_DIR_ENTRY_BYTES;

  let cursor = dirEnd;
  for (const e of entries) {
    cursor = alignUp(cursor, AIR_SECTION_ALIGN);
    e.offset = cursor;
    cursor += e.byteLength;
  }
  const total = entries.length === 0 ? dirEnd : cursor;

  let out;
  try {
    out = new Uint8Array(total);
    out.set(encodeAirHeader(sectionCount, flags), 0);
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      out.set(
        encodeDirEntry({
          kind: e.kind,
          offset: e.offset,
          byteLength: e.byteLength,
          itemCount: e.itemCount,
          aux: e.aux,
        }),
        AIR_HEADER_BYTES + i * AIR_DIR_ENTRY_BYTES,
      );
      out.set(e.bytes, e.offset);
    }
  } catch (err) {
    rethrowAirError(err, AIR_ERROR_CODES.BAD_VALUE, 'encodeAirPackage could not assemble output', 'package assembly failed');
  }
  return out;
}
