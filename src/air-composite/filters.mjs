const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;

export const FILTER_LUMA_WEIGHTS = Object.freeze([LUMA_R, LUMA_G, LUMA_B]);
export const FILTER_MAX_OPS = 8;

export const IDENTITY_COLOR_MATRIX = Object.freeze([
  1, 0, 0,
  0, 1, 0,
  0, 0, 1,
]);
export const IDENTITY_COLOR_OFFSET = Object.freeze([0, 0, 0]);

const COLOR_FUNCTIONS = new Set([
  'brightness',
  'contrast',
  'grayscale',
  'sepia',
  'saturate',
  'hue-rotate',
  'invert',
  'opacity',
]);

// Only color matrix functions consume a shader step (`FILTER_MAX_OPS` / `rowKind 0x07` slots);
// opacity() is folded into filterAlpha ahead of the step list (baseline parseCssFilterChain).
const COLOR_MATRIX_FUNCTIONS = new Set([
  'brightness',
  'contrast',
  'grayscale',
  'sepia',
  'saturate',
  'hue-rotate',
  'invert',
]);

const PASS_FUNCTIONS = new Set(['blur', 'drop-shadow']);

export function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

// M826-r2: strict numeric coercion for public numeric inputs. Number() alone
// accepts ''/[]/[x]/true (all finite after coercion), which silently folded
// garbage opacity/alpha/matrix entries to 0/1 instead of failing closed.
// Genuine numbers and trimmed strictly-numeric strings are accepted (the
// pinned numeric-string offset behaviour below stays); everything else is
// present-garbage and fails the caller's finiteness check as NaN.
function strictFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return NaN;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

function identityMatrix() {
  return [1, 0, 0, 0, 1, 0, 0, 0, 1];
}

function finiteStepArray(value, length, label) {
  if (!Array.isArray(value) && !ArrayBuffer.isView(value)) {
    throw new TypeError(`${label} must be an array`);
  }
  if (value.length !== length) {
    throw new TypeError(`${label} must have ${length} entries`);
  }
  return Array.from(value, (entry, index) => {
    const n = strictFiniteNumber(entry);
    if (!Number.isFinite(n)) throw new RangeError(`${label}[${index}] must be finite`);
    return n;
  });
}

export function multiplyColorMatrices(a, b) {
  const left = finiteStepArray(a, 9, 'multiplyColorMatrices: a');
  const right = finiteStepArray(b, 9, 'multiplyColorMatrices: b');
  const out = new Array(9);
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 3; c += 1) {
      out[r * 3 + c] =
        left[r * 3] * right[c] +
        left[r * 3 + 1] * right[3 + c] +
        left[r * 3 + 2] * right[6 + c];
    }
  }
  return out;
}

/**
 * Explicit offline single-matrix composition of an ordered step list. This is NOT equivalent to
 * the stepwise clamp pipeline required by W3C Filter Effects / docs/03 9.2 when intermediate values
 * can leave [0,1]; use the `steps` list returned by buildFilterState / buildFilterMatrix for rendering.
 */

export function composeFilterMatrices(steps) {
  const matrix = identityMatrix();
  const offset = [0, 0, 0];
  let alpha = 1;
  if (!steps || typeof steps[Symbol.iterator] !== 'function') {
    throw new TypeError('composeFilterMatrices: steps must be iterable');
  }
  for (const step of steps) {
    if (!step || !Array.isArray(step.matrix) || step.matrix.length !== 9) {
      throw new TypeError('composeFilterMatrices: each step needs a 9-element matrix');
    }
    const stepMatrix = finiteStepArray(step.matrix, 9, 'composeFilterMatrices: step.matrix');
    const rawOffset = step.offset !== undefined && step.offset !== null
      ? step.offset
      : (step.offsets !== undefined && step.offsets !== null ? step.offsets : [0, 0, 0]);
    const off = finiteStepArray(rawOffset, 3, 'composeFilterMatrices: step.offset');
    const nextMatrix = multiplyColorMatrices(stepMatrix, matrix);
    const nextOffset = [0, 1, 2].map(
      (r) => stepMatrix[r * 3] * offset[0] + stepMatrix[r * 3 + 1] * offset[1] + stepMatrix[r * 3 + 2] * offset[2] + off[r],
    );
    for (let i = 0; i < 9; i += 1) matrix[i] = nextMatrix[i];
    for (let i = 0; i < 3; i += 1) offset[i] = nextOffset[i];
    if (step.alpha !== undefined && step.alpha !== null) {
      const stepAlpha = strictFiniteNumber(step.alpha);
      if (!Number.isFinite(stepAlpha)) throw new RangeError('composeFilterMatrices: step.alpha must be finite');
      alpha *= stepAlpha;
    }
  }
  if (!Number.isFinite(alpha)) throw new RangeError('composeFilterMatrices: alpha must be finite');
  return { matrix, offset, alpha };
}

