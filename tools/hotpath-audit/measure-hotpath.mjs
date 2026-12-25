import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PerformanceObserver } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF_PATH = fileURLToPath(import.meta.url);
export const TOOL_DIR = path.dirname(SELF_PATH);
export const AUDIT_ROOT = path.resolve(TOOL_DIR, '..', '..');

export const DEFAULT_MEASURE_OPTIONS = Object.freeze({
  iterations: 20000,
  warmupBatches: 5,
  batches: 15,
  semiSpaceSizeMb: 16,
  maxOldSpaceSizeMb: 1024,
});

export const RESULT_MARKER = '__HOTPATH_BENCH_RESULT__';

function toAuditUrl(relPath, auditRoot = AUDIT_ROOT) {
  return pathToFileURL(path.resolve(auditRoot, relPath)).href;
}

export function buildDefaultBenchmarks(auditRoot = AUDIT_ROOT) {
  const root = path.resolve(auditRoot);
  return [
    {
      id: 'ir-container-view-f32',
      name: 'viewF32',
      qualifiedName: 'IrContainer.viewF32',
      modulePath: 'src/ir/container.mjs',
      category: 'ir-package',
      hotPathRole: 'L1/L2 槽位读取 IR 二进制段 TypedArray 视图',
      async setup() {
        const { buildContainer, openContainer } = await import(toAuditUrl('src/ir/container.mjs', root));
        const data = new Float32Array(256);
        for (let i = 0; i < data.length; i++) data[i] = i * 0.5;
        const container = openContainer(buildContainer([{ sectionType: 1, data }]));
        return {
          fn: () => container.viewF32(0),
          note: '每次对 section 0（1024B Float32Array）调用 viewF32(0)，测量返回视图成本',
        };
      },
    },
    {
      id: 'bytes-encode-varint5',
      name: 'encodeVarint5',
      modulePath: 'src/ir/bytes.mjs',
      category: 'ir-lk2-codec',
      hotPathRole: 'LK2 定长 5B varint 编码（槽位/patch 打包）',
      async setup() {
        const { encodeVarint5 } = await import(toAuditUrl('src/ir/bytes.mjs', root));
        return {
          fn: (i) => encodeVarint5((i & 0xffff) + 128),
          note: '输入 128..65663 非单字节 varint，输出固定 5B Uint8Array',
        };
      },
    },
    {
      id: 'bytes-read-varint5',
      name: 'readVarint5',
      modulePath: 'src/ir/bytes.mjs',
      category: 'ir-lk2-codec',
      hotPathRole: 'LK2 定长 5B varint 读取（帧解码）',
      async setup() {
        const { encodeVarint5 } = await import(toAuditUrl('src/ir/bytes.mjs', root));
        const buf = new Uint8Array(8192);
        const sample = encodeVarint5(300);
        for (let off = 0; off < 8192 - 5; off += 8) buf.set(sample, off);
        const { readVarint5 } = await import(toAuditUrl('src/ir/bytes.mjs', root));
        return {
          fn: (i) => readVarint5(buf, (i & 511) * 8),
          note: '输入预填充 varint(300) 的缓冲区，按 8B 对齐偏移读取',
        };
      },
    },
    {
      id: 'lk2-text-bundle-content-key',
      name: 'textBundleContentKey',
      modulePath: 'src/lk2/frame.mjs',
      category: 'text-bundle-lk2',
      hotPathRole: 'TextBundle 内容寻址 key（_internTextBundle / 增量文本去重）',
      async setup() {
        const { textBundleContentKey } = await import(toAuditUrl('src/lk2/frame.mjs', root));
        const bundle = { text: 'HP 128', textMetrics: { ascent: 12, descent: 3, lineHeight: 16 } };
        return {
          fn: () => textBundleContentKey(bundle),
          note: '固定小 TextBundle，真实调用 normalizeTextBundle + JSON.stringify',
        };
      },
    },
    {
      id: 'field-mapper-parse-length-px',
      name: 'parseLengthPx',
      modulePath: 'src/field-mapper/values.mjs',
      category: 'field-mapper',
      hotPathRole: '字段映射 CSS 长度解析（px 数值转换）',
      async setup() {
        const { parseLengthPx } = await import(toAuditUrl('src/field-mapper/values.mjs', root));
        const ctx = {};
        return {
          fn: (i) => parseLengthPx(`${(i & 63) + 0.5}px`, ctx, {}),
          note: '输入 "N.5px"（随迭代微变的短字符串），ctx 复用，不传额外 opts 对象以测常见纯调用形态',
        };
      },
    },
    {
      id: 'text-l1-pen-run',
      name: 'penRun',
      modulePath: 'src/text-l1/pen-run.mjs',
      category: 'text-l1',
      hotPathRole: 'L1 定宽文本 pen 位置与 advance 计算',
      async setup() {
        const { penRun } = await import(toAuditUrl('src/text-l1/pen-run.mjs', root));
        const advancesRef = new Float64Array(128).fill(8);
        const spec = {
          text: 'HP 128',
          advancesRef,
          fixedWidth: 120,
          availWidth: 120,
          intrinsicWidthIsolation: true,
          lineHeight: 18,
        };
        return {
          fn: () => penRun(spec),
          note: '注入固定 Float64Array advance 桩（8px/字符），复用同一 spec（未传 out），文本 "HP 128"',
        };
      },
    },
    {
      id: 'text-l1-measure-slot-text',
      name: 'measureSlotText',
      modulePath: 'src/text-l1/pen-run.mjs',
      category: 'text-l1',
      hotPathRole: 'L1 文本槽更新前度量与 tier 判定',
      async setup() {
        const { measureSlotText } = await import(toAuditUrl('src/text-l1/pen-run.mjs', root));
        const advancesRef = new Float64Array(128).fill(8);
        const slotSpec = {
          fontKeyId: 0,
          advancesRef,
          fixedWidth: 120,
          availWidth: 120,
          intrinsicWidthIsolation: true,
          lineHeight: 18,
          textAlign: 'left',
        };
        const deps = {};
        return {
          fn: (i) => measureSlotText(slotSpec, (i & 1) === 0 ? 'HP 128' : 'HP 129', deps),
          note: '固定 slotSpec/deps 与固定 advance 桩，文本在等宽 "HP 128"/"HP 129" 间交替（避免纯同值缓存）',
        };
      },
    },
    {
      id: 'ir-apply-slot-ops',
      name: 'applySlotOps',
      modulePath: 'src/ir/slots.mjs',
      category: 'runtime-slot-update',
      hotPathRole: 'L1 定宽槽 opcode 原位写入与脏区间记录',
      async setup() {
        const { applySlotOps, SET_F32, SET_U32 } = await import(toAuditUrl('src/ir/slots.mjs', root));
        const target = { f32: new Float32Array(64), u32: new Uint32Array(64), poolByteOffset: 0 };
        const ops = [[SET_F32, 0, 12.5], [SET_U32, 0, 7]];
        const dirty = [];
        return {
          fn: () => {
            dirty.length = 0;
            return applySlotOps(target, ops, dirty);
          },
          note: '预分配 f32/u32 视图与 dirty 数组（每批清 length），写入 2 条定宽槽 op',
        };
      },
    },
    {
      id: 'reconcile-coalesce-writes',
      name: 'coalesceWrites',
      modulePath: 'src/reconcile/reconcile.mjs',
      category: 'reconcile',
      hotPathRole: '同帧 DOM 写队列按容器去重合并（小规模）',
      async setup() {
        const { coalesceWrites } = await import(toAuditUrl('src/reconcile/reconcile.mjs', root));
        const queued = [
          { container: 'hudHp', write: { kind: 'text', value: '120' } },
          { container: 'hudMp', write: { kind: 'text', value: '50' } },
          { container: 'hudHp', write: { kind: 'text', value: '119' } },
        ];
        return {
          fn: () => coalesceWrites(queued),
          note: '3 条排队写（2 个容器、1 次同帧覆盖），复用输入数组',
        };
      },
    },
    {
      id: 'reconcile-plan-small-slot',
      name: 'planReconcile',
      modulePath: 'src/reconcile/reconcile.mjs',
      category: 'reconcile',
      hotPathRole: '小规模组件 reconcile 单槽文本更新规划',
      async setup() {
        const { planReconcile } = await import(toAuditUrl('src/reconcile/reconcile.mjs', root));
        const { parseTemplate } = await import(toAuditUrl('src/reconcile/skeleton.mjs', root));
        const tpl = parseTemplate('<div class="hud">HP: <span>${hp}</span></div>');
        let tree = planReconcile(null, tpl, { hp: '100' }).tree;
        let counter = 0;
        return {
          fn: () => {
            counter = (counter + 1) % 90;
            const res = planReconcile(tree, tpl, { hp: String(100 + counter) });
            tree = res.tree;
            return res;
          },
          note: '3 节点 HUD 模板预 parseTemplate 复用，每步更新 <span> 数字文本并推进 tree，模拟连续 L1/小 L3 文本变更',
        };
      },
    },
  ];
}

