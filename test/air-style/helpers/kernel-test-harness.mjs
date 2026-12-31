/**
 * SRH kernel test harness (test-only): unified, kernel-only style resolution
 * helper for migrating tests off `new StyleResolver()` onto the Rust style
 * kernel facade (`createStyleKernelResolver`).
 *
 * Every resolve/cascade runs inside the committed unified core wasm
 * `crates/audit-core/dist-v5/audit_core.wasm`; this module contains no JS
 * cascade and never imports the JS `StyleResolver`.
 *
 * Usage:
 *   import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
 *   const h = createKernelTestHarness([{ selector: '.a', declarations: { color: 'red' } }]);
 *   h.resolveTree(root, { viewport: { width: 1000, height: 800 } });
 *   const row = h.getStyleRecordV2(node); // 128-word StyleRecord v2 row
 *   h.setRules([...]); // re-encodes APR1 bytes + builds a new kernel session
 *   h.dispose();
 *
 * Signatures:
 *   createKernelTestHarness(rules?, options?)
 *   createKernelTestHarness({ rules?, precompiledRules?, ...resolverOptions })
 *   createKernelTestHarness(apr1Bytes, options?)
 *
 * Accepted rule shape (mirrors `StyleResolver.setRules`):
 *   { selector: string | listAst,
 *     declarations: object | array | CSS text string | null,
 *     media?: null | string | { minWidth?, maxWidth?, minHeight?, maxHeight? },
 *     order?: number, specificity?: [a, b, c] }
 *   - selector strings are parsed by the Rust selector-parse kernel via
 *     `parseResolverSelectorList` (tools/air-compiler/rule-adapter.mjs);
 *   - CSS text declaration strings go through `parseCssDeclarations`
 *     (src/air-assembly/css-text.mjs);
 *   - declaration keys accept camelCase or kebab-case (the kernel normalizes
 *     property names); object values accept `{ value, important }`; array
 *     entries accept `[prop, value, important]`, `{ property|prop|name,
 *     value, important }`, or CSS text strings;
 *   - `media` bound objects require camelCase keys (`min-width` etc. are
 *     aliased); any other unsupported shape fails closed with TypeError.
 *
 * Returned harness: forwards every method/getter that exists on the underlying
 * `createStyleKernelResolver` facade (resolveTree, resolveDirty, resolveNode,
 * resolvePseudo, getStyleRecordV2, getStyleRecordV2SideTables, getGridStyle,
 * getMarginAuto, getTableStyle, getPseudoContent, getContentInfo,
 * getComputedBox, report, ...), and adds:
 *   - setRules(rules): encodes rules to APR1 bytes and rebuilds the underlying
 *     kernel session (the kernel facade itself has no runtime setRules);
 *     returns the harness for chaining; fails closed with DISPOSED after
 *     dispose();
 *   - dispose(): disposes the underlying kernel session; fail-closed after;
 *   - kernel: current underlying kernel facade;
 *   - rulesBytes: current APR1 bytes.
 *
 * Resolver options (defaultFontSize, uaDefaults, includeBaseHideRules,
 * allowNodeErrors, pseudoElements, contentDelegate, baseRulesApr1, ...) are
 * forwarded to `createStyleKernelResolver`; viewport/media/pseudoStates stay
 * per-call resolve options exactly like the kernel facade.
 */

import { readFileSync } from 'node:fs';

import { CORE_WASM_RELATIVE_PATH, loadCoreWasm } from '../../../src/air-kernel-core/core-loader.mjs';
import {
  STYLE_KERNEL_RESOLVER_BINDING_KEYS,
  createStyleKernelResolver,
} from '../../../src/air-style/kernel-resolver.mjs';
import {
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
  isBytesLike,
  toUint8Array,
} from '../../../src/air-style/kernel-common.mjs';
import { parseResolverSelectorList } from '../../../tools/air-compiler/rule-adapter.mjs';
import {
  PRECOMPILED_RULES_VERSION,
  encodePrecompiledRules,
} from '../../../tools/air-compiler/precompiled-rules.mjs';
import { parseCssDeclarations } from '../../../src/air-assembly/css-text.mjs';

const CORE_WASM_URL = new URL(`../../../${CORE_WASM_RELATIVE_PATH}`, import.meta.url);

const MEDIA_BOUND_KEY_ALIASES = Object.freeze({
  'min-width': 'minWidth',
  'max-width': 'maxWidth',
  'min-height': 'minHeight',
  'max-height': 'maxHeight',
});

let cachedCoreModule = null;

function distV5CoreModule() {
  if (cachedCoreModule === null) {
    const bytes = new Uint8Array(readFileSync(CORE_WASM_URL));
    cachedCoreModule = new WebAssembly.Module(bytes);
  }
  return cachedCoreModule;
}

function createDistV5Core() {
  return loadCoreWasm({ wasmModule: distV5CoreModule() });
}

function hasKernelBinding(options) {
  for (const key of STYLE_KERNEL_RESOLVER_BINDING_KEYS) {
    if (options[key] !== undefined && options[key] !== null) return true;
  }
  return false;
}

