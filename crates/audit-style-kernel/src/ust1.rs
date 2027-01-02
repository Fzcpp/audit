//! UST1 side-table payload encoder (M182 Phase 2).
//!
//! Converts the style kernel's in-memory [`SideTables`] (f64 row values and
//! four 1-based string intern pools) into a non-canonical `audit-ust1` stream:
//!
//! - rows are emitted in insertion order per table, so 1-based row ids stay
//!   aligned with the StyleRecord v2 side-table ref words;
//! - numeric row values are rounded f64 -> f32 (finite only, `-0.0`
//!   normalized to `+0.0`), matching the JS `encodeUst1` normalization;
//! - the four pools (`resources`, `fontFamilies`, `keyframes`, `properties`)
//!   are merged into one deduplicated UST1 string pool in that fixed category
//!   order (first occurrence keeps its id) and every row string reference is
//!   remapped to the merged pool;
//! - the stream is non-canonical (header flag bit0 clear, flag bit1 set when
//!   the pool is non-empty) and uses the canonical extension masks
//!   (`gridTracks` 0x1f, `textExtras` 0x01), exactly like the UST1 encoder.
//!
//! The legacy SST1 v2 serializer/decoder in `side_tables` stays for migration
//! tests; the live `air_style_side_bytes_ptr/len` payload is the UST1 stream
//! produced here.

use std::collections::HashMap;

use audit_ust1::{
    AnimationEntry, AnimationsRow as UstAnimationsRow, Axis, BackgroundLayer,
    BackgroundLayersRow as UstBackgroundLayersRow, ClipPoint, ClipShapeRow as UstClipShapeRow,
    FilterRow as UstFilterRow, FilterStep, GradientRow as UstGradientRow, GradientStop,
    GridLine as UstGridLine, GridTracksRow as UstGridTracksRow, ImagesRow as UstImagesRow,
    Length, ShadowLayer, ShadowsRow as UstShadowsRow, SideTables as UstSideTables,
    TableStylesRow as UstTableStylesRow, TextExtrasRow as UstTextExtrasRow, TrackNode as UstTrackNode,
    TransformRow as UstTransformRow, Ust1Document, Ust1Error,
};

use crate::side_tables::{
    AxisPos, ClipShapeRow, FiltersRow, GridLineRow, GridTrackNode, GridTracksRow, ShadowLayerRow,
    SideLength, SideTables, TableStylesRow, TextExtrasRow,
};

/// Header `styleCount` metadata written for style-kernel payloads.
pub const UST1_STYLE_COUNT: u32 = 0;

fn f32_of(value: f64, context: &'static str) -> Result<f32, Ust1Error> {
    if !value.is_finite() {
        return Err(Ust1Error::NonFiniteF32 { context });
    }
    let rounded = value as f32;
    if !rounded.is_finite() {
        return Err(Ust1Error::NonFiniteF32 { context });
    }
    Ok(if rounded == 0.0 { 0.0 } else { rounded })
}

fn color_of(c: [f64; 4], context: &'static str) -> Result<[f32; 4], Ust1Error> {
    Ok([
        f32_of(c[0], context)?,
        f32_of(c[1], context)?,
        f32_of(c[2], context)?,
        f32_of(c[3], context)?,
    ])
}

fn length_of(l: &SideLength, context: &'static str) -> Result<Length, Ust1Error> {
    let px_term = match l.px_term {
        Some(v) => f32_of(v, context)?,
        None => 0.0,
    };
    Ok(Length {
        unit: l.unit,
        value: f32_of(l.value, context)?,
        px_term,
    })
}

fn axis_of(a: &AxisPos, context: &'static str) -> Result<Axis, Ust1Error> {
    let px_term = match a.px_term {
        Some(v) => f32_of(v, context)?,
        None => 0.0,
    };
    Ok(Axis {
        kind: a.kind,
        keyword: a.keyword,
        unit: a.unit,
        value: f32_of(a.value, context)?,
        px_term,
    })
}

/// Merged UST1 string pool plus per-category id remap vectors.
///
/// Each map has length `pool.len() + 1`; index `i` is the UST1 StringId for
/// the 1-based category-local id `i` (`0` maps to `0`).
struct PoolMap {
    strings: Vec<String>,
    resources: Vec<u32>,
    font_families: Vec<u32>,
    keyframes: Vec<u32>,
    properties: Vec<u32>,
    grid_line_names: Vec<u32>,
}

fn build_pool_map(tables: &SideTables) -> PoolMap {
    let total_pool_len = tables
        .resources
        .len()
        .saturating_add(tables.font_families.len())
        .saturating_add(tables.keyframes.len())
        .saturating_add(tables.properties.len())
        .saturating_add(tables.grid_line_names.len());
    let mut strings: Vec<String> = Vec::with_capacity(total_pool_len);
    let mut index: HashMap<&str, u32> = HashMap::with_capacity(total_pool_len);
    fn map_pool<'a>(
        pool: &'a [String],
        strings: &mut Vec<String>,
        index: &mut HashMap<&'a str, u32>,
    ) -> Vec<u32> {
        let mut map = Vec::with_capacity(pool.len() + 1);
        map.push(0);
        for value in pool {
            let key = value.as_str();
            let id = match index.entry(key) {
                std::collections::hash_map::Entry::Occupied(entry) => *entry.get(),
                std::collections::hash_map::Entry::Vacant(entry) => {
                    strings.push(value.clone());
                    let new_id = strings.len() as u32;
                    entry.insert(new_id);
                    new_id
                }
            };
            map.push(id);
        }
        map
    }
    let resources = map_pool(&tables.resources, &mut strings, &mut index);
    let font_families = map_pool(&tables.font_families, &mut strings, &mut index);
    let keyframes = map_pool(&tables.keyframes, &mut strings, &mut index);
    let properties = map_pool(&tables.properties, &mut strings, &mut index);
    let grid_line_names = map_pool(&tables.grid_line_names, &mut strings, &mut index);
    PoolMap {
        strings,
        resources,
        font_families,
        keyframes,
        properties,
        grid_line_names,
    }
}

fn remap(map: &[u32], id: u32, context: &'static str) -> Result<u32, Ust1Error> {
    if id == 0 {
        return Ok(0);
    }
    match map.get(id as usize) {
        Some(&mapped) => Ok(mapped),
        None => Err(Ust1Error::InvalidRef {
            context,
            value: id,
            limit: (map.len().saturating_sub(1)) as u32,
        }),
    }
}

