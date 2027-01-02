/**
 * M451 VNODE-1b query kernel adapter: fail-closed bridge between the air-vnode
 * selector query entry points and the Rust selector-query kernel exports
 * (`air_style_selector_query_*` + `air_style_selector_parse` +
 * `air_style_input_ensure`, M432,
 * `crates/audit-style-kernel/src/selector_query.rs`).
 *
 * The adapter consumes an injected core handle `{ exports, memory }` or a raw
 * wasm exports object (provider functions are resolved lazily by the caller).
 *
 * Feature detection vs fail-closed rules:
 *   - no selector-query surface present (zero selector-query-specific entry
 *     exports: `air_style_selector_query` and
 *     `air_style_selector_query_program_ensure` both absent, e.g. a core
 *     without `selector-query` linked, or a selector-parse-only core):
 *     `createQueryCoreAdapter` returns `null` so callers keep the JS matcher
 *     oracle. The shared `air_style_input_ensure` and the selector-parse
 *     exports are ignored for absence detection;
 *   - partial selector-query surface (at least one selector-query-specific entry
 *     present but not all 14 `QUERY_CORE_REQUIRED_EXPORTS` callable): throws
 *     `QueryCoreAdapterError` (`INVALID_EXPORTS`) — fail closed, never a silent
 *     route to the JS matcher;
 *   - all required exports present but not callable, missing/invalid memory,
 *     ABI probe throwing or reporting a wrong version: throws a typed
 *     `QueryCoreAdapterError` (fail closed — never silently route to a
 *     mismatched kernel);
 *   - kernel query status != 0, malformed program/result pointer/count: throws
 *     `QueryCoreAdapterError` (`QUERY_REJECTED` / `MALFORMED_PROGRAM` /
 *     `MALFORMED_OUTPUT`).
 *
 * Program staging: selector text is encoded to UTF-8 (pure JS, no host
 * `TextEncoder`) and parsed by `air_style_selector_parse(dialect = 1)`; the
 * resulting CSP1 program bytes are copied out and cached per selector string.
 * Each query stages the program via `air_style_selector_query_program_ensure`,
 * stages the VQ1 snapshot via `air_style_input_ensure` (fresh `memory.buffer`
 * view after every ensure — `memory.grow` detaches old views), calls
 * `air_style_selector_query`, validates and copies the `u32` node-index
 * results.
 *
 * M497 selector parse kernel: `selectorKernelParser()` lazily wraps
 * `createSelectorKernelParser` (src/air-style/selector.mjs) over the injected
 * `{ exports, memory }` and caches one parser per core handle;
 * `compileSelector()` / `parseSelectorGroup()` / `parseSelectorList()` parse
 * the query (dialect 1) or style (dialect 0) dialect through it, caching AST +
 * CSP1 program per selector and mapping kernel syntax failures to typed
 * `QueryCoreAdapterError` (`SELECTOR_SYNTAX`, `selector`, `position` when
 * available) with no JS parser fallback.
 *
 * Pure JS + WebAssembly only: no `node:` imports, no host globals, no
 * dynamic code generation, LF endings.
 */

import {
  SELECTOR_KERNEL_DIALECT,
  SelectorError,
  createSelectorKernelParser,
  hasSelectorKernelExports,
} from '../air-style/selector.mjs';

export const QUERY_CORE_ADAPTER_NAME = 'query-core-adapter';
export const QUERY_KERNEL_ABI_VERSION = 1;
export const SELECTOR_KERNEL_ABI_VERSION = 1;
export const QUERY_CORE_NO_INDEX = 0xffffffff;

export const QUERY_KERNEL_MODE = Object.freeze({
  ALL: 0,
  FIRST: 1,
  MATCHES: 2,
  CLOSEST: 3,
});

export const QUERY_CORE_STATUS = Object.freeze({
  OK: 0,
  INVALID_SNAPSHOT: 1,
  INVALID_SNAPSHOT_GRAPH: 2,
  INVALID_PROGRAM: 3,
  INVALID_MODE: 4,
  INVALID_TARGET: 5,
  INVALID_SCOPE: 6,
  RESULT_OVERFLOW: 7,
  EMPTY_PROGRAM: 8,
  OUT_OF_BOUNDS: 11,
  MISALIGNED: 12,
});

