// Test-only reconstruction of the removed runtime CSS text compiler
// (`src/air-assembly/css-text.mjs` `compileCssTextsToRules`). The production
// runtime path now consumes baked APR1 rules; tests in scope that need the old
// text-compiled rule shape (selector strings, keyframes, imports, stats) use
// this helper so they keep exercising the resolver/assembly/host contracts.
import { parseCssTextToRules, splitTopLevelCss } from '../../src/air-assembly/css-text.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';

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
