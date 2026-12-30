//! Rust tests for `audit-svg-kernel`: SVG1 codec round-trip + negative
//! matrix, serializer behavior, sanitizer/CSS units and the native ABI
//! wrapper (the wasm artifact itself is exercised by `test/air-svg-kernel`).

use audit_svg_kernel::css::*;
use audit_svg_kernel::paint::*;
use audit_svg_kernel::serialize::fmt_matrix_num;
use audit_svg_kernel::text::*;
use audit_svg_kernel::*;
use std::collections::HashMap;

const SVG_NS: &str = "http://www.w3.org/2000/svg";

struct Builder {
    flags: u32,
    nodes: Vec<Svg1Node>,
    attrs: Vec<Svg1Attr>,
    styles: Vec<Svg1Style>,
    customs: Vec<Svg1Custom>,
    strings: Vec<String>,
    width: Option<String>,
    height: Option<String>,
    color: Option<String>,
    override_color: Option<String>,
}

impl Builder {
    fn new() -> Self {
        Builder {
            flags: 0,
            nodes: Vec::new(),
            attrs: Vec::new(),
            styles: Vec::new(),
            customs: Vec::new(),
            strings: Vec::new(),
            width: None,
            height: None,
            color: None,
            override_color: None,
        }
    }

    fn sid(&mut self, s: &str) -> u32 {
        if let Some(pos) = self.strings.iter().position(|x| x == s) {
            return pos as u32 + 1;
        }
        self.strings.push(s.to_string());
        self.strings.len() as u32
    }

    fn push_node(
        &mut self,
        parent: i32,
        node_type: u32,
        tag: Option<&str>,
        text: Option<&str>,
    ) -> usize {
        let idx = self.nodes.len();
        let tag_id = tag.map(|t| self.sid(t)).unwrap_or(0);
        let text_id = text.map(|t| self.sid(t)).unwrap_or(0);
        self.nodes.push(Svg1Node {
            parent,
            node_id: idx as i32,
            node_type,
            tag_string_id: tag_id,
            text_string_id: text_id,
            ..Default::default()
        });
        if parent >= 0 {
            let p = parent as usize;
            if self.nodes[p].child_count == 0 {
                self.nodes[p].child_start = idx as u32;
            }
            self.nodes[p].child_count += 1;
            assert_eq!(
                self.nodes[p].child_start as usize + self.nodes[p].child_count as usize - 1,
                idx
            );
        }
        idx
    }

    fn push_attr(&mut self, node: usize, name: &str, value: &str) {
        let n_id = self.sid(name);
        let v_id = self.sid(value);
        let start = self.attrs.len();
        self.attrs.push(Svg1Attr {
            name_string_id: n_id,
            value_string_id: v_id,
            flags: if name.contains(':') { 1 } else { 0 },
        });
        if self.nodes[node].attr_count == 0 {
            self.nodes[node].attr_start = start as u32;
        }
        self.nodes[node].attr_count += 1;
        assert_eq!(
            self.nodes[node].attr_start as usize + self.nodes[node].attr_count as usize - 1,
            start
        );
    }

    fn push_style(&mut self, node: usize, prop: &str, value: &str) {
        let p_id = self.sid(prop);
        let v_id = self.sid(value);
        let start = self.styles.len();
        self.styles.push(Svg1Style {
            property_string_id: p_id,
            value_string_id: v_id,
            flags: 0,
        });
        if self.nodes[node].style_count == 0 {
            self.nodes[node].style_start = start as u32;
        }
        self.nodes[node].style_count += 1;
        assert_eq!(
            self.nodes[node].style_start as usize + self.nodes[node].style_count as usize - 1,
            start
        );
    }

    fn push_custom(&mut self, node: usize, name: &str, value: &str) {
        let n_id = self.sid(name);
        let v_id = self.sid(value);
        let start = self.customs.len();
        self.customs.push(Svg1Custom {
            name_string_id: n_id,
            value_string_id: v_id,
        });
        if self.nodes[node].custom_count == 0 {
            self.nodes[node].custom_start = start as u32;
        }
        self.nodes[node].custom_count += 1;
        assert_eq!(
            self.nodes[node].custom_start as usize + self.nodes[node].custom_count as usize - 1,
            start
        );
    }

    fn build(mut self) -> Svg1Doc {
        let width = self.width.take().map(|s| {
            self.flags |= 1;
            s
        });
        let height = self.height.take().map(|s| {
            self.flags |= 2;
            s
        });
        let color = self.color.take().map(|s| {
            self.flags |= 4;
            s
        });
        let override_color = self.override_color.take().map(|s| {
            self.flags |= 8;
            s
        });
        Svg1Doc {
            flags: self.flags,
            nodes: self.nodes,
            attrs: self.attrs,
            styles: self.styles,
            customs: self.customs,
            strings: self.strings,
            width,
            height,
            color,
            override_color,
        }
    }
}

