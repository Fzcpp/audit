/**
 * Pure-JS CSS text extraction for the AIR1 runtime assembly.
 *
 * Turns `<style>` text and injected CSS strings into the rule list accepted by
 * `air-style/resolver.mjs` (`StyleResolver.setRules`):
 *   { selector, declarations: [{ prop, value, important }], media, order }
 *
 * Supported: comments, qualified rules, declaration lists, `!important`, `@media <query>` blocks
 * (combined with any enclosing media query by distributing comma-separated query groups into the
 * cross-product of AND-combined groups). `@supports <condition>` blocks are recursed like
 * `@media` but leave the enclosing media query unchanged; the condition is NOT evaluated (the
 * engine has no supports evaluator), so nested rules and `@keyframes` are captured as if the
 * condition held. `@keyframes` blocks (top-level, inside `@media` or `@supports`) are
 * captured into the additive `keyframes` result field (`{name, frames}` records from
 * `air-style/values.mjs` `parseKeyframes` semantics) instead of producing rules; malformed
 * `@keyframes` blocks are skipped and counted in stats like other at-rules. Top-level
 * `@import` rules are collected (in source order) into the additive `imports` result field
 * (`{ href, media, order }` records; `media` is the trailing media-query text or null) instead
 * of producing rules; optional `layer` / `supports()` segments are skipped before the media tail.
 * A nested or malformed `@import` is skipped and counted. Other at-rules
 * (`@font-face`, `@layer`, ...) are skipped and counted in stats. Block comments are replaced
 * by a single space where the neighbouring characters would otherwise glue into a different
 * token; comment-like text inside quoted strings and `url(...)` tokens is preserved.
 * Invalid complex selectors are dropped individually (browser-like recovery); a rule whose
 * selector list has no valid complex selector left is skipped entirely.
 */

import { parseSelectorList } from '../air-style/selector.mjs';
import { parseKeyframes } from '../air-style/values.mjs';

/** Selector matching elements that must not produce layout/render boxes. */
export const NON_RENDERED_SELECTOR = 'head, style, script, meta, link, title, base, noscript, template';

/**
 * UA `[hidden]` attribute selector (HTML Standard UA stylesheet, M811).
 * Exported for callers/tests that need the selector text; the hiding
 * declaration itself lives at UA origin in the resolver
 * (`UA_HIDDEN_RULE`) because `BASE_HIDE_RULES` are fed as ordinary
 * author-origin rules — an author-origin `[hidden]` entry (specificity
 * [0,1,0]) would outrank low-specificity author display rules such as
 * `div { display: flex }` or `* { display: flex }`, while the UA rule must
 * lose to every author declaration regardless of specificity.
 */
export const HIDDEN_SELECTOR = '[hidden]';

/**
 * Base rules applied ahead of authored CSS (order far below author rules).
 * Deliberately no `[hidden]` entry here: assembly constructs its resolver
 * with UA defaults on, so the resolver's UA-origin `UA_HIDDEN_RULE` ([hidden] -> display:none)
 * already hides attribute carriers and loses to any author display rule,
 * including `*` and element selectors. (M811 round 2, P2-1.)
 */
export const BASE_HIDE_RULES = Object.freeze([
  Object.freeze({
    selector: NON_RENDERED_SELECTOR,
    declarations: Object.freeze([Object.freeze({ prop: 'display', value: 'none', important: false })]),
    media: null,
    order: -1000000,
  }),
]);

