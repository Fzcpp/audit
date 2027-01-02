/**
 * air-font 纯函数文本排版与断行（浏览器 / 微信小游戏 / Node 通用，纯 metricsProvider 度量）。
 *
 * layoutText({
 *   text, font: { family, sizePx, weight, style },
 *   letterSpacing = 0, wordSpacing = 0, lineHeightPx, lineHeight, whiteSpace = 'normal', textAlign = 'left', textTransform = 'none',
 *   maxWidth, width, metricsProvider, fontKerning,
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
 * - 每个可见字形（含行内空格 / pre 制表符）的步进 advancePx = advance + kern(prev, cur) + letterSpacing + wordExtra，
 *   首字 kern 为 0，与仓内 L1 advance-cache（step + letterSpacing 统一叠加）约定一致。
 *   letterSpacing 按 CSS Text 3 §1.3/§7.2 叠加在每个扩展字素簇（UAX #29 extended grapheme cluster）之后：
 *   簇内码点（基字 + 组合记号 / SpacingMark、ZWJ 序列、变体选择符、emoji 肤色修饰与标签字符、
 *   成对的区域指示符、Hangul Jamo LV/LVT 音节、Prepend、Indic 辅音连字簇）不单独加间距，
 *   只在簇的最后一个非格式符码点之后加一次（含行内空格 / pre 制表符的单码点簇）；
 *   不可见零宽格式符（Cf：ZWSP U+200B、BOM U+FEFF、bidi 控制符等，不含 ZWJ/ZWNJ）按 CSS §7.2 忽略：
 *   自身 advancePx=0 且 glyph 带非枚举 hidden=true（emitGlyphQuads / render 跳过绘制，line.text 与 x 累加不变量不变），不单独消耗 letterSpacing。
 *   wordSpacing 按 CSS Text 3 §7.1 叠加在词分隔符字符上：U+0020（折叠空格与 pre / pre-wrap 保留空格 item）
 *   以及 U+00A0 NBSP、U+1361、U+10100、U+10101、U+1039F、U+1091F（作为 char item 保留、不裁行尾）；
 *   pre / pre-wrap 原样保留的制表符与 U+3000 等定宽空格不是词分隔符，不叠加 wordSpacing。
 *   fontKerning: 'none'（或布尔 false）关闭 kerning，与 includeKerning:false / kerning:false 等价；默认开启。
 * ch / tabular 度量助手（M855，供样式层解析 `ch` 长度与 `font-variant-numeric: tabular-nums`）：
 *   chUnitAdvancePx(providerOrMetrics, face?) 返回当前 face 的 `0` 字形 advance(px)（CSS `1ch`），
 *   provider 形态走与 layoutText 相同的 face 归一与参数形态探测（face 上的 fontVariantNumeric 等
 *   字段原样透传给 provider）；{ chWidth } 度量袋 / 裸数值形态直接取值；不可用或非法一律返回 0
 *   （不抛错，调用方据 0 走自身回退，如内核 chWidth=0 时按 auto 处理）。
 *   tabularNumericAdvancePx(provider, face?) 以 tabular-nums 度量 `0`..`9` 并返回其共同（最大）
 *   advance；face 已声明 proportional-nums 时 tabular 不生效，回退为 chUnitAdvancePx 的结果。
 *   isTabularNumeric / parseFontVariantNumericKeywords / fontNumericFeatureTag /
 *   fontVariantNumericFeatureSettings 只做关键词层归一（OpenType 别名 tnum/lnum/... 与冲突对
 *   口径和 air-style 的 parseFontVariantNumeric 一致，重复关键词去重）。
 *   layoutText 本身在有效数值特性要求 tabular 时等宽化数字步进：fontFeatureSettings 中
 *   `"tnum"` 的最后一次声明（开启/关闭）优先，其后 fontVariantNumeric 的 tabular-nums/tnum，
 *   其后 font-variant 简写中的 tabular-nums；proportional-nums / normal / 非法组合不触发。
 *   触发时把 ASCII 数字（U+0030..U+0039）的 baseAdvance 归一为同一解析 face（按 getFontId
 *   分组、回退 face 各自量取）内全部 `0`..`9`（不只是本文出现的数字，经 reader 备忘补测
 *   未出现数字、按 face 绑定测宽而非只按码点）的共同（最大）advance——与 tabularNumericAdvancePx
 *   的同一用尺（单数字计时如仅显示 `1` 也取 face 共同宽，不留比例宽跳变），kern 与 letterSpacing /
 *   wordSpacing 仍按既有公式各叠加一次；provider 已返回等宽数字时保持原 advance（替换而非
 *   叠加，故不会双倍计算），字形选择不变（只改步进、不替换字形轮廓）。Rust FontShaper 只返回
 *   hmtx 原始 advance（GSUB/fvar 整形需上游协同，见 makeMetricReader 内 M678 注）时，计时/
 *   分数文本的数字步进因此仍等宽。chLengthToPx(value, chUnitPx) 把 `Nch`/`Npx`/数值解析为 px
 *   （chUnitPx<=0 或未知单位返回 null）。
 *   软折行断点绝不落在扩展字素簇内部（含组合记号、ZWJ 序列、Hangul LV+T/LVT+T/L+L、Indic 连字簇、RI 对），
 *   并遵循 UAX #14 空白禁折：LB8/7 不在 ZWSP 前断、可在 ZWSP 后断；LB8a ZWJ 后不断；
 *   LB11 WJ（U+2060/U+FEFF）两侧不断；LB12/12a NBSP（GL）两侧不断（含 NBSP→CJK）；
 *   行尾禁则开括号带组合记号（如 （\u0301）仍按完整簇回退到下一行；半角片假名 U+FF66–FF9F 之间允许折行；
 *   UAX #14 NS（不可起行）字符（小假名/促音/长音符/重复符/半角､･等，按 Unicode 18.0 LineBreak.txt NS 表
 *   及严格模式 CJ 条件小假名）不得出现在行首，其后允许断行；U+3035（CM）附着前字不可独立起行。
 * - 行内 glyph.x 从该行对齐偏移 xOffset 起按 advancePx 累加，因此 glyph.x 已是文本块内相对 x（可直接加 originX 绘制），
 *   且满足 x[i+1] = x[i] + advancePx[i]、line.width = sum(glyphs.advancePx)。
 * - whiteSpace 取值支持 StyleRecord 的 WHITE_SPACE 枚举（0..4）与字符串：
 *     normal / nowrap 折叠空白序列（tab 折叠为空格）；pre / pre-wrap 原样保留空格与制表符（char '\t'、codePoint 9）；
 *     pre-line 保留硬换行、折叠空格，并仍按 maxWidth 软折行。
 * - 每个硬换行都会结束一行并开启下一行（pre / pre-wrap / pre-line 下 "\n" 产生 1 个空行 + 1 个尾空行 = 2 行，
 *   "a\n\n" 产生 3 行，" \n " 类仅含可折叠空格的行按 CSS 行尾裁剪但行数不变）。
 * - 软折行遵循 CSS 贪心 + 行首/行尾禁则：normal / pre-line 只裁掉行尾可折叠空格；pre-wrap 保留空格与制表符，
 *   但禁则判断以跳过连续空白后的有效首/末字符为准（前导空白后接行首禁则标点、尾随空白前的行尾禁则开括号同样禁止）。
 *   被拉回上一行的行首禁则标点会同步并入上一行的输出区间 [start, chosenEnd)，绝不跳过任何非空格字符。
 *   行尾禁则开括号会连同后续内容一起拉到下一行（断点回退到开括号之前），不留在上一行行尾；
 *   仅当当前行段没有任何合法禁则断点能在 maxWidth 内放下时，才回退到一个放宽行尾禁则的紧急断点
 *   （避免把多个 "（ 字" 或开括号簇片段合并成远超容器宽度的单行；normal / pre-line / pre-wrap 均适用，
 *   紧急断点行只包含开括号簇与空白）；行首禁则闭合标点（CJK / 全角标点）之后允许折行；
 *   ASCII `.` `,` `:` `;` `!` `?` `’` 等不在词内创造断点。
 *   连字符/斜杠/竖线等 BA/HY/SY 码点（U+002D/U+002F/U+007C/U+00AD/U+2010/U+2012–2013 等核心集）
 *   之后允许断行；减号后接数字（负号/日期）与斜杠连缀（URL 协议前缀）不创造断点；
 *   EM DASH U+2014 与 TWO/THREE-EM DASH U+2E3A–3B（UAX #14 B2）两侧各留一个断行机会
 *   （LB17：× B2 / B2 ×，且 B2 SP* × B2 禁止在两个破折号之间断行），
 *   如 "word—word" 可在破折号前后各折一次；
 *   软连字符 U+00AD 行内不可见零宽，恰在软折行行尾时替换为可见连字符（advance 取 U+002D 度量）。
 *   pre / pre-wrap 保留制表符的 advance 按 tab-stop 语义计算（CSS Text 3 §4.2）：步进到下一个
 *   制表位（options.tabSize，缺省 8 个空格宽），与 options 行首 x 无关、不取 provider 对制表符的
 *   原始 advance；tabSize 显式传 0 时退化为 provider advance（旧契约）且结果中不回显该字段。
 * - textAlign center/right 默认相对文本块内容宽（rect.width = max(line.width)）对齐；
 *   若显式传入 options.width（固定容器宽）则相对 options.width 对齐且 rect.width = options.width。
 *   center/right（M940/M927 Chrome 实测、M1222 复核确认）：对齐量度与 line.width 一样
 *   使用含行尾 letterSpacing 的折叠宽（untrimmed），不减最后一个可见字素簇折叠的
 *   trailing letterSpacing——Chrome span rect、居中 pen、右对齐 pen 与 flex/wrap 预算
 *   均按未去尾宽（M940，布局侧 trailingTrim 仅记录信息、永不扣减对齐量度）。
 *   FN .title-en 的 ink 中心与容器中心重合由同值 text-indent:.42em（== letter-spacing）
 *   对居中首行 +indent/2 的位移解释（Blink 只在作者用 indent 补偿时才视觉居中），
 *   而 BB .title-en 是左对齐块（left edge 不变），故 M1222 不改对齐量度：新增回归测试
 *   钉住与 M940 intrinsic 契约一致的未去尾对齐（含无界 center 的 line.x===0）。
 *   textAlign justify（CSS Text 3 §7.3）把剩余宽度等额分摊到非段落末行的可展开空格推进
 *   （字形 advancePx 不变，分摊量记在空格字形的 justifyExtra 上，行宽按对齐盒宽计）：
 *   段落末行（硬换行前/段尾软折行收尾/末行）不拉伸；只有 kind 'space' 的 U+0020 空格
 *   是展开点，NBSP 等 GL 词分隔符与 U+3000 等定宽空格从不吸收对齐空间；
 *   pre-wrap 行尾保留空格位于行尾时不作展开点（对齐空间只分摊到行内空格），
 *   且只剩行尾空格的行整体不拉伸（保持自然宽，避免行尾空白被判为对齐证据）。
 * - lineHeightPx 严格按像素解释（不会把 (0,4) 的小数当倍数）；无单位倍数只作用于 options.lineHeight。
 *
 * 度量来源与 fail-closed（M143）：
 * - advance / kern / ascent / descent / lineHeight 全部只从 metricsProvider 读取。
 *   metricsProvider 可以是标准 FontMetricsProvider（getAdvance / getMetrics[/getKern]），
 *   也可以是 FontShaperAuthority（createFontShaperAuthority(...) 的返回值，等价于传入
 *   authority.toMetricsProvider()；face 尺寸不匹配、未 parseFace、disposed、共享引擎被抢占等
 *   由 authority 抛出的 FontShaperAuthorityError 原样向外传播）。
 *   也可用顶层 options.fontAuthority / options.fontShaperAuthority 单独传 authority；
 *   同时给出 metricsProvider 与不同 authority 时按 METRICS_SOURCE_CONFLICT fail-closed。
 * - provider 缺失、getMetrics 未返回有限 ascent/descent、advance/kern 返回非有限值时，
 *   抛 TextLayoutError（name='TextLayoutError'，code/errorCode 见 TEXT_LAYOUT_ERROR），
 *   不再静默回退到 0.8em/0.2em 合成度量或 0 宽/0 kern 猜测；provider 自身抛出的异常
 *   （含 authority 的 FontShaperAuthorityError）原样向外传播。
 * - M273：metricsOracle（0.8em/0.2em 合成 em 比例）已删除，缺失 ascent/descent 一律
 *   fail-closed 抛 METRICS_UNAVAILABLE。
 * - M401：`text-layout-v1` kernel 适配层（模块末尾）：`hasTextLayoutKernelExports` /
 *   `detectTextLayoutKernel` / `createTextLayoutKernel` 特性探测并封装布局内核的 5 个
 *   `air_layout_text_*` 加法导出（Cargo feature `text-layout-v1` 默认关闭，由 `crates/audit-core`
 *   链接；统一核心 ABI 5 `audit_core.wasm` 已链接进 core_embed，路径由 `core-loader.mjs`
 *   `CORE_WASM_RELATIVE_PATH` 钉住、导出面由 `CORE_FUNCTION_EXPORTS_V5` /
 *   `CORE_REQUIRED_EXPORTS_V5` 钉住，`air_core_capabilities()` bit18 `CAP_LAYOUT_TEXT` 置位，
 *   提交的统一核心 dist 已携带该面，仍按导出面特性探测以兼容注入的裁剪核心）；`clusterBoundaries`
 *   / `breakOpportunities` / `buildLineBreakProhibitIntervals` / `measureTextRun` 在注入
 *   kernel facade（或 `setDefaultTextLayoutKernel`）时走内核路径，否则保持本文既有纯 JS
 *   oracle 路径逐位不变（`layoutText` 本身仍是完整 JS 排版路径；`air-assembly/font-engine`
 *   在统一核心导出携带 `air_layout_text_*` 时默认创建并消费该 facade，见 font-engine 头注）。
 */

import { WHITE_SPACE, TEXT_ALIGN, TEXT_TRANSFORM } from '../air-contracts/style-contract.mjs';
import {
  createGraphemeTracker,
  graphemeClusterBoundaries,
  isGraphemeExtend,
  isPrependCodePoint,
  isLetterSpacingIgnoredFormat,
  isZeroWidthFormatGlyph,
} from './grapheme-break.mjs';

export const TEXT_LAYOUT_ERROR = Object.freeze({
  METRICS_PROVIDER_REQUIRED: 'METRICS_PROVIDER_REQUIRED',
  METRICS_UNAVAILABLE: 'METRICS_UNAVAILABLE',
  METRICS_SOURCE_CONFLICT: 'METRICS_SOURCE_CONFLICT',
  INVALID_FONT_AUTHORITY: 'INVALID_FONT_AUTHORITY',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
});

export class TextLayoutError extends Error {
  constructor(message, code, details = undefined) {
    super(message);
    this.name = 'TextLayoutError';
    this.code = code;
    this.errorCode = code;
    if (details && typeof details === 'object') {
      for (const key of Object.keys(details)) {
        if (key !== 'name' && key !== 'message' && details[key] !== undefined) this[key] = details[key];
      }
      this.details = Object.freeze({ ...details });
    }
  }
}

function layoutError(message, code, details = undefined) {
  return new TextLayoutError(message, code, details);
}

export const LINE_BREAK_PROHIBIT_START = '，。、；：！？）】』」》〉〕〗〙〛｝］｡｣’”…％,.;:!?)]}%ー々ゝゞヽヾぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮゕゖヵヶ・';
export const LINE_BREAK_PROHIBIT_END = '（【「『《〈〔〖〘〚｛［｢‘“([{<';

// 折行宽度容差：吸收 Rust 内核 f32 累加步进宽与 JS f64 重算 advance 和的舍入差（约 1e-5 px 量级），
// 远小于任何真实字形宽度，因此不会吞掉真实的像素级溢出。
const WRAP_WIDTH_EPSILON_PX = 1e-4;

export function isCjkCodePoint(cp) {
  return (cp >= 0x2e80 && cp <= 0x2fdf)
    || (cp >= 0x3000 && cp <= 0x303e)
    || (cp >= 0x3040 && cp <= 0x30ff)
    || (cp >= 0x3100 && cp <= 0x312f)
    || (cp >= 0x31c0 && cp <= 0x31ef)
    || (cp >= 0x31f0 && cp <= 0x31ff)
    || (cp >= 0x3400 && cp <= 0x4dbf)
    || (cp >= 0x4e00 && cp <= 0x9fff)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0x1100 && cp <= 0x11ff)
    || (cp >= 0xa960 && cp <= 0xa97f)
    || (cp >= 0xd7b0 && cp <= 0xd7ff)
    || (cp >= 0x16fe0 && cp <= 0x16ff6)
    || (cp >= 0x17000 && cp <= 0x18aff)
    || (cp >= 0x1b000 && cp <= 0x1b16f)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0x1b170 && cp <= 0x1b2fb)
    || (cp >= 0x20000 && cp <= 0x2fa1f)
    || (cp >= 0x30000 && cp <= 0x323af);
}

const PROHIBIT_START_SET = new Set(Array.from(LINE_BREAK_PROHIBIT_START).map((c) => c.codePointAt(0)));
const PROHIBIT_END_SET = new Set(Array.from(LINE_BREAK_PROHIBIT_END).map((c) => c.codePointAt(0)));
const PROHIBIT_START_BMP = new Uint8Array(0x10000);
const PROHIBIT_END_BMP = new Uint8Array(0x10000);
for (const cp of PROHIBIT_START_SET) if (cp < 0x10000) PROHIBIT_START_BMP[cp] = 1;
for (const cp of PROHIBIT_END_SET) if (cp < 0x10000) PROHIBIT_END_BMP[cp] = 1;

export function isProhibitLineStart(cp) {
  if (typeof cp === 'number' && cp >= 0 && cp < 0x10000) return PROHIBIT_START_BMP[cp] === 1;
  return PROHIBIT_START_SET.has(cp);
}

export function isProhibitLineEnd(cp) {
  if (typeof cp === 'number' && cp >= 0 && cp < 0x10000) return PROHIBIT_END_BMP[cp] === 1;
  return PROHIBIT_END_SET.has(cp);
}

// Single source for the FontAsset (FAF1) line-break classes (M1451): the two
// string constants above are canonical. The runtime predicates above keep
// their Set membership semantics; the interval form below is derived from the
// same strings (parsed by code point via for...of, parse by code point), so a
// baked FontAsset's kinsoku intervals and the JS runtime can never drift.
// Intervals are inclusive { start, end } code-point ranges, sorted, merged
// (adjacent code points coalesce) and non-overlapping.
function intervalsFromProhibitString(str) {
  const cps = new Set();
  for (const ch of str) cps.add(ch.codePointAt(0));
  const sorted = Array.from(cps).sort((a, b) => a - b);
  const intervals = [];
  for (const cp of sorted) {
    const last = intervals[intervals.length - 1];
    if (last && cp === last.end + 1) last.end = cp;
    else intervals.push({ start: cp, end: cp });
  }
  return intervals;
}

function freezeIntervals(intervals) {
  return Object.freeze(intervals.map((iv) => Object.freeze({ start: iv.start, end: iv.end })));
}

/**
 * Line-break prohibition intervals derived directly from
 * LINE_BREAK_PROHIBIT_START / LINE_BREAK_PROHIBIT_END. Returns fresh
 * { start: [{start,end}...], end: [{start,end}...] } arrays (safe for the
 * caller to mutate) with inclusive code-point ranges. Membership in
 * `start`/`end` is exactly isProhibitLineStart/isProhibitLineEnd.
 *
 * M401: pass `{ textLayoutKernel }` (a facade from `createTextLayoutKernel`)
 * to read the primary face's baked FAF1 tables through the kernel's
 * `air_layout_text_kinsoku_intervals` export instead; without a kernel the
 * canonical JS strings above stay authoritative.
 */
export function buildLineBreakProhibitIntervals(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const kernel = resolveTextLayoutKernelOption(
    opts.textLayoutKernel !== undefined ? opts.textLayoutKernel : opts.kernel,
  );
  if (kernel) {
    return {
      start: kernel.kinsokuIntervals('start'),
      end: kernel.kinsokuIntervals('end'),
    };
  }
  return {
    start: intervalsFromProhibitString(LINE_BREAK_PROHIBIT_START),
    end: intervalsFromProhibitString(LINE_BREAK_PROHIBIT_END),
  };
}

export const LINE_BREAK_PROHIBIT_START_INTERVALS = freezeIntervals(
  intervalsFromProhibitString(LINE_BREAK_PROHIBIT_START),
);
export const LINE_BREAK_PROHIBIT_END_INTERVALS = freezeIntervals(
  intervalsFromProhibitString(LINE_BREAK_PROHIBIT_END),
);

// CSS Text 3 §7.1 词分隔符字符（U+0020 另由 kind==='space' 覆盖）：
// 注意 U+3000 / U+2000–U+200A 定宽空格与标点明确不属于词分隔符；NBSP U+00A0 属于词分隔符。
const WORD_SEPARATOR_EXTRA = new Set([0x00a0, 0x1361, 0x10100, 0x10101, 0x1039f, 0x1091f]);

// UAX #14 BA/HY/SY 折行机会（Unicode 18 LineBreak.txt）：
// - BA (break after) 核心集：制表符 U+0009 与西文范围内的 ASCII 标点（竖线 U+007C、
//   各类连字符/破折号 U+2010/U+2012/U+2013、U+058A、点状引导 U+2024–U+2027、
//   U+2053、U+2E3A–U+2E3B）、部分语言脚本的句读/停顿符（U+104A–104B、U+17D4–17D8、
//   U+1804–1805）——长串里「其后可断」正是缺口所在；全表 264 个 BA 码点
//   多为各脚本专用标点（藏文/泰语/老挝语等），逐个手抄风险高且收益低，故收核心集并在此声明边界。
// - HY：仅 U+002D 连字符-减号；SY：仅 U+002F solidus；U+00AD 软连字符为 BA（见下）。
// - U+2011 非断连字符是 GL 类，明确不在此列（另由 isNoBreakAroundCodePoint 两侧禁折）。
// - B2（EM DASH U+2014、TWO-EM/THREE-EM DASH U+2E3A–U+2E3B）：UAX #14 LB17 为 × B2 / B2 ×，
 //   即破折号两侧各允许断行（"aaaa—bbbb" 可在 — 前或后折行）。
const BREAK_AFTER_RANGES = Object.freeze([
  [0x0009, 0x0009], // TAB（UAX #14 BA；pre/pre-wrap 下为保留空白，另由空白规则处理）
  [0x002d, 0x002d], // HYPHEN-MINUS (HY)
  [0x002f, 0x002f], // SOLIDUS (SY)
  [0x007c, 0x007c], // VERTICAL LINE (BA)
  [0x00ad, 0x00ad], // SOFT HYPHEN (BA)：行内零宽、软折行行尾显示连字符（见 buildRawLine）
  [0x058a, 0x058a], // ARMENIAN HYPHEN (BA)
  [0x104a, 0x104b], // MYANMAR SIGN LITTLE SECTION / SECTION (BA)
  [0x17d4, 0x17d8], // KHMER SIGN KHAN / BANK / KOOMUUT / ... (BA)
  [0x1804, 0x1805], // MONGOLIAN SHORT VOWEL SEPARATOR / SOFT NIAD (BA)
  // U+1806 MONGOLIAN TODO SOFT HYPHEN is BB (break before), not BA: it is a
  // visible Todo glyph that may start a line but must not end one. It used to
  // sit in this table and wrongly allowed a break after it (M801).
  [0x2010, 0x2010], // HYPHEN (BA；U+2011 NON-BREAKING HYPHEN = GL 不在此列)
  [0x2012, 0x2013], // FIGURE DASH / EN DASH (BA)
  [0x2024, 0x2027], // ONE DOT LEADER..HYPHENATION POINT (BA)
  [0x2053, 0x2053], // SWUNG DASH (BA)
  [0x2e17, 0x2e17], // DOUBLE OBLIQUE HYPHEN (BA)
  [0x2e3a, 0x2e3b], // TWO-EM / THREE-EM DASH (BA)
]);

function isBreakBothCodePoint(cp) {
  return cp === 0x2014 || (cp >= 0x2e3a && cp <= 0x2e3b);
}

function isBreakAfterCodePoint(cp) {
  for (let i = 0, len = BREAK_AFTER_RANGES.length; i < len; i += 1) {
    const range = BREAK_AFTER_RANGES[i];
    const lo = range[0], hi = range[1];
    if (cp >= lo && cp <= hi) return true;
    if (cp < lo) return false;
  }
  return false;
}

function isWordSeparatorExtra(cp) {
  return WORD_SEPARATOR_EXTRA.has(cp);
}

// UAX #14 BB（break before）核心集：只能开启新行、不能在行尾收尾。
// Unicode 18.0 全表 BB 共 60 余码点——以西藏/蒙古/老挝等脚本的「段首标点」
// （INITIAL HEAD MARK 等）为大宗，均为可见 Todo/段首记号；本轮只收唯一的
// 通用可见成员 U+1806 蒙古语 TODO 软连字符（同表其余脚本记号按需再收，纯加法）。
const BREAK_BEFORE_RANGES = Object.freeze([
  [0x1806, 0x1806], // MONGOLIAN TODO SOFT HYPHEN (BB)
]);

function isBreakBeforeCodePoint(cp) {
  for (let i = 0, len = BREAK_BEFORE_RANGES.length; i < len; i += 1) {
    const range = BREAK_BEFORE_RANGES[i];
    const lo = range[0], hi = range[1];
    if (cp >= lo && cp <= hi) return true;
    if (cp < lo) return false;
  }
  return false;
}

// UAX #14 ID 类折行邻接：在 isCjkCodePoint 基础上把半角片假名（FF66–FF9F）纳入 CJK 折行面，
// 但不改动导出谓词 isCjkCodePoint 的既有定义；半角浊点 FF9E/FF9F 由 isGraphemeExtend 单独禁折保护。
// FF64 是 CL（闭合标点）不可起行、FF65 是 NS；其余半角假名属假名折行面（CJ）。
function isCjkBreakCodePoint(cp) {
  return isCjkCodePoint(cp) || (cp >= 0xff66 && cp <= 0xff9f);
}

