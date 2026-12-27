/**
 * Table style property parsers (M869): `table-layout`, `border-collapse`,
 * `border-spacing`, `caption-side` and `empty-cells`.
 *
 * These five longhands have no StyleRecord slot (the stride is frozen at 80
 * words), so the resolver computes them into a node-keyed side record exposed
 * as `StyleResolver#getTableStyle` — mirroring the grid / box-extras side
 * tables. This module owns the value grammar only; the cascade (specificity,
 * order, inline priority, `!important`, `var()` resolution and the wide
 * keywords `inherit` / `initial` / `unset`) lives in `resolver.mjs` and runs
 * before these parsers see a declaration, so invalid declarations never reach
 * the side record (a valid lower-priority declaration still wins).
 *
 * Grammar (CSS Tables 3), aligned with the air-vnode style grammar
 * (`style-grammar.mjs`) and the `air-contracts/side-records.mjs` mirror
 * (M856/M858):
 *   - `table-layout`: `auto` | `fixed` (initial `auto`)
 *   - `border-collapse`: `collapse` | `separate` (initial `separate`)
 *   - `border-spacing`: one or two non-negative lengths, horizontal then
 *     vertical; a single length feeds both axes. Percentages and `auto` are
 *     not lengths here and are rejected (initial `0px`)
 *   - `caption-side`: `top` | `bottom` | `left` | `right` | `block-start` |
 *     `block-end` | `inline` | `inline-start` | `inline-end` (initial `top`)
 *   - `empty-cells`: `show` | `hide` (initial `show`)
 *
 * Keyword values are ASCII case-insensitive and normalize to lowercase.
 * `border-spacing` lengths keep the author token verbatim (unit case and all)
 * so downstream layout can resolve `em`/`rem`/`calc()` against its own
 * context, exactly like `parseObjectPosition`; a negative calc() that is
 * provably negative is rejected as invalid.
 *
 * `border-collapse` and `border-spacing` are inherited properties;
 * `table-layout`, `caption-side` and `empty-cells` are not. Inheritance
 * itself is applied by the resolver's generic inherited-property pass — this
 * module only parses values and builds the record from the effective map.
 *
 * Pure JS (browser / Node compatible): no host builtin module imports, no
 * host global access.
 */

import { evaluateCalc, parseLength, splitValueTokens } from './values.mjs';

/** Cascade property names, kebab-case as normalized by the resolver. */
export const TABLE_STYLE_PROPS = Object.freeze([
  'table-layout',
  'border-collapse',
  'border-spacing',
  'caption-side',
  'empty-cells',
]);

/** Side-record field for each cascade property. */
export const TABLE_STYLE_FIELDS_BY_PROP = Object.freeze({
  'table-layout': 'tableLayout',
  'border-collapse': 'borderCollapse',
  'border-spacing': 'borderSpacing',
  'caption-side': 'captionSide',
  'empty-cells': 'emptyCells',
});

/** Initial keyword per property (all five are non-inherited at the source). */
export const TABLE_STYLE_INITIAL = Object.freeze({
  tableLayout: 'auto',
  borderCollapse: 'separate',
  borderSpacing: '0px',
  captionSide: 'top',
  emptyCells: 'show',
});

export const TABLE_LAYOUT_KEYWORDS = Object.freeze(['auto', 'fixed']);
export const BORDER_COLLAPSE_KEYWORDS = Object.freeze(['collapse', 'separate']);
export const CAPTION_SIDE_KEYWORDS = Object.freeze([
  'top', 'bottom', 'left', 'right',
  'block-start', 'block-end',
  'inline', 'inline-start', 'inline-end',
]);
export const EMPTY_CELLS_KEYWORDS = Object.freeze(['show', 'hide']);

