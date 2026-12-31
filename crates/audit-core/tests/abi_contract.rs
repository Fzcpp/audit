use std::collections::BTreeSet;

use audit_core::{
    air_core_abi_version, air_core_capabilities, font, layout, render_plan, style, ABI_VERSION,
    CAP_FONT, CAP_LAYOUT, CAP_RENDER_PLAN, CAP_RESERVED_BIT0, CAP_SHARED_MEMORY, CAP_STYLE,
    CAP_ZERO_COPY_ARENA, CORE_EXPORT_NAMES, KNOWN_CAPABILITIES, LINKED_CAPABILITIES,
    NAMESPACE_CAPABILITIES,
};
#[cfg(feature = "abi-v2")]
use audit_core::{
    anim, hit, svg, CAP_ANIM, CAP_HIT_TEST, CAP_RENDER_EXT, CAP_SVG, CAP_TEXT,
};
#[cfg(feature = "abi-v3")]
use audit_core::{arena_handoff, CAP_ARENA_HANDOFF};
#[cfg(feature = "abi-v4")]
use audit_core::{CAP_RENDER_FILTERS_GROUPS, CAP_RENDER_RESOURCES};
#[cfg(feature = "abi-v5")]
use audit_core::{
    CAP_FONT_ATLAS_PLAN, CAP_LAYOUT_STICKY_V1, CAP_LAYOUT_TEXT, CAP_RENDER_BG_CONIC,
    CAP_RENDER_BG_GEOMETRY, CAP_RENDER_FILTER_MATRIX, CAP_RENDER_FILTER_STEP_MATRIX,
    CAP_RENDER_GEOM_CLIP, CAP_RENDER_GROUP_BOUNDS, CAP_RENDER_S2F_CONTEXT,
    CAP_RENDER_S2I_INSTANCE_RANGE, CAP_STYLE_INLINE_PARSE, CAP_STYLE_SELECTOR_PARSE,
    CAP_STYLE_SELECTOR_QUERY, CAP_STYLE_VALUES_PARSE, CAP_SVG_QUERY,
};

const ABI_MD: &str = include_str!("../ABI.md");
const README_MD: &str = include_str!("../README.md");
const CARGO_TOML: &str = include_str!("../Cargo.toml");

const EXPECTED_TOTAL_EXPORTS: usize = 109;

/// The 109-function core ABI v1 contract, independent of the active Cargo
/// feature profile: under `abi-v2` the layout/render modules expose their 40
/// / 52-name v2 tables, so the 15 additive v2 names are filtered back out.
fn all_contract_exports() -> Vec<&'static str> {
    let mut names = Vec::with_capacity(EXPECTED_TOTAL_EXPORTS);
    names.extend_from_slice(&CORE_EXPORT_NAMES);
    names.extend_from_slice(layout::EXPORT_NAMES);
    names.extend_from_slice(style::EXPORT_NAMES);
    names.extend_from_slice(render_plan::EXPORT_NAMES);
    names.extend_from_slice(font::EXPORT_NAMES);
    #[cfg(feature = "abi-v2")]
    names.retain(|name| {
        !ABI_V2_ADDED_LAYOUT_EXPORTS.contains(name)
            && !ABI_V2_ADDED_RENDER_EXPORTS.contains(name)
    });
    #[cfg(feature = "abi-v3")]
    names.retain(|name| {
        !ABI_V3_ADDED_LAYOUT_EXPORTS.contains(name)
            && !ABI_V3_ADDED_STYLE_EXPORTS.contains(name)
            && !ABI_V3_ADDED_RENDER_EXPORTS.contains(name)
            && !ABI_V3_ADDED_ARENA_EXPORTS.contains(name)
    });
    #[cfg(feature = "abi-v4")]
    names.retain(|name| !ABI_V4_ADDED_RENDER_EXPORTS.contains(name));
    #[cfg(feature = "abi-v5")]
    names.retain(|name| {
        !ABI_V5_ADDED_LAYOUT_EXPORTS.contains(name)
            && !ABI_V5_ADDED_LAYOUT_STICKY_EXPORTS.contains(name)
            && !ABI_V5_ADDED_STYLE_EXPORTS.contains(name)
            && !ABI_V5_ADDED_STYLE_QUERY_EXPORTS.contains(name)
            && !ABI_V5_ADDED_STYLE_VALUES_EXPORTS.contains(name)
            && !ABI_V5_ADDED_STYLE_VALUES_EXT_EXPORTS.contains(name)
            && !ABI_V5_ADDED_STYLE_INLINE_EXPORTS.contains(name)
            && !ABI_V5_ADDED_STYLE_INLINE_EXT_EXPORTS.contains(name)
            && !ABI_V5_ADDED_STYLE_CLIP_EXPORTS.contains(name)
            && !ABI_V5_ADDED_STYLE_EXTRAS_EXPORTS.contains(name)
            && !ABI_V5_ADDED_LAYOUT_MATH_EXPORTS.contains(name)
            && !ABI_V5_ADDED_RENDER_EXPORTS.contains(name)
            && !ABI_V5_ADDED_RENDER_STEP_MATRIX_EXPORTS.contains(name)
            && !ABI_V5_ADDED_RENDER_CONIC_EXPORTS.contains(name)
            && !ABI_V5_ADDED_RENDER_GROUP_BOUNDS_EXPORTS.contains(name)
            && !ABI_V5_ADDED_SVG_EXPORTS.contains(name)
            && !ABI_V5_ADDED_FONT_EXPORTS.contains(name)
    });
    names
}

#[cfg(not(feature = "abi-v2"))]
#[test]
fn core_abi_version_is_one() {
    assert_eq!(ABI_VERSION, 1);
    assert_eq!(air_core_abi_version(), 1);
}

#[cfg(not(feature = "abi-v2"))]
#[test]
fn linked_capabilities_are_canonical_mask_and_within_known_mask() {
    let capabilities = air_core_capabilities();
    assert_eq!(
        LINKED_CAPABILITIES,
        CAP_LAYOUT | CAP_STYLE | CAP_RENDER_PLAN | CAP_FONT | CAP_SHARED_MEMORY | CAP_ZERO_COPY_ARENA
    );
    assert_eq!(LINKED_CAPABILITIES, 0x7e);
    assert_eq!(LINKED_CAPABILITIES, KNOWN_CAPABILITIES);
    assert_eq!(capabilities, 0x7e);
    assert_eq!(capabilities & !KNOWN_CAPABILITIES, 0);
    assert_eq!(capabilities & CAP_RESERVED_BIT0, 0, "bit 0 is reserved");
    assert_eq!(capabilities & NAMESPACE_CAPABILITIES, NAMESPACE_CAPABILITIES);
    assert_eq!(capabilities & CAP_SHARED_MEMORY, CAP_SHARED_MEMORY);
    assert_eq!(capabilities & CAP_ZERO_COPY_ARENA, CAP_ZERO_COPY_ARENA);
    assert_eq!(KNOWN_CAPABILITIES, 0x7e);
    assert_eq!(KNOWN_CAPABILITIES.count_ones(), 6);
    assert_eq!(NAMESPACE_CAPABILITIES, 0x1e);
    assert_eq!(NAMESPACE_CAPABILITIES.count_ones(), 4);
}

#[cfg(not(feature = "abi-v2"))]
#[test]
fn namespace_export_lists_match_linked_kernel_embed_tables() {
    let set = |names: &[&'static str]| names.iter().copied().collect::<BTreeSet<_>>();
    assert_eq!(
        set(layout::EXPORT_NAMES),
        set(&layout::core_embed::EXPORTS)
    );
    assert_eq!(
        set(style::EXPORT_NAMES),
        set(&style::core_embed::ABI_FUNCTION_EXPORTS)
    );
    assert_eq!(
        set(render_plan::EXPORT_NAMES),
        set(&render_plan::core_embed::EXPORT_FUNCTION_NAMES)
    );
    assert_eq!(set(font::EXPORT_NAMES), set(&font::core_embed::EXPORTS));
    assert_eq!(layout::core_embed::EXPORTS.len(), 34);
    assert_eq!(style::core_embed::ABI_FUNCTION_EXPORTS.len(), 15);
    assert_eq!(render_plan::core_embed::EXPORT_FUNCTION_NAMES.len(), 43);
    assert_eq!(font::core_embed::EXPORTS.len(), 15);
}

#[cfg(not(feature = "abi-v2"))]
#[test]
fn namespace_init_and_force_link_are_idempotent_and_retain_exports() {
    assert_eq!(layout::force_link(), layout::EXPORT_NAMES.len());
    assert_eq!(layout::force_link(), 34);
    assert_eq!(layout::init(), layout::core_embed::V2_ABI_VERSION);
    assert_eq!(layout::init(), 2);

    style::force_link();
    style::force_link();
    style::init();
    style::init();
    assert_eq!(style::core_embed::abi_version(), 1);

    assert_eq!(render_plan::init(), 0);
    assert_eq!(render_plan::init(), 0);
    let render_symbols = render_plan::core_embed::export_symbols();
    assert_eq!(render_symbols.len(), 43);
    let render_addresses: BTreeSet<usize> = render_symbols.iter().map(|s| s.address).collect();
    assert_eq!(render_addresses.len(), 43, "render exports must be distinct");
    assert!(render_addresses.iter().all(|&address| address != 0));
    assert_eq!(
        render_plan::core_embed::ABI_VERSION,
        audit_render_plan_kernel::AIR_RENDER_ABI_VERSION
    );

    font::init();
    font::init();

    assert_eq!(air_core_abi_version(), 1);
    assert_eq!(air_core_capabilities(), 0x7e);
}

#[cfg(not(feature = "abi-v2"))]
#[test]
fn capability_bits_are_single_distinct_bits_matching_namespace_modules() {
    // Canonical mapping (M102/M110/M113/M114/M99 majority):
    // bit0 RESERVED, bit1 LAYOUT, bit2 STYLE, bit3 RENDER_PLAN, bit4 FONT,
    // bit5 SHARED_MEMORY, bit6 ZERO_COPY_ARENA; KNOWN_MASK = 0x7e.
    assert_eq!(CAP_RESERVED_BIT0, 0x01);
    assert_eq!(CAP_LAYOUT, 0x02);
    assert_eq!(CAP_STYLE, 0x04);
    assert_eq!(CAP_RENDER_PLAN, 0x08);
    assert_eq!(CAP_FONT, 0x10);
    assert_eq!(CAP_SHARED_MEMORY, 0x20);
    assert_eq!(CAP_ZERO_COPY_ARENA, 0x40);
    let bits = [CAP_LAYOUT, CAP_STYLE, CAP_RENDER_PLAN, CAP_FONT];
    for (i, bit) in bits.iter().enumerate() {
        assert_eq!(bit.count_ones(), 1, "namespace bit {i} must be a single bit");
        assert_eq!(*bit, 1 << (i + 1), "namespace bit {i} must be bit {} (bit0 reserved)", i + 1);
        for (j, other) in bits.iter().enumerate() {
            if i != j {
                assert_eq!(bit & other, 0, "bits {i} and {j} must not overlap");
            }
        }
    }
    assert_eq!(CAP_SHARED_MEMORY.count_ones(), 1);
    assert_eq!(CAP_ZERO_COPY_ARENA.count_ones(), 1);
    assert_eq!(KNOWN_CAPABILITIES & CAP_RESERVED_BIT0, 0, "bit 0 must not be in the known mask");
    assert!(KNOWN_CAPABILITIES & CAP_SHARED_MEMORY != 0);
    assert!(KNOWN_CAPABILITIES & CAP_ZERO_COPY_ARENA != 0);
    assert_eq!(
        KNOWN_CAPABILITIES,
        CAP_LAYOUT | CAP_STYLE | CAP_RENDER_PLAN | CAP_FONT | CAP_SHARED_MEMORY | CAP_ZERO_COPY_ARENA
    );
    assert_eq!(NAMESPACE_CAPABILITIES, CAP_LAYOUT | CAP_STYLE | CAP_RENDER_PLAN | CAP_FONT);
    assert_eq!(layout::CAPABILITY_BIT, CAP_LAYOUT);
    assert_eq!(style::CAPABILITY_BIT, CAP_STYLE);
    assert_eq!(render_plan::CAPABILITY_BIT, CAP_RENDER_PLAN);
    assert_eq!(font::CAPABILITY_BIT, CAP_FONT);
}

#[cfg(not(feature = "abi-v2"))]
#[test]
fn namespace_export_counts_match_union_contract() {
    assert_eq!(CORE_EXPORT_NAMES.len(), 2);
    assert_eq!(layout::EXPORT_NAMES.len(), 34);
    assert_eq!(style::EXPORT_NAMES.len(), 15);
    assert_eq!(render_plan::EXPORT_NAMES.len(), 43);
    assert_eq!(font::EXPORT_NAMES.len(), 15);
    assert_eq!(
        CORE_EXPORT_NAMES.len()
            + layout::EXPORT_NAMES.len()
            + style::EXPORT_NAMES.len()
            + render_plan::EXPORT_NAMES.len()
            + font::EXPORT_NAMES.len(),
        EXPECTED_TOTAL_EXPORTS
    );
}

#[cfg(not(feature = "abi-v2"))]
#[test]
fn union_has_109_unique_export_names_with_namespace_prefixes() {
    let names = all_contract_exports();
    assert_eq!(names.len(), EXPECTED_TOTAL_EXPORTS);
    let unique: BTreeSet<&str> = names.iter().copied().collect();
    assert_eq!(
        unique.len(),
        EXPECTED_TOTAL_EXPORTS,
        "duplicate export name in contract"
    );
    assert_eq!(
        CORE_EXPORT_NAMES,
        ["air_core_abi_version", "air_core_capabilities"]
    );
    for name in layout::EXPORT_NAMES {
        assert!(name.starts_with("air_layout_"), "layout export {name} prefix");
    }
    for name in style::EXPORT_NAMES {
        assert!(name.starts_with("air_style_"), "style export {name} prefix");
    }
    for name in render_plan::EXPORT_NAMES {
        assert!(
            name.starts_with("air_render_"),
            "render export {name} prefix"
        );
    }
    for name in font::EXPORT_NAMES {
        assert!(name.starts_with("fs_"), "font export {name} prefix");
    }
}

#[test]
fn abi_md_documents_every_contract_export() {
    for name in all_contract_exports() {
        let call = format!("{name}(");
        assert!(
            ABI_MD.contains(&call),
            "ABI.md must document `{name}` with its signature"
        );
    }
    assert!(
        ABI_MD.contains("109"),
        "ABI.md must state the 109-function union count"
    );
    assert!(
        ABI_MD.contains("112 combined exports"),
        "ABI.md must state the 112 combined-export count (109 functions + 3 linker exports)"
    );
    assert!(
        ABI_MD.contains("101..107"),
        "ABI.md must state the AST1 tree error range 101..107 (100 + tree_err 1..7)"
    );
    assert!(
        !ABI_MD.contains("100..106"),
        "ABI.md must not state the stale AST1 tree error range 100..106"
    );
    for bit in ["0x01", "0x02", "0x04", "0x08", "0x10", "0x20", "0x40", "0x7e"] {
        assert!(ABI_MD.contains(bit), "ABI.md must document capability bit {bit}");
    }
    for name in [
        "CAP_LAYOUT",
        "CAP_STYLE",
        "CAP_RENDER_PLAN",
        "CAP_FONT",
        "CAP_SHARED_MEMORY",
        "CAP_ZERO_COPY_ARENA",
        "KNOWN_CAPABILITIES",
    ] {
        assert!(ABI_MD.contains(name), "ABI.md must document capability constant {name}");
    }
    for symbol in ["`memory`", "`__data_end`", "`__heap_base`"] {
        assert!(
            ABI_MD.contains(symbol),
            "ABI.md must document linker export {symbol}"
        );
    }
}

#[test]
fn abi_md_mentions_only_known_export_identifiers() {
    let known: BTreeSet<&str> = abi_v5_function_exports().into_iter().collect();
    // M545: ABI.md documents the removal of the clip-parse-box-probe test
    // probe from the v5 core surface by naming it outside the export tables.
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
                    "ABI.md mentions export-like identifier `{token}` outside the 288-function v1+v2+v3+v4+v5 contract"
                );
                break;
            }
        }
    }
}

