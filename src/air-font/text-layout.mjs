/**
 * air-font 纯函数文本排版与断行（浏览器 / 微信小游戏 / Node 通用，纯 metricsProvider 度量）。
 *
 * layoutText({
 *   text, font: { family, sizePx, weight, style },
 *   letterSpacing = 0, lineHeightPx, lineHeight, whiteSpace = 'normal', textAlign = 'left', textTransform = 'none',
 *   maxWidth, width, metricsProvider,
 * }) -> {
 *   text,            // 输入原文（未做 textTransform，供上报使用）
 *   originalText,    // text 的别名
 *   visualText,      // 应用 textTransform 后的文本（用于绘制）
 *   lines: [{
 *     text,          // 该行视觉文本 = glyphs.map(g => g.char).join('')
 *     width,         // 该行宽度 px = sum(glyphs[i].advancePx)
 *     height,        // lineHeightPx
 *     baselineY,     // 相对文本块顶部的基线 y = lineTop + (lineHeightPx - (ascentPx + descentPx))/2 + ascentPx
 *     x,             // 该行对齐偏移
 *     y,             // lineTop（相对文本块顶部）
 *     lineIndex,
 *     glyphs: [{ codePoint, char, advancePx, x, lineIndex }], // char === String.fromCodePoint(codePoint)
 *   }],
 *   rect: { width, height },
 *   glyphCount,
 * }
 *
 * 坐标、步进与空白约定：
 * - 每个可见字形（含行内空格 / pre 制表符）的步进 advancePx = advance + kern(prev, cur) + letterSpacing，
 *   首字 kern 为 0，与仓内 L1 advance-cache（step + letterSpacing 统一叠加）约定一致。
 * - 行内 glyph.x 从该行对齐偏移 xOffset 起按 advancePx 累加，因此 glyph.x 已是文本块内相对 x（可直接加 originX 绘制），
 *   且满足 x[i+1] = x[i] + advancePx[i]、line.width = sum(glyphs.advancePx)。
 * - whiteSpace 取值支持 StyleRecord 的 WHITE_SPACE 枚举（0..4）与字符串：
 *     normal / nowrap 折叠空白序列（tab 折叠为空格）；pre / pre-wrap 原样保留空格与制表符（char '\t'、codePoint 9）；
 *     pre-line 保留硬换行、折叠空格，并仍按 maxWidth 软折行。
 * - 每个硬换行都会结束一行并开启下一行（pre / pre-wrap / pre-line 下 "\n" 产生 1 个空行 + 1 个尾空行 = 2 行，
 *   "a\n\n" 产生 3 行，" \n " 类仅含可折叠空格的行按 CSS 行尾裁剪但行数不变）。
 * - 软折行遵循 CSS 贪心 + 行首/行尾禁则：被裁掉的只有行尾可折叠空格（normal / pre-line / nowrap）；
 *   被拉回上一行的行首禁则标点会同步并入上一行的输出区间 [start, chosenEnd)，绝不跳过任何非空格字符。
 * - textAlign center/right 默认相对文本块内容宽（rect.width = max(line.width)）对齐；
 *   若显式传入 options.width（固定容器宽）则相对 options.width 对齐且 rect.width = options.width。
 * - lineHeightPx 严格按像素解释（不会把 (0,4) 的小数当倍数）；无单位倍数只作用于 options.lineHeight。
 */

import { WHITE_SPACE, TEXT_ALIGN, TEXT_TRANSFORM } from '../air-contracts/style-contract.mjs';

export const LINE_BREAK_PROHIBIT_START = '，。、；：！？）】』」》’”…％,.;:!?)]}%';
export const LINE_BREAK_PROHIBIT_END = '（【「『《‘“([{<';

export function isCjkCodePoint(cp) {
  return (cp >= 0x2e80 && cp <= 0x2fdf)
    || (cp >= 0x3000 && cp <= 0x303e)
    || (cp >= 0x3040 && cp <= 0x30ff)
    || (cp >= 0x3100 && cp <= 0x312f)
    || (cp >= 0x31c0 && cp <= 0x31ef)
    || (cp >= 0x3400 && cp <= 0x4dbf)
    || (cp >= 0x4e00 && cp <= 0x9fff)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0x20000 && cp <= 0x2fa1f);
}

