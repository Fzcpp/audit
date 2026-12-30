// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
// Phase C Rust layout semantics: M1503 (Flexbox automatic minimum size,
// overflow: clip non-scrollable, section 9.7 freeze redistribution) and
// M1505 (block margin collapse / collapse-through / boundaries, inline strut,
// shared baseline alignment and vertical-align values).

use super::run_nodes;
use crate::input::{FontMetrics, InlineEntry, Node, TextMetrics, Viewport};
use serde_json::json;

fn expand_four(value: &str, prefix: &str) -> Option<Vec<(String, String)>> {
    let parts: Vec<&str> = value.split_whitespace().collect();
    let (t, r, b, l) = match parts.as_slice() {
        [a] => (*a, *a, *a, *a),
        [a, b] => (*a, *b, *a, *b),
        [a, b, c] => (*a, *b, *c, *b),
        [a, b, c, d] => (*a, *b, *c, *d),
        _ => return None,
    };
    let cap = |name: &str| format!("{prefix}{name}");
    Some(vec![
        (cap("Top"), t.to_string()),
        (cap("Right"), r.to_string()),
        (cap("Bottom"), b.to_string()),
        (cap("Left"), l.to_string()),
    ])
}

fn norm_style(value: serde_json::Value) -> serde_json::Value {
    let Some(map) = value.as_object() else { return value; };
    let mut out = serde_json::Map::new();
    for (key, item) in map {
        if key == "padding" || key == "margin" || key == "border" {
            let text = match item {
                serde_json::Value::String(text) => text.clone(),
                serde_json::Value::Number(number) => number.to_string(),
                _ => item.to_string(),
            };
            let prefix = match key.as_str() {
                "padding" => "padding",
                "margin" => "margin",
                "border" => "border",
                _ => "",
            };
            if key == "border" {
                if let Some(parts) = expand_four(&text, "border") {
                    for (name, val) in parts {
                        out.insert(format!("{}{}", name, "Width"), serde_json::Value::String(val));
                    }
                    continue;
                }
            } else if let Some(parts) = expand_four(&text, prefix) {
                for (name, val) in parts {
                    out.insert(name, serde_json::Value::String(val));
                }
                continue;
            }
        }
        let normalized = match item {
            serde_json::Value::Number(number) => serde_json::Value::String(number.to_string()),
            _ => item.clone(),
        };
        out.insert(key.clone(), normalized);
    }
    serde_json::Value::Object(out)
}

fn base_node(path: &str, parent: Option<&str>, style: serde_json::Value) -> Node {
    Node {
        path: path.to_string(),
        parent: parent.map(|value| value.to_string()),
        tag: "div".to_string(),
        text: String::new(),
        style: norm_style(style),
        text_metrics: None,
        inline: None,
        font_metrics: None,
        first_line: None,
        intrinsic: None,
        col_span: 1,
        row_span: 1,
        order_index: 0,
        transform_containing_block: false,
    }
}

fn text_node_with_advances(
    path: &str,
    parent: Option<&str>,
    text: &str,
    style: serde_json::Value,
    advances: &[f32],
    fs: f32,
    line_h: f32,
) -> Node {
    let width: f32 = advances.iter().sum();
    let ascent = (line_h - fs) / 2.0 + 0.8 * fs;
    let descent = line_h - ascent;
    let mut node = base_node(path, parent, style);
    node.text = text.to_string();
    node.text_metrics = Some(TextMetrics {
        width,
        ascent,
        descent,
        normal_line_height: Some(line_h),
        x_height: 0.0,
        strut_ascent: ascent,
        line_ascent: ascent,
        line_box_height: line_h,
    });
    node.font_metrics = Some(FontMetrics {
        ascent,
        descent,
        strut_ascent: ascent,
        normal_line_height: Some(line_h),
        line_ascent: ascent,
        line_box_height: line_h,
        primary_normal_line_height: Some(line_h),
        primary_line_ascent: Some(ascent),
    });
    node.inline = Some(vec![InlineEntry::Text {
        width,
        ascent,
        descent,
        normal_line_height: Some(line_h),
        trim_width: Some(width),
        strut_ascent: ascent,
        text: Some(text.to_string()),
        text_offset: Some(0),
        advances: Some(advances.to_vec()),
        soft_hyphen_advance: None,
        line_ascent: ascent,
        line_box_height: line_h,
        advance_only: false,
        natural_line_height: Some(line_h),
        first_line: None,
    }]);
    node
}

fn text_node(
    path: &str,
    parent: Option<&str>,
    text: &str,
    style: serde_json::Value,
    width: f32,
    fs: f32,
    line_h: f32,
) -> Node {
    let count = text.chars().count().max(1);
    let adv = width / count as f32;
    let advances = vec![adv; count];
    text_node_with_advances(path, parent, text, style, &advances, fs, line_h)
}

fn run(viewport: &Viewport, nodes: &[Node]) -> crate::input::Response {
    run_nodes(viewport, nodes)
}

fn box_at<'a>(resp: &'a crate::input::Response, path: &str) -> &'a crate::input::Box0 {
    resp.nodes.iter().find(|node| node.path == path).unwrap_or_else(|| panic!("missing box {path}"))
}

fn assert_rect(resp: &crate::input::Response, path: &str, expected: [f32; 4], eps: f32) {
    let actual = box_at(resp, path).rect;
    for i in 0..4 {
        assert!(
            (actual[i] - expected[i]).abs() <= eps,
            "{path}[{i}]: expected {}, got {} (actual rect {:?})",
            expected[i], actual[i], actual
        );
    }
}

fn assert_close(actual: f32, expected: f32, eps: f32, what: &str) {
    assert!(
        (actual - expected).abs() <= eps,
        "{what}: expected {expected}, got {actual}"
    );
}

fn flex_row_children(root_style: serde_json::Value, items: Vec<(&str, serde_json::Value)>) -> Vec<Node> {
    let mut nodes = vec![base_node("root", None, root_style)];
    for (name, style) in items {
        nodes.push(base_node(name, Some("root"), style));
    }
    nodes
}

// ---------------------------------------------------------------------------
// M1503: row flex automatic minimum + overflow clip pairing
// ---------------------------------------------------------------------------

#[test]
fn m1503_row_auto_min_content_floor_and_min_width_zero() {
    let mk = |name: &str, spec: serde_json::Value, np: &str, ns: serde_json::Value| -> Vec<Node> {
        let node = base_node(name, Some("root"), spec);
        let child = text_node(np, Some(name), "ABCDEFGHIJKLMNOP", ns, 160.0, 16.0, 20.0);
        vec![node, child]
    };
    let root = base_node(
        "root",
        None,
        json!({"display":"flex","width":"300px","alignItems":"flex-start"}),
    );
    let mut nodes = vec![root];
    nodes.extend(mk(
        "a",
        json!({"height":"10px"}),
        "ta",
        json!({"display":"inline","whiteSpace":"nowrap"}),
    ));
    nodes.extend(mk(
        "b",
        json!({"height":"10px"}),
        "tb",
        json!({"display":"inline","whiteSpace":"nowrap"}),
    ));
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 160.0, 10.0], 0.01);
    assert_rect(&resp, "b", [160.0, 0.0, 160.0, 10.0], 0.01);

    // min-width:0 lets both shrink to 150/150.
    let mut nodes2 = vec![base_node(
        "root",
        None,
        json!({"display":"flex","width":"300px","alignItems":"flex-start"}),
    )];
    let mut a = base_node("a", Some("root"), json!({"height":"10px","minWidth":"0px"}));
    a.text = String::new();
    nodes2.push(a);
    nodes2.push(text_node(
        "ta",
        Some("a"),
        "ABCDEFGHIJKLMNOP",
        json!({"display":"inline","whiteSpace":"nowrap"}),
        160.0,
        16.0,
        20.0,
    ));
    let mut b = base_node("b", Some("root"), json!({"height":"10px","minWidth":"0px"}));
    b.text = String::new();
    nodes2.push(b);
    nodes2.push(text_node(
        "tb",
        Some("b"),
        "ABCDEFGHIJKLMNOP",
        json!({"display":"inline","whiteSpace":"nowrap"}),
        160.0,
        16.0,
        20.0,
    ));
    let resp2 = run(&Viewport { width: 800.0, height: 600.0 }, &nodes2);
    assert_rect(&resp2, "a", [0.0, 0.0, 150.0, 10.0], 0.01);
    assert_rect(&resp2, "b", [150.0, 0.0, 150.0, 10.0], 0.01);
}

