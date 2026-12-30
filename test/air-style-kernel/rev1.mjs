/**
 * M141 test-side mirror of the StyleRecord v2 schema rev 1 contract
 * (M112 / M136 `decodeStyleRecordV2Strict`) and the rev1 emitter
 * expectations for words 120-125.
 *
 * The style kernel Rust validator (`crates/audit-style-kernel/src/rev1.rs`)
 * implements the same checks; Node tests use this helper to validate every
 * emitted record and to compute expected rev1 words from the JS resolver.
 */

export const STYLE_SCHEMA_REV_V0 = 0;
export const STYLE_SCHEMA_REV_V1 = 1;
export const STYLE_SCHEMA_REV_V2 = 2;
export const STYLE_SCHEMA_REV_V3 = 3;

export const REV1_WORD = Object.freeze({
  DISPLAY_OVERRIDE: 120,
  TEXT_OVERFLOW: 121,
  VERTICAL_ALIGN_UNIT: 122,
  VERTICAL_ALIGN_VALUE: 123,
  FONT_CHAIN_ID: 124,
  TRANSFORM_PCT_FLAGS: 125,
  RESERVED_126: 126,
  RESERVED_127: 127,
});

export const REV2_WORD = Object.freeze({
  EXTRAS_FLAGS: 126,
  EXTRAS_REF: 127,
});

export const REV2_FLAG = Object.freeze({
  MIX_BLEND_SHIFT: 0,
  MIX_BLEND_MASK: 0x1f,
  ISOLATION_SHIFT: 5,
  ISOLATION_MASK: 0x3,
  TEXT_DECORATION_SHIFT: 7,
  TEXT_DECORATION_MASK: 0x3,
  SELECTION_STYLE_BIT: 1 << 9,
  TEXT_GRADIENT_SHIFT: 10,
  TEXT_GRADIENT_BIT: 1 << 10,
  RADIUS_PERCENT_SHIFT: 11,
  RADIUS_PERCENT_MASK: 0xf,
  OUTLINE_STYLE_SHIFT: 15,
  OUTLINE_STYLE_MASK: 0xf,
  OUTLINE_WIDTH_PRESENT_BIT: 1 << 19,
  KNOWN_MASK: 0xfffff,
});

/** M441 rev3 word 126 bit layout (rev2 fields + bit 20 backgroundClipText). */
export const REV3_FLAG = Object.freeze({
  BACKGROUND_CLIP_TEXT_SHIFT: 20,
  BACKGROUND_CLIP_TEXT_BIT: 1 << 20,
  KNOWN_MASK: 0x1fffff,
});

export const REV2_BLEND_KEYWORDS = Object.freeze([
  'normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten',
  'color-dodge', 'color-burn', 'hard-light', 'soft-light', 'difference',
  'exclusion', 'hue', 'saturation', 'color', 'luminosity', 'plus-lighter',
]);
export const REV2_BLEND_MAX = 16;
export const REV2_ISOLATION_KEYWORDS = Object.freeze(['auto', 'isolate']);
export const REV2_ISOLATION_MAX = 1;
export const REV2_OUTLINE_STYLE_KEYWORDS = Object.freeze([
  'none', 'auto', 'dotted', 'dashed', 'solid', 'double', 'groove', 'ridge',
  'inset', 'outset',
]);
export const REV2_OUTLINE_STYLE_MAX = 9;

export const SIDE_DISPLAY_OVERRIDE = Object.freeze({
  none: 1,
  block: 2,
  inline: 3,
  'inline-block': 4,
  flex: 5,
  'inline-flex': 6,
  grid: 7,
  'inline-grid': 8,
  table: 9,
  'inline-table': 10,
  'list-item': 11,
  contents: 12,
  'flow-root': 13,
  'table-row': 14,
  'table-row-group': 15,
  'table-header-group': 16,
  'table-footer-group': 17,
  'table-caption': 18,
  'table-column': 19,
  'table-column-group': 20,
  'table-cell': 21,
});

