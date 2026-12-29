/**
 * AIR1 浏览器适配页（kind==='air1-webgl2'）的纯函数层：boot/文本契约判定、整页像素门、flow 文案映射。
 *
 * 本模块纯 Node、无浏览器、无文件 IO（像素统计复用
 * `tools/air-visual-diff/diff.mjs` 的 `computeVisualDiff`，浏览器侧采集函数
 * 序列化进 page.evaluate）。旧 overlay 路径（adapterKind 缺省/overlay）完全不读本模块。
 *
 * AIR1 契约（CONTRACT.md §6）：`window.__auditAdapter = { schema:'audit-air1-adapter/1',
 * kind:'air1-webgl2', ready, renderedText:[{text,rect,source:'webgl'}], error }`；
 * 首帧后 ready=true 且 `document.documentElement.dataset.auditAdapterState='ready'`，失败为 'error'。
 * 页面零 DOM UI（只有引擎 #air-canvas），整页截图含 UI+3D，禁止隐藏 canvas 逻辑、禁止 DOM 文本降级。
 */

import { computeVisualDiff } from '../air-visual-diff/diff.mjs';
import { normalizeText, computeRecall, findFabricatedTexts, countTextOverlaps, countDuplicateRenderedTexts } from './checks.mjs';
import { AIR1_ADAPTER_KIND } from './checks.mjs';

/** AIR1 适配契约的 schema 字符串（window.__auditAdapter.schema 期望值）。 */
export const AIR1_SCHEMA = 'audit-air1-adapter/1';

/**
 * AIR1 整页帧像素门阈值（初始值，见 CONTRACT.md §6.3 来源说明）。
 * tolerance=24 取 suite-gate TOL24_THRESHOLD；diffRatioMax=0.02 / meanAbsMax=4 取 suite-gate
 * DEFAULT_SUITE 各游戏 boot 屏幕界（tol24Max=0.02、meanAbsMax=4）。只准收紧（resolveGateThresholds）。
 */
export const AIR1_PIXEL_DEFAULTS = Object.freeze({
  tolerance: 24,
  diffRatioMax: 0.02,
  meanAbsMax: 4,
});

/** dataset.auditAdapterState 的合法值（合同口径）。 */
export const AIR1_DATASET_READY = 'ready';
export const AIR1_DATASET_ERROR = 'error';

/**
 * 把一次 Audit 页采集结果归一成 adapterKind 口径。
 * 仅 `kind==='air1-webgl2'`（且 schema 为 AIR1 契约或页面自报 air1）判 AIR1；
 * 其余（含 __auditAdapter 缺失）判 overlay，保留旧路径全部行为。
 */
export function classifyAdapterKind(snapshot) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const kind = typeof snap.kind === 'string' ? snap.kind : null;
  if (kind === AIR1_ADAPTER_KIND) {
    const schema = typeof snap.schema === 'string' ? snap.schema : null;
    return { adapterKind: 'air1', kind, schema, schemaOk: schema === AIR1_SCHEMA };
  }
  if (kind === 'overlay' || kind === null) {
    return { adapterKind: 'overlay', kind: kind || 'overlay', schema: typeof snap.schema === 'string' ? snap.schema : null, schemaOk: true };
  }
  return { adapterKind: 'overlay', kind, schema: typeof snap.schema === 'string' ? snap.schema : null, schemaOk: false };
}

/**
 * AIR1 boot 硬门判定（fail-closed）。
 * 输入采集快照（collectAuditSnapshotInPage 的返回 + datasetState）与等待结果，
 * 返回 { bootError, adapterKind, schema, datasetState, adapterError, renderedTextPresent, renderedTextCount }。
 * bootError 非 null 即该 case fail-closed（不做文本/像素判定）。
 * 判定顺序：等待超时 → adapter.error 非空 → datasetState='error' → schema 不符 →
 * datasetState 非 'ready'（缺失/非 ready 均不认，防 ready 假信号）→ renderedText 非数组。
 * 注意：等待阶段已等到 ready===true 才继续采集；此处再核 dataset，任一不一致都 fail。
 */