export function percentile(sortedValues, p) {
  if (!Array.isArray(sortedValues)) throw new TypeError('percentile: values must be an array');
  if (sortedValues.length === 0) throw new TypeError('percentile: cannot compute a percentile of an empty sample set');
  if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) throw new RangeError(`percentile: p must be a finite number in [0, 1], got ${p}`);
  for (let i = 0; i < sortedValues.length; i += 1) {
    const v = sortedValues[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new TypeError(`percentile: sample ${i} is not a finite number: ${v}`);
    if (i > 0 && v < sortedValues[i - 1]) throw new TypeError('percentile: values must be sorted ascending');
  }
  const n = sortedValues.length;
  if (n === 1) return sortedValues[0];
  const pos = (n - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sortedValues[lo];
  return sortedValues[lo] + (sortedValues[hi] - sortedValues[lo]) * (pos - lo);
}

export function validateMeasureOptions(options = {}) {
  const iterations = Math.floor(options.iterations ?? DEFAULT_MEASURE_OPTIONS.iterations);
  const warmupBatches = Math.floor(options.warmupBatches ?? DEFAULT_MEASURE_OPTIONS.warmupBatches);
  const batches = Math.floor(options.batches ?? DEFAULT_MEASURE_OPTIONS.batches);
  if (!Number.isFinite(iterations) || iterations < 1) throw new RangeError(`iterations must be a finite integer >= 1, got ${options.iterations}`);
  if (!Number.isFinite(warmupBatches) || warmupBatches < 0) throw new RangeError(`warmupBatches must be a finite integer >= 0, got ${options.warmupBatches}`);
  if (!Number.isFinite(batches) || batches < 3) throw new RangeError(`batches must be a finite integer >= 3, got ${options.batches}`);
  return { iterations, warmupBatches, batches };
}

export function validateMemoryOptions(options = {}) {
  const semiSpaceSizeMb = Number(options.semiSpaceSizeMb ?? DEFAULT_MEASURE_OPTIONS.semiSpaceSizeMb);
  const maxOldSpaceSizeMb = Number(options.maxOldSpaceSizeMb ?? DEFAULT_MEASURE_OPTIONS.maxOldSpaceSizeMb);
  if (!Number.isFinite(semiSpaceSizeMb) || semiSpaceSizeMb <= 0) throw new RangeError(`semiSpaceSizeMb must be a positive finite number, got ${options.semiSpaceSizeMb}`);
  if (!Number.isFinite(maxOldSpaceSizeMb) || maxOldSpaceSizeMb <= 0) throw new RangeError(`maxOldSpaceSizeMb must be a positive finite number, got ${options.maxOldSpaceSizeMb}`);
  return { semiSpaceSizeMb, maxOldSpaceSizeMb };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return percentile(sorted, 0.5);
}

function summaryOf(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    median: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    min: sorted.length ? sorted[0] : 0,
    max: sorted.length ? sorted[sorted.length - 1] : 0,
    samples: samples.slice(),
  };
}