function isSpaceChar(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

const IDENT_CHAR_RE = /[A-Za-z0-9_-]/;
const HEX_RE = /[0-9A-Fa-f]/;
function isIdentChar(ch) {
  return ch !== undefined && (IDENT_CHAR_RE.test(ch) || ch.charCodeAt(0) >= 0x80);
}
function isHexChar(ch) {
  return ch !== undefined && HEX_RE.test(ch);
}

/** Width of the CSS escape starting at `i` (backslash included), or 0 when there is none. */
function consumeCssEscape(text, i) {
  if (text[i] !== '\\' || i + 1 >= text.length) return 0;
  if (isHexChar(text[i + 1])) {
    let end = i + 2;
    while (end < text.length && end - (i + 1) < 6 && isHexChar(text[end])) end += 1;
    if (end < text.length && isSpaceChar(text[end])) end += 1;
    return end - i;
  }
  return 2;
}

/** True when the `url(` token starting at `i` holds unquoted content (comments stay literal). */
function isBareUrlStart(text, i) {
  let j = i + 4;
  while (j < text.length && isSpaceChar(text[j])) j += 1;
  return text[j] !== '"' && text[j] !== "'";
}

const NON_GLUING_NEXT_DELIMS = new Set([
  ':', ';', ',', '{', '}', ')', ']', '>', '<', '=', '!', '?', '~', '|', '^', '$',
]);

function needsCommentBoundarySpace(prev, next) {
  if (!prev || !next || isSpaceChar(prev) || isSpaceChar(next)) return false;
  if (prev === '/' && next === '*') return true;
  if (NON_GLUING_NEXT_DELIMS.has(next)) return false;
  if (isIdentChar(prev)) {
    if (isIdentChar(next)) return true;
    return next === '(' || next === '/' || next === '%' || next === '+' || next === '.';
  }
  if (isIdentChar(next)) {
    return prev === '(' || prev === '[' || prev === '.' || prev === '+' || prev === '%' || prev === '@' || prev === '#';
  }
  return prev === '+' && (next === '+' || next === '.');
}

/**
 * Remove block comments while preserving string literals and bare url(...) verbatim. A closed
 * comment is replaced by a single space when its neighbours would otherwise glue into a different
 * token (name/number pairs, ident before `(`, `%`, `+`, `/`, `.`, or sign/prefix characters before
 * numbers/names); otherwise it is dropped entirely.
 */
export function stripCssComments(text) {
  const src = String(text == null ? '' : text);
  // M43 hot path: the common stylesheet/declaration text carries no comment
  // at all. A single indexOf probe returns the source verbatim (escape
  // semantics are untouched because nothing is ever re-scanned char by
  // char), skipping the per-character string building entirely on the
  // comment-free path. When a comment marker exists, a cheap state-only
  // probe of the prefix decides whether that first marker is a real
  // comment (normal state: bulk-copy the prefix and resume the scan there)
  // or is protected inside a string / escape / bare url(...) (fall back to
  // the full scan from the start, preserving historical semantics).
  const firstComment = src.indexOf('/*');
  if (firstComment < 0) return src;
  let out = '';
  let i = 0;
  {
    let state = 0; // 0 = normal, 1 = in string, 2 = in bare url(...)
    let quote = null;
    let protectedAt = false;
    let si = 0;
    while (si < firstComment) {
      const c = src[si];
      if (state === 1) {
        if (c === '\\') {
          const width = consumeCssEscape(src, si);
          si += width > 0 ? width : 1;
          if (si > firstComment) { protectedAt = true; break; }
          continue;
        }
        if (c === quote) { state = 0; quote = null; }
        si += 1;
        continue;
      }
      if (state === 2) {
        if (c === '\\') {
          const width = consumeCssEscape(src, si);
          si += width > 0 ? width : 1;
          if (si > firstComment) { protectedAt = true; break; }
          continue;
        }
        if (c === ')') state = 0;
        si += 1;
        continue;
      }
      if (c === '\\') {
        const width = consumeCssEscape(src, si);
        si += width > 0 ? width : 1;
        if (si > firstComment) { protectedAt = true; break; }
        continue;
      }
      if (c === '"' || c === "'") {
        state = 1;
        quote = c;
        si += 1;
        continue;
      }
      if (
        (c === 'u' || c === 'U') &&
        src.slice(si, si + 4).toLowerCase() === 'url(' &&
        !isIdentChar(src[si - 1]) &&
        isBareUrlStart(src, si)
      ) {
        state = 2;
        si += 4;
        continue;
      }
      si += 1;
    }
    if (!protectedAt && state === 0) {
      out = src.slice(0, firstComment);
      i = firstComment;
    }
  }
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      const width = consumeCssEscape(src, i);
      out += src.slice(i, width > 0 ? i + width : i + 1);
      i += width > 0 ? width : 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < src.length) {
        const inner = src[i];
        if (inner === '\\') {
          const width = consumeCssEscape(src, i);
          out += src.slice(i, width > 0 ? i + width : i + 1);
          i += width > 0 ? width : 1;
          continue;
        }
        out += inner;
        i += 1;
        if (inner === quote) break;
      }
      continue;
    }
    if (
      (ch === 'u' || ch === 'U') &&
      src.slice(i, i + 4).toLowerCase() === 'url(' &&
      !isIdentChar(src[i - 1]) &&
      isBareUrlStart(src, i)
    ) {
      let j = i + 4;
      out += src.slice(i, j);
      i = j;
      while (i < src.length) {
        const inner = src[i];
        if (inner === '\\') {
          const width = consumeCssEscape(src, i);
          out += src.slice(i, width > 0 ? i + width : i + 1);
          i += width > 0 ? width : 1;
          continue;
        }
        out += inner;
        i += 1;
        if (inner === ')') break;
      }
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) break;
      const prev = out.length > 0 ? out[out.length - 1] : '';
      const next = end + 2 < src.length ? src[end + 2] : '';
      if (needsCommentBoundarySpace(prev, next)) out += ' ';
      i = end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Find the matching closing brace index for the `{` at `openIndex` (string/escape aware). */
