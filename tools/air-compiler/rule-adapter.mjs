/**
 * Adapter from the air-compiler rule table (`extractRulesFromPage` output,
 * see css-extract.mjs) to the runtime `StyleResolver.setRules` input shape
 * (see src/air-style/resolver.mjs). The producer and consumer shapes differ
 * in four places, all bridged here:
 *
 *   - selector: producer emits `selectorKey` (canonical serialized selector
 *     text) plus a compiler AST (`selectorAst`, `type`-discriminated);
 *     the resolver accepts a selector string or its own `kind`-discriminated
 *     AST. We emit the `selectorKey` string and let the runtime parse it.
 *   - declarations: producer emits `{ prop, raw, important, kind,
 *     normalized }`; the resolver reads `{ prop, value, important }`.
 *     We map `raw` -> `value` for every kind (the faithful carrier) and
 *     re-append ` !important` when `important` is set (the compiler strips
 *     it from the normalized value but keeps the boolean).
 *   - colors: producer `normalized` channels are 0-255 integers while the
 *     runtime stores 0-1 floats, so `normalized` is never passed through
 *     verbatim. Worse, the runtime `parseColor` (src/air-style/values.mjs)
 *     does not understand `hsl()/hsla()/lab()/lch()/oklch()/oklab()/
 *     color()/hwb()` functions that the compiler normalizes to sRGB bytes; those
 *     declarations are rewritten to `rgb()/rgba()` text built from the
 *     0-255 channels divided by 255 (gamut was already clamped by the
 *     compiler; the rewrite is exact at 8-bit precision). All other color
 *     forms (hex, named, rgb()) pass through as `raw` and are re-parsed by
 *     the runtime losslessly.
 *   - media: producer emits `{ minWidth?, maxWidth?, minHeight?,
 *     maxHeight? }` objects or null, which `matchesMedia` already accepts;
 *     passed through unchanged.
 *
 * Selector expressiveness gap: the compiler accepts constructs the runtime
 * matcher cannot express (`:lang()/:dir()`, namespaces, and the remaining
 * simple pseudo-classes); `:is()/:where()/:has()` and `:nth-*:of` now parse
 * (M849). Feeding such a `selectorKey` string to `setRules` makes it throw
 * for the whole batch,
 * so each selector is validated here with the runtime parser and
 * unsupported rules are skipped and recorded instead of aborting the batch.
 *
 * `supports` / `container` condition strings have no slot in `setRules`
 * (the resolver ignores unknown rule fields); they are preserved on the
 * adapted rules as documented metadata for a future runtime consumer.
 *
 * Pure JS module: zero `node:` imports, zero external dependencies;
 * browser and Node can both import it.
 */

import { parseSelectorList } from '../../src/air-style/selector.mjs';