#[cfg(not(feature = "abi-v2"))]
#[test]
fn linked_namespaces_answer_through_the_shared_core() {
    assert_eq!(layout::core_embed::abi_version(), 2);
    assert_eq!(style::core_embed::abi_version(), 1);
    assert_eq!(render_plan::core_embed::ABI_VERSION, 3);
    assert_eq!(
        layout::core_embed::v2_abi::air_layout_output_stride(),
        136
    );
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_item_stride_floats(),
        72
    );
    assert_eq!(font::core_embed::exports::fs_units_per_em(), 0);
    assert_eq!(font::core_embed::exports::fs_line_height_px(), 0.0);

    let layout_handle = layout::core_embed::v2_abi::air_layout_session_new();
    assert_ne!(layout_handle, 0);
    let style_handle = style::core_embed::session_new();
    assert_ne!(style_handle, 0);
    let render_handle = audit_render_plan_kernel::wasm_abi::air_render_session_new();
    assert_ne!(render_handle, 0);

    assert!(!font::core_embed::exports::fs_input_ensure_capacity(8).is_null());
    assert_eq!(air_core_capabilities(), 0x7e);
    assert_eq!(air_core_abi_version(), 1);

    assert!(style::core_embed::session_free(style_handle));
    layout::core_embed::v2_abi::air_layout_session_free(layout_handle);
    assert_eq!(
        audit_render_plan_kernel::wasm_abi::air_render_session_free(render_handle),
        1
    );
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

// ---------------------------------------------------------------------------
// Core ABI v2 expected tables (M199 §7-§8, dual-artifact compatibility
// window C1, M231 additive render text-shadow output exports; retired
// artifact profile — `abi-v2` remains a Cargo feature chained by `abi-v5`).
// The v1 tests above stay authoritative for the default-feature Rust build;
// these tables pin the additive v2 surface the kernel-export and cutover work compares
// against:
//   156 function exports + memory / __data_end / __heap_base = 159 exports
//   caps 0xffe (bits 1..11; bit 0 reserved, bits 12..31 reserved)
//   new namespaces: air_hit_ (11), air_svg_ (9), air_anim_ (12)
//   namespace ABIs: layout stays 2, style 1, render 3; hit/svg/anim are 1.
// ---------------------------------------------------------------------------

const ABI_V2_ADDED_LAYOUT_EXPORTS: [&str; 6] = [
    "air_layout_glyphs_count",
    "air_layout_glyphs_ptr",
    "air_layout_glyphs_stride",
    "air_layout_set_text_options",
    "air_layout_text_out_len",
    "air_layout_text_out_ptr",
];

const ABI_V2_ADDED_RENDER_EXPORTS: [&str; 9] = [
    "air_render_clip_table_height",
    "air_render_clip_table_len",
    "air_render_clip_table_ptr",
    "air_render_clip_table_width",
    "air_render_draw_item_count",
    "air_render_draw_items_ptr",
    "air_render_set_side_tables",
    "air_render_text_shadow_count",
    "air_render_text_shadow_ptr",
];

const ABI_V2_HIT_EXPORTS: [&str; 11] = [
    "air_hit_abi_version",
    "air_hit_hit_count",
    "air_hit_hits_ptr",
    "air_hit_input_ensure",
    "air_hit_last_status",
    "air_hit_path_count",
    "air_hit_path_ptr",
    "air_hit_session_free",
    "air_hit_session_new",
    "air_hit_set_scene",
    "air_hit_test",
];

const ABI_V2_SVG_EXPORTS: [&str; 9] = [
    "air_svg_abi_version",
    "air_svg_input_ensure",
    "air_svg_last_status",
    "air_svg_output_len",
    "air_svg_output_ptr",
    "air_svg_serialize",
    "air_svg_session_free",
    "air_svg_session_new",
    "air_svg_set_input",
];

const ABI_V2_ANIM_EXPORTS: [&str; 12] = [
    "air_anim_abi_version",
    "air_anim_input_ensure",
    "air_anim_last_status",
    "air_anim_sample",
    "air_anim_session_free",
    "air_anim_session_new",
    "air_anim_set_keyframes",
    "air_anim_set_side_tables",
    "air_anim_side_tables_ptr",
    "air_anim_side_tables_word_count",
    "air_anim_styles_count",
    "air_anim_styles_ptr",
];

const ABI_V2_CAP_TEXT: u32 = 0x80;
const ABI_V2_CAP_HIT_TEST: u32 = 0x100;
const ABI_V2_CAP_SVG: u32 = 0x200;
const ABI_V2_CAP_ANIM: u32 = 0x400;
const ABI_V2_CAP_RENDER_EXT: u32 = 0x800;
const ABI_V2_KNOWN_CAPABILITIES: u32 = 0xffe;
const ABI_V2_EXPECTED_FUNCTION_EXPORTS: usize = 156;
const ABI_V2_EXPECTED_EXPORTS: usize = 159;

fn abi_v2_function_exports() -> Vec<&'static str> {
    let mut names = all_contract_exports();
    names.extend_from_slice(&ABI_V2_ADDED_LAYOUT_EXPORTS);
    names.extend_from_slice(&ABI_V2_ADDED_RENDER_EXPORTS);
    names.extend_from_slice(&ABI_V2_HIT_EXPORTS);
    names.extend_from_slice(&ABI_V2_SVG_EXPORTS);
    names.extend_from_slice(&ABI_V2_ANIM_EXPORTS);
    names
}

#[test]
fn abi_v2_expected_tables_are_additive_and_counts_match_survey() {
    let v1 = all_contract_exports();
    let v2 = abi_v2_function_exports();
    assert_eq!(v1.len(), EXPECTED_TOTAL_EXPORTS);
    assert_eq!(v2.len(), ABI_V2_EXPECTED_FUNCTION_EXPORTS);
    assert_eq!(
        ABI_V2_EXPECTED_EXPORTS,
        ABI_V2_EXPECTED_FUNCTION_EXPORTS + 3,
        "156 functions + memory/__data_end/__heap_base = 159 exports"
    );
    assert_eq!(v2.len() - v1.len(), 47, "v2 adds 6+9+11+9+12 = 47 functions");

    let unique: BTreeSet<&str> = v2.iter().copied().collect();
    assert_eq!(unique.len(), ABI_V2_EXPECTED_FUNCTION_EXPORTS, "duplicate v2 export name");
    for name in &v1 {
        assert!(unique.contains(name), "v2 must keep v1 export `{name}` verbatim");
    }

    let count = |prefix: &str| v2.iter().filter(|name| name.starts_with(prefix)).count();
    assert_eq!(count("air_core_"), 2);
    assert_eq!(count("air_layout_"), 40);
    assert_eq!(count("air_style_"), 15);
    assert_eq!(count("air_render_"), 52);
    assert_eq!(count("fs_"), 15);
    assert_eq!(count("air_hit_"), ABI_V2_HIT_EXPORTS.len());
    assert_eq!(count("air_svg_"), ABI_V2_SVG_EXPORTS.len());
    assert_eq!(count("air_anim_"), ABI_V2_ANIM_EXPORTS.len());

    assert_eq!(ABI_V2_ADDED_LAYOUT_EXPORTS.len(), 6);
    assert_eq!(ABI_V2_ADDED_RENDER_EXPORTS.len(), 9);
    assert_eq!(ABI_V2_HIT_EXPORTS.len(), 11);
    assert_eq!(ABI_V2_SVG_EXPORTS.len(), 9);
    assert_eq!(ABI_V2_ANIM_EXPORTS.len(), 12);
}

#[test]
fn abi_v2_new_namespace_prefixes_are_disjoint_and_carry_abi_version() {
    let v1_prefixes = ["air_core_", "air_layout_", "air_style_", "air_render_", "fs_"];
    let new_tables: [(&str, &[&str]); 3] = [
        ("air_hit_", &ABI_V2_HIT_EXPORTS),
        ("air_svg_", &ABI_V2_SVG_EXPORTS),
        ("air_anim_", &ABI_V2_ANIM_EXPORTS),
    ];
    for (prefix, names) in new_tables {
        assert_eq!(names[0], format!("{prefix}abi_version"));
        for name in names {
            assert!(name.starts_with(prefix), "export `{name}` must carry prefix `{prefix}`");
            for old in v1_prefixes {
                assert!(!name.starts_with(old), "export `{name}` must not collide with `{old}`");
            }
        }
    }
    for old in [
        "air_layout_glyphs_count",
        "air_layout_set_text_options",
        "air_layout_text_out_ptr",
        "air_render_set_side_tables",
        "air_render_draw_items_ptr",
        "air_render_clip_table_ptr",
        "air_render_text_shadow_count",
        "air_render_text_shadow_ptr",
    ] {
        assert!(
            ABI_V2_ADDED_LAYOUT_EXPORTS.contains(&old) || ABI_V2_ADDED_RENDER_EXPORTS.contains(&old),
            "added export `{old}` must be listed in the v2 table"
        );
    }
}

