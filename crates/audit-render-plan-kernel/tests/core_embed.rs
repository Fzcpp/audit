use std::collections::HashSet;

use audit_render_plan_kernel::core_embed;
use audit_render_plan_kernel::wasm_abi;
use audit_render_plan_kernel::{
    AIR_RENDER_ABI_VERSION, STATUS_INVALID_HANDLE, STATUS_OK,
};

struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    fn is_empty(&self) -> bool {
        self.pos == self.bytes.len()
    }

    fn read_u8(&mut self) -> u8 {
        assert!(self.pos < self.bytes.len(), "unexpected end of wasm");
        let value = self.bytes[self.pos];
        self.pos += 1;
        value
    }

    fn read_bytes(&mut self, count: usize) -> &'a [u8] {
        assert!(
            self.pos + count <= self.bytes.len(),
            "unexpected end of wasm"
        );
        let slice = &self.bytes[self.pos..self.pos + count];
        self.pos += count;
        slice
    }

    fn read_u32_leb(&mut self) -> u32 {
        let mut result = 0u32;
        let mut shift = 0u32;
        loop {
            let byte = self.read_u8();
            result |= ((byte & 0x7f) as u32) << shift;
            if byte & 0x80 == 0 {
                return result;
            }
            shift += 7;
            assert!(shift < 32, "leb128 overflow");
        }
    }

    fn read_name(&mut self) -> String {
        let len = self.read_u32_leb() as usize;
        let bytes = self.read_bytes(len);
        String::from_utf8(bytes.to_vec()).expect("wasm name must be utf8")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExportKind {
    Func,
    Table,
    Memory,
    Global,
    Other(u8),
}

struct WasmShape {
    imports: usize,
    exports: Vec<(ExportKind, String)>,
}

fn parse_wasm(bytes: &[u8]) -> WasmShape {
    assert!(bytes.len() >= 8, "wasm too short");
    assert_eq!(&bytes[0..4], b"\0asm", "wasm magic");
    assert_eq!(&bytes[4..8], &[1, 0, 0, 0], "wasm version");

    let mut reader = Reader::new(&bytes[8..]);
    let mut shape = WasmShape {
        imports: 0,
        exports: Vec::new(),
    };
    let mut seen_non_custom = HashSet::new();

    while !reader.is_empty() {
        let id = reader.read_u8();
        let size = reader.read_u32_leb() as usize;
        let payload = reader.read_bytes(size);
        if id != 0 {
            assert!(seen_non_custom.insert(id), "duplicate wasm section {id}");
        }
        let mut section = Reader::new(payload);
        match id {
            2 => {
                let count = section.read_u32_leb() as usize;
                shape.imports = count;
            }
            7 => {
                let count = section.read_u32_leb();
                for _ in 0..count {
                    let name = section.read_name();
                    let kind = match section.read_u8() {
                        0 => ExportKind::Func,
                        1 => ExportKind::Table,
                        2 => ExportKind::Memory,
                        3 => ExportKind::Global,
                        other => ExportKind::Other(other),
                    };
                    let _index = section.read_u32_leb();
                    shape.exports.push((kind, name));
                }
                assert!(section.is_empty(), "export section has trailing bytes");
            }
            _ => {}
        }
    }
    shape
}

#[test]
fn metadata_describes_46_export_abi_contract() {
    assert_eq!(AIR_RENDER_ABI_VERSION, 3);
    assert_eq!(core_embed::ABI_VERSION, AIR_RENDER_ABI_VERSION);
    assert_eq!(core_embed::NAMESPACE_PREFIX, "air_render_");
    #[cfg(not(feature = "abi-v2"))]
    {
        assert_eq!(core_embed::EXPORT_FUNCTION_COUNT, 43);
        assert_eq!(core_embed::WASM_EXPORT_COUNT, 46);
        assert_eq!(core_embed::V1_EXPORT_FUNCTION_NAMES.len(), 43);
    }
    #[cfg(all(feature = "abi-v2", not(feature = "abi-v3")))]
    {
        assert_eq!(core_embed::EXPORT_FUNCTION_COUNT, 52);
        assert_eq!(core_embed::WASM_EXPORT_COUNT, 55);
        assert_eq!(core_embed::V1_EXPORT_FUNCTION_NAMES.len(), 43);
        // The 7 Phase 4 additive exports (M199 §3) plus the 2 text-shadow
        // output exports (M231).
        for added in [
            "air_render_set_side_tables",
            "air_render_clip_table_len",
            "air_render_clip_table_ptr",
            "air_render_clip_table_width",
            "air_render_clip_table_height",
            "air_render_draw_item_count",
            "air_render_draw_items_ptr",
            "air_render_text_shadow_count",
            "air_render_text_shadow_ptr",
        ] {
            assert!(
                core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
                "missing abi-v2 export {added}"
            );
            assert!(
                !core_embed::V1_EXPORT_FUNCTION_NAMES.contains(&added),
                "{added} must not be part of the v1 export list"
            );
        }
        // Every v1 export stays present in the v2 list.
        for name in core_embed::V1_EXPORT_FUNCTION_NAMES {
            assert!(core_embed::EXPORT_FUNCTION_NAMES.contains(&name));
        }
    }
    #[cfg(all(feature = "abi-v3", not(feature = "abi-v4")))]
    {
        assert_eq!(core_embed::EXPORT_FUNCTION_COUNT, 55);
        assert_eq!(core_embed::WASM_EXPORT_COUNT, 58);
        assert_eq!(core_embed::V1_EXPORT_FUNCTION_NAMES.len(), 43);
        // The 9 abi-v2 additive exports plus the 3 M243 handoff consumers.
        for added in [
            "air_render_set_side_tables",
            "air_render_clip_table_len",
            "air_render_clip_table_ptr",
            "air_render_clip_table_width",
            "air_render_clip_table_height",
            "air_render_draw_item_count",
            "air_render_draw_items_ptr",
            "air_render_text_shadow_count",
            "air_render_text_shadow_ptr",
            "air_render_set_side_tables_from_segment",
            "air_render_set_styles_from_segment",
            "air_render_set_tree_from_segments",
        ] {
            assert!(
                core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
                "missing abi-v3 export {added}"
            );
            assert!(
                !core_embed::V1_EXPORT_FUNCTION_NAMES.contains(&added),
                "{added} must not be part of the v1 export list"
            );
        }
        // Every v1 export stays present in the v3 list.
        for name in core_embed::V1_EXPORT_FUNCTION_NAMES {
            assert!(core_embed::EXPORT_FUNCTION_NAMES.contains(&name));
        }
    }
    #[cfg(all(feature = "abi-v4", not(feature = "abi-v5")))]
    {
        assert_eq!(core_embed::EXPORT_FUNCTION_COUNT, 68);
        assert_eq!(core_embed::WASM_EXPORT_COUNT, 71);
        assert_eq!(core_embed::V1_EXPORT_FUNCTION_NAMES.len(), 43);
        // The 12 abi-v2/v3 additive exports plus the 13 M297 S2e exports.
        for added in [
            "air_render_set_side_tables",
            "air_render_clip_table_len",
            "air_render_clip_table_ptr",
            "air_render_clip_table_width",
            "air_render_clip_table_height",
            "air_render_draw_item_count",
            "air_render_draw_items_ptr",
            "air_render_text_shadow_count",
            "air_render_text_shadow_ptr",
            "air_render_set_side_tables_from_segment",
            "air_render_set_styles_from_segment",
            "air_render_set_tree_from_segments",
            "air_render_set_blend",
            "air_render_group_count",
            "air_render_group_ptr",
            "air_render_group_stride_floats",
            "air_render_filter_state_count",
            "air_render_filter_state_ptr",
            "air_render_filter_state_stride_floats",
            "air_render_filter_step_count",
            "air_render_filter_step_ptr",
            "air_render_filter_step_stride_floats",
            "air_render_filter_function_count",
            "air_render_filter_function_ptr",
            "air_render_filter_function_stride_floats",
        ] {
            assert!(
                core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
                "missing abi-v4 export {added}"
            );
            assert!(
                !core_embed::V1_EXPORT_FUNCTION_NAMES.contains(&added),
                "{added} must not be part of the v1 export list"
            );
        }
        // Every v1 export stays present in the v4 list.
        for name in core_embed::V1_EXPORT_FUNCTION_NAMES {
            assert!(core_embed::EXPORT_FUNCTION_NAMES.contains(&name));
        }
    }
    #[cfg(all(feature = "abi-v5", not(feature = "abi-v6")))]
    {
        assert_eq!(core_embed::EXPORT_FUNCTION_COUNT, 73);
        assert_eq!(core_embed::WASM_EXPORT_COUNT, 76);
        assert_eq!(core_embed::V1_EXPORT_FUNCTION_NAMES.len(), 43);
        // The 12 abi-v2/v3 + 13 abi-v4 exports plus the 5 M335 S2d exports.
        for added in [
            "air_render_set_side_tables",
            "air_render_clip_table_len",
            "air_render_clip_table_ptr",
            "air_render_clip_table_width",
            "air_render_clip_table_height",
            "air_render_draw_item_count",
            "air_render_draw_items_ptr",
            "air_render_text_shadow_count",
            "air_render_text_shadow_ptr",
            "air_render_set_side_tables_from_segment",
            "air_render_set_styles_from_segment",
            "air_render_set_tree_from_segments",
            "air_render_set_blend",
            "air_render_group_count",
            "air_render_group_ptr",
            "air_render_group_stride_floats",
            "air_render_filter_state_count",
            "air_render_filter_state_ptr",
            "air_render_filter_state_stride_floats",
            "air_render_filter_step_count",
            "air_render_filter_step_ptr",
            "air_render_filter_step_stride_floats",
            "air_render_filter_function_count",
            "air_render_filter_function_ptr",
            "air_render_filter_function_stride_floats",
            "air_render_set_resources",
            "air_render_resource_stride_u32",
            "air_render_image_item_count",
            "air_render_image_item_ptr",
            "air_render_image_item_stride_floats",
        ] {
            assert!(
                core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
                "missing abi-v5 export {added}"
            );
            assert!(
                !core_embed::V1_EXPORT_FUNCTION_NAMES.contains(&added),
                "{added} must not be part of the v1 export list"
            );
        }
        // Every v1 export stays present in the v5 list.
        for name in core_embed::V1_EXPORT_FUNCTION_NAMES {
            assert!(core_embed::EXPORT_FUNCTION_NAMES.contains(&name));
        }
    }
    #[cfg(all(feature = "abi-v6", not(feature = "abi-v7")))]
    {
        assert_eq!(core_embed::EXPORT_FUNCTION_COUNT, 77);
        assert_eq!(core_embed::WASM_EXPORT_COUNT, 80);
        assert_eq!(core_embed::V1_EXPORT_FUNCTION_NAMES.len(), 43);
        for added in [
            "air_render_bg_layer_info_count",
            "air_render_bg_layer_info_ptr",
            "air_render_bg_layer_info_stride_floats",
            "air_render_set_context",
        ] {
            assert!(
                core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
                "missing abi-v6 export {added}"
            );
            assert!(
                !core_embed::V1_EXPORT_FUNCTION_NAMES.contains(&added),
                "{added} must not be part of the v1 export list"
            );
        }
        for name in core_embed::V1_EXPORT_FUNCTION_NAMES {
            assert!(core_embed::EXPORT_FUNCTION_NAMES.contains(&name));
        }
    }
    #[cfg(all(feature = "abi-v7", not(feature = "abi-v8")))]
    {
        assert_eq!(core_embed::EXPORT_FUNCTION_COUNT, 80);
        assert_eq!(core_embed::WASM_EXPORT_COUNT, 83);
        assert_eq!(core_embed::V1_EXPORT_FUNCTION_NAMES.len(), 43);
        for added in [
            "air_render_item_instance_range_count",
            "air_render_item_instance_range_ptr",
            "air_render_item_instance_range_stride_u32",
        ] {
            assert!(
                core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
                "missing abi-v7 export {added}"
            );
            assert!(
                !core_embed::V1_EXPORT_FUNCTION_NAMES.contains(&added),
                "{added} must not be part of the v1 export list"
            );
        }
        for name in core_embed::V1_EXPORT_FUNCTION_NAMES {
            assert!(core_embed::EXPORT_FUNCTION_NAMES.contains(&name));
        }
    }
    #[cfg(all(feature = "abi-v8", not(feature = "abi-v9")))]
    {
        assert_eq!(core_embed::EXPORT_FUNCTION_COUNT, 82);
        assert_eq!(core_embed::WASM_EXPORT_COUNT, 85);
        assert_eq!(core_embed::V1_EXPORT_FUNCTION_NAMES.len(), 43);
        for added in [
            "air_render_clip_refbox_stride_u32",
            "air_render_set_clip_refbox",
        ] {
            assert!(
                core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
                "missing abi-v8 export {added}"
            );
            assert!(
                !core_embed::V1_EXPORT_FUNCTION_NAMES.contains(&added),
                "{added} must not be part of the v1 export list"
            );
        }
        for name in core_embed::V1_EXPORT_FUNCTION_NAMES {
            assert!(core_embed::EXPORT_FUNCTION_NAMES.contains(&name));
        }
    }
    #[cfg(all(feature = "abi-v9", not(feature = "abi-v10")))]
    {
        assert_eq!(core_embed::EXPORT_FUNCTION_COUNT, 85);
        assert_eq!(core_embed::WASM_EXPORT_COUNT, 88);
        assert_eq!(core_embed::V1_EXPORT_FUNCTION_NAMES.len(), 43);
        for added in [
            "air_render_filter_matrix_count",
            "air_render_filter_matrix_ptr",
            "air_render_filter_matrix_stride_floats",
        ] {
            assert!(
                core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
                "missing abi-v9 export {added}"
            );
            assert!(
                !core_embed::V1_EXPORT_FUNCTION_NAMES.contains(&added),
                "{added} must not be part of the v1 export list"
            );
        }
        for name in core_embed::V1_EXPORT_FUNCTION_NAMES {
            assert!(core_embed::EXPORT_FUNCTION_NAMES.contains(&name));
        }
    }
    #[cfg(all(feature = "abi-v10", not(feature = "abi-v11")))]
    {
        assert_eq!(core_embed::EXPORT_FUNCTION_COUNT, 88);
        assert_eq!(core_embed::WASM_EXPORT_COUNT, 91);
        assert_eq!(core_embed::V1_EXPORT_FUNCTION_NAMES.len(), 43);
        for added in [
            "air_render_bg_geometry_count",
            "air_render_bg_geometry_ptr",
            "air_render_bg_geometry_stride_floats",
        ] {
            assert!(
                core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
                "missing abi-v10 export {added}"
            );
            assert!(
                !core_embed::V1_EXPORT_FUNCTION_NAMES.contains(&added),
                "{added} must not be part of the v1 export list"
            );
        }
        for name in core_embed::V1_EXPORT_FUNCTION_NAMES {
            assert!(core_embed::EXPORT_FUNCTION_NAMES.contains(&name));
        }
    }
    #[cfg(all(feature = "abi-v11", not(feature = "abi-v12")))]
    {
        assert_eq!(core_embed::EXPORT_FUNCTION_COUNT, 91);
        assert_eq!(core_embed::WASM_EXPORT_COUNT, 94);
        assert_eq!(core_embed::V1_EXPORT_FUNCTION_NAMES.len(), 43);
        for added in [
            "air_render_filter_step_matrix_count",
            "air_render_filter_step_matrix_ptr",
            "air_render_filter_step_matrix_stride_floats",
        ] {
            assert!(
                core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
                "missing abi-v11 export {added}"
            );
            assert!(
                !core_embed::V1_EXPORT_FUNCTION_NAMES.contains(&added),
                "{added} must not be part of the v1 export list"
            );
        }
        for name in core_embed::V1_EXPORT_FUNCTION_NAMES {
            assert!(core_embed::EXPORT_FUNCTION_NAMES.contains(&name));
        }
    }
    #[cfg(all(feature = "abi-v12", not(feature = "abi-v13")))]
    {
        assert_eq!(core_embed::EXPORT_FUNCTION_COUNT, 94);
        assert_eq!(core_embed::WASM_EXPORT_COUNT, 97);
        assert_eq!(core_embed::V1_EXPORT_FUNCTION_NAMES.len(), 43);
        for added in [
            "air_render_bg_conic_count",
            "air_render_bg_conic_ptr",
            "air_render_bg_conic_stride_floats",
        ] {
            assert!(
                core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
                "missing abi-v12 export {added}"
            );
            assert!(
                !core_embed::V1_EXPORT_FUNCTION_NAMES.contains(&added),
                "{added} must not be part of the v1 export list"
            );
        }
        for name in core_embed::V1_EXPORT_FUNCTION_NAMES {
            assert!(core_embed::EXPORT_FUNCTION_NAMES.contains(&name));
        }
    }
    #[cfg(feature = "abi-v13")]
    {
        assert_eq!(core_embed::EXPORT_FUNCTION_COUNT, 101);
        assert_eq!(core_embed::WASM_EXPORT_COUNT, 104);
        assert_eq!(core_embed::V1_EXPORT_FUNCTION_NAMES.len(), 43);
        for added in [
            "air_render_group_bounds_abi_version",
            "air_render_group_shadow_outset",
            "air_render_group_blur_outset",
            "air_render_group_bounds_in_stride_floats",
            "air_render_group_bounds_out_stride_floats",
            "air_render_group_bounds_compute",
            "air_render_group_bounds_max_dimension",
        ] {
            assert!(
                core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
                "missing abi-v13 export {added}"
            );
            assert!(
                !core_embed::V1_EXPORT_FUNCTION_NAMES.contains(&added),
                "{added} must not be part of the v1 export list"
            );
        }
        for name in core_embed::V1_EXPORT_FUNCTION_NAMES {
            assert!(core_embed::EXPORT_FUNCTION_NAMES.contains(&name));
        }
    }
    assert_eq!(
        core_embed::WASM_EXPORT_COUNT,
        core_embed::EXPORT_FUNCTION_COUNT + core_embed::NON_FUNCTION_EXPORT_NAMES.len()
    );
    assert_eq!(core_embed::WASM_IMPORT_COUNT, 0);
    assert_eq!(
        core_embed::NON_FUNCTION_EXPORT_NAMES,
        ["memory", "__data_end", "__heap_base"]
    );
    assert_eq!(
        core_embed::EXPORT_FUNCTION_NAMES.len(),
        core_embed::EXPORT_FUNCTION_COUNT
    );

    let names = core_embed::EXPORT_FUNCTION_NAMES;
    for pair in names.windows(2) {
        assert!(pair[0] < pair[1], "names not strictly sorted: {pair:?}");
    }
    let unique: HashSet<&str> = names.iter().copied().collect();
    assert_eq!(unique.len(), names.len());
    for name in names {
        assert!(
            name.starts_with(core_embed::NAMESPACE_PREFIX),
            "unexpected namespace: {name}"
        );
    }
}

#[test]
fn cargo_manifest_keeps_cdylib_and_rlib_crate_types() {
    let manifest = include_str!("../Cargo.toml");
    assert!(
        manifest.contains("crate-type = [\"cdylib\", \"rlib\"]"),
        "Cargo.toml must keep both cdylib (standalone wasm) and rlib (embedding)"
    );
    assert!(
        include_str!("../src/lib.rs").contains("pub mod core_embed;"),
        "lib.rs must expose the core_embed module"
    );
}

#[test]
fn committed_wasm_matches_embed_contract() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/dist/audit_render_plan_kernel.wasm"
    );
    let bytes = std::fs::read(path).expect("read committed render-plan wasm");
    assert!(bytes.len() > 1024, "unexpectedly small wasm artifact");
    let shape = parse_wasm(&bytes);

    // The committed standalone artifact is the v1 (feature off) build: 43
    // function exports / 46 total exports, also while testing with abi-v2 /
    // abi-v3 on.
    #[cfg(not(feature = "abi-v2"))]
    let expected_names: Vec<&str> = core_embed::EXPORT_FUNCTION_NAMES.to_vec();
    #[cfg(feature = "abi-v2")]
    let expected_names: Vec<&str> = core_embed::V1_EXPORT_FUNCTION_NAMES.to_vec();
    let expected_wasm_exports = expected_names.len() + core_embed::NON_FUNCTION_EXPORT_NAMES.len();

    assert_eq!(shape.imports, core_embed::WASM_IMPORT_COUNT);
    assert_eq!(shape.exports.len(), expected_wasm_exports);

    let mut function_names: Vec<&str> = shape
        .exports
        .iter()
        .filter(|(kind, _)| *kind == ExportKind::Func)
        .map(|(_, name)| name.as_str())
        .collect();
    function_names.sort_unstable();
    assert_eq!(function_names, expected_names);

    let memory_names: Vec<&str> = shape
        .exports
        .iter()
        .filter(|(kind, _)| *kind == ExportKind::Memory)
        .map(|(_, name)| name.as_str())
        .collect();
    assert_eq!(memory_names, vec!["memory"]);

    let mut global_names: Vec<&str> = shape
        .exports
        .iter()
        .filter(|(kind, _)| *kind == ExportKind::Global)
        .map(|(_, name)| name.as_str())
        .collect();
    global_names.sort_unstable();
    assert_eq!(global_names, vec!["__data_end", "__heap_base"]);

    let table_names: Vec<&str> = shape
        .exports
        .iter()
        .filter(|(kind, _)| *kind == ExportKind::Table)
        .map(|(_, name)| name.as_str())
        .collect();
    assert!(table_names.is_empty());

    let all_names: HashSet<&str> = shape.exports.iter().map(|(_, n)| n.as_str()).collect();
    assert_eq!(all_names.len(), shape.exports.len(), "duplicate export names");
}

