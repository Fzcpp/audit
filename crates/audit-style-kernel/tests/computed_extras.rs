//! M591 `computed-extras` feature integration tests: SCX1 v1 (48-word rows)
//! and SCR1 v1 (raw custom properties) wire format, cascade inheritance,
//! cursor/outline/transform/math carriers, margin pre-fold values, zero rows
//! for failed/unresolved nodes, session isolation and the 8 C ABI exports.

#![cfg(feature = "computed-extras")]

use std::collections::BTreeMap;

use audit_style_kernel::computed_extras::{
    decode_scx1_table, decode_scr1_table, parse_cursor, DecodedScr1Entry,
    SCX1_FLAG_OUTLINE_COLOR_SPECIFIED, SCX1_FLAG_OUTLINE_WIDTH_SPECIFIED,
    SCX1_FLAG_PERSPECTIVE_RAW, SCX1_FLAG_ROTATE_RAW, SCX1_FLAG_SCALE_RAW,
    SCX1_FLAG_TRANSLATE_RAW, SCX1_ROW_BYTES, SCX1_STRIDE_U32, SCR1_ENTRY_BYTES,
};
use audit_style_kernel::contract::{
    W_MARGIN_BOTTOM_VALUE, W_MARGIN_LEFT_VALUE, W_MARGIN_RIGHT_VALUE, W_MARGIN_TOP_VALUE,
    W_WIDTH_UNIT, W_WIDTH_VALUE,
};
use audit_style_kernel::core_embed;
use audit_style_kernel::{abi, KernelSession, STATUS_OK};

const TAG_LIST: u8 = 1;
const TAG_COMPLEX: u8 = 2;
const TAG_COMPOUND: u8 = 3;
const TAG_CLASS: u8 = 7;
const KIND_DOCUMENT: u8 = 2;
const KIND_ELEMENT: u8 = 0;
const KIND_PSEUDO: u8 = 4;

const REV3_HEADER_FLAG: u32 = 1 << 5;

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
    w.push(0);
    enc_spec(&mut w, [0, 1, 0]);
    w.extend_from_slice(&order.to_le_bytes());
    w.push(0);
    w.push(0);
    w.push(0);
    w
}

fn pseudo_class_rule(class: &str, pseudo: &str, decls: &[(&str, &str)], order: f64) -> Vec<u8> {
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
    w.push(0);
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
    inline: &'a [(&'a str, &'a str)],
}

fn element<'a>(parent: i32, tag: &'a str, class: &'a str) -> TestNode<'a> {
    TestNode { parent, kind: KIND_ELEMENT, tag, class, pseudo: None, inline: &[] }
}

fn pseudo<'a>(parent: i32, name: &'a str) -> TestNode<'a> {
    TestNode { parent, kind: KIND_PSEUDO, tag: "", class: "", pseudo: Some(name), inline: &[] }
}

fn document() -> TestNode<'static> {
    TestNode { parent: -1, kind: KIND_DOCUMENT, tag: "#DOCUMENT", class: "", pseudo: None, inline: &[] }
}

fn encode_tree_with_rev(nodes: &[TestNode<'_>], header_flags: u32) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"AST1");
    out.extend_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&(nodes.len() as u32).to_le_bytes());
    out.extend_from_slice(&1000.0f64.to_le_bytes());
    out.extend_from_slice(&800.0f64.to_le_bytes());
    out.extend_from_slice(&16.0f64.to_le_bytes());
    out.extend_from_slice(&(1u32 | header_flags).to_le_bytes());
    for node in nodes {
        out.extend_from_slice(&node.parent.to_le_bytes());
        out.push(node.kind);
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        enc_str(&mut out, node.tag);
        enc_str(&mut out, "");
        enc_str(&mut out, node.class);
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&(node.inline.len() as u32).to_le_bytes());
        for (p, v) in node.inline {
            enc_str(&mut out, p);
            enc_str(&mut out, v);
            out.push(0);
        }
        if let Some(name) = node.pseudo {
            enc_str(&mut out, name);
        }
    }
    out
}

