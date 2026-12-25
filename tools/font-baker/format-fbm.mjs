import { asUint8Array, ByteReader, ByteWriter, decodeUtf8, encodeUtf8 } from '../../src/ir/bytes.mjs';
import {
  FontGenerationController,
  computeReferenceProbesHash,
  normalizeReferenceProbes,
} from '../../src/text-l1/font-generation.mjs';
import { createAdvanceCache } from '../../src/text-l1/advance-cache.mjs';
import { computeFontMetricsId, computeFontMetricsKey, normalizeFamilyList } from '../../src/lk2/style-font-id.mjs';

export const FBM_MAGIC = 'FBM1';
export const FBM_VERSION = 1;
export const FBM_HEADER_BYTES = 72;
export const FBM_DIRECTORY_ENTRY_BYTES = 12;

export const FBM_SECTION = Object.freeze({
  META: 1,
  PROBES: 2,
  ADV_RUNS: 3,
  KERN_PAIRS: 4,
});

export const FBM_FLAG_KERN_Q16 = 1 << 0;
export const FBM_FLAG_UNITS_PER_EM_KNOWN = 1 << 1;
const FBM_KNOWN_FLAGS = FBM_FLAG_KERN_Q16 | FBM_FLAG_UNITS_PER_EM_KNOWN;

export const FBM_KERN_QUANT_SCALE = 256;
export const FBM_KERN_Q16_MAX_ABS_PX = 32767 / FBM_KERN_QUANT_SCALE;

export const FBM_MEASURE_RULE_GLYPH0_PLUS_KERN = 'glyph0+kern-v1';

const MAX_CODE_POINT = 0x10ffff;
const MAX_SECTION_COUNT = 16;
const MAX_METADATA_JSON_BYTES = 4 * 1024 * 1024;
const META_STRING_MAX_BYTES = 1024 * 1024;
const PROBE_STRING_MAX_BYTES = 64 * 1024;

/**
 * FBM1 离线字体度量二进制格式（version = 1，全小端，所有区段起始偏移 4 字节对齐）：
 *
 * 固定头（72 字节）：
 *   off  size  type    field
 *     0     4  char[4] magic = "FBM1"
 *     4     2  u16     version = 1
 *     6     2  u16     flags（bit0=KERN_Q16 量化字距修正；bit1=unitsPerEm 已知；其余位必须为 0）
 *     8     4  u32     headerByteLength（恒为 72）
 *    12     4  u32     totalByteLength（必须等于输入字节长度且为 4 的倍数，拒绝截断与尾随垃圾）
 *    16     4  u32     sectionCount（v1 必须为 4：META=1、PROBES=2、ADV_RUNS=3、KERN_PAIRS=4 各恰好一次）
 *    20     4  u32     fontKeyId = computeFontMetricsId(style)（L2FS1 canonical key 的 FNV-1a32）
 *    24     4  u32     fontProfileHashH1（computeReferenceProbesHash(referenceProbes).h1）
 *    28     4  u32     fontProfileHashH2（computeReferenceProbesHash(referenceProbes).h2）
 *    32     4  u32     metricsRev 初始值
 *    36     4  f32     fontSizePx（CSS 字号 px）
 *    40     4  u32     unitsPerEm（canvas 无法读取系统字体 sfnt head 表时记 0 且 flag bit1=0，绝不伪造）
 *    44     4  u32     advanceCount（RLE 展开后的 codePoint 总数，<= 0x110000）
 *    48     4  u32     advanceRunCount（连续同值 advance 区间条数）
 *    52     4  u32     kernCount（kern 表条数）
 *    56     4  u32     referenceProbeCount（参考指纹探针条数）
 *    60     4  u32     payloadChecksum（FNV-1a32，范围 [headerByteLength, totalByteLength)，覆盖目录与全部区段及填充）
 *    64     4  u32     directoryByteOffset（恒为 72）
 *    68     4  u32     reserved = 0
 *
 * 区段目录：从 directoryByteOffset 起，sectionCount 个 12 字节项 `(kind:u32, byteOffset:u32, byteLength:u32)`。
 * 所有区段 byteOffset % 4 === 0，互不重叠且位于 [align4(目录末尾), totalByteLength) 内；区间之间 1–3 字节填充必须为 0。
 *
 * META 区段（kind=1）：先写 11 个 `utf8`（`varint 字节长 + UTF-8 字节`，与 src/ir/bytes.mjs 一致）：
 *   fontFamily, fontString, fontKey, letterSpacingCss, fontKerning, fontVariantNumeric,
 *   fontFeatureSettings, fontWeight, fontStyle, environmentTag, measureRule
 * 随后线序为：`epoch:u32, revision:u32` → `metadataByteLength:u32` + `metadataByteLength` 字节 UTF-8 JSON（metadata，默认 `{}`）
 * → 9 个 `f32le` 字体度量（fontMetrics，依次）：
 *   ascent, descent, strutAscent, normalLineHeight, lineAscent, lineBoxHeight, xHeight, chWidth, spaceWidth。
 * 读完必须恰好耗尽区段（remaining() === 0）。
 *
 * PROBES 区段（kind=2）：`referenceProbeCount` 条 `(utf8 probeString, f32 advance)`。
 * advance 在编码前经 Math.fround 量化为 f32，因此 computeFontProfileHash(decoded.referenceProbes) 与原值恒等；
 * 解码强校验 header 的 h1/h2 与按 referenceProbes 重算的哈希一致。
 *
 * ADV_RUNS 区段（kind=3）：`advanceRunCount` 条定长 12 字节记录：
 *   `(startCp:u32, endCp:u32, advance:f32)`（闭区间 [startCp, endCp]）。
 * 区间按 startCp 严格递增、互不重叠、不相邻同值（相邻且 advance 相同的区间在编码时已合并），advance 有限且 -0 归一为 +0。
 * 每个区间内的每个 codePoint 共享同一 f32 advance；存储相对 `letterSpacing='0px'` 的孤立单字宽（基础 advance0）。
 *
 * KERN_PAIRS 区段（kind=4）：
 *   - 默认 f32 模式（flag bit0=0）：`kernCount` 条 12 字节记录 `(leftCp:u32, rightCp:u32, adjust:f32)`，
 *     adjust = measureText(left+right).width - advance0(left) - advance0(right)（对应 AdvanceCache 的 kern 修正量），
 *     f32 存储对 Canvas 双精度宽度的量化误差 <= 2^-23 相对精度（典型 < 2e-6 px），往返后值与 Math.fround(输入) 严格相等。
 *   - 可选 i16 量化模式（options.quantizeKern=true，flag bit0=1）：`kernCount` 条 8 字节记录
 *     `(leftCp:u16, rightCp:u16, adjustQ:i16, reserved:u16=0)`，adjust = adjustQ / 256 px（1/256 px 步长），
 *     最大舍入误差为 1/512 px ≈ 0.001953125 px（远小于 0.5px 门），仅支持 BMP 内 codePoint（<=0xFFFF）且 |adjust| <= 127.99609375。
 *   两种模式下 (leftCp, rightCp) 均按字典序严格递增且不重复；未列出的字对 kern 语义为 0，
 *   adjust === 0 的条目为非规范形，编码与解码均拒绝（量化后舍入为 0 同理）。
 *
 * 精度与 letterSpacing 口径：
 *   advance0 与 kern 均在 `letterSpacing='0px'` 下测量（Chrome canvas 对每个字形后附加 letterSpacing），
 *   运行时总步进公式与 pen-run.mjs / AdvanceCache.fillAdvances 一致：
 *     step_i = advance0(cp_i) + letterSpacingPx + (i > 0 ? kern(cp_{i-1}, cp_i) : 0)。
 *   因此 advance 与 kern 分离存储不会重复计入 letterSpacing，也不会因字距改变重烘整表。
 */

