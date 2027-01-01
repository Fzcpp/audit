//! Embedding tests for `core_embed` / rlib linkage and the thread-local ABI
//! state holder. Lives in `tests/` so the crate is linked as an external rlib,
//! matching the `crates/audit-core` embedding path.

use audit_style_kernel::contract::{W_COLOR_B, W_COLOR_G, W_COLOR_R};
use audit_style_kernel::core_embed::{self, ABI_FUNCTION_EXPORTS};
use audit_style_kernel::{
    abi, KernelSession, ABI_VERSION, STATUS_BAD_HANDLE, STATUS_OK, STATUS_RULES_NOT_SET,
    STATUS_TREE_NOT_SET,
};

const TAG_LIST: u8 = 1;
const TAG_COMPLEX: u8 = 2;
const TAG_COMPOUND: u8 = 3;
const TAG_CLASS: u8 = 7;

fn push_apr1_str(out: &mut Vec<u8>, s: &str) {
    let units: Vec<u16> = s.encode_utf16().collect();
    out.extend_from_slice(&(units.len() as u32).to_le_bytes());
    for u in units {
        out.extend_from_slice(&u.to_le_bytes());
    }
}

fn push_spec(out: &mut Vec<u8>, spec: [u32; 3]) {
    for v in spec {
        out.extend_from_slice(&v.to_le_bytes());
    }
}

/// Minimal APR1 v1 table with one class rule `.class { color: value; }`.
fn apr1_color(class: &str, color_value: &str) -> Vec<u8> {
    let mut w = Vec::new();
    w.extend_from_slice(b"APR1");
    w.extend_from_slice(&1u32.to_le_bytes());
    w.extend_from_slice(&0u32.to_le_bytes());
    w.extend_from_slice(&1u32.to_le_bytes());
    w.push(TAG_LIST);
    push_spec(&mut w, [0, 1, 0]);
    push_apr1_str(&mut w, &format!(".{class}"));
    w.extend_from_slice(&1u32.to_le_bytes());
    w.push(TAG_COMPLEX);
    push_spec(&mut w, [0, 1, 0]);
    w.push(0);
    w.extend_from_slice(&1u32.to_le_bytes());
    w.push(TAG_COMPOUND);
    push_spec(&mut w, [0, 1, 0]);
    w.push(0);
    w.extend_from_slice(&1u32.to_le_bytes());
    w.push(TAG_CLASS);
    push_spec(&mut w, [0, 1, 0]);
    push_apr1_str(&mut w, class);
    w.extend_from_slice(&0u32.to_le_bytes());
    w.extend_from_slice(&1u32.to_le_bytes());
    push_apr1_str(&mut w, "color");
    push_apr1_str(&mut w, color_value);
    w.push(0);
    w.push(0);
    push_spec(&mut w, [0, 1, 0]);
    w.extend_from_slice(&0.0f64.to_le_bytes());
    w.push(0);
    w.push(0);
    w.push(0);
    w
}

fn push_tree_str(out: &mut Vec<u8>, s: &str) {
    let units: Vec<u16> = s.encode_utf16().collect();
    out.extend_from_slice(&(units.len() as u32).to_le_bytes());
    for u in units {
        out.extend_from_slice(&u.to_le_bytes());
    }
}

/// Minimal AST1 tree: document root with one element `DIV.class`.
fn ast1_tree(class: &str) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"AST1");
    out.extend_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&2u32.to_le_bytes());
    out.extend_from_slice(&1000.0f64.to_le_bytes());
    out.extend_from_slice(&800.0f64.to_le_bytes());
    out.extend_from_slice(&16.0f64.to_le_bytes());
    out.extend_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&(-1i32).to_le_bytes());
    out.push(2);
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    push_tree_str(&mut out, "#DOCUMENT");
    push_tree_str(&mut out, "");
    push_tree_str(&mut out, "");
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0i32.to_le_bytes());
    out.push(0);
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    push_tree_str(&mut out, "DIV");
    push_tree_str(&mut out, "");
    push_tree_str(&mut out, class);
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out
}

fn red() -> Vec<u8> {
    apr1_color("card", "#ff0000")
}

fn green() -> Vec<u8> {
    apr1_color("card", "#00ff00")
}

