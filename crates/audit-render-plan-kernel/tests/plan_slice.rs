use audit_render_plan_kernel as kernel;
use kernel::gradient::{decode_gradient, radial_geometry_of, GradientKind, GradientTableBuilder};
use kernel::pack::{compute_batches, pack_item_fields, write_instance};
use kernel::plan::{build_items, Item, PlanError, PlanInput, PlanOutput, Viewport};
use kernel::style::{decode_style, StyleError};
use kernel::{
    FEATURE_BORDER_WIDTH_UNIT, FEATURE_GRADIENT_TABLE, FEATURE_SHADOW_TABLE, FEATURE_UNKNOWN_ENUM,
    FEATURE_VISIBILITY, GLYPH_STRIDE_U32, GRADIENT_STRIDE_U32, INSTANCE_FLAG_GLYPH_STROKE,
    INSTANCE_FLAG_GRADIENT_REPEAT, INSTANCE_STRIDE_FLOATS, ITEM_STRIDE_FLOATS, NODE_STRIDE_U32,
    ROLE_CODE_GRADIENT, RUN_STRIDE_U32, STYLE_STRIDE_U32,
};

fn f32w(v: f32) -> u32 {
    v.to_bits()
}

fn style_row() -> Vec<u32> {
    vec![0u32; STYLE_STRIDE_U32]
}

fn with_display(mut row: Vec<u32>, code: u32) -> Vec<u32> {
    row[1] = code;
    row
}

fn with_bg(mut row: Vec<u32>, rgba: [f32; 4]) -> Vec<u32> {
    for i in 0..4 {
        row[89 + i] = f32w(rgba[i]);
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

fn with_color(mut row: Vec<u32>, rgba: [f32; 4]) -> Vec<u32> {
    for i in 0..4 {
        row[93 + i] = f32w(rgba[i]);
    }
    row
}

fn with_overflow_hidden(mut row: Vec<u32>) -> Vec<u32> {
    row[4] = 2;
    row[5] = 2;
    row[6] = 2;
    row
}

#[allow(clippy::too_many_arguments)]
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

fn viewport_zero() -> Viewport {
    Viewport {
        width: 300.0,
        height: 200.0,
        dpr: 1.0,
        scroll_x: 0.0,
        scroll_y: 0.0,
    }
}

fn build(
    nodes: &[[u32; NODE_STRIDE_U32]],
    children: &[u32],
    styles: &[Vec<u32>],
    runs: &[u32],
    glyphs: &[u32],
) -> Result<Vec<Item>, PlanError> {
    let nodes_flat: Vec<u32> = nodes.iter().flat_map(|n| n.iter().copied()).collect();
    let styles_flat: Vec<u32> = styles
        .iter()
        .flat_map(|s| s.iter().copied())
        .collect::<Vec<u32>>();
    let input = PlanInput {
        viewport: viewport_zero(),
        nodes: &nodes_flat,
        children,
        styles: &styles_flat,
        runs,
        glyphs,
        gradients: &[],
        gradient_stops: &[],
    };
    build_items(&input)
}

fn build_plan_with_gradients(
    nodes: &[[u32; NODE_STRIDE_U32]],
    children: &[u32],
    styles: &[Vec<u32>],
    gradients: &[u32],
    gradient_stops: &[u32],
) -> Result<kernel::plan::PlanOutput, PlanError> {
    let nodes_flat: Vec<u32> = nodes.iter().flat_map(|n| n.iter().copied()).collect();
    let styles_flat: Vec<u32> = styles
        .iter()
        .flat_map(|s| s.iter().copied())
        .collect::<Vec<u32>>();
    let input = PlanInput {
        viewport: viewport_zero(),
        nodes: &nodes_flat,
        children,
        styles: &styles_flat,
        runs: &[],
        glyphs: &[],
        gradients,
        gradient_stops,
    };
    kernel::plan::build_plan(&input)
}

/// Encode one gradient row (stride 32) matching the ABI layout.
#[allow(clippy::too_many_arguments)]
fn gradient_row(
    kind: u32,
    repeating: bool,
    angle: f32,
    radius: f32,
    rx: f32,
    ry: f32,
    center_x: f32,
    center_y: f32,
    stop_start: u32,
    stop_count: u32,
    descriptor: &str,
) -> [u32; kernel::GRADIENT_STRIDE_U32] {
    let mut row = [0u32; kernel::GRADIENT_STRIDE_U32];
    row[0] = kind;
    row[1] = if repeating { 1 } else { 0 };
    row[2] = f32w(angle);
    row[3] = f32w(radius);
    row[4] = f32w(rx);
    row[5] = f32w(ry);
    row[6] = f32w(center_x);
    row[7] = f32w(center_y);
    row[8] = stop_start;
    row[9] = stop_count;
    let bytes = descriptor.as_bytes();
    assert!(bytes.len() <= 64);
    row[10] = bytes.len() as u32;
    for (i, byte) in bytes.iter().enumerate() {
        row[12 + i / 4] |= (*byte as u32) << ((i % 4) * 8);
    }
    row
}

fn gradient_stop_row(offset: f32, color: [f32; 4]) -> [u32; kernel::GRADIENT_STOP_STRIDE_U32] {
    let mut row = [0u32; kernel::GRADIENT_STOP_STRIDE_U32];
    row[0] = f32w(offset);
    for i in 0..4 {
        row[1 + i] = f32w(color[i]);
    }
    row
}

fn flatten_u32(rows: &[&[u32]]) -> Vec<u32> {
    rows.iter().flat_map(|r| r.iter().copied()).collect()
}

#[test]
fn style_decode_defaults_and_paint_words() {
    let row = style_row();
    let style = decode_style(&row).expect("zero record decodes");
    assert!(!style.display_none);
    assert!(!style.overflow_x_clips && !style.overflow_y_clips);
    assert_eq!(style.z_index, 0);
    assert_eq!(style.opacity, 1.0);
    assert_eq!(style.border_widths, [0.0; 4]);
    assert_eq!(style.border_width, 0.0);
    assert_eq!(style.border_style, 0);
    assert_eq!(style.bg_color, [0.0; 4]);
    assert_eq!(style.radius, [0.0; 4]);
    assert_eq!(style.side_ref_feature, None);

    let row = with_radius(
        with_border(
            with_bg(
                with_opacity(with_z(with_display(style_row(), 1), -3), 0.25),
                [0.25, 0.5, 0.75, 1.0],
            ),
            [1.0, 2.0, 3.0, 4.0],
            2,
            [0.1, 0.2, 0.3, 0.9],
        ),
        [5.0, 6.0, 7.0, 8.0],
    );
    let style = decode_style(&row).unwrap();
    assert!(style.display_none);
    assert_eq!(style.z_index, -3);
    assert_eq!(style.opacity, 0.25);
    assert_eq!(style.border_widths, [1.0, 2.0, 3.0, 4.0]);
    assert_eq!(style.border_width, 4.0);
    assert_eq!(style.border_style, 2);
    assert_eq!(style.bg_color, [0.25, 0.5, 0.75, 1.0]);
    assert_eq!(style.radius, [5.0, 6.0, 7.0, 8.0]);

    let hidden = with_overflow_hidden(style_row());
    let style = decode_style(&hidden).unwrap();
    assert!(style.overflow_x_clips && style.overflow_y_clips);

    // schema rev != 0 and reserved word non-zero are protocol errors
    let mut bad = style_row();
    bad[0] = 1;
    assert_eq!(decode_style(&bad), Err(StyleError::Protocol));
    let mut bad = style_row();
    bad[120] = 1;
    assert_eq!(decode_style(&bad), Err(StyleError::Protocol));

    // unsupported enum / unit / visibility
    let mut bad = style_row();
    bad[1] = 15;
    assert_eq!(
        decode_style(&bad),
        Err(StyleError::Unsupported(FEATURE_UNKNOWN_ENUM))
    );
    let mut bad = style_row();
    bad[35] = 2;
    assert_eq!(
        decode_style(&bad),
        Err(StyleError::Unsupported(FEATURE_BORDER_WIDTH_UNIT))
    );
    let mut bad = style_row();
    bad[87] = 1;
    assert_eq!(
        decode_style(&bad),
        Err(StyleError::Unsupported(FEATURE_VISIBILITY))
    );
    let mut row = with_border(style_row(), [1.0; 4], 1, [1.0; 4]);
    row[109] = 1;
    assert_eq!(
        decode_style(&row).unwrap().side_ref_feature,
        Some(FEATURE_SHADOW_TABLE)
    );
}

#[test]
fn paint_order_z_index_groups() {
    let styles = vec![
        with_bg(style_row(), [0.2, 0.2, 0.2, 1.0]),
        with_bg(with_z(style_row(), 2), [1.0, 0.0, 0.0, 1.0]),
        with_bg(style_row(), [0.0, 1.0, 0.0, 1.0]),
        with_bg(with_z(style_row(), -1), [0.0, 0.0, 1.0, 1.0]),
        with_bg(with_z(style_row(), 1), [1.0, 1.0, 0.0, 1.0]),
        with_bg(with_z(style_row(), 2), [1.0, 0.0, 1.0, 1.0]),
    ];
    let nodes = [
        node(-1, 0, 5, 1, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 100.0])),
        node(0, 0, 0, 2, 1, u32::MAX, 0, Some([1.0, 1.0, 10.0, 10.0])),
        node(0, 0, 0, 3, 2, u32::MAX, 0, Some([2.0, 2.0, 10.0, 10.0])),
        node(0, 0, 0, 4, 3, u32::MAX, 0, Some([3.0, 3.0, 10.0, 10.0])),
        node(0, 0, 0, 5, 4, u32::MAX, 0, Some([4.0, 4.0, 10.0, 10.0])),
        node(0, 0, 0, 6, 5, u32::MAX, 0, Some([5.0, 5.0, 10.0, 10.0])),
    ];
    let children = [1u32, 2, 3, 4, 5];
    let items = build(&nodes, &children, &styles, &[], &[]).unwrap();
    let order: Vec<i32> = items.iter().map(|i| i.node_id).collect();
    // parent first, then negative z (-1), zero z (order 3), positive z sorted
    // by (z, order): node 5 (z=1), node 2 (z=2, earlier), node 6 (z=2, later)
    assert_eq!(order, vec![1, 4, 3, 5, 2, 6]);
}

