import { toByteView } from './strings.mjs';
import { parseHeader, parseDirectory, decodeSectionBytes, kindName } from './sections.mjs';
import { AirFormatError, airError, AIR_ERROR_CODES } from './errors.mjs';

function errorDetail(err) {
  try {
    if (typeof err === 'string' && err) return err;
    const m = err ? err.message : undefined;
    if (typeof m === 'string' && m) return m;
    if (m !== undefined && m !== null) return String(m);
  } catch {
    return 'invalid input';
  }
  return 'invalid input';
}

function toAirError(err) {
  try {
    if (err instanceof AirFormatError) {
      // Mirror errors.mjs toAirError: a genuine AirFormatError always carries a
      // code. A codeless instance (e.g. Object.create(AirFormatError.prototype)
      // thrown by a hostile getter) defaults to BAD_VALUE; if the code cannot
      // be assigned (frozen/hostile object, module strict mode) fall back to a
      // fresh BAD_INPUT error so no codeless error escapes decodeAirPackage.
      let code;
      try {
        code = err.code;
      } catch {
        return airError(AIR_ERROR_CODES.BAD_INPUT, `air package bytes: ${errorDetail(err)}`);
      }
      if (code !== undefined) return err;
      try {
        err.code = AIR_ERROR_CODES.BAD_VALUE;
        return err;
      } catch {
        return airError(AIR_ERROR_CODES.BAD_INPUT, `air package bytes: ${errorDetail(err)}`);
      }
    }
  } catch {
    // Hostile thrown value (revoked proxy, throwing getPrototypeOf) — normalize below.
  }
  return airError(AIR_ERROR_CODES.BAD_INPUT, `air package bytes: ${errorDetail(err)}`);
}

function parsePackage(bytes) {
  // Snapshot first, then parse only the private copy. Parsing from the
  // caller-supplied view would let a subclass whose `buffer` getter lies
  // (returning a different same-length ArrayBuffer) produce an incoherent
  // decode: header/directory from the shadow bytes, section contents from
  // the element copy. `new Uint8Array(view)` copies element bytes (immune to
  // slice()/iterator/subarray overrides; subclass buffer getter untouched).
  let u8;
  try {
    u8 = new Uint8Array(toByteView(bytes, 'air package bytes'));
  } catch (err) {
    throw toAirError(err);
  }
  let header;
  let sections;
  try {
    header = parseHeader(u8);
    sections = parseDirectory(u8, header.sectionCount);
  } catch (err) {
    throw toAirError(err);
  }
  return { u8, header, sections };
}

function safeKindName(kind) {
  try {
    return kindName(kind);
  } catch {
    let label;
    try {
      label = String(kind);
    } catch {
      try {
        label = Object.prototype.toString.call(kind);
      } catch {
        label = 'object';
      }
    }
    return `UNKNOWN(${label})`;
  }
}

export function decodeAirPackage(bytes) {
  const { u8, header, sections } = parsePackage(bytes);

  const byKind = new Map();
  for (const s of sections) {
    byKind.set(s.kind, Object.freeze({ ...s }));
  }

  const headerCopy = Object.freeze({ ...header });
  const sectionsCopy = Object.freeze(sections.map((s) => Object.freeze({ ...s })));

  function getSection(kind) {
    const entry = byKind.get(kind);
    if (!entry) return null;
    const slice = u8.subarray(entry.offset, entry.offset + entry.byteLength);
    let value = decodeSectionBytes(entry.kind, slice, entry.itemCount);
    // RESOURCES blob is a live subarray view of the snapshot (sections.mjs
    // decodeResources) — copy it so mutating a returned value cannot poison
    // later getSection calls. Plain Uint8Array here, so .slice() is safe.
    if (entry.kind === 9 && value && typeof value === 'object' && value.blob instanceof Uint8Array) {
      value = { ...value, blob: Uint8Array.prototype.slice.call(value.blob) };
    }
    return {
      kind: entry.kind,
      byteLength: entry.byteLength,
      itemCount: entry.itemCount,
      aux: entry.aux,
      offset: entry.offset,
      value,
    };
  }

  function hasSection(kind) {
    return byKind.has(kind);
  }

  return {
    header: headerCopy,
    sections: sectionsCopy,
    getSection,
    hasSection,
    kindName: safeKindName,
  };
}
