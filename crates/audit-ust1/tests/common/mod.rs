#![allow(dead_code)]

use audit_ust1::*;

// Sample string ids (1-based) in the non-canonical sample document.
pub const STR_HERO: u32 = 1;
pub const STR_KEYFRAMES_SPIN: u32 = 2;
pub const STR_OPACITY: u32 = 3;
pub const STR_ARIAL: u32 = 4;
pub const STR_SPIN: u32 = 5;
pub const STR_FADE: u32 = 6;
pub const STR_AREA_HEADER: u32 = 7;
pub const STR_LINE_NAME_A: u32 = 8;
pub const STR_LINE_ONE: u32 = 9;

pub fn sample_document() -> Ust1Document {
    let strings = vec![
        "https://x/hero.png".to_string(),
        "keyframes/spin".to_string(),
        "opacity".to_string(),
        "Arial".to_string(),
        "spin".to_string(),
        "fade".to_string(),
        "area-header".to_string(),
        "line-name-a".to_string(),
        "line-one".to_string(),
    ];

    let mut tables = SideTables::default();

    // gradients (2 rows)
    let g1 = GradientRow {
        kind: 1,
        angle: Length::new(1, 45.0, 0.0),
        center_x: Length::new(2, 50.0, 0.0),
        center_y: Length::new(2, 50.0, 0.0),
        end_x: Length::new(2, 100.0, 0.0),
        end_y: Length::new(2, 0.0, 0.0),
        shape: 0,
        size_kind: 0,
        size_x: Length::unset(),
        size_y: Length::unset(),
        stops: vec![
            GradientStop {
                offset: Length::new(2, 0.0, 0.0),
                color: [1.0, 0.0, 0.0, 1.0],
            },
            GradientStop {
                offset: Length::new(2, 1.0, 0.0),
                color: [0.0, 0.0, 1.0, 1.0],
            },
        ],
    };
    let g2 = GradientRow {
        kind: 2,
        angle: Length::unset(),
        center_x: Length::unset(),
        center_y: Length::unset(),
        end_x: Length::unset(),
        end_y: Length::unset(),
        shape: 1,
        size_kind: 3,
        size_x: Length::unset(),
        size_y: Length::unset(),
        stops: vec![GradientStop {
            offset: Length::new(2, 0.0, 0.0),
            color: [1.0, 1.0, 1.0, 1.0],
        }],
    };
    tables.gradients = vec![g1, g2];

    // shadows (2 rows)
    let s1 = ShadowsRow {
        target: 1,
        box_layers: 0,
        text_layers: 0,
        layers: vec![ShadowLayer {
            offset_x: 1.0,
            offset_y: 2.0,
            blur: 3.0,
            spread: 4.0,
            color: [0.0, 0.0, 0.0, 0.5],
            inset: false,
        }],
    };
    let s2 = ShadowsRow {
        target: 3,
        box_layers: 1,
        text_layers: 1,
        layers: vec![
            ShadowLayer {
                offset_x: 1.0,
                offset_y: 2.0,
                blur: 3.0,
                spread: 4.0,
                color: [0.0, 0.0, 0.0, 0.5],
                inset: false,
            },
            ShadowLayer {
                offset_x: 0.0,
                offset_y: 1.0,
                blur: 2.0,
                spread: 0.0,
                color: [1.0, 1.0, 1.0, 1.0],
                inset: false,
            },
        ],
    };
    tables.shadows = vec![s1, s2];

    // transforms (2 rows)
    let t1 = TransformRow {
        matrix: [1.0, 0.0, 0.0, 1.0, 10.0, 20.0],
        origin_x: Length::new(1, 10.0, 0.0),
        origin_y: Length::new(2, 50.0, 0.0),
        origin_z: Length::unset(),
        translate_percent_x: 12.5,
        translate_percent_y: -25.0,
        translate_percent_cross_x: 0.0,
        translate_percent_cross_y: 0.0,
        perspective: Length::new(1, 500.0, 0.0),
    };
    let t2 = TransformRow::default();
    tables.transforms = vec![t1, t2];

    // clipShapes (2 rows)
    let c1 = ClipShapeRow {
        kind: 1,
        fill_rule: 2,
        points: vec![
            ClipPoint {
                x: Length::new(1, 0.0, 0.0),
                y: Length::new(1, 0.0, 0.0),
            },
            ClipPoint {
                x: Length::new(1, 100.0, 0.0),
                y: Length::new(1, 0.0, 0.0),
            },
            ClipPoint {
                x: Length::new(1, 50.0, 0.0),
                y: Length::new(1, 100.0, 0.0),
            },
        ],
        inset_top: Length::unset(),
        inset_right: Length::unset(),
        inset_bottom: Length::unset(),
        inset_left: Length::unset(),
        round_horizontal: Vec::new(),
        round_vertical: Vec::new(),
        radius: Axis::unset(),
        radius_x: Axis::unset(),
        radius_y: Axis::unset(),
        position_x: Axis::unset(),
        position_y: Axis::unset(),
        ref_box_x: 0.0,
        ref_box_y: 0.0,
        ref_box_w: 100.0,
        ref_box_h: 50.0,
    };
    let c2 = ClipShapeRow {
        kind: 2,
        fill_rule: 0,
        points: Vec::new(),
        inset_top: Length::new(1, 5.0, 0.0),
        inset_right: Length::new(1, 5.0, 0.0),
        inset_bottom: Length::new(1, 5.0, 0.0),
        inset_left: Length::new(1, 5.0, 0.0),
        round_horizontal: vec![
            Length::new(1, 4.0, 0.0),
            Length::new(1, 4.0, 0.0),
            Length::new(1, 0.0, 0.0),
            Length::new(1, 0.0, 0.0),
        ],
        round_vertical: vec![
            Length::new(1, 4.0, 0.0),
            Length::new(1, 4.0, 0.0),
            Length::new(1, 0.0, 0.0),
            Length::new(1, 0.0, 0.0),
        ],
        radius: Axis {
            kind: 1,
            keyword: 0,
            unit: 1,
            value: 8.0,
            px_term: 0.0,
        },
        radius_x: Axis {
            kind: 2,
            keyword: 2,
            unit: 0,
            value: 0.0,
            px_term: 0.0,
        },
        radius_y: Axis {
            kind: 1,
            keyword: 0,
            unit: 8,
            value: -2.5,
            px_term: 1.25,
        },
        position_x: Axis {
            kind: 1,
            keyword: 1,
            unit: 0,
            value: 0.0,
            px_term: 0.0,
        },
        position_y: Axis::unset(),
        ref_box_x: 0.0,
        ref_box_y: 0.0,
        ref_box_w: 100.0,
        ref_box_h: 50.0,
    };
    tables.clip_shapes = vec![c1, c2];

    // filters (2 rows)
    let f1 = FilterRow {
        steps: vec![
            FilterStep {
                kind: 10,
                value: 0.0,
                resource_id: STR_HERO,
                shadow_ref: 0,
                offset_x: 0.0,
                offset_y: 0.0,
                blur: 0.0,
                color: [0.0, 0.0, 0.0, 1.0],
            },
            FilterStep {
                kind: 11,
                value: 0.0,
                resource_id: 0,
                shadow_ref: 1,
                offset_x: 1.0,
                offset_y: 2.0,
                blur: 3.0,
                color: [0.0, 0.0, 0.0, 0.5],
            },
            FilterStep {
                kind: 9,
                value: -90.0,
                resource_id: 0,
                shadow_ref: 0,
                offset_x: 0.0,
                offset_y: 0.0,
                blur: 0.0,
                color: [0.0, 0.0, 0.0, 1.0],
            },
        ],
    };
    let f2 = FilterRow {
        steps: vec![FilterStep {
            kind: 1,
            value: 2.0,
            resource_id: 0,
            shadow_ref: 0,
            offset_x: 0.0,
            offset_y: 0.0,
            blur: 0.0,
            color: [0.0, 0.0, 0.0, 1.0],
        }],
    };
    tables.filters = vec![f1, f2];

    // backdropFilters (2 rows)
    let bf1 = FilterRow {
        steps: vec![FilterStep {
            kind: 1,
            value: 5.0,
            resource_id: 0,
            shadow_ref: 0,
            offset_x: 0.0,
            offset_y: 0.0,
            blur: 0.0,
            color: [0.0, 0.0, 0.0, 1.0],
        }],
    };
    let bf2 = FilterRow {
        steps: vec![FilterStep {
            kind: 8,
            value: 0.8,
            resource_id: 0,
            shadow_ref: 0,
            offset_x: 0.0,
            offset_y: 0.0,
            blur: 0.0,
            color: [0.0, 0.0, 0.0, 1.0],
        }],
    };
    tables.backdrop_filters = vec![bf1, bf2];

    // backgroundLayers (2 rows)
    let bg1 = BackgroundLayersRow {
        layers: vec![BackgroundLayer {
            kind: 2,
            color: [0.0, 0.0, 0.0, 0.0],
            gradient_ref: 1,
            image_ref: 0,
            size_kind: 0,
            size_x: Length::unset(),
            size_y: Length::unset(),
            position_x: Axis::unset(),
            position_y: Axis::unset(),
            repeat_x: 0,
            repeat_y: 0,
            clip: 0,
            origin: 0,
            attachment: 0,
        }],
    };
    let bg2 = BackgroundLayersRow {
        layers: vec![BackgroundLayer {
            kind: 3,
            color: [0.0, 0.0, 0.0, 0.0],
            gradient_ref: 0,
            image_ref: 1,
            size_kind: 2,
            size_x: Length::unset(),
            size_y: Length::unset(),
            position_x: Axis {
                kind: 1,
                keyword: 5,
                unit: 0,
                value: 0.0,
                px_term: 0.0,
            },
            position_y: Axis::unset(),
            repeat_x: 2,
            repeat_y: 2,
            clip: 1,
            origin: 1,
            attachment: 1,
        }],
    };
    tables.background_layers = vec![bg1, bg2];

    // gridTracks (2 rows exercising extended fields)
    let length_track = TrackNode {
        kind: 2,
        unit: 1,
        value: 100.0,
        px_term: 0.0,
        count_kind: 0,
        count: 0,
        min: None,
        max: None,
        fit_value: None,
        tracks: Vec::new(),
        name_ids: Vec::new(),
    };
    let line_names_track = TrackNode {
        kind: 9,
        unit: 0,
        value: 0.0,
        px_term: 0.0,
        count_kind: 0,
        count: 0,
        min: None,
        max: None,
        fit_value: None,
        tracks: Vec::new(),
        name_ids: vec![STR_LINE_NAME_A],
    };
    let auto_track = TrackNode {
        kind: 2,
        unit: 1,
        value: 60.0,
        px_term: 0.0,
        count_kind: 0,
        count: 0,
        min: None,
        max: None,
        fit_value: None,
        tracks: Vec::new(),
        name_ids: Vec::new(),
    };
    let grid1 = GridTracksRow {
        axis: 1,
        tracks: vec![length_track],
        column_tracks: Vec::new(),
        row_tracks: Vec::new(),
        auto_flow: GRID_AUTO_FLOW_ROW | GRID_AUTO_FLOW_DENSE,
        column_start: GridLine {
            kind: 1,
            value: 2,
            name: 0,
        },
        column_end: GridLine {
            kind: 2,
            value: 3,
            name: 0,
        },
        row_start: GridLine::default(),
        row_end: GridLine::default(),
        template_areas: STR_AREA_HEADER,
        area: STR_LINE_ONE,
        grid_flags: GRID_FLAG_EXPLICIT | GRID_FLAG_TEMPLATE_AREAS_PRESENT,
        auto_columns: vec![auto_track],
        auto_rows: Vec::new(),
    };
    let grid2 = GridTracksRow {
        axis: 3,
        tracks: vec![line_names_track.clone()],
        column_tracks: vec![line_names_track],
        row_tracks: vec![TrackNode::simple(1)],
        auto_flow: 0,
        column_start: GridLine {
            kind: 3,
            value: 1,
            name: STR_SPIN,
        },
        column_end: GridLine {
            kind: 4,
            value: 2,
            name: STR_SPIN,
        },
        row_start: GridLine::default(),
        row_end: GridLine::default(),
        template_areas: 0,
        area: 0,
        grid_flags: GRID_FLAG_EXPLICIT,
        auto_columns: Vec::new(),
        auto_rows: vec![TrackNode::simple(1)],
    };
    tables.grid_tracks = vec![grid1, grid2];

    // animations (3 rows)
    let a1 = AnimationsRow {
        entries: vec![AnimationEntry {
            entry_kind: 1,
            keyframes_ref: STR_KEYFRAMES_SPIN,
            property_id: 0,
            duration: 1.5,
            delay: 0.25,
            easing_kind: 1,
            easing_keyword: 2,
            bezier_x1: 0.0,
            bezier_y1: 0.0,
            bezier_x2: 0.0,
            bezier_y2: 0.0,
            steps_count: 0,
            steps_position: 0,
            iteration_kind: 2,
            iteration_count: 0.0,
            direction: 1,
            fill_mode: 0,
            play_state: 1,
            easing_stops: Vec::new(),
        }],
    };
    let a2 = AnimationsRow {
        entries: vec![AnimationEntry {
            entry_kind: 2,
            keyframes_ref: 0,
            property_id: STR_OPACITY,
            duration: 0.3,
            delay: 0.0,
            easing_kind: 2,
            easing_keyword: 0,
            bezier_x1: 0.1,
            bezier_y1: 0.2,
            bezier_x2: 0.3,
            bezier_y2: 0.4,
            steps_count: 0,
            steps_position: 0,
            iteration_kind: 0,
            iteration_count: 0.0,
            direction: 0,
            fill_mode: 0,
            play_state: 0,
            easing_stops: Vec::new(),
        }],
    };
    let a3 = AnimationsRow {
        entries: vec![AnimationEntry {
            entry_kind: 1,
            keyframes_ref: 0,
            property_id: 0,
            duration: 2.0,
            delay: 0.0,
            easing_kind: 4,
            easing_keyword: 0,
            bezier_x1: 0.0,
            bezier_y1: 0.0,
            bezier_x2: 0.0,
            bezier_y2: 0.0,
            steps_count: 0,
            steps_position: 0,
            iteration_kind: 0,
            iteration_count: 0.0,
            direction: 1,
            fill_mode: 0,
            play_state: 0,
            easing_stops: vec![0.0, 0.0, 1.0, 1.0],
        }],
    };
    tables.animations = vec![a1, a2, a3];

    // textExtras (2 rows)
    let tx1 = TextExtrasRow {
        has_text_stroke: true,
        text_stroke_width: 1.5,
        text_stroke_color: [0.0, 0.0, 0.0, 1.0],
        has_text_fill_color: true,
        text_fill_color: [1.0, 1.0, 1.0, 1.0],
        font_variant_numeric_mask: FONT_VARIANT_LINING | FONT_VARIANT_TABULAR,
        font_family_id: STR_ARIAL,
        font_style: 1,
        white_space: 1,
        word_break: 1,
        overflow_wrap: 1,
        flex_basis_kind: 1,
        flex_basis_value: 0.0,
        flex_basis_px_term: 0.0,
        font_chain_id: 7,
    };
    let tx2 = TextExtrasRow {
        has_text_stroke: false,
        text_stroke_width: 0.0,
        text_stroke_color: [0.0, 0.0, 0.0, 0.0],
        has_text_fill_color: false,
        text_fill_color: [0.0, 0.0, 0.0, 0.0],
        font_variant_numeric_mask: 0,
        font_family_id: STR_SPIN,
        font_style: 2,
        white_space: 3,
        word_break: 2,
        overflow_wrap: 2,
        flex_basis_kind: 0,
        flex_basis_value: 0.0,
        flex_basis_px_term: 0.0,
        font_chain_id: 0,
    };
    tables.text_extras = vec![tx1, tx2];

    // tableStyles (2 rows)
    let ts1 = TableStylesRow {
        table_layout: 1,
        border_collapse: 2,
        border_spacing_x: Length::unset(),
        border_spacing_y: Length::unset(),
        border_spacing_count: 0,
        caption_side: 1,
        empty_cells: 1,
    };
    let ts2 = TableStylesRow {
        table_layout: 2,
        border_collapse: 1,
        border_spacing_x: Length::new(1, 5.0, 0.0),
        border_spacing_y: Length::new(1, 5.0, 0.0),
        border_spacing_count: 2,
        caption_side: 2,
        empty_cells: 2,
    };
    tables.table_styles = vec![ts1, ts2];

    // images (2 rows)
    let img1 = ImagesRow {
        resource_id: STR_HERO,
        intrinsic_width: 64.0,
        intrinsic_height: 32.0,
        object_fit: 2,
        object_position_x: Axis {
            kind: 1,
            keyword: 5,
            unit: 0,
            value: 0.0,
            px_term: 0.0,
        },
        object_position_y: Axis::unset(),
    };
    let img2 = ImagesRow {
        resource_id: 0,
        intrinsic_width: 10.0,
        intrinsic_height: 10.0,
        object_fit: 0,
        object_position_x: Axis::unset(),
        object_position_y: Axis::unset(),
    };
    tables.images = vec![img1, img2];

    Ust1Document {
        style_count: 42,
        strings,
        tables,
    }
}