// UAX #14 NS（nonstarter，不可起行）类 + 严格模式下视同 NS 的 CJ 类（小假名、促音、长音符等）：
// 不得出现在行首，其后允许折行。旧实现只禁行首禁则标点（PROHIBIT_START 集合），小假名等普通 CJK 字
// 形同虚设，可在任何一张误在中／后断到行首（M691 probe：中ァ中 在 15px 下断成三行）。
// 这里仅作断行判定附加谓词，不改导出 isProhibitLineStart/isCjkCodePoint 既有语义。
// 区间依据 Unicode 18.0 LineBreak.txt 的 NS 类全表 + CJ 类条件日式小假名（本实现取严格禁起行一侧），
// 另含 LB9 的 CM 类 U+3035（附着前字，不可独立起行）；U+3006/3007、U+3031-3034 属 ID，可正常起行。
const NONSTARTER_RANGES = Object.freeze([
  [0x17d6, 0x17d6], // ៗ KHMER SIGN CAMNUC PII KUUH (NS)
  [0x203c, 0x203d], // ‼‽ (NS)
  [0x2047, 0x2049], // ⁇⁈⁉ (NS)
  [0x3005, 0x3005], // 々 IDEOGRAPHIC ITERATION MARK (NS)
  [0x301c, 0x301c], // 〜 WAVE DASH (NS)
  [0x3035, 0x3035], // 〵 CM：附着前字，不独立起行
  [0x303b, 0x303c], // 〻〼 纵向重复符 / ます记号 (NS)
  [0x3041, 0x3041], [0x3043, 0x3043], [0x3045, 0x3045], [0x3047, 0x3047], [0x3049, 0x3049], // ぁぃぅぇぉ (CJ)
  [0x3063, 0x3063], // っ
  [0x3083, 0x3083], [0x3085, 0x3085], [0x3087, 0x3087], [0x308e, 0x308e], [0x3095, 0x3096], // ゃゅょゎゕゖ
  [0x309b, 0x309c], // ゛゜ 半角/全角浊点 (NS)
  [0x309d, 0x309e], // ゝゞ 平假名重复符 (NS)
  [0x30a0, 0x30a0], // ゠ KATAKANA-HIRAGANA DOUBLE HYPHEN (NS)
  [0x30a1, 0x30a1], [0x30a3, 0x30a3], [0x30a5, 0x30a5], [0x30a7, 0x30a7], [0x30a9, 0x30a9], [0x30c3, 0x30c3], // ァィゥェォッ
  [0x30e3, 0x30e3], [0x30e5, 0x30e5], [0x30e7, 0x30e7], [0x30ee, 0x30ee], // ャュョヮ
  [0x30f5, 0x30f6], // ヵヶ (CJ)
  [0x30fb, 0x30fb], // ・ 中点 (NS)
  [0x30fc, 0x30fc], // ー 长音符 (CJ)
  [0x30fd, 0x30fe], // ヽヾ (NS)
  [0x31f0, 0x31ff], // ㇰ..ㇿ 小片假名扩展 (CJ)
  [0xa015, 0xa015], // ꀕ YI SYLLABLE WU (NS)
  [0xfe13, 0xfe14], // ︓︔ 纵向冒号分号 (NS)
  [0xfe54, 0xfe55], // ﹔﹕ 小分号冒号 (NS)
  [0xff1a, 0xff1b], // ：； 全角冒号分号 (NS)
  [0xff64, 0xff65], // ､(CL 闭合标点)･(NS) 半角标点不可起行
  [0xff67, 0xff70], // ｧ..ｰ 半角小假名与长音 (CJ)
  [0xff9e, 0xff9f], // ﾞﾟ（另由 Extend 禁折，此处仅作完备）(NS)
  [0x16fe0, 0x16fe3], // 𖿠..𖿣 西夏/女书重复符、旧汉字钩形 (NS)
  [0x16ff2, 0x16ff3], // 𖿲𖿳 简/繁小简体字记号 (NS)
  [0x1b132, 0x1b132], // 𛄲 HIRAGANA LETTER SMALL KO (CJ)
  [0x1b150, 0x1b152], // 𛅐..𛅒 HIRAGANA LETTER SMALL WI/WE/WO (CJ)
  [0x1b155, 0x1b155], // 𛅕 KATAKANA LETTER SMALL KO (CJ)
  [0x1b164, 0x1b168], // 𛅤..𛅨 KATAKANA LETTER SMALL WI..ARCHAIC YE (CJ)
  [0x1f679, 0x1f67b], // 🙹..🙻 HEAVY INTERROBANG ORNAMENT (NS)
]);

function isNonstarterCodePoint(cp) {
  for (let i = 0, len = NONSTARTER_RANGES.length; i < len; i += 1) {
    const range = NONSTARTER_RANGES[i];
    const lo = range[0], hi = range[1];
    if (cp >= lo && cp <= hi) return true;
    if (cp < lo) return false;
  }
  return false;
}

function isHardBreak(cp) {
  return cp === 0x0a || cp === 0x0d || cp === 0x2028 || cp === 0x2029 || cp === 0x0b || cp === 0x0c || cp === 0x85;
}

// CSS Text 3 §4.1.1 segment-break 化简只覆盖文档语言定义的换行符（缺省仅 U+000A）：
// 其余 UAX #14 BK/NL（VT U+000B、FF U+000C、NEL U+0085）与 LS/PS 同为「硬换行」行分隔符，
// 但在 normal/nowrap/pre-line 下属可折叠空白——折叠为空格并参与 wordSpacing。
// U+000C 的折叠须先于 \f 正则的统一换行发生在 normalizeWhiteSpaceText 内（见该函数），
// 否则 pre-line 逐段正则会把 FF 与空格混为同类、误加 wordSpacing。
function isCollapsibleHardBreak(cp) {
  return cp === 0x0b || cp === 0x0c || cp === 0x85;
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

function compileEnumLookup(enumObj, namesMap, fallback) {
  const byNumber = new Map();
  for (const [k, v] of Object.entries(enumObj)) byNumber.set(v, namesMap[k] || fallback);
  const byString = new Map();
  for (const [k, v] of Object.entries(namesMap)) {
    byString.set(k.toLowerCase().replace(/_/g, '-'), v);
    byString.set(v.toLowerCase(), v);
  }
  return { byNumber, byString, fallback };
}

const WHITE_SPACE_LOOKUP = compileEnumLookup(WHITE_SPACE, WHITE_SPACE_NAMES, 'normal');
const TEXT_ALIGN_LOOKUP = compileEnumLookup(TEXT_ALIGN, TEXT_ALIGN_NAMES, 'left');
const TEXT_TRANSFORM_LOOKUP = compileEnumLookup(TEXT_TRANSFORM, TEXT_TRANSFORM_NAMES, 'none');

function normalizeEnum(value, lookup) {
  if (typeof value === 'number' && Number.isInteger(value)) {
    const mapped = lookup.byNumber.get(value);
    return mapped !== undefined ? mapped : lookup.fallback;
  }
  if (typeof value === 'string') {
    const direct = lookup.byString.get(value);
    if (direct !== undefined) return direct;
    const s = value.trim().toLowerCase();
    if (s === 'pre-wrap' || s === 'prewrap' || s === 'pre_wrap') return 'pre-wrap';
    if (s === 'pre-line' || s === 'preline' || s === 'pre_line') return 'pre-line';
    const mapped = lookup.byString.get(s);
    return mapped !== undefined ? mapped : lookup.fallback;
  }
  return lookup.fallback;
}

function isValidPxNumber(n, allowNegative) {
  return Number.isFinite(n) && (allowNegative || n >= 0);
}

function parsePxNumber(value, fontSizePx, fallback, allowMultiplier = false, allowNegative = false) {
  if (value === undefined || value === null || value === '' || value === 'normal') return fallback;
  if (typeof value === 'number') {
    if (!isValidPxNumber(value, allowNegative)) return fallback;
    if (allowMultiplier && value > 0 && value < 4) return value * fontSizePx;
    return value;
  }
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (!s || s === 'normal') return fallback;
    if (s.endsWith('px')) {
      const n = Number.parseFloat(s.slice(0, -2));
      return isValidPxNumber(n, allowNegative) ? n : fallback;
    }
    if (s.endsWith('rem')) {
      const n = Number.parseFloat(s.slice(0, -3));
      return isValidPxNumber(n, allowNegative) ? n * 16 : fallback;
    }
    if (s.endsWith('em')) {
      const n = Number.parseFloat(s.slice(0, -2));
      return isValidPxNumber(n, allowNegative) ? n * fontSizePx : fallback;
    }
    if (s.endsWith('%')) {
      const n = Number.parseFloat(s.slice(0, -1));
      return isValidPxNumber(n, allowNegative) ? (n / 100) * fontSizePx : fallback;
    }
    const n = Number(s);
    if (isValidPxNumber(n, allowNegative)) {
      if (allowMultiplier && n > 0 && n < 4) return n * fontSizePx;
      return n;
    }
  }
  return fallback;
}

function computeTextTransform(text, mode) {
  if (mode === 'uppercase') return text.toUpperCase();
  if (mode === 'lowercase') return text.toLowerCase();
  if (mode === 'capitalize') {
    let out = '';
    let atWordStart = true;
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      // 字素簇内部延伸符（组合记号 / 变体选择符 / ZWJ / emoji 修饰等）不结束当前词：
      // 否则 "a\u0301b" 会被拆词误大写为 "A\u0301B" 而非 "A\u0301b"。
      if (isGraphemeExtend(cp)) {
        out += ch;
        continue;
      }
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

export function applyTextTransform(text, textTransform) {
  const mode = normalizeEnum(textTransform, TEXT_TRANSFORM_LOOKUP);
  if (mode === 'none') return text;
  if (typeof text !== 'string' || text.length > SHORT_TEXT_CACHE_MAX_LENGTH) {
    return computeTextTransform(text, mode);
  }
  const key = `${mode}\u0000${text}`;
  const cached = textTransformShortCache.get(key);
  if (cached !== undefined) {
    textTransformShortCache.delete(key);
    textTransformShortCache.set(key, cached);
    return cached;
  }
  const computed = computeTextTransform(text, mode);
  setShortTextCacheEntry(textTransformShortCache, 0, key, computed, text.length);
  return computed;
}

function whiteSpaceRewriteNeeded(str, mode) {
  if (mode === 'pre' || mode === 'pre-wrap') return str.indexOf('\r') !== -1;
  const keepNewline = mode === 'pre-line';
  let prevSpace = false;
  for (let i = 0, len = str.length; i < len; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x20) {
      if (code === 0x20) {
        if (prevSpace) return true;
        prevSpace = true;
      } else {
        if (code === 0x0d || code === 0x09 || code === 0x0b || code === 0x0c || (code === 0x0a && !keepNewline)) return true;
        prevSpace = false;
      }
    } else {
      if (code === 0x85) return true;
      prevSpace = false;
    }
  }
  return false;
}

function computeNormalizedWhiteSpace(str, mode) {
  if (!whiteSpaceRewriteNeeded(str, mode)) return str;
  const unified = str.replace(/\r\n?/g, '\n');
  if (mode === 'pre' || mode === 'pre-wrap') return unified;
  // 可折叠 BK/NL（VT/FF/NEL）在折叠模式下先化简为空格字符，再统一处理：
  // pre-line 逐段正则只把 [ \t] 折叠成一个空格（不再吞 FF/VT/NEL 并合并为同一空格步进），
  // normal/nowrap 全局折叠正则亦把它们并入同一空白段（折叠成一个空格）。
  const folded = unified.replace(/[\u000b\u000c\u0085]+/g, ' ');
  if (mode === 'pre-line') {
    return folded
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' '))
      .join('\n');
  }
  return folded.replace(/[\t\n ]+/g, ' ');
}

function normalizeWhiteSpaceText(rawText, mode) {
  if (typeof rawText !== 'string') {
    const str = rawText == null ? '' : String(rawText);
    return computeNormalizedWhiteSpace(str, mode);
  }
  if (rawText.length > SHORT_TEXT_CACHE_MAX_LENGTH) {
    return computeNormalizedWhiteSpace(rawText, mode);
  }
  if (!whiteSpaceRewriteNeeded(rawText, mode)) return rawText;
  const key = `${mode}\u0000${rawText}`;
  const cached = whiteSpaceShortCache.get(key);
  if (cached !== undefined) {
    if (key !== whiteSpaceShortCacheLastKey) {
      whiteSpaceShortCache.delete(key);
      whiteSpaceShortCache.set(key, cached);
      whiteSpaceShortCacheLastKey = key;
    }
    return cached;
  }
  const computed = computeNormalizedWhiteSpace(rawText, mode);
  setShortTextCacheEntry(whiteSpaceShortCache, 1, key, computed, rawText.length);
  whiteSpaceShortCacheLastKey = key;
  return computed;
}

// Persistent, bounded structural line-break plan cache (keyed by the
// whitespace-normalized text + whether spaces are preserved). Everything the
// plan holds is a pure function of those two inputs — item kinds/code points,
// grapheme cluster boundaries (UAX #29), CSS letter-spacing cluster tails,
// line-break opportunities (canBreakAtBoundary), and the O(1) lookahead tables
// for line-start/line-end prohibition — so repeated layoutText calls for the
// same string (per-frame UI labels, counters, HUD text) skip tokenization,
// both grapheme-tracker passes, and the boundary/table preprocessing while
// per-call font metrics, kerning, spacing, tab stops and tabular-nums still
// come from the live reader. Advances are never part of the plan.
const ITEM_PLAN_CACHE_LIMIT = 64;
const ITEM_PLAN_MAX_TEXT_LENGTH = 65536;
const ITEM_PLAN_CACHE_CHAR_BUDGET = 262144;
const itemPlanCaches = [new Map(), new Map()]; // [0] trim-edge modes, [1] pre/pre-wrap
const itemPlanCacheChars = [0, 0];
const itemPlanLastKeys = [null, null];
const itemPlanLastValues = [undefined, undefined];

// Bounded caches for pure short-text preprocessing (applyTextTransform and
// normalizeWhiteSpaceText). Both are deterministic functions of (text, mode)
// only — no font, size, provider metric or layout option enters the result —
// so repeated UI labels skip the regex/case pipeline without any cross-font
// pollution risk. Bounded by entry count, per-text length and retained chars.
const SHORT_TEXT_CACHE_LIMIT = 8192;
const SHORT_TEXT_CACHE_MAX_LENGTH = 512;
const SHORT_TEXT_CACHE_CHAR_BUDGET = 262144;
const textTransformShortCache = new Map();
const whiteSpaceShortCache = new Map();
let whiteSpaceShortCacheLastKey = null;
const shortTextCacheChars = [0, 0];

function setShortTextCacheEntry(cache, slot, key, value, textLength) {
  if (textLength > SHORT_TEXT_CACHE_MAX_LENGTH) return;
  let chars = shortTextCacheChars[slot];
  const existing = cache.get(key);
  if (existing !== undefined) {
    chars -= key.length;
    cache.delete(key);
  }
  while (cache.size > 0 && (cache.size >= SHORT_TEXT_CACHE_LIMIT || chars + key.length > SHORT_TEXT_CACHE_CHAR_BUDGET)) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
    chars -= oldestKey.length;
  }
  cache.set(key, value);
  shortTextCacheChars[slot] = chars + key.length;
}

// Bounded cross-pass memo of text-layout kernel OUTPUTS (measure / break
// opportunities). A miss calls the exact same wasm export; a hit returns a
// fresh copy of the cached kernel result, so caller mutations cannot poison
// the cache. Keyed by the full normalized argument set (font identity, text,
// and every option staged into the kernel call).
const KERNEL_MEMO_CACHE_LIMIT = 4096;
const KERNEL_MEMO_MAX_TEXT_LENGTH = 4096;
const KERNEL_MEMO_CACHE_CHAR_BUDGET = 262144;
const kernelMemoResets = new Set();
const kernelMemoCaches = new Set();
const F32_MEMO_VIEW = new DataView(new ArrayBuffer(4));

function f32MemoBits(value) {
  F32_MEMO_VIEW.setFloat32(0, value, true);
  return F32_MEMO_VIEW.getInt32(0, true);
}

function createKernelMemoCache() {
  const cache = new Map();
  const NO_KEY = {};
  let lastKey = NO_KEY;
  let chars = 0;
  const reset = () => {
    cache.clear();
    chars = 0;
    lastKey = NO_KEY;
  };
  kernelMemoResets.add(reset);
  const handle = {
    get(key) {
      const entry = cache.get(key);
      if (entry === undefined) return undefined;
      if (key !== lastKey) {
        cache.delete(key);
        cache.set(key, entry);
        lastKey = key;
      }
      return entry.value;
    },
    set(key, value, textLength) {
      const length = Number.isFinite(textLength) && textLength > 0 ? Math.floor(textLength) : 0;
      if (length > KERNEL_MEMO_CACHE_CHAR_BUDGET) return;
      const existing = cache.get(key);
      if (existing !== undefined) {
        chars -= existing.chars;
        cache.delete(key);
      }
      while (cache.size > 0 && (cache.size >= KERNEL_MEMO_CACHE_LIMIT || chars + length > KERNEL_MEMO_CACHE_CHAR_BUDGET)) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = cache.get(oldestKey);
        cache.delete(oldestKey);
        if (oldestKey === lastKey) lastKey = NO_KEY;
        chars -= oldest.chars;
      }
      cache.set(key, { value, chars: length });
      lastKey = key;
      chars += length;
    },
    reset,
    unregister() {
      kernelMemoResets.delete(reset);
      kernelMemoCaches.delete(handle);
      reset();
    },
    get size() {
      return cache.size;
    },
    get chars() {
      return chars;
    },
  };
  kernelMemoCaches.add(handle);
  return handle;
}

function cloneKernelMeasureResult(result) {
  return {
    advances: result.advances.slice(),
    ascent: result.ascent,
    descent: result.descent,
    normalLineHeight: result.normalLineHeight,
    lineAscent: result.lineAscent,
    lineBoxHeight: result.lineBoxHeight,
    xHeight: result.xHeight,
  };
}

const MEASURE_KEY_BUFFER = new ArrayBuffer(40);
const measureKeyI32 = new Int32Array(MEASURE_KEY_BUFFER);
const measureKeyF32 = new Float32Array(MEASURE_KEY_BUFFER);
const measureKeyU16 = new Uint16Array(MEASURE_KEY_BUFFER);
const measureKeyTabF64 = new Float64Array(1);
const measureKeyTabU16 = new Uint16Array(measureKeyTabF64.buffer);

// Bounded memo of layoutText's pure wrapping core: the raw per-line ranges +
// glyph geometry (advances, relative x, line text) and the fallback runs.
// Cached entries are frozen pure data with no mutable drawing fields; every
// layoutText call maps them onto fresh line/glyph/run objects, so caller
// mutations can never poison later calls. The key covers the full text, every
// wrapping parameter (font face, spacing, whiteSpace, maxWidth, lineHeight,
// kerning, tab stops, tabular-nums, locale/direction) and the live metrics
// provider identity/version/metrics fingerprint, so any input change
// recomputes from scratch.
const LAYOUT_WRAP_MEMO_LIMIT = 512;
const LAYOUT_WRAP_MEMO_MAX_TEXT_LENGTH = 4096;
const LAYOUT_WRAP_MEMO_CHAR_BUDGET = 262144;
const layoutWrapMemo = new Map();
let layoutWrapMemoChars = 0;
const metricsProviderMemoIds = new WeakMap();
let nextMetricsProviderMemoId = 1;

function metricsProviderMemoId(provider) {
  if (!provider || (typeof provider !== 'object' && typeof provider !== 'function')) return 0;
  let id = metricsProviderMemoIds.get(provider);
  if (id === undefined) {
    id = nextMetricsProviderMemoId;
    nextMetricsProviderMemoId += 1;
    metricsProviderMemoIds.set(provider, id);
  }
  return id;
}

const METRICS_PROVIDER_VERSION_KEYS = ['version', 'revision', 'generation', 'epoch'];
const WRAP_KEY_FLOAT64_COUNT = 11;
const WRAP_KEY_BINARY_BUFFER = new ArrayBuffer(WRAP_KEY_FLOAT64_COUNT * 8);
const wrapKeyFloat64View = new Float64Array(WRAP_KEY_BINARY_BUFFER);
const wrapKeyUint16View = new Uint16Array(WRAP_KEY_BINARY_BUFFER);
const WRAP_KEY_FLAG_BASE = 0xE000;
const stringFromCharCode = String.fromCharCode;

// Fixed tags aligned 1:1 with FACE_PASSTHROUGH_KEYS: each slot emits its tag iff
// face[FACE_PASSTHROUGH_KEYS[i]] !== undefined, so absent vs present values are
// distinguishable and the slot order is fixed.
const WRAP_FACE_EXTRA_TAGS = Object.freeze([
  'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J',
  'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T',
]);

function appendProviderVersionToken(out, provider) {
  for (let ki = 0; ki < METRICS_PROVIDER_VERSION_KEYS.length; ki += 1) {
    let raw;
    try {
      raw = provider[METRICS_PROVIDER_VERSION_KEYS[ki]];
    } catch (_versionReadError) {
      continue;
    }
    if (typeof raw === 'number' && Number.isFinite(raw)) out += 'n' + ki + ':' + raw + ';';
    else if (typeof raw === 'string' && raw.length <= 64) out += 's' + ki + ':' + raw.length + ':' + raw + ';';
  }
  return out + '|';
}

// Self-delimiting, prefix-free value encoding for rare non-primitive face
// passthrough values (font arrays such as familyList / fontVariantNumeric,
// small feature/variation settings bags) and non-string family / locale /
// direction values:
//   'z' null, 'u' undefined, 'b1'/'b0' boolean,
//   'd' + number + ';' (';' never occurs in String(number)), 'i' + bigint + ';',
//   's' + utf16Length + ':' + string (exact code-unit length skips any chars),
//   'a' + count + '[' + elements + ']' / 'o' + count + '{' + (E(key)+E(value))* + '}'.
// Primitive strings never allocate arrays, Sets or intermediate parts arrays.
// Returns null for values that cannot be encoded exactly (functions, symbols,
// cycles, depth > 4) so the caller skips memoization instead of caching a weak key.
function encodeMemoValue(value, depth, ancestors) {
  if (value === null) return 'z';
  const type = typeof value;
  if (type === 'string') return 's' + value.length + ':' + value;
  if (type === 'number') return 'd' + (Object.is(value, -0) ? '-0' : String(value)) + ';';
  if (type === 'undefined') return 'u';
  if (type === 'boolean') return value ? 'b1' : 'b0';
  if (type === 'bigint') return 'i' + value.toString() + ';';
  if (type !== 'object' || depth > 4) return null;
  if (ancestors !== null) {
    for (let i = 0; i < ancestors.length; i += 1) {
      if (ancestors[i] === value) return null;
    }
  }
  const nextAncestors = ancestors === null ? [value] : ancestors.concat(value);
  try {
    if (Array.isArray(value)) {
      const n = value.length;
      let out = 'a' + n + '[';
      for (let i = 0; i < n; i += 1) {
        const part = encodeMemoValue(value[i], depth + 1, nextAncestors);
        if (part === null) return null;
        out += part;
      }
      return out + ']';
    }
    const keys = Object.keys(value).sort();
    let out = 'o' + keys.length + '{';
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      const encodedValue = encodeMemoValue(value[k], depth + 1, nextAncestors);
      if (encodedValue === null) return null;
      out += 's' + k.length + ':' + k + encodedValue;
    }
    return out + '}';
  } catch (_serializeError) {
    return null;
  }
}

function encodeMemoField(value) {
  if (typeof value === 'string') return 's' + value.length + ':' + value;
  return encodeMemoValue(value, 0, null);
}

function buildLayoutWrapFaceExtraKey(face) {
  let extra = '';
  for (let i = 0; i < FACE_PASSTHROUGH_KEYS.length; i += 1) {
    const value = face[FACE_PASSTHROUGH_KEYS[i]];
    if (value === undefined) continue;
    const encoded = encodeMemoField(value);
    if (encoded === null) return null;
    extra += WRAP_FACE_EXTRA_TAGS[i] + encoded;
  }
  return extra;
}

// Fast single-pass key for layoutText's wrap memo:
//  - The 10 wrapping/line-box/metric numbers + weight are packed as exact IEEE-754
//    binary64 words into a fixed 45-UTF16-unit header (no String(number) calls;
//    distinguishes -0/+0, Infinity and NaN markers; fixed width so zero delimiter
//    ambiguity) plus a trailing private-use flag code unit packing the 6 booleans.
//  - Strings are length-prefixed (`len:value`) and concatenated as O(1) V8 cons
//    strings with zero per-field object wrappers and zero part-array allocation
//    (V8 flattens once inside Map.get / Map.set).
//  - reader.face's 7 makeMetricReader fields collapse losslessly: fontFamily ===
//    family and sizePx === fontSizePx === fontSize (fontSizePx is in the numeric
//    header); family, style (and non-number weight fallback) + the 20 optional
//    FACE_PASSTHROUGH_KEYS entries carry fixed-order tags.
//  - rawInputText + textTransform + whiteSpace already determine visualFullText
//    and normalized deterministically, so those two derived strings do not need
//    to be serialized into the key.
function buildLayoutWrapMemoKey(
  provider,
  reader,
  rawInputText,
  textTransform,
  whiteSpace,
  textAlign,
  fontSizePx,
  letterSpacing,
  wordSpacing,
  lineHeightPx,
  maxWidth,
  canWrap,
  preserveSpaces,
  includeKerning,
  tabStops,
  tabSizePx,
  tabularNumeric,
  hasFontIdResolver,
  localeKey,
  directionKey,
) {
  const providerId = metricsProviderMemoId(provider);
  if (providerId === 0) return null;

  const face = reader.face;
  const familyEncoded = encodeMemoField(face.family);
  if (familyEncoded === null) return null;
  const styleEncoded = encodeMemoField(face.style);
  if (styleEncoded === null) return null;
  const hasNumericWeight = typeof face.weight === 'number';
  const weightPart = hasNumericWeight ? '' : encodeMemoValue(face.weight, 0, null);
  if (weightPart === null) return null;
  const faceExtra = buildLayoutWrapFaceExtraKey(face);
  if (faceExtra === null) return null;
  const locPart = localeKey === undefined ? 'u' : encodeMemoField(localeKey);
  if (locPart === null) return null;
  const dirPart = directionKey === undefined ? 'u' : encodeMemoField(directionKey);
  if (dirPart === null) return null;
  const versionToken = appendProviderVersionToken('', provider);

  // Write the shared scratch buffer only after all value encoders / provider
  // getters have run, then immediately copy the words into immutable strings via
  // String.fromCharCode (which never invokes user JS), so reentrant layoutText
  // calls from getters cannot observe half-written header state.
  wrapKeyFloat64View[0] = reader.ascentPx;
  wrapKeyFloat64View[1] = reader.descentPx;
  wrapKeyFloat64View[2] = reader.lineGapPx;
  wrapKeyFloat64View[3] = reader.naturalLineHeightPx;
  wrapKeyFloat64View[4] = fontSizePx;
  wrapKeyFloat64View[5] = letterSpacing;
  wrapKeyFloat64View[6] = wordSpacing;
  wrapKeyFloat64View[7] = lineHeightPx;
  wrapKeyFloat64View[8] = maxWidth;
  wrapKeyFloat64View[9] = tabSizePx;
  wrapKeyFloat64View[10] = hasNumericWeight ? face.weight : NaN;

  const flags = WRAP_KEY_FLAG_BASE
    | (canWrap ? 1 : 0)
    | (preserveSpaces ? 2 : 0)
    | (includeKerning ? 4 : 0)
    | (tabStops ? 8 : 0)
    | (tabularNumeric ? 16 : 0)
    | (hasFontIdResolver ? 32 : 0);

  const numericHeader = stringFromCharCode(
    wrapKeyUint16View[0], wrapKeyUint16View[1], wrapKeyUint16View[2], wrapKeyUint16View[3],
    wrapKeyUint16View[4], wrapKeyUint16View[5], wrapKeyUint16View[6], wrapKeyUint16View[7],
    wrapKeyUint16View[8], wrapKeyUint16View[9], wrapKeyUint16View[10], wrapKeyUint16View[11],
    wrapKeyUint16View[12], wrapKeyUint16View[13], wrapKeyUint16View[14], wrapKeyUint16View[15],
    wrapKeyUint16View[16], wrapKeyUint16View[17], wrapKeyUint16View[18], wrapKeyUint16View[19],
    wrapKeyUint16View[20], wrapKeyUint16View[21], wrapKeyUint16View[22], wrapKeyUint16View[23],
    wrapKeyUint16View[24], wrapKeyUint16View[25], wrapKeyUint16View[26], wrapKeyUint16View[27],
    wrapKeyUint16View[28], wrapKeyUint16View[29], wrapKeyUint16View[30], wrapKeyUint16View[31],
    wrapKeyUint16View[32], wrapKeyUint16View[33], wrapKeyUint16View[34], wrapKeyUint16View[35],
    wrapKeyUint16View[36], wrapKeyUint16View[37], wrapKeyUint16View[38], wrapKeyUint16View[39],
    wrapKeyUint16View[40], wrapKeyUint16View[41], wrapKeyUint16View[42], wrapKeyUint16View[43],
    flags,
  );

  let key = numericHeader
    + versionToken
    + providerId + ',' + familyEncoded + styleEncoded + weightPart + faceExtra
    + rawInputText.length + ':' + rawInputText;
  key += textTransform.length + ':' + textTransform
    + whiteSpace.length + ':' + whiteSpace
    + textAlign.length + ':' + textAlign
    + locPart + dirPart;
  return key;
}

