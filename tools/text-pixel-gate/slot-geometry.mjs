import { GOLDEN_THRESHOLDS, resolveThresholds } from '../golden-compare/compare-metrics.mjs';
import { penRun, codePointsOf } from '../../src/text-l1/pen-run.mjs';
import { resolveCharAdvance, resolveKernDelta } from '../../src/text-pack/pack-text-slots.mjs';

export const OFFICIAL_TEXT_GATE_THRESHOLDS = GOLDEN_THRESHOLDS;

export const STAGE_SIZE = Object.freeze({ width: 960, height: 480 });
export const DEFAULT_BG_RGB = Object.freeze([255, 255, 255]);
export const FIXED_DIGIT_ALPHABET = '0123456789:/.%+- ';

function deepFreezeScene(scene) {
  const slots = Object.freeze(scene.slots.map((s) => Object.freeze({ ...s })));
  return Object.freeze({
    ...scene,
    initial: Object.freeze(scene.initial.slice()),
    target: Object.freeze(scene.target.slice()),
    slots,
  });
}

export const SCENE_DEFINITIONS = Object.freeze([
  deepFreezeScene({
    id: 'hud-large-digits',
    title: '数字 HUD 大字号（3:00 / 圣水 8/10）',
    pureL1Expected: true,
    coverageTags: ['hud-digits', 'bold', 'cjk-mixed', 'baseline-m90'],
    initial: ['3:00', '圣水 8/10'],
    target: ['3:01', '圣水 9/10'],
    slots: [
      { id: 'timer', textAlign: 'left', x: 40, y: 28, width: 280, height: 64, fontPx: 44, fontWeight: 700, lineHeight: 56, color: '#6b4e00', font: 'noto-bold' },
      { id: 'elixir', textAlign: 'left', x: 380, y: 28, width: 360, height: 64, fontPx: 36, fontWeight: 700, lineHeight: 48, color: '#5a167a', font: 'noto-bold' },
    ],
  }),
  deepFreezeScene({
    id: 'mixed-cn-en-label',
    title: '中英文混排标签（经典卡组 圣水消耗 → 经典卡组 圣水回复）',
    pureL1Expected: true,
    coverageTags: ['cjk-latin', 'regular', 'baseline-m90'],
    initial: ['经典卡组 圣水消耗', '经典卡组 Elixir 11'],
    target: ['经典卡组 圣水回复', '经典卡组 Elixir 12'],
    slots: [
      { id: 'labelMain', textAlign: 'left', x: 40, y: 120, width: 560, height: 40, fontPx: 24, fontWeight: 400, lineHeight: 32, color: '#1f2a44', font: 'noto-regular' },
      { id: 'labelSub', textAlign: 'left', x: 40, y: 176, width: 360, height: 34, fontPx: 22, fontWeight: 700, lineHeight: 30, color: '#17365d', font: 'noto-bold' },
    ],
  }),
  deepFreezeScene({
    id: 'continuous-multichar',
    title: '多字符连续文本（EPIC 传奇卡牌 12 → EPIC 传奇卡牌 13）',
    pureL1Expected: true,
    coverageTags: ['multichar-cjk-latin', 'mixed-weight', 'baseline-m90'],
    initial: ['EPIC 传奇卡牌 12', 'RARE 稀有卡牌 07'],
    target: ['EPIC 传奇卡牌 13', 'RARE 稀有卡牌 08'],
    slots: [
      { id: 'epicLine', textAlign: 'left', x: 40, y: 240, width: 520, height: 42, fontPx: 26, fontWeight: 700, lineHeight: 36, color: '#2b1b4a', font: 'noto-bold' },
      { id: 'rareLine', textAlign: 'left', x: 40, y: 296, width: 520, height: 38, fontPx: 24, fontWeight: 400, lineHeight: 32, color: '#173a5e', font: 'noto-regular' },
    ],
  }),
  deepFreezeScene({
    id: 'timer-l1-step',
    title: '固定槽位计时器 L1 更新（2:59 → 2:58）',
    pureL1Expected: true,
    coverageTags: ['fixed-timer', 'same-value-short-circuit', 'baseline-m90'],
    initial: ['2:59', '圣水 8/10'],
    target: ['2:58', '圣水 8/10'],
    slots: [
      { id: 'countdown', textAlign: 'left', x: 40, y: 372, width: 240, height: 56, fontPx: 40, fontWeight: 700, lineHeight: 52, color: '#0f2240', font: 'noto-bold' },
      { id: 'fixedLabel', textAlign: 'left', x: 320, y: 380, width: 300, height: 44, fontPx: 26, fontWeight: 400, lineHeight: 36, color: '#2d4373', font: 'noto-regular' },
    ],
  }),
  deepFreezeScene({
    id: 'hud-four-slot-row',
    title: '四槽同屏 HUD（生命 86/100 · 护甲 40/50 · 金币 1280 · 等级 12）',
    pureL1Expected: true,
    coverageTags: ['multi-slot-4', 'hud-mixed', 'variable-length-numeric'],
    initial: ['生命 86/100', '护甲 40/50', '金币 1280', '等级 12'],
    target: ['生命 75/100', '护甲 35/50', '金币 1345', '等级 13'],
    slots: [
      { id: 'hpBarLabel', textAlign: 'left', x: 24, y: 24, width: 220, height: 38, fontPx: 24, fontWeight: 700, lineHeight: 32, color: '#7a1c1c', font: 'noto-bold' },
      { id: 'armorLabel', textAlign: 'left', x: 256, y: 24, width: 220, height: 38, fontPx: 24, fontWeight: 400, lineHeight: 32, color: '#1d3f6e', font: 'noto-regular' },
      { id: 'goldLabel', textAlign: 'center', x: 488, y: 24, width: 220, height: 38, fontPx: 28, fontWeight: 700, lineHeight: 36, color: '#6b4e00', font: 'noto-bold' },
      { id: 'levelLabel', textAlign: 'right', x: 720, y: 24, width: 216, height: 38, fontPx: 24, fontWeight: 400, lineHeight: 32, color: '#1f2a44', font: 'noto-regular' },
    ],
  }),
  deepFreezeScene({
    id: 'right-align-score-counter',
    title: '右对齐分数计数器（009850 → 012400 与前导零翻转）',
    pureL1Expected: true,
    coverageTags: ['right-align', 'leading-zero', 'variable-width-digits'],
    initial: ['009850', 'SCORE 009850'],
    target: ['012400', 'SCORE 012400'],
    slots: [
      { id: 'scoreNum', textAlign: 'right', x: 580, y: 60, width: 320, height: 64, fontPx: 48, fontWeight: 700, lineHeight: 60, color: '#0f2240', font: 'noto-bold' },
      { id: 'scoreTag', textAlign: 'right', x: 560, y: 140, width: 340, height: 40, fontPx: 24, fontWeight: 400, lineHeight: 32, color: '#2d4373', font: 'noto-regular' },
    ],
  }),
  deepFreezeScene({
    id: 'center-align-battle-banner',
    title: '居中对齐战斗横幅（第 3 波 开始 → 第 4 波 进行中）',
    pureL1Expected: true,
    coverageTags: ['center-align', 'cjk-banner', 'mixed-size'],
    initial: ['第 3 波 开始', '剩余敌人 12'],
    target: ['第 4 波 进行', '剩余敌人 09'],
    slots: [
      { id: 'waveBanner', textAlign: 'center', x: 220, y: 36, width: 520, height: 48, fontPx: 34, fontWeight: 700, lineHeight: 44, color: '#3b1464', font: 'noto-bold' },
      { id: 'enemyCount', textAlign: 'center', x: 280, y: 100, width: 400, height: 36, fontPx: 22, fontWeight: 400, lineHeight: 30, color: '#4a2c2a', font: 'noto-regular' },
    ],
  }),
  deepFreezeScene({
    id: 'mixed-width-cjk-latin-punct',
    title: '混合字宽中英文与全角标点（技能 火球术，Lv.3 → 技能 烈焰风暴，Lv.4）',
    pureL1Expected: true,
    coverageTags: ['mixed-width-cjk-latin', 'fullwidth-punct', 'small-font'],
    initial: ['技能 火球术，Lv.3', '冷却 12.5s。'],
    target: ['技能 烈焰风暴，Lv.4', '冷却 09.8s。'],
    slots: [
      { id: 'skillName', textAlign: 'left', x: 32, y: 200, width: 540, height: 44, fontPx: 30, fontWeight: 700, lineHeight: 40, color: '#5a167a', font: 'noto-bold' },
      { id: 'cooldown', textAlign: 'left', x: 32, y: 260, width: 360, height: 36, fontPx: 20, fontWeight: 400, lineHeight: 28, color: '#173a5e', font: 'noto-regular' },
    ],
  }),
  deepFreezeScene({
    id: 'narrow-tall-small-font-stack',
    title: '多行窄槽小字号栈（16px / 18px / 20px 三档）',
    pureL1Expected: true,
    coverageTags: ['small-font-16-20', 'three-slot-stack', 'mixed-align'],
    initial: ['数量 01/20', '伤害 128', '暴击率 15%'],
    target: ['数量 19/20', '伤害 256', '暴击率 25%'],
    slots: [
      { id: 'stackCount', textAlign: 'left', x: 40, y: 40, width: 260, height: 28, fontPx: 16, fontWeight: 400, lineHeight: 24, color: '#1f2a44', font: 'noto-regular' },
      { id: 'stackDamage', textAlign: 'center', x: 340, y: 38, width: 240, height: 30, fontPx: 18, fontWeight: 700, lineHeight: 26, color: '#7a1c1c', font: 'noto-bold' },
      { id: 'stackCrit', textAlign: 'right', x: 620, y: 36, width: 260, height: 32, fontPx: 20, fontWeight: 400, lineHeight: 28, color: '#17365d', font: 'noto-regular' },
    ],
  }),
]);

