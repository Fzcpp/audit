//! M514/M519 `clip-geometry-box` feature integration tests: CSS `clip-path`
//! `<geometry-box>` keyword parsing (`parse_clip_path_with_box`), cascade
//! acceptance of geometry-box declarations, UST1 clipShapes row emission, the
//! thread-local `[nodeIndex, code, ...]` refbox map, the `core_embed` export
//! surface registration, and the raw `air_style_clip_*` ABI probe exports.

#![cfg(feature = "clip-geometry-box")]

use audit_style_kernel::abi;
use audit_style_kernel::clip_geometry_box::{
    parse_box_kind, refbox_map_snapshot, CLIP_REFBOX_CODE_BORDER_BOX, CLIP_REFBOX_CODE_CONTENT_BOX,
    CLIP_REFBOX_CODE_FILL_BOX, CLIP_REFBOX_CODE_NONE, CLIP_REFBOX_CODE_PADDING_BOX,
    CLIP_REFBOX_CODE_STROKE_BOX,
};
use audit_style_kernel::core_embed::ABI_FUNCTION_EXPORTS;
use audit_style_kernel::ust1::decode_side_tables_ust1;
use audit_style_kernel::values::{
    clip_geometry_box_code, parse_clip_path, parse_clip_path_with_box, ClipShape, LenUnit,
    CLIP_GEOMETRY_BOX_KEYWORDS,
};
use audit_style_kernel::contract::W_CLIP_SHAPE_REF;
use audit_style_kernel::{KernelSession, STATUS_OK};

fn decode_clip_shapes(bytes: &[u8]) -> Vec<audit_ust1::ClipShapeRow> {
    let doc = decode_side_tables_ust1(bytes).expect("decode UST1 side tables");
    doc.tables.clip_shapes
}

const TAG_LIST: u8 = 1;
const TAG_COMPLEX: u8 = 2;
const TAG_COMPOUND: u8 = 3;
const TAG_CLASS: u8 = 7;
const KIND_DOCUMENT: u8 = 2;
const KIND_ELEMENT: u8 = 0;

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
    w.extend_from_slice(&(decls.len() as u32).to_le_bytes());
    for (prop, value) in decls {
        enc_str(&mut w, prop);
        enc_str(&mut w, value);
        w.push(0);
    }
    w.push(0); // media null
    enc_spec(&mut w, [0, 1, 0]);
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
    for r in rules {
        w.extend_from_slice(r);
    }
    w
}

fn encode_tree(classes: &[&str]) -> Vec<u8> {
    let mut out = Vec::new();
    let node_count = classes.len() + 1;
    out.extend_from_slice(b"AST1");
    out.extend_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&(node_count as u32).to_le_bytes());
    out.extend_from_slice(&1000.0f64.to_le_bytes());
    out.extend_from_slice(&800.0f64.to_le_bytes());
    out.extend_from_slice(&16.0f64.to_le_bytes());
    out.extend_from_slice(&1u32.to_le_bytes()); // TREE_FLAG_UA_DEFAULTS
    // document root
    out.extend_from_slice(&(-1i32).to_le_bytes());
    out.push(KIND_DOCUMENT);
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    enc_str(&mut out, "#DOCUMENT");
    enc_str(&mut out, "");
    enc_str(&mut out, "");
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    for class in classes {
        out.extend_from_slice(&0i32.to_le_bytes());
        out.push(KIND_ELEMENT);
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        enc_str(&mut out, "DIV");
        enc_str(&mut out, "");
        enc_str(&mut out, class);
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
    }
    out
}

fn resolve(rules: &[Vec<u8>], classes: &[&str]) -> KernelSession {
    let mut session = KernelSession::default();
    assert_eq!(session.register_rules(&table(rules)), Ok(()));
    assert_eq!(session.set_tree(&encode_tree(classes)), Ok(()));
    assert_eq!(session.resolve(), STATUS_OK);
    session
}

