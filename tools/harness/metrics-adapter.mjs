/**
 * audit 自有指标适配器（docs/06 §6.4）。
 *
 * 把原始每帧快照（lastFrame / __irProbe.gl / __irProbe.domain / IR counters / tiers）
 * 归一成 `irMetricsSchemaVersion: 1` 的报告 metrics，并提供：
 * - aggregateMetrics(frames)：mean / p50 / p95 / p99 / min / max（含缺失/非有限计数）
 * - deltaMetrics(before, after)：严格等长配对的逐帧差值统计（仍是 mean/p50/p95/max）
 * - buildReportMetrics(input)：合并快照并产出报告对象
 *
 * 约定：缺失字段保留 null；NaN/±Infinity 原样保留为 number，由统计层的
 * nonFiniteCount 暴露，gate-checks 会因此判 fail（不静默当 0）。
 */

export const IR_METRICS_SCHEMA_VERSION = 1;
export const METRICS_ADAPTER_VERSION = 1;

const TIMING_FIELDS = [
  'frameMs',
  'drawMs',
  'layoutMs',
  'kernelMs',
  'wasmMs',
  'prepMs',
  'textBatchMs',
  'applyMs',
  'paintMs',
  'collectMs',
  'syncMs',
  'syncLayoutMs',
  'wallToSettled',
  'rowT',
  'rowFirstPaint',
  'runBuilds',
  'buildRunMs',
  'gpuMs',
  'scanMs',
  'tickMs',
  'dirtyMs',
  'backgroundScanMs',
];

const PROBE_FIELDS = [
  'kernelStepCalls',
  'canvasMeasureTextCalls',
  'textMeasureCacheHits',
  'glyphRasterCount',
  'layoutKernelSteps',
];

const GL_FIELDS = [
  'glDrawCallsUi',
  'glDrawCallsUiDirect',
  'glDrawCallsUiBuildRun',
  'glDrawCallsOther',
  'glDrawCallsUnknown',
  'fboSwitches',
  'fboBindCalls',
  'fboRedundantBinds',
  'programSwitches',
  'useProgramCalls',
  'uniformCalls',
  'uniformBlockCalls',
  'instanceRangeResubmits',
  'instanceRangeOverflow',
  'texUploads',
  'texImage2DCalls',
  'texSubImage2DCalls',
  'copyTexSubImage2DCalls',
  'bufferSubDataCalls',
  'bufferDataCalls',
  'bindTextureCalls',
  'instanceDrawCalls',
  'instancesDrawnTotal',
];

const IR_FIELDS = [
  'irInstanceDrawCalls',
  'irInstancesTotal',
  'irBatchesFlushed',
  'slotPatchesTotal',
  'slotPatchText',
  'slotPatchNum',
  'slotPatchColor',
  'slotPatchTransform',
  'slotPatchTexture',
  'cascadeVisitedNodes',
  'cascadeCandidateRules',
  'collectItemAllocs',
  'retainedNodeCount',
  'retiredNodeCount',
  'fallbackEvents',
  'l3FallbackEvents',
  'l3PinnedComponentCount',
  'fullTreeScans',
  'deepReads',
  'l3EntriesWindow',
  'fuseTripped',
];

export const CANONICAL_METRIC_FIELDS = Object.freeze([
  ...TIMING_FIELDS,
  ...PROBE_FIELDS,
  ...GL_FIELDS,
  ...IR_FIELDS,
]);

export const GL_METRIC_FIELDS = Object.freeze([...GL_FIELDS]);
export const IR_METRIC_FIELDS = Object.freeze([...IR_FIELDS]);
export const TIMING_METRIC_FIELDS = Object.freeze([...TIMING_FIELDS]);

export const TIER_KEYS = Object.freeze(['slotPatch', 'componentLocal', 'domFallback', 'pinnedL3']);
export const TIER_KEYS_BY_NUMBER = Object.freeze(['slotPatch', 'componentLocal', 'domFallback']);

