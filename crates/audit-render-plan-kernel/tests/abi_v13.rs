//! M506 COMP-1d: render ABI v13 stateless group paint bounds / outsets.
//! Compiled only with `--features abi-v13`.
//!
//! Covers the 7 `air_render_group_*` exports: ABI version, in/out stride
//! getters (8 / 5 f32), `max_dimension` (16384), `shadow_outset` (JS
//! `shadowOutsetFor` parity, inset sentinel, non-finite 16384 guard),
//! `blur_outset` (JS `filterBlurOutset` parity) and `group_bounds_compute`
//! (JS `computeDesiredGroupPaintBounds` floor/ceil union parity, mixed
//! children, inset skip, unclamped huge rects, empty / degenerate cases and
//! fail-closed pointer / argument validation).

#![cfg(feature = "abi-v13")]

use audit_render_plan_kernel as kernel;
use audit_render_plan_kernel::group_bounds::{
    self, GROUP_BOUNDS_ABI_VERSION, GROUP_BOUNDS_INSET_SENTINEL,
    GROUP_BOUNDS_MAX_DIMENSION, GROUP_BOUNDS_MAX_ITEMS, GROUP_BOUNDS_STATUS_EMPTY,
    GROUP_BOUNDS_STATUS_INVALID_ARG, GROUP_BOUNDS_STATUS_MISALIGNED, GROUP_BOUNDS_STATUS_OK,
    GROUP_BOUNDS_STATUS_OOB,
};
use audit_render_plan_kernel::wasm_abi;
use audit_render_plan_kernel::{
    AIR_RENDER_ABI_VERSION, GROUP_BOUNDS_IN_OFF_BOX_SHADOW_OUTSET,
    GROUP_BOUNDS_IN_OFF_FILTER_OUTSET, GROUP_BOUNDS_IN_OFF_HEIGHT, GROUP_BOUNDS_IN_OFF_TEXT_SHADOW_OUTSET,
    GROUP_BOUNDS_IN_OFF_VALID_FLAG, GROUP_BOUNDS_IN_OFF_WIDTH, GROUP_BOUNDS_IN_OFF_X,
    GROUP_BOUNDS_IN_OFF_Y, GROUP_BOUNDS_IN_STRIDE_FLOATS, GROUP_BOUNDS_OUT_FLAG_UNION,
    GROUP_BOUNDS_OUT_OFF_FLAGS, GROUP_BOUNDS_OUT_OFF_HEIGHT, GROUP_BOUNDS_OUT_OFF_WIDTH,
    GROUP_BOUNDS_OUT_OFF_X, GROUP_BOUNDS_OUT_OFF_Y, GROUP_BOUNDS_OUT_STRIDE_FLOATS,
};

fn row(x: f32, y: f32, w: f32, h: f32, box_o: f32, text_o: f32, filter_o: f32, valid: f32) -> [f32; 8] {
    [x, y, w, h, box_o, text_o, filter_o, valid]
}

fn flat(rows: &[[f32; 8]]) -> Vec<f32> {
    rows.iter().flat_map(|r| r.iter().copied()).collect()
}

fn compute(rows: &[[f32; 8]]) -> (u32, [f32; 5]) {
    let input = flat(rows);
    let mut out = [f32::NAN; 5];
    let status = unsafe {
        group_bounds::group_bounds_compute_arena(
            input.as_ptr(),
            rows.len(),
            out.as_mut_ptr(),
        )
    };
    (status, out)
}

fn close(actual: f32, expected: f64, label: &str) {
    let rel = if expected == 0.0 {
        (actual as f64).abs()
    } else {
        ((actual as f64) - expected).abs() / expected.abs()
    };
    assert!(
        rel <= 1e-6,
        "{label}: got {actual} expected {expected} (rel {rel})"
    );
}

// ---------------------------------------------------------------------------
// 1. Export surface / constants
// ---------------------------------------------------------------------------

