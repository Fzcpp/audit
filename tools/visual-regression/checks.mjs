/**
 * 主界面视觉/文本回归门的纯函数判定核心（纯 Node、无浏览器、无文件 IO）。
 *
 * 输入统一约定：
 *  - 文本项 { text, rect:[x,y,w,h], source? }，rect 为 CSS 像素（viewport 坐标），
 *    source 取 'webgl' | 'dom'，缺省按 'dom'（DOM 可见文本采集用）；
 *  - 像素图 { width, height, data } 为 RGBA8 数组（纯 JS 结构，不依赖 pngjs，
 *    CLI 层用 pngjs 解出后喂进来），data 为 Uint8Array 或普通数组。
 *
 * 硬检查口径（与 main-screen-gate.mjs 的报告/阈值一字对应）：
 *  1. recall：原版每条应覆盖文本须在 Audit renderedText 中找到「rect 相交
 *     （中心点落入对方框 或 IoU > 0.2）且字符串相等或互相包含（去空白后）」的项；
 *  2. fabricatedTexts：Audit WebGL 层画出的文本（source==='webgl'）中，规范化
 *     后长度>=2 且非纯数字、并且在原版可见文本与原版全文 innerText 中都不出现
 *     的字符串——直接拦截（label/value/cost 这类英文占位符不放过）；
 *  3. textOverlaps：不同文本框两两相交，交叠比 > 0.25 且中心距 > 较小框高*0.35；
 *     任一矩形项带 occluded:true（中心被无关不透明覆盖层遮挡，像素不在屏重叠）跳过该对；
 *  4. 掩码像素差：原游戏 canvas 与 #floaters/.floater 在截图前临时 visibility:hidden
 *     （截完恢复），像素差仅跳过传入 maskRects（CLI 只传 #audit-ui-badge 实际 rect），
 *     其余逐像素 abs RGB 差 > 16 计 diff，paintRatio = diff / 非掩码总数，再算最大
 *     4 邻域连通块 blobMax；非掩码面积占比 comparableRatio 必须 >= 0.5（MIN_COMPARABLE_AREA_RATIO）。
 *
 * 阈值策略（DEFAULT_GATE_THRESHOLDS）：初版阈值，合并前可按实测基线收紧；
 * resolveGateThresholds 只允许收紧（取 min），绝不允许调用方放宽。
 */

export const GATE_SCHEMA = 'audit-main-screen-visual-gate/1';

// AIR1 浏览器适配页契约（终态：零 DOM UI，整页只有引擎 #air-canvas，原游戏在虚拟文档中运行）。
// adapterKind 缺省/overlay = 旧 overlay 路径（保持原口径）；kind==='air1-webgl2' = AIR1 路径（见 CONTRACT.md §6）。
export const AIR1_ADAPTER_KIND = 'air1-webgl2';
export const AIR1_ADAPTER_SCHEMA = 'audit-air1-adapter/1';

// 可比像素面积硬下限：任何掩码遮住超过一半视口都判 fail，杜绝全屏 canvas 掩码空门假绿。
export const MIN_COMPARABLE_AREA_RATIO = 0.5;

export const DEFAULT_GATE_THRESHOLDS = Object.freeze({
  // 原版应覆盖文本 → Audit renderedText 命中率下限（理想 1.0）。
  recallMin: 0.98,
  // 掩码后剩余可比对面积占整屏下限（硬条件，只准收紧；硬地板见 MIN_COMPARABLE_AREA_RATIO）。
  comparableAreaMinRatio: MIN_COMPARABLE_AREA_RATIO,
  // 掩码外像素差异占比上限（初始阈值，随基线收敛再收紧）。
  paintRatioMax: 0.08,
  // 最大连通差异块像素数上限（初始阈值，随基线收敛再收紧）。
  blobMaxPixels: 2500,
  // 逐像素 RGB 绝对差阈值：任一通道 abs 差 > 该值计为差异像素。
  pixelAbsDiffThreshold: 16,
  // 文本重叠：交叠面积 / min(面积A, 面积B) 超过该值且中心距超过条件才记重叠。
  overlapRatioMin: 0.25,
  // Audit 页 __auditAdapter.ready 等待超时（ms）。
  bootTimeoutMs: 25000,
  // ---- AIR1 整页帧对拍（仅 kind==='air1-webgl2' 路径；旧 overlay 路径完全不读）。
  // 阈值来源：tol24=24 取 tools/air-visual-diff/suite-gate.mjs TOL24_THRESHOLD（suite 的 tol24 口径：像素
  // 最大信道差 >24 计数，容忍 WebGL/字体 AA 的低幅抗锯齿漂移；只对真实错位/白屏/整屏色变敏感）。
  // diffRatioMax=0.02 与 suite-gate DEFAULT_SUITE 各游戏 boot 屏幕界 tol24Max=0.02 同值（初始值，见合同 §6.3）；
  // meanAbsMax=4 同 suite boot 屏幕界 meanAbsMax=4。阈值只准收紧（resolveGateThresholds min 化）。
  air1Tolerance: 24,
  air1DiffRatioMax: 0.02,
  air1MeanAbsMax: 4,
});

