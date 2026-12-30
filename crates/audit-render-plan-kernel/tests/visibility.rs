//! M346 KG-vis: StyleRecord v2 word 87 `visibility` hidden / collapse
//! semantics. Compiled in every feature profile; the `abi-v2` / `abi-v4`
//! sections are cfg-gated because they stage UST1 side tables / blend rows.

use audit_render_plan_kernel as kernel;
use kernel::plan::{build_items, Item, PlanError, PlanInput, Viewport};
use kernel::style::{decode_style, StyleError};
use kernel::{
    FEATURE_UNKNOWN_ENUM, NODE_KIND_ELEMENT, NODE_KIND_PSEUDO, NODE_KIND_TEXT, NODE_STRIDE_U32,
    PSEUDO_CODE_BEFORE, PSEUDO_FLAG_CODE_SHIFT, PSEUDO_FLAG_CONTENT, PSEUDO_FLAG_DECORATION,
    ROLE_CODE_BACKGROUND, ROLE_CODE_GLYPH, ROLE_CODE_PSEUDO_CONTENT, RUN_STRIDE_U32,
    STYLE_STRIDE_U32,
};

fn f32w(v: f32) -> u32 {
    v.to_bits()
}

fn style_row() -> Vec<u32> {
    vec![0u32; STYLE_STRIDE_U32]
}

fn with_bg(mut row: Vec<u32>, rgba: [f32; 4]) -> Vec<u32> {
    for i in 0..4 {
        row[89 + i] = f32w(rgba[i]);
    }
    row
}

fn with_opacity(mut row: Vec<u32>, opacity: f32) -> Vec<u32> {
    row[83] = 1;
    row[84] = f32w(opacity);
    row
}

fn with_visibility(mut row: Vec<u32>, code: u32) -> Vec<u32> {
    row[87] = code;
    row
}

fn with_side_word(mut row: Vec<u32>, word: usize, value: u32) -> Vec<u32> {
    row[word] = value;
    row
}

fn with_overflow_hidden(mut row: Vec<u32>) -> Vec<u32> {
    row[4] = 2;
    row[5] = 2;
    row[6] = 2;
    row
}

fn node(
    parent: i32,
    child_start: u32,
    child_count: u32,
    node_id: i32,
    style_row: u32,
    run_row: u32,
    kind: u32,
    rect: Option<[f32; 4]>,
) -> [u32; NODE_STRIDE_U32] {
    let mut row = [0u32; NODE_STRIDE_U32];
    row[0] = parent as u32;
    row[1] = child_start;
    row[2] = child_count;
    row[3] = node_id as u32;
    row[4] = style_row;
    row[5] = run_row;
    row[6] = kind;
    if let Some(r) = rect {
        row[7] = 1;
        for i in 0..4 {
            row[8 + i] = f32w(r[i]);
        }
    }
    row
}

fn pseudo_node(
    parent: i32,
    node_id: i32,
    style_row: u32,
    flags: u32,
    rect: [f32; 4],
) -> [u32; NODE_STRIDE_U32] {
    let mut row = node(parent, 0, 0, node_id, style_row, u32::MAX, NODE_KIND_PSEUDO, Some(rect));
    row[7] = flags | 1;
    row
}

fn pseudo_flags(code: u32, extra: u32) -> u32 {
    (code << PSEUDO_FLAG_CODE_SHIFT) | extra
}

fn viewport_zero() -> Viewport {
    Viewport {
        width: 300.0,
        height: 200.0,
        dpr: 1.0,
        scroll_x: 0.0,
        scroll_y: 0.0,
    }
}

fn flatten_styles(styles: &[Vec<u32>]) -> Vec<u32> {
    styles
        .iter()
        .flat_map(|s| s.iter().copied())
        .collect::<Vec<u32>>()
}

fn build(
    nodes: &[[u32; NODE_STRIDE_U32]],
    children: &[u32],
    styles: &[Vec<u32>],
    runs: &[u32],
    glyphs: &[u32],
) -> Result<Vec<Item>, PlanError> {
    let nodes_flat: Vec<u32> = nodes.iter().flat_map(|n| n.iter().copied()).collect();
    let styles_flat = flatten_styles(styles);
    let input = PlanInput {
        viewport: viewport_zero(),
        nodes: &nodes_flat,
        children,
        styles: &styles_flat,
        runs,
        glyphs,
        gradients: &[],
        gradient_stops: &[],
        transforms: &[],
    };
    build_items(&input)
}

fn run_row(rect: [f32; 4], glyph_start: u32, glyph_count: u32) -> [u32; RUN_STRIDE_U32] {
    let mut row = [0u32; RUN_STRIDE_U32];
    for (i, v) in rect.iter().enumerate() {
        row[i] = f32w(*v);
    }
    row[4] = glyph_start;
    row[5] = glyph_count;
    row[6] = 4; // RUN_FLAG_HAS_RECT
    row[12] = u32::MAX;
    row
}