export const NON_PURE_L1_SCENE_FIXTURES = Object.freeze([
  deepFreezeScene({
    id: 'boundary-non-whitelist-middle-dot',
    title: '非白名单间隔号 U+00B7 回退 L2 旁证（不混入纯 L1 分子）',
    pureL1Expected: false,
    expectedTierPerSlot: [2, 2],
    expectedNonL1Reasons: ['non-whitelist-codepoint'],
    coverageTags: ['boundary-fixture', 'non-whitelist-punct', 'l2-fallback'],
    initial: ['经典卡组 · 圣水消耗', '第 1 波 · 准备'],
    target: ['经典卡组 · 圣水回复', '第 2 波 · 开始'],
    slots: [
      { id: 'dotLabelA', textAlign: 'left', x: 40, y: 60, width: 560, height: 40, fontPx: 24, fontWeight: 400, lineHeight: 32, color: '#1f2a44', font: 'noto-regular' },
      { id: 'dotLabelB', textAlign: 'left', x: 40, y: 120, width: 560, height: 40, fontPx: 24, fontWeight: 700, lineHeight: 32, color: '#17365d', font: 'noto-bold' },
    ],
  }),
  deepFreezeScene({
    id: 'boundary-edge-consecutive-space',
    title: '首尾/连续空格折叠回退 L2 旁证（whiteSpace=pre DOM 与 packer 口径差异如实呈现）',
    pureL1Expected: false,
    expectedTierPerSlot: [2, 2],
    expectedNonL1Reasons: ['edge-space-collapse', 'consecutive-space-collapse'],
    coverageTags: ['boundary-fixture', 'space-collapse', 'l2-fallback'],
    initial: [' 前导空格', '连续  空格'],
    target: ['尾空格 ', '双  空格'],
    slots: [
      { id: 'edgeSpace', textAlign: 'left', x: 40, y: 200, width: 480, height: 40, fontPx: 24, fontWeight: 400, lineHeight: 32, color: '#1f2a44', font: 'noto-regular' },
      { id: 'doubleSpace', textAlign: 'left', x: 40, y: 260, width: 480, height: 40, fontPx: 24, fontWeight: 700, lineHeight: 32, color: '#17365d', font: 'noto-bold' },
    ],
  }),
  deepFreezeScene({
    id: 'boundary-cjk-ext-b-non-bmp',
    title: '非 BMP 汉字扩展 B 区字符回退 L2 旁证（surrogate pair 不进 L1 快路径）',
    pureL1Expected: false,
    expectedNonL1Reasons: ['non-bmp-or-emoji-codepoint'],
    coverageTags: ['boundary-fixture', 'non-bmp-cjk-ext-b', 'l2-fallback'],
    expectedTierPerSlot: [2, 2],
    initial: ['扩展字 𠀀', '扩展字 𠀀'],
    target: ['扩展字 𠀁', '扩展字 𠀁'],
    slots: [
      { id: 'extBRegular', textAlign: 'left', x: 40, y: 340, width: 420, height: 44, fontPx: 28, fontWeight: 400, lineHeight: 38, color: '#4b1d6e', font: 'noto-regular' },
      { id: 'extBBold', textAlign: 'left', x: 40, y: 396, width: 420, height: 44, fontPx: 28, fontWeight: 700, lineHeight: 38, color: '#4b1d6e', font: 'noto-bold' },
    ],
  }),
]);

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

function hasDefinedOwn(obj, key) {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
}

function isValidCount(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && Number.isInteger(v);
}

function isExplicitNullIn(boxesObj, metrics, keys) {
  for (const k of keys) {
    if (boxesObj && boxesObj[k] === null) return true;
    if (metrics && metrics[k] === null) return true;
  }
  return false;
}

function extractCountPair(boxesObj, boxesKeys, metrics, metricsKey) {
  const sources = [];
  if (boxesObj) {
    for (const k of boxesKeys) {
      if (boxesObj[k] !== undefined) sources.push(boxesObj[k]);
    }
  }
  if (metrics && metrics[metricsKey] !== undefined) sources.push(metrics[metricsKey]);
  const hasCorrupt = sources.some((v) => !isValidCount(v));
  const positiveValues = sources.filter((v) => isValidCount(v) && v > 0);
  const validValues = sources.filter((v) => isValidCount(v));
  return {
    hasAnyValue: sources.length > 0,
    hasCorrupt,
    positive: positiveValues.length > 0 ? Math.max(...positiveValues) : (validValues.length ? Math.max(...validValues) : null),
    isZero: sources.length > 0 && !hasCorrupt && sources.every((v) => v === 0),
  };
}

