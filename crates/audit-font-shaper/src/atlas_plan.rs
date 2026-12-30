//! M395 RES-1: default-off glyph-atlas shelf-packing planner (`atlas-plan`
//! Cargo feature).
//!
//! Pure integer Rust port of the canonical JS glyph page shelf allocator
//! (`src/air-texture/atlas-dirty.mjs` `createGlyphPageSurface.alloc`) plus the
//! multi-page glyph allocation loop of `src/air-font/glyph-atlas.mjs`
//! (`addGlyph` -> `ensureSpaceFor` / `fitsBlankPage`) for a fresh atlas
//! (`overflowPolicy: 'fail'`, no preset pages, no LRU eviction). The JS
//! implementation stays the oracle and the production default path; this
//! module only ships additive `fs_atlas_*` wasm exports behind the
//! default-off `atlas-plan` feature so the default
//! `dist/audit_font_shaper.wasm` surface (15 `fs_*` functions / 18 exports)
//! is unchanged. The feature profile artifact lives in
//! `dist-atlas-plan/audit_font_shaper.wasm` (see `ATLAS_PLAN_ABI.md`).
//!
//! # ABI (`atlas-plan` profile artifact only)
//!
//! Request staging reuses this crate's shared `audit-arena` Font slot
//! protocol: call `fs_input_ensure_capacity(glyph_count * 8)` and write
//! `glyph_count` little-endian `u32` pairs `[width, height]` at
//! `fs_input_ptr()` (8 bytes per glyph, in input order).
//!
//! - `fs_atlas_plan(page_width, page_height, padding, gap, max_pages, glyph_count) -> i32`
//!   reads the staged pairs and plans every placement in input order. Returns
//!   `0` on success or a negative fail-closed code:
//!   `-1` invalid params (page dims `0` or `> 0x7fff_ffff`, `max_pages == 0`,
//!   or page dims + padding + gap that cannot be represented as `u32`),
//!   `-2` `glyph_count > ATLAS_PLAN_MAX_GLYPHS`,
//!   `-3` staged input too short / unavailable (fail-closed `staged_slice`),
//!   `-4` allocation failure. On any failure the output buffer is cleared
//!   (`fs_atlas_plan_output_len() == 0`).
//! - Output buffer (owned `Vec<u32>`, read through `fs_atlas_plan_output_ptr()`
//!   and `fs_atlas_plan_output_len()`; valid until the next `fs_atlas_plan`
//!   call, which overwrites it):
//!   - header `3` words: `[page_count, placed_count, failed_count]`
//!   - `glyph_count` glyph records x `4` words: `[page_index, x, y, status]`
//!     with `status` `0` placed, `1` glyph-too-large, `2` max-pages
//!   - `page_count` page records x `3` words:
//!     `[cursor_x, cursor_y, shelf_height]` (final shelf state after the whole
//!     request sequence)
//!
//! # Parity contract
//!
//! For a fresh atlas the planner reproduces `createGlyphAtlas` +
//! `addGlyph` byte-for-byte: glyphs are placed by scanning pages from the
//! last one back to the first (the `ensureSpaceFor` reverse order), wrapping
//! the shelf exactly like `alloc` (`nextX + w > pageWidth - padding &&
//! nextX > padding`), creating a page only when no existing page fits and
//! `pages < maxPages`, and reporting `glyph-too-large` / `max-pages` without
//! touching shelf state (so later glyphs continue from the same cursor).
//! Zero-size glyphs (`width == 0 || height == 0`) never consume shelf space
//! and are recorded at `(0, 0)` on the last page (creating the first page
//! when the atlas has none yet).
//!
//! # Memory safety
//!
//! Input bytes are read only through the crate's fail-closed
//! `FontSlotWindow::staged_slice` window check (null / misaligned /
//! out-of-slot / truncated are rejected); shared input is never adopted with
//! `Vec::from_raw_parts`. Internal vectors and the output buffer reserve with
//! `try_reserve_exact` and fail closed (`-4` / `PlanError::Allocation`)
//! instead of aborting the `panic = "abort"` wasm build. Arithmetic runs in
//! `i64` (JS number semantics) and every emitted word is a validated `u32`.