fn resolve_session(rev_header_flag: u32, rules: &[Vec<u8>], nodes: &[TestNode<'_>]) -> KernelSession {
    let mut session = KernelSession::default();
    assert_eq!(session.register_rules(&table(rules)), Ok(()));
    assert_eq!(session.set_tree(&encode_tree_with_rev(nodes, rev_header_flag)), Ok(()));
    assert_eq!(session.resolve(), STATUS_OK);
    session
}

fn f32_at(words: &[u32; SCX1_STRIDE_U32], idx: usize) -> f32 {
    f32::from_bits(words[idx])
}

fn f32_at_word(row: [u32; 128], idx: usize) -> f32 {
    f32::from_bits(row[idx])
}

fn custom_map(entries: &[DecodedScr1Entry], row: u32) -> BTreeMap<String, String> {
    entries
        .iter()
        .filter(|e| e.row_index == row)
        .map(|e| (e.name.clone(), e.value.clone()))
        .collect()
}

fn read_pool_string(bytes: &[u8], header_bytes: usize, id: u32) -> String {
    if id == 0 {
        return String::new();
    }
    let string_count = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]) as usize;
    let mut off = header_bytes;
    for i in 1..=string_count {
        let len = u32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]]) as usize;
        off += 4;
        if i as u32 == id {
            return std::str::from_utf8(&bytes[off..off + len]).unwrap().to_string();
        }
        off += len;
    }
    panic!("string id {id} not found in pool of {string_count}");
}

#[test]
fn scx1_layout_magic_header_pool_alignment_and_exact_length() {
    let rules = vec![class_rule("a", &[("cursor", "grab"), ("--x", "7px")], 1.0)];
    let nodes = vec![document(), element(0, "DIV", "a")];
    let session = resolve_session(0, &rules, &nodes);
    let bytes = session.extras_bytes();
    assert!(bytes.len() >= 24);
    assert_eq!(u32::from_le_bytes(bytes[0..4].try_into().unwrap()), 0x3158_4353);
    assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), 1);
    assert_eq!(u32::from_le_bytes(bytes[8..12].try_into().unwrap()), 2);
    assert_eq!(u32::from_le_bytes(bytes[20..24].try_into().unwrap()), 0);
    let pool_bytes = u32::from_le_bytes(bytes[16..20].try_into().unwrap()) as usize;
    let rows_offset = 24 + ((pool_bytes + 3) & !3);
    assert_eq!(SCX1_ROW_BYTES, 192);
    assert_eq!(bytes.len(), rows_offset + 2 * 192);
    assert_eq!(bytes.len(), rows_offset + 2 * SCX1_STRIDE_U32 * 4);
    for p in &bytes[24 + pool_bytes..rows_offset] {
        assert_eq!(*p, 0);
    }
    let scx = decode_scx1_table(bytes).unwrap();
    assert_eq!(scx.node_count, 2);
    assert_eq!(scx.rows[1][1], 35); // 'grab'
}

#[test]
fn scr1_wire_exact_equations_and_empty_header_convention() {
    let rules = vec![class_rule("a", &[("--brand", "#123456")], 1.0)];
    let nodes = vec![document(), element(0, "DIV", "a"), element(1, "SPAN", "")];
    let session = resolve_session(0, &rules, &nodes);
    let scr = decode_scr1_table(session.custom_props_bytes(), 3).unwrap();
    assert_eq!(scr.entry_count, 2, "row 1 declares --brand; row 2 inherits it in raw_custom");
    let bytes = session.custom_props_bytes();
    let pool_bytes = u32::from_le_bytes(bytes[16..20].try_into().unwrap()) as usize;
    assert_eq!(bytes.len(), 20 + scr.entry_count * SCR1_ENTRY_BYTES + pool_bytes);
    assert_eq!(scr.entries[0].row_index, 1);
    assert_eq!(scr.entries[1].row_index, 2);

    // Empty custom property value encodes valueStringId = 0 (defensive format rule).
    let mut custom = BTreeMap::new();
    custom.insert("--empty".to_string(), String::new());
    let (enc, count) = audit_style_kernel::computed_extras::encode_scr1_table(&[(0, custom)]).unwrap();
    assert_eq!(count, 1);
    assert_eq!(u32::from_le_bytes(enc[28..32].try_into().unwrap()), 0, "valueStringId 0");
    let scr2 = decode_scr1_table(&enc, 1).unwrap();
    assert_eq!(scr2.entries[0].value, "");

    // Empty custom props after resolve: valid 20-byte header, E = 0, count 0.
    let empty_session = resolve_session(0, &[class_rule("a", &[("cursor", "grab")], 1.0)], &nodes);
    assert_eq!(empty_session.custom_props_bytes().len(), 20);
    let scr0 = decode_scr1_table(empty_session.custom_props_bytes(), 3).unwrap();
    assert_eq!(scr0.entry_count, 0);
    assert_eq!(scr0.string_count, 0);
    assert_eq!(scr0.pool_bytes, 0);

    // Before resolve: all zero / empty.
    let fresh = KernelSession::default();
    assert!(fresh.extras_bytes().is_empty());
    assert!(fresh.custom_props_bytes().is_empty());
    assert_eq!(fresh.custom_props_count, 0);
}

