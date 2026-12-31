//! Audit unified persistent core (P6, ADR-030).
//!
//! This crate is the single persistent wasm module hosting the layout,
//! style, render-plan, font-shaper, hit-test, SVG and animation namespaces in
//! one linear memory with 0 imports. All kernels are linked as `rlib` path
//! dependencies: `audit-layout-kernel`, `audit-style-kernel`,
//! `audit-render-plan-kernel`, `audit-font-shaper`, `audit-hit-kernel`,
//! `audit-svg-kernel`, `audit-anim-kernel` and the `audit-arena` leaf. The
//! namespace modules below re-export each kernel's `core_embed` surface and
//! invoke its `init`/`force_link` hook so every `#[no_mangle]` C ABI export
//! survives LTO and wasm section GC ([`init_linked_namespaces`] is reachable
//! from both core exports).
//!
//! The crate has a single unified build profile — **core ABI version 5** —
//! selected directly through the `[dependencies]` feature lists in
//! `Cargo.toml` (no audit-core Cargo features; `default = []`). The retired
//! numeric meta-features `abi-v2`, `abi-v3`, `abi-v4` and `abi-v5` no longer
//! exist: every build of this crate compiles the unified core surface below.
//!
//! - 300 combined exports (297 functions: 2 core + 7 `air_arena_*` + 54
//!   `air_layout_*` + 77 `air_style_*` + 101 `air_render_*` + 18 `fs_*` + 11
//!   `air_hit_*` + 15 `air_svg_*` + 12 `air_anim_*`, plus the linker-generated
//!   `memory` / `__data_end` / `__heap_base`); capabilities `0x7ffffffe`
//!   (bits 1..30). Committed artifact: `dist-v5/audit_core.wasm` (+ `.wasm.br`
//!   twin + manifest).
//!
//! `ABI.md` is the contract for the unified core surface. Names are
//! preserved verbatim from the standalone crates.

/// Re-export of the `audit-arena` leaf crate: `CoreArena`, constants and the
/// thread-local singleton staging API.
pub mod arena;
pub mod font;
pub mod layout;
pub mod render_plan;
pub mod style;

/// Handoff registry namespace (`air_arena_*`, 7 exports).
pub mod arena_handoff;
/// Hit-test namespace (`air_hit_*`, 11 exports).
pub mod hit;
/// SVG namespace (`air_svg_*`, 15 exports: 9 base + 6 `svg-query`).
pub mod svg;
/// Animation/transition namespace (`air_anim_*`, 12 exports).
pub mod anim;

/// Core ABI version returned by [`air_core_abi_version`]: always `5` for the
/// unified core.
pub const ABI_VERSION: u32 = 5;

/// Capability bit 0 (0x01) is RESERVED and must always be 0; no namespace is
/// assigned to it.
pub const CAP_RESERVED_BIT0: u32 = 1 << 0;
/// Capability bit: the layout namespace is linked (54 `air_layout_*` exports).
pub const CAP_LAYOUT: u32 = 1 << 1;
/// Capability bit: the style namespace is linked (77 `air_style_*` exports).
pub const CAP_STYLE: u32 = 1 << 2;
/// Capability bit: the render-plan namespace is linked (101 `air_render_*`
/// exports).
pub const CAP_RENDER_PLAN: u32 = 1 << 3;
/// Capability bit: the font-shaper namespace is linked (18 `fs_*` exports).
pub const CAP_FONT: u32 = 1 << 4;
/// Capability bit: one shared linear memory (`memory`) is exported.
pub const CAP_SHARED_MEMORY: u32 = 1 << 5;
/// Capability bit: the zero-copy arena layout is in use.
pub const CAP_ZERO_COPY_ARENA: u32 = 1 << 6;

