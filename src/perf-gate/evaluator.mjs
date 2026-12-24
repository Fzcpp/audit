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
 * - ink / inkMass 只有在 report.capabilities.textRendering === false 且明确声明
 *   textMode:'disabled' / notApplicable / 纯矢量无文本时才允许 notApplicable。
 */

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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
  return 'mean' in obj || 'p50' in obj || 'p95' in obj || 'max' in obj || 'validCount' in obj
    || 'nonFiniteCount' in obj || 'median' in obj;
}

function statsMetaProblem(stats) {
  if (!isPlainObject(stats)) return null;
  if (typeof stats.nonFiniteCount === 'number' && stats.nonFiniteCount > 0) {
    return 'stats contains non-finite samples';
  }
  if (typeof stats.invalidCount === 'number' && stats.invalidCount > 0) {
    return 'stats contains invalid samples';
  }
  if (typeof stats.count === 'number' && stats.count === 0) return 'stats matched 0 samples';
  if (typeof stats.validCount === 'number' && stats.validCount === 0) return 'stats validCount is 0';
  if (typeof stats.count === 'number' && typeof stats.validCount === 'number' && stats.validCount !== stats.count) {
    return `stats incomplete (validCount=${stats.validCount}, count=${stats.count})`;
  }
  return null;
}

