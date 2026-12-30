//! M335 S2d render kernel slice — Cargo feature `abi-v5`.
//!
//! Adds the image / inline-SVG / `object-fit` / `background-image` url layer
//! consumption path on top of the `abi-v4` surface:
//!
//! - [`ResourceTable`]: 16-u32-word input rows staged by
//!   `air_render_set_resources`, mapping a UST1 `StringId` (`resource_id`) and
//!   a `(node_id, quad_kind)` binding to `{texture_ref, page, uv_rect,
//!   natural size}`,
//! - [`decode_images_row`]: StyleRecord v2 word 119 -> `ImagesRow` decode
//!   (object-fit code 0..5, object-position axes converted to the CSS
//!   `<position>` token sequence),
//! - [`resolve_object_fit_geometry`]: Rust port of JS
//!   `resolveObjectFitGeometry` + `objectPositionOffsets` +
//!   `positionTokenSequenceSpecs` (`src/air-runtime/render-plan.mjs`),
//! - [`ImageItemRecord`]: output descriptor row for every `TEXTURE_QUAD`
//!   item emitted by the slice (stride 12 f32; see `ABI.md` "ABI v5").
//!
//! The kernel item row stride stays 72 f32: item word 70 remains the M268
//! text-metadata bitfield and word 71 stays reserved zero; the image-item
//! table carries the S2d per-item metadata instead.

use std::collections::HashMap;

use crate::{f32_bits_to_f64, DEFAULT_UV};

/// Resource input row stride in u32 words (64 B).
pub const RESOURCE_STRIDE_U32: usize = 16;
/// Maximum staged resource rows (`262,144` rows = 16 MiB of input words).
pub const MAX_RESOURCES: usize = 262_144;
/// `quad_kind` codes (resource row word 2).
pub const QUAD_KIND_STYLE: u32 = 0;
pub const QUAD_KIND_IMG: u32 = 1;
pub const QUAD_KIND_SVG: u32 = 2;
/// Resource row flag bits (word 11): bit 0 `uv_present`; bits 1..31 reserved.
pub const RESOURCE_FLAG_UV_PRESENT: u32 = 1;
pub const RESOURCE_FLAGS_KNOWN: u32 = 0x1;

/// S2d item role codes (appended after the M268 / M297 roles 9..12).
pub const ROLE_CODE_BACKGROUND_IMAGE: f64 = 13.0;
pub const ROLE_CODE_IMAGE: f64 = 14.0;
pub const ROLE_CODE_SVG: f64 = 15.0;

/// `RENDER_KIND.TEXTURE_QUAD` from `src/air-contracts/instance-layout.mjs`.
pub const KIND_TEXTURE_QUAD: f64 = 4.0;

/// Object-fit codes (UST1 `ImagesRow.object_fit`, `SIDE_V2_OBJECT_FIT`).
pub const OBJECT_FIT_UNSET: u32 = 0;
pub const OBJECT_FIT_FILL: u32 = 1;
pub const OBJECT_FIT_CONTAIN: u32 = 2;
pub const OBJECT_FIT_COVER: u32 = 3;
pub const OBJECT_FIT_NONE: u32 = 4;
pub const OBJECT_FIT_SCALE_DOWN: u32 = 5;

/// Image-item output table row stride in f32 words (48 B):
/// `[itemIndex, nodeId, role, resourceRow, resourceId, layerIndex, layerCount,
/// objectFit, flags, pseudo, 0, 0]`.
pub const IMAGE_ITEM_STRIDE_FLOATS: usize = 12;
pub const IMAGE_ITEM_OFF_ITEM_INDEX: usize = 0;
pub const IMAGE_ITEM_OFF_NODE_ID: usize = 1;
pub const IMAGE_ITEM_OFF_ROLE: usize = 2;
pub const IMAGE_ITEM_OFF_RESOURCE_ROW: usize = 3;
pub const IMAGE_ITEM_OFF_RESOURCE_ID: usize = 4;
pub const IMAGE_ITEM_OFF_LAYER_INDEX: usize = 5;
pub const IMAGE_ITEM_OFF_LAYER_COUNT: usize = 6;
pub const IMAGE_ITEM_OFF_OBJECT_FIT: usize = 7;
pub const IMAGE_ITEM_OFF_FLAGS: usize = 8;
pub const IMAGE_ITEM_OFF_PSEUDO: usize = 9;