function fnv1a32(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function align4(n) {
  return (n + 3) & ~3;
}

function assertU32Int(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${label} must be a u32 integer, got ${value}`);
  }
  return value;
}

function assertCodePoint(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > MAX_CODE_POINT) {
    throw new RangeError(`${label} must be an integer code point in [0, ${MAX_CODE_POINT}], got ${value}`);
  }
  return value;
}

function finiteF32(value, label) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) throw new TypeError(`${label} must be a finite number, got ${value}`);
  const f = Math.fround(n);
  return f === 0 ? 0 : f;
}

function normalizeCssLengthPx(value, fallbackCss = '0px') {
  if (value == null) return { css: fallbackCss, px: fallbackCss === '0px' ? 0 : Number.parseFloat(fallbackCss) || 0 };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError(`CSS px value must be finite, got ${value}`);
    const f = Math.fround(value);
    const v = f === 0 ? 0 : f;
    return { css: `${v}px`, px: v };
  }
  const raw = String(value).trim();
  if (raw === '' || raw === 'normal') return { css: '0px', px: 0 };
  if (raw.endsWith('px')) {
    const n = Number(raw.slice(0, -2).trim());
    if (Number.isFinite(n)) {
      const f = Math.fround(n);
      const v = f === 0 ? 0 : f;
      return { css: `${v}px`, px: v };
    }
  }
  throw new RangeError(`only px CSS length or number is supported for baked metrics, got ${value}`);
}

const GENERIC_FAMILIES = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
  'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'math', 'emoji', 'fangsong',
]);

function formatFontString(style = {}, fontSizePx = 16) {
  if (typeof style.fontString === 'string' && style.fontString) return style.fontString;
  const familyRaw = style.fontFamily != null ? String(style.fontFamily) : 'sans-serif';
  const families = familyRaw.split(',').map((part) => part.trim()).filter(Boolean).map((token) => {
    const unquoted = token.replace(/^['"]|['"]$/g, '').trim();
    const lower = unquoted.toLowerCase();
    if (GENERIC_FAMILIES.has(lower)) return lower;
    if (/^-?[A-Za-z_][A-Za-z0-9_-]*$/.test(unquoted)) return unquoted;
    return `"${unquoted.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  });
  const familyCss = (families.length ? families : ['sans-serif']).join(', ');
  const weightRaw = style.fontWeight != null ? String(style.fontWeight).trim().toLowerCase() : '400';
  const weight = weightRaw === 'normal' || weightRaw === '' ? '400' : (weightRaw === 'bold' ? '700' : weightRaw);
  const styleRaw = style.fontStyle != null ? String(style.fontStyle).trim().toLowerCase() : 'normal';
  const stylePrefix = styleRaw === 'italic' ? 'italic ' : (styleRaw.startsWith('oblique') ? styleRaw + ' ' : (styleRaw !== 'normal' && styleRaw !== '' ? styleRaw + ' ' : ''));
  return `${stylePrefix}${weight} ${fontSizePx}px ${familyCss}`.replace(/(\d+(?:\.\d+)?)px/, (_m, num) => `${Number(num)}px`);
}

function normalizeReferenceProbesF32(input) {
  const probes = normalizeReferenceProbes(input || []);
  return probes.map((p) => {
    const probeString = String(p.probeString);
    if (probeString === '') throw new RangeError('reference probeString must be non-empty');
    const byteLen = encodeUtf8(probeString).byteLength;
    if (byteLen > PROBE_STRING_MAX_BYTES) {
      throw new RangeError(`reference probeString exceeds max UTF-8 byte length ${PROBE_STRING_MAX_BYTES} (got ${byteLen})`);
    }
    return {
      probeString,
      advance: finiteF32(p.advance, `referenceProbe(${probeString}) advance`),
    };
  });
}

function normalizeAdvanceRuns(data) {
  if (data.advanceRuns != null) {
    const byCp = new Map();
    const runs = Array.from(data.advanceRuns);
    for (let i = 0; i < runs.length; i += 1) {
      const item = runs[i];
      const startCp = Array.isArray(item) ? item[0] : (item.startCp !== undefined ? item.startCp : item.start);
      const endCp = Array.isArray(item) ? item[1] : (item.endCp !== undefined ? item.endCp : item.end);
      const adv = Array.isArray(item) ? item[2] : item.advance;
      assertCodePoint(startCp, `advanceRuns[${i}].startCp`);
      assertCodePoint(endCp, `advanceRuns[${i}].endCp`);
      if (endCp < startCp) throw new RangeError(`advanceRuns[${i}] has endCp < startCp`);
      if (endCp - startCp + 1 > MAX_CODE_POINT + 1) throw new RangeError('advance run too large');
      const value = finiteF32(adv, `advanceRuns[${i}].advance`);
      for (let cp = startCp; cp <= endCp; cp += 1) {
        if (byCp.has(cp)) throw new RangeError(`duplicate advance codePoint ${cp} in input`);
        byCp.set(cp, value);
      }
    }
    return runsFromMap(byCp);
  }

  const byCp = new Map();
  const pushPair = (cpRaw, advRaw, label) => {
    let cp = cpRaw;
    if (typeof cp === 'string' && !/^\d+$/.test(cp)) {
      if (Array.from(cp).length !== 1) throw new RangeError(`${label}: invalid code point string ${cp}`);
      cp = cp.codePointAt(0);
    } else if (typeof cp === 'string') {
      cp = Number(cp);
    }
    assertCodePoint(cp, `${label} codePoint`);
    if (byCp.has(cp)) throw new RangeError(`duplicate advance codePoint ${cp} in input`);
    byCp.set(cp, finiteF32(advRaw, `${label} advance`));
  };

  if (data.codePoints != null) {
    const cps = data.codePoints;
    const advs = data.advances;
    if (cps == null || typeof cps.length !== 'number' || !advs || typeof advs.length !== 'number' || cps.length !== advs.length) {
      throw new RangeError('codePoints and advances must be array-likes of equal length');
    }
    for (let i = 0; i < cps.length; i += 1) pushPair(cps[i], advs[i], `advances[${i}]`);
  } else if (data.advances instanceof Map || (data.advances != null && typeof data.advances !== 'string' && typeof data.advances[Symbol.iterator] === 'function')) {
    for (const entry of data.advances) {
      if (!Array.isArray(entry) || entry.length < 2) throw new RangeError('advances iterable must yield [codePoint, advance] pairs');
      pushPair(entry[0], entry[1], 'advances entry');
    }
  } else if (Array.isArray(data.advances)) {
    for (let i = 0; i < data.advances.length; i += 1) {
      const item = data.advances[i];
      if (Array.isArray(item)) pushPair(item[0], item[1], `advances[${i}]`);
      else if (item && typeof item === 'object') {
        pushPair(item.codePoint !== undefined ? item.codePoint : item.cp, item.advance !== undefined ? item.advance : item.width, `advances[${i}]`);
      } else {
        throw new RangeError(`advances[${i}] must be [codePoint, advance] or { codePoint, advance }`);
      }
    }
  } else if (data.advances != null && typeof data.advances === 'object') {
    for (const key of Object.keys(data.advances)) pushPair(key, data.advances[key], `advances[${key}]`);
  } else if (data.advances != null) {
    throw new TypeError('unsupported advances input type');
  }

  return runsFromMap(byCp);
}

function runsFromMap(byCp) {
  const cps = Array.from(byCp.keys()).sort((a, b) => a - b);
  const runs = [];
  for (let i = 0; i < cps.length; i += 1) {
    const cp = cps[i];
    const value = byCp.get(cp);
    const last = runs[runs.length - 1];
    if (last && last.endCp === cp - 1 && Object.is(last.advance, value)) {
      last.endCp = cp;
    } else {
      runs.push({ startCp: cp, endCp: cp, advance: value });
    }
  }
  return runs;
}

function normalizeKernPairs(data, quantizeKern) {
  const entries = new Map();
  const insert = (lRaw, rRaw, valRaw, label) => {
    const l = assertCodePoint(Number(lRaw), `${label} leftCp`);
    const r = assertCodePoint(Number(rRaw), `${label} rightCp`);
    let value = Number(valRaw);
    if (!Number.isFinite(value)) throw new TypeError(`${label} kern value must be finite, got ${valRaw}`);
    if (quantizeKern) {
      if (l > 0xffff || r > 0xffff) {
        throw new RangeError(`${label}: i16 quantized kern mode only supports BMP code points (<= 0xFFFF), got (${l}, ${r})`);
      }
      const q = Math.round(value * FBM_KERN_QUANT_SCALE);
      if (q < -32768 || q > 32767) {
        throw new RangeError(`${label}: kern value ${value} exceeds i16 quantized range [${-FBM_KERN_Q16_MAX_ABS_PX}, ${FBM_KERN_Q16_MAX_ABS_PX}]`);
      }
      value = q / FBM_KERN_QUANT_SCALE;
    } else {
      value = Math.fround(value);
    }
    if (value === 0) value = 0;
    if (value === 0) throw new RangeError(`${label}: zero kern adjust for (${l}, ${r}) must be omitted (unlisted pairs mean 0)`);
    const key = l * 0x110000 + r;
    if (entries.has(key)) throw new RangeError(`duplicate kern pair (${l}, ${r}) in input`);
    entries.set(key, value);
  };

  const source = data.kernPairs !== undefined && data.kernPairs !== null
    ? data.kernPairs
    : (data.kerningTable ?? data.kerning ?? data.kern ?? []);

  if (source instanceof Map) {
    for (const [k, v] of source) {
      if (v instanceof Map || (v != null && typeof v === 'object' && !ArrayBuffer.isView(v) && v.delta === undefined && v.advance === undefined && v.value === undefined && !Array.isArray(v))) {
        for (const [rk, rv] of v instanceof Map ? v.entries() : Object.entries(v)) insert(k, rk, rv, 'kern map');
      } else if (typeof k === 'number' && Number.isSafeInteger(k) && k >= 0x110000) {
        insert(Math.floor(k / 0x110000), k % 0x110000, v, 'kern pairKey map');
      } else if (Array.isArray(v) && v.length >= 2) {
        insert(v[0], v[1], v[2] !== undefined ? v[2] : 0, 'kern map pair');
      } else {
        throw new RangeError(`unsupported kerningTable Map key ${String(k)}`);
      }
    }
  } else if (source != null && typeof source !== 'string' && typeof source[Symbol.iterator] === 'function') {
    for (const item of source) {
      if (Array.isArray(item)) {
        if (item.length < 3) throw new RangeError('kernPairs tuples must be [leftCp, rightCp, adjust]');
        insert(item[0], item[1], item[2], 'kernPairs tuple');
      } else if (item && typeof item === 'object') {
        const adjust = item.adjust !== undefined ? item.adjust : (item.delta !== undefined ? item.delta : (item.value !== undefined ? item.value : item.kern));
        insert(item.leftCp !== undefined ? item.leftCp : item.left, item.rightCp !== undefined ? item.rightCp : item.right, adjust, 'kernPairs item');
      } else {
        throw new RangeError('unsupported kernPairs iterable item');
      }
    }
  } else if (source != null && typeof source === 'object') {
    if (source.keys && (source.values || source.deltas)) {
      const keys = source.keys;
      const values = source.values || source.deltas;
      for (let i = 0; i < keys.length; i += 1) {
        const k = Number(keys[i]);
        insert(Math.floor(k / 0x110000), k % 0x110000, values[i], `kern keys[${i}]`);
      }
    } else {
      for (const lk of Object.keys(source)) {
        const inner = source[lk];
        if (inner != null && typeof inner === 'object' && !ArrayBuffer.isView(inner)) {
          for (const rk of Object.keys(inner)) insert(lk, rk, inner[rk], `kern[${lk}][${rk}]`);
        }
      }
    }
  } else if (source != null) {
    throw new TypeError('unsupported kernPairs / kerningTable input type');
  }

  return Array.from(entries.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([key, value]) => [Math.floor(key / 0x110000), key % 0x110000, value]);
}

const FONT_METRIC_KEYS = [
  'ascent', 'descent', 'strutAscent', 'normalLineHeight', 'lineAscent', 'lineBoxHeight', 'xHeight', 'chWidth', 'spaceWidth',
];

function normalizeFontMetrics(input) {
  const source = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const key of FONT_METRIC_KEYS) out[key] = finiteF32(source[key] !== undefined ? source[key] : 0, `fontMetrics.${key}`);
  return out;
}