export function filterMatrixFor(name, value) {
  const fn = String(name).trim().toLowerCase();
  switch (fn) {
    case 'brightness': {
      const v = finiteNumber(value, 'brightness');
      if (v < 0) throw new RangeError(`brightness must be >= 0, got ${v}`);
      return { matrix: [v, 0, 0, 0, v, 0, 0, 0, v], offset: [0, 0, 0], alpha: 1 };
    }
    case 'grayscale': {
      const p = clamp01(unitAmount(value, 'grayscale'));
      const inv = 1 - p;
      return {
        matrix: [
          inv + LUMA_R * p, LUMA_G * p, LUMA_B * p,
          LUMA_R * p, inv + LUMA_G * p, LUMA_B * p,
          LUMA_R * p, LUMA_G * p, inv + LUMA_B * p,
        ],
        offset: [0, 0, 0],
        alpha: 1,
      };
    }
    case 'contrast': {
      const v = finiteNumber(value, 'contrast');
      if (v < 0) throw new RangeError(`contrast must be >= 0, got ${v}`);
      const o = 0.5 - 0.5 * v;
      return { matrix: [v, 0, 0, 0, v, 0, 0, 0, v], offset: [o, o, o], alpha: 1 };
    }
    case 'saturate': {
      const v = finiteNumber(value, 'saturate');
      if (v < 0) throw new RangeError(`saturate must be >= 0, got ${v}`);
      const inv = 1 - v;
      return {
        matrix: [
          inv * LUMA_R + v, inv * LUMA_G, inv * LUMA_B,
          inv * LUMA_R, inv * LUMA_G + v, inv * LUMA_B,
          inv * LUMA_R, inv * LUMA_G, inv * LUMA_B + v,
        ],
        offset: [0, 0, 0],
        alpha: 1,
      };
    }
    case 'sepia': {
      const p = clamp01(unitAmount(value, 'sepia'));
      const inv = 1 - p;
      return {
        matrix: [
          inv + p * 0.393, p * 0.769, p * 0.189,
          p * 0.349, inv + p * 0.686, p * 0.168,
          p * 0.272, p * 0.534, inv + p * 0.131,
        ],
        offset: [0, 0, 0],
        alpha: 1,
      };
    }
    case 'invert': {
      const p = clamp01(unitAmount(value, 'invert'));
      const a = 1 - 2 * p;
      const o = p;
      return { matrix: [a, 0, 0, 0, a, 0, 0, 0, a], offset: [o, o, o], alpha: 1 };
    }
    case 'hue-rotate': {
      // The angle is intentionally not normalized (W3C Filter Effects 6.1: implementations must
      // not normalize hue-rotate angles so animations beyond 360deg stay observable).
      const deg = parseAngleDegrees(value, 'hue-rotate');
      const rad = (deg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      return {
        matrix: [
          LUMA_R + cos * (1 - LUMA_R) - sin * LUMA_R,
          LUMA_G - cos * LUMA_G - sin * LUMA_G,
          LUMA_B - cos * LUMA_B + sin * (1 - LUMA_B),
          LUMA_R - cos * LUMA_R + sin * 0.143,
          LUMA_G + cos * (1 - LUMA_G) + sin * 0.140,
          LUMA_B - cos * LUMA_B - sin * 0.283,
          LUMA_R - cos * LUMA_R - sin * (1 - LUMA_R),
          LUMA_G - cos * LUMA_G + sin * LUMA_G,
          LUMA_B + cos * (1 - LUMA_B) + sin * LUMA_B,
        ],
        offset: [0, 0, 0],
        alpha: 1,
      };
    }
    case 'opacity': {
      const p = clamp01(unitAmount(value, 'opacity'));
      return { matrix: identityMatrix(), offset: [0, 0, 0], alpha: p };
    }
    default:
      throw new RangeError(`filterMatrixFor: unsupported color filter '${String(name)}'`);
  }
}

/**
 * Builds the stepwise filter state. `steps` is the ordered list of per-step color matrices and
 * offsets (opacity folded into `alpha`); shaders must loop over `steps` in order and clamp to
 * [0,1] after every step (docs/03 9.2), then multiply alpha by `filterAlpha`.
 * `matrix`/`offset` (aliases colorMatrix/colorOffset) are the explicit offline composition kept
 * for diagnostics and must not be used as a stepwise-equivalent render path.
 */
export function buildFilterState(filter, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const parsed = typeof filter === 'string' ? parseCssFilter(filter, opts) : normalizeParsedFilter(filter);
  const rawFunctions = Array.isArray(parsed.functions) ? parsed.functions : [];
  const matrixFunctions = rawFunctions.filter((fn) => COLOR_MATRIX_FUNCTIONS.has(fn.name));
  const truncated = matrixFunctions.length > FILTER_MAX_OPS;
  const limited = truncated ? matrixFunctions.slice(0, FILTER_MAX_OPS) : matrixFunctions;
  const steps = [];
  // opacity() never consumes a matrix step and is folded even past the 8-matrix-step truncation
  // (baseline folds every opacity() before checking steps.length >= FILTER_MAX_OPS).
  // M826: a present-but-undefined/null/non-finite/garbage opacity option
  // previously folded to alpha 0 (Number(x) || 0), silently blanking the
  // filter. Missing opacity defaults to 1; present non-finite fails closed
  // like descriptor/step alpha validation elsewhere in this module.
  let filterAlpha = 1;
  if (opts.opacity !== undefined && opts.opacity !== null) {
    // M826-r2: ''/[]/[x]/true coerce to finite numbers via Number(), so gate
    // on strictFiniteNumber first — those previously folded to alpha 0/1
    // silently (the exact blank-defect G3 closed for NaN/garbage strings).
    const opacityValue = strictFiniteNumber(opts.opacity);
    if (!Number.isFinite(opacityValue)) {
      throw new RangeError(`buildFilterState: opacity option must be finite, got ${String(opts.opacity)}`);
    }
    filterAlpha = clamp01(opacityValue);
  }
  for (const fn of rawFunctions) {
    if (fn.name !== 'opacity') continue;
    filterAlpha *= filterMatrixFor('opacity', fn.value).alpha;
  }
  for (const fn of limited) {
    const computed = filterMatrixFor(fn.name, fn.value);
    steps.push({
      name: fn.name,
      value: fn.value,
      matrix: computed.matrix,
      offset: computed.offset,
      alpha: 1,
    });
  }
  const composed = steps.length > 0
    ? composeFilterMatrices(steps)
    : { matrix: identityMatrix(), offset: [0, 0, 0], alpha: 1 };

  const chainLabel = `chain>${FILTER_MAX_OPS}`;
  const unsupported = Array.isArray(parsed.unsupported) ? parsed.unsupported.slice() : [];
  let supported = parsed.supported !== false;
  const warnings = Array.isArray(parsed.warnings) ? parsed.warnings.slice() : [];
  if (truncated && !unsupported.includes(chainLabel)) {
    if (!warnings.includes(chainLabel)) warnings.push(chainLabel);
    if (opts.enforceMaxOps !== false) {
      unsupported.push(chainLabel);
      supported = false;
    }
  }

  return {
    ...parsed,
    steps,
    clampEachStep: true,
    stepCount: steps.length,
    truncated,
    opacity: parsed.opacity,
    alpha: filterAlpha,
    filterAlpha,
    hasColorOps: steps.length > 0,
    needsOffscreenPass: parsed.blurPx > 0 || rawFunctions.some((fn) => fn.name === 'blur' || fn.name === 'drop-shadow'),
    supported,
    unsupported,
    warnings,
    colorMatrix: composed.matrix,
    colorOffset: composed.offset,
    matrix: composed.matrix,
    offset: composed.offset,
  };
}

function descriptorFromState(state) {
  return {
    kind: 'filter-steps',
    steps: state.steps.map((step) => ({
      name: step.name,
      value: step.value,
      matrix: step.matrix.slice(),
      offset: step.offset.slice(),
      alpha: 1,
    })),
    clampEachStep: true,
    stepCount: state.steps.length,
    alpha: state.alpha,
    filterAlpha: state.alpha,
    opacity: state.opacity,
    blurPx: state.blurPx,
    supported: state.supported,
    unsupported: state.unsupported.slice(),
    warnings: state.warnings.slice(),
    functions: state.functions,
    truncated: state.truncated,
    hasColorOps: state.steps.length > 0,
    needsOffscreenPass: state.needsOffscreenPass,
    composed: {
      matrix: state.matrix.slice(),
      offset: state.offset.slice(),
      alpha: state.alpha,
    },
  };
}

function normalizeFilterOffset(source) {
  if (!source) return [0, 0, 0];
  const raw = source.offset !== undefined ? source.offset : source.offsets;
  if (raw === undefined || raw === null) return [0, 0, 0];
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length < 3) throw new RangeError('buildFilterMatrix: offset must have 3 elements');
    return raw.slice(0, 3).map((entry, index) => {
      const n = strictFiniteNumber(entry);
      if (!Number.isFinite(n)) throw new RangeError(`buildFilterMatrix: offset[${index}] must be finite`);
      return n;
    });
  }
  throw new TypeError('buildFilterMatrix: offset must be a 3-element array');
}

