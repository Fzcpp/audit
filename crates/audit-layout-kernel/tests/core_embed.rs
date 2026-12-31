//! Embedding (rlib) contract tests for `audit-layout-kernel`.
//!
//! These tests link the crate as an external consumer (integration test), so
//! they exercise the same public API surface a unified `cdylib` host such as
//! `crates/audit-core` uses.

use audit_layout_kernel::core_embed;

struct WasmSummary {
    imports: usize,
    exports: Vec<(String, u8)>,
}

fn read_u32_leb(bytes: &[u8], pos: &mut usize) -> u32 {
    let mut result = 0u32;
    let mut shift = 0u32;
    loop {
        let byte = bytes[*pos];
        *pos += 1;
        result |= ((byte & 0x7f) as u32) << shift;
        if byte & 0x80 == 0 {
            break;
        }
        shift += 7;
        assert!(shift < 32, "u32 LEB128 overflow");
    }
    result
}

fn parse_wasm(bytes: &[u8]) -> WasmSummary {
    assert!(bytes.len() > 8, "wasm binary missing");
    assert_eq!(&bytes[0..4], b"\0asm");
    assert_eq!(&bytes[4..8], &[1, 0, 0, 0]);
    let mut pos = 8usize;
    let mut imports = 0usize;
    let mut exports = Vec::new();
    while pos < bytes.len() {
        let section_id = bytes[pos];
        pos += 1;
        let section_len = read_u32_leb(bytes, &mut pos) as usize;
        let section_end = pos + section_len;
        assert!(section_end <= bytes.len(), "section out of bounds");
        match section_id {
            2 => {
                let mut p = pos;
                imports = read_u32_leb(bytes, &mut p) as usize;
            }
            7 => {
                let mut p = pos;
                let count = read_u32_leb(bytes, &mut p);
                for _ in 0..count {
                    let name_len = read_u32_leb(bytes, &mut p) as usize;
                    let name = String::from_utf8(bytes[p..p + name_len].to_vec()).unwrap();
                    p += name_len;
                    let kind = bytes[p];
                    p += 1;
                    let _index = read_u32_leb(bytes, &mut p);
                    exports.push((name, kind));
                }
            }
            _ => {}
        }
        pos = section_end;
    }
    WasmSummary { imports, exports }
}

fn collect_rs_files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            collect_rs_files(&path, out);
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("rs") {
            out.push(path);
        }
    }
}