#[test]
fn clip_inheritance_padding_box_and_culling() {
    let styles = vec![
        with_bg(style_row(), [0.2, 0.2, 0.2, 1.0]),
        with_bg(with_overflow_hidden(style_row()), [0.5, 0.5, 0.5, 1.0]),
        with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]),
        with_bg(style_row(), [0.0, 1.0, 0.0, 1.0]),
    ];
    // clipper border widths [top=2,right=3,bottom=4,left=5]
    let styles = {
        let mut v = styles;
        v[1] = with_border(
            with_overflow_hidden(style_row()),
            [2.0, 3.0, 4.0, 5.0],
            0,
            [0.0; 4],
        );
        v[1] = with_bg(v[1].clone(), [0.5, 0.5, 0.5, 1.0]);
        v
    };
    let nodes = [
        node(-1, 0, 1, 1, 0, u32::MAX, 0, Some([0.0, 0.0, 300.0, 200.0])),
        node(0, 1, 2, 2, 1, u32::MAX, 0, Some([10.0, 20.0, 80.0, 60.0])),
        node(1, 0, 0, 3, 2, u32::MAX, 0, Some([0.0, 0.0, 100.0, 100.0])),
        node(1, 0, 0, 4, 3, u32::MAX, 0, Some([500.0, 500.0, 10.0, 10.0])),
    ];
    let children = [1u32, 2, 3];
    let items = build(&nodes, &children, &styles, &[], &[]).unwrap();
    let ids: Vec<i32> = items.iter().map(|i| i.node_id).collect();
    assert_eq!(ids, vec![1, 2, 3], "node 4 outside clip must be culled");
    // padding box clip = x + left(5), y + top(2), w - 8, h - 6
    let expected_clip = Some([15.0, 22.0, 72.0, 54.0]);
    assert_eq!(items[0].clip_rect, None);
    assert_eq!(items[1].clip_rect, None);
    assert_eq!(items[2].clip_rect, expected_clip);
}

#[test]
fn box_border_encodings_and_radius_overlap() {
    let styles = vec![
        with_bg(
            with_border(
                with_radius(style_row(), [15.0, 15.0, 15.0, 15.0]),
                [1.0, 2.0, 3.0, 4.0],
                2, // dashed
                [1.0, 0.0, 0.0, 0.8],
            ),
            [0.2, 0.4, 0.6, 0.5],
        ),
        with_border(style_row(), [1.0, 2.0, 3.0, 4.0], 1, [0.0, 1.0, 0.0, 1.0]),
        with_border(style_row(), [2.0, 4.0, 2.0, 4.0], 3, [0.0, 0.0, 1.0, 1.0]),
        with_border(style_row(), [3.0, 3.0, 3.0, 3.0], 2, [1.0, 1.0, 0.0, 1.0]),
    ];
    let nodes = [
        node(-1, 0, 3, 1, 0, u32::MAX, 0, Some([0.0, 0.0, 20.0, 20.0])),
        node(0, 0, 0, 2, 1, u32::MAX, 0, Some([30.0, 0.0, 10.0, 10.0])),
        node(0, 0, 0, 3, 2, u32::MAX, 0, Some([50.0, 0.0, 10.0, 10.0])),
        node(0, 0, 0, 4, 3, u32::MAX, 0, Some([70.0, 0.0, 10.0, 10.0])),
    ];
    let items = build(&nodes, &[1u32, 2, 3], &styles, &[], &[]).unwrap();
    // node 1: bg + dashed border, non-uniform widths -> aExtra + uvRect,
    // borderWidths moved into uvRect, radius scaled by 20/30
    let it = &items[0];
    assert_eq!(it.role, kernel::ROLE_CODE_BACKGROUND);
    assert_eq!(it.a_extra, Some([4.0, 2.0, 0.0, 0.0]));
    assert_eq!(it.uv_rect, Some([1.0, 2.0, 3.0, 4.0]));
    assert_eq!(it.border_widths, None);
    assert_eq!(it.border_style, Some(2));
    assert_eq!(it.extra, [4.0, 0.0, 0.0, 0.0]);
    for r in &it.radius {
        assert!((r - 10.0).abs() < 1e-5, "overlap scaled radius {r}");
    }
    // opacity alpha scaling on bg and border
    assert!((it.color[3] - 0.5).abs() < 1e-6);
    assert!((it.border_color[3] - 0.8).abs() < 1e-6);

    // node 2: border-only solid non-uniform -> role border, borderWidths kept
    let it = &items[1];
    assert_eq!(it.role, kernel::ROLE_CODE_BORDER);
    assert_eq!(it.color, [0.0; 4]);
    assert_eq!(it.border_widths, Some([1.0, 2.0, 3.0, 4.0]));
    assert_eq!(it.a_extra, None);
    assert_eq!(it.uv_rect, None);
    assert_eq!(it.border_style, None);

    // node 3: dotted non-uniform -> uvRect carries widths, borderWidths cleared
    let it = &items[2];
    assert_eq!(it.uv_rect, Some([2.0, 4.0, 2.0, 4.0]));
    assert_eq!(it.border_widths, None);

    // node 4: uniform dashed -> uvRect [0,0,0,0] sentinel, borderWidths None
    let it = &items[3];
    assert_eq!(it.uv_rect, Some([0.0, 0.0, 0.0, 0.0]));
    assert_eq!(it.a_extra, Some([3.0, 2.0, 0.0, 0.0]));
}