#[test]
fn export_surface_and_constants() {
    assert_eq!(AIR_RENDER_ABI_VERSION, 3);
    assert_eq!(wasm_abi::air_render_abi_version(), 3);
    assert_eq!(GROUP_BOUNDS_ABI_VERSION, 1);
    assert_eq!(wasm_abi::air_render_group_bounds_abi_version(), 1);
    assert_eq!(GROUP_BOUNDS_IN_STRIDE_FLOATS, 8);
    assert_eq!(GROUP_BOUNDS_OUT_STRIDE_FLOATS, 5);
    assert_eq!(wasm_abi::air_render_group_bounds_in_stride_floats(), 8);
    assert_eq!(wasm_abi::air_render_group_bounds_out_stride_floats(), 5);
    assert_eq!(GROUP_BOUNDS_MAX_DIMENSION, 16384);
    assert_eq!(wasm_abi::air_render_group_bounds_max_dimension(), 16384);
    assert_eq!(GROUP_BOUNDS_INSET_SENTINEL, -1.0);
    // Input row layout.
    assert_eq!(GROUP_BOUNDS_IN_OFF_X, 0);
    assert_eq!(GROUP_BOUNDS_IN_OFF_Y, 1);
    assert_eq!(GROUP_BOUNDS_IN_OFF_WIDTH, 2);
    assert_eq!(GROUP_BOUNDS_IN_OFF_HEIGHT, 3);
    assert_eq!(GROUP_BOUNDS_IN_OFF_BOX_SHADOW_OUTSET, 4);
    assert_eq!(GROUP_BOUNDS_IN_OFF_TEXT_SHADOW_OUTSET, 5);
    assert_eq!(GROUP_BOUNDS_IN_OFF_FILTER_OUTSET, 6);
    assert_eq!(GROUP_BOUNDS_IN_OFF_VALID_FLAG, 7);
    // Output row layout.
    assert_eq!(GROUP_BOUNDS_OUT_OFF_X, 0);
    assert_eq!(GROUP_BOUNDS_OUT_OFF_Y, 1);
    assert_eq!(GROUP_BOUNDS_OUT_OFF_WIDTH, 2);
    assert_eq!(GROUP_BOUNDS_OUT_OFF_HEIGHT, 3);
    assert_eq!(GROUP_BOUNDS_OUT_OFF_FLAGS, 4);
    assert_eq!(GROUP_BOUNDS_OUT_FLAG_UNION, 1);
    assert_eq!(GROUP_BOUNDS_MAX_ITEMS, 65536);

    // Existing table strides stay untouched.
    assert_eq!(wasm_abi::air_render_item_stride_floats(), 72);
    assert_eq!(wasm_abi::air_render_instance_stride_floats(), 44);
    assert_eq!(wasm_abi::air_render_bg_conic_stride_floats(), 16);
    assert_eq!(wasm_abi::air_render_bg_geometry_stride_floats(), 24);
    assert_eq!(wasm_abi::air_render_filter_step_matrix_stride_floats(), 16);

    // abi-v13 surface: 101 functions / 104 exports.
    assert_eq!(kernel::core_embed::EXPORT_FUNCTION_COUNT, 101);
    assert_eq!(kernel::core_embed::WASM_EXPORT_COUNT, 104);
    assert_eq!(kernel::core_embed::V1_EXPORT_FUNCTION_NAMES.len(), 43);
    for added in [
        "air_render_group_bounds_abi_version",
        "air_render_group_shadow_outset",
        "air_render_group_blur_outset",
        "air_render_group_bounds_in_stride_floats",
        "air_render_group_bounds_out_stride_floats",
        "air_render_group_bounds_compute",
        "air_render_group_bounds_max_dimension",
    ] {
        assert!(
            kernel::core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
            "missing abi-v13 export {added}"
        );
        assert!(
            !kernel::core_embed::V1_EXPORT_FUNCTION_NAMES.contains(&added),
            "{added} must not be part of the v1 export list"
        );
    }
    for name in kernel::core_embed::V1_EXPORT_FUNCTION_NAMES {
        assert!(kernel::core_embed::EXPORT_FUNCTION_NAMES.contains(&name));
    }
    let names = kernel::core_embed::EXPORT_FUNCTION_NAMES;
    let mut sorted = names.to_vec();
    sorted.sort_unstable();
    assert_eq!(names.to_vec(), sorted, "export name list stays sorted");
    let symbols = kernel::core_embed::export_symbols();
    assert_eq!(symbols.len(), kernel::core_embed::EXPORT_FUNCTION_COUNT);
    for (symbol, expected) in symbols
        .iter()
        .zip(kernel::core_embed::EXPORT_FUNCTION_NAMES)
    {
        assert_eq!(symbol.name, expected);
        assert_ne!(symbol.address, 0);
    }
    assert_eq!(
        kernel::core_embed::export_symbols()
            .iter()
            .find(|s| s.name == "air_render_group_bounds_compute")
            .unwrap()
            .address,
        wasm_abi::air_render_group_bounds_compute as *const () as usize
    );
}

