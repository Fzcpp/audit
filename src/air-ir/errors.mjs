import { AirFormatError } from '../air-contracts/abi.mjs';

export { AirFormatError };

const CODES = Object.freeze({
  TRUNCATED: 'truncated',
  BAD_MAGIC: 'bad-magic',
  BAD_VERSION: 'bad-version',
  BAD_HEADER_BYTES: 'bad-header-bytes',
  UNALIGNED: 'unaligned',
  OVERLAP: 'overlap',
  OVERLAPS_HEADER: 'overlaps-header',
  RESERVED_NONZERO: 'reserved-nonzero',
  UNKNOWN_KIND: 'unknown-kind',
  DUPLICATE_KIND: 'duplicate-kind',
  OUT_OF_BOUNDS: 'out-of-bounds',
  OFFSET_ORDER: 'offset-order',
  BAD_VALUE: 'bad-value',
  BAD_INPUT: 'bad-input',
  BAD_UTF8: 'bad-utf8',
  SECTION_TOO_SMALL: 'section-too-small',
  ITEM_COUNT_MISMATCH: 'item-count-mismatch',
  BAD_JSON: 'bad-json',
});

export const AIR_ERROR_CODES = CODES;

export function airError(code, message, offset) {
  const err = new AirFormatError(message);
  err.code = code;
  if (offset !== undefined && offset !== null) err.offset = offset;
  return err;
}

function safeErrorText(err) {
  try {
    const m = err ? err.message : undefined;
    if (typeof m === 'string' && m) return m;
  } catch {
    // Fall through to the generic label.
  }
  return 'invalid input';
}

// Hostile thrown values can make the instanceof walk itself throw (a proxy
// whose prototype trap throws); fall back to a direct prototype-chain scan
// for this module's AirFormatError.prototype, which also recognizes
// instances minted via Object.create(AirFormatError.prototype).
export function isAirFormatError(err) {
  try {
    if (err instanceof AirFormatError) return true;
  } catch {
    // Walk the chain manually below.
  }
  try {
    let proto = Object.getPrototypeOf(err);
    while (proto !== null && proto !== undefined) {
      if (proto === AirFormatError.prototype) return true;
      proto = Object.getPrototypeOf(proto);
    }
  } catch {
    return false;
  }
  return false;
}

// Code assignment in the encoders follows one rule: a container's own
// shape being wrong (non-array/non-object top-level argument, mistyped
// length, mistyped byte source) is BAD_INPUT; a trap thrown while reading
// *inside* an otherwise well-shaped container (element/field getter,
// coercion, serialization callback) is a bad value and is wrapped as
// BAD_VALUE by the owning encoder; a genuine protocol/syntax violation
// keeps its specific code (BAD_JSON/BAD_UTF8/...). The predicates below
// inspect a thrown value without reading its possibly-hostile accessors:
// reading the `message` *value* throws for the hostile shapes the tests
// pin to BAD_VALUE, so a failure to read it is itself the discriminator.
export function messageReadThrows(err) {
  try {
    void err.message;
    return false;
  } catch {
    return true;
  }
}

export function thrownIsPlainError(err) {
  try {
    return err instanceof Error;
  } catch {
    return false;
  }
}

// A plain Error thrown from inside a section value (element/field getter,
// serialization callback) is a bad value in encodeAirPackage context; the
// same throw at a container boundary stays BAD_INPUT. Encoders that read
// inside a well-shaped container mark the error so the package layer can
// upgrade it, while direct calls keep the documented BAD_INPUT/BAD_JSON.
export function plainDetailText(err) {
  try {
    const m = err && err.message;
    if (typeof m === 'string' && m) return m;
  } catch {
    // fall through
  }
  return null;
}

export function valueTrapError(code, message, offset) {
  const err = airError(code, message, offset);
  try {
    Object.defineProperty(err, '_airValueTrap', { value: true, configurable: true, writable: true });
  } catch {
    // A fresh error always accepts the marker; ignore defensively.
  }
  return err;
}

export function isValueTrapError(err) {
  try {
    return err !== null && err !== undefined && err._airValueTrap === true;
  } catch {
    return false;
  }
}

export function toAirError(err, offset) {
  if (isAirFormatError(err)) {
    let code;
    try {
      code = err.code;
    } catch {
      return airError(CODES.BAD_INPUT, safeErrorText(err));
    }
    if (code === undefined) {
      try {
        err.code = CODES.BAD_VALUE;
      } catch {
        return airError(CODES.BAD_INPUT, safeErrorText(err));
      }
    }
    try {
      if (err.offset === undefined && offset !== undefined && offset !== null) err.offset = offset;
    } catch {
      // A frozen or hostile error keeps its code; offset stays unset.
    }
    return err;
  }
  let isRangeOrType = false;
  try {
    isRangeOrType = err instanceof RangeError || err instanceof TypeError;
  } catch {
    isRangeOrType = false;
  }
  if (isRangeOrType) {
    const e = new AirFormatError(safeErrorText(err));
    e.code = CODES.OUT_OF_BOUNDS;
    if (offset !== undefined && offset !== null) e.offset = offset;
    return e;
  }
  return err;
}
