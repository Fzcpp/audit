//! M213 rework (P1-1) regressions: a size-only reuse of the borrowed face
//! must update the recorded source stamp so later arena relocation or a
//! stale-window restage escape rebuilds the face at the active size, not the
//! size of the original parse.
//!
//! Every test runs inside a freshly spawned thread so the thread-local arena
//! and `ENGINE` singletons start pristine regardless of test ordering.

use audit_arena::{FONT_SLOT, STYLE_SLOT};
use audit_font_shaper::{fixture, Engine};

fn run_isolated(f: impl FnOnce() + Send + 'static) {
    std::thread::spawn(f)
        .join()
        .expect("thread-local arena test panicked");
}

fn stage_bytes(engine: &mut Engine, bytes: &[u8]) -> *mut u8 {
    let ptr = engine.ensure_input_capacity(bytes.len() as u32);
    assert!(!ptr.is_null(), "staging must return a non-null Font slot base");
    if !bytes.is_empty() {
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
        }
    }
    ptr
}

fn code_point_bytes(cps: &[u32]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(cps.len() * 4);
    for cp in cps {
        bytes.extend_from_slice(&cp.to_le_bytes());
    }
    bytes
}

#[test]
fn engine_size_reuse_then_cross_slot_relocation_keeps_new_size() {
    run_isolated(|| {
        let ttf = fixture::build_minimal_ttf_with_outlines();
        let mut engine = Engine::new();
        let staged = stage_bytes(&mut engine, &ttf);
        let hash = {
            assert_eq!(engine.parse_face(0, 16.0), 0);
            assert!((engine.advance_of(65) - 9.6).abs() < 1e-4);
            engine.font_hash()
        };

        // Size-only reparse reuses the borrowed face at the new size (P1-1).
        assert_eq!(engine.parse_face(0, 32.0), 0);
        assert!((engine.advance_of(65) - 19.2).abs() < 1e-4);
        assert!((engine.ascender_px() - 25.6).abs() < 1e-4);
        assert_eq!(engine.source_ptr(), staged as *const u8);
        assert!(!engine.has_owned_backing());
        assert_eq!(
            engine.metrics_snapshot().expect("snapshot").font_size_px,
            32.0
        );

        // Cross-slot arena growth relocates the storage: the rebuilt borrowed face
        // must come back at 32px (not the stale 16px stamp size).
        audit_arena::stage_ensure(STYLE_SLOT, 1024).unwrap();
        let moved = audit_arena::ptr(FONT_SLOT) as *const u8;
        assert_ne!(moved, staged as *const u8);
        assert_eq!(engine.source_ptr(), moved);
        assert!(!engine.has_owned_backing());
        assert_eq!(engine.font_hash(), hash);
        assert_eq!(engine.units_per_em(), 1000);
        assert!((engine.advance_of(65) - 19.2).abs() < 1e-4);
        assert!((engine.advance_of(86) - 19.84).abs() < 1e-4);
        assert!((engine.kern_of(65, 86) - -1.6).abs() < 1e-4);
        assert!((engine.ascender_px() - 25.6).abs() < 1e-4);
        assert!((engine.descender_px() - -6.4).abs() < 1e-4);
        assert!((engine.line_height_px() - 32.0).abs() < 1e-4);
        let snap = engine.metrics_snapshot().expect("snapshot after relocation");
        assert_eq!(snap.font_size_px, 32.0);
        assert_eq!(snap.ascender_px.to_bits(), 25.6f32.to_bits());

        // A second relocation keeps the active size too.
        audit_arena::stage_ensure(STYLE_SLOT, 4096).unwrap();
        assert!((engine.advance_of(65) - 19.2).abs() < 1e-4);
        assert!((engine.ascender_px() - 25.6).abs() < 1e-4);

        // Switching back to 16px reuses in place and survives another relocation.
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert!((engine.advance_of(65) - 9.6).abs() < 1e-4);
        audit_arena::stage_ensure(STYLE_SLOT, 8192).unwrap();
        assert!((engine.advance_of(65) - 9.6).abs() < 1e-4);
        assert!((engine.ascender_px() - 12.8).abs() < 1e-4);
        assert_eq!(
            engine.metrics_snapshot().expect("snapshot").font_size_px,
            16.0
        );
    });
}

