//! M258 pseudo-element slice tests: tree node kind 2 (`::before` / `::after`)
//! paint order, box paint, placeholder box, content glyph runs, transform
//! handling, extra clip and fail-closed negatives.

use audit_render_plan_kernel as kernel;
use kernel::plan::{
    build_plan, write_item_row, PlanError, PlanInput, Viewport,
};
use kernel::transform::{
    TRANSFORM_FLAG_BAKED_SHIFT, TRANSFORM_FLAG_ORIGIN_PRESENT, TRANSFORM_OFF_BAKED_X,
    TRANSFORM_OFF_BAKED_Y, TRANSFORM_OFF_FLAGS, TRANSFORM_OFF_ORIGIN_X_UNIT,
    TRANSFORM_OFF_ORIGIN_X_VALUE, TRANSFORM_OFF_ORIGIN_Y_UNIT, TRANSFORM_OFF_ORIGIN_Y_VALUE,
    TRANSFORM_OFF_PCT_W,
};
use kernel::{
    FEATURE_GRID_TRACKS, FEATURE_PSEUDO_CONTENT_BOX_UNIT, FEATURE_PSEUDO_DECORATION,
    FEATURE_PSEUDO_SELECTION, FEATURE_PSEUDO_TEXT_GRADIENT, GLYPH_STRIDE_U32,
    GRADIENT_STOP_STRIDE_U32, GRADIENT_STRIDE_U32, INSTANCE_FLAG_GLYPH_STROKE, ITEM_OFF_PLACEHOLDER,
    ITEM_OFF_PSEUDO, ITEM_STRIDE_FLOATS, NODE_KIND_ELEMENT, NODE_KIND_PSEUDO, NODE_KIND_TEXT,
    NODE_STRIDE_U32, PSEUDO_CODE_AFTER, PSEUDO_CODE_BEFORE, PSEUDO_FLAG_CODE_SHIFT,
    PSEUDO_FLAG_CONTENT, PSEUDO_FLAG_DECORATION, PSEUDO_FLAG_EXTRA_CLIP, PSEUDO_FLAG_SELECTION,
    PSEUDO_FLAG_TEXT_GRADIENT, ROLE_CODE_BACKGROUND, ROLE_CODE_GLYPH, ROLE_CODE_PSEUDO_CONTENT,
    RUN_STRIDE_U32, STATUS_OK, STATUS_PROTOCOL_ERROR, STATUS_UNSUPPORTED_FEATURE, STYLE_STRIDE_U32,
    TRANSFORM_STRIDE_U32,
};

fn f32w(v: f32) -> u32 {
    v.to_bits()
}

fn viewport() -> Viewport {
    Viewport {
        width: 300.0,
        height: 200.0,
        dpr: 1.0,
        scroll_x: 0.0,
        scroll_y: 0.0,
    }
}

fn style_row() -> Vec<u32> {
    let mut row = vec![0u32; STYLE_STRIDE_U32];
    row[1] = 2; // display block
    row[4] = 1; // overflow visible
    row
}

fn with_bg(mut row: Vec<u32>, rgba: [f32; 4]) -> Vec<u32> {
    for i in 0..4 {
        row[89 + i] = f32w(rgba[i]);
    }
    row
}

fn with_color(mut row: Vec<u32>, rgba: [f32; 4]) -> Vec<u32> {
    for i in 0..4 {
        row[93 + i] = f32w(rgba[i]);
    }
    row
}

fn with_border(mut row: Vec<u32>, widths: [f32; 4], style_code: u32, rgba: [f32; 4]) -> Vec<u32> {
    for i in 0..4 {
        row[35 + i * 2] = 1; // px
        row[36 + i * 2] = f32w(widths[i]);
        row[97 + i] = f32w(rgba[i]);
    }
    row[86] = style_code;
    row
}

fn with_padding(mut row: Vec<u32>, widths: [f32; 4]) -> Vec<u32> {
    for i in 0..4 {
        row[27 + i * 2] = 1; // px
        row[28 + i * 2] = f32w(widths[i]);
    }
    row
}

fn with_padding_unit(mut row: Vec<u32>, unit: u32) -> Vec<u32> {
    row[27] = unit;
    row[28] = f32w(10.0);
    row
}

fn with_radius(mut row: Vec<u32>, radius: [f32; 4]) -> Vec<u32> {
    for i in 0..4 {
        row[101 + i] = f32w(radius[i]);
    }
    row
}

fn with_opacity(mut row: Vec<u32>, opacity: f32) -> Vec<u32> {
    row[83] = 1;
    row[84] = f32w(opacity);
    row
}

fn with_z(mut row: Vec<u32>, z: i32) -> Vec<u32> {
    row[81] = 1;
    row[82] = z as u32;
    row
}

fn with_ref(row: &mut [u32], word: usize, handle: u32) {
    row[word] = handle + 1;
}

fn node(
    parent: i32,
    child_start: u32,
    child_count: u32,
    node_id: i32,
    style_row: u32,
    run_row: u32,
    kind: u32,
    flags: u32,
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
    row[7] = flags | if rect.is_some() { 1 } else { 0 };
    if let Some(r) = rect {
        for i in 0..4 {
            row[8 + i] = f32w(r[i]);
        }
    }
    row
}

fn pseudo_flags(code: u32, extra: u32) -> u32 {
    (code << PSEUDO_FLAG_CODE_SHIFT) | extra
}

fn push_node(nodes: &mut Vec<u32>, row: [u32; NODE_STRIDE_U32]) -> usize {
    let index = nodes.len() / NODE_STRIDE_U32;
    nodes.extend_from_slice(&row);
    index
}

fn plan_input<'a>(
    nodes: &'a [u32],
    children: &'a [u32],
    styles: &'a [u32],
    runs: &'a [u32],
    glyphs: &'a [u32],
    gradients: &'a [u32],
    stops: &'a [u32],
    transforms: &'a [u32],
) -> PlanInput<'a> {
    PlanInput {
        viewport: viewport(),
        nodes,
        children,
        styles,
        runs,
        glyphs,
        gradients,
        gradient_stops: stops,
        transforms,
    }
}

fn transform_row(
    matrix: [f32; 6],
    pct_w: [f32; 2],
    origin: Option<(u32, f32, u32, f32)>,
    baked: Option<[f32; 2]>,
) -> Vec<u32> {
    let mut row = vec![0u32; TRANSFORM_STRIDE_U32];
    for i in 0..6 {
        row[i] = f32w(matrix[i]);
    }
    row[6] = f32w(pct_w[0]);
    row[7] = f32w(pct_w[1]);
    let mut flags = 0u32;
    if let Some((xu, xv, yu, yv)) = origin {
        flags |= TRANSFORM_FLAG_ORIGIN_PRESENT;
        row[TRANSFORM_OFF_ORIGIN_X_UNIT] = xu;
        row[TRANSFORM_OFF_ORIGIN_X_VALUE] = f32w(xv);
        row[TRANSFORM_OFF_ORIGIN_Y_UNIT] = yu;
        row[TRANSFORM_OFF_ORIGIN_Y_VALUE] = f32w(yv);
    }
    if let Some([bx, by]) = baked {
        flags |= TRANSFORM_FLAG_BAKED_SHIFT;
        row[TRANSFORM_OFF_BAKED_X] = f32w(bx);
        row[TRANSFORM_OFF_BAKED_Y] = f32w(by);
    }
    row[TRANSFORM_OFF_FLAGS] = flags;
    row
}

