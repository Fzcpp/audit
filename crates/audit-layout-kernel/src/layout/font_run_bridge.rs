// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
//! FontAsset run 整形 → [`V2TextInput`] 桥（M1509，Phase C 文本宽度缺口）。
//!
//! 本模块把 [`FontChain`]（FAF1 [`FontAsset`] 字链解码结果）与一段原始文本/运行样式，
//! 纯数据地整形成 [`V2TextInput`]：逐字符 `advances`、`ascent`/`descent`、自然行高与
//! 显式 line-height 行盒度量。**不回调 JS、不猜宽（无半 em 回退）、不做 GSUB/GPOS
//! 整形**：宽度只来自 [`FontChain::measure_run_advances`]（同一 face 的烘焙 advance +
//! 同面 kern）+ CSS `letter-spacing`/`word-spacing`。缺字形一律结构化失败并携带码点与
//! 归一化后的 `char` 下标。
//!
//! Phase C ABI 消费者是 M1507（Phase C 接线）；接线落地前本模块只被自身测试调用，
//! 模块级 `#![allow(dead_code)]` 避免 wasm 构建为未接线方法打印 never used 噪声
//! （与 `font_advance.rs` 同惯例）。模块为 `pub(crate)` 且不被 wasm 导出路径引用，
//! 因此 `dist/audit_layout_kernel.wasm` 保持逐字节不变。
//!
//! # 单位与符号契约（实测自 `style/font_asset.rs` 解码器与 `tools/font-asset-bake/bake-font-asset.mjs`）
//!
//! - **v1**：FAF1 的 `advances[]` / `kernPairs[].value` 是**烘焙字号 `metrics.font_size_px`
//!   下的像素值**（`font_advance.rs` 模块文档已钉住），请求字号下按
//!   `scale = font_size_px / asset.metrics.font_size_px` 缩放：
//!   `advance_px = raw * scale`，`kern_px = raw_kern * scale`。
//! - **v2**：`advancesUnits` / `kernPairsUnits` / 度量是字体单位；请求字号下每个值经
//!   `units_to_px`（`f32(f32(units) * f32(font_size_px)) / f32(units_per_em)`，先乘后除）
//!   直接派生，禁止先算烘焙 px 再乘 `font_size_px / baked`（f32 舍入不同）。
//! - FAF1 的 `ascent` / `descent` **都是非负幅度**（v1 px；v2 `ascenderUnits` /
//!   `descenderUnits` 单位；`bake-font-asset.mjs` 对两者取 `Math.abs(...)`，解码器校验
//!   `>= 0`）；`lineGap` / `lineGapUnits` 是有限可负值（`font_asset.rs` 测试明确允许负值）。
//! - 主 face 缩放后度量：
//!   - v1：`ascent = metrics.ascent * scale`、`descent = metrics.descent * scale`
//!     （输出均 >= 0）、**自然行高 = `(metrics.ascent + metrics.descent + metrics.line_gap)
//!     * scale`**（先求和再乘 scale，与 `font_advance.rs` 的 px 基准契约一致）；
//!     `x_height = metrics.x_height.map(|x| x * scale)`。
//!   - v2：`ascent = units_to_px(ascenderUnits)`、`descent = units_to_px(descenderUnits)`、
//!     `line_gap = units_to_px(lineGapUnits)`（各按请求字号独立派生），
//!     **自然行高 = `ascent + descent + line_gap`**；
//!     `x_height = xHeightUnits.map(|u| units_to_px(u))`。
//! - `line_height_px: None`（CSS `line-height: normal`）：`line_ascent` /
//!   `line_box_height` 输出 `None`，由 driver 按其文档缺省取 `ascent` / `normal_line_height`
//!   （无半行距的自然行盒）。
//! - `line_height_px: Some(lh)`：`line_box_height = Some(lh)`，
//!   `line_ascent = Some((lh - (ascent + descent)) / 2.0 + ascent)`——与
//!   `src/air-font/text-layout.mjs` `baselineY = lineTop + (lineHeightPx - (ascentPx +
//!   descentPx)) / 2 + ascentPx` 以及 `input.rs` `TextMetrics`/`InlineEntry::Text`
//!   `line_ascent` / `line_box_height` 约定一致（半行距加在 ascent 之上）。
//!   driver 要求 `line_ascent >= 0`（`check_text_metric`），所以显式行高小到把基线推到
//!   行盒之上时返回 [`FontRunBridgeError::NegativeLineAscent`]。
//! - `trim_width` 恒 `None`（driver 文档：缺省沿用 `None`，引擎按 `width` 处理）。
//!
//! # 字号契约
//!
//! - NaN/±Inf → [`FontRunBridgeError::NonFiniteFontSize`]；
//! - `< 0`（含 `-0.001`）→ [`FontRunBridgeError::InvalidFontSize`]；
//! - `== 0.0`（含 `-0.0`）→ [`FontRunBridgeError::ZeroFontSize`]：`font_advance.rs` 允许
//!   零字号（零宽文本），但零字号下主 face 自然行高恒为 `0`，违反 `V2LayoutDriver`
//!   的 `normal_line_height > 0` 硬校验（`ZeroNormalLineHeight`）。本桥 fail-closed 返回
//!   结构化错误，**不**用主 face 度量夹一个猜出来的正行高；
//! - 非有限缩放 / 缩放后度量或 total width 溢出 → [`FontRunBridgeError::FontSizeScaleOverflow`]
//!   或 [`FontRunBridgeError::NonFiniteAdvance`] / [`FontRunBridgeError::NonFiniteAdvanceSum`]。
//!
//! # `letter_spacing_px` / `word_spacing_px`
//!
//! 每个归一化后的 `char` 步进按 `text-layout.mjs` 公式叠加：
//! `step = 烘焙 advance（含同面 kern） + letter_spacing（非零宽格式符） + word_spacing（词分隔符）`。
//! - `letter_spacing_px` 叠加在除零宽格式码点（`is_letter_spacing_ignored_format`，
//!   镜像 `grapheme-break.mjs` `isLetterSpacingIgnoredFormat`：U+200B、U+00AD、U+200E/F、
//!   U+202A..E、U+2060..64、U+2066..6F、U+FEFF、U+061C、U+180E）之外的每个码点后。
//!   诚实范围：**未实现 UAX #29 扩展字素簇分段**，组合记号/ZWJ 序列按逐码点叠加 letter
//!   spacing（CSS Text 3 §7.2 按簇尾叠加的差异已记录，不静默近似为“已实现”）。
//! - `word_spacing_px` 叠加在 CSS Text 3 §7.1 词分隔符上：U+0020 以及
//!   `WORD_SEPARATOR_EXTRA`（U+00A0、U+1361、U+10100、U+10101、U+1039F、U+1091F），
//!   与 `text-layout.mjs` 模块头契约一致；NBSP 等按 char 保留、不裁行尾。
//! - 两者均须有限；结果步进必须有限且 `>= 0`（driver 拒绝负/非有限 `advances`），
//!   否则返回 [`FontRunBridgeError::NonFiniteAdvance`] / [`FontRunBridgeError::NegativeAdvance`]。
//!
//! # `white_space` 归一化契约（镜像 `text-layout.mjs` `normalizeWhiteSpaceText`）
//!
//! **CRITICAL INVARIANT**：`V2TextInput.text` 是引擎按 `char` 边界断行的文本，而
//! `advances` 也按 `text.chars()` 下标一一对应；因此任何改变字符数的空白折叠都**同时**
//! 作用于 `text` 与 `advances`：被折叠掉的字符从两者中一并移除，保留字符的 advance
//! 在归一化后的序列上重新按真实字链计量（kern 也作用于最终序列）。每次返回前断言
//! `text.chars().count() == advances.len()`。
//!
//! 1. 行尾统一（所有模式）：`CRLF` / 孤立 `CR` → `LF`（U+000D 不会出现在输出）；
//!    U+2028/U+2029 不当作段分隔符，按普通码点透传。
//! 2. `Pre` / `PreWrap`：空格、制表符、换行原样保留（`PreWrap` 与 `Pre` 的差别只在
//!    引擎是否允许软折行，属样式层；本桥产出相同的 `V2TextInput`）。
//! 3. `PreLine`：`VT`(U+000B)/`FF`(U+000C)/`NEL`(U+0085) 连续段折叠为单个空格；保留 `LF`
//!    硬换行；每行内 `[ \t]+` 折叠为单个空格。
//! 4. `Normal` / `Nowrap`：`VT`/`FF`/`NEL` 段折叠为空格；`[ \t\n]+` 折叠为单个空格
//!    （段分隔符按 CSS Text 3 §4.1.1 变空格并参与折叠，因此无硬换行输出）。
//!
//! 硬换行码点（归一化后仍存在者：`LF`、`LS`、`PS` 恒为硬换行；`Pre`/`PreWrap` 下
//! `VT`/`FF`/`NEL` 也是硬换行，与 `text-layout.mjs` `isHardBreak` 一致）：**不查字链**、
//! advance 恒 `0`（与 JS hard-break item 不占字形一致），且打断 kern 链。引擎当前仅对
//! `LF` 强制换行；需要其它硬换行字符强制断行的调用方应先把它们统一成 `LF`。
//!
//! 制表符：`Normal`/`Nowrap`/`PreLine` 下折叠为 U+0020（按空格计入 `word_spacing`）；
//! `Pre`/`PreWrap` 下保留 U+0009，步进采用**静态制表位**语义
//! `advance = space_advance × tab_size + letter_spacing`（CSS Text 3 §4.2 `tab-size`
//! 缺省 8；不含 `word_spacing`；不取 U+0009 的字形 advance），不依赖行内 pen 位置
//! （逐字符静态 `advances` 表无法表达随行首位置变化的制表位）。`space_advance` 取
//! 字链 U+0020 的解析结果；字链缺 U+0020 时返回 `MissingGlyph { code_point: 0x20 }`。
//!
//! # 诚实范围（未实现即结构化报错或文档声明的子集）
//!
//! - `text-transform`：仅支持 `TextTransformMode::None`；任何大小写/全角/全角假名模式
//!   返回 [`FontRunBridgeError::UnsupportedFeature`]（要求完整 Unicode 大小写与 locale
//!   映射表，本内核未烘焙，绝不按 ASCII 近似）。调用方应在进入本桥前完成变换。
//! - GSUB/GPOS shaping（`liga`/`clig`/`calt`/`kern` feature 之外的 OpenType 整形）、
//!   UAX #29 扩展字素簇分段、bidi、`text-align: justify` 展开：均不在本桥范围。
//! - M271：软连字符 U+00AD 的行尾连字符替换由布局引擎完成（断行机会 + 软折行行尾显形）；
//!   本桥只给出 provider 实测的 U+002D advance（`V2TextInput::soft_hyphen_advance`，
//!   仅当文本含 U+00AD 且字链覆盖 U+002D 时；缺 U+002D → `None` fail-safe 不显形），
//!   U+00AD 自身的字链 advance 按普通码点计量（隐藏零宽由引擎/文本管线按格式符处理）。
//! - `line_break_opportunities` 的码点对规则与序列 lookahead 见该函数文档。
//!
//! # 稳定错误码（[`FontRunBridgeError::code`]）
//!
//! | code | variant |
//! | ---- | ------- |
//! | 1 | `MissingGlyph` |
//! | 2 | `EmptyFontChain` |
//! | 3 | `NonFiniteFontSize` |
//! | 4 | `InvalidFontSize` |
//! | 5 | `ZeroFontSize` |
//! | 6 | `NonFiniteSpacing` |
//! | 7 | `NonFiniteLineHeight` |
//! | 8 | `NonPositiveLineHeight` |
//! | 9 | `NegativeLineAscent` |
//! | 10 | `FontSizeScaleOverflow` |
//! | 11 | `NonFiniteAdvance` |
//! | 12 | `NegativeAdvance` |
//! | 13 | `NonFiniteAdvanceSum` |
//! | 14 | `UnsupportedFeature` |

// M1507（Phase C ABI 消费者）接线前测试是唯一调用方；显式允许 dead_code，避免
// wasm 构建为每个未接线方法打印 never used 噪声（与 font_advance.rs 同惯例）。
#![allow(dead_code)]

use std::fmt;

use super::font_advance::{FontAdvanceError, FontChain};
use super::grapheme::cluster_boundaries;
use crate::style::font_asset::units_to_px;
use crate::v2_layout_driver::V2TextInput;

/// CSS `tab-size` 缺省值（CSS Text 3 §4.2）。
pub const DEFAULT_TAB_SIZE: u32 = 8;

/// CSS `white-space` 模式子集（`TextRunFontSpec::white_space`）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WhiteSpaceMode {
    /// 折叠空格/制表符/段分隔符为一个空格，允许软折行。
    Normal,
    /// 与 `Normal` 相同的空白折叠；软折行由引擎样式层禁止。
    Nowrap,
    /// 原样保留空格、制表符与段分隔符（`LF` 为硬换行）。
    Pre,
    /// 与 `Pre` 相同的文本/步进归一化；软折行语义由引擎样式层决定。
    PreWrap,
    /// 保留段分隔符为硬换行，行内空格/制表符折叠为单个空格。
    PreLine,
}

impl WhiteSpaceMode {
    /// 是否原样保留 U+0020 与 U+0009（`Pre` / `PreWrap`）。
    pub fn preserves_spaces(self) -> bool {
        matches!(self, WhiteSpaceMode::Pre | WhiteSpaceMode::PreWrap)
    }

    /// 是否保留硬换行（`Pre` / `PreWrap` / `PreLine`）。
    pub fn preserves_segment_breaks(self) -> bool {
        matches!(
            self,
            WhiteSpaceMode::Pre | WhiteSpaceMode::PreWrap | WhiteSpaceMode::PreLine
        )
    }
}

/// CSS `text-transform` 模式。仅 [`TextTransformMode::None`] 受支持；其余模式返回
/// [`FontRunBridgeError::UnsupportedFeature`]（本内核不烘焙大小写/locale 映射表）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextTransformMode {
    None,
    Uppercase,
    Lowercase,
    Capitalize,
    FullWidth,
    FullSizeKana,
}

/// 一个文本 run 的字体/空白输入参数。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TextRunFontSpec {
    /// 请求字号（px）；必须有限且 `> 0`（见模块文档字号契约）。
    pub font_size_px: f32,
    /// CSS `letter-spacing`（px，有限；叠加在每个非零宽格式码点后）。
    pub letter_spacing_px: f32,
    /// CSS `word-spacing`（px，有限；叠加在 U+0020 及 CSS 词分隔符上）。
    pub word_spacing_px: f32,
    /// 显式 `line-height`（px，有限且 `> 0`）；`None` = CSS `line-height: normal`。
    pub line_height_px: Option<f32>,
    /// CSS `white-space` 模式。
    pub white_space: WhiteSpaceMode,
    /// 仅支持 [`TextTransformMode::None`]；其余返回 `UnsupportedFeature`。
    pub text_transform: TextTransformMode,
    /// `Pre`/`PreWrap` 保留制表符的静态制表位宽度（空格 advance 的倍数）。
    pub tab_size: u32,
    /// 是否应用同面 kern（ABI v2 文本运行描述符 `apply_kerning`；默认 `true`）。
    pub apply_kerning: bool,
    /// M205 RUST_PIPELINE: apply letter-spacing once per UAX #29 extended grapheme
    /// cluster tail (CSS Text 3 §7.2) instead of once per scalar, skip hidden
    /// zero-width format glyphs and use kern across hidden format chars.
    #[cfg(feature = "abi-v2")]
    pub cluster_letter_spacing: bool,
    /// M205 RUST_PIPELINE: `font-variant-numeric: tabular-nums` digit advance
    /// equalization (ASCII 0..9 share the per-face maximum advance).
    #[cfg(feature = "abi-v2")]
    pub tabular_numeric: bool,
}

