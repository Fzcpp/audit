//! M393 SVG-1 query slice tests: `query` module functions, SVGQ request blob
//! dispatch (`run_query`) and (with `--features svg-query`) the native
//! `air_svg_query_*` raw-pointer ABI path.

use audit_svg_kernel::query::*;

fn f64_at(bytes: &[u8], offset: usize) -> f64 {
    f64::from_le_bytes(bytes[offset..offset + 8].try_into().unwrap())
}

fn u32_at(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap())
}

fn run_ok(op: u32, flags: u32, args: &[u32], strings: &[&str]) -> Vec<u8> {
    let words = encode_query_request(op, flags, args, strings);
    let resp = run_query(&words);
    assert_eq!(resp.status, QUERY_STATUS_OK, "op {op} status");
    resp.output
}

#[test]
fn parse_view_box_matches_js_grammar() {
    let vb = parse_view_box("0 0 24 24").unwrap();
    assert_eq!((vb.min_x, vb.min_y, vb.width, vb.height), (0.0, 0.0, 24.0, 24.0));
    let vb = parse_view_box("-0.5 -0.5 34.2 18.7").unwrap();
    assert_eq!((vb.min_x, vb.min_y, vb.width, vb.height), (-0.5, -0.5, 34.2, 18.7));
    let vb = parse_view_box("0,0,24,24").unwrap();
    assert_eq!((vb.width, vb.height), (24.0, 24.0));
    let vb = parse_view_box("1e1 2 3 4").unwrap();
    assert_eq!(vb.min_x, 10.0);
    let vb = parse_view_box("0x10 0 1 1").unwrap();
    assert_eq!(vb.min_x, 16.0);
    assert!(parse_view_box("0 0 0 10").is_none());
    assert!(parse_view_box("0 0 10 -1").is_none());
    assert!(parse_view_box("0 0 1").is_none());
    assert!(parse_view_box("0 0 1 1 1").is_none());
    assert!(parse_view_box("a b c d").is_none());
    assert!(parse_view_box("").is_none());
    assert!(parse_view_box("0 0 NaN 1").is_none());
    assert!(parse_view_box("0 0 Infinity 1").is_none());
}

#[test]
fn parse_svg_length_attr_and_css_length_px() {
    assert_eq!(parse_svg_length_attr("32"), Some(32.0));
    assert_eq!(parse_svg_length_attr("32px"), Some(32.0));
    assert_eq!(parse_svg_length_attr(" 1.5px "), Some(1.5));
    assert_eq!(parse_svg_length_attr(".5"), Some(0.5));
    assert_eq!(parse_svg_length_attr("1."), Some(1.0));
    assert_eq!(parse_svg_length_attr("0"), None);
    assert_eq!(parse_svg_length_attr("-5"), None);
    assert_eq!(parse_svg_length_attr("32PX"), None);
    assert_eq!(parse_svg_length_attr("1e2"), None);
    assert_eq!(parse_svg_length_attr("32 px"), None);
    assert_eq!(parse_svg_length_attr("abc"), None);

    assert_eq!(parse_css_length_px("304px", None), Some(304.0));
    assert_eq!(parse_css_length_px("304", None), Some(304.0));
    assert_eq!(parse_css_length_px("19rem", Some(16.0)), Some(304.0));
    assert_eq!(parse_css_length_px("2em", Some(16.0)), Some(32.0));
    assert_eq!(parse_css_length_px("2EM", Some(16.0)), Some(32.0));
    assert_eq!(parse_css_length_px("19rem", None), None);
    assert_eq!(parse_css_length_px("2em", Some(0.0)), None);
    assert_eq!(parse_css_length_px("2em", Some(-1.0)), None);
    assert_eq!(parse_css_length_px("50%", Some(16.0)), None);
    assert_eq!(parse_css_length_px("min(19rem, 100%)", Some(16.0)), None);
    assert_eq!(parse_css_length_px("0px", Some(16.0)), None);
    assert_eq!(parse_css_length_px(" 304px", Some(16.0)), None);
    assert_eq!(parse_css_length_px("304 px", Some(16.0)), None);
}