fn item_word(item: &kernel::plan::Item, offset: usize) -> f32 {
    let mut row = Vec::new();
    write_item_row(item, &mut row);
    assert_eq!(row.len(), ITEM_STRIDE_FLOATS);
    row[offset]
}

#[test]
fn pseudo_before_after_paint_order_and_markers() {
    // root(id 1) with real child(id 2) and ::before / ::after pseudos; the
    // origin children CSR orders ::before first, real children, ::after last.
    let mut styles: Vec<u32> = Vec::new();
    let s_root = styles.len() / STYLE_STRIDE_U32;
    styles.extend(with_bg(style_row(), [0.1, 0.1, 0.1, 1.0]));
    let s_child = styles.len() / STYLE_STRIDE_U32;
    styles.extend(with_bg(style_row(), [0.0, 1.0, 0.0, 1.0]));
    let s_before = styles.len() / STYLE_STRIDE_U32;
    styles.extend(with_bg(with_opacity(style_row(), 0.5), [1.0, 0.0, 0.0, 1.0]));
    let s_after = styles.len() / STYLE_STRIDE_U32;
    styles.extend(with_bg(style_row(), [0.0, 0.0, 1.0, 1.0]));

    let mut nodes: Vec<u32> = Vec::new();
    // node 0 root [0,0,200,100], children CSR [before, child, after]
    let root = push_node(
        &mut nodes,
        node(-1, 0, 3, 1, s_root as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 200.0, 100.0])),
    );
    assert_eq!(root, 0);
    let child = push_node(
        &mut nodes,
        node(0, 0, 0, 2, s_child as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([10.0, 10.0, 50.0, 20.0])),
    );
    let before = push_node(
        &mut nodes,
        node(
            0,
            0,
            0,
            1,
            s_before as u32,
            u32::MAX,
            NODE_KIND_PSEUDO,
            pseudo_flags(PSEUDO_CODE_BEFORE, 0),
            Some([2.0, 2.0, 30.0, 10.0]),
        ),
    );
    let after = push_node(
        &mut nodes,
        node(
            0,
            0,
            0,
            1,
            s_after as u32,
            u32::MAX,
            NODE_KIND_PSEUDO,
            pseudo_flags(PSEUDO_CODE_AFTER, 0),
            Some([40.0, 40.0, 30.0, 10.0]),
        ),
    );
    let children = vec![before as u32, child as u32, after as u32];

    let out = build_plan(&plan_input(&nodes, &children, &styles, &[], &[], &[], &[], &[])).unwrap();
    let roles: Vec<(f64, f64, u32, bool)> = out
        .items
        .iter()
        .map(|it| (it.role, it.node_id as f64, it.pseudo, it.placeholder))
        .collect();
    assert_eq!(
        roles,
        vec![
            (ROLE_CODE_BACKGROUND, 1.0, 0, false), // root
            (ROLE_CODE_BACKGROUND, 1.0, PSEUDO_CODE_BEFORE, false), // ::before first
            (ROLE_CODE_BACKGROUND, 2.0, 0, false), // real child
            (ROLE_CODE_BACKGROUND, 1.0, PSEUDO_CODE_AFTER, false), // ::after last
        ]
    );
    // Serialized pseudo/placeholder words 68 / 69.
    assert_eq!(item_word(&out.items[0], ITEM_OFF_PSEUDO), 0.0);
    assert_eq!(item_word(&out.items[0], ITEM_OFF_PLACEHOLDER), 0.0);
    assert_eq!(item_word(&out.items[1], ITEM_OFF_PSEUDO), PSEUDO_CODE_BEFORE as f32);
    assert_eq!(item_word(&out.items[1], ITEM_OFF_PLACEHOLDER), 0.0);
    assert_eq!(item_word(&out.items[2], ITEM_OFF_PSEUDO), 0.0);
    assert_eq!(item_word(&out.items[3], ITEM_OFF_PSEUDO), PSEUDO_CODE_AFTER as f32);
    // Pseudo opacity is origin accumulated opacity * pseudo opacity.
    assert_eq!(out.items[1].opacity, 0.5);
    assert_eq!(out.items[1].color[3], 0.5);
    // Pseudo items carry the origin node id.
    assert_eq!(out.items[1].node_id, 1);
    assert_eq!(out.items[3].node_id, 1);
}

#[test]
fn pseudo_children_z_index_ordering_matches_generated_children() {
    // ::after with negative z-index paints before the real child; ::before
    // with positive z-index paints after it.
    let mut styles: Vec<u32> = Vec::new();
    let s_root = styles.len() / STYLE_STRIDE_U32;
    styles.extend(style_row());
    let s_child = styles.len() / STYLE_STRIDE_U32;
    styles.extend(with_bg(style_row(), [0.0, 1.0, 0.0, 1.0]));
    let s_before = styles.len() / STYLE_STRIDE_U32;
    styles.extend(with_bg(with_z(style_row(), 2), [1.0, 0.0, 0.0, 1.0]));
    let s_after = styles.len() / STYLE_STRIDE_U32;
    styles.extend(with_bg(with_z(style_row(), -1), [0.0, 0.0, 1.0, 1.0]));

    let mut nodes: Vec<u32> = Vec::new();
    push_node(&mut nodes, node(-1, 0, 3, 1, s_root as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 200.0, 100.0])));
    let child = push_node(&mut nodes, node(0, 0, 0, 2, s_child as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([10.0, 10.0, 50.0, 20.0])));
    let before = push_node(&mut nodes, node(0, 0, 0, 1, s_before as u32, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_BEFORE, 0), Some([2.0, 2.0, 30.0, 10.0])));
    let after = push_node(&mut nodes, node(0, 0, 0, 1, s_after as u32, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_AFTER, 0), Some([40.0, 40.0, 30.0, 10.0])));
    let children = vec![before as u32, child as u32, after as u32];

    let out = build_plan(&plan_input(&nodes, &children, &styles, &[], &[], &[], &[], &[])).unwrap();
    let order: Vec<(f64, u32)> = out.items.iter().map(|it| (it.role, it.pseudo)).collect();
    assert_eq!(
        order,
        vec![
            (ROLE_CODE_BACKGROUND, PSEUDO_CODE_AFTER), // negative z first
            (ROLE_CODE_BACKGROUND, 0),                 // child z 0
            (ROLE_CODE_BACKGROUND, PSEUDO_CODE_BEFORE), // positive z last
        ]
    );
}