impl TextRunFontSpec {
    /// `font_size_px` + CSS 默认值（0 间距、`line-height: normal`、`white-space: normal`、
    /// 无 text-transform、`tab-size: 8`）。
    pub fn new(font_size_px: f32) -> Self {
        Self {
            font_size_px,
            letter_spacing_px: 0.0,
            word_spacing_px: 0.0,
            line_height_px: None,
            white_space: WhiteSpaceMode::Normal,
            text_transform: TextTransformMode::None,
            tab_size: DEFAULT_TAB_SIZE,
            apply_kerning: true,
            #[cfg(feature = "abi-v2")]
            cluster_letter_spacing: false,
            #[cfg(feature = "abi-v2")]
            tabular_numeric: false,
        }
    }

    pub fn with_letter_spacing(mut self, px: f32) -> Self {
        self.letter_spacing_px = px;
        self
    }

    pub fn with_word_spacing(mut self, px: f32) -> Self {
        self.word_spacing_px = px;
        self
    }

    pub fn with_line_height(mut self, px: Option<f32>) -> Self {
        self.line_height_px = px;
        self
    }

    pub fn with_white_space(mut self, mode: WhiteSpaceMode) -> Self {
        self.white_space = mode;
        self
    }

    pub fn with_text_transform(mut self, mode: TextTransformMode) -> Self {
        self.text_transform = mode;
        self
    }

    pub fn with_tab_size(mut self, tab_size: u32) -> Self {
        self.tab_size = tab_size;
        self
    }

    pub fn with_apply_kerning(mut self, apply_kerning: bool) -> Self {
        self.apply_kerning = apply_kerning;
        self
    }

    /// M205 RUST_PIPELINE: cluster-tail letter-spacing + hidden-format handling.
    #[cfg(feature = "abi-v2")]
    pub fn with_cluster_letter_spacing(mut self, enabled: bool) -> Self {
        self.cluster_letter_spacing = enabled;
        self
    }

    /// M205 RUST_PIPELINE: tabular-nums digit advance equalization.
    #[cfg(feature = "abi-v2")]
    pub fn with_tabular_numeric(mut self, enabled: bool) -> Self {
        self.tabular_numeric = enabled;
        self
    }
}

