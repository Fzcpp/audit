/**
 * Adapter from the air-compiler rule table (`extractRulesFromPage` output,
 * see css-extract.mjs) to the precompiled APR1 rule-table rule shape
 * (encoded by precompiled-rules.mjs, consumed by the Rust style kernel
 * resolver via `createStyleKernelResolver` in src/air-style/kernel-resolver.mjs).
 *
 * Shapes bridged here:
 *
 *   - selector: producer emits `selectorKey` (canonical serialized selector
 *     text) plus a compiler AST (`selectorAst`, `type`-discriminated). The
 *     resolver rule shape accepts a selector string or its own
 *     `kind`-discriminated AST (`selector` is the AST object for precompiled
 *     rules). We map the compiler AST directly to the resolver AST and pass
 *     that as `rule.selector`, so the resolver never re-tokenizes selector
 *     text for adapted rules. `selectorKey` is kept on the adapted rule and
 *     in the list AST `text` field as metadata.
 *     Selector-list branches the runtime matcher cannot represent (e.g.
 *     `:lang()`, `:dir()`, `:link`, namespaced attributes) are dropped per
 *     branch with a structured diagnostic `{ selectorKey, reason, order,
 *     branchIndex? }`; a rule whose branches all fail is skipped instead of
 *     throwing the batch. Type/universal namespace prefixes are dropped like
 *     the runtime parser does.
 *
 *     PARSE-1b: when a rule carries no usable compiler AST (the `selectorKey`
 *     string path), resolver selector parsing is `parseResolverSelectorList`,
 *     which is REQUIRED to run through the Rust selector-parse kernel
 *     (`crates/audit-core/dist/audit_core.wasm`, unified core ABI 5,
 *     selector namespace ABI 1, decoded by the CSP1 program decoder in
 *     `src/air-style/selector.mjs`). The kernel is instantiated lazily via
 *     `node:fs`; a missing wasm, missing `air_style_selector_*` exports, ABI
 *     mismatch or kernel-internal failure fails closed with the typed
 *     `SelectorKernelUnavailableError`. Kernel syntax errors surface as the
 *     kernel's `SelectorError` (message and UTF-16 position match the JS
 *     oracle) and are recorded as `invalid-selector <message>` diagnostics.
 *     The JS parser (`parseSelectorList` from `src/air-style/selector.mjs`)
 *     is reachable only through the explicit `{ parser: 'js' }` option used
 *     by oracle parity tests, never on the default path.
 *
 *   - declarations: producer emits `{ prop, raw, important, kind, normalized }`;
 *     the resolver rule shape reads `{ prop, value, important }`. `raw` ->
 *     `value` for every kind (the faithful carrier), re-appending
 *     ` !important` when the boolean is set and the raw text does not already
 *     carry it. Color values are passed through verbatim: the Rust value
 *     kernel parser reached via `value-core-adapter.mjs parseColor` parses
 *     hex, named colors, `rgb()`/`rgba()`, `hsl()`/`hsla()`, `hwb()`,
 *     `lab()`, `lch()`, `oklab()`, `oklch()`, `color(srgb ...)` and
 *     `color-mix(in srgb|srgb-linear, ...)`, so the compiler's 8-bit
 *     `normalized` channels (0-255 integers, lossy) are never forwarded.
 *   - media: producer emits `{ minWidth?, maxWidth?, minHeight?,
 *     maxHeight? }` objects or null, which `matchesMedia` accepts; passed
 *     through unchanged.
 *
 * `supports` / `container` condition strings are preserved on the adapted
 * rules as documented metadata (APR1 metadata slots; the resolver ignores
 * unknown rule fields).
 *
 * Node build-tool module (PARSE-1b): the resolver-selector string parse path
 * runs through the Rust selector-parse kernel (`parseResolverSelectorList`),
 * which reads `crates/audit-core/dist/audit_core.wasm` (unified core ABI 5)
 * via `node:fs` and decodes the CSP1 program with `src/air-style/selector.mjs`.
 * The JS parser is reachable only through the explicit `{ parser: 'js' }`
 * option used by oracle parity tests; it is never the default.
 */

import { readFileSync } from 'node:fs';

