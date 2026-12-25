import { GOLDEN_THRESHOLDS, resolveThresholds } from '../golden-compare/compare-metrics.mjs';

export const OFFICIAL_TEXT_GATE_THRESHOLDS = GOLDEN_THRESHOLDS;

export const SCENE_DEFINITIONS = Object.freeze([
  Object.freeze({
    id: 'hud-large-digits',
    title: '数字 HUD 大字号（3:00 / 圣水 8/10）',
    initial: Object.freeze(['3:00', '圣水 8/10']),
    target: Object.freeze(['3:01', '圣水 9/10']),
    slots: Object.freeze([
      Object.freeze({ id: 'timer', textAlign: 'left', x: 40, y: 28, width: 280, height: 64, fontPx: 44, fontWeight: 700, lineHeight: 56, color: '#6b4e00', font: 'noto-bold' }),
      Object.freeze({ id: 'elixir', textAlign: 'left', x: 380, y: 28, width: 360, height: 64, fontPx: 36, fontWeight: 700, lineHeight: 48, color: '#5a167a', font: 'noto-bold' }),
    ]),
  }),
  Object.freeze({
    id: 'mixed-cn-en-label',
    title: '中英文混排标签（经典卡组 圣水消耗 → 经典卡组 Elixir 圣水回复）',
    initial: Object.freeze(['经典卡组 圣水消耗', '经典卡组 Elixir 11']),
    target: Object.freeze(['经典卡组 圣水回复', '经典卡组 Elixir 12']),
    slots: Object.freeze([
      Object.freeze({ id: 'labelMain', textAlign: 'left', x: 40, y: 120, width: 560, height: 40, fontPx: 24, fontWeight: 400, lineHeight: 32, color: '#1f2a44', font: 'noto-regular' }),
      Object.freeze({ id: 'labelSub', textAlign: 'left', x: 40, y: 176, width: 360, height: 34, fontPx: 22, fontWeight: 700, lineHeight: 30, color: '#17365d', font: 'noto-bold' }),
    ]),
  }),
  Object.freeze({
    id: 'continuous-multichar',
    title: '多字符连续文本（EPIC 传奇卡牌 12）',
    initial: Object.freeze(['EPIC 传奇卡牌 12', 'RARE 稀有卡牌 07']),
    target: Object.freeze(['EPIC 传奇卡牌 13', 'RARE 稀有卡牌 08']),
    slots: Object.freeze([
      Object.freeze({ id: 'epicLine', textAlign: 'left', x: 40, y: 240, width: 520, height: 42, fontPx: 26, fontWeight: 700, lineHeight: 36, color: '#2b1b4a', font: 'noto-bold' }),
      Object.freeze({ id: 'rareLine', textAlign: 'left', x: 40, y: 296, width: 520, height: 38, fontPx: 24, fontWeight: 400, lineHeight: 32, color: '#173a5e', font: 'noto-regular' }),
    ]),
  }),
  Object.freeze({
    id: 'timer-l1-step',
    title: '固定槽位计时器 L1 更新（2:59 → 2:58）',
    initial: Object.freeze(['2:59', '圣水 8/10']),
    target: Object.freeze(['2:58', '圣水 8/10']),
    slots: Object.freeze([
      Object.freeze({ id: 'countdown', textAlign: 'left', x: 40, y: 372, width: 240, height: 56, fontPx: 40, fontWeight: 700, lineHeight: 52, color: '#0f2240', font: 'noto-bold' }),
      Object.freeze({ id: 'fixedLabel', textAlign: 'left', x: 320, y: 380, width: 300, height: 44, fontPx: 26, fontWeight: 400, lineHeight: 36, color: '#2d4373', font: 'noto-regular' }),
    ]),
  }),
]);

export const STAGE_SIZE = Object.freeze({ width: 960, height: 480 });
export const DEFAULT_BG_RGB = Object.freeze([255, 255, 255]);
export const FIXED_DIGIT_ALPHABET = '0123456789:/.%+- ';

function assertGateFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${label} must be a finite number, got ${String(value)}`);
  }
  return value;
}

export function formatFixedTimer(secondsLeft) {
  assertGateFiniteNumber(secondsLeft, 'formatFixedTimer secondsLeft');
  const s = Math.max(0, Math.min(5999, Math.floor(secondsLeft)));
  const mm = Math.floor(s / 60);
  const ss = s % 60;
  return `${mm}:${String(ss).padStart(2, '0')}`;
}

export function formatFixedElixir(stepIndex) {
  assertGateFiniteNumber(stepIndex, 'formatFixedElixir stepIndex');
  const tenths = ((Math.floor(stepIndex) % 100) + 100) % 100;
  const whole = Math.floor(tenths / 10);
  const frac = tenths % 10;
  return `${whole}.${frac}/10`;
}

export function l1StepTexts(stepIndex, options = {}) {
  assertGateFiniteNumber(stepIndex, 'l1StepTexts stepIndex');
  const timerSeconds = options.timerSeconds !== undefined ? options.timerSeconds : (179 - (stepIndex % 180));
  assertGateFiniteNumber(timerSeconds, 'l1StepTexts timerSeconds');
  const useShortTimer = options.shortTimer !== undefined ? options.shortTimer : false;
  const timerText = useShortTimer ? formatFixedTimer(timerSeconds) : `0${formatFixedTimer(timerSeconds)}`;
  return [timerText, formatFixedElixir(stepIndex)];
}

export function codePointsOfText(text) {
  const s = text == null ? '' : String(text);
  const cps = [];
  for (let i = 0; i < s.length;) {
    const cp = s.codePointAt(i);
    cps.push(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  return cps;
}

export function collectSceneCodePoints(scenes = SCENE_DEFINITIONS, extraTexts = []) {
  const set = new Set();
  const addText = (t) => {
    for (const cp of codePointsOfText(t)) set.add(cp);
  };
  for (const sc of Array.isArray(scenes) ? scenes : []) {
    if (!sc || typeof sc !== 'object') continue;
    for (const t of sc.initial || []) addText(t);
    for (const t of sc.target || []) addText(t);
  }
  for (const t of Array.isArray(extraTexts) ? extraTexts : []) addText(t);
  return Array.from(set).sort((a, b) => a - b);
}

function readU16(bytes, offset) {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readU32(bytes, offset) {
  return (
    ((bytes[offset] * 0x1000000) + ((bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]))
  ) >>> 0;
}

function writeU16(bytes, offset, value) {
  bytes[offset] = (value >>> 8) & 0xff;
  bytes[offset + 1] = value & 0xff;
}

function writeU32(bytes, offset, value) {
  const v = value >>> 0;
  bytes[offset] = (v >>> 24) & 0xff;
  bytes[offset + 1] = (v >>> 16) & 0xff;
  bytes[offset + 2] = (v >>> 8) & 0xff;
  bytes[offset + 3] = v & 0xff;
}

export function computeSfntChecksum(bytes) {
  let sum = 0;
  const paddedLength = (bytes.length + 3) & ~3;
  for (let i = 0; i < paddedLength; i += 4) {
    const b0 = bytes[i] || 0;
    const b1 = bytes[i + 1] || 0;
    const b2 = bytes[i + 2] || 0;
    const b3 = bytes[i + 3] || 0;
    sum = (sum + (((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0)) >>> 0;
  }
  return sum >>> 0;
}

function tagToAscii(tag) {
  return String.fromCharCode(tag >>> 24, (tag >>> 16) & 0xff, (tag >>> 8) & 0xff, tag & 0xff);
}

function asciiToTag(str) {
  return (
    ((str.charCodeAt(0) & 0xff) << 24)
    | ((str.charCodeAt(1) & 0xff) << 16)
    | ((str.charCodeAt(2) & 0xff) << 8)
    | (str.charCodeAt(3) & 0xff)
  ) >>> 0;
}

export function extractSfntFace(fontBytes, faceIndex = 0) {
  if (!(fontBytes instanceof Uint8Array)) {
    throw new TypeError('extractSfntFace: fontBytes must be Uint8Array');
  }
  if (!Number.isInteger(faceIndex) || faceIndex < 0) {
    throw new RangeError(`extractSfntFace: faceIndex must be non-negative integer, got ${faceIndex}`);
  }
  const tag = readU32(fontBytes, 0);
  if (tag === asciiToTag('ttcf')) {
    const numFonts = readU32(fontBytes, 8);
    if (faceIndex >= numFonts) {
      throw new RangeError(`TTC has ${numFonts} faces, faceIndex ${faceIndex} out of range`);
    }
    const faceOffset = readU32(fontBytes, 12 + faceIndex * 4);
    return buildStandaloneSfnt(fontBytes, faceOffset, faceIndex);
  }
  if (tag === asciiToTag('OTTO') || tag === 0x00010000 || tag === asciiToTag('true')) {
    if (faceIndex !== 0) {
      throw new RangeError(`standalone sfnt only has faceIndex 0, got ${faceIndex}`);
    }
    return buildStandaloneSfnt(fontBytes, 0, 0);
  }
  throw new RangeError(`unsupported sfnt signature 0x${tag.toString(16)}`);
}

function buildStandaloneSfnt(source, faceOffset, faceIndex) {
  const numTables = readU16(source, faceOffset + 4);
  const sfntVersion = readU32(source, faceOffset);
  const tables = [];
  for (let i = 0; i < numTables; i += 1) {
    const p = faceOffset + 12 + i * 16;
    tables.push({
      tagValue: readU32(source, p),
      tag: tagToAscii(readU32(source, p)),
      checksum: readU32(source, p + 4),
      offset: readU32(source, p + 8),
      length: readU32(source, p + 12),
    });
  }
  tables.sort((a, b) => a.tagValue - b.tagValue);
  let totalSize = 12 + numTables * 16;
  for (const t of tables) {
    if (t.offset + t.length > source.length) {
      throw new RangeError(`table ${t.tag} range exceeds font byte length`);
    }
    t.newOffset = totalSize;
    totalSize += (t.length + 3) & ~3;
  }
  const out = new Uint8Array(totalSize);
  writeU32(out, 0, sfntVersion);
  writeU16(out, 4, numTables);
  const maxPower2 = 2 ** Math.floor(Math.log2(Math.max(1, numTables)));
  writeU16(out, 6, maxPower2 * 16);
  writeU16(out, 8, numTables > 0 ? Math.floor(Math.log2(maxPower2)) : 0);
  writeU16(out, 10, numTables * 16 - maxPower2 * 16);

  for (let i = 0; i < tables.length; i += 1) {
    const t = tables[i];
    const p = 12 + i * 16;
    writeU32(out, p, t.tagValue);
    writeU32(out, p + 8, t.newOffset);
    writeU32(out, p + 12, t.length);
    out.set(source.subarray(t.offset, t.offset + t.length), t.newOffset);
  }

  const head = tables.find((t) => t.tag === 'head');
  if (head && head.length >= 12) writeU32(out, head.newOffset + 8, 0);
  for (let i = 0; i < tables.length; i += 1) {
    const t = tables[i];
    const p = 12 + i * 16;
    const tableSlice = out.subarray(t.newOffset, t.newOffset + ((t.length + 3) & ~3));
    writeU32(out, p + 4, computeSfntChecksum(tableSlice));
  }
  if (head && head.length >= 12) {
    const adjustment = (0xb1b0afba - computeSfntChecksum(out)) >>> 0;
    writeU32(out, head.newOffset + 8, adjustment);
  }
  return { bytes: out, faceIndex, numTables, sfntVersion, isCff: sfntVersion === asciiToTag('OTTO') };
}

function findTableRecord(bytes, tagStr) {
  const numTables = readU16(bytes, 4);
  const target = asciiToTag(tagStr);
  for (let i = 0; i < numTables; i += 1) {
    const p = 12 + i * 16;
    if (readU32(bytes, p) === target) {
      return { offset: readU32(bytes, p + 8), length: readU32(bytes, p + 12) };
    }
  }
  return null;
}

export function glyphIdForCodePoint(fontBytes, codePoint) {
  const cmap = findTableRecord(fontBytes, 'cmap');
  if (!cmap || cmap.length < 4) return 0;
  const numSub = readU16(fontBytes, cmap.offset + 2);
  let subOffset = -1;
  let bestScore = -1;
  for (let i = 0; i < numSub; i += 1) {
    const p = cmap.offset + 4 + i * 8;
    const platform = readU16(fontBytes, p);
    const encoding = readU16(fontBytes, p + 2);
    const off = readU32(fontBytes, p + 4);
    const fmt = readU16(fontBytes, cmap.offset + off);
    if (fmt !== 4 && fmt !== 12) continue;
    let score = 0;
    if (platform === 3 && encoding === 10) score = 50;
    else if (platform === 0 && fmt === 12) score = 40;
    else if (platform === 3 && encoding === 1 && fmt === 4) score = 30;
    else if (platform === 0 && fmt === 4) score = 20;
    if (score > bestScore) {
      bestScore = score;
      subOffset = cmap.offset + off;
    }
  }
  if (subOffset < 0) return 0;
  const format = readU16(fontBytes, subOffset);
  if (format === 12) {
    const numGroups = readU32(fontBytes, subOffset + 12);
    let lo = 0;
    let hi = numGroups - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const gp = subOffset + 16 + mid * 12;
      const startCp = readU32(fontBytes, gp);
      const endCp = readU32(fontBytes, gp + 4);
      if (codePoint < startCp) hi = mid - 1;
      else if (codePoint > endCp) lo = mid + 1;
      else return (readU32(fontBytes, gp + 8) + (codePoint - startCp)) >>> 0;
    }
    return 0;
  }
  if (format === 4) {
    if (codePoint > 0xffff) return 0;
    const segCountX2 = readU16(fontBytes, subOffset + 6);
    const segCount = segCountX2 / 2;
    const endCodeBase = subOffset + 14;
    const startCodeBase = endCodeBase + segCountX2 + 2;
    const idDeltaBase = startCodeBase + segCountX2;
    const idRangeOffsetBase = idDeltaBase + segCountX2;
    for (let seg = 0; seg < segCount; seg += 1) {
      const endCode = readU16(fontBytes, endCodeBase + seg * 2);
      if (codePoint > endCode) continue;
      const startCode = readU16(fontBytes, startCodeBase + seg * 2);
      if (codePoint < startCode) return 0;
      const idDelta = readU16(fontBytes, idDeltaBase + seg * 2);
      const idRangeOffset = readU16(fontBytes, idRangeOffsetBase + seg * 2);
      if (idRangeOffset === 0) return (codePoint + idDelta) & 0xffff;
      const glyphIndexAddress = idRangeOffsetBase + seg * 2 + idRangeOffset + (codePoint - startCode) * 2;
      if (glyphIndexAddress + 1 >= fontBytes.length) return 0;
      const gid = readU16(fontBytes, glyphIndexAddress);
      return gid === 0 ? 0 : (gid + idDelta) & 0xffff;
    }
    return 0;
  }
  return 0;
}

export function verifyCodePointCoverage(fontBytes, codePoints) {
  const cps = codePoints instanceof Set ? Array.from(codePoints) : Array.from(codePoints);
  const missing = [];
  for (const cp of cps) {
    if (cp < 0x20 && cp !== 0x09) continue;
    const gid = glyphIdForCodePoint(fontBytes, cp);
    if (gid === 0) missing.push(cp);
  }
  return { ok: missing.length === 0, missing, checkedCount: cps.length };
}

export function scaleRectToDevice(rect, dpr) {
  if (rect == null || typeof rect.length !== 'number') {
    throw new TypeError('scaleRectToDevice: rect must be an array-like [x, y, w, h]');
  }
  if (rect.length < 4) {
    throw new RangeError(`scaleRectToDevice: rect must have at least 4 components, got ${rect.length}`);
  }
  assertGateFiniteNumber(dpr, 'scaleRectToDevice dpr');
  if (!(dpr > 0)) throw new RangeError(`scaleRectToDevice: dpr must be positive, got ${dpr}`);
  for (let i = 0; i < 4; i += 1) assertGateFiniteNumber(rect[i], `scaleRectToDevice rect[${i}]`);
  return [
    Number((rect[0] * dpr).toFixed(4)),
    Number((rect[1] * dpr).toFixed(4)),
    Number((rect[2] * dpr).toFixed(4)),
    Number((rect[3] * dpr).toFixed(4)),
  ];
}

export function buildDeviceGoldenTable(cssGolden, dpr) {
  if (!cssGolden || !Array.isArray(cssGolden.nodes)) {
    throw new TypeError('cssGolden must have nodes array');
  }
  if (!(dpr > 0) || !Number.isFinite(dpr)) throw new RangeError(`invalid dpr ${dpr}`);
  const nodes = cssGolden.nodes.map((node) => {
    if (!node || typeof node !== 'object') throw new TypeError('buildDeviceGoldenTable: node must be an object');
    if (!Array.isArray(node.rect)) throw new TypeError('buildDeviceGoldenTable: node.rect must be an array');
    if (!Array.isArray(node.layout)) throw new TypeError('buildDeviceGoldenTable: node.layout must be an array');
    const fontSizeCss = Number.parseFloat(String((node.style && node.style.fontSize) || '16px')) || 16;
    const lines = (node.lines || []).map((line) => {
      for (const k of ['x', 'width', 'baseline']) assertGateFiniteNumber(line && line[k], `buildDeviceGoldenTable line.${k}`);
      const starts = line.starts === undefined || line.starts === null
        ? undefined
        : Array.isArray(line.starts)
          ? line.starts.map((s, i) => Number((assertGateFiniteNumber(s, `buildDeviceGoldenTable line.starts[${i}]`) * dpr).toFixed(4)))
          : (() => { throw new TypeError('buildDeviceGoldenTable: line.starts must be an array'); })();
      return {
        ...line,
        x: Number((line.x * dpr).toFixed(4)),
        width: Number((line.width * dpr).toFixed(4)),
        baseline: Number((line.baseline * dpr).toFixed(4)),
        starts,
      };
    });
    return {
      ...node,
      rect: scaleRectToDevice(node.rect, dpr),
      layout: node.layout.slice(),
      contentLayout: Array.isArray(node.contentLayout) ? node.contentLayout.slice() : undefined,
      textRects: (node.textRects || []).map((r) => scaleRectToDevice(r, dpr)),
      lines,
      style: {
        ...(node.style || {}),
        fontSize: `${Number((fontSizeCss * dpr).toFixed(4))}px`,
        lineHeight: node.style && node.style.lineHeight
          ? `${Number(((Number.parseFloat(node.style.lineHeight) || 0) * dpr).toFixed(4))}px`
          : node.style && node.style.lineHeight,
      },
    };
  });
  const viewport = cssGolden.viewport
    ? {
      width: Number((assertGateFiniteNumber(cssGolden.viewport.width, 'buildDeviceGoldenTable viewport.width') * dpr).toFixed(4)),
      height: Number((assertGateFiniteNumber(cssGolden.viewport.height, 'buildDeviceGoldenTable viewport.height') * dpr).toFixed(4)),
    }
    : undefined;
  return {
    viewport,
    coordinateSpace: `device-px (CSS px * dpr=${dpr})`,
    nodes,
  };
}

export function toCssGoldenTable(rawNodes, stageWidth, stageHeight) {
  return {
    viewport: { width: stageWidth, height: stageHeight },
    nodes: rawNodes.map((node) => ({
      ...node,
      rect: (node.rect || node.layout).slice(),
      layout: node.layout.slice(),
      contentLayout: node.layout.slice(),
      textRects: (node.textRects || []).map((r) => r.slice()),
      lines: (node.lines || []).map((l) => ({ ...l })),
      style: {
        fontSize: node.style.fontSize,
        lineHeight: node.style.lineHeight,
        opacity: node.style.opacity ?? '1',
        color: node.style.color,
        fontFamily: node.style.fontFamily,
        fontWeight: node.style.fontWeight,
      },
    })),
  };
}

export function computeBaselineFromSlot(slot, metrics) {
  if (!slot || typeof slot !== 'object') throw new TypeError('computeBaselineFromSlot: slot must be an object');
  assertGateFiniteNumber(slot.y, 'computeBaselineFromSlot slot.y');
  assertGateFiniteNumber(slot.fontPx, 'computeBaselineFromSlot slot.fontPx');
  if (slot.baselineY !== undefined && slot.baselineY !== null) {
    return assertGateFiniteNumber(Number(slot.baselineY), 'computeBaselineFromSlot slot.baselineY');
  }
  const ascent = metrics && Number.isFinite(metrics.ascent) ? metrics.ascent : slot.fontPx * 0.88;
  const descent = metrics && Number.isFinite(metrics.descent) ? metrics.descent : slot.fontPx * 0.12;
  const lineHeight = Number.isFinite(slot.lineHeight) && slot.lineHeight ? slot.lineHeight : slot.fontPx * 1.2;
  const halfLeading = (lineHeight - (ascent + descent)) * 0.5;
  return Number((slot.y + halfLeading + ascent).toFixed(4));
}

export function computeGlyphQuadFromCrop(crop, dpr) {
  if (!crop || typeof crop !== 'object') throw new TypeError('computeGlyphQuadFromCrop: crop must be an object');
  if (!(dpr > 0) || !Number.isFinite(dpr)) throw new RangeError('dpr must be positive');
  const { cropX0, cropY0, cropX1, cropY1, penDevX, penDevY } = crop;
  for (const [k, v] of Object.entries({ cropX0, cropY0, cropX1, cropY1, penDevX, penDevY })) {
    assertGateFiniteNumber(v, `computeGlyphQuadFromCrop ${k}`);
  }
  if (!(cropX1 > cropX0) || !(cropY1 > cropY0)) {
    throw new RangeError(`computeGlyphQuadFromCrop: crop must be non-empty (got [${cropX0},${cropY0},${cropX1},${cropY1}])`);
  }
  const widthPx = (cropX1 - cropX0) / dpr;
  const heightPx = (cropY1 - cropY0) / dpr;
  const bearingX = (cropX0 - penDevX) / dpr;
  const bearingY = (cropY0 - penDevY) / dpr;
  return {
    widthPx,
    heightPx,
    bearingX,
    bearingY,
    screenRect: [bearingX, bearingY, bearingX + widthPx, bearingY + heightPx],
  };
}

export function evaluateTextPixelGateResult(evaled, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const thresholds = resolveThresholds(opts.thresholds || {});
  if (!evaled || typeof evaled !== 'object' || !evaled.metrics || typeof evaled.metrics !== 'object') {
    return { pass: false, reasons: ['invalid-eval-result'], warnings: [], thresholds };
  }
  const reasons = Array.isArray(evaled.reasons) ? [...evaled.reasons] : [];
  const warnings = Array.isArray(evaled.warnings) ? [...evaled.warnings] : [];
  if (evaled.pass === false && reasons.length === 0) reasons.push('upstream-fail');
  // Cross-check every locked gate against the raw metrics so a stale/empty
  // reasons array or an upstream pass flag can never produce a false green.
  const metrics = evaled.metrics;
  const metricChecks = [
    ['ink', thresholds.inkMax, 'ink'],
    ['inkMass', thresholds.inkMassMax, 'ink-mass'],
    ['paint', thresholds.paintMax, 'paint'],
    ['blob', thresholds.blobMax, 'blob'],
  ];
  for (const [key, max, reason] of metricChecks) {
    const v = metrics[key];
    const textMetricDisabled = evaled.textEnabled === false && (key === 'ink' || key === 'inkMass');
    if (textMetricDisabled && (v === null || v === undefined)) continue;
    if (!(typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max)) reasons.push(reason);
  }
  const boxesObj = evaled.boxes && typeof evaled.boxes === 'object' ? evaled.boxes : null;
  const countStatus = (v) => {
    if (v === null || v === undefined) return 'absent';
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && Number.isInteger(v)) return v > 0 ? 'positive' : 'zero';
    return 'corrupt';
  };
  const countBad = (boxesName, metricsName) => {
    const a = boxesObj ? countStatus(boxesObj[boxesName]) : 'absent';
    const b = countStatus(metrics[metricsName]);
    return a === 'positive' || a === 'corrupt' || b === 'positive' || b === 'corrupt';
  };
  const rectsBad = countBad('mismatches', 'rects') || countBad('rects', 'rects');
  const textBad = countBad('textMismatches', 'text') || countBad('text', 'text');
  const structureBad = countBad('onlyReference', 'onlyReference') || countBad('onlyAdapted', 'onlyAdapted');
  if (rectsBad) reasons.push('rects');
  if (textBad) reasons.push('text');
  if (structureBad) reasons.push('structure');
  if (boxesObj && boxesObj.pass === false && !rectsBad && !textBad && !structureBad) {
    reasons.push('boxes-fail');
  }
  const hasBoxEvidence = boxesObj !== null
    || Object.prototype.hasOwnProperty.call(metrics, 'maxBoxDeltaPx')
    || Object.prototype.hasOwnProperty.call(metrics, 'rects')
    || Object.prototype.hasOwnProperty.call(metrics, 'text')
    || Object.prototype.hasOwnProperty.call(metrics, 'onlyReference')
    || Object.prototype.hasOwnProperty.call(metrics, 'onlyAdapted');
  const optionBoxDelta = opts.maxBoxDelta;
  const hasOptionBoxDelta = optionBoxDelta !== undefined && optionBoxDelta !== null;
  const effectiveBoxDelta = hasOptionBoxDelta ? optionBoxDelta : metrics.maxBoxDeltaPx;
  const hasBoxDeltaValue = effectiveBoxDelta !== undefined && effectiveBoxDelta !== null;
  if (hasOptionBoxDelta) {
    if (!(typeof effectiveBoxDelta === 'number' && Number.isFinite(effectiveBoxDelta) && effectiveBoxDelta >= 0 && effectiveBoxDelta <= thresholds.boxTolerancePx)) {
      reasons.push('box-tolerance');
    }
  } else if (hasBoxEvidence) {
    const deltaOk = typeof effectiveBoxDelta === 'number' && Number.isFinite(effectiveBoxDelta) && effectiveBoxDelta >= 0 && effectiveBoxDelta <= thresholds.boxTolerancePx;
    if (!hasBoxDeltaValue || !deltaOk) reasons.push('box-tolerance');
  }
  const rawTextRectsCount = opts.textRectsCount ?? countTextRects(evaled);
  const textRectsCountValid = Number.isInteger(rawTextRectsCount) && rawTextRectsCount >= 0;
  const textRectsCount = textRectsCountValid ? rawTextRectsCount : -1;
  const evaluatedBands = evaled.inkMassDetail ? evaled.inkMassDetail.evaluatedBands : 0;

  // The M57 anti-blindness checks are hard gates: opt-out flags are ignored
  // so no caller can re-enable the ink-always-0 trap by passing false.
  if (!textRectsCountValid || textRectsCount === 0) {
    reasons.push('ink-textrects-empty');
  }
  if (evaled.textEnabled !== false && !(evaluatedBands > 0)) {
    reasons.push('inkmass-no-evaluated-bands');
  }
  const uniqueReasons = Array.from(new Set(reasons));
  return {
    pass: uniqueReasons.length === 0,
    reasons: uniqueReasons,
    warnings,
    textRectsCount,
    evaluatedBands,
    thresholds,
  };
}

function countTextRects(evaled) {
  if (!evaled.inkDetail || !Array.isArray(evaled.inkDetail.samples)) return 0;
  return evaled.inkDetail.samples.length;
}

export function summarizeSlotAdmission(updateInfo) {
  const fromSlots = updateInfo && Array.isArray(updateInfo.slots) && updateInfo.slots.length > 0 ? updateInfo.slots : null;
  const fromResults = updateInfo && Array.isArray(updateInfo.results) ? updateInfo.results : null;
  const raw = fromSlots || fromResults || [];
  const slots = raw;
  const tierCounts = { tier1: 0, tier2: 0, tier3: 0 };
  let needsLayoutCount = 0;
  let pureL1AdmittedCount = 0;
  for (const s of slots) {
    if (!s || typeof s !== 'object') continue;
    if (s.tier === 1) tierCounts.tier1 += 1;
    else if (s.tier === 2) tierCounts.tier2 += 1;
    else if (s.tier === 3) tierCounts.tier3 += 1;
    if (s.needsLayout === true) needsLayoutCount += 1;
    if (s.tier === 1 && s.needsLayout === false) pureL1AdmittedCount += 1;
  }
  const allPureL1Admitted = slots.length > 0 && pureL1AdmittedCount === slots.length && needsLayoutCount === 0;
  return {
    slotCount: slots.length,
    tierCounts,
    needsLayoutCount,
    pureL1AdmittedCount,
    allPureL1Admitted,
    pureL1AdmissionPass: allPureL1Admitted,
  };
}

export function summarizeGateMetrics(evaled, gateCheck, extra = {}) {
  const m = (evaled && evaled.metrics) || {};
  const thresholds = (evaled && evaled.thresholds) || (gateCheck && gateCheck.thresholds) || GOLDEN_THRESHOLDS;
  const gatePass = Boolean(gateCheck && gateCheck.pass);
  // extra is payload only: verdict/limit fields are re-applied after the
  // spread so a caller cannot flip a failing gate green via ...extra.
  return {
    ...(extra && typeof extra === 'object' ? extra : {}),
    pass: gatePass,
    reasons: gateCheck ? gateCheck.reasons : ['invalid-gate-check'],
    warnings: gateCheck ? gateCheck.warnings : [],
    textRectsSource: evaled ? evaled.textRectsSource : undefined,
    textRectsCount: gateCheck ? gateCheck.textRectsCount : undefined,
    evaluatedInkMassBands: gateCheck ? gateCheck.evaluatedBands : undefined,
    skippedLowMassBands: evaled && evaled.inkMassDetail ? evaled.inkMassDetail.skippedLowMassBands : null,
    ink: m.ink,
    inkMax: thresholds.inkMax,
    inkPass: typeof m.ink === 'number' && Number.isFinite(m.ink) && m.ink <= thresholds.inkMax,
    inkMass: m.inkMass,
    inkMassMax: thresholds.inkMassMax,
    inkMassPass: typeof m.inkMass === 'number' && Number.isFinite(m.inkMass) && m.inkMass <= thresholds.inkMassMax,
    paint: m.paint,
    paintMax: thresholds.paintMax,
    paintPass: typeof m.paint === 'number' && Number.isFinite(m.paint) && m.paint <= thresholds.paintMax,
    blob: m.blob,
    blobMax: thresholds.blobMax,
    blobPass: typeof m.blob === 'number' && Number.isFinite(m.blob) && m.blob <= thresholds.blobMax,
    centroidWorst: m.centroidWorst,
    shiftTotal: m.shiftTotal,
    inkMassWorstAt: m.inkMassWorstAt || '',
    shiftWorstAt: evaled && evaled.inkDetail ? evaled.inkDetail.shiftWorstAt : '',
    pixelPassFour: gatePass,
  };
}