#[test]
fn cursor_keywords_url_prefix_and_invalid_fail_soft_and_inheritance() {
    assert_eq!(parse_cursor("invalid-kw"), (String::new(), 1));
    assert_eq!(parse_cursor("auto"), (String::new(), 1));
    assert_eq!(parse_cursor("grabbing"), (String::new(), 36));
    assert_eq!(parse_cursor("url(cur.png), zoom-in"), ("url(cur.png), ".to_string(), 33));
    assert_eq!(
        parse_cursor("url(a.png), url(b.png), pointer"),
        ("url(a.png), url(b.png), ".to_string(), 6)
    );

    let rules = vec![
        class_rule("p", &[("cursor", "url(cur.png), zoom-in")], 1.0),
        class_rule("c", &[("cursor", "invalid-cursor-value")], 1.0),
        class_rule("badonly", &[("cursor", "bogus-kw")], 1.0),
    ];
    let nodes = vec![
        document(),
        element(0, "DIV", "p"),
        element(1, "SPAN", ""),
        element(1, "SPAN", "c"),
        element(0, "DIV", "badonly"),
    ];
    let session = resolve_session(0, &rules, &nodes);
    let bytes = session.extras_bytes();
    let scx = decode_scx1_table(bytes).unwrap();
    assert_eq!(scx.rows[0][1], 1, "document row default cursor auto");
    assert_eq!(scx.rows[1][1], 33);
    assert_eq!(read_pool_string(bytes, 24, scx.rows[1][2]), "url(cur.png), ");
    assert_eq!(scx.rows[2][1], 33, "cursor inherited by child");
    assert_eq!(read_pool_string(bytes, 24, scx.rows[2][2]), "url(cur.png), ");
    assert_eq!(scx.rows[3][1], 1, "invalid cursor fail-soft to auto, row error 0");
    assert_eq!(session.errors()[3], 0);
    assert_eq!(scx.rows[4][1], 1);
    assert_eq!(session.errors()[4], 0);
}

#[test]
fn direction_writing_mode_word_spacing_inherit() {
    let rules = vec![class_rule(
        "p",
        &[
            ("direction", "rtl"),
            ("writing-mode", "vertical-rl"),
            ("word-spacing", "6px"),
        ],
        1.0,
    )];
    let nodes = vec![document(), element(0, "DIV", "p"), element(1, "SPAN", "")];
    let session = resolve_session(0, &rules, &nodes);
    let scx = decode_scx1_table(session.extras_bytes()).unwrap();
    for r in [1usize, 2usize] {
        assert_eq!(scx.rows[r][3], 2, "rtl");
        assert_eq!(scx.rows[r][4], 2, "vertical-rl");
        assert_eq!(scx.rows[r][5], 1, "px kind");
        assert_eq!(f32_at(&scx.rows[r], 6), 6.0);
    }

    for (kw, code) in [("horizontal-tb", 0u32), ("vertical-lr", 3), ("sideways-rl", 4), ("sideways-lr", 5)] {
        let s = resolve_session(
            0,
            &[class_rule("p", &[("writing-mode", kw)], 1.0)],
            &[document(), element(0, "DIV", "p")],
        );
        assert_eq!(decode_scx1_table(s.extras_bytes()).unwrap().rows[1][4], code);
    }

    let pct = resolve_session(
        0,
        &[class_rule("p", &[("word-spacing", "10%")], 1.0)],
        &[document(), element(0, "DIV", "p")],
    );
    let scx_pct = decode_scx1_table(pct.extras_bytes()).unwrap();
    assert_eq!(scx_pct.rows[1][5], 2);
    assert_eq!(f32_at(&scx_pct.rows[1], 6), 10.0);
}

