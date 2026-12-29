// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
//! FontAsset 字链测宽、字偶距（kern）与禁则断行服务（M1482）。
//!
//! 本模块只消费 [`FontAsset`] 解码结果（`crate::style::font_asset`，FAF1），不回调 JS、
//! 不含任何猜宽分支（无 0.5em 回退）：一个 run 的 face 链按顺序选面，链上所有面都缺字
//! 或未被 cmap 覆盖时返回 [`FontAdvanceError::MissingGlyph`]。
//!
//! # 单位契约（v1 px 口径 / v2 字体单位口径）
//!
//! - **v1（`FontAsset::v2 == None`）**：FAF1 的 `advances[]` 与 `kernPairs[].value` 是
//!   **烘焙字号 `metrics.font_size_px` 下的 f32 像素值**（`tools/font-asset-bake/bake-font-asset.mjs`
//!   以 `fontSizePx` 开面；`crates/audit-font-shaper/src/shaper.rs` 计算
//!   `px = font_size_px * units / units_per_em`），**不是**字体设计单位。请求字号下的缩放：
//!
//!   ```text
//!   scale      = font_size_px / asset.metrics.font_size_px
//!   advance_px = raw_advance * scale
//!   kern_px    = raw_kern * scale
//!   ```
//!
//!   若误把烘焙值当字体单位再乘 `font_size_px / units_per_em`，16px Arial 的 10.5px
//!   会变成 0.082px，属错误口径（测试 `m1482_advance_unit_contract_is_px_at_baked_size`
//!   钉住）。
//! - **v2（`FontAsset::v2 == Some(..)`）**：表存字体单位（`advances_units` /
//!   `kern_pairs_units`），请求字号下的 px 一律经 `units_to_px`（先乘后除）：
//!   `px = f32(f32(units) * f32(font_size_px)) / f32(units_per_em)`（与
//!   `crates/audit-font-metrics` 单一权威同序；禁止先把单位折算成烘焙 px 再乘
//!   `font_size_px / baked`，两者 f32 舍入不同）。`ResolvedAdvance::scale` 仍报告
//!   请求/烘焙字号比（诊断值），不参与 v2 px 计算。
//!
//! # 字号契约
//!
//! - `font_size_px` 为 NaN/±Inf → [`FontAdvanceError::NonFiniteFontSize`]；
//! - `font_size_px < 0`（含 -0.001）→ [`FontAdvanceError::InvalidFontSize`]；
//! - `font_size_px == 0.0`（含 `-0.0`）合法（CSS `font-size: 0` 是零宽文本）：仍须通过字形
//!   选面（缺字仍报错），advance 为 `+0.0`；
//! - 缩放系数或缩放后的 advance/kern/总宽溢出为非有限值 →
//!   [`FontAdvanceError::FontSizeScaleOverflow`]。
//!
//! # 字偶距契约
//!
//! `kern_for_pair` 缺对返回 `0.0`（字体惯例：0 是隐式默认值，**不是**缺字、不报错）。
//! kern 只在**相邻两个码点解析到同一个 face** 时生效（镜像 JS `text-layout.mjs` M913
//! 的 sameFace 规则：跨面 kern 一律 0），并按该面同一 `scale` 缩放；kern 计入右侧码点的
//! advance（与 JS `advancePx = baseAdvance + kern(prev, cur)`、首字 kern 为 0 一致）。
//!
//! # 禁则（kinsoku）契约
//!
//! 禁则类表以**主 face（faces[0]）烘焙的 FAF1 区间表**为唯一事实源（§3.2：断行类表随
//! FontAsset 烘焙，运行期只读）。字链其余 face 只是字形回退面，禁则类属文字体系而非字体面，
//! 一律读主 face。空链没有烘焙表：禁则查询返回 `false`，`can_break_between` 退化为无禁则
//! 表的静态 UAX #14 规则。
//!
//! [`FontChain::can_break_between`] 是 JS `text-layout.mjs` `canBreakAtBoundary` 的
//! **码点对级**静态移植（不含字素簇追踪 / 隐藏项 / 行内项序列 lookahead）：
//! 调用方保证 `prev_cp`/`next_cp` 位于完整字素簇边界（与 JS 在 `!sameCluster[i]` 之后的
//! 判定一致），并采用 CSS 默认可折叠空白语义（U+0020/U+0009 视为 space 项、
//! `preserveSpaces=false`）。两处序列级规则无法在 pair 级表达：LB17 `B2 SP* × B2` 间隔
//! 内禁折（空格 + 破折号需要后续项）与 `//` 协议前缀的左看（`i > 0 && items[i-1] === '/'`）。

// 本模块的公开 API 由后续引擎接线 PR 在 crate 内消费；接线落地前测试是唯一调用方，
// 这里显式允许 dead_code，避免 wasm 构建为每个未接线方法打印 never used 噪声。
#![allow(dead_code)]

use std::fmt;

use crate::style::font_asset::{units_to_px, FontAsset};

/// 字链中的一个面：已解码的只读 FontAsset + 族标识（仅作上游分组/诊断用）。
#[derive(Clone, Debug, PartialEq)]
pub struct FontChainEntry {
    pub asset: FontAsset,
    pub family_id: u32,
}

impl FontChainEntry {
    pub fn new(asset: FontAsset, family_id: u32) -> Self {
        Self { asset, family_id }
    }

    /// 烘焙字号（px）：v1 `asset.advances` / `kern_pairs` 的像素基准，以及
    /// `ResolvedAdvance::scale` 的请求/烘焙比值分母（v2 px 由 units + 请求字号直接派生）。
    pub fn baked_font_size_px(&self) -> f32 {
        self.asset.metrics.font_size_px
    }
}

/// 字链求值错误。缺字形与非法字号都是显式失败，绝无猜宽分支。
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum FontAdvanceError {
    /// 码点在字链所有 face 上都不可用（未被 cmap 覆盖，或 coverage 允许但 advance 表缺失）。
    MissingGlyph { code_point: u32 },
    /// `font_size_px` 为 NaN / +Inf / -Inf。
    NonFiniteFontSize,
    /// `font_size_px < 0`。
    InvalidFontSize,
    /// 缩放系数或缩放后的 advance / kern / 总宽溢出为非有限 f32。
    FontSizeScaleOverflow,
}

impl fmt::Display for FontAdvanceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            FontAdvanceError::MissingGlyph { code_point } => {
                write!(f, "no face in font chain covers U+{code_point:04X} (missing glyph)")
            }
            FontAdvanceError::NonFiniteFontSize => write!(f, "font_size_px must be finite"),
            FontAdvanceError::InvalidFontSize => write!(f, "font_size_px must be >= 0"),
            FontAdvanceError::FontSizeScaleOverflow => {
                write!(f, "font size scaling overflowed f32 non-finite advance")
            }
        }
    }
}

impl std::error::Error for FontAdvanceError {}

/// 单码点解析结果（[`FontChain::resolve_advance`]）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ResolvedAdvance {
    /// 缩放后的 advance（px，有限、非负）。
    pub advance_px: f32,
    /// 命中的 face 在链中的下标（0 = 主 face）。
    pub face_index: usize,
    /// 请求/烘焙字号比 `font_size_px / baked_font_size_px`（v1 缩放系数；v2 仅作诊断值，
    /// px 由 `units_to_px` 直接派生）。
    pub scale: f32,
}

/// 有序字形回退面链（`faces[0]` 为主 face），可附带同一族内多个字重/回退字体的烘焙资产。
#[derive(Clone, Debug, Default, PartialEq)]
pub struct FontChain {
    pub faces: Vec<FontChainEntry>,
}

impl FontChain {
    pub fn new(faces: Vec<FontChainEntry>) -> Self {
        Self { faces }
    }

    pub fn is_empty(&self) -> bool {
        self.faces.is_empty()
    }

    pub fn primary(&self) -> Option<&FontChainEntry> {
        self.faces.first()
    }

    fn validate_font_size(font_size_px: f32) -> Result<(), FontAdvanceError> {
        if !font_size_px.is_finite() {
            return Err(FontAdvanceError::NonFiniteFontSize);
        }
        if font_size_px < 0.0 {
            return Err(FontAdvanceError::InvalidFontSize);
        }
        Ok(())
    }

    /// 按链顺序选面：有覆盖表且未覆盖 → 跳过该面；否则查稀疏 advance 表（v1 烘焙 px /
    /// v2 字体单位），首个命中的面胜出。
    fn select_face(&self, code_point: u32) -> Option<(usize, &FontChainEntry)> {
        for (index, entry) in self.faces.iter().enumerate() {
            if entry.asset.has_coverage() && !entry.asset.is_covered(code_point) {
                continue;
            }
            let has_advance = if entry.asset.is_v2() {
                entry.asset.advance_units_for_code_point(code_point).is_some()
            } else {
                entry.asset.advance_for_code_point(code_point).is_some()
            };
            if has_advance {
                return Some((index, entry));
            }
        }
        None
    }

    /// 请求字号下的单码点 advance（px）：v1 = 烘焙 px × scale；v2 = `units_to_px(units)`。
    fn entry_advance_px(
        entry: &FontChainEntry,
        code_point: u32,
        font_size_px: f32,
        scale: f32,
    ) -> Result<f32, FontAdvanceError> {
        let asset = &entry.asset;
        let advance_px = if asset.is_v2() {
            let units = asset
                .advance_units_for_code_point(code_point)
                .ok_or(FontAdvanceError::MissingGlyph { code_point })?;
            units_to_px(units, font_size_px, asset.metrics.units_per_em)
        } else {
            let raw = asset
                .advance_for_code_point(code_point)
                .ok_or(FontAdvanceError::MissingGlyph { code_point })?;
            raw * scale
        };
        if !advance_px.is_finite() {
            return Err(FontAdvanceError::FontSizeScaleOverflow);
        }
        Ok(advance_px)
    }

    /// 请求字号下同面 kern 增量（px）：v1 烘焙 px × scale；v2 `units_to_px(units)`；
    /// 缺失对返回 `0.0`。
    fn entry_kern_px(
        entry: &FontChainEntry,
        left: u32,
        right: u32,
        font_size_px: f32,
        scale: f32,
    ) -> Result<f32, FontAdvanceError> {
        let asset = &entry.asset;
        let kern_px = if asset.is_v2() {
            let units = asset.kern_units_for_pair(left, right);
            if units == 0.0 {
                0.0
            } else {
                units_to_px(units, font_size_px, asset.metrics.units_per_em)
            }
        } else {
            let raw = asset.kern_for_pair(left, right);
            if raw == 0.0 {
                0.0
            } else {
                raw * scale
            }
        };
        if !kern_px.is_finite() {
            return Err(FontAdvanceError::FontSizeScaleOverflow);
        }
        Ok(kern_px)
    }

