use std::collections::BTreeSet;

use audit_core::{
    air_core_abi_version, air_core_capabilities, anim, arena_handoff, font, hit, layout, render_plan,
    style, svg, ABI_VERSION, CAP_ANIM, CAP_ARENA_HANDOFF, CAP_FONT, CAP_FONT_ATLAS_PLAN,
    CAP_HIT_TEST, CAP_LAYOUT, CAP_LAYOUT_STICKY_V1, CAP_LAYOUT_TEXT, CAP_RENDER_BG_CONIC,
    CAP_RENDER_BG_GEOMETRY, CAP_RENDER_EXT, CAP_RENDER_FILTERS_GROUPS, CAP_RENDER_FILTER_MATRIX,
    CAP_RENDER_FILTER_STEP_MATRIX, CAP_RENDER_GEOM_CLIP, CAP_RENDER_GROUP_BOUNDS,
    CAP_RENDER_PLAN, CAP_RENDER_RESOURCES, CAP_RENDER_S2F_CONTEXT, CAP_RENDER_S2I_INSTANCE_RANGE,
    CAP_RESERVED_BIT0, CAP_SHARED_MEMORY, CAP_STYLE, CAP_STYLE_INLINE_PARSE,
    CAP_STYLE_SELECTOR_PARSE, CAP_STYLE_SELECTOR_QUERY, CAP_STYLE_VALUES_PARSE, CAP_SVG,
    CAP_SVG_QUERY, CAP_TEXT, CAP_ZERO_COPY_ARENA, CORE_EXPORT_NAMES, KNOWN_CAPABILITIES,
    LINKED_CAPABILITIES, NAMESPACE_CAPABILITIES,
};

const ABI_MD: &str = include_str!("../ABI.md");
const README_MD: &str = include_str!("../README.md");
const CARGO_TOML: &str = include_str!("../Cargo.toml");

// ---------------------------------------------------------------------------
// Unified core ABI v5 expected tables (M396; M439 aggregates render abi-v10;
// M456 adds layout sticky-v1 and style selector-query; M518 aggregates render
// abi-v13 and style values-parse + inline-parse; M531 adds style
// clip-geometry-box; M545 links style values-parse-ext + inline-parse-ext and
// drops the clip-parse-box-probe test probe; M591 adds style computed-extras
// SCX1/SCR1 and layout math-expr-v1; M142 adds the 24 VALABI value-kernel
// C ABI exports to style values-parse-ext. The unified core is the sole build
// profile: the retired numeric meta-features abi-v2..abi-v5 no longer exist.
//   render 101 = 73 v4 + 4 S2f render abi-v6 + 3 S2i Stage B render abi-v7 +
//     2 GEOM-1 clip render abi-v8 + 3 COMP-1 filter-matrix render abi-v9 +
//     3 GEOM-2 bg-geometry render abi-v10 + 3 COMP-1a filter-step-matrix
//     render abi-v11 + 3 COMP-1b bg-conic render abi-v12 + 7 COMP-1d
//     group-bounds render abi-v13;
//   layout 54 = 44 v3 + 5 text-layout-v1 (air_layout_text_*) + 4 sticky-v1
//     (air_layout_sticky_set_scroll / _disp_count / _disp_ptr /
//     _disp_stride_u32) + 1 math-expr-v1 (air_layout_set_math_expressions);
//   style 104 = 20 v4 + 8 selector-parse (air_style_selector_*) + 5
//     selector-query (air_style_selector_query_*) + 11 values-parse
//     (air_style_value_*) + 33 values-parse-ext (9 M537
//     air_style_value_parse_* + 24 M142 VALABI value-kernel exports)
//     + 11 inline-parse (air_style_inline_*) + 3 inline-parse-ext
//     (air_style_inline_serialize_*) + 2 clip-geometry-box map exports
//     (air_style_clip_refbox_map_*) + 8 computed-extras exports M591
//     (air_style_extras_count / _ptr / _len / _stride_u32,
//     air_style_custom_props_count / _ptr / _len / _stride_u32) + 3 svg-paint
//     SGP1 exports M486 (air_style_svg_paint_abi_version / _ptr / _len); the test probe
//     air_style_clip_parse_box_kind is NOT compiled into the core;
//   svg 15 = 9 + 6 svg-query (air_svg_query_*);
//   font 18 = 15 + 3 atlas-plan (fs_atlas_plan*).
// Exact single surface (no optional group): 324 function exports = core 2 +
// arena 7 + layout 54 + style 104 + render 101 + font 18 + hit 11 + svg 15 +
// anim 12; + memory = 325 exports (0 linker globals: __data_end / __heap_base
// are stripped by COREB2).
// caps 0x7ffffffe (bits 1..30): bit 15 CAP_RENDER_S2F_CONTEXT 0x8000, bit 16
// CAP_RENDER_S2I_INSTANCE_RANGE 0x10000, bit 17 CAP_RENDER_GEOM_CLIP 0x20000,
// bit 18 CAP_LAYOUT_TEXT 0x40000, bit 19 CAP_STYLE_SELECTOR_PARSE 0x80000,
// bit 20 CAP_SVG_QUERY 0x100000, bit 21 CAP_FONT_ATLAS_PLAN 0x200000, bit 22
// CAP_RENDER_FILTER_MATRIX 0x400000, bit 23 CAP_RENDER_BG_GEOMETRY 0x800000,
// bit 24 CAP_LAYOUT_STICKY_V1 0x1000000, bit 25 CAP_STYLE_SELECTOR_QUERY
// 0x2000000, bit 26 CAP_RENDER_FILTER_STEP_MATRIX 0x4000000, bit 27
// CAP_RENDER_BG_CONIC 0x8000000, bit 28 CAP_RENDER_GROUP_BOUNDS 0x10000000,
// bit 29 CAP_STYLE_VALUES_PARSE 0x20000000, bit 30 CAP_STYLE_INLINE_PARSE
// 0x40000000; the values-parse-ext / inline-parse-ext exports fold under
// bits 29/30 and the clip refbox map exports fold under CAP_STYLE.
// ---------------------------------------------------------------------------

const ABI_V5_ADDED_LAYOUT_EXPORTS: [&str; 5] = [
    "air_layout_text_abi_version",
    "air_layout_text_break_opportunities",
    "air_layout_text_cluster_boundaries",
    "air_layout_text_kinsoku_intervals",
    "air_layout_text_measure",
];

const ABI_V5_ADDED_LAYOUT_STICKY_EXPORTS: [&str; 4] = [
    "air_layout_sticky_disp_count",
    "air_layout_sticky_disp_ptr",
    "air_layout_sticky_disp_stride_u32",
    "air_layout_sticky_set_scroll",
];

const ABI_V5_ADDED_STYLE_EXPORTS: [&str; 8] = [
    "air_style_selector_abi_version",
    "air_style_selector_error_code",
    "air_style_selector_error_message_len",
    "air_style_selector_error_message_ptr",
    "air_style_selector_error_position",
    "air_style_selector_parse",
    "air_style_selector_program_len",
    "air_style_selector_program_ptr",
];

const ABI_V5_ADDED_STYLE_QUERY_EXPORTS: [&str; 5] = [
    "air_style_selector_query",
    "air_style_selector_query_abi_version",
    "air_style_selector_query_program_ensure",
    "air_style_selector_query_result_count",
    "air_style_selector_query_result_ptr",
];

const ABI_V5_ADDED_STYLE_VALUES_EXPORTS: [&str; 11] = [
    "air_style_value_abi_version",
    "air_style_value_error_code",
    "air_style_value_parse_color",
    "air_style_value_parse_filter",
    "air_style_value_parse_length",
    "air_style_value_parse_transform",
    "air_style_value_result_count",
    "air_style_value_result_ptr",
    "air_style_value_result_stride",
    "air_style_value_text_len",
    "air_style_value_text_ptr",
];