export const AGGREGATE_STATS_KEYS = Object.freeze(['mean', 'p50', 'p95', 'p99', 'min', 'max', 'sum', 'count', 'validCount', 'nullCount', 'nonFiniteCount', 'invalidCount']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ownValue(obj, key) {
  if (!obj || typeof obj !== 'object') return undefined;
  if (!(key in obj)) return undefined;
  return obj[key];
}

function toMetricValue(value) {
  if (typeof value === 'number') return value;
  return null;
}

function firstDefinedValue(sources, keys) {
  for (let s = 0; s < sources.length; s += 1) {
    const src = sources[s];
    if (!src || typeof src !== 'object') continue;
    for (let k = 0; k < keys.length; k += 1) {
      const val = ownValue(src, keys[k]);
      if (val !== undefined) return val;
    }
  }
  return undefined;
}

function normalizeTierValue(value) {
  if (typeof value === 'number') return value;
  return null;
}

/**
 * 归一 tierCounts（06 §6.4 语义键，同时兼容 l1/l2/l3 数字别名）。
 * @param {unknown} rawTiers
 */
export function normalizeTierCounts(rawTiers) {
  const src = isPlainObject(rawTiers) ? rawTiers : {};
  const pick = (keys) => normalizeTierValue(firstDefinedValue([src], keys));
  return {
    slotPatch: pick(['slotPatch', 'l1', '1', 'l1Slots']),
    componentLocal: pick(['componentLocal', 'l2', '2', 'l2Slots']),
    domFallback: pick(['domFallback', 'l3', '3', 'l3Slots']),
    pinnedL3: pick(['pinnedL3', 'pinnedL3Count', 'pinnedComponents', 'fuseTripped']),
  };
}

export function tierCountsToNumberMap(tiers) {
  const normalized = tiers && TIER_KEYS.every((k) => k in tiers) ? tiers : normalizeTierCounts(tiers);
  return {
    1: normalizeTierValue(normalized.slotPatch),
    2: normalizeTierValue(normalized.componentLocal),
    3: normalizeTierValue(normalized.domFallback),
  };
}

function flattenRawFrame(raw) {
  const flat = { ...raw };
  const gl = isPlainObject(raw.gl) ? raw.gl : null;
  const domain = isPlainObject(raw.domain) ? raw.domain : null;
  const ir = isPlainObject(raw.ir) ? raw.ir : null;
  const row = isPlainObject(raw.row) ? raw.row : null;

  if (gl) {
    for (const field of GL_FIELDS) {
      if (flat[field] === undefined && ownValue(gl, field) !== undefined) flat[field] = gl[field];
    }
  }
  if (domain) {
    for (const field of ['kernelStepCalls', 'canvasMeasureTextCalls']) {
      if (flat[field] === undefined && ownValue(domain, field) !== undefined) flat[field] = domain[field];
    }
  }
  if (ir) {
    for (const field of IR_FIELDS) {
      if (flat[field] === undefined && ownValue(ir, field) !== undefined) flat[field] = ir[field];
    }
  }
  if (row) {
    if (flat.rowT === undefined && ownValue(row, 't') !== undefined) flat.rowT = row.t;
    if (flat.rowFirstPaint === undefined && ownValue(row, 'firstPaint') !== undefined) flat.rowFirstPaint = row.firstPaint;
  }

  const tiers = isPlainObject(raw.tierCounts) ? raw.tierCounts : (isPlainObject(raw.tiers) ? raw.tiers : null);
  if (tiers) {
    if (flat.layoutKernelSteps === undefined && ownValue(tiers, 'kernelSteps') !== undefined) flat.layoutKernelSteps = tiers.kernelSteps;
    if (flat.slotPatchesTotal === undefined && ownValue(tiers, 'patchSlots') !== undefined) flat.slotPatchesTotal = tiers.patchSlots;
    if (flat.deepReads === undefined && ownValue(tiers, 'deepReads') !== undefined) flat.deepReads = tiers.deepReads;
    if (flat.fullTreeScans === undefined && ownValue(tiers, 'fullTreeScans') !== undefined) flat.fullTreeScans = tiers.fullTreeScans;
    if (flat.l3EntriesWindow === undefined && ownValue(tiers, 'l3EntriesWindow') !== undefined) flat.l3EntriesWindow = tiers.l3EntriesWindow;
    if (flat.fuseTripped === undefined && ownValue(tiers, 'fuseTripped') !== undefined) flat.fuseTripped = tiers.fuseTripped;
  }

  // 明确别名（不做 syncLayoutMs → syncMs 这类语义混淆映射）
  if (flat.wallToSettled === undefined && raw.wallToSettledMs !== undefined) flat.wallToSettled = raw.wallToSettledMs;
  if (flat.rowT === undefined && raw.rowTMs !== undefined) flat.rowT = raw.rowTMs;

  return flat;
}

function normalizeExtensions(raw, options) {
  const out = {};
  const sources = [raw.extensions, raw.extra];
  for (const src of sources) {
    if (isPlainObject(src)) {
      for (const key of Object.keys(src)) out[key] = src[key];
    }
  }
  if (Array.isArray(options.extraFields)) {
    for (const key of options.extraFields) {
      if (key && raw[key] !== undefined && out[key] === undefined) out[key] = raw[key];
    }
  }
  return out;
}

/**
 * 归一单帧原始快照。缺失字段为 null；非有限 number 保留以便上层拒绝。
 * @param {object} raw
 * @param {{ segment?: string|null, extraFields?: string[], index?: number }} [options]
 */
export function normalizeFrame(raw, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('normalizeFrame expects a raw frame object');
  }
  const flat = flattenRawFrame(raw);
  const frame = {
    frameIndex: typeof raw.frameIndex === 'number'
      ? raw.frameIndex
      : (typeof raw.frame === 'number' ? raw.frame : (typeof options.index === 'number' ? options.index : null)),
    segment: raw.segment ?? raw.tag ?? options.segment ?? null,
  };

  for (const field of CANONICAL_METRIC_FIELDS) {
    frame[field] = toMetricValue(ownValue(flat, field));
  }

  const normalizedTiers = normalizeTierCounts(flat.tierCounts ?? flat.tiers);
  frame.tierCounts = normalizedTiers;
  frame.tierCountsByNumber = tierCountsToNumberMap(normalizedTiers);
  frame.extensions = normalizeExtensions(raw, options);
  return frame;
}