import {
  SelectorError,
  SelectorKernelError,
  createSelectorKernelParser,
  parseSelectorList,
} from '../../src/air-style/selector.mjs';
import { serializeSelectorAst } from './selector-compile.mjs';

/**
 * Typed fail-closed error raised when the Rust selector-parse kernel is
 * unavailable (wasm missing, selector-parse exports absent, ABI mismatch) or
 * fails internally. Deliberately not a `SelectorError`/`SelectorMappingError`
 * so it aborts the bake instead of degrading to a skip diagnostic.
 */
export class SelectorKernelUnavailableError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SelectorKernelUnavailableError';
    this.code = typeof details.code === 'string' && details.code ? details.code : 'SELECTOR_KERNEL_UNAVAILABLE';
    if (details.cause !== undefined) this.cause = details.cause;
  }
}

const SELECTOR_KERNEL_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
let selectorKernelParser = null;

function describeParserSource(value) {
  if (value === null) return 'null';
  if (typeof value !== 'object') return typeof value;
  if (typeof value.mode === 'string') return `mode "${value.mode}"`;
  return 'object without mode';
}

function requireKernelParser(parser, label) {
  if (!parser || typeof parser !== 'object' || parser.mode !== 'kernel'
    || typeof parser.parseSelectorList !== 'function') {
    throw new SelectorKernelUnavailableError(
      `${label}: expected a kernel-mode selector parser (mode "kernel" with parseSelectorList), received ${describeParserSource(parser)}`,
      { code: 'SELECTOR_KERNEL_UNAVAILABLE' },
    );
  }
  return parser;
}

/**
 * Lazily instantiate the Rust selector-parse kernel from the committed
 * unified core `crates/audit-core/dist/audit_core.wasm` (unified core ABI 5,
 * selector namespace ABI 1) and return the frozen kernel-mode parser.
 * Missing wasm, missing selector-parse exports or an ABI mismatch fail closed
 * with `SelectorKernelUnavailableError`.
 * @returns {object} frozen parser `{ mode: 'kernel', abiVersion: 1, parseSelectorList }`
 */
export function loadSelectorKernelParser() {
  if (selectorKernelParser !== null) return selectorKernelParser;
  let bytes;
  try {
    bytes = readFileSync(SELECTOR_KERNEL_WASM_URL);
  } catch (err) {
    throw new SelectorKernelUnavailableError(
      `selector kernel wasm unavailable (${SELECTOR_KERNEL_WASM_URL.href}): ${err && err.message ? err.message : String(err)}`,
      { code: 'SELECTOR_KERNEL_UNAVAILABLE', cause: err },
    );
  }
  let parser;
  try {
    const module = new WebAssembly.Module(bytes);
    const instance = new WebAssembly.Instance(module, {});
    parser = createSelectorKernelParser({ exports: instance.exports, memory: instance.exports.memory });
  } catch (err) {
    throw new SelectorKernelUnavailableError(
      `selector kernel parser unavailable: ${err && err.message ? err.message : String(err)}`,
      { code: 'SELECTOR_KERNEL_UNAVAILABLE', cause: err },
    );
  }
  selectorKernelParser = requireKernelParser(parser, 'selector kernel wasm');
  return selectorKernelParser;
}

/**
 * Inject an already-instantiated kernel parser (tests / explicit host wiring).
 * JS-mode parsers are rejected fail-closed.
 */
export function setSelectorKernelParser(parser) {
  selectorKernelParser = requireKernelParser(parser, 'setSelectorKernelParser');
  return selectorKernelParser;
}

/** Drop the cached kernel parser so the next parse reloads it from wasm. */
export function clearSelectorKernelParser() {
  selectorKernelParser = null;
}

function resolveResolverParser(options) {
  if (options === undefined) return loadSelectorKernelParser();
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new SelectorKernelUnavailableError(
      'parseResolverSelectorList options must be an object: { parser: "js" } or { parser: kernelParser }',
      { code: 'SELECTOR_KERNEL_INVALID_OPTIONS' },
    );
  }
  if (options.parser === undefined) return loadSelectorKernelParser();
  if (options.parser === 'js') return null;
  return requireKernelParser(options.parser, 'parseResolverSelectorList options.parser');
}