function descriptorFromMatrix(matrixSource, metaSource, name, value) {
  if (!Array.isArray(matrixSource) || matrixSource.length !== 9) {
    throw new TypeError('buildFilterMatrix: matrix must be a 9-element array');
  }
  const matrix = matrixSource.map((entry, index) => {
    const n = strictFiniteNumber(entry);
    if (!Number.isFinite(n)) throw new RangeError(`buildFilterMatrix: matrix[${index}] must be finite`);
    return n;
  });
  const offset = normalizeFilterOffset(metaSource);
  // M826-r2 (#3): null descriptor alpha is missing like an absent one (the
  // step-level rule below), not Number(null) === 0.
  const alpha = metaSource && metaSource.alpha !== undefined && metaSource.alpha !== null
    ? strictFiniteNumber(metaSource.alpha)
    : 1;
  if (!Number.isFinite(alpha)) throw new RangeError('buildFilterMatrix: alpha must be finite');
  const stepName = typeof name === 'string' && name.length > 0 ? name : 'matrix';
  const steps = [{ name: stepName, value, matrix: matrix.slice(), offset: offset.slice(), alpha: 1 }];
  return {
    kind: 'filter-steps',
    steps,
    clampEachStep: true,
    stepCount: 1,
    alpha,
    filterAlpha: alpha,
    opacity: alpha,
    blurPx: 0,
    supported: true,
    unsupported: [],
    warnings: [],
    functions: [{ name: stepName, value, raw: stepName }],
    truncated: false,
    hasColorOps: true,
    needsOffscreenPass: false,
    composed: {
      matrix: matrix.slice(),
      offset: offset.slice(),
      alpha,
    },
  };
}