function normalizeStringField(value, label, fallback = '', maxBytes = META_STRING_MAX_BYTES) {
  const s = value == null ? fallback : String(value);
  const byteLen = encodeUtf8(s).byteLength;
  if (byteLen > maxBytes) throw new RangeError(`${label} exceeds max UTF-8 byte length ${maxBytes} (got ${byteLen})`);
  return s;
}

export function normalizeFontMetricsPackage(data, options = {}) {
  if (data == null || typeof data !== 'object') throw new TypeError('font metrics package data must be an object');
  const style = data.style && typeof data.style === 'object' ? data.style : {};

  const sizeInput = data.fontSizePx !== undefined ? data.fontSizePx : (style.fontSize !== undefined ? style.fontSize : 16);
  const sizePx = finiteF32(typeof sizeInput === 'string' ? Number(sizeInput.trim().replace(/px$/i, '')) : sizeInput, 'fontSizePx');
  if (sizePx <= 0) throw new RangeError(`fontSizePx must be positive, got ${sizePx}`);
  if (data.fontSizePx !== undefined && style.fontSize !== undefined) {
    const styleSize = finiteF32(
      typeof style.fontSize === 'string' ? Number(String(style.fontSize).trim().replace(/px$/i, '')) : style.fontSize,
      'style.fontSize',
    );
    if (!Object.is(sizePx, styleSize === 0 ? 0 : styleSize)) {
      throw new RangeError(`fontSizePx ${sizePx} conflicts with style.fontSize ${JSON.stringify(String(style.fontSize))} (${styleSize}px)`);
    }
  }

  const fontFamily = normalizeStringField(
    data.fontFamily !== undefined ? data.fontFamily : style.fontFamily,
    'fontFamily',
    'sans-serif',
  );

  const styleForKey = { ...style };
  if (styleForKey.fontFamily === undefined) styleForKey.fontFamily = fontFamily;
  if (styleForKey.fontSize === undefined) styleForKey.fontSize = `${sizePx}px`;
  if (styleForKey.fontWeight === undefined && data.fontWeight !== undefined) styleForKey.fontWeight = data.fontWeight;
  if (styleForKey.fontStyle === undefined && data.fontStyle !== undefined) styleForKey.fontStyle = data.fontStyle;
  if (styleForKey.fontKerning === undefined && data.fontKerning !== undefined) styleForKey.fontKerning = data.fontKerning;
  if (styleForKey.fontVariantNumeric === undefined && data.fontVariantNumeric !== undefined) styleForKey.fontVariantNumeric = data.fontVariantNumeric;
  if (styleForKey.fontFeatureSettings === undefined && data.fontFeatureSettings !== undefined) styleForKey.fontFeatureSettings = data.fontFeatureSettings;
  if (styleForKey.letterSpacing === undefined && data.letterSpacingCss !== undefined) styleForKey.letterSpacing = data.letterSpacingCss;
  if (styleForKey.wordSpacing === undefined) styleForKey.wordSpacing = '0px';
  if (styleForKey.textTransform === undefined) styleForKey.textTransform = 'none';
  if (styleForKey.direction === undefined) styleForKey.direction = 'ltr';

  const computedFontKey = computeFontMetricsKey(styleForKey);
  const computedFontKeyId = computeFontMetricsId(styleForKey);

  const fontKey = data.fontKey !== undefined ? String(data.fontKey) : computedFontKey;
  const fontKeyId = data.fontKeyId !== undefined ? assertU32Int(data.fontKeyId, 'fontKeyId') : computedFontKeyId;
  if (fontKeyId !== computedFontKeyId) {
    throw new RangeError(`fontKeyId ${fontKeyId} does not match computeFontMetricsId(style) ${computedFontKeyId}`);
  }
  if (fontKey !== computedFontKey) {
    throw new RangeError(`fontKey mismatch: got ${JSON.stringify(fontKey)}, computeFontMetricsKey(style) is ${JSON.stringify(computedFontKey)}`);
  }

  const fontString = normalizeStringField(
    data.fontString !== undefined ? data.fontString : formatFontString(styleForKey, sizePx),
    'fontString',
  );
  if (typeof data.fontString === 'string' && data.fontString === '') {
    throw new RangeError('fontString must be non-empty when provided');
  }

  const canonicalWeight = (value) => {
    const raw = String(value).trim().toLowerCase();
    if (raw === 'normal' || raw === '') return '400';
    if (raw === 'bold') return '700';
    return raw;
  };
  const assertAliasAgree = (topName, topValue, styleName, styleValue, canonicalize) => {
    if (topValue === undefined || styleValue === undefined) return;
    const topCmp = canonicalize ? canonicalize(topValue) : String(topValue);
    const styleCmp = canonicalize ? canonicalize(styleValue) : String(styleValue);
    if (topCmp !== styleCmp) {
      throw new RangeError(`${topName} ${JSON.stringify(String(topValue))} conflicts with style.${styleName} ${JSON.stringify(String(styleValue))}`);
    }
  };
  assertAliasAgree('fontFamily', data.fontFamily, 'fontFamily', style.fontFamily, (v) => JSON.stringify(normalizeFamilyList(v)));
  assertAliasAgree('fontWeight', data.fontWeight, 'fontWeight', style.fontWeight, canonicalWeight);
  assertAliasAgree('fontStyle', data.fontStyle, 'fontStyle', style.fontStyle);
  assertAliasAgree('fontKerning', data.fontKerning, 'fontKerning', style.fontKerning);
  assertAliasAgree('fontVariantNumeric', data.fontVariantNumeric, 'fontVariantNumeric', style.fontVariantNumeric);
  assertAliasAgree('fontFeatureSettings', data.fontFeatureSettings, 'fontFeatureSettings', style.fontFeatureSettings);

  const letterSpacingInput = data.letterSpacingCss !== undefined ? data.letterSpacingCss : style.letterSpacing;
  const ls = normalizeCssLengthPx(letterSpacingInput, '0px');
  if (data.letterSpacingCss !== undefined && style.letterSpacing !== undefined) {
    const lsFromStyle = normalizeCssLengthPx(style.letterSpacing, '0px');
    if (ls.css !== lsFromStyle.css) {
      throw new RangeError(`letterSpacingCss ${JSON.stringify(ls.css)} conflicts with style.letterSpacing ${JSON.stringify(lsFromStyle.css)}`);
    }
  }

  const fontKerningRaw = data.fontKerning !== undefined ? data.fontKerning : (style.fontKerning !== undefined ? style.fontKerning : 'auto');
  const fontKerning = normalizeStringField(fontKerningRaw, 'fontKerning', 'auto');
  const fontVariantNumeric = normalizeStringField(
    data.fontVariantNumeric !== undefined ? data.fontVariantNumeric : style.fontVariantNumeric,
    'fontVariantNumeric',
    'normal',
  );
  const fontFeatureSettings = normalizeStringField(
    data.fontFeatureSettings !== undefined ? data.fontFeatureSettings : style.fontFeatureSettings,
    'fontFeatureSettings',
    'normal',
  );
  const fontWeight = normalizeStringField(data.fontWeight !== undefined ? data.fontWeight : style.fontWeight, 'fontWeight', '400');
  const fontStyle = normalizeStringField(data.fontStyle !== undefined ? data.fontStyle : style.fontStyle, 'fontStyle', 'normal');
  const environmentTag = normalizeStringField(data.environmentTag, 'environmentTag', '');
  const measureRule = normalizeStringField(data.measureRule, 'measureRule', FBM_MEASURE_RULE_GLYPH0_PLUS_KERN);

  const unitsPerEm = assertU32Int(data.unitsPerEm !== undefined ? data.unitsPerEm : 0, 'unitsPerEm');
  const metricsRev = assertU32Int(data.metricsRev !== undefined ? data.metricsRev : 0, 'metricsRev');
  const epoch = assertU32Int(data.epoch !== undefined ? data.epoch : 1, 'epoch');
  const revision = assertU32Int(data.revision !== undefined ? data.revision : 1, 'revision');
  if (revision < 1) throw new RangeError('revision must be >= 1');

  const referenceProbes = normalizeReferenceProbesF32(data.referenceProbes);
  const hashPair = computeReferenceProbesHash(referenceProbes);
  const expectedHash = data.expectedFontProfileHash !== undefined ? data.expectedFontProfileHash : data.fontProfileHash;
  if (expectedHash != null && String(expectedHash).toLowerCase() !== hashPair.profileHash) {
    throw new RangeError(`fontProfileHash ${expectedHash} does not match computeFontProfileHash(referenceProbes) ${hashPair.profileHash}`);
  }

  if (data.kernEncoding !== undefined && data.kernEncoding !== 'f32' && data.kernEncoding !== 'i16-q8') {
    throw new RangeError(`unsupported kernEncoding ${JSON.stringify(String(data.kernEncoding))} (expected "f32" or "i16-q8")`);
  }
  const quantizeKern = options.quantizeKern !== undefined
    ? Boolean(options.quantizeKern)
    : (data.kernEncoding ? data.kernEncoding === 'i16-q8' : Boolean(options.flags != null && (options.flags & FBM_FLAG_KERN_Q16)));
  if (data.kernEncoding !== undefined && Boolean(options.quantizeKern) !== (data.kernEncoding === 'i16-q8') && options.quantizeKern !== undefined) {
    throw new RangeError(`options.quantizeKern ${Boolean(options.quantizeKern)} conflicts with kernEncoding ${JSON.stringify(data.kernEncoding)}`);
  }

  const advanceRuns = normalizeAdvanceRuns(data);
  const kernPairs = normalizeKernPairs(data, quantizeKern);

  const metadataSource = data.metadata !== undefined ? data.metadata : (data.provenance !== undefined ? data.provenance : {});
  const metadataJson = JSON.stringify(metadataSource === undefined ? {} : metadataSource);
  if (metadataJson === undefined) throw new TypeError('metadata must be JSON-serializable');
  const metadata = JSON.parse(metadataJson);
  const metadataBytes = encodeUtf8(metadataJson);
  if (metadataBytes.byteLength > MAX_METADATA_JSON_BYTES) throw new RangeError('metadata JSON exceeds size limit');

  return {
    fontKeyId,
    fontKey,
    fontFamily,
    fontString,
    fontSizePx: sizePx,
    unitsPerEm,
    metricsRev,
    epoch,
    revision,
    fontProfileHash: hashPair.profileHash,
    referenceProbes,
    letterSpacingCss: ls.css,
    fontKerning,
    fontVariantNumeric,
    fontFeatureSettings,
    fontWeight,
    fontStyle,
    environmentTag,
    measureRule,
    fontMetrics: normalizeFontMetrics(data.fontMetrics),
    advanceRuns,
    kernEncoding: quantizeKern ? 'i16-q8' : 'f32',
    kernPairs,
    metadata,
  };
}