export const TEXT_OVERFLOW = Object.freeze({ unset: 0, clip: 1, ellipsis: 2 });

export const VERTICAL_ALIGN_UNIT = Object.freeze({
  none: 0,
  px: 1,
  percent: 2,
  em: 3,
  rem: 4,
  vw: 5,
  vh: 6,
});

export const TRANSFORM_PCT = Object.freeze({
  translateX: 1,
  translateY: 2,
  scaleX: 4,
  scaleY: 8,
  mask: 15,
});

const DISPLAY_KEYWORDS = Object.freeze(
  Object.fromEntries(Object.entries(SIDE_DISPLAY_OVERRIDE).map(([keyword, code]) => [code, keyword])),
);
const UNIT_KEYWORDS = Object.freeze(
  Object.fromEntries(Object.entries(VERTICAL_ALIGN_UNIT).map(([keyword, code]) => [code, keyword])),
);

export class Rev1ValidationError extends RangeError {
  constructor(code, message, word = null, value = null, field = null) {
    super(`validateStyleRecord: ${message}`);
    this.name = 'Rev1ValidationError';
    this.code = code;
    this.word = word;
    this.value = value;
    this.field = field;
  }
}

function f32Value(bits) {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setUint32(0, bits >>> 0, true);
  return new DataView(buf).getFloat32(0, true);
}

function f32Bits(value) {
  const rounded = Math.fround(value);
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, rounded === 0 ? 0 : rounded, true);
  return new DataView(buf).getUint32(0, true) >>> 0;
}

/**
 * Strict StyleRecord v2 rev0/rev1 validator mirroring M136
 * `decodeStyleRecordV2Strict` (and the Rust `rev1::validate_style_record`).
 * Returns the decoded rev1 overlay (zeros for rev0) or throws
 * `Rev1ValidationError` with the M136 error code vocabulary.
 */