export function makeFullGcCleaner(globalObj = globalThis) {
  const gcFn = globalObj.gc;
  return function fullClean() {
    if (typeof gcFn !== 'function') return false;
    try {
      gcFn.call(globalObj);
      gcFn.call(globalObj, { type: 'minor', execution: 'sync' });
      gcFn.call(globalObj);
    } catch {
      gcFn.call(globalObj);
    }
    return true;
  };
}

let measureHotpathActive = false;

export async function measureHotpath(target, options = {}) {
  const fn = typeof target === 'function' ? target : target && target.fn;
  if (typeof fn !== 'function') throw new TypeError('measureHotpath: target must be a function or { fn }');
  if (measureHotpathActive) throw new Error('measureHotpath: concurrent invocations are not supported (the global JSON.stringify hook would be clobbered)');
  const name = options.name || (typeof target === 'object' && target.name) || fn.name || '<anonymous>';
  const { iterations, warmupBatches, batches } = validateMeasureOptions(options);
  measureHotpathActive = true;
  const globalObj = options.globalObject || globalThis;
  const jsonRef = globalObj.JSON;
  const origStringify = jsonRef.stringify;
  const hasGc = typeof globalObj.gc === 'function';
  const clean = makeFullGcCleaner(globalObj);

  const gcLog = [];
  let gcObserver = null;
  try {
    gcObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        gcLog.push({ start: entry.startTime, end: entry.startTime + entry.duration, duration: entry.duration });
      }
    });
    gcObserver.observe({ type: 'gc' });
  } catch {
    gcObserver = null;
  }

  let sink = 0;
  const sinkBox = { v: null };
  const absorb = (value) => {
    if (typeof value === 'number') sink = (sink + value) % 1e9;
    else if (value && typeof value.byteLength === 'number') sink = (sink + value.byteLength) % 1e9;
    else sinkBox.v = value;
  };

  const heapSamplesB = [];
  const heapSamplesRawDelta = [];
  const heapPhaseGcOverlaps = [];

  try {
    for (let w = 0; w < warmupBatches; w++) {
      for (let i = 0; i < iterations; i++) absorb(fn(i));
      clean();
    }

    for (let b = 0; b < batches; b++) {
      clean();
      await yieldToMacrotask();
      gcLog.length = 0;
      const t0 = performance.now();
      const h0 = globalObj.process.memoryUsage().heapUsed;
      for (let i = 0; i < iterations; i++) absorb(fn(i));
      const h1 = globalObj.process.memoryUsage().heapUsed;
      const tEnd = performance.now();
      await yieldToMacrotask();
      const inBatchGcMs = sumGcOverlapMs(gcLog, t0, tEnd);
      heapSamplesB.push((h1 - h0) / iterations);
      heapSamplesRawDelta.push(h1 - h0);
      heapPhaseGcOverlaps.push(inBatchGcMs);
    }

    const timingNs = [];
    const timingExGcNs = [];
    const timingGcMs = [];
    let warmupExtraBatches = 0;

    for (let w = 0; w < warmupBatches; w++) {
      for (let i = 0; i < iterations; i++) absorb(fn(i));
      await yieldToMacrotask();
      gcLog.length = 0;
    }

    let prevAvg = null;
    let stableStreak = 0;
    for (let s = 0; s < 40; s++) {
      const probeTimes = [];
      for (let p = 0; p < 3; p++) {
        const t0 = performance.now();
        for (let i = 0; i < iterations; i++) absorb(fn(i));
        const t1 = performance.now();
        probeTimes.push(t1 - t0);
        await yieldToMacrotask();
        gcLog.length = 0;
      }
      const avg = (probeTimes[0] + probeTimes[1] + probeTimes[2]) / 3;
      warmupExtraBatches += 3;
      if (prevAvg !== null && prevAvg > 0) {
        const rel = Math.abs(avg - prevAvg) / prevAvg;
        if (rel < 0.12) {
          stableStreak += 1;
          if (stableStreak >= 2) break;
        } else {
          stableStreak = 0;
        }
      }
      prevAvg = avg;
    }

    for (let b = 0; b < batches; b++) {
      gcLog.length = 0;
      const t0 = performance.now();
      for (let i = 0; i < iterations; i++) absorb(fn(i));
      const t1 = performance.now();
      const rawMs = t1 - t0;
      await yieldToMacrotask();
      const gcMs = sumGcOverlapMs(gcLog, t0, t1);
      timingNs.push((rawMs * 1e6) / iterations);
      timingExGcNs.push((Math.max(0, rawMs - gcMs) * 1e6) / iterations);
      timingGcMs.push(gcMs);
    }

    let jsonCallsTotal = 0;
    const jsonCallsPerOpBatches = [];
    for (let w = 0; w < Math.min(2, warmupBatches); w++) {
      for (let i = 0; i < Math.min(iterations, 2000); i++) fn(i);
    }
    let callsInBatch = 0;
    const countingStringify = function (value, replacer, space) {
      callsInBatch += 1;
      return origStringify.call(this, value, replacer, space);
    };

    try {
      jsonRef.stringify = countingStringify;
      for (let b = 0; b < batches; b++) {
        callsInBatch = 0;
        for (let i = 0; i < iterations; i++) absorb(fn(i));
        jsonCallsTotal += callsInBatch;
        jsonCallsPerOpBatches.push(callsInBatch / iterations);
      }
    } finally {
      jsonRef.stringify = origStringify;
    }

    const jsonHookRestored = jsonRef.stringify === origStringify;
    const heapSummary = summaryOf(heapSamplesB);
    const nsSummary = summaryOf(timingNs);
    const nsExGcSummary = summaryOf(timingExGcNs);

    return {
      name,
      iterations,
      warmupBatches,
      batches,
      warmupExtraSettleBatches: warmupExtraBatches,
      exposeGcAvailable: hasGc,
      heapBytesPerOp: heapSummary,
      heapBytesPerKiloOps: {
        median: heapSummary.median * 1000,
        p95: heapSummary.p95 * 1000,
      },
      heapDeltaBytesPerSample: heapSamplesRawDelta,
      heapPhaseInBatchGcMsSamples: heapPhaseGcOverlaps,
      nsPerOp: nsSummary,
      nsPerOpExcludingGc: nsExGcSummary,
      timingPhaseBatchGcMsSamples: timingGcMs,
      jsonStringifyCallsTotal: jsonCallsTotal,
      jsonStringifyCallsPerOp: jsonCallsTotal / (iterations * batches),
      jsonStringifyPerOpSamples: jsonCallsPerOpBatches,
      callsJsonStringify: jsonCallsTotal > 0,
      jsonHookRestored,
      sinkGuard: sink + (sinkBox.v === undefined ? 0 : 0),
    };
  } finally {
    jsonRef.stringify = origStringify;
    if (gcObserver) gcObserver.disconnect();
    measureHotpathActive = false;
  }
}

