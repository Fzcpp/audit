//! M506 COMP-1d render kernel slice — Cargo feature `abi-v13`.
//!
//! Bounded, stateless group paint bounds / outset computation ported from
//! `src/air-composite/group-layer.mjs` (`shadowOutsetFor`, `filterBlurOutset`,
//! `parseShadowOutset`, `filterOutsetsFor`, `computeDesiredGroupPaintBounds`)
//! so the JS group-layer outset / bounds math can be retired from the hot
//! path (ADR-030 / ADR-032).
//!
//! # Exports (7, all `#[cfg(feature = "abi-v13")]` in `wasm_abi`)
//!
//! | Export | Signature | Contract |
//! | --- | --- | --- |
//! | `air_render_group_bounds_abi_version` | `() -> u32` | Always `1`. |
//! | `air_render_group_shadow_outset` | `(dx, dy, blur, spread: f32, inset_flag: u32) -> f32` | One shadow layer's paint outset. `inset_flag != 0` returns the skip sentinel [`GROUP_BOUNDS_INSET_SENTINEL`] (`-1.0`); any non-finite geometry returns [`GROUP_BOUNDS_MAX_DIMENSION`] (`16384.0`). |
//! | `air_render_group_blur_outset` | `(blur: f32) -> f32` | `blur()` filter reach `3 * max(0, blur) / 2`; non-finite -> `16384.0`. |
//! | `air_render_group_bounds_in_stride_floats` | `() -> u32` | Input row stride = [`GROUP_BOUNDS_IN_STRIDE_FLOATS`] (8 f32). |
//! | `air_render_group_bounds_out_stride_floats` | `() -> u32` | Output row stride = [`GROUP_BOUNDS_OUT_STRIDE_FLOATS`] (5 f32). |
//! | `air_render_group_bounds_compute` | `(in_ptr: u32, item_count: u32, out_ptr: u32) -> u32` | Union of the content rect plus child rects / outsets; writes one 5-f32 output row and returns a typed status. |
//! | `air_render_group_bounds_max_dimension` | `() -> u32` | `16384` (JS `GROUP_LAYER_MAX_DIMENSION`). |
//!
//! # Outset math (mirrors `group-layer.mjs:508-524`)
//!
//! `shadowOutsetFor`: `reach = 3 * max(0, blur) / 2 + |spread| +
//! hypot(dx, dy)` with all arithmetic in f64 and one final rounding to f32
//! (`out_f32`, `-0` canonicalized to `+0`). The JS `Number.isFinite(reach) ?
//! reach : GROUP_LAYER_MAX_DIMENSION` overflow guard is widened to the f32
//! input domain: non-finite inputs (`NaN` / `±Infinity`) and reaches that
//! round to a non-finite f32 return the `16384` sentinel so a hostile
//! declaration can never poison the union. Finite f32-representable reaches
//! are returned UNCLAMPED (a finite reach above 16384 is not capped, matching
//! JS; the bounds consumer decides the FBO limit).
//!
//! `filterBlurOutset`: `reach = 3 * max(0, blur) / 2`, same non-finite /
//! overflow guard (`16384`).
//!
//! `parseShadowOutset(..., { boxShadow: true })` / multi-layer lists: the
//! caller evaluates each layer with `air_render_group_shadow_outset` (passing
//! `inset_flag = 1` for `inset` layers) and reduces the list by max of the
//! non-negative reaches; the `-1` sentinel means "inset: skip this layer"
//! (JS returns `0` outset). `filterOutsetsFor` maps `blur()` to
//! `air_render_group_blur_outset` and `drop-shadow()` to
//! `air_render_group_shadow_outset` (no inset flag).
//!
//! # Bounds compute (mirrors `group-layer.mjs:679-724`)
//!
//! Input is a flat array of `item_count` 8-f32 rows
//! (`GROUP_BOUNDS_IN_STRIDE_FLOATS`):
//!
//! `[x, y, width, height, boxShadowOutset, textShadowOutset, filterOutset, validFlag]`
//!
//! - Row 0 is the content rect (`contentRect`); rows `1..item_count` are
//!   children. A row with `validFlag == 0.0` is skipped (row 0 skipped means
//!   the base rect is unreadable -> empty). `validFlag` must be exactly `0.0`
//!   or `1.0`; any other value (including `NaN`) fails closed with
//!   [`GROUP_BOUNDS_STATUS_INVALID_ARG`] and a cleared output row.
//! - A row whose `x/y/width/height` is non-finite or has `width < 0` /
//!   `height < 0` is unreadable: row 0 yields the empty status; a child row is
//!   skipped, mirroring JS `normalizePaintRect` returning `null`.
//! - For each readable child, every outset column is applied with the JS
//!   `grow` guard: values that are non-finite or `<= 0` are ignored (so the
//!   `-1` inset sentinel and `0` are naturally skipped), then the child rect
//!   itself unions in. The union is computed in f64.
//! - The union is floored (`x`, `y`) / ceiled (`x1`, `y1`) to integers and
//!   returned UNCLAMPED: `x = floor(x0)`, `y = floor(y0)`,
//!   `width = ceil(x1) - floor(x0)`, `height = ceil(y1) - floor(y0)`. A
//!   degenerate result (`!(x1 > x0 && y1 > y0)`) or a non-finite union is
//!   empty. There is no 16384 clamp on the bounds rect (the JS
//!   `computeDesiredGroupPaintBounds` contract is unclamped; `beginGroup`
//!   compares against the effective limit and fails closed).
//! - Output row is 5 f32 words (`GROUP_BOUNDS_OUT_STRIDE_FLOATS`):
//!   `[x, y, width, height, flags]`; `flags` is `1.0` (bit 0
//!   `GROUP_BOUNDS_OUT_FLAG_UNION`) when a union rect was produced. Every
//!   failure path (and `item_count == 0`) clears all 5 words to `0.0`.
//! - If any of the four integer rect fields is not representable as a finite
//!   f32 (unreachable for f32-range inputs unless the union overflows f32),
//!   the compute fails closed as empty with a cleared output row.
//!
//! # Status codes
//!
//! | Code | Name | Meaning |
//! | --- | --- | --- |
//! | `0` | `GROUP_BOUNDS_STATUS_OK` | Union rect written (`flags = 1`). |
//! | `1` | `GROUP_BOUNDS_STATUS_EMPTY` | `item_count == 0`, unreadable / degenerate base or union (JS `null`); output cleared. |
//! | `2` | `GROUP_BOUNDS_STATUS_INVALID_ARG` | `item_count > GROUP_BOUNDS_MAX_ITEMS` (65536) or a `validFlag` outside `{0, 1}`; output cleared. |
//! | `11` | `GROUP_BOUNDS_STATUS_OOB` | Null / out-of-bounds input or output span (checked `ptr + len`, wasm linear memory limit on wasm32); output cleared when writable. |
//! | `12` | `GROUP_BOUNDS_STATUS_MISALIGNED` | In-bounds pointer not 4-byte aligned; output cleared when writable. |
//!
//! Bounds are checked before alignment (crate convention), and a null /
//! out-of-window pointer always reports `11`. No caller pointer is ever
//! wrapped in a `Vec` or freed (`Vec::from_raw_parts` is never used): rows
//! are read element-wise after span validation and the output is written
//! element-wise. The ABI is stateless — no thread-local tables, no session
//! handle; the output buffer is caller-owned (wasm linear memory).