const STRICT_ONLY_KEYS = new Set([
  'recallMin', 'paintRatioMax', 'blobMaxPixels', 'comparableAreaMinRatio',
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
        // 上限型阈值（paintRatioMax/blobMaxPixels/air1DiffRatioMax/air1MeanAbsMax）：值越小越严，只能调低。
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

/**
 * 硬检查 3 — 文字重叠碰撞。
 * 不同文本两两算相交面积：ratio = 交叠 / min(areaA, areaB) > overlapRatioMin，
 * 且两框中心距 > min(hA, hB) * 0.35（排除同一行紧邻/同一字符串碎片的轻微相接）才记。
 * 同 text 且 rect 几乎全等（IoU>0.9）视为同一框的重复上报去重，不算重叠。
 * 返回 { textOverlapCount, textOverlaps:[{a, b, ratio, intersection, centerDistance, minHeight}] }，
 * 列表截断到 maxPairs（默认 20）。
 */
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

function validateImage(image, name) {
  if (!image || typeof image !== 'object') throw new Error(`${name} 缺失（须为 {width, height, data}）`);
  const { width, height, data } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`${name} 尺寸非法: ${String(width)}x${String(height)}`);
  }
  if (!data || typeof data.length !== 'number' || data.length < width * height * 4) {
    throw new Error(`${name}.data 长度不足（须为 RGBA8，期望 >= ${width * height * 4}，实得 ${data ? data.length : 0}）`);
  }
  return { width, height, data };
}

function buildMaskGrid(width, height, maskRects) {
  const mask = new Uint8Array(width * height);
  for (const rect of Array.isArray(maskRects) ? maskRects : []) {
    if (!rect) continue;
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(width, Math.ceil(rect.x + rect.w));
    const y1 = Math.min(height, Math.ceil(rect.y + rect.h));
    if (x1 <= x0 || y1 <= y0) continue;
    for (let y = y0; y < y1; y += 1) {
      const row = y * width;
      for (let x = x0; x < x1; x += 1) mask[row + x] = 1;
    }
  }
  return mask;
}

/** 最大 4 邻域连通块像素数（迭代栈 BFS，避免递归深度与超时）。 */
export function computeMaxBlob(diffGrid, width, height) {
  if (!diffGrid || diffGrid.length < width * height) return 0;
  const visited = new Uint8Array(width * height);
  const stack = [];
  let best = 0;
  for (let start = 0; start < width * height; start += 1) {
    if (!diffGrid[start] || visited[start]) continue;
    let size = 0;
    stack.length = 0;
    stack.push(start);
    visited[start] = 1;
    while (stack.length > 0) {
      const idx = stack.pop();
      size += 1;
      const x = idx % width;
      const y = (idx / width) | 0;
      if (x > 0) { const n = idx - 1; if (diffGrid[n] && !visited[n]) { visited[n] = 1; stack.push(n); } }
      if (x + 1 < width) { const n = idx + 1; if (diffGrid[n] && !visited[n]) { visited[n] = 1; stack.push(n); } }
      if (y > 0) { const n = idx - width; if (diffGrid[n] && !visited[n]) { visited[n] = 1; stack.push(n); } }
      if (y + 1 < height) { const n = idx + width; if (diffGrid[n] && !visited[n]) { visited[n] = 1; stack.push(n); } }
    }
    if (size > best) best = size;
  }
  return best;
}