fn root_svg() -> Builder {
    let mut b = Builder::new();
    b.push_node(-1, 1, Some("svg"), None);
    b
}

fn minimal_doc() -> Svg1Doc {
    root_svg().build()
}

fn serialize(doc: &Svg1Doc) -> String {
    serialize_doc(doc).expect("serialize_doc")
}

// ---------- SVG1 codec ----------

#[test]
fn minimal_doc_roundtrips_and_serializes() {
    let doc = minimal_doc();
    let words = encode_svg1(&doc).unwrap();
    assert_eq!(words[0], SVG1_MAGIC);
    assert_eq!(words[1], SVG1_VERSION);
    assert_eq!(words[3] as usize, words.len());
    let decoded = decode_svg1(&words).unwrap();
    assert_eq!(decoded.strings, vec!["svg".to_string()]);
    assert_eq!(decode_svg1(&words).unwrap().nodes.len(), 1);
    let markup = serialize_doc(&decoded).unwrap();
    assert_eq!(markup, format!("<svg xmlns=\"{}\"/>", SVG_NS));
    let encoded_again = encode_svg1(&decoded).unwrap();
    assert_eq!(encoded_again, words, "encode -> decode -> encode is deterministic");
}

#[test]
fn decode_rejects_header_corruption_with_typed_codes() {
    let words = encode_svg1(&minimal_doc()).unwrap();

    let mut w = words.clone();
    w[0] = 0xdead_beef;
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 100);
    assert_eq!(decode_svg1(&w).unwrap_err().name(), "BAD_MAGIC");

    let mut w = words.clone();
    w[1] = 2;
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 101);

    let mut w = words.clone();
    w[2] = 0x10;
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 102);

    assert_eq!(decode_svg1(&words[..10]).unwrap_err().code(), 103);

    let mut w = words.clone();
    w[3] += 1;
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 104);

    let mut w = words.clone();
    w[15] = 1;
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 105);

    let mut w = words.clone();
    w[16] = 1; // width id nonzero with flag clear
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 106);

    let mut w = words.clone();
    w[5] = 3; // node offset inside header
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 107);

    // gap word + overlap
    let mut w = words.clone();
    w.push(7);
    w[3] = w.len() as u32;
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 109);
}

#[test]
fn decode_rejects_string_pool_and_row_corruption() {
    let words = encode_svg1(&minimal_doc()).unwrap();
    let pool_off = words[13] as usize;
    // 'svg' = 3 bytes + 1 pad byte
    let mut w = words.clone();
    w[pool_off + 1] |= 0xff00_0000;
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 111);
    let mut w = words.clone();
    w[pool_off + 1] = 0x0000_feff;
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 112);
    let mut w = words.clone();
    w[pool_off] = 64 * 1024 * 1024 + 1;
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 114);

    let mut dup = Builder::new();
    dup.strings = vec!["svg".to_string(), "svg".to_string()];
    dup.push_node(-1, 1, Some("svg"), None);
    let dup_words = encode_svg1(&dup.build()).unwrap();
    assert_eq!(decode_svg1(&dup_words).unwrap_err().code(), 113);

    // root tag != svg
    let mut b = Builder::new();
    b.push_node(-1, 1, Some("g"), None);
    let w = encode_svg1(&b.build()).unwrap();
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 117);

    // root parent != -1
    let mut w = words.clone();
    let node_off = w[5] as usize;
    w[node_off] = 0;
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 117);

    // child parent mismatch / attr flag mismatch / style flags / custom name
    let mut b = root_svg();
    b.push_node(0, 1, Some("g"), None);
    let mut w = encode_svg1(&b.build()).unwrap();
    let node_off = w[5] as usize;
    w[node_off + 16] = 1; // child row parent == row (1) is invalid (parent < row required)
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 116);

    let mut b = root_svg();
    b.push_attr(0, "fill", "red");
    let mut w = encode_svg1(&b.build()).unwrap();
    let attr_off = w[7] as usize;
    w[attr_off + 2] = 1; // colon flag on non-namespaced name
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 119);

    let mut b = root_svg();
    b.push_style(0, "fill", "red");
    let mut w = encode_svg1(&b.build()).unwrap();
    let style_off = w[9] as usize;
    w[style_off + 2] = 1;
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 120);

    let mut b = root_svg();
    b.push_custom(0, "--x", "red");
    let mut w = encode_svg1(&b.build()).unwrap();
    let custom_off = w[11] as usize;
    // point the custom name at string "svg" (not --name)
    let svg_id = 1u32;
    w[custom_off] = svg_id;
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 121);
}