export function validateStyleRecord(words, options = {}) {
  const opts = options === null || options === undefined ? {} : options;
  if (opts === null || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new TypeError('validateStyleRecord: options must be a plain object');
  }
  for (const key of Object.keys(opts)) {
    if (
      key !== 'fontChainRegistrySize'
      && key !== 'expectedTransformPctFlags'
      && key !== 'gradientRegistrySize'
    ) {
      throw new TypeError(`validateStyleRecord: unknown option "${key}"`);
    }
  }
  const fontChainRegistrySize = opts.fontChainRegistrySize === undefined ? null : opts.fontChainRegistrySize;
  const expectedTransformPctFlags = opts.expectedTransformPctFlags === undefined
    ? null
    : opts.expectedTransformPctFlags;
  if (fontChainRegistrySize !== null && (!Number.isInteger(fontChainRegistrySize) || fontChainRegistrySize < 0)) {
    throw new TypeError('validateStyleRecord: fontChainRegistrySize must be an unsigned integer');
  }
  const gradientRegistrySize = opts.gradientRegistrySize === undefined ? null : opts.gradientRegistrySize;
  if (gradientRegistrySize !== null && (!Number.isInteger(gradientRegistrySize) || gradientRegistrySize < 0)) {
    throw new TypeError('validateStyleRecord: gradientRegistrySize must be an unsigned integer');
  }
  if (
    expectedTransformPctFlags !== null
    && (!Number.isInteger(expectedTransformPctFlags)
      || expectedTransformPctFlags < 0
      || expectedTransformPctFlags > TRANSFORM_PCT.mask)
  ) {
    throw new TypeError('validateStyleRecord: expectedTransformPctFlags must be a mask subset');
  }
  if (words === null || words === undefined || typeof words.length !== 'number' || words.length !== 128) {
    throw new RangeError('validateStyleRecord: words must contain exactly 128 u32 words');
  }
  const w = (index) => (Number(words[index]) >>> 0);
  const schemaRev = w(0);

  if (schemaRev === STYLE_SCHEMA_REV_V0) {
    for (let word = REV1_WORD.DISPLAY_OVERRIDE; word <= REV1_WORD.RESERVED_127; word += 1) {
      const value = w(word);
      if (value !== 0) {
        throw new Rev1ValidationError(
          'ReservedWordNonZero',
          `rev0 reserved word ${word} must be zero, got 0x${value.toString(16)}`,
          word,
          value,
        );
      }
    }
    if (expectedTransformPctFlags !== null && expectedTransformPctFlags !== 0) {
      throw new Rev1ValidationError(
        'TransformPctFlagsMismatch',
        `rev0 record carries no transformPctFlags word; expected 0x${expectedTransformPctFlags.toString(16)}, got 0x0`,
        REV1_WORD.TRANSFORM_PCT_FLAGS,
        0,
        'transformPctFlags',
      );
    }
    return Object.freeze({
      schemaRev: STYLE_SCHEMA_REV_V0,
      displayOverride: 0,
      displayOverrideKeyword: null,
      textOverflow: 0,
      textOverflowKeyword: null,
      verticalAlign: Object.freeze({ unit: 0, unitName: 'none', valueBits: 0, value: 0 }),
      fontChainId: 0,
      transformPctFlags: 0,
      backgroundClipText: false,
      backgroundClipKeyword: null,
    });
  }

  if (
    schemaRev !== STYLE_SCHEMA_REV_V1
    && schemaRev !== STYLE_SCHEMA_REV_V2
    && schemaRev !== STYLE_SCHEMA_REV_V3
  ) {
    throw new Rev1ValidationError(
      'UnsupportedSchemaRev',
      `unsupported schema rev ${schemaRev} (supported: 0, 1, 2, 3)`,
      0,
      schemaRev,
    );
  }
  if (schemaRev === STYLE_SCHEMA_REV_V1) {
    for (const word of [REV1_WORD.RESERVED_126, REV1_WORD.RESERVED_127]) {
      const value = w(word);
      if (value !== 0) {
        throw new Rev1ValidationError(
          'ReservedWordNonZero',
          `rev1 reserved word ${word} must be zero, got 0x${value.toString(16)}`,
          word,
          value,
        );
      }
    }
  }
  const displayOverride = w(REV1_WORD.DISPLAY_OVERRIDE);
  if (displayOverride !== 0 && DISPLAY_KEYWORDS[displayOverride] === undefined) {
    throw new Rev1ValidationError(
      'InvalidEnum',
      `rev1 displayOverride code ${displayOverride} at word ${REV1_WORD.DISPLAY_OVERRIDE} is invalid`,
      REV1_WORD.DISPLAY_OVERRIDE,
      displayOverride,
      'displayOverride',
    );
  }
  const textOverflow = w(REV1_WORD.TEXT_OVERFLOW);
  if (textOverflow > TEXT_OVERFLOW.ellipsis) {
    throw new Rev1ValidationError(
      'InvalidEnum',
      `rev1 textOverflow code ${textOverflow} at word ${REV1_WORD.TEXT_OVERFLOW} is invalid`,
      REV1_WORD.TEXT_OVERFLOW,
      textOverflow,
      'textOverflow',
    );
  }
  const unit = w(REV1_WORD.VERTICAL_ALIGN_UNIT);
  if (UNIT_KEYWORDS[unit] === undefined) {
    throw new Rev1ValidationError(
      'InvalidUnit',
      `rev1 verticalAlign unit ${unit} at word ${REV1_WORD.VERTICAL_ALIGN_UNIT} is invalid`,
      REV1_WORD.VERTICAL_ALIGN_UNIT,
      unit,
      'verticalAlign',
    );
  }
  const valueBits = w(REV1_WORD.VERTICAL_ALIGN_VALUE);
  let value;
  if (unit === 0) {
    if (valueBits !== 0) {
      throw new Rev1ValidationError(
        'UnitValueMismatch',
        `rev1 verticalAlign unit 0 requires value word ${REV1_WORD.VERTICAL_ALIGN_VALUE} to be zero, got 0x${valueBits.toString(16)}`,
        REV1_WORD.VERTICAL_ALIGN_VALUE,
        valueBits,
        'verticalAlign',
      );
    }
    value = 0;
  } else {
    value = f32Value(valueBits);
    if (!Number.isFinite(value)) {
      throw new Rev1ValidationError(
        'NonFiniteF32',
        `verticalAlign value 0x${valueBits.toString(16)} must be a finite f32`,
        REV1_WORD.VERTICAL_ALIGN_VALUE,
        valueBits,
        'verticalAlign',
      );
    }
  }
  const fontChainId = w(REV1_WORD.FONT_CHAIN_ID);
  if (fontChainRegistrySize !== null && fontChainId > fontChainRegistrySize) {
    throw new Rev1ValidationError(
      'FontChainOutOfRange',
      `fontChainId ${fontChainId} exceeds registry size ${fontChainRegistrySize}`,
      REV1_WORD.FONT_CHAIN_ID,
      fontChainId,
      'fontChainId',
    );
  }
  const transformPctFlags = w(REV1_WORD.TRANSFORM_PCT_FLAGS);
  if (transformPctFlags > TRANSFORM_PCT.mask) {
    throw new Rev1ValidationError(
      'InvalidTransformPctFlags',
      `transformPctFlags 0x${transformPctFlags.toString(16)} has bits outside mask 0x${TRANSFORM_PCT.mask.toString(16)}`,
      REV1_WORD.TRANSFORM_PCT_FLAGS,
      transformPctFlags,
      'transformPctFlags',
    );
  }
  if (expectedTransformPctFlags !== null && transformPctFlags !== expectedTransformPctFlags) {
    throw new Rev1ValidationError(
      'TransformPctFlagsMismatch',
      `transformPctFlags 0x${transformPctFlags.toString(16)} does not match expected 0x${expectedTransformPctFlags.toString(16)}`,
      REV1_WORD.TRANSFORM_PCT_FLAGS,
      transformPctFlags,
      'transformPctFlags',
    );
  }
  const rev1Overlay = {
    displayOverride,
    displayOverrideKeyword: displayOverride === 0 ? null : DISPLAY_KEYWORDS[displayOverride],
    textOverflow,
    textOverflowKeyword: textOverflow === 0
      ? null
      : (textOverflow === TEXT_OVERFLOW.clip ? 'clip' : 'ellipsis'),
    verticalAlign: Object.freeze({
      unit,
      unitName: UNIT_KEYWORDS[unit],
      valueBits,
      value,
    }),
    fontChainId,
    transformPctFlags,
  };
  if (schemaRev === STYLE_SCHEMA_REV_V1) {
    return Object.freeze({
      schemaRev: STYLE_SCHEMA_REV_V1,
      ...rev1Overlay,
      backgroundClipText: false,
      backgroundClipKeyword: null,
    });
  }
  const rev2OrRev3 = schemaRev === STYLE_SCHEMA_REV_V3;
  const knownMask = rev2OrRev3 ? REV3_FLAG.KNOWN_MASK : REV2_FLAG.KNOWN_MASK;
  const flags = w(REV2_WORD.EXTRAS_FLAGS);
  if ((flags & ~knownMask) !== 0) {
    throw new Rev1ValidationError(
      'InvalidExtrasFlags',
      `${rev2OrRev3 ? 'rev3' : 'rev2'} extrasFlags 0x${flags.toString(16)} has bits outside mask 0x${knownMask.toString(16)}`,
      REV2_WORD.EXTRAS_FLAGS,
      flags,
      'extrasFlags',
    );
  }
  const mixBlendMode = (flags >>> REV2_FLAG.MIX_BLEND_SHIFT) & REV2_FLAG.MIX_BLEND_MASK;
  if (mixBlendMode > REV2_BLEND_MAX) {
    throw new Rev1ValidationError(
      'InvalidEnum',
      `rev2 mixBlendMode code ${mixBlendMode} is invalid`,
      REV2_WORD.EXTRAS_FLAGS,
      mixBlendMode,
      'mixBlendMode',
    );
  }
  const isolation = (flags >>> REV2_FLAG.ISOLATION_SHIFT) & REV2_FLAG.ISOLATION_MASK;
  if (isolation > REV2_ISOLATION_MAX) {
    throw new Rev1ValidationError(
      'InvalidEnum',
      `rev2 isolation code ${isolation} is invalid`,
      REV2_WORD.EXTRAS_FLAGS,
      isolation,
      'isolation',
    );
  }
  const outlineStyle = (flags >>> REV2_FLAG.OUTLINE_STYLE_SHIFT) & REV2_FLAG.OUTLINE_STYLE_MASK;
  if (outlineStyle > REV2_OUTLINE_STYLE_MAX) {
    throw new Rev1ValidationError(
      'InvalidEnum',
      `rev2 outlineStyle code ${outlineStyle} is invalid`,
      REV2_WORD.EXTRAS_FLAGS,
      outlineStyle,
      'outlineStyle',
    );
  }
  const textGradientPresent = (flags & REV2_FLAG.TEXT_GRADIENT_BIT) !== 0;
  const textGradientRef = w(REV2_WORD.EXTRAS_REF);
  if (textGradientPresent !== (textGradientRef !== 0)) {
    throw new Rev1ValidationError(
      'ExtrasRefMismatch',
      `rev2 textGradient presence bit (${textGradientPresent}) must match word 127 (0x${textGradientRef.toString(16)})`,
      REV2_WORD.EXTRAS_REF,
      textGradientRef,
      'textGradient',
    );
  }
  if (gradientRegistrySize !== null && textGradientRef > gradientRegistrySize) {
    throw new Rev1ValidationError(
      'GradientRefOutOfRange',
      `rev2 textGradientRef ${textGradientRef} exceeds registry size ${gradientRegistrySize}`,
      REV2_WORD.EXTRAS_REF,
      textGradientRef,
      'textGradientRef',
    );
  }
  const textDecorationBits = (flags >>> REV2_FLAG.TEXT_DECORATION_SHIFT) & REV2_FLAG.TEXT_DECORATION_MASK;
  const backgroundClipText = rev2OrRev3 && (flags & REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT) !== 0;
  return Object.freeze({
    schemaRev: rev2OrRev3 ? STYLE_SCHEMA_REV_V3 : STYLE_SCHEMA_REV_V2,
    ...rev1Overlay,
    extrasFlags: flags,
    mixBlendMode,
    mixBlendModeKeyword: mixBlendMode === 0 ? null : REV2_BLEND_KEYWORDS[mixBlendMode],
    isolation,
    isolationKeyword: isolation === 0 ? null : REV2_ISOLATION_KEYWORDS[isolation],
    textDecorationBits,
    selectionStyle: (flags & REV2_FLAG.SELECTION_STYLE_BIT) !== 0,
    textGradientRef,
    radiusPercent: (flags >>> REV2_FLAG.RADIUS_PERCENT_SHIFT) & REV2_FLAG.RADIUS_PERCENT_MASK,
    outlineStyle,
    outlineStyleKeyword: outlineStyle === 0 ? null : REV2_OUTLINE_STYLE_KEYWORDS[outlineStyle],
    outlineWidthPresent: (flags & REV2_FLAG.OUTLINE_WIDTH_PRESENT_BIT) !== 0,
    backgroundClipText,
    backgroundClipKeyword: backgroundClipText ? 'text' : null,
  });
}