function yieldToMacrotask() {
  return new Promise((resolve) => setImmediate(resolve));
}

function sumGcOverlapMs(gcLog, t0, t1) {
  let total = 0;
  for (const g of gcLog) {
    if (g.end > t0 && g.start < t1) {
      total += Math.max(0, Math.min(t1, g.end) - Math.max(t0, g.start));
    }
  }
  return total;
}

export function buildSupplementaryProbes(auditRoot = AUDIT_ROOT) {
  const root = path.resolve(auditRoot);
  return [
    {
      id: 'supp-ir-read-u32',
      name: 'readU32',
      modulePath: 'src/ir/bytes.mjs',
      category: 'supplementary-control',
      hotPathRole: '附加对照：观察 dataViewOf 每次 new DataView 的成本',
      async setup() {
        const { readU32 } = await import(toAuditUrl('src/ir/bytes.mjs', root));
        const buf = new Uint8Array(8192);
        return {
          fn: (i) => readU32(buf, (i & 511) * 4),
          note: '附加对照探针（不计入 10 个主基准表）：固定 Uint8Array 上 readU32 读对齐 u32',
        };
      },
    },
    {
      id: 'supp-pen-run-reuse-out',
      name: 'penRun (caller-provided out)',
      modulePath: 'src/text-l1/pen-run.mjs',
      category: 'supplementary-control',
      hotPathRole: '附加对照：验证仅传 penRun 的 out 复用缓冲后还剩多少分配',
      async setup() {
        const { penRun } = await import(toAuditUrl('src/text-l1/pen-run.mjs', root));
        const advancesRef = new Float64Array(128).fill(8);
        const out = { codePoints: new Uint32Array(64), x: new Float32Array(64), widths: new Float32Array(64) };
        const spec = {
          text: 'HP 128',
          advancesRef,
          fixedWidth: 120,
          availWidth: 120,
          intrinsicWidthIsolation: true,
          lineHeight: 18,
          out,
        };
        return {
          fn: () => penRun(spec),
          note: '附加对照探针（不计入 10 个主基准表）：同 penRun 主基准但显式传入预分配 out',
        };
      },
    },
  ];
}

