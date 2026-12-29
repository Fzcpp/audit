//! Audit unified persistent core — bootstrap skeleton (P6, ADR-030).
//!
//! This crate is the single persistent wasm module that will host the
//! layout, style, render-plan and font-shaper namespaces in one linear
//! memory with 0 imports. The bootstrap build links no namespace yet: it
//! exports only the core ABI ([`air_core_abi_version`],
//! [`air_core_capabilities`]) plus the linker-generated `memory` /
//! `__data_end` / `__heap_base`.
//!
//! `ABI.md` is the union contract: 109 exports (2 core + 34 `air_layout_*` +
//! 15 `air_style_*` + 43 `air_render_*` + 15 `fs_*`), names preserved
//! verbatim from the four standalone crates. The namespace modules below
//! pin each namespace's export-name list and capability bit; their exports
//! are wired in when the four crates are embedded as rlib dependencies.

pub mod font;
pub mod layout;
pub mod render_plan;
pub mod style;

/// Core ABI version returned by [`air_core_abi_version`].
pub const ABI_VERSION: u32 = 1;

/// Capability bit: the layout namespace (34 `air_layout_*` exports) is linked.
pub const CAP_LAYOUT: u32 = 1 << 0;
/// Capability bit: the style namespace (15 `air_style_*` exports) is linked.
pub const CAP_STYLE: u32 = 1 << 1;
/// Capability bit: the render-plan namespace (43 `air_render_*` exports) is linked.
pub const CAP_RENDER_PLAN: u32 = 1 << 2;
/// Capability bit: the font-shaper namespace (15 `fs_*` exports) is linked.
pub const CAP_FONT: u32 = 1 << 3;

/// All capability bits defined by core ABI version 1 (0x0f).
pub const KNOWN_CAPABILITIES: u32 = CAP_LAYOUT | CAP_STYLE | CAP_RENDER_PLAN | CAP_FONT;

/// Capability bits linked into this build.
///
/// The bootstrap skeleton links no namespace yet, so this is 0. Each
/// namespace integration adds its bit once all of its exports are present.
pub const LINKED_CAPABILITIES: u32 = 0;

/// The two core ABI exports that must be present in every build.
pub const CORE_EXPORT_NAMES: [&str; 2] = ["air_core_abi_version", "air_core_capabilities"];

/// Core ABI version 1.
///
/// Namespace ABI versions are separate: `air_layout_abi_version` is 2,
/// `air_style_abi_version` is 1, `air_render_abi_version` is 3, and the font
/// namespace has no version export.
#[no_mangle]
pub extern "C" fn air_core_abi_version() -> u32 {
    ABI_VERSION
}

/// Bitmask of linked namespaces (see [`CAP_LAYOUT`], [`CAP_STYLE`],
/// [`CAP_RENDER_PLAN`], [`CAP_FONT`]). Bootstrap returns 0.
#[no_mangle]
pub extern "C" fn air_core_capabilities() -> u32 {
    LINKED_CAPABILITIES
}