export function evaluateTextPixelGateResult(evaled, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const thresholds = resolveThresholds(opts.thresholds || {});
  if (!evaled || typeof evaled !== 'object' || !evaled.metrics || typeof evaled.metrics !== 'object') {
    return { pass: false, reasons: ['invalid-eval-result'], warnings: [], textMismatches: null, textMismatchesPass: false, thresholds };
  }
  const reasons = Array.isArray(evaled.reasons) ? [...evaled.reasons] : [];
  const warnings = Array.isArray(evaled.warnings) ? [...evaled.warnings] : [];
  if (evaled.pass === false && reasons.length === 0) reasons.push('upstream-fail');
  if (Array.isArray(evaled.errors) && evaled.errors.length > 0) reasons.push('render-errors');

  const metrics = evaled.metrics;
  const textMetricDisabled = evaled.textEnabled === false;
  const metricChecks = [
    ['ink', thresholds.inkMax, 'ink'],
    ['inkMass', thresholds.inkMassMax, 'ink-mass'],
    ['paint', thresholds.paintMax, 'paint'],
    ['blob', thresholds.blobMax, 'blob'],
  ];
  for (const [key, max, reason] of metricChecks) {
    const v = metrics[key];
    if (textMetricDisabled && (key === 'ink' || key === 'inkMass') && (v === null || v === undefined)) continue;
    if (!(typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max)) reasons.push(reason);
  }

  const boxesObj = evaled.boxes && typeof evaled.boxes === 'object' ? evaled.boxes : null;
  const boxMetricKeys = ['maxBoxDeltaPx', 'rects', 'text', 'onlyReference', 'onlyAdapted'];
  const hasAnyBoxEvidence = boxesObj !== null || boxMetricKeys.some((k) => hasDefinedOwn(metrics, k));

  const textPair = extractCountPair(boxesObj, ['textMismatches', 'text'], metrics, 'text');
  const rectsPair = extractCountPair(boxesObj, ['mismatches', 'rects'], metrics, 'rects');
  const onlyRefPair = extractCountPair(boxesObj, ['onlyReference'], metrics, 'onlyReference');
  const onlyAdaptedPair = extractCountPair(boxesObj, ['onlyAdapted'], metrics, 'onlyAdapted');

  // Explicit null on count/box fields is evaluateGolden's "box check skipped / dimension mismatch" sentinel, never a valid 0.
  const textNull = isExplicitNullIn(boxesObj, metrics, ['textMismatches', 'text']);
  const rectsNull = isExplicitNullIn(boxesObj, metrics, ['mismatches', 'rects']);
  const structureNull = isExplicitNullIn(boxesObj, metrics, ['onlyReference', 'onlyAdapted']);

  // Once ANY box/text/structure evidence is claimed, ALL FOUR count dimensions must be present as valid integers
  // (prevents deleting metrics.text or passing text=null while supplying maxBoxDelta=0).
  const missingRequiredCount = hasAnyBoxEvidence
    && (!textPair.hasAnyValue || !rectsPair.hasAnyValue || !onlyRefPair.hasAnyValue || !onlyAdaptedPair.hasAnyValue);

  const textBad = !hasAnyBoxEvidence || textNull || missingRequiredCount || textPair.hasCorrupt || textPair.positive === null || textPair.positive > 0;
  const rectsBad = rectsNull || missingRequiredCount || rectsPair.hasCorrupt || (hasAnyBoxEvidence && (!rectsPair.hasAnyValue || rectsPair.positive > 0));
  const structureBad = structureNull || missingRequiredCount
    || onlyRefPair.hasCorrupt || onlyAdaptedPair.hasCorrupt
    || (hasAnyBoxEvidence && (!onlyRefPair.hasAnyValue || !onlyAdaptedPair.hasAnyValue || onlyRefPair.positive > 0 || onlyAdaptedPair.positive > 0))
    || (boxesObj && Array.isArray(boxesObj.duplicateCandidatePaths) && boxesObj.duplicateCandidatePaths.length > 0)
    || (boxesObj && Array.isArray(boxesObj.duplicateGoldenPaths) && boxesObj.duplicateGoldenPaths.length > 0);

  if (!hasAnyBoxEvidence || missingRequiredCount) reasons.push('missing-boxes');
  if (rectsBad) reasons.push('rects');
  if (textBad) reasons.push('text');
  if (structureBad) reasons.push('structure');
  if (boxesObj && boxesObj.pass === false && !rectsBad && !textBad && !structureBad) {
    reasons.push('boxes-fail');
  }

  const optionBoxDelta = opts.maxBoxDelta;
  const hasOptionBoxDelta = optionBoxDelta !== undefined && optionBoxDelta !== null;
  const effectiveBoxDelta = hasOptionBoxDelta ? optionBoxDelta : metrics.maxBoxDeltaPx;
  if (hasOptionBoxDelta) {
    if (!(typeof effectiveBoxDelta === 'number' && Number.isFinite(effectiveBoxDelta) && effectiveBoxDelta >= 0 && effectiveBoxDelta <= thresholds.boxTolerancePx)) {
      reasons.push('box-tolerance');
    }
  } else {
    // Box delta is required whenever box evidence exists (or maxBoxDeltaPx own key exists, even if null).
    const hasDeltaKey = hasAnyBoxEvidence || Object.prototype.hasOwnProperty.call(metrics, 'maxBoxDeltaPx');
    if (hasDeltaKey) {
      const deltaOk = typeof effectiveBoxDelta === 'number' && Number.isFinite(effectiveBoxDelta) && effectiveBoxDelta >= 0 && effectiveBoxDelta <= thresholds.boxTolerancePx;
      if (!deltaOk) reasons.push('box-tolerance');
    }
  }

  const rawTextRectsCount = opts.textRectsCount !== undefined && opts.textRectsCount !== null ? opts.textRectsCount : countTextRects(evaled);
  const textRectsCountValid = Number.isInteger(rawTextRectsCount) && rawTextRectsCount >= 0;
  const textRectsCount = textRectsCountValid ? rawTextRectsCount : -1;
  const evaluatedBands = evaled.inkMassDetail ? evaled.inkMassDetail.evaluatedBands : 0;

  if (!textRectsCountValid || textRectsCount === 0) {
    reasons.push('ink-textrects-empty');
  }
  if (evaled.textEnabled !== false && !(evaluatedBands > 0)) {
    reasons.push('inkmass-no-evaluated-bands');
  }
  const uniqueReasons = Array.from(new Set(reasons));
  const textMismatches = textPair.positive !== null && Number.isInteger(textPair.positive) && !textNull && !textPair.hasCorrupt
    ? textPair.positive
    : null;
  return {
    pass: uniqueReasons.length === 0,
    reasons: uniqueReasons,
    warnings,
    textRectsCount,
    evaluatedBands,
    textMismatches,
    textMismatchesPass: textMismatches === 0 && !textBad,
    textMismatchesMax: 0,
    boxMismatches: rectsPair.positive !== null && isValidCount(rectsPair.positive) && !rectsNull ? rectsPair.positive : null,
    thresholds,
  };
}

function countTextRects(evaled) {
  if (!evaled.inkDetail || !Array.isArray(evaled.inkDetail.samples)) return 0;
  return evaled.inkDetail.samples.length;
}