let layoutWrapMemoLastKey = null;
let layoutWrapMemoLastEntry;

function getLayoutWrapMemo(key) {
  if (key === layoutWrapMemoLastKey && layoutWrapMemoLastEntry !== undefined) {
    return layoutWrapMemoLastEntry;
  }
  const entry = layoutWrapMemo.get(key);
  if (entry === undefined) return undefined;
  if (key !== layoutWrapMemoLastKey) {
    layoutWrapMemo.delete(key);
    layoutWrapMemo.set(key, entry);
    layoutWrapMemoLastKey = key;
  }
  layoutWrapMemoLastEntry = entry;
  return entry;
}

function freezeRawLines(rawLines) {
  for (let li = 0; li < rawLines.length; li += 1) {
    const line = rawLines[li];
    const glyphs = line.glyphs;
    for (let gi = 0; gi < glyphs.length; gi += 1) Object.freeze(glyphs[gi]);
    Object.freeze(glyphs);
    Object.freeze(line);
  }
  return Object.freeze(rawLines);
}

function cloneFallbackRuns(runs) {
  const out = new Array(runs.length);
  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i];
    out[i] = {
      text: run.text,
      start: run.start,
      end: run.end,
      codePoints: run.codePoints.slice(),
      fontId: run.fontId,
      runIndex: run.runIndex,
    };
  }
  return out;
}

function freezeFallbackRuns(runs) {
  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i];
    Object.freeze(run.codePoints);
    Object.freeze(run);
  }
  return Object.freeze(runs);
}

function setLayoutWrapMemo(key, rawLines, fallbackRuns, textLength) {
  const length = Number.isFinite(textLength) && textLength > 0 ? Math.floor(textLength) : 0;
  if (length > LAYOUT_WRAP_MEMO_CHAR_BUDGET) return;
  const existing = layoutWrapMemo.get(key);
  if (existing !== undefined) {
    layoutWrapMemoChars -= existing.chars;
    layoutWrapMemo.delete(key);
  }
  while (layoutWrapMemo.size > 0
    && (layoutWrapMemo.size >= LAYOUT_WRAP_MEMO_LIMIT || layoutWrapMemoChars + length > LAYOUT_WRAP_MEMO_CHAR_BUDGET)) {
    const oldestKey = layoutWrapMemo.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = layoutWrapMemo.get(oldestKey);
    layoutWrapMemo.delete(oldestKey);
    if (oldestKey === layoutWrapMemoLastKey) {
      layoutWrapMemoLastKey = null;
      layoutWrapMemoLastEntry = undefined;
    }
    layoutWrapMemoChars -= oldest.chars;
  }
  const entry = {
    rawLines: freezeRawLines(rawLines),
    fallbackRuns: fallbackRuns === undefined ? undefined : freezeFallbackRuns(cloneFallbackRuns(fallbackRuns)),
    chars: length,
  };
  layoutWrapMemo.set(key, entry);
  layoutWrapMemoLastKey = key;
  layoutWrapMemoLastEntry = entry;
  layoutWrapMemoChars += length;
}

/**
 * Drop every bounded memo cache in this module: the structural item-plan
 * caches, the layoutText wrapping core memo and every live text-layout kernel
 * facade's measure / breakOpportunities output memo.
 */
export function clearTextLayoutMemoCaches() {
  for (let slot = 0; slot < itemPlanCaches.length; slot += 1) {
    itemPlanCaches[slot].clear();
    itemPlanCacheChars[slot] = 0;
    itemPlanLastKeys[slot] = null;
    itemPlanLastValues[slot] = undefined;
  }
  layoutWrapMemo.clear();
  layoutWrapMemoChars = 0;
  layoutWrapMemoLastKey = null;
  layoutWrapMemoLastEntry = undefined;
  textTransformShortCache.clear();
  whiteSpaceShortCache.clear();
  whiteSpaceShortCacheLastKey = null;
  shortTextCacheChars[0] = 0;
  shortTextCacheChars[1] = 0;
  for (const reset of kernelMemoResets) reset();
}

/**
 * Diagnostics for the bounded text-layout memo caches: live facade reset hooks
 * and cache handles (must return to zero once every facade is disposed) plus
 * the item-plan and layoutText wrapping-core char accounting.
 */
export function getTextLayoutMemoCacheStats() {
  return {
    kernelResets: kernelMemoResets.size,
    kernelCaches: kernelMemoCaches.size,
    itemPlanChars: itemPlanCacheChars[0] + itemPlanCacheChars[1],
    wrapPlanEntries: layoutWrapMemo.size,
    wrapPlanChars: layoutWrapMemoChars,
  };
}
const SAME_CLUSTER_DESC = { value: undefined, enumerable: false, writable: false, configurable: false };

function computeItemPlan(normalizedText, preserveSpaces) {
  const str = normalizedText;
  const maxLen = str.length;
  const kindTmp = new Uint8Array(maxLen);
  const cpTmp = new Int32Array(maxLen);
  const charTmp = new Array(maxLen);
  const hiddenTmp = new Uint8Array(maxLen);
  const wordSepTmp = new Uint8Array(maxLen);
  let n = 0;
  for (let i = 0; i < maxLen;) {
    const codeUnit = str.charCodeAt(i);
    const cp = codeUnit >= 0xd800 && codeUnit <= 0xdbff ? str.codePointAt(i) : codeUnit;
    const chLen = cp > 0xffff ? 2 : 1;
    const ch = str.slice(i, i + chLen);
    i += chLen;
    if (isHardBreak(cp) && (preserveSpaces || !isCollapsibleHardBreak(cp))) {
      kindTmp[n] = 2; cpTmp[n] = cp; charTmp[n] = ch; hiddenTmp[n] = 0; wordSepTmp[n] = 0; n += 1;
    } else if (cp === 0x20 || (cp === 0x09 && !preserveSpaces)) {
      kindTmp[n] = 1; cpTmp[n] = 0x20; charTmp[n] = ' '; hiddenTmp[n] = 0; wordSepTmp[n] = 0; n += 1;
    } else if (isZeroWidthFormatGlyph(cp)) {
      kindTmp[n] = 0; cpTmp[n] = cp; charTmp[n] = ch; hiddenTmp[n] = 1; wordSepTmp[n] = 0; n += 1;
    } else {
      kindTmp[n] = 0; cpTmp[n] = cp; charTmp[n] = ch; hiddenTmp[n] = 0; wordSepTmp[n] = isWordSeparatorExtra(cp) ? 1 : 0; n += 1;
    }
  }
  const kind = n === maxLen ? kindTmp : kindTmp.subarray(0, n);
  const cpArr = n === maxLen ? cpTmp : cpTmp.subarray(0, n);
  const hidden = n === maxLen ? hiddenTmp : hiddenTmp.subarray(0, n);
  const wordSep = n === maxLen ? wordSepTmp : wordSepTmp.subarray(0, n);
  charTmp.length = n;
  const chars = charTmp;

  // UAX #29 扩展字素簇分簇 + CSS Text 3 §7.2「letter-spacing 忽略不可见 Cf 格式字符（视同不存在）」：
  // 先在非 Cf 忽略字符序列上跑 tracker 得到簇归属（isClusterTail），则 A\u200B\u0301 与 A\u0301 同为单簇、
  // A\u200BB 与 AB 同为两簇；letterSpacing 加在该簇最后一个可见字符上（即原顺序中簇内最后一个非忽略 item）。
  const sameCluster = new Uint8Array(n > 0 ? n - 1 : 0);
  const adjTracker = createGraphemeTracker();
  const visTracker = createGraphemeTracker();
  const spacingAfter = new Uint8Array(n);
  const ignored = new Uint8Array(n);
  let adjPrevCp = -1;
  let visPrevCp = -1;
  let lastVis = -1;
  for (let i = 0; i < n; i += 1) {
    if (kind[i] === 2) {
      adjPrevCp = -1;
      visPrevCp = -1;
      if (lastVis >= 0) spacingAfter[lastVis] = 1;
      lastVis = -1;
      continue;
    }
    const cpi = cpArr[i];
    const adjSame = adjTracker(cpi);
    if (i > 0) sameCluster[i - 1] = (adjPrevCp >= 0 && adjSame && kind[i - 1] !== 2) ? 1 : 0;
    adjPrevCp = cpi;
    if (hidden[i] === 1 || isLetterSpacingIgnoredFormat(cpi)) {
      ignored[i] = 1;
      continue;
    }
    const visJoined = visTracker(cpi);
    const isJoin = visPrevCp >= 0 && visJoined;
    visPrevCp = cpi;
    if (lastVis >= 0 && !isJoin) spacingAfter[lastVis] = 1;
    lastVis = i;
  }
  if (lastVis >= 0) spacingAfter[lastVis] = 1;

  // Boundary/tables read the typed columns directly (kind/cp/hidden); no
  // per-item structural object view is materialized.
  // 行尾禁则回退的 O(1) 查表（与 start 无关，按硬换行分段重置）：
  // - safeEndBefore[k]：trim 模式下 [段首, k) 内最后一个非空白非行尾禁则字符之后的索引；
  // - prevNonSpaceBefore[k] / openingClusterStart[j]：pre-wrap 跳过保留空白后的有效末字符，
  //   以及由空白分隔的连续开括号簇的首个开括号索引（整簇一起拉到下一行，不在簇内回退到行首重扫）。
  // 断点候选 i 只在完整字素簇边界产生（canBreakAtBoundary 先过 !sameCluster[i]），
  // 因此 items[k].cp 已是簇首/簇尾字符（组合记号不会单独落在行尾或成为禁则判断对象）。
  const safeEndBefore = new Int32Array(n + 1);
  const prevNonSpaceBefore = new Int32Array(n + 1);
  const openingClusterStart = new Int32Array(n);
  {
    let lastSafe = -1;
    let lastNonSpace = -1;
    let lastClusterStart = -1;
    for (let k = 0; k < n; k += 1) {
      safeEndBefore[k] = lastSafe + 1;
      prevNonSpaceBefore[k] = lastNonSpace;
      if (kind[k] === 2) {
        lastSafe = -1;
        lastNonSpace = -1;
        lastClusterStart = -1;
        continue;
      }
      if (kind[k] === 1 || cpArr[k] === 0x09) continue;
      if (!isProhibitLineEnd(cpArr[k])) {
        lastSafe = k;
        lastNonSpace = k;
        lastClusterStart = -1;
        continue;
      }
      openingClusterStart[k] = (lastNonSpace >= 0 && isProhibitLineEnd(cpArr[lastNonSpace]) && lastClusterStart >= 0)
        ? lastClusterStart
        : k;
      lastClusterStart = openingClusterStart[k];
      lastNonSpace = k;
    }
    safeEndBefore[n] = lastSafe + 1;
    prevNonSpaceBefore[n] = lastNonSpace;
  }

  // 空白断点 O(1) 查表：nextNonSpaceFrom[k] = 从 k 起（含 k）跳过连续 space / 制表符后的首个非空白 item 索引，
  // 无则 n；硬换行不是空白 item，所以扫描在硬换行处自然停止（与逐候选前向扫描语义一致）。
  const nextNonSpaceFrom = new Int32Array(n + 1);
  nextNonSpaceFrom[n] = n;
  for (let k = n - 1; k >= 0; k -= 1) {
    nextNonSpaceFrom[k] = (kind[k] === 1 || cpArr[k] === 0x09) ? nextNonSpaceFrom[k + 1] : k;
  }

  // 每个边界 i 的软折行机会：与字体度量无关（只依赖码点/簇/空白模式），可随 plan 复用。
  const breakTables = { sameCluster, nextNonSpaceFrom, prevNonSpaceBefore };
  const breakable = new Uint8Array(n > 0 ? n - 1 : 0);
  for (let i = 0; i < n - 1; i += 1) {
    breakable[i] = canBreakAtBoundary(kind, cpArr, hidden, i, preserveSpaces, breakTables) ? 1 : 0;
  }

  return {
    n,
    kind,
    cp: cpArr,
    char: chars,
    hidden,
    wordSep,
    ignored,
    spacingAfter,
    sameCluster,
    safeEndBefore,
    prevNonSpaceBefore,
    openingClusterStart,
    nextNonSpaceFrom,
    breakable,
  };
}

function getItemPlan(normalizedText, preserveSpaces) {
  const slot = preserveSpaces ? 1 : 0;
  if (itemPlanLastKeys[slot] === normalizedText && itemPlanLastValues[slot] !== undefined) {
    return itemPlanLastValues[slot];
  }
  const cache = itemPlanCaches[slot];
  const cached = cache.get(normalizedText);
  if (cached !== undefined) {
    cache.delete(normalizedText);
    cache.set(normalizedText, cached);
    itemPlanLastKeys[slot] = normalizedText;
    itemPlanLastValues[slot] = cached;
    return cached;
  }
  const plan = computeItemPlan(normalizedText, preserveSpaces);
  const len = normalizedText.length;
  if (len <= ITEM_PLAN_MAX_TEXT_LENGTH && len <= ITEM_PLAN_CACHE_CHAR_BUDGET) {
    let chars = itemPlanCacheChars[slot];
    while (cache.size > 0 && (cache.size >= ITEM_PLAN_CACHE_LIMIT || chars + len > ITEM_PLAN_CACHE_CHAR_BUDGET)) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
      if (itemPlanLastKeys[slot] === oldest) {
        itemPlanLastKeys[slot] = null;
        itemPlanLastValues[slot] = undefined;
      }
      chars -= oldest.length;
    }
    cache.set(normalizedText, plan);
    itemPlanLastKeys[slot] = normalizedText;
    itemPlanLastValues[slot] = plan;
    itemPlanCacheChars[slot] = chars + len;
  }
  return plan;
}

/**
 * 由结构 plan 构建每轮排版的可变 item（advance/kern/fontId 依赖本次 reader）：
 * - hard-break：硬换行（\n \r \u2028 \u2029），不占字形；VT/FF/NEL（U+000B/000C/0085）仅在 pre/pre-wrap 下为硬换行，
 *   normal/nowrap/pre-line 下按 CSS Text 3 §4.1.1 化简为空格参与折叠（见 normalizeWhiteSpaceText）；
 * - space：U+0020 空格 item（normal/nowrap/pre-line 下是可折叠空格；pre/pre-wrap 下保留空格，但制表符按字符原样保留）；
 * - char：普通字符（pre/pre-wrap 下制表符也是 char；U+00A0 等额外词分隔符也走 char，不裁行尾但叠加 wordSpacing）。
 * 步进统一为 baseAdvance + kern + (spacingAfter ? letterSpacing : 0) + (isWordSeparator ? wordSpacing : 0)；
 * 保留制表符（pre/pre-wrap 的 \t char item）在 tabStops 启用时不取 provider advance：baseAdvance 置
 * undefined 待行内重排，重排按行内 pen 位置展开到下一个制表位（见 resolveTabAdvances）。
 */
function buildItems(plan, reader, letterSpacing, wordSpacing, kerning, preserveSpaces, tabStops, tabularNumeric) {
  const n = plan.n;
  const kind = plan.kind;
  const cps = plan.cp;
  const chars = plan.char;
  const hidden = plan.hidden;
  const wordSeps = plan.wordSep;
  const spacingAfter = plan.spacingAfter;
  const ignored = plan.ignored;
  const hasGetFontId = typeof reader.getFontId === 'function';
  const getAdvance = reader.getAdvance;
  const getFontId = hasGetFontId ? reader.getFontId : null;
  const getKern = reader.getKern;
  const items = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const k = kind[i];
    const cp = cps[i];
    const spacing = spacingAfter[i] === 1;
    if (k === 2) {
      items[i] = { kind: 'hard-break', cp, char: chars[i], baseAdvance: 0, kern: 0, advancePx: 0, wordSep: false, hidden: false, spacingAfter: false };
      continue;
    }
    if (k === 1) {
      const baseAdvance = getAdvance(0x20);
      const spaceFontId = hasGetFontId ? getFontId(0x20) : undefined;
      items[i] = { kind: 'space', cp: 0x20, char: ' ', baseAdvance, kern: 0, advancePx: baseAdvance + wordSpacing, wordSep: true, hidden: false, spacingAfter: spacing, fontId: spaceFontId };
      continue;
    }
    if (hidden[i] === 1) {
      items[i] = { kind: 'char', cp, char: chars[i], baseAdvance: 0, kern: 0, advancePx: 0, wordSep: false, hidden: true, spacingAfter: spacing };
      continue;
    }
    if (tabStops && cp === 0x09 && preserveSpaces) {
      // 制表位模式下不取 provider advance：行内 pen 依赖（展开到下一制表位），待 resolveTabAdvances 赋值。
      items[i] = { kind: 'char', cp, char: chars[i], baseAdvance: undefined, kern: 0, advancePx: 0, wordSep: false, hidden: false, spacingAfter: spacing };
      continue;
    }
    const baseAdvance = getAdvance(cp);
    const wordSep = wordSeps[i] === 1;
    const advanceFontId = hasGetFontId ? getFontId(cp) : undefined;
    if (hasGetFontId && advanceFontId === undefined) {
      throw new TypeError('layoutText: metricsProvider getFontId must return a string or null');
    }
    const ch = chars[i];
    const advancePx = baseAdvance + (wordSep ? wordSpacing : 0);
    if (advanceFontId !== undefined) {
      items[i] = { kind: 'char', cp, char: ch, baseAdvance, kern: 0, advancePx, wordSep, hidden: false, spacingAfter: spacing, fontId: advanceFontId };
    } else {
      items[i] = { kind: 'char', cp, char: ch, baseAdvance, kern: 0, advancePx, wordSep, hidden: false, spacingAfter: spacing };
    }
  }

  // 跨簇间若有被忽略的零宽格式符（如 A\u200B 组合记号前的 ZWSP），kern 只在相邻可见基字间计算（跳过中间 hidden 项）。
  if (kerning) {
    let lastVisibleCp = -1;
    let prevVisibleFontId;
    for (let i = 0; i < n; i += 1) {
      if (kind[i] === 2) {
        lastVisibleCp = -1;
        prevVisibleFontId = undefined;
        continue;
      }
      if (ignored[i] === 1) continue;
      const it = items[i];
      const cp = it.cp;
      const fontId = it.fontId;
      // M913: kern only within one selected face (a fontId change zeroes it).
      if (lastVisibleCp >= 0
        && (fontId === undefined || prevVisibleFontId === undefined || prevVisibleFontId === fontId)) {
        const k = Number(getKern(lastVisibleCp, cp));
        it.kern = Number.isFinite(k) ? k : 0;
      }
      lastVisibleCp = cp;
      prevVisibleFontId = fontId;
    }
  }
  // M1001 tabular-nums 步进等宽化：在 kern/letterSpacing(wordSpacing) 叠加前把数字
  // baseAdvance 归一为同 face 全部 `0`..`9` 的共同 advance（替换而非叠加，provider 已
  // 等宽时无变化、不会双倍计算；letterSpacing 仍在下面公式里恰叠一次）。分组键复用 kern
  // 的同 face 口径：reader 无 getFontId 时全篇单组（旧 provider 形态）；face 相同的数字
  // 在混排回退文本里共用共同宽，不同 face 的数字各自量取（不跨 face 取最大）。共同宽是
  // face 内 `0`..`9` 全部数字 advance 的最大值（与 tabularNumericAdvancePx 同一用尺）：
  // 本文未出现的数字须按其真实解析 face 补测——reader 按 codePoint 备忘、getFontId 另有
  // 备忘，故补测不重复调用已量取码点（M586/M607 唯一码点计数不受影响）；补测未出现数字
  // 只在「tabular 请求且本文含数字」时发生，至多每 face 10 次有界查询。provider 已按
  // face 声明应用 tnum 时补测取到的也是其等宽 advance，替换结果天然不变（不双倍计算）。
  if (tabularNumeric) {
    const seenFaces = new Set();
    const maxima = new Map();
    for (let i = 0; i < n; i += 1) {
      const it = items[i];
      const cp = it.cp;
      if (it.kind !== 'char' || cp < 0x30 || cp > 0x39 || it.hidden) continue;
      const baseAdvance = it.baseAdvance;
      if (baseAdvance === undefined || !Number.isFinite(baseAdvance)) continue;
      const key = it.fontId === undefined ? '' : it.fontId;
      seenFaces.add(key);
      const cur = maxima.get(key);
      if (cur === undefined || baseAdvance > cur) maxima.set(key, baseAdvance);
    }
    if (seenFaces.size > 0) {
      // 按 face 补测未出现数字：getFontId 解析每只数字的真实 face 后在组内取最大；
      // 无 getFontId 的 reader 只有单组，`0`..`9` 直接经同一 reader 测宽。
      if (reader.getFontId) {
        for (let d = 0x30; d <= 0x39; d += 1) {
          let digitFontId;
          try {
            const adv = reader.getAdvance(d);
            digitFontId = reader.getFontId(d);
            if (Number.isFinite(adv)) {
              const key = digitFontId === undefined ? '' : digitFontId;
              if (seenFaces.has(key)) {
                const cur = maxima.get(key);
                if (cur === undefined || adv > cur) maxima.set(key, adv);
              }
            }
          } catch (_e) {
            // 补测量取失败（provider 对 absent 数字抛错等）：该数字不参与取最大，
            // 已量取数字的等宽化照常生效，不让补测把整行排版打挂。
          }
        }
      } else {
        for (let d = 0x30; d <= 0x39; d += 1) {
          try {
            const adv = reader.getAdvance(d);
            if (Number.isFinite(adv)) {
              const cur = maxima.get('');
              if (cur === undefined || adv > cur) maxima.set('', adv);
            }
          } catch (_e) {
            // 同上：补测失败不参与取最大，也不中断排版。
          }
        }
      }
      for (let i = 0; i < n; i += 1) {
        const it = items[i];
        const cp = it.cp;
        if (it.kind !== 'char' || cp < 0x30 || cp > 0x39 || it.hidden) continue;
        const baseAdvance = it.baseAdvance;
        if (baseAdvance === undefined || !Number.isFinite(baseAdvance)) continue;
        const common = maxima.get(it.fontId === undefined ? '' : it.fontId);
        if (common !== undefined && Number.isFinite(common)) it.baseAdvance = common;
      }
    }
  }
  for (let i = 0; i < n; i += 1) {
    const it = items[i];
    if (it.kind === 'hard-break') continue;
    // 制表位 item 的 baseAdvance 待行内重排赋值，此处 advancePx 仅为占位 0（不参与非制表位路径，
    // 且 layoutText 的 tabStops 分支在建行前必经 resolveTabAdvances 覆写）。
    const baseAdvance = it.baseAdvance;
    if (baseAdvance === undefined) { it.advancePx = 0; continue; }
    it.advancePx = baseAdvance + it.kern
      + (it.spacingAfter ? letterSpacing : 0)
      + (it.wordSep ? wordSpacing : 0);
  }
  SAME_CLUSTER_DESC.value = plan.sameCluster;
  Object.defineProperty(items, 'sameCluster', SAME_CLUSTER_DESC);
  return items;
}

/**
 * Group `text` into fallback runs by grapheme cluster (M913). `resolveFontId`
 * receives each code point in order and must return a string fontId (or
 * null for .notdef); consecutive clusters sharing the resolved face merge.
 * A cluster's face is resolved by its base code point, so combining marks,
 * variation selectors, ZWJ sequences and surrogate pairs never split.
 * Throws TypeError for non-string text or a non-function resolver.
 */
function pushClusterCodePoints(clusterText, codePoints) {
  for (let j = 0, len = clusterText.length; j < len; j += 1) {
    const unit = clusterText.charCodeAt(j);
    if (unit >= 0xd800 && unit <= 0xdbff && j + 1 < len) {
      const next = clusterText.charCodeAt(j + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        codePoints.push((unit - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000);
        j += 1;
        continue;
      }
    }
    codePoints.push(unit);
  }
}

function flushFallbackCluster(text, clusterStart, end, clusterCp, resolveFontId, runs) {
  const clusterText = text.slice(clusterStart, end);
  const fontId = resolveFontId(clusterCp);
  const last = runs.length > 0 ? runs[runs.length - 1] : null;
  if (last && last.fontId === fontId) {
    last.text += clusterText;
    last.end = end;
    pushClusterCodePoints(clusterText, last.codePoints);
    return;
  }
  const codePoints = [];
  pushClusterCodePoints(clusterText, codePoints);
  runs.push({
    text: clusterText,
    start: clusterStart,
    end,
    codePoints,
    fontId: fontId === undefined ? null : fontId,
    runIndex: runs.length,
  });
}

export function segmentFallbackRuns(text, resolveFontId) {
  if (typeof text !== 'string') throw new TypeError('segmentFallbackRuns: text must be a string');
  if (typeof resolveFontId !== 'function') throw new TypeError('segmentFallbackRuns: resolveFontId must be a function');
  const runs = [];
  const tracker = createGraphemeTracker();
  const len = text.length;
  let index = 0;
  let clusterStart = 0;
  let clusterCp = -1;
  while (index < len) {
    const unit = text.charCodeAt(index);
    let cp = unit;
    let width = 1;
    if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < len) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = (unit - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000;
        width = 2;
      }
    }
    if (!tracker(cp)) {
      if (clusterCp !== -1) {
        flushFallbackCluster(text, clusterStart, index, clusterCp, resolveFontId, runs);
      }
      clusterStart = index;
      clusterCp = cp;
    }
    index += width;
  }
  if (clusterCp !== -1) {
    flushFallbackCluster(text, clusterStart, index, clusterCp, resolveFontId, runs);
  }
  return runs;
}

// CSS Text 3 §4.2 制表位展开（仅 pre / pre-wrap 保留制表符）：按行内 pen 位置把每个 \t 的步进
// 展开到下一个 tab-stop 倍数处（恰在制表位上时再前进一步；pen 恰为 0 时步进一个完整 stop 宽）。
// 制表位只依赖行内位置（与 options 行首 x 无关），故在建行时以 rawLine 项序逐项重排：每项步进
// = resolvedBase + kern（首项 0）+ spacingAfter*letterSpacing + wordSep*wordSpacing，与非 tab 路径同口径。
// 单遍扫描内就地回写已决 tab 的 baseAdvance 并同步推进 pen（无需临时 pairs 数组，浮点累加顺序不变）。
function resolveTabAdvances(items, start, contentEnd, tabSizePx, letterSpacing, wordSpacing) {
  let pen = 0;
  for (let i = start; i < contentEnd; i += 1) {
    const it = items[i];
    if (it.kind === 'hard-break') break;
    const kern = i > start ? it.kern : 0;
    const spacing = (it.spacingAfter ? letterSpacing : 0) + (it.wordSep ? wordSpacing : 0);
    if (it.cp === 0x09 && it.baseAdvance === undefined) {
      const next = (Math.floor(pen / tabSizePx) + 1) * tabSizePx;
      const resolved = next - pen;
      it.baseAdvance = resolved;
      pen += resolved + kern + spacing;
      continue;
    }
    pen += (it.baseAdvance === undefined ? 0 : it.baseAdvance) + kern + spacing;
  }
}

function isEmojiCodePoint(cp) {
  return (cp >= 0x1f000 && cp <= 0x1faff)
    || (cp >= 0x2600 && cp <= 0x27bf)
    || (cp >= 0x2300 && cp <= 0x23ff);
}