use std::cell::RefCell;

/// Largest accepted page dimension / padding / gap (`0x7fff_ffff`, the JS
/// `clampInt` upper bound for atlas coordinates).
pub const ATLAS_PLAN_MAX_DIM: u32 = 0x7fff_ffff;

/// Safety cap on one plan request (`glyph_count`); keeps the staged input
/// (`8 * count` bytes) and the output buffer (`~7 * count` words) bounded.
pub const ATLAS_PLAN_MAX_GLYPHS: usize = 1 << 18;

/// Output buffer header length in `u32` words:
/// `[page_count, placed_count, failed_count]`.
pub const ATLAS_PLAN_OUTPUT_HEADER_WORDS: usize = 3;

/// Output words per glyph record: `[page_index, x, y, status]`.
pub const ATLAS_PLAN_GLYPH_WORDS: usize = 4;

/// Output words per page record: `[cursor_x, cursor_y, shelf_height]`.
pub const ATLAS_PLAN_PAGE_WORDS: usize = 3;

/// Bytes staged per glyph request pair: `[width: u32, height: u32]`.
pub const ATLAS_PLAN_REQUEST_BYTES_PER_GLYPH: usize = 8;

/// `fs_atlas_plan` success return code.
pub const ATLAS_PLAN_OK: i32 = 0;
/// `fs_atlas_plan` fail-closed: invalid page/padding/gap/max_pages params.
pub const ATLAS_PLAN_ERR_INVALID_PARAMS: i32 = -1;
/// `fs_atlas_plan` fail-closed: `glyph_count > ATLAS_PLAN_MAX_GLYPHS`.
pub const ATLAS_PLAN_ERR_TOO_MANY_GLYPHS: i32 = -2;
/// `fs_atlas_plan` fail-closed: staged input window missing or too short.
pub const ATLAS_PLAN_ERR_INPUT_UNAVAILABLE: i32 = -3;
/// `fs_atlas_plan` fail-closed: internal allocation failure.
pub const ATLAS_PLAN_ERR_ALLOCATION: i32 = -4;

/// Per-glyph plan outcome (matches the JS `glyph-atlas.mjs` add-error codes).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum GlyphPlanStatus {
    /// Placed on `page_index` at `(x, y)`.
    Placed = 0,
    /// `glyph-too-large`: does not fit an empty page.
    GlyphTooLarge = 1,
    /// `max-pages`: no page had room and `max_pages` was reached.
    MaxPages = 2,
}

/// One page's live shelf cursor state (`atlas-dirty.mjs` shelf object).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct ShelfState {
    pub cursor_x: u32,
    pub cursor_y: u32,
    pub shelf_height: u32,
}

/// Fresh-atlas planning parameters.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AtlasPlanParams {
    pub page_width: u32,
    pub page_height: u32,
    pub padding: u32,
    pub gap: u32,
    pub max_pages: u32,
}

/// Planning failure (fail-closed; never a panic).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlanError {
    /// Page dims / padding / gap / max_pages outside the representable range.
    InvalidParams,
    /// Request count above [`ATLAS_PLAN_MAX_GLYPHS`].
    TooManyGlyphs,
    /// Internal `try_reserve_exact` failure.
    Allocation,
}

/// Placement outcome for one requested glyph.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GlyphPlacement {
    pub page_index: u32,
    pub x: u32,
    pub y: u32,
    pub status: GlyphPlanStatus,
}

/// Complete fresh-atlas plan: final per-page shelf states and per-glyph
/// placements in request order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AtlasPlan {
    pub pages: Vec<ShelfState>,
    pub glyphs: Vec<GlyphPlacement>,
}

impl AtlasPlanParams {
    /// Validate the parameters so every arithmetic step and emitted `u32`
    /// word is representable. Mirrors the JS constructor's positive page dims
    /// / positive `maxPages` checks plus a `u32` cursor bound.
    pub fn validate(&self) -> Result<(), PlanError> {
        let dim_ok = |value: u32| value >= 1 && value <= ATLAS_PLAN_MAX_DIM;
        if !dim_ok(self.page_width) || !dim_ok(self.page_height) || self.max_pages == 0 {
            return Err(PlanError::InvalidParams);
        }
        if self.padding > ATLAS_PLAN_MAX_DIM || self.gap > ATLAS_PLAN_MAX_DIM {
            return Err(PlanError::InvalidParams);
        }
        let cursor_fits = |page: u32| {
            page as u64 + self.padding as u64 + self.gap as u64 <= u32::MAX as u64
        };
        if !cursor_fits(self.page_width) || !cursor_fits(self.page_height) {
            return Err(PlanError::InvalidParams);
        }
        Ok(())
    }

