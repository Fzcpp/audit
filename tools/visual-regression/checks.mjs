/**
 * 主界面视觉/文本回归门的纯函数判定核心（纯 Node、无浏览器、无文件 IO）。
 *
 * 输入统一约定：
 *  - 文本项 { text, rect:[x,y,w,h], source? }，rect 为 CSS 像素（viewport 坐标），
 *    source 取 'webgl' | 'dom'，缺省按 'dom'（DOM 可见文本采集用）；
 *  - 像素图 { width, height, data } 为 RGBA8 数组（纯 JS 结构，不依赖 pngjs，
 *    CLI 层用 pngjs 解出后喂进来），data 为 Uint8Array 或普通数组。
 *
 * 硬检查口径（与 main-screen-gate.mjs 的报告/阈值一字对应）：本门只认终态
 * AIR1 适配页（kind==='air1-webgl2'，CONTRACT.md §2）。kind 缺失/非 air1-webgl2
 * 一律 fail-closed（missing-adapter），不存在旧 DOM overlay 回退口径。
 *  1. recall：原版每条应覆盖文本须在 Audit renderedText 中找到「rect 相交
 *     （中心点落入对方框 或 IoU > 0.2）且字符串相等或互相包含（去空白后）」的项；
 *  2. fabricatedTexts：Audit WebGL 层画出的文本（source==='webgl'）中，规范化
 *     后长度>=2 且非纯数字、并且在原版可见文本与原版全文 innerText 中都不出现
 *     的字符串——直接拦截（label/value/cost 这类英文占位符不放过）；
 *  3. textOverlaps：不同文本框两两相交，交叠比 > 0.25 且中心距 > 较小框高*0.35；
 *     任一矩形项带 occluded:true（中心被无关不透明覆盖层遮挡，像素不在屏重叠）跳过该对；
 *  4. 整页帧像素对拍（tol24，由 air1.mjs 的 evaluateAir1PixelDiff 担任）：两边都不
 *     隐藏 canvas，diffRatio <= 0.02 且 meanAbsDiff <= 4。
 *
 * 阈值策略（DEFAULT_GATE_THRESHOLDS）：初版阈值，合并前可按实测基线收紧；
 * resolveGateThresholds 只允许收紧（取 min），绝不允许调用方放宽。
 */

export const GATE_SCHEMA = 'audit-main-screen-visual-gate/1';

// AIR1 浏览器适配页契约（终态：零 DOM UI，整页只有引擎 #air-canvas，原游戏在虚拟文档中运行）。
// 唯一受支持 adapter kind 是 'air1-webgl2'；其余（含缺失）一律 missing-adapter fail-closed（见 CONTRACT.md §2）。
export const AIR1_ADAPTER_KIND = 'air1-webgl2';
export const AIR1_ADAPTER_SCHEMA = 'audit-air1-adapter/1';
export const MISSING_ADAPTER_KIND = 'missing-adapter';

export const DEFAULT_GATE_THRESHOLDS = Object.freeze({
  // 原版应覆盖文本 → Audit renderedText 命中率下限（理想 1.0）。
  recallMin: 0.98,
  // 整页对拍可比面积下限恒为 1（无掩码整帧）；保留键位仅作历史阈值表兼容，evaluator 恒查 >=1。
  comparableAreaMinRatio: 1,
  // 文本重叠：交叠面积 / min(面积A, 面积B) 超过该值且中心距超过条件才记重叠。
  overlapRatioMin: 0.25,
  // Audit 页 __auditAdapter.ready 等待超时（ms）。
  bootTimeoutMs: 25000,
  // ---- AIR1 整页帧对拍（唯一路径：kind==='air1-webgl2'）。
  // 阈值来源：tol24=24 取 tools/air-visual-diff/suite-gate.mjs TOL24_THRESHOLD（suite 的 tol24 口径：像素
  // 最大信道差 >24 计数，容忍 WebGL/字体 AA 的低幅抗锯齿漂移；只对真实错位/白屏/整屏色变敏感）。
  // diffRatioMax=0.02 与 suite-gate DEFAULT_SUITE 各游戏 boot 屏幕界 tol24Max=0.02 同值（初始值，见合同 §2.3）；
  // meanAbsMax=4 同 suite boot 屏幕界 meanAbsMax=4。阈值只准收紧（resolveGateThresholds min 化）。
  air1Tolerance: 24,
  air1DiffRatioMax: 0.02,
  air1MeanAbsMax: 4,
});

