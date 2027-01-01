//! M489 `values-parse` feature integration tests: bounded C ABI over
//! `crate::values` (`air_style_value_*` exports), record layouts, typed
//! status codes, fail-closed buffer clearing, pointer validation and
//! thread-local state isolation.

#![cfg(feature = "values-parse")]

use audit_arena::stage_ensure;
use audit_style_kernel::abi;
use audit_style_kernel::core_embed::ABI_FUNCTION_EXPORTS;
use audit_style_kernel::values::Color;
use audit_style_kernel::values_parse::{
    abi_state, COLOR_STRIDE, FILTER_STRIDE, LENGTH_STRIDE, LEN_UNIT_AUTO, LEN_UNIT_CALC,
    LEN_UNIT_PX, NO_TEXT, TRANSFORM_STRIDE, VALUE_ABI_VERSION, VALUE_ERR_BAD_INPUT,
    VALUE_ERR_EMPTY, VALUE_ERR_INVALID, VALUE_ERR_LIMIT, VALUE_OK,
};
use audit_style_kernel::{STATUS_INPUT_MISALIGNED, STATUS_OUT_OF_BOUNDS};

fn stage(bytes: &[u8]) -> *const u8 {
    let base = stage_ensure(audit_arena::STYLE_SLOT, bytes.len()).expect("stage Style slot");
    if !bytes.is_empty() {
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), base, bytes.len());
        }
    }
    base as *const u8
}

fn f32_at(words: &[u32], index: usize) -> f32 {
    f32::from_bits(words[index])
}

#[test]
fn abi_version_and_export_surface() {
    assert_eq!(abi::air_style_value_abi_version(), VALUE_ABI_VERSION);
    assert_eq!(VALUE_ABI_VERSION, 1);
    for name in [
        "air_style_value_abi_version",
        "air_style_value_parse_length",
        "air_style_value_parse_color",
        "air_style_value_parse_filter",
        "air_style_value_parse_transform",
        "air_style_value_result_ptr",
        "air_style_value_result_count",
        "air_style_value_result_stride",
        "air_style_value_text_ptr",
        "air_style_value_text_len",
        "air_style_value_error_code",
    ] {
        assert!(ABI_FUNCTION_EXPORTS.contains(&name), "missing export {name}");
    }
    let expected = 15
        + if cfg!(feature = "abi-v3") { 2 } else { 0 }
        + if cfg!(feature = "content-info") { 3 } else { 0 }
        + if cfg!(feature = "selector-parse") { 8 } else { 0 }
        + if cfg!(feature = "selector-query") { 5 } else { 0 }
        + if cfg!(feature = "values-parse") { 11 } else { 0 }
        + if cfg!(feature = "inline-parse") { 11 } else { 0 }
        + if cfg!(feature = "clip-geometry-box") { 2 } else { 0 }
        + if cfg!(feature = "values-parse-ext") { 33 } else { 0 }
        + if cfg!(feature = "inline-parse-ext") { 3 } else { 0 }
        + if cfg!(feature = "computed-extras") { 8 } else { 0 }
        + if cfg!(feature = "svg-paint") { 3 } else { 0 };
    assert_eq!(ABI_FUNCTION_EXPORTS.len(), expected);
}

#[test]
fn length_roundtrip_and_error_paths() {
    let text = b"12.5px";
    let ptr = stage(text);
    assert_eq!(abi::values_parse_length_arena(ptr, text.len()), VALUE_OK);
    assert_eq!(abi::air_style_value_result_count(), 1);
    assert_eq!(abi::air_style_value_result_stride(), LENGTH_STRIDE);
    assert_eq!(abi::air_style_value_error_code(), 0);
    assert_ne!(abi::air_style_value_result_ptr(), 0);
    let rec = abi_state::records();
    assert_eq!(rec.len(), 4);
    assert_eq!(rec[0], LEN_UNIT_PX);
    assert_eq!(f32_at(&rec, 1), 12.5);
    assert_eq!(rec[2], NO_TEXT);
    assert_eq!(rec[3], 0);

    let auto = b"auto";
    let ptr = stage(auto);
    assert_eq!(abi::values_parse_length_arena(ptr, auto.len()), VALUE_OK);
    assert_eq!(abi_state::records()[0], LEN_UNIT_AUTO);

    let calc = b"calc(100% - 10px)";
    let ptr = stage(calc);
    assert_eq!(abi::values_parse_length_arena(ptr, calc.len()), VALUE_OK);
    let rec = abi_state::records();
    assert_eq!(rec[0], LEN_UNIT_CALC);
    assert_eq!(rec[2], 0);
    assert_eq!(rec[3] as usize, calc.len());
    assert_eq!(abi_state::text(), calc.to_vec());
    assert_ne!(abi::air_style_value_text_ptr(), 0);
    assert_eq!(abi::air_style_value_text_len() as usize, calc.len());

    // Invalid value clears the buffers fail-closed and sets the status.
    let bad = b"nope";
    let ptr = stage(bad);
    assert_eq!(abi::values_parse_length_arena(ptr, bad.len()), VALUE_ERR_INVALID);
    assert_eq!(abi::air_style_value_error_code(), VALUE_ERR_INVALID);
    assert_eq!(abi::air_style_value_result_ptr(), 0);
    assert_eq!(abi::air_style_value_result_count(), 0);
    assert_eq!(abi::air_style_value_result_stride(), 0);
    assert_eq!(abi::air_style_value_text_ptr(), 0);
    assert_eq!(abi::air_style_value_text_len(), 0);

    // Empty input is its own typed status.
    let empty = b"   ";
    let ptr = stage(empty);
    assert_eq!(abi::values_parse_length_arena(ptr, empty.len()), VALUE_ERR_EMPTY);
    assert_eq!(abi::air_style_value_error_code(), VALUE_ERR_EMPTY);

    // f32 overflow is a typed limit error.
    let huge = b"1e300px";
    let ptr = stage(huge);
    assert_eq!(abi::values_parse_length_arena(ptr, huge.len()), VALUE_ERR_LIMIT);
    assert_eq!(abi::air_style_value_error_code(), VALUE_ERR_LIMIT);
}