#[test]
fn glyph_item_stroke_inheritance_and_culling() {
    // root (opacity 0.5, color white) -> shared-style text with 2 glyphs
    // (0.5 * 1 opacity, glyph stroke alpha scaled), own-style text (own
    // opacity 0.5 multiplies parent's 0.5 -> 0.25)
    let styles = vec![
        with_color(with_opacity(style_row(), 0.5), [1.0, 1.0, 1.0, 1.0]),
        with_color(with_opacity(style_row(), 0.5), [0.2, 0.4, 0.6, 1.0]),
    ];
    let nodes = [
        node(-1, 0, 2, 1, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 100.0])),
        node(0, 0, 0, 2, 0, 0, 1, Some([10.0, 10.0, 80.0, 20.0])),
        node(0, 0, 0, 3, 1, 1, 1, Some([10.0, 40.0, 80.0, 20.0])),
    ];
    // run 0: rect + run color (flag bit0) + run texture (bit1) + has_rect (bit2),
    // 2 glyphs, terminal run of the chain
    let mut runs = vec![0u32; 2 * RUN_STRIDE_U32];
    let run0 = &mut runs[0..RUN_STRIDE_U32];
    for (i, v) in [10.0f32, 10.0, 80.0, 20.0].iter().enumerate() {
        run0[i] = f32w(*v);
    }
    run0[4] = 0; // glyph_start
    run0[5] = 2; // glyph_count
    run0[6] = 1 | 2 | 4; // run color + run texture + explicit rect
    for (i, v) in [0.5f32, 0.5, 0.5, 0.75].iter().enumerate() {
        run0[7 + i] = f32w(*v);
    }
    run0[11] = f32w(2.0);
    run0[12] = u32::MAX;
    let run1 = &mut runs[RUN_STRIDE_U32..2 * RUN_STRIDE_U32];
    for (i, v) in [10.0f32, 40.0, 80.0, 20.0].iter().enumerate() {
        run1[i] = f32w(*v);
    }
    run1[4] = 2;
    run1[5] = 1;
    run1[6] = 4;
    run1[12] = u32::MAX;

    let mut glyphs = vec![0u32; 3 * GLYPH_STRIDE_U32];
    let g = |glyphs: &mut [u32], idx: usize, rect: [f32; 4], uvs: [f32; 4]| {
        let base = idx * GLYPH_STRIDE_U32;
        for i in 0..4 {
            glyphs[base + i] = f32w(rect[i]);
            glyphs[base + 4 + i] = f32w(uvs[i]);
        }
    };
    g(
        &mut glyphs,
        0,
        [10.0, 10.0, 8.0, 12.0],
        [0.0, 0.0, 0.5, 1.0],
    );
    let g0 = 0 * GLYPH_STRIDE_U32;
    glyphs[g0 + 12] = 1; // own color
    for (i, v) in [1.0f32, 0.0, 0.0, 1.0].iter().enumerate() {
        glyphs[g0 + 8 + i] = f32w(*v);
    }
    glyphs[g0 + 14] = f32w(2.0); // stroke width
    for (i, v) in [0.25f32, 0.25, 0.25, 0.5].iter().enumerate() {
        glyphs[g0 + 15 + i] = f32w(*v);
    }
    g(
        &mut glyphs,
        1,
        [20.0, 10.0, 8.0, 12.0],
        [0.5, 0.0, 1.0, 1.0],
    );
    // glyph 2: culled by an overflow clip? none here; uses own style color
    g(
        &mut glyphs,
        2,
        [10.0, 40.0, 8.0, 12.0],
        [0.25, 0.25, 0.75, 0.75],
    );

    let items = build(&nodes, &[1u32, 2], &styles, &runs, &glyphs).unwrap();
    // root has no bg/border -> no item; 3 glyph items
    assert_eq!(items.len(), 3);
    let a = &items[0];
    assert_eq!(a.node_id, 2);
    assert_eq!(a.role, kernel::ROLE_CODE_GLYPH);
    assert_eq!(a.rect, [10.0, 10.0, 8.0, 12.0]);
    // glyph own color alpha 1.0 * opacity 0.5 = 0.5
    assert_eq!(a.color, [1.0, 0.0, 0.0, 0.5]);
    assert_eq!(a.texture_ref, Some(2.0));
    assert_eq!(a.tex_or_atlas_page, 2.0);
    let stroke = a.text_stroke.as_ref().expect("glyph stroke");
    assert_eq!(stroke.width, 2.0);
    assert!(
        (stroke.color[3] - 0.25).abs() < 1e-6,
        "stroke alpha 0.5*0.5"
    );
    assert_eq!(a.glyph_uvs, Some([0.0, 0.0, 0.5, 1.0]));
    assert_eq!(a.opacity, 0.5);

    let b = &items[1];
    // run color alpha 0.75 * opacity 0.5 = 0.375
    assert!((b.color[3] - 0.375).abs() < 1e-6);
    assert_eq!(b.text_stroke, None);
    assert_eq!(b.texture_ref, Some(2.0));
    assert_eq!(b.glyph_uvs, Some([0.5, 0.0, 1.0, 1.0]));

    let c = &items[2];
    // distinct own style: ctx opacity 0.5 * own 0.5 = 0.25; style color
    assert!((c.opacity - 0.25).abs() < 1e-6);
    assert!((c.color[0] - 0.2).abs() < 1e-6);
    assert!((c.color[3] - 0.25).abs() < 1e-6);
    assert_eq!(c.texture_ref, Some(0.0));
}

