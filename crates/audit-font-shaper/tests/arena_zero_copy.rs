//! M213: font kernel zero-copy arena input tests.
//!
//! `FaceMetrics::parse` borrows its input slice directly (no owned copy of the
//! font blob); `Engine` parses the shared `audit-arena` Font slot in place and
//! validates the borrowed window fail-closed (null / misaligned / oversized /
//! out-of-slot / truncated / stale relocation). Cross-slot arena growth
//! relocates the storage: the borrowed face is hash-verified and rebuilt on the
//! new slot base (still zero-copy); restaging the slot escapes the resident
//! face to an owned backing so `fs_*` behavior stays byte-identical.
//!
//! Every test runs inside a freshly spawned thread so the thread-local arena
//! and `ENGINE` singletons start pristine regardless of test ordering.

use audit_arena::{FONT_SLOT, STYLE_SLOT, SLOT_ALIGN};
use audit_font_shaper::core_embed::FaceMetrics;
use audit_font_shaper::{
    fixture, validate_font_slot_span, ArenaInputError, Engine, ShaperError, MAX_INPUT_CAPACITY,
};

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
fn face_metrics_parse_borrows_source_slice_without_copy() {
    run_isolated(|| {
        let ttf = fixture::build_minimal_ttf_with_outlines();
        let borrowed = FaceMetrics::parse(&ttf, 0, 16.0).expect("fixture must parse");
        assert_eq!(
            borrowed.source_ptr(),
            ttf.as_ptr(),
            "FaceMetrics::parse must borrow the caller slice (zero-copy)"
        );
        assert_eq!(borrowed.source_len(), ttf.len());
        assert!(!borrowed.has_owned_backing());

        let adv_bits = borrowed.advance_of(65).to_bits();
        let kern_bits = borrowed.kern_of(65, 86).to_bits();
        let bbox = borrowed.glyph_bbox(65);

        // Moving the borrow into an owned backing store keeps answers bit-identical.
        let owned = borrowed
            .into_owned()
            .expect("owned rebase of a parsed fixture must succeed");
        assert!(owned.has_owned_backing());
        assert_ne!(owned.source_ptr(), ttf.as_ptr());
        assert_eq!(owned.source_len(), ttf.len());
        assert_eq!(owned.units_per_em(), 1000);
        assert_eq!(owned.font_hash(), audit_font_shaper::fnv1a_32(&ttf));
        assert_eq!(owned.advance_of(65).to_bits(), adv_bits);
        assert_eq!(owned.kern_of(65, 86).to_bits(), kern_bits);
        assert_eq!(owned.glyph_bbox(65), bbox);
        assert_eq!(bbox, Ok([-20.0, -10.0, 580.0, 720.0]));

        // A fresh owned parse built from boxed bytes agrees bit-for-bit as well.
        let boxed: Box<[u8]> = ttf.clone().into_boxed_slice();
        let fresh = FaceMetrics::parse(&boxed, 0, 16.0).unwrap();
        assert_eq!(fresh.source_ptr(), boxed.as_ptr());
        assert_eq!(fresh.advance_of(65).to_bits(), adv_bits);
    });
}

#[test]
fn engine_parse_face_borrows_arena_font_slot_zero_copy() {
    run_isolated(|| {
        let ttf = fixture::build_minimal_ttf_with_outlines();
        let mut engine = Engine::new();
        let staged = stage_bytes(&mut engine, &ttf);
        assert_eq!(staged as *const u8, audit_arena::ptr(FONT_SLOT));
        assert_eq!(engine.input_ptr(), staged);

        assert_eq!(engine.parse_face(0, 16.0), 0);
        {
            let m = engine.metrics().expect("metrics after parse");
            assert_eq!(
                m.source_ptr(),
                staged as *const u8,
                "Engine must parse the Font slot in place (no owned font copy)"
            );
            assert!(!m.has_owned_backing());
            assert_eq!(m.source_len(), ttf.len());
            assert_eq!(m.font_hash(), audit_font_shaper::fnv1a_32(&ttf));
            assert!((m.advance_of(65) - 9.6).abs() < 1e-4);
        }

        // Re-parsing the same staged bytes at a new size reuses the borrowed face.
        assert_eq!(engine.parse_face(0, 32.0), 0);
        let m = engine.metrics().expect("metrics after size reuse");
        assert_eq!(m.source_ptr(), staged as *const u8);
        assert!(!m.has_owned_backing());
        assert!((m.advance_of(65) - 19.2).abs() < 1e-4);
        assert_eq!(engine.glyph_bbox(65), 0);
    });
}