#[test]
fn init_is_idempotent_and_preserves_abi_contract() {
    let mut expected: Vec<&str> = vec![
        "air_style_abi_version",
        "air_style_session_new",
        "air_style_session_free",
        "air_style_input_ensure",
        "air_style_input_ptr",
        "air_style_register_rules",
        "air_style_set_tree",
        "air_style_resolve",
        "air_style_node_count",
        "air_style_styles_ptr",
        "air_style_errors_ptr",
        "air_style_recomputed_count",
        "air_style_side_bytes_ptr",
        "air_style_side_bytes_len",
        "air_style_side_row_count",
    ];
    if cfg!(feature = "content-info") {
        expected.extend([
            "air_style_content_count",
            "air_style_content_ptr",
            "air_style_content_len",
        ]);
    }
    if cfg!(feature = "abi-v3") {
        expected.extend(["air_style_publish_segments", "air_style_segment_id"]);
    }
    if cfg!(feature = "selector-parse") {
        expected.extend([
            "air_style_selector_abi_version",
            "air_style_selector_parse",
            "air_style_selector_program_ptr",
            "air_style_selector_program_len",
            "air_style_selector_error_code",
            "air_style_selector_error_position",
            "air_style_selector_error_message_ptr",
            "air_style_selector_error_message_len",
        ]);
    }
    if cfg!(feature = "selector-query") {
        expected.extend([
            "air_style_selector_query_abi_version",
            "air_style_selector_query_program_ensure",
            "air_style_selector_query",
            "air_style_selector_query_result_count",
            "air_style_selector_query_result_ptr",
        ]);
    }
    if cfg!(feature = "values-parse") {
        expected.extend([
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
        ]);
    }
    if cfg!(feature = "inline-parse") {
        expected.extend([
            "air_style_inline_abi_version",
            "air_style_inline_parse_css_text",
            "air_style_inline_set_property",
            "air_style_inline_validate_longhand",
            "air_style_inline_is_dynamic",
            "air_style_inline_entry_count",
            "air_style_inline_entry_stride_u32",
            "air_style_inline_entry_ptr",
            "air_style_inline_text_pool_ptr",
            "air_style_inline_text_pool_len",
            "air_style_inline_error_code",
        ]);
    }
    if cfg!(feature = "clip-geometry-box") {
        expected.extend([
            "air_style_clip_refbox_map_len",
            "air_style_clip_refbox_map_ptr",
        ]);
    }
    if cfg!(feature = "values-parse-ext") {
        expected.extend([
            "air_style_value_parse_shadow_list",
            "air_style_value_parse_font_style",
            "air_style_value_parse_gradient",
            "air_style_value_parse_object_position",
            "air_style_value_parse_background_position",
            "air_style_value_parse_background_size",
            "air_style_value_parse_clip_path",
            "air_style_value_parse_animation_shorthand",
            "air_style_value_parse_transition_shorthand",
        ]);
    }
    if cfg!(feature = "inline-parse-ext") {
        expected.extend([
            "air_style_inline_serialize_entries",
            "air_style_inline_serialize_result_ptr",
            "air_style_inline_serialize_result_len",
        ]);
    }
    if cfg!(feature = "computed-extras") {
        expected.extend([
            "air_style_extras_count",
            "air_style_extras_ptr",
            "air_style_extras_len",
            "air_style_extras_stride_u32",
            "air_style_custom_props_count",
            "air_style_custom_props_ptr",
            "air_style_custom_props_len",
            "air_style_custom_props_stride_u32",
        ]);
    }
    if cfg!(feature = "svg-paint") {
        expected.extend([
            "air_style_svg_paint_abi_version",
            "air_style_svg_paint_ptr",
            "air_style_svg_paint_len",
        ]);
    }
    assert_eq!(ABI_FUNCTION_EXPORTS.as_slice(), expected.as_slice());
    assert_eq!(ABI_FUNCTION_EXPORTS.len(), 15
        + if cfg!(feature = "abi-v3") { 2 } else { 0 }
        + if cfg!(feature = "content-info") { 3 } else { 0 }
        + if cfg!(feature = "selector-parse") { 8 } else { 0 }
        + if cfg!(feature = "selector-query") { 5 } else { 0 }
        + if cfg!(feature = "values-parse") { 11 } else { 0 }
        + if cfg!(feature = "inline-parse") { 11 } else { 0 }
        + if cfg!(feature = "clip-geometry-box") { 2 } else { 0 }
        + if cfg!(feature = "values-parse-ext") { 9 } else { 0 }
        + if cfg!(feature = "inline-parse-ext") { 3 } else { 0 }
        + if cfg!(feature = "computed-extras") { 8 } else { 0 }
        + if cfg!(feature = "svg-paint") { 3 } else { 0 });

    for _ in 0..3 {
        core_embed::init();
        core_embed::force_link();
    }
    assert_eq!(ABI_VERSION, 1);
    assert_eq!(core_embed::abi_version(), ABI_VERSION);
    assert_eq!(abi::air_style_abi_version(), ABI_VERSION);

    let tree = ast1_tree("card");
    let rules = red();
    let h = core_embed::session_new();
    assert_ne!(h, 0);
    assert_eq!(core_embed::register_rules(h, &rules), STATUS_OK);
    assert_eq!(core_embed::set_tree(h, &tree), STATUS_OK);
    assert_eq!(core_embed::resolve(h), STATUS_OK);
    core_embed::init();
    assert_eq!(core_embed::resolve(h), STATUS_OK);
    assert_eq!(
        core_embed::records(h).expect("records")[1][W_COLOR_R],
        1.0f32.to_bits()
    );
    assert!(core_embed::session_free(h));
}