#[test]
fn standalone_wasm_keeps_37_exports_and_zero_imports() {
    let wasm = include_bytes!("../dist/audit_layout_kernel.wasm");
    let parsed = parse_wasm(wasm);
    assert_eq!(parsed.imports, 0, "standalone wasm must have 0 imports");
    let expected_fn = if cfg!(feature = "abi-v3") {
        if cfg!(feature = "text-layout-v1") { 49 } else { 44 }
    } else if cfg!(feature = "abi-v2") {
        if cfg!(feature = "text-layout-v1") { 45 } else { 40 }
    } else {
        34
    } + if cfg!(feature = "sticky-v1") { 4 } else { 0 }
        + if cfg!(feature = "hooks-v1") { 2 } else { 0 }
        + if cfg!(feature = "math-expr-v1") { 1 } else { 0 };
    assert_eq!(core_embed::EXPORT_COUNT, expected_fn);
    assert_eq!(core_embed::EXPORTS.len(), expected_fn);
    assert_eq!(core_embed::STANDALONE_WASM_EXPORT_COUNT, expected_fn + 3);
    // The committed dist artifact is the v1 profile and stays byte-stable
    // across both feature settings (M205 keeps v1 artifact unchanged).
    assert_eq!(
        parsed.exports.len(),
        37,
        "committed v1 dist artifact must keep exactly 37 exports"
    );

    let mut all_names: Vec<&str> = parsed.exports.iter().map(|(name, _)| name.as_str()).collect();
    all_names.sort_unstable();
    let unique_count = {
        let mut unique = all_names.clone();
        unique.dedup();
        unique.len()
    };
    assert_eq!(unique_count, all_names.len(), "export names must be unique");

    let mut functions: Vec<&str> = parsed
        .exports
        .iter()
        .filter(|(_, kind)| *kind == 0)
        .map(|(name, _)| name.as_str())
        .collect();
    functions.sort_unstable();
    assert_eq!(functions.len(), 34, "v1 dist artifact keeps 34 functions");
    for name in &functions {
        assert!(
            core_embed::EXPORTS.contains(name),
            "v1 export {name} must stay in the active export table"
        );
    }
    if cfg!(feature = "abi-v2") {
        for name in [
            "air_layout_set_text_options",
            "air_layout_glyphs_count",
            "air_layout_glyphs_ptr",
            "air_layout_glyphs_stride",
            "air_layout_text_out_len",
            "air_layout_text_out_ptr",
        ] {
            assert!(
                core_embed::EXPORTS.contains(&name),
                "M205 abi-v2 export {name} must be listed"
            );
        }
    }
    if cfg!(feature = "abi-v3") {
        for name in [
            "air_layout_set_tree_from_segments",
            "air_layout_set_side_tables_ust1_from_segment",
            "air_layout_publish_segments",
            "air_layout_segment_id",
        ] {
            assert!(
                core_embed::EXPORTS.contains(&name),
                "M242/M247 abi-v3 export {name} must be listed"
            );
        }
    }
    if cfg!(feature = "sticky-v1") {
        for name in [
            "air_layout_sticky_set_scroll",
            "air_layout_sticky_disp_count",
            "air_layout_sticky_disp_ptr",
            "air_layout_sticky_disp_stride_u32",
        ] {
            assert!(
                core_embed::EXPORTS.contains(&name),
                "M423 sticky-v1 export {name} must be listed"
            );
        }
    }

    let memories: Vec<&str> = parsed
        .exports
        .iter()
        .filter(|(_, kind)| *kind == 2)
        .map(|(name, _)| name.as_str())
        .collect();
    assert_eq!(memories, vec!["memory"], "exactly one exported memory");

    let mut globals: Vec<&str> = parsed
        .exports
        .iter()
        .filter(|(_, kind)| *kind == 3)
        .map(|(name, _)| name.as_str())
        .collect();
    globals.sort_unstable();
    assert_eq!(globals, vec!["__data_end", "__heap_base"]);

    let tables = parsed.exports.iter().filter(|(_, kind)| *kind == 1).count();
    assert_eq!(tables, 0);
}

#[test]
fn core_embed_init_and_force_link_retain_all_exports() {
    assert_eq!(core_embed::EXPORT_PREFIX, "air_layout_");
    let expected_fn = if cfg!(feature = "abi-v3") {
        if cfg!(feature = "text-layout-v1") { 49 } else { 44 }
    } else if cfg!(feature = "abi-v2") {
        if cfg!(feature = "text-layout-v1") { 45 } else { 40 }
    } else {
        34
    } + if cfg!(feature = "sticky-v1") { 4 } else { 0 }
        + if cfg!(feature = "hooks-v1") { 2 } else { 0 }
        + if cfg!(feature = "math-expr-v1") { 1 } else { 0 };
    assert_eq!(core_embed::EXPORT_COUNT, expected_fn);
    assert_eq!(core_embed::EXPORTS.len(), core_embed::EXPORT_COUNT);
    assert_eq!(core_embed::export_names(), &core_embed::EXPORTS[..]);

    let mut sorted = core_embed::EXPORTS.to_vec();
    sorted.sort_unstable();
    sorted.dedup();
    assert_eq!(sorted.len(), core_embed::EXPORT_COUNT, "exports must be unique");
    assert_eq!(sorted, core_embed::EXPORTS.to_vec(), "exports must be sorted");
    for name in core_embed::EXPORTS {
        assert!(name.starts_with(core_embed::EXPORT_PREFIX), "{name}");
    }

    let symbols = core_embed::export_symbols();
    assert_eq!(symbols.len(), core_embed::EXPORT_COUNT);
    for (name, addr) in core_embed::EXPORTS.iter().zip(symbols.iter()) {
        assert_ne!(*addr, 0, "{name} must resolve to a non-null symbol");
    }
    let mut unique_symbols = symbols.to_vec();
    unique_symbols.sort_unstable();
    unique_symbols.dedup();
    assert_eq!(unique_symbols.len(), core_embed::EXPORT_COUNT, "distinct symbols");

    assert_eq!(core_embed::force_link(), core_embed::EXPORT_COUNT);
    assert_eq!(core_embed::force_link(), core_embed::EXPORT_COUNT);
    assert_eq!(core_embed::init(), core_embed::V2_ABI_VERSION);
    assert_eq!(core_embed::init(), 2);
    assert_eq!(core_embed::abi_version(), 2);
    assert_eq!(
        core_embed::abi_version(),
        core_embed::v2_abi::air_layout_abi_version()
    );
}