#[test]
fn engine_restage_escapes_to_owned_and_preserves_fs_behavior() {
    run_isolated(|| {
        let gsub = fixture::build_minimal_ttf_with_gsub();
        let mut engine = Engine::new();
        let staged = stage_bytes(&mut engine, &gsub);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(
            engine.metrics().expect("metrics").source_ptr(),
            staged as *const u8
        );

        // Code points are staged in the same Font slot (M180 contract): before the
        // slot is reused the borrowed face escapes to an owned backing store.
        let cps = [65u32, 86, 0x4E00];
        let cp_bytes = code_point_bytes(&cps);
        let cp_ptr = stage_bytes(&mut engine, &cp_bytes);
        assert_eq!(cp_ptr, staged, "staging stays at the Font slot base");
        assert_eq!(
            audit_arena::slot_layout().used[FONT_SLOT.index()],
            cp_bytes.len()
        );
        {
            let m = engine.metrics().expect("escaped metrics");
            assert!(m.has_owned_backing(), "restage must escape the borrow");
            assert_ne!(m.source_ptr(), staged as *const u8);
            assert_eq!(m.source_len(), gsub.len());
            assert!((m.advance_of(65) - 9.6).abs() < 1e-4);
            assert_eq!(m.units_per_em(), 1000);
        }

        // fill_advances / check_shaping keep reading the restaged code points and
        // the escaped metrics (behavior byte-identical to the pre-M213 owned copy).
        assert_eq!(engine.fill_advances(3), 3);
        let out = engine.output_ptr();
        let values = unsafe { [*out, *out.add(1), *out.add(2)] };
        assert!((values[0] - 9.6).abs() < 1e-4);
        assert!((values[1] - 9.92).abs() < 1e-4);
        assert!((values[2] - 16.0).abs() < 1e-4);
        assert_eq!(engine.check_shaping(2), 41);

        // Restaging the font bytes reuses the owned metrics (bit-identical).
        stage_bytes(&mut engine, &gsub);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        let m = engine.metrics().expect("reused metrics");
        assert!(m.has_owned_backing());
        assert_eq!(m.font_hash(), audit_font_shaper::fnv1a_32(&gsub));
        assert!((m.advance_of(86) - 9.92).abs() < 1e-4);
    });
}

#[test]
fn engine_cross_slot_relocation_rebuilds_borrowed_face_zero_copy() {
    run_isolated(|| {
        let ttf = fixture::build_minimal_ttf_with_outlines();
        let mut engine = Engine::new();
        let staged = stage_bytes(&mut engine, &ttf);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        let hash = engine.metrics().expect("metrics").font_hash();
        assert_eq!(
            engine.metrics().expect("metrics").source_ptr(),
            staged as *const u8
        );

        // Growing the Style slot reallocates the shared arena storage: the Font
        // cursor bytes are copied to the new slot base and relocation_epoch bumps.
        audit_arena::stage_ensure(STYLE_SLOT, 1024).unwrap();
        let moved = audit_arena::ptr(FONT_SLOT) as *const u8;
        assert_ne!(moved, staged as *const u8);
        assert_eq!(
            audit_arena::slot_layout().used[FONT_SLOT.index()],
            ttf.len()
        );

        // The borrowed face is hash-verified and rebuilt on the relocated slice.
        let m = engine.metrics().expect("rebuilt metrics");
        assert_eq!(m.source_ptr(), moved, "rebuilt on the relocated slot base");
        assert!(!m.has_owned_backing(), "relocation keeps the borrow zero-copy");
        assert_eq!(m.font_hash(), hash);
        assert_eq!(m.units_per_em(), 1000);
        assert!((m.advance_of(65) - 9.6).abs() < 1e-4);
        assert_eq!(m.glyph_bbox(65), Ok([-20.0, -10.0, 580.0, 720.0]));

        // A second relocation (further Style growth) keeps working the same way.
        audit_arena::stage_ensure(STYLE_SLOT, 4096).unwrap();
        let moved_again = audit_arena::ptr(FONT_SLOT) as *const u8;
        let m = engine.metrics().expect("rebuilt metrics after second relocation");
        assert_eq!(m.source_ptr(), moved_again);
        assert!(!m.has_owned_backing());
        assert_eq!(m.font_hash(), hash);
        assert_eq!(engine.glyph_bbox(65), 0);
    });
}

