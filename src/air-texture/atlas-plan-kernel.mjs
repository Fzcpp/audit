// M395 RES-1: pure JS adapter for the Rust glyph-atlas shelf
// packing planner (`atlas-plan` Cargo feature of `crates/audit-font-shaper`).
//
// The Rust planner is a pure integer port of the canonical JS shelf allocator
// (`atlas-dirty.mjs` `createGlyphPageSurface.alloc`) plus the multi-page
// glyph allocation loop of `glyph-atlas.mjs` (`addGlyph` ->
// `ensureSpaceFor` / `fitsBlankPage`) for a fresh atlas with
// `overflowPolicy: 'fail'`. The JS implementation stays the oracle; this adapter only consumes the
// `fs_atlas_plan` / `fs_atlas_plan_output_ptr` / `fs_atlas_plan_output_len`
// exports. The atlas-plan slice exports live in the unified `dist`
// artifact (`crates/audit-core/dist/audit_core.wasm`, the default artifact
// in `ATLAS_PLAN_ABI.ARTIFACT`) alongside `fs_input_ensure_capacity` and shared
// `memory`; the standalone `audit-font-shaper` dist builds are retired.
// Export availability is feature-detected at runtime through the adapter
// (`hasAtlasPlanExports` / `createAtlasPlanKernel`), so a binding without the
// atlas-plan exports is rejected fail-closed.
//
// ABI contract (see `crates/audit-font-shaper/ATLAS_PLAN_ABI.md`):
//   - request staging reuses the shared `audit-arena` Font slot protocol:
//     `fs_input_ensure_capacity(glyphCount * 8)` returns the 64-byte-aligned
//     base pointer and resets the slot cursor; the adapter then writes
//     `glyphCount` little-endian u32 pairs `[width, height]` through a fresh
//     `Uint32Array` view built from the live `memory.buffer` (never a cached
//     view across a call that may grow memory). Staging restages the Font
//     slot, so a resident parsed face escapes to an owned backing
//     (copy-on-restage) and font metrics keep answering.
//   - `fs_atlas_plan(pageWidth, pageHeight, padding, gap, maxPages, glyphCount)`
//     returns 0 on success or a negative fail-closed code (`-1` invalid
//     params, `-2` glyph cap, `-3` staged input unavailable, `-4` allocation
//     failure); on failure the output buffer is cleared.
//   - output words: header 3 `[pageCount, placedCount, failedCount]`,
//     `glyphCount` glyph records x 4 `[pageIndex, x, y, status]` (status 0
//     placed, 1 glyph-too-large, 2 max-pages), `pageCount` page records x 3
//     `[cursorX, cursorY, shelfHeight]`.
//
// Fail-closed validation: missing exports, a non-ArrayBuffer memory, malformed
// arguments (non-integer / out-of-range sizes), a null staging pointer,
// misaligned or out-of-bounds pointers, traps, non-integer native returns and
// inconsistent output lengths all raise `AtlasPlanKernelError` with a typed
// `code`. Pure JS + WebAssembly only: no Node built-ins, no host globals, no
// dynamic code generation, LF endings.

export const ATLAS_PLAN_STATUS = Object.freeze({
  PLACED: 0,
  GLYPH_TOO_LARGE: 1,
  MAX_PAGES: 2,
});

export const ATLAS_PLAN_STATUS_NAMES = Object.freeze({
  0: 'placed',
  1: 'glyph-too-large',
  2: 'max-pages',
});

export const ATLAS_PLAN_RETURN = Object.freeze({
  OK: 0,
  INVALID_PARAMS: -1,
  TOO_MANY_GLYPHS: -2,
  INPUT_UNAVAILABLE: -3,
  ALLOCATION: -4,
});

export const ATLAS_PLAN_ERROR = Object.freeze({
  INVALID_SOURCE: 'ATLAS_PLAN_INVALID_SOURCE',
  INVALID_EXPORTS: 'ATLAS_PLAN_INVALID_EXPORTS',
  MISSING_EXPORTS: 'ATLAS_PLAN_MISSING_EXPORTS',
  MEMORY_INVALID: 'ATLAS_PLAN_MEMORY_INVALID',
  INVALID_ARGUMENT: 'ATLAS_PLAN_INVALID_ARGUMENT',
  TOO_MANY_GLYPHS: 'ATLAS_PLAN_TOO_MANY_GLYPHS',
  INPUT_STAGE_FAILED: 'ATLAS_PLAN_INPUT_STAGE_FAILED',
  KERNEL_FAILED: 'ATLAS_PLAN_KERNEL_FAILED',
  INVALID_RESULT: 'ATLAS_PLAN_INVALID_RESULT',
  EXPORT_CALL_FAILED: 'ATLAS_PLAN_EXPORT_CALL_FAILED',
});