#[test]
fn pseudo_placeholder_box_uses_content_rect_and_style() {
    let mut styles: Vec<u32> = Vec::new();
    let s_root = styles.len() / STYLE_STRIDE_U32;
    styles.extend(style_row());
    let s_pseudo = styles.len() / STYLE_STRIDE_U32;
    let pseudo_style = with_radius(
        with_padding(
            with_border(
                with_color(with_opacity(style_row(), 0.5), [0.2, 0.3, 0.4, 1.0]),
                [2.0, 2.0, 2.0, 2.0],
                1,
                [0.0, 0.0, 0.0, 0.0],
            ),
            [3.0, 4.0, 5.0, 6.0],
        ),
        [6.0, 6.0, 6.0, 6.0],
    );
    styles.extend(pseudo_style);

    let mut nodes: Vec<u32> = Vec::new();
    push_node(&mut nodes, node(-1, 0, 1, 7, s_root as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 200.0, 100.0])));
    let pseudo = push_node(
        &mut nodes,
        node(
            0,
            0,
            0,
            7,
            s_pseudo as u32,
            u32::MAX,
            NODE_KIND_PSEUDO,
            pseudo_flags(PSEUDO_CODE_BEFORE, PSEUDO_FLAG_CONTENT),
            Some([10.0, 20.0, 100.0, 50.0]),
        ),
    );
    let children = vec![pseudo as u32];

    let out = build_plan(&plan_input(&nodes, &children, &styles, &[], &[], &[], &[], &[])).unwrap();
    assert_eq!(out.items.len(), 1, "transparent background + no border paint leaves only placeholder");
    let item = &out.items[0];
    assert_eq!(item.kind, 1.0);
    assert_eq!(item.role, ROLE_CODE_PSEUDO_CONTENT);
    assert_eq!(item.node_id, 7);
    // contentBoxRect: x = 10 + borderLeft(2) + padLeft(6) = 18,
    // y = 20 + borderTop(2) + padTop(3) = 25,
    // w = 100 - 8 - (2 + 4) = 86, h = 50 - 5 - (2 + 5) = 38.
    assert_eq!(item.rect, [18.0, 25.0, 86.0, 38.0]);
    // Radii resolve against the pseudo border box (100x50), not the content box.
    assert_eq!(item.radius, [6.0, 6.0, 6.0, 6.0]);
    assert_eq!(item.color, [0.2f32 as f64, 0.3f32 as f64, 0.4f32 as f64, 0.5]);
    assert_eq!(item.border_color, [0.0; 4]);
    assert_eq!(item.border_width, 0.0);
    assert_eq!(item.aux_handle, -1.0);
    assert_eq!(item.flags, 0);
    assert_eq!(item.opacity, 0.5);
    assert!(item.placeholder);
    assert_eq!(item.pseudo, PSEUDO_CODE_BEFORE);
    assert!(item.clip_rect.is_none());
    assert_eq!(item_word(item, ITEM_OFF_PSEUDO), 1.0);
    assert_eq!(item_word(item, ITEM_OFF_PLACEHOLDER), 1.0);
}

#[test]
fn pseudo_placeholder_origin_opacity_and_fallbacks() {
    // Origin opacity multiplies the pseudo opacity; content-box insets that
    // would invert fall back to the border box; an absent pseudo rect falls
    // back to the origin layout rect; empty content paints nothing.
    let mut styles: Vec<u32> = Vec::new();
    let s_root = styles.len() / STYLE_STRIDE_U32;
    styles.extend(with_opacity(style_row(), 0.5));
    let s_inverted = styles.len() / STYLE_STRIDE_U32;
    styles.extend(with_border(
        with_color(style_row(), [0.5, 0.5, 0.5, 1.0]),
        [6.0, 6.0, 6.0, 6.0],
        1,
        [0.0, 0.0, 0.0, 0.0],
    ));
    let s_fallback = styles.len() / STYLE_STRIDE_U32;
    styles.extend(with_padding(with_color(style_row(), [1.0, 0.0, 0.0, 1.0]), [2.0, 2.0, 2.0, 2.0]));
    let s_empty = styles.len() / STYLE_STRIDE_U32;
    styles.extend(with_color(style_row(), [1.0, 0.0, 0.0, 1.0]));

    let mut nodes: Vec<u32> = Vec::new();
    push_node(&mut nodes, node(-1, 0, 3, 9, s_root as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 60.0, 30.0])));
    let inverted = push_node(
        &mut nodes,
        node(0, 0, 0, 9, s_inverted as u32, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_BEFORE, PSEUDO_FLAG_CONTENT), Some([0.0, 0.0, 10.0, 10.0])),
    );
    let fallback = push_node(
        &mut nodes,
        node(0, 0, 0, 9, s_fallback as u32, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_AFTER, PSEUDO_FLAG_CONTENT), None),
    );
    let empty = push_node(
        &mut nodes,
        node(0, 0, 0, 9, s_empty as u32, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_AFTER, 0), Some([0.0, 0.0, 20.0, 20.0])),
    );
    let children = vec![inverted as u32, fallback as u32, empty as u32];

    let out = build_plan(&plan_input(&nodes, &children, &styles, &[], &[], &[], &[], &[])).unwrap();
    assert_eq!(out.items.len(), 2);
    // Inverted content box falls back to the pseudo border box; opacity = 0.5 * 1.
    assert_eq!(out.items[0].role, ROLE_CODE_PSEUDO_CONTENT);
    assert_eq!(out.items[0].rect, [0.0, 0.0, 10.0, 10.0]);
    assert_eq!(out.items[0].color, [0.5, 0.5, 0.5, 0.5]);
    assert_eq!(out.items[0].opacity, 0.5);
    assert_eq!(out.items[0].pseudo, PSEUDO_CODE_BEFORE);
    // Absent pseudo rect falls back to the origin rect [0,0,60,30]; padding
    // inset 2 -> content rect [2,2,56,26].
    assert_eq!(out.items[1].role, ROLE_CODE_PSEUDO_CONTENT);
    assert_eq!(out.items[1].rect, [2.0, 2.0, 56.0, 26.0]);
    assert_eq!(out.items[1].pseudo, PSEUDO_CODE_AFTER);
    assert_eq!(out.items[1].color[3], 0.5);
}

#[test]
fn pseudo_zero_rect_and_empty_skip() {
    let mut styles: Vec<u32> = Vec::new();
    let s_root = styles.len() / STYLE_STRIDE_U32;
    styles.extend(style_row());
    let s_pseudo = styles.len() / STYLE_STRIDE_U32;
    styles.extend(with_bg(with_color(style_row(), [1.0, 1.0, 1.0, 1.0]), [1.0, 0.0, 0.0, 1.0]));
    let mut none_style = style_row();
    none_style[1] = 1; // display none
    let s_none = styles.len() / STYLE_STRIDE_U32;
    styles.extend(none_style);

    let mut nodes: Vec<u32> = Vec::new();
    push_node(&mut nodes, node(-1, 0, 3, 1, s_root as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 100.0])));
    let zero = push_node(&mut nodes, node(0, 0, 0, 1, s_pseudo as u32, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_BEFORE, PSEUDO_FLAG_CONTENT), Some([0.0, 0.0, 0.0, 10.0])));
    let negative = push_node(&mut nodes, node(0, 0, 0, 1, s_pseudo as u32, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_AFTER, PSEUDO_FLAG_CONTENT), Some([0.0, 0.0, 10.0, -1.0])));
    let none = push_node(&mut nodes, node(0, 0, 0, 1, s_none as u32, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_AFTER, PSEUDO_FLAG_DECORATION | PSEUDO_FLAG_CONTENT), Some([0.0, 0.0, 10.0, 10.0])));
    let children = vec![zero as u32, negative as u32, none as u32];

    let out = build_plan(&plan_input(&nodes, &children, &styles, &[], &[], &[], &[], &[])).unwrap();
    assert!(out.items.is_empty(), "zero/negative rect and display:none pseudo emit nothing");
}