const STRICT_ONLY_KEYS = new Set([
  'recallMin', 'comparableAreaMinRatio',
  'air1DiffRatioMax', 'air1MeanAbsMax',
]);

/**
 * 合并调用方覆盖阈值：只准收紧（min），放宽请求被夹回默认值并在 notes 里如实列明。
 * 返回 { thresholds, notes }，notes 为被拒绝放宽项的说明数组。
 */
export function resolveGateThresholds(overrides = {}) {
  const thresholds = { ...DEFAULT_GATE_THRESHOLDS };
  const notes = [];
  if (overrides && typeof overrides === 'object') {
    for (const [key, value] of Object.entries(overrides)) {
      if (!(key in DEFAULT_GATE_THRESHOLDS)) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        notes.push(`阈值 ${key}=${String(value)} 非法（须为 >=0 有限数），已回退默认 ${DEFAULT_GATE_THRESHOLDS[key]}`);
        continue;
      }
      if (STRICT_ONLY_KEYS.has(key)) {
        // 下限型阈值（recallMin/comparableAreaMinRatio）：值越大越严，只能抬高；
        // 上限型阈值（air1DiffRatioMax/air1MeanAbsMax）：值越小越严，只能调低。
        // air1Tolerance 不在 STRICT_ONLY_KEYS：tol 属于度量口径（与 suite-gate TOL24_THRESHOLD 对齐），
        // 允许解析但 evaluateCaseGate 只认等于默认 24 的度量（见 evaluateAir1PixelDiff），防借 tol 放水。
        if (key === 'recallMin' || key === 'comparableAreaMinRatio') {
          if (value < DEFAULT_GATE_THRESHOLDS[key]) {
            notes.push(`阈值 ${key} 只准收紧：请求 ${value} 小于默认 ${DEFAULT_GATE_THRESHOLDS[key]}（放宽），已夹回默认`);
            thresholds[key] = DEFAULT_GATE_THRESHOLDS[key];
          } else {
            thresholds[key] = value;
          }
        } else if (value > DEFAULT_GATE_THRESHOLDS[key]) {
          notes.push(`阈值 ${key} 只准收紧：请求 ${value} 大于默认 ${DEFAULT_GATE_THRESHOLDS[key]}（放宽），已夹回默认`);
          thresholds[key] = DEFAULT_GATE_THRESHOLDS[key];
        } else {
          thresholds[key] = value;
        }
      } else {
        thresholds[key] = value;
      }
    }
  }
  return { thresholds: Object.freeze(thresholds), notes };
}

/** 文本规范化：折叠空白并去首尾；返回 null 表示无效（非字符串/空）。 */
export function normalizeText(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > 0 ? text : null;
}

/** 纯数字（含小数/千分位逗号/百分号/正负号）判定。 */
export function isPureNumberText(text) {
  if (typeof text !== 'string') return false;
  const t = text.replace(/\s/g, '');
  if (t === '') return false;
  return /^[+-]?\d[\d,]*(?:\.\d+)?%?$/.test(t);
}

/** 含中文（CJK 统一表意/扩展A/兼容字符）判定。 */
export function hasCjkText(text) {
  return typeof text === 'string' && /[一-鿿㐀-䶿豈-﫿]/.test(text);
}

/**
 * 应覆盖文本筛选：长度>=2 或含中文字符的原版可见文本才要求命中；
 * 单字符非中文装饰符号（图标字、分隔符）单独统计、不强求。
 */
export function isRequiredSourceText(item) {
  const text = item && typeof item.text === 'string' ? item.text.replace(/\s+/g, ' ').trim() : '';
  if (text.length === 0) return false;
  return text.length >= 2 || hasCjkText(text);
}

function rectOf(item) {
  const r = item && Array.isArray(item.rect) ? item.rect : null;
  if (!r || r.length < 4 || r.some((v) => typeof v !== 'number' || !Number.isFinite(v))) return null;
  return { x: r[0], y: r[1], w: r[2], h: r[3] };
}