#[test]
fn outline_shorthand_and_longhands_with_v2_words_unchanged() {
    let rules = vec![
        class_rule("o1", &[("outline", "2px dashed rgb(10, 20, 30)"), ("outline-offset", "-3px")], 1.0),
        class_rule("o2", &[("outline", "5px solid red")], 1.0),
        class_rule("o3", &[("outline-color", "currentcolor"), ("color", "rgb(1, 2, 3)")], 1.0),
        class_rule("o4", &[("outline", "thin solid blue")], 1.0),
        class_rule("o5", &[("outline", "thick dotted #112233")], 1.0),
        class_rule("plain", &[("color", "#010203")], 1.0),
    ];
    let nodes = vec![
        document(),
        element(0, "DIV", "o1"),
        element(0, "DIV", "o2"),
        element(0, "DIV", "o3"),
        element(0, "DIV", "o4"),
        element(0, "DIV", "o5"),
        element(0, "DIV", "plain"),
    ];
    let session = resolve_session(REV3_HEADER_FLAG, &rules, &nodes);
    let scx = decode_scx1_table(session.extras_bytes()).unwrap();

    let r1 = &scx.rows[1];
    assert_eq!(f32_at(r1, 7), 2.0, "outline-width 2px (not medium 3px)");
    assert_eq!(f32_at(r1, 8), -3.0);
    assert_eq!((r1[9], r1[10], r1[11], r1[12]), (10, 20, 30, 255));
    assert_eq!(r1[13], 0, "explicit rgba mode");
    assert_eq!(r1[0] & SCX1_FLAG_OUTLINE_COLOR_SPECIFIED, SCX1_FLAG_OUTLINE_COLOR_SPECIFIED);
    assert_eq!(r1[0] & SCX1_FLAG_OUTLINE_WIDTH_SPECIFIED, SCX1_FLAG_OUTLINE_WIDTH_SPECIFIED);

    assert_eq!(f32_at(&scx.rows[2], 7), 5.0);
    assert_eq!((scx.rows[2][9], scx.rows[2][10], scx.rows[2][11]), (255, 0, 0));

    assert_eq!(scx.rows[3][13], 1, "currentcolor mode");
    assert_eq!(scx.rows[3][0] & SCX1_FLAG_OUTLINE_COLOR_SPECIFIED, SCX1_FLAG_OUTLINE_COLOR_SPECIFIED, "explicit outline-color declaration sets bit 4");

    assert_eq!(f32_at(&scx.rows[4], 7), 1.0, "thin = 1px");
    assert_eq!(f32_at(&scx.rows[5], 7), 5.0, "thick = 5px");
    assert_eq!(scx.rows[5][9], 0x11);

    assert_eq!(f32_at(&scx.rows[6], 7), 3.0, "default medium = 3px");
    assert_eq!(scx.rows[6][13], 1, "default outline-color mode = currentcolor");
    assert_eq!(scx.rows[6][0] & (SCX1_FLAG_OUTLINE_COLOR_SPECIFIED | SCX1_FLAG_OUTLINE_WIDTH_SPECIFIED), 0);

    let dashed_code = audit_style_kernel::rev1::outline_style_code("dashed").unwrap();
    assert_eq!((session.records()[1][126] >> 15) & 0xf, dashed_code);
    assert_eq!(session.records()[1][0], 3, "schema_rev stays 3");

    // v2 words are identical to what cascade produces with no SCX1 read.
    assert_eq!(W_WIDTH_UNIT, 7, "v2 width unit word index");
    assert_eq!(session.records()[1][W_WIDTH_VALUE], 0, "unset width value word 0");
}

