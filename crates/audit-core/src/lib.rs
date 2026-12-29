//! Audit unified persistent core (P6, ADR-030).
//!
//! This crate is the single persistent wasm module hosting the layout,
//! style, render-plan and font-shaper namespaces in one linear memory with
//! 0 imports. All kernels are linked as `rlib` path dependencies:
//! `audit-layout-kernel`, `audit-style-kernel`,
//! `audit-render-plan-kernel`, `audit-font-shaper`, and (with Cargo feature
//! `abi-v2`, default off) `audit-hit-kernel`, `audit-svg-kernel` and
//! `audit-anim-kernel`. The namespace modules below re-export each kernel's
//! `core_embed` surface and invoke its `init`/`force_link` hook so every
//! `#[no_mangle]` C ABI export survives LTO and wasm section GC
//! ([`init_linked_namespaces`] is reachable from both core exports).
//!
//! Two ABI profiles exist (M199 §7 dual-artifact compatibility window C1):
//!
//! - **Default (Cargo feature `abi-v2` off): core ABI version 1.** 112
//!   combined exports (109 functions: 2 core + 34 `air_layout_*` + 15
//!   `air_style_*` + 43 `air_render_*` + 15 `fs_*`, plus the linker-generated
//!   `memory` / `__data_end` / `__heap_base`); capabilities `0x7e`.
//!   Committed artifact: `dist/audit_core.wasm` (+ `.wasm.br` twin +
//!   manifest).
//! - **`abi-v2` on: core ABI version 2.** 159 combined exports (156
//!   functions: the 109 v1 functions + 6 additive `air_layout_*` + 9 additive
//!   `air_render_*` + 11 `air_hit_*` + 9 `air_svg_*` + 12 `air_anim_*`, plus
//!   the three linker exports); capabilities `0xffe` (bits 1..11).
//!   Committed artifact: `dist-v2/audit_core.wasm` (+ `.wasm.br` twin +
//!   manifest).
//!
//! `ABI.md` is the union contract for both profiles. Names are preserved
//! verbatim from the standalone crates.

/// Re-export of the `audit-arena` leaf crate: `CoreArena`, constants and the
/// thread-local singleton staging API.
pub mod arena;
pub mod font;
pub mod layout;
pub mod render_plan;
pub mod style;

/// Hit-test namespace (`air_hit_*`, 11 exports), linked under feature `abi-v2`.
#[cfg(feature = "abi-v2")]
pub mod hit;
/// SVG namespace (`air_svg_*`, 9 exports), linked under feature `abi-v2`.
#[cfg(feature = "abi-v2")]
pub mod svg;
/// Animation/transition namespace (`air_anim_*`, 12 exports), linked under
/// feature `abi-v2`.
#[cfg(feature = "abi-v2")]
pub mod anim;

/// Core ABI version returned by [`air_core_abi_version`]: `1` for the default
/// v1 profile, `2` when Cargo feature `abi-v2` is enabled (M211).
#[cfg(not(feature = "abi-v2"))]
pub const ABI_VERSION: u32 = 1;
/// Core ABI version 2 under Cargo feature `abi-v2` (M199 §7, M211).
#[cfg(feature = "abi-v2")]
pub const ABI_VERSION: u32 = 2;

/// Capability bit 0 (0x01) is RESERVED under core ABI versions 1 and 2 and
/// must always be 0; no namespace is assigned to it.
pub const CAP_RESERVED_BIT0: u32 = 1 << 0;
/// Capability bit: the layout namespace is linked (34 `air_layout_*` exports
/// under v1, 40 under abi-v2 with `CAP_TEXT`).
pub const CAP_LAYOUT: u32 = 1 << 1;
/// Capability bit: the style namespace (15 `air_style_*` exports) is linked.
pub const CAP_STYLE: u32 = 1 << 2;
/// Capability bit: the render-plan namespace is linked (43 `air_render_*`
/// exports under v1, 52 under abi-v2 with `CAP_RENDER_EXT`).
pub const CAP_RENDER_PLAN: u32 = 1 << 3;
/// Capability bit: the font-shaper namespace (15 `fs_*` exports) is linked.
pub const CAP_FONT: u32 = 1 << 4;
/// Capability bit: one shared linear memory (`memory`) is exported.
pub const CAP_SHARED_MEMORY: u32 = 1 << 5;
/// Capability bit: the zero-copy arena layout is in use.
pub const CAP_ZERO_COPY_ARENA: u32 = 1 << 6;

/// Core ABI v2 only (bit 7, `0x80`): the 6 additive layout text-output
/// exports (`air_layout_set_text_options`, `air_layout_glyphs_*`,
/// `air_layout_text_out_*`) are linked.
#[cfg(feature = "abi-v2")]
pub const CAP_TEXT: u32 = 1 << 7;
/// Core ABI v2 only (bit 8, `0x100`): the hit-test namespace (11 `air_hit_*`
/// exports) is linked.
#[cfg(feature = "abi-v2")]
pub const CAP_HIT_TEST: u32 = 1 << 8;
/// Core ABI v2 only (bit 9, `0x200`): the SVG namespace (9 `air_svg_*`
/// exports) is linked.
#[cfg(feature = "abi-v2")]
pub const CAP_SVG: u32 = 1 << 9;
/// Core ABI v2 only (bit 10, `0x400`): the animation/transition namespace
/// (12 `air_anim_*` exports) is linked.
#[cfg(feature = "abi-v2")]
pub const CAP_ANIM: u32 = 1 << 10;
/// Core ABI v2 only (bit 11, `0x800`): the 9 additive render-plan exports
/// (`air_render_set_side_tables`, `air_render_clip_table_*`,
/// `air_render_draw_item*`, and the M231 `air_render_text_shadow_count` /
/// `air_render_text_shadow_ptr` output table exports) are linked.
#[cfg(feature = "abi-v2")]
pub const CAP_RENDER_EXT: u32 = 1 << 11;