// ---------------------------------------------------------------------------
// 1. parse_clip_path_with_box grammar
// ---------------------------------------------------------------------------

#[test]
fn parse_clip_path_with_box_accepts_all_seven_geometry_boxes_in_all_positions() {
    assert_eq!(CLIP_GEOMETRY_BOX_KEYWORDS.len(), 7);
    let expected = [
        ("border-box", CLIP_REFBOX_CODE_BORDER_BOX),
        ("padding-box", CLIP_REFBOX_CODE_PADDING_BOX),
        ("content-box", CLIP_REFBOX_CODE_CONTENT_BOX),
        ("margin-box", CLIP_REFBOX_CODE_BORDER_BOX),
        ("fill-box", CLIP_REFBOX_CODE_FILL_BOX),
        ("stroke-box", CLIP_REFBOX_CODE_STROKE_BOX),
        ("view-box", CLIP_REFBOX_CODE_BORDER_BOX),
    ];
    for (keyword, code) in expected {
        assert_eq!(clip_geometry_box_code(keyword), Some(code), "{keyword} code");

        let (shape, got) = parse_clip_path_with_box(&format!("{keyword} inset(0)")).expect("prefix");
        assert_eq!(got, code, "{keyword} prefix code");
        assert!(matches!(shape, ClipShape::Inset { .. }), "{keyword} prefix shape");

        let (shape, got) = parse_clip_path_with_box(&format!("inset(0) {keyword}")).expect("suffix");
        assert_eq!(got, code, "{keyword} suffix code");
        assert!(matches!(shape, ClipShape::Inset { .. }), "{keyword} suffix shape");

        let (shape, got) = parse_clip_path_with_box(keyword).expect("bare");
        assert_eq!(got, code, "{keyword} bare code");
        match shape {
            ClipShape::Inset { top, right, bottom, left, round_horizontal, round_vertical } => {
                assert_eq!(top.value, 0.0);
                assert_eq!(right.value, 0.0);
                assert_eq!(bottom.value, 0.0);
                assert_eq!(left.value, 0.0);
                assert_eq!(top.unit, LenUnit::Px);
                assert!(round_horizontal.is_none());
                assert!(round_vertical.is_none());
            }
            other => panic!("bare {keyword} must parse as inset(0), got {other:?}"),
        }
    }
}

#[test]
fn parse_clip_path_with_box_shape_forms_and_case_insensitivity() {
    // Prefix/suffix on every basic shape kind.
    let (shape, code) = parse_clip_path_with_box("padding-box polygon(0 0, 100% 0, 0 100%)").unwrap();
    assert_eq!(code, CLIP_REFBOX_CODE_PADDING_BOX);
    assert!(matches!(shape, ClipShape::Polygon { points, .. } if points.len() == 3));

    let (shape, code) = parse_clip_path_with_box("inset(2px 4px) content-box").unwrap();
    assert_eq!(code, CLIP_REFBOX_CODE_CONTENT_BOX);
    assert!(matches!(shape, ClipShape::Inset { .. }));

    let (shape, code) = parse_clip_path_with_box("content-box circle(40% at 50% 50%)").unwrap();
    assert_eq!(code, CLIP_REFBOX_CODE_CONTENT_BOX);
    assert!(matches!(shape, ClipShape::Circle { .. }));

    let (shape, code) = parse_clip_path_with_box("fill-box ellipse(50% 25% at 75% center)").unwrap();
    assert_eq!(code, CLIP_REFBOX_CODE_FILL_BOX);
    assert!(matches!(shape, ClipShape::Ellipse { .. }));

    // Case-insensitive keyword and shape.
    let (_, code) = parse_clip_path_with_box("PADDING-BOX INSET(0)").unwrap();
    assert_eq!(code, CLIP_REFBOX_CODE_PADDING_BOX);
    let (_, code) = parse_clip_path_with_box("Inset(0) Content-Box").unwrap();
    assert_eq!(code, CLIP_REFBOX_CODE_CONTENT_BOX);
    // Leading/trailing whitespace.
    let (_, code) = parse_clip_path_with_box("  padding-box   inset(0)  ").unwrap();
    assert_eq!(code, CLIP_REFBOX_CODE_PADDING_BOX);
}