fn glyph_row(rect: [f32; 4], uvs: [f32; 4]) -> [u32; kernel::GLYPH_STRIDE_U32] {
    let mut row = [0u32; kernel::GLYPH_STRIDE_U32];
    for i in 0..4 {
        row[i] = f32w(rect[i]);
        row[4 + i] = f32w(uvs[i]);
    }
    row
}

fn flatten_rows<const N: usize>(rows: &[[u32; N]]) -> Vec<u32> {
    rows.iter().flat_map(|r| r.iter().copied()).collect()
}

#[test]
fn visibility_enum_decodes_and_hidden_root_emits_nothing() {
    for (code, hidden) in [(0u32, false), (1, true), (2, true)] {
        let mut row = style_row();
        row[87] = code;
        let decoded = decode_style(&row).expect("visibility 0/1/2 decodes");
        assert_eq!(decoded.visibility_hidden, hidden, "visibility code {code}");
    }
    let mut bad = style_row();
    bad[87] = 3;
    assert_eq!(
        decode_style(&bad),
        Err(StyleError::Unsupported(FEATURE_UNKNOWN_ENUM))
    );

    // Hidden (1) and collapse (2) roots emit no own box; the visible control
    // still paints one item.
    let nodes = [node(-1, 0, 0, 1, 0, u32::MAX, NODE_KIND_ELEMENT, Some([0.0, 0.0, 40.0, 20.0]))];
    for code in [1u32, 2] {
        let items = build(
            &nodes,
            &[],
            &[with_bg(with_visibility(style_row(), code), [1.0, 0.0, 0.0, 1.0])],
            &[],
            &[],
        )
        .unwrap();
        assert!(items.is_empty(), "visibility code {code} must emit no items");
    }
    let items = build(
        &nodes,
        &[],
        &[with_bg(style_row(), [1.0, 0.0, 0.0, 1.0])],
        &[],
        &[],
    )
    .unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].node_id, 1);
    assert_eq!(items[0].role, ROLE_CODE_BACKGROUND);

    // Unknown visibility enum fails closed through the plan path with the
    // node attribution (feature 14; feature 15 is retired).
    let err = build(
        &nodes,
        &[],
        &[with_bg(with_visibility(style_row(), 3), [1.0, 0.0, 0.0, 1.0])],
        &[],
        &[],
    )
    .unwrap_err();
    assert_eq!(
        err,
        PlanError::Unsupported {
            feature: FEATURE_UNKNOWN_ENUM,
            node: 1
        }
    );
}

#[test]
fn hidden_element_walks_visible_child_with_clip_and_opacity() {
    // Hidden root with overflow hidden + opacity 0.5; explicit visible child.
    let styles = vec![
        with_overflow_hidden(with_opacity(
            with_visibility(with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]), 1),
            0.5,
        )),
        with_bg(style_row(), [0.0, 1.0, 0.0, 1.0]),
    ];
    let nodes = [
        node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, Some([0.0, 0.0, 100.0, 80.0])),
        node(0, 0, 0, 2, 1, u32::MAX, NODE_KIND_ELEMENT, Some([10.0, 10.0, 30.0, 20.0])),
    ];
    let items = build(&nodes, &[1], &styles, &[], &[]).unwrap();
    assert_eq!(items.len(), 1, "only the explicit visible child paints");
    assert_eq!(items[0].node_id, 2);
    assert_eq!(items[0].role, ROLE_CODE_BACKGROUND);
    // Hidden ancestor opacity still multiplies descendants (JS ctx.opacity).
    assert_eq!(items[0].opacity, 0.5);
    // Hidden ancestor content clip still clips descendants (JS childClip).
    assert_eq!(items[0].clip_rect, Some([0.0, 0.0, 100.0, 80.0]));

    // Plain (computed hidden) child is skipped, but its visible grandchild
    // still paints through both hidden ancestors' clip / opacity context.
    let styles = vec![
        with_overflow_hidden(with_opacity(
            with_visibility(with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]), 1),
            0.5,
        )),
        with_overflow_hidden(with_opacity(with_visibility(style_row(), 1), 0.5)),
        with_bg(style_row(), [0.0, 0.0, 1.0, 1.0]),
    ];
    let nodes = [
        node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, Some([0.0, 0.0, 100.0, 80.0])),
        node(0, 1, 1, 2, 1, u32::MAX, NODE_KIND_ELEMENT, Some([10.0, 10.0, 60.0, 40.0])),
        node(1, 0, 0, 3, 2, u32::MAX, NODE_KIND_ELEMENT, Some([20.0, 20.0, 10.0, 10.0])),
    ];
    let items = build(&nodes, &[1, 2], &styles, &[], &[]).unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].node_id, 3);
    assert_eq!(items[0].opacity, 0.25);
    assert_eq!(items[0].clip_rect, Some([10.0, 10.0, 60.0, 40.0]));
}

