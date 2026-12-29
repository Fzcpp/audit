use audit_arena::{
    capacity, ptr, slot_layout, stage_ensure, total_bytes, ArenaError, ArenaSlot, CoreArena,
    ARENA_MAX_ALIGN, ARENA_MAX_BYTES, FONT_SLOT, LAYOUT_SLOT, RENDER_SLOT, SLOT_ALIGN, STYLE_SLOT,
};

fn on_fresh_thread(f: impl FnOnce() + Send + 'static) {
    std::thread::spawn(f)
        .join()
        .expect("fresh-thread singleton test panicked");
}

#[test]
fn stage_ensure_resets_only_its_slot_cursor_on_core_arena() {
    let mut arena = CoreArena::new();
    arena.ensure(FONT_SLOT, 256).unwrap();
    arena.ensure(STYLE_SLOT, 256).unwrap();
    let font_alloc = arena.alloc_u32(FONT_SLOT, 8).unwrap();
    let style_alloc = arena.alloc_u32(STYLE_SLOT, 4).unwrap();
    assert_eq!(font_alloc.len(), 32);
    assert_eq!(style_alloc.len(), 16);
    assert_eq!(arena.slot_used(FONT_SLOT), 32);
    assert_eq!(arena.slot_used(STYLE_SLOT), 16);

    let staged = arena.stage_ensure(FONT_SLOT, 8).unwrap();
    assert_eq!(staged as usize % SLOT_ALIGN, 0);
    assert_eq!(staged, arena.slot_ptr(FONT_SLOT) as *mut u8);
    assert_eq!(arena.slot_used(FONT_SLOT), 8);
    assert_eq!(arena.slot_used(STYLE_SLOT), 16);
    assert_eq!(arena.slot_capacity(FONT_SLOT), 256);
    assert_eq!(arena.slot_capacity(STYLE_SLOT), 256);

    let staged_zero = arena.stage_ensure(FONT_SLOT, 0).unwrap();
    assert_eq!(staged_zero, arena.slot_ptr(FONT_SLOT) as *mut u8);
    assert_eq!(arena.slot_used(FONT_SLOT), 0);
    assert_eq!(arena.slot_used(STYLE_SLOT), 16);

    let before = arena.layout();
    assert_eq!(
        arena
            .stage_ensure(FONT_SLOT, ARENA_MAX_BYTES + 1)
            .unwrap_err(),
        ArenaError::OutOfMemory
    );
    assert_eq!(arena.layout(), before);
    assert_eq!(arena.slot_used(FONT_SLOT), 0);
    assert_eq!(arena.slot_used(STYLE_SLOT), 16);
}

#[test]
fn stage_ensure_growth_repacks_slots_and_preserves_other_staged_bytes() {
    let mut arena = CoreArena::new();
    let font_ptr = arena.stage_ensure(FONT_SLOT, 100).unwrap();
    assert_eq!(font_ptr as usize % SLOT_ALIGN, 0);
    assert_eq!(arena.slot_offset(FONT_SLOT), 0);
    assert_eq!(arena.slot_capacity(FONT_SLOT), 128);
    assert_eq!(arena.slot_used(FONT_SLOT), 100);
    assert_eq!(arena.relocation_epoch(), 1);
    unsafe {
        std::slice::from_raw_parts_mut(font_ptr, 100).fill(0xab);
        *font_ptr.add(99) = 0xcd;
    }

    let style_ptr = arena.stage_ensure(STYLE_SLOT, 200).unwrap();
    assert_eq!(style_ptr as usize % SLOT_ALIGN, 0);
    assert_eq!(arena.slot_offset(STYLE_SLOT), 128);
    assert_eq!(arena.slot_capacity(STYLE_SLOT), 256);
    assert_eq!(arena.slot_used(STYLE_SLOT), 200);
    assert_eq!(arena.slot_used(FONT_SLOT), 100);
    assert_eq!(arena.total_bytes(), 384);
    assert_eq!(arena.relocation_epoch(), 2);
    assert_ne!(font_ptr, arena.slot_ptr(FONT_SLOT) as *mut u8);
    let font_used = arena.slot_used_bytes(FONT_SLOT);
    assert_eq!(font_used.len(), 100);
    assert!(font_used[..99].iter().all(|&b| b == 0xab));
    assert_eq!(font_used[99], 0xcd);
    unsafe {
        std::slice::from_raw_parts_mut(style_ptr, 200).fill(0x5a);
    }

    let font_ptr2 = arena.stage_ensure(FONT_SLOT, 1024).unwrap();
    assert_eq!(font_ptr2 as usize % SLOT_ALIGN, 0);
    let layout = arena.layout();
    assert_eq!(layout.offsets, [0, 1024, 1280, 1280]);
    assert_eq!(layout.capacities, [1024, 256, 0, 0]);
    assert_eq!(layout.used, [1024, 200, 0, 0]);
    assert_eq!(layout.total_bytes, 1280);
    assert_eq!(layout.relocation_epoch, 3);
    assert_eq!(arena.total_bytes(), 1280);
    assert_eq!(arena.slot_capacity(STYLE_SLOT), 256);
    let style_used = arena.slot_used_bytes(STYLE_SLOT);
    assert_eq!(style_used.len(), 200);
    assert!(style_used.iter().all(|&b| b == 0x5a));
}