const PROHIBIT_START_SET = new Set(Array.from(LINE_BREAK_PROHIBIT_START).map((c) => c.codePointAt(0)));
const PROHIBIT_END_SET = new Set(Array.from(LINE_BREAK_PROHIBIT_END).map((c) => c.codePointAt(0)));

export function isProhibitLineStart(cp) {
  return PROHIBIT_START_SET.has(cp);
}

export function isProhibitLineEnd(cp) {
  return PROHIBIT_END_SET.has(cp);
}

function isCombiningOrJoiner(cp) {
  return (cp >= 0x0300 && cp <= 0x036f)
    || (cp >= 0x1ab0 && cp <= 0x1aff)
    || (cp >= 0x1dc0 && cp <= 0x1dff)
    || (cp >= 0x20d0 && cp <= 0x20ff)
    || (cp >= 0xfe00 && cp <= 0xfe0f)
    || (cp >= 0xfe20 && cp <= 0xfe2f)
    || (cp >= 0xe0100 && cp <= 0xe01ef)
    || cp === 0x200d
    || cp === 0x200c
    || cp === 0x00a0;
}

function isHardBreak(cp) {
  return cp === 0x0a || cp === 0x0d || cp === 0x2028 || cp === 0x2029;
}

// 键名必须与 air-contracts/style-contract.mjs 的 WHITE_SPACE 枚举键一一对应（PRE_WRAP / PRE_LINE 含下划线），
// 否则数值枚举 3 / 4 映射不到名字而静默回退成 normal。
const WHITE_SPACE_NAMES = {
  NORMAL: 'normal',
  NOWRAP: 'nowrap',
  PRE: 'pre',
  PRE_WRAP: 'pre-wrap',
  PRE_LINE: 'pre-line',
};

const TEXT_ALIGN_NAMES = {
  LEFT: 'left',
  CENTER: 'center',
  RIGHT: 'right',
  JUSTIFY: 'justify',
  START: 'left',
  END: 'right',
};

const TEXT_TRANSFORM_NAMES = {
  NONE: 'none',
  UPPERCASE: 'uppercase',
  LOWERCASE: 'lowercase',
  CAPITALIZE: 'capitalize',
};

function normalizeEnum(value, enumObj, namesMap, fallback) {
  if (typeof value === 'number' && Number.isInteger(value)) {
    for (const [k, v] of Object.entries(enumObj)) {
      if (v === value) return namesMap[k] || fallback;
    }
  }
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === 'pre-wrap' || s === 'prewrap' || s === 'pre_wrap') return 'pre-wrap';
    if (s === 'pre-line' || s === 'preline' || s === 'pre_line') return 'pre-line';
    for (const [k, v] of Object.entries(namesMap)) {
      const keyName = k.toLowerCase().replace(/_/g, '-');
      if (keyName === s || v.toLowerCase() === s) return v;
    }
  }
  return fallback;
}

function parsePxNumber(value, fontSizePx, fallback, allowMultiplier = false, allowNegative = false) {
  const ok = (n) => Number.isFinite(n) && (allowNegative || n >= 0);
  if (value === undefined || value === null || value === '' || value === 'normal') return fallback;
  if (typeof value === 'number') {
    if (!ok(value)) return fallback;
    if (allowMultiplier && value > 0 && value < 4) return value * fontSizePx;
    return value;
  }
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (!s || s === 'normal') return fallback;
    if (s.endsWith('px')) {
      const n = Number.parseFloat(s.slice(0, -2));
      return ok(n) ? n : fallback;
    }
    if (s.endsWith('em')) {
      const n = Number.parseFloat(s.slice(0, -2));
      return ok(n) ? n * fontSizePx : fallback;
    }
    if (s.endsWith('%')) {
      const n = Number.parseFloat(s.slice(0, -1));
      return ok(n) ? (n / 100) * fontSizePx : fallback;
    }
    const n = Number(s);
    if (ok(n)) {
      if (allowMultiplier && n > 0 && n < 4) return n * fontSizePx;
      return n;
    }
  }
  return fallback;
}

export function applyTextTransform(text, textTransform) {
  const mode = normalizeEnum(textTransform, TEXT_TRANSFORM, TEXT_TRANSFORM_NAMES, 'none');
  if (mode === 'uppercase') return text.toUpperCase();
  if (mode === 'lowercase') return text.toLowerCase();
  if (mode === 'capitalize') {
    let out = '';
    let atWordStart = true;
    for (const ch of text) {
      const isLetter = ch.toUpperCase() !== ch.toLowerCase();
      const isDigit = ch >= '0' && ch <= '9';
      if (atWordStart && isLetter) {
        out += ch.toUpperCase();
        atWordStart = false;
      } else {
        out += ch;
      }
      if (!isLetter && !isDigit) atWordStart = true;
    }
    return out;
  }
  return text;
}