// ---------------------------------------------------------------------------
// 2. shadow_outset / blur_outset parity (JS shadowOutsetFor / filterBlurOutset)
// ---------------------------------------------------------------------------

#[test]
fn shadow_and_blur_outset_match_js_formulas() {
    // JS: shadowOutsetFor({ offsetX: 0, offsetY: 10, blur: 30 }) === 55.
    assert_eq!(
        wasm_abi::air_render_group_shadow_outset(0.0, 10.0, 30.0, 0.0, 0),
        55.0
    );
    // JS: shadowOutsetFor({ offsetX: 3, offsetY: 4, blur: 0, spread: 2 }) === 7.
    assert_eq!(
        wasm_abi::air_render_group_shadow_outset(3.0, 4.0, 0.0, 2.0, 0),
        7.0
    );
    assert_eq!(
        wasm_abi::air_render_group_shadow_outset(0.0, 0.0, 0.0, 0.0, 0),
        0.0
    );
    // Negative blur clamps to 0 (JS `Math.max(0, blur)`); negative spread
    // takes |spread|.
    assert_eq!(
        wasm_abi::air_render_group_shadow_outset(0.0, 0.0, -20.0, -3.0, 0),
        3.0
    );
    // Blur reach = 3 * blur / 2.
    close(
        wasm_abi::air_render_group_shadow_outset(0.0, 0.0, 10.0, 0.0, 0),
        15.0,
        "blur 10 reach",
    );
    // hypot(3, 4) = 5, 3*20/2 = 30, |7| = 7 -> 42.
    close(
        wasm_abi::air_render_group_shadow_outset(3.0, 4.0, 20.0, 7.0, 0),
        42.0,
        "mixed shadow",
    );
    // Fractional blur / offsets are computed in f64 with one f32 rounding.
    let got = wasm_abi::air_render_group_shadow_outset(1.5, 2.25, 7.5, 0.125, 0);
    let expected = 3.0 * 7.5 / 2.0 + 0.125 + (1.5f64 * 1.5 + 2.25 * 2.25).sqrt();
    close(got, expected, "fractional shadow");

    // inset_flag != 0 -> skip sentinel -1.0.
    assert_eq!(
        wasm_abi::air_render_group_shadow_outset(0.0, 10.0, 30.0, 0.0, 1),
        -1.0
    );
    assert_eq!(
        wasm_abi::air_render_group_shadow_outset(0.0, 0.0, 0.0, 0.0, 7),
        -1.0
    );

    // Non-finite geometry -> 16384 sentinel.
    for (dx, dy, blur, spread) in [
        (f32::NAN, 0.0, 10.0, 0.0),
        (0.0, f32::INFINITY, 10.0, 0.0),
        (0.0, 0.0, f32::NAN, 0.0),
        (0.0, 0.0, 10.0, f32::NEG_INFINITY),
    ] {
        assert_eq!(
            wasm_abi::air_render_group_shadow_outset(dx, dy, blur, spread, 0),
            16384.0,
            "non-finite shadow {dx} {dy} {blur} {spread}"
        );
    }
    // Finite huge blur: finite f32 result, unclamped (JS returns the finite
    // reach; only non-finite reach falls back to 16384).
    assert_eq!(
        wasm_abi::air_render_group_shadow_outset(0.0, 0.0, 1.0e9, 0.0, 0),
        1.5e9f32
    );

    // blur_outset: filterBlurOutset parity.
    assert_eq!(wasm_abi::air_render_group_blur_outset(30.0), 45.0);
    assert_eq!(wasm_abi::air_render_group_blur_outset(0.0), 0.0);
    assert_eq!(wasm_abi::air_render_group_blur_outset(-5.0), 0.0);
    close(wasm_abi::air_render_group_blur_outset(7.0), 10.5, "blur 7");
    assert_eq!(wasm_abi::air_render_group_blur_outset(f32::NAN), 16384.0);
    assert_eq!(
        wasm_abi::air_render_group_blur_outset(f32::INFINITY),
        16384.0
    );
    assert_eq!(
        wasm_abi::air_render_group_blur_outset(f32::NEG_INFINITY),
        16384.0
    );
}