/// 桥错误。`code()` 返回稳定 u32（见模块文档表，绝不重编号）。
#[derive(Clone, Debug, PartialEq)]
pub enum FontRunBridgeError {
    /// 码点在字链所有 face 上都不可用；`char_index` 是归一化后 `text.chars()` 下标。
    MissingGlyph { code_point: u32, char_index: usize },
    /// 字链为空，没有主 face 度量（ascent/descent/自然行高）可用。
    EmptyFontChain,
    /// `font_size_px` 为 NaN / ±Inf。
    NonFiniteFontSize,
    /// `font_size_px < 0`。
    InvalidFontSize,
    /// `font_size_px == 0`（零字号自然行高为 0，违反 driver `normal_line_height > 0`）。
    ZeroFontSize,
    /// `letter_spacing_px` / `word_spacing_px` 非有限（`field` 指出具体字段）。
    NonFiniteSpacing { field: &'static str },
    /// `line_height_px` 非有限。
    NonFiniteLineHeight { field: &'static str },
    /// 行高（显式 `line_height_px` 或主 face 自然行高）非正。
    NonPositiveLineHeight { field: &'static str, value: f32 },
    /// 显式行高的半行距公式得到负的 `line_ascent`（driver 要求 `>= 0`）。
    NegativeLineAscent { value: f32 },
    /// 字号缩放后某字段溢出为 f32 非有限值（`field` 指出字段）。
    FontSizeScaleOverflow { field: &'static str },
    /// 叠加间距后某字符 advance 非有限。
    NonFiniteAdvance { char_index: usize },
    /// 叠加间距后某字符 advance 为负。
    NegativeAdvance { char_index: usize, value: f32 },
    /// 所有 advance 的 f32 左到右累加溢出为非有限值（driver 会拒绝 `advance_sum`）。
    NonFiniteAdvanceSum,
    /// 请求了未实现的 CSS Text 特性（如 `text-transform`）。
    UnsupportedFeature { feature: &'static str },
}

impl FontRunBridgeError {
    /// 稳定错误码（见模块文档表）。
    pub fn code(&self) -> u32 {
        match self {
            FontRunBridgeError::MissingGlyph { .. } => 1,
            FontRunBridgeError::EmptyFontChain => 2,
            FontRunBridgeError::NonFiniteFontSize => 3,
            FontRunBridgeError::InvalidFontSize => 4,
            FontRunBridgeError::ZeroFontSize => 5,
            FontRunBridgeError::NonFiniteSpacing { .. } => 6,
            FontRunBridgeError::NonFiniteLineHeight { .. } => 7,
            FontRunBridgeError::NonPositiveLineHeight { .. } => 8,
            FontRunBridgeError::NegativeLineAscent { .. } => 9,
            FontRunBridgeError::FontSizeScaleOverflow { .. } => 10,
            FontRunBridgeError::NonFiniteAdvance { .. } => 11,
            FontRunBridgeError::NegativeAdvance { .. } => 12,
            FontRunBridgeError::NonFiniteAdvanceSum => 13,
            FontRunBridgeError::UnsupportedFeature { .. } => 14,
        }
    }
}

impl fmt::Display for FontRunBridgeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            FontRunBridgeError::MissingGlyph {
                code_point,
                char_index,
            } => write!(
                f,
                "no face in font chain covers U+{code_point:04X} at char index {char_index} (missing glyph)"
            ),
            FontRunBridgeError::EmptyFontChain => {
                write!(f, "font chain is empty (primary face metrics unavailable)")
            }
            FontRunBridgeError::NonFiniteFontSize => write!(f, "font_size_px must be finite"),
            FontRunBridgeError::InvalidFontSize => write!(f, "font_size_px must not be negative"),
            FontRunBridgeError::ZeroFontSize => write!(
                f,
                "font_size_px must be > 0 (zero font size yields a zero natural line height, rejected by the V2TextInput contract)"
            ),
            FontRunBridgeError::NonFiniteSpacing { field } => {
                write!(f, "{field} must be finite")
            }
            FontRunBridgeError::NonFiniteLineHeight { field } => {
                write!(f, "{field} must be finite")
            }
            FontRunBridgeError::NonPositiveLineHeight { field, value } => {
                write!(f, "{field} must be > 0 (got {value})")
            }
            FontRunBridgeError::NegativeLineAscent { value } => write!(
                f,
                "explicit line-height yields negative line_ascent {value} (half-leading pushes the baseline above the line box; V2TextInput requires line_ascent >= 0)"
            ),
            FontRunBridgeError::FontSizeScaleOverflow { field } => write!(
                f,
                "{field} overflowed f32 non-finite after font-size scaling"
            ),
            FontRunBridgeError::NonFiniteAdvance { char_index } => write!(
                f,
                "advance at char index {char_index} is not finite after spacing"
            ),
            FontRunBridgeError::NegativeAdvance { char_index, value } => write!(
                f,
                "advance at char index {char_index} is negative ({value})"
            ),
            FontRunBridgeError::NonFiniteAdvanceSum => {
                write!(f, "advance sum overflowed f32 non-finite")
            }
            FontRunBridgeError::UnsupportedFeature { feature } => write!(
                f,
                "unsupported CSS Text feature `{feature}` (this bridge does not guess locale/full-width transforms or shaping)"
            ),
        }
    }
}

impl std::error::Error for FontRunBridgeError {}

fn map_advance_error(err: FontAdvanceError, _char_index: usize) -> FontRunBridgeError {
    match err {
        FontAdvanceError::MissingGlyph { code_point } => FontRunBridgeError::MissingGlyph {
            code_point,
            char_index: _char_index,
        },
        FontAdvanceError::NonFiniteFontSize => FontRunBridgeError::NonFiniteFontSize,
        FontAdvanceError::InvalidFontSize => FontRunBridgeError::InvalidFontSize,
        FontAdvanceError::FontSizeScaleOverflow => {
            FontRunBridgeError::FontSizeScaleOverflow { field: "advance" }
        }
    }
}

/// 校验 spec 的数值/特性范围。顺序：字号 → 间距 → 行高 → text-transform
/// （文档约定的稳定错误优先级）。
fn validate_spec(spec: &TextRunFontSpec) -> Result<(), FontRunBridgeError> {
    let size = spec.font_size_px;
    if !size.is_finite() {
        return Err(FontRunBridgeError::NonFiniteFontSize);
    }
    if size < 0.0 {
        return Err(FontRunBridgeError::InvalidFontSize);
    }
    if size == 0.0 {
        return Err(FontRunBridgeError::ZeroFontSize);
    }
    if !spec.letter_spacing_px.is_finite() {
        return Err(FontRunBridgeError::NonFiniteSpacing {
            field: "letter_spacing_px",
        });
    }
    if !spec.word_spacing_px.is_finite() {
        return Err(FontRunBridgeError::NonFiniteSpacing {
            field: "word_spacing_px",
        });
    }
    if let Some(line_height) = spec.line_height_px {
        if !line_height.is_finite() {
            return Err(FontRunBridgeError::NonFiniteLineHeight {
                field: "line_height_px",
            });
        }
        if line_height <= 0.0 {
            return Err(FontRunBridgeError::NonPositiveLineHeight {
                field: "line_height_px",
                value: line_height,
            });
        }
    }
    if spec.text_transform != TextTransformMode::None {
        return Err(FontRunBridgeError::UnsupportedFeature {
            feature: "text-transform",
        });
    }
    Ok(())
}

#[derive(Clone, Copy, Debug)]
struct RunMetrics {
    ascent: f32,
    descent: f32,
    normal_line_height: f32,
    line_ascent: Option<f32>,
    line_box_height: Option<f32>,
    x_height: Option<f32>,
}

#[inline]
fn clean_zero(value: f32) -> f32 {
    if value == 0.0 {
        0.0
    } else {
        value
    }
}

fn resolve_metrics(
    chain: &FontChain,
    spec: &TextRunFontSpec,
) -> Result<RunMetrics, FontRunBridgeError> {
    let primary = chain.primary().ok_or(FontRunBridgeError::EmptyFontChain)?;
    let metrics = &primary.asset.metrics;
    let (ascent, descent, natural, x_height) = if let Some(units) = primary.asset.unit_metrics() {
        let units_per_em = metrics.units_per_em;
        let ascent = units_to_px(units.ascender_units, spec.font_size_px, units_per_em);
        if !ascent.is_finite() {
            return Err(FontRunBridgeError::FontSizeScaleOverflow { field: "ascent" });
        }
        let descent = units_to_px(units.descender_units, spec.font_size_px, units_per_em);
        if !descent.is_finite() {
            return Err(FontRunBridgeError::FontSizeScaleOverflow { field: "descent" });
        }
        let line_gap = units_to_px(units.line_gap_units, spec.font_size_px, units_per_em);
        let natural = ascent + descent + line_gap;
        if !natural.is_finite() {
            return Err(FontRunBridgeError::FontSizeScaleOverflow {
                field: "normal_line_height",
            });
        }
        if natural <= 0.0 {
            return Err(FontRunBridgeError::NonPositiveLineHeight {
                field: "normal_line_height",
                value: natural,
            });
        }
        let x_height = match units.x_height_units {
            Some(x_units) => {
                let scaled = units_to_px(x_units, spec.font_size_px, units_per_em);
                if !scaled.is_finite() {
                    return Err(FontRunBridgeError::FontSizeScaleOverflow { field: "x_height" });
                }
                Some(clean_zero(scaled))
            }
            None => None,
        };
        (ascent, descent, natural, x_height)
    } else {
        let scale = spec.font_size_px / metrics.font_size_px;
        if !scale.is_finite() {
            return Err(FontRunBridgeError::FontSizeScaleOverflow { field: "scale" });
        }
        let ascent = metrics.ascent * scale;
        if !ascent.is_finite() {
            return Err(FontRunBridgeError::FontSizeScaleOverflow { field: "ascent" });
        }
        let descent = metrics.descent * scale;
        if !descent.is_finite() {
            return Err(FontRunBridgeError::FontSizeScaleOverflow { field: "descent" });
        }
        let natural = (metrics.ascent + metrics.descent + metrics.line_gap) * scale;
        if !natural.is_finite() {
            return Err(FontRunBridgeError::FontSizeScaleOverflow {
                field: "normal_line_height",
            });
        }
        if natural <= 0.0 {
            return Err(FontRunBridgeError::NonPositiveLineHeight {
                field: "normal_line_height",
                value: natural,
            });
        }
        let x_height = match metrics.x_height {
            Some(x) => {
                let scaled = x * scale;
                if !scaled.is_finite() {
                    return Err(FontRunBridgeError::FontSizeScaleOverflow { field: "x_height" });
                }
                Some(clean_zero(scaled))
            }
            None => None,
        };
        (ascent, descent, natural, x_height)
    };
    let (line_ascent, line_box_height) = match spec.line_height_px {
        Some(line_height) => {
            let half_leading = (line_height - (ascent + descent)) / 2.0;
            let ascent_with_leading = half_leading + ascent;
            if !ascent_with_leading.is_finite() {
                return Err(FontRunBridgeError::FontSizeScaleOverflow {
                    field: "line_ascent",
                });
            }
            if ascent_with_leading < 0.0 {
                return Err(FontRunBridgeError::NegativeLineAscent {
                    value: ascent_with_leading,
                });
            }
            (Some(clean_zero(ascent_with_leading)), Some(line_height))
        }
        None => (None, None),
    };
    Ok(RunMetrics {
        ascent: clean_zero(ascent),
        descent: clean_zero(descent),
        normal_line_height: clean_zero(natural),
        line_ascent,
        line_box_height,
        x_height,
    })
}

fn normalize_line_endings(raw_text: &str) -> String {
    let mut out = String::with_capacity(raw_text.len());
    let mut chars = raw_text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else {
            out.push(ch);
        }
    }
    out
}

/// `VT`(U+000B) / `FF`(U+000C) / `NEL`(U+0085) 连续段折叠为单个空格（非 pre 模式）。
fn fold_collapsible_breaks(unified: &str) -> String {
    let mut out = String::with_capacity(unified.len());
    let mut in_run = false;
    for ch in unified.chars() {
        if matches!(ch, '\u{000b}' | '\u{000c}' | '\u{0085}') {
            if !in_run {
                out.push(' ');
                in_run = true;
            }
        } else {
            out.push(ch);
            in_run = false;
        }
    }
    out
}

/// 按 `WhiteSpaceMode` 归一化文本（CRLF/CR → LF；其余规则见模块文档）。
fn normalize_white_space(raw_text: &str, mode: WhiteSpaceMode) -> String {
    let unified = normalize_line_endings(raw_text);
    match mode {
        WhiteSpaceMode::Pre | WhiteSpaceMode::PreWrap => unified,
        WhiteSpaceMode::PreLine => {
            let folded = fold_collapsible_breaks(&unified);
            let mut out = String::with_capacity(folded.len());
            let mut in_space_run = false;
            for ch in folded.chars() {
                match ch {
                    '\n' => {
                        out.push('\n');
                        in_space_run = false;
                    }
                    ' ' | '\t' => {
                        if !in_space_run {
                            out.push(' ');
                            in_space_run = true;
                        }
                    }
                    _ => {
                        out.push(ch);
                        in_space_run = false;
                    }
                }
            }
            out
        }
        WhiteSpaceMode::Normal | WhiteSpaceMode::Nowrap => {
            let folded = fold_collapsible_breaks(&unified);
            let mut out = String::with_capacity(folded.len());
            let mut in_space_run = false;
            for ch in folded.chars() {
                if matches!(ch, ' ' | '\t' | '\n') {
                    if !in_space_run {
                        out.push(' ');
                        in_space_run = true;
                    }
                } else {
                    out.push(ch);
                    in_space_run = false;
                }
            }
            out
        }
    }
}

fn is_space_like_code_point(cp: u32) -> bool {
    cp == 0x20 || cp == 0x09
}

/// 硬换行码点（归一化后仍存在者）。`LF`/`LS`/`PS` 恒为硬换行；`VT`/`FF`/`NEL` 仅在
/// 保留空格/换行的模式（`Pre`/`PreWrap`）下是硬换行。
fn is_hard_break_code_point(cp: u32, preserve_spaces: bool) -> bool {
    match cp {
        0x000a | 0x2028 | 0x2029 => true,
        0x000b | 0x000c | 0x0085 => preserve_spaces,
        _ => false,
    }
}

/// CSS Text 3 §7.2：letter-spacing 忽略的不可见零宽格式码点（镜像
/// `grapheme-break.mjs` `isLetterSpacingIgnoredFormat`，ZWJ/ZWNJ 不在此列）。
fn is_letter_spacing_ignored_format(cp: u32) -> bool {
    matches!(
        cp,
        0x200b
            | 0x00ad
            | 0x200e
            | 0x200f
            | 0x202a..=0x202e
            | 0x2060..=0x2064
            | 0x2066..=0x206f
            | 0xfeff
            | 0x061c
            | 0x180e
    )
}

/// CSS Text 3 §7.1 词分隔符（U+0020 + `text-layout.mjs` `WORD_SEPARATOR_EXTRA`）。
fn is_word_separator_code_point(cp: u32) -> bool {
    matches!(
        cp,
        0x0020 | 0x00a0 | 0x1361 | 0x10100 | 0x10101 | 0x1039f | 0x1091f
    )
}

fn finish_advance(step: f32, char_index: usize) -> Result<f32, FontRunBridgeError> {
    if !step.is_finite() {
        return Err(FontRunBridgeError::NonFiniteAdvance { char_index });
    }
    if step < 0.0 {
        return Err(FontRunBridgeError::NegativeAdvance {
            char_index,
            value: step,
        });
    }
    Ok(clean_zero(step))
}

/// CSS Text 3 §4.1.1 zero-width format glyphs that render as hidden (no glyph
/// painted, zero advance): the letter-spacing-ignored Cf set plus ZWNJ.
#[cfg(feature = "abi-v2")]
pub(crate) fn is_zero_width_format_glyph(cp: u32) -> bool {
    is_letter_spacing_ignored_format(cp) || cp == 0x200c
}

/// Per-scalar "cluster tail" mask mirroring `text-layout.mjs` `spacingAfter`:
/// the last non-ignored visible scalar of every UAX #29 extended grapheme
/// cluster receives letter-spacing exactly once (CSS Text 3 §7.2). Hard breaks
/// terminate the current run of visible scalars without consuming spacing.
#[cfg(feature = "abi-v2")]
pub(crate) fn spacing_tail_mask(chars: &[char], preserve_spaces: bool) -> Vec<bool> {
    let n = chars.len();
    let mut out = vec![false; n];
    let mut vis_indices: Vec<usize> = Vec::new();
    let mut vis_chars: Vec<char> = Vec::new();
    let flush = |vis_indices: &mut Vec<usize>, vis_chars: &mut Vec<char>, out: &mut Vec<bool>| {
        if vis_chars.is_empty() {
            return;
        }
        let boundaries = cluster_boundaries(vis_chars);
        for pair in boundaries.windows(2) {
            let last = pair[1] - 1;
            out[vis_indices[last]] = true;
        }
        vis_indices.clear();
        vis_chars.clear();
    };
    for (index, &ch) in chars.iter().enumerate() {
        let cp = ch as u32;
        if is_hard_break_code_point(cp, preserve_spaces) {
            flush(&mut vis_indices, &mut vis_chars, &mut out);
            continue;
        }
        if is_zero_width_format_glyph(cp) {
            continue;
        }
        vis_indices.push(index);
        vis_chars.push(ch);
    }
    flush(&mut vis_indices, &mut vis_chars, &mut out);
    out
}

/// Legacy (default ABI v2) advance loop: per-scalar letter-spacing, no hidden
/// format special-casing, no tabular digit equalization. Output stays
/// byte-identical to the pre-M205 bridge.
fn compute_legacy_advances(
    chain: &FontChain,
    chars: &[char],
    spec: &TextRunFontSpec,
    preserve_spaces: bool,
) -> Result<Vec<f32>, FontRunBridgeError> {
    let char_count = chars.len();
    let mut advances: Vec<f32> = vec![0.0; char_count];
    let mut space_advance: Option<f32> = None;

    let mut index = 0usize;
    while index < char_count {
        let cp = chars[index] as u32;
        if cp == 0x09 && preserve_spaces {
            // 保留制表符：静态制表位 = space_advance × tab_size，不查 U+0009 字形，
            // 不叠 word_spacing，不参与相邻码点 kern；letter-spacing 照常叠加。
            let base = match space_advance {
                Some(value) => value,
                None => match chain.resolve_advance(0x20, spec.font_size_px) {
                    Ok(resolved) => {
                        space_advance = Some(resolved.advance_px);
                        resolved.advance_px
                    }
                    Err(err) => {
                        return Err(match err {
                            FontAdvanceError::MissingGlyph { code_point } => {
                                FontRunBridgeError::MissingGlyph {
                                    code_point,
                                    char_index: index,
                                }
                            }
                            other => map_advance_error(other, index),
                        });
                    }
                },
            };
            let mut step = base * (spec.tab_size as f32) + spec.letter_spacing_px;
            if step == 0.0 {
                step = 0.0;
            }
            advances[index] = finish_advance(step, index)?;
            index += 1;
            continue;
        }
        if is_hard_break_code_point(cp, preserve_spaces) {
            // 硬换行不占字形：advance 0、不查字链、打断 kern 链。
            advances[index] = 0.0;
            index += 1;
            continue;
        }
        // 连续普通码点段：段内按真实字链求 advance + 同面 kern。
        let segment_start = index;
        let mut segment_end = index;
        while segment_end < char_count {
            let current = chars[segment_end] as u32;
            if (current == 0x09 && preserve_spaces)
                || is_hard_break_code_point(current, preserve_spaces)
            {
                break;
            }
            segment_end += 1;
        }
        let code_points: Vec<u32> = chars[segment_start..segment_end]
            .iter()
            .map(|&ch| ch as u32)
            .collect();
        let measured = match chain.measure_run_advances(&code_points, spec.font_size_px, spec.apply_kerning) {
            Ok(values) => values,
            Err(FontAdvanceError::MissingGlyph { code_point }) => {
                // 定位段内首个失败字符，让错误携带归一化 char 下标。
                for (offset, &cp) in code_points.iter().enumerate() {
                    if let Err(err) = chain.resolve_advance(cp, spec.font_size_px) {
                        return Err(match err {
                            FontAdvanceError::MissingGlyph { code_point } => {
                                FontRunBridgeError::MissingGlyph {
                                    code_point,
                                    char_index: segment_start + offset,
                                }
                            }
                            other => map_advance_error(other, segment_start + offset),
                        });
                    }
                }
                return Err(FontRunBridgeError::MissingGlyph {
                    code_point,
                    char_index: segment_start,
                });
            }
            Err(other) => return Err(map_advance_error(other, segment_start)),
        };
        for (offset, &cp) in code_points.iter().enumerate() {
            let mut step = measured[offset];
            if !is_letter_spacing_ignored_format(cp) {
                step += spec.letter_spacing_px;
            }
            if is_word_separator_code_point(cp) {
                step += spec.word_spacing_px;
            }
            advances[segment_start + offset] = finish_advance(step, segment_start + offset)?;
        }
        index = segment_end;
    }
    Ok(advances)
}

/// M205 RUST_PIPELINE advance loop: hidden zero-width format glyphs get zero
/// advance and are skipped for kern/letter-spacing (kern chain continues across
/// them), letter-spacing lands once on each extended grapheme cluster tail, and
/// `tabular_numeric` equalizes ASCII digit base advances to the per-face maximum.
#[cfg(feature = "abi-v2")]
fn compute_pipeline_advances(
    chain: &FontChain,
    chars: &[char],
    spec: &TextRunFontSpec,
    preserve_spaces: bool,
) -> Result<Vec<f32>, FontRunBridgeError> {
    let n = chars.len();
    let size = spec.font_size_px;
    let mut hidden = vec![false; n];
    for (i, &ch) in chars.iter().enumerate() {
        hidden[i] = is_zero_width_format_glyph(ch as u32);
    }
    let cluster_tails = if spec.cluster_letter_spacing {
        spacing_tail_mask(chars, preserve_spaces)
    } else {
        vec![false; n]
    };

    // Per-face tabular advance map (max over ASCII digits 0..9 resolving to that face).
    let mut tabular_by_face: Vec<(usize, f32)> = Vec::new();
    if spec.tabular_numeric {
        let mut digit_faces: Vec<usize> = Vec::new();
        for (i, &ch) in chars.iter().enumerate() {
            let cp = ch as u32;
            if hidden[i] || is_hard_break_code_point(cp, preserve_spaces) {
                continue;
            }
            if (0x30..=0x39).contains(&cp) {
                let face = chain
                    .resolve_face_index(cp, size)
                    .map_err(|err| map_advance_error(err, i))?;
                if !digit_faces.contains(&face) {
                    digit_faces.push(face);
                }
            }
        }
        for face in digit_faces {
            let mut max_advance = 0.0f32;
            let mut found = false;
            for digit in 0x30..=0x39u32 {
                if let Ok(resolved) = chain.resolve_advance(digit, size) {
                    if resolved.face_index == face {
                        found = true;
                        if resolved.advance_px > max_advance {
                            max_advance = resolved.advance_px;
                        }
                    }
                }
            }
            if found {
                tabular_by_face.push((face, max_advance));
            }
        }
    }

    let mut base = vec![0.0f32; n];
    let mut face_slot = vec![usize::MAX; n];
    let mut space_advance: Option<f32> = None;
    for i in 0..n {
        let cp = chars[i] as u32;
        if hidden[i] {
            continue;
        }
        if cp == 0x09 && preserve_spaces {
            let base_space = match space_advance {
                Some(value) => value,
                None => match chain.resolve_advance(0x20, size) {
                    Ok(resolved) => {
                        space_advance = Some(resolved.advance_px);
                        resolved.advance_px
                    }
                    Err(err) => return Err(map_advance_error(err, i)),
                },
            };
            base[i] = base_space * (spec.tab_size as f32);
            if let Ok(resolved) = chain.resolve_advance(0x20, size) {
                face_slot[i] = resolved.face_index;
            }
            continue;
        }
        if is_hard_break_code_point(cp, preserve_spaces) {
            continue;
        }
        let resolved = chain
            .resolve_advance(cp, size)
            .map_err(|err| map_advance_error(err, i))?;
        face_slot[i] = resolved.face_index;
        let mut advance = resolved.advance_px;
        if spec.tabular_numeric && (0x30..=0x39).contains(&cp) {
            if let Some(&(_, common)) = tabular_by_face
                .iter()
                .find(|(face, _)| *face == resolved.face_index)
            {
                advance = common;
            }
        }
        base[i] = advance;
    }

    let mut advances = vec![0.0f32; n];
    let mut previous_visible: Option<(u32, usize)> = None;
    for i in 0..n {
        let cp = chars[i] as u32;
        if is_hard_break_code_point(cp, preserve_spaces) {
            advances[i] = 0.0;
            previous_visible = None;
            continue;
        }
        if hidden[i] {
            advances[i] = 0.0;
            continue;
        }
        let face = face_slot[i];
        let mut step = base[i];
        let is_preserved_tab = cp == 0x09 && preserve_spaces;
        if is_preserved_tab {
            if cluster_tails[i] {
                step += spec.letter_spacing_px;
            }
        } else {
            if spec.apply_kerning {
                if let Some((previous_cp, previous_face)) = previous_visible {
                    if previous_face == face {
                        let kern = chain
                            .pair_kern_px(previous_cp, cp, size, true)
                            .map_err(|err| map_advance_error(err, i))?;
                        if kern != 0.0 {
                            step += kern;
                            if !step.is_finite() {
                                return Err(FontRunBridgeError::NonFiniteAdvance { char_index: i });
                            }
                        }
                    }
                }
            }
            if spec.cluster_letter_spacing {
                if cluster_tails[i] {
                    step += spec.letter_spacing_px;
                }
            } else if !is_letter_spacing_ignored_format(cp) {
                step += spec.letter_spacing_px;
            }
            if is_word_separator_code_point(cp) {
                step += spec.word_spacing_px;
            }
        }
        advances[i] = finish_advance(step, i)?;
        // M389: 保留制表符不是字形（不查 U+0009 cmap / kern 对）——打断 kern 链，
        // 与 legacy 路径（制表符切段）及 JS provider 对缺失 kern 对返回 0 同口径。
        previous_visible = if is_preserved_tab { None } else { Some((cp, face)) };
    }
    Ok(advances)
}

/// 把 `FontChain` + 原始文本 + run 样式整形成 [`V2TextInput`]。
///
/// 返回保证：
/// - `text.chars().count() == advances.len()`（硬不变量，返回前断言）；
/// - 每个 `advances[i]` 有限且 `>= 0`，f32 左到右累加有限；
/// - `ascent`/`descent`/`normal_line_height` 有限且 `ascent`/`descent >= 0`、
///   `normal_line_height > 0`（满足 `V2LayoutDriver` 的文本输入校验）；
/// - `x_height` 来自主 face（`None` 当 FAF1 未置 `HAS_XHEIGHT`）；
/// - 任何缺字返回 [`FontRunBridgeError::MissingGlyph`]（携带码点与归一化 `char` 下标），
///   绝不替代 `.notdef` 或猜测宽度。
///
/// 错误顺序：字号（非有限/负/零）→ 间距有限性 → 行高有限性/正性 → `text-transform`
/// 支持 → 主 face 存在与度量缩放 → 空白归一化后的逐字符字形解析。
pub fn build_text_input(
    chain: &FontChain,
    raw_text: &str,
    spec: &TextRunFontSpec,
) -> Result<V2TextInput, FontRunBridgeError> {
    validate_spec(spec)?;
    let metrics = resolve_metrics(chain, spec)?;
    let text = normalize_white_space(raw_text, spec.white_space);
    let chars: Vec<char> = text.chars().collect();
    let char_count = chars.len();
    let preserve_spaces = spec.white_space.preserves_spaces();
    #[cfg(feature = "abi-v2")]
    let advances: Vec<f32> = if spec.cluster_letter_spacing || spec.tabular_numeric {
        compute_pipeline_advances(chain, &chars, spec, preserve_spaces)?
    } else {
        compute_legacy_advances(chain, &chars, spec, preserve_spaces)?
    };
    #[cfg(not(feature = "abi-v2"))]
    let advances: Vec<f32> = compute_legacy_advances(chain, &chars, spec, preserve_spaces)?;
    let _ = char_count;

    // driver 会按同一顺序累加 advances；此处提前 fail-closed，绝不把非有限总宽交给 driver。
    let mut total = 0.0f32;
    for &advance in &advances {
        total += advance;
        if !total.is_finite() {
            return Err(FontRunBridgeError::NonFiniteAdvanceSum);
        }
    }
    debug_assert!(total >= 0.0);

    assert_eq!(
        text.chars().count(),
        advances.len(),
        "V2TextInput text and advances must align on char boundaries"
    );
    // M271: 软连字符 U+00AD 软折行行尾替换为可见 U+002D 的连字符 advance 来自 provider
    // 字链对 U+002D 的实测（不猜 em 比例）；字链缺 U+002D 时 None（fail-safe：不显形）。
    let soft_hyphen_advance = if chars.contains(&'\u{ad}') {
        chain
            .resolve_advance(0x002d, spec.font_size_px)
            .ok()
            .map(|resolved| resolved.advance_px)
            .filter(|advance| advance.is_finite() && *advance >= 0.0)
    } else {
        None
    };
    Ok(V2TextInput {
        text,
        advances,
        ascent: metrics.ascent,
        descent: metrics.descent,
        normal_line_height: metrics.normal_line_height,
        line_ascent: metrics.line_ascent,
        line_box_height: metrics.line_box_height,
        trim_width: None,
        x_height: metrics.x_height,
        soft_hyphen_advance,
    })
}

// ---------------------------------------------------------------------------
// 断行机会（码点对规则 + 序列 lookahead）
// ---------------------------------------------------------------------------

fn in_sorted_ranges(ranges: &[(u32, u32)], code_point: u32) -> bool {
    for &(start, end) in ranges {
        if code_point >= start && code_point <= end {
            return true;
        }
        if code_point < start {
            return false;
        }
    }
    false
}

/// UAX #14 LB11/LB12：WJ（U+2060/U+FEFF）与 GL（U+00A0 NBSP、U+2011 非断连字符）两侧禁折。
fn is_no_break_around_code_point(cp: u32) -> bool {
    cp == 0x2060 || cp == 0xfeff || cp == 0x00a0 || cp == 0x2011
}

/// UAX #14 B2：EM DASH 等破折号两侧可断（LB17 `× B2` / `B2 ×`）。
fn is_break_both_code_point(cp: u32) -> bool {
    cp == 0x2014 || (0x2e3a..=0x2e3b).contains(&cp)
}

/// UAX #14 NS（nonstarter 不可起行）+ 严格 CJ 小假名/长音符/中点等。
/// 与 `font_advance.rs` 的私有 `NONSTARTER_RANGES` 及 JS `text-layout.mjs` 同表
/// （`font_advance.rs` 未导出该表，M1509 范围仅允许本文件与 `mod.rs`，故局部镜像）。
const NONSTARTER_RANGES: &[(u32, u32)] = &[
    (0x17d6, 0x17d6),
    (0x203c, 0x203d),
    (0x2047, 0x2049),
    (0x3005, 0x3005),
    (0x301c, 0x301c),
    (0x3035, 0x3035),
    (0x303b, 0x303c),
    (0x3041, 0x3041),
    (0x3043, 0x3043),
    (0x3045, 0x3045),
    (0x3047, 0x3047),
    (0x3049, 0x3049),
    (0x3063, 0x3063),
    (0x3083, 0x3083),
    (0x3085, 0x3085),
    (0x3087, 0x3087),
    (0x308e, 0x308e),
    (0x3095, 0x3096),
    (0x309b, 0x309c),
    (0x309d, 0x309e),
    (0x30a0, 0x30a0),
    (0x30a1, 0x30a1),
    (0x30a3, 0x30a3),
    (0x30a5, 0x30a5),
    (0x30a7, 0x30a7),
    (0x30a9, 0x30a9),
    (0x30c3, 0x30c3),
    (0x30e3, 0x30e3),
    (0x30e5, 0x30e5),
    (0x30e7, 0x30e7),
    (0x30ee, 0x30ee),
    (0x30f5, 0x30f6),
    (0x30fb, 0x30fb),
    (0x30fc, 0x30fc),
    (0x30fd, 0x30fe),
    (0x31f0, 0x31ff),
    (0xa015, 0xa015),
    (0xfe13, 0xfe14),
    (0xfe54, 0xfe55),
    (0xff1a, 0xff1b),
    (0xff64, 0xff65),
    (0xff67, 0xff70),
    (0xff9e, 0xff9f),
    (0x16fe0, 0x16fe3),
    (0x16ff2, 0x16ff3),
    (0x1b132, 0x1b132),
    (0x1b150, 0x1b152),
    (0x1b155, 0x1b155),
    (0x1b164, 0x1b168),
    (0x1f679, 0x1f67b),
];

fn is_nonstarter_code_point(cp: u32) -> bool {
    in_sorted_ranges(NONSTARTER_RANGES, cp)
}

/// 计算 `text` 的软折行机会，返回**字符边界下标**升序列表。
///
/// 返回值 `b`（`1 <= b < text.chars().count()`）表示允许在 `chars[b - 1]` 与 `chars[b]`
/// 之间软折行（即新行从 `chars[b]` 开始）；与 `V2TextInput`/`InlineEntry::Text` 的
/// `char` 索引口径一致。空串或单字符返回空列表。
///
/// 规则层次（镜像 `src/air-font/text-layout.mjs` `canBreakAtBoundary` 的序列级包装）：
/// 1. 硬换行相邻边界不是软折行机会（`LF`/`LS`/`PS` 恒为硬换行；`preserve_spaces` 下
///    `VT`/`FF`/`NEL` 也是）。
/// 2. ZWSP / WJ / GL 边界直接委托 [`FontChain::can_break_between`]（与 pair 级一致）。
/// 3. 空白（U+0020 / U+0009）：
///    - LB17 `B2 SP* × B2`：间隔两侧首个非空白码点同为 B2（U+2014 / U+2E3A..3B）时，
///      间隔内每个边界都禁折（`font_advance.rs` 头注明确缺失的序列级规则之一）；
///    - `preserve_spaces == false`（CSS Normal/Nowrap）：空格后的边界允许折行
///      （含连续空格间的每个边界；行尾空格裁剪是引擎行布局的职责）；
///    - `preserve_spaces == true`（Pre/PreWrap）：跳过后续连续空白看首个非空白码点，
///      若它是主 face 禁则起首（[`FontChain::is_prohibit_line_start`]）或 UAX #14
///      nonstarter，则该边界禁折；无后续非空白或遇硬换行时允许；
///    - 非空格码点与空白之间的边界一律禁折（折行机会放在空格之后）。
/// 4. 非空白码点之间：先应用 `//` 协议前缀左看（U+002F 且其后仍是 U+002F，或前一个
///    码点也是 U+002F 时禁折——`font_advance.rs` 头注明确缺失的第二条序列级规则），
///    其余委托 [`FontChain::can_break_between`]（CJK 逐字、Latin 词内、禁则起/止、
///    BA/HY/SY、B2、ZWSP、WJ/GL、emoji 等 pair 级规则）。
///
/// 5. UAX #29 扩展字素簇守卫（M389 TEXT-1，镜像 JS `canBreakAtBoundary` 的
///    `sameCluster[i]` 检查）：簇内边界（组合记号 / ZWJ 序列 / 区域指示符对 /
///    Hangul Jamo 组合 / 变体选择符等）一律不产生折行机会。
///
/// 诚实范围：不特殊处理隐藏零宽格式项（这些 code point 按 pair 级
/// `can_break_between` 规则判定）。
pub fn line_break_opportunities(
    chain: &FontChain,
    text: &str,
    preserve_spaces: bool,
) -> Vec<usize> {
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    if n < 2 {
        return Vec::new();
    }
    let cps: Vec<u32> = chars.iter().map(|&ch| ch as u32).collect();
    // 簇内边界禁折：boundary_is_cluster[b] 表示 b 是 UAX #29 扩展字素簇边界。
    let mut boundary_is_cluster = vec![false; n + 1];
    for boundary in cluster_boundaries(&chars) {
        boundary_is_cluster[boundary] = true;
    }

    // prev_non_space[i] = 小于 i 的最近非空白码点下标
    let mut prev_non_space: Vec<Option<usize>> = vec![None; n];
    let mut last: Option<usize> = None;
    for i in 0..n {
        prev_non_space[i] = last;
        if !is_space_like_code_point(cps[i]) {
            last = Some(i);
        }
    }
    // next_non_space[i] = 大于等于 i 的最近非空白码点下标（无则 n）
    let mut next_non_space: Vec<usize> = vec![n; n + 1];
    let mut next = n;
    for i in (0..n).rev() {
        if !is_space_like_code_point(cps[i]) {
            next = i;
        }
        next_non_space[i] = next;
    }

    let mut out: Vec<usize> = Vec::new();
    for i in 0..n - 1 {
        // 字素簇内部边界不产生折行机会（与 JS sameCluster[i] 同口径）。
        if !boundary_is_cluster[i + 1] {
            continue;
        }
        let prev = cps[i];
        let right = cps[i + 1];
        if is_hard_break_code_point(prev, preserve_spaces)
            || is_hard_break_code_point(right, preserve_spaces)
        {
            continue;
        }
        if prev == 0x200b
            || right == 0x200b
            || is_no_break_around_code_point(prev)
            || is_no_break_around_code_point(right)
        {
            if chain.can_break_between(prev, right) {
                out.push(i + 1);
            }
            continue;
        }
        if is_space_like_code_point(prev) {
            // LB17 B2 SP* × B2：间隔两侧非空白码点同为 B2 时，间隔内所有边界禁折。
            if let Some(pj) = prev_non_space[i] {
                if is_break_both_code_point(cps[pj]) {
                    let nj = next_non_space[i + 1];
                    if nj < n && is_break_both_code_point(cps[nj]) {
                        continue;
                    }
                }
            }
            if !preserve_spaces {
                out.push(i + 1);
                continue;
            }
            let j = next_non_space[i + 1];
            if j >= n || is_hard_break_code_point(cps[j], preserve_spaces) {
                out.push(i + 1);
                continue;
            }
            if !chain.is_prohibit_line_start(cps[j]) && !is_nonstarter_code_point(cps[j]) {
                out.push(i + 1);
            }
            continue;
        }
        if is_space_like_code_point(right) {
            continue;
        }
        // `//` 协议前缀左看：连续斜杠后禁折（含 `://` 与行首 `//`）。
        if prev == 0x002f && (right == 0x002f || (i > 0 && cps[i - 1] == 0x002f)) {
            continue;
        }
        if chain.can_break_between(prev, right) {
            out.push(i + 1);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layout::font_advance::{FontChain, FontChainEntry};
    use crate::style::font_asset::{decode_font_asset, fnv1a32_bytes, FontAsset};
    use crate::style::*;
    use crate::v2_layout_driver::{V2LayoutDriver, V2LayoutOutput, V2LayoutRequest};
    use crate::v2_session::{V2Session, V2SessionInput};
    use crate::v2_tree::{V2NodeFlags, V2OwnedTreeColumns};

    const FIXTURE_BYTES: &[u8] = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/font_asset_v1.faf1"
    ));

    fn fixture_asset() -> FontAsset {
        decode_font_asset(FIXTURE_BYTES).expect("committed FAF1 fixture decodes")
    }

    fn fixture_chain() -> FontChain {
        FontChain::new(vec![FontChainEntry::new(fixture_asset(), 1)])
    }

    // ------------------------------------------------------------------
    // 合成 FAF1 编码器（与 font_advance.rs 测试同布局规范，局部复用不修改它）
    // ------------------------------------------------------------------

    const HEADER_BYTES: usize = 128;
    const KERN_RECORD_BYTES: usize = 16;
    const INTERVAL_BYTES: usize = 8;
    const OFF_MAGIC: usize = 0;
    const OFF_VERSION: usize = 4;
    const OFF_FLAGS: usize = 8;
    const OFF_HEADER_BYTES: usize = 12;
    const OFF_TOTAL_BYTES: usize = 16;
    const OFF_FACE_INDEX: usize = 20;
    const OFF_UNITS_PER_EM: usize = 24;
    const OFF_FONT_SIZE_PX: usize = 28;
    const OFF_ASCENT: usize = 32;
    const OFF_DESCENT: usize = 36;
    const OFF_LINE_GAP: usize = 40;
    const OFF_X_HEIGHT: usize = 44;
    const OFF_FONT_HASH: usize = 48;
    const OFF_GLYPH_COUNT: usize = 52;
    const OFF_ADVANCE_MODE: usize = 56;
    const OFF_ADVANCE_COUNT: usize = 60;
    const OFF_KERN_COUNT: usize = 64;
    const OFF_COVERAGE_COUNT: usize = 68;
    const OFF_PROHIBIT_START_COUNT: usize = 72;
    const OFF_PROHIBIT_END_COUNT: usize = 76;
    const OFF_CODEPOINTS_OFFSET: usize = 80;
    const OFF_ADVANCES_OFFSET: usize = 84;
    const OFF_KERN_OFFSET: usize = 88;
    const OFF_COVERAGE_OFFSET: usize = 92;
    const OFF_PROHIBIT_START_OFFSET: usize = 96;
    const OFF_PROHIBIT_END_OFFSET: usize = 100;
    const OFF_CHECKSUM: usize = 104;

    fn put_u32(bytes: &mut [u8], offset: usize, value: u32) {
        bytes[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
    }

    fn put_f32(bytes: &mut [u8], offset: usize, value: f32) {
        put_u32(bytes, offset, value.to_bits());
    }

    #[derive(Clone)]
    struct SynthAsset {
        units_per_em: u32,
        font_size_px: f32,
        ascent: f32,
        descent: f32,
        line_gap: f32,
        x_height: Option<f32>,
        face_index: u32,
        font_hash: u32,
        code_points: Vec<u32>,
        advances: Vec<f32>,
        kern: Vec<(u32, u32, f32)>,
        coverage: Vec<(u32, u32)>,
        prohibit_start: Vec<(u32, u32)>,
        prohibit_end: Vec<(u32, u32)>,
    }

    impl SynthAsset {
        fn new() -> Self {
            Self {
                units_per_em: 2048,
                font_size_px: 16.0,
                ascent: 12.8,
                descent: 3.2,
                line_gap: 0.0,
                x_height: None,
                face_index: 0,
                font_hash: 0x1234_abcd,
                code_points: Vec::new(),
                advances: Vec::new(),
                kern: Vec::new(),
                coverage: Vec::new(),
                prohibit_start: Vec::new(),
                prohibit_end: Vec::new(),
            }
        }

        fn encode(&self) -> Vec<u8> {
            assert_eq!(self.code_points.len(), self.advances.len(), "parallel advances");
            let n = u32::try_from(self.code_points.len()).expect("code point count fits u32");
            let k = u32::try_from(self.kern.len()).expect("kern count fits u32");
            let cov = u32::try_from(self.coverage.len()).expect("coverage count fits u32");
            let ps = u32::try_from(self.prohibit_start.len()).expect("prohibit start count fits u32");
            let pe = u32::try_from(self.prohibit_end.len()).expect("prohibit end count fits u32");
            let flags = (if self.x_height.is_some() { 1u32 } else { 0 })
                | (if k > 0 { 2 } else { 0 })
                | (if cov > 0 { 4 } else { 0 });
            let codepoints_offset = HEADER_BYTES as u32;
            let advances_offset = codepoints_offset + 4 * n;
            let kern_offset = advances_offset + 4 * n;
            let coverage_offset = kern_offset + KERN_RECORD_BYTES as u32 * k;
            let prohibit_start_offset = coverage_offset + INTERVAL_BYTES as u32 * cov;
            let prohibit_end_offset = prohibit_start_offset + INTERVAL_BYTES as u32 * ps;
            let total_bytes = prohibit_end_offset + INTERVAL_BYTES as u32 * pe;
            let mut out = vec![0u8; total_bytes as usize];
            out[OFF_MAGIC..OFF_MAGIC + 4].copy_from_slice(b"FAF1");
            put_u32(&mut out, OFF_VERSION, 1);
            put_u32(&mut out, OFF_FLAGS, flags);
            put_u32(&mut out, OFF_HEADER_BYTES, HEADER_BYTES as u32);
            put_u32(&mut out, OFF_TOTAL_BYTES, total_bytes);
            put_u32(&mut out, OFF_FACE_INDEX, self.face_index);
            put_u32(&mut out, OFF_UNITS_PER_EM, self.units_per_em);
            put_f32(&mut out, OFF_FONT_SIZE_PX, self.font_size_px);
            put_f32(&mut out, OFF_ASCENT, self.ascent);
            put_f32(&mut out, OFF_DESCENT, self.descent);
            put_f32(&mut out, OFF_LINE_GAP, self.line_gap);
            put_f32(&mut out, OFF_X_HEIGHT, self.x_height.unwrap_or(0.0));
            put_u32(&mut out, OFF_FONT_HASH, self.font_hash);
            put_u32(&mut out, OFF_GLYPH_COUNT, n);
            put_u32(&mut out, OFF_ADVANCE_MODE, 1);
            put_u32(&mut out, OFF_ADVANCE_COUNT, n);
            put_u32(&mut out, OFF_KERN_COUNT, k);
            put_u32(&mut out, OFF_COVERAGE_COUNT, cov);
            put_u32(&mut out, OFF_PROHIBIT_START_COUNT, ps);
            put_u32(&mut out, OFF_PROHIBIT_END_COUNT, pe);
            put_u32(&mut out, OFF_CODEPOINTS_OFFSET, codepoints_offset);
            put_u32(&mut out, OFF_ADVANCES_OFFSET, advances_offset);
            put_u32(&mut out, OFF_KERN_OFFSET, kern_offset);
            put_u32(&mut out, OFF_COVERAGE_OFFSET, coverage_offset);
            put_u32(&mut out, OFF_PROHIBIT_START_OFFSET, prohibit_start_offset);
            put_u32(&mut out, OFF_PROHIBIT_END_OFFSET, prohibit_end_offset);
            for index in 0..self.code_points.len() {
                put_u32(&mut out, codepoints_offset as usize + index * 4, self.code_points[index]);
                put_f32(&mut out, advances_offset as usize + index * 4, self.advances[index]);
            }
            for (index, &(left, right, value)) in self.kern.iter().enumerate() {
                let offset = kern_offset as usize + index * KERN_RECORD_BYTES;
                put_u32(&mut out, offset, left);
                put_u32(&mut out, offset + 4, right);
                put_f32(&mut out, offset + 8, value);
            }
            let write_intervals = |out: &mut [u8], base: usize, intervals: &[(u32, u32)]| {
                for (index, &(start, end)) in intervals.iter().enumerate() {
                    put_u32(out, base + index * INTERVAL_BYTES, start);
                    put_u32(out, base + index * INTERVAL_BYTES + 4, end);
                }
            };
            write_intervals(&mut out, coverage_offset as usize, &self.coverage);
            write_intervals(&mut out, prohibit_start_offset as usize, &self.prohibit_start);
            write_intervals(&mut out, prohibit_end_offset as usize, &self.prohibit_end);
            let checksum = fnv1a32_bytes(&out[HEADER_BYTES..]);
            put_u32(&mut out, OFF_CHECKSUM, checksum);
            out
        }

        fn decode(&self) -> FontAsset {
            decode_font_asset(&self.encode()).expect("synthetic FAF1 asset decodes")
        }
    }

    // ------------------------------------------------------------------
    // V2 布局 driver 测试台（typed 128-word 样式 + HAS_TEXT 会话）
    // ------------------------------------------------------------------

    fn words() -> Vec<u32> {
        vec![0u32; TYPED_STYLE_STRIDE_WORDS]
    }

    fn code_of(table: &[&str], keyword: &str) -> u32 {
        table
            .iter()
            .position(|item| *item == keyword)
            .unwrap_or_else(|| panic!("keyword {keyword} present in table")) as u32
    }

    fn set_px(target: &mut [u32], unit_word: usize, value_word: usize, value: f32) {
        target[unit_word] = TYPED_STYLE_UNIT_PX;
        target[value_word] = value.to_bits();
    }

    fn bfc_block(width: f32, height: f32) -> Vec<u32> {
        let mut target = words();
        target[TYPED_STYLE_WORD_DISPLAY] = code_of(&TYPED_STYLE_DISPLAY_KEYWORDS, "block");
        set_px(
            &mut target,
            TYPED_STYLE_WORD_WIDTH_UNIT,
            TYPED_STYLE_WORD_WIDTH_VALUE,
            width,
        );
        set_px(
            &mut target,
            TYPED_STYLE_WORD_HEIGHT_UNIT,
            TYPED_STYLE_WORD_HEIGHT_VALUE,
            height,
        );
        target[TYPED_STYLE_WORD_OVERFLOW] = code_of(&TYPED_STYLE_OVERFLOW_KEYWORDS, "hidden");
        target
    }

    fn auto_block() -> Vec<u32> {
        let mut target = words();
        target[TYPED_STYLE_WORD_DISPLAY] = code_of(&TYPED_STYLE_DISPLAY_KEYWORDS, "block");
        target
    }

    fn text_session(container_width: f32, container_height: f32) -> V2Session {
        let mut cols = V2OwnedTreeColumns::initialized(2);
        cols.parent_index[0] = -1;
        cols.style_id[0] = 0;
        cols.external_node_id[0] = 100;
        cols.flags[0] = 0;
        cols.parent_index[1] = 0;
        cols.style_id[1] = 1;
        cols.external_node_id[1] = 101;
        cols.flags[1] = V2NodeFlags::HAS_TEXT;
        cols.text_run_id[1] = 0;
        let mut session = V2Session::new();
        session
            .set_full_tree(V2SessionInput {
                columns: cols,
                styles: vec![bfc_block(container_width, container_height), auto_block()],
                text_run_count: 1,
            })
            .expect("valid session input");
        session
    }

    fn run_text_layout(
        container_width: f32,
        container_height: f32,
        input: V2TextInput,
    ) -> V2LayoutOutput {
        let session = text_session(container_width, container_height);
        let mut driver = V2LayoutDriver::new();
        let inputs = vec![None, Some(input)];
        let request = V2LayoutRequest::new(container_width, container_height)
            .with_text_inputs(&inputs);
        driver.run(&session, &request).expect("layout run succeeds")
    }

    fn close(actual: f32, expected: f32, tol: f32) -> bool {
        (actual - expected).abs() <= tol
    }

    // ------------------------------------------------------------------
    // 1. 步进 / kern / 间距 / 度量
    // ------------------------------------------------------------------

    #[test]
    fn m1509_ascii_advances_include_same_face_kern() {
        let chain = fixture_chain();
        let input = build_text_input(&chain, "AV", &TextRunFontSpec::new(16.0)).unwrap();
        assert_eq!(input.text, "AV");
        // 烘焙 16px：A = 10.5；V = 10.25 + kern(A,V) -1.25 = 9.0。
        assert_eq!(input.advances, vec![10.5, 9.0]);
        assert_eq!(input.advances.len(), input.text.chars().count());
        let measured = chain.measure_run_advances(&[0x41, 0x56], 16.0, true).unwrap();
        assert_eq!(input.advances, measured);
        // 32px 线性翻倍。
        let doubled = build_text_input(&chain, "AV", &TextRunFontSpec::new(32.0)).unwrap();
        assert_eq!(doubled.advances, vec![21.0, 18.0]);
    }

    #[test]
    fn m1509_letter_and_word_spacing_contract() {
        let chain = fixture_chain();
        let spec = TextRunFontSpec::new(16.0)
            .with_letter_spacing(1.5)
            .with_word_spacing(3.0);
        let input = build_text_input(&chain, "A V", &spec).unwrap();
        // A: 10.5 + 1.5 = 12.0；空格: 5.125 + 1.5 + 3.0 = 9.625；
        // V: kern(space,V)=0 → 10.25 + 1.5 = 11.75。
        assert_eq!(input.advances, vec![12.0, 9.625, 11.75]);
        // 纯 word_spacing 只作用于词分隔符（U+0020 + NBSP 等）。
        let word_only = TextRunFontSpec::new(16.0).with_word_spacing(2.0);
        let no_space = build_text_input(&chain, "AV", &word_only).unwrap();
        assert_eq!(no_space.advances, vec![10.5, 9.0]);
        let nbsp = chain.resolve_advance(0x00a0, 16.0).unwrap().advance_px;
        let with_nbsp = build_text_input(&chain, "A\u{00a0}B", &word_only).unwrap();
        assert_eq!(with_nbsp.advances[1], nbsp + 2.0);
    }

    #[test]
    fn m1509_metrics_match_primary_face_positive_magnitudes_and_natural_line_height() {
        let chain = fixture_chain();
        let input = build_text_input(&chain, "A", &TextRunFontSpec::new(16.0)).unwrap();
        assert_eq!(input.ascent, 12.796875);
        assert_eq!(input.descent, 3.203125);
        // (1638 + 410 + 67) / 128 = 2115 / 128
        assert_eq!(input.normal_line_height, 16.5234375);
        assert_eq!(input.line_ascent, None);
        assert_eq!(input.line_box_height, None);
        assert_eq!(input.trim_width, None);
        assert_eq!(input.x_height, Some(8.453125));

        let double = build_text_input(&chain, "A", &TextRunFontSpec::new(32.0)).unwrap();
        assert_eq!(double.advances, vec![21.0]);
        assert_eq!(double.ascent, 25.59375);
        assert_eq!(double.descent, 6.40625);
        assert_eq!(double.normal_line_height, 33.046875);
        assert_eq!(double.x_height, Some(16.90625));
    }

    #[test]
    fn m1509_explicit_line_height_applies_half_leading_to_line_ascent_and_box_height() {
        let chain = fixture_chain();
        let spec = TextRunFontSpec::new(16.0).with_line_height(Some(24.0));
        let input = build_text_input(&chain, "A", &spec).unwrap();
        assert_eq!(input.normal_line_height, 16.5234375);
        assert_eq!(input.line_box_height, Some(24.0));
        // half-leading = (24 - (12.796875 + 3.203125)) / 2 = 4.0
        // line_ascent = 4.0 + 12.796875 = 16.796875
        assert_eq!(input.line_ascent, Some(16.796875));
    }

    // ------------------------------------------------------------------
    // 2. 结构化错误
    // ------------------------------------------------------------------

    #[test]
    fn m1509_font_size_validation_rejects_non_finite_negative_and_zero() {
        let chain = fixture_chain();
        for size in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let err = build_text_input(&chain, "A", &TextRunFontSpec::new(size)).unwrap_err();
            assert_eq!(err, FontRunBridgeError::NonFiniteFontSize, "size {size}");
            assert_eq!(err.code(), 3);
        }
        // 非法字号优先于缺字。
        let err = build_text_input(&chain, "\u{10FFFD}", &TextRunFontSpec::new(f32::NAN)).unwrap_err();
        assert_eq!(err, FontRunBridgeError::NonFiniteFontSize);
        for size in [-1.0f32, -16.0, -1e-6] {
            let err = build_text_input(&chain, "A", &TextRunFontSpec::new(size)).unwrap_err();
            assert_eq!(err, FontRunBridgeError::InvalidFontSize, "size {size}");
            assert_eq!(err.code(), 4);
        }
        // font_size == 0：空文本也拒绝（driver 要求 normal_line_height > 0）。
        for size in [0.0f32, -0.0] {
            for text in ["A", ""] {
                let err = build_text_input(&chain, text, &TextRunFontSpec::new(size)).unwrap_err();
                assert_eq!(err, FontRunBridgeError::ZeroFontSize, "size {size} text {text:?}");
                assert_eq!(err.code(), 5);
            }
        }
    }

    #[test]
    fn m1509_spacing_and_line_height_validation_are_structured() {
        let chain = fixture_chain();
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let err = build_text_input(&chain, "A", &TextRunFontSpec::new(16.0).with_letter_spacing(bad))
                .unwrap_err();
            assert_eq!(
                err,
                FontRunBridgeError::NonFiniteSpacing {
                    field: "letter_spacing_px"
                }
            );
            assert_eq!(err.code(), 6);
            let err = build_text_input(&chain, "A", &TextRunFontSpec::new(16.0).with_word_spacing(bad))
                .unwrap_err();
            assert_eq!(
                err,
                FontRunBridgeError::NonFiniteSpacing {
                    field: "word_spacing_px"
                }
            );
            let err = build_text_input(&chain, "A", &TextRunFontSpec::new(16.0).with_line_height(Some(bad)))
                .unwrap_err();
            assert_eq!(
                err,
                FontRunBridgeError::NonFiniteLineHeight {
                    field: "line_height_px"
                }
            );
            assert_eq!(err.code(), 7);
        }
        for bad in [0.0f32, -0.0, -1.0] {
            let err = build_text_input(&chain, "A", &TextRunFontSpec::new(16.0).with_line_height(Some(bad)))
                .unwrap_err();
            assert!(
                matches!(
                    err,
                    FontRunBridgeError::NonPositiveLineHeight {
                        field: "line_height_px",
                        ..
                    }
                ),
                "got {err:?}"
            );
            assert_eq!(err.code(), 8);
        }
        // 负 letter_spacing 把 advance 压成负数 → NegativeAdvance（driver 会拒绝负 advance）。
        let err = build_text_input(
            &chain,
            "A",
            &TextRunFontSpec::new(16.0).with_letter_spacing(-20.0),
        )
        .unwrap_err();
        assert_eq!(
            err,
            FontRunBridgeError::NegativeAdvance {
                char_index: 0,
                value: -9.5
            }
        );
        assert_eq!(err.code(), 12);
        let err = build_text_input(
            &chain,
            " ",
            &TextRunFontSpec::new(16.0).with_word_spacing(-10.0),
        )
        .unwrap_err();
        assert_eq!(
            err,
            FontRunBridgeError::NegativeAdvance {
                char_index: 0,
                value: -4.875
            }
        );
    }

