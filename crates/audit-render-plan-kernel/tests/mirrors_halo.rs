//! M262 S2a contract tests: mirror / item-extra reattachment mapping and
//! text-shadow halo / glyph-stroke semantics.
//!
//! The JS-oracle parity checks live in
//! `test/air-render-plan-kernel/mirrors-halo.test.mjs`; these Rust tests pin
//! the kernel-side contract: mirror rows are derivable from item row fields
//! (boxes / textRuns / backdropBlurs / filters), the text-shadow table rows
//! carry the reattach payload, clip shapes attach to own element/pseudo/text
//! items and inherit down the subtree, and the composite filter/backdrop items
//! keep their mirror-derivation invariants.

use audit_render_plan_kernel as kernel;
use kernel::pack::pack_item_fields;
use kernel::plan::{build_plan, write_item_row, PlanError, PlanInput, Viewport};
use kernel::{
    FEATURE_CLIP_SHAPE_TABLE, FEATURE_SHADOW_TABLE, GLYPH_STRIDE_U32, INSTANCE_FLAG_GLYPH_STROKE,
    ITEM_OFF_BORDER_COLOR, ITEM_OFF_BORDER_WIDTH, ITEM_OFF_COLOR, ITEM_OFF_KIND, ITEM_OFF_NODE_ID,
    ITEM_OFF_PLACEHOLDER, ITEM_OFF_PSEUDO, ITEM_OFF_RECT, ITEM_OFF_ROLE,
    ITEM_OFF_TEXT_STROKE_COLOR, ITEM_OFF_TEXT_STROKE_PRESENT, ITEM_OFF_TEXT_STROKE_WIDTH,
    ITEM_STRIDE_FLOATS, KIND_BOX, KIND_GLYPH, NODE_KIND_ELEMENT, NODE_KIND_PSEUDO, NODE_KIND_TEXT,
    NODE_STRIDE_U32, PSEUDO_CODE_BEFORE, PSEUDO_FLAG_CODE_SHIFT, PSEUDO_FLAG_CONTENT,
    ROLE_CODE_BACKGROUND, ROLE_CODE_GLYPH, ROLE_CODE_PSEUDO_CONTENT, RUN_STRIDE_U32,
    STYLE_STRIDE_U32,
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

fn with_border(mut row: Vec<u32>, width: f32, style_code: u32, rgba: [f32; 4]) -> Vec<u32> {
    for i in 0..4 {
        row[35 + i * 2] = 1; // px
        row[36 + i * 2] = f32w(width);
        row[97 + i] = f32w(rgba[i]);
    }
    row[86] = style_code;
    row
}

fn with_color(mut row: Vec<u32>, rgba: [f32; 4]) -> Vec<u32> {
    for i in 0..4 {
        row[93 + i] = f32w(rgba[i]);
    }
    row
}

fn with_radius(mut row: Vec<u32>, radius: f32) -> Vec<u32> {
    for i in 0..4 {
        row[101 + i] = f32w(radius);
    }
    row
}

#[cfg(feature = "abi-v2")]
fn with_opacity(mut row: Vec<u32>, opacity: f32) -> Vec<u32> {
    row[83] = 1;
    row[84] = f32w(opacity);
    row
}

#[cfg(feature = "abi-v2")]
fn with_ref(mut row: Vec<u32>, word: usize, handle_zero_based: u32) -> Vec<u32> {
    row[word] = handle_zero_based + 1;
    row
}

fn node(
    parent: i32,
    child_start: u32,
    child_count: u32,
    node_id: i32,
    style_row_idx: u32,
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
    row[4] = style_row_idx;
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

fn glyph_row(
    rect: [f32; 4],
    uvs: [f32; 4],
    color: Option<[f32; 4]>,
    stroke: Option<(f32, [f32; 4])>,
) -> Vec<u32> {
    let mut row = vec![0u32; GLYPH_STRIDE_U32];
    for i in 0..4 {
        row[i] = f32w(rect[i]);
        row[4 + i] = f32w(uvs[i]);
        // color / stroke color words default 0
    }
    if let Some(c) = color {
        row[12] |= 1;
        for i in 0..4 {
            row[8 + i] = f32w(c[i]);
        }
    }
    if let Some((width, sc)) = stroke {
        row[14] = f32w(width);
        for i in 0..4 {
            row[15 + i] = f32w(sc[i]);
        }
    }
    row
}

fn run_row(
    rect: Option<[f32; 4]>,
    glyph_start: u32,
    glyph_count: u32,
    next: u32,
) -> Vec<u32> {
    let mut row = vec![0u32; RUN_STRIDE_U32];
    if let Some(r) = rect {
        for i in 0..4 {
            row[i] = f32w(r[i]);
        }
        row[6] |= 4; // has_rect
    }
    row[4] = glyph_start;
    row[5] = glyph_count;
    row[12] = next;
    row
}

fn input<'a>(
    nodes: &'a [u32],
    children: &'a [u32],
    styles: &'a [u32],
    runs: &'a [u32],
    glyphs: &'a [u32],
) -> PlanInput<'a> {
    PlanInput {
        viewport: viewport(),
        nodes,
        children,
        styles,
        runs,
        glyphs,
        gradients: &[],
        gradient_stops: &[],
        transforms: &[],
    }
}

fn item_row(item: &kernel::plan::Item) -> Vec<f32> {
    let mut row = Vec::new();
    write_item_row(item, &mut row);
    assert_eq!(row.len(), ITEM_STRIDE_FLOATS);
    row
}

fn at(row: &[f32], offset: usize) -> f32 {
    row[offset]
}

// ---------------------------------------------------------------------------
// Feature-off contract: boxes / textRuns mirror fields + glyph stroke rows
// ---------------------------------------------------------------------------

