use audit_core::arena::{
    ArenaError, ArenaSlot, CoreArena, ElemKind, ARENA_MAX_ALIGN, ARENA_MAX_BYTES,
    DEFAULT_RESERVE_ALIGN, FONT_SLOT, LAYOUT_SLOT, RENDER_SLOT, SLOT_ALIGN, SLOT_COUNT, STYLE_SLOT,
};

#[test]
fn singleton_api_is_reexported_and_shares_one_arena_across_slots() {
    std::thread::spawn(|| {
        use audit_core::arena::{
            capacity, ptr, slot_layout, stage_ensure, total_bytes, ArenaLayout,
        };
        assert_eq!(total_bytes(), 0);
        let initial: ArenaLayout = slot_layout();
        assert_eq!(initial.capacities, [0, 0, 0, 0]);
        assert_eq!(initial.used, [0, 0, 0, 0]);
        assert_eq!(initial.total_bytes, 0);

        let font = stage_ensure(FONT_SLOT, 128).unwrap();
        let layout = stage_ensure(LAYOUT_SLOT, 320).unwrap();
        assert_eq!(font as usize % SLOT_ALIGN, 0);
        assert_eq!(layout as usize % SLOT_ALIGN, 0);

        let snapshot = slot_layout();
        assert_eq!(snapshot.offsets, [0, 128, 128, 448]);
        assert_eq!(snapshot.capacities, [128, 0, 320, 0]);
        assert_eq!(snapshot.used, [128, 0, 320, 0]);
        assert_eq!(snapshot.total_bytes, 448);
        assert_eq!(snapshot.relocation_epoch, 2);
        assert_eq!(total_bytes(), 448);
        assert_eq!(capacity(FONT_SLOT), 128);
        assert_eq!(capacity(LAYOUT_SLOT), 320);
        assert_eq!(ptr(FONT_SLOT) as usize % SLOT_ALIGN, 0);
        assert_eq!(ptr(LAYOUT_SLOT) as usize % SLOT_ALIGN, 0);
        assert_eq!(ptr(LAYOUT_SLOT) as usize - ptr(FONT_SLOT) as usize, 128);
        assert_eq!(layout as usize - ptr(FONT_SLOT) as usize, 128);

        stage_ensure(LAYOUT_SLOT, 64).unwrap();
        let restaged = slot_layout();
        assert_eq!(restaged.used, [128, 0, 64, 0]);
        assert_eq!(restaged.capacities, [128, 0, 320, 0]);
        assert_eq!(restaged.relocation_epoch, 2);

        let before = slot_layout();
        assert_eq!(
            stage_ensure(STYLE_SLOT, ARENA_MAX_BYTES + 1).unwrap_err(),
            ArenaError::OutOfMemory
        );
        assert_eq!(slot_layout(), before);
        assert_eq!(capacity(STYLE_SLOT), 0);
    })
    .join()
    .expect("singleton re-export test thread panicked");
}

#[test]
fn slots_have_fixed_deterministic_order_and_initial_state() {
    assert_eq!(SLOT_COUNT, 4);
    assert_eq!(
        ArenaSlot::ALL,
        [FONT_SLOT, STYLE_SLOT, LAYOUT_SLOT, RENDER_SLOT]
    );
    assert_eq!(FONT_SLOT, ArenaSlot::Font);
    assert_eq!(STYLE_SLOT, ArenaSlot::Style);
    assert_eq!(LAYOUT_SLOT, ArenaSlot::Layout);
    assert_eq!(RENDER_SLOT, ArenaSlot::Render);
    for (index, slot) in ArenaSlot::ALL.iter().copied().enumerate() {
        assert_eq!(slot.index(), index);
        assert_eq!(ArenaSlot::from_index(index), Some(slot));
    }
    assert_eq!(ArenaSlot::from_index(SLOT_COUNT), None);
    assert_eq!(
        ArenaSlot::ALL.map(|slot| slot.name()),
        ["FONT", "STYLE", "LAYOUT", "RENDER"]
    );

    let arena = CoreArena::new();
    assert_eq!(arena.generation(), 1);
    assert_eq!(arena.committed_epoch(), 1);
    assert_eq!(arena.relocation_epoch(), 0);
    assert_eq!(arena.total_bytes(), 0);
    assert!(!arena.frame_active());
    assert_eq!(arena.frame_info(), None);
    let layout = arena.layout();
    assert_eq!(layout.offsets, [0, 0, 0, 0]);
    assert_eq!(layout.capacities, [0, 0, 0, 0]);
    assert_eq!(layout.used, [0, 0, 0, 0]);
    for slot in ArenaSlot::ALL {
        let info = arena.slot_info(slot);
        assert_eq!(info.slot, slot);
        assert_eq!(info.offset, 0);
        assert_eq!(info.capacity, 0);
        assert_eq!(info.used, 0);
        assert_eq!(arena.slot_ptr(slot) as usize % SLOT_ALIGN, 0);
    }
}

#[test]
fn slot_layout_is_deterministic_aligned_and_order_independent() {
    let mut arena = CoreArena::new();
    let outcome = arena.ensure(FONT_SLOT, 100).unwrap();
    assert!(outcome.relocated);
    assert_eq!(outcome.info.offset, 0);
    assert_eq!(outcome.info.capacity, 128);
    assert_eq!(outcome.total_bytes, 128);
    assert_eq!(outcome.relocation_epoch, 1);

    let outcome = arena.ensure(STYLE_SLOT, 200).unwrap();
    assert!(outcome.relocated);
    assert_eq!(outcome.info.offset, 128);
    assert_eq!(outcome.info.capacity, 256);
    assert_eq!(outcome.total_bytes, 384);

    let outcome = arena.ensure(LAYOUT_SLOT, 300).unwrap();
    assert_eq!(outcome.info.offset, 384);
    assert_eq!(outcome.info.capacity, 320);
    let outcome = arena.ensure(RENDER_SLOT, 400).unwrap();
    assert_eq!(outcome.info.offset, 704);
    assert_eq!(outcome.info.capacity, 448);
    assert_eq!(outcome.total_bytes, 1152);
    assert_eq!(arena.relocation_epoch(), 4);

    let layout = arena.layout();
    assert_eq!(layout.offsets, [0, 128, 384, 704]);
    assert_eq!(layout.capacities, [128, 256, 320, 448]);
    assert_eq!(layout.total_bytes, 1152);
    for slot in ArenaSlot::ALL {
        let offset = arena.slot_offset(slot);
        let capacity = arena.slot_capacity(slot);
        assert_eq!(offset % SLOT_ALIGN, 0);
        assert_eq!(capacity % SLOT_ALIGN, 0);
        assert_eq!(arena.slot_ptr(slot) as usize % SLOT_ALIGN, 0);
    }
    // No overlaps and canonical ordering.
    for pair in ArenaSlot::ALL.windows(2) {
        assert!(
            arena.slot_offset(pair[0]) + arena.slot_capacity(pair[0]) <= arena.slot_offset(pair[1])
        );
    }

    // Capacity already sufficient: no relocation, no epoch bump, no layout change.
    let before = arena.layout();
    let same = arena.ensure(STYLE_SLOT, 256).unwrap();
    assert!(!same.relocated);
    assert_eq!(same.relocation_epoch, 4);
    assert_eq!(same.info.capacity, 256);
    let zero = arena.ensure(STYLE_SLOT, 0).unwrap();
    assert!(!zero.relocated);
    assert_eq!(arena.layout(), before);

    // Same final requests in a different order produce the same deterministic layout.
    let mut other = CoreArena::new();
    other.ensure(RENDER_SLOT, 400).unwrap();
    other.ensure(LAYOUT_SLOT, 300).unwrap();
    other.ensure(STYLE_SLOT, 200).unwrap();
    other.ensure(FONT_SLOT, 100).unwrap();
    assert_eq!(other.layout(), before);
    for slot in ArenaSlot::ALL {
        assert_eq!(other.slot_ptr(slot) as usize % SLOT_ALIGN, 0);
    }

    // Exact multiple boundary and next-block growth.
    let mut boundary = CoreArena::new();
    boundary.ensure(FONT_SLOT, 64).unwrap();
    assert_eq!(boundary.slot_capacity(FONT_SLOT), 64);
    let grow = boundary.ensure(FONT_SLOT, 65).unwrap();
    assert!(grow.relocated);
    assert_eq!(grow.info.capacity, 128);
}