#[test]
fn handle_api_runs_full_pipeline_and_preserves_fail_closed_semantics() {
    let tree = ast1_tree("card");
    let rules = red();
    let mut bad_rules = rules.clone();
    bad_rules[0] = b'X';
    let mut bad_tree = tree.clone();
    bad_tree[0] = b'X';

    let h = core_embed::session_new();
    assert_ne!(h, 0);
    assert_eq!(core_embed::node_count(h), 0);
    assert_eq!(core_embed::records(h), Some(Vec::new()));

    assert_eq!(core_embed::resolve(h), STATUS_RULES_NOT_SET);
    assert_eq!(core_embed::register_rules(h, &bad_rules), 2);
    assert_eq!(core_embed::resolve(h), STATUS_RULES_NOT_SET);
    assert_eq!(core_embed::register_rules(h, &rules), STATUS_OK);
    assert_eq!(core_embed::resolve(h), STATUS_TREE_NOT_SET);
    assert_eq!(core_embed::set_tree(h, &bad_tree), 101);
    assert_eq!(core_embed::resolve(h), STATUS_TREE_NOT_SET);
    assert_eq!(core_embed::set_tree(h, &tree), STATUS_OK);
    assert_eq!(core_embed::resolve(h), STATUS_OK);

    assert_eq!(core_embed::node_count(h), 2);
    assert_eq!(core_embed::recomputed_count(h), 1);
    let rows = core_embed::records(h).expect("records");
    assert_eq!(rows.len(), 2);
    assert!(rows[0].iter().all(|w| *w == 0));
    assert_eq!(rows[1][W_COLOR_R], 1.0f32.to_bits());
    assert_eq!(rows[1][W_COLOR_G], 0);
    assert_eq!(rows[1][W_COLOR_B], 0);
    assert_eq!(core_embed::errors(h), Some(vec![0, 0]));

    let side_len = core_embed::side_bytes_len(h);
    assert!(side_len > 0);
    let side = core_embed::side_bytes(h).expect("side bytes");
    assert_eq!(side.len() as u32, side_len);
    assert!(side.starts_with(b"UST1"));
    assert_eq!(&side[4..8], &1u32.to_le_bytes(), "UST1 version 1");
    assert_eq!(&side[8..12], &1u32.to_le_bytes(), "UST1 schemaRev 1");
    assert_eq!(&side[12..16], &1u32.to_le_bytes(), "UST1 styleSchemaRev 1");
    assert_eq!(&side[16..20], &0u32.to_le_bytes(), "non-canonical flags without a pool");
    assert_eq!(&side[28..32], &12u32.to_le_bytes(), "12 side tables");
    let decoded = audit_style_kernel::ust1::decode_side_tables_ust1(&side).expect("decode UST1");
    assert_eq!(decoded.strings, Vec::<String>::new());
    assert!(audit_style_kernel::ust1::is_empty_ust1_document(&decoded));
    for kind in 0..=12 {
        assert_eq!(core_embed::side_row_count(h, kind), 0, "kind {kind}");
    }

    // Failed decodes are atomic: previous rules/tree/output stay intact.
    assert_eq!(core_embed::register_rules(h, &bad_rules), 2);
    assert_eq!(core_embed::set_tree(h, &bad_tree), 101);
    assert_eq!(core_embed::resolve(h), STATUS_OK);
    let rows_after = core_embed::records(h).expect("records after rejected updates");
    assert_eq!(rows_after[1][W_COLOR_R], 1.0f32.to_bits());
    assert_eq!(core_embed::errors(h), Some(vec![0, 0]));

    assert!(core_embed::session_free(h));
    assert!(!core_embed::session_free(h));
    assert!(!core_embed::session_free(0));
    assert_eq!(core_embed::node_count(h), 0);
    assert_eq!(core_embed::recomputed_count(h), 0);
    assert_eq!(core_embed::side_bytes_len(h), 0);
    assert_eq!(core_embed::side_row_count(h, 0), 0);
    assert_eq!(core_embed::records(h), None);
    assert_eq!(core_embed::errors(h), None);
    assert_eq!(core_embed::side_bytes(h), None);
    assert_eq!(core_embed::resolve(h), STATUS_BAD_HANDLE);
    assert_eq!(core_embed::register_rules(h, &rules), STATUS_BAD_HANDLE);
    assert_eq!(core_embed::set_tree(h, &tree), STATUS_BAD_HANDLE);

    assert_eq!(core_embed::resolve(0), STATUS_BAD_HANDLE);
    assert_eq!(core_embed::register_rules(0, &rules), STATUS_BAD_HANDLE);
    assert_eq!(core_embed::set_tree(0, &tree), STATUS_BAD_HANDLE);
}