pub fn empty_document() -> Ust1Document {
    Ust1Document::default()
}

pub fn set_word(bytes: &mut [u8], word_index: usize, value: u32) {
    let start = word_index * 4;
    bytes[start..start + 4].copy_from_slice(&value.to_le_bytes());
}

pub fn get_word(bytes: &[u8], word_index: usize) -> u32 {
    let start = word_index * 4;
    u32::from_le_bytes([
        bytes[start],
        bytes[start + 1],
        bytes[start + 2],
        bytes[start + 3],
    ])
}

pub fn dir_base(table_index: usize) -> usize {
    16 + table_index * 6
}

pub fn fix_checksum(bytes: &mut [u8]) {
    update_checksum(bytes).expect("valid header length");
}

pub fn mutated_with_checksum(bytes: &[u8], f: impl FnOnce(&mut [u8])) -> Vec<u8> {
    let mut out = bytes.to_vec();
    f(&mut out);
    fix_checksum(&mut out);
    out
}

pub fn table_row_words(doc: &Ust1Document, kind: TableKind) -> Vec<Vec<u32>> {
    let mask = if kind == TableKind::GridTracks {
        grid_tracks_field_mask(&doc.tables.grid_tracks)
    } else {
        canonical_field_mask(kind)
    };
    let mut rows = Vec::new();
    audit_ust1::codec::visit_kind_rows(&doc.tables, kind, |_i, row| {
        rows.push(encode_row_words(kind, &row, mask)?);
        Ok(())
    })
    .unwrap();
    rows
}