function findBlockEnd(text, openIndex) {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        const width = consumeCssEscape(text, i);
        if (width > 0) {
          i += width - 1;
          continue;
        }
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\') {
      const width = consumeCssEscape(text, i);
      if (width > 0) {
        i += width - 1;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Split a `url(...)` argument into {href, rest}; returns null when `args` is not a bare url() token. */
function extractUrlTarget(args) {
  const rest = String(args == null ? '' : args).trimStart();
  if (rest.length < 4 || rest.slice(0, 4).toLowerCase() !== 'url(') return null;
  let i = 4;
  while (i < rest.length && isSpaceChar(rest[i])) i += 1;
  if (rest[i] === '"' || rest[i] === "'") {
    const quote = rest[i];
    let j = i + 1;
    let href = '';
    while (j < rest.length) {
      const ch = rest[j];
      if (ch === '\\') {
        const width = consumeCssEscape(rest, j);
        if (width > 0) {
          href += rest.slice(j, j + width);
          j += width;
          continue;
        }
      }
      if (ch === quote) break;
      href += ch;
      j += 1;
    }
    if (j >= rest.length) return null;
    let k = j + 1;
    while (k < rest.length && isSpaceChar(rest[k])) k += 1;
    if (rest[k] !== ')') return null;
    return { href, rest: rest.slice(k + 1).trim() };
  }
  let j = i;
  let href = '';
  while (j < rest.length) {
    const ch = rest[j];
    if (ch === '\\') {
      const width = consumeCssEscape(rest, j);
      if (width > 0) {
        href += rest.slice(j, j + width);
        j += width;
        continue;
      }
    }
    if (ch === ')') break;
    href += ch;
    j += 1;
  }
  if (j >= rest.length) return null;
  return { href: href.trim(), rest: rest.slice(j + 1).trim() };
}

/** Find the matching `)` for the `(` at `openIndex` (quote/escape/paren-depth aware), or -1. */
function findMatchingParen(text, openIndex) {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        const width = consumeCssEscape(text, i);
        if (width > 0) {
          i += width - 1;
          continue;
        }
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\') {
      const width = consumeCssEscape(text, i);
      if (width > 0) {
        i += width - 1;
        continue;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Width of a `<layer-name>` token (`ident` with optional `.ident` parts) at `i`, or 0. */
function consumeLayerName(text, i) {
  let j = i;
  let sawIdent = false;
  while (j < text.length) {
    const ch = text[j];
    if (ch === '\\') {
      const width = consumeCssEscape(text, j);
      if (width <= 0) break;
      j += width;
      sawIdent = true;
      continue;
    }
    if (isIdentChar(ch)) {
      j += 1;
      sawIdent = true;
      continue;
    }
    if (
      ch === '.' &&
      sawIdent &&
      j + 1 < text.length &&
      (isIdentChar(text[j + 1]) || (text[j + 1] === '\\' && consumeCssEscape(text, j + 1) > 0))
    ) {
      j += 1;
      continue;
    }
    break;
  }
  return sawIdent ? j - i : 0;
}

/** Strip leading `layer` / `layer(...)` / `supports(...)` segments, returning remaining media text (or null if unclosed). */
function stripImportConditionTails(tail) {
  let rest = String(tail == null ? '' : tail).trim();
  while (rest) {
    const lower = rest.toLowerCase();
    if (lower.startsWith('supports(')) {
      const close = findMatchingParen(rest, rest.indexOf('('));
      if (close < 0) return null;
      rest = rest.slice(close + 1).trim();
      continue;
    }
    if (lower.startsWith('layer(')) {
      const close = findMatchingParen(rest, rest.indexOf('('));
      if (close < 0) return null;
      rest = rest.slice(close + 1).trim();
      continue;
    }
    if (/^layer(?![A-Za-z0-9_-])/i.test(rest)) {
      let j = 5;
      while (j < rest.length && isSpaceChar(rest[j])) j += 1;
      if (j < rest.length && !rest.slice(j).toLowerCase().startsWith('supports(') && rest[j] !== '(') {
        const nameLength = consumeLayerName(rest, j);
        j = nameLength > 0 ? j + nameLength : 5;
      }
      rest = rest.slice(j).trim();
      continue;
    }
    break;
  }
  return rest;
}

function parseImportMediaTail(rawTail) {
  const rest = stripImportConditionTails(rawTail);
  if (rest === null) return null;
  if (!rest) return { media: null };
  if (rest.includes('"') || rest.includes("'") || rest.includes(';') || rest.includes('{') || rest.includes('}')) {
    return null;
  }
  return { media: rest.replace(/\s+/g, ' ') };
}

/**
 * Parse an `@import` prelude body (text after the at-keyword) into {href, media}.
 * Optional `layer` / `supports()` segments are skipped; `media` is the trailing media-query text
 * (collapsed whitespace) or null when absent.
 */
export function parseCssImport(preludeBody) {
  const args = String(preludeBody == null ? '' : preludeBody).trim();
  if (!args) return null;
  const first = args[0];
  if (first === '"' || first === "'") {
    let j = 1;
    let href = '';
    while (j < args.length) {
      const ch = args[j];
      if (ch === '\\') {
        const width = consumeCssEscape(args, j);
        if (width > 0) {
          href += args.slice(j, j + width);
          j += width;
          continue;
        }
      }
      if (ch === first) break;
      href += ch;
      j += 1;
    }
    if (j >= args.length) return null;
    const tail = args.slice(j + 1).trim();
    if (extractUrlTarget(tail) !== null) return null;
    const media = parseImportMediaTail(tail);
    if (media === null) return null;
    return { href, media: media.media };
  }
  const url = extractUrlTarget(args);
  if (url === null || !url.href) return null;
  const media = parseImportMediaTail(url.rest);
  if (media === null) return null;
  return { href: url.href, media: media.media };
}

/** Split text at top-level delimiters (outside quotes, backslash escapes, parentheses, and brackets). */
export function splitTopLevelCss(text, delimiter) {
  const src = String(text == null ? '' : text);
  // M88: delimiter-free fast path. When the delimiter never occurs at the
  // top level the historical scan still returns the whole string as the
  // sole part — but its unconditional final `src.slice(start)` duplicates
  // the string, and every caller that immediately trims/maps the parts
  // (declaration parsing, media combining, selector validation) pays that
  // copy per block. `indexOf` finds the first occurrence; when the scan
  // would never split, the source itself is the single part. The probe
  // only short-circuits the no-split outcome: any delimiter present still
  // runs the full quote/escape/paren/bracket-aware scan verbatim, so
  // protected delimiters (quoted, escaped, nested) split identically.
  if (typeof delimiter === 'string' && delimiter.length === 1 && src.indexOf(delimiter) < 0) {
    return [src];
  }
  const parts = [];
  let start = 0;
  let quote = null;
  let paren = 0;
  let bracket = 0;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') {
        const width = consumeCssEscape(src, i);
        if (width > 0) {
          i += width - 1;
          continue;
        }
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\') {
      // Escaped delimiters (for example `.a\,b`) stay inside the current part.
      const width = consumeCssEscape(src, i);
      if (width > 0) {
        i += width - 1;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') {
      paren += 1;
      continue;
    }
    if (ch === ')') {
      if (paren > 0) paren -= 1;
      continue;
    }
    if (ch === '[') {
      bracket += 1;
      continue;
    }
    if (ch === ']') {
      if (bracket > 0) bracket -= 1;
      continue;
    }
    if (ch === delimiter && paren === 0 && bracket === 0) {
      parts.push(src.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(src.slice(start));
  return parts;
}

/**
 * Parse a declaration block (`a: 1px; b: red !important`) into normalized declarations.
 * Block comments are removed first with the same quote/url-preserving rules as
 * `stripCssComments`, so inline `style` strings parse identically to stylesheet rule blocks.
 */
export function parseCssDeclarations(blockText) {
  const out = [];
  const segments = splitTopLevelCss(stripCssComments(blockText), ';');
  for (const segment of segments) {
    const entry = segment.trim();
    if (!entry) continue;
    let colon = -1;
    let quote = null;
    let paren = 0;
    let bracket = 0;
    for (let i = 0; i < entry.length; i += 1) {
      const ch = entry[i];
      if (quote) {
        if (ch === '\\') {
          const width = consumeCssEscape(entry, i);
          if (width > 0) {
            i += width - 1;
            continue;
          }
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '\\') {
        const width = consumeCssEscape(entry, i);
        if (width > 0) {
          i += width - 1;
          continue;
        }
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '(') {
        paren += 1;
      } else if (ch === ')') {
        if (paren > 0) paren -= 1;
      } else if (ch === '[') {
        bracket += 1;
      } else if (ch === ']') {
        if (bracket > 0) bracket -= 1;
      } else if (ch === ':' && paren === 0 && bracket === 0) {
        colon = i;
        break;
      }
    }
    if (colon <= 0) continue;
    const prop = entry.slice(0, colon).trim();
    let value = entry.slice(colon + 1).trim();
    if (!prop || !value) continue;
    let important = false;
    const imp = /^([\s\S]*?)\s*!\s*important\s*$/i.exec(value);
    if (imp) {
      value = imp[1].trim();
      important = true;
    }
    if (!value) continue;
    out.push({ prop, value, important });
  }
  return out;
}

/**
 * Combine an enclosing @media query with a nested one. Comma-separated queries are OR groups in
 * CSS, so nesting distributes them into a cross-product of AND-combined groups:
 *   parent "screen, print" + child "(min-width: 500px)"
 *     -> "screen and (min-width: 500px), print and (min-width: 500px)"
 */
export function combineMediaQueries(parentMedia, query) {
  const child = String(query === undefined || query === null ? '' : query).trim();
  if (!parentMedia || !String(parentMedia).trim()) return child;
  const parents = splitTopLevelCss(parentMedia, ',').map((part) => part.trim()).filter(Boolean);
  const children = splitTopLevelCss(child, ',').map((part) => part.trim()).filter(Boolean);
  if (parents.length === 0) return children.join(', ');
  if (children.length === 0) return parents.join(', ');
  const groups = [];
  for (const parent of parents) {
    for (const nested of children) groups.push(`${parent} and ${nested}`);
  }
  return groups.join(', ');
}

/**
 * Parse a CSS text into resolver rule objects. `@keyframes` blocks are captured
 * into the additive `keyframes` field (source order; callers feed it to
 * `StyleResolver.setKeyframes`, where a later same-name block replaces an
 * earlier one) and produce no rules. `@import` rules are collected into the
 * additive `imports` field (`{href, media, order}`) instead of rules. Import `order` is a
 * monotonically increasing index across collected imports (independent of rule `order`).
 * @param {string} cssText
 * @param {{ startOrder?: number, startImportOrder?: number, parentMedia?: string|null }} [options]
 * @returns {{ rules: Array<object>, keyframes: Array<object>, imports: Array<object>, skippedRules: number, parseErrors: string[], nextOrder: number, nextImportOrder: number }}
 */
export function parseCssTextToRules(cssText, options = {}) {
  const state = {
    rules: [],
    keyframes: [],
    imports: [],
    skippedRules: 0,
    parseErrors: [],
    order: Number.isFinite(options.startOrder) ? Number(options.startOrder) : 0,
    importOrder: Number.isFinite(options.startImportOrder) ? Number(options.startImportOrder) : 0,
  };
  const parentMedia = typeof options.parentMedia === 'string' ? options.parentMedia : null;
  parseBlock(stripCssComments(cssText), parentMedia, state, parentMedia === null);
  return { rules: state.rules, keyframes: state.keyframes, imports: state.imports, skippedRules: state.skippedRules, parseErrors: state.parseErrors, nextOrder: state.order, nextImportOrder: state.importOrder };
}

function parseBlock(text, parentMedia, state, isTopLevel) {
  let i = 0;
  const n = text.length;
  while (i < n) {
    while (i < n && isSpaceChar(text[i])) i += 1;
    if (i >= n) break;
    if (text[i] === ';') {
      i += 1;
      continue;
    }
    if (text[i] === '}') {
      state.skippedRules += 1;
      state.parseErrors.push('unexpected "}"');
      i += 1;
      continue;
    }
    let j = i;
    let quote = null;
    let paren = 0;
    let bracket = 0;
    let terminator = null;
    while (j < n) {
      const ch = text[j];
      if (quote) {
        if (ch === '\\') {
          const width = consumeCssEscape(text, j);
          if (width > 0) {
            j += width;
            continue;
          }
        }
        if (ch === quote) quote = null;
        j += 1;
        continue;
      }
      if (ch === '\\') {
        const width = consumeCssEscape(text, j);
        if (width > 0) {
          j += width;
          continue;
        }
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        j += 1;
        continue;
      }
      if (ch === '(') {
        paren += 1;
        j += 1;
        continue;
      }
      if (ch === ')') {
        if (paren > 0) paren -= 1;
        j += 1;
        continue;
      }
      if (ch === '[') {
        bracket += 1;
        j += 1;
        continue;
      }
      if (ch === ']') {
        if (bracket > 0) bracket -= 1;
        j += 1;
        continue;
      }
      if (paren === 0 && bracket === 0) {
        if (ch === '{' || ch === ';' || ch === '}') {
          terminator = ch;
          break;
        }
      }
      j += 1;
    }
    if (terminator === null) {
      const rest = text.slice(i).trim();
      if (rest) {
        state.skippedRules += 1;
        state.parseErrors.push(`unterminated rule: ${rest.slice(0, 80)}`);
      }
      break;
    }
    const prelude = text.slice(i, j).trim();
    if (terminator === ';') {
      i = j + 1;
      if (prelude) {
        const at = /^@([A-Za-z-]+)\s*([\s\S]*)$/.exec(prelude);
        const name = at ? at[1].toLowerCase() : '';
        if (name === 'import') {
          if (!isTopLevel) {
            state.skippedRules += 1;
            state.parseErrors.push(`nested @import skipped: ${prelude.slice(0, 80)}`);
            continue;
          }
          const parsedImport = parseCssImport(at[2]);
          if (parsedImport === null) {
            state.skippedRules += 1;
            state.parseErrors.push(`malformed @import skipped: ${prelude.slice(0, 80)}`);
            continue;
          }
          state.imports.push({ href: parsedImport.href, media: parsedImport.media, order: state.importOrder });
          state.importOrder += 1;
          continue;
        }
        if (name === 'charset') continue;
        if (!prelude.startsWith('@')) {
          state.skippedRules += 1;
          state.parseErrors.push(`stray declaration list: ${prelude.slice(0, 80)}`);
        }
      }
      continue;
    }
    if (terminator === '}') {
      i = j + 1;
      if (prelude) {
        state.skippedRules += 1;
        state.parseErrors.push(`unexpected "}" after "${prelude.slice(0, 60)}"`);
      }
      continue;
    }
    const blockEnd = findBlockEnd(text, j);
    const block = blockEnd < 0 ? text.slice(j + 1) : text.slice(j + 1, blockEnd);
    i = blockEnd < 0 ? n : blockEnd + 1;
    if (!prelude) {
      state.skippedRules += 1;
      continue;
    }
    if (prelude.startsWith('@')) {
      const at = /^@([A-Za-z-]+)\s*([\s\S]*)$/.exec(prelude);
      const name = at ? at[1].toLowerCase() : '';
      const query = at ? at[2].trim() : '';
      if (name === 'media') {
        if (!query) {
          state.skippedRules += 1;
          state.parseErrors.push('@media without query skipped');
          continue;
        }
        const combined = combineMediaQueries(parentMedia, query);
        if (blockEnd < 0) {
          state.skippedRules += 1;
          state.parseErrors.push('@media block missing closing brace');
          continue;
        }
        parseBlock(block, combined, state, false);
        continue;
      }
      if (name === 'supports') {
        if (!query) {
          state.skippedRules += 1;
          state.parseErrors.push('@supports without condition skipped');
          continue;
        }
        if (blockEnd < 0) {
          state.skippedRules += 1;
          state.parseErrors.push('@supports block missing closing brace');
          continue;
        }
        parseBlock(block, parentMedia, state, false);
        continue;
      }
      if (name === 'keyframes' || name === '-webkit-keyframes' || name === '-moz-keyframes' || name === '-ms-keyframes' || name === '-o-keyframes') {
        if (blockEnd < 0) {
          state.skippedRules += 1;
          state.parseErrors.push('@keyframes block missing closing brace');
          continue;
        }
        const parsed = parseKeyframes(`${prelude} { ${block} }`);
        if (parsed === null || parsed.length === 0) {
          state.skippedRules += 1;
          state.parseErrors.push(`malformed @keyframes skipped: ${prelude.slice(0, 60)}`);
          continue;
        }
        for (const entry of parsed) state.keyframes.push(entry);
        continue;
      }
      state.skippedRules += 1;
      continue;
    }
    const selector = prelude.replace(/\s+/g, ' ').trim();
    const declarations = parseCssDeclarations(block);
    if (!selector || declarations.length === 0) {
      state.skippedRules += 1;
      continue;
    }
    state.rules.push({
      selector,
      declarations,
      media: parentMedia,
      order: state.order,
    });
    state.order += 1;
  }
}

/** Collect CSS sources: inline `<style>` elements in doc order, then injected cssTexts. */
export function collectStyleTexts(doc, cssTexts = []) {
  const out = [];
  if (doc && typeof doc.querySelectorAll === 'function') {
    let styles = [];
    try {
      styles = doc.querySelectorAll('style') || [];
    } catch (_queryError) {
      styles = [];
    }
    for (const el of styles) {
      const text = el && typeof el.textContent === 'string' ? el.textContent : '';
      if (text.trim()) out.push(text);
    }
  }
  if (Array.isArray(cssTexts)) {
    for (const text of cssTexts) {
      if (typeof text === 'string' && text.trim()) out.push(text);
    }
  }
  return out;
}

/**
 * Compile CSS source texts into resolver rules. Each top-level complex selector in a selector list
 * is validated on its own and invalid ones are dropped individually (browser-like recovery); a rule
 * with no valid complex selector left is skipped and counted in skippedRules.
 * @param {string[]} cssTexts
 * @returns {{ rules: Array<object>, stats: object }}
 */
export function compileCssTextsToRules(cssTexts = []) {
  const state = {
    rules: [],
    keyframes: [],
    imports: [],
    skippedRules: 0,
    skippedSelectors: [],
    parseErrors: [],
    order: 0,
    importOrder: 0,
  };
  const sources = Array.isArray(cssTexts) ? cssTexts : [];
  let sourceIndex = 0;
  for (const text of sources) {
    if (typeof text !== 'string' || !text.trim()) {
      sourceIndex += 1;
      continue;
    }
    const parsed = parseCssTextToRules(text, { startOrder: state.order, startImportOrder: state.importOrder });
    state.order = parsed.nextOrder;
    state.importOrder = parsed.nextImportOrder;
    state.skippedRules += parsed.skippedRules;
    for (const message of parsed.parseErrors) state.parseErrors.push(`css[${sourceIndex}]: ${message}`);
    for (const rule of parsed.rules) state.rules.push(rule);
    if (Array.isArray(parsed.keyframes)) for (const entry of parsed.keyframes) state.keyframes.push(entry);
    if (Array.isArray(parsed.imports)) for (const entry of parsed.imports) state.imports.push(entry);
    sourceIndex += 1;
  }
  const validRules = [];
  const recordInvalidSelector = (selectorText, err) => {
    state.skippedSelectors.push({
      selector: selectorText.slice(0, 120),
      message: err && typeof err.message === 'string' ? err.message : String(err),
    });
  };
  for (const rule of state.rules) {
    const compact = String(rule.selector).trim();
    const parts = splitTopLevelCss(compact, ',').map((part) => part.trim());
    const kept = [];
    for (const part of parts) {
      if (!part) {
        recordInvalidSelector('', new Error('empty selector in selector list'));
        continue;
      }
      try {
        parseSelectorList(part);
        kept.push(part);
      } catch (err) {
        recordInvalidSelector(part, err);
      }
    }
    if (kept.length === 0) {
      state.skippedRules += 1;
      continue;
    }
    if (kept.length === parts.length) {
      validRules.push(rule);
    } else {
      validRules.push({ ...rule, selector: kept.join(', ') });
    }
  }
  return {
    rules: validRules,
    keyframes: state.keyframes,
    imports: state.imports,
    stats: {
      sourceCount: sources.length,
      ruleCount: validRules.length,
      keyframesCount: state.keyframes.length,
      imports: state.imports,
      skippedRules: state.skippedRules,
      skippedSelectors: state.skippedSelectors,
      parseErrors: state.parseErrors,
    },
  };
}
