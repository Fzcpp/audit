//! Row wire codec: canonical field order encode/decode for all 12 tables.

use crate::constants::*;
use crate::error::Ust1Error;
use crate::types::*;

// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------

fn push_f32(out: &mut Vec<u32>, value: f32, context: &'static str) -> Result<(), Ust1Error> {
    if !value.is_finite() {
        return Err(Ust1Error::NonFiniteF32 { context });
    }
    let normalized = if value == 0.0 { 0.0 } else { value };
    out.push(normalized.to_bits());
    Ok(())
}

fn push_length(out: &mut Vec<u32>, len: &Length, context: &'static str) -> Result<(), Ust1Error> {
    out.push(len.unit);
    push_f32(out, len.value, context)?;
    push_f32(out, len.px_term, context)?;
    Ok(())
}

fn push_color(out: &mut Vec<u32>, color: &Color, context: &'static str) -> Result<(), Ust1Error> {
    for channel in color {
        push_f32(out, *channel, context)?;
    }
    Ok(())
}

fn push_axis(out: &mut Vec<u32>, axis: &Axis, context: &'static str) -> Result<(), Ust1Error> {
    out.push(axis.kind);
    out.push(axis.keyword);
    out.push(axis.unit);
    push_f32(out, axis.value, context)?;
    push_f32(out, axis.px_term, context)?;
    Ok(())
}

fn push_line(out: &mut Vec<u32>, line: &GridLine) {
    out.push(line.kind);
    out.push(line.value);
    out.push(line.name);
}

fn push_track(
    out: &mut Vec<u32>,
    track: &TrackNode,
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
    out.push(track.kind);
    out.push(track.unit);
    push_f32(out, track.value, context)?;
    push_f32(out, track.px_term, context)?;
    out.push(track.count_kind);
    out.push(track.count);
    for child in [&track.min, &track.max, &track.fit_value] {
        match child {
            Some(node) => {
                out.push(1);
                push_track(out, node, depth + 1, context)?;
            }
            None => out.push(0),
        }
    }
    out.push(track.tracks.len() as u32);
    for child in &track.tracks {
        push_track(out, child, depth + 1, context)?;
    }
    out.push(track.name_ids.len() as u32);
    out.extend_from_slice(&track.name_ids);
    Ok(())
}

fn push_track_list(
    out: &mut Vec<u32>,
    tracks: &[TrackNode],
    context: &'static str,
) -> Result<(), Ust1Error> {
    out.push(tracks.len() as u32);
    for track in tracks {
        push_track(out, track, 1, context)?;
    }
    Ok(())
}

/// Canonical field mask for a `gridTracks` table: base canonical mask `0x07`
/// plus bit3 `autoColumns` / bit4 `autoRows` when at least one row carries a
/// non-empty list.
pub fn grid_tracks_field_mask(rows: &[GridTracksRow]) -> u32 {
    let mut mask = GRID_CANONICAL_FIELD_MASK;
    if rows.iter().any(|row| !row.auto_columns.is_empty()) {
        mask |= GRID_EXT_AUTO_COLUMNS;
    }
    if rows.iter().any(|row| !row.auto_rows.is_empty()) {
        mask |= GRID_EXT_AUTO_ROWS;
    }
    mask
}

/// Canonical field mask for a `textExtras` table: base canonical mask `0x01`
/// plus bit1 `borderColors` when at least one row carries a non-zero side
/// color.
pub fn text_extras_field_mask(rows: &[TextExtrasRow]) -> u32 {
    let mut mask = TEXT_EXTRAS_CANONICAL_FIELD_MASK;
    if rows.iter().any(|row| {
        row.border_colors
            .iter()
            .any(|color| color.iter().any(|&channel| channel != 0.0))
    }) {
        mask |= TEXT_EXTRAS_EXT_BORDER_COLORS;
    }
    mask
}