// Color functions the compiler normalizes but the runtime `parseColor`
// does not: `hsl()/hsla()/lab()/lch()/oklch()/oklab()/color()/color-mix()/hwb()`.
const RUNTIME_UNSUPPORTED_COLOR_FN_RE = /^(?:color-mix|hsl|hsla|lab|lch|oklch|oklab|color|hwb)\s*\(/i;

/**
 * Whether a declaration value uses a color function the runtime
 * `parseColor` cannot parse (and therefore needs the rgb() rewrite).
 * @param {*} value
 * @returns {boolean}
 */
export function isRuntimeUnsupportedColorValue(value) {
  if (typeof value !== 'string') return false;
  return RUNTIME_UNSUPPORTED_COLOR_FN_RE.test(value.trim());
}

function isValidNormalizedColor(normalized) {
  if (!normalized || typeof normalized !== 'object') return false;
  const { r, g, b, a } = normalized;
  return [r, g, b].every((v) => Number.isFinite(v) && v >= 0 && v <= 255)
    && (a === undefined || (Number.isFinite(a) && a >= 0 && a <= 1));
}

function colorToRgbText(normalized) {
  const r = Math.round(normalized.r);
  const g = Math.round(normalized.g);
  const b = Math.round(normalized.b);
  const a = normalized.a === undefined ? 1 : normalized.a;
  if (a >= 1) return `rgb(${r}, ${g}, ${b})`;
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

function adaptDeclaration(decl, counters) {
  if (!decl || typeof decl !== 'object') return null;
  const prop = typeof decl.prop === 'string' ? decl.prop : '';
  if (!prop) return null;
  let value = decl.raw === null || decl.raw === undefined ? '' : String(decl.raw);
  if (
    decl.kind === 'color'
    && isRuntimeUnsupportedColorValue(value)
    && isValidNormalizedColor(decl.normalized)
  ) {
    value = colorToRgbText(decl.normalized);
    counters.rewrittenColorCount += 1;
  }
  const important = decl.important === true;
  if (important && !/\s*!\s*important\s*$/i.test(value)) {
    value = `${value} !important`;
  }
  return { prop, value, important };
}

/**
 * Adapt air-compiler rule-table entries to `StyleResolver.setRules` input.
 * @param {Array<object>} rules producer rules (`{ selectorKey, media,
 *   supports, container, order, declarations }`)
 * @returns {{ rules: Array<object>, skipped: Array<{selectorKey: string|null,
 *   reason: string, order: number|null}>, stats: { inputRuleCount: number,
 *   outputRuleCount: number, skippedRuleCount: number,
 *   declarationCount: number, rewrittenColorCount: number } }}
 */
export function adaptCompilerRulesToResolver(rules) {
  if (!Array.isArray(rules)) {
    throw new TypeError('adaptCompilerRulesToResolver requires an array of compiler rules');
  }
  const adapted = [];
  const skipped = [];
  const counters = { rewrittenColorCount: 0 };
  let declarationCount = 0;
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    const order = rule && typeof rule.order === 'number' && Number.isFinite(rule.order)
      ? rule.order
      : i;
    if (!rule || typeof rule !== 'object') {
      skipped.push({ selectorKey: null, reason: 'rule is not an object', order });
      continue;
    }
    const selectorKey = typeof rule.selectorKey === 'string' ? rule.selectorKey : '';
    if (!selectorKey.trim()) {
      skipped.push({ selectorKey: selectorKey || null, reason: 'missing selectorKey', order });
      continue;
    }
    try {
      parseSelectorList(selectorKey);
    } catch (err) {
      skipped.push({
        selectorKey,
        reason: err && typeof err.message === 'string' ? err.message : String(err),
        order,
      });
      continue;
    }
    const declarations = [];
    const rawDeclarations = Array.isArray(rule.declarations) ? rule.declarations : [];
    for (const decl of rawDeclarations) {
      const adaptedDecl = adaptDeclaration(decl, counters);
      if (adaptedDecl) declarations.push(adaptedDecl);
    }
    declarationCount += declarations.length;
    adapted.push({
      selector: selectorKey,
      declarations,
      media: rule.media === undefined ? null : rule.media,
      order,
      supports: typeof rule.supports === 'string' && rule.supports ? rule.supports : null,
      container: typeof rule.container === 'string' && rule.container ? rule.container : null,
    });
  }
  return {
    rules: adapted,
    skipped,
    stats: {
      inputRuleCount: rules.length,
      outputRuleCount: adapted.length,
      skippedRuleCount: skipped.length,
      declarationCount,
      rewrittenColorCount: counters.rewrittenColorCount,
    },
  };
}

/**
 * Adapt a full `extractRulesFromPage` result (`{ rules, stats, ... }`).
 * @param {{rules: Array<object>}} result
 * @returns {ReturnType<typeof adaptCompilerRulesToResolver>}
 */
export function adaptExtractorResult(result) {
  if (!result || typeof result !== 'object' || !Array.isArray(result.rules)) {
    throw new TypeError('adaptExtractorResult requires an extractor result with a rules array');
  }
  return adaptCompilerRulesToResolver(result.rules);
}