/// Bit 7 (`0x80`): the 6 additive layout text-output exports
/// (`air_layout_set_text_options`, `air_layout_glyphs_*`,
/// `air_layout_text_out_*`) are linked.
pub const CAP_TEXT: u32 = 1 << 7;
/// Bit 8 (`0x100`): the hit-test namespace (11 `air_hit_*` exports) is linked.
pub const CAP_HIT_TEST: u32 = 1 << 8;
/// Bit 9 (`0x200`): the SVG namespace (15 `air_svg_*` exports) is linked.
pub const CAP_SVG: u32 = 1 << 9;
/// Bit 10 (`0x400`): the animation/transition namespace (12 `air_anim_*`
/// exports) is linked.
pub const CAP_ANIM: u32 = 1 << 10;
/// Bit 11 (`0x800`): the 9 additive render-plan exports
/// (`air_render_set_side_tables`, `air_render_clip_table_*`,
/// `air_render_draw_item*`, and the M231 `air_render_text_shadow_count` /
/// `air_render_text_shadow_ptr` output table exports) are linked.
pub const CAP_RENDER_EXT: u32 = 1 << 11;

/// Bit 12 (`0x1000`): the 7 `air_arena_*` handoff registry exports
/// (`src/arena_handoff.rs`) and the 9 kernel handoff segment exports (layout
/// +4, style +2, render-plan +3) are linked.
pub const CAP_ARENA_HANDOFF: u32 = 1 << 12;

/// Bit 13 (`0x2000`): the 13 additive render-plan S2e filters/groups exports
/// (M297 render `abi-v4`: `air_render_set_blend`, the group table trio and
/// the 9 filter-state descriptor table exports) are linked.
pub const CAP_RENDER_FILTERS_GROUPS: u32 = 1 << 13;
/// Bit 14 (`0x4000`): the 5 additive render-plan S2d resources/image-item
/// exports (M335 render `abi-v5`: `air_render_resource_stride_u32`,
/// `air_render_set_resources`, `air_render_image_item_count` / `_ptr` /
/// `_stride_floats`) are linked.
pub const CAP_RENDER_RESOURCES: u32 = 1 << 14;