/**
 * Main filter builder: returns a stepwise descriptor ({ kind: 'filter-steps', steps, alpha, ... })
 * so callers apply each step with a clamp in between (W3C stepwise clamp, docs/03 9.2).
 * Use composeFilterMatrices(steps) when an explicit single-matrix composition is wanted.
 *
 * Accepted inputs:
 * - stepwise descriptor ({ steps, alpha, ... }) — cloned;
 * - matrix descriptor ({ matrix, offset, alpha }) such as filterMatrixFor() output, or a
 *   9-element matrix array with optional own offset/offsets/alpha metadata — one matrix step;
 * - CSS filter chain string ('brightness(2) contrast(0.5)'), 'none' / '' / undefined -> empty steps;
 * - single function + value ('contrast', 0.5) or { filter, opacity } options object.
 */
export function buildFilterMatrix(input, value) {
  if (input && typeof input === 'object' && value === undefined) {
    if (Array.isArray(input.steps)) {
      const steps = input.steps.map((step, index) => {
        if (!step || !Array.isArray(step.matrix) || step.matrix.length !== 9) {
          throw new TypeError('buildFilterMatrix: each step needs a 9-element matrix');
        }
        const matrix = step.matrix.map((entry, entryIndex) => {
          const n = strictFiniteNumber(entry);
          if (!Number.isFinite(n)) {
            throw new RangeError(`buildFilterMatrix: steps[${index}].matrix[${entryIndex}] must be finite`);
          }
          return n;
        });
        let stepAlpha = 1;
        if (step.alpha !== undefined && step.alpha !== null) {
          stepAlpha = strictFiniteNumber(step.alpha);
          if (!Number.isFinite(stepAlpha)) {
            throw new RangeError(`buildFilterMatrix: steps[${index}].alpha must be finite`);
          }
        }
        return {
          name: step.name || 'step',
          value: step.value,
          matrix,
          offset: normalizeFilterOffset(step),
          alpha: stepAlpha,
        };
      });
      // M826-r2 (#3): null descriptor alpha is missing like an absent one
      // (the step-level rule above), not Number(null) === 0.
      const alpha = input.alpha !== undefined && input.alpha !== null ? strictFiniteNumber(input.alpha) : 1;
      if (!Number.isFinite(alpha)) throw new RangeError('buildFilterMatrix: alpha must be finite');
      const composed = composeFilterMatrices(steps);
      return {
        kind: 'filter-steps',
        steps,
        clampEachStep: true,
        stepCount: steps.length,
        alpha,
        filterAlpha: alpha,
        opacity: alpha,
        blurPx: input.blurPx || 0,
        supported: input.supported !== false,
        unsupported: Array.isArray(input.unsupported) ? input.unsupported.slice() : [],
        warnings: Array.isArray(input.warnings) ? input.warnings.slice() : [],
        functions: Array.isArray(input.functions) ? input.functions : [],
        truncated: Boolean(input.truncated),
        hasColorOps: steps.length > 0,
        needsOffscreenPass: Boolean(input.needsOffscreenPass),
        composed: {
          matrix: composed.matrix,
          offset: composed.offset,
          alpha,
        },
      };
    }
    if (Array.isArray(input)) {
      return descriptorFromMatrix(input, input, input.name, input.value);
    }
    if (input.matrix !== undefined) {
      if (!Array.isArray(input.matrix) && !ArrayBuffer.isView(input.matrix)) {
        throw new TypeError('buildFilterMatrix: matrix must be a 9-element array');
      }
      return descriptorFromMatrix(Array.from(input.matrix), input, input.name, input.value);
    }
    const spec = input.filter !== undefined ? input.filter : input.value;
    return descriptorFromState(buildFilterState(spec, input));
  }
  if (value === undefined && (input === undefined || input === null)) {
    return descriptorFromState(buildFilterState('none'));
  }
  if (value === undefined && typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed === '' || trimmed.toLowerCase() === 'none') {
      return descriptorFromState(buildFilterState('none'));
    }
    if (/\(/.test(input)) {
      return descriptorFromState(buildFilterState(input));
    }
  }
  const result = filterMatrixFor(input, value);
  const name = String(input).trim().toLowerCase();
  const isOpacity = name === 'opacity';
  const steps = isOpacity
    ? []
    : [{ name, value, matrix: result.matrix.slice(), offset: result.offset.slice(), alpha: 1 }];
  const alpha = isOpacity ? result.alpha : 1;
  return {
    kind: 'filter-steps',
    steps,
    clampEachStep: true,
    stepCount: steps.length,
    alpha,
    filterAlpha: alpha,
    opacity: alpha,
    blurPx: 0,
    supported: true,
    unsupported: [],
    warnings: [],
    functions: [{ name, value, raw: `${name}(${String(value)})` }],
    truncated: false,
    hasColorOps: !isOpacity,
    needsOffscreenPass: false,
    composed: {
      matrix: result.matrix.slice(),
      offset: result.offset.slice(),
      alpha,
    },
  };
}

