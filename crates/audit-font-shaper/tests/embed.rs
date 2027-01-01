//! Embedding contract tests: the crate is consumed here as an `rlib`, the same
//! way `audit-core` links it, and the committed unified core `audit_core.wasm`
//! must keep its `fs_*` surface (rlib embedded via `core_embed`) with zero
//! imports.

use audit_font_shaper::core_embed;
use audit_font_shaper::core_embed::exports::*;
use audit_font_shaper::fixture;
use std::collections::BTreeSet;

const BASE_FS_EXPORTS: [&str; 15] = [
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

const ATLAS_PLAN_FS_EXPORTS: [&str; 3] = [
    "fs_atlas_plan",
    "fs_atlas_plan_output_ptr",
    "fs_atlas_plan_output_len",
];

fn unified_fs_exports() -> Vec<&'static str> {
    let mut names: Vec<&'static str> = BASE_FS_EXPORTS
        .iter()
        .chain(ATLAS_PLAN_FS_EXPORTS.iter())
        .copied()
        .collect();
    names.sort_unstable();
    names
}

struct WasmExport {
    name: String,
    kind: &'static str,
}

struct WasmContract {
    imports: usize,
    exports: Vec<WasmExport>,
}

fn read_u32_leb(bytes: &[u8], pos: &mut usize) -> u32 {
    let mut result = 0u32;
    let mut shift = 0u32;
    loop {
        let byte = bytes[*pos];
        *pos += 1;
        result |= u32::from(byte & 0x7F) << shift;
        if byte & 0x80 == 0 {
            return result;
        }
        shift += 7;
        assert!(shift < 35, "malformed u32 LEB128");
    }
}

fn export_kind(byte: u8) -> &'static str {
    match byte {
        0 => "func",
        1 => "table",
        2 => "memory",
        3 => "global",
        other => panic!("unknown wasm export kind {other}"),
    }
}

fn inspect_wasm(bytes: &[u8]) -> WasmContract {
    assert_eq!(&bytes[..4], b"\0asm");
    assert_eq!(&bytes[4..8], &[1, 0, 0, 0]);
    let mut pos = 8usize;
    let mut imports = 0usize;
    let mut exports = Vec::new();
    while pos < bytes.len() {
        let id = bytes[pos];
        pos += 1;
        let size = read_u32_leb(bytes, &mut pos) as usize;
        let section_end = pos + size;
        if id == 2 {
            let count = read_u32_leb(bytes, &mut pos) as usize;
            assert_eq!(count, 0, "wasm must have zero imports");
            imports = count;
        } else if id == 7 {
            let count = read_u32_leb(bytes, &mut pos) as usize;
            for _ in 0..count {
                let name_len = read_u32_leb(bytes, &mut pos) as usize;
                let name = String::from_utf8(bytes[pos..pos + name_len].to_vec())
                    .expect("export name must be UTF-8");
                pos += name_len;
                let kind = export_kind(bytes[pos]);
                pos += 1;
                let _index = read_u32_leb(bytes, &mut pos);
                exports.push(WasmExport { name, kind });
            }
        }
        pos = section_end;
    }
    WasmContract { imports, exports }
}

fn stage_font(bytes: &[u8]) {
    let ptr = fs_input_ensure_capacity(bytes.len() as u32);
    assert!(!ptr.is_null());
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
    }
    assert!(fs_input_capacity() >= bytes.len() as u32);
    assert_eq!(fs_input_capacity() % 64, 0);
    assert_eq!(fs_input_ptr(), ptr);
}

fn stage_code_points(code_points: &[u32]) {
    let mut bytes = Vec::with_capacity(code_points.len() * 4);
    for cp in code_points {
        bytes.extend_from_slice(&cp.to_le_bytes());
    }
    let ptr = fs_input_ensure_capacity(bytes.len() as u32);
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
    }
}