#[test]
fn instance_packing_layout_and_flags() {
    let style_box = with_bg(
        with_border(
            with_radius(style_row(), [4.0, 4.0, 4.0, 4.0]),
            [2.0, 2.0, 2.0, 2.0],
            1,
            [0.0, 1.0, 0.0, 1.0],
        ),
        [0.25, 0.5, 0.75, 1.0],
    );
    let style_text = with_color(style_row(), [1.0, 1.0, 1.0, 1.0]);
    let nodes = [
        node(-1, 0, 1, 1, 0, u32::MAX, 0, Some([5.0, 6.0, 30.0, 20.0])),
        node(0, 0, 0, 2, 1, 0, 1, Some([10.0, 12.0, 20.0, 10.0])),
    ];
    let mut runs = vec![0u32; RUN_STRIDE_U32];
    for (i, v) in [10.0f32, 12.0, 20.0, 10.0].iter().enumerate() {
        runs[i] = f32w(*v);
    }
    runs[4] = 0;
    runs[5] = 1;
    runs[6] = 4; // explicit run rect
    runs[12] = u32::MAX;
    let mut glyphs = vec![0u32; GLYPH_STRIDE_U32];
    for (i, v) in [10.0f32, 12.0, 8.0, 10.0].iter().enumerate() {
        glyphs[i] = f32w(*v);
    }
    for (i, v) in [0.0f32, 0.0, 0.5, 0.5].iter().enumerate() {
        glyphs[4 + i] = f32w(*v);
    }
    glyphs[12] = 2; // own texture
    glyphs[13] = f32w(3.0);
    glyphs[14] = f32w(1.5); // stroke
    for (i, v) in [0.0f32, 0.0, 1.0, 1.0].iter().enumerate() {
        glyphs[15 + i] = f32w(*v);
    }
    let items = build(&nodes, &[1], &[style_box, style_text], &runs, &glyphs).unwrap();
    assert_eq!(items.len(), 2);

    let box_fields = pack_item_fields(&items[0]);
    assert_eq!(box_fields.len(), INSTANCE_STRIDE_FLOATS);
    assert_eq!(&box_fields[0..4], &[5.0, 6.0, 30.0, 20.0]);
    assert_eq!(&box_fields[4..8], &[1.0, 0.0, 0.0, 1.0]);
    assert_eq!(&box_fields[8..12], &[0.0, 0.0, 0.0, 0.0]);
    assert_eq!(&box_fields[12..16], &[4.0, 4.0, 4.0, 4.0]);
    assert_eq!(&box_fields[16..20], &[0.25, 0.5, 0.75, 1.0]);
    assert_eq!(&box_fields[20..24], &[1.0, 0.0, -1.0, 0.0]);
    assert_eq!(&box_fields[24..28], &[2.0, 0.0, 0.0, 0.0]);
    assert_eq!(&box_fields[28..32], &[0.0, 1.0, 0.0, 1.0]);
    assert_eq!(&box_fields[32..36], &[0.0, 0.0, -1.0, 0.0]); // NO_CLIP
    assert_eq!(&box_fields[36..40], &[0.0, 0.0, 1.0, 1.0]); // DEFAULT_UV
    assert_eq!(&box_fields[40..44], &[4.0, 4.0, 4.0, 4.0]); // radiusY mirrors radius

    let glyph_fields = pack_item_fields(&items[1]);
    assert_eq!(
        &glyph_fields[20..24],
        &[5.0, 3.0, -1.0, INSTANCE_FLAG_GLYPH_STROKE as f64]
    );
    assert_eq!(&glyph_fields[24..28], &[1.5, 1.5, 0.0, 0.0]); // aExtra [width, sdf 1.5, 0, 0]
    assert_eq!(&glyph_fields[28..32], &[0.0, 0.0, 1.0, 1.0]); // stroke color
    assert_eq!(&glyph_fields[36..40], &[0.0, 0.0, 0.5, 0.5]); // glyph UVs

    let mut buffer = vec![0.0f32; 2 * INSTANCE_STRIDE_FLOATS];
    write_instance(&mut buffer, 0, &items[0]);
    write_instance(&mut buffer, 1, &items[1]);
    assert_eq!(&buffer[0..4], &[5.0, 6.0, 30.0, 20.0]);
    assert_eq!(buffer[20], 1.0);
    assert_eq!(buffer[INSTANCE_STRIDE_FLOATS + 20], 5.0);
    assert_eq!(buffer[INSTANCE_STRIDE_FLOATS + 23], 64.0);
}

#[test]
fn batches_default_grouping_and_offsets() {
    // two BOXes page 0 then three GLYPHs: pages 0, 0, 5 then BOX page 0
    let styles = vec![with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]); 2];
    let nodes = [
        node(-1, 0, 1, 1, 0, u32::MAX, 0, Some([0.0, 0.0, 10.0, 10.0])),
        node(0, 0, 0, 2, 1, u32::MAX, 0, Some([20.0, 0.0, 10.0, 10.0])),
    ];
    let items = build(&nodes, &[1], &styles, &[], &[]).unwrap();
    assert_eq!(items.len(), 2);
    let mut inst = vec![0.0f32; 2 * INSTANCE_STRIDE_FLOATS];
    write_instance(&mut inst, 0, &items[0]);
    write_instance(&mut inst, 1, &items[1]);
    // manually patch texture pages to test splitting: page 0 for both (same
    // run merges, kind stays 1)
    let batches = compute_batches(&inst);
    assert_eq!(batches.len(), 1);
    assert_eq!(batches[0].first_instance, 0);
    assert_eq!(batches[0].instance_count, 2);
    assert_eq!(batches[0].kind, 1);
    assert_eq!(batches[0].texture_page, 0);
    assert_eq!(batches[0].byte_offset, 0);
    assert_eq!(batches[0].byte_length, 2 * kernel::INSTANCE_STRIDE_BYTES);

    // patch second instance texPage to 3 -> splits into two batches
    inst[INSTANCE_STRIDE_FLOATS + 21] = 3.0;
    let batches = compute_batches(&inst);
    assert_eq!(batches.len(), 2);
    assert_eq!(
        (batches[0].first_instance, batches[0].instance_count),
        (0, 1)
    );
    assert_eq!(
        (batches[1].first_instance, batches[1].instance_count),
        (1, 1)
    );
    assert_eq!(batches[1].texture_page, 3);
    assert_eq!(batches[1].byte_offset, kernel::INSTANCE_STRIDE_BYTES);

    // mixed kind at same page merges and reports kind = -1 (JS _mixKind)
    inst[INSTANCE_STRIDE_FLOATS + 20] = 5.0;
    inst[INSTANCE_STRIDE_FLOATS + 21] = 0.0;
    inst[INSTANCE_STRIDE_FLOATS + 23] = 64.0;
    let batches = compute_batches(&inst);
    assert_eq!(batches.len(), 1);
    assert_eq!(batches[0].kind, -1);
    assert_eq!(batches[0].instance_count, 2);
}

#[test]
fn unsupported_side_ref_and_protocol_errors_fail_closed() {
    let styles = vec![
        with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]),
        with_bg(with_display(style_row(), 1), [0.0, 1.0, 0.0, 1.0]),
    ];
    let nodes = [
        node(-1, 0, 1, 7, 0, u32::MAX, 0, Some([0.0, 0.0, 50.0, 50.0])),
        node(0, 0, 0, 8, 1, u32::MAX, 0, Some([0.0, 0.0, 10.0, 10.0])),
    ];
    // display:none with side ref: pruned, no error
    let mut hidden = styles[1].clone();
    hidden[109] = 1;
    let ok = build(&nodes, &[1], &[styles[0].clone(), hidden], &[], &[]).unwrap();
    assert_eq!(ok.len(), 1);

    // painted node with side ref fails closed with feature + node id
    let mut bad = styles[0].clone();
    bad[111] = 2;
    let err = build(&nodes, &[1], &[bad, styles[1].clone()], &[], &[]).unwrap_err();
    assert_eq!(
        err,
        PlanError::Unsupported {
            feature: 4,
            node: 7
        }
    );

    // schema rev mismatch -> protocol error
    let mut bad = styles[0].clone();
    bad[0] = 2;
    let err = build(&nodes, &[1], &[bad, styles[1].clone()], &[], &[]).unwrap_err();
    assert_eq!(err, PlanError::Protocol("style-record-invalid"));

    // root parent must be -1
    let mut bad_nodes = nodes;
    bad_nodes[0][0] = 0;
    let err = build(&bad_nodes, &[1], &styles, &[], &[]).unwrap_err();
    assert_eq!(err, PlanError::Protocol("root-parent-must-be-minus-one"));

    // item row serialization covers the full stride
    let items = build(&nodes, &[1], &styles, &[], &[]).unwrap();
    let mut rows = Vec::new();
    kernel::plan::write_item_row(&items[0], &mut rows);
    assert_eq!(rows.len(), ITEM_STRIDE_FLOATS);
    assert_eq!(rows[kernel::ITEM_OFF_KIND], 1.0);
    assert_eq!(rows[kernel::ITEM_OFF_NODE_ID], 7.0);
}

