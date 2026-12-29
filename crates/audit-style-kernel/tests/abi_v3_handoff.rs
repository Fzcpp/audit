//! M245 / core ABI v3 slice S5-1: style kernel handoff producer.
//!
//! Covers `air_style_publish_segments` / `air_style_segment_id` under the
//! default-off `abi-v3` feature: segment registration (STYLE_ROWS kind 1,
//! STYLE_UST1 kind 2, align 4, owner generation), id semantics, invalidation
//! hooks (`register_rules` / `set_tree` / `resolve` / `session_free`),
//! generation staleness, table-full and partial-failure fail-closed
//! atomicity, empty-buffer null/0 publication, and the 31 + SegmentError code
//! mapping. Every test runs in a fresh thread so the thread-local handoff
//! registry and session table start clean.

#![cfg(feature = "abi-v3")]

use audit_arena::handoff::{self, SegmentError};
use audit_arena::ArenaSlot;
use audit_style_kernel::contract::{W_COLOR_G, W_COLOR_R};
use audit_style_kernel::core_embed;
use audit_style_kernel::{
    abi, KernelSession, STATUS_BAD_HANDLE, STATUS_HANDOFF_ERROR_BASE, STATUS_OK,
    STATUS_OUTPUT_GENERATION_OVERFLOW, STATUS_OUTPUT_NOT_RESOLVED, STATUS_TREE_NOT_SET,
};

const TAG_LIST: u8 = 1;
const TAG_COMPLEX: u8 = 2;
const TAG_COMPOUND: u8 = 3;
const TAG_CLASS: u8 = 7;

fn run_isolated(f: impl FnOnce() + Send + 'static) {
    std::thread::spawn(f)
        .join()
        .expect("style abi-v3 handoff test thread panicked");
}

fn push_apr1_str(out: &mut Vec<u8>, s: &str) {
    let units: Vec<u16> = s.encode_utf16().collect();
    out.extend_from_slice(&(units.len() as u32).to_le_bytes());
    for u in units {
        out.extend_from_slice(&u.to_le_bytes());
    }
}

fn push_spec(out: &mut Vec<u8>, spec: [u32; 3]) {
    for v in spec {
        out.extend_from_slice(&v.to_le_bytes());
    }
}

/// Minimal APR1 v1 table with one class rule `.class { color: value; }`.
fn apr1_color(class: &str, color_value: &str) -> Vec<u8> {
    let mut w = Vec::new();
    w.extend_from_slice(b"APR1");
    w.extend_from_slice(&1u32.to_le_bytes());
    w.extend_from_slice(&0u32.to_le_bytes());
    w.extend_from_slice(&1u32.to_le_bytes());
    w.push(TAG_LIST);
    push_spec(&mut w, [0, 1, 0]);
    push_apr1_str(&mut w, &format!(".{class}"));
    w.extend_from_slice(&1u32.to_le_bytes());
    w.push(TAG_COMPLEX);
    push_spec(&mut w, [0, 1, 0]);
    w.push(0);
    w.extend_from_slice(&1u32.to_le_bytes());
    w.push(TAG_COMPOUND);
    push_spec(&mut w, [0, 1, 0]);
    w.push(0);
    w.extend_from_slice(&1u32.to_le_bytes());
    w.push(TAG_CLASS);
    push_spec(&mut w, [0, 1, 0]);
    push_apr1_str(&mut w, class);
    w.extend_from_slice(&0u32.to_le_bytes());
    w.extend_from_slice(&1u32.to_le_bytes());
    push_apr1_str(&mut w, "color");
    push_apr1_str(&mut w, color_value);
    w.push(0);
    w.push(0);
    push_spec(&mut w, [0, 1, 0]);
    w.extend_from_slice(&0.0f64.to_le_bytes());
    w.push(0);
    w.push(0);
    w.push(0);
    w
}

fn push_tree_str(out: &mut Vec<u8>, s: &str) {
    let units: Vec<u16> = s.encode_utf16().collect();
    out.extend_from_slice(&(units.len() as u32).to_le_bytes());
    for u in units {
        out.extend_from_slice(&u.to_le_bytes());
    }
}