#[test]
fn multiple_sessions_are_isolated_and_interleaved() {
    let tree = ast1_tree("card");
    let rules_red = red();
    let rules_green = green();

    let h1 = core_embed::session_new();
    let h2 = core_embed::session_new();
    assert_ne!(h1, 0);
    assert_ne!(h2, 0);
    assert!(h2 > h1, "handles are appended monotonically");

    assert_eq!(core_embed::register_rules(h1, &rules_red), STATUS_OK);
    assert_eq!(core_embed::register_rules(h2, &rules_green), STATUS_OK);
    assert_eq!(core_embed::set_tree(h1, &tree), STATUS_OK);
    assert_eq!(core_embed::set_tree(h2, &tree), STATUS_OK);
    assert_eq!(core_embed::resolve(h1), STATUS_OK);
    assert_eq!(core_embed::resolve(h2), STATUS_OK);

    let rows1 = core_embed::records(h1).expect("h1 records");
    let rows2 = core_embed::records(h2).expect("h2 records");
    assert_eq!(rows1[1][W_COLOR_R], 1.0f32.to_bits());
    assert_eq!(rows1[1][W_COLOR_G], 0);
    assert_eq!(rows2[1][W_COLOR_R], 0);
    assert_eq!(rows2[1][W_COLOR_G], 1.0f32.to_bits());

    assert!(core_embed::session_free(h1));
    assert_eq!(core_embed::resolve(h1), STATUS_BAD_HANDLE);
    assert_eq!(core_embed::resolve(h2), STATUS_OK);
    assert_eq!(
        core_embed::records(h2).expect("h2 records after h1 free")[1][W_COLOR_G],
        1.0f32.to_bits()
    );

    let h3 = core_embed::session_new();
    assert!(h3 > h2, "freed slots are not reused (append-only handles)");
    assert_eq!(core_embed::resolve(h3), STATUS_RULES_NOT_SET);
    assert_eq!(core_embed::register_rules(h3, &rules_red), STATUS_OK);
    assert_eq!(core_embed::resolve(h3), STATUS_TREE_NOT_SET);
    assert_eq!(core_embed::set_tree(h3, &tree), STATUS_OK);
    assert_eq!(core_embed::resolve(h3), STATUS_OK);
    assert_eq!(
        core_embed::records(h3).expect("h3 records")[1][W_COLOR_R],
        1.0f32.to_bits()
    );

    assert!(core_embed::session_free(h2));
    assert!(core_embed::session_free(h3));
    assert_eq!(core_embed::resolve(h2), STATUS_BAD_HANDLE);
    assert_eq!(core_embed::resolve(h3), STATUS_BAD_HANDLE);
}

