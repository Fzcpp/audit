//! M537 `values-parse-ext` feature (default off): extended bounded C ABI over
//! the internal Rust CSS value parsers in [`crate::values`] (`parse_shadow_list`,
//! `parse_font_style`, `parse_gradient`, `parse_object_position`,
//! `parse_background_position`, `parse_background_size`, `parse_clip_path`,
//! `parse_animation_shorthand`, `parse_transition_shorthand`).
//!
//! Every export follows the `values-parse` (M489) conventions verbatim: the
//! input text is UTF-8 borrowed from the shared `audit-arena` Style slot
//! window (status `11` out-of-bounds / `12` misaligned; `len == 0` is accepted
//! at any pointer and reports [`VALUE_ERR_EMPTY`]), the parse writes
//! fixed-stride little-endian `u32` records into the **same** persistent
//! thread-local result buffer exposed by `air_style_value_result_ptr/count/
//! stride`, auxiliary UTF-8 strings (canonical position/size text, gradient
//! descriptors, calc expressions, shorthand identifiers) go into the same
//! `air_style_value_text_ptr/len` buffer, and every parse resets the previous
//! result fail-closed. No caller pointer is ever wrapped in a `Vec` or freed;
//! the buffers are wasm-owned and stay valid until the next
//! `air_style_value_parse_*` call on this instance.
//!
//! Status codes: `0` ok; `1` empty input; `2` parser rejected the input
//! (`VALUE_ERR_INVALID`); `3` invalid UTF-8 (`VALUE_ERR_BAD_INPUT`); `4`
//! bounded limit exceeded or a numeric field not representable as finite f32
//! (`VALUE_ERR_LIMIT`); `11` out-of-bounds span; `12` misaligned pointer.
//!
//! Stride values are **byte** strides of the `u32`-word records (`words =
//! stride / 4`), matching [`crate::values_parse::LENGTH_STRIDE`] etc.

use crate::values::{
    parse_animation_shorthand, parse_angle_degrees, parse_background_position,
    parse_background_size, parse_clip_path, parse_font_style, parse_gradient, parse_length,
    parse_object_position, parse_shadow_list, parse_transition_shorthand, split_top_level,
    split_value_tokens, trim_ws, AnimationIteration, ClipLength, ClipShape, ClipValue, Color,
    GradientType, LenUnit, LengthCtx,
};
use crate::values_parse::abi_state;
use crate::values_parse::{
    LEN_UNIT_AUTO, LEN_UNIT_CALC, LEN_UNIT_CH, LEN_UNIT_EM, LEN_UNIT_NONE, LEN_UNIT_PERCENT,
    LEN_UNIT_PX, LEN_UNIT_REM, LEN_UNIT_VH, LEN_UNIT_VW, MAX_TEXT_BYTES, NO_TEXT, VALUE_ERR_EMPTY,
    VALUE_ERR_INVALID, VALUE_ERR_LIMIT, VALUE_OK,
};

/// `shadow_list` record stride: 10 words (40 bytes). Word layout per shadow
/// layer: `[offsetX f32, offsetY f32, blur f32, spread f32, color r f32,
/// color g f32, color b f32, color a f32, flags, reserved=0]`; `flags` bit 0
/// (`1`) = `inset`. Shadow lengths are stored resolved to CSS px f32 by
/// `values::parse_shadow_list` (which resolves px/em/rem/ch/%/vw/vh/calc via
/// `LengthCtx` exactly like the JS oracle `parseShadowList`), so the record is
/// the resolved layer shape.
pub const SHADOW_WORDS: usize = 10;
pub const SHADOW_STRIDE: u32 = (SHADOW_WORDS * 4) as u32;

/// `font_style` record stride: 4 words (16 bytes). Word layout: `[kind,
/// hasAngle, angleDegrees f32, reserved=0]`; `kind` uses
/// [`FONT_STYLE_KIND_NORMAL`] / [`FONT_STYLE_KIND_ITALIC`] /
/// [`FONT_STYLE_KIND_OBLIQUE`]. `hasAngle` is `1` only for `oblique <angle>`
/// (the angle is parsed with `values::parse_angle_degrees` and stored in
/// degrees; `0` otherwise with `angleDegrees = 0.0`).
pub const FONT_STYLE_WORDS: usize = 4;
pub const FONT_STYLE_STRIDE: u32 = (FONT_STYLE_WORDS * 4) as u32;

/// `gradient` header words followed by [`MAX_GRADIENT_STOPS`] inline stop
/// slots of [`GRADIENT_STOP_WORDS`] words each; one record per gradient
/// (`count = 1`, stride [`GRADIENT_STRIDE`] = 1184 bytes).
///
/// Header word offsets: `0` kind ([`GRADIENT_KIND_LINEAR`] /
/// [`GRADIENT_KIND_RADIAL`] / [`GRADIENT_KIND_CONIC`]), `1` repeating flag
/// (`0`/`1`), `2` hasAngle (`0`/`1`), `3` angle degrees f32, `4` descriptor
/// byte offset into the text buffer (`NO_TEXT` when absent), `5` descriptor
/// byte length, `6` stop count, `7` reserved `0`.
///
/// Stop slot `i` starts at word `8 + i * 9`: `[0]` color r f32, `[1]` color g
/// f32, `[2]` color b f32, `[3]` color a f32, `[4]` position kind (`0` =
/// omitted/auto, `1` = 0..1 fraction, `2` = length), `[5]` fraction f32 (kind
/// 1) or length numeric value f32 (kind 2), `[6]` length unit code
/// (`values_parse::LEN_UNIT_*`; `0` when kind != 2), `[7]` calc expression
/// byte offset (`NO_TEXT` when the stop has no calc expression), `[8]` calc
/// expression byte length. Slots at or past `stopCount` are zero-filled except
/// `[7]` = `NO_TEXT`.
pub const GRADIENT_HEADER_WORDS: usize = 8;
pub const GRADIENT_STOP_WORDS: usize = 9;
pub const MAX_GRADIENT_STOPS: usize = 32;
pub const GRADIENT_WORDS: usize = GRADIENT_HEADER_WORDS + MAX_GRADIENT_STOPS * GRADIENT_STOP_WORDS;
pub const GRADIENT_STRIDE: u32 = (GRADIENT_WORDS * 4) as u32;