function writeMetaSection(pkg) {
  const w = new ByteWriter(256);
  w.utf8(pkg.fontFamily);
  w.utf8(pkg.fontString);
  w.utf8(pkg.fontKey);
  w.utf8(pkg.letterSpacingCss);
  w.utf8(pkg.fontKerning);
  w.utf8(pkg.fontVariantNumeric);
  w.utf8(pkg.fontFeatureSettings);
  w.utf8(pkg.fontWeight);
  w.utf8(pkg.fontStyle);
  w.utf8(pkg.environmentTag);
  w.utf8(pkg.measureRule);
  w.u32(pkg.epoch);
  w.u32(pkg.revision);
  const metaBytes = encodeUtf8(JSON.stringify(pkg.metadata));
  w.u32(metaBytes.byteLength);
  w.raw(metaBytes);
  for (const key of FONT_METRIC_KEYS) w.f32(pkg.fontMetrics[key]);
  return w.finish();
}

function writeProbesSection(pkg) {
  const w = new ByteWriter(256);
  for (const probe of pkg.referenceProbes) {
    w.utf8(probe.probeString);
    w.f32(probe.advance);
  }
  return w.finish();
}

function writeAdvanceRunsSection(pkg) {
  const w = new ByteWriter(Math.max(16, pkg.advanceRuns.length * 12));
  for (const run of pkg.advanceRuns) {
    w.u32(run.startCp);
    w.u32(run.endCp);
    w.f32(run.advance);
  }
  return w.finish();
}