#[test]
fn abi_v2_capability_mask_is_bits_one_through_eleven() {
    let v1_mask =
        CAP_LAYOUT | CAP_STYLE | CAP_RENDER_PLAN | CAP_FONT | CAP_SHARED_MEMORY | CAP_ZERO_COPY_ARENA;
    assert_eq!(v1_mask, 0x7e);
    assert_eq!(CAP_RESERVED_BIT0, 0x01);
    let v1_namespace_bits = CAP_LAYOUT | CAP_STYLE | CAP_RENDER_PLAN | CAP_FONT;
    assert_eq!(v1_namespace_bits, 0x1e);

    assert_eq!(ABI_V2_CAP_TEXT, 0x80);
    assert_eq!(ABI_V2_CAP_HIT_TEST, 0x100);
    assert_eq!(ABI_V2_CAP_SVG, 0x200);
    assert_eq!(ABI_V2_CAP_ANIM, 0x400);
    assert_eq!(ABI_V2_CAP_RENDER_EXT, 0x800);
    assert_eq!(ABI_V2_KNOWN_CAPABILITIES, 0xffe);
    assert_eq!(ABI_V2_KNOWN_CAPABILITIES.count_ones(), 11);
    assert_eq!(ABI_V2_KNOWN_CAPABILITIES & CAP_RESERVED_BIT0, 0, "bit 0 stays reserved");
    assert_eq!(ABI_V2_KNOWN_CAPABILITIES & !0xffe, 0, "bits 12..31 stay reserved");
    assert_eq!(v1_mask & !ABI_V2_KNOWN_CAPABILITIES, 0, "v1 mask is a subset of v2");

    let new_bits = ABI_V2_CAP_TEXT
        | ABI_V2_CAP_HIT_TEST
        | ABI_V2_CAP_SVG
        | ABI_V2_CAP_ANIM
        | ABI_V2_CAP_RENDER_EXT;
    assert_eq!(new_bits, 0xf80);
    assert_eq!(v1_mask | new_bits, ABI_V2_KNOWN_CAPABILITIES);
    for bit in [
        ABI_V2_CAP_TEXT,
        ABI_V2_CAP_HIT_TEST,
        ABI_V2_CAP_SVG,
        ABI_V2_CAP_ANIM,
        ABI_V2_CAP_RENDER_EXT,
    ] {
        assert_eq!(bit.count_ones(), 1, "v2 feature bit must be a single bit");
        assert_eq!(bit & v1_mask, 0, "v2 feature bit must not overlap v1 bits");
        assert_eq!(bit & ABI_V2_KNOWN_CAPABILITIES, bit);
    }
}

#[test]
fn cargo_feature_abi_v2_is_default_off_and_wires_kernel_features() {
    assert!(CARGO_TOML.contains("default = []"), "abi-v2 must stay default off");
    assert!(CARGO_TOML.contains("abi-v2 = ["), "abi-v2 feature must be declared");
    for needle in [
        "\"audit-layout-kernel/abi-v2\"",
        "\"audit-render-plan-kernel/abi-v2\"",
        "\"audit-hit-kernel/wasm-abi\"",
        "\"audit-svg-kernel/wasm-abi\"",
        "\"audit-svg-kernel/core-embed\"",
        "\"audit-anim-kernel/wasm-abi\"",
        // M307 (S2h-1): core abi-v2 links the anim-v2 extension flags.
        "\"audit-anim-kernel/anim-v2\"",
    ] {
        assert!(
            CARGO_TOML.contains(needle),
            "Cargo.toml abi-v2 feature must enable {needle}"
        );
    }
    for crate_name in ["audit-hit-kernel", "audit-svg-kernel", "audit-anim-kernel"] {
        let needle = format!(
            "{crate_name} = {{ path = \"../{crate_name}\", default-features = false }}"
        );
        assert!(
            CARGO_TOML.contains(&needle),
            "Cargo.toml must link {crate_name} with default-features = false"
        );
    }
}

#[cfg(feature = "abi-v2")]
#[test]
fn abi_v2_links_anim_v2_extension_flags() {
    // M307 (S2h-1): the core `abi-v2` feature (inherited by `abi-v3`) enables
    // `audit-anim-kernel/anim-v2`, so the linked `air_anim_sample` accepts
    // flag bit2 (ANC1 context table) and bit3 (ANM1 metadata block) while the
    // 12 `air_anim_*` exports and CAP_ANIM stay unchanged.
    assert_eq!(audit_anim_kernel::session::SAMPLE_FLAGS_KNOWN, 0xf);
    assert_eq!(audit_anim_kernel::extension::CONTEXT_MAGIC, 0x3143_4E41);
    assert_eq!(audit_anim_kernel::extension::METADATA_MAGIC, 0x314D_4E41);
    let handle = audit_anim_kernel::wasm_abi::air_anim_session_new();
    assert_ne!(handle, 0);
    let null = std::ptr::null::<u32>();
    // Flags are validated before the side-tables gate: accepted anim-v2 bits
    // reach STATUS_SIDE_TABLES_NOT_SET (3), unknown bits return 2.
    assert_eq!(
        audit_anim_kernel::wasm_abi::air_anim_sample(handle, 0.0, null, 0, null, 0, 1 << 2),
        3
    );
    assert_eq!(
        audit_anim_kernel::wasm_abi::air_anim_sample(handle, 0.0, null, 0, null, 0, 1 << 3),
        3
    );
    assert_eq!(
        audit_anim_kernel::wasm_abi::air_anim_sample(handle, 0.0, null, 0, null, 0, 0xf),
        3
    );
    assert_eq!(
        audit_anim_kernel::wasm_abi::air_anim_sample(handle, 0.0, null, 0, null, 0, 1 << 4),
        2
    );
    assert_eq!(audit_anim_kernel::wasm_abi::air_anim_session_free(handle), 0);
}

#[test]
fn abi_md_and_readme_document_v2_profile() {
    for name in abi_v2_function_exports() {
        let call = format!("{name}(");
        assert!(
            ABI_MD.contains(&call),
            "ABI.md must document v2 export `{name}` with its signature"
        );
    }
    for needle in [
        "156",
        "159",
        "0xffe",
        "0x80",
        "0x100",
        "0x200",
        "0x400",
        "0x800",
        "CAP_TEXT",
        "CAP_HIT_TEST",
        "CAP_SVG",
        "CAP_ANIM",
        "CAP_RENDER_EXT",
        "KNOWN_CAPABILITIES",
        "abi-v2",
        "Retired ABI 1–4",
    ] {
        assert!(ABI_MD.contains(needle), "ABI.md must document v2 token {needle}");
    }
    for needle in ["abi-v2", "Retired ABI 1–4", "159", "0xffe"] {
        assert!(README_MD.contains(needle), "README.md must mention v2 token {needle}");
    }
}

// ---------------------------------------------------------------------------
// Core ABI v2 live linkage (Cargo feature `abi-v2`, default off): pins the
// active module export tables, capability mask and namespace init hooks. Only
// compiled when the feature is enabled; the default-feature build keeps the
// v1 tests above authoritative.
// ---------------------------------------------------------------------------

#[cfg(all(feature = "abi-v2", not(feature = "abi-v3")))]
mod abi_v2_linked {
    use super::*;

    #[test]
    fn abi_v2_core_exports_report_version_two_and_capabilities_0xffe() {
        assert_eq!(ABI_VERSION, 2);
        assert_eq!(air_core_abi_version(), 2);
        assert_eq!(air_core_capabilities(), 0xffe);
        assert_eq!(LINKED_CAPABILITIES, 0xffe);
        assert_eq!(KNOWN_CAPABILITIES, 0xffe);
        assert_eq!(LINKED_CAPABILITIES, KNOWN_CAPABILITIES);
        assert_eq!(LINKED_CAPABILITIES, ABI_V2_KNOWN_CAPABILITIES);
        assert_eq!(LINKED_CAPABILITIES & CAP_RESERVED_BIT0, 0, "bit 0 is reserved");
        assert_eq!(LINKED_CAPABILITIES & !KNOWN_CAPABILITIES, 0);
        assert_eq!(KNOWN_CAPABILITIES.count_ones(), 11);
        assert_eq!(CAP_TEXT, ABI_V2_CAP_TEXT);
        assert_eq!(CAP_HIT_TEST, ABI_V2_CAP_HIT_TEST);
        assert_eq!(CAP_SVG, ABI_V2_CAP_SVG);
        assert_eq!(CAP_ANIM, ABI_V2_CAP_ANIM);
        assert_eq!(CAP_RENDER_EXT, ABI_V2_CAP_RENDER_EXT);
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
        );
        assert_eq!(CAP_HIT_TEST | CAP_SVG | CAP_ANIM, 0x700);
    }

    #[test]
    fn abi_v2_namespace_tables_match_linked_kernels_and_union_is_156() {
        let set = |names: &[&'static str]| names.iter().copied().collect::<BTreeSet<_>>();
        assert_eq!(set(layout::EXPORT_NAMES), set(&layout::core_embed::EXPORTS));
        // M545: the clip-geometry-box test probe air_style_clip_parse_box_kind
        // is gated on the style kernel's clip-parse-box-probe feature (not
        // enabled by any core profile), so the linked rlib and the core export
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
        assert_eq!(
            set(svg::EXPORT_NAMES),
            set(&svg::core_embed::EXPORT_FUNCTION_NAMES)
        );
        assert_eq!(
            set(anim::EXPORT_NAMES),
            set(&anim::core_embed::EXPORT_FUNCTION_NAMES)
        );

        assert_eq!(layout::EXPORT_NAMES.len(), 40);
        assert_eq!(style::EXPORT_NAMES.len(), 15);
        assert_eq!(render_plan::EXPORT_NAMES.len(), 52);
        assert_eq!(font::EXPORT_NAMES.len(), 15);
        assert_eq!(hit::EXPORT_NAMES.len(), 11);
        assert_eq!(svg::EXPORT_NAMES.len(), 9);
        assert_eq!(anim::EXPORT_NAMES.len(), 12);
        assert_eq!(layout::core_embed::EXPORTS.len(), 40);
        assert_eq!(render_plan::core_embed::EXPORT_FUNCTION_NAMES.len(), 52);
        assert_eq!(hit::core_embed::EXPORT_FUNCTION_NAMES.len(), 11);
        assert_eq!(svg::core_embed::EXPORT_FUNCTION_NAMES.len(), 9);
        assert_eq!(anim::core_embed::EXPORT_FUNCTION_NAMES.len(), 12);

        let mut union: Vec<&'static str> = Vec::with_capacity(ABI_V2_EXPECTED_FUNCTION_EXPORTS);
        union.extend_from_slice(&CORE_EXPORT_NAMES);
        union.extend_from_slice(layout::EXPORT_NAMES);
        union.extend_from_slice(style::EXPORT_NAMES);
        union.extend_from_slice(render_plan::EXPORT_NAMES);
        union.extend_from_slice(font::EXPORT_NAMES);
        union.extend_from_slice(hit::EXPORT_NAMES);
        union.extend_from_slice(svg::EXPORT_NAMES);
        union.extend_from_slice(anim::EXPORT_NAMES);
        assert_eq!(union.len(), ABI_V2_EXPECTED_FUNCTION_EXPORTS);
        let unique: BTreeSet<&str> = union.iter().copied().collect();
        assert_eq!(unique.len(), ABI_V2_EXPECTED_FUNCTION_EXPORTS);
        assert_eq!(set(&union), set(&abi_v2_function_exports()));

        for name in hit::EXPORT_NAMES {
            assert!(name.starts_with("air_hit_"), "hit export {name} prefix");
        }
        for name in svg::EXPORT_NAMES {
            assert!(name.starts_with("air_svg_"), "svg export {name} prefix");
        }
        for name in anim::EXPORT_NAMES {
            assert!(name.starts_with("air_anim_"), "anim export {name} prefix");
        }
        assert_eq!(hit::CAPABILITY_BIT, CAP_HIT_TEST);
        assert_eq!(svg::CAPABILITY_BIT, CAP_SVG);
        assert_eq!(anim::CAPABILITY_BIT, CAP_ANIM);
    }

    #[test]
    fn abi_v2_namespace_init_force_link_and_live_exports() {
        assert_eq!(layout::force_link(), layout::EXPORT_NAMES.len());
        assert_eq!(layout::force_link(), 40);
        assert_eq!(layout::init(), layout::core_embed::V2_ABI_VERSION);
        assert_eq!(layout::init(), 2);

        style::force_link();
        style::force_link();
        style::init();
        style::init();
        assert_eq!(style::core_embed::abi_version(), 1);

        assert_eq!(render_plan::init(), 0);
        assert_eq!(render_plan::init(), 0);
        let render_symbols = render_plan::core_embed::export_symbols();
        assert_eq!(render_symbols.len(), 52);
        let render_addresses: BTreeSet<usize> =
            render_symbols.iter().map(|s| s.address).collect();
        assert_eq!(render_addresses.len(), 52, "render exports must be distinct");
        assert!(render_addresses.iter().all(|&address| address != 0));

        font::init();
        font::init();

        assert_eq!(hit::init(), 0);
        assert_eq!(hit::init(), 0);
        let hit_symbols = hit::core_embed::export_symbols();
        assert_eq!(hit_symbols.len(), 11);
        let hit_addresses: BTreeSet<usize> = hit_symbols.iter().map(|s| s.address).collect();
        assert_eq!(hit_addresses.len(), 11, "hit exports must be distinct");
        assert!(hit_addresses.iter().all(|&address| address != 0));

        svg::init();
        svg::init();

        assert_eq!(anim::init(), 0);
        assert_eq!(anim::init(), 0);
        let anim_symbols = anim::core_embed::export_symbols();
        assert_eq!(anim_symbols.len(), 12);
        let anim_addresses: BTreeSet<usize> = anim_symbols.iter().map(|s| s.address).collect();
        assert_eq!(anim_addresses.len(), 12, "anim exports must be distinct");
        assert!(anim_addresses.iter().all(|&address| address != 0));

        assert_eq!(air_core_abi_version(), 2);
        assert_eq!(air_core_capabilities(), 0xffe);

        // Namespace ABI versions through the linked exports.
        assert_eq!(layout::core_embed::abi_version(), 2);
        assert_eq!(style::core_embed::abi_version(), 1);
        assert_eq!(render_plan::core_embed::ABI_VERSION, 3);
        assert_eq!(audit_hit_kernel::wasm_abi::air_hit_abi_version(), 1);
        assert_eq!(audit_svg_kernel::wasm_abi::air_svg_abi_version(), 1);
        assert_eq!(audit_anim_kernel::wasm_abi::air_anim_abi_version(), 1);
        assert_eq!(hit::core_embed::ABI_VERSION, 1);
        assert_eq!(svg::core_embed::ABI_VERSION, 1);
        assert_eq!(anim::core_embed::ABI_VERSION, 1);

        // Additive layout/render v2 exports are live and callable.
        assert_eq!(audit_layout_kernel::v2_abi::air_layout_glyphs_stride(), 64);
        assert_eq!(
            audit_render_plan_kernel::wasm_abi::air_render_clip_table_height(0),
            0
        );
        assert_eq!(
            audit_render_plan_kernel::wasm_abi::air_render_text_shadow_count(0),
            0
        );
        assert!(audit_render_plan_kernel::wasm_abi::air_render_text_shadow_ptr(0).is_null());

        // Session lifecycle through the three new namespaces.
        let hit_handle = audit_hit_kernel::wasm_abi::air_hit_session_new();
        assert_ne!(hit_handle, 0);
        assert_eq!(
            audit_hit_kernel::wasm_abi::air_hit_session_free(hit_handle),
            0
        );
        let svg_handle = audit_svg_kernel::wasm_abi::air_svg_session_new();
        assert_ne!(svg_handle, 0);
        assert_eq!(
            audit_svg_kernel::wasm_abi::air_svg_session_free(svg_handle),
            0
        );
        let anim_handle = audit_anim_kernel::wasm_abi::air_anim_session_new();
        assert_ne!(anim_handle, 0);
        assert_eq!(
            audit_anim_kernel::wasm_abi::air_anim_session_free(anim_handle),
            0
        );
    }
}