#[test]
fn parse_clip_path_with_box_plain_shapes_keep_historical_result_and_code_zero() {
    for text in [
        "inset(2px)",
        "inset(10px 5% 20px 0 round 8px 12px / 4px)",
        "polygon(0 0, 100% 0, 100% 50%, 0 100%)",
        "circle(40% at 25% 75%)",
        "ellipse(50% 25% at 75% center)",
    ] {
        let (shape, code) = parse_clip_path_with_box(text).expect(text);
        assert_eq!(code, CLIP_REFBOX_CODE_NONE, "{text} must not report a geometry box");
        assert_eq!(Some(shape), parse_clip_path(text), "{text} shape must equal feature-off parse");
    }
}

#[test]
fn parse_clip_path_with_box_rejects_invalid_and_unknown_boxes_without_panicking() {
    for text in [
        "",
        "   ",
        "none",
        "url(#c)",
        "path('M0 0')",
        "foo-box inset(0)",
        "inset(0) foo-box",
        "padding-box inset(0) content-box",
        "padding-box border-box",
        "inset(0) bogus",
        "bogus inset(0)",
        "padding-box(0)",
        "polygon(0 0)",
        "inset()",
        "circle(40% 50%)",
        "padding-box inset(0, 1)",
    ] {
        let result = parse_clip_path_with_box(text);
        assert!(result.is_none(), "{text:?} must fail closed, got {result:?}");
    }
}

#[test]
fn parse_box_kind_probe_maps_explicit_boxes_plain_shapes_and_errors() {
    assert_eq!(parse_box_kind("padding-box inset(0)"), 2);
    assert_eq!(parse_box_kind("inset(0) padding-box"), 2);
    assert_eq!(parse_box_kind("padding-box"), 2);
    assert_eq!(parse_box_kind("content-box circle(40%)"), 3);
    assert_eq!(parse_box_kind("border-box inset(0)"), 1);
    assert_eq!(parse_box_kind("margin-box inset(0)"), 1);
    assert_eq!(parse_box_kind("fill-box inset(0)"), 4);
    assert_eq!(parse_box_kind("stroke-box inset(0)"), 5);
    assert_eq!(parse_box_kind("view-box inset(0)"), 1);
    assert_eq!(parse_box_kind("inset(2px)"), 0);
    assert_eq!(parse_box_kind("polygon(0 0, 100% 0, 0 100%)"), 0);
    assert_eq!(parse_box_kind("foo-box inset(0)"), -1);
    assert_eq!(parse_box_kind("none"), -1);
    assert_eq!(parse_box_kind(""), -1);
}

// ---------------------------------------------------------------------------
// 2. Cascade + UST1 clipShapes rows + refbox map
// ---------------------------------------------------------------------------