function writeKernPairsSection(pkg) {
  const quant = pkg.kernEncoding === 'i16-q8';
  const stride = quant ? 8 : 12;
  const w = new ByteWriter(Math.max(16, pkg.kernPairs.length * stride));
  for (const [l, r, value] of pkg.kernPairs) {
    if (quant) {
      const q = Math.round(value * FBM_KERN_QUANT_SCALE);
      w.u16(l);
      w.u16(r);
      w.u16(q & 0xffff);
      w.u16(0);
    } else {
      w.u32(l);
      w.u32(r);
      w.f32(value);
    }
  }
  return w.finish();
}

export function encodeFontMetricsBinary(data, options = {}) {
  const pkg = normalizeFontMetricsPackage(data, options);

  let advanceCount = 0;
  for (const run of pkg.advanceRuns) advanceCount += run.endCp - run.startCp + 1;
  if (advanceCount > MAX_CODE_POINT + 1) throw new RangeError('advanceCount exceeds Unicode code point space');

  let flags = 0;
  if (pkg.kernEncoding === 'i16-q8') flags |= FBM_FLAG_KERN_Q16;
  if (pkg.unitsPerEm > 0) flags |= FBM_FLAG_UNITS_PER_EM_KNOWN;

  const sections = [
    { kind: FBM_SECTION.META, bytes: writeMetaSection(pkg) },
    { kind: FBM_SECTION.PROBES, bytes: writeProbesSection(pkg) },
    { kind: FBM_SECTION.ADV_RUNS, bytes: writeAdvanceRunsSection(pkg) },
    { kind: FBM_SECTION.KERN_PAIRS, bytes: writeKernPairsSection(pkg) },
  ];

  const sectionCount = sections.length;
  const dirEnd = FBM_HEADER_BYTES + sectionCount * FBM_DIRECTORY_ENTRY_BYTES;
  let cursor = align4(dirEnd);
  const placed = sections.map((section) => {
    const byteOffset = cursor;
    cursor = align4(byteOffset + section.bytes.byteLength);
    return { kind: section.kind, byteOffset, byteLength: section.bytes.byteLength, bytes: section.bytes };
  });
  const totalByteLength = cursor;

  const out = new Uint8Array(totalByteLength);
  const view = new DataView(out.buffer);

  out[0] = 0x46; // F
  out[1] = 0x42; // B
  out[2] = 0x4d; // M
  out[3] = 0x31; // 1
  view.setUint16(4, FBM_VERSION, true);
  view.setUint16(6, flags, true);
  view.setUint32(8, FBM_HEADER_BYTES, true);
  view.setUint32(12, totalByteLength, true);
  view.setUint32(16, sectionCount, true);
  view.setUint32(20, pkg.fontKeyId, true);
  const hashPair = computeReferenceProbesHash(pkg.referenceProbes);
  view.setUint32(24, hashPair.h1, true);
  view.setUint32(28, hashPair.h2, true);
  view.setUint32(32, pkg.metricsRev, true);
  view.setFloat32(36, pkg.fontSizePx, true);
  view.setUint32(40, pkg.unitsPerEm, true);
  view.setUint32(44, advanceCount, true);
  view.setUint32(48, pkg.advanceRuns.length, true);
  view.setUint32(52, pkg.kernPairs.length, true);
  view.setUint32(56, pkg.referenceProbes.length, true);
  view.setUint32(64, FBM_HEADER_BYTES, true);
  view.setUint32(68, 0, true);

  let entryOffset = FBM_HEADER_BYTES;
  for (const section of placed) {
    out.set(section.bytes, section.byteOffset);
    view.setUint32(entryOffset, section.kind, true);
    view.setUint32(entryOffset + 4, section.byteOffset, true);
    view.setUint32(entryOffset + 8, section.byteLength, true);
    entryOffset += FBM_DIRECTORY_ENTRY_BYTES;
  }

  const checksum = fnv1a32(out.subarray(FBM_HEADER_BYTES, totalByteLength));
  view.setUint32(60, checksum, true);
  return out;
}

function decodeError(message) {
  return new RangeError(`FBM1 decode error: ${message}`);
}

function readCanonicalUtf8(reader, label) {
  const len = reader.varint();
  const raw = reader.raw(len);
  const text = decodeUtf8(raw);
  const roundtripped = encodeUtf8(text);
  if (roundtripped.byteLength !== raw.byteLength) {
    throw decodeError(`${label} is not canonical UTF-8 (length ${len} re-encodes to ${roundtripped.byteLength} bytes)`);
  }
  for (let i = 0; i < raw.byteLength; i += 1) {
    if (raw[i] !== roundtripped[i]) throw decodeError(`${label} is not canonical UTF-8 (byte ${i} differs)`);
  }
  return text;
}