#[test]
fn box_mirror_fields_and_text_run_contract() {
    // root(id 1) with bg+border+radius, a shared-style text child with two
    // chained runs (one invalid glyph skipped, one stroked glyph), and a
    // content pseudo placeholder (role 8).
    let mut styles: Vec<u32> = Vec::new();
    let s_root = styles.len() / STYLE_STRIDE_U32;
    styles.extend(with_radius(
        with_border(
            with_bg(style_row(), [0.1, 0.1, 0.1, 1.0]),
            2.0,
            1,
            [1.0, 1.0, 1.0, 1.0],
        ),
        4.0,
    ));
    let s_pseudo = styles.len() / STYLE_STRIDE_U32;
    styles.extend(with_bg(
        with_color(style_row(), [0.2, 0.3, 0.4, 1.0]),
        [0.5, 0.0, 0.0, 1.0],
    ));

    let glyphs: Vec<u32> = [
        glyph_row([5.0, 5.0, 20.0, 20.0], [0.0, 0.0, 0.5, 1.0], None, None),
        // zero-width glyph: skipped (normalizeGlyph drops it)
        glyph_row([30.0, 5.0, 0.0, 20.0], [0.5, 0.0, 0.75, 1.0], None, None),
        glyph_row(
            [5.0, 30.0, 20.0, 20.0],
            [0.0, 0.5, 0.5, 1.0],
            None,
            Some((1.5, [1.0, 0.0, 0.0, 1.0])),
        ),
    ]
    .concat();
    let runs: Vec<u32> = [
        run_row(Some([5.0, 5.0, 60.0, 20.0]), 0, 2, 1),
        run_row(Some([5.0, 30.0, 60.0, 20.0]), 2, 1, u32::MAX),
    ]
    .concat();

    // Node 1: root element; node 2: ::before pseudo; node 3: text child.
    // Document/paint order: root, pseudo (before bucket first), text child.
    let mut nodes: Vec<u32> = Vec::new();
    nodes.extend_from_slice(&node(
        -1,
        0,
        2,
        1,
        s_root as u32,
        u32::MAX,
        NODE_KIND_ELEMENT,
        0,
        Some([0.0, 0.0, 200.0, 100.0]),
    ));
    nodes.extend_from_slice(&node(
        0,
        0,
        0,
        1,
        s_pseudo as u32,
        u32::MAX,
        NODE_KIND_PSEUDO,
        pseudo_flags(PSEUDO_CODE_BEFORE, PSEUDO_FLAG_CONTENT),
        Some([120.0, 10.0, 60.0, 30.0]),
    ));
    nodes.extend_from_slice(&node(
        0,
        0,
        0,
        2,
        s_root as u32,
        0,
        NODE_KIND_TEXT,
        0,
        Some([5.0, 5.0, 60.0, 50.0]),
    ));
    let children = [1u32, 2];
    let out = build_plan(&input(&nodes, &children, &styles, &runs, &glyphs)).expect("build");
    // Order: root box, pseudo box, pseudo placeholder, run1 glyph, run2 glyph.
    assert_eq!(out.items.len(), 5);

    let box_rows: Vec<Vec<f32>> = out.items.iter().map(item_row).collect();
    // Root combined background+border box (role 1).
    assert_eq!(at(&box_rows[0], ITEM_OFF_KIND), KIND_BOX as f32);
    assert_eq!(at(&box_rows[0], ITEM_OFF_ROLE), ROLE_CODE_BACKGROUND as f32);
    assert_eq!(at(&box_rows[0], ITEM_OFF_NODE_ID), 1.0);
    assert_eq!(
        &box_rows[0][ITEM_OFF_RECT..ITEM_OFF_RECT + 4],
        &[0.0, 0.0, 200.0, 100.0]
    );
    assert_eq!(
        &box_rows[0][ITEM_OFF_COLOR..ITEM_OFF_COLOR + 4],
        &[0.1, 0.1, 0.1, 1.0]
    );
    assert_eq!(
        &box_rows[0][ITEM_OFF_BORDER_COLOR..ITEM_OFF_BORDER_COLOR + 4],
        &[1.0, 1.0, 1.0, 1.0]
    );
    assert_eq!(at(&box_rows[0], ITEM_OFF_BORDER_WIDTH), 2.0);
    assert_eq!(
        &box_rows[0][kernel::ITEM_OFF_RADIUS..kernel::ITEM_OFF_RADIUS + 4],
        &[4.0, 4.0, 4.0, 4.0]
    );
    assert_eq!(at(&box_rows[0], ITEM_OFF_PSEUDO), 0.0);
    assert_eq!(at(&box_rows[0], ITEM_OFF_PLACEHOLDER), 0.0);

    // Pseudo background box + placeholder box (role 8, word 68 = ::before,
    // word 69 = placeholder marker, nodeId = origin node id).
    assert_eq!(at(&box_rows[1], ITEM_OFF_ROLE), ROLE_CODE_BACKGROUND as f32);
    assert_eq!(at(&box_rows[1], ITEM_OFF_PSEUDO), 1.0);
    assert_eq!(at(&box_rows[2], ITEM_OFF_KIND), KIND_BOX as f32);
    assert_eq!(at(&box_rows[2], ITEM_OFF_ROLE), ROLE_CODE_PSEUDO_CONTENT as f32);
    assert_eq!(at(&box_rows[2], ITEM_OFF_NODE_ID), 1.0);
    assert_eq!(at(&box_rows[2], ITEM_OFF_PSEUDO), 1.0);
    assert_eq!(at(&box_rows[2], ITEM_OFF_PLACEHOLDER), 1.0);
    assert_eq!(
        &box_rows[2][ITEM_OFF_COLOR..ITEM_OFF_COLOR + 4],
        &[0.2, 0.3, 0.4, 1.0]
    );

    // textRuns contract: GLYPH items emit in run-chain order, glyph-row order,
    // skipping invalid glyphs; each carries nodeId and the glyph screen rect.
    assert_eq!(at(&box_rows[3], ITEM_OFF_KIND), KIND_GLYPH as f32);
    assert_eq!(at(&box_rows[3], ITEM_OFF_ROLE), ROLE_CODE_GLYPH as f32);
    assert_eq!(at(&box_rows[3], ITEM_OFF_NODE_ID), 2.0);
    assert_eq!(
        &box_rows[3][ITEM_OFF_RECT..ITEM_OFF_RECT + 4],
        &[5.0, 5.0, 20.0, 20.0]
    );
    assert_eq!(at(&box_rows[4], ITEM_OFF_NODE_ID), 2.0);
    assert_eq!(
        &box_rows[4][ITEM_OFF_RECT..ITEM_OFF_RECT + 4],
        &[5.0, 30.0, 20.0, 20.0]
    );
    // The zero-width glyph produced no item: two of the three staged glyphs
    // painted, matching the textRuns `instanceIndex` mapping contract.
    assert_eq!(out.items.len(), 5);

    // Stroked glyph item row words 56..61.
    assert_eq!(at(&box_rows[4], ITEM_OFF_TEXT_STROKE_PRESENT), 1.0);
    assert_eq!(at(&box_rows[4], ITEM_OFF_TEXT_STROKE_WIDTH), 1.5);
    assert_eq!(
        &box_rows[4][ITEM_OFF_TEXT_STROKE_COLOR..ITEM_OFF_TEXT_STROKE_COLOR + 4],
        &[1.0, 0.0, 0.0, 1.0]
    );
    assert_eq!(at(&box_rows[3], ITEM_OFF_TEXT_STROKE_PRESENT), 0.0);
}