export function evaluateAir1Boot(snapshot, options = {}) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const classified = classifyAdapterKind(snap);
  const datasetState = typeof snap.datasetState === 'string' ? snap.datasetState : null;
  const adapterError = snap.error !== null && snap.error !== undefined && snap.error !== ''
    ? String(snap.error && typeof snap.error === 'object' && snap.error.message ? snap.error.message : snap.error)
    : null;
  const renderedTextPresent = Array.isArray(snap.renderedText);
  const renderedTextCount = renderedTextPresent ? snap.renderedText.length : 0;
  let bootError = null;
  if (options.timedOut === true) {
    bootError = `AIR1 boot 等待超时（dataset.auditAdapterState=${datasetState || '缺失'}，ready 未置真）`;
  } else if (classified.adapterKind !== 'air1') {
    bootError = null; // 非 AIR1 页面不在本判定范围（旧 overlay 路径自有 boot 判定）
  } else if (adapterError) {
    bootError = `AIR1 adapter 报错（__auditAdapter.error）: ${adapterError}`;
  } else if (datasetState === AIR1_DATASET_ERROR) {
    bootError = 'AIR1 页面 dataset.auditAdapterState="error"（适配页启动失败）';
  } else if (!classified.schemaOk) {
    bootError = `AIR1 adapter schema 不符：期望 "${AIR1_SCHEMA}"，实得 ${JSON.stringify(classified.schema)}`;
  } else if (datasetState !== AIR1_DATASET_READY) {
    bootError = `AIR1 dataset.auditAdapterState 非 "ready"（实得 ${JSON.stringify(datasetState)}，缺失/未置位均 fail-closed）`;
  } else if (!renderedTextPresent) {
    bootError = 'AIR1 renderedText 缺失（非数组），整页零 DOM UI 无降级通道，fail-closed';
  }
  return {
    bootError,
    adapterKind: classified.adapterKind,
    kind: classified.kind,
    schema: classified.schema,
    schemaOk: classified.schemaOk,
    datasetState,
    adapterError,
    renderedTextPresent,
    renderedTextCount,
  };
}

/**
 * AIR1 文本证据（fail-closed）：只接受 __auditAdapter.renderedText，禁止降级 DOM。
 * - renderedText 非数组 / 空数组 → degraded=true 且空原因（由 evaluateCaseGate 的
 *   degraded 口径 + 本函数 emptyRenderedTextReason 共同判 fail）；
 * - 每项 source 强制视为 'webgl'（全部纳入编造拦截，防编造）；contractSource 保留原值供审计；
 * - rect 非法项计入 invalidRectCount 并从 recall 候选剔除（computeRecall 本就要求合法 rect）。
 * 返回 { renderedTexts, webglTexts, degraded, snapshotLevel, emptyRenderedText, invalidRectCount, unknownSourceCount }。
 */
export function deriveAir1TextEvidence(snapshot) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const raw = Array.isArray(snap.renderedText) ? snap.renderedText : null;
  if (!raw) {
    return {
      renderedTexts: [],
      webglTexts: [],
      degraded: true,
      snapshotLevel: 'air1-renderedText-missing',
      emptyRenderedText: true,
      invalidRectCount: 0,
      unknownSourceCount: 0,
    };
  }
  const items = raw.map((item) => {
    if (typeof item === 'string') {
      return { text: normalizeText(item), rect: null, source: 'webgl', contractSource: 'webgl', occluded: false };
    }
    if (!item || typeof item !== 'object') {
      return { text: null, rect: null, source: 'webgl', contractSource: 'unknown', occluded: false };
    }
    const contractSource = item.source === 'webgl' || item.source === 'dom' ? item.source : 'unknown';
    const rect = normalizeAir1Rect(item.rect);
    return {
      text: normalizeText(item.text),
      rect,
      source: 'webgl',
      contractSource,
      occluded: item.occluded === true,
    };
  });
  const valid = items.filter((it) => it.text !== null && Array.isArray(it.rect));
  const invalidRectCount = items.length - valid.length;
  const empty = raw.length === 0;
  return {
    renderedTexts: items,
    webglTexts: items.slice(),
    degraded: empty,
    snapshotLevel: empty ? 'air1-renderedText-empty' : 'renderedText',
    emptyRenderedText: empty,
    invalidRectCount,
    unknownSourceCount: items.filter((it) => it.contractSource === 'unknown').length,
  };
}

function normalizeAir1Rect(rect) {
  if (Array.isArray(rect) && rect.length >= 4 && rect.slice(0, 4).every((v) => typeof v === 'number' && Number.isFinite(v))) {
    return [rect[0], rect[1], rect[2], rect[3]];
  }
  return null;
}

/**
 * AIR1 文本三硬门 + 去重（recall/编造/重叠/重复），口径与旧 overlay 路径一致：
 * recall≥0.98、编造=0（全部 webgl 项纳入）、重叠=0、重复渲染=0。
 * 空 renderedText 时 recall 直接算（候选为空 → recall=0，除非源文本为空，空源由 emptyRenderedText 单独 fail-closed）。
 */