function rectCenter(r) {
  return { x: r.x + r.w / 2, y: r.y + r.h / 2 };
}

function pointInRect(px, py, r) {
  return px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h;
}

function rectIntersection(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x;
  const h = Math.min(a.y + a.h, b.y + b.h) - y;
  if (w <= 0 || h <= 0) return 0;
  return w * h;
}

function rectIou(a, b) {
  const inter = rectIntersection(a, b);
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

/** 两 rect 是否「相交」：中心点落在对方框内，或 IoU > 0.2（与 recall 口径一致）。 */
export function rectsIntersect(rectA, rectB) {
  const a = Array.isArray(rectA) ? { x: rectA[0], y: rectA[1], w: rectA[2], h: rectA[3] } : rectA;
  const b = Array.isArray(rectB) ? { x: rectB[0], y: rectB[1], w: rectB[2], h: rectB[3] } : rectB;
  if (!a || !b) return false;
  const ca = rectCenter(a);
  const cb = rectCenter(b);
  return pointInRect(ca.x, ca.y, b) || pointInRect(cb.x, cb.y, a) || rectIou(a, b) > 0.2;
}

function textsMatch(sourceText, candidateText) {
  const a = typeof sourceText === 'string' ? sourceText.replace(/\s+/g, '') : '';
  const b = typeof candidateText === 'string' ? candidateText.replace(/\s+/g, '') : '';
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}

/**
 * 硬检查 1 — 文字完整性 recall。
 * sourceTexts：原版可见文本 [{text, rect}]；renderedTexts：Audit 最终呈现文本
 * [{text, rect, source?}]（含 WebGL 画的与 DOM 留画的，契约见 CONTRACT.md）。
 * 返回 { recall, total, matched, missingTexts:[{text, rect}], matchedTexts:[{text, rect}] }。
 * 条目无合法 rect 时不参与几何匹配（几何相交无法成立），单字符装饰由 isRequiredSourceText 排除。
 */
export function computeRecall(sourceTexts, renderedTexts) {
  const sources = Array.isArray(sourceTexts) ? sourceTexts.filter(isRequiredSourceText) : [];
  const candidates = (Array.isArray(renderedTexts) ? renderedTexts : [])
    .map((item) => ({ item, text: normalizeText(item && item.text), rect: rectOf(item) }))
    .filter((c) => c.text !== null && c.rect !== null && c.rect.w > 0 && c.rect.h > 0);
  const missingTexts = [];
  const matchedTexts = [];
  for (const source of sources) {
    const sourceRect = rectOf(source);
    const sourceText = normalizeText(source.text);
    let hit = false;
    if (sourceRect && sourceRect.w > 0 && sourceRect.h > 0) {
      for (const candidate of candidates) {
        if (textsMatch(sourceText, candidate.text) && rectsIntersect(sourceRect, candidate.rect)) {
          hit = true;
          break;
        }
      }
    }
    if (hit) {
      matchedTexts.push({ text: sourceText, rect: source.rect });
    } else {
      missingTexts.push({ text: sourceText, rect: source && source.rect ? source.rect : null });
    }
  }
  const total = sources.length;
  const matched = matchedTexts.length;
  return {
    recall: total === 0 ? 1 : matched / total,
    total,
    matched,
    missingTexts,
    matchedTexts,
  };
}

/**
 * 硬检查 2 — 编造占位文本拦截。
 * webglTexts：Audit WebGL 层画出的文本（renderedText 中 source==='webgl' 的项，
 * 或旧接口 drawnTexts/drawnTextRuns）；sourceTexts：原版可见文本；
 * pageInnerText：原版全文 innerText（兜底语料，原版 HTML 里出现过的字符串不算编造）。
 * 判定：规范化后长度>=2、非纯数字、且在原版可见文本与全文中都不出现 → 编造。
 * 「出现」口径：去空白后精确相等，或纯数字变化外双方互相包含——纯数字项已先排除，
 * 因此 'label' 之类标识符样式字符串只要原版文本里没有就判编造，不放过英文占位符。
 */
export function findFabricatedTexts(webglTexts, sourceTexts, pageInnerText) {
  const sourceSet = new Set();
  for (const item of Array.isArray(sourceTexts) ? sourceTexts : []) {
    const t = normalizeText(item && item.text);
    if (t) sourceSet.add(t.replace(/\s+/g, ''));
  }
  const innerTextFlat = typeof pageInnerText === 'string' ? pageInnerText.replace(/\s+/g, '') : '';
  const fabricated = [];
  const seen = new Set();
  for (const item of Array.isArray(webglTexts) ? webglTexts : []) {
    const raw = typeof item === 'string' ? item : normalizeText(item && item.text);
    if (!raw) continue;
    const text = raw.replace(/\s+/g, ' ').trim();
    if (text.length < 2) continue;
    if (isPureNumberText(text)) continue;
    const flat = text.replace(/\s+/g, '');
    if (seen.has(flat)) continue;
    seen.add(flat);
    let appearsInSource = false;
    for (const s of sourceSet) {
      if (s === flat || s.includes(flat) || flat.includes(s)) {
        appearsInSource = true;
        break;
      }
    }
    if (!appearsInSource && innerTextFlat.length > 0 && innerTextFlat.includes(flat)) {
      appearsInSource = true;
    }
    if (!appearsInSource) {
      fabricated.push({
        text,
        rect: item && item.rect ? item.rect : null,
        source: item && typeof item === 'object' && item.source ? item.source : 'webgl',
      });
    }
  }
  return fabricated;
}

export function countTextOverlaps(renderedTexts, options = {}) {
  const overlapRatioMin = typeof options.overlapRatioMin === 'number' ? options.overlapRatioMin : DEFAULT_GATE_THRESHOLDS.overlapRatioMin;
  const maxPairs = typeof options.maxPairs === 'number' && options.maxPairs > 0 ? options.maxPairs : 20;
  const items = (Array.isArray(renderedTexts) ? renderedTexts : [])
    .map((item) => ({ item, text: normalizeText(item && item.text), rect: rectOf(item) }))
    .filter((c) => c.text !== null && c.rect !== null && c.rect.w > 0 && c.rect.h > 0);
  const overlaps = [];
  for (let i = 0; i < items.length; i += 1) {
    const a = items[i];
    for (let j = i + 1; j < items.length; j += 1) {
      const b = items[j];
      if (a.item.occluded === true || b.item.occluded === true) continue;
      const inter = rectIntersection(a.rect, b.rect);
      if (inter <= 0) continue;
      const areaA = a.rect.w * a.rect.h;
      const areaB = b.rect.w * b.rect.h;
      const minArea = Math.min(areaA, areaB);
      if (minArea <= 0) continue;
      const ratio = inter / minArea;
      if (!(ratio > overlapRatioMin)) continue;
      // 同文且几乎全等：同一字符串被两个通道重复上报，去重不计重叠。
      if (a.text === b.text && rectIou(a.rect, b.rect) > 0.9) continue;
      const ca = rectCenter(a.rect);
      const cb = rectCenter(b.rect);
      const distance = Math.hypot(ca.x - cb.x, ca.y - cb.y);
      const minHeight = Math.min(a.rect.h, b.rect.h);
      if (!(distance > minHeight * 0.35)) continue;
      overlaps.push({
        a: { text: a.text, rect: a.item.rect },
        b: { text: b.text, rect: b.item.rect },
        ratio,
        intersection: inter,
        centerDistance: distance,
        minHeight,
      });
    }
  }
  overlaps.sort((p, q) => q.ratio - p.ratio);
  const trimmed = overlaps.slice(0, maxPairs);
  return { textOverlapCount: trimmed.length, textOverlaps: trimmed, totalOverlapPairs: overlaps.length };
}


export function countDuplicateRenderedTexts(renderedTexts, options = {}) {
  const ratioMin = typeof options.ratioMin === 'number' ? options.ratioMin : 0.8;
  const maxSamples = typeof options.maxSamples === 'number' && options.maxSamples > 0 ? options.maxSamples : 5;
  const items = [];
  for (const item of Array.isArray(renderedTexts) ? renderedTexts : []) {
    if (!item || item.occluded === true) continue;
    const text = normalizeText(item.text);
    if (!text || text.length < 2) continue;
    const r = rectOf(item);
    if (!r || !(r.w > 0 && r.h > 0)) continue;
    items.push({ item, text, rect: r });
  }
  let duplicateCount = 0;
  const samples = [];
  for (let i = 0; i < items.length; i += 1) {
    const a = items[i];
    for (let j = i + 1; j < items.length; j += 1) {
      const b = items[j];
      if (a.text !== b.text) continue;
      const inter = rectIntersection(a.rect, b.rect);
      if (inter <= 0) continue;
      const minArea = Math.min(a.rect.w * a.rect.h, b.rect.w * b.rect.h);
      if (minArea <= 0) continue;
      if (inter / minArea >= ratioMin) {
        duplicateCount += 1;
        if (samples.length < maxSamples) samples.push(a.text);
      }
    }
  }
  return { duplicateCount, samples };
}

/**
 * 单 case 硬门评估（fail-closed：任一指标缺失/非有限数直接判失败并写 reasons）。
 * 本门只认终态 AIR1 适配页：metrics.adapterKind 必须为 'air1'（kind==='air1-webgl2'），
 * 其余（含缺失，归一为 'missing-adapter'）一律 fail-closed，不存在 overlay 回退口径。
 * metrics：{ adapterKind, recall, fabricatedTexts:[], textOverlapCount, duplicateRenderedCount?,
 *            comparableRatio（整帧对拍恒 1）, degradedSnapshot?, bootError?, pageErrorsAfterClick?,
 *            auditPageErrors?, emptyRenderedText?, air1PixelDiff?, air1FlowPass? }
 * options.thresholds：已 resolve 的阈值（默认 DEFAULT_GATE_THRESHOLDS）；
 * options.allowDegradedSnapshot：显式允许降级快照通过文本硬检查（默认 false；AIR1 空文本恒 fail，不经此放行）。
 * 返回 { pass, reasons:[], unverified:[], checks:{recallPass, fabricatedPass, overlapPass, areaPass,
 *        degraded, duplicateTextPass, air1BootPass, air1TextPass, air1PixelPass, air1FlowPass} }。
 */
export function evaluateCaseGate(metrics, options = {}) {
  const thresholds = options.thresholds && typeof options.thresholds === 'object'
    ? { ...DEFAULT_GATE_THRESHOLDS, ...options.thresholds }
    : { ...DEFAULT_GATE_THRESHOLDS };
  const allowDegraded = options.allowDegradedSnapshot === true;
  const reasons = [];
  const unverified = [];
  const checks = {
    recallPass: false,
    fabricatedPass: false,
    overlapPass: false,
    areaPass: false,
    degraded: false,
    duplicateTextPass: true,
    air1BootPass: false,
    air1TextPass: false,
    air1PixelPass: false,
    air1FlowPass: null,
  };
  if (!metrics || typeof metrics !== 'object') {
    return { pass: false, reasons: ['metrics 缺失，fail-closed'], unverified, checks };
  }
  const isAir1 = metrics.adapterKind === 'air1';
  if (!isAir1) {
    // 唯一受支持 adapter 是 air1-webgl2；缺失/未知 kind 一律 missing-adapter fail-closed，
    // 绝不再回退旧 DOM overlay 口径（旧路径已退役，见 CONTRACT.md §2）。
    reasons.push(`missing-adapter: adapterKind=${JSON.stringify(metrics.adapterKind ?? null)}（仅支持 kind=air1-webgl2，旧 overlay 模式已退役）`);
    checks.air1BootPass = false;
    checks.air1TextPass = false;
    checks.air1PixelPass = false;
    checks.air1FlowPass = null;
    return { pass: false, reasons, unverified, checks };
  }
  if (metrics.bootError) {
    reasons.push(`Audit 页 boot 失败: ${String(metrics.bootError)}`);
  }
  const degraded = metrics.degradedSnapshot === true;
  checks.degraded = degraded;
  if (degraded && !allowDegraded) {
    unverified.push('degradedSnapshot=true：renderedText 契约未暴露，三项文本硬检查无法严格判定（recall/fabricated/overlap 标 unverified）');
  }
  const finite = (v) => typeof v === 'number' && Number.isFinite(v);

  // recall
  if (!finite(metrics.recall)) {
    reasons.push('recall 缺失/非有限数，fail-closed');
  } else if (metrics.recall + 1e-9 < thresholds.recallMin) {
    reasons.push(`recall ${metrics.recall} < ${thresholds.recallMin}（文字完整性未达标）`);
  } else {
    checks.recallPass = true;
  }
  // fabricated
  const fabricated = Array.isArray(metrics.fabricatedTexts) ? metrics.fabricatedTexts : null;
  if (fabricated === null) {
    reasons.push('fabricatedTexts 缺失（非数组），fail-closed');
  } else if (fabricated.length > 0) {
    reasons.push(`编造占位文本 ${fabricated.length} 条: ${fabricated.slice(0, 5).map((f) => JSON.stringify(f && f.text)).join(', ')}`);
  } else {
    checks.fabricatedPass = true;
  }
  // overlap
  if (!finite(metrics.textOverlapCount)) {
    reasons.push('textOverlapCount 缺失/非有限数，fail-closed');
  } else if (metrics.textOverlapCount > 0) {
    reasons.push(`文字重叠 ${metrics.textOverlapCount} 对（硬门要求 0）`);
  } else {
    checks.overlapPass = true;
  }
  if (degraded && !allowDegraded) {
    checks.recallPass = false;
    checks.fabricatedPass = false;
    checks.overlapPass = false;
  }
  // comparable area：整页帧对拍恒comparableRatio=1；缺失/非有限/<1 fail-closed（防借 <1 值缩帧放水）。
  const areaRatio = finite(metrics.comparableRatio) ? metrics.comparableRatio
    : (finite(metrics.comparableAreaRatio) ? metrics.comparableAreaRatio : null);
  const minAreaRatio = finite(thresholds.comparableAreaMinRatio)
    ? Math.max(1, thresholds.comparableAreaMinRatio) : 1;
  if (!finite(areaRatio)) {
    reasons.push('可比像素面积占比（comparableRatio/comparableAreaRatio）缺失/非有限数，fail-closed');
  } else if (areaRatio + 1e-9 < minAreaRatio) {
    reasons.push(`可比像素面积占比 ${areaRatio} < ${minAreaRatio}（整帧对拍要求全帧，缩帧不放行）`);
  } else {
    checks.areaPass = true;
  }
  checks.duplicateTextPass = (typeof metrics.duplicateRenderedCount !== 'number' || metrics.duplicateRenderedCount === 0);
  if (!checks.duplicateTextPass) {
    const samples = Array.isArray(metrics.duplicateRenderedSamples)
      ? metrics.duplicateRenderedSamples.slice(0, 3).map((s) => JSON.stringify(s)).join(', ')
      : '';
    reasons.push(`同一文字被重复渲染/上报 ${metrics.duplicateRenderedCount} 对（同字矩形高度重叠）: ${samples}`);
  }
  // ---- AIR1 专属硬门（adapterKind==='air1' 已由上方 missing-adapter 守卫钉死）----
  // boot：dataset/ready/schema/error 已由采集层归一为 bootError（非空即 fail），此处再核
  // bootError 必须为空、pageErrors（整页报错）必须为 0。
  // 文本：空 renderedText 恒 fail（emptyRenderedText），degraded 口径之上再加严——
  //   AIR1 的 degraded 只来自 renderedText 缺失/空，不存在 DOM 降级可用，故不给 allowDegraded 放行口。
  // 像素：整页 tol24 门（air1PixelDiff 缺失/非有限数 fail-closed）。
  {
    const air1PageErrors = Array.isArray(metrics.auditPageErrors) ? metrics.auditPageErrors.length
      : (typeof metrics.auditPageErrorCount === 'number' ? metrics.auditPageErrorCount : null);
    if (metrics.bootPrecheckPass === true) {
      checks.air1BootPass = true;
    }
    if (air1PageErrors === null) {
      reasons.push('AIR1 auditPageErrors 缺失（非数组），fail-closed');
      checks.air1BootPass = false;
    } else if (air1PageErrors > 0) {
      reasons.push(`AIR1 页面报错 ${air1PageErrors} 个（硬门要求 0）: ${(metrics.auditPageErrors || []).slice(0, 3).join(' | ')}`);
      checks.air1BootPass = false;
    }
    if (metrics.emptyRenderedText === true) {
      reasons.push('AIR1 renderedText 为空（整页零 DOM UI 无降级通道），fail-closed');
      checks.air1TextPass = false;
    } else {
      // 三文本硬门 + 去重在 AIR1 路径下聚合为 air1TextPass（recall/fabricated/overlap 已按上文判定；
      // degraded=true 时上文已把三项置 false，故此处自然 false；allowDegraded 不放行 AIR1 空文本）。
      checks.air1TextPass = Boolean(checks.recallPass && checks.fabricatedPass && checks.overlapPass && checks.duplicateTextPass);
    }
    const air1Diff = metrics.air1PixelDiff && typeof metrics.air1PixelDiff === 'object' ? metrics.air1PixelDiff : null;
    if (!air1Diff || !finite(air1Diff.diffRatio)) {
      reasons.push('AIR1 air1PixelDiff 缺失或 diffRatio 非有限数，fail-closed');
      checks.air1PixelPass = false;
    } else if (air1Diff.pass === true) {
      checks.air1PixelPass = true;
    } else {
      checks.air1PixelPass = false;
      const sub = Array.isArray(air1Diff.reasons) && air1Diff.reasons.length > 0
        ? air1Diff.reasons.slice(0, 3).join('；')
        : `AIR1 tol24 diffRatio ${air1Diff.diffRatio} 超限`;
      reasons.push(sub);
    }
    // flow：null = 无法映射（notApplicable），计入 fail 并写明边界；true/false 透传步骤结论。
    if (metrics.air1FlowPass === null || metrics.air1FlowPass === undefined) {
      checks.air1FlowPass = null;
      reasons.push('AIR1 flow 不可映射（notApplicable）：flow 步骤文案/期望后续文案缺失或点击后 renderedText 未变，按合同 §2.4 判 fail-closed，不伪造通过');
    } else {
      checks.air1FlowPass = metrics.air1FlowPass === true;
      if (!checks.air1FlowPass) {
        reasons.push(`AIR1 flow 未通过（${String(metrics.air1FlowReason || '步骤断言失败')}）`);
      }
    }
  }
  // 交互：点击后新增 pageerror 判 fail（clickChanged 本身只是记录项）
  // AIR1 路径点击后报错已在 air1BootPass 口径下以整页 auditPageErrors 计；flow 点击的
  // pageErrorsAfterClick 仍照常 fail-closed（双口径同判，不放水）。
  if (typeof metrics.pageErrorsAfterClick === 'number' && metrics.pageErrorsAfterClick > 0) {
    reasons.push(`点击后新增 pageerror ${metrics.pageErrorsAfterClick} 个`);
  }
  const pass = reasons.length === 0
    && checks.recallPass && checks.fabricatedPass && checks.overlapPass
    && checks.duplicateTextPass && checks.areaPass
    && checks.air1BootPass === true && checks.air1TextPass === true
    && checks.air1PixelPass === true && checks.air1FlowPass === true
    && !(degraded && !allowDegraded);
  return { pass, reasons, unverified, checks };
}

/**
 * 报告汇总纯函数：由 cases[]（每项含 pass/metrics）汇总 summary，口径与 CLI 落盘一致。
 * summary.pass 要求：全部 case 通过、无 case 级 bootError、且（除非显式允许降级）无 degradedSnapshot。
 */
export function buildGateSummary(cases, options = {}) {
  const list = Array.isArray(cases) ? cases : [];
  const allowDegraded = options.allowDegradedSnapshot === true;
  let passedCases = 0;
  let degradedCases = 0;
  for (const c of list) {
    if (c && c.pass === true) passedCases += 1;
    if (c && c.metrics && c.metrics.degradedSnapshot === true) degradedCases += 1;
  }
  const failedCases = list.length - passedCases;
  const pass = list.length > 0 && failedCases === 0 && (allowDegraded || degradedCases === 0);
  return {
    totalCases: list.length,
    passedCases,
    failedCases,
    degradedCases,
    pass,
  };
}