#[test]
fn core_embed_init_is_idempotent_and_export_list_is_unique() {
    core_embed::init();
    core_embed::init();
    assert_eq!(core_embed::NAMESPACE, "font");
    #[cfg(feature = "atlas-plan")]
    let expected: Vec<&str> = unified_fs_exports();
    #[cfg(not(feature = "atlas-plan"))]
    let expected: Vec<&str> = {
        let mut names: Vec<&str> = BASE_FS_EXPORTS.to_vec();
        names.sort_unstable();
        names
    };
    #[cfg(feature = "atlas-plan")]
    const EXPECTED_COUNT: usize = 18;
    #[cfg(not(feature = "atlas-plan"))]
    const EXPECTED_COUNT: usize = 15;
    assert_eq!(expected.len(), EXPECTED_COUNT);
    assert_eq!(core_embed::EXPORT_COUNT, EXPECTED_COUNT);
    assert_eq!(core_embed::EXPORTS.len(), EXPECTED_COUNT);
    let unique: BTreeSet<&str> = core_embed::EXPORTS.iter().copied().collect();
    assert_eq!(
        unique.len(),
        EXPECTED_COUNT,
        "duplicate names in core_embed::EXPORTS"
    );
    let mut actual: Vec<&str> = core_embed::EXPORTS.to_vec();
    actual.sort_unstable();
    assert_eq!(
        actual, expected,
        "core_embed::EXPORTS must match the exact feature contract"
    );
    for name in core_embed::EXPORTS {
        assert!(name.starts_with("fs_"), "unexpected export name {name}");
        assert_ne!(name, "memory");
        assert_ne!(name, "__data_end");
        assert_ne!(name, "__heap_base");
    }
}

#[test]
fn source_has_no_duplicate_no_mangle_exports_or_memory_definition() {
    let lib_rs = include_str!("../src/lib.rs");
    let atlas_plan_rs = include_str!("../src/atlas_plan.rs");
    let core_embed_rs = include_str!("../src/core_embed.rs");
    let code_lines = |source: &'static str| -> Vec<&'static str> {
        source
            .lines()
            .map(str::trim)
            .filter(|line| !line.starts_with("//"))
            .collect()
    };
    let lib_lines = code_lines(lib_rs);
    let atlas_plan_lines = code_lines(atlas_plan_rs);
    let core_embed_lines = code_lines(core_embed_rs);
    let no_mangle_count =
        |lines: &[&str]| lines.iter().filter(|line| **line == "#[no_mangle]").count();
    assert_eq!(
        no_mangle_count(&lib_lines),
        15,
        "lib.rs must define the 15 base fs_* ABI functions"
    );
    assert_eq!(
        no_mangle_count(&atlas_plan_lines),
        3,
        "atlas_plan.rs must define the 3 fs_atlas_plan* ABI functions"
    );
    assert_eq!(
        no_mangle_count(&lib_lines) + no_mangle_count(&atlas_plan_lines),
        18,
        "unified font ABI must define exactly 18 fs_* functions"
    );
    assert_eq!(
        no_mangle_count(&core_embed_lines),
        0,
        "core_embed.rs must add no #[no_mangle] symbol"
    );
    let abi_lines: Vec<&str> = lib_lines
        .iter()
        .chain(atlas_plan_lines.iter())
        .copied()
        .collect();
    let mut defined: Vec<&str> = Vec::new();
    for line in &abi_lines {
        if let Some(rest) = line.strip_prefix("pub extern \"C\" fn ") {
            defined.push(rest.split('(').next().unwrap_or(""));
        }
    }
    defined.sort_unstable();
    assert_eq!(
        defined,
        unified_fs_exports(),
        "ABI fn definitions must match the 18 unified fs_* exports exactly once"
    );
    for name in core_embed::EXPORTS {
        let count = abi_lines
            .iter()
            .filter(|line| line.starts_with(&format!("pub extern \"C\" fn {name}(")))
            .count();
        assert_eq!(count, 1, "missing or duplicate ABI definition for {name}");
    }
    for line in lib_lines
        .iter()
        .chain(atlas_plan_lines.iter())
        .chain(core_embed_lines.iter())
    {
        assert!(!line.contains("export_name = \"memory\""));
        assert!(!line.contains("export_name = \"__data_end\""));
        assert!(!line.contains("export_name = \"__heap_base\""));
    }
}