export function admissionMatchesSceneExpectation(scene, updateInfo) {
  const admission = summarizeSlotAdmission(updateInfo);
  const pureL1Expected = !scene || scene.pureL1Expected !== false;
  if (pureL1Expected) {
    return Boolean(admission.allPureL1Admitted && updateInfo && updateInfo.pureL1SlotsPass);
  }
  const expectedTiers = scene && Array.isArray(scene.expectedTierPerSlot) ? scene.expectedTierPerSlot : null;
  const results = updateInfo && Array.isArray(updateInfo.results) ? updateInfo.results : null;
  if (expectedTiers && results && results.length === expectedTiers.length) {
    return results.every((r, idx) => {
      if (!r || typeof r !== 'object') return false;
      const expectedTier = expectedTiers[idx];
      if (r.tier !== expectedTier) return false;
      return expectedTier === 1 ? r.needsLayout === false : r.needsLayout === true;
    });
  }
  return !admission.allPureL1Admitted;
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

function safeResolveGateThresholds(candidate) {
  if (!candidate || typeof candidate !== 'object') return resolveThresholds({});
  const picked = {};
  for (const k of ['paintMax', 'blobMax', 'inkMax', 'inkMassMax', 'boxTolerancePx', 'tolerancePx', 'tolerance']) {
    if (candidate[k] !== undefined && candidate[k] !== null) picked[k] = candidate[k];
  }
  try {
    return resolveThresholds(picked);
  } catch {
    return resolveThresholds({});
  }
}

export function summarizeGateMetrics(evaled, gateCheck, extra = {}) {
  const validEvaled = Boolean(evaled && typeof evaled === 'object' && evaled.metrics && typeof evaled.metrics === 'object');
  const m = validEvaled ? evaled.metrics : {};
  const textMetricDisabled = validEvaled && evaled.textEnabled === false;
  // Use the exact thresholds that the gate check enforced (already range-checked by evaluateTextPixelGateResult),
  // or re-run evaluation when no valid gateCheck was supplied so summary verdict never trusts a forged pass flag.
  let gate = gateCheck && typeof gateCheck === 'object' && Array.isArray(gateCheck.reasons) ? gateCheck : null;
  const gateThresholds = gate && gate.thresholds && typeof gate.thresholds === 'object'
    ? safeResolveGateThresholds(gate.thresholds)
    : (gate && gate.thresholds ? resolveThresholds(gate.thresholds) : resolveThresholds({}));
  const recomputed = validEvaled
    ? evaluateTextPixelGateResult(evaled, { thresholds: gateThresholds })
    : { pass: false, reasons: ['invalid-eval-result'], warnings: [], textRectsCount: 0, evaluatedBands: 0, textMismatches: null, textMismatchesPass: false, boxMismatches: null, thresholds: gateThresholds };
  const thresholds = recomputed.thresholds || gateThresholds;

  // Merge gateCheck reasons (if provided) with recomputed reasons; verdict is strictly recomputed from evaled so
  // neither a forged gateCheck.pass nor a forged evaled.pass/evaled.reasons can produce a false green.
  const reasons = Array.from(new Set([
    ...recomputed.reasons,
    ...(gate ? gate.reasons : ['invalid-gate-check']),
    ...(gate && gate.pass === false && gate.reasons.length === 0 ? ['gate-check-fail'] : []),
  ]));
  const warnings = validEvaled && Array.isArray(evaled.warnings) ? [...evaled.warnings] : [];
  const gatePass = reasons.length === 0 && recomputed.pass === true && (!gate || gate.pass !== false);

  const numLeq = (v, max, enabled = true) => {
    if (!enabled && (v === null || v === undefined)) return true;
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max;
  };
  const inkPass = numLeq(m.ink, thresholds.inkMax, !textMetricDisabled);
  const inkMassPass = numLeq(m.inkMass, thresholds.inkMassMax, !textMetricDisabled);
  const paintPass = numLeq(m.paint, thresholds.paintMax, true);
  const blobPass = numLeq(m.blob, thresholds.blobMax, true);
  const pixelPassFour = inkPass && inkMassPass && paintPass && blobPass;

  const textMismatches = recomputed.textMismatches !== undefined ? recomputed.textMismatches : (gate ? gate.textMismatches : null);
  const textMismatchesPass = recomputed.textMismatchesPass === true && textMismatches === 0;
  const boxMismatches = recomputed.boxMismatches !== undefined ? recomputed.boxMismatches : null;
  const rectsMismatch = boxMismatches !== null ? boxMismatches : (m.rects !== undefined ? m.rects : null);
  const rectsMismatchPass = rectsMismatch === 0 && !reasons.includes('rects');
  const maxBoxDeltaPx = m.maxBoxDeltaPx !== undefined ? m.maxBoxDeltaPx : null;
  const maxBoxDeltaPass = typeof maxBoxDeltaPx === 'number' && Number.isFinite(maxBoxDeltaPx) && maxBoxDeltaPx >= 0 && maxBoxDeltaPx <= thresholds.boxTolerancePx;
  const boxPass = Boolean(recomputed.pass) && textMismatchesPass && rectsMismatchPass && maxBoxDeltaPass
    && !reasons.includes('structure') && !reasons.includes('boxes-fail') && !reasons.includes('missing-boxes');

  const textRectsCount = recomputed.textRectsCount !== undefined ? recomputed.textRectsCount : (gate ? gate.textRectsCount : undefined);
  const evaluatedBands = recomputed.evaluatedBands !== undefined ? recomputed.evaluatedBands : (gate ? gate.evaluatedBands : undefined);

  return {
    ...(extra && typeof extra === 'object' ? extra : {}),
    pass: gatePass,
    reasons,
    warnings: gate && Array.isArray(gate.warnings) ? Array.from(new Set([...warnings, ...gate.warnings])) : warnings,
    textRectsSource: evaled ? evaled.textRectsSource : undefined,
    textRectsCount,
    evaluatedInkMassBands: evaluatedBands,
    skippedLowMassBands: evaled && evaled.inkMassDetail ? evaled.inkMassDetail.skippedLowMassBands : null,
    ink: m.ink,
    inkMax: thresholds.inkMax,
    inkPass,
    inkMass: m.inkMass,
    inkMassMax: thresholds.inkMassMax,
    inkMassPass,
    paint: m.paint,
    paintMax: thresholds.paintMax,
    paintPass,
    blob: m.blob,
    blobMax: thresholds.blobMax,
    blobPass,
    textMismatches,
    textMismatchesMax: 0,
    textMismatchesPass,
    rectsMismatch,
    rectsMismatchPass,
    maxBoxDeltaPx,
    maxBoxDeltaPass,
    boxPass,
    textMismatchDetails: evaled && evaled.boxes && Array.isArray(evaled.boxes.textMismatchDetails) ? evaled.boxes.textMismatchDetails : undefined,
    centroidWorst: m.centroidWorst,
    shiftTotal: m.shiftTotal,
    inkMassWorstAt: m.inkMassWorstAt || '',
    shiftWorstAt: evaled && evaled.inkDetail ? evaled.inkDetail.shiftWorstAt : '',
    pixelPassFour,
  };
}

const FULLWIDTH_PUNCT_RE = /[\u3000-\u303f\uff01-\uff60\uffe0-\uffe5]/u;
const CJK_IDEOGRAPH_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;
const ASCII_ALNUM_RE = /[A-Za-z0-9]/;
const DIGIT_RE = /[0-9]/;

function numericTokenLengths(text) {
  const tokens = String(text).match(/[0-9]+/g) || [];
  return new Set(tokens.map((t) => t.length));
}

export function analyzeSceneCoverageClaims(scene) {
  if (!scene || typeof scene !== 'object' || Array.isArray(scene)) {
    throw new TypeError('analyzeSceneCoverageClaims: scene must be an object');
  }
  const tags = Array.isArray(scene.coverageTags) ? scene.coverageTags.filter((t) => typeof t === 'string') : [];
  const initial = Array.isArray(scene.initial) ? scene.initial : [];
  const target = Array.isArray(scene.target) ? scene.target : [];
  const texts = [...initial, ...target].map((t) => String(t));
  const joined = texts.join('');
  const slots = Array.isArray(scene.slots) ? scene.slots.filter((s) => s && typeof s === 'object') : [];
  const violations = [];
  const requireClaim = (tag, ok, detail) => {
    if (tags.includes(tag) && !ok) violations.push(`${tag}:${detail}`);
  };
  const alignSet = new Set(slots.map((s) => s.textAlign || 'left'));
  const weightSet = new Set(slots.map((s) => ((Number(s.fontWeight) >= 600 || s.font === 'noto-bold') ? 'bold' : 'regular')));
  const sizeSet = new Set(slots.map((s) => s.fontPx));
  const numberLengths = numericTokenLengths(joined);
  requireClaim('fullwidth-punct', FULLWIDTH_PUNCT_RE.test(joined), 'no U+3000-U+303F / U+FF00-U+FFEF fullwidth punctuation in scene text');
  requireClaim('cjk-mixed', CJK_IDEOGRAPH_RE.test(joined), 'no CJK ideograph in scene text');
  requireClaim('cjk-latin', CJK_IDEOGRAPH_RE.test(joined) && ASCII_ALNUM_RE.test(joined), 'needs both CJK ideograph and ASCII letter/digit');
  requireClaim('multichar-cjk-latin', CJK_IDEOGRAPH_RE.test(joined) && ASCII_ALNUM_RE.test(joined) && Array.from(joined).length > 4, 'needs multi-char CJK+Latin text');
  requireClaim('cjk-banner', CJK_IDEOGRAPH_RE.test(joined), 'no CJK ideograph in scene text');
  requireClaim('hud-digits', DIGIT_RE.test(joined) && joined.includes(':'), 'needs digits and colon');
  requireClaim('hud-mixed', DIGIT_RE.test(joined) && CJK_IDEOGRAPH_RE.test(joined), 'needs CJK and digits');
  requireClaim('mixed-width-cjk-latin', CJK_IDEOGRAPH_RE.test(joined) && ASCII_ALNUM_RE.test(joined), 'needs CJK and ASCII width mix');
  requireClaim('fixed-timer', /[0-9]:[0-9][0-9]/.test(joined), 'needs mm:ss timer text');
  requireClaim('leading-zero', /(^|[^0-9])0[0-9]/.test(joined), 'no leading-zero numeric token');
  requireClaim('non-whitelist-punct', joined.includes('\u00b7'), 'needs non-whitelist U+00B7 middle dot');
  requireClaim('space-collapse', texts.some((t) => /^\s|\s$|\s\s/.test(t)), 'needs edge or consecutive space text');
  requireClaim('non-bmp-cjk-ext-b', Array.from(joined).some((ch) => ch.codePointAt(0) > 0xffff), 'needs non-BMP code point');
  requireClaim('right-align', alignSet.has('right'), 'no right-aligned slot');
  requireClaim('center-align', alignSet.has('center'), 'no center-aligned slot');
  requireClaim('mixed-align', alignSet.size >= 2, 'fewer than 2 distinct textAlign values');
  requireClaim('multi-slot-4', slots.length >= 4, `only ${slots.length} slots`);
  requireClaim('three-slot-stack', slots.length >= 3, `only ${slots.length} slots`);
  requireClaim('bold', weightSet.has('bold'), 'no bold slot');
  requireClaim('regular', weightSet.has('regular'), 'no regular slot');
  requireClaim('mixed-weight', weightSet.size >= 2, 'single weight only');
  requireClaim('mixed-size', sizeSet.size >= 2, 'single fontPx only');
  requireClaim('small-font', slots.some((s) => Number(s.fontPx) <= 22), 'no fontPx <= 22');
  requireClaim('small-font-16-20', [16, 18, 20].every((px) => slots.some((s) => Number(s.fontPx) === px)), 'missing 16/18/20px slot');
  requireClaim('same-value-short-circuit', initial.some((t, i) => t === target[i]), 'no slot text stays identical between initial and target');
  requireClaim('variable-length-numeric', numberLengths.size >= 2, 'numeric token lengths are uniform');
  return { ok: violations.length === 0, violations, tags: tags.slice() };
}

export function validateSceneDefinition(scene, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (!scene || typeof scene !== 'object' || Array.isArray(scene)) {
    throw new TypeError('validateSceneDefinition: scene must be an object');
  }
  if (typeof scene.id !== 'string' || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(scene.id)) {
    throw new RangeError(`validateSceneDefinition: invalid scene id ${JSON.stringify(scene.id)} (expected kebab-case [a-z0-9-])`);
  }
  if (scene.title !== undefined && (typeof scene.title !== 'string' || !scene.title.trim())) {
    throw new TypeError(`validateSceneDefinition(${scene.id}): title must be non-empty string when provided`);
  }
  if (!Array.isArray(scene.slots) || scene.slots.length === 0) {
    throw new TypeError(`validateSceneDefinition(${scene.id}): slots must be a non-empty array`);
  }
  if (!Array.isArray(scene.initial) || !Array.isArray(scene.target)
    || scene.initial.length !== scene.slots.length || scene.target.length !== scene.slots.length) {
    throw new TypeError(`validateSceneDefinition(${scene.id}): initial and target must be string arrays matching slots length (${scene.slots.length})`);
  }
  for (const [phase, arr] of [['initial', scene.initial], ['target', scene.target]]) {
    for (let i = 0; i < arr.length; i += 1) {
      if (typeof arr[i] !== 'string') {
        throw new TypeError(`validateSceneDefinition(${scene.id}): ${phase}[${i}] must be a string`);
      }
      if (Array.from(arr[i]).length > 120) {
        throw new RangeError(`validateSceneDefinition(${scene.id}): ${phase}[${i}] exceeds 120 code points`);
      }
      if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(arr[i])) {
        throw new RangeError(`validateSceneDefinition(${scene.id}): ${phase}[${i}] contains newline or control characters (\\n, CR, etc. unsupported in single-line L1 slot gate)`);
      }
    }
  }

  const seenSlotIds = new Set();
  const normalizedSlots = [];
  const allowOverlap = opts.allowOverlap === true;
  const stageW = opts.stageWidth !== undefined ? Number(opts.stageWidth) : STAGE_SIZE.width;
  const stageH = opts.stageHeight !== undefined ? Number(opts.stageHeight) : STAGE_SIZE.height;
  assertGateFiniteNumber(stageW, 'stageWidth');
  assertGateFiniteNumber(stageH, 'stageHeight');

  for (let i = 0; i < scene.slots.length; i += 1) {
    const s = scene.slots[i];
    if (!s || typeof s !== 'object' || Array.isArray(s)) {
      throw new TypeError(`validateSceneDefinition(${scene.id}): slot[${i}] must be an object`);
    }
    if (typeof s.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(s.id)) {
      throw new RangeError(`validateSceneDefinition(${scene.id}): invalid slot[${i}].id ${JSON.stringify(s.id)}`);
    }
    if (seenSlotIds.has(s.id)) {
      throw new RangeError(`validateSceneDefinition(${scene.id}): duplicate slot id "${s.id}"`);
    }
    seenSlotIds.add(s.id);

    const textAlign = s.textAlign === undefined ? 'left' : s.textAlign;
    if (!['left', 'center', 'right'].includes(textAlign)) {
      throw new RangeError(`validateSceneDefinition(${scene.id}/${s.id}): textAlign must be left|center|right, got ${String(s.textAlign)}`);
    }
    for (const k of ['x', 'y', 'width', 'height', 'fontPx', 'fontWeight', 'lineHeight']) {
      assertGateFiniteNumber(s[k], `slot ${scene.id}/${s.id}.${k}`);
    }
    if (s.width <= 0 || s.height <= 0 || s.fontPx <= 0 || s.lineHeight <= 0) {
      throw new RangeError(`validateSceneDefinition(${scene.id}/${s.id}): width, height, fontPx and lineHeight must be positive (width=${s.width}, height=${s.height})`);
    }
    if (!Number.isInteger(s.fontWeight) || s.fontWeight < 100 || s.fontWeight > 900) {
      throw new RangeError(`validateSceneDefinition(${scene.id}/${s.id}): fontWeight must be integer in [100,900], got ${s.fontWeight}`);
    }
    if (s.x < 0 || s.y < 0 || s.x + s.width > stageW || s.y + s.height > stageH) {
      throw new RangeError(`validateSceneDefinition(${scene.id}/${s.id}): slot box [${s.x},${s.y},${s.width},${s.height}] exceeds stage bounds ${stageW}x${stageH}`);
    }
    let font = s.font;
    if (font !== undefined && font !== 'noto-regular' && font !== 'noto-bold') {
      throw new RangeError(`validateSceneDefinition(${scene.id}/${s.id}): font must be noto-regular or noto-bold, got ${String(font)}`);
    }
    if (font === undefined) font = s.fontWeight >= 600 ? 'noto-bold' : 'noto-regular';
    if (font === 'noto-bold' && s.fontWeight < 600) {
      throw new RangeError(`validateSceneDefinition(${scene.id}/${s.id}): font=noto-bold conflicts with fontWeight=${s.fontWeight} (<600)`);
    }
    if (font === 'noto-regular' && s.fontWeight >= 600) {
      throw new RangeError(`validateSceneDefinition(${scene.id}/${s.id}): font=noto-regular conflicts with fontWeight=${s.fontWeight} (>=600)`);
    }
    if (s.color !== undefined && (typeof s.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(s.color))) {
      throw new RangeError(`validateSceneDefinition(${scene.id}/${s.id}): color must be #RRGGBB hex string, got ${String(s.color)}`);
    }
    normalizedSlots.push(Object.freeze({
      ...s,
      textAlign,
      font,
      color: s.color || '#1f2a44',
    }));
  }

  if (scene.coverageTags !== undefined) {
    if (!Array.isArray(scene.coverageTags) || scene.coverageTags.some((t) => typeof t !== 'string' || !t.trim())) {
      throw new TypeError(`validateSceneDefinition(${scene.id}): coverageTags must be an array of non-empty strings`);
    }
    const claims = analyzeSceneCoverageClaims(scene);
    if (!claims.ok) {
      throw new RangeError(`validateSceneDefinition(${scene.id}): coverageTags contradict scene content: ${claims.violations.join('; ')}`);
    }
  }

  if (!allowOverlap) {
    for (let i = 0; i < normalizedSlots.length; i += 1) {
      const a = normalizedSlots[i];
      for (let j = i + 1; j < normalizedSlots.length; j += 1) {
        const b = normalizedSlots[j];
        const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
        const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
        if (overlapX > 0 && overlapY > 0) {
          throw new RangeError(`validateSceneDefinition(${scene.id}): slot boxes overlap: ${a.id} and ${b.id} (pass allowOverlap:true if intentional)`);
        }
      }
    }
  }

  return {
    ok: true,
    scene: Object.freeze({
      ...scene,
      title: scene.title || scene.id,
      pureL1Expected: scene.pureL1Expected !== undefined ? Boolean(scene.pureL1Expected) : true,
      initial: Object.freeze(scene.initial.slice()),
      target: Object.freeze(scene.target.slice()),
      slots: Object.freeze(normalizedSlots),
    }),
  };
}