fn run_row(
    rect: [f32; 4],
    glyph_start: u32,
    glyph_count: u32,
    flags: u32,
    next: u32,
) -> [u32; RUN_STRIDE_U32] {
    let mut row = [0u32; RUN_STRIDE_U32];
    for (i, v) in rect.iter().enumerate() {
        row[i] = f32w(*v);
    }
    row[4] = glyph_start;
    row[5] = glyph_count;
    row[6] = flags;
    row[12] = next;
    row
}

fn glyph_row(rect: [f32; 4], uvs: [f32; 4]) -> [u32; GLYPH_STRIDE_U32] {
    let mut row = [0u32; GLYPH_STRIDE_U32];
    for i in 0..4 {
        row[i] = f32w(rect[i]);
        row[4 + i] = f32w(uvs[i]);
    }
    row
}

fn flatten_rows<const N: usize>(rows: &[[u32; N]]) -> Vec<u32> {
    rows.iter().flat_map(|r| r.iter().copied()).collect()
}

fn text_node_fixture(
    style_row_index: u32,
) -> (Vec<Vec<u32>>, [[u32; NODE_STRIDE_U32]; 2], [u32; 1]) {
    let styles = vec![style_row(), style_row()];
    let nodes = [
        node(-1, 0, 1, 1, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 100.0])),
        node(
            0,
            0,
            0,
            2,
            style_row_index,
            0,
            1,
            Some([10.0, 10.0, 20.0, 10.0]),
        ),
    ];
    (styles, nodes, [1u32])
}

#[test]
fn text_node_side_ref_fails_closed() {
    let glyphs = flatten_rows(&[glyph_row([10.0, 10.0, 6.0, 8.0], [0.0, 0.0, 1.0, 1.0])]);

    // shadow word 109 -> feature 2, attributed to the text node id
    let (styles, nodes, children) = text_node_fixture(1);
    let mut style = style_row();
    style[109] = 1;
    let runs = flatten_rows(&[run_row([10.0, 10.0, 20.0, 10.0], 0, 1, 4, u32::MAX)]);
    let err = build(
        &nodes,
        &children,
        &[styles[0].clone(), style.clone()],
        &runs,
        &glyphs,
    )
    .unwrap_err();
    assert_eq!(
        err,
        PlanError::Unsupported {
            feature: 2,
            node: 2
        }
    );

    // textExtras word 118 -> feature 11
    let mut style = style_row();
    style[118] = 1;
    let err = build(
        &nodes,
        &children,
        &[styles[0].clone(), style],
        &runs,
        &glyphs,
    )
    .unwrap_err();
    assert_eq!(
        err,
        PlanError::Unsupported {
            feature: 11,
            node: 2
        }
    );

    // a clean text style row still paints one glyph (control)
    let items = build(
        &nodes,
        &children,
        &[styles[0].clone(), style_row()],
        &runs,
        &glyphs,
    )
    .unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].node_id, 2);
}

#[test]
fn run_chain_emits_every_run() {
    let styles = vec![
        with_color(with_opacity(style_row(), 0.5), [1.0, 1.0, 1.0, 1.0]),
        with_color(style_row(), [0.2, 0.4, 0.6, 1.0]),
    ];
    let nodes = [
        node(-1, 0, 1, 1, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 100.0])),
        node(0, 0, 0, 2, 1, 0, 1, Some([0.0, 0.0, 100.0, 100.0])),
    ];
    // run 0: red, 1 glyph -> run 1; run 1: inherited style color + texture 3,
    // 1 glyph -> run 2; run 2: explicit zero rect (dropped, 1 glyph) -> end
    let mut r0 = run_row([10.0, 10.0, 80.0, 20.0], 0, 1, 1 | 4, 1);
    for (i, v) in [1.0f32, 0.0, 0.0, 1.0].iter().enumerate() {
        r0[7 + i] = f32w(*v);
    }
    let mut r1 = run_row([10.0, 40.0, 80.0, 20.0], 1, 1, 2 | 4, 2);
    r1[11] = f32w(3.0);
    let r2 = run_row([0.0, 0.0, 0.0, 0.0], 2, 1, 4, u32::MAX);
    let runs = flatten_rows(&[r0, r1, r2]);
    let glyphs = flatten_rows(&[
        glyph_row([10.0, 10.0, 8.0, 12.0], [0.0, 0.0, 0.5, 1.0]),
        glyph_row([20.0, 40.0, 8.0, 12.0], [0.5, 0.0, 1.0, 1.0]),
        glyph_row([30.0, 60.0, 8.0, 12.0], [0.25, 0.25, 0.75, 0.75]),
    ]);
    let items = build(&nodes, &[1], &styles, &runs, &glyphs).unwrap();
    assert_eq!(items.len(), 2, "third run dropped by explicit zero rect");
    assert_eq!(items[0].rect, [10.0, 10.0, 8.0, 12.0]);
    assert_eq!(items[0].color, [1.0, 0.0, 0.0, 0.5]);
    assert_eq!(items[0].texture_ref, Some(0.0));
    assert_eq!(items[1].rect, [20.0, 40.0, 8.0, 12.0]);
    assert_eq!(
        items[1].color,
        [0.2f32 as f64, 0.4f32 as f64, 0.6f32 as f64, 0.5]
    );
    assert_eq!(items[1].texture_ref, Some(3.0));
}