/// Image-item table flag bits (word 8, f32-exact integer bitmask):
/// bit 0 object-fit geometry applied (IMG item with resolved geometry),
/// bit 1 legacy background-image placeholder (no matching resource row, page-0
/// quad), bit 2 inline SVG quad, bit 3 backgroundLayers url layer item.
pub const IMAGE_ITEM_FLAG_OBJECT_FIT_GEOMETRY: u32 = 1 << 0;
pub const IMAGE_ITEM_FLAG_PLACEHOLDER: u32 = 1 << 1;
pub const IMAGE_ITEM_FLAG_SVG: u32 = 1 << 2;
pub const IMAGE_ITEM_FLAG_LAYER: u32 = 1 << 3;

/// Stable protocol error codes for resource / images-row validation.
pub const ERR_RESOURCE_ROW_INVALID: &str = "resource-row-invalid";
pub const ERR_RESOURCE_DUPLICATE: &str = "resource-duplicate";
pub const ERR_RESOURCE_LIMIT: &str = "resource-limit-exceeded";
pub const ERR_RESOURCE_STRING_REF: &str = "resource-string-ref-out-of-range";
pub const ERR_IMAGES_ROW_INVALID: &str = "images-row-invalid";

/// One parsed resource row (staged by `air_render_set_resources`).
#[derive(Debug, Clone, PartialEq)]
pub struct ResourceRow {
    pub resource_id: u32,
    pub node_id: i32,
    pub quad_kind: u32,
    pub texture_ref: f64,
    pub page: f64,
    /// Resolved uv rect (flags bit 0 clear -> `DEFAULT_UV`).
    pub uv: [f64; 4],
    pub uv_present: bool,
    /// Positive finite `[naturalW, naturalH]`, or `None` when either is 0 /
    /// non-positive (JS `positiveFinite` -> unknown natural size).
    pub natural: Option<[f64; 2]>,
}

/// Parsed resource input table plus the two lookup maps (by UST1 StringId and
/// by `(node_id, quad_kind)` node binding).
#[derive(Debug, Clone, PartialEq)]
pub struct ResourceTable {
    pub rows: Vec<ResourceRow>,
    /// 1-based `resource_id` -> 0-based row index.
    pub by_resource_id: HashMap<u32, usize>,
    /// `(node_id, quad_kind)` -> 0-based row index (quad_kind 1 / 2 only).
    pub by_node: HashMap<(i32, u32), usize>,
}

/// A resource resolved for emission. `row_id == 0` is the legacy
/// background-image placeholder (no matching resource row: page 0,
/// texture_ref 0, default uv, no natural size).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ResolvedResource {
    pub row_id: u32,
    pub resource_id: u32,
    pub texture_ref: f64,
    pub page: f64,
    pub uv: Option<[f64; 4]>,
    pub natural: Option<[f64; 2]>,
}

impl ResolvedResource {
    pub fn from_table(table: &ResourceTable, index: usize) -> Self {
        let row = &table.rows[index];
        ResolvedResource {
            row_id: (index + 1) as u32,
            resource_id: row.resource_id,
            texture_ref: row.texture_ref,
            page: row.page,
            uv: if row.uv_present { Some(row.uv) } else { None },
            natural: row.natural,
        }
    }

    pub fn placeholder(resource_id: u32) -> Self {
        ResolvedResource {
            row_id: 0,
            resource_id,
            texture_ref: 0.0,
            page: 0.0,
            uv: None,
            natural: None,
        }
    }

    pub fn uv_or_default(&self) -> [f64; 4] {
        self.uv.unwrap_or(DEFAULT_UV)
    }
}