// CJK / 全角标点（，。、；：！？）】』」》｝］｡｣ 等）；ASCII `,.;:!?)]}%` 与西文弯引号/省略号不在此列
function isCjkPunctuationCodePoint(cp) {
  return (cp >= 0x3000 && cp <= 0x303f)
    || (cp >= 0xfe10 && cp <= 0xfe1f)
    || (cp >= 0xfe30 && cp <= 0xfe4f)
    || (cp >= 0xfe50 && cp <= 0xfe6f)
    || (cp >= 0xff01 && cp <= 0xff60)
    || (cp >= 0xff61 && cp <= 0xff65);
}

// 空格与制表符同属可保留/可折叠空白（pre/pre-wrap 下制表符是 kind 'char' 但语义同空白），
// 断点判定直接由 typed 列（kind/cp）计算（kind===1 即 'space'、cp===0x09 制表符），不再构造逐项对象。

// UAX #14 LB11/LB12：WJ（U+2060/U+FEFF）与 GL（U+00A0 NBSP）禁折字符
function isNoBreakAroundCodePoint(cp) {
  return cp === 0x2060 || cp === 0xfeff || cp === 0x00a0 || cp === 0x2011;
}

/**
 * 断点位于 item[i] 与 item[i+1] 之间是否允许软折行。sameCluster 与 nextNonSpaceFrom
 * 均在 layoutText 中 O(n) 预计算，单次判定 O(1)，绝无逐断点回溯扫描（长国旗串 O(n^2) 已消除）。
 * 直接读 plan 的 typed 列 kind（0 char / 1 space / 2 hard-break）、cp 与 hidden，零对象分配。
 */
function canBreakAtBoundary(kind, cpArr, hidden, i, preserveSpaces, tables) {
  const { sameCluster, nextNonSpaceFrom, prevNonSpaceBefore } = tables;
  const n = cpArr.length;
  if (i >= n - 1) return false; // 左/右任一侧缺失或为硬换行边界：原语义 !left || !right
  const leftKind = kind[i];
  const rightKind = kind[i + 1];
  if (leftKind === 2 || rightKind === 2) return false;
  const leftCp = cpArr[i];
  const rightCp = cpArr[i + 1];
  const leftSpaceLike = leftKind === 1 || leftCp === 0x09;
  const rightSpaceLike = rightKind === 1 || rightCp === 0x09;
  // 扩展字素簇内部禁折（UAX #14 LB9 + CSS Text 3 §1.3）：组合记号/SpacingMark/VS/emoji 修饰/标签字符、
  // ZWJ 序列、Hangul L+V/LV+T/LVT+T/L+L、Prepend、Indic 连字、RI 奇偶配对、Prepend×右字全部由同簇标记覆盖。
  if (sameCluster[i]) return false;
  // UAX #14 LB7 / LB8：不在 ZWSP 前断；ZWSP 后允许断（包括 ZWSP→CJK / emoji / 拉丁之间，但行首禁则标点除外）。
  if (leftCp === 0x200b) {
    if (isProhibitLineStart(rightCp) || isNonstarterCodePoint(rightCp)) return false;
    return !rightSpaceLike;
  }
  if (rightCp === 0x200b) return false; // LB7 × ZWSP
  // UAX #14 LB11 / LB12 / LB12a：WJ 与 NBSP 两侧不断（含 NBSP→CJK、CJK→NBSP、WJ→CJK 等）
  if (isNoBreakAroundCodePoint(leftCp) || isNoBreakAroundCodePoint(rightCp)) return false;
  // 走到此处说明 i 位于完整字素簇边界（!sameCluster[i]）：left 是左簇末字符、right 是右簇首字符，
  // 因此直接检查 leftCp / rightCp 即可保证不把带组合记号的禁则标点从簇内切开。
  // 软连字符是唯一例外：其后允许断行（UAX #14 LB19a 类 × SA/BA），行尾由 buildRawLine
  // 把它替换为可见连字符字形；其余零宽格式符附着于前簇，不在其后制造折行。
  if (hidden[i] === 1 && leftCp !== 0x00ad) return false;
  if (leftSpaceLike) {
    // LB17 B2 SP* × B2：间隔两侧首个非空白字符同为 B2 时，间隔内每个边界都禁折（不只最后一个空格）。
    const pj = prevNonSpaceBefore ? prevNonSpaceBefore[i] : -1;
    if (pj >= 0 && isBreakBothCodePoint(cpArr[pj])) {
      const nj = nextNonSpaceFrom ? nextNonSpaceFrom[i + 1] : i + 1;
      if (nj < n && isBreakBothCodePoint(cpArr[nj])) return false;
    }
    if (!preserveSpaces) return true; // 空格后允许断行（含折行时裁掉空格）
    // pre / pre-wrap：保留空格也必须跳过后续连续空白看首个有效字符，禁止下一行以空白 + 行首禁则标点开头；
    const j = nextNonSpaceFrom[i + 1];
    if (j >= n || kind[j] === 2) return true;
    return !isProhibitLineStart(cpArr[j]) && !isNonstarterCodePoint(cpArr[j]);
  }
  if (rightSpaceLike) return false; // 空格前的断点不单独需要（空格后断等价且能含空格宽）
  if (isProhibitLineStart(rightCp) || isNonstarterCodePoint(rightCp)) return false; // 行首禁则 / NS 不可起行
  // 注：NS 之后允许断行（仅禁之前，如 ゃ|き 合法），故此处不查 left.cp 的 NS 属性。
  if (isProhibitLineEnd(leftCp)) return false; // 行尾禁则
  if (leftCp === 0x200d || isPrependCodePoint(leftCp)) return false; // LB8a ZWJ 后禁折（Prepend 后亦禁折）
  // 行首禁则闭合标点附着于前字：只有 CJK / 全角闭合标点之后才新建折行机会（如“你好，abc”），
  // 避免把 12:30、don’t、100%done、hello!world 或 URL 协议前缀等 ASCII 词内部切开。
  if (isProhibitLineStart(leftCp)) {
    if (isCjkPunctuationCodePoint(leftCp)) return true;
    return isCjkBreakCodePoint(leftCp) || isCjkBreakCodePoint(rightCp)
      || isEmojiCodePoint(leftCp) || isEmojiCodePoint(rightCp);
  }
  // UAX #14 LB17 B2（EM DASH 等）：× B2 与 B2 × 两侧各允许断行（破折号前/后均可折），
  // 但 B2 SP* × B2：两个破折号之间（含仅空格间隔）不得断开。
  if (isBreakBothCodePoint(leftCp) || isBreakBothCodePoint(rightCp)) {
    if (isBreakBothCodePoint(leftCp) && isBreakBothCodePoint(rightCp)) return false;
    return true;
  }
  // UAX #14 BB：记号前可断、记号后不可断（× BB）——放在 BA 判定之前，
  // 保证 BB 记号永远开启新行且不留作行尾（M801）。
  if (isBreakBeforeCodePoint(rightCp)) return true;
  if (isBreakBeforeCodePoint(leftCp)) return false;
  if (isCjkBreakCodePoint(leftCp) || isCjkBreakCodePoint(rightCp)) return true;
  if (isEmojiCodePoint(leftCp) || isEmojiCodePoint(rightCp)) return true;
  // UAX #14 BA/HY/SY：连字符/斜杠/竖线后可断（LB15/LB18 类），但减号后接数字是负号而非断点
  // （-123 、2024-01-15 的日期连字符同样由 HY 类排除：HY × NU 禁折；Chrome 对长日期串
  // 亦不逐位折行，宁可整串溢出再由 emergency 断点兜底）；斜杠后若紧跟斜杠是 URL 协议
  // 前缀（冒号加双斜杠），整串不逐位折（仓库既有 M569 断言钉住该协议串整行保留）。
  if (isBreakAfterCodePoint(leftCp)) {
    if (leftCp === 0x002d && rightCp >= 0x30 && rightCp <= 0x39) return false;
    if (leftCp === 0x002f && (rightCp === 0x002f || (i > 0 && cpArr[i - 1] === 0x002f))) return false;
    if (!rightSpaceLike) return true;
  }
  return false;
}

// M855 helpers (see the module-header contract notes). Kept in this module so
// provider-facing code measured through makeMetricReader's face normalization
// and arity probing cannot drift from layoutText's own measurement path.

export const FONT_VARIANT_NUMERIC_KEYWORDS = Object.freeze([
  'normal', 'ordinal', 'slashed-zero', 'lining-nums', 'oldstyle-nums',
  'proportional-nums', 'tabular-nums', 'diagonal-fractions', 'stacked-fractions',
]);

const FONT_VARIANT_NUMERIC_CONFLICTS = Object.freeze([
  Object.freeze(['lining-nums', 'oldstyle-nums']),
  Object.freeze(['proportional-nums', 'tabular-nums']),
  Object.freeze(['diagonal-fractions', 'stacked-fractions']),
]);

const FONT_VARIANT_NUMERIC_ALIASES = Object.freeze({
  tnum: 'tabular-nums',
  lnum: 'lining-nums',
  onum: 'oldstyle-nums',
  pnum: 'proportional-nums',
  zero: 'slashed-zero',
  ordn: 'ordinal',
  frac: 'diagonal-fractions',
  afrc: 'stacked-fractions',
});

const FONT_NUMERIC_FEATURE_TAGS = Object.freeze({
  normal: null,
  ordinal: 'ordn',
  'slashed-zero': 'zero',
  'lining-nums': 'lnum',
  'oldstyle-nums': 'onum',
  'proportional-nums': 'pnum',
  'tabular-nums': 'tnum',
  'diagonal-fractions': 'frac',
  'stacked-fractions': 'afrc',
});

function normalizeFontVariantNumericWord(token) {
  const lower = token.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(FONT_VARIANT_NUMERIC_ALIASES, lower)
    ? FONT_VARIANT_NUMERIC_ALIASES[lower]
    : lower;
}

/**
 * Parse a `font-variant-numeric` value (CSS string, resolver token array, or an
 * OpenType feature tag such as 'tnum') into a normalized lowercase keyword
 * array. Duplicate keywords are de-duplicated (unlike the air-style resolver,
 * which rejects them); conflicting pairs and unknown keywords yield null.
 * `normal` is only valid on its own. Non-string array items, commas, and
 * empty input yield null.
 */
export function parseFontVariantNumericKeywords(value) {
  let rawTokens = null;
  if (typeof value === 'string') {
    if (value.indexOf(',') >= 0) return null;
    rawTokens = value.trim().split(/\s+/).filter(Boolean);
  } else {
    const items = safeArrayItems(value);
    if (items === null) return null;
    rawTokens = [];
    for (const item of items) {
      if (typeof item !== 'string' || item.indexOf(',') >= 0) return null;
      for (const token of item.trim().split(/\s+/).filter(Boolean)) rawTokens.push(token);
    }
  }
  if (rawTokens.length === 0) return null;
  const tokens = [];
  for (const rawToken of rawTokens) {
    const token = normalizeFontVariantNumericWord(rawToken);
    if (token !== 'normal' && !FONT_VARIANT_NUMERIC_KEYWORDS.includes(token)) return null;
    if (!tokens.includes(token)) tokens.push(token);
  }
  if (tokens.includes('normal')) return tokens.length === 1 ? ['normal'] : null;
  for (const [a, b] of FONT_VARIANT_NUMERIC_CONFLICTS) {
    if (tokens.includes(a) && tokens.includes(b)) return null;
  }
  return tokens;
}

/** True when the value declares `tabular-nums` (or the `tnum` alias). */
export function isTabularNumeric(value) {
  const tokens = parseFontVariantNumericKeywords(value);
  return tokens !== null && tokens.includes('tabular-nums');
}