#[test]
fn decode_rejects_u32_max_row_counts_without_wrapping() {
    let mut b = root_svg();
    b.push_attr(0, "fill", "red");
    b.push_style(0, "fill", "red");
    b.push_custom(0, "--x", "red");
    let words = encode_svg1(&b.build()).unwrap();
    let node_off = words[5] as usize;

    let mut w = words.clone();
    w[node_off + 6] = 1;
    w[node_off + 7] = u32::MAX;
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 116);

    let mut w = words.clone();
    w[node_off + 9] = 1;
    w[node_off + 10] = u32::MAX;
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 116);

    let mut w = words.clone();
    w[node_off + 11] = 1;
    w[node_off + 12] = u32::MAX;
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 116);

    let mut w = words.clone();
    w[node_off + 1] = 1;
    w[node_off + 2] = u32::MAX;
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 118);

    let doc = Svg1Doc::default();
    let row = Svg1Node {
        attr_start: 1,
        attr_count: u32::MAX,
        ..Default::default()
    };
    assert!(doc.node_attrs(&row).is_empty());
    assert!(doc.node_styles(&row).is_empty());
    assert!(doc.node_customs(&row).is_empty());
    assert!(doc.child_rows(&row).is_empty());
}

#[test]
fn decode_bounds_string_count_before_pool_reservations() {
    let base = encode_svg1(&minimal_doc()).unwrap();
    let pool_words = base[14];
    assert!(pool_words >= 1);
    for value in [
        pool_words + 1,
        0x0400_0000,
        0x1000_0000,
        0x7fff_ffff,
        0x8000_0000,
        0xffff_fffe,
        u32::MAX,
    ] {
        let mut w = base.clone();
        w[12] = value;
        let err = decode_svg1(&w).unwrap_err();
        assert_eq!(err.code(), 110, "stringCount {value:#x}");
        assert_eq!(err.name(), "STRING_POOL_SIZE_MISMATCH");
    }

    // stringCount == poolWords is still rejected when entries do not consume
    // the declared words (one entry cannot cover both words here).
    let mut w = base.clone();
    w[12] = pool_words;
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 110);

    // A rejected body leaves the session and shared wasm-ABI state usable.
    let mut session = SvgSession::new();
    let mut bad = base.clone();
    bad[12] = u32::MAX;
    assert_eq!(session.set_input_words(&bad), 110);
    assert_eq!(session.last_status(), 110);
    assert_eq!(session.set_input_words(&base), STATUS_OK);
    assert_eq!(session.serialize(), STATUS_OK);
    assert_eq!(
        std::str::from_utf8(session.output()).unwrap(),
        format!("<svg xmlns=\"{}\"/>", SVG_NS)
    );

    let handle = wasm_abi::air_svg_session_new();
    assert_ne!(handle, 0);
    assert_eq!(
        wasm_abi::air_svg_set_input(handle, bad.as_ptr(), bad.len() as u32),
        110
    );
    assert_eq!(wasm_abi::air_svg_last_status(handle), 110);
    assert_eq!(
        wasm_abi::air_svg_set_input(handle, base.as_ptr(), base.len() as u32),
        STATUS_OK
    );
    assert_eq!(wasm_abi::air_svg_serialize(handle), STATUS_OK);
    let other = wasm_abi::air_svg_session_new();
    assert_ne!(other, 0);
    assert_ne!(other, handle);
    assert_eq!(wasm_abi::air_svg_session_free(other), STATUS_OK);
    assert_eq!(wasm_abi::air_svg_session_free(handle), STATUS_OK);
}

#[test]
fn decode_rejects_tree_deeper_than_512() {
    let mut b = Builder::new();
    b.push_node(-1, 1, Some("svg"), None);
    let mut parent = 0i32;
    for _ in 1..=513 {
        let idx = b.push_node(parent, 1, Some("svg"), None) as i32;
        parent = idx;
    }
    let w = encode_svg1(&b.build()).unwrap();
    assert_eq!(decode_svg1(&w).unwrap_err().code(), 122);
}

// ---------- serializer ----------

#[test]
fn serialize_applies_root_dims_color_and_currentcolor() {
    let mut b = root_svg();
    let path = b.push_node(0, 1, Some("path"), None);
    b.push_attr(0, "viewBox", "0 0 24 12");
    b.push_attr(path, "fill", "currentColor");
    b.push_attr(path, "d", "M1 & 2");
    b.width = Some("48".to_string());
    b.color = Some("#123456".to_string());
    let out = serialize(&b.build());
    assert_eq!(
        out,
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 12\" width=\"48\" height=\"12\" color=\"#123456\"><path fill=\"#123456\" d=\"M1 &amp; 2\"/></svg>"
    );
}

#[test]
fn serialize_drops_script_and_event_attrs_and_escapes_text() {
    let mut b = root_svg();
    let script = b.push_node(0, 1, Some("script"), None);
    let _ = script;
    let text_node = b.push_node(0, 3, None, Some("a < b & c"));
    let _ = text_node;
    let rect = b.push_node(0, 1, Some("rect"), None);
    b.push_attr(0, "onload", "boot()");
    b.push_attr(rect, "onclick", "tap()");
    b.push_attr(rect, "width", "4");
    let out = serialize(&b.build());
    assert_eq!(
        out,
        "<svg xmlns=\"http://www.w3.org/2000/svg\">a &lt; b &amp; c<rect width=\"4\"/></svg>"
    );
}

