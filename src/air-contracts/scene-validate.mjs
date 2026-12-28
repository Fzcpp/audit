/**
 * Strict fail-fast contract validation for a unified WebGL2 render scene.
 *
 * A render pass must validate every draw item BEFORE any GL call. Downstream
 * packing tolerates bad input by coercing it (`finiteOr` fallbacks), skipping
 * unsupported shapes, or substituting defaults; that silent repair hides
 * producer bugs and can paint geometry the scene never declared. This module
 * is the opposite boundary: it inspects the raw plan and either accepts it
 * whole or reports every contract violation at once as a typed
 * `RenderContractError`. Callers must not catch-and-continue into a draw.
 *
 * The module is pure and side-effect free on import (zero `node:` imports),
 * so it is safe to load in the browser and in the wx mini-game runtime. It
 * never mutates the target and never reads through a throwing getter without
 * recording a structured error instead.
 *
 * Accepted target shapes:
 *   - an array of draw items, or
 *   - a render-plan object `{ items: [...] }` (extra plan fields ignored).
 *
 * Item fields are validated only when present (`undefined` means absent;
 * `null` means absent for the nullable fields `clipRect`, `resolvedClipPath`,
 * `clipPath`, `uvRect`, `uvs`, `glyphUvs`, `bounds` and `matrix`; for the
 * remaining fields `null` is a present invalid value). Recognised shapes
 * mirror the real producers:
 *   - `kind`: numeric `RENDER_KIND` code (1..9). The legacy `0` (aliases BOX
 *     in `renderPlanItemToInstanceFields` / batch.mjs) is rejected by
 *     default; pass `options.allowLegacyKindZero: true` to accept it.
 *   - `role`: string when present (any string, producers emit free-form
 *     roles such as `'background'`, `'glyph'`, `'backdrop-blur'`).
 *   - `rect` / `bounds`: `[x, y, w, h]` array (or typed view) or
 *     `{ x, y, w, h }` / `{ x, y, width, height }` object. `w`/`h` must be
 *     finite and >= 0 unless `options.allowNegativeSizes` is set.
 *   - `matrix` / `world`: affine `[a, b, c, d, e, f]` array (length >= 6,
 *     extra elements must still be finite), a `{ a, b, c, d, e, f }` object,
 *     or a 16-element column-major matrix (first 6 elements by the affine
 *     convention `[m0, m1, m4, m5, m12, m13]`). Non-finite components are
 *     always fatal (genuine data corruption). Singular / near-singular
 *     matrices pass by DEFAULT: CSS `scale(0)` / `scaleX(0)` and tiny
 *     `scale(1e-7)` are legal geometry that correctly paints as a
 *     collapsed point, not a contract violation. Callers that need an
 *     invertible transform (e.g. pointer inverse mapping) opt in with
 *     `options.requireInvertible: true` (optionally with `minDeterminant`),
 *     which then rejects non-identity matrices with
 *     `|a*d - b*c| <= minDeterminant`.
 *   - `transform`: `{ matrix, origin? }` wrapper (visibility.mjs shape);
 *     only `matrix` is validated here.
 *   - `color` / `borderColor`: `[r, g, b, a?]` array (length >= 3; channel
 *     values must be finite numbers in [0, 1] — the strict contract rejects
 *     out-of-range channels instead of clamping) or `{ r, g, b, a? }`.
 *   - `opacity`: finite number in [0, 1].
 *   - `uvRect` / `glyphUvs` / `uvs`: `[u0, v0, u1, v1]` finite numbers, or
 *     `{ u0, v0, u1, v1 }`. No range constraint (border-width packing reuses
 *     the slot, and negative UVs are a legitimate flip).
 *   - `clipRect`: `[x, y, w, h]` finite rect. Width/height must be >= 0,
 *     except the GPU sentinel `[0, 0, -1, 0]` (`w < 0` means unclipped in
 *     the instance layout) which is always accepted.
 *   - `resolvedClipPath`: concrete resolved geometry
 *     `polygon | inset | circle | ellipse` (side-records.mjs shapes;
 *     polygon points may be `{ x, y }` objects or `[x, y]` pairs, matching
 *     `normalizeResolvedClipShape`). Negative-size insets and zero radii
 *     are valid CSS (empty shapes) and pass.
 *   - `clipPath`: symbolic parseClipPath record. Validated leniently:
 *     known `type` with finite length carriers (numbers, `{ value, unit }`
 *     tokens, keyword strings) — see `validateSymbolicClip`.
 *
 * Polygon capacity: `side-records.mjs` accepts up to 4096 points and the GPU
 * clip table (`air-render/shaders.mjs` MAX_CLIP_POLYGON_POINTS = 4096, M1473
 * dynamic row width) accepts the same 4096-point domain; there is no
 * 64-point GPU cap and legal polygons are never dropped to unclipped paint.
 * Polygons above the 4096-point domain ceiling fail fast at clip
 * normalization (`RangeError` with code `CLIP_POLYGON_POINTS_EXCEEDED`). This
 * validator optionally enforces a stricter caller-declared capacity: pass
 * `options.clipCapacityPoints` or `options.maxPolygonPoints`. With neither
 * option there is no capacity check (only the >= 3 point rule), matching the
 * 4096-point domain contract.
 *
 * Options (all optional, validated defensively — hostile option values such
 * as revoked proxies or throwing iterators become structured
 * `options.*` errors and never leak a native exception; `validateSceneStrict`
 * only ever throws `RenderContractError`):
 *   - `throwOnError` (default true): `validateSceneStrict` throws
 *     `RenderContractError`; `false` returns `{ ok: false, ... }` instead.
 *   - `allowedKinds`: array/Set of accepted numeric kinds, replacing the
 *     default `RENDER_KIND` values.
 *   - `allowLegacyKindZero` (default false): accept `kind: 0` as BOX.
 *   - `requireKind` (default true): require `kind` on every item.
 *   - `allowNegativeSizes` (default false): allow negative `rect`/`bounds`
 *     width/height (still fully finite).
 *   - `requireInvertible` (default false): when true, reject singular /
 *     near-singular matrices (`|a*d - b*c| <= minDeterminant`). Default
 *     false because singular matrices are legal CSS (`scale(0)`); passing
 *     an explicit numeric `minDeterminant` also enables the check.
 *   - `minDeterminant` (default 1e-12): determinant magnitude floor, used
 *     only when the invertibility check is enabled.
 *   - `clipCapacityPoints` / `maxPolygonPoints`: polygon point capacity.
 *     `maxPolygonPoints` wins when both are given; `null` disables.
 *   - `checkDuplicates` (default false): also report repeated `nodeId`s.
 *   - `maxErrors` (default Infinity): cap collected errors (target-level
 *     errors always reported). Aggregation still covers every item until
 *     the cap is reached.
 *
 * Error records are `{ index, nodeId, field, reason, valueSummary }` where
 * `index` is the item position (`null` for target-level failures),
 * `nodeId` is the item's own `nodeId` when it is a number/string (else
 * `null`), `field` is a dotted path such as `rect.x` or
 * `resolvedClipPath.points[4].y`, and `valueSummary` is a bounded,
 * circular-safe description of the offending value. The error message
 * embeds the count and the first few summaries only, so `String(err)` and
 * JSON serialisation of `err.errors` never touch raw item graphs.
 */

import { RENDER_KIND } from './instance-layout.mjs';