// font-feature-settings 里 tnum 条目的最后一次声明决定开启/关闭（CSS Fonts 4：
// 同 tag 重复声明以最后一条为准）；returns true/false，tnum 未声明时返回 null。
// 只接受字符串形态（带引号 tag + on/off 整数值，允许省略数值按 1）；非字符串/无 tnum 条目返回 null。
// 数值按 CSS Fonts 语法判定：只接受整数（可选符号 + 数字），状态取「值 >= 1」
// （0 与负整数均为关闭；带小数的形态不是合法 feature 值，按无意见处理、不改状态）。
function featureSettingsTnumState(value) {
  if (typeof value !== 'string') return null;
  // 'normal'（含 wx-env 等宿主默认形态）无 tnum 条目即无意见（null），不掩盖
  // fontVariantNumeric 的显式 tabular 声明；显式 '"tnum" 0/off' 才是否定。
  let state = null;
  const re = /(["'])([A-Za-z0-9]{4})\1\s*(on|off|[+-]?\d+(?:\.\d+)?)?/gi;
  let m = null;
  while ((m = re.exec(value)) !== null) {
    if (m[2].toLowerCase() !== 'tnum') continue;
    const raw = m[3];
    if (raw === undefined) { state = true; continue; }
    const word = raw.toLowerCase();
    if (word === 'on') { state = true; continue; }
    if (word === 'off') { state = false; continue; }
    // 带小数点（1.5）或紧跟字母/数字的数值不是合法整数 feature 值：无意见、不改状态。
    if (raw.indexOf('.') >= 0) continue;
    const after = value.charAt(re.lastIndex);
    if (after !== '' && /[A-Za-z0-9.]/.test(after)) continue;
    // 纯整数：值 >= 1 开启，0/负整数关闭。
    const num = Number(raw);
    state = Number.isFinite(num) ? num >= 1 : true;
  }
  return state;
}

// font-variant 简写里 tabular-nums / proportional-nums 关键词的最后一次出现决定二者
// 互斥对（CSS Fonts 4 中 font-variant 简写内 numeric 子集互斥，重复出现以最后者为准）；
// 未出现任一返回 null。tnum 别名同样接受。逗号分隔的非法形态返回 null（与关键词解析口径一致）。
function fontVariantShorthandTabularState(value) {
  if (typeof value !== 'string') return null;
  if (value.indexOf(',') >= 0) return null;
  let state = null;
  for (const rawToken of value.trim().split(/\s+/).filter(Boolean)) {
    const token = normalizeFontVariantNumericWord(rawToken);
    if (token === 'tabular-nums') state = true;
    else if (token === 'proportional-nums') state = false;
  }
  return state;
}

// layoutText 的有效 tabular 请求判定（M1001）：
// fontFeatureSettings 的 tnum 最后声明（存在时）> fontVariantNumeric >
// font-variant 简写；任何一层非法（conflict 组合、unknown keyword、非字符串数组项、
// 逗号形态等，parseFontVariantNumericKeywords 返回 null）都不触发——保持非 tabular
// 文本与既有度量逐位不变。resolve 层默认 ['normal']（tabularNumericAdvancePx 的
// 「强制量测」语义）在此不触发：layoutText 只响应显式 tabular 声明。
// font-feature-settings 中的 pnum 条目在此不参与裁决：pnum 与 fontVariantNumeric
// 是彼此独立的属性（CSS Fonts 4 允许同时声明），矛盾整形由 provider 自行裁决；
// 本层只认 tnum 的最后一次声明，pnum 声明（含开启）从不取消 tabular 请求。
function effectiveTabularNumericRequested(fontSpec) {
  const spec = fontSpec && typeof fontSpec === 'object' ? fontSpec : {};
  const fromFeatures = featureSettingsTnumState(safeGet(spec, 'fontFeatureSettings'));
  if (fromFeatures !== null) return fromFeatures;
  const declared = safeGet(spec, 'fontVariantNumeric');
  if (declared !== undefined && declared !== null) return isTabularNumeric(declared);
  return fontVariantShorthandTabularState(safeGet(spec, 'fontVariant')) === true;
}

/** OpenType feature tag ('tnum', 'lnum', ...) for a keyword, or null. */
export function fontNumericFeatureTag(keyword) {
  if (typeof keyword !== 'string') return null;
  const token = normalizeFontVariantNumericWord(keyword);
  return Object.prototype.hasOwnProperty.call(FONT_NUMERIC_FEATURE_TAGS, token)
    ? FONT_NUMERIC_FEATURE_TAGS[token]
    : null;
}

/**
 * Map a font-variant-numeric declaration to OpenType feature settings entries
 * (`[{ tag: 'tnum', value: 1 }, ...]`), for passing to a provider that applies
 * them. Returns null for invalid input and [] for `normal`.
 */
export function fontVariantNumericFeatureSettings(value) {
  const tokens = parseFontVariantNumericKeywords(value);
  if (tokens === null) return null;
  const out = [];
  for (const token of tokens) {
    const tag = fontNumericFeatureTag(token);
    if (tag !== null) out.push({ tag, value: 1 });
  }
  return out;
}

function finiteNonNegativeNumber(value) {
  const n = safeFiniteNumber(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

// Number(value) throws for Symbols and valueOf-hostile objects; degrade to
// NaN (callers treat non-finite as unusable) instead of propagating.
function safeFiniteNumber(value) {
  try {
    return Number(value);
  } catch (_e) {
    return Number.NaN;
  }
}

// Array items via index reads (safeGet): a throwing index getter or a
// revoked proxy degrades to null instead of propagating out of the parser.
function safeArrayItems(value) {
  try {
    if (!Array.isArray(value)) return null;
    const len = value.length;
    if (!Number.isInteger(len) || len < 0 || len > 4096) return null;
    const out = [];
    for (let i = 0; i < len; i += 1) out.push(safeGet(value, i));
    return out;
  } catch (_e) {
    return null;
  }
}

// String(token) throws for null-prototype objects; degrade to '' so the
// tabular fallback still forwards the remaining declared keywords.
function safeTokenString(token) {
  try {
    return String(token);
  } catch (_e) {
    return '';
  }
}

// Shallow face copy that never invokes a throwing getter's exception:
// enumerable getters that throw are skipped (value reads as undefined,
// which makeMetricReader treats as absent), unlike `{ ...face }`.
function safeCopyFace(faceSpec, overrides) {
  const out = {};
  let keys = [];
  try {
    keys = Object.keys(faceSpec);
  } catch (_e) {
    keys = [];
  }
  for (const key of keys) {
    const value = safeGet(faceSpec, key);
    if (value !== undefined) out[key] = value;
  }
  if (overrides) {
    for (const key of Object.keys(overrides)) out[key] = overrides[key];
  }
  return out;
}

// Hostile-input safe read (side-records M804 safeGet convention): a throwing
// getter on an untrusted bag/face must degrade to the documented fallback
// instead of propagating out of the never-throws helpers below.
function safeGet(obj, key) {
  try {
    return obj[key];
  } catch (_e) {
    return undefined;
  }
}

function chWidthOfMetricsBag(bag) {
  if (!bag || typeof bag !== 'object') return null;
  for (const key of ['chWidth', 'chWidthPx', 'ch']) {
    const value = safeGet(bag, key);
    if (value !== undefined) return finiteNonNegativeNumber(value);
  }
  return null;
}

function isProviderLike(obj) {
  return obj !== null && typeof obj === 'object'
    && (typeof safeGet(obj, 'getAdvance') === 'function'
      || typeof safeGet(obj, 'getMetrics') === 'function');
}

// Face size in px, mirroring layoutText's own chain
// (`font.sizePx ?? font.fontSize`, text-layout.mjs layoutText entry): callers
// from the style layer pass `fontSize`, so ignoring it silently measured at
// the 16px default. String forms ('20px') go through parsePxNumber.
function faceSizePx(faceSpec) {
  const sizePxRaw = safeGet(faceSpec, 'sizePx');
  const fontSizePxRaw = safeGet(faceSpec, 'fontSizePx');
  const fontSizeRaw = safeGet(faceSpec, 'fontSize');
  const raw = sizePxRaw !== undefined ? sizePxRaw
    : (fontSizePxRaw !== undefined ? fontSizePxRaw
      : (fontSizeRaw !== undefined ? fontSizeRaw : 16));
  const sizePx = parsePxNumber(raw, 16, 16, false);
  return Number.isFinite(sizePx) && sizePx > 0 ? sizePx : 16;
}

function advanceOfReader(reader, cp) {
  try {
    return finiteNonNegativeNumber(reader.getAdvance(cp));
  } catch (_e) {
    return 0;
  }
}

/**
 * CSS `1ch` in px for a face: the advance of the `0` glyph
 * (U+0030 DIGIT ZERO), per CSS Values 4 §6.14.
 *
 * Forms:
 * - provider `{ getAdvance(face, cp), getMetrics? }` (see guide in the file
 *   header): measured through makeMetricReader with the given face spec
 *   (default `{ sizePx: 16 }`), so fontVariantNumeric and fallback fields on
 *   the face reach the provider exactly as in layoutText;
 * - metrics bag `{ chWidth|chWidthPx|ch }` (e.g. a font-baker .fbm1 record):
 *   returned as-is (finite non-negative, otherwise 0);
 * - bare number: returned as-is under the same rule.
 * Anything else, a provider without getAdvance/getMetrics, or a throwing
 * provider measurement yields 0 — this helper never throws, so callers can
 * fall back (the layout kernel treats chWidth 0 in `Nch` as auto).
 */
export function chUnitAdvancePx(providerOrMetrics, face) {
  if (typeof providerOrMetrics === 'number') return finiteNonNegativeNumber(providerOrMetrics);
  if (!providerOrMetrics || typeof providerOrMetrics !== 'object') return 0;
  const bagWidth = chWidthOfMetricsBag(providerOrMetrics);
  if (bagWidth !== null && !isProviderLike(providerOrMetrics)) {
    return bagWidth;
  }
  const faceSpec = face && typeof face === 'object' ? face : {};
  const sizePx = faceSizePx(faceSpec);
  try {
    const reader = makeMetricReader(providerOrMetrics, safeCopyFace(faceSpec, { sizePx: Number.isFinite(sizePx) && sizePx > 0 ? sizePx : 16 }));
    return advanceOfReader(reader, 0x30);
  } catch (_e) {
    return 0;
  }
}

/**
 * The common digit advance under `font-variant-numeric: tabular-nums`: the
 * maximum advance over `0`..`9` measured with tabular numeric applied to the
 * face. When the face declares `proportional-nums`, tabular does not apply
 * (an invalid combination per CSS Fonts 4) and the result is plain
 * chUnitAdvancePx. Returns 0 when no usable provider/metrics is given.
 */
export function tabularNumericAdvancePx(providerOrMetrics, face) {
  if (!providerOrMetrics || (typeof providerOrMetrics !== 'object' && typeof providerOrMetrics !== 'number')) return 0;
  // Bare number: plain ch advance, the face is never read (a hostile face
  // must not be touched on a path chUnitAdvancePx would short-circuit).
  if (typeof providerOrMetrics === 'number') return finiteNonNegativeNumber(providerOrMetrics);
  const faceSpec = face && typeof face === 'object' ? face : {};
  const declared = safeGet(faceSpec, 'fontVariantNumeric');
  const normalized = parseFontVariantNumericKeywords(declared);
  const tabularFace = safeCopyFace(faceSpec);
  if (normalized !== null) {
    // Normalized path: declared keywords (string form, 'pnum'/'tnum' aliases,
    // combined strings, case variants) become the canonical lowercase array
    // before anything reaches the provider. A lone 'normal' (the resolver
    // default shape) is dropped — 'normal' is only valid alone, so
    // ['normal', 'tabular-nums'] would be an invalid combination.
    if (normalized.includes('proportional-nums')) {
      // proportional-nums wins: tabular does not apply (CSS Fonts 4 invalid
      // combination); measure the plain zero advance on the normalized face.
      tabularFace.fontVariantNumeric = normalized;
      return chUnitAdvancePx(providerOrMetrics, tabularFace);
    }
    tabularFace.fontVariantNumeric = (normalized.length === 1 && normalized[0] === 'normal')
      ? ['tabular-nums']
      : (normalized.includes('tabular-nums') ? normalized : [...normalized, 'tabular-nums']);
  } else if (declared !== undefined && declared !== null) {
    // Unparseable declaration (unknown keyword, conflict pair, non-string
    // items, ...): degrade without silently discarding declared keywords —
    // append 'tabular-nums' to the raw array so the provider still sees the
    // caller's declaration, or fall back to the plain ch advance for
    // non-array shapes.
    const rawItems = safeArrayItems(declared);
    if (rawItems !== null) {
      tabularFace.fontVariantNumeric = [...rawItems.map(safeTokenString), 'tabular-nums'];
    } else {
      return chUnitAdvancePx(providerOrMetrics, faceSpec);
    }
  } else {
    tabularFace.fontVariantNumeric = ['tabular-nums'];
  }
  if (typeof providerOrMetrics !== 'object' || typeof safeGet(providerOrMetrics, 'getAdvance') !== 'function') {
    return chUnitAdvancePx(providerOrMetrics, tabularFace);
  }
  const sizePx = faceSizePx(tabularFace);
  try {
    const reader = makeMetricReader(providerOrMetrics, safeCopyFace(tabularFace, { sizePx: Number.isFinite(sizePx) && sizePx > 0 ? sizePx : 16 }));
    let max = 0;
    for (let d = 0; d <= 9; d += 1) {
      const adv = advanceOfReader(reader, 0x30 + d);
      if (adv > max) max = adv;
    }
    return max;
  } catch (_e) {
    return 0;
  }
}

/**
 * Resolve a `Nch` (or `Npx` / bare number) length to px given the ch unit in
 * px. Returns null for an unusable ch unit (<= 0), an unknown unit, or an
 * invalid value — unlike chUnitAdvancePx this never invents a 0 fallback.
 */
export function chLengthToPx(value, chUnitPx) {
  const unitPx = safeFiniteNumber(chUnitPx);
  if (!Number.isFinite(unitPx)) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value * unitPx : null;
  }
  if (typeof value !== 'string') return null;
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))([a-z]*)$/i.exec(value.trim());
  if (!m) return null;
  const amount = Number(m[1]);
  if (!Number.isFinite(amount)) return null;
  const unit = m[2].toLowerCase();
  if (unit === 'ch') {
    if (unitPx <= 0) return null;
    return amount * unitPx;
  }
  if (unit === 'px' || unit === '') return amount;
  return null;
}

const FACE_PASSTHROUGH_KEYS = Object.freeze([
  'fontVariant', 'fontVariantNumeric', 'fontVariantCaps', 'fontVariantLigatures',
  'fontVariantPosition', 'fontVariantEastAsian', 'fontVariantAlternates',
  'fontFeatureSettings', 'fontVariationSettings', 'fontSynthesis',
  'fallbackFamilies', 'fallbacks', 'fallbackFamily',
  'familyList', 'fontFamilyList', 'familyCss', 'fontFamilyCss', 'familyName',
  'fontStretch', 'stretch',
]);

const AUTHORITY_OPTION_KEYS = Object.freeze(['fontAuthority', 'fontShaperAuthority']);

// Structural check for font authority instances exposed by the unified font
// engine (font-core-adapter.mjs). Kept import-free so the
// wx engine bundle module closure does not grow when text-layout is bundled;
// the capability probe still requires the authority's own getCapabilities()
// shape (namespace 'font', injected: true) so a plain metrics provider or an
// unrelated shaper object is never mistaken for an authority.
function isFontShaperAuthorityLike(value) {
  if (!value || typeof value !== 'object') return false;
  if (typeof value.toMetricsProvider !== 'function'
    || typeof value.getAdvance !== 'function'
    || typeof value.getMetrics !== 'function'
    || typeof value.getCapabilities !== 'function') {
    return false;
  }
  try {
    const caps = value.getCapabilities();
    return !!caps && typeof caps === 'object' && caps.namespace === 'font' && caps.injected === true;
  } catch (_e) {
    return false;
  }
}

function resolveLayoutMetricsProvider(opts) {
  const provider = opts.metricsProvider;
  const authorityA = opts[AUTHORITY_OPTION_KEYS[0]];
  const authorityB = opts[AUTHORITY_OPTION_KEYS[1]];
  const hasA = authorityA !== undefined && authorityA !== null;
  const hasB = authorityB !== undefined && authorityB !== null;
  if (hasA && hasB && authorityA !== authorityB) {
    throw layoutError(
      'layoutText received conflicting fontAuthority and fontShaperAuthority options',
      TEXT_LAYOUT_ERROR.METRICS_SOURCE_CONFLICT,
      { sources: [AUTHORITY_OPTION_KEYS[0], AUTHORITY_OPTION_KEYS[1]] },
    );
  }
  let authorityKey = null;
  let authorityValue = null;
  if (hasA) {
    authorityKey = AUTHORITY_OPTION_KEYS[0];
    authorityValue = authorityA;
  } else if (hasB) {
    authorityKey = AUTHORITY_OPTION_KEYS[1];
    authorityValue = authorityB;
  }
  const hasProvider = provider !== undefined && provider !== null;
  if (hasProvider && authorityKey !== null && provider !== authorityValue) {
    throw layoutError(
      `layoutText received both metricsProvider and ${authorityKey}; pass exactly one metrics source`,
      TEXT_LAYOUT_ERROR.METRICS_SOURCE_CONFLICT,
      { sources: ['metricsProvider', authorityKey] },
    );
  }
  if (hasProvider) {
    return isFontShaperAuthorityLike(provider) ? provider.toMetricsProvider() : provider;
  }
  if (authorityKey !== null) {
    if (!isFontShaperAuthorityLike(authorityValue)) {
      throw layoutError(
        `layoutText ${authorityKey} must be a FontShaperAuthority created by createFontShaperAuthority(...)`,
        TEXT_LAYOUT_ERROR.INVALID_FONT_AUTHORITY,
        { source: authorityKey, valueType: typeof authorityValue },
      );
    }
    return authorityValue.toMetricsProvider();
  }
  throw layoutError(
    'layoutText requires metricsProvider.getAdvance(face, codePoint) and metricsProvider.getMetrics(face) (or a font-shaper authority)',
    TEXT_LAYOUT_ERROR.METRICS_PROVIDER_REQUIRED,
  );
}

const ZERO_KERN_FN = () => 0;
const STYLE_WHITESPACE_RE = /\s/;

function makeMetricReader(metricsProviderInput, fontSpec, sizePxOverride) {
  // A FontShaperAuthority is normalized through its own provider adapter so
  // its face-size guard, NO_FACE / DISPOSED / ENGINE_STATE_CONFLICT errors and
  // parsed-face metrics reach layoutText unchanged (fail-closed).
  const metricsProvider = isFontShaperAuthorityLike(metricsProviderInput)
    ? metricsProviderInput.toMetricsProvider()
    : metricsProviderInput;
  if (!metricsProvider || typeof metricsProvider.getAdvance !== 'function'
    || typeof metricsProvider.getMetrics !== 'function') {
    throw layoutError(
      'layoutText requires metricsProvider.getAdvance(face, codePoint) and metricsProvider.getMetrics(face) (or a font-shaper authority)',
      TEXT_LAYOUT_ERROR.METRICS_PROVIDER_REQUIRED,
      {
        hasGetAdvance: Boolean(metricsProvider && typeof metricsProvider.getAdvance === 'function'),
        hasGetMetrics: Boolean(metricsProvider && typeof metricsProvider.getMetrics === 'function'),
      },
    );
  }
  const family = fontSpec.family !== undefined ? fontSpec.family : fontSpec.fontFamily;
  const rawWeight = fontSpec.weight !== undefined ? fontSpec.weight : fontSpec.fontWeight;
  const weight = typeof rawWeight === 'string' && rawWeight.trim().toLowerCase() === 'bold'
    ? 700
    : (typeof rawWeight === 'string' && rawWeight.trim().toLowerCase() === 'normal'
      ? 400
      : (rawWeight !== undefined && rawWeight !== null && Number.isFinite(Number(rawWeight)) ? Number(rawWeight) : 400));
  const rawStyle = fontSpec.style || fontSpec.fontStyle;
  let style = 'normal';
  if (typeof rawStyle === 'string' && rawStyle.trim()) {
    const lowerStyle = rawStyle.trim().toLowerCase();
    const wsMatch = STYLE_WHITESPACE_RE.exec(lowerStyle);
    style = wsMatch === null ? lowerStyle : lowerStyle.slice(0, wsMatch.index);
  }
  // font-variant / font-feature-settings / font-variation-settings / font-synthesis 本身
  // 需 Rust shaper（GSUB/fvar）与宿主栅格化协同（M678 G8/G9），不在此伪造度量或字形；
  // 但请求字段必须原样透传给 metricsProvider，使其可按 face 自行选择真实 face/特性，
  // 且不静默丢失。此处仅透传，不改变缺省 face 键集（无字段时不新增键）。
  // 回退链（fallbackFamilies / fallbacks / fallbackFamily）与完整 family 列表
  // （familyList / fontFamilyList / familyCss / fontFamilyCss / familyName）同理必须抵达
  // metricsProvider（M818）：AirFontShaper.toMetricsProvider 的回退解析只读 face 上的回退键，
  // air-assembly 的多 face 解析只读 face 上的列表键——此前 makeMetricReader 只透传
  // variant/feature/synthesis 字段，直接调用 layoutText({ font: { family, fallbackFamilies } })
  // 或带 familyList 的 font 描述会静默丢失回退链/列表（主 family 未注册时误抛 FACE_NOT_FOUND
  // 或误取默认 face），混合 CJK/Latin 回退度量因此不可达。仅在调用方显式给出时透传，
  // 缺省 face 键集与既有测试钉住的形状不变。
  const fontSizePx = sizePxOverride === undefined ? fontSpec.sizePx : sizePxOverride;
  const face = {
    family,
    fontFamily: family,
    sizePx: fontSizePx,
    fontSizePx,
    fontSize: fontSizePx,
    weight,
    style,
  };
  for (let i = 0; i < FACE_PASSTHROUGH_KEYS.length; i += 1) {
    const key = FACE_PASSTHROUGH_KEYS[i];
    const value = fontSpec[key];
    if (value !== undefined) face[key] = value;
  }

  // 参数签名探测（M818）：标准契约 (face, codePoint) / (face, left, right)，简化假 provider
  // 为 (codePoint) / (left, right)，按 .length 定案（>=faceArity 取 face 形态，否则 solo 形态）。
  // 唯一 length 无法定案的是 rest 参数函数（length===0，如 getAdvance(...args)）：它按 length
  // 会被误判为 solo 形态、把 face 对象当 codePoint 传错（度量全错/NaN→0）。故只对 length===0
  // 做一次 face 形态探针：不抛错即 face 形态（探针只定形态、不取数值，不进备忘/输出），
  // 抛错则回退 solo 形态。中间长度（advance===1 / kern===2）直接信任声明 arity——带默认值的
  // face 形参（如 getAdvance(face, cp = 0)，length===1）属契约外形态：JS 无法从 length 或
  // 抛错与否区分它与真 solo 函数（探针实测：宽容的 solo 实现对两种调用都不抛错，强行探针反而
  // 会把严格校验入参的真 solo provider 误判成 face 形态）。provider 在一次 layoutText 内为纯函数
  // （结果只取决于固定 face 描述），故按 codePoint / (left,right) 备忘，重复字符不再反复跨
  // provider 调用；输出与逐字查询逐位一致。
  function probeTakesFace(fn, faceArity) {
    if (fn.length >= faceArity) return true;
    if (fn.length !== 0) return false;
    try {
      fn(face, 0x41, 0x56);
      return true;
    } catch (_e) {
      return false;
    }
  }

  const advanceTakesFace = probeTakesFace(metricsProvider.getAdvance, 2);
  let advanceCache = null;
  let fontIdCache = null;
  const hasGetFontId = typeof metricsProvider.getFontId === 'function';
  const hasResolveForCodePoint = typeof metricsProvider.resolveForCodePoint === 'function';
  const hasGetAdvanceForCodePoint = typeof metricsProvider.getAdvanceForCodePoint === 'function';
  const getAdvance = (cp) => {
    if (advanceCache === null) advanceCache = new Map();
    const cached = advanceCache.get(cp);
    if (cached !== undefined) return cached;
    let raw;
    let resolvedFontId;
    let haveResolvedFontId = false;
    if (hasGetAdvanceForCodePoint && advanceTakesFace) {
      const measured = metricsProvider.getAdvanceForCodePoint(face, cp);
      raw = measured && typeof measured === 'object' ? measured.advance : measured;
      if (measured && typeof measured === 'object' && measured.fontId !== undefined) {
        resolvedFontId = measured.fontId;
        haveResolvedFontId = true;
      }
    } else if (hasResolveForCodePoint && advanceTakesFace) {
      const resolution = metricsProvider.resolveForCodePoint(face, cp);
      if (resolution && typeof resolution === 'object' && resolution.fontId !== undefined) {
        resolvedFontId = resolution.fontId;
        haveResolvedFontId = true;
      }
      raw = advanceTakesFace
        ? metricsProvider.getAdvance(face, cp)
        : metricsProvider.getAdvance(cp);
    } else {
      raw = advanceTakesFace
        ? metricsProvider.getAdvance(face, cp)
        : metricsProvider.getAdvance(cp);
    }
    const v = raw && typeof raw === 'object' && raw.advance !== undefined ? raw.advance : raw;
    const n = safeFiniteNumber(v);
    if (!Number.isFinite(n)) {
      throw layoutError(
        `layoutText metricsProvider.getAdvance returned a non-finite advance for U+${Number(cp).toString(16).toUpperCase()}: ${String(v)}`,
        TEXT_LAYOUT_ERROR.METRICS_UNAVAILABLE,
        { field: 'advance', codePoint: cp },
      );
    }
    advanceCache.set(cp, n);
    if (haveResolvedFontId) {
      if (fontIdCache === null) fontIdCache = new Map();
      fontIdCache.set(cp, resolvedFontId === null || resolvedFontId === undefined ? null : String(resolvedFontId));
    }
    return n;
  };
  const getFontId = (cp) => {
    if (fontIdCache === null) fontIdCache = new Map();
    const cachedId = fontIdCache.get(cp);
    if (cachedId !== undefined) return cachedId;
    // Force the advance measurement first so a getAdvanceForCodePoint /
    // resolveForCodePoint provider caches its fontId alongside the advance;
    // that keeps buildItems' fontId read from double-measuring.
    getAdvance(cp);
    const afterAdvance = fontIdCache.get(cp);
    if (afterAdvance !== undefined) return afterAdvance;
    if (!hasGetFontId) return undefined;
    const rawId = metricsProvider.getFontId(face, cp);
    const value = rawId === null || rawId === undefined ? null : String(rawId);
    fontIdCache.set(cp, value);
    return value;
  };

  let kernFn = null;
  if (typeof metricsProvider.getKern === 'function') {
    const takesFace = probeTakesFace(metricsProvider.getKern, 3);
    let kernCache = null;
    kernFn = (a, b) => {
      const cacheKey = a * 0x110000 + b;
      if (kernCache === null) kernCache = new Map();
      const cached = kernCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const raw = takesFace ? metricsProvider.getKern(face, a, b) : metricsProvider.getKern(a, b);
      const n = safeFiniteNumber(raw);
      if (!Number.isFinite(n)) {
        throw layoutError(
          `layoutText metricsProvider.getKern returned a non-finite kern for U+${Number(a).toString(16).toUpperCase()}/U+${Number(b).toString(16).toUpperCase()}: ${String(raw)}`,
          TEXT_LAYOUT_ERROR.METRICS_UNAVAILABLE,
          { field: 'kern', left: a, right: b },
        );
      }
      kernCache.set(cacheKey, n);
      return n;
    };
  } else if (typeof metricsProvider.kern === 'function') {
    let kernCache = null;
    kernFn = (a, b) => {
      const cacheKey = a * 0x110000 + b;
      if (kernCache === null) kernCache = new Map();
      const cached = kernCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const raw = metricsProvider.kern(a, b);
      const n = safeFiniteNumber(raw);
      if (!Number.isFinite(n)) {
        throw layoutError(
          `layoutText metricsProvider.kern returned a non-finite kern for U+${Number(a).toString(16).toUpperCase()}/U+${Number(b).toString(16).toUpperCase()}: ${String(raw)}`,
          TEXT_LAYOUT_ERROR.METRICS_UNAVAILABLE,
          { field: 'kern', left: a, right: b },
        );
      }
      kernCache.set(cacheKey, n);
      return n;
    };
  }

  const rawMetrics = metricsProvider.getMetrics(face);
  const metrics = rawMetrics && typeof rawMetrics === 'object' ? rawMetrics : {};
  const rawAsc = metrics.ascent !== undefined ? metrics.ascent
    : (metrics.ascentPx !== undefined ? metrics.ascentPx : (metrics.ascenderPx !== undefined ? metrics.ascenderPx : metrics.strutAscent));
  const rawDesc = metrics.descent !== undefined ? metrics.descent
    : (metrics.descentPx !== undefined ? metrics.descentPx : metrics.descenderPx);

  // 若 provider 返回的是未缩放的字体单位（带 unitsPerEm 且数值明显超出 px 范围），按比例换算到 px
  const upem = safeFiniteNumber(metrics.unitsPerEm);
  const rawMetricsSize = metrics.sizePx !== undefined
    ? safeFiniteNumber(metrics.sizePx)
    : (metrics.fontSizePx !== undefined ? safeFiniteNumber(metrics.fontSizePx) : NaN);
  const ascentValue = rawAsc === undefined || rawAsc === null ? NaN : safeFiniteNumber(rawAsc);
  const descentValue = rawDesc === undefined || rawDesc === null ? NaN : safeFiniteNumber(rawDesc);
  const haveAscent = Number.isFinite(ascentValue);
  const haveDescent = Number.isFinite(descentValue);
  const looksLikeFontUnits = haveAscent && Number.isFinite(upem) && upem > 0
    && metrics.ascentPx === undefined && metrics.ascenderPx === undefined
    && Math.abs(ascentValue) > fontSizePx * 2.5;
  const unitScale = looksLikeFontUnits ? (Number.isFinite(rawMetricsSize) && rawMetricsSize > 0 ? rawMetricsSize : fontSizePx) / upem : 1;

  // Fail-closed missing-metric policy (M143/M273): ascent/descent come only from the
  // provider. The legacy 0.8em/0.2em synthetic em guess (metricsOracle) is deleted.
  let ascentPx;
  let descentPx;
  if (haveAscent && haveDescent) {
    ascentPx = Math.abs(ascentValue) * unitScale;
    descentPx = Math.abs(descentValue) * unitScale; // 支持 provider 返回正的幅值或 hhea 负 descender
  } else {
    const missing = [];
    if (!haveAscent) missing.push('ascent');
    if (!haveDescent) missing.push('descent');
    throw layoutError(
      `layoutText metricsProvider.getMetrics(face) did not provide finite ${missing.join('/')}: refusing the synthetic em fallback (supply provider metrics with finite ascent/descent)`,
      TEXT_LAYOUT_ERROR.METRICS_UNAVAILABLE,
      {
        missing,
        ascentPresent: rawAsc !== undefined && rawAsc !== null,
        descentPresent: rawDesc !== undefined && rawDesc !== null,
      },
    );
  }

  const rawLineGap = metrics.lineGap !== undefined ? safeFiniteNumber(metrics.lineGap)
    : (metrics.lineGapPx !== undefined ? safeFiniteNumber(metrics.lineGapPx) : 0);
  const lineGapPx = Number.isFinite(rawLineGap) ? rawLineGap : 0;
  const lhCandidate = metrics.lineHeightPx !== undefined ? safeFiniteNumber(metrics.lineHeightPx)
    : (metrics.normalLineHeight !== undefined ? safeFiniteNumber(metrics.normalLineHeight)
      : (metrics.lineHeight !== undefined && typeof metrics.lineHeight === 'number' ? safeFiniteNumber(metrics.lineHeight) : NaN));
  const naturalLineHeightPx = Number.isFinite(lhCandidate) && lhCandidate > 0
    ? lhCandidate
    : (ascentPx + descentPx + (lineGapPx > 0 ? lineGapPx : 0));

  return {
    face,
    getAdvance,
    getFontId: hasGetFontId || hasResolveForCodePoint || hasGetAdvanceForCodePoint ? getFontId : undefined,
    getKern: kernFn || ZERO_KERN_FN,
    ascentPx,
    descentPx,
    lineGapPx,
    naturalLineHeightPx,
  };
}

/**
 * Structural soft-wrap break opportunities for `text`: the exact boundaries
 * `layoutText` marks breakable (`canBreakAtBoundary` over the same item plan),
 * exposed as the parity oracle for the Rust layout kernel's
 * `line_break_opportunities`.
 *
 * Returns `{ text, preserveSpaces, opportunities }` where:
 * - `text` is the white-space-normalized, text-transformed string the
 *   opportunities index into (each item is one scalar, so a boundary is a
 *   scalar index);
 * - `preserveSpaces` is the `pre` / `pre-wrap` flag the plan was built with;
 * - `opportunities` is an ascending array of scalar indices `b` (`1 <= b < n`)
 *   meaning a soft break is allowed between scalar `b - 1` and scalar `b`.
 *
 * Purely structural (no metrics provider needed); `whiteSpace: 'nowrap'` /
 * `'pre'` still report the structural opportunities even though `layoutText`
 * never wraps those modes.
 */
export function breakOpportunities(text, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const whiteSpace = normalizeEnum(opts.whiteSpace, WHITE_SPACE_LOOKUP);
  const textTransform = normalizeEnum(opts.textTransform, TEXT_TRANSFORM_LOOKUP);
  const preserveSpaces = whiteSpace === 'pre' || whiteSpace === 'pre-wrap';
  const source = text == null ? '' : String(text);
  const normalized = normalizeWhiteSpaceText(applyTextTransform(source, textTransform), whiteSpace);
  // M401: feature-detected kernel path (text-layout-v1 `air_layout_text_break_opportunities`
  // over a registered FontChain); without a kernel facade the structural JS plan below
  // stays authoritative and unchanged.
  const kernel = resolveTextLayoutKernelOption(
    opts.textLayoutKernel !== undefined ? opts.textLayoutKernel : opts.kernel,
  );
  if (kernel) {
    return {
      text: normalized,
      preserveSpaces,
      opportunities: kernel.breakOpportunities(normalized, { preserveSpaces }),
    };
  }
  const plan = getItemPlan(normalized, preserveSpaces);
  const opportunities = [];
  for (let i = 0; i < plan.n - 1; i += 1) {
    if (plan.breakable[i] === 1) opportunities.push(i + 1);
  }
  return { text: normalized, preserveSpaces, opportunities };
}

function emptyWrapLine(endKind = 'paragraph-end') {
  return { text: '', width: 0, glyphs: [], endKind };
}

function segmentFallbackRunsForReader(text, reader) {
  const runs = [];
  const tracker = createGraphemeTracker();
  const len = text.length;
  let index = 0;
  let clusterStart = 0;
  let clusterCp = -1;
  while (index < len) {
    const unit = text.charCodeAt(index);
    let cp = unit;
    let width = 1;
    if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < len) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = (unit - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000;
        width = 2;
      }
    }
    if (!tracker(cp)) {
      if (clusterCp !== -1) {
        pushReaderCluster(text, clusterStart, index, clusterCp, reader, runs);
      }
      clusterStart = index;
      clusterCp = cp;
    }
    index += width;
  }
  if (clusterCp !== -1) {
    pushReaderCluster(text, clusterStart, index, clusterCp, reader, runs);
  }
  return runs;
}

function pushReaderCluster(text, clusterStart, end, clusterCp, reader, runs) {
  const clusterText = text.slice(clusterStart, end);
  const resolvedId = reader.getFontId(clusterCp);
  const fontId = resolvedId === undefined ? null : resolvedId;
  const last = runs.length > 0 ? runs[runs.length - 1] : null;
  if (last && last.fontId === fontId) {
    last.text += clusterText;
    last.end = end;
    pushClusterCodePoints(clusterText, last.codePoints);
    return;
  }
  const codePoints = [];
  pushClusterCodePoints(clusterText, codePoints);
  runs.push({
    text: clusterText,
    start: clusterStart,
    end,
    codePoints,
    fontId,
    runIndex: runs.length,
  });
}

function computeLayoutWrapCore({
  normalized,
  reader,
  letterSpacing,
  wordSpacing,
  includeKerning,
  preserveSpaces,
  tabStops,
  tabSizePx,
  tabularNumeric,
  canWrap,
  wrapLimit,
  trimEdgeSpaces,
}) {
  // 结构 plan（item 分类/字素簇/断行机会/禁则查表）按 (normalized, preserveSpaces)
  // 持久缓存；每次调用仍以当前 reader 重新量取 advance/kern/fontId。
  const plan = getItemPlan(normalized, preserveSpaces);
  const items = buildItems(plan, reader, letterSpacing, wordSpacing, includeKerning, preserveSpaces, tabStops, tabularNumeric);
  const sameCluster = plan.sameCluster;
  const n = plan.n;
  const kindCol = plan.kind;
  const cpCol = plan.cp;

  // 行内从 start 起逐 item 累加（首字 kern 为 0，不含跨行 kern）；空格 / 制表符 / 词分隔符按 spacingAfter + wordSep 叠加。
  // prefixWidth[k] = items[start..k) 的行内宽度和，累加顺序与逐 item 求和一致（浮点结果逐位相同），
  // 让断行扫描里每个候选断点 O(1) 取宽度。
  const prefixWidth = new Float64Array(n + 1);
  let allStepsNonNegative = true;
  for (let i = 0; i < n; i += 1) {
    if (kindCol[i] === 2) continue;
    const it = items[i];
    const extraSpacing = (it.spacingAfter ? letterSpacing : 0) + (it.wordSep ? wordSpacing : 0);
    const baseAdvance = it.baseAdvance;
    if (baseAdvance + extraSpacing < 0 || baseAdvance + it.kern + extraSpacing < 0) {
      allStepsNonNegative = false;
      break;
    }
  }

  // 行尾禁则回退 / 空白断点的 O(1) 查表与每个边界的软折行机会均只依赖文本结构，
  // 随 plan 缓存复用（计算口径见 computeItemPlan）。
  const { safeEndBefore, prevNonSpaceBefore, openingClusterStart, breakable } = plan;

  let rawLines = [];
  // endKind 记录本行收尾方式供 justify 判定段落末行（CSS Text 3 §7.3）：
  // 'soft-wrap' 软折行（下一行同段续行，可拉伸）；'hard-break' 硬换行前（段落末行，不拉伸）；
  // 'paragraph-end' 文本/段尾收尾（不拉伸）。空行按其后续硬换行计 'hard-break'。
  const lineWrapEps = wrapLimit + WRAP_WIDTH_EPSILON_PX;
  const advanceReader = reader.getAdvance;

  if (n === 0) {
    rawLines.push(emptyWrapLine());
  } else {
    let pos = 0;
    let needTrailingLine = false;
    let guard = 0;
    while (pos < n && guard <= n + 2) {
      guard += 1;
      needTrailingLine = false;
      let start = pos;
      if (trimEdgeSpaces) {
        while (start < n && kindCol[start] === 1) start += 1;
      }
      if (start >= n) {
        // 剩余 item 全是被裁掉的可折叠空格：若它们紧跟在已消费的 hard-break 之后，这一行是空行（仍占一行高度）。
        if (pos > 0 && kindCol[pos - 1] === 2) needTrailingLine = true;
        break;
      }

      if (kindCol[start] === 2) {
        rawLines.push(emptyWrapLine('hard-break'));
        pos = start + 1;
        needTrailingLine = true;
        continue;
      }

      if (!canWrap || wrapLimit === Infinity) {
        let end = start;
        while (end < n && kindCol[end] !== 2) end += 1;
        const hard = end < n;
        let contentEnd = end;
        if (trimEdgeSpaces) {
          while (contentEnd > start && kindCol[contentEnd - 1] === 1) contentEnd -= 1;
        }
        rawLines.push(buildRawLine(items, start, contentEnd, letterSpacing, wordSpacing, reader, false, hard ? 'hard-break' : 'paragraph-end', tabStops, tabSizePx));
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
      // 仅紧急回退使用：合法禁则断点都放不下时，放宽行尾禁则的断点（开括号可留行尾），仅当该断点宽度放得下才记录
      let relaxedBestOpportunity = -1;
      let shyAdvance = -1;
      prefixWidth[start] = 0;
      for (let i = start; i < n; i += 1) {
        if (kindCol[i] === 2) {
          let contentEnd = i;
          if (trimEdgeSpaces) {
            while (contentEnd > start && kindCol[contentEnd - 1] === 1) contentEnd -= 1;
          }
          if (prefixWidth[contentEnd] <= lineWrapEps) {
            chosenEnd = contentEnd;
            nextPos = i + 1;
          }
          break;
        }
        // 制表位模式下 \t 的 baseAdvance 尚未决（undefined）：扫描期按当前行 pen 虚拟展开
        // （不回写 items，避免上一行试探扫描把本行 tab 钉死在错误 pen 上，如 '字（\t字'）；
        // 决行后由 buildRawLine 的 resolveTabAdvances 按行内 pen 一次定案并回写。
        const it = items[i];
        const cp = cpCol[i];
        const pw = prefixWidth[i];
        let stepBase = it.baseAdvance;
        if (tabStops && cp === 0x09 && stepBase === undefined) {
          const nextStop = (Math.floor(pw / tabSizePx) + 1) * tabSizePx;
          stepBase = nextStop - pw;
        }
        prefixWidth[i + 1] = pw + (stepBase === undefined ? 0 : stepBase) + (i > start ? it.kern : 0)
          + (it.spacingAfter ? letterSpacing : 0) + (it.wordSep ? wordSpacing : 0);
        // 软连字符行尾显形时宽度按 U+002D 真实 advance 计：断行宽度探针须与最终排出宽度一致，
        // 否则带 30px 连字符的窄容器会误选该断点并排出超宽行（M748）。
        if (cp === 0x00ad) {
          if (shyAdvance < 0) shyAdvance = Math.max(0, Number(advanceReader(0x2d)) || 0);
          prefixWidth[i + 1] += shyAdvance;
        }
        const isLastItem = i === n - 1;
        if (!isLastItem && breakable[i] !== 1) continue;
        const rawEnd = isLastItem ? n : i + 1;
        let trimmedEnd = rawEnd;
        if (trimEdgeSpaces) {
          while (trimmedEnd > start && kindCol[trimmedEnd - 1] === 1) trimmedEnd -= 1;
        }
        // 行尾禁则：开括号不能留在上一行行尾——把断点回退到尾部开括号（及其前空白）之前，
        // 即把开括号连同后续内容拉到下一行；段落末尾（isLastItem）允许以开括号收尾。
        // 查表 O(1)：trim 模式取最后一个非空白非开括号字符之后；pre-wrap 跳过尾随空白看有效末字符，
        // 连续开括号整簇回退到首个开括号之前（不在簇内反复回退到行首）。
        let strictEnd = trimmedEnd;
        if (!isLastItem) {
          if (trimEdgeSpaces) {
            const safe = safeEndBefore[trimmedEnd];
            strictEnd = safe > start ? safe : start;
          } else {
            const j = prevNonSpaceBefore[trimmedEnd];
            if (j >= start && isProhibitLineEnd(cpCol[j])) {
              const cs = openingClusterStart[j];
              strictEnd = cs > start ? cs : start;
            }
          }
        }
        const pulled = strictEnd < trimmedEnd;
        const trimmedWidth = prefixWidth[trimmedEnd];
        if (strictEnd > start) {
          const w = prefixWidth[strictEnd];
          if (firstOpportunity < 0) firstOpportunity = strictEnd;
          if (w <= lineWrapEps) {
            bestOpportunity = strictEnd;
          }
        } else if (pulled && trimmedEnd > start && firstOpportunity < 0) {
          // 整段行首就是开括号簇、严格回退到行首无法前进：把放宽断点记为紧急首机会（不合并整段）
          firstOpportunity = trimmedEnd;
        }
        if (pulled && trimmedEnd > start) {
          // 合法断点被回退到开括号之前（或开括号就在行首）：保留未回退断点作为紧急回退候选
          if (trimmedWidth <= lineWrapEps) relaxedBestOpportunity = trimmedEnd;
        }
        if (isLastItem) break;
        if (allStepsNonNegative && trimmedWidth > lineWrapEps) {
          // 步进全部非负时后续 trimmedEnd 只会更宽；strictEnd 单调不减，后续不可能再出现
          // 更晚且放得下的合法/紧急断点（同一 strictEnd 也不算更优），立即结束扫描避免 O(n^2)/O(n^3)。
          break;
        }
      }

      if (chosenEnd < 0) {
        let target = -1;
        if (bestOpportunity > start) target = bestOpportunity;
        else if (relaxedBestOpportunity > start) target = relaxedBestOpportunity;
        else if (firstOpportunity > start) {
          // 软连字符收尾的首机会若排出宽度（含显形连字符）超限则整段保留一行，
          // 不把过宽连字符行当唯一出口（M748）；其余首机会沿用既有溢出兜底语义不变。
          const shyEnd = cpCol[firstOpportunity - 1] === 0x00ad;
          if (!shyEnd || prefixWidth[firstOpportunity] <= lineWrapEps) target = firstOpportunity;
        }

        if (target > start) {
          chosenEnd = target;
          nextPos = target;
          if (trimEdgeSpaces) {
            // 行尾可折叠空格被裁掉、不进入下一行（只有空格会被跳过，绝不影响非空格字符）。
            // 行首禁则：若跳过空格后遇到禁则标点，把它们拉回本行并把 chosenEnd 推进到已并入的末尾；
            // 若标点之后又隔着可折叠空格还有禁则标点（如 "世 ！ )"），同样继续拉回，避免裁剪空格后下一行以禁则开头。
            // nextPos 始终只前进到 chosenEnd（跳过空格 + 已并入本行的标点），绝不跳过未输出字符。
            for (;;) {
              while (nextPos < n && kindCol[nextPos] === 1) nextPos += 1;
              if (nextPos < n && kindCol[nextPos] !== 2 && (isProhibitLineStart(cpCol[nextPos]) || isNonstarterCodePoint(cpCol[nextPos]))) {
                // 拉回整个字素簇（标点 + 尾随组合记号如 ，\u0301），绝不把组合记号留在下一行行首。
                do {
                  nextPos += 1;
                } while (nextPos < n && kindCol[nextPos] !== 2 && sameCluster[nextPos - 1]);
                chosenEnd = nextPos;
                continue;
              }
              break;
            }
            // 拉回后 nextPos 可能停在本段末尾的硬换行上（中间隔着被裁掉的可折叠空格）：
            // 直接消费这个硬换行让本行在此结束，避免下一轮把同一个硬换行再当成新行起点生成幻影空行。
            if (nextPos < n && kindCol[nextPos] === 2) nextPos += 1;
          }
        } else {
          let end = start;
          while (end < n && kindCol[end] !== 2) end += 1;
          const hard = end < n;
          chosenEnd = end;
          if (trimEdgeSpaces) {
            while (chosenEnd > start && kindCol[chosenEnd - 1] === 1) chosenEnd -= 1;
          }
          nextPos = hard ? end + 1 : n;
        }
      }

      // 兜底字素簇完整性守卫（CSS Text 3 §5「grapheme clusters must stay together」/ UAX #14 LB9）：
      // 任何软折行路径都不得让 chosenEnd 落在字素簇内部；若落入则推进到该簇末尾（绝不跨硬换行）。
      const sameClusterLen = sameCluster.length;
      while (chosenEnd > start && chosenEnd < n && chosenEnd - 1 < sameClusterLen && sameCluster[chosenEnd - 1]) {
        chosenEnd += 1;
      }
      if (nextPos < chosenEnd) nextPos = chosenEnd;
      if (nextPos <= pos) nextPos = pos + 1;
      // 软折行行尾且末字素簇以软连字符收尾才显形（段末/硬换行前不显形）。
      const endsSoftWrap = chosenEnd < n && kindCol[chosenEnd] !== 2 && cpCol[chosenEnd - 1] === 0x00ad;
      // 本行收尾种类（justify 段落末行判定）：刚消费的 item 是硬换行 => 'hard-break'；
      // 之后还有同段内容 => 'soft-wrap'；已到文本末尾 => 'paragraph-end'。
      const endedAtHardBreak = nextPos > 0 && kindCol[nextPos - 1] === 2;
      const lineEndKind = endedAtHardBreak ? 'hard-break' : (nextPos < n ? 'soft-wrap' : 'paragraph-end');
      rawLines.push(buildRawLine(items, start, chosenEnd, letterSpacing, wordSpacing, reader, endsSoftWrap, lineEndKind, tabStops, tabSizePx));
      needTrailingLine = endedAtHardBreak;
      pos = nextPos;
    }
    if (needTrailingLine) rawLines.push(emptyWrapLine());
  }

  if (rawLines.length === 0) rawLines.push(emptyWrapLine());

  // M913 exposed runs (only for fallback-capable providers): grapheme-safe
  // grouping by per-code-point fontId over the normalized visual text.
  // Provider-less glyphs keep the legacy shape (no `runs`, no per-glyph fontId).
  const fallbackRuns = reader.getFontId ? segmentFallbackRunsForReader(normalized, reader) : undefined;
  return { rawLines, fallbackRuns };
}

function copyObjectWith(source, key, value) {
  const out = {};
  const keys = Object.keys(source);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    out[k] = source[k];
  }
  out[key] = value;
  return out;
}