    fn blank_shelf(&self) -> ShelfState {
        ShelfState {
            cursor_x: self.padding,
            cursor_y: self.padding,
            shelf_height: 0,
        }
    }
}

/// `glyph-atlas.mjs` `fitsBlankPage`: does `width x height` fit an empty page
/// (`padding + width <= pageWidth - padding && padding + height <=
/// pageHeight - padding`)? Evaluated in `i64` so a padding larger than the
/// page yields `false` exactly like the JS negative `maxX` comparison.
pub fn fits_blank_page(params: &AtlasPlanParams, width: u32, height: u32) -> bool {
    let padding = params.padding as i64;
    let page_width = params.page_width as i64;
    let page_height = params.page_height as i64;
    padding + width as i64 <= page_width - padding
        && padding + height as i64 <= page_height - padding
}

/// Canonical single-page shelf placement, a line-for-line integer port of
/// `createGlyphPageSurface.alloc` (`src/air-texture/atlas-dirty.mjs`):
/// left-to-right on the current shelf, wrapping to `cursorY + shelfHeight +
/// gap` when the width overflows a non-empty shelf, and returning `None`
/// (shelf untouched) when the rect does not fit.
pub fn shelf_alloc(
    params: &AtlasPlanParams,
    shelf: &mut ShelfState,
    rect_width: u32,
    rect_height: u32,
) -> Option<(u32, u32)> {
    let padding = params.padding as i64;
    let gap = params.gap as i64;
    let max_x = params.page_width as i64 - padding;
    let max_y = params.page_height as i64 - padding;
    let rect_w = rect_width as i64;
    let rect_h = rect_height as i64;

    let mut next_x = shelf.cursor_x as i64;
    let mut next_y = shelf.cursor_y as i64;
    let mut next_row_height = (shelf.shelf_height as i64).max(rect_h);
    if next_x + rect_w > max_x && next_x > padding {
        next_x = padding;
        next_y = shelf.cursor_y as i64 + shelf.shelf_height as i64 + gap;
        next_row_height = rect_h;
    }
    if next_x + rect_w > max_x || next_y + rect_h > max_y {
        return None;
    }
    let new_cursor_x = next_x + rect_w + gap;
    let x = u32::try_from(next_x).ok()?;
    let y = u32::try_from(next_y).ok()?;
    let cursor_x = u32::try_from(new_cursor_x).ok()?;
    let cursor_y = u32::try_from(next_y).ok()?;
    let shelf_height = u32::try_from(next_row_height).ok()?;
    shelf.cursor_x = cursor_x;
    shelf.cursor_y = cursor_y;
    shelf.shelf_height = shelf_height;
    Some((x, y))
}

