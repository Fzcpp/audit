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
//! Five ABI profiles exist (M199 §7 dual-artifact compatibility window C1;
//! M251 adds core ABI v3; M367 adds the aggregated core ABI v4; M396 adds the
//! aggregated core ABI v5):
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
//! - **`abi-v3` on (implies `abi-v2`): core ABI version 3.** 178 combined
//!   exports (175 functions: the 156 v2 functions + 7 `air_arena_*` handoff
//!   registry exports + 4 `air_layout_*` + 2 `air_style_*` handoff + 3
//!   `air_style_content_*` content-info (SCT1) exports + 3 `air_render_*`
//!   handoff segment exports, plus the three linker exports); capabilities
//!   `0x1ffe` (bits 1..12, bit 12 `CAP_ARENA_HANDOFF`). The 3 content-info
//!   exports are a tolerated optional additive group: the base 172-function
//!   / 175-export surface remains valid in the strict gates (M289). Committed
//!   artifact: `dist-v3/audit_core.wasm` (+ `.wasm.br` twin + manifest).
//! - **`abi-v4` on (implies `abi-v3`): core ABI version 4 (M367, M348
//!   survey).** 196 combined exports (193 functions: the 175 v3 functions +
//!   13 S2e `air_render_*` filters/groups exports + 5 S2d `air_render_*`
//!   resources/image-item exports = 73 render functions, plus the three
//!   linker exports); capabilities `0x7ffe` (bits 1..14: the v3 bits plus
//!   bit 13 `CAP_RENDER_FILTERS_GROUPS` 0x2000 and bit 14
//!   `CAP_RENDER_RESOURCES` 0x4000). Exact single surface: the 3 style
//!   content-info exports are required (style 20). Committed artifact:
//!   `dist-v4/audit_core.wasm` (+ `.wasm.br` twin + manifest).
//! - **`abi-v5` on (implies `abi-v4`): core ABI version 5 (M396; M439
//!   aggregates render `abi-v10`; M456 adds layout `sticky-v1` and style
//!   `selector-query`; M518 aggregates render `abi-v13` and style
//!   `values-parse` + `inline-parse`; M531 adds style `clip-geometry-box`;
//!   M545 links style `values-parse-ext` + `inline-parse-ext` and drops the
//!   `clip-parse-box-probe` test probe).**
//!   300 combined exports (297 functions: the 193 v4 functions + 4 S2f
//!   `air_render_*` context/bg-layer exports (render `abi-v6`) + 3 S2i Stage B
//!   `air_render_*` instance-range exports (render `abi-v7`) + 2 GEOM-1
//!   `air_render_*` clip-refbox exports (render `abi-v8`) + 3 COMP-1
//!   `air_render_*` filter-matrix exports (render `abi-v9`) + 3 GEOM-2
//!   `air_render_*` bg-geometry exports (render `abi-v10`) + 3 COMP-1a
//!   filter-step-matrix exports (render `abi-v11`) + 3 COMP-1b bg-conic
//!   exports (render `abi-v12`) + 7 COMP-1d group-bounds exports (render
//!   `abi-v13`) = 101 render functions + 5 `air_layout_text_*` text-layout
//!   exports + 4 `air_layout_sticky_*` sticky-v1 exports + 1
//!   `air_layout_set_math_expressions` math-expr-v1 export = 54 layout functions
//!   + 8 `air_style_selector_*` selector-parse exports + 5
//!   `air_style_selector_query_*` selector-query exports + 11
//!   `air_style_value_*` values-parse exports + 9 `air_style_value_parse_*`
//!   values-parse-ext exports + 11 `air_style_inline_*` inline-parse exports
//!   + 3 `air_style_inline_serialize_*` inline-parse-ext exports + 2
//!   `air_style_clip_refbox_map_*` clip-geometry-box map exports (the
//!   `air_style_clip_parse_box_kind` probe is behind `clip-parse-box-probe`
//!   and not compiled into the core) + 8 `air_style_extras_*` /
//!   `air_style_custom_props_*` computed-extras SCX1/SCR1 exports = 77 style
//!   functions + 6 `air_svg_query_*`
//!   query exports = 15 SVG
//!   functions + 3 `fs_atlas_plan*` atlas-plan exports = 18 font functions,
//!   plus the three linker exports); capabilities `0x7ffffffe` (bits 1..30:
//!   the v4 bits plus bit 15 `CAP_RENDER_S2F_CONTEXT` 0x8000, bit 16
//!   `CAP_RENDER_S2I_INSTANCE_RANGE` 0x10000, bit 17 `CAP_RENDER_GEOM_CLIP`
//!   0x20000, bit 18 `CAP_LAYOUT_TEXT` 0x40000, bit 19
//!   `CAP_STYLE_SELECTOR_PARSE` 0x80000, bit 20 `CAP_SVG_QUERY` 0x100000, bit
//!   21 `CAP_FONT_ATLAS_PLAN` 0x200000, bit 22 `CAP_RENDER_FILTER_MATRIX`
//!   0x400000, bit 23 `CAP_RENDER_BG_GEOMETRY` 0x800000, bit 24
//!   `CAP_LAYOUT_STICKY_V1` 0x1000000, bit 25 `CAP_STYLE_SELECTOR_QUERY`
//!   0x2000000, bit 26 `CAP_RENDER_FILTER_STEP_MATRIX` 0x4000000, bit 27
//!   `CAP_RENDER_BG_CONIC` 0x8000000, bit 28 `CAP_RENDER_GROUP_BOUNDS`
//!   0x10000000, bit 29 `CAP_STYLE_VALUES_PARSE` 0x20000000 and bit 30
//!   `CAP_STYLE_INLINE_PARSE` 0x40000000; the values-parse-ext and
//!   inline-parse-ext exports fold under bits 29/30 and the 2 clip-geometry-box
//!   map exports fold under `CAP_STYLE`). Exact single surface. Committed
//!   artifact: `dist-v5/audit_core.wasm` (+ `.wasm.br` twin + manifest).
//!
//! `ABI.md` is the union contract for all five profiles. Names are
//! preserved verbatim from the standalone crates.

