//! Strict document and row validation for UST1.

use std::collections::BTreeSet;

use crate::codec::{encode_row_words, grid_tracks_field_mask, SideRowRef};
use crate::constants::*;
use crate::error::Ust1Error;
use crate::types::*;

#[derive(Debug, Clone, Copy)]
pub(crate) struct RefCtx {
    pub strings: u32,
    pub counts: [u32; UST1_TABLE_COUNT],
}

impl RefCtx {
    pub(crate) fn from_document(doc: &Ust1Document) -> Result<Self, Ust1Error> {
        let string_count = doc.strings.len();
        let strings = u32::try_from(string_count).map_err(|_| Ust1Error::LimitExceeded {
            context: "strings.count",
            value: u32::MAX,
            limit: u32::MAX,
        })?;
        let mut counts = [0u32; UST1_TABLE_COUNT];
        for kind in TableKind::ALL {
            let count = doc.tables.row_count(kind);
            if count > UST1_MAX_ROWS_PER_TABLE {
                return Err(Ust1Error::RowCountLimit {
                    kind: kind.as_u32(),
                    count: count as u32,
                });
            }
            counts[kind.index()] = count as u32;
        }
        Ok(Self { strings, counts })
    }
}

/// Validate a complete document, including duplicate string/row rejection.
pub fn validate_document(doc: &Ust1Document) -> Result<(), Ust1Error> {
    validate_document_inner(doc, true)
}

pub(crate) fn validate_document_allowing_duplicates(doc: &Ust1Document) -> Result<(), Ust1Error> {
    validate_document_inner(doc, false)
}

fn validate_document_inner(doc: &Ust1Document, reject_duplicates: bool) -> Result<(), Ust1Error> {
    if reject_duplicates {
        let mut seen: BTreeSet<&str> = BTreeSet::new();
        for (i, s) in doc.strings.iter().enumerate() {
            if !seen.insert(s.as_str()) {
                return Err(Ust1Error::DuplicateString { index: i });
            }
        }
    }
    let ctx = RefCtx::from_document(doc)?;
    validate_tables(&doc.tables, &ctx, reject_duplicates)
}

pub(crate) fn validate_tables(
    tables: &SideTables,
    ctx: &RefCtx,
    reject_duplicates: bool,
) -> Result<(), Ust1Error> {
    for kind in TableKind::ALL {
        let count = tables.row_count(kind);
        if count > UST1_MAX_ROWS_PER_TABLE {
            return Err(Ust1Error::RowCountLimit {
                kind: kind.as_u32(),
                count: count as u32,
            });
        }
        let mut seen: BTreeSet<Vec<u32>> = BTreeSet::new();
        let dup_mask = if kind == TableKind::GridTracks {
            grid_tracks_field_mask(&tables.grid_tracks)
        } else {
            canonical_field_mask(kind)
        };
        let mut check_dup = |index: usize, row: SideRowRef<'_>| -> Result<(), Ust1Error> {
            validate_row(kind, &row, ctx)?;
            if reject_duplicates {
                let words = encode_row_words(kind, &row, dup_mask)?;
                if !seen.insert(words) {
                    return Err(Ust1Error::DuplicateRow {
                        kind: kind.as_u32(),
                        index,
                    });
                }
            }
            Ok(())
        };
        match kind {
            TableKind::Gradients => {
                for (i, row) in tables.gradients.iter().enumerate() {
                    check_dup(i, SideRowRef::Gradient(row))?;
                }
            }
            TableKind::Shadows => {
                for (i, row) in tables.shadows.iter().enumerate() {
                    check_dup(i, SideRowRef::Shadows(row))?;
                }
            }
            TableKind::Transforms => {
                for (i, row) in tables.transforms.iter().enumerate() {
                    check_dup(i, SideRowRef::Transform(row))?;
                }
            }
            TableKind::ClipShapes => {
                for (i, row) in tables.clip_shapes.iter().enumerate() {
                    check_dup(i, SideRowRef::ClipShape(row))?;
                }
            }
            TableKind::Filters => {
                for (i, row) in tables.filters.iter().enumerate() {
                    check_dup(i, SideRowRef::Filter(row))?;
                }
            }
            TableKind::BackdropFilters => {
                for (i, row) in tables.backdrop_filters.iter().enumerate() {
                    check_dup(i, SideRowRef::Filter(row))?;
                }
            }
            TableKind::BackgroundLayers => {
                for (i, row) in tables.background_layers.iter().enumerate() {
                    check_dup(i, SideRowRef::BackgroundLayers(row))?;
                }
            }
            TableKind::GridTracks => {
                for (i, row) in tables.grid_tracks.iter().enumerate() {
                    check_dup(i, SideRowRef::GridTracks(row))?;
                }
            }
            TableKind::Animations => {
                for (i, row) in tables.animations.iter().enumerate() {
                    check_dup(i, SideRowRef::Animations(row))?;
                }
            }
            TableKind::TextExtras => {
                for (i, row) in tables.text_extras.iter().enumerate() {
                    check_dup(i, SideRowRef::TextExtras(row))?;
                }
            }
            TableKind::TableStyles => {
                for (i, row) in tables.table_styles.iter().enumerate() {
                    check_dup(i, SideRowRef::TableStyles(row))?;
                }
            }
            TableKind::Images => {
                for (i, row) in tables.images.iter().enumerate() {
                    check_dup(i, SideRowRef::Images(row))?;
                }
            }
        }
    }
    Ok(())
}