// ---------------------------------------------------------------------------
// 3. compute: union / floor-ceil / unclamped
// ---------------------------------------------------------------------------

#[test]
fn compute_union_matches_desired_group_paint_bounds() {
    // Parent 100,50 80x40; child with drop-shadow outset 55 -> JS
    // computeGroupPaintBounds => { x: 45, y: -5, width: 190, height: 150 }.
    let (status, out) = compute(&[
        row(100.0, 50.0, 80.0, 40.0, 0.0, 0.0, 0.0, 1.0),
        row(100.0, 50.0, 80.0, 40.0, 0.0, 0.0, 55.0, 1.0),
    ]);
    assert_eq!(status, GROUP_BOUNDS_STATUS_OK);
    assert_eq!(out, [45.0, -5.0, 190.0, 150.0, 1.0]);

    // No children -> content rect only (JS computeGroupPaintBounds(PARENT, []) === PARENT).
    let (status, out) = compute(&[row(100.0, 50.0, 80.0, 40.0, 0.0, 0.0, 0.0, 1.0)]);
    assert_eq!(status, GROUP_BOUNDS_STATUS_OK);
    assert_eq!(out, [100.0, 50.0, 80.0, 40.0, 1.0]);

    // Fractional union floors min and ceils max.
    let (status, out) = compute(&[
        row(10.25, 20.75, 30.5, 40.5, 0.0, 0.0, 0.0, 1.0),
        row(-3.5, 5.1, 2.0, 2.0, 0.0, 0.0, 0.0, 1.0),
    ]);
    assert_eq!(status, GROUP_BOUNDS_STATUS_OK);
    // x0 = -3.5 -> -4; y0 = 5.1 -> 5; x1 = 40.75 -> 41; y1 = 61.25 -> 62.
    assert_eq!(out, [-4.0, 5.0, 45.0, 57.0, 1.0]);

    // Inset sentinel (-1) and zero outsets contribute nothing; only the
    // outer shadow expands (JS mixed inset+outer list reduces by max outer).
    let (status, out) = compute(&[
        row(100.0, 50.0, 80.0, 40.0, 0.0, 0.0, 0.0, 1.0),
        row(100.0, 50.0, 80.0, 40.0, -1.0, 0.0, 0.0, 1.0),
    ]);
    assert_eq!(status, GROUP_BOUNDS_STATUS_OK);
    assert_eq!(out, [100.0, 50.0, 80.0, 40.0, 1.0]);

    // Box-shadow, text-shadow and filter outsets all expand the same child;
    // the effective reach is the max of the three (grow is monotone).
    let (status, out) = compute(&[
        row(100.0, 50.0, 80.0, 40.0, 0.0, 0.0, 0.0, 1.0),
        row(100.0, 50.0, 80.0, 40.0, 7.0, 55.0, 15.0, 1.0),
    ]);
    assert_eq!(status, GROUP_BOUNDS_STATUS_OK);
    assert_eq!(out, [45.0, -5.0, 190.0, 150.0, 1.0]);

    // Unreadable child rows (NaN / negative w) are skipped; validFlag == 0
    // rows are skipped; a child outside the parent still unions in.
    let (status, out) = compute(&[
        row(100.0, 50.0, 80.0, 40.0, 0.0, 0.0, 0.0, 1.0),
        row(f32::NAN, 0.0, 10.0, 10.0, 0.0, 0.0, 0.0, 1.0),
        row(0.0, 0.0, -5.0, 10.0, 0.0, 0.0, 0.0, 1.0),
        row(500.0, 500.0, 10.0, 10.0, 0.0, 0.0, 0.0, 0.0),
        row(150.0, 70.0, 60.0, 50.0, 0.0, 0.0, 15.0, 1.0),
    ]);
    assert_eq!(status, GROUP_BOUNDS_STATUS_OK);
    // child 150..210 + 15 -> 225; 70..120 + 15 -> 135.
    assert_eq!(out, [100.0, 50.0, 125.0, 85.0, 1.0]);

    // Huge finite reach stays UNCLAMPED (JS computeDesiredGroupPaintBounds is
    // unclamped; only the standalone computeGroupPaintBounds caps to 16384).
    let (status, out) = compute(&[
        row(0.0, 0.0, 10.0, 10.0, 0.0, 0.0, 0.0, 1.0),
        row(0.0, 0.0, 10.0, 10.0, 0.0, 0.0, 16384.0, 1.0),
    ]);
    assert_eq!(status, GROUP_BOUNDS_STATUS_OK);
    assert_eq!(out, [-16384.0, -16384.0, 32778.0, 32778.0, 1.0]);

    // Non-finite outset columns are ignored by the JS `grow` guard
    // (`!Number.isFinite(g) || g <= 0`).
    let (status, out) = compute(&[
        row(0.0, 0.0, 10.0, 10.0, 0.0, 0.0, 0.0, 1.0),
        row(0.0, 0.0, 10.0, 10.0, f32::NAN, f32::INFINITY, f32::NEG_INFINITY, 1.0),
    ]);
    assert_eq!(status, GROUP_BOUNDS_STATUS_OK);
    assert_eq!(out, [0.0, 0.0, 10.0, 10.0, 1.0]);
}