#[test]
fn pseudo_content_glyph_runs_use_pseudo_matrix_and_markers() {
    // Pseudo content run chain: glyph items carry the pseudo local matrix,
    // pseudo code marker, origin node id, stroke and opacity.
    let mut styles: Vec<u32> = Vec::new();
    let s_root = styles.len() / STYLE_STRIDE_U32;
    styles.extend(style_row());
    let s_pseudo = styles.len() / STYLE_STRIDE_U32;
    let mut pseudo_style = with_color(style_row(), [0.25, 0.5, 0.75, 1.0]);
    with_ref(&mut pseudo_style, 110, 0);
    styles.extend(pseudo_style);

    let transform = transform_row(
        [1.0, 0.0, 0.0, 1.0, 5.0, 0.0],
        [10.0, 0.0],
        Some((3, 0.0, 3, 0.0)), // origin center of 80x20 -> [40, 10]
        None,
    );
    // tx = 5 + (10 * 80) / 100 = 13
    assert_eq!(transform[TRANSFORM_OFF_PCT_W], f32w(10.0));

    // One run: explicit rect 80x20, two glyphs.
    let mut runs = vec![0u32; RUN_STRIDE_U32];
    let run_rect = [10.0f32, 10.0, 80.0, 20.0];
    for i in 0..4 {
        runs[i] = f32w(run_rect[i]);
    }
    runs[4] = 0; // glyph_start
    runs[5] = 2; // glyph_count
    runs[6] = 1 | 4; // has_color | has_rect
    runs[7] = f32w(1.0);
    runs[8] = f32w(1.0);
    runs[9] = f32w(1.0);
    runs[10] = f32w(1.0);
    runs[12] = u32::MAX;

    let mut glyphs: Vec<u32> = Vec::new();
    let mut push_glyph = |rect: [f32; 4], color: Option<[f32; 4]>, uvs: [f32; 4], tex: f32, stroke: Option<(f32, [f32; 4])>| {
        let mut grow = vec![0u32; GLYPH_STRIDE_U32];
        for i in 0..4 {
            grow[i] = f32w(rect[i]);
            grow[4 + i] = f32w(uvs[i]);
            grow[8 + i] = f32w(color.map(|c| c[i]).unwrap_or(0.0));
            grow[15 + i] = f32w(stroke.map(|(_, c)| c[i]).unwrap_or(0.0));
        }
        grow[12] = (if color.is_some() { 1 } else { 0 }) | 2; // has_color | has_texture
        grow[13] = f32w(tex);
        grow[14] = f32w(stroke.map(|(w, _)| w).unwrap_or(0.0));
        glyphs.extend_from_slice(&grow);
    };
    push_glyph([12.0, 12.0, 8.0, 12.0], None, [0.0, 0.0, 0.5, 1.0], 1.0, None);
    push_glyph([20.0, 12.0, 8.0, 12.0], Some([1.0, 0.5, 0.25, 1.0]), [0.5, 0.0, 1.0, 1.0], 1.0, Some((1.0, [0.0, 0.0, 0.0, 1.0])));

    let mut nodes: Vec<u32> = Vec::new();
    push_node(&mut nodes, node(-1, 0, 1, 3, s_root as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 200.0, 100.0])));
    let pseudo = push_node(
        &mut nodes,
        node(0, 0, 0, 3, s_pseudo as u32, 0, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_AFTER, PSEUDO_FLAG_CONTENT), Some([10.0, 10.0, 80.0, 20.0])),
    );
    let children = vec![pseudo as u32];

    let out = build_plan(&plan_input(&nodes, &children, &styles, &runs, &glyphs, &[], &[], &transform)).unwrap();
    assert_eq!(out.items.len(), 2);
    let first = &out.items[0];
    assert_eq!(first.kind, 5.0);
    assert_eq!(first.role, ROLE_CODE_GLYPH);
    assert_eq!(first.node_id, 3);
    assert_eq!(first.pseudo, PSEUDO_CODE_AFTER);
    assert!(!first.placeholder);
    assert_eq!(first.matrix, [1.0, 0.0, 0.0, 1.0, 13.0, 0.0]);
    assert!(first.transform_origin.is_none(), "GLYPH items never carry a transform origin");
    assert_eq!(first.rect, [12.0, 12.0, 8.0, 12.0]);
    assert_eq!(first.glyph_uvs, Some([0.0, 0.0, 0.5, 1.0]));
    assert_eq!(first.texture_ref, Some(1.0));
    assert_eq!(first.tex_or_atlas_page, 1.0);
    // Run color [1,1,1,1] overrides style color for glyph 0.
    assert_eq!(first.color, [1.0, 1.0, 1.0, 1.0]);
    assert!(first.text_stroke.is_none());
    let second = &out.items[1];
    assert_eq!(second.matrix, [1.0, 0.0, 0.0, 1.0, 13.0, 0.0]);
    assert_eq!(second.color, [1.0, 0.5, 0.25, 1.0]);
    let stroke = second.text_stroke.as_ref().expect("glyph row stroke");
    assert_eq!(stroke.width, 1.0);
    assert_eq!(stroke.color, [0.0, 0.0, 0.0, 1.0]);
    assert_eq!(second.flags, 0);
}

#[test]
fn pseudo_content_run_without_rect_falls_back_to_content_box() {
    // JS normalizeTextRuns uses boundsOfGlyphs, then the content box fallback.
    let mut styles: Vec<u32> = Vec::new();
    let s_root = styles.len() / STYLE_STRIDE_U32;
    styles.extend(style_row());
    let s_pseudo = styles.len() / STYLE_STRIDE_U32;
    styles.extend(with_padding(with_color(style_row(), [0.5, 0.5, 0.5, 1.0]), [4.0, 4.0, 4.0, 4.0]));
    let mut nodes: Vec<u32> = Vec::new();
    push_node(&mut nodes, node(-1, 0, 1, 5, s_root as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 100.0])));

    // Run with no explicit rect and one glyph whose rect is 0x0 -> glyph
    // filtered -> run bounds null -> fallback content box [4,4,92,92];
    // but total glyphs 0 -> placeholder instead. Use a second case: glyph
    // valid rect -> bounds fallback.
    let mut run = vec![0u32; RUN_STRIDE_U32];
    run[4] = 0;
    run[5] = 1;
    run[6] = 0; // no flags -> no rect, no color
    run[12] = u32::MAX;
    let mut glyph = vec![0u32; GLYPH_STRIDE_U32];
    for i in 0..4 {
        glyph[i] = f32w([10.0, 12.0, 6.0, 8.0][i]);
    }
    for i in 0..4 {
        glyph[4 + i] = f32w([0.0, 0.0, 1.0, 1.0][i]);
    }
    let pseudo = push_node(
        &mut nodes,
        node(0, 0, 0, 5, s_pseudo as u32, 0, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_BEFORE, PSEUDO_FLAG_CONTENT), Some([0.0, 0.0, 100.0, 100.0])),
    );
    let children = vec![pseudo as u32];
    let out = build_plan(&plan_input(&nodes, &children, &styles, &run, &glyph, &[], &[], &[])).unwrap();
    assert_eq!(out.items.len(), 1);
    assert_eq!(out.items[0].role, ROLE_CODE_GLYPH);
    // Glyph item uses the glyph rect (10,12,6,8), not the content box.
    assert_eq!(out.items[0].rect, [10.0, 12.0, 6.0, 8.0]);
    assert_eq!(out.items[0].color, [0.5, 0.5, 0.5, 1.0], "style color fallback");

    // All glyphs invalid -> totalGlyphs 0 -> placeholder uses the content box.
    let mut bad_glyph = vec![0u32; GLYPH_STRIDE_U32];
    bad_glyph[2] = f32w(0.0);
    bad_glyph[3] = f32w(0.0);
    let out2 = build_plan(&plan_input(&nodes, &children, &styles, &run, &bad_glyph, &[], &[], &[])).unwrap();
    assert_eq!(out2.items.len(), 1);
    assert_eq!(out2.items[0].role, ROLE_CODE_PSEUDO_CONTENT);
    assert_eq!(out2.items[0].rect, [4.0, 4.0, 92.0, 92.0]);
    assert!(out2.items[0].placeholder);
}