#[test]
fn source_has_no_extra_no_mangle_exports() {
    let sources = [
        ("lib.rs", include_str!("../src/lib.rs")),
        ("core_embed.rs", include_str!("../src/core_embed.rs")),
        ("gradient.rs", include_str!("../src/gradient.rs")),
        ("pack.rs", include_str!("../src/pack.rs")),
        ("plan.rs", include_str!("../src/plan.rs")),
        ("session.rs", include_str!("../src/session.rs")),
        ("side_tables.rs", include_str!("../src/side_tables.rs")),
        ("s2d.rs", include_str!("../src/s2d.rs")),
        ("style.rs", include_str!("../src/style.rs")),
        ("bg_geometry.rs", include_str!("../src/bg_geometry.rs")),
        ("bg_conic.rs", include_str!("../src/bg_conic.rs")),
        ("group_bounds.rs", include_str!("../src/group_bounds.rs")),
        ("transform.rs", include_str!("../src/transform.rs")),
        ("wasm_abi.rs", include_str!("../src/wasm_abi.rs")),
    ];
    let mut total_no_mangle = 0usize;
    for (file, source) in sources {
        for line in source.lines() {
            let trimmed = line.trim();
            assert!(
                !trimmed.starts_with("#[export_name"),
                "{file} must not declare #[export_name]"
            );
            if trimmed == "#[no_mangle]" {
                total_no_mangle += 1;
                assert_eq!(file, "wasm_abi.rs", "unexpected #[no_mangle] in {file}");
            }
        }
    }
    // Source text always declares the 43 v1 exports plus the 9 `abi-v2`
    // gated exports plus the 3 `abi-v3` gated exports plus the 13 `abi-v4`
    // gated exports plus the 5 `abi-v5` gated S2d exports plus the 4 `abi-v6`
    // S2f exports plus the 3 `abi-v7` S2i exports plus the 2 `abi-v8` GEOM-1
    // clip exports plus the 3 `abi-v9` filter-matrix exports plus the 3
    // `abi-v10` background-layer geometry exports plus the 3 `abi-v11`
    // per-step filter-matrix exports plus the 3 `abi-v12` conic
    // procedural-params exports plus the 7 `abi-v13` stateless group paint
    // bounds / outset exports; only the active build compiles the gated ones
    // in.
    #[cfg(not(feature = "abi-v2"))]
    assert_eq!(total_no_mangle, core_embed::EXPORT_FUNCTION_COUNT + 9 + 3 + 13 + 5 + 4 + 3 + 2 + 3 + 3 + 3 + 3 + 7);
    #[cfg(all(feature = "abi-v2", not(feature = "abi-v3")))]
    assert_eq!(total_no_mangle, core_embed::EXPORT_FUNCTION_COUNT + 3 + 13 + 5 + 4 + 3 + 2 + 3 + 3 + 3 + 3 + 7);
    #[cfg(all(feature = "abi-v3", not(feature = "abi-v4")))]
    assert_eq!(total_no_mangle, core_embed::EXPORT_FUNCTION_COUNT + 13 + 5 + 4 + 3 + 2 + 3 + 3 + 3 + 3 + 7);
    #[cfg(all(feature = "abi-v4", not(feature = "abi-v5")))]
    assert_eq!(total_no_mangle, core_embed::EXPORT_FUNCTION_COUNT + 5 + 4 + 3 + 2 + 3 + 3 + 3 + 3 + 7);
    #[cfg(all(feature = "abi-v5", not(feature = "abi-v6")))]
    assert_eq!(total_no_mangle, core_embed::EXPORT_FUNCTION_COUNT + 4 + 3 + 2 + 3 + 3 + 3 + 3 + 7);
    #[cfg(all(feature = "abi-v6", not(feature = "abi-v7")))]
    assert_eq!(total_no_mangle, core_embed::EXPORT_FUNCTION_COUNT + 3 + 2 + 3 + 3 + 3 + 3 + 7);
    #[cfg(all(feature = "abi-v7", not(feature = "abi-v8")))]
    assert_eq!(total_no_mangle, core_embed::EXPORT_FUNCTION_COUNT + 2 + 3 + 3 + 3 + 3 + 7);
    #[cfg(all(feature = "abi-v8", not(feature = "abi-v9")))]
    assert_eq!(total_no_mangle, core_embed::EXPORT_FUNCTION_COUNT + 3 + 3 + 3 + 3 + 7);
    #[cfg(all(feature = "abi-v9", not(feature = "abi-v10")))]
    assert_eq!(total_no_mangle, core_embed::EXPORT_FUNCTION_COUNT + 3 + 3 + 3 + 7);
    #[cfg(all(feature = "abi-v10", not(feature = "abi-v11")))]
    assert_eq!(total_no_mangle, core_embed::EXPORT_FUNCTION_COUNT + 3 + 3 + 7);
    #[cfg(all(feature = "abi-v11", not(feature = "abi-v12")))]
    assert_eq!(total_no_mangle, core_embed::EXPORT_FUNCTION_COUNT + 3 + 7);
    #[cfg(all(feature = "abi-v12", not(feature = "abi-v13")))]
    assert_eq!(total_no_mangle, core_embed::EXPORT_FUNCTION_COUNT + 7);
    #[cfg(feature = "abi-v13")]
    assert_eq!(total_no_mangle, core_embed::EXPORT_FUNCTION_COUNT);
}