// ---------------------------------------------------------------------------
// Core ABI v3 expected tables (M251, M289): the 156 v2 functions plus 16
// handoff exports (7 arena + 4 layout + 2 style + 3 render) and 3 style
// content-info exports (`audit-style-kernel/content-info`, M289) = 175
// functions + memory / __data_end / __heap_base = 178 exports; capabilities
// 0x1ffe (bit 12 CAP_ARENA_HANDOFF 0x1000); NAMESPACE_CAPABILITIES stays
// 0x71e. The 3 content-info exports are a tolerated optional additive group
// in the strict gates (base 172 functions / 175 exports stay valid).
// ---------------------------------------------------------------------------

const ABI_V3_ADDED_ARENA_EXPORTS: [&str; 7] = [
    "air_arena_handoff_abi_version",
    "air_arena_segment_count",
    "air_arena_segment_desc",
    "air_arena_segment_ptr",
    "air_arena_segment_validate",
    "air_arena_segment_release",
    "air_arena_segment_epoch",
];

const ABI_V3_ADDED_LAYOUT_EXPORTS: [&str; 4] = [
    "air_layout_publish_segments",
    "air_layout_segment_id",
    "air_layout_set_side_tables_ust1_from_segment",
    "air_layout_set_tree_from_segments",
];

const ABI_V3_ADDED_STYLE_EXPORTS: [&str; 5] = [
    "air_style_publish_segments",
    "air_style_segment_id",
    "air_style_content_count",
    "air_style_content_len",
    "air_style_content_ptr",
];

const ABI_V3_ADDED_RENDER_EXPORTS: [&str; 3] = [
    "air_render_set_side_tables_from_segment",
    "air_render_set_styles_from_segment",
    "air_render_set_tree_from_segments",
];

const ABI_V3_CAP_ARENA_HANDOFF: u32 = 0x1000;
const ABI_V3_KNOWN_CAPABILITIES: u32 = 0x1ffe;
const ABI_V3_EXPECTED_FUNCTION_EXPORTS: usize = 175;
const ABI_V3_EXPECTED_EXPORTS: usize = 178;

fn abi_v3_function_exports() -> Vec<&'static str> {
    let mut names = abi_v2_function_exports();
    names.extend_from_slice(&ABI_V3_ADDED_ARENA_EXPORTS);
    names.extend_from_slice(&ABI_V3_ADDED_LAYOUT_EXPORTS);
    names.extend_from_slice(&ABI_V3_ADDED_STYLE_EXPORTS);
    names.extend_from_slice(&ABI_V3_ADDED_RENDER_EXPORTS);
    names
}

#[test]
fn abi_v3_expected_tables_are_additive_and_counts_match_survey() {
    let v2 = abi_v2_function_exports();
    let v3 = abi_v3_function_exports();
    assert_eq!(v2.len(), ABI_V2_EXPECTED_FUNCTION_EXPORTS);
    assert_eq!(v3.len(), ABI_V3_EXPECTED_FUNCTION_EXPORTS);
    assert_eq!(
        ABI_V3_EXPECTED_EXPORTS,
        ABI_V3_EXPECTED_FUNCTION_EXPORTS + 3,
        "175 functions + memory/__data_end/__heap_base = 178 exports"
    );
    assert_eq!(
        v3.len() - v2.len(),
        19,
        "v3 adds 7 arena + 4 layout + 5 style (2 handoff + 3 content-info) + 3 render = 19 functions"
    );

    let unique: BTreeSet<&str> = v3.iter().copied().collect();
    assert_eq!(unique.len(), ABI_V3_EXPECTED_FUNCTION_EXPORTS, "duplicate v3 export name");
    for name in &v2 {
        assert!(unique.contains(name), "v3 must keep v2 export `{name}` verbatim");
    }

    let count = |prefix: &str| v3.iter().filter(|name| name.starts_with(prefix)).count();
    assert_eq!(count("air_core_"), 2);
    assert_eq!(count("air_arena_"), 7);
    assert_eq!(count("air_layout_"), 44);
    assert_eq!(count("air_style_"), 20);
    assert_eq!(count("air_render_"), 55);
    assert_eq!(count("fs_"), 15);
    assert_eq!(count("air_hit_"), 11);
    assert_eq!(count("air_svg_"), 9);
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
        ABI_V3_EXPECTED_FUNCTION_EXPORTS
    );

    assert_eq!(ABI_V3_ADDED_ARENA_EXPORTS.len(), 7);
    assert_eq!(ABI_V3_ADDED_LAYOUT_EXPORTS.len(), 4);
    assert_eq!(ABI_V3_ADDED_STYLE_EXPORTS.len(), 5);
    assert_eq!(ABI_V3_ADDED_RENDER_EXPORTS.len(), 3);
    for name in ABI_V3_ADDED_ARENA_EXPORTS {
        assert!(name.starts_with("air_arena_"), "arena export `{name}` prefix");
    }
    for name in ABI_V3_ADDED_STYLE_EXPORTS {
        assert!(name.starts_with("air_style_"), "style export `{name}` prefix");
    }
    for name in ABI_V3_ADDED_RENDER_EXPORTS {
        assert!(name.starts_with("air_render_"), "render export `{name}` prefix");
    }
    for name in ABI_V3_ADDED_LAYOUT_EXPORTS {
        assert!(name.starts_with("air_layout_"), "layout export `{name}` prefix");
    }
}

#[test]
fn abi_v3_capability_mask_is_bits_one_through_twelve() {
    let v2_mask = ABI_V2_KNOWN_CAPABILITIES;
    assert_eq!(v2_mask, 0xffe);
    assert_eq!(ABI_V3_CAP_ARENA_HANDOFF, 0x1000);
    assert_eq!(ABI_V3_CAP_ARENA_HANDOFF.count_ones(), 1);
    assert_eq!(ABI_V3_KNOWN_CAPABILITIES, 0x1ffe);
    assert_eq!(ABI_V3_KNOWN_CAPABILITIES.count_ones(), 12);
    assert_eq!(ABI_V3_KNOWN_CAPABILITIES & CAP_RESERVED_BIT0, 0, "bit 0 stays reserved");
    assert_eq!(ABI_V3_KNOWN_CAPABILITIES & !0x1ffe, 0, "bits 13..31 stay reserved");
    assert_eq!(v2_mask & !ABI_V3_KNOWN_CAPABILITIES, 0, "v2 mask is a subset of v3");
    assert_eq!(v2_mask | ABI_V3_CAP_ARENA_HANDOFF, ABI_V3_KNOWN_CAPABILITIES);

    // CAP_ARENA_HANDOFF is a feature bit, not a namespace bit: the seven
    // namespace bits stay 0x71e under v3.
    let v3_namespace_bits = CAP_LAYOUT
        | CAP_STYLE
        | CAP_RENDER_PLAN
        | CAP_FONT
        | ABI_V2_CAP_HIT_TEST
        | ABI_V2_CAP_SVG
        | ABI_V2_CAP_ANIM;
    assert_eq!(v3_namespace_bits, 0x71e);
    assert_eq!(v3_namespace_bits.count_ones(), 7);
    assert_eq!(v3_namespace_bits & ABI_V3_CAP_ARENA_HANDOFF, 0);
    assert_eq!(
        v3_namespace_bits
            | CAP_SHARED_MEMORY
            | CAP_ZERO_COPY_ARENA
            | ABI_V2_CAP_TEXT
            | ABI_V2_CAP_RENDER_EXT
            | ABI_V3_CAP_ARENA_HANDOFF,
        ABI_V3_KNOWN_CAPABILITIES
    );
}

#[test]
fn cargo_feature_abi_v3_is_default_off_implies_abi_v2_and_wires_kernel_features() {
    assert!(CARGO_TOML.contains("default = []"), "abi-v3 must stay default off");
    assert!(CARGO_TOML.contains("abi-v3 = ["), "abi-v3 feature must be declared");
    for needle in [
        "\"abi-v2\"",
        "\"audit-layout-kernel/abi-v3\"",
        "\"audit-render-plan-kernel/abi-v3\"",
        "\"audit-style-kernel/abi-v3\"",
        "\"audit-style-kernel/content-info\"",
    ] {
        assert!(
            CARGO_TOML.contains(needle),
            "Cargo.toml abi-v3 feature must enable {needle}"
        );
    }
}

#[test]
fn abi_md_and_readme_document_v3_profile() {
    for name in abi_v3_function_exports() {
        let call = format!("{name}(");
        assert!(
            ABI_MD.contains(&call),
            "ABI.md must document v3 export `{name}` with its signature"
        );
    }
    for needle in [
        "175",
        "178",
        "0x1ffe",
        "0x1000",
        "CAP_ARENA_HANDOFF",
        "KNOWN_CAPABILITIES",
        "abi-v3",
        "Retired ABI 1–4",
        "air_arena_handoff_abi_version",
        "air_arena_segment_count",
        "air_arena_segment_desc",
        "air_arena_segment_ptr",
        "air_arena_segment_validate",
        "air_arena_segment_release",
        "air_arena_segment_epoch",
        "SegmentDesc",
        "SegmentError",
        "STYLE_ROWS",
        "STYLE_UST1",
        "LAYOUT_ROWS",
        "LAYOUT_LINES",
        "LAYOUT_GLYPHS",
        "LAYOUT_TEXT_OUT",
        "FONT_ADVANCES",
        "LAYOUT_STICKY",
        "LAYOUT_PSEUDO",
        "LAYOUT_CLIP_WORDS",
        "LAYOUT_TREE_LINKS",
        "LAYOUT_CHILDREN",
        "INVALID_ID",
        "KIND_MISMATCH",
        "LEN_MISMATCH",
        "MISALIGNED",
        "STALE_GENERATION",
        "STALE_EPOCH",
        "TABLE_FULL_OR_OOM",
        "INVALID_OWNER",
        "INVALID_ARGUMENT",
        "UNSUPPORTED",
    ] {
        assert!(ABI_MD.contains(needle), "ABI.md must document v3 token {needle}");
    }
    for needle in ["abi-v3", "Retired ABI 1–4", "175", "178", "0x1ffe"] {
        assert!(README_MD.contains(needle), "README.md must mention v3 token {needle}");
    }
}