/// Re-export of the `audit-arena` leaf crate: `CoreArena`, constants and the
/// thread-local singleton staging API.
pub mod arena;
pub mod font;
pub mod layout;
pub mod render_plan;
pub mod style;

/// Handoff registry namespace (`air_arena_*`, 7 exports), linked under
/// feature `abi-v3`.
#[cfg(feature = "abi-v3")]
pub mod arena_handoff;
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
/// v1 profile, `2` with Cargo feature `abi-v2` (M211), `3` with Cargo
/// feature `abi-v3` (M251), `4` with Cargo feature `abi-v4` (M367) and `5`
/// with Cargo feature `abi-v5` (M396).
#[cfg(not(feature = "abi-v2"))]
pub const ABI_VERSION: u32 = 1;
/// Core ABI version 2 under Cargo feature `abi-v2` (M199 §7, M211).
#[cfg(all(feature = "abi-v2", not(feature = "abi-v3")))]
pub const ABI_VERSION: u32 = 2;
/// Core ABI version 3 under Cargo feature `abi-v3` (M251).
#[cfg(all(feature = "abi-v3", not(feature = "abi-v4")))]
pub const ABI_VERSION: u32 = 3;
/// Core ABI version 4 under Cargo feature `abi-v4` (M367, M348 survey).
#[cfg(all(feature = "abi-v4", not(feature = "abi-v5")))]
pub const ABI_VERSION: u32 = 4;
/// Core ABI version 5 under Cargo feature `abi-v5` (M396).
#[cfg(feature = "abi-v5")]
pub const ABI_VERSION: u32 = 5;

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

/// Core ABI v3 only (bit 12, `0x1000`): the 7 `air_arena_*` handoff registry
/// exports (`src/arena_handoff.rs`) and the 9 kernel handoff segment exports
/// (layout +4, style +2, render-plan +3) are linked.
#[cfg(feature = "abi-v3")]
pub const CAP_ARENA_HANDOFF: u32 = 1 << 12;