#[test]
fn intrinsic_size_and_aspect_ratio() {
    let s = svg_intrinsic_size_of(Some("32"), None, Some("0 0 100 50")).unwrap();
    assert_eq!((s.width, s.height), (32.0, 16.0));
    let s = svg_intrinsic_size_of(None, Some("20"), Some("0 0 100 50")).unwrap();
    assert_eq!((s.width, s.height), (40.0, 20.0));
    let s = svg_intrinsic_size_of(Some("48"), Some("48"), Some("0 0 100 100")).unwrap();
    assert_eq!((s.width, s.height), (48.0, 48.0));
    let s = svg_intrinsic_size_of(None, None, Some("0 0 34.2 18.7")).unwrap();
    assert_eq!((s.width, s.height), (34.2, 18.7));
    let s = svg_intrinsic_size_of(Some("60%"), None, Some("0 0 24 24")).unwrap();
    assert_eq!((s.width, s.height), (24.0, 24.0));
    assert!(svg_intrinsic_size_of(Some("32"), None, None).is_none());
    assert!(svg_intrinsic_size_of(None, None, Some("0 0 0 10")).is_none());

    let a = svg_aspect_ratio_of(Some("32"), None, Some("0 0 100 50")).unwrap();
    assert_eq!((a.width, a.height), (100.0, 50.0));
    let a = svg_aspect_ratio_of(Some("48"), Some("48"), Some("0 0 100 100")).unwrap();
    assert_eq!((a.width, a.height), (100.0, 100.0));
    let a = svg_aspect_ratio_of(Some("48"), Some("24"), None).unwrap();
    assert_eq!((a.width, a.height), (48.0, 24.0));
    assert!(svg_aspect_ratio_of(Some("32"), None, None).is_none());
}

#[test]
fn css_width_channels_and_precedence() {
    assert_eq!(record_length_px(UNIT_PX, 304.0, None), Some(304.0));
    assert_eq!(record_length_px(UNIT_REM, 19.0, Some(16.0)), Some(304.0));
    assert_eq!(record_length_px(UNIT_EM, 2.0, Some(16.0)), Some(32.0));
    assert_eq!(record_length_px(UNIT_REM, 19.0, None), None);
    assert_eq!(record_length_px(UNIT_PX, 0.0, None), None);

    assert_eq!(css_width_from_record(UNIT_AUTO, 0.0, None), CssWidth::None);
    assert_eq!(css_width_from_record(UNIT_NONE, 0.0, None), CssWidth::None);
    assert_eq!(css_width_from_record(UNIT_PCT, 100.0, None), CssWidth::Unconvertible);
    assert_eq!(css_width_from_record(UNIT_PX, 304.0, None), CssWidth::Px(304.0));
    assert_eq!(css_width_from_string(" 304px ", None), CssWidth::Px(304.0));
    assert_eq!(css_width_from_string("min(19rem, 100%)", None), CssWidth::Unconvertible);
    assert_eq!(css_width_from_string("   ", None), CssWidth::None);
    assert_eq!(css_width_from_number(88.0), CssWidth::Px(88.0));
    assert_eq!(css_width_from_number(0.0), CssWidth::None);

    // AUTO record skips to the inline channel.
    let channels = vec![
        WidthChannel::Record { unit: UNIT_AUTO, value: 0.0 },
        WidthChannel::InlineString("120px".to_string()),
    ];
    assert_eq!(svg_css_width_px_of(&channels, None), CssWidth::Px(120.0));
    // Unconvertible record stops the search before later channels.
    let channels = vec![
        WidthChannel::Record { unit: UNIT_PCT, value: 100.0 },
        WidthChannel::InlineString("120px".to_string()),
    ];
    assert_eq!(svg_css_width_px_of(&channels, None), CssWidth::Unconvertible);
    assert_eq!(svg_css_width_px_of(&[], None), CssWidth::None);
}

