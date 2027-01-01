//! M252 `content-info` feature integration tests: JS-parity `content` /
//! `counter-*` cascade validation, ContentInfo rows and counter-stack
//! resolution through `KernelSession` and the cfg-gated `air_style_content_*`
//! ABI exports, plus fail-closed / atomicity edges.

#![cfg(feature = "content-info")]

use audit_style_kernel::content::{
    decode_content_table, ContentKind, CONTENT_KIND_ABSENT, CONTENT_KIND_NONE,
    CONTENT_KIND_NORMAL, CONTENT_KIND_STRING, CONTENT_KIND_UNSUPPORTED,
};
use audit_style_kernel::core_embed::{self, ABI_FUNCTION_EXPORTS};
use audit_style_kernel::{abi, KernelSession, STATUS_OK};
use std::collections::BTreeSet;

const TAG_LIST: u8 = 1;
const TAG_COMPLEX: u8 = 2;
const TAG_COMPOUND: u8 = 3;
const TAG_CLASS: u8 = 7;
const KIND_DOCUMENT: u8 = 2;
const KIND_ELEMENT: u8 = 0;
const KIND_PSEUDO: u8 = 4;

fn enc_str(out: &mut Vec<u8>, s: &str) {
    let units: Vec<u16> = s.encode_utf16().collect();
    out.extend_from_slice(&(units.len() as u32).to_le_bytes());
    for u in units {
        out.extend_from_slice(&u.to_le_bytes());
    }
}

fn enc_spec(out: &mut Vec<u8>, spec: [u32; 3]) {
    for v in spec {
        out.extend_from_slice(&v.to_le_bytes());
    }
}

fn push_decls(out: &mut Vec<u8>, decls: &[(&str, &str)]) {
    out.extend_from_slice(&(decls.len() as u32).to_le_bytes());
    for (prop, value) in decls {
        enc_str(out, prop);
        enc_str(out, value);
        out.push(0);
    }
}

/// Minimal APR1 rule `.class { decls }`.
fn class_rule(class: &str, decls: &[(&str, &str)], order: f64) -> Vec<u8> {
    let mut w = Vec::new();
    w.push(TAG_LIST);
    enc_spec(&mut w, [0, 1, 0]);
    enc_str(&mut w, &format!(".{class}"));
    w.extend_from_slice(&1u32.to_le_bytes());
    w.push(TAG_COMPLEX);
    enc_spec(&mut w, [0, 1, 0]);
    w.push(0);
    w.extend_from_slice(&1u32.to_le_bytes());
    w.push(TAG_COMPOUND);
    enc_spec(&mut w, [0, 1, 0]);
    w.push(0);
    w.extend_from_slice(&1u32.to_le_bytes());
    w.push(TAG_CLASS);
    enc_spec(&mut w, [0, 1, 0]);
    enc_str(&mut w, class);
    w.extend_from_slice(&0u32.to_le_bytes());
    push_decls(&mut w, decls);
    w.push(0); // media null
    enc_spec(&mut w, [0, 1, 0]);
    w.extend_from_slice(&order.to_le_bytes());
    w.push(0);
    w.push(0);
    w.push(0);
    w
}

/// Minimal APR1 pseudo-element rule `.class::pseudo { decls }`.
fn pseudo_class_rule(
    class: &str,
    pseudo: &str,
    decls: &[(&str, &str)],
    order: f64,
) -> Vec<u8> {
    let mut w = Vec::new();
    w.push(TAG_LIST);
    enc_spec(&mut w, [0, 1, 1]);
    enc_str(&mut w, &format!(".{class}{pseudo}"));
    w.extend_from_slice(&1u32.to_le_bytes());
    w.push(TAG_COMPLEX);
    enc_spec(&mut w, [0, 1, 1]);
    w.push(1);
    enc_str(&mut w, pseudo);
    w.extend_from_slice(&1u32.to_le_bytes());
    w.push(TAG_COMPOUND);
    enc_spec(&mut w, [0, 1, 1]);
    w.push(1);
    enc_str(&mut w, pseudo);
    w.extend_from_slice(&1u32.to_le_bytes());
    w.push(TAG_CLASS);
    enc_spec(&mut w, [0, 1, 0]);
    enc_str(&mut w, class);
    w.extend_from_slice(&0u32.to_le_bytes());
    push_decls(&mut w, decls);
    w.push(0); // media null
    enc_spec(&mut w, [0, 1, 1]);
    w.extend_from_slice(&order.to_le_bytes());
    w.push(0);
    w.push(0);
    w.push(0);
    w
}