/// Bit 15 (`0x8000`): the 4 additive render-plan S2f context/background-layer
/// exports (M378 render `abi-v6`: `air_render_set_context`,
/// `air_render_bg_layer_info_count` / `_ptr` / `_stride_floats`) are linked.
pub const CAP_RENDER_S2F_CONTEXT: u32 = 1 << 15;
/// Bit 16 (`0x10000`): the 3 additive render-plan S2i Stage B instance-range
/// exports (M381 render `abi-v7`: `air_render_item_instance_range_count` /
/// `_ptr` / `_stride_u32`) are linked.
pub const CAP_RENDER_S2I_INSTANCE_RANGE: u32 = 1 << 16;
/// Bit 17 (`0x20000`): the 2 additive render-plan GEOM-1 clip-path exports
/// (M390 render `abi-v8`: `air_render_clip_refbox_stride_u32`,
/// `air_render_set_clip_refbox`) are linked.
pub const CAP_RENDER_GEOM_CLIP: u32 = 1 << 17;
/// Bit 18 (`0x40000`): the 5 additive layout text-layout exports (M389
/// `text-layout-v1`: `air_layout_text_abi_version`,
/// `air_layout_text_cluster_boundaries`,
/// `air_layout_text_break_opportunities`, `air_layout_text_kinsoku_intervals`,
/// `air_layout_text_measure`) are linked.
pub const CAP_LAYOUT_TEXT: u32 = 1 << 18;
/// Bit 19 (`0x80000`): the 8 additive style selector-parse exports (M392
/// `selector-parse`: `air_style_selector_abi_version`,
/// `air_style_selector_parse`, `air_style_selector_program_ptr` / `_len`,
/// `air_style_selector_error_code` / `_position` / `_message_ptr` / `_len`)
/// are linked.
pub const CAP_STYLE_SELECTOR_PARSE: u32 = 1 << 19;
/// Bit 20 (`0x100000`): the 6 additive SVG query exports (M393 `svg-query`:
/// `air_svg_query_abi_version`, `air_svg_query_input_ensure`,
/// `air_svg_query_last_status`, `air_svg_query_output_len`,
/// `air_svg_query_output_ptr`, `air_svg_query_run`) are linked.
pub const CAP_SVG_QUERY: u32 = 1 << 20;
/// Bit 21 (`0x200000`): the 3 additive font-shaper atlas-plan exports (M395
/// `atlas-plan`: `fs_atlas_plan`, `fs_atlas_plan_output_ptr`,
/// `fs_atlas_plan_output_len`) are linked.
pub const CAP_FONT_ATLAS_PLAN: u32 = 1 << 21;
/// Bit 22 (`0x400000`): the 3 additive render-plan COMP-1 phase 2 composed
/// filter-matrix exports (M415 render `abi-v9`: `air_render_filter_matrix_count`,
/// `air_render_filter_matrix_ptr`, `air_render_filter_matrix_stride_floats`)
/// are linked.
pub const CAP_RENDER_FILTER_MATRIX: u32 = 1 << 22;
/// Bit 23 (`0x800000`): the 3 additive render-plan GEOM-2 G2-b
/// background-layer geometry exports (M424 render `abi-v10`:
/// `air_render_bg_geometry_count`, `air_render_bg_geometry_ptr`,
/// `air_render_bg_geometry_stride_floats`) are linked.
pub const CAP_RENDER_BG_GEOMETRY: u32 = 1 << 23;
/// Bit 24 (`0x1000000`): the 4 additive layout `sticky-v1` sticky displacement
/// exports (M423: `air_layout_sticky_set_scroll`, `air_layout_sticky_disp_count`,
/// `air_layout_sticky_disp_ptr`, `air_layout_sticky_disp_stride_u32`) are
/// linked.
pub const CAP_LAYOUT_STICKY_V1: u32 = 1 << 24;
/// Bit 25 (`0x2000000`): the 5 additive style `selector-query` VNODE-1b
/// exports (M432: `air_style_selector_query_abi_version`,
/// `air_style_selector_query_program_ensure`, `air_style_selector_query`,
/// `air_style_selector_query_result_count`,
/// `air_style_selector_query_result_ptr`) are linked.
pub const CAP_STYLE_SELECTOR_QUERY: u32 = 1 << 25;
/// Bit 26 (`0x4000000`): the 3 additive render-plan COMP-1a per-step
/// filter-matrix exports (M478 render `abi-v11`:
/// `air_render_filter_step_matrix_count`, `_ptr`, `_stride_floats`) are
/// linked.
pub const CAP_RENDER_FILTER_STEP_MATRIX: u32 = 1 << 26;
/// Bit 27 (`0x8000000`): the 3 additive render-plan COMP-1b conic
/// procedural-params exports (M488 render `abi-v12`:
/// `air_render_bg_conic_count`, `_ptr`, `_stride_floats`) are linked.
pub const CAP_RENDER_BG_CONIC: u32 = 1 << 27;
/// Bit 28 (`0x10000000`): the 7 additive render-plan COMP-1d group paint
/// bounds / outsets exports (M506 render `abi-v13`:
/// `air_render_group_bounds_abi_version`, `air_render_group_shadow_outset`,
/// `air_render_group_blur_outset`, `air_render_group_bounds_in_stride_floats`,
/// `air_render_group_bounds_out_stride_floats`,
/// `air_render_group_bounds_compute`, `air_render_group_bounds_max_dimension`)
/// are linked.
pub const CAP_RENDER_GROUP_BOUNDS: u32 = 1 << 28;
/// Bit 29 (`0x20000000`): the 11 additive style `values-parse` PARSE-1d
/// exports (M489: `air_style_value_abi_version`, `air_style_value_parse_length`,
/// `air_style_value_parse_color`, `air_style_value_parse_filter`,
/// `air_style_value_parse_transform`, `air_style_value_result_ptr`,
/// `air_style_value_result_count`, `air_style_value_result_stride`,
/// `air_style_value_text_ptr`, `air_style_value_text_len`,
/// `air_style_value_error_code`) are linked.
pub const CAP_STYLE_VALUES_PARSE: u32 = 1 << 29;
/// Bit 30 (`0x40000000`): the 11 additive style `inline-parse` PARSE-1c
/// exports (M501: `air_style_inline_abi_version`,
/// `air_style_inline_parse_css_text`, `air_style_inline_set_property`,
/// `air_style_inline_validate_longhand`, `air_style_inline_is_dynamic`,
/// `air_style_inline_entry_count`, `air_style_inline_entry_stride_u32`,
/// `air_style_inline_entry_ptr`, `air_style_inline_text_pool_ptr`,
/// `air_style_inline_text_pool_len`, `air_style_inline_error_code`) are
/// linked.
pub const CAP_STYLE_INLINE_PARSE: u32 = 1 << 30;