// ---------------------------------------------------------------------------
// 4. compute: empty / degenerate / fail-closed
// ---------------------------------------------------------------------------

#[test]
fn compute_empty_and_degenerate_cases_clear_output() {
    // item_count == 0 -> EMPTY, output cleared.
    let input: [f32; 8] = [0.0; 8];
    let mut out = [7.0f32; 5];
    let status = unsafe {
        group_bounds::group_bounds_compute_arena(input.as_ptr(), 0, out.as_mut_ptr())
    };
    assert_eq!(status, GROUP_BOUNDS_STATUS_EMPTY);
    assert_eq!(out, [0.0; 5]);

    // Unreadable base (NaN / negative width) -> EMPTY (JS null).
    for bad in [
        row(f32::NAN, 0.0, 10.0, 10.0, 0.0, 0.0, 0.0, 1.0),
        row(0.0, f32::INFINITY, 10.0, 10.0, 0.0, 0.0, 0.0, 1.0),
        row(0.0, 0.0, -1.0, 10.0, 0.0, 0.0, 0.0, 1.0),
        row(0.0, 0.0, 10.0, -0.5, 0.0, 0.0, 0.0, 1.0),
        row(0.0, 0.0, 10.0, 10.0, 0.0, 0.0, 0.0, 0.0),
    ] {
        let (status, out) = compute(&[bad]);
        assert_eq!(status, GROUP_BOUNDS_STATUS_EMPTY, "base {bad:?}");
        assert_eq!(out, [0.0; 5]);
    }

    // Zero-area base with no expanding child -> degenerate -> EMPTY.
    let (status, out) = compute(&[row(5.0, 5.0, 0.0, 10.0, 0.0, 0.0, 0.0, 1.0)]);
    assert_eq!(status, GROUP_BOUNDS_STATUS_EMPTY);
    assert_eq!(out, [0.0; 5]);

    // A bad validFlag (outside {0, 1}) fails closed as INVALID_ARG.
    let (status, out) = compute(&[
        row(0.0, 0.0, 10.0, 10.0, 0.0, 0.0, 0.0, 1.0),
        row(0.0, 0.0, 10.0, 10.0, 0.0, 0.0, 0.0, 2.0),
    ]);
    assert_eq!(status, GROUP_BOUNDS_STATUS_INVALID_ARG);
    assert_eq!(out, [0.0; 5]);

    // item_count above GROUP_BOUNDS_MAX_ITEMS fails closed as INVALID_ARG.
    let input = [0.0f32; 8];
    let mut out = [9.0f32; 5];
    let status = unsafe {
        group_bounds::group_bounds_compute_arena(
            input.as_ptr(),
            GROUP_BOUNDS_MAX_ITEMS as usize + 1,
            out.as_mut_ptr(),
        )
    };
    assert_eq!(status, GROUP_BOUNDS_STATUS_INVALID_ARG);
    assert_eq!(out, [0.0; 5]);
}