/// Position record stride shared by `object_position` (single record) and
/// `background_position` (one record per comma layer): 12 words (48 bytes).
/// Word layout: `[0]` x kind, `[1]` x keyword code, `[2]` x length value f32,
/// `[3]` x length unit code, `[4]` x text byte offset, `[5]` x text byte
/// length, `[6]` y kind, `[7]` y keyword code, `[8]` y length value f32, `[9]`
/// y length unit code, `[10]` y text byte offset, `[11]` y text byte length.
/// Kinds: `0` none, `1` keyword, `2` length, `3` keyword+length offset
/// (`background-position` only, e.g. `right 10px`). Keyword codes: `0` none,
/// `1` left, `2` right, `3` top, `4` bottom, `5` center. Unit codes are
/// `values_parse::LEN_UNIT_*` (`calc` reports value `0.0` + unit `9`; the
/// canonical text holds the full expression). The canonical parser output
/// (`"x y"` for `object-position`, `"x y, x y"` for `background-position`) is
/// stored at text-buffer offset `0`; x/y text offsets point into it.
pub const POSITION_WORDS: usize = 12;
pub const POSITION_STRIDE: u32 = (POSITION_WORDS * 4) as u32;

/// `background_size` record stride: one record per comma layer, 12 words (48
/// bytes). Word layout: `[0]` layer kind (`1` cover, `2` contain, `3`
/// explicit), `[1]` width kind (`0` none, `1` auto, `2` length), `[2]` width
/// value f32, `[3]` width unit code (`values_parse::LEN_UNIT_AUTO` for
/// `auto`, `LEN_UNIT_*` for lengths, `0` when none), `[4]` height kind, `[5]`
/// height value f32, `[6]` height unit code, `[7]` layer canonical text byte
/// offset, `[8]` layer canonical text byte length, `[9..12]` reserved `0`.
/// The full canonical string (`"cover, 10px 20px"`) is stored at text-buffer
/// offset `0`.
pub const SIZE_WORDS: usize = 12;
pub const SIZE_STRIDE: u32 = (SIZE_WORDS * 4) as u32;

/// `clip_path` record stride: one record per shape (`count = 1`), 624 words
/// (2496 bytes) with the following word offsets:
///
/// - Header words `0..15`: `[0]` shape kind ([`CLIP_SHAPE_POLYGON`] /
///   [`CLIP_SHAPE_INSET`] / [`CLIP_SHAPE_CIRCLE`] / [`CLIP_SHAPE_ELLIPSE`]),
///   `[1]` reference-box code (`0` none, `1` border-box/margin-box/view-box,
///   `2` padding-box, `3` content-box, `4` fill-box, `5` stroke-box — the same
///   codes as `clip_geometry_box::CLIP_REFBOX_CODE_*`), `[2]` fill rule (`0`
///   nonzero, `1` evenodd; polygon), `[3]` polygon point count, `[4]` inset
///   has round (`0`/`1`), `[5]` inset has round vertical (`0`/`1`),
///   `[6..16]` reserved `0`.
/// - Inset lengths at words `16..63`: 12 `ClipLength` slots of 4 words each —
///   `top` @16, `right` @20, `bottom` @24, `left` @28, `roundHorizontal[0..4]`
///   @32/36/40/44, `roundVertical[0..4]` @48/52/56/60. A `ClipLength` is
///   `[value f32, unit code, calc expression byte offset, calc expression
///   byte length]` (`NO_TEXT` / `0` when the unit is not `calc`).
/// - `ClipValue` slots at words `64..111`: 6 slots of 8 words — `radius` @64
///   (circle), `radiusX` @72 / `radiusY` @80 (ellipse), `positionX` @88,
///   `positionY` @96, spare @104. A `ClipValue` is `[kind, keyword code,
///   length value f32, length unit code, calc expression byte offset, calc
///   expression byte length, reserved 0, reserved 0]`; kind `0` none, `1`
///   keyword, `2` length, `3` keyword+offset. Keyword codes: `0` none, `1`
///   left, `2` right, `3` top, `4` bottom, `5` center, `6` closest-side, `7`
///   farthest-side, `8` closest-corner, `9` farthest-corner.
/// - Polygon points at words `112..623`: up to [`MAX_CLIP_POINTS`] points of 8
///   words each — point `i` is `x` `ClipLength` @`112 + i * 8` and `y`
///   `ClipLength` @`116 + i * 8`. Slots at or past the point count are
///   zero-filled except their calc offset word (`NO_TEXT`).
///
/// `rect()` / `xywh()` are not part of the `values::parse_clip_path` grammar,
/// so shape kinds `1..=4` are the complete set. A geometry-box prefix
/// (`padding-box inset(0)`), suffix (`inset(0) padding-box`) or bare keyword
/// (`padding-box` -> `inset(0)` on that box) is accepted exactly like
/// `values::parse_clip_path_with_box`; plain shapes report code `0`.
pub const MAX_CLIP_POINTS: usize = 64;
pub const CLIP_HEADER_WORDS: usize = 16;
pub const CLIP_INSET_BASE: usize = 16;
pub const CLIP_VALUE_BASE: usize = 64;
pub const CLIP_POINT_BASE: usize = 112;
pub const CLIP_LENGTH_WORDS: usize = 4;
pub const CLIP_VALUE_WORDS: usize = 8;
pub const CLIP_POINT_WORDS: usize = 8;
pub const CLIP_WORDS: usize = CLIP_POINT_BASE + MAX_CLIP_POINTS * CLIP_POINT_WORDS;
pub const CLIP_STRIDE: u32 = (CLIP_WORDS * 4) as u32;

/// `animation_shorthand` record stride: one record per comma-separated
/// animation, 16 words (64 bytes). Word layout: `[0]` name byte offset
/// (`NO_TEXT` when `animation-name: none`), `[1]` name byte length, `[2]`
/// duration f32 seconds, `[3]` delay f32 seconds, `[4]` timing-function byte
/// offset, `[5]` timing-function byte length, `[6]` iteration kind (`0`
/// finite, `1` infinite), `[7]` iteration count f32 (`0.0` when infinite),
/// `[8]` direction byte offset, `[9]` direction byte length, `[10]` fill-mode
/// byte offset, `[11]` fill-mode byte length, `[12]` play-state byte offset,
/// `[13]` play-state byte length, `[14]` timing kind code ([`TIMING_KIND_*`]),
/// `[15]` reserved `0`. All string offsets index the shared UTF-8 text buffer.
pub const ANIMATION_WORDS: usize = 16;
pub const ANIMATION_STRIDE: u32 = (ANIMATION_WORDS * 4) as u32;

/// `transition_shorthand` record stride: one record per comma-separated
/// transition, 12 words (48 bytes). Word layout: `[0]` property byte offset,
/// `[1]` property byte length, `[2]` duration f32 seconds, `[3]` delay f32
/// seconds, `[4]` timing-function byte offset, `[5]` timing-function byte
/// length, `[6]` timing kind code ([`TIMING_KIND_*`]), `[7..12]` reserved `0`.
pub const TRANSITION_WORDS: usize = 12;
pub const TRANSITION_STRIDE: u32 = (TRANSITION_WORDS * 4) as u32;