/// Core ABI v4 only (bit 13, `0x2000`): the 13 additive render-plan S2e
/// filters/groups exports (M297 render `abi-v4`: `air_render_set_blend`, the
/// group table trio and the 9 filter-state descriptor table exports) are
/// linked.
#[cfg(feature = "abi-v4")]
pub const CAP_RENDER_FILTERS_GROUPS: u32 = 1 << 13;
/// Core ABI v4 only (bit 14, `0x4000`): the 5 additive render-plan S2d
/// resources/image-item exports (M335 render `abi-v5`:
/// `air_render_resource_stride_u32`, `air_render_set_resources`,
/// `air_render_image_item_count` / `_ptr` / `_stride_floats`) are linked.
#[cfg(feature = "abi-v4")]
pub const CAP_RENDER_RESOURCES: u32 = 1 << 14;

/// Core ABI v5 only (bit 15, `0x8000`): the 4 additive render-plan S2f
/// context/background-layer exports (M378 render `abi-v6`:
/// `air_render_set_context`, `air_render_bg_layer_info_count` / `_ptr` /
/// `_stride_floats`) are linked.
#[cfg(feature = "abi-v5")]
pub const CAP_RENDER_S2F_CONTEXT: u32 = 1 << 15;
/// Core ABI v5 only (bit 16, `0x10000`): the 3 additive render-plan S2i
/// Stage B instance-range exports (M381 render `abi-v7`:
/// `air_render_item_instance_range_count` / `_ptr` / `_stride_u32`) are
/// linked.
#[cfg(feature = "abi-v5")]
pub const CAP_RENDER_S2I_INSTANCE_RANGE: u32 = 1 << 16;
/// Core ABI v5 only (bit 17, `0x20000`): the 2 additive render-plan GEOM-1
/// clip-path exports (M390 render `abi-v8`: `air_render_clip_refbox_stride_u32`,
/// `air_render_set_clip_refbox`) are linked.
#[cfg(feature = "abi-v5")]
pub const CAP_RENDER_GEOM_CLIP: u32 = 1 << 17;
/// Core ABI v5 only (bit 18, `0x40000`): the 5 additive layout text-layout
/// exports (M389 `text-layout-v1`: `air_layout_text_abi_version`,
/// `air_layout_text_cluster_boundaries`, `air_layout_text_break_opportunities`,
/// `air_layout_text_kinsoku_intervals`, `air_layout_text_measure`) are linked.
#[cfg(feature = "abi-v5")]
pub const CAP_LAYOUT_TEXT: u32 = 1 << 18;
/// Core ABI v5 only (bit 19, `0x80000`): the 8 additive style selector-parse
/// exports (M392 `selector-parse`: `air_style_selector_abi_version`,
/// `air_style_selector_parse`, `air_style_selector_program_ptr` / `_len`,
/// `air_style_selector_error_code` / `_position` / `_message_ptr` / `_len`)
/// are linked.
#[cfg(feature = "abi-v5")]
pub const CAP_STYLE_SELECTOR_PARSE: u32 = 1 << 19;
/// Core ABI v5 only (bit 20, `0x100000`): the 6 additive SVG query exports
/// (M393 `svg-query`: `air_svg_query_abi_version`, `air_svg_query_input_ensure`,
/// `air_svg_query_last_status`, `air_svg_query_output_len`,
/// `air_svg_query_output_ptr`, `air_svg_query_run`) are linked.
#[cfg(feature = "abi-v5")]
pub const CAP_SVG_QUERY: u32 = 1 << 20;
/// Core ABI v5 only (bit 21, `0x200000`): the 3 additive font-shaper
/// atlas-plan exports (M395 `atlas-plan`: `fs_atlas_plan`,
/// `fs_atlas_plan_output_ptr`, `fs_atlas_plan_output_len`) are linked.
#[cfg(feature = "abi-v5")]
pub const CAP_FONT_ATLAS_PLAN: u32 = 1 << 21;
/// Core ABI v5 only (bit 22, `0x400000`): the 3 additive render-plan COMP-1
/// phase 2 composed filter-matrix exports (M415 render `abi-v9`:
/// `air_render_filter_matrix_count`, `air_render_filter_matrix_ptr`,
/// `air_render_filter_matrix_stride_floats`) are linked.
#[cfg(feature = "abi-v5")]
pub const CAP_RENDER_FILTER_MATRIX: u32 = 1 << 22;
/// Core ABI v5 only (bit 23, `0x800000`): the 3 additive render-plan GEOM-2
/// G2-b background-layer geometry exports (M424 render `abi-v10`:
/// `air_render_bg_geometry_count`, `air_render_bg_geometry_ptr`,
/// `air_render_bg_geometry_stride_floats`) are linked.
#[cfg(feature = "abi-v5")]
pub const CAP_RENDER_BG_GEOMETRY: u32 = 1 << 23;
/// Core ABI v5 only (bit 24, `0x1000000`): the 4 additive layout `sticky-v1`
/// sticky displacement exports (M423: `air_layout_sticky_set_scroll`,
/// `air_layout_sticky_disp_count`, `air_layout_sticky_disp_ptr`,
/// `air_layout_sticky_disp_stride_u32`) are linked.
#[cfg(feature = "abi-v5")]
pub const CAP_LAYOUT_STICKY_V1: u32 = 1 << 24;
/// Core ABI v5 only (bit 25, `0x2000000`): the 5 additive style
/// `selector-query` VNODE-1b exports (M432:
/// `air_style_selector_query_abi_version`,
/// `air_style_selector_query_program_ensure`, `air_style_selector_query`,
/// `air_style_selector_query_result_count`,
/// `air_style_selector_query_result_ptr`) are linked.
#[cfg(feature = "abi-v5")]
pub const CAP_STYLE_SELECTOR_QUERY: u32 = 1 << 25;
/// Core ABI v5 only (bit 26, `0x4000000`): the 3 additive render-plan COMP-1a
/// per-step filter-matrix exports (M478 render `abi-v11`:
/// `air_render_filter_step_matrix_count`, `_ptr`, `_stride_floats`) are
/// linked.
#[cfg(feature = "abi-v5")]
pub const CAP_RENDER_FILTER_STEP_MATRIX: u32 = 1 << 26;
/// Core ABI v5 only (bit 27, `0x8000000`): the 3 additive render-plan COMP-1b
/// conic procedural-params exports (M488 render `abi-v12`:
/// `air_render_bg_conic_count`, `_ptr`, `_stride_floats`) are linked.
#[cfg(feature = "abi-v5")]
pub const CAP_RENDER_BG_CONIC: u32 = 1 << 27;
/// Core ABI v5 only (bit 28, `0x10000000`): the 7 additive render-plan
/// COMP-1d group paint bounds / outsets exports (M506 render `abi-v13`:
/// `air_render_group_bounds_abi_version`, `air_render_group_shadow_outset`,
/// `air_render_group_blur_outset`, `air_render_group_bounds_in_stride_floats`,
/// `air_render_group_bounds_out_stride_floats`,
/// `air_render_group_bounds_compute`, `air_render_group_bounds_max_dimension`)
/// are linked.
#[cfg(feature = "abi-v5")]
pub const CAP_RENDER_GROUP_BOUNDS: u32 = 1 << 28;
/// Core ABI v5 only (bit 29, `0x20000000`): the 11 additive style
/// `values-parse` PARSE-1d exports (M489: `air_style_value_abi_version`,
/// `air_style_value_parse_length`, `air_style_value_parse_color`,
/// `air_style_value_parse_filter`, `air_style_value_parse_transform`,
/// `air_style_value_result_ptr`, `air_style_value_result_count`,
/// `air_style_value_result_stride`, `air_style_value_text_ptr`,
/// `air_style_value_text_len`, `air_style_value_error_code`) are linked.
#[cfg(feature = "abi-v5")]
pub const CAP_STYLE_VALUES_PARSE: u32 = 1 << 29;
/// Core ABI v5 only (bit 30, `0x40000000`): the 11 additive style
/// `inline-parse` PARSE-1c exports (M501: `air_style_inline_abi_version`,
/// `air_style_inline_parse_css_text`, `air_style_inline_set_property`,
/// `air_style_inline_validate_longhand`, `air_style_inline_is_dynamic`,
/// `air_style_inline_entry_count`, `air_style_inline_entry_stride_u32`,
/// `air_style_inline_entry_ptr`, `air_style_inline_text_pool_ptr`,
/// `air_style_inline_text_pool_len`, `air_style_inline_error_code`) are
/// linked.
#[cfg(feature = "abi-v5")]
pub const CAP_STYLE_INLINE_PARSE: u32 = 1 << 30;