    /// 以请求字号解析单个码点的 advance：v1 为 `raw * (font_size_px / baked)`；
    /// v2 为规范 `units_to_px(units, font_size_px, units_per_em)`。
    pub fn resolve_advance(
        &self,
        code_point: u32,
        font_size_px: f32,
    ) -> Result<ResolvedAdvance, FontAdvanceError> {
        Self::validate_font_size(font_size_px)?;
        let (face_index, entry) = self
            .select_face(code_point)
            .ok_or(FontAdvanceError::MissingGlyph { code_point })?;
        let scale = font_size_px / entry.asset.metrics.font_size_px;
        if !scale.is_finite() {
            return Err(FontAdvanceError::FontSizeScaleOverflow);
        }
        let advance_px = Self::entry_advance_px(entry, code_point, font_size_px, scale)?;
        Ok(ResolvedAdvance {
            advance_px: if advance_px == 0.0 { 0.0 } else { advance_px },
            face_index,
            scale: if scale == 0.0 { 0.0 } else { scale },
        })
    }

    /// Resolve the face slot index that would serve `code_point` (0 = primary);
    /// used by the M205 glyph-row emitter (`face_slot` / fallback-face flag).
    #[cfg(feature = "abi-v2")]
    pub fn resolve_face_index(
        &self,
        code_point: u32,
        font_size_px: f32,
    ) -> Result<usize, FontAdvanceError> {
        Self::validate_font_size(font_size_px)?;
        self.select_face(code_point)
            .map(|(index, _)| index)
            .ok_or(FontAdvanceError::MissingGlyph { code_point })
    }

    /// Same-face kern adjustment (px) for an adjacent pair; `0.0` when kerning is
    /// off, the pair is missing, or the two code points resolve to different faces.
    #[cfg(feature = "abi-v2")]
    pub fn pair_kern_px(
        &self,
        left: u32,
        right: u32,
        font_size_px: f32,
        apply_kerning: bool,
    ) -> Result<f32, FontAdvanceError> {
        Self::validate_font_size(font_size_px)?;
        let (left_face, _) = self
            .select_face(left)
            .ok_or(FontAdvanceError::MissingGlyph { code_point: left })?;
        let (right_face, entry) = self
            .select_face(right)
            .ok_or(FontAdvanceError::MissingGlyph { code_point: right })?;
        if !apply_kerning || left_face != right_face {
            return Ok(0.0);
        }
        let scale = font_size_px / entry.asset.metrics.font_size_px;
        if !scale.is_finite() {
            return Err(FontAdvanceError::FontSizeScaleOverflow);
        }
        let kern = Self::entry_kern_px(entry, left, right, font_size_px, scale)?;
        Ok(if kern == 0.0 { 0.0 } else { kern })
    }

    /// 逐码点计量一个 run：返回每个码点的步进（px），含来自前一个码点的 kern 增量
    /// （仅当 `apply_kerning` 且相邻两码点解析到同一 face；首码点 kern 恒 0）。
    /// 任一码点在所有面都缺字即 [`FontAdvanceError::MissingGlyph`]（绝不猜宽）。
    pub fn measure_run_advances(
        &self,
        codepoints: &[u32],
        font_size_px: f32,
        apply_kerning: bool,
    ) -> Result<Vec<f32>, FontAdvanceError> {
        Self::validate_font_size(font_size_px)?;
        let mut advances = Vec::with_capacity(codepoints.len());
        let mut previous: Option<(u32, usize)> = None;
        for &code_point in codepoints {
            let (face_index, entry) = self
                .select_face(code_point)
                .ok_or(FontAdvanceError::MissingGlyph { code_point })?;
            let scale = font_size_px / entry.asset.metrics.font_size_px;
            if !scale.is_finite() {
                return Err(FontAdvanceError::FontSizeScaleOverflow);
            }
            let glyph_advance = Self::entry_advance_px(entry, code_point, font_size_px, scale)?;
            let mut step = glyph_advance;
            if apply_kerning {
                if let Some((previous_code_point, previous_face)) = previous {
                    if previous_face == face_index {
                        let kern_px =
                            Self::entry_kern_px(entry, previous_code_point, code_point, font_size_px, scale)?;
                        if kern_px != 0.0 {
                            step += kern_px;
                            if !step.is_finite() {
                                return Err(FontAdvanceError::FontSizeScaleOverflow);
                            }
                        }
                    }
                }
            }
            advances.push(if step == 0.0 { 0.0 } else { step });
            previous = Some((code_point, face_index));
        }
        Ok(advances)
    }

    /// run 总宽（px）：[`Self::measure_run_advances`] 从左到右 f32 累加；空 run 为 0.0
    /// （仍校验字号合法性）。累加溢出返回 [`FontAdvanceError::FontSizeScaleOverflow`]。
    pub fn measure_run_width(
        &self,
        codepoints: &[u32],
        font_size_px: f32,
        apply_kerning: bool,
    ) -> Result<f32, FontAdvanceError> {
        let advances = self.measure_run_advances(codepoints, font_size_px, apply_kerning)?;
        let mut total = 0.0f32;
        for advance in advances {
            total += advance;
            if !total.is_finite() {
                return Err(FontAdvanceError::FontSizeScaleOverflow);
            }
        }
        Ok(if total == 0.0 { 0.0 } else { total })
    }

    /// 该码点是否禁止出现在行首（读主 face 的 FAF1 `prohibitStartIntervals`）。
    pub fn is_prohibit_line_start(&self, code_point: u32) -> bool {
        self.faces
            .first()
            .is_some_and(|entry| entry.asset.is_prohibit_line_start(code_point))
    }

    /// 该码点是否禁止出现在行尾（读主 face 的 FAF1 `prohibitEndIntervals`）。
    pub fn is_prohibit_line_end(&self, code_point: u32) -> bool {
        self.faces
            .first()
            .is_some_and(|entry| entry.asset.is_prohibit_line_end(code_point))
    }

    /// `prev_cp | next_cp` 之间能否软折行（码点对级，镜像 JS `canBreakAtBoundary` 的静态
    /// 规则；前置条件见模块文档）。禁则类查主 face 烘焙区间表。
    pub fn can_break_between(&self, prev_cp: u32, next_cp: u32) -> bool {
        if prev_cp == 0x200b {
            if self.is_prohibit_line_start(next_cp) || is_nonstarter_code_point(next_cp) {
                return false;
            }
            return !is_space_like_code_point(next_cp);
        }
        if next_cp == 0x200b {
            return false;
        }
        if is_no_break_around_code_point(prev_cp) || is_no_break_around_code_point(next_cp) {
            return false;
        }
        if is_space_like_code_point(prev_cp) {
            return true;
        }
        if is_space_like_code_point(next_cp) {
            return false;
        }
        if self.is_prohibit_line_start(next_cp) || is_nonstarter_code_point(next_cp) {
            return false;
        }
        if self.is_prohibit_line_end(prev_cp) {
            return false;
        }
        if prev_cp == 0x200d || is_prepend_code_point(prev_cp) {
            return false;
        }
        if self.is_prohibit_line_start(prev_cp) {
            if is_cjk_punctuation_code_point(prev_cp) {
                return true;
            }
            return is_cjk_break_code_point(prev_cp)
                || is_cjk_break_code_point(next_cp)
                || is_emoji_code_point(prev_cp)
                || is_emoji_code_point(next_cp);
        }
        if is_break_both_code_point(prev_cp) || is_break_both_code_point(next_cp) {
            if is_break_both_code_point(prev_cp) && is_break_both_code_point(next_cp) {
                return false;
            }
            return true;
        }
        if is_break_before_code_point(next_cp) {
            return true;
        }
        if is_break_before_code_point(prev_cp) {
            return false;
        }
        if is_cjk_break_code_point(prev_cp) || is_cjk_break_code_point(next_cp) {
            return true;
        }
        if is_emoji_code_point(prev_cp) || is_emoji_code_point(next_cp) {
            return true;
        }
        if is_break_after_code_point(prev_cp) {
            if prev_cp == 0x002d && (0x30..=0x39).contains(&next_cp) {
                return false;
            }
            if prev_cp == 0x002f && next_cp == 0x002f {
                return false;
            }
            if !is_space_like_code_point(next_cp) {
                return true;
            }
        }
        false
    }
}

// ---------------------------------------------------------------------------
// 静态行类表：逐项镜像 `audit/src/air-font/text-layout.mjs`（c8b2f04 基线）。
// 禁则起/止类不在此处：它们来自主 face 的烘焙 FontAsset 区间表（唯一事实源）。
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

/// CSS 可折叠空白项（CSS 默认 white-space normal：U+0020 空格与 U+0009 制表符）。
fn is_space_like_code_point(cp: u32) -> bool {
    cp == 0x20 || cp == 0x09
}

fn is_cjk_code_point(cp: u32) -> bool {
    (0x2e80..=0x2fdf).contains(&cp)
        || (0x3000..=0x303e).contains(&cp)
        || (0x3040..=0x30ff).contains(&cp)
        || (0x3100..=0x312f).contains(&cp)
        || (0x31c0..=0x31ef).contains(&cp)
        || (0x31f0..=0x31ff).contains(&cp)
        || (0x3400..=0x4dbf).contains(&cp)
        || (0x4e00..=0x9fff).contains(&cp)
        || (0xac00..=0xd7a3).contains(&cp)
        || (0x1100..=0x11ff).contains(&cp)
        || (0xa960..=0xa97f).contains(&cp)
        || (0xd7b0..=0xd7ff).contains(&cp)
        || (0x16fe0..=0x16ff6).contains(&cp)
        || (0x17000..=0x18aff).contains(&cp)
        || (0x1b000..=0x1b16f).contains(&cp)
        || (0xf900..=0xfaff).contains(&cp)
        || (0x1b170..=0x1b2fb).contains(&cp)
        || (0x20000..=0x2fa1f).contains(&cp)
        || (0x30000..=0x323af).contains(&cp)
}

/// 折行面 CJK：`isCjkCodePoint` 外加半角片假名（FF66–FF9F，JS `isCjkBreakCodePoint`）。
fn is_cjk_break_code_point(cp: u32) -> bool {
    is_cjk_code_point(cp) || (0xff66..=0xff9f).contains(&cp)
}

fn is_emoji_code_point(cp: u32) -> bool {
    (0x1f000..=0x1faff).contains(&cp)
        || (0x2600..=0x27bf).contains(&cp)
        || (0x2300..=0x23ff).contains(&cp)
}

fn is_cjk_punctuation_code_point(cp: u32) -> bool {
    (0x3000..=0x303f).contains(&cp)
        || (0xfe10..=0xfe1f).contains(&cp)
        || (0xfe30..=0xfe4f).contains(&cp)
        || (0xfe50..=0xfe6f).contains(&cp)
        || (0xff01..=0xff60).contains(&cp)
        || (0xff61..=0xff65).contains(&cp)
}

/// UAX #14 LB11/LB12：WJ（U+2060/U+FEFF）与 GL（U+00A0 NBSP、U+2011 非断连字符）两侧禁折。
fn is_no_break_around_code_point(cp: u32) -> bool {
    cp == 0x2060 || cp == 0xfeff || cp == 0x00a0 || cp == 0x2011
}

/// UAX #14 B2：EM DASH 等破折号两侧可断。
fn is_break_both_code_point(cp: u32) -> bool {
    cp == 0x2014 || (0x2e3a..=0x2e3b).contains(&cp)
}