#[test]
fn serialize_resolved_styles_and_custom_vars() {
    let mut b = root_svg();
    b.push_attr(0, "viewBox", "0 0 10 10");
    b.push_custom(0, "--paper", "#f3ead8");
    let path = b.push_node(0, 1, Some("path"), None);
    b.push_attr(path, "style", "fill: var(--paper); --local: #101010");
    b.push_style(path, "fill", "var(--paper)");
    b.push_style(path, "stroke", "currentColor");
    b.push_style(path, "opacity", "0.5");
    b.color = Some("#ff0000".to_string());
    let out = serialize(&b.build());
    assert!(out.contains("fill=\"#f3ead8\""), "resolved fill: {}", out);
    assert!(out.contains("stroke=\"#ff0000\""), "resolved stroke: {}", out);
    assert!(out.contains("opacity=\"0.5\""), "resolved opacity: {}", out);
    assert!(out.contains("style=\"--local: #101010\""), "inline style: {}", out);
}

#[test]
fn serialize_nested_svg_viewport_bakes_transform() {
    let mut b = root_svg();
    b.push_attr(0, "viewBox", "0 0 100 100");
    b.width = Some("100".to_string());
    b.height = Some("100".to_string());
    let nested = b.push_node(0, 1, Some("svg"), None);
    b.push_attr(nested, "x", "10");
    b.push_attr(nested, "y", "20");
    b.push_attr(nested, "width", "50");
    b.push_attr(nested, "height", "25");
    b.push_attr(nested, "viewBox", "0 0 10 10");
    b.push_attr(nested, "preserveAspectRatio", "xMidYMid meet");
    let rect = b.push_node(nested as i32, 1, Some("rect"), None);
    b.push_attr(rect, "width", "5");
    let out = serialize(&b.build());
    assert!(out.contains("<g transform=\"matrix(2.5 0 0 2.5 22.5 20)\">"), "{}", out);
    assert!(out.contains("<g clip-path=\"none\" overflow=\"hidden\"><rect width=\"5\"/></g></g>"), "{}", out);
    assert!(out.contains("width=\"50\" height=\"25\""), "{}", out);
    assert!(!out.contains("viewBox=\"0 0 10 10\""), "nested viewBox stripped: {}", out);
}

#[test]
fn serialize_style_element_gates_unsafe_css() {
    let mut b = root_svg();
    let style = b.push_node(0, 1, Some("style"), None);
    let bad = b.push_node(0, 1, Some("style"), None);
    b.push_node(style as i32, 3, None, Some(".ok { fill: url(#g); }"));
    b.push_node(bad as i32, 3, None, Some("@import 'evil.css';"));
    let out = serialize(&b.build());
    assert_eq!(
        out,
        "<svg xmlns=\"http://www.w3.org/2000/svg\"><style>.ok { fill: url(#g); }</style></svg>"
    );
}

#[test]
fn validate_options_maps_errors() {
    let mut b = root_svg();
    b.width = Some("wide".to_string());
    assert_eq!(validate_options(&b.build()).unwrap_err().code(), 200);
    let mut b = root_svg();
    b.height = Some("-5".to_string());
    assert_eq!(validate_options(&b.build()).unwrap_err().code(), 201);
    let mut b = root_svg();
    b.color = Some("javascript:alert(1)".to_string());
    assert_eq!(validate_options(&b.build()).unwrap_err().code(), 202);
    let mut b = root_svg();
    b.override_color = Some("currentColor".to_string());
    assert_eq!(validate_options(&b.build()).unwrap_err().code(), 203);
    let mut b = root_svg();
    b.color = Some("currentColor".to_string());
    let opts = validate_options(&b.build()).unwrap();
    assert_eq!(opts.color, None);
}

// ---------- CSS sanitizer units ----------

#[test]
fn text_and_number_helpers_match_js_semantics() {
    assert_eq!(js_trim("\u{feff} hi \u{00a0}"), "hi");
    assert_eq!(js_number_strict("0x10"), 16.0);
    assert_eq!(js_number_strict(" 1.5e2 "), 150.0);
    assert!(js_number_strict("1px").is_nan());
    assert!(js_number_strict("inf").is_nan());
    assert_eq!(js_round(2.5), 3.0);
    assert_eq!(js_round(-2.5), -2.0);
    assert_eq!(fmt_num(0.123456), "0.1235");
    assert_eq!(fmt_dim(50.0), "50");
    assert_eq!(fmt_dim(33.333333), "33.3333");
    assert_eq!(js_number_to_string(1e-7), "1e-7");
    assert_eq!(escape_text("a < b & c > d"), "a &lt; b &amp; c &gt; d");
    assert_eq!(escape_attr("a \"b\" & <c>"), "a &quot;b&quot; &amp; &lt;c>");
    assert_eq!(xml_safe_text("a\u{1}\u{b}\u{7f}\u{feff}\u{fdd0}b"), "a\u{feff}b");
    assert_eq!(kebab_to_camel("fill-opacity"), "fillOpacity");
}