#[test]
fn run_rect_flag_semantics_and_non_finite_fail_closed() {
    let clipped_root = with_overflow_hidden(with_bg(style_row(), [0.1, 0.1, 0.1, 1.0]));
    let text_style = style_row();

    // glyph at [40,50,6,10] sits inside the root clip; text node rect is far
    // outside it, so a glyph-bounds fallback (not the node rect) must decide
    // whether the run survives culling.
    let nodes = [
        node(-1, 0, 1, 1, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 100.0])),
        node(0, 0, 0, 2, 1, 0, 1, Some([500.0, 500.0, 20.0, 20.0])),
    ];

    // absent run rect (flags clear): glyph-bounds fallback keeps the glyph
    let runs = flatten_rows(&[run_row([0.0, 0.0, 0.0, 0.0], 0, 1, 0, u32::MAX)]);
    let glyphs = flatten_rows(&[glyph_row([40.0, 50.0, 6.0, 10.0], [0.0, 0.0, 1.0, 1.0])]);
    let items = build(
        &nodes,
        &[1],
        &[clipped_root.clone(), text_style.clone()],
        &runs,
        &glyphs,
    )
    .unwrap();
    assert_eq!(items.len(), 2, "root box + glyph");
    assert_eq!(items[1].rect, [40.0, 50.0, 6.0, 10.0]);

    // explicit zero rect (has_rect bit) drops the run even with a positive glyph
    let runs = flatten_rows(&[run_row([0.0, 0.0, 0.0, 0.0], 0, 1, 4, u32::MAX)]);
    let items = build(
        &nodes,
        &[1],
        &[clipped_root.clone(), text_style.clone()],
        &runs,
        &glyphs,
    )
    .unwrap();
    assert_eq!(items.len(), 1, "only the root box paints");

    // explicit negative rect also drops the run
    let runs = flatten_rows(&[run_row([40.0, 50.0, -6.0, 10.0], 0, 1, 4, u32::MAX)]);
    let items = build(
        &nodes,
        &[1],
        &[clipped_root.clone(), text_style.clone()],
        &runs,
        &glyphs,
    )
    .unwrap();
    assert_eq!(items.len(), 1);

    // explicit rect outside the clip culls the run even though the glyph is inside
    let runs = flatten_rows(&[run_row([500.0, 500.0, 20.0, 20.0], 0, 1, 4, u32::MAX)]);
    let items = build(
        &nodes,
        &[1],
        &[clipped_root.clone(), text_style.clone()],
        &runs,
        &glyphs,
    )
    .unwrap();
    assert_eq!(items.len(), 1);

    // flagged non-finite rect fails closed
    let mut bad_run = run_row([40.0, 50.0, 0.0, 10.0], 0, 1, 4, u32::MAX);
    bad_run[2] = f32::NAN.to_bits();
    let runs = flatten_rows(&[bad_run]);
    let err = build(&nodes, &[1], &[clipped_root, text_style], &runs, &glyphs).unwrap_err();
    assert_eq!(err, PlanError::Protocol("run-rect-non-finite"));
}

#[test]
fn run_chain_cycle_and_out_of_range_fail_closed() {
    let styles = vec![style_row(), style_row()];
    let nodes = [
        node(-1, 0, 1, 1, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 100.0])),
        node(0, 0, 0, 2, 1, 0, 1, Some([10.0, 10.0, 20.0, 10.0])),
    ];
    let glyphs = flatten_rows(&[glyph_row([10.0, 10.0, 6.0, 8.0], [0.0, 0.0, 1.0, 1.0])]);

    // run0 -> run1 -> run0 cycle
    let runs = flatten_rows(&[
        run_row([10.0, 10.0, 20.0, 10.0], 0, 1, 4, 1),
        run_row([10.0, 10.0, 20.0, 10.0], 0, 1, 4, 0),
    ]);
    let err = build(&nodes, &[1], &styles, &runs, &glyphs).unwrap_err();
    assert_eq!(err, PlanError::Protocol("run-chain-cycle"));

    // next link out of range
    let runs = flatten_rows(&[run_row([10.0, 10.0, 20.0, 10.0], 0, 1, 4, 5)]);
    let err = build(&nodes, &[1], &styles, &runs, &glyphs).unwrap_err();
    assert_eq!(err, PlanError::Protocol("run-row-out-of-range"));
}

fn with_gradient_ref(mut row: Vec<u32>, ref_id: u32) -> Vec<u32> {
    row[108] = ref_id;
    row
}

fn assert_close(actual: f64, expected: f64, tol: f64, label: &str) {
    assert!(
        (actual - expected).abs() <= tol,
        "{label}: expected {expected} ± {tol}, got {actual}"
    );
}

#[test]
fn gradient_stop_normalization_matches_css_distribution() {
    let red = [1.0, 0.0, 0.0, 1.0];
    let blue = [0.0, 0.0, 1.0, 1.0];
    let green = [0.0, 1.0, 0.0, 1.0];
    let stops = kernel::gradient::resolve_gradient_stop_offsets(&[(None, red), (None, blue)]);
    assert_eq!(
        stops.iter().map(|s| s.offset).collect::<Vec<_>>(),
        vec![0.0, 1.0]
    );

    let mixed = kernel::gradient::resolve_gradient_stop_offsets(&[
        (None, red),
        (Some(0.25), green),
        (None, blue),
        (None, red),
        (Some(0.75), blue),
        (None, green),
    ]);
    let offsets: Vec<f64> = mixed.iter().map(|s| s.offset).collect();
    assert_close(offsets[0], 0.0, 1e-12, "mixed[0]");
    assert_close(offsets[1], 0.25, 1e-12, "mixed[1]");
    assert_close(offsets[2], 0.25 + 0.5 / 3.0, 1e-12, "mixed[2]");
    assert_close(offsets[3], 0.25 + 1.0 / 3.0, 1e-12, "mixed[3]");
    assert_close(offsets[4], 0.75, 1e-12, "mixed[4]");
    assert_close(offsets[5], 1.0, 1e-12, "mixed[5]");

    let clamped = kernel::gradient::resolve_gradient_stop_offsets(&[
        (Some(0.5), red),
        (Some(0.2), green),
        (Some(0.8), blue),
        (None, red),
    ]);
    assert_eq!(
        clamped.iter().map(|s| s.offset).collect::<Vec<_>>(),
        vec![0.5, 0.5, 0.8, 1.0]
    );

    let single = kernel::gradient::resolve_gradient_stop_offsets(&[(None, red)]);
    assert_eq!(
        single.iter().map(|s| s.offset).collect::<Vec<_>>(),
        vec![0.0]
    );
}