function readMetaOffset(source, explicitOffset) {
  if (explicitOffset) return explicitOffset;
  if (!source) return [0, 0, 0];
  if (source.offset) return source.offset;
  if (source.offsets) return source.offsets;
  return [0, 0, 0];
}

function readMetaAlpha(source, explicitAlpha) {
  // M826-r2: explicit undefined/null both mean "no explicit alpha" (null was
  // the one remaining path that folded to 0 via Number(null) downstream);
  // descriptor alpha:null was already missing, and stays missing here.
  if (explicitAlpha !== undefined && explicitAlpha !== null) return explicitAlpha;
  if (source && source.alpha !== undefined && source.alpha !== null) return source.alpha;
  return 1;
}

function applyMatrixStep(matrix, offset, rgb) {
  const r = Number(rgb[0]);
  const g = Number(rgb[1]);
  const b = Number(rgb[2]);
  return [
    clamp01(matrix[0] * r + matrix[1] * g + matrix[2] * b + offset[0]),
    clamp01(matrix[3] * r + matrix[4] * g + matrix[5] * b + offset[1]),
    clamp01(matrix[6] * r + matrix[7] * g + matrix[8] * b + offset[2]),
  ];
}

/**
 * Applies a filter to a NON-premultiplied input rgb [r, g, b] or [r, g, b, a].
 *
 * Accepted targets:
 * - stepwise descriptor from buildFilterMatrix / buildFilterState ({ steps, alpha });
 * - single step object { matrix: [9], offset: [3], alpha };
 * - 9-element matrix array (own offset/offsets/alpha metadata on the array is honored).
 *
 * Each step is evaluated in order with clamp01 after every step (stepwise clamp). The filter
 * alpha (explicit argument, else descriptor alpha, default 1) multiplies the input alpha and is
 * applied once after all color steps. Returned RGB channels are PREMULTIPLIED by the returned
 * alpha (shader-ready premultiplied form): [r*a, g*a, b*a], with the alpha appended when the input
 * carried an alpha channel or a !== 1.
 */