fn table(rules: &[Vec<u8>]) -> Vec<u8> {
    let mut w = Vec::new();
    w.extend_from_slice(b"APR1");
    w.extend_from_slice(&1u32.to_le_bytes());
    w.extend_from_slice(&0u32.to_le_bytes());
    w.extend_from_slice(&(rules.len() as u32).to_le_bytes());
    for rule in rules {
        w.extend_from_slice(rule);
    }
    w
}

struct TestNode<'a> {
    parent: i32,
    kind: u8,
    tag: &'a str,
    class: &'a str,
    pseudo: Option<&'a str>,
}

fn element<'a>(parent: i32, tag: &'a str, class: &'a str) -> TestNode<'a> {
    TestNode { parent, kind: KIND_ELEMENT, tag, class, pseudo: None }
}

fn pseudo<'a>(parent: i32, name: &'a str) -> TestNode<'a> {
    TestNode { parent, kind: KIND_PSEUDO, tag: "", class: "", pseudo: Some(name) }
}

fn document() -> TestNode<'static> {
    TestNode { parent: -1, kind: KIND_DOCUMENT, tag: "#DOCUMENT", class: "", pseudo: None }
}

fn encode_tree(nodes: &[TestNode<'_>]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"AST1");
    out.extend_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&(nodes.len() as u32).to_le_bytes());
    out.extend_from_slice(&1000.0f64.to_le_bytes());
    out.extend_from_slice(&800.0f64.to_le_bytes());
    out.extend_from_slice(&16.0f64.to_le_bytes());
    out.extend_from_slice(&1u32.to_le_bytes()); // TREE_FLAG_UA_DEFAULTS
    for node in nodes {
        out.extend_from_slice(&node.parent.to_le_bytes());
        out.push(node.kind);
        out.extend_from_slice(&0u32.to_le_bytes()); // flags
        out.extend_from_slice(&0u32.to_le_bytes()); // pseudo_bits
        enc_str(&mut out, node.tag);
        enc_str(&mut out, "");
        enc_str(&mut out, node.class);
        out.extend_from_slice(&0u32.to_le_bytes()); // attrs
        out.extend_from_slice(&0u32.to_le_bytes()); // inline
        if let Some(name) = node.pseudo {
            enc_str(&mut out, name);
        }
    }
    out
}

