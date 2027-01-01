//! UST1 format constants, table kinds, field-mask and enum code tables.

/// Stream magic: little-endian bytes `55 53 54 31` (`"UST1"`).
pub const UST1_MAGIC: u32 = 0x3154_5355;
/// Stream magic bytes as stored at byte offset 0.
pub const UST1_MAGIC_BYTES: [u8; 4] = *b"UST1";
pub const UST1_VERSION: u32 = 1;
pub const UST1_SCHEMA_REV: u32 = 1;
pub const UST1_STYLE_SCHEMA_REV: u32 = 1;

pub const UST1_TABLE_COUNT: usize = 12;
pub const UST1_HEADER_WORDS: usize = 16;
pub const UST1_TABLE_DIR_OFFSET_WORDS: u32 = 16;
pub const UST1_TABLE_DIR_ENTRY_WORDS: usize = 6;
pub const UST1_TABLE_DIR_WORDS: usize = 72;
/// First word after the 16-word header and 72-word directory.
pub const UST1_ROWS_BASE_OFFSET_WORDS: usize = 88;
pub const UST1_TABLE_VERSION: u32 = 1;
pub const UST1_MAX_ROWS_PER_TABLE: usize = 1_048_576;
pub const UST1_MAX_CHILDREN: usize = 4096;
pub const UST1_MAX_TRACK_DEPTH: usize = 8;
/// Hard cap on stream size (64 MiB) shared with the M112 arena budget.
pub const UST1_MAX_WORDS: usize = 16 * 1024 * 1024;

/// Header flags bit0: rows are sorted ascending and deduplicated per table,
/// strings are sorted ascending, canonical masks are used.
pub const FLAG_CANONICAL_SORTED_ROWS: u32 = 1 << 0;
/// Header flags bit1: a non-empty string pool section is present.
pub const FLAG_HAS_STRING_POOL: u32 = 1 << 1;
pub const UST1_KNOWN_FLAGS: u32 = FLAG_CANONICAL_SORTED_ROWS | FLAG_HAS_STRING_POOL;

/// gridTracks field-mask bits (extension fields appended after base fields).
pub const GRID_EXT_AUTO_FLOW: u32 = 1 << 0;
pub const GRID_EXT_PLACEMENT: u32 = 1 << 1;
pub const GRID_EXT_FLAGS: u32 = 1 << 2;
/// `autoColumns` track list (payload-derived: bit set iff some row is non-empty).
pub const GRID_EXT_AUTO_COLUMNS: u32 = 1 << 3;
/// `autoRows` track list (payload-derived: bit set iff some row is non-empty).
pub const GRID_EXT_AUTO_ROWS: u32 = 1 << 4;
pub const GRID_KNOWN_FIELD_MASK: u32 = GRID_EXT_AUTO_FLOW
    | GRID_EXT_PLACEMENT
    | GRID_EXT_FLAGS
    | GRID_EXT_AUTO_COLUMNS
    | GRID_EXT_AUTO_ROWS;
/// Bits every canonical gridTracks table mask carries (0x07). The full
/// canonical mask is [`crate::codec::grid_tracks_field_mask`]: it adds
/// bit3/bit4 from the table payload.
pub const GRID_CANONICAL_BASE_FIELD_MASK: u32 = GRID_EXT_AUTO_FLOW
    | GRID_EXT_PLACEMENT
    | GRID_EXT_FLAGS;
pub const GRID_CANONICAL_FIELD_MASK: u32 = GRID_CANONICAL_BASE_FIELD_MASK;
/// Payload-derived gridTracks mask bits (bit3 autoColumns, bit4 autoRows).
pub const GRID_PAYLOAD_FIELD_MASK: u32 = GRID_EXT_AUTO_COLUMNS | GRID_EXT_AUTO_ROWS;