function normalizeSelectorForApr1(selector, ruleIndex) {
  if (typeof selector === 'string') return parseResolverSelectorList(selector);
  if (selector !== null && typeof selector === 'object' && !Array.isArray(selector)) return selector;
  throw new TypeError(`kernel test harness: rule ${ruleIndex} selector must be a selector string or resolver list AST`);
}

function normalizeMediaForApr1(media, ruleIndex) {
  if (media === undefined || media === null) return null;
  if (typeof media === 'string') return media;
  if (typeof media === 'object' && !Array.isArray(media)) {
    const out = {};
    for (const key of Object.keys(media)) {
      out[MEDIA_BOUND_KEY_ALIASES[key] || key] = media[key];
    }
    return out;
  }
  throw new TypeError(
    `kernel test harness: rule ${ruleIndex} media must be null, a media query string, or a bounds object`,
  );
}

function normalizeDeclarationsForApr1(declarations, ruleIndex) {
  const out = [];
  const push = (prop, value, important) => {
    if (typeof prop !== 'string') {
      throw new TypeError(`kernel test harness: rule ${ruleIndex} declaration property must be a string`);
    }
    const name = prop.trim();
    if (!name) return;
    if (value === undefined || value === null) return;
    if (typeof value !== 'string' && typeof value !== 'number') {
      throw new TypeError(
        `kernel test harness: rule ${ruleIndex} declaration "${name}" value must be a string or number`,
      );
    }
    const text = String(value);
    if (!text.trim()) return;
    const flag = important === true || important === 'important';
    out.push({ prop: name, value: text, important: flag });
  };
  if (declarations === undefined || declarations === null) return out;
  if (typeof declarations === 'string') {
    for (const decl of parseCssDeclarations(declarations)) push(decl.prop, decl.value, decl.important);
    return out;
  }
  if (Array.isArray(declarations)) {
    for (const item of declarations) {
      if (Array.isArray(item)) {
        push(item[0], item[1], item[2]);
      } else if (typeof item === 'string') {
        for (const decl of parseCssDeclarations(item)) push(decl.prop, decl.value, decl.important);
      } else if (item !== null && typeof item === 'object') {
        push(item.property ?? item.prop ?? item.name, item.value, item.important);
      } else {
        throw new TypeError(
          `kernel test harness: rule ${ruleIndex} declaration entry must be a tuple, object, or CSS text string`,
        );
      }
    }
    return out;
  }
  if (typeof declarations === 'object') {
    for (const key of Object.keys(declarations)) {
      const val = declarations[key];
      if (val === undefined || val === null) continue;
      if (Array.isArray(val)) {
        throw new TypeError(
          `kernel test harness: rule ${ruleIndex} declaration "${key}" array values are not supported by APR1; pass a CSS value string`,
        );
      }
      if (typeof val === 'object') {
        if (val.value === undefined || val.value === null) {
          throw new TypeError(
            `kernel test harness: rule ${ruleIndex} declaration "${key}" object value requires a value field`,
          );
        }
        push(key, val.value, val.important);
      } else {
        push(key, val, undefined);
      }
    }
    return out;
  }
  throw new TypeError(
    `kernel test harness: rule ${ruleIndex} declarations must be an object, array, CSS text string, or null`,
  );
}

function normalizeRuleForApr1(rule, index) {
  if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) {
    throw new TypeError(`kernel test harness: rule ${index} must be an object`);
  }
  const selector = normalizeSelectorForApr1(rule.selector, index);
  const declarations = normalizeDeclarationsForApr1(rule.declarations, index);
  const media = normalizeMediaForApr1(rule.media, index);
  const order = rule.order === undefined ? index : rule.order;
  const out = { selector, declarations, media, order };
  if (rule.specificity !== undefined) out.specificity = rule.specificity;
  if (rule.selectorKey !== undefined) out.selectorKey = rule.selectorKey;
  if (rule.supports !== undefined) out.supports = rule.supports;
  if (rule.container !== undefined) out.container = rule.container;
  return out;
}

/**
 * Encode resolver-shaped JS rules into APR1 v1 bytes using the repo's selector
 * parser (`parseResolverSelectorList`), CSS declaration parser
 * (`parseCssDeclarations`) and APR1 encoder (`encodePrecompiledRules`).
 *
 * @param {Array<object>} rules
 * @returns {Uint8Array} APR1 v1 bytes
 */
export function encodeKernelRules(rules) {
  if (!Array.isArray(rules)) {
    throw new TypeError('kernel test harness: encodeKernelRules requires an array of rule objects');
  }
  const tableRules = rules.map((rule, index) => normalizeRuleForApr1(rule, index));
  return encodePrecompiledRules({ version: PRECOMPILED_RULES_VERSION, rules: tableRules });
}