    #[test]
    fn m1509_text_transform_non_none_returns_unsupported_feature() {
        let chain = fixture_chain();
        for mode in [
            TextTransformMode::Uppercase,
            TextTransformMode::Lowercase,
            TextTransformMode::Capitalize,
            TextTransformMode::FullWidth,
            TextTransformMode::FullSizeKana,
        ] {
            let spec = TextRunFontSpec::new(16.0).with_text_transform(mode);
            let err = build_text_input(&chain, "a", &spec).unwrap_err();
            assert_eq!(
                err,
                FontRunBridgeError::UnsupportedFeature {
                    feature: "text-transform"
                }
            );
            assert_eq!(err.code(), 14);
            assert!(err.to_string().contains("text-transform"));
        }
        assert!(build_text_input(
            &chain,
            "a",
            &TextRunFontSpec::new(16.0).with_text_transform(TextTransformMode::None)
        )
        .is_ok());
    }

    #[test]
    fn m1509_missing_glyph_reports_code_point_and_char_index_never_guesses() {
        let chain = fixture_chain();
        let pua = 0x10fffd; // Plane 16 PUA：烘焙表与 coverage 之外
        assert_eq!(
            chain.resolve_advance(pua, 16.0),
            Err(FontAdvanceError::MissingGlyph { code_point: pua })
        );
        let err = build_text_input(&chain, "AB\u{10fffd}C", &TextRunFontSpec::new(16.0)).unwrap_err();
        assert_eq!(
            err,
            FontRunBridgeError::MissingGlyph {
                code_point: pua,
                char_index: 2
            }
        );
        assert_eq!(err.code(), 1);
        let rendered = err.to_string();
        assert!(rendered.contains("U+10FFFD"), "{rendered}");
        assert!(rendered.contains("char index 2"), "{rendered}");
        let as_error: &dyn std::error::Error = &err;
        assert!(as_error.to_string().contains("U+10FFFD"));

        // char_index 是归一化后的 text 下标：折叠后 "A   PUA" → "A PUA"。
        let err = build_text_input(&chain, "A   \u{10fffd}", &TextRunFontSpec::new(16.0)).unwrap_err();
        assert_eq!(
            err,
            FontRunBridgeError::MissingGlyph {
                code_point: pua,
                char_index: 2
            }
        );
        // 重复缺字取首个失败字符。
        let err = build_text_input(&chain, "A\u{10fffd}\u{10fffd}", &TextRunFontSpec::new(16.0)).unwrap_err();
        assert_eq!(
            err,
            FontRunBridgeError::MissingGlyph {
                code_point: pua,
                char_index: 1
            }
        );
    }