// ---------------------------------------------------------------------------
// Core ABI v3 live linkage (Cargo feature `abi-v3`, implies `abi-v2`).
// ---------------------------------------------------------------------------

#[cfg(all(feature = "abi-v3", not(feature = "abi-v4")))]
mod abi_v3_linked {
    use super::*;

    #[test]
    fn abi_v3_core_exports_report_version_three_and_capabilities_0x1ffe() {
        assert_eq!(ABI_VERSION, 3);
        assert_eq!(air_core_abi_version(), 3);
        assert_eq!(air_core_capabilities(), 0x1ffe);
        assert_eq!(LINKED_CAPABILITIES, 0x1ffe);
        assert_eq!(KNOWN_CAPABILITIES, 0x1ffe);
        assert_eq!(LINKED_CAPABILITIES, KNOWN_CAPABILITIES);
        assert_eq!(LINKED_CAPABILITIES, ABI_V3_KNOWN_CAPABILITIES);
        assert_eq!(LINKED_CAPABILITIES & CAP_RESERVED_BIT0, 0, "bit 0 is reserved");
        assert_eq!(LINKED_CAPABILITIES & !KNOWN_CAPABILITIES, 0);
        assert_eq!(KNOWN_CAPABILITIES.count_ones(), 12);
        assert_eq!(CAP_ARENA_HANDOFF, ABI_V3_CAP_ARENA_HANDOFF);
        assert_eq!(CAP_ARENA_HANDOFF, 0x1000);
        assert_eq!(CAP_TEXT, ABI_V2_CAP_TEXT);
        assert_eq!(CAP_HIT_TEST, ABI_V2_CAP_HIT_TEST);
        assert_eq!(CAP_SVG, ABI_V2_CAP_SVG);
        assert_eq!(CAP_ANIM, ABI_V2_CAP_ANIM);
        assert_eq!(CAP_RENDER_EXT, ABI_V2_CAP_RENDER_EXT);
        assert_eq!(
            NAMESPACE_CAPABILITIES,
            CAP_LAYOUT | CAP_STYLE | CAP_RENDER_PLAN | CAP_FONT | CAP_HIT_TEST | CAP_SVG | CAP_ANIM
        );
        assert_eq!(NAMESPACE_CAPABILITIES, 0x71e);
        assert_eq!(NAMESPACE_CAPABILITIES.count_ones(), 7);
        assert_eq!(
            NAMESPACE_CAPABILITIES & CAP_ARENA_HANDOFF,
            0,
            "arena handoff is a feature bit, not a namespace bit"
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
        );
    }

    #[test]
    fn abi_v3_namespace_tables_match_linked_kernels_and_union_is_175() {
        let set = |names: &[&'static str]| names.iter().copied().collect::<BTreeSet<_>>();
        assert_eq!(set(layout::EXPORT_NAMES), set(&layout::core_embed::EXPORTS));
        // M545: the clip-geometry-box test probe air_style_clip_parse_box_kind
        // is gated on the style kernel's clip-parse-box-probe feature (not
        // enabled by any core profile), so the linked rlib and the core export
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
        assert_eq!(
            set(svg::EXPORT_NAMES),
            set(&svg::core_embed::EXPORT_FUNCTION_NAMES)
        );
        assert_eq!(
            set(anim::EXPORT_NAMES),
            set(&anim::core_embed::EXPORT_FUNCTION_NAMES)
        );
        assert_eq!(set(&arena_handoff::EXPORT_NAMES), set(&ABI_V3_ADDED_ARENA_EXPORTS));

        assert_eq!(layout::EXPORT_NAMES.len(), 44);
        assert_eq!(style::EXPORT_NAMES.len(), 20);
        assert_eq!(render_plan::EXPORT_NAMES.len(), 55);
        assert_eq!(font::EXPORT_NAMES.len(), 15);
        assert_eq!(hit::EXPORT_NAMES.len(), 11);
        assert_eq!(svg::EXPORT_NAMES.len(), 9);
        assert_eq!(anim::EXPORT_NAMES.len(), 12);
        assert_eq!(arena_handoff::EXPORT_NAMES.len(), 7);
        assert_eq!(layout::core_embed::EXPORTS.len(), 44);
        assert_eq!(style::core_embed::ABI_FUNCTION_EXPORTS.len(), 20);
        assert_eq!(render_plan::core_embed::EXPORT_FUNCTION_NAMES.len(), 55);
        assert_eq!(font::core_embed::EXPORTS.len(), 15);
        assert_eq!(hit::core_embed::EXPORT_FUNCTION_NAMES.len(), 11);
        assert_eq!(svg::core_embed::EXPORT_FUNCTION_NAMES.len(), 9);
        assert_eq!(anim::core_embed::EXPORT_FUNCTION_NAMES.len(), 12);

        let mut union: Vec<&'static str> = Vec::with_capacity(ABI_V3_EXPECTED_FUNCTION_EXPORTS);
        union.extend_from_slice(&CORE_EXPORT_NAMES);
        union.extend_from_slice(layout::EXPORT_NAMES);
        union.extend_from_slice(style::EXPORT_NAMES);
        union.extend_from_slice(render_plan::EXPORT_NAMES);
        union.extend_from_slice(font::EXPORT_NAMES);
        union.extend_from_slice(hit::EXPORT_NAMES);
        union.extend_from_slice(svg::EXPORT_NAMES);
        union.extend_from_slice(anim::EXPORT_NAMES);
        union.extend_from_slice(&arena_handoff::EXPORT_NAMES);
        assert_eq!(union.len(), ABI_V3_EXPECTED_FUNCTION_EXPORTS);
        let unique: BTreeSet<&str> = union.iter().copied().collect();
        assert_eq!(unique.len(), ABI_V3_EXPECTED_FUNCTION_EXPORTS);
        assert_eq!(set(&union), set(&abi_v3_function_exports()));

        for name in &arena_handoff::EXPORT_NAMES {
            assert!(name.starts_with("air_arena_"), "arena export {name} prefix");
        }
        assert_eq!(arena_handoff::HANDOFF_ABI_VERSION, 1);
    }

    #[test]
    fn abi_v3_namespace_init_force_link_and_live_exports() {
        assert_eq!(layout::force_link(), layout::EXPORT_NAMES.len());
        assert_eq!(layout::force_link(), 44);
        assert_eq!(layout::init(), layout::core_embed::V2_ABI_VERSION);
        assert_eq!(layout::init(), 2);

        style::force_link();
        style::force_link();
        style::init();
        style::init();
        assert_eq!(style::core_embed::abi_version(), 1);

        assert_eq!(render_plan::init(), 0);
        assert_eq!(render_plan::init(), 0);
        let render_symbols = render_plan::core_embed::export_symbols();
        assert_eq!(render_symbols.len(), 55);
        let render_addresses: BTreeSet<usize> =
            render_symbols.iter().map(|s| s.address).collect();
        assert_eq!(render_addresses.len(), 55, "render exports must be distinct");
        assert!(render_addresses.iter().all(|&address| address != 0));

        font::init();
        font::init();

        assert_eq!(hit::init(), 0);
        assert_eq!(hit::init(), 0);
        let hit_symbols = hit::core_embed::export_symbols();
        assert_eq!(hit_symbols.len(), 11);
        svg::init();
        svg::init();
        assert_eq!(anim::init(), 0);
        assert_eq!(anim::init(), 0);
        let anim_symbols = anim::core_embed::export_symbols();
        assert_eq!(anim_symbols.len(), 12);

        assert_eq!(arena_handoff::force_link(), 7);
        arena_handoff::force_link();
        arena_handoff::init();
        arena_handoff::init();

        assert_eq!(air_core_abi_version(), 3);
        assert_eq!(air_core_capabilities(), 0x1ffe);

        // Namespace ABI versions through the linked exports.
        assert_eq!(layout::core_embed::abi_version(), 2);
        assert_eq!(style::core_embed::abi_version(), 1);
        assert_eq!(render_plan::core_embed::ABI_VERSION, 3);
        assert_eq!(audit_hit_kernel::wasm_abi::air_hit_abi_version(), 1);
        assert_eq!(audit_svg_kernel::wasm_abi::air_svg_abi_version(), 1);
        assert_eq!(audit_anim_kernel::wasm_abi::air_anim_abi_version(), 1);
        assert_eq!(arena_handoff::air_arena_handoff_abi_version(), 1);
    }

    #[test]
    fn abi_v3_arena_exports_live_smoke_and_publish_roundtrip() {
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
}

// ---------------------------------------------------------------------------
// Core ABI v4 expected tables (M367, M348 survey): one aggregated profile
// enabling the render kernel's `abi-v4` (13 S2e filters/groups exports, M297)
// and `abi-v5` (5 S2d resources/image-item exports, M335) on top of v3.
// Exact single surface (no optional group; the 3 style content-info exports
// are REQUIRED):
//   193 function exports = core 2 + arena 7 + layout 44 + style 20 +
//   render 73 + font 15 + hit 11 + svg 9 + anim 12; + memory / __data_end /
//   __heap_base = 196 exports.
//   caps 0x7ffe (bits 1..14): bit 13 CAP_RENDER_FILTERS_GROUPS 0x2000,
//   bit 14 CAP_RENDER_RESOURCES 0x4000.
// ---------------------------------------------------------------------------

const ABI_V4_ADDED_RENDER_EXPORTS: [&str; 18] = [
    "air_render_filter_function_count",
    "air_render_filter_function_ptr",
    "air_render_filter_function_stride_floats",
    "air_render_filter_state_count",
    "air_render_filter_state_ptr",
    "air_render_filter_state_stride_floats",
    "air_render_filter_step_count",
    "air_render_filter_step_ptr",
    "air_render_filter_step_stride_floats",
    "air_render_group_count",
    "air_render_group_ptr",
    "air_render_group_stride_floats",
    "air_render_image_item_count",
    "air_render_image_item_ptr",
    "air_render_image_item_stride_floats",
    "air_render_resource_stride_u32",
    "air_render_set_blend",
    "air_render_set_resources",
];

const ABI_V4_CAP_RENDER_FILTERS_GROUPS: u32 = 0x2000;
const ABI_V4_CAP_RENDER_RESOURCES: u32 = 0x4000;
const ABI_V4_KNOWN_CAPABILITIES: u32 = 0x7ffe;
const ABI_V4_EXPECTED_FUNCTION_EXPORTS: usize = 193;
const ABI_V4_EXPECTED_EXPORTS: usize = 196;

fn abi_v4_function_exports() -> Vec<&'static str> {
    let mut names = abi_v3_function_exports();
    names.extend_from_slice(&ABI_V4_ADDED_RENDER_EXPORTS);
    names
}

#[test]
fn abi_v4_expected_tables_are_additive_and_counts_match_survey() {
    let v3 = abi_v3_function_exports();
    let v4 = abi_v4_function_exports();
    assert_eq!(v3.len(), ABI_V3_EXPECTED_FUNCTION_EXPORTS);
    assert_eq!(v4.len(), ABI_V4_EXPECTED_FUNCTION_EXPORTS);
    assert_eq!(
        ABI_V4_EXPECTED_EXPORTS,
        ABI_V4_EXPECTED_FUNCTION_EXPORTS + 3,
        "193 functions + memory/__data_end/__heap_base = 196 exports"
    );
    assert_eq!(
        v4.len() - v3.len(),
        18,
        "v4 adds 13 S2e render abi-v4 + 5 S2d render abi-v5 exports"
    );

    let unique: BTreeSet<&str> = v4.iter().copied().collect();
    assert_eq!(unique.len(), ABI_V4_EXPECTED_FUNCTION_EXPORTS, "duplicate v4 export name");
    for name in &v3 {
        assert!(unique.contains(name), "v4 must keep v3 export `{name}` verbatim");
    }

    let count = |prefix: &str| v4.iter().filter(|name| name.starts_with(prefix)).count();
    assert_eq!(count("air_core_"), 2);
    assert_eq!(count("air_arena_"), 7);
    assert_eq!(count("air_layout_"), 44);
    assert_eq!(count("air_style_"), 20);
    assert_eq!(count("air_render_"), 73);
    assert_eq!(count("fs_"), 15);
    assert_eq!(count("air_hit_"), 11);
    assert_eq!(count("air_svg_"), 9);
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
        ABI_V4_EXPECTED_FUNCTION_EXPORTS
    );

    assert_eq!(ABI_V4_ADDED_RENDER_EXPORTS.len(), 18);
    for name in ABI_V4_ADDED_RENDER_EXPORTS {
        assert!(name.starts_with("air_render_"), "v4 render export `{name}` prefix");
    }
}