#[test]
fn m1503_row_overflow_clip_is_not_scroll_container() {
    let build = |item_style: serde_json::Value| -> Vec<Node> {
        let mut nodes = vec![base_node(
            "root",
            None,
            json!({"display":"flex","width":"300px","alignItems":"flex-start"}),
        )];
        for (name, tname) in [("a", "ta"), ("b", "tb")] {
            nodes.push(base_node(name, Some("root"), item_style.clone()));
            nodes.push(text_node(
                tname,
                Some(name),
                "ABCDEFGHIJKLMNOP",
                json!({"display":"inline","whiteSpace":"nowrap"}),
                160.0,
                16.0,
                20.0,
            ));
        }
        nodes
    };
    for overflow in ["hidden", "scroll", "auto"] {
        let resp = run(
            &Viewport { width: 800.0, height: 600.0 },
            &build(json!({"height":"10px","overflow":overflow})),
        );
        assert_rect(&resp, "a", [0.0, 0.0, 150.0, 10.0], 0.01);
        assert_rect(&resp, "b", [150.0, 0.0, 150.0, 10.0], 0.01);
    }
    for spec in [
        json!({"height":"10px","overflow":"clip"}),
        json!({"height":"10px","overflowY":"clip"}),
    ] {
        let resp = run(&Viewport { width: 800.0, height: 600.0 }, &build(spec));
        assert_rect(&resp, "a", [0.0, 0.0, 160.0, 10.0], 0.01);
        assert_rect(&resp, "b", [160.0, 0.0, 160.0, 10.0], 0.01);
    }
    // Cross-axis hidden pairs visible/clip main axis to auto (scroll container).
    let resp = run(
        &Viewport { width: 800.0, height: 600.0 },
        &build(json!({"height":"10px","overflowY":"hidden"})),
    );
    assert_rect(&resp, "a", [0.0, 0.0, 150.0, 10.0], 0.01);
    assert_rect(&resp, "b", [150.0, 0.0, 150.0, 10.0], 0.01);
    // main clip + cross hidden computes main to hidden -> scroll container.
    let resp = run(
        &Viewport { width: 800.0, height: 600.0 },
        &build(json!({"height":"10px","overflowX":"clip","overflowY":"hidden"})),
    );
    assert_rect(&resp, "a", [0.0, 0.0, 150.0, 10.0], 0.01);
}

#[test]
fn m1503_row_clip_item_keeps_content_min_in_narrow_container() {
    let nodes = vec![
        base_node("root", None, json!({"display":"flex","width":"100px","alignItems":"flex-start"})),
        base_node("item", Some("root"), json!({"overflow":"clip"})),
        base_node("child", Some("item"), json!({"width":"150px","height":"50px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "item", [0.0, 0.0, 150.0, 50.0], 0.01);
}

// ---------------------------------------------------------------------------
// M1503: row sizing capping rules (specified size / max width / min width)
// ---------------------------------------------------------------------------

#[test]
fn m1503_row_auto_min_flex_basis_and_width_capping() {
    // flex-basis:30px does not cap the auto minimum; width:30px does.
    let build = |a_style: serde_json::Value, b_style: serde_json::Value, c_style: serde_json::Value, d_style: serde_json::Value| -> Vec<Node> {
        let mut nodes = vec![base_node("root", None, json!({"display":"flex","width":"300px","alignItems":"flex-start"}))];
        nodes.push(base_node("a", Some("root"), a_style));
        nodes.push(text_node("ta", Some("a"), "ABCDEFGHIJKLMNOP", json!({"display":"inline","whiteSpace":"nowrap"}), 160.0, 16.0, 20.0));
        nodes.push(base_node("b", Some("root"), b_style));
        nodes.push(text_node("tb", Some("b"), "ABCDEFGHIJKLMNOP", json!({"display":"inline","whiteSpace":"nowrap"}), 160.0, 16.0, 20.0));
        nodes.push(base_node("c", Some("root"), c_style));
        nodes.push(text_node("tc", Some("c"), "ABCDEFGHIJKLMNOP", json!({"display":"inline","whiteSpace":"nowrap"}), 160.0, 16.0, 20.0));
        nodes.push(base_node("d", Some("root"), d_style));
        nodes.push(text_node("td", Some("d"), "ABCDEFGHIJKLMNOP", json!({"display":"inline","whiteSpace":"nowrap"}), 160.0, 16.0, 20.0));
        nodes
    };
    let nodes = build(
        json!({"height":"10px","flexShrink":1,"flexBasis":"30px"}),
        json!({"height":"10px","flexShrink":1,"flexBasis":"30px"}),
        json!({"height":"10px","width":"30px"}),
        json!({"height":"10px","width":"30px"}),
    );
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    // container 300: width:30 siblings leave room; a/b min-content still 160.
    assert_rect(&resp, "a", [0.0, 0.0, 160.0, 10.0], 0.01);
    assert_rect(&resp, "b", [160.0, 0.0, 160.0, 10.0], 0.01);
    assert_rect(&resp, "c", [320.0, 0.0, 30.0, 10.0], 0.01);
    assert_rect(&resp, "d", [350.0, 0.0, 30.0, 10.0], 0.01);
}

#[test]
fn m1503_row_min_max_width_and_explicit_min_floor() {
    // width:120 caps 180px content; min-width:0 sibling absorbs rest (200 container).
    let make_capped = |container_w: &str| -> Vec<Node> {
        vec![
            base_node("root", None, json!({"display":"flex","width":container_w,"alignItems":"flex-start"})),
            base_node("a", Some("root"), json!({"height":"10px","width":"120px"})),
            text_node("ta", Some("a"), "ABCDEFGHIJKLMNOPQR", json!({"display":"inline","whiteSpace":"nowrap"}), 180.0, 16.0, 20.0),
            base_node("b", Some("root"), json!({"height":"10px","minWidth":"0px"})),
            text_node("tb", Some("b"), "ABCDEFGHIJKLMNOPQR", json!({"display":"inline","whiteSpace":"nowrap"}), 180.0, 16.0, 20.0),
        ]
    };
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &make_capped("200px"));
    assert_rect(&resp, "a", [0.0, 0.0, 120.0, 10.0], 0.01);
    assert_rect(&resp, "b", [120.0, 0.0, 80.0, 10.0], 0.01);

    // width:180 above 50px content does not raise the floor.
    let nodes = vec![
        base_node("root", None, json!({"display":"flex","width":"110px","alignItems":"flex-start"})),
        base_node("a", Some("root"), json!({"height":"10px","width":"180px"})),
        text_node("ta", Some("a"), "ABCDE", json!({"display":"inline","whiteSpace":"nowrap"}), 50.0, 16.0, 20.0),
        base_node("b", Some("root"), json!({"height":"10px"})),
        text_node("tb", Some("b"), "ABCDEFGHI", json!({"display":"inline","whiteSpace":"nowrap"}), 90.0, 16.0, 20.0),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 50.0, 10.0], 0.01);
    assert_rect(&resp, "b", [50.0, 0.0, 90.0, 10.0], 0.01);

    // max-width:60 clamps a 140px content minimum; sibling stays 20.
    let nodes = vec![
        base_node("root", None, json!({"display":"flex","width":"300px","alignItems":"flex-start"})),
        base_node("a", Some("root"), json!({"height":"10px","maxWidth":"60px"})),
        text_node("ta", Some("a"), "ABCDEFGHIJKLMN", json!({"display":"inline","whiteSpace":"nowrap"}), 140.0, 16.0, 20.0),
        base_node("b", Some("root"), json!({"height":"10px"})),
        text_node("tb", Some("b"), "AB", json!({"display":"inline","whiteSpace":"nowrap"}), 20.0, 16.0, 20.0),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 60.0, 10.0], 0.01);
    assert_rect(&resp, "b", [60.0, 0.0, 20.0, 10.0], 0.01);

    // percentage max-width resolves against the definite 200px container.
    let mut nodes = vec![
        base_node("root", None, json!({"display":"flex","width":"200px","alignItems":"flex-start"})),
    ];
    for (name, tname) in [("a", "ta"), ("b", "tb")] {
        nodes.push(base_node(name, Some("root"), json!({"height":"10px","maxWidth":"50%"})));
        nodes.push(text_node(tname, Some(name), "ABCDEFGHIJKLMN", json!({"display":"inline","whiteSpace":"nowrap"}), 140.0, 16.0, 20.0));
    }
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "b", [100.0, 0.0, 100.0, 10.0], 0.01);

    // explicit min-width replaces the automatic minimum.
    let nodes = vec![
        base_node("root", None, json!({"display":"flex","width":"300px","alignItems":"flex-start"})),
        base_node("a", Some("root"), json!({"height":"10px","minWidth":"120px"})),
        text_node("ta", Some("a"), "ABCDEFGHIJKLMNOP", json!({"display":"inline","whiteSpace":"nowrap"}), 160.0, 16.0, 20.0),
        base_node("b", Some("root"), json!({"height":"10px"})),
        text_node("tb", Some("b"), "ABCDEFGHIJKLMNOP", json!({"display":"inline","whiteSpace":"nowrap"}), 160.0, 16.0, 20.0),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 140.0, 10.0], 0.01);
    assert_rect(&resp, "b", [140.0, 0.0, 160.0, 10.0], 0.01);
}