/// Minimal AST1 tree: document root with one element `DIV.class`.
fn ast1_tree(class: &str) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"AST1");
    out.extend_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&2u32.to_le_bytes());
    out.extend_from_slice(&1000.0f64.to_le_bytes());
    out.extend_from_slice(&800.0f64.to_le_bytes());
    out.extend_from_slice(&16.0f64.to_le_bytes());
    out.extend_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&(-1i32).to_le_bytes());
    out.push(2);
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    push_tree_str(&mut out, "#DOCUMENT");
    push_tree_str(&mut out, "");
    push_tree_str(&mut out, "");
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0i32.to_le_bytes());
    out.push(0);
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    push_tree_str(&mut out, "DIV");
    push_tree_str(&mut out, "");
    push_tree_str(&mut out, class);
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out
}

/// AST1 header with zero nodes (valid: empty records output).
fn empty_tree() -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"AST1");
    out.extend_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&1000.0f64.to_le_bytes());
    out.extend_from_slice(&800.0f64.to_le_bytes());
    out.extend_from_slice(&16.0f64.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out
}

fn red() -> Vec<u8> {
    apr1_color("card", "#ff0000")
}

fn green() -> Vec<u8> {
    apr1_color("card", "#00ff00")
}

fn resolved_session(rules: &[u8], tree: &[u8]) -> u32 {
    let h = core_embed::session_new();
    assert_ne!(h, 0);
    assert_eq!(core_embed::register_rules(h, rules), STATUS_OK);
    assert_eq!(core_embed::set_tree(h, tree), STATUS_OK);
    assert_eq!(core_embed::resolve(h), STATUS_OK);
    h
}