/// Encode one table row in canonical field order using the given field mask
/// for optional extension fields. The canonical encoder passes
/// [`canonical_field_mask`] (all extension fields present), except for
/// `gridTracks` where it passes [`grid_tracks_field_mask`].
pub fn encode_row_words(
    kind: TableKind,
    row: &SideRowRef<'_>,
    field_mask_lo: u32,
) -> Result<Vec<u32>, Ust1Error> {
    let mut out = Vec::new();
    match (kind, row) {
        (TableKind::Gradients, SideRowRef::Gradient(r)) => {
            out.push(r.kind);
            push_length(&mut out, &r.angle, "gradients.angle")?;
            push_length(&mut out, &r.center_x, "gradients.centerX")?;
            push_length(&mut out, &r.center_y, "gradients.centerY")?;
            push_length(&mut out, &r.end_x, "gradients.endX")?;
            push_length(&mut out, &r.end_y, "gradients.endY")?;
            out.push(r.shape);
            out.push(r.size_kind);
            push_length(&mut out, &r.size_x, "gradients.sizeX")?;
            push_length(&mut out, &r.size_y, "gradients.sizeY")?;
            out.push(r.stops.len() as u32);
            for stop in &r.stops {
                push_length(&mut out, &stop.offset, "gradients.stop.offset")?;
                push_color(&mut out, &stop.color, "gradients.stop.color")?;
            }
        }
        (TableKind::Shadows, SideRowRef::Shadows(r)) => {
            out.push(r.target);
            out.push(r.box_layers);
            out.push(r.text_layers);
            out.push(r.layers.len() as u32);
            for layer in &r.layers {
                push_f32(&mut out, layer.offset_x, "shadows.offsetX")?;
                push_f32(&mut out, layer.offset_y, "shadows.offsetY")?;
                push_f32(&mut out, layer.blur, "shadows.blur")?;
                push_f32(&mut out, layer.spread, "shadows.spread")?;
                push_color(&mut out, &layer.color, "shadows.color")?;
                out.push(if layer.inset { 1 } else { 0 });
            }
        }
        (TableKind::Transforms, SideRowRef::Transform(r)) => {
            for value in r.matrix {
                push_f32(&mut out, value, "transforms.matrix")?;
            }
            push_length(&mut out, &r.origin_x, "transforms.originX")?;
            push_length(&mut out, &r.origin_y, "transforms.originY")?;
            push_length(&mut out, &r.origin_z, "transforms.originZ")?;
            push_f32(
                &mut out,
                r.translate_percent_x,
                "transforms.translatePercentX",
            )?;
            push_f32(
                &mut out,
                r.translate_percent_y,
                "transforms.translatePercentY",
            )?;
            push_f32(
                &mut out,
                r.translate_percent_cross_x,
                "transforms.translatePercentCrossX",
            )?;
            push_f32(
                &mut out,
                r.translate_percent_cross_y,
                "transforms.translatePercentCrossY",
            )?;
            push_length(&mut out, &r.perspective, "transforms.perspective")?;
        }
        (TableKind::ClipShapes, SideRowRef::ClipShape(r)) => {
            out.push(r.kind);
            out.push(r.fill_rule);
            out.push(r.points.len() as u32);
            for point in &r.points {
                push_length(&mut out, &point.x, "clipShapes.point.x")?;
                push_length(&mut out, &point.y, "clipShapes.point.y")?;
            }
            push_length(&mut out, &r.inset_top, "clipShapes.insetTop")?;
            push_length(&mut out, &r.inset_right, "clipShapes.insetRight")?;
            push_length(&mut out, &r.inset_bottom, "clipShapes.insetBottom")?;
            push_length(&mut out, &r.inset_left, "clipShapes.insetLeft")?;
            out.push(r.round_horizontal.len() as u32);
            for len in &r.round_horizontal {
                push_length(&mut out, len, "clipShapes.roundHorizontal")?;
            }
            out.push(r.round_vertical.len() as u32);
            for len in &r.round_vertical {
                push_length(&mut out, len, "clipShapes.roundVertical")?;
            }
            push_axis(&mut out, &r.radius, "clipShapes.radius")?;
            push_axis(&mut out, &r.radius_x, "clipShapes.radiusX")?;
            push_axis(&mut out, &r.radius_y, "clipShapes.radiusY")?;
            push_axis(&mut out, &r.position_x, "clipShapes.positionX")?;
            push_axis(&mut out, &r.position_y, "clipShapes.positionY")?;
            push_f32(&mut out, r.ref_box_x, "clipShapes.refBoxX")?;
            push_f32(&mut out, r.ref_box_y, "clipShapes.refBoxY")?;
            push_f32(&mut out, r.ref_box_w, "clipShapes.refBoxW")?;
            push_f32(&mut out, r.ref_box_h, "clipShapes.refBoxH")?;
        }
        (TableKind::Filters, SideRowRef::Filter(r))
        | (TableKind::BackdropFilters, SideRowRef::Filter(r)) => {
            out.push(r.steps.len() as u32);
            for step in &r.steps {
                out.push(step.kind);
                push_f32(&mut out, step.value, "filters.value")?;
                out.push(step.resource_id);
                out.push(step.shadow_ref);
                push_f32(&mut out, step.offset_x, "filters.offsetX")?;
                push_f32(&mut out, step.offset_y, "filters.offsetY")?;
                push_f32(&mut out, step.blur, "filters.blur")?;
                push_color(&mut out, &step.color, "filters.color")?;
            }
        }
        (TableKind::BackgroundLayers, SideRowRef::BackgroundLayers(r)) => {
            out.push(r.layers.len() as u32);
            for layer in &r.layers {
                out.push(layer.kind);
                push_color(&mut out, &layer.color, "backgroundLayers.color")?;
                out.push(layer.gradient_ref);
                out.push(layer.image_ref);
                out.push(layer.size_kind);
                push_length(&mut out, &layer.size_x, "backgroundLayers.sizeX")?;
                push_length(&mut out, &layer.size_y, "backgroundLayers.sizeY")?;
                push_axis(&mut out, &layer.position_x, "backgroundLayers.positionX")?;
                push_axis(&mut out, &layer.position_y, "backgroundLayers.positionY")?;
                out.push(layer.repeat_x);
                out.push(layer.repeat_y);
                out.push(layer.clip);
                out.push(layer.origin);
                out.push(layer.attachment);
            }
        }
        (TableKind::GridTracks, SideRowRef::GridTracks(r)) => {
            out.push(r.axis);
            push_track_list(&mut out, &r.tracks, "gridTracks.tracks")?;
            push_track_list(&mut out, &r.column_tracks, "gridTracks.columnTracks")?;
            push_track_list(&mut out, &r.row_tracks, "gridTracks.rowTracks")?;
            if field_mask_lo & GRID_EXT_AUTO_FLOW != 0 {
                out.push(r.auto_flow);
            }
            if field_mask_lo & GRID_EXT_PLACEMENT != 0 {
                push_line(&mut out, &r.column_start);
                push_line(&mut out, &r.column_end);
                push_line(&mut out, &r.row_start);
                push_line(&mut out, &r.row_end);
            }
            if field_mask_lo & GRID_EXT_FLAGS != 0 {
                out.push(r.grid_flags);
            }
            if field_mask_lo & GRID_EXT_AUTO_COLUMNS != 0 {
                push_track_list(&mut out, &r.auto_columns, "gridTracks.autoColumns")?;
            }
            if field_mask_lo & GRID_EXT_AUTO_ROWS != 0 {
                push_track_list(&mut out, &r.auto_rows, "gridTracks.autoRows")?;
            }
        }
        (TableKind::Animations, SideRowRef::Animations(r)) => {
            out.push(r.entries.len() as u32);
            for entry in &r.entries {
                out.push(entry.entry_kind);
                out.push(entry.keyframes_ref);
                out.push(entry.property_id);
                push_f32(&mut out, entry.duration, "animations.duration")?;
                push_f32(&mut out, entry.delay, "animations.delay")?;
                out.push(entry.easing_kind);
                out.push(entry.easing_keyword);
                push_f32(&mut out, entry.bezier_x1, "animations.bezierX1")?;
                push_f32(&mut out, entry.bezier_y1, "animations.bezierY1")?;
                push_f32(&mut out, entry.bezier_x2, "animations.bezierX2")?;
                push_f32(&mut out, entry.bezier_y2, "animations.bezierY2")?;
                out.push(entry.steps_count);
                out.push(entry.steps_position);
                out.push(entry.iteration_kind);
                push_f32(&mut out, entry.iteration_count, "animations.iterationCount")?;
                out.push(entry.direction);
                out.push(entry.fill_mode);
                out.push(entry.play_state);
                out.push(entry.easing_stops.len() as u32);
                for stop in &entry.easing_stops {
                    push_f32(&mut out, *stop, "animations.easingStops")?;
                }
            }
        }
        (TableKind::TextExtras, SideRowRef::TextExtras(r)) => {
            out.push(if r.has_text_stroke { 1 } else { 0 });
            push_f32(&mut out, r.text_stroke_width, "textExtras.textStrokeWidth")?;
            push_color(&mut out, &r.text_stroke_color, "textExtras.textStrokeColor")?;
            out.push(if r.has_text_fill_color { 1 } else { 0 });
            push_color(&mut out, &r.text_fill_color, "textExtras.textFillColor")?;
            out.push(r.font_variant_numeric_mask);
            out.push(r.font_family_id);
            out.push(r.font_style);
            out.push(r.white_space);
            out.push(r.word_break);
            out.push(r.overflow_wrap);
            out.push(r.flex_basis_kind);
            push_f32(&mut out, r.flex_basis_value, "textExtras.flexBasisValue")?;
            push_f32(&mut out, r.flex_basis_px_term, "textExtras.flexBasisPxTerm")?;
            if field_mask_lo & TEXT_EXTRAS_EXT_FONT_CHAIN_ID != 0 {
                out.push(r.font_chain_id);
            }
            if field_mask_lo & TEXT_EXTRAS_EXT_BORDER_COLORS != 0 {
                for side in &r.border_colors {
                    push_color(&mut out, side, "textExtras.borderColors")?;
                }
            }
        }
        (TableKind::TableStyles, SideRowRef::TableStyles(r)) => {
            out.push(r.table_layout);
            out.push(r.border_collapse);
            push_length(&mut out, &r.border_spacing_x, "tableStyles.borderSpacingX")?;
            push_length(&mut out, &r.border_spacing_y, "tableStyles.borderSpacingY")?;
            out.push(r.border_spacing_count);
            out.push(r.caption_side);
            out.push(r.empty_cells);
        }
        (TableKind::Images, SideRowRef::Images(r)) => {
            out.push(r.resource_id);
            push_f32(&mut out, r.intrinsic_width, "images.intrinsicWidth")?;
            push_f32(&mut out, r.intrinsic_height, "images.intrinsicHeight")?;
            out.push(r.object_fit);
            push_axis(&mut out, &r.object_position_x, "images.objectPositionX")?;
            push_axis(&mut out, &r.object_position_y, "images.objectPositionY")?;
        }
        _ => {
            return Err(Ust1Error::InvalidValue {
                context: "row kind mismatch",
                value: kind.as_u32(),
            })
        }
    }
    Ok(out)
}