const ABI_V5_ADDED_STYLE_INLINE_EXPORTS: [&str; 11] = [
    "air_style_inline_abi_version",
    "air_style_inline_entry_count",
    "air_style_inline_entry_ptr",
    "air_style_inline_entry_stride_u32",
    "air_style_inline_error_code",
    "air_style_inline_is_dynamic",
    "air_style_inline_parse_css_text",
    "air_style_inline_set_property",
    "air_style_inline_text_pool_len",
    "air_style_inline_text_pool_ptr",
    "air_style_inline_validate_longhand",
];

const ABI_V5_ADDED_STYLE_VALUES_EXT_EXPORTS: [&str; 9] = [
    "air_style_value_parse_animation_shorthand",
    "air_style_value_parse_background_position",
    "air_style_value_parse_background_size",
    "air_style_value_parse_clip_path",
    "air_style_value_parse_font_style",
    "air_style_value_parse_gradient",
    "air_style_value_parse_object_position",
    "air_style_value_parse_shadow_list",
    "air_style_value_parse_transition_shorthand",
];

// M142 VALABI value-kernel exports, gated on style `values-parse-ext` and
// folded under CAP_STYLE_VALUES_PARSE bit 29.
const ABI_V5_ADDED_STYLE_VALABI_EXPORTS: [&str; 24] = [
    "air_style_value_decompose_affine_percent_calc",
    "air_style_value_evaluate_calc",
    "air_style_value_evaluate_timing_function",
    "air_style_value_expand_shorthand",
    "air_style_value_is_valid_isolation",
    "air_style_value_is_valid_mix_blend_mode",
    "air_style_value_is_valid_text_decoration",
    "air_style_value_normalize_grid_line",
    "air_style_value_parse_alignment_keyword",
    "air_style_value_parse_animation_longhands",
    "air_style_value_parse_background_image_layers",
    "air_style_value_parse_css_content",
    "air_style_value_parse_flex_basis",
    "air_style_value_parse_font_variant_numeric",
    "air_style_value_parse_grid_auto_flow",
    "air_style_value_parse_grid_track_list",
    "air_style_value_parse_keyframes",
    "air_style_value_parse_transition_longhands",
    "air_style_value_resolve_clip_path",
    "air_style_value_resolve_length",
    "air_style_value_resolve_vars",
    "air_style_value_sample_animation_progress",
    "air_style_value_serialize_animation_shorthand",
    "air_style_value_serialize_transition_shorthand",
];

const ABI_V5_ADDED_STYLE_INLINE_EXT_EXPORTS: [&str; 3] = [
    "air_style_inline_serialize_entries",
    "air_style_inline_serialize_result_len",
    "air_style_inline_serialize_result_ptr",
];

const ABI_V5_ADDED_STYLE_CLIP_EXPORTS: [&str; 2] = [
    "air_style_clip_refbox_map_len",
    "air_style_clip_refbox_map_ptr",
];

// M591: computed-extras SCX1/SCR1 carriers (style) and the native
// math-expression override setter (layout).
const ABI_V5_ADDED_STYLE_EXTRAS_EXPORTS: [&str; 8] = [
    "air_style_custom_props_count",
    "air_style_custom_props_len",
    "air_style_custom_props_ptr",
    "air_style_custom_props_stride_u32",
    "air_style_extras_count",
    "air_style_extras_len",
    "air_style_extras_ptr",
    "air_style_extras_stride_u32",
];

const ABI_V5_ADDED_STYLE_SVG_PAINT_EXPORTS: [&str; 3] = [
    "air_style_svg_paint_abi_version",
    "air_style_svg_paint_len",
    "air_style_svg_paint_ptr",
];

const ABI_V5_ADDED_LAYOUT_MATH_EXPORTS: [&str; 1] = ["air_layout_set_math_expressions"];

const ABI_V5_ADDED_RENDER_EXPORTS: [&str; 15] = [
    "air_render_bg_geometry_count",
    "air_render_bg_geometry_ptr",
    "air_render_bg_geometry_stride_floats",
    "air_render_bg_layer_info_count",
    "air_render_bg_layer_info_ptr",
    "air_render_bg_layer_info_stride_floats",
    "air_render_clip_refbox_stride_u32",
    "air_render_filter_matrix_count",
    "air_render_filter_matrix_ptr",
    "air_render_filter_matrix_stride_floats",
    "air_render_item_instance_range_count",
    "air_render_item_instance_range_ptr",
    "air_render_item_instance_range_stride_u32",
    "air_render_set_clip_refbox",
    "air_render_set_context",
];

const ABI_V5_ADDED_RENDER_STEP_MATRIX_EXPORTS: [&str; 3] = [
    "air_render_filter_step_matrix_count",
    "air_render_filter_step_matrix_ptr",
    "air_render_filter_step_matrix_stride_floats",
];

const ABI_V5_ADDED_RENDER_CONIC_EXPORTS: [&str; 3] = [
    "air_render_bg_conic_count",
    "air_render_bg_conic_ptr",
    "air_render_bg_conic_stride_floats",
];

const ABI_V5_ADDED_RENDER_GROUP_BOUNDS_EXPORTS: [&str; 7] = [
    "air_render_group_blur_outset",
    "air_render_group_bounds_abi_version",
    "air_render_group_bounds_compute",
    "air_render_group_bounds_in_stride_floats",
    "air_render_group_bounds_max_dimension",
    "air_render_group_bounds_out_stride_floats",
    "air_render_group_shadow_outset",
];

const ABI_V5_ADDED_SVG_EXPORTS: [&str; 6] = [
    "air_svg_query_abi_version",
    "air_svg_query_input_ensure",
    "air_svg_query_last_status",
    "air_svg_query_output_len",
    "air_svg_query_output_ptr",
    "air_svg_query_run",
];

const ABI_V5_ADDED_FONT_EXPORTS: [&str; 3] = [
    "fs_atlas_plan",
    "fs_atlas_plan_output_len",
    "fs_atlas_plan_output_ptr",
];

const ABI_V5_CAP_RENDER_S2F_CONTEXT: u32 = 0x8000;
const ABI_V5_CAP_RENDER_S2I_INSTANCE_RANGE: u32 = 0x10000;
const ABI_V5_CAP_RENDER_GEOM_CLIP: u32 = 0x20000;
const ABI_V5_CAP_LAYOUT_TEXT: u32 = 0x40000;
const ABI_V5_CAP_STYLE_SELECTOR_PARSE: u32 = 0x80000;
const ABI_V5_CAP_SVG_QUERY: u32 = 0x100000;
const ABI_V5_CAP_FONT_ATLAS_PLAN: u32 = 0x200000;
const ABI_V5_CAP_RENDER_FILTER_MATRIX: u32 = 0x400000;
const ABI_V5_CAP_RENDER_BG_GEOMETRY: u32 = 0x800000;
const ABI_V5_CAP_LAYOUT_STICKY_V1: u32 = 0x1000000;
const ABI_V5_CAP_STYLE_SELECTOR_QUERY: u32 = 0x2000000;
const ABI_V5_CAP_RENDER_FILTER_STEP_MATRIX: u32 = 0x4000000;
const ABI_V5_CAP_RENDER_BG_CONIC: u32 = 0x8000000;
const ABI_V5_CAP_RENDER_GROUP_BOUNDS: u32 = 0x10000000;
const ABI_V5_CAP_STYLE_VALUES_PARSE: u32 = 0x20000000;
const ABI_V5_CAP_STYLE_INLINE_PARSE: u32 = 0x40000000;
const ABI_V5_KNOWN_CAPABILITIES: u32 = 0x7ffffffe;
const ABI_V5_EXPECTED_FUNCTION_EXPORTS: usize = 324;
const ABI_V5_EXPECTED_EXPORTS: usize = 325;

fn abi_v5_function_exports() -> Vec<&'static str> {
    let mut names: Vec<&'static str> = Vec::with_capacity(ABI_V5_EXPECTED_FUNCTION_EXPORTS);
    names.extend_from_slice(&CORE_EXPORT_NAMES);
    names.extend_from_slice(&arena_handoff::EXPORT_NAMES);
    names.extend_from_slice(layout::EXPORT_NAMES);
    names.extend_from_slice(style::EXPORT_NAMES);
    names.extend_from_slice(render_plan::EXPORT_NAMES);
    names.extend_from_slice(font::EXPORT_NAMES);
    names.extend_from_slice(hit::EXPORT_NAMES);
    names.extend_from_slice(svg::EXPORT_NAMES);
    names.extend_from_slice(anim::EXPORT_NAMES);
    names
}