#[test]
fn hidden_text_suppressed_and_visible_text_paints() {
    let runs = flatten_rows(&[run_row([5.0, 5.0, 20.0, 10.0], 0, 1)]);
    let glyphs = flatten_rows(&[glyph_row([5.0, 5.0, 6.0, 8.0], [0.0, 0.0, 1.0, 1.0])]);
    let root_rect = Some([0.0, 0.0, 100.0, 60.0]);
    let text_rect = Some([5.0, 5.0, 20.0, 10.0]);

    // Text node sharing the hidden parent's style row carries the parent's
    // computed hidden word 87 and emits no glyph / textRun.
    let styles = vec![with_visibility(style_row(), 1)];
    let nodes = [
        node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, root_rect),
        node(0, 0, 0, 2, 0, 0, NODE_KIND_TEXT, text_rect),
    ];
    let items = build(&nodes, &[1], &styles, &runs, &glyphs).unwrap();
    assert!(items.is_empty(), "shared hidden row suppresses text");

    // Text node with its own hidden row under a visible parent emits nothing.
    let styles = vec![style_row(), with_visibility(style_row(), 1)];
    let nodes = [
        node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, root_rect),
        node(0, 0, 0, 2, 1, 0, NODE_KIND_TEXT, text_rect),
    ];
    let items = build(&nodes, &[1], &styles, &runs, &glyphs).unwrap();
    assert!(items.is_empty(), "own hidden row suppresses text");

    // Explicit visible text row under a hidden parent reappears.
    let styles = vec![
        with_visibility(style_row(), 1),
        style_row(),
    ];
    let nodes = [
        node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, root_rect),
        node(0, 0, 0, 2, 1, 0, NODE_KIND_TEXT, text_rect),
    ];
    let items = build(&nodes, &[1], &styles, &runs, &glyphs).unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].role, ROLE_CODE_GLYPH);
    assert_eq!(items[0].node_id, 2);

    // Hidden text returns before SideRef / shadow resolution: a shadow word
    // 109 on a hidden text row does not fail closed; the visible control
    // still fails closed with feature 2.
    let styles = vec![style_row(), with_visibility(with_side_word(style_row(), 109, 1), 1)];
    let nodes = [
        node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, root_rect),
        node(0, 0, 0, 2, 1, 0, NODE_KIND_TEXT, text_rect),
    ];
    let items = build(&nodes, &[1], &styles, &runs, &glyphs).unwrap();
    assert!(items.is_empty());

    let styles = vec![style_row(), with_side_word(style_row(), 109, 1)];
    let err = build(&nodes, &[1], &styles, &runs, &glyphs).unwrap_err();
    assert_eq!(err, PlanError::Unsupported { feature: 2, node: 2 });
}

#[test]
fn hidden_pseudo_suppressed_and_visible_pseudo_paints() {
    let flags = pseudo_flags(PSEUDO_CODE_BEFORE, PSEUDO_FLAG_CONTENT);
    let root_rect = Some([0.0, 0.0, 100.0, 60.0]);
    let pseudo_rect = [5.0, 5.0, 20.0, 20.0];

    // Hidden origin + hidden computed pseudo row: pseudo returns early.
    // Pseudo nodes carry their origin element's node id (protocol contract).
    let styles = vec![with_visibility(style_row(), 1), with_visibility(style_row(), 1)];
    let nodes = [
        node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, root_rect),
        pseudo_node(0, 1, 1, flags, pseudo_rect),
    ];
    let items = build(&nodes, &[1], &styles, &[], &[]).unwrap();
    assert!(items.is_empty());

    // Explicit visible pseudo row under a hidden origin paints the
    // pseudo-content placeholder BOX (role 8, pseudo code 1).
    let styles = vec![with_visibility(style_row(), 1), style_row()];
    let items = build(&nodes, &[1], &styles, &[], &[]).unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].role, ROLE_CODE_PSEUDO_CONTENT);
    assert_eq!(items[0].node_id, 1);
    assert_eq!(items[0].pseudo, PSEUDO_CODE_BEFORE);

    // Hidden pseudo returns before the pseudo subcase flags: decoration bit 5
    // does not fail closed for a hidden pseudo, while the visible control
    // still fails closed with feature 25.
    let deco_flags = flags | PSEUDO_FLAG_DECORATION;
    let nodes_deco = [
        node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, root_rect),
        pseudo_node(0, 1, 1, deco_flags, pseudo_rect),
    ];
    let styles_hidden = vec![with_visibility(style_row(), 1), with_visibility(style_row(), 1)];
    assert!(build(&nodes_deco, &[1], &styles_hidden, &[], &[]).unwrap().is_empty());
    let styles_visible = vec![style_row(), style_row()];
    let err = build(&nodes_deco, &[1], &styles_visible, &[], &[]).unwrap_err();
    assert_eq!(err, PlanError::Unsupported { feature: 25, node: 1 });
}