#[test]
fn thread_local_state_is_isolated_between_threads() {
    let tree = ast1_tree("card");
    let rules = red();
    let h = core_embed::session_new();
    assert_ne!(h, 0);
    assert_eq!(core_embed::register_rules(h, &rules), STATUS_OK);
    assert_eq!(core_embed::set_tree(h, &tree), STATUS_OK);
    assert_eq!(core_embed::resolve(h), STATUS_OK);

    let foreign_handle = h;
    let thread_tree = tree.clone();
    let thread_rules = green();
    let worker = std::thread::spawn(move || {
        // Fresh thread-local state: the main thread's handle does not exist.
        assert_eq!(abi::air_style_node_count(foreign_handle), 0);
        assert_eq!(core_embed::resolve(foreign_handle), STATUS_BAD_HANDLE);
        assert_eq!(core_embed::records(foreign_handle), None);

        let local = core_embed::session_new();
        assert_ne!(local, 0);
        assert_eq!(core_embed::register_rules(local, &thread_rules), STATUS_OK);
        assert_eq!(core_embed::set_tree(local, &thread_tree), STATUS_OK);
        assert_eq!(core_embed::resolve(local), STATUS_OK);
        let rows = core_embed::records(local).expect("worker records");
        assert_eq!(rows[1][W_COLOR_R], 0);
        let green_word = rows[1][W_COLOR_G];
        assert!(core_embed::session_free(local));
        green_word
    })
    .join()
    .expect("worker thread");
    assert_eq!(worker, 1.0f32.to_bits());

    // Main-thread state is untouched by the worker.
    assert_eq!(core_embed::resolve(h), STATUS_OK);
    let rows = core_embed::records(h).expect("main records");
    assert_eq!(rows[1][W_COLOR_R], 1.0f32.to_bits());
    assert_eq!(rows[1][W_COLOR_G], 0);
    assert!(core_embed::session_free(h));
}

#[test]
fn session_owned_api_is_reentrant_and_independent_of_abi_state() {
    let tree = ast1_tree("card");
    let rules_red = red();
    let rules_green = green();

    let h_before = core_embed::session_new();
    assert_ne!(h_before, 0);
    assert!(core_embed::session_free(h_before));

    let mut first = KernelSession::default();
    let mut second = KernelSession::default();
    assert!(first.register_rules(&rules_red).is_ok());
    assert!(second.register_rules(&rules_green).is_ok());
    assert!(second.set_tree(&tree).is_ok());
    assert_eq!(second.resolve(), STATUS_OK);
    assert!(first.set_tree(&tree).is_ok());
    assert_eq!(first.resolve(), STATUS_OK);

    assert_eq!(first.records()[1][W_COLOR_R], 1.0f32.to_bits());
    assert_eq!(first.records()[1][W_COLOR_G], 0);
    assert_eq!(second.records()[1][W_COLOR_R], 0);
    assert_eq!(second.records()[1][W_COLOR_G], 1.0f32.to_bits());
    assert!(first.side_tables().is_some());
    assert!(second.side_tables().is_some());

    // Stack-owned sessions never allocate or release ABI handles.
    assert_eq!(core_embed::resolve(h_before), STATUS_BAD_HANDLE);
    let h_after = core_embed::session_new();
    assert!(h_after > h_before);
    assert!(core_embed::session_free(h_after));
}