#[test]
fn ensure_growth_relocates_slots_preserves_data_and_rejects_stale_tokens() {
    let mut arena = CoreArena::new();
    arena.ensure(FONT_SLOT, 256).unwrap();
    arena.ensure(STYLE_SLOT, 256).unwrap();
    arena.ensure(LAYOUT_SLOT, 256).unwrap();
    arena.ensure(RENDER_SLOT, 256).unwrap();

    let font_res = arena.alloc_u32(FONT_SLOT, 4).unwrap();
    let style_res = arena.alloc_u32(STYLE_SLOT, 4).unwrap();
    let layout_res = arena.alloc_u32(LAYOUT_SLOT, 4).unwrap();
    let render_res = arena.alloc_u32(RENDER_SLOT, 4).unwrap();
    arena.write_u32(&font_res, 0, 0x1122_3344).unwrap();
    arena.write_u32(&style_res, 1, 0x5566_7788).unwrap();
    arena.write_u32(&layout_res, 2, 0x99aa_bbcc).unwrap();
    arena.write_u32(&render_res, 3, 0xddee_ff00).unwrap();

    let old_font_ptr = arena.slot_ptr(FONT_SLOT) as usize;
    let old_style_offset = arena.slot_offset(STYLE_SLOT);
    let old_layout_offset = arena.slot_offset(LAYOUT_SLOT);
    let old_render_offset = arena.slot_offset(RENDER_SLOT);
    let epoch = arena.relocation_epoch();

    // Growing FONT relocates every later slot.
    let outcome = arena.ensure(FONT_SLOT, 1024).unwrap();
    assert!(outcome.relocated);
    assert_eq!(outcome.relocation_epoch, epoch + 1);
    assert_eq!(arena.slot_offset(FONT_SLOT), 0);
    assert_eq!(arena.slot_capacity(FONT_SLOT), 1024);
    assert_eq!(arena.slot_offset(STYLE_SLOT), 1024);
    assert_eq!(arena.slot_offset(LAYOUT_SLOT), 1280);
    assert_eq!(arena.slot_offset(RENDER_SLOT), 1536);
    assert!(arena.slot_offset(STYLE_SLOT) != old_style_offset);
    assert!(arena.slot_offset(LAYOUT_SLOT) != old_layout_offset);
    assert!(arena.slot_offset(RENDER_SLOT) != old_render_offset);
    let new_font_ptr = arena.slot_ptr(FONT_SLOT) as usize;
    assert_ne!(old_font_ptr, new_font_ptr);
    assert_eq!(new_font_ptr % SLOT_ALIGN, 0);

    // Old tokens are stale after relocation, in every slot.
    for (res, slot) in [
        (font_res, FONT_SLOT),
        (style_res, STYLE_SLOT),
        (layout_res, LAYOUT_SLOT),
        (render_res, RENDER_SLOT),
    ] {
        assert_eq!(res.slot(), slot);
        assert_eq!(
            arena.read_u32(&res, 0).unwrap_err(),
            ArenaError::StaleRelocation
        );
        assert_eq!(
            arena.write_u32(&res, 0, 0).unwrap_err(),
            ArenaError::StaleRelocation
        );
    }

    // Old raw pointer is outside the new slot window.
    assert_eq!(
        arena
            .validate_pointer(FONT_SLOT, old_font_ptr as *const u8, 4, 1)
            .unwrap_err(),
        ArenaError::Bounds
    );
    let new_font_ptr_ref = arena.slot_ptr(FONT_SLOT);
    assert_eq!(
        arena
            .validate_pointer(FONT_SLOT, new_font_ptr_ref, 4, 4)
            .unwrap(),
        0
    );

    // Slot contents were copied: 4 allocations of 4 bytes = 16 used bytes each.
    for (slot, expected_value, expected_index) in [
        (FONT_SLOT, 0x1122_3344u32, 0usize),
        (STYLE_SLOT, 0x5566_7788, 1),
        (LAYOUT_SLOT, 0x99aa_bbcc, 2),
        (RENDER_SLOT, 0xddee_ff00, 3),
    ] {
        assert_eq!(arena.slot_used(slot), 16);
        let bytes = arena.slot_used_bytes(slot);
        let start = expected_index * 4;
        let stored = u32::from_le_bytes([
            bytes[start],
            bytes[start + 1],
            bytes[start + 2],
            bytes[start + 3],
        ]);
        assert_eq!(stored, expected_value);
    }

    // New reservations allocate at the relocated base and can hold data.
    let fresh = arena.alloc_u32(FONT_SLOT, 1).unwrap();
    assert_eq!(fresh.offset(), arena.slot_offset(FONT_SLOT) + 16);
    arena.write_u32(&fresh, 0, 7).unwrap();
    assert_eq!(arena.read_u32(&fresh, 0).unwrap(), 7);

    // A no-op ensure leaves tokens valid and pointers stable.
    let stable_ptr = arena.slot_ptr(FONT_SLOT) as usize;
    let noop = arena.ensure(FONT_SLOT, 512).unwrap();
    assert!(!noop.relocated);
    assert_eq!(arena.slot_ptr(FONT_SLOT) as usize, stable_ptr);
    assert_eq!(arena.read_u32(&fresh, 0).unwrap(), 7);
}