/// Bounded per-call record caps (fail closed with [`VALUE_ERR_LIMIT`]).
pub const MAX_SHADOW_LAYERS: usize = 256;
pub const MAX_POSITION_LAYERS: usize = 256;
pub const MAX_SIZE_LAYERS: usize = 256;
pub const MAX_SHORTHAND_RECORDS: usize = 256;

pub const FONT_STYLE_KIND_NORMAL: u32 = 1;
pub const FONT_STYLE_KIND_ITALIC: u32 = 2;
pub const FONT_STYLE_KIND_OBLIQUE: u32 = 3;

pub const GRADIENT_KIND_LINEAR: u32 = 1;
pub const GRADIENT_KIND_RADIAL: u32 = 2;
pub const GRADIENT_KIND_CONIC: u32 = 3;

pub const CLIP_SHAPE_POLYGON: u32 = 1;
pub const CLIP_SHAPE_INSET: u32 = 2;
pub const CLIP_SHAPE_CIRCLE: u32 = 3;
pub const CLIP_SHAPE_ELLIPSE: u32 = 4;

pub const CLIP_REFBOX_NONE: u32 = 0;
pub const CLIP_REFBOX_BORDER_BOX: u32 = 1;
pub const CLIP_REFBOX_PADDING_BOX: u32 = 2;
pub const CLIP_REFBOX_CONTENT_BOX: u32 = 3;
pub const CLIP_REFBOX_FILL_BOX: u32 = 4;
pub const CLIP_REFBOX_STROKE_BOX: u32 = 5;

pub const CLIP_VALUE_NONE: u32 = 0;
pub const CLIP_VALUE_KEYWORD: u32 = 1;
pub const CLIP_VALUE_LENGTH: u32 = 2;
pub const CLIP_VALUE_KEYWORD_OFFSET: u32 = 3;

pub const CLIP_KEYWORD_NONE: u32 = 0;
pub const CLIP_KEYWORD_LEFT: u32 = 1;
pub const CLIP_KEYWORD_RIGHT: u32 = 2;
pub const CLIP_KEYWORD_TOP: u32 = 3;
pub const CLIP_KEYWORD_BOTTOM: u32 = 4;
pub const CLIP_KEYWORD_CENTER: u32 = 5;
pub const CLIP_KEYWORD_CLOSEST_SIDE: u32 = 6;
pub const CLIP_KEYWORD_FARTHEST_SIDE: u32 = 7;
pub const CLIP_KEYWORD_CLOSEST_CORNER: u32 = 8;
pub const CLIP_KEYWORD_FARTHEST_CORNER: u32 = 9;

pub const POSITION_KIND_NONE: u32 = 0;
pub const POSITION_KIND_KEYWORD: u32 = 1;
pub const POSITION_KIND_LENGTH: u32 = 2;
pub const POSITION_KIND_KEYWORD_LENGTH: u32 = 3;

pub const POSITION_KEYWORD_NONE: u32 = 0;
pub const POSITION_KEYWORD_LEFT: u32 = 1;
pub const POSITION_KEYWORD_RIGHT: u32 = 2;
pub const POSITION_KEYWORD_TOP: u32 = 3;
pub const POSITION_KEYWORD_BOTTOM: u32 = 4;
pub const POSITION_KEYWORD_CENTER: u32 = 5;

pub const SIZE_LAYER_COVER: u32 = 1;
pub const SIZE_LAYER_CONTAIN: u32 = 2;
pub const SIZE_LAYER_EXPLICIT: u32 = 3;

pub const SIZE_KIND_NONE: u32 = 0;
pub const SIZE_KIND_AUTO: u32 = 1;
pub const SIZE_KIND_LENGTH: u32 = 2;

pub const ITERATION_FINITE: u32 = 0;
pub const ITERATION_INFINITE: u32 = 1;

pub const TIMING_KIND_OTHER: u32 = 0;
pub const TIMING_KIND_LINEAR: u32 = 1;
pub const TIMING_KIND_EASE: u32 = 2;
pub const TIMING_KIND_EASE_IN: u32 = 3;
pub const TIMING_KIND_EASE_OUT: u32 = 4;
pub const TIMING_KIND_EASE_IN_OUT: u32 = 5;
pub const TIMING_KIND_STEP_START: u32 = 6;
pub const TIMING_KIND_STEP_END: u32 = 7;
pub const TIMING_KIND_CUBIC_BEZIER: u32 = 8;
pub const TIMING_KIND_STEPS: u32 = 9;

/// CSS `clip-path` `<geometry-box>` keywords and their reference-box codes
/// (identical to `values::clip_geometry_box_code` / the M514/M519 mapping:
/// `border-box` / `margin-box` / `view-box` -> `1`, `padding-box` -> `2`,
/// `content-box` -> `3`, `fill-box` -> `4`, `stroke-box` -> `5`).
const CLIP_GEOMETRY_BOX_KEYWORDS: [(&str, u32); 7] = [
    ("border-box", CLIP_REFBOX_BORDER_BOX),
    ("padding-box", CLIP_REFBOX_PADDING_BOX),
    ("content-box", CLIP_REFBOX_CONTENT_BOX),
    ("margin-box", CLIP_REFBOX_BORDER_BOX),
    ("fill-box", CLIP_REFBOX_FILL_BOX),
    ("stroke-box", CLIP_REFBOX_STROKE_BOX),
    ("view-box", CLIP_REFBOX_BORDER_BOX),
];

fn f32_bits(value: f64) -> Option<u32> {
    let v = value as f32;
    if !v.is_finite() {
        return None;
    }
    Some(if v == 0.0 { 0.0f32.to_bits() } else { v.to_bits() })
}

fn length_unit_code(unit: &LenUnit) -> u32 {
    match unit {
        LenUnit::Px => LEN_UNIT_PX,
        LenUnit::Em => LEN_UNIT_EM,
        LenUnit::Rem => LEN_UNIT_REM,
        LenUnit::Ch => LEN_UNIT_CH,
        LenUnit::Percent => LEN_UNIT_PERCENT,
        LenUnit::Vw => LEN_UNIT_VW,
        LenUnit::Vh => LEN_UNIT_VH,
        LenUnit::Auto => LEN_UNIT_AUTO,
        LenUnit::None => LEN_UNIT_NONE,
        LenUnit::Calc => LEN_UNIT_CALC,
    }
}

fn color_finite(color: &Color) -> bool {
    color.r.is_finite() && color.g.is_finite() && color.b.is_finite() && color.a.is_finite()
}

/// Persistent UTF-8 text buffer builder with a hard byte cap
/// ([`MAX_TEXT_BYTES`]); `None` means the cap would be exceeded.
struct TextBuf {
    bytes: Vec<u8>,
}

impl TextBuf {
    fn new() -> Self {
        TextBuf { bytes: Vec::new() }
    }