// ---------------------------------------------------------------------------
// M1503: section 9.7 grow/shrink freeze redistribution + fractional cap
// ---------------------------------------------------------------------------

#[test]
fn m1503_section_9_7_grow_freeze_redistributes_from_unclamped_flex_base() {
    // 300px container, basis 0, grow 1: free space 300 (not 300 - min) => 150/150.
    let make = |container: &str, min_a: f32, min_b: f32| -> Vec<Node> {
        let mut nodes = vec![base_node("root", None, json!({"display":"flex","width":container,"alignItems":"flex-start"}))];
        nodes.push(base_node("a", Some("root"), json!({"height":"10px","flexGrow":1,"flexBasis":"0px"})));
        nodes.push(text_node("ta", Some("a"), "ABCDEFGHIJ", json!({"display":"inline","whiteSpace":"nowrap"}), min_a, 16.0, 20.0));
        nodes.push(base_node("b", Some("root"), json!({"height":"10px","flexGrow":1,"flexBasis":"0px","minWidth":"0px"})));
        nodes.push(text_node("tb", Some("b"), if min_b > 0.0 { "ABCDEFGHIJKLMNOP" } else { "ABCDEFGHIJKLMNOP" }, json!({"display":"inline","whiteSpace":"nowrap"}), min_b.max(100.0), 16.0, 20.0));
        nodes
    };
    let _ = make;
    // 300px: a content 100 (auto min 100), b min-width:0 => grow 150/150.
    let nodes = vec![
        base_node("root", None, json!({"display":"flex","width":"300px","alignItems":"flex-start"})),
        base_node("a", Some("root"), json!({"height":"10px","flexGrow":1,"flexBasis":"0px"})),
        text_node("ta", Some("a"), "ABCDEFGHIJ", json!({"display":"inline","whiteSpace":"nowrap"}), 100.0, 16.0, 20.0),
        base_node("b", Some("root"), json!({"height":"10px","flexGrow":1,"flexBasis":"0px","minWidth":"0px"})),
        text_node("tb", Some("b"), "ABCDEFGHIJ", json!({"display":"inline","whiteSpace":"nowrap"}), 100.0, 16.0, 20.0),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 150.0, 10.0], 0.01);
    assert_rect(&resp, "b", [150.0, 0.0, 150.0, 10.0], 0.01);

    // 250px: first pass target 125 < 160 min -> freeze at 160, remaining 90 to min-width:0 sibling.
    let nodes = vec![
        base_node("root", None, json!({"display":"flex","width":"250px","alignItems":"flex-start"})),
        base_node("a", Some("root"), json!({"height":"10px","flexGrow":1,"flexBasis":"0px"})),
        text_node("ta", Some("a"), "ABCDEFGHIJKLMNOP", json!({"display":"inline","whiteSpace":"nowrap"}), 160.0, 16.0, 20.0),
        base_node("b", Some("root"), json!({"height":"10px","flexGrow":1,"flexBasis":"0px","minWidth":"0px"})),
        text_node("tb", Some("b"), "ABCDEFGHIJKLMNOP", json!({"display":"inline","whiteSpace":"nowrap"}), 160.0, 16.0, 20.0),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 160.0, 10.0], 0.01);
    assert_rect(&resp, "b", [160.0, 0.0, 90.0, 10.0], 0.01);
}

