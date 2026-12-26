/**
 * RenderPlan / instance-buffer validators against the frozen instance-layout
 * contract. Decodes interleaved Float32Array instances (stride 40 floats)
 * with contract offsets, validates rendered-run shapes, rejects occluded
 * and unknown kinds, and verifies instance counts.
 *
 * All gates fail closed: missing buffers, missing required run fields
 * (instanceIndex per diagnostics-contract.mjs), out-of-range instance
 * indexes, malformed evidence and unserializable values produce failures
 * instead of throwing or passing.
 */
import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';
import { RENDERED_RUN_KINDS } from '../../src/air-contracts/diagnostics-contract.mjs';

export { INSTANCE_STRIDE_FLOATS, INSTANCE_ATTRIBS, RENDER_KIND, RENDERED_RUN_KINDS };

const VALID_KINDS = new Set(Object.values(RENDER_KIND));

// Zero-DOM evidence: any queryLog entry naming a DOM tree/query/layout/mutation
// API is forbidden. Canvas-only calls (getContext, fillRect, drawArrays, ...)
// stay clean. Covered families:
// - queries: querySelector(All), getElementById, getElementsByTagName/ClassName/Name, elementFromPoint
// - layout/style: getComputedStyle, getBoundingClientRect, getClientRects
// - creation/mutation: createElement, createTextNode, createDocumentFragment, appendChild,
//   insertBefore, removeChild, replaceChildren, replaceWith, setAttribute, removeAttribute, cloneNode
// - markup/text reads: outerHTML, innerHTML, innerText, textContent
// - host roots: document.body, document.head, document.documentElement
const FORBIDDEN_DOM_QUERY_RE = /(getComputedStyle|elementFromPoint|querySelector|getElementById|getElementsByTagName|getElementsByClassName|getElementsByName|createElement|createTextNode|createDocumentFragment|appendChild|insertBefore|removeChild|replaceChildren|replaceWith|setAttribute|removeAttribute|cloneNode|getBoundingClientRect|getClientRects|outerHTML|innerHTML|innerText|textContent|document\.body|document\.head|document\.documentElement)/;