export async function runWorkerSuite(options = {}) {
  const auditRoot = path.resolve(options.auditRoot || AUDIT_ROOT);
  const { semiSpaceSizeMb: semiSpaceMb, maxOldSpaceSizeMb: maxOldSpaceMb } = validateMemoryOptions(options);
  validateMeasureOptions(options);
  const list = options.benchmarks || buildDefaultBenchmarks(auditRoot);
  const runOne = async (bench) => {
    const prepared = await bench.setup();
    const m = await measureHotpath(prepared.fn, {
      name: bench.name,
      iterations: options.iterations ?? prepared.iterations ?? DEFAULT_MEASURE_OPTIONS.iterations,
      warmupBatches: options.warmupBatches ?? DEFAULT_MEASURE_OPTIONS.warmupBatches,
      batches: options.batches ?? DEFAULT_MEASURE_OPTIONS.batches,
    });
    return {
      id: bench.id || bench.name,
      name: bench.name,
      qualifiedName: bench.qualifiedName || bench.name,
      modulePath: bench.modulePath || null,
      category: bench.category || 'custom',
      hotPathRole: bench.hotPathRole || '',
      inputNote: prepared.note || '',
      ...m,
    };
  };

  const results = [];
  for (const bench of list) results.push(await runOne(bench));

  const supplementaryProbes = [];
  if (options.includeSupplementary !== false) {
    for (const bench of buildSupplementaryProbes(auditRoot)) supplementaryProbes.push(await runOne(bench));
  }

  return {
    schemaVersion: 1,
    kind: 'hotpath-benchmark',
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuModel: os.cpus()[0] ? os.cpus()[0].model : 'unknown',
      cpuCount: os.cpus().length,
      execArgv: process.execArgv.slice(),
      exposeGc: typeof globalThis.gc === 'function',
      semiSpaceSizeMb: semiSpaceMb,
      maxOldSpaceSizeMb: maxOldSpaceMb,
      loadavg: options.includeLoadavg ? os.loadavg() : undefined,
    },
    supplementaryProbes,
    methodology: {
      heapChannel: `每批开始前执行 global.gc()（辅配 minor+major 清理降低 nursery 死对象残留）；B=20000 次迭代/批，预热 5 批，正式 15 批；heapBytesPerOp = (批后 heapUsed - 批前 heapUsed) / B（即单次操作均摊堆净增长字节数，批内若发生 Scavenge 回收短命对象会降低该净差），取 15 批中位数与 p95（线性插值）；另附 heapBytesPerKiloOps = heapBytesPerOp × 1000（对应「每千次操作堆增长字节数」口径，避免名称歧义）。worker 默认使用 --max-semi-space-size=${semiSpaceMb} --min-semi-space-size=${semiSpaceMb} 与 --max-old-space-size=${maxOldSpaceMb}（小 nursery + 有界老生代上限，避免 128MB 半空间下老生代膨胀触发 OOM）。`,
      timingChannel: 'performance.now() 对整批 B=20000 次同步调用计时后摊薄为 ns/op，避免单次调用 <0.1ms 被量化噪声吞掉。批间不做 global.gc()（避免清空 V8 优化代码/内联缓存导致重新 JIT 开销计入计时），批间用 setImmediate 让出 macrotask 以便事件循环与 GC 回调在自然检查点执行且避免 setTimeout(0) 定时器钳制噪声；先跑 5 个预热批，再做最多 120 批稳定性收敛批（连续 3 批均值变化 <12% 即停），随后取 15 个正式批的中位数与 p95。nsPerOpExcludingGc 为从 performance.now 差值中扣除批内 PerformanceObserver GC 区间重叠时长后的参考值。',
      noiseAndValidityCaveat: '这是测量方法口径而非正式硬门：Node/V8 进程内 wall-clock 计时受 GC（Scavenge/Mark-Compact）、OS 调度与宿主机负载影响；非 Chrome 浏览器帧路径、非持 chrome.lock 独占计时窗。阈值（如自设预算 0.05ms = 50,000ns/op）仅为本工具自设参考预算，绝不冒充 docs/06 的 M1 硬门。',
      jsonStringifyChannel: 'JSON.stringify 计数在独立观测通道进行（不污染主计时通道）：临时把 globalThis.JSON.stringify 换成固定 3 参转发包装函数累加调用次数，跑 15 批 × B 次 op 后立即恢复原引用并校验 jsonHookRestored=true。包装函数不用 rest 参数以避免每次新建 args 数组。',
      percentileMethod: 'sorted[lo] + (sorted[hi] - sorted[lo]) * frac，位置 pos = (n - 1) * p。',
    },
    selfBudgets: {
      referenceNsPerOpBudget: 50000,
      referenceNsPerOpBudgetLabel: '工具自设参考预算 0.05ms/op（50,000 ns/op），仅用于对照展示，不是 docs/06 正式硬门判定；heapBytesPerOp 另给 0 B/op 零分配理想目标。',
      referenceHeapBytesPerOpGoal: 0,
    },
    benchmarks: results,
  };
}