export const ATLAS_PLAN_ABI = Object.freeze({
  FEATURE: 'atlas-plan',
  ARTIFACT: 'crates/audit-core/dist/audit_core.wasm',
  FUNCTIONS: Object.freeze([
    'fs_atlas_plan',
    'fs_atlas_plan_output_ptr',
    'fs_atlas_plan_output_len',
    'fs_input_ensure_capacity',
  ]),
  HEADER_WORDS: 3,
  GLYPH_WORDS: 4,
  PAGE_WORDS: 3,
  REQUEST_WORDS_PER_GLYPH: 2,
  REQUEST_BYTES_PER_GLYPH: 8,
  MAX_GLYPHS: 1 << 18,
  MAX_DIM: 0x7fffffff,
});

const RESERVED_ERROR_KEYS = new Set(['name', 'message', 'code', 'errorCode', 'details', 'stack']);

export class AtlasPlanKernelError extends Error {
  constructor(message, code = ATLAS_PLAN_ERROR.INVALID_SOURCE, details = undefined, cause = undefined) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'AtlasPlanKernelError';
    this.code = code;
    this.errorCode = code;
    if (cause !== undefined) this.cause = cause;
    const info = details && typeof details === 'object' ? details : {};
    this.details = Object.freeze({ ...info });
    for (const key of Object.keys(info)) {
      if (RESERVED_ERROR_KEYS.has(key)) continue;
      if (info[key] !== undefined) this[key] = info[key];
    }
  }
}

function atlasPlanError(message, code, details, cause) {
  return new AtlasPlanKernelError(`atlas-plan-kernel: ${message}`, code, details, cause);
}

function isObjectLike(value) {
  return Boolean(value) && (typeof value === 'object' || typeof value === 'function');
}

function readMemory(memory) {
  if (!isObjectLike(memory)) return null;
  let buffer;
  try {
    buffer = memory.buffer;
  } catch (cause) {
    throw atlasPlanError('memory.buffer could not be read', ATLAS_PLAN_ERROR.MEMORY_INVALID, undefined, cause);
  }
  if (!isObjectLike(buffer)) return null;
  let byteLength;
  try {
    byteLength = buffer.byteLength;
  } catch (cause) {
    throw atlasPlanError('memory.buffer.byteLength could not be read', ATLAS_PLAN_ERROR.MEMORY_INVALID, undefined, cause);
  }
  if (typeof byteLength !== 'number' || !Number.isFinite(byteLength) || byteLength <= 0) return null;
  return memory;
}

function readFunction(exportsTable, name) {
  const value = exportsTable[name];
  return typeof value === 'function' ? value : null;
}

/**
 * Whether an exports table carries the full `atlas-plan` additive surface
 * (`fs_atlas_plan` + output pointer/length + shared Font slot staging).
 * The unified `dist` artifact (`ATLAS_PLAN_ABI.ARTIFACT`) returns `true`;
 * a binding without the atlas-plan exports returns `false`.
 */
export function hasAtlasPlanExports(exports) {
  if (!isObjectLike(exports)) return false;
  try {
    for (const name of ATLAS_PLAN_ABI.FUNCTIONS) {
      if (readFunction(exports, name) === null) return false;
    }
  } catch (cause) {
    throw atlasPlanError('atlas-plan export property could not be read', ATLAS_PLAN_ERROR.INVALID_EXPORTS, undefined, cause);
  }
  return true;
}

