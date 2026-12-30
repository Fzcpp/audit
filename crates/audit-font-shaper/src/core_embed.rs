//! `rlib` embedding surface for `audit-core`.
//!
//! This crate builds as a standalone `cdylib` (18 wasm exports: 15 `fs_*`
//! functions plus the linker-generated `memory`, `__data_end` and `__heap_base`;
//! 0 imports) and as an `rlib` dependency. When `audit-core` links this crate
//! as an `rlib`, it should call [`init`] from its own `cdylib` root: taking the
//! address of every exported entry point keeps all 15 `#[no_mangle]` functions
//! in the link even under LTO and `--gc-sections`.
//!
//! Input staging lives in the shared `audit-arena` thread-local singleton's
//! Font slot (slot 0, 64-byte aligned, 64 MiB fail-closed total cap); the
//! resident engine state stays in the crate-local thread-local `ENGINE`
//! `RefCell`. No `static mut` globals exist, so linking several kernels into
//! one core cannot collide on font symbols or globals, and the kernels share one
//! arena per thread.
//!
//! This module adds no `#[no_mangle]` symbol, linear memory, allocator or panic
//! handler, so embedding does not introduce duplicate symbols or a second
//! memory; the unified wasm keeps the single memory emitted by the root crate's
//! linker.

pub use crate::shaper::FaceMetrics;
pub use crate::{
    fnv1a_32, is_combining_mark_or_variation_selector, kern_table_kern_units, Engine,
    GlyphBBoxCode, ShaperError, ShapingCode, MAX_INPUT_CAPACITY,
};

/// Namespace label for this kernel in the unified core ABI.
pub const NAMESPACE: &str = "font";

/// Number of `fs_*` functions exported by this kernel.
///
/// 15 with the default feature set; 18 when the additive default-off
/// `atlas-plan` feature is enabled (M395: `fs_atlas_plan`,
/// `fs_atlas_plan_output_ptr`, `fs_atlas_plan_output_len`; M396 wires them
/// into this embedding surface for core ABI v5).
#[cfg(not(feature = "atlas-plan"))]
pub const EXPORT_COUNT: usize = 15;
/// Number of `fs_*` functions exported with `--features atlas-plan` (15 + 3
/// `fs_atlas_plan*` exports).
#[cfg(feature = "atlas-plan")]
pub const EXPORT_COUNT: usize = 18;

/// All `fs_*` ABI export names in the order [`init`] force-links them.
#[cfg(not(feature = "atlas-plan"))]
pub const EXPORTS: [&str; EXPORT_COUNT] = [
    "fs_input_ptr",
    "fs_input_capacity",
    "fs_input_ensure_capacity",
    "fs_parse_face",
    "fs_units_per_em",
    "fs_font_hash",
    "fs_ascender_px",
    "fs_descender_px",
    "fs_line_height_px",
    "fs_advance_of",
    "fs_kern_of",
    "fs_glyph_bbox",
    "fs_output_ptr",
    "fs_fill_advances",
    "fs_check_shaping",
];

/// All `fs_*` ABI export names with the additive `atlas-plan` feature: the
/// 15 base names plus the 3 `fs_atlas_plan*` shelf-packing planner exports.
#[cfg(feature = "atlas-plan")]
pub const EXPORTS: [&str; EXPORT_COUNT] = [
    "fs_input_ptr",
    "fs_input_capacity",
    "fs_input_ensure_capacity",
    "fs_parse_face",
    "fs_units_per_em",
    "fs_font_hash",
    "fs_ascender_px",
    "fs_descender_px",
    "fs_line_height_px",
    "fs_advance_of",
    "fs_kern_of",
    "fs_glyph_bbox",
    "fs_output_ptr",
    "fs_fill_advances",
    "fs_check_shaping",
    "fs_atlas_plan",
    "fs_atlas_plan_output_ptr",
    "fs_atlas_plan_output_len",
];

/// Re-exports of the 15 `#[no_mangle] extern "C"` ABI functions (18 with the
/// additive default-off `atlas-plan` feature).
pub mod exports {
    pub use crate::{
        fs_advance_of, fs_ascender_px, fs_check_shaping, fs_descender_px, fs_fill_advances,
        fs_font_hash, fs_glyph_bbox, fs_input_capacity, fs_input_ensure_capacity, fs_input_ptr,
        fs_kern_of, fs_line_height_px, fs_output_ptr, fs_parse_face, fs_units_per_em,
    };
    #[cfg(feature = "atlas-plan")]
    pub use crate::atlas_plan::{fs_atlas_plan, fs_atlas_plan_output_len, fs_atlas_plan_output_ptr};
}

/// Force-link every `fs_*` export when this crate is linked as an `rlib`.
///
/// Safe to call more than once; it performs no initialization and leaves the
/// shared engine state untouched. With the additive `atlas-plan` feature the
/// 3 `fs_atlas_plan*` planner exports are retained as well.
pub fn init() {
    use std::hint::black_box;
    black_box(exports::fs_input_ptr as extern "C" fn() -> *mut u8);
    black_box(exports::fs_input_capacity as extern "C" fn() -> u32);
    black_box(exports::fs_input_ensure_capacity as extern "C" fn(u32) -> *mut u8);
    black_box(exports::fs_parse_face as extern "C" fn(u32, f32) -> i32);
    black_box(exports::fs_units_per_em as extern "C" fn() -> u32);
    black_box(exports::fs_font_hash as extern "C" fn() -> u32);
    black_box(exports::fs_ascender_px as extern "C" fn() -> f32);
    black_box(exports::fs_descender_px as extern "C" fn() -> f32);
    black_box(exports::fs_line_height_px as extern "C" fn() -> f32);
    black_box(exports::fs_advance_of as extern "C" fn(u32) -> f32);
    black_box(exports::fs_kern_of as extern "C" fn(u32, u32) -> f32);
    black_box(exports::fs_glyph_bbox as extern "C" fn(u32) -> i32);
    black_box(exports::fs_output_ptr as extern "C" fn() -> *mut f32);
    black_box(exports::fs_fill_advances as extern "C" fn(u32) -> u32);
    black_box(exports::fs_check_shaping as extern "C" fn(u32) -> i32);
    #[cfg(feature = "atlas-plan")]
    {
        black_box(
            exports::fs_atlas_plan as extern "C" fn(u32, u32, u32, u32, u32, u32) -> i32,
        );
        black_box(exports::fs_atlas_plan_output_ptr as extern "C" fn() -> *mut u32);
        black_box(exports::fs_atlas_plan_output_len as extern "C" fn() -> u32);
    }
}