/// `air_render_group_bounds_abi_version()`.
pub const GROUP_BOUNDS_ABI_VERSION: u32 = 1;

/// Input row stride in f32 words (32 B): `[x, y, width, height,
/// boxShadowOutset, textShadowOutset, filterOutset, validFlag]`.
pub const GROUP_BOUNDS_IN_STRIDE_FLOATS: usize = 8;
/// Output row stride in f32 words (20 B): `[x, y, width, height, flags]`.
pub const GROUP_BOUNDS_OUT_STRIDE_FLOATS: usize = 5;
/// JS `GROUP_LAYER_MAX_DIMENSION`; also the non-finite / overflow outset
/// sentinel.
pub const GROUP_BOUNDS_MAX_DIMENSION: u32 = 16384;
/// Maximum accepted `item_count` (fail closed with status 2 above it).
pub const GROUP_BOUNDS_MAX_ITEMS: u32 = 65536;

/// Input row column offsets.
pub const GROUP_BOUNDS_IN_OFF_X: usize = 0;
pub const GROUP_BOUNDS_IN_OFF_Y: usize = 1;
pub const GROUP_BOUNDS_IN_OFF_WIDTH: usize = 2;
pub const GROUP_BOUNDS_IN_OFF_HEIGHT: usize = 3;
pub const GROUP_BOUNDS_IN_OFF_BOX_SHADOW_OUTSET: usize = 4;
pub const GROUP_BOUNDS_IN_OFF_TEXT_SHADOW_OUTSET: usize = 5;
pub const GROUP_BOUNDS_IN_OFF_FILTER_OUTSET: usize = 6;
pub const GROUP_BOUNDS_IN_OFF_VALID_FLAG: usize = 7;