/// Plan placements for a fresh atlas over `glyphs` (`(width, height)` pairs
/// in input order). Mirrors `glyph-atlas.mjs` `addGlyph` with
/// `overflowPolicy: 'fail'` and no preset pages: per glyph, check
/// `fitsBlankPage` (`glyph-too-large`), then scan pages last-to-first calling
/// [`shelf_alloc`], then create a page while `pages < max_pages` (otherwise
/// `max-pages`). Failed glyphs leave the shelf state untouched so later
/// glyphs continue from the same cursor.
pub fn plan_atlas(
    params: &AtlasPlanParams,
    glyphs: &[(u32, u32)],
) -> Result<AtlasPlan, PlanError> {
    params.validate()?;
    if glyphs.len() > ATLAS_PLAN_MAX_GLYPHS {
        return Err(PlanError::TooManyGlyphs);
    }
    let blank = params.blank_shelf();
    let mut pages: Vec<ShelfState> = Vec::new();
    pages
        .try_reserve_exact(glyphs.len())
        .map_err(|_| PlanError::Allocation)?;
    let mut placements: Vec<GlyphPlacement> = Vec::new();
    placements
        .try_reserve_exact(glyphs.len())
        .map_err(|_| PlanError::Allocation)?;

    for &(width, height) in glyphs {
        if width == 0 || height == 0 {
            // glyph-atlas.addGlyph zero-size branch: no shelf space is taken;
            // the glyph is recorded at (0, 0) on the last page, creating the
            // first page when the fresh atlas has none yet.
            if pages.is_empty() {
                pages.push(blank);
            }
            placements.push(GlyphPlacement {
                page_index: (pages.len() - 1) as u32,
                x: 0,
                y: 0,
                status: GlyphPlanStatus::Placed,
            });
            continue;
        }
        if !fits_blank_page(params, width, height) {
            placements.push(GlyphPlacement {
                page_index: 0,
                x: 0,
                y: 0,
                status: GlyphPlanStatus::GlyphTooLarge,
            });
            continue;
        }
        let mut placed: Option<(u32, u32, u32)> = None;
        for index in (0..pages.len()).rev() {
            if let Some((x, y)) = shelf_alloc(params, &mut pages[index], width, height) {
                placed = Some((index as u32, x, y));
                break;
            }
        }
        if placed.is_none() && (pages.len() as u64) < params.max_pages as u64 {
            pages.push(blank);
            let index = pages.len() - 1;
            if let Some((x, y)) = shelf_alloc(params, &mut pages[index], width, height) {
                placed = Some((index as u32, x, y));
            } else {
                pages.pop();
            }
        }
        match placed {
            Some((page_index, x, y)) => placements.push(GlyphPlacement {
                page_index,
                x,
                y,
                status: GlyphPlanStatus::Placed,
            }),
            None => placements.push(GlyphPlacement {
                page_index: 0,
                x: 0,
                y: 0,
                status: GlyphPlanStatus::MaxPages,
            }),
        }
    }
    Ok(AtlasPlan {
        pages,
        glyphs: placements,
    })
}

/// Encode a plan into the ABI output words: header, glyph records, page
/// records. Reserves with `try_reserve_exact` and fails closed.
pub fn encode_plan_words(plan: &AtlasPlan) -> Result<Vec<u32>, PlanError> {
    let placed = plan
        .glyphs
        .iter()
        .filter(|glyph| glyph.status == GlyphPlanStatus::Placed)
        .count();
    let failed = plan.glyphs.len() - placed;
    let words = ATLAS_PLAN_OUTPUT_HEADER_WORDS
        + plan.glyphs.len() * ATLAS_PLAN_GLYPH_WORDS
        + plan.pages.len() * ATLAS_PLAN_PAGE_WORDS;
    let mut out: Vec<u32> = Vec::new();
    out.try_reserve_exact(words)
        .map_err(|_| PlanError::Allocation)?;
    out.push(plan.pages.len() as u32);
    out.push(placed as u32);
    out.push(failed as u32);
    for glyph in &plan.glyphs {
        out.push(glyph.page_index);
        out.push(glyph.x);
        out.push(glyph.y);
        out.push(glyph.status as u32);
    }
    for page in &plan.pages {
        out.push(page.cursor_x);
        out.push(page.cursor_y);
        out.push(page.shelf_height);
    }
    Ok(out)
}

thread_local! {
    static ATLAS_PLAN_OUTPUT: RefCell<Vec<u32>> = RefCell::new(Vec::new());
}

fn fail(code: i32) -> i32 {
    ATLAS_PLAN_OUTPUT.with(|cell| cell.borrow_mut().clear());
    code
}