#[test]
fn individual_transforms_slots_and_raw_flags_and_no_ust1_perspective() {
    let rules = vec![
        class_rule("t1", &[("translate", "10px 20px")], 1.0),
        class_rule("t2", &[("translate", "1px 2px 3px")], 1.0),
        class_rule("t3", &[("translate", "10px 20%")], 1.0),
        class_rule("r1", &[("rotate", "45deg")], 1.0),
        class_rule("r2", &[("rotate", "0.5turn")], 1.0),
        class_rule("r3", &[("rotate", "1 0 0 90deg")], 1.0),
        class_rule("s1", &[("scale", "2")], 1.0),
        class_rule("s2", &[("scale", "2 3")], 1.0),
        class_rule("s3", &[("scale", "2 3 4")], 1.0),
        class_rule("p1", &[("perspective", "500px")], 1.0),
        class_rule("p0", &[("perspective", "0px")], 1.0),
    ];
    let mut nodes = vec![document()];
    for cls in ["t1", "t2", "t3", "r1", "r2", "r3", "s1", "s2", "s3", "p1", "p0"] {
        nodes.push(element(0, "DIV", cls));
    }
    let session = resolve_session(0, &rules, &nodes);
    let bytes = session.extras_bytes();
    let scx = decode_scx1_table(bytes).unwrap();
    let w = &scx.rows;
    assert_eq!((w[0][14], w[0][20], w[0][24], w[0][29]), (0, 0, 0, 0));

    assert_eq!(w[1][14], 1);
    assert_eq!((f32_at(&w[1], 15), f32_at(&w[1], 16)), (10.0, 20.0));
    assert_eq!(w[1][0] & SCX1_FLAG_TRANSLATE_RAW, 0);

    assert_eq!(w[2][14], 2);
    assert_eq!(f32_at(&w[2], 17), 3.0);

    assert_eq!(w[3][0] & SCX1_FLAG_TRANSLATE_RAW, SCX1_FLAG_TRANSLATE_RAW);
    assert_eq!(read_pool_string(bytes, 24, w[3][19]), "10px 20%");

    assert_eq!(w[4][20], 1);
    assert_eq!(f32_at(&w[4], 21), 45.0);
    assert_eq!(w[5][20], 1);
    assert_eq!(f32_at(&w[5], 21), 180.0);
    assert_eq!(w[6][0] & SCX1_FLAG_ROTATE_RAW, SCX1_FLAG_ROTATE_RAW);
    assert_eq!(read_pool_string(bytes, 24, w[6][23]), "1 0 0 90deg");

    assert_eq!(w[7][24], 1);
    assert_eq!(f32_at(&w[7], 25), 2.0);
    assert_eq!(w[8][24], 2);
    assert_eq!((f32_at(&w[8], 25), f32_at(&w[8], 26)), (2.0, 3.0));
    assert_eq!(w[9][24], 3);
    assert_eq!(f32_at(&w[9], 28), 4.0);
    assert_eq!(w[9][0] & SCX1_FLAG_SCALE_RAW, 0);

    assert_eq!(w[10][29], 1);
    assert_eq!(f32_at(&w[10], 30), 500.0);
    assert_eq!(w[10][0] & SCX1_FLAG_PERSPECTIVE_RAW, 0);
    assert_eq!(w[11][29], 0, "perspective 0px invalid -> none");

    for row in w.iter() {
        assert_eq!(row[18], 0);
        assert_eq!(row[22], 0);
        assert_eq!(row[47], 0);
    }
    for t in &session.side_tables().unwrap().transforms {
        assert_eq!(t.perspective.unit, 0, "UST1 TransformRow.perspective stays unset");
    }
}