#[test]
fn gradient_decode_and_radial_geometry_match_js_reference() {
    let red = [1.0, 0.0, 0.0, 1.0];
    let blue = [0.0, 0.0, 1.0, 1.0];
    let stop_rows = flatten_u32(&[&gradient_stop_row(0.0, red), &gradient_stop_row(1.0, blue)]);

    // linear default angle when the f32 angle word is NaN
    let rows = flatten_u32(&[&gradient_row(
        0,
        false,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        0,
        2,
        "",
    )]);
    let linear = decode_gradient(&rows, &stop_rows, 0).unwrap().unwrap();
    assert_eq!(linear.kind, GradientKind::Linear);
    assert_eq!(linear.angle, 180.0);
    assert!(!linear.repeating);
    assert_eq!(linear.stops.len(), 2);

    // repeating flag + angle
    let rows = flatten_u32(&[&gradient_row(
        0,
        true,
        45.0,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        0,
        2,
        "",
    )]);
    let repeating = decode_gradient(&rows, &stop_rows, 0).unwrap().unwrap();
    assert!(repeating.repeating);
    assert_eq!(repeating.angle, 45.0);

    // radial explicit geometry on a 100x40 rect
    let rect = [0.0, 0.0, 100.0, 40.0];
    let rows = flatten_u32(&[&gradient_row(
        1, false, 180.0, 12.0, 30.0, 10.0, 5.0, -5.0, 0, 2, "",
    )]);
    let explicit = decode_gradient(&rows, &stop_rows, 0).unwrap().unwrap();
    let geom = radial_geometry_of(&explicit, &rect);
    assert_eq!(geom, [30.0, 10.0, 5.0, -5.0]);

    // explicit radius circle
    let rows = flatten_u32(&[&gradient_row(
        1,
        false,
        180.0,
        12.0,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        0,
        2,
        "",
    )]);
    let circle = decode_gradient(&rows, &stop_rows, 0).unwrap().unwrap();
    assert_eq!(radial_geometry_of(&circle, &rect), [12.0, 12.0, 0.0, 0.0]);

    // default ellipse farthest-corner at center
    let rows = flatten_u32(&[&gradient_row(
        1,
        false,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        0,
        2,
        "",
    )]);
    let default_radial = decode_gradient(&rows, &stop_rows, 0).unwrap().unwrap();
    let geom = radial_geometry_of(&default_radial, &rect);
    assert_close(geom[0], 50.0 * std::f64::consts::SQRT_2, 1e-6, "default rx");
    assert_close(geom[1], 20.0 * std::f64::consts::SQRT_2, 1e-6, "default ry");
    assert_eq!(&geom[2..], &[0.0, 0.0]);

    // circle closest-side at center
    let rows = flatten_u32(&[&gradient_row(
        1,
        false,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        0,
        2,
        "circle closest-side at center",
    )]);
    let closest = decode_gradient(&rows, &stop_rows, 0).unwrap().unwrap();
    assert_eq!(radial_geometry_of(&closest, &rect), [20.0, 20.0, 0.0, 0.0]);

    // ellipse farthest-corner at left top
    let rows = flatten_u32(&[&gradient_row(
        1,
        false,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        0,
        2,
        "ellipse farthest-corner at left top",
    )]);
    let corner = decode_gradient(&rows, &stop_rows, 0).unwrap().unwrap();
    let geom = radial_geometry_of(&corner, &rect);
    assert_close(geom[0], 100.0 * std::f64::consts::SQRT_2, 1e-6, "corner rx");
    assert_close(geom[1], 40.0 * std::f64::consts::SQRT_2, 1e-6, "corner ry");
    assert_eq!(&geom[2..], &[-50.0, -20.0]);

    // circle at 25% 75%
    let rows = flatten_u32(&[&gradient_row(
        1,
        false,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        0,
        2,
        "circle at 25% 75%",
    )]);
    let percent = decode_gradient(&rows, &stop_rows, 0).unwrap().unwrap();
    let geom = radial_geometry_of(&percent, &rect);
    let expected_r = 75.0f64.hypot(30.0);
    assert_close(geom[0], expected_r, 1e-6, "percent rx");
    assert_close(geom[1], expected_r, 1e-6, "percent ry");
    assert_eq!(&geom[2..], &[-25.0, 10.0]);
}

#[test]
fn gradient_row_decode_fails_closed() {
    let stop_rows = flatten_u32(&[
        &gradient_stop_row(0.0, [1.0, 0.0, 0.0, 1.0]),
        &gradient_stop_row(1.0, [0.0, 0.0, 1.0, 1.0]),
    ]);
    let base = gradient_row(
        0,
        false,
        90.0,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        0,
        2,
        "",
    );
    let decode = |mutate: &dyn Fn(&mut [u32; GRADIENT_STRIDE_U32])| {
        let mut row = base;
        mutate(&mut row);
        decode_gradient(&row, &stop_rows, 0)
    };
    assert_eq!(decode(&|r| r[0] = 2), Err("gradient-row-invalid"));
    assert_eq!(decode(&|r| r[1] = 3), Err("gradient-row-invalid"));
    assert_eq!(decode(&|r| r[11] = 1), Err("gradient-row-invalid"));
    assert_eq!(decode(&|r| r[28] = 1), Err("gradient-row-invalid"));
    assert_eq!(decode(&|r| r[10] = 65), Err("gradient-row-invalid"));
    assert_eq!(
        decode(&|r| {
            r[10] = 1;
            r[12] = 0x80;
        }),
        Err("gradient-descriptor-invalid")
    );
    assert_eq!(
        decode(&|r| {
            r[8] = 1;
            r[9] = 2;
        }),
        Err("gradient-stop-range-out-of-bounds")
    );
    assert_eq!(decode(&|r| r[9] = 0).unwrap(), None);

    let mut bad_stops = stop_rows.clone();
    bad_stops[5] = 1;
    let row = base;
    assert_eq!(
        decode_gradient(&row, &bad_stops, 0),
        Err("gradient-stop-row-invalid")
    );

    // out-of-table row index is bounded inside decode as well
    assert_eq!(
        decode_gradient(&row, &stop_rows, 1),
        Err("gradient-ref-out-of-range")
    );
}

#[test]
fn gradient_table_builder_dedupes_and_grows() {
    let mut builder = GradientTableBuilder::new();
    assert!(builder.build().is_none());
    let group_a = vec![(0.0, [1.0, 0.0, 0.0, 1.0]), (1.0, [0.0, 0.0, 1.0, 1.0])];
    assert_eq!(builder.add_stops(&group_a), (0, 2));
    assert_eq!(
        builder.add_stops(&group_a),
        (0, 2),
        "identical stops dedupe"
    );
    assert_eq!(builder.add_stops(&[(0.0, [0.0, 0.0, 0.0, 0.0])]), (2, 1));
    let table = builder.build().unwrap();
    assert_eq!(table.stop_count, 3);
    assert_eq!(table.used_texels, 6);
    assert_eq!(table.width, 16);
    assert_eq!(table.version, 1);
    assert_eq!(table.data.len(), 64);
    assert_eq!(&table.data[0..8], &[1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0]);
    assert_eq!(
        &table.data[8..16],
        &[0.0, 0.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0]
    );

    // 18 stops (36 texels) grow the capacity from 16 to 64 texels
    let mut grow = GradientTableBuilder::new();
    for i in 0..6 {
        let stops: Vec<(f64, [f64; 4])> = (0..3)
            .map(|k| {
                (
                    k as f64 / 2.0,
                    [0.125 + i as f64 * 0.125, k as f64 / 2.0, 0.5, 1.0],
                )
            })
            .collect();
        assert_eq!(grow.add_stops(&stops), (i * 3, 3));
    }
    let table = grow.build().unwrap();
    assert_eq!(table.stop_count, 18);
    assert_eq!(table.used_texels, 36);
    assert_eq!(table.width, 64);
    assert_eq!(table.data.len(), 256);
    assert_eq!(
        &table.data[0..8],
        &[0.125, 0.0, 0.5, 1.0, 0.0, 0.0, 0.0, 0.0]
    );
    assert_eq!(
        &table.data[136..144],
        &[0.75, 1.0, 0.5, 1.0, 1.0, 0.0, 0.0, 0.0]
    );

    // lists truncate to GRADIENT_TABLE_MAX_STOPS (64)
    let mut big = GradientTableBuilder::new();
    let many: Vec<(f64, [f64; 4])> = (0..70)
        .map(|i| (i as f64 / 69.0, [1.0, 0.0, 0.0, 1.0]))
        .collect();
    assert_eq!(big.add_stops(&many), (0, 64));
    assert_eq!(big.build().unwrap().stop_count, 64);
}