#[test]
fn reserve_alloc_bounds_alignment_and_cap_validation() {
    let mut arena = CoreArena::new();
    arena.ensure(FONT_SLOT, 256).unwrap();

    // Default reserve alignment is 8; cursor advances over padding.
    let r0 = arena.reserve(FONT_SLOT, 3).unwrap();
    assert_eq!(DEFAULT_RESERVE_ALIGN, 8);
    assert_eq!(r0.offset(), 0);
    assert_eq!(r0.len(), 3);
    assert_eq!(r0.end(), 3);
    assert!(!r0.is_empty());
    assert_eq!(arena.slot_used(FONT_SLOT), 3);

    let r1 = arena.reserve_aligned(FONT_SLOT, 4, 16).unwrap();
    assert_eq!(r1.offset(), 16);
    assert_eq!(arena.slot_used(FONT_SLOT), 20);

    let r2 = arena.alloc_u32(FONT_SLOT, 2).unwrap();
    assert_eq!(r2.offset(), 20);
    assert_eq!(r2.len(), 8);
    assert_eq!(arena.slot_used(FONT_SLOT), 28);

    // Zero-length reservation advances to aligned position.
    let zero = arena.reserve_aligned(FONT_SLOT, 0, 8).unwrap();
    assert_eq!(zero.offset(), 32);
    assert_eq!(zero.len(), 0);
    assert!(zero.is_empty());
    assert_eq!(zero.end(), 32);
    assert_eq!(arena.read_u8(&zero, 0).unwrap_err(), ArenaError::Bounds);
    assert_eq!(arena.write_u8(&zero, 0, 1).unwrap_err(), ArenaError::Bounds);

    // Invalid alignments are rejected without moving the cursor. Alignment
    // above SLOT_ALIGN (64) is fail-closed InvalidAlignment (P2-1); the M104
    // SharedArena cap of 65536 does not apply to this native arena.
    assert_eq!(ARENA_MAX_ALIGN, SLOT_ALIGN);
    assert_eq!(ARENA_MAX_ALIGN, 64);
    let used = arena.slot_used(FONT_SLOT);
    for bad in [0usize, 3, 5, 24, 128, 256, 65_536, ARENA_MAX_ALIGN * 2] {
        assert_eq!(
            arena.reserve_aligned(FONT_SLOT, 1, bad).unwrap_err(),
            ArenaError::InvalidAlignment
        );
        assert_eq!(
            arena
                .alloc_aligned(FONT_SLOT, ElemKind::U32, 1, bad)
                .unwrap_err(),
            ArenaError::InvalidAlignment
        );
    }
    assert_eq!(arena.slot_used(FONT_SLOT), used);

    // Capacity failures leave the cursor unchanged.
    let before_layout = arena.layout();
    assert_eq!(
        arena.reserve(FONT_SLOT, 1024).unwrap_err(),
        ArenaError::OutOfMemory
    );
    assert_eq!(
        arena.reserve(FONT_SLOT, usize::MAX).unwrap_err(),
        ArenaError::OutOfMemory
    );
    assert_eq!(
        arena.alloc_u32(FONT_SLOT, usize::MAX).unwrap_err(),
        ArenaError::OutOfMemory
    );
    assert_eq!(arena.layout(), before_layout);

    // Typed allocation misalignment: explicit alignment smaller than element
    // size can land on an offset that is not a multiple of the element size.
    let mut mis = CoreArena::new();
    mis.ensure(FONT_SLOT, 128).unwrap();
    mis.reserve_aligned(FONT_SLOT, 2, 1).unwrap(); // cursor 2
    assert_eq!(
        mis.alloc_aligned(FONT_SLOT, ElemKind::U32, 1, 2)
            .unwrap_err(),
        ArenaError::Misaligned
    );
    assert_eq!(mis.slot_used(FONT_SLOT), 2);
    let aligned = mis.alloc_u32(FONT_SLOT, 1).unwrap();
    assert_eq!(aligned.offset(), 4);
    let aligned_f64 = mis.alloc_f64(FONT_SLOT, 1).unwrap();
    assert_eq!(aligned_f64.offset(), 8);
    assert_eq!(aligned_f64.len(), 8);

    // Maximum accepted alignment is SLOT_ALIGN (64). At a non-zero slot
    // offset the slot-relative cursor alignment still yields an absolute
    // offset that is 64-aligned (slot offsets are 64-multiples), so
    // validate_span / validate_pointer agree — covered exhaustively in
    // max_align_is_slot_align_and_validators_agree_on_non_zero_offsets.
    // Anything above 64 is InvalidAlignment, even at slot offset 0.
    let mut max_align = CoreArena::new();
    max_align.ensure(FONT_SLOT, 128).unwrap();
    let r = max_align
        .reserve_aligned(FONT_SLOT, 1, ARENA_MAX_ALIGN)
        .unwrap();
    assert_eq!(r.offset(), 0);
    let used_after_max = max_align.slot_used(FONT_SLOT);
    assert_eq!(
        max_align
            .reserve_aligned(FONT_SLOT, 1, ARENA_MAX_ALIGN + 1) // 65: not power of two
            .unwrap_err(),
        ArenaError::InvalidAlignment
    );
    assert_eq!(
        max_align
            .reserve_aligned(FONT_SLOT, 1, SLOT_ALIGN * 2) // 128: power of two, above cap
            .unwrap_err(),
        ArenaError::InvalidAlignment
    );
    assert_eq!(max_align.slot_used(FONT_SLOT), used_after_max);
}