#[test]
fn stage_ensure_repeat_staging_does_not_accumulate_cursor_or_capacity() {
    let mut arena = CoreArena::new();
    let first = arena.stage_ensure(FONT_SLOT, 100).unwrap();
    assert!(!first.is_null());
    arena.stage_ensure(STYLE_SLOT, 50).unwrap();
    let after_style = arena.layout();
    assert_eq!(after_style.offsets, [0, 128, 192, 192]);
    assert_eq!(after_style.capacities, [128, 64, 0, 0]);
    assert_eq!(after_style.used, [100, 50, 0, 0]);
    assert_eq!(after_style.total_bytes, 192);
    assert_eq!(after_style.relocation_epoch, 2);

    let stable_ptr = arena.slot_ptr(FONT_SLOT) as *mut u8;
    for _ in 0..1000 {
        let p = arena.stage_ensure(FONT_SLOT, 100).unwrap();
        assert_eq!(p, stable_ptr);
    }
    let after = arena.layout();
    assert_eq!(after, after_style);

    arena.stage_ensure(FONT_SLOT, 32).unwrap();
    let shrunk = arena.layout();
    assert_eq!(shrunk.used, [32, 50, 0, 0]);
    assert_eq!(shrunk.capacities, [128, 64, 0, 0]);
    assert_eq!(shrunk.total_bytes, 192);
    assert_eq!(shrunk.relocation_epoch, after_style.relocation_epoch);
}

#[test]
fn frame_rollback_restores_staged_bytes_after_cross_slot_growth() {
    let mut arena = CoreArena::new();
    let font_ptr = arena.stage_ensure(FONT_SLOT, 64).unwrap();
    unsafe {
        std::slice::from_raw_parts_mut(font_ptr, 64).fill(0x7e);
    }
    let before = arena.layout();

    arena.begin_frame().unwrap();
    let style_ptr = arena.stage_ensure(STYLE_SLOT, 512).unwrap();
    assert!(arena.relocation_epoch() > before.relocation_epoch);
    unsafe {
        std::slice::from_raw_parts_mut(style_ptr, 512).fill(0x11);
    }
    let rb = arena.rollback_frame().unwrap();
    assert!(rb.restored_layout);
    assert_eq!(arena.layout(), before);
    assert_eq!(arena.slot_ptr(FONT_SLOT) as *mut u8, font_ptr);
    let font_used = arena.slot_used_bytes(FONT_SLOT);
    assert_eq!(font_used.len(), 64);
    assert!(font_used.iter().all(|&b| b == 0x7e));
}

#[test]
fn stage_ensure_enforces_64_mib_total_cap_fail_closed() {
    assert_eq!(ARENA_MAX_BYTES, 64 * 1024 * 1024);
    assert_eq!(SLOT_ALIGN, 64);
    assert_eq!(ARENA_MAX_ALIGN, SLOT_ALIGN);
    let mut arena = CoreArena::new();
    let empty = arena.layout();
    assert_eq!(
        arena
            .stage_ensure(FONT_SLOT, ARENA_MAX_BYTES + 1)
            .unwrap_err(),
        ArenaError::OutOfMemory
    );
    assert_eq!(arena.layout(), empty);

    let p = arena.stage_ensure(FONT_SLOT, ARENA_MAX_BYTES).unwrap();
    assert!(!p.is_null());
    assert_eq!(p as usize % SLOT_ALIGN, 0);
    assert_eq!(arena.slot_capacity(FONT_SLOT), ARENA_MAX_BYTES);
    assert_eq!(arena.total_bytes(), ARENA_MAX_BYTES);
    let full = arena.layout();
    assert_eq!(
        arena.stage_ensure(STYLE_SLOT, 1).unwrap_err(),
        ArenaError::OutOfMemory
    );
    assert_eq!(arena.layout(), full);
    assert_eq!(arena.slot_capacity(STYLE_SLOT), 0);
    assert_eq!(arena.slot_used(STYLE_SLOT), 0);
    assert_eq!(
        arena
            .stage_ensure(FONT_SLOT, ARENA_MAX_BYTES + 1)
            .unwrap_err(),
        ArenaError::OutOfMemory
    );
    assert_eq!(arena.layout(), full);
}