export function normalizeSceneDefinitions(scenes, options = {}) {
  if (!Array.isArray(scenes) || scenes.length === 0) {
    throw new TypeError('normalizeSceneDefinitions: scenes must be a non-empty array');
  }
  const seen = new Set();
  const out = [];
  for (const sc of scenes) {
    const { scene } = validateSceneDefinition(sc, options);
    if (seen.has(scene.id)) {
      throw new RangeError(`normalizeSceneDefinitions: duplicate scene id "${scene.id}"`);
    }
    seen.add(scene.id);
    out.push(scene);
  }
  return out;
}

export function resolveDprList(input = [1, 2]) {
  let raw;
  if (input === undefined || input === null) {
    raw = [1, 2];
  } else if (typeof input === 'string') {
    const parts = input.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
    if (parts.length === 0) throw new RangeError('resolveDprList: empty DPR list');
    raw = parts.map((s) => Number(s));
  } else if (Array.isArray(input)) {
    raw = input.slice();
  } else {
    throw new TypeError(`resolveDprList: expected string or array of DPR numbers, got ${typeof input}`);
  }
  if (raw.length === 0) throw new RangeError('resolveDprList: empty DPR array');
  const out = [];
  for (const v of raw) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > 4) {
      throw new RangeError(`resolveDprList: DPR must be a finite number in (0, 4], got ${String(v)}`);
    }
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