#[test]
fn typed_read_write_validates_bounds_alignment_and_byte_order() {
    let mut arena = CoreArena::new();
    arena.ensure(FONT_SLOT, 128).unwrap();
    let res = arena.alloc_u32(FONT_SLOT, 4).unwrap();
    assert_eq!(res.offset(), 0);
    assert_eq!(res.len(), 16);

    arena.write_u32(&res, 0, 0x0403_0201).unwrap();
    assert_eq!(
        arena.read_bytes(&res).unwrap()[..4],
        [0x01, 0x02, 0x03, 0x04]
    );
    assert_eq!(arena.read_u32(&res, 0).unwrap(), 0x0403_0201);
    arena.write_u16(&res, 2, 0xabcd).unwrap();
    assert_eq!(arena.read_u16(&res, 2).unwrap(), 0xabcd);
    arena.write_f32(&res, 3, -12.5).unwrap();
    assert_eq!(arena.read_f32(&res, 3).unwrap(), -12.5);
    assert_eq!(arena.read_u32(&res, 3).unwrap(), (-12.5f32).to_bits());

    // Out-of-bounds index writes do not alter stored bytes.
    let before = arena.read_bytes(&res).unwrap().to_vec();
    assert_eq!(arena.read_u32(&res, 4).unwrap_err(), ArenaError::Bounds);
    assert_eq!(arena.write_u32(&res, 4, 0).unwrap_err(), ArenaError::Bounds);
    assert_eq!(arena.read_f64(&res, 2).unwrap_err(), ArenaError::Bounds);
    assert_eq!(
        arena.write_bytes(&res, &[9u8; 17]).unwrap_err(),
        ArenaError::Bounds
    );
    assert_eq!(arena.read_bytes(&res).unwrap(), before.as_slice());

    // Prefix byte writes are bounds-checked.
    let small = arena.reserve(FONT_SLOT, 4).unwrap();
    arena.write_bytes(&small, &[1, 2]).unwrap();
    assert_eq!(arena.read_bytes(&small).unwrap(), [1, 2, 0, 0]);
    arena.write_bytes(&small, &[3, 4, 5, 6]).unwrap();
    assert_eq!(arena.read_bytes(&small).unwrap(), [3, 4, 5, 6]);

    // Misaligned reservations reject typed access (offset or length).
    let offset_misaligned = arena.reserve_aligned(FONT_SLOT, 8, 1).unwrap();
    if offset_misaligned.offset() % 4 != 0 {
        assert_eq!(
            arena.read_u32(&offset_misaligned, 0).unwrap_err(),
            ArenaError::Misaligned
        );
        assert_eq!(
            arena.write_u32(&offset_misaligned, 0, 1).unwrap_err(),
            ArenaError::Misaligned
        );
    } else {
        let mut odd = CoreArena::new();
        odd.ensure(FONT_SLOT, 64).unwrap();
        odd.reserve_aligned(FONT_SLOT, 1, 1).unwrap();
        let mis = odd.reserve_aligned(FONT_SLOT, 8, 1).unwrap();
        assert_eq!(mis.offset(), 1);
        assert_eq!(odd.read_u32(&mis, 0).unwrap_err(), ArenaError::Misaligned);
    }
    let mut odd_len_arena = CoreArena::new();
    odd_len_arena.ensure(FONT_SLOT, 64).unwrap();
    let odd_len = odd_len_arena.reserve_aligned(FONT_SLOT, 10, 2).unwrap();
    assert_eq!(odd_len.offset(), 0);
    assert_eq!(
        odd_len_arena.read_u32(&odd_len, 0).unwrap_err(),
        ArenaError::Misaligned
    );

    // f64 round-trip and alignment requirement.
    let f64_res = arena.alloc_f64(FONT_SLOT, 2).unwrap();
    assert_eq!(f64_res.offset() % 8, 0);
    arena.write_f64(&f64_res, 1, 3.141592653589793).unwrap();
    assert_eq!(arena.read_f64(&f64_res, 1).unwrap(), 3.141592653589793);
    assert_eq!(arena.read_f64(&f64_res, 2).unwrap_err(), ArenaError::Bounds);
    let odd_f64 = odd_len_arena.reserve_aligned(FONT_SLOT, 8, 1).unwrap();
    assert_eq!(odd_f64.offset(), 10);
    assert_eq!(
        odd_len_arena.read_f64(&odd_f64, 0).unwrap_err(),
        ArenaError::Misaligned
    );

    // Foreign reservations are rejected in both reads and writes.
    let mut other = CoreArena::new();
    assert_eq!(arena.read_u8(&res, 0).unwrap(), 1);
    assert_eq!(
        other.read_u8(&res, 0).unwrap_err(),
        ArenaError::ForeignReservation
    );
    assert_eq!(
        other.write_u8(&res, 0, 0).unwrap_err(),
        ArenaError::ForeignReservation
    );
}

#[test]
fn multi_slot_reservations_are_isolated_and_cover_all_namespaces() {
    let mut arena = CoreArena::new();
    for slot in ArenaSlot::ALL {
        arena.ensure(slot, 512).unwrap();
    }
    let font = arena.alloc_u8(FONT_SLOT, 16).unwrap();
    let style = arena.alloc_u32(STYLE_SLOT, 8).unwrap();
    let layout = arena.alloc_f32(LAYOUT_SLOT, 8).unwrap();
    let render = arena.alloc_f64(RENDER_SLOT, 4).unwrap();

    arena.write_bytes(&font, &[0xaa; 16]).unwrap();
    for i in 0..8 {
        arena.write_u32(&style, i, 0x1000 + i as u32).unwrap();
        arena.write_f32(&layout, i, i as f32 + 0.5).unwrap();
    }
    for i in 0..4 {
        arena.write_f64(&render, i, 100.25 + i as f64).unwrap();
    }

    // Slot windows do not overlap; each reservation sits at its slot base.
    for pair in ArenaSlot::ALL.windows(2) {
        let end = arena.slot_offset(pair[0]) + arena.slot_capacity(pair[0]);
        assert!(end <= arena.slot_offset(pair[1]));
    }
    assert_eq!(font.offset(), arena.slot_offset(FONT_SLOT));
    assert_eq!(style.offset(), arena.slot_offset(STYLE_SLOT));
    assert_eq!(layout.offset(), arena.slot_offset(LAYOUT_SLOT));
    assert_eq!(render.offset(), arena.slot_offset(RENDER_SLOT));

    for i in 0..8 {
        assert_eq!(arena.read_u32(&style, i).unwrap(), 0x1000 + i as u32);
        assert_eq!(arena.read_f32(&layout, i).unwrap(), i as f32 + 0.5);
        assert_eq!(arena.read_bytes(&font).unwrap()[i], 0xaa);
    }
    for i in 0..4 {
        assert_eq!(arena.read_f64(&render, i).unwrap(), 100.25 + i as f64);
    }

    // Growing one slot only relocates at/after that slot and copies all data.
    arena.ensure(STYLE_SLOT, 1024).unwrap();
    assert_eq!(arena.slot_offset(FONT_SLOT), 0);
    assert_eq!(arena.slot_capacity(FONT_SLOT), 512);
    assert_eq!(arena.slot_offset(STYLE_SLOT), 512);
    assert_eq!(arena.slot_offset(LAYOUT_SLOT), 1536);
    assert_eq!(arena.slot_used(FONT_SLOT), 16);
    assert_eq!(arena.slot_used(STYLE_SLOT), 32);
    assert_eq!(arena.slot_used(LAYOUT_SLOT), 32);
    assert_eq!(arena.slot_used(RENDER_SLOT), 32);
    assert_eq!(
        u32::from_le_bytes(arena.slot_used_bytes(STYLE_SLOT)[..4].try_into().unwrap()),
        0x1000
    );
    assert_eq!(arena.slot_used_bytes(FONT_SLOT)[..16], [0xaa; 16]);
    assert_eq!(
        f64::from_le_bytes(arena.slot_used_bytes(RENDER_SLOT)[..8].try_into().unwrap()),
        100.25
    );

    // New allocations in every slot remain isolated after relocation.
    let fresh_layout = arena.alloc_f32(LAYOUT_SLOT, 2).unwrap();
    assert_eq!(fresh_layout.offset(), arena.slot_offset(LAYOUT_SLOT) + 32);
    arena.write_f32(&fresh_layout, 0, 9.25).unwrap();
    assert_eq!(arena.read_f32(&fresh_layout, 0).unwrap(), 9.25);
    assert_eq!(arena.slot_used(FONT_SLOT), 16);
    assert_eq!(arena.slot_used(STYLE_SLOT), 32);
}