#[test]
fn js_round_and_number_formatting_hold_large_value_parity() {
    // Math.round ties toward +Infinity; values >= 2^52 are already integers
    // and must be returned unchanged (the old floor(x + 0.5) rounded up).
    assert_eq!(js_round(8904419165528015.0), 8904419165528015.0);
    assert_eq!(js_round(5449278080426991.0), 5449278080426991.0);
    assert_eq!(js_round(4503599627370495.5), 4503599627370496.0);
    assert_eq!(js_round(0.49999999999999994), 0.0);
    assert_eq!(js_round(-0.5).to_bits(), (-0.0_f64).to_bits());
    assert_eq!(js_round(-0.3).to_bits(), (-0.0_f64).to_bits());
    assert_eq!(js_round(-2.5), -2.0);
    assert_eq!(js_round(2.5), 3.0);
    assert!(js_round(f64::NAN).is_nan());
    assert_eq!(js_round(f64::INFINITY), f64::INFINITY);
    assert_eq!(js_round(f64::NEG_INFINITY), f64::NEG_INFINITY);

    // fmtNum / fmtDim / fmtMatrixNum parity against V8 String(...) for
    // values whose x*10000 / x*1e6 product crosses 2^52.
    assert_eq!(fmt_num(890441916552.8015), "890441916552.8015");
    assert_eq!(fmt_dim(486399567867.1669), "486399567867.1669");
    assert_eq!(fmt_dim(662306022367.8303), "662306022367.8303");
    assert_eq!(fmt_dim(1e21), "1e+21");
    assert_eq!(fmt_dim(1.5e21), "1.5e+21");
    assert_eq!(fmt_num(1e21), "1.0000000000000001e+21");
    assert_eq!(fmt_matrix_num(5449278080.426991), "5449278080.426991");
    assert_eq!(fmt_matrix_num(13209374.515373), "13209374.515373");
    assert_eq!(fmt_matrix_num(-0.0000001), "0");
    // Integers above 2^53 must follow Number#toString shortest round-trip
    // digits, not the exact binary integer value.
    assert_eq!(js_number_to_string(815923816990107264.0), "815923816990107300");
    assert_eq!(js_number_to_string(407961908495053504.0), "407961908495053500");
    assert_eq!(js_number_to_string(1e20), "100000000000000000000");
    assert_eq!(fmt_dim(815923816990107264.0), "815923816990107300");
    // Exact shortest-digit ties follow ECMAScript round-half-even.
    assert_eq!(js_number_to_string(1344264530367879.25), "1344264530367879.2");
    assert_eq!(js_number_to_string(1344264530367880.25), "1344264530367880.2");
    assert_eq!(js_number_to_string(0.3), "0.3");
    assert_eq!(js_number_to_string(100.0), "100");
    assert_eq!(js_number_to_string(0.000001), "0.000001");
    assert_eq!(js_number_to_string(0.0000001), "1e-7");
    assert_eq!(js_number_to_string(-1344264530367879.25), "-1344264530367879.2");
}

#[test]
fn serialize_canonicalizes_required_extensions_attribute() {
    let mut b = root_svg();
    b.push_attr(0, "requiredextensions", "x");
    b.push_attr(0, "requiredfeatures", "y");
    let g = b.push_node(0, 1, Some("g"), None);
    b.push_attr(g, "REQUIREDEXTENSIONS", "z");
    let out = serialize(&b.build());
    assert!(
        out.contains("requiredExtensions=\"x\""),
        "lowercase attr must canonicalize to requiredExtensions: {out}"
    );
    assert!(
        out.contains("requiredFeatures=\"y\""),
        "requiredFeatures canonicalization: {out}"
    );
    assert!(
        out.contains("<g requiredExtensions=\"z\"/>"),
        "case-insensitive canonicalization: {out}"
    );
    assert!(!out.contains("requireExtensions"), "typo spelling must not be emitted: {out}");
}

#[test]
fn css_comment_strip_and_escape_decode() {
    assert_eq!(strip_css_comments("a/*x*/b"), "ab");
    assert_eq!(strip_css_comments("a/**/b"), "ab");
    assert_eq!(strip_css_comments("\"/*keep*/\" c"), "\"/*keep*/\" c");
    assert_eq!(strip_css_comments("url(x/*notcomment*/y)"), "url(x/*notcomment*/y)");
    assert_eq!(strip_css_comments("a/*unclosed"), "a");
    assert_eq!(decode_css_escapes("\\23 g"), "#g");
    assert_eq!(decode_css_escapes("\\75 rl(#g)"), "url(#g)");
    assert_eq!(decode_css_escapes("a\\\nb"), "ab");
    assert_eq!(decode_css_escapes("\\0"), "\u{fffd}");
    assert_eq!(decode_css_escapes("\\110000"), "\u{fffd}");
}