#[test]
fn cascade_emits_clip_shapes_rows_and_refbox_map_for_geometry_boxes() {
    let rules = [
        class_rule("pb", &[("width", "100px"), ("height", "60px"), ("clip-path", "padding-box inset(0)")], 0.0),
        class_rule("suffix", &[("clip-path", "inset(0) padding-box")], 1.0),
        class_rule("bare", &[("clip-path", "padding-box")], 2.0),
        class_rule("cb", &[("clip-path", "content-box circle(40%)")], 3.0),
        class_rule("bb", &[("clip-path", "border-box inset(0)")], 4.0),
        class_rule("plain", &[("clip-path", "inset(2px)")], 5.0),
        class_rule("bad", &[("clip-path", "foo-box inset(0)")], 6.0),
    ];
    let classes = ["pb", "suffix", "bare", "cb", "bb", "plain", "bad"];
    let session = resolve(&rules, &classes);
    let records = session.records();
    assert_eq!(records.len(), 8);
    assert_eq!(session.errors(), &[0u32; 8]);

    // Valid geometry-box clips and plain clip emit a clipShapes ref; unknown box drops.
    assert_ne!(records[1][W_CLIP_SHAPE_REF], 0, "padding-box inset(0) emits clip row");
    assert_ne!(records[2][W_CLIP_SHAPE_REF], 0, "suffix form emits clip row");
    assert_ne!(records[3][W_CLIP_SHAPE_REF], 0, "bare keyword emits clip row");
    assert_ne!(records[4][W_CLIP_SHAPE_REF], 0, "content-box circle emits clip row");
    assert_ne!(records[5][W_CLIP_SHAPE_REF], 0, "border-box inset(0) emits clip row");
    assert_ne!(records[6][W_CLIP_SHAPE_REF], 0, "plain inset emits clip row");
    assert_eq!(records[7][W_CLIP_SHAPE_REF], 0, "unknown foo-box must drop the declaration");

    // padding-box inset(0), suffix, bare and border-box inset(0) are the same
    // canonical row; content-box circle is its own row; plain inset(2px) is another.
    let pb_row = records[1][W_CLIP_SHAPE_REF];
    assert_eq!(records[2][W_CLIP_SHAPE_REF], pb_row);
    assert_eq!(records[3][W_CLIP_SHAPE_REF], pb_row);
    assert_eq!(records[5][W_CLIP_SHAPE_REF], pb_row);
    assert_ne!(records[4][W_CLIP_SHAPE_REF], pb_row);
    assert_ne!(records[6][W_CLIP_SHAPE_REF], pb_row);

    // UST1 clipShapes table decodes canonically with frozen row fields.
    let side_bytes = session.side_bytes_le();
    let clip_rows = decode_clip_shapes(&side_bytes);
    assert_eq!(clip_rows.len(), 3, "three interned clipShapes rows");
    let pb = &clip_rows[(pb_row - 1) as usize];
    assert_eq!(pb.kind, 2, "inset kind");
    assert_eq!(pb.inset_top.value, 0.0);
    assert_eq!(pb.inset_top.unit, 1, "px unit");
    assert!(pb.ref_box_w > 0.0 && pb.ref_box_h > 0.0, "stored refBox stays the viewport fallback");
    let circle = &clip_rows[(records[4][W_CLIP_SHAPE_REF] - 1) as usize];
    assert_eq!(circle.kind, 3, "circle kind");

    // Refbox map: per-node [nodeIndex, code] pairs. Node 1 (padding-box),
    // node 2 (suffix padding-box) and node 3 (bare padding-box) carry code 2;
    // node 4 (content-box circle) carries code 3; node 5 (border-box inset(0))
    // shares the SAME interned clipShapes row as the padding-box nodes but
    // keeps its own distinct code 1. Plain node 6 and dropped node 7 are
    // omitted, as is the document root node 0.
    let map = refbox_map_snapshot();
    assert_eq!(
        map,
        vec![
            1,
            CLIP_REFBOX_CODE_PADDING_BOX,
            2,
            CLIP_REFBOX_CODE_PADDING_BOX,
            3,
            CLIP_REFBOX_CODE_PADDING_BOX,
            4,
            CLIP_REFBOX_CODE_CONTENT_BOX,
            5,
            CLIP_REFBOX_CODE_BORDER_BOX,
        ],
        "per-node refbox map pairs"
    );
    assert_eq!(
        records[5][W_CLIP_SHAPE_REF], pb_row,
        "border-box inset(0) still interns to the same canonical clipShapes row"
    );
}