pub(crate) fn validate_row(
    kind: TableKind,
    row: &SideRowRef<'_>,
    ctx: &RefCtx,
) -> Result<(), Ust1Error> {
    match (kind, row) {
        (TableKind::Gradients, SideRowRef::Gradient(r)) => validate_gradients(r),
        (TableKind::Shadows, SideRowRef::Shadows(r)) => validate_shadows(r),
        (TableKind::Transforms, SideRowRef::Transform(r)) => validate_transforms(r),
        (TableKind::ClipShapes, SideRowRef::ClipShape(r)) => validate_clip_shapes(r),
        (TableKind::Filters, SideRowRef::Filter(r))
        | (TableKind::BackdropFilters, SideRowRef::Filter(r)) => validate_filters(r, ctx),
        (TableKind::BackgroundLayers, SideRowRef::BackgroundLayers(r)) => {
            validate_background_layers(r, ctx)
        }
        (TableKind::GridTracks, SideRowRef::GridTracks(r)) => validate_grid_tracks(r, ctx),
        (TableKind::Animations, SideRowRef::Animations(r)) => validate_animations(r, ctx),
        (TableKind::TextExtras, SideRowRef::TextExtras(r)) => validate_text_extras(r, ctx),
        (TableKind::TableStyles, SideRowRef::TableStyles(r)) => validate_table_styles(r),
        (TableKind::Images, SideRowRef::Images(r)) => validate_images(r, ctx),
        _ => Err(Ust1Error::InvalidValue {
            context: "row kind mismatch",
            value: kind.as_u32(),
        }),
    }
}

// ---------------------------------------------------------------------------
// Shared primitives
// ---------------------------------------------------------------------------

fn check_finite(value: f32, context: &'static str) -> Result<(), Ust1Error> {
    if value.is_finite() {
        Ok(())
    } else {
        Err(Ust1Error::NonFiniteF32 { context })
    }
}

fn check_enum(value: u32, valid: fn(u32) -> bool, context: &'static str) -> Result<(), Ust1Error> {
    if valid(value) {
        Ok(())
    } else {
        Err(Ust1Error::InvalidEnum { context, value })
    }
}

fn check_bool_word(value: u32, context: &'static str) -> Result<(), Ust1Error> {
    if value <= 1 {
        Ok(())
    } else {
        Err(Ust1Error::InvalidBool { context, value })
    }
}

fn check_count(
    value: usize,
    min: usize,
    max: usize,
    context: &'static str,
) -> Result<(), Ust1Error> {
    if value > max {
        return Err(Ust1Error::LimitExceeded {
            context,
            value: value as u32,
            limit: max as u32,
        });
    }
    if value < min {
        return Err(Ust1Error::InvalidValue {
            context,
            value: value as u32,
        });
    }
    Ok(())
}

fn check_length(len: &Length, angle: bool, context: &'static str) -> Result<(), Ust1Error> {
    let max_unit = if angle { 4 } else { 9 };
    if len.unit > max_unit {
        return Err(Ust1Error::InvalidEnum {
            context,
            value: len.unit,
        });
    }
    check_finite(len.value, context)?;
    check_finite(len.px_term, context)?;
    if len.unit == 0 && len.value != 0.0 {
        return Err(Ust1Error::InvalidValue {
            context,
            value: len.value.to_bits(),
        });
    }
    if angle {
        if len.px_term != 0.0 {
            return Err(Ust1Error::InvalidValue {
                context,
                value: len.px_term.to_bits(),
            });
        }
    } else if len.unit != 8 && len.px_term != 0.0 {
        return Err(Ust1Error::InvalidValue {
            context,
            value: len.px_term.to_bits(),
        });
    }
    Ok(())
}

fn check_color(color: &Color, context: &'static str) -> Result<(), Ust1Error> {
    for &channel in color {
        check_finite(channel, context)?;
        if !(0.0..=1.0).contains(&channel) {
            return Err(Ust1Error::InvalidValue {
                context,
                value: channel.to_bits(),
            });
        }
    }
    Ok(())
}

/// Validate an `Axis` used as a position (`positionX`/`positionY`,
/// `objectPositionX`/`objectPositionY`): kind `0` unset, `1` keyword, `2`
/// length, `3` edge keyword + length.
fn check_position_axis(axis: &Axis, context: &'static str) -> Result<(), Ust1Error> {
    if axis.kind > 3 {
        return Err(Ust1Error::InvalidValue {
            context,
            value: axis.kind,
        });
    }
    if !is_position_keyword(axis.keyword) {
        return Err(Ust1Error::InvalidEnum {
            context,
            value: axis.keyword,
        });
    }
    if axis.unit > 9 {
        return Err(Ust1Error::InvalidEnum {
            context,
            value: axis.unit,
        });
    }
    check_finite(axis.value, context)?;
    check_finite(axis.px_term, context)?;
    if axis.unit != 8 && axis.px_term != 0.0 {
        return Err(Ust1Error::InvalidValue {
            context,
            value: axis.px_term.to_bits(),
        });
    }
    match axis.kind {
        0 => {
            if axis.keyword != 0 || axis.unit != 0 || axis.value != 0.0 {
                return Err(Ust1Error::InvalidValue { context, value: 0 });
            }
        }
        1 => {
            if axis.keyword == 0 || axis.unit != 0 || axis.value != 0.0 {
                return Err(Ust1Error::InvalidValue { context, value: 1 });
            }
        }
        2 => {
            if axis.keyword != 0 || axis.unit == 0 {
                return Err(Ust1Error::InvalidValue { context, value: 2 });
            }
        }
        3 => {
            if axis.keyword == 0 || axis.unit == 0 {
                return Err(Ust1Error::InvalidValue { context, value: 3 });
            }
        }
        _ => unreachable!(),
    }
    Ok(())
}