/**
 * 线性插值分位（R-7，与常见 PERCENTILE.INC 一致；单样本返回自身）。
 * @param {number[]} sorted
 * @param {number} q
 */
export function percentileSorted(sorted, q) {
  if (!Array.isArray(sorted) || sorted.length === 0) return null;
  if (!(q >= 0 && q <= 1)) throw new RangeError(`percentile q must be in [0,1], got ${q}`);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  const weight = pos - lo;
  return sorted[lo] + (sorted[hi] - sorted[lo]) * weight;
}

/**
 * 统计一组值：NaN/Infinity 不会被当作有效样本，但会计入 nonFiniteCount。
 * @param {Iterable<unknown>} values
 */
export function summarizeValues(values) {
  const list = values === null || values === undefined ? [] : Array.from(values);
  let validCount = 0;
  let nullCount = 0;
  let nonFiniteCount = 0;
  let invalidCount = 0;
  const valid = [];
  for (const v of list) {
    if (v === null || v === undefined) {
      nullCount += 1;
      invalidCount += 1;
    } else if (typeof v !== 'number' || Number.isNaN(v) || !Number.isFinite(v)) {
      nonFiniteCount += 1;
      invalidCount += 1;
    } else {
      valid.push(v);
      validCount += 1;
    }
  }
  valid.sort((a, b) => a - b);
  let sum = null;
  let mean = null;
  if (validCount > 0) {
    sum = 0;
    for (const v of valid) sum += v;
    mean = sum / validCount;
  }
  const stats = {
    count: list.length,
    validCount,
    nullCount,
    nonFiniteCount,
    invalidCount,
    mean,
    p50: percentileSorted(valid, 0.5),
    p95: percentileSorted(valid, 0.95),
    p99: percentileSorted(valid, 0.99),
    min: validCount > 0 ? valid[0] : null,
    max: validCount > 0 ? valid[validCount - 1] : null,
    sum,
  };
  if (validCount === 0 && list.length > 0) {
    // mean/p50/p95/max 都为 null，但保留 count 与 invalid 证据
  }
  return stats;
}