#[test]
fn cap_is_64_mib_and_enforced_atomically() {
    assert_eq!(ARENA_MAX_BYTES, 64 * 1024 * 1024);
    let mut arena = CoreArena::new();
    assert_eq!(
        arena.ensure(FONT_SLOT, ARENA_MAX_BYTES + 1).unwrap_err(),
        ArenaError::OutOfMemory
    );
    assert_eq!(arena.layout().total_bytes, 0);
    assert_eq!(arena.relocation_epoch(), 0);

    let outcome = arena.ensure(FONT_SLOT, ARENA_MAX_BYTES).unwrap();
    assert!(outcome.relocated);
    assert_eq!(arena.total_bytes(), ARENA_MAX_BYTES);
    assert_eq!(arena.slot_offset(FONT_SLOT), 0);
    assert_eq!(arena.slot_capacity(FONT_SLOT), ARENA_MAX_BYTES);

    let before = arena.layout();
    let err = arena.ensure(STYLE_SLOT, 1).unwrap_err();
    assert_eq!(err, ArenaError::OutOfMemory);
    assert_eq!(arena.layout(), before);
    assert_eq!(arena.total_bytes(), ARENA_MAX_BYTES);
    // The failed ensure did not allocate a second slot or move pointers.
    assert_eq!(arena.slot_offset(STYLE_SLOT), ARENA_MAX_BYTES);
    assert_eq!(arena.slot_capacity(STYLE_SLOT), 0);
    let reservation = arena.reserve_aligned(FONT_SLOT, 16, 64).unwrap();
    assert_eq!(reservation.offset(), 0);
    arena.write_u32(&reservation, 0, 42).unwrap();
    assert_eq!(arena.read_u32(&reservation, 0).unwrap(), 42);
}

#[test]
fn frame_commit_atomically_swaps_epochs_and_rejects_old_tokens() {
    let mut arena = CoreArena::new();
    arena.ensure(LAYOUT_SLOT, 512).unwrap();
    assert_eq!(arena.committed_epoch(), 1);

    let committed = arena.alloc_u32(LAYOUT_SLOT, 2).unwrap();
    arena.write_u32(&committed, 0, 0x1111_1111).unwrap();
    assert_eq!(committed.epoch(), 1);

    let frame = arena.begin_frame().unwrap();
    assert_eq!(frame.base_epoch, 1);
    assert_eq!(frame.target_epoch, 2);
    assert!(arena.frame_active());
    assert_eq!(arena.frame_info(), Some(frame));
    assert_eq!(arena.begin_frame().unwrap_err(), ArenaError::FrameActive);

    let staged = arena.alloc_u32(LAYOUT_SLOT, 2).unwrap();
    assert_eq!(staged.epoch(), 2);
    arena.write_u32(&staged, 1, 0x2222_2222).unwrap();

    // Committed reservations stay readable during staging but are read-only.
    assert_eq!(arena.read_u32(&committed, 0).unwrap(), 0x1111_1111);
    assert_eq!(
        arena.write_u32(&committed, 0, 0xdead).unwrap_err(),
        ArenaError::CommittedReadOnly
    );
    assert_eq!(arena.read_u32(&committed, 0).unwrap(), 0x1111_1111);
    assert_eq!(arena.read_u32(&staged, 1).unwrap(), 0x2222_2222);

    let commit = arena.commit_frame().unwrap();
    assert_eq!(commit.frame_id, frame.frame_id);
    assert_eq!(commit.committed_epoch, 2);
    assert!(!commit.relocated);
    assert!(!arena.frame_active());
    assert_eq!(arena.committed_epoch(), 2);
    assert_eq!(arena.commit_frame().unwrap_err(), ArenaError::NoActiveFrame);
    assert_eq!(
        arena.rollback_frame().unwrap_err(),
        ArenaError::NoActiveFrame
    );

    // Staged tokens are now committed; the previous epoch is stale.
    assert_eq!(arena.read_u32(&staged, 1).unwrap(), 0x2222_2222);
    arena.write_u32(&staged, 0, 5).unwrap();
    assert_eq!(arena.read_u32(&staged, 0).unwrap(), 5);
    assert_eq!(
        arena.read_u32(&committed, 0).unwrap_err(),
        ArenaError::StaleEpoch
    );
    assert_eq!(
        arena.write_u32(&committed, 0, 1).unwrap_err(),
        ArenaError::StaleEpoch
    );

    // Reservations created outside a frame after commit use the new epoch.
    let post_commit = arena.alloc_u32(LAYOUT_SLOT, 1).unwrap();
    assert_eq!(post_commit.epoch(), 2);
    arena.write_u32(&post_commit, 0, 9).unwrap();
    assert_eq!(arena.read_u32(&post_commit, 0).unwrap(), 9);

    // Second frame targets epoch 3 and promotes its own staged tokens.
    let frame2 = arena.begin_frame().unwrap();
    assert_eq!(frame2.target_epoch, 3);
    assert_eq!(arena.read_u32(&staged, 0).unwrap(), 5);
    assert_eq!(
        arena.write_u32(&staged, 0, 6).unwrap_err(),
        ArenaError::CommittedReadOnly
    );
    let staged2 = arena.alloc_u32(LAYOUT_SLOT, 1).unwrap();
    arena.write_u32(&staged2, 0, 0x3333_3333).unwrap();
    let commit2 = arena.commit_frame().unwrap();
    assert_eq!(commit2.committed_epoch, 3);
    assert_eq!(arena.read_u32(&staged2, 0).unwrap(), 0x3333_3333);
    assert_eq!(
        arena.read_u32(&staged, 0).unwrap_err(),
        ArenaError::StaleEpoch
    );
    assert_eq!(
        arena.read_u32(&post_commit, 0).unwrap_err(),
        ArenaError::StaleEpoch
    );
}