function buildChildExecFlags(options = {}) {
  const { semiSpaceSizeMb: semiMb, maxOldSpaceSizeMb: oldMb } = validateMemoryOptions(options);
  const flags = [
    '--expose-gc',
    `--max-semi-space-size=${semiMb}`,
    `--min-semi-space-size=${semiMb}`,
  ];
  flags.push(`--max-old-space-size=${oldMb}`);
  return flags;
}

export function runBenchmarkSuite(options = {}) {
  validateMemoryOptions(options);
  validateMeasureOptions(options);
  if (options.benchmarks !== undefined && !options.runInProcess) {
    throw new Error('runBenchmarkSuite: options.benchmarks cannot cross into the child process (functions/setup are not serializable); pass runInProcess: true to run function benchmarks in-process, or use benchmarksFile for serializable definitions');
  }
  const needGc = typeof globalThis.gc !== 'function' || options.forceChildProcess !== false;
  if (options.runInProcess || (!needGc && process.argv.includes('--worker'))) {
    return runWorkerSuite(options);
  }
  const scriptPath = options.selfPath || SELF_PATH;
  const execFlags = buildChildExecFlags(options);
  const childArgs = [
    ...execFlags,
    scriptPath,
    '--worker',
  ];
  if (options.auditRoot) childArgs.push('--audit-root', path.resolve(options.auditRoot));
  if (options.iterations) childArgs.push('--iterations', String(options.iterations));
  if (options.warmupBatches !== undefined) childArgs.push('--warmup-batches', String(options.warmupBatches));
  if (options.batches) childArgs.push('--batches', String(options.batches));
  if (options.benchmarksFile) childArgs.push('--benchmarks-json-file', path.resolve(options.benchmarksFile));

  const proc = spawnSync(process.execPath, childArgs, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeoutMs || 180000,
    env: { ...process.env },
  });
  if (proc.error) throw proc.error;
  if (proc.status !== 0) {
    throw new Error(`hotpath benchmark child exited with code ${proc.status}: ${(proc.stderr || '').slice(-2000)}`);
  }
  const markerIdx = (proc.stdout || '').lastIndexOf(RESULT_MARKER);
  const jsonText = markerIdx !== -1 ? proc.stdout.slice(markerIdx + RESULT_MARKER.length).trim() : (proc.stdout || '').trim();
  const parsed = JSON.parse(jsonText);
  const relScript = path.relative(AUDIT_ROOT, path.resolve(scriptPath)).replace(/\\/g, '/');
  const displayArgs = [...execFlags, relScript, '--worker'];
  if (options.iterations) displayArgs.push('--iterations', String(options.iterations));
  if (options.warmupBatches !== undefined) displayArgs.push('--warmup-batches', String(options.warmupBatches));
  if (options.batches) displayArgs.push('--batches', String(options.batches));
  parsed.outerSpawn = {
    usedChildProcess: true,
    childArgs: displayArgs,
  };
  return Promise.resolve(parsed);
}