#[test]
fn publish_registers_live_segments_and_generation_bumps_on_resolve() {
    run_isolated(|| {
        let rules = red();
        let tree = ast1_tree("card");
        let h = resolved_session(&rules, &tree);

        // Nothing published yet.
        assert_eq!(core_embed::segment_id(h, 1), 0);
        assert_eq!(core_embed::segment_id(h, 2), 0);

        assert_eq!(core_embed::publish_segments(h), STATUS_OK);
        let rows_id = core_embed::segment_id(h, 1);
        let ust1_id = core_embed::segment_id(h, 2);
        assert_ne!(rows_id, 0);
        assert_ne!(ust1_id, 0);
        assert!(ust1_id > rows_id, "STYLE_ROWS is published before STYLE_UST1");

        // Unknown kinds and bad handles return 0.
        for kind in [0u32, 3, 4, 12, u32::MAX] {
            assert_eq!(core_embed::segment_id(h, kind), 0, "kind {kind}");
        }
        assert_eq!(core_embed::segment_id(0, 1), 0);
        assert_eq!(core_embed::segment_id(h + 7, 1), 0);

        let records = core_embed::records(h).expect("records");
        assert_eq!(records.len(), 2);
        let rows_len = (records.len() * 512) as u32;
        let side = core_embed::side_bytes(h).expect("side bytes");
        assert_eq!(side.len() % 4, 0);
        assert_eq!(core_embed::side_bytes_len(h), side.len() as u32);
        let side_len = side.len() as u32;

        let rows_desc = handoff::desc(rows_id).expect("rows desc");
        assert_eq!(rows_desc.kind, handoff::KIND_STYLE_ROWS);
        assert_eq!(rows_desc.slot, ArenaSlot::Style.index() as u32);
        assert_eq!(rows_desc.owner_handle, h);
        assert_eq!(rows_desc.owner_generation, 1);
        assert_eq!(rows_desc.align, 4);
        assert_eq!(rows_desc.len, rows_len);
        assert_eq!(rows_desc.ptr % 4, 0);

        let ust1_desc = handoff::desc(ust1_id).expect("ust1 desc");
        assert_eq!(ust1_desc.kind, handoff::KIND_STYLE_UST1);
        assert_eq!(ust1_desc.slot, ArenaSlot::Style.index() as u32);
        assert_eq!(ust1_desc.owner_handle, h);
        assert_eq!(ust1_desc.owner_generation, 1);
        assert_eq!(ust1_desc.align, 4);
        assert_eq!(ust1_desc.len, side_len);
        assert_eq!(ust1_desc.ptr % 4, 0);

        // Consumer validate/resolve round-trip: bytes, length and alignment.
        assert_eq!(
            handoff::validate(rows_id, handoff::KIND_STYLE_ROWS, rows_len, 4),
            Ok(())
        );
        assert_eq!(
            handoff::validate(ust1_id, handoff::KIND_STYLE_UST1, side_len, 4),
            Ok(())
        );
        let rows_bytes =
            handoff::resolve(rows_id, handoff::KIND_STYLE_ROWS, rows_len, 4).expect("rows bytes");
        let mut expected_rows = Vec::with_capacity(rows_len as usize);
        for row in &records {
            for word in row {
                expected_rows.extend_from_slice(&word.to_le_bytes());
            }
        }
        assert_eq!(rows_bytes, expected_rows.as_slice());
        let side_bytes =
            handoff::resolve(ust1_id, handoff::KIND_STYLE_UST1, side_len, 4).expect("side bytes");
        assert_eq!(side_bytes, side.as_slice());
        assert!(!handoff::ptr(rows_id).expect("rows ptr").is_null());
        assert!(!handoff::ptr(ust1_id).expect("ust1 ptr").is_null());
        assert_eq!(handoff::count(), 2);

        // Re-resolve invalidates at entry and bumps output_generation; prior
        // segments go stale and republishing mints fresh ids.
        assert_eq!(core_embed::resolve(h), STATUS_OK);
        assert_eq!(core_embed::segment_id(h, 1), 0);
        assert_eq!(core_embed::segment_id(h, 2), 0);
        assert_eq!(handoff::desc(rows_id), Err(SegmentError::StaleGeneration));
        assert_eq!(handoff::desc(ust1_id), Err(SegmentError::StaleGeneration));
        assert_eq!(handoff::count(), 0);
        assert_eq!(core_embed::publish_segments(h), STATUS_OK);
        let rows_id2 = core_embed::segment_id(h, 1);
        let ust1_id2 = core_embed::segment_id(h, 2);
        assert!(rows_id2 > ust1_id);
        assert!(ust1_id2 > rows_id2);
        assert_eq!(handoff::desc(rows_id2).unwrap().owner_generation, 2);
        assert_eq!(handoff::desc(ust1_id2).unwrap().owner_generation, 2);

        // session_free invalidates the owner's live segments.
        assert!(core_embed::session_free(h));
        assert_eq!(core_embed::segment_id(h, 1), 0);
        assert_eq!(handoff::desc(rows_id2), Err(SegmentError::StaleGeneration));
        assert_eq!(handoff::desc(ust1_id2), Err(SegmentError::StaleGeneration));
        assert_eq!(handoff::count(), 0);
    });
}

#[test]
fn publish_before_resolve_and_bad_handle_statuses() {
    run_isolated(|| {
        assert_eq!(STATUS_OUTPUT_NOT_RESOLVED, 22);
        assert_eq!(STATUS_OUTPUT_GENERATION_OVERFLOW, 23);
        assert_eq!(STATUS_HANDOFF_ERROR_BASE, 31);

        let h = core_embed::session_new();
        assert_eq!(core_embed::publish_segments(h), STATUS_OUTPUT_NOT_RESOLVED);
        assert_eq!(core_embed::segment_id(h, 1), 0);
        assert_eq!(core_embed::segment_id(h, 2), 0);

        // Rules only: resolve fails 21, still not resolved.
        assert_eq!(core_embed::register_rules(h, &red()), STATUS_OK);
        assert_eq!(core_embed::resolve(h), STATUS_TREE_NOT_SET);
        assert_eq!(core_embed::publish_segments(h), STATUS_OUTPUT_NOT_RESOLVED);

        // Bad handles report 10 before not-resolved.
        assert_eq!(core_embed::publish_segments(0), STATUS_BAD_HANDLE);
        assert_eq!(core_embed::publish_segments(h + 99), STATUS_BAD_HANDLE);

        assert_eq!(core_embed::set_tree(h, &ast1_tree("card")), STATUS_OK);
        assert_eq!(core_embed::resolve(h), STATUS_OK);
        assert_eq!(core_embed::publish_segments(h), STATUS_OK);
        assert_ne!(core_embed::segment_id(h, 1), 0);
        assert_ne!(core_embed::segment_id(h, 2), 0);

        assert!(core_embed::session_free(h));
        assert_eq!(core_embed::publish_segments(h), STATUS_BAD_HANDLE);
        assert_eq!(core_embed::segment_id(h, 1), 0);
    });
}