#[test]
fn per_node_refbox_map_keeps_distinct_codes_for_identical_shapes() {
    // Four siblings with the IDENTICAL basic shape `inset(0)` but different
    // (or absent) geometry boxes: all four share one canonical UST1
    // clipShapes row (shape fields unchanged) while each node records its own
    // code.
    let rules = [
        class_rule("n0", &[("clip-path", "padding-box inset(0)")], 0.0),
        class_rule("n1", &[("clip-path", "border-box inset(0)")], 1.0),
        class_rule("n2", &[("clip-path", "content-box inset(0)")], 2.0),
        class_rule("n3", &[("clip-path", "inset(0)")], 3.0),
    ];
    let session = resolve(&rules, &["n0", "n1", "n2", "n3"]);
    let records = session.records();
    assert_eq!(session.errors(), &[0u32; 5]);
    let row = records[1][W_CLIP_SHAPE_REF];
    assert_ne!(row, 0);
    for node in 2..=4 {
        assert_eq!(
            records[node][W_CLIP_SHAPE_REF], row,
            "node {node} shares the canonical clipShapes row"
        );
    }
    let clip_rows = decode_clip_shapes(&session.side_bytes_le());
    assert_eq!(clip_rows.len(), 1, "one canonical interned clipShapes row");
    assert_eq!(
        refbox_map_snapshot(),
        vec![
            1,
            CLIP_REFBOX_CODE_PADDING_BOX,
            2,
            CLIP_REFBOX_CODE_BORDER_BOX,
            3,
            CLIP_REFBOX_CODE_CONTENT_BOX,
        ],
        "node0 -> 2, node1 -> 1, node2 -> 3, plain node3 absent"
    );
}

#[test]
fn per_node_refbox_map_updates_across_sequential_resolves_and_node_removal() {
    // Same session, two sequential resolves: node 0 switches from
    // padding-box to a plain inset(0) -> its entry must disappear (no stale
    // code), while the other nodes keep their codes.
    let mut session = KernelSession::default();
    let rules = [
        class_rule("n0", &[("clip-path", "padding-box inset(0)")], 0.0),
        class_rule("n1", &[("clip-path", "border-box inset(0)")], 1.0),
        class_rule("n2", &[("clip-path", "content-box inset(0)")], 2.0),
    ];
    let classes = ["n0", "n1", "n2"];
    assert_eq!(session.register_rules(&table(&rules)), Ok(()));
    assert_eq!(session.set_tree(&encode_tree(&classes)), Ok(()));
    assert_eq!(session.resolve(), STATUS_OK);
    assert_eq!(
        refbox_map_snapshot(),
        vec![
            1,
            CLIP_REFBOX_CODE_PADDING_BOX,
            2,
            CLIP_REFBOX_CODE_BORDER_BOX,
            3,
            CLIP_REFBOX_CODE_CONTENT_BOX,
        ]
    );

    let rules2 = [
        class_rule("n0", &[("clip-path", "inset(0)")], 0.0),
        class_rule("n1", &[("clip-path", "border-box inset(0)")], 1.0),
        class_rule("n2", &[("clip-path", "content-box inset(0)")], 2.0),
    ];
    assert_eq!(session.register_rules(&table(&rules2)), Ok(()));
    assert_eq!(session.set_tree(&encode_tree(&classes)), Ok(()));
    assert_eq!(session.resolve(), STATUS_OK);
    assert_eq!(
        refbox_map_snapshot(),
        vec![
            2,
            CLIP_REFBOX_CODE_BORDER_BOX,
            3,
            CLIP_REFBOX_CODE_CONTENT_BOX,
        ],
        "node 0 dropped out of the map after becoming a plain shape"
    );

    // Node removal: shrink the tree to a single element -> only the new node
    // rows appear (no stale entries for removed node indices).
    let rules3 = [
        class_rule("n0", &[("clip-path", "fill-box inset(0)")], 0.0),
        class_rule("n1", &[("clip-path", "border-box inset(0)")], 1.0),
    ];
    assert_eq!(session.register_rules(&table(&rules3)), Ok(()));
    assert_eq!(session.set_tree(&encode_tree(&["n0"])), Ok(()));
    assert_eq!(session.resolve(), STATUS_OK);
    assert_eq!(
        refbox_map_snapshot(),
        vec![1, CLIP_REFBOX_CODE_FILL_BOX],
        "shrunk tree leaves only the remaining node's entry"
    );
}