/**
 * 硬检查 4 — UI 掩码像素比对核心（纯函数版）。
 * original/audit：{width, height, data(RGBA8)}，尺寸须一致（不一致抛错，CLI 判该 case fail-closed）；
 * maskRects：[{x,y,w,h}]（任意像素坐标 rect，canvas 区域 + 右下角浮标区在 CLI 层拼入）；
 * pixelThreshold：任一 RGB 通道 abs 差 > threshold 记差异像素。
 * 返回 { paintDiffPixels, totalPixels, comparedPixels, comparablePixels, maskedPixels,
 *        paintRatio, blobMax, comparableRatio, comparableAreaRatio, width, height, diffMask }
 * ——diffMask 为 Uint8Array(width*height)：1=非掩码差异像素，供 CLI 画 diff-mask.png；
 * comparablePixels/comparableRatio 与 comparedPixels/comparableAreaRatio 同值（别名并存兼容旧调用方）。
 */
export function computeMaskedPaintDiff(original, audit, maskRects, options = {}) {
  const threshold = typeof options.pixelThreshold === 'number' ? options.pixelThreshold : DEFAULT_GATE_THRESHOLDS.pixelAbsDiffThreshold;
  const a = validateImage(original, 'original');
  const b = validateImage(audit, 'audit');
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`截图尺寸不一致: original ${a.width}x${a.height} vs audit ${b.width}x${b.height}`);
  }
  const { width, height } = a;
  const total = width * height;
  const mask = buildMaskGrid(width, height, maskRects);
  const diffMask = new Uint8Array(total);
  let maskedPixels = 0;
  let paintDiffPixels = 0;
  for (let i = 0; i < total; i += 1) {
    if (mask[i]) { maskedPixels += 1; continue; }
    const o = i * 4;
    const dr = Math.abs(a.data[o] - b.data[o]);
    const dg = Math.abs(a.data[o + 1] - b.data[o + 1]);
    const db = Math.abs(a.data[o + 2] - b.data[o + 2]);
    if (dr > threshold || dg > threshold || db > threshold) {
      diffMask[i] = 1;
      paintDiffPixels += 1;
    }
  }
  const comparedPixels = total - maskedPixels;
  const comparableRatio = total > 0 ? comparedPixels / total : 0;
  return {
    width,
    height,
    totalPixels: total,
    paintDiffPixels,
    comparedPixels,
    comparablePixels: comparedPixels,
    maskedPixels,
    paintRatio: comparedPixels > 0 ? paintDiffPixels / comparedPixels : 0,
    blobMax: computeMaxBlob(diffMask, width, height),
    comparableRatio,
    comparableAreaRatio: comparableRatio,
    diffMask,
    pixelThreshold: threshold,
  };
}

/**
 * 单 case 硬门评估（fail-closed：任一指标缺失/非有限数直接判失败并写 reasons）。
 * metrics：{ recall, fabricatedTexts:[], textOverlapCount, paintRatio, blobMax,
 *            comparableRatio?/comparableAreaRatio, degradedSnapshot?, bootError?, pageErrorsAfterClick? }
 * options.thresholds：已 resolve 的阈值（默认 DEFAULT_GATE_THRESHOLDS）；
 * options.allowDegradedSnapshot：显式允许降级快照通过文本硬检查（默认 false，
 *   degradedSnapshot=true 时三项文本检查标 unverified 且默认判 fail，见 CONTRACT.md）。
 * 可比面积硬门：comparableRatio（兼容 comparableAreaRatio）缺失或非有限数 fail-closed；
 * 低于 MIN_COMPARABLE_AREA_RATIO(0.5) 一律 fail（防全屏掩码空门），调用方传更低阈值也不能放宽到 0.5 以下。
 * 返回 { pass, reasons:[], unverified:[], checks:{recallPass, fabricatedPass, overlapPass, areaPass, paintPass, blobPass, degraded} }。
 */
