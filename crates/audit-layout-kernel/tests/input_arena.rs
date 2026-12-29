//! M175: layout kernel input staging routes through the shared `audit-arena`
//! thread-local singleton Layout slot (64-byte aligned capacity, 64 MiB
//! fail-closed cap, pointers are the slot base).
//!
//! Every test runs inside its own freshly spawned thread so the thread-local
//! arena singleton starts from a pristine state regardless of test ordering
//! or `--test-threads`.

use audit_arena::{
    capacity, ptr, slot_layout, stage_ensure, ARENA_MAX_BYTES, FONT_SLOT, LAYOUT_SLOT, SLOT_ALIGN,
};
use audit_layout_kernel::core_embed::v2_abi::{
    air_layout_input_capacity, air_layout_input_ensure_capacity, air_layout_input_ptr,
};

fn run_isolated(f: impl FnOnce() + Send + 'static) {
    std::thread::spawn(f)
        .join()
        .expect("thread-local arena test panicked");
}

#[test]
fn input_staging_uses_layout_slot_base_with_64_byte_aligned_capacity() {
    run_isolated(|| {
        assert_eq!(air_layout_input_capacity(), 0);
        assert_eq!(capacity(LAYOUT_SLOT), 0);

        let staged = air_layout_input_ensure_capacity(37);
        assert!(!staged.is_null());
        assert_eq!(staged as usize % SLOT_ALIGN, 0);
        assert_eq!(air_layout_input_ptr(), staged);
        assert_eq!(ptr(LAYOUT_SLOT), staged);
        assert_eq!(air_layout_input_capacity(), 64);
        assert_eq!(air_layout_input_capacity() as usize % SLOT_ALIGN, 0);
        assert_eq!(capacity(LAYOUT_SLOT), 64);
        let layout = slot_layout();
        assert_eq!(layout.offsets, [0, 0, 0, 64]);
        assert_eq!(layout.capacities, [0, 0, 64, 0]);
        assert_eq!(layout.used, [0, 0, 37, 0]);
        assert_eq!(layout.total_bytes, 64);

        // Growth rounds capacity up to the next 64-byte boundary.
        let grown = air_layout_input_ensure_capacity(65);
        assert!(!grown.is_null());
        assert_eq!(grown as usize % SLOT_ALIGN, 0);
        assert_eq!(air_layout_input_ptr(), grown);
        assert_eq!(air_layout_input_capacity(), 128);
        let layout = slot_layout();
        assert_eq!(layout.capacities, [0, 0, 128, 0]);
        assert_eq!(layout.used, [0, 0, 65, 0]);
        assert_eq!(layout.total_bytes, 128);

        // A smaller stage reuses the slot: no shrink, same base, cursor reset.
        let restaged = air_layout_input_ensure_capacity(16);
        assert_eq!(restaged, grown);
        assert_eq!(air_layout_input_capacity(), 128);
        let layout = slot_layout();
        assert_eq!(layout.used, [0, 0, 16, 0]);
        assert_eq!(layout.total_bytes, 128);
    });
}

#[test]
fn staging_resets_only_layout_cursor_in_shared_singleton() {
    run_isolated(|| {
        let font = stage_ensure(FONT_SLOT, 32).expect("font slot stage");
        assert!(!font.is_null());
        assert_eq!(font as usize % SLOT_ALIGN, 0);
        assert_eq!(capacity(FONT_SLOT), 64);
        assert_eq!(ptr(FONT_SLOT), font);

        // Growing the Layout slot reallocates the backing storage and
        // relocates every slot, so the Font base must be re-fetched.
        let layout = air_layout_input_ensure_capacity(10);
        assert!(!layout.is_null());
        assert_eq!(layout as usize % SLOT_ALIGN, 0);
        let font_after = ptr(FONT_SLOT);
        assert_eq!(font_after as usize % SLOT_ALIGN, 0);
        assert_eq!(layout as usize - font_after as usize, 64);
        let snapshot = slot_layout();
        assert_eq!(snapshot.offsets, [0, 64, 64, 128]);
        assert_eq!(snapshot.capacities, [64, 0, 64, 0]);
        assert_eq!(snapshot.used, [32, 0, 10, 0]);
        assert_eq!(snapshot.total_bytes, 128);

        // Re-staging Layout (under current capacity) must not relocate or
        // disturb the Font slot cursor, capacity or base.
        let again = air_layout_input_ensure_capacity(5);
        assert_eq!(again, layout);
        let snapshot = slot_layout();
        assert_eq!(snapshot.used, [32, 0, 5, 0]);
        assert_eq!(capacity(FONT_SLOT), 64);
        assert_eq!(ptr(FONT_SLOT), font_after);
        assert_eq!(air_layout_input_capacity(), 64);
        assert_eq!(air_layout_input_ptr(), layout);
    });
}