#[test]
fn embedded_exports_and_public_api_work_through_rlib() {
    use core_embed::v2_abi::*;

    assert_eq!(air_layout_abi_version(), V2_ABI_VERSION);
    assert_eq!(air_layout_output_stride(), 136);
    assert_eq!(air_layout_lines_stride(), 40);
    assert_eq!(air_layout_touched_stride(), 4);
    assert_eq!(air_layout_touched_range_stride(), 8);

    let handle = air_layout_session_new();
    assert_ne!(handle, 0);
    assert_eq!(air_layout_output_count(handle), 0);
    assert_eq!(air_layout_lines_count(handle), 0);
    assert_eq!(air_layout_sticky_count(handle), 0);
    assert_eq!(air_layout_clip_count(handle), 0);
    assert_eq!(air_layout_pseudo_count(handle), 0);
    assert_eq!(air_layout_touched_count(handle), 0);
    assert_eq!(air_layout_touched_range_count(handle), 0);
    assert!(air_layout_output_ptr(handle).is_null());
    assert!(air_layout_lines_ptr(handle).is_null());
    air_layout_session_free(handle);
    assert_eq!(air_layout_output_count(handle), 0);
    assert!(air_layout_output_ptr(handle).is_null());

    let scratch = air_layout_input_ensure_capacity(16);
    assert!(!scratch.is_null());
    assert_eq!(scratch as usize % 64, 0);
    assert!(air_layout_input_capacity() >= 16);
    assert_eq!(air_layout_input_capacity() % 64, 0);
    assert_eq!(air_layout_input_ptr(), scratch);

    assert_eq!(std::mem::size_of::<V2AbiHeader>(), 48);
    let header = V2AbiHeader {
        abi_version: V2_ABI_VERSION,
        flags: V2_ABI_HEADER_FLAG_FULL,
        viewport_w: 300.0,
        viewport_h: 200.0,
        root_font_size: 16.0,
        node_count: 0,
        style_count: 0,
        text_run_count: 0,
        font_asset_id: V2_ABI_FONT_ASSET_NONE,
        scroll_x: 0.0,
        scroll_y: 0.0,
        dpr: 1.0,
    };
    assert!(header.validate().is_ok());

    let session = V2AbiSession::new();
    assert_eq!(V2AbiSession::ABI_VERSION, 2);
    assert_eq!(session.relayout_count(), 0);
    assert!(session.output_rows().is_empty());
    assert!(session.output_lines().is_empty());
}