#[test]
fn custom_scope_ordering_and_merge_filter() {
    let entries = vec![
        ("--a".to_string(), "red".to_string()),
        ("--b".to_string(), "1px".to_string()),
        ("--b".to_string(), "2px".to_string()),
        ("--c".to_string(), "blue".to_string()),
    ];
    let custom = vec![
        ("--c".to_string(), "  green  ".to_string()),
        ("--new".to_string(), " 4 ".to_string()),
        ("--empty".to_string(), "   ".to_string()),
        ("not-custom".to_string(), "x".to_string()),
    ];
    let merged = build_custom_scope(&entries, &custom, true);
    assert_eq!(
        merged,
        vec![
            ("--a".to_string(), "red".to_string()),
            ("--b".to_string(), "2px".to_string()),
            ("--c".to_string(), "green".to_string()),
            ("--new".to_string(), "4".to_string()),
        ]
    );
    // Unfiltered: every custom entry is applied verbatim (customScopeFor path).
    let raw = build_custom_scope(&entries, &custom, false);
    assert_eq!(raw[2], ("--c".to_string(), "  green  ".to_string()));
    assert_eq!(raw[3], ("--new".to_string(), " 4 ".to_string()));
    assert_eq!(raw.len(), 6);
}

#[test]
fn var_token_resolution_and_strict_value() {
    let scope = vec![
        ("--paper".to_string(), "#f3ead8".to_string()),
        ("--chain".to_string(), "var(--paper)".to_string()),
        ("--cycle-a".to_string(), "var(--cycle-b)".to_string()),
        ("--cycle-b".to_string(), "var(--cycle-a)".to_string()),
        ("--empty".to_string(), "".to_string()),
    ];
    assert_eq!(resolve_var_tokens_query("color: var(--paper)", &scope, false), "color: #f3ead8");
    assert_eq!(resolve_var_tokens_query("color: var(--chain)", &scope, false), "color: #f3ead8");
    assert_eq!(resolve_var_tokens_query("color: var(--missing)", &scope, false), "color: var(--missing)");
    assert_eq!(
        resolve_var_tokens_query("color: var(--missing, var(--paper))", &scope, false),
        "color: #f3ead8"
    );
    assert_eq!(
        resolve_var_tokens_query("color: var(--missing, #123456)", &scope, false),
        "color: var(--missing, #123456)"
    );
    assert_eq!(
        resolve_var_tokens_query("color: var(--missing, #123456)", &scope, true),
        "color: #123456"
    );
    assert_eq!(resolve_var_tokens_query("color: var(--cycle-a)", &scope, false), "color: var(--cycle-a)");
    assert_eq!(resolve_var_tokens_query("color: var(--empty)", &scope, false), "color: ");
    assert_eq!(resolve_var_tokens_query("plain", &scope, false), "plain");
    assert_eq!(
        resolve_var_token_value_query("var(--paper)", &scope),
        Some("#f3ead8".to_string())
    );
    assert_eq!(resolve_var_token_value_query("var(--missing)", &scope), None);
    assert_eq!(
        resolve_var_token_value_query("var(--missing, non-scaling-stroke)", &scope),
        Some("non-scaling-stroke".to_string())
    );
    assert_eq!(resolve_var_token_value_query("10px", &scope), Some("10px".to_string()));
}