#[test]
fn export_symbols_table_matches_names_and_addresses() {
    assert_eq!(
        core_embed::export_symbols().len(),
        core_embed::EXPORT_FUNCTION_COUNT
    );
    let symbols = core_embed::export_symbols();
    for (symbol, expected_name) in symbols.iter().zip(core_embed::EXPORT_FUNCTION_NAMES) {
        assert_eq!(symbol.name, expected_name);
        assert!(symbol.address != 0, "null address for {}", symbol.name);
    }
    let addresses: HashSet<usize> = symbols.iter().map(|s| s.address).collect();
    assert_eq!(addresses.len(), symbols.len(), "duplicate symbol addresses");

    let by_name = |name: &str| {
        symbols
            .iter()
            .find(|s| s.name == name)
            .unwrap_or_else(|| panic!("missing symbol {name}"))
            .address
    };
    assert_eq!(
        by_name("air_render_abi_version"),
        wasm_abi::air_render_abi_version as *const () as usize
    );
    assert_eq!(
        by_name("air_render_build"),
        wasm_abi::air_render_build as *const () as usize
    );
    assert_eq!(
        by_name("air_render_session_new"),
        wasm_abi::air_render_session_new as *const () as usize
    );
    assert_eq!(
        by_name("air_render_set_transforms"),
        wasm_abi::air_render_set_transforms as *const () as usize
    );
    #[cfg(feature = "abi-v4")]
    {
        for (name, address) in [
            ("air_render_set_blend", wasm_abi::air_render_set_blend as *const () as usize),
            ("air_render_group_count", wasm_abi::air_render_group_count as *const () as usize),
            ("air_render_group_ptr", wasm_abi::air_render_group_ptr as *const () as usize),
            (
                "air_render_group_stride_floats",
                wasm_abi::air_render_group_stride_floats as *const () as usize,
            ),
            (
                "air_render_filter_state_count",
                wasm_abi::air_render_filter_state_count as *const () as usize,
            ),
            (
                "air_render_filter_state_ptr",
                wasm_abi::air_render_filter_state_ptr as *const () as usize,
            ),
            (
                "air_render_filter_state_stride_floats",
                wasm_abi::air_render_filter_state_stride_floats as *const () as usize,
            ),
            (
                "air_render_filter_step_count",
                wasm_abi::air_render_filter_step_count as *const () as usize,
            ),
            (
                "air_render_filter_step_ptr",
                wasm_abi::air_render_filter_step_ptr as *const () as usize,
            ),
            (
                "air_render_filter_step_stride_floats",
                wasm_abi::air_render_filter_step_stride_floats as *const () as usize,
            ),
            (
                "air_render_filter_function_count",
                wasm_abi::air_render_filter_function_count as *const () as usize,
            ),
            (
                "air_render_filter_function_ptr",
                wasm_abi::air_render_filter_function_ptr as *const () as usize,
            ),
            (
                "air_render_filter_function_stride_floats",
                wasm_abi::air_render_filter_function_stride_floats as *const () as usize,
            ),
        ] {
            assert_eq!(by_name(name), address, "symbol {name}");
        }
    }
    #[cfg(feature = "abi-v3")]
    {
        assert_eq!(
            by_name("air_render_set_styles_from_segment"),
            wasm_abi::air_render_set_styles_from_segment as *const () as usize
        );
        assert_eq!(
            by_name("air_render_set_side_tables_from_segment"),
            wasm_abi::air_render_set_side_tables_from_segment as *const () as usize
        );
        assert_eq!(
            by_name("air_render_set_tree_from_segments"),
            wasm_abi::air_render_set_tree_from_segments as *const () as usize
        );
    }
}