export function applyFilterMatrix(matrixOrState, rgb, offset, alpha) {
  if (!rgb || typeof rgb.length !== 'number' || rgb.length < 3) {
    throw new TypeError('applyFilterMatrix: rgb must be [r, g, b] or [r, g, b, a]');
  }
  // Fail closed on non-finite input channels instead of propagating NaN into shader-ready output
  // (clamp01 leaves NaN untouched). Finite out-of-range channels still clamp as before.
  // M826-r2: strictFiniteNumber so ''/true/[] channels fail closed instead of
  // coercing to 0/1 through Number().
  for (let i = 0; i < Math.min(4, rgb.length); i += 1) {
    if (!Number.isFinite(strictFiniteNumber(rgb[i]))) {
      throw new RangeError(`applyFilterMatrix: rgb[${i}] must be finite, got ${String(rgb[i])}`);
    }
  }
  if (offset !== undefined && offset !== null) {
    if (!Array.isArray(offset) && !ArrayBuffer.isView(offset)) {
      throw new TypeError('applyFilterMatrix: offset must be a 3-element array');
    }
    if (offset.length < 3) throw new TypeError('applyFilterMatrix: offset must be a 3-element array');
    for (let i = 0; i < 3; i += 1) {
      if (!Number.isFinite(strictFiniteNumber(offset[i]))) {
        throw new RangeError(`applyFilterMatrix: offset[${i}] must be finite, got ${String(offset[i])}`);
      }
    }
  }
  if (!matrixOrState || typeof matrixOrState !== 'object') {
    throw new TypeError('applyFilterMatrix: matrixOrState must be a filter descriptor, step object or 9-element array');
  }
  let color;
  let filterAlpha;
  if (Array.isArray(matrixOrState.steps)) {
    let current = [strictFiniteNumber(rgb[0]), strictFiniteNumber(rgb[1]), strictFiniteNumber(rgb[2])];
    for (const step of matrixOrState.steps) {
      if (!step || !Array.isArray(step.matrix) || step.matrix.length !== 9) {
        throw new TypeError('applyFilterMatrix: each step needs a 9-element matrix');
      }
      const matrix = finiteStepArray(step.matrix, 9, 'applyFilterMatrix: step.matrix');
      const rawStepOffset = step.offset !== undefined && step.offset !== null
        ? step.offset
        : (step.offsets !== undefined && step.offsets !== null ? step.offsets : [0, 0, 0]);
      const stepOffset = finiteStepArray(rawStepOffset, 3, 'applyFilterMatrix: step.offset');
      if (step.alpha !== undefined && step.alpha !== null && !Number.isFinite(strictFiniteNumber(step.alpha))) {
        throw new RangeError('applyFilterMatrix: step.alpha must be finite');
      }
      current = applyMatrixStep(matrix, stepOffset, current);
    }
    color = current;
    filterAlpha = strictFiniteNumber(readMetaAlpha(matrixOrState, alpha));
  } else if (Array.isArray(matrixOrState)) {
    if (matrixOrState.length !== 9) throw new TypeError('applyFilterMatrix: matrix must be a 9-element array');
    const matrix = finiteStepArray(matrixOrState, 9, 'applyFilterMatrix: matrix');
    const metaOffset = offset !== undefined && offset !== null ? offset : readMetaOffset(matrixOrState, undefined);
    const off = finiteStepArray(metaOffset !== undefined && metaOffset !== null ? metaOffset : [0, 0, 0], 3, 'applyFilterMatrix: offset');
    color = applyMatrixStep(matrix, off, rgb);
    filterAlpha = strictFiniteNumber(readMetaAlpha(matrixOrState, alpha));
  } else if (Array.isArray(matrixOrState.matrix) && matrixOrState.matrix.length === 9) {
    const matrix = finiteStepArray(matrixOrState.matrix, 9, 'applyFilterMatrix: matrix');
    const metaOffset = offset !== undefined && offset !== null ? offset : readMetaOffset(matrixOrState, undefined);
    const off = finiteStepArray(metaOffset !== undefined && metaOffset !== null ? metaOffset : [0, 0, 0], 3, 'applyFilterMatrix: offset');
    color = applyMatrixStep(matrix, off, rgb);
    filterAlpha = strictFiniteNumber(readMetaAlpha(matrixOrState, alpha));
  } else {
    throw new TypeError('applyFilterMatrix: matrix must be a 9-element array');
  }
  if (!Number.isFinite(filterAlpha)) throw new RangeError('applyFilterMatrix: alpha must be finite');
  const inputAlpha = rgb.length >= 4 ? clamp01(strictFiniteNumber(rgb[3])) : 1;
  const aOut = clamp01(inputAlpha * filterAlpha);
  const out = [color[0] * aOut, color[1] * aOut, color[2] * aOut];
  if (rgb.length >= 4 || aOut !== 1) out.push(aOut);
  return out;
}