impl ResourceTable {
    pub fn by_resource_id(&self, resource_id: u32) -> Option<ResolvedResource> {
        if resource_id == 0 {
            return None;
        }
        let index = *self.by_resource_id.get(&resource_id)?;
        Some(ResolvedResource::from_table(self, index))
    }

    pub fn by_node(&self, node_id: i32, quad_kind: u32) -> Option<ResolvedResource> {
        if node_id < 0 {
            return None;
        }
        let index = *self.by_node.get(&(node_id, quad_kind))?;
        Some(ResolvedResource::from_table(self, index))
    }
}

fn f32_word_finite(word: u32) -> Option<f64> {
    let value = f32_bits_to_f64(word);
    if value.is_finite() {
        Some(value)
    } else {
        None
    }
}

/// Validate and parse the `air_render_set_resources` row words (stride 16
/// u32). Fail-closed protocol errors:
///
/// - length not a multiple of 16 or any malformed word -> `resource-row-invalid`
///   (reserved words 12..15 non-zero, unknown flag bits, `quad_kind > 2`,
///   `quad_kind` 1/2 with `node_id < 0`, `quad_kind` 0 with `node_id != -1`,
///   non-finite uv / natural floats),
/// - row count above [`MAX_RESOURCES`] -> `resource-limit-exceeded`,
/// - duplicate non-zero `resource_id` -> `resource-duplicate`,
/// - duplicate `(node_id, quad_kind)` binding (quad_kind 1/2) ->
///   `resource-duplicate`.
pub fn parse_resources(words: &[u32]) -> Result<ResourceTable, &'static str> {
    if words.len() % RESOURCE_STRIDE_U32 != 0 {
        return Err(ERR_RESOURCE_ROW_INVALID);
    }
    let row_count = words.len() / RESOURCE_STRIDE_U32;
    if row_count > MAX_RESOURCES {
        return Err(ERR_RESOURCE_LIMIT);
    }
    let mut rows = Vec::with_capacity(row_count);
    let mut by_resource_id: HashMap<u32, usize> = HashMap::new();
    let mut by_node: HashMap<(i32, u32), usize> = HashMap::new();
    for (index, row) in words.chunks_exact(RESOURCE_STRIDE_U32).enumerate() {
        let resource_id = row[0];
        let node_id = row[1] as i32;
        let quad_kind = row[2];
        let flags = row[11];
        if flags & !RESOURCE_FLAGS_KNOWN != 0 {
            return Err(ERR_RESOURCE_ROW_INVALID);
        }
        if row[12] != 0 || row[13] != 0 || row[14] != 0 || row[15] != 0 {
            return Err(ERR_RESOURCE_ROW_INVALID);
        }
        if quad_kind > QUAD_KIND_SVG {
            return Err(ERR_RESOURCE_ROW_INVALID);
        }
        if quad_kind == QUAD_KIND_STYLE {
            if node_id != -1 {
                return Err(ERR_RESOURCE_ROW_INVALID);
            }
        } else if node_id < 0 {
            return Err(ERR_RESOURCE_ROW_INVALID);
        }
        let uv_present = flags & RESOURCE_FLAG_UV_PRESENT != 0;
        let mut uv = DEFAULT_UV;
        if uv_present {
            let mut parsed = [0.0f64; 4];
            for (i, slot) in parsed.iter_mut().enumerate() {
                *slot = match f32_word_finite(row[5 + i]) {
                    Some(v) => v,
                    None => return Err(ERR_RESOURCE_ROW_INVALID),
                };
            }
            uv = parsed;
        }
        let natural_w = match f32_word_finite(row[9]) {
            Some(v) => v,
            None => return Err(ERR_RESOURCE_ROW_INVALID),
        };
        let natural_h = match f32_word_finite(row[10]) {
            Some(v) => v,
            None => return Err(ERR_RESOURCE_ROW_INVALID),
        };
        let natural = if natural_w > 0.0 && natural_h > 0.0 {
            Some([natural_w, natural_h])
        } else {
            None
        };
        if resource_id != 0 && by_resource_id.contains_key(&resource_id) {
            return Err(ERR_RESOURCE_DUPLICATE);
        }
        if quad_kind != QUAD_KIND_STYLE && by_node.contains_key(&(node_id, quad_kind)) {
            return Err(ERR_RESOURCE_DUPLICATE);
        }
        if resource_id != 0 {
            by_resource_id.insert(resource_id, index);
        }
        if quad_kind != QUAD_KIND_STYLE {
            by_node.insert((node_id, quad_kind), index);
        }
        rows.push(ResourceRow {
            resource_id,
            node_id,
            quad_kind,
            texture_ref: row[3] as f64,
            page: row[4] as f64,
            uv,
            uv_present,
            natural,
        });
    }
    Ok(ResourceTable {
        rows,
        by_resource_id,
        by_node,
    })
}