export const LEGACY_DISPLAY_KEYWORDS = Object.freeze([
  'none', 'block', 'inline', 'inline-block', 'flex', 'inline-flex', 'grid', 'inline-grid',
  'contents', 'table', 'inline-table', 'table-row-group', 'table-header-group',
  'table-footer-group', 'table-row', 'table-cell', 'table-column-group', 'table-column',
  'table-caption',
]);

/** Rev1 word 120 expectation from a legacy 80-word display code. */
export function displayOverrideCodeFromLegacyCode(code) {
  const keyword = LEGACY_DISPLAY_KEYWORDS[Number(code)];
  if (keyword === undefined) return null;
  return SIDE_DISPLAY_OVERRIDE[keyword];
}

/** Rev1 word 121 expectation from an effective `text-overflow` raw value. */
export function textOverflowCode(raw) {
  if (raw === undefined || raw === null) return TEXT_OVERFLOW.unset;
  const text = String(raw).trim().toLowerCase();
  if (text === 'clip') return TEXT_OVERFLOW.clip;
  if (text === 'ellipsis') return TEXT_OVERFLOW.ellipsis;
  return TEXT_OVERFLOW.unset;
}

/**
 * Rev1 words 122/123 expectation from an effective `vertical-align` raw
 * value, mirroring M117 `sideVerticalAlignPayload` (zero -> px 0; plain
 * px/%/em/rem/vw/vh; keywords/calc/ch/invalid -> unset 0/0).
 */