#[test]
fn abi_v5_expected_tables_are_additive_and_counts_match_survey() {
    let v5 = abi_v5_function_exports();
    assert_eq!(v5.len(), ABI_V5_EXPECTED_FUNCTION_EXPORTS);
    assert_eq!(
        ABI_V5_EXPECTED_EXPORTS,
        ABI_V5_EXPECTED_FUNCTION_EXPORTS + 1,
        "324 functions + memory = 325 exports (no __data_end/__heap_base linker globals)"
    );
    assert_eq!(
        ABI_V5_ADDED_LAYOUT_EXPORTS.len()
            + ABI_V5_ADDED_LAYOUT_STICKY_EXPORTS.len()
            + ABI_V5_ADDED_LAYOUT_MATH_EXPORTS.len()
            + ABI_V5_ADDED_STYLE_EXPORTS.len()
            + ABI_V5_ADDED_STYLE_QUERY_EXPORTS.len()
            + ABI_V5_ADDED_STYLE_VALUES_EXPORTS.len()
            + ABI_V5_ADDED_STYLE_VALUES_EXT_EXPORTS.len()
            + ABI_V5_ADDED_STYLE_VALABI_EXPORTS.len()
            + ABI_V5_ADDED_STYLE_INLINE_EXPORTS.len()
            + ABI_V5_ADDED_STYLE_INLINE_EXT_EXPORTS.len()
            + ABI_V5_ADDED_STYLE_CLIP_EXPORTS.len()
            + ABI_V5_ADDED_STYLE_EXTRAS_EXPORTS.len()
            + ABI_V5_ADDED_STYLE_SVG_PAINT_EXPORTS.len()
            + ABI_V5_ADDED_RENDER_EXPORTS.len()
            + ABI_V5_ADDED_RENDER_STEP_MATRIX_EXPORTS.len()
            + ABI_V5_ADDED_RENDER_CONIC_EXPORTS.len()
            + ABI_V5_ADDED_RENDER_GROUP_BOUNDS_EXPORTS.len()
            + ABI_V5_ADDED_SVG_EXPORTS.len()
            + ABI_V5_ADDED_FONT_EXPORTS.len(),
        131,
        "the 131 additive kernel-slice exports over the retired v4 base surface"
    );
    assert!(
        !v5.contains(&"air_style_clip_parse_box_kind"),
        "M545: the clip-parse-box-probe test probe must not be in the unified core contract"
    );

    let unique: BTreeSet<&str> = v5.iter().copied().collect();
    assert_eq!(unique.len(), ABI_V5_EXPECTED_FUNCTION_EXPORTS, "duplicate core export name");

    let count = |prefix: &str| v5.iter().filter(|name| name.starts_with(prefix)).count();
    assert_eq!(count("air_core_"), 2);
    assert_eq!(count("air_arena_"), 7);
    assert_eq!(count("air_layout_"), 54);
    assert_eq!(count("air_style_"), 104);
    assert_eq!(count("air_render_"), 101);
    assert_eq!(count("fs_"), 18);
    assert_eq!(count("air_hit_"), 11);
    assert_eq!(count("air_svg_"), 15);
    assert_eq!(count("air_anim_"), 12);
    assert_eq!(
        count("air_core_")
            + count("air_arena_")
            + count("air_layout_")
            + count("air_style_")
            + count("air_render_")
            + count("fs_")
            + count("air_hit_")
            + count("air_svg_")
            + count("air_anim_"),
        ABI_V5_EXPECTED_FUNCTION_EXPORTS
    );

    assert_eq!(ABI_V5_ADDED_LAYOUT_EXPORTS.len(), 5);
    assert_eq!(ABI_V5_ADDED_LAYOUT_STICKY_EXPORTS.len(), 4);
    assert_eq!(ABI_V5_ADDED_STYLE_EXPORTS.len(), 8);
    assert_eq!(ABI_V5_ADDED_STYLE_QUERY_EXPORTS.len(), 5);
    assert_eq!(ABI_V5_ADDED_STYLE_VALUES_EXPORTS.len(), 11);
    assert_eq!(ABI_V5_ADDED_STYLE_VALUES_EXT_EXPORTS.len(), 9);
    assert_eq!(ABI_V5_ADDED_STYLE_VALABI_EXPORTS.len(), 24);
    assert_eq!(ABI_V5_ADDED_STYLE_INLINE_EXPORTS.len(), 11);
    assert_eq!(ABI_V5_ADDED_STYLE_INLINE_EXT_EXPORTS.len(), 3);
    assert_eq!(ABI_V5_ADDED_STYLE_CLIP_EXPORTS.len(), 2);
    assert_eq!(ABI_V5_ADDED_STYLE_EXTRAS_EXPORTS.len(), 8);
    assert_eq!(ABI_V5_ADDED_STYLE_SVG_PAINT_EXPORTS.len(), 3);
    assert_eq!(ABI_V5_ADDED_LAYOUT_MATH_EXPORTS.len(), 1);
    assert_eq!(ABI_V5_ADDED_RENDER_EXPORTS.len(), 15);
    assert_eq!(ABI_V5_ADDED_RENDER_STEP_MATRIX_EXPORTS.len(), 3);
    assert_eq!(ABI_V5_ADDED_RENDER_CONIC_EXPORTS.len(), 3);
    assert_eq!(ABI_V5_ADDED_RENDER_GROUP_BOUNDS_EXPORTS.len(), 7);
    assert_eq!(ABI_V5_ADDED_SVG_EXPORTS.len(), 6);
    assert_eq!(ABI_V5_ADDED_FONT_EXPORTS.len(), 3);
    for name in ABI_V5_ADDED_LAYOUT_EXPORTS {
        assert!(name.starts_with("air_layout_text_"), "layout export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_LAYOUT_STICKY_EXPORTS {
        assert!(name.starts_with("air_layout_sticky_"), "layout export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_STYLE_EXPORTS {
        assert!(name.starts_with("air_style_selector_"), "style export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_STYLE_QUERY_EXPORTS {
        assert!(name.starts_with("air_style_selector_query"), "style export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_STYLE_VALUES_EXPORTS {
        assert!(name.starts_with("air_style_value_"), "style export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_STYLE_VALABI_EXPORTS {
        assert!(name.starts_with("air_style_value_"), "style export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_STYLE_INLINE_EXPORTS {
        assert!(name.starts_with("air_style_inline_"), "style export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_STYLE_CLIP_EXPORTS {
        assert!(name.starts_with("air_style_clip_"), "style export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_STYLE_EXTRAS_EXPORTS {
        assert!(
            name.starts_with("air_style_extras_") || name.starts_with("air_style_custom_props_"),
            "style export `{name}` prefix"
        );
    }
    for name in ABI_V5_ADDED_LAYOUT_MATH_EXPORTS {
        assert!(name.starts_with("air_layout_set_math_"), "layout export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_RENDER_EXPORTS {
        assert!(name.starts_with("air_render_"), "render export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_RENDER_STEP_MATRIX_EXPORTS {
        assert!(name.starts_with("air_render_filter_step_matrix_"), "render export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_RENDER_CONIC_EXPORTS {
        assert!(name.starts_with("air_render_bg_conic_"), "render export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_RENDER_GROUP_BOUNDS_EXPORTS {
        assert!(name.starts_with("air_render_group_"), "render export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_SVG_EXPORTS {
        assert!(name.starts_with("air_svg_query_"), "svg export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_FONT_EXPORTS {
        assert!(name.starts_with("fs_atlas_plan"), "font export `{name}` prefix");
    }
}

#[test]
fn abi_v5_capability_mask_is_bits_one_through_thirty() {
    assert_eq!(ABI_V5_CAP_RENDER_S2F_CONTEXT, 0x8000);
    assert_eq!(ABI_V5_CAP_RENDER_S2I_INSTANCE_RANGE, 0x10000);
    assert_eq!(ABI_V5_CAP_RENDER_GEOM_CLIP, 0x20000);
    assert_eq!(ABI_V5_CAP_LAYOUT_TEXT, 0x40000);
    assert_eq!(ABI_V5_CAP_STYLE_SELECTOR_PARSE, 0x80000);
    assert_eq!(ABI_V5_CAP_SVG_QUERY, 0x100000);
    assert_eq!(ABI_V5_CAP_FONT_ATLAS_PLAN, 0x200000);
    assert_eq!(ABI_V5_CAP_RENDER_FILTER_MATRIX, 0x400000);
    assert_eq!(ABI_V5_CAP_RENDER_BG_GEOMETRY, 0x800000);
    assert_eq!(ABI_V5_CAP_LAYOUT_STICKY_V1, 0x1000000);
    assert_eq!(ABI_V5_CAP_STYLE_SELECTOR_QUERY, 0x2000000);
    assert_eq!(ABI_V5_CAP_RENDER_FILTER_STEP_MATRIX, 0x4000000);
    assert_eq!(ABI_V5_CAP_RENDER_BG_CONIC, 0x8000000);
    assert_eq!(ABI_V5_CAP_RENDER_GROUP_BOUNDS, 0x10000000);
    assert_eq!(ABI_V5_CAP_STYLE_VALUES_PARSE, 0x20000000);
    assert_eq!(ABI_V5_CAP_STYLE_INLINE_PARSE, 0x40000000);
    assert_eq!(ABI_V5_CAP_RENDER_S2F_CONTEXT, 1 << 15);
    assert_eq!(ABI_V5_CAP_RENDER_S2I_INSTANCE_RANGE, 1 << 16);
    assert_eq!(ABI_V5_CAP_RENDER_GEOM_CLIP, 1 << 17);
    assert_eq!(ABI_V5_CAP_LAYOUT_TEXT, 1 << 18);
    assert_eq!(ABI_V5_CAP_STYLE_SELECTOR_PARSE, 1 << 19);
    assert_eq!(ABI_V5_CAP_SVG_QUERY, 1 << 20);
    assert_eq!(ABI_V5_CAP_FONT_ATLAS_PLAN, 1 << 21);
    assert_eq!(ABI_V5_CAP_RENDER_FILTER_MATRIX, 1 << 22);
    assert_eq!(ABI_V5_CAP_RENDER_BG_GEOMETRY, 1 << 23);
    assert_eq!(ABI_V5_CAP_LAYOUT_STICKY_V1, 1 << 24);
    assert_eq!(ABI_V5_CAP_STYLE_SELECTOR_QUERY, 1 << 25);
    assert_eq!(ABI_V5_CAP_RENDER_FILTER_STEP_MATRIX, 1 << 26);
    assert_eq!(ABI_V5_CAP_RENDER_BG_CONIC, 1 << 27);
    assert_eq!(ABI_V5_CAP_RENDER_GROUP_BOUNDS, 1 << 28);
    assert_eq!(ABI_V5_CAP_STYLE_VALUES_PARSE, 1 << 29);
    assert_eq!(ABI_V5_CAP_STYLE_INLINE_PARSE, 1 << 30);
    let new_bits = ABI_V5_CAP_RENDER_S2F_CONTEXT
        | ABI_V5_CAP_RENDER_S2I_INSTANCE_RANGE
        | ABI_V5_CAP_RENDER_GEOM_CLIP
        | ABI_V5_CAP_LAYOUT_TEXT
        | ABI_V5_CAP_STYLE_SELECTOR_PARSE
        | ABI_V5_CAP_SVG_QUERY
        | ABI_V5_CAP_FONT_ATLAS_PLAN
        | ABI_V5_CAP_RENDER_FILTER_MATRIX
        | ABI_V5_CAP_RENDER_BG_GEOMETRY
        | ABI_V5_CAP_LAYOUT_STICKY_V1
        | ABI_V5_CAP_STYLE_SELECTOR_QUERY
        | ABI_V5_CAP_RENDER_FILTER_STEP_MATRIX
        | ABI_V5_CAP_RENDER_BG_CONIC
        | ABI_V5_CAP_RENDER_GROUP_BOUNDS
        | ABI_V5_CAP_STYLE_VALUES_PARSE
        | ABI_V5_CAP_STYLE_INLINE_PARSE;
    assert_eq!(new_bits, 0x7fff8000);
    assert_eq!(new_bits.count_ones(), 16, "each v5 feature bit must be a single bit");
    assert_eq!(ABI_V5_KNOWN_CAPABILITIES, 0x7ffffffe);
    assert_eq!(ABI_V5_KNOWN_CAPABILITIES.count_ones(), 30);
    assert_eq!(ABI_V5_KNOWN_CAPABILITIES & CAP_RESERVED_BIT0, 0, "bit 0 stays reserved");
    assert_eq!(ABI_V5_KNOWN_CAPABILITIES & !0x7ffffffe, 0, "bit 31 stays reserved");

    // All sixteen v5 bits are feature bits, not namespace bits: the seven
    // namespace bits stay 0x71e.
    let v5_namespace_bits =
        CAP_LAYOUT | CAP_STYLE | CAP_RENDER_PLAN | CAP_FONT | CAP_HIT_TEST | CAP_SVG | CAP_ANIM;
    assert_eq!(v5_namespace_bits, 0x71e);
    assert_eq!(v5_namespace_bits & new_bits, 0);
}

#[test]
fn cargo_toml_declares_unified_core_dependency_features_and_no_retired_meta_features() {
    assert!(
        CARGO_TOML.contains("default = []"),
        "audit-core must keep default = [] with no core ABI features"
    );
    for retired in ["abi-v2 = [", "abi-v3 = [", "abi-v4 = [", "abi-v5 = ["] {
        assert!(
            !CARGO_TOML.contains(retired),
            "retired core meta-feature `{retired}` must not be declared"
        );
    }
    let deps_section = CARGO_TOML
        .split("[dependencies]")
        .nth(1)
        .expect("Cargo.toml must contain a [dependencies] section");
    for needle in [
        "audit-anim-kernel = { path = \"../audit-anim-kernel\", default-features = false, features = [\"wasm-abi\", \"anim-v2\"] }",
        "audit-font-shaper = { path = \"../audit-font-shaper\", features = [\"atlas-plan\"] }",
        "audit-hit-kernel = { path = \"../audit-hit-kernel\", default-features = false, features = [\"wasm-abi\"] }",
        "audit-layout-kernel = { path = \"../audit-layout-kernel\", features = [\"abi-v2\", \"abi-v3\", \"text-layout-v1\", \"sticky-v1\", \"math-expr-v1\"] }",
        "audit-render-plan-kernel = { path = \"../audit-render-plan-kernel\", features = [\"abi-v2\", \"abi-v3\", \"abi-v4\", \"abi-v5\", \"abi-v6\", \"abi-v7\", \"abi-v8\", \"abi-v9\", \"abi-v10\", \"abi-v11\", \"abi-v12\", \"abi-v13\"] }",
        "audit-style-kernel = { path = \"../audit-style-kernel\", features = [\"abi-v3\", \"content-info\", \"selector-parse\", \"selector-query\", \"values-parse\", \"values-parse-ext\", \"inline-parse\", \"inline-parse-ext\", \"clip-geometry-box\", \"computed-extras\", \"svg-paint\"] }",
        "audit-svg-kernel = { path = \"../audit-svg-kernel\", default-features = false, features = [\"wasm-abi\", \"core-embed\", \"svg-query\"] }",
    ] {
        assert!(
            deps_section.contains(needle),
            "Cargo.toml [dependencies] must declare the unified kernel slice closure: {needle}"
        );
    }
    // NEVER enable layout/hooks-v1, style/clip-parse-box-probe or ust1/wasm-abi:
    // adding any of them changes the unified core export surface / wasm bytes.
    for forbidden in [
        "hooks-v1",
        "clip-parse-box-probe",
        "audit-ust1/wasm-abi",
    ] {
        assert!(
            !deps_section.contains(forbidden),
            "Cargo.toml [dependencies] must not enable `{forbidden}`"
        );
    }
}

#[test]
fn abi_md_and_readme_document_v5_profile() {
    // M486: the 3 `svg-paint` SGP1 exports ship ahead of their ABI.md prose
    // section (`ABI.md` is outside the M486 write scope); they are tracked
    // for documentation sync in the follow-up docs wave.
    const ABI_MD_PENDING_SVG_PAINT: [&str; 3] = [
        "air_style_svg_paint_abi_version",
        "air_style_svg_paint_len",
        "air_style_svg_paint_ptr",
    ];
    for name in abi_v5_function_exports() {
        if ABI_MD_PENDING_SVG_PAINT.contains(&name) {
            continue;
        }
        let call = format!("{name}(");
        assert!(
            ABI_MD.contains(&call),
            "ABI.md must document unified export `{name}` with its signature"
        );
    }
    for needle in [
        "321",
        "322",
        "0x7ffffffe",
        "0x8000",
        "0x10000",
        "0x20000",
        "0x40000",
        "0x80000",
        "0x100000",
        "0x200000",
        "0x400000",
        "0x800000",
        "0x1000000",
        "0x2000000",
        "0x4000000",
        "0x8000000",
        "0x10000000",
        "0x20000000",
        "0x40000000",
        "CAP_RENDER_FILTER_STEP_MATRIX",
        "CAP_RENDER_BG_CONIC",
        "CAP_RENDER_GROUP_BOUNDS",
        "CAP_STYLE_VALUES_PARSE",
        "CAP_STYLE_INLINE_PARSE",
        "CAP_RENDER_S2F_CONTEXT",
        "CAP_RENDER_S2I_INSTANCE_RANGE",
        "CAP_RENDER_GEOM_CLIP",
        "CAP_LAYOUT_TEXT",
        "CAP_STYLE_SELECTOR_PARSE",
        "CAP_SVG_QUERY",
        "CAP_FONT_ATLAS_PLAN",
        "CAP_RENDER_FILTER_MATRIX",
        "CAP_RENDER_BG_GEOMETRY",
        "CAP_LAYOUT_STICKY_V1",
        "CAP_STYLE_SELECTOR_QUERY",
        "KNOWN_CAPABILITIES",
        "dist",
        "air_layout_text_measure",
        "air_layout_sticky_set_scroll",
        "air_layout_sticky_disp_count",
        "air_layout_sticky_disp_ptr",
        "air_layout_sticky_disp_stride_u32",
        "air_style_selector_parse",
        "air_style_selector_query",
        "air_style_selector_query_abi_version",
        "air_style_selector_query_program_ensure",
        "air_style_selector_query_result_count",
        "air_style_selector_query_result_ptr",
        "air_svg_query_run",
        "fs_atlas_plan",
        "air_render_set_context",
        "air_render_item_instance_range_count",
        "air_render_set_clip_refbox",
        "air_render_filter_matrix_count",
        "air_render_bg_geometry_count",
        "air_render_filter_step_matrix_count",
        "air_render_bg_conic_count",
        "air_render_group_bounds_compute",
        "air_style_value_parse_length",
        "air_style_inline_parse_css_text",
        "air_style_clip_refbox_map_ptr",
        "air_style_clip_refbox_map_len",
        "air_style_clip_parse_box_kind",
        "air_style_extras_count",
        "air_style_extras_ptr",
        "air_style_extras_len",
        "air_style_extras_stride_u32",
        "air_style_custom_props_count",
        "air_style_custom_props_ptr",
        "air_style_custom_props_len",
        "air_style_custom_props_stride_u32",
        "air_layout_set_math_expressions",
    ] {
        assert!(ABI_MD.contains(needle), "ABI.md must document unified token {needle}");
    }
    for needle in ["dist", "321", "322", "0x7ffffffe"] {
        assert!(README_MD.contains(needle), "README.md must mention unified token {needle}");
    }
    // The retired core meta-features must be documented as removed, and the
    // build instructions must not tell users to pass `--features abi-v5`.
    assert!(!ABI_MD.contains("--features abi-v5"), "ABI.md must not document --features abi-v5");
    assert!(
        !README_MD.contains("--features abi-v5"),
        "README.md must not document --features abi-v5"
    );
    for doc in [ABI_MD, README_MD] {
        assert!(doc.contains("abi-v2"), "docs must explain the retired abi-v2 meta-feature");
    }
}

#[test]
fn abi_md_mentions_only_known_export_identifiers() {
    let known: BTreeSet<&str> = abi_v5_function_exports().into_iter().collect();
    // M545: ABI.md documents the removal of the clip-parse-box-probe test
    // probe from the core surface by naming it outside the export tables.
    let documented_non_core: BTreeSet<&str> = ["air_style_clip_parse_box_kind"].into_iter().collect();
    let prefixes = [
        "air_core_",
        "air_arena_",
        "air_layout_",
        "air_style_",
        "air_render_",
        "fs_",
        "air_hit_",
        "air_svg_",
        "air_anim_",
    ];
    for token in ABI_MD.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')) {
        if token.is_empty() {
            continue;
        }
        for prefix in prefixes {
            if token.starts_with(prefix) && token.len() > prefix.len() {
                assert!(
                    known.contains(token) || documented_non_core.contains(token),
                    "ABI.md mentions export-like identifier `{token}` outside the 324-function unified core contract"
                );
                break;
            }
        }
    }
}

#[test]
fn readme_links_contract_and_build_entry_points() {
    for needle in [
        "ABI.md",
        "scripts/build-wasm.mjs",
        "scripts/verify-wasm.mjs",
        "air_core_abi_version",
        "air_core_capabilities",
    ] {
        assert!(
            README_MD.contains(needle),
            "README.md must mention {needle}"
        );
    }
}

#[test]
fn unified_core_exports_report_version_five_and_capabilities_0x7ffffffe() {
    assert_eq!(ABI_VERSION, 5);
    assert_eq!(air_core_abi_version(), 5);
    assert_eq!(air_core_capabilities(), 0x7ffffffe);
    assert_eq!(LINKED_CAPABILITIES, 0x7ffffffe);
    assert_eq!(KNOWN_CAPABILITIES, 0x7ffffffe);
    assert_eq!(LINKED_CAPABILITIES, KNOWN_CAPABILITIES);
    assert_eq!(LINKED_CAPABILITIES, ABI_V5_KNOWN_CAPABILITIES);
    assert_eq!(LINKED_CAPABILITIES & CAP_RESERVED_BIT0, 0, "bit 0 is reserved");
    assert_eq!(LINKED_CAPABILITIES & !KNOWN_CAPABILITIES, 0);
    assert_eq!(KNOWN_CAPABILITIES.count_ones(), 30);
    assert_eq!(CAP_RENDER_S2F_CONTEXT, ABI_V5_CAP_RENDER_S2F_CONTEXT);
    assert_eq!(CAP_RENDER_S2I_INSTANCE_RANGE, ABI_V5_CAP_RENDER_S2I_INSTANCE_RANGE);
    assert_eq!(CAP_RENDER_GEOM_CLIP, ABI_V5_CAP_RENDER_GEOM_CLIP);
    assert_eq!(CAP_LAYOUT_TEXT, ABI_V5_CAP_LAYOUT_TEXT);
    assert_eq!(CAP_STYLE_SELECTOR_PARSE, ABI_V5_CAP_STYLE_SELECTOR_PARSE);
    assert_eq!(CAP_SVG_QUERY, ABI_V5_CAP_SVG_QUERY);
    assert_eq!(CAP_FONT_ATLAS_PLAN, ABI_V5_CAP_FONT_ATLAS_PLAN);
    assert_eq!(CAP_RENDER_FILTER_MATRIX, ABI_V5_CAP_RENDER_FILTER_MATRIX);
    assert_eq!(CAP_RENDER_BG_GEOMETRY, ABI_V5_CAP_RENDER_BG_GEOMETRY);
    assert_eq!(CAP_LAYOUT_STICKY_V1, ABI_V5_CAP_LAYOUT_STICKY_V1);
    assert_eq!(CAP_STYLE_SELECTOR_QUERY, ABI_V5_CAP_STYLE_SELECTOR_QUERY);
    assert_eq!(CAP_RENDER_FILTER_STEP_MATRIX, ABI_V5_CAP_RENDER_FILTER_STEP_MATRIX);
    assert_eq!(CAP_RENDER_BG_CONIC, ABI_V5_CAP_RENDER_BG_CONIC);
    assert_eq!(CAP_RENDER_GROUP_BOUNDS, ABI_V5_CAP_RENDER_GROUP_BOUNDS);
    assert_eq!(CAP_STYLE_VALUES_PARSE, ABI_V5_CAP_STYLE_VALUES_PARSE);
    assert_eq!(CAP_STYLE_INLINE_PARSE, ABI_V5_CAP_STYLE_INLINE_PARSE);
    assert_eq!(CAP_RENDER_FILTERS_GROUPS, 0x2000);
    assert_eq!(CAP_RENDER_RESOURCES, 0x4000);
    assert_eq!(CAP_ARENA_HANDOFF, 0x1000);
    assert_eq!(CAP_TEXT, 0x80);
    assert_eq!(CAP_HIT_TEST, 0x100);
    assert_eq!(CAP_SVG, 0x200);
    assert_eq!(CAP_ANIM, 0x400);
    assert_eq!(CAP_RENDER_EXT, 0x800);
    assert_eq!(
        NAMESPACE_CAPABILITIES,
        CAP_LAYOUT | CAP_STYLE | CAP_RENDER_PLAN | CAP_FONT | CAP_HIT_TEST | CAP_SVG | CAP_ANIM
    );
    assert_eq!(NAMESPACE_CAPABILITIES, 0x71e);
    assert_eq!(NAMESPACE_CAPABILITIES.count_ones(), 7);
    assert_eq!(
        NAMESPACE_CAPABILITIES
            & (CAP_ARENA_HANDOFF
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
                | CAP_STYLE_INLINE_PARSE),
        0,
        "arena handoff and all render/layout/style/svg/font feature bits are not namespace bits"
    );
    assert_eq!(
        LINKED_CAPABILITIES,
        CAP_LAYOUT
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
            | CAP_STYLE_INLINE_PARSE
    );
}

#[test]
fn unified_namespace_tables_match_linked_kernels_and_union_is_321() {
    let set = |names: &[&'static str]| names.iter().copied().collect::<BTreeSet<_>>();
    assert_eq!(set(layout::EXPORT_NAMES), set(&layout::core_embed::EXPORTS));
    // M545: the clip-geometry-box test probe air_style_clip_parse_box_kind
    // is gated on the style kernel's clip-parse-box-probe feature (not
    // enabled by the core), so the linked rlib and the core export
    // table both exclude it; style::EXPORT_NAMES matches core_embed verbatim.
    assert_eq!(set(style::EXPORT_NAMES), set(&style::core_embed::ABI_FUNCTION_EXPORTS));
    assert_eq!(
        set(render_plan::EXPORT_NAMES),
        set(&render_plan::core_embed::EXPORT_FUNCTION_NAMES)
    );
    assert_eq!(set(font::EXPORT_NAMES), set(&font::core_embed::EXPORTS));
    assert_eq!(
        set(hit::EXPORT_NAMES),
        set(&hit::core_embed::EXPORT_FUNCTION_NAMES)
    );
    let mut svg_kernel_names: Vec<&'static str> = svg::core_embed::EXPORT_FUNCTION_NAMES.to_vec();
    svg_kernel_names.extend_from_slice(&svg::core_embed::QUERY_EXPORT_FUNCTION_NAMES);
    assert_eq!(set(svg::EXPORT_NAMES), set(&svg_kernel_names));
    assert_eq!(
        set(anim::EXPORT_NAMES),
        set(&anim::core_embed::EXPORT_FUNCTION_NAMES)
    );
    assert_eq!(set(&arena_handoff::EXPORT_NAMES), set(&[
        "air_arena_handoff_abi_version",
        "air_arena_segment_count",
        "air_arena_segment_desc",
        "air_arena_segment_ptr",
        "air_arena_segment_validate",
        "air_arena_segment_release",
        "air_arena_segment_epoch",
    ]));

    assert_eq!(layout::EXPORT_NAMES.len(), 54);
    assert_eq!(style::EXPORT_NAMES.len(), 104);
    assert_eq!(render_plan::EXPORT_NAMES.len(), 101);
    assert_eq!(font::EXPORT_NAMES.len(), 18);
    assert_eq!(hit::EXPORT_NAMES.len(), 11);
    assert_eq!(svg::EXPORT_NAMES.len(), 15);
    assert_eq!(anim::EXPORT_NAMES.len(), 12);
    assert_eq!(arena_handoff::EXPORT_NAMES.len(), 7);
    assert_eq!(layout::core_embed::EXPORTS.len(), 54);
    assert_eq!(style::core_embed::ABI_FUNCTION_EXPORTS.len(), 104);
    assert_eq!(render_plan::core_embed::EXPORT_FUNCTION_NAMES.len(), 101);
    assert_eq!(font::core_embed::EXPORTS.len(), 18);
    assert_eq!(hit::core_embed::EXPORT_FUNCTION_NAMES.len(), 11);
    assert_eq!(svg::core_embed::EXPORT_FUNCTION_NAMES.len(), 9);
    assert_eq!(svg::core_embed::QUERY_EXPORT_FUNCTION_NAMES.len(), 6);
    assert_eq!(anim::core_embed::EXPORT_FUNCTION_NAMES.len(), 12);

    // The additive slice names are strict subsets of their namespace tables.
    let layout_names = set(layout::EXPORT_NAMES);
    for name in ABI_V5_ADDED_LAYOUT_EXPORTS {
        assert!(layout_names.contains(name), "layout table must include export {name}");
    }
    for name in ABI_V5_ADDED_LAYOUT_STICKY_EXPORTS {
        assert!(layout_names.contains(name), "layout table must include export {name}");
    }
    for name in ABI_V5_ADDED_LAYOUT_MATH_EXPORTS {
        assert!(layout_names.contains(name), "layout table must include export {name}");
    }
    let style_names = set(style::EXPORT_NAMES);
    for name in ABI_V5_ADDED_STYLE_EXPORTS {
        assert!(style_names.contains(name), "style table must include export {name}");
    }
    for name in ABI_V5_ADDED_STYLE_QUERY_EXPORTS {
        assert!(style_names.contains(name), "style table must include export {name}");
    }
    for name in ABI_V5_ADDED_STYLE_VALUES_EXPORTS {
        assert!(style_names.contains(name), "style table must include export {name}");
    }
    for name in ABI_V5_ADDED_STYLE_VALUES_EXT_EXPORTS {
        assert!(style_names.contains(name), "style table must include export {name}");
    }
    for name in ABI_V5_ADDED_STYLE_VALABI_EXPORTS {
        assert!(style_names.contains(name), "style table must include export {name}");
    }
    for name in ABI_V5_ADDED_STYLE_INLINE_EXPORTS {
        assert!(style_names.contains(name), "style table must include export {name}");
    }
    for name in ABI_V5_ADDED_STYLE_INLINE_EXT_EXPORTS {
        assert!(style_names.contains(name), "style table must include export {name}");
    }
    for name in ABI_V5_ADDED_STYLE_CLIP_EXPORTS {
        assert!(style_names.contains(name), "style table must include export {name}");
    }
    for name in ABI_V5_ADDED_STYLE_EXTRAS_EXPORTS {
        assert!(style_names.contains(name), "style table must include export {name}");
    }
    for name in ABI_V5_ADDED_STYLE_SVG_PAINT_EXPORTS {
        assert!(style_names.contains(name), "style table must include export {name}");
    }
    let render_names = set(render_plan::EXPORT_NAMES);
    for name in ABI_V5_ADDED_RENDER_EXPORTS {
        assert!(render_names.contains(name), "render table must include export {name}");
    }
    for name in ABI_V5_ADDED_RENDER_STEP_MATRIX_EXPORTS {
        assert!(render_names.contains(name), "render table must include export {name}");
    }
    for name in ABI_V5_ADDED_RENDER_CONIC_EXPORTS {
        assert!(render_names.contains(name), "render table must include export {name}");
    }
    for name in ABI_V5_ADDED_RENDER_GROUP_BOUNDS_EXPORTS {
        assert!(render_names.contains(name), "render table must include export {name}");
    }
    let svg_names = set(svg::EXPORT_NAMES);
    for name in ABI_V5_ADDED_SVG_EXPORTS {
        assert!(svg_names.contains(name), "svg table must include export {name}");
    }
    let font_names = set(font::EXPORT_NAMES);
    for name in ABI_V5_ADDED_FONT_EXPORTS {
        assert!(font_names.contains(name), "font table must include export {name}");
    }

    let union = abi_v5_function_exports();
    assert_eq!(union.len(), ABI_V5_EXPECTED_FUNCTION_EXPORTS);
    let unique: BTreeSet<&str> = union.iter().copied().collect();
    assert_eq!(unique.len(), ABI_V5_EXPECTED_FUNCTION_EXPORTS);
    for name in layout::EXPORT_NAMES {
        assert!(name.starts_with("air_layout_"), "layout export {name} prefix");
    }
    for name in style::EXPORT_NAMES {
        assert!(name.starts_with("air_style_"), "style export {name} prefix");
    }
    for name in render_plan::EXPORT_NAMES {
        assert!(name.starts_with("air_render_"), "render export {name} prefix");
    }
    for name in font::EXPORT_NAMES {
        assert!(name.starts_with("fs_"), "font export {name} prefix");
    }
    for name in hit::EXPORT_NAMES {
        assert!(name.starts_with("air_hit_"), "hit export {name} prefix");
    }
    for name in svg::EXPORT_NAMES {
        assert!(name.starts_with("air_svg_"), "svg export {name} prefix");
    }
    for name in anim::EXPORT_NAMES {
        assert!(name.starts_with("air_anim_"), "anim export {name} prefix");
    }
    for name in &arena_handoff::EXPORT_NAMES {
        assert!(name.starts_with("air_arena_"), "arena export {name} prefix");
    }
    assert_eq!(hit::CAPABILITY_BIT, CAP_HIT_TEST);
    assert_eq!(svg::CAPABILITY_BIT, CAP_SVG);
    assert_eq!(anim::CAPABILITY_BIT, CAP_ANIM);
    assert_eq!(layout::CAPABILITY_BIT, CAP_LAYOUT);
    assert_eq!(style::CAPABILITY_BIT, CAP_STYLE);
    assert_eq!(render_plan::CAPABILITY_BIT, CAP_RENDER_PLAN);
    assert_eq!(font::CAPABILITY_BIT, CAP_FONT);
    assert_eq!(arena_handoff::HANDOFF_ABI_VERSION, 1);
}

#[test]
fn unified_namespace_init_force_link_and_live_exports() {
    assert_eq!(layout::force_link(), 54);
    style::force_link();
    style::force_link();
    assert_eq!(style::core_embed::ABI_FUNCTION_EXPORTS.len(), 104);
    assert_eq!(render_plan::init(), 0);
    assert_eq!(render_plan::init(), 0);
    let render_symbols = render_plan::core_embed::export_symbols();
    assert_eq!(render_symbols.len(), 101);
    let render_addresses: BTreeSet<usize> = render_symbols.iter().map(|s| s.address).collect();
    assert_eq!(render_addresses.len(), 101, "render exports must be distinct");
    assert!(render_addresses.iter().all(|&address| address != 0));
    assert_eq!(
        render_plan::core_embed::EXPORT_FUNCTION_COUNT,
        101,
        "the unified core links the render kernel abi-v13 surface"
    );

    font::init();
    hit::init();
    svg::init();
    anim::init();
    arena_handoff::init();
    assert_eq!(hit::core_embed::export_symbols().len(), 11);
    assert_eq!(anim::core_embed::export_symbols().len(), 12);
    assert_eq!(arena_handoff::force_link(), 7);

    assert_eq!(air_core_abi_version(), 5);
    assert_eq!(air_core_capabilities(), 0x7ffffffe);

    // Namespace ABI versions are independent of the core ABI version.
    assert_eq!(layout::core_embed::abi_version(), 2);
    assert_eq!(style::core_embed::abi_version(), 1);
    assert_eq!(render_plan::core_embed::ABI_VERSION, 3);
    assert_eq!(audit_hit_kernel::wasm_abi::air_hit_abi_version(), 1);
    assert_eq!(audit_svg_kernel::wasm_abi::air_svg_abi_version(), 1);
    assert_eq!(audit_anim_kernel::wasm_abi::air_anim_abi_version(), 1);
    assert_eq!(arena_handoff::air_arena_handoff_abi_version(), 1);

    // The 5 layout text-layout slice exports are live (slice ABI 1).
    assert_eq!(
        audit_layout_kernel::text_layout::air_layout_text_abi_version(),
        1
    );
    // The 4 layout sticky-v1 slice exports are live (no version export;
    // displacement stride is 4 u32 words).
    assert_eq!(
        audit_layout_kernel::v2_abi::air_layout_sticky_disp_stride_u32(),
        4
    );
    let sticky_handle = audit_layout_kernel::v2_abi::air_layout_session_new();
    assert_ne!(sticky_handle, 0);
    assert_eq!(
        audit_layout_kernel::v2_abi::air_layout_set_math_expressions(std::ptr::null(), 0),
        0
    );
    assert_eq!(audit_style_kernel::abi::air_style_extras_stride_u32(), 48);
    assert_eq!(audit_style_kernel::abi::air_style_custom_props_stride_u32(), 5);
    assert_eq!(audit_style_kernel::abi::air_style_extras_count(0), 0);
    assert_eq!(audit_style_kernel::abi::air_style_custom_props_count(0), 0);
    assert_eq!(
        audit_layout_kernel::v2_abi::air_layout_sticky_disp_count(sticky_handle),
        0
    );
    assert_eq!(
        audit_layout_kernel::v2_abi::air_layout_sticky_set_scroll(
            sticky_handle,
            std::ptr::null(),
            0,
        ),
        0
    );
    audit_layout_kernel::v2_abi::air_layout_session_free(sticky_handle);
    // The 8 style selector-parse slice exports are live (slice ABI 1).
    assert_eq!(
        audit_style_kernel::abi::air_style_selector_abi_version(),
        1
    );
    // The 5 style selector-query slice exports are live (slice ABI 1).
    assert_eq!(
        audit_style_kernel::abi::air_style_selector_query_abi_version(),
        1
    );
    assert_eq!(
        audit_style_kernel::abi::air_style_selector_query_result_count(),
        0
    );
    assert_eq!(
        audit_style_kernel::abi::air_style_selector_query_result_ptr(),
        0
    );
    // The 11 style values-parse slice exports are live (slice ABI 1).
    assert_eq!(
        audit_style_kernel::abi::air_style_value_abi_version(),
        1
    );
    assert_eq!(
        audit_style_kernel::abi::air_style_value_result_count(),
        0
    );
    // The 24 M142 VALABI value-kernel exports are live (values-parse-ext,
    // folded under CAP_STYLE_VALUES_PARSE bit 29) and reuse the shared
    // values result buffer / text pool / error code. Zero-length inputs
    // exercise the entry points without needing a wasm32 arena pointer.
    assert_eq!(
        audit_style_kernel::abi::air_style_value_is_valid_isolation(0, 0),
        0
    );
    assert_eq!(audit_style_kernel::abi::air_style_value_result_count(), 1);
    assert_eq!(audit_style_kernel::abi::air_style_value_result_stride(), 16);
    assert_eq!(audit_style_kernel::abi::air_style_value_error_code(), 0);
    assert_eq!(
        audit_style_kernel::abi::air_style_value_evaluate_timing_function(0, 0, 0.5),
        0
    );
    assert_eq!(audit_style_kernel::abi::air_style_value_result_count(), 1);
    assert_eq!(audit_style_kernel::abi::air_style_value_result_stride(), 16);
    assert_eq!(audit_style_kernel::abi::air_style_value_error_code(), 0);
    // The 11 style inline-parse slice exports are live (slice ABI 1).
    assert_eq!(
        audit_style_kernel::abi::air_style_inline_abi_version(),
        1
    );
    assert_eq!(
        audit_style_kernel::abi::air_style_inline_entry_count(),
        0
    );
    // The 6 SVG query slice exports are live (slice ABI 1).
    assert_eq!(
        audit_svg_kernel::wasm_abi::air_svg_query_abi_version(),
        1
    );
    assert_eq!(
        audit_svg_kernel::wasm_abi::air_svg_query_output_len(),
        0
    );
    // The 3 font atlas-plan exports are live (empty output before first plan).
    assert_eq!(audit_font_shaper::atlas_plan::fs_atlas_plan_output_len(), 0);

    // The 15 render abi-v6..v10 exports are live on a fresh session.
    let render_handle = audit_render_plan_kernel::wasm_abi::air_render_session_new();
    assert_ne!(render_handle, 0);
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_bg_layer_info_count(render_handle),
        0
    );
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_bg_layer_info_stride_floats(),
        12
    );
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_item_instance_range_count(render_handle),
        0
    );
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_item_instance_range_stride_u32(),
        2
    );
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_clip_refbox_stride_u32(),
        16
    );
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_filter_matrix_count(render_handle),
        0
    );
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_filter_matrix_stride_floats(),
        20
    );
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_bg_geometry_count(render_handle),
        0
    );
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_bg_geometry_stride_floats(),
        24
    );
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_set_context(render_handle, 16.0, 0),
        0
    );
    // The 13 render abi-v11..v13 exports are live on a fresh session.
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_filter_step_matrix_count(render_handle),
        0
    );
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_filter_step_matrix_stride_floats(),
        16
    );
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_bg_conic_count(render_handle),
        0
    );
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_bg_conic_stride_floats(),
        16
    );
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_group_bounds_abi_version(),
        1
    );
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_group_bounds_in_stride_floats(),
        8
    );
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_group_bounds_out_stride_floats(),
        5
    );
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_group_bounds_max_dimension(),
        16384
    );
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_session_free(render_handle),
        1
    );
}