/// textExtras field-mask bit for the appended `fontChainId` word.
pub const TEXT_EXTRAS_EXT_FONT_CHAIN_ID: u32 = 1 << 0;
/// textExtras field-mask bit for the appended 4-side RGBA `borderColors`
/// words (16 f32: top/right/bottom/left). Payload-derived like gridTracks
/// autoColumns/autoRows: set in the table mask iff at least one row carries
/// a non-zero side color.
pub const TEXT_EXTRAS_EXT_BORDER_COLORS: u32 = 1 << 1;
pub const TEXT_EXTRAS_KNOWN_FIELD_MASK: u32 =
    TEXT_EXTRAS_EXT_FONT_CHAIN_ID | TEXT_EXTRAS_EXT_BORDER_COLORS;
/// Base canonical mask every encoded textExtras table carries (bit0). The
/// full canonical mask is [`crate::codec::text_extras_field_mask`]: it adds
/// bit1 from the table payload.
pub const TEXT_EXTRAS_CANONICAL_FIELD_MASK: u32 = TEXT_EXTRAS_EXT_FONT_CHAIN_ID;
/// Payload-derived textExtras mask bits (bit1 borderColors).
pub const TEXT_EXTRAS_PAYLOAD_FIELD_MASK: u32 = TEXT_EXTRAS_EXT_BORDER_COLORS;

/// gridTracks `autoFlow` bits (row | column | dense).
pub const GRID_AUTO_FLOW_ROW: u32 = 1 << 0;
pub const GRID_AUTO_FLOW_COLUMN: u32 = 1 << 1;
pub const GRID_AUTO_FLOW_DENSE: u32 = 1 << 2;
pub const GRID_AUTO_FLOW_KNOWN: u32 =
    GRID_AUTO_FLOW_ROW | GRID_AUTO_FLOW_COLUMN | GRID_AUTO_FLOW_DENSE;

/// gridTracks extension `flags` bits (explicit vs absent/empty).
pub const GRID_FLAG_EXPLICIT: u32 = 1 << 0;
pub const GRID_FLAGS_KNOWN: u32 = GRID_FLAG_EXPLICIT;

/// Grid line record kinds mirror the AIRS line payload kinds.
pub const GRID_LINE_AUTO: u32 = 0;
pub const GRID_LINE_INTEGER: u32 = 1;
pub const GRID_LINE_SPAN: u32 = 2;
pub const GRID_LINE_NAMED: u32 = 3;
pub const GRID_LINE_SPAN_NAMED: u32 = 4;

/// The 12 side tables in canonical kind order (index = kind = ref word - 108).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[repr(u32)]
pub enum TableKind {
    Gradients = 0,
    Shadows = 1,
    Transforms = 2,
    ClipShapes = 3,
    Filters = 4,
    BackdropFilters = 5,
    BackgroundLayers = 6,
    GridTracks = 7,
    Animations = 8,
    TextExtras = 9,
    TableStyles = 10,
    Images = 11,
}

impl TableKind {
    pub const ALL: [TableKind; UST1_TABLE_COUNT] = [
        TableKind::Gradients,
        TableKind::Shadows,
        TableKind::Transforms,
        TableKind::ClipShapes,
        TableKind::Filters,
        TableKind::BackdropFilters,
        TableKind::BackgroundLayers,
        TableKind::GridTracks,
        TableKind::Animations,
        TableKind::TextExtras,
        TableKind::TableStyles,
        TableKind::Images,
    ];

    pub const fn index(self) -> usize {
        self as usize
    }

    pub const fn as_u32(self) -> u32 {
        self as u32
    }

    pub fn from_u32(value: u32) -> Option<TableKind> {
        match value {
            0 => Some(TableKind::Gradients),
            1 => Some(TableKind::Shadows),
            2 => Some(TableKind::Transforms),
            3 => Some(TableKind::ClipShapes),
            4 => Some(TableKind::Filters),
            5 => Some(TableKind::BackdropFilters),
            6 => Some(TableKind::BackgroundLayers),
            7 => Some(TableKind::GridTracks),
            8 => Some(TableKind::Animations),
            9 => Some(TableKind::TextExtras),
            10 => Some(TableKind::TableStyles),
            11 => Some(TableKind::Images),
            _ => None,
        }
    }