    fn push(&mut self, s: &str) -> Option<(u32, u32)> {
        let b = s.as_bytes();
        if self.bytes.len() + b.len() > MAX_TEXT_BYTES {
            return None;
        }
        let off = self.bytes.len() as u32;
        self.bytes.extend_from_slice(b);
        Some((off, b.len() as u32))
    }
}

fn finish(
    build: Result<(Vec<u32>, u32, u32, Vec<u8>), u32>,
) -> u32 {
    match build {
        Ok((records, count, stride, text)) => {
            abi_state::set_ok(records, count, stride, text);
            VALUE_OK
        }
        Err(code) => {
            abi_state::set_err(code);
            code
        }
    }
}

// ---------------------------------------------------------------------------
// 1. shadow_list
// ---------------------------------------------------------------------------

fn build_shadow_list(
    text: &str,
    current: Option<Color>,
    ctx: &LengthCtx,
) -> Result<(Vec<u32>, u32, u32, Vec<u8>), u32> {
    if let Some(cur) = current {
        if !color_finite(&cur) {
            return Err(VALUE_ERR_INVALID);
        }
    }
    let layers = parse_shadow_list(text, current, ctx).ok_or(VALUE_ERR_INVALID)?;
    if layers.len() > MAX_SHADOW_LAYERS {
        return Err(VALUE_ERR_LIMIT);
    }
    let mut records: Vec<u32> = Vec::with_capacity(layers.len() * SHADOW_WORDS);
    for layer in &layers {
        let numbers = [
            layer.offset_x,
            layer.offset_y,
            layer.blur,
            layer.spread,
            layer.color.r,
            layer.color.g,
            layer.color.b,
            layer.color.a,
        ];
        for n in numbers {
            records.push(f32_bits(n).ok_or(VALUE_ERR_LIMIT)?);
        }
        records.push(if layer.inset { 1 } else { 0 });
        records.push(0);
    }
    Ok((records, layers.len() as u32, SHADOW_STRIDE, Vec::new()))
}

/// Parse `text` with [`crate::values::parse_shadow_list`] into one
/// [`SHADOW_STRIDE`] (40-byte) record per shadow layer. `none` yields count
/// `0` / status `0` (matching the JS oracle `parseShadowList('none') -> []`);
/// empty input is [`VALUE_ERR_EMPTY`], malformed input [`VALUE_ERR_INVALID`].
pub fn parse_shadow_list_record(text: &str, current: Option<Color>, ctx: &LengthCtx) -> u32 {
    if trim_ws(text).is_empty() {
        abi_state::set_err(VALUE_ERR_EMPTY);
        return VALUE_ERR_EMPTY;
    }
    finish(build_shadow_list(text, current, ctx))
}

// ---------------------------------------------------------------------------
// 2. font_style
// ---------------------------------------------------------------------------

fn build_font_style(text: &str) -> Result<(Vec<u32>, u32, u32, Vec<u8>), u32> {
    let keyword = parse_font_style(text).ok_or(VALUE_ERR_INVALID)?;
    let kind = match keyword {
        "normal" => FONT_STYLE_KIND_NORMAL,
        "italic" => FONT_STYLE_KIND_ITALIC,
        _ => FONT_STYLE_KIND_OBLIQUE,
    };
    let mut has_angle = 0u32;
    let mut angle = 0.0f64;
    if kind == FONT_STYLE_KIND_OBLIQUE {
        let tokens: Vec<String> = trim_ws(text)
            .to_lowercase()
            .split_whitespace()
            .map(|s| s.to_string())
            .collect();
        if tokens.len() == 2 {
            if let Some(deg) = parse_angle_degrees(&tokens[1]) {
                has_angle = 1;
                angle = deg;
            }
        }
    }
    let record = vec![
        kind,
        has_angle,
        f32_bits(angle).ok_or(VALUE_ERR_LIMIT)?,
        0,
    ];
    Ok((record, 1, FONT_STYLE_STRIDE, Vec::new()))
}

/// Parse `text` with [`crate::values::parse_font_style`] into one
/// [`FONT_STYLE_STRIDE`] (16-byte) record: `[kind, hasAngle, angleDegrees
/// f32, 0]`. `oblique <angle>` reports `kind = 3`, `hasAngle = 1` and the
/// angle in degrees (the JS oracle normalizes both to `'oblique'`).
pub fn parse_font_style_record(text: &str) -> u32 {
    if trim_ws(text).is_empty() {
        abi_state::set_err(VALUE_ERR_EMPTY);
        return VALUE_ERR_EMPTY;
    }
    finish(build_font_style(text))
}

// ---------------------------------------------------------------------------
// 3. gradient
// ---------------------------------------------------------------------------

fn build_gradient(
    text: &str,
    current: Option<Color>,
) -> Result<(Vec<u32>, u32, u32, Vec<u8>), u32> {
    if let Some(cur) = current {
        if !color_finite(&cur) {
            return Err(VALUE_ERR_INVALID);
        }
    }
    let gradient = parse_gradient(text, current).ok_or(VALUE_ERR_INVALID)?;
    if gradient.stops.len() > MAX_GRADIENT_STOPS {
        return Err(VALUE_ERR_LIMIT);
    }
    let mut text_buf = TextBuf::new();
    let mut record = vec![0u32; GRADIENT_WORDS];
    record[0] = match gradient.kind {
        GradientType::Linear => GRADIENT_KIND_LINEAR,
        GradientType::Radial => GRADIENT_KIND_RADIAL,
        GradientType::Conic => GRADIENT_KIND_CONIC,
    };
    record[1] = if gradient.repeating { 1 } else { 0 };
    if let Some(angle) = gradient.angle {
        record[2] = 1;
        record[3] = f32_bits(angle).ok_or(VALUE_ERR_LIMIT)?;
    }
    match &gradient.descriptor {
        Some(descriptor) => {
            let (off, len) = text_buf.push(descriptor).ok_or(VALUE_ERR_LIMIT)?;
            record[4] = off;
            record[5] = len;
        }
        None => record[4] = NO_TEXT,
    }
    record[6] = gradient.stops.len() as u32;
    for slot in 0..MAX_GRADIENT_STOPS {
        record[GRADIENT_HEADER_WORDS + slot * GRADIENT_STOP_WORDS + 7] = NO_TEXT;
    }
    for (i, stop) in gradient.stops.iter().enumerate() {
        let base = GRADIENT_HEADER_WORDS + i * GRADIENT_STOP_WORDS;
        let color = stop.color;
        record[base] = f32_bits(color.r).ok_or(VALUE_ERR_LIMIT)?;
        record[base + 1] = f32_bits(color.g).ok_or(VALUE_ERR_LIMIT)?;
        record[base + 2] = f32_bits(color.b).ok_or(VALUE_ERR_LIMIT)?;
        record[base + 3] = f32_bits(color.a).ok_or(VALUE_ERR_LIMIT)?;
        if let Some(position) = stop.position {
            record[base + 4] = 1;
            record[base + 5] = f32_bits(position).ok_or(VALUE_ERR_LIMIT)?;
        } else if let Some(length) = &stop.length {
            record[base + 4] = 2;
            let value = if length.unit == LenUnit::Calc {
                0.0
            } else {
                length.value
            };
            record[base + 5] = f32_bits(value).ok_or(VALUE_ERR_LIMIT)?;
            record[base + 6] = length_unit_code(&length.unit);
            if length.unit == LenUnit::Calc {
                let (off, len) = text_buf.push(&length.expression).ok_or(VALUE_ERR_LIMIT)?;
                record[base + 7] = off;
                record[base + 8] = len;
            }
        }
    }
    Ok((record, 1, GRADIENT_STRIDE, text_buf.bytes))
}