const TABLE_LAYOUT_SET = new Set(TABLE_LAYOUT_KEYWORDS);
const BORDER_COLLAPSE_SET = new Set(BORDER_COLLAPSE_KEYWORDS);
const CAPTION_SIDE_SET = new Set(CAPTION_SIDE_KEYWORDS);
const EMPTY_CELLS_SET = new Set(EMPTY_CELLS_KEYWORDS);

/**
 * Parse a `table-layout` value.
 * @param {*} text
 * @returns {string|null} `auto` | `fixed`, or null for anything else.
 */
export function parseTableLayout(text) {
  return parseTableKeyword(text, TABLE_LAYOUT_SET);
}

/**
 * Parse a `border-collapse` value.
 * @param {*} text
 * @returns {string|null} `collapse` | `separate`, or null for anything else.
 */
export function parseBorderCollapse(text) {
  return parseTableKeyword(text, BORDER_COLLAPSE_SET);
}

/**
 * Parse a `caption-side` value.
 * @param {*} text
 * @returns {string|null} one of `CAPTION_SIDE_KEYWORDS`, or null.
 */
export function parseCaptionSide(text) {
  return parseTableKeyword(text, CAPTION_SIDE_SET);
}

/**
 * Parse an `empty-cells` value.
 * @param {*} text
 * @returns {string|null} `show` | `hide`, or null for anything else.
 */
export function parseEmptyCells(text) {
  return parseTableKeyword(text, EMPTY_CELLS_SET);
}

function parseTableKeyword(text, keywords) {
  if (typeof text !== 'string') return null;
  const low = text.trim().toLowerCase();
  return keywords.has(low) ? low : null;
}

/**
 * Parse a `border-spacing` value into one or two length tokens (horizontal,
 * then vertical; a single token feeds both axes at the call site). Each token
 * must be a non-negative length: unitless zero, `px`/`em`/`rem`/`vw`/`vh`, or
 * a `calc()`/`clamp()`/`min()`/`max()` length expression that is not provably
 * negative. Percentages, `auto`/`none`, negative lengths and bare non-zero
 * numbers are rejected. Tokens are returned verbatim (trimmed).
 *
 * @param {*} text
 * @param {{parentFontSize?:number, rootFontSize?:number, viewport?:{width:number,height:number}, percentBase?:number}} [lengthCtx]
 *   resolve context for `calc()` tokens; without one, only provably
 *   negative expressions are rejected
 * @returns {string[]|null} 1–2 author tokens, or null for anything else.
 */
export function parseBorderSpacing(text, lengthCtx) {
  if (typeof text !== 'string') return null;
  const tokens = splitValueTokens(text.trim());
  if (tokens.length < 1 || tokens.length > 2) return null;
  const ctx = lengthCtx && typeof lengthCtx === 'object' ? lengthCtx : null;
  for (const token of tokens) {
    if (!isBorderSpacingToken(token, ctx)) return null;
  }
  return tokens;
}

function isBorderSpacingToken(token, lengthCtx) {
  const len = parseLength(token);
  if (!len || len.unit === 'auto' || len.unit === 'none' || len.unit === '%') return false;
  if (len.unit === 'calc') {
    if (token.includes('%')) return false;
    return isNonNegativeCalc(len.expression, lengthCtx);
  }
  return Number.isFinite(len.value) && len.value >= 0;
}

// A calc() token is invalid only when it is provably negative: with a real
// length context the value is evaluated directly; without one, evaluating at
// zero font/viewport bases and at very large bases brackets the sign —
// negative at both ends means provably negative, a sign flip means the
// result depends on the resolve context and the declaration stays valid
// (mirrors parseFlexBasis's provably-negative rejection).
function isNonNegativeCalc(expression, lengthCtx) {
  if (lengthCtx) {
    const res = evaluateCalc(expression, lengthCtx);
    return !!(res && res.unit === 'px' && Number.isFinite(res.value) && res.value >= 0);
  }
  const zeroRes = evaluateCalc(expression, {
    parentFontSize: 0,
    rootFontSize: 0,
    viewport: { width: 0, height: 0 },
    percentBase: 0,
  });
  if (!zeroRes || zeroRes.unit !== 'px' || !Number.isFinite(zeroRes.value)) return false;
  const bigRes = evaluateCalc(expression, {
    parentFontSize: 1000000,
    rootFontSize: 1000000,
    viewport: { width: 1000000, height: 1000000 },
    percentBase: 1000000,
  });
  if (!bigRes || bigRes.unit !== 'px' || Number.isNaN(bigRes.value)) return zeroRes.value >= 0;
  const bigValue = bigRes.value === Infinity ? 1 : bigRes.value;
  if (!Number.isFinite(bigValue)) return zeroRes.value >= 0;
  return !(zeroRes.value < 0 && bigValue < 0);
}

