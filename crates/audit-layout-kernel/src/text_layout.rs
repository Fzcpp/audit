// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
//! TEXT-1（M389）：第一片 Rust 文本排版切片 —— 字素簇边界、禁则区间表、序列级
//! 软折行机会与 letter-spacing / word-spacing / tabular-nums 步进度量。
//!
//! 本模块把既有内核文本能力（[`crate::layout::grapheme::cluster_boundaries`]、
//! [`crate::layout::font_run_bridge::line_break_opportunities`]、[`FontChain`] 主 face
//! 烘焙 FAF1 禁则区间表、[`crate::layout::font_run_bridge::build_text_input`]）收束成
//! 一个纯数据、可对拍（vs `src/air-font/text-layout.mjs` oracle）的文本排版 API：
//!
//! - [`cluster_boundaries`] — UAX #29 扩展字素簇边界（scalar 下标，含 0 与长度）；
//! - [`break_opportunities`] — 序列级软折行机会（镜像 JS `canBreakAtBoundary` /
//!   `plan.breakable`：字素簇守卫、ZWSP LB7/LB8、WJ/GL、B2、BB、`//` 协议前缀、
//!   BA/HY/SY、NS、pre-wrap 前视与禁则起/止；禁则读主 face 烘焙表）；
//! - [`kinsoku_intervals`] — 主 face FAF1 烘焙禁则区间表（`prohibitStartIntervals` /
//!   `prohibitEndIntervals`，与 JS `buildLineBreakProhibitIntervals()` 同源）；
//! - [`measure_text`] — `build_text_input` 的度量视图：归一化文本、逐 scalar 步进
//!   （同面 kern + letter-spacing 按字素簇尾叠加 + word-spacing + tabular-nums 等宽化）
//!   与行盒度量（ascent/descent/normal line height/line box/x-height）。
//!
//! # 特性门控（`text-layout-v1`，默认关闭）
//!
//! Cargo feature `text-layout-v1`（`= ["abi-v2"]`）额外导出 5 个加法 C ABI 函数
//! （`air_layout_text_*`，0 imports），默认 34/37 导出面与 `abi-v2` 40 / `abi-v3` 44
//! 面保持不变：
//!
//! | 导出 | 作用 |
//! | --- | --- |
//! | `air_layout_text_abi_version()` | 返回 [`TEXT_LAYOUT_ABI_VERSION`]（= 1） |
//! | `air_layout_text_cluster_boundaries(text_ptr, text_len, out_ptr, out_cap, out_count_ptr)` | 字素簇边界（u32 scalar 下标） |
//! | `air_layout_text_break_opportunities(handle, font_asset_id, text_ptr, text_len, preserve_spaces, out_ptr, out_cap, out_count_ptr)` | 序列级软折行机会（u32 scalar 下标） |
//! | `air_layout_text_kinsoku_intervals(handle, font_asset_id, kind, out_ptr, out_cap, out_count_ptr)` | 主 face 禁则区间 `(start,end)` u32 对（kind 0 = prohibit-start / 1 = prohibit-end） |
//! | `air_layout_text_measure(handle, font_asset_id, text_ptr, text_len, options_ptr, out_advances_ptr, out_advances_cap, out_count_ptr, out_metrics_ptr)` | 归一化文本步进（f32）+ 行盒度量（[`V2AbiTextLayoutMetrics`]） |
//!
//! 所有指针参数都经 `audit-arena` Layout 槽窗口校验（空指针 → 29、未对齐 → 30、越界/陈旧 →
//! 43）；输出缓冲用调用方提供、位于共享 Layout 槽内的 `out_ptr` + `out_cap`（u32/f32 word
//! 容量；`out_cap == 0` 且 `out_ptr` 为空 = 只查询总数）。返回值为 `V2_ABI_ERR_*` 状态码：
//! 成功时写 `*out_count_ptr = 总项数` 并拷贝 `min(总项数, out_cap)` 项；失败时**不写任何输出**
//! （原子，`out_count_ptr` 保持原值）并返回错误码。
//!
//! 输入文本一律严格 UTF-8（非法序列 → `V2_ABI_ERR_INVALID_RECORD`（36），`value` 为首个
//! 非法字节偏移）；`air_layout_text_measure` 的 `V2AbiTextLayoutOptions.white_space` 与
//! typed StyleRecord v2 word 80 `WHITE_SPACE` 枚举**逐 code 对齐**（`style.rs`
//! `TYPED_STYLE_WHITE_SPACE_KEYWORDS`：0 未设置哨兵 → Normal（与内核 style 路径同口径）、
//! 1 normal、2 nowrap、3 pre、4 pre-wrap、5 pre-line、6 break-spaces → PreWrap；≥7 →
//! `INVALID_RECORD`），因此 TEXT-1b 可直接透传 `words[TYPED_STYLE_WORD_WHITE_SPACE]` 无需换算；
//! `text_transform` 仅支持 0（none；其余返回 `V2_ABI_ERR_FONT_RUN`（39）/ UnsupportedFeature，
//! 对齐 TEXT-1e 待做项），`line_height_px` 为 NaN 表示 CSS `line-height: normal`。
//! `tab_size` 无哨兵：调用方传 CSS 缺省 8（0 → `INVALID_RECORD`）。
//! 调用方保证输出跨度（`out_ptr` / `out_count_ptr` / `out_metrics_ptr`）彼此不重叠
//! （重叠 → `INVALID_RECORD`，`what = "text_layout.overlap"`）。
//!
//! # 诚实范围
//!
//! - 不实现 UAX #29 之外的 bidi / GSUB 整形 / 软连字符行尾显形（属布局引擎既有路径）；
//! - tab 步进在度量切片里沿用 `font_run_bridge` 的静态制表位（`space_advance × tab_size`，
//!   不含 pen 依赖；pen 依赖制表位属 TEXT-1c，见 M353 survey §7）；
//! - 本模块不改变默认布局管线（`inline.rs` 仍用 pair 级断行）；JS oracle
//!   `src/air-font/text-layout.mjs` 路径保持不变，仅新增只读 `breakOpportunities` 对拍导出。