#[test]
fn resolved_style_signature_formatting() {
    let props = vec![
        ("fill".to_string(), "#0f0".to_string()),
        ("stroke".to_string(), "#00f".to_string()),
        ("font-size".to_string(), "12px".to_string()),
    ];
    let direct = vec!["stroke".to_string(), "fill".to_string()];
    let resets = vec![
        ("stroke-width".to_string(), "1px".to_string()),
        ("font-size".to_string(), "medium".to_string()),
    ];
    let sig = resolved_style_signature(&props, 3, &direct, &resets);
    assert_eq!(
        sig,
        "fill=#0f0\u{1}stroke=#00f\u{1}font-size=12px\u{1}#record\u{1}#opacity-cascade\u{1}#direct=fill,stroke\u{1}~font-size=medium\u{1}~stroke-width=1px"
    );
    assert_eq!(resolved_style_signature(&[], 0, &[], &[]), "");
}

#[test]
fn run_query_dispatches_every_op() {
    // 1. resolveVarTokens
    let out = run_ok(OP_RESOLVE_VAR_TOKENS, 0, &[1], &["var(--a)", "--a", "#fff"]);
    assert_eq!(std::str::from_utf8(&out).unwrap(), "#fff");
    let out = run_ok(OP_RESOLVE_VAR_TOKENS, FLAG_VAR_USE_FALLBACK, &[0], &["var(--x, red)"]);
    assert_eq!(std::str::from_utf8(&out).unwrap(), "red");

    // 2. resolveVarTokenValue: OK and typed UNRESOLVED.
    let out = run_ok(OP_RESOLVE_VAR_TOKEN_VALUE, 0, &[1], &["var(--a)", "--a", "#fff"]);
    assert_eq!(std::str::from_utf8(&out).unwrap(), "#fff");
    let words = encode_query_request(OP_RESOLVE_VAR_TOKEN_VALUE, 0, &[0], &["var(--x)"]);
    let resp = run_query(&words);
    assert_eq!(resp.status, QUERY_UNRESOLVED);
    assert!(resp.output.is_empty());

    // 3. customScope pairs output.
    let out = run_ok(OP_CUSTOM_SCOPE, 0, &[1, 0], &["--a", "1"]);
    assert_eq!(u32_at(&out, 0), 1);
    assert_eq!(u32_at(&out, 4), 3); // "--a" byte length
    assert_eq!(&out[8..11], b"--a");
    assert_eq!(u32_at(&out, 12), 1); // "1" byte length
    assert_eq!(&out[16..17], b"1");

    // 4. intrinsic size / 5. aspect ratio (present + absent).
    let out = run_ok(OP_INTRINSIC_SIZE, 0, &[0, QUERY_NO_STRING, 1], &["32", "0 0 100 50"]);
    assert_eq!(u32_at(&out, 0), 1);
    assert_eq!(f64_at(&out, 4), 32.0);
    assert_eq!(f64_at(&out, 12), 16.0);
    let out = run_ok(OP_INTRINSIC_SIZE, 0, &[QUERY_NO_STRING; 3], &[]);
    assert_eq!(u32_at(&out, 0), 0);
    let out = run_ok(OP_ASPECT_RATIO, 0, &[0, QUERY_NO_STRING, 1], &["32", "0 0 100 50"]);
    assert_eq!(u32_at(&out, 0), 1);
    assert_eq!(f64_at(&out, 4), 100.0);
    assert_eq!(f64_at(&out, 12), 50.0);

    // 6. parseViewBox
    let out = run_ok(OP_PARSE_VIEW_BOX, 0, &[0], &["-0.5 -0.5 34.2 18.7"]);
    assert_eq!(u32_at(&out, 0), 1);
    assert_eq!(f64_at(&out, 4), -0.5);
    assert_eq!(f64_at(&out, 20), 34.2);
    assert_eq!(f64_at(&out, 28), 18.7);
    let out = run_ok(OP_PARSE_VIEW_BOX, 0, &[QUERY_NO_STRING], &[]);
    assert_eq!(u32_at(&out, 0), 0);

    // 7. parseSvgLengthAttr
    let out = run_ok(OP_PARSE_SVG_LENGTH_ATTR, 0, &[0], &["32px"]);
    assert_eq!(u32_at(&out, 0), 1);
    assert_eq!(f64_at(&out, 4), 32.0);

    // 8. parseCssLengthPx with root font size f64 bits.
    let rfs_bits = 16.0f64.to_bits();
    let out = run_ok(
        OP_PARSE_CSS_LENGTH_PX,
        0,
        &[0, 1, rfs_bits as u32, (rfs_bits >> 32) as u32],
        &["19rem"],
    );
    assert_eq!(u32_at(&out, 0), 1);
    assert_eq!(f64_at(&out, 4), 304.0);

    // 9. cssWidthPxOf: record AUTO channel skipped, inline string wins.
    let out = run_ok(
        OP_CSS_WIDTH_PX,
        0,
        &[2, 0, 0, 0, 0, UNIT_AUTO, 0, 3, 0, 0],
        &["120px"],
    );
    assert_eq!(u32_at(&out, 0), 1);
    assert_eq!(f64_at(&out, 4), 120.0);

    // 10. resolvedStyleSignature.
    let out = run_ok(
        OP_RESOLVED_STYLE_SIGNATURE,
        1,
        &[1, 1, 1],
        &["fill", "#fff", "stroke", "stroke-width", "1px"],
    );
    assert_eq!(
        std::str::from_utf8(&out).unwrap(),
        "fill=#fff\u{1}#record\u{1}#direct=stroke\u{1}~stroke-width=1px"
    );
}