/// Validate raw resource words without building the lookup maps; used by
/// `RenderSession::set_resources` so failed staging leaves the previous rows
/// untouched.
pub fn validate_resources(words: &[u32]) -> Result<(), &'static str> {
    parse_resources(words).map(|_| ())
}

// ---------------------------------------------------------------------------
// StyleRecord v2 word 119 ImagesRow decode
// ---------------------------------------------------------------------------

/// One CSS `<position>` token derived from an `Axis` field
/// (`v2AxisToken` in `src/air-runtime/render-plan.mjs`).
#[derive(Debug, Clone, PartialEq)]
pub enum PosToken {
    /// Keyword token: `left`, `right`, `top`, `bottom`, `center`, `start`,
    /// `end`.
    Keyword(&'static str),
    /// px length token.
    Px(f64),
    /// Percentage token (raw percent value, e.g. `50.0` for `50%`).
    Percent(f64),
    /// Length unit the object-position grammar cannot classify (em / rem /
    /// vw / vh / ch) — JS `classifyObjectPositionToken` returns `unknown`,
    /// which invalidates the value and falls back to centered 50% / 50%.
    Unknown,
}

/// Decoded `ImagesRow` (StyleRecord v2 word 119 side ref).
#[derive(Debug, Clone, PartialEq)]
pub struct DecodedImagesRow {
    pub resource_id: u32,
    /// `object_fit` code 0..5 (`SIDE_V2_OBJECT_FIT`).
    pub object_fit: u32,
    /// Object-position tokens (concatenated x-axis + y-axis tokens), or `None`
    /// when both axes are unset (CSS initial `50% 50%`).
    pub position_tokens: Option<Vec<PosToken>>,
    /// Whether the decoded axes string differs from the JS default
    /// `"50% 50%"` (`positionText !== DEFAULT_OBJECT_POSITION`).
    pub position_declares: bool,
}

fn keyword_name(code: u32) -> Option<&'static str> {
    match code {
        1 => Some("left"),
        2 => Some("right"),
        3 => Some("top"),
        4 => Some("bottom"),
        5 => Some("center"),
        _ => None,
    }
}

fn length_token(unit: u32, value: f64) -> Result<PosToken, &'static str> {
    if !value.is_finite() {
        return Err(ERR_IMAGES_ROW_INVALID);
    }
    match unit {
        1 => Ok(PosToken::Px(value)),
        2 => Ok(PosToken::Percent(value)),
        3 | 4 | 5 | 6 | 9 => Ok(PosToken::Unknown),
        // autoKeyword (7) and linear (8) are undecodable in JS
        // `v2LengthTokenFromRow` (not in `V2_LENGTH_UNIT_NAME`), so the row is
        // rejected fail-closed.
        _ => Err(ERR_IMAGES_ROW_INVALID),
    }
}

/// Convert one `Axis` into its token sequence (`None` = unset axis). Mirrors
/// JS `v2AxisToken`: keyword -> 1 token, length -> 1 token, edgeOffset ->
/// keyword + offset (2 tokens).
fn axis_tokens(axis: &audit_ust1::Axis) -> Result<Option<Vec<PosToken>>, &'static str> {
    match axis.kind {
        0 => Ok(None),
        1 => {
            let name = keyword_name(axis.keyword).ok_or(ERR_IMAGES_ROW_INVALID)?;
            Ok(Some(vec![PosToken::Keyword(name)]))
        }
        2 => Ok(Some(vec![length_token(axis.unit, axis.value as f64)?])),
        3 => {
            let name = keyword_name(axis.keyword).ok_or(ERR_IMAGES_ROW_INVALID)?;
            let offset = length_token(axis.unit, axis.value as f64)?;
            Ok(Some(vec![PosToken::Keyword(name), offset]))
        }
        _ => Err(ERR_IMAGES_ROW_INVALID),
    }
}