#![allow(dead_code)]

use crate::layout::font_advance::FontChain;
use crate::layout::font_run_bridge::{
    build_text_input, line_break_opportunities, FontRunBridgeError, TextRunFontSpec,
    TextTransformMode, WhiteSpaceMode,
};
use crate::layout::grapheme::cluster_boundaries as grapheme_cluster_boundaries;
use crate::v2_layout_driver::V2TextInput;

/// `text-layout-v1` ABI 版本（`air_layout_text_abi_version` 返回值）。
pub const TEXT_LAYOUT_ABI_VERSION: u32 = 1;

/// 禁则区间表选择（`air_layout_text_kinsoku_intervals` 的 `kind`）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KinsokuKind {
    /// 禁止出现在行首的码点区间（FAF1 `prohibitStartIntervals`）。
    ProhibitStart = 0,
    /// 禁止出现在行尾的码点区间（FAF1 `prohibitEndIntervals`）。
    ProhibitEnd = 1,
}

impl KinsokuKind {
    /// 从 ABI `kind` 还原；未知值返回 `None`。
    pub fn from_code(code: u32) -> Option<Self> {
        match code {
            0 => Some(KinsokuKind::ProhibitStart),
            1 => Some(KinsokuKind::ProhibitEnd),
            _ => None,
        }
    }
}

/// UAX #29 扩展字素簇边界（scalar 下标，含 0 与 `text.chars().count()`；空串返回空表）。
pub fn cluster_boundaries(text: &str) -> Vec<u32> {
    let chars: Vec<char> = text.chars().collect();
    grapheme_cluster_boundaries(&chars)
        .into_iter()
        .map(|index| index as u32)
        .collect()
}

/// 序列级软折行机会（scalar 下标升序）：`b` 表示允许在 `chars[b - 1]` 与 `chars[b]`
/// 之间软折行。镜像 JS `src/air-font/text-layout.mjs` `breakOpportunities` /
/// `plan.breakable`；调用方传入**已做 white-space 归一化**的文本（与 JS oracle 的
/// `normalizedText` 一致）。
pub fn break_opportunities(chain: &FontChain, text: &str, preserve_spaces: bool) -> Vec<u32> {
    line_break_opportunities(chain, text, preserve_spaces)
        .into_iter()
        .map(|index| index as u32)
        .collect()
}

/// 主 face 烘焙 FAF1 禁则区间表（升序、互不重叠的闭区间 `(start, end)`）。
/// 空链返回空表；禁则类属文字体系而非字体面，一律读主 face（与 `FontChain` 禁则契约一致）。
pub fn kinsoku_intervals(chain: &FontChain, kind: KinsokuKind) -> Vec<(u32, u32)> {
    let Some(primary) = chain.faces.first() else {
        return Vec::new();
    };
    match kind {
        KinsokuKind::ProhibitStart => primary.asset.prohibit_start_intervals.clone(),
        KinsokuKind::ProhibitEnd => primary.asset.prohibit_end_intervals.clone(),
    }
}

/// 一次文本 run 度量结果（`build_text_input` 的只读视图）。
#[derive(Clone, Debug, PartialEq)]
pub struct MeasuredText {
    /// white-space 归一化后的文本（`advances` 与之逐 scalar 对齐）。
    pub text: String,
    /// 逐 scalar 步进（px，含同面 kern / letter-spacing / word-spacing / tabular-nums）。
    pub advances: Vec<f32>,
    pub ascent: f32,
    pub descent: f32,
    /// CSS `line-height: normal` 的自然行高。
    pub normal_line_height: f32,
    /// 显式 `line-height` 下的行盒上沿（`None` = normal）。
    pub line_ascent: Option<f32>,
    /// 显式 `line-height` 下的行盒高（`None` = normal）。
    pub line_box_height: Option<f32>,
    /// 主 face x-height（FAF1 未置 HAS_XHEIGHT 时 `None`）。
    pub x_height: Option<f32>,
}

impl MeasuredText {
    fn from_input(input: V2TextInput) -> Self {
        Self {
            text: input.text,
            advances: input.advances,
            ascent: input.ascent,
            descent: input.descent,
            normal_line_height: input.normal_line_height,
            line_ascent: input.line_ascent,
            line_box_height: input.line_box_height,
            x_height: input.x_height,
        }
    }
}