    #[test]
    fn m1509_empty_chain_returns_structured_error() {
        let empty = FontChain::default();
        let err = build_text_input(&empty, "A", &TextRunFontSpec::new(16.0)).unwrap_err();
        assert_eq!(err, FontRunBridgeError::EmptyFontChain);
        assert_eq!(err.code(), 2);
        assert!(err.to_string().contains("empty"));
        // 字号仍优先校验。
        let err = build_text_input(&empty, "A", &TextRunFontSpec::new(f32::NAN)).unwrap_err();
        assert_eq!(err, FontRunBridgeError::NonFiniteFontSize);
    }

    #[test]
    fn m1509_scale_overflow_non_positive_line_height_and_negative_line_ascent() {
        let fixture = fixture_chain();
        // 主 face 自然行高缩放溢出。
        let err = build_text_input(&fixture, "A", &TextRunFontSpec::new(f32::MAX)).unwrap_err();
        assert_eq!(
            err,
            FontRunBridgeError::FontSizeScaleOverflow {
                field: "normal_line_height"
            }
        );
        assert_eq!(err.code(), 10);

        // 度量缩放有限但 glyph advance 溢出。
        let mut tiny_metrics = SynthAsset::new();
        tiny_metrics.font_size_px = 1.0;
        tiny_metrics.ascent = 0.0;
        tiny_metrics.descent = 0.0;
        tiny_metrics.line_gap = 1.0;
        tiny_metrics.coverage = vec![(0x41, 0x41)];
        tiny_metrics.code_points = vec![0x41];
        tiny_metrics.advances = vec![10.0];
        let tiny_chain = FontChain::new(vec![FontChainEntry::new(tiny_metrics.decode(), 1)]);
        let err = build_text_input(&tiny_chain, "A", &TextRunFontSpec::new(f32::MAX)).unwrap_err();
        assert_eq!(
            err,
            FontRunBridgeError::FontSizeScaleOverflow { field: "advance" }
        );

        // 自然行高非正（负 lineGap 允许解码，但求和后 <= 0 必须拒绝）。
        let mut non_positive = SynthAsset::new();
        non_positive.ascent = 0.0;
        non_positive.descent = 0.0;
        non_positive.line_gap = -1.0;
        non_positive.coverage = vec![(0x41, 0x41)];
        non_positive.code_points = vec![0x41];
        non_positive.advances = vec![10.0];
        let chain = FontChain::new(vec![FontChainEntry::new(non_positive.decode(), 1)]);
        let err = build_text_input(&chain, "A", &TextRunFontSpec::new(16.0)).unwrap_err();
        assert_eq!(
            err,
            FontRunBridgeError::NonPositiveLineHeight {
                field: "normal_line_height",
                value: -1.0
            }
        );
        assert_eq!(err.code(), 8);

        // 显式行高导致负 line_ascent（driver 要求 >= 0）。
        let mut descent_heavy = SynthAsset::new();
        descent_heavy.ascent = 2.0;
        descent_heavy.descent = 10.0;
        descent_heavy.line_gap = 0.0;
        descent_heavy.coverage = vec![(0x41, 0x41)];
        descent_heavy.code_points = vec![0x41];
        descent_heavy.advances = vec![10.0];
        let chain = FontChain::new(vec![FontChainEntry::new(descent_heavy.decode(), 1)]);
        let err = build_text_input(
            &chain,
            "A",
            &TextRunFontSpec::new(16.0).with_line_height(Some(1.0)),
        )
        .unwrap_err();
        assert_eq!(err, FontRunBridgeError::NegativeLineAscent { value: -3.5 });
        assert_eq!(err.code(), 9);

        // advance 总和溢出（单字有限、f32 左到右累加变 inf）。
        let mut huge = SynthAsset::new();
        huge.font_size_px = 16.0;
        huge.ascent = 1.0;
        huge.descent = 1.0;
        huge.line_gap = 0.0;
        huge.coverage = vec![(0x41, 0x41)];
        huge.code_points = vec![0x41];
        huge.advances = vec![1e38];
        let chain = FontChain::new(vec![FontChainEntry::new(huge.decode(), 1)]);
        let err = build_text_input(&chain, "AA", &TextRunFontSpec::new(32.0)).unwrap_err();
        assert_eq!(err, FontRunBridgeError::NonFiniteAdvanceSum);
        assert_eq!(err.code(), 13);
    }