/// All capability bits defined by core ABI version 1 (0x7e: bits 1..6;
/// bit 0 reserved, bits 7..31 reserved).
#[cfg(not(feature = "abi-v2"))]
pub const KNOWN_CAPABILITIES: u32 = 0x7e;
/// All capability bits defined by core ABI version 2 (0xffe: bits 1..11;
/// bit 0 reserved, bits 12..31 reserved).
#[cfg(feature = "abi-v2")]
pub const KNOWN_CAPABILITIES: u32 = 0xffe;

/// Mask of the four namespace capability bits under core ABI version 1
/// (0x1e: layout, style, render-plan, font).
#[cfg(not(feature = "abi-v2"))]
pub const NAMESPACE_CAPABILITIES: u32 =
    CAP_LAYOUT | CAP_STYLE | CAP_RENDER_PLAN | CAP_FONT;
/// Mask of the seven namespace capability bits under core ABI version 2
/// (0x71e: layout, style, render-plan, font, hit-test, SVG, animation).
#[cfg(feature = "abi-v2")]
pub const NAMESPACE_CAPABILITIES: u32 = CAP_LAYOUT
    | CAP_STYLE
    | CAP_RENDER_PLAN
    | CAP_FONT
    | CAP_HIT_TEST
    | CAP_SVG
    | CAP_ANIM;

/// Capability bits linked into this build under core ABI version 1: the four
/// namespaces, shared linear memory and the zero-copy arena layout (`0x7e`).
#[cfg(not(feature = "abi-v2"))]
pub const LINKED_CAPABILITIES: u32 = CAP_LAYOUT
    | CAP_STYLE
    | CAP_RENDER_PLAN
    | CAP_FONT
    | CAP_SHARED_MEMORY
    | CAP_ZERO_COPY_ARENA;

/// Capability bits linked into this build under core ABI version 2: the seven
/// namespaces, shared linear memory, zero-copy arena and the additive
/// `CAP_TEXT` / `CAP_RENDER_EXT` feature bits (`0xffe`).
#[cfg(feature = "abi-v2")]
pub const LINKED_CAPABILITIES: u32 = CAP_LAYOUT
    | CAP_STYLE
    | CAP_RENDER_PLAN
    | CAP_FONT
    | CAP_SHARED_MEMORY
    | CAP_ZERO_COPY_ARENA
    | CAP_TEXT
    | CAP_HIT_TEST
    | CAP_SVG
    | CAP_ANIM
    | CAP_RENDER_EXT;

const _: () = assert!(LINKED_CAPABILITIES == KNOWN_CAPABILITIES);
const _: () = assert!(LINKED_CAPABILITIES & CAP_RESERVED_BIT0 == 0);

/// The two core ABI exports that must be present in every build.
pub const CORE_EXPORT_NAMES: [&str; 2] = ["air_core_abi_version", "air_core_capabilities"];

/// Retain and initialize all linked namespaces.
///
/// Each namespace module delegates to its embedded kernel's `init` /
/// `force_link` hook, which keeps every `#[no_mangle]` C ABI export live
/// through LTO and wasm section GC. Under feature `abi-v2` the three v2
/// namespaces (hit-test, SVG, animation) are initialized as well. Idempotent.
#[inline(never)]
pub fn init_linked_namespaces() {
    let _ = layout::init();
    style::init();
    let _ = render_plan::init();
    font::init();
    #[cfg(feature = "abi-v2")]
    {
        let _ = hit::init();
        svg::init();
        let _ = anim::init();
    }
}

/// Core ABI version (`1` by default; `2` with Cargo feature `abi-v2`).
///
/// Namespace ABI versions are separate: `air_layout_abi_version` is 2,
/// `air_style_abi_version` is 1, `air_render_abi_version` is 3, the font
/// namespace has no version export, and under `abi-v2`
/// `air_hit_abi_version`, `air_svg_abi_version` and `air_anim_abi_version`
/// are all 1.
#[no_mangle]
pub extern "C" fn air_core_abi_version() -> u32 {
    init_linked_namespaces();
    ABI_VERSION
}

/// Bitmask of linked namespaces (see [`CAP_LAYOUT`], [`CAP_STYLE`],
/// [`CAP_RENDER_PLAN`], [`CAP_FONT`], [`CAP_SHARED_MEMORY`],
/// [`CAP_ZERO_COPY_ARENA`], plus the `abi-v2` bits [`CAP_TEXT`],
/// [`CAP_HIT_TEST`], [`CAP_SVG`], [`CAP_ANIM`], [`CAP_RENDER_EXT`]; bit 0 is
/// reserved and higher bits are reserved). Returns `0x7e` under core ABI v1
/// and `0xffe` under core ABI v2.
#[no_mangle]
pub extern "C" fn air_core_capabilities() -> u32 {
    init_linked_namespaces();
    LINKED_CAPABILITIES
}
