#![cfg(feature = "atlas-plan")]
//! M395 RES-1: `atlas-plan` wasm ABI integration tests.
//!
//! Exercises the additive `fs_atlas_plan` / `fs_atlas_plan_output_ptr` /
//! `fs_atlas_plan_output_len` exports through the shared `audit-arena` Font
//! slot staging protocol: request pairs are staged via
//! `fs_input_ensure_capacity(glyph_count * 8)` + `fs_input_ptr()`, the plan is
//! returned as `u32` words, and every failure path is fail-closed (negative
//! return code, output buffer cleared, shelf/staging untouched).
//!
//! Every test runs inside a freshly spawned thread so the thread-local arena
//! and output buffer start pristine regardless of test ordering.

use audit_font_shaper::atlas_plan::{
    encode_plan_words, fs_atlas_plan, fs_atlas_plan_output_len, fs_atlas_plan_output_ptr,
    plan_atlas, AtlasPlanParams, ATLAS_PLAN_ERR_INPUT_UNAVAILABLE, ATLAS_PLAN_ERR_INVALID_PARAMS,
    ATLAS_PLAN_ERR_TOO_MANY_GLYPHS, ATLAS_PLAN_GLYPH_WORDS, ATLAS_PLAN_MAX_GLYPHS, ATLAS_PLAN_OK,
    ATLAS_PLAN_OUTPUT_HEADER_WORDS, ATLAS_PLAN_PAGE_WORDS,
};
use audit_font_shaper::{
    fixture, fs_advance_of, fs_input_ensure_capacity, fs_input_ptr, fs_kern_of, fs_parse_face,
};

fn run_isolated(f: impl FnOnce() + Send + 'static) {
    std::thread::spawn(f)
        .join()
        .expect("thread-local atlas-plan test panicked");
}

fn stage_sizes(sizes: &[(u32, u32)]) {
    if sizes.is_empty() {
        return;
    }
    let bytes = (sizes.len() * 8) as u32;
    let ptr = fs_input_ensure_capacity(bytes);
    assert!(!ptr.is_null(), "staging must return a non-null Font slot base");
    assert_eq!(ptr, fs_input_ptr(), "ensure and input_ptr agree on the slot base");
    let mut buf = Vec::with_capacity(sizes.len() * 8);
    for &(width, height) in sizes {
        buf.extend_from_slice(&width.to_le_bytes());
        buf.extend_from_slice(&height.to_le_bytes());
    }
    // SAFETY: `ensure_input_capacity` staged exactly `bytes` in the Font slot
    // and returned its 64-byte-aligned base pointer.
    unsafe {
        std::ptr::copy_nonoverlapping(buf.as_ptr(), ptr, buf.len());
    }
}

fn read_output() -> Vec<u32> {
    let len = fs_atlas_plan_output_len() as usize;
    if len == 0 {
        return Vec::new();
    }
    let ptr = fs_atlas_plan_output_ptr();
    assert!(!ptr.is_null(), "non-empty output buffer must have a non-null pointer");
    // SAFETY: the output buffer is crate-owned and stays valid until the next
    // `fs_atlas_plan` call; the slice is copied immediately.
    unsafe { std::slice::from_raw_parts(ptr, len).to_vec() }
}

#[test]
fn abi_plan_matches_pure_plan_and_output_layout() {
    run_isolated(|| {
        let sizes = [(10u32, 10u32), (10, 10), (10, 10), (30, 20), (30, 10), (1, 1)];
        stage_sizes(&sizes);
        let status = fs_atlas_plan(32, 32, 1, 1, 2, sizes.len() as u32);
        assert_eq!(status, ATLAS_PLAN_OK);
        let words = read_output();
        let expected = encode_plan_words(
            &plan_atlas(
                &AtlasPlanParams {
                    page_width: 32,
                    page_height: 32,
                    padding: 1,
                    gap: 1,
                    max_pages: 2,
                },
                &sizes,
            )
            .expect("valid plan"),
        )
        .expect("encode");
        assert_eq!(words, expected);
        assert_eq!(
            words.len(),
            ATLAS_PLAN_OUTPUT_HEADER_WORDS
                + sizes.len() * ATLAS_PLAN_GLYPH_WORDS
                + 2 * ATLAS_PLAN_PAGE_WORDS
        );
        assert_eq!(&words[..3], &[2, 5, 1], "page_count, placed_count, failed_count");
        // Glyph 4 (30x10) hit max-pages after page 1 and page 0 both wrapped.
        assert_eq!(&words[3 + 4 * ATLAS_PLAN_GLYPH_WORDS..3 + 5 * ATLAS_PLAN_GLYPH_WORDS], &[0, 0, 0, 2]);
        // Glyph 5 (1x1) wrapped onto page 1 at (1, 22).
        assert_eq!(&words[3 + 5 * ATLAS_PLAN_GLYPH_WORDS..3 + 6 * ATLAS_PLAN_GLYPH_WORDS], &[1, 1, 22, 0]);
    });
}