/// Plan glyph-atlas shelf placements for `glyph_count` staged `[width, height]`
/// u32 pairs (see the module docs for the staging and output contract).
///
/// Returns `0` on success or a negative fail-closed code; on any failure the
/// output buffer is cleared.
#[no_mangle]
pub extern "C" fn fs_atlas_plan(
    page_width: u32,
    page_height: u32,
    padding: u32,
    gap: u32,
    max_pages: u32,
    glyph_count: u32,
) -> i32 {
    let count = glyph_count as usize;
    if count > ATLAS_PLAN_MAX_GLYPHS {
        return fail(ATLAS_PLAN_ERR_TOO_MANY_GLYPHS);
    }
    let params = AtlasPlanParams {
        page_width,
        page_height,
        padding,
        gap,
        max_pages,
    };
    if params.validate().is_err() {
        return fail(ATLAS_PLAN_ERR_INVALID_PARAMS);
    }
    let Some(byte_len) = count.checked_mul(ATLAS_PLAN_REQUEST_BYTES_PER_GLYPH) else {
        return fail(ATLAS_PLAN_ERR_INPUT_UNAVAILABLE);
    };
    let window = crate::font_slot_window();
    let Some(input) = window.staged_slice(byte_len) else {
        return fail(ATLAS_PLAN_ERR_INPUT_UNAVAILABLE);
    };
    let mut sizes: Vec<(u32, u32)> = Vec::new();
    if sizes.try_reserve_exact(count).is_err() {
        return fail(ATLAS_PLAN_ERR_ALLOCATION);
    }
    for index in 0..count {
        let offset = index * ATLAS_PLAN_REQUEST_BYTES_PER_GLYPH;
        let width = u32::from_le_bytes([
            input[offset],
            input[offset + 1],
            input[offset + 2],
            input[offset + 3],
        ]);
        let height = u32::from_le_bytes([
            input[offset + 4],
            input[offset + 5],
            input[offset + 6],
            input[offset + 7],
        ]);
        sizes.push((width, height));
    }
    let plan = match plan_atlas(&params, &sizes) {
        Ok(plan) => plan,
        Err(PlanError::InvalidParams) => return fail(ATLAS_PLAN_ERR_INVALID_PARAMS),
        Err(PlanError::TooManyGlyphs) => return fail(ATLAS_PLAN_ERR_TOO_MANY_GLYPHS),
        Err(PlanError::Allocation) => return fail(ATLAS_PLAN_ERR_ALLOCATION),
    };
    let words = match encode_plan_words(&plan) {
        Ok(words) => words,
        Err(_) => return fail(ATLAS_PLAN_ERR_ALLOCATION),
    };
    ATLAS_PLAN_OUTPUT.with(|cell| {
        *cell.borrow_mut() = words;
    });
    ATLAS_PLAN_OK
}

/// Base pointer of the last plan output words (`fs_atlas_plan` writes them).
/// The buffer is owned by this crate and stays valid until the next
/// `fs_atlas_plan` call; callers must re-read it after every call and never
/// treat it as a `Vec` to free.
#[no_mangle]
pub extern "C" fn fs_atlas_plan_output_ptr() -> *mut u32 {
    ATLAS_PLAN_OUTPUT.with(|cell| cell.borrow().as_ptr() as *mut u32)
}