#[test]
fn run_query_rejects_malformed_blobs_with_typed_statuses() {
    let good = encode_query_request(OP_PARSE_VIEW_BOX, 0, &[0], &["0 0 24 12"]);
    assert_eq!(run_query(&good).status, QUERY_STATUS_OK);

    let mut bad = good.clone();
    bad[0] = 0;
    assert_eq!(run_query(&bad).status, QUERY_BAD_MAGIC);

    let mut bad = good.clone();
    bad[1] = 2;
    assert_eq!(run_query(&bad).status, QUERY_UNSUPPORTED_VERSION);

    let mut bad = good.clone();
    bad[2] += 1;
    assert_eq!(run_query(&bad).status, QUERY_TOTAL_WORDS_MISMATCH);

    let mut bad = good.clone();
    bad[3] = 999;
    assert_eq!(run_query(&bad).status, QUERY_UNKNOWN_OP);

    assert_eq!(run_query(&good[..4]).status, QUERY_TRUNCATED);
    assert_eq!(run_query(&[]).status, QUERY_TRUNCATED);

    let bad_args = encode_query_request(OP_PARSE_VIEW_BOX, 0, &[], &["0 0 1 1"]);
    assert_eq!(run_query(&bad_args).status, QUERY_INVALID_ARGS);

    let bad_sid = encode_query_request(OP_PARSE_VIEW_BOX, 0, &[5], &["0 0 1 1"]);
    assert_eq!(run_query(&bad_sid).status, QUERY_STRING_ID_OUT_OF_RANGE);

    let mut trailing = good.clone();
    trailing.push(0);
    trailing[2] = trailing.len() as u32;
    assert_eq!(run_query(&trailing).status, QUERY_STRING_POOL_INVALID);

    // Non-zero padding byte in the last string entry.
    let mut bad_pad = encode_query_request(OP_PARSE_VIEW_BOX, 0, &[0], &["0 0 1 1"]);
    let last = bad_pad.len() - 1;
    bad_pad[last] = 0x0100_0000;
    assert_eq!(run_query(&bad_pad).status, QUERY_STRING_POOL_INVALID);

    // Invalid UTF-8 lead byte inside a string.
    let mut bad_utf8 = encode_query_request(OP_PARSE_VIEW_BOX, 0, &[0], &["0 0 1 1"]);
    let idx = bad_utf8.len() - 2;
    let word = bad_utf8[idx];
    let mut bytes = word.to_le_bytes();
    bytes[0] = 0xff;
    bad_utf8[idx] = u32::from_le_bytes(bytes);
    assert_eq!(run_query(&bad_utf8).status, QUERY_INVALID_UTF8);

    // Bad hasRfs flag / channel kind.
    let bad_flag = encode_query_request(OP_PARSE_CSS_LENGTH_PX, 0, &[0, 2, 0, 0], &["1px"]);
    assert_eq!(run_query(&bad_flag).status, QUERY_INVALID_ARGS);
    let bad_kind = encode_query_request(OP_CSS_WIDTH_PX, 0, &[1, 0, 0, 0, 9, 0, 0], &[]);
    assert_eq!(run_query(&bad_kind).status, QUERY_INVALID_ARGS);
}