const HIDDEN_GLYPH_DESCRIPTOR = Object.freeze({ value: true, enumerable: false, writable: true, configurable: true });

export function layoutText(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawInputText = opts.text == null ? '' : String(opts.text);
  const font = opts.font && typeof opts.font === 'object' ? opts.font : {};
  const fontSizePx = parsePxNumber(font.sizePx !== undefined ? font.sizePx : font.fontSize, 16, 16, false);
  const letterSpacing = parsePxNumber(opts.letterSpacing, fontSizePx, 0, false, true);
  const wordSpacing = parsePxNumber(opts.wordSpacing, fontSizePx, 0, false, true);
  const whiteSpace = normalizeEnum(opts.whiteSpace, WHITE_SPACE_LOOKUP);
  const textAlign = normalizeEnum(opts.textAlign, TEXT_ALIGN_LOOKUP);
  const textTransform = normalizeEnum(opts.textTransform, TEXT_TRANSFORM_LOOKUP);
  const fontKerningOpt = opts.fontKerning !== undefined ? opts.fontKerning : font.fontKerning;
  const fontKerningDisabled = fontKerningOpt === false
    || (typeof fontKerningOpt === 'string' && fontKerningOpt.trim().toLowerCase() === 'none');
  const includeKerning = !fontKerningDisabled && opts.includeKerning !== false && opts.kerning !== false;

  const resolvedMetricsProvider = resolveLayoutMetricsProvider(opts);
  const fontProto = Object.getPrototypeOf(font);
  const plainFont = (fontProto === Object.prototype || fontProto === null)
    && Object.keys(font).length === Object.getOwnPropertyNames(font).length;
  const fontSpec = plainFont ? font : copyObjectWith(font, 'sizePx', fontSizePx);
  const reader = makeMetricReader(resolvedMetricsProvider, fontSpec, fontSizePx);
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
  // tab-size（CSS Text 3 §4.2）：显式 opts.tabSize（px 数值 / 'Npx' / 'Nem' / '%'，也接受
  // opts.font.tabSize 兜底）>0 时启用制表位展开，缺省 8 个空格宽；显式 0 关闭并走 provider
  // advance（旧契约：返回对象不回显 tabSize 字段）。非 pre / pre-wrap 模式下 tab 已折叠为空格，
  // 制表位无对象，tabSize 仍按缺省/显式值在 pre 时生效（pre 也保留制表符）。
  // 数值与 'N' 字符串直接按 px 解释（parsePxNumber 对裸数字不乘倍数）；'2em'/'50%' 见 parsePxNumber。
  // 须在 buildItems 前定案：buildItems 据此决定保留 tab 的 baseAdvance 是否留空待行内重排。
  // 缺省停宽只在需要时（保留模式且未显式传值）才查询一次空格度量——普通文本不额外打扰 provider
  // （M586/M607 的「按唯一码点备忘」计数契约：无空格文本不应多一针 cp=0x20 查询）。
  const rawTabSize = opts.tabSize !== undefined ? opts.tabSize : font.tabSize;
  let tabSizePx = 0;
  if (preserveSpaces) {
    const defaultTabPx = 8 * Math.max(0, Number(reader.getAdvance(0x20)) || 0);
    tabSizePx = rawTabSize !== undefined
      ? parsePxNumber(rawTabSize, fontSizePx, defaultTabPx, false)
      : defaultTabPx;
  }
  const tabStops = preserveSpaces && tabSizePx > 0;
  // M1001: 有效 tabular-nums 请求（font-feature-settings tnum > fontVariantNumeric >
  // font-variant 简写）时在 buildItems 内等宽化数字 baseAdvance；未请求/非法声明时
  // 传入 false，排版与既有 provider 度量逐位不变。
  const tabularNumeric = effectiveTabularNumericRequested(font);
  // 有界折行核心缓存：命中时跳过 buildItems（provider 量取）、断行扫描与 fallback
  // runs 分组，仅把冻结的纯数据 rawLines/runs 映射为全新 line/glyph/run 对象返回。
  // key 覆盖完整文本、全部折行参数、字体 face、provider 身份/版本/度量指纹，任何
  // 输入变化都会得到新 key 并重算。超长文本或不可稳定序列化的输入直接不走缓存。
  const memoKey = rawInputText.length <= LAYOUT_WRAP_MEMO_MAX_TEXT_LENGTH
    && normalized.length <= LAYOUT_WRAP_MEMO_MAX_TEXT_LENGTH
    ? buildLayoutWrapMemoKey(
      resolvedMetricsProvider,
      reader,
      rawInputText,
      textTransform,
      whiteSpace,
      textAlign,
      fontSizePx,
      letterSpacing,
      wordSpacing,
      lineHeightPx,
      maxWidth,
      canWrap,
      preserveSpaces,
      includeKerning,
      tabStops,
      tabSizePx,
      tabularNumeric,
      reader.getFontId !== undefined,
      opts.locale,
      opts.direction,
    )
    : null;
  const memoEntry = memoKey === null ? undefined : getLayoutWrapMemo(memoKey);
  let rawLines;
  let fallbackRuns;
  if (memoEntry !== undefined) {
    rawLines = memoEntry.rawLines;
    fallbackRuns = memoEntry.fallbackRuns === undefined ? undefined : cloneFallbackRuns(memoEntry.fallbackRuns);
  } else {
    const computed = computeLayoutWrapCore({
      normalized,
      reader,
      letterSpacing,
      wordSpacing,
      includeKerning,
      preserveSpaces,
      tabStops,
      tabSizePx,
      tabularNumeric,
      canWrap,
      wrapLimit,
      trimEdgeSpaces,
    });
    rawLines = computed.rawLines;
    fallbackRuns = computed.fallbackRuns;
    if (memoKey !== null) setLayoutWrapMemo(memoKey, rawLines, fallbackRuns, normalized.length);
  }

  let contentWidth = 0;
  for (let li = 0; li < rawLines.length; li += 1) {
    contentWidth = Math.max(contentWidth, rawLines[li].width);
  }
  const fixedWidth = opts.width !== undefined && opts.width !== null
    ? parsePxNumber(opts.width, fontSizePx, NaN, false)
    : NaN;
  // 对齐盒宽度：优先 options.width，否则有限 maxWidth（CSS 容器宽度约束），否则内容最大行宽。
  const alignWidth = Number.isFinite(fixedWidth) && fixedWidth >= 0
    ? fixedWidth
    : (maxWidth !== Infinity ? maxWidth : contentWidth);
  const rectWidth = textAlign === 'center' || textAlign === 'right' || textAlign === 'justify'
    ? Math.max(contentWidth, alignWidth)
    : (Number.isFinite(fixedWidth) && fixedWidth >= 0 ? Math.max(contentWidth, fixedWidth) : contentWidth);

  const lines = new Array(rawLines.length);
  let glyphCount = 0;
  const halfLeading = (lineHeightPx - (ascentPx + descentPx)) / 2;
  for (let lineIndex = 0; lineIndex < rawLines.length; lineIndex += 1) {
    const rl = rawLines[lineIndex];
    const lineTop = lineIndex * lineHeightPx;
    const baselineY = lineTop + halfLeading + ascentPx;
    // M940/M1222: center/right alignment measures the folded (untrimmed) width —
    // letterSpacing on the last cluster stays in the extent, exactly like
    // line.width. Chrome puts centred/right letter-spaced pens on the
    // untrimmed geometry (M940 headless Range rects; trailingTrim stays
    // informational only and never subtracts). Subtracting
    // one step here (r1 of M1222) put capped/host layoutText at odds with
    // the layout host's finishLine/intrinsic (67.59/135.19 vs 68.2), and made an
    // unbounded centred line report x = ls/2 instead of 0, which the host
    // reads as host-aligned. FN ink centring is explained by
    // text-indent == letter-spacing (+indent/2 on a centred first line);
    // BB .title-en is left-aligned. Do not trim the alignment extent here.
    let xOffset = 0;
    if (textAlign === 'center') xOffset = (alignWidth - rl.width) / 2;
    else if (textAlign === 'right') xOffset = alignWidth - rl.width;
    if (xOffset === 0) xOffset = 0; // normalize -0 produced by (W - W) edge cases

    // text-align: justify（CSS Text 3 §7.3）：仅软折行收尾的非段落末行参与拉伸——硬换行前
    // （endKind 'hard-break'）与段尾/末行（'paragraph-end'/末行）都是段落末行，不得拉伸。
    // 展开点只有 kind 'space' 的 U+0020 空格（生字形 justifySpace 标记）：NBSP 等 GL 词分隔符
    // 与定宽空格不是软换行机会，浏览器亦不为其分配对齐空间，故不计数、不吸收 justifyExtra。
    // pre-wrap 保留行尾空格时，行尾连续空格块不作展开点（对齐空间只分摊到行内空格）；
    // 只剩行尾空格的行（如仅空格行）整体不拉伸，避免纯空白行被胀到对齐宽。
    // 拉伸量按「每空格等额」分摊，行宽精确到 alignWidth；glyph.advancePx 本身不变，
    // 分摊量记在空格字形的 justifyExtra 上供上层取证（x 仍按 pen + advancePx + justifyExtra 连续）。
    const isLastLine = lineIndex === rawLines.length - 1;
    const canJustify = textAlign === 'justify' && !isLastLine && rl.endKind === 'soft-wrap';
    let justifyExtra = 0;
    let justifyCount = 0;
    let justifyLastEligible = -1;
    const rawGlyphs = rl.glyphs;
    if (canJustify) {
      for (let gi = rawGlyphs.length - 1; gi >= 0; gi -= 1) {
        if (!rawGlyphs[gi].justifySpace) { justifyLastEligible = gi; break; }
      }
      for (let gi = 0; gi <= justifyLastEligible; gi += 1) {
        if (rawGlyphs[gi].justifySpace) justifyCount += 1;
      }
      if (justifyCount > 0 && alignWidth > rl.width) justifyExtra = (alignWidth - rl.width) / justifyCount;
    }
    const glyphs = new Array(rawGlyphs.length);
    glyphCount += rawGlyphs.length;
    let penX = xOffset;
    const hasJustify = justifyExtra > 0;
    for (let gi = 0; gi < rawGlyphs.length; gi += 1) {
      const g = rawGlyphs[gi];
      let extra = 0;
      if (hasJustify && g.justifySpace && gi <= justifyLastEligible) extra = justifyExtra;
      const glyph = {
        codePoint: g.codePoint,
        char: g.char,
        advancePx: g.advancePx,
        x: penX,
        lineIndex,
      };
      if (g.fontId !== undefined) glyph.fontId = g.fontId;
      penX += g.advancePx + extra;
      if (extra > 0) glyph.justifyExtra = extra;
      if (g.hidden) {
        Object.defineProperty(glyph, 'hidden', HIDDEN_GLYPH_DESCRIPTOR);
      }
      glyphs[gi] = glyph;
    }

    const lineObj = {
      text: rl.text,
      visualText: rl.text,
      width: justifyExtra > 0 ? alignWidth : rl.width,
      height: lineHeightPx,
      baselineY,
      x: xOffset,
      y: lineTop,
      lineTop,
      lineIndex,
      glyphs,
    };
    if (justifyExtra > 0) lineObj.justifyExtra = justifyExtra;
    lines[lineIndex] = lineObj;
  }



  const rectHeight = lines.length * lineHeightPx;
  const result = {
    text: rawInputText,
    originalText: rawInputText,
    visualText: visualFullText,
  };
  if (fallbackRuns) result.runs = fallbackRuns;
  result.lines = lines;
  result.rect = { width: rectWidth, height: rectHeight };
  result.width = rectWidth;
  result.height = rectHeight;
  result.lineHeightPx = lineHeightPx;
  result.ascentPx = ascentPx;
  result.descentPx = descentPx;
  result.glyphCount = glyphCount;
  result.whiteSpace = whiteSpace;
  result.textAlign = textAlign;
  result.textTransform = textTransform;
  result.letterSpacing = letterSpacing;
  result.wordSpacing = wordSpacing;
  if (tabStops) result.tabSize = tabSizePx;
  return result;
}

function buildRawLine(items, start, contentEnd, letterSpacing, wordSpacing, reader = null, softWrapEnd = false, endKind = 'paragraph-end', tabStops = false, tabSizePx = 0) {
  // 制表位模式：先按 [start, contentEnd) 行内区间展开 \t 的 baseAdvance（就地回写 items，
  // 供本次建行与后续扫描的 prefixWidth 复用同一 pen 口径），再逐项建行。回写对后续行无影响：
  // 已决行区间不重访，未决区间仍为 undefined 将在决行时展开。
  if (tabStops && tabSizePx > 0) resolveTabAdvances(items, start, contentEnd, tabSizePx, letterSpacing, wordSpacing);
  let pen = 0;
  let textOut = '';
  const glyphCapacity = contentEnd > start ? contentEnd - start : 0;
  const glyphs = new Array(glyphCapacity);
  let glyphCount = 0;
  for (let i = start; i < contentEnd; i += 1) {
    const it = items[i];
    if (it.kind === 'hard-break') break;
    const atSoftWrapEnd = softWrapEnd && i === contentEnd - 1;
    if (atSoftWrapEnd && it.cp === 0x00ad) {
      // 软连字符恰在软折行行尾：替换为可见连字符字形（codePoint 0x2d，advance 取 provider
      // 对 U+002D 的真实度量；无 reader 时退化为 0）。行内/段末的软连字符保持不可见零宽。
      let hyphAdvance = Math.max(0, reader ? Number(reader.getAdvance(0x2d)) : 0);
      if (!Number.isFinite(hyphAdvance)) hyphAdvance = 0;
      const advancePx = hyphAdvance + (it.spacingAfter ? letterSpacing : 0);
      const glyph = { codePoint: 0x2d, char: '-', advancePx, relX: pen, hidden: false, softHyphen: true, justifySpace: false, spacingAfter: !!it.spacingAfter };
      if (reader && reader.getFontId) {
        const hyphFontId = reader.getFontId(0x2d);
        if (hyphFontId !== undefined) glyph.fontId = hyphFontId;
      }
      glyphs[glyphCount] = glyph;
      glyphCount += 1;
      textOut += '-';
      pen += advancePx;
      continue;
    }
    const kern = i > start ? it.kern : 0;
    const advancePx = it.baseAdvance + kern + (it.spacingAfter ? letterSpacing : 0) + (it.wordSep ? wordSpacing : 0);
    const glyph = {
      codePoint: it.cp,
      char: it.char,
      advancePx,
      relX: pen,
      hidden: !!it.hidden,
      justifySpace: it.kind === 'space',
      spacingAfter: !!it.spacingAfter,
    };
    if (it.fontId !== undefined) glyph.fontId = it.fontId;
    glyphs[glyphCount] = glyph;
    glyphCount += 1;
    textOut += it.char;
    pen += advancePx;
  }
  if (glyphCount !== glyphCapacity) glyphs.length = glyphCount;
  return { text: textOut, width: pen, glyphs, endKind };
}

// ---------------------------------------------------------------------------
// M401 TEXT-1 kernel adapter: `text-layout-v1` (crates/audit-layout-kernel/
// src/text_layout.rs, Cargo feature `text-layout-v1 = ["abi-v2"]`, 5 additive
// `air_layout_text_*` exports, 0 imports; linked into the single unified core
// `crates/audit-core` ABI 5 wasm via `core_embed` — wasm path pinned by
// `CORE_WASM_RELATIVE_PATH` in `core-loader.mjs`, export surface pinned by
// `CORE_FUNCTION_EXPORTS_V5` / `CORE_REQUIRED_EXPORTS_V5`; the unified core dist
// carries them, and a host-injected core without the additive surface is
// feature-detected as unavailable). The JS implementation above stays
// the oracle and the default path; the kernel path is used when a host injects
// a facade created by `createTextLayoutKernel(...)` (or registers a default
// via `setDefaultTextLayoutKernel`; font-engine does so by default when its
// unified-core exports carry the surface). A wasm build without the additive
// surface is detected as unavailable and every entry point keeps its pure-JS
// behavior.
//
// ABI contract (crates/audit-layout-kernel/README.md §M389):
//   - `air_layout_text_abi_version()` -> 1;
//   - `air_layout_text_cluster_boundaries(text_ptr, text_len, out_ptr, out_cap, out_count_ptr)`;
//   - `air_layout_text_break_opportunities(handle, font_asset_id, text_ptr, text_len, preserve_spaces, out_ptr, out_cap, out_count_ptr)`;
//   - `air_layout_text_kinsoku_intervals(handle, font_asset_id, kind, out_ptr, out_cap, out_count_ptr)`;
//   - `air_layout_text_measure(handle, font_asset_id, text_ptr, text_len, options_ptr, out_advances_ptr, out_advances_cap, out_count_ptr, out_metrics_ptr)`.
//
// All pointers are validated by the kernel against the shared `audit-arena`
// Layout slot span (null -> 29, misaligned -> 30, out-of-range/stale -> 43);
// the adapter stages every call through `air_layout_input_ensure_capacity`
// (one reset per call, fresh views from the live `memory.buffer`) and treats
// non-zero status as fail-closed `TextLayoutKernelError`. Pure JS +
// WebAssembly only: no Node built-ins, no TextEncoder/TextDecoder, no host
// globals, LF endings.
// ---------------------------------------------------------------------------

export const TEXT_LAYOUT_KERNEL_ABI = Object.freeze({
  FEATURE: 'text-layout-v1',
  ABI_VERSION: 1,
  FUNCTIONS: Object.freeze([
    'air_layout_text_abi_version',
    'air_layout_text_cluster_boundaries',
    'air_layout_text_break_opportunities',
    'air_layout_text_kinsoku_intervals',
    'air_layout_text_measure',
  ]),
  SESSION_FUNCTIONS: Object.freeze([
    'air_layout_session_new',
    'air_layout_session_free',
    'air_layout_register_font_asset',
    'air_layout_input_ensure_capacity',
    'air_layout_input_capacity',
  ]),
  OPTIONS_BYTES: 32,
  METRICS_BYTES: 32,
  DEFAULT_TAB_SIZE: 8,
  FLAG_APPLY_KERNING: 1 << 0,
  FLAG_CLUSTER_LETTER_SPACING: 1 << 1,
  FLAG_TABULAR_NUMERIC: 1 << 2,
  FLAG_KNOWN_MASK: (1 << 0) | (1 << 1) | (1 << 2),
  // typed StyleRecord v2 word 80 WHITE_SPACE enum codes (0 = unset sentinel
  // -> Normal, then 1..6; `break-spaces` (6) maps to the kernel PreWrap mode).
  WHITE_SPACE_CODES: Object.freeze({
    normal: 1,
    nowrap: 2,
    pre: 3,
    'pre-wrap': 4,
    'pre-line': 5,
    'break-spaces': 6,
  }),
  KINSOKU_KINDS: Object.freeze({ 'prohibit-start': 0, 'prohibit-end': 1 }),
  STATUS: Object.freeze({
    OK: 0,
    INVALID_FONT_ASSET_ID: 22,
    FONT_ASSET_MISSING: 23,
    FONT_ASSET_DECODE: 24,
    FONT_ADVANCE: 25,
    EMPTY_FONT_CHAIN: 26,
    NULL_POINTER: 29,
    MISALIGNED_POINTER: 30,
    CAPACITY_EXCEEDED: 31,
    INVALID_HANDLE: 32,
    SESSION_NOT_READY: 33,
    INVALID_RECORD: 36,
    FONT_RUN: 39,
    ARENA_POINTER: 43,
  }),
  STATUS_NAMES: Object.freeze({
    0: 'OK',
    22: 'INVALID_FONT_ASSET_ID',
    23: 'FONT_ASSET_MISSING',
    24: 'FONT_ASSET_DECODE',
    25: 'FONT_ADVANCE',
    26: 'EMPTY_FONT_CHAIN',
    29: 'NULL_POINTER',
    30: 'MISALIGNED_POINTER',
    31: 'CAPACITY_EXCEEDED',
    32: 'INVALID_HANDLE',
    33: 'SESSION_NOT_READY',
    36: 'INVALID_RECORD',
    39: 'FONT_RUN',
    43: 'ARENA_POINTER',
  }),
});

export const TEXT_LAYOUT_KERNEL_ERROR = Object.freeze({
  INVALID_SOURCE: 'TEXT_LAYOUT_KERNEL_INVALID_SOURCE',
  MISSING_EXPORTS: 'TEXT_LAYOUT_KERNEL_MISSING_EXPORTS',
  ABI_VERSION_MISMATCH: 'TEXT_LAYOUT_KERNEL_ABI_VERSION',
  MEMORY_INVALID: 'TEXT_LAYOUT_KERNEL_MEMORY_INVALID',
  SESSION_FAILED: 'TEXT_LAYOUT_KERNEL_SESSION_FAILED',
  FONT_REGISTER_FAILED: 'TEXT_LAYOUT_KERNEL_FONT_REGISTER_FAILED',
  INVALID_ARGUMENT: 'TEXT_LAYOUT_KERNEL_INVALID_ARGUMENT',
  INPUT_STAGE_FAILED: 'TEXT_LAYOUT_KERNEL_INPUT_STAGE_FAILED',
  EXPORT_CALL_FAILED: 'TEXT_LAYOUT_KERNEL_EXPORT_CALL_FAILED',
  KERNEL_STATUS: 'TEXT_LAYOUT_KERNEL_STATUS',
  INVALID_RESULT: 'TEXT_LAYOUT_KERNEL_INVALID_RESULT',
  DISPOSED: 'TEXT_LAYOUT_KERNEL_DISPOSED',
});

export class TextLayoutKernelError extends Error {
  constructor(message, code, details = undefined) {
    super(message);
    this.name = 'TextLayoutKernelError';
    this.code = code;
    this.errorCode = code;
    if (details && typeof details === 'object') {
      for (const key of Object.keys(details)) {
        if (key !== 'name' && key !== 'message' && details[key] !== undefined) this[key] = details[key];
      }
      this.details = Object.freeze({ ...details });
    }
  }
}

function textLayoutKernelError(message, code, details = undefined) {
  return new TextLayoutKernelError(message, code, details);
}