const BREAK_AFTER_RANGES: &[(u32, u32)] = &[
    (0x0009, 0x0009),
    (0x002d, 0x002d),
    (0x002f, 0x002f),
    (0x007c, 0x007c),
    (0x00ad, 0x00ad),
    (0x058a, 0x058a),
    (0x104a, 0x104b),
    (0x17d4, 0x17d8),
    (0x1804, 0x1805),
    (0x2010, 0x2010),
    (0x2012, 0x2013),
    (0x2024, 0x2027),
    (0x2053, 0x2053),
    (0x2e17, 0x2e17),
    (0x2e3a, 0x2e3b),
];

fn is_break_after_code_point(cp: u32) -> bool {
    in_sorted_ranges(BREAK_AFTER_RANGES, cp)
}

const BREAK_BEFORE_RANGES: &[(u32, u32)] = &[(0x1806, 0x1806)];

fn is_break_before_code_point(cp: u32) -> bool {
    in_sorted_ranges(BREAK_BEFORE_RANGES, cp)
}

/// UAX #14 NS（nonstarter 不可起行）+ 严格 CJ 小假名/长音符/中点等（JS `NONSTARTER_RANGES`）。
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

/// UAX #29 Prepend（GB9b），镜像 `grapheme-break.mjs` `PREPEND_RANGES`。
const PREPEND_RANGES: &[(u32, u32)] = &[
    (0x0600, 0x0605),
    (0x06dd, 0x06dd),
    (0x070f, 0x070f),
    (0x0890, 0x0891),
    (0x08e2, 0x08e2),
    (0x0d4e, 0x0d4e),
    (0x110bd, 0x110bd),
    (0x110cd, 0x110cd),
    (0x111c2, 0x111c3),
    (0x113d1, 0x113d1),
    (0x1193f, 0x1193f),
    (0x11941, 0x11941),
    (0x11a84, 0x11a89),
    (0x11d46, 0x11d46),
    (0x11f02, 0x11f02),
];