const STATUS_NAMES = (() => {
  const names = {};
  for (const [name, code] of Object.entries(QUERY_CORE_STATUS)) {
    Object.defineProperty(names, code, {
      value: name,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return Object.freeze(names);
})();

export const QUERY_CORE_REQUIRED_EXPORTS = Object.freeze([
  'air_style_input_ensure',
  'air_style_selector_abi_version',
  'air_style_selector_parse',
  'air_style_selector_program_ptr',
  'air_style_selector_program_len',
  'air_style_selector_error_code',
  'air_style_selector_error_position',
  'air_style_selector_error_message_ptr',
  'air_style_selector_error_message_len',
  'air_style_selector_query_abi_version',
  'air_style_selector_query_program_ensure',
  'air_style_selector_query',
  'air_style_selector_query_result_count',
  'air_style_selector_query_result_ptr',
]);

// Selector-query-specific entry exports used to classify surface absence: when
// neither is callable the core has no selector-query namespace (shared
// `air_style_input_ensure` / selector-parse-only cores are ignored) and the JS
// matcher oracle stays in effect. Once either is callable the surface is bound
// and the full 14-export requirement applies fail-closed.
const QUERY_CORE_SELECTOR_QUERY_ENTRY_EXPORTS = Object.freeze([
  'air_style_selector_query',
  'air_style_selector_query_program_ensure',
]);

export const QUERY_CORE_ADAPTER_ERROR = Object.freeze({
  INVALID_CORE: 'QUERY_CORE_ADAPTER_INVALID_CORE',
  INVALID_EXPORTS: 'QUERY_CORE_ADAPTER_INVALID_EXPORTS',
  MEMORY_INVALID: 'QUERY_CORE_ADAPTER_MEMORY_INVALID',
  MEMORY_MISMATCH: 'QUERY_CORE_ADAPTER_MEMORY_MISMATCH',
  ABI_PROBE_FAILED: 'QUERY_CORE_ADAPTER_ABI_PROBE_FAILED',
  QUERY_ABI_VERSION_MISMATCH: 'QUERY_CORE_ADAPTER_QUERY_ABI_VERSION_MISMATCH',
  SELECTOR_ABI_VERSION_MISMATCH: 'QUERY_CORE_ADAPTER_SELECTOR_ABI_VERSION_MISMATCH',
  INVALID_ARGUMENT: 'QUERY_CORE_ADAPTER_INVALID_ARGUMENT',
  STAGING_FAILED: 'QUERY_CORE_ADAPTER_STAGING_FAILED',
  MALFORMED_PROGRAM: 'QUERY_CORE_ADAPTER_MALFORMED_PROGRAM',
  QUERY_REJECTED: 'QUERY_CORE_ADAPTER_QUERY_REJECTED',
  MALFORMED_OUTPUT: 'QUERY_CORE_ADAPTER_MALFORMED_OUTPUT',
  DISPOSED: 'QUERY_CORE_ADAPTER_DISPOSED',
  SELECTOR_SYNTAX: 'QUERY_CORE_ADAPTER_SELECTOR_SYNTAX',
  SELECTOR_PARSE_FAILED: 'QUERY_CORE_ADAPTER_SELECTOR_PARSE_FAILED',
  SELECTOR_PARSER_UNAVAILABLE: 'QUERY_CORE_ADAPTER_SELECTOR_PARSER_UNAVAILABLE',
});

export class QueryCoreAdapterError extends Error {
  constructor(code, message, details) {
    super(message || code);
    this.name = 'QueryCoreAdapterError';
    this.code = code;
    if (details && typeof details === 'object') {
      for (const key of Object.keys(details)) {
        if (!(key in this)) this[key] = details[key];
      }
    }
  }
}

/**
 * Build the air-vnode `SelectorSyntaxError` shape (query.mjs re-exports its
 * class; we avoid the import cycle by keeping this typed error duck-compatible
 * and letting query.mjs wrap it into its own SelectorSyntaxError instance).
 * Kernel parse failures already carry name/code/selector/position; this helper
 * preserves `position` when the kernel reported a UTF-16 offset.
 */
function selectorSyntaxDetails(error, selectorText) {
  const message = error && error.message ? String(error.message) : String(error);
  const details = { selector: selectorText, message };
  if (error && typeof error.position === 'number') details.position = error.position;
  if (error && error.kernelStatus !== undefined) details.kernelStatus = error.kernelStatus;
  if (error && error.kernelPosition !== undefined) details.kernelPosition = error.kernelPosition;
  details.cause = error;
  return details;
}

function isKernelSyntaxError(error) {
  return !!(error && error.name === 'SelectorSyntaxError' && error.code === 'ERR_SELECTOR_SYNTAX');
}

const PROGRAM_CACHE_MAX = 2048;

// Module-level bounded LRU of compiled selector artifacts (CSP1 program bytes
// and the frozen query AST) keyed by the injected core `exports` identity
// (provider/adapter binding), the numeric selector dialect and the selector
// string. Pure syntax products only: no wasm pointers or temporary memory
// views are stored, and query results are never cached. A new provider/core
// binding gets a fresh WeakMap bucket, so re-binding never reuses compiled
// artifacts from an old kernel instance. Stored bytes are private copies; a
// cache hit hands out a fresh `.slice()` copy so a caller mutating returned
// bytes cannot corrupt the cache.
const COMPILED_SELECTOR_CACHE_MAX = 256;
const COMPILED_SELECTOR_MAX_CHARS = 4096;
const COMPILED_SELECTOR_MAX_BYTES = 65536;
const compiledSelectorCache = new WeakMap();

function deepFreezeSelectorAst(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) deepFreezeSelectorAst(value[i], seen);
  } else {
    for (const k of Object.keys(value)) deepFreezeSelectorAst(value[k], seen);
  }
  return Object.freeze(value);
}

function compiledSelectorKey(dialect, selector) {
  return `${dialect >>> 0}\u0000${selector}`;
}

function getSharedCompiledSelector(identity, dialect, selector) {
  if (!identity || typeof identity !== 'object') return null;
  if (typeof selector !== 'string' || selector.length > COMPILED_SELECTOR_MAX_CHARS) return null;
  const bucket = compiledSelectorCache.get(identity);
  if (!bucket) return null;
  const key = compiledSelectorKey(dialect, selector);
  const entry = bucket.get(key);
  if (entry === undefined) return null;
  // LRU touch: re-insert so the oldest entry is always the first key.
  bucket.delete(key);
  bucket.set(key, entry);
  return entry;
}

function setSharedCompiledSelector(identity, dialect, selector, ast, program) {
  if (!identity || typeof identity !== 'object') return;
  if (typeof selector !== 'string' || selector.length > COMPILED_SELECTOR_MAX_CHARS) return;
  if (!(program instanceof Uint8Array) || program.length === 0 || program.length > COMPILED_SELECTOR_MAX_BYTES) return;
  let bucket = compiledSelectorCache.get(identity);
  if (!bucket) {
    bucket = new Map();
    compiledSelectorCache.set(identity, bucket);
  }
  const key = compiledSelectorKey(dialect, selector);
  const existing = bucket.get(key);
  const entry = Object.freeze({
    ast: ast !== null && ast !== undefined ? ast : (existing ? existing.ast : null),
    program: program.slice(),
  });
  if (existing !== undefined) bucket.delete(key);
  while (bucket.size >= COMPILED_SELECTOR_CACHE_MAX) {
    const oldestKey = bucket.keys().next().value;
    bucket.delete(oldestKey);
  }
  bucket.set(key, entry);
}

// Kernel result words are little-endian u32; on a little-endian host (all
// supported wasm hosts) the result span is read as a direct Uint32Array view
// instead of per-element DataView calls.
const HOST_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

function hasUnpairedSurrogate(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) { i++; continue; }
      return true;
    }
    if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