#[test]
fn crate_source_owns_no_memory_or_global_symbols() {
    let manifest_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let cargo_toml = std::fs::read_to_string(manifest_dir.join("Cargo.toml"))
        .unwrap()
        .replace("\r\n", "\n");
    assert!(
        cargo_toml.contains("crate-type = [\"cdylib\", \"rlib\"]"),
        "Cargo.toml must keep both cdylib and rlib crate types"
    );

    let mut files = Vec::new();
    collect_rs_files(&manifest_dir.join("src"), &mut files);
    files.sort();
    assert!(files.len() >= 25, "expected the full crate source tree");

    let mut exported_fns: Vec<String> = Vec::new();
    for file in &files {
        let text = std::fs::read_to_string(file)
            .unwrap()
            .replace("\r\n", "\n");
        let label = file.display();
        for forbidden in [
            "#[global_allocator]",
            "#[panic_handler]",
            "#[export_name",
            "#[no_mangle]\nstatic",
            "#[no_mangle]\npub static",
            "#[no_mangle] static",
            "#[no_mangle] pub static",
        ] {
            assert!(
                !text.contains(forbidden),
                "{label} must not define {forbidden}"
            );
        }
        let lines: Vec<&str> = text.lines().collect();
        for (line_no, raw) in lines.iter().enumerate() {
            let trimmed = raw.trim();
            if trimmed.starts_with("//") || !trimmed.contains("no_mangle") {
                continue;
            }
            assert_eq!(
                trimmed,
                "#[no_mangle]",
                "{label}:{} must keep #[no_mangle] on its own line",
                line_no + 1
            );
            let mut next = line_no + 1;
            while next < lines.len() {
                let t = lines[next].trim();
                if t.is_empty() || t.starts_with("//") || (t.starts_with("#[") && t.ends_with(']'))
                {
                    next += 1;
                    continue;
                }
                break;
            }
            let decl = lines
                .get(next)
                .map(|line| line.trim())
                .unwrap_or_else(|| panic!("{label}:{} missing declaration after #[no_mangle]", line_no + 1));
            let rest = decl.strip_prefix("pub extern \"C\" fn ").unwrap_or_else(|| {
                panic!(
                    "{label}:{} #[no_mangle] must guard `pub extern \"C\" fn`, found `{decl}`",
                    line_no + 1
                )
            });
            let name: String = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            assert!(
                name.starts_with("air_layout_"),
                "{label}:{} unexpected exported symbol `{name}`",
                line_no + 1
            );
            // `abi-v2` / `abi-v3` additive exports are cfg-gated in source; when
            // the feature is off they are not part of the compiled export surface.
            // M389 `text-layout-v1` exports are a standalone-only additive slice
            // (never in `core_embed::EXPORTS`), so they are excluded from the
            // core-linked surface comparison in both feature states.
            let mut feature_gated_abi_v2 = false;
            let mut feature_gated_abi_v3 = false;
            let mut feature_gated_text_layout_v1 = false;
            let mut feature_gated_sticky_v1 = false;
            let mut feature_gated_hooks_v1 = false;
            let mut feature_gated_math_expr_v1 = false;
            let mut back = line_no;
            while back > 0 {
                let prev = lines[back - 1].trim();
                if prev.is_empty() || prev.starts_with("//") {
                    back -= 1;
                    continue;
                }
                if prev.starts_with("#[") {
                    if prev == "#[cfg(feature = \"abi-v2\")]" {
                        feature_gated_abi_v2 = true;
                    }
                    if prev == "#[cfg(feature = \"abi-v3\")]" {
                        feature_gated_abi_v3 = true;
                    }
                    if prev == "#[cfg(feature = \"text-layout-v1\")]" {
                        feature_gated_text_layout_v1 = true;
                    }
                    if prev == "#[cfg(feature = \"sticky-v1\")]" {
                        feature_gated_sticky_v1 = true;
                    }
                    if prev == "#[cfg(feature = \"hooks-v1\")]" {
                        feature_gated_hooks_v1 = true;
                    }
                    if prev == "#[cfg(feature = \"math-expr-v1\")]" {
                        feature_gated_math_expr_v1 = true;
                    }
                    back -= 1;
                    continue;
                }
                break;
            }
            if feature_gated_text_layout_v1 && !cfg!(feature = "text-layout-v1") {
                continue;
            }
            if feature_gated_abi_v2 && !cfg!(feature = "abi-v2") {
                continue;
            }
            if feature_gated_abi_v3 && !cfg!(feature = "abi-v3") {
                continue;
            }
            if feature_gated_sticky_v1 && !cfg!(feature = "sticky-v1") {
                continue;
            }
            if feature_gated_hooks_v1 && !cfg!(feature = "hooks-v1") {
                continue;
            }
            if feature_gated_math_expr_v1 && !cfg!(feature = "math-expr-v1") {
                continue;
            }
            exported_fns.push(name);
        }
    }

    exported_fns.sort();
    let expected: Vec<String> = core_embed::EXPORTS
        .iter()
        .map(|name| name.to_string())
        .collect();
    assert_eq!(
        exported_fns, expected,
        "the compiled #[no_mangle] air_layout_* functions must match core_embed::EXPORTS exactly"
    );
}