#[test]
fn committed_wasm_exports_exact_contract_with_zero_imports() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("audit-core")
        .join("dist")
        .join("audit_core.wasm");
    let bytes = std::fs::read(&path).expect("committed unified audit_core.wasm must exist");
    let contract = inspect_wasm(&bytes);
    assert_eq!(contract.imports, 0);

    let names: BTreeSet<&str> = contract.exports.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names.len(), contract.exports.len(), "wasm export names must be unique");

    // The unified core links this crate as an `rlib` with the additive
    // `atlas-plan` feature enabled (crates/audit-core/Cargo.toml), so its font
    // surface is the 18 `fs_*` exports: the 15 base names plus the 3
    // `fs_atlas_plan*` exports, which are already part of `core_embed::EXPORTS`
    // when `atlas-plan` is enabled.
    let expected = unified_fs_exports();
    assert_eq!(
        expected.len(),
        18,
        "15 base fs_* exports + 3 atlas-plan exports"
    );
    let expected_unique: BTreeSet<&str> = expected.iter().copied().collect();
    assert_eq!(
        expected_unique.len(),
        18,
        "duplicate names in the unified fs_* contract"
    );

    let fs_exports: Vec<&WasmExport> = contract
        .exports
        .iter()
        .filter(|e| e.name.starts_with("fs_"))
        .collect();
    let mut fs_names: Vec<&str> = fs_exports.iter().map(|e| e.name.as_str()).collect();
    fs_names.sort_unstable();
    assert_eq!(
        fs_names, expected,
        "unified core fs_* exports must match the 18-name contract (15 base + 3 atlas-plan)"
    );
    assert!(
        fs_exports.iter().all(|e| e.kind == "func"),
        "every fs_* export must be a func"
    );

    let memories: Vec<&WasmExport> = contract
        .exports
        .iter()
        .filter(|e| e.kind == "memory")
        .collect();
    assert_eq!(memories.len(), 1, "exactly one linear memory export");
    assert_eq!(memories[0].name, "memory");

    let globals: Vec<&WasmExport> = contract
        .exports
        .iter()
        .filter(|e| e.kind == "global")
        .collect();
    assert_eq!(globals.len(), 0, "ABI 5 unified core exports no globals");
}

#[test]
fn embedded_ffi_exports_work_through_core_embed() {
    core_embed::init();
    let ttf = fixture::build_minimal_ttf();
    stage_font(&ttf);
    assert_eq!(fs_parse_face(0, 16.0), 0);
    assert_eq!(fs_units_per_em(), 1000);
    assert_ne!(fs_font_hash(), 0);
    assert!((fs_ascender_px() - 12.8).abs() < 1e-4);
    assert!((fs_descender_px() - -3.2).abs() < 1e-4);
    assert!((fs_line_height_px() - 16.0).abs() < 1e-4);
    assert!((fs_advance_of(65) - 9.6).abs() < 1e-4);
    assert!((fs_advance_of(86) - 9.92).abs() < 1e-4);
    assert!((fs_kern_of(65, 86) - -0.8).abs() < 1e-4);
    assert!((fs_kern_of(86, 65) - -0.48).abs() < 1e-4);

    let cps = [65u32, 0x1F600, 0x4E00];
    stage_code_points(&cps);
    assert_eq!(fs_fill_advances(cps.len() as u32), cps.len() as u32);
    let out = fs_output_ptr();
    assert!(!out.is_null());
    let values = unsafe { [*out, *out.add(1), *out.add(2)] };
    assert!((values[0] - 9.6).abs() < 1e-4);
    assert!((values[1] - 8.0).abs() < 1e-4);
    assert!((values[2] - 16.0).abs() < 1e-4);

    assert_eq!(fs_check_shaping(cps.len() as u32), 0);

    let gsub = fixture::build_minimal_ttf_with_gsub();
    stage_font(&gsub);
    assert_eq!(fs_parse_face(0, 16.0), 0);
    stage_code_points(&[65, 86]);
    assert_eq!(fs_check_shaping(2), 41);

    let outlined = fixture::build_minimal_ttf_with_outlines();
    stage_font(&outlined);
    assert_eq!(fs_parse_face(0, 16.0), 0);
    assert_eq!(fs_glyph_bbox(65), 0);
    let out = fs_output_ptr();
    let bbox = unsafe { [*out, *out.add(1), *out.add(2), *out.add(3)] };
    assert_eq!(bbox, [-20.0, -10.0, 580.0, 720.0]);
    assert_eq!(fs_glyph_bbox(0x4E01), 2);
}

