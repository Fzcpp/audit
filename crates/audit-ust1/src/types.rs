//! UST1 document, header and side-table row types.

use crate::constants::{TableKind, UST1_TABLE_COUNT};

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Length {
    pub unit: u32,
    pub value: f32,
    pub px_term: f32,
}

impl Length {
    pub const fn new(unit: u32, value: f32, px_term: f32) -> Self {
        Self {
            unit,
            value,
            px_term,
        }
    }
    pub const fn unset() -> Self {
        Self {
            unit: 0,
            value: 0.0,
            px_term: 0.0,
        }
    }
}

pub type Color = [f32; 4];

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Axis {
    pub kind: u32,
    pub keyword: u32,
    pub unit: u32,
    pub value: f32,
    pub px_term: f32,
}

impl Axis {
    pub const fn unset() -> Self {
        Self {
            kind: 0,
            keyword: 0,
            unit: 0,
            value: 0.0,
            px_term: 0.0,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct TrackNode {
    pub kind: u32,
    pub unit: u32,
    pub value: f32,
    pub px_term: f32,
    pub count_kind: u32,
    pub count: u32,
    pub min: Option<Box<TrackNode>>,
    pub max: Option<Box<TrackNode>>,
    pub fit_value: Option<Box<TrackNode>>,
    pub tracks: Vec<TrackNode>,
    pub name_ids: Vec<u32>,
}

impl TrackNode {
    pub fn simple(kind: u32) -> Self {
        Self {
            kind,
            unit: 0,
            value: 0.0,
            px_term: 0.0,
            count_kind: 0,
            count: 0,
            min: None,
            max: None,
            fit_value: None,
            tracks: Vec::new(),
            name_ids: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct GridLine {
    pub kind: u32,
    pub value: u32,
    pub name: u32,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct GradientStop {
    pub offset: Length,
    pub color: Color,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct GradientRow {
    pub kind: u32,
    pub angle: Length,
    pub center_x: Length,
    pub center_y: Length,
    pub end_x: Length,
    pub end_y: Length,
    pub shape: u32,
    pub size_kind: u32,
    pub size_x: Length,
    pub size_y: Length,
    pub stops: Vec<GradientStop>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ShadowLayer {
    pub offset_x: f32,
    pub offset_y: f32,
    pub blur: f32,
    pub spread: f32,
    pub color: Color,
    pub inset: bool,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ShadowsRow {
    pub target: u32,
    pub box_layers: u32,
    pub text_layers: u32,
    pub layers: Vec<ShadowLayer>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct TransformRow {
    pub matrix: [f32; 6],
    pub origin_x: Length,
    pub origin_y: Length,
    pub origin_z: Length,
    pub translate_percent_x: f32,
    pub translate_percent_y: f32,
    pub translate_percent_cross_x: f32,
    pub translate_percent_cross_y: f32,
    pub perspective: Length,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ClipPoint {
    pub x: Length,
    pub y: Length,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ClipShapeRow {
    pub kind: u32,
    pub fill_rule: u32,
    pub points: Vec<ClipPoint>,
    pub inset_top: Length,
    pub inset_right: Length,
    pub inset_bottom: Length,
    pub inset_left: Length,
    pub round_horizontal: Vec<Length>,
    pub round_vertical: Vec<Length>,
    pub radius: Axis,
    pub radius_x: Axis,
    pub radius_y: Axis,
    pub position_x: Axis,
    pub position_y: Axis,
    pub ref_box_x: f32,
    pub ref_box_y: f32,
    pub ref_box_w: f32,
    pub ref_box_h: f32,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct FilterStep {
    pub kind: u32,
    pub value: f32,
    /// StringId into the UST1 string pool (`0` = none).
    pub resource_id: u32,
    /// 1-based row id into the `shadows` table (`0` = none).
    pub shadow_ref: u32,
    pub offset_x: f32,
    pub offset_y: f32,
    pub blur: f32,
    pub color: Color,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct FilterRow {
    pub steps: Vec<FilterStep>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct BackgroundLayer {
    pub kind: u32,
    pub color: Color,
    /// 1-based row id into the `gradients` table (`0` = none).
    pub gradient_ref: u32,
    /// 1-based row id into the `images` table (`0` = none).
    pub image_ref: u32,
    pub size_kind: u32,
    pub size_x: Length,
    pub size_y: Length,
    pub position_x: Axis,
    pub position_y: Axis,
    pub repeat_x: u32,
    pub repeat_y: u32,
    pub clip: u32,
    pub origin: u32,
    pub attachment: u32,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct BackgroundLayersRow {
    pub layers: Vec<BackgroundLayer>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct GridTracksRow {
    pub axis: u32,
    pub tracks: Vec<TrackNode>,
    pub column_tracks: Vec<TrackNode>,
    pub row_tracks: Vec<TrackNode>,
    // v1 extension fields (fieldMask bits 0..2; absent bits default to zero).
    pub auto_flow: u32,
    pub column_start: GridLine,
    pub column_end: GridLine,
    pub row_start: GridLine,
    pub row_end: GridLine,
    pub grid_flags: u32,
    // v1 extension fields (fieldMask bits 3/4; empty = default `auto` track).
    pub auto_columns: Vec<TrackNode>,
    pub auto_rows: Vec<TrackNode>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct AnimationEntry {
    pub entry_kind: u32,
    /// StringId into the UST1 string pool (`0` = none).
    pub keyframes_ref: u32,
    /// StringId into the UST1 string pool (`0` = none).
    pub property_id: u32,
    pub duration: f32,
    pub delay: f32,
    pub easing_kind: u32,
    pub easing_keyword: u32,
    pub bezier_x1: f32,
    pub bezier_y1: f32,
    pub bezier_x2: f32,
    pub bezier_y2: f32,
    pub steps_count: u32,
    pub steps_position: u32,
    pub iteration_kind: u32,
    pub iteration_count: f32,
    pub direction: u32,
    pub fill_mode: u32,
    pub play_state: u32,
    pub easing_stops: Vec<f32>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct AnimationsRow {
    pub entries: Vec<AnimationEntry>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct TextExtrasRow {
    pub has_text_stroke: bool,
    pub text_stroke_width: f32,
    pub text_stroke_color: Color,
    pub has_text_fill_color: bool,
    pub text_fill_color: Color,
    pub font_variant_numeric_mask: u32,
    /// StringId into the UST1 string pool (`0` = none).
    pub font_family_id: u32,
    pub font_style: u32,
    pub white_space: u32,
    pub word_break: u32,
    pub overflow_wrap: u32,
    pub flex_basis_kind: u32,
    pub flex_basis_value: f32,
    pub flex_basis_px_term: f32,
    /// Appended extension field (fieldMask bit0); font chain registry id.
    pub font_chain_id: u32,
    /// Appended extension fields (fieldMask bit1); four side RGBA colors in
    /// `[top, right, bottom, left]` order; all zeros when absent.
    pub border_colors: [[f32; 4]; 4],
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct TableStylesRow {
    pub table_layout: u32,
    pub border_collapse: u32,
    pub border_spacing_x: Length,
    pub border_spacing_y: Length,
    pub border_spacing_count: u32,
    pub caption_side: u32,
    pub empty_cells: u32,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ImagesRow {
    /// StringId into the UST1 string pool (`0` = none).
    pub resource_id: u32,
    pub intrinsic_width: f32,
    pub intrinsic_height: f32,
    pub object_fit: u32,
    pub object_position_x: Axis,
    pub object_position_y: Axis,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct SideTables {
    pub gradients: Vec<GradientRow>,
    pub shadows: Vec<ShadowsRow>,
    pub transforms: Vec<TransformRow>,
    pub clip_shapes: Vec<ClipShapeRow>,
    pub filters: Vec<FilterRow>,
    pub backdrop_filters: Vec<FilterRow>,
    pub background_layers: Vec<BackgroundLayersRow>,
    pub grid_tracks: Vec<GridTracksRow>,
    pub animations: Vec<AnimationsRow>,
    pub text_extras: Vec<TextExtrasRow>,
    pub table_styles: Vec<TableStylesRow>,
    pub images: Vec<ImagesRow>,
}

impl SideTables {
    pub fn row_count(&self, kind: TableKind) -> usize {
        match kind {
            TableKind::Gradients => self.gradients.len(),
            TableKind::Shadows => self.shadows.len(),
            TableKind::Transforms => self.transforms.len(),
            TableKind::ClipShapes => self.clip_shapes.len(),
            TableKind::Filters => self.filters.len(),
            TableKind::BackdropFilters => self.backdrop_filters.len(),
            TableKind::BackgroundLayers => self.background_layers.len(),
            TableKind::GridTracks => self.grid_tracks.len(),
            TableKind::Animations => self.animations.len(),
            TableKind::TextExtras => self.text_extras.len(),
            TableKind::TableStyles => self.table_styles.len(),
            TableKind::Images => self.images.len(),
        }
    }

    pub fn row_counts(&self) -> [usize; UST1_TABLE_COUNT] {
        let mut counts = [0usize; UST1_TABLE_COUNT];
        for kind in TableKind::ALL {
            counts[kind.index()] = self.row_count(kind);
        }
        counts
    }

    pub fn is_empty(&self) -> bool {
        self.row_counts().iter().all(|&n| n == 0)
    }
}

/// UST1 header metadata (word 14 checksum included as decoded).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Ust1Header {
    pub magic: u32,
    pub version: u32,
    pub schema_rev: u32,
    pub style_schema_rev: u32,
    pub flags: u32,
    pub total_words: u32,
    pub style_count: u32,
    pub table_count: u32,
    pub string_count: u32,
    pub string_pool_offset_words: u32,
    pub string_pool_word_count: u32,
    pub table_dir_offset_words: u32,
    pub table_dir_word_count: u32,
    pub checksum32: u32,
}

impl Ust1Header {
    pub fn is_canonical(&self) -> bool {
        self.flags & crate::constants::FLAG_CANONICAL_SORTED_ROWS != 0
    }

    pub fn has_string_pool(&self) -> bool {
        self.flags & crate::constants::FLAG_HAS_STRING_POOL != 0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TableDirEntry {
    pub kind: TableKind,
    pub table_version: u32,
    pub field_mask_lo: u32,
    pub field_mask_hi: u32,
    pub row_count: u32,
    pub rows_offset_words: u32,
}

/// Complete decoded UST1 payload.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Ust1Document {
    pub style_count: u32,
    /// String pool; index `i` is StringId `i + 1`.
    pub strings: Vec<String>,
    pub tables: SideTables,
}

impl Ust1Document {
    pub fn string_id(&self, id: u32) -> Option<&str> {
        if id == 0 {
            return None;
        }
        self.strings.get((id - 1) as usize).map(|s| s.as_str())
    }

    pub fn is_empty(&self) -> bool {
        self.strings.is_empty() && self.tables.is_empty()
    }
}

/// Decoded document plus parsed header and table directory.
#[derive(Debug, Clone, PartialEq)]
pub struct DecodedUst1 {
    pub header: Ust1Header,
    pub directory: [TableDirEntry; UST1_TABLE_COUNT],
    pub document: Ust1Document,
}