/// Compare two canonical row word sequences as little-endian byte strings.
pub(crate) fn compare_words_le_bytes(a: &[u32], b: &[u32]) -> std::cmp::Ordering {
    let common = a.len().min(b.len());
    for i in 0..common {
        if a[i] != b[i] {
            return a[i].to_le_bytes().cmp(&b[i].to_le_bytes());
        }
    }
    a.len().cmp(&b.len())
}

/// Visit every row of one table kind with its 0-based row index.
pub fn visit_kind_rows(
    tables: &SideTables,
    kind: TableKind,
    mut visit: impl FnMut(usize, SideRowRef<'_>) -> Result<(), Ust1Error>,
) -> Result<(), Ust1Error> {
    match kind {
        TableKind::Gradients => {
            for (i, row) in tables.gradients.iter().enumerate() {
                visit(i, SideRowRef::Gradient(row))?;
            }
        }
        TableKind::Shadows => {
            for (i, row) in tables.shadows.iter().enumerate() {
                visit(i, SideRowRef::Shadows(row))?;
            }
        }
        TableKind::Transforms => {
            for (i, row) in tables.transforms.iter().enumerate() {
                visit(i, SideRowRef::Transform(row))?;
            }
        }
        TableKind::ClipShapes => {
            for (i, row) in tables.clip_shapes.iter().enumerate() {
                visit(i, SideRowRef::ClipShape(row))?;
            }
        }
        TableKind::Filters => {
            for (i, row) in tables.filters.iter().enumerate() {
                visit(i, SideRowRef::Filter(row))?;
            }
        }
        TableKind::BackdropFilters => {
            for (i, row) in tables.backdrop_filters.iter().enumerate() {
                visit(i, SideRowRef::Filter(row))?;
            }
        }
        TableKind::BackgroundLayers => {
            for (i, row) in tables.background_layers.iter().enumerate() {
                visit(i, SideRowRef::BackgroundLayers(row))?;
            }
        }
        TableKind::GridTracks => {
            for (i, row) in tables.grid_tracks.iter().enumerate() {
                visit(i, SideRowRef::GridTracks(row))?;
            }
        }
        TableKind::Animations => {
            for (i, row) in tables.animations.iter().enumerate() {
                visit(i, SideRowRef::Animations(row))?;
            }
        }
        TableKind::TextExtras => {
            for (i, row) in tables.text_extras.iter().enumerate() {
                visit(i, SideRowRef::TextExtras(row))?;
            }
        }
        TableKind::TableStyles => {
            for (i, row) in tables.table_styles.iter().enumerate() {
                visit(i, SideRowRef::TableStyles(row))?;
            }
        }
        TableKind::Images => {
            for (i, row) in tables.images.iter().enumerate() {
                visit(i, SideRowRef::Images(row))?;
            }
        }
    }
    Ok(())
}

/// Borrowed row reference used by [`encode_row_words`].
#[derive(Debug, Clone, Copy)]
pub enum SideRowRef<'a> {
    Gradient(&'a GradientRow),
    Shadows(&'a ShadowsRow),
    Transform(&'a TransformRow),
    ClipShape(&'a ClipShapeRow),
    Filter(&'a FilterRow),
    BackgroundLayers(&'a BackgroundLayersRow),
    GridTracks(&'a GridTracksRow),
    Animations(&'a AnimationsRow),
    TextExtras(&'a TextExtrasRow),
    TableStyles(&'a TableStylesRow),
    Images(&'a ImagesRow),
}

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

pub(crate) struct WordReader<'a> {
    words: &'a [u32],
    cursor: usize,
    end: usize,
    canonical: bool,
}

impl<'a> WordReader<'a> {
    pub(crate) fn new(words: &'a [u32], start: usize, end: usize, canonical: bool) -> Self {
        Self {
            words,
            cursor: start,
            end,
            canonical,
        }
    }

    pub(crate) fn cursor(&self) -> usize {
        self.cursor
    }

    pub(crate) fn remaining(&self) -> usize {
        self.end - self.cursor
    }

    fn u32(&mut self, context: &'static str) -> Result<u32, Ust1Error> {
        if self.cursor >= self.end {
            return Err(Ust1Error::Truncated { context });
        }
        let value = self.words[self.cursor];
        self.cursor += 1;
        Ok(value)
    }

    fn f32(&mut self, context: &'static str) -> Result<f32, Ust1Error> {
        let bits = self.u32(context)?;
        let value = f32::from_bits(bits);
        if !value.is_finite() {
            return Err(Ust1Error::NonFiniteF32 { context });
        }
        if self.canonical && bits == 0x8000_0000 {
            return Err(Ust1Error::NonCanonicalNegativeZero { context });
        }
        Ok(if value == 0.0 { 0.0 } else { value })
    }

    fn bool(&mut self, context: &'static str) -> Result<bool, Ust1Error> {
        match self.u32(context)? {
            0 => Ok(false),
            1 => Ok(true),
            value => Err(Ust1Error::InvalidBool { context, value }),
        }
    }

    fn count(&mut self, max: usize, context: &'static str) -> Result<usize, Ust1Error> {
        let value = self.u32(context)?;
        let limit = max as u32;
        if value > limit {
            return Err(Ust1Error::LimitExceeded {
                context,
                value,
                limit,
            });
        }
        if value as usize > self.remaining() {
            return Err(Ust1Error::Truncated { context });
        }
        Ok(value as usize)
    }

    fn length(&mut self, context: &'static str) -> Result<Length, Ust1Error> {
        let unit = self.u32(context)?;
        let value = self.f32(context)?;
        let px_term = self.f32(context)?;
        Ok(Length {
            unit,
            value,
            px_term,
        })
    }

    fn color(&mut self, context: &'static str) -> Result<Color, Ust1Error> {
        Ok([
            self.f32(context)?,
            self.f32(context)?,
            self.f32(context)?,
            self.f32(context)?,
        ])
    }

    fn axis(&mut self, context: &'static str) -> Result<Axis, Ust1Error> {
        let kind = self.u32(context)?;
        let keyword = self.u32(context)?;
        let unit = self.u32(context)?;
        let value = self.f32(context)?;
        let px_term = self.f32(context)?;
        Ok(Axis {
            kind,
            keyword,
            unit,
            value,
            px_term,
        })
    }

    fn line(&mut self, context: &'static str) -> Result<GridLine, Ust1Error> {
        Ok(GridLine {
            kind: self.u32(context)?,
            value: self.u32(context)?,
            name: self.u32(context)?,
        })
    }

    fn track(&mut self, depth: usize, context: &'static str) -> Result<TrackNode, Ust1Error> {
        if depth > UST1_MAX_TRACK_DEPTH {
            return Err(Ust1Error::LimitExceeded {
                context,
                value: depth as u32,
                limit: UST1_MAX_TRACK_DEPTH as u32,
            });
        }
        let kind = self.u32(context)?;
        let unit = self.u32(context)?;
        let value = self.f32(context)?;
        let px_term = self.f32(context)?;
        let count_kind = self.u32(context)?;
        let count = self.u32(context)?;
        let min = self.optional_track(depth + 1, context)?;
        let max = self.optional_track(depth + 1, context)?;
        let fit_value = self.optional_track(depth + 1, context)?;
        let track_count = self.count(UST1_MAX_CHILDREN, context)?;
        let mut tracks = Vec::new();
        for _ in 0..track_count {
            tracks.push(self.track(depth + 1, context)?);
        }
        let name_count = self.count(UST1_MAX_CHILDREN, context)?;
        let mut name_ids = Vec::new();
        for _ in 0..name_count {
            name_ids.push(self.u32(context)?);
        }
        Ok(TrackNode {
            kind,
            unit,
            value,
            px_term,
            count_kind,
            count,
            min,
            max,
            fit_value,
            tracks,
            name_ids,
        })
    }

    fn optional_track(
        &mut self,
        depth: usize,
        context: &'static str,
    ) -> Result<Option<Box<TrackNode>>, Ust1Error> {
        match self.u32(context)? {
            0 => Ok(None),
            1 => Ok(Some(Box::new(self.track(depth, context)?))),
            value => Err(Ust1Error::InvalidBool { context, value }),
        }
    }

    fn track_list(&mut self, context: &'static str) -> Result<Vec<TrackNode>, Ust1Error> {
        let count = self.count(UST1_MAX_CHILDREN, context)?;
        let mut tracks = Vec::new();
        for _ in 0..count {
            tracks.push(self.track(1, context)?);
        }
        Ok(tracks)
    }
}

pub(crate) fn decode_gradients_row(r: &mut WordReader<'_>) -> Result<GradientRow, Ust1Error> {
    let kind = r.u32("gradients.kind")?;
    let angle = r.length("gradients.angle")?;
    let center_x = r.length("gradients.centerX")?;
    let center_y = r.length("gradients.centerY")?;
    let end_x = r.length("gradients.endX")?;
    let end_y = r.length("gradients.endY")?;
    let shape = r.u32("gradients.shape")?;
    let size_kind = r.u32("gradients.sizeKind")?;
    let size_x = r.length("gradients.sizeX")?;
    let size_y = r.length("gradients.sizeY")?;
    let stop_count = r.count(UST1_MAX_CHILDREN, "gradients.stops")?;
    let mut stops = Vec::new();
    for _ in 0..stop_count {
        stops.push(GradientStop {
            offset: r.length("gradients.stop.offset")?,
            color: r.color("gradients.stop.color")?,
        });
    }
    Ok(GradientRow {
        kind,
        angle,
        center_x,
        center_y,
        end_x,
        end_y,
        shape,
        size_kind,
        size_x,
        size_y,
        stops,
    })
}

pub(crate) fn decode_shadows_row(r: &mut WordReader<'_>) -> Result<ShadowsRow, Ust1Error> {
    let target = r.u32("shadows.target")?;
    let box_layers = r.u32("shadows.boxLayers")?;
    let text_layers = r.u32("shadows.textLayers")?;
    let layer_count = r.count(UST1_MAX_CHILDREN, "shadows.layers")?;
    let mut layers = Vec::new();
    for _ in 0..layer_count {
        layers.push(ShadowLayer {
            offset_x: r.f32("shadows.offsetX")?,
            offset_y: r.f32("shadows.offsetY")?,
            blur: r.f32("shadows.blur")?,
            spread: r.f32("shadows.spread")?,
            color: r.color("shadows.color")?,
            inset: r.bool("shadows.inset")?,
        });
    }
    Ok(ShadowsRow {
        target,
        box_layers,
        text_layers,
        layers,
    })
}

pub(crate) fn decode_transforms_row(r: &mut WordReader<'_>) -> Result<TransformRow, Ust1Error> {
    let mut matrix = [0.0f32; 6];
    for slot in &mut matrix {
        *slot = r.f32("transforms.matrix")?;
    }
    let origin_x = r.length("transforms.originX")?;
    let origin_y = r.length("transforms.originY")?;
    let origin_z = r.length("transforms.originZ")?;
    let translate_percent_x = r.f32("transforms.translatePercentX")?;
    let translate_percent_y = r.f32("transforms.translatePercentY")?;
    let translate_percent_cross_x = r.f32("transforms.translatePercentCrossX")?;
    let translate_percent_cross_y = r.f32("transforms.translatePercentCrossY")?;
    let perspective = r.length("transforms.perspective")?;
    Ok(TransformRow {
        matrix,
        origin_x,
        origin_y,
        origin_z,
        translate_percent_x,
        translate_percent_y,
        translate_percent_cross_x,
        translate_percent_cross_y,
        perspective,
    })
}

pub(crate) fn decode_clip_shapes_row(r: &mut WordReader<'_>) -> Result<ClipShapeRow, Ust1Error> {
    let kind = r.u32("clipShapes.kind")?;
    let fill_rule = r.u32("clipShapes.fillRule")?;
    let point_count = r.count(UST1_MAX_CHILDREN, "clipShapes.points")?;
    let mut points = Vec::new();
    for _ in 0..point_count {
        points.push(ClipPoint {
            x: r.length("clipShapes.point.x")?,
            y: r.length("clipShapes.point.y")?,
        });
    }
    let inset_top = r.length("clipShapes.insetTop")?;
    let inset_right = r.length("clipShapes.insetRight")?;
    let inset_bottom = r.length("clipShapes.insetBottom")?;
    let inset_left = r.length("clipShapes.insetLeft")?;
    let round_h_count = r.count(4, "clipShapes.roundHorizontal")?;
    let mut round_horizontal = Vec::new();
    for _ in 0..round_h_count {
        round_horizontal.push(r.length("clipShapes.roundHorizontal")?);
    }
    let round_v_count = r.count(4, "clipShapes.roundVertical")?;
    let mut round_vertical = Vec::new();
    for _ in 0..round_v_count {
        round_vertical.push(r.length("clipShapes.roundVertical")?);
    }
    let radius = r.axis("clipShapes.radius")?;
    let radius_x = r.axis("clipShapes.radiusX")?;
    let radius_y = r.axis("clipShapes.radiusY")?;
    let position_x = r.axis("clipShapes.positionX")?;
    let position_y = r.axis("clipShapes.positionY")?;
    let ref_box_x = r.f32("clipShapes.refBoxX")?;
    let ref_box_y = r.f32("clipShapes.refBoxY")?;
    let ref_box_w = r.f32("clipShapes.refBoxW")?;
    let ref_box_h = r.f32("clipShapes.refBoxH")?;
    Ok(ClipShapeRow {
        kind,
        fill_rule,
        points,
        inset_top,
        inset_right,
        inset_bottom,
        inset_left,
        round_horizontal,
        round_vertical,
        radius,
        radius_x,
        radius_y,
        position_x,
        position_y,
        ref_box_x,
        ref_box_y,
        ref_box_w,
        ref_box_h,
    })
}

pub(crate) fn decode_filter_row(r: &mut WordReader<'_>) -> Result<FilterRow, Ust1Error> {
    let step_count = r.count(UST1_MAX_CHILDREN, "filters.steps")?;
    let mut steps = Vec::new();
    for _ in 0..step_count {
        steps.push(FilterStep {
            kind: r.u32("filters.kind")?,
            value: r.f32("filters.value")?,
            resource_id: r.u32("filters.resourceId")?,
            shadow_ref: r.u32("filters.shadowRef")?,
            offset_x: r.f32("filters.offsetX")?,
            offset_y: r.f32("filters.offsetY")?,
            blur: r.f32("filters.blur")?,
            color: r.color("filters.color")?,
        });
    }
    Ok(FilterRow { steps })
}

pub(crate) fn decode_background_layers_row(
    r: &mut WordReader<'_>,
) -> Result<BackgroundLayersRow, Ust1Error> {
    let layer_count = r.count(UST1_MAX_CHILDREN, "backgroundLayers.layers")?;
    let mut layers = Vec::new();
    for _ in 0..layer_count {
        layers.push(BackgroundLayer {
            kind: r.u32("backgroundLayers.kind")?,
            color: r.color("backgroundLayers.color")?,
            gradient_ref: r.u32("backgroundLayers.gradientRef")?,
            image_ref: r.u32("backgroundLayers.imageRef")?,
            size_kind: r.u32("backgroundLayers.sizeKind")?,
            size_x: r.length("backgroundLayers.sizeX")?,
            size_y: r.length("backgroundLayers.sizeY")?,
            position_x: r.axis("backgroundLayers.positionX")?,
            position_y: r.axis("backgroundLayers.positionY")?,
            repeat_x: r.u32("backgroundLayers.repeatX")?,
            repeat_y: r.u32("backgroundLayers.repeatY")?,
            clip: r.u32("backgroundLayers.clip")?,
            origin: r.u32("backgroundLayers.origin")?,
            attachment: r.u32("backgroundLayers.attachment")?,
        });
    }
    Ok(BackgroundLayersRow { layers })
}

pub(crate) fn decode_grid_tracks_row(
    r: &mut WordReader<'_>,
    field_mask_lo: u32,
) -> Result<GridTracksRow, Ust1Error> {
    let axis = r.u32("gridTracks.axis")?;
    let tracks = r.track_list("gridTracks.tracks")?;
    let column_tracks = r.track_list("gridTracks.columnTracks")?;
    let row_tracks = r.track_list("gridTracks.rowTracks")?;
    let mut out = GridTracksRow {
        axis,
        tracks,
        column_tracks,
        row_tracks,
        ..GridTracksRow::default()
    };
    if field_mask_lo & GRID_EXT_AUTO_FLOW != 0 {
        out.auto_flow = r.u32("gridTracks.autoFlow")?;
    }
    if field_mask_lo & GRID_EXT_PLACEMENT != 0 {
        out.column_start = r.line("gridTracks.columnStart")?;
        out.column_end = r.line("gridTracks.columnEnd")?;
        out.row_start = r.line("gridTracks.rowStart")?;
        out.row_end = r.line("gridTracks.rowEnd")?;
    }
    if field_mask_lo & GRID_EXT_FLAGS != 0 {
        out.grid_flags = r.u32("gridTracks.flags")?;
    }
    if field_mask_lo & GRID_EXT_AUTO_COLUMNS != 0 {
        out.auto_columns = r.track_list("gridTracks.autoColumns")?;
    }
    if field_mask_lo & GRID_EXT_AUTO_ROWS != 0 {
        out.auto_rows = r.track_list("gridTracks.autoRows")?;
    }
    Ok(out)
}

pub(crate) fn decode_animations_row(r: &mut WordReader<'_>) -> Result<AnimationsRow, Ust1Error> {
    let entry_count = r.count(UST1_MAX_CHILDREN, "animations.entries")?;
    let mut entries = Vec::new();
    for _ in 0..entry_count {
        let entry_kind = r.u32("animations.entryKind")?;
        let keyframes_ref = r.u32("animations.keyframesRef")?;
        let property_id = r.u32("animations.propertyId")?;
        let duration = r.f32("animations.duration")?;
        let delay = r.f32("animations.delay")?;
        let easing_kind = r.u32("animations.easingKind")?;
        let easing_keyword = r.u32("animations.easingKeyword")?;
        let bezier_x1 = r.f32("animations.bezierX1")?;
        let bezier_y1 = r.f32("animations.bezierY1")?;
        let bezier_x2 = r.f32("animations.bezierX2")?;
        let bezier_y2 = r.f32("animations.bezierY2")?;
        let steps_count = r.u32("animations.stepsCount")?;
        let steps_position = r.u32("animations.stepsPosition")?;
        let iteration_kind = r.u32("animations.iterationKind")?;
        let iteration_count = r.f32("animations.iterationCount")?;
        let direction = r.u32("animations.direction")?;
        let fill_mode = r.u32("animations.fillMode")?;
        let play_state = r.u32("animations.playState")?;
        let stop_count = r.count(UST1_MAX_CHILDREN, "animations.easingStops")?;
        let mut easing_stops = Vec::new();
        for _ in 0..stop_count {
            easing_stops.push(r.f32("animations.easingStops")?);
        }
        entries.push(AnimationEntry {
            entry_kind,
            keyframes_ref,
            property_id,
            duration,
            delay,
            easing_kind,
            easing_keyword,
            bezier_x1,
            bezier_y1,
            bezier_x2,
            bezier_y2,
            steps_count,
            steps_position,
            iteration_kind,
            iteration_count,
            direction,
            fill_mode,
            play_state,
            easing_stops,
        });
    }
    Ok(AnimationsRow { entries })
}

pub(crate) fn decode_text_extras_row(
    r: &mut WordReader<'_>,
    field_mask_lo: u32,
) -> Result<TextExtrasRow, Ust1Error> {
    let has_text_stroke = r.bool("textExtras.hasTextStroke")?;
    let text_stroke_width = r.f32("textExtras.textStrokeWidth")?;
    let text_stroke_color = r.color("textExtras.textStrokeColor")?;
    let has_text_fill_color = r.bool("textExtras.hasTextFillColor")?;
    let text_fill_color = r.color("textExtras.textFillColor")?;
    let font_variant_numeric_mask = r.u32("textExtras.fontVariantNumericMask")?;
    let font_family_id = r.u32("textExtras.fontFamilyId")?;
    let font_style = r.u32("textExtras.fontStyle")?;
    let white_space = r.u32("textExtras.whiteSpace")?;
    let word_break = r.u32("textExtras.wordBreak")?;
    let overflow_wrap = r.u32("textExtras.overflowWrap")?;
    let flex_basis_kind = r.u32("textExtras.flexBasisKind")?;
    let flex_basis_value = r.f32("textExtras.flexBasisValue")?;
    let flex_basis_px_term = r.f32("textExtras.flexBasisPxTerm")?;
    let font_chain_id = if field_mask_lo & TEXT_EXTRAS_EXT_FONT_CHAIN_ID != 0 {
        r.u32("textExtras.fontChainId")?
    } else {
        0
    };
    let border_colors = if field_mask_lo & TEXT_EXTRAS_EXT_BORDER_COLORS != 0 {
        let mut sides = [[0.0f32; 4]; 4];
        for side in &mut sides {
            *side = r.color("textExtras.borderColors")?;
        }
        sides
    } else {
        [[0.0f32; 4]; 4]
    };
    Ok(TextExtrasRow {
        has_text_stroke,
        text_stroke_width,
        text_stroke_color,
        has_text_fill_color,
        text_fill_color,
        font_variant_numeric_mask,
        font_family_id,
        font_style,
        white_space,
        word_break,
        overflow_wrap,
        flex_basis_kind,
        flex_basis_value,
        flex_basis_px_term,
        font_chain_id,
        border_colors,
    })
}

pub(crate) fn decode_table_styles_row(r: &mut WordReader<'_>) -> Result<TableStylesRow, Ust1Error> {
    Ok(TableStylesRow {
        table_layout: r.u32("tableStyles.tableLayout")?,
        border_collapse: r.u32("tableStyles.borderCollapse")?,
        border_spacing_x: r.length("tableStyles.borderSpacingX")?,
        border_spacing_y: r.length("tableStyles.borderSpacingY")?,
        border_spacing_count: r.u32("tableStyles.borderSpacingCount")?,
        caption_side: r.u32("tableStyles.captionSide")?,
        empty_cells: r.u32("tableStyles.emptyCells")?,
    })
}

pub(crate) fn decode_images_row(r: &mut WordReader<'_>) -> Result<ImagesRow, Ust1Error> {
    Ok(ImagesRow {
        resource_id: r.u32("images.resourceId")?,
        intrinsic_width: r.f32("images.intrinsicWidth")?,
        intrinsic_height: r.f32("images.intrinsicHeight")?,
        object_fit: r.u32("images.objectFit")?,
        object_position_x: r.axis("images.objectPositionX")?,
        object_position_y: r.axis("images.objectPositionY")?,
    })
}