#[test]
fn hidden_paint_only_side_refs_are_skipped_and_visible_ones_fail_closed() {
    // Paint-only SideRef words: filters 112 (feature 5), backdropFilters 113
    // (feature 6), backgroundLayers 114 (feature 7), images 119 (feature 12).
    // A hidden element emits no own paint, so these refs are not resolved
    // (even with no staged rows); the visible control still fails closed.
    let rect = Some([0.0, 0.0, 40.0, 20.0]);
    let nodes = [node(-1, 0, 0, 1, 0, u32::MAX, NODE_KIND_ELEMENT, rect)];
    for (word, feature) in [(112usize, 5u32), (113, 6), (114, 7), (119, 12)] {
        let hidden = with_bg(with_side_word(with_visibility(style_row(), 1), word, 1), [1.0, 0.0, 0.0, 1.0]);
        let items = build(&nodes, &[], &[hidden], &[], &[]).unwrap();
        assert!(items.is_empty(), "hidden word {word} must not fail or paint");

        let visible = with_bg(with_side_word(style_row(), word, 1), [1.0, 0.0, 0.0, 1.0]);
        let err = build(&nodes, &[], &[visible], &[], &[]).unwrap_err();
        assert_eq!(
            err,
            PlanError::Unsupported { feature, node: 1 },
            "visible word {word} keeps failing closed"
        );
    }

    // Gradient (word 108) and transform (word 110) refs without staged rows
    // are paint-only as well: hidden skips, visible keeps feature 1 / 3.
    for (word, feature) in [(108usize, 1u32), (110, 3)] {
        let hidden = with_bg(with_side_word(with_visibility(style_row(), 1), word, 1), [1.0, 0.0, 0.0, 1.0]);
        assert!(build(&nodes, &[], &[hidden], &[], &[]).unwrap().is_empty());
        let visible = with_bg(with_side_word(style_row(), word, 1), [1.0, 0.0, 0.0, 1.0]);
        let err = build(&nodes, &[], &[visible], &[], &[]).unwrap_err();
        assert_eq!(err, PlanError::Unsupported { feature, node: 1 });
    }
}

#[test]
fn hidden_inherited_context_refs_stay_fail_closed() {
    // Inherited-context / non-paint SideRef words are never skipped for a
    // hidden element: shadows 109 (2), clipShapes 111 (4), textExtras 117
    // (10), gridTracks 115 (8), animations 116 (9), tableStyle 118 (11).
    let rect = Some([0.0, 0.0, 40.0, 20.0]);
    let nodes = [node(-1, 0, 0, 1, 0, u32::MAX, NODE_KIND_ELEMENT, rect)];
    for (word, feature) in [
        (109usize, 2u32),
        (111, 4),
        (117, 10),
        (115, 8),
        (116, 9),
        (118, 11),
    ] {
        let hidden = with_bg(with_side_word(with_visibility(style_row(), 1), word, 1), [1.0, 0.0, 0.0, 1.0]);
        let err = build(&nodes, &[], &[hidden], &[], &[]).unwrap_err();
        assert_eq!(
            err,
            PlanError::Unsupported { feature, node: 1 },
            "hidden word {word} stays fail-closed"
        );
    }
}

#[test]
fn hidden_mixed_side_ref_words_reject_on_first_non_paint_word() {
    // M346 r1: a paint-only word (112/113/114/119) must not mask a later
    // inherited-context / non-paint word on a hidden element. The hidden path
    // rejects on the first non-paint-only unsupported SideRef word while the
    // visible path keeps its first-word attribution unchanged.
    let rect = Some([0.0, 0.0, 40.0, 20.0]);
    let nodes = [node(-1, 0, 0, 1, 0, u32::MAX, NODE_KIND_ELEMENT, rect)];

    let hidden_row = |words: &[usize]| {
        let mut row = with_bg(with_visibility(style_row(), 1), [1.0, 0.0, 0.0, 1.0]);
        for &word in words {
            row[word] = 1;
        }
        row
    };
    let visible_row = |words: &[usize]| {
        let mut row = with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]);
        for &word in words {
            row[word] = 1;
        }
        row
    };

    // hidden 114 (backgroundLayers, paint-only 7) + 117 (textExtras, 10)
    // -> feature 10, not silently accepted.
    let err = build(&nodes, &[], &[hidden_row(&[114, 117])], &[], &[]).unwrap_err();
    assert_eq!(err, PlanError::Unsupported { feature: 10, node: 1 });
    // hidden 112 (filters 5) + 115 (gridTracks 8) -> feature 8.
    let err = build(&nodes, &[], &[hidden_row(&[112, 115])], &[], &[]).unwrap_err();
    assert_eq!(err, PlanError::Unsupported { feature: 8, node: 1 });
    // hidden 113 (backdropFilters 6) + 118 (tableStyle 11) -> feature 11.
    let err = build(&nodes, &[], &[hidden_row(&[113, 118])], &[], &[]).unwrap_err();
    assert_eq!(err, PlanError::Unsupported { feature: 11, node: 1 });
    // hidden 112 + 119: both paint-only -> accepted, no items.
    let items = build(&nodes, &[], &[hidden_row(&[112, 119])], &[], &[]).unwrap();
    assert!(items.is_empty());
    // Visible control keeps first-word attribution: 114 + 117 -> feature 7.
    let err = build(&nodes, &[], &[visible_row(&[114, 117])], &[], &[]).unwrap_err();
    assert_eq!(err, PlanError::Unsupported { feature: 7, node: 1 });

    // Feature-off decode exposes both features: first unsupported (7) and
    // first non-paint-only (10).
    #[cfg(not(feature = "abi-v2"))]
    {
        let decoded = decode_style(&hidden_row(&[114, 117])).unwrap();
        assert_eq!(decoded.side_ref_feature, Some(7));
        assert_eq!(decoded.side_ref_non_paint_feature, Some(10));
        let decoded = decode_style(&hidden_row(&[112, 119])).unwrap();
        assert_eq!(decoded.side_ref_feature, Some(5));
        assert_eq!(decoded.side_ref_non_paint_feature, None);
    }
    // Under abi-v2 the consumed words (112/113/114/117) decode into refs; the
    // first non-paint unsupported word is still tracked separately.
    #[cfg(feature = "abi-v2")]
    {
        let decoded = decode_style(&hidden_row(&[114, 117])).unwrap();
        assert_eq!(decoded.side_ref_feature, None);
        assert_eq!(decoded.side_ref_non_paint_feature, None);
        let decoded = decode_style(&hidden_row(&[112, 115])).unwrap();
        assert_eq!(decoded.side_ref_feature, Some(8));
        assert_eq!(decoded.side_ref_non_paint_feature, Some(8));
        let decoded = decode_style(&hidden_row(&[112, 119])).unwrap();
        #[cfg(not(feature = "abi-v5"))]
        {
            assert_eq!(decoded.side_ref_feature, Some(12));
            assert_eq!(decoded.side_ref_non_paint_feature, None);
        }
        #[cfg(feature = "abi-v5")]
        {
            assert_eq!(decoded.side_ref_feature, None);
            assert_eq!(decoded.side_ref_non_paint_feature, None);
        }
    }
}