// Module-level bounded memo (<= 512 selectors, <= 4096 bytes each) for
// selector-string -> UTF-8 bytes shared across adapter instances: the encoding
// is pure and the memoized bytes are never mutated after creation (staging
// only copies them into wasm memory), so repeated programFor() calls skip
// re-encoding and temporary buffer allocation. Cleared wholesale when full.
const UTF8_MEMO_MAX = 512;
const UTF8_MEMO_MAX_BYTES = 4096;
const utf8Memo = new Map();

/** Pure-JS UTF-8 encoder (lone surrogates -> U+FFFD, same as TextEncoder). */
function encodeUtf8(str) {
  const cached = utf8Memo.get(str);
  if (cached !== undefined) return cached;
  const len = str.length;
  let byteLength = 0;
  for (let i = 0; i < len; i++) {
    const cp = str.charCodeAt(i);
    if (cp < 0x80) {
      byteLength += 1;
    } else if (cp < 0x800) {
      byteLength += 2;
    } else if (cp >= 0xd800 && cp <= 0xdbff) {
      const lo = i + 1 < len ? str.charCodeAt(i + 1) : 0;
      if (lo >= 0xdc00 && lo <= 0xdfff) { byteLength += 4; i++; }
      else byteLength += 3;
    } else {
      byteLength += 3;
    }
  }
  const bytes = new Uint8Array(byteLength);
  let p = 0;
  for (let i = 0; i < len; i++) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      if (i + 1 < len) {
        const lo = str.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
          i++;
        } else {
          cp = 0xfffd;
        }
      } else {
        cp = 0xfffd;
      }
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      cp = 0xfffd;
    }
    if (cp < 0x80) {
      bytes[p++] = cp;
    } else if (cp < 0x800) {
      bytes[p++] = 0xc0 | (cp >> 6);
      bytes[p++] = 0x80 | (cp & 0x3f);
    } else if (cp < 0x10000) {
      bytes[p++] = 0xe0 | (cp >> 12);
      bytes[p++] = 0x80 | ((cp >> 6) & 0x3f);
      bytes[p++] = 0x80 | (cp & 0x3f);
    } else {
      bytes[p++] = 0xf0 | (cp >> 18);
      bytes[p++] = 0x80 | ((cp >> 12) & 0x3f);
      bytes[p++] = 0x80 | ((cp >> 6) & 0x3f);
      bytes[p++] = 0x80 | (cp & 0x3f);
    }
  }
  if (byteLength > 0 && byteLength <= UTF8_MEMO_MAX_BYTES) {
    if (utf8Memo.size >= UTF8_MEMO_MAX) utf8Memo.clear();
    utf8Memo.set(str, bytes);
  }
  return bytes;
}