#[test]
fn math_word_indices_and_orig_margin_px_and_margin_auto_mask() {
    let rules = vec![class_rule(
        "m",
        &[
            ("width", "min(20px, 50%)"),
            ("height", "calc(50% - 10px)"),
            ("min-width", "min(10px, 20%)"),
            ("max-width", "max(10px, 20%)"),
            ("min-height", "clamp(1px, 5%, 10px)"),
            ("max-height", "min(100px, 50%)"),
            ("left", "calc(50% + 52px)"),
            ("right", "calc(10% + 1px)"),
            ("top", "calc(25% - 4px)"),
            ("bottom", "calc(10% - 2px)"),
            ("margin-top", "3px"),
            ("margin-left", "7px"),
            ("margin-right", "auto"),
            ("margin-bottom", "26px"),
        ],
        1.0,
    )];
    let nodes = vec![document(), element(0, "DIV", "m")];
    let session = resolve_session(0, &rules, &nodes);
    let bytes = session.extras_bytes();
    let scx = decode_scx1_table(bytes).unwrap();
    let r = &scx.rows[1];
    let expected = [
        "min(20px, 50%)",
        "calc(50% - 10px)",
        "min(10px, 20%)",
        "max(10px, 20%)",
        "clamp(1px, 5%, 10px)",
        "min(100px, 50%)",
        "calc(50% + 52px)",
        "calc(10% + 1px)",
        "calc(25% - 4px)",
        "calc(10% - 2px)",
    ];
    for (i, expr) in expected.iter().enumerate() {
        assert_eq!(read_pool_string(bytes, 24, r[32 + i]), *expr, "math slot {i}");
    }

    assert_eq!(f32_at(r, 42), 3.0, "orig margin top");
    assert_eq!(f32_at(r, 43), 0.0);
    assert_eq!(f32_at(r, 44), 26.0);
    assert_eq!(f32_at(r, 45), 7.0, "orig margin left NOT 7 + 52");
    assert_eq!(r[46], 0b0010, "margin-right auto mask bit (top=bit0, right=bit1, bottom=bit2, left=bit3)");

    assert_eq!(f32_at_word(session.records()[1], W_MARGIN_LEFT_VALUE), 59.0, "v2 ml = 7 + 52");
    assert_eq!(f32_at_word(session.records()[1], W_MARGIN_TOP_VALUE), -1.0, "v2 mt = 3 + (-4)");
    assert_eq!(f32_at_word(session.records()[1], W_MARGIN_RIGHT_VALUE), 0.0);
    assert_eq!(f32_at_word(session.records()[1], W_MARGIN_BOTTOM_VALUE), 24.0, "v2 mb = 26 - 2");
}

#[test]
fn non_math_and_invalid_math_produce_zero_math_ids() {
    let rules = vec![class_rule(
        "m",
        &[
            ("width", "50%"),
            ("height", "calc(10px + 2em)"),
            ("left", "calc(10px + 5deg)"),
        ],
        1.0,
    )];
    let nodes = vec![document(), element(0, "DIV", "m")];
    let session = resolve_session(0, &rules, &nodes);
    let scx = decode_scx1_table(session.extras_bytes()).unwrap();
    let r = &scx.rows[1];
    assert_eq!(r[32], 0, "plain % is not math fn");
    assert_eq!(r[38], 0, "invalid math length yields 0");
    assert_ne!(r[33], 0, "valid calc length in height has math id");
}

#[test]
fn pseudo_rows_custom_props_inheritance_and_unresolved_rows_default() {
    let rules = vec![
        class_rule("host", &[("--brand", "#112233"), ("cursor", "grab")], 1.0),
        pseudo_class_rule("host", "::before", &[("content", "\"pre\""), ("--c", "red"), ("cursor", "pointer")], 2.0),
    ];
    let mut inline_node = element(0, "DIV", "");
    inline_node.inline = &[("--in", "9px")];
    let nodes = vec![
        document(),
        element(0, "DIV", "host"),
        pseudo(1, "::before"),
        pseudo(1, "::after"), // unmatched -> unresolved default row
        inline_node,
    ];
    let session = resolve_session(0, &rules, &nodes);
    assert_eq!(session.records()[3], [0u32; 128]);
    let scx = decode_scx1_table(session.extras_bytes()).unwrap();
    assert_eq!(scx.rows.len(), 5);
    assert_eq!(scx.rows[2][1], 6, "pseudo cursor pointer");
    assert_eq!(scx.rows[3][1], 1, "unresolved pseudo row default cursor auto");
    assert_eq!(scx.rows[3][46], 0);

    let scr = decode_scr1_table(session.custom_props_bytes(), 5).unwrap();
    let host_custom = custom_map(&scr.entries, 1);
    assert_eq!(host_custom.get("--brand").map(String::as_str), Some("#112233"));
    let pseudo_custom = custom_map(&scr.entries, 2);
    assert_eq!(pseudo_custom.get("--c").map(String::as_str), Some("red"));
    assert_eq!(pseudo_custom.get("--brand").map(String::as_str), Some("#112233"));
    let inline_custom = custom_map(&scr.entries, 4);
    assert_eq!(inline_custom.get("--in").map(String::as_str), Some("9px"));
}