fn is_default_position_axis(axis: &audit_ust1::Axis) -> bool {
    // JS `v2AxisToken` renders a percent length axis as `${value}%`; the
    // default position string is `"50% 50%"` (percent 50 on both axes).
    axis.kind == 2 && axis.unit == 2 && (axis.value as f64) == 50.0
}

/// Decode a UST1 `ImagesRow` (StyleRecord v2 word 119) into the kernel's
/// object-fit / object-position input. Mirrors JS `v2ImagesRowDecoded` +
/// `v2ObjectPositionText`:
///
/// - unset object-fit (0) -> no fit; codes 1..5 map `fill / contain / cover /
///   none / scale-down`,
/// - both position axes unset -> default centered position,
/// - both axes set -> concatenated token sequence; `position_declares` is the
///   JS `positionText !== "50% 50%"` check,
/// - exactly one axis set or an undecodable axis unit -> protocol error
///   `images-row-invalid` (JS falls back to the legacy extras path; the
///   kernel has no extras channel and fails closed).
pub fn decode_images_row(row: &audit_ust1::ImagesRow) -> Result<DecodedImagesRow, &'static str> {
    if row.object_fit > OBJECT_FIT_SCALE_DOWN {
        return Err(ERR_IMAGES_ROW_INVALID);
    }
    let x = axis_tokens(&row.object_position_x)?;
    let y = axis_tokens(&row.object_position_y)?;
    match (x, y) {
        (None, None) => Ok(DecodedImagesRow {
            resource_id: row.resource_id,
            object_fit: row.object_fit,
            position_tokens: None,
            position_declares: false,
        }),
        (Some(x_tokens), Some(y_tokens)) => {
            let position_declares = !(is_default_position_axis(&row.object_position_x)
                && is_default_position_axis(&row.object_position_y));
            let mut tokens = x_tokens;
            tokens.extend(y_tokens);
            Ok(DecodedImagesRow {
                resource_id: row.resource_id,
                object_fit: row.object_fit,
                position_tokens: Some(tokens),
                position_declares,
            })
        }
        _ => Err(ERR_IMAGES_ROW_INVALID),
    }
}

// ---------------------------------------------------------------------------
// CSS <position> token grammar + object-fit geometry (JS oracle port)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TokenClass {
    X,
    Y,
    Flex,
    Len,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Spec {
    percent: Option<f64>,
    px: Option<f64>,
}

fn classify_token(token: &PosToken) -> TokenClass {
    match token {
        PosToken::Keyword(name) => match *name {
            "left" | "right" => TokenClass::X,
            "top" | "bottom" => TokenClass::Y,
            "center" | "start" | "end" => TokenClass::Flex,
            _ => TokenClass::Unknown,
        },
        PosToken::Px(_) | PosToken::Percent(_) => TokenClass::Len,
        PosToken::Unknown => TokenClass::Unknown,
    }
}

fn parse_position_token(token: &PosToken, axis: char) -> Option<Spec> {
    match token {
        PosToken::Keyword(name) => match *name {
            "left" if axis == 'x' => Some(Spec {
                percent: Some(0.0),
                px: None,
            }),
            "right" if axis == 'x' => Some(Spec {
                percent: Some(1.0),
                px: None,
            }),
            "top" if axis == 'y' => Some(Spec {
                percent: Some(0.0),
                px: None,
            }),
            "bottom" if axis == 'y' => Some(Spec {
                percent: Some(1.0),
                px: None,
            }),
            "start" => Some(Spec {
                percent: Some(0.0),
                px: None,
            }),
            "end" => Some(Spec {
                percent: Some(1.0),
                px: None,
            }),
            "center" => Some(Spec {
                percent: Some(0.5),
                px: None,
            }),
            _ => None,
        },
        PosToken::Percent(value) => {
            if value.is_finite() {
                Some(Spec {
                    percent: Some(value / 100.0),
                    px: None,
                })
            } else {
                None
            }
        }
        PosToken::Px(value) => {
            if value.is_finite() {
                Some(Spec {
                    percent: None,
                    px: Some(*value),
                })
            } else {
                None
            }
        }
        PosToken::Unknown => None,
    }
}