#[test]
fn run_query_rejects_wrapped_pair_counts_without_trapping() {
    // wasm32 `usize` is 32 bits and release overflow checks are off: crafted
    // pair counts that wrap `1 + pair_count * 2` / `(entry + custom) * 2`
    // must fail closed with QUERY_INVALID_ARGS, never allocate from the raw
    // argument or index out of bounds.
    let cases: &[(u32, &[u32], &[&str])] = &[
        (OP_RESOLVE_VAR_TOKENS, &[0x8000_0000], &["a"]),
        (OP_RESOLVE_VAR_TOKENS, &[0xffff_ffff], &[]),
        (OP_RESOLVE_VAR_TOKENS, &[0x7fff_ffff], &["a"]),
        (OP_RESOLVE_VAR_TOKEN_VALUE, &[0x8000_0000], &["a"]),
        (OP_RESOLVE_VAR_TOKEN_VALUE, &[0xffff_ffff], &[]),
        (OP_CUSTOM_SCOPE, &[0xffff_ffff, 1], &[]),
        (OP_CUSTOM_SCOPE, &[0x8000_0000, 0], &[]),
        (OP_CUSTOM_SCOPE, &[0, 0x8000_0000], &[]),
        (OP_CUSTOM_SCOPE, &[1, 0xffff_ffff], &[]),
        (OP_CUSTOM_SCOPE, &[0x4000_0000, 0x4000_0000], &[]),
        (OP_RESOLVED_STYLE_SIGNATURE, &[0x8000_0000, 0, 0], &[]),
        (OP_RESOLVED_STYLE_SIGNATURE, &[0, 0, 0x8000_0000], &[]),
    ];
    for (op, args, strings) in cases {
        let words = encode_query_request(*op, 0, args, strings);
        let resp = run_query(&words);
        assert_eq!(
            resp.status, QUERY_INVALID_ARGS,
            "op {op} args {args:?} must return 305"
        );
        assert!(resp.output.is_empty());
    }
    // Sanity control: the same op with a valid count still succeeds.
    let ok = encode_query_request(OP_RESOLVE_VAR_TOKENS, 0, &[1], &["var(--a)", "--a", "#fff"]);
    let resp = run_query(&ok);
    assert_eq!(resp.status, QUERY_STATUS_OK);
    assert_eq!(std::str::from_utf8(&resp.output).unwrap(), "#fff");
}