fn convert_tables(tables: &SideTables, pool: &PoolMap) -> Result<UstSideTables, Ust1Error> {
    let mut gradients = Vec::with_capacity(tables.gradients.len());
    for row in &tables.gradients {
        let mut stops = Vec::with_capacity(row.stops.len());
        for stop in &row.stops {
            stops.push(GradientStop {
                offset: length_of(&stop.offset, "ust1.gradients.stop.offset")?,
                color: color_of(stop.color, "ust1.gradients.stop.color")?,
            });
        }
        gradients.push(UstGradientRow {
            kind: row.kind,
            angle: Length {
                unit: row.angle_unit,
                value: f32_of(row.angle_value, "ust1.gradients.angle")?,
                px_term: 0.0,
            },
            center_x: length_of(&row.center_x, "ust1.gradients.centerX")?,
            center_y: length_of(&row.center_y, "ust1.gradients.centerY")?,
            end_x: length_of(&row.end_x, "ust1.gradients.endX")?,
            end_y: length_of(&row.end_y, "ust1.gradients.endY")?,
            shape: row.shape,
            size_kind: row.size_kind,
            size_x: length_of(&row.size_x, "ust1.gradients.sizeX")?,
            size_y: length_of(&row.size_y, "ust1.gradients.sizeY")?,
            stops,
        });
    }

    let mut shadows = Vec::with_capacity(tables.shadows.len());
    for row in &tables.shadows {
        let mut layers = Vec::with_capacity(row.layers.len());
        for layer in &row.layers {
            layers.push(convert_shadow_layer(layer)?);
        }
        shadows.push(UstShadowsRow {
            target: row.target,
            box_layers: row.box_layers,
            text_layers: row.text_layers,
            layers,
        });
    }

    let mut transforms = Vec::with_capacity(tables.transforms.len());
    for row in &tables.transforms {
        transforms.push(UstTransformRow {
            matrix: [
                f32_of(row.matrix[0], "ust1.transforms.matrix")?,
                f32_of(row.matrix[1], "ust1.transforms.matrix")?,
                f32_of(row.matrix[2], "ust1.transforms.matrix")?,
                f32_of(row.matrix[3], "ust1.transforms.matrix")?,
                f32_of(row.matrix[4], "ust1.transforms.matrix")?,
                f32_of(row.matrix[5], "ust1.transforms.matrix")?,
            ],
            origin_x: length_of(&row.origin_x, "ust1.transforms.originX")?,
            origin_y: length_of(&row.origin_y, "ust1.transforms.originY")?,
            origin_z: length_of(&row.origin_z, "ust1.transforms.originZ")?,
            translate_percent_x: f32_of(
                row.translate_percent_x,
                "ust1.transforms.translatePercentX",
            )?,
            translate_percent_y: f32_of(
                row.translate_percent_y,
                "ust1.transforms.translatePercentY",
            )?,
            translate_percent_cross_x: f32_of(
                row.translate_percent_cross_x,
                "ust1.transforms.translatePercentCrossX",
            )?,
            translate_percent_cross_y: f32_of(
                row.translate_percent_cross_y,
                "ust1.transforms.translatePercentCrossY",
            )?,
            perspective: length_of(&row.perspective, "ust1.transforms.perspective")?,
        });
    }

    let mut clip_shapes = Vec::with_capacity(tables.clip_shapes.len());
    for row in &tables.clip_shapes {
        clip_shapes.push(convert_clip_shape(row)?);
    }

    let filters = convert_filters(&tables.filters, pool)?;
    let backdrop_filters = convert_filters(&tables.backdrop_filters, pool)?;

    let mut background_layers = Vec::with_capacity(tables.background_layers.len());
    for row in &tables.background_layers {
        let mut layers = Vec::with_capacity(row.layers.len());
        for layer in &row.layers {
            layers.push(BackgroundLayer {
                kind: layer.kind,
                color: color_of(layer.color, "ust1.backgroundLayers.color")?,
                gradient_ref: layer.gradient_ref,
                image_ref: layer.image_ref,
                size_kind: layer.size_kind,
                size_x: length_of(&layer.size_x, "ust1.backgroundLayers.sizeX")?,
                size_y: length_of(&layer.size_y, "ust1.backgroundLayers.sizeY")?,
                position_x: axis_of(&layer.position_x, "ust1.backgroundLayers.positionX")?,
                position_y: axis_of(&layer.position_y, "ust1.backgroundLayers.positionY")?,
                repeat_x: layer.repeat_x,
                repeat_y: layer.repeat_y,
                clip: layer.clip,
                origin: layer.origin,
                attachment: layer.attachment,
            });
        }
        background_layers.push(UstBackgroundLayersRow { layers });
    }

    let mut grid_tracks = Vec::with_capacity(tables.grid_tracks.len());
    for row in &tables.grid_tracks {
        grid_tracks.push(convert_grid_tracks_row(row, pool)?);
    }

    let mut animations = Vec::with_capacity(tables.animations.len());
    for row in &tables.animations {
        let mut entries = Vec::with_capacity(row.entries.len());
        for entry in &row.entries {
            let mut easing_stops = Vec::with_capacity(entry.easing_stops.len());
            for value in &entry.easing_stops {
                easing_stops.push(f32_of(*value, "ust1.animations.easingStops")?);
            }
            entries.push(AnimationEntry {
                entry_kind: entry.entry_kind,
                keyframes_ref: remap(&pool.keyframes, entry.keyframes_ref, "ust1.animations.keyframesRef")?,
                property_id: remap(&pool.properties, entry.property_id, "ust1.animations.propertyId")?,
                duration: f32_of(entry.duration, "ust1.animations.duration")?,
                delay: f32_of(entry.delay, "ust1.animations.delay")?,
                easing_kind: entry.easing_kind,
                easing_keyword: entry.easing_keyword,
                bezier_x1: f32_of(entry.bezier_x1, "ust1.animations.bezier")?,
                bezier_y1: f32_of(entry.bezier_y1, "ust1.animations.bezier")?,
                bezier_x2: f32_of(entry.bezier_x2, "ust1.animations.bezier")?,
                bezier_y2: f32_of(entry.bezier_y2, "ust1.animations.bezier")?,
                steps_count: entry.steps_count,
                steps_position: entry.steps_position,
                iteration_kind: entry.iteration_kind,
                iteration_count: f32_of(entry.iteration_count, "ust1.animations.iterationCount")?,
                direction: entry.direction,
                fill_mode: entry.fill_mode,
                play_state: entry.play_state,
                easing_stops,
            });
        }
        animations.push(UstAnimationsRow { entries });
    }

    let mut text_extras = Vec::with_capacity(tables.text_extras.len());
    for row in &tables.text_extras {
        text_extras.push(convert_text_extras(row, pool)?);
    }

    let mut table_styles = Vec::with_capacity(tables.table_styles.len());
    for row in &tables.table_styles {
        table_styles.push(convert_table_styles(row)?);
    }

    let mut images = Vec::with_capacity(tables.images.len());
    for row in &tables.images {
        images.push(UstImagesRow {
            resource_id: remap(&pool.resources, row.resource_id, "ust1.images.resourceId")?,
            intrinsic_width: f32_of(row.intrinsic_width, "ust1.images.intrinsicWidth")?,
            intrinsic_height: f32_of(row.intrinsic_height, "ust1.images.intrinsicHeight")?,
            object_fit: row.object_fit,
            object_position_x: axis_of(&row.object_position_x, "ust1.images.objectPositionX")?,
            object_position_y: axis_of(&row.object_position_y, "ust1.images.objectPositionY")?,
        });
    }

    Ok(UstSideTables {
        gradients,
        shadows,
        transforms,
        clip_shapes,
        filters,
        backdrop_filters,
        background_layers,
        grid_tracks,
        animations,
        text_extras,
        table_styles,
        images,
    })
}