const TABLE_FIELD_PARSERS = Object.freeze({
  tableLayout: parseTableLayout,
  borderCollapse: parseBorderCollapse,
  captionSide: parseCaptionSide,
  emptyCells: parseEmptyCells,
});

/**
 * Build the table style side record from the resolver's effective longhand
 * map. Returns null when none of the five properties is declared (explicit
 * `initial`/`inherit` resets count as declarations); otherwise every field
 * is present, with undeclared fields at their initial value and invalid
 * effective values (only reachable through an explicit `inherit` copy that
 * failed to re-parse) falling back to the initial value as well.
 *
 * @param {Map<string, string>} effective post-cascade effective values
 * @param {Set<string>} declared longhands with an accepted declaration
 * @param {{parentFontSize?:number, rootFontSize?:number, viewport?:{width:number,height:number}, percentBase?:number}} [lengthCtx]
 * @returns {{tableLayout:string, borderCollapse:string, borderSpacing:string, captionSide:string, emptyCells:string}|null}
 */
export function buildTableStyle(effective, declared, lengthCtx) {
  let relevant = false;
  for (const prop of TABLE_STYLE_PROPS) {
    if (declared.has(prop) || effective.has(prop)) {
      relevant = true;
      break;
    }
  }
  if (!relevant) return null;
  const readKeyword = (prop, field) => {
    const raw = effective.get(prop);
    if (raw === undefined) return TABLE_STYLE_INITIAL[field];
    const parsed = TABLE_FIELD_PARSERS[field](raw);
    return parsed === null ? TABLE_STYLE_INITIAL[field] : parsed;
  };
  const spacingRaw = effective.get('border-spacing');
  let borderSpacing = TABLE_STYLE_INITIAL.borderSpacing;
  if (spacingRaw !== undefined) {
    const parsed = parseBorderSpacing(spacingRaw, lengthCtx);
    if (parsed !== null) borderSpacing = parsed.join(' ');
  }
  return {
    tableLayout: readKeyword('table-layout', 'tableLayout'),
    borderCollapse: readKeyword('border-collapse', 'borderCollapse'),
    borderSpacing,
    captionSide: readKeyword('caption-side', 'captionSide'),
    emptyCells: readKeyword('empty-cells', 'emptyCells'),
  };
}

/**
 * Validate one table style longhand value (used by the resolver's
 * side-table cascade filter so an invalid declaration is ignored before it
 * can win). CSS-wide keywords count as valid — the caller handles them.
 *
 * @param {string} prop kebab-case longhand name
 * @param {*} text
 * @param {{parentFontSize?:number, rootFontSize?:number, viewport?:{width:number,height:number}, percentBase?:number}} [lengthCtx]
 * @returns {boolean}
 */
export function isValidTableStyleValue(prop, text, lengthCtx) {
  switch (prop) {
    case 'table-layout': return parseTableLayout(text) !== null;
    case 'border-collapse': return parseBorderCollapse(text) !== null;
    case 'border-spacing': return parseBorderSpacing(text, lengthCtx) !== null;
    case 'caption-side': return parseCaptionSide(text) !== null;
    case 'empty-cells': return parseEmptyCells(text) !== null;
    default: return false;
  }
}