/// All capability bits defined by core ABI version 1 (0x7e: bits 1..6;
/// bit 0 reserved, bits 7..31 reserved).
#[cfg(not(feature = "abi-v2"))]
pub const KNOWN_CAPABILITIES: u32 = 0x7e;
/// All capability bits defined by core ABI version 2 (0xffe: bits 1..11;
/// bit 0 reserved, bits 12..31 reserved).
#[cfg(all(feature = "abi-v2", not(feature = "abi-v3")))]
pub const KNOWN_CAPABILITIES: u32 = 0xffe;
/// All capability bits defined by core ABI version 3 (0x1ffe: bits 1..12;
/// bit 0 reserved, bits 13..31 reserved).
#[cfg(all(feature = "abi-v3", not(feature = "abi-v4")))]
pub const KNOWN_CAPABILITIES: u32 = 0x1ffe;
/// All capability bits defined by core ABI version 4 (0x7ffe: bits 1..14;
/// bit 0 reserved, bits 15..31 reserved).
#[cfg(all(feature = "abi-v4", not(feature = "abi-v5")))]
pub const KNOWN_CAPABILITIES: u32 = 0x7ffe;
/// All capability bits defined by core ABI version 5 (0x7ffffffe: bits 1..30;
/// bit 0 reserved, bit 31 reserved).
#[cfg(feature = "abi-v5")]
pub const KNOWN_CAPABILITIES: u32 = 0x7ffffffe;