fn resolve_session(rules: &[Vec<u8>], nodes: &[TestNode<'_>]) -> KernelSession {
    let mut session = KernelSession::default();
    assert_eq!(session.register_rules(&table(rules)), Ok(()));
    assert_eq!(session.set_tree(&encode_tree(nodes)), Ok(()));
    assert_eq!(session.resolve(), STATUS_OK);
    session
}

fn content_rows(session: &KernelSession) -> Vec<audit_style_kernel::content::DecodedContentRow> {
    decode_content_table(session.content_bytes())
        .expect("decode SCT1")
        .rows
}

#[test]
fn export_surface_counts_per_feature_combination() {
    let expected_len = 15
        + if cfg!(feature = "content-info") { 3 } else { 0 }
        + if cfg!(feature = "abi-v3") { 2 } else { 0 }
        + if cfg!(feature = "selector-parse") { 8 } else { 0 }
        + if cfg!(feature = "selector-query") { 5 } else { 0 }
        + if cfg!(feature = "values-parse") { 11 } else { 0 }
        + if cfg!(feature = "inline-parse") { 11 } else { 0 }
        + if cfg!(feature = "clip-geometry-box") { 2 } else { 0 }
        + if cfg!(feature = "values-parse-ext") { 33 } else { 0 }
        + if cfg!(feature = "inline-parse-ext") { 3 } else { 0 }
        + if cfg!(feature = "computed-extras") { 8 } else { 0 }
        + if cfg!(feature = "svg-paint") { 3 } else { 0 };
    assert_eq!(ABI_FUNCTION_EXPORTS.len(), expected_len);
    let unique: BTreeSet<&str> = ABI_FUNCTION_EXPORTS.iter().copied().collect();
    assert_eq!(unique.len(), ABI_FUNCTION_EXPORTS.len());
    assert_eq!(unique.len(), expected_len);
    assert!(ABI_FUNCTION_EXPORTS.contains(&"air_style_content_count"));
    assert!(ABI_FUNCTION_EXPORTS.contains(&"air_style_content_ptr"));
    assert!(ABI_FUNCTION_EXPORTS.contains(&"air_style_content_len"));
    for (name, enabled) in [
        ("air_style_publish_segments", cfg!(feature = "abi-v3")),
        ("air_style_selector_parse", cfg!(feature = "selector-parse")),
        ("air_style_selector_query", cfg!(feature = "selector-query")),
        ("air_style_value_parse_color", cfg!(feature = "values-parse")),
        ("air_style_inline_parse_css_text", cfg!(feature = "inline-parse")),
        ("air_style_clip_refbox_map_ptr", cfg!(feature = "clip-geometry-box")),
        ("air_style_value_parse_shadow_list", cfg!(feature = "values-parse-ext")),
        ("air_style_inline_serialize_entries", cfg!(feature = "inline-parse-ext")),
        ("air_style_extras_count", cfg!(feature = "computed-extras")),
        ("air_style_svg_paint_ptr", cfg!(feature = "svg-paint")),
    ] {
        assert_eq!(ABI_FUNCTION_EXPORTS.contains(&name), enabled, "{name}");
    }
    assert_eq!(core_embed::abi_version(), 1);
    core_embed::init();
}

#[test]
fn sibling_increment_and_reset_resolve_counter_text() {
    let rules = vec![
        class_rule("list", &[("counter-reset", "rank")], 0.0),
        class_rule("item", &[("counter-increment", "rank")], 1.0),
        pseudo_class_rule("item", "::before", &[("content", "counter(rank)")], 2.0),
    ];
    let nodes = [
        document(),
        element(0, "UL", "list"),
        element(1, "LI", "item"),
        element(1, "LI", "item"),
        element(1, "LI", "item"),
        pseudo(2, "::before"),
        pseudo(3, "::before"),
        pseudo(4, "::before"),
    ];
    let session = resolve_session(&rules, &nodes);
    let rows = content_rows(&session);
    assert_eq!(rows.len(), nodes.len());
    for idx in 0..5 {
        assert_eq!(rows[idx].kind, CONTENT_KIND_ABSENT, "row {idx}");
    }
    for (offset, expected) in ["1", "2", "3"].iter().enumerate() {
        let row = &rows[5 + offset];
        assert_eq!(row.kind, CONTENT_KIND_STRING);
        assert_eq!(row.raw, "counter(rank)");
        assert_eq!(row.text, *expected);
        assert!(row.unsupported.is_empty());
    }
}

#[test]
fn reset_value_styles_and_mixed_strings_match_js_semantics() {
    let rules = vec![
        class_rule("list", &[("counter-reset", "rank 5")], 0.0),
        class_rule("item", &[("counter-increment", "rank")], 1.0),
        pseudo_class_rule(
            "item",
            "::before",
            &[("content", "\"[\" counter(rank, decimal-leading-zero) \"]\"")],
            2.0,
        ),
    ];
    let nodes = [
        document(),
        element(0, "UL", "list"),
        element(1, "LI", "item"),
        element(1, "LI", "item"),
        pseudo(2, "::before"),
        pseudo(3, "::before"),
    ];
    let rows = content_rows(&resolve_session(&rules, &nodes));
    assert_eq!(rows[4].text, "[06]");
    assert_eq!(rows[5].text, "[07]");

    // counter-set + negative increments apply in tree order.
    let rules = vec![
        class_rule("list", &[("counter-reset", "rank"), ("counter-set", "rank 10")], 0.0),
        class_rule("item", &[("counter-increment", "rank -3")], 1.0),
        pseudo_class_rule("item", "::before", &[("content", "counter(rank)")], 2.0),
    ];
    let rows = content_rows(&resolve_session(&rules, &nodes));
    assert_eq!(rows[4].text, "7");
    assert_eq!(rows[5].text, "4");
}

#[test]
fn nested_lists_use_counters_instances() {
    let rules = vec![
        class_rule("list", &[("counter-reset", "item")], 0.0),
        class_rule("item", &[("counter-increment", "item")], 1.0),
        pseudo_class_rule("item", "::before", &[("content", "counters(item, \".\")")], 2.0),
    ];
    let nodes = [
        document(),
        element(0, "UL", "list"),      // 1 outer list
        element(1, "LI", "item"),      // 2 outer item
        element(1, "UL", "list"),      // 3 inner list
        element(3, "LI", "item"),      // 4 inner item
        element(3, "LI", "item"),      // 5 inner item
        pseudo(2, "::before"),         // 6
        pseudo(4, "::before"),         // 7
        pseudo(5, "::before"),         // 8
    ];
    let rows = content_rows(&resolve_session(&rules, &nodes));
    assert_eq!(rows[6].text, "1");
    assert_eq!(rows[7].text, "1.1");
    assert_eq!(rows[8].text, "1.2");
    assert_eq!(rows[7].kind, CONTENT_KIND_STRING);
    assert_eq!(rows[7].raw, "counters(item, \".\")");
}

#[test]
fn pseudo_ops_of_previous_siblings_apply_but_origin_pseudo_ops_are_skipped() {
    // Mirrors JS `_resolveCounterText`: visited elements apply their element
    // ops and (except the origin) their same-name pseudo ops.
    let rules = vec![
        class_rule("list", &[("counter-reset", "x")], 0.0),
        pseudo_class_rule("item", "::after", &[("counter-increment", "x")], 1.0),
        pseudo_class_rule("item", "::after", &[("content", "counter(x)")], 2.0),
    ];
    let nodes = [
        document(),
        element(0, "UL", "list"),
        element(1, "LI", "item"),
        element(1, "LI", "item"),
        element(1, "LI", "item"),
        pseudo(2, "::after"),
        pseudo(3, "::after"),
        pseudo(4, "::after"),
    ];
    let rows = content_rows(&resolve_session(&rules, &nodes));
    assert_eq!(rows[5].text, "0");
    assert_eq!(rows[6].text, "1");
    assert_eq!(rows[7].text, "2");
}

#[test]
fn content_keywords_inherit_unsupported_and_fail_closed_forms() {
    let rules = vec![
        class_rule("parent", &[("content", "\"PARENT\"")], 0.0),
        pseudo_class_rule("parent", "::before", &[("content", "inherit")], 1.0),
        pseudo_class_rule("none", "::before", &[("content", "none")], 2.0),
        pseudo_class_rule("normal", "::before", &[("content", "normal")], 3.0),
        pseudo_class_rule("empty", "::before", &[("content", "\"\"")], 4.0),
        pseudo_class_rule("attr", "::before", &[("content", "attr(data-label)")], 5.0),
        pseudo_class_rule(
            "mixed",
            "::before",
            &[("content", "\"x\" attr(data-y) counter(item)")],
            6.0,
        ),
        pseudo_class_rule("missing", "::before", &[("content", "counter(absent)")], 7.0),
        pseudo_class_rule("init", "::before", &[("content", "\"x\"")], 8.0),
        pseudo_class_rule("init", "::before", &[("content", "initial")], 9.0),
        pseudo_class_rule("unset", "::before", &[("content", "\"x\"")], 10.0),
        pseudo_class_rule("unset", "::before", &[("content", "unset")], 11.0),
        pseudo_class_rule("escape", "::before", &[("content", "\"\\2022 LOCKED\"")], 12.0),
        // Invalid content declarations are dropped (JS parity): the earlier
        // valid declaration wins.
        pseudo_class_rule("bad", "::before", &[("content", "\"good\"")], 13.0),
        pseudo_class_rule("bad", "::before", &[("content", "banana")], 14.0),
    ];
    let nodes = [
        document(),
        element(0, "DIV", "parent"),
        element(0, "DIV", "none"),
        element(0, "DIV", "normal"),
        element(0, "DIV", "empty"),
        element(0, "DIV", "attr"),
        element(0, "DIV", "mixed"),
        element(0, "DIV", "missing"),
        element(0, "DIV", "init"),
        element(0, "DIV", "unset"),
        element(0, "DIV", "escape"),
        element(0, "DIV", "bad"),
        pseudo(1, "::before"),
        pseudo(2, "::before"),
        pseudo(3, "::before"),
        pseudo(4, "::before"),
        pseudo(5, "::before"),
        pseudo(6, "::before"),
        pseudo(7, "::before"),
        pseudo(8, "::before"),
        pseudo(9, "::before"),
        pseudo(10, "::before"),
        pseudo(11, "::before"),
    ];
    let rows = content_rows(&resolve_session(&rules, &nodes));
    assert_eq!(rows[1].kind, CONTENT_KIND_STRING, "element row carries parse-only contentInfo");
    assert_eq!(rows[1].text, "PARENT");
    assert_eq!(rows[12].kind, CONTENT_KIND_STRING);
    assert_eq!(rows[12].text, "PARENT");
    assert_eq!(rows[12].raw, "\"PARENT\"", "content: inherit resolves to the parent's effective value");
    assert_eq!(rows[13].kind, CONTENT_KIND_NONE);
    assert_eq!(rows[14].kind, CONTENT_KIND_NORMAL);
    assert_eq!(rows[15].kind, CONTENT_KIND_STRING);
    assert_eq!(rows[15].raw, "\"\"");
    assert_eq!(rows[15].text, "");
    assert_eq!(rows[16].kind, CONTENT_KIND_UNSUPPORTED);
    assert_eq!(rows[16].unsupported, vec!["attr"]);
    assert_eq!(rows[17].kind, CONTENT_KIND_UNSUPPORTED);
    assert_eq!(rows[17].unsupported, vec!["attr", "counter"]);
    assert_eq!(rows[18].kind, CONTENT_KIND_UNSUPPORTED);
    assert_eq!(rows[18].unsupported, vec!["counter"]);
    assert_eq!(rows[18].text, "");
    assert_eq!(rows[19].kind, CONTENT_KIND_ABSENT, "content: initial -> absent");
    assert_eq!(rows[20].kind, CONTENT_KIND_ABSENT, "content: unset -> absent");
    assert_eq!(rows[21].kind, CONTENT_KIND_STRING);
    assert_eq!(rows[21].text, "\u{2022}LOCKED");
    assert_eq!(rows[22].kind, CONTENT_KIND_STRING);
    assert_eq!(rows[22].text, "good");
}

#[test]
fn invalid_counter_lists_are_dropped_fail_closed() {
    let rules = vec![
        // Invalid counter-reset is dropped, so the counter stays out of scope.
        class_rule("list", &[("counter-reset", "123bad")], 0.0),
        class_rule("item", &[("counter-increment", "rank")], 1.0),
        pseudo_class_rule("item", "::before", &[("content", "counter(rank)")], 2.0),
    ];
    let nodes = [
        document(),
        element(0, "UL", "list"),
        element(1, "LI", "item"),
        pseudo(2, "::before"),
    ];
    let rows = content_rows(&resolve_session(&rules, &nodes));
    // JS `applyOps` creates an empty-stack increment instance at def[0]=1
    // before adding the increment value, so an increment without a reset
    // yields 2 (verified against JS `getPseudoContent`).
    assert_eq!(rows[3].kind, CONTENT_KIND_STRING);
    assert_eq!(rows[3].text, "2");

    // Counter name with an explicit reset on the same element works.
    let rules = vec![
        class_rule("item", &[("counter-reset", "rank 4")], 0.0),
        class_rule("item", &[("counter-increment", "rank")], 1.0),
        pseudo_class_rule("item", "::before", &[("content", "counter(rank)")], 2.0),
    ];
    let rows = content_rows(&resolve_session(&rules, &nodes));
    assert_eq!(rows[3].kind, CONTENT_KIND_STRING);
    assert_eq!(rows[3].text, "5");
}

#[test]
fn abi_content_exports_fail_closed_and_are_atomic() {
    let rules = vec![
        class_rule("item", &[("counter-reset", "rank 2")], 0.0),
        class_rule("item", &[("counter-increment", "rank")], 1.0),
        pseudo_class_rule("item", "::before", &[("content", "counter(rank)")], 2.0),
    ];
    let nodes = [
        document(),
        element(0, "DIV", "item"),
        pseudo(1, "::before"),
    ];
    let rules_bytes = table(&rules);
    let tree_bytes = encode_tree(&nodes);

    // Bad handles report zeros everywhere.
    assert_eq!(abi::air_style_content_count(0), 0);
    assert_eq!(abi::air_style_content_len(0), 0);
    assert_eq!(abi::air_style_content_ptr(0), 0);
    assert_eq!(abi::air_style_content_count(999), 0);

    let handle = core_embed::session_new();
    assert_ne!(handle, 0);
    assert_eq!(abi::air_style_content_count(handle), 0, "before resolve");
    assert_eq!(abi::air_style_content_len(handle), 0);
    assert_eq!(abi::air_style_content_ptr(handle), 0);
    assert_eq!(core_embed::register_rules(handle, &rules_bytes), STATUS_OK);
    assert_eq!(core_embed::set_tree(handle, &tree_bytes), STATUS_OK);
    assert_eq!(abi::air_style_content_count(handle), 0, "before resolve");
    assert_eq!(core_embed::resolve(handle), STATUS_OK);

    assert_eq!(abi::air_style_content_count(handle), 3);
    let len = abi::air_style_content_len(handle);
    let ptr = abi::air_style_content_ptr(handle);
    assert_ne!(ptr, 0);
    let bytes = core_embed::content_bytes(handle).expect("content bytes");
    assert_eq!(bytes.len() as u32, len);
    assert_eq!(&bytes[0..4], b"SCT1");
    let decoded = decode_content_table(&bytes).expect("decode SCT1");
    assert_eq!(decoded.rows.len(), 3);
    assert_eq!(decoded.rows[1].kind, CONTENT_KIND_ABSENT, "element has no content declaration");
    assert_eq!(decoded.rows[2].kind, CONTENT_KIND_STRING);
    assert_eq!(decoded.rows[2].text, "3");

    // A failed mutation leaves the resolved content bytes untouched (atomic).
    let mut bad_tree = tree_bytes.clone();
    bad_tree[0] = b'X';
    assert_eq!(core_embed::set_tree(handle, &bad_tree), 101);
    assert_eq!(abi::air_style_content_count(handle), 3);
    assert_eq!(abi::air_style_content_len(handle), len);
    assert_eq!(core_embed::content_bytes(handle).as_deref(), Some(bytes.as_slice()));

    // A new successful resolve replaces the content table.
    let nodes2 = [document(), element(0, "DIV", "item"), pseudo(1, "::before"), pseudo(1, "::after")];
    let rules2 = vec![
        class_rule("item", &[("counter-reset", "rank 9")], 0.0),
        pseudo_class_rule("item", "::before", &[("content", "counter(rank)")], 1.0),
    ];
    assert_eq!(core_embed::register_rules(handle, &table(&rules2)), STATUS_OK);
    assert_eq!(core_embed::set_tree(handle, &encode_tree(&nodes2)), STATUS_OK);
    assert_eq!(core_embed::resolve(handle), STATUS_OK);
    assert_eq!(abi::air_style_content_count(handle), 4);
    let decoded = decode_content_table(&core_embed::content_bytes(handle).unwrap()).unwrap();
    assert_eq!(decoded.rows[2].kind, CONTENT_KIND_STRING);
    assert_eq!(decoded.rows[2].text, "9");
    assert_eq!(decoded.rows[3].kind, CONTENT_KIND_ABSENT, "unmatched ::after stays absent");

    assert!(core_embed::session_free(handle));
    assert_eq!(abi::air_style_content_count(handle), 0);
    assert_eq!(abi::air_style_content_len(handle), 0);
    assert_eq!(abi::air_style_content_ptr(handle), 0);

    // Zero-node tree still produces a valid 24-byte SCT1 header.
    let empty_handle = core_embed::session_new();
    let empty_tree = encode_tree(&[]);
    assert_eq!(core_embed::register_rules(empty_handle, &table(&[])), STATUS_OK);
    assert_eq!(core_embed::set_tree(empty_handle, &empty_tree), STATUS_OK);
    assert_eq!(core_embed::resolve(empty_handle), STATUS_OK);
    assert_eq!(abi::air_style_content_count(empty_handle), 0);
    assert_eq!(abi::air_style_content_len(empty_handle), 24);
    assert_ne!(abi::air_style_content_ptr(empty_handle), 0);
    let decoded = decode_content_table(&core_embed::content_bytes(empty_handle).unwrap()).unwrap();
    assert_eq!(decoded.rows.len(), 0);
    assert!(core_embed::session_free(empty_handle));
}

#[test]
fn errored_rows_fail_closed_in_content_rows() {
    let rules = vec![pseudo_class_rule(
        "env-origin",
        "::before",
        &[("content", "\"x\""), ("padding-left", "env(no-such-var)")],
        0.0,
    )];
    let nodes = [document(), element(0, "DIV", "env-origin"), pseudo(1, "::before")];
    let session = resolve_session(&rules, &nodes);
    assert_eq!(session.errors()[2], 2, "unresolvable env() fails closed with error 2");
    let rows = content_rows(&session);
    assert_eq!(rows[2].kind, CONTENT_KIND_ABSENT, "errored row content stays absent");
}

#[test]
fn content_kind_codes_are_stable() {
    assert_eq!(ContentKind::String.code(), CONTENT_KIND_STRING);
    assert_eq!(ContentKind::None.code(), CONTENT_KIND_NONE);
    assert_eq!(ContentKind::Normal.code(), CONTENT_KIND_NORMAL);
    assert_eq!(ContentKind::Unsupported.code(), CONTENT_KIND_UNSUPPORTED);
    assert_eq!(ContentKind::String.as_str(), "string");
    assert_eq!(ContentKind::Unsupported.as_str(), "unsupported");
}