#[test]
fn ffi_exports_size_reuse_survives_cross_slot_relocation() {
    run_isolated(|| {
        let ttf = fixture::build_minimal_ttf_with_outlines();
        let ptr = audit_font_shaper::fs_input_ensure_capacity(ttf.len() as u32);
        assert!(!ptr.is_null());
        unsafe {
            std::ptr::copy_nonoverlapping(ttf.as_ptr(), ptr, ttf.len());
        }
        assert_eq!(audit_font_shaper::fs_parse_face(0, 16.0), 0);
        let hash = audit_font_shaper::fs_font_hash();
        assert!((audit_font_shaper::fs_advance_of(65) - 9.6).abs() < 1e-4);

        // 16 -> 32 size reuse on the borrowed face.
        assert_eq!(audit_font_shaper::fs_parse_face(0, 32.0), 0);
        assert!((audit_font_shaper::fs_advance_of(65) - 19.2).abs() < 1e-4);
        assert!((audit_font_shaper::fs_ascender_px() - 25.6).abs() < 1e-4);

        // Relocate the shared arena via the Style slot: every fs_* query must stay
        // at 32px (P1-1 regression: used to revert to the stale 16px stamp size).
        audit_arena::stage_ensure(STYLE_SLOT, 1024).unwrap();
        assert_ne!(audit_arena::ptr(FONT_SLOT) as *const u8, ptr as *const u8);
        assert_eq!(audit_font_shaper::fs_font_hash(), hash);
        assert_eq!(audit_font_shaper::fs_units_per_em(), 1000);
        assert!((audit_font_shaper::fs_advance_of(65) - 19.2).abs() < 1e-4);
        assert!((audit_font_shaper::fs_advance_of(86) - 19.84).abs() < 1e-4);
        assert!((audit_font_shaper::fs_kern_of(65, 86) - -1.6).abs() < 1e-4);
        assert!((audit_font_shaper::fs_ascender_px() - 25.6).abs() < 1e-4);
        assert!((audit_font_shaper::fs_descender_px() - -6.4).abs() < 1e-4);
        assert!((audit_font_shaper::fs_line_height_px() - 32.0).abs() < 1e-4);
        assert_eq!(audit_font_shaper::fs_glyph_bbox(65), 0);

        // Switching back to 16px then relocating again keeps 16px.
        assert_eq!(audit_font_shaper::fs_parse_face(0, 16.0), 0);
        assert!((audit_font_shaper::fs_advance_of(65) - 9.6).abs() < 1e-4);
        audit_arena::stage_ensure(STYLE_SLOT, 4096).unwrap();
        assert!((audit_font_shaper::fs_advance_of(65) - 9.6).abs() < 1e-4);
        assert!((audit_font_shaper::fs_ascender_px() - 12.8).abs() < 1e-4);
        assert_eq!(audit_font_shaper::fs_font_hash(), hash);
    });
}

#[test]
fn engine_size_reuse_relocation_then_restage_escape_keeps_new_size() {
    run_isolated(|| {
        // Case A: 16 -> 32 reuse, cross-slot relocation, then code-point restage
        // (escape from an intact borrowed window via into_owned).
        let gsub = fixture::build_minimal_ttf_with_gsub();
        let mut engine = Engine::new();
        stage_bytes(&mut engine, &gsub);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(engine.parse_face(0, 32.0), 0);
        assert!((engine.advance_of(65) - 19.2).abs() < 1e-4);
        audit_arena::stage_ensure(STYLE_SLOT, 1024).unwrap();
        assert!((engine.advance_of(65) - 19.2).abs() < 1e-4);
        assert!(!engine.has_owned_backing());

        let cps = [65u32, 86, 0x4E00];
        let cp_bytes = code_point_bytes(&cps);
        let cp_ptr = stage_bytes(&mut engine, &cp_bytes);
        assert_eq!(cp_ptr, audit_arena::ptr(FONT_SLOT));
        assert!(engine.has_owned_backing(), "restage must escape the borrow");
        assert!((engine.advance_of(65) - 19.2).abs() < 1e-4);
        assert!((engine.ascender_px() - 25.6).abs() < 1e-4);
        assert_eq!(
            engine.metrics_snapshot().expect("snapshot").font_size_px,
            32.0
        );
        assert_eq!(engine.fill_advances(3), 3);
        let out = engine.output_ptr();
        let values = unsafe { [*out, *out.add(1), *out.add(2)] };
        assert!((values[0] - 19.2).abs() < 1e-4);
        assert!((values[1] - 19.84).abs() < 1e-4);
        assert!((values[2] - 32.0).abs() < 1e-4);
        assert_eq!(engine.check_shaping(2), 41);
        // Relocating again after the escape keeps the 32px owned metrics.
        audit_arena::stage_ensure(STYLE_SLOT, 4096).unwrap();
        assert!((engine.advance_of(65) - 19.2).abs() < 1e-4);
        assert!((engine.ascender_px() - 25.6).abs() < 1e-4);

        // Case B: 16 -> 32 reuse, stale-window restage escape (SlotCursorChanged
        // branch of materialize_borrowed_source), then code points.
        let mut staged_font = fixture::build_minimal_ttf_with_gsub();
        let font_len = staged_font.len();
        staged_font.resize(font_len + 64, 0);
        let mut engine = Engine::new();
        let staged = stage_bytes(&mut engine, &staged_font);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(engine.parse_face(0, 32.0), 0);
        assert!((engine.advance_of(65) - 19.2).abs() < 1e-4);
        assert_eq!(engine.source_ptr(), staged as *const u8);
        // Cursor moves without relocation (same base / epoch / bytes).
        audit_arena::stage_ensure(FONT_SLOT, font_len + 65).unwrap();
        stage_bytes(&mut engine, &cp_bytes);
        assert!(engine.has_owned_backing());
        assert!((engine.advance_of(65) - 19.2).abs() < 1e-4);
        assert!((engine.ascender_px() - 25.6).abs() < 1e-4);
        assert_eq!(
            engine.metrics_snapshot().expect("snapshot").font_size_px,
            32.0
        );
        assert_eq!(engine.fill_advances(2), 2);
        let out = engine.output_ptr();
        let values = unsafe { [*out, *out.add(1)] };
        assert!((values[0] - 19.2).abs() < 1e-4);
        assert!((values[1] - 19.84).abs() < 1e-4);
        assert_eq!(engine.check_shaping(2), 41);
    });
}