function isPlainObjectLike(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function describeValue(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function safeStringify(value) {
  try {
    const out = JSON.stringify(value);
    if (typeof out === 'string') return { ok: true, text: out };
  } catch {
    // fall through to String() for circular / BigInt values
  }
  try {
    return { ok: false, text: String(value) };
  } catch {
    try {
      return { ok: false, text: Object.prototype.toString.call(value) };
    } catch {
      return { ok: false, text: '[unserializable]' };
    }
  }
}

function getPlanBuffer(plan) {
  if (plan.instances !== undefined) return plan.instances;
  if (plan.instanceBuffer !== undefined) return plan.instanceBuffer;
  if (plan.buffer !== undefined) return plan.buffer;
  return undefined;
}

export function decodeInstances(buffer) {
  if (!(buffer instanceof Float32Array)) {
    throw new TypeError('instance buffer must be a Float32Array');
  }
  if (buffer.byteLength % 4 !== 0) {
    throw new TypeError('instance buffer byteLength must be a multiple of 4');
  }
  if (buffer.length % INSTANCE_STRIDE_FLOATS !== 0) {
    throw new Error(
      `instance buffer length ${buffer.length} is not a multiple of INSTANCE_STRIDE_FLOATS=${INSTANCE_STRIDE_FLOATS}`,
    );
  }
  const count = buffer.length / INSTANCE_STRIDE_FLOATS;
  const instances = [];
  for (let i = 0; i < count; i++) {
    const base = i * INSTANCE_STRIDE_FLOATS;
    const fields = {};
    for (const attrib of INSTANCE_ATTRIBS) {
      const values = [];
      for (let k = 0; k < attrib.size; k++) {
        values.push(buffer[base + attrib.offsetFloats + k]);
      }
      fields[attrib.name] = values;
    }
    const params = fields.aParams;
    instances.push({
      index: i,
      fields,
      posSize: fields.aPosSize,
      params,
      kind: params ? params[0] : Number.NaN,
      texOrAtlasPage: params ? params[1] : Number.NaN,
      auxHandle: params ? params[2] : Number.NaN,
      flags: params ? params[3] : Number.NaN,
    });
  }
  return instances;
}

export function validateInstances(buffer, options = {}) {
  const errors = [];
  if (!(buffer instanceof Float32Array)) {
    return { ok: false, errors: ['instance buffer must be a Float32Array'], instanceCount: 0, instances: [] };
  }
  if (buffer.length % INSTANCE_STRIDE_FLOATS !== 0) {
    errors.push(`instance buffer length ${buffer.length} is not a multiple of INSTANCE_STRIDE_FLOATS=${INSTANCE_STRIDE_FLOATS}`);
    return { ok: false, errors, instanceCount: 0, instances: [] };
  }
  let instances;
  try {
    instances = decodeInstances(buffer);
  } catch (err) {
    return { ok: false, errors: [err.message], instanceCount: 0, instances: [] };
  }
  for (let i = 0; i < instances.length; i++) {
    const inst = instances[i];
    for (const attrib of INSTANCE_ATTRIBS) {
      const values = inst.fields[attrib.name];
      for (let k = 0; k < values.length; k++) {
        if (!Number.isFinite(values[k])) {
          errors.push(`instance ${i} attrib ${attrib.name}[${k}] must be finite, got ${values[k]}`);
        }
      }
    }
    const kind = inst.kind;
    if (!Number.isInteger(kind) || !VALID_KINDS.has(kind)) {
      errors.push(`instance ${i} kind ${kind} is not a known RENDER_KIND (${[...VALID_KINDS].sort((a, b) => a - b).join(', ')})`);
    }
    const page = inst.texOrAtlasPage;
    if (!Number.isInteger(page) || page < 0) {
      errors.push(`instance ${i} texOrAtlasPage must be a non-negative integer float, got ${page}`);
    }
    const aux = inst.auxHandle;
    if (!(aux === -1 || (Number.isInteger(aux) && aux >= 0))) {
      errors.push(`instance ${i} auxHandle must be -1 or a non-negative integer float, got ${aux}`);
    }
    const flags = inst.flags;
    if (!Number.isInteger(flags) || flags < 0) {
      errors.push(`instance ${i} flags must be a non-negative integer float, got ${flags}`);
    }
    const [x, y, w, h] = inst.posSize;
    if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(w) || !isFiniteNumber(h)) {
      errors.push(`instance ${i} aPosSize must be finite numbers`);
    } else if (w < 0 || h < 0) {
      errors.push(`instance ${i} aPosSize width/height must be >= 0, got w=${w} h=${h}`);
    }
  }
  if (options.expectedCount !== undefined) {
    if (!Number.isInteger(options.expectedCount) || options.expectedCount < 0) {
      errors.push(`expectedCount option must be an integer >= 0, got ${describeValue(options.expectedCount)}`);
    } else if (instances.length !== options.expectedCount) {
      errors.push(`instanceCount ${instances.length} does not equal expectedCount ${options.expectedCount}`);
    }
  }
  return { ok: errors.length === 0, errors, instanceCount: instances.length, instances };
}

export function detectZeroSizeAnomalies(buffer) {
  const anomalies = [];
  let instances;
  try {
    instances = decodeInstances(buffer);
  } catch {
    return anomalies;
  }
  for (const inst of instances) {
    const [x, y, w, h] = inst.posSize;
    const isGlyphOrText = inst.kind === RENDER_KIND.GLYPH || inst.kind === RENDER_KIND.ART_TEXT_QUAD;
    if (isGlyphOrText && (w === 0 || h === 0)) {
      anomalies.push({
        index: inst.index,
        kind: inst.kind,
        reason: `glyph/text instance has zero size aPosSize=[${x}, ${y}, ${w}, ${h}] (invisible glyph anomaly)`,
      });
    } else if ((w === 0 || h === 0) && inst.kind === RENDER_KIND.BOX) {
      anomalies.push({
        index: inst.index,
        kind: inst.kind,
        reason: `box instance has zero size aPosSize=[${x}, ${y}, ${w}, ${h}]`,
      });
    }
  }
  return anomalies;
}

export function validateRenderedRuns(runs, options = {}) {
  const errors = [];
  if (!Array.isArray(runs)) {
    return { ok: false, errors: ['renderedRuns must be an array'] };
  }
  const instanceLimit = options && Number.isInteger(options.instanceCount) && options.instanceCount >= 0
    ? options.instanceCount
    : null;
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    if (!isPlainObjectLike(run)) {
      errors.push(`renderedRuns[${i}] must be an object`);
      continue;
    }
    if ('occluded' in run) {
      errors.push(`renderedRuns[${i}] must not carry self-reported 'occluded' (gates compute occlusion independently)`);
    }
    if (!RENDERED_RUN_KINDS.includes(run.kind)) {
      errors.push(`renderedRuns[${i}].kind must be "box"|"text"|"image", got ${describeValue(run.kind)}`);
    }
    if (!Array.isArray(run.rect) || run.rect.length !== 4 || !run.rect.every((n) => isFiniteNumber(n))) {
      errors.push(`renderedRuns[${i}].rect must be [x, y, w, h] of 4 finite numbers`);
    } else {
      const [x, y, w, h] = run.rect;
      if (!isFiniteNumber(x) || !isFiniteNumber(y)) {
        errors.push(`renderedRuns[${i}].rect x/y must be finite`);
      }
      if (w < 0 || h < 0) {
        errors.push(`renderedRuns[${i}].rect width/height must be >= 0, got w=${w} h=${h}`);
      }
    }
    if (run.text !== undefined && typeof run.text !== 'string') {
      errors.push(`renderedRuns[${i}].text must be a string when present`);
    }
    if (!Number.isInteger(run.instanceIndex) || run.instanceIndex < 0) {
      errors.push(`renderedRuns[${i}].instanceIndex must be an integer >= 0 (required by diagnostics contract)`);
    } else if (instanceLimit !== null && run.instanceIndex >= instanceLimit) {
      errors.push(`renderedRuns[${i}].instanceIndex ${run.instanceIndex} is out of range for instanceCount ${instanceLimit}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function validateRenderPlan(plan, options = {}) {
  const errors = [];
  if (!isPlainObjectLike(plan)) {
    return { ok: false, errors: ['render plan must be an object'], instanceCount: 0 };
  }
  const opts = isPlainObjectLike(options) ? options : {};
  let instanceCount = 0;
  const buffer = getPlanBuffer(plan);
  const hasBuffer = buffer !== undefined;
  const packedCountKnown = hasBuffer && buffer instanceof Float32Array && buffer.length % INSTANCE_STRIDE_FLOATS === 0;
  if (!hasBuffer) {
    errors.push('render plan must include an instance buffer (instances, instanceBuffer, or buffer)');
  } else {
    const check = validateInstances(buffer, opts);
    for (const e of check.errors) errors.push(e);
    instanceCount = check.instanceCount;
    if (opts.strictZeroSize) {
      for (const anomaly of detectZeroSizeAnomalies(buffer)) {
        errors.push(`instances[${anomaly.index}]: ${anomaly.reason}`);
      }
    }
  }
  const runs = plan.renderedRuns !== undefined ? plan.renderedRuns : plan.runs;
  if (runs !== undefined) {
    const runCheck = validateRenderedRuns(runs, packedCountKnown ? { instanceCount } : {});
    for (const e of runCheck.errors) errors.push(e);
  }
  const declared = plan.instanceCount;
  if (declared !== undefined) {
    if (!Number.isInteger(declared) || declared < 0) {
      errors.push(`render plan instanceCount must be an integer >= 0, got ${describeValue(declared)}`);
    } else if (packedCountKnown && declared !== instanceCount) {
      errors.push(`render plan instanceCount ${declared} does not equal packed instance count ${instanceCount}`);
    }
  }
  if (opts.expectedInstanceCount !== undefined) {
    const expected = opts.expectedInstanceCount;
    if (!Number.isInteger(expected) || expected < 0) {
      errors.push(`expectedInstanceCount option must be an integer >= 0, got ${describeValue(expected)}`);
    } else {
      if (packedCountKnown && instanceCount !== expected) {
        errors.push(`packed instance count ${instanceCount} does not equal expected ${expected}`);
      }
      if (Number.isInteger(declared) && declared >= 0 && declared !== expected) {
        errors.push(`render plan instanceCount ${declared} does not equal expected ${expected}`);
      }
    }
  }
  const deduped = [...new Set(errors)];
  return { ok: deduped.length === 0, errors: deduped, instanceCount };
}

export function assertNoDomUiEvidence(evidence) {
  const failures = [];
  if (!isPlainObjectLike(evidence)) {
    return {
      pass: false,
      failures: ['zero-DOM evidence must be an object with canvasCount, visibleNonCanvas, and queryLog'],
    };
  }
  const { canvasCount, visibleNonCanvas, queryLog } = evidence;
  if (typeof canvasCount !== 'number' || !Number.isFinite(canvasCount)) {
    failures.push('canvasCount must be a finite number (exactly 1 screen canvas required)');
  } else if (canvasCount !== 1) {
    failures.push(`expected exactly 1 screen canvas, got canvasCount=${canvasCount}`);
  }
  if (!Array.isArray(visibleNonCanvas)) {
    failures.push('visibleNonCanvas must be an array (empty required for zero-DOM UI)');
  } else if (visibleNonCanvas.length > 0) {
    const sample = visibleNonCanvas.slice(0, 5).map((v) => safeStringify(v).text).join(', ');
    failures.push(`zero-DOM violation: ${visibleNonCanvas.length} visible non-canvas element(s): ${sample}`);
  }
  if (!Array.isArray(queryLog)) {
    failures.push('queryLog must be an array (empty or canvas-only required)');
  } else {
    const forbidden = [];
    for (let i = 0; i < queryLog.length; i++) {
      const entry = queryLog[i];
      let text;
      if (typeof entry === 'string') {
        text = entry;
      } else if (isPlainObjectLike(entry) || Array.isArray(entry)) {
        const serialized = safeStringify(entry);
        if (!serialized.ok) {
          // Uninspectable evidence is treated as a violation (fail-closed).
          forbidden.push(`queryLog[${i}] unserializable for inspection: ${serialized.text}`);
          continue;
        }
        text = serialized.text;
      } else {
        failures.push(`queryLog[${i}] must be a string or object, got ${describeValue(entry)}`);
        continue;
      }
      if (FORBIDDEN_DOM_QUERY_RE.test(text)) {
        forbidden.push(`queryLog[${i}] ${text}`);
      }
    }
    if (forbidden.length > 0) {
      failures.push(`zero-DOM violation: forbidden DOM query log entries: ${forbidden.slice(0, 5).join('; ')}`);
    }
  }
  // Fail-closed: any missing channel is a failure, never a pass.
  if (canvasCount === undefined) failures.push('missing canvasCount evidence (fail-closed)');
  if (visibleNonCanvas === undefined) failures.push('missing visibleNonCanvas evidence (fail-closed)');
  if (queryLog === undefined) failures.push('missing queryLog evidence (fail-closed)');
  const deduped = [...new Set(failures)];
  return { pass: deduped.length === 0, failures: deduped };
}

export function evaluateRenderRunGate(planOrSnapshot, options = {}) {
  const errors = [];
  if (!isPlainObjectLike(planOrSnapshot)) {
    return { pass: false, reasons: ['input must be a render plan or diagnostics snapshot object'], instanceCount: 0 };
  }
  const opts = isPlainObjectLike(options) ? options : {};
  const buffer = getPlanBuffer(planOrSnapshot);
  const hasBuffer = buffer !== undefined;
  const hasDeclaredCount = planOrSnapshot.instanceCount !== undefined;
  const requireRuns = opts.requireRenderedRuns === true;
  let instanceCount = 0;
  let packedCountKnown = false;
  if (hasBuffer || hasDeclaredCount) {
    const planCheck = validateRenderPlan(planOrSnapshot, opts);
    errors.push(...planCheck.errors);
    instanceCount = planCheck.instanceCount;
    packedCountKnown = hasBuffer && buffer instanceof Float32Array && buffer.length % INSTANCE_STRIDE_FLOATS === 0;
  } else if (planOrSnapshot.renderedRuns !== undefined) {
    const runCheck = validateRenderedRuns(planOrSnapshot.renderedRuns);
    errors.push(...runCheck.errors);
  }
  if (requireRuns) {
    if (!Array.isArray(planOrSnapshot.renderedRuns)) {
      errors.push('renderedRuns must be present and an array (non-empty required for this gate)');
    } else if (planOrSnapshot.renderedRuns.length === 0) {
      errors.push('renderedRuns must be non-empty for this gate');
    }
  }
  const hasNonEmptyRuns = Array.isArray(planOrSnapshot.renderedRuns) && planOrSnapshot.renderedRuns.length > 0;
  if (!packedCountKnown && !hasNonEmptyRuns) {
    errors.push('render-run gate requires a valid instance buffer or non-empty renderedRuns evidence');
  }
  const deduped = [...new Set(errors)];
  return { pass: deduped.length === 0, reasons: deduped, instanceCount };
}