fn convert_grid_line(line: &GridLineRow, pool: &PoolMap) -> Result<UstGridLine, Ust1Error> {
    Ok(UstGridLine {
        kind: line.kind,
        value: line.value,
        name: remap(&pool.grid_line_names, line.name, "ust1.gridTracks.line.name")?,
    })
}

fn convert_track_node(node: &GridTrackNode, pool: &PoolMap) -> Result<UstTrackNode, Ust1Error> {
    let px_term = match node.px_term {
        Some(v) => f32_of(v, "ust1.gridTracks.track.pxTerm")?,
        None => 0.0,
    };
    let mut name_ids = Vec::with_capacity(node.name_ids.len());
    for id in &node.name_ids {
        name_ids.push(remap(&pool.grid_line_names, *id, "ust1.gridTracks.track.nameIds")?);
    }
    let mut tracks = Vec::with_capacity(node.tracks.len());
    for child in &node.tracks {
        tracks.push(convert_track_node(child, pool)?);
    }
    let min = match &node.min {
        Some(child) => Some(Box::new(convert_track_node(child, pool)?)),
        None => None,
    };
    let max = match &node.max {
        Some(child) => Some(Box::new(convert_track_node(child, pool)?)),
        None => None,
    };
    let fit_value = match &node.fit_value {
        Some(child) => Some(Box::new(convert_track_node(child, pool)?)),
        None => None,
    };
    Ok(UstTrackNode {
        kind: node.kind,
        unit: node.unit,
        value: f32_of(node.value, "ust1.gridTracks.track.value")?,
        px_term,
        count_kind: node.count_kind,
        count: node.count,
        min,
        max,
        fit_value,
        tracks,
        name_ids,
    })
}

fn convert_track_list(
    tracks: &[GridTrackNode],
    pool: &PoolMap,
) -> Result<Vec<UstTrackNode>, Ust1Error> {
    let mut out = Vec::with_capacity(tracks.len());
    for node in tracks {
        out.push(convert_track_node(node, pool)?);
    }
    Ok(out)
}

fn convert_grid_tracks_row(row: &GridTracksRow, pool: &PoolMap) -> Result<UstGridTracksRow, Ust1Error> {
    Ok(UstGridTracksRow {
        axis: row.axis,
        tracks: convert_track_list(&row.tracks, pool)?,
        column_tracks: convert_track_list(&row.column_tracks, pool)?,
        row_tracks: convert_track_list(&row.row_tracks, pool)?,
        auto_flow: row.auto_flow,
        column_start: convert_grid_line(&row.column_start, pool)?,
        column_end: convert_grid_line(&row.column_end, pool)?,
        row_start: convert_grid_line(&row.row_start, pool)?,
        row_end: convert_grid_line(&row.row_end, pool)?,
        grid_flags: row.grid_flags,
        auto_columns: convert_track_list(&row.auto_columns, pool)?,
        auto_rows: convert_track_list(&row.auto_rows, pool)?,
    })
}

fn convert_shadow_layer(layer: &ShadowLayerRow) -> Result<ShadowLayer, Ust1Error> {
    Ok(ShadowLayer {
        offset_x: f32_of(layer.offset_x, "ust1.shadows.offsetX")?,
        offset_y: f32_of(layer.offset_y, "ust1.shadows.offsetY")?,
        blur: f32_of(layer.blur, "ust1.shadows.blur")?,
        spread: f32_of(layer.spread, "ust1.shadows.spread")?,
        color: color_of(layer.color, "ust1.shadows.color")?,
        inset: layer.inset,
    })
}

fn convert_clip_shape(row: &ClipShapeRow) -> Result<UstClipShapeRow, Ust1Error> {
    let mut points = Vec::with_capacity(row.points.len());
    for (x, y) in &row.points {
        points.push(ClipPoint {
            x: length_of(x, "ust1.clipShapes.point.x")?,
            y: length_of(y, "ust1.clipShapes.point.y")?,
        });
    }
    let mut round_horizontal = Vec::with_capacity(row.round_horizontal.len());
    for len in &row.round_horizontal {
        round_horizontal.push(length_of(len, "ust1.clipShapes.roundHorizontal")?);
    }
    let mut round_vertical = Vec::with_capacity(row.round_vertical.len());
    for len in &row.round_vertical {
        round_vertical.push(length_of(len, "ust1.clipShapes.roundVertical")?);
    }
    Ok(UstClipShapeRow {
        kind: row.kind,
        fill_rule: row.fill_rule,
        points,
        inset_top: length_of(&row.inset_top, "ust1.clipShapes.insetTop")?,
        inset_right: length_of(&row.inset_right, "ust1.clipShapes.insetRight")?,
        inset_bottom: length_of(&row.inset_bottom, "ust1.clipShapes.insetBottom")?,
        inset_left: length_of(&row.inset_left, "ust1.clipShapes.insetLeft")?,
        round_horizontal,
        round_vertical,
        radius: axis_of(&row.radius, "ust1.clipShapes.radius")?,
        radius_x: axis_of(&row.radius_x, "ust1.clipShapes.radiusX")?,
        radius_y: axis_of(&row.radius_y, "ust1.clipShapes.radiusY")?,
        position_x: axis_of(&row.position_x, "ust1.clipShapes.positionX")?,
        position_y: axis_of(&row.position_y, "ust1.clipShapes.positionY")?,
        ref_box_x: f32_of(row.ref_box_x, "ust1.clipShapes.refBoxX")?,
        ref_box_y: f32_of(row.ref_box_y, "ust1.clipShapes.refBoxY")?,
        ref_box_w: f32_of(row.ref_box_w, "ust1.clipShapes.refBoxW")?,
        ref_box_h: f32_of(row.ref_box_h, "ust1.clipShapes.refBoxH")?,
    })
}

fn convert_filters(rows: &[FiltersRow], pool: &PoolMap) -> Result<Vec<UstFilterRow>, Ust1Error> {
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let mut steps = Vec::with_capacity(row.steps.len());
        for step in &row.steps {
            steps.push(FilterStep {
                kind: step.kind,
                value: f32_of(step.value, "ust1.filters.value")?,
                resource_id: remap(&pool.resources, step.resource_id, "ust1.filters.resourceId")?,
                shadow_ref: step.shadow_ref,
                offset_x: f32_of(step.offset_x, "ust1.filters.offsetX")?,
                offset_y: f32_of(step.offset_y, "ust1.filters.offsetY")?,
                blur: f32_of(step.blur, "ust1.filters.blur")?,
                color: color_of(step.color, "ust1.filters.color")?,
            });
        }
        out.push(UstFilterRow { steps });
    }
    Ok(out)
}

