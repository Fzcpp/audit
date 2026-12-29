//! StyleRecord v2 hit-relevant word decoding (128 u32 words = 512 B).
//!
//! Word indices mirror `src/air-contracts/style-record-v2.mjs` and
//! `crates/audit-render-plan-kernel/src/style.rs`. Rows are computed styles:
//! CSS inheritance is already baked into the computed values, so the hit
//! kernel reads `visibility` / `pointer-events` directly (no JS raw-object
//! tri-state). Rev 0 and rev 1 records are strict-decoded fail-closed:
//! rev 0 requires words 120..127 zero; rev 1 validates the extension words
//! 120..125 and requires reserved words 126..127 zero.

use crate::{
    f32_word_to_f64, STATUS_HIT1_BAD_ROW, STATUS_HIT1_NON_FINITE_GEOMETRY,
};

pub const STYLE_V2_STRIDE_WORDS: usize = 128;

pub const WORD_SCHEMA_REV: usize = 0;
pub const WORD_DISPLAY: usize = 1;
pub const WORD_POSITION: usize = 2;
pub const WORD_OVERFLOW: usize = 4;
pub const WORD_OVERFLOW_X: usize = 5;
pub const WORD_OVERFLOW_Y: usize = 6;
pub const WORD_Z_INDEX_KIND: usize = 81;
pub const WORD_Z_INDEX_VALUE: usize = 82;
pub const WORD_OPACITY_KIND: usize = 83;
pub const WORD_OPACITY_VALUE: usize = 84;
pub const WORD_VISIBILITY: usize = 87;
pub const WORD_POINTER_EVENTS: usize = 88;
pub const WORD_BORDER_RADIUS_TL: usize = 101;
pub const WORD_TRANSFORM_REF: usize = 110;
pub const WORD_REV0_RESERVED_FIRST: usize = 120;

pub const STYLE_SCHEMA_REV: u32 = 0;
pub const STYLE_SCHEMA_REV_V1: u32 = 1;

pub const WORD_REV1_DISPLAY_OVERRIDE: usize = 120;
pub const WORD_REV1_TEXT_OVERFLOW: usize = 121;
pub const WORD_REV1_VERTICAL_ALIGN_UNIT: usize = 122;
pub const WORD_REV1_VERTICAL_ALIGN_VALUE: usize = 123;
pub const WORD_REV1_FONT_CHAIN_ID: usize = 124;
pub const WORD_REV1_TRANSFORM_PCT_FLAGS: usize = 125;
pub const WORD_REV1_RESERVED_FIRST: usize = 126;

pub const REV1_DISPLAY_OVERRIDE_MAX: u32 = 21;
pub const REV1_TEXT_OVERFLOW_MAX: u32 = 2;
pub const REV1_VERTICAL_ALIGN_UNIT_MAX: u32 = 6;
pub const REV1_TRANSFORM_PCT_MASK: u32 = 0x0f;

/// V2 base display keyword codes (`V2_DISPLAY`): 0 unset, 1 none,
/// 2 block, 3 inline, 4 inline-block, 5 flex, 6 inline-flex, 7 grid,
/// 8 inline-grid, 9 table, 10 list-item, 11 contents, 12 inline-table,
/// 13 table-cell, 14 flow-root.
pub const DISPLAY_MAX_CODE: u32 = 14;
pub const DISPLAY_NONE_CODE: u32 = 1;
pub const DISPLAY_CONTENTS_CODE: u32 = 11;
/// Rev1 word 120 displayOverride codes: 0 unset, 1 none, 2 block, 3 inline,
/// 4 inline-block, 5 flex, 6 inline-flex, 7 grid, 8 inline-grid, 9 table,
/// 10 inline-table, 11 list-item, 12 contents, 13 flow-root, 14 table-row,
/// 15 table-row-group, 16 table-header-group, 17 table-footer-group,
/// 18 table-caption, 19 table-column, 20 table-column-group, 21 table-cell.
pub const DISPLAY_OVERRIDE_NONE_CODE: u32 = 1;
pub const DISPLAY_OVERRIDE_CONTENTS_CODE: u32 = 12;

pub const POSITION_MAX_CODE: u32 = 5;
pub const POSITION_STATIC_CODE: u32 = 1;