#[test]
fn ensure_capacity_fails_closed_above_64_mib_without_touching_layout() {
    run_isolated(|| {
        let staged = air_layout_input_ensure_capacity(64);
        assert!(!staged.is_null());
        assert_eq!(air_layout_input_capacity(), 64);
        let before = slot_layout();
        let before_ptr = air_layout_input_ptr();
        let before_cap = air_layout_input_capacity();

        // 64 MiB + 1 and u32::MAX must fail closed, never silently clamp.
        assert!(air_layout_input_ensure_capacity((ARENA_MAX_BYTES + 1) as u32).is_null());
        assert_eq!(air_layout_input_capacity(), before_cap);
        assert_eq!(air_layout_input_ptr(), before_ptr);
        assert_eq!(slot_layout(), before);

        assert!(air_layout_input_ensure_capacity(u32::MAX).is_null());
        assert_eq!(air_layout_input_capacity(), before_cap);
        assert_eq!(air_layout_input_ptr(), before_ptr);
        assert_eq!(slot_layout(), before);

        // Still usable after a rejected over-cap request.
        let regrown = air_layout_input_ensure_capacity(129);
        assert!(!regrown.is_null());
        assert_eq!(regrown as usize % SLOT_ALIGN, 0);
        assert_eq!(air_layout_input_capacity(), 192);
        assert_eq!(air_layout_input_ptr(), regrown);
    });
}

#[test]
fn ensure_capacity_accepts_exact_64_mib_slot_capacity() {
    run_isolated(|| {
        let staged = air_layout_input_ensure_capacity(ARENA_MAX_BYTES as u32);
        assert!(!staged.is_null());
        assert_eq!(staged as usize % SLOT_ALIGN, 0);
        assert_eq!(air_layout_input_capacity() as usize, ARENA_MAX_BYTES);
        assert_eq!(air_layout_input_ptr(), staged);
        let layout = slot_layout();
        assert_eq!(layout.capacities, [0, 0, ARENA_MAX_BYTES, 0]);
        assert_eq!(layout.used, [0, 0, ARENA_MAX_BYTES, 0]);
        assert_eq!(layout.total_bytes, ARENA_MAX_BYTES);

        // One byte above the arena cap fails closed and leaves the slot intact.
        let before = slot_layout();
        assert!(air_layout_input_ensure_capacity((ARENA_MAX_BYTES + 1) as u32).is_null());
        assert_eq!(air_layout_input_capacity() as usize, ARENA_MAX_BYTES);
        assert_eq!(air_layout_input_ptr(), staged);
        assert_eq!(slot_layout(), before);
    });
}

#[test]
fn ensure_capacity_fails_closed_when_total_arena_cap_is_exhausted() {
    run_isolated(|| {
        let font = stage_ensure(FONT_SLOT, ARENA_MAX_BYTES).expect("font slot fills arena cap");
        assert!(!font.is_null());
        assert_eq!(capacity(FONT_SLOT), ARENA_MAX_BYTES);
        assert_eq!(slot_layout().total_bytes, ARENA_MAX_BYTES);

        let before = slot_layout();
        // Growing the Layout slot would push the total arena above 64 MiB.
        assert!(air_layout_input_ensure_capacity(1).is_null());
        assert!(air_layout_input_ensure_capacity(SLOT_ALIGN as u32).is_null());
        assert_eq!(air_layout_input_capacity(), 0);
        assert_eq!(capacity(LAYOUT_SLOT), 0);
        assert_eq!(slot_layout(), before);
        assert_eq!(ptr(FONT_SLOT), font);
        assert_eq!(capacity(FONT_SLOT), ARENA_MAX_BYTES);
    });
}