/// Parse `text` with [`crate::values::parse_gradient`] into one
/// [`GRADIENT_STRIDE`] (1184-byte) record: 8 header words + 32 inline stop
/// slots of 9 words each. More than [`MAX_GRADIENT_STOPS`] stops fails closed
/// with [`VALUE_ERR_LIMIT`].
pub fn parse_gradient_record(text: &str, current: Option<Color>) -> u32 {
    if trim_ws(text).is_empty() {
        abi_state::set_err(VALUE_ERR_EMPTY);
        return VALUE_ERR_EMPTY;
    }
    finish(build_gradient(text, current))
}

// ---------------------------------------------------------------------------
// 4/5. object-position and background-position
// ---------------------------------------------------------------------------

fn position_keyword_code(token: &str) -> u32 {
    match trim_ws(token).to_lowercase().as_str() {
        "left" => POSITION_KEYWORD_LEFT,
        "right" => POSITION_KEYWORD_RIGHT,
        "top" => POSITION_KEYWORD_TOP,
        "bottom" => POSITION_KEYWORD_BOTTOM,
        "center" => POSITION_KEYWORD_CENTER,
        _ => POSITION_KEYWORD_NONE,
    }
}

struct AxisClass {
    kind: u32,
    keyword: u32,
    value_bits: u32,
    unit: u32,
}

fn classify_single_axis(token: &str) -> Option<AxisClass> {
    let keyword = position_keyword_code(token);
    if keyword != POSITION_KEYWORD_NONE {
        return Some(AxisClass {
            kind: POSITION_KIND_KEYWORD,
            keyword,
            value_bits: 0,
            unit: 0,
        });
    }
    let len = parse_length(token)?;
    if len.unit == LenUnit::Auto || len.unit == LenUnit::None {
        return None;
    }
    let value = if len.unit == LenUnit::Calc { 0.0 } else { len.value };
    Some(AxisClass {
        kind: POSITION_KIND_LENGTH,
        keyword: POSITION_KEYWORD_NONE,
        value_bits: f32_bits(value)?,
        unit: length_unit_code(&len.unit),
    })
}

fn classify_axis_item(item: &str) -> Option<AxisClass> {
    let tokens = split_value_tokens(item);
    match tokens.len() {
        1 => classify_single_axis(&tokens[0]),
        2 => {
            let keyword = position_keyword_code(&tokens[0]);
            if keyword == POSITION_KEYWORD_NONE {
                return None;
            }
            let len = parse_length(&tokens[1])?;
            if len.unit == LenUnit::Auto || len.unit == LenUnit::None {
                return None;
            }
            let value = if len.unit == LenUnit::Calc { 0.0 } else { len.value };
            Some(AxisClass {
                kind: POSITION_KIND_KEYWORD_LENGTH,
                keyword,
                value_bits: f32_bits(value)?,
                unit: length_unit_code(&len.unit),
            })
        }
        _ => None,
    }
}

/// Split a canonical position layer (`"x y"`, where each axis may carry a
/// keyword + length offset) into byte ranges `(x_off, x_len, y_off, y_len)`
/// relative to `layer`.
fn split_position_layer(layer: &str) -> Option<(usize, usize, usize, usize)> {
    let tokens = split_value_tokens(layer);
    if tokens.len() < 2 || tokens.len() > 4 {
        return None;
    }
    let mut spans: Vec<(usize, usize)> = Vec::with_capacity(tokens.len());
    let mut cursor = 0usize;
    for tok in &tokens {
        let rel = layer[cursor..].find(tok.as_str())?;
        let off = cursor + rel;
        spans.push((off, tok.len()));
        cursor = off + tok.len();
    }
    let x_tokens = match tokens.len() {
        2 => 1usize,
        3 => {
            if position_keyword_code(&tokens[1]) != POSITION_KEYWORD_NONE {
                1
            } else {
                2
            }
        }
        _ => 2,
    };
    let x_off = spans[0].0;
    let x_end = spans[x_tokens - 1].0 + spans[x_tokens - 1].1;
    let y_off = spans[x_tokens].0;
    let y_end = spans[spans.len() - 1].0 + spans[spans.len() - 1].1;
    Some((x_off, x_end - x_off, y_off, y_end - y_off))
}

fn write_position_record(
    record: &mut [u32],
    layer: &str,
    layer_off: u32,
) -> Option<()> {
    let (x_off, x_len, y_off, y_len) = split_position_layer(layer)?;
    let x = classify_axis_item(&layer[x_off..x_off + x_len])?;
    let y = classify_axis_item(&layer[y_off..y_off + y_len])?;
    record[0] = x.kind;
    record[1] = x.keyword;
    record[2] = x.value_bits;
    record[3] = x.unit;
    record[4] = layer_off + x_off as u32;
    record[5] = x_len as u32;
    record[6] = y.kind;
    record[7] = y.keyword;
    record[8] = y.value_bits;
    record[9] = y.unit;
    record[10] = layer_off + y_off as u32;
    record[11] = y_len as u32;
    Some(())
}

fn build_object_position(text: &str) -> Result<(Vec<u32>, u32, u32, Vec<u8>), u32> {
    let canonical = parse_object_position(text).ok_or(VALUE_ERR_INVALID)?;
    let mut text_buf = TextBuf::new();
    let (base, _) = text_buf.push(&canonical).ok_or(VALUE_ERR_LIMIT)?;
    let mut record = vec![0u32; POSITION_WORDS];
    write_position_record(&mut record, &canonical, base).ok_or(VALUE_ERR_INVALID)?;
    Ok((record, 1, POSITION_STRIDE, text_buf.bytes))
}