function findInScenarioCollection(collection, names) {
  if (Array.isArray(collection)) {
    for (const entry of collection) {
      if (!isPlainObject(entry)) continue;
      const id = entry.id ?? entry.scenario ?? entry.name ?? entry.key ?? entry.label;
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
      checkZeroCount(raw.rectDiffCount, 'rectDiffCount');
      checkZeroCount(raw.onlyReference, 'onlyReference');
      checkZeroCount(raw.onlyAdapted, 'onlyAdapted');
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

function formatValue(value) {
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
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
    ...groupKeys.map((group) => (r) => (isPlainObject(r?.[group]) ? pickScenario(r[group], scenarioNames) : undefined)),
    (r) => {
      const groups = [r?.gl, r?.glCounts, r?.glDraw, r?.glDrawCalls, r?.glDrawCallsUi, r?.metrics?.glDrawCallsUi, r?.metrics, r?.capabilities?.glDraw];
      for (const g of groups) {
        const picked = isPlainObject(g) ? pickScenario(g, scenarioNames) : undefined;
        if (picked !== undefined) return picked;
      }
      return undefined;
    },
    (r) => {
      const entry = findInScenarioCollection(r?.scenarios, scenarioNames)
        ?? findInScenarioCollection(r?.scenes, scenarioNames)
        ?? findInScenarioCollection(r?.cases, scenarioNames);
      if (!isPlainObject(entry)) return undefined;
      const raw = pickFromContainers(entry, [entry, entry.gl, entry.glCounts, entry.metrics], ['glDrawCallsUi', 'drawCallsUi', 'glDrawCalls', 'drawCalls', 'glDraw', 'drawCallsMean']);
      return unwrapGlDrawValue(raw);
    },
  ];
}

function isScrollSegmentContainer(container) {
  if (!isPlainObject(container)) return false;
  if (container.isScrollSegment === true || container.sceneKind === 'scroll') return true;
  const tags = [container.segment, container.tag, container.scene, container.scenario, container.label, container.id, container.name];
  return tags.some((t) => typeof t === 'string' && /scroll|滚动/i.test(t));
}

function findScenarioEntryByNames(collection, names) {
  if (Array.isArray(collection)) {
    for (const entry of collection) {
      if (!isPlainObject(entry)) continue;
      const id = entry.id ?? entry.scenario ?? entry.name ?? entry.key ?? entry.label;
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
    if (obj.drawMsMean !== undefined) return wrapCandidate(obj.drawMsMean, `${basePath}.drawMsMean`);
    if (obj.drawMs !== undefined) return wrapCandidate(obj.drawMs, `${basePath}.drawMs`);
    return undefined;
  };
  const shortKey = modeKey === 'live' ? 'liveBackdrop' : 'prebakedBackdrop';
  return [
    (x) => objDraw(x.scroll?.[shortKey], `scroll.${shortKey}`),
    (x) => wrapCandidate(x.scrollDrawMsMean?.[shortKey], `scrollDrawMsMean.${shortKey}`),
    (x) => wrapCandidate(x.scrollDrawMs?.[shortKey], `scrollDrawMs.${shortKey}`),
    (x) => wrapCandidate(x.drawMsMean?.[shortKey], `drawMsMean.${shortKey}`),
    (x) => wrapCandidate(x.scroll?.drawMs?.[shortKey], `scroll.drawMs.${shortKey}`),
    (x) => wrapCandidate(x.scroll?.drawMsMean?.[shortKey], `scroll.drawMsMean.${shortKey}`),
    (x) => wrapCandidate(modeKey === 'live' ? x.drawMsLiveBackdrop : x.drawMsPrebakedBackdrop, modeKey === 'live' ? 'drawMsLiveBackdrop' : 'drawMsPrebakedBackdrop'),
    (x) => wrapCandidate(modeKey === 'live' ? x.scrollLiveDrawMsMean : x.scrollPrebakedDrawMsMean, modeKey === 'live' ? 'scrollLiveDrawMsMean' : 'scrollPrebakedDrawMsMean'),
    // metrics.drawMs / scroll.drawMs 仅在显式声明滚动段身份与对应 backdropMode 时采用，避免混入非滚动段均值
    (x) => {
      const candidates = [
        { obj: x.metrics, path: 'metrics', parent: x },
        { obj: x.scroll, path: 'scroll', parent: x },
        { obj: x, path: '', parent: x },
      ];
      for (const { obj, path, parent } of candidates) {
        if (!isPlainObject(obj) || obj.drawMs === undefined) continue;
        const merged = { ...parent, ...obj };
        if (merged.backdropMode === modeKey && isScrollSegmentContainer(merged)) {
          return wrapCandidate(obj.drawMs, path ? `${path}.drawMs` : 'drawMs');
        }
      }
      return undefined;
    },
    (x) => {
      const segList = Array.isArray(x.segments)
        ? x.segments.map((seg, i) => ({ seg, path: `segments[${i}]` }))
        : (isPlainObject(x.segments) ? Object.entries(x.segments).map(([k, seg]) => ({ seg, path: `segments.${k}` })) : []);
      for (const { seg, path } of segList) {
        if (!isScrollSegmentContainer(seg)) continue;
        const sub = findScenarioEntryByNames(seg.scenarios ?? seg.scenes ?? seg.byBackdrop, sceneKeys);
        if (sub) {
          const v = objDraw(sub.metrics ?? sub, `${path}.${sub.id ?? sub.segment ?? shortKey}`);
          if (v) return v;
        }
        const modeText = JSON.stringify([seg.backdropMode ?? '', seg.backdrop ?? '', seg.id ?? '', seg.segment ?? '', seg.tag ?? '', seg.name ?? '', seg.label ?? '']);
        const matchesMode = modeKey === 'live'
          ? /live|realtime|实时/i.test(modeText) && !/prebake|prebaked|预烘/i.test(modeText)
          : /prebake|prebaked|预烘/i.test(modeText);
        if (matchesMode) {
          const v = objDraw(seg.metrics ?? seg, `${path}.metrics`);
          if (v) return v;
        }
      }
      const entry = findInScenarioCollection(x.scenarios, sceneKeys) ?? findInScenarioCollection(x.scenes, sceneKeys);
      if (entry) {
        const id = entry.id ?? entry.segment ?? entry.name ?? shortKey;
        return objDraw(entry.metrics ?? entry, `scenarios.${id}`);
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
        (r) => r.hudL1?.kernelStep,
        (r) => r.hudL1?.kernelSteps,
        (r) => r.hudL1?.kernelStepCalls,
        (r) => r.hudL1?.kernel_step,
        (r) => r.hudL1?.layoutKernelSteps,
        (r) => r.kernelStep,
        (r) => r.kernelSteps,
        (r) => r.kernelStepCalls,
        (r) => r.layoutKernelSteps,
        (r) => r.kernel_step,
        (r) => r.domain?.kernelStepCalls,
        (r) => r.metrics?.kernelStepCalls,
        (r) => r.metrics?.layoutKernelSteps,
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
        (r) => r.hudL1?.measureText,
        (r) => r.hudL1?.measureTextCalls,
        (r) => r.hudL1?.canvasMeasureTextCalls,
        (r) => r.measureText,
        (r) => r.measureTextCalls,
        (r) => r.canvasMeasureTextCalls,
        (r) => r.domain?.canvasMeasureTextCalls,
        (r) => r.metrics?.canvasMeasureTextCalls,
        (r) => r.metrics?.measureTextCalls,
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
        (r) => r.hudL1?.slotJsMs,
        (r) => r.hudL1?.singleSlotJsMs,
        (r) => r.hudL1?.slotJsMsPerSlot,
        (r) => r.hudL1?.jsMs,
        (r) => r.hudL1?.amortizedJsMs,
        (r) => r.hudL1?.perSlotMs,
        (r) => r.hudL1SlotJsMs,
        (r) => r.slotJsMs,
        (r) => r.singleSlotJsMs,
        (r) => r.slotUpdateJsMs,
        (r) => r.l1SlotJsMs,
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
        (r) => (isPlainObject(r.box) || Array.isArray(r.box) ? r.box : undefined),
        (r) => r.box,
        (r) => (isPlainObject(r.boxGate) ? r.boxGate : undefined),
        (r) => (isPlainObject(r.geometry) ? r.geometry : undefined),
        (r) => (isPlainObject(r) && (hasOwn(r, 'maxBoxDelta') || hasOwn(r, 'boxDelta')) ? r : undefined),
        (r) => r.maxBoxDelta,
        (r) => r.boxDelta,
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
        (r) => r.vsChrome?.[metric],
        (r) => r.pixels?.vsChrome?.[metric],
        (r) => r.pixel?.vsChrome?.[metric],
        (r) => r.chrome?.[metric],
        (r) => r.vsChrome?.[metric === 'paint' ? 'paintRatio' : metric],
        (r) => (hasOwn(r, metric) && typeof r[metric] === 'number' ? r[metric] : undefined),
        (r) => r.metrics?.[metric],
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
        (r) => r.irVsOld?.deltaGt4,
        (r) => r.irVsOld?.['delta>4'],
        (r) => r.irVsOld?.diffGt4Pixels,
        (r) => r.irVsOld?.pixelsGt4,
        (r) => r.irVsOld?.excessDiffPixels,
        (r) => r.internal?.irVsOld?.deltaGt4,
        (r) => r.pixels?.irVsOld?.deltaGt4,
        (r) => r.deltaGt4,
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
        (r) => r.irVsOld?.maxDelta,
        (r) => r.irVsOld?.maxChannelDelta,
        (r) => r.internal?.irVsOld?.maxDelta,
        (r) => r.pixels?.irVsOld?.maxDelta,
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
  const capabilities = isPlainObject(report.capabilities) ? report.capabilities : {};
  const textRenderingFalse = capabilities.textRendering === false;
  if (!textRenderingFalse) return { allowed: false };

  const inkKey = def.inkKey;
  const explicitTextMode = report.textMode === 'disabled'
    || report.textMode?.[inkKey] === 'disabled'
    || options.textMode === 'disabled';
  const sceneIsVectorOnly = report.sceneKind === 'vector-only'
    || report.sceneType === 'vector-only'
    || report.pureVector === true
    || report.hasText === false
    || report.vectorOnly === true
    || capabilities.sceneHasText === false;

  const fieldExplicitNa = report[inkKey] === 'notApplicable'
    || report[inkKey] === 'N/A'
    || report.vsChrome?.[inkKey] === 'notApplicable'
    || report.vsChrome?.[inkKey] === 'N/A'
    || report[inkKey + 'Applicable'] === false
    || report.vsChrome?.[inkKey + 'Applicable'] === false
    || report.notApplicable?.[inkKey] === true
    || (Array.isArray(report.notApplicable) && report.notApplicable.includes(inkKey))
    || options.notApplicable?.[inkKey] === true;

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



function resolveWindowContext(report, options) {
  const rawMeta = options.outerMeta;
  if (isPlainObject(rawMeta) || isPlainObject(report.outerMeta)) {
    const meta = isPlainObject(rawMeta) ? rawMeta : report.outerMeta;
    if (report.windowValid === undefined && typeof meta.windowValid === 'boolean') {
      return { windowValid: meta.windowValid, exclusiveWindow: report.exclusiveWindow === true || meta.exclusiveWindow === true };
    }
  }
  return {
    windowValid: report.windowValid === true,
    exclusiveWindow: report.exclusiveWindow === true,
  };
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
    const wOk = windowInfo.windowValid === true
      && (windowInfo.exclusiveWindow === true || options.requireExclusiveWindow === false);
    if (!wOk) {
      return {
        ...base,
        status: 'not-measured',
        reason: 'unverified-window',
        message: `性能计时门未在有效独占窗内验证：${!windowInfo.windowValid ? 'windowValid !== true' : ''}${!windowInfo.windowValid && !windowInfo.exclusiveWindow ? '；' : ''}${!windowInfo.exclusiveWindow ? '未声明 exclusiveWindow=true' : ''}`,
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

  const valuesToCheck = extracted.values;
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
  const slotJs = firstFiniteIn(ut, ['slotJsMs']) ?? firstFiniteIn(ut.hudL1, ['slotJsMs']);
  const box = firstFiniteIn(ut, ['box', 'maxBoxDelta', 'maxBoxDeltaPx']);

  const hudSrc = isPlainObject(ut.hudL1) ? ut.hudL1 : {};
  const vsSrc = { ...(isPlainObject(ut.vsChrome) ? ut.vsChrome : {}) };
  if (isPlainObject(ut.pixels?.vsChrome)) Object.assign(vsSrc, ut.pixels.vsChrome);
  const irSrc = isPlainObject(ut.irVsOld) ? ut.irVsOld : {};
  const glSrc = isPlainObject(ut.glDraw) ? ut.glDraw : (isPlainObject(ut.glDrawLimits) ? ut.glDrawLimits : {});
  const scSrc = isPlainObject(ut.scrollDrawMsMean) ? ut.scrollDrawMsMean : (isPlainObject(ut.scrollDrawMs) ? ut.scrollDrawMs : {});

  const frameMsVal = tryStrict('coldMountFrameMs/frameMs', coldFrame, 20, 'upper');
  const slotJsVal = tryStrict('hudL1.slotJsMs', slotJs, 0.05, 'upper');
  const boxVal = tryStrict('box/maxBoxDelta', box, 0.5, 'upper');
  const kernelStepVal = tryStrict('hudL1.kernelStep', firstFiniteIn(hudSrc, ['kernelStep', 'kernelSteps']), 0, 'upper');
  const measureTextVal = tryStrict('hudL1.measureText', firstFiniteIn(hudSrc, ['measureText', 'measureTextCalls']), 0, 'upper');

  const paintVal = tryStrict('vsChrome.paint/paintMax', firstFiniteIn(vsSrc, ['paint', 'paintMax']) ?? ut.paintMax, 0.005, 'upper');
  const blobVal = tryStrict('vsChrome.blob/blobMax', firstFiniteIn(vsSrc, ['blob', 'blobMax']) ?? ut.blobMax, 16, 'upper');
  const inkMassVal = tryStrict('vsChrome.inkMass/inkMassMax', firstFiniteIn(vsSrc, ['inkMass', 'inkMassMax']) ?? ut.inkMassMax, 0.15, 'upper');
  const inkVal = tryStrict('vsChrome.ink/inkMax', firstFiniteIn(vsSrc, ['ink', 'inkMax']) ?? ut.inkMax, 0.5, 'upper');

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
        if (typeof v[k] === 'number' && Number.isFinite(v[k])) return v[k];
      }
    }
  }
  return null;
}

function renderSummaryMarkdown(report, gates, summary) {
  const lines = [];
  const milestone = report.milestone || 'M1';
  lines.push(`## ${milestone} 运行指标与硬门裁决汇总`);
  lines.push('');
  lines.push(`- 总体结论：**${summary.overallPass ? 'PASS（通过）' : 'FAIL / 未达标'}**`);
  if (summary.partial) {
    lines.push(`- 评估范围：**子集评估（partial=true，scope='subset'）**，overallPass 恒为 false；所选子集门结论 gateSubsetPass=${summary.gateSubsetPass}`);
  }
  lines.push(`- 门统计：共 ${gates.length} 项，pass=${summary.passedCount}，fail=${summary.failedCount}，not-measured=${summary.notMeasuredCount}，notApplicable=${summary.notApplicableCount}（其中 missing=${summary.missingCount}）`);
  lines.push(`- 窗口状态：windowValid=${JSON.stringify(summary.windowValid)}，exclusiveWindow=${JSON.stringify(summary.exclusiveWindow)}`);
  lines.push('');
  lines.push('| 序号 | 门 ID | 检查项 | 阈值 | 实测值 | 状态 | 原因说明 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  gates.forEach((g, idx) => {
    const measuredText = g.measured === null || g.measured === undefined
      ? '—'
      : formatValue(g.measured).replace(/\|/g, '\\|');
    const msg = String(g.message || g.reason || '').replace(/\|/g, '\\|');
    lines.push(`| ${idx + 1} | \`${g.gateId}\` | ${g.label || g.gateId} | ${g.threshold} | ${measuredText} | ${g.status} | ${msg} |`);
  });
  lines.push('');
  return lines.join('\n');
}

/**
 * 评估 M1 硬门。
 *
 * @param {object} report 测量 JSON（纯数据）
 * @param {{ thresholds?: object, only?: string[], include?: string[], exclude?: string[], notApplicable?: object, textMode?: string, requireExclusiveWindow?: boolean }} [options]
 */
export function evaluateM1Gates(report, options = {}) {
  const r = isPlainObject(report) ? report : {};
  const opts = isPlainObject(options) ? options : {};
  const { thresholds: t, warnings } = resolveStrictThresholds(opts.thresholds);

  const definitions = buildGateDefinitions(t);
  const hasFilterOption = opts.only !== undefined || opts.include !== undefined || opts.exclude !== undefined;
  const only = Array.isArray(opts.only) && opts.only.length > 0 ? new Set(opts.only) : null;
  const include = Array.isArray(opts.include) && opts.include.length > 0 ? new Set(opts.include) : null;
  const exclude = Array.isArray(opts.exclude) && opts.exclude.length > 0 ? new Set(opts.exclude) : null;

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
    windowValid: r.windowValid === true,
    exclusiveWindow: r.exclusiveWindow === true,
    summaryMarkdown: '',
  };
  summary.summaryMarkdown = renderSummaryMarkdown(r, gates, summary);

  const disclosure = {
    rowT: firstDefinedNumber([r.rowT, r.coldMount?.rowT, r.coldMount?.rowTMs, r.metrics?.rowT]),
    wallToSettled: firstDefinedNumber([r.wallToSettled, r.coldMount?.wallToSettled, r.metrics?.wallToSettled]),
    syncMs: firstDefinedNumber([r.syncMs, r.coldMount?.syncMs, r.metrics?.syncMs]),
    gpuMs: firstDefinedNumber([r.gpuMs, r.scroll?.gpuMs, r.metrics?.gpuMs]),
    frameIntervalP95: firstDefinedNumber([r.frameIntervalP95, r.scroll?.frameIntervalP95, r.metrics?.frameIntervalP95]),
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