function resolveBinding(source) {
  if (!isObjectLike(source)) {
    throw atlasPlanError('source must be a wasm exports table, a { exports, memory } wrapper or a wasm Instance', ATLAS_PLAN_ERROR.INVALID_SOURCE);
  }
  let exportsTable = null;
  let memoryCandidate;
  try {
    const nested = source.exports;
    if (isObjectLike(nested)) {
      exportsTable = nested;
      const wrapperMemory = source.memory;
      memoryCandidate = wrapperMemory !== undefined ? wrapperMemory : exportsTable.memory;
    } else {
      exportsTable = source;
      memoryCandidate = source.memory;
    }
  } catch (cause) {
    throw atlasPlanError('source exports/memory could not be read', ATLAS_PLAN_ERROR.INVALID_SOURCE, undefined, cause);
  }
  if (!isObjectLike(exportsTable)) {
    throw atlasPlanError('source does not expose an exports table', ATLAS_PLAN_ERROR.INVALID_SOURCE);
  }
  const missing = [];
  try {
    for (const name of ATLAS_PLAN_ABI.FUNCTIONS) {
      if (readFunction(exportsTable, name) === null) missing.push(name);
    }
  } catch (cause) {
    throw atlasPlanError('atlas-plan export property could not be read', ATLAS_PLAN_ERROR.MISSING_EXPORTS, { missing }, cause);
  }
  if (missing.length > 0) {
    throw atlasPlanError(
      `missing atlas-plan exports: ${missing.join(', ')} (use crates/audit-core/dist/audit_core.wasm or a build with --features atlas-plan)`,
      ATLAS_PLAN_ERROR.MISSING_EXPORTS,
      { missing },
    );
  }
  const memory = readMemory(memoryCandidate);
  if (!memory) {
    throw atlasPlanError('atlas-plan kernel requires a non-empty ArrayBuffer-backed memory', ATLAS_PLAN_ERROR.MEMORY_INVALID);
  }
  return { exportsTable, memory };
}

function requireInteger(value, label, min, max) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw atlasPlanError(`${label} must be an integer in ${min}..${max}`, ATLAS_PLAN_ERROR.INVALID_ARGUMENT, { label });
  }
  return value;
}

function readIntegerOption(request, key, defaultValue, min, max) {
  let value;
  try {
    value = request[key];
  } catch (cause) {
    throw atlasPlanError(`${key} must be a readable integer`, ATLAS_PLAN_ERROR.INVALID_ARGUMENT, { label: key }, cause);
  }
  if (value === undefined) return defaultValue;
  return requireInteger(value, key, min, max);
}

function normalizeGlyphSize(glyph, index) {
  let width;
  let height;
  if (Array.isArray(glyph)) {
    width = glyph[0];
    height = glyph[1];
  } else if (isObjectLike(glyph)) {
    try {
      width = glyph.width;
      height = glyph.height;
    } catch (cause) {
      throw atlasPlanError(`glyphs[${index}] width/height must be readable`, ATLAS_PLAN_ERROR.INVALID_ARGUMENT, { index }, cause);
    }
  } else {
    throw atlasPlanError(`glyphs[${index}] must be { width, height } or [width, height]`, ATLAS_PLAN_ERROR.INVALID_ARGUMENT, { index });
  }
  requireInteger(width, `glyphs[${index}].width`, 0, 0xffffffff);
  requireInteger(height, `glyphs[${index}].height`, 0, 0xffffffff);
  return [width, height];
}

/**
 * Build an `atlas-plan` kernel facade over an injected wasm binding (such as
 * the unified `dist` core exports).
 *
 * `source` accepts a raw exports table, a `{ exports, memory }` wrapper or a
 * wasm Instance-like object. Missing exports / memory fail closed with
 * `ATLAS_PLAN_ERROR.MISSING_EXPORTS` / `MEMORY_INVALID`.
 *
 * Returns `{ exports, memory, plan(request) }` where `plan` takes
 * `{ pageWidth, pageHeight, padding = 0, gap = padding, maxPages = 1,
 * glyphs: [{ width, height } | [width, height], ...] }` and resolves to
 * `{ ok: true, pageCount, placedCount, failedCount, glyphs, pages }`
 * (`glyphs[i] = { pageIndex, x, y, status, statusName, placed }`,
 * `pages[i] = { cursorX, cursorY, shelfHeight }`).
 */