fn spec_to_offset(spec: Option<Spec>, free: f64) -> f64 {
    match spec {
        Some(spec) => {
            let percent = spec.percent.unwrap_or(0.0);
            let px = spec.px.unwrap_or(0.0);
            percent * free + px
        }
        None => free / 2.0,
    }
}

fn keyword_offset_spec(keyword: &PosToken, axis: char, offset: &PosToken) -> Option<Spec> {
    let offset_spec = parse_position_token(offset, axis)?;
    let base = parse_position_token(keyword, axis);
    let from_end = matches!(base, Some(spec) if spec.percent == Some(1.0));
    if let Some(percent) = offset_spec.percent {
        return Some(Spec {
            percent: Some(if from_end { 1.0 - percent } else { percent }),
            px: None,
        });
    }
    let px = offset_spec.px.unwrap_or(0.0);
    if from_end {
        Some(Spec {
            percent: Some(1.0),
            px: Some(-px),
        })
    } else {
        Some(Spec {
            percent: None,
            px: Some(px),
        })
    }
}

type PositionSpecs = (Option<Spec>, Option<Spec>);

fn position_two_value_specs(tokens: &[PosToken]) -> Option<PositionSpecs> {
    let classes = [classify_token(&tokens[0]), classify_token(&tokens[1])];
    if classes[0] != TokenClass::Len && classes[1] != TokenClass::Len {
        let mut x_spec = None;
        let mut y_spec = None;
        for i in 0..tokens.len() {
            match classes[i] {
                TokenClass::X => {
                    if x_spec.is_some() {
                        return None;
                    }
                    x_spec = parse_position_token(&tokens[i], 'x');
                }
                TokenClass::Y => {
                    if y_spec.is_some() {
                        return None;
                    }
                    y_spec = parse_position_token(&tokens[i], 'y');
                }
                _ => {}
            }
        }
        for i in 0..tokens.len() {
            if classes[i] != TokenClass::Flex {
                continue;
            }
            if x_spec.is_none() {
                x_spec = parse_position_token(&tokens[i], 'x');
            } else if y_spec.is_none() {
                y_spec = parse_position_token(&tokens[i], 'y');
            } else {
                return None;
            }
        }
        return Some((x_spec, y_spec));
    }
    if classes[0] == TokenClass::Y || classes[1] == TokenClass::X {
        return None;
    }
    Some((
        parse_position_token(&tokens[0], 'x'),
        parse_position_token(&tokens[1], 'y'),
    ))
}

fn position_four_value_specs(tokens: &[PosToken]) -> Option<PositionSpecs> {
    struct Group<'a> {
        keyword: &'a PosToken,
        class: TokenClass,
        offset: &'a PosToken,
    }
    let mut groups = Vec::with_capacity(2);
    let mut i = 0;
    while i < tokens.len() {
        let keyword = &tokens[i];
        let class = classify_token(keyword);
        if !matches!(class, TokenClass::X | TokenClass::Y | TokenClass::Flex) {
            return None;
        }
        if matches!(keyword, PosToken::Keyword("center")) {
            return None;
        }
        if classify_token(&tokens[i + 1]) != TokenClass::Len {
            return None;
        }
        groups.push(Group {
            keyword,
            class,
            offset: &tokens[i + 1],
        });
        i += 2;
    }
    let mut x_spec = None;
    let mut y_spec = None;
    let mut flex_groups: Vec<&Group> = Vec::new();
    for group in &groups {
        if group.class == TokenClass::Flex {
            flex_groups.push(group);
            continue;
        }
        let axis = if group.class == TokenClass::X { 'x' } else { 'y' };
        let spec = keyword_offset_spec(group.keyword, axis, group.offset)?;
        if axis == 'x' {
            if x_spec.is_some() {
                return None;
            }
            x_spec = Some(spec);
        } else {
            if y_spec.is_some() {
                return None;
            }
            y_spec = Some(spec);
        }
    }
    for group in flex_groups {
        let axis = if x_spec.is_none() { 'x' } else { 'y' };
        let spec = keyword_offset_spec(group.keyword, axis, group.offset)?;
        if axis == 'x' {
            x_spec = Some(spec);
        } else {
            y_spec = Some(spec);
        }
    }
    if x_spec.is_none() || y_spec.is_none() {
        return None;
    }
    Some((x_spec, y_spec))
}