#[cfg(feature = "svg-query")]
#[test]
fn query_wasm_abi_raw_pointer_path_works_natively() {
    use audit_svg_kernel::wasm_abi;

    assert_eq!(wasm_abi::air_svg_query_abi_version(), 1);
    assert_eq!(wasm_abi::air_svg_query_last_status(), 0);
    assert_eq!(wasm_abi::air_svg_query_output_len(), 0);
    assert!(wasm_abi::air_svg_query_output_ptr().is_null());

    let words = encode_query_request(OP_INTRINSIC_SIZE, 0, &[0, QUERY_NO_STRING, 1], &["32", "0 0 100 50"]);
    let status = wasm_abi::air_svg_query_run(words.as_ptr(), words.len() as u32);
    assert_eq!(status, QUERY_STATUS_OK);
    assert_eq!(wasm_abi::air_svg_query_last_status(), QUERY_STATUS_OK);
    let len = wasm_abi::air_svg_query_output_len() as usize;
    assert_eq!(len, 20);
    let ptr = wasm_abi::air_svg_query_output_ptr();
    assert!(!ptr.is_null());
    let out = unsafe { std::slice::from_raw_parts(ptr, len) };
    assert_eq!(u32_at(out, 0), 1);
    assert_eq!(f64_at(out, 4), 32.0);
    assert_eq!(f64_at(out, 12), 16.0);

    // Bad request clears output and records the typed status.
    let mut bad = words.clone();
    bad[0] = 0;
    assert_eq!(wasm_abi::air_svg_query_run(bad.as_ptr(), bad.len() as u32), QUERY_BAD_MAGIC);
    assert_eq!(wasm_abi::air_svg_query_last_status(), QUERY_BAD_MAGIC);
    assert_eq!(wasm_abi::air_svg_query_output_len(), 0);
    assert!(wasm_abi::air_svg_query_output_ptr().is_null());

    // Wrapped pair counts fail closed with typed 305 (no trap) and leave no
    // stale OK output/status behind after a successful call.
    assert_eq!(wasm_abi::air_svg_query_run(words.as_ptr(), words.len() as u32), QUERY_STATUS_OK);
    assert_eq!(wasm_abi::air_svg_query_output_len(), 20);
    let wrapped = encode_query_request(OP_RESOLVE_VAR_TOKENS, 0, &[0x8000_0000], &["a"]);
    assert_eq!(
        wasm_abi::air_svg_query_run(wrapped.as_ptr(), wrapped.len() as u32),
        QUERY_INVALID_ARGS
    );
    assert_eq!(wasm_abi::air_svg_query_last_status(), QUERY_INVALID_ARGS);
    assert_eq!(wasm_abi::air_svg_query_output_len(), 0);
    assert!(wasm_abi::air_svg_query_output_ptr().is_null());
    let wrapped_custom = encode_query_request(OP_CUSTOM_SCOPE, 0, &[0xffff_ffff, 1], &[]);
    assert_eq!(
        wasm_abi::air_svg_query_run(wrapped_custom.as_ptr(), wrapped_custom.len() as u32),
        QUERY_INVALID_ARGS
    );
    assert_eq!(wasm_abi::air_svg_query_last_status(), QUERY_INVALID_ARGS);
    assert_eq!(wasm_abi::air_svg_query_output_len(), 0);

    // Pointer/argument validation and the 64 MiB staging cap.
    assert_eq!(wasm_abi::air_svg_query_run(std::ptr::null(), 4), 2);
    assert_eq!(wasm_abi::air_svg_query_run(std::ptr::null(), 0), QUERY_TRUNCATED);
    assert_eq!(
        wasm_abi::air_svg_query_run(words.as_ptr(), (QUERY_MAX_INPUT_BYTES / 4 + 1) as u32),
        QUERY_INPUT_TOO_LARGE
    );
    assert_eq!(wasm_abi::air_svg_query_input_ensure(64 * 1024 * 1024 + 4), std::ptr::null_mut());
    assert!(!wasm_abi::air_svg_query_input_ensure(16).is_null());
}

#[cfg(feature = "svg-query")]
#[test]
fn query_core_embed_export_names_are_sorted_and_complete() {
    let names = audit_svg_kernel::core_embed::QUERY_EXPORT_FUNCTION_NAMES;
    let mut sorted = names.to_vec();
    sorted.sort();
    assert_eq!(names.to_vec(), sorted);
    assert_eq!(names.len(), audit_svg_kernel::core_embed::QUERY_EXPORT_FUNCTION_COUNT);
    for name in names {
        assert!(name.starts_with("air_svg_query_"), "{name}");
    }
    audit_svg_kernel::core_embed::force_link_query();
}