function normalizeWhiteSpaceText(rawText, mode) {
  const unified = (rawText == null ? '' : String(rawText)).replace(/\r\n?/g, '\n');
  if (mode === 'pre' || mode === 'pre-wrap') return unified;
  if (mode === 'pre-line') {
    return unified
      .split('\n')
      .map((line) => line.replace(/[ \t\f\v]+/g, ' '))
      .join('\n');
  }
  return unified.replace(/[\t\n\f\r ]+/g, ' ');
}

/**
 * 把规范化后的文本切成排版 item：
 * - hard-break：硬换行（\n \r \u2028 \u2029），不占字形；
 * - space：可折叠空白字符（normal/nowrap/pre-line 下只有空格；pre/pre-wrap 下保留空格，制表符按字符原样保留）；
 * - char：普通字符（pre/pre-wrap 下制表符也是 char，char '\t'、codePoint 9）。
 * 所有非 hard-break item 的步进统一为 baseAdvance + kern + letterSpacing（含空格 / 制表符）。
 */
function buildItems(normalizedText, reader, letterSpacing, kerning, preserveSpaces) {
  const items = [];
  const str = normalizedText;
  for (let i = 0; i < str.length;) {
    const codeUnit = str.charCodeAt(i);
    const cp = codeUnit >= 0xd800 && codeUnit <= 0xdbff ? str.codePointAt(i) : codeUnit;
    const chLen = cp > 0xffff ? 2 : 1;
    const ch = str.slice(i, i + chLen);
    i += chLen;
    if (isHardBreak(cp)) {
      items.push({ kind: 'hard-break', cp, char: ch, baseAdvance: 0, kern: 0, advancePx: 0 });
    } else if (cp === 0x20) {
      const baseAdvance = reader.getAdvance(0x20);
      items.push({ kind: 'space', cp: 0x20, char: ' ', baseAdvance, kern: 0, advancePx: baseAdvance + letterSpacing });
    } else if (cp === 0x09 && !preserveSpaces) {
      // 非 pre / pre-wrap 时 tab 已在 normalizeWhiteSpaceText 折叠为空格；此分支仅作防御
      const baseAdvance = reader.getAdvance(0x20);
      items.push({ kind: 'space', cp: 0x20, char: ' ', baseAdvance, kern: 0, advancePx: baseAdvance + letterSpacing });
    } else {
      const baseAdvance = reader.getAdvance(cp);
      items.push({ kind: 'char', cp, char: ch, baseAdvance, kern: 0, advancePx: baseAdvance + letterSpacing });
    }
  }
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    if (it.kind === 'hard-break') continue;
    if (kerning && i > 0 && items[i - 1].kind !== 'hard-break') {
      const k = Number(reader.getKern(items[i - 1].cp, it.cp));
      it.kern = Number.isFinite(k) ? k : 0;
    }
    it.advancePx = it.baseAdvance + it.kern + letterSpacing;
  }
  return items;
}

function isEmojiCodePoint(cp) {
  return (cp >= 0x1f000 && cp <= 0x1faff)
    || (cp >= 0x2600 && cp <= 0x27bf)
    || (cp >= 0x2300 && cp <= 0x23ff);
}

function canBreakAtBoundary(items, i, preserveSpaces) {
  const left = items[i];
  const right = items[i + 1];
  if (!left || left.kind === 'hard-break') return false;
  if (!right || right.kind === 'hard-break') return false;
  // 空格与制表符同属可断点（pre/pre-wrap 下制表符是 kind 'char' 但语义同空白）
  if (left.kind === 'space' || left.cp === 0x09) {
    if (!preserveSpaces) return true; // 空格后允许断行（含折行时裁掉空格）
    return !isProhibitLineStart(right.cp);
  }
  if (right.kind === 'space' || right.cp === 0x09) return false; // 空格前的断点不单独需要（空格后断等价且能含空格宽）
  if (isProhibitLineStart(right.cp)) return false; // 行首禁则：禁则标点不能成为下一行首字符
  if (isProhibitLineEnd(left.cp)) return false; // 行尾禁则：开括号等不能留在上一行末尾
  if (isCombiningOrJoiner(right.cp)) return false; // 组合记号/变体选择符/ZWJ 不与其基字分离
  if (left.cp === 0x200d) return false;
  if (isCjkCodePoint(left.cp) || isCjkCodePoint(right.cp)) return true;
  if (isEmojiCodePoint(left.cp) || isEmojiCodePoint(right.cp)) return true;
  return false;
}