    pub const fn name(self) -> &'static str {
        match self {
            TableKind::Gradients => "gradients",
            TableKind::Shadows => "shadows",
            TableKind::Transforms => "transforms",
            TableKind::ClipShapes => "clipShapes",
            TableKind::Filters => "filters",
            TableKind::BackdropFilters => "backdropFilters",
            TableKind::BackgroundLayers => "backgroundLayers",
            TableKind::GridTracks => "gridTracks",
            TableKind::Animations => "animations",
            TableKind::TextExtras => "textExtras",
            TableKind::TableStyles => "tableStyles",
            TableKind::Images => "images",
        }
    }

    /// Rust ref word (108..119) for this side table in StyleRecord v2.
    pub const fn ref_word(self) -> u32 {
        108 + self as u32
    }
}

/// Known field-mask bits for one table at `tableVersion = 1`.
pub const fn known_field_mask(kind: TableKind) -> u32 {
    match kind {
        TableKind::GridTracks => GRID_KNOWN_FIELD_MASK,
        TableKind::TextExtras => TEXT_EXTRAS_KNOWN_FIELD_MASK,
        _ => 0,
    }
}

/// Canonical field-mask bits emitted by this encoder and required when the
/// canonical flag is set. For `gridTracks` this is the base mask `0x07`:
/// the full per-table mask adds bit3/bit4 from the payload via
/// [`crate::codec::grid_tracks_field_mask`].
pub const fn canonical_field_mask(kind: TableKind) -> u32 {
    match kind {
        TableKind::GridTracks => GRID_CANONICAL_FIELD_MASK,
        TableKind::TextExtras => TEXT_EXTRAS_CANONICAL_FIELD_MASK,
        _ => 0,
    }
}

/// Minimum encoded row words for a table with the given field mask; used to
/// reject impossible row counts before allocating.
pub(crate) const fn min_row_words(kind: TableKind, field_mask: u32) -> usize {
    match kind {
        TableKind::Gradients => 25,
        TableKind::Shadows => 4,
        TableKind::Transforms => 22,
        TableKind::ClipShapes => 46,
        TableKind::Filters | TableKind::BackdropFilters => 1,
        TableKind::BackgroundLayers => 1,
        TableKind::GridTracks => {
            let mut n = 4;
            if field_mask & GRID_EXT_AUTO_FLOW != 0 {
                n += 1;
            }
            if field_mask & GRID_EXT_PLACEMENT != 0 {
                n += 12;
            }
            if field_mask & GRID_EXT_FLAGS != 0 {
                n += 1;
            }
            if field_mask & GRID_EXT_AUTO_COLUMNS != 0 {
                n += 1;
            }
            if field_mask & GRID_EXT_AUTO_ROWS != 0 {
                n += 1;
            }
            n
        }
        TableKind::Animations => 1,
        TableKind::TextExtras => {
            let mut n = 20;
            if field_mask & TEXT_EXTRAS_EXT_FONT_CHAIN_ID != 0 {
                n += 1;
            }
            if field_mask & TEXT_EXTRAS_EXT_BORDER_COLORS != 0 {
                n += 16;
            }
            n
        }
        TableKind::TableStyles => 11,
        TableKind::Images => 14,
    }
}

// ---- Enum code sets (mirrors style-side-tables-core.mjs) ----