#[test]
fn init_preserves_sessions_and_abi_behavior() {
    assert_eq!(core_embed::init(), STATUS_OK);
    assert_eq!(core_embed::init(), STATUS_OK);
    assert_eq!(
        wasm_abi::air_render_abi_version(),
        core_embed::ABI_VERSION
    );

    let input_bytes = 64u32;
    let input_ptr = wasm_abi::air_render_input_ensure_capacity(input_bytes);
    assert!(!input_ptr.is_null());
    assert_eq!((input_ptr as usize) % 4, 0);
    assert!(wasm_abi::air_render_input_capacity_u32() >= input_bytes / 4);

    let handle = wasm_abi::air_render_session_new();
    assert_ne!(handle, 0);
    assert_eq!(
        wasm_abi::air_render_set_viewport(handle, 100.0, 80.0, 1.0, 0.0, 0.0),
        STATUS_OK
    );

    // init() is idempotent and must not clear live thread-local sessions.
    assert_eq!(core_embed::init(), STATUS_OK);
    assert_eq!(wasm_abi::air_render_last_status(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 0);
    assert_eq!(wasm_abi::air_render_instance_count(handle), 0);
    assert_eq!(wasm_abi::air_render_batch_count(handle), 0);
    assert_eq!(wasm_abi::air_render_plan_version(handle), 0);

    let other = wasm_abi::air_render_session_new();
    assert_ne!(other, 0);
    assert_ne!(other, handle);
    assert_eq!(wasm_abi::air_render_session_free(other), 1);
    assert_eq!(
        wasm_abi::air_render_last_status(other),
        STATUS_INVALID_HANDLE
    );
    assert_eq!(wasm_abi::air_render_session_free(other), 0);

    assert_eq!(core_embed::init(), STATUS_OK);
    assert_eq!(wasm_abi::air_render_session_free(handle), 1);
    assert_eq!(
        wasm_abi::air_render_last_status(handle),
        STATUS_INVALID_HANDLE
    );
}

#[test]
fn input_staging_uses_shared_arena_render_slot_with_64mib_cap() {
    use audit_arena::{
        capacity, slot_layout, stage_ensure, ARENA_MAX_BYTES, FONT_SLOT, RENDER_SLOT, SLOT_ALIGN,
    };

    assert_eq!(wasm_abi::MAX_STAGE_BYTES, ARENA_MAX_BYTES as u64);
    assert_eq!(wasm_abi::MAX_STAGE_BYTES, 64 * 1024 * 1024);

    // A sibling slot staged in the shared singleton keeps its cursor across
    // render staging: stage_ensure only resets the Render slot cursor.
    let font_ptr = stage_ensure(FONT_SLOT, 320).expect("stage font slot");
    assert!(!font_ptr.is_null());
    let font_used_before = slot_layout().used[FONT_SLOT.index()];

    let ptr = wasm_abi::air_render_input_ensure_capacity(128);
    assert!(!ptr.is_null());
    assert_eq!(ptr as usize % SLOT_ALIGN, 0);
    let cap_after_small = wasm_abi::air_render_input_capacity_u32();
    assert_eq!(cap_after_small as usize, capacity(RENDER_SLOT) / 4);
    assert_eq!(cap_after_small, 32);
    assert_eq!(cap_after_small % 16, 0, "slot capacity is 64-byte aligned");
    let layout = slot_layout();
    assert_eq!(layout.used[FONT_SLOT.index()], font_used_before);
    assert_eq!(layout.capacities[FONT_SLOT.index()], 320);
    assert_eq!(layout.used[RENDER_SLOT.index()], 128);
    assert_eq!(layout.capacities[RENDER_SLOT.index()], 128);

    // Requests above the canonical 64 MiB cap return null and leave the
    // layout, capacities and cursors unchanged.
    assert!(wasm_abi::air_render_input_ensure_capacity((ARENA_MAX_BYTES + 1) as u32).is_null());
    assert!(wasm_abi::air_render_input_ensure_capacity(1 << 30).is_null());
    assert!(wasm_abi::air_render_input_ensure_capacity(u32::MAX).is_null());
    assert_eq!(wasm_abi::air_render_input_capacity_u32(), cap_after_small);
    assert_eq!(slot_layout(), layout);

    // Zero-byte staging is accepted, resets only the Render cursor and keeps
    // the slot capacity.
    let zero = wasm_abi::air_render_input_ensure_capacity(0);
    assert!(!zero.is_null());
    assert_eq!(zero as usize % SLOT_ALIGN, 0);
    assert_eq!(wasm_abi::air_render_input_capacity_u32(), cap_after_small);
    assert_eq!(slot_layout().used[RENDER_SLOT.index()], 0);
    assert_eq!(slot_layout().used[FONT_SLOT.index()], font_used_before);

    // Growth reports the arena slot capacity in u32 words, and init() keeps
    // the staged capacity without clearing the slot.
    let grown = wasm_abi::air_render_input_ensure_capacity(4096 * 4);
    assert!(!grown.is_null());
    assert_eq!(grown as usize % SLOT_ALIGN, 0);
    assert_eq!(wasm_abi::air_render_input_capacity_u32(), 4096);
    assert_eq!(slot_layout().used[RENDER_SLOT.index()], 4096 * 4);
    assert_eq!(core_embed::init(), STATUS_OK);
    assert_eq!(wasm_abi::air_render_input_capacity_u32(), 4096);
    assert_eq!(slot_layout().used[RENDER_SLOT.index()], 4096 * 4);
}