export function parseCssFilter(input, options = {}) {
  const result = {
    brightness: 1,
    grayscale: 0,
    contrast: 1,
    saturate: 1,
    sepia: 0,
    invert: 0,
    hueRotateDeg: 0,
    blurPx: 0,
    opacity: 1,
    supported: true,
    unsupported: [],
    functions: [],
    warnings: [],
  };

  const source = input === undefined || input === null ? 'none' : String(input).trim();
  if (source === '' || source.toLowerCase() === 'none') {
    return result;
  }

  const tokens = tokenizeFunctions(source);
  for (const token of tokens) {
    if (token.type === 'error') {
      pushUnsupported(result, token.detail, token.name || 'malformed');
      continue;
    }
    const name = token.name;
    const rawArgs = token.args.trim();

    if (!COLOR_FUNCTIONS.has(name) && !PASS_FUNCTIONS.has(name) && name !== 'url') {
      pushUnsupported(result, name, token.raw);
      continue;
    }

    if (name === 'url') {
      pushUnsupported(result, name, token.raw);
      continue;
    }

    let value;
    try {
      value = parseFunctionArgument(name, rawArgs);
    } catch (err) {
      pushUnsupported(result, name, `${name}(${rawArgs})`);
      result.warnings.push(err instanceof Error ? err.message : String(err));
      continue;
    }

    result.functions.push({ name, value, raw: token.raw });

    if (name === 'blur') {
      result.blurPx += value;
      if (!options.supportBlur && options.strictUnsupported) {
        pushUnsupported(result, name, token.raw);
      }
      continue;
    }
    if (name === 'drop-shadow') {
      pushUnsupported(result, name, token.raw);
      continue;
    }

    switch (name) {
      case 'brightness':
        result.brightness *= value;
        break;
      case 'grayscale':
        result.grayscale = clamp01(1 - (1 - result.grayscale) * (1 - value));
        break;
      case 'contrast':
        result.contrast *= value;
        break;
      case 'saturate':
        result.saturate *= value;
        break;
      case 'sepia':
        result.sepia = clamp01(1 - (1 - result.sepia) * (1 - value));
        break;
      case 'invert':
        result.invert = clamp01(1 - (1 - result.invert) * (1 - value));
        break;
      case 'hue-rotate':
        result.hueRotateDeg += value;
        break;
      case 'opacity':
        result.opacity *= value;
        break;
      default:
        break;
    }
  }

  result.hueRotate = result.hueRotateDeg;
  const matrixOpCount = result.functions.filter((fn) => COLOR_MATRIX_FUNCTIONS.has(fn.name)).length;
  if (matrixOpCount > FILTER_MAX_OPS) {
    const label = `chain>${FILTER_MAX_OPS}`;
    result.warnings.push(label);
    if (options.enforceMaxOps !== false) {
      pushUnsupported(result, label, label);
    }
  }
  return result;
}

export function parseCssFilterChain(input, options = {}) {
  return parseCssFilter(input, options);
}

function normalizeParsedFilter(value) {
  if (!value || typeof value !== 'object') return parseCssFilter('none');
  if (Array.isArray(value.functions)) {
    const base = parseCssFilter('none');
    return { ...base, ...value };
  }
  return parseCssFilter('none');
}

function pushUnsupported(result, name, raw) {
  const entry = String(name);
  if (!result.unsupported.includes(entry)) result.unsupported.push(entry);
  result.supported = false;
  void raw;
}