#[test]
fn invalidation_hooks_stale_owner_segments_at_entry() {
    run_isolated(|| {
        let rules = red();
        let tree = ast1_tree("card");
        let h = resolved_session(&rules, &tree);
        assert_eq!(core_embed::publish_segments(h), STATUS_OK);
        let id1 = core_embed::segment_id(h, 1);
        let id2 = core_embed::segment_id(h, 2);

        // register_rules invalidates at entry; resolved output stays intact.
        assert_eq!(core_embed::register_rules(h, &green()), STATUS_OK);
        assert_eq!(core_embed::segment_id(h, 1), 0);
        assert_eq!(core_embed::segment_id(h, 2), 0);
        assert_eq!(handoff::desc(id1), Err(SegmentError::StaleGeneration));
        assert_eq!(handoff::desc(id2), Err(SegmentError::StaleGeneration));
        let records = core_embed::records(h).expect("records");
        assert_eq!(records[1][W_COLOR_R], 1.0f32.to_bits());

        // Failed register_rules decodes still invalidate (hook at entry).
        assert_eq!(core_embed::publish_segments(h), STATUS_OK);
        let live1 = core_embed::segment_id(h, 1);
        assert_ne!(live1, 0);
        let mut bad_rules = rules.clone();
        bad_rules[0] = b'X';
        assert_ne!(core_embed::register_rules(h, &bad_rules), STATUS_OK);
        assert_eq!(core_embed::segment_id(h, 1), 0);
        assert_eq!(handoff::desc(live1), Err(SegmentError::StaleGeneration));

        // set_tree (valid and invalid) invalidates.
        assert_eq!(core_embed::publish_segments(h), STATUS_OK);
        let live2 = core_embed::segment_id(h, 2);
        assert_ne!(live2, 0);
        assert_eq!(core_embed::set_tree(h, &tree), STATUS_OK);
        assert_eq!(core_embed::segment_id(h, 2), 0);
        assert_eq!(handoff::desc(live2), Err(SegmentError::StaleGeneration));
        assert_eq!(core_embed::publish_segments(h), STATUS_OK);
        let live3 = core_embed::segment_id(h, 1);
        let mut bad_tree = tree.clone();
        bad_tree[0] = b'X';
        assert_ne!(core_embed::set_tree(h, &bad_tree), STATUS_OK);
        assert_eq!(core_embed::segment_id(h, 1), 0);
        assert_eq!(handoff::desc(live3), Err(SegmentError::StaleGeneration));

        // resolve invalidates, bumps generation and stales old ids.
        assert_eq!(core_embed::publish_segments(h), STATUS_OK);
        let live4 = core_embed::segment_id(h, 1);
        assert_ne!(live4, 0);
        assert_eq!(core_embed::resolve(h), STATUS_OK);
        assert_eq!(core_embed::segment_id(h, 1), 0);
        assert_eq!(handoff::desc(live4), Err(SegmentError::StaleGeneration));
        assert_eq!(core_embed::publish_segments(h), STATUS_OK);
        let live5 = core_embed::segment_id(h, 1);
        assert_eq!(handoff::desc(live5).unwrap().owner_generation, 2);

        // Re-publishing after invalidation without a resolve reuses the
        // generation and allocates fresh ids.
        assert_eq!(core_embed::register_rules(h, &rules), STATUS_OK);
        assert_eq!(core_embed::segment_id(h, 1), 0);
        assert_eq!(core_embed::publish_segments(h), STATUS_OK);
        let live6 = core_embed::segment_id(h, 1);
        assert!(live6 > live5);
        assert_eq!(handoff::desc(live6).unwrap().owner_generation, 2);

        // session_free invalidates the owner's live segments.
        let live7 = core_embed::segment_id(h, 2);
        assert_ne!(live7, 0);
        assert!(core_embed::session_free(h));
        assert_eq!(core_embed::segment_id(h, 2), 0);
        assert_eq!(handoff::desc(live6), Err(SegmentError::StaleGeneration));
        assert_eq!(handoff::desc(live7), Err(SegmentError::StaleGeneration));
        assert_eq!(handoff::count(), 0);
    });
}