fn is_prepend_code_point(cp: u32) -> bool {
    in_sorted_ranges(PREPEND_RANGES, cp)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::style::font_asset::{decode_font_asset, fnv1a32_bytes};
    use serde_json::Value;
    use std::collections::HashMap;

    const FIXTURE_BYTES: &[u8] = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/font_asset_v1.faf1"
    ));
    const EXPECTED_JSON: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/font_asset_v1.expected.json"
    ));

    // 合成 FAF1 编码器的本地常量（与 font_asset.rs 规范布局一致）。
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

    fn fixture_asset() -> FontAsset {
        decode_font_asset(FIXTURE_BYTES).expect("committed FAF1 fixture decodes")
    }

    fn fixture_chain() -> FontChain {
        FontChain::new(vec![FontChainEntry::new(fixture_asset(), 1)])
    }

    fn expected_root() -> Value {
        serde_json::from_str(EXPECTED_JSON).expect("expected fixture JSON parses")
    }

    fn json_u32(value: &Value, label: &str) -> u32 {
        let raw = value.as_u64().unwrap_or_else(|| panic!("{label} must be a JSON unsigned integer"));
        u32::try_from(raw).unwrap_or_else(|_| panic!("{label} out of u32 range: {raw}"))
    }

    fn json_f32(value: &Value, label: &str) -> f32 {
        let raw = value.as_f64().unwrap_or_else(|| panic!("{label} must be a JSON number"));
        raw as f32
    }

    fn json_intervals(value: &Value, label: &str) -> Vec<(u32, u32)> {
        let array = value.as_array().unwrap_or_else(|| panic!("{label} must be a JSON array"));
        array
            .iter()
            .enumerate()
            .map(|(index, item)| {
                (
                    json_u32(&item["start"], &format!("{label}[{index}].start")),
                    json_u32(&item["end"], &format!("{label}[{index}].end")),
                )
            })
            .collect()
    }

    fn covered_by(intervals: &[(u32, u32)], cp: u32) -> bool {
        intervals.iter().any(|&(start, end)| cp >= start && cp <= end)
    }

    fn put_u32(bytes: &mut [u8], offset: usize, value: u32) {
        bytes[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
    }

    fn put_f32(bytes: &mut [u8], offset: usize, value: f32) {
        put_u32(bytes, offset, value.to_bits());
    }

    /// 合成最小 FAF1 资产：经真实 `decode_font_asset` 解码，保证测试资产形状与线上一致。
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
    // 1. 主 face 命中与缩放
    // ------------------------------------------------------------------

    #[test]
    fn m1482_primary_face_hit_reports_face_zero_and_scaled_advance() {
        let root = expected_root();
        let decoded = &root["decoded"];
        let asset = fixture_asset();
        assert_eq!(json_u32(&decoded["unitsPerEm"], "unitsPerEm"), 2048);
        assert_eq!(asset.metrics.units_per_em, 2048);
        assert_eq!(json_f32(&decoded["fontSizePx"], "fontSizePx"), 16.0);
        assert_eq!(asset.metrics.font_size_px, 16.0);

        let code_points = decoded["codePoints"].as_array().expect("codePoints array");
        let advances = decoded["advances"].as_array().expect("advances array");
        assert_eq!(code_points.len(), advances.len());
        let samples: [u32; 10] = [0x20, 0x41, 0x56, 0x57, 0x4e2d, 0x6587, 0x30fc, 0xe000, 0x1f600, 0x10ffff];
        let chain = fixture_chain();
        for cp in samples {
            let index = code_points
                .iter()
                .position(|value| json_u32(value, "codePoint") == cp)
                .unwrap_or_else(|| panic!("U+{cp:04X} must be in fixture codePoints"));
            let raw = json_f32(&advances[index], "advance");
            let resolved = chain
                .resolve_advance(cp, 16.0)
                .unwrap_or_else(|err| panic!("U+{cp:04X} at baked size must resolve: {err}"));
            assert_eq!(resolved.face_index, 0, "U+{cp:04X} primary face index");
            assert_eq!(resolved.scale, 1.0, "U+{cp:04X} baked-size scale");
            assert_eq!(resolved.advance_px.to_bits(), raw.to_bits(), "U+{cp:04X} baked advance");
        }
        // 锚点常数：16px 烘焙 'A' = 10.5px，'V' = 10.25px（JSON 与解码值一致）。
        assert_eq!(chosen_json_advance(&root, 0x41), 10.5);
        assert_eq!(chosen_json_advance(&root, 0x56), 10.25);
        assert_eq!(chain.resolve_advance(0x41, 16.0).expect("A").advance_px, 10.5);
        assert_eq!(chain.resolve_advance(0x56, 16.0).expect("V").advance_px, 10.25);
    }

    fn chosen_json_advance(root: &Value, cp: u32) -> f32 {
        let decoded = &root["decoded"];
        let code_points = decoded["codePoints"].as_array().expect("codePoints array");
        let advances = decoded["advances"].as_array().expect("advances array");
        let index = code_points
            .iter()
            .position(|value| json_u32(value, "codePoint") == cp)
            .unwrap_or_else(|| panic!("U+{cp:04X} missing from fixture JSON"));
        json_f32(&advances[index], "advance")
    }

    #[test]
    fn m1482_advance_unit_contract_is_px_at_baked_size_not_font_units() {
        // 烘焙值 10.5 是 16px 下的像素（= 1344 字体单位 * 16 / 2048），不是 1344 字体单位。
        // 若按「raw × requested / units_per_em」误用会得到 10.5 × 16 / 2048 = 0.08203125。
        let chain = fixture_chain();
        let at_baked = chain.resolve_advance(0x41, 16.0).expect("A at 16px");
        assert_eq!(at_baked.scale, 1.0);
        assert_eq!(at_baked.advance_px, 10.5);
        let font_unit_misread = 10.5f32 * 16.0 / 2048.0;
        assert!((at_baked.advance_px - font_unit_misread).abs() > 10.0);
        // 线性缩放：32px 是 2 倍、24px 是 1.5 倍。
        let at_32 = chain.resolve_advance(0x41, 32.0).expect("A at 32px");
        assert_eq!(at_32.scale, 2.0);
        assert_eq!(at_32.advance_px, 21.0);
        let at_24 = chain.resolve_advance(0x41, 24.0).expect("A at 24px");
        assert_eq!(at_24.scale, 1.5);
        assert_eq!(at_24.advance_px, 15.75);
        assert_eq!(at_32.advance_px / at_baked.advance_px, 2.0);
        // 与 shaper 的字体单位推导一致：1344 units * 16 / 2048 = 10.5px。
        let units = at_baked.advance_px * 2048.0 / 16.0;
        assert_eq!(units, 1344.0);
        assert_eq!(units * 16.0 / 2048.0, 10.5);
        assert_eq!(units * 24.0 / 2048.0, 15.75);
    }

    #[test]
    fn m1482_fixture_json_cross_check_every_code_point_scaled_and_coverage_gated() {
        let root = expected_root();
        let decoded = &root["decoded"];
        let asset = fixture_asset();
        let chain = fixture_chain();
        let json_code_points = decoded["codePoints"].as_array().expect("codePoints");
        let json_advances = decoded["advances"].as_array().expect("advances");
        let coverage = json_intervals(&decoded["coverageIntervals"], "coverageIntervals");
        assert_eq!(asset.code_points.len(), json_code_points.len());
        let mut covered_hits = 0usize;
        let mut uncovered_misses = 0usize;
        for (index, cp_value) in json_code_points.iter().enumerate() {
            let cp = json_u32(cp_value, "codePoint");
            let raw = json_f32(&json_advances[index], "advance");
            let covered = covered_by(&coverage, cp);
            assert_eq!(asset.is_covered(cp), covered, "U+{cp:04X} coverage parity with JSON");
            let result = chain.resolve_advance(cp, 32.0);
            if covered {
                let resolved = result.unwrap_or_else(|err| panic!("U+{cp:04X} covered must resolve: {err}"));
                assert_eq!(resolved.face_index, 0);
                assert_eq!(resolved.scale, 2.0);
                assert_eq!(
                    resolved.advance_px.to_bits(),
                    (raw * 2.0f32).to_bits(),
                    "U+{cp:04X} scaled advance must equal JSON raw * (32 / 16)"
                );
                covered_hits += 1;
            } else {
                assert_eq!(
                    result,
                    Err(FontAdvanceError::MissingGlyph { code_point: cp }),
                    "U+{cp:04X} in advance table but outside cmap coverage must be skipped"
                );
                uncovered_misses += 1;
            }
        }
        assert!(covered_hits >= 100, "expected >= 100 covered code points, got {covered_hits}");
        assert!(uncovered_misses > 0, "fixture must contain advance entries outside cmap coverage");
        // 明确锚定：U+0000（advance 0）与 U+10000 在覆盖表外，主 face 必须拒收。
        for cp in [0u32, 0x9, 0xa, 0x2153, 0x2154, 0xfffd, 0x10000] {
            assert!(!asset.is_covered(cp), "U+{cp:04X} must be uncovered in fixture");
            assert_eq!(
                chain.resolve_advance(cp, 16.0),
                Err(FontAdvanceError::MissingGlyph { code_point: cp })
            );
        }
    }

    // ------------------------------------------------------------------
    // 2. 回退面链与禁则
    // ------------------------------------------------------------------

    #[test]
    fn m1482_fallback_chain_second_face_wins_when_primary_missing() {
        // 主 face = 真实 fixture（缺 0x26 '&' 的 advance 表项，虽在 coverage 内）。
        let asset = fixture_asset();
        assert_eq!(asset.advance_for_code_point(0x26), None);
        assert!(asset.is_covered(0x26));
        let mut secondary = SynthAsset::new();
        secondary.coverage = vec![(0x26, 0x27)];
        secondary.code_points = vec![0x26, 0x27];
        secondary.advances = vec![6.25, 7.5];
        let chain = FontChain::new(vec![
            FontChainEntry::new(asset, 10),
            FontChainEntry::new(secondary.decode(), 20),
        ]);
        let resolved = chain.resolve_advance(0x26, 32.0).expect("& falls back to face 1");
        assert_eq!(resolved.face_index, 1);
        assert_eq!(resolved.scale, 2.0);
        assert_eq!(resolved.advance_px, 12.5);
        assert_ne!(resolved.advance_px, 32.0 / 2.0, "fallback advance is real, never a guess");
        let resolved_27 = chain.resolve_advance(0x27, 10.0).expect("' falls back to face 1");
        assert_eq!(resolved_27.face_index, 1);
        assert_eq!(resolved_27.scale, 10.0 / 16.0);
        assert_eq!(resolved_27.advance_px, 7.5 * (10.0f32 / 16.0));
        // 主 face 命中的码点仍走 face 0。
        let primary = chain.resolve_advance(0x41, 32.0).expect("A on primary");
        assert_eq!(primary.face_index, 0);
        assert_eq!(primary.advance_px, 21.0);
        // measure_run_advances 混合两面：各按自己的缩放系数。
        let advances = chain.measure_run_advances(&[0x41, 0x26, 0x27], 32.0, true).expect("mixed run");
        assert_eq!(advances, vec![21.0, 12.5, 15.0]);
    }

    #[test]
    fn m1482_multiple_fallback_faces_resolved_in_order_with_per_face_scale() {
        let mut empty_face = SynthAsset::new();
        empty_face.font_size_px = 16.0;

        let mut face_one = SynthAsset::new();
        face_one.font_size_px = 20.0;
        face_one.coverage = vec![(0x41, 0x42)];
        face_one.code_points = vec![0x41];
        face_one.advances = vec![8.0];

        let mut face_two = SynthAsset::new();
        face_two.font_size_px = 40.0;
        face_two.coverage = vec![(0x42, 0x42)];
        face_two.code_points = vec![0x42];
        face_two.advances = vec![18.0];

        let chain = FontChain::new(vec![
            FontChainEntry::new(empty_face.decode(), 1),
            FontChainEntry::new(face_one.decode(), 2),
            FontChainEntry::new(face_two.decode(), 3),
        ]);
        assert_eq!(chain.faces.len(), 3);
        // U+0041：空面跳过 → face 1（烘焙 20px，请求 40px → scale 2）→ 16.0px。
        let a = chain.resolve_advance(0x41, 40.0).expect("A on face 1");
        assert_eq!(a.face_index, 1);
        assert_eq!(a.scale, 2.0);
        assert_eq!(a.advance_px, 16.0);
        // U+0042：face 1 coverage 声称覆盖但 advance 表缺失 → face 2（烘焙 40px → scale 1）→ 18.0px。
        let b = chain.resolve_advance(0x42, 40.0).expect("B on face 2");
        assert_eq!(b.face_index, 2);
        assert_eq!(b.scale, 1.0);
        assert_eq!(b.advance_px, 18.0);
        // U+0043：所有面都没有 → MissingGlyph。
        assert_eq!(
            chain.resolve_advance(0x43, 40.0),
            Err(FontAdvanceError::MissingGlyph { code_point: 0x43 })
        );
    }

    #[test]
    fn m1482_coverage_table_gates_face_selection_before_advance_lookup() {
        // coverage 存在时：表内有 advance 但不在 coverage → 本面拒收。
        let mut gated = SynthAsset::new();
        gated.code_points = vec![0x41, 0x42];
        gated.advances = vec![9.0, 10.0];
        gated.coverage = vec![(0x42, 0x42)];
        let gated_asset = gated.decode();
        let gated_chain = FontChain::new(vec![FontChainEntry::new(gated_asset.clone(), 1)]);
        assert!(gated_chain
            .resolve_advance(0x41, 16.0)
            .is_err_and(|err| err == FontAdvanceError::MissingGlyph { code_point: 0x41 }));
        assert_eq!(gated_chain.resolve_advance(0x42, 16.0).expect("covered").advance_px, 10.0);

        // 链上放一个覆盖 0x41 的回落面：0x41 必须落到 face 1，而不是信任 face 0 的 advance 行。
        let mut rescue = SynthAsset::new();
        rescue.coverage = vec![(0x41, 0x41)];
        rescue.code_points = vec![0x41];
        rescue.advances = vec![5.5];
        let chain = FontChain::new(vec![
            FontChainEntry::new(gated_asset, 1),
            FontChainEntry::new(rescue.decode(), 2),
        ]);
        let resolved = chain.resolve_advance(0x41, 16.0).expect("rescued by face 1");
        assert_eq!(resolved.face_index, 1);
        assert_eq!(resolved.advance_px, 5.5);

        // HAS_COVERAGE 未置位（coverage 表为空）：不把空表当全覆盖，也不拦截 advance 查找。
        let mut no_table = SynthAsset::new();
        no_table.code_points = vec![0x41];
        no_table.advances = vec![9.5];
        let no_table_asset = no_table.decode();
        assert!(!no_table_asset.has_coverage());
        let simple_chain = FontChain::new(vec![FontChainEntry::new(no_table_asset, 3)]);
        assert_eq!(simple_chain.resolve_advance(0x41, 16.0).expect("advance lookup").advance_px, 9.5);
        assert_eq!(simple_chain.resolve_advance(0x42, 16.0), Err(FontAdvanceError::MissingGlyph { code_point: 0x42 }));
    }

    #[test]
    fn m1482_missing_in_all_faces_returns_missing_glyph_never_half_em() {
        let mut secondary = SynthAsset::new();
        secondary.coverage = vec![(0x26, 0x26)];
        secondary.code_points = vec![0x26];
        secondary.advances = vec![6.0];
        let chain = FontChain::new(vec![
            FontChainEntry::new(fixture_asset(), 1),
            FontChainEntry::new(secondary.decode(), 2),
        ]);
        for size in [12.0f32, 16.0, 32.0, 64.0] {
            let missing = 0x1400u32; // 不在 fixture 也不在 secondary
            let result = chain.resolve_advance(missing, size);
            assert_eq!(result, Err(FontAdvanceError::MissingGlyph { code_point: missing }));
            let err = result.expect_err("missing glyph must fail closed");
            match err {
                FontAdvanceError::MissingGlyph { code_point } => assert_eq!(code_point, 0x1400),
                other => panic!("unexpected error variant: {other:?}"),
            }
            // 绝不返回半 em 猜宽（size / 2）或任何 Ok 宽度。
            let half_em = size / 2.0;
            if let Ok(resolved) = result {
                assert_ne!(resolved.advance_px, half_em);
            }
        }
        // 空链：任何码点都是 MissingGlyph。
        let empty = FontChain::default();
        assert!(empty.is_empty());
        assert_eq!(empty.resolve_advance(0x41, 16.0), Err(FontAdvanceError::MissingGlyph { code_point: 0x41 }));
        assert_eq!(
            empty.measure_run_advances(&[0x41], 16.0, true),
            Err(FontAdvanceError::MissingGlyph { code_point: 0x41 })
        );
        assert_eq!(
            empty.measure_run_advances(&[0x41, 0x42], 16.0, false),
            Err(FontAdvanceError::MissingGlyph { code_point: 0x41 })
        );
        assert_eq!(empty.measure_run_advances(&[], 16.0, true), Ok(Vec::new()));
        assert_eq!(empty.measure_run_width(&[], 16.0, true), Ok(0.0));
    }

    #[test]
    fn m1482_measure_run_propagates_missing_glyph_with_exact_code_point() {
        let chain = fixture_chain();
        assert_eq!(
            chain.measure_run_advances(&[0x41, 0x1400, 0x42], 16.0, true),
            Err(FontAdvanceError::MissingGlyph { code_point: 0x1400 })
        );
        assert_eq!(
            chain.measure_run_width(&[0x41, 0x1400], 16.0, false),
            Err(FontAdvanceError::MissingGlyph { code_point: 0x1400 })
        );
        // 代理项与越界码点同样 fail-closed，不 panic。
        for cp in [0xd800u32, 0xdfff, 0x110000, 0xffff_ffff] {
            assert_eq!(
                chain.resolve_advance(cp, 16.0),
                Err(FontAdvanceError::MissingGlyph { code_point: cp }),
                "U+{cp:04X}"
            );
        }
    }

    // ------------------------------------------------------------------
    // 3. 字号契约与溢出
    // ------------------------------------------------------------------

    #[test]
    fn m1482_font_size_validation_rejects_non_finite_and_negative() {
        let chain = fixture_chain();
        for size in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            assert_eq!(
                chain.resolve_advance(0x41, size),
                Err(FontAdvanceError::NonFiniteFontSize),
                "resolve size {size}"
            );
            assert_eq!(
                chain.measure_run_advances(&[0x41], size, true),
                Err(FontAdvanceError::NonFiniteFontSize),
                "measure size {size}"
            );
            assert_eq!(
                chain.measure_run_advances(&[], size, true),
                Err(FontAdvanceError::NonFiniteFontSize),
                "empty measure size {size}"
            );
            assert_eq!(
                chain.measure_run_width(&[0x41], size, true),
                Err(FontAdvanceError::NonFiniteFontSize),
                "width size {size}"
            );
        }
        for size in [-1.0f32, -0.001, -16.0, -1e30] {
            assert_eq!(
                chain.resolve_advance(0x41, size),
                Err(FontAdvanceError::InvalidFontSize),
                "resolve size {size}"
            );
            assert_eq!(
                chain.measure_run_advances(&[0x41, 0x56], size, true),
                Err(FontAdvanceError::InvalidFontSize),
                "measure size {size}"
            );
            assert_eq!(
                chain.measure_run_width(&[], size, true),
                Err(FontAdvanceError::InvalidFontSize),
                "empty width size {size}"
            );
        }
        // 字号非法优先于缺字：同一调用返回字号错误。
        assert_eq!(
            chain.resolve_advance(0x1400, f32::NAN),
            Err(FontAdvanceError::NonFiniteFontSize)
        );
        assert_eq!(
            chain.resolve_advance(0x1400, -5.0),
            Err(FontAdvanceError::InvalidFontSize)
        );
    }

    #[test]
    fn m1482_zero_font_size_is_valid_zero_width_but_still_requires_glyph() {
        let chain = fixture_chain();
        for size in [0.0f32, -0.0] {
            let resolved = chain.resolve_advance(0x41, size).expect("zero font size resolves");
            assert_eq!(resolved.face_index, 0);
            assert_eq!(resolved.advance_px, 0.0);
            assert_eq!(resolved.advance_px.to_bits(), 0, "zero advance must be +0.0, not -0.0");
            assert_eq!(resolved.scale.to_bits(), 0);
            let advances = chain.measure_run_advances(&[0x41, 0x56, 0x4e2d], size, true).expect("zero run");
            assert_eq!(advances, vec![0.0, 0.0, 0.0]);
            assert!(advances.iter().all(|value| value.is_finite() && value.to_bits() == 0));
            assert_eq!(chain.measure_run_width(&[0x41, 0x56], size, true), Ok(0.0));
            // 零字号也不猜宽：缺字仍是 MissingGlyph。
            assert_eq!(
                chain.resolve_advance(0x1400, size),
                Err(FontAdvanceError::MissingGlyph { code_point: 0x1400 })
            );
        }
    }

    #[test]
    fn m1482_extreme_font_size_1e30_stays_finite() {
        let chain = fixture_chain();
        let size = 1e30f32;
        let resolved = chain.resolve_advance(0x41, size).expect("A at 1e30px");
        let expected = 10.5f32 * (size / 16.0f32);
        assert_eq!(resolved.scale, size / 16.0);
        assert!(resolved.scale.is_finite());
        assert_eq!(resolved.advance_px, expected);
        assert!(resolved.advance_px.is_finite());
        assert!(resolved.advance_px > 1e29);
        let advances = chain
            .measure_run_advances(&[0x41, 0x56, 0x4e2d], size, true)
            .expect("run at 1e30px");
        assert!(advances.iter().all(|value| value.is_finite() && *value > 0.0));
        // 第二项含 kern(A,V) = -1.25（缩放后仍有限，且小于无 kern 的 10.25 * scale）。
        assert_eq!(advances[1], 10.25f32 * (size / 16.0) + (-1.25f32) * (size / 16.0));
        let width = chain.measure_run_width(&[0x41, 0x56, 0x4e2d], size, true).expect("width at 1e30px");
        assert!(width.is_finite());
    }

    #[test]
    fn m1482_scale_overflow_returns_error_not_inf_or_nan() {
        // 字形缩放溢出：烘焙 10px、raw 16px、请求 f32::MAX → raw * (MAX / 10) = inf。
        let mut overflowing = SynthAsset::new();
        overflowing.font_size_px = 10.0;
        overflowing.coverage = vec![(0x41, 0x41)];
        overflowing.code_points = vec![0x41];
        overflowing.advances = vec![16.0];
        let chain = FontChain::new(vec![FontChainEntry::new(overflowing.decode(), 1)]);
        assert_eq!(
            chain.resolve_advance(0x41, f32::MAX),
            Err(FontAdvanceError::FontSizeScaleOverflow)
        );
        assert_eq!(
            chain.measure_run_advances(&[0x41], f32::MAX, true),
            Err(FontAdvanceError::FontSizeScaleOverflow)
        );
        assert_eq!(
            chain.measure_run_width(&[0x41], f32::MAX, true),
            Err(FontAdvanceError::FontSizeScaleOverflow)
        );

        // 缩放系数自身溢出：烘焙 1e-30px、请求 1e20px → scale = inf。
        let mut tiny_baked = SynthAsset::new();
        tiny_baked.font_size_px = 1e-30;
        tiny_baked.coverage = vec![(0x41, 0x41)];
        tiny_baked.code_points = vec![0x41];
        tiny_baked.advances = vec![1.0];
        let tiny_chain = FontChain::new(vec![FontChainEntry::new(tiny_baked.decode(), 1)]);
        assert_eq!(
            tiny_chain.resolve_advance(0x41, 1e20),
            Err(FontAdvanceError::FontSizeScaleOverflow)
        );
        assert_eq!(
            tiny_chain.resolve_advance(0x41, 1e30),
            Err(FontAdvanceError::FontSizeScaleOverflow),
            "1e30 / 1e-30 overflows f32 scale"
        );

        // kern 缩放溢出：字形有限但 kern -1e38 * scale = -inf。
        let mut kern_overflow = SynthAsset::new();
        kern_overflow.font_size_px = 1.0;
        kern_overflow.coverage = vec![(0x41, 0x42)];
        kern_overflow.code_points = vec![0x41, 0x42];
        kern_overflow.advances = vec![1.0, 1.0];
        kern_overflow.kern = vec![(0x41, 0x42, -1e38)];
        let kern_chain = FontChain::new(vec![FontChainEntry::new(kern_overflow.decode(), 1)]);
        let half_max = f32::MAX / 2.0;
        assert_eq!(
            kern_chain.measure_run_advances(&[0x41, 0x42], half_max, true),
            Err(FontAdvanceError::FontSizeScaleOverflow)
        );
        // 关闭 kerning 后同一字号仍可计量（只乘字形 advance）。
        let no_kern = kern_chain
            .measure_run_advances(&[0x41, 0x42], half_max, false)
            .expect("glyph-only advances stay finite");
        assert_eq!(no_kern, vec![half_max, half_max]);
    }

    // ------------------------------------------------------------------
    // 4. 字偶距（kern）
    // ------------------------------------------------------------------

    #[test]
    fn m1482_kern_pair_applied_scaled_within_same_face() {
        let chain = fixture_chain();
        // 16px（烘焙尺寸，scale 1）：A=10.5，V=10.25，kern(A,V)=-1.25 → V 步进 9.0。
        let at_16 = chain.measure_run_advances(&[0x41, 0x56], 16.0, true).expect("AV at 16px");
        assert_eq!(at_16, vec![10.5, 9.0]);
        assert_eq!(chain.measure_run_width(&[0x41, 0x56], 16.0, true), Ok(19.5));
        // 关闭 kerning：V 步进回到 10.25。
        let no_kern = chain.measure_run_advances(&[0x41, 0x56], 16.0, false).expect("AV no kern");
        assert_eq!(no_kern, vec![10.5, 10.25]);
        assert_eq!(chain.measure_run_width(&[0x41, 0x56], 16.0, false), Ok(20.75));
        // 32px（scale 2）：advance 与 kern 都乘 2 → [21.0, 18.0]，总宽 39.0。
        let at_32 = chain.measure_run_advances(&[0x41, 0x56], 32.0, true).expect("AV at 32px");
        assert_eq!(at_32, vec![21.0, 18.0]);
        assert_eq!(chain.measure_run_width(&[0x41, 0x56], 32.0, true), Ok(39.0));
        // 12px（scale 0.75）：[7.875, 7.6875 + (-0.9375)] = [7.875, 6.75]，总宽 14.625。
        let at_12 = chain.measure_run_advances(&[0x41, 0x56], 12.0, true).expect("AV at 12px");
        assert_eq!(at_12, vec![7.875, 6.75]);
        assert_eq!(chain.measure_run_width(&[0x41, 0x56], 12.0, true), Ok(14.625));
        // 正 kern：kern(W,A) = +0.25 → A 步进 10.75。
        let wa = chain.measure_run_advances(&[0x57, 0x41], 16.0, true).expect("WA");
        assert_eq!(wa, vec![14.0, 10.75]);
        // CJK kern：kern(中, 文) = -1.0 → 文步进 15.0。
        let cjk = chain.measure_run_advances(&[0x4e2d, 0x6587], 16.0, true).expect("中文");
        assert_eq!(cjk, vec![16.0, 15.0]);
        // 三连串 ['A','V','A']：A→V -1.25，V→A 无对（0）→ [10.5, 9.0, 10.5]，总宽 30.0。
        assert_eq!(
            chain.measure_run_advances(&[0x41, 0x56, 0x41], 16.0, true),
            Ok(vec![10.5, 9.0, 10.5])
        );
        assert_eq!(chain.measure_run_width(&[0x41, 0x56, 0x41], 16.0, true), Ok(30.0));
        assert_eq!(chain.measure_run_width(&[0x41, 0x56, 0x41], 32.0, true), Ok(60.0));
    }

    #[test]
    fn m1482_every_fixture_json_kern_pair_matches_expected_scaled_run() {
        let root = expected_root();
        let decoded = &root["decoded"];
        let asset = fixture_asset();
        let chain = fixture_chain();
        let json_code_points = decoded["codePoints"].as_array().expect("codePoints");
        let json_advances = decoded["advances"].as_array().expect("advances");
        let coverage = json_intervals(&decoded["coverageIntervals"], "coverageIntervals");
        let mut advance_map: HashMap<u32, f32> = HashMap::new();
        let mut usable: HashMap<u32, bool> = HashMap::new();
        for (index, cp_value) in json_code_points.iter().enumerate() {
            let cp = json_u32(cp_value, "codePoint");
            advance_map.insert(cp, json_f32(&json_advances[index], "advance"));
            usable.insert(cp, covered_by(&coverage, cp) && asset.is_covered(cp));
        }
        let pairs = decoded["kernPairs"].as_array().expect("kernPairs");
        assert!(pairs.len() >= 30, "fixture kernPairs >= 30, got {}", pairs.len());
        let mut applied = 0usize;
        let mut errored = 0usize;
        for (index, item) in pairs.iter().enumerate() {
            let left = json_u32(&item["left"], &format!("kernPairs[{index}].left"));
            let right = json_u32(&item["right"], &format!("kernPairs[{index}].right"));
            let kern = json_f32(&item["value"], &format!("kernPairs[{index}].value"));
            let left_ok = advance_map.contains_key(&left) && usable[&left];
            let right_ok = advance_map.contains_key(&right) && usable[&right];
            let run = chain.measure_run_advances(&[left, right], 16.0, true);
            if left_ok && right_ok {
                let advances = run.unwrap_or_else(|err| panic!("pair[{index}] ({left}, {right}) must resolve: {err}"));
                let expected_right = advance_map[&right] + kern;
                assert_eq!(advances[0], advance_map[&left], "pair[{index}] left advance");
                assert_eq!(
                    advances[1].to_bits(),
                    expected_right.to_bits(),
                    "pair[{index}] ({left}, {right}) right advance must include JSON kern {kern}"
                );
                assert_ne!(advances[1], advance_map[&right], "stored kern is non-zero");
                let unkerned = chain.measure_run_advances(&[left, right], 16.0, false).expect("no-kern run");
                assert_eq!(unkerned[1], advance_map[&right]);
                applied += 1;
            } else {
                let missing_cp = if !left_ok { left } else { right };
                assert_eq!(
                    run,
                    Err(FontAdvanceError::MissingGlyph { code_point: missing_cp }),
                    "pair[{index}] ({left}, {right}) has glyph outside coverage/advance tables"
                );
                errored += 1;
            }
        }
        assert!(applied >= 20, "applied kern pairs >= 20, got {applied}");
        assert!(errored > 0, "fixture must contain kern pairs over absent/uncovered glyphs");
    }

    #[test]
    fn m1482_missing_kern_pair_is_zero_adjustment_not_an_error() {
        let chain = fixture_chain();
        // (A,B) 与 (B,A) 均不在 fixture kern 表中 → 0 调整，不报错。
        // 烘焙值：A = 10.5px，B = 10.25px（16px 基准）。
        assert_eq!(chain.faces[0].asset.kern_for_pair(0x41, 0x42), 0.0);
        assert_eq!(chain.faces[0].asset.kern_for_pair(0x42, 0x41), 0.0);
        assert_eq!(
            chain.measure_run_advances(&[0x41, 0x42], 16.0, true),
            Ok(vec![10.5, 10.25])
        );
        assert_eq!(chain.measure_run_width(&[0x41, 0x42], 16.0, true), Ok(20.75));
        assert_eq!(
            chain.measure_run_advances(&[0x42, 0x41], 32.0, true),
            Ok(vec![20.5, 21.0])
        );
        // 开启/关闭 kerning 对无 kern 对完全一致。
        assert_eq!(
            chain.measure_run_advances(&[0x41, 0x42], 16.0, false),
            chain.measure_run_advances(&[0x41, 0x42], 16.0, true)
        );
    }

    #[test]
    fn m1482_kern_not_applied_across_different_faces() {
        let mut secondary = SynthAsset::new();
        secondary.coverage = vec![(0x1400, 0x1401)];
        secondary.code_points = vec![0x1400, 0x1401];
        secondary.advances = vec![6.0, 7.0];
        // 排序 (left, right)：(0x41,0x1400) 在前，(0x1400,0x1401) 在后。
        secondary.kern = vec![(0x41, 0x1400, -2.0), (0x1400, 0x1401, -0.5)];
        let chain = FontChain::new(vec![
            FontChainEntry::new(fixture_asset(), 1),
            FontChainEntry::new(secondary.decode(), 2),
        ]);
        // 副 face 的 kern 表里确实存有 (0x41, 0x1400, -2.0) 跨面对，但不得跨面应用。
        assert_eq!(chain.faces[1].asset.kern_for_pair(0x41, 0x1400), -2.0);
        // 32px：A(face 0) = 21.0；U+1400(face 1) = 12.0（不应用 -2.0 跨面 kern）；
        // U+1401(face 1，与 U+1400 同面) = (7.0 - 0.5) * 2 = 13.0。
        let advances = chain
            .measure_run_advances(&[0x41, 0x1400, 0x1401], 32.0, true)
            .expect("cross-face run");
        assert_eq!(advances, vec![21.0, 12.0, 13.0]);
        assert_eq!(chain.measure_run_width(&[0x41, 0x1400, 0x1401], 32.0, true), Ok(46.0));
        // 同面组合的 kern 照常生效（U+1400, U+1401）。
        assert_eq!(
            chain.measure_run_advances(&[0x1400, 0x1401], 32.0, true),
            Ok(vec![12.0, 13.0])
        );
        assert_eq!(
            chain.measure_run_advances(&[0x1400, 0x1401], 32.0, false),
            Ok(vec![12.0, 14.0])
        );
    }

    // ------------------------------------------------------------------
    // 5. 禁则与断行（主 face 表 + JS 静态规则 parity）
    // ------------------------------------------------------------------

    #[test]
    fn m1482_kinsoku_queries_delegate_to_primary_baked_intervals() {
        let root = expected_root();
        let chain = fixture_chain();
        let probes = root["probes"]["codePoints"].as_array().expect("probes.codePoints");
        assert!(probes.len() >= 200);
        for (index, probe) in probes.iter().enumerate() {
            let cp = json_u32(&probe["codePoint"], &format!("probes.codePoints[{index}].codePoint"));
            let expected_start = probe["prohibitLineStart"].as_bool().expect("prohibitLineStart bool");
            let expected_end = probe["prohibitLineEnd"].as_bool().expect("prohibitLineEnd bool");
            assert_eq!(chain.is_prohibit_line_start(cp), expected_start, "probe[{index}] U+{cp:04X} start");
            assert_eq!(chain.is_prohibit_line_end(cp), expected_end, "probe[{index}] U+{cp:04X} end");
        }
        // 命名禁则字符：行首禁则。
        for cp in [0x3002u32, 0xff0c, 0x3001, 0x30fc, 0x3005, 0x30fb, 0xff09, 0x3041, 0x3083, 0x30c3] {
            assert!(chain.is_prohibit_line_start(cp), "U+{cp:04X} must be prohibit-start");
            assert!(!chain.is_prohibit_line_end(cp), "U+{cp:04X} must not be prohibit-end");
        }
        // 行尾禁则：开括号 / 开引号。
        for cp in [0xff08u32, 0x300c, 0x3010, 0x0028, 0x005b, 0x2018, 0x201c] {
            assert!(chain.is_prohibit_line_end(cp), "U+{cp:04X} must be prohibit-end");
            assert!(!chain.is_prohibit_line_start(cp), "U+{cp:04X} must not be prohibit-start");
        }
        for cp in [0x41u32, 0x4e2d, 0x6587, 0x20, 0x30a2] {
            assert!(!chain.is_prohibit_line_start(cp), "U+{cp:04X} not prohibit-start");
            assert!(!chain.is_prohibit_line_end(cp), "U+{cp:04X} not prohibit-end");
        }
    }

    #[test]
    fn m1482_kinsoku_uses_primary_table_even_when_secondary_disagrees() {
        let mut secondary = SynthAsset::new();
        secondary.prohibit_start = vec![(0x41, 0x41), (0x6587, 0x6587)];
        secondary.prohibit_end = vec![(0x56, 0x56)];
        let secondary_asset = secondary.decode();
        // 自检合成面本身语义（证明两张表确实不同）。
        assert!(secondary_asset.is_prohibit_line_start(0x41));
        assert!(secondary_asset.is_prohibit_line_start(0x6587));
        assert!(secondary_asset.is_prohibit_line_end(0x56));
        let chain = FontChain::new(vec![
            FontChainEntry::new(fixture_asset(), 1),
            FontChainEntry::new(secondary_asset, 2),
        ]);
        // 主 face 表为准：A 不是禁则起、V 不是禁则止、文 不是禁则起。
        assert!(!chain.is_prohibit_line_start(0x41));
        assert!(!chain.is_prohibit_line_end(0x56));
        assert!(!chain.is_prohibit_line_start(0x6587));
        // 若误读副 face 表，中|文 会被禁折；主 face 表下必须可断。
        assert!(chain.can_break_between(0x4e2d, 0x6587));
        // 主 face 表的禁则确实生效。
        assert!(!chain.can_break_between(0x4e2d, 0x3002));
        assert!(!chain.can_break_between(0x300c, 0x4e2d));
    }

    #[test]
    fn m1482_empty_chain_kinsoku_and_break_fall_back_to_static_rules() {
        let empty = FontChain::default();
        for cp in [0x3002u32, 0xff0c, 0x3001, 0x30fc, 0x3005, 0x30fb, 0xff09, 0xff08, 0x300c] {
            assert!(!empty.is_prohibit_line_start(cp));
            assert!(!empty.is_prohibit_line_end(cp));
        }
        // 无禁则表时静态 UAX 规则仍成立：普通 CJK 可断、Latin 词内不可断。
        assert!(empty.can_break_between(0x4e2d, 0x6587));
        assert!(!empty.can_break_between(0x41, 0x42));
    }

    #[test]
    fn m1482_can_break_between_kinsoku_explicit_cases() {
        let chain = fixture_chain();
        // 行首禁则：不得在 。，、ー々・） 之前断行（前字为普通 CJK 或拉丁）。
        for next in [0x3002u32, 0xff0c, 0x3001, 0x30fc, 0x3005, 0x30fb, 0xff09] {
            assert!(!chain.can_break_between(0x4e2d, next), "cannot break before U+{next:04X} after CJK");
            assert!(!chain.can_break_between(0x0061, next), "cannot break before U+{next:04X} after latin");
        }
        // 行尾禁则：不得在 （「 之后断行。
        for prev in [0xff08u32, 0x300c, 0x3010, 0x0028] {
            assert!(!chain.can_break_between(prev, 0x4e2d), "cannot break after U+{prev:04X} before CJK");
            assert!(!chain.can_break_between(prev, 0x0061), "cannot break after U+{prev:04X} before latin");
        }
        // 开括号自身可以起行（在它之前可断）。
        assert!(chain.can_break_between(0x4e2d, 0xff08));
        assert!(chain.can_break_between(0x4e2d, 0x300c));
        // 普通 CJK 表意字之间可断。
        assert!(chain.can_break_between(0x4e2d, 0x6587));
        assert!(chain.can_break_between(0x4e00, 0x4e01));
        assert!(chain.can_break_between(0x3042, 0x3044));
        // 禁则字之后（接普通 CJK）可断。
        for prev in [0x3002u32, 0xff0c, 0x3001, 0x30fc, 0x3005, 0x30fb, 0xff09] {
            assert!(chain.can_break_between(prev, 0x4e2d), "break after U+{prev:04X} allowed");
        }
        // 小假名/促音 々 ・ 不可起行，其后可断。
        for small in [0x3041u32, 0x3083, 0x30c3, 0x30a1] {
            assert!(!chain.can_break_between(0x4e2d, small));
            assert!(chain.can_break_between(small, 0x4e2d));
        }
        // 连续行首禁则字：。， 之间禁折。
        assert!(!chain.can_break_between(0x3002, 0xff0c));
        assert!(!chain.can_break_between(0x3005, 0x3005));
    }

    #[test]
    fn m1482_can_break_between_space_and_break_class_rules() {
        let chain = fixture_chain();
        // 空格规则（可折叠空白）：空格后可断，空格前不断。
        assert!(chain.can_break_between(0x20, 0x42));
        assert!(!chain.can_break_between(0x41, 0x20));
        assert!(chain.can_break_between(0x20, 0x20));
        assert!(!chain.can_break_between(0x4e2d, 0x20));
        // Latin 词内不断；CJK 与 Latin/记号之间可断。
        assert!(!chain.can_break_between(0x61, 0x62));
        assert!(chain.can_break_between(0x6c49, 0x61));
        assert!(chain.can_break_between(0x61, 0x6c49));
        assert!(chain.can_break_between(0x41, 0x4e2d));
        assert!(chain.can_break_between(0x4e2d, 0x41));
        assert!(!chain.can_break_between(0x31, 0x25));
        // HY / SY：连字符、斜杠之后可断；HY × NU 与 // 禁折。
        assert!(chain.can_break_between(0x2d, 0x61));
        assert!(!chain.can_break_between(0x2d, 0x35));
        assert!(!chain.can_break_between(0x61, 0x2d));
        assert!(chain.can_break_between(0x2f, 0x61));
        assert!(!chain.can_break_between(0x2f, 0x2f));
        assert!(!chain.can_break_between(0x61, 0x2f));
        assert!(!chain.can_break_between(0x2f, 0x20));
        // B2 破折号两侧可断、两破折号之间禁折。
        assert!(chain.can_break_between(0x61, 0x2014));
        assert!(chain.can_break_between(0x2014, 0x61));
        assert!(!chain.can_break_between(0x2014, 0x2014));
        assert!(chain.can_break_between(0x4e2d, 0x2014));
        // BB（U+1806）：记号前可断、记号后禁折。
        assert!(chain.can_break_between(0x61, 0x1806));
        assert!(!chain.can_break_between(0x1806, 0x61));
        // ZWSP（U+200B）：不在 ZWSP 前断，ZWSP 后可断（行首禁则字除外）。
        assert!(!chain.can_break_between(0x61, 0x200b));
        assert!(chain.can_break_between(0x200b, 0x61));
        assert!(chain.can_break_between(0x200b, 0x4e2d));
        assert!(!chain.can_break_between(0x200b, 0x3002));
        // WJ / GL：NBSP、WJ、BOM、非断连字符两侧禁折。
        for cp in [0x00a0u32, 0x2060, 0xfeff, 0x2011] {
            assert!(!chain.can_break_between(cp, 0x61), "after U+{cp:04X}");
            assert!(!chain.can_break_between(0x61, cp), "before U+{cp:04X}");
            assert!(!chain.can_break_between(cp, 0x4e2d), "after U+{cp:04X} before CJK");
            assert!(!chain.can_break_between(0x4e2d, cp), "before U+{cp:04X} after CJK");
        }
        // Emoji：两侧可断。
        assert!(chain.can_break_between(0x1f600, 0x61));
        assert!(chain.can_break_between(0x61, 0x1f600));
        assert!(chain.can_break_between(0x1f600, 0x1f600));
        // ZWJ 之后禁折；Prepend 之后禁折。
        assert!(!chain.can_break_between(0x200d, 0x61));
        assert!(!chain.can_break_between(0x0600, 0x61));
        assert!(!chain.can_break_between(0x61, 0x0600));
    }

    #[test]
    fn m1482_can_break_parity_vectors_match_js_can_break_at_boundary() {
        // 89 组向量由真实 JS `src/air-font/text-layout.mjs` `canBreakAtBoundary`
        // 在 c8b2f04 基线执行生成（preserveSpaces=false，pair 级 tables）。
        let chain = fixture_chain();
        let vectors: &[(u32, u32, bool)] = &[
            (0x4e2d, 0x6587, true),
            (0x41, 0x42, false),
            (0x41, 0x41, false),
            (0x41, 0x20, false),
            (0x20, 0x42, true),
            (0x20, 0x20, true),
            (0x4e2d, 0x3002, false),
            (0x3002, 0x4e2d, true),
            (0x4e2d, 0xff0c, false),
            (0xff0c, 0x4e2d, true),
            (0x4e2d, 0x3001, false),
            (0x3001, 0x4e2d, true),
            (0x30a2, 0x30fc, false),
            (0x30fc, 0x30a2, true),
            (0x4e2d, 0x3005, false),
            (0x4e2d, 0x30fb, false),
            (0x4e2d, 0xff09, false),
            (0xff08, 0x4e2d, false),
            (0x300c, 0x4e2d, false),
            (0x300c, 0x41, false),
            (0xff08, 0x300c, false),
            (0x30fb, 0x30a2, true),
            (0x41, 0x30fb, false),
            (0x41, 0x4e2d, true),
            (0x4e2d, 0x41, true),
            (0x61, 0x62, false),
            (0x6c49, 0x61, true),
            (0x61, 0x6c49, true),
            (0x61, 0x20, false),
            (0x31, 0x25, false),
            (0x61, 0x2d, false),
            (0x2d, 0x61, true),
            (0x2d, 0x35, false),
            (0x2f, 0x61, true),
            (0x2f, 0x2f, false),
            (0x61, 0x2f, false),
            (0x2f, 0x20, false),
            (0x61, 0x2014, true),
            (0x2014, 0x61, true),
            (0x2014, 0x2014, false),
            (0x61, 0x1806, true),
            (0x1806, 0x61, false),
            (0x61, 0x200b, false),
            (0x200b, 0x61, true),
            (0x200b, 0x4e2d, true),
            (0x200b, 0x3002, false),
            (0xa0, 0x61, false),
            (0x61, 0xa0, false),
            (0x2060, 0x4e2d, false),
            (0x4e2d, 0x2060, false),
            (0xfeff, 0x61, false),
            (0x61, 0xfeff, false),
            (0x2011, 0x61, false),
            (0x61, 0x2011, false),
            (0x61, 0x3002, false),
            (0x3002, 0x61, true),
            (0x25, 0x61, false),
            (0x25, 0x4e2d, true),
            (0x61, 0x21, false),
            (0x21, 0x61, false),
            (0x21, 0x4e2d, true),
            (0x1f600, 0x4e2d, true),
            (0x1f600, 0x61, true),
            (0x61, 0x1f600, true),
            (0x1f600, 0x1f600, true),
            (0x200d, 0x61, false),
            (0x600, 0x61, false),
            (0x61, 0x600, false),
            (0x28, 0x61, false),
            (0x61, 0x29, false),
            (0x29, 0x61, false),
            (0x29, 0x4e2d, true),
            (0x3c, 0x61, false),
            (0x4e2d, 0xff08, true),
            (0x30a1, 0x4e2d, true),
            (0x4e2d, 0x30a1, false),
            (0x30a1, 0x30a2, true),
            (0x3005, 0x3005, false),
            (0x3002, 0xff0c, false),
            (0x3002, 0x3002, false),
            (0x4e2d, 0x2014, true),
            (0x2014, 0x4e2d, true),
            (0xff0c, 0xff0c, false),
            (0x3001, 0x41, true),
            (0x41, 0x2c, false),
            (0x2c, 0x41, false),
            (0x2c, 0x2c, false),
            (0x3a, 0x2f, false),
            (0x2f, 0x2f, false),
        ];
        assert_eq!(vectors.len(), 89);
        for &(prev, next, expected) in vectors {
            assert_eq!(
                chain.can_break_between(prev, next),
                expected,
                "JS parity mismatch at U+{prev:04X} | U+{next:04X}"
            );
        }
        // 主 face 禁则表空（合成资产）时，同一向量表仅禁则相关项翻转，证明向量确实经过表查询。
        let mut bare = SynthAsset::new();
        bare.code_points = vec![0x4e2d, 0x6587];
        bare.advances = vec![16.0, 16.0];
        let bare_chain = FontChain::new(vec![FontChainEntry::new(bare.decode(), 1)]);
        assert!(bare_chain.can_break_between(0x4e2d, 0x3002), "no baked prohibit-start table");
        assert!(bare_chain.can_break_between(0xff08, 0x4e2d), "no baked prohibit-end table");
        // ・（U+30FB）同时还在静态 NONSTARTER_RANGES 中（JS 行为一致）：无烘焙表也禁折。
        assert!(!bare_chain.can_break_between(0x4e2d, 0x30fb), "NS static rule still forbids ・");
        assert!(bare_chain.can_break_between(0x4e2d, 0x6587));
    }

    // ------------------------------------------------------------------
    // 6. 源码纪律 / 合成编码器自检
    // ------------------------------------------------------------------

    #[test]
    fn m1482_missing_glyph_never_returns_half_em_guess_and_source_has_no_guess_pattern() {
        let chain = fixture_chain();
        for size in [16.0f32, 24.0, 32.0, 100.0] {
            let result = chain.resolve_advance(0x1400, size);
            assert!(result.is_err());
            let half_em = size / 2.0;
            if let Ok(resolved) = result {
                assert_ne!(resolved.advance_px, half_em, "no half-em guess at size {size}");
            }
        }
        // 运行期源码不得出现半 em 猜宽乘法模式（用拼接串避免测试自身命中）。
        let source = include_str!("font_advance.rs");
        let patterns = [
            ["0.5", " *"].concat(),
            ["* ", "0.5"].concat(),
            ["0.5", "*"].concat(),
            ["*", "0.5"].concat(),
        ];
        for pattern in &patterns {
            assert!(
                !source.contains(pattern.as_str()),
                "font_advance.rs must not contain half-em guess pattern {pattern:?}"
            );
        }
        assert!(!chain.can_break_between(0x4e2d, 0x3002));
    }

    #[test]
    fn m1482_synthetic_faf1_helper_roundtrips_through_decoder() {
        let mut synth = SynthAsset::new();
        synth.font_size_px = 20.0;
        synth.x_height = Some(7.5);
        synth.code_points = vec![0x41, 0x42];
        synth.advances = vec![11.0, 12.0];
        synth.kern = vec![(0x41, 0x42, -1.5)];
        synth.coverage = vec![(0x41, 0x42)];
        synth.prohibit_start = vec![(0x42, 0x42)];
        synth.prohibit_end = vec![(0x41, 0x41)];
        let asset = synth.decode();
        assert_eq!(asset.metrics.font_size_px, 20.0);
        assert_eq!(asset.metrics.x_height, Some(7.5));
        assert_eq!(asset.code_points, vec![0x41, 0x42]);
        assert_eq!(asset.advances, vec![11.0, 12.0]);
        assert_eq!(asset.kern_for_pair(0x41, 0x42), -1.5);
        assert!(asset.has_coverage());
        assert!(asset.is_covered(0x41) && asset.is_covered(0x42));
        assert!(asset.is_prohibit_line_start(0x42));
        assert!(asset.is_prohibit_line_end(0x41));
        let chain = FontChain::new(vec![FontChainEntry::new(asset, 7)]);
        assert_eq!(chain.faces[0].family_id, 7);
        assert_eq!(chain.faces[0].baked_font_size_px(), 20.0);
        assert_eq!(chain.primary().map(|entry| entry.family_id), Some(7));
        let resolved = chain.resolve_advance(0x41, 30.0).expect("A at 30px");
        assert_eq!(resolved.scale, 1.5);
        assert_eq!(resolved.advance_px, 16.5);
        let run = chain.measure_run_advances(&[0x41, 0x42], 30.0, true).expect("AB");
        assert_eq!(run[0], 16.5);
        assert_eq!(run[1], 12.0f32 * 1.5 + (-1.5f32) * 1.5);
    }

    #[test]
    fn m1482_error_display_and_std_error_impl() {
        let missing = FontAdvanceError::MissingGlyph { code_point: 0x1f600 };
        assert_eq!(missing.to_string(), "no face in font chain covers U+1F600 (missing glyph)");
        assert_eq!(FontAdvanceError::NonFiniteFontSize.to_string(), "font_size_px must be finite");
        assert_eq!(FontAdvanceError::InvalidFontSize.to_string(), "font_size_px must be >= 0");
        assert_eq!(
            FontAdvanceError::FontSizeScaleOverflow.to_string(),
            "font size scaling overflowed f32 non-finite advance"
        );
        let as_error: &dyn std::error::Error = &missing;
        assert!(as_error.to_string().contains("U+1F600"));
        // 错误可比较且携带精确码点。
        assert_eq!(missing, FontAdvanceError::MissingGlyph { code_point: 0x1f600 });
        assert_ne!(missing, FontAdvanceError::MissingGlyph { code_point: 0x1f601 });
    }

    #[test]
    fn m1482_measure_run_width_accumulates_in_order_and_handles_empty_runs() {
        let chain = fixture_chain();
        assert_eq!(chain.measure_run_advances(&[], 16.0, true), Ok(Vec::new()));
        assert_eq!(chain.measure_run_width(&[], 16.0, true), Ok(0.0));
        assert_eq!(chain.measure_run_width(&[], 0.0, false), Ok(0.0));
        let advances = chain.measure_run_advances(&[0x41, 0x56, 0x4e2d], 16.0, true).expect("run");
        assert_eq!(advances, vec![10.5, 9.0, 16.0]);
        let expected_sum = 10.5f32 + 9.0 + 16.0;
        assert_eq!(chain.measure_run_width(&[0x41, 0x56, 0x4e2d], 16.0, true), Ok(expected_sum));
        assert_eq!(expected_sum, 35.5);
        // 重复单字符 run：每次结果稳定一致（无状态泄漏）。
        for _ in 0..3 {
            assert_eq!(
                chain.measure_run_width(&[0x41, 0x56], 24.0, true),
                Ok(10.5f32 * 1.5 + (10.25f32 - 1.25) * 1.5)
            );
        }
    }

    // ------------------------------------------------------------------
    // M158: FAF1 v2 FontChain canonical unit scaling (M139/M140)
    // ------------------------------------------------------------------

    const V2_BASIC_HEX: &str = include_str!("../../../audit-font-metrics/tests/golden/faf1_v2_basic.hex");
    const V2_MINIMAL_HEX: &str = include_str!("../../../audit-font-metrics/tests/golden/faf1_v2_minimal.hex");
    const V2_M140_RICH_HEX: &str =
        include_str!("../../../audit-font-metrics/tests/golden/faf1_v2_m140_rich.hex");

    fn hex_bytes(text: &str) -> Vec<u8> {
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

    fn v2_asset(hex: &str) -> FontAsset {
        let asset = decode_font_asset(&hex_bytes(hex)).expect("v2 golden decodes");
        assert!(asset.is_v2(), "expected v2 asset");
        asset
    }

    fn v2_chain(hex: &str) -> FontChain {
        FontChain::new(vec![FontChainEntry::new(v2_asset(hex), 1)])
    }

    #[test]
    fn m158_v2_chain_resolves_canonical_units_not_baked_px_scaling() {
        let chain = v2_chain(V2_BASIC_HEX);
        // Baked size 16px: canonical units_to_px == baked derived px (9.6).
        let at_baked = chain.resolve_advance(0x41, 16.0).expect("A at 16px");
        assert_eq!(at_baked.face_index, 0);
        assert_eq!(at_baked.scale, 1.0);
        assert_eq!(at_baked.advance_px.to_bits(), units_to_px(600.0, 16.0, 1000).to_bits());
        assert_eq!(at_baked.advance_px, 9.6);

        // At 24px canonical (600 * 24) / 1000 differs in f32 bits from scaling the
        // baked 9.6px by 24/16: 0x41666666 vs 0x41666667.
        let canonical = units_to_px(600.0, 24.0, 1000);
        let legacy = units_to_px(600.0, 16.0, 1000) * (24.0_f32 / 16.0_f32);
        assert_eq!(canonical.to_bits(), 0x4166_6666);
        assert_eq!(legacy.to_bits(), 0x4166_6667);
        let at_24 = chain.resolve_advance(0x41, 24.0).expect("A at 24px");
        assert_eq!(at_24.advance_px.to_bits(), canonical.to_bits());
        assert_ne!(at_24.advance_px.to_bits(), legacy.to_bits());
        assert_eq!(at_24.scale, 1.5);

        // The same canonical order applies to kern: at 23px the pair (A,V) step
        // uses units_to_px(-40, 23, 1000) = 0xbf6b851f (legacy baked scaling
        // would give 0xbf6b851e), and the accumulated second advance is
        // 0x413bae14 vs legacy 0x413bae15.
        let kern_canonical = units_to_px(-40.0, 23.0, 1000);
        let kern_legacy = units_to_px(-40.0, 16.0, 1000) * (23.0_f32 / 16.0_f32);
        assert_eq!(kern_canonical.to_bits(), 0xbf6b_851f);
        assert_eq!(kern_legacy.to_bits(), 0xbf6b_851e);
        let advances = chain.measure_run_advances(&[0x41, 0x56], 23.0, true).expect("AV at 23px");
        assert_eq!(advances[0].to_bits(), units_to_px(600.0, 23.0, 1000).to_bits());
        let expected_second = units_to_px(550.0, 23.0, 1000) + kern_canonical;
        assert_eq!(advances[1].to_bits(), expected_second.to_bits());
        assert_eq!(advances[1].to_bits(), 0x413b_ae14);
        let legacy_second = units_to_px(550.0, 16.0, 1000) * (23.0_f32 / 16.0_f32)
            + units_to_px(-40.0, 16.0, 1000) * (23.0_f32 / 16.0_f32);
        assert_eq!(legacy_second.to_bits(), 0x413b_ae15);
        assert_ne!(advances[1].to_bits(), legacy_second.to_bits());
        // run width sums the canonical per-glyph steps left to right.
        let expected_width = expected_second + advances[0];
        assert_eq!(chain.measure_run_width(&[0x41, 0x56], 23.0, true), Ok(expected_width));

        // Rich golden (upem 2048, bake 16) at 32px: exact canonical values.
        let rich = v2_chain(V2_M140_RICH_HEX);
        let rich_a = rich.resolve_advance(0x41, 32.0).expect("rich A at 32px");
        assert_eq!(rich_a.scale, 2.0);
        assert_eq!(rich_a.advance_px, 21.0);
        assert_eq!(rich.measure_run_advances(&[0x41, 0x56], 32.0, true).unwrap(), vec![21.0, 19.5]);
        assert_eq!(rich.measure_run_width(&[0x41, 0x56], 32.0, true).unwrap(), 40.5);
        assert_eq!(rich.measure_run_advances(&[0x41, 0x56], 32.0, false).unwrap(), vec![21.0, 22.0]);
        assert_eq!(rich.resolve_advance(0x4e2d, 16.0).unwrap().advance_px, 16.0);
    }

    #[test]
    fn m158_v2_chain_coverage_fallback_and_same_face_kern_rules() {
        let rich_asset = v2_asset(V2_M140_RICH_HEX);
        let rich = FontChain::new(vec![FontChainEntry::new(rich_asset.clone(), 10)]);
        // v2 rich has a 0x3001 advance table row but its coverage intervals do
        // not include 0x3001 → the face is gated out and the chain misses.
        assert!(rich_asset.advance_units_for_code_point(0x3001).is_some());
        assert!(!rich_asset.is_covered(0x3001));
        assert_eq!(
            rich.resolve_advance(0x3001, 16.0),
            Err(FontAdvanceError::MissingGlyph { code_point: 0x3001 })
        );

        // v2 primary + v1 fallback: uncovered 0x3001 falls back to the v1 face.
        let mixed = FontChain::new(vec![
            FontChainEntry::new(rich_asset.clone(), 10),
            FontChainEntry::new(fixture_asset(), 20),
        ]);
        let fallback = mixed.resolve_advance(0x3001, 16.0).expect("v1 fallback covers 0x3001");
        assert_eq!(fallback.face_index, 1);
        assert_eq!(fallback.scale, 1.0);
        assert_eq!(fallback.advance_px, 16.0);

        // Same-face v2 kern applies on rich (0x41, 0x56) at 16px: 11.0 + (-1.25) = 9.75.
        assert_eq!(rich.measure_run_advances(&[0x41, 0x56], 16.0, true).unwrap(), vec![10.5, 9.75]);
        assert_eq!(rich.measure_run_advances(&[0x41, 0x56], 16.0, false).unwrap(), vec![10.5, 11.0]);

        // Cross-face kern must not apply: trailing face is v1 synthetic with
        // advance for 0x10ffff and a kern pair (0x41, 0x10ffff, -5.0), while the
        // leading v2 rich face resolves 0x41. Same-face check suppresses the pair.
        let mut secondary = SynthAsset::new();
        secondary.coverage = vec![(0x10ffff, 0x10ffff)];
        secondary.code_points = vec![0x10ffff];
        secondary.advances = vec![8.0];
        secondary.kern = vec![(0x41, 0x10ffff, -5.0)];
        let cross = FontChain::new(vec![
            FontChainEntry::new(rich_asset, 10),
            FontChainEntry::new(secondary.decode(), 20),
        ]);
        let cross_run = cross.measure_run_advances(&[0x41, 0x10ffff], 16.0, true).expect("cross-face run");
        assert_eq!(cross_run, vec![10.5, 8.0], "kern pair on trailing face must not apply across faces");

        // Minimal golden: HAS_COVERAGE clear means no table gating; advance lookup works.
        let minimal = v2_chain(V2_MINIMAL_HEX);
        assert_eq!(minimal.resolve_advance(65, 16.0).unwrap().advance_px, 16.0);
        assert_eq!(minimal.resolve_advance(65, 32.0).unwrap().advance_px, 32.0);
        assert_eq!(minimal.resolve_advance(66, 16.0), Err(FontAdvanceError::MissingGlyph { code_point: 66 }));
    }

    #[test]
    fn m158_v2_chain_overflow_zero_and_missing_glyph_edges() {
        let chain = v2_chain(V2_BASIC_HEX);
        // Zero requested size: unit-derived advance is +0.0 and scale is +0.0.
        let zero = chain.resolve_advance(0x41, 0.0).expect("zero size");
        assert_eq!(zero.advance_px.to_bits(), 0);
        assert_eq!(zero.scale.to_bits(), 0);
        let zero_run = chain.measure_run_advances(&[0x41, 0x56], 0.0, true).expect("zero run");
        assert_eq!(zero_run.len(), 2);
        assert!(zero_run.iter().all(|value| value.to_bits() == 0));
        assert_eq!(chain.measure_run_width(&[0x41, 0x56], 0.0, true), Ok(0.0));
        // Invalid sizes still fail before unit derivation.
        assert_eq!(chain.resolve_advance(0x41, f32::NAN), Err(FontAdvanceError::NonFiniteFontSize));
        assert_eq!(chain.resolve_advance(0x41, -1.0), Err(FontAdvanceError::InvalidFontSize));
        // units 600 * 1e38 overflows f32 when derived at a huge requested size.
        assert_eq!(chain.resolve_advance(0x41, 1.0e38), Err(FontAdvanceError::FontSizeScaleOverflow));
        assert_eq!(
            chain.measure_run_advances(&[0x41], 1.0e38, true),
            Err(FontAdvanceError::FontSizeScaleOverflow)
        );
        // Missing code point in v2 asset.
        assert_eq!(
            chain.resolve_advance(0x43, 16.0),
            Err(FontAdvanceError::MissingGlyph { code_point: 0x43 })
        );
    }
}