export function evaluateAir1Texts(sourceTexts, air1Evidence, pageInnerText, thresholds) {
  const evidence = air1Evidence && typeof air1Evidence === 'object' ? air1Evidence : deriveAir1TextEvidence({});
  const overlapRatioMin = thresholds && typeof thresholds.overlapRatioMin === 'number' ? thresholds.overlapRatioMin : 0.25;
  const recallResult = computeRecall(sourceTexts, evidence.renderedTexts);
  const fabricated = findFabricatedTexts(evidence.webglTexts, sourceTexts, pageInnerText || '');
  const overlaps = countTextOverlaps(evidence.renderedTexts, { overlapRatioMin });
  const dup = countDuplicateRenderedTexts(evidence.renderedTexts);
  return {
    recall: recallResult.recall,
    recallTotal: recallResult.total,
    recallMatched: recallResult.matched,
    missingTexts: recallResult.missingTexts,
    fabricatedTexts: fabricated,
    textOverlapCount: overlaps.textOverlapCount,
    totalOverlapPairs: overlaps.totalOverlapPairs,
    textOverlaps: overlaps.textOverlaps,
    duplicateRenderedCount: dup.duplicateCount,
    duplicateRenderedSamples: dup.samples,
    degradedSnapshot: evidence.degraded === true,
    snapshotLevel: evidence.snapshotLevel,
    emptyRenderedText: evidence.emptyRenderedText === true,
    invalidRectCount: evidence.invalidRectCount || 0,
    unknownSourceCount: evidence.unknownSourceCount || 0,
  };
}

/**
 * AIR1 整页帧像素门（tol24 口径）。复用 air-visual-diff 的 computeVisualDiff，
 * 以 tolerance=24 计算 diffRatio/inkMass/maxDelta/meanAbsDiff。
 * fail 条件（任一）：diff 非有限数、diffRatio > air1DiffRatioMax、meanAbsDiff > air1MeanAbsMax。
 * maxChannelDiff 仅留档不设门（单像素 AA 尖峰不构成整帧回归），diffRatio/meanAbs 才是整帧口径。
 * tolerance 只认默认 24：调用方传其他 tol（含 >24）一律回退 24 并在 notes 标注（防借 tol 放水）。
 * 返回 { pass, reasons, metrics:{tolerance, diffRatio, diffPixels, totalPixels, inkMass, maxDelta, meanAbsDiff}, thresholds }。
 * 尺寸不一致由 computeVisualDiff 抛 RangeError，调用方须 catch 后以 bootError fail-closed（见 main-screen-gate）。
 */
export function evaluateAir1PixelDiff(originalImg, airImg, thresholds = {}) {
  const t = thresholds && typeof thresholds === 'object' ? thresholds : {};
  const diffRatioMax = typeof t.air1DiffRatioMax === 'number' && Number.isFinite(t.air1DiffRatioMax)
    ? t.air1DiffRatioMax : AIR1_PIXEL_DEFAULTS.diffRatioMax;
  const meanAbsMax = typeof t.air1MeanAbsMax === 'number' && Number.isFinite(t.air1MeanAbsMax)
    ? t.air1MeanAbsMax : AIR1_PIXEL_DEFAULTS.meanAbsMax;
  const requestedTolerance = typeof t.air1Tolerance === 'number' && Number.isFinite(t.air1Tolerance) ? t.air1Tolerance : AIR1_PIXEL_DEFAULTS.tolerance;
  const tolerance = requestedTolerance === AIR1_PIXEL_DEFAULTS.tolerance ? AIR1_PIXEL_DEFAULTS.tolerance : AIR1_PIXEL_DEFAULTS.tolerance;
  const tolNote = requestedTolerance === AIR1_PIXEL_DEFAULTS.tolerance ? null : `air1Tolerance 请求 ${requestedTolerance} 已夹回口径值 ${AIR1_PIXEL_DEFAULTS.tolerance}（防借 tol 放水）`;
  const diff = computeVisualDiff(originalImg, airImg, { tolerance });
  const metrics = {
    tolerance,
    diffRatio: diff.diffRatio,
    diffPixels: diff.diffPixels,
    totalPixels: diff.totalPixels,
    countedPixels: diff.countedPixels,
    inkMass: diff.inkMass,
    maxDelta: diff.maxChannelDiff,
    meanAbsDiff: diff.meanAbsDiff,
  };
  const reasons = [];
  const finite = (v) => typeof v === 'number' && Number.isFinite(v);
  if (!finite(diff.diffRatio)) {
    reasons.push('AIR1 tol24 diffRatio 非有限数，fail-closed');
  } else if (diff.diffRatio > diffRatioMax) {
    reasons.push(`AIR1 tol24 diffRatio ${diff.diffRatio} > ${diffRatioMax}（整页帧差异超限，白屏/错位/严重渲染回归特征）`);
  }
  if (!finite(diff.meanAbsDiff)) {
    reasons.push('AIR1 meanAbsDiff 非有限数，fail-closed');
  } else if (diff.meanAbsDiff > meanAbsMax) {
    reasons.push(`AIR1 meanAbsDiff ${diff.meanAbsDiff} > ${meanAbsMax}（整帧平均色差超限）`);
  }
  return {
    pass: reasons.length === 0,
    reasons,
    metrics,
    thresholds: { tolerance, diffRatioMax, meanAbsMax },
    tolNote,
    diffBoundingBox: diff.diffBoundingBox,
    topRegions: (diff.topRegions || []).slice(0, 8),
  };
}

