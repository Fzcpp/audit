//! Deterministic canonicalization: sort/dedup strings and rows, remap all
//! StringIds and cross-table row references.

use crate::codec::{compare_words_le_bytes, encode_row_words, grid_tracks_field_mask, SideRowRef};
use crate::constants::*;
use crate::error::Ust1Error;
use crate::types::*;
use crate::validate;

/// Produce the canonical form of `doc`:
/// - strings are deduplicated and sorted by UTF-8 byte order, all StringIds
///   remapped;
/// - rows are deduplicated by canonical encoded bytes and sorted ascending;
/// - cross-table row refs (`shadowRef`, `gradientRef`, `imageRef`) are
///   remapped after their target tables are canonicalized.
///
/// The input may contain duplicate strings/rows; all other invariants are
/// validated first.
pub fn canonicalize(doc: &Ust1Document) -> Result<Ust1Document, Ust1Error> {
    validate::validate_document_allowing_duplicates(doc)?;

    let strings = canonical_strings(&doc.strings);
    let string_map = string_id_map(&doc.strings, &strings)?;
    let mut tables = doc.tables.clone();
    remap_string_refs(&mut tables, &string_map)?;

    // Dependency order: shadows -> filters/backdropFilters; gradients and
    // images -> backgroundLayers. Each target table is canonicalized before
    // its dependent refs are remapped and dependent rows are sorted.
    let (shadows, shadow_map) = canonicalize_rows(&tables.shadows, |r| {
        encode_row_words(
            TableKind::Shadows,
            &SideRowRef::Shadows(r),
            canonical_field_mask(TableKind::Shadows),
        )
    })?;
    tables.shadows = shadows;
    remap_filter_refs(&mut tables.filters, &shadow_map)?;
    remap_filter_refs(&mut tables.backdrop_filters, &shadow_map)?;

    let (gradients, gradient_map) = canonicalize_rows(&tables.gradients, |r| {
        encode_row_words(
            TableKind::Gradients,
            &SideRowRef::Gradient(r),
            canonical_field_mask(TableKind::Gradients),
        )
    })?;
    tables.gradients = gradients;

    let (images, image_map) = canonicalize_rows(&tables.images, |r| {
        encode_row_words(
            TableKind::Images,
            &SideRowRef::Images(r),
            canonical_field_mask(TableKind::Images),
        )
    })?;
    tables.images = images;
    remap_background_refs(&mut tables.background_layers, &gradient_map, &image_map)?;

    let (filters, _) = canonicalize_rows(&tables.filters, |r| {
        encode_row_words(
            TableKind::Filters,
            &SideRowRef::Filter(r),
            canonical_field_mask(TableKind::Filters),
        )
    })?;
    tables.filters = filters;

    let (backdrop, _) = canonicalize_rows(&tables.backdrop_filters, |r| {
        encode_row_words(
            TableKind::BackdropFilters,
            &SideRowRef::Filter(r),
            canonical_field_mask(TableKind::BackdropFilters),
        )
    })?;
    tables.backdrop_filters = backdrop;

    let (background_layers, _) = canonicalize_rows(&tables.background_layers, |r| {
        encode_row_words(
            TableKind::BackgroundLayers,
            &SideRowRef::BackgroundLayers(r),
            canonical_field_mask(TableKind::BackgroundLayers),
        )
    })?;
    tables.background_layers = background_layers;

    let (transforms, _) = canonicalize_rows(&tables.transforms, |r| {
        encode_row_words(
            TableKind::Transforms,
            &SideRowRef::Transform(r),
            canonical_field_mask(TableKind::Transforms),
        )
    })?;
    tables.transforms = transforms;

    let (clip_shapes, _) = canonicalize_rows(&tables.clip_shapes, |r| {
        encode_row_words(
            TableKind::ClipShapes,
            &SideRowRef::ClipShape(r),
            canonical_field_mask(TableKind::ClipShapes),
        )
    })?;
    tables.clip_shapes = clip_shapes;

    let grid_mask = grid_tracks_field_mask(&tables.grid_tracks);
    let (grid_tracks, _) = canonicalize_rows(&tables.grid_tracks, |r| {
        encode_row_words(
            TableKind::GridTracks,
            &SideRowRef::GridTracks(r),
            grid_mask,
        )
    })?;
    tables.grid_tracks = grid_tracks;

    let (animations, _) = canonicalize_rows(&tables.animations, |r| {
        encode_row_words(
            TableKind::Animations,
            &SideRowRef::Animations(r),
            canonical_field_mask(TableKind::Animations),
        )
    })?;
    tables.animations = animations;

    let (text_extras, _) = canonicalize_rows(&tables.text_extras, |r| {
        encode_row_words(
            TableKind::TextExtras,
            &SideRowRef::TextExtras(r),
            canonical_field_mask(TableKind::TextExtras),
        )
    })?;
    tables.text_extras = text_extras;

    let (table_styles, _) = canonicalize_rows(&tables.table_styles, |r| {
        encode_row_words(
            TableKind::TableStyles,
            &SideRowRef::TableStyles(r),
            canonical_field_mask(TableKind::TableStyles),
        )
    })?;
    tables.table_styles = table_styles;

    let out = Ust1Document {
        style_count: doc.style_count,
        strings,
        tables,
    };
    validate::validate_document(&out)?;
    Ok(out)
}

fn canonical_strings(input: &[String]) -> Vec<String> {
    let mut out = input.to_vec();
    out.sort();
    out.dedup();
    out
}