fn convert_text_extras(row: &TextExtrasRow, pool: &PoolMap) -> Result<UstTextExtrasRow, Ust1Error> {
    Ok(UstTextExtrasRow {
        has_text_stroke: row.has_text_stroke,
        text_stroke_width: f32_of(row.text_stroke_width, "ust1.textExtras.textStrokeWidth")?,
        text_stroke_color: color_of(row.text_stroke_color, "ust1.textExtras.textStrokeColor")?,
        has_text_fill_color: row.has_text_fill_color,
        text_fill_color: color_of(row.text_fill_color, "ust1.textExtras.textFillColor")?,
        font_variant_numeric_mask: row.font_variant_numeric_mask,
        font_family_id: remap(&pool.font_families, row.font_family_id, "ust1.textExtras.fontFamilyId")?,
        font_style: row.font_style,
        white_space: row.white_space,
        word_break: row.word_break,
        overflow_wrap: row.overflow_wrap,
        flex_basis_kind: row.flex_basis_kind,
        flex_basis_value: f32_of(row.flex_basis_value, "ust1.textExtras.flexBasisValue")?,
        flex_basis_px_term: f32_of(row.flex_basis_px_term, "ust1.textExtras.flexBasisPxTerm")?,
        font_chain_id: 0,
        border_colors: match &row.border_colors {
            Some(sides) => [
                color_of(sides[0], "ust1.textExtras.borderColors")?,
                color_of(sides[1], "ust1.textExtras.borderColors")?,
                color_of(sides[2], "ust1.textExtras.borderColors")?,
                color_of(sides[3], "ust1.textExtras.borderColors")?,
            ],
            None => [[0.0; 4]; 4],
        },
    })
}

fn convert_table_styles(row: &TableStylesRow) -> Result<UstTableStylesRow, Ust1Error> {
    Ok(UstTableStylesRow {
        table_layout: row.table_layout,
        border_collapse: row.border_collapse,
        border_spacing_x: length_of(&row.border_spacing_x, "ust1.tableStyles.borderSpacingX")?,
        border_spacing_y: length_of(&row.border_spacing_y, "ust1.tableStyles.borderSpacingY")?,
        border_spacing_count: row.border_spacing_count,
        caption_side: row.caption_side,
        empty_cells: row.empty_cells,
    })
}

/// Build the UST1 document (non-canonical insertion order) for `tables`.
pub fn build_ust1_document(tables: &SideTables) -> Result<Ust1Document, Ust1Error> {
    let pool = build_pool_map(tables);
    let converted = convert_tables(tables, &pool)?;
    Ok(Ust1Document {
        style_count: UST1_STYLE_COUNT,
        strings: pool.strings,
        tables: converted,
    })
}

fn push_word_le(out: &mut Vec<u8>, word: u32) {
    out.extend_from_slice(&word.to_le_bytes());
}

fn encode_ust1_noncanonical_stream(doc: &Ust1Document) -> Result<Vec<u8>, Ust1Error> {
    use audit_ust1::{
        TableKind, FLAG_HAS_STRING_POOL, UST1_HEADER_WORDS, UST1_MAGIC, UST1_MAX_ROWS_PER_TABLE,
        UST1_MAX_WORDS, UST1_ROWS_BASE_OFFSET_WORDS, UST1_SCHEMA_REV, UST1_STYLE_SCHEMA_REV,
        UST1_TABLE_COUNT, UST1_TABLE_DIR_OFFSET_WORDS, UST1_TABLE_DIR_WORDS, UST1_TABLE_VERSION,
        UST1_VERSION,
    };

    let mut table_entries: Vec<audit_ust1::TableDirEntry> = Vec::with_capacity(UST1_TABLE_COUNT);
    let mut table_words: Vec<u32> = Vec::new();
    let mut cursor: usize = UST1_ROWS_BASE_OFFSET_WORDS;

    for kind in TableKind::ALL {
        let mask = if kind == TableKind::GridTracks {
            audit_ust1::grid_tracks_field_mask(&doc.tables.grid_tracks)
        } else if kind == TableKind::TextExtras {
            audit_ust1::text_extras_field_mask(&doc.tables.text_extras)
        } else {
            audit_ust1::canonical_field_mask(kind)
        };
        let row_count = doc.tables.row_count(kind);
        if row_count > UST1_MAX_ROWS_PER_TABLE {
            return Err(Ust1Error::RowCountLimit {
                kind: kind.as_u32(),
                count: row_count as u32,
            });
        }
        let start = table_words.len();
        let mut count_seen = 0usize;
        audit_ust1::codec::visit_kind_rows(&doc.tables, kind, |_index, row| {
            let words = audit_ust1::encode_row_words(kind, &row, mask)?;
            table_words.extend_from_slice(&words);
            count_seen += 1;
            Ok(())
        })?;
        if count_seen != row_count {
            return Err(Ust1Error::InvalidValue {
                context: "table row count mismatch",
                value: count_seen as u32,
            });
        }
        let words_len = table_words.len() - start;
        let offset = u32::try_from(cursor).map_err(|_| Ust1Error::WordCountOverflow {
            words: cursor,
            max: UST1_MAX_WORDS,
        })?;
        cursor = cursor
            .checked_add(words_len)
            .ok_or(Ust1Error::WordCountOverflow {
                words: usize::MAX,
                max: UST1_MAX_WORDS,
            })?;
        table_entries.push(audit_ust1::TableDirEntry {
            kind,
            table_version: UST1_TABLE_VERSION,
            field_mask_lo: mask,
            field_mask_hi: 0,
            row_count: row_count as u32,
            rows_offset_words: offset,
        });
    }

    let (pool_offset, pool_word_count, pool_data_bytes) = if doc.strings.is_empty() {
        (0u32, 0usize, 0usize)
    } else {
        let offset = u32::try_from(cursor).map_err(|_| Ust1Error::WordCountOverflow {
            words: cursor,
            max: UST1_MAX_WORDS,
        })?;
        let mut running_bytes = 0usize;
        for s in &doc.strings {
            running_bytes = running_bytes
                .checked_add(s.len())
                .ok_or(Ust1Error::WordCountOverflow {
                    words: usize::MAX,
                    max: UST1_MAX_WORDS,
                })?;
            u32::try_from(running_bytes).map_err(|_| Ust1Error::WordCountOverflow {
                words: usize::MAX,
                max: UST1_MAX_WORDS,
            })?;
        }
        let padded_bytes = running_bytes
            .checked_add(3)
            .map(|n| n & !3usize)
            .ok_or(Ust1Error::WordCountOverflow {
                words: usize::MAX,
                max: UST1_MAX_WORDS,
            })?;
        let words_count = (doc.strings.len() + 1)
            .checked_add(padded_bytes / 4)
            .ok_or(Ust1Error::WordCountOverflow {
                words: usize::MAX,
                max: UST1_MAX_WORDS,
            })?;
        (offset, words_count, padded_bytes)
    };

    let total_words = cursor
        .checked_add(pool_word_count)
        .ok_or(Ust1Error::WordCountOverflow {
            words: usize::MAX,
            max: UST1_MAX_WORDS,
        })?;
    if total_words > UST1_MAX_WORDS {
        return Err(Ust1Error::WordCountOverflow {
            words: total_words,
            max: UST1_MAX_WORDS,
        });
    }
    let string_count =
        u32::try_from(doc.strings.len()).map_err(|_| Ust1Error::WordCountOverflow {
            words: usize::MAX,
            max: UST1_MAX_WORDS,
        })?;

    let flags = if doc.strings.is_empty() {
        0
    } else {
        FLAG_HAS_STRING_POOL
    };

    let mut bytes: Vec<u8> = Vec::with_capacity(total_words * 4);
    for word in [
        UST1_MAGIC,
        UST1_VERSION,
        UST1_SCHEMA_REV,
        UST1_STYLE_SCHEMA_REV,
        flags,
        total_words as u32,
        doc.style_count,
        UST1_TABLE_COUNT as u32,
        string_count,
        pool_offset,
        pool_word_count as u32,
        UST1_TABLE_DIR_OFFSET_WORDS,
        UST1_TABLE_DIR_WORDS as u32,
        0,
        0,
        0,
    ] {
        push_word_le(&mut bytes, word);
    }
    for entry in &table_entries {
        push_word_le(&mut bytes, entry.kind.as_u32());
        push_word_le(&mut bytes, entry.table_version);
        push_word_le(&mut bytes, entry.field_mask_lo);
        push_word_le(&mut bytes, entry.field_mask_hi);
        push_word_le(&mut bytes, entry.row_count);
        push_word_le(&mut bytes, entry.rows_offset_words);
    }
    debug_assert_eq!(bytes.len(), UST1_HEADER_WORDS * 4 + UST1_TABLE_DIR_WORDS * 4);
    for word in &table_words {
        push_word_le(&mut bytes, *word);
    }
    if !doc.strings.is_empty() {
        push_word_le(&mut bytes, 0);
        let mut offset = 0u32;
        for s in &doc.strings {
            offset += s.len() as u32;
            push_word_le(&mut bytes, offset);
        }
        let pool_data_start = bytes.len();
        for s in &doc.strings {
            bytes.extend_from_slice(s.as_bytes());
        }
        while (bytes.len() - pool_data_start) % 4 != 0 {
            bytes.push(0);
        }
        debug_assert_eq!(bytes.len() - pool_data_start, pool_data_bytes);
    }
    debug_assert_eq!(bytes.len(), total_words * 4);
    audit_ust1::update_checksum(&mut bytes)?;
    Ok(bytes)
}