#[test]
fn pseudo_content_all_glyphs_clipped_emits_no_placeholder() {
    // JS: totalGlyphs > 0 enters the glyph branch and returns; a run whose
    // glyphs are all clipped emits neither glyphs nor a placeholder.
    let mut styles: Vec<u32> = Vec::new();
    let s_root = styles.len() / STYLE_STRIDE_U32;
    let mut root_style = style_row();
    root_style[4] = 2; // overflow hidden -> clip [0,0,10,10]
    styles.extend(root_style);
    let s_pseudo = styles.len() / STYLE_STRIDE_U32;
    styles.extend(style_row());
    let mut runs = vec![0u32; RUN_STRIDE_U32];
    for i in 0..4 {
        runs[i] = f32w([100.0, 100.0, 20.0, 20.0][i]);
    }
    runs[4] = 0;
    runs[5] = 1;
    runs[6] = 4; // has_rect
    runs[12] = u32::MAX;
    let mut glyph = vec![0u32; GLYPH_STRIDE_U32];
    for i in 0..4 {
        glyph[i] = f32w([100.0, 100.0, 20.0, 20.0][i]);
    }
    for i in 0..4 {
        glyph[4 + i] = f32w([0.0, 0.0, 1.0, 1.0][i]);
    }
    let mut nodes: Vec<u32> = Vec::new();
    push_node(&mut nodes, node(-1, 0, 1, 1, s_root as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 10.0, 10.0])));
    let pseudo = push_node(&mut nodes, node(0, 0, 0, 1, s_pseudo as u32, 0, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_AFTER, PSEUDO_FLAG_CONTENT), Some([0.0, 0.0, 10.0, 10.0])));
    let children = vec![pseudo as u32];
    let out = build_plan(&plan_input(&nodes, &children, &styles, &runs, &glyph, &[], &[], &[])).unwrap();
    assert!(out.items.is_empty(), "all glyphs clipped: no glyph and no placeholder");
}

#[test]
fn pseudo_transform_ignores_baked_shift_and_resolves_origin() {
    let mut styles: Vec<u32> = Vec::new();
    let s_root = styles.len() / STYLE_STRIDE_U32;
    styles.extend(style_row());
    let s_pseudo = styles.len() / STYLE_STRIDE_U32;
    let mut pseudo_style = with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]);
    with_ref(&mut pseudo_style, 110, 0);
    styles.extend(pseudo_style);

    // Pure translation base matrix with percent translate and baked shift.
    // Kernel pseudo ignores BAKED_SHIFT: paint rect stays at the pseudo rect;
    // matrix = [1,0,0,1, 10 + 10%*80 = 18, 0]; origin right/50% of 80x20 = [80, 10].
    let transform = transform_row(
        [1.0, 0.0, 0.0, 1.0, 10.0, 0.0],
        [10.0, 0.0],
        Some((5, 0.0, 2, 50.0)),
        Some([10.0, 0.0]),
    );
    let mut nodes: Vec<u32> = Vec::new();
    push_node(&mut nodes, node(-1, 0, 1, 4, s_root as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 200.0, 100.0])));
    let pseudo = push_node(
        &mut nodes,
        node(0, 0, 0, 4, s_pseudo as u32, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_BEFORE, 0), Some([10.0, 10.0, 80.0, 20.0])),
    );
    let children = vec![pseudo as u32];
    let out = build_plan(&plan_input(&nodes, &children, &styles, &[], &[], &[], &[], &transform)).unwrap();
    assert_eq!(out.items.len(), 1);
    let item = &out.items[0];
    assert_eq!(item.rect, [10.0, 10.0, 80.0, 20.0], "baked shift ignored for pseudo");
    assert_eq!(item.matrix, [1.0, 0.0, 0.0, 1.0, 18.0, 0.0]);
    assert_eq!(item.transform_origin, Some([80.0, 10.0]));
}

#[test]
fn pseudo_placeholder_origin_resolves_against_content_box() {
    let mut styles: Vec<u32> = Vec::new();
    let s_root = styles.len() / STYLE_STRIDE_U32;
    styles.extend(style_row());
    let s_pseudo = styles.len() / STYLE_STRIDE_U32;
    let mut pseudo_style = with_padding(with_color(style_row(), [1.0, 1.0, 1.0, 1.0]), [10.0, 10.0, 10.0, 10.0]);
    with_ref(&mut pseudo_style, 110, 0);
    styles.extend(pseudo_style);
    // Origin right/50%: box 100x40 -> [100, 20]; content box 80x20 -> [80, 10].
    let transform = transform_row(
        [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
        [0.0, 0.0],
        Some((5, 0.0, 2, 50.0)),
        None,
    );
    let mut nodes: Vec<u32> = Vec::new();
    push_node(&mut nodes, node(-1, 0, 1, 6, s_root as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 200.0, 100.0])));
    let pseudo = push_node(
        &mut nodes,
        node(0, 0, 0, 6, s_pseudo as u32, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_BEFORE, PSEUDO_FLAG_CONTENT), Some([0.0, 0.0, 100.0, 40.0])),
    );
    let children = vec![pseudo as u32];
    let out = build_plan(&plan_input(&nodes, &children, &styles, &[], &[], &[], &[], &transform)).unwrap();
    assert_eq!(out.items.len(), 1);
    assert_eq!(out.items[0].role, ROLE_CODE_PSEUDO_CONTENT);
    assert_eq!(out.items[0].rect, [10.0, 10.0, 80.0, 20.0]);
    assert_eq!(out.items[0].transform_origin, Some([80.0, 10.0]));
}