function createAdapterInstance(exports, memory) {
  let disposed = false;
  const programCache = new Map();
  const compiledCache = new Map();
  let selectorParser = null;
  let selectorParserError = null;

  const bufferOf = () => {
    let buf;
    try {
      buf = memory.buffer;
    } catch (err) {
      throw new QueryCoreAdapterError(
        QUERY_CORE_ADAPTER_ERROR.MEMORY_INVALID,
        'query core memory buffer access threw',
        { cause: err },
      );
    }
    if (!buf || typeof buf.byteLength !== 'number') {
      throw new QueryCoreAdapterError(
        QUERY_CORE_ADAPTER_ERROR.MEMORY_INVALID,
        'query core memory buffer is invalid',
      );
    }
    return buf;
  };

  return {
    name: QUERY_CORE_ADAPTER_NAME,
    abiVersion: QUERY_KERNEL_ABI_VERSION,
    selectorAbiVersion: SELECTOR_KERNEL_ABI_VERSION,
    exports,
    memory,

    /**
     * Return the kernel-backed selector parser (query dialect, dialect 1)
     * resolved lazily from the injected core exports/memory and cached for
     * this adapter instance. Fails closed with QueryCoreAdapterError
     * (`SELECTOR_PARSER_UNAVAILABLE`) when the full 8-export selector-parse
     * surface is missing or unreadable, or `SELECTOR_PARSE_FAILED` when a
     * complete surface reports a wrong selector ABI or fails to bind.
     */
    selectorKernelParser() {
      if (disposed) {
        throw new QueryCoreAdapterError(QUERY_CORE_ADAPTER_ERROR.DISPOSED, 'query core adapter disposed');
      }
      if (selectorParser !== null) return selectorParser;
      if (selectorParserError !== null) throw selectorParserError;
      if (!hasSelectorKernelExports(exports)) {
        selectorParserError = new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSER_UNAVAILABLE,
          'selector kernel parse surface is missing or unreadable on bound query core',
          { operation: 'selector_kernel_parser' },
        );
        throw selectorParserError;
      }
      try {
        selectorParser = createSelectorKernelParser({ exports, memory });
      } catch (err) {
        selectorParserError = err instanceof QueryCoreAdapterError
          ? err
          : new QueryCoreAdapterError(
            QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED,
            `selector kernel parser resolution failed: ${err && err.message ? err.message : String(err)}`,
            { cause: err },
          );
        throw selectorParserError;
      }
      return selectorParser;
    },

    /**
     * Parse `selectorText` through the Rust selector parser (query dialect,
     * dialect 1) and return both the query.mjs-shaped AST (`groups`) and the
     * CSP1 program bytes. Results (including typed syntax errors) are cached
     * per selector string for this adapter instance. Throws
     * `SELECTOR_PARSER_UNAVAILABLE` when the core has no selector-parse
     * surface (never a JS parser fallback). Unpaired surrogates and
     * syntax failures throw QueryCoreAdapterError with
     * `code = SELECTOR_SYNTAX`, `selector`, `position` (when reported); other
     * kernel/ABI failures throw `SELECTOR_PARSE_FAILED` (fail closed). Never
     * falls back to the JS parser on kernel errors.
     */
    compileSelector(selectorText) {
      if (disposed) {
        throw new QueryCoreAdapterError(QUERY_CORE_ADAPTER_ERROR.DISPOSED, 'query core adapter disposed');
      }
      const key = String(selectorText);
      const cached = compiledCache.get(key);
      if (cached !== undefined) {
        if (cached.error) throw cached.error;
        return cached;
      }
      if (hasUnpairedSurrogate(key)) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED,
          'selector contains an unpaired UTF-16 surrogate',
          { selector: key, reason: 'unpaired-surrogate', operation: 'selector_parse' },
        );
      }
      const shared = getSharedCompiledSelector(exports, SELECTOR_KERNEL_DIALECT.QUERY, key);
      if (shared !== null && shared.ast !== null && shared.program !== null) {
        const result = Object.freeze({ groups: shared.ast, program: shared.program.slice() });
        if (compiledCache.size >= PROGRAM_CACHE_MAX) compiledCache.clear();
        compiledCache.set(key, result);
        return result;
      }
      const parser = this.selectorKernelParser();
      if (!parser) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSER_UNAVAILABLE,
          'selector kernel parse surface is unavailable on a bound query adapter',
          { operation: 'compile_selector', selector: key },
        );
      }
      let parsed;
      try {
        parsed = parser.parse(key, SELECTOR_KERNEL_DIALECT.QUERY);
      } catch (err) {
        if (isKernelSyntaxError(err) || err instanceof SelectorError) {
          const mapped = new QueryCoreAdapterError(
            QUERY_CORE_ADAPTER_ERROR.SELECTOR_SYNTAX,
            err.message,
            selectorSyntaxDetails(err, key),
          );
          if (compiledCache.size >= PROGRAM_CACHE_MAX) compiledCache.clear();
          compiledCache.set(key, { error: mapped });
          throw mapped;
        }
        const mapped = new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED,
          `selector kernel parse failed: ${err && err.message ? err.message : String(err)}`,
          { cause: err },
        );
        throw mapped;
      }
      const groups = deepFreezeSelectorAst(parsed.ast);
      const result = Object.freeze({ groups, program: parsed.program });
      setSharedCompiledSelector(exports, SELECTOR_KERNEL_DIALECT.QUERY, key, groups, parsed.program);
      if (compiledCache.size >= PROGRAM_CACHE_MAX) compiledCache.clear();
      compiledCache.set(key, result);
      return result;
    },

    /**
     * Parse `selectorText` through the Rust selector parser in the style
     * dialect (dialect 0) and return the style AST (`{ kind: 'list', ... }`).
     * Throws `SELECTOR_PARSER_UNAVAILABLE` when the core has no selector-parse
     * surface. Kernel syntax failures map to QueryCoreAdapterError SELECTOR_SYNTAX.
     */
    parseSelectorList(selectorText) {
      if (disposed) {
        throw new QueryCoreAdapterError(QUERY_CORE_ADAPTER_ERROR.DISPOSED, 'query core adapter disposed');
      }
      const key = String(selectorText);
      if (hasUnpairedSurrogate(key)) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED,
          'selector contains an unpaired UTF-16 surrogate',
          { selector: key, reason: 'unpaired-surrogate', operation: 'selector_parse' },
        );
      }
      const parser = this.selectorKernelParser();
      if (!parser) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSER_UNAVAILABLE,
          'selector kernel parse surface is unavailable on a bound query adapter',
          { operation: 'parse_selector_list', selector: key },
        );
      }
      const shared = getSharedCompiledSelector(exports, SELECTOR_KERNEL_DIALECT.STYLE, key);
      if (shared !== null && shared.ast !== null) return shared.ast;
      try {
        const parsed = parser.parse(key, SELECTOR_KERNEL_DIALECT.STYLE);
        const ast = deepFreezeSelectorAst(parsed.ast);
        setSharedCompiledSelector(exports, SELECTOR_KERNEL_DIALECT.STYLE, key, ast, parsed.program);
        return ast;
      } catch (err) {
        if (isKernelSyntaxError(err) || err instanceof SelectorError) {
          throw new QueryCoreAdapterError(
            QUERY_CORE_ADAPTER_ERROR.SELECTOR_SYNTAX,
            err.message,
            selectorSyntaxDetails(err, key),
          );
        }
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED,
          `selector kernel style parse failed: ${err && err.message ? err.message : String(err)}`,
          { cause: err },
        );
      }
    },

    /**
     * Parse `selectorText` through the Rust selector parser (query dialect)
     * and return the query.mjs-shaped complex group array. Same error and
     * caching contract as `compileSelector`.
     */
    parseSelectorGroup(selectorText) {
      const compiled = this.compileSelector(selectorText);
      return compiled.groups;
    },

    /**
     * Return cached CSP1 query program bytes for `selectorText`. Throws typed
     * `QueryCoreAdapterError` when the selector contains an unpaired surrogate,
     * is empty, fails UTF-8 staging, or is rejected by the kernel parser —
     * never returns `null` to fall back to a JS matcher.
     */
    programFor(selectorText) {
      if (disposed) {
        throw new QueryCoreAdapterError(QUERY_CORE_ADAPTER_ERROR.DISPOSED, 'query core adapter disposed');
      }
      const key = String(selectorText);
      if (programCache.has(key)) return programCache.get(key);
      const shared = getSharedCompiledSelector(exports, SELECTOR_KERNEL_DIALECT.QUERY, key);
      if (shared !== null && shared.program !== null) {
        const copy = shared.program.slice();
        if (programCache.size >= PROGRAM_CACHE_MAX) programCache.clear();
        programCache.set(key, copy);
        return copy;
      }
      if (hasUnpairedSurrogate(key)) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED,
          'selector contains an unpaired UTF-16 surrogate',
          { selector: key, reason: 'unpaired-surrogate', operation: 'selector_parse' },
        );
      }
      const utf8 = encodeUtf8(key);
      if (utf8.length === 0) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.SELECTOR_SYNTAX,
          'selector must not be empty',
          { selector: key, position: 0 },
        );
      }
      const ptr = exports.air_style_input_ensure(utf8.length) >>> 0;
      if (ptr === 0) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.STAGING_FAILED,
          'air_style_input_ensure returned 0 for selector text',
          { operation: 'selector_parse' },
        );
      }
      let buf = bufferOf();
      if (ptr + utf8.length > buf.byteLength) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.STAGING_FAILED,
          'selector input span exceeds wasm memory',
          { operation: 'selector_parse' },
        );
      }
      new Uint8Array(buf, ptr, utf8.length).set(utf8);
      const status = exports.air_style_selector_parse(ptr, utf8.length, 1) >>> 0;
      if (status !== 0) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.SELECTOR_SYNTAX,
          `air_style_selector_parse rejected selector with status ${status}`,
          { selector: key, kernelStatus: status, operation: 'selector_parse' },
        );
      }
      const progPtr = exports.air_style_selector_program_ptr() >>> 0;
      const progLen = exports.air_style_selector_program_len() >>> 0;
      if (progPtr === 0 || progLen === 0) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.MALFORMED_PROGRAM,
          'selector parse reported success without program bytes',
          { operation: 'selector_parse' },
        );
      }
      buf = bufferOf();
      if (progPtr + progLen > buf.byteLength) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.MALFORMED_PROGRAM,
          'selector program span exceeds wasm memory',
          { operation: 'selector_parse' },
        );
      }
      const copy = new Uint8Array(buf, progPtr, progLen).slice();
      setSharedCompiledSelector(exports, SELECTOR_KERNEL_DIALECT.QUERY, key, null, copy);
      if (programCache.size >= PROGRAM_CACHE_MAX) programCache.clear();
      programCache.set(key, copy);
      return copy;
    },

    /**
     * Run a CSP1 program over a VQ1 snapshot and return matched node indices.
     * Throws `QueryCoreAdapterError` on staging/status/output contract errors.
     */
    runQuery({
      snapshotBytes,
      programBytes,
      mode,
      targetIndex = 0,
      scopeIndex = QUERY_CORE_NO_INDEX,
      nodeCount = null,
    } = {}) {
      if (disposed) {
        throw new QueryCoreAdapterError(QUERY_CORE_ADAPTER_ERROR.DISPOSED, 'query core adapter disposed');
      }
      if (!(snapshotBytes instanceof Uint8Array)) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.INVALID_ARGUMENT,
          'snapshotBytes must be a Uint8Array',
        );
      }
      if (!(programBytes instanceof Uint8Array) || programBytes.length === 0) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.INVALID_ARGUMENT,
          'programBytes must be a non-empty Uint8Array',
        );
      }
      const m = mode >>> 0;
      if (m > 3) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.INVALID_ARGUMENT,
          `invalid query mode ${mode}`,
          { mode: m },
        );
      }
      const target = targetIndex >>> 0;
      const scope = scopeIndex >>> 0;

      const progPtr = exports.air_style_selector_query_program_ensure(programBytes.length) >>> 0;
      if (progPtr === 0) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.STAGING_FAILED,
          'air_style_selector_query_program_ensure returned 0',
          { operation: 'program_ensure' },
        );
      }
      let buf = bufferOf();
      if (progPtr + programBytes.length > buf.byteLength) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.STAGING_FAILED,
          'query program span exceeds wasm memory',
          { operation: 'program_ensure' },
        );
      }
      new Uint8Array(buf, progPtr, programBytes.length).set(programBytes);

      const snapPtr = exports.air_style_input_ensure(snapshotBytes.length) >>> 0;
      if (snapPtr === 0) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.STAGING_FAILED,
          'air_style_input_ensure returned 0 for snapshot',
          { operation: 'snapshot_stage' },
        );
      }
      buf = bufferOf();
      if (snapPtr + snapshotBytes.length > buf.byteLength) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.STAGING_FAILED,
          'snapshot span exceeds wasm memory',
          { operation: 'snapshot_stage' },
        );
      }
      new Uint8Array(buf, snapPtr, snapshotBytes.length).set(snapshotBytes);

      const status = exports.air_style_selector_query(
        snapPtr,
        snapshotBytes.length,
        progPtr,
        programBytes.length,
        m,
        target,
        scope,
      ) >>> 0;
      if (status !== 0) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.QUERY_REJECTED,
          `air_style_selector_query rejected with status ${status}${STATUS_NAMES[status] ? ` (${STATUS_NAMES[status]})` : ''}`,
          { status, statusName: STATUS_NAMES[status] || null, mode: m },
        );
      }
      const count = exports.air_style_selector_query_result_count() >>> 0;
      if (count === 0) return [];
      if (m !== QUERY_KERNEL_MODE.ALL && count > 1) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
          `query mode ${m} returned ${count} results`,
          { count, mode: m },
        );
      }
      const resPtr = exports.air_style_selector_query_result_ptr() >>> 0;
      if (resPtr === 0 || resPtr % 4 !== 0) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
          'query result pointer is null or misaligned',
          { resPtr, count },
        );
      }
      buf = bufferOf();
      if (resPtr + count * 4 > buf.byteLength) {
        throw new QueryCoreAdapterError(
          QUERY_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
          'query result span exceeds wasm memory',
          { resPtr, count },
        );
      }
      const out = new Array(count);
      if (HOST_LITTLE_ENDIAN) {
        const view = new Uint32Array(buf, resPtr, count);
        if (nodeCount === null) {
          for (let i = 0; i < count; i++) out[i] = view[i];
          return out;
        }
        for (let i = 0; i < count; i++) {
          const idx = view[i];
          if (idx >= nodeCount) {
            throw new QueryCoreAdapterError(
              QUERY_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
              `query result index ${idx} out of range (nodeCount ${nodeCount})`,
              { index: idx, nodeCount, mode: m },
            );
          }
          out[i] = idx;
        }
        return out;
      }
      const view = new DataView(buf, resPtr, count * 4);
      for (let i = 0; i < count; i++) {
        const idx = view.getUint32(i * 4, true);
        if (nodeCount !== null && idx >= nodeCount) {
          throw new QueryCoreAdapterError(
            QUERY_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
            `query result index ${idx} out of range (nodeCount ${nodeCount})`,
            { index: idx, nodeCount, mode: m },
          );
        }
        out[i] = idx;
      }
      return out;
    },

    dispose() {
      disposed = true;
      programCache.clear();
      compiledCache.clear();
      selectorParser = null;
      selectorParserError = null;
    },

    get isDisposed() {
      return disposed;
    },
  };
}