    #[test]
    fn m1509_error_codes_are_stable_distinct_and_display_useful() {
        let variants: Vec<FontRunBridgeError> = vec![
            FontRunBridgeError::MissingGlyph { code_point: 0x10fffd, char_index: 2 },
            FontRunBridgeError::EmptyFontChain,
            FontRunBridgeError::NonFiniteFontSize,
            FontRunBridgeError::InvalidFontSize,
            FontRunBridgeError::ZeroFontSize,
            FontRunBridgeError::NonFiniteSpacing { field: "letter_spacing_px" },
            FontRunBridgeError::NonFiniteLineHeight { field: "line_height_px" },
            FontRunBridgeError::NonPositiveLineHeight { field: "line_height_px", value: 0.0 },
            FontRunBridgeError::NegativeLineAscent { value: -1.0 },
            FontRunBridgeError::FontSizeScaleOverflow { field: "advance" },
            FontRunBridgeError::NonFiniteAdvance { char_index: 3 },
            FontRunBridgeError::NegativeAdvance { char_index: 4, value: -1.0 },
            FontRunBridgeError::NonFiniteAdvanceSum,
            FontRunBridgeError::UnsupportedFeature { feature: "text-transform" },
        ];
        let mut seen = std::collections::BTreeSet::new();
        for (index, variant) in variants.iter().enumerate() {
            let expected = index as u32 + 1;
            assert_eq!(variant.code(), expected, "{variant:?}");
            assert!(seen.insert(variant.code()));
            assert!(!variant.to_string().is_empty());
        }
        assert_eq!(variants.len(), 14);
        assert!(variants[6].to_string().contains("line_height_px"));
        assert!(variants[10].to_string().contains("char index 3"));
        assert_eq!(variants[0], FontRunBridgeError::MissingGlyph { code_point: 0x10fffd, char_index: 2 });
        assert_ne!(variants[0], FontRunBridgeError::MissingGlyph { code_point: 0x10fffd, char_index: 3 });
    }

    // ------------------------------------------------------------------
    // 3. 回退字链
    // ------------------------------------------------------------------

    #[test]
    fn m1509_fallback_chain_uses_face1_advance_while_kinsoku_uses_primary_table() {
        let primary = fixture_asset();
        assert_eq!(primary.advance_for_code_point(0x26), None);
        let mut secondary = SynthAsset::new();
        secondary.coverage = vec![(0x26, 0x26)];
        secondary.code_points = vec![0x26];
        secondary.advances = vec![6.25];
        // 副 face 刻意声明与主 face 相反的禁则表，验证 kinsoku 只读主 face。
        secondary.prohibit_start = vec![(0x41, 0x41), (0x6587, 0x6587)];
        secondary.prohibit_end = vec![(0x56, 0x56)];
        let secondary_asset = secondary.decode();
        assert!(secondary_asset.is_prohibit_line_start(0x6587));
        assert!(secondary_asset.is_prohibit_line_end(0x56));
        let chain = FontChain::new(vec![
            FontChainEntry::new(primary, 10),
            FontChainEntry::new(secondary_asset, 20),
        ]);
        let input = build_text_input(&chain, "A&B", &TextRunFontSpec::new(32.0)).unwrap();
        // A face0 21.0；& face1 6.25 * (32/16) = 12.5（跨面 kern 不生效）；B face0 20.5。
        assert_eq!(input.advances, vec![21.0, 12.5, 20.5]);
        // 禁则查主 face：文 在主 face 不是行首禁则（尽管副 face 说是）。
        assert!(!chain.is_prohibit_line_start(0x6587));
        assert_eq!(line_break_opportunities(&chain, "中文", false), vec![1]);
        // 主 face 禁则仍禁止在 。 前折行（即使前一字来自回退面）。
        assert!(!line_break_opportunities(&chain, "&。", false).contains(&1));
        // 副 face 的 0x41 行首禁则表不生效。
        assert!(line_break_opportunities(&chain, "中A", false).contains(&1));
    }

    #[test]
    fn m1509_missing_glyph_with_multi_face_chain_locates_first_failure() {
        let mut secondary = SynthAsset::new();
        secondary.coverage = vec![(0x26, 0x26)];
        secondary.code_points = vec![0x26];
        secondary.advances = vec![6.0];
        let chain = FontChain::new(vec![
            FontChainEntry::new(fixture_asset(), 1),
            FontChainEntry::new(secondary.decode(), 2),
        ]);
        let pua = 0x10fffd;
        let err = build_text_input(&chain, "A&\u{10fffd}", &TextRunFontSpec::new(16.0)).unwrap_err();
        assert_eq!(
            err,
            FontRunBridgeError::MissingGlyph {
                code_point: pua,
                char_index: 2
            }
        );
        // 回退面字符正常解析。
        let ok = build_text_input(&chain, "A&", &TextRunFontSpec::new(16.0)).unwrap();
        assert_eq!(ok.advances, vec![10.5, 6.0]);
    }

    // ------------------------------------------------------------------
    // 4. 空白折叠与 1:1 对齐不变量
    // ------------------------------------------------------------------

    #[test]
    fn m1509_whitespace_normal_and_nowrap_collapse_text_and_advances_together() {
        let chain = fixture_chain();
        let raw = "  A\t\nV  \t A  ";
        let normal = build_text_input(&chain, raw, &TextRunFontSpec::new(16.0)).unwrap();
        assert_eq!(normal.text, " A V A ");
        assert_eq!(normal.text.chars().count(), normal.advances.len());
        let cps: Vec<u32> = normal.text.chars().map(|ch| ch as u32).collect();
        let expected = chain.measure_run_advances(&cps, 16.0, true).unwrap();
        assert_eq!(normal.advances, expected);
        // 首空间 5.125；空格后 A 含 kern(space,A) = -0.5 → 10.0。
        assert_eq!(normal.advances[0], 5.125);
        assert_eq!(normal.advances[1], 10.0);
        let nowrap = build_text_input(
            &chain,
            raw,
            &TextRunFontSpec::new(16.0).with_white_space(WhiteSpaceMode::Nowrap),
        )
        .unwrap();
        assert_eq!(normal, nowrap);
        // 空白串折叠为单个 U+0020。
        let only_ws = build_text_input(&chain, " \t\n\r\n \t ", &TextRunFontSpec::new(16.0)).unwrap();
        assert_eq!(only_ws.text, " ");
        assert_eq!(only_ws.advances, vec![5.125]);
    }

    #[test]
    fn m1509_whitespace_pre_and_pre_wrap_preserve_spaces_tabs_and_newlines() {
        let chain = fixture_chain();
        let raw = " A\t\nB\r\n";
        let spec = TextRunFontSpec::new(16.0).with_white_space(WhiteSpaceMode::Pre);
        let pre = build_text_input(&chain, raw, &spec).unwrap();
        // CRLF → LF；空格/制表符/换行原样保留。
        assert_eq!(pre.text, " A\t\nB\n");
        assert_eq!(pre.text.chars().count(), pre.advances.len());
        // space 5.125；A 10.5 + kern(space,A) -0.5 = 10.0；tab = 8 * 5.125 = 41.0；
        // LF 硬换行 0；B 10.25；LF 0。
        assert_eq!(pre.advances, vec![5.125, 10.0, 41.0, 0.0, 10.25, 0.0]);
        let prewrap = build_text_input(
            &chain,
            raw,
            &TextRunFontSpec::new(16.0).with_white_space(WhiteSpaceMode::PreWrap),
        )
        .unwrap();
        assert_eq!(pre, prewrap);
        // 孤立 CR 统一为 LF；PreLine 与 Pre 对空格/制表符的差别见下个测试。
        let pre_cr = build_text_input(&chain, "A\rB", &spec).unwrap();
        assert_eq!(pre_cr.text, "A\nB");
        assert_eq!(pre_cr.advances, vec![10.5, 0.0, 10.25]);
    }

    #[test]
    fn m1509_preserved_tab_uses_static_tab_stops_and_validates_space_glyph() {
        let chain = fixture_chain();
        let spec = TextRunFontSpec::new(16.0)
            .with_white_space(WhiteSpaceMode::Pre)
            .with_tab_size(4)
            .with_letter_spacing(1.0);
        let input = build_text_input(&chain, "\tA", &spec).unwrap();
        assert_eq!(input.text, "\tA");
        // tab = 4 * 5.125 + 1.0 = 21.5（不叠 word_spacing、跨 tab 无 kern）；
        // A 段起点 kern 为 0 → 10.5 + 1.0 = 11.5。
        assert_eq!(input.advances, vec![21.5, 11.5]);
        // tab_size = 0 且无 letter_spacing：零宽制表符。
        let zero_tab = TextRunFontSpec::new(16.0)
            .with_white_space(WhiteSpaceMode::Pre)
            .with_tab_size(0);
        let input = build_text_input(&chain, "\tA", &zero_tab).unwrap();
        assert_eq!(input.advances, vec![0.0, 10.5]);
        // 字链缺 U+0020：制表位无法计量 → MissingGlyph 指向 U+0020 与 tab 下标。
        let mut no_space = SynthAsset::new();
        no_space.coverage = vec![(0x41, 0x41)];
        no_space.code_points = vec![0x41];
        no_space.advances = vec![10.0];
        let no_space_chain = FontChain::new(vec![FontChainEntry::new(no_space.decode(), 1)]);
        let err = build_text_input(&no_space_chain, "\tA", &zero_tab).unwrap_err();
        assert_eq!(
            err,
            FontRunBridgeError::MissingGlyph {
                code_point: 0x20,
                char_index: 0
            }
        );
    }

    #[test]
    fn m1509_pre_line_collapses_spaces_keeps_hard_breaks_with_zero_advance() {
        let chain = fixture_chain();
        let raw = "  A\t\t B\nC \tD\n\n  ";
        let spec = TextRunFontSpec::new(16.0).with_white_space(WhiteSpaceMode::PreLine);
        let input = build_text_input(&chain, raw, &spec).unwrap();
        assert_eq!(input.text, " A B\nC D\n\n ");
        assert_eq!(input.text.chars().count(), input.advances.len());
        let newline_positions: Vec<usize> = input
            .text
            .chars()
            .enumerate()
            .filter(|(_, ch)| *ch == '\n')
            .map(|(index, _)| index)
            .collect();
        assert_eq!(newline_positions, vec![4, 8, 9]);
        for position in newline_positions {
            assert_eq!(input.advances[position], 0.0, "LF advance at {position}");
        }
        // VT / FF / NEL 在 PreLine 折叠为空格；Pre/PreWrap 保留为硬换行（advance 0，不查字链）。
        let raw_ctrl = "A\u{000b}\u{000c}B";
        let normal = build_text_input(&chain, raw_ctrl, &TextRunFontSpec::new(16.0)).unwrap();
        assert_eq!(normal.text, "A B");
        let preline = build_text_input(&chain, raw_ctrl, &spec).unwrap();
        assert_eq!(preline.text, "A B");
        let pre = build_text_input(
            &chain,
            raw_ctrl,
            &TextRunFontSpec::new(16.0).with_white_space(WhiteSpaceMode::Pre),
        )
        .unwrap();
        assert_eq!(pre.text, "A\u{000b}\u{000c}B");
        assert_eq!(pre.advances, vec![10.5, 0.0, 0.0, 10.25]);
    }

