// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
//! 请求与结果的数据形状。缺字段就报错，宁可炸也不要静默用默认值把差异藏起来。

use serde::{Deserialize, Deserializer, Serialize};

#[path = "paint_order.rs"]
pub(crate) mod paint_order;

/// M1217: single-table colspan/rowspan cap. Grid/table code allocates
/// occupancy grids of `row_span x col_span` cells, so an uncapped span
/// from untrusted JSON (or the binary ABI) would force a multi-GiB
/// allocation instead of a clean error. 1024 is far above real tables.
pub const MAX_TABLE_SPAN: usize = 1024;
/// M1217: viewport dimension ceiling. `1e30` is finite but overflows
/// downstream layout arithmetic (Inf/NaN boxes); reject at parse time.
pub const MAX_VIEWPORT_DIMENSION: f32 = 100_000.0;
/// M1217: cap on `InlineEntry.text_offset`. It is added to per-char
/// indices (`offset + index`) in inline/flex layout; a forged
/// near-`usize::MAX` value would overflow those additions.
pub const MAX_TEXT_OFFSET: usize = 1 << 20;

/// M1217: finite, positive, bounded viewport dimension.
pub fn is_valid_viewport_dimension(v: f32) -> bool {
    v.is_finite() && v > 0.0 && v <= MAX_VIEWPORT_DIMENSION
}

/// M1217: clamp a span used for allocation into `[1, MAX_TABLE_SPAN]`.
pub fn bounded_table_span(v: usize) -> usize {
    v.clamp(1, MAX_TABLE_SPAN)
}

/// M1217: intrinsic pair is only valid finite and non-negative.
pub fn is_valid_intrinsic_pair(w: f32, h: f32) -> bool {
    w.is_finite() && h.is_finite() && w >= 0.0 && h >= 0.0
}

/// M1217: map a raw intrinsic pair to `Some` only when valid.
pub fn sanitized_intrinsic_pair(w: f32, h: f32) -> Option<[f32; 2]> {
    if is_valid_intrinsic_pair(w, h) { Some([w, h]) } else { None }
}

fn de_finite_f32<'de, D>(d: D) -> Result<f32, D::Error>
where
    D: Deserializer<'de>,
{
    let v = f32::deserialize(d)?;
    if v.is_finite() {
        Ok(v)
    } else {
        Err(serde::de::Error::custom("non-finite metric value"))
    }
}

fn de_finite_opt_f32<'de, D>(d: D) -> Result<Option<f32>, D::Error>
where
    D: Deserializer<'de>,
{
    let v = Option::<f32>::deserialize(d)?;
    match v {
        Some(x) if !x.is_finite() => Err(serde::de::Error::custom("non-finite metric value")),
        other => Ok(other),
    }
}

fn is_zero_f32(value: &f32) -> bool {
    *value == 0.0
}

fn de_finite_vec_f32<'de, D>(d: D) -> Result<Option<Vec<f32>>, D::Error>
where
    D: Deserializer<'de>,
{
    let v = Option::<Vec<f32>>::deserialize(d)?;
    if let Some(list) = &v {
        if list.iter().any(|x| !x.is_finite()) {
            return Err(serde::de::Error::custom("non-finite advance value"));
        }
    }
    Ok(v)
}

fn de_bounded_text_offset<'de, D>(d: D) -> Result<Option<usize>, D::Error>
where
    D: Deserializer<'de>,
{
    let v = Option::<usize>::deserialize(d)?;
    if v.map_or(false, |x| x > MAX_TEXT_OFFSET) {
        return Err(serde::de::Error::custom("textOffset exceeds maximum"));
    }
    Ok(v)
}

fn de_bounded_span<'de, D>(d: D) -> Result<usize, D::Error>
where
    D: Deserializer<'de>,
{
    // Missing span defaults to 1 via `default` + `one_span` on the field;
    // a present 0 also means 1 (HTML colspan=0 is invalid and browsers
    // treat it as 1 for table cells); anything above the cap is an error.
    let v = usize::deserialize(d)?;
    if v > MAX_TABLE_SPAN {
        return Err(serde::de::Error::custom("table span exceeds maximum"));
    }
    Ok(if v == 0 { 1 } else { v })
}