function readMetaSection(bytes, byteOffset, byteLength) {
  const r = new ByteReader(bytes, byteOffset, byteLength);
  const fontFamily = readCanonicalUtf8(r, 'META fontFamily');
  const fontString = readCanonicalUtf8(r, 'META fontString');
  const fontKey = readCanonicalUtf8(r, 'META fontKey');
  const letterSpacingCss = readCanonicalUtf8(r, 'META letterSpacingCss');
  const fontKerning = readCanonicalUtf8(r, 'META fontKerning');
  const fontVariantNumeric = readCanonicalUtf8(r, 'META fontVariantNumeric');
  const fontFeatureSettings = readCanonicalUtf8(r, 'META fontFeatureSettings');
  const fontWeight = readCanonicalUtf8(r, 'META fontWeight');
  const fontStyle = readCanonicalUtf8(r, 'META fontStyle');
  const environmentTag = readCanonicalUtf8(r, 'META environmentTag');
  const measureRule = readCanonicalUtf8(r, 'META measureRule');
  const epoch = r.u32();
  const revision = r.u32();
  const metadataByteLength = r.u32();
  if (metadataByteLength > MAX_METADATA_JSON_BYTES) throw decodeError(`metadataByteLength ${metadataByteLength} exceeds limit`);
  if (revision < 1) throw decodeError(`revision must be >= 1, got ${revision}`);
  const metadataSlice = r.raw(metadataByteLength);
  const metadataJson = decodeUtf8(metadataSlice);
  {
    const roundtripped = encodeUtf8(metadataJson);
    if (roundtripped.byteLength !== metadataSlice.byteLength) {
      throw decodeError(`META metadata is not canonical UTF-8 (length ${metadataSlice.byteLength} re-encodes to ${roundtripped.byteLength} bytes)`);
    }
    for (let i = 0; i < metadataSlice.byteLength; i += 1) {
      if (metadataSlice[i] !== roundtripped[i]) throw decodeError(`META metadata is not canonical UTF-8 (byte ${i} differs)`);
    }
  }
  let metadata;
  try {
    metadata = JSON.parse(metadataJson);
  } catch (err) {
    throw decodeError(`metadata is not valid JSON: ${err && err.message ? err.message : String(err)}`);
  }
  const fontMetrics = {};
  for (const key of FONT_METRIC_KEYS) fontMetrics[key] = readFiniteF32(r, `fontMetrics.${key}`);
  if (r.remaining() !== 0) throw decodeError(`META section has ${r.remaining()} trailing bytes`);
  return {
    fontFamily,
    fontString,
    fontKey,
    letterSpacingCss,
    fontKerning,
    fontVariantNumeric,
    fontFeatureSettings,
    fontWeight,
    fontStyle,
    environmentTag,
    measureRule,
    epoch,
    revision,
    fontMetrics,
    metadata,
  };
}

function readFiniteF32(reader, label) {
  const v = reader.f32();
  if (!Number.isFinite(v)) throw decodeError(`${label} is not finite (${v})`);
  return v === 0 ? 0 : v;
}

export function decodeFontMetricsBinary(buf) {
  try {
    return decodeFontMetricsBinaryInner(buf);
  } catch (err) {
    if (err instanceof RangeError && String(err.message).startsWith('FBM1 decode error:')) throw err;
    throw decodeError(err && err.message ? err.message : String(err));
  }
}