function regionLumStats(img, rect) {
  const W = img.width;
  const H = img.height;
  const data = img.data;
  if (!data || !(W > 0) || !(H > 0)) return null;
  const x0 = Math.max(0, Math.floor(rect[0]));
  const y0 = Math.max(0, Math.floor(rect[1]));
  const x1 = Math.min(W, Math.ceil(rect[0] + rect[2]));
  const y1 = Math.min(H, Math.ceil(rect[1] + rect[3]));
  if (x1 <= x0 || y1 <= y0) return null;
  const lums = [];
  let sum = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * W + x) * 4;
      const lum = 0.299 * (data[i] || 0) + 0.587 * (data[i + 1] || 0) + 0.114 * (data[i + 2] || 0);
      lums.push(lum);
      sum += lum;
    }
  }
  const n = lums.length;
  if (n === 0) return null;
  lums.sort((a, b) => a - b);
  const mean = sum / n;
  let sq = 0;
  for (const l of lums) sq += (l - mean) * (l - mean);
  const stdDev = Math.sqrt(sq / n);
  const quantile = (q) => lums[Math.min(n - 1, Math.max(0, Math.floor(q * (n - 1))))];
  const p10 = quantile(0.1);
  const p90 = quantile(0.9);
  const median = quantile(0.5);
  let devCount = 0;
  for (const l of lums) if (Math.abs(l - median) > 40) devCount += 1;
  return { spread: p90 - p10, stdDev, median, devCount, mean };
}