#[test]
fn glyph_stroke_item_row_and_instance_packing_contract() {
    let mut styles: Vec<u32> = Vec::new();
    styles.extend(with_bg(style_row(), [0.1, 0.1, 0.1, 1.0]));
    styles.extend(with_bg(style_row(), [0.0, 0.0, 0.0, 0.0])); // own text style row
    let s_text = 1u32;

    let glyphs: Vec<u32> = [
        // visible fill + stroke
        glyph_row(
            [10.0, 10.0, 20.0, 20.0],
            [0.0, 0.0, 0.25, 1.0],
            Some([0.0, 1.0, 0.0, 1.0]),
            Some((2.0, [1.0, 0.0, 0.0, 1.0])),
        ),
        // hollow fill (alpha 0) + stroke: shader band only, stroke kept
        glyph_row(
            [30.0, 10.0, 20.0, 20.0],
            [0.25, 0.0, 0.5, 1.0],
            Some([1.0, 1.0, 1.0, 0.0]),
            Some((3.0, [0.0, 0.0, 1.0, 1.0])),
        ),
        // zero-width stroke: no stroke payload
        glyph_row(
            [50.0, 10.0, 20.0, 20.0],
            [0.5, 0.0, 0.75, 1.0],
            None,
            Some((0.0, [1.0, 0.0, 0.0, 1.0])),
        ),
        // transparent stroke color: no stroke payload
        glyph_row(
            [70.0, 10.0, 20.0, 20.0],
            [0.75, 0.0, 1.0, 1.0],
            None,
            Some((2.0, [1.0, 0.0, 0.0, 0.0])),
        ),
    ]
    .concat();
    let runs = run_row(Some([5.0, 5.0, 100.0, 30.0]), 0, 4, u32::MAX);
    let mut nodes: Vec<u32> = Vec::new();
    nodes.extend_from_slice(&node(
        -1,
        0,
        1,
        1,
        s_text,
        u32::MAX,
        NODE_KIND_ELEMENT,
        0,
        Some([0.0, 0.0, 200.0, 100.0]),
    ));
    nodes.extend_from_slice(&node(
        0,
        0,
        0,
        2,
        s_text,
        0,
        NODE_KIND_TEXT,
        0,
        Some([5.0, 5.0, 100.0, 30.0]),
    ));
    let children = [1u32];
    let out = build_plan(&input(&nodes, &children, &styles, &runs, &glyphs)).expect("build");
    // Root element shares the transparent bg style row -> no box item; four
    // glyph items.
    assert_eq!(out.items.len(), 4);

    let rows: Vec<Vec<f32>> = out.items.iter().map(item_row).collect();
    assert_eq!(at(&rows[0], ITEM_OFF_TEXT_STROKE_PRESENT), 1.0);
    assert_eq!(at(&rows[0], ITEM_OFF_TEXT_STROKE_WIDTH), 2.0);
    assert_eq!(at(&rows[1], ITEM_OFF_TEXT_STROKE_PRESENT), 1.0);
    assert_eq!(at(&rows[1], ITEM_OFF_TEXT_STROKE_WIDTH), 3.0);
    assert_eq!(at(&rows[1], ITEM_OFF_COLOR + 3), 0.0, "hollow fill keeps stroke");
    assert_eq!(at(&rows[2], ITEM_OFF_TEXT_STROKE_PRESENT), 0.0);
    assert_eq!(at(&rows[3], ITEM_OFF_TEXT_STROKE_PRESENT), 0.0);

    // Instance packing contract mirrors `renderPlanItemToInstanceFields`: the
    // stroke flag rides aParams[3] |= 64, aExtra = [width, 1.5, 0, 0], and
    // aBorderColor = stroke color; non-stroked glyphs stay flag-free.
    for (index, width, stroke_color) in [
        (0usize, 2.0f64, [1.0f64, 0.0, 0.0, 1.0]),
        (1usize, 3.0f64, [0.0f64, 0.0, 1.0, 1.0]),
    ] {
        let fields = pack_item_fields(&out.items[index]);
        let flags = fields[23] as u32;
        assert_ne!(flags & INSTANCE_FLAG_GLYPH_STROKE, 0, "glyph {index} stroke flag");
        assert_eq!(&fields[24..28], &[width, 1.5, 0.0, 0.0]);
        assert_eq!(&fields[28..32], &stroke_color);
    }
    for index in [2usize, 3] {
        let fields = pack_item_fields(&out.items[index]);
        assert_eq!(fields[23] as u32 & INSTANCE_FLAG_GLYPH_STROKE, 0, "glyph {index} no stroke flag");
        assert_eq!(&fields[24..28], &[0.0, 0.0, 0.0, 0.0]);
    }
}