/// Number of `u32` words in the last plan output buffer (`0` after a failed
/// `fs_atlas_plan` call or before the first call).
#[no_mangle]
pub extern "C" fn fs_atlas_plan_output_len() -> u32 {
    ATLAS_PLAN_OUTPUT.with(|cell| cell.borrow().len() as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(page_width: u32, page_height: u32, padding: u32, gap: u32, max_pages: u32) -> AtlasPlanParams {
        AtlasPlanParams {
            page_width,
            page_height,
            padding,
            gap,
            max_pages,
        }
    }

    #[test]
    fn shelf_alloc_matches_canonical_js_alloc_sequence() {
        let p = params(64, 48, 2, 2, 1);
        let mut shelf = p.blank_shelf();
        assert_eq!(shelf, ShelfState { cursor_x: 2, cursor_y: 2, shelf_height: 0 });

        assert_eq!(shelf_alloc(&p, &mut shelf, 8, 10), Some((2, 2)));
        assert_eq!(shelf, ShelfState { cursor_x: 12, cursor_y: 2, shelf_height: 10 });

        assert_eq!(shelf_alloc(&p, &mut shelf, 20, 24), Some((12, 2)));
        assert_eq!(shelf, ShelfState { cursor_x: 34, cursor_y: 2, shelf_height: 24 });

        // 34 + 30 > 62 with cursorX > padding -> wrap to a new shelf.
        assert_eq!(shelf_alloc(&p, &mut shelf, 30, 8), Some((2, 28)));
        assert_eq!(shelf, ShelfState { cursor_x: 34, cursor_y: 28, shelf_height: 8 });

        // 34 + 60 > 62 -> wrap to y = 28 + 8 + 2 = 38, 38 + 44 > 46 -> None, shelf untouched.
        assert_eq!(shelf_alloc(&p, &mut shelf, 60, 44), None);
        assert_eq!(shelf, ShelfState { cursor_x: 34, cursor_y: 28, shelf_height: 8 });

        // Exact fit on the current shelf width: 34 + 28 == 62, 28 + 18 == 46.
        assert_eq!(shelf_alloc(&p, &mut shelf, 28, 18), Some((34, 28)));
        assert_eq!(shelf, ShelfState { cursor_x: 64, cursor_y: 28, shelf_height: 18 });

        // Wrapping with zero gap keeps the historical `nextX > padding` guard:
        // cursorX == padding after a zero-width slot is not a non-empty shelf.
        let p0 = params(16, 16, 2, 0, 1);
        let mut shelf0 = p0.blank_shelf();
        assert_eq!(shelf_alloc(&p0, &mut shelf0, 0, 4), Some((2, 2)));
        assert_eq!(shelf0, ShelfState { cursor_x: 2, cursor_y: 2, shelf_height: 4 });
        assert_eq!(shelf_alloc(&p0, &mut shelf0, 12, 4), Some((2, 2)));
        assert_eq!(shelf0, ShelfState { cursor_x: 14, cursor_y: 2, shelf_height: 4 });
        assert_eq!(shelf_alloc(&p0, &mut shelf0, 13, 4), None);
        assert_eq!(shelf0, ShelfState { cursor_x: 14, cursor_y: 2, shelf_height: 4 });
    }

    #[test]
    fn fits_blank_page_matches_js_including_oversized_padding() {
        let p = params(32, 32, 1, 1, 1);
        assert!(fits_blank_page(&p, 30, 30));
        assert!(!fits_blank_page(&p, 31, 31));
        assert!(!fits_blank_page(&p, 30, 31));
        // padding 20 on a 32px page: negative JS maxX (12) rejects everything.
        let tight = params(32, 32, 20, 20, 1);
        assert!(!fits_blank_page(&tight, 0, 0));
        assert!(!fits_blank_page(&tight, 1, 1));
    }

    #[test]
    fn plan_atlas_multi_page_reverse_scan_and_failure_statuses() {
        // Page 32x32, padding 1, gap 1, maxPages 2.
        let p = params(32, 32, 1, 1, 2);
        let glyphs = [
            (10u32, 10u32), // page0 (1,1)  cursor (12,1,10)
            (10, 10),       // page0 (12,1) cursor (23,1,10)
            (10, 10),       // page0 wraps -> (1,12) cursor (12,12,10)
            (30, 20),       // page0 wrap fails; page1 created -> (1,1) cursor (32,1,20)
            (30, 10),       // page1 wrap fails (22+10>31); page0 wrap fails (23+10>31) -> max-pages
            (1, 1),         // page1 wraps -> (1,22), cursor (3,22,1)
        ];
        let plan = plan_atlas(&p, &glyphs).expect("valid plan");
        assert_eq!(plan.pages.len(), 2);
        assert_eq!(plan.glyphs.len(), glyphs.len());
        assert_eq!(
            plan.glyphs,
            vec![
                GlyphPlacement { page_index: 0, x: 1, y: 1, status: GlyphPlanStatus::Placed },
                GlyphPlacement { page_index: 0, x: 12, y: 1, status: GlyphPlanStatus::Placed },
                GlyphPlacement { page_index: 0, x: 1, y: 12, status: GlyphPlanStatus::Placed },
                GlyphPlacement { page_index: 1, x: 1, y: 1, status: GlyphPlanStatus::Placed },
                GlyphPlacement { page_index: 0, x: 0, y: 0, status: GlyphPlanStatus::MaxPages },
                GlyphPlacement { page_index: 1, x: 1, y: 22, status: GlyphPlanStatus::Placed },
            ]
        );
        assert_eq!(plan.pages[0], ShelfState { cursor_x: 12, cursor_y: 12, shelf_height: 10 });
        assert_eq!(plan.pages[1], ShelfState { cursor_x: 3, cursor_y: 22, shelf_height: 1 });

        // A glyph that cannot fit an empty page reports glyph-too-large and
        // leaves every shelf untouched.
        let q = params(16, 16, 1, 1, 1);
        let plan2 = plan_atlas(&q, &[(4, 4), (15, 4), (4, 15), (4, 4)]).expect("valid plan");
        assert_eq!(
            plan2.glyphs,
            vec![
                GlyphPlacement { page_index: 0, x: 1, y: 1, status: GlyphPlanStatus::Placed },
                GlyphPlacement { page_index: 0, x: 0, y: 0, status: GlyphPlanStatus::GlyphTooLarge },
                GlyphPlacement { page_index: 0, x: 0, y: 0, status: GlyphPlanStatus::GlyphTooLarge },
                GlyphPlacement { page_index: 0, x: 6, y: 1, status: GlyphPlanStatus::Placed },
            ]
        );
        assert_eq!(plan2.pages, vec![ShelfState { cursor_x: 11, cursor_y: 1, shelf_height: 4 }]);
    }

    #[test]
    fn plan_atlas_zero_size_glyphs_do_not_consume_shelf_space() {
        let p = params(16, 16, 1, 1, 1);
        let plan = plan_atlas(&p, &[(0, 0), (4, 4), (0, 7), (7, 0)]).expect("valid plan");
        assert_eq!(
            plan.glyphs,
            vec![
                GlyphPlacement { page_index: 0, x: 0, y: 0, status: GlyphPlanStatus::Placed },
                GlyphPlacement { page_index: 0, x: 1, y: 1, status: GlyphPlanStatus::Placed },
                GlyphPlacement { page_index: 0, x: 0, y: 0, status: GlyphPlanStatus::Placed },
                GlyphPlacement { page_index: 0, x: 0, y: 0, status: GlyphPlanStatus::Placed },
            ]
        );
        assert_eq!(plan.pages, vec![ShelfState { cursor_x: 6, cursor_y: 1, shelf_height: 4 }]);
        // An empty request plans zero pages and zero glyphs.
        let empty = plan_atlas(&p, &[]).expect("valid plan");
        assert_eq!(empty, AtlasPlan { pages: vec![], glyphs: vec![] });
    }

    #[test]
    fn encode_plan_words_layout_is_header_glyphs_pages() {
        let p = params(16, 16, 1, 1, 1);
        let plan = plan_atlas(&p, &[(4, 4), (20, 4)]).expect("valid plan");
        let words = encode_plan_words(&plan).expect("encode");
        assert_eq!(
            words,
            vec![
                1, 1, 1, // header: page_count, placed_count, failed_count
                0, 1, 1, 0, // glyph 0: page, x, y, status
                0, 0, 0, 1, // glyph 1: glyph-too-large
                6, 1, 4, // page 0 shelf: cursor_x, cursor_y, shelf_height
            ]
        );
    }

    #[test]
    fn invalid_params_and_glyph_cap_fail_closed() {
        let zero_width = params(0, 16, 0, 0, 1);
        assert_eq!(plan_atlas(&zero_width, &[]), Err(PlanError::InvalidParams));
        let zero_max_pages = params(16, 16, 0, 0, 0);
        assert_eq!(plan_atlas(&zero_max_pages, &[]), Err(PlanError::InvalidParams));
        let huge_dim = params(0x8000_0000, 16, 0, 0, 1);
        assert_eq!(plan_atlas(&huge_dim, &[]), Err(PlanError::InvalidParams));
        let cursor_overflow = params(0x7fff_ffff, 16, 0x7fff_ffff, 0x7fff_ffff, 1);
        assert_eq!(plan_atlas(&cursor_overflow, &[]), Err(PlanError::InvalidParams));
        let glyph_cap = plan_atlas(&params(16, 16, 0, 0, 1), &vec![(1, 1); ATLAS_PLAN_MAX_GLYPHS + 1]);
        assert_eq!(glyph_cap, Err(PlanError::TooManyGlyphs));
    }
}