#[test]
fn core_embed_reexports_public_engine_and_metrics_api() {
    let ttf = fixture::build_minimal_ttf();
    let mut engine = core_embed::Engine::new();
    let ptr = engine.ensure_input_capacity(ttf.len() as u32);
    unsafe {
        std::ptr::copy_nonoverlapping(ttf.as_ptr(), ptr, ttf.len());
    }
    assert_eq!(engine.parse_face(0, 16.0), 0);
    assert_eq!(engine.units_per_em(), 1000);
    assert!((engine.advance_of(65) - 9.6).abs() < 1e-4);
    assert!((engine.kern_of(65, 86) - -0.8).abs() < 1e-4);

    let metrics = core_embed::FaceMetrics::parse(&ttf, 0, 16.0).unwrap();
    assert_eq!(metrics.units_per_em(), 1000);
    assert_eq!(core_embed::fnv1a_32(b"a"), 0xe40c_292c);
    assert!(core_embed::is_combining_mark_or_variation_selector(0x0301));
    assert_eq!(core_embed::ShaperError::InvalidFontSize.code(), 7);
    assert_eq!(core_embed::ShapingCode::UnsupportedLigature.code(), 41);
    assert_eq!(core_embed::ShapingCode::InvalidInput.code(), 43);
    assert_eq!(core_embed::GlyphBBoxCode::NoGlyph.code(), 2);
    assert_eq!(core_embed::MAX_INPUT_CAPACITY, 64 * 1024 * 1024);
    assert_eq!(core_embed::MAX_INPUT_CAPACITY, audit_arena::ARENA_MAX_BYTES as u32);
}

/// M128: FFI shell fail-closed contracts through the exported `fs_*` entry points:
/// `fs_check_shaping` returns 43 (never 0) when no face is parsed or the staged buffer is
/// shorter than `count * 4`; `fs_fill_advances` writes 0 on the same under-sized buffer;
/// oversized `fs_input_ensure_capacity` requests are refused without resizing; invalid sizes
/// and failed parses clear the resident face.
#[test]
fn ffi_buffer_cap_and_fail_closed_shaping_codes() {
    core_embed::init();

    // Reset the thread-local resident face deterministically: a failed parse clears metrics.
    let bad = [0x42u8, 0x41, 0x44, 0x21];
    let ptr = fs_input_ensure_capacity(bad.len() as u32);
    unsafe {
        std::ptr::copy_nonoverlapping(bad.as_ptr(), ptr, bad.len());
    }
    assert_eq!(fs_parse_face(0, 16.0), core_embed::ShaperError::UnknownMagic.code());

    // No face parsed: every query fails closed.
    assert_eq!(fs_check_shaping(0), 43);
    assert_eq!(fs_check_shaping(1), 43);
    assert_eq!(fs_check_shaping(u32::MAX), 43);
    assert_eq!(fs_units_per_em(), 0);
    assert_eq!(fs_font_hash(), 0);
    assert_eq!(fs_ascender_px(), 0.0);
    assert_eq!(fs_descender_px(), 0.0);
    assert_eq!(fs_line_height_px(), 0.0);
    assert_eq!(fs_advance_of(65), 0.0);
    assert_eq!(fs_kern_of(65, 86), 0.0);
    assert_eq!(fs_glyph_bbox(65), 1);
    assert_eq!(fs_fill_advances(1), 0);

    let gsub = fixture::build_minimal_ttf_with_gsub();
    stage_font(&gsub);
    assert_eq!(fs_parse_face(0, 16.0), 0);
    assert_ne!(fs_font_hash(), 0);
    assert_eq!(fs_units_per_em(), 1000);

    // Stage one code point (4 bytes): count 2 must fail closed, count 1 is valid.
    stage_code_points(&[65]);
    assert!(fs_input_capacity() >= 4);
    assert_eq!(fs_check_shaping(2), 43);
    assert_eq!(fs_check_shaping(u32::MAX), 43);
    assert_eq!(fs_check_shaping(1), 0);
    assert_eq!(fs_fill_advances(2), 0);
    assert_eq!(fs_fill_advances(1), 1);
    assert!((fs_advance_of(65) - 9.6).abs() < 1e-4);

    // Exact-fit ligature sequence still reports 41.
    stage_code_points(&[65, 86]);
    assert_eq!(fs_check_shaping(2), 41);

    // Oversized capacity requests fail closed with a null pointer and leave the
    // Font slot capacity, base pointer and staged bytes unchanged.
    let capacity_before_refusal = fs_input_capacity();
    let ptr_before_refusal = fs_input_ptr();
    for request in [core_embed::MAX_INPUT_CAPACITY + 1, u32::MAX] {
        let ptr = fs_input_ensure_capacity(request);
        assert!(ptr.is_null(), "request {request} must fail closed with a null pointer");
        assert_eq!(fs_input_capacity(), capacity_before_refusal, "request {request} must not resize");
        assert_eq!(fs_input_ptr(), ptr_before_refusal, "request {request} must not move the slot");
    }
    // The staged bytes are still [65, 86] (not a font): parse fails UnknownMagic (1) and drops
    // the resident face fail-closed.
    assert_eq!(fs_parse_face(0, 16.0), 1);
    assert_eq!(fs_units_per_em(), 0);
    assert_eq!(fs_check_shaping(2), 43);
    assert_eq!(fs_fill_advances(1), 0);

    // Invalid sizes return 7 and clear the resident face.
    stage_font(&gsub);
    assert_eq!(fs_parse_face(0, 16.0), 0);
    assert_eq!(fs_parse_face(0, f32::NAN), 7);
    assert_eq!(fs_parse_face(0, -1.0), 7);
    assert_eq!(fs_units_per_em(), 0);
    assert_eq!(fs_check_shaping(2), 43);

    // Re-staging the font recovers, and normal capacity growth still works.
    stage_font(&gsub);
    assert_eq!(fs_parse_face(0, 16.0), 0);
    stage_code_points(&[65, 86]);
    assert_eq!(fs_check_shaping(2), 41);
    let grown = fs_input_ensure_capacity(4096);
    assert!(!grown.is_null());
    assert!(fs_input_capacity() >= 4096);
    assert_eq!(fs_input_capacity() % 64, 0);
}