#[test]
fn feature_off_shadow_and_clip_side_refs_fail_closed() {
    let styles = with_bg(style_row(), [0.2, 0.2, 0.2, 1.0]);
    for (word, feature) in [(109usize, FEATURE_SHADOW_TABLE), (111usize, FEATURE_CLIP_SHAPE_TABLE)] {
        let mut style = styles.clone();
        style[word] = 1;
        let nodes = node(
            -1,
            0,
            0,
            7,
            0,
            u32::MAX,
            NODE_KIND_ELEMENT,
            0,
            Some([10.0, 10.0, 80.0, 40.0]),
        );
        let err = build_plan(&input(&nodes, &[], &style, &[], &[])).unwrap_err();
        assert_eq!(
            err,
            PlanError::Unsupported {
                feature,
                node: 7
            },
            "word {word}"
        );
    }
}

// ---------------------------------------------------------------------------
// abi-v2 contract: side-table driven mirrors, halo rows, clip shapes, filters
// ---------------------------------------------------------------------------

#[cfg(feature = "abi-v2")]
mod abi_v2_contract {
    use super::*;
    use audit_ust1::{
        encode as ust1_encode, Axis, ClipPoint, ClipShapeRow, FilterRow, FilterStep, Length,
        ShadowLayer, ShadowsRow, SideTables, Ust1Document,
    };
    use kernel::plan::{build_plan_with_side, Item, PlanOutput, SideTableView};
    use kernel::side_tables::{decode_side_tables, SideTableSet};
    use kernel::{
        INSTANCE_FLAG_CLIP_PATH, KIND_BACKDROP_BLUR, KIND_LAYER_QUAD, PSEUDO_CODE_AFTER,
        ROLE_CODE_BACKDROP_BLUR, ROLE_CODE_FILTER, TEXT_SHADOW_STRIDE_FLOATS,
    };

    fn len(unit: u32, value: f32) -> Length {
        Length {
            unit,
            value,
            px_term: 0.0,
        }
    }

    fn unset_axis() -> Axis {
        Axis::unset()
    }

    fn word_stream(doc: &Ust1Document) -> Vec<u32> {
        let bytes = ust1_encode(doc).expect("ust1 encode");
        bytes
            .chunks_exact(4)
            .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect()
    }

    fn side_set(doc: &Ust1Document) -> SideTableSet {
        decode_side_tables(&word_stream(doc)).expect("decode side tables")
    }

    fn doc_with(tables: SideTables) -> Ust1Document {
        Ust1Document {
            style_count: 0,
            strings: Vec::new(),
            tables,
        }
    }