#[test]
fn ffi_exports_validate_and_rebuild_across_relocation() {
    run_isolated(|| {
        let ttf = fixture::build_minimal_ttf_with_outlines();
        let ptr = audit_font_shaper::fs_input_ensure_capacity(ttf.len() as u32);
        assert!(!ptr.is_null());
        unsafe {
            std::ptr::copy_nonoverlapping(ttf.as_ptr(), ptr, ttf.len());
        }
        assert_eq!(audit_font_shaper::fs_parse_face(0, 16.0), 0);
        let hash = audit_font_shaper::fs_font_hash();
        assert_eq!(hash, audit_font_shaper::fnv1a_32(&ttf));
        assert_eq!(audit_font_shaper::fs_units_per_em(), 1000);
        assert!((audit_font_shaper::fs_advance_of(65) - 9.6).abs() < 1e-4);
        assert!((audit_font_shaper::fs_kern_of(65, 86) - -0.8).abs() < 1e-4);
        assert_eq!(audit_font_shaper::fs_glyph_bbox(65), 0);

        // Cross-slot relocation between calls: the exports rebuild the borrowed
        // face on the new Font slot base and keep answering identically.
        audit_arena::stage_ensure(STYLE_SLOT, 2048).unwrap();
        assert_ne!(
            audit_arena::ptr(FONT_SLOT) as *const u8,
            ptr as *const u8,
            "arena must have relocated"
        );
        assert_eq!(audit_font_shaper::fs_units_per_em(), 1000);
        assert_eq!(audit_font_shaper::fs_font_hash(), hash);
        assert!((audit_font_shaper::fs_ascender_px() - 12.8).abs() < 1e-4);
        assert!((audit_font_shaper::fs_descender_px() - -3.2).abs() < 1e-4);
        assert!((audit_font_shaper::fs_line_height_px() - 16.0).abs() < 1e-4);
        assert!((audit_font_shaper::fs_advance_of(65) - 9.6).abs() < 1e-4);
        assert!((audit_font_shaper::fs_kern_of(65, 86) - -0.8).abs() < 1e-4);
        assert_eq!(audit_font_shaper::fs_glyph_bbox(65), 0);

        // FFI restage of code points escapes the borrow and stays queryable.
        let cp_bytes = code_point_bytes(&[65, 86, 0x4E00]);
        let cp_ptr = audit_font_shaper::fs_input_ensure_capacity(cp_bytes.len() as u32);
        assert!(!cp_ptr.is_null());
        unsafe {
            std::ptr::copy_nonoverlapping(cp_bytes.as_ptr(), cp_ptr, cp_bytes.len());
        }
        assert_eq!(audit_font_shaper::fs_fill_advances(3), 3);
        let out = audit_font_shaper::fs_output_ptr();
        let values = unsafe { [*out, *out.add(1), *out.add(2)] };
        assert!((values[0] - 9.6).abs() < 1e-4);
        assert!((values[1] - 9.92).abs() < 1e-4);
        assert!((values[2] - 16.0).abs() < 1e-4);
        assert_eq!(audit_font_shaper::fs_font_hash(), hash);
        assert_eq!(audit_font_shaper::fs_units_per_em(), 1000);
    });
}