#[test]
fn failed_node_row_is_default_zeroed() {
    let rules = vec![class_rule("bad", &[("cursor", "grab"), ("width", "env(nonexistent-no-fallback)")], 1.0)];
    let nodes = vec![document(), element(0, "DIV", "bad")];
    let session = resolve_session(0, &rules, &nodes);
    assert_ne!(session.errors()[1], 0, "node failed closed");
    let scx = decode_scx1_table(session.extras_bytes()).unwrap();
    assert_eq!(scx.rows[1][1], 1, "errored row has default cursor auto");
    assert_eq!(scx.rows[1][0], 0, "errored row has zero flags");
    assert_eq!(scx.rows[1][7], 3.0f32.to_bits());
}

#[test]
fn abi_exports_and_two_sessions_never_alias_and_free_resets_to_zero() {
    assert_eq!(abi::air_style_extras_stride_u32(), 48);
    assert_eq!(abi::air_style_custom_props_stride_u32(), 5);

    let h1 = abi::air_style_session_new();
    let h2 = abi::air_style_session_new();
    assert_ne!(h1, 0);
    assert_ne!(h2, 0);
    assert_ne!(h1, h2);

    for h in [h1, h2] {
        assert_eq!(abi::air_style_extras_count(h), 0);
        assert_eq!(abi::air_style_extras_ptr(h), 0);
        assert_eq!(abi::air_style_extras_len(h), 0);
        assert_eq!(abi::air_style_custom_props_count(h), 0);
        assert_eq!(abi::air_style_custom_props_ptr(h), 0);
        assert_eq!(abi::air_style_custom_props_len(h), 0);
    }

    let r1 = table(&[class_rule("a", &[("cursor", "grab"), ("--s", "one")], 1.0)]);
    let t1 = encode_tree_with_rev(&[document(), element(0, "DIV", "a")], 0);
    let r2 = table(&[class_rule("a", &[("cursor", "pointer"), ("--s", "two")], 1.0)]);
    let t2 = encode_tree_with_rev(
        &[document(), element(0, "DIV", "a"), element(0, "DIV", "a")],
        0,
    );

    for (h, r, t) in [(h1, &r1, &t1), (h2, &r2, &t2)] {
        assert_eq!(core_embed::register_rules(h, r), STATUS_OK);
        assert_eq!(core_embed::set_tree(h, t), STATUS_OK);
        assert_eq!(abi::air_style_resolve(h), STATUS_OK);
    }

    let b1 = core_embed::extras_bytes(h1).unwrap();
    let b2 = core_embed::extras_bytes(h2).unwrap();
    assert_ne!(b1, b2);
    assert_eq!(abi::air_style_extras_count(h1), 2);
    assert_eq!(abi::air_style_extras_count(h2), 3);
    assert_ne!(abi::air_style_extras_ptr(h1), abi::air_style_extras_ptr(h2));
    assert_eq!(abi::air_style_extras_len(h1) as usize, b1.len());
    assert_eq!(abi::air_style_custom_props_count(h1), 1);
    assert_eq!(abi::air_style_custom_props_count(h2), 2);

    assert_eq!(abi::air_style_resolve(h2), STATUS_OK);
    let after_h2_resolve = core_embed::extras_bytes(h1).unwrap();
    assert_eq!(after_h2_resolve, b1, "h1 session bytes unchanged when h2 resolves");

    assert_eq!(core_embed::register_rules(h1, &r2), STATUS_OK);
    assert_eq!(abi::air_style_resolve(h1), STATUS_OK);
    let b1_new = core_embed::extras_bytes(h1).unwrap();
    assert_eq!(decode_scx1_table(&b1_new).unwrap().rows[1][1], 6);

    abi::air_style_session_free(h1);
    assert_eq!(abi::air_style_extras_count(h1), 0);
    assert_eq!(abi::air_style_extras_ptr(h1), 0);
    assert_eq!(abi::air_style_extras_len(h1), 0);
    assert_eq!(abi::air_style_custom_props_count(h1), 0);
    assert_eq!(abi::air_style_custom_props_ptr(h1), 0);
    assert_eq!(abi::air_style_custom_props_len(h1), 0);

    assert_eq!(abi::air_style_extras_count(0), 0);
    assert_eq!(abi::air_style_extras_ptr(0), 0);
    assert_eq!(abi::air_style_extras_len(0), 0);
    assert_eq!(abi::air_style_extras_count(999_999), 0);
    assert_eq!(abi::air_style_custom_props_count(999_999), 0);

    abi::air_style_session_free(h2);
    assert_eq!(abi::air_style_extras_ptr(h2), 0);
}
