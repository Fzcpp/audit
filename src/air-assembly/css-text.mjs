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
 * `@keyframes` blocks are skipped and counted in stats like other at-rules. Other at-rules
 * (`@font-face`, `@layer`, `@import`, ...) are skipped and counted in stats.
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

/** Remove block comments while preserving string literals verbatim. */
export function stripCssComments(text) {
  const src = String(text == null ? '' : text);
  let out = '';
  let quote = null;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) {
        out += src[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    out += ch;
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
      if (ch === '\\' && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) {
      i += 1;
      continue;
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

/** Split text at top-level delimiters (outside quotes, backslash escapes, parentheses, and brackets). */
export function splitTopLevelCss(text, delimiter) {
  const src = String(text == null ? '' : text);
  const parts = [];
  let start = 0;
  let quote = null;
  let paren = 0;
  let bracket = 0;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\' && i + 1 < src.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < src.length) {
      // Escaped delimiters (for example `.a\,b`) stay inside the current part.
      i += 1;
      continue;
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

/** Parse a declaration block (`a: 1px; b: red !important`) into normalized declarations. */
export function parseCssDeclarations(blockText) {
  const out = [];
  const segments = splitTopLevelCss(blockText, ';');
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
        if (ch === '\\' && i + 1 < entry.length) {
          i += 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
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
    const imp = /^(.*?)\s*!\s*important\s*$/i.exec(value);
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
 * earlier one) and produce no rules.
 * @param {string} cssText
 * @param {{ startOrder?: number, parentMedia?: string|null }} [options]
 * @returns {{ rules: Array<object>, keyframes: Array<object>, skippedRules: number, parseErrors: string[] }}
 */
export function parseCssTextToRules(cssText, options = {}) {
  const state = {
    rules: [],
    keyframes: [],
    skippedRules: 0,
    parseErrors: [],
    order: Number.isFinite(options.startOrder) ? Number(options.startOrder) : 0,
  };
  const parentMedia = typeof options.parentMedia === 'string' ? options.parentMedia : null;
  parseBlock(stripCssComments(cssText), parentMedia, state);
  return { rules: state.rules, keyframes: state.keyframes, skippedRules: state.skippedRules, parseErrors: state.parseErrors, nextOrder: state.order };
}

function parseBlock(text, parentMedia, state) {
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
        if (ch === '\\' && j + 1 < n) {
          j += 2;
          continue;
        }
        if (ch === quote) quote = null;
        j += 1;
        continue;
      }
      if (ch === '\\' && j + 1 < n) {
        j += 2;
        continue;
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
      if (prelude && !prelude.startsWith('@')) {
        state.skippedRules += 1;
        state.parseErrors.push(`stray declaration list: ${prelude.slice(0, 80)}`);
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
        parseBlock(block, combined, state);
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
        parseBlock(block, parentMedia, state);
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
    skippedRules: 0,
    skippedSelectors: [],
    parseErrors: [],
    order: 0,
  };
  const sources = Array.isArray(cssTexts) ? cssTexts : [];
  let sourceIndex = 0;
  for (const text of sources) {
    if (typeof text !== 'string' || !text.trim()) {
      sourceIndex += 1;
      continue;
    }
    const parsed = parseCssTextToRules(text, { startOrder: state.order });
    state.order = parsed.nextOrder;
    state.skippedRules += parsed.skippedRules;
    for (const message of parsed.parseErrors) state.parseErrors.push(`css[${sourceIndex}]: ${message}`);
    for (const rule of parsed.rules) state.rules.push(rule);
    if (Array.isArray(parsed.keyframes)) for (const entry of parsed.keyframes) state.keyframes.push(entry);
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
    stats: {
      sourceCount: sources.length,
      ruleCount: validRules.length,
      keyframesCount: state.keyframes.length,
      skippedRules: state.skippedRules,
      skippedSelectors: state.skippedSelectors,
      parseErrors: state.parseErrors,
    },
  };
}