#[test]
fn color_roundtrip_currentcolor_and_mix() {
    let red = b"#ff0000";
    let ptr = stage(red);
    assert_eq!(abi::values_parse_color_arena(ptr, red.len(), None), VALUE_OK);
    let rec = abi_state::records();
    assert_eq!(rec.len(), 4);
    assert_eq!(abi::air_style_value_result_stride(), COLOR_STRIDE);
    assert_eq!(f32_at(&rec, 0), 1.0);
    assert_eq!(f32_at(&rec, 1), 0.0);
    assert_eq!(f32_at(&rec, 2), 0.0);
    assert_eq!(f32_at(&rec, 3), 1.0);

    let cur = Color { r: 0.25, g: 0.5, b: 0.75, a: 1.0 };
    let current = b"currentcolor";
    let ptr = stage(current);
    assert_eq!(
        abi::values_parse_color_arena(ptr, current.len(), Some(cur)),
        VALUE_OK
    );
    let rec = abi_state::records();
    assert_eq!(f32_at(&rec, 0), 0.25);
    assert_eq!(f32_at(&rec, 1), 0.5);
    assert_eq!(f32_at(&rec, 2), 0.75);

    // currentcolor without a current color fails closed.
    assert_eq!(
        abi::values_parse_color_arena(ptr, current.len(), None),
        VALUE_ERR_INVALID
    );
    assert_eq!(abi::air_style_value_error_code(), VALUE_ERR_INVALID);
    assert_eq!(abi::air_style_value_result_count(), 0);

    let mix = b"color-mix(in srgb, red 50%, blue 50%)";
    let ptr = stage(mix);
    assert_eq!(abi::values_parse_color_arena(ptr, mix.len(), None), VALUE_OK);
    let rec = abi_state::records();
    assert!((f32_at(&rec, 0) - 0.5).abs() < 1e-6);
    assert!((f32_at(&rec, 2) - 0.5).abs() < 1e-6);
    assert_eq!(f32_at(&rec, 3), 1.0);
}

#[test]
fn filter_roundtrip_and_url_text() {
    let ctx = audit_style_kernel::values::LengthCtx::new(16.0, 16.0, 1000.0, 800.0);
    let text = b"blur(4px) brightness(120%) drop-shadow(2px 3px 4px rgba(0,0,0,0.5))";
    let ptr = stage(text);
    assert_eq!(
        abi::values_parse_filter_arena(ptr, text.len(), Color::BLACK, &ctx),
        VALUE_OK
    );
    assert_eq!(abi::air_style_value_result_count(), 3);
    assert_eq!(abi::air_style_value_result_stride(), FILTER_STRIDE);
    let rec = abi_state::records();
    assert_eq!(rec.len(), 33);
    assert_eq!(rec[0], 1); // FILTER_KIND_BLUR
    assert_eq!(f32_at(&rec, 1), 4.0);
    assert_eq!(rec[11], 2); // FILTER_KIND_BRIGHTNESS
    assert_eq!(f32_at(&rec, 12), 1.2);
    assert_eq!(rec[22], 11); // FILTER_KIND_DROP_SHADOW
    assert_eq!(f32_at(&rec, 23), 0.0); // value unused for drop-shadow
    assert_eq!(f32_at(&rec, 24), 2.0);
    assert_eq!(f32_at(&rec, 25), 3.0);
    assert_eq!(f32_at(&rec, 26), 4.0);
    assert_eq!(f32_at(&rec, 30), 0.5);

    let url = b"url(icon.svg)";
    let ptr = stage(url);
    assert_eq!(
        abi::values_parse_filter_arena(ptr, url.len(), Color::BLACK, &ctx),
        VALUE_OK
    );
    let rec = abi_state::records();
    assert_eq!(rec[0], 10); // FILTER_KIND_URL
    assert_eq!(rec[9], 0);
    assert_eq!(rec[10] as usize, url.len() - 5);
    assert_eq!(abi_state::text(), b"icon.svg".to_vec());

    let none = b"none";
    let ptr = stage(none);
    assert_eq!(
        abi::values_parse_filter_arena(ptr, none.len(), Color::BLACK, &ctx),
        VALUE_OK
    );
    assert_eq!(abi::air_style_value_result_count(), 0);
    assert_eq!(abi::air_style_value_result_ptr(), 0);
    assert_eq!(abi::air_style_value_result_stride(), FILTER_STRIDE);

    let bad = b"notafilter(1px)";
    let ptr = stage(bad);
    assert_eq!(
        abi::values_parse_filter_arena(ptr, bad.len(), Color::BLACK, &ctx),
        VALUE_ERR_INVALID
    );
    assert_eq!(abi::air_style_value_result_stride(), 0);
}

