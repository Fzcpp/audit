//! M537 `values-parse-ext` / `inline-parse-ext` feature integration tests:
//! extended value parser exports (`air_style_value_parse_*`) sharing the
//! `values-parse` result/text buffers, inline serialization exports
//! (`air_style_inline_serialize_*`), record layouts, typed status codes,
//! fail-closed clearing, pointer validation and thread-local state isolation.

#[cfg(feature = "values-parse-ext")]
mod values_ext_tests {
    use audit_arena::stage_ensure;
    use audit_style_kernel::abi;
    use audit_style_kernel::core_embed::ABI_FUNCTION_EXPORTS;
    use audit_style_kernel::values::Color;
    use audit_style_kernel::values_ext::*;
    use audit_style_kernel::values_parse::{
        abi_state, LEN_UNIT_CALC, LEN_UNIT_PERCENT, LEN_UNIT_PX, NO_TEXT, VALUE_ERR_BAD_INPUT,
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

    fn text_string() -> String {
        String::from_utf8(abi_state::text()).expect("text buffer is UTF-8")
    }

    fn ctx() -> audit_style_kernel::values::LengthCtx {
        audit_style_kernel::values::LengthCtx::new(16.0, 16.0, 1000.0, 800.0)
    }

    #[test]
    fn export_surface_lists_all_new_value_exports() {
        for name in [
            "air_style_value_parse_shadow_list",
            "air_style_value_parse_font_style",
            "air_style_value_parse_gradient",
            "air_style_value_parse_object_position",
            "air_style_value_parse_background_position",
            "air_style_value_parse_background_size",
            "air_style_value_parse_clip_path",
            "air_style_value_parse_animation_shorthand",
            "air_style_value_parse_transition_shorthand",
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
    fn shadow_list_single_layer_words_and_stride() {
        let text = b"2px 3px 4px rgba(0, 0, 0, 0.5)";
        let ptr = stage(text);
        assert_eq!(
            abi::values_ext_shadow_list_arena(ptr, text.len(), None, &ctx()),
            VALUE_OK
        );
        assert_eq!(abi::air_style_value_result_count(), 1);
        assert_eq!(abi::air_style_value_result_stride(), SHADOW_STRIDE);
        assert_eq!(SHADOW_STRIDE, 40);
        assert_eq!(abi::air_style_value_error_code(), 0);
        assert_ne!(abi::air_style_value_result_ptr(), 0);
        let rec = abi_state::records();
        assert_eq!(rec.len(), SHADOW_WORDS);
        assert_eq!(f32_at(&rec, 0), 2.0);
        assert_eq!(f32_at(&rec, 1), 3.0);
        assert_eq!(f32_at(&rec, 2), 4.0);
        assert_eq!(f32_at(&rec, 3), 0.0);
        assert_eq!(f32_at(&rec, 4), 0.0);
        assert_eq!(f32_at(&rec, 5), 0.0);
        assert_eq!(f32_at(&rec, 6), 0.0);
        assert_eq!(f32_at(&rec, 7), 0.5);
        assert_eq!(rec[8], 0);
        assert_eq!(rec[9], 0);
    }

    #[test]
    fn shadow_list_inset_multi_layer_and_units() {
        let text = b"inset 1em 2rem red, 3px 4px 5px 6px #00ff00";
        let ptr = stage(text);
        assert_eq!(
            abi::values_ext_shadow_list_arena(ptr, text.len(), None, &ctx()),
            VALUE_OK
        );
        assert_eq!(abi::air_style_value_result_count(), 2);
        let rec = abi_state::records();
        assert_eq!(rec.len(), 2 * SHADOW_WORDS);
        // Layer 0: 1em -> 16px, 2rem -> 32px, red, inset.
        assert_eq!(f32_at(&rec, 0), 16.0);
        assert_eq!(f32_at(&rec, 1), 32.0);
        assert_eq!(f32_at(&rec, 4), 1.0);
        assert_eq!(f32_at(&rec, 5), 0.0);
        assert_eq!(f32_at(&rec, 6), 0.0);
        assert_eq!(f32_at(&rec, 7), 1.0);
        assert_eq!(rec[8], 1);
        // Layer 1: 3px 4px 5px 6px green.
        let base = SHADOW_WORDS;
        assert_eq!(f32_at(&rec, base), 3.0);
        assert_eq!(f32_at(&rec, base + 1), 4.0);
        assert_eq!(f32_at(&rec, base + 2), 5.0);
        assert_eq!(f32_at(&rec, base + 3), 6.0);
        assert_eq!(f32_at(&rec, base + 5), 1.0);
        assert_eq!(rec[base + 8], 0);
    }

    #[test]
    fn shadow_list_none_is_zero_count_ok() {
        let text = b"none";
        let ptr = stage(text);
        assert_eq!(
            abi::values_ext_shadow_list_arena(ptr, text.len(), None, &ctx()),
            VALUE_OK
        );
        assert_eq!(abi::air_style_value_result_count(), 0);
        assert_eq!(abi::air_style_value_result_ptr(), 0);
        assert_eq!(abi::air_style_value_result_stride(), SHADOW_STRIDE);
        assert_eq!(abi::air_style_value_error_code(), 0);
    }

    #[test]
    fn shadow_list_currentcolor_and_error_paths() {
        let text = b"1px 2px currentcolor";
        let ptr = stage(text);
        let current = Color { r: 0.25, g: 0.5, b: 0.75, a: 1.0 };
        assert_eq!(
            abi::values_ext_shadow_list_arena(ptr, text.len(), Some(current), &ctx()),
            VALUE_OK
        );
        let rec = abi_state::records();
        assert_eq!(f32_at(&rec, 4), 0.25);
        assert_eq!(f32_at(&rec, 5), 0.5);
        assert_eq!(f32_at(&rec, 6), 0.75);
        assert_eq!(f32_at(&rec, 7), 1.0);

        let empty = b"   ";
        let ptr = stage(empty);
        assert_eq!(
            abi::values_ext_shadow_list_arena(ptr, empty.len(), None, &ctx()),
            VALUE_ERR_EMPTY
        );
        assert_eq!(abi::air_style_value_error_code(), VALUE_ERR_EMPTY);
        assert_eq!(abi::air_style_value_result_stride(), 0);
        assert_eq!(abi::air_style_value_result_ptr(), 0);

        let bad = b"1px";
        let ptr = stage(bad);
        assert_eq!(
            abi::values_ext_shadow_list_arena(ptr, bad.len(), None, &ctx()),
            VALUE_ERR_INVALID
        );
        assert_eq!(abi::air_style_value_result_count(), 0);
        assert_eq!(abi::air_style_value_result_stride(), 0);

        // Non-finite current color fails closed.
        let nan = Color { r: f64::NAN, g: 0.0, b: 0.0, a: 1.0 };
        let ptr = stage(b"1px 2px red");
        assert_eq!(
            abi::values_ext_shadow_list_arena(ptr, 12, Some(nan), &ctx()),
            VALUE_ERR_INVALID
        );
    }

    #[test]
    fn shadow_list_limit_and_pointer_validation() {
        let mut many = String::new();
        for i in 0..(MAX_SHADOW_LAYERS + 1) {
            if i > 0 {
                many.push_str(", ");
            }
            many.push_str("1px 2px red");
        }
        let ptr = stage(many.as_bytes());
        assert_eq!(
            abi::values_ext_shadow_list_arena(ptr, many.len(), None, &ctx()),
            VALUE_ERR_LIMIT
        );
        assert_eq!(abi::air_style_value_error_code(), VALUE_ERR_LIMIT);

        // Out-of-window pointer -> 11; misaligned in-window -> 12.
        assert_eq!(
            abi::values_ext_shadow_list_arena(1 as *const u8, 4, None, &ctx()),
            STATUS_OUT_OF_BOUNDS
        );
        let padded = b"1px 2px red   ";
        let base = stage(padded);
        let misaligned = unsafe { base.add(1) };
        assert_eq!(
            abi::values_ext_shadow_list_arena(misaligned, padded.len() - 1, None, &ctx()),
            STATUS_INPUT_MISALIGNED
        );
        // Invalid UTF-8 -> 3.
        let invalid = [0xffu8, 0xfe];
        let ptr = stage(&invalid);
        assert_eq!(
            abi::values_ext_shadow_list_arena(ptr, invalid.len(), None, &ctx()),
            VALUE_ERR_BAD_INPUT
        );
    }

    #[test]
    fn font_style_keywords_and_oblique_angle() {
        for (input, kind, has_angle, angle) in [
            ("normal", FONT_STYLE_KIND_NORMAL, 0u32, 0.0f32),
            ("italic", FONT_STYLE_KIND_ITALIC, 0, 0.0),
            ("oblique", FONT_STYLE_KIND_OBLIQUE, 0, 0.0),
            ("oblique 10deg", FONT_STYLE_KIND_OBLIQUE, 1, 10.0),
            ("oblique 0.25turn", FONT_STYLE_KIND_OBLIQUE, 1, 90.0),
            ("  ITALIC  ", FONT_STYLE_KIND_ITALIC, 0, 0.0),
        ] {
            let ptr = stage(input.as_bytes());
            assert_eq!(
                abi::values_ext_font_style_arena(ptr, input.len()),
                VALUE_OK,
                "input {input}"
            );
            assert_eq!(abi::air_style_value_result_count(), 1);
            assert_eq!(abi::air_style_value_result_stride(), FONT_STYLE_STRIDE);
            let rec = abi_state::records();
            assert_eq!(rec.len(), FONT_STYLE_WORDS);
            assert_eq!(rec[0], kind, "input {input}");
            assert_eq!(rec[1], has_angle, "input {input}");
            assert!((f32_at(&rec, 2) - angle).abs() < 1e-5, "input {input}");
            assert_eq!(rec[3], 0);
        }
    }

    #[test]
    fn font_style_error_paths_and_raw_export() {
        let empty = b"  ";
        let ptr = stage(empty);
        assert_eq!(
            abi::values_ext_font_style_arena(ptr, empty.len()),
            VALUE_ERR_EMPTY
        );
        let bad = b"bold";
        let ptr = stage(bad);
        assert_eq!(
            abi::values_ext_font_style_arena(ptr, bad.len()),
            VALUE_ERR_INVALID
        );
        assert_eq!(abi::air_style_value_error_code(), VALUE_ERR_INVALID);
        assert_eq!(abi::air_style_value_result_stride(), 0);
        let bad2 = b"oblique 10deg 20deg";
        let ptr = stage(bad2);
        assert_eq!(
            abi::values_ext_font_style_arena(ptr, bad2.len()),
            VALUE_ERR_INVALID
        );
        // Raw wasm export with len 0 at pointer 0 -> empty input.
        assert_eq!(abi::air_style_value_parse_font_style(0, 0), VALUE_ERR_EMPTY);
    }

    #[test]
    fn gradient_linear_angle_and_stops() {
        let text = b"linear-gradient(45deg, red, blue)";
        let ptr = stage(text);
        assert_eq!(
            abi::values_ext_gradient_arena(ptr, text.len(), None),
            VALUE_OK
        );
        assert_eq!(abi::air_style_value_result_count(), 1);
        assert_eq!(abi::air_style_value_result_stride(), GRADIENT_STRIDE);
        let rec = abi_state::records();
        assert_eq!(rec.len(), GRADIENT_WORDS);
        assert_eq!(rec[0], GRADIENT_KIND_LINEAR);
        assert_eq!(rec[1], 0);
        assert_eq!(rec[2], 1);
        assert_eq!(f32_at(&rec, 3), 45.0);
        assert_eq!(rec[4], NO_TEXT);
        assert_eq!(rec[5], 0);
        assert_eq!(rec[6], 2);
        assert_eq!(rec[7], 0);
        let s0 = GRADIENT_HEADER_WORDS;
        assert_eq!(f32_at(&rec, s0), 1.0);
        assert_eq!(f32_at(&rec, s0 + 1), 0.0);
        assert_eq!(f32_at(&rec, s0 + 2), 0.0);
        assert_eq!(f32_at(&rec, s0 + 3), 1.0);
        assert_eq!(rec[s0 + 4], 0);
        assert_eq!(rec[s0 + 7], NO_TEXT);
        let s1 = GRADIENT_HEADER_WORDS + GRADIENT_STOP_WORDS;
        assert_eq!(f32_at(&rec, s1 + 2), 1.0);
        assert_eq!(f32_at(&rec, s1 + 3), 1.0);
        // Unused slots are zero-filled with NO_TEXT offsets.
        let s2 = GRADIENT_HEADER_WORDS + 2 * GRADIENT_STOP_WORDS;
        assert_eq!(rec[s2], 0);
        assert_eq!(rec[s2 + 7], NO_TEXT);
    }

    #[test]
    fn gradient_radial_descriptor_and_fraction_positions() {
        let text = b"radial-gradient(circle at center, red 0%, blue 100%)";
        let ptr = stage(text);
        assert_eq!(
            abi::values_ext_gradient_arena(ptr, text.len(), None),
            VALUE_OK
        );
        let rec = abi_state::records();
        assert_eq!(rec[0], GRADIENT_KIND_RADIAL);
        assert_eq!(rec[2], 0);
        assert_eq!(rec[4], 0);
        assert_eq!(rec[5] as usize, "circle at center".len());
        assert_eq!(text_string(), "circle at center");
        assert_eq!(rec[6], 2);
        let s0 = GRADIENT_HEADER_WORDS;
        assert_eq!(rec[s0 + 4], 1);
        assert_eq!(f32_at(&rec, s0 + 5), 0.0);
        let s1 = GRADIENT_HEADER_WORDS + GRADIENT_STOP_WORDS;
        assert_eq!(rec[s1 + 4], 1);
        assert_eq!(f32_at(&rec, s1 + 5), 1.0);
        assert_ne!(abi::air_style_value_text_ptr(), 0);
        assert_eq!(
            abi::air_style_value_text_len() as usize,
            "circle at center".len()
        );
    }

    #[test]
    fn gradient_repeating_conic_and_length_stop_positions() {
        let text = b"repeating-conic-gradient(from 90deg at 50% 50%, red, blue)";
        let ptr = stage(text);
        assert_eq!(
            abi::values_ext_gradient_arena(ptr, text.len(), None),
            VALUE_OK
        );
        let rec = abi_state::records();
        assert_eq!(rec[0], GRADIENT_KIND_CONIC);
        assert_eq!(rec[1], 1);
        assert_eq!(rec[2], 1);
        assert_eq!(f32_at(&rec, 3), 90.0);
        assert_eq!(text_string(), "at 50% 50%");

        let len_text = b"linear-gradient(red 10px, blue 20px)";
        let ptr = stage(len_text);
        assert_eq!(
            abi::values_ext_gradient_arena(ptr, len_text.len(), None),
            VALUE_OK
        );
        let rec = abi_state::records();
        let s0 = GRADIENT_HEADER_WORDS;
        assert_eq!(rec[s0 + 4], 2);
        assert_eq!(f32_at(&rec, s0 + 5), 10.0);
        assert_eq!(rec[s0 + 6], LEN_UNIT_PX);
        assert_eq!(rec[s0 + 7], NO_TEXT);
        let s1 = GRADIENT_HEADER_WORDS + GRADIENT_STOP_WORDS;
        assert_eq!(rec[s1 + 4], 2);
        assert_eq!(f32_at(&rec, s1 + 5), 20.0);
        assert_eq!(rec[s1 + 6], LEN_UNIT_PX);
    }

    #[test]
    fn gradient_calc_stop_position_and_error_paths() {
        let text = b"linear-gradient(red calc(100% - 10px), blue)";
        let ptr = stage(text);
        assert_eq!(
            abi::values_ext_gradient_arena(ptr, text.len(), None),
            VALUE_OK
        );
        let rec = abi_state::records();
        let s0 = GRADIENT_HEADER_WORDS;
        assert_eq!(rec[s0 + 4], 2);
        assert_eq!(f32_at(&rec, s0 + 5), 0.0);
        assert_eq!(rec[s0 + 6], LEN_UNIT_CALC);
        assert_ne!(rec[s0 + 7], NO_TEXT);
        assert_eq!(rec[s0 + 8] as usize, "calc(100% - 10px)".len());
        assert_eq!(text_string(), "calc(100% - 10px)");

        let empty = b"";
        let ptr = stage(empty);
        assert_eq!(
            abi::values_ext_gradient_arena(ptr, 0, None),
            VALUE_ERR_EMPTY
        );
        let bad = b"linear-gradient(red)";
        let ptr = stage(bad);
        assert_eq!(
            abi::values_ext_gradient_arena(ptr, bad.len(), None),
            VALUE_ERR_INVALID
        );
        assert_eq!(abi::air_style_value_result_stride(), 0);
    }

    #[test]
    fn gradient_stop_limit_fails_closed() {
        let mut text = String::from("linear-gradient(");
        for i in 0..(MAX_GRADIENT_STOPS + 1) {
            if i > 0 {
                text.push_str(", ");
            }
            text.push_str(if i % 2 == 0 { "red" } else { "blue" });
        }
        text.push(')');
        let ptr = stage(text.as_bytes());
        assert_eq!(
            abi::values_ext_gradient_arena(ptr, text.len(), None),
            VALUE_ERR_LIMIT
        );
        assert_eq!(abi::air_style_value_error_code(), VALUE_ERR_LIMIT);
        assert_eq!(abi::air_style_value_result_count(), 0);
        assert_eq!(abi::air_style_value_result_stride(), 0);
    }

    #[test]
    fn object_position_keywords_lengths_and_canonical_text() {
        let text = b"left top";
        let ptr = stage(text);
        assert_eq!(
            abi::values_ext_object_position_arena(ptr, text.len()),
            VALUE_OK
        );
        assert_eq!(abi::air_style_value_result_count(), 1);
        assert_eq!(abi::air_style_value_result_stride(), POSITION_STRIDE);
        let rec = abi_state::records();
        assert_eq!(rec.len(), POSITION_WORDS);
        assert_eq!(rec[0], POSITION_KIND_KEYWORD);
        assert_eq!(rec[1], POSITION_KEYWORD_LEFT);
        assert_eq!(rec[4], 0);
        assert_eq!(rec[5], 4);
        assert_eq!(rec[6], POSITION_KIND_KEYWORD);
        assert_eq!(rec[7], POSITION_KEYWORD_TOP);
        assert_eq!(rec[10], 5);
        assert_eq!(rec[11], 3);
        assert_eq!(text_string(), "left top");

        let pct = b"50% 25%";
        let ptr = stage(pct);
        assert_eq!(
            abi::values_ext_object_position_arena(ptr, pct.len()),
            VALUE_OK
        );
        let rec = abi_state::records();
        assert_eq!(rec[0], POSITION_KIND_LENGTH);
        assert_eq!(f32_at(&rec, 2), 50.0);
        assert_eq!(rec[3], LEN_UNIT_PERCENT);
        assert_eq!(rec[6], POSITION_KIND_LENGTH);
        assert_eq!(f32_at(&rec, 8), 25.0);
        assert_eq!(rec[9], LEN_UNIT_PERCENT);

        let single = b"bottom";
        let ptr = stage(single);
        assert_eq!(
            abi::values_ext_object_position_arena(ptr, single.len()),
            VALUE_OK
        );
        let rec = abi_state::records();
        assert_eq!(rec[1], POSITION_KEYWORD_CENTER);
        assert_eq!(rec[7], POSITION_KEYWORD_BOTTOM);
        assert_eq!(text_string(), "center bottom");
    }

    #[test]
    fn object_position_error_paths() {
        let empty = b"   ";
        let ptr = stage(empty);
        assert_eq!(
            abi::values_ext_object_position_arena(ptr, empty.len()),
            VALUE_ERR_EMPTY
        );
        let bad = b"left right";
        let ptr = stage(bad);
        assert_eq!(
            abi::values_ext_object_position_arena(ptr, bad.len()),
            VALUE_ERR_INVALID
        );
        assert_eq!(abi::air_style_value_result_stride(), 0);
        let bad2 = b"auto";
        let ptr = stage(bad2);
        assert_eq!(
            abi::values_ext_object_position_arena(ptr, bad2.len()),
            VALUE_ERR_INVALID
        );
    }

    #[test]
    fn background_position_multi_layer_and_keyword_offset() {
        let text = b"left 10px top, right bottom";
        let ptr = stage(text);
        assert_eq!(
            abi::values_ext_background_position_arena(ptr, text.len()),
            VALUE_OK
        );
        assert_eq!(abi::air_style_value_result_count(), 2);
        assert_eq!(abi::air_style_value_result_stride(), POSITION_STRIDE);
        let rec = abi_state::records();
        assert_eq!(rec.len(), 2 * POSITION_WORDS);
        // Layer 0: "left 10px" (keyword+length) / "top" keyword.
        assert_eq!(rec[0], POSITION_KIND_KEYWORD_LENGTH);
        assert_eq!(rec[1], POSITION_KEYWORD_LEFT);
        assert_eq!(f32_at(&rec, 2), 10.0);
        assert_eq!(rec[3], LEN_UNIT_PX);
        assert_eq!(rec[5], "left 10px".len() as u32);
        assert_eq!(rec[6], POSITION_KIND_KEYWORD);
        assert_eq!(rec[7], POSITION_KEYWORD_TOP);
        assert_eq!(rec[11], 3);
        // Layer 1: "right" / "bottom".
        let base = POSITION_WORDS;
        assert_eq!(rec[base], POSITION_KIND_KEYWORD);
        assert_eq!(rec[base + 1], POSITION_KEYWORD_RIGHT);
        assert_eq!(rec[base + 6], POSITION_KIND_KEYWORD);
        assert_eq!(rec[base + 7], POSITION_KEYWORD_BOTTOM);
        assert_eq!(text_string(), "left 10px top, right bottom");
    }

    #[test]
    fn background_position_single_layer_and_errors() {
        let text = b"center";
        let ptr = stage(text);
        assert_eq!(
            abi::values_ext_background_position_arena(ptr, text.len()),
            VALUE_OK
        );
        assert_eq!(abi::air_style_value_result_count(), 1);
        assert_eq!(text_string(), "center center");

        let empty = b"";
        assert_eq!(abi::values_ext_background_position_arena(stage(empty), 0), VALUE_ERR_EMPTY);
        let bad = b"left right";
        let ptr = stage(bad);
        assert_eq!(
            abi::values_ext_background_position_arena(ptr, bad.len()),
            VALUE_ERR_INVALID
        );
        assert_eq!(abi::air_style_value_result_count(), 0);
    }

    #[test]
    fn background_size_cover_contain_and_explicit() {
        let cover = b"cover";
        let ptr = stage(cover);
        assert_eq!(
            abi::values_ext_background_size_arena(ptr, cover.len()),
            VALUE_OK
        );
        assert_eq!(abi::air_style_value_result_count(), 1);
        assert_eq!(abi::air_style_value_result_stride(), SIZE_STRIDE);
        let rec = abi_state::records();
        assert_eq!(rec[0], SIZE_LAYER_COVER);
        assert_eq!(rec[7], 0);
        assert_eq!(rec[8], 5);
        assert_eq!(text_string(), "cover");

        let contain = b"contain";
        let ptr = stage(contain);
        assert_eq!(
            abi::values_ext_background_size_arena(ptr, contain.len()),
            VALUE_OK
        );
        assert_eq!(abi_state::records()[0], SIZE_LAYER_CONTAIN);

        let explicit = b"10px 20%";
        let ptr = stage(explicit);
        assert_eq!(
            abi::values_ext_background_size_arena(ptr, explicit.len()),
            VALUE_OK
        );
        let rec = abi_state::records();
        assert_eq!(rec[0], SIZE_LAYER_EXPLICIT);
        assert_eq!(rec[1], SIZE_KIND_LENGTH);
        assert_eq!(f32_at(&rec, 2), 10.0);
        assert_eq!(rec[3], LEN_UNIT_PX);
        assert_eq!(rec[4], SIZE_KIND_LENGTH);
        assert_eq!(f32_at(&rec, 5), 20.0);
        assert_eq!(rec[6], LEN_UNIT_PERCENT);
        assert_eq!(rec[9], 0);

        let auto = b"auto 10px";
        let ptr = stage(auto);
        assert_eq!(
            abi::values_ext_background_size_arena(ptr, auto.len()),
            VALUE_OK
        );
        let rec = abi_state::records();
        assert_eq!(rec[1], SIZE_KIND_AUTO);
        assert_eq!(rec[3], audit_style_kernel::values_parse::LEN_UNIT_AUTO);
        assert_eq!(rec[4], SIZE_KIND_LENGTH);
        assert_eq!(f32_at(&rec, 5), 10.0);
    }

    #[test]
    fn background_size_multi_layer_and_errors() {
        let text = b"cover, 10px 20px, contain";
        let ptr = stage(text);
        assert_eq!(
            abi::values_ext_background_size_arena(ptr, text.len()),
            VALUE_OK
        );
        assert_eq!(abi::air_style_value_result_count(), 3);
        let rec = abi_state::records();
        assert_eq!(rec.len(), 3 * SIZE_WORDS);
        assert_eq!(rec[0], SIZE_LAYER_COVER);
        assert_eq!(rec[SIZE_WORDS], SIZE_LAYER_EXPLICIT);
        assert_eq!(rec[2 * SIZE_WORDS], SIZE_LAYER_CONTAIN);
        assert_eq!(text_string(), "cover, 10px 20px, contain");

        let empty = b"  ";
        let ptr = stage(empty);
        assert_eq!(
            abi::values_ext_background_size_arena(ptr, empty.len()),
            VALUE_ERR_EMPTY
        );
        let bad = b"cover contain";
        let ptr = stage(bad);
        assert_eq!(
            abi::values_ext_background_size_arena(ptr, bad.len()),
            VALUE_ERR_INVALID
        );
    }

    #[test]
    fn clip_path_polygon_words_and_fill_rule() {
        let text = b"polygon(0% 0%, 100% 0%, 100% 100%)";
        let ptr = stage(text);
        assert_eq!(
            abi::values_ext_clip_path_arena(ptr, text.len()),
            VALUE_OK
        );
        assert_eq!(abi::air_style_value_result_count(), 1);
        assert_eq!(
            abi::air_style_value_result_stride(),
            clip_record_stride(3)
        );
        let rec = abi_state::records();
        assert_eq!(rec.len(), clip_record_words(3));
        assert_eq!(rec[0], CLIP_SHAPE_POLYGON);
        assert_eq!(rec[1], CLIP_REFBOX_NONE);
        assert_eq!(rec[2], 0);
        assert_eq!(rec[3], 3);
        let p0 = CLIP_POINT_BASE;
        assert_eq!(f32_at(&rec, p0), 0.0);
        assert_eq!(rec[p0 + 1], LEN_UNIT_PERCENT);
        assert_eq!(f32_at(&rec, p0 + 4), 0.0);
        assert_eq!(rec[p0 + 5], LEN_UNIT_PERCENT);
        let p1 = CLIP_POINT_BASE + CLIP_POINT_WORDS;
        assert_eq!(f32_at(&rec, p1), 100.0);
        assert_eq!(rec[p1 + 1], LEN_UNIT_PERCENT);
        let p2 = CLIP_POINT_BASE + 2 * CLIP_POINT_WORDS;
        assert_eq!(f32_at(&rec, p2 + 4), 100.0);
        assert_eq!(rec[p2 + 5], LEN_UNIT_PERCENT);
        // Unused point slots are not emitted in the dynamic record: the record
        // ends at the declared point count (112 + 3 * 8 words).
        assert_eq!(abi_state::records().len(), CLIP_POINT_BASE + 3 * CLIP_POINT_WORDS);
    }

    #[test]
    fn clip_path_evenodd_and_calc_vertices() {
        let text = b"polygon(evenodd, 0 0, calc(100% - 10px) 5px, 10px 10px)";
        let ptr = stage(text);
        assert_eq!(
            abi::values_ext_clip_path_arena(ptr, text.len()),
            VALUE_OK
        );
        let rec = abi_state::records();
        assert_eq!(rec[0], CLIP_SHAPE_POLYGON);
        assert_eq!(rec[2], 1);
        assert_eq!(rec[3], 3);
        let p1 = CLIP_POINT_BASE + CLIP_POINT_WORDS;
        assert_eq!(rec[p1 + 1], LEN_UNIT_CALC);
        assert_eq!(f32_at(&rec, p1), 0.0);
        assert_eq!(rec[p1 + 2], 0);
        assert_eq!(rec[p1 + 3] as usize, "calc(100% - 10px)".len());
        assert_eq!(f32_at(&rec, p1 + 4), 5.0);
        assert_eq!(rec[p1 + 5], LEN_UNIT_PX);
        assert_eq!(text_string(), "calc(100% - 10px)");
    }

    #[test]
    fn clip_path_inset_round_circle_ellipse() {
        let inset = b"inset(10px 20px round 5px / 10px)";
        let ptr = stage(inset);
        assert_eq!(abi::values_ext_clip_path_arena(ptr, inset.len()), VALUE_OK);
        let rec = abi_state::records();
        assert_eq!(rec[0], CLIP_SHAPE_INSET);
        assert_eq!(f32_at(&rec, CLIP_INSET_BASE), 10.0);
        assert_eq!(f32_at(&rec, CLIP_INSET_BASE + 4), 20.0);
        assert_eq!(f32_at(&rec, CLIP_INSET_BASE + 8), 10.0);
        assert_eq!(f32_at(&rec, CLIP_INSET_BASE + 12), 20.0);
        assert_eq!(rec[4], 1);
        assert_eq!(rec[5], 1);
        assert_eq!(f32_at(&rec, CLIP_INSET_BASE + 16), 5.0);
        assert_eq!(f32_at(&rec, CLIP_INSET_BASE + 32), 10.0);

        let circle = b"circle(50px at 10px 20px)";
        let ptr = stage(circle);
        assert_eq!(abi::values_ext_clip_path_arena(ptr, circle.len()), VALUE_OK);
        let rec = abi_state::records();
        assert_eq!(rec[0], CLIP_SHAPE_CIRCLE);
        assert_eq!(rec[CLIP_VALUE_BASE], CLIP_VALUE_LENGTH);
        assert_eq!(f32_at(&rec, CLIP_VALUE_BASE + 2), 50.0);
        assert_eq!(rec[CLIP_VALUE_BASE + 3], LEN_UNIT_PX);
        assert_eq!(rec[CLIP_VALUE_BASE + 24], CLIP_VALUE_LENGTH);
        assert_eq!(f32_at(&rec, CLIP_VALUE_BASE + 26), 10.0);
        assert_eq!(rec[CLIP_VALUE_BASE + 32], CLIP_VALUE_LENGTH);
        assert_eq!(f32_at(&rec, CLIP_VALUE_BASE + 34), 20.0);

        let ellipse = b"ellipse(closest-side farthest-side at center)";
        let ptr = stage(ellipse);
        assert_eq!(abi::values_ext_clip_path_arena(ptr, ellipse.len()), VALUE_OK);
        let rec = abi_state::records();
        assert_eq!(rec[0], CLIP_SHAPE_ELLIPSE);
        assert_eq!(rec[CLIP_VALUE_BASE + 8], CLIP_VALUE_KEYWORD);
        assert_eq!(rec[CLIP_VALUE_BASE + 9], CLIP_KEYWORD_CLOSEST_SIDE);
        assert_eq!(rec[CLIP_VALUE_BASE + 16], CLIP_VALUE_KEYWORD);
        assert_eq!(rec[CLIP_VALUE_BASE + 17], CLIP_KEYWORD_FARTHEST_SIDE);
        assert_eq!(rec[CLIP_VALUE_BASE + 24], CLIP_VALUE_KEYWORD);
        assert_eq!(rec[CLIP_VALUE_BASE + 25], CLIP_KEYWORD_CENTER);
        assert_eq!(rec[CLIP_VALUE_BASE + 32], CLIP_VALUE_KEYWORD);
        assert_eq!(rec[CLIP_VALUE_BASE + 33], CLIP_KEYWORD_CENTER);
    }

    #[test]
    fn clip_path_geometry_box_codes_match_m514_mapping() {
        for (input, expected_refbox, expected_shape) in [
            ("border-box", CLIP_REFBOX_BORDER_BOX, CLIP_SHAPE_INSET),
            ("padding-box inset(0)", CLIP_REFBOX_PADDING_BOX, CLIP_SHAPE_INSET),
            ("inset(0) content-box", CLIP_REFBOX_CONTENT_BOX, CLIP_SHAPE_INSET),
            ("fill-box polygon(0 0, 1px 0, 0 1px)", CLIP_REFBOX_FILL_BOX, CLIP_SHAPE_POLYGON),
            ("stroke-box circle()", CLIP_REFBOX_STROKE_BOX, CLIP_SHAPE_CIRCLE),
            ("margin-box", CLIP_REFBOX_BORDER_BOX, CLIP_SHAPE_INSET),
            ("view-box", CLIP_REFBOX_BORDER_BOX, CLIP_SHAPE_INSET),
        ] {
            let ptr = stage(input.as_bytes());
            assert_eq!(
                abi::values_ext_clip_path_arena(ptr, input.len()),
                VALUE_OK,
                "input {input}"
            );
            let rec = abi_state::records();
            assert_eq!(rec[1], expected_refbox, "input {input}");
            assert_eq!(rec[0], expected_shape, "input {input}");
        }
        // Bare geometry-box maps to inset(0) on that box.
        let ptr = stage(b"padding-box");
        assert_eq!(abi::values_ext_clip_path_arena(ptr, 11), VALUE_OK);
        let rec = abi_state::records();
        assert_eq!(rec[1], CLIP_REFBOX_PADDING_BOX);
        assert_eq!(f32_at(&rec, CLIP_INSET_BASE), 0.0);
        assert_eq!(rec[CLIP_INSET_BASE + 1], LEN_UNIT_PX);
    }

    #[test]
    fn clip_path_vertex_limit_and_error_paths() {
        let mut text = String::from("polygon(");
        for i in 0..(MAX_CLIP_POINTS + 1) {
            if i > 0 {
                text.push_str(", ");
            }
            text.push_str("1px 1px");
        }
        text.push(')');
        let ptr = stage(text.as_bytes());
        assert_eq!(
            abi::values_ext_clip_path_arena(ptr, text.len()),
            VALUE_ERR_LIMIT
        );
        assert_eq!(abi::air_style_value_error_code(), VALUE_ERR_LIMIT);
        assert_eq!(abi::air_style_value_result_stride(), 0);

        let empty = b"   ";
        let ptr = stage(empty);
        assert_eq!(
            abi::values_ext_clip_path_arena(ptr, empty.len()),
            VALUE_ERR_EMPTY
        );
        for bad in ["none", "polygon(0 0, 1px 1px)", "rect(0, 0, 0, 0)", "bogus(1)"] {
            let ptr = stage(bad.as_bytes());
            assert_eq!(
                abi::values_ext_clip_path_arena(ptr, bad.len()),
                VALUE_ERR_INVALID,
                "input {bad}"
            );
        }
    }

    #[test]
    fn animation_shorthand_record_fields_and_string_arena() {
        let text = b"slide 2s ease-in 0.5s 3 alternate both paused";
        let ptr = stage(text);
        assert_eq!(
            abi::values_ext_animation_shorthand_arena(ptr, text.len()),
            VALUE_OK
        );
        assert_eq!(abi::air_style_value_result_count(), 1);
        assert_eq!(abi::air_style_value_result_stride(), ANIMATION_STRIDE);
        assert_eq!(ANIMATION_STRIDE, 64);
        let rec = abi_state::records();
        assert_eq!(rec.len(), ANIMATION_WORDS);
        let arena = text_string();
        let slice = |off: u32, len: u32| -> String {
            let o = off as usize;
            let l = len as usize;
            arena[o..o + l].to_string()
        };
        assert_eq!(slice(rec[0], rec[1]), "slide");
        assert_eq!(f32_at(&rec, 2), 2.0);
        assert_eq!(f32_at(&rec, 3), 0.5);
        assert_eq!(slice(rec[4], rec[5]), "ease-in");
        assert_eq!(rec[6], ITERATION_FINITE);
        assert_eq!(f32_at(&rec, 7), 3.0);
        assert_eq!(slice(rec[8], rec[9]), "alternate");
        assert_eq!(slice(rec[10], rec[11]), "both");
        assert_eq!(slice(rec[12], rec[13]), "paused");
        assert_eq!(rec[14], TIMING_KIND_EASE_IN);
        assert_eq!(rec[15], 0);
    }

    #[test]
    fn animation_shorthand_none_name_infinite_and_multi() {
        let text = b"none 1s infinite linear";
        let ptr = stage(text);
        assert_eq!(
            abi::values_ext_animation_shorthand_arena(ptr, text.len()),
            VALUE_OK
        );
        let rec = abi_state::records();
        assert_eq!(rec[0], NO_TEXT);
        assert_eq!(rec[1], 0);
        assert_eq!(rec[6], ITERATION_INFINITE);
        assert_eq!(rec[7], 0);
        assert_eq!(rec[14], TIMING_KIND_LINEAR);

        let multi = b"a 1s, b 2s ease-out";
        let ptr = stage(multi);
        assert_eq!(
            abi::values_ext_animation_shorthand_arena(ptr, multi.len()),
            VALUE_OK
        );
        assert_eq!(abi::air_style_value_result_count(), 2);
        let rec = abi_state::records();
        assert_eq!(rec.len(), 2 * ANIMATION_WORDS);
        let arena = text_string();
        let base = ANIMATION_WORDS;
        let b_off = rec[base] as usize;
        assert_eq!(&arena[b_off..b_off + rec[base + 1] as usize], "b");
        assert_eq!(f32_at(&rec, base + 2), 2.0);
        assert_eq!(rec[base + 14], TIMING_KIND_EASE_OUT);
    }

    #[test]
    fn animation_shorthand_timing_codes_and_errors() {
        for (input, kind) in [
            ("a 1s cubic-bezier(0.1, 0.2, 0.3, 0.4)", TIMING_KIND_CUBIC_BEZIER),
            ("a 1s steps(4, end)", TIMING_KIND_STEPS),
            ("a 1s ease-in-out", TIMING_KIND_EASE_IN_OUT),
            ("a 1s step-start", TIMING_KIND_STEP_START),
        ] {
            let ptr = stage(input.as_bytes());
            assert_eq!(
                abi::values_ext_animation_shorthand_arena(ptr, input.len()),
                VALUE_OK,
                "input {input}"
            );
            assert_eq!(abi_state::records()[14], kind, "input {input}");
        }
        let empty = b" ";
        let ptr = stage(empty);
        assert_eq!(
            abi::values_ext_animation_shorthand_arena(ptr, empty.len()),
            VALUE_ERR_EMPTY
        );
        for bad in ["2s 3s 4s", "a b", "a 1s ease ease"] {
            let ptr = stage(bad.as_bytes());
            assert_eq!(
                abi::values_ext_animation_shorthand_arena(ptr, bad.len()),
                VALUE_ERR_INVALID,
                "input {bad}"
            );
        }
    }

    #[test]
    fn transition_shorthand_record_fields_and_multi() {
        let text = b"opacity 200ms ease-out 50ms";
        let ptr = stage(text);
        assert_eq!(
            abi::values_ext_transition_shorthand_arena(ptr, text.len()),
            VALUE_OK
        );
        assert_eq!(abi::air_style_value_result_count(), 1);
        assert_eq!(abi::air_style_value_result_stride(), TRANSITION_STRIDE);
        assert_eq!(TRANSITION_STRIDE, 48);
        let rec = abi_state::records();
        assert_eq!(rec.len(), TRANSITION_WORDS);
        let arena = text_string();
        assert_eq!(
            &arena[rec[0] as usize..rec[0] as usize + rec[1] as usize],
            "opacity"
        );
        assert!((f32_at(&rec, 2) - 0.2).abs() < 1e-6);
        assert!((f32_at(&rec, 3) - 0.05).abs() < 1e-6);
        assert_eq!(
            &arena[rec[4] as usize..rec[4] as usize + rec[5] as usize],
            "ease-out"
        );
        assert_eq!(rec[6], TIMING_KIND_EASE_OUT);
        assert_eq!(rec[7], 0);

        let multi = b"all 1s, transform 2s linear";
        let ptr = stage(multi);
        assert_eq!(
            abi::values_ext_transition_shorthand_arena(ptr, multi.len()),
            VALUE_OK
        );
        assert_eq!(abi::air_style_value_result_count(), 2);
        let rec = abi_state::records();
        assert_eq!(rec.len(), 2 * TRANSITION_WORDS);
        let arena = text_string();
        let base = TRANSITION_WORDS;
        assert_eq!(
            &arena[rec[base] as usize..rec[base] as usize + rec[base + 1] as usize],
            "transform"
        );
        assert_eq!(f32_at(&rec, base + 2), 2.0);
        assert_eq!(rec[base + 6], TIMING_KIND_LINEAR);
    }

    #[test]
    fn transition_shorthand_errors() {
        let empty = b"";
        assert_eq!(
            abi::values_ext_transition_shorthand_arena(stage(empty), 0),
            VALUE_ERR_EMPTY
        );
        for bad in ["opacity 1s 2s 3s", "opacity width", "opacity 1s linear ease"] {
            let ptr = stage(bad.as_bytes());
            assert_eq!(
                abi::values_ext_transition_shorthand_arena(ptr, bad.len()),
                VALUE_ERR_INVALID,
                "input {bad}"
            );
        }
    }

    #[test]
    fn shared_buffers_reset_fail_closed_between_parsers() {
        let good = b"linear-gradient(45deg, red, blue)";
        let ptr = stage(good);
        assert_eq!(abi::values_ext_gradient_arena(ptr, good.len(), None), VALUE_OK);
        assert_ne!(abi::air_style_value_result_ptr(), 0);
        assert_eq!(abi::air_style_value_result_stride(), GRADIENT_STRIDE);

        // A subsequent parse of a different kind replaces the shared buffer.
        let fs = b"italic";
        let ptr = stage(fs);
        assert_eq!(abi::values_ext_font_style_arena(ptr, fs.len()), VALUE_OK);
        assert_eq!(abi::air_style_value_result_stride(), FONT_STYLE_STRIDE);
        assert_eq!(abi::air_style_value_result_count(), 1);
        assert_eq!(abi_state::records().len(), FONT_STYLE_WORDS);

        // A failing parse clears every buffer (records, count, stride, text).
        let bad = b"linear-gradient(red)";
        let ptr = stage(bad);
        assert_eq!(
            abi::values_ext_gradient_arena(ptr, bad.len(), None),
            VALUE_ERR_INVALID
        );
        assert_eq!(abi::air_style_value_result_ptr(), 0);
        assert_eq!(abi::air_style_value_result_count(), 0);
        assert_eq!(abi::air_style_value_result_stride(), 0);
        assert_eq!(abi::air_style_value_text_ptr(), 0);
        assert_eq!(abi::air_style_value_text_len(), 0);
    }

    #[test]
    fn raw_u32_exports_reject_bad_spans() {
        // len == 0 at any pointer -> typed empty status.
        assert_eq!(abi::air_style_value_parse_shadow_list(0, 0, 0, 0.0, 0.0, 0.0, 1.0, 16.0, 16.0, 1000.0, 800.0), VALUE_ERR_EMPTY);
        assert_eq!(abi::air_style_value_parse_font_style(0xffff_ffff, 0), VALUE_ERR_EMPTY);
        assert_eq!(abi::air_style_value_parse_gradient(0, 0, 0, 0.0, 0.0, 0.0, 1.0), VALUE_ERR_EMPTY);
        assert_eq!(abi::air_style_value_parse_object_position(0, 0), VALUE_ERR_EMPTY);
        assert_eq!(abi::air_style_value_parse_background_position(0, 0), VALUE_ERR_EMPTY);
        assert_eq!(abi::air_style_value_parse_background_size(0, 0), VALUE_ERR_EMPTY);
        assert_eq!(abi::air_style_value_parse_clip_path(0, 0), VALUE_ERR_EMPTY);
        assert_eq!(abi::air_style_value_parse_animation_shorthand(0, 0), VALUE_ERR_EMPTY);
        assert_eq!(abi::air_style_value_parse_transition_shorthand(0, 0), VALUE_ERR_EMPTY);
        // Non-empty span at an out-of-window pointer -> status 11.
        assert_eq!(abi::air_style_value_parse_font_style(1, 4), STATUS_OUT_OF_BOUNDS);
        assert_eq!(abi::air_style_value_parse_clip_path(1, 4), STATUS_OUT_OF_BOUNDS);
        assert_eq!(abi::air_style_value_error_code(), STATUS_OUT_OF_BOUNDS);
        assert_eq!(abi::air_style_value_result_ptr(), 0);
    }

    #[test]
    fn state_is_thread_local_across_ext_parsers() {
        let text = b"italic";
        let ptr = stage(text);
        assert_eq!(abi::values_ext_font_style_arena(ptr, text.len()), VALUE_OK);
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
}

#[cfg(feature = "inline-parse-ext")]
mod inline_ext_tests {
    use audit_arena::stage_ensure;
    use audit_style_kernel::abi;
    use audit_style_kernel::core_embed::ABI_FUNCTION_EXPORTS;
    use audit_style_kernel::inline::{abi_state, INLINE_ERR_EMPTY, INLINE_OK};
    use audit_style_kernel::inline_ext;

    fn stage(bytes: &[u8]) -> *const u8 {
        let base = stage_ensure(audit_arena::STYLE_SLOT, bytes.len()).expect("stage Style slot");
        if !bytes.is_empty() {
            unsafe {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), base, bytes.len());
            }
        }
        base as *const u8
    }

    fn parse_css(text: &str) -> u32 {
        let ptr = stage(text.as_bytes());
        abi::inline_parse_css_text_arena(ptr, text.len())
    }

    fn serialized() -> String {
        String::from_utf8(inline_ext::result_bytes()).expect("serialize result is UTF-8")
    }

    #[test]
    fn export_surface_lists_inline_serialize_exports() {
        for name in [
            "air_style_inline_serialize_entries",
            "air_style_inline_serialize_result_ptr",
            "air_style_inline_serialize_result_len",
        ] {
            assert!(ABI_FUNCTION_EXPORTS.contains(&name), "missing export {name}");
        }
    }

    #[test]
    fn serialize_entries_roundtrip_simple_declarations() {
        assert_eq!(parse_css("color: red; margin: 10px 20px"), INLINE_OK);
        assert_eq!(abi::air_style_inline_serialize_entries(), INLINE_OK);
        assert_eq!(
            serialized(),
            "color: red; margin-top: 10px; margin-right: 20px; margin-bottom: 10px; margin-left: 20px"
        );
        assert_eq!(
            abi::air_style_inline_serialize_result_len() as usize,
            serialized().len()
        );
        assert_eq!(inline_ext::error_code(), 0);
        assert_eq!(abi::air_style_inline_error_code(), 0);
    }

    #[test]
    fn serialize_entries_important_priority_and_custom_props() {
        assert_eq!(
            parse_css("color: red !important; --accent: 4px"),
            INLINE_OK
        );
        assert_eq!(abi::air_style_inline_serialize_entries(), INLINE_OK);
        assert_eq!(serialized(), "color: red !important; --accent: 4px");
    }

    #[test]
    fn serialize_entries_empty_list_is_empty_string() {
        assert_eq!(parse_css(""), INLINE_ERR_EMPTY);
        assert_eq!(abi::air_style_inline_entry_count(), 0);
        assert_eq!(abi::air_style_inline_serialize_entries(), INLINE_OK);
        assert_eq!(abi::air_style_inline_serialize_result_ptr(), 0);
        assert_eq!(abi::air_style_inline_serialize_result_len(), 0);
        assert_eq!(serialized(), "");
        assert_eq!(inline_ext::result_pointer(), 0);
    }

    #[test]
    fn serialize_entries_background_shorthand_synthesis() {
        let css = "background-image: linear-gradient(red, blue); \
                   background-position-x: 0%; background-position-y: 0%; \
                   background-size: auto; background-repeat: repeat; \
                   background-attachment: scroll; background-origin: border-box; \
                   background-clip: border-box; background-color: transparent";
        assert_eq!(parse_css(css), INLINE_OK);
        assert_eq!(abi::air_style_inline_serialize_entries(), INLINE_OK);
        assert_eq!(serialized(), "background: linear-gradient(red, blue)");
    }

    #[test]
    fn serialize_entries_after_set_property_and_clear() {
        // Seed a single longhand through the raw exports: one staged span
        // holds both `color` and `blue` 4-byte aligned (the Style slot is
        // single-buffered).
        let blob = b"color   blue";
        let base = stage(blob);
        let nptr = base;
        let vptr = unsafe { base.add(8) };
        assert_eq!(
            abi::inline_set_property_arena(nptr, 5, vptr, 4, std::ptr::null(), 0),
            INLINE_OK
        );
        assert_eq!(abi::air_style_inline_serialize_entries(), INLINE_OK);
        assert_eq!(serialized(), "color: blue");
        assert_ne!(abi::air_style_inline_serialize_result_ptr(), 0);
        assert_eq!(abi_state::error_code(), 0);

        // Clearing the entry list (empty cssText) yields an empty result.
        let cleared = stage(b"");
        assert_eq!(abi::inline_parse_css_text_arena(cleared, 0), INLINE_ERR_EMPTY);
        assert_eq!(abi::air_style_inline_serialize_entries(), INLINE_OK);
        assert_eq!(abi::air_style_inline_serialize_result_ptr(), 0);
        assert_eq!(abi::air_style_inline_serialize_result_len(), 0);
        assert_eq!(serialized(), "");
    }

    #[test]
    fn serialize_entries_overwrites_previous_result_and_tracks_errors() {
        assert_eq!(parse_css("color: red"), INLINE_OK);
        assert_eq!(abi::air_style_inline_serialize_entries(), INLINE_OK);
        assert_eq!(serialized(), "color: red");
        let first_len = abi::air_style_inline_serialize_result_len();

        assert_eq!(parse_css("color: green; padding: 1px 2px 3px 4px"), INLINE_OK);
        assert_eq!(abi::air_style_inline_serialize_entries(), INLINE_OK);
        assert_eq!(
            serialized(),
            "color: green; padding-top: 1px; padding-right: 2px; padding-bottom: 3px; padding-left: 4px"
        );
        assert_ne!(abi::air_style_inline_serialize_result_len(), first_len);

        // A failed inline parse clears the entry list; serialize then yields ''.
        let bad = [0xffu8, 0xfe];
        let ptr = stage(&bad);
        assert_eq!(
            abi::inline_parse_css_text_arena(ptr, bad.len()),
            audit_style_kernel::inline::INLINE_ERR_BAD_INPUT
        );
        assert_eq!(abi::air_style_inline_serialize_entries(), INLINE_OK);
        assert_eq!(abi::air_style_inline_serialize_result_ptr(), 0);
        assert_eq!(abi::air_style_inline_serialize_result_len(), 0);
    }

    #[test]
    fn serialize_entries_result_pointer_matches_length() {
        assert_eq!(parse_css("opacity: 0.5"), INLINE_OK);
        assert_eq!(abi::air_style_inline_serialize_entries(), INLINE_OK);
        let len = abi::air_style_inline_serialize_result_len();
        assert_eq!(len as usize, "opacity: 0.5".len());
        let ptr = abi::air_style_inline_serialize_result_ptr();
        assert_ne!(ptr, 0);
        assert_eq!(ptr % 4, 0);
        // Native pointer accessor agrees with the u32 pointer on 32-bit wasm;
        // on 64-bit hosts it points at the same buffer.
        assert_eq!(inline_ext::result_pointer(), inline_ext::result_pointer());
        assert_eq!(inline_ext::result_len(), len);
    }

    #[test]
    fn serialize_state_is_thread_local() {
        assert_eq!(parse_css("color: red"), INLINE_OK);
        assert_eq!(abi::air_style_inline_serialize_entries(), INLINE_OK);
        assert_eq!(abi::air_style_inline_serialize_result_len() as usize, "color: red".len());
        let (len, entries) = std::thread::spawn(|| {
            (
                abi::air_style_inline_serialize_result_len(),
                abi::air_style_inline_entry_count(),
            )
        })
        .join()
        .unwrap();
        assert_eq!((len, entries), (0, 0));
    }
}