export function findFlatTextRegions(sourceTexts, origImg, auditImg, options = {}) {
  const list = Array.isArray(sourceTexts) ? sourceTexts : [];
  const minOrigSpread = typeof options.minOrigSpread === 'number' ? options.minOrigSpread : 60;
  const minOrigStrokePixels = typeof options.minOrigStrokePixels === 'number' ? options.minOrigStrokePixels : 12;
  const maxAuditSpread = typeof options.maxAuditSpread === 'number' ? options.maxAuditSpread : 18;
  const maxAuditStdDev = typeof options.maxAuditStdDev === 'number' ? options.maxAuditStdDev : 4.0;
  const out = [];
  if (!origImg || !auditImg) return out;
  for (const item of list) {
    const r = item && Array.isArray(item.rect) ? item.rect : null;
    if (!r || r.length < 4) continue;
    if (!(r[2] >= 8 && r[3] >= 8) || r[2] * r[3] > 40000) continue;
    if (!r.slice(0, 4).every((v) => typeof v === 'number' && Number.isFinite(v))) continue;
    const orig = regionLumStats(origImg, r);
    if (!orig) continue;
    if (!(orig.spread >= minOrigSpread && orig.devCount >= minOrigStrokePixels)) continue;
    const audit = regionLumStats(auditImg, r);
    if (!audit) continue;
    if (audit.spread < Math.min(maxAuditSpread, orig.spread * 0.2) && audit.stdDev < maxAuditStdDev) {
      out.push({
        text: item.text,
        rect: item.rect,
        origSpread: Math.round(orig.spread * 100) / 100,
        auditSpread: Math.round(audit.spread * 100) / 100,
        auditStdDev: Math.round(audit.stdDev * 100) / 100,
      });
    }
  }
  return out;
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
    paintPass: false,
    blobPass: false,
    degraded: false,
    textInkPass: true,
    duplicateTextPass: true,
    badgePass: true,
  };
  if (!metrics || typeof metrics !== 'object') {
    return { pass: false, reasons: ['metrics 缺失，fail-closed'], unverified, checks };
  }
  // AIR1 路径新增键（仅 adapterKind==='air1' 时填充/参与 pass；旧 overlay 行为不变）。
  const isAir1 = metrics.adapterKind === 'air1';
  if (isAir1) {
    checks.air1BootPass = false;
    checks.air1TextPass = false;
    checks.air1PixelPass = false;
    checks.air1FlowPass = null;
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
  // comparable area（硬地板 0.5，防全屏掩码空门）—— AIR1 路径整页无掩码，旧 area/paint/blob 不参与，
  // 由下方 air1PixelPass 取代；非 AIR1 路径口径不变（见 CONTRACT.md §6.3）。
  const areaRatio = isAir1 ? MIN_COMPARABLE_AREA_RATIO : (finite(metrics.comparableRatio)
    ? metrics.comparableRatio
    : (finite(metrics.comparableAreaRatio) ? metrics.comparableAreaRatio : null));
  const minAreaRatio = finite(thresholds.comparableAreaMinRatio)
    ? Math.max(MIN_COMPARABLE_AREA_RATIO, thresholds.comparableAreaMinRatio)
    : MIN_COMPARABLE_AREA_RATIO;
  if (!finite(areaRatio)) {
    reasons.push('可比像素面积占比（comparableRatio/comparableAreaRatio）缺失/非有限数，fail-closed');
  } else if (areaRatio < MIN_COMPARABLE_AREA_RATIO) {
    reasons.push(`可比像素面积占比 < 0.5（疑似全屏掩码空门）：实测 ${areaRatio}，要求 >= ${minAreaRatio}`);
  } else if (areaRatio + 1e-9 < minAreaRatio) {
    reasons.push(`可比像素面积占比 ${areaRatio} < ${minAreaRatio}`);
  } else {
    checks.areaPass = true;
  }
  // paint / blob（AIR1 路径跳过：整页 tol24 门取代之）
  if (!isAir1) {
    if (!finite(metrics.paintRatio)) {
      reasons.push('paintRatio 缺失/非有限数，fail-closed');
    } else if (metrics.paintRatio > thresholds.paintRatioMax) {
      reasons.push(`paintRatio ${metrics.paintRatio} > ${thresholds.paintRatioMax}（掩码像素差超限）`);
    } else {
      checks.paintPass = true;
    }
    if (!finite(metrics.blobMax)) {
      reasons.push('blobMax 缺失/非有限数，fail-closed');
    } else if (metrics.blobMax > thresholds.blobMaxPixels) {
      reasons.push(`blobMax ${metrics.blobMax} > ${thresholds.blobMaxPixels}（最大连通差异块超限）`);
    } else {
      checks.blobPass = true;
    }
  }
  checks.textInkPass = isAir1 ? true
    : (typeof metrics.flatTextCount !== 'number' || metrics.flatTextCount === 0);
  if (!checks.textInkPass) {
    const samples = Array.isArray(metrics.flatTextSamples)
      ? metrics.flatTextSamples.slice(0, 3).map((s) => JSON.stringify(s && s.text)).join(', ')
      : '';
    reasons.push(`可见文字墨迹丢失（区域被纯色覆盖，疑似被背景盒盖死）${metrics.flatTextCount} 处: ${samples}`);
  }
  checks.duplicateTextPass = (typeof metrics.duplicateRenderedCount !== 'number' || metrics.duplicateRenderedCount === 0);
  if (!checks.duplicateTextPass) {
    const samples = Array.isArray(metrics.duplicateRenderedSamples)
      ? metrics.duplicateRenderedSamples.slice(0, 3).map((s) => JSON.stringify(s)).join(', ')
      : '';
    reasons.push(`同一文字被重复渲染/上报 ${metrics.duplicateRenderedCount} 对（同字矩形高度重叠）: ${samples}`);
  }
  checks.badgePass = isAir1 ? true : (metrics.badgeClickable !== false);
  if (!checks.badgePass) {
    reasons.push(`Audit 浮标「切回原版」链接被遮挡不可点击（badgeClickable=false, hit=${String(metrics.badgeClickHitTag || 'null')}）`);
  }
  // ---- AIR1 专属硬门（仅 adapterKind==='air1'；见 CONTRACT.md §6）----
  // boot：dataset/ready/schema/error 已由采集层归一为 bootError（非空即 fail），此处再核
  // adapterKind==='air1' 时 bootError 必须为空、pageErrors（整页报错）必须为 0。
  // 文本：空 renderedText 恒 fail（emptyRenderedText），degraded 口径之上再加严——
  //   AIR1 的 degraded 只来自 renderedText 缺失/空，不存在 DOM 降级可用，故不给 allowDegraded 放行口。
  // 像素：整页 tol24 门（air1PixelDiff 缺失/非有限数 fail-closed）；旧 paint/blob/area 在 AIR1
  //   路径下不参与（无 UI 掩码截图），由 air1PixelPass 取代；非 AIR1 路径完全不读这些字段。
  if (isAir1) {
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
      reasons.push('AIR1 flow 不可映射（notApplicable）：flow 步骤文案/期望后续文案缺失或点击后 renderedText 未变，按合同 §6.4 判 fail-closed，不伪造通过');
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
    && checks.duplicateTextPass
    && (isAir1
      ? (checks.air1BootPass === true && checks.air1TextPass === true
        && checks.air1PixelPass === true && checks.air1FlowPass === true)
      : (checks.areaPass && checks.paintPass && checks.blobPass
        && checks.textInkPass && checks.badgePass))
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