#[test]
fn singleton_exposes_shared_four_slot_layout() {
    on_fresh_thread(|| {
        assert_eq!(total_bytes(), 0);
        let initial = slot_layout();
        assert_eq!(initial.offsets, [0, 0, 0, 0]);
        assert_eq!(initial.capacities, [0, 0, 0, 0]);
        assert_eq!(initial.used, [0, 0, 0, 0]);
        assert_eq!(initial.total_bytes, 0);
        assert_eq!(initial.relocation_epoch, 0);
        for slot in ArenaSlot::ALL {
            assert_eq!(capacity(slot), 0);
            assert_eq!(ptr(slot) as usize % SLOT_ALIGN, 0);
        }

        stage_ensure(RENDER_SLOT, 400).unwrap();
        stage_ensure(STYLE_SLOT, 200).unwrap();
        stage_ensure(FONT_SLOT, 100).unwrap();
        stage_ensure(LAYOUT_SLOT, 300).unwrap();

        let layout = slot_layout();
        assert_eq!(layout.offsets, [0, 128, 384, 704]);
        assert_eq!(layout.capacities, [128, 256, 320, 448]);
        assert_eq!(layout.used, [100, 200, 300, 400]);
        assert_eq!(layout.total_bytes, 1152);
        assert_eq!(layout.relocation_epoch, 4);
        assert_eq!(total_bytes(), 1152);
        for (index, slot) in ArenaSlot::ALL.iter().copied().enumerate() {
            assert_eq!(capacity(slot), layout.capacities[index]);
            assert_eq!(ptr(slot) as usize % SLOT_ALIGN, 0);
        }
        let font_base = ptr(FONT_SLOT) as usize;
        for (index, slot) in ArenaSlot::ALL.iter().copied().enumerate() {
            assert_eq!(ptr(slot) as usize - font_base, layout.offsets[index]);
        }
        for pair in ArenaSlot::ALL.windows(2) {
            let end = ptr(pair[0]) as usize + capacity(pair[0]);
            assert!(end <= ptr(pair[1]) as usize);
        }
    });
}

#[test]
fn singleton_stage_ensure_resets_only_its_slot_and_preserves_other_slot_bytes() {
    on_fresh_thread(|| {
        let style_ptr = stage_ensure(STYLE_SLOT, 64).unwrap();
        assert_eq!(stage_ensure(STYLE_SLOT, 64).unwrap(), style_ptr);
        unsafe {
            std::slice::from_raw_parts_mut(style_ptr, 64).fill(0x3c);
        }
        let style_addr = ptr(STYLE_SLOT);

        stage_ensure(FONT_SLOT, 1024).unwrap();
        let grown = slot_layout();
        assert_eq!(grown.offsets, [0, 1024, 1088, 1088]);
        assert_eq!(grown.capacities, [1024, 64, 0, 0]);
        assert_eq!(grown.used, [1024, 64, 0, 0]);
        assert_eq!(grown.total_bytes, 1088);
        assert_eq!(grown.relocation_epoch, 2);
        assert_ne!(ptr(STYLE_SLOT), style_addr);
        assert_eq!(ptr(STYLE_SLOT) as usize - ptr(FONT_SLOT) as usize, 1024);
        let preserved = unsafe { std::slice::from_raw_parts(ptr(STYLE_SLOT), 64) };
        assert!(preserved.iter().all(|&b| b == 0x3c));

        stage_ensure(STYLE_SLOT, 8).unwrap();
        let restaged = slot_layout();
        assert_eq!(restaged.used, [1024, 8, 0, 0]);
        assert_eq!(restaged.capacities, [1024, 64, 0, 0]);
        assert_eq!(restaged.total_bytes, 1088);
        assert_eq!(restaged.relocation_epoch, 2);
    });
}

#[test]
fn singleton_stage_ensure_fails_closed_at_64_mib_cap() {
    on_fresh_thread(|| {
        let before = slot_layout();
        assert_eq!(
            stage_ensure(FONT_SLOT, ARENA_MAX_BYTES + 1).unwrap_err(),
            ArenaError::OutOfMemory
        );
        assert_eq!(slot_layout(), before);
        assert_eq!(total_bytes(), 0);

        let p = stage_ensure(FONT_SLOT, ARENA_MAX_BYTES).unwrap();
        assert!(!p.is_null());
        assert_eq!(p as usize % SLOT_ALIGN, 0);
        assert_eq!(capacity(FONT_SLOT), ARENA_MAX_BYTES);
        assert_eq!(total_bytes(), ARENA_MAX_BYTES);
        let full = slot_layout();
        assert_eq!(
            stage_ensure(STYLE_SLOT, 1).unwrap_err(),
            ArenaError::OutOfMemory
        );
        assert_eq!(slot_layout(), full);
        assert_eq!(capacity(STYLE_SLOT), 0);
    });
}

#[test]
fn singleton_is_thread_local_and_isolated() {
    let first = std::thread::spawn(|| {
        assert_eq!(total_bytes(), 0);
        stage_ensure(FONT_SLOT, 128).unwrap();
        (total_bytes(), slot_layout())
    })
    .join()
    .unwrap();
    assert_eq!(first.0, 128);
    assert_eq!(first.1.capacities, [128, 0, 0, 0]);
    assert_eq!(first.1.used, [128, 0, 0, 0]);

    let second = std::thread::spawn(|| {
        assert_eq!(total_bytes(), 0);
        assert_eq!(slot_layout().capacities, [0, 0, 0, 0]);
        stage_ensure(STYLE_SLOT, 512).unwrap();
        total_bytes()
    })
    .join()
    .unwrap();
    assert_eq!(second, 512);
}