/**
 * Parse resolver selector text into the `kind`-discriminated resolver AST
 * (`{ kind: 'list', selectors, specificity, text }`), identical in shape to
 * `src/air-style/selector.mjs` `parseSelectorList`.
 *
 * The default path REQUIRES the Rust selector-parse kernel: syntax errors
 * throw the kernel's `SelectorError` (message and UTF-16 position match the
 * JS oracle), kernel-internal/availability failures throw the typed
 * `SelectorKernelUnavailableError` (fail closed, no JS fallback). The JS
 * oracle runs only when `{ parser: 'js' }` is passed explicitly (oracle
 * parity tests).
 *
 * @param {string} selectorText
 * @param {{parser?: 'js'|object}} [options]
 * @returns {object} resolver `list` AST
 */
export function parseResolverSelectorList(selectorText, options) {
  const parser = resolveResolverParser(options);
  if (parser === null) return parseSelectorList(selectorText);
  try {
    return parser.parseSelectorList(selectorText);
  } catch (err) {
    if (err instanceof SelectorError) throw err;
    if (err instanceof SelectorKernelError) {
      throw new SelectorKernelUnavailableError(
        `selector kernel parse failed: ${err && err.message ? err.message : String(err)}`,
        { code: typeof err.code === 'string' && err.code ? err.code : 'SELECTOR_KERNEL_UNAVAILABLE', cause: err },
      );
    }
    throw err;
  }
}

// Predicate identifying CSS Color 4 color function syntax. The Rust value
// kernel parser reached via `value-core-adapter.mjs parseColor` parses all of
// these natively (hsl/hsla/hwb/lab/lch/oklab/oklch/color/color-mix), so
// declaration values pass through verbatim without rgb() rewriting; the
// predicate is exported for callers that count color-function passthrough.
const COLOR_FUNCTION_RE = /^(?:color-mix|hsl|hsla|lab|lch|oklch|oklab|color|hwb)\s*\(/i;

/**
 * Whether a declaration value uses CSS Color 4 color function syntax.
 * @param {*} value
 * @returns {boolean}
 */
export function isRuntimeUnsupportedColorValue(value) {
  if (typeof value !== 'string') return false;
  return COLOR_FUNCTION_RE.test(value.trim());
}

// Runtime matcher pseudo-class support (mirrors SIMPLE_PSEUDOS / NTH_PSEUDOS
// in src/air-style/selector.mjs). Pseudo-classes the compiler accepts but the
// runtime matcher cannot represent are recorded as skip diagnostics.
const RUNTIME_SIMPLE_PSEUDOS = new Set([
  'hover',
  'active',
  'focus',
  'focus-visible',
  'focus-within',
  'disabled',
  'checked',
  'enabled',
  'first-child',
  'last-child',
  'only-child',
  'first-of-type',
  'last-of-type',
  'only-of-type',
  'empty',
  'root',
]);

const RUNTIME_NTH_PSEUDOS = new Set([
  'nth-child',
  'nth-last-child',
  'nth-of-type',
  'nth-last-of-type',
]);

const RUNTIME_SELECTOR_LIST_PSEUDOS = new Set(['not', 'is', 'where']);
const RUNTIME_ATTR_OPS = new Set(['=', '~=', '|=', '^=', '$=', '*=']);
const MAX_MAPPING_DEPTH = 64;

/**
 * Closed set of selector skip-diagnostic prefixes. Every entry in
 * `skipped` / `diagnostics` starts with one of these; parity gates assert
 * that no rule is dropped silently.
 */
export const SELECTOR_SKIP_REASON_PREFIXES = Object.freeze([
  'rule is not an object',
  'missing selectorKey',
  'unsupported-pseudo-class :',
  'unsupported-attribute-namespace ',
  'unsupported-selector-ast ',
  'invalid-selector ',
]);

/**
 * Whether a skip reason belongs to the closed known-limitation set.
 * @param {*} reason
 * @returns {boolean}
 */
export function isKnownSelectorSkipReason(reason) {
  if (typeof reason !== 'string' || reason.length === 0) return false;
  return SELECTOR_SKIP_REASON_PREFIXES.some((prefix) => reason.startsWith(prefix));
}

/**
 * Structured diagnostic raised while mapping a compiler selector AST branch to
 * the runtime resolver AST shape. Carries the user-facing `reason` string from
 * the closed limitation set.
 */
export class SelectorMappingError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'SelectorMappingError';
    this.reason = reason;
  }
}