#[test]
fn per_node_refbox_map_ptr_len_word_count_and_empty_semantics() {
    // Empty map: resolve a plain shape only -> ptr 0, len 0.
    let plain_rules = [class_rule("p", &[("clip-path", "inset(0)")], 0.0)];
    let _session = resolve(&plain_rules, &["p"]);
    assert_eq!(abi::air_style_clip_refbox_map_len(), 0, "empty map len");
    assert_eq!(abi::air_style_clip_refbox_map_ptr(), 0, "empty map ptr is 0");

    // Non-empty map: len is the u32 word count (2 per node entry), pointer
    // non-zero and stable across consecutive calls until the next resolve.
    let rules = [
        class_rule("a", &[("clip-path", "padding-box inset(0)")], 0.0),
        class_rule("b", &[("clip-path", "fill-box circle(10px)")], 1.0),
    ];
    let _session = resolve(&rules, &["a", "b"]);
    assert_eq!(abi::air_style_clip_refbox_map_len(), 4, "two pairs = four u32 words");
    let ptr1 = abi::air_style_clip_refbox_map_ptr();
    let ptr2 = abi::air_style_clip_refbox_map_ptr();
    assert_ne!(ptr1, 0, "non-empty map ptr");
    assert_eq!(ptr1, ptr2, "ptr stable until next resolve");
    assert_eq!(abi::air_style_clip_refbox_map_len(), 4);
    assert_eq!(
        refbox_map_snapshot(),
        vec![1, CLIP_REFBOX_CODE_PADDING_BOX, 2, CLIP_REFBOX_CODE_FILL_BOX]
    );

    // A later plain resolve clears the map again (ptr 0, len 0).
    let _session = resolve(&plain_rules, &["p"]);
    assert_eq!(abi::air_style_clip_refbox_map_len(), 0);
    assert_eq!(abi::air_style_clip_refbox_map_ptr(), 0);
}

#[test]
fn core_embed_registers_only_the_two_map_exports() {
    assert!(
        ABI_FUNCTION_EXPORTS.contains(&"air_style_clip_refbox_map_ptr"),
        "core_embed must list air_style_clip_refbox_map_ptr"
    );
    assert!(
        ABI_FUNCTION_EXPORTS.contains(&"air_style_clip_refbox_map_len"),
        "core_embed must list air_style_clip_refbox_map_len"
    );
    assert!(
        !ABI_FUNCTION_EXPORTS.contains(&"air_style_clip_parse_box_kind"),
        "test-helper probe must stay out of the core_embed export surface"
    );
    assert_eq!(
        ABI_FUNCTION_EXPORTS.len(),
        15
            + if cfg!(feature = "abi-v3") { 2 } else { 0 }
            + if cfg!(feature = "content-info") { 3 } else { 0 }
            + if cfg!(feature = "selector-parse") { 8 } else { 0 }
            + if cfg!(feature = "selector-query") { 5 } else { 0 }
            + if cfg!(feature = "values-parse") { 11 } else { 0 }
            + if cfg!(feature = "inline-parse") { 11 } else { 0 }
            + if cfg!(feature = "values-parse-ext") { 33 } else { 0 }
            + if cfg!(feature = "inline-parse-ext") { 3 } else { 0 }
            + if cfg!(feature = "computed-extras") { 8 } else { 0 }
            + if cfg!(feature = "clip-geometry-box") { 2 } else { 0 }
            + if cfg!(feature = "svg-paint") { 3 } else { 0 }
    );
}