/// Validate a clip-shape `radius`/`radiusX`/`radiusY` `Axis` using the ASV2
/// radius kind mapping: `0` unset, `1` length (`keyword == 0`, `unit 1..=9`,
/// non-negative `value` unless `unit == 8` linear), `2` keyword (`keyword
/// 1..=4`, `unit == 0`, `value == 0`). Mirrors `validateRadiusValue` in
/// `src/air-contracts/style-side-tables-validate.mjs`.
fn check_radius_axis(axis: &Axis, context: &'static str) -> Result<(), Ust1Error> {
    if axis.kind > 2 {
        return Err(Ust1Error::InvalidValue {
            context,
            value: axis.kind,
        });
    }
    if !is_clip_radius_keyword(axis.keyword) {
        return Err(Ust1Error::InvalidEnum {
            context,
            value: axis.keyword,
        });
    }
    if axis.unit > 9 {
        return Err(Ust1Error::InvalidEnum {
            context,
            value: axis.unit,
        });
    }
    check_finite(axis.value, context)?;
    check_finite(axis.px_term, context)?;
    if axis.unit != 8 && axis.px_term != 0.0 {
        return Err(Ust1Error::InvalidValue {
            context,
            value: axis.px_term.to_bits(),
        });
    }
    if axis.unit != 8 && axis.value < 0.0 {
        return Err(Ust1Error::InvalidValue {
            context,
            value: axis.value.to_bits(),
        });
    }
    match axis.kind {
        0 => {
            if axis.keyword != 0 || axis.unit != 0 || axis.value != 0.0 {
                return Err(Ust1Error::InvalidValue { context, value: 0 });
            }
        }
        1 => {
            if axis.keyword != 0 || axis.unit == 0 {
                return Err(Ust1Error::InvalidValue { context, value: 1 });
            }
        }
        2 => {
            if axis.keyword == 0 || axis.unit != 0 || axis.value != 0.0 {
                return Err(Ust1Error::InvalidValue { context, value: 2 });
            }
        }
        _ => unreachable!(),
    }
    Ok(())
}

fn check_string_ref(value: u32, ctx: &RefCtx, context: &'static str) -> Result<(), Ust1Error> {
    if value > ctx.strings {
        return Err(Ust1Error::InvalidRef {
            context,
            value,
            limit: ctx.strings,
        });
    }
    Ok(())
}

fn check_required_string_ref(
    value: u32,
    ctx: &RefCtx,
    context: &'static str,
) -> Result<(), Ust1Error> {
    if value == 0 || value > ctx.strings {
        return Err(Ust1Error::InvalidRef {
            context,
            value,
            limit: ctx.strings,
        });
    }
    Ok(())
}