#[test]
fn input_staging_uses_arena_font_slot_and_resets_only_its_cursor() {
    std::thread::spawn(|| {
        let font = audit_arena::FONT_SLOT.index();
        let style = audit_arena::STYLE_SLOT.index();
        let ttf = fixture::build_minimal_ttf();
        assert_eq!(audit_arena::slot_layout().used[font], 0);

        // Zero-length staging returns the aligned Font slot base and mirrors
        // fs_input_ptr; the slot capacity may still be zero.
        let zero = fs_input_ensure_capacity(0);
        assert!(!zero.is_null());
        assert_eq!(zero as usize % audit_arena::SLOT_ALIGN, 0);
        assert_eq!(zero, fs_input_ptr());
        assert_eq!(zero, audit_arena::ptr(audit_arena::FONT_SLOT));
        assert_eq!(fs_input_capacity(), 0);

        // Stage the font bytes in the Font slot: 64-byte-aligned base, cursor
        // equal to the requested length, high-water capacity aligned up.
        let staged = fs_input_ensure_capacity(ttf.len() as u32);
        assert_eq!(staged, fs_input_ptr());
        assert_eq!(staged, audit_arena::ptr(audit_arena::FONT_SLOT));
        let layout = audit_arena::slot_layout();
        let capacity = layout.capacities[font];
        assert_eq!(layout.offsets[font], 0);
        assert_eq!(layout.used[font], ttf.len());
        assert!(capacity >= ttf.len());
        assert_eq!(capacity % audit_arena::SLOT_ALIGN, 0);
        assert_eq!(fs_input_capacity() as usize, capacity);
        unsafe {
            std::ptr::copy_nonoverlapping(ttf.as_ptr(), staged, ttf.len());
        }
        assert_eq!(fs_parse_face(0, 16.0), 0);
        assert_eq!(fs_units_per_em(), 1000);
        let hash = fs_font_hash();

        // Repeat/smaller staging resets only the Font cursor: the slot base
        // and high-water capacity stay put instead of growing without bound.
        for _ in 0..16 {
            assert_eq!(fs_input_ensure_capacity(ttf.len() as u32), staged);
        }
        assert_eq!(audit_arena::slot_layout(), layout);
        assert_eq!(fs_input_ensure_capacity(16), staged);
        let shrunk = audit_arena::slot_layout();
        assert_eq!(shrunk.used[font], 16);
        assert_eq!(shrunk.capacities[font], capacity);
        assert_eq!(shrunk.relocation_epoch, layout.relocation_epoch);
        assert_eq!(fs_input_capacity() as usize, capacity);

        // Restage the full font: the cursor returns to ttf.len().
        let restaged = fs_input_ensure_capacity(ttf.len() as u32);
        assert_eq!(restaged, staged);
        unsafe {
            std::ptr::copy_nonoverlapping(ttf.as_ptr(), restaged, ttf.len());
        }
        assert_eq!(fs_parse_face(0, 16.0), 0);
        assert_eq!(fs_font_hash(), hash);

        // Growing the Style slot relocates the shared arena: the staged Font
        // bytes are copied to the new slot location, fs_input_ptr follows the
        // new Font slot base and the resident metrics keep answering.
        audit_arena::stage_ensure(audit_arena::STYLE_SLOT, 1024).unwrap();
        let relaid = audit_arena::slot_layout();
        assert_eq!(relaid.offsets[font], 0);
        assert_eq!(relaid.offsets[style], capacity);
        assert_eq!(relaid.capacities[style], 1024);
        assert_eq!(relaid.used[style], 1024);
        assert_eq!(relaid.used[font], ttf.len());
        assert_eq!(relaid.capacities[font], capacity);
        let relocated = fs_input_ptr();
        assert_eq!(relocated, audit_arena::ptr(audit_arena::FONT_SLOT));
        assert_eq!(relocated as usize % audit_arena::SLOT_ALIGN, 0);
        assert_ne!(relocated, staged);
        assert_eq!(fs_input_capacity() as usize, capacity);
        let preserved = unsafe { std::slice::from_raw_parts(relocated, ttf.len()) };
        assert_eq!(preserved, ttf.as_slice());
        assert_eq!(fs_units_per_em(), 1000);
        assert_eq!(fs_font_hash(), hash);
        assert_eq!(fs_parse_face(0, 16.0), 0);
        assert_eq!(fs_parse_face(0, 32.0), 0);
        assert!((fs_ascender_px() - 25.6).abs() < 1e-4);

        // Over-cap staging fails closed (null) and leaves the arena unchanged.
        let before_over = audit_arena::slot_layout();
        assert!(fs_input_ensure_capacity(audit_arena::ARENA_MAX_BYTES as u32 + 1).is_null());
        assert_eq!(audit_arena::slot_layout(), before_over);
        assert_eq!(fs_input_ptr(), relocated);
        assert_eq!(fs_input_capacity() as usize, capacity);
        // A valid restage still works after the refused request.
        assert_eq!(fs_input_ensure_capacity(32), relocated);
        assert_eq!(audit_arena::slot_layout().used[font], 32);
    })
    .join()
    .expect("fresh-thread arena staging test panicked");
}