/// 文本 run 度量：归一化文本 + 逐 scalar 步进 + 行盒度量（不猜宽；缺字/非法字号返回
/// 结构化 [`FontRunBridgeError`]）。
pub fn measure_text(
    chain: &FontChain,
    raw_text: &str,
    spec: &TextRunFontSpec,
) -> Result<MeasuredText, FontRunBridgeError> {
    build_text_input(chain, raw_text, spec).map(MeasuredText::from_input)
}

/// CSS `white-space` 枚举 code（typed StyleRecord v2 word 80 `WHITE_SPACE`，与 `style.rs`
/// `TYPED_STYLE_WHITE_SPACE_KEYWORDS` 逐 code 对齐）→ [`WhiteSpaceMode`]。
///
/// | code | keyword | mode |
/// | --- | --- | --- |
/// | 0 | （未设置哨兵） | `Normal`（与 `v2_abi::white_space_mode_from_code` 的默认同口径） |
/// | 1 | normal | `Normal` |
/// | 2 | nowrap | `Nowrap` |
/// | 3 | pre | `Pre` |
/// | 4 | pre-wrap | `PreWrap` |
/// | 5 | pre-line | `PreLine` |
/// | 6 | break-spaces | `PreWrap`（桥内无独立模式，保留空格 + 软折行；与 `v2_abi` 同映射） |
///
/// `>= 7` 未知 code 返回 `None`（ABI 层按 `INVALID_RECORD` 拒绝，不做静默回退）。
pub fn white_space_mode_from_style_code(code: u32) -> Option<WhiteSpaceMode> {
    match code {
        0 | 1 => Some(WhiteSpaceMode::Normal),
        2 => Some(WhiteSpaceMode::Nowrap),
        3 => Some(WhiteSpaceMode::Pre),
        4 => Some(WhiteSpaceMode::PreWrap),
        5 => Some(WhiteSpaceMode::PreLine),
        6 => Some(WhiteSpaceMode::PreWrap),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// `text-layout-v1` C ABI（默认关闭 feature，加法导出；默认 34/37 面不变）
// ---------------------------------------------------------------------------

#[cfg(feature = "text-layout-v1")]
pub use abi::*;

#[cfg(feature = "text-layout-v1")]
mod abi {
    use super::*;
    use crate::v2_abi::{
        borrow_arena_bytes, borrow_arena_slice_mut, borrow_arena_struct, ffi_status,
        map_font_run_error, with_wasm_session_ref, V2AbiError, V2_ABI_FONT_ASSET_NONE,
    };

    /// `V2AbiTextLayoutOptions.flags` bit0：应用同面 kern（`apply_kerning`）。
    pub const V2_ABI_TEXT_LAYOUT_OPT_APPLY_KERNING: u32 = 1 << 0;
    /// `flags` bit1：letter-spacing 按 UAX #29 字素簇尾叠加（CSS Text 3 §7.2，
    /// 与 JS `layoutText` 同口径；置位时隐藏零宽格式符也按管线语义处理）。
    pub const V2_ABI_TEXT_LAYOUT_OPT_CLUSTER_LETTER_SPACING: u32 = 1 << 1;
    /// `flags` bit2：`font-variant-numeric: tabular-nums` 等宽化 ASCII 数字步进。
    pub const V2_ABI_TEXT_LAYOUT_OPT_TABULAR_NUMERIC: u32 = 1 << 2;
    /// 已知 `flags` 掩码（其余位 → `V2_ABI_ERR_INVALID_RECORD`）。
    pub const V2_ABI_TEXT_LAYOUT_OPT_KNOWN_MASK: u32 = V2_ABI_TEXT_LAYOUT_OPT_APPLY_KERNING
        | V2_ABI_TEXT_LAYOUT_OPT_CLUSTER_LETTER_SPACING
        | V2_ABI_TEXT_LAYOUT_OPT_TABULAR_NUMERIC;

    /// `air_layout_text_measure` 的输入选项（32 B，`#[repr(C)]`，落在共享 Layout 槽内）。
    #[repr(C)]
    #[derive(Clone, Copy, Debug, PartialEq)]
    pub struct V2AbiTextLayoutOptions {
        /// 请求字号（px，有限且 `> 0`）。
        pub font_size_px: f32,
        /// CSS `letter-spacing`（px，有限）。
        pub letter_spacing_px: f32,
        /// CSS `word-spacing`（px，有限）。
        pub word_spacing_px: f32,
        /// 显式 `line-height`（px，有限且 `> 0`）；NaN = CSS `line-height: normal`。
        pub line_height_px: f32,
        /// typed StyleRecord v2 word 80 `WHITE_SPACE` code（逐 code 对齐
        /// `TYPED_STYLE_WHITE_SPACE_KEYWORDS`）：0 未设置哨兵 → Normal、1 normal、
        /// 2 nowrap、3 pre、4 pre-wrap、5 pre-line、6 break-spaces → PreWrap；
        /// `>= 7` → `INVALID_RECORD`。
        pub white_space: u32,
        /// `TEXT_TRANSFORM` code：v1 仅支持 0（none）；其余 → `FONT_RUN`（UnsupportedFeature）。
        pub text_transform: u32,
        /// `pre` / `pre-wrap` 保留制表符的静态制表位宽度（空格 advance 的倍数；**无哨兵**：
        /// 调用方传 CSS 缺省 8，0 → `INVALID_RECORD`）。
        pub tab_size: u32,
        /// 见 `V2_ABI_TEXT_LAYOUT_OPT_*`。
        pub flags: u32,
    }

    /// `air_layout_text_measure` 的行盒度量输出（32 B，`#[repr(C)]`）。
    /// 可选字段用 NaN 表示缺省（与文本运行描述符的 NaN 约定一致）。
    #[repr(C)]
    #[derive(Clone, Copy, Debug, PartialEq)]
    pub struct V2AbiTextLayoutMetrics {
        pub ascent: f32,
        pub descent: f32,
        pub normal_line_height: f32,
        /// `line-height: normal` 时为 NaN。
        pub line_ascent: f32,
        /// `line-height: normal` 时为 NaN。
        pub line_box_height: f32,
        /// FAF1 未置 HAS_XHEIGHT 时为 NaN。
        pub x_height: f32,
        pub reserved0: u32,
        pub reserved1: u32,
    }

    const _: () = assert!(std::mem::size_of::<V2AbiTextLayoutOptions>() == 32);
    const _: () = assert!(std::mem::size_of::<V2AbiTextLayoutMetrics>() == 32);

    /// `text-layout-v1` ABI 版本（= 1）。
    #[cfg(feature = "text-layout-v1")]
    #[no_mangle]
    pub extern "C" fn air_layout_text_abi_version() -> u32 {
        TEXT_LAYOUT_ABI_VERSION
    }

    /// 严格 UTF-8 解码（arena 借用 → 复制成 `String`，不跨输出写入持有 arena 借用）。
    fn decode_utf8(ptr: *const u8, len: u32, what: &'static str) -> Result<String, V2AbiError> {
        // SAFETY: 调用方保证 arena 切片存活期间不扩容；内部校验空/对齐/上限/槽窗口。
        let bytes = unsafe { borrow_arena_bytes(ptr, len, what)? };
        match std::str::from_utf8(bytes) {
            Ok(text) => Ok(text.to_owned()),
            Err(error) => Err(V2AbiError::InvalidRecord {
                what: "text_utf8",
                value: error.valid_up_to() as u32,
            }),
        }
    }

    /// 校验各输出跨度（`(label, base_addr, byte_len)`）两两不重叠：输出以多个 `&mut`
    /// 切片同时借用共享 Layout 槽，重叠会产生别名 UB；空跨度（len == 0）不参与判定。
    fn ensure_disjoint_spans(spans: &[(&'static str, usize, usize)]) -> Result<(), V2AbiError> {
        for i in 0..spans.len() {
            let (_, a0, alen) = spans[i];
            if alen == 0 {
                continue;
            }
            let a1 = a0.checked_add(alen).ok_or(V2AbiError::InvalidRecord {
                what: "text_layout.overlap",
                value: 0,
            })?;
            for &(_, b0, blen) in &spans[(i + 1)..] {
                if blen == 0 {
                    continue;
                }
                let b1 = b0.checked_add(blen).ok_or(V2AbiError::InvalidRecord {
                    what: "text_layout.overlap",
                    value: 0,
                })?;
                if a0 < b1 && b0 < a1 {
                    return Err(V2AbiError::InvalidRecord {
                        what: "text_layout.overlap",
                        value: 0,
                    });
                }
            }
        }
        Ok(())
    }

    /// 把 `items` 写入调用方输出缓冲：校验输出跨度 → 拷贝 `min(len, out_cap)` 项 →
    /// 写总数到 `*out_count_ptr`。任何校验失败都发生在写入之前（原子）。
    fn write_u32_words(
        out_ptr: *mut u32,
        out_cap: u32,
        out_count_ptr: *mut u32,
        items: &[u32],
    ) -> Result<(), V2AbiError> {
        let total = u32::try_from(items.len()).map_err(|_| V2AbiError::CapacityExceeded {
            what: "text_layout.items",
            requested: items.len(),
            limit: u32::MAX as usize,
        })?;
        let write_count = (out_cap as usize).min(items.len());
        ensure_disjoint_spans(&[
            ("out", out_ptr as usize, write_count * 4),
            ("out_count", out_count_ptr as usize, 4),
        ])?;
        // SAFETY: 调用方保证 arena 不扩容；内部校验空/对齐/上限/槽窗口。
        let out = unsafe { borrow_arena_slice_mut::<u32>(out_ptr, write_count as u32, "text_layout.out")? };
        let count_slot =
            unsafe { borrow_arena_slice_mut::<u32>(out_count_ptr, 1, "text_layout.out_count")? };
        out.copy_from_slice(&items[..write_count]);
        count_slot[0] = total;
        Ok(())
    }

    /// 把 `pairs` 以 `(start, end)` 两个 u32 word 写入调用方输出缓冲：`out_cap` 为 u32 word
    /// 容量（只写 `min(pairs.len(), out_cap / 2)` 对），`*out_count_ptr` = **区间对总数**。
    fn write_u32_pairs(
        out_ptr: *mut u32,
        out_cap: u32,
        out_count_ptr: *mut u32,
        pairs: &[(u32, u32)],
    ) -> Result<(), V2AbiError> {
        let total = u32::try_from(pairs.len()).map_err(|_| V2AbiError::CapacityExceeded {
            what: "text_layout.intervals",
            requested: pairs.len(),
            limit: u32::MAX as usize,
        })?;
        let write_pairs = ((out_cap as usize) / 2).min(pairs.len());
        ensure_disjoint_spans(&[
            ("out", out_ptr as usize, write_pairs * 8),
            ("out_count", out_count_ptr as usize, 4),
        ])?;
        // SAFETY: 调用方保证 arena 不扩容；内部校验空/对齐/上限/槽窗口。
        let out = unsafe {
            borrow_arena_slice_mut::<u32>(out_ptr, (write_pairs * 2) as u32, "text_layout.out")?
        };
        let count_slot =
            unsafe { borrow_arena_slice_mut::<u32>(out_count_ptr, 1, "text_layout.out_count")? };
        for (index, &(start, end)) in pairs[..write_pairs].iter().enumerate() {
            out[index * 2] = start;
            out[index * 2 + 1] = end;
        }
        count_slot[0] = total;
        Ok(())
    }

    /// 解析会话 + 已注册字链：无效句柄 → 32；`u32::MAX` → 22；未注册 → 23。
    fn with_session_chain<R>(
        handle: u32,
        font_asset_id: u32,
        f: impl FnOnce(&FontChain) -> Result<R, V2AbiError>,
    ) -> Result<R, V2AbiError> {
        if handle == 0 {
            return Err(V2AbiError::InvalidHandle);
        }
        let outcome = with_wasm_session_ref(handle, |slot| match slot.session.font_chain(font_asset_id) {
            Some(chain) => f(chain),
            None => Err(if font_asset_id == V2_ABI_FONT_ASSET_NONE {
                V2AbiError::InvalidFontAssetId { font_asset_id }
            } else {
                V2AbiError::FontAssetMissing {
                    font_asset_id,
                    run_id: 0,
                }
            }),
        });
        match outcome {
            Some(result) => result,
            None => Err(V2AbiError::InvalidHandle),
        }
    }

    /// `text-layout-v1`：UTF-8 文本的 UAX #29 扩展字素簇边界（u32 scalar 下标，含 0 与
    /// scalar 总数）。`out_cap` 为 u32 word 容量；成功时 `*out_count_ptr` = 边界总数。
    #[cfg(feature = "text-layout-v1")]
    #[no_mangle]
    pub extern "C" fn air_layout_text_cluster_boundaries(
        text_ptr: *const u8,
        text_len: u32,
        out_ptr: *mut u32,
        out_cap: u32,
        out_count_ptr: *mut u32,
    ) -> u32 {
        ffi_status(|| {
            let text = decode_utf8(text_ptr, text_len, "text_layout.text")?;
            let boundaries = cluster_boundaries(&text);
            write_u32_words(out_ptr, out_cap, out_count_ptr, &boundaries)
        })
    }

    /// `text-layout-v1`：序列级软折行机会（u32 scalar 下标；`preserve_spaces != 0` 为
    /// `pre` / `pre-wrap` 语义）。文本须已 white-space 归一化（与 JS oracle 的
    /// `normalizedText` 一致）。`out_cap` 为 u32 word 容量。
    #[cfg(feature = "text-layout-v1")]
    #[no_mangle]
    pub extern "C" fn air_layout_text_break_opportunities(
        handle: u32,
        font_asset_id: u32,
        text_ptr: *const u8,
        text_len: u32,
        preserve_spaces: u32,
        out_ptr: *mut u32,
        out_cap: u32,
        out_count_ptr: *mut u32,
    ) -> u32 {
        ffi_status(|| {
            if preserve_spaces > 1 {
                return Err(V2AbiError::InvalidRecord {
                    what: "text_layout.preserve_spaces",
                    value: preserve_spaces,
                });
            }
            let text = decode_utf8(text_ptr, text_len, "text_layout.text")?;
            let opportunities = with_session_chain(handle, font_asset_id, |chain| {
                Ok(break_opportunities(chain, &text, preserve_spaces != 0))
            })?;
            write_u32_words(out_ptr, out_cap, out_count_ptr, &opportunities)
        })
    }

    /// `text-layout-v1`：主 face 烘焙 FAF1 禁则区间表。`kind` 0 = prohibit-start /
    /// 1 = prohibit-end（其余 → `INVALID_RECORD`）。每区间写 2 个 u32 word
    /// `(start, end)`，`out_cap` 为 u32 word 容量；`*out_count_ptr` = 区间总数。
    #[cfg(feature = "text-layout-v1")]
    #[no_mangle]
    pub extern "C" fn air_layout_text_kinsoku_intervals(
        handle: u32,
        font_asset_id: u32,
        kind: u32,
        out_ptr: *mut u32,
        out_cap: u32,
        out_count_ptr: *mut u32,
    ) -> u32 {
        ffi_status(|| {
            let kind = KinsokuKind::from_code(kind).ok_or(V2AbiError::InvalidRecord {
                what: "text_layout.kinsoku_kind",
                value: kind,
            })?;
            let intervals = with_session_chain(handle, font_asset_id, |chain| {
                Ok(kinsoku_intervals(chain, kind))
            })?;
            write_u32_pairs(out_ptr, out_cap, out_count_ptr, &intervals)
        })
    }

    /// `text-layout-v1`：文本 run 度量（归一化文本逐 scalar 步进 + 行盒度量）。
    ///
    /// - `options_ptr` → [`V2AbiTextLayoutOptions`]（32 B，arena 内）；
    /// - `out_advances_ptr` / `out_advances_cap`：f32 word 容量（`out_cap == 0` + 空指针 =
    ///   只查询 scalar 总数）；`*out_count_ptr` = 归一化后 scalar 总数；
    /// - `out_metrics_ptr` → [`V2AbiTextLayoutMetrics`]（32 B，arena 内；空指针 = 不写度量）。
    ///
    /// 失败原子：任何校验或度量错误都不写任何输出。缺字/非法字号等映射到既有
    /// `V2_ABI_ERR_FONT_ADVANCE`（25）/ `EMPTY_FONT_CHAIN`（26）/ `FONT_RUN`（39）等码。
    #[cfg(feature = "text-layout-v1")]
    #[no_mangle]
    #[allow(clippy::too_many_arguments)]
    pub extern "C" fn air_layout_text_measure(
        handle: u32,
        font_asset_id: u32,
        text_ptr: *const u8,
        text_len: u32,
        options_ptr: *const V2AbiTextLayoutOptions,
        out_advances_ptr: *mut f32,
        out_advances_cap: u32,
        out_count_ptr: *mut u32,
        out_metrics_ptr: *mut V2AbiTextLayoutMetrics,
    ) -> u32 {
        ffi_status(|| {
            let options = borrow_arena_struct::<V2AbiTextLayoutOptions>(options_ptr, "text_layout.options")?;
            if options.flags & !V2_ABI_TEXT_LAYOUT_OPT_KNOWN_MASK != 0 {
                return Err(V2AbiError::InvalidRecord {
                    what: "text_layout.flags",
                    value: options.flags,
                });
            }
            if options.text_transform != 0 {
                return Err(V2AbiError::FontRun {
                    run_id: 0,
                    source: FontRunBridgeError::UnsupportedFeature {
                        feature: "text-transform",
                    },
                });
            }
            let white_space = white_space_mode_from_style_code(options.white_space).ok_or(
                V2AbiError::InvalidRecord {
                    what: "text_layout.white_space",
                    value: options.white_space,
                },
            )?;
            if options.tab_size == 0 {
                return Err(V2AbiError::InvalidRecord {
                    what: "text_layout.tab_size",
                    value: 0,
                });
            }
            let text = decode_utf8(text_ptr, text_len, "text_layout.text")?;
            let mut spec = TextRunFontSpec::new(options.font_size_px);
            spec.letter_spacing_px = options.letter_spacing_px;
            spec.word_spacing_px = options.word_spacing_px;
            spec.line_height_px = if options.line_height_px.is_nan() {
                None
            } else {
                Some(options.line_height_px)
            };
            spec.white_space = white_space;
            spec.text_transform = TextTransformMode::None;
            spec.tab_size = options.tab_size;
            spec.apply_kerning = options.flags & V2_ABI_TEXT_LAYOUT_OPT_APPLY_KERNING != 0;
            #[cfg(feature = "abi-v2")]
            {
                spec.cluster_letter_spacing =
                    options.flags & V2_ABI_TEXT_LAYOUT_OPT_CLUSTER_LETTER_SPACING != 0;
                spec.tabular_numeric =
                    options.flags & V2_ABI_TEXT_LAYOUT_OPT_TABULAR_NUMERIC != 0;
            }
            let measured = with_session_chain(handle, font_asset_id, |chain| {
                measure_text(chain, &text, &spec).map_err(|error| map_font_run_error(0, error))
            })?;
            let total = u32::try_from(measured.advances.len()).map_err(|_| {
                V2AbiError::CapacityExceeded {
                    what: "text_layout.advances",
                    requested: measured.advances.len(),
                    limit: u32::MAX as usize,
                }
            })?;
            let write_count = (out_advances_cap as usize).min(measured.advances.len());
            ensure_disjoint_spans(&[
                ("advances", out_advances_ptr as usize, write_count * 4),
                ("out_count", out_count_ptr as usize, 4),
                (
                    "metrics",
                    out_metrics_ptr as usize,
                    if out_metrics_ptr.is_null() { 0 } else { 32 },
                ),
            ])?;
            // SAFETY: 调用方保证 arena 不扩容；内部校验空/对齐/上限/槽窗口。
            let advances_out = unsafe {
                borrow_arena_slice_mut::<f32>(
                    out_advances_ptr,
                    write_count as u32,
                    "text_layout.advances",
                )?
            };
            let count_slot =
                unsafe { borrow_arena_slice_mut::<u32>(out_count_ptr, 1, "text_layout.out_count")? };
            let metrics_out = if out_metrics_ptr.is_null() {
                None
            } else {
                Some(unsafe {
                    borrow_arena_slice_mut::<V2AbiTextLayoutMetrics>(
                        out_metrics_ptr,
                        1,
                        "text_layout.metrics",
                    )?
                })
            };
            advances_out.copy_from_slice(&measured.advances[..write_count]);
            count_slot[0] = total;
            if let Some(metrics) = metrics_out {
                metrics[0] = V2AbiTextLayoutMetrics {
                    ascent: measured.ascent,
                    descent: measured.descent,
                    normal_line_height: measured.normal_line_height,
                    line_ascent: measured.line_ascent.unwrap_or(f32::NAN),
                    line_box_height: measured.line_box_height.unwrap_or(f32::NAN),
                    x_height: measured.x_height.unwrap_or(f32::NAN),
                    reserved0: 0,
                    reserved1: 0,
                };
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layout::font_advance::FontChainEntry;
    use crate::style::font_asset::decode_font_asset;
    use serde_json::Value;

    const FONT_FIXTURE: &[u8] = include_bytes!("../tests/fixtures/text_layout_v1_font.faf1");
    const CORPUS_JSON: &str = include_str!("../tests/fixtures/text_layout_v1_parity_corpus.json");

    fn fixture_chain() -> FontChain {
        let asset = decode_font_asset(FONT_FIXTURE).expect("text-layout-v1 FAF1 fixture decodes");
        FontChain::new(vec![FontChainEntry::new(asset, 1)])
    }

    fn corpus() -> Value {
        serde_json::from_str(CORPUS_JSON).expect("text-layout-v1 parity corpus JSON parses")
    }

    fn u32_list(value: &Value) -> Vec<u32> {
        value
            .as_array()
            .expect("u32 array")
            .iter()
            .map(|entry| u32::try_from(entry.as_u64().expect("u64 entry")).expect("fits u32"))
            .collect()
    }

    #[test]
    fn m389_white_space_style_code_matches_style_record_word80() {
        // typed StyleRecord v2 word 80 WHITE_SPACE enum (style.rs
        // TYPED_STYLE_WHITE_SPACE_KEYWORDS): 0 unset sentinel -> Normal, then 1..6.
        assert_eq!(white_space_mode_from_style_code(0), Some(WhiteSpaceMode::Normal));
        assert_eq!(white_space_mode_from_style_code(1), Some(WhiteSpaceMode::Normal));
        assert_eq!(white_space_mode_from_style_code(2), Some(WhiteSpaceMode::Nowrap));
        assert_eq!(white_space_mode_from_style_code(3), Some(WhiteSpaceMode::Pre));
        assert_eq!(white_space_mode_from_style_code(4), Some(WhiteSpaceMode::PreWrap));
        assert_eq!(white_space_mode_from_style_code(5), Some(WhiteSpaceMode::PreLine));
        assert_eq!(white_space_mode_from_style_code(6), Some(WhiteSpaceMode::PreWrap));
        assert_eq!(white_space_mode_from_style_code(7), None);
        assert_eq!(white_space_mode_from_style_code(u32::MAX), None);
    }

    #[test]
    fn m389_fixture_corpus_header_and_font_shape() {
        let corpus = corpus();
        assert_eq!(corpus["format"], "text-layout-v1-parity/1");
        assert_eq!(corpus["fontFixture"], "text_layout_v1_font.faf1");
        assert_eq!(corpus["fontSizePx"], 16);
        assert_eq!(corpus["lineHeightPx"], 17);
        let chain = fixture_chain();
        assert_eq!(chain.faces.len(), 1);
        assert!(chain.faces[0].asset.prohibit_start_intervals.len() > 40);
        assert_eq!(chain.faces[0].asset.prohibit_end_intervals.len(), 19);
    }

    #[test]
    fn m389_kinsoku_intervals_match_js_oracle() {
        let corpus = corpus();
        let chain = fixture_chain();
        for (kind, key) in [
            (KinsokuKind::ProhibitStart, "start"),
            (KinsokuKind::ProhibitEnd, "end"),
        ] {
            let expected: Vec<(u32, u32)> = corpus["kinsoku"][key]
                .as_array()
                .expect("kinsoku interval array")
                .iter()
                .map(|pair| {
                    let pair = pair.as_array().expect("interval pair");
                    (
                        u32::try_from(pair[0].as_u64().unwrap()).unwrap(),
                        u32::try_from(pair[1].as_u64().unwrap()).unwrap(),
                    )
                })
                .collect();
            let actual = kinsoku_intervals(&chain, kind);
            assert_eq!(actual, expected, "kinsoku {key} intervals");
        }
        // 空链：无主 face → 空表（不 panic）。
        let empty = FontChain::new(Vec::new());
        assert!(kinsoku_intervals(&empty, KinsokuKind::ProhibitStart).is_empty());
        assert!(kinsoku_intervals(&empty, KinsokuKind::ProhibitEnd).is_empty());
    }

    #[test]
    fn m389_grapheme_clusters_match_js_oracle() {
        let corpus = corpus();
        let cases = corpus["graphemeCases"].as_array().expect("graphemeCases");
        assert!(cases.len() >= 12);
        for case in cases {
            let text = case["text"].as_str().expect("text");
            let expected = u32_list(&case["boundaries"]);
            assert_eq!(cluster_boundaries(text), expected, "grapheme case {text:?}");
        }
        assert!(cluster_boundaries("").is_empty());
    }

    #[test]
    fn m389_break_opportunities_match_js_oracle() {
        let corpus = corpus();
        let chain = fixture_chain();
        let cases = corpus["breakCases"].as_array().expect("breakCases");
        assert!(cases.len() >= 40);
        for case in cases {
            let name = case["name"].as_str().expect("name");
            let normalized = case["normalizedText"].as_str().expect("normalizedText");
            let preserve = case["preserveSpaces"].as_bool().expect("preserveSpaces");
            let expected = u32_list(&case["opportunities"]);
            let actual = break_opportunities(&chain, normalized, preserve);
            assert_eq!(actual, expected, "break case {name} ({normalized:?})");
        }
        // 空文本 / 单字符：无机会。
        assert!(break_opportunities(&chain, "", false).is_empty());
        assert!(break_opportunities(&chain, "a", false).is_empty());
    }

    #[cfg(feature = "abi-v2")]
    fn measure_spec(input: &Value) -> TextRunFontSpec {
        let white_space = match input["whiteSpace"].as_str().expect("whiteSpace") {
            "normal" => WhiteSpaceMode::Normal,
            "nowrap" => WhiteSpaceMode::Nowrap,
            "pre" => WhiteSpaceMode::Pre,
            "pre-wrap" => WhiteSpaceMode::PreWrap,
            "pre-line" => WhiteSpaceMode::PreLine,
            other => panic!("unknown whiteSpace {other}"),
        };
        let mut spec = TextRunFontSpec::new(16.0);
        spec.letter_spacing_px = input["letterSpacing"].as_f64().expect("letterSpacing") as f32;
        spec.word_spacing_px = input["wordSpacing"].as_f64().expect("wordSpacing") as f32;
        spec.line_height_px = Some(17.0);
        spec.white_space = white_space;
        spec.apply_kerning = true;
        spec.cluster_letter_spacing = true;
        spec.tabular_numeric = input["tabularNumeric"].as_bool().expect("tabularNumeric");
        spec
    }

    #[cfg(feature = "abi-v2")]
    #[test]
    fn m389_measure_advances_match_js_oracle() {
        let corpus = corpus();
        let chain = fixture_chain();
        let cases = corpus["measureCases"].as_array().expect("measureCases");
        assert!(cases.len() >= 12);
        for case in cases {
            let name = case["name"].as_str().expect("name");
            let input = &case["input"];
            let text = input["text"].as_str().expect("text");
            let spec = measure_spec(input);
            let measured = measure_text(&chain, text, &spec).expect("measure succeeds");
            let expected = &case["expected"];
            assert_eq!(measured.text, expected["text"].as_str().expect("expected.text"), "measure case {name}: normalized text");
            let expected_advances: Vec<f32> = expected["advances"]
                .as_array()
                .expect("expected.advances")
                .iter()
                .map(|value| value.as_f64().expect("f64 advance") as f32)
                .collect();
            assert_eq!(measured.advances.len(), expected_advances.len(), "measure case {name}: advance count");
            for (index, (actual, wanted)) in measured.advances.iter().zip(expected_advances.iter()).enumerate() {
                assert!(
                    (actual - wanted).abs() <= 1e-4,
                    "measure case {name}: advance[{index}] actual {actual} expected {wanted}"
                );
            }
            let close = |actual: f32, key: &str| {
                let wanted = expected[key].as_f64().expect(key) as f32;
                assert!(
                    (actual - wanted).abs() <= 1e-4,
                    "measure case {name}: {key} actual {actual} expected {wanted}"
                );
            };
            close(measured.ascent, "ascent");
            close(measured.descent, "descent");
            close(measured.normal_line_height, "normalLineHeight");
            close(measured.line_ascent.expect("line_ascent"), "lineAscent");
            close(measured.line_box_height.expect("line_box_height"), "lineBoxHeight");
            assert_eq!(measured.x_height, Some(7.0), "measure case {name}: x_height");
        }
    }

    #[cfg(feature = "abi-v2")]
    #[test]
    fn m389_measure_reports_missing_glyph_and_zero_font_size() {
        let chain = fixture_chain();
        let mut spec = TextRunFontSpec::new(16.0);
        spec.cluster_letter_spacing = true;
        // U+2603 SNOWMAN is not in the fixture cmap.
        let error = measure_text(&chain, "a\u{2603}", &spec).expect_err("missing glyph");
        assert!(matches!(
            error,
            FontRunBridgeError::MissingGlyph { code_point: 0x2603, char_index: 1 }
        ));
        let zero = TextRunFontSpec::new(0.0);
        let error = measure_text(&chain, "a", &zero).expect_err("zero font size");
        assert_eq!(error, FontRunBridgeError::ZeroFontSize);
    }
}