function normalizeFramesForAggregation(frames) {
  if (!Array.isArray(frames)) throw new TypeError('frames must be an array');
  return frames.map((frame, index) => normalizeFrame(frame, { index }));
}

function aggregateNormalizedFrames(frames, fields) {
  const metrics = {};
  for (const field of fields) {
    metrics[field] = summarizeValues(frames.map((frame) => frame[field]));
  }
  const tierCounts = {};
  for (const key of TIER_KEYS) {
    tierCounts[key] = summarizeValues(frames.map((frame) => frame.tierCounts[key]));
  }
  const tierCountsByNumber = {
    1: tierCounts.slotPatch,
    2: tierCounts.componentLocal,
    3: tierCounts.domFallback,
  };
  return {
    sampleCount: frames.length,
    fields: fields.slice(),
    metrics,
    tierCounts,
    tierCountsByNumber,
  };
}

/**
 * 聚合逐帧指标，输出 mean/p50/p95/p99/min/max（以及缺失/非有限计数）。
 * @param {object[]} frames
 * @param {{ fields?: string[] }} [options]
 */
export function aggregateMetrics(frames, options = {}) {
  const normalized = normalizeFramesForAggregation(frames);
  const fields = Array.isArray(options.fields) && options.fields.length > 0
    ? options.fields.slice()
    : CANONICAL_METRIC_FIELDS.slice();
  return aggregateNormalizedFrames(normalized, fields);
}

/**
 * 严格等长配对的逐帧差值统计（after - before）。长度不等直接抛错，不静默截断。
 * @param {object[]} beforeFrames
 * @param {object[]} afterFrames
 * @param {{ fields?: string[] }} [options]
 */
export function deltaMetrics(beforeFrames, afterFrames, options = {}) {
  const before = normalizeFramesForAggregation(beforeFrames);
  const after = normalizeFramesForAggregation(afterFrames);
  if (before.length !== after.length) {
    throw new Error(`paired delta requires equal sample counts (before=${before.length}, after=${after.length})`);
  }
  const fields = Array.isArray(options.fields) && options.fields.length > 0
    ? options.fields.slice()
    : CANONICAL_METRIC_FIELDS.slice();

  const diffValue = (a, b) => {
    if (a === null || a === undefined || b === null || b === undefined) return null;
    if (typeof a !== 'number' || typeof b !== 'number') return null;
    if (Number.isNaN(a) || Number.isNaN(b) || !Number.isFinite(a) || !Number.isFinite(b)) return NaN;
    return b - a;
  };

  const metrics = {};
  for (const field of fields) {
    const values = [];
    for (let i = 0; i < before.length; i += 1) {
      values.push(diffValue(before[i][field], after[i][field]));
    }
    metrics[field] = summarizeValues(values);
  }
  const tierCounts = {};
  for (const key of TIER_KEYS) {
    const values = [];
    for (let i = 0; i < before.length; i += 1) {
      values.push(diffValue(before[i].tierCounts[key], after[i].tierCounts[key]));
    }
    tierCounts[key] = summarizeValues(values);
  }
  return {
    pairCount: before.length,
    fields,
    metrics,
    tierCounts,
    tierCountsByNumber: {
      1: tierCounts.slotPatch,
      2: tierCounts.componentLocal,
      3: tierCounts.domFallback,
    },
  };
}

function extractSnapshotRows(source) {
  if (!source) return [];
  if (Array.isArray(source)) return source;
  if (isPlainObject(source)) {
    if (Array.isArray(source.frames)) return source.frames;
    if (source.snapshot && Array.isArray(source.snapshot.frames)) return source.snapshot.frames;
  }
  return [];
}

function mergeSnapshotRow(base, row) {
  if (!isPlainObject(row)) return base;
  const out = { ...base };
  for (const key of Object.keys(row)) {
    if (out[key] === undefined) out[key] = row[key];
  }
  return out;
}

/**
 * 把原始多源快照合并、归一成 audit 报告 metrics。
 * 输入可以是 frames 数组，或：
 * {
 *   frames?, glSnapshot?|gl?, domainSnapshot?|domain?, irSnapshot?|ir?,
 *   tierCounts?, windowValid?, window?, env?, tag?, source?, extensions?
 * }
 * @param {object|object[]} input
 * @param {{ source?: string, tag?: string, fields?: string[], extraFields?: string[] }} [options]
 */
