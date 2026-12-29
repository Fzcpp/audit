//! Font-shaper namespace (`fs_*`, 15 exports) linked from `audit-font-shaper`
//! as an `rlib` dependency.
//!
//! Export contract source: `crates/audit-font-shaper/src/lib.rs` (standalone
//! 0 imports, 15 function exports + `memory` / `__data_end` / `__heap_base`;
//! no ABI version export). The kernel's `core_embed` module is re-exported
//! here; [`init`] retains all 15 C ABI exports through LTO and wasm section GC.

pub use audit_font_shaper::core_embed;

/// Capability bit set in `air_core_capabilities()` while this namespace is linked.
pub const CAPABILITY_BIT: u32 = crate::CAP_FONT;

/// The 15 `fs_*` exports that the unified core preserves verbatim.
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

/// Retain every `fs_*` C ABI export in the unified core artifact.
///
/// Delegates to [`core_embed::init`] (this kernel exposes no separate
/// force-link hook; `init` black-boxes all 15 export addresses).
pub fn init() {
    core_embed::init()
}