#[test]
fn abi_v4_capability_mask_is_bits_one_through_fourteen() {
    let v3_mask = ABI_V3_KNOWN_CAPABILITIES;
    assert_eq!(v3_mask, 0x1ffe);
    assert_eq!(ABI_V4_CAP_RENDER_FILTERS_GROUPS, 0x2000);
    assert_eq!(ABI_V4_CAP_RENDER_RESOURCES, 0x4000);
    assert_eq!(ABI_V4_CAP_RENDER_FILTERS_GROUPS.count_ones(), 1);
    assert_eq!(ABI_V4_CAP_RENDER_RESOURCES.count_ones(), 1);
    assert_eq!(ABI_V4_CAP_RENDER_FILTERS_GROUPS, 1 << 13);
    assert_eq!(ABI_V4_CAP_RENDER_RESOURCES, 1 << 14);
    assert_eq!(ABI_V4_KNOWN_CAPABILITIES, 0x7ffe);
    assert_eq!(ABI_V4_KNOWN_CAPABILITIES.count_ones(), 14);
    assert_eq!(ABI_V4_KNOWN_CAPABILITIES & CAP_RESERVED_BIT0, 0, "bit 0 stays reserved");
    assert_eq!(ABI_V4_KNOWN_CAPABILITIES & !0x7ffe, 0, "bits 15..31 stay reserved");
    assert_eq!(v3_mask & !ABI_V4_KNOWN_CAPABILITIES, 0, "v3 mask is a subset of v4");
    assert_eq!(
        v3_mask | ABI_V4_CAP_RENDER_FILTERS_GROUPS | ABI_V4_CAP_RENDER_RESOURCES,
        ABI_V4_KNOWN_CAPABILITIES
    );
    assert_eq!(
        ABI_V4_CAP_RENDER_FILTERS_GROUPS & ABI_V4_CAP_RENDER_RESOURCES,
        0,
        "v4 feature bits must be distinct"
    );
    assert_eq!(
        ABI_V4_CAP_RENDER_FILTERS_GROUPS & v3_mask,
        0,
        "v4 feature bits must not overlap v3 bits"
    );

    // Both v4 bits are feature bits, not namespace bits: the seven namespace
    // bits stay 0x71e.
    let v4_namespace_bits = CAP_LAYOUT
        | CAP_STYLE
        | CAP_RENDER_PLAN
        | CAP_FONT
        | ABI_V2_CAP_HIT_TEST
        | ABI_V2_CAP_SVG
        | ABI_V2_CAP_ANIM;
    assert_eq!(v4_namespace_bits, 0x71e);
    assert_eq!(v4_namespace_bits & ABI_V4_CAP_RENDER_FILTERS_GROUPS, 0);
    assert_eq!(v4_namespace_bits & ABI_V4_CAP_RENDER_RESOURCES, 0);
}

#[test]
fn cargo_feature_abi_v4_is_default_off_implies_abi_v3_and_wires_render_abi_v5() {
    assert!(CARGO_TOML.contains("default = []"), "abi-v4 must stay default off");
    assert!(CARGO_TOML.contains("abi-v4 = ["), "abi-v4 feature must be declared");
    for needle in [
        "\"abi-v3\"",
        "\"audit-render-plan-kernel/abi-v5\"",
    ] {
        assert!(
            CARGO_TOML.contains(needle),
            "Cargo.toml abi-v4 feature must enable {needle}"
        );
    }
    // The render kernel's abi-v5 feature implies abi-v4 -> abi-v3 -> abi-v2,
    // so one core feature aggregates the whole 18-export S2e + S2d surface.
    let render_toml = include_str!("../../audit-render-plan-kernel/Cargo.toml");
    assert!(render_toml.contains("abi-v4 = [\"abi-v3\"]"));
    assert!(render_toml.contains("abi-v5 = [\"abi-v4\"]"));
}

#[test]
fn abi_md_and_readme_document_v4_profile() {
    for name in abi_v4_function_exports() {
        let call = format!("{name}(");
        assert!(
            ABI_MD.contains(&call),
            "ABI.md must document v4 export `{name}` with its signature"
        );
    }
    for needle in [
        "193",
        "196",
        "0x7ffe",
        "0x2000",
        "0x4000",
        "CAP_RENDER_FILTERS_GROUPS",
        "CAP_RENDER_RESOURCES",
        "KNOWN_CAPABILITIES",
        "abi-v4",
        "Retired ABI 1–4",
        "air_render_set_blend",
        "air_render_set_resources",
        "air_render_group_count",
        "air_render_filter_state_count",
        "air_render_filter_step_count",
        "air_render_filter_function_count",
        "air_render_image_item_count",
        "air_render_resource_stride_u32",
    ] {
        assert!(ABI_MD.contains(needle), "ABI.md must document v4 token {needle}");
    }
    for needle in ["abi-v4", "Retired ABI 1–4", "193", "196", "0x7ffe"] {
        assert!(README_MD.contains(needle), "README.md must mention v4 token {needle}");
    }
}

// ---------------------------------------------------------------------------
// Core ABI v4 live linkage (Cargo feature `abi-v4`, implies `abi-v3`).
// ---------------------------------------------------------------------------

#[cfg(all(feature = "abi-v4", not(feature = "abi-v5")))]
mod abi_v4_linked {
    use super::*;

    #[test]
    fn abi_v4_core_exports_report_version_four_and_capabilities_0x7ffe() {
        assert_eq!(ABI_VERSION, 4);
        assert_eq!(air_core_abi_version(), 4);
        assert_eq!(air_core_capabilities(), 0x7ffe);
        assert_eq!(LINKED_CAPABILITIES, 0x7ffe);
        assert_eq!(KNOWN_CAPABILITIES, 0x7ffe);
        assert_eq!(LINKED_CAPABILITIES, KNOWN_CAPABILITIES);
        assert_eq!(LINKED_CAPABILITIES, ABI_V4_KNOWN_CAPABILITIES);
        assert_eq!(LINKED_CAPABILITIES & CAP_RESERVED_BIT0, 0, "bit 0 is reserved");
        assert_eq!(LINKED_CAPABILITIES & !KNOWN_CAPABILITIES, 0);
        assert_eq!(KNOWN_CAPABILITIES.count_ones(), 14);
        assert_eq!(CAP_RENDER_FILTERS_GROUPS, ABI_V4_CAP_RENDER_FILTERS_GROUPS);
        assert_eq!(CAP_RENDER_RESOURCES, ABI_V4_CAP_RENDER_RESOURCES);
        assert_eq!(CAP_RENDER_FILTERS_GROUPS, 0x2000);
        assert_eq!(CAP_RENDER_RESOURCES, 0x4000);
        assert_eq!(CAP_ARENA_HANDOFF, ABI_V3_CAP_ARENA_HANDOFF);
        assert_eq!(CAP_TEXT, ABI_V2_CAP_TEXT);
        assert_eq!(CAP_HIT_TEST, ABI_V2_CAP_HIT_TEST);
        assert_eq!(CAP_SVG, ABI_V2_CAP_SVG);
        assert_eq!(CAP_ANIM, ABI_V2_CAP_ANIM);
        assert_eq!(CAP_RENDER_EXT, ABI_V2_CAP_RENDER_EXT);
        assert_eq!(
            NAMESPACE_CAPABILITIES,
            CAP_LAYOUT | CAP_STYLE | CAP_RENDER_PLAN | CAP_FONT | CAP_HIT_TEST | CAP_SVG | CAP_ANIM
        );
        assert_eq!(NAMESPACE_CAPABILITIES, 0x71e);
        assert_eq!(NAMESPACE_CAPABILITIES.count_ones(), 7);
        assert_eq!(
            NAMESPACE_CAPABILITIES
                & (CAP_ARENA_HANDOFF | CAP_RENDER_FILTERS_GROUPS | CAP_RENDER_RESOURCES),
            0,
            "arena handoff and render v4 bits are feature bits, not namespace bits"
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
        );
    }

