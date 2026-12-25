/**
 * M1 运行指标与预算硬门裁决器（docs/06 §2.1、§2.3、§5、§7.2，纯 JS browser-safe）。
 *
 * 核心纪律：失败关闭（fail-closed），输入仅为测量 JSON，不启动浏览器。
 * - 绝不用 JS 隐式转换（null <= 20、"" <= 20、"15" <= 20）放行：
 *   所有数值门先做 typeof v === 'number' && Number.isFinite(v) 与非负检查。
 * - 缺失（undefined / null / 空统计）一律 status='fail'、reason='missing'（计入 missingCount）。
 * - windowValid !== true 或 exclusiveWindow !== true 时，性能计时类门 status='not-measured'、
 *   reason='unverified-window'；overallPass / allPass 只有在全部适用门均为 pass（或 notApplicable）
 *   且至少一门 pass 时才为 true。
 * - 提供 outerMeta 原始证据时必须经 evaluateCleanWindow 现场复核，并与自报 windowValid /
 *   exclusiveWindow 取 AND（任一方 false 即 false）；options.requireExclusiveWindow === false
 *   绝不放宽计时硬门的独占窗要求。
 * - ink / inkMass 只有在 report.capabilities.textRendering === false 且明确声明
 *   textMode:'disabled' / notApplicable / 纯矢量无文本时才允许 notApplicable。
 */

import { evaluateCleanWindow } from './window-validator.mjs';

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ownProp(obj, key) {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
  return hasOwn(obj, key) ? obj[key] : undefined;
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    for (const key of Object.keys(obj)) deepFreeze(obj[key]);
    Object.freeze(obj);
  }
  return obj;
}

const hudL1Thresholds = deepFreeze({
  kernelStep: 0,
  measureText: 0,
  slotJsMs: 0.05,
});
const vsChromeThresholds = deepFreeze({
  paint: 0.005,
  blob: 16,
  inkMass: 0.15,
  ink: 0.5,
  paintMax: 0.005,
  blobMax: 16,
  inkMassMax: 0.15,
  inkMax: 0.5,
});
const irVsOldThresholds = deepFreeze({
  deltaGt4: 0,
  maxDelta: 2,
});
const glDrawThresholds = deepFreeze({
  battleNoBackdrop: 40,
  battleTwoBackdrops: 120,
  scrollPrebakedBackdrop: 45,
  scrollLiveBackdrop: 100,
});
const scrollDrawMsThresholds = deepFreeze({
  liveBackdrop: 2.2,
  prebakedBackdrop: 1.0,
});

/**
 * M1 官方硬门阈值（严格按 docs/06 §2.3，深冻结不可变）。
 */
export const M1_THRESHOLDS = deepFreeze({
  frameMs: 20,
  coldMountFrameMs: 20,
  slotJsMs: 0.05,
  box: 0.5,
  maxBoxDelta: 0.5,
  paintMax: 0.005,
  blobMax: 16,
  inkMassMax: 0.15,
  inkMax: 0.5,
  hudL1: hudL1Thresholds,
  vsChrome: vsChromeThresholds,
  irVsOld: irVsOldThresholds,
  glDraw: glDrawThresholds,
  glDrawLimits: glDrawThresholds,
  scrollDrawMsMean: scrollDrawMsThresholds,
  scrollDrawMs: scrollDrawMsThresholds,
});

export const M1_GATE_IDS = deepFreeze({
  coldMountFrameMs: 'cold-mount-frame-ms',
  hudL1KernelStep: 'hud-l1-kernel-step',
  hudL1MeasureText: 'hud-l1-measure-text',
  hudL1SlotJsMs: 'hud-l1-slot-js-ms',
  maxBoxDelta: 'box-max-delta',
  vsChromePaint: 'vs-chrome-paint',
  vsChromeBlob: 'vs-chrome-blob',
  vsChromeInkMass: 'vs-chrome-ink-mass',
  vsChromeInk: 'vs-chrome-ink',
  irVsOldDeltaGt4: 'ir-vs-old-delta-gt4',
  irVsOldMaxDelta: 'ir-vs-old-max-delta',
  glDrawBattleNoBackdrop: 'gl-draw-battle-no-backdrop',
  glDrawBattleTwoBackdrops: 'gl-draw-battle-two-backdrops',
  glDrawScrollPrebakedBackdrop: 'gl-draw-scroll-prebaked-backdrop',
  glDrawScrollLiveBackdrop: 'gl-draw-scroll-live-backdrop',
  scrollDrawMsLiveBackdrop: 'scroll-draw-ms-live-backdrop',
  scrollDrawMsPrebakedBackdrop: 'scroll-draw-ms-prebaked-backdrop',
});

const GATE_LABELS = {
  'cold-mount-frame-ms': '冷挂载峰值 frameMs (ms)',
  'hud-l1-kernel-step': 'HUD L1 kernel_step 次数',
  'hud-l1-measure-text': 'HUD L1 canvas measureText 次数',
  'hud-l1-slot-js-ms': 'HUD L1 单槽 JS 耗时 (ms)',
  'box-max-delta': '盒最大偏差 maxBoxDelta (px)',
  'vs-chrome-paint': '对 Chrome paint 色差占比',
  'vs-chrome-blob': '对 Chrome 最大连通块 blob',
  'vs-chrome-ink-mass': '对 Chrome inkMass 墨重比容差',
  'vs-chrome-ink': '对 Chrome ink 墨迹剖面位移',
  'ir-vs-old-delta-gt4': '内部 irVsOld delta>4 像素数',
  'ir-vs-old-max-delta': '内部 irVsOld maxDelta 最大灰阶差',
  'gl-draw-battle-no-backdrop': 'GL draw：对战无实时 backdrop',
  'gl-draw-battle-two-backdrops': 'GL draw：对战保留 2 个实时 backdrop',
  'gl-draw-scroll-prebaked-backdrop': 'GL draw：卡组滚动预烘 backdrop',
  'gl-draw-scroll-live-backdrop': 'GL draw：卡组滚动实时 backdrop',
  'scroll-draw-ms-live-backdrop': '滚动 drawMs 均值：实时 backdrop (ms)',
  'scroll-draw-ms-prebaked-backdrop': '滚动 drawMs 均值：预烘 backdrop (ms)',
};