fn de_valid_viewport_dim<'de, D>(d: D) -> Result<f32, D::Error>
where
    D: Deserializer<'de>,
{
    let v = f32::deserialize(d)?;
    if is_valid_viewport_dimension(v) {
        Ok(v)
    } else {
        Err(serde::de::Error::custom("invalid viewport dimension"))
    }
}

fn de_sanitized_intrinsic<'de, D>(d: D) -> Result<Option<[f32; 2]>, D::Error>
where
    D: Deserializer<'de>,
{
    let v = Option::<[f32; 2]>::deserialize(d)?;
    // Invalid intrinsic sizes are dropped (auto-sized), not an error:
    // a negative canvas width attribute must not fail the whole layout.
    Ok(v.and_then(|[w, h]| sanitized_intrinsic_pair(w, h)))
}

#[derive(Debug, Clone, Deserialize)]
pub struct Viewport {
    #[serde(deserialize_with = "de_valid_viewport_dim")]
    pub width: f32,
    #[serde(deserialize_with = "de_valid_viewport_dim")]
    pub height: f32,
}

/// 平台度量：内核不碰字体，文本宽度与 normal 行高只能由外面给。
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct TextMetrics {
    #[serde(deserialize_with = "de_finite_f32")]
    pub width: f32,
    #[serde(default, deserialize_with = "de_finite_f32")]
    pub ascent: f32,
    #[serde(default, deserialize_with = "de_finite_f32")]
    pub descent: f32,
    #[serde(default, deserialize_with = "de_finite_opt_f32", rename = "normalLineHeight")]
    pub normal_line_height: Option<f32>,
    /// x 的高度：vertical-align: middle 的偏移要按它算。
    #[serde(default, deserialize_with = "de_finite_f32", rename = "xHeight")]
    pub x_height: f32,
    /// 这段文本在布局里的行盒上沿（DOM 探针量，CJK 回退字体按回退字体算）。
    #[serde(default, deserialize_with = "de_finite_f32", rename = "strutAscent")]
    pub strut_ascent: f32,
    /// 按**实际 line-height** 量出来的行盒上沿与盒高：半行距由平台算，内核不再拟合。
    #[serde(default, deserialize_with = "de_finite_f32", rename = "lineAscent")]
    pub line_ascent: f32,
    #[serde(default, deserialize_with = "de_finite_f32", rename = "lineBoxHeight")]
    pub line_box_height: f32,
}

/// 行内内容序列：文本段带平台度量，元素段用 path 指回节点。
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum InlineEntry {
    Text {
        #[serde(deserialize_with = "de_finite_f32")]
        width: f32,
        #[serde(default, deserialize_with = "de_finite_f32")]
        ascent: f32,
        #[serde(default, deserialize_with = "de_finite_f32")]
        descent: f32,
        /// 平台量出的 normal 行高（含 line gap）；行盒高度以它为准。
        #[serde(default, deserialize_with = "de_finite_opt_f32", rename = "normalLineHeight")]
        normal_line_height: Option<f32>,
        /// 裁掉首尾空白后的宽度：flex 的匿名 item 用这个，行内流用 width。
        #[serde(default, deserialize_with = "de_finite_opt_f32", rename = "trimWidth")]
        trim_width: Option<f32>,
        /// 行盒上沿（DOM 探针）：只给 flex 容器基线用，不参与交叉尺寸。
        #[serde(default, deserialize_with = "de_finite_f32", rename = "strutAscent")]
        strut_ascent: f32,
        /// 这段的原文：断行按字符切，回填行盒也按字符偏移切。
        #[serde(default)]
        text: Option<String>,
        /// 这段在 node.text 里的起点（node.text 是各文本段按顺序拼起来的）。
        #[serde(default, deserialize_with = "de_bounded_text_offset", rename = "textOffset")]
        text_offset: Option<usize>,
        /// 逐字符步进（按字符边界切，与 Array.from(text) 对齐）：断行只用它，内核不碰字体。
        #[serde(default, deserialize_with = "de_finite_vec_f32")]
        advances: Option<Vec<f32>>,
        /// Provider-measured hyphen advance (px, U+002D metric at the run's font
        /// size) used for the U+00AD soft-hyphen line-end replacement. `None`
        /// fails safe: U+00AD stays a hidden zero-width placeholder on every line.
        #[serde(default, deserialize_with = "de_finite_opt_f32", rename = "softHyphenAdvance")]
        soft_hyphen_advance: Option<f32>,
        /// 按实际 line-height 量的行盒上沿与盒高（有它就直用，不再拟合半行距）。
        #[serde(default, deserialize_with = "de_finite_f32", rename = "lineAscent")]
        line_ascent: f32,
        #[serde(default, deserialize_with = "de_finite_f32", rename = "lineBoxHeight")]
        line_box_height: f32,
        /// 只占位、不产出行盒的生成内容（::before / ::after 的文字）：
        /// 内核不建伪元素盒，但它在父级行内流里占的宽度必须算上，
        /// 否则父级自己的文字会整体左移（pseudo-content 的 12 vs 34.25）。
        #[serde(default, rename = "advanceOnly")]
        advance_only: bool,
        /// 这段文本的**字体自然行高**（按这段文字量，CJK 回退字体才对）：
        /// 半行距 = (line-height − 它) / 2，所以它必须按真实文本量，不能拿 "Hg" 顶替。
        #[serde(default, deserialize_with = "de_finite_opt_f32", rename = "naturalLineHeight")]
        natural_line_height: Option<f32>,
        /// ::first-line 样式下的同一段文本度量；只作用于所在块的第一行。
        #[serde(default, rename = "firstLine")]
        first_line: Option<FirstLineText>,
    },
    Element { path: String },
}