/// Parse `text` with [`crate::values::parse_object_position`] into one
/// [`POSITION_STRIDE`] (48-byte) record with the canonical `"x y"` string at
/// text-buffer offset `0`.
pub fn parse_object_position_record(text: &str) -> u32 {
    if trim_ws(text).is_empty() {
        abi_state::set_err(VALUE_ERR_EMPTY);
        return VALUE_ERR_EMPTY;
    }
    finish(build_object_position(text))
}

fn build_background_position(text: &str) -> Result<(Vec<u32>, u32, u32, Vec<u8>), u32> {
    let canonical = parse_background_position(text).ok_or(VALUE_ERR_INVALID)?;
    let raw_layers = split_top_level(&canonical, ',');
    if raw_layers.len() > MAX_POSITION_LAYERS {
        return Err(VALUE_ERR_LIMIT);
    }
    let mut text_buf = TextBuf::new();
    text_buf.push(&canonical).ok_or(VALUE_ERR_LIMIT)?;
    let mut records: Vec<u32> = Vec::with_capacity(raw_layers.len() * POSITION_WORDS);
    let mut cursor = 0usize;
    for raw in &raw_layers {
        let layer = trim_ws(raw);
        let rel = canonical[cursor..].find(layer).ok_or(VALUE_ERR_INVALID)?;
        let layer_off = cursor + rel;
        cursor = layer_off + layer.len();
        let mut record = vec![0u32; POSITION_WORDS];
        write_position_record(&mut record, layer, layer_off as u32).ok_or(VALUE_ERR_INVALID)?;
        records.extend_from_slice(&record);
    }
    Ok((
        records,
        raw_layers.len() as u32,
        POSITION_STRIDE,
        text_buf.bytes,
    ))
}

/// Parse `text` with [`crate::values::parse_background_position`] into one
/// [`POSITION_STRIDE`] (48-byte) record per comma layer; the full canonical
/// `"x y, x y"` string is at text-buffer offset `0`.
pub fn parse_background_position_record(text: &str) -> u32 {
    if trim_ws(text).is_empty() {
        abi_state::set_err(VALUE_ERR_EMPTY);
        return VALUE_ERR_EMPTY;
    }
    finish(build_background_position(text))
}

// ---------------------------------------------------------------------------
// 6. background-size
// ---------------------------------------------------------------------------

fn size_axis(token: &str) -> Option<(u32, u32, u32)> {
    let low = trim_ws(token).to_lowercase();
    if low == "auto" {
        return Some((SIZE_KIND_AUTO, 0, LEN_UNIT_AUTO));
    }
    let len = parse_length(token)?;
    if len.unit == LenUnit::Auto || len.unit == LenUnit::None {
        return None;
    }
    let value = if len.unit == LenUnit::Calc { 0.0 } else { len.value };
    Some((
        SIZE_KIND_LENGTH,
        f32_bits(value)?,
        length_unit_code(&len.unit),
    ))
}

fn build_background_size(text: &str) -> Result<(Vec<u32>, u32, u32, Vec<u8>), u32> {
    let canonical = parse_background_size(text).ok_or(VALUE_ERR_INVALID)?;
    let raw_layers = split_top_level(&canonical, ',');
    if raw_layers.len() > MAX_SIZE_LAYERS {
        return Err(VALUE_ERR_LIMIT);
    }
    let mut text_buf = TextBuf::new();
    text_buf.push(&canonical).ok_or(VALUE_ERR_LIMIT)?;
    let mut records: Vec<u32> = Vec::with_capacity(raw_layers.len() * SIZE_WORDS);
    let mut cursor = 0usize;
    for raw in &raw_layers {
        let layer = trim_ws(raw);
        let rel = canonical[cursor..].find(layer).ok_or(VALUE_ERR_INVALID)?;
        let layer_off = cursor + rel;
        cursor = layer_off + layer.len();
        let mut record = vec![0u32; SIZE_WORDS];
        record[7] = layer_off as u32;
        record[8] = layer.len() as u32;
        let tokens = split_value_tokens(layer);
        let low0 = tokens
            .first()
            .map(|t| trim_ws(t).to_lowercase())
            .unwrap_or_default();
        if tokens.len() == 1 && low0 == "cover" {
            record[0] = SIZE_LAYER_COVER;
        } else if tokens.len() == 1 && low0 == "contain" {
            record[0] = SIZE_LAYER_CONTAIN;
        } else {
            if tokens.is_empty() || tokens.len() > 2 {
                return Err(VALUE_ERR_INVALID);
            }
            record[0] = SIZE_LAYER_EXPLICIT;
            let (w_kind, w_value, w_unit) = size_axis(&tokens[0]).ok_or(VALUE_ERR_INVALID)?;
            record[1] = w_kind;
            record[2] = w_value;
            record[3] = w_unit;
            if let Some(height) = tokens.get(1) {
                let (h_kind, h_value, h_unit) = size_axis(height).ok_or(VALUE_ERR_INVALID)?;
                record[4] = h_kind;
                record[5] = h_value;
                record[6] = h_unit;
            }
        }
        records.extend_from_slice(&record);
    }
    Ok((
        records,
        raw_layers.len() as u32,
        SIZE_STRIDE,
        text_buf.bytes,
    ))
}

/// Parse `text` with [`crate::values::parse_background_size`] into one
/// [`SIZE_STRIDE`] (48-byte) record per comma layer; the full canonical
/// string is at text-buffer offset `0`.
pub fn parse_background_size_record(text: &str) -> u32 {
    if trim_ws(text).is_empty() {
        abi_state::set_err(VALUE_ERR_EMPTY);
        return VALUE_ERR_EMPTY;
    }
    finish(build_background_size(text))
}

// ---------------------------------------------------------------------------
// 7. clip-path
// ---------------------------------------------------------------------------

fn clip_geometry_box_code(keyword: &str) -> Option<u32> {
    let low = trim_ws(keyword).to_lowercase();
    CLIP_GEOMETRY_BOX_KEYWORDS
        .iter()
        .find(|(name, _)| *name == low)
        .map(|(_, code)| *code)
}

fn clip_keyword_code(keyword: &str) -> u32 {
    match trim_ws(keyword).to_lowercase().as_str() {
        "left" => CLIP_KEYWORD_LEFT,
        "right" => CLIP_KEYWORD_RIGHT,
        "top" => CLIP_KEYWORD_TOP,
        "bottom" => CLIP_KEYWORD_BOTTOM,
        "center" => CLIP_KEYWORD_CENTER,
        "closest-side" => CLIP_KEYWORD_CLOSEST_SIDE,
        "farthest-side" => CLIP_KEYWORD_FARTHEST_SIDE,
        "closest-corner" => CLIP_KEYWORD_CLOSEST_CORNER,
        "farthest-corner" => CLIP_KEYWORD_FARTHEST_CORNER,
        _ => CLIP_KEYWORD_NONE,
    }
}

