/**
 * M318: local mirror of the M272 kernel gap-word oracle
 * (`test/air-style-kernel/gap-oracle.mjs`) used by the air-assembly kernel-mode
 * parity suite. Kept local because test/air-assembly's import allowlist
 * (assembly-failures.test.mjs) forbids imports from sibling test directories.
 *
 * M272: the Rust style kernel fills the existing StyleRecord v2 gap words
 * (order 65/66, align-content 70, aspect-ratio 73/74, vertical-align keyword 85)
 * from its computed effective declarations while the JS emitter leaves them
 * unset; the JS expected row overlays these words derived from the JS resolver
 * effective map, mirroring the kernel parity suite. Keep in sync with the
 * canonical oracle.
 */

import {
  STYLE_V2_ENUM,
  STYLE_V2_KIND,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';

/** `ALIGN_CONTENT_KEYWORDS` in src/air-assembly/layout-options.mjs. */
const ALIGN_CONTENT_KEYWORDS = new Set([
  'stretch', 'normal', 'center', 'end', 'flex-end', 'start', 'flex-start',
  'space-between', 'space-around', 'space-evenly',
]);

function cleanCssKeyword(raw) {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim().toLowerCase().replace(/\s*!important\s*$/i, '').trim();
  return value === '' ? undefined : value;
}

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

function f32Bits(value) {
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) return null;
  f32Scratch[0] = rounded === 0 ? 0 : rounded;
  return u32Scratch[0] >>> 0;
}

/** Mirrors `normalizeFlexOrderBypass` in layout-options.mjs. */
function parseOrderValue(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim().replace(/\s*!important\s*$/i, '').trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(text)) return null;
  const numeric = Number(text);
  if (!Number.isFinite(numeric)) return null;
  const truncated = Math.trunc(numeric);
  if (!Number.isFinite(truncated)) return null;
  // StyleRecord word 66 is an i32 payload; out-of-range values are not
  // representable in the existing output (the kernel leaves the words unset).
  if (truncated < -2147483648 || truncated > 2147483647) return null;
  return truncated === 0 ? 0 : truncated;
}

const ASPECT_RATIO_NUMBER_RE = /^\+?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

function parseAspectRatioComponent(text) {
  const t = String(text).trim();
  if (!ASPECT_RATIO_NUMBER_RE.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Mirrors `parseAspectRatio` in src/air-layout/rust-layout.mjs (string form). */
function parseAspectRatioRatio(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().replace(/\s*!important\s*$/i, '').trim().toLowerCase();
  if (!s || s === 'auto') return null;
  const parts = s.split('&&').map((p) => p.trim());
  if (parts.length === 2) {
    const nonAuto = parts.filter((p) => p !== 'auto');
    if (nonAuto.length !== 1 || !nonAuto[0]) return null;
    s = nonAuto[0];
  } else if (parts.length > 2) {
    return null;
  }
  if (s === 'auto') return null;
  const slash = s.split('/');
  if (slash.length > 2) return null;
  if (slash.length === 1) return parseAspectRatioComponent(slash[0]);
  const w = parseAspectRatioComponent(slash[0]);
  const h = parseAspectRatioComponent(slash[1]);
  if (w == null || h == null || !(h > 0)) return null;
  return w / h;
}

function verticalAlignKeywordCode(raw) {
  const keyword = cleanCssKeyword(raw);
  if (keyword === undefined) return 0;
  const code = STYLE_V2_ENUM.verticalAlign[keyword];
  return code === undefined ? 0 : code;
}

function alignContentCode(raw) {
  const keyword = cleanCssKeyword(raw);
  if (keyword === undefined || !ALIGN_CONTENT_KEYWORDS.has(keyword)) return 0;
  const code = STYLE_V2_ENUM.alignment[keyword];
  return code === undefined ? 0 : code;
}

/** Expected gap word payloads derived from a JS resolver `effective` Map. */
function expectedGapWordsFromEffective(effective) {
  const out = {
    orderKind: 0,
    orderValue: 0,
    alignContent: 0,
    aspectRatioKind: 0,
    aspectRatioValue: 0,
    verticalAlignKeyword: 0,
  };
  if (!effective || typeof effective.get !== 'function') return out;
  const orderRaw = effective.get('order');
  if (typeof orderRaw === 'string') {
    const order = parseOrderValue(orderRaw);
    if (order !== null) {
      out.orderKind = STYLE_V2_KIND.order.integer;
      out.orderValue = order >>> 0;
    }
  }
  const alignRaw = effective.get('align-content');
  if (typeof alignRaw === 'string') out.alignContent = alignContentCode(alignRaw);
  const ratioRaw = effective.get('aspect-ratio');
  if (typeof ratioRaw === 'string') {
    const ratio = parseAspectRatioRatio(ratioRaw);
    if (ratio !== null) {
      const bits = f32Bits(ratio);
      if (bits !== null) {
        out.aspectRatioKind = STYLE_V2_KIND.aspectRatio.ratio;
        out.aspectRatioValue = bits;
      }
    }
  }
  const valignRaw = effective.get('vertical-align');
  if (typeof valignRaw === 'string') out.verticalAlignKeyword = verticalAlignKeywordCode(valignRaw);
  return out;
}

/** Overlay the JS-oracle gap words onto a JS-emitter record in place. */
export function applyGapWords(words, effective) {
  words[STYLE_V2_WORD.ORDER_KIND] = 0;
  words[STYLE_V2_WORD.ORDER_VALUE] = 0;
  words[STYLE_V2_WORD.ALIGN_CONTENT] = 0;
  words[STYLE_V2_WORD.ASPECT_RATIO_KIND] = 0;
  words[STYLE_V2_WORD.ASPECT_RATIO_VALUE] = 0;
  words[STYLE_V2_WORD.VERTICAL_ALIGN] = 0;
  const gap = expectedGapWordsFromEffective(effective);
  words[STYLE_V2_WORD.ORDER_KIND] = gap.orderKind;
  words[STYLE_V2_WORD.ORDER_VALUE] = gap.orderValue;
  words[STYLE_V2_WORD.ALIGN_CONTENT] = gap.alignContent;
  words[STYLE_V2_WORD.ASPECT_RATIO_KIND] = gap.aspectRatioKind;
  words[STYLE_V2_WORD.ASPECT_RATIO_VALUE] = gap.aspectRatioValue;
  words[STYLE_V2_WORD.VERTICAL_ALIGN] = gap.verticalAlignKeyword;
  return words;
}