#[test]
fn invalidation_is_scoped_to_the_mutated_owner() {
    run_isolated(|| {
        let rules = red();
        let tree = ast1_tree("card");
        let h1 = resolved_session(&rules, &tree);
        let h2 = resolved_session(&rules, &tree);
        assert_eq!(core_embed::publish_segments(h1), STATUS_OK);
        assert_eq!(core_embed::publish_segments(h2), STATUS_OK);
        let h2_rows = core_embed::segment_id(h2, 1);
        let h2_ust1 = core_embed::segment_id(h2, 2);
        assert_ne!(h2_rows, 0);
        assert_ne!(h2_ust1, 0);
        assert_eq!(handoff::count(), 4);

        assert_eq!(core_embed::register_rules(h1, &green()), STATUS_OK);
        assert_eq!(core_embed::segment_id(h1, 1), 0);
        assert_eq!(core_embed::segment_id(h2, 1), h2_rows);
        assert_eq!(core_embed::segment_id(h2, 2), h2_ust1);
        assert!(handoff::desc(h2_rows).is_ok());
        assert!(handoff::desc(h2_ust1).is_ok());
        assert_eq!(handoff::count(), 2);

        assert!(core_embed::session_free(h1));
        assert!(core_embed::session_free(h2));
        assert_eq!(handoff::count(), 0);
    });
}

#[test]
fn publish_at_same_generation_replaces_prior_segments() {
    run_isolated(|| {
        let rules = red();
        let tree = ast1_tree("card");
        let h = resolved_session(&rules, &tree);
        assert_eq!(core_embed::publish_segments(h), STATUS_OK);
        let (a1, a2) = (core_embed::segment_id(h, 1), core_embed::segment_id(h, 2));
        assert_ne!(a1, 0);
        assert_ne!(a2, 0);
        assert_eq!(handoff::count(), 2);

        // Same generation, no resolve: each kind is replaced by a fresh id
        // and the prior same-owner segments become stale.
        assert_eq!(core_embed::publish_segments(h), STATUS_OK);
        let (b1, b2) = (core_embed::segment_id(h, 1), core_embed::segment_id(h, 2));
        assert!(b1 > a2);
        assert!(b2 > b1);
        assert_eq!(handoff::desc(a1), Err(SegmentError::StaleGeneration));
        assert_eq!(handoff::desc(a2), Err(SegmentError::StaleGeneration));
        assert_eq!(handoff::desc(b1).unwrap().owner_generation, 1);
        assert_eq!(handoff::desc(b2).unwrap().owner_generation, 1);
        assert_eq!(handoff::count(), 2, "replace keeps exactly two live segments");

        // New generation replaces all prior kind segments of the owner.
        assert_eq!(core_embed::resolve(h), STATUS_OK);
        assert_eq!(core_embed::publish_segments(h), STATUS_OK);
        let (c1, c2) = (core_embed::segment_id(h, 1), core_embed::segment_id(h, 2));
        assert!(c1 > b2);
        assert!(c2 > c1);
        assert_eq!(handoff::desc(b1), Err(SegmentError::StaleGeneration));
        assert_eq!(handoff::desc(b2), Err(SegmentError::StaleGeneration));
        assert_eq!(handoff::desc(c1).unwrap().owner_generation, 2);
        assert_eq!(handoff::desc(c2).unwrap().owner_generation, 2);
        assert_eq!(handoff::count(), 2);

        assert!(core_embed::session_free(h));
        assert_eq!(handoff::count(), 0);
    });
}