fn write_clip_length(
    record: &mut [u32],
    base: usize,
    len: &ClipLength,
    text: &mut TextBuf,
) -> Result<(), u32> {
    let value = if len.unit == LenUnit::Calc {
        0.0
    } else {
        len.value
    };
    record[base] = f32_bits(value).ok_or(VALUE_ERR_LIMIT)?;
    record[base + 1] = length_unit_code(&len.unit);
    if len.unit == LenUnit::Calc {
        let (off, byte_len) = text.push(&len.expression).ok_or(VALUE_ERR_LIMIT)?;
        record[base + 2] = off;
        record[base + 3] = byte_len;
    }
    Ok(())
}

fn write_clip_value(
    record: &mut [u32],
    base: usize,
    value: &ClipValue,
    text: &mut TextBuf,
) -> Result<(), u32> {
    match value {
        ClipValue::Keyword(keyword) => {
            record[base] = CLIP_VALUE_KEYWORD;
            record[base + 1] = clip_keyword_code(keyword);
        }
        ClipValue::Length(len) => {
            record[base] = CLIP_VALUE_LENGTH;
            let num = if len.unit == LenUnit::Calc { 0.0 } else { len.value };
            record[base + 2] = f32_bits(num).ok_or(VALUE_ERR_LIMIT)?;
            record[base + 3] = length_unit_code(&len.unit);
            if len.unit == LenUnit::Calc {
                let (off, byte_len) = text.push(&len.expression).ok_or(VALUE_ERR_LIMIT)?;
                record[base + 4] = off;
                record[base + 5] = byte_len;
            }
        }
        ClipValue::Offset { keyword, offset } => {
            record[base] = CLIP_VALUE_KEYWORD_OFFSET;
            record[base + 1] = clip_keyword_code(keyword);
            let num = if offset.unit == LenUnit::Calc { 0.0 } else { offset.value };
            record[base + 2] = f32_bits(num).ok_or(VALUE_ERR_LIMIT)?;
            record[base + 3] = length_unit_code(&offset.unit);
            if offset.unit == LenUnit::Calc {
                let (off, byte_len) = text.push(&offset.expression).ok_or(VALUE_ERR_LIMIT)?;
                record[base + 4] = off;
                record[base + 5] = byte_len;
            }
        }
    }
    Ok(())
}

/// Split a `clip-path` declaration into `(shape text, refbox code)` using the
/// same prefix / suffix / bare-keyword rule as
/// `values::parse_clip_path_with_box` (M514) without requiring the
/// `clip-geometry-box` feature.
fn split_clip_geometry_box(text: &str) -> (String, u32) {
    let trimmed = trim_ws(text);
    let tokens = split_value_tokens(trimmed);
    if tokens.len() == 1 {
        if let Some(code) = clip_geometry_box_code(&tokens[0]) {
            return ("inset(0)".to_string(), code);
        }
        return (trimmed.to_string(), CLIP_REFBOX_NONE);
    }
    if tokens.len() == 2 {
        if let Some(code) = clip_geometry_box_code(&tokens[0]) {
            return (tokens[1].clone(), code);
        }
        if let Some(code) = clip_geometry_box_code(&tokens[1]) {
            return (tokens[0].clone(), code);
        }
    }
    (trimmed.to_string(), CLIP_REFBOX_NONE)
}

fn build_clip_path(text: &str) -> Result<(Vec<u32>, u32, u32, Vec<u8>), u32> {
    let (shape_text, refbox) = split_clip_geometry_box(text);
    let shape = parse_clip_path(&shape_text).ok_or(VALUE_ERR_INVALID)?;
    let mut text_buf = TextBuf::new();
    let mut record = vec![0u32; CLIP_WORDS];
    record[1] = refbox;
    for k in 0..12 {
        record[CLIP_INSET_BASE + k * CLIP_LENGTH_WORDS + 2] = NO_TEXT;
    }
    for slot in 0..6 {
        record[CLIP_VALUE_BASE + slot * CLIP_VALUE_WORDS + 4] = NO_TEXT;
    }
    for point in 0..MAX_CLIP_POINTS {
        record[CLIP_POINT_BASE + point * CLIP_POINT_WORDS + 2] = NO_TEXT;
        record[CLIP_POINT_BASE + point * CLIP_POINT_WORDS + 6] = NO_TEXT;
    }
    match shape {
        ClipShape::Polygon { fill_rule, points } => {
            if points.len() > MAX_CLIP_POINTS {
                return Err(VALUE_ERR_LIMIT);
            }
            record[0] = CLIP_SHAPE_POLYGON;
            record[2] = if fill_rule == "evenodd" { 1 } else { 0 };
            record[3] = points.len() as u32;
            for (i, (x, y)) in points.iter().enumerate() {
                let base = CLIP_POINT_BASE + i * CLIP_POINT_WORDS;
                write_clip_length(&mut record, base, x, &mut text_buf)?;
                write_clip_length(&mut record, base + CLIP_LENGTH_WORDS, y, &mut text_buf)?;
            }
        }
        ClipShape::Inset {
            top,
            right,
            bottom,
            left,
            round_horizontal,
            round_vertical,
        } => {
            record[0] = CLIP_SHAPE_INSET;
            write_clip_length(&mut record, CLIP_INSET_BASE, &top, &mut text_buf)?;
            write_clip_length(&mut record, CLIP_INSET_BASE + 4, &right, &mut text_buf)?;
            write_clip_length(&mut record, CLIP_INSET_BASE + 8, &bottom, &mut text_buf)?;
            write_clip_length(&mut record, CLIP_INSET_BASE + 12, &left, &mut text_buf)?;
            if let Some(horizontal) = &round_horizontal {
                record[4] = 1;
                for (i, len) in horizontal.iter().enumerate() {
                    write_clip_length(&mut record, CLIP_INSET_BASE + 16 + i * 4, len, &mut text_buf)?;
                }
            }
            if let Some(vertical) = &round_vertical {
                record[5] = 1;
                for (i, len) in vertical.iter().enumerate() {
                    write_clip_length(&mut record, CLIP_INSET_BASE + 32 + i * 4, len, &mut text_buf)?;
                }
            }
        }
        ClipShape::Circle {
            radius,
            position_x,
            position_y,
        } => {
            record[0] = CLIP_SHAPE_CIRCLE;
            write_clip_value(&mut record, CLIP_VALUE_BASE, &radius, &mut text_buf)?;
            write_clip_value(&mut record, CLIP_VALUE_BASE + 24, &position_x, &mut text_buf)?;
            write_clip_value(&mut record, CLIP_VALUE_BASE + 32, &position_y, &mut text_buf)?;
        }
        ClipShape::Ellipse {
            radius_x,
            radius_y,
            position_x,
            position_y,
        } => {
            record[0] = CLIP_SHAPE_ELLIPSE;
            write_clip_value(&mut record, CLIP_VALUE_BASE + 8, &radius_x, &mut text_buf)?;
            write_clip_value(&mut record, CLIP_VALUE_BASE + 16, &radius_y, &mut text_buf)?;
            write_clip_value(&mut record, CLIP_VALUE_BASE + 24, &position_x, &mut text_buf)?;
            write_clip_value(&mut record, CLIP_VALUE_BASE + 32, &position_y, &mut text_buf)?;
        }
    }
    Ok((record, 1, CLIP_STRIDE, text_buf.bytes))
}