fn position_token_sequence_specs(tokens: &[PosToken]) -> Option<PositionSpecs> {
    if tokens.is_empty() {
        return None;
    }
    if tokens
        .iter()
        .any(|token| classify_token(token) == TokenClass::Unknown)
    {
        return None;
    }
    match tokens.len() {
        1 => {
            if classify_token(&tokens[0]) == TokenClass::Y {
                Some((None, parse_position_token(&tokens[0], 'y')))
            } else {
                Some((parse_position_token(&tokens[0], 'x'), None))
            }
        }
        2 => position_two_value_specs(tokens),
        4 => position_four_value_specs(tokens),
        _ => None,
    }
}

/// Mirrors JS `objectPositionOffsets` + `offsetsFromPositionSpecs`: percent
/// resolves against `content - concrete`, px offsets from the content-box
/// start; invalid token sequences fall back to the centered 50% / 50%.
pub fn object_position_offsets(
    tokens: Option<&[PosToken]>,
    content_w: f64,
    content_h: f64,
    concrete_w: f64,
    concrete_h: f64,
) -> (f64, f64) {
    let free_x = content_w - concrete_w;
    let free_y = content_h - concrete_h;
    let fallback = (free_x / 2.0, free_y / 2.0);
    let Some(tokens) = tokens else {
        return fallback;
    };
    let Some((x_spec, y_spec)) = position_token_sequence_specs(tokens) else {
        return fallback;
    };
    (spec_to_offset(x_spec, free_x), spec_to_offset(y_spec, free_y))
}

/// Resolved IMG `object-fit` geometry (JS `resolveObjectFitGeometry`):
/// visible layout rect, content rect and UV mapped inside `resource_uv`.
#[derive(Debug, Clone, PartialEq)]
pub struct ObjectFitGeometry {
    pub rect: [f64; 4],
    pub content_rect: [f64; 4],
    pub uv: [f64; 4],
}