#[test]
fn rollback_restores_previous_epoch_cursors_and_bytes() {
    let mut arena = CoreArena::new();
    arena.ensure(LAYOUT_SLOT, 256).unwrap();
    let committed = arena.alloc_u32(LAYOUT_SLOT, 2).unwrap();
    arena.write_u32(&committed, 0, 0xaaaa_0001).unwrap();
    arena.write_u32(&committed, 1, 0xaaaa_0002).unwrap();

    let before = arena.layout();
    let ptr_before = arena.slot_ptr(LAYOUT_SLOT) as usize;
    let pre_frame_mark = arena.mark().unwrap();

    let frame = arena.begin_frame().unwrap();
    let staged = arena.alloc_u32(LAYOUT_SLOT, 2).unwrap();
    arena.write_u32(&staged, 0, 0xbbbb_0001).unwrap();
    // Frame-exclusive checkpoints/reset are refused while staging.
    assert_eq!(arena.mark().unwrap_err(), ArenaError::FrameActive);
    assert_eq!(arena.reset().unwrap_err(), ArenaError::FrameActive);
    assert_eq!(
        arena.rewind(pre_frame_mark).unwrap_err(),
        ArenaError::FrameActive
    );

    let rb = arena.rollback_frame().unwrap();
    assert_eq!(rb.discarded_frame_id, frame.frame_id);
    assert_eq!(rb.committed_epoch, 1);
    assert!(!rb.restored_layout);
    assert_eq!(arena.committed_epoch(), 1);
    assert!(!arena.frame_active());
    assert_eq!(arena.layout(), before);
    assert_eq!(arena.slot_ptr(LAYOUT_SLOT) as usize, ptr_before);

    // Committed reservation and bytes survive; staged reservation is stale.
    assert_eq!(arena.read_u32(&committed, 0).unwrap(), 0xaaaa_0001);
    assert_eq!(arena.read_u32(&committed, 1).unwrap(), 0xaaaa_0002);
    assert_eq!(
        arena.read_u32(&staged, 0).unwrap_err(),
        ArenaError::StaleEpoch
    );
    arena.write_u32(&committed, 0, 0xcccc_0001).unwrap();

    // A new frame uses a new frame id; stale staged tokens from the rolled
    // back frame stay rejected even though their epoch matches the new target.
    let frame2 = arena.begin_frame().unwrap();
    assert_ne!(frame2.frame_id, frame.frame_id);
    assert_eq!(frame2.target_epoch, 2);
    assert_eq!(
        arena.read_u32(&staged, 0).unwrap_err(),
        ArenaError::StaleEpoch
    );
    assert_eq!(
        arena.write_u32(&staged, 0, 0).unwrap_err(),
        ArenaError::StaleEpoch
    );
    // Committed tokens remain readable (from the new committed epoch).
    assert_eq!(arena.read_u32(&committed, 0).unwrap(), 0xcccc_0001);
    arena.rollback_frame().unwrap();
    assert_eq!(arena.committed_epoch(), 1);
}

#[test]
fn rollback_after_growth_restores_layout_pointer_and_bytes() {
    let mut arena = CoreArena::new();
    arena.ensure(LAYOUT_SLOT, 128).unwrap();
    let committed = arena.alloc_u32(LAYOUT_SLOT, 4).unwrap();
    for i in 0..4 {
        arena
            .write_u32(&committed, i, 0xfeed_0000 + i as u32)
            .unwrap();
    }
    let before = arena.layout();
    let ptr_before = arena.slot_ptr(LAYOUT_SLOT) as usize;
    let epoch_before = arena.relocation_epoch();
    let used_before = arena.slot_used(LAYOUT_SLOT);

    let frame = arena.begin_frame().unwrap();
    let grown = arena.ensure(LAYOUT_SLOT, 1024).unwrap();
    assert!(grown.relocated);
    assert_eq!(arena.relocation_epoch(), epoch_before + 1);
    assert_ne!(arena.slot_ptr(LAYOUT_SLOT) as usize, ptr_before);
    // Committed token is stale while the relocated layout is staged.
    assert_eq!(
        arena.read_u32(&committed, 0).unwrap_err(),
        ArenaError::StaleRelocation
    );

    let staged = arena.alloc_u32(LAYOUT_SLOT, 4).unwrap();
    assert_eq!(
        staged.offset(),
        arena.slot_offset(LAYOUT_SLOT) + used_before
    );
    for i in 0..4 {
        arena.write_u32(&staged, i, 0xbeef_0000 + i as u32).unwrap();
    }
    // Data copied into the relocated staging buffer.
    assert_eq!(
        u32::from_le_bytes(arena.slot_used_bytes(LAYOUT_SLOT)[..4].try_into().unwrap()),
        0xfeed_0000
    );

    let staged_ptr = arena.slot_ptr(LAYOUT_SLOT) as usize;
    let rb = arena.rollback_frame().unwrap();
    assert_eq!(rb.discarded_frame_id, frame.frame_id);
    assert!(rb.restored_layout);
    assert_eq!(rb.committed_epoch, 1);
    assert_eq!(rb.relocation_epoch, epoch_before);
    assert_eq!(rb.total_bytes, before.total_bytes);

    // Layout, pointer, capacity and used bytes are back to pre-frame values.
    assert_eq!(arena.layout(), before);
    assert_eq!(arena.slot_ptr(LAYOUT_SLOT) as usize, ptr_before);
    assert_eq!(arena.slot_used(LAYOUT_SLOT), used_before);

    // Committed token is valid again with its original bytes.
    for i in 0..4 {
        assert_eq!(
            arena.read_u32(&committed, i).unwrap(),
            0xfeed_0000 + i as u32
        );
    }
    // Staged tokens from the discarded frame are stale; their pointer is gone.
    assert_eq!(
        arena.read_u32(&staged, 0).unwrap_err(),
        ArenaError::StaleEpoch
    );
    assert_eq!(
        arena
            .validate_pointer(LAYOUT_SLOT, staged_ptr as *const u8, 4, 1)
            .unwrap_err(),
        ArenaError::Bounds
    );
    // Allocation restarts from the restored cursor.
    let next = arena.alloc_u32(LAYOUT_SLOT, 1).unwrap();
    assert_eq!(next.offset(), arena.slot_offset(LAYOUT_SLOT) + used_before);
    arena.write_u32(&next, 0, 77).unwrap();
    assert_eq!(arena.read_u32(&next, 0).unwrap(), 77);
}

#[test]
fn commit_after_growth_keeps_staged_layout_and_old_tokens_stale() {
    let mut arena = CoreArena::new();
    arena.ensure(FONT_SLOT, 128).unwrap();
    let old = arena.alloc_u32(FONT_SLOT, 1).unwrap();
    arena.write_u32(&old, 0, 0x1234).unwrap();
    let old_ptr = arena.slot_ptr(FONT_SLOT) as usize;

    arena.begin_frame().unwrap();
    let grown = arena.ensure(FONT_SLOT, 512).unwrap();
    assert!(grown.relocated);
    let staged = arena.alloc_u32(FONT_SLOT, 1).unwrap();
    arena.write_u32(&staged, 0, 0x5678).unwrap();
    let commit = arena.commit_frame().unwrap();
    assert!(commit.relocated);
    assert_eq!(commit.committed_epoch, 2);
    assert_eq!(arena.slot_capacity(FONT_SLOT), 512);
    assert_eq!(arena.total_bytes(), 512);
    assert_ne!(arena.slot_ptr(FONT_SLOT) as usize, old_ptr);

    assert_eq!(arena.read_u32(&staged, 0).unwrap(), 0x5678);
    assert_eq!(arena.read_u32(&old, 0).unwrap_err(), ArenaError::StaleEpoch);
    // Preserved committed bytes remain visible through the slot window.
    assert_eq!(
        u32::from_le_bytes(arena.slot_used_bytes(FONT_SLOT)[..4].try_into().unwrap()),
        0x1234
    );
    assert_eq!(
        arena
            .validate_pointer(FONT_SLOT, old_ptr as *const u8, 4, 1)
            .unwrap_err(),
        ArenaError::Bounds
    );
}