function tokenizeFunctions(source) {
  const tokens = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    while (i < n && /\s/.test(source[i])) i += 1;
    if (i >= n) break;
    const nameStart = i;
    while (i < n && /[a-zA-Z0-9_-]/.test(source[i])) i += 1;
    if (i === nameStart) {
      tokens.push({ type: 'error', detail: source.slice(i, i + 10), name: source[i] });
      i += 1;
      continue;
    }
    const name = source.slice(nameStart, i).toLowerCase();
    while (i < n && /\s/.test(source[i])) i += 1;
    if (i >= n || source[i] !== '(') {
      tokens.push({ type: 'error', detail: `${name}: missing '('`, name });
      while (i < n && source[i] !== ')' && !/\s/.test(source[i])) i += 1;
      continue;
    }
    i += 1;
    const argsStart = i;
    let depth = 1;
    let quote = null;
    while (i < n && depth > 0) {
      const ch = source[i];
      if (quote) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
      i += 1;
    }
    if (depth !== 0) {
      tokens.push({ type: 'error', detail: `${name}: unclosed '('`, name });
      break;
    }
    const args = source.slice(argsStart, i);
    i += 1;
    const raw = source.slice(nameStart, i);
    if (args.includes('(') && name !== 'drop-shadow' && name !== 'url') {
      tokens.push({ type: 'error', detail: `${name}: nested function not allowed`, name });
      continue;
    }
    tokens.push({ type: 'fn', name, args, raw });
  }
  return tokens;
}

function parseFunctionArgument(name, rawArgs) {
  const trimmed = rawArgs.trim();
  if (name === 'drop-shadow') {
    if (trimmed.length === 0) throw new RangeError('drop-shadow requires shadow arguments');
    return trimmed;
  }
  const tokens = trimmed === '' ? [] : trimmed.split(/\s+/);
  if (tokens.length > 1) {
    throw new RangeError(`${name}() expects at most one argument, got '${rawArgs}'`);
  }
  if (tokens.length === 0) {
    // W3C Filter Effects 6.1: blur() default when omitted is 0px; hue-rotate() defaults to 0deg.
    if (name === 'hue-rotate') return 0;
    if (name === 'blur') return 0;
    return 1;
  }
  const token = tokens[0];
  if (name === 'blur') {
    if (token.toLowerCase() === '0') return 0;
    const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px)?$/i.exec(token);
    if (!m) throw new RangeError(`blur() expects a non-negative px length, got '${token}'`);
    const px = Number(m[1]);
    if (!Number.isFinite(px) || px < 0) throw new RangeError(`blur() radius must be >= 0, got '${token}'`);
    return px;
  }
  if (name === 'hue-rotate') return parseAngleDegrees(token, 'hue-rotate');
  if (name === 'grayscale' || name === 'sepia' || name === 'invert' || name === 'opacity') {
    return clamp01(parseAmountToken(token, name));
  }
  const num = parseAmountToken(token, name);
  if (num < 0) throw new RangeError(`${name}() argument must be >= 0, got '${token}'`);
  return num;
}

function parseAmountToken(token, label) {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(%)?$/i.exec(String(token).trim());
  if (!m) throw new RangeError(`${label}: invalid numeric argument '${String(token)}'`);
  const base = Number(m[1]);
  if (!Number.isFinite(base)) throw new RangeError(`${label}: non-finite argument`);
  return m[2] ? base / 100 : base;
}

function parseAngleDegrees(value, label) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError(`${label}: non-finite angle`);
    return value;
  }
  const token = String(value).trim();
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(deg|rad|grad|turn)?$/i.exec(token);
  if (!m) throw new RangeError(`${label}: invalid angle '${token}'`);
  const num = Number(m[1]);
  if (!Number.isFinite(num)) throw new RangeError(`${label}: non-finite angle`);
  const unit = (m[2] || 'deg').toLowerCase();
  if (unit === 'rad') return (num * 180) / Math.PI;
  if (unit === 'grad') return (num * 360) / 400;
  if (unit === 'turn') return num * 360;
  return num;
}

function finiteNumber(value, label) {
  const n = strictFiniteNumber(value);
  if (!Number.isFinite(n)) throw new RangeError(`${label}: expected finite number, got ${String(value)}`);
  return n;
}

function unitAmount(value, label) {
  if (typeof value === 'string') return parseAmountToken(value, label);
  const n = finiteNumber(value, label);
  return clamp01(n);
}