/// Parse `text` with [`crate::values::parse_clip_path`] (plus the M514
/// geometry-box prefix/suffix/bare-keyword rule) into one [`CLIP_STRIDE`]
/// (2496-byte) record. More than [`MAX_CLIP_POINTS`] polygon vertices fails
/// closed with [`VALUE_ERR_LIMIT`].
pub fn parse_clip_path_record(text: &str) -> u32 {
    if trim_ws(text).is_empty() {
        abi_state::set_err(VALUE_ERR_EMPTY);
        return VALUE_ERR_EMPTY;
    }
    finish(build_clip_path(text))
}

// ---------------------------------------------------------------------------
// 8/9. animation / transition shorthands
// ---------------------------------------------------------------------------

fn timing_kind_code(timing: &str) -> u32 {
    let low = trim_ws(timing).to_lowercase();
    match low.as_str() {
        "linear" => TIMING_KIND_LINEAR,
        "ease" => TIMING_KIND_EASE,
        "ease-in" => TIMING_KIND_EASE_IN,
        "ease-out" => TIMING_KIND_EASE_OUT,
        "ease-in-out" => TIMING_KIND_EASE_IN_OUT,
        "step-start" => TIMING_KIND_STEP_START,
        "step-end" => TIMING_KIND_STEP_END,
        _ if low.starts_with("cubic-bezier(") => TIMING_KIND_CUBIC_BEZIER,
        _ if low.starts_with("steps(") => TIMING_KIND_STEPS,
        _ => TIMING_KIND_OTHER,
    }
}

fn build_animation_shorthand(text: &str) -> Result<(Vec<u32>, u32, u32, Vec<u8>), u32> {
    let records_in = parse_animation_shorthand(text).ok_or(VALUE_ERR_INVALID)?;
    if records_in.len() > MAX_SHORTHAND_RECORDS {
        return Err(VALUE_ERR_LIMIT);
    }
    let mut text_buf = TextBuf::new();
    let mut records: Vec<u32> = Vec::with_capacity(records_in.len() * ANIMATION_WORDS);
    for rec in &records_in {
        let mut out = vec![0u32; ANIMATION_WORDS];
        match &rec.name {
            Some(name) => {
                let (off, len) = text_buf.push(name).ok_or(VALUE_ERR_LIMIT)?;
                out[0] = off;
                out[1] = len;
            }
            None => out[0] = NO_TEXT,
        }
        out[2] = f32_bits(rec.duration).ok_or(VALUE_ERR_LIMIT)?;
        out[3] = f32_bits(rec.delay).ok_or(VALUE_ERR_LIMIT)?;
        let (off, len) = text_buf.push(&rec.timing_function).ok_or(VALUE_ERR_LIMIT)?;
        out[4] = off;
        out[5] = len;
        match rec.iteration_count {
            AnimationIteration::Finite(count) => {
                out[6] = ITERATION_FINITE;
                out[7] = f32_bits(count).ok_or(VALUE_ERR_LIMIT)?;
            }
            AnimationIteration::Infinite => {
                out[6] = ITERATION_INFINITE;
                out[7] = 0;
            }
        }
        let (off, len) = text_buf.push(&rec.direction).ok_or(VALUE_ERR_LIMIT)?;
        out[8] = off;
        out[9] = len;
        let (off, len) = text_buf.push(&rec.fill_mode).ok_or(VALUE_ERR_LIMIT)?;
        out[10] = off;
        out[11] = len;
        let (off, len) = text_buf.push(&rec.play_state).ok_or(VALUE_ERR_LIMIT)?;
        out[12] = off;
        out[13] = len;
        out[14] = timing_kind_code(&rec.timing_function);
        records.extend_from_slice(&out);
    }
    Ok((
        records,
        records_in.len() as u32,
        ANIMATION_STRIDE,
        text_buf.bytes,
    ))
}

/// Parse `text` with [`crate::values::parse_animation_shorthand`] into one
/// [`ANIMATION_STRIDE`] (64-byte) record per comma-separated animation.
pub fn parse_animation_shorthand_record(text: &str) -> u32 {
    if trim_ws(text).is_empty() {
        abi_state::set_err(VALUE_ERR_EMPTY);
        return VALUE_ERR_EMPTY;
    }
    finish(build_animation_shorthand(text))
}

fn build_transition_shorthand(text: &str) -> Result<(Vec<u32>, u32, u32, Vec<u8>), u32> {
    let records_in = parse_transition_shorthand(text).ok_or(VALUE_ERR_INVALID)?;
    if records_in.len() > MAX_SHORTHAND_RECORDS {
        return Err(VALUE_ERR_LIMIT);
    }
    let mut text_buf = TextBuf::new();
    let mut records: Vec<u32> = Vec::with_capacity(records_in.len() * TRANSITION_WORDS);
    for rec in &records_in {
        let mut out = vec![0u32; TRANSITION_WORDS];
        let (off, len) = text_buf.push(&rec.property).ok_or(VALUE_ERR_LIMIT)?;
        out[0] = off;
        out[1] = len;
        out[2] = f32_bits(rec.duration).ok_or(VALUE_ERR_LIMIT)?;
        out[3] = f32_bits(rec.delay).ok_or(VALUE_ERR_LIMIT)?;
        let (off, len) = text_buf.push(&rec.timing_function).ok_or(VALUE_ERR_LIMIT)?;
        out[4] = off;
        out[5] = len;
        out[6] = timing_kind_code(&rec.timing_function);
        records.extend_from_slice(&out);
    }
    Ok((
        records,
        records_in.len() as u32,
        TRANSITION_STRIDE,
        text_buf.bytes,
    ))
}

/// Parse `text` with [`crate::values::parse_transition_shorthand`] into one
/// [`TRANSITION_STRIDE`] (48-byte) record per comma-separated transition.
pub fn parse_transition_shorthand_record(text: &str) -> u32 {
    if trim_ws(text).is_empty() {
        abi_state::set_err(VALUE_ERR_EMPTY);
        return VALUE_ERR_EMPTY;
    }
    finish(build_transition_shorthand(text))
}

/// `true` when the text buffer builder has not exceeded its cap (test helper).
pub fn text_bytes_len() -> usize {
    abi_state::text().len()
}