function makeMetricReader(metricsProvider, fontSpec) {
  if (!metricsProvider || typeof metricsProvider.getAdvance !== 'function') {
    throw new TypeError('layoutText requires metricsProvider.getAdvance(face, codePoint)');
  }
  if (typeof metricsProvider.getMetrics !== 'function') {
    throw new TypeError('layoutText requires metricsProvider.getMetrics(face)');
  }

  const family = fontSpec.family !== undefined ? fontSpec.family : fontSpec.fontFamily;
  const face = {
    family,
    fontFamily: family,
    sizePx: fontSpec.sizePx,
    fontSizePx: fontSpec.sizePx,
    fontSize: fontSpec.sizePx,
    weight: fontSpec.weight !== undefined ? fontSpec.weight : 400,
    style: fontSpec.style || 'normal',
  };

  // 根据 getAdvance.length 探测参数签名：标准契约 (face, codePoint) length>=2；简化假 provider (cp) length===1
  const advanceTakesFace = metricsProvider.getAdvance.length >= 2;
  const getAdvance = (cp) => {
    const raw = advanceTakesFace
      ? metricsProvider.getAdvance(face, cp)
      : metricsProvider.getAdvance(cp);
    const v = raw && typeof raw === 'object' && raw.advance !== undefined ? raw.advance : raw;
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };

  let kernFn = null;
  if (typeof metricsProvider.getKern === 'function') {
    const takesFace = metricsProvider.getKern.length >= 3;
    kernFn = (a, b) => {
      const raw = takesFace ? metricsProvider.getKern(face, a, b) : metricsProvider.getKern(a, b);
      const n = Number(raw);
      return Number.isFinite(n) ? n : 0;
    };
  } else if (typeof metricsProvider.kern === 'function') {
    kernFn = (a, b) => Number(metricsProvider.kern(a, b)) || 0;
  }

  const rawMetrics = metricsProvider.getMetrics(face);
  const metrics = rawMetrics && typeof rawMetrics === 'object' ? rawMetrics : {};
  const rawAsc = metrics.ascent !== undefined ? metrics.ascent
    : (metrics.ascentPx !== undefined ? metrics.ascentPx : (metrics.ascenderPx !== undefined ? metrics.ascenderPx : metrics.strutAscent));
  const rawDesc = metrics.descent !== undefined ? metrics.descent
    : (metrics.descentPx !== undefined ? metrics.descentPx : metrics.descenderPx);

  const fontSizePx = fontSpec.sizePx;
  // 若 provider 返回的是未缩放的字体单位（带 unitsPerEm 且数值明显超出 px 范围），按比例换算到 px
  const upem = Number(metrics.unitsPerEm);
  const rawMetricsSize = metrics.sizePx !== undefined ? Number(metrics.sizePx) : (metrics.fontSizePx !== undefined ? Number(metrics.fontSizePx) : NaN);
  const looksLikeFontUnits = Number.isFinite(upem) && upem > 0
    && metrics.ascentPx === undefined && metrics.ascenderPx === undefined
    && Number.isFinite(Number(rawAsc)) && Math.abs(Number(rawAsc)) > fontSizePx * 2.5;
  const unitScale = looksLikeFontUnits ? (Number.isFinite(rawMetricsSize) && rawMetricsSize > 0 ? rawMetricsSize : fontSizePx) / upem : 1;

  const ascentPx = Number.isFinite(Number(rawAsc)) ? Math.abs(Number(rawAsc)) * unitScale : fontSizePx * 0.8;
  let descentPx = (Number.isFinite(Number(rawDesc)) ? Number(rawDesc) : fontSizePx * 0.2) * unitScale;
  if (descentPx < 0) descentPx = -descentPx; // 支持 provider 返回正的幅值或 hhea 负 descender

  const rawLineGap = metrics.lineGap !== undefined ? Number(metrics.lineGap) : (metrics.lineGapPx !== undefined ? Number(metrics.lineGapPx) : 0);
  const lineGapPx = Number.isFinite(rawLineGap) ? rawLineGap : 0;
  const lhCandidate = metrics.lineHeightPx !== undefined ? Number(metrics.lineHeightPx)
    : (metrics.normalLineHeight !== undefined ? Number(metrics.normalLineHeight)
      : (metrics.lineHeight !== undefined && typeof metrics.lineHeight === 'number' ? Number(metrics.lineHeight) : NaN));
  const naturalLineHeightPx = Number.isFinite(lhCandidate) && lhCandidate > 0
    ? lhCandidate
    : (ascentPx + descentPx + (lineGapPx > 0 ? lineGapPx : 0));

  return {
    face,
    getAdvance,
    getKern: kernFn || (() => 0),
    ascentPx,
    descentPx,
    lineGapPx,
    naturalLineHeightPx,
  };
}