fn string_id_map(old: &[String], canon: &[String]) -> Result<Vec<u32>, Ust1Error> {
    let mut map = Vec::with_capacity(old.len());
    for value in old {
        let pos = canon
            .binary_search(value)
            .map_err(|_| Ust1Error::InvalidValue {
                context: "stringIdMap",
                value: 0,
            })?;
        map.push((pos + 1) as u32);
    }
    Ok(map)
}

fn canonicalize_rows<T: Clone>(
    rows: &[T],
    mut encode: impl FnMut(&T) -> Result<Vec<u32>, Ust1Error>,
) -> Result<(Vec<T>, Vec<u32>), Ust1Error> {
    let mut items: Vec<(Vec<u32>, T, usize)> = Vec::with_capacity(rows.len());
    for (index, row) in rows.iter().enumerate() {
        items.push((encode(row)?, row.clone(), index));
    }
    items.sort_by(|a, b| compare_words_le_bytes(&a.0, &b.0).then_with(|| a.2.cmp(&b.2)));
    let mut out: Vec<T> = Vec::with_capacity(items.len());
    let mut map = vec![0u32; rows.len()];
    let mut previous: Option<Vec<u32>> = None;
    for (words, row, old_index) in items {
        if let Some(prev) = &previous {
            if *prev == words {
                map[old_index] = out.len() as u32;
                continue;
            }
        }
        out.push(row);
        map[old_index] = out.len() as u32;
        previous = Some(words);
    }
    Ok((out, map))
}

fn map_string_id(value: u32, map: &[u32]) -> Result<u32, Ust1Error> {
    if value == 0 {
        return Ok(0);
    }
    let index = (value - 1) as usize;
    map.get(index).copied().ok_or(Ust1Error::InvalidRef {
        context: "stringId",
        value,
        limit: map.len() as u32,
    })
}

fn map_row_ref(value: u32, map: &[u32]) -> Result<u32, Ust1Error> {
    if value == 0 {
        return Ok(0);
    }
    let index = (value - 1) as usize;
    map.get(index).copied().ok_or(Ust1Error::InvalidRef {
        context: "rowRef",
        value,
        limit: map.len() as u32,
    })
}

fn remap_track_strings(node: &mut TrackNode, map: &[u32]) -> Result<(), Ust1Error> {
    for id in &mut node.name_ids {
        *id = map_string_id(*id, map)?;
    }
    if let Some(child) = &mut node.min {
        remap_track_strings(child, map)?;
    }
    if let Some(child) = &mut node.max {
        remap_track_strings(child, map)?;
    }
    if let Some(child) = &mut node.fit_value {
        remap_track_strings(child, map)?;
    }
    for child in &mut node.tracks {
        remap_track_strings(child, map)?;
    }
    Ok(())
}

fn remap_line_strings(line: &mut GridLine, map: &[u32]) -> Result<(), Ust1Error> {
    line.name = map_string_id(line.name, map)?;
    Ok(())
}

fn remap_string_refs(tables: &mut SideTables, map: &[u32]) -> Result<(), Ust1Error> {
    for row in &mut tables.filters {
        for step in &mut row.steps {
            step.resource_id = map_string_id(step.resource_id, map)?;
        }
    }
    for row in &mut tables.backdrop_filters {
        for step in &mut row.steps {
            step.resource_id = map_string_id(step.resource_id, map)?;
        }
    }
    for row in &mut tables.grid_tracks {
        row.template_areas = map_string_id(row.template_areas, map)?;
        row.area = map_string_id(row.area, map)?;
        remap_line_strings(&mut row.column_start, map)?;
        remap_line_strings(&mut row.column_end, map)?;
        remap_line_strings(&mut row.row_start, map)?;
        remap_line_strings(&mut row.row_end, map)?;
        for node in &mut row.tracks {
            remap_track_strings(node, map)?;
        }
        for node in &mut row.column_tracks {
            remap_track_strings(node, map)?;
        }
        for node in &mut row.row_tracks {
            remap_track_strings(node, map)?;
        }
        for node in &mut row.auto_columns {
            remap_track_strings(node, map)?;
        }
        for node in &mut row.auto_rows {
            remap_track_strings(node, map)?;
        }
    }
    for row in &mut tables.animations {
        for entry in &mut row.entries {
            entry.keyframes_ref = map_string_id(entry.keyframes_ref, map)?;
            entry.property_id = map_string_id(entry.property_id, map)?;
        }
    }
    for row in &mut tables.text_extras {
        row.font_family_id = map_string_id(row.font_family_id, map)?;
    }
    for row in &mut tables.images {
        row.resource_id = map_string_id(row.resource_id, map)?;
    }
    Ok(())
}

fn remap_filter_refs(filters: &mut [FilterRow], shadow_map: &[u32]) -> Result<(), Ust1Error> {
    for row in filters {
        for step in &mut row.steps {
            step.shadow_ref = map_row_ref(step.shadow_ref, shadow_map)?;
        }
    }
    Ok(())
}

fn remap_background_refs(
    rows: &mut [BackgroundLayersRow],
    gradient_map: &[u32],
    image_map: &[u32],
) -> Result<(), Ust1Error> {
    for row in rows {
        for layer in &mut row.layers {
            layer.gradient_ref = map_row_ref(layer.gradient_ref, gradient_map)?;
            layer.image_ref = map_row_ref(layer.image_ref, image_map)?;
        }
    }
    Ok(())
}