#[test]
fn compute_pointer_validation_fails_closed() {
    let input = flat(&[
        row(0.0, 0.0, 10.0, 10.0, 0.0, 0.0, 0.0, 1.0),
        row(0.0, 0.0, 10.0, 10.0, 5.0, 0.0, 0.0, 1.0),
    ]);
    let mut out = [3.0f32; 5];

    // Null input pointer -> OOB, output cleared.
    let status = unsafe {
        group_bounds::group_bounds_compute_arena(std::ptr::null(), 2, out.as_mut_ptr())
    };
    assert_eq!(status, GROUP_BOUNDS_STATUS_OOB);
    assert_eq!(out, [0.0; 5]);

    // Null output pointer -> OOB (no write possible).
    let status = unsafe {
        group_bounds::group_bounds_compute_arena(input.as_ptr(), 2, std::ptr::null_mut())
    };
    assert_eq!(status, GROUP_BOUNDS_STATUS_OOB);

    // Misaligned input pointer -> MISALIGNED, output cleared.
    out = [3.0f32; 5];
    let misaligned_in = unsafe { (input.as_ptr() as *const u8).add(1) as *const f32 };
    let status = unsafe {
        group_bounds::group_bounds_compute_arena(misaligned_in, 2, out.as_mut_ptr())
    };
    assert_eq!(status, GROUP_BOUNDS_STATUS_MISALIGNED);
    assert_eq!(out, [0.0; 5]);

    // Misaligned output pointer -> MISALIGNED (never written).
    let mut out_buf = [3.0f32; 6];
    let misaligned_out = unsafe { (out_buf.as_mut_ptr() as *mut u8).add(1) as *mut f32 };
    let status = unsafe {
        group_bounds::group_bounds_compute_arena(input.as_ptr(), 2, misaligned_out)
    };
    assert_eq!(status, GROUP_BOUNDS_STATUS_MISALIGNED);
    assert_eq!(out_buf, [3.0f32; 6], "misaligned output must stay untouched");

    // Off-wasm the raw u32 wasm entry fails closed with OOB.
    #[cfg(not(target_arch = "wasm32"))]
    {
        assert_eq!(
            wasm_abi::air_render_group_bounds_compute(input.as_ptr() as usize as u32, 2, out.as_mut_ptr() as usize as u32),
            GROUP_BOUNDS_STATUS_OOB
        );
    }
}

#[test]
fn module_constant_consistency() {
    assert_eq!(GROUP_BOUNDS_IN_STRIDE_FLOATS, GROUP_BOUNDS_IN_OFF_VALID_FLAG + 1);
    assert_eq!(
        GROUP_BOUNDS_OUT_STRIDE_FLOATS,
        GROUP_BOUNDS_OUT_OFF_FLAGS + 1
    );
    assert_eq!(group_bounds::GROUP_BOUNDS_STATUS_OK, 0);
    assert_eq!(group_bounds::GROUP_BOUNDS_STATUS_EMPTY, 1);
    assert_eq!(group_bounds::GROUP_BOUNDS_STATUS_INVALID_ARG, 2);
    assert_eq!(group_bounds::GROUP_BOUNDS_STATUS_OOB, 11);
    assert_eq!(group_bounds::GROUP_BOUNDS_STATUS_MISALIGNED, 12);
    assert_eq!(
        group_bounds::shadow_outset(0.0, 0.0, 0.0, 0.0, 1),
        GROUP_BOUNDS_INSET_SENTINEL
    );
    assert_eq!(
        group_bounds::shadow_outset(f32::NAN, 0.0, 0.0, 0.0, 0),
        GROUP_BOUNDS_MAX_DIMENSION as f32
    );
    assert_eq!(
        group_bounds::blur_outset(f32::NAN),
        GROUP_BOUNDS_MAX_DIMENSION as f32
    );
}