/// ::first-line 下的文本度量（宽度、逐字符步进、行盒上下沿）。
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct FirstLineText {
    #[serde(default, deserialize_with = "de_finite_f32")]
    pub width: f32,
    #[serde(default, deserialize_with = "de_finite_f32")]
    pub ascent: f32,
    #[serde(default, deserialize_with = "de_finite_f32")]
    pub descent: f32,
    #[serde(default, deserialize_with = "de_finite_opt_f32", rename = "normalLineHeight")]
    pub normal_line_height: Option<f32>,
    #[serde(default, deserialize_with = "de_finite_opt_f32", rename = "trimWidth")]
    pub trim_width: Option<f32>,
    #[serde(default, deserialize_with = "de_finite_f32", rename = "strutAscent")]
    pub strut_ascent: f32,
    #[serde(default, deserialize_with = "de_finite_opt_f32", rename = "naturalLineHeight")]
    pub natural_line_height: Option<f32>,
    #[serde(default, deserialize_with = "de_finite_f32", rename = "lineAscent")]
    pub line_ascent: f32,
    #[serde(default, deserialize_with = "de_finite_f32", rename = "lineBoxHeight")]
    pub line_box_height: f32,
    #[serde(default, deserialize_with = "de_finite_vec_f32")]
    pub advances: Option<Vec<f32>>,
}