function parseCliArgs(argv) {
  const opts = { worker: false, help: false, out: null, auditRoot: undefined, iterations: undefined, warmupBatches: undefined, batches: undefined, benchmarksJsonFile: undefined };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') { opts.help = true; continue; }
    if (raw === '--worker') { opts.worker = true; continue; }
    const eq = raw.indexOf('=');
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);
    const val = () => {
      if (inline !== undefined) return inline;
      i += 1;
      return argv[i];
    };
    if (flag === '--out') opts.out = path.resolve(val());
    else if (flag === '--audit-root') opts.auditRoot = path.resolve(val());
    else if (flag === '--iterations') opts.iterations = Number(val());
    else if (flag === '--warmup-batches') opts.warmupBatches = Number(val());
    else if (flag === '--batches') opts.batches = Number(val());
    else if (flag === '--benchmarks-json-file') opts.benchmarksJsonFile = val();
    else throw new Error(`Unknown option: ${flag}`);
  }
  return opts;
}

async function loadCustomBenchmarks(filePath) {
  if (!filePath) return undefined;
  const mod = await import(pathToFileURL(filePath).href);
  const list = mod.default || mod.benchmarks;
  if (!Array.isArray(list)) throw new Error(`Custom benchmarks module must export array: ${filePath}`);
  return list;
}