/// Encode `tables` as a non-canonical UST1 v1 stream (fail-closed).
pub fn encode_side_tables_ust1(tables: &SideTables) -> Result<Vec<u8>, Ust1Error> {
    let doc = build_ust1_document(tables)?;
    audit_ust1::validate_document(&doc)?;
    encode_ust1_noncanonical_stream(&doc)
}

/// Strictly decode and validate a UST1 side-table stream.
pub fn decode_side_tables_ust1(bytes: &[u8]) -> Result<Ust1Document, Ust1Error> {
    audit_ust1::decode(bytes)
}

/// True when a decoded UST1 document carries no rows and no strings.
pub fn is_empty_ust1_document(doc: &Ust1Document) -> bool {
    doc.strings.is_empty() && doc.tables.is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::side_tables::{
        AnimationEntryRow, AnimationsRow, BackgroundLayersRow, BgLayerRow, FilterStepRow,
        GradientRow, GradientStopRow, ImagesRow, ShadowsRow, ShadowLayerRow, TransformRow,
    };

    fn valid_tables() -> SideTables {
        let mut tables = SideTables::default();
        tables.gradients.push(GradientRow {
            kind: 1,
            angle_value: 45.0,
            angle_unit: 1,
            center_x: SideLength::unset(),
            center_y: SideLength::unset(),
            end_x: SideLength::unset(),
            end_y: SideLength::unset(),
            shape: 0,
            size_kind: 0,
            size_x: SideLength::unset(),
            size_y: SideLength::unset(),
            stops: vec![
                GradientStopRow { offset: SideLength::new(0.0, 2), color: [1.0, 0.0, 0.0, 1.0] },
                GradientStopRow {
                    offset: SideLength::with_px_term(50.0, 8, Some(2.5)),
                    color: [0.0, 1.0, 0.0, 0.5],
                },
            ],
        });
        tables.shadows.push(ShadowsRow {
            target: 1,
            box_layers: 0,
            text_layers: 0,
            layers: vec![ShadowLayerRow {
                offset_x: 1.0,
                offset_y: 2.0,
                blur: 3.0,
                spread: 4.0,
                color: [0.0, 0.0, 0.0, 0.5],
                inset: false,
            }],
        });
        tables.transforms.push(TransformRow {
            matrix: [1.0, 0.1, -0.1, 1.0, 0.0, 0.0],
            origin_x: SideLength::new(10.0, 1),
            origin_y: SideLength::new(20.0, 2),
            origin_z: SideLength::unset(),
            translate_percent_x: 50.0,
            translate_percent_y: 25.0,
            translate_percent_cross_x: 0.0,
            translate_percent_cross_y: 0.0,
            perspective: SideLength::unset(),
        });
        tables.clip_shapes.push(ClipShapeRow {
            kind: 1,
            fill_rule: 1,
            points: vec![
                (SideLength::new(0.0, 2), SideLength::new(0.0, 2)),
                (SideLength::new(100.0, 2), SideLength::new(0.0, 2)),
                (SideLength::new(100.0, 2), SideLength::new(100.0, 2)),
            ],
            inset_top: SideLength::unset(),
            inset_right: SideLength::unset(),
            inset_bottom: SideLength::unset(),
            inset_left: SideLength::unset(),
            round_horizontal: Vec::new(),
            round_vertical: Vec::new(),
            radius: AxisPos::unset(),
            radius_x: AxisPos::unset(),
            radius_y: AxisPos::unset(),
            position_x: AxisPos::unset(),
            position_y: AxisPos::unset(),
            ref_box_x: 0.0,
            ref_box_y: 0.0,
            ref_box_w: 100.0,
            ref_box_h: 100.0,
        });
        let mut filters = FiltersRow { steps: Vec::new() };
        filters.steps.push(FilterStepRow {
            kind: 10,
            value: 0.0,
            resource_id: 1,
            shadow_ref: 0,
            offset_x: 0.0,
            offset_y: 0.0,
            blur: 0.0,
            color: [0.0, 0.0, 0.0, 0.0],
        });
        tables.filters.push(filters);
        tables.background_layers.push(BackgroundLayersRow {
            layers: vec![BgLayerRow {
                kind: 1,
                color: [0.1, 0.2, 0.3, 1.0],
                gradient_ref: 0,
                image_ref: 0,
                size_kind: 0,
                size_x: SideLength::unset(),
                size_y: SideLength::unset(),
                position_x: AxisPos::unset(),
                position_y: AxisPos::unset(),
                repeat_x: 1,
                repeat_y: 1,
                clip: 1,
                origin: 1,
                attachment: 1,
            }],
        });
        tables.animations.push(AnimationsRow {
            entries: vec![AnimationEntryRow {
                entry_kind: 1,
                keyframes_ref: 1,
                property_id: 0,
                duration: 1.0,
                delay: 0.0,
                easing_kind: 1,
                easing_keyword: 1,
                bezier_x1: 0.0,
                bezier_y1: 0.0,
                bezier_x2: 0.0,
                bezier_y2: 0.0,
                steps_count: 0,
                steps_position: 0,
                iteration_kind: 1,
                iteration_count: 1.0,
                direction: 1,
                fill_mode: 1,
                play_state: 1,
                easing_stops: Vec::new(),
            }, AnimationEntryRow {
                entry_kind: 2,
                keyframes_ref: 0,
                property_id: 1,
                duration: 0.3,
                delay: 0.0,
                easing_kind: 1,
                easing_keyword: 2,
                bezier_x1: 0.0,
                bezier_y1: 0.0,
                bezier_x2: 0.0,
                bezier_y2: 0.0,
                steps_count: 0,
                steps_position: 0,
                iteration_kind: 0,
                iteration_count: 0.0,
                direction: 0,
                fill_mode: 0,
                play_state: 0,
                easing_stops: Vec::new(),
            }],
        });
        tables.text_extras.push(TextExtrasRow {
            has_text_stroke: false,
            text_stroke_width: 0.0,
            text_stroke_color: [0.0, 0.0, 0.0, 0.0],
            has_text_fill_color: false,
            text_fill_color: [0.0, 0.0, 0.0, 0.0],
            font_variant_numeric_mask: 1,
            font_family_id: 1,
            font_style: 1,
            white_space: 1,
            word_break: 1,
            overflow_wrap: 1,
            flex_basis_kind: 0,
            flex_basis_value: 0.0,
            flex_basis_px_term: 0.0,
            border_colors: None,
        });
        tables.table_styles.push(TableStylesRow {
            table_layout: 1,
            border_collapse: 1,
            border_spacing_x: SideLength::new(0.0, 1),
            border_spacing_y: SideLength::unset(),
            border_spacing_count: 1,
            caption_side: 1,
            empty_cells: 1,
        });
        tables.images.push(ImagesRow {
            resource_id: 1,
            intrinsic_width: 64.0,
            intrinsic_height: 32.0,
            object_fit: 1,
            object_position_x: AxisPos::unset(),
            object_position_y: AxisPos::unset(),
        });
        tables.resources = vec!["https://x/a.png".to_string(), "shared".to_string()];
        tables.font_families = vec!["Arial".to_string()];
        tables.keyframes = vec!["spin".to_string()];
        tables.properties = vec!["opacity".to_string()];
        tables
    }

    #[test]
    fn encodes_non_canonical_ust1_with_single_pool_and_row_order() {
        let tables = valid_tables();
        let bytes = encode_side_tables_ust1(&tables).expect("encode");
        assert_eq!(&bytes[0..4], b"UST1");
        let word = |i: usize| u32::from_le_bytes([bytes[i * 4], bytes[i * 4 + 1], bytes[i * 4 + 2], bytes[i * 4 + 3]]);
        assert_eq!(word(1), audit_ust1::UST1_VERSION);
        assert_eq!(word(2), audit_ust1::UST1_SCHEMA_REV);
        assert_eq!(word(3), audit_ust1::UST1_STYLE_SCHEMA_REV);
        let flags = word(4);
        assert_eq!(flags & audit_ust1::FLAG_CANONICAL_SORTED_ROWS, 0, "non-canonical stream");
        assert_ne!(flags & audit_ust1::FLAG_HAS_STRING_POOL, 0);
        assert_eq!(word(7), 12);
        assert_eq!(word(8), 5, "merged pool has 4 resources? resources=2 + font=1 + keyframes=1 + props=1");
        let doc = decode_side_tables_ust1(&bytes).expect("decode");
        assert_eq!(doc.style_count, UST1_STYLE_COUNT);
        assert_eq!(doc.strings, vec![
            "https://x/a.png".to_string(),
            "shared".to_string(),
            "Arial".to_string(),
            "spin".to_string(),
            "opacity".to_string(),
        ]);
        assert_eq!(doc.tables.gradients.len(), 1);
        assert_eq!(doc.tables.gradients[0].angle.value, 45.0f32);
        assert_eq!(doc.tables.gradients[0].stops[0].offset.value, 0.0f32);
        assert_eq!(doc.tables.gradients[0].stops[1].offset.px_term, 2.5f32);
        assert_eq!(doc.tables.transforms[0].matrix[1], 0.1f64 as f32);
        assert_eq!(doc.tables.filters[0].steps[0].resource_id, 1);
        assert_eq!(doc.tables.images[0].resource_id, 1);
        assert_eq!(doc.tables.text_extras[0].font_family_id, 3);
        assert_eq!(doc.tables.text_extras[0].font_chain_id, 0);
        assert_eq!(doc.tables.animations[0].entries[0].keyframes_ref, 4);
        assert_eq!(doc.tables.animations[0].entries[0].property_id, 0);
        assert_eq!(doc.tables.animations[0].entries[1].keyframes_ref, 0);
        assert_eq!(doc.tables.animations[0].entries[1].property_id, 5);
        // Deterministic bytes.
        assert_eq!(encode_side_tables_ust1(&tables).expect("encode"), bytes);
    }

    #[test]
    fn dedups_shared_strings_across_categories() {
        let mut tables = SideTables::default();
        tables.text_extras.push(TextExtrasRow {
            has_text_stroke: false,
            text_stroke_width: 0.0,
            text_stroke_color: [0.0, 0.0, 0.0, 0.0],
            has_text_fill_color: false,
            text_fill_color: [0.0, 0.0, 0.0, 0.0],
            font_variant_numeric_mask: 1,
            font_family_id: 1,
            font_style: 1,
            white_space: 1,
            word_break: 1,
            overflow_wrap: 1,
            flex_basis_kind: 0,
            flex_basis_value: 0.0,
            flex_basis_px_term: 0.0,
            border_colors: None,
        });
        tables.animations.push(AnimationsRow {
            entries: vec![AnimationEntryRow {
                entry_kind: 2,
                keyframes_ref: 0,
                property_id: 1,
                duration: 0.0,
                delay: 0.0,
                easing_kind: 0,
                easing_keyword: 0,
                bezier_x1: 0.0,
                bezier_y1: 0.0,
                bezier_x2: 0.0,
                bezier_y2: 0.0,
                steps_count: 0,
                steps_position: 0,
                iteration_kind: 0,
                iteration_count: 0.0,
                direction: 0,
                fill_mode: 0,
                play_state: 0,
                easing_stops: Vec::new(),
            }],
        });
        tables.font_families = vec!["Same".to_string(), "Only".to_string()];
        tables.properties = vec!["Same".to_string(), "Prop".to_string()];
        let bytes = encode_side_tables_ust1(&tables).expect("encode");
        let doc = decode_side_tables_ust1(&bytes).expect("decode");
        assert_eq!(doc.strings, vec!["Same".to_string(), "Only".to_string(), "Prop".to_string()]);
        assert_eq!(doc.tables.text_extras[0].font_family_id, 1);
        assert_eq!(doc.tables.animations[0].entries[0].property_id, 1);
    }

    #[test]
    fn normalizes_negative_zero_and_rejects_non_finite_or_overflowing_values() {
        let mut tables = SideTables::default();
        tables.shadows.push(ShadowsRow {
            target: 1,
            box_layers: 0,
            text_layers: 0,
            layers: vec![ShadowLayerRow {
                offset_x: -0.0,
                offset_y: 0.0,
                blur: 0.0,
                spread: 0.0,
                color: [0.0, 0.0, 0.0, 1.0],
                inset: false,
            }],
        });
        let bytes = encode_side_tables_ust1(&tables).expect("encode");
        let doc = decode_side_tables_ust1(&bytes).expect("decode");
        let layer = &doc.tables.shadows[0].layers[0];
        assert!(layer.offset_x.is_sign_positive());
        assert_eq!(layer.offset_x.to_bits(), 0);

        tables.shadows[0].layers[0].offset_x = f64::NAN;
        assert!(matches!(
            encode_side_tables_ust1(&tables),
            Err(Ust1Error::NonFiniteF32 { context: "ust1.shadows.offsetX" })
        ));
        tables.shadows[0].layers[0].offset_x = f64::INFINITY;
        assert!(matches!(
            encode_side_tables_ust1(&tables),
            Err(Ust1Error::NonFiniteF32 { context: "ust1.shadows.offsetX" })
        ));
        tables.shadows[0].layers[0].offset_x = 1e300;
        assert!(matches!(
            encode_side_tables_ust1(&tables),
            Err(Ust1Error::NonFiniteF32 { context: "ust1.shadows.offsetX" })
        ));
    }

    #[test]
    fn fails_closed_on_invalid_rows_and_unknown_string_refs() {
        let mut tables = valid_tables();
        tables.images[0].resource_id = 9;
        assert!(matches!(
            encode_side_tables_ust1(&tables),
            Err(Ust1Error::InvalidRef { context: "ust1.images.resourceId", limit: 2, .. })
        ));
        let mut tables = valid_tables();
        tables.gradients[0].kind = 0;
        assert!(matches!(
            encode_side_tables_ust1(&tables),
            Err(Ust1Error::InvalidEnum { context: "gradients.kind", .. })
        ));
    }

    #[test]
    fn grid_tracks_rows_and_grid_line_names_pool_roundtrip() {
        let mut tables = SideTables::default();
        let mut line_name = GridTrackNode::simple(9);
        line_name.name_ids = vec![1, 2];
        let mut minmax = GridTrackNode::simple(6);
        minmax.min = Some(Box::new(GridTrackNode::simple(4)));
        minmax.max = Some(Box::new({
            let mut fr = GridTrackNode::simple(3);
            fr.value = 2.0;
            fr
        }));
        let mut linear = GridTrackNode::simple(2);
        linear.unit = 8;
        linear.value = 10.0;
        linear.px_term = Some(2.5);
        tables.grid_tracks.push(GridTracksRow {
            axis: 3,
            tracks: vec![line_name.clone(), minmax.clone()],
            column_tracks: vec![line_name, minmax],
            row_tracks: vec![linear],
            auto_flow: 6,
            column_start: GridLineRow { kind: 3, value: 1, name: 1 },
            column_end: GridLineRow { kind: 4, value: 2, name: 2 },
            row_start: GridLineRow { kind: 1, value: 2, name: 0 },
            row_end: GridLineRow { kind: 2, value: 3, name: 0 },
            grid_flags: 1,
            auto_columns: vec![{
                let mut n = GridTrackNode::simple(2);
                n.unit = 1;
                n.value = 40.0;
                n
            }],
            auto_rows: vec![GridTrackNode::simple(1)],
        });
        tables.grid_line_names = vec!["header".to_string(), "main".to_string()];
        tables.properties = vec!["main".to_string()];
        let bytes = encode_side_tables_ust1(&tables).expect("encode");
        // Merged pool order: resources, fontFamilies, keyframes, properties,
        // gridLineNames (deduplicated: "main" shared between properties and
        // gridLineNames).
        let doc = decode_side_tables_ust1(&bytes).expect("decode");
        assert_eq!(doc.strings, vec!["main".to_string(), "header".to_string()]);
        let row = &doc.tables.grid_tracks[0];
        assert_eq!(row.axis, 3);
        assert_eq!(row.tracks.len(), 2);
        assert_eq!(row.column_tracks.len(), 2);
        assert_eq!(row.row_tracks.len(), 1);
        assert_eq!(row.tracks[0].name_ids, vec![2, 1], "names remapped into merged pool");
        assert_eq!(row.column_start.name, 2);
        assert_eq!(row.column_end.name, 1);
        assert_eq!(row.auto_flow, 6);
        assert_eq!(row.grid_flags, 1);
        assert_eq!(row.auto_columns.len(), 1);
        assert_eq!(row.auto_rows.len(), 1);
        assert_eq!(row.row_tracks[0].unit, 8);
        assert_eq!(row.row_tracks[0].px_term, 2.5);
        // Field-mask bits: base 0x07 + autoColumns bit3 + autoRows bit4.
        let word = |i: usize| u32::from_le_bytes([bytes[i * 4], bytes[i * 4 + 1], bytes[i * 4 + 2], bytes[i * 4 + 3]]);
        let grid_dir = 16 + 7 * 6;
        assert_eq!(word(grid_dir + 2), 0x1f, "gridTracks mask 0x1f");
        assert_eq!(word(grid_dir + 4), 1, "one gridTracks row");
    }

    fn reference_pool_map(tables: &SideTables) -> PoolMap {
        let mut strings: Vec<String> = Vec::new();
        fn map_pool(pool: &[String], strings: &mut Vec<String>) -> Vec<u32> {
            let mut map = Vec::with_capacity(pool.len() + 1);
            map.push(0);
            for value in pool {
                let id = match strings.iter().position(|s| s == value) {
                    Some(pos) => (pos + 1) as u32,
                    None => {
                        strings.push(value.clone());
                        strings.len() as u32
                    }
                };
                map.push(id);
            }
            map
        }
        let resources = map_pool(&tables.resources, &mut strings);
        let font_families = map_pool(&tables.font_families, &mut strings);
        let keyframes = map_pool(&tables.keyframes, &mut strings);
        let properties = map_pool(&tables.properties, &mut strings);
        let grid_line_names = map_pool(&tables.grid_line_names, &mut strings);
        PoolMap {
            strings,
            resources,
            font_families,
            keyframes,
            properties,
            grid_line_names,
        }
    }

    fn reference_encode(tables: &SideTables) -> Result<Vec<u8>, Ust1Error> {
        let pool = reference_pool_map(tables);
        let converted = convert_tables(tables, &pool)?;
        let doc = Ust1Document {
            style_count: UST1_STYLE_COUNT,
            strings: pool.strings,
            tables: converted,
        };
        audit_ust1::encode(&doc)
    }

    #[test]
    fn pool_and_stream_match_linear_reference_on_large_mixed_strings() {
        let mut tables = SideTables::default();
        let long_ascii = format!("data:image/svg+xml,{}", "abcdef0123456789".repeat(800));
        let long_unicode = format!("字体🚀家族-{}", "中文段落😀🎨与稀有字符𠀀𪚥".repeat(900));
        let specials = [
            "",
            " ",
            "\0",
            "a\0b",
            "\r\n\t\\\"'`<> &",
            "ascii-only-font-0123456789",
            "中文无衬线",
            "😀🚀🎨🌏🍕🎉",
            "𠀀𪚥𐀀􏿿",
            "\u{7f}\u{80}\u{7ff}\u{800}\u{d7ff}\u{e000}\u{ffff}\u{10000}\u{10ffff}",
            "e\u{301} combining",
            "e\u{301}combining-과",
        ];
        let mut corpus: Vec<String> = specials.iter().map(|s| s.to_string()).collect();
        corpus.push(long_ascii.clone());
        corpus.push(long_unicode.clone());
        for i in 0..2400usize {
            if i % 3 == 0 {
                corpus.push(format!("shared-token-{}", i % 64));
            } else if i % 3 == 1 {
                corpus.push(format!("\"Font Family {}\" , sans-serif 😀", i % 50));
            } else {
                corpus.push(specials[i % specials.len()].to_string());
            }
        }
        assert!(corpus.len() > 2000);

        for i in 0..240usize {
            tables.resources.push(corpus[i % corpus.len()].clone());
            tables
                .font_families
                .push(corpus[(i * 7 + 3) % corpus.len()].clone());
            tables.keyframes.push(corpus[(i * 11 + 1) % corpus.len()].clone());
            tables.properties.push(corpus[(i * 13 + 5) % corpus.len()].clone());
            tables
                .grid_line_names
                .push(corpus[(i * 17 + 9) % corpus.len()].clone());

            let mut image = valid_tables().images[0].clone();
            image.resource_id = ((i % tables.resources.len()) + 1) as u32;
            image.intrinsic_width = 16.0 + i as f64;
            tables.images.push(image);

            let mut text = valid_tables().text_extras[0].clone();
            text.font_family_id = ((i % tables.font_families.len()) + 1) as u32;
            text.flex_basis_value = i as f64 * 0.5;
            tables.text_extras.push(text);

            let mut anim = valid_tables().animations[0].clone();
            for (e_idx, entry) in anim.entries.iter_mut().enumerate() {
                if entry.entry_kind == 1 {
                    entry.keyframes_ref = ((i % tables.keyframes.len()) + 1) as u32;
                    entry.property_id = 0;
                } else {
                    entry.keyframes_ref = 0;
                    entry.property_id = ((i % tables.properties.len()) + 1) as u32;
                }
                entry.duration = 1.0 + i as f64 + e_idx as f64 * 0.125;
            }
            tables.animations.push(anim);

            let mut line_name = GridTrackNode::simple(9);
            line_name.name_ids = vec![
                ((i % tables.grid_line_names.len()) + 1) as u32,
                ((i * 3 % tables.grid_line_names.len()) + 1) as u32,
            ];
            tables.grid_tracks.push(GridTracksRow {
                axis: 3,
                tracks: vec![line_name.clone()],
                column_tracks: vec![line_name],
                row_tracks: vec![GridTrackNode::simple(1)],
                auto_flow: 6,
                column_start: GridLineRow { kind: 3, value: 1, name: ((i % tables.grid_line_names.len()) + 1) as u32 },
                column_end: GridLineRow { kind: 4, value: 2, name: ((i * 5 % tables.grid_line_names.len()) + 1) as u32 },
                row_start: GridLineRow { kind: 1, value: 2, name: 0 },
                row_end: GridLineRow { kind: 2, value: 3, name: 0 },
                grid_flags: 1,
                auto_columns: vec![{
                    let mut n = GridTrackNode::simple(2);
                    n.unit = 1;
                    n.value = 10.0 + i as f64;
                    n
                }],
                auto_rows: Vec::new(),
            });
        }

        let ref_pool = reference_pool_map(&tables);
        let ref_doc = Ust1Document {
            style_count: UST1_STYLE_COUNT,
            strings: ref_pool.strings.clone(),
            tables: convert_tables(&tables, &ref_pool).expect("ref convert"),
        };
        assert_eq!(build_ust1_document(&tables).expect("doc"), ref_doc);

        let expected = reference_encode(&tables).expect("reference encode");
        let actual = encode_side_tables_ust1(&tables).expect("optimized encode");
        assert_eq!(actual, expected);
        assert_eq!(decode_side_tables_ust1(&actual).expect("decode"), ref_doc);

        let mut dup = tables.clone();
        dup.table_styles.push(TableStylesRow {
            table_layout: 1,
            border_collapse: 1,
            border_spacing_x: SideLength::new(0.0, 1),
            border_spacing_y: SideLength::unset(),
            border_spacing_count: 1,
            caption_side: 1,
            empty_cells: 1,
        });
        dup.table_styles.push(dup.table_styles[0].clone());
        assert_eq!(
            encode_side_tables_ust1(&dup).unwrap_err(),
            reference_encode(&dup).unwrap_err()
        );

        let mut bad_ref = tables.clone();
        bad_ref.images[0].resource_id = u32::MAX;
        assert_eq!(
            encode_side_tables_ust1(&bad_ref).unwrap_err(),
            reference_encode(&bad_ref).unwrap_err()
        );

        let mut non_finite = tables;
        non_finite.shadows = valid_tables().shadows;
        non_finite.shadows[0].layers[0].blur = f64::NAN;
        assert_eq!(
            encode_side_tables_ust1(&non_finite).unwrap_err(),
            reference_encode(&non_finite).unwrap_err()
        );

        let empty = SideTables::default();
        assert_eq!(
            encode_side_tables_ust1(&empty).unwrap(),
            reference_encode(&empty).unwrap()
        );
    }
}