#[test]
fn css_url_scan_and_paint_sanitizer() {
    let scan = scan_css_urls("url(#g) url('https://e.example/x')");
    assert_eq!(scan.urls.len(), 2);
    assert!(!scan.malformed);
    assert_eq!(scan.urls[0].target, "#g");
    assert_eq!(scan.urls[1].target, "https://e.example/x");
    // malformed unquoted url (space breaks token)
    assert!(scan_css_urls("url(#a b)").malformed);
    // unquoted url() literal /* inside token is not a comment
    assert_eq!(scan_css_urls("url(a/*b)").urls[0].target, "a/*b");

    assert_eq!(sanitize_css_paint_value("red").as_deref(), Some("red"));
    assert_eq!(sanitize_css_paint_value(" url(#g) ").as_deref(), Some("url(#g)"));
    assert_eq!(sanitize_css_paint_value("url(https://e.example/x)").as_deref(), None);
    assert_eq!(sanitize_css_paint_value("url(https://e.example/x) #f80").as_deref(), None);
    assert_eq!(
        sanitize_resolved_presentation_value("fill", "url(https://e.example/x) #f80").as_deref(),
        Some("#f80")
    );
    assert_eq!(sanitize_css_paint_value("url(data:image/png;base64,AAAA)").as_deref(), Some("url(data:image/png;base64,AAAA)"));
    assert_eq!(sanitize_css_paint_value("red; background: blue").as_deref(), None);
    assert_eq!(sanitize_css_paint_value("expression(alert(1))").as_deref(), None);
    // Paint values reject raw backslashes; declaration values decode escapes.
    assert_eq!(sanitize_css_paint_value("\\75 rl(#g)").as_deref(), None);
    assert_eq!(
        sanitize_css_declaration_value("\\75 rl(#g)").as_deref(),
        Some("\\75 rl(#g)")
    );
    assert_eq!(
        sanitize_css_declaration_value("\\75 rl(https://e.example/x)").as_deref(),
        None
    );
    assert_eq!(sanitize_css_paint_value("red /* c */").as_deref(), None);

    assert!(is_safe_fragment_url("#a"));
    assert!(is_safe_fragment_url("#a b") == false);
    assert!(is_safe_data_image_url("data:image/png;base64,AA"));
    assert!(!is_safe_data_image_url("data:text/html,<x>"));
    assert!(is_safe_data_font_url("data:font/woff2;base64,AA"));
    assert!(is_safe_data_font_url("data:application/font-woff;base64,AA"));
    assert!(!is_safe_url_attr_value("javascript:alert(1)"));
    assert!(is_safe_url_attr_value("  #frag"));
    assert!(is_safe_url_attr_value("data:image/svg+xml,<svg/>") == false);
}

#[test]
fn css_resource_functions_and_attr_values() {
    assert!(css_resource_functions_are_safe("image-set(url(#a) 1x, url(data:image/png;base64,AA) 2x)"));
    assert!(!css_resource_functions_are_safe("image-set(url(https://e.example/x) 1x)"));
    assert!(css_resource_functions_are_safe("-webkit-image-set('#a' 1x)"));
    assert!(!css_resource_functions_are_safe("image('https://e.example/x')"));
    assert!(css_resource_functions_are_safe("type(image/png)"));
    assert!(css_resource_functions_are_safe("src(url(#a))"));
    assert!(!css_resource_functions_are_safe("src(url(https://e.example/x))"));

    assert!(is_safe_attr_value_clean("data-x", "hello world"));
    assert!(is_safe_attr_value_clean("data-x", "a/*comment*/b"));
    assert!(!is_safe_attr_value_clean("data-x", "javascript:alert(1)"));
    assert!(is_safe_attr_value_clean("data-x", "a/*vbscript:*/b"));
    assert!(!is_safe_attr_value_clean("xml:base", "https://e.example/"));
    assert!(is_safe_attr_value_clean("fill", "red"));
    assert!(!is_safe_attr_value_clean("fill", "expression(alert(1))"));
    assert!(!is_safe_attr_value_clean("href", "https://e.example/x"));
    assert!(is_safe_attr_value_clean("href", "#frag"));
    assert!(is_safe_attr_value_clean("data-x", "url(image-set(https://e.example/x))") == false);
}