/// 节点的 ::first-line 样式与字体度量：首行行盒的 strut 取它。
#[derive(Debug, Clone, Deserialize)]
pub struct FirstLineNode {
    #[serde(default)]
    pub style: serde_json::Value,
    #[serde(default, rename = "fontMetrics")]
    pub font_metrics: Option<FontMetrics>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Node {
    pub path: String,
    #[serde(default)]
    pub parent: Option<String>,
    #[serde(default)]
    pub tag: String,
    #[serde(default)]
    pub text: String,
    /// 计算样式的原始字符串（"12px" / "auto" / "50%"），由内核自己解析。
    #[serde(default)]
    pub style: serde_json::Value,
    /// 平台量出来的文本宽度/上下沿（只有带文本的节点才有）。
    #[serde(default, rename = "textMetrics")]
    pub text_metrics: Option<TextMetrics>,
    /// 直接子内容的顺序（文本段与元素混排）：行内流按这个顺序排。
    #[serde(default)]
    pub inline: Option<Vec<InlineEntry>>,
    /// 节点字体的度量（每个节点都有）：strut 行盒与半行距都用它。
    #[serde(default, rename = "fontMetrics")]
    pub font_metrics: Option<FontMetrics>,
    /// ::first-line 的样式与字体度量（没有首行规则时为 None）。
    #[serde(default, rename = "firstLine")]
    pub first_line: Option<FirstLineNode>,
    /// replaced 元素的固有尺寸（canvas 的 width/height 属性、img 的 natural 尺寸）：
    /// CSS 没给尺寸时它就是内容盒尺寸，只给一个轴时按宽高比缩放另一个轴。
    #[serde(default, deserialize_with = "de_sanitized_intrinsic")]
    pub intrinsic: Option<[f32; 2]>,
    /// 表格跨格（HTML colspan/rowspan）：table_layout 的网格放置要用。
    #[serde(default = "one_span", deserialize_with = "de_bounded_span", rename = "colSpan")]
    pub col_span: usize,
    #[serde(default = "one_span", deserialize_with = "de_bounded_span", rename = "rowSpan")]
    pub row_span: usize,
    /// 元素兄弟间的顺序（文本节点不算）：持久 session 按它重建兄弟序。
    #[serde(default, rename = "orderIndex")]
    pub order_index: usize,
    /// 该元素的 transform 非 none：它建立包含块，fixed 后代相对它的 padding box 定位。
    #[serde(default, rename = "transformContainingBlock")]
    pub transform_containing_block: bool,
}

fn one_span() -> usize {
    1
}

/// 字体度量（与文本无关）：无文本容器的 strut 行盒要用它。
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct FontMetrics {
    #[serde(default, deserialize_with = "de_finite_f32")]
    pub ascent: f32,
    #[serde(default, deserialize_with = "de_finite_f32")]
    pub descent: f32,
    /// 行盒上沿（DOM 探针量，CJK 回退字体按回退字体算）。
    #[serde(default, deserialize_with = "de_finite_f32", rename = "strutAscent")]
    pub strut_ascent: f32,
    #[serde(default, deserialize_with = "de_finite_opt_f32", rename = "normalLineHeight")]
    pub normal_line_height: Option<f32>,
    /// 按实际 line-height 量的 strut 上沿与盒高：容器的行盒直接用它。
    #[serde(default, deserialize_with = "de_finite_f32", rename = "lineAscent")]
    pub line_ascent: f32,
    #[serde(default, deserialize_with = "de_finite_f32", rename = "lineBoxHeight")]
    pub line_box_height: f32,
    /// line-height:normal 的 strut 取主字体（不是 CJK 回退字体）的自然行高与上沿。
    #[serde(default, deserialize_with = "de_finite_opt_f32", rename = "primaryNormalLineHeight")]
    pub primary_normal_line_height: Option<f32>,
    #[serde(default, deserialize_with = "de_finite_opt_f32", rename = "primaryLineAscent")]
    pub primary_line_ascent: Option<f32>,
}

#[derive(Debug, Deserialize)]
pub struct Request {
    pub viewport: Viewport,
    pub nodes: Vec<Node>,
}

/// 一行文字：字符区间 + 落点与基线（字符偏移相对 node.text）。
#[derive(Debug, Clone, Default, Serialize)]
pub struct LineBox {
    pub start: usize,
    pub end: usize,
    pub x: f32,
    pub width: f32,
    pub baseline: f32,
    /// Soft-hyphen (U+00AD) line-end hyphen advance (px) when this line ended at
    /// a soft wrap whose last non-space unit is a soft hyphen and the provider
    /// measured U+002D. `width` already includes this advance. `None` = no
    /// rendered hyphen (soft hyphen stays hidden zero-width).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub soft_hyphen: Option<f32>,
    /// CSS Text 3 §7.3 `text-align: justify` per-space expansion distributed on
    /// this line (0 = not justified). `width` already includes
    /// `justify_count * justify_extra`.
    #[serde(default, skip_serializing_if = "is_zero_f32")]
    pub justify_extra: f32,
}

#[derive(Debug, Clone, Serialize)]
pub struct Box0 {
    pub path: String,
    /// border box [x, y, w, h]
    pub rect: [f32; 4],
    /// content box [x, y, w, h]
    pub content: [f32; 4],
    /// 这个节点自己排出来的文字行（没有文字就不发，省得结果变胖）。
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub lines: Vec<LineBox>,
}

#[derive(Debug, Serialize)]
pub struct Response {
    pub version: u32,
    pub engine: String,
    pub nodes: Vec<Box0>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn m1217_viewport_dimension_bounds() {
        assert!(is_valid_viewport_dimension(1.0));
        assert!(is_valid_viewport_dimension(100_000.0));
        assert!(!is_valid_viewport_dimension(0.0));
        assert!(!is_valid_viewport_dimension(-1.0));
        assert!(!is_valid_viewport_dimension(f32::NAN));
        assert!(!is_valid_viewport_dimension(f32::INFINITY));
        assert!(!is_valid_viewport_dimension(1e30));
    }