#[test]
fn pseudo_extra_clip_intersects_origin_clip_and_culls() {
    let mut styles: Vec<u32> = Vec::new();
    let s_root = styles.len() / STYLE_STRIDE_U32;
    let mut root_style = style_row();
    root_style[4] = 2; // overflow hidden
    root_style[5] = 2;
    root_style[6] = 2;
    styles.extend(root_style);
    let s_pseudo = styles.len() / STYLE_STRIDE_U32;
    styles.extend(with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]));

    let mut nodes: Vec<u32> = Vec::new();
    push_node(&mut nodes, node(-1, 0, 1, 1, s_root as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 100.0])));
    // Pseudo's extra clip words live at children CSR index 0..4; the origin's
    // children range [4, 5) lists the pseudo node index (1).
    let mut nodes: Vec<u32> = Vec::new();
    push_node(&mut nodes, node(-1, 4, 1, 1, s_root as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 100.0])));
    let pseudo = push_node(
        &mut nodes,
        node(0, 0, 4, 1, s_pseudo as u32, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_BEFORE, PSEUDO_FLAG_EXTRA_CLIP), Some([-10.0, -10.0, 120.0, 120.0])),
    );
    let mut children: Vec<u32> = vec![f32w(0.0), f32w(0.0), f32w(50.0), f32w(50.0), pseudo as u32];

    let out = build_plan(&plan_input(&nodes, &children, &styles, &[], &[], &[], &[], &[])).unwrap();
    assert_eq!(out.items.len(), 1);
    // box rect stays the pseudo rect; clip = origin clip [0,0,100,100] ∩ extra [0,0,50,50].
    assert_eq!(out.items[0].rect, [-10.0, -10.0, 120.0, 120.0]);
    assert_eq!(out.items[0].clip_rect, Some([0.0, 0.0, 50.0, 50.0]));

    // Extra clip fully outside the pseudo rect culls the box.
    children[0] = f32w(200.0);
    children[1] = f32w(200.0);
    children[2] = f32w(10.0);
    children[3] = f32w(10.0);
    let out2 = build_plan(&plan_input(&nodes, &children, &styles, &[], &[], &[], &[], &[])).unwrap();
    assert!(out2.items.is_empty());
}

#[test]
fn pseudo_unsupported_subcases_fail_closed_with_typed_codes() {
    let make = |extra_flag: u32, style: Vec<u32>, with_content: bool| {
        let mut styles: Vec<u32> = Vec::new();
        let s_root = styles.len() / STYLE_STRIDE_U32;
        styles.extend(style_row());
        let s_pseudo = styles.len() / STYLE_STRIDE_U32;
        styles.extend(style);
        let mut nodes: Vec<u32> = Vec::new();
        push_node(&mut nodes, node(-1, 0, 1, 42, s_root as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 100.0])));
        let flags = pseudo_flags(PSEUDO_CODE_BEFORE, extra_flag | if with_content { PSEUDO_FLAG_CONTENT } else { 0 });
        let pseudo = push_node(&mut nodes, node(0, 0, 0, 42, s_pseudo as u32, u32::MAX, NODE_KIND_PSEUDO, flags, Some([0.0, 0.0, 50.0, 50.0])));
        let children = vec![pseudo as u32];
        (nodes, children, styles)
    };
    let expect_feature = |flag: u32, feature: u32| {
        let (nodes, children, styles) = make(flag, style_row(), true);
        let err = build_plan(&plan_input(&nodes, &children, &styles, &[], &[], &[], &[], &[])).unwrap_err();
        assert_eq!(err, PlanError::Unsupported { feature, node: 42 }, "flag {flag}");
    };
    expect_feature(PSEUDO_FLAG_DECORATION, FEATURE_PSEUDO_DECORATION);
    expect_feature(PSEUDO_FLAG_SELECTION, FEATURE_PSEUDO_SELECTION);
    expect_feature(PSEUDO_FLAG_TEXT_GRADIENT, FEATURE_PSEUDO_TEXT_GRADIENT);

    // Non-px padding on the pseudo style row fails closed only when the
    // content box is needed (content present or run chain supplied).
    let (nodes, children, styles) = make(0, with_padding_unit(style_row(), 2), true);
    let err = build_plan(&plan_input(&nodes, &children, &styles, &[], &[], &[], &[], &[])).unwrap_err();
    assert_eq!(err, PlanError::Unsupported { feature: FEATURE_PSEUDO_CONTENT_BOX_UNIT, node: 42 });
    let (nodes, children, styles) = make(0, with_padding_unit(style_row(), 2), false);
    assert!(build_plan(&plan_input(&nodes, &children, &styles, &[], &[], &[], &[], &[])).is_ok());

    // Side-ref unsupported words keep their feature codes on pseudo style rows
    // (gridTracks word 115 -> feature 8 in every feature profile).
    let mut grid = style_row();
    grid[115] = 1;
    let (nodes, children, styles) = make(0, grid, false);
    let err = build_plan(&plan_input(&nodes, &children, &styles, &[], &[], &[], &[], &[])).unwrap_err();
    assert_eq!(err, PlanError::Unsupported { feature: FEATURE_GRID_TRACKS, node: 42 });

    // display:none pseudo skips subcase checks entirely.
    let mut none = with_padding_unit(style_row(), 2);
    none[1] = 1; // display none
    let (nodes, children, styles) = make(PSEUDO_FLAG_DECORATION | PSEUDO_FLAG_SELECTION, none, true);
    let out = build_plan(&plan_input(&nodes, &children, &styles, &[], &[], &[], &[], &[])).unwrap();
    assert!(out.items.is_empty());
}

fn pseudo_negative(nodes: Vec<u32>, children: Vec<u32>, styles: Vec<u32>) -> PlanError {
    build_plan(&plan_input(&nodes, &children, &styles, &[], &[], &[], &[], &[])).unwrap_err()
}

