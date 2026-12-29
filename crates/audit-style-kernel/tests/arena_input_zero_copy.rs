//! M212: style kernel inputs are decoded zero-copy from slices borrowed out
//! of the shared `audit-arena` Style slot. Raw input pointers are validated
//! fail-closed against the slot window with typed `audit_arena::ArenaError`
//! semantics (out-of-slot / null / oversized / stale relocation -> status 11,
//! in-window misaligned -> status 12) and failed inputs leave the previous
//! session state untouched.
//!
//! Every test runs inside its own freshly spawned thread so the thread-local
//! arena singleton starts from a pristine state regardless of test ordering.

use audit_arena::{ArenaError, FONT_SLOT, LAYOUT_SLOT, RENDER_SLOT, STYLE_SLOT};
use audit_style_kernel::abi::{self, StyleInputError, STYLE_INPUT_ALIGN};
use audit_style_kernel::contract::{W_COLOR_B, W_COLOR_G, W_COLOR_R};
use audit_style_kernel::core_embed;
use audit_style_kernel::{
    KernelSession, STATUS_BAD_HANDLE, STATUS_INPUT_MISALIGNED, STATUS_OK, STATUS_OUT_OF_BOUNDS,
    STATUS_RULES_NOT_SET, TREE_ERROR_BASE,
};
use std::ptr;

const TAG_LIST: u8 = 1;
const TAG_COMPLEX: u8 = 2;
const TAG_COMPOUND: u8 = 3;
const TAG_CLASS: u8 = 7;