#[test]
fn abi_zero_glyph_count_plans_empty_without_staging() {
    run_isolated(|| {
        let status = fs_atlas_plan(16, 16, 1, 1, 1, 0);
        assert_eq!(status, ATLAS_PLAN_OK);
        assert_eq!(read_output(), vec![0, 0, 0]);
    });
}

#[test]
fn abi_fail_closed_codes_clear_previous_output() {
    run_isolated(|| {
        stage_sizes(&[(4, 4)]);
        assert_eq!(fs_atlas_plan(16, 16, 1, 1, 1, 1), ATLAS_PLAN_OK);
        assert_eq!(read_output(), vec![1, 1, 0, 0, 1, 1, 0, 6, 1, 4]);

        // -1: invalid params (zero page width) clears the output buffer.
        assert_eq!(fs_atlas_plan(0, 16, 1, 1, 1, 1), ATLAS_PLAN_ERR_INVALID_PARAMS);
        assert_eq!(fs_atlas_plan_output_len(), 0);
        assert!(read_output().is_empty());

        // -1: cursor range not representable as u32.
        assert_eq!(
            fs_atlas_plan(0x7fff_ffff, 16, 0x7fff_ffff, 0x7fff_ffff, 1, 0),
            ATLAS_PLAN_ERR_INVALID_PARAMS
        );
        assert_eq!(fs_atlas_plan_output_len(), 0);

        // -2: glyph count above the safety cap (checked before staging).
        assert_eq!(
            fs_atlas_plan(16, 16, 1, 1, 1, (ATLAS_PLAN_MAX_GLYPHS + 1) as u32),
            ATLAS_PLAN_ERR_TOO_MANY_GLYPHS
        );
        assert_eq!(fs_atlas_plan_output_len(), 0);

        // -3: staged input window too short for the requested glyph count.
        stage_sizes(&[(4, 4)]);
        assert_eq!(fs_atlas_plan(16, 16, 1, 1, 1, 2), ATLAS_PLAN_ERR_INPUT_UNAVAILABLE);
        assert_eq!(fs_atlas_plan_output_len(), 0);
    });
}

#[test]
fn abi_unstaged_input_fails_closed() {
    run_isolated(|| {
        assert_eq!(fs_atlas_plan(16, 16, 1, 1, 1, 1), ATLAS_PLAN_ERR_INPUT_UNAVAILABLE);
        assert_eq!(fs_atlas_plan_output_len(), 0);
    });
}

#[test]
fn abi_reads_only_requested_prefix_and_overwrites_output_per_call() {
    run_isolated(|| {
        // Stage 4 pairs' worth of bytes but request only the first pair.
        stage_sizes(&[(6, 5), (100, 100), (100, 100), (100, 100)]);
        assert_eq!(fs_atlas_plan(32, 32, 2, 2, 1, 1), ATLAS_PLAN_OK);
        let first = read_output();
        assert_eq!(first, vec![1, 1, 0, 0, 2, 2, 0, 10, 2, 5]);

        // Re-running with the same staged bytes is deterministic and replaces
        // (not appends to) the previous output words.
        assert_eq!(fs_atlas_plan(32, 32, 2, 2, 1, 1), ATLAS_PLAN_OK);
        assert_eq!(read_output(), first);
    });
}

#[test]
fn atlas_plan_staging_keeps_resident_face_answers_after_restage() {
    run_isolated(|| {
        let ttf = fixture::build_minimal_ttf();
        let ptr = fs_input_ensure_capacity(ttf.len() as u32);
        assert!(!ptr.is_null());
        // SAFETY: `fs_input_ensure_capacity` staged exactly `ttf.len()` bytes
        // in the shared Font slot.
        unsafe {
            std::ptr::copy_nonoverlapping(ttf.as_ptr(), ptr, ttf.len());
        }
        assert_eq!(fs_parse_face(0, 16.0), 0);
        let advance_before = fs_advance_of(65);
        let kern_before = fs_kern_of(65, 86);
        assert!(advance_before > 0.0);

        // Staging the atlas request reuses the same Font slot: the borrowed
        // face escapes to an owned backing (copy-on-restage) instead of being
        // dropped or corrupted by the atlas request bytes.
        stage_sizes(&[(4, 4), (5, 5)]);
        assert_eq!(fs_atlas_plan(16, 16, 1, 1, 1, 2), ATLAS_PLAN_OK);
        assert_eq!(fs_advance_of(65), advance_before);
        assert_eq!(fs_kern_of(65, 86), kern_before);
    });
}