const DEFAULT_ALLOWED_KINDS = Object.freeze(Object.values(RENDER_KIND));
const LEGACY_KIND_BOX = 0;
const DEFAULT_MIN_DETERMINANT = 1e-12;
const ALPHA_TOLERANCE = 1e-6;
const MAX_MESSAGE_ERRORS = 5;
const MAX_SUMMARY_LENGTH = 64;

const MATRIX_OBJECT_FIELDS = Object.freeze(['a', 'b', 'c', 'd', 'e', 'f']);
const RECT_OBJECT_FIELDS = Object.freeze(['x', 'y', 'w', 'h']);
const COLOR_OBJECT_FIELDS = Object.freeze(['r', 'g', 'b', 'a']);
const UV_OBJECT_FIELDS = Object.freeze(['u0', 'v0', 'u1', 'v1']);
const CLIP_FILL_RULES = Object.freeze(['nonzero', 'evenodd']);
const CLIP_POSITION_KEYWORDS = Object.freeze([
  'left', 'right', 'top', 'bottom', 'center',
  'closest-side', 'farthest-side', 'closest-corner', 'farthest-corner',
]);

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function safeGet(obj, key) {
  try {
    return { ok: true, value: obj[key] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function safeIsArray(value) {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeIsTypedView(value) {
  try {
    return ArrayBuffer.isView(value) && !(typeof DataView !== 'undefined' && value instanceof DataView);
  } catch {
    return false;
  }
}

function isSequence(value) {
  return safeIsArray(value) || safeIsTypedView(value);
}

function sequenceLength(value) {
  const got = safeGet(value, 'length');
  if (!got.ok || !Number.isInteger(got.value) || got.value < 0) return -1;
  return got.value;
}

/**
 * Bounded, circular-safe description of an offending value. Never reads
 * object graphs beyond the immediate value kind, so it is safe on cyclic
 * items, proxies with throwing traps, and `Symbol.toPrimitive` bombs.
 */
function summarizeValue(value) {
  try {
    if (value === null) return 'null';
    const type = typeof value;
    if (type === 'undefined' || type === 'boolean' || type === 'number' || type === 'bigint') {
      return String(value);
    }
    if (type === 'string') {
      const clipped = value.length > MAX_SUMMARY_LENGTH
        ? `${value.slice(0, MAX_SUMMARY_LENGTH)}...`
        : value;
      return JSON.stringify(clipped);
    }
    if (type === 'symbol') return 'symbol';
    if (type === 'function') return 'function';
    if (isSequence(value)) {
      const len = sequenceLength(value);
      return len >= 0 ? `array(len=${len})` : 'array';
    }
    return 'object';
  } catch {
    return 'unreadable';
  }
}

function nodeIdForReport(item) {
  if (item === null || (typeof item !== 'object' && typeof item !== 'function')) return null;
  const got = safeGet(item, 'nodeId');
  if (!got.ok) return null;
  const value = got.value;
  if (typeof value === 'number' || typeof value === 'string') return value;
  return null;
}

function readOptions(options) {
  const opts = { value: {}, malformed: false };
  if (options === undefined) return opts;
  if (options === null || (typeof options !== 'object' && typeof options !== 'function')) {
    opts.malformed = true;
    return opts;
  }
  opts.value = options;
  return opts;
}

function optionBool(options, key, fallback, report) {
  const got = safeGet(options, key);
  if (!got.ok) {
    report('unreadable', `options.${key} could not be read`, summarizeValue(undefined));
    return fallback;
  }
  if (got.value === undefined) return fallback;
  return got.value === true;
}

function isIntegerKindEntry(entry) {
  try {
    return Number.isInteger(entry);
  } catch {
    return false;
  }
}

/**
 * Totally guarded `instanceof Set` probe: `raw instanceof Set` itself throws
 * on revoked proxies ("Cannot perform 'getPrototypeOf'"), so the check must
 * never run unguarded. Returns false on any failure.
 */
function safeIsSet(value) {
  try {
    return value instanceof Set;
  } catch {
    return false;
  }
}

/**
 * Resolves the caller-declared kind whitelist. Hostile `allowedKinds` values
 * (revoked proxies, throwing `Symbol.iterator` getters/iterators, revoked
 * entries) must never leak a native exception: every probe, iteration step
 * and entry normalisation runs inside try/catch, failures become one
 * structured `options.allowedKinds` error, and validation falls back to the
 * default `RENDER_KIND` whitelist so the remaining items still validate.
 */
function resolveAllowedKinds(options, report) {
  const got = safeGet(options, 'allowedKinds');
  if (!got.ok) {
    report('allowedKinds', 'options.allowedKinds could not be read', 'unreadable');
    return new Set(DEFAULT_ALLOWED_KINDS);
  }
  if (got.value === undefined) return new Set(DEFAULT_ALLOWED_KINDS);
  const raw = got.value;
  const set = new Set();
  let bad = false;
  let unreadable = false;
  try {
    if (safeIsSet(raw)) {
      for (const entry of raw) {
        let accepted = false;
        try {
          accepted = isIntegerKindEntry(entry);
        } catch {
          accepted = false;
        }
        if (accepted) set.add(entry);
        else bad = true;
      }
    } else if (isSequence(raw)) {
      const len = sequenceLength(raw);
      if (len < 0) {
        bad = true;
      } else {
        for (let i = 0; i < len; i += 1) {
          const entry = safeGet(raw, i);
          if (entry.ok && isIntegerKindEntry(entry.value)) set.add(entry.value);
          else bad = true;
        }
      }
    } else {
      bad = true;
    }
  } catch {
    unreadable = true;
  }
  if (unreadable) {
    report(
      'allowedKinds',
      'options.allowedKinds could not be iterated (hostile iterator/proxy); falling back to the default RENDER_KIND whitelist',
      summarizeValue(raw),
    );
    return new Set(DEFAULT_ALLOWED_KINDS);
  }
  if (bad || set.size === 0) {
    report(
      'allowedKinds',
      'options.allowedKinds must be a non-empty array or Set of integer kind codes',
      summarizeValue(raw),
    );
    return new Set(DEFAULT_ALLOWED_KINDS);
  }
  return set;
}

function resolvePolygonCapacity(options, report) {
  const fromMax = safeGet(options, 'maxPolygonPoints');
  const fromCapacity = safeGet(options, 'clipCapacityPoints');
  if (!fromMax.ok) report('maxPolygonPoints', 'options.maxPolygonPoints could not be read', 'unreadable');
  if (!fromCapacity.ok) report('clipCapacityPoints', 'options.clipCapacityPoints could not be read', 'unreadable');
  let raw;
  let key = null;
  if (fromMax.ok && fromMax.value !== undefined) {
    raw = fromMax.value;
    key = 'maxPolygonPoints';
  } else if (fromCapacity.ok && fromCapacity.value !== undefined) {
    raw = fromCapacity.value;
    key = 'clipCapacityPoints';
  } else {
    return Infinity;
  }
  if (raw === null || raw === Infinity) return Infinity;
  if (Number.isInteger(raw) && raw >= 3) return raw;
  report(key, `options.${key} must be an integer >= 3, null, or Infinity`, summarizeValue(raw));
  return Infinity;
}

function resolveMaxErrors(options, report) {
  const got = safeGet(options, 'maxErrors');
  if (!got.ok) {
    report('maxErrors', 'options.maxErrors could not be read', 'unreadable');
    return Infinity;
  }
  const raw = got.value;
  if (raw === undefined || raw === Infinity) return Infinity;
  if (Number.isInteger(raw) && raw >= 1) return raw;
  report('maxErrors', 'options.maxErrors must be a positive integer or Infinity', summarizeValue(raw));
  return Infinity;
}

function resolveMinDeterminant(options, report) {
  const got = safeGet(options, 'minDeterminant');
  if (!got.ok) {
    report('minDeterminant', 'options.minDeterminant could not be read', 'unreadable');
    return { value: DEFAULT_MIN_DETERMINANT, explicit: false };
  }
  const raw = got.value;
  if (raw === undefined) return { value: DEFAULT_MIN_DETERMINANT, explicit: false };
  if (isFiniteNumber(raw) && raw >= 0) return { value: raw, explicit: true };
  report('minDeterminant', 'options.minDeterminant must be a finite number >= 0', summarizeValue(raw));
  return { value: DEFAULT_MIN_DETERMINANT, explicit: false };
}

/**
 * Reads `throwOnError` defensively: a hostile options object (revoked proxy,
 * throwing getter) must yield the default (throw) rather than leak. The
 * `false` result drives the non-throwing return path in validateSceneStrict.
 */
function resolveThrowOnError(options) {
  try {
    const value = options === null || options === undefined ? undefined : options.throwOnError;
    return value !== false;
  } catch {
    return true;
  }
}

export class RenderContractError extends Error {
  /**
   * @param {Array<{ index: number|null, nodeId: *, field: string, reason: string, valueSummary: string }>} errors
   * @param {number} itemCount number of items inspected (0 for target-level failures)
   */
  constructor(errors, itemCount) {
    const list = Array.isArray(errors) ? errors : [];
    const shown = list.slice(0, MAX_MESSAGE_ERRORS)
      .map((entry) => `[${entry.index === null ? 'target' : entry.index}] ${entry.field}: ${entry.reason} (got ${entry.valueSummary})`)
      .join('; ');
    const suffix = list.length > MAX_MESSAGE_ERRORS ? `; ... and ${list.length - MAX_MESSAGE_ERRORS} more` : '';
    super(`RenderContractError: ${list.length} contract violation(s) in ${itemCount} item(s): ${shown}${suffix}`);
    this.name = 'RenderContractError';
    this.code = 'RENDER_CONTRACT_INVALID';
    this.errors = list;
    this.itemCount = itemCount;
  }
}

// ---------------------------------------------------------------------------
// Per-field validators. Each pushes structured records via `fail` and never
// throws on hostile input (throwing getters become "could not be read").
// ---------------------------------------------------------------------------

function validateKind(item, index, nodeId, cfg, fail) {
  const got = safeGet(item, 'kind');
  if (!got.ok) {
    fail(index, nodeId, 'kind', 'kind could not be read', 'unreadable');
    return;
  }
  const kind = got.value;
  if (kind === undefined || kind === null) {
    if (cfg.requireKind) {
      fail(index, nodeId, 'kind', 'kind is required and must be a RENDER_KIND integer code', summarizeValue(kind));
    }
    return;
  }
  if (typeof kind !== 'number') {
    fail(index, nodeId, 'kind', 'kind must be a finite integer RENDER_KIND code', summarizeValue(kind));
    return;
  }
  if (!Number.isFinite(kind)) {
    fail(index, nodeId, 'kind', 'kind must be a finite integer RENDER_KIND code', String(kind));
    return;
  }
  if (!Number.isInteger(kind)) {
    fail(index, nodeId, 'kind', 'kind must be an integer RENDER_KIND code', String(kind));
    return;
  }
  if (cfg.allowedKinds.has(kind)) return;
  if (kind === LEGACY_KIND_BOX && cfg.allowLegacyKindZero) return;
  fail(
    index, nodeId, 'kind',
    `kind ${kind} is not an accepted RENDER_KIND code (allowed: ${[...cfg.allowedKinds].sort((a, b) => a - b).join(', ')})`,
    String(kind),
  );
}

function validateRole(item, index, nodeId, fail) {
  const got = safeGet(item, 'role');
  if (!got.ok) {
    fail(index, nodeId, 'role', 'role could not be read', 'unreadable');
    return;
  }
  if (got.value === undefined) return;
  if (typeof got.value !== 'string') {
    fail(index, nodeId, 'role', 'role must be a string when present', summarizeValue(got.value));
  }
}

function validateNodeId(item, index, nodeId, fail) {
  const got = safeGet(item, 'nodeId');
  if (!got.ok) {
    fail(index, nodeId, 'nodeId', 'nodeId could not be read', 'unreadable');
    return;
  }
  if (got.value === undefined) return;
  const value = got.value;
  if (typeof value !== 'number' && typeof value !== 'string') {
    fail(index, nodeId, 'nodeId', 'nodeId must be a number or string when present', summarizeValue(value));
    return;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    fail(index, nodeId, 'nodeId', 'nodeId must be a finite number or string', String(value));
  }
}

/**
 * Reads a rect-shaped value into `[x, y, w, h]` numbers (raw, unchecked), or
 * reports one shape error and returns null. Accepts sequences of length >= 4
 * and `{x,y,w,h}` / `{x,y,width,height}` / `{left,top,width,height}` objects.
 */
function readRectParts(value, index, nodeId, field, fail) {
  if (isSequence(value)) {
    const len = sequenceLength(value);
    if (len < 4) {
      fail(index, nodeId, field, `${field} sequence must have at least 4 components [x, y, w, h]`, summarizeValue(value));
      return null;
    }
    const parts = [];
    for (let i = 0; i < 4; i += 1) {
      const entry = safeGet(value, i);
      if (!entry.ok) {
        fail(index, nodeId, `${field}[${i}]`, `${field}[${i}] could not be read`, 'unreadable');
        parts.push(undefined);
      } else {
        parts.push(entry.value);
      }
    }
    return parts;
  }
  if (value !== null && typeof value === 'object') {
    const read = (keys, fallback) => {
      for (const key of keys) {
        const got = safeGet(value, key);
        if (!got.ok) return { ok: false, value: undefined };
        if (got.value !== undefined) return { ok: true, value: got.value };
      }
      return { ok: true, value: fallback };
    };
    const parts = [];
    const specs = [
      { keys: ['x', 'left'], fallback: 0 },
      { keys: ['y', 'top'], fallback: 0 },
      { keys: ['w', 'width'], fallback: undefined },
      { keys: ['h', 'height'], fallback: undefined },
    ];
    for (const spec of specs) {
      const got = read(spec.keys, spec.fallback);
      parts.push(got.ok ? got.value : undefined);
    }
    return parts;
  }
  fail(index, nodeId, field, `${field} must be a [x, y, w, h] sequence or {x, y, w, h} object`, summarizeValue(value));
  return null;
}

function checkRectParts(parts, index, nodeId, field, cfg, fail, isClipRect) {
  const labels = ['x', 'y', 'w', 'h'];
  for (let i = 0; i < 4; i += 1) {
    const value = parts[i];
    const sub = `${field}.${labels[i]}`;
    if (!isFiniteNumber(value)) {
      fail(index, nodeId, sub, `${sub} must be a finite number`, summarizeValue(value));
    }
  }
  if (!isFiniteNumber(parts[2]) || !isFiniteNumber(parts[3])) return;
  if (cfg.allowNegativeSizes) return;
  // The GPU unclipped sentinel [0, 0, -1, 0] (aClipRect convention) is valid
  // on clipRect only; item rects must never be negative-sized.
  if (isClipRect && parts[2] < 0 && parts[0] === 0 && parts[1] === 0 && parts[2] === -1 && parts[3] === 0) return;
  if (parts[2] < 0) fail(index, nodeId, `${field}.w`, `${field}.w must be >= 0`, String(parts[2]));
  if (parts[3] < 0) fail(index, nodeId, `${field}.h`, `${field}.h must be >= 0`, String(parts[3]));
}

function validateRectField(item, key, index, nodeId, cfg, fail) {
  const got = safeGet(item, key);
  if (!got.ok) {
    fail(index, nodeId, key, `${key} could not be read`, 'unreadable');
    return;
  }
  const value = got.value;
  if (value === undefined || value === null) return;
  const parts = readRectParts(value, index, nodeId, key, fail);
  if (parts !== null) checkRectParts(parts, index, nodeId, key, cfg, fail, key === 'clipRect');
}

/**
 * Reads an affine matrix into `[a, b, c, d, e, f]` (raw entries), or reports
 * one shape error and returns null. Accepts sequences (length 6 affine, or
 * length 16 column-major reduced via `[m0, m1, m4, m5, m12, m13]`) and
 * `{a, b, c, d, e, f}` objects.
 */
function readAffineParts(value, index, nodeId, field, fail) {
  if (isSequence(value)) {
    const len = sequenceLength(value);
    if (len < 6) {
      fail(index, nodeId, field, `${field} sequence must have at least 6 components [a, b, c, d, e, f]`, summarizeValue(value));
      return null;
    }
    const indices = len >= 16 ? [0, 1, 4, 5, 12, 13] : [0, 1, 2, 3, 4, 5];
    const parts = indices.map((i) => {
      const entry = safeGet(value, i);
      return entry.ok ? entry.value : undefined;
    });
    // Extra components beyond the affine six must still be finite.
    if (len > 6 && len < 16) {
      for (let i = 6; i < len; i += 1) {
        const entry = safeGet(value, i);
        if (!entry.ok || !isFiniteNumber(entry.value)) {
          fail(index, nodeId, `${field}[${i}]`, `${field}[${i}] must be a finite number`, entry.ok ? summarizeValue(entry.value) : 'unreadable');
        }
      }
    }
    return parts;
  }
  if (value !== null && typeof value === 'object') {
    return MATRIX_OBJECT_FIELDS.map((key) => {
      const entry = safeGet(value, key);
      return entry.ok ? entry.value : undefined;
    });
  }
  fail(index, nodeId, field, `${field} must be a 6-element affine sequence or {a, b, c, d, e, f} object`, summarizeValue(value));
  return null;
}

function isIdentityAffine(parts) {
  return parts[0] === 1 && parts[1] === 0 && parts[2] === 0 && parts[3] === 1 && parts[4] === 0 && parts[5] === 0;
}

function checkAffineParts(parts, index, nodeId, field, cfg, fail) {
  let allFinite = true;
  for (let i = 0; i < 6; i += 1) {
    if (!isFiniteNumber(parts[i])) {
      allFinite = false;
      fail(index, nodeId, `${field}[${i}]`, `${field}[${i}] must be a finite number`, summarizeValue(parts[i]));
    }
  }
  if (!allFinite || !cfg.requireInvertible) return;
  if (isIdentityAffine(parts)) return;
  const determinant = parts[0] * parts[3] - parts[1] * parts[2];
  if (!Number.isFinite(determinant) || Math.abs(determinant) <= cfg.minDeterminant) {
    fail(
      index, nodeId, field,
      `${field} is singular (determinant ${String(determinant)}); requireInvertible rejects degenerate affine transforms`,
      summarizeValue(parts),
    );
  }
}

function validateMatrixValue(value, index, nodeId, field, cfg, fail) {
  const parts = readAffineParts(value, index, nodeId, field, fail);
  if (parts !== null) checkAffineParts(parts, index, nodeId, field, cfg, fail);
}

function validateMatrixField(item, key, index, nodeId, cfg, fail) {
  const got = safeGet(item, key);
  if (!got.ok) {
    fail(index, nodeId, key, `${key} could not be read`, 'unreadable');
    return;
  }
  if (got.value === undefined || got.value === null) return;
  validateMatrixValue(got.value, index, nodeId, key, cfg, fail);
}

function validateTransformField(item, index, nodeId, cfg, fail) {
  const got = safeGet(item, 'transform');
  if (!got.ok) {
    fail(index, nodeId, 'transform', 'transform could not be read', 'unreadable');
    return;
  }
  const value = got.value;
  if (value === undefined || value === null) return;
  if (typeof value !== 'object' || isSequence(value)) {
    fail(index, nodeId, 'transform', 'transform must be a { matrix, origin? } object when present', summarizeValue(value));
    return;
  }
  const matrix = safeGet(value, 'matrix');
  if (!matrix.ok) {
    fail(index, nodeId, 'transform.matrix', 'transform.matrix could not be read', 'unreadable');
    return;
  }
  if (matrix.value === undefined || matrix.value === null) return;
  validateMatrixValue(matrix.value, index, nodeId, 'transform.matrix', cfg, fail);
}

function validateColorField(item, key, index, nodeId, fail) {
  const got = safeGet(item, key);
  if (!got.ok) {
    fail(index, nodeId, key, `${key} could not be read`, 'unreadable');
    return;
  }
  const value = got.value;
  if (value === undefined || value === null) return;
  const channels = ['r', 'g', 'b', 'a'];
  if (isSequence(value)) {
    const len = sequenceLength(value);
    if (len < 3) {
      fail(index, nodeId, key, `${key} sequence must have at least 3 components [r, g, b, a?]`, summarizeValue(value));
      return;
    }
    const count = Math.min(len, 4);
    for (let i = 0; i < count; i += 1) {
      const entry = safeGet(value, i);
      const sub = `${key}.${channels[i]}`;
      if (!entry.ok) {
        fail(index, nodeId, sub, `${sub} could not be read`, 'unreadable');
      } else if (!isFiniteNumber(entry.value)) {
        fail(index, nodeId, sub, `${sub} must be a finite number in [0, 1]`, summarizeValue(entry.value));
      } else if (i === 3) {
        if (entry.value < -ALPHA_TOLERANCE || entry.value > 1 + ALPHA_TOLERANCE) {
          fail(index, nodeId, sub, `${sub} (alpha) must be within [0, 1]`, String(entry.value));
        }
      } else if (entry.value < 0 || entry.value > 1) {
        fail(index, nodeId, sub, `${sub} must be within [0, 1]`, String(entry.value));
      }
    }
    return;
  }
  if (typeof value === 'object') {
    for (let i = 0; i < 4; i += 1) {
      const channel = channels[i];
      const entry = safeGet(value, channel);
      const sub = `${key}.${channel}`;
      if (!entry.ok) {
        fail(index, nodeId, sub, `${sub} could not be read`, 'unreadable');
        continue;
      }
      if (entry.value === undefined) {
        if (i < 3) fail(index, nodeId, sub, `${sub} is required and must be a finite number in [0, 1]`, 'undefined');
        continue;
      }
      if (!isFiniteNumber(entry.value)) {
        fail(index, nodeId, sub, `${sub} must be a finite number in [0, 1]`, summarizeValue(entry.value));
      } else if (i === 3) {
        if (entry.value < -ALPHA_TOLERANCE || entry.value > 1 + ALPHA_TOLERANCE) {
          fail(index, nodeId, sub, `${sub} (alpha) must be within [0, 1]`, String(entry.value));
        }
      } else if (entry.value < 0 || entry.value > 1) {
        fail(index, nodeId, sub, `${sub} must be within [0, 1]`, String(entry.value));
      }
    }
    return;
  }
  fail(index, nodeId, key, `${key} must be an [r, g, b, a?] sequence or {r, g, b, a?} object`, summarizeValue(value));
}

function validateOpacityField(item, index, nodeId, fail) {
  const got = safeGet(item, 'opacity');
  if (!got.ok) {
    fail(index, nodeId, 'opacity', 'opacity could not be read', 'unreadable');
    return;
  }
  const value = got.value;
  if (value === undefined) return;
  if (!isFiniteNumber(value)) {
    fail(index, nodeId, 'opacity', 'opacity must be a finite number in [0, 1]', summarizeValue(value));
    return;
  }
  if (value < -ALPHA_TOLERANCE || value > 1 + ALPHA_TOLERANCE) {
    fail(index, nodeId, 'opacity', 'opacity must be within [0, 1]', String(value));
  }
}

function validateUvField(item, key, index, nodeId, fail) {
  const got = safeGet(item, key);
  if (!got.ok) {
    fail(index, nodeId, key, `${key} could not be read`, 'unreadable');
    return;
  }
  const value = got.value;
  if (value === undefined || value === null) return;
  if (isSequence(value)) {
    const len = sequenceLength(value);
    if (len < 4) {
      fail(index, nodeId, key, `${key} sequence must have at least 4 components [u0, v0, u1, v1]`, summarizeValue(value));
      return;
    }
    for (let i = 0; i < 4; i += 1) {
      const entry = safeGet(value, i);
      const sub = `${key}[${i}]`;
      if (!entry.ok) fail(index, nodeId, sub, `${sub} could not be read`, 'unreadable');
      else if (!isFiniteNumber(entry.value)) fail(index, nodeId, sub, `${sub} must be a finite number`, summarizeValue(entry.value));
    }
    return;
  }
  if (typeof value === 'object') {
    for (const keyName of UV_OBJECT_FIELDS) {
      const entry = safeGet(value, keyName);
      const sub = `${key}.${keyName}`;
      if (!entry.ok) fail(index, nodeId, sub, `${sub} could not be read`, 'unreadable');
      else if (!isFiniteNumber(entry.value)) fail(index, nodeId, sub, `${sub} must be a finite number`, summarizeValue(entry.value));
    }
    return;
  }
  fail(index, nodeId, key, `${key} must be a [u0, v0, u1, v1] sequence or {u0, v0, u1, v1} object`, summarizeValue(value));
}

// ---------------------------------------------------------------------------
// Clip-path validation (resolved concrete geometry + symbolic records).
// ---------------------------------------------------------------------------

function readPointParts(value) {
  if (isSequence(value)) {
    const len = sequenceLength(value);
    if (len < 2) return null;
    const x = safeGet(value, 0);
    const y = safeGet(value, 1);
    if (!x.ok || !y.ok) return { unreadable: true };
    return [x.value, y.value];
  }
  if (value !== null && typeof value === 'object') {
    const x = safeGet(value, 'x');
    const y = safeGet(value, 'y');
    if (!x.ok || !y.ok) return { unreadable: true };
    return [x.value, y.value];
  }
  return null;
}

function checkPoint(value, index, nodeId, field, fail) {
  const parts = readPointParts(value);
  if (parts === null) {
    fail(index, nodeId, field, `${field} must be a finite {x, y} point or [x, y] pair`, summarizeValue(value));
    return;
  }
  if (parts.unreadable) {
    fail(index, nodeId, field, `${field} could not be read`, 'unreadable');
    return;
  }
  if (!isFiniteNumber(parts[0])) {
    fail(index, nodeId, `${field}.x`, `${field}.x must be a finite number`, summarizeValue(parts[0]));
  }
  if (!isFiniteNumber(parts[1])) {
    fail(index, nodeId, `${field}.y`, `${field}.y must be a finite number`, summarizeValue(parts[1]));
  }
}

function checkFiniteField(record, key, index, nodeId, field, fail) {
  const entry = safeGet(record, key);
  if (!entry.ok) {
    fail(index, nodeId, field, `${field} could not be read`, 'unreadable');
    return;
  }
  if (!isFiniteNumber(entry.value)) {
    fail(index, nodeId, field, `${field} must be a finite number`, summarizeValue(entry.value));
  }
}

function checkNonNegativeField(record, key, index, nodeId, field, fail) {
  const entry = safeGet(record, key);
  if (!entry.ok) {
    fail(index, nodeId, field, `${field} could not be read`, 'unreadable');
    return;
  }
  if (!isFiniteNumber(entry.value) || entry.value < 0) {
    fail(index, nodeId, field, `${field} must be a finite non-negative number`, summarizeValue(entry.value));
  }
}

function checkRadiusQuad(value, index, nodeId, field, fail) {
  if (value === undefined || value === null) return;
  if (!isSequence(value)) {
    fail(index, nodeId, field, `${field} must be a 4-number array`, summarizeValue(value));
    return;
  }
  const len = sequenceLength(value);
  if (len !== 4) {
    fail(index, nodeId, field, `${field} must contain exactly 4 numbers`, summarizeValue(value));
    return;
  }
  for (let i = 0; i < 4; i += 1) {
    const entry = safeGet(value, i);
    const sub = `${field}[${i}]`;
    if (!entry.ok) fail(index, nodeId, sub, `${sub} could not be read`, 'unreadable');
    else if (!isFiniteNumber(entry.value) || entry.value < 0) {
      fail(index, nodeId, sub, `${sub} must be a finite non-negative number`, summarizeValue(entry.value));
    }
  }
}

function validateResolvedPolygon(shape, index, nodeId, field, cfg, fail) {
  const fill = safeGet(shape, 'fillRule');
  if (!fill.ok) {
    fail(index, nodeId, `${field}.fillRule`, `${field}.fillRule could not be read`, 'unreadable');
  } else if (fill.value !== undefined && fill.value !== null
    && (typeof fill.value !== 'string' || !CLIP_FILL_RULES.includes(fill.value))) {
    fail(index, nodeId, `${field}.fillRule`, `${field}.fillRule must be one of ${CLIP_FILL_RULES.join('|')}`, summarizeValue(fill.value));
  }
  const points = safeGet(shape, 'points');
  if (!points.ok) {
    fail(index, nodeId, `${field}.points`, `${field}.points could not be read`, 'unreadable');
    return;
  }
  if (!isSequence(points.value)) {
    fail(index, nodeId, `${field}.points`, `${field}.points must be an array`, summarizeValue(points.value));
    return;
  }
  const len = sequenceLength(points.value);
  if (len < 0) {
    fail(index, nodeId, `${field}.points`, `${field}.points length could not be read`, 'unreadable');
    return;
  }
  if (len < 3) {
    fail(index, nodeId, `${field}.points`, `${field}.points must contain at least 3 points`, `array(len=${len})`);
  }
  if (len > cfg.polygonCapacity) {
    fail(
      index, nodeId, `${field}.points`,
      `${field}.points has ${len} entries, exceeding the declared capacity ${cfg.polygonCapacity} (overflow must fail fast instead of painting unclipped)`,
      `array(len=${len})`,
    );
    return;
  }
  for (let i = 0; i < len; i += 1) {
    const entry = safeGet(points.value, i);
    const sub = `${field}.points[${i}]`;
    if (!entry.ok) fail(index, nodeId, sub, `${sub} could not be read`, 'unreadable');
    else checkPoint(entry.value, index, nodeId, sub, fail);
  }
}

function validateResolvedInset(shape, index, nodeId, field, fail) {
  const rect = safeGet(shape, 'rect');
  if (!rect.ok) {
    fail(index, nodeId, `${field}.rect`, `${field}.rect could not be read`, 'unreadable');
  } else if (rect.value === null || typeof rect.value !== 'object' || isSequence(rect.value)) {
    fail(index, nodeId, `${field}.rect`, `${field}.rect must be a plain {x, y, w, h} object`, summarizeValue(rect.value));
  } else {
    // Resolved inset rects may be negative-sized (empty shape); only
    // finiteness is enforced, mirroring side-records.mjs.
    for (const key of RECT_OBJECT_FIELDS) {
      checkFiniteField(rect.value, key, index, nodeId, `${field}.rect.${key}`, fail);
    }
  }
  const round = safeGet(shape, 'round');
  if (!round.ok) {
    fail(index, nodeId, `${field}.round`, `${field}.round could not be read`, 'unreadable');
    return;
  }
  if (round.value === undefined || round.value === null) return;
  if (typeof round.value !== 'object' || isSequence(round.value)) {
    fail(index, nodeId, `${field}.round`, `${field}.round must be a plain {horizontal, vertical} object or null`, summarizeValue(round.value));
    return;
  }
  for (const key of ['horizontal', 'vertical']) {
    const entry = safeGet(round.value, key);
    const sub = `${field}.round.${key}`;
    if (!entry.ok) fail(index, nodeId, sub, `${sub} could not be read`, 'unreadable');
    else checkRadiusQuad(entry.value, index, nodeId, sub, fail);
  }
}

function validateResolvedClipPath(shape, index, nodeId, field, cfg, fail) {
  if (shape === null || typeof shape !== 'object' || isSequence(shape)) {
    fail(index, nodeId, field, `${field} must be a plain resolved-geometry object or null`, summarizeValue(shape));
    return;
  }
  const type = safeGet(shape, 'type');
  if (!type.ok) {
    fail(index, nodeId, `${field}.type`, `${field}.type could not be read`, 'unreadable');
    return;
  }
  if (type.value === 'polygon') {
    validateResolvedPolygon(shape, index, nodeId, field, cfg, fail);
    return;
  }
  if (type.value === 'inset') {
    validateResolvedInset(shape, index, nodeId, field, fail);
    return;
  }
  if (type.value === 'circle') {
    const center = safeGet(shape, 'center');
    if (!center.ok) fail(index, nodeId, `${field}.center`, `${field}.center could not be read`, 'unreadable');
    else checkPoint(center.value, index, nodeId, `${field}.center`, fail);
    checkNonNegativeField(shape, 'radius', index, nodeId, `${field}.radius`, fail);
    return;
  }
  if (type.value === 'ellipse') {
    const center = safeGet(shape, 'center');
    if (!center.ok) fail(index, nodeId, `${field}.center`, `${field}.center could not be read`, 'unreadable');
    else checkPoint(center.value, index, nodeId, `${field}.center`, fail);
    checkNonNegativeField(shape, 'radiusX', index, nodeId, `${field}.radiusX`, fail);
    checkNonNegativeField(shape, 'radiusY', index, nodeId, `${field}.radiusY`, fail);
    return;
  }
  fail(index, nodeId, `${field}.type`, `${field}.type must be one of polygon|inset|circle|ellipse`, summarizeValue(type.value));
}

/**
 * A symbolic length carrier is finite when it is a finite number, a keyword
 * string, or a `{ value, unit }` token whose value is finite. Anything else
 * (NaN payloads, missing values, unreadable getters) fails.
 */
function checkSymbolicLength(value, index, nodeId, field, fail, nonNegative) {
  if (typeof value === 'string') return;
  if (isFiniteNumber(value)) {
    if (nonNegative && value < 0) {
      fail(index, nodeId, field, `${field} must be a finite non-negative length`, String(value));
    }
    return;
  }
  if (value !== null && typeof value === 'object' && !isSequence(value)) {
    const payload = safeGet(value, 'value');
    if (!payload.ok) {
      fail(index, nodeId, `${field}.value`, `${field}.value could not be read`, 'unreadable');
      return;
    }
    if (typeof payload.value === 'string') return;
    if (!isFiniteNumber(payload.value)) {
      fail(index, nodeId, `${field}.value`, `${field}.value must be a finite number`, summarizeValue(payload.value));
      return;
    }
    if (nonNegative && payload.value < 0) {
      fail(index, nodeId, `${field}.value`, `${field}.value must be a finite non-negative length`, String(payload.value));
    }
    return;
  }
  fail(index, nodeId, field, `${field} must be a finite length (number, keyword, or {value, unit} token)`, summarizeValue(value));
}

function checkSymbolicField(record, key, index, nodeId, field, fail, nonNegative) {
  const entry = safeGet(record, key);
  if (!entry.ok) {
    fail(index, nodeId, field, `${field} could not be read`, 'unreadable');
    return;
  }
  checkSymbolicLength(entry.value, index, nodeId, field, fail, nonNegative);
}

function checkSymbolicPosition(value, index, nodeId, field, fail) {
  if (value === null || typeof value !== 'object' || isSequence(value)) {
    fail(index, nodeId, field, `${field} must be a {x, y} position object`, summarizeValue(value));
    return;
  }
  for (const axis of ['x', 'y']) {
    const entry = safeGet(value, axis);
    const sub = `${field}.${axis}`;
    if (!entry.ok) {
      fail(index, nodeId, sub, `${sub} could not be read`, 'unreadable');
    } else {
      checkSymbolicLength(entry.value, index, nodeId, sub, fail, false);
    }
  }
}

function checkSymbolicRadiusToken(value, index, nodeId, field, fail) {
  if (typeof value === 'string') {
    if (CLIP_POSITION_KEYWORDS.includes(value)) return;
    fail(index, nodeId, field, `${field} keyword must be one of ${CLIP_POSITION_KEYWORDS.join('|')}`, summarizeValue(value));
    return;
  }
  checkSymbolicLength(value, index, nodeId, field, fail, true);
}

function validateSymbolicPolygonPoints(shape, index, nodeId, field, cfg, fail) {
  const fill = safeGet(shape, 'fillRule');
  if (!fill.ok) {
    fail(index, nodeId, `${field}.fillRule`, `${field}.fillRule could not be read`, 'unreadable');
  } else if (fill.value !== undefined && fill.value !== null
    && (typeof fill.value !== 'string' || !CLIP_FILL_RULES.includes(fill.value))) {
    fail(index, nodeId, `${field}.fillRule`, `${field}.fillRule must be one of ${CLIP_FILL_RULES.join('|')}`, summarizeValue(fill.value));
  }
  const points = safeGet(shape, 'points');
  if (!points.ok) {
    fail(index, nodeId, `${field}.points`, `${field}.points could not be read`, 'unreadable');
    return;
  }
  if (!isSequence(points.value)) {
    fail(index, nodeId, `${field}.points`, `${field}.points must be an array`, summarizeValue(points.value));
    return;
  }
  const len = sequenceLength(points.value);
  if (len < 0) {
    fail(index, nodeId, `${field}.points`, `${field}.points length could not be read`, 'unreadable');
    return;
  }
  if (len < 3) {
    fail(index, nodeId, `${field}.points`, `${field}.points must contain at least 3 points`, `array(len=${len})`);
  }
  if (len > cfg.polygonCapacity) {
    fail(
      index, nodeId, `${field}.points`,
      `${field}.points has ${len} entries, exceeding the declared capacity ${cfg.polygonCapacity} (overflow must fail fast instead of painting unclipped)`,
      `array(len=${len})`,
    );
    return;
  }
  for (let i = 0; i < len; i += 1) {
    const entry = safeGet(points.value, i);
    const sub = `${field}.points[${i}]`;
    if (!entry.ok) {
      fail(index, nodeId, sub, `${sub} could not be read`, 'unreadable');
      continue;
    }
    const point = entry.value;
    if (isSequence(point)) {
      checkPoint(point, index, nodeId, sub, fail);
      continue;
    }
    if (point === null || typeof point !== 'object') {
      fail(index, nodeId, sub, `${sub} must be a finite {x, y} point`, summarizeValue(point));
      continue;
    }
    for (const axis of ['x', 'y']) {
      const axisEntry = safeGet(point, axis);
      const axisField = `${sub}.${axis}`;
      if (!axisEntry.ok) fail(index, nodeId, axisField, `${axisField} could not be read`, 'unreadable');
      else checkSymbolicLength(axisEntry.value, index, nodeId, axisField, fail, false);
    }
  }
}

function validateSymbolicClipPath(shape, index, nodeId, field, cfg, fail) {
  if (shape === null || typeof shape !== 'object' || isSequence(shape)) {
    fail(index, nodeId, field, `${field} must be a plain clip-path record or null`, summarizeValue(shape));
    return;
  }
  const type = safeGet(shape, 'type');
  if (!type.ok) {
    fail(index, nodeId, `${field}.type`, `${field}.type could not be read`, 'unreadable');
    return;
  }
  if (type.value === 'polygon') {
    validateSymbolicPolygonPoints(shape, index, nodeId, field, cfg, fail);
    return;
  }
  if (type.value === 'inset') {
    for (const side of ['top', 'right', 'bottom', 'left']) {
      checkSymbolicField(shape, side, index, nodeId, `${field}.${side}`, fail, false);
    }
    const round = safeGet(shape, 'round');
    if (!round.ok) {
      fail(index, nodeId, `${field}.round`, `${field}.round could not be read`, 'unreadable');
    } else if (round.value !== undefined && round.value !== null) {
      if (typeof round.value !== 'object' || isSequence(round.value)) {
        fail(index, nodeId, `${field}.round`, `${field}.round must be a plain {horizontal, vertical} object or null`, summarizeValue(round.value));
      } else {
        for (const key of ['horizontal', 'vertical']) {
          const entry = safeGet(round.value, key);
          const sub = `${field}.round.${key}`;
          if (!entry.ok) {
            fail(index, nodeId, sub, `${sub} could not be read`, 'unreadable');
            continue;
          }
          if (entry.value === undefined || entry.value === null) {
            if (key === 'horizontal') fail(index, nodeId, sub, `${sub} must be an array of 4 radii`, summarizeValue(entry.value));
            continue;
          }
          if (!isSequence(entry.value)) {
            fail(index, nodeId, sub, `${sub} must be an array of 4 radii`, summarizeValue(entry.value));
            continue;
          }
          const len = sequenceLength(entry.value);
          if (len !== 4) {
            fail(index, nodeId, sub, `${sub} must contain exactly 4 radii`, summarizeValue(entry.value));
            continue;
          }
          for (let i = 0; i < 4; i += 1) {
            const itemEntry = safeGet(entry.value, i);
            if (!itemEntry.ok) fail(index, nodeId, `${sub}[${i}]`, `${sub}[${i}] could not be read`, 'unreadable');
            else checkSymbolicLength(itemEntry.value, index, nodeId, `${sub}[${i}]`, fail, true);
          }
        }
      }
    }
    return;
  }
  if (type.value === 'circle') {
    const radius = safeGet(shape, 'radius');
    if (!radius.ok) fail(index, nodeId, `${field}.radius`, `${field}.radius could not be read`, 'unreadable');
    else checkSymbolicRadiusToken(radius.value, index, nodeId, `${field}.radius`, fail);
    const position = safeGet(shape, 'position');
    if (!position.ok) fail(index, nodeId, `${field}.position`, `${field}.position could not be read`, 'unreadable');
    else checkSymbolicPosition(position.value, index, nodeId, `${field}.position`, fail);
    return;
  }
  if (type.value === 'ellipse') {
    for (const key of ['radiusX', 'radiusY']) {
      const entry = safeGet(shape, key);
      const sub = `${field}.${key}`;
      if (!entry.ok) fail(index, nodeId, sub, `${sub} could not be read`, 'unreadable');
      else checkSymbolicRadiusToken(entry.value, index, nodeId, sub, fail);
    }
    const position = safeGet(shape, 'position');
    if (!position.ok) fail(index, nodeId, `${field}.position`, `${field}.position could not be read`, 'unreadable');
    else checkSymbolicPosition(position.value, index, nodeId, `${field}.position`, fail);
    return;
  }
  fail(index, nodeId, `${field}.type`, `${field}.type must be one of polygon|inset|circle|ellipse`, summarizeValue(type.value));
}

function validateClipField(item, key, index, nodeId, cfg, fail) {
  const got = safeGet(item, key);
  if (!got.ok) {
    fail(index, nodeId, key, `${key} could not be read`, 'unreadable');
    return;
  }
  if (got.value === undefined || got.value === null) return;
  if (key === 'resolvedClipPath') validateResolvedClipPath(got.value, index, nodeId, key, cfg, fail);
  else validateSymbolicClipPath(got.value, index, nodeId, key, cfg, fail);
}

// ---------------------------------------------------------------------------
// Public API.
// ---------------------------------------------------------------------------

function resolveConfig(options) {
  const errors = [];
  const targetErrors = (field, reason, valueSummary) => {
    errors.push({ index: null, nodeId: null, field, reason, valueSummary });
  };
  const read = readOptions(options);
  if (read.malformed) {
    targetErrors('options', 'options must be an object when provided', summarizeValue(options));
  }
  const opts = read.value;
  const boolReport = (field, reason, summary) => targetErrors(`options.${field}`, reason, summary);
  const kindsReport = (field, reason, summary) => targetErrors(`options.${field}`, reason, summary);
  const minDet = resolveMinDeterminant(opts, targetErrors);
  // Singularity is opt-in (CSS scale(0) is legal geometry): the determinant
  // check runs only when the caller explicitly asks for invertibility, or
  // passes an explicit numeric minDeterminant threshold.
  const requireInvertible = optionBool(opts, 'requireInvertible', false, boolReport) || minDet.explicit;
  const cfg = {
    allowedKinds: resolveAllowedKinds(opts, kindsReport),
    allowLegacyKindZero: optionBool(opts, 'allowLegacyKindZero', false, boolReport),
    requireKind: optionBool(opts, 'requireKind', true, boolReport),
    allowNegativeSizes: optionBool(opts, 'allowNegativeSizes', false, boolReport),
    requireInvertible,
    checkDuplicates: optionBool(opts, 'checkDuplicates', false, boolReport),
    throwOnError: optionBool(opts, 'throwOnError', true, boolReport),
    minDeterminant: minDet.value,
    polygonCapacity: resolvePolygonCapacity(opts, targetErrors),
    maxErrors: resolveMaxErrors(opts, targetErrors),
  };
  return { cfg, optionErrors: errors };
}

function extractItems(target, fail) {
  if (isSequence(target)) {
    const len = sequenceLength(target);
    if (len < 0) {
      fail(null, null, 'target', 'target length could not be read', 'unreadable');
      return null;
    }
    return { list: target, length: len };
  }
  if (target !== null && typeof target === 'object') {
    const got = safeGet(target, 'items');
    if (!got.ok) {
      fail(null, null, 'target.items', 'target.items could not be read', 'unreadable');
      return null;
    }
    if (got.value === undefined) {
      fail(null, null, 'target', 'target must be an array of items or a render plan object { items: [...] }', summarizeValue(target));
      return null;
    }
    if (!isSequence(got.value)) {
      fail(null, null, 'target.items', 'target.items must be an array', summarizeValue(got.value));
      return null;
    }
    const len = sequenceLength(got.value);
    if (len < 0) {
      fail(null, null, 'target.items', 'target.items length could not be read', 'unreadable');
      return null;
    }
    return { list: got.value, length: len };
  }
  fail(null, null, 'target', 'target must be an array of items or a render plan object { items: [...] }', summarizeValue(target));
  return null;
}

function validateItem(item, index, cfg, fail, seenNodeIds) {
  if (item === null || (typeof item !== 'object' && typeof item !== 'function')) {
    fail(index, null, 'item', 'item must be a non-null draw item object', summarizeValue(item));
    return;
  }
  const nodeId = nodeIdForReport(item);
  validateKind(item, index, nodeId, cfg, fail);
  validateRole(item, index, nodeId, fail);
  validateNodeId(item, index, nodeId, fail);
  validateRectField(item, 'rect', index, nodeId, cfg, fail);
  validateRectField(item, 'bounds', index, nodeId, cfg, fail);
  validateMatrixField(item, 'matrix', index, nodeId, cfg, fail);
  validateMatrixField(item, 'world', index, nodeId, cfg, fail);
  validateTransformField(item, index, nodeId, cfg, fail);
  validateColorField(item, 'color', index, nodeId, fail);
  validateColorField(item, 'borderColor', index, nodeId, fail);
  validateOpacityField(item, index, nodeId, fail);
  validateUvField(item, 'uvRect', index, nodeId, fail);
  validateUvField(item, 'glyphUvs', index, nodeId, fail);
  validateUvField(item, 'uvs', index, nodeId, fail);
  validateRectField(item, 'clipRect', index, nodeId, cfg, fail);
  validateClipField(item, 'resolvedClipPath', index, nodeId, cfg, fail);
  validateClipField(item, 'clipPath', index, nodeId, cfg, fail);
  if (cfg.checkDuplicates && (typeof nodeId === 'number' || typeof nodeId === 'string')) {
    const key = `${typeof nodeId}:${String(nodeId)}`;
    if (seenNodeIds.has(key)) {
      fail(index, nodeId, 'nodeId', `duplicate nodeId ${summarizeValue(nodeId)} in scene`, summarizeValue(nodeId));
    } else {
      seenNodeIds.add(key);
    }
  }
}

/**
 * Collects every contract violation in `target` without throwing.
 *
 * @param {*} target items array or `{ items: [...] }` render plan
 * @param {object} [options] see module header
 * @returns {{ ok: boolean, errors: Array<object>, itemCount: number }}
 */
export function collectSceneContractErrors(target, options = {}) {
  try {
    return collectSceneContractErrorsInner(target, options);
  } catch {
    return {
      ok: false,
      errors: [{ index: null, nodeId: null, field: 'target', reason: 'target could not be validated (hostile input)', valueSummary: 'unreadable' }],
      itemCount: 0,
    };
  }
}

function collectSceneContractErrorsInner(target, options = {}) {
  const { cfg, optionErrors } = resolveConfig(options);
  const errors = [];
  let capped = false;
  const push = (entry) => {
    if (capped) return;
    errors.push(entry);
    if (errors.length >= cfg.maxErrors) capped = true;
  };
  for (const entry of optionErrors) push(entry);

  let itemCount = 0;
  const targetFail = (index, nodeId, field, reason, valueSummary) => {
    push({ index, nodeId, field, reason, valueSummary });
  };
  const extracted = extractItems(target, targetFail);
  if (extracted !== null) {
    itemCount = extracted.length;
    const seenNodeIds = new Set();
    for (let i = 0; i < extracted.length && !capped; i += 1) {
      const entry = safeGet(extracted.list, i);
      if (!entry.ok) {
        push({ index: i, nodeId: null, field: 'item', reason: `items[${i}] could not be read`, valueSummary: 'unreadable' });
        continue;
      }
      const itemFail = (index, nodeId, field, reason, valueSummary) => {
        if (capped) return;
        push({ index, nodeId, field, reason, valueSummary });
      };
      validateItem(entry.value, i, cfg, itemFail, seenNodeIds);
    }
  }
  return { ok: errors.length === 0, errors, itemCount };
}

/**
 * Validates a render scene fail-fast: returns `{ ok: true, itemCount,
 * checkedKinds }` for a clean scene, otherwise throws
 * `RenderContractError` carrying every violation found.
 *
 * @param {*} target items array or `{ items: [...] }` render plan
 * @param {object} [options] see module header; `throwOnError: false`
 *   returns `{ ok: false, itemCount, checkedKinds, errors }` instead
 * @returns {{ ok: boolean, itemCount: number, checkedKinds: number[],
 *   errors?: Array<object> }}
 */
export function validateSceneStrict(target, options = {}) {
  let collected;
  try {
    collected = collectSceneContractErrors(target, options);
  } catch {
    collected = {
      ok: false,
      errors: [{ index: null, nodeId: null, field: 'target', reason: 'target could not be validated (hostile input)', valueSummary: 'unreadable' }],
      itemCount: 0,
    };
  }
  const checkedKinds = [];
  if (collected.ok) {
    try {
      const extracted = extractItems(target, () => {});
      if (extracted !== null) {
        const seen = new Set();
        for (let i = 0; i < extracted.length; i += 1) {
          const entry = safeGet(extracted.list, i);
          if (!entry.ok) continue;
          const kind = safeGet(entry.value, 'kind');
          if (kind.ok && Number.isInteger(kind.value)) seen.add(kind.value);
        }
        for (const kind of seen) checkedKinds.push(kind);
        checkedKinds.sort((a, b) => a - b);
      }
    } catch {
      // checkedKinds is informational only; never let it leak a native error.
    }
  }
  if (collected.ok) return { ok: true, itemCount: collected.itemCount, checkedKinds };
  if (resolveThrowOnError(options) === false) {
    return { ok: false, itemCount: collected.itemCount, checkedKinds, errors: collected.errors };
  }
  throw new RenderContractError(collected.errors, collected.itemCount);
}