/**
 * Validate an injected core handle / wasm exports object and return a query
 * adapter, or `null` when no selector-query surface is present.
 *
 * Absence is classified by the selector-query-specific entry exports only
 * (`air_style_selector_query`, `air_style_selector_query_program_ensure`):
 * both absent — e.g. a core carrying only the shared `air_style_input_ensure`
 * or a selector-parse-only core — returns `null` so callers keep the JS matcher
 * oracle. Once any selector-query entry is present the surface is treated as
 * bound: a partial surface (any of the 14 `QUERY_CORE_REQUIRED_EXPORTS`
 * missing/non-callable) throws `QueryCoreAdapterError` (`INVALID_EXPORTS`)
 * instead of silently falling back to JS.
 */
export function createQueryCoreAdapter({ core } = {}) {
  if (!core || typeof core !== 'object') return null;
  const exports = (core.exports && typeof core.exports === 'object') ? core.exports : core;
  if (!exports || typeof exports !== 'object') return null;

  let hasQueryEntry = false;
  for (const name of QUERY_CORE_SELECTOR_QUERY_ENTRY_EXPORTS) {
    let value;
    try {
      value = exports[name];
    } catch (err) {
      throw new QueryCoreAdapterError(
        QUERY_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
        `selector-query export ${name} getter threw: ${err && err.message ? err.message : String(err)}`,
        { exportName: name, cause: err },
      );
    }
    if (typeof value === 'function') { hasQueryEntry = true; break; }
  }
  if (!hasQueryEntry) return null;
  const missing = [];
  const invalid = [];
  for (const name of QUERY_CORE_REQUIRED_EXPORTS) {
    let value;
    try {
      value = exports[name];
    } catch (err) {
      throw new QueryCoreAdapterError(
        QUERY_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
        `selector-query export ${name} getter threw: ${err && err.message ? err.message : String(err)}`,
        { exportName: name, cause: err },
      );
    }
    if (value === undefined) missing.push(name);
    else if (typeof value !== 'function') invalid.push(name);
  }
  if (missing.length > 0 || invalid.length > 0) {
    const details = {
      missing,
      nonCallable: invalid,
      present: QUERY_CORE_REQUIRED_EXPORTS.length - missing.length - invalid.length,
      required: QUERY_CORE_REQUIRED_EXPORTS.length,
    };
    if (invalid.length > 0) details.exportName = invalid[0];
    throw new QueryCoreAdapterError(
      QUERY_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
      `partial selector-query surface: ${missing.length} missing${missing.length ? ` (${missing.join(', ')})` : ''}, ${invalid.length} non-callable${invalid.length ? ` (${invalid.join(', ')})` : ''} of ${QUERY_CORE_REQUIRED_EXPORTS.length} required exports`,
      details,
    );
  }

  let coreMemory;
  let exportMemory;
  try {
    coreMemory = core && core.memory;
    exportMemory = exports.memory;
  } catch (err) {
    throw new QueryCoreAdapterError(
      QUERY_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      `query core memory property access threw: ${err && err.message ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (coreMemory && exportMemory && coreMemory !== exportMemory) {
    throw new QueryCoreAdapterError(
      QUERY_CORE_ADAPTER_ERROR.MEMORY_MISMATCH,
      'core.memory and exports.memory disagree',
    );
  }
  const memory = coreMemory || exportMemory;
  let memoryBuffer;
  try {
    memoryBuffer = memory ? memory.buffer : undefined;
  } catch (err) {
    throw new QueryCoreAdapterError(
      QUERY_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      `query core memory.buffer access threw: ${err && err.message ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (!memory || !memoryBuffer || typeof memoryBuffer.byteLength !== 'number') {
    throw new QueryCoreAdapterError(
      QUERY_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      'query core memory is missing or invalid',
    );
  }

  let queryAbi;
  try {
    queryAbi = exports.air_style_selector_query_abi_version() >>> 0;
  } catch (err) {
    throw new QueryCoreAdapterError(
      QUERY_CORE_ADAPTER_ERROR.ABI_PROBE_FAILED,
      `air_style_selector_query_abi_version threw: ${err && err.message ? err.message : String(err)}`,
      { exportName: 'air_style_selector_query_abi_version', cause: err },
    );
  }
  if (queryAbi !== QUERY_KERNEL_ABI_VERSION) {
    throw new QueryCoreAdapterError(
      QUERY_CORE_ADAPTER_ERROR.QUERY_ABI_VERSION_MISMATCH,
      `unsupported selector query ABI version ${queryAbi} (expected ${QUERY_KERNEL_ABI_VERSION})`,
      { expected: QUERY_KERNEL_ABI_VERSION, actual: queryAbi },
    );
  }
  let selectorAbi;
  try {
    selectorAbi = exports.air_style_selector_abi_version() >>> 0;
  } catch (err) {
    throw new QueryCoreAdapterError(
      QUERY_CORE_ADAPTER_ERROR.ABI_PROBE_FAILED,
      `air_style_selector_abi_version threw: ${err && err.message ? err.message : String(err)}`,
      { exportName: 'air_style_selector_abi_version', cause: err },
    );
  }
  if (selectorAbi !== SELECTOR_KERNEL_ABI_VERSION) {
    throw new QueryCoreAdapterError(
      QUERY_CORE_ADAPTER_ERROR.SELECTOR_ABI_VERSION_MISMATCH,
      `unsupported selector parse ABI version ${selectorAbi} (expected ${SELECTOR_KERNEL_ABI_VERSION})`,
      { expected: SELECTOR_KERNEL_ABI_VERSION, actual: selectorAbi },
    );
  }
  return createAdapterInstance(exports, memory);
}

// ---- module-level provider fallback (documents without a provider hook) ----
let moduleProvider = null;
let moduleAdapterSource = null;
let moduleAdapter = null;
let moduleAdapterError = null;
let moduleSelectorParserSource = null;
let moduleSelectorParser = null;
let moduleSelectorParserError = null;

/**
 * Register a global query kernel provider (core exports object, `{ exports,
 * memory }` handle, or a zero-arg function returning either; `null` clears).
 * Document-level `VirtualDocument.setQueryCoreProvider` takes precedence.
 */
export function setQueryKernelProvider(provider) {
  moduleProvider = (typeof provider === 'function' || (provider !== null && typeof provider === 'object'))
    ? provider
    : null;
  moduleAdapterSource = null;
  moduleAdapter = null;
  moduleAdapterError = null;
  moduleSelectorParserSource = null;
  moduleSelectorParser = null;
  moduleSelectorParserError = null;
  return moduleProvider;
}

export function getQueryKernelProvider() {
  return moduleProvider;
}

function resolveModuleProviderAdapter() {
  const provider = moduleProvider;
  if (!provider) {
    moduleAdapterSource = null;
    moduleAdapter = null;
    moduleAdapterError = null;
    return null;
  }
  let source = provider;
  if (typeof provider === 'function') {
    try {
      source = provider();
    } catch (err) {
      moduleAdapterSource = null;
      moduleAdapter = null;
      moduleAdapterError = null;
      if (err instanceof QueryCoreAdapterError) throw err;
      throw new QueryCoreAdapterError(
        QUERY_CORE_ADAPTER_ERROR.INVALID_CORE,
        `query core provider threw: ${err && err.message ? err.message : String(err)}`,
        { reason: 'provider-throw', cause: err },
      );
    }
    if (source === null || source === undefined) {
      moduleAdapterSource = null;
      moduleAdapter = null;
      moduleAdapterError = null;
      return null;
    }
  }
  if (!source || typeof source !== 'object') {
    moduleAdapterSource = null;
    moduleAdapter = null;
    moduleAdapterError = null;
    throw new QueryCoreAdapterError(
      QUERY_CORE_ADAPTER_ERROR.INVALID_CORE,
      `query core provider returned an invalid binding (${source === null ? 'null' : typeof source})`,
      { reason: 'provider-binding' },
    );
  }
  if (source !== moduleAdapterSource) {
    moduleAdapterSource = source;
    moduleAdapterError = null;
    try {
      moduleAdapter = createQueryCoreAdapter({ core: source });
    } catch (err) {
      moduleAdapter = null;
      moduleAdapterError = err;
      throw err;
    }
  } else if (moduleAdapterError) {
    throw moduleAdapterError;
  }
  return moduleAdapter;
}

function resolveModuleSelectorParser() {
  const provider = moduleProvider;
  if (!provider) {
    moduleSelectorParserSource = null;
    moduleSelectorParser = null;
    moduleSelectorParserError = null;
    return null;
  }
  let source = provider;
  if (typeof provider === 'function') {
    try {
      source = provider();
    } catch (err) {
      moduleSelectorParserSource = null;
      moduleSelectorParser = null;
      moduleSelectorParserError = null;
      if (err instanceof QueryCoreAdapterError) throw err;
      throw new QueryCoreAdapterError(
        QUERY_CORE_ADAPTER_ERROR.INVALID_CORE,
        `query core provider threw: ${err && err.message ? err.message : String(err)}`,
        { reason: 'provider-throw', cause: err },
      );
    }
    if (source === null || source === undefined) {
      moduleSelectorParserSource = null;
      moduleSelectorParser = null;
      moduleSelectorParserError = null;
      return null;
    }
  }
  if (!source || typeof source !== 'object') {
    moduleSelectorParserSource = null;
    moduleSelectorParser = null;
    moduleSelectorParserError = null;
    throw new QueryCoreAdapterError(
      QUERY_CORE_ADAPTER_ERROR.INVALID_CORE,
      `query core provider returned an invalid binding (${source === null ? 'null' : typeof source})`,
      { reason: 'provider-binding' },
    );
  }
  if (source !== moduleSelectorParserSource) {
    moduleSelectorParserSource = source;
    moduleSelectorParserError = null;
    try {
      moduleSelectorParser = resolveQuerySelectorParserFromSource(source);
    } catch (err) {
      moduleSelectorParser = null;
      moduleSelectorParserError = err;
      throw err;
    }
  } else if (moduleSelectorParserError) {
    throw moduleSelectorParserError;
  }
  return moduleSelectorParser;
}

/**
 * Resolve the query kernel adapter for a query root: document provider first
 * (`root._queryCoreAdapterFor()` / `root.ownerDocument._queryCoreAdapterFor()`),
 * then the module-level provider fallback. Returns `null` when unavailable.
 */
export function resolveQueryCoreAdapter(root) {
  const doc = root && (root.nodeType === 9 ? root : root.ownerDocument);
  if (doc && typeof doc._queryCoreAdapterFor === 'function') {
    const adapter = doc._queryCoreAdapterFor();
    if (adapter) return adapter;
  }
  return resolveModuleProviderAdapter();
}

/**
 * Resolve a kernel selector parser (query dialect) directly from a core
 * handle / exports object, cached per source object. Returns `null` when the
 * source lacks the 8-export selector-parse surface; a complete surface with a
 * bad selector ABI fails closed with QueryCoreAdapterError.
 */
export function resolveQuerySelectorParser(root) {
  const doc = root && (root.nodeType === 9 ? root : root.ownerDocument);
  if (doc && typeof doc._querySelectorParserFor === 'function') {
    const parser = doc._querySelectorParserFor();
    if (parser) return parser;
  }
  return resolveModuleSelectorParser();
}

function resolveSelectorParserFromSource(source) {
  const exports = (source.exports && typeof source.exports === 'object') ? source.exports : source;
  if (!exports || typeof exports !== 'object') return null;
  if (!hasSelectorKernelExports(exports)) return null;
  let memory;
  let memoryBuffer;
  try {
    memory = source.memory;
    if (memory === undefined) {
      const exportsMem = exports.memory;
      if (exportsMem !== undefined) memory = exportsMem;
    }
    memoryBuffer = memory === undefined || memory === null ? undefined : memory.buffer;
  } catch (err) {
    throw new QueryCoreAdapterError(
      QUERY_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      `query selector parser memory access threw: ${err && err.message ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (!memoryBuffer || typeof memoryBuffer.byteLength !== 'number') {
    throw new QueryCoreAdapterError(
      QUERY_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      'query selector parser memory is missing or invalid',
    );
  }
  try {
    return createSelectorKernelParser({ exports, memory });
  } catch (err) {
    throw new QueryCoreAdapterError(
      QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED,
      `selector kernel parser resolution failed: ${err && err.message ? err.message : String(err)}`,
      { cause: err, operation: 'selector_kernel_parser' },
    );
  }
}

/**
 * Resolve a kernel selector parser directly from a core handle / raw exports
 * object (feature-detected via the 8-export selector-parse surface). Returns
 * `null` when the surface is absent; a complete surface with invalid memory or
 * a bad selector ABI fails closed with QueryCoreAdapterError.
 */
export function resolveQuerySelectorParserFromSource(source) {
  if (!source || typeof source !== 'object') return null;
  return resolveSelectorParserFromSource(source);
}