/// Mask of the four namespace capability bits under core ABI version 1
/// (0x1e: layout, style, render-plan, font).
#[cfg(not(feature = "abi-v2"))]
pub const NAMESPACE_CAPABILITIES: u32 =
    CAP_LAYOUT | CAP_STYLE | CAP_RENDER_PLAN | CAP_FONT;
/// Mask of the seven namespace capability bits under core ABI versions 2, 3,
/// 4 and 5 (0x71e: layout, style, render-plan, font, hit-test, SVG,
/// animation). `CAP_ARENA_HANDOFF`, `CAP_RENDER_FILTERS_GROUPS`,
/// `CAP_RENDER_RESOURCES` and the sixteen v5 bits are feature bits, not
/// namespace bits, so the mask stays `0x71e` under v3, v4 and v5.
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
#[cfg(all(feature = "abi-v2", not(feature = "abi-v3")))]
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

/// Capability bits linked into this build under core ABI version 3: every v2
/// bit plus `CAP_ARENA_HANDOFF` (bit 12) = `0x1ffe`.
#[cfg(all(feature = "abi-v3", not(feature = "abi-v4")))]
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
    | CAP_ARENA_HANDOFF;

/// Capability bits linked into this build under core ABI version 4: every v3
/// bit plus `CAP_RENDER_FILTERS_GROUPS` (bit 13) and `CAP_RENDER_RESOURCES`
/// (bit 14) = `0x7ffe`.
#[cfg(all(feature = "abi-v4", not(feature = "abi-v5")))]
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
    | CAP_RENDER_RESOURCES;