#[test]
fn error_mapping_and_segment_validation_vocabulary() {
    assert_eq!(STATUS_HANDOFF_ERROR_BASE, 31);
    for code in 0..=10u32 {
        let err = SegmentError::from_code(code).expect("known SegmentError code");
        assert_eq!(err.code(), code);
        assert_eq!(abi::handoff_status(err), 31 + code);
    }
    assert_eq!(abi::handoff_status(SegmentError::KindMismatch), 33);
    assert_eq!(abi::handoff_status(SegmentError::LenMismatch), 34);
    assert_eq!(abi::handoff_status(SegmentError::Misaligned), 35);
    assert_eq!(abi::handoff_status(SegmentError::StaleGeneration), 36);
    assert_eq!(abi::handoff_status(SegmentError::StaleEpoch), 37);
    assert_eq!(abi::handoff_status(SegmentError::TableFullOrOom), 38);
    assert_eq!(abi::handoff_status(SegmentError::InvalidOwner), 39);
    assert_eq!(abi::handoff_status(SegmentError::InvalidArgument), 40);
    assert_eq!(abi::handoff_status(SegmentError::Unsupported), 41);

    assert_eq!(abi::STYLE_SEGMENT_ALIGN, 4);
    assert_eq!(abi::STYLE_SEGMENT_MAX_ROWS, 131_072);
    assert_eq!(abi::style_rows_len(0), Ok(0));
    assert_eq!(abi::style_rows_len(1), Ok(512));
    assert_eq!(abi::style_rows_len(131_072), Ok(67_108_864));
    assert_eq!(abi::style_rows_len(131_073), Err(SegmentError::InvalidArgument));
    assert_eq!(
        abi::handoff_status(abi::style_rows_len(131_073).unwrap_err()),
        40
    );
    assert_eq!(abi::style_rows_len(usize::MAX), Err(SegmentError::InvalidArgument));
    assert_eq!(abi::side_words_len(0), Ok(0));
    assert_eq!(abi::side_words_len(1), Ok(4));
    assert_eq!(abi::side_words_len(usize::MAX), Err(SegmentError::InvalidArgument));

    run_isolated(|| {
        let h = resolved_session(&red(), &ast1_tree("card"));
        assert_eq!(core_embed::publish_segments(h), STATUS_OK);
        let rows_id = core_embed::segment_id(h, 1);
        let ust1_id = core_embed::segment_id(h, 2);
        let rows_len = handoff::desc(rows_id).unwrap().len;
        let side_len = handoff::desc(ust1_id).unwrap().len;
        assert_eq!(rows_len, 2 * 512);
        assert!(side_len > 0);
        assert_eq!(side_len % 4, 0);

        // Producer buffers are 4-byte aligned and declare align 4.
        let rows_ptr = handoff::ptr(rows_id).expect("rows ptr");
        let side_ptr = handoff::ptr(ust1_id).expect("side ptr");
        assert_eq!(rows_ptr as usize % 4, 0);
        assert_eq!(side_ptr as usize % 4, 0);
        assert_eq!(handoff::desc(rows_id).unwrap().align, 4);
        assert_eq!(handoff::desc(ust1_id).unwrap().align, 4);

        // Consumer validation vocabulary on the published segments.
        assert_eq!(
            handoff::validate(rows_id, handoff::KIND_STYLE_ROWS, rows_len, 4),
            Ok(())
        );
        assert_eq!(
            handoff::validate(rows_id, handoff::KIND_STYLE_UST1, rows_len, 4),
            Err(SegmentError::KindMismatch)
        );
        assert_eq!(
            handoff::validate(rows_id, handoff::KIND_STYLE_ROWS, rows_len + 4, 4),
            Err(SegmentError::LenMismatch)
        );
        assert_eq!(
            handoff::validate(rows_id, handoff::KIND_STYLE_ROWS, rows_len, 8),
            Err(SegmentError::Misaligned)
        );
        assert_eq!(
            handoff::validate(rows_id, handoff::KIND_STYLE_ROWS, rows_len, 3),
            Err(SegmentError::Misaligned)
        );
        assert_eq!(
            handoff::resolve(rows_id, handoff::KIND_STYLE_ROWS, rows_len + 1, 4),
            Err(SegmentError::LenMismatch)
        );

        // A misaligned publish fails closed without touching the registry.
        let before = handoff::count();
        let epoch_before = handoff::epoch();
        let buffer = [0u8; 16];
        let misaligned = unsafe { buffer.as_ptr().add(1) };
        assert_eq!(
            handoff::publish(
                ArenaSlot::Style,
                handoff::OWNER_NS_STYLE,
                h + 1,
                1,
                handoff::KIND_STYLE_ROWS,
                misaligned,
                16,
                4,
            ),
            Err(SegmentError::Misaligned)
        );
        assert_eq!(handoff::count(), before);
        assert_eq!(handoff::epoch(), epoch_before);
    });
}