export function createAtlasPlanKernel(source) {
  const { exportsTable, memory } = resolveBinding(source);
  const fnPlan = readFunction(exportsTable, 'fs_atlas_plan');
  const fnOutputPtr = readFunction(exportsTable, 'fs_atlas_plan_output_ptr');
  const fnOutputLen = readFunction(exportsTable, 'fs_atlas_plan_output_len');
  const fnEnsureInput = readFunction(exportsTable, 'fs_input_ensure_capacity');

  function callExport(name, fn, args) {
    try {
      return fn(...args);
    } catch (cause) {
      if (cause instanceof AtlasPlanKernelError) throw cause;
      const message = cause && typeof cause.message === 'string' ? cause.message : 'export call failed';
      throw atlasPlanError(`${name} failed: ${message}`, ATLAS_PLAN_ERROR.EXPORT_CALL_FAILED, { exportName: name }, cause);
    }
  }

  function plan(request) {
    if (!isObjectLike(request)) {
      throw atlasPlanError('plan request must be an object', ATLAS_PLAN_ERROR.INVALID_ARGUMENT);
    }
    const pageWidth = readIntegerOption(request, 'pageWidth', undefined, 1, ATLAS_PLAN_ABI.MAX_DIM);
    const pageHeight = readIntegerOption(request, 'pageHeight', undefined, 1, ATLAS_PLAN_ABI.MAX_DIM);
    if (pageWidth === undefined || pageHeight === undefined) {
      throw atlasPlanError('plan request requires pageWidth and pageHeight', ATLAS_PLAN_ERROR.INVALID_ARGUMENT);
    }
    const padding = readIntegerOption(request, 'padding', 0, 0, ATLAS_PLAN_ABI.MAX_DIM);
    const gap = readIntegerOption(request, 'gap', padding, 0, ATLAS_PLAN_ABI.MAX_DIM);
    const maxPages = readIntegerOption(request, 'maxPages', 1, 1, 0xffffffff);
    let glyphsRaw;
    try {
      glyphsRaw = request.glyphs;
    } catch (cause) {
      throw atlasPlanError('plan request glyphs must be readable', ATLAS_PLAN_ERROR.INVALID_ARGUMENT, undefined, cause);
    }
    if (!Array.isArray(glyphsRaw)) {
      throw atlasPlanError('plan request requires a glyphs array', ATLAS_PLAN_ERROR.INVALID_ARGUMENT);
    }
    const count = glyphsRaw.length;
    if (!Number.isInteger(count) || count < 0) {
      throw atlasPlanError('glyphs length must be a non-negative integer', ATLAS_PLAN_ERROR.INVALID_ARGUMENT);
    }
    if (count > ATLAS_PLAN_ABI.MAX_GLYPHS) {
      throw atlasPlanError(
        `glyph count ${count} exceeds the atlas-plan cap ${ATLAS_PLAN_ABI.MAX_GLYPHS}`,
        ATLAS_PLAN_ERROR.TOO_MANY_GLYPHS,
        { count },
      );
    }
    const widths = new Uint32Array(count);
    const heights = new Uint32Array(count);
    for (let i = 0; i < count; i += 1) {
      const [width, height] = normalizeGlyphSize(glyphsRaw[i], i);
      widths[i] = width;
      heights[i] = height;
    }

    // Stage the request pairs in the shared Font slot, then re-read the live
    // memory buffer for the write view (ensure may have grown memory).
    if (count > 0) {
      const byteLength = count * ATLAS_PLAN_ABI.REQUEST_BYTES_PER_GLYPH;
      const rawPtr = callExport('fs_input_ensure_capacity', fnEnsureInput, [byteLength]);
      if (typeof rawPtr !== 'number' || !Number.isInteger(rawPtr)) {
        throw atlasPlanError('fs_input_ensure_capacity returned a non-integer pointer', ATLAS_PLAN_ERROR.INVALID_RESULT);
      }
      const ptr = rawPtr >>> 0;
      if (ptr === 0) {
        throw atlasPlanError(
          `fs_input_ensure_capacity(${byteLength}) refused to stage the request`,
          ATLAS_PLAN_ERROR.INPUT_STAGE_FAILED,
          { byteLength },
        );
      }
      const buffer = memory.buffer;
      if (ptr % 4 !== 0 || ptr + byteLength > buffer.byteLength) {
        throw atlasPlanError('staged request pointer is misaligned or out of bounds', ATLAS_PLAN_ERROR.INVALID_RESULT, { ptr, byteLength });
      }
      const staged = new Uint32Array(buffer, ptr, count * ATLAS_PLAN_ABI.REQUEST_WORDS_PER_GLYPH);
      for (let i = 0; i < count; i += 1) {
        staged[i * 2] = widths[i];
        staged[i * 2 + 1] = heights[i];
      }
    }

    const rawStatus = callExport('fs_atlas_plan', fnPlan, [pageWidth, pageHeight, padding, gap, maxPages, count]);
    if (typeof rawStatus !== 'number' || !Number.isInteger(rawStatus)) {
      throw atlasPlanError('fs_atlas_plan returned a non-integer status', ATLAS_PLAN_ERROR.INVALID_RESULT);
    }
    if (rawStatus !== ATLAS_PLAN_RETURN.OK) {
      if (rawStatus === ATLAS_PLAN_RETURN.INVALID_PARAMS) {
        throw atlasPlanError('fs_atlas_plan rejected the planning parameters', ATLAS_PLAN_ERROR.INVALID_ARGUMENT, { nativeCode: rawStatus });
      }
      if (rawStatus === ATLAS_PLAN_RETURN.TOO_MANY_GLYPHS) {
        throw atlasPlanError('fs_atlas_plan rejected the glyph count', ATLAS_PLAN_ERROR.TOO_MANY_GLYPHS, { nativeCode: rawStatus });
      }
      if (rawStatus === ATLAS_PLAN_RETURN.INPUT_UNAVAILABLE) {
        throw atlasPlanError('fs_atlas_plan could not read the staged request', ATLAS_PLAN_ERROR.INPUT_STAGE_FAILED, { nativeCode: rawStatus });
      }
      throw atlasPlanError('fs_atlas_plan failed closed', ATLAS_PLAN_ERROR.KERNEL_FAILED, { nativeCode: rawStatus });
    }

    const rawLen = callExport('fs_atlas_plan_output_len', fnOutputLen, []);
    if (typeof rawLen !== 'number' || !Number.isInteger(rawLen) || rawLen < 0) {
      throw atlasPlanError('fs_atlas_plan_output_len returned a non-integer length', ATLAS_PLAN_ERROR.INVALID_RESULT);
    }
    const outputLen = rawLen >>> 0;
    if (outputLen < ATLAS_PLAN_ABI.HEADER_WORDS) {
      throw atlasPlanError(`fs_atlas_plan output has ${outputLen} words (expected at least ${ATLAS_PLAN_ABI.HEADER_WORDS})`, ATLAS_PLAN_ERROR.INVALID_RESULT);
    }
    const rawOutputPtr = callExport('fs_atlas_plan_output_ptr', fnOutputPtr, []);
    if (typeof rawOutputPtr !== 'number' || !Number.isInteger(rawOutputPtr)) {
      throw atlasPlanError('fs_atlas_plan_output_ptr returned a non-integer pointer', ATLAS_PLAN_ERROR.INVALID_RESULT);
    }
    const outputPtr = rawOutputPtr >>> 0;
    const buffer = memory.buffer;
    if (outputPtr % 4 !== 0 || outputPtr + outputLen * 4 > buffer.byteLength) {
      throw atlasPlanError('fs_atlas_plan output pointer is misaligned or out of bounds', ATLAS_PLAN_ERROR.INVALID_RESULT, { outputPtr, outputLen });
    }
    const words = new Uint32Array(buffer, outputPtr, outputLen);
    const pageCount = words[0];
    const placedCount = words[1];
    const failedCount = words[2];
    if (placedCount + failedCount !== count) {
      throw atlasPlanError(
        `fs_atlas_plan header counts ${placedCount}+${failedCount} do not match glyph count ${count}`,
        ATLAS_PLAN_ERROR.INVALID_RESULT,
      );
    }
    const expectedWords = ATLAS_PLAN_ABI.HEADER_WORDS
      + count * ATLAS_PLAN_ABI.GLYPH_WORDS
      + pageCount * ATLAS_PLAN_ABI.PAGE_WORDS;
    if (outputLen !== expectedWords) {
      throw atlasPlanError(
        `fs_atlas_plan output has ${outputLen} words (expected ${expectedWords})`,
        ATLAS_PLAN_ERROR.INVALID_RESULT,
      );
    }
    const glyphs = new Array(count);
    let offset = ATLAS_PLAN_ABI.HEADER_WORDS;
    for (let i = 0; i < count; i += 1) {
      const status = words[offset + 3];
      const statusName = ATLAS_PLAN_STATUS_NAMES[status];
      if (statusName === undefined) {
        throw atlasPlanError(`fs_atlas_plan glyph ${i} has unknown status ${status}`, ATLAS_PLAN_ERROR.INVALID_RESULT, { index: i, status });
      }
      glyphs[i] = {
        pageIndex: words[offset],
        x: words[offset + 1],
        y: words[offset + 2],
        status,
        statusName,
        placed: status === ATLAS_PLAN_STATUS.PLACED,
      };
      offset += ATLAS_PLAN_ABI.GLYPH_WORDS;
    }
    const pages = new Array(pageCount);
    for (let i = 0; i < pageCount; i += 1) {
      pages[i] = {
        cursorX: words[offset],
        cursorY: words[offset + 1],
        shelfHeight: words[offset + 2],
      };
      offset += ATLAS_PLAN_ABI.PAGE_WORDS;
    }
    return { ok: true, pageCount, placedCount, failedCount, glyphs, pages };
  }

  return { exports: exportsTable, memory, plan };
}

export default createAtlasPlanKernel;