/// Capability bits linked into this build under core ABI version 5: every v4
/// bit plus the 16 v5 feature bits (`CAP_RENDER_S2F_CONTEXT` bit 15,
/// `CAP_RENDER_S2I_INSTANCE_RANGE` bit 16, `CAP_RENDER_GEOM_CLIP` bit 17,
/// `CAP_LAYOUT_TEXT` bit 18, `CAP_STYLE_SELECTOR_PARSE` bit 19,
/// `CAP_SVG_QUERY` bit 20, `CAP_FONT_ATLAS_PLAN` bit 21,
/// `CAP_RENDER_FILTER_MATRIX` bit 22, `CAP_RENDER_BG_GEOMETRY` bit 23,
/// `CAP_LAYOUT_STICKY_V1` bit 24, `CAP_STYLE_SELECTOR_QUERY` bit 25,
/// `CAP_RENDER_FILTER_STEP_MATRIX` bit 26, `CAP_RENDER_BG_CONIC` bit 27,
/// `CAP_RENDER_GROUP_BOUNDS` bit 28, `CAP_STYLE_VALUES_PARSE` bit 29,
/// `CAP_STYLE_INLINE_PARSE` bit 30) = `0x7ffffffe`.
#[cfg(feature = "abi-v5")]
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
/// through LTO and wasm section GC. Under feature `abi-v2` the three v2
/// namespaces (hit-test, SVG, animation) are initialized as well; under
/// feature `abi-v3` the handoff registry namespace is initialized too.
/// Idempotent.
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
    #[cfg(feature = "abi-v3")]
    {
        arena_handoff::init();
    }
}

/// Core ABI version (`1` by default; `2` with Cargo feature `abi-v2`; `3`
/// with Cargo feature `abi-v3`; `4` with Cargo feature `abi-v4`; `5` with
/// Cargo feature `abi-v5`).
///
/// Namespace ABI versions are separate: `air_layout_abi_version` is 2,
/// `air_style_abi_version` is 1, `air_render_abi_version` is 3, the font
/// namespace has no version export, under `abi-v2` `air_hit_abi_version`,
/// `air_svg_abi_version` and `air_anim_abi_version` are all 1, and under
/// `abi-v3` (inherited by `abi-v4` and `abi-v5`)
/// `air_arena_handoff_abi_version` is 1. The v5 additive kernel slices keep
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

/// Bitmask of linked namespaces (see [`CAP_LAYOUT`], [`CAP_STYLE`],
/// [`CAP_RENDER_PLAN`], [`CAP_FONT`], [`CAP_SHARED_MEMORY`],
/// [`CAP_ZERO_COPY_ARENA`], plus the `abi-v2` bits [`CAP_TEXT`],
/// [`CAP_HIT_TEST`], [`CAP_SVG`], [`CAP_ANIM`], [`CAP_RENDER_EXT`], the
/// `abi-v3` bit [`CAP_ARENA_HANDOFF`], the `abi-v4` bits
/// [`CAP_RENDER_FILTERS_GROUPS`], [`CAP_RENDER_RESOURCES`] and the `abi-v5`
/// bits [`CAP_RENDER_S2F_CONTEXT`], [`CAP_RENDER_S2I_INSTANCE_RANGE`],
/// [`CAP_RENDER_GEOM_CLIP`], [`CAP_LAYOUT_TEXT`],
/// [`CAP_STYLE_SELECTOR_PARSE`], [`CAP_SVG_QUERY`], [`CAP_FONT_ATLAS_PLAN`],
/// [`CAP_RENDER_FILTER_MATRIX`], [`CAP_RENDER_BG_GEOMETRY`],
/// [`CAP_LAYOUT_STICKY_V1`], [`CAP_STYLE_SELECTOR_QUERY`],
/// [`CAP_RENDER_FILTER_STEP_MATRIX`], [`CAP_RENDER_BG_CONIC`],
/// [`CAP_RENDER_GROUP_BOUNDS`], [`CAP_STYLE_VALUES_PARSE`],
/// [`CAP_STYLE_INLINE_PARSE`]; bit 0 is reserved and higher bits are
/// reserved). Returns `0x7e` under core ABI v1, `0xffe` under core ABI v2,
/// `0x1ffe` under core ABI v3, `0x7ffe` under core ABI v4 and `0x7ffffffe`
/// under core ABI v5.
#[no_mangle]
pub extern "C" fn air_core_capabilities() -> u32 {
    init_linked_namespaces();
    LINKED_CAPABILITIES
}