#[test]
fn mark_rewind_reset_track_generations_and_checkpoints() {
    let mut arena = CoreArena::new();
    arena.ensure(FONT_SLOT, 128).unwrap();
    arena.ensure(LAYOUT_SLOT, 128).unwrap();
    let first = arena.alloc_u32(FONT_SLOT, 1).unwrap();
    arena.write_u32(&first, 0, 11).unwrap();
    let layout_res = arena.alloc_u8(LAYOUT_SLOT, 4).unwrap();
    arena.write_bytes(&layout_res, &[1, 2, 3, 4]).unwrap();

    let mark1 = arena.mark().unwrap();
    assert_eq!(mark1.generation(), arena.generation());
    assert_eq!(mark1.cursors(), [4, 0, 4, 0]);
    let second = arena.alloc_u32(FONT_SLOT, 1).unwrap();
    arena.write_u32(&second, 0, 22).unwrap();
    let mark2 = arena.mark().unwrap();

    let gen_before = arena.generation();
    let new_gen = arena.rewind(mark1).unwrap();
    assert_eq!(new_gen, gen_before + 1);
    assert_eq!(arena.generation(), new_gen);
    assert_eq!(arena.slot_used(FONT_SLOT), 4);
    assert_eq!(arena.slot_used(LAYOUT_SLOT), 4);
    assert_eq!(arena.slot_capacity(FONT_SLOT), 128);
    assert_eq!(
        arena.read_u32(&first, 0).unwrap_err(),
        ArenaError::StaleGeneration
    );
    assert_eq!(
        arena.read_u32(&second, 0).unwrap_err(),
        ArenaError::StaleGeneration
    );
    assert_eq!(
        arena.read_u8(&layout_res, 0).unwrap_err(),
        ArenaError::StaleGeneration
    );
    // Checkpoints are single-use and older-generation checkpoints are stale.
    assert_eq!(
        arena.rewind(mark1).unwrap_err(),
        ArenaError::StaleCheckpoint
    );
    assert_eq!(
        arena.rewind(mark2).unwrap_err(),
        ArenaError::StaleCheckpoint
    );

    // Fresh generation works normally.
    let fresh = arena.alloc_u32(FONT_SLOT, 1).unwrap();
    assert_eq!(fresh.offset(), 4);
    assert_eq!(fresh.generation(), new_gen);
    arena.write_u32(&fresh, 0, 33).unwrap();
    assert_eq!(arena.read_u32(&fresh, 0).unwrap(), 33);

    // reset() clears cursors, retains capacities, bumps generation.
    let gen_before_reset = arena.generation();
    let reset_gen = arena.reset().unwrap();
    assert_eq!(reset_gen, gen_before_reset + 1);
    assert_eq!(arena.slot_used(FONT_SLOT), 0);
    assert_eq!(arena.slot_used(LAYOUT_SLOT), 0);
    assert_eq!(arena.slot_capacity(FONT_SLOT), 128);
    assert_eq!(arena.total_bytes(), 256);
    assert_eq!(
        arena.read_u32(&fresh, 0).unwrap_err(),
        ArenaError::StaleGeneration
    );
    assert_eq!(
        arena.rewind(mark1).unwrap_err(),
        ArenaError::StaleCheckpoint
    );

    let after_reset = arena.alloc_u32(FONT_SLOT, 1).unwrap();
    assert_eq!(after_reset.offset(), arena.slot_offset(FONT_SLOT));
    arena.write_u32(&after_reset, 0, 44).unwrap();
    assert_eq!(arena.read_u32(&after_reset, 0).unwrap(), 44);

    // Checkpoints from another arena are rejected.
    let mut other = CoreArena::new();
    let other_mark = other.mark().unwrap();
    assert_eq!(
        arena.rewind(other_mark).unwrap_err(),
        ArenaError::InvalidCheckpoint
    );
    assert_eq!(
        other.rewind(mark1).unwrap_err(),
        ArenaError::InvalidCheckpoint
    );
}

#[test]
fn pointer_and_span_validation_checks_bounds_alignment_and_staleness() {
    let mut arena = CoreArena::new();
    arena.ensure(FONT_SLOT, 128).unwrap();
    arena.ensure(LAYOUT_SLOT, 64).unwrap();
    let font_ptr = arena.slot_ptr(FONT_SLOT);
    let font_addr = font_ptr as usize;
    assert_eq!(font_addr % SLOT_ALIGN, 0);

    assert_eq!(
        arena.validate_pointer(FONT_SLOT, font_ptr, 0, 1).unwrap(),
        0
    );
    assert_eq!(
        arena.validate_pointer(FONT_SLOT, font_ptr, 128, 1).unwrap(),
        0
    );
    assert_eq!(
        arena
            .validate_pointer(FONT_SLOT, font_ptr, 129, 1)
            .unwrap_err(),
        ArenaError::Bounds
    );
    for bad in [0usize, 3, 6, 128, 65_536, ARENA_MAX_ALIGN * 2] {
        assert_eq!(
            arena
                .validate_pointer(FONT_SLOT, font_ptr, 1, bad)
                .unwrap_err(),
            ArenaError::InvalidAlignment
        );
    }
    let misaligned = (font_addr + 1) as *const u8;
    assert_eq!(
        arena
            .validate_pointer(FONT_SLOT, misaligned, 1, 4)
            .unwrap_err(),
        ArenaError::Misaligned
    );
    let outside = (font_addr + 200) as *const u8;
    assert_eq!(
        arena
            .validate_pointer(FONT_SLOT, outside, 1, 1)
            .unwrap_err(),
        ArenaError::Bounds
    );
    let below = font_addr.checked_sub(64).map(|a| a as *const u8);
    if let Some(p) = below {
        assert_eq!(
            arena.validate_pointer(FONT_SLOT, p, 1, 1).unwrap_err(),
            ArenaError::Bounds
        );
    }
    let layout_ptr = arena.slot_ptr(LAYOUT_SLOT);
    assert_eq!(
        arena
            .validate_pointer(LAYOUT_SLOT, layout_ptr, 64, 4)
            .unwrap(),
        arena.slot_offset(LAYOUT_SLOT)
    );
    // A zero-length span at the Font slot end boundary is allowed, but any
    // real byte past the boundary is rejected.
    assert_eq!(
        arena.validate_pointer(FONT_SLOT, layout_ptr, 0, 1).unwrap(),
        128
    );
    assert_eq!(
        arena
            .validate_pointer(FONT_SLOT, layout_ptr, 4, 1)
            .unwrap_err(),
        ArenaError::Bounds
    );

    assert!(arena.validate_span(FONT_SLOT, 0, 64, 64).is_ok());
    assert_eq!(
        arena.validate_span(FONT_SLOT, 1, 4, 2).unwrap_err(),
        ArenaError::Misaligned
    );
    assert_eq!(
        arena.validate_span(FONT_SLOT, 0, 129, 1).unwrap_err(),
        ArenaError::Bounds
    );
    assert_eq!(
        arena.validate_span(FONT_SLOT, 0, 1, 0).unwrap_err(),
        ArenaError::InvalidAlignment
    );
    assert_eq!(
        arena.validate_span(FONT_SLOT, 0, 1, 128).unwrap_err(),
        ArenaError::InvalidAlignment
    );
    assert_eq!(
        arena.validate_span(FONT_SLOT, 0, 1, 65_536).unwrap_err(),
        ArenaError::InvalidAlignment
    );
    assert_eq!(
        arena.validate_span(STYLE_SLOT, 0, 1, 1).unwrap_err(),
        ArenaError::Bounds
    );

    // Relocation makes the previous raw pointer stale.
    let before = font_ptr as usize;
    arena.ensure(FONT_SLOT, 256).unwrap();
    let after = arena.slot_ptr(FONT_SLOT);
    assert_ne!(before, after as usize);
    assert_eq!(
        arena
            .validate_pointer(FONT_SLOT, before as *const u8, 4, 1)
            .unwrap_err(),
        ArenaError::Bounds
    );
    assert_eq!(arena.validate_pointer(FONT_SLOT, after, 4, 4).unwrap(), 0);
}