pub const OVERFLOW_MAX_CODE: u32 = 5;
pub const OVERFLOW_VISIBLE_CODE: u32 = 1;

pub const VISIBILITY_MAX_CODE: u32 = 2;
pub const POINTER_EVENTS_MAX_CODE: u32 = 1;

/// Decoded hit-relevant view of one StyleRecord v2 row.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HitStyle {
    pub display_none: bool,
    pub display_contents: bool,
    pub display_specified: bool,
    /// Own display is in the flex/grid family (flex, inline-flex, grid,
    /// inline-grid) — the CSS flex/grid item z-index exception.
    pub display_flex_grid: bool,
    /// 0 unset, 1 static, 2 relative, 3 absolute, 4 fixed, 5 sticky.
    pub position: u8,
    pub overflow_clip_x: bool,
    pub overflow_clip_y: bool,
    pub z_index: i32,
    pub opacity: f64,
    pub visibility_hidden: bool,
    pub pointer_events_none: bool,
    /// [TL, TR, BR, BL] non-negative CSS px radii (f32-widened).
    pub radius: [f64; 4],
    /// StyleRecord v2 word 110 `TRANSFORM_REF` present (non-zero and not
    /// `AUX_NONE`), a stacking-context marker for the hit kernel.
    pub transform_ref_present: bool,
}

impl HitStyle {
    /// Empty/default computed style (used when a node has no style row).
    pub const EMPTY: HitStyle = HitStyle {
        display_none: false,
        display_contents: false,
        display_specified: false,
        display_flex_grid: false,
        position: 0,
        overflow_clip_x: false,
        overflow_clip_y: false,
        z_index: 0,
        opacity: 1.0,
        visibility_hidden: false,
        pointer_events_none: false,
        radius: [0.0; 4],
        transform_ref_present: false,
    };
}

fn display_flex_grid(code: u32) -> bool {
    matches!(code, 5 | 6 | 7 | 8)
}

fn decode_overflow(row: &[u32], word: usize, fallback: u32) -> Result<u32, u32> {
    let raw = row[word];
    if raw > OVERFLOW_MAX_CODE {
        return Err(STATUS_HIT1_BAD_ROW);
    }
    Ok(if raw == 0 { fallback } else { raw })
}