#[test]
fn var_tokens_resolve_cycles_fallbacks_and_strict_mode() {
    let mut scope: HashMap<String, String> = HashMap::new();
    scope.insert("--a".to_string(), "var(--b)".to_string());
    scope.insert("--b".to_string(), "var(--a)".to_string());
    scope.insert("--paper".to_string(), "#f3ead8".to_string());
    scope.insert("--o".to_string(), "0.5".to_string());
    let resolve = |v: &str, strict: bool| {
        let mut active = Vec::new();
        resolve_var_tokens(v, Some(&scope), 0, &mut active, strict)
    };
    assert_eq!(resolve("var(--paper)", false), "#f3ead8");
    assert_eq!(resolve("var(--a)", false), "var(--a)");
    assert_eq!(resolve("var(--b, #fff)", false), "var(--b)");
    assert_eq!(resolve("var(--missing, var(--paper))", false), "#f3ead8");
    assert_eq!(resolve("var(--missing, #f80)", false), "var(--missing, #f80)");
    assert_eq!(resolve("var(--missing, #f80)", true), "#f80");
    assert_eq!(resolve("var(--o, 0.7)", true), "0.5");
    assert_eq!(resolve("var(--missing, 0.7)", true), "0.7");
    assert_eq!(resolve("pre var(--paper) post", false), "pre #f3ead8 post");
}

#[test]
fn strict_fold_and_paint_helpers() {
    assert!(is_valid_strict_fold_value("stroke-linecap", "round"));
    assert!(!is_valid_strict_fold_value("stroke-linecap", "bogus"));
    assert!(is_valid_strict_fold_value("stroke-width", "2.5px"));
    assert!(!is_valid_strict_fold_value("stroke-width", "bogus-value-xyz"));
    assert!(is_valid_strict_fold_value("stroke-dasharray", "2 2"));
    assert!(is_valid_strict_fold_value("stroke-dasharray", "none"));
    assert!(is_valid_strict_fold_value("font-size", "12px"));
    assert!(is_valid_strict_fold_value("font-size", "calc(1px + 2px)"));
    assert!(is_valid_strict_fold_value("vector-effect", "non-scaling-stroke"));
    assert!(is_valid_strict_fold_value("letter-spacing", "normal"));
    assert!(!is_valid_strict_fold_value("letter-spacing", "wide"));

    assert_eq!(parse_opacity_value("50%"), Some(0.5));
    assert_eq!(parse_opacity_value("2"), Some(1.0));
    assert_eq!(parse_opacity_value("-1"), Some(0.0));
    assert_eq!(parse_opacity_value("abc"), None);
    assert_eq!(parse_opacity_value("50.5%"), Some(0.505));

    assert_eq!(bake_current_color("fill: currentColor", "#123456"), "fill: #123456");
    assert_eq!(bake_current_color("url(#currentColor) currentColor", "#123456"), "url(#currentColor) #123456");
    assert_eq!(bake_current_color("\"currentColor\" currentColor", "#123456"), "\"currentColor\" #123456");
    assert_eq!(
        bake_current_color("var(--x, currentColor)", "#123456"),
        "var(--x, #123456)"
    );

    let split = split_opaque_paint_color("rgba(255, 0, 0, 0.5)").unwrap();
    assert_eq!(split, ("rgb(255, 0, 0)".to_string(), 0.5));
    let split = split_opaque_paint_color("#ff000080").unwrap();
    assert_eq!(split.0, "#ff0000");
    assert!((split.1 - 128.0 / 255.0).abs() < 1e-12);
    let split = split_opaque_paint_color("#f008").unwrap();
    assert_eq!(split.0, "#ff0000");
    assert!((split.1 - 136.0 / 255.0).abs() < 1e-12);
    let split = split_opaque_paint_color("hsla(120, 100%, 25%, 0.5)").unwrap();
    assert_eq!(split, ("rgb(0, 128, 0)".to_string(), 0.5));
    assert!(split_opaque_paint_color("rgb(1, 2, 3)").is_none());
    assert!(split_opaque_paint_color("#ff0000").is_none());
    assert_eq!(is_current_color_value(" currentColor "), true);
}

#[test]
fn style_rewriters_substitute_vars_and_paint_fallbacks() {
    let mut scope: HashMap<String, String> = HashMap::new();
    scope.insert("--paper".to_string(), "#f3ead8".to_string());
    let css = ".icon { fill: var(--paper); stroke: url(https://e.example/x) #f80; }";
    let rewritten = rewrite_style_var_tokens(css, &scope);
    assert!(rewritten.contains("fill: #f3ead8"), "{}", rewritten);
    let rewritten2 = rewrite_style_paint_fallbacks(&rewritten);
    assert!(rewritten2.contains("stroke: #f80"), "{}", rewritten2);
    let keep = rewrite_style_var_tokens(".x { fill: var(--missing, #f00); }", &scope);
    assert_eq!(keep, ".x { fill: var(--missing, #f00); }");

    assert_eq!(is_wide_keyword("Initial"), true);
    assert!(recover_paint_server_fallback("url(https://e.example/x) #f80").is_some());
    assert!(recover_paint_server_fallback("url(#g) #f80").is_none());
    assert_eq!(
        sanitize_resolved_presentation_value("font-family", "\"Segoe UI\", Arial"),
        Some("\"Segoe UI\", Arial".to_string())
    );
}