    #[test]
    fn m1509_empty_text_and_whitespace_only_modes_keep_invariants() {
        let chain = fixture_chain();
        for mode in [
            WhiteSpaceMode::Normal,
            WhiteSpaceMode::Nowrap,
            WhiteSpaceMode::Pre,
            WhiteSpaceMode::PreWrap,
            WhiteSpaceMode::PreLine,
        ] {
            let spec = TextRunFontSpec::new(16.0).with_white_space(mode);
            let empty = build_text_input(&chain, "", &spec).unwrap();
            assert_eq!(empty.text, "");
            assert!(empty.advances.is_empty());
            assert_eq!(empty.normal_line_height, 16.5234375);
            assert_eq!(empty.text.chars().count(), empty.advances.len());
        }
        let normal = build_text_input(&chain, "   \t\n  ", &TextRunFontSpec::new(16.0)).unwrap();
        assert_eq!(normal.text, " ");
        assert_eq!(normal.advances, vec![5.125]);
        let preline_ws = build_text_input(
            &chain,
            " \t\n \t",
            &TextRunFontSpec::new(16.0).with_white_space(WhiteSpaceMode::PreLine),
        )
        .unwrap();
        assert_eq!(preline_ws.text, " \n ");
        assert_eq!(preline_ws.advances, vec![5.125, 0.0, 5.125]);
    }

    #[test]
    fn m1509_letter_spacing_ignores_zero_width_format_code_points_only() {
        let mut asset = SynthAsset::new();
        asset.coverage = vec![(0x41, 0x41), (0x200b, 0x200b), (0x200d, 0x200d)];
        asset.code_points = vec![0x41, 0x200b, 0x200d];
        asset.advances = vec![10.0, 0.0, 0.0];
        let chain = FontChain::new(vec![FontChainEntry::new(asset.decode(), 1)]);
        let spec = TextRunFontSpec::new(16.0).with_letter_spacing(2.0);
        let input = build_text_input(&chain, "A\u{200b}\u{200d}", &spec).unwrap();
        // A: 10 + 2 = 12；ZWSP 是忽略格式符 → 0；ZWJ 不在忽略表 → 0 + 2 = 2。
        assert_eq!(input.advances, vec![12.0, 0.0, 2.0]);
    }

    #[test]
    fn m1509_invariants_hold_across_modes_and_scripts() {
        let chain = fixture_chain();
        let samples = [
            "AV",
            "  A\t\nV  ",
            "中文，文日",
            "A\u{00a0}B",
            "😀 A中",
            "A\r\nB\rC\u{000b}D",
            " \t ",
        ];
        for raw in samples {
            for mode in [
                WhiteSpaceMode::Normal,
                WhiteSpaceMode::Nowrap,
                WhiteSpaceMode::Pre,
                WhiteSpaceMode::PreWrap,
                WhiteSpaceMode::PreLine,
            ] {
                for line_height in [None, Some(24.0)] {
                    let spec = TextRunFontSpec::new(16.0)
                        .with_white_space(mode)
                        .with_line_height(line_height)
                        .with_letter_spacing(0.25)
                        .with_word_spacing(0.5);
                    let input = build_text_input(&chain, raw, &spec)
                        .unwrap_or_else(|err| panic!("{raw:?} {mode:?}: {err}"));
                    assert_eq!(input.text.chars().count(), input.advances.len());
                    assert!(input.advances.iter().all(|value| value.is_finite() && *value >= 0.0));
                    let mut sum = 0.0f32;
                    for advance in &input.advances {
                        sum += advance;
                    }
                    assert!(sum.is_finite() && sum >= 0.0);
                    assert!(input.ascent.is_finite() && input.ascent >= 0.0);
                    assert!(input.descent.is_finite() && input.descent >= 0.0);
                    assert!(input.normal_line_height.is_finite() && input.normal_line_height > 0.0);
                    assert_eq!(input.trim_width, None);
                    if let Some(ascent) = input.line_ascent {
                        assert!(ascent.is_finite() && ascent >= 0.0);
                    }
                    if let Some(height) = input.line_box_height {
                        assert!(height.is_finite() && height >= 0.0);
                    }
                }
            }
        }
    }

    #[test]
    fn m1509_hostile_inputs_complete_without_panic() {
        let chain = fixture_chain();
        let spec = TextRunFontSpec::new(16.0);
        // 10,000 字符长串。
        let long = "a".repeat(10_000);
        let input = build_text_input(&chain, &long, &spec).unwrap();
        assert_eq!(input.text.chars().count(), 10_000);
        assert_eq!(input.advances.len(), 10_000);
        assert!(input.advances.iter().all(|&value| value == 8.75));
        let mut sum = 0.0f32;
        for &value in &input.advances {
            sum += value;
        }
        assert!(sum.is_finite());
        assert!(close(sum, 87_500.0, 100.0), "sum {sum}");
        // 10,000 空白字符在 normal / nowrap 模式下折叠为单个 U+0020。
        let ws = " \t\n".repeat(2_500);
        let collapsed = build_text_input(&chain, &ws, &spec).unwrap();
        assert_eq!(collapsed.text, " ");
        assert_eq!(collapsed.advances, vec![5.125]);
        let collapsed_nowrap = build_text_input(
            &chain,
            &ws,
            &TextRunFontSpec::new(16.0).with_white_space(WhiteSpaceMode::Nowrap),
        )
        .unwrap();
        assert_eq!(collapsed_nowrap, collapsed);
        // Pre 模式下 7,500 个字符全部保留：空格/制表符/换行（换行硬换行 0）。
        let pre = build_text_input(
            &chain,
            &ws,
            &TextRunFontSpec::new(16.0).with_white_space(WhiteSpaceMode::Pre),
        )
        .unwrap();
        assert_eq!(pre.text.chars().count(), 7_500);
        assert_eq!(pre.advances.len(), 7_500);
        assert!(pre.advances.iter().all(|value| value.is_finite() && *value >= 0.0));
        // 孤立 CR / CRLF。
        assert_eq!(build_text_input(&chain, "\r", &spec).unwrap().text, " ");
        assert_eq!(
            build_text_input(&chain, "\r\n", &TextRunFontSpec::new(16.0).with_white_space(WhiteSpaceMode::Pre))
                .unwrap()
                .text,
            "\n"
        );
        assert_eq!(build_text_input(&chain, "a\r\nb", &spec).unwrap().text, "a b");
        // NaN/Inf 间距已被结构化错误拒绝（不 panic）。
        assert!(build_text_input(&chain, "a", &TextRunFontSpec::new(16.0).with_letter_spacing(f32::NAN)).is_err());
        assert!(build_text_input(&chain, "a", &TextRunFontSpec::new(16.0).with_word_spacing(f32::INFINITY)).is_err());
    }

    // ------------------------------------------------------------------
    // 5. 断行机会
    // ------------------------------------------------------------------

    #[test]
    fn m1509_line_break_opportunities_latin_words_and_space_runs() {
        let chain = fixture_chain();
        assert!(line_break_opportunities(&chain, "", false).is_empty());
        assert!(line_break_opportunities(&chain, "a", false).is_empty());
        assert_eq!(line_break_opportunities(&chain, "hello world", false), vec![6]);
        assert_eq!(line_break_opportunities(&chain, "a b c", false), vec![2, 4]);
        assert_eq!(line_break_opportunities(&chain, "a   b", false), vec![2, 3, 4]);
        assert_eq!(line_break_opportunities(&chain, "a b", true), vec![2]);
        assert_eq!(line_break_opportunities(&chain, "a   b", true), vec![2, 3, 4]);
    }

    #[test]
    fn m1509_line_break_opportunities_kinsoku_classes_from_primary_fixture() {
        let chain = fixture_chain();
        // 禁则起首：不得在这些字符之前折行，之后可折。
        for ch in ['。', '、', '）', '》', '！', '？', '，', '」', '】'] {
            assert!(
                chain.is_prohibit_line_start(ch as u32),
                "fixture must mark {ch} prohibit-start"
            );
            let text = format!("中{ch}文");
            let opps = line_break_opportunities(&chain, &text, false);
            assert!(!opps.contains(&1), "must not break before {ch}: {opps:?}");
            assert!(opps.contains(&2), "must allow break after {ch}: {opps:?}");
        }
        // 禁则结尾：不得在这些字符之后折行，之前可折。
        for ch in ['（', '《', '「', '『', '【', '［', '｛'] {
            assert!(
                chain.is_prohibit_line_end(ch as u32),
                "fixture must mark {ch} prohibit-end"
            );
            let text = format!("中{ch}文");
            let opps = line_break_opportunities(&chain, &text, false);
            assert!(opps.contains(&1), "must allow break before {ch}: {opps:?}");
            assert!(!opps.contains(&2), "must not break after {ch}: {opps:?}");
        }
        // 普通表意字之间逐字可折；CJK ↔ Latin 可折；Latin 词内不可折。
        assert_eq!(line_break_opportunities(&chain, "中文日本", false), vec![1, 2, 3]);
        assert_eq!(line_break_opportunities(&chain, "中a文", false), vec![1, 2]);
        assert_eq!(line_break_opportunities(&chain, "abc", false), Vec::<usize>::new());
    }

    #[test]
    fn m1509_line_break_opportunities_lb17_b2_space_star_b2() {
        let chain = fixture_chain();
        let text = "a— —b"; // a0 —1 sp2 —3 b4
        let opps = line_break_opportunities(&chain, text, false);
        assert!(opps.contains(&1), "break before B2 allowed: {opps:?}");
        assert!(!opps.contains(&3), "LB17 B2 SP* × B2 forbids gap break: {opps:?}");
        assert!(opps.contains(&4), "break after B2 allowed: {opps:?}");
        let preserve = line_break_opportunities(&chain, text, true);
        assert!(!preserve.contains(&3), "LB17 applies with preserve_spaces too: {preserve:?}");
        // 多个空格间隔：间隔内每个边界都禁折。
        let text2 = "a—   —b"; // a0 —1 sp2 sp3 sp4 —5 b6
        let opps2 = line_break_opportunities(&chain, text2, false);
        assert!(opps2.contains(&1), "break before first B2 allowed: {opps2:?}");
        assert!(!opps2.contains(&3), "{opps2:?}");
        assert!(!opps2.contains(&4), "{opps2:?}");
        assert!(!opps2.contains(&5), "{opps2:?}");
        assert!(opps2.contains(&6), "break after second B2 allowed: {opps2:?}");
        // 非 B2 两侧不受 LB17 抑制：空格后可折。
        let normal_gap = "a - b"; // a0 sp1 -2 sp3 b4
        let opps3 = line_break_opportunities(&chain, normal_gap, false);
        assert!(opps3.contains(&2), "space before '-' allowed in normal mode: {opps3:?}");
    }

    #[test]
    fn m1509_line_break_opportunities_protocol_double_slash_lookahead() {
        let chain = fixture_chain();
        let url = "https://example.com";
        let opps = line_break_opportunities(&chain, url, false);
        assert!(opps.is_empty(), "protocol URL keeps whole prefix: {opps:?}");
        // 斜杠连缀：第二个斜杠之后也不可折（左看）。
        let double = "a//b"; // a0 /1 /2 b3
        let opps = line_break_opportunities(&chain, double, false);
        assert!(!opps.contains(&3), "{opps:?}");
        assert!(!opps.contains(&2), "{opps:?}");
        // 行首 //：两个斜杠之间与第二个斜杠之后都不可折。
        let leading = "//x";
        assert!(line_break_opportunities(&chain, leading, false).is_empty());
        // 单个斜杠之后仍可折（BA/SY 后允许断行）。
        let single = "a/b/c"; // a0 /1 b2 /3 c4
        assert_eq!(line_break_opportunities(&chain, single, false), vec![2, 4]);
    }

    #[test]
    fn m1509_line_break_opportunities_preserve_spaces_kinsoku_and_nonstarter_lookahead() {
        let chain = fixture_chain();
        let text = "中 。 A"; // 中0 sp1 。2 sp3 A4
        let preserve = line_break_opportunities(&chain, text, true);
        assert!(!preserve.contains(&2), "pre-wrap cannot break before 。 after space: {preserve:?}");
        assert!(preserve.contains(&4), "pre-wrap can break before A: {preserve:?}");
        let normal = line_break_opportunities(&chain, text, false);
        assert!(normal.contains(&2), "normal space-after break allowed: {normal:?}");
        assert!(normal.contains(&4), "{normal:?}");
        // 小假名（nonstarter）在 preserve 模式下跳过空格后同样不可起行。
        let kana = "中 ゃ"; // 中0 sp1 ゃ2
        assert!(!line_break_opportunities(&chain, kana, true).contains(&2));
        // 行尾空格（后面无有效字符）允许折行。
        assert_eq!(line_break_opportunities(&chain, "中  ", true), vec![2]);
        // preserve 模式下普通字符前的空格仍可折。
        assert_eq!(line_break_opportunities(&chain, "中 文", true), vec![2]);
    }

    #[test]
    fn m1509_line_break_opportunities_hard_break_and_no_break_around_edges() {
        let chain = fixture_chain();
        assert!(line_break_opportunities(&chain, "A\nB", true).is_empty());
        assert!(line_break_opportunities(&chain, "A\u{2028}B", false).is_empty());
        assert!(line_break_opportunities(&chain, "A\u{2029}B", true).is_empty());
        // WJ/GL 两侧禁折。
        for cp in [0x2060u32, 0xfeff, 0x00a0, 0x2011] {
            let ch = char::from_u32(cp).unwrap();
            let text = format!("a{ch}b");
            assert!(
                line_break_opportunities(&chain, &text, false).is_empty(),
                "no break around U+{cp:04X}"
            );
        }
        // ZWSP：之前禁折、之后可折（行首禁则除外）。
        let zwsp = "a\u{200b}b";
        assert_eq!(line_break_opportunities(&chain, zwsp, false), vec![2]);
        let zwsp_cjk = "a\u{200b}中";
        assert_eq!(line_break_opportunities(&chain, zwsp_cjk, false), vec![2]);
        let zwsp_punct = "a\u{200b}。";
        assert!(line_break_opportunities(&chain, zwsp_punct, false).is_empty());
    }

    // ------------------------------------------------------------------
    // 6. 端到端 V2LayoutDriver 布局
    // ------------------------------------------------------------------

    #[test]
    fn m1509_end_to_end_latin_wrap_produces_non_zero_line_boxes() {
        let chain = fixture_chain();
        let text = "hello world hello world";
        let input = build_text_input(&chain, text, &TextRunFontSpec::new(16.0)).unwrap();
        let out = run_text_layout(90.0, 100.0, input.clone());
        let leaf = out
            .boxes
            .iter()
            .find(|row| row.external_node_id == 101)
            .expect("text node box");
        assert!(leaf.h > 0.0 && leaf.h.is_finite(), "leaf height {}", leaf.h);
        assert!(leaf.line_count >= 2, "long Latin text must wrap: {out:?}");
        assert_eq!(leaf.box_flags, 3);
        let lines: Vec<_> = out.lines.iter().filter(|line| line.row == 1).collect();
        assert_eq!(lines.len() as u32, leaf.line_count);
        // 容器 90px：两行 "hello world"（82.375px）在单词边界断开，行间空格被行尾裁掉。
        let ranges: Vec<(usize, usize)> = lines.iter().map(|line| (line.start, line.end)).collect();
        assert_eq!(ranges, vec![(0, 11), (12, 23)]);
        for (index, line) in lines.iter().enumerate() {
            assert!(line.width > 0.0 && line.width.is_finite());
            assert!(line.baseline_y > 0.0 && line.baseline_y.is_finite());
            let slice: String = input.text.chars().skip(line.start).take(line.end - line.start).collect();
            assert_eq!(slice, "hello world");
            let expected_width: f32 = input.advances[line.start..line.end].iter().sum();
            assert!(close(expected_width, 82.375, 0.001), "sum {expected_width}");
            assert!(close(line.width, expected_width, 0.05), "line {index} width {}", line.width);
            assert!(
                close(line.baseline_y, input.ascent + index as f32 * input.normal_line_height, 0.05),
                "line {index} baseline {}",
                line.baseline_y
            );
        }
        // 两行 × 自然行高 16.5234375 = 33.046875；首行基线 = ascent。
        assert!(close(leaf.h, 2.0 * input.normal_line_height, 0.01), "leaf h {}", leaf.h);
        assert!(close(lines[0].baseline_y, input.ascent, 0.001));
        assert!(close(lines[1].baseline_y, 29.3203125, 0.001));
        assert_eq!(leaf.line_count, 2);
    }