/// All capability bits defined by the unified core ABI version 5
/// (`0x7ffffffe`: bits 1..30; bit 0 reserved, bit 31 reserved).
pub const KNOWN_CAPABILITIES: u32 = 0x7ffffffe;

/// Mask of the seven namespace capability bits (`0x71e`: layout, style,
/// render-plan, font, hit-test, SVG, animation). `CAP_ARENA_HANDOFF`,
/// `CAP_RENDER_FILTERS_GROUPS`, `CAP_RENDER_RESOURCES` and the sixteen v5
/// bits are feature bits, not namespace bits, so the mask stays `0x71e`.
pub const NAMESPACE_CAPABILITIES: u32 = CAP_LAYOUT
    | CAP_STYLE
    | CAP_RENDER_PLAN
    | CAP_FONT
    | CAP_HIT_TEST
    | CAP_SVG
    | CAP_ANIM;

/// Capability bits linked into this build: every v4 bit plus the 16 v5
/// feature bits (`CAP_RENDER_S2F_CONTEXT` bit 15,
/// `CAP_RENDER_S2I_INSTANCE_RANGE` bit 16, `CAP_RENDER_GEOM_CLIP` bit 17,
/// `CAP_LAYOUT_TEXT` bit 18, `CAP_STYLE_SELECTOR_PARSE` bit 19,
/// `CAP_SVG_QUERY` bit 20, `CAP_FONT_ATLAS_PLAN` bit 21,
/// `CAP_RENDER_FILTER_MATRIX` bit 22, `CAP_RENDER_BG_GEOMETRY` bit 23,
/// `CAP_LAYOUT_STICKY_V1` bit 24, `CAP_STYLE_SELECTOR_QUERY` bit 25,
/// `CAP_RENDER_FILTER_STEP_MATRIX` bit 26, `CAP_RENDER_BG_CONIC` bit 27,
/// `CAP_RENDER_GROUP_BOUNDS` bit 28, `CAP_STYLE_VALUES_PARSE` bit 29,
/// `CAP_STYLE_INLINE_PARSE` bit 30) = `0x7ffffffe`.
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
    | CAP_RENDER_EXT
    | CAP_ARENA_HANDOFF
    | CAP_RENDER_FILTERS_GROUPS
    | CAP_RENDER_RESOURCES
    | CAP_RENDER_S2F_CONTEXT
    | CAP_RENDER_S2I_INSTANCE_RANGE
    | CAP_RENDER_GEOM_CLIP
    | CAP_LAYOUT_TEXT
    | CAP_STYLE_SELECTOR_PARSE
    | CAP_SVG_QUERY
    | CAP_FONT_ATLAS_PLAN
    | CAP_RENDER_FILTER_MATRIX
    | CAP_RENDER_BG_GEOMETRY
    | CAP_LAYOUT_STICKY_V1
    | CAP_STYLE_SELECTOR_QUERY
    | CAP_RENDER_FILTER_STEP_MATRIX
    | CAP_RENDER_BG_CONIC
    | CAP_RENDER_GROUP_BOUNDS
    | CAP_STYLE_VALUES_PARSE
    | CAP_STYLE_INLINE_PARSE;