#[test]
fn session_native_state_machine() {
    let mut session = SvgSession::new();
    assert_eq!(session.serialize(), STATUS_INPUT_NOT_SET);
    assert_eq!(session.last_status(), STATUS_INPUT_NOT_SET);

    let words = encode_svg1(&minimal_doc()).unwrap();
    assert_eq!(session.set_input_words(&words), STATUS_OK);
    assert_eq!(session.serialize(), STATUS_OK);
    assert_eq!(std::str::from_utf8(session.output()).unwrap(), format!("<svg xmlns=\"{}\"/>", SVG_NS));

    let mut bad = words.clone();
    bad[0] = 0;
    assert_eq!(session.set_input_words(&bad), 100);
    assert_eq!(session.last_status(), 100);
    // previous snapshot still serializes
    assert_eq!(session.serialize(), STATUS_OK);
    assert_eq!(std::str::from_utf8(session.output()).unwrap(), format!("<svg xmlns=\"{}\"/>", SVG_NS));
}

#[test]
fn wasm_abi_raw_pointer_path_works_natively() {
    let words = encode_svg1(&minimal_doc()).unwrap();
    let handle = wasm_abi::air_svg_session_new();
    assert_ne!(handle, 0);
    assert_eq!(wasm_abi::air_svg_abi_version(), 1);
    assert_eq!(wasm_abi::air_svg_serialize(handle), STATUS_INPUT_NOT_SET);
    assert_eq!(
        wasm_abi::air_svg_set_input(handle, std::ptr::null(), 4),
        STATUS_INVALID_ARGUMENT
    );
    assert_eq!(wasm_abi::air_svg_set_input(handle, words.as_ptr(), words.len() as u32), STATUS_OK);
    assert_eq!(wasm_abi::air_svg_serialize(handle), STATUS_OK);
    let len = wasm_abi::air_svg_output_len(handle) as usize;
    let ptr = wasm_abi::air_svg_output_ptr(handle);
    assert!(!ptr.is_null());
    let out = unsafe { std::slice::from_raw_parts(ptr, len) };
    assert_eq!(std::str::from_utf8(out).unwrap(), format!("<svg xmlns=\"{}\"/>", SVG_NS));
    assert_eq!(wasm_abi::air_svg_last_status(handle), STATUS_OK);
    // Oversized word counts fail closed with typed 123 (INPUT_TOO_LARGE)
    // before any pointer read or allocation; the stored snapshot survives.
    let too_many = (SVG1_MAX_INPUT_BYTES / 4 + 1) as u32;
    assert_eq!(wasm_abi::air_svg_set_input(handle, words.as_ptr(), too_many), 123);
    assert_eq!(wasm_abi::air_svg_last_status(handle), 123);
    assert_eq!(wasm_abi::air_svg_set_input(handle, words.as_ptr(), u32::MAX), 123);
    assert_eq!(wasm_abi::air_svg_serialize(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_svg_session_free(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_svg_session_free(handle), STATUS_BAD_HANDLE);
    assert!(wasm_abi::air_svg_output_ptr(handle).is_null());
    assert_eq!(wasm_abi::air_svg_serialize(handle), STATUS_BAD_HANDLE);
    assert_eq!(wasm_abi::air_svg_last_status(handle), STATUS_BAD_HANDLE);

    // staging cap: 64 MiB ok-bounded, above cap fails closed
    assert_eq!(wasm_abi::air_svg_input_ensure(64 * 1024 * 1024 + 4), std::ptr::null_mut());
    assert!(!wasm_abi::air_svg_input_ensure(16).is_null());
}

#[cfg(feature = "core-embed")]
#[test]
fn core_embed_surface_matches_namespace_contract() {
    assert_eq!(core_embed::NAMESPACE_PREFIX, "air_svg_");
    assert_eq!(core_embed::ABI_VERSION, 1);
    assert_eq!(core_embed::CAPABILITY_BIT, 0x200);
    assert_eq!(core_embed::EXPORT_FUNCTION_COUNT, 9);
    assert_eq!(core_embed::EXPORT_FUNCTION_NAMES.len(), 9);
    assert_eq!(core_embed::EXPORT_FUNCTION_NAMES, core_embed::EXPORTS);
    assert_eq!(core_embed::STANDALONE_WASM_EXPORT_COUNT, 12);
    assert_eq!(core_embed::WASM_IMPORT_COUNT, 0);
    let mut sorted = core_embed::EXPORT_FUNCTION_NAMES.to_vec();
    sorted.sort();
    assert_eq!(core_embed::EXPORT_FUNCTION_NAMES.to_vec(), sorted, "export list is sorted");
    for name in core_embed::EXPORT_FUNCTION_NAMES {
        assert!(name.starts_with("air_svg_"), "{name}");
    }
    core_embed::init();
    assert_eq!(core_embed::abi_version(), 1);
    let h = core_embed::session_new();
    assert_ne!(h, 0);
    assert!(core_embed::session_free(h));
}