#[test]
fn refbox_map_keeps_same_code_nodes_and_distinct_shapes() {
    let rules = [
        class_rule("pb1", &[("clip-path", "padding-box inset(0)")], 0.0),
        class_rule("pb2", &[("clip-path", "inset(0) padding-box")], 1.0),
        class_rule("bare", &[("clip-path", "padding-box")], 2.0),
        class_rule("plain", &[("clip-path", "inset(0)")], 3.0),
    ];
    let session = resolve(&rules, &["pb1", "pb2", "bare", "plain"]);
    let records = session.records();
    let row = records[1][W_CLIP_SHAPE_REF];
    assert_ne!(row, 0);
    assert_eq!(records[2][W_CLIP_SHAPE_REF], row);
    assert_eq!(records[3][W_CLIP_SHAPE_REF], row);
    assert_eq!(records[4][W_CLIP_SHAPE_REF], row);
    assert_eq!(
        refbox_map_snapshot(),
        vec![
            1,
            CLIP_REFBOX_CODE_PADDING_BOX,
            2,
            CLIP_REFBOX_CODE_PADDING_BOX,
            3,
            CLIP_REFBOX_CODE_PADDING_BOX,
        ],
        "each geometry-box node records its own code; plain node 4 is absent"
    );

    // Two distinct shapes with different boxes stay separately mapped.
    let rules = [
        class_rule("a", &[("clip-path", "content-box inset(0)")], 0.0),
        class_rule("b", &[("clip-path", "fill-box circle(10px)")], 1.0),
    ];
    let session = resolve(&rules, &["a", "b"]);
    let records = session.records();
    let map = refbox_map_snapshot();
    assert_eq!(map.len(), 4, "two pairs");
    assert_eq!(map[0], 1);
    assert_eq!(map[1], CLIP_REFBOX_CODE_CONTENT_BOX);
    assert_eq!(map[2], 2);
    assert_eq!(map[3], CLIP_REFBOX_CODE_FILL_BOX);
    assert_ne!(records[1][W_CLIP_SHAPE_REF], records[2][W_CLIP_SHAPE_REF]);
}

#[test]
fn default_feature_off_parse_still_rejects_geometry_boxes() {
    // parse_clip_path (feature-off path) stays unchanged: geometry-box strings
    // are not basic shapes, so the historical parser rejects them.
    for text in ["padding-box inset(0)", "inset(0) padding-box", "padding-box", "content-box circle(40%)"] {
        assert!(parse_clip_path(text).is_none(), "{text:?} must stay rejected by parse_clip_path");
    }
}

// ---------------------------------------------------------------------------
// 3. Raw ABI probe
// ---------------------------------------------------------------------------

#[cfg(feature = "clip-parse-box-probe")]
fn stage(bytes: &[u8]) -> *const u8 {
    let base = audit_arena::stage_ensure(audit_arena::STYLE_SLOT, bytes.len()).expect("stage Style slot");
    if !bytes.is_empty() {
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), base, bytes.len());
        }
    }
    base as *const u8
}

#[cfg(feature = "clip-parse-box-probe")]
#[test]
fn abi_parse_probe_handles_valid_invalid_and_bad_spans() {
    let text = b"padding-box inset(0)";
    let ptr = stage(text);
    assert_eq!(abi::clip_parse_box_kind_arena(ptr, text.len()), 2);
    let text = b"inset(0) content-box";
    let ptr = stage(text);
    assert_eq!(abi::clip_parse_box_kind_arena(ptr, text.len()), 3);
    let text = b"inset(2px)";
    let ptr = stage(text);
    assert_eq!(abi::clip_parse_box_kind_arena(ptr, text.len()), 0);
    let text = b"foo-box inset(0)";
    let ptr = stage(text);
    assert_eq!(abi::clip_parse_box_kind_arena(ptr, text.len()), -1);

    // Invalid UTF-8 is its own typed status (3).
    let bad_utf8 = [0xffu8, 0xfe];
    let ptr = stage(&bad_utf8);
    assert_eq!(abi::clip_parse_box_kind_arena(ptr, bad_utf8.len()), 3);

    // Null / out-of-window pointer with non-zero length -> out-of-bounds (11).
    assert_eq!(abi::clip_parse_box_kind_arena(std::ptr::null(), 4), 11);

    // Empty span never touches the pointer and returns invalid (-1).
    assert_eq!(abi::clip_parse_box_kind_arena(std::ptr::null(), 0), -1);
}