#[test]
fn display_none_prunes_before_visibility_and_side_refs() {
    let rect = Some([0.0, 0.0, 40.0, 20.0]);
    // display:none + hidden + paint-only side ref -> pruned, no error.
    let styles = vec![with_bg(
        with_side_word(
            with_visibility(with_side_word(style_row(), 1, 1), 1),
            112,
            1,
        ),
        [1.0, 0.0, 0.0, 1.0],
    )];
    let nodes = [node(-1, 0, 0, 1, 0, u32::MAX, NODE_KIND_ELEMENT, rect)];
    assert!(build(&nodes, &[], &styles, &[], &[]).unwrap().is_empty());

    // display:none still validates the visibility enum during decode: an
    // unknown visibility code fails closed before the prune.
    let styles = vec![with_visibility(with_side_word(style_row(), 1, 1), 3)];
    let err = build(&nodes, &[], &styles, &[], &[]).unwrap_err();
    assert_eq!(
        err,
        PlanError::Unsupported {
            feature: FEATURE_UNKNOWN_ENUM,
            node: 1
        }
    );
}

#[cfg(feature = "abi-v2")]
mod abi_v2 {
    use super::*;
    use audit_ust1::{
        FilterRow, FilterStep, Length, ShadowLayer, ShadowsRow, SideTables, TextExtrasRow,
        Ust1Document,
    };
    use kernel::plan::{build_plan_with_side, PlanOutput, SideTableView};

    fn side_set(tables: SideTables) -> kernel::side_tables::SideTableSet {
        let doc = Ust1Document {
            style_count: 0,
            strings: Vec::new(),
            tables,
        };
        let bytes = audit_ust1::encode(&doc).expect("ust1 encode");
        let words: Vec<u32> = bytes
            .chunks_exact(4)
            .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect();
        kernel::side_tables::decode_side_tables(&words).expect("ust1 decode")
    }