fn check_table_ref(
    value: u32,
    target: TableKind,
    ctx: &RefCtx,
    context: &'static str,
) -> Result<(), Ust1Error> {
    let limit = ctx.counts[target.index()];
    if value > limit {
        return Err(Ust1Error::InvalidRef {
            context,
            value,
            limit,
        });
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Table row validators
// ---------------------------------------------------------------------------

fn validate_gradients(row: &GradientRow) -> Result<(), Ust1Error> {
    check_enum(row.kind, is_gradient_kind, "gradients.kind")?;
    check_length(&row.angle, true, "gradients.angle")?;
    check_length(&row.center_x, false, "gradients.centerX")?;
    check_length(&row.center_y, false, "gradients.centerY")?;
    check_length(&row.end_x, false, "gradients.endX")?;
    check_length(&row.end_y, false, "gradients.endY")?;
    check_enum(row.shape, is_gradient_shape, "gradients.shape")?;
    check_enum(row.size_kind, is_gradient_size, "gradients.sizeKind")?;
    check_length(&row.size_x, false, "gradients.sizeX")?;
    check_length(&row.size_y, false, "gradients.sizeY")?;
    check_count(row.stops.len(), 1, UST1_MAX_CHILDREN, "gradients.stops")?;
    for stop in &row.stops {
        check_length(&stop.offset, false, "gradients.stop.offset")?;
        check_color(&stop.color, "gradients.stop.color")?;
    }
    Ok(())
}

fn validate_shadows(row: &ShadowsRow) -> Result<(), Ust1Error> {
    check_enum(row.target, is_shadow_target, "shadows.target")?;
    check_count(row.layers.len(), 1, UST1_MAX_CHILDREN, "shadows.layers")?;
    for layer in &row.layers {
        check_finite(layer.offset_x, "shadows.offsetX")?;
        check_finite(layer.offset_y, "shadows.offsetY")?;
        check_finite(layer.blur, "shadows.blur")?;
        if layer.blur < 0.0 {
            return Err(Ust1Error::InvalidValue {
                context: "shadows.blur",
                value: layer.blur.to_bits(),
            });
        }
        check_finite(layer.spread, "shadows.spread")?;
        check_color(&layer.color, "shadows.color")?;
    }
    if row.target == 3 {
        if row.box_layers < 1 || row.text_layers < 1 {
            return Err(Ust1Error::InvalidValue {
                context: "shadows.boxLayers/textLayers",
                value: row.box_layers,
            });
        }
        if row.box_layers as u64 + row.text_layers as u64 != row.layers.len() as u64 {
            return Err(Ust1Error::InvalidValue {
                context: "shadows.boxLayers+textLayers",
                value: row.box_layers,
            });
        }
    } else if row.box_layers != 0 || row.text_layers != 0 {
        return Err(Ust1Error::InvalidValue {
            context: "shadows.boxLayers/textLayers",
            value: row.box_layers,
        });
    }
    Ok(())
}

fn validate_transforms(row: &TransformRow) -> Result<(), Ust1Error> {
    for value in row.matrix {
        check_finite(value, "transforms.matrix")?;
    }
    check_length(&row.origin_x, false, "transforms.originX")?;
    check_length(&row.origin_y, false, "transforms.originY")?;
    check_length(&row.origin_z, false, "transforms.originZ")?;
    check_finite(row.translate_percent_x, "transforms.translatePercentX")?;
    check_finite(row.translate_percent_y, "transforms.translatePercentY")?;
    check_finite(
        row.translate_percent_cross_x,
        "transforms.translatePercentCrossX",
    )?;
    check_finite(
        row.translate_percent_cross_y,
        "transforms.translatePercentCrossY",
    )?;
    check_length(&row.perspective, false, "transforms.perspective")?;
    Ok(())
}

fn validate_clip_shapes(row: &ClipShapeRow) -> Result<(), Ust1Error> {
    check_enum(row.kind, is_clip_kind, "clipShapes.kind")?;
    check_enum(row.fill_rule, is_fill_rule, "clipShapes.fillRule")?;
    check_count(row.points.len(), 0, UST1_MAX_CHILDREN, "clipShapes.points")?;
    if row.kind == 1 {
        if row.points.len() < 3 {
            return Err(Ust1Error::InvalidValue {
                context: "clipShapes.points",
                value: row.points.len() as u32,
            });
        }
    } else if !row.points.is_empty() {
        return Err(Ust1Error::InvalidValue {
            context: "clipShapes.points",
            value: row.points.len() as u32,
        });
    }
    for point in &row.points {
        check_length(&point.x, false, "clipShapes.point.x")?;
        check_length(&point.y, false, "clipShapes.point.y")?;
    }
    check_length(&row.inset_top, false, "clipShapes.insetTop")?;
    check_length(&row.inset_right, false, "clipShapes.insetRight")?;
    check_length(&row.inset_bottom, false, "clipShapes.insetBottom")?;
    check_length(&row.inset_left, false, "clipShapes.insetLeft")?;
    for (name, list) in [
        ("clipShapes.roundHorizontal", &row.round_horizontal),
        ("clipShapes.roundVertical", &row.round_vertical),
    ] {
        if !list.is_empty() && list.len() != 4 {
            return Err(Ust1Error::InvalidValue {
                context: name,
                value: list.len() as u32,
            });
        }
        for len in list.iter() {
            check_length(len, false, name)?;
            if len.unit != 8 && len.value < 0.0 {
                return Err(Ust1Error::InvalidValue {
                    context: name,
                    value: len.value.to_bits(),
                });
            }
        }
    }
    check_radius_axis(&row.radius, "clipShapes.radius")?;
    check_radius_axis(&row.radius_x, "clipShapes.radiusX")?;
    check_radius_axis(&row.radius_y, "clipShapes.radiusY")?;
    check_position_axis(&row.position_x, "clipShapes.positionX")?;
    check_position_axis(&row.position_y, "clipShapes.positionY")?;
    check_finite(row.ref_box_x, "clipShapes.refBoxX")?;
    check_finite(row.ref_box_y, "clipShapes.refBoxY")?;
    check_finite(row.ref_box_w, "clipShapes.refBoxW")?;
    check_finite(row.ref_box_h, "clipShapes.refBoxH")?;
    if row.ref_box_w <= 0.0 || row.ref_box_h <= 0.0 {
        return Err(Ust1Error::InvalidValue {
            context: "clipShapes.refBox",
            value: row.ref_box_w.to_bits(),
        });
    }
    Ok(())
}

fn validate_filters(row: &FilterRow, ctx: &RefCtx) -> Result<(), Ust1Error> {
    check_count(row.steps.len(), 1, UST1_MAX_CHILDREN, "filters.steps")?;
    for step in &row.steps {
        check_enum(step.kind, is_filter_kind, "filters.kind")?;
        check_finite(step.value, "filters.value")?;
        check_finite(step.offset_x, "filters.offsetX")?;
        check_finite(step.offset_y, "filters.offsetY")?;
        check_finite(step.blur, "filters.blur")?;
        check_color(&step.color, "filters.color")?;
        check_table_ref(
            step.shadow_ref,
            TableKind::Shadows,
            ctx,
            "filters.shadowRef",
        )?;
        if step.kind == FILTER_KIND_URL {
            check_required_string_ref(step.resource_id, ctx, "filters.resourceId")?;
            if step.shadow_ref != 0 {
                return Err(Ust1Error::InvalidValue {
                    context: "filters.shadowRef",
                    value: step.shadow_ref,
                });
            }
        } else if step.kind == FILTER_KIND_DROP_SHADOW {
            if step.resource_id != 0 {
                return Err(Ust1Error::InvalidValue {
                    context: "filters.resourceId",
                    value: step.resource_id,
                });
            }
            if step.blur < 0.0 {
                return Err(Ust1Error::InvalidValue {
                    context: "filters.blur",
                    value: step.blur.to_bits(),
                });
            }
        } else {
            if step.resource_id != 0 {
                return Err(Ust1Error::InvalidValue {
                    context: "filters.resourceId",
                    value: step.resource_id,
                });
            }
            if step.shadow_ref != 0 {
                return Err(Ust1Error::InvalidValue {
                    context: "filters.shadowRef",
                    value: step.shadow_ref,
                });
            }
            if step.kind == FILTER_KIND_BLUR && step.value < 0.0 {
                return Err(Ust1Error::InvalidValue {
                    context: "filters.value",
                    value: step.value.to_bits(),
                });
            }
            if step.kind != FILTER_KIND_HUE_ROTATE && step.value < 0.0 {
                return Err(Ust1Error::InvalidValue {
                    context: "filters.value",
                    value: step.value.to_bits(),
                });
            }
            if matches!(step.kind, 4 | 5 | 6 | 8) && step.value > 1.0 {
                return Err(Ust1Error::InvalidValue {
                    context: "filters.value",
                    value: step.value.to_bits(),
                });
            }
        }
    }
    Ok(())
}

fn validate_background_layers(row: &BackgroundLayersRow, ctx: &RefCtx) -> Result<(), Ust1Error> {
    check_count(
        row.layers.len(),
        1,
        UST1_MAX_CHILDREN,
        "backgroundLayers.layers",
    )?;
    for layer in &row.layers {
        check_enum(layer.kind, is_bg_layer_kind, "backgroundLayers.kind")?;
        check_color(&layer.color, "backgroundLayers.color")?;
        check_table_ref(
            layer.gradient_ref,
            TableKind::Gradients,
            ctx,
            "backgroundLayers.gradientRef",
        )?;
        check_table_ref(
            layer.image_ref,
            TableKind::Images,
            ctx,
            "backgroundLayers.imageRef",
        )?;
        match layer.kind {
            2 => {
                if layer.gradient_ref == 0 || layer.image_ref != 0 {
                    return Err(Ust1Error::InvalidValue {
                        context: "backgroundLayers.gradientRef",
                        value: layer.gradient_ref,
                    });
                }
            }
            3 => {
                if layer.image_ref == 0 || layer.gradient_ref != 0 {
                    return Err(Ust1Error::InvalidValue {
                        context: "backgroundLayers.imageRef",
                        value: layer.image_ref,
                    });
                }
            }
            _ => {
                if layer.gradient_ref != 0 || layer.image_ref != 0 {
                    return Err(Ust1Error::InvalidValue {
                        context: "backgroundLayers.refs",
                        value: layer.gradient_ref,
                    });
                }
            }
        }
        check_enum(
            layer.size_kind,
            is_bg_size_kind,
            "backgroundLayers.sizeKind",
        )?;
        check_length(&layer.size_x, false, "backgroundLayers.sizeX")?;
        check_length(&layer.size_y, false, "backgroundLayers.sizeY")?;
        if (layer.size_kind == 2 || layer.size_kind == 3)
            && (layer.size_x.unit != 0
                || layer.size_x.value != 0.0
                || layer.size_y.unit != 0
                || layer.size_y.value != 0.0)
        {
            return Err(Ust1Error::InvalidValue {
                context: "backgroundLayers.size",
                value: layer.size_kind,
            });
        }
        check_position_axis(&layer.position_x, "backgroundLayers.positionX")?;
        check_position_axis(&layer.position_y, "backgroundLayers.positionY")?;
        check_enum(layer.repeat_x, is_bg_repeat, "backgroundLayers.repeatX")?;
        check_enum(layer.repeat_y, is_bg_repeat, "backgroundLayers.repeatY")?;
        check_enum(layer.clip, is_bg_clip, "backgroundLayers.clip")?;
        check_enum(layer.origin, is_bg_origin, "backgroundLayers.origin")?;
        check_enum(
            layer.attachment,
            is_bg_attachment,
            "backgroundLayers.attachment",
        )?;
    }
    Ok(())
}

fn validate_grid_line(
    line: &GridLine,
    ctx: &RefCtx,
    context: &'static str,
) -> Result<(), Ust1Error> {
    check_enum(line.kind, is_grid_line_kind, context)?;
    match line.kind {
        GRID_LINE_AUTO => {
            if line.value != 0 || line.name != 0 {
                return Err(Ust1Error::InvalidValue {
                    context,
                    value: line.value,
                });
            }
        }
        GRID_LINE_INTEGER => {
            if line.name != 0 {
                return Err(Ust1Error::InvalidValue {
                    context,
                    value: line.name,
                });
            }
        }
        GRID_LINE_SPAN => {
            if line.name != 0 || (line.value as i32) < 1 {
                return Err(Ust1Error::InvalidValue {
                    context,
                    value: line.value,
                });
            }
        }
        GRID_LINE_NAMED => {
            check_required_string_ref(line.name, ctx, context)?;
        }
        GRID_LINE_SPAN_NAMED => {
            check_required_string_ref(line.name, ctx, context)?;
            if (line.value as i32) < 1 {
                return Err(Ust1Error::InvalidValue {
                    context,
                    value: line.value,
                });
            }
        }
        _ => unreachable!(),
    }
    Ok(())
}

fn validate_track(
    node: &TrackNode,
    ctx: &RefCtx,
    depth: usize,
    context: &'static str,
) -> Result<(), Ust1Error> {
    if depth > UST1_MAX_TRACK_DEPTH {
        return Err(Ust1Error::LimitExceeded {
            context,
            value: depth as u32,
            limit: UST1_MAX_TRACK_DEPTH as u32,
        });
    }
    check_enum(node.kind, is_grid_track_kind, context)?;
    check_enum(node.count_kind, is_grid_repeat_kind, context)?;
    if node.unit > 9 {
        return Err(Ust1Error::InvalidEnum {
            context,
            value: node.unit,
        });
    }
    check_finite(node.value, context)?;
    check_finite(node.px_term, context)?;
    if node.unit != 8 && node.px_term != 0.0 {
        return Err(Ust1Error::InvalidValue {
            context,
            value: node.px_term.to_bits(),
        });
    }
    let kind = node.kind;
    match kind {
        2 => {
            // length
            if node.unit == 0 {
                return Err(Ust1Error::InvalidValue {
                    context,
                    value: node.unit,
                });
            }
            if node.unit != 8 && node.value < 0.0 {
                return Err(Ust1Error::InvalidValue {
                    context,
                    value: node.value.to_bits(),
                });
            }
        }
        3 => {
            // fr
            if node.unit != 0 || node.value < 0.0 {
                return Err(Ust1Error::InvalidValue {
                    context,
                    value: node.unit,
                });
            }
        }
        1 | 4 | 5 | 9 | 6 | 7 => {
            if node.unit != 0 || node.value != 0.0 {
                return Err(Ust1Error::InvalidValue {
                    context,
                    value: node.unit,
                });
            }
        }
        8 => {
            // repeat
            if node.unit != 0 || node.value != 0.0 {
                return Err(Ust1Error::InvalidValue {
                    context,
                    value: node.unit,
                });
            }
            match node.count_kind {
                1 => {
                    if node.count < 1 {
                        return Err(Ust1Error::InvalidValue {
                            context,
                            value: node.count,
                        });
                    }
                }
                2 | 3 => {
                    if node.count != 0 {
                        return Err(Ust1Error::InvalidValue {
                            context,
                            value: node.count,
                        });
                    }
                }
                _ => {
                    return Err(Ust1Error::InvalidValue {
                        context,
                        value: node.count_kind,
                    });
                }
            }
        }
        _ => unreachable!(),
    }
    if kind != 8 && (node.count_kind != 0 || node.count != 0) {
        return Err(Ust1Error::InvalidValue {
            context,
            value: node.count,
        });
    }

    let is_minmax = kind == 6;
    let is_fit = kind == 7;

    if node.fit_value.is_some() != is_fit {
        return Err(Ust1Error::InvalidValue {
            context,
            value: node.fit_value.is_some() as u32,
        });
    }
    if node.min.is_some() != is_minmax || node.max.is_some() != is_minmax {
        return Err(Ust1Error::InvalidValue { context, value: 0 });
    }
    if let Some(child) = &node.fit_value {
        validate_track(child, ctx, depth + 1, context)?;
        if child.kind != 2 {
            return Err(Ust1Error::InvalidValue {
                context,
                value: child.kind,
            });
        }
    }
    if let Some(child) = &node.min {
        validate_track(child, ctx, depth + 1, context)?;
        if child.kind == 3 || matches!(child.kind, 6..=9) {
            return Err(Ust1Error::InvalidValue {
                context,
                value: child.kind,
            });
        }
    }
    if let Some(child) = &node.max {
        validate_track(child, ctx, depth + 1, context)?;
        if matches!(child.kind, 6..=9) {
            return Err(Ust1Error::InvalidValue {
                context,
                value: child.kind,
            });
        }
    }

    if kind == 8 {
        check_count(node.tracks.len(), 1, UST1_MAX_CHILDREN, context)?;
    } else if !node.tracks.is_empty() {
        return Err(Ust1Error::InvalidValue {
            context,
            value: node.tracks.len() as u32,
        });
    }
    for child in &node.tracks {
        validate_track(child, ctx, depth + 1, context)?;
    }
    if kind == 9 {
        check_count(node.name_ids.len(), 1, UST1_MAX_CHILDREN, context)?;
    } else if !node.name_ids.is_empty() {
        return Err(Ust1Error::InvalidValue {
            context,
            value: node.name_ids.len() as u32,
        });
    }
    for id in &node.name_ids {
        check_required_string_ref(*id, ctx, context)?;
    }
    Ok(())
}

fn validate_track_list(
    tracks: &[TrackNode],
    ctx: &RefCtx,
    context: &'static str,
) -> Result<(), Ust1Error> {
    check_count(tracks.len(), 1, UST1_MAX_CHILDREN, context)?;
    for node in tracks {
        validate_track(node, ctx, 1, context)?;
    }
    Ok(())
}

fn validate_grid_tracks(row: &GridTracksRow, ctx: &RefCtx) -> Result<(), Ust1Error> {
    check_enum(row.axis, is_grid_axis, "gridTracks.axis")?;
    if row.axis == 3 {
        validate_track_list(&row.column_tracks, ctx, "gridTracks.columnTracks")?;
        validate_track_list(&row.row_tracks, ctx, "gridTracks.rowTracks")?;
        if row.tracks.len() != row.column_tracks.len() {
            return Err(Ust1Error::InvalidValue {
                context: "gridTracks.tracks",
                value: row.tracks.len() as u32,
            });
        }
        for node in &row.tracks {
            validate_track(node, ctx, 1, "gridTracks.tracks")?;
        }
    } else {
        validate_track_list(&row.tracks, ctx, "gridTracks.tracks")?;
        if !row.column_tracks.is_empty() || !row.row_tracks.is_empty() {
            return Err(Ust1Error::InvalidValue {
                context: "gridTracks.columnTracks",
                value: row.column_tracks.len() as u32,
            });
        }
    }
    if !row.auto_columns.is_empty() {
        validate_track_list(&row.auto_columns, ctx, "gridTracks.autoColumns")?;
    }
    if !row.auto_rows.is_empty() {
        validate_track_list(&row.auto_rows, ctx, "gridTracks.autoRows")?;
    }
    if row.auto_flow & !GRID_AUTO_FLOW_KNOWN != 0 {
        return Err(Ust1Error::InvalidEnum {
            context: "gridTracks.autoFlow",
            value: row.auto_flow,
        });
    }
    if row.auto_flow & GRID_AUTO_FLOW_ROW != 0 && row.auto_flow & GRID_AUTO_FLOW_COLUMN != 0 {
        return Err(Ust1Error::InvalidValue {
            context: "gridTracks.autoFlow",
            value: row.auto_flow,
        });
    }
    validate_grid_line(&row.column_start, ctx, "gridTracks.columnStart")?;
    validate_grid_line(&row.column_end, ctx, "gridTracks.columnEnd")?;
    validate_grid_line(&row.row_start, ctx, "gridTracks.rowStart")?;
    validate_grid_line(&row.row_end, ctx, "gridTracks.rowEnd")?;
    check_string_ref(row.template_areas, ctx, "gridTracks.templateAreas")?;
    check_string_ref(row.area, ctx, "gridTracks.area")?;
    if row.grid_flags & !GRID_FLAGS_KNOWN != 0 {
        return Err(Ust1Error::InvalidEnum {
            context: "gridTracks.flags",
            value: row.grid_flags,
        });
    }
    let template_areas_present = row.grid_flags & GRID_FLAG_TEMPLATE_AREAS_PRESENT != 0;
    let explicit = row.grid_flags & GRID_FLAG_EXPLICIT != 0;
    if !template_areas_present && row.template_areas != 0 {
        return Err(Ust1Error::InvalidValue {
            context: "gridTracks.templateAreas",
            value: row.template_areas,
        });
    }
    let line_set = |line: &GridLine| line.kind != 0 || line.value != 0 || line.name != 0;
    let has_extension_payload = row.auto_flow != 0
        || line_set(&row.column_start)
        || line_set(&row.column_end)
        || line_set(&row.row_start)
        || line_set(&row.row_end)
        || row.template_areas != 0
        || row.area != 0
        || template_areas_present
        || !row.auto_columns.is_empty()
        || !row.auto_rows.is_empty();
    if has_extension_payload && !explicit {
        return Err(Ust1Error::InvalidValue {
            context: "gridTracks.flags",
            value: row.grid_flags,
        });
    }
    Ok(())
}

fn validate_animations(row: &AnimationsRow, ctx: &RefCtx) -> Result<(), Ust1Error> {
    check_count(
        row.entries.len(),
        1,
        UST1_MAX_CHILDREN,
        "animations.entries",
    )?;
    for entry in &row.entries {
        check_enum(
            entry.entry_kind,
            is_animation_entry_kind,
            "animations.entryKind",
        )?;
        check_string_ref(entry.keyframes_ref, ctx, "animations.keyframesRef")?;
        check_string_ref(entry.property_id, ctx, "animations.propertyId")?;
        check_finite(entry.duration, "animations.duration")?;
        if entry.duration < 0.0 {
            return Err(Ust1Error::InvalidValue {
                context: "animations.duration",
                value: entry.duration.to_bits(),
            });
        }
        check_finite(entry.delay, "animations.delay")?;
        check_enum(entry.easing_kind, is_easing_kind, "animations.easingKind")?;
        check_enum(
            entry.easing_keyword,
            is_easing_keyword,
            "animations.easingKeyword",
        )?;
        check_finite(entry.bezier_x1, "animations.bezierX1")?;
        check_finite(entry.bezier_y1, "animations.bezierY1")?;
        check_finite(entry.bezier_x2, "animations.bezierX2")?;
        check_finite(entry.bezier_y2, "animations.bezierY2")?;
        check_enum(
            entry.steps_position,
            is_steps_position,
            "animations.stepsPosition",
        )?;
        check_enum(
            entry.iteration_kind,
            is_iteration_kind,
            "animations.iterationKind",
        )?;
        check_finite(entry.iteration_count, "animations.iterationCount")?;
        check_enum(
            entry.direction,
            is_animation_direction,
            "animations.direction",
        )?;
        check_enum(entry.fill_mode, is_fill_mode, "animations.fillMode")?;
        check_enum(entry.play_state, is_play_state, "animations.playState")?;
        check_count(
            entry.easing_stops.len(),
            0,
            UST1_MAX_CHILDREN,
            "animations.easingStops",
        )?;

        match entry.entry_kind {
            1 => {
                if entry.property_id != 0 {
                    return Err(Ust1Error::InvalidValue {
                        context: "animations.propertyId",
                        value: entry.property_id,
                    });
                }
            }
            2 => {
                if entry.property_id == 0 {
                    return Err(Ust1Error::InvalidRef {
                        context: "animations.propertyId",
                        value: 0,
                        limit: ctx.strings,
                    });
                }
                if entry.keyframes_ref != 0 {
                    return Err(Ust1Error::InvalidValue {
                        context: "animations.keyframesRef",
                        value: entry.keyframes_ref,
                    });
                }
                if entry.iteration_kind != 0 || entry.iteration_count != 0.0 {
                    return Err(Ust1Error::InvalidValue {
                        context: "animations.iteration",
                        value: entry.iteration_kind,
                    });
                }
            }
            _ => unreachable!(),
        }

        match entry.easing_kind {
            1 => {
                if entry.easing_keyword == 0 {
                    return Err(Ust1Error::InvalidEnum {
                        context: "animations.easingKeyword",
                        value: 0,
                    });
                }
            }
            2 => {
                if entry.easing_keyword != 0
                    || !(0.0..=1.0).contains(&entry.bezier_x1)
                    || !(0.0..=1.0).contains(&entry.bezier_x2)
                {
                    return Err(Ust1Error::InvalidValue {
                        context: "animations.bezier",
                        value: entry.bezier_x1.to_bits(),
                    });
                }
            }
            3 => {
                if entry.easing_keyword != 0
                    || entry.steps_count < 1
                    || (entry.steps_position == 3 && entry.steps_count < 2)
                {
                    return Err(Ust1Error::InvalidValue {
                        context: "animations.stepsCount",
                        value: entry.steps_count,
                    });
                }
            }
            4 => {
                if entry.easing_keyword != 0 {
                    return Err(Ust1Error::InvalidValue {
                        context: "animations.easingKeyword",
                        value: entry.easing_keyword,
                    });
                }
            }
            _ => {
                if entry.easing_keyword != 0 || entry.steps_count != 0 || entry.steps_position != 0
                {
                    return Err(Ust1Error::InvalidValue {
                        context: "animations.easing",
                        value: entry.easing_kind,
                    });
                }
            }
        }
        if entry.easing_kind != 2
            && (entry.bezier_x1 != 0.0
                || entry.bezier_y1 != 0.0
                || entry.bezier_x2 != 0.0
                || entry.bezier_y2 != 0.0)
        {
            return Err(Ust1Error::InvalidValue {
                context: "animations.bezier",
                value: entry.bezier_x1.to_bits(),
            });
        }
        if entry.easing_kind != 3 && (entry.steps_count != 0 || entry.steps_position != 0) {
            return Err(Ust1Error::InvalidValue {
                context: "animations.steps",
                value: entry.steps_count,
            });
        }

        match entry.iteration_kind {
            1 => {
                if entry.iteration_count <= 0.0 {
                    return Err(Ust1Error::InvalidValue {
                        context: "animations.iterationCount",
                        value: entry.iteration_count.to_bits(),
                    });
                }
            }
            _ => {
                if entry.iteration_count != 0.0 {
                    return Err(Ust1Error::InvalidValue {
                        context: "animations.iterationCount",
                        value: entry.iteration_count.to_bits(),
                    });
                }
            }
        }

        if entry.easing_kind == 4 {
            if entry.easing_stops.len() < 4 || entry.easing_stops.len() % 2 != 0 {
                return Err(Ust1Error::InvalidValue {
                    context: "animations.easingStops",
                    value: entry.easing_stops.len() as u32,
                });
            }
        } else if !entry.easing_stops.is_empty() {
            return Err(Ust1Error::InvalidValue {
                context: "animations.easingStops",
                value: entry.easing_stops.len() as u32,
            });
        }
        let mut previous_offset: Option<f32> = None;
        for (i, value) in entry.easing_stops.iter().enumerate() {
            check_finite(*value, "animations.easingStops")?;
            if i % 2 == 0 {
                if !(0.0..=1.0).contains(value) {
                    return Err(Ust1Error::InvalidValue {
                        context: "animations.easingStops",
                        value: value.to_bits(),
                    });
                }
                if let Some(prev) = previous_offset {
                    if *value < prev {
                        return Err(Ust1Error::InvalidValue {
                            context: "animations.easingStops",
                            value: value.to_bits(),
                        });
                    }
                }
                previous_offset = Some(*value);
            }
        }
    }
    Ok(())
}

fn validate_text_extras(row: &TextExtrasRow, ctx: &RefCtx) -> Result<(), Ust1Error> {
    check_finite(row.text_stroke_width, "textExtras.textStrokeWidth")?;
    if row.text_stroke_width < 0.0 {
        return Err(Ust1Error::InvalidValue {
            context: "textExtras.textStrokeWidth",
            value: row.text_stroke_width.to_bits(),
        });
    }
    check_color(&row.text_stroke_color, "textExtras.textStrokeColor")?;
    check_color(&row.text_fill_color, "textExtras.textFillColor")?;
    let mask = row.font_variant_numeric_mask;
    if mask & !FONT_VARIANT_NUMERIC_KNOWN != 0 {
        return Err(Ust1Error::InvalidEnum {
            context: "textExtras.fontVariantNumericMask",
            value: mask,
        });
    }
    if mask & FONT_VARIANT_NORMAL != 0 && mask != FONT_VARIANT_NORMAL {
        return Err(Ust1Error::InvalidValue {
            context: "textExtras.fontVariantNumericMask",
            value: mask,
        });
    }
    if mask & FONT_VARIANT_LINING != 0 && mask & FONT_VARIANT_OLDSTYLE != 0 {
        return Err(Ust1Error::InvalidValue {
            context: "textExtras.fontVariantNumericMask",
            value: mask,
        });
    }
    if mask & FONT_VARIANT_PROPORTIONAL != 0 && mask & FONT_VARIANT_TABULAR != 0 {
        return Err(Ust1Error::InvalidValue {
            context: "textExtras.fontVariantNumericMask",
            value: mask,
        });
    }
    if mask & FONT_VARIANT_DIAGONAL_FRACTIONS != 0 && mask & FONT_VARIANT_STACKED_FRACTIONS != 0 {
        return Err(Ust1Error::InvalidValue {
            context: "textExtras.fontVariantNumericMask",
            value: mask,
        });
    }
    check_string_ref(row.font_family_id, ctx, "textExtras.fontFamilyId")?;
    check_enum(row.font_style, is_font_style, "textExtras.fontStyle")?;
    check_enum(row.white_space, is_white_space, "textExtras.whiteSpace")?;
    check_enum(row.word_break, is_word_break, "textExtras.wordBreak")?;
    check_enum(
        row.overflow_wrap,
        is_overflow_wrap,
        "textExtras.overflowWrap",
    )?;
    check_enum(
        row.flex_basis_kind,
        is_flex_basis_kind,
        "textExtras.flexBasisKind",
    )?;
    check_finite(row.flex_basis_value, "textExtras.flexBasisValue")?;
    check_finite(row.flex_basis_px_term, "textExtras.flexBasisPxTerm")?;
    if row.flex_basis_kind != 0 && row.flex_basis_kind != 3 && row.flex_basis_px_term != 0.0 {
        return Err(Ust1Error::InvalidValue {
            context: "textExtras.flexBasisPxTerm",
            value: row.flex_basis_px_term.to_bits(),
        });
    }
    Ok(())
}

fn validate_table_styles(row: &TableStylesRow) -> Result<(), Ust1Error> {
    check_enum(row.table_layout, is_table_layout, "tableStyles.tableLayout")?;
    check_enum(
        row.border_collapse,
        is_border_collapse,
        "tableStyles.borderCollapse",
    )?;
    check_length(&row.border_spacing_x, false, "tableStyles.borderSpacingX")?;
    check_length(&row.border_spacing_y, false, "tableStyles.borderSpacingY")?;
    if row.border_spacing_count > 2 {
        return Err(Ust1Error::InvalidValue {
            context: "tableStyles.borderSpacingCount",
            value: row.border_spacing_count,
        });
    }
    check_enum(row.caption_side, is_caption_side, "tableStyles.captionSide")?;
    check_enum(row.empty_cells, is_empty_cells, "tableStyles.emptyCells")?;
    for spacing in [&row.border_spacing_x, &row.border_spacing_y] {
        if spacing.unit == 2 || spacing.unit == 8 {
            return Err(Ust1Error::InvalidEnum {
                context: "tableStyles.borderSpacing",
                value: spacing.unit,
            });
        }
    }
    if row.border_spacing_count == 0 {
        for spacing in [&row.border_spacing_x, &row.border_spacing_y] {
            if spacing.unit != 0 || spacing.value != 0.0 {
                return Err(Ust1Error::InvalidValue {
                    context: "tableStyles.borderSpacing",
                    value: spacing.unit,
                });
            }
        }
    } else {
        for spacing in [&row.border_spacing_x, &row.border_spacing_y] {
            if spacing.value < 0.0 {
                return Err(Ust1Error::InvalidValue {
                    context: "tableStyles.borderSpacing",
                    value: spacing.value.to_bits(),
                });
            }
        }
        if row.border_spacing_count == 1
            && (row.border_spacing_y.unit != 0 || row.border_spacing_y.value != 0.0)
        {
            return Err(Ust1Error::InvalidValue {
                context: "tableStyles.borderSpacingY",
                value: row.border_spacing_y.unit,
            });
        }
    }
    Ok(())
}

fn validate_images(row: &ImagesRow, ctx: &RefCtx) -> Result<(), Ust1Error> {
    check_string_ref(row.resource_id, ctx, "images.resourceId")?;
    check_finite(row.intrinsic_width, "images.intrinsicWidth")?;
    check_finite(row.intrinsic_height, "images.intrinsicHeight")?;
    if row.intrinsic_width < 0.0 || row.intrinsic_height < 0.0 {
        return Err(Ust1Error::InvalidValue {
            context: "images.intrinsic",
            value: row.intrinsic_width.to_bits(),
        });
    }
    check_enum(row.object_fit, is_object_fit, "images.objectFit")?;
    check_position_axis(&row.object_position_x, "images.objectPositionX")?;
    check_position_axis(&row.object_position_y, "images.objectPositionY")?;
    Ok(())
}

// Keep the bool-word helper referenced for tests/row decoding invariants.
#[allow(dead_code)]
fn _bool_word_invariant(value: u32) -> Result<(), Ust1Error> {
    check_bool_word(value, "bool")
}