#[test]
fn engine_truncated_slot_fails_closed_and_recovers() {
    run_isolated(|| {
        let ttf = fixture::build_minimal_ttf_with_outlines();
        let mut engine = Engine::new();
        stage_bytes(&mut engine, &ttf);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert!((engine.metrics().expect("metrics").advance_of(65) - 9.6).abs() < 1e-4);

        // External restage truncates the Font slot cursor below the borrowed source.
        audit_arena::stage_ensure(FONT_SLOT, ttf.len() - 1).unwrap();
        assert!(engine.metrics().is_none());
        assert_eq!(engine.fill_advances(1), 0);
        assert_eq!(engine.glyph_bbox(65), 1);
        assert_eq!(engine.check_shaping(1), 43);

        // A clean restage + parse recovers without stale state.
        stage_bytes(&mut engine, &ttf);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert!((engine.metrics().expect("metrics").advance_of(65) - 9.6).abs() < 1e-4);
        assert_eq!(engine.glyph_bbox(65), 0);
    });
}

#[test]
fn engine_in_place_tamper_survives_until_parse_and_relocation_detects_it() {
    run_isolated(|| {
        let ttf = fixture::build_minimal_ttf();
        let mut engine = Engine::new();
        let staged = stage_bytes(&mut engine, &ttf);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        let hash = engine.metrics().expect("metrics").font_hash();

        // Corrupt the staged font bytes in place, then relocate the arena: the
        // hash check at the relocated base rejects the tampered source fail-closed.
        unsafe {
            *staged = 0xFF;
        }
        audit_arena::stage_ensure(STYLE_SLOT, 64).unwrap();
        assert!(engine.metrics().is_none());
        assert_eq!(engine.fill_advances(1), 0);
        assert_eq!(engine.glyph_bbox(65), 1);
        assert_eq!(engine.check_shaping(1), 43);

        // Re-staging the clean font recovers with the original hash.
        stage_bytes(&mut engine, &ttf);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(engine.metrics().expect("metrics").font_hash(), hash);
    });
}

#[test]
fn engine_in_place_mutation_detected_by_parse_face_hash_guard() {
    run_isolated(|| {
        let ttf = fixture::build_minimal_ttf();
        let mut engine = Engine::new();
        let staged = stage_bytes(&mut engine, &ttf);
        assert_eq!(engine.parse_face(0, 16.0), 0);

        // Mutating the staged bytes in place (same pointer/length/cursor) must not
        // let parse_face reuse the borrowed face for different content: the
        // recorded FNV hash mismatches, the face is replaced and the corrupt magic
        // is rejected with UnknownMagic (fail-closed, metrics cleared).
        unsafe {
            *staged ^= 0xFF;
        }
        assert_eq!(engine.parse_face(0, 16.0), ShaperError::UnknownMagic.code());
        assert!(engine.metrics().is_none());
        assert_eq!(engine.fill_advances(1), 0);
        assert_eq!(engine.glyph_bbox(65), 1);
        assert_eq!(engine.check_shaping(1), 43);
    });
}

#[test]
fn engine_over_cap_ensure_keeps_borrowed_face_and_arena_untouched() {
    run_isolated(|| {
        let ttf = fixture::build_minimal_ttf_with_outlines();
        let mut engine = Engine::new();
        let staged = stage_bytes(&mut engine, &ttf);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        let layout = audit_arena::slot_layout();
        let len = engine.input_len();

        for request in [MAX_INPUT_CAPACITY + 1, u32::MAX] {
            let refused = engine.ensure_input_capacity(request);
            assert!(refused.is_null(), "over-cap request must fail closed");
            assert_eq!(
                audit_arena::slot_layout(),
                layout,
                "refused request must not change the arena layout"
            );
            assert_eq!(engine.input_len(), len);
            let m = engine.metrics().expect("metrics must survive refused ensure");
            assert_eq!(
                m.source_ptr(),
                staged as *const u8,
                "refused ensure must not escape the zero-copy borrow"
            );
            assert!(!m.has_owned_backing());
            assert_eq!(m.units_per_em(), 1000);
        }
    });
}