const _: () = assert!(LINKED_CAPABILITIES == KNOWN_CAPABILITIES);
const _: () = assert!(LINKED_CAPABILITIES & CAP_RESERVED_BIT0 == 0);

/// The two core ABI exports that must be present in every build.
pub const CORE_EXPORT_NAMES: [&str; 2] = ["air_core_abi_version", "air_core_capabilities"];

/// Retain and initialize all linked namespaces.
///
/// Each namespace module delegates to its embedded kernel's `init` /
/// `force_link` hook, which keeps every `#[no_mangle]` C ABI export live
/// through LTO and wasm section GC. Idempotent.
#[inline(never)]
pub fn init_linked_namespaces() {
    let _ = layout::init();
    style::init();
    let _ = render_plan::init();
    font::init();
    let _ = hit::init();
    svg::init();
    let _ = anim::init();
    arena_handoff::init();
}

/// Core ABI version (`5` for the unified core).
///
/// Namespace ABI versions are separate: `air_layout_abi_version` is 2,
/// `air_style_abi_version` is 1, `air_render_abi_version` is 3, the font
/// namespace has no version export, `air_hit_abi_version`,
/// `air_svg_abi_version` and `air_anim_abi_version` are all 1, and
/// `air_arena_handoff_abi_version` is 1. The additive kernel slices keep
/// their own slice version exports: `air_layout_text_abi_version` is 1
/// (`text-layout-v1`), `air_style_selector_abi_version` is 1
/// (`selector-parse`), `air_style_selector_query_abi_version` is 1
/// (`selector-query`) and `air_svg_query_abi_version` is 1 (`svg-query`);
/// the `sticky-v1` slice has no version export.
#[no_mangle]
pub extern "C" fn air_core_abi_version() -> u32 {
    init_linked_namespaces();
    ABI_VERSION
}

/// Bitmask of linked namespaces and feature slices (see [`CAP_LAYOUT`],
/// [`CAP_STYLE`], [`CAP_RENDER_PLAN`], [`CAP_FONT`], [`CAP_SHARED_MEMORY`],
/// [`CAP_ZERO_COPY_ARENA`], plus the feature bits [`CAP_TEXT`],
/// [`CAP_HIT_TEST`], [`CAP_SVG`], [`CAP_ANIM`], [`CAP_RENDER_EXT`],
/// [`CAP_ARENA_HANDOFF`], [`CAP_RENDER_FILTERS_GROUPS`],
/// [`CAP_RENDER_RESOURCES`], [`CAP_RENDER_S2F_CONTEXT`],
/// [`CAP_RENDER_S2I_INSTANCE_RANGE`], [`CAP_RENDER_GEOM_CLIP`],
/// [`CAP_LAYOUT_TEXT`], [`CAP_STYLE_SELECTOR_PARSE`], [`CAP_SVG_QUERY`],
/// [`CAP_FONT_ATLAS_PLAN`], [`CAP_RENDER_FILTER_MATRIX`],
/// [`CAP_RENDER_BG_GEOMETRY`], [`CAP_LAYOUT_STICKY_V1`],
/// [`CAP_STYLE_SELECTOR_QUERY`], [`CAP_RENDER_FILTER_STEP_MATRIX`],
/// [`CAP_RENDER_BG_CONIC`], [`CAP_RENDER_GROUP_BOUNDS`],
/// [`CAP_STYLE_VALUES_PARSE`], [`CAP_STYLE_INLINE_PARSE`]; bit 0 is reserved
/// and higher bits are reserved). Returns `0x7ffffffe`.
#[no_mangle]
pub extern "C" fn air_core_capabilities() -> u32 {
    init_linked_namespaces();
    LINKED_CAPABILITIES
}