export function dprKeyOf(dpr) {
  return `dpr${Number(dpr)}`;
}

export function resolveSceneDefinitions(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  let pool = normalizeSceneDefinitions(SCENE_DEFINITIONS);
  const extras = [];
  if (opts.extraScenes !== undefined && opts.extraScenes !== null) {
    if (!Array.isArray(opts.extraScenes)) throw new TypeError('resolveSceneDefinitions: extraScenes must be an array');
    extras.push(...opts.extraScenes);
  }
  if (extras.length) {
    const validatedExtras = normalizeSceneDefinitions(extras, { allowOverlap: opts.allowOverlap === true });
    const replace = opts.replaceScenes === true || opts.appendScenes === false;
    if (replace) {
      pool = validatedExtras;
    } else {
      const byId = new Map(pool.map((s) => [s.id, s]));
      for (const ex of validatedExtras) byId.set(ex.id, ex);
      pool = Array.from(byId.values());
    }
  }
  if (opts.sceneIds !== undefined && opts.sceneIds !== null) {
    const ids = typeof opts.sceneIds === 'string'
      ? opts.sceneIds.split(',').map((s) => s.trim()).filter(Boolean)
      : Array.isArray(opts.sceneIds) ? opts.sceneIds : null;
    if (!ids || ids.length === 0) throw new RangeError('resolveSceneDefinitions: sceneIds must be a non-empty array or comma-separated string');
    const byId = new Map(pool.map((s) => [s.id, s]));
    const missing = ids.filter((id) => !byId.has(id));
    if (missing.length) {
      throw new RangeError(`resolveSceneDefinitions: unknown scene id(s): ${missing.join(', ')}`);
    }
    const wanted = new Set(ids);
    return pool.filter((s) => wanted.has(s.id));
  }
  return pool;
}