#[test]
fn raw_abi_exports_preserve_handle_and_input_edges() {
    assert_eq!(abi::air_style_abi_version(), 1);

    let p0 = abi::air_style_input_ensure(0);
    assert_eq!(p0, abi::air_style_input_ptr());
    let grown = abi::air_style_input_ensure(64);
    assert_eq!(abi::air_style_input_ptr(), grown);
    let kept = abi::air_style_input_ensure(32);
    assert_eq!(kept, grown, "a smaller request must not shrink or move the buffer");
    let regrown = abi::air_style_input_ensure(256);
    assert_eq!(abi::air_style_input_ptr(), regrown);

    assert_eq!(abi::air_style_resolve(0), STATUS_BAD_HANDLE);
    assert_eq!(abi::air_style_node_count(0), 0);
    assert_eq!(abi::air_style_styles_ptr(0), 0);
    assert_eq!(abi::air_style_errors_ptr(0), 0);
    assert_eq!(abi::air_style_recomputed_count(0), 0);
    assert_eq!(abi::air_style_side_bytes_ptr(0), 0);
    assert_eq!(abi::air_style_side_bytes_len(0), 0);
    assert_eq!(abi::air_style_side_row_count(0, 0), 0);

    // Bad handle is reported before any pointer/bounds handling.
    assert_eq!(abi::air_style_register_rules(0, u32::MAX, u32::MAX), STATUS_BAD_HANDLE);
    assert_eq!(abi::air_style_set_tree(0, u32::MAX, u32::MAX), STATUS_BAD_HANDLE);

    let h = abi::air_style_session_new();
    assert_ne!(h, 0);
    // len == 0 skips the bounds check and never dereferences ptr.
    assert_eq!(abi::air_style_register_rules(h, u32::MAX, 0), 1);
    assert_eq!(abi::air_style_set_tree(h, u32::MAX, 0), 103);
    assert_eq!(abi::air_style_resolve(h), STATUS_RULES_NOT_SET);
    abi::air_style_session_free(h);
    abi::air_style_session_free(h);
    abi::air_style_session_free(0);
    assert_eq!(abi::air_style_register_rules(h, 0, 0), STATUS_BAD_HANDLE);
    assert_eq!(abi::air_style_set_tree(h, 0, 0), STATUS_BAD_HANDLE);
    assert_eq!(abi::air_style_node_count(h), 0);
}

#[test]
fn crate_sources_have_no_mutable_static_globals() {
    let forbidden = concat!("static", " ", "mut");
    let sources = [
        ("abi.rs", include_str!("../src/abi.rs")),
        ("apr1.rs", include_str!("../src/apr1.rs")),
        ("cascade.rs", include_str!("../src/cascade.rs")),
        ("contract.rs", include_str!("../src/contract.rs")),
        ("core_embed.rs", include_str!("../src/core_embed.rs")),
        ("emit.rs", include_str!("../src/emit.rs")),
        ("lib.rs", include_str!("../src/lib.rs")),
        ("selector.rs", include_str!("../src/selector.rs")),
        ("selector_parse.rs", include_str!("../src/selector_parse.rs")),
        ("selector_query.rs", include_str!("../src/selector_query.rs")),
        ("side_tables.rs", include_str!("../src/side_tables.rs")),
        ("tree.rs", include_str!("../src/tree.rs")),
        ("values.rs", include_str!("../src/values.rs")),
        ("values_parse.rs", include_str!("../src/values_parse.rs")),
        ("inline.rs", include_str!("../src/inline.rs")),
        ("inline_grammar.rs", include_str!("../src/inline_grammar.rs")),
    ];
    for (name, src) in sources {
        assert!(!src.contains(forbidden), "{name} must not declare a mutable static");
    }
    assert!(sources[0].1.contains("thread_local!"));
    assert!(sources[0].1.contains("RefCell"));

    let manifest = include_str!("../Cargo.toml");
    assert!(manifest.contains("crate-type = [\"rlib\"]"));
}