    #[test]
    fn abi_v4_namespace_tables_match_linked_kernels_and_union_is_193() {
        let set = |names: &[&'static str]| names.iter().copied().collect::<BTreeSet<_>>();
        assert_eq!(set(layout::EXPORT_NAMES), set(&layout::core_embed::EXPORTS));
        // M545: the clip-geometry-box test probe air_style_clip_parse_box_kind
        // is gated on the style kernel's clip-parse-box-probe feature (not
        // enabled by any core profile), so the linked rlib and the core export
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
        assert_eq!(
            set(svg::EXPORT_NAMES),
            set(&svg::core_embed::EXPORT_FUNCTION_NAMES)
        );
        assert_eq!(
            set(anim::EXPORT_NAMES),
            set(&anim::core_embed::EXPORT_FUNCTION_NAMES)
        );
        assert_eq!(set(&arena_handoff::EXPORT_NAMES), set(&ABI_V3_ADDED_ARENA_EXPORTS));

        assert_eq!(layout::EXPORT_NAMES.len(), 44);
        assert_eq!(style::EXPORT_NAMES.len(), 20);
        assert_eq!(render_plan::EXPORT_NAMES.len(), 73);
        assert_eq!(font::EXPORT_NAMES.len(), 15);
        assert_eq!(hit::EXPORT_NAMES.len(), 11);
        assert_eq!(svg::EXPORT_NAMES.len(), 9);
        assert_eq!(anim::EXPORT_NAMES.len(), 12);
        assert_eq!(arena_handoff::EXPORT_NAMES.len(), 7);
        assert_eq!(layout::core_embed::EXPORTS.len(), 44);
        assert_eq!(style::core_embed::ABI_FUNCTION_EXPORTS.len(), 20);
        assert_eq!(render_plan::core_embed::EXPORT_FUNCTION_NAMES.len(), 73);
        assert_eq!(font::core_embed::EXPORTS.len(), 15);
        assert_eq!(hit::core_embed::EXPORT_FUNCTION_NAMES.len(), 11);
        assert_eq!(svg::core_embed::EXPORT_FUNCTION_NAMES.len(), 9);
        assert_eq!(anim::core_embed::EXPORT_FUNCTION_NAMES.len(), 12);

        // The 18 v4 render names are a strict subset of the 73-name table.
        let render_names = set(render_plan::EXPORT_NAMES);
        for name in ABI_V4_ADDED_RENDER_EXPORTS {
            assert!(render_names.contains(name), "render table must include v4 export {name}");
        }

        let mut union: Vec<&'static str> = Vec::with_capacity(ABI_V4_EXPECTED_FUNCTION_EXPORTS);
        union.extend_from_slice(&CORE_EXPORT_NAMES);
        union.extend_from_slice(layout::EXPORT_NAMES);
        union.extend_from_slice(style::EXPORT_NAMES);
        union.extend_from_slice(render_plan::EXPORT_NAMES);
        union.extend_from_slice(font::EXPORT_NAMES);
        union.extend_from_slice(hit::EXPORT_NAMES);
        union.extend_from_slice(svg::EXPORT_NAMES);
        union.extend_from_slice(anim::EXPORT_NAMES);
        union.extend_from_slice(&arena_handoff::EXPORT_NAMES);
        assert_eq!(union.len(), ABI_V4_EXPECTED_FUNCTION_EXPORTS);
        let unique: BTreeSet<&str> = union.iter().copied().collect();
        assert_eq!(unique.len(), ABI_V4_EXPECTED_FUNCTION_EXPORTS);
        assert_eq!(set(&union), set(&abi_v4_function_exports()));
    }

    #[test]
    fn abi_v4_namespace_init_force_link_and_live_exports() {
        assert_eq!(layout::force_link(), 44);
        style::force_link();
        style::force_link();
        assert_eq!(style::core_embed::ABI_FUNCTION_EXPORTS.len(), 20);
        assert_eq!(render_plan::init(), 0);
        assert_eq!(render_plan::init(), 0);
        let render_symbols = render_plan::core_embed::export_symbols();
        assert_eq!(render_symbols.len(), 73);
        let render_addresses: BTreeSet<usize> =
            render_symbols.iter().map(|s| s.address).collect();
        assert_eq!(render_addresses.len(), 73, "render exports must be distinct");
        assert!(render_addresses.iter().all(|&address| address != 0));
        assert_eq!(
            render_plan::core_embed::EXPORT_FUNCTION_COUNT,
            73,
            "core abi-v4 links the render kernel abi-v5 surface"
        );

        font::init();
        hit::init();
        svg::init();
        anim::init();
        arena_handoff::init();
        assert_eq!(hit::core_embed::export_symbols().len(), 11);
        assert_eq!(anim::core_embed::export_symbols().len(), 12);
        assert_eq!(arena_handoff::force_link(), 7);

        assert_eq!(air_core_abi_version(), 4);
        assert_eq!(air_core_capabilities(), 0x7ffe);

        // Namespace ABI versions are independent of the core ABI version.
        assert_eq!(layout::core_embed::abi_version(), 2);
        assert_eq!(style::core_embed::abi_version(), 1);
        assert_eq!(render_plan::core_embed::ABI_VERSION, 3);
        assert_eq!(audit_hit_kernel::wasm_abi::air_hit_abi_version(), 1);
        assert_eq!(audit_svg_kernel::wasm_abi::air_svg_abi_version(), 1);
        assert_eq!(audit_anim_kernel::wasm_abi::air_anim_abi_version(), 1);
        assert_eq!(arena_handoff::air_arena_handoff_abi_version(), 1);

        // The 18 aggregated render abi-v4 + abi-v5 exports are live.
        assert_eq!(
            audit_render_plan_kernel::wasm_abi::air_render_group_stride_floats(),
            12
        );
        assert_eq!(
            audit_render_plan_kernel::wasm_abi::air_render_filter_state_stride_floats(),
            8
        );
        assert_eq!(
            audit_render_plan_kernel::wasm_abi::air_render_filter_step_stride_floats(),
            4
        );
        assert_eq!(
            audit_render_plan_kernel::wasm_abi::air_render_filter_function_stride_floats(),
            12
        );
        assert_eq!(
            audit_render_plan_kernel::wasm_abi::air_render_resource_stride_u32(),
            16
        );
        assert_eq!(
            audit_render_plan_kernel::wasm_abi::air_render_image_item_stride_floats(),
            12
        );

        let render_handle = audit_render_plan_kernel::wasm_abi::air_render_session_new();
        assert_ne!(render_handle, 0);
        assert_eq!(
            audit_render_plan_kernel::wasm_abi::air_render_group_count(render_handle),
            0
        );
        assert_eq!(
            audit_render_plan_kernel::wasm_abi::air_render_filter_state_count(render_handle),
            0
        );
        assert_eq!(
            audit_render_plan_kernel::wasm_abi::air_render_filter_step_count(render_handle),
            0
        );
        assert_eq!(
            audit_render_plan_kernel::wasm_abi::air_render_filter_function_count(render_handle),
            0
        );
        assert_eq!(
            audit_render_plan_kernel::wasm_abi::air_render_image_item_count(render_handle),
            0
        );
        // Empty staging calls clear with STATUS_OK (0) and never dereference
        // the null pointer.
        assert_eq!(
            unsafe {
                audit_render_plan_kernel::wasm_abi::air_render_set_blend(
                    render_handle,
                    std::ptr::null(),
                    0,
                )
            },
            0
        );
        assert_eq!(
            unsafe {
                audit_render_plan_kernel::wasm_abi::air_render_set_resources(
                    render_handle,
                    std::ptr::null(),
                    0,
                )
            },
            0
        );
        assert_eq!(
            audit_render_plan_kernel::wasm_abi::air_render_session_free(render_handle),
            1
        );
    }
}

// ---------------------------------------------------------------------------
// Core ABI v5 expected tables (M396; M439 aggregates render abi-v10; M456
// adds layout sticky-v1 and style selector-query; M518 aggregates render
// abi-v13 and style values-parse + inline-parse; M531 adds style
// clip-geometry-box; M545 links style values-parse-ext + inline-parse-ext and
// drops the clip-parse-box-probe test probe). One aggregated profile enabling
// every default-off kernel feature slice on top of v4:
//   render 101 = 73 v4 + 4 S2f render abi-v6 + 3 S2i Stage B render abi-v7 +
//     2 GEOM-1 clip render abi-v8 + 3 COMP-1 filter-matrix render abi-v9 +
//     3 GEOM-2 bg-geometry render abi-v10 + 3 COMP-1a filter-step-matrix
//     render abi-v11 + 3 COMP-1b bg-conic render abi-v12 + 7 COMP-1d
//     group-bounds render abi-v13;
//   layout 54 = 44 v3 + 5 text-layout-v1 (air_layout_text_*) + 4 sticky-v1
//     (air_layout_sticky_set_scroll / _disp_count / _disp_ptr /
//     _disp_stride_u32) + 1 math-expr-v1 (air_layout_set_math_expressions);
//   style 77 = 20 v4 + 8 selector-parse (air_style_selector_*) + 5
//     selector-query (air_style_selector_query_*) + 11 values-parse
//     (air_style_value_*) + 9 values-parse-ext (air_style_value_parse_*)
//     + 11 inline-parse (air_style_inline_*) + 3 inline-parse-ext
//     (air_style_inline_serialize_*) + 2 clip-geometry-box map exports
//     (air_style_clip_refbox_map_*) + 8 computed-extras exports M591
//     (air_style_extras_count / _ptr / _len / _stride_u32,
//     air_style_custom_props_count / _ptr / _len / _stride_u32); the test probe
//     air_style_clip_parse_box_kind is NOT compiled into the core;
//   svg 15 = 9 + 6 svg-query (air_svg_query_*);
//   font 18 = 15 + 3 atlas-plan (fs_atlas_plan*).
// Exact single surface (no optional group): 297 function exports = core 2 +
// arena 7 + layout 54 + style 77 + render 101 + font 18 + hit 11 + svg 15 +
// anim 12; + memory / __data_end / __heap_base = 300 exports.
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
const ABI_V5_EXPECTED_FUNCTION_EXPORTS: usize = 297;
const ABI_V5_EXPECTED_EXPORTS: usize = 300;

fn abi_v5_function_exports() -> Vec<&'static str> {
    let mut names = abi_v4_function_exports();
    names.extend_from_slice(&ABI_V5_ADDED_LAYOUT_EXPORTS);
    names.extend_from_slice(&ABI_V5_ADDED_LAYOUT_STICKY_EXPORTS);
    names.extend_from_slice(&ABI_V5_ADDED_LAYOUT_MATH_EXPORTS);
    names.extend_from_slice(&ABI_V5_ADDED_STYLE_EXPORTS);
    names.extend_from_slice(&ABI_V5_ADDED_STYLE_QUERY_EXPORTS);
    names.extend_from_slice(&ABI_V5_ADDED_STYLE_VALUES_EXPORTS);
    names.extend_from_slice(&ABI_V5_ADDED_STYLE_VALUES_EXT_EXPORTS);
    names.extend_from_slice(&ABI_V5_ADDED_STYLE_INLINE_EXPORTS);
    names.extend_from_slice(&ABI_V5_ADDED_STYLE_INLINE_EXT_EXPORTS);
    names.extend_from_slice(&ABI_V5_ADDED_STYLE_CLIP_EXPORTS);
    names.extend_from_slice(&ABI_V5_ADDED_STYLE_EXTRAS_EXPORTS);
    names.extend_from_slice(&ABI_V5_ADDED_RENDER_EXPORTS);
    names.extend_from_slice(&ABI_V5_ADDED_RENDER_STEP_MATRIX_EXPORTS);
    names.extend_from_slice(&ABI_V5_ADDED_RENDER_CONIC_EXPORTS);
    names.extend_from_slice(&ABI_V5_ADDED_RENDER_GROUP_BOUNDS_EXPORTS);
    names.extend_from_slice(&ABI_V5_ADDED_SVG_EXPORTS);
    names.extend_from_slice(&ABI_V5_ADDED_FONT_EXPORTS);
    names
}

