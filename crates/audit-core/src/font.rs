//! Font-shaper namespace (`fs_*`, 15 exports by default and under core ABI
//! v2–v4; 18 under Cargo feature `abi-v5`, which also enables the font
//! kernel's `atlas-plan` feature: 15 + 3 `fs_atlas_plan*` exports) linked from
//! `audit-font-shaper` as an `rlib` dependency.
//!
//! Export contract source: `crates/audit-font-shaper/src/lib.rs` (standalone
//! 0 imports, 15 function exports + `memory` / `__data_end` / `__heap_base`;
//! no ABI version export; the default-off `atlas-plan` feature adds the 3
//! `fs_atlas_plan*` exports). The kernel's `core_embed` module is re-exported
//! here; [`init`] retains all active C ABI exports through LTO and wasm
//! section GC.

pub use audit_font_shaper::core_embed;

/// Capability bit set in `air_core_capabilities()` while this namespace is linked.
pub const CAPABILITY_BIT: u32 = crate::CAP_FONT;

/// The 15 `fs_*` exports that the unified core preserves verbatim under core
/// ABI v1–v4.
#[cfg(not(feature = "abi-v5"))]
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

/// The 18 `fs_*` exports under core ABI v5: the 15 v1 exports plus the 3
/// M395 `atlas-plan` exports (`fs_atlas_plan`, `fs_atlas_plan_output_ptr`,
/// `fs_atlas_plan_output_len`).
#[cfg(feature = "abi-v5")]
pub const EXPORT_NAMES: &[&str] = &[
    "fs_advance_of",
    "fs_ascender_px",
    "fs_atlas_plan",
    "fs_atlas_plan_output_len",
    "fs_atlas_plan_output_ptr",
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

/// Core ABI v5 feature capability bit for the 3 additive `fs_atlas_plan*`
/// exports (bit 21, `CAP_FONT_ATLAS_PLAN` 0x200000).
#[cfg(feature = "abi-v5")]
pub const ATLAS_PLAN_CAPABILITY_BIT: u32 = crate::CAP_FONT_ATLAS_PLAN;

/// Retain every active `fs_*` C ABI export in the unified core artifact.
///
/// Delegates to [`core_embed::init`] (this kernel exposes no separate
/// force-link hook; `init` black-boxes all 15 export addresses, or 18 with
/// `atlas-plan`).
pub fn init() {
    core_embed::init()
}