#[test]
fn input_staging_accepts_exact_64_mib_cap_and_rejects_one_byte_more() {
    std::thread::spawn(|| {
        let cap = audit_arena::ARENA_MAX_BYTES;
        assert_eq!(cap, 64 * 1024 * 1024);
        assert_eq!(core_embed::MAX_INPUT_CAPACITY, cap as u32);
        assert!(fs_input_ensure_capacity(cap as u32 + 1).is_null());
        assert_eq!(audit_arena::slot_layout().total_bytes, 0);
        assert_eq!(fs_input_capacity(), 0);
        assert_eq!(fs_input_ptr(), audit_arena::ptr(audit_arena::FONT_SLOT));

        let ptr = fs_input_ensure_capacity(cap as u32);
        assert!(!ptr.is_null());
        assert_eq!(ptr, fs_input_ptr());
        assert_eq!(ptr as usize % audit_arena::SLOT_ALIGN, 0);
        let font = audit_arena::FONT_SLOT.index();
        let layout = audit_arena::slot_layout();
        assert_eq!(layout.capacities[font], cap);
        assert_eq!(layout.used[font], cap);
        assert_eq!(layout.total_bytes, cap);
        assert_eq!(fs_input_capacity() as usize, cap);
        unsafe {
            *ptr = 0x5a;
            *ptr.add(cap - 1) = 0xa5;
            assert_eq!(*ptr, 0x5a);
            assert_eq!(*ptr.add(cap - 1), 0xa5);
        }

        // One byte above the cap fails closed without touching the layout.
        assert!(fs_input_ensure_capacity(cap as u32 + 1).is_null());
        assert_eq!(fs_input_ptr(), ptr);
        assert_eq!(audit_arena::slot_layout(), layout);
        assert_eq!(fs_input_capacity() as usize, cap);
        // No other namespace slot can grow once the arena is at the cap.
        assert_eq!(
            audit_arena::stage_ensure(audit_arena::STYLE_SLOT, 1).unwrap_err(),
            audit_arena::ArenaError::OutOfMemory
        );
        assert_eq!(audit_arena::slot_layout(), layout);
    })
    .join()
    .expect("fresh-thread cap test panicked");
}