    #[test]
    fn m1509_end_to_end_cjk_wraps_at_char_boundaries() {
        let chain = fixture_chain();
        let text = "中文中文中文中文";
        let input = build_text_input(&chain, text, &TextRunFontSpec::new(16.0)).unwrap();
        let out = run_text_layout(50.0, 100.0, input.clone());
        let leaf = out
            .boxes
            .iter()
            .find(|row| row.external_node_id == 101)
            .expect("text node box");
        assert!(leaf.h > 0.0 && leaf.h.is_finite());
        assert!(leaf.line_count >= 2, "8 CJK chars at 16px must wrap in 50px: {out:?}");
        let lines: Vec<_> = out.lines.iter().filter(|line| line.row == 1).collect();
        assert_eq!(lines.len() as u32, leaf.line_count);
        let total_chars = text.chars().count();
        // 容器 50px：16px CJK 逐字可折，按贪心装行切成 3 + 3 + 2 个字符。
        let ranges: Vec<(usize, usize)> = lines.iter().map(|line| (line.start, line.end)).collect();
        assert_eq!(ranges, vec![(0, 3), (3, 6), (6, 8)]);
        assert_eq!(lines[0].start, 0);
        assert_eq!(lines.last().unwrap().end, total_chars);
        let expected_widths = [47.0f32, 46.0, 31.0];
        for (index, line) in lines.iter().enumerate() {
            assert!(line.end > line.start);
            let expected_width: f32 = input.advances[line.start..line.end].iter().sum();
            assert!(close(expected_width, expected_widths[index], 0.001));
            assert!(
                close(line.width, expected_width, 0.05),
                "line {line:?} width {} vs {expected_width}",
                line.width
            );
            assert!(line.baseline_y > 0.0);
            assert!(close(
                line.baseline_y,
                input.ascent + index as f32 * input.normal_line_height,
                0.05
            ));
        }
        // 3 行 × 16.5234375 = 49.5703125。
        assert!(close(leaf.h, 3.0 * input.normal_line_height, 0.01), "leaf h {}", leaf.h);
        assert_eq!(leaf.line_count, 3);
    }

    #[test]
    fn m1509_end_to_end_letter_and_word_spacing_grow_line_width() {
        let chain = fixture_chain();
        let plain = build_text_input(&chain, "A V", &TextRunFontSpec::new(16.0)).unwrap();
        let spaced = build_text_input(
            &chain,
            "A V",
            &TextRunFontSpec::new(16.0)
                .with_letter_spacing(1.5)
                .with_word_spacing(3.0),
        )
        .unwrap();
        let plain_out = run_text_layout(200.0, 100.0, plain.clone());
        let spaced_out = run_text_layout(200.0, 100.0, spaced.clone());
        let plain_line = plain_out.lines.iter().find(|line| line.row == 1).unwrap();
        let spaced_line = spaced_out.lines.iter().find(|line| line.row == 1).unwrap();
        assert!(close(plain_line.width, 25.875, 0.01), "plain width {}", plain_line.width);
        assert!(close(spaced_line.width, 33.375, 0.01), "spaced width {}", spaced_line.width);
        assert!(close(spaced_line.width - plain_line.width, 4.5 + 3.0, 0.01));
    }

    #[test]
    fn m1509_end_to_end_fallback_chain_advance_and_metrics_reach_driver() {
        let mut secondary = SynthAsset::new();
        secondary.coverage = vec![(0x26, 0x26)];
        secondary.code_points = vec![0x26];
        secondary.advances = vec![6.25];
        let chain = FontChain::new(vec![
            FontChainEntry::new(fixture_asset(), 10),
            FontChainEntry::new(secondary.decode(), 20),
        ]);
        let input = build_text_input(&chain, "A&B", &TextRunFontSpec::new(32.0)).unwrap();
        let out = run_text_layout(200.0, 200.0, input.clone());
        let leaf = out.boxes.iter().find(|row| row.external_node_id == 101).unwrap();
        let line = out.lines.iter().find(|line| line.row == 1).unwrap();
        assert!(close(line.width, 54.0, 0.01), "line width {}", line.width);
        assert!(close(leaf.h, 33.046875, 0.05), "leaf height {}", leaf.h);
        assert!(close(line.baseline_y, 25.59375, 0.05));
        assert_eq!(leaf.line_count, 1);
    }

    // ------------------------------------------------------------------
    // 7. 源码纪律
    // ------------------------------------------------------------------

    #[test]
    fn m1509_source_discipline_attribution_no_ffi_and_no_guess_pattern() {
        let source = include_str!("font_run_bridge.rs");
        assert!(
            source.starts_with("// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)\n"),
            "attribution header must be the exact first line"
        );
        assert!(source.contains("#![allow(dead_code)]"));
        assert!(source.contains("pub fn build_text_input("));
        assert!(source.contains("pub fn line_break_opportunities("));
        assert!(source.contains("pub fn code(&self) -> u32"));
        for forbidden in [
            ["#[no", "_mangle]"].concat(),
            ["extern ", "\"C\""].concat(),
            ["std::", "fs"].concat(),
            ["std::", "process"].concat(),
            ["std::", "net"].concat(),
            ["use ", "node"].concat(),
        ] {
            assert!(
                !source.contains(forbidden.as_str()),
                "source must not contain {forbidden:?}"
            );
        }
        // 不出现半 em 猜宽乘法模式（字符串拼接避免测试自身命中）。
        for pattern in [
            ["0.5", " *"].concat(),
            ["* ", "0.5"].concat(),
            ["0.5", "*"].concat(),
            ["*", "0.5"].concat(),
        ] {
            assert!(
                !source.contains(pattern.as_str()),
                "font_run_bridge.rs must not contain half-em guess pattern {pattern:?}"
            );
        }
    }

    // ------------------------------------------------------------------
    // M158: FAF1 v2 bridge metrics/advances from font units
    // ------------------------------------------------------------------

    const V2_BASIC_HEX: &str = include_str!("../../../audit-font-metrics/tests/golden/faf1_v2_basic.hex");
    const V2_M140_RICH_HEX: &str =
        include_str!("../../../audit-font-metrics/tests/golden/faf1_v2_m140_rich.hex");

    fn v2_hex_bytes(text: &str) -> Vec<u8> {
        let clean: String = text.chars().filter(|c| !c.is_whitespace()).collect();
        let bytes = clean.as_bytes();
        assert!(bytes.len() % 2 == 0);
        let mut out = Vec::with_capacity(bytes.len() / 2);
        for index in (0..bytes.len()).step_by(2) {
            let pair = std::str::from_utf8(&bytes[index..index + 2]).expect("hex pair");
            out.push(u8::from_str_radix(pair, 16).expect("valid hex"));
        }
        out
    }

    fn v2_reseal(bytes: &mut [u8]) {
        let mut hash: u32 = 0x811c_9dc5;
        for (index, &byte) in bytes.iter().enumerate() {
            let value = if (OFF_CHECKSUM..OFF_CHECKSUM + 4).contains(&index) { 0 } else { byte };
            hash ^= u32::from(value);
            hash = hash.wrapping_mul(0x0100_0193);
        }
        put_u32(bytes, OFF_CHECKSUM, hash);
    }

    fn v2_chain_from_hex(text: &str) -> FontChain {
        let asset = decode_font_asset(&v2_hex_bytes(text)).expect("v2 golden decodes");
        assert!(asset.is_v2());
        FontChain::new(vec![FontChainEntry::new(asset, 1)])
    }

    #[test]
    fn m158_v2_bridge_metrics_and_advances_use_units_to_px_at_requested_size() {
        let chain = v2_chain_from_hex(V2_BASIC_HEX);
        let ascent = units_to_px(800.0, 13.0, 1000);
        let descent = units_to_px(200.0, 13.0, 1000);
        let line_gap = units_to_px(-50.0, 13.0, 1000);
        let natural = ascent + descent + line_gap;
        let x_height = units_to_px(500.0, 13.0, 1000);
        let advance_a = units_to_px(600.0, 13.0, 1000);
        // Canonical order (800 * 13) / 1000 = 0x41266666 differs from scaling
        // the baked 12.8px by 13/16 = 0x41266667.
        let baked_ascent = units_to_px(800.0, 16.0, 1000) * (13.0_f32 / 16.0_f32);
        assert_eq!(ascent.to_bits(), 0x4126_6666);
        assert_eq!(baked_ascent.to_bits(), 0x4126_6667);

        let input = build_text_input(&chain, "A", &TextRunFontSpec::new(13.0)).expect("v2 bridge input");
        assert_eq!(input.text, "A");
        assert_eq!(input.ascent.to_bits(), ascent.to_bits());
        assert_eq!(input.descent.to_bits(), descent.to_bits());
        assert_eq!(input.normal_line_height.to_bits(), natural.to_bits());
        assert_eq!(input.x_height.unwrap().to_bits(), x_height.to_bits());
        assert_eq!(input.line_ascent, None);
        assert_eq!(input.line_box_height, None);
        assert_eq!(input.trim_width, None);
        assert_eq!(input.advances, vec![advance_a]);
        assert_eq!(input.advances[0].to_bits(), advance_a.to_bits());
        assert_ne!(input.ascent.to_bits(), baked_ascent.to_bits());

        let with_line_height = build_text_input(
            &chain,
            "A",
            &TextRunFontSpec::new(13.0).with_line_height(Some(20.0)),
        )
        .expect("v2 bridge explicit line-height");
        let expected_line_ascent = (20.0 - (ascent + descent)) / 2.0 + ascent;
        assert_eq!(with_line_height.line_ascent.unwrap(), expected_line_ascent);
        assert_eq!(with_line_height.line_box_height, Some(20.0));

        // Rich golden (upem 2048, bake 16) at 32px: exact units-to-px values + kern.
        let rich = v2_chain_from_hex(V2_M140_RICH_HEX);
        let rich_input = build_text_input(&rich, "AV", &TextRunFontSpec::new(32.0)).expect("rich v2 input");
        assert_eq!(rich_input.ascent, 25.59375);
        assert_eq!(rich_input.descent, 6.40625);
        assert_eq!(rich_input.normal_line_height, 33.046875);
        assert_eq!(rich_input.x_height, Some(16.90625));
        assert_eq!(rich_input.advances, vec![21.0, 19.5]);
        let rich_no_kern = build_text_input(
            &rich,
            "AV",
            &TextRunFontSpec::new(32.0).with_apply_kerning(false),
        )
        .expect("rich v2 no-kern input");
        assert_eq!(rich_no_kern.advances, vec![21.0, 22.0]);

        // Whitespace normalization keeps advances aligned with the normalized chars.
        let collapsed = build_text_input(&rich, "A  V", &TextRunFontSpec::new(32.0)).expect("collapsed v2 input");
        assert_eq!(collapsed.text, "A V");
        assert_eq!(collapsed.advances.len(), 3);
        assert_eq!(collapsed.advances[0], 21.0);
        assert_eq!(collapsed.advances[1], units_to_px(656.0, 32.0, 2048));
        assert_eq!(collapsed.advances[2], 22.0);
    }

    #[test]
    fn m158_v2_bridge_rejects_non_positive_line_height_overflow_and_missing_glyph() {
        // Zero unit metrics decode fine (all derived px finite) but yield a non-positive
        // natural line height, which the bridge fails closed on.
        let mut zero_metrics = v2_hex_bytes(V2_BASIC_HEX);
        for offset in [OFF_ASCENT, OFF_DESCENT, OFF_LINE_GAP] {
            put_f32(&mut zero_metrics, offset, 0.0);
        }
        v2_reseal(&mut zero_metrics);
        let zero_asset = decode_font_asset(&zero_metrics).expect("zero unit metrics decode");
        let zero_chain = FontChain::new(vec![FontChainEntry::new(zero_asset, 1)]);
        let err = build_text_input(&zero_chain, "A", &TextRunFontSpec::new(16.0)).unwrap_err();
        assert_eq!(
            err,
            FontRunBridgeError::NonPositiveLineHeight {
                field: "normal_line_height",
                value: 0.0
            }
        );
        assert_eq!(err.code(), 8);

        // Huge requested size overflows the canonical ascent derivation.
        let basic = v2_chain_from_hex(V2_BASIC_HEX);
        let err = build_text_input(&basic, "A", &TextRunFontSpec::new(1.0e38)).unwrap_err();
        assert_eq!(err, FontRunBridgeError::FontSizeScaleOverflow { field: "ascent" });
        let rich = v2_chain_from_hex(V2_M140_RICH_HEX);
        assert_eq!(
            build_text_input(&rich, "A", &TextRunFontSpec::new(1.0e38)).unwrap_err(),
            FontRunBridgeError::FontSizeScaleOverflow { field: "ascent" }
        );

        // Missing glyph: rich has a 0x3001 advance row but its coverage intervals exclude it.
        let err = build_text_input(&rich, "A\u{3001}", &TextRunFontSpec::new(16.0)).unwrap_err();
        assert_eq!(err, FontRunBridgeError::MissingGlyph { code_point: 0x3001, char_index: 1 });
        assert_eq!(err.code(), 1);
    }

    #[test]
    fn m271_soft_hyphen_advance_and_break_opportunities() {
        let mut asset = SynthAsset::new();
        asset.code_points = vec![0x2d, 0x61, 0x62, 0xad];
        asset.advances = vec![5.0, 8.0, 8.0, 0.0];
        let chain = FontChain::new(vec![FontChainEntry::new(
            decode_font_asset(&asset.encode()).expect("synthetic asset decodes"),
            1,
        )]);
        let input = build_text_input(&chain, "a\u{ad}b", &TextRunFontSpec::new(16.0))
            .expect("soft hyphen run builds");
        assert_eq!(input.text, "a\u{ad}b");
        assert_eq!(input.advances, vec![8.0, 0.0, 8.0]);
        assert_eq!(input.soft_hyphen_advance, Some(5.0));

        // No U+00AD in the text: the hyphen metric is not probed.
        let plain = build_text_input(&chain, "ab", &TextRunFontSpec::new(16.0)).expect("plain run");
        assert_eq!(plain.soft_hyphen_advance, None);

        // Chain without U+002D: fail-safe None (no guessed em fraction).
        let mut no_hyphen_asset = SynthAsset::new();
        no_hyphen_asset.code_points = vec![0x61, 0x62, 0xad];
        no_hyphen_asset.advances = vec![8.0, 8.0, 0.0];
        let no_hyphen = FontChain::new(vec![FontChainEntry::new(
            decode_font_asset(&no_hyphen_asset.encode()).expect("synthetic asset decodes"),
            1,
        )]);
        let fallback = build_text_input(&no_hyphen, "a\u{ad}b", &TextRunFontSpec::new(16.0))
            .expect("run without hyphen glyph still builds");
        assert_eq!(fallback.soft_hyphen_advance, None);

        // U+00AD is a UAX #14 BA break-after opportunity (pair-level + sequence-level).
        assert_eq!(line_break_opportunities(&fixture_chain(), "a\u{ad}b", false), vec![2]);
        assert_eq!(line_break_opportunities(&fixture_chain(), "中\u{ad}文", false), vec![1, 2]);
    }

}