#[test]
fn table_full_and_partial_failure_fail_closed() {
    run_isolated(|| {
        let rules = red();
        let tree = ast1_tree("card");
        // 31 sessions x 2 segments = 62 live.
        let mut sessions = Vec::new();
        for _ in 0..31 {
            let h = resolved_session(&rules, &tree);
            assert_eq!(core_embed::publish_segments(h), STATUS_OK);
            assert_ne!(core_embed::segment_id(h, 1), 0);
            assert_ne!(core_embed::segment_id(h, 2), 0);
            sessions.push(h);
        }
        assert_eq!(handoff::count(), 62);

        // One extra live segment for a different owner -> 63 live.
        let filler = [0u32; 4];
        let extra_id = handoff::publish(
            ArenaSlot::Style,
            handoff::OWNER_NS_STYLE,
            999_999,
            7,
            handoff::KIND_STYLE_ROWS,
            filler.as_ptr() as *const u8,
            16,
            4,
        )
        .expect("extra live segment");
        assert_eq!(handoff::count(), 63);

        // Partial failure: STYLE_ROWS succeeds (64 live), STYLE_UST1 hits the
        // 64-entry table limit; the producer invalidates every live segment of
        // the owner and returns 31 + TableFullOrOom (7) = 38.
        let h_partial = resolved_session(&rules, &tree);
        assert_eq!(core_embed::publish_segments(h_partial), 38);
        assert_eq!(core_embed::segment_id(h_partial, 1), 0);
        assert_eq!(core_embed::segment_id(h_partial, 2), 0);
        assert_eq!(
            handoff::count(),
            63,
            "partially published rows segment was invalidated"
        );
        assert!(handoff::desc(extra_id).is_ok());
        for &h in &sessions {
            assert!(handoff::desc(core_embed::segment_id(h, 1)).is_ok());
            assert!(handoff::desc(core_embed::segment_id(h, 2)).is_ok());
        }

        // Table full for the first publish: reclaim the stale tombstone with
        // one more live segment (64 live, no free slot), then a fresh owner
        // fails on STYLE_ROWS without publishing anything.
        let fill2 = [0u32; 4];
        let extra_id2 = handoff::publish(
            ArenaSlot::Style,
            handoff::OWNER_NS_STYLE,
            888_888,
            1,
            handoff::KIND_STYLE_ROWS,
            fill2.as_ptr() as *const u8,
            16,
            4,
        )
        .expect("reclaims stale tombstone");
        assert_ne!(extra_id2, 0);
        assert_eq!(handoff::count(), 64);

        let h_full = resolved_session(&rules, &tree);
        assert_eq!(core_embed::publish_segments(h_full), 38);
        assert_eq!(core_embed::segment_id(h_full, 1), 0);
        assert_eq!(core_embed::segment_id(h_full, 2), 0);
        assert_eq!(
            handoff::count(),
            64,
            "first publish failure leaves the table untouched"
        );
        for &h in &sessions {
            assert!(handoff::desc(core_embed::segment_id(h, 1)).is_ok());
            assert!(handoff::desc(core_embed::segment_id(h, 2)).is_ok());
        }
        assert!(handoff::desc(extra_id).is_ok());
        assert!(handoff::desc(extra_id2).is_ok());
    });
}