export function analyzeSceneFastPathStatic(sceneInput) {
  const { scene } = validateSceneDefinition(sceneInput, { allowOverlap: true });
  const slots = scene.slots.map((spec, idx) => {
    const fontKey = spec.font || (spec.fontWeight === 700 ? 'noto-bold' : 'noto-regular');
    const checkText = (text, phase) => {
      // Mirror pack-text-slots.mjs penRun arguments: fixedWidth=true, intrinsicWidthIsolation=true,
      // whiteSpace='nowrap', textAlign='left' inside penRun, advances resolved via glyphProvider.resolveBaseAdvance.
      // Without FontShaper metrics here, assume full advance availability ONLY to evaluate penRun's code-point/space fast-path whitelist.
      const advancesRef = {
        resolveBaseAdvance: () => spec.fontPx,
      };
      const pen = penRun({
        text,
        fontKeyId: spec.fontWeight === 700 ? 2 : 1,
        advancesRef,
        advanceResolverArg: 'fontKeyId_cp',
        letterSpacing: 0,
        lineHeight: spec.lineHeight,
        baselineY: computeBaselineFromSlot(spec, null),
        x: spec.x,
        textAlign: 'left',
        whiteSpace: 'nowrap',
        fixedWidth: true,
        intrinsicWidthIsolation: true,
      });
      const normalized = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const hasExplicitNewline = normalized.includes('\n');
      return {
        phase,
        text,
        penRunFastPath: pen.fastPath && !hasExplicitNewline,
        fastPathReason: hasExplicitNewline ? 'explicit-newline-multiline' : pen.reason,
        estimatedMaxLineWidthCssPx: pen.maxLineWidth,
        codePointCount: codePointsOf(text).length,
      };
    };
    const initialCheck = checkText(scene.initial[idx], 'initial');
    const targetCheck = checkText(scene.target[idx], 'target');
    return {
      slotId: spec.id,
      font: fontKey,
      fontPx: spec.fontPx,
      fontWeight: spec.fontWeight,
      textAlign: spec.textAlign,
      pureL1StaticFastPath: initialCheck.penRunFastPath && targetCheck.penRunFastPath,
      initial: initialCheck,
      target: targetCheck,
    };
  });
  return {
    id: scene.id,
    pureL1Expected: scene.pureL1Expected !== false,
    staticWhitelistFastPathAllSlots: slots.every((s) => s.pureL1StaticFastPath),
    pureNodeStaticAnalysis: true,
    advanceMetricsAssumedPresent: true,
    note: 'Static penRun fast-path whitelist analysis with synthetic advance=fontPx (character/space whitelist only; width overflow, DOM line breaks and pixel metrics require real FontShaper + browser run).',
    slots,
  };
}

export function summarizeSceneCoverage(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const scenes = normalizeSceneDefinitions(opts.scenes || SCENE_DEFINITIONS, { allowOverlap: opts.allowOverlap === true });
  const boundaryScenes = Array.isArray(opts.boundaryScenes) ? opts.boundaryScenes : [];
  const dprs = resolveDprList(opts.dprs !== undefined ? opts.dprs : [1, 2]);
  const slotCounts = scenes.map((s) => s.slots.length);
  const fontPxs = Array.from(new Set(scenes.flatMap((s) => s.slots.map((sl) => sl.fontPx)))).sort((a, b) => a - b);
  const fontWeights = Array.from(new Set(scenes.flatMap((s) => s.slots.map((sl) => sl.fontWeight)))).sort((a, b) => a - b);
  const fontFamilies = Array.from(new Set(scenes.flatMap((s) => s.slots.map((sl) => sl.font || (sl.fontWeight === 700 ? 'noto-bold' : 'noto-regular'))))).sort();
  const textAligns = Array.from(new Set(scenes.flatMap((s) => s.slots.map((sl) => sl.textAlign || 'left')))).sort();
  const staticAnalyses = scenes.map((s) => analyzeSceneFastPathStatic(s));
  const expectedPureScenes = scenes.filter((s) => s.pureL1Expected !== false);
  return {
    pureNodeStaticAnalysis: true,
    browserRunVerified: false,
    evidenceBoundary: 'Pure Node configuration and penRun whitelist analysis only. Does NOT represent browser rendering, FontShaper advance verification, or Chrome pixel comparisons.',
    sceneCount: scenes.length,
    defaultSceneCount: SCENE_DEFINITIONS.length,
    boundarySceneCount: boundaryScenes.length,
    expectedPureL1SceneCount: expectedPureScenes.length,
    staticWhitelistPureSceneCount: staticAnalyses.filter((a) => a.staticWhitelistFastPathAllSlots).length,
    expectedPureScenesAllStaticWhitelistOk: expectedPureScenes.every((s) => staticAnalyses.find((a) => a.id === s.id)?.staticWhitelistFastPathAllSlots),
    dprs,
    officialDpr1AndDpr2Included: dprs.includes(1) && dprs.includes(2),
    supportsCustomDpr: true,
    minSlotsPerScene: Math.min(...slotCounts),
    maxSlotsPerScene: Math.max(...slotCounts),
    fontPxValues: fontPxs,
    fontWeights,
    fontFamilies,
    textAligns,
    hasMixedWidthScripts: scenes.some((s) => [...s.initial, ...s.target].some((t) => /[\u4e00-\u9fff]/.test(t) && /[A-Za-z0-9]/.test(t))),
    notes: 'Scene/DPR support is extensible via --scenes / --scene-file / --append-scenes and --dprs. DPR=1 and DPR=2 remain the official required pair; other DPRs (e.g. 1.5, 3) are supported by dynamic scaling and reported per DPR without replacing the dual-DPR requirement.',
  };
}

function uvClose(a, b) {
  return typeof a === 'number' && Number.isFinite(a) && Math.abs(a - b) <= 1e-6;
}

export function decodeL1SlotDrawnText(poolF32, startInstance, instanceCount, glyphTable, fontKeyId = 1, sizeBucketPx = 0, options = {}) {
  if (!(poolF32 instanceof Float32Array) && !(poolF32 instanceof Float64Array)) {
    throw new TypeError('decodeL1SlotDrawnText: poolF32 must be a Float32Array');
  }
  if (!Number.isInteger(startInstance) || startInstance < 0) {
    throw new RangeError(`decodeL1SlotDrawnText: invalid startInstance ${startInstance}`);
  }
  if (!Number.isInteger(instanceCount) || instanceCount < 0) {
    throw new RangeError(`decodeL1SlotDrawnText: invalid instanceCount ${instanceCount}`);
  }
  if (!glyphTable || typeof glyphTable.lookup !== 'function') {
    throw new TypeError('decodeL1SlotDrawnText: glyphTable must be a GlyphAtlasTable-like object with lookup()');
  }
  const poolEndInstance = Math.floor(poolF32.length / 32);
  const count = Math.min(instanceCount, Math.max(0, poolEndInstance - startInstance));
  const cps = [];
  const unknownInstances = [];
  const instancesRead = [];

  // Match a pool TexInstance's UV rect back to its registered glyph record in glyphTable.
  const findCodePointForInstance = (f, base, page) => {
    const u0 = f[base + 4];
    const v0 = f[base + 5];
    const spanU = f[base + 6];
    const spanV = f[base + 7];
    const recs = Array.isArray(glyphTable.records) ? glyphTable.records : null;
    const matchesGlyph = (rec) => rec
      && (rec.fontKeyId === undefined || fontKeyId === undefined || rec.fontKeyId === fontKeyId)
      && (rec.sizeBucketPx === undefined || rec.sizeBucketPx === sizeBucketPx)
      && uvClose(rec.u0, u0) && uvClose(rec.v0, v0)
      && uvClose(rec.spanU, spanU) && uvClose(rec.spanV, spanV)
      && (page < 0 || rec.atlasPage === undefined || Number(rec.atlasPage) === page);

    if (recs) {
      for (const rec of recs) if (matchesGlyph(rec)) return rec.codePoint;
      return null;
    }
    // Fallback when only lookup() is exposed: requires options.codePoints candidate list.
    const cpsToTry = Array.isArray(options.codePoints) ? options.codePoints : [];
    for (const cp of cpsToTry) {
      const rec = glyphTable.lookup(fontKeyId, cp, sizeBucketPx);
      if (matchesGlyph(rec)) return rec.codePoint;
    }
    return null;
  };

  for (let i = 0; i < count; i += 1) {
    const base = (startInstance + i) * 32;
    const f = poolF32;
    const opacity = f[base + 22];
    const alpha = f[base + 15];
    if (!(opacity > 0 && alpha > 0)) continue;
    const page = Number.isFinite(f[base + 24]) ? Math.round(f[base + 24]) : -1;
    const cp = findCodePointForInstance(f, base, page);
    instancesRead.push({ instanceOffset: i, codePoint: cp, x: f[base], y: f[base + 1], page });
    if (cp === null || cp === undefined || cp < 0) {
      unknownInstances.push(i);
      cps.push(0xfffd);
    } else {
      cps.push(cp);
    }
  }

  const text = String.fromCodePoint(...cps);
  const result = {
    text,
    codePoints: cps,
    instanceCountDrawn: cps.length,
    instancesScanned: count,
    unknownGlyphCount: unknownInstances.length,
    unknownInstanceOffsets: unknownInstances,
    instances: instancesRead,
    source: 'packed-pool-texinstance-uv-readback',
  };
  if (options && options.requestedText !== undefined) {
    result.requestedText = options.requestedText;
    result.matchesRequestedText = options.requestedText === text && unknownInstances.length === 0;
  }
  return result;
}