function mappingFail(reason) {
  throw new SelectorMappingError(reason);
}

function addSpec(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function compareSpec(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function maxSpec(a, b) {
  return compareSpec(a, b) >= 0 ? a : b;
}

function mapAttributePart(part) {
  if (part.namespace !== undefined && part.namespace !== null) {
    mappingFail(`unsupported-attribute-namespace [${part.namespace}|${String(part.name)}]`);
  }
  const name = typeof part.name === 'string' ? part.name.toLowerCase() : '';
  if (!name) mappingFail('unsupported-selector-ast attribute selector missing name');
  const op = part.op === undefined ? null : part.op;
  if (op !== null && !RUNTIME_ATTR_OPS.has(op)) {
    mappingFail(`unsupported-selector-ast unknown attribute operator "${String(op)}"`);
  }
  if (op === null) {
    return { kind: 'attr', name, op: null, value: null, caseInsensitive: false, specificity: [0, 1, 0] };
  }
  if (typeof part.value !== 'string') mappingFail('unsupported-selector-ast attribute selector missing value');
  return {
    kind: 'attr',
    name,
    op,
    value: part.value,
    caseInsensitive: part.insensitive === true || part.caseInsensitive === true,
    specificity: [0, 1, 0],
  };
}

function mapPseudoPart(part, depth) {
  const name = typeof part.name === 'string' ? part.name.toLowerCase() : '';
  if (!name) mappingFail('unsupported-selector-ast pseudo-class missing name');
  const arg = part.arg === undefined ? null : part.arg;
  if (RUNTIME_NTH_PSEUDOS.has(name)) {
    if (!arg || arg.type !== 'an-plus-b' || !Number.isFinite(arg.a) || !Number.isFinite(arg.b)) {
      mappingFail(`unsupported-selector-ast :${name}() missing an-plus-b argument`);
    }
    const simple = {
      kind: 'pseudo',
      name,
      a: arg.a,
      b: arg.b,
      arg: typeof arg.raw === 'string' ? arg.raw : `${arg.a}n+${arg.b}`,
      specificity: [0, 1, 0],
    };
    if (Array.isArray(arg.of) && arg.of.length > 0) {
      const of = arg.of.map((inner) => mapComplexSelector(inner, depth + 1));
      let best = [0, 0, 0];
      for (const selector of of) best = maxSpec(best, selector.specificity);
      simple.of = of;
      simple.specificity = addSpec([0, 1, 0], best);
    }
    return simple;
  }
  if (RUNTIME_SELECTOR_LIST_PSEUDOS.has(name)) {
    const selectors = arg && Array.isArray(arg.selectors) ? arg.selectors : null;
    if (!selectors || selectors.length === 0) {
      mappingFail(`unsupported-selector-ast :${name}() requires a selector list`);
    }
    const mapped = selectors.map((inner) => {
      if (inner && inner.type === 'compoundSelector') {
        const compound = mapCompoundSelector(inner, depth + 1);
        return {
          kind: 'complex',
          parts: [compound],
          combinators: [],
          specificity: compound.specificity.slice(),
          pseudoElement: null,
        };
      }
      return mapComplexSelector(inner, depth + 1);
    });
    let best = [0, 0, 0];
    for (const selector of mapped) best = maxSpec(best, selector.specificity);
    return {
      kind: 'pseudo',
      name,
      selectors: mapped,
      specificity: name === 'where' ? [0, 0, 0] : best.slice(),
    };
  }
  if (name === 'has') {
    const entries = arg && Array.isArray(arg.selectors) ? arg.selectors : null;
    if (!entries || entries.length === 0) {
      mappingFail('unsupported-selector-ast :has() requires a relative selector list');
    }
    const relatives = entries.map((entry) => {
      const anchor = entry && typeof entry.anchor === 'string' ? entry.anchor : ' ';
      if (anchor !== ' ' && anchor !== '>' && anchor !== '+' && anchor !== '~') {
        mappingFail(`unsupported-selector-ast :has() invalid anchor "${anchor}"`);
      }
      const inner = entry && entry.selector ? entry.selector : entry;
      return { anchor, selector: mapComplexSelector(inner, depth + 1) };
    });
    let best = [0, 0, 0];
    for (const relative of relatives) best = maxSpec(best, relative.selector.specificity);
    return {
      kind: 'pseudo',
      name: 'has',
      relatives,
      selectors: relatives.map((relative) => relative.selector),
      specificity: best.slice(),
    };
  }
  if (name === 'lang' || name === 'dir') {
    mappingFail(`unsupported-pseudo-class :${name}()`);
  }
  if (!RUNTIME_SIMPLE_PSEUDOS.has(name)) {
    mappingFail(`unsupported-pseudo-class :${name}${arg !== null ? '()' : ''}`);
  }
  if (arg !== null) mappingFail(`unsupported-selector-ast :${name}() takes no argument`);
  return { kind: 'pseudo', name, specificity: [0, 1, 0] };
}

function mapCompoundSelector(compound, depth) {
  if (depth > MAX_MAPPING_DEPTH) mappingFail('unsupported-selector-ast selector nesting too deep');
  if (!compound || compound.type !== 'compoundSelector'
    || !Array.isArray(compound.parts) || compound.parts.length === 0) {
    mappingFail('unsupported-selector-ast expected compoundSelector with parts');
  }
  const simples = [];
  let specificity = [0, 0, 0];
  for (const part of compound.parts) {
    if (!part || typeof part !== 'object') {
      mappingFail('unsupported-selector-ast selector part is not an object');
    }
    let mapped;
    switch (part.type) {
      case 'type': {
        if (typeof part.name !== 'string' || !part.name) {
          mappingFail('unsupported-selector-ast type selector missing name');
        }
        // Namespace prefixes are dropped like the runtime parser does.
        mapped = { kind: 'type', name: part.name.toUpperCase(), specificity: [0, 0, 1] };
        break;
      }
      case 'universal':
        mapped = { kind: 'universal', specificity: [0, 0, 0] };
        break;
      case 'id': {
        if (typeof part.name !== 'string' || !part.name) {
          mappingFail('unsupported-selector-ast id selector missing name');
        }
        mapped = { kind: 'id', name: part.name, specificity: [1, 0, 0] };
        break;
      }
      case 'class': {
        if (typeof part.name !== 'string' || !part.name) {
          mappingFail('unsupported-selector-ast class selector missing name');
        }
        mapped = { kind: 'class', name: part.name, specificity: [0, 1, 0] };
        break;
      }
      case 'attr':
        mapped = mapAttributePart(part);
        break;
      case 'pseudo':
        mapped = mapPseudoPart(part, depth);
        break;
      default:
        mappingFail(`unsupported-selector-ast unknown part type "${String(part.type)}"`);
    }
    simples.push(mapped);
    specificity = addSpec(specificity, mapped.specificity);
  }
  return { kind: 'compound', simples, pseudoElement: null, specificity };
}

function mapComplexSelector(complex, depth) {
  if (depth > MAX_MAPPING_DEPTH) mappingFail('unsupported-selector-ast selector nesting too deep');
  if (!complex || complex.type !== 'complexSelector'
    || !Array.isArray(complex.compounds) || complex.compounds.length === 0) {
    mappingFail('unsupported-selector-ast expected complexSelector with compounds');
  }
  const parts = complex.compounds.map((compound) => mapCompoundSelector(compound, depth + 1));
  const rawCombinators = Array.isArray(complex.combinators) ? complex.combinators : [];
  const combinators = [];
  for (const combinator of rawCombinators) {
    const value = typeof combinator === 'string'
      ? combinator
      : (combinator && typeof combinator.value === 'string' ? combinator.value : '');
    if (value !== ' ' && value !== '>' && value !== '+' && value !== '~') {
      mappingFail(`unsupported-selector-ast unknown combinator "${String(value)}"`);
    }
    combinators.push(value);
  }
  if (combinators.length !== parts.length - 1) {
    mappingFail('unsupported-selector-ast malformed complex selector combinator count');
  }
  let specificity = [0, 0, 0];
  for (const part of parts) specificity = addSpec(specificity, part.specificity);
  return { kind: 'complex', parts, combinators, specificity, pseudoElement: null };
}

/**
 * Map a compiler selector AST (`selectorList`, `type`-discriminated, see
 * selector-compile.mjs) to the runtime resolver AST (`list`, `kind`-
 * discriminated, see src/air-style/selector.mjs). Throws
 * `SelectorMappingError` with a reason from the closed limitation set when
 * any branch is not representable in the runtime matcher.
 * @param {object} ast
 * @param {string} [selectorKey]
 * @returns {object} resolver `list` AST
 */
export function mapCompilerSelectorAstToResolverAst(ast, selectorKey = '') {
  if (!ast || typeof ast !== 'object' || ast.type !== 'selectorList'
    || !Array.isArray(ast.selectors) || ast.selectors.length === 0) {
    throw new SelectorMappingError('unsupported-selector-ast missing or empty compiler selectorList');
  }
  const selectors = ast.selectors.map((complex) => mapComplexSelector(complex, 0));
  let specificity = [0, 0, 0];
  for (const selector of selectors) specificity = maxSpec(specificity, selector.specificity);
  return {
    kind: 'list',
    selectors,
    specificity,
    text: typeof selectorKey === 'string' ? selectorKey.trim() : '',
  };
}

function buildResolverSelector(rule, selectorKey, order) {
  const ast = rule.selectorAst;
  const compilerListUsable = ast && typeof ast === 'object' && ast.type === 'selectorList'
    && Array.isArray(ast.selectors) && ast.selectors.length > 0;
  if (compilerListUsable) {
    const kept = [];
    const keptTexts = [];
    const failures = [];
    for (let branchIndex = 0; branchIndex < ast.selectors.length; branchIndex += 1) {
      const branch = ast.selectors[branchIndex];
      try {
        kept.push(mapComplexSelector(branch, 0));
        try {
          keptTexts.push(serializeSelectorAst(branch));
        } catch {
          keptTexts.push('');
        }
      } catch (err) {
        failures.push({
          selectorKey,
          reason: err instanceof SelectorMappingError
            ? err.reason
            : `invalid-selector ${err && typeof err.message === 'string' ? err.message : String(err)}`,
          order,
          branchIndex,
        });
      }
    }
    if (kept.length === 0) {
      return { ast: null, failures, mode: 'compiler-ast' };
    }
    let specificity = [0, 0, 0];
    for (const selector of kept) specificity = maxSpec(specificity, selector.specificity);
    const text = failures.length === 0
      ? selectorKey.trim()
      : keptTexts.filter((part) => part.length > 0).join(', ');
    return {
      ast: {
        kind: 'list',
        selectors: kept,
        specificity,
        text,
      },
      failures,
      mode: 'compiler-ast',
    };
  }
  try {
    return { ast: parseResolverSelectorList(selectorKey), failures: [], mode: 'fallback-parse' };
  } catch (err) {
    // PARSE-1b fail-closed: kernel unavailability / ABI failures abort the
    // bake instead of degrading into a per-rule skip diagnostic.
    if (err instanceof SelectorKernelUnavailableError) throw err;
    return {
      ast: null,
      failures: [{
        selectorKey,
        reason: `invalid-selector ${err && typeof err.message === 'string' ? err.message : String(err)}`,
        order,
      }],
      mode: 'fallback-parse',
    };
  }
}

const IMPORTANT_SUFFIX_RE = /\s*!\s*important\s*$/i;

function adaptDeclaration(decl, counters) {
  if (!decl || typeof decl !== 'object') return null;
  const prop = typeof decl.prop === 'string' ? decl.prop : '';
  if (!prop) return null;
  let value = decl.raw === null || decl.raw === undefined ? '' : String(decl.raw);
  // M57 fast path: the color-function probe and the !important suffix scan
  // are pure string predicates over the value; gate both behind a cheap
  // `includes` pre-check so the common plain-value declaration pays neither
  // regex. Semantics are unchanged (`COLOR_FUNCTION_RE` is anchored, so a
  // value without `(`/`)`/color-name lead cannot match).
  if (value.includes('(') && isRuntimeUnsupportedColorValue(value)) {
    counters.colorFunctionPassthroughCount += 1;
  }
  const important = decl.important === true;
  // No `!` anywhere means the suffix regex cannot match — append without it.
  if (important && (!value.includes('!') || !IMPORTANT_SUFFIX_RE.test(value))) {
    value = `${value} !important`;
  }
  return { prop, value, important };
}

/**
 * Adapt air-compiler rule-table entries to the resolver rule-table input
 * shape consumed by the style kernel (`createStyleKernelResolver` in
 * src/air-style/kernel-resolver.mjs).
 * @param {Array<object>} rules producer rules (`{ selectorAst, selectorKey,
 *   media, supports, container, order, declarations }`)
 * @returns {{ rules: Array<object>, skipped: Array<{selectorKey: string|null,
 *   reason: string, order: number|null}>, diagnostics: Array<{selectorKey:
 *   string|null, reason: string, order: number|null, branchIndex?: number}>,
 *   stats: { inputRuleCount: number, outputRuleCount: number,
 *   skippedRuleCount: number, diagnosticCount: number, declarationCount:
 *   number, rewrittenColorCount: number, colorFunctionPassthroughCount:
 *   number, mappedSelectorAstCount: number, fallbackSelectorParseCount:
 *   number, droppedBranchCount: number } }}
 */
export function adaptCompilerRulesToResolver(rules) {
  if (!Array.isArray(rules)) {
    throw new TypeError('adaptCompilerRulesToResolver requires an array of compiler rules');
  }
  const adapted = [];
  const skipped = [];
  const diagnostics = [];
  const counters = { colorFunctionPassthroughCount: 0 };
  let declarationCount = 0;
  let mappedSelectorAstCount = 0;
  let fallbackSelectorParseCount = 0;
  let droppedBranchCount = 0;
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    const order = rule && typeof rule.order === 'number' && Number.isFinite(rule.order)
      ? rule.order
      : i;
    if (!rule || typeof rule !== 'object') {
      const diagnostic = { selectorKey: null, reason: 'rule is not an object', order };
      skipped.push({ selectorKey: diagnostic.selectorKey, reason: diagnostic.reason, order });
      diagnostics.push(diagnostic);
      continue;
    }
    const selectorKey = typeof rule.selectorKey === 'string' ? rule.selectorKey : '';
    if (!selectorKey.trim()) {
      const diagnostic = { selectorKey: selectorKey || null, reason: 'missing selectorKey', order };
      skipped.push({ selectorKey: diagnostic.selectorKey, reason: diagnostic.reason, order });
      diagnostics.push(diagnostic);
      continue;
    }
    const resolvedSelector = buildResolverSelector(rule, selectorKey, order);
    if (resolvedSelector.mode === 'compiler-ast') mappedSelectorAstCount += 1;
    else fallbackSelectorParseCount += 1;
    for (const diagnostic of resolvedSelector.failures) diagnostics.push(diagnostic);
    if (!resolvedSelector.ast) {
      const first = resolvedSelector.failures[0];
      skipped.push({ selectorKey, reason: first.reason, order });
      continue;
    }
    if (resolvedSelector.failures.length > 0) droppedBranchCount += resolvedSelector.failures.length;
    const declarations = [];
    const rawDeclarations = Array.isArray(rule.declarations) ? rule.declarations : [];
    for (const decl of rawDeclarations) {
      const adaptedDecl = adaptDeclaration(decl, counters);
      if (adaptedDecl) declarations.push(adaptedDecl);
    }
    declarationCount += declarations.length;
    adapted.push({
      selector: resolvedSelector.ast,
      selectorKey,
      declarations,
      media: rule.media === undefined ? null : rule.media,
      order,
      specificity: resolvedSelector.ast.specificity.slice(),
      supports: typeof rule.supports === 'string' && rule.supports ? rule.supports : null,
      container: typeof rule.container === 'string' && rule.container ? rule.container : null,
    });
  }
  return {
    rules: adapted,
    skipped,
    diagnostics,
    stats: {
      inputRuleCount: rules.length,
      outputRuleCount: adapted.length,
      skippedRuleCount: skipped.length,
      diagnosticCount: diagnostics.length,
      declarationCount,
      rewrittenColorCount: 0,
      colorFunctionPassthroughCount: counters.colorFunctionPassthroughCount,
      mappedSelectorAstCount,
      fallbackSelectorParseCount,
      droppedBranchCount,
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