#[test]
fn transform_roundtrip_and_percent_coefficients() {
    let ctx = audit_style_kernel::values::LengthCtx::new(16.0, 16.0, 1000.0, 800.0);
    let text = b"translate(10px, 20px) scale(2)";
    let ptr = stage(text);
    assert_eq!(abi::values_parse_transform_arena(ptr, text.len(), &ctx), VALUE_OK);
    assert_eq!(abi::air_style_value_result_count(), 1);
    assert_eq!(abi::air_style_value_result_stride(), TRANSFORM_STRIDE);
    let rec = abi_state::records();
    assert_eq!(rec.len(), 12);
    let matrix: Vec<f32> = rec[0..6].iter().map(|b| f32::from_bits(*b)).collect();
    assert_eq!(matrix, vec![2.0, 0.0, 0.0, 2.0, 10.0, 20.0]);
    assert_eq!(rec[10], 0);
    assert_eq!(rec[11], 0);

    let pct = b"translate(50%, 10%)";
    let ptr = stage(pct);
    assert_eq!(abi::values_parse_transform_arena(ptr, pct.len(), &ctx), VALUE_OK);
    let rec = abi_state::records();
    assert_eq!(f32_at(&rec, 6), 50.0);
    assert_eq!(f32_at(&rec, 7), 0.0);
    assert_eq!(f32_at(&rec, 8), 0.0);
    assert_eq!(f32_at(&rec, 9), 10.0);
    assert_eq!(rec[10], 1);

    let none = b"none";
    let ptr = stage(none);
    assert_eq!(abi::values_parse_transform_arena(ptr, none.len(), &ctx), VALUE_ERR_INVALID);
    assert_eq!(abi::air_style_value_result_stride(), 0);
}

#[test]
fn pointer_validation_and_invalid_utf8() {
    let text = b"4px";
    let ptr = stage(text);
    assert_eq!(abi::values_parse_length_arena(ptr, text.len()), VALUE_OK);
    // Out-of-window pointer -> status 11, buffers cleared.
    assert_eq!(abi::values_parse_length_arena(1 as *const u8, 4), STATUS_OUT_OF_BOUNDS);
    assert_eq!(abi::air_style_value_error_code(), STATUS_OUT_OF_BOUNDS);
    assert_eq!(abi::air_style_value_result_ptr(), 0);
    // Misaligned in-window pointer -> status 12.
    let padded = b"4px      ";
    let base = stage(padded);
    let misaligned = unsafe { base.add(1) };
    assert_eq!(
        abi::values_parse_length_arena(misaligned, padded.len() - 1),
        STATUS_INPUT_MISALIGNED
    );
    assert_eq!(abi::air_style_value_error_code(), STATUS_INPUT_MISALIGNED);
    // Invalid UTF-8 -> typed bad-input status.
    let invalid = [0xffu8, 0xfe];
    let ptr = stage(&invalid);
    assert_eq!(
        abi::values_parse_length_arena(ptr, invalid.len()),
        VALUE_ERR_BAD_INPUT
    );
    assert_eq!(abi::air_style_value_error_code(), VALUE_ERR_BAD_INPUT);
    // len == 0 accepted at any pointer -> empty input.
    assert_eq!(
        abi::values_parse_length_arena(std::ptr::null(), 0),
        VALUE_ERR_EMPTY
    );
    assert_eq!(
        abi::values_parse_length_arena(0xffff_ffffusize as *const u8, 0),
        VALUE_ERR_EMPTY
    );
}

#[test]
fn state_is_thread_local() {
    let text = b"8px";
    let ptr = stage(text);
    assert_eq!(abi::values_parse_length_arena(ptr, text.len()), VALUE_OK);
    assert_eq!(abi::air_style_value_result_count(), 1);
    let (count, stride, err) = std::thread::spawn(|| {
        (
            abi::air_style_value_result_count(),
            abi::air_style_value_result_stride(),
            abi::air_style_value_error_code(),
        )
    })
    .join()
    .unwrap();
    assert_eq!((count, stride, err), (0, 0, 0));
}