#[test]
fn pseudo_protocol_negatives() {
    let mut styles: Vec<u32> = Vec::new();
    styles.extend(style_row()); // 0 root
    styles.extend(style_row()); // 1 pseudo / origin
    styles.extend(style_row()); // 2 second pseudo

    let base = |flags: u32, parent_override: Option<i32>, node_id: i32, cs: u32, cc: u32| {
        let mut nodes: Vec<u32> = Vec::new();
        push_node(&mut nodes, node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 100.0])));
        let pseudo = push_node(&mut nodes, node(parent_override.unwrap_or(0), cs, cc, node_id, 1, u32::MAX, NODE_KIND_PSEUDO, flags, Some([0.0, 0.0, 10.0, 10.0])));
        let children = vec![pseudo as u32];
        (nodes, children)
    };

    // Pseudo code 0 / 3 -> pseudo-code-invalid.
    let (nodes, children) = base(0, None, 1, 0, 0);
    assert_eq!(pseudo_negative(nodes, children, styles.clone()), PlanError::Protocol("pseudo-code-invalid"));
    let (nodes, children) = base(3 << PSEUDO_FLAG_CODE_SHIFT, None, 1, 0, 0);
    assert_eq!(pseudo_negative(nodes, children, styles.clone()), PlanError::Protocol("pseudo-code-invalid"));
    // Unknown flags bit -> pseudo-flags-invalid.
    let (nodes, children) = base(pseudo_flags(PSEUDO_CODE_BEFORE, 1 << 8), None, 1, 0, 0);
    assert_eq!(pseudo_negative(nodes, children, styles.clone()), PlanError::Protocol("pseudo-flags-invalid"));
    // Origin node id mismatch.
    let (nodes, children) = base(pseudo_flags(PSEUDO_CODE_BEFORE, 0), None, 2, 0, 0);
    assert_eq!(pseudo_negative(nodes, children, styles.clone()), PlanError::Protocol("pseudo-origin-node-id-mismatch"));
    // Children words without the extra clip flag.
    let (nodes, children) = base(pseudo_flags(PSEUDO_CODE_BEFORE, 0), None, 1, 0, 1);
    assert_eq!(pseudo_negative(nodes, children, styles.clone()), PlanError::Protocol("pseudo-node-has-children"));

    // Pseudo not listed in its origin's children CSR.
    let mut nodes = vec![0u32; 2 * NODE_STRIDE_U32];
    nodes[..NODE_STRIDE_U32].copy_from_slice(&node(-1, 0, 0, 1, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 100.0])));
    nodes[NODE_STRIDE_U32..].copy_from_slice(&node(0, 0, 0, 1, 1, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_BEFORE, 0), Some([0.0, 0.0, 10.0, 10.0])));
    assert_eq!(pseudo_negative(nodes, vec![], styles.clone()), PlanError::Protocol("pseudo-not-in-origin-children"));

    // Pseudo as root (parent -1) -> pseudo-origin-invalid.
    let mut nodes = vec![0u32; NODE_STRIDE_U32];
    nodes.copy_from_slice(&node(-1, 0, 0, 1, 0, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_BEFORE, 0), Some([0.0, 0.0, 10.0, 10.0])));
    assert_eq!(pseudo_negative(nodes, vec![], styles.clone()), PlanError::Protocol("pseudo-origin-invalid"));

    // Origin is a text node -> pseudo-origin-invalid.
    let mut nodes: Vec<u32> = Vec::new();
    push_node(&mut nodes, node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_TEXT, 0, Some([0.0, 0.0, 100.0, 100.0])));
    let pseudo = push_node(&mut nodes, node(0, 0, 0, 1, 1, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_BEFORE, 0), Some([0.0, 0.0, 10.0, 10.0])));
    assert_eq!(pseudo_negative(nodes, vec![pseudo as u32], styles.clone()), PlanError::Protocol("pseudo-origin-invalid"));

    // Origin children order: ::after before a real child / ::before after one.
    let mut styles2: Vec<u32> = Vec::new();
    styles2.extend(style_row()); // 0 root
    styles2.extend(style_row()); // 1 child
    styles2.extend(style_row()); // 2 pseudo
    let mut nodes: Vec<u32> = Vec::new();
    push_node(&mut nodes, node(-1, 0, 2, 1, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 100.0])));
    let child = push_node(&mut nodes, node(0, 0, 0, 2, 1, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 10.0, 10.0])));
    let pseudo = push_node(&mut nodes, node(0, 0, 0, 1, 2, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_AFTER, 0), Some([0.0, 0.0, 10.0, 10.0])));
    let children = vec![pseudo as u32, child as u32];
    assert_eq!(pseudo_negative(nodes.clone(), children, styles2.clone()), PlanError::Protocol("pseudo-child-order-invalid"));
    // ::before after a real child
    let mut nodes2 = nodes.clone();
    nodes2[2 * NODE_STRIDE_U32 + 7] = pseudo_flags(PSEUDO_CODE_BEFORE, 0) | 1;
    assert_eq!(pseudo_negative(nodes2, vec![child as u32, pseudo as u32], styles2.clone()), PlanError::Protocol("pseudo-child-order-invalid"));

    // Extra clip: count mismatch / out of bounds / non-finite.
    let mut nodes: Vec<u32> = Vec::new();
    push_node(&mut nodes, node(-1, 4, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 100.0])));
    let pseudo = push_node(&mut nodes, node(0, 0, 3, 1, 1, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_BEFORE, PSEUDO_FLAG_EXTRA_CLIP), Some([0.0, 0.0, 10.0, 10.0])));
    let children = vec![f32w(0.0), f32w(0.0), f32w(10.0), f32w(10.0), pseudo as u32];
    assert!(matches!(pseudo_negative(nodes.clone(), children.clone(), styles.clone()), PlanError::Protocol("pseudo-clip-out-of-bounds")));
    // Count 4 but range overflows the children array.
    let mut nodes_oob = nodes.clone();
    nodes_oob[NODE_STRIDE_U32 + 1] = 3; // child_start 3, count 4 -> end 7 > 5
    nodes_oob[NODE_STRIDE_U32 + 2] = 4;
    assert!(matches!(pseudo_negative(nodes_oob, children.clone(), styles.clone()), PlanError::Protocol("pseudo-clip-out-of-bounds")));
    // Non-finite clip word (count 4 row).
    let mut nodes_ok = nodes.clone();
    nodes_ok[NODE_STRIDE_U32 + 2] = 4;
    let mut bad = children.clone();
    bad[1] = 0x7fc00000; // NaN in word 1 (y)
    assert!(matches!(pseudo_negative(nodes_ok, bad, styles.clone()), PlanError::Protocol("pseudo-clip-non-finite")));

    // Display:none origin prunes the pseudo subtree.
    let mut nodes: Vec<u32> = Vec::new();
    let mut hidden = style_row();
    hidden[1] = 1;
    let mut styles3: Vec<u32> = Vec::new();
    styles3.extend(hidden);
    styles3.extend(with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]));
    push_node(&mut nodes, node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 100.0])));
    let pseudo = push_node(&mut nodes, node(0, 0, 0, 1, 1, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_BEFORE, 0), Some([0.0, 0.0, 10.0, 10.0])));
    let out = build_plan(&plan_input(&nodes, &[pseudo as u32], &styles3, &[], &[], &[], &[], &[])).unwrap();
    assert!(out.items.is_empty());
    let _ = (GRADIENT_STRIDE_U32, GRADIENT_STOP_STRIDE_U32, TRANSFORM_STRIDE_U32, STATUS_OK, STATUS_PROTOCOL_ERROR, STATUS_UNSUPPORTED_FEATURE, INSTANCE_FLAG_GLYPH_STROKE);
}

#[cfg(feature = "abi-v2")]
mod abi_v2_pseudo {
    use super::*;
    use audit_render_plan_kernel::plan::{build_plan_with_side, SideTableView};
    use audit_render_plan_kernel::side_tables::decode_side_tables;
    use audit_ust1::{
        encode as ust1_encode, Length, ShadowLayer, ShadowsRow, SideTables, TextExtrasRow,
        TransformRow as UstTransformRow, Ust1Document,
    };

    fn unset_len() -> Length {
        Length::unset()
    }

    fn stream(doc: &Ust1Document) -> Vec<u32> {
        let bytes = ust1_encode(doc).expect("ust1 encode");
        assert_eq!(bytes.len() % 4, 0);
        bytes
            .chunks_exact(4)
            .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect()
    }