/**
 * flow 步骤的 AIR1 文案映射（flow-cases 每步新增 text 字段，selector 保留供 overlay 路径）。
 * 返回该步在 AIR1 页面应点击的文案候选：优先 step.text，缺失时按 selector 启发式推断
 * （见 resolveFlowStepText）。无候选返回 null（该步在 AIR1 路径 notApplicable→fail-closed）。
 */
export function resolveFlowStepText(step) {
  if (!step || typeof step !== 'object') return null;
  if (typeof step.text === 'string' && step.text.trim()) return step.text.trim();
  const sel = typeof step.selector === 'string' ? step.selector : '';
  const lower = sel.toLowerCase();
  if (lower.includes('tutorial-start')) return '教程开始';
  if (lower.includes('level-card')) return '第一关';
  if (lower.includes('btn-campaign')) return '战役模式';
  if (lower.includes('diff-card') || lower.includes('difficulty')) return '普通';
  if (lower.includes('data-act="play"') || lower.includes("data-act='play'") || lower.includes('data-action="play"') || lower.includes("data-action='play'")) return '开始游戏';
  if (lower.includes('start-btn')) return '开始游戏';
  if (lower.includes('primary') || lower.includes('menu-nav')) return '开始游戏';
  return null;
}

/** 步骤的期望后续文案（点击后 renderedText 应出现）：step.expectText 优先，其次整 flow 映射表。 */
export function resolveFlowExpectText(flowCase) {
  if (!flowCase || typeof flowCase !== 'object') return null;
  if (typeof flowCase.expectText === 'string' && flowCase.expectText.trim()) return flowCase.expectText.trim();
  const exp = flowCase.expect && typeof flowCase.expect === 'object' ? flowCase.expect : {};
  // 按可见性断言的语义给出后状态文案探针（仅作“后续文案出现”证据，不代替 expect 本身）。
  if (Array.isArray(exp.visible) && exp.visible.length > 0) {
    const sel = String(exp.visible[0]).toLowerCase();
    if (sel.includes('hud')) return '暂停';
  }
  if (Array.isArray(exp.anyVisible) && exp.anyVisible.some((s) => String(s).toLowerCase().includes('hud'))) return '暂停';
  if (Array.isArray(exp.visible) && exp.visible.some((s) => String(s).toLowerCase().includes('screen-battle'))) return '开始战斗';
  return null;
}

/**
 * 在 AIR1 renderedText 中按文案找可点击 rect 中心（纯函数，供 Node 侧与浏览器侧共用逻辑复刻）。
 * 匹配口径：去空白后精确相等优先，其次包含（与 CTA 定位口径一致）。
 * 返回 { x, y, text, rect } 或 null（未找到 → 不可映射）。
 */
export function findAir1ClickablePoint(renderedText, targetText) {
  const list = Array.isArray(renderedText) ? renderedText : [];
  const target = normalizeText(targetText);
  if (!target) return null;
  const flat = target.replace(/\s+/g, '');
  let exact = null;
  let fuzzy = null;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const text = normalizeText(item.text);
    if (!text) continue;
    const rect = normalizeAir1Rect(item.rect);
    if (!rect || !(rect[2] > 1 && rect[3] > 1)) continue;
    const itemFlat = text.replace(/\s+/g, '');
    const hit = { x: rect[0] + rect[2] / 2, y: rect[1] + rect[3] / 2, text, rect };
    if (itemFlat === flat) {
      if (!exact) exact = hit;
    } else if (!fuzzy && (itemFlat.includes(flat) || flat.includes(itemFlat))) {
      fuzzy = hit;
    }
    if (exact) break;
  }
  return exact || fuzzy;
}