#[test]
fn max_align_is_slot_align_and_validators_agree_on_non_zero_offsets() {
    // P2-1 regression: for align > SLOT_ALIGN the reserve path aligned the
    // slot-relative cursor while validate_span checked the absolute logical
    // offset and validate_pointer checked the raw address (only 64-byte
    // aligned backing), so a successful reservation could fail its own
    // validators. Alignments above 64 are now rejected fail-closed by every
    // API; at align <= 64 all three agree on non-zero slot offsets too.
    assert_eq!(ARENA_MAX_ALIGN, SLOT_ALIGN);
    assert_eq!(ARENA_MAX_ALIGN, 64);

    let mut arena = CoreArena::new();
    arena.ensure(FONT_SLOT, 128).unwrap();
    arena.ensure(STYLE_SLOT, 128).unwrap();
    // Review repro shape: STYLE sits at non-zero offset 128.
    assert_eq!(arena.slot_offset(STYLE_SLOT), 128);

    // Every alignment above SLOT_ALIGN is InvalidAlignment everywhere and
    // leaves the cursor / layout untouched.
    for bad_align in [128usize, 256, 1024, 65_536] {
        let before = arena.layout();
        assert_eq!(
            arena.reserve_aligned(STYLE_SLOT, 8, bad_align).unwrap_err(),
            ArenaError::InvalidAlignment,
            "reserve_aligned align={bad_align}"
        );
        assert_eq!(
            arena
                .alloc_aligned(STYLE_SLOT, ElemKind::U32, 2, bad_align)
                .unwrap_err(),
            ArenaError::InvalidAlignment,
            "alloc_aligned align={bad_align}"
        );
        assert_eq!(
            arena
                .validate_span(STYLE_SLOT, arena.slot_offset(STYLE_SLOT), 8, bad_align)
                .unwrap_err(),
            ArenaError::InvalidAlignment,
            "validate_span align={bad_align}"
        );
        assert_eq!(
            arena
                .validate_pointer(STYLE_SLOT, arena.slot_ptr(STYLE_SLOT), 8, bad_align)
                .unwrap_err(),
            ArenaError::InvalidAlignment,
            "validate_pointer align={bad_align}"
        );
        assert_eq!(
            arena.layout(),
            before,
            "layout changed for align={bad_align}"
        );
    }

    // FONT at offset 0: the old 65536 case (offset 0 passed validate_span
    // but failed validate_pointer) is now uniformly InvalidAlignment.
    assert_eq!(
        arena.reserve_aligned(FONT_SLOT, 8, 65_536).unwrap_err(),
        ArenaError::InvalidAlignment
    );
    assert_eq!(
        arena.validate_span(FONT_SLOT, 0, 8, 65_536).unwrap_err(),
        ArenaError::InvalidAlignment
    );
    assert_eq!(
        arena
            .validate_pointer(FONT_SLOT, arena.slot_ptr(FONT_SLOT), 8, 65_536)
            .unwrap_err(),
        ArenaError::InvalidAlignment
    );

    // align == SLOT_ALIGN is accepted and consistent across all three
    // validators on the non-zero STYLE slot: the reservation offset is
    // 64-aligned absolutely, passes validate_span with the same align, and
    // the corresponding raw pointer passes validate_pointer.
    let res = arena.reserve_aligned(STYLE_SLOT, 8, 64).unwrap();
    assert_eq!(res.offset(), 128);
    assert_eq!(res.offset() % 64, 0);
    assert!(arena.validate_span(STYLE_SLOT, res.offset(), 8, 64).is_ok());
    assert_eq!(
        arena
            .validate_pointer(STYLE_SLOT, arena.slot_ptr(STYLE_SLOT), 8, 64)
            .unwrap(),
        res.offset()
    );
    // align == 64 also rejects a genuinely misaligned absolute offset with
    // Misaligned (not InvalidAlignment), identically in span validation.
    assert_eq!(
        arena.validate_span(STYLE_SLOT, 128 + 1, 8, 64).unwrap_err(),
        ArenaError::Misaligned
    );
    assert_eq!(arena.read_bytes(&res).unwrap().len(), 8);
}

#[test]
fn zero_length_ensure_and_empty_slot_access_are_safe() {
    let mut arena = CoreArena::new();
    let zero = arena.ensure(FONT_SLOT, 0).unwrap();
    assert!(!zero.relocated);
    assert_eq!(zero.info.capacity, 0);
    assert_eq!(arena.total_bytes(), 0);
    assert!(arena.slot_used_bytes(FONT_SLOT).is_empty());
    assert!(arena.slot_capacity_bytes(FONT_SLOT).is_empty());
    assert!(arena.slot_ptr(FONT_SLOT) as usize % SLOT_ALIGN == 0);

    let reserved = arena.reserve(FONT_SLOT, 0).unwrap();
    assert!(reserved.is_empty());
    assert_eq!(reserved.offset(), 0);
    assert_eq!(arena.slot_used(FONT_SLOT), 0);

    let mut arena = CoreArena::new();
    arena.ensure(RENDER_SLOT, 8).unwrap();
    assert_eq!(arena.slot_offset(RENDER_SLOT), 0);
    assert_eq!(arena.slot_offset(FONT_SLOT), 0);
    assert_eq!(arena.slot_capacity(FONT_SLOT), 0);
    // Empty slots share offset 0; no capacity is accessible.
    assert_eq!(
        arena.validate_span(FONT_SLOT, 0, 1, 1).unwrap_err(),
        ArenaError::Bounds
    );
    assert!(arena.validate_span(FONT_SLOT, 0, 0, 1).is_ok());
    let res = arena.alloc_u8(RENDER_SLOT, 8).unwrap();
    arena.write_bytes(&res, &[1, 2, 3, 4, 5, 6, 7, 8]).unwrap();
    assert_eq!(arena.read_bytes(&res).unwrap(), [1, 2, 3, 4, 5, 6, 7, 8]);
}