function isKernelObjectLike(value) {
  return Boolean(value) && (typeof value === 'object' || typeof value === 'function');
}

function safeReadKernelProperty(target, key) {
  try {
    return { ok: true, value: target[key] };
  } catch (_error) {
    return { ok: false, value: undefined };
  }
}

function readKernelFunction(exportsTable, name) {
  if (!isKernelObjectLike(exportsTable)) return null;
  const probe = safeReadKernelProperty(exportsTable, name);
  return probe.ok && typeof probe.value === 'function' ? probe.value : null;
}

function readKernelMemory(candidate) {
  if (!isKernelObjectLike(candidate)) return null;
  const bufferProbe = safeReadKernelProperty(candidate, 'buffer');
  if (!bufferProbe.ok || !isKernelObjectLike(bufferProbe.value)) return null;
  const lengthProbe = safeReadKernelProperty(bufferProbe.value, 'byteLength');
  if (!lengthProbe.ok || typeof lengthProbe.value !== 'number'
    || !Number.isFinite(lengthProbe.value) || lengthProbe.value <= 0) {
    return null;
  }
  return candidate;
}

const TEXT_LAYOUT_KERNEL_INJECTION_KEYS = Object.freeze([
  'textLayoutExports', 'layoutExports', 'wasmExports', 'layoutWasmExports', 'exports', 'coreExports',
  'textLayoutCore', 'layoutCore', 'core', 'unifiedCore',
  'layoutInstance', 'wasmInstance', 'layoutWasmInstance', 'instance',
]);
const TEXT_LAYOUT_KERNEL_MEMORY_KEYS = Object.freeze([
  'memory', 'sharedMemory', 'wasmMemory', 'layoutMemory', 'coreMemory',
]);

// A raw layout wasm exports table (even a reduced core build without the
// additive text-layout surface) carries base `air_layout_*` functions; an
// injection options bag / wrapper does not.
function looksLikeRawLayoutExportsTable(value) {
  if (!isKernelObjectLike(value)) return false;
  const nested = safeReadKernelProperty(value, 'exports');
  if (nested.ok && isKernelObjectLike(nested.value)) return false;
  const instance = safeReadKernelProperty(value, 'instance');
  if (instance.ok && isKernelObjectLike(instance.value)) return false;
  let keys = [];
  try {
    keys = Object.keys(value);
  } catch (_error) {
    keys = [];
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key.startsWith('air_layout_') && typeof safeReadKernelProperty(value, key).value === 'function') {
      return true;
    }
  }
  return false;
}

function isKernelOptionsBag(value) {
  return isKernelObjectLike(value) && !looksLikeRawLayoutExportsTable(value);
}

// Normalize a wasm exports table / `{ exports, memory }` wrapper / wasm Instance
// / injection options bag to `{ exportsTable, memory }`. Never throws.
function unwrapTextLayoutKernelSource(value, depth = 0) {
  if (!isKernelObjectLike(value) || depth > 4) return null;
  const direct = safeReadKernelProperty(value, 'air_layout_text_abi_version');
  if (direct.ok && typeof direct.value === 'function') {
    return {
      exportsTable: value,
      memory: readKernelMemory(safeReadKernelProperty(value, 'memory').value),
    };
  }
  const nested = safeReadKernelProperty(value, 'exports');
  if (nested.ok && isKernelObjectLike(nested.value)) {
    const wrapperMemory = safeReadKernelProperty(value, 'memory');
    const memoryCandidate = wrapperMemory.ok && wrapperMemory.value !== undefined
      ? wrapperMemory.value
      : safeReadKernelProperty(nested.value, 'memory').value;
    return { exportsTable: nested.value, memory: readKernelMemory(memoryCandidate) };
  }
  const instance = safeReadKernelProperty(value, 'instance');
  if (instance.ok && isKernelObjectLike(instance.value)) {
    const instanceExports = safeReadKernelProperty(instance.value, 'exports');
    if (instanceExports.ok && isKernelObjectLike(instanceExports.value)) {
      const wrapperMemory = safeReadKernelProperty(value, 'memory');
      const memoryCandidate = wrapperMemory.ok && wrapperMemory.value !== undefined
        ? wrapperMemory.value
        : safeReadKernelProperty(instanceExports.value, 'memory').value;
      return { exportsTable: instanceExports.value, memory: readKernelMemory(memoryCandidate) };
    }
  }
  for (let i = 0; i < TEXT_LAYOUT_KERNEL_INJECTION_KEYS.length; i += 1) {
    const key = TEXT_LAYOUT_KERNEL_INJECTION_KEYS[i];
    const probe = safeReadKernelProperty(value, key);
    if (!probe.ok || !isKernelObjectLike(probe.value) || probe.value === value) continue;
    const inner = unwrapTextLayoutKernelSource(probe.value, depth + 1);
    if (!inner) continue;
    let memory = inner.memory;
    if (!memory) {
      for (let m = 0; m < TEXT_LAYOUT_KERNEL_MEMORY_KEYS.length; m += 1) {
        const memProbe = safeReadKernelProperty(value, TEXT_LAYOUT_KERNEL_MEMORY_KEYS[m]);
        if (memProbe.ok && readKernelMemory(memProbe.value)) {
          memory = memProbe.value;
          break;
        }
      }
    }
    return { exportsTable: inner.exportsTable, memory };
  }
  if (looksLikeRawLayoutExportsTable(value)) {
    return {
      exportsTable: value,
      memory: readKernelMemory(safeReadKernelProperty(value, 'memory').value),
    };
  }
  return null;
}

/**
 * Feature-detect the layout kernel `text-layout-v1` additive surface: true iff
 * the given wasm binding (exports table, `{ exports, memory }` wrapper, wasm
 * Instance or injection options bag) exposes all 5 `air_layout_text_*` exports.
 * Pure presence check — never calls into wasm and never throws; a binding that
 * lacks the additive surface (e.g. a reduced layout export table) returns false.
 */
export function hasTextLayoutKernelExports(source) {
  const resolved = unwrapTextLayoutKernelSource(source);
  if (!resolved) return false;
  for (let i = 0; i < TEXT_LAYOUT_KERNEL_ABI.FUNCTIONS.length; i += 1) {
    if (readKernelFunction(resolved.exportsTable, TEXT_LAYOUT_KERNEL_ABI.FUNCTIONS[i]) === null) {
      return false;
    }
  }
  return true;
}

/**
 * Non-throwing feature-detection probe for the `text-layout-v1` kernel
 * surface. Returns a frozen `{ available, abiVersion, missing,
 * missingSessionExports, reason }`:
 * - `reason: 'missing-exports'` when any `air_layout_text_*` export is absent
 *   (the committed default dist);
 * - `reason: 'abi-version-mismatch'` when `air_layout_text_abi_version()`
 *   returns anything other than 1;
 * - `reason: 'memory-invalid'` when no non-empty wasm memory is attached;
 * - `available: true` with `missing: []` when the full surface is present.
 */
export function detectTextLayoutKernel(source) {
  const resolved = unwrapTextLayoutKernelSource(source);
  if (!resolved) {
    return Object.freeze({
      available: false,
      abiVersion: null,
      missing: TEXT_LAYOUT_KERNEL_ABI.FUNCTIONS.slice(),
      missingSessionExports: TEXT_LAYOUT_KERNEL_ABI.SESSION_FUNCTIONS.slice(),
      reason: 'invalid-source',
    });
  }
  const missing = [];
  for (let i = 0; i < TEXT_LAYOUT_KERNEL_ABI.FUNCTIONS.length; i += 1) {
    const name = TEXT_LAYOUT_KERNEL_ABI.FUNCTIONS[i];
    if (readKernelFunction(resolved.exportsTable, name) === null) missing.push(name);
  }
  const missingSessionExports = TEXT_LAYOUT_KERNEL_ABI.SESSION_FUNCTIONS.filter(
    (name) => readKernelFunction(resolved.exportsTable, name) === null,
  );
  if (missing.length > 0) {
    return Object.freeze({
      available: false,
      abiVersion: null,
      missing,
      missingSessionExports,
      reason: 'missing-exports',
    });
  }
  let abiVersion = null;
  try {
    const raw = resolved.exportsTable.air_layout_text_abi_version();
    abiVersion = typeof raw === 'number' && Number.isInteger(raw) ? raw : null;
  } catch (_error) {
    return Object.freeze({
      available: false,
      abiVersion: null,
      missing: [],
      missingSessionExports,
      reason: 'abi-version-threw',
    });
  }
  if (abiVersion !== TEXT_LAYOUT_KERNEL_ABI.ABI_VERSION) {
    return Object.freeze({
      available: false,
      abiVersion,
      missing: [],
      missingSessionExports,
      reason: 'abi-version-mismatch',
    });
  }
  const memory = resolved.memory
    || readKernelMemory(safeReadKernelProperty(resolved.exportsTable, 'memory').value);
  if (!memory) {
    return Object.freeze({
      available: false,
      abiVersion,
      missing: [],
      missingSessionExports,
      reason: 'memory-invalid',
    });
  }
  return Object.freeze({
    available: true,
    abiVersion,
    missing: [],
    missingSessionExports,
    reason: null,
  });
}

function normalizeKernelFontAssetBytes(value) {
  if (value === undefined || value === null) return null;
  if (value instanceof ArrayBuffer) {
    return value.byteLength > 0 ? new Uint8Array(value) : null;
  }
  if (ArrayBuffer.isView(value)) {
    const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return view.byteLength > 0 ? view : null;
  }
  return null;
}

function normalizeKernelKinsokuKind(kind) {
  if (kind === 0 || kind === 1) return kind;
  if (typeof kind === 'string') {
    const key = kind.trim().toLowerCase();
    if (key === 'start' || key === 'prohibit-start' || key === 'prohibit_start') return 0;
    if (key === 'end' || key === 'prohibit-end' || key === 'prohibit_end') return 1;
  }
  return null;
}

// keyword string / typed StyleRecord v2 word 80 code -> kernel white_space code
// (0 unset sentinel -> Normal, 1 normal, 2 nowrap, 3 pre, 4 pre-wrap,
// 5 pre-line, 6 break-spaces -> PreWrap); unknown -> null.
function normalizeKernelWhiteSpaceCode(whiteSpace) {
  if (whiteSpace === undefined || whiteSpace === null) {
    return TEXT_LAYOUT_KERNEL_ABI.WHITE_SPACE_CODES.normal;
  }
  if (typeof whiteSpace === 'number' && Number.isInteger(whiteSpace)) {
    return whiteSpace >= 0 && whiteSpace <= 6 ? whiteSpace : null;
  }
  if (typeof whiteSpace === 'string') {
    const key = whiteSpace.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(TEXT_LAYOUT_KERNEL_ABI.WHITE_SPACE_CODES, key)) {
      return TEXT_LAYOUT_KERNEL_ABI.WHITE_SPACE_CODES[key];
    }
    if (key === 'prewrap' || key === 'pre_wrap') return TEXT_LAYOUT_KERNEL_ABI.WHITE_SPACE_CODES['pre-wrap'];
    if (key === 'preline' || key === 'pre_line') return TEXT_LAYOUT_KERNEL_ABI.WHITE_SPACE_CODES['pre-line'];
    if (key === 'breakspaces' || key === 'break_spaces') return TEXT_LAYOUT_KERNEL_ABI.WHITE_SPACE_CODES['break-spaces'];
  }
  return null;
}

function kernelScalarCount(text) {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

// Strict UTF-8 encoding without TextEncoder (lone surrogates -> U+FFFD, the
// same convention as the kernel-side surrogate handling).
function encodeKernelUtf8(text) {
  const len = text.length;
  const out = new Uint8Array(len * 3);
  let n = 0;
  for (let i = 0; i < len; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      if (i + 1 < len) {
        const low = text.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
          i += 1;
        } else {
          cp = 0xfffd;
        }
      } else {
        cp = 0xfffd;
      }
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      cp = 0xfffd;
    }
    if (cp < 0x80) {
      out[n] = cp;
      n += 1;
    } else if (cp < 0x800) {
      out[n] = 0xc0 | (cp >> 6);
      out[n + 1] = 0x80 | (cp & 0x3f);
      n += 2;
    } else if (cp < 0x10000) {
      out[n] = 0xe0 | (cp >> 12);
      out[n + 1] = 0x80 | ((cp >> 6) & 0x3f);
      out[n + 2] = 0x80 | (cp & 0x3f);
      n += 3;
    } else {
      out[n] = 0xf0 | (cp >> 18);
      out[n + 1] = 0x80 | ((cp >> 12) & 0x3f);
      out[n + 2] = 0x80 | ((cp >> 6) & 0x3f);
      out[n + 3] = 0x80 | (cp & 0x3f);
      n += 4;
    }
  }
  return n === out.length ? out : out.subarray(0, n);
}

function kernelStatusError(exportName, status, context = undefined) {
  const code = status >>> 0;
  const statusName = TEXT_LAYOUT_KERNEL_ABI.STATUS_NAMES[code] || 'UNKNOWN_STATUS';
  return textLayoutKernelError(
    `text-layout kernel ${exportName} failed with status ${code} (${statusName})`,
    TEXT_LAYOUT_KERNEL_ERROR.KERNEL_STATUS,
    { exportName, status: code, statusName, ...(context && typeof context === 'object' ? context : {}) },
  );
}

/**
 * Build a `text-layout-v1` kernel facade over an injected wasm binding.
 *
 * `source` accepts a raw exports table, a `{ exports, memory }` wrapper, a
 * wasm Instance, or an injection options bag (`textLayoutExports` /
 * `layoutExports` / `exports` / `layoutCore` / ...). `options` accepts:
 * - `fontAssetBytes` (Uint8Array | ArrayBuffer; FAF1 FontAsset bytes, also
 *   accepted as `faf1Bytes` / `fontAsset` / `fontBytes`) registered through
 *   `air_layout_register_font_asset` under `fontAssetId` (default 1);
 * - `fontAssetId` to reuse an asset already registered in the session;
 * - `sessionHandle` / `handle` to reuse an existing layout session (the facade
 *   then does not free it on `dispose()`).
 *
 * Missing exports / wrong `air_layout_text_abi_version()` / invalid memory /
 * missing session or arena exports fail closed with `TextLayoutKernelError`.
 * The returned facade exposes `{ available, abiVersion, disposed, handle,
 * fontAssetId, exports, memory, clusterBoundaries(text),
 * breakOpportunities(text, { preserveSpaces | whiteSpace }),
 * kinsokuIntervals(kind), measure(text, options), dispose() }`.
 *
 * `breakOpportunities` / `kinsokuIntervals` / `measure` require a registered
 * font asset; `clusterBoundaries` is pure text and needs none.
 */