/// Output row column offsets.
pub const GROUP_BOUNDS_OUT_OFF_X: usize = 0;
pub const GROUP_BOUNDS_OUT_OFF_Y: usize = 1;
pub const GROUP_BOUNDS_OUT_OFF_WIDTH: usize = 2;
pub const GROUP_BOUNDS_OUT_OFF_HEIGHT: usize = 3;
pub const GROUP_BOUNDS_OUT_OFF_FLAGS: usize = 4;

/// Output flags bit 0: a non-empty union rect was produced.
pub const GROUP_BOUNDS_OUT_FLAG_UNION: u32 = 1;

/// `air_render_group_shadow_outset` return value when `inset_flag != 0`:
/// an inset shadow contributes zero outset (JS `parseShadowOutset` with
/// `boxShadow: true` returns `0`). `air_render_group_bounds_compute` ignores
/// it because its `grow` guard skips all values `<= 0`.
pub const GROUP_BOUNDS_INSET_SENTINEL: f32 = -1.0;

/// Typed status codes returned by `air_render_group_bounds_compute`.
pub const GROUP_BOUNDS_STATUS_OK: u32 = 0;
pub const GROUP_BOUNDS_STATUS_EMPTY: u32 = 1;
pub const GROUP_BOUNDS_STATUS_INVALID_ARG: u32 = 2;
pub const GROUP_BOUNDS_STATUS_OOB: u32 = 11;
pub const GROUP_BOUNDS_STATUS_MISALIGNED: u32 = 12;

#[cfg(target_arch = "wasm32")]
fn linear_memory_bytes() -> Option<usize> {
    Some((core::arch::wasm32::memory_size(0) as usize) * 65536)
}

#[cfg(not(target_arch = "wasm32"))]
fn linear_memory_bytes() -> Option<usize> {
    None
}

/// Whether `[addr, addr + words * 4)` lies inside wasm linear memory
/// (checked arithmetic; native host builds only check arithmetic overflow
/// because host buffers are not wasm linear memory).
fn span_ok(addr: usize, words: usize) -> bool {
    let Some(bytes) = words.checked_mul(core::mem::size_of::<f32>()) else {
        return false;
    };
    let Some(end) = addr.checked_add(bytes) else {
        return false;
    };
    match linear_memory_bytes() {
        Some(limit) => end <= limit,
        None => true,
    }
}

/// One shadow layer's paint outset (mirrors JS `shadowOutsetFor`).
///
/// `inset_flag != 0` returns [`GROUP_BOUNDS_INSET_SENTINEL`] (`-1.0`).
/// Non-finite inputs, or a reach that rounds to a non-finite f32, return
/// [`GROUP_BOUNDS_MAX_DIMENSION`] (`16384.0`). Finite f32-representable
/// reaches are returned UNCLAMPED.
pub fn shadow_outset(dx: f32, dy: f32, blur: f32, spread: f32, inset_flag: u32) -> f32 {
    if inset_flag != 0 {
        return GROUP_BOUNDS_INSET_SENTINEL;
    }
    if !dx.is_finite() || !dy.is_finite() || !blur.is_finite() || !spread.is_finite() {
        return GROUP_BOUNDS_MAX_DIMENSION as f32;
    }
    let dx = dx as f64;
    let dy = dy as f64;
    let b = (blur as f64).max(0.0);
    let reach = (3.0 * b) / 2.0
        + (spread as f64).abs()
        + (dx * dx + dy * dy).sqrt();
    if !reach.is_finite() {
        return GROUP_BOUNDS_MAX_DIMENSION as f32;
    }
    let out = crate::out_f32(reach);
    if out.is_finite() {
        out
    } else {
        GROUP_BOUNDS_MAX_DIMENSION as f32
    }
}