#[test]
fn abi_v5_expected_tables_are_additive_and_counts_match_survey() {
    let v4 = abi_v4_function_exports();
    let v5 = abi_v5_function_exports();
    assert_eq!(v4.len(), ABI_V4_EXPECTED_FUNCTION_EXPORTS);
    assert_eq!(v5.len(), ABI_V5_EXPECTED_FUNCTION_EXPORTS);
    assert_eq!(
        ABI_V5_EXPECTED_EXPORTS,
        ABI_V5_EXPECTED_FUNCTION_EXPORTS + 3,
        "297 functions + memory/__data_end/__heap_base = 300 exports"
    );
    assert_eq!(
        v5.len() - v4.len(),
        104,
        "v5 adds 5 layout text + 4 layout sticky + 1 layout math-expr + 8 style selector + 5 style selector-query + 11 style values-parse + 9 style values-parse-ext + 11 style inline-parse + 3 style inline-parse-ext + 2 style clip-geometry-box + 8 style computed-extras + 28 render (4 S2f + 3 S2i + 2 GEOM-1 + 3 COMP-1 + 3 GEOM-2 + 3 COMP-1a + 3 COMP-1b + 7 COMP-1d) + 6 svg query + 3 font atlas exports"
    );
    assert!(
        !v5.contains(&"air_style_clip_parse_box_kind"),
        "M545: the clip-parse-box-probe test probe must not be in the v5 core contract"
    );

    let unique: BTreeSet<&str> = v5.iter().copied().collect();
    assert_eq!(unique.len(), ABI_V5_EXPECTED_FUNCTION_EXPORTS, "duplicate v5 export name");
    for name in &v4 {
        assert!(unique.contains(name), "v5 must keep v4 export `{name}` verbatim");
    }

    let count = |prefix: &str| v5.iter().filter(|name| name.starts_with(prefix)).count();
    assert_eq!(count("air_core_"), 2);
    assert_eq!(count("air_arena_"), 7);
    assert_eq!(count("air_layout_"), 54);
    assert_eq!(count("air_style_"), 77);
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
    assert_eq!(ABI_V5_ADDED_STYLE_INLINE_EXPORTS.len(), 11);
    assert_eq!(ABI_V5_ADDED_STYLE_INLINE_EXT_EXPORTS.len(), 3);
    assert_eq!(ABI_V5_ADDED_STYLE_CLIP_EXPORTS.len(), 2);
    assert_eq!(ABI_V5_ADDED_STYLE_EXTRAS_EXPORTS.len(), 8);
    assert_eq!(ABI_V5_ADDED_LAYOUT_MATH_EXPORTS.len(), 1);
    assert_eq!(ABI_V5_ADDED_RENDER_EXPORTS.len(), 15);
    assert_eq!(ABI_V5_ADDED_RENDER_STEP_MATRIX_EXPORTS.len(), 3);
    assert_eq!(ABI_V5_ADDED_RENDER_CONIC_EXPORTS.len(), 3);
    assert_eq!(ABI_V5_ADDED_RENDER_GROUP_BOUNDS_EXPORTS.len(), 7);
    assert_eq!(ABI_V5_ADDED_SVG_EXPORTS.len(), 6);
    assert_eq!(ABI_V5_ADDED_FONT_EXPORTS.len(), 3);
    for name in ABI_V5_ADDED_LAYOUT_EXPORTS {
        assert!(name.starts_with("air_layout_text_"), "v5 layout export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_LAYOUT_STICKY_EXPORTS {
        assert!(name.starts_with("air_layout_sticky_"), "v5 layout export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_STYLE_EXPORTS {
        assert!(name.starts_with("air_style_selector_"), "v5 style export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_STYLE_QUERY_EXPORTS {
        assert!(name.starts_with("air_style_selector_query"), "v5 style export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_STYLE_VALUES_EXPORTS {
        assert!(name.starts_with("air_style_value_"), "v5 style export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_STYLE_INLINE_EXPORTS {
        assert!(name.starts_with("air_style_inline_"), "v5 style export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_STYLE_CLIP_EXPORTS {
        assert!(name.starts_with("air_style_clip_"), "v5 style export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_STYLE_EXTRAS_EXPORTS {
        assert!(
            name.starts_with("air_style_extras_") || name.starts_with("air_style_custom_props_"),
            "v5 style export `{name}` prefix"
        );
    }
    for name in ABI_V5_ADDED_LAYOUT_MATH_EXPORTS {
        assert!(name.starts_with("air_layout_set_math_"), "v5 layout export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_RENDER_EXPORTS {
        assert!(name.starts_with("air_render_"), "v5 render export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_RENDER_STEP_MATRIX_EXPORTS {
        assert!(name.starts_with("air_render_filter_step_matrix_"), "v5 render export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_RENDER_CONIC_EXPORTS {
        assert!(name.starts_with("air_render_bg_conic_"), "v5 render export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_RENDER_GROUP_BOUNDS_EXPORTS {
        assert!(name.starts_with("air_render_group_"), "v5 render export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_SVG_EXPORTS {
        assert!(name.starts_with("air_svg_query_"), "v5 svg export `{name}` prefix");
    }
    for name in ABI_V5_ADDED_FONT_EXPORTS {
        assert!(name.starts_with("fs_atlas_plan"), "v5 font export `{name}` prefix");
    }
}

#[test]
fn abi_v5_capability_mask_is_bits_one_through_thirty() {
    let v4_mask = ABI_V4_KNOWN_CAPABILITIES;
    assert_eq!(v4_mask, 0x7ffe);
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
    assert_eq!(v4_mask & !ABI_V5_KNOWN_CAPABILITIES, 0, "v4 mask is a subset of v5");
    assert_eq!(v4_mask | new_bits, ABI_V5_KNOWN_CAPABILITIES);
    assert_eq!(new_bits & v4_mask, 0, "v5 feature bits must not overlap v4 bits");

    // All eleven v5 bits are feature bits, not namespace bits: the seven
    // namespace bits stay 0x71e.
    let v5_namespace_bits = CAP_LAYOUT
        | CAP_STYLE
        | CAP_RENDER_PLAN
        | CAP_FONT
        | ABI_V2_CAP_HIT_TEST
        | ABI_V2_CAP_SVG
        | ABI_V2_CAP_ANIM;
    assert_eq!(v5_namespace_bits, 0x71e);
    assert_eq!(v5_namespace_bits & new_bits, 0);
}

#[test]
fn cargo_feature_abi_v5_is_default_off_implies_abi_v4_and_wires_kernel_features() {
    assert!(CARGO_TOML.contains("default = []"), "abi-v5 must stay default off");
    assert!(CARGO_TOML.contains("abi-v5 = ["), "abi-v5 feature must be declared");
    for needle in [
        "\"abi-v4\"",
        "\"audit-render-plan-kernel/abi-v13\"",
        "\"audit-layout-kernel/text-layout-v1\"",
        "\"audit-layout-kernel/sticky-v1\"",
        "\"audit-style-kernel/selector-parse\"",
        "\"audit-style-kernel/selector-query\"",
        "\"audit-style-kernel/values-parse\"",
        "\"audit-style-kernel/inline-parse\"",
        "\"audit-style-kernel/computed-extras\"",
        "\"audit-layout-kernel/math-expr-v1\"",
        "\"audit-svg-kernel/svg-query\"",
        "\"audit-font-shaper/atlas-plan\"",
    ] {
        assert!(
            CARGO_TOML.contains(needle),
            "Cargo.toml abi-v5 feature must enable {needle}"
        );
    }
    // Each kernel feature exists and is additive on top of its lower profile.
    let render_toml = include_str!("../../audit-render-plan-kernel/Cargo.toml");
    assert!(render_toml.contains("abi-v6 = [\"abi-v5\"]"));
    assert!(render_toml.contains("abi-v7 = [\"abi-v6\"]"));
    assert!(render_toml.contains("abi-v8 = [\"abi-v7\"]"));
    assert!(render_toml.contains("abi-v9 = [\"abi-v8\"]"));
    assert!(render_toml.contains("abi-v10 = [\"abi-v9\"]"));
    assert!(render_toml.contains("abi-v11 = [\"abi-v10\"]"));
    assert!(render_toml.contains("abi-v12 = [\"abi-v11\"]"));
    assert!(render_toml.contains("abi-v13 = [\"abi-v12\"]"));
    let layout_toml = include_str!("../../audit-layout-kernel/Cargo.toml");
    assert!(layout_toml.contains("text-layout-v1 = [\"abi-v2\"]"));
    assert!(layout_toml.contains("sticky-v1 = []"));
    let style_toml = include_str!("../../audit-style-kernel/Cargo.toml");
    assert!(style_toml.contains("selector-parse = []"));
    assert!(style_toml.contains("selector-query = [\"selector-parse\"]"));
    assert!(style_toml.contains("values-parse = []"));
    assert!(style_toml.contains("inline-parse = []"));
    assert!(style_toml.contains("clip-geometry-box = []"));
    assert!(style_toml.contains("computed-extras = []"));
    assert!(layout_toml.contains("math-expr-v1 = []"));
    let svg_toml = include_str!("../../audit-svg-kernel/Cargo.toml");
    assert!(svg_toml.contains("svg-query = [\"wasm-abi\"]"));
    let font_toml = include_str!("../../audit-font-shaper/Cargo.toml");
    assert!(font_toml.contains("atlas-plan = []"));
}

#[test]
fn abi_md_and_readme_document_v5_profile() {
    for name in abi_v5_function_exports() {
        let call = format!("{name}(");
        assert!(
            ABI_MD.contains(&call),
            "ABI.md must document v5 export `{name}` with its signature"
        );
    }
    for needle in [
        "297",
        "300",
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
        "abi-v5",
        "dist-v5",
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
        assert!(ABI_MD.contains(needle), "ABI.md must document v5 token {needle}");
    }
    for needle in ["abi-v5", "dist-v5", "297", "300", "0x7ffffffe"] {
        assert!(README_MD.contains(needle), "README.md must mention v5 token {needle}");
    }
}

// ---------------------------------------------------------------------------
// Core ABI v5 live linkage (Cargo feature `abi-v5`, implies `abi-v4`).
// ---------------------------------------------------------------------------

#[cfg(feature = "abi-v5")]
mod abi_v5_linked {
    use super::*;

    #[test]
    fn abi_v5_core_exports_report_version_five_and_capabilities_0x7ffffffe() {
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
        assert_eq!(CAP_RENDER_FILTERS_GROUPS, ABI_V4_CAP_RENDER_FILTERS_GROUPS);
        assert_eq!(CAP_RENDER_RESOURCES, ABI_V4_CAP_RENDER_RESOURCES);
        assert_eq!(CAP_ARENA_HANDOFF, ABI_V3_CAP_ARENA_HANDOFF);
        assert_eq!(CAP_TEXT, ABI_V2_CAP_TEXT);
        assert_eq!(CAP_HIT_TEST, ABI_V2_CAP_HIT_TEST);
        assert_eq!(CAP_SVG, ABI_V2_CAP_SVG);
        assert_eq!(CAP_ANIM, ABI_V2_CAP_ANIM);
        assert_eq!(CAP_RENDER_EXT, ABI_V2_CAP_RENDER_EXT);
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
    fn abi_v5_namespace_tables_match_linked_kernels_and_union_is_297() {
        let set = |names: &[&'static str]| names.iter().copied().collect::<BTreeSet<_>>();
        assert_eq!(set(layout::EXPORT_NAMES), set(&layout::core_embed::EXPORTS));
        // M545: the clip-geometry-box test probe air_style_clip_parse_box_kind
        // is gated on the style kernel's clip-parse-box-probe feature (not
        // enabled by any core profile), so the linked rlib and the core export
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
        let mut svg_kernel_names: Vec<&'static str> =
            svg::core_embed::EXPORT_FUNCTION_NAMES.to_vec();
        svg_kernel_names.extend_from_slice(&svg::core_embed::QUERY_EXPORT_FUNCTION_NAMES);
        assert_eq!(set(svg::EXPORT_NAMES), set(&svg_kernel_names));
        assert_eq!(
            set(anim::EXPORT_NAMES),
            set(&anim::core_embed::EXPORT_FUNCTION_NAMES)
        );
        assert_eq!(set(&arena_handoff::EXPORT_NAMES), set(&ABI_V3_ADDED_ARENA_EXPORTS));

        assert_eq!(layout::EXPORT_NAMES.len(), 54);
        assert_eq!(style::EXPORT_NAMES.len(), 77);
        assert_eq!(render_plan::EXPORT_NAMES.len(), 101);
        assert_eq!(font::EXPORT_NAMES.len(), 18);
        assert_eq!(hit::EXPORT_NAMES.len(), 11);
        assert_eq!(svg::EXPORT_NAMES.len(), 15);
        assert_eq!(anim::EXPORT_NAMES.len(), 12);
        assert_eq!(arena_handoff::EXPORT_NAMES.len(), 7);
        assert_eq!(layout::core_embed::EXPORTS.len(), 54);
        assert_eq!(style::core_embed::ABI_FUNCTION_EXPORTS.len(), 77);
        assert_eq!(render_plan::core_embed::EXPORT_FUNCTION_NAMES.len(), 101);
        assert_eq!(font::core_embed::EXPORTS.len(), 18);
        assert_eq!(hit::core_embed::EXPORT_FUNCTION_NAMES.len(), 11);
        assert_eq!(svg::core_embed::EXPORT_FUNCTION_NAMES.len(), 9);
        assert_eq!(svg::core_embed::QUERY_EXPORT_FUNCTION_NAMES.len(), 6);
        assert_eq!(anim::core_embed::EXPORT_FUNCTION_NAMES.len(), 12);

        // The 95 v5 added names are strict subsets of their namespace tables.
        let layout_names = set(layout::EXPORT_NAMES);
        for name in ABI_V5_ADDED_LAYOUT_EXPORTS {
            assert!(layout_names.contains(name), "layout table must include v5 export {name}");
        }
        for name in ABI_V5_ADDED_LAYOUT_STICKY_EXPORTS {
            assert!(layout_names.contains(name), "layout table must include v5 export {name}");
        }
        let style_names = set(style::EXPORT_NAMES);
        for name in ABI_V5_ADDED_STYLE_EXPORTS {
            assert!(style_names.contains(name), "style table must include v5 export {name}");
        }
        for name in ABI_V5_ADDED_STYLE_QUERY_EXPORTS {
            assert!(style_names.contains(name), "style table must include v5 export {name}");
        }
        for name in ABI_V5_ADDED_STYLE_VALUES_EXPORTS {
            assert!(style_names.contains(name), "style table must include v5 export {name}");
        }
        for name in ABI_V5_ADDED_STYLE_VALUES_EXT_EXPORTS {
            assert!(style_names.contains(name), "style table must include v5 export {name}");
        }
        for name in ABI_V5_ADDED_STYLE_INLINE_EXPORTS {
            assert!(style_names.contains(name), "style table must include v5 export {name}");
        }
        for name in ABI_V5_ADDED_STYLE_INLINE_EXT_EXPORTS {
            assert!(style_names.contains(name), "style table must include v5 export {name}");
        }
        for name in ABI_V5_ADDED_STYLE_CLIP_EXPORTS {
            assert!(style_names.contains(name), "style table must include v5 export {name}");
        }
        for name in ABI_V5_ADDED_STYLE_EXTRAS_EXPORTS {
            assert!(style_names.contains(name), "style table must include v5 export {name}");
        }
        for name in ABI_V5_ADDED_LAYOUT_MATH_EXPORTS {
            assert!(layout_names.contains(name), "layout table must include v5 export {name}");
        }
        let render_names = set(render_plan::EXPORT_NAMES);
        for name in ABI_V5_ADDED_RENDER_EXPORTS {
            assert!(render_names.contains(name), "render table must include v5 export {name}");
        }
        for name in ABI_V5_ADDED_RENDER_STEP_MATRIX_EXPORTS {
            assert!(render_names.contains(name), "render table must include v5 export {name}");
        }
        for name in ABI_V5_ADDED_RENDER_CONIC_EXPORTS {
            assert!(render_names.contains(name), "render table must include v5 export {name}");
        }
        for name in ABI_V5_ADDED_RENDER_GROUP_BOUNDS_EXPORTS {
            assert!(render_names.contains(name), "render table must include v5 export {name}");
        }
        let svg_names = set(svg::EXPORT_NAMES);
        for name in ABI_V5_ADDED_SVG_EXPORTS {
            assert!(svg_names.contains(name), "svg table must include v5 export {name}");
        }
        let font_names = set(font::EXPORT_NAMES);
        for name in ABI_V5_ADDED_FONT_EXPORTS {
            assert!(font_names.contains(name), "font table must include v5 export {name}");
        }

        let mut union: Vec<&'static str> = Vec::with_capacity(ABI_V5_EXPECTED_FUNCTION_EXPORTS);
        union.extend_from_slice(&CORE_EXPORT_NAMES);
        union.extend_from_slice(layout::EXPORT_NAMES);
        union.extend_from_slice(style::EXPORT_NAMES);
        union.extend_from_slice(render_plan::EXPORT_NAMES);
        union.extend_from_slice(font::EXPORT_NAMES);
        union.extend_from_slice(hit::EXPORT_NAMES);
        union.extend_from_slice(svg::EXPORT_NAMES);
        union.extend_from_slice(anim::EXPORT_NAMES);
        union.extend_from_slice(&arena_handoff::EXPORT_NAMES);
        assert_eq!(union.len(), ABI_V5_EXPECTED_FUNCTION_EXPORTS);
        let unique: BTreeSet<&str> = union.iter().copied().collect();
        assert_eq!(unique.len(), ABI_V5_EXPECTED_FUNCTION_EXPORTS);
        assert_eq!(set(&union), set(&abi_v5_function_exports()));
    }

    #[test]
    fn abi_v5_namespace_init_force_link_and_live_exports() {
        assert_eq!(layout::force_link(), 54);
        style::force_link();
        style::force_link();
        assert_eq!(style::core_embed::ABI_FUNCTION_EXPORTS.len(), 77);
        assert_eq!(render_plan::init(), 0);
        assert_eq!(render_plan::init(), 0);
        let render_symbols = render_plan::core_embed::export_symbols();
        assert_eq!(render_symbols.len(), 101);
        let render_addresses: BTreeSet<usize> =
            render_symbols.iter().map(|s| s.address).collect();
        assert_eq!(render_addresses.len(), 101, "render exports must be distinct");
        assert!(render_addresses.iter().all(|&address| address != 0));
        assert_eq!(
            render_plan::core_embed::EXPORT_FUNCTION_COUNT,
            101,
            "core abi-v5 links the render kernel abi-v13 surface"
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
}