export function buildReportMetrics(input, options = {}) {
  const container = Array.isArray(input) ? { frames: input } : (isPlainObject(input) ? input : {});
  const framesRaw = Array.isArray(container.frames)
    ? container.frames
    : (Array.isArray(container.rawFrames) ? container.rawFrames : (Array.isArray(container.lastFrames) ? container.lastFrames : []));
  const glRows = extractSnapshotRows(container.glSnapshot ?? container.glFrames ?? container.gl);
  const domainRows = extractSnapshotRows(container.domainSnapshot ?? container.domainFrames ?? container.domain);
  const irRows = extractSnapshotRows(container.irSnapshot ?? container.irFrames ?? container.ir);
  const tierSource = container.tierCounts ?? container.tiers ?? null;
  const count = Math.max(framesRaw.length, glRows.length, domainRows.length, irRows.length);

  const normalizedFrames = [];
  for (let i = 0; i < count; i += 1) {
    let raw = isPlainObject(framesRaw[i]) ? { ...framesRaw[i] } : {};
    if (raw.segment === undefined && container.segment !== undefined) raw.segment = container.segment;
    if (raw.frameIndex === undefined) raw.frameIndex = i;
    if (isPlainObject(glRows[i])) raw.gl = { ...(isPlainObject(raw.gl) ? raw.gl : {}), ...glRows[i] };
    if (isPlainObject(domainRows[i])) raw.domain = { ...(isPlainObject(raw.domain) ? raw.domain : {}), ...domainRows[i] };
    if (isPlainObject(irRows[i])) raw.ir = { ...(isPlainObject(raw.ir) ? raw.ir : {}), ...irRows[i] };
    if (raw.tierCounts === undefined && raw.tiers === undefined && tierSource !== null) {
      if (Array.isArray(tierSource)) {
        if (tierSource[i] !== undefined) raw.tierCounts = tierSource[i];
      } else if (isPlainObject(tierSource)) {
        raw.tierCounts = tierSource;
      }
    }
    normalizedFrames.push(normalizeFrame(raw, { index: i, extraFields: options.extraFields }));
  }

  const fields = Array.isArray(options.fields) && options.fields.length > 0
    ? options.fields.slice()
    : CANONICAL_METRIC_FIELDS.slice();
  const aggregate = aggregateNormalizedFrames(normalizedFrames, fields);

  const reportExtensions = {};
  if (isPlainObject(container.extensions)) Object.assign(reportExtensions, container.extensions);
  if (isPlainObject(container.extra)) Object.assign(reportExtensions, container.extra);

  const report = {
    irMetricsSchemaVersion: IR_METRICS_SCHEMA_VERSION,
    adapterVersion: METRICS_ADAPTER_VERSION,
    source: options.source ?? container.source ?? 'audit-harness',
    tag: options.tag ?? container.tag ?? container.segment ?? null,
    sampleCount: normalizedFrames.length,
    fields: aggregate.fields,
    metrics: aggregate.metrics,
    tierCounts: aggregate.tierCounts,
    tierCountsByNumber: aggregate.tierCountsByNumber,
    frames: normalizedFrames,
    windowValid: container.windowValid ?? null,
    window: container.window ?? null,
    env: container.env ?? null,
    extensions: reportExtensions,
  };
  // outerMeta/exclusiveWindow 仅在输入显式提供时透传：绝不在缺省时写入 null，
  // 否则 perf-gate 会把「属性存在但为 null」当成已提供的外层证据而失败关闭。
  if (Object.prototype.hasOwnProperty.call(container, 'outerMeta') && container.outerMeta !== undefined) {
    report.outerMeta = container.outerMeta;
  }
  if (Object.prototype.hasOwnProperty.call(container, 'exclusiveWindow') && container.exclusiveWindow !== undefined) {
    report.exclusiveWindow = container.exclusiveWindow;
  }
  return report;
}

/** buildReportMetrics 的等价别名（便于调用方按“适配器”命名使用）。 */
export const adaptMetrics = buildReportMetrics;