function readPath(root, path) {
  const parts = path.split('.');
  let cur = root;
  for (const part of parts) {
    if (!isPlainObject(cur) && !Array.isArray(cur)) return undefined;
    if (!hasOwn(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function isStatsLike(obj) {
  if (!isPlainObject(obj)) return false;
  return hasOwn(obj, 'mean') || hasOwn(obj, 'p50') || hasOwn(obj, 'p95') || hasOwn(obj, 'max') || hasOwn(obj, 'validCount')
    || hasOwn(obj, 'nonFiniteCount') || hasOwn(obj, 'median');
}

function statsMetaProblem(stats) {
  if (!isPlainObject(stats)) return null;
  for (const key of ['nonFiniteCount', 'invalidCount']) {
    if (!hasOwn(stats, key) || stats[key] === undefined) continue;
    const v = stats[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || !Number.isInteger(v)) {
      return `stats ${key} 不是非负整数（${formatValue(v)}）`;
    }
    if (v > 0) {
      return key === 'nonFiniteCount' ? 'stats contains non-finite samples' : 'stats contains invalid samples';
    }
  }
  for (const key of ['count', 'validCount']) {
    if (!hasOwn(stats, key) || stats[key] === undefined) continue;
    const v = stats[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || !Number.isInteger(v)) {
      return `stats ${key} 不是非负整数（${formatValue(v)}）`;
    }
  }
  if (hasOwn(stats, 'samples') && stats.samples !== undefined) {
    if (!Array.isArray(stats.samples)) return 'stats.samples 不是数组';
    if (stats.samples.length === 0) return 'stats.samples 为空数组（拒绝空样本冒充统计）';
    for (let i = 0; i < stats.samples.length; i += 1) {
      const s = stats.samples[i];
      if (typeof s !== 'number' || !Number.isFinite(s)) {
        return `stats.samples[${i}] 不是有限数值（${formatValue(s)}）`;
      }
      if (s < 0) {
        return `stats.samples[${i}] 不能为负数（实测 ${s}）`;
      }
    }
  }
  if (hasOwn(stats, 'count') && stats.count === 0) return 'stats matched 0 samples';
  if (hasOwn(stats, 'validCount') && stats.validCount === 0) return 'stats validCount is 0';
  if (hasOwn(stats, 'count') && hasOwn(stats, 'validCount') && stats.count !== undefined && stats.validCount !== undefined && stats.validCount !== stats.count) {
    return `stats incomplete (validCount=${stats.validCount}, count=${stats.count})`;
  }
  return null;
}

function findInScenarioCollection(collection, names) {
  if (Array.isArray(collection)) {
    for (const entry of collection) {
      if (!isPlainObject(entry)) continue;
      const id = ownProp(entry, 'id') ?? ownProp(entry, 'scenario') ?? ownProp(entry, 'name') ?? ownProp(entry, 'key') ?? ownProp(entry, 'label');
      if (typeof id === 'string' && names.includes(id)) return entry;
    }
    return undefined;
  }
  if (isPlainObject(collection)) {
    for (const name of names) {
      if (hasOwn(collection, name)) return collection[name];
    }
  }
  return undefined;
}

function pickFromContainers(report, containers, keys) {
  for (const c of containers) {
    if (!isPlainObject(c)) continue;
    for (const k of keys) {
      if (hasOwn(c, k) && c[k] !== undefined) return c[k];
    }
  }
  return undefined;
}

function resolveCandidates(report, candidates) {
  for (const getter of candidates) {
    const out = getter(report);
    if (isPlainObject(out) && hasOwn(out, '__metricCandidate')) {
      if (out.value !== undefined) return { found: true, value: out.value, sourcePath: out.sourcePath || null };
      continue;
    }
    if (out !== undefined) return { found: true, value: out, sourcePath: null };
  }
  return { found: false, value: undefined, sourcePath: null };
}

function wrapCandidate(value, sourcePath) {
  if (value === undefined) return undefined;
  return { __metricCandidate: true, value, sourcePath };
}

function firstOwnPresent(raw, keys) {
  if (!isPlainObject(raw)) return { present: false, value: undefined, key: null };
  for (const key of keys) {
    if (hasOwn(raw, key) && raw[key] !== undefined) return { present: true, value: raw[key], key };
  }
  return { present: false, value: undefined, key: null };
}

function extractForDefinition(raw, def) {
  const statMode = def.statMode;
  if (statMode === 'max-only') {
    if (isPlainObject(raw)) {
      const problem = statsMetaProblem(raw);
      if (problem) return { values: [], measured: null, missingReason: null, problem };
      if (!hasOwn(raw, 'max') || raw.max === undefined || raw.max === null) {
        return { values: [], measured: null, missingReason: '统计对象缺少 max（峰值）字段，禁止回退 p99/p95/mean', problem: null };
      }
      return { values: [raw.max], measured: raw.max, missingReason: null, problem: null };
    }
    return { values: [raw], measured: raw, missingReason: null, problem: null };
  }

  if (statMode === 'median-and-max') {
    if (isPlainObject(raw)) {
      const problem = statsMetaProblem(raw);
      if (problem) return { values: [], measured: null, missingReason: null, problem };
      const med = firstOwnPresent(raw, ['median', 'p50']);
      if (!med.present || med.value === null) {
        return { values: [], measured: null, missingReason: '统计对象缺少 median/p50 字段', problem: null };
      }
      if (!hasOwn(raw, 'max') || raw.max === undefined || raw.max === null) {
        return { values: [], measured: med.value, missingReason: '统计对象缺少 max 字段（docs/06 §7.2 要求 median 与 max 同时 ≤0.05ms）', problem: null };
      }
      return { values: [med.value, raw.max], measured: med.value, maxValue: raw.max, missingReason: null, problem: null };
    }
    return { values: [raw], measured: raw, missingReason: null, problem: null };
  }

  if (statMode === 'box') {
    if (isPlainObject(raw)) {
      const extraProblems = [];
      const checkZeroCount = (val, label) => {
        if (val === undefined) return;
        if (Array.isArray(val)) {
          if (val.length > 0) extraProblems.push(`${label} 非空（${val.length} 项）`);
          return;
        }
        if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
          extraProblems.push(`${label} 不是非负有限数值（${formatValue(val)}）`);
          return;
        }
        if (val !== 0) extraProblems.push(`${label}=${val} > 0`);
      };
      checkZeroCount(ownProp(raw, 'rectDiffCount'), 'rectDiffCount');
      checkZeroCount(ownProp(raw, 'onlyReference'), 'onlyReference');
      checkZeroCount(ownProp(raw, 'onlyAdapted'), 'onlyAdapted');
      if (extraProblems.length > 0) {
        return { values: [], measured: null, missingReason: null, problem: extraProblems.join('；'), problemReason: 'box-mismatch' };
      }
      const statsProblem = statsMetaProblem(raw);
      if (statsProblem) return { values: [], measured: null, missingReason: null, problem: statsProblem };
      const found = firstOwnPresent(raw, ['maxBoxDelta', 'maxDelta', 'max', 'delta', 'value']);
      if (!found.present || found.value === null) {
        return { values: [], measured: null, missingReason: '盒对象缺少 maxBoxDelta/max 数值字段', problem: null };
      }
      return { values: [found.value], measured: found.value, missingReason: null, problem: null };
    }
    return { values: [raw], measured: raw, missingReason: null, problem: null };
  }

  if (!isPlainObject(raw)) {
    return { values: [raw], measured: raw, missingReason: null, problem: null };
  }

  const problem = statsMetaProblem(raw);
  if (problem) return { values: [], measured: null, missingReason: null, problem };

  const statNames = def.statNames || ['mean'];
  if (statMode === 'sum-and-max' || statNames[0] === 'sum') {
    const sumFound = firstOwnPresent(raw, ['sum']);
    const maxFound = firstOwnPresent(raw, ['max']);
    const values = [];
    if (sumFound.present) values.push(sumFound.value);
    if (maxFound.present) values.push(maxFound.value);
    if (values.length === 0) {
      return { values: [], measured: null, missingReason: '统计对象缺少 sum/max 计数', problem: null };
    }
    return { values, measured: values[0], missingReason: null, problem: null };
  }

  const found = firstOwnPresent(raw, statNames);
  if (!found.present) {
    return { values: [], measured: null, missingReason: `统计对象缺少必需字段 ${statNames.join('/')}`, problem: null };
  }
  return { values: [found.value], measured: found.value, missingReason: null, problem: null };
}

function toSafeString(value) {
  try {
    return String(value);
  } catch {
    try {
      return Object.prototype.toString.call(value);
    } catch {
      return '[unprintable]';
    }
  }
}

function formatValue(value) {
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (value === undefined) return 'undefined';
  try {
    const s = JSON.stringify(value);
    return typeof s === 'string' ? s : toSafeString(value);
  } catch {
    return toSafeString(value);
  }
}

function unwrapGlDrawValue(value) {
  if (value === undefined || value === null) return value;
  if (typeof value === 'number' || isStatsLike(value)) return value;
  if (isPlainObject(value)) {
    for (const key of ['glDrawCallsUi', 'drawCallsUi', 'glDrawCalls', 'drawCalls', 'uiDrawCalls', 'glDraw', 'value']) {
      if (hasOwn(value, key) && value[key] !== undefined) return value[key];
    }
  }
  return value;
}

function pickScenario(container, scenarioNames) {
  const hit = findInScenarioCollection(container, scenarioNames);
  if (hit === undefined) return undefined;
  return unwrapGlDrawValue(hit);
}

function glCandidates(report, scenarioNames, flatKeys, groupKeys) {
  return [
    ...flatKeys.map((key) => (r) => (isPlainObject(r) && hasOwn(r, key) ? unwrapGlDrawValue(r[key]) : undefined)),
    ...groupKeys.map((group) => (r) => (isPlainObject(ownProp(r, group)) ? pickScenario(ownProp(r, group), scenarioNames) : undefined)),
    (r) => {
      const groups = [
        ownProp(r, 'gl'),
        ownProp(r, 'glCounts'),
        ownProp(r, 'glDraw'),
        ownProp(r, 'glDrawCalls'),
        ownProp(r, 'glDrawCallsUi'),
        readPath(r, 'metrics.glDrawCallsUi'),
        ownProp(r, 'metrics'),
        readPath(r, 'capabilities.glDraw'),
      ];
      for (const g of groups) {
        const picked = isPlainObject(g) ? pickScenario(g, scenarioNames) : undefined;
        if (picked !== undefined) return picked;
      }
      return undefined;
    },
    (r) => {
      const entry = findInScenarioCollection(ownProp(r, 'scenarios'), scenarioNames)
        ?? findInScenarioCollection(ownProp(r, 'scenes'), scenarioNames)
        ?? findInScenarioCollection(ownProp(r, 'cases'), scenarioNames);
      if (!isPlainObject(entry)) return undefined;
      const raw = pickFromContainers(entry, [entry, ownProp(entry, 'gl'), ownProp(entry, 'glCounts'), ownProp(entry, 'metrics')], ['glDrawCallsUi', 'drawCallsUi', 'glDrawCalls', 'drawCalls', 'glDraw', 'drawCallsMean']);
      return unwrapGlDrawValue(raw);
    },
  ];
}

function isScrollSegmentContainer(container) {
  if (!isPlainObject(container)) return false;
  if (ownProp(container, 'isScrollSegment') === true || ownProp(container, 'sceneKind') === 'scroll') return true;
  const tags = ['segment', 'tag', 'scene', 'scenario', 'label', 'id', 'name'].map((k) => ownProp(container, k));
  return tags.some((t) => typeof t === 'string' && /scroll|滚动/i.test(t));
}

function findScenarioEntryByNames(collection, names) {
  if (Array.isArray(collection)) {
    for (const entry of collection) {
      if (!isPlainObject(entry)) continue;
      const id = ownProp(entry, 'id') ?? ownProp(entry, 'scenario') ?? ownProp(entry, 'name') ?? ownProp(entry, 'key') ?? ownProp(entry, 'label');
      if (typeof id === 'string' && names.includes(id)) return entry;
    }
    return undefined;
  }
  if (isPlainObject(collection)) {
    for (const name of names) {
      if (hasOwn(collection, name) && isPlainObject(collection[name])) return collection[name];
    }
  }
  return undefined;
}

function scrollDrawMsCandidates(r, modeKey, modeLabel) {
  const sceneKeys = modeKey === 'live'
    ? ['liveBackdrop', 'scroll-live-backdrop', 'scrollLive', 'scroll-live', 'scrollRealtimeBackdrop', 'live-backdrop']
    : ['prebakedBackdrop', 'scroll-prebaked-backdrop', 'scrollPrebaked', 'scroll-prebaked', 'scrollPrebake', 'prebaked-backdrop'];
  const objDraw = (obj, basePath) => {
    if (!isPlainObject(obj)) return undefined;
    if (hasOwn(obj, 'drawMsMean') && obj.drawMsMean !== undefined) return wrapCandidate(obj.drawMsMean, `${basePath}.drawMsMean`);
    if (hasOwn(obj, 'drawMs') && obj.drawMs !== undefined) return wrapCandidate(obj.drawMs, `${basePath}.drawMs`);
    return undefined;
  };
  const shortKey = modeKey === 'live' ? 'liveBackdrop' : 'prebakedBackdrop';
  return [
    (x) => objDraw(readPath(x, `scroll.${shortKey}`), `scroll.${shortKey}`),
    (x) => wrapCandidate(readPath(x, `scrollDrawMsMean.${shortKey}`), `scrollDrawMsMean.${shortKey}`),
    (x) => wrapCandidate(readPath(x, `scrollDrawMs.${shortKey}`), `scrollDrawMs.${shortKey}`),
    (x) => wrapCandidate(readPath(x, `drawMsMean.${shortKey}`), `drawMsMean.${shortKey}`),
    (x) => wrapCandidate(readPath(x, `scroll.drawMs.${shortKey}`), `scroll.drawMs.${shortKey}`),
    (x) => wrapCandidate(readPath(x, `scroll.drawMsMean.${shortKey}`), `scroll.drawMsMean.${shortKey}`),
    (x) => wrapCandidate(ownProp(x, modeKey === 'live' ? 'drawMsLiveBackdrop' : 'drawMsPrebakedBackdrop'), modeKey === 'live' ? 'drawMsLiveBackdrop' : 'drawMsPrebakedBackdrop'),
    (x) => wrapCandidate(ownProp(x, modeKey === 'live' ? 'scrollLiveDrawMsMean' : 'scrollPrebakedDrawMsMean'), modeKey === 'live' ? 'scrollLiveDrawMsMean' : 'scrollPrebakedDrawMsMean'),
    // metrics.drawMs / scroll.drawMs 仅在显式声明滚动段身份与对应 backdropMode 时采用，避免混入非滚动段均值
    (x) => {
      const candidates = [
        { obj: ownProp(x, 'metrics'), path: 'metrics', parent: x },
        { obj: ownProp(x, 'scroll'), path: 'scroll', parent: x },
        { obj: x, path: '', parent: x },
      ];
      for (const { obj, path, parent } of candidates) {
        if (!isPlainObject(obj) || !hasOwn(obj, 'drawMs') || obj.drawMs === undefined) continue;
        const merged = { ...parent, ...obj };
        if (ownProp(merged, 'backdropMode') === modeKey && isScrollSegmentContainer(merged)) {
          return wrapCandidate(obj.drawMs, path ? `${path}.drawMs` : 'drawMs');
        }
      }
      return undefined;
    },
    (x) => {
      const segments = ownProp(x, 'segments');
      const segList = Array.isArray(segments)
        ? segments.map((seg, i) => ({ seg, path: `segments[${i}]` }))
        : (isPlainObject(segments) ? Object.entries(segments).map(([k, seg]) => ({ seg, path: `segments.${k}` })) : []);
      for (const { seg, path } of segList) {
        if (!isScrollSegmentContainer(seg)) continue;
        const sub = findScenarioEntryByNames(ownProp(seg, 'scenarios') ?? ownProp(seg, 'scenes') ?? ownProp(seg, 'byBackdrop'), sceneKeys);
        if (sub) {
          const v = objDraw(ownProp(sub, 'metrics') ?? sub, `${path}.${ownProp(sub, 'id') ?? ownProp(sub, 'segment') ?? shortKey}`);
          if (v) return v;
        }
        const modeText = JSON.stringify(['backdropMode', 'backdrop', 'id', 'segment', 'tag', 'name', 'label'].map((k) => ownProp(seg, k) ?? ''));
        const matchesMode = modeKey === 'live'
          ? /live|realtime|实时/i.test(modeText) && !/prebake|prebaked|预烘/i.test(modeText)
          : /prebake|prebaked|预烘/i.test(modeText);
        if (matchesMode) {
          const v = objDraw(ownProp(seg, 'metrics') ?? seg, `${path}.metrics`);
          if (v) return v;
        }
      }
      const entry = findInScenarioCollection(ownProp(x, 'scenarios'), sceneKeys) ?? findInScenarioCollection(ownProp(x, 'scenes'), sceneKeys);
      if (entry) {
        const id = ownProp(entry, 'id') ?? ownProp(entry, 'segment') ?? ownProp(entry, 'name') ?? shortKey;
        return objDraw(ownProp(entry, 'metrics') ?? entry, `scenarios.${id}`);
      }
      return undefined;
    },
  ];
}

function buildGateDefinitions(t) {
  return [
    {
      gateId: M1_GATE_IDS.coldMountFrameMs,
      kind: 'timing-upper',
      op: '<=',
      limit: t.coldMountFrameMs,
      thresholdLabel: `<= ${t.coldMountFrameMs}`,
      statMode: 'max-only',
      statNames: ['max'],
      candidates: [
        (x) => readPath(x, 'coldMount.frameMs'),
        (x) => readPath(x, 'coldMount.peakFrameMs'),
        (x) => readPath(x, 'coldMount.peak.frameMs'),
        (x) => readPath(x, 'coldMountFrameMs'),
        (x) => readPath(x, 'coldMountPeakFrameMs'),
        (x) => readPath(x, 'peakFrameMs'),
        (x) => readPath(x, 'frameMs'),
        (x) => readPath(x, 'metrics.frameMs'),
      ],
    },
    {
      gateId: M1_GATE_IDS.hudL1KernelStep,
      kind: 'count-exact',
      op: '===',
      limit: t.hudL1.kernelStep,
      thresholdLabel: `=== ${t.hudL1.kernelStep}`,
      integer: true,
      statNames: ['sum'],
      candidates: [
        (r) => readPath(r, 'hudL1.kernelStep'),
        (r) => readPath(r, 'hudL1.kernelSteps'),
        (r) => readPath(r, 'hudL1.kernelStepCalls'),
        (r) => readPath(r, 'hudL1.kernel_step'),
        (r) => readPath(r, 'hudL1.layoutKernelSteps'),
        (r) => readPath(r, 'kernelStep'),
        (r) => readPath(r, 'kernelSteps'),
        (r) => readPath(r, 'kernelStepCalls'),
        (r) => readPath(r, 'layoutKernelSteps'),
        (r) => readPath(r, 'kernel_step'),
        (r) => readPath(r, 'domain.kernelStepCalls'),
        (r) => readPath(r, 'metrics.kernelStepCalls'),
        (r) => readPath(r, 'metrics.layoutKernelSteps'),
      ],
    },
    {
      gateId: M1_GATE_IDS.hudL1MeasureText,
      kind: 'count-exact',
      op: '===',
      limit: t.hudL1.measureText,
      thresholdLabel: `=== ${t.hudL1.measureText}`,
      integer: true,
      statNames: ['sum'],
      candidates: [
        (r) => readPath(r, 'hudL1.measureText'),
        (r) => readPath(r, 'hudL1.measureTextCalls'),
        (r) => readPath(r, 'hudL1.canvasMeasureTextCalls'),
        (r) => readPath(r, 'measureText'),
        (r) => readPath(r, 'measureTextCalls'),
        (r) => readPath(r, 'canvasMeasureTextCalls'),
        (r) => readPath(r, 'domain.canvasMeasureTextCalls'),
        (r) => readPath(r, 'metrics.canvasMeasureTextCalls'),
        (r) => readPath(r, 'metrics.measureTextCalls'),
      ],
    },
    {
      gateId: M1_GATE_IDS.hudL1SlotJsMs,
      kind: 'timing-upper',
      op: '<=',
      limit: t.hudL1.slotJsMs,
      thresholdLabel: `<= ${t.hudL1.slotJsMs}`,
      statMode: 'median-and-max',
      statNames: ['median', 'p50'],
      candidates: [
        (r) => readPath(r, 'hudL1.slotJsMs'),
        (r) => readPath(r, 'hudL1.singleSlotJsMs'),
        (r) => readPath(r, 'hudL1.slotJsMsPerSlot'),
        (r) => readPath(r, 'hudL1.jsMs'),
        (r) => readPath(r, 'hudL1.amortizedJsMs'),
        (r) => readPath(r, 'hudL1.perSlotMs'),
        (r) => readPath(r, 'hudL1SlotJsMs'),
        (r) => readPath(r, 'slotJsMs'),
        (r) => readPath(r, 'singleSlotJsMs'),
        (r) => readPath(r, 'slotUpdateJsMs'),
        (r) => readPath(r, 'l1SlotJsMs'),
      ],
    },
    {
      gateId: M1_GATE_IDS.maxBoxDelta,
      kind: 'non-timing-upper',
      statMode: 'box',
      op: '<=',
      limit: t.box,
      thresholdLabel: `<= ${t.box}`,
      statNames: ['maxBoxDelta', 'max'],
      candidates: [
        (r) => { const b = ownProp(r, 'box'); return isPlainObject(b) || Array.isArray(b) ? b : undefined; },
        (r) => ownProp(r, 'box'),
        (r) => { const b = ownProp(r, 'boxGate'); return isPlainObject(b) ? b : undefined; },
        (r) => { const g = ownProp(r, 'geometry'); return isPlainObject(g) ? g : undefined; },
        (r) => (isPlainObject(r) && (hasOwn(r, 'maxBoxDelta') || hasOwn(r, 'boxDelta')) ? r : undefined),
        (r) => readPath(r, 'maxBoxDelta'),
        (r) => readPath(r, 'boxDelta'),
      ],
    },
    ...['paint', 'blob', 'inkMass', 'ink'].map((metric) => ({
      gateId: M1_GATE_IDS[`vsChrome${metric[0].toUpperCase()}${metric.slice(1)}`],
      kind: metric === 'ink' || metric === 'inkMass' ? 'ink-metric' : 'non-timing-upper',
      inkKey: metric === 'ink' || metric === 'inkMass' ? metric : null,
      op: '<=',
      limit: t.vsChrome?.[metric],
      thresholdLabel: `<=${t.vsChrome?.[metric]}`,
      integer: metric === 'blob',
      statNames: metric === 'inkMass' || metric === 'paint' ? ['max', 'p95', 'mean'] : ['max', 'p95', 'mean'],
      candidates: [
        (r) => readPath(r, `vsChrome.${metric}`),
        (r) => readPath(r, `pixels.vsChrome.${metric}`),
        (r) => readPath(r, `pixel.vsChrome.${metric}`),
        (r) => readPath(r, `chrome.${metric}`),
        (r) => readPath(r, `vsChrome.${metric === 'paint' ? 'paintRatio' : metric}`),
        (r) => (hasOwn(r, metric) && typeof r[metric] === 'number' ? r[metric] : undefined),
        (r) => readPath(r, `metrics.${metric}`),
      ],
    })),
    {
      gateId: M1_GATE_IDS.irVsOldDeltaGt4,
      kind: 'non-timing-exact',
      op: '===',
      limit: t.irVsOld.deltaGt4,
      thresholdLabel: `=== ${t.irVsOld.deltaGt4}`,
      integer: true,
      statNames: ['sum'],
      candidates: [
        (r) => readPath(r, 'irVsOld.deltaGt4'),
        (r) => readPath(r, 'irVsOld.delta>4'),
        (r) => readPath(r, 'irVsOld.diffGt4Pixels'),
        (r) => readPath(r, 'irVsOld.pixelsGt4'),
        (r) => readPath(r, 'irVsOld.excessDiffPixels'),
        (r) => readPath(r, 'internal.irVsOld.deltaGt4'),
        (r) => readPath(r, 'pixels.irVsOld.deltaGt4'),
        (r) => readPath(r, 'deltaGt4'),
      ],
    },
    {
      gateId: M1_GATE_IDS.irVsOldMaxDelta,
      kind: 'non-timing-upper',
      op: '<=',
      limit: t.irVsOld.maxDelta,
      thresholdLabel: `<= ${t.irVsOld.maxDelta}`,
      statNames: ['max'],
      candidates: [
        (r) => readPath(r, 'irVsOld.maxDelta'),
        (r) => readPath(r, 'irVsOld.maxChannelDelta'),
        (r) => readPath(r, 'internal.irVsOld.maxDelta'),
        (r) => readPath(r, 'pixels.irVsOld.maxDelta'),
      ],
    },
    {
      gateId: M1_GATE_IDS.glDrawBattleNoBackdrop,
      kind: 'non-timing-upper',
      op: '<=',
      limit: t.glDraw.battleNoBackdrop,
      thresholdLabel: `<= ${t.glDraw.battleNoBackdrop}`,
      integer: false,
      statNames: ['mean', 'median', 'p50'],
      candidates: (r) => glCandidates(
        r,
        ['battleNoBackdrop', 'battle-no-backdrop', 'noRealtimeBackdrop', 'battle', 'noBackdropBattle'],
        ['glDrawBattleNoBackdrop', 'glBattleNoBackdrop'],
        ['glDraw', 'glDrawLimits', 'gl', 'scenarios', 'scenes'],
      ),
    },
    {
      gateId: M1_GATE_IDS.glDrawBattleTwoBackdrops,
      kind: 'non-timing-upper',
      op: '<=',
      limit: t.glDraw.battleTwoBackdrops,
      thresholdLabel: `<= ${t.glDraw.battleTwoBackdrops}`,
      integer: false,
      statNames: ['mean', 'median', 'p50'],
      candidates: (r) => glCandidates(
        r,
        ['battleTwoBackdrops', 'battle-2-backdrops', 'battle-two-backdrops', 'twoBackdrops', 'battleTwoRealtimeBackdrops', 'battle-2-realtime-backdrop', 'battle2Backdrop'],
        ['glDrawBattleTwoBackdrops', 'glBattleTwoBackdrops'],
        ['glDraw', 'glDrawLimits', 'gl', 'scenarios', 'scenes'],
      ),
    },
    {
      gateId: M1_GATE_IDS.glDrawScrollPrebakedBackdrop,
      kind: 'non-timing-upper',
      op: '<=',
      limit: t.glDraw.scrollPrebakedBackdrop,
      thresholdLabel: `<= ${t.glDraw.scrollPrebakedBackdrop}`,
      integer: false,
      statNames: ['mean', 'median', 'p50'],
      candidates: (r) => glCandidates(
        r,
        ['scrollPrebakedBackdrop', 'scroll-prebaked-backdrop', 'scrollPrebaked', 'scroll-prebake', 'deckScrollPrebaked', 'deck-scroll-prebaked', 'prebakedBackdrop', 'prebakeBackdrop'],
        ['glDrawScrollPrebakedBackdrop', 'glScrollPrebaked'],
        ['glDraw', 'glDrawLimits', 'gl', 'scenarios', 'scenes'],
      ),
    },
    {
      gateId: M1_GATE_IDS.glDrawScrollLiveBackdrop,
      kind: 'non-timing-upper',
      op: '<=',
      limit: t.glDraw.scrollLiveBackdrop,
      thresholdLabel: `<= ${t.glDraw.scrollLiveBackdrop}`,
      integer: false,
      statNames: ['mean', 'median', 'p50'],
      candidates: (r) => glCandidates(
        r,
        ['scrollLiveBackdrop', 'scroll-live-backdrop', 'scrollLive', 'scrollRealtimeBackdrop', 'scroll-realtime-backdrop', 'deckScrollLive', 'deck-scroll-live', 'liveBackdrop', 'realtimeBackdrop'],
        ['glDrawScrollLiveBackdrop', 'glScrollLive'],
        ['glDraw', 'glDrawLimits', 'gl', 'scenarios', 'scenes'],
      ),
    },
    {
      gateId: M1_GATE_IDS.scrollDrawMsLiveBackdrop,
      kind: 'timing-upper',
      op: '<=',
      limit: t.scrollDrawMsMean.liveBackdrop,
      thresholdLabel: `<= ${t.scrollDrawMsMean.liveBackdrop}`,
      statNames: ['mean'],
      candidates: (r) => scrollDrawMsCandidates(r, 'live', '实时 backdrop'),
    },
    {
      gateId: M1_GATE_IDS.scrollDrawMsPrebakedBackdrop,
      kind: 'timing-upper',
      op: '<=',
      limit: t.scrollDrawMsMean.prebakedBackdrop,
      thresholdLabel: `<= ${t.scrollDrawMsMean.prebakedBackdrop}`,
      statNames: ['mean'],
      candidates: (r) => scrollDrawMsCandidates(r, 'prebaked', '预烘 backdrop'),
    },
  ];
}

function explicitNaRequested(report, def, options) {
  if (def.kind !== 'ink-metric') return { allowed: false };
  const capabilities = isPlainObject(ownProp(report, 'capabilities')) ? ownProp(report, 'capabilities') : {};
  const textRenderingFalse = ownProp(capabilities, 'textRendering') === false;
  if (!textRenderingFalse) return { allowed: false };

  const inkKey = def.inkKey;
  const reportTextMode = ownProp(report, 'textMode');
  const explicitTextMode = reportTextMode === 'disabled'
    || ownProp(reportTextMode, inkKey) === 'disabled'
    || ownProp(options, 'textMode') === 'disabled';
  const sceneIsVectorOnly = ownProp(report, 'sceneKind') === 'vector-only'
    || ownProp(report, 'sceneType') === 'vector-only'
    || ownProp(report, 'pureVector') === true
    || ownProp(report, 'hasText') === false
    || ownProp(report, 'vectorOnly') === true
    || ownProp(capabilities, 'sceneHasText') === false;

  const reportVsChrome = ownProp(report, 'vsChrome');
  const reportNotApplicable = ownProp(report, 'notApplicable');
  const optNotApplicable = ownProp(options, 'notApplicable');
  const fieldExplicitNa = ownProp(report, inkKey) === 'notApplicable'
    || ownProp(report, inkKey) === 'N/A'
    || ownProp(reportVsChrome, inkKey) === 'notApplicable'
    || ownProp(reportVsChrome, inkKey) === 'N/A'
    || ownProp(report, inkKey + 'Applicable') === false
    || ownProp(reportVsChrome, inkKey + 'Applicable') === false
    || ownProp(reportNotApplicable, inkKey) === true
    || (Array.isArray(reportNotApplicable) && reportNotApplicable.includes(inkKey))
    || ownProp(optNotApplicable, inkKey) === true;

  const basisOk = explicitTextMode || sceneIsVectorOnly || fieldExplicitNa;
  if (basisOk) {
    return {
      allowed: true,
      basis: explicitTextMode
        ? 'textMode="disabled" 且 capabilities.textRendering=false'
        : (sceneIsVectorOnly
          ? '纯矢量无文本场景且 capabilities.textRendering=false'
          : '显式声明 notApplicable 且 capabilities.textRendering=false'),
    };
  }
  return { allowed: false };
}

function toTriBool(value) {
  if (value === true) return true;
  if (value === false) return false;
  return null;
}

function buildWindowEvidence(windowInfo) {
  return {
    source: windowInfo.source,
    windowValid: windowInfo.windowValid,
    exclusiveWindow: windowInfo.exclusiveWindow,
    verifiedWindowValid: windowInfo.verifiedWindowValid,
    verifiedExclusiveWindow: windowInfo.verifiedExclusiveWindow,
    selfDeclaredWindowValid: windowInfo.selfDeclaredWindowValid,
    selfDeclaredExclusiveWindow: windowInfo.selfDeclaredExclusiveWindow,
    failedChecks: windowInfo.failedChecks.slice(),
    conflict: windowInfo.conflict === true,
    message: windowInfo.detailMessage,
  };
}

/**
 * 解析计时门窗口上下文：
 * - 有 outerMeta（report.outerMeta 或 options.outerMeta）时，必须用 evaluateCleanWindow 现场复核原始证据，
 *   再与自报 windowValid / exclusiveWindow 取 AND（绝不轻信自报 true，也绝不把自报 false 洗成 true）。
 * - options.windowPolicy 仅经 evaluateCleanWindow 内部只准收紧的 resolvePolicy 生效，默认即官方策略。
 * - options.requireExclusiveWindow === false 从不放宽计时门的独占窗硬条件。
 */
function resolveWindowContext(report, options) {
  const reportMeta = ownProp(report, 'outerMeta');
  const optMeta = ownProp(options, 'outerMeta');
  const reportWin = ownProp(report, 'windowValid');
  const reportExcl = ownProp(report, 'exclusiveWindow');
  const hasReportMeta = reportMeta !== undefined;
  const hasOptMeta = optMeta !== undefined;

  if (!hasReportMeta && !hasOptMeta) {
    const windowValid = reportWin === true;
    const exclusiveWindow = reportExcl === true;
    const badParts = [];
    if (!windowValid) badParts.push('windowValid !== true');
    if (!exclusiveWindow) badParts.push('未声明 exclusiveWindow=true');
    const detailMessage = badParts.length > 0
      ? `${badParts.join('；')}（证据来源：self-declared 纯自报，未提供 outerMeta 原始证据）`
      : 'windowValid=true 且 exclusiveWindow=true（证据来源：self-declared 纯自报，未提供 outerMeta 原始证据）';
    const winInfo = {
      windowValid,
      exclusiveWindow,
      source: 'self-declared',
      verifiedWindowValid: null,
      verifiedExclusiveWindow: null,
      selfDeclaredWindowValid: toTriBool(reportWin),
      selfDeclaredExclusiveWindow: toTriBool(reportExcl),
      failedChecks: [],
      conflict: false,
      detailMessage,
    };
    winInfo.evidence = buildWindowEvidence(winInfo);
    return winInfo;
  }

  const metaInputs = [];
  if (hasOptMeta) metaInputs.push({ origin: 'options.outerMeta', meta: optMeta });
  if (hasReportMeta && !(hasOptMeta && optMeta === reportMeta)) {
    metaInputs.push({ origin: 'report.outerMeta', meta: reportMeta });
  }

  const reportBaseline = ownProp(report, 'baselineProbes');
  const baselinePart = reportBaseline !== undefined ? { baselineProbes: reportBaseline } : {};
  const winPolicy = ownProp(options, 'windowPolicy');
  const verifiedList = metaInputs.map(({ origin, meta }) => {
    const plain = isPlainObject(meta);
    const res = evaluateCleanWindow(
      { outerMeta: plain ? meta : {}, ...baselinePart },
      { policy: winPolicy },
    );
    return { origin, meta: plain ? meta : {}, plainObject: plain, res };
  });

  const verifiedWindowValid = verifiedList.every((v) => v.res.windowValid === true);
  const verifiedExclusiveWindow = verifiedList.every((v) => v.res.exclusiveWindow === true);
  const failedChecks = [];
  for (const v of verifiedList) {
    for (const key of v.res.failedChecks) {
      if (!failedChecks.includes(key)) failedChecks.push(key);
    }
  }

  const metaSelfWinFalse = verifiedList.some((v) => v.plainObject && ownProp(v.meta, 'windowValid') === false);
  const metaSelfWinTrue = verifiedList.some((v) => v.plainObject && ownProp(v.meta, 'windowValid') === true);
  const metaSelfExclFalse = verifiedList.some((v) => v.plainObject && ownProp(v.meta, 'exclusiveWindow') === false);

  const windowValid = verifiedWindowValid && reportWin !== false && !metaSelfWinFalse;
  const exclusiveWindow = verifiedExclusiveWindow && reportExcl !== false && !metaSelfExclFalse;

  const conflictReport = reportWin === true && !verifiedWindowValid;
  const conflictMeta = metaSelfWinTrue && !verifiedWindowValid;
  const conflict = conflictReport || conflictMeta || (reportWin === true && !windowValid);

  const parts = [];
  if (conflictReport) {
    parts.push(`report.windowValid=true 与 outerMeta 实测失败项冲突（failedChecks=${failedChecks.join(', ') || 'unknown'}）`);
  } else if (!verifiedWindowValid) {
    const nonObjOrigins = verifiedList.filter((v) => !v.plainObject).map((v) => v.origin);
    const nonObjNote = nonObjOrigins.length > 0 ? `（非对象 outerMeta：${nonObjOrigins.join(', ')}）` : '';
    parts.push(`outerMeta 实测复核 windowValid=false${nonObjNote}（failedChecks=${failedChecks.join(', ') || 'unknown'}）`);
  }
  if (conflictMeta && !conflictReport) {
    parts.push('meta.windowValid=true 与 outerMeta 实测失败项冲突');
  }
  if (reportWin === false && verifiedWindowValid) {
    parts.push('report.windowValid=false 自报更保守（与实测取 AND 判 false）');
  } else if (metaSelfWinFalse && verifiedWindowValid) {
    parts.push('outerMeta.windowValid=false 自报更保守（与实测取 AND 判 false）');
  }
  if (!exclusiveWindow && verifiedWindowValid) {
    parts.push(`独占锁证据未同时满足：report.exclusiveWindow=${String(reportExcl)}，outerMeta 实测 exclusiveWindow=${verifiedExclusiveWindow}`);
  }
  if (parts.length === 0) {
    parts.push('outerMeta 实测复核与自报窗口证据一致（windowValid=true，exclusiveWindow=true）');
  }
  const detailMessage = parts.join('；');

  const winInfo = {
    windowValid,
    exclusiveWindow,
    source: 'outerMeta-verified',
    verifiedWindowValid,
    verifiedExclusiveWindow,
    selfDeclaredWindowValid: toTriBool(reportWin),
    selfDeclaredExclusiveWindow: toTriBool(reportExcl),
    failedChecks,
    conflict,
    detailMessage,
  };
  winInfo.evidence = buildWindowEvidence(winInfo);
  return winInfo;
}

function evaluateSingleGate(def, report, t, options, windowInfo) {
  const label = GATE_LABELS[def.gateId] || def.gateId;
  const threshold = def.limit;
  const base = {
    gateId: def.gateId,
    label,
    measured: null,
    threshold,
    sourcePath: null,
  };

  const na = explicitNaRequested(report, def, options);
  if (na.allowed) {
    return {
      ...base,
      status: 'notApplicable',
      reason: 'notApplicable',
      detail: na.basis,
      message: `不适用：${na.basis}`,
    };
  }

  const isTimingGate = def.kind === 'timing-upper';
  if (isTimingGate) {
    const wOk = windowInfo.windowValid === true && windowInfo.exclusiveWindow === true;
    if (!wOk) {
      return {
        ...base,
        status: 'not-measured',
        reason: 'unverified-window',
        message: `性能计时门未在有效独占窗内验证：${windowInfo.detailMessage}`,
        windowEvidence: windowInfo.evidence,
      };
    }
  }

  const candidateGetters = typeof def.candidates === 'function'
    ? def.candidates(report)
    : def.candidates;
  const found = resolveCandidates(report, Array.isArray(candidateGetters) ? candidateGetters : []);
  base.sourcePath = found.sourcePath || null;

  if (!found.found || found.value === undefined || found.value === null || found.value === 'notApplicable' || found.value === 'N/A') {
    return {
      ...base,
      status: 'fail',
      measured: found.value === undefined ? null : found.value,
      reason: 'missing',
      message: `missing：缺少指标 ${label}（${def.gateId}）`,
    };
  }

  const extracted = extractForDefinition(found.value, def);
  if (extracted.problem) {
    return {
      ...base,
      status: 'fail',
      measured: extracted.measured,
      reason: extracted.problemReason || 'invalid-samples',
      message: `${label} 不满足：${extracted.problem}`,
    };
  }
  if (extracted.missingReason) {
    return {
      ...base,
      status: 'fail',
      measured: extracted.measured,
      reason: 'missing',
      message: `missing：${label} ${extracted.missingReason}`,
    };
  }

  const valuesToCheck = Array.isArray(extracted.values) ? extracted.values : [];
  if (valuesToCheck.length === 0) {
    return {
      ...base,
      status: 'fail',
      measured: null,
      reason: 'missing',
      message: `missing：${label} 提取数值集为空（空样本/空值集拒绝放行）`,
    };
  }
  for (const v of valuesToCheck) {
    if (!isFiniteNumber(v)) {
      return {
        ...base,
        status: 'fail',
        measured: typeof v === 'number' || typeof v === 'string' ? v : extracted.measured,
        reason: v === undefined || v === null ? 'missing' : 'invalid-value',
        message: `${label} 不是有限数值（收到 ${formatValue(v)}，typeof=${typeof v}）`,
      };
    }
    if (v < 0) {
      return {
        ...base,
        status: 'fail',
        measured: v,
        reason: 'negative-value',
        message: `${label} 不能为负数（实测 ${v}）`,
      };
    }
    if (def.integer && !Number.isInteger(v)) {
      return {
        ...base,
        status: 'fail',
        measured: v,
        reason: 'not-integer',
        message: `${label} 必须为整数计数（实测 ${v}）`,
      };
    }
  }

  if (def.op === '<=') {
    const failedVal = valuesToCheck.find((v) => !(v <= threshold));
    const pass = failedVal === undefined;
    const detailText = def.statMode === 'median-and-max' && valuesToCheck.length === 2
      ? `median=${valuesToCheck[0]}, max=${valuesToCheck[1]}`
      : `${valuesToCheck[0]}`;
    return {
      ...base,
      measured: extracted.measured,
      status: pass ? 'pass' : 'fail',
      reason: pass ? 'ok' : 'threshold-exceeded',
      message: pass
        ? `${label} (${detailText}) 满足 <= ${threshold}`
        : `${label} (${detailText}) 超出阈值 <= ${threshold}`,
    };
  }

  const failedEq = valuesToCheck.find((v) => !(v === threshold));
  const passEq = failedEq === undefined;
  return {
    ...base,
    measured: valuesToCheck[0],
    status: passEq ? 'pass' : 'fail',
    reason: passEq ? 'ok' : 'nonzero-count',
    message: passEq
      ? `${label} = ${valuesToCheck[0]}，满足 === ${threshold}`
      : `${label} = ${failedEq}，要求严格等于 ${threshold}`,
  };
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function firstFiniteIn(obj, keys) {
  if (!isPlainObject(obj)) return undefined;
  for (const k of keys) {
    if (hasOwn(obj, k) && obj[k] !== undefined) return obj[k];
  }
  return undefined;
}

function resolveStrictThresholds(userThresholds) {
  const warnings = [];
  if (userThresholds === undefined || userThresholds === null) {
    return { thresholds: M1_THRESHOLDS, warnings };
  }
  if (!isPlainObject(userThresholds)) {
    warnings.push(`options.thresholds 非对象（${typeof userThresholds}），已忽略并锁定官方 M1_THRESHOLDS`);
    return { thresholds: M1_THRESHOLDS, warnings };
  }

  const tryStrict = (label, raw, official, direction) => {
    if (raw === undefined) return official;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
      warnings.push(`阈值覆盖 ${label}=${String(raw)} 非非负有限数值，已忽略并使用官方值 ${official}`);
      return official;
    }
    const isStricter = direction === 'upper' ? raw <= official : raw >= official;
    if (!isStricter) {
      warnings.push(`阈值覆盖 ${label}=${raw} 比官方硬门 ${official} 更宽松（禁止放宽），已忽略并保持官方值 ${official}`);
      return official;
    }
    if (raw < official || (direction === 'lower' && raw > official)) {
      warnings.push(`阈值 ${label} 采用更严格覆盖值 ${raw}（官方硬门为 ${official}）`);
    }
    return raw;
  };

  const ut = userThresholds;
  const coldFrame = firstFiniteIn(ut, ['coldMountFrameMs', 'frameMs']);
  const utHud = ownProp(ut, 'hudL1');
  const slotJs = firstFiniteIn(ut, ['slotJsMs']) ?? firstFiniteIn(utHud, ['slotJsMs']);
  const box = firstFiniteIn(ut, ['box', 'maxBoxDelta', 'maxBoxDeltaPx']);

  const copyOwnSafe = (target, src) => {
    if (!isPlainObject(src)) return target;
    for (const k of Object.keys(src)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      target[k] = src[k];
    }
    return target;
  };

  const hudSrc = isPlainObject(utHud) ? utHud : {};
  const utPixels = ownProp(ut, 'pixels');
  const vsSrc = copyOwnSafe({}, ownProp(ut, 'vsChrome'));
  copyOwnSafe(vsSrc, isPlainObject(utPixels) ? ownProp(utPixels, 'vsChrome') : undefined);
  const utIr = ownProp(ut, 'irVsOld');
  const irSrc = isPlainObject(utIr) ? utIr : {};
  const utGl = ownProp(ut, 'glDraw');
  const utGlLimits = ownProp(ut, 'glDrawLimits');
  const glSrc = isPlainObject(utGl) ? utGl : (isPlainObject(utGlLimits) ? utGlLimits : {});
  const utScMean = ownProp(ut, 'scrollDrawMsMean');
  const utSc = ownProp(ut, 'scrollDrawMs');
  const scSrc = isPlainObject(utScMean) ? utScMean : (isPlainObject(utSc) ? utSc : {});

  const frameMsVal = tryStrict('coldMountFrameMs/frameMs', coldFrame, 20, 'upper');
  const slotJsVal = tryStrict('hudL1.slotJsMs', slotJs, 0.05, 'upper');
  const boxVal = tryStrict('box/maxBoxDelta', box, 0.5, 'upper');
  const kernelStepVal = tryStrict('hudL1.kernelStep', firstFiniteIn(hudSrc, ['kernelStep', 'kernelSteps']), 0, 'upper');
  const measureTextVal = tryStrict('hudL1.measureText', firstFiniteIn(hudSrc, ['measureText', 'measureTextCalls']), 0, 'upper');

  const paintVal = tryStrict('vsChrome.paint/paintMax', firstFiniteIn(vsSrc, ['paint', 'paintMax']) ?? ownProp(ut, 'paintMax'), 0.005, 'upper');
  const blobVal = tryStrict('vsChrome.blob/blobMax', firstFiniteIn(vsSrc, ['blob', 'blobMax']) ?? ownProp(ut, 'blobMax'), 16, 'upper');
  const inkMassVal = tryStrict('vsChrome.inkMass/inkMassMax', firstFiniteIn(vsSrc, ['inkMass', 'inkMassMax']) ?? ownProp(ut, 'inkMassMax'), 0.15, 'upper');
  const inkVal = tryStrict('vsChrome.ink/inkMax', firstFiniteIn(vsSrc, ['ink', 'inkMax']) ?? ownProp(ut, 'inkMax'), 0.5, 'upper');

  const deltaGt4Val = tryStrict('irVsOld.deltaGt4', firstFiniteIn(irSrc, ['deltaGt4', 'delta>4']), 0, 'upper');
  const maxDeltaVal = tryStrict('irVsOld.maxDelta', firstFiniteIn(irSrc, ['maxDelta']), 2, 'upper');

  const gl1 = tryStrict('glDraw.battleNoBackdrop', firstFiniteIn(glSrc, ['battleNoBackdrop', 'battle-no-backdrop']), 40, 'upper');
  const gl2 = tryStrict('glDraw.battleTwoBackdrops', firstFiniteIn(glSrc, ['battleTwoBackdrops', 'battle-two-backdrops']), 120, 'upper');
  const gl3 = tryStrict('glDraw.scrollPrebakedBackdrop', firstFiniteIn(glSrc, ['scrollPrebakedBackdrop', 'scroll-prebaked-backdrop']), 45, 'upper');
  const gl4 = tryStrict('glDraw.scrollLiveBackdrop', firstFiniteIn(glSrc, ['scrollLiveBackdrop', 'scroll-live-backdrop']), 100, 'upper');

  const scLive = tryStrict('scrollDrawMsMean.liveBackdrop', firstFiniteIn(scSrc, ['liveBackdrop', 'live']), 2.2, 'upper');
  const scPre = tryStrict('scrollDrawMsMean.prebakedBackdrop', firstFiniteIn(scSrc, ['prebakedBackdrop', 'prebaked']), 1.0, 'upper');

  const t = deepFreeze({
    frameMs: frameMsVal,
    coldMountFrameMs: frameMsVal,
    slotJsMs: slotJsVal,
    box: boxVal,
    maxBoxDelta: boxVal,
    paintMax: paintVal,
    blobMax: blobVal,
    inkMassMax: inkMassVal,
    inkMax: inkVal,
    hudL1: {
      kernelStep: kernelStepVal,
      measureText: measureTextVal,
      slotJsMs: slotJsVal,
    },
    vsChrome: {
      paint: paintVal,
      blob: blobVal,
      inkMass: inkMassVal,
      ink: inkVal,
      paintMax: paintVal,
      blobMax: blobVal,
      inkMassMax: inkMassVal,
      inkMax: inkVal,
    },
    irVsOld: {
      deltaGt4: deltaGt4Val,
      maxDelta: maxDeltaVal,
    },
    glDraw: {
      battleNoBackdrop: gl1,
      battleTwoBackdrops: gl2,
      scrollPrebakedBackdrop: gl3,
      scrollLiveBackdrop: gl4,
    },
    glDrawLimits: {
      battleNoBackdrop: gl1,
      battleTwoBackdrops: gl2,
      scrollPrebakedBackdrop: gl3,
      scrollLiveBackdrop: gl4,
    },
    scrollDrawMsMean: {
      liveBackdrop: scLive,
      prebakedBackdrop: scPre,
    },
    scrollDrawMs: {
      liveBackdrop: scLive,
      prebakedBackdrop: scPre,
    },
  });
  return { thresholds: t, warnings };
}

function firstDefinedNumber(list) {
  for (const v of list) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (isStatsLike(v)) {
      for (const k of ['median', 'p50', 'mean', 'max']) {
        if (hasOwn(v, k) && typeof v[k] === 'number' && Number.isFinite(v[k])) return v[k];
      }
    }
  }
  return null;
}

export function renderSummaryMarkdown(report, gates, summary) {
  const r = isPlainObject(report) ? report : {};
  const resolvedGates = Array.isArray(gates) ? gates : (Array.isArray(r.gates) ? r.gates : []);
  const resolvedSummary = isPlainObject(summary)
    ? summary
    : (isPlainObject(r.summary) ? r.summary : r);
  const lines = [];
  const milestone = ownProp(r, 'milestone') || 'M1';
  lines.push(`## ${toSafeString(milestone)} 运行指标与硬门裁决汇总`);
  lines.push('');
  lines.push(`- 总体结论：**${resolvedSummary.overallPass ? 'PASS（通过）' : 'FAIL / 未达标'}**`);
  if (resolvedSummary.partial) {
    lines.push(`- 评估范围：**子集评估（partial=true，scope='subset'）**，overallPass 恒为 false；所选子集门结论 gateSubsetPass=${toSafeString(resolvedSummary.gateSubsetPass)}`);
  }
  lines.push(`- 门统计：共 ${resolvedGates.length} 项，pass=${toSafeString(resolvedSummary.passedCount)}，fail=${toSafeString(resolvedSummary.failedCount)}，not-measured=${toSafeString(resolvedSummary.notMeasuredCount)}，notApplicable=${toSafeString(resolvedSummary.notApplicableCount)}（其中 missing=${toSafeString(resolvedSummary.missingCount)}）`);
  lines.push(`- 窗口状态：windowValid=${toSafeString(resolvedSummary.windowValid)}，exclusiveWindow=${toSafeString(resolvedSummary.exclusiveWindow)}，windowEvidenceSource=${toSafeString(resolvedSummary.windowEvidenceSource)}`);
  lines.push('');
  lines.push('| 序号 | 门 ID | 检查项 | 阈值 | 实测值 | 状态 | 原因说明 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  resolvedGates.forEach((g, idx) => {
    const gate = isPlainObject(g) ? g : {};
    const measuredText = (gate.measured === null || gate.measured === undefined
      ? '—'
      : formatValue(gate.measured)).replace(/\|/g, '\\|');
    const msg = toSafeString(gate.message || gate.reason || '').replace(/\|/g, '\\|');
    lines.push(`| ${idx + 1} | \`${toSafeString(gate.gateId)}\` | ${toSafeString(gate.label || gate.gateId)} | ${toSafeString(gate.threshold)} | ${measuredText} | ${toSafeString(gate.status)} | ${msg} |`);
  });
  lines.push('');
  return lines.join('\n');
}

/**
 * 评估 M1 硬门。
 *
 * @param {object} report 测量 JSON（纯数据）
 * @param {{ thresholds?: object, only?: string[], include?: string[], exclude?: string[], notApplicable?: object, textMode?: string, requireExclusiveWindow?: boolean, outerMeta?: object, windowPolicy?: object }} [options]
 */
export function evaluateM1Gates(report, options = {}) {
  const r = isPlainObject(report) ? report : {};
  const opts = isPlainObject(options) ? options : {};
  const { thresholds: t, warnings } = resolveStrictThresholds(ownProp(opts, 'thresholds'));
  if (ownProp(opts, 'requireExclusiveWindow') === false) {
    warnings.push('options.requireExclusiveWindow=false 已忽略：性能计时硬门始终要求 windowValid=true 且 exclusiveWindow=true，存在 outerMeta 时亦不绕过实测独占锁证据');
  }

  const definitions = buildGateDefinitions(t);
  const onlyRaw = ownProp(opts, 'only');
  const includeRaw = ownProp(opts, 'include');
  const excludeRaw = ownProp(opts, 'exclude');
  const hasFilterOption = onlyRaw !== undefined || includeRaw !== undefined || excludeRaw !== undefined;
  const only = Array.isArray(onlyRaw) && onlyRaw.length > 0 ? new Set(onlyRaw) : null;
  const include = Array.isArray(includeRaw) && includeRaw.length > 0 ? new Set(includeRaw) : null;
  const exclude = Array.isArray(excludeRaw) && excludeRaw.length > 0 ? new Set(excludeRaw) : null;

  const canonicalIds = new Set(definitions.map((d) => d.gateId));
  const matchGateFilter = (gateId, token) => {
    if (token === gateId) return true;
    const key = Object.keys(M1_GATE_IDS).find((k) => M1_GATE_IDS[k] === gateId);
    return key === token;
  };

  const selectedDefs = definitions.filter((d) => {
    const matchesAny = (set) => {
      if (!set) return false;
      for (const token of set) if (matchGateFilter(d.gateId, token)) return true;
      return false;
    };
    if (only && !matchesAny(only)) return false;
    if (include && !matchesAny(include)) return false;
    if (exclude && matchesAny(exclude)) return false;
    return true;
  });

  const omittedGateIds = definitions.map((d) => d.gateId).filter((id) => !selectedDefs.some((s) => s.gateId === id));
  const partial = selectedDefs.length !== definitions.length;
  if (partial || (hasFilterOption && !partial)) {
    if (partial) {
      warnings.push(`门子集评估（partial=true，删减门=${omittedGateIds.join(', ')}）：overallPass 恒为 false，子集结论见 gateSubsetPass`);
    } else {
      warnings.push('传入了 only/include/exclude 过滤选项但未删减任何门（partial=false），按完整 M1 硬门集评估');
    }
  }

  for (const set of [only, include, exclude]) {
    if (!set) continue;
    for (const token of set) {
      const isKnown = canonicalIds.has(token) || Object.prototype.hasOwnProperty.call(M1_GATE_IDS, token);
      if (!isKnown) warnings.push(`未知门过滤标识 ${String(token)}（已忽略）`);
    }
  }

  const windowInfo = resolveWindowContext(r, opts);
  const gates = selectedDefs.map((def) => evaluateSingleGate(def, r, t, opts, windowInfo));

  let passedCount = 0;
  let failedCount = 0;
  let missingCount = 0;
  let notApplicableCount = 0;
  let notMeasuredCount = 0;
  for (const g of gates) {
    if (g.status === 'pass') passedCount += 1;
    else if (g.status === 'fail') {
      failedCount += 1;
      if (g.reason === 'missing') missingCount += 1;
    } else if (g.status === 'notApplicable') notApplicableCount += 1;
    else if (g.status === 'not-measured') notMeasuredCount += 1;
  }

  const applicableCount = passedCount + failedCount + notMeasuredCount;
  const subsetPass = gates.length > 0
    && applicableCount > 0
    && passedCount === applicableCount
    && failedCount === 0
    && notMeasuredCount === 0
    && missingCount === 0;
  const overallPass = !partial && subsetPass;
  const gateSubsetPass = partial ? subsetPass : overallPass;

  const summary = {
    overallPass,
    allPass: overallPass,
    pass: overallPass,
    gateSubsetPass,
    partial,
    scope: partial ? 'subset' : 'full',
    omittedGateIds,
    passedCount,
    failedCount,
    missingCount,
    notApplicableCount,
    notMeasuredCount,
    applicableCount,
    totalCount: gates.length,
    windowValid: windowInfo.windowValid,
    exclusiveWindow: windowInfo.exclusiveWindow,
    windowEvidenceSource: windowInfo.source,
    windowEvidence: windowInfo.evidence,
    summaryMarkdown: '',
  };
  summary.summaryMarkdown = renderSummaryMarkdown(r, gates, summary);

  const disclosure = {
    rowT: firstDefinedNumber([ownProp(r, 'rowT'), readPath(r, 'coldMount.rowT'), readPath(r, 'coldMount.rowTMs'), readPath(r, 'metrics.rowT')]),
    wallToSettled: firstDefinedNumber([ownProp(r, 'wallToSettled'), readPath(r, 'coldMount.wallToSettled'), readPath(r, 'metrics.wallToSettled')]),
    syncMs: firstDefinedNumber([ownProp(r, 'syncMs'), readPath(r, 'coldMount.syncMs'), readPath(r, 'metrics.syncMs')]),
    gpuMs: firstDefinedNumber([ownProp(r, 'gpuMs'), readPath(r, 'scroll.gpuMs'), readPath(r, 'metrics.gpuMs')]),
    frameIntervalP95: firstDefinedNumber([ownProp(r, 'frameIntervalP95'), readPath(r, 'scroll.frameIntervalP95'), readPath(r, 'metrics.frameIntervalP95')]),
  };

  return {
    ...summary,
    gates,
    results: gates,
    thresholds: t,
    warnings,
    summary,
    disclosure,
  };
}