#[test]
fn m1503_section_9_7_fractional_factor_and_fixed_shrink_zero() {
    // flex-grow 0.5 in 400px container: capped share = 200.
    let nodes = vec![
        base_node("root", None, json!({"display":"flex","width":"400px","alignItems":"flex-start"})),
        base_node("a", Some("root"), json!({"height":"10px","flexGrow":0.5,"flexBasis":"0px"})),
        text_node("ta", Some("a"), "AB", json!({"display":"inline","whiteSpace":"nowrap"}), 20.0, 16.0, 20.0),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 200.0, 10.0], 0.01);

    // flex-shrink 0.5 with 160px basis in 100px container: 160 - 30 = 130.
    let nodes = vec![
        base_node("root", None, json!({"display":"flex","width":"100px","alignItems":"flex-start"})),
        base_node("a", Some("root"), json!({"height":"10px","width":"160px","flexShrink":0.5,"minWidth":"0px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 130.0, 10.0], 0.01);

    // flex-shrink:0 keeps base 160 while min-width:0 sibling absorbs overflow.
    let nodes = vec![
        base_node("root", None, json!({"display":"flex","width":"200px","alignItems":"flex-start"})),
        base_node("a", Some("root"), json!({"height":"10px","width":"160px","flexShrink":0})),
        base_node("b", Some("root"), json!({"height":"10px","width":"160px","minWidth":"0px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 160.0, 10.0], 0.01);
    assert_rect(&resp, "b", [160.0, 0.0, 40.0, 10.0], 0.01);
}

#[test]
fn m1503_column_auto_min_and_overflow_clip() {
    let make_column = |item_style: serde_json::Value, container_h: &str| -> Vec<Node> {
        let mut nodes = vec![base_node(
            "root",
            None,
            json!({"display":"flex","flexDirection":"column","width":"200px","height":container_h}),
        )];
        for (name, cname) in [("a", "ca"), ("b", "cb")] {
            nodes.push(base_node(name, Some("root"), item_style.clone()));
            nodes.push(base_node(cname, Some(name), json!({"height":"80px"})));
        }
        nodes
    };
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &make_column(json!({"width":"50px"}), "100px"));
    assert_rect(&resp, "a", [0.0, 0.0, 50.0, 80.0], 0.01);
    assert_rect(&resp, "b", [0.0, 80.0, 50.0, 80.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 200.0, 100.0], 0.01);

    let resp = run(
        &Viewport { width: 800.0, height: 600.0 },
        &make_column(json!({"width":"50px","minHeight":"0px"}), "100px"),
    );
    assert_rect(&resp, "a", [0.0, 0.0, 50.0, 50.0], 0.01);
    assert_rect(&resp, "b", [0.0, 50.0, 50.0, 50.0], 0.01);

    for overflow in ["hidden", "scroll", "auto"] {
        let resp = run(
            &Viewport { width: 800.0, height: 600.0 },
            &make_column(json!({"width":"50px","overflow":overflow}), "100px"),
        );
        assert_rect(&resp, "a", [0.0, 0.0, 50.0, 50.0], 0.01);
        assert_rect(&resp, "b", [0.0, 50.0, 50.0, 50.0], 0.01);
    }
    for spec in [
        json!({"width":"50px","overflowY":"clip"}),
        json!({"width":"50px","overflowX":"clip"}),
    ] {
        let resp = run(&Viewport { width: 800.0, height: 600.0 }, &make_column(spec, "100px"));
        assert_rect(&resp, "a", [0.0, 0.0, 50.0, 80.0], 0.01);
        assert_rect(&resp, "b", [0.0, 80.0, 50.0, 80.0], 0.01);
    }
    for spec in [
        json!({"width":"50px","overflowX":"hidden"}),
        json!({"width":"50px","overflowX":"hidden","overflowY":"clip"}),
    ] {
        let resp = run(&Viewport { width: 800.0, height: 600.0 }, &make_column(spec, "100px"));
        assert_rect(&resp, "a", [0.0, 0.0, 50.0, 50.0], 0.01);
        assert_rect(&resp, "b", [0.0, 50.0, 50.0, 50.0], 0.01);
    }
}

#[test]
fn m1503_column_definite_height_caps_auto_min_and_flex_basis_zero() {
    // height:30 caps 80px content; flex-basis:0 does not.
    let mut nodes = vec![base_node(
        "root",
        None,
        json!({"display":"flex","flexDirection":"column","width":"200px","height":"100px"}),
    )];
    for (name, cname) in [("a", "ca"), ("b", "cb")] {
        nodes.push(base_node(name, Some("root"), json!({"width":"50px","height":"30px"})));
        nodes.push(base_node(cname, Some(name), json!({"height":"80px"})));
    }
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 50.0, 30.0], 0.01);
    assert_rect(&resp, "b", [0.0, 30.0, 50.0, 30.0], 0.01);

    let mut nodes = vec![base_node(
        "root",
        None,
        json!({"display":"flex","flexDirection":"column","width":"200px","height":"40px"}),
    )];
    for (name, cname) in [("a", "ca"), ("b", "cb")] {
        nodes.push(base_node(name, Some("root"), json!({"width":"50px","flexBasis":"0px"})));
        nodes.push(base_node(cname, Some(name), json!({"height":"30px"})));
    }
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 50.0, 30.0], 0.01);
    assert_rect(&resp, "b", [0.0, 30.0, 50.0, 30.0], 0.01);
}

#[test]
fn m1503_column_max_min_height_and_padding_border() {
    // max-height clamps auto minimum.
    let nodes = vec![
        base_node("root", None, json!({"display":"flex","flexDirection":"column","width":"200px","height":"100px"})),
        base_node("a", Some("root"), json!({"width":"50px","maxHeight":"60px"})),
        base_node("ca", Some("a"), json!({"height":"80px"})),
        base_node("b", Some("root"), json!({"width":"50px"})),
        base_node("cb", Some("b"), json!({"height":"80px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 50.0, 60.0], 0.01);
    assert_rect(&resp, "b", [0.0, 60.0, 50.0, 80.0], 0.01);

    // explicit min-height overrides automatic content floor.
    let nodes = vec![
        base_node("root", None, json!({"display":"flex","flexDirection":"column","width":"200px","height":"100px"})),
        base_node("a", Some("root"), json!({"width":"50px","minHeight":"70px"})),
        base_node("ca", Some("a"), json!({"height":"80px"})),
        base_node("b", Some("root"), json!({"width":"50px","minHeight":"70px"})),
        base_node("cb", Some("b"), json!({"height":"80px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 50.0, 70.0], 0.01);
    assert_rect(&resp, "b", [0.0, 70.0, 50.0, 70.0], 0.01);

    // padding and border are included in the border-box size.
    let nodes = vec![
        base_node("root", None, json!({"display":"flex","flexDirection":"column","width":"200px","height":"100px"})),
        base_node("a", Some("root"), json!({"width":"50px","padding":"10px","border":"1px"})),
        base_node("ca", Some("a"), json!({"height":"80px"})),
        base_node("b", Some("root"), json!({"width":"50px","padding":"10px","border":"1px"})),
        base_node("cb", Some("b"), json!({"height":"80px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 72.0, 102.0], 0.01);
    assert_rect(&resp, "b", [0.0, 102.0, 72.0, 102.0], 0.01);
}

#[test]
fn m1503_column_percentage_min_height_indefinite_is_zero_not_auto() {
    let nodes = vec![
        base_node("root", None, json!({"display":"flex","flexDirection":"column","width":"200px"})),
        base_node("a", Some("root"), json!({"width":"50px","minHeight":"50%","flexBasis":"0px"})),
        base_node("ca", Some("a"), json!({"height":"30px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_close(box_at(&resp, "a").rect[3], 0.0, 0.01, "pct min-height item");
    assert_close(box_at(&resp, "root").rect[3], 0.0, 0.01, "pct root height");

    let nodes = vec![
        base_node("root", None, json!({"display":"flex","flexDirection":"column","width":"200px"})),
        base_node("a", Some("root"), json!({"width":"50px","flexBasis":"0px"})),
        base_node("ca", Some("a"), json!({"height":"30px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_close(box_at(&resp, "a").rect[3], 30.0, 0.01, "auto min-height item");
    assert_close(box_at(&resp, "root").rect[3], 30.0, 0.01, "auto root height");
}

#[test]
fn m1503_column_grow_freeze_and_math_height_content_min() {
    // flex:1 1 0 grow freezes min-height violators and redistributes (50/50 and 30/20).
    let make = |container_h: &str| -> Vec<Node> {
        let mut nodes = vec![base_node(
            "root",
            None,
            json!({"display":"flex","flexDirection":"column","width":"200px","height":container_h}),
        )];
        nodes.push(base_node("a", Some("root"), json!({"width":"50px","flexGrow":1,"flexBasis":"0px"})));
        nodes.push(base_node("ca", Some("a"), json!({"height":"30px"})));
        nodes.push(base_node("b", Some("root"), json!({"width":"50px","flexGrow":1,"flexBasis":"0px","minHeight":"0px"})));
        nodes.push(base_node("cb", Some("b"), json!({"height":"30px"})));
        nodes
    };
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &make("100px"));
    assert_rect(&resp, "a", [0.0, 0.0, 50.0, 50.0], 0.01);
    assert_rect(&resp, "b", [0.0, 50.0, 50.0, 50.0], 0.01);
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &make("50px"));
    assert_rect(&resp, "a", [0.0, 0.0, 50.0, 30.0], 0.01);
    assert_rect(&resp, "b", [0.0, 30.0, 50.0, 20.0], 0.01);
}

#[test]
fn m1503_column_math_height_ignored_for_content_min_but_kept_as_preferred() {
    for height in ["min(80px, 100%)", "calc(50% + 20px)", "max(35px, 50%)", "clamp(35px, 50%, 50px)", "40px"] {
        let nodes = vec![
            base_node("root", None, json!({"display":"flex","flexDirection":"column","width":"200px","height":"40px"})),
            base_node("a", Some("root"), json!({"width":"50px","height":height})),
            base_node("ca", Some("a"), json!({"height":"30px"})),
            base_node("b", Some("root"), json!({"width":"50px","height":height,"minHeight":"0px"})),
            base_node("cb", Some("b"), json!({"height":"30px"})),
        ];
        let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
        assert_rect(&resp, "a", [0.0, 0.0, 50.0, 30.0], 0.05);
        assert_rect(&resp, "b", [0.0, 30.0, 50.0, 10.0], 0.05);
    }

    // descendant math height stays active while only the item own height is ignored.
    let nodes = vec![
        base_node("root", None, json!({"display":"flex","flexDirection":"column","width":"200px","height":"40px"})),
        base_node("a", Some("root"), json!({"width":"50px","height":"min(80px, 100%)"})),
        base_node("ca", Some("a"), json!({"height":"calc(10px + 20px)"})),
        base_node("b", Some("root"), json!({"width":"50px","height":"min(80px, 100%)","minHeight":"0px"})),
        base_node("cb", Some("b"), json!({"height":"calc(10px + 20px)"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 50.0, 30.0], 0.05);
    assert_rect(&resp, "b", [0.0, 30.0, 50.0, 10.0], 0.05);
}

// ---------------------------------------------------------------------------
// M1505 L1: block vertical margin collapse
// ---------------------------------------------------------------------------

#[test]
fn m1505_sibling_margin_collapse_positive_negative_and_chain() {
    let make = |styles: Vec<(&str, serde_json::Value)>| -> Vec<Node> {
        let mut nodes = vec![base_node("root", None, json!({"width":"100px"}))];
        for (name, style) in styles {
            nodes.push(base_node(name, Some("root"), style));
        }
        nodes
    };
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &make(vec![
        ("a", json!({"height":"10px","marginBottom":"20px"})),
        ("b", json!({"height":"10px","marginTop":"22px"})),
    ]));
    assert_rect(&resp, "a", [0.0, 0.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "b", [0.0, 32.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 100.0, 42.0], 0.01);

    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &make(vec![
        ("a", json!({"height":"10px","marginBottom":"20px"})),
        ("b", json!({"height":"10px","marginTop":"-8px"})),
    ]));
    assert_rect(&resp, "b", [0.0, 22.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 100.0, 32.0], 0.01);

    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &make(vec![
        ("a", json!({"height":"10px","marginBottom":"-5px"})),
        ("b", json!({"height":"10px","marginTop":"-8px"})),
    ]));
    assert_rect(&resp, "b", [0.0, 2.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 100.0, 12.0], 0.01);

    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &make(vec![
        ("a", json!({"height":"10px","marginBottom":"0px"})),
        ("b", json!({"height":"10px","marginTop":"-12px"})),
    ]));
    assert_rect(&resp, "b", [0.0, -2.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 100.0, 8.0], 0.01);

    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &make(vec![
        ("a", json!({"height":"10px","marginBottom":"10px"})),
        ("b", json!({"height":"10px","marginTop":"20px","marginBottom":"5px"})),
        ("c", json!({"height":"10px","marginTop":"15px"})),
    ]));
    assert_rect(&resp, "a", [0.0, 0.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "b", [0.0, 30.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "c", [0.0, 55.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 100.0, 65.0], 0.01);
}

#[test]
fn m1505_empty_block_collapse_through_chain() {
    let nodes = vec![
        base_node("root", None, json!({"width":"100px"})),
        base_node("a", Some("root"), json!({"height":"10px","marginBottom":"10px"})),
        base_node("b", Some("root"), json!({"marginTop":"5px","marginBottom":"20px"})),
        base_node("c", Some("root"), json!({"height":"10px","marginTop":"30px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "b", [0.0, 20.0, 100.0, 0.0], 0.01);
    assert_rect(&resp, "c", [0.0, 40.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 100.0, 50.0], 0.01);

    let nodes = vec![
        base_node("root", None, json!({"width":"100px"})),
        base_node("a", Some("root"), json!({"height":"10px","marginBottom":"10px"})),
        base_node("b", Some("root"), json!({"marginTop":"5px","marginBottom":"-20px"})),
        base_node("c", Some("root"), json!({"height":"10px","marginTop":"30px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "b", [0.0, 20.0, 100.0, 0.0], 0.01);
    assert_rect(&resp, "c", [0.0, 30.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 100.0, 40.0], 0.01);

    // Non-zero height/min-height or vertical border/padding prevent collapse-through.
    for extra in [json!({"height":"5px"}), json!({"minHeight":"5px"})] {
        let mut b_style = json!({"marginTop":"5px","marginBottom":"20px"});
        for (key, value) in extra.as_object().unwrap() { b_style[key] = value.clone(); }
        let nodes = vec![
            base_node("root", None, json!({"width":"100px"})),
            base_node("a", Some("root"), json!({"height":"10px","marginBottom":"10px"})),
            base_node("b", Some("root"), b_style),
            base_node("c", Some("root"), json!({"height":"10px","marginTop":"30px"})),
        ];
        let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
        assert_rect(&resp, "b", [0.0, 20.0, 100.0, 5.0], 0.01);
        assert_rect(&resp, "c", [0.0, 55.0, 100.0, 10.0], 0.01);
        assert_rect(&resp, "root", [0.0, 0.0, 100.0, 65.0], 0.01);
    }
    let nodes = vec![
        base_node("root", None, json!({"width":"100px"})),
        base_node("a", Some("root"), json!({"height":"10px","marginBottom":"10px"})),
        base_node("b", Some("root"), json!({"marginTop":"5px","marginBottom":"20px","borderTopWidth":"1px","paddingBottom":"1px"})),
        base_node("c", Some("root"), json!({"height":"10px","marginTop":"30px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "b", [0.0, 20.0, 100.0, 2.0], 0.01);
    assert_rect(&resp, "c", [0.0, 52.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 100.0, 62.0], 0.01);

    // BFC root (overflow hidden/auto/scroll) empty block does not collapse through.
    for overflow in ["hidden", "auto", "scroll"] {
        let nodes = vec![
            base_node("root", None, json!({"width":"100px"})),
            base_node("a", Some("root"), json!({"height":"10px","marginBottom":"10px"})),
            base_node("b", Some("root"), json!({"marginTop":"5px","marginBottom":"20px","overflow":overflow})),
            base_node("c", Some("root"), json!({"height":"10px","marginTop":"30px"})),
        ];
        let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
        assert_rect(&resp, "b", [0.0, 20.0, 100.0, 0.0], 0.01);
        assert_rect(&resp, "c", [0.0, 50.0, 100.0, 10.0], 0.01);
        assert_rect(&resp, "root", [0.0, 0.0, 100.0, 60.0], 0.01);
    }
}

#[test]
fn m1505_clear_float_inline_boundaries_and_bfc_parent() {
    // clear:both separates margin collapse; clear:none still collapses.
    let nodes = vec![
        base_node("root", None, json!({"width":"100px"})),
        base_node("a", Some("root"), json!({"height":"10px","marginBottom":"20px"})),
        base_node("b", Some("root"), json!({"height":"10px","marginTop":"22px","clear":"both"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "b", [0.0, 52.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 100.0, 62.0], 0.01);
    let nodes = vec![
        base_node("root", None, json!({"width":"100px"})),
        base_node("a", Some("root"), json!({"height":"10px","marginBottom":"20px"})),
        base_node("b", Some("root"), json!({"height":"10px","marginTop":"22px","clear":"none"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "b", [0.0, 32.0, 100.0, 10.0], 0.01);

    // float boundary: M1505 treats float as collapse boundary in flow.
    let nodes = vec![
        base_node("root", None, json!({"width":"100px"})),
        base_node("a", Some("root"), json!({"height":"10px","marginBottom":"20px"})),
        base_node("f", Some("root"), json!({"height":"10px","marginTop":"5px","marginBottom":"7px","float":"left"})),
        base_node("b", Some("root"), json!({"height":"10px","marginTop":"22px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "f", [0.0, 35.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "b", [0.0, 74.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 100.0, 84.0], 0.01);

    // inline run separates block sibling margins.
    let nodes = vec![
        base_node("root", None, json!({"width":"100px"})),
        base_node("a", Some("root"), json!({"height":"10px","marginBottom":"20px"})),
        text_node("t", Some("root"), "x", json!({"display":"inline"}), 10.0, 16.0, 20.0),
        base_node("b", Some("root"), json!({"height":"10px","marginTop":"22px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "t", [0.0, 30.0, 10.0, 20.0], 0.01);
    assert_rect(&resp, "b", [0.0, 72.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 100.0, 82.0], 0.01);

    // BFC parent keeps first child top margin inside.
    for overflow in ["hidden", "auto", "scroll"] {
        let nodes = vec![
            base_node("root", None, json!({"width":"200px"})),
            base_node("parent", Some("root"), json!({"width":"200px","overflow":overflow})),
            base_node("child", Some("parent"), json!({"height":"10px","marginTop":"20px"})),
        ];
        let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
        assert_rect(&resp, "parent", [0.0, 0.0, 200.0, 30.0], 0.01);
        assert_rect(&resp, "child", [0.0, 20.0, 200.0, 10.0], 0.01);
    }
}

#[test]
fn m1505_parent_child_root_and_auto_margins() {
    // parent-child margin collapse is not implemented: child's mt stays inside parent.
    let nodes = vec![
        base_node("root", None, json!({"width":"200px"})),
        base_node("parent", Some("root"), json!({"marginTop":"10px"})),
        base_node("child", Some("parent"), json!({"height":"10px","marginTop":"20px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "parent", [0.0, 10.0, 200.0, 30.0], 0.01);
    assert_rect(&resp, "child", [0.0, 30.0, 200.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 200.0, 40.0], 0.01);

    // root element margins never collapse with its children.
    let nodes = vec![
        base_node("root", None, json!({"width":"200px","marginTop":"10px"})),
        base_node("child", Some("root"), json!({"height":"10px","marginTop":"20px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "root", [0.0, 10.0, 200.0, 30.0], 0.01);
    assert_rect(&resp, "child", [0.0, 30.0, 200.0, 10.0], 0.01);

    // vertical auto margins resolve to 0; horizontal auto margins still center.
    let nodes = vec![
        base_node("root", None, json!({"width":"300px"})),
        base_node("a", Some("root"), json!({"height":"10px","marginBottom":"20px"})),
        base_node("b", Some("root"), json!({"width":"100px","height":"10px","marginTop":"auto","marginLeft":"auto","marginRight":"auto"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 300.0, 10.0], 0.01);
    assert_rect(&resp, "b", [100.0, 30.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 300.0, 40.0], 0.01);

    // negative trailing margin clamps parent height to 0.
    let nodes = vec![
        base_node("root", None, json!({"width":"100px"})),
        base_node("a", Some("root"), json!({"height":"10px","marginBottom":"-30px"})),
        base_node("b", Some("root"), json!({"height":"5px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "b", [0.0, -20.0, 100.0, 5.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 100.0, 0.0], 0.01);

    // absolutely positioned box does not separate sibling margins.
    let nodes = vec![
        base_node("root", None, json!({"width":"100px"})),
        base_node("a", Some("root"), json!({"height":"10px","marginBottom":"20px"})),
        base_node("abs", Some("root"), json!({"position":"absolute","width":"10px","height":"10px","marginTop":"22px"})),
        base_node("b", Some("root"), json!({"height":"10px","marginTop":"22px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "b", [0.0, 32.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 100.0, 42.0], 0.01);
}

#[test]
fn m1505_flex_grid_item_margins_never_collapse() {
    let nodes = vec![
        base_node("root", None, json!({"display":"flex","flexDirection":"column","width":"100px"})),
        base_node("a", Some("root"), json!({"height":"10px","marginBottom":"20px"})),
        base_node("b", Some("root"), json!({"height":"10px","marginTop":"22px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "b", [0.0, 52.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 100.0, 62.0], 0.01);

    let nodes = vec![
        base_node("root", None, json!({"display":"grid","width":"100px","gridTemplateColumns":"100px","gridAutoRows":"auto"})),
        base_node("a", Some("root"), json!({"height":"10px","marginBottom":"20px"})),
        base_node("b", Some("root"), json!({"height":"10px","marginTop":"22px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "b", [0.0, 52.0, 100.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 100.0, 62.0], 0.01);
}

// ---------------------------------------------------------------------------
// M1505 L2: inline strut, shared baseline and vertical-align values
// ---------------------------------------------------------------------------

#[test]
fn m1505_inline_strut_makes_text_line_box() {
    let mut nodes = vec![base_node(
        "root",
        None,
        json!({"width":"200px","fontSize":"15px","lineHeight":"24px"}),
    )];
    nodes.push(text_node(
        "t",
        Some("root"),
        "x",
        json!({"display":"inline","fontSize":"10px","lineHeight":"16px"}),
        10.0,
        10.0,
        16.0,
    ));
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "t", [0.0, 5.5, 10.0, 16.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 200.0, 24.0], 0.01);
}

#[test]
fn m1505_inline_small_inline_block_uses_strut_baseline() {
    let mut nodes = vec![base_node(
        "root",
        None,
        json!({"width":"400px","fontSize":"15px","lineHeight":"24px"}),
    )];
    nodes.push(base_node(
        "ib",
        Some("root"),
        json!({"display":"inline-block","width":"30px","height":"10px"}),
    ));
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "ib", [0.0, 6.5, 30.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 400.0, 24.0], 0.01);
}

#[test]
fn m1505_inline_vertical_align_keywords_and_lengths() {
    let build = |va: &str| -> Vec<Node> {
        let mut nodes = vec![base_node("root", None, json!({"width":"800px"}))];
        nodes.push(text_node(
            "t",
            Some("root"),
            "hi",
            json!({"display":"inline"}),
            20.0,
            16.0,
            20.0,
        ));
        nodes.push(base_node(
            "ib",
            Some("root"),
            json!({"display":"inline-block","width":"30px","height":"10px","verticalAlign":va}),
        ));
        nodes
    };
    let txt_asc = 14.8f32;
    let lh = 19.2f32;
    let xh = 8.0f32;
    let cases: Vec<(&str, f32, f32)> = vec![
        ("top", 0.0, 20.0),
        ("text-top", 0.0, 20.0),
        ("bottom", 10.0, 20.0),
        ("text-bottom", 10.0, 20.0),
        ("middle", txt_asc + xh / 2.0 - 5.0, 10.0 + txt_asc + xh / 2.0 - 5.0),
        ("10px", txt_asc - 10.0 - 10.0, 20.0),
        ("-5px", txt_asc + 5.0 - 10.0, 20.0),
        ("2em", txt_asc - 32.0 - 10.0, 20.0),
        ("50%", txt_asc - 0.5 * lh - 10.0, 20.0),
        ("super", txt_asc - 0.34 * 16.0 - 10.0, 20.0),
        ("sub", txt_asc + 0.2 * 16.0 - 10.0, 20.0),
        ("garbage", txt_asc - 10.0, 20.0),
    ];
    for (va, expected_y, _expected_root_h) in cases {
        let resp = run(&Viewport { width: 800.0, height: 600.0 }, &build(va));
        let ib = box_at(&resp, "ib").rect;
        assert_close(ib[1], expected_y, 0.05, va);
        assert_rect(&resp, "t", [0.0, 0.0, 20.0, 20.0], 0.05);
        if va == "middle" {
            assert_close(box_at(&resp, "root").rect[3], 10.0 + expected_y, 0.05, "middle root height");
        } else {
            assert_close(box_at(&resp, "root").rect[3], 20.0, 0.05, va);
        }
    }
}

#[test]
fn m1505_inline_block_baseline_overflow_visible_vs_hidden() {
    // tA fs15/24 + visible inline-block with inner text + hidden inline-block (mb4).
    let mut nodes = vec![base_node(
        "root",
        None,
        json!({"width":"400px","fontSize":"15px","lineHeight":"24px"}),
    )];
    nodes.push(text_node(
        "tA",
        Some("root"),
        "A",
        json!({"display":"inline","fontSize":"15px","lineHeight":"24px"}),
        10.0,
        15.0,
        24.0,
    ));
    nodes.push(base_node(
        "vis",
        Some("root"),
        json!({"display":"inline-block","fontSize":"10px","lineHeight":"16px"}),
    ));
    nodes.push(text_node(
        "visText",
        Some("vis"),
        "B",
        json!({"display":"inline","fontSize":"10px","lineHeight":"16px"}),
        10.0,
        10.0,
        16.0,
    ));
    nodes.push(base_node(
        "hid",
        Some("root"),
        json!({"display":"inline-block","fontSize":"10px","lineHeight":"16px","marginBottom":"4px","overflow":"hidden"}),
    ));
    nodes.push(text_node(
        "hidText",
        Some("hid"),
        "B",
        json!({"display":"inline","fontSize":"10px","lineHeight":"16px"}),
        10.0,
        10.0,
        16.0,
    ));
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "tA", [0.0, 3.5, 10.0, 24.0], 0.01);
    assert_rect(&resp, "vis", [10.0, 9.0, 10.0, 16.0], 0.01);
    assert_rect(&resp, "visText", [10.0, 9.0, 10.0, 16.0], 0.01);
    assert_rect(&resp, "hid", [20.0, 0.0, 10.0, 16.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 400.0, 27.5], 0.01);
}

#[test]
fn m1505_inline_block_last_and_first_text_line_baselines() {
    // Two-line visible inline-block uses last line baseline (27).
    let two_line_child = |parent: &str| -> Node {
        text_node_with_advances(
            "txt",
            Some(parent),
            "B C",
            json!({"display":"inline","fontSize":"10px","lineHeight":"16px","width":"20px"}),
            &[10.0, 10.0, 10.0],
            10.0,
            16.0,
        )
    };
    let mut nodes = vec![base_node(
        "root",
        None,
        json!({"width":"400px","fontSize":"15px","lineHeight":"24px"}),
    )];
    nodes.push(text_node(
        "tA",
        Some("root"),
        "A",
        json!({"display":"inline","fontSize":"15px","lineHeight":"24px"}),
        10.0,
        15.0,
        24.0,
    ));
    nodes.push(base_node(
        "vis2",
        Some("root"),
        json!({"display":"inline-block","fontSize":"10px","lineHeight":"16px","width":"20px"}),
    ));
    nodes.push(two_line_child("vis2"));
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "vis2", [10.0, 0.0, 20.0, 32.0], 0.01);
    assert_rect(&resp, "tA", [0.0, 10.5, 10.0, 24.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 400.0, 34.5], 0.01);

    // Overflow-hidden multi-line inline-block uses bottom margin edge (32 + 6 = 38).
    let mut nodes = vec![base_node(
        "root",
        None,
        json!({"width":"400px","fontSize":"15px","lineHeight":"24px"}),
    )];
    nodes.push(text_node(
        "tA",
        Some("root"),
        "A",
        json!({"display":"inline","fontSize":"15px","lineHeight":"24px"}),
        10.0,
        15.0,
        24.0,
    ));
    nodes.push(base_node(
        "hid",
        Some("root"),
        json!({"display":"inline-block","fontSize":"10px","lineHeight":"16px","width":"20px","marginBottom":"6px","overflow":"hidden"}),
    ));
    nodes.push(two_line_child("hid"));
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "hid", [10.0, 0.0, 20.0, 32.0], 0.01);
    assert_rect(&resp, "tA", [0.0, 21.5, 10.0, 24.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 400.0, 45.5], 0.01);
}

#[test]
fn m1505_inline_tall_padded_and_empty_inline_block_expand_line() {
    // Tall padded inline-block + following block.
    let mut nodes = vec![
        base_node("root", None, json!({"width":"400px"})),
        base_node("inner", Some("root"), json!({"width":"400px","fontSize":"15px","lineHeight":"24px"})),
    ];
    nodes.push(base_node(
        "tall",
        Some("inner"),
        json!({"display":"inline-block","fontSize":"15px","lineHeight":"24px","paddingTop":"40px","paddingBottom":"10px"}),
    ));
    nodes.push(text_node(
        "innerText",
        Some("tall"),
        "X",
        json!({"display":"inline","fontSize":"15px","lineHeight":"24px"}),
        10.0,
        15.0,
        24.0,
    ));
    nodes.push(text_node(
        "tA",
        Some("inner"),
        "A",
        json!({"display":"inline","fontSize":"15px","lineHeight":"24px"}),
        10.0,
        15.0,
        24.0,
    ));
    nodes.push(base_node(
        "after",
        Some("root"),
        json!({"height":"10px","marginTop":"8px"}),
    ));
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "tall", [0.0, 0.0, 10.0, 74.0], 0.01);
    assert_rect(&resp, "innerText", [0.0, 40.0, 10.0, 24.0], 0.01);
    assert_rect(&resp, "tA", [10.0, 40.0, 10.0, 24.0], 0.01);
    assert_rect(&resp, "inner", [0.0, 0.0, 400.0, 74.0], 0.01);
    assert_rect(&resp, "after", [0.0, 82.0, 400.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 400.0, 92.0], 0.01);

    // Tall empty inline-block (bottom-edge baseline) expands line, keeps strut descent.
    let mut nodes = vec![base_node(
        "root",
        None,
        json!({"width":"400px","fontSize":"15px","lineHeight":"24px"}),
    )];
    nodes.push(base_node(
        "ib",
        Some("root"),
        json!({"display":"inline-block","width":"30px","height":"80px"}),
    ));
    nodes.push(text_node(
        "tA",
        Some("root"),
        "A",
        json!({"display":"inline","fontSize":"15px","lineHeight":"24px"}),
        10.0,
        15.0,
        24.0,
    ));
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "ib", [0.0, 0.0, 30.0, 80.0], 0.01);
    assert_rect(&resp, "tA", [30.0, 63.5, 10.0, 24.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 400.0, 87.5], 0.01);
}

#[test]
fn m1505_inline_nested_inline_container_and_baseline_selection() {
    // Nested display:inline computes its inner strut from its own 10px/16px style.
    let mut nodes = vec![base_node(
        "root",
        None,
        json!({"width":"400px","fontSize":"15px","lineHeight":"24px"}),
    )];
    nodes.push(base_node(
        "span",
        Some("root"),
        json!({"display":"inline","fontSize":"10px","lineHeight":"16px"}),
    ));
    nodes.push(text_node(
        "innerText",
        Some("span"),
        "x",
        json!({"display":"inline","fontSize":"10px","lineHeight":"16px"}),
        10.0,
        10.0,
        16.0,
    ));
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "span", [0.0, 5.5, 10.0, 16.0], 0.01);
    assert_rect(&resp, "innerText", [0.0, 5.5, 10.0, 16.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 400.0, 24.0], 0.01);

    // Combined baseline selection: visible single/two-line, overflow hidden, empty.
    let mut nodes = vec![base_node(
        "root",
        None,
        json!({"width":"600px","fontSize":"15px","lineHeight":"24px"}),
    )];
    nodes.push(text_node(
        "parentText",
        Some("root"),
        "A",
        json!({"display":"inline","fontSize":"15px","lineHeight":"24px"}),
        10.0,
        15.0,
        24.0,
    ));
    nodes.push(base_node(
        "vis",
        Some("root"),
        json!({"display":"inline-block","fontSize":"10px","lineHeight":"16px"}),
    ));
    nodes.push(text_node(
        "visText",
        Some("vis"),
        "B",
        json!({"display":"inline","fontSize":"10px","lineHeight":"16px"}),
        10.0,
        10.0,
        16.0,
    ));
    nodes.push(base_node(
        "vis2",
        Some("root"),
        json!({"display":"inline-block","fontSize":"10px","lineHeight":"16px","width":"20px"}),
    ));
    nodes.push(text_node_with_advances(
        "vis2Text",
        Some("vis2"),
        "B C",
        json!({"display":"inline","fontSize":"10px","lineHeight":"16px","width":"20px"}),
        &[10.0, 10.0, 10.0],
        10.0,
        16.0,
    ));
    nodes.push(base_node(
        "hid",
        Some("root"),
        json!({"display":"inline-block","fontSize":"10px","lineHeight":"16px","marginBottom":"4px","overflow":"hidden"}),
    ));
    nodes.push(text_node(
        "hidText",
        Some("hid"),
        "B",
        json!({"display":"inline","fontSize":"10px","lineHeight":"16px"}),
        10.0,
        10.0,
        16.0,
    ));
    nodes.push(base_node(
        "empty",
        Some("root"),
        json!({"display":"inline-block","width":"30px","height":"10px"}),
    ));
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "parentText", [0.0, 10.5, 10.0, 24.0], 0.01);
    assert_rect(&resp, "vis", [10.0, 16.0, 10.0, 16.0], 0.01);
    assert_rect(&resp, "vis2", [20.0, 0.0, 20.0, 32.0], 0.01);
    assert_rect(&resp, "hid", [40.0, 7.0, 10.0, 16.0], 0.01);
    assert_rect(&resp, "empty", [50.0, 17.0, 30.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 600.0, 34.5], 0.01);
}


#[test]
fn m1503_row_wrapping_min_content_and_nested_flex_min_content() {
    // Wrapping text min-content = widest word (20); nowrap uses full run (50).
    let build = |white_space: &str, ts: &str| -> Vec<Node> {
        let mut nodes = vec![base_node(
            "root",
            None,
            json!({"display":"flex","width":"30px","alignItems":"flex-start"}),
        )];
        for (name, tname) in [("a", "ta"), ("b", "tb")] {
            nodes.push(base_node(name, Some("root"), json!({"height":"10px"})));
            nodes.push(text_node(
                tname,
                Some(name),
                "AB CD",
                json!({"display":"block","whiteSpace":white_space}),
                50.0,
                16.0,
                20.0,
            ));
        }
        let _ = ts;
        nodes
    };
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &build("normal", "normal"));
    assert_rect(&resp, "a", [0.0, 0.0, 20.0, 10.0], 0.01);
    assert_rect(&resp, "b", [20.0, 0.0, 20.0, 10.0], 0.01);
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &build("nowrap", "nowrap"));
    assert_rect(&resp, "a", [0.0, 0.0, 50.0, 10.0], 0.01);
    assert_rect(&resp, "b", [50.0, 0.0, 50.0, 10.0], 0.01);

    // Nested flex item min-content (50+10+50 = 110) sets the outer auto minimum.
    let mut nodes = vec![
        base_node("root", None, json!({"display":"flex","width":"150px","alignItems":"flex-start"})),
        base_node("nested", Some("root"), json!({"display":"flex","height":"10px","columnGap":"10px"})),
        base_node("c1", Some("nested"), json!({"width":"50px","height":"10px"})),
        base_node("c2", Some("nested"), json!({"width":"50px","height":"10px"})),
        base_node("sib", Some("root"), json!({"height":"10px","minWidth":"0px"})),
    ];
    nodes.push(text_node(
        "tsib",
        Some("sib"),
        "ABCDE",
        json!({"display":"inline","whiteSpace":"nowrap"}),
        50.0,
        16.0,
        20.0,
    ));
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "nested", [0.0, 0.0, 110.0, 10.0], 0.01);
    assert_rect(&resp, "sib", [110.0, 0.0, 40.0, 10.0], 0.01);
}

#[test]
fn m1503_column_wrapped_text_auto_min_height_two_lines_vs_nowrap() {
    let build = |white_space: &str| -> Vec<Node> {
        let mut nodes = vec![base_node(
            "root",
            None,
            json!({"display":"flex","flexDirection":"column","width":"50px","height":"40px"}),
        )];
        for (name, tname) in [("a", "ta"), ("b", "tb")] {
            nodes.push(base_node(name, Some("root"), json!({"width":"50px"})));
            nodes.push(text_node(
                tname,
                Some(name),
                "ABCD EFGH",
                json!({"display":"block","fontSize":"16px","lineHeight":"20px","whiteSpace":white_space}),
                90.0,
                16.0,
                20.0,
            ));
        }
        nodes
    };
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &build("normal"));
    assert_rect(&resp, "a", [0.0, 0.0, 50.0, 40.0], 0.05);
    assert_rect(&resp, "b", [0.0, 40.0, 50.0, 40.0], 0.05);
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &build("nowrap"));
    assert_rect(&resp, "a", [0.0, 0.0, 50.0, 20.0], 0.05);
    assert_rect(&resp, "b", [0.0, 20.0, 50.0, 20.0], 0.05);
}

#[test]
fn m1503_grow_from_width_capped_auto_min_and_explicit_min() {
    // width:100 + 160px content => auto min capped at 100; grow from basis 0 => 150/150.
    let nodes = vec![
        base_node("root", None, json!({"display":"flex","width":"300px","alignItems":"flex-start"})),
        base_node("a", Some("root"), json!({"height":"10px","width":"100px","flexGrow":1,"flexBasis":"0px"})),
        text_node("ta", Some("a"), "ABCDEFGHIJKLMNOP", json!({"display":"inline","whiteSpace":"nowrap"}), 160.0, 16.0, 20.0),
        base_node("b", Some("root"), json!({"height":"10px","minWidth":"0px","flexGrow":1,"flexBasis":"0px"})),
        text_node("tb", Some("b"), "ABCDEFGHIJKLMNOP", json!({"display":"inline","whiteSpace":"nowrap"}), 160.0, 16.0, 20.0),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 150.0, 10.0], 0.01);
    assert_rect(&resp, "b", [150.0, 0.0, 150.0, 10.0], 0.01);

    // explicit min-width 150 grow items grow from the unclamped flex base.
    let mut nodes = vec![base_node(
        "root",
        None,
        json!({"display":"flex","width":"300px","alignItems":"flex-start"}),
    )];
    for (name, tname, min_w) in [("a", "ta", "150px"), ("b", "tb", "0px")] {
        nodes.push(base_node(
            name,
            Some("root"),
            json!({"height":"10px","minWidth":min_w,"flexGrow":1,"flexBasis":"0px"}),
        ));
        nodes.push(text_node(
            tname,
            Some(name),
            "AB",
            json!({"display":"inline","whiteSpace":"nowrap"}),
            20.0,
            16.0,
            20.0,
        ));
    }
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [0.0, 0.0, 150.0, 10.0], 0.01);
    assert_rect(&resp, "b", [150.0, 0.0, 150.0, 10.0], 0.01);
}

#[test]
fn m1505_parent_border_padding_keep_child_margin_inside() {
    let nodes = vec![
        base_node("root", None, json!({"width":"200px"})),
        base_node("parent", Some("root"), json!({"width":"200px","paddingTop":"5px","borderTopWidth":"2px"})),
        base_node("child", Some("parent"), json!({"height":"10px","marginTop":"20px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "parent", [0.0, 0.0, 200.0, 37.0], 0.01);
    assert_rect(&resp, "child", [0.0, 27.0, 200.0, 10.0], 0.01);
    assert_rect(&resp, "root", [0.0, 0.0, 200.0, 37.0], 0.01);
}

#[test]
fn absolute_auto_margins_center_both_axes_and_single_axis() {
    // CSS 2.1 §10.3.7 / §10.6.4: definite insets + definite width/height + auto margins.
    let nodes = vec![
        base_node("root", None, json!({"position":"relative","width":"200px","height":"100px"})),
        base_node("a", Some("root"), json!({
            "position":"absolute","left":"0","right":"0","top":"0","bottom":"0",
            "width":"80px","height":"40px","marginTop":"auto","marginRight":"auto",
            "marginBottom":"auto","marginLeft":"auto"
        })),
        base_node("b", Some("root"), json!({
            "position":"absolute","left":"0","right":"0","top":"0","bottom":"0",
            "width":"80px","height":"40px","marginTop":"auto","marginBottom":"0px",
            "marginLeft":"0px","marginRight":"0px"
        })),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "a", [60.0, 30.0, 80.0, 40.0], 0.01);
    // Single auto side absorbs the whole free space; the opposite side stays 0.
    assert_rect(&resp, "b", [0.0, 60.0, 80.0, 40.0], 0.01);
}

// ---------------------------------------------------------------------------
// Flex container intrinsic width (max-content / min-content) from child items
// ---------------------------------------------------------------------------

fn flex_text_child(parent: &str, path: &str, text: &str, advance: f32) -> Node {
    let advances = vec![advance; text.chars().count()];
    text_node_with_advances(
        path,
        Some(parent),
        text,
        json!({"display":"inline-block"}),
        &advances,
        16.0,
        20.0,
    )
}

#[test]
fn flex_intrinsic_width_inline_flex_uses_child_items() {
    // 最小复现：inline-flex + <i width:7px> + 文本 "ABC DEF"（每字 8px）。
    // max-content = 7 + 7*8 = 63；文本 56 宽、高 20（不塌成逐字竖排）。
    let nodes = vec![
        base_node("root", None, json!({"width":"300px"})),
        base_node("iflex", Some("root"), json!({"display":"inline-flex"})),
        base_node("i", Some("iflex"), json!({"display":"block","width":"7px","height":"7px"})),
        flex_text_child("iflex", "t", "ABC DEF", 8.0),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "iflex", [0.0, 0.0, 63.0, 20.0], 0.01);
    assert_rect(&resp, "i", [0.0, 0.0, 7.0, 7.0], 0.01);
    assert_rect(&resp, "t", [7.0, 0.0, 56.0, 20.0], 0.01);
}

#[test]
fn flex_intrinsic_width_absolute_and_block_flex_still_work() {
    // position:absolute; display:flex 的 auto 宽同样走 shrink-to-fit。
    let abs_nodes = vec![
        base_node("root", None, json!({"position":"relative","width":"300px","height":"100px"})),
        base_node("abs", Some("root"), json!({"position":"absolute","display":"flex"})),
        base_node("ai", Some("abs"), json!({"display":"block","width":"7px","height":"7px"})),
        flex_text_child("abs", "at", "ABC DEF", 8.0),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &abs_nodes);
    assert_rect(&resp, "abs", [0.0, 0.0, 63.0, 20.0], 0.01);
    assert_rect(&resp, "ai", [0.0, 0.0, 7.0, 7.0], 0.01);
    assert_rect(&resp, "at", [7.0, 0.0, 56.0, 20.0], 0.01);

    // 块级 flex 容器保持原有布局：撑满 300，子项按内容宽排布。
    let block_nodes = vec![
        base_node("root", None, json!({"width":"300px"})),
        base_node("bflex", Some("root"), json!({"display":"flex"})),
        base_node("bi", Some("bflex"), json!({"display":"block","width":"7px","height":"7px"})),
        flex_text_child("bflex", "bt", "ABC DEF", 8.0),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &block_nodes);
    assert_rect(&resp, "bflex", [0.0, 0.0, 300.0, 20.0], 0.01);
    assert_rect(&resp, "bi", [0.0, 0.0, 7.0, 7.0], 0.01);
    assert_rect(&resp, "bt", [7.0, 0.0, 56.0, 20.0], 0.01);
}

#[test]
fn flex_intrinsic_width_min_content_narrow_container() {
    // 窄包含块（30）下 shrink-to-fit = min(max(min-content, available), max-content)。
    // min-content = 固定宽 7（flex-shrink:0）+ 文本最长不可断词 "ABC" 24 = 31；
    // 容器宽 31 时文本分两行（h=40），不再塌成 0 宽逐字竖排。
    let nodes = vec![
        base_node("root", None, json!({"position":"relative","width":"30px","height":"100px"})),
        base_node("abs", Some("root"), json!({"position":"absolute","left":"0px","display":"flex"})),
        base_node("i", Some("abs"), json!({"display":"block","width":"7px","height":"7px","flexShrink":"0"})),
        flex_text_child("abs", "t", "ABC DEF", 8.0),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    assert_rect(&resp, "abs", [0.0, 0.0, 31.0, 40.0], 0.01);
    assert_rect(&resp, "i", [0.0, 0.0, 7.0, 7.0], 0.01);
    assert_rect(&resp, "t", [7.0, 0.0, 24.0, 40.0], 0.01);
}

#[test]
fn flex_intrinsic_width_gap_margin_min_max_clamps() {
    // 子项外层宽：a = 10 + margin 4/6 = 20；b = width 20 被 min-width 30 抬到 30；
    // c = width 50 被 max-width 40 压到 40；两道 column-gap 5 => 100。
    let nodes = vec![
        base_node("root", None, json!({"width":"300px"})),
        base_node("iflex", Some("root"), json!({"display":"inline-flex","columnGap":"5px"})),
        base_node("a", Some("iflex"), json!({"display":"block","width":"10px","height":"5px","marginLeft":"4px","marginRight":"6px"})),
        base_node("b", Some("iflex"), json!({"display":"block","width":"20px","minWidth":"30px","height":"5px"})),
        base_node("c", Some("iflex"), json!({"display":"block","width":"50px","maxWidth":"40px","height":"5px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &nodes);
    let iflex = box_at(&resp, "iflex").rect;
    assert_close(iflex[0], 0.0, 0.01, "iflex x");
    assert_close(iflex[2], 100.0, 0.01, "iflex width");
    assert_close(iflex[3], 5.0, 0.01, "iflex height");
    assert_close(box_at(&resp, "b").rect[2], 30.0, 0.01, "min-width clamp");
    assert_close(box_at(&resp, "c").rect[2], 40.0, 0.01, "max-width clamp");
}

#[test]
fn flex_intrinsic_width_container_min_max_and_column_axis() {
    // 容器自身 min-width/max-width 由 layout_box 钳制。
    let min_nodes = vec![
        base_node("root", None, json!({"width":"300px"})),
        base_node("iflex", Some("root"), json!({"display":"inline-flex","minWidth":"80px"})),
        base_node("a", Some("iflex"), json!({"display":"block","width":"20px","height":"5px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &min_nodes);
    let iflex = box_at(&resp, "iflex").rect;
    assert_close(iflex[0], 0.0, 0.01, "min-clamped iflex x");
    assert_close(iflex[2], 80.0, 0.01, "container min-width clamp");
    assert_close(iflex[3], 5.0, 0.01, "min-clamped iflex height");

    let max_nodes = vec![
        base_node("root", None, json!({"width":"300px"})),
        base_node("iflex", Some("root"), json!({"display":"inline-flex","maxWidth":"15px"})),
        base_node("a", Some("iflex"), json!({"display":"block","width":"20px","height":"5px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &max_nodes);
    let iflex = box_at(&resp, "iflex").rect;
    assert_close(iflex[0], 0.0, 0.01, "max-clamped iflex x");
    assert_close(iflex[2], 15.0, 0.01, "container max-width clamp");
    assert_close(iflex[3], 5.0, 0.01, "max-clamped iflex height");

    // 列向 flex 的 max-content 宽取各子项外层宽最大值，不求和：
    // item1 = 10；item2 = 25 + margin 5/5 = 35 => 35。
    let col_nodes = vec![
        base_node("root", None, json!({"width":"300px"})),
        base_node("cstack", Some("root"), json!({"display":"inline-flex","flexDirection":"column"})),
        base_node("c1", Some("cstack"), json!({"display":"block","width":"10px","height":"10px"})),
        base_node("c2", Some("cstack"), json!({"display":"block","width":"25px","height":"10px","marginLeft":"5px","marginRight":"5px"})),
    ];
    let resp = run(&Viewport { width: 800.0, height: 600.0 }, &col_nodes);
    let cstack = box_at(&resp, "cstack").rect;
    assert_close(cstack[0], 0.0, 0.01, "column stack x");
    assert_close(cstack[2], 35.0, 0.01, "column max-content width");
    assert_close(cstack[3], 20.0, 0.01, "column stack height");
    assert_close(box_at(&resp, "c1").rect[2], 10.0, 0.01, "column item width");
}