#[test]
fn input_staging_uses_arena_style_slot_and_resets_only_its_cursor() {
    let style = audit_arena::STYLE_SLOT.index();
    assert_eq!(audit_arena::slot_layout().used[style], 0);

    // Zero-length staging is accepted at the slot base (capacity 0) and
    // mirrors input_ptr.
    let zero = abi::air_style_input_ensure(0);
    assert_eq!(zero, abi::air_style_input_ptr());
    assert_eq!(zero, audit_arena::ptr(audit_arena::STYLE_SLOT) as u32);

    let staged = abi::air_style_input_ensure(64);
    assert_eq!(staged, abi::air_style_input_ptr());
    assert_eq!(staged, audit_arena::ptr(audit_arena::STYLE_SLOT) as u32);
    let layout = audit_arena::slot_layout();
    assert_eq!(layout.used[style], 64);
    assert!(layout.capacities[style] >= 64);
    assert_eq!(layout.capacities[style] % audit_arena::SLOT_ALIGN, 0);
    assert_eq!(layout.offsets[style] % audit_arena::SLOT_ALIGN, 0);
    assert_eq!(layout.offsets[style], 0, "Style is the first populated slot here");
    let capacity = layout.capacities[style];

    // Repeat/smaller staging resets only the Style cursor: the slot base and
    // capacity stay put instead of growing without bound.
    assert_eq!(abi::air_style_input_ensure(64), staged);
    assert_eq!(abi::air_style_input_ensure(16), staged);
    let after_repeat = audit_arena::slot_layout();
    assert_eq!(after_repeat.used[style], 16);
    assert_eq!(after_repeat.capacities[style], capacity);
    assert_eq!(after_repeat.relocation_epoch, layout.relocation_epoch);

    // Growing another slot relocates the shared arena; input_ptr follows the
    // new Style slot base and the staged Style cursor is preserved.
    audit_arena::stage_ensure(audit_arena::FONT_SLOT, 1024).unwrap();
    let relaid = audit_arena::slot_layout();
    assert_eq!(relaid.used[style], 16);
    assert_eq!(relaid.capacities[style], capacity);
    assert_eq!(relaid.offsets[style], 1024);
    assert_eq!(relaid.used[audit_arena::FONT_SLOT.index()], 1024);
    let relocated = abi::air_style_input_ptr();
    assert_eq!(relocated, audit_arena::ptr(audit_arena::STYLE_SLOT) as u32);
    assert_eq!(abi::air_style_input_ensure(16), relocated);

    // Over-cap staging fails closed: returns 0 and leaves the arena unchanged.
    let before_over_cap = audit_arena::slot_layout();
    assert_eq!(
        abi::air_style_input_ensure((audit_arena::ARENA_MAX_BYTES + 1) as u32),
        0
    );
    assert_eq!(audit_arena::slot_layout(), before_over_cap);
    assert_eq!(abi::air_style_input_ptr(), relocated);
    assert_eq!(abi::air_style_input_ensure(16), relocated);
}

#[test]
fn input_staging_accepts_exact_64_mib_cap_and_rejects_one_byte_more() {
    std::thread::spawn(|| {
        let cap = audit_arena::ARENA_MAX_BYTES;
        assert_eq!(cap, 64 * 1024 * 1024);
        assert_eq!(abi::air_style_input_ensure((cap + 1) as u32), 0);
        assert_eq!(audit_arena::slot_layout().total_bytes, 0);

        let ptr = abi::air_style_input_ensure(cap as u32);
        assert_eq!(ptr, abi::air_style_input_ptr());
        assert_eq!(ptr as usize % audit_arena::SLOT_ALIGN, 0);
        let style = audit_arena::STYLE_SLOT.index();
        let layout = audit_arena::slot_layout();
        assert_eq!(layout.capacities[style], cap);
        assert_eq!(layout.used[style], cap);
        assert_eq!(layout.total_bytes, cap);

        let staged = audit_arena::ptr(audit_arena::STYLE_SLOT);
        unsafe {
            *staged = 0x5a;
            *staged.add(cap - 1) = 0xa5;
            assert_eq!(*staged, 0x5a);
            assert_eq!(*staged.add(cap - 1), 0xa5);
        }

        // One byte above the cap fails closed without touching the layout.
        assert_eq!(abi::air_style_input_ensure((cap + 1) as u32), 0);
        assert_eq!(abi::air_style_input_ptr(), ptr);
        assert_eq!(audit_arena::slot_layout(), layout);
        // No other namespace slot can grow once the arena is at the cap.
        assert_eq!(
            audit_arena::stage_ensure(audit_arena::FONT_SLOT, 1).unwrap_err(),
            audit_arena::ArenaError::OutOfMemory
        );
        assert_eq!(audit_arena::slot_layout(), layout);
    })
    .join()
    .expect("fresh-thread cap test panicked");
}
