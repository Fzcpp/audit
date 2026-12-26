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

export function toAirError(err, offset) {
  if (err instanceof AirFormatError) {
    if (err.code === undefined) err.code = CODES.BAD_VALUE;
    if (err.offset === undefined && offset !== undefined && offset !== null) err.offset = offset;
    return err;
  }
  if (err instanceof RangeError || err instanceof TypeError) {
    const e = new AirFormatError(String(err && err.message ? err.message : err));
    e.code = CODES.OUT_OF_BOUNDS;
    if (offset !== undefined && offset !== null) e.offset = offset;
    return e;
  }
  return err;
}