/// Port of JS `resolveObjectFitGeometry` (`render-plan.mjs:3906-3965`).
/// Returns `None` when the fit code is invalid, the content box is not
/// positive, or the natural size is unknown -> callers emit the legacy
/// full-image quad.
pub fn resolve_object_fit_geometry(
    fit_code: u32,
    position_tokens: Option<&[PosToken]>,
    content_rect: [f64; 4],
    natural: [f64; 2],
    resource_uv: [f64; 4],
) -> Option<ObjectFitGeometry> {
    if !(OBJECT_FIT_FILL..=OBJECT_FIT_SCALE_DOWN).contains(&fit_code) {
        return None;
    }
    let content = content_rect;
    if !(content[2] > 0.0) || !(content[3] > 0.0) {
        return None;
    }
    if !(natural[0] > 0.0) || !(natural[1] > 0.0) {
        return None;
    }
    let resource_uv = if resource_uv.iter().all(|v| v.is_finite()) {
        resource_uv
    } else {
        DEFAULT_UV
    };
    let u_span = resource_uv[2] - resource_uv[0];
    let v_span = resource_uv[3] - resource_uv[1];
    let natural_w = natural[0];
    let natural_h = natural[1];
    let scale_min = (content[2] / natural_w).min(content[3] / natural_h);
    let (concrete_w, concrete_h) = match fit_code {
        OBJECT_FIT_FILL => (content[2], content[3]),
        OBJECT_FIT_NONE => (natural_w, natural_h),
        OBJECT_FIT_CONTAIN => (natural_w * scale_min, natural_h * scale_min),
        OBJECT_FIT_SCALE_DOWN => {
            let scale = scale_min.min(1.0);
            (natural_w * scale, natural_h * scale)
        }
        _ => {
            let scale = (content[2] / natural_w).max(content[3] / natural_h);
            (natural_w * scale, natural_h * scale)
        }
    };
    let (off_x, off_y) = object_position_offsets(
        position_tokens,
        content[2],
        content[3],
        concrete_w,
        concrete_h,
    );
    let x = content[0] + off_x;
    let y = content[1] + off_y;
    let crop_left = (content[0] - x).max(0.0);
    let crop_top = (content[1] - y).max(0.0);
    let crop_right = (x + concrete_w - (content[0] + content[2])).max(0.0);
    let crop_bottom = (y + concrete_h - (content[1] + content[3])).max(0.0);
    let visible_w = (concrete_w - crop_left - crop_right).max(0.0);
    let visible_h = (concrete_h - crop_top - crop_bottom).max(0.0);
    let frac_x0 = if concrete_w > 0.0 {
        crop_left / concrete_w
    } else {
        0.0
    };
    let frac_y0 = if concrete_h > 0.0 {
        crop_top / concrete_h
    } else {
        0.0
    };
    let frac_x1 = if concrete_w > 0.0 {
        (crop_left + visible_w) / concrete_w
    } else {
        1.0
    };
    let frac_y1 = if concrete_h > 0.0 {
        (crop_top + visible_h) / concrete_h
    } else {
        1.0
    };
    Some(ObjectFitGeometry {
        rect: [
            x + crop_left,
            y + crop_top,
            visible_w,
            visible_h,
        ],
        content_rect: content,
        uv: [
            resource_uv[0] + frac_x0 * u_span,
            resource_uv[1] + frac_y0 * v_span,
            resource_uv[0] + frac_x1 * u_span,
            resource_uv[1] + frac_y1 * v_span,
        ],
    })
}

// ---------------------------------------------------------------------------
// Image-item output descriptor rows
// ---------------------------------------------------------------------------

/// One emitted `TEXTURE_QUAD` item descriptor, serialized to the image-item
/// output table (`air_render_image_item_count` / `_ptr` / `_stride_floats`).
#[derive(Debug, Clone, PartialEq)]
pub struct ImageItemRecord {
    pub item_index: u32,
    pub node_id: i32,
    /// Role code: 13 background-image, 14 image, 15 svg.
    pub role: u32,
    /// 1-based resource row id (0 = legacy background-image placeholder).
    pub resource_row: u32,
    /// UST1 StringId the item resolved from (0 = none).
    pub resource_id: u32,
    /// 0-based backgroundLayers layer index (0 when not a layer item).
    pub layer_index: u32,
    /// backgroundLayers row layer count (0 when not a layer item).
    pub layer_count: u32,
    /// `object_fit` code when bit 0 of `flags` is set (0 otherwise).
    pub object_fit: u32,
    /// `IMAGE_ITEM_FLAG_*` bitmask.
    pub flags: u32,
    /// Pseudo code (0 non-pseudo, 1 `::before`, 2 `::after`).
    pub pseudo: u32,
}

impl ImageItemRecord {
    pub fn write_row(&self, out: &mut Vec<f32>) {
        out.extend_from_slice(&[
            crate::out_f32(self.item_index as f64),
            crate::out_f32(self.node_id as f64),
            crate::out_f32(self.role as f64),
            crate::out_f32(self.resource_row as f64),
            crate::out_f32(self.resource_id as f64),
            crate::out_f32(self.layer_index as f64),
            crate::out_f32(self.layer_count as f64),
            crate::out_f32(self.object_fit as f64),
            crate::out_f32(self.flags as f64),
            crate::out_f32(self.pseudo as f64),
            0.0,
            0.0,
        ]);
    }
}