export function buildCandidateBoxesFromDrawn(scene, drawnTexts, options = {}) {
  if (!scene || typeof scene !== 'object' || !Array.isArray(scene.slots)) {
    throw new TypeError('buildCandidateBoxesFromDrawn: scene with slots array required');
  }
  if (!Array.isArray(drawnTexts) || drawnTexts.length !== scene.slots.length) {
    throw new TypeError(`buildCandidateBoxesFromDrawn: drawnTexts length must match slots length (${scene.slots.length})`);
  }
  const stageLeft = options.stageLeft || 0;
  const stageTop = options.stageTop || 0;
  const nodes = scene.slots.map((spec, i) => {
    const text = drawnTexts[i];
    if (typeof text !== 'string') throw new TypeError(`buildCandidateBoxesFromDrawn: drawnTexts[${i}] must be string`);
    return {
      path: `${scene.id}/${spec.id}`,
      layout: [
        Number((spec.x - stageLeft).toFixed(4)),
        Number((spec.y - stageTop).toFixed(4)),
        spec.width,
        spec.height,
      ],
      lines: [{ text }],
    };
  });
  return { nodes };
}

function isVsChromeComparisonKey(ck) {
  return ck.endsWith('VsChromeInitial') || ck.endsWith('VsChromeUpdated');
}

function isGreenVsChromeSummary(sum) {
  return Boolean(sum)
    && sum.pass === true
    && sum.textMismatchesPass === true
    && (sum.textMismatches === undefined || sum.textMismatches === 0);
}

function collectPerDprTextGateFailures(result, dprList) {
  const failures = [];
  for (const dpr of dprList) {
    const key = dprKeyOf(dpr);
    const dp = result && result.perDpr ? result.perDpr[key] : null;
    if (!dp || typeof dp !== 'object') {
      failures.push(`${key}:missing-perDpr`);
      continue;
    }
    if (Array.isArray(dp.pageErrors) && dp.pageErrors.length > 0) {
      failures.push(`${key}:pageErrors=${dp.pageErrors.length}`);
    }
    const scenarios = dp.scenarios && typeof dp.scenarios === 'object' ? Object.values(dp.scenarios) : [];
    if (scenarios.length === 0) failures.push(`${key}:missing-scenarios`);
    for (const sc of scenarios) {
      if (!sc || typeof sc !== 'object') {
        failures.push(`${key}:invalid-scenario`);
        continue;
      }
      const scId = typeof sc.id === 'string' && sc.id ? sc.id : 'unknown';
      const comps = sc.comparisons && typeof sc.comparisons === 'object' ? sc.comparisons : {};
      let vsChromeComparisonCount = 0;
      for (const [ck, comp] of Object.entries(comps)) {
        if (!isVsChromeComparisonKey(ck)) continue;
        vsChromeComparisonCount += 1;
        const sum = comp && comp.summary;
        if (!isGreenVsChromeSummary(sum)) {
          failures.push(`${key}:${scId}:${ck}:pass=${sum && sum.pass}:textMismatches=${sum && sum.textMismatches}`);
        }
      }
      if (vsChromeComparisonCount === 0) failures.push(`${key}:${scId}:missing-vsChrome-comparison`);
      if (sc.pureL1Expected !== false && sc.pureL1Pass !== true) {
        failures.push(`${key}:${scId}:pureL1Pass=${sc.pureL1Pass}`);
      }
    }
    const nc = result && result.negativeControls ? result.negativeControls[key] : null;
    if (!nc || nc.teethVerified !== true) failures.push(`${key}:negativeControls.teethVerified!=true`);
  }
  return failures;
}

export function isTextPixelGateResultPassing(result, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (!result || typeof result !== 'object' || !result.summary) return false;
  const s = result.summary;
  if (opts.requireBothDprs === true) {
    if (s.allVsChromeTextGatesPassBothDpr !== true || s.dualDpr12Covered !== true) return false;
  }
  if (s.allVsChromeTextGatesPassConfiguredDprs !== true) return false;
  if (s.negativeControlsAllTeethVerified !== true) return false;
  if (s.allIrVsOldPassConfiguredDprs !== true) return false;
  if (Array.isArray(result.pageErrors) && result.pageErrors.length > 0) return false;
  if (result.remoteExecution && typeof result.remoteExecution.remoteRunnerExitCode === 'number' && result.remoteExecution.remoteRunnerExitCode !== 0) {
    return false;
  }

  const dprs = Array.isArray(s.configuredDprs) && s.configuredDprs.length
    ? s.configuredDprs
    : Object.keys(result.perDpr || {}).map((k) => Number(String(k).replace(/^dpr/, ''))).filter((n) => Number.isFinite(n));
  if (!dprs.length) return false;

  if (!Array.isArray(s.rows) || s.rows.length === 0) return false;
  for (const row of s.rows) {
    if (!row || !row.byDpr || typeof row.byDpr !== 'object') return false;
    for (const dpr of dprs) {
      const byDprVal = row.byDpr[dprKeyOf(dpr)];
      if (!byDprVal || typeof byDprVal !== 'object') return false;
      let rowVsChromeCount = 0;
      for (const [ck, comp] of Object.entries(byDprVal)) {
        if (!isVsChromeComparisonKey(ck)) continue;
        rowVsChromeCount += 1;
        if (!comp || comp.pass !== true || comp.textMismatchesPass !== true || (comp.textMismatches !== undefined && comp.textMismatches !== 0)) {
          return false;
        }
      }
      if (rowVsChromeCount === 0) return false;
    }
  }

  const failures = collectPerDprTextGateFailures(result, dprs);
  if (failures.length) return false;
  const ncForDprs = dprs.map((d) => (result.negativeControls ? result.negativeControls[dprKeyOf(d)] : null));
  if (ncForDprs.some((nc) => !nc || nc.teethVerified !== true)) return false;
  return true;
}

export function gateExitCode(result, options = {}) {
  return isTextPixelGateResultPassing(result, options) ? 0 : 1;
}