if (path.resolve(process.argv[1] || '') === path.resolve(SELF_PATH)) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write('Usage: node tools/hotpath-audit/measure-hotpath.mjs [--out results.json] [--iterations 20000] [--batches 15] [--warmup-batches 5]\n');
  } else if (opts.worker) {
    const custom = await loadCustomBenchmarks(opts.benchmarksJsonFile);
    const result = await runWorkerSuite({
      auditRoot: opts.auditRoot,
      iterations: opts.iterations,
      warmupBatches: opts.warmupBatches,
      batches: opts.batches,
      benchmarks: custom,
    });
    process.stdout.write(RESULT_MARKER + JSON.stringify(result) + '\n');
  } else {
    const custom = opts.benchmarksJsonFile ? await loadCustomBenchmarks(opts.benchmarksJsonFile) : undefined;
    let result;
    if (custom) {
      result = await runInProcessWithGc(opts, custom);
    } else {
      result = await runBenchmarkSuite({
        auditRoot: opts.auditRoot,
        iterations: opts.iterations,
        warmupBatches: opts.warmupBatches,
        batches: opts.batches,
      });
    }
    const text = JSON.stringify(result, null, 2) + '\n';
    if (opts.out) {
      fs.mkdirSync(path.dirname(opts.out), { recursive: true });
      fs.writeFileSync(opts.out, text, 'utf8');
      process.stderr.write(`Wrote benchmark results to ${opts.out} (${result.benchmarks.length} benchmarks)\n`);
    } else {
      process.stdout.write(text);
    }
  }
}

async function runInProcessWithGc(opts, custom) {
  const childScript = `
    import { pathToFileURL } from 'node:url';
    const m = await import(${JSON.stringify(pathToFileURL(SELF_PATH).href)});
    const custom = (await import(pathToFileURL(${JSON.stringify(opts.benchmarksJsonFile)}).href)).default;
    const r = await m.runWorkerSuite({ iterations: ${opts.iterations || 20000}, batches: ${opts.batches || 15}, warmupBatches: ${opts.warmupBatches ?? 5}, semiSpaceSizeMb: ${opts.semiSpaceSizeMb ?? DEFAULT_MEASURE_OPTIONS.semiSpaceSizeMb}, maxOldSpaceSizeMb: ${opts.maxOldSpaceSizeMb ?? DEFAULT_MEASURE_OPTIONS.maxOldSpaceSizeMb}, benchmarks: custom });
    process.stdout.write(${JSON.stringify(RESULT_MARKER)} + JSON.stringify(r));
  `;
  const tmpFile = path.join(os.tmpdir(), `hotpath-bench-runner-${process.pid}.mjs`);
  fs.writeFileSync(tmpFile, childScript, 'utf8');
  try {
    const proc = spawnSync(process.execPath, [
      ...buildChildExecFlags(opts),
      tmpFile,
    ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (proc.status !== 0) throw new Error(proc.stderr);
    const idx = proc.stdout.lastIndexOf(RESULT_MARKER);
    return JSON.parse(proc.stdout.slice(idx + RESULT_MARKER.length));
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}