    #[test]
    fn m1217_bounded_table_span_clamps() {
        assert_eq!(bounded_table_span(0), 1);
        assert_eq!(bounded_table_span(1), 1);
        assert_eq!(bounded_table_span(5), 5);
        assert_eq!(bounded_table_span(MAX_TABLE_SPAN), MAX_TABLE_SPAN);
        assert_eq!(bounded_table_span(usize::MAX), MAX_TABLE_SPAN);
    }

    #[test]
    fn m1217_intrinsic_pair_validation() {
        assert!(is_valid_intrinsic_pair(0.0, 0.0));
        assert!(is_valid_intrinsic_pair(300.0, 150.0));
        assert!(!is_valid_intrinsic_pair(-1.0, 10.0));
        assert!(!is_valid_intrinsic_pair(10.0, -0.5));
        assert!(!is_valid_intrinsic_pair(f32::NAN, 10.0));
        assert!(!is_valid_intrinsic_pair(10.0, f32::INFINITY));
        assert_eq!(sanitized_intrinsic_pair(300.0, 150.0), Some([300.0, 150.0]));
        assert_eq!(sanitized_intrinsic_pair(-1.0, 10.0), None);
        assert_eq!(sanitized_intrinsic_pair(f32::NAN, 1.0), None);
    }

    #[test]
    fn m1217_request_json_rejects_nonfinite_viewport_and_metrics() {
        // 1e999 parses to Infinity in JSON number handling.
        let bad_vp = r#"{"viewport":{"width":1e999,"height":100},"nodes":[]}"#;
        assert!(serde_json::from_str::<Request>(bad_vp).is_err(), "Inf viewport must be rejected");
        let zero_vp = r#"{"viewport":{"width":0,"height":100},"nodes":[]}"#;
        assert!(serde_json::from_str::<Request>(zero_vp).is_err(), "zero viewport must be rejected");
        let huge_vp = r#"{"viewport":{"width":1000000,"height":100},"nodes":[]}"#;
        assert!(serde_json::from_str::<Request>(huge_vp).is_err(), "oversize viewport must be rejected");

        let bad_tm = r#"{"width":10,"ascent":1e999}"#;
        assert!(serde_json::from_str::<TextMetrics>(bad_tm).is_err(), "Inf ascent must be rejected");
        let bad_adv = r#"{"type":"text","width":10,"advances":[1e999]}"#;
        assert!(serde_json::from_str::<InlineEntry>(bad_adv).is_err(), "Inf advance must be rejected");
        let bad_off = r#"{"type":"text","width":10,"textOffset":999999999}"#;
        assert!(serde_json::from_str::<InlineEntry>(bad_off).is_err(), "huge textOffset must be rejected");
    }

    #[test]
    fn m1217_node_json_span_and_intrinsic_rules() {
        let huge = r#"{"path":"n1","colSpan":999999}"#;
        assert!(serde_json::from_str::<Node>(huge).is_err(), "colSpan above cap must be rejected");
        let zero = serde_json::from_str::<Node>(r#"{"path":"n1","colSpan":0,"rowSpan":0}"#).unwrap();
        assert_eq!((zero.col_span, zero.row_span), (1, 1), "span 0 normalizes to 1");
        let neg_intr = serde_json::from_str::<Node>(r#"{"path":"n1","intrinsic":[-5,10]}"#).unwrap();
        assert_eq!(neg_intr.intrinsic, None, "negative intrinsic is dropped, not kept");
        let ok_intr = serde_json::from_str::<Node>(r#"{"path":"n1","intrinsic":[300,150]}"#).unwrap();
        assert_eq!(ok_intr.intrinsic, Some([300.0, 150.0]));
        let ok = serde_json::from_str::<Request>(
            r#"{"viewport":{"width":800,"height":600},"nodes":[{"path":"n1"}]}"#,
        )
        .unwrap();
        assert_eq!(ok.nodes[0].col_span, 1);
        assert_eq!(ok.nodes[0].row_span, 1);
    }

    #[test]
    fn m1217_font_metrics_json_rejects_nonfinite_optional() {
        let bad = r#"{"ascent":10,"normalLineHeight":1e999}"#;
        assert!(serde_json::from_str::<FontMetrics>(bad).is_err());
        let good = serde_json::from_str::<FontMetrics>(r#"{"ascent":10,"descent":2}"#).unwrap();
        assert_eq!(good.ascent, 10.0);
        assert_eq!(good.normal_line_height, None);
    }
}