fn run_isolated(f: impl FnOnce() + Send + 'static) {
    std::thread::spawn(f)
        .join()
        .expect("thread-local arena test panicked");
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

fn red() -> Vec<u8> {
    apr1_color("card", "#ff0000")
}

fn green() -> Vec<u8> {
    apr1_color("card", "#00ff00")
}

/// Stage `bytes` at the base of the shared Style slot and return that base.
fn stage_style(bytes: &[u8]) -> *mut u8 {
    let base = audit_arena::stage_ensure(STYLE_SLOT, bytes.len()).expect("stage Style slot");
    if !bytes.is_empty() {
        unsafe { ptr::copy_nonoverlapping(bytes.as_ptr(), base, bytes.len()) };
    }
    base
}

/// Stage `bytes` in a *different* namespace slot (used for cross-slot tests).
fn stage_slot(slot: audit_arena::ArenaSlot, bytes: &[u8]) -> *mut u8 {
    let base = audit_arena::stage_ensure(slot, bytes.len()).expect("stage namespace slot");
    if !bytes.is_empty() {
        unsafe { ptr::copy_nonoverlapping(bytes.as_ptr(), base, bytes.len()) };
    }
    base
}

type Snapshot = (Vec<[u32; 128]>, Vec<u32>, Vec<u8>);

fn snapshot(handle: u32) -> Snapshot {
    (
        core_embed::records(handle).expect("records"),
        core_embed::errors(handle).expect("errors"),
        core_embed::side_bytes(handle).expect("side bytes"),
    )
}

/// Register rules + tree from arena-borrowed blobs and resolve.
fn stage_and_resolve(handle: u32, rules: &[u8], tree: &[u8]) {
    let rules_base = stage_style(rules);
    assert_eq!(
        abi::register_rules_arena(handle, rules_base as *const u8, rules.len()),
        STATUS_OK
    );
    let tree_base = stage_style(tree);
    assert_eq!(
        abi::set_tree_arena(handle, tree_base as *const u8, tree.len()),
        STATUS_OK
    );
    assert_eq!(abi::air_style_resolve(handle), STATUS_OK);
}

#[test]
fn arena_borrowed_inputs_match_slice_api_and_leave_arena_untouched() {
    run_isolated(|| {
        let rules = red();
        let tree = ast1_tree("card");

        let h = abi::air_style_session_new();
        assert_ne!(h, 0);

        let rules_base = stage_style(&rules);
        let layout_before_rules = audit_arena::slot_layout();
        assert_eq!(
            abi::register_rules_arena(h, rules_base as *const u8, rules.len()),
            STATUS_OK
        );
        assert_eq!(
            audit_arena::slot_layout(),
            layout_before_rules,
            "register_rules must only borrow the slot slice, never resize/mutate the arena"
        );

        let tree_base = stage_style(&tree);
        let layout_before_tree = audit_arena::slot_layout();
        assert_eq!(
            abi::set_tree_arena(h, tree_base as *const u8, tree.len()),
            STATUS_OK
        );
        assert_eq!(
            audit_arena::slot_layout(),
            layout_before_tree,
            "set_tree must only borrow the slot slice, never resize/mutate the arena"
        );
        assert_eq!(abi::air_style_resolve(h), STATUS_OK);

        // Byte-identical output to the slice-based KernelSession API.
        let mut direct = KernelSession::default();
        direct.register_rules(&rules).expect("slice rules");
        direct.set_tree(&tree).expect("slice tree");
        assert_eq!(direct.resolve(), STATUS_OK);

        let records = core_embed::records(h).expect("records");
        assert_eq!(records, direct.records().to_vec());
        assert_eq!(
            core_embed::errors(h).expect("errors"),
            direct.errors().to_vec()
        );
        assert_eq!(
            core_embed::side_bytes(h).expect("side bytes"),
            direct.side_bytes.clone()
        );
        assert_eq!(records[1][W_COLOR_R], 1.0f32.to_bits());
        assert_eq!(records[1][W_COLOR_G], 0);
        assert_eq!(records[1][W_COLOR_B], 0);

        // Same as the core_embed slice entry points.
        let h2 = core_embed::session_new();
        assert_eq!(core_embed::register_rules(h2, &rules), STATUS_OK);
        assert_eq!(core_embed::set_tree(h2, &tree), STATUS_OK);
        assert_eq!(core_embed::resolve(h2), STATUS_OK);
        assert_eq!(core_embed::records(h2).expect("records h2"), records);
        assert!(core_embed::session_free(h2));
        assert!(core_embed::session_free(h));

        // Overwriting the slot bytes after register/set_tree does not affect
        // the resolved session (the decoded model is owned, the input blob is
        // never aliased across calls).
        let h3 = abi::air_style_session_new();
        stage_and_resolve(h3, &rules, &tree);
        let base = stage_style(&vec![0u8; 256]);
        unsafe { ptr::write_bytes(base, 0x00, 256) };
        assert_eq!(abi::air_style_resolve(h3), STATUS_OK);
        assert_eq!(
            core_embed::records(h3).expect("records h3")[1][W_COLOR_R],
            1.0f32.to_bits()
        );
        abi::air_style_session_free(h3);
    });
}

#[test]
fn in_window_aligned_offset_is_accepted() {
    run_isolated(|| {
        let rules = red();
        let tree = ast1_tree("card");

        let base = audit_arena::stage_ensure(STYLE_SLOT, rules.len() + 4).unwrap();
        unsafe { ptr::copy_nonoverlapping(rules.as_ptr(), base.add(4), rules.len()) };
        let h = abi::air_style_session_new();
        assert_eq!(
            abi::register_rules_arena(h, unsafe { base.add(4) } as *const u8, rules.len()),
            STATUS_OK
        );

        let tree_base = audit_arena::stage_ensure(STYLE_SLOT, tree.len() + 4).unwrap();
        unsafe { ptr::copy_nonoverlapping(tree.as_ptr(), tree_base.add(4), tree.len()) };
        assert_eq!(
            abi::set_tree_arena(h, unsafe { tree_base.add(4) } as *const u8, tree.len()),
            STATUS_OK
        );
        assert_eq!(abi::air_style_resolve(h), STATUS_OK);
        assert_eq!(
            core_embed::records(h).expect("records")[1][W_COLOR_R],
            1.0f32.to_bits()
        );
        abi::air_style_session_free(h);
    });
}

#[test]
fn out_of_slot_and_cross_slot_pointers_fail_closed_atomically() {
    run_isolated(|| {
        let rules = red();
        let tree = ast1_tree("card");
        let h = abi::air_style_session_new();
        stage_and_resolve(h, &rules, &tree);
        let before = snapshot(h);
        assert_eq!(before.0[1][W_COLOR_R], 1.0f32.to_bits());

        // 1. Heap pointers outside the arena.
        let heap_rules = red();
        assert_eq!(
            abi::register_rules_arena(h, heap_rules.as_ptr(), heap_rules.len()),
            STATUS_OUT_OF_BOUNDS
        );
        let heap_tree = ast1_tree("card");
        assert_eq!(
            abi::set_tree_arena(h, heap_tree.as_ptr(), heap_tree.len()),
            STATUS_OUT_OF_BOUNDS
        );

        // 2. Null pointer with non-zero length.
        assert_eq!(
            abi::register_rules_arena(h, ptr::null(), 8),
            STATUS_OUT_OF_BOUNDS
        );
        assert_eq!(abi::set_tree_arena(h, ptr::null(), 8), STATUS_OUT_OF_BOUNDS);

        // 3. Pointer just below the Style slot window.
        let style_base = audit_arena::ptr(STYLE_SLOT);
        if style_base as usize > 4 {
            let below = unsafe { style_base.sub(4) } as *const u8;
            assert_eq!(abi::register_rules_arena(h, below, 4), STATUS_OUT_OF_BOUNDS);
        }

        // 4. Pointers into the other namespace slots, even though the bytes
        //    there are a valid APR1 blob.
        let font_base = stage_slot(FONT_SLOT, &rules);
        assert_eq!(
            abi::register_rules_arena(h, font_base as *const u8, rules.len()),
            STATUS_OUT_OF_BOUNDS,
            "pointer into the Font slot is outside the Style slot window"
        );
        let layout_base = stage_slot(LAYOUT_SLOT, &rules);
        assert_eq!(
            abi::register_rules_arena(h, layout_base as *const u8, rules.len()),
            STATUS_OUT_OF_BOUNDS,
            "pointer into the Layout slot is outside the Style slot window"
        );
        let render_base = stage_slot(RENDER_SLOT, &tree);
        assert_eq!(
            abi::set_tree_arena(h, render_base as *const u8, tree.len()),
            STATUS_OUT_OF_BOUNDS,
            "pointer into the Render slot is outside the Style slot window"
        );

        // Atomicity: every rejected call left the previous rules, tree and
        // resolved output untouched.
        assert_eq!(abi::air_style_resolve(h), STATUS_OK);
        assert_eq!(snapshot(h), before);

        // The live Style slot pointer still works after all relocations.
        let green_rules = green();
        let fresh = stage_style(&green_rules);
        assert_eq!(
            abi::register_rules_arena(h, fresh as *const u8, green_rules.len()),
            STATUS_OK
        );
        abi::air_style_session_free(h);
    });
}

#[test]
fn misaligned_in_window_pointer_reports_status_12() {
    run_isolated(|| {
        let rules = red();
        let tree = ast1_tree("card");
        let h = abi::air_style_session_new();
        stage_and_resolve(h, &rules, &tree);
        let before = snapshot(h);

        // Place the valid rules blob at misaligned in-window offsets.
        let mis_base = audit_arena::stage_ensure(STYLE_SLOT, rules.len() + 4).unwrap();
        for offset in [1usize, 2, 3] {
            let p = unsafe { mis_base.add(offset) };
            unsafe { ptr::copy_nonoverlapping(rules.as_ptr(), p, rules.len()) };
            assert_eq!(
                abi::register_rules_arena(h, p as *const u8, rules.len()),
                STATUS_INPUT_MISALIGNED,
                "offset {offset} must fail with STATUS_INPUT_MISALIGNED"
            );
        }
        assert_eq!(
            abi::validate_style_input_span(
                unsafe { mis_base.add(1) } as *const u8,
                rules.len(),
                STYLE_INPUT_ALIGN
            ),
            Err(StyleInputError::Arena(ArenaError::Misaligned))
        );

        let mis_tree_base = audit_arena::stage_ensure(STYLE_SLOT, tree.len() + 1).unwrap();
        let mis_tree = unsafe { mis_tree_base.add(1) };
        unsafe { ptr::copy_nonoverlapping(tree.as_ptr(), mis_tree, tree.len()) };
        assert_eq!(
            abi::set_tree_arena(h, mis_tree as *const u8, tree.len()),
            STATUS_INPUT_MISALIGNED
        );

        // 4-byte aligned in-window pointer with the same blob succeeds.
        let aligned_base = audit_arena::stage_ensure(STYLE_SLOT, rules.len() + 4).unwrap();
        let aligned = unsafe { aligned_base.add(4) };
        unsafe { ptr::copy_nonoverlapping(rules.as_ptr(), aligned, rules.len()) };
        assert_eq!(
            abi::register_rules_arena(h, aligned as *const u8, rules.len()),
            STATUS_OK
        );

        // Misaligned rejections left output untouched; re-registering the
        // same rules keeps the resolved output identical.
        assert_eq!(snapshot(h), before);
        assert_eq!(abi::air_style_resolve(h), STATUS_OK);
        assert_eq!(snapshot(h), before);
        abi::air_style_session_free(h);
    });
}

#[test]
fn oversized_truncated_and_out_of_window_spans_fail_closed_atomically() {
    run_isolated(|| {
        let rules = red();
        let tree = ast1_tree("card");
        let h = abi::air_style_session_new();
        stage_and_resolve(h, &rules, &tree);
        let before = snapshot(h);

        let base = stage_style(&rules);
        let capacity = audit_arena::capacity(STYLE_SLOT);
        assert!(capacity >= rules.len());
        assert_eq!(
            abi::register_rules_arena(h, base as *const u8, capacity + 1),
            STATUS_OUT_OF_BOUNDS,
            "length past the slot capacity is oversized"
        );
        assert_eq!(
            abi::register_rules_arena(h, base as *const u8, usize::MAX),
            STATUS_OUT_OF_BOUNDS
        );
        assert_eq!(
            abi::set_tree_arena(h, base as *const u8, capacity + 1),
            STATUS_OUT_OF_BOUNDS
        );
        // Spans that cross or start at the slot end.
        let end_minus_2 = unsafe { base.add(capacity - 2) };
        assert_eq!(
            abi::register_rules_arena(h, end_minus_2 as *const u8, 4),
            STATUS_OUT_OF_BOUNDS
        );
        let at_end = unsafe { base.add(capacity) };
        assert_eq!(
            abi::register_rules_arena(h, at_end as *const u8, 1),
            STATUS_OUT_OF_BOUNDS
        );

        // Truncated blobs inside the slot fail with the typed decode errors
        // (matching the direct decoders), not with pointer rejections.
        let truncated_rules = &rules[..rules.len() - 1];
        let trunc_base = stage_style(truncated_rules);
        let expected_apr1 = audit_style_kernel::apr1::decode_apr1(truncated_rules)
            .expect_err("truncated APR1 must fail")
            .code();
        assert!(expected_apr1 >= 1 && expected_apr1 <= 9);
        assert_eq!(
            abi::register_rules_arena(h, trunc_base as *const u8, truncated_rules.len()),
            expected_apr1
        );
        let truncated_tree = &tree[..tree.len() - 1];
        let trunc_tree_base = stage_style(truncated_tree);
        let expected_tree = audit_style_kernel::tree::decode_tree(truncated_tree)
            .expect_err("truncated AST1 must fail");
        assert_eq!(
            abi::set_tree_arena(h, trunc_tree_base as *const u8, truncated_tree.len()),
            TREE_ERROR_BASE + expected_tree
        );

        // Zero-length blobs inside the slot still decode as empty blobs.
        let zero_base = audit_arena::stage_ensure(STYLE_SLOT, 0).unwrap();
        assert_eq!(abi::register_rules_arena(h, zero_base as *const u8, 0), 1);
        assert_eq!(abi::set_tree_arena(h, zero_base as *const u8, 0), 103);

        // Atomicity: all rejected calls left the previous resolved state intact.
        assert_eq!(abi::air_style_resolve(h), STATUS_OK);
        assert_eq!(snapshot(h), before);
        abi::air_style_session_free(h);
    });
}

#[test]
fn stale_pointer_after_relocation_fails_closed() {
    run_isolated(|| {
        let rules = red();
        let tree = ast1_tree("card");
        let h = abi::air_style_session_new();

        let small_base = stage_style(&rules);
        assert_eq!(
            abi::register_rules_arena(h, small_base as *const u8, rules.len()),
            STATUS_OK
        );
        let epoch_before = audit_arena::slot_layout().relocation_epoch;

        // Grow the Style slot itself: the backing storage is reallocated and
        // the slot base moves (relocation between calls).
        let grown = audit_arena::stage_ensure(STYLE_SLOT, 1 << 20).unwrap();
        let layout = audit_arena::slot_layout();
        assert!(
            layout.relocation_epoch > epoch_before,
            "growth must bump the relocation epoch"
        );
        assert_eq!(grown as usize, audit_arena::ptr(STYLE_SLOT) as usize);
        assert_ne!(
            small_base as usize, grown as usize,
            "relocation moves the slot base"
        );
        assert_eq!(
            abi::register_rules_arena(h, small_base as *const u8, rules.len()),
            STATUS_OUT_OF_BOUNDS,
            "pre-relocation pointer is stale"
        );
        assert_eq!(
            abi::set_tree_arena(h, small_base as *const u8, tree.len()),
            STATUS_OUT_OF_BOUNDS
        );

        // Growing another namespace slot also relocates the Style slot; the
        // arena copies staged Style bytes to the new location, so the fresh
        // base decodes while the old base stays rejected.
        let rules_base = stage_style(&rules);
        assert_eq!(
            abi::register_rules_arena(h, rules_base as *const u8, rules.len()),
            STATUS_OK
        );
        audit_arena::stage_ensure(FONT_SLOT, 1 << 20).unwrap();
        let moved = audit_arena::ptr(STYLE_SLOT);
        assert_ne!(
            moved as usize, rules_base as usize,
            "cross-slot growth moves the Style slot"
        );
        assert_eq!(
            abi::register_rules_arena(h, rules_base as *const u8, rules.len()),
            STATUS_OUT_OF_BOUNDS
        );
        assert_eq!(
            abi::register_rules_arena(h, moved as *const u8, rules.len()),
            STATUS_OK,
            "relocated Style slot still holds the staged rules bytes"
        );
        abi::air_style_session_free(h);
    });
}

#[test]
fn zero_length_inputs_and_bad_handle_precedence_preserved() {
    run_isolated(|| {
        let rules = red();
        let base = stage_style(&rules);
        let capacity = audit_arena::capacity(STYLE_SLOT);

        // Bad handle is reported before pointer validation.
        assert_eq!(
            abi::register_rules_arena(0, ptr::null(), 8),
            STATUS_BAD_HANDLE
        );
        assert_eq!(
            abi::set_tree_arena(0, base as *const u8, rules.len()),
            STATUS_BAD_HANDLE
        );

        let h = abi::air_style_session_new();
        // len == 0 accepts any pointer (null, misaligned, one-past-end) and
        // decodes as an empty blob.
        assert_eq!(abi::register_rules_arena(h, ptr::null(), 0), 1);
        assert_eq!(
            abi::register_rules_arena(h, unsafe { base.add(1) } as *const u8, 0),
            1
        );
        assert_eq!(
            abi::register_rules_arena(h, unsafe { base.add(capacity) } as *const u8, 0),
            1
        );
        assert_eq!(abi::set_tree_arena(h, ptr::null(), 0), 103);
        assert_eq!(
            abi::set_tree_arena(h, unsafe { base.add(1) } as *const u8, 0),
            103
        );
        assert_eq!(abi::air_style_resolve(h), STATUS_RULES_NOT_SET);

        // Raw u32 exports on native: non-zero len at a low/null address is
        // rejected as out-of-window without dereferencing.
        assert_eq!(abi::air_style_register_rules(h, 0, 8), STATUS_OUT_OF_BOUNDS);
        assert_eq!(abi::air_style_set_tree(h, 4, 8), STATUS_OUT_OF_BOUNDS);
        // len == 0 still decodes as an empty blob through the raw exports.
        assert_eq!(abi::air_style_register_rules(h, 0, 0), 1);
        assert_eq!(abi::air_style_set_tree(h, 0, 0), 103);
        abi::air_style_session_free(h);
    });
}