export function verticalAlignFromRaw(raw) {
  if (typeof raw !== 'string') return { unit: 0, valueBits: 0 };
  const text = raw.trim().replace(/\s*!important\s*$/i, '').trim().toLowerCase();
  if (!text) return { unit: 0, valueBits: 0 };
  if (/^[+-]?0+(?:\.0*)?$/.test(text)) return { unit: VERTICAL_ALIGN_UNIT.px, valueBits: 0 };
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|%|em|rem|vw|vh)$/.exec(text);
  if (!m) return { unit: 0, valueBits: 0 };
  const unit = VERTICAL_ALIGN_UNIT[m[2] === '%' ? 'percent' : m[2]];
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return { unit: 0, valueBits: 0 };
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) return { unit: 0, valueBits: 0 };
  return { unit, valueBits: f32Bits(rounded) };
}

/** M117 `sideTransformPctFlagsFromV2Row` derivation from a transforms row. */
export function transformPctFlagsFromRow(row) {
  if (!row || typeof row !== 'object') return 0;
  const matrix = row.matrix;
  if (!matrix || typeof matrix.length !== 'number' || matrix.length !== 6) return 0;
  for (let i = 0; i < 6; i += 1) {
    if (!Number.isFinite(Number(matrix[i]))) return 0;
  }
  const readPct = (value) => {
    if (value === undefined || value === null) return 0;
    const n = Number(value);
    return Number.isFinite(n) ? n : NaN;
  };
  const tx = readPct(row.translatePercentX);
  const ty = readPct(row.translatePercentY);
  const cx = readPct(row.translatePercentCrossX);
  const cy = readPct(row.translatePercentCrossY);
  if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(cx) || !Number.isFinite(cy)) return 0;
  let flags = 0;
  if (tx !== 0 || cx !== 0) flags |= TRANSFORM_PCT.translateX;
  if (ty !== 0 || cy !== 0) flags |= TRANSFORM_PCT.translateY;
  return flags & TRANSFORM_PCT.mask;
}

/** Expected rev1 word 125 for a 128-word record + transforms table rows. */
export function expectedTransformPctFlags(words, transformsTable) {
  const ref = Number(words[110]) >>> 0;
  if (ref === 0) return 0;
  if (!Array.isArray(transformsTable)) return null;
  const row = transformsTable[ref - 1];
  if (!row) return null;
  return transformPctFlagsFromRow(row);
}