    fn side_tables_doc() -> Ust1Document {
        let mut tables = SideTables::default();
        tables.transforms.push(UstTransformRow {
            matrix: [1.0, 0.0, 0.0, 1.0, 4.0, 0.0],
            origin_x: Length { unit: 1, value: 5.0, px_term: 0.0 },
            origin_y: Length { unit: 2, value: 50.0, px_term: 0.0 },
            origin_z: unset_len(),
            translate_percent_x: 10.0,
            translate_percent_y: 0.0,
            translate_percent_cross_x: 0.0,
            translate_percent_cross_y: 0.0,
            perspective: unset_len(),
        });
        tables.shadows.push(ShadowsRow {
            target: 3,
            box_layers: 1,
            text_layers: 1,
            layers: vec![
                ShadowLayer {
                    offset_x: 4.0,
                    offset_y: 6.0,
                    blur: 8.0,
                    spread: 2.0,
                    color: [1.0, 0.0, 0.0, 0.5],
                    inset: false,
                },
                ShadowLayer {
                    offset_x: 1.0,
                    offset_y: 1.0,
                    blur: 2.0,
                    spread: 0.0,
                    color: [0.2, 0.2, 0.2, 1.0],
                    inset: false,
                },
            ],
        });
        tables.text_extras.push(TextExtrasRow {
            has_text_stroke: true,
            text_stroke_width: 2.0,
            text_stroke_color: [0.0, 0.0, 0.0, 1.0],
            has_text_fill_color: true,
            text_fill_color: [0.1, 0.2, 0.3, 1.0],
            ..Default::default()
        });
        Ust1Document {
            style_count: 0,
            strings: Vec::new(),
            tables,
        }
    }

    fn pseudo_side_styles(with_fill_only: bool) -> Vec<u32> {
        let mut styles: Vec<u32> = Vec::new();
        styles.extend(style_row()); // 0 root
        let mut pseudo = with_bg(with_color(style_row(), [1.0, 1.0, 1.0, 1.0]), [0.5, 0.25, 0.125, 1.0]);
        with_ref(&mut pseudo, 109, 0); // shadow row 1
        with_ref(&mut pseudo, 110, 0); // transform row 1
        if !with_fill_only {
            with_ref(&mut pseudo, 117, 0); // textExtras row 1 (stroke)
        } else {
            with_ref(&mut pseudo, 117, 0);
        }
        styles.extend(pseudo);
        styles
    }

    #[test]
    fn pseudo_resolves_ust1_transform_shadow_and_text_extras() {
        let words = stream(&side_tables_doc());
        let tables = decode_side_tables(&words).expect("decode side tables");
        let view = SideTableView {
            ust1: &tables,
            use_ust1_gradients: true,
            use_ust1_transforms: true,
        };
        let styles = pseudo_side_styles(false);
        let mut runs = vec![0u32; RUN_STRIDE_U32];
        for i in 0..4 {
            runs[i] = f32w([10.0, 10.0, 80.0, 20.0][i]);
        }
        runs[4] = 0;
        runs[5] = 1;
        runs[6] = 4; // has_rect
        runs[12] = u32::MAX;
        let mut glyph = vec![0u32; GLYPH_STRIDE_U32];
        for i in 0..4 {
            glyph[i] = f32w([12.0, 12.0, 8.0, 12.0][i]);
            glyph[4 + i] = f32w([0.0, 0.0, 1.0, 1.0][i]);
        }
        let mut nodes: Vec<u32> = Vec::new();
        push_node(&mut nodes, node(-1, 0, 1, 3, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 200.0, 100.0])));
        let pseudo = push_node(
            &mut nodes,
            node(0, 0, 0, 3, 1, 0, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_BEFORE, PSEUDO_FLAG_CONTENT), Some([10.0, 10.0, 80.0, 20.0])),
        );
        let children = vec![pseudo as u32];
        let input = plan_input(&nodes, &children, &styles, &runs, &glyph, &[], &[], &[]);
        let out = build_plan_with_side(&input, Some(&view)).unwrap();
        assert_eq!(out.items.len(), 3);
        // Outer shadow before the background box, both with the UST1 transform.
        let shadow = &out.items[0];
        assert_eq!(shadow.role, 5.0);
        assert_eq!(shadow.flags, 1);
        assert_eq!(shadow.aux_handle, 0.0);
        assert_eq!(shadow.extra, [8.0, 2.0, 4.0, 6.0]);
        assert_eq!(shadow.matrix, [1.0, 0.0, 0.0, 1.0, 12.0, 0.0]);
        assert_eq!(shadow.transform_origin, Some([5.0, 10.0]));
        assert_eq!(shadow.pseudo, PSEUDO_CODE_BEFORE);
        let bg = &out.items[1];
        assert_eq!(bg.role, ROLE_CODE_BACKGROUND);
        assert_eq!(bg.matrix, [1.0, 0.0, 0.0, 1.0, 12.0, 0.0]);
        assert_eq!(bg.transform_origin, Some([5.0, 10.0]));
        assert_eq!(bg.pseudo, PSEUDO_CODE_BEFORE);
        // Glyph item: pseudo local matrix, textExtras stroke fallback, no fill
        // override (text fill is overridden by fill; verify fill wins here per
        // the kernel textExtras contract).
        let glyph_item = &out.items[2];
        assert_eq!(glyph_item.role, ROLE_CODE_GLYPH);
        assert_eq!(glyph_item.matrix, [1.0, 0.0, 0.0, 1.0, 12.0, 0.0]);
        assert!(glyph_item.transform_origin.is_none());
        assert_eq!(glyph_item.color, [0.1f32 as f64, 0.2f32 as f64, 0.3f32 as f64, 1.0]);
        let stroke = glyph_item.text_stroke.as_ref().expect("textExtras stroke");
        assert_eq!(stroke.width, 2.0);
        assert_eq!(stroke.color, [0.0, 0.0, 0.0, 1.0]);
        assert_eq!(glyph_item.pseudo, PSEUDO_CODE_BEFORE);
        // Text shadow output table row for the glyph item.
        assert_eq!(out.text_shadows.len(), 8);
        assert_eq!(&out.text_shadows[0..8], &[2.0, 1.0, 1.0, 2.0, 0.2, 0.2, 0.2, 1.0]);
    }

    #[test]
    fn pseudo_placeholder_uses_ust1_transform_origin_and_text_fill() {
        let words = stream(&side_tables_doc());
        let tables = decode_side_tables(&words).expect("decode side tables");
        let view = SideTableView {
            ust1: &tables,
            use_ust1_gradients: true,
            use_ust1_transforms: true,
        };
        let styles = pseudo_side_styles(true);
        let mut nodes: Vec<u32> = Vec::new();
        push_node(&mut nodes, node(-1, 0, 1, 8, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 200.0, 100.0])));
        let pseudo = push_node(
            &mut nodes,
            node(0, 0, 0, 8, 1, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_AFTER, PSEUDO_FLAG_CONTENT), Some([10.0, 10.0, 80.0, 20.0])),
        );
        let children = vec![pseudo as u32];
        let input = plan_input(&nodes, &children, &styles, &[], &[], &[], &[], &[]);
        let out = build_plan_with_side(&input, Some(&view)).unwrap();
        assert_eq!(out.items.len(), 3, "outer shadow + background box + placeholder");
        let placeholder = &out.items[2];
        assert_eq!(placeholder.role, ROLE_CODE_PSEUDO_CONTENT);
        assert!(placeholder.placeholder);
        assert_eq!(placeholder.rect, [10.0, 10.0, 80.0, 20.0]);
        assert_eq!(placeholder.color, [0.1f32 as f64, 0.2f32 as f64, 0.3f32 as f64, 1.0]);
        assert_eq!(placeholder.matrix, [1.0, 0.0, 0.0, 1.0, 12.0, 0.0]);
        assert_eq!(placeholder.transform_origin, Some([5.0, 10.0]));
        assert_eq!(placeholder.pseudo, PSEUDO_CODE_AFTER);
    }
}