/** renderedText 是否包含期望后续文案（去空白后相等或包含）。 */
export function renderedTextContains(renderedText, targetText) {
  const target = normalizeText(targetText);
  if (!target) return false;
  const flatTarget = target.replace(/\s+/g, '');
  const list = Array.isArray(renderedText) ? renderedText : [];
  for (const item of list) {
    const text = normalizeText(item && typeof item === 'object' ? item.text : item);
    if (!text) continue;
    const flat = text.replace(/\s+/g, '');
    if (flat === flatTarget || flat.includes(flatTarget) || flatTarget.includes(flat)) return true;
  }
  return false;
}

/**
 * 浏览器侧采集（page.evaluate 序列化函数）：读 __auditAdapter 全量契约字段 + dataset 状态。
 * 与 collectAuditSnapshotInPage 并行存在：本函数只新增 kind/schema/error/datasetState 字段，
 * 不改变旧函数任何返回字段口径（旧测试钉住 refresh 同步语义，见 snapshot-refresh-sync）。
 */
export async function collectAir1SnapshotInPage() {
  const before = typeof window !== 'undefined' ? window.__auditAdapter : null;
  if (before && before.ready === true && typeof before.refresh === 'function') {
    try { before.refresh(); } catch { /* refresh 异常时仍读当前快照，由硬门如实裁决 */ }
  }
  const adapter = window.__auditAdapter || null;
  const datasetState = document.documentElement && document.documentElement.dataset
    ? (document.documentElement.dataset.auditAdapterState || null)
    : null;
  let adapterError = null;
  if (adapter && adapter.error !== null && adapter.error !== undefined && adapter.error !== '') {
    adapterError = String(adapter.error && typeof adapter.error === 'object' && adapter.error.message ? adapter.error.message : adapter.error);
  }
  return {
    ready: adapter ? adapter.ready : undefined,
    hasAdapter: Boolean(adapter),
    kind: adapter && typeof adapter.kind === 'string' ? adapter.kind : null,
    schema: adapter && typeof adapter.schema === 'string' ? adapter.schema : null,
    error: adapterError,
    datasetState,
    hasAirCanvas: Boolean(document.getElementById('air-canvas')),
    renderedText: adapter && Array.isArray(adapter.renderedText) ? adapter.renderedText : null,
  };
}

/**
 * 浏览器侧 flow 点击点定位（page.evaluate 序列化函数）：只读 __auditAdapter.renderedText，
 * 按文案找 rect 中心；零 DOM 查询（不查 selector、不读 DOM 文本），找不到返回 null。
 */
export function findAir1ClickPointInPage(targetText) {
  const adapter = window.__auditAdapter || null;
  const list = adapter && Array.isArray(adapter.renderedText) ? adapter.renderedText : [];
  const norm = (t) => String(t || '').replace(/\s+/g, ' ').trim();
  const target = norm(targetText);
  if (!target) return null;
  const flatTarget = target.replace(/\s+/g, '');
  let fuzzy = null;
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== 'object') continue;
    const text = norm(item.text);
    if (!text) continue;
    const r = item.rect;
    if (!Array.isArray(r) || r.length < 4 || !(r[2] > 1 && r[3] > 1)) continue;
    const flat = text.replace(/\s+/g, '');
    const pt = { x: r[0] + r[2] / 2, y: r[1] + r[3] / 2, text, rect: [r[0], r[1], r[2], r[3]] };
    if (flat === flatTarget) return pt;
    if (!fuzzy && (flat.includes(flatTarget) || flatTarget.includes(flat))) fuzzy = pt;
  }
  return fuzzy;
}

/**
 * 浏览器侧 flow 后续文案探针（page.evaluate 序列化函数）：等待 renderedText 出现期望文案。
 * 入参 { text, forWait }：forWait=true 时返回 boolean（供 waitForFunction），否则返回 { ok, seen }。
 */
export function air1ExpectTextInPage(payload) {
  const data = payload || {};
  const target = String(data.text || '').replace(/\s+/g, ' ').trim();
  const adapter = window.__auditAdapter || null;
  const list = adapter && Array.isArray(adapter.renderedText) ? adapter.renderedText : [];
  const flatTarget = target.replace(/\s+/g, '');
  let seen = false;
  if (flatTarget) {
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      const text = item && typeof item === 'object' ? String(item.text || '').replace(/\s+/g, ' ').trim() : '';
      if (!text) continue;
      const flat = text.replace(/\s+/g, '');
      if (flat === flatTarget || flat.includes(flatTarget) || flatTarget.includes(flat)) { seen = true; break; }
    }
  }
  if (data.forWait === true) return seen;
  return { ok: seen, seen };
}