    fn side_view(set: &kernel::side_tables::SideTableSet) -> SideTableView<'_> {
        SideTableView {
            ust1: set,
            use_ust1_gradients: true,
            use_ust1_transforms: true,
        }
    }

    fn build_side(
        nodes: &[[u32; NODE_STRIDE_U32]],
        children: &[u32],
        styles: &[Vec<u32>],
        runs: &[u32],
        glyphs: &[u32],
        side: Option<&SideTableView<'_>>,
    ) -> Result<PlanOutput, PlanError> {
        let nodes_flat: Vec<u32> = nodes.iter().flat_map(|n| n.iter().copied()).collect();
        let styles_flat = flatten_styles(styles);
        let input = PlanInput {
            viewport: viewport_zero(),
            nodes: &nodes_flat,
            children,
            styles: &styles_flat,
            runs,
            glyphs,
            gradients: &[],
            gradient_stops: &[],
            transforms: &[],
        };
        build_plan_with_side(&input, side)
    }

    fn blur_step(value: f32) -> FilterStep {
        FilterStep {
            kind: 1,
            value,
            resource_id: 0,
            shadow_ref: 0,
            offset_x: 0.0,
            offset_y: 0.0,
            blur: 0.0,
            color: [0.0, 0.0, 0.0, 0.0],
        }
    }

    fn shadow_layer(offset_x: f32, offset_y: f32, blur: f32, color: [f32; 4]) -> ShadowLayer {
        ShadowLayer {
            offset_x,
            offset_y,
            blur,
            spread: 0.0,
            color,
            inset: false,
        }
    }

    #[test]
    fn hidden_element_passes_inherited_text_context_to_visible_child() {
        // Hidden root: opacity 0.5, shadow row (box + text layers), textExtras
        // (stroke). Visible child element + shared-style text node.
        let styles = vec![
            with_side_word(
                with_side_word(
                    with_opacity(with_visibility(with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]), 1), 0.5),
                    109,
                    1,
                ),
                117,
                1,
            ),
            with_bg(style_row(), [0.0, 1.0, 0.0, 1.0]),
        ];
        let nodes = [
            node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, Some([0.0, 0.0, 100.0, 80.0])),
            node(0, 1, 1, 2, 1, u32::MAX, NODE_KIND_ELEMENT, Some([10.0, 10.0, 40.0, 20.0])),
            node(1, 0, 0, 3, 1, 0, NODE_KIND_TEXT, Some([10.0, 10.0, 20.0, 10.0])),
        ];
        let children = [1u32, 2u32];
        let runs = flatten_rows(&[run_row([10.0, 10.0, 20.0, 10.0], 0, 1)]);
        let glyphs = flatten_rows(&[glyph_row([10.0, 10.0, 6.0, 8.0], [0.0, 0.0, 1.0, 1.0])]);

        let mut tables = SideTables::default();
        tables.shadows.push(ShadowsRow {
            target: 3,
            box_layers: 1,
            text_layers: 1,
            layers: vec![
                shadow_layer(2.0, 3.0, 4.0, [0.0, 0.0, 1.0, 0.5]),
                shadow_layer(0.0, 1.0, 2.0, [0.0, 0.0, 0.0, 1.0]),
            ],
        });
        tables.text_extras.push(TextExtrasRow {
            has_text_stroke: true,
            text_stroke_width: 2.0,
            text_stroke_color: [1.0, 0.0, 0.0, 1.0],
            ..Default::default()
        });
        let set = side_set(tables);
        let view = side_view(&set);
        let out = build_side(&nodes, &children, &styles, &runs, &glyphs, Some(&view)).unwrap();

        // Hidden root paints nothing (no background, no box-shadow item);
        // child background + glyph item are emitted.
        assert_eq!(out.items.len(), 2);
        assert_eq!(out.items[0].role, ROLE_CODE_BACKGROUND);
        assert_eq!(out.items[0].node_id, 2);
        assert_eq!(out.items[0].opacity, 0.5);
        assert_eq!(out.items[1].role, ROLE_CODE_GLYPH);
        assert_eq!(out.items[1].node_id, 3);
        assert_eq!(out.items[1].opacity, 0.5);
        // Inherited textExtras stroke reaches the visible child's glyph; the
        // stroke alpha is scaled by the accumulated opacity (0.5).
        let stroke = out.items[1].text_stroke.clone().expect("inherited glyph stroke");
        assert_eq!(stroke.width, 2.0);
        assert_eq!(stroke.color, [1.0, 0.0, 0.0, 0.5]);
        // Inherited text-shadow layer (target 3 text half) reaches the glyph
        // text-shadow output table: [itemIndex, x, y, blur, r, g, b, a] with
        // alpha scaled by the accumulated opacity (0.5).
        assert_eq!(out.text_shadows, vec![1.0, 0.0, 1.0, 2.0, 0.0, 0.0, 0.0, 0.5]);
    }

    #[test]
    fn hidden_element_skips_filter_resolution_but_keeps_inherited_fail_closed() {
        let rect = Some([0.0, 0.0, 40.0, 20.0]);
        let nodes = [node(-1, 0, 0, 1, 0, u32::MAX, NODE_KIND_ELEMENT, rect)];

        // Hidden element with filter/backdrop/backgroundLayers refs and a
        // valid filter table: no composite items and no failure.
        let mut tables = SideTables::default();
        tables.filters.push(FilterRow { steps: vec![blur_step(2.0)] });
        tables.backdrop_filters.push(FilterRow { steps: vec![blur_step(2.0)] });
        let set = side_set(tables);
        let view = side_view(&set);
        for word in [112usize, 113, 114] {
            let hidden = with_bg(
                with_side_word(with_visibility(style_row(), 1), word, 1),
                [1.0, 0.0, 0.0, 1.0],
            );
            let out = build_side(&nodes, &[], &[hidden], &[], &[], Some(&view)).unwrap();
            assert!(out.items.is_empty(), "hidden word {word}");
        }
        // Visible control with filter ref emits background + filter composite.
        let visible = with_bg(with_side_word(style_row(), 112, 1), [1.0, 0.0, 0.0, 1.0]);
        let out = build_side(&nodes, &[], &[visible], &[], &[], Some(&view)).unwrap();
        assert_eq!(out.items.len(), 2);
        assert_eq!(out.items[1].role, kernel::ROLE_CODE_FILTER);

        // Inherited-context words stay fail-closed for a hidden element when
        // their rows are missing: shadow 109 -> feature 2, clipShape 111 ->
        // feature 4, textExtras 117 -> feature 10.
        let empty_set = side_set(SideTables::default());
        let empty_view = side_view(&empty_set);
        for (word, feature) in [(109usize, 2u32), (111, 4), (117, 10)] {
            let hidden = with_bg(
                with_side_word(with_visibility(style_row(), 1), word, 1),
                [1.0, 0.0, 0.0, 1.0],
            );
            let err = build_side(&nodes, &[], &[hidden], &[], &[], Some(&empty_view)).unwrap_err();
            assert_eq!(err, PlanError::Unsupported { feature, node: 1 });
        }
    }

    #[cfg(not(feature = "abi-v4"))]
    #[test]
    fn hidden_visibility_gates_group_isolation_but_subtree_scan_stays_visible_agnostic() {
        let mut tables = SideTables::default();
        tables.filters.push(FilterRow { steps: vec![blur_step(2.0)] });
        let set = side_set(tables);
        let view = side_view(&set);
        let rect = Some([0.0, 0.0, 80.0, 40.0]);

        // Hidden element opacity 0.5 + own filter: no feature 24, no items.
        let nodes = [node(-1, 0, 0, 1, 0, u32::MAX, NODE_KIND_ELEMENT, rect)];
        let hidden = with_bg(
            with_side_word(with_opacity(with_visibility(style_row(), 1), 0.5), 112, 1),
            [1.0, 0.0, 0.0, 1.0],
        );
        let out = build_side(&nodes, &[], &[hidden], &[], &[], Some(&view)).unwrap();
        assert!(out.items.is_empty());

        // Visible element opacity 0.5 + own filter still hits feature 24.
        let visible = with_bg(
            with_side_word(with_opacity(style_row(), 0.5), 112, 1),
            [1.0, 0.0, 0.0, 1.0],
        );
        let err = build_side(&nodes, &[], &[visible], &[], &[], Some(&view)).unwrap_err();
        assert_eq!(
            err,
            PlanError::Unsupported {
                feature: kernel::FEATURE_GROUP_ISOLATION,
                node: 1
            }
        );

        // Visible opacity 0.5 ancestor + hidden descendant carrying a filter:
        // the subtree trigger scan is visibility-agnostic (JS parity), so the
        // ancestor still hits feature 24.
        let nodes = [
            node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, Some([0.0, 0.0, 100.0, 60.0])),
            node(0, 0, 0, 2, 1, u32::MAX, NODE_KIND_ELEMENT, Some([5.0, 5.0, 20.0, 20.0])),
        ];
        let styles = vec![
            with_opacity(style_row(), 0.5),
            with_bg(
                with_side_word(with_visibility(style_row(), 1), 112, 1),
                [1.0, 0.0, 0.0, 1.0],
            ),
        ];
        let err = build_side(&nodes, &[1], &styles, &[], &[], Some(&view)).unwrap_err();
        assert_eq!(
            err,
            PlanError::Unsupported {
                feature: kernel::FEATURE_GROUP_ISOLATION,
                node: 1
            }
        );

        // Hidden opacity 0.5 ancestor + visible descendant carrying a filter:
        // the hidden ancestor skips the check; the visible child (opacity 1)
        // emits its own background + filter composite at inherited opacity.
        let styles = vec![
            with_opacity(with_visibility(style_row(), 1), 0.5),
            with_bg(with_side_word(style_row(), 112, 1), [1.0, 0.0, 0.0, 1.0]),
        ];
        let out = build_side(&nodes, &[1], &styles, &[], &[], Some(&view)).unwrap();
        assert_eq!(out.items.len(), 2);
        assert_eq!(out.items[0].role, ROLE_CODE_BACKGROUND);
        assert_eq!(out.items[0].opacity, 0.5);
        assert_eq!(out.items[1].role, kernel::ROLE_CODE_FILTER);
    }
}