/// Decode and validate one StyleRecord v2 row (rev0 or rev1) for hit-test
/// semantics. Returns a typed status code on any violation.
pub fn decode_style(row: &[u32]) -> Result<HitStyle, u32> {
    if row.len() < STYLE_V2_STRIDE_WORDS {
        return Err(STATUS_HIT1_BAD_ROW);
    }
    let schema_rev = row[WORD_SCHEMA_REV];
    match schema_rev {
        STYLE_SCHEMA_REV => {
            for &word in &row[WORD_REV0_RESERVED_FIRST..STYLE_V2_STRIDE_WORDS] {
                if word != 0 {
                    return Err(STATUS_HIT1_BAD_ROW);
                }
            }
        }
        STYLE_SCHEMA_REV_V1 => {
            if row[WORD_REV1_RESERVED_FIRST] != 0 || row[WORD_REV1_RESERVED_FIRST + 1] != 0 {
                return Err(STATUS_HIT1_BAD_ROW);
            }
            if row[WORD_REV1_DISPLAY_OVERRIDE] > REV1_DISPLAY_OVERRIDE_MAX {
                return Err(STATUS_HIT1_BAD_ROW);
            }
            if row[WORD_REV1_TEXT_OVERFLOW] > REV1_TEXT_OVERFLOW_MAX {
                return Err(STATUS_HIT1_BAD_ROW);
            }
            let unit = row[WORD_REV1_VERTICAL_ALIGN_UNIT];
            if unit > REV1_VERTICAL_ALIGN_UNIT_MAX {
                return Err(STATUS_HIT1_BAD_ROW);
            }
            let value_bits = row[WORD_REV1_VERTICAL_ALIGN_VALUE];
            if unit == 0 {
                if value_bits != 0 {
                    return Err(STATUS_HIT1_BAD_ROW);
                }
            } else if !f32_word_to_f64(value_bits).is_finite() {
                return Err(STATUS_HIT1_BAD_ROW);
            }
            if row[WORD_REV1_TRANSFORM_PCT_FLAGS] > REV1_TRANSFORM_PCT_MASK {
                return Err(STATUS_HIT1_BAD_ROW);
            }
            // Word 124 fontChainId has no registry bound in the hit slice.
            let _ = row[WORD_REV1_FONT_CHAIN_ID];
        }
        _ => return Err(STATUS_HIT1_BAD_ROW),
    }

    let base_display = row[WORD_DISPLAY];
    if base_display > DISPLAY_MAX_CODE {
        return Err(STATUS_HIT1_BAD_ROW);
    }
    let override_code = if schema_rev == STYLE_SCHEMA_REV_V1 {
        row[WORD_REV1_DISPLAY_OVERRIDE]
    } else {
        0
    };
    let (display_none, display_contents, display_flex_grid, display_specified) = if override_code
        != 0
    {
        (
            override_code == DISPLAY_OVERRIDE_NONE_CODE,
            override_code == DISPLAY_OVERRIDE_CONTENTS_CODE,
            display_flex_grid(override_code),
            true,
        )
    } else {
        (
            base_display == DISPLAY_NONE_CODE,
            base_display == DISPLAY_CONTENTS_CODE,
            display_flex_grid(base_display),
            base_display != 0,
        )
    };

    let position = row[WORD_POSITION];
    if position > POSITION_MAX_CODE {
        return Err(STATUS_HIT1_BAD_ROW);
    }

    let overflow = if row[WORD_OVERFLOW] > OVERFLOW_MAX_CODE {
        return Err(STATUS_HIT1_BAD_ROW);
    } else if row[WORD_OVERFLOW] == 0 {
        OVERFLOW_VISIBLE_CODE
    } else {
        row[WORD_OVERFLOW]
    };
    let overflow_x = decode_overflow(row, WORD_OVERFLOW_X, overflow)?;
    let overflow_y = decode_overflow(row, WORD_OVERFLOW_Y, overflow)?;
    let overflow_clip_x = overflow_x != OVERFLOW_VISIBLE_CODE;
    let overflow_clip_y = overflow_y != OVERFLOW_VISIBLE_CODE;

    let z_index = match row[WORD_Z_INDEX_KIND] {
        0 | 2 => 0,
        1 => row[WORD_Z_INDEX_VALUE] as i32,
        _ => return Err(STATUS_HIT1_BAD_ROW),
    };

    let opacity = match row[WORD_OPACITY_KIND] {
        0 => 1.0,
        1 => {
            let v = f32_word_to_f64(row[WORD_OPACITY_VALUE]);
            if !v.is_finite() {
                return Err(STATUS_HIT1_BAD_ROW);
            }
            if v.is_nan() || v < 0.0 {
                0.0
            } else if v > 1.0 {
                1.0
            } else {
                v
            }
        }
        _ => return Err(STATUS_HIT1_BAD_ROW),
    };

    let visibility = row[WORD_VISIBILITY];
    if visibility > VISIBILITY_MAX_CODE {
        return Err(STATUS_HIT1_BAD_ROW);
    }
    let visibility_hidden = visibility == 1 || visibility == 2;

    let pointer = row[WORD_POINTER_EVENTS];
    if pointer > POINTER_EVENTS_MAX_CODE {
        return Err(STATUS_HIT1_BAD_ROW);
    }
    let pointer_events_none = pointer == 1;

    let mut radius = [0.0f64; 4];
    for (i, slot) in radius.iter_mut().enumerate() {
        let v = f32_word_to_f64(row[WORD_BORDER_RADIUS_TL + i]);
        if !v.is_finite() {
            return Err(STATUS_HIT1_NON_FINITE_GEOMETRY);
        }
        *slot = if v > 0.0 { v } else { 0.0 };
    }

    let transform_ref = row[WORD_TRANSFORM_REF];
    let transform_ref_present = transform_ref != 0 && transform_ref != crate::HIT1_AUX_NONE;

    Ok(HitStyle {
        display_none,
        display_contents,
        display_specified,
        display_flex_grid,
        position: position as u8,
        overflow_clip_x,
        overflow_clip_y,
        z_index,
        opacity,
        visibility_hidden,
        pointer_events_none,
        radius,
        transform_ref_present,
    })
}