#[test]
fn gradient_plan_emission_order_opacity_and_table() {
    // root: gradient + border + bgColor (background suppressed, border follows)
    let root_style = with_radius(
        with_border(
            with_opacity(
                with_bg(with_gradient_ref(style_row(), 1), [1.0, 0.0, 0.0, 1.0]),
                0.5,
            ),
            [2.0, 2.0, 2.0, 2.0],
            1,
            [0.0, 0.0, 1.0, 1.0],
        ),
        [4.0, 4.0, 4.0, 4.0],
    );
    let child_style = with_gradient_ref(style_row(), 2);
    let nodes = [
        node(-1, 0, 2, 1, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 100.0])),
        node(0, 0, 0, 2, 1, u32::MAX, 0, Some([0.0, 0.0, 30.0, 30.0])),
        node(0, 0, 0, 3, 1, u32::MAX, 0, Some([40.0, 40.0, 20.0, 20.0])),
    ];
    let gradients = flatten_u32(&[
        &gradient_row(
            0,
            false,
            90.0,
            f32::NAN,
            f32::NAN,
            f32::NAN,
            f32::NAN,
            f32::NAN,
            0,
            2,
            "",
        ),
        &gradient_row(1, true, f32::NAN, f32::NAN, 30.0, 10.0, 5.0, -5.0, 2, 2, ""),
    ]);
    let stops = flatten_u32(&[
        &gradient_stop_row(0.0, [1.0, 0.0, 0.0, 1.0]),
        &gradient_stop_row(1.0, [0.0, 1.0, 0.0, 1.0]),
        &gradient_stop_row(0.0, [0.0, 0.0, 1.0, 1.0]),
        &gradient_stop_row(1.0, [1.0, 1.0, 1.0, 1.0]),
    ]);
    let out: PlanOutput = build_plan_with_gradients(
        &nodes,
        &[1, 2],
        &[root_style, child_style],
        &gradients,
        &stops,
    )
    .unwrap();
    assert_eq!(out.items.len(), 4);
    let grad_item = &out.items[0];
    assert_eq!(grad_item.kind, 2.0);
    assert_eq!(grad_item.role, ROLE_CODE_GRADIENT);
    assert_eq!(
        grad_item.aux_handle, 0.0,
        "v2 row id 1 -> resolver handle 0"
    );
    assert_eq!(grad_item.rect, [0.0, 0.0, 100.0, 100.0]);
    assert_eq!(grad_item.radius, [4.0, 4.0, 4.0, 4.0]);
    assert_eq!(grad_item.extra, [90.0, 0.0, 2.0, 0.0]);
    assert_eq!(grad_item.uv_rect, None);
    assert!(
        grad_item.color[3] == 0.5,
        "first stop alpha scaled by opacity"
    );
    assert_eq!(grad_item.border_width, 0.0);
    assert_eq!(grad_item.flags, 0);

    let border_item = &out.items[1];
    assert_eq!(border_item.kind, 1.0);
    assert_eq!(border_item.role, 2.0, "border-only box after the gradient");
    assert_eq!(border_item.color, [0.0, 0.0, 0.0, 0.0]);
    assert!(border_item.border_color[3] == 0.5);

    for radial in &out.items[2..] {
        assert_eq!(radial.kind, 3.0);
        assert_eq!(radial.role, ROLE_CODE_GRADIENT);
        assert_eq!(radial.aux_handle, 1.0);
        assert_eq!(radial.extra, [30.0, 10.0, 5.0, -5.0]);
        assert_eq!(radial.uv_rect, Some([2.0, 2.0, 0.0, 0.0]));
        assert_eq!(radial.flags, INSTANCE_FLAG_GRADIENT_REPEAT);
    }
    assert_eq!(out.items[2].node_id, 2);
    assert_eq!(out.items[3].node_id, 3);

    let table = out.grad_table.expect("grad table built");
    assert_eq!(table.stop_count, 4);
    assert_eq!(table.used_texels, 8);
    assert_eq!(table.width, 16);
    assert_eq!(
        &table.data[0..8],
        &[1.0, 0.0, 0.0, 0.5, 0.0, 0.0, 0.0, 0.0],
        "root stops scaled by opacity 0.5"
    );
    assert_eq!(
        &table.data[16..24],
        &[0.0, 0.0, 1.0, 0.5, 0.0, 0.0, 0.0, 0.0],
        "child stops inherit the root opacity"
    );

    // instance prep for gradient kinds: aParams [kind, 0, aux, flags]
    let fields = pack_item_fields(&out.items[2]);
    assert_eq!(
        &fields[20..24],
        &[3.0, 0.0, 1.0, INSTANCE_FLAG_GRADIENT_REPEAT as f64]
    );
    assert_eq!(&fields[24..28], &[30.0, 10.0, 5.0, -5.0]);
    assert_eq!(&fields[36..40], &[2.0, 2.0, 0.0, 0.0]);
    let lin_fields = pack_item_fields(grad_item);
    assert_eq!(&lin_fields[20..24], &[2.0, 0.0, 0.0, 0.0]);
    assert_eq!(
        &lin_fields[36..40],
        &[0.0, 0.0, 1.0, 1.0],
        "linear keeps default UV"
    );
}

#[test]
fn gradient_fail_closed_and_culled_gradients_do_not_intern_stops() {
    let style = with_gradient_ref(style_row(), 1);
    let nodes = [node(
        -1,
        0,
        0,
        7,
        0,
        u32::MAX,
        0,
        Some([0.0, 0.0, 50.0, 50.0]),
    )];

    // no gradient rows: feature 1
    let err = match build_plan_with_gradients(&nodes, &[], &[style.clone()], &[], &[]) {
        Ok(_) => panic!("expected failure"),
        Err(err) => err,
    };
    assert_eq!(
        err,
        PlanError::Unsupported {
            feature: FEATURE_GRADIENT_TABLE,
            node: 7
        }
    );

    // out-of-range ref once rows exist
    let gradient = gradient_row(
        0,
        false,
        90.0,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        f32::NAN,
        0,
        2,
        "",
    );
    let stops = flatten_u32(&[
        &gradient_stop_row(0.0, [1.0, 0.0, 0.0, 1.0]),
        &gradient_stop_row(1.0, [0.0, 1.0, 0.0, 1.0]),
    ]);
    let err = match build_plan_with_gradients(
        &nodes,
        &[],
        &[with_gradient_ref(style_row(), 2)],
        &gradient,
        &stops,
    ) {
        Ok(_) => panic!("expected failure"),
        Err(err) => err,
    };
    assert_eq!(err, PlanError::Protocol("gradient-ref-out-of-range"));

    // culled gradient (clipped away by a zero-height ancestor clip) interns no stops
    let clip_root = with_overflow_hidden(with_bg(style_row(), [0.5, 0.5, 0.5, 1.0]));
    // root has zero-height padding box at depth 1? keep depth 2: root -> wrapper -> clipper -> gradient
    let nodes2 = [
        node(-1, 0, 1, 1, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 100.0])),
        node(0, 1, 1, 2, 1, u32::MAX, 0, Some([10.0, 10.0, 20.0, 20.0])),
        node(1, 2, 1, 3, 2, u32::MAX, 0, Some([10.0, 10.0, 20.0, 20.0])),
        node(2, 3, 0, 4, 3, u32::MAX, 0, Some([10.0, 10.0, 20.0, 20.0])),
    ];
    let styles = vec![
        style_row(),
        clip_root,
        with_overflow_hidden(with_border(style_row(), [10.0; 4], 1, [1.0; 4])),
        with_gradient_ref(style_row(), 1),
    ];
    let out = build_plan_with_gradients(&nodes2, &[1, 2, 3], &styles, &gradient, &stops).unwrap();
    assert_eq!(
        out.items.len(),
        2,
        "wrapper box + clipper border box; gradient child culled"
    );
    assert!(out.grad_table.is_none(), "culled gradient interns no stops");
}
