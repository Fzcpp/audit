//! Font-shaper namespace skeleton (`fs_*`, 15 exports).
//!
//! Export contract source: `crates/audit-font-shaper/src/lib.rs` (standalone
//! 0 imports, 15 function exports + `memory` / `__data_end` / `__heap_base`;
//! no ABI version export). The font shaper is embedded into this crate as an
//! rlib in a later integration step; until then this module only pins the
//! namespace export-name list and its capability bit.

/// Capability bit set in `air_core_capabilities()` once this namespace is linked.
pub const CAPABILITY_BIT: u32 = crate::CAP_FONT;

/// The 15 `fs_*` exports that the unified core must preserve verbatim.
pub const EXPORT_NAMES: &[&str] = &[
    "fs_advance_of",
    "fs_ascender_px",
    "fs_check_shaping",
    "fs_descender_px",
    "fs_fill_advances",
    "fs_font_hash",
    "fs_glyph_bbox",
    "fs_input_capacity",
    "fs_input_ensure_capacity",
    "fs_input_ptr",
    "fs_kern_of",
    "fs_line_height_px",
    "fs_output_ptr",
    "fs_parse_face",
    "fs_units_per_em",
];