export function createTextLayoutKernel(source, options = {}) {
  const opts = isKernelObjectLike(options) ? options : {};
  const bag = isKernelOptionsBag(source) ? source : null;
  const readOption = (...keys) => {
    for (let i = 0; i < keys.length; i += 1) {
      if (opts[keys[i]] !== undefined) return opts[keys[i]];
    }
    if (bag) {
      for (let i = 0; i < keys.length; i += 1) {
        const probe = safeReadKernelProperty(bag, keys[i]);
        if (probe.ok && probe.value !== undefined) return probe.value;
      }
    }
    return undefined;
  };
  const resolved = unwrapTextLayoutKernelSource(source) || unwrapTextLayoutKernelSource(opts);
  if (!resolved) {
    throw textLayoutKernelError(
      'text-layout kernel requires a wasm exports table, a { exports, memory } wrapper, a wasm Instance or an injection options bag',
      TEXT_LAYOUT_KERNEL_ERROR.INVALID_SOURCE,
    );
  }
  const exportsTable = resolved.exportsTable;
  const missing = [];
  for (let i = 0; i < TEXT_LAYOUT_KERNEL_ABI.FUNCTIONS.length; i += 1) {
    const name = TEXT_LAYOUT_KERNEL_ABI.FUNCTIONS[i];
    if (readKernelFunction(exportsTable, name) === null) missing.push(name);
  }
  if (missing.length > 0) {
    throw textLayoutKernelError(
      `text-layout kernel is missing text-layout-v1 exports: ${missing.join(', ')} (build crates/audit-layout-kernel with --features text-layout-v1)`,
      TEXT_LAYOUT_KERNEL_ERROR.MISSING_EXPORTS,
      { missing },
    );
  }
  const fns = {};
  for (let i = 0; i < TEXT_LAYOUT_KERNEL_ABI.FUNCTIONS.length; i += 1) {
    const name = TEXT_LAYOUT_KERNEL_ABI.FUNCTIONS[i];
    fns[name] = readKernelFunction(exportsTable, name);
  }
  const memoryCandidates = [];
  const pushMemory = (candidate) => {
    const mem = readKernelMemory(candidate);
    if (mem && !memoryCandidates.includes(mem)) memoryCandidates.push(mem);
  };
  pushMemory(resolved.memory);
  pushMemory(safeReadKernelProperty(exportsTable, 'memory').value);
  for (let i = 0; i < TEXT_LAYOUT_KERNEL_MEMORY_KEYS.length; i += 1) {
    pushMemory(safeReadKernelProperty(opts, TEXT_LAYOUT_KERNEL_MEMORY_KEYS[i]).value);
  }
  if (bag) {
    for (let i = 0; i < TEXT_LAYOUT_KERNEL_MEMORY_KEYS.length; i += 1) {
      pushMemory(safeReadKernelProperty(bag, TEXT_LAYOUT_KERNEL_MEMORY_KEYS[i]).value);
    }
  }
  if (memoryCandidates.length === 0) {
    throw textLayoutKernelError(
      'text-layout kernel requires a non-empty ArrayBuffer-backed wasm memory',
      TEXT_LAYOUT_KERNEL_ERROR.MEMORY_INVALID,
    );
  }
  if (memoryCandidates.length > 1) {
    throw textLayoutKernelError(
      'text-layout kernel received conflicting wasm memories',
      TEXT_LAYOUT_KERNEL_ERROR.MEMORY_INVALID,
      { count: memoryCandidates.length },
    );
  }
  const memory = memoryCandidates[0];

  let abiVersion;
  try {
    abiVersion = fns.air_layout_text_abi_version();
  } catch (error) {
    throw textLayoutKernelError(
      `air_layout_text_abi_version threw: ${error && error.message ? error.message : String(error)}`,
      TEXT_LAYOUT_KERNEL_ERROR.EXPORT_CALL_FAILED,
      { exportName: 'air_layout_text_abi_version' },
    );
  }
  if (typeof abiVersion !== 'number' || !Number.isInteger(abiVersion)
    || abiVersion !== TEXT_LAYOUT_KERNEL_ABI.ABI_VERSION) {
    throw textLayoutKernelError(
      `unsupported text-layout-v1 ABI version ${String(abiVersion)} (expected ${TEXT_LAYOUT_KERNEL_ABI.ABI_VERSION})`,
      TEXT_LAYOUT_KERNEL_ERROR.ABI_VERSION_MISMATCH,
      { expected: TEXT_LAYOUT_KERNEL_ABI.ABI_VERSION, actual: abiVersion },
    );
  }

  // Every data export stages inputs/outputs through the shared Layout slot.
  const fnEnsureCapacity = readKernelFunction(exportsTable, 'air_layout_input_ensure_capacity');
  const fnInputCapacity = readKernelFunction(exportsTable, 'air_layout_input_capacity');
  if (!fnEnsureCapacity || !fnInputCapacity) {
    const missingArena = [];
    if (!fnEnsureCapacity) missingArena.push('air_layout_input_ensure_capacity');
    if (!fnInputCapacity) missingArena.push('air_layout_input_capacity');
    throw textLayoutKernelError(
      `text-layout kernel is missing arena staging exports: ${missingArena.join(', ')}`,
      TEXT_LAYOUT_KERNEL_ERROR.MISSING_EXPORTS,
      { missing: missingArena },
    );
  }

  // Session: reuse an injected handle or create one owned by this facade.
  const injectedHandleRaw = readOption('sessionHandle', 'handle');
  let handle = 0;
  let ownsSession = false;
  if (injectedHandleRaw !== undefined && injectedHandleRaw !== null) {
    if (typeof injectedHandleRaw !== 'number' || !Number.isInteger(injectedHandleRaw)
      || injectedHandleRaw <= 0 || injectedHandleRaw > 0xffffffff) {
      throw textLayoutKernelError(
        'text-layout kernel sessionHandle must be a non-zero u32 handle',
        TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
        { sessionHandle: injectedHandleRaw },
      );
    }
    handle = injectedHandleRaw >>> 0;
  } else {
    const fnSessionNew = readKernelFunction(exportsTable, 'air_layout_session_new');
    if (!fnSessionNew) {
      throw textLayoutKernelError(
        'text-layout kernel requires air_layout_session_new (or an injected sessionHandle)',
        TEXT_LAYOUT_KERNEL_ERROR.MISSING_EXPORTS,
        { missing: ['air_layout_session_new'] },
      );
    }
    let created;
    try {
      created = fnSessionNew();
    } catch (error) {
      throw textLayoutKernelError(
        `air_layout_session_new threw: ${error && error.message ? error.message : String(error)}`,
        TEXT_LAYOUT_KERNEL_ERROR.EXPORT_CALL_FAILED,
        { exportName: 'air_layout_session_new' },
      );
    }
    if (typeof created !== 'number' || !Number.isInteger(created)) {
      throw textLayoutKernelError(
        `air_layout_session_new returned a non-integer handle ${String(created)}`,
        TEXT_LAYOUT_KERNEL_ERROR.INVALID_RESULT,
        { exportName: 'air_layout_session_new' },
      );
    }
    handle = created >>> 0;
    if (handle === 0) {
      throw textLayoutKernelError(
        'air_layout_session_new returned 0',
        TEXT_LAYOUT_KERNEL_ERROR.SESSION_FAILED,
      );
    }
    ownsSession = true;
  }
  const fnSessionFree = readKernelFunction(exportsTable, 'air_layout_session_free');

  let disposed = false;
  function assertActive() {
    if (disposed) {
      throw textLayoutKernelError(
        'text-layout kernel facade has been disposed',
        TEXT_LAYOUT_KERNEL_ERROR.DISPOSED,
      );
    }
  }

  function callKernelExport(name, fn, args) {
    let raw;
    try {
      raw = fn(...args);
    } catch (error) {
      throw textLayoutKernelError(
        `text-layout kernel ${name} threw: ${error && error.message ? error.message : String(error)}`,
        TEXT_LAYOUT_KERNEL_ERROR.EXPORT_CALL_FAILED,
        { exportName: name },
      );
    }
    if (typeof raw !== 'number' || !Number.isInteger(raw)) {
      throw textLayoutKernelError(
        `text-layout kernel ${name} returned a non-integer result ${String(raw)}`,
        TEXT_LAYOUT_KERNEL_ERROR.INVALID_RESULT,
        { exportName: name },
      );
    }
    return raw >>> 0;
  }

  // One `air_layout_input_ensure_capacity` reset per kernel call: the slot
  // must not relocate between staging the inputs and the call.
  function stageKernelArena(totalBytes) {
    const requested = Math.max(1, Math.ceil(totalBytes));
    let rawBase;
    try {
      rawBase = fnEnsureCapacity(requested);
    } catch (error) {
      throw textLayoutKernelError(
        `air_layout_input_ensure_capacity threw: ${error && error.message ? error.message : String(error)}`,
        TEXT_LAYOUT_KERNEL_ERROR.EXPORT_CALL_FAILED,
        { exportName: 'air_layout_input_ensure_capacity', requested },
      );
    }
    if (typeof rawBase !== 'number' || !Number.isInteger(rawBase)) {
      throw textLayoutKernelError(
        `air_layout_input_ensure_capacity returned a non-integer pointer ${String(rawBase)}`,
        TEXT_LAYOUT_KERNEL_ERROR.INVALID_RESULT,
        { exportName: 'air_layout_input_ensure_capacity' },
      );
    }
    const base = rawBase >>> 0;
    if (base === 0) {
      throw textLayoutKernelError(
        `air_layout_input_ensure_capacity(${requested}) refused to stage the arena slot`,
        TEXT_LAYOUT_KERNEL_ERROR.INPUT_STAGE_FAILED,
        { requested },
      );
    }
    let capacity;
    try {
      capacity = fnInputCapacity();
    } catch (error) {
      throw textLayoutKernelError(
        `air_layout_input_capacity threw: ${error && error.message ? error.message : String(error)}`,
        TEXT_LAYOUT_KERNEL_ERROR.EXPORT_CALL_FAILED,
        { exportName: 'air_layout_input_capacity', requested },
      );
    }
    if (typeof capacity !== 'number' || !Number.isInteger(capacity)) {
      throw textLayoutKernelError(
        `air_layout_input_capacity returned a non-integer capacity ${String(capacity)}`,
        TEXT_LAYOUT_KERNEL_ERROR.INVALID_RESULT,
        { exportName: 'air_layout_input_capacity' },
      );
    }
    const capacityU32 = capacity >>> 0;
    if (capacityU32 < requested) {
      throw textLayoutKernelError(
        `layout arena capacity ${capacityU32} is below the requested ${requested} bytes`,
        TEXT_LAYOUT_KERNEL_ERROR.INPUT_STAGE_FAILED,
        { requested, capacity: capacityU32 },
      );
    }
    return { base, capacity: capacityU32, cursor: 0 };
  }

  function allocSlot(slot, bytes, align = 4) {
    const alignment = Math.max(1, align);
    slot.cursor = Math.ceil(slot.cursor / alignment) * alignment;
    const ptr = slot.base + slot.cursor;
    if (slot.cursor + bytes > slot.capacity) {
      throw textLayoutKernelError(
        'layout arena slot overflow while staging a text-layout kernel call',
        TEXT_LAYOUT_KERNEL_ERROR.INPUT_STAGE_FAILED,
        { cursor: slot.cursor, bytes, capacity: slot.capacity },
      );
    }
    slot.cursor += Math.max(bytes, 1);
    return ptr;
  }

  function writeSlotBytes(ptr, bytes) {
    new Uint8Array(memory.buffer, ptr, bytes.byteLength).set(bytes);
  }

  function readSlotU32(ptr) {
    return new DataView(memory.buffer).getUint32(ptr, true);
  }

  function readSlotU32List(ptr, count) {
    const view = new DataView(memory.buffer);
    const out = new Array(count);
    for (let i = 0; i < count; i += 1) out[i] = view.getUint32(ptr + i * 4, true);
    return out;
  }

  function requireFontAsset(operation) {
    if (fontAssetId === null) {
      throw textLayoutKernelError(
        `text-layout kernel ${operation} requires a registered font asset (pass fontAssetBytes or fontAssetId)`,
        TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
        { missing: 'fontAssetId' },
      );
    }
    return fontAssetId;
  }

  // ---- Font asset registration ---------------------------------------------
  let fontAssetId = null;
  const fontAssetInput = readOption('fontAssetBytes', 'faf1Bytes', 'fontAsset', 'fontBytes');
  const fontAssetBytes = normalizeKernelFontAssetBytes(fontAssetInput);
  if (fontAssetInput !== undefined && fontAssetInput !== null && fontAssetBytes === null) {
    throw textLayoutKernelError(
      'text-layout kernel fontAssetBytes must be a non-empty Uint8Array / ArrayBuffer of FAF1 FontAsset bytes',
      TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
    );
  }
  const explicitFontIdRaw = readOption('fontAssetId', 'fontAssetID');
  if (fontAssetBytes) {
    const idRaw = explicitFontIdRaw !== undefined ? explicitFontIdRaw : 1;
    if (typeof idRaw !== 'number' || !Number.isInteger(idRaw) || idRaw <= 0 || idRaw >= 0xffffffff) {
      throw textLayoutKernelError(
        'text-layout kernel fontAssetId must be a positive u32 below 0xffffffff',
        TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
        { fontAssetId: idRaw },
      );
    }
    fontAssetId = idRaw >>> 0;
    const fnRegister = readKernelFunction(exportsTable, 'air_layout_register_font_asset');
    if (!fnRegister) {
      throw textLayoutKernelError(
        'text-layout kernel requires air_layout_register_font_asset to register fontAssetBytes',
        TEXT_LAYOUT_KERNEL_ERROR.MISSING_EXPORTS,
        { missing: ['air_layout_register_font_asset'] },
      );
    }
    const slot = stageKernelArena(fontAssetBytes.byteLength);
    writeSlotBytes(slot.base, fontAssetBytes);
    const status = callKernelExport(
      'air_layout_register_font_asset',
      fnRegister,
      [handle, fontAssetId, slot.base, fontAssetBytes.byteLength],
    );
    if (status !== TEXT_LAYOUT_KERNEL_ABI.STATUS.OK) {
      throw kernelStatusError('air_layout_register_font_asset', status, { fontAssetId });
    }
  } else if (explicitFontIdRaw !== undefined && explicitFontIdRaw !== null) {
    if (typeof explicitFontIdRaw !== 'number' || !Number.isInteger(explicitFontIdRaw)
      || explicitFontIdRaw <= 0 || explicitFontIdRaw >= 0xffffffff) {
      throw textLayoutKernelError(
        'text-layout kernel fontAssetId must be a positive u32 below 0xffffffff',
        TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
        { fontAssetId: explicitFontIdRaw },
      );
    }
    fontAssetId = explicitFontIdRaw >>> 0;
  }

  // Facade-scoped memo caches are created only after every constructor check
  // above has passed, so a rejected construction never leaves reset hooks in
  // the module-level registry.
  const measureMemo = createKernelMemoCache();
  const breakMemo = createKernelMemoCache();

  // ---- Kernel-backed operations --------------------------------------------

  function kernelClusterBoundaries(text) {
    assertActive();
    const str = text == null ? '' : String(text);
    const bytes = encodeKernelUtf8(str);
    let outCap = Math.max(1, kernelScalarCount(str) + 1);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const slot = stageKernelArena(bytes.byteLength + outCap * 4 + 4 + 16);
      const textPtr = bytes.byteLength > 0 ? allocSlot(slot, bytes.byteLength, 1) : 0;
      const outPtr = allocSlot(slot, outCap * 4, 4);
      const countPtr = allocSlot(slot, 4, 4);
      if (bytes.byteLength > 0) writeSlotBytes(textPtr, bytes);
      const status = callKernelExport(
        'air_layout_text_cluster_boundaries',
        fns.air_layout_text_cluster_boundaries,
        [textPtr, bytes.byteLength, outPtr, outCap, countPtr],
      );
      if (status !== TEXT_LAYOUT_KERNEL_ABI.STATUS.OK) {
        throw kernelStatusError('air_layout_text_cluster_boundaries', status);
      }
      const reported = readSlotU32(countPtr);
      if (reported <= outCap) return readSlotU32List(outPtr, reported);
      outCap = reported;
    }
    throw textLayoutKernelError(
      'air_layout_text_cluster_boundaries reported more boundaries than its output buffer could hold',
      TEXT_LAYOUT_KERNEL_ERROR.INVALID_RESULT,
    );
  }

  function kernelBreakOpportunities(text, options = {}) {
    assertActive();
    const assetId = requireFontAsset('breakOpportunities');
    const callOpts = isKernelObjectLike(options) ? options : {};
    let preserveSpaces;
    if (callOpts.preserveSpaces !== undefined) {
      preserveSpaces = Boolean(callOpts.preserveSpaces);
    } else if (callOpts.whiteSpace !== undefined) {
      const code = normalizeKernelWhiteSpaceCode(callOpts.whiteSpace);
      if (code === null) {
        throw textLayoutKernelError(
          `unknown whiteSpace ${String(callOpts.whiteSpace)}`,
          TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
          { whiteSpace: callOpts.whiteSpace },
        );
      }
      preserveSpaces = code === 3 || code === 4 || code === 6;
    } else {
      preserveSpaces = false;
    }
    const str = text == null ? '' : String(text);
    const memoKey = `${handle}|${assetId}|${preserveSpaces ? 1 : 0}|${str.length}:${str}`;
    const cached = str.length <= KERNEL_MEMO_MAX_TEXT_LENGTH ? breakMemo.get(memoKey) : undefined;
    if (cached !== undefined) return cached.slice();
    const bytes = encodeKernelUtf8(str);
    let outCap = Math.max(1, kernelScalarCount(str));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const slot = stageKernelArena(bytes.byteLength + outCap * 4 + 4 + 16);
      const textPtr = bytes.byteLength > 0 ? allocSlot(slot, bytes.byteLength, 1) : 0;
      const outPtr = allocSlot(slot, outCap * 4, 4);
      const countPtr = allocSlot(slot, 4, 4);
      if (bytes.byteLength > 0) writeSlotBytes(textPtr, bytes);
      const status = callKernelExport(
        'air_layout_text_break_opportunities',
        fns.air_layout_text_break_opportunities,
        [handle, assetId, textPtr, bytes.byteLength, preserveSpaces ? 1 : 0, outPtr, outCap, countPtr],
      );
      if (status !== TEXT_LAYOUT_KERNEL_ABI.STATUS.OK) {
        throw kernelStatusError('air_layout_text_break_opportunities', status, { fontAssetId: assetId });
      }
      const reported = readSlotU32(countPtr);
      if (reported <= outCap) {
        const opportunities = readSlotU32List(outPtr, reported);
        if (str.length <= KERNEL_MEMO_MAX_TEXT_LENGTH) breakMemo.set(memoKey, opportunities.slice(), str.length);
        return opportunities;
      }
      outCap = reported;
    }
    throw textLayoutKernelError(
      'air_layout_text_break_opportunities reported more opportunities than its output buffer could hold',
      TEXT_LAYOUT_KERNEL_ERROR.INVALID_RESULT,
    );
  }

  function kernelKinsokuIntervals(kind) {
    assertActive();
    const assetId = requireFontAsset('kinsokuIntervals');
    const code = normalizeKernelKinsokuKind(kind);
    if (code === null) {
      throw textLayoutKernelError(
        `unknown kinsoku kind ${String(kind)} (expected 0/"start" or 1/"end")`,
        TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
        { kind },
      );
    }
    let count = 0;
    {
      const slot = stageKernelArena(16);
      const countPtr = allocSlot(slot, 4, 4);
      const status = callKernelExport(
        'air_layout_text_kinsoku_intervals',
        fns.air_layout_text_kinsoku_intervals,
        [handle, assetId, code, 0, 0, countPtr],
      );
      if (status !== TEXT_LAYOUT_KERNEL_ABI.STATUS.OK) {
        throw kernelStatusError('air_layout_text_kinsoku_intervals', status, { fontAssetId: assetId, kind: code });
      }
      count = readSlotU32(countPtr);
    }
    if (count === 0) return [];
    const words = count * 2;
    const slot = stageKernelArena(words * 4 + 16);
    const outPtr = allocSlot(slot, words * 4, 4);
    const countPtr = allocSlot(slot, 4, 4);
    const status = callKernelExport(
      'air_layout_text_kinsoku_intervals',
      fns.air_layout_text_kinsoku_intervals,
      [handle, assetId, code, outPtr, words, countPtr],
    );
    if (status !== TEXT_LAYOUT_KERNEL_ABI.STATUS.OK) {
      throw kernelStatusError('air_layout_text_kinsoku_intervals', status, { fontAssetId: assetId, kind: code });
    }
    const reported = readSlotU32(countPtr);
    const pairCount = Math.min(reported, count);
    const flat = readSlotU32List(outPtr, pairCount * 2);
    const intervals = new Array(pairCount);
    for (let i = 0; i < pairCount; i += 1) {
      intervals[i] = { start: flat[i * 2], end: flat[i * 2 + 1] };
    }
    return intervals;
  }

  function kernelMeasure(text, options = {}) {
    assertActive();
    const assetId = requireFontAsset('measure');
    const callOpts = isKernelObjectLike(options) ? options : {};
    const fontSizeRaw = callOpts.fontSizePx !== undefined ? callOpts.fontSizePx : callOpts.fontSize;
    const fontSizePx = typeof fontSizeRaw === 'number' ? fontSizeRaw : NaN;
    if (!Number.isFinite(fontSizePx) || fontSizePx <= 0) {
      throw textLayoutKernelError(
        `measure requires a finite positive fontSizePx (got ${String(fontSizeRaw)})`,
        TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
        { fontSizePx: fontSizeRaw },
      );
    }
    const letterSpacing = callOpts.letterSpacing === undefined ? 0 : Number(callOpts.letterSpacing);
    if (!Number.isFinite(letterSpacing)) {
      throw textLayoutKernelError(
        `measure letterSpacing must be finite (got ${String(callOpts.letterSpacing)})`,
        TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
        { letterSpacing: callOpts.letterSpacing },
      );
    }
    const wordSpacing = callOpts.wordSpacing === undefined ? 0 : Number(callOpts.wordSpacing);
    if (!Number.isFinite(wordSpacing)) {
      throw textLayoutKernelError(
        `measure wordSpacing must be finite (got ${String(callOpts.wordSpacing)})`,
        TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
        { wordSpacing: callOpts.wordSpacing },
      );
    }
    let lineHeightPx = NaN;
    const lineHeightRaw = callOpts.lineHeightPx;
    if (lineHeightRaw !== undefined && lineHeightRaw !== null) {
      const parsed = Number(lineHeightRaw);
      if (Number.isNaN(parsed)) {
        lineHeightPx = NaN;
      } else if (!Number.isFinite(parsed)) {
        throw textLayoutKernelError(
          `measure lineHeightPx must be finite or NaN (got ${String(lineHeightRaw)})`,
          TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
          { lineHeightPx: lineHeightRaw },
        );
      } else {
        lineHeightPx = parsed;
      }
    }
    const whiteSpaceCode = normalizeKernelWhiteSpaceCode(callOpts.whiteSpace);
    if (whiteSpaceCode === null) {
      throw textLayoutKernelError(
        `unknown whiteSpace ${String(callOpts.whiteSpace)}`,
        TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
        { whiteSpace: callOpts.whiteSpace },
      );
    }
    const textTransform = callOpts.textTransform === undefined ? 0 : callOpts.textTransform;
    if (textTransform !== 0 && !(typeof textTransform === 'string' && textTransform.trim().toLowerCase() === 'none')) {
      throw textLayoutKernelError(
        'text-layout-v1 measure only supports textTransform none (apply the transform in JS first)',
        TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
        { textTransform: callOpts.textTransform },
      );
    }
    const tabSizeRaw = callOpts.tabSize === undefined
      ? TEXT_LAYOUT_KERNEL_ABI.DEFAULT_TAB_SIZE
      : callOpts.tabSize;
    if (typeof tabSizeRaw !== 'number' || !Number.isInteger(tabSizeRaw) || tabSizeRaw < 1) {
      throw textLayoutKernelError(
        `measure tabSize must be an integer >= 1 (got ${String(tabSizeRaw)})`,
        TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
        { tabSize: tabSizeRaw },
      );
    }
    const applyKerning = callOpts.applyKerning === undefined ? true : Boolean(callOpts.applyKerning);
    const clusterLetterSpacing = callOpts.clusterLetterSpacing === undefined
      ? true
      : Boolean(callOpts.clusterLetterSpacing);
    const tabularNumeric = callOpts.tabularNumeric === undefined ? false : Boolean(callOpts.tabularNumeric);
    let flags = 0;
    if (applyKerning) flags |= TEXT_LAYOUT_KERNEL_ABI.FLAG_APPLY_KERNING;
    if (clusterLetterSpacing) flags |= TEXT_LAYOUT_KERNEL_ABI.FLAG_CLUSTER_LETTER_SPACING;
    if (tabularNumeric) flags |= TEXT_LAYOUT_KERNEL_ABI.FLAG_TABULAR_NUMERIC;

    const str = text == null ? '' : String(text);
    const memoizable = str.length <= KERNEL_MEMO_MAX_TEXT_LENGTH;
    let memoKey = '';
    if (memoizable) {
      measureKeyI32[0] = handle;
      measureKeyI32[1] = assetId;
      measureKeyF32[2] = fontSizePx;
      measureKeyF32[3] = letterSpacing;
      measureKeyF32[4] = wordSpacing;
      measureKeyF32[5] = lineHeightPx;
      measureKeyI32[6] = whiteSpaceCode;
      measureKeyI32[7] = flags;
      measureKeyTabF64[0] = tabSizeRaw;
      memoKey = stringFromCharCode(
        measureKeyU16[0], measureKeyU16[1], measureKeyU16[2], measureKeyU16[3],
        measureKeyU16[4], measureKeyU16[5], measureKeyU16[6], measureKeyU16[7],
        measureKeyU16[8], measureKeyU16[9], measureKeyU16[10], measureKeyU16[11],
        measureKeyU16[12], measureKeyU16[13], measureKeyU16[14], measureKeyU16[15],
        measureKeyTabU16[0], measureKeyTabU16[1], measureKeyTabU16[2], measureKeyTabU16[3],
      ) + str;
    }
    const cached = memoizable ? measureMemo.get(memoKey) : undefined;
    if (cached !== undefined) return cloneKernelMeasureResult(cached);
    const bytes = encodeKernelUtf8(str);
    let advancesCap = Math.max(1, kernelScalarCount(str) + 8);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const slot = stageKernelArena(bytes.byteLength + 32 + advancesCap * 4 + 4 + 32 + 64);
      const textPtr = bytes.byteLength > 0 ? allocSlot(slot, bytes.byteLength, 1) : 0;
      const optionsPtr = allocSlot(slot, TEXT_LAYOUT_KERNEL_ABI.OPTIONS_BYTES, 4);
      const advancesPtr = allocSlot(slot, advancesCap * 4, 4);
      const countPtr = allocSlot(slot, 4, 4);
      const metricsPtr = allocSlot(slot, TEXT_LAYOUT_KERNEL_ABI.METRICS_BYTES, 4);
      if (bytes.byteLength > 0) writeSlotBytes(textPtr, bytes);
      const optionsView = new DataView(memory.buffer);
      optionsView.setFloat32(optionsPtr + 0, fontSizePx, true);
      optionsView.setFloat32(optionsPtr + 4, letterSpacing, true);
      optionsView.setFloat32(optionsPtr + 8, wordSpacing, true);
      optionsView.setFloat32(optionsPtr + 12, lineHeightPx, true);
      optionsView.setUint32(optionsPtr + 16, whiteSpaceCode >>> 0, true);
      optionsView.setUint32(optionsPtr + 20, 0, true);
      optionsView.setUint32(optionsPtr + 24, tabSizeRaw >>> 0, true);
      optionsView.setUint32(optionsPtr + 28, flags >>> 0, true);
      let rawStatus;
      try {
        rawStatus = fns.air_layout_text_measure(
          handle, assetId, textPtr, bytes.byteLength, optionsPtr, advancesPtr, advancesCap, countPtr, metricsPtr,
        );
      } catch (error) {
        throw textLayoutKernelError(
          `text-layout kernel air_layout_text_measure threw: ${error && error.message ? error.message : String(error)}`,
          TEXT_LAYOUT_KERNEL_ERROR.EXPORT_CALL_FAILED,
          { exportName: 'air_layout_text_measure' },
        );
      }
      if (typeof rawStatus !== 'number' || !Number.isInteger(rawStatus)) {
        throw textLayoutKernelError(
          `text-layout kernel air_layout_text_measure returned a non-integer result ${String(rawStatus)}`,
          TEXT_LAYOUT_KERNEL_ERROR.INVALID_RESULT,
          { exportName: 'air_layout_text_measure' },
        );
      }
      const status = rawStatus >>> 0;
      if (status !== TEXT_LAYOUT_KERNEL_ABI.STATUS.OK) {
        throw kernelStatusError('air_layout_text_measure', status, { fontAssetId: assetId });
      }
      const reported = readSlotU32(countPtr);
      if (reported > advancesCap) {
        advancesCap = reported;
        continue;
      }
      const view = new DataView(memory.buffer);
      const advances = new Array(reported);
      for (let i = 0; i < reported; i += 1) advances[i] = view.getFloat32(advancesPtr + i * 4, true);
      const ascent = view.getFloat32(metricsPtr + 0, true);
      const descent = view.getFloat32(metricsPtr + 4, true);
      const normalLineHeight = view.getFloat32(metricsPtr + 8, true);
      const rawLineAscent = view.getFloat32(metricsPtr + 12, true);
      const rawLineBoxHeight = view.getFloat32(metricsPtr + 16, true);
      const rawXHeight = view.getFloat32(metricsPtr + 20, true);
      const result = {
        advances,
        ascent,
        descent,
        normalLineHeight,
        lineAscent: Number.isNaN(rawLineAscent) ? null : rawLineAscent,
        lineBoxHeight: Number.isNaN(rawLineBoxHeight) ? null : rawLineBoxHeight,
        xHeight: Number.isNaN(rawXHeight) ? null : rawXHeight,
      };
      if (memoizable) measureMemo.set(memoKey, cloneKernelMeasureResult(result), str.length);
      return result;
    }
    throw textLayoutKernelError(
      'air_layout_text_measure reported more advances than its output buffer could hold',
      TEXT_LAYOUT_KERNEL_ERROR.INVALID_RESULT,
    );
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    measureMemo.unregister();
    breakMemo.unregister();
    if (ownsSession && handle && fnSessionFree) {
      try {
        fnSessionFree(handle);
      } catch (_freeError) {
        // best-effort session release
      }
    }
    handle = 0;
  }

  return {
    get available() { return !disposed; },
    get abiVersion() { return TEXT_LAYOUT_KERNEL_ABI.ABI_VERSION; },
    get disposed() { return disposed; },
    get handle() { return handle; },
    get fontAssetId() { return fontAssetId; },
    exports: exportsTable,
    memory,
    clusterBoundaries: kernelClusterBoundaries,
    breakOpportunities: kernelBreakOpportunities,
    kinsokuIntervals: kernelKinsokuIntervals,
    measure: kernelMeasure,
    dispose,
  };
}

function isTextLayoutKernelFacade(value) {
  if (!isKernelObjectLike(value)) return false;
  return typeof safeReadKernelProperty(value, 'clusterBoundaries').value === 'function'
    && typeof safeReadKernelProperty(value, 'breakOpportunities').value === 'function'
    && typeof safeReadKernelProperty(value, 'kinsokuIntervals').value === 'function'
    && typeof safeReadKernelProperty(value, 'measure').value === 'function';
}

let defaultTextLayoutKernel = null;

/**
 * Register (or clear with null) a process-wide default text-layout kernel
 * facade used by `breakOpportunities` / `buildLineBreakProhibitIntervals` /
 * `clusterBoundaries` / `measureTextRun` when a call does not pass an explicit
 * `textLayoutKernel` option. Passing `null` restores the pure-JS path.
 */
export function setDefaultTextLayoutKernel(kernel) {
  if (kernel === null || kernel === undefined) {
    defaultTextLayoutKernel = null;
    return null;
  }
  if (!isTextLayoutKernelFacade(kernel)) {
    throw textLayoutKernelError(
      'setDefaultTextLayoutKernel requires a facade from createTextLayoutKernel(...) or null',
      TEXT_LAYOUT_KERNEL_ERROR.INVALID_SOURCE,
    );
  }
  defaultTextLayoutKernel = kernel;
  return kernel;
}

export function getDefaultTextLayoutKernel() {
  return defaultTextLayoutKernel;
}

export function clearDefaultTextLayoutKernel() {
  defaultTextLayoutKernel = null;
}

// Resolve a `textLayoutKernel` option (facade / detection result / undefined)
// to a usable kernel facade or null (pure-JS fallback). A detection result
// with `available: false` selects the fallback; an unrecognized non-null value
// fails closed so wiring mistakes are not hidden.
function resolveTextLayoutKernelOption(candidate) {
  const value = candidate !== undefined ? candidate : defaultTextLayoutKernel;
  if (value === null || value === undefined || value === false) return null;
  if (isTextLayoutKernelFacade(value)) {
    if (safeReadKernelProperty(value, 'disposed').value === true) {
      throw textLayoutKernelError(
        'text-layout kernel facade has been disposed',
        TEXT_LAYOUT_KERNEL_ERROR.DISPOSED,
      );
    }
    return value;
  }
  if (isKernelObjectLike(value) && safeReadKernelProperty(value, 'available').value === false) {
    return null;
  }
  throw textLayoutKernelError(
    'textLayoutKernel must be a facade from createTextLayoutKernel(...) or a detection result with available:false',
    TEXT_LAYOUT_KERNEL_ERROR.INVALID_SOURCE,
  );
}

function jsClusterBoundaries(text) {
  if (text === '') return [];
  const offsets = graphemeClusterBoundaries(text);
  const map = new Map([[0, 0]]);
  let scalar = 0;
  let offset = 0;
  for (const ch of text) {
    offset += ch.length;
    scalar += 1;
    map.set(offset, scalar);
  }
  return offsets.map((value) => {
    const mapped = map.get(value);
    if (mapped === undefined) {
      throw new RangeError(`unmapped UTF-16 grapheme boundary ${value}`);
    }
    return mapped;
  });
}

/**
 * UAX #29 extended grapheme-cluster boundaries of `text` as scalar indices
 * (includes 0 and the scalar count; empty string -> []). With
 * `{ textLayoutKernel }` (or a default kernel) this calls the kernel's
 * `air_layout_text_cluster_boundaries`; otherwise the JS grapheme tracker
 * (`graphemeClusterBoundaries`, UTF-16 offsets mapped to scalar indices) is
 * the fallback.
 */
export function clusterBoundaries(text, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const kernel = resolveTextLayoutKernelOption(
    opts.textLayoutKernel !== undefined ? opts.textLayoutKernel : opts.kernel,
  );
  const str = text == null ? '' : String(text);
  if (kernel) return kernel.clusterBoundaries(str);
  return jsClusterBoundaries(str);
}

/**
 * Single-run text measurement for the `text-layout-v1` parity surface: the
 * normalized text's per-scalar advances (same-face kern + cluster-tail
 * letter-spacing + word-spacing + tabular-nums equalization) and line-box
 * metrics `{ text, advances, ascent, descent, normalLineHeight, lineAscent,
 * lineBoxHeight, xHeight }`.
 *
 * With `{ textLayoutKernel }` (or a default kernel) the kernel's
 * `air_layout_text_measure` export is the authority (text-transform is applied
 * in JS first; `tabSize` is in space-advance multiples, the kernel `tab_size`
 * unit). Without a kernel the JS oracle path (`layoutText`, unwrapped single
 * run, flattened glyph advances) is the fallback; the JS metrics reader has no
 * x-height, so `xHeight` is null on that path.
 */
export function measureTextRun(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const kernel = resolveTextLayoutKernelOption(
    opts.textLayoutKernel !== undefined ? opts.textLayoutKernel : opts.kernel,
  );
  const font = opts.font && typeof opts.font === 'object' ? opts.font : {};
  const rawText = opts.text == null ? '' : String(opts.text);
  const rawFontSize = font.sizePx !== undefined ? font.sizePx
    : (font.fontSize !== undefined ? font.fontSize : opts.fontSizePx);
  const fontSizePx = parsePxNumber(rawFontSize, 16, 16, false);
  const letterSpacing = parsePxNumber(opts.letterSpacing, fontSizePx, 0, false, true);
  const wordSpacing = parsePxNumber(opts.wordSpacing, fontSizePx, 0, false, true);
  const whiteSpace = normalizeEnum(opts.whiteSpace, WHITE_SPACE_LOOKUP);
  const textTransform = normalizeEnum(opts.textTransform, TEXT_TRANSFORM_LOOKUP);
  const fontKerningOpt = opts.fontKerning !== undefined ? opts.fontKerning : font.fontKerning;
  const fontKerningDisabled = fontKerningOpt === false
    || (typeof fontKerningOpt === 'string' && fontKerningOpt.trim().toLowerCase() === 'none');
  const applyKerning = !fontKerningDisabled && opts.includeKerning !== false && opts.kerning !== false;
  const tabSize = opts.tabSize === undefined ? TEXT_LAYOUT_KERNEL_ABI.DEFAULT_TAB_SIZE : opts.tabSize;
  if (typeof tabSize !== 'number' || !Number.isInteger(tabSize) || tabSize < 1) {
    throw layoutError(
      `measureTextRun: tabSize must be a positive integer number of space advances (got ${String(tabSize)})`,
      TEXT_LAYOUT_ERROR.INVALID_ARGUMENT,
      { field: 'tabSize', value: tabSize },
    );
  }
  const tabularExplicit = opts.tabularNumeric !== undefined ? Boolean(opts.tabularNumeric) : null;
  const tabularNumeric = tabularExplicit !== null ? tabularExplicit : effectiveTabularNumericRequested(font);
  let lineHeightPx = NaN;
  if (opts.lineHeightPx !== undefined) {
    lineHeightPx = parsePxNumber(opts.lineHeightPx, fontSizePx, NaN, false);
  } else if (opts.lineHeight !== undefined) {
    lineHeightPx = parsePxNumber(opts.lineHeight, fontSizePx, NaN, true);
  }

  if (kernel) {
    const visual = applyTextTransform(rawText, textTransform);
    const normalized = normalizeWhiteSpaceText(visual, whiteSpace);
    const measured = kernel.measure(normalized, {
      fontSizePx,
      letterSpacing,
      wordSpacing,
      lineHeightPx: Number.isNaN(lineHeightPx) ? NaN : lineHeightPx,
      whiteSpace,
      textTransform: 'none',
      tabSize,
      applyKerning,
      clusterLetterSpacing: true,
      tabularNumeric,
    });
    return { text: normalized, ...measured };
  }

  const reader = makeMetricReader(resolveLayoutMetricsProvider(opts), font, fontSizePx);
  let fallbackFont = font;
  if (tabularExplicit === true && !effectiveTabularNumericRequested(font)) {
    fallbackFont = copyObjectWith(font, 'fontVariantNumeric', 'tabular-nums');
  }
  const layoutOptions = {};
  const optionKeys = Object.keys(opts);
  for (let i = 0; i < optionKeys.length; i += 1) {
    const key = optionKeys[i];
    if (key === 'textLayoutKernel' || key === 'kernel') continue;
    layoutOptions[key] = opts[key];
  }
  layoutOptions.font = fallbackFont;
  // Tab stops only apply to pre / pre-wrap (preserved tabs); keep the default
  // space-advance probe out of the other modes, like layoutText does.
  if (whiteSpace === 'pre' || whiteSpace === 'pre-wrap') {
    const spaceAdvance = Math.max(0, Number(reader.getAdvance(0x20)) || 0);
    layoutOptions.tabSize = tabSize * spaceAdvance;
  }
  const result = layoutText(layoutOptions);
  const totalGlyphs = result.glyphCount;
  const advances = new Array(totalGlyphs);
  const chars = new Array(totalGlyphs);
  let cursor = 0;
  for (let i = 0; i < result.lines.length; i += 1) {
    const lineGlyphs = result.lines[i].glyphs;
    for (let g = 0; g < lineGlyphs.length; g += 1) {
      const glyph = lineGlyphs[g];
      chars[cursor] = glyph.char;
      advances[cursor] = glyph.advancePx;
      cursor += 1;
    }
  }
  return {
    text: chars.join(''),
    advances,
    ascent: result.ascentPx,
    descent: result.descentPx,
    normalLineHeight: reader.naturalLineHeightPx,
    lineAscent: result.lines.length > 0 ? result.lines[0].baselineY : null,
    lineBoxHeight: result.lineHeightPx,
    xHeight: null,
  };
}

export default layoutText;