    fn build_side<'a>(input: &'a PlanInput<'a>, set: &'a SideTableSet) -> Result<PlanOutput, PlanError> {
        let view = SideTableView {
            ust1: set,
            use_ust1_gradients: true,
            use_ust1_transforms: true,
        };
        build_plan_with_side(input, Some(&view))
    }

    fn shadow_row(target: u32, box_layers: u32, text_layers: u32, layers: Vec<ShadowLayer>) -> ShadowsRow {
        ShadowsRow {
            target,
            box_layers,
            text_layers,
            layers,
        }
    }

    fn shadow_layer(x: f32, y: f32, blur: f32, spread: f32, color: [f32; 4], inset: bool) -> ShadowLayer {
        ShadowLayer {
            offset_x: x,
            offset_y: y,
            blur,
            spread,
            color,
            inset,
        }
    }

    fn polygon_row(fill_rule: u32, points: Vec<(Length, Length)>, ref_box: [f32; 4]) -> ClipShapeRow {
        ClipShapeRow {
            kind: 1,
            fill_rule,
            points: points
                .into_iter()
                .map(|(x, y)| ClipPoint { x, y })
                .collect(),
            inset_top: Length::unset(),
            inset_right: Length::unset(),
            inset_bottom: Length::unset(),
            inset_left: Length::unset(),
            round_horizontal: Vec::new(),
            round_vertical: Vec::new(),
            radius: unset_axis(),
            radius_x: unset_axis(),
            radius_y: unset_axis(),
            position_x: unset_axis(),
            position_y: unset_axis(),
            ref_box_x: ref_box[0],
            ref_box_y: ref_box[1],
            ref_box_w: ref_box[2],
            ref_box_h: ref_box[3],
        }
    }

    fn inset_row(insets: [f32; 4], ref_box: [f32; 4]) -> ClipShapeRow {
        ClipShapeRow {
            kind: 2,
            fill_rule: 0,
            points: Vec::new(),
            inset_top: len(1, insets[0]),
            inset_right: len(1, insets[1]),
            inset_bottom: len(1, insets[2]),
            inset_left: len(1, insets[3]),
            round_horizontal: Vec::new(),
            round_vertical: Vec::new(),
            radius: unset_axis(),
            radius_x: unset_axis(),
            radius_y: unset_axis(),
            position_x: unset_axis(),
            position_y: unset_axis(),
            ref_box_x: ref_box[0],
            ref_box_y: ref_box[1],
            ref_box_w: ref_box[2],
            ref_box_h: ref_box[3],
        }
    }

    fn circle_row(radius_px: f32, ref_box: [f32; 4]) -> ClipShapeRow {
        ClipShapeRow {
            kind: 3,
            fill_rule: 0,
            points: Vec::new(),
            inset_top: Length::unset(),
            inset_right: Length::unset(),
            inset_bottom: Length::unset(),
            inset_left: Length::unset(),
            round_horizontal: Vec::new(),
            round_vertical: Vec::new(),
            radius: Axis {
                kind: 1,
                keyword: 0,
                unit: 1,
                value: radius_px,
                px_term: 0.0,
            },
            radius_x: unset_axis(),
            radius_y: unset_axis(),
            position_x: Axis {
                kind: 2,
                keyword: 0,
                unit: 2,
                value: 50.0,
                px_term: 0.0,
            },
            position_y: Axis {
                kind: 2,
                keyword: 0,
                unit: 2,
                value: 50.0,
                px_term: 0.0,
            },
            ref_box_x: ref_box[0],
            ref_box_y: ref_box[1],
            ref_box_w: ref_box[2],
            ref_box_h: ref_box[3],
        }
    }

    fn filter_step(kind: u32, value: f32) -> FilterStep {
        FilterStep {
            kind,
            value,
            resource_id: 0,
            shadow_ref: 0,
            offset_x: 0.0,
            offset_y: 0.0,
            blur: 0.0,
            color: [0.0, 0.0, 0.0, 1.0],
        }
    }

    fn flags_of(item: &Item) -> u32 {
        item.flags
    }

    // ---- text-shadow table / halo semantics ----

    #[test]
    fn text_shadow_table_rows_and_halo_semantics() {
        // Parent (id 1, opacity 0.8) references a combined target-3 row: one
        // box layer + four text layers (one transparent dropped, blur 0,
        // blur 2, blur 300 kept unclamped in the table like
        // `scaledTextShadows`). Shared-style text child carries the layers.
        let mut styles: Vec<u32> = Vec::new();
        styles.extend(with_ref(
            with_opacity(
                with_bg(style_row(), [0.2, 0.2, 0.2, 1.0]),
                0.8,
            ),
            109,
            0,
        ));
        let layers = vec![
            shadow_layer(2.0, 3.0, 4.0, 1.0, [0.0, 0.0, 1.0, 0.5], false),
            // text layer 1: transparent -> dropped
            shadow_layer(4.0, 4.0, 4.0, 0.0, [1.0, 0.0, 0.0, 0.0], false),
            // text layer 2: sharp (blur 0)
            shadow_layer(1.0, 2.0, 0.0, 0.0, [0.0, 0.0, 0.0, 1.0], false),
            // text layer 3: Gaussian taps
            shadow_layer(0.0, 1.0, 2.0, 0.0, [1.0, 0.5, 0.0, 0.75], false),
            // text layer 4: blur 300 kept authored in the table
            shadow_layer(-1.0, 3.0, 300.0, 0.0, [0.2, 0.4, 1.0, 0.5], false),
        ];
        let tables = SideTables {
            shadows: vec![shadow_row(3, 1, 4, layers)],
            ..SideTables::default()
        };
        let set = side_set(&doc_with(tables));

        let glyphs = glyph_row([5.0, 5.0, 20.0, 20.0], [0.0, 0.0, 1.0, 1.0], None, None);
        let runs = run_row(Some([5.0, 5.0, 40.0, 20.0]), 0, 1, u32::MAX);
        let nodes: Vec<u32> = [
            node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 120.0, 80.0])),
            node(0, 0, 0, 2, 0, 0, NODE_KIND_TEXT, 0, Some([5.0, 5.0, 40.0, 20.0])),
        ]
        .concat();
        let children = [1u32];
        let out = build_side(&input(&nodes, &children, &styles, &runs, &glyphs), &set).expect("build");
        // Items: outer shadow (box half), background box, glyph.
        assert_eq!(out.items.len(), 3);
        let glyph_index = out
            .items
            .iter()
            .position(|item| item.kind == KIND_GLYPH)
            .expect("glyph item");
        assert_eq!(glyph_index, 2);

        let expected_alpha = |a: f32| (a * 0.8f32) as f32;
        let expected = vec![
            glyph_index as f32, 1.0, 2.0, 0.0, 0.0, 0.0, 0.0, expected_alpha(1.0),
            glyph_index as f32, 0.0, 1.0, 2.0, 1.0, 0.5, 0.0, expected_alpha(0.75),
            glyph_index as f32, -1.0, 3.0, 300.0, 0.2, 0.4, 1.0, expected_alpha(0.5),
        ];
        assert_eq!(
            out.text_shadows.len(),
            expected.len(),
            "three surviving layers x 8 f32"
        );
        assert_eq!(
            out.text_shadows.len() / TEXT_SHADOW_STRIDE_FLOATS,
            3,
            "row stride"
        );
        for (i, want) in expected.iter().enumerate() {
            assert_eq!(out.text_shadows[i], *want, "text shadow float {i}");
        }
        // Authored order preserved; blur 300 is not upper-clamped in the table
        // (halo expansion clamps to 256 in the JS pack normalizer).
        assert_eq!(out.text_shadows[19], 300.0);

        // Transparent-only rows produce no table entries.
        let mut only_transparent = SideTables::default();
        only_transparent.shadows.push(shadow_row(
            2,
            0,
            0,
            vec![shadow_layer(0.0, 0.0, 2.0, 0.0, [0.0, 0.0, 0.0, 0.0], false)],
        ));
        let set2 = side_set(&doc_with(only_transparent));
        let out2 = build_side(&input(&nodes, &children, &styles, &runs, &glyphs), &set2).expect("build");
        assert!(out2.text_shadows.is_empty(), "invisible layers dropped");
    }

    #[test]
    fn pseudo_content_glyph_text_shadow_rows_carry_pseudo_item_index() {
        let mut styles: Vec<u32> = Vec::new();
        styles.extend(with_bg(style_row(), [0.1, 0.1, 0.1, 1.0])); // root
        styles.extend(with_ref(
            with_bg(style_row(), [0.2, 0.2, 0.2, 1.0]),
            109,
            0,
        )); // ::before
        let tables = SideTables {
            shadows: vec![shadow_row(
                2,
                0,
                0,
                vec![shadow_layer(1.0, 2.0, 3.0, 0.0, [1.0, 0.0, 0.0, 1.0], false)],
            )],
            ..SideTables::default()
        };
        let set = side_set(&doc_with(tables));
        let glyphs = glyph_row([12.0, 12.0, 20.0, 20.0], [0.0, 0.0, 1.0, 1.0], None, None);
        let runs = run_row(Some([12.0, 12.0, 20.0, 20.0]), 0, 1, u32::MAX);
        let nodes: Vec<u32> = [
            node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 200.0, 100.0])),
            node(
                0,
                0,
                0,
                1,
                1,
                0,
                NODE_KIND_PSEUDO,
                pseudo_flags(PSEUDO_CODE_BEFORE, PSEUDO_FLAG_CONTENT),
                Some([10.0, 10.0, 80.0, 40.0]),
            ),
        ]
        .concat();
        let children = [1u32];
        let out = build_side(&input(&nodes, &children, &styles, &runs, &glyphs), &set).expect("build");
        // Items: root box, pseudo box, pseudo glyph.
        assert_eq!(out.items.len(), 3);
        let glyph_index = out
            .items
            .iter()
            .position(|item| item.kind == KIND_GLYPH)
            .expect("pseudo glyph item");
        assert_eq!(out.text_shadows.len(), TEXT_SHADOW_STRIDE_FLOATS);
        assert_eq!(out.text_shadows[0], glyph_index as f32);
        assert_eq!(&out.text_shadows[1..8], &[1.0, 2.0, 3.0, 1.0, 0.0, 0.0, 1.0]);
    }

    // ---- clip shape attachment ----

    #[test]
    fn clip_shape_attachment_own_text_pseudo_inherited_and_override() {
        // root(unclipped id 1)
        //   A(id 60, own polygon clip)
        //     ::before(id 60, own inset clip, content run glyph)
        //     text(id 61, shared A row -> polygon clip)
        //     C(id 62, no own clip, backdrop + filter + bg -> inherits polygon)
        //       E(id 63, no own clip, bg -> inherits polygon down two levels)
        //     D(id 64, own circle clip -> overrides polygon)
        //     ::after(id 60, own circle clip, placeholder)
        //   B(id 65, unclipped sibling)
        let mut styles: Vec<u32> = Vec::new();
        let s_root = styles.len() / STYLE_STRIDE_U32;
        styles.extend(with_bg(style_row(), [0.05, 0.05, 0.05, 1.0]));
        let s_a = styles.len() / STYLE_STRIDE_U32;
        styles.extend(with_ref(with_bg(style_row(), [0.2, 0.2, 0.2, 1.0]), 111, 0));
        let s_before = styles.len() / STYLE_STRIDE_U32;
        styles.extend(with_ref(with_bg(style_row(), [0.3, 0.1, 0.1, 1.0]), 111, 1));
        let s_c = styles.len() / STYLE_STRIDE_U32;
        styles.extend(
            with_ref(
                with_ref(with_bg(style_row(), [0.25, 0.25, 0.25, 1.0]), 113, 0),
                112,
                0,
            ),
        );
        let s_d = styles.len() / STYLE_STRIDE_U32;
        styles.extend(with_ref(with_bg(style_row(), [0.1, 0.3, 0.1, 1.0]), 111, 2));
        let s_after = styles.len() / STYLE_STRIDE_U32;
        styles.extend(
            with_ref(
                with_bg(style_row(), [0.1, 0.1, 0.4, 1.0]),
                111,
                2,
            ),
        );
        let s_b = styles.len() / STYLE_STRIDE_U32;
        styles.extend(with_bg(style_row(), [0.4, 0.4, 0.1, 1.0]));
        let s_e = styles.len() / STYLE_STRIDE_U32;
        styles.extend(with_bg(style_row(), [0.15, 0.15, 0.15, 1.0]));

        let tables = SideTables {
            clip_shapes: vec![
                polygon_row(
                    2,
                    vec![
                        (len(1, 10.0), len(1, 20.0)),
                        (len(1, 110.0), len(1, 20.0)),
                        (len(1, 60.0), len(1, 70.0)),
                    ],
                    [0.0, 0.0, 300.0, 180.0],
                ),
                inset_row([4.0, 4.0, 4.0, 4.0], [10.0, 120.0, 80.0, 40.0]),
                circle_row(20.0, [200.0, 100.0, 80.0, 80.0]),
            ],
            filters: vec![FilterRow {
                steps: vec![filter_step(1, 1.5)],
            }],
            backdrop_filters: vec![FilterRow {
                steps: vec![filter_step(1, 2.0)],
            }],
            ..SideTables::default()
        };
        let set = side_set(&doc_with(tables));
        let glyphs = glyph_row([14.0, 124.0, 20.0, 20.0], [0.0, 0.0, 1.0, 1.0], None, None);
        let runs = run_row(Some([14.0, 124.0, 20.0, 20.0]), 0, 1, u32::MAX);

        // Node indices: 0 root, 1 A, 2 before, 3 text, 4 C, 5 E, 6 D, 7 after, 8 B.
        // A children CSR: before (2), text (3), C (4), D (6), after (7).
        // C children CSR: E (5). root children: A (1), B (8).
        let mut nodes: Vec<u32> = Vec::new();
        nodes.extend_from_slice(&node(-1, 0, 2, 1, s_root as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 300.0, 180.0])));
        nodes.extend_from_slice(&node(0, 2, 5, 60, s_a as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 280.0, 170.0])));
        nodes.extend_from_slice(&node(1, 0, 0, 60, s_before as u32, 0, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_BEFORE, PSEUDO_FLAG_CONTENT), Some([10.0, 120.0, 80.0, 40.0])));
        nodes.extend_from_slice(&node(1, 0, 0, 61, s_a as u32, 0, NODE_KIND_TEXT, 0, Some([5.0, 5.0, 40.0, 20.0])));
        nodes.extend_from_slice(&node(1, 7, 1, 62, s_c as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([20.0, 30.0, 100.0, 60.0])));
        nodes.extend_from_slice(&node(4, 0, 0, 63, s_e as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([25.0, 35.0, 40.0, 20.0])));
        nodes.extend_from_slice(&node(1, 0, 0, 64, s_d as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([140.0, 30.0, 100.0, 60.0])));
        nodes.extend_from_slice(&node(1, 0, 0, 60, s_after as u32, u32::MAX, NODE_KIND_PSEUDO, pseudo_flags(PSEUDO_CODE_AFTER, PSEUDO_FLAG_CONTENT), Some([200.0, 100.0, 80.0, 80.0])));
        nodes.extend_from_slice(&node(0, 0, 0, 65, s_b as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([10.0, 10.0, 40.0, 40.0])));
        let children = [1u32, 8, 2, 3, 4, 6, 7, 5];
        let out = build_side(&input(&nodes, &children, &styles, &runs, &glyphs), &set).expect("build");

        // Expected paint order: root box(0), A box(1), before box(2),
        // before glyph(3), text glyph(4), C backdrop(5), C box(6), C filter(7),
        // E box(8), D box(9), after box(10), after placeholder(11), B box(12).
        let summary: Vec<(f64, f64, i32, u32, f64)> = out
            .items
            .iter()
            .map(|item| (item.kind, item.role, item.node_id, flags_of(item), item.aux_handle))
            .collect();
        let clip_flag = INSTANCE_FLAG_CLIP_PATH;
        let expected: Vec<(f64, f64, i32, u32, f64)> = vec![
            (1.0, 1.0, 1, 0, -1.0),                 // root box (unclipped)
            (1.0, 1.0, 60, clip_flag, 0.0),         // A box -> polygon slot 0
            (1.0, 1.0, 60, clip_flag, 1.0),         // before box -> inset slot 1
            (5.0, 3.0, 60, clip_flag, 1.0),         // before glyph -> inset slot 1
            (5.0, 3.0, 61, clip_flag, 0.0),         // shared-style text glyph -> polygon
            (8.0, 6.0, 62, clip_flag, 0.0),         // C backdrop -> inherited polygon
            (1.0, 1.0, 62, clip_flag, 0.0),         // C box -> inherited polygon
            (9.0, 7.0, 62, clip_flag, 0.0),         // C filter -> inherited polygon
            (1.0, 1.0, 63, clip_flag, 0.0),         // E box -> two-level inherited polygon
            (1.0, 1.0, 64, clip_flag, 2.0),         // D box -> own circle overrides polygon
            (1.0, 1.0, 60, clip_flag, 2.0),         // after box -> own circle
            (1.0, 8.0, 60, clip_flag, 2.0),         // after placeholder -> own circle
            (1.0, 1.0, 65, 0, -1.0),                // B sibling -> unclipped
        ];
        assert_eq!(summary, expected, "clip attachment summary");

        // Clip table: polygon slot 0, inset slot 1, circle slot 2; row texel 0
        // carries kind 1/2/3 in first-use order.
        let clip = out.clip_table.expect("clip table");
        assert_eq!(clip.width, 129);
        assert_eq!(clip.height, 3);
        let row = |slot: usize| -> &[f32] {
            let base = slot * clip.width as usize * 4;
            &clip.data[base..base + clip.width as usize * 4]
        };
        assert_eq!(row(0)[0], 1.0);
        assert_eq!(row(0)[1], 1.0, "polygon evenodd fill rule");
        assert_eq!(row(0)[2], 3.0);
        assert_eq!(
            &[row(0)[4], row(0)[5], row(0)[12], row(0)[13], row(0)[20], row(0)[21]],
            &[10.0, 20.0, 110.0, 20.0, 60.0, 70.0]
        );
        assert_eq!(row(1)[0], 2.0);
        assert_eq!(&row(1)[4..8], &[14.0, 124.0, 72.0, 32.0]);
        assert_eq!(row(2)[0], 3.0);
        assert_eq!(&row(2)[4..7], &[240.0, 140.0, 20.0]);

        // Fail-closed clip refs: out-of-range protocol error, empty table
        // keeps pre-slice feature 4.
        let mut bad_styles = styles.clone();
        bad_styles[STYLE_STRIDE_U32 + 111] = 4; // A word 111 = row 4 (only 3)
        let err = build_side(&input(&nodes, &children, &bad_styles, &runs, &glyphs), &set).unwrap_err();
        assert_eq!(err, PlanError::Protocol("clip-shape-ref-out-of-range"));

        let empty_set = side_set(&doc_with(SideTables::default()));
        let err = build_side(&input(&nodes, &children, &styles, &runs, &glyphs), &empty_set).unwrap_err();
        assert_eq!(err, PlanError::Unsupported {
            feature: FEATURE_CLIP_SHAPE_TABLE,
            node: 60,
        });
    }

    // ---- backdrop / filter composite items ----

    #[test]
    fn backdrop_filter_composite_items_and_mirror_invariants() {
        let mut styles: Vec<u32> = Vec::new();
        let s_elem = styles.len() / STYLE_STRIDE_U32;
        styles.extend(with_ref(
            with_ref(
                with_radius(
                    with_border(
                        with_bg(style_row(), [0.25, 0.5, 0.75, 0.8]),
                        2.0,
                        1,
                        [0.0, 0.0, 0.0, 1.0],
                    ),
                    6.0,
                ),
                113,
                0,
            ),
            112,
            0,
        ));
        let s_identity = styles.len() / STYLE_STRIDE_U32;
        styles.extend(with_ref(with_bg(style_row(), [0.3, 0.3, 0.3, 1.0]), 112, 1));

        let tables = SideTables {
            backdrop_filters: vec![FilterRow {
                steps: vec![filter_step(1, 2.0), filter_step(1, 3.0)],
            }],
            filters: vec![
                FilterRow {
                    steps: vec![filter_step(1, 2.0), filter_step(2, 1.0)],
                },
                FilterRow {
                    // identity-only chain (grayscale 0, opacity 1): no item
                    steps: vec![filter_step(4, 0.0), filter_step(6, 1.0)],
                },
            ],
            ..SideTables::default()
        };
        let set = side_set(&doc_with(tables));
        let nodes: Vec<u32> = [
            node(-1, 0, 1, 10, s_elem as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([10.0, 20.0, 120.0, 60.0])),
            node(0, 0, 0, 11, s_identity as u32, u32::MAX, NODE_KIND_ELEMENT, 0, Some([160.0, 20.0, 100.0, 60.0])),
        ]
        .concat();
        let children = [1u32];
        let out = build_side(&input(&nodes, &children, &styles, &[], &[]), &set).expect("build");
        // Items: backdrop(0), box(1), filter(2), identity box(3).
        assert_eq!(out.items.len(), 4);
        assert_eq!(out.items[0].kind, KIND_BACKDROP_BLUR);
        assert_eq!(out.items[0].role, ROLE_CODE_BACKDROP_BLUR);
        assert_eq!(out.items[1].role, ROLE_CODE_BACKGROUND);
        assert_eq!(out.items[2].kind, KIND_LAYER_QUAD);
        assert_eq!(out.items[2].role, ROLE_CODE_FILTER);
        assert_eq!(out.items[3].role, ROLE_CODE_BACKGROUND);

        let backdrop = &out.items[0];
        let rss = (13.0f64).sqrt() as f32;
        assert!((backdrop.extra[0] as f32 - rss).abs() < 1e-6, "backdrop RSS blur");
        assert_eq!(backdrop.color, [1.0, 1.0, 1.0, 1.0]);
        assert_eq!(backdrop.radius, [6.0, 6.0, 6.0, 6.0]);
        assert_eq!(backdrop.rect, [10.0, 20.0, 120.0, 60.0]);
        assert_eq!(backdrop.uv_rect, Some([0.0, 0.0, 1.0, 1.0]));
        assert_eq!(backdrop.aux_handle, -1.0);
        assert_eq!(backdrop.flags, 0);
        assert_eq!(backdrop.opacity, 1.0);
        // Mirror-derivation invariants (JS backdropBlurs row fields).
        assert_eq!(backdrop.role, ROLE_CODE_BACKDROP_BLUR);
        assert!(backdrop.extra[0] > 0.0);

        let filter = &out.items[2];
        assert_eq!(filter.extra, [2.0, 0.0, 0.0, 0.0]);
        assert_eq!(filter.color, [1.0, 1.0, 1.0, 1.0]);
        assert_eq!(filter.rect, [10.0, 20.0, 120.0, 60.0]);
        assert_eq!(filter.uv_rect, Some([0.0, 0.0, 1.0, 1.0]));
        assert_eq!(filter.aux_handle, -1.0);
        assert_eq!(filter.flags, 0);
        // Mirror invariants for the supported subset (blur + identity steps):
        // filterAlpha = alpha = 1, supported = true, needsOffscreenPass = blur > 0.
        assert_eq!(filter.extra[0], 2.0);
        assert!(filter.extra[0] > 0.0);

        // Draw map excludes the backdrop + filter composite markers.
        assert_eq!(out.draw_items, vec![1u32, 3]);
    }

    #[test]
    fn filter_and_backdrop_negative_matrix_fail_closed() {
        let base_styles = with_bg(style_row(), [0.2, 0.2, 0.2, 1.0]);
        let nodes = node(-1, 0, 0, 91, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([10.0, 10.0, 80.0, 40.0]));

        // url / drop-shadow / non-identity composite keep feature 16/17/18 in
        // the abi-v2 / abi-v3 profile (abi-v4 resolves the full state instead).
        #[cfg(not(feature = "abi-v4"))]
        {
            let cases: [(Vec<FilterStep>, u32); 3] = [
                (
                    vec![{
                        let mut s = filter_step(10, 0.0);
                        s.resource_id = 1;
                        s
                    }],
                    16,
                ),
                (vec![filter_step(11, 0.0)], 17),
                (vec![filter_step(2, 0.5)], 18),
            ];
            for (steps, feature) in cases {
                let mut style = base_styles.clone();
                style[112] = 1;
                let mut document = doc_with(SideTables {
                    filters: vec![FilterRow { steps }],
                    ..SideTables::default()
                });
                document.strings = vec!["https://example.invalid/f.png".to_string()];
                let set = side_set(&document);
                let err = build_side(&input(&nodes, &[], &style, &[], &[]), &set).unwrap_err();
                assert_eq!(err, PlanError::Unsupported { feature, node: 91 });
            }
        }

        // Out-of-range refs are protocol errors; empty tables keep 5 / 6.
        let mut style = base_styles.clone();
        style[112] = 2; // only one filter row
        let set = side_set(&doc_with(SideTables {
            filters: vec![FilterRow {
                steps: vec![filter_step(1, 1.0)],
            }],
            ..SideTables::default()
        }));
        assert_eq!(
            build_side(&input(&nodes, &[], &style, &[], &[]), &set).unwrap_err(),
            PlanError::Protocol("filter-ref-out-of-range")
        );

        let mut style = base_styles.clone();
        style[113] = 2;
        let set = side_set(&doc_with(SideTables {
            backdrop_filters: vec![FilterRow {
                steps: vec![filter_step(1, 1.0)],
            }],
            ..SideTables::default()
        }));
        assert_eq!(
            build_side(&input(&nodes, &[], &style, &[], &[]), &set).unwrap_err(),
            PlanError::Protocol("backdrop-filter-ref-out-of-range")
        );

        let empty = side_set(&doc_with(SideTables::default()));
        let mut style = base_styles.clone();
        style[112] = 1;
        assert_eq!(
            build_side(&input(&nodes, &[], &style, &[], &[]), &empty).unwrap_err(),
            PlanError::Unsupported {
                feature: kernel::FEATURE_FILTER_CHAIN,
                node: 91
            }
        );
        let mut style = base_styles.clone();
        style[113] = 1;
        assert_eq!(
            build_side(&input(&nodes, &[], &style, &[], &[]), &empty).unwrap_err(),
            PlanError::Unsupported {
                feature: kernel::FEATURE_BACKDROP_FILTER_CHAIN,
                node: 91
            }
        );

        // Text-shadow ref out of range.
        let mut style = base_styles;
        style[109] = 2;
        let set = side_set(&doc_with(SideTables {
            shadows: vec![shadow_row(2, 0, 0, vec![shadow_layer(0.0, 0.0, 1.0, 0.0, [0.0, 0.0, 0.0, 1.0], false)])],
            ..SideTables::default()
        }));
        assert_eq!(
            build_side(&input(&nodes, &[], &style, &[], &[]), &set).unwrap_err(),
            PlanError::Protocol("shadow-ref-out-of-range")
        );
    }
}