#[test]
fn unified_arena_exports_live_smoke_and_publish_roundtrip() {
    use audit_core::arena::handoff::{self, KIND_STYLE_ROWS, KIND_STYLE_UST1, OWNER_NS_STYLE};
    use audit_core::arena::ArenaSlot;

    handoff::reset_thread_for_test();

    assert_eq!(arena_handoff::air_arena_handoff_abi_version(), 1);
    assert_eq!(arena_handoff::air_arena_segment_count(), 0);
    assert_eq!(arena_handoff::air_arena_segment_epoch(), 0);

    let mut out = [0u32; 8];
    assert_eq!(arena_handoff::air_arena_segment_desc(0, out.as_mut_ptr()), 1);
    assert_eq!(out, [0u32; 8], "invalid id must not write the descriptor buffer");
    assert_eq!(arena_handoff::air_arena_segment_validate(1, 1, 0, 4), 1);
    assert_eq!(arena_handoff::air_arena_segment_release(0), 1);
    assert_eq!(arena_handoff::air_arena_segment_release(1), 1);
    assert!(arena_handoff::air_arena_segment_ptr(1).is_null());
    assert_eq!(
        arena_handoff::air_arena_segment_desc(1, std::ptr::null_mut()),
        9
    );
    let mut raw = [0u8; 40];
    let misaligned = unsafe { raw.as_mut_ptr().add(1) } as *mut u32;
    assert_eq!(arena_handoff::air_arena_segment_desc(1, misaligned), 4);

    // Publish a 2-row STYLE_ROWS segment directly through the Rust
    // registry API and read it back through the 7 core exports.
    let rows = [[0u32; 128], [0u32; 128]];
    let row_ptr = rows.as_ptr() as *const u8;
    let row_len = (rows.len() * 512) as u32;
    let id = handoff::publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        7,
        1,
        KIND_STYLE_ROWS,
        row_ptr,
        row_len,
        4,
    )
    .expect("publish STYLE_ROWS segment");
    assert_eq!(id, 1);
    assert_eq!(arena_handoff::air_arena_segment_count(), 1);
    assert_eq!(arena_handoff::air_arena_segment_epoch(), 1);

    let mut desc = [0u32; 8];
    assert_eq!(arena_handoff::air_arena_segment_desc(id, desc.as_mut_ptr()), 0);
    assert_eq!(
        desc,
        [
            id,
            KIND_STYLE_ROWS,
            ArenaSlot::Style.index() as u32,
            7,
            1,
            row_ptr as usize as u32,
            row_len,
            4,
        ]
    );
    assert_eq!(arena_handoff::air_arena_segment_ptr(id), row_ptr);
    assert_eq!(
        arena_handoff::air_arena_segment_validate(id, KIND_STYLE_ROWS, row_len, 4),
        0
    );
    assert_eq!(arena_handoff::air_arena_segment_validate(id, 2, row_len, 4), 2);
    assert_eq!(
        arena_handoff::air_arena_segment_validate(id, KIND_STYLE_ROWS, row_len + 4, 4),
        3
    );
    assert_eq!(
        arena_handoff::air_arena_segment_validate(id, KIND_STYLE_ROWS, row_len, 8),
        4
    );

    // Empty segment (null pointer, zero length) of another kind for the
    // same owner stays live alongside the rows segment.
    let empty_id = handoff::publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        7,
        1,
        KIND_STYLE_UST1,
        std::ptr::null(),
        0,
        4,
    )
    .expect("publish empty segment");
    assert_eq!(empty_id, 2);
    assert_eq!(arena_handoff::air_arena_segment_count(), 2);
    assert!(arena_handoff::air_arena_segment_ptr(empty_id).is_null());
    assert_eq!(
        arena_handoff::air_arena_segment_validate(empty_id, KIND_STYLE_UST1, 0, 4),
        0
    );
    assert_eq!(
        arena_handoff::air_arena_segment_desc(empty_id, desc.as_mut_ptr()),
        0
    );
    assert_eq!(
        desc,
        [
            empty_id,
            KIND_STYLE_UST1,
            ArenaSlot::Style.index() as u32,
            7,
            1,
            0,
            0,
            4,
        ]
    );

    // Release is single-use: the id is gone afterwards.
    assert_eq!(arena_handoff::air_arena_segment_release(id), 0);
    assert_eq!(arena_handoff::air_arena_segment_count(), 1);
    assert_eq!(arena_handoff::air_arena_segment_desc(id, desc.as_mut_ptr()), 1);
    assert!(arena_handoff::air_arena_segment_ptr(id).is_null());
    assert_eq!(arena_handoff::air_arena_segment_release(id), 1);
    assert_eq!(
        arena_handoff::air_arena_segment_validate(id, KIND_STYLE_ROWS, row_len, 4),
        1
    );

    // A newer owner generation retires the older live segment as stale.
    let id3 = handoff::publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        7,
        2,
        KIND_STYLE_ROWS,
        row_ptr,
        row_len,
        4,
    )
    .expect("publish generation 2");
    assert_eq!(id3, 3);
    assert_eq!(
        arena_handoff::air_arena_segment_desc(empty_id, desc.as_mut_ptr()),
        5
    );
    assert!(arena_handoff::air_arena_segment_ptr(empty_id).is_null());
    assert_eq!(
        arena_handoff::air_arena_segment_validate(empty_id, KIND_STYLE_UST1, 0, 4),
        5
    );
    assert_eq!(arena_handoff::air_arena_segment_release(empty_id), 5);
    assert_eq!(arena_handoff::air_arena_segment_count(), 1);
    assert_eq!(arena_handoff::air_arena_segment_desc(id3, desc.as_mut_ptr()), 0);
    assert_eq!(arena_handoff::air_arena_segment_release(id3), 0);
    assert_eq!(arena_handoff::air_arena_segment_count(), 0);
    assert_eq!(arena_handoff::air_arena_segment_epoch(), 5);
}