function normalizeHarnessArgs(optionsOrRules, maybeOptions) {
  let rules;
  let precompiledRules;
  let rawOptions;
  if (Array.isArray(optionsOrRules)) {
    if (maybeOptions !== undefined && (maybeOptions === null || typeof maybeOptions !== 'object' || Array.isArray(maybeOptions))) {
      throw new TypeError('kernel test harness: options must be an object');
    }
    rules = optionsOrRules;
    rawOptions = maybeOptions === undefined ? {} : { ...maybeOptions };
  } else if (isBytesLike(optionsOrRules)) {
    if (maybeOptions !== undefined && (maybeOptions === null || typeof maybeOptions !== 'object' || Array.isArray(maybeOptions))) {
      throw new TypeError('kernel test harness: options must be an object');
    }
    precompiledRules = optionsOrRules;
    rawOptions = maybeOptions === undefined ? {} : { ...maybeOptions };
  } else if (optionsOrRules !== null && typeof optionsOrRules === 'object' && !Array.isArray(optionsOrRules)) {
    if (maybeOptions !== undefined) {
      throw new TypeError('kernel test harness: options must be passed once');
    }
    rawOptions = { ...optionsOrRules };
    rules = rawOptions.rules;
    precompiledRules = rawOptions.precompiledRules;
    delete rawOptions.rules;
    delete rawOptions.precompiledRules;
  } else {
    throw new TypeError('kernel test harness: expected a rules array, APR1 bytes, or an options object');
  }
  if (rules !== undefined && !Array.isArray(rules)) {
    throw new TypeError('kernel test harness: options.rules must be an array of rule objects');
  }
  if (rules !== undefined && precompiledRules !== undefined) {
    throw new TypeError('kernel test harness: pass either rules or precompiledRules, not both');
  }
  if (precompiledRules !== undefined && !isBytesLike(precompiledRules)) {
    throw new TypeError('kernel test harness: options.precompiledRules must be APR1 Uint8Array/ArrayBuffer/ArrayBufferView bytes');
  }
  return { rules, precompiledRules, resolverOptions: rawOptions };
}

function buildKernel(ruleBytes, resolverOptions) {
  const options = { ...resolverOptions, precompiledRules: ruleBytes };
  if (!hasKernelBinding(resolverOptions)) options.core = createDistV5Core();
  return createStyleKernelResolver(options);
}

/**
 * Create a test-only kernel style harness (see module header for the API,
 * accepted rule shapes and supported boundaries).
 *
 * @param {Array<object>|Uint8Array|ArrayBuffer|object} [optionsOrRules]
 * @param {object} [maybeOptions]
 * @returns {object} harness forwarding the kernel facade plus setRules/dispose/kernel/rulesBytes
 */
export function createKernelTestHarness(optionsOrRules = {}, maybeOptions) {
  const { rules, precompiledRules, resolverOptions } = normalizeHarnessArgs(optionsOrRules, maybeOptions);
  const initialBytes = precompiledRules !== undefined
    ? toUint8Array(precompiledRules)
    : encodeKernelRules(rules === undefined ? [] : rules);
  if (initialBytes === null) {
    throw new TypeError('kernel test harness: precompiledRules bytes could not be read');
  }
  const state = {
    kernel: buildKernel(initialBytes, resolverOptions),
    rulesBytes: initialBytes,
    disposed: false,
  };
  const harness = {};
  for (const key of Object.keys(state.kernel)) {
    if (key === 'setRules' || key === 'dispose') continue;
    const descriptor = Object.getOwnPropertyDescriptor(state.kernel, key);
    if (descriptor && typeof descriptor.get === 'function') {
      Object.defineProperty(harness, key, {
        enumerable: true,
        configurable: false,
        get: () => state.kernel[key],
      });
    } else if (descriptor && typeof descriptor.value === 'function') {
      harness[key] = (...args) => state.kernel[key](...args);
    } else {
      Object.defineProperty(harness, key, {
        enumerable: true,
        configurable: false,
        get: () => state.kernel[key],
      });
    }
  }
  Object.defineProperty(harness, 'kernel', {
    enumerable: true,
    configurable: false,
    get: () => state.kernel,
  });
  Object.defineProperty(harness, 'rulesBytes', {
    enumerable: true,
    configurable: false,
    get: () => state.rulesBytes,
  });
  harness.setRules = (nextRules) => {
    if (state.disposed || state.kernel.disposed) {
      throw new StyleKernelResolverError(
        'style kernel test harness is disposed (setRules)',
        STYLE_KERNEL_RESOLVER_ERROR.DISPOSED,
        { operation: 'setRules' },
      );
    }
    if (!Array.isArray(nextRules)) {
      throw new TypeError('kernel test harness: setRules requires an array of rule objects');
    }
    const nextBytes = encodeKernelRules(nextRules);
    const nextKernel = buildKernel(nextBytes, resolverOptions);
    const previous = state.kernel;
    state.kernel = nextKernel;
    state.rulesBytes = nextBytes;
    try {
      previous.dispose();
    } catch {
      // The previous kernel session may already be closed; the new session is authoritative.
    }
    return harness;
  };
  harness.dispose = () => {
    if (state.disposed) return false;
    state.disposed = true;
    return state.kernel.dispose();
  };
  return harness;
}