function decodeFontMetricsBinaryInner(buf) {
  let bytes;
  try {
    bytes = asUint8Array(buf);
  } catch {
    throw new TypeError('FBM1 decode error: expected Uint8Array or ArrayBuffer');
  }

  if (bytes.byteLength < FBM_HEADER_BYTES) throw decodeError(`truncated header (${bytes.byteLength} < ${FBM_HEADER_BYTES} bytes)`);
  if (bytes[0] !== 0x46 || bytes[1] !== 0x42 || bytes[2] !== 0x4d || bytes[3] !== 0x31) {
    throw decodeError('bad magic (expected "FBM1")');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4, true);
  if (version !== FBM_VERSION) throw decodeError(`unsupported version ${version} (expected ${FBM_VERSION})`);

  const flags = view.getUint16(6, true);
  if ((flags & ~FBM_KNOWN_FLAGS) !== 0) throw decodeError(`unknown flags bits set: 0x${flags.toString(16)}`);

  const headerByteLength = view.getUint32(8, true);
  if (headerByteLength !== FBM_HEADER_BYTES) throw decodeError(`headerByteLength ${headerByteLength} != ${FBM_HEADER_BYTES}`);

  const totalByteLength = view.getUint32(12, true);
  if (totalByteLength !== bytes.byteLength) {
    throw decodeError(`totalByteLength ${totalByteLength} does not match input byteLength ${bytes.byteLength} (truncated or trailing bytes)`);
  }
  if (totalByteLength % 4 !== 0) throw decodeError(`totalByteLength ${totalByteLength} is not 4-byte aligned`);

  const sectionCount = view.getUint32(16, true);
  if (sectionCount !== 4 || sectionCount > MAX_SECTION_COUNT) throw decodeError(`sectionCount must be 4, got ${sectionCount}`);

  const fontKeyId = view.getUint32(20, true);
  const hashH1 = view.getUint32(24, true);
  const hashH2 = view.getUint32(28, true);
  const metricsRev = view.getUint32(32, true);
  const fontSizePx = view.getFloat32(36, true);
  if (!Number.isFinite(fontSizePx) || fontSizePx <= 0) throw decodeError(`invalid fontSizePx ${fontSizePx}`);
  const unitsPerEm = view.getUint32(40, true);
  if ((unitsPerEm > 0) !== Boolean(flags & FBM_FLAG_UNITS_PER_EM_KNOWN)) {
    throw decodeError('unitsPerEm presence disagrees with FBM_FLAG_UNITS_PER_EM_KNOWN flag');
  }
  const advanceCountHeader = view.getUint32(44, true);
  const advanceRunCount = view.getUint32(48, true);
  const kernCount = view.getUint32(52, true);
  const referenceProbeCount = view.getUint32(56, true);
  const payloadChecksum = view.getUint32(60, true);
  const directoryByteOffset = view.getUint32(64, true);
  if (view.getUint32(68, true) !== 0) throw decodeError('non-zero reserved header field');

  if (directoryByteOffset !== FBM_HEADER_BYTES) throw decodeError(`directoryByteOffset ${directoryByteOffset} != ${FBM_HEADER_BYTES}`);
  const dirEnd = directoryByteOffset + sectionCount * FBM_DIRECTORY_ENTRY_BYTES;
  if (dirEnd > totalByteLength) throw decodeError('section directory extends past end of buffer');

  const actualChecksum = fnv1a32(bytes.subarray(FBM_HEADER_BYTES, totalByteLength));
  if (actualChecksum !== payloadChecksum) throw decodeError(`payload checksum mismatch (expected 0x${payloadChecksum.toString(16)}, got 0x${actualChecksum.toString(16)})`);

  const minSectionStart = align4(dirEnd);
  const byKind = new Map();
  const ranges = [];
  for (let i = 0; i < sectionCount; i += 1) {
    const pos = directoryByteOffset + i * FBM_DIRECTORY_ENTRY_BYTES;
    const kind = view.getUint32(pos, true);
    const byteOffset = view.getUint32(pos + 4, true);
    const byteLength = view.getUint32(pos + 8, true);
    if (kind < 1 || kind > 4) throw decodeError(`unknown section kind ${kind}`);
    if (byKind.has(kind)) throw decodeError(`duplicate section kind ${kind}`);
    if (byteOffset % 4 !== 0) throw decodeError(`section kind ${kind} byteOffset ${byteOffset} is not 4-byte aligned`);
    if (byteOffset < minSectionStart || byteOffset + byteLength > totalByteLength) {
      throw decodeError(`section kind ${kind} range [${byteOffset}, ${byteOffset + byteLength}) out of bounds [${minSectionStart}, ${totalByteLength})`);
    }
    ranges.push({ kind, byteOffset, byteLength });
    byKind.set(kind, { byteOffset, byteLength });
  }
  ranges.sort((a, b) => a.byteOffset - b.byteOffset);
  let prevEnd = minSectionStart;
  let prevKind = 0;
  for (const range of ranges) {
    if (range.byteOffset < prevEnd) {
      throw decodeError(`overlapping section ranges: kind ${prevKind} ends at ${prevEnd}, kind ${range.kind} starts at ${range.byteOffset}`);
    }
    for (let p = prevEnd; p < range.byteOffset; p += 1) {
      if (bytes[p] !== 0) throw decodeError(`non-zero inter-section padding byte at offset ${p}`);
    }
    prevEnd = range.byteOffset + range.byteLength;
    prevKind = range.kind;
  }
  for (let p = prevEnd; p < totalByteLength; p += 1) {
    if (bytes[p] !== 0) throw decodeError(`non-zero trailing padding byte at offset ${p}`);
  }

  const meta = readMetaSection(bytes, byKind.get(FBM_SECTION.META).byteOffset, byKind.get(FBM_SECTION.META).byteLength);

  const probesRange = byKind.get(FBM_SECTION.PROBES);
  const pr = new ByteReader(bytes, probesRange.byteOffset, probesRange.byteLength);
  if (referenceProbeCount > pr.remaining()) throw decodeError(`referenceProbeCount ${referenceProbeCount} exceeds probes section capacity`);
  const referenceProbes = [];
  for (let i = 0; i < referenceProbeCount; i += 1) {
    const probeString = readCanonicalUtf8(pr, `PROBES[${i}].probeString`);
    if (probeString === '') throw decodeError(`PROBES[${i}].probeString must be non-empty`);
    const advance = readFiniteF32(pr, `referenceProbes[${i}].advance`);
    referenceProbes.push({ probeString, advance });
  }
  if (pr.remaining() !== 0) throw decodeError(`PROBES section has ${pr.remaining()} trailing bytes`);
  const computedHash = computeReferenceProbesHash(referenceProbes);
  if (computedHash.h1 !== hashH1 || computedHash.h2 !== hashH2) {
    throw decodeError(`fontProfileHash mismatch with referenceProbes (header ${computedHash.profileHash} expected from probes vs stored)`);
  }

  const runsRange = byKind.get(FBM_SECTION.ADV_RUNS);
  if (runsRange.byteLength % 12 !== 0 || runsRange.byteLength !== advanceRunCount * 12) {
    throw decodeError(`ADV_RUNS byteLength ${runsRange.byteLength} != advanceRunCount ${advanceRunCount} * 12`);
  }
  const runsReader = new ByteReader(bytes, runsRange.byteOffset, runsRange.byteLength);
  const advanceRuns = [];
  let sumAdvanceCount = 0;
  let prevEndCp = -1;
  for (let i = 0; i < advanceRunCount; i += 1) {
    const startCp = runsReader.u32();
    const endCp = runsReader.u32();
    const advance = readFiniteF32(runsReader, `advanceRuns[${i}].advance`);
    if (endCp > MAX_CODE_POINT || startCp > endCp) throw decodeError(`invalid advance run [${startCp}, ${endCp}]`);
    if (startCp <= prevEndCp) throw decodeError(`overlapping or unsorted advance run at index ${i} (startCp=${startCp}, prevEndCp=${prevEndCp})`);
    advanceRuns.push({ startCp, endCp, advance });
    sumAdvanceCount += endCp - startCp + 1;
    prevEndCp = endCp;
  }
  for (let i = 1; i < advanceRuns.length; i += 1) {
    const prev = advanceRuns[i - 1];
    const cur = advanceRuns[i];
    if (cur.startCp === prev.endCp + 1 && Object.is(cur.advance, prev.advance)) {
      throw decodeError(`non-canonical adjacent equal-advance runs at index ${i - 1}`);
    }
  }
  if (sumAdvanceCount !== advanceCountHeader) {
    throw decodeError(`advanceCount header ${advanceCountHeader} != sum of run lengths ${sumAdvanceCount}`);
  }

  const quant = Boolean(flags & FBM_FLAG_KERN_Q16);
  const stride = quant ? 8 : 12;
  const kernRange = byKind.get(FBM_SECTION.KERN_PAIRS);
  if (kernRange.byteLength % stride !== 0 || kernRange.byteLength !== kernCount * stride) {
    throw decodeError(`KERN_PAIRS byteLength ${kernRange.byteLength} not aligned to stride ${stride} or mismatched with kernCount ${kernCount}`);
  }
  const kernReader = new ByteReader(bytes, kernRange.byteOffset, kernRange.byteLength);
  const kernPairs = [];
  let prevPairKey = -1;
  for (let i = 0; i < kernCount; i += 1) {
    let l;
    let r;
    let value;
    if (quant) {
      l = kernReader.u16();
      r = kernReader.u16();
      value = kernReader.view.getInt16(kernReader.offset, true) / FBM_KERN_QUANT_SCALE;
      kernReader.offset += 2;
      const reserved = kernReader.u16();
      if (reserved !== 0) throw decodeError(`KERN_PAIRS[${i}] non-zero reserved field`);
    } else {
      l = kernReader.u32();
      r = kernReader.u32();
      value = readFiniteF32(kernReader, `kernPairs[${i}].adjust`);
    }
    if (l > MAX_CODE_POINT || r > MAX_CODE_POINT) throw decodeError(`kern pair code point out of range at index ${i}`);
    if (value === 0) throw decodeError(`zero kern adjust for (${l}, ${r}) at index ${i} must be omitted (unlisted pairs mean 0)`);
    const pairKey = l * 0x110000 + r;
    if (pairKey <= prevPairKey) throw decodeError(`duplicate or unsorted kern pair at index ${i} (${l}, ${r})`);
    prevPairKey = pairKey;
    kernPairs.push([l, r, value === 0 ? 0 : value]);
  }

  return {
    fontKeyId,
    fontKey: meta.fontKey,
    fontFamily: meta.fontFamily,
    fontString: meta.fontString,
    fontSizePx,
    unitsPerEm,
    metricsRev,
    epoch: meta.epoch,
    revision: meta.revision,
    fontProfileHash: computedHash.profileHash,
    referenceProbes,
    letterSpacingCss: meta.letterSpacingCss,
    fontKerning: meta.fontKerning,
    fontVariantNumeric: meta.fontVariantNumeric,
    fontFeatureSettings: meta.fontFeatureSettings,
    fontWeight: meta.fontWeight,
    fontStyle: meta.fontStyle,
    environmentTag: meta.environmentTag,
    measureRule: meta.measureRule,
    fontMetrics: meta.fontMetrics,
    advanceRuns,
    kernEncoding: quant ? 'i16-q8' : 'f32',
    kernPairs,
    metadata: meta.metadata,
  };
}

function isDecodedPackageShape(input) {
  return input && typeof input === 'object'
    && Array.isArray(input.advanceRuns)
    && Array.isArray(input.kernPairs)
    && input.fontMetrics && typeof input.fontMetrics === 'object'
    && typeof input.fontFamily === 'string'
    && typeof input.fontString === 'string'
    && typeof input.fontKey === 'string'
    && Number.isInteger(input.fontKeyId) && input.fontKeyId >= 0 && input.fontKeyId <= 0xffffffff
    && Number.isFinite(input.fontSizePx);
}