export function layoutText(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawInputText = opts.text == null ? '' : String(opts.text);
  const font = opts.font && typeof opts.font === 'object' ? opts.font : {};
  const fontSizePx = parsePxNumber(font.sizePx !== undefined ? font.sizePx : font.fontSize, 16, 16, false);
  const letterSpacing = parsePxNumber(opts.letterSpacing, fontSizePx, 0, false, true);
  const whiteSpace = normalizeEnum(opts.whiteSpace, WHITE_SPACE, WHITE_SPACE_NAMES, 'normal');
  const textAlign = normalizeEnum(opts.textAlign, TEXT_ALIGN, TEXT_ALIGN_NAMES, 'left');
  const textTransform = normalizeEnum(opts.textTransform, TEXT_TRANSFORM, TEXT_TRANSFORM_NAMES, 'none');
  const includeKerning = opts.includeKerning !== false && opts.kerning !== false;

  const reader = makeMetricReader(opts.metricsProvider, { ...font, sizePx: fontSizePx });
  const ascentPx = reader.ascentPx;
  const descentPx = reader.descentPx;
  // lineHeightPx 严格按像素（不把 (0,4) 小数当倍数）；无单位倍数只用于 opts.lineHeight。
  const lineHeightPx = opts.lineHeightPx !== undefined
    ? parsePxNumber(opts.lineHeightPx, fontSizePx, reader.naturalLineHeightPx, false)
    : (opts.lineHeight !== undefined
      ? parsePxNumber(opts.lineHeight, fontSizePx, reader.naturalLineHeightPx, true)
      : reader.naturalLineHeightPx);

  const visualFullText = applyTextTransform(rawInputText, textTransform);
  const normalized = normalizeWhiteSpaceText(visualFullText, whiteSpace);

  let maxWidth = Infinity;
  if (opts.maxWidth !== undefined && opts.maxWidth !== null && opts.maxWidth !== Infinity) {
    const mw = parsePxNumber(opts.maxWidth, fontSizePx, Infinity, false);
    if (Number.isFinite(mw) && mw >= 0) maxWidth = mw;
  }

  // CSS white-space: normal / pre-wrap / pre-line 允许软换行；nowrap / pre 只允许 hard break
  const canWrap = whiteSpace !== 'nowrap' && whiteSpace !== 'pre';
  const preserveSpaces = whiteSpace === 'pre' || whiteSpace === 'pre-wrap';
  const trimEdgeSpaces = !preserveSpaces;
  const wrapLimit = canWrap ? maxWidth : Infinity;
  const items = buildItems(normalized, reader, letterSpacing, includeKerning, preserveSpaces);
  const n = items.length;

  const lineStartPos = (start) => {
    let s = start;
    if (trimEdgeSpaces) {
      while (s < n && items[s].kind === 'space') s += 1;
    }
    return s;
  };

  const lineEndInfo = (start, rawEnd, isHard) => {
    let end = isHard ? rawEnd - 1 : rawEnd;
    if (trimEdgeSpaces) {
      while (end > start && items[end - 1].kind === 'space') end -= 1;
    }
    return end;
  };

  // 行内从 start 起逐 item 累加（首字 kern 为 0，不含跨行 kern）；空格 / 制表符同样叠加 letterSpacing。
  // prefixWidth[k] = items[start..k) 的行内宽度和，累加顺序与逐 item 求和一致（浮点结果逐位相同），
  // 让断行扫描里每个候选断点 O(1) 取宽度。
  const prefixWidth = new Float64Array(n + 1);
  let allStepsNonNegative = true;
  for (let i = 0; i < n; i += 1) {
    const it = items[i];
    if (it.kind === 'hard-break') continue;
    if (it.baseAdvance + letterSpacing < 0 || it.baseAdvance + it.kern + letterSpacing < 0) {
      allStepsNonNegative = false;
      break;
    }
  }

  const rawLines = [];
  const emptyLine = () => ({ text: '', width: 0, glyphs: [] });

  if (n === 0) {
    rawLines.push(emptyLine());
  } else {
    let pos = 0;
    let needTrailingLine = false;
    let guard = 0;
    while (pos < n && guard <= n + 2) {
      guard += 1;
      needTrailingLine = false;
      const start = lineStartPos(pos);
      if (start >= n) {
        // 剩余 item 全是被裁掉的可折叠空格：若它们紧跟在已消费的 hard-break 之后，这一行是空行（仍占一行高度）。
        if (pos > 0 && items[pos - 1].kind === 'hard-break') needTrailingLine = true;
        break;
      }

      if (items[start].kind === 'hard-break') {
        rawLines.push(emptyLine());
        pos = start + 1;
        needTrailingLine = true;
        continue;
      }

      if (!canWrap || wrapLimit === Infinity) {
        let end = start;
        while (end < n && items[end].kind !== 'hard-break') end += 1;
        const hard = end < n && items[end].kind === 'hard-break';
        const contentEnd = lineEndInfo(start, hard ? end + 1 : end, hard);
        rawLines.push(buildRawLine(items, start, contentEnd, letterSpacing));
        pos = hard ? end + 1 : n;
        needTrailingLine = hard;
        continue;
      }

      // 贪心 CSS 断行：找最后一个满足宽度的断行机会；若连第一个断行机会都超宽，则走到第一个机会再断
      // （单词/词组整体溢出而不乱切拉丁词）；若连第一个机会也切不开（纯长单词）则整段一行。
      // 遇到硬换行时只有整段都放得下才直接收为一行；放不下就保留 chosenEnd = -1，交给下面的软折行路径。
      let chosenEnd = -1; // exclusive item index（不含 hard-break）
      let nextPos = -1;
      let bestOpportunity = -1;
      let firstOpportunity = -1;
      prefixWidth[start] = 0;
      for (let i = start; i < n; i += 1) {
        if (items[i].kind === 'hard-break') {
          const contentEnd = lineEndInfo(start, i + 1, true);
          if (prefixWidth[contentEnd] <= wrapLimit + 1e-6) {
            chosenEnd = contentEnd;
            nextPos = i + 1;
          }
          break;
        }
        prefixWidth[i + 1] = prefixWidth[i] + items[i].baseAdvance + (i > start ? items[i].kern : 0) + letterSpacing;
        const isLastItem = i === n - 1;
        if (!isLastItem && !canBreakAtBoundary(items, i, preserveSpaces)) continue;
        const rawEnd = isLastItem ? n : i + 1;
        const contentEnd = lineEndInfo(start, rawEnd, false);
        const w = prefixWidth[contentEnd];
        if (firstOpportunity < 0 && contentEnd > start) firstOpportunity = contentEnd;
        if (w <= wrapLimit + 1e-6) {
          bestOpportunity = contentEnd;
        } else if (allStepsNonNegative && bestOpportunity > start) {
          // 步进全部非负时 contentEnd 单调不减、前缀宽度只会更大，后面的候选不可能再放下，提前结束扫描
          break;
        }
        if (isLastItem) break;
      }

      if (chosenEnd < 0) {
        let target = -1;
        if (bestOpportunity > start) target = bestOpportunity;
        else if (firstOpportunity > start) target = firstOpportunity;

        if (target > start) {
          chosenEnd = target;
          nextPos = target;
          if (trimEdgeSpaces) {
            // 行尾可折叠空格被裁掉、不进入下一行（只有空格会被跳过，绝不影响非空格字符）。
            // 行首禁则：若跳过空格后遇到禁则标点，把它们拉回本行并把 chosenEnd 推进到已并入的末尾；
            // 若标点之后又隔着可折叠空格还有禁则标点（如 "世 ！ )"），同样继续拉回，避免裁剪空格后下一行以禁则开头。
            // nextPos 始终只前进到 chosenEnd（跳过空格 + 已并入本行的标点），绝不跳过未输出字符。
            for (;;) {
              while (nextPos < n && items[nextPos].kind === 'space') nextPos += 1;
              if (nextPos < n && items[nextPos].kind !== 'hard-break' && isProhibitLineStart(items[nextPos].cp)) {
                nextPos += 1;
                chosenEnd = nextPos;
                continue;
              }
              break;
            }
            // 拉回后 nextPos 可能停在本段末尾的硬换行上（中间隔着被裁掉的可折叠空格）：
            // 直接消费这个硬换行让本行在此结束，避免下一轮把同一个硬换行再当成新行起点生成幻影空行。
            if (nextPos < n && items[nextPos].kind === 'hard-break') nextPos += 1;
          }
        } else {
          let end = start;
          while (end < n && items[end].kind !== 'hard-break') end += 1;
          const hard = end < n && items[end].kind === 'hard-break';
          chosenEnd = lineEndInfo(start, hard ? end + 1 : end, hard);
          nextPos = hard ? end + 1 : n;
        }
      }

      if (nextPos <= pos) nextPos = pos + 1;
      rawLines.push(buildRawLine(items, start, chosenEnd, letterSpacing));
      needTrailingLine = nextPos > 0 && nextPos <= n && items[nextPos - 1] && items[nextPos - 1].kind === 'hard-break';
      pos = nextPos;
    }
    if (needTrailingLine) rawLines.push(emptyLine());
  }

  if (rawLines.length === 0) rawLines.push(emptyLine());

  const contentWidth = rawLines.reduce((m, l) => Math.max(m, l.width), 0);
  const fixedWidth = opts.width !== undefined && opts.width !== null
    ? parsePxNumber(opts.width, fontSizePx, NaN, false)
    : NaN;
  // 对齐盒宽度：优先 options.width，否则有限 maxWidth（CSS 容器宽度约束），否则内容最大行宽。
  const alignWidth = Number.isFinite(fixedWidth) && fixedWidth >= 0
    ? fixedWidth
    : (maxWidth !== Infinity ? maxWidth : contentWidth);
  const rectWidth = textAlign === 'center' || textAlign === 'right'
    ? Math.max(contentWidth, alignWidth)
    : (Number.isFinite(fixedWidth) && fixedWidth >= 0 ? Math.max(contentWidth, fixedWidth) : contentWidth);

  const lines = rawLines.map((rl, lineIndex) => {
    const lineTop = lineIndex * lineHeightPx;
    const baselineY = lineTop + (lineHeightPx - (ascentPx + descentPx)) / 2 + ascentPx;
    let xOffset = 0;
    if (textAlign === 'center') xOffset = (alignWidth - rl.width) / 2;
    else if (textAlign === 'right') xOffset = alignWidth - rl.width;

    const glyphs = rl.glyphs.map((g) => ({
      codePoint: g.codePoint,
      char: g.char,
      advancePx: g.advancePx,
      x: xOffset + g.relX,
      lineIndex,
    }));

    return {
      text: rl.text,
      visualText: rl.text,
      width: rl.width,
      height: lineHeightPx,
      baselineY,
      x: xOffset,
      y: lineTop,
      lineTop,
      lineIndex,
      glyphs,
    };
  });

  let glyphCount = 0;
  for (const l of lines) glyphCount += l.glyphs.length;

  const rectHeight = lines.length * lineHeightPx;
  return {
    text: rawInputText,
    originalText: rawInputText,
    visualText: visualFullText,
    lines,
    rect: { width: rectWidth, height: rectHeight },
    width: rectWidth,
    height: rectHeight,
    lineHeightPx,
    ascentPx,
    descentPx,
    glyphCount,
    whiteSpace,
    textAlign,
    textTransform,
  };
}

function buildRawLine(items, start, contentEnd, letterSpacing) {
  let pen = 0;
  let textOut = '';
  const glyphs = [];
  for (let i = start; i < contentEnd; i += 1) {
    const it = items[i];
    if (it.kind === 'hard-break') break;
    const kern = i > start ? it.kern : 0;
    const advancePx = it.baseAdvance + kern + letterSpacing;
    glyphs.push({
      codePoint: it.cp,
      char: it.char,
      advancePx,
      relX: pen,
    });
    textOut += it.char;
    pen += advancePx;
  }
  return { text: textOut, width: pen, glyphs };
}

export default layoutText;