pub(crate) const fn is_gradient_kind(v: u32) -> bool {
    v >= 1 && v <= 6
}
pub(crate) const fn is_gradient_shape(v: u32) -> bool {
    v <= 2
}
pub(crate) const fn is_gradient_size(v: u32) -> bool {
    v <= 5
}
pub(crate) const fn is_shadow_target(v: u32) -> bool {
    v >= 1 && v <= 3
}
pub(crate) const fn is_clip_kind(v: u32) -> bool {
    v >= 1 && v <= 6
}
pub(crate) const fn is_fill_rule(v: u32) -> bool {
    v <= 2
}
pub(crate) const fn is_clip_radius_keyword(v: u32) -> bool {
    v <= 4
}
pub(crate) const fn is_position_keyword(v: u32) -> bool {
    v <= 5
}
pub(crate) const fn is_filter_kind(v: u32) -> bool {
    v >= 1 && v <= 11
}
pub(crate) const fn is_bg_layer_kind(v: u32) -> bool {
    v >= 1 && v <= 4
}
pub(crate) const fn is_bg_size_kind(v: u32) -> bool {
    v <= 4
}
pub(crate) const fn is_bg_repeat(v: u32) -> bool {
    v <= 4
}
pub(crate) const fn is_bg_clip(v: u32) -> bool {
    v <= 4
}
pub(crate) const fn is_bg_origin(v: u32) -> bool {
    v <= 3
}
pub(crate) const fn is_bg_attachment(v: u32) -> bool {
    v <= 3
}
pub(crate) const fn is_grid_axis(v: u32) -> bool {
    v >= 1 && v <= 3
}
pub(crate) const fn is_grid_track_kind(v: u32) -> bool {
    v >= 1 && v <= 9
}
pub(crate) const fn is_grid_repeat_kind(v: u32) -> bool {
    v <= 3
}
pub(crate) const fn is_animation_entry_kind(v: u32) -> bool {
    v >= 1 && v <= 2
}
pub(crate) const fn is_easing_kind(v: u32) -> bool {
    v <= 4
}
pub(crate) const fn is_easing_keyword(v: u32) -> bool {
    v <= 7
}
pub(crate) const fn is_steps_position(v: u32) -> bool {
    v <= 6
}
pub(crate) const fn is_iteration_kind(v: u32) -> bool {
    v <= 2
}
pub(crate) const fn is_animation_direction(v: u32) -> bool {
    v <= 4
}
pub(crate) const fn is_fill_mode(v: u32) -> bool {
    v <= 4
}
pub(crate) const fn is_play_state(v: u32) -> bool {
    v <= 2
}
pub(crate) const fn is_font_style(v: u32) -> bool {
    v <= 3
}
pub(crate) const fn is_white_space(v: u32) -> bool {
    v <= 6
}
pub(crate) const fn is_word_break(v: u32) -> bool {
    v <= 4
}
pub(crate) const fn is_overflow_wrap(v: u32) -> bool {
    v <= 3
}
pub(crate) const fn is_flex_basis_kind(v: u32) -> bool {
    v <= 3
}
pub(crate) const fn is_table_layout(v: u32) -> bool {
    v <= 2
}
pub(crate) const fn is_border_collapse(v: u32) -> bool {
    v <= 2
}
pub(crate) const fn is_caption_side(v: u32) -> bool {
    v <= 4
}
pub(crate) const fn is_empty_cells(v: u32) -> bool {
    v <= 2
}
pub(crate) const fn is_object_fit(v: u32) -> bool {
    v <= 5
}
pub(crate) const fn is_grid_line_kind(v: u32) -> bool {
    v <= 4
}

/// Known bits of the `fontVariantNumericMask` (textExtras).
pub const FONT_VARIANT_NUMERIC_KNOWN: u32 = 0x1ff;
pub const FONT_VARIANT_NORMAL: u32 = 1 << 0;
pub const FONT_VARIANT_LINING: u32 = 1 << 1;
pub const FONT_VARIANT_OLDSTYLE: u32 = 1 << 2;
pub const FONT_VARIANT_PROPORTIONAL: u32 = 1 << 3;
pub const FONT_VARIANT_TABULAR: u32 = 1 << 4;
pub const FONT_VARIANT_DIAGONAL_FRACTIONS: u32 = 1 << 5;
pub const FONT_VARIANT_STACKED_FRACTIONS: u32 = 1 << 6;

pub(crate) const FILTER_KIND_BLUR: u32 = 1;
pub(crate) const FILTER_KIND_HUE_ROTATE: u32 = 9;
pub(crate) const FILTER_KIND_URL: u32 = 10;
pub(crate) const FILTER_KIND_DROP_SHADOW: u32 = 11;