function asCanonicalPackage(input, options = {}) {
  if (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    return decodeFontMetricsBinary(input);
  }
  if (input == null || typeof input !== 'object') throw new TypeError('font metrics package must be decoded object, JSON package, or .fbm1 bytes');
  if (isDecodedPackageShape(input)) {
    return normalizeFontMetricsPackage(input, options);
  }
  return normalizeFontMetricsPackage(input, options);
}

function expandAdvanceRuns(advanceRuns) {
  let count = 0;
  for (const run of advanceRuns) count += run.endCp - run.startCp + 1;
  const codePoints = new Uint32Array(count);
  const advances = new Float32Array(count);
  let offset = 0;
  for (const run of advanceRuns) {
    for (let cp = run.startCp; cp <= run.endCp; cp += 1) {
      codePoints[offset] = cp;
      advances[offset] = run.advance;
      offset += 1;
    }
  }
  return { codePoints, advances, count };
}

export function lookupAdvance(decodedOrPackage, codePoint) {
  const pkg = decodedOrPackage && Array.isArray(decodedOrPackage.advanceRuns)
    ? decodedOrPackage
    : decodeFontMetricsBinary(decodedOrPackage);
  let cp = codePoint;
  if (typeof cp === 'string') cp = cp.codePointAt(0);
  if (!Number.isInteger(cp) || cp < 0 || cp > MAX_CODE_POINT) return undefined;
  const runs = pkg.advanceRuns;
  let lo = 0;
  let hi = runs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const run = runs[mid];
    if (cp < run.startCp) hi = mid - 1;
    else if (cp > run.endCp) lo = mid + 1;
    else return run.advance;
  }
  return undefined;
}

export function lookupKern(decodedOrPackage, leftCodePoint, rightCodePoint) {
  const pkg = decodedOrPackage && Array.isArray(decodedOrPackage.kernPairs)
    ? decodedOrPackage
    : decodeFontMetricsBinary(decodedOrPackage);
  const l = typeof leftCodePoint === 'string' ? leftCodePoint.codePointAt(0) : Number(leftCodePoint);
  const r = typeof rightCodePoint === 'string' ? rightCodePoint.codePointAt(0) : Number(rightCodePoint);
  if (!Number.isInteger(l) || !Number.isInteger(r) || l < 0 || r < 0 || l > MAX_CODE_POINT || r > MAX_CODE_POINT) return 0;
  const target = l * 0x110000 + r;
  const pairs = pkg.kernPairs;
  let lo = 0;
  let hi = pairs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const pair = pairs[mid];
    const key = pair[0] * 0x110000 + pair[1];
    if (key === target) return pair[2];
    if (key < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return 0;
}

export function measureTextWidthOffline(decodedOrPackage, text, options = {}) {
  const pkg = decodedOrPackage && Array.isArray(decodedOrPackage.advanceRuns)
    ? decodedOrPackage
    : decodeFontMetricsBinary(decodedOrPackage);
  const letterSpacingPx = options.letterSpacingPx !== undefined
    ? Number(options.letterSpacingPx)
    : normalizeCssLengthPx(options.letterSpacingCss !== undefined ? options.letterSpacingCss : 0, '0px').px;
  const str = text == null ? '' : String(text);
  let total = 0;
  let prev = -1;
  let count = 0;
  for (let i = 0; i < str.length; ) {
    const cp = str.codePointAt(i);
    const base = lookupAdvance(pkg, cp);
    if (base === undefined) {
      if (options.fallbackAdvance !== undefined) {
        const fb = Number(options.fallbackAdvance);
        if (!Number.isFinite(fb)) throw new RangeError(`fallbackAdvance must be finite, got ${options.fallbackAdvance}`);
        total += fb + (prev >= 0 ? lookupKern(pkg, prev, cp) : 0) + letterSpacingPx;
      } else {
        return null;
      }
    } else {
      total += base + (prev >= 0 ? lookupKern(pkg, prev, cp) : 0) + letterSpacingPx;
    }
    prev = cp;
    count += 1;
    i += cp > 0xffff ? 2 : 1;
  }
  return count === 0 ? 0 : total;
}

export function toAdvanceCacheOptions(decodedOrBytes, options = {}) {
  const pkg = asCanonicalPackage(decodedOrBytes, options);
  const expanded = expandAdvanceRuns(pkg.advanceRuns);

  const keys = new Float64Array(pkg.kernPairs.length);
  const values = new Float32Array(pkg.kernPairs.length);
  for (let i = 0; i < pkg.kernPairs.length; i += 1) {
    const [l, r, value] = pkg.kernPairs[i];
    keys[i] = l * 0x110000 + r;
    values[i] = value;
  }

  const defaultFontKeyId = options.fontKeyId !== undefined ? options.fontKeyId : pkg.fontKeyId;
  const advanceTable = {
    tables: {
      [pkg.fontKeyId]: { codePoints: expanded.codePoints, advances: expanded.advances },
    },
  };
  const kerningTable = {
    fontKeyId: pkg.fontKeyId,
    keys,
    values,
  };

  const fallbackAdvance = options.fallbackAdvance;
  let fallbackValue;
  if (fallbackAdvance !== undefined && fallbackAdvance !== null) {
    if (fallbackAdvance === 'space') {
      fallbackValue = lookupAdvance(pkg, 0x20);
      if (fallbackValue === undefined) throw new RangeError('fallbackAdvance "space" requested but U+0020 is not in the advance table');
    } else {
      fallbackValue = Number(fallbackAdvance);
      if (!Number.isFinite(fallbackValue)) throw new RangeError(`fallbackAdvance must be a finite number or "space", got ${fallbackAdvance}`);
    }
  }
  const advanceResolver = (fontKeyId, codePoint) => {
    if (fontKeyId !== undefined && fontKeyId !== null && fontKeyId !== pkg.fontKeyId) return undefined;
    const adv = lookupAdvance(pkg, codePoint);
    if (adv !== undefined) return adv;
    return fallbackValue;
  };

  let generation = options.generation;
  if (generation === undefined) {
    generation = new FontGenerationController({
      epoch: pkg.epoch,
      metricsRev: pkg.metricsRev,
      revision: pkg.revision,
      referenceProbes: pkg.referenceProbes,
      fontProfileHash: pkg.fontProfileHash,
    });
  }

  const advanceCount = expanded.count;
  const kernCount = pkg.kernPairs.length;
  const charCapacity = options.charCapacity !== undefined ? options.charCapacity : Math.max(8192, advanceCount);
  const kerningCapacity = options.kerningCapacity !== undefined ? options.kerningCapacity : Math.max(8192, kernCount);

  const cacheOptions = {
    fontKeyId: defaultFontKeyId,
    charCapacity,
    kerningCapacity,
    advanceTable,
    kerningTable,
    generation,
  };
  if (options.runCapacity !== undefined) cacheOptions.runCapacity = options.runCapacity;
  cacheOptions.advanceResolver = advanceResolver;
  cacheOptions.advanceResolverArg = 'fontKeyId_cp';

  return cacheOptions;
}

export function createFontMetricsAdvanceCache(decodedOrBytes, options = {}) {
  const cacheOptions = toAdvanceCacheOptions(decodedOrBytes, options);
  const cache = createAdvanceCache(cacheOptions);
  if (options.preload !== false) {
    const pkg = asCanonicalPackage(decodedOrBytes, options);
    const expanded = expandAdvanceRuns(pkg.advanceRuns);
    const pairs = new Array(expanded.count);
    for (let i = 0; i < expanded.count; i += 1) pairs[i] = [expanded.codePoints[i], expanded.advances[i]];
    cache.preloadCharAdvances(pkg.fontKeyId, pairs);
  }
  return cache;
}

export { computeFontMetricsId, computeFontMetricsKey };