#[cfg(feature = "abi-v4")]
mod abi_v4 {
    use super::*;
    use audit_ust1::{FilterRow, FilterStep, SideTables, Ust1Document};
    use kernel::plan::{build_plan_v4, PlanOutput, SideTableView, V4Input};

    fn side_set(tables: SideTables) -> kernel::side_tables::SideTableSet {
        let doc = Ust1Document {
            style_count: 0,
            strings: Vec::new(),
            tables,
        };
        let bytes = audit_ust1::encode(&doc).expect("ust1 encode");
        let words: Vec<u32> = bytes
            .chunks_exact(4)
            .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect();
        kernel::side_tables::decode_side_tables(&words).expect("ust1 decode")
    }

    fn side_view(set: &kernel::side_tables::SideTableSet) -> SideTableView<'_> {
        SideTableView {
            ust1: set,
            use_ust1_gradients: true,
            use_ust1_transforms: true,
        }
    }

    fn build_v4(
        nodes: &[[u32; NODE_STRIDE_U32]],
        children: &[u32],
        styles: &[Vec<u32>],
        blend_rows: &[u32],
        side: Option<&SideTableView<'_>>,
    ) -> Result<PlanOutput, PlanError> {
        let nodes_flat: Vec<u32> = nodes.iter().flat_map(|n| n.iter().copied()).collect();
        let styles_flat = flatten_styles(styles);
        let input = PlanInput {
            viewport: viewport_zero(),
            nodes: &nodes_flat,
            children,
            styles: &styles_flat,
            runs: &[],
            glyphs: &[],
            gradients: &[],
            gradient_stops: &[],
            transforms: &[],
        };
        let v4 = V4Input { blend_rows };
        build_plan_v4(&input, side, Some(&v4))
    }

    fn blur_step(value: f32) -> FilterStep {
        FilterStep {
            kind: 1,
            value,
            resource_id: 0,
            shadow_ref: 0,
            offset_x: 0.0,
            offset_y: 0.0,
            blur: 0.0,
            color: [0.0, 0.0, 0.0, 0.0],
        }
    }

    #[test]
    fn hidden_element_emits_no_group_and_keeps_legacy_opacity_for_children() {
        // Hidden root opacity 0.5 + blend multiply + visible child: no group
        // markers / group table rows, child keeps the accumulated opacity 0.5.
        let nodes = [
            node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, Some([0.0, 0.0, 100.0, 60.0])),
            node(0, 0, 0, 2, 1, u32::MAX, NODE_KIND_ELEMENT, Some([10.0, 10.0, 30.0, 20.0])),
        ];
        let styles = vec![
            with_opacity(with_visibility(with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]), 1), 0.5),
            with_bg(style_row(), [0.0, 1.0, 0.0, 1.0]),
        ];
        // node rows: root blend multiply (code 1), child normal.
        let blend_rows = [1u32, 0, 0, 0];
        let out = build_v4(&nodes, &[1], &styles, &blend_rows, None).unwrap();
        assert!(out.groups.is_empty(), "hidden blend element emits no group");
        assert_eq!(out.items.len(), 1);
        assert_eq!(out.items[0].node_id, 2);
        assert_eq!(out.items[0].opacity, 0.5);
        assert_eq!(out.items[0].role, ROLE_CODE_BACKGROUND);

        // Visible control: same tree with visible root emits open/background/
        // child/close markers and one group row.
        let styles = vec![
            with_opacity(with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]), 0.5),
            with_bg(style_row(), [0.0, 1.0, 0.0, 1.0]),
        ];
        let out = build_v4(&nodes, &[1], &styles, &blend_rows, None).unwrap();
        assert_eq!(out.groups.len(), kernel::GROUP_STRIDE_FLOATS);
        assert_eq!(out.items.len(), 4);
        assert_eq!(out.items[0].role, kernel::ROLE_CODE_GROUP_OPEN);
        assert_eq!(out.items[3].role, kernel::ROLE_CODE_GROUP_CLOSE);
    }

    #[test]
    fn hidden_filter_is_skipped_but_still_triggers_visible_ancestor_group() {
        let mut tables = SideTables::default();
        tables.filters.push(FilterRow { steps: vec![blur_step(2.0)] });
        let set = side_set(tables);
        let view = side_view(&set);
        let nodes = [
            node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, Some([0.0, 0.0, 100.0, 60.0])),
            node(0, 0, 0, 2, 1, u32::MAX, NODE_KIND_ELEMENT, Some([5.0, 5.0, 20.0, 20.0])),
        ];

        // Hidden child with filter: no filter item, no error.
        let styles = vec![
            with_bg(with_opacity(style_row(), 0.5), [0.2, 0.2, 0.2, 1.0]),
            with_bg(
                with_side_word(with_visibility(style_row(), 1), 112, 1),
                [1.0, 0.0, 0.0, 1.0],
            ),
        ];
        let out = build_v4(&nodes, &[1], &styles, &[0, 0, 0, 0], Some(&view)).unwrap();
        // Hidden child paints nothing; visible root paints at opacity 0.5 and
        // the hidden child's filter still triggers the ancestor group (JS
        // subtreeHasOpacityIsolationTrigger is visibility-agnostic).
        assert_eq!(out.groups.len(), kernel::GROUP_STRIDE_FLOATS, "groups={:?}", out.groups);
        assert_eq!(
            out.items.len(),
            3,
            "items={:?}",
            out.items.iter().map(|i| (i.role, i.node_id)).collect::<Vec<_>>()
        );
        assert_eq!(out.items[0].role, kernel::ROLE_CODE_GROUP_OPEN);
        assert_eq!(out.items[1].role, ROLE_CODE_BACKGROUND);
        assert_eq!(out.items[1].node_id, 1);
        assert_eq!(out.items[1].opacity, 1.0);
        assert_eq!(out.items[2].role, kernel::ROLE_CODE_GROUP_CLOSE);

        // Hidden root with own filter + visible child: no filter item for the
        // hidden root and no group.
        let styles = vec![
            with_opacity(
                with_side_word(with_visibility(style_row(), 1), 112, 1),
                0.5,
            ),
            with_bg(style_row(), [0.0, 1.0, 0.0, 1.0]),
        ];
        let out = build_v4(&nodes, &[1], &styles, &[0, 0, 0, 0], Some(&view)).unwrap();
        assert!(out.groups.is_empty());
        assert_eq!(out.items.len(), 1);
        assert_eq!(out.items[0].node_id, 2);
        assert_eq!(out.items[0].opacity, 0.5);
    }
}