#[test]
fn validate_font_slot_span_negative_matrix() {
    run_isolated(|| {
        let ttf = fixture::build_minimal_ttf();
        let ptr = audit_font_shaper::fs_input_ensure_capacity(ttf.len() as u32);
        assert!(!ptr.is_null());
        assert_eq!(ptr as usize % SLOT_ALIGN, 0);
        let cap = audit_arena::capacity(FONT_SLOT);
        assert!(cap > ttf.len(), "fixture must leave spare Font slot capacity");
        let used = audit_arena::slot_layout().used[FONT_SLOT.index()];
        assert_eq!(used, ttf.len());

        // Valid spans: exact staged prefix and zero length (pointer untouched).
        assert_eq!(validate_font_slot_span(ptr, ttf.len(), 1), Ok(0));
        assert_eq!(validate_font_slot_span(ptr, 0, 8), Ok(0));
        assert_eq!(validate_font_slot_span(std::ptr::null(), 0, 1), Ok(0));

        // Null pointer for a non-empty span.
        assert_eq!(
            validate_font_slot_span(std::ptr::null(), 4, 1),
            Err(ArenaInputError::NullPointer { len: 4 })
        );

        // Misaligned pointer for the requested alignment.
        let misaligned = unsafe { ptr.add(1) };
        assert_eq!(
            validate_font_slot_span(misaligned, 4, 8),
            Err(ArenaInputError::Misaligned {
                address: misaligned as usize,
                align: 8
            })
        );

        // Invalid alignment argument (0, non-power-of-two, > SLOT_ALIGN).
        for align in [0usize, 3, SLOT_ALIGN * 2] {
            assert_eq!(
                validate_font_slot_span(ptr, 4, align),
                Err(ArenaInputError::InvalidAlignment { align })
            );
        }

        // Oversized length above the 64 MiB arena cap.
        let over = MAX_INPUT_CAPACITY as usize + 1;
        assert_eq!(
            validate_font_slot_span(ptr, over, 1),
            Err(ArenaInputError::Oversized {
                len: over,
                limit: MAX_INPUT_CAPACITY as usize
            })
        );

        // Truncated: inside the slot capacity but past the staged cursor.
        assert_eq!(
            validate_font_slot_span(ptr, used + 1, 1),
            Err(ArenaInputError::Truncated {
                offset: 0,
                len: used + 1,
                used
            })
        );

        // Out-of-slot: span crossing the end of the Font slot window.
        let cross = unsafe { ptr.add(cap - 1) };
        assert_eq!(
            validate_font_slot_span(cross, 2, 1),
            Err(ArenaInputError::OutOfSlot {
                offset: cap - 1,
                len: 2,
                capacity: cap
            })
        );

        // Stale pointer: after the Style slot grows the arena relocates; the old
        // Font slot base no longer belongs to the Font slot window.
        audit_arena::stage_ensure(STYLE_SLOT, 128).unwrap();
        let font_base = audit_arena::ptr(FONT_SLOT) as usize;
        let font_cap = audit_arena::capacity(FONT_SLOT);
        assert_ne!(font_base, ptr as usize, "arena must have relocated");
        assert!(matches!(
            validate_font_slot_span(ptr, 4, 1),
            Err(ArenaInputError::OutOfSlot { .. })
        ));

        // Out-of-slot: a pointer into the adjacent Style slot is outside the
        // Font slot capacity window (slot membership).
        let style_ptr = audit_arena::ptr(STYLE_SLOT);
        assert_eq!(style_ptr as usize - font_base, font_cap);
        assert_eq!(
            validate_font_slot_span(style_ptr, 4, 1),
            Err(ArenaInputError::OutOfSlot {
                offset: font_cap,
                len: 4,
                capacity: font_cap
            })
        );
    });
}