/// `blur()` filter reach (mirrors JS `filterBlurOutset`): `3 * max(0, blur)
/// / 2` in f64 with one f32 rounding; non-finite input or non-finite f32
/// result returns [`GROUP_BOUNDS_MAX_DIMENSION`] (`16384.0`).
pub fn blur_outset(blur: f32) -> f32 {
    if !blur.is_finite() {
        return GROUP_BOUNDS_MAX_DIMENSION as f32;
    }
    let b = (blur as f64).max(0.0);
    let reach = (3.0 * b) / 2.0;
    let out = crate::out_f32(reach);
    if out.is_finite() {
        out
    } else {
        GROUP_BOUNDS_MAX_DIMENSION as f32
    }
}

/// Normalize one input rect the way JS `normalizePaintRect` does: all four
/// fields finite and `width >= 0 && height >= 0`.
fn normalize_rect(x: f32, y: f32, width: f32, height: f32) -> Option<(f64, f64, f64, f64)> {
    if !x.is_finite() || !y.is_finite() || !width.is_finite() || !height.is_finite() {
        return None;
    }
    if width < 0.0 || height < 0.0 {
        return None;
    }
    Some((x as f64, y as f64, width as f64, height as f64))
}

/// Compute the unclamped group paint bounds union from an input row array
/// (see module docs). Returns a typed status; the 5-f32 output row at
/// `out_ptr` is cleared on every failure path and receives `[x, y, width,
/// height, 1.0]` on success.
///
/// # Safety
///
/// `out_ptr` must point to 5 writable f32 words and `in_ptr` to
/// `item_count * 8` readable f32 words (both 4-byte aligned); on wasm the
/// spans are validated against linear memory before any access. On native
/// host builds callers pass real host slices; the raw u32 wasm entry refuses
/// to run off-wasm.
pub unsafe fn group_bounds_compute_arena(
    in_ptr: *const f32,
    item_count: usize,
    out_ptr: *mut f32,
) -> u32 {
    if out_ptr.is_null() {
        return GROUP_BOUNDS_STATUS_OOB;
    }
    let out_addr = out_ptr as usize;
    if !span_ok(out_addr, GROUP_BOUNDS_OUT_STRIDE_FLOATS) {
        return GROUP_BOUNDS_STATUS_OOB;
    }
    if out_addr % core::mem::align_of::<f32>() != 0 {
        return GROUP_BOUNDS_STATUS_MISALIGNED;
    }
    let clear_out = || {
        for i in 0..GROUP_BOUNDS_OUT_STRIDE_FLOATS {
            core::ptr::write_unaligned(out_ptr.add(i), 0.0);
        }
    };

    if item_count == 0 {
        clear_out();
        return GROUP_BOUNDS_STATUS_EMPTY;
    }
    if item_count > GROUP_BOUNDS_MAX_ITEMS as usize {
        clear_out();
        return GROUP_BOUNDS_STATUS_INVALID_ARG;
    }
    if in_ptr.is_null() {
        clear_out();
        return GROUP_BOUNDS_STATUS_OOB;
    }
    let in_addr = in_ptr as usize;
    let words = match item_count.checked_mul(GROUP_BOUNDS_IN_STRIDE_FLOATS) {
        Some(words) => words,
        None => {
            clear_out();
            return GROUP_BOUNDS_STATUS_OOB;
        }
    };
    if !span_ok(in_addr, words) {
        clear_out();
        return GROUP_BOUNDS_STATUS_OOB;
    }
    if in_addr % core::mem::align_of::<f32>() != 0 {
        clear_out();
        return GROUP_BOUNDS_STATUS_MISALIGNED;
    }

    let read = |row: usize, col: usize| -> f32 {
        core::ptr::read_unaligned(in_ptr.add(row * GROUP_BOUNDS_IN_STRIDE_FLOATS + col))
    };

    let base_flag = read(0, GROUP_BOUNDS_IN_OFF_VALID_FLAG);
    if base_flag == 0.0 {
        clear_out();
        return GROUP_BOUNDS_STATUS_EMPTY;
    }
    if base_flag != 1.0 {
        clear_out();
        return GROUP_BOUNDS_STATUS_INVALID_ARG;
    }
    let Some((bx, by, bw, bh)) = normalize_rect(
        read(0, GROUP_BOUNDS_IN_OFF_X),
        read(0, GROUP_BOUNDS_IN_OFF_Y),
        read(0, GROUP_BOUNDS_IN_OFF_WIDTH),
        read(0, GROUP_BOUNDS_IN_OFF_HEIGHT),
    ) else {
        clear_out();
        return GROUP_BOUNDS_STATUS_EMPTY;
    };
    let mut x0 = bx;
    let mut y0 = by;
    let mut x1 = bx + bw;
    let mut y1 = by + bh;

    for row in 1..item_count {
        let flag = read(row, GROUP_BOUNDS_IN_OFF_VALID_FLAG);
        if flag == 0.0 {
            continue;
        }
        if flag != 1.0 {
            clear_out();
            return GROUP_BOUNDS_STATUS_INVALID_ARG;
        }
        let Some((rx, ry, rw, rh)) = normalize_rect(
            read(row, GROUP_BOUNDS_IN_OFF_X),
            read(row, GROUP_BOUNDS_IN_OFF_Y),
            read(row, GROUP_BOUNDS_IN_OFF_WIDTH),
            read(row, GROUP_BOUNDS_IN_OFF_HEIGHT),
        ) else {
            continue;
        };
        let grow = |g: f64, x0: &mut f64, y0: &mut f64, x1: &mut f64, y1: &mut f64| {
            if !g.is_finite() || g <= 0.0 {
                return;
            }
            *x0 = x0.min(rx - g);
            *y0 = y0.min(ry - g);
            *x1 = x1.max(rx + rw + g);
            *y1 = y1.max(ry + rh + g);
        };
        grow(read(row, GROUP_BOUNDS_IN_OFF_BOX_SHADOW_OUTSET) as f64, &mut x0, &mut y0, &mut x1, &mut y1);
        grow(read(row, GROUP_BOUNDS_IN_OFF_TEXT_SHADOW_OUTSET) as f64, &mut x0, &mut y0, &mut x1, &mut y1);
        grow(read(row, GROUP_BOUNDS_IN_OFF_FILTER_OUTSET) as f64, &mut x0, &mut y0, &mut x1, &mut y1);
        x0 = x0.min(rx);
        y0 = y0.min(ry);
        x1 = x1.max(rx + rw);
        y1 = y1.max(ry + rh);
    }

    if !(x0.is_finite() && y0.is_finite() && x1.is_finite() && y1.is_finite()) {
        clear_out();
        return GROUP_BOUNDS_STATUS_EMPTY;
    }
    let ix0 = x0.floor();
    let iy0 = y0.floor();
    let ix1 = x1.ceil();
    let iy1 = y1.ceil();
    if !(ix1 > ix0 && iy1 > iy0) {
        clear_out();
        return GROUP_BOUNDS_STATUS_EMPTY;
    }
    let ox = crate::out_f32(ix0);
    let oy = crate::out_f32(iy0);
    let ow = crate::out_f32(ix1 - ix0);
    let oh = crate::out_f32(iy1 - iy0);
    if !(ox.is_finite() && oy.is_finite() && ow.is_finite() && oh.is_finite()) {
        clear_out();
        return GROUP_BOUNDS_STATUS_EMPTY;
    }
    core::ptr::write_unaligned(out_ptr.add(GROUP_BOUNDS_OUT_OFF_X), ox);
    core::ptr::write_unaligned(out_ptr.add(GROUP_BOUNDS_OUT_OFF_Y), oy);
    core::ptr::write_unaligned(out_ptr.add(GROUP_BOUNDS_OUT_OFF_WIDTH), ow);
    core::ptr::write_unaligned(out_ptr.add(GROUP_BOUNDS_OUT_OFF_HEIGHT), oh);
    core::ptr::write_unaligned(
        out_ptr.add(GROUP_BOUNDS_OUT_OFF_FLAGS),
        GROUP_BOUNDS_OUT_FLAG_UNION as f32,
    );
    GROUP_BOUNDS_STATUS_OK
}

/// Raw wasm linear-memory entry for `air_render_group_bounds_compute`.
/// On wasm32 it validates the u32 spans against linear memory and calls
/// [`group_bounds_compute_arena`]; off-wasm it fails closed with
/// [`GROUP_BOUNDS_STATUS_OOB`] (native callers use the arena helper with
/// real host slices).
pub fn group_bounds_compute_wasm(in_ptr: u32, item_count: u32, out_ptr: u32) -> u32 {
    #[cfg(target_arch = "wasm32")]
    {
        // SAFETY: `group_bounds_compute_arena` validates both spans against
        // linear memory (bounds before alignment) before any read/write.
        unsafe {
            group_bounds_compute_arena(
                in_ptr as usize as *const f32,
                item_count as usize,
                out_ptr as usize as *mut f32,
            )
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = (in_ptr, item_count, out_ptr);
        GROUP_BOUNDS_STATUS_OOB
    }
}