#[test]
fn empty_rows_buffer_publishes_null_pointer_zero_length() {
    run_isolated(|| {
        let h = core_embed::session_new();
        assert_eq!(core_embed::register_rules(h, &red()), STATUS_OK);
        assert_eq!(core_embed::set_tree(h, &empty_tree()), STATUS_OK);
        assert_eq!(core_embed::resolve(h), STATUS_OK);
        assert_eq!(core_embed::node_count(h), 0);
        assert_eq!(core_embed::publish_segments(h), STATUS_OK);
        let rows_id = core_embed::segment_id(h, 1);
        let ust1_id = core_embed::segment_id(h, 2);
        assert_ne!(rows_id, 0);
        assert_ne!(ust1_id, 0);

        let rows_desc = handoff::desc(rows_id).unwrap();
        assert_eq!(rows_desc.kind, handoff::KIND_STYLE_ROWS);
        assert_eq!(rows_desc.len, 0);
        assert_eq!(rows_desc.ptr, 0, "empty rows publish null ptr + len 0");
        assert_eq!(rows_desc.align, 4);
        assert_eq!(
            handoff::validate(rows_id, handoff::KIND_STYLE_ROWS, 0, 4),
            Ok(())
        );
        assert!(handoff::ptr(rows_id).unwrap().is_null());
        assert_eq!(
            handoff::resolve(rows_id, handoff::KIND_STYLE_ROWS, 0, 4),
            Ok(&[][..])
        );

        // Empty side tables still encode a non-empty UST1 header stream.
        let side_len = core_embed::side_bytes_len(h);
        assert!(side_len > 0);
        assert_eq!(side_len % 4, 0);
        let ust1_desc = handoff::desc(ust1_id).unwrap();
        assert_eq!(ust1_desc.kind, handoff::KIND_STYLE_UST1);
        assert_eq!(ust1_desc.len, side_len);
        assert_eq!(ust1_desc.ptr % 4, 0);
        assert_eq!(
            handoff::resolve(ust1_id, handoff::KIND_STYLE_UST1, side_len, 4).unwrap(),
            core_embed::side_bytes(h).unwrap().as_slice()
        );
    });
}

#[test]
fn resolve_generation_wrap_and_side_words_fail_closed() {
    let rules_red = red();
    let rules_green = green();
    let tree = ast1_tree("card");
    let mut session = KernelSession::default();
    assert!(session.register_rules(&rules_red).is_ok());
    assert!(session.set_tree(&tree).is_ok());
    assert_eq!(session.output_generation, 0);
    assert_eq!(session.resolve(), STATUS_OK);
    assert_eq!(session.output_generation, 1);
    let red_records = session.records().to_vec();
    let red_side = session.side_bytes.clone();
    assert!(!red_side.is_empty());
    let red_side_bytes = session.side_bytes_le();
    assert_eq!(red_side_bytes.len(), red_side.len() * 4);
    assert_eq!(red_side_bytes.len() % 4, 0);
    assert_eq!(session.side_bytes.as_ptr() as usize % 4, 0);
    assert!(audit_style_kernel::ust1::decode_side_tables_ust1(&red_side_bytes).is_ok());

    // Changing rules then hitting the generation ceiling fails closed: status
    // 23, generation/output/side bytes all unchanged.
    assert!(session.register_rules(&rules_green).is_ok());
    session.output_generation = u32::MAX;
    assert_eq!(session.resolve(), STATUS_OUTPUT_GENERATION_OVERFLOW);
    assert_eq!(session.output_generation, u32::MAX);
    assert_eq!(session.records(), red_records.as_slice());
    assert_eq!(session.side_bytes, red_side);

    // u32::MAX - 1 still succeeds and lands exactly on u32::MAX.
    session.output_generation = u32::MAX - 1;
    assert_eq!(session.resolve(), STATUS_OK);
    assert_eq!(session.output_generation, u32::MAX);
    let green_records = session.records().to_vec();
    assert_eq!(green_records[1][W_COLOR_G], 1.0f32.to_bits());
    assert_eq!(
        session.side_bytes_le().len(),
        session.side_bytes.len() * 4
    );
}
