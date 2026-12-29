use audit_arena::handoff::{
    count, desc, epoch, invalidate_owner, publish, publish_batch, release, reset_thread_for_test,
    resolve, validate, SegmentError, SegmentSpec, HANDOFF_MAX_SEGMENTS, KIND_FONT_ADVANCES,
    KIND_LAYOUT_GLYPHS, KIND_LAYOUT_LINES, KIND_LAYOUT_ROWS, KIND_STYLE_ROWS, KIND_STYLE_UST1,
    OWNER_NS_FONT, OWNER_NS_LAYOUT, OWNER_NS_RENDER, OWNER_NS_STYLE,
};
use audit_arena::ArenaSlot;

#[repr(align(64))]
struct Aligned64([u8; 128]);

fn fresh() {
    reset_thread_for_test();
}

fn filled(seed: u8) -> Aligned64 {
    let mut buf = Aligned64([0u8; 128]);
    for (i, byte) in buf.0.iter_mut().enumerate() {
        *byte = seed.wrapping_add(i as u8);
    }
    buf
}

fn style_spec(
    handle: u32,
    generation: u32,
    kind: u32,
    buf: &Aligned64,
    len: u32,
    align: u32,
) -> SegmentSpec {
    SegmentSpec::new(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        handle,
        generation,
        kind,
        buf.0.as_ptr(),
        len,
        align,
    )
}

#[test]
fn batch_publishes_segments_in_spec_order_with_consecutive_ids() {
    fresh();
    let buf = filled(0x11);
    let specs = [
        style_spec(7, 1, KIND_STYLE_ROWS, &buf, 32, 4),
        style_spec(7, 1, KIND_STYLE_UST1, &buf, 16, 4),
        SegmentSpec::new(
            ArenaSlot::Layout,
            OWNER_NS_LAYOUT,
            3,
            2,
            KIND_LAYOUT_ROWS,
            buf.0.as_ptr(),
            24,
            8,
        ),
    ];
    let ids = publish_batch(&specs).unwrap();
    assert_eq!(ids, vec![1, 2, 3]);
    assert_eq!(count(), 3);
    assert_eq!(epoch(), 1);
    for (id, s) in ids.iter().zip(specs.iter()) {
        let d = desc(*id).unwrap();
        assert_eq!(d.id, *id);
        assert_eq!(d.kind, s.kind);
        assert_eq!(d.slot, s.slot.index() as u32);
        assert_eq!(d.owner_handle, s.owner_handle);
        assert_eq!(d.owner_generation, s.owner_generation);
        assert_eq!(d.ptr, buf.0.as_ptr() as usize as u32);
        assert_eq!(d.len, s.len);
        assert_eq!(d.align, s.align);
        assert_eq!(
            resolve(*id, s.kind, s.len, s.align).unwrap(),
            &buf.0[..s.len as usize]
        );
        assert_eq!(validate(*id, s.kind, s.len, s.align), Ok(()));
    }
}

#[test]
fn empty_batch_is_a_noop() {
    fresh();
    let buf = filled(0x12);
    assert_eq!(publish_batch(&[]).unwrap(), Vec::<u32>::new());
    assert_eq!(count(), 0);
    assert_eq!(epoch(), 0);
    let id = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        1,
        1,
        KIND_STYLE_ROWS,
        buf.0.as_ptr(),
        8,
        4,
    )
    .unwrap();
    assert_eq!(id, 1);
    assert_eq!(count(), 1);
    assert_eq!(epoch(), 1);
    assert_eq!(publish_batch(&[]).unwrap(), Vec::<u32>::new());
    assert_eq!(count(), 1);
    assert_eq!(epoch(), 1);
    let next = publish_batch(&[style_spec(2, 1, KIND_STYLE_ROWS, &buf, 8, 4)]).unwrap();
    assert_eq!(next, vec![2], "empty batch consumed no ids");
}

#[test]
fn batch_replaces_owner_segments_and_retires_old_ids() {
    fresh();
    let buf = filled(0x13);
    let old_rows = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        1,
        1,
        KIND_STYLE_ROWS,
        buf.0.as_ptr(),
        16,
        4,
    )
    .unwrap();
    let old_ust1 = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        1,
        1,
        KIND_STYLE_UST1,
        buf.0.as_ptr(),
        8,
        4,
    )
    .unwrap();
    let other = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        2,
        1,
        KIND_STYLE_ROWS,
        buf.0.as_ptr(),
        8,
        4,
    )
    .unwrap();
    assert_eq!((old_rows, old_ust1, other), (1, 2, 3));
    assert_eq!(count(), 3);
    let epoch_before = epoch();
    let ids = publish_batch(&[
        style_spec(1, 2, KIND_STYLE_ROWS, &buf, 16, 4),
        style_spec(1, 2, KIND_STYLE_UST1, &buf, 8, 4),
    ])
    .unwrap();
    assert_eq!(ids, vec![4, 5]);
    assert_eq!(count(), 3);
    assert_eq!(epoch(), epoch_before + 1);
    for old in [old_rows, old_ust1] {
        assert_eq!(desc(old).unwrap_err(), SegmentError::StaleGeneration);
        assert_eq!(release(old).unwrap_err(), SegmentError::StaleGeneration);
    }
    assert_eq!(
        resolve(old_rows, KIND_STYLE_ROWS, 16, 4).unwrap_err(),
        SegmentError::StaleGeneration
    );
    assert_eq!(
        resolve(old_ust1, KIND_STYLE_UST1, 8, 4).unwrap_err(),
        SegmentError::StaleGeneration
    );
    assert_eq!(resolve(other, KIND_STYLE_ROWS, 8, 4).unwrap(), &buf.0[..8]);
    assert_eq!(desc(ids[0]).unwrap().owner_generation, 2);
    assert_eq!(desc(ids[0]).unwrap().kind, KIND_STYLE_ROWS);
    assert_eq!(desc(ids[0]).unwrap().len, 16);
    assert_eq!(desc(ids[1]).unwrap().owner_generation, 2);
    assert_eq!(desc(ids[1]).unwrap().kind, KIND_STYLE_UST1);
    assert_eq!(desc(ids[1]).unwrap().len, 8);
    assert_eq!(resolve(ids[0], KIND_STYLE_ROWS, 16, 4).unwrap(), &buf.0[..16]);
    assert_eq!(resolve(ids[1], KIND_STYLE_UST1, 8, 4).unwrap(), &buf.0[..8]);
}

#[test]
fn same_generation_batch_retires_prior_owner_kinds_not_in_batch() {
    fresh();
    let buf = filled(0x14);
    let rows = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        1,
        2,
        KIND_STYLE_ROWS,
        buf.0.as_ptr(),
        16,
        4,
    )
    .unwrap();
    let ust1 = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        1,
        2,
        KIND_STYLE_UST1,
        buf.0.as_ptr(),
        16,
        4,
    )
    .unwrap();
    let unrelated = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        2,
        2,
        KIND_STYLE_ROWS,
        buf.0.as_ptr(),
        16,
        4,
    )
    .unwrap();
    assert_eq!((rows, ust1, unrelated), (1, 2, 3));
    let ids = publish_batch(&[style_spec(1, 2, KIND_STYLE_ROWS, &buf, 16, 4)]).unwrap();
    assert_eq!(ids, vec![4]);
    assert_eq!(desc(rows).unwrap_err(), SegmentError::StaleGeneration);
    assert_eq!(desc(ust1).unwrap_err(), SegmentError::StaleGeneration);
    assert_eq!(desc(unrelated).unwrap().owner_generation, 2);
    assert_eq!(
        resolve(unrelated, KIND_STYLE_ROWS, 16, 4).unwrap(),
        &buf.0[..16]
    );
    assert_eq!(count(), 2);
    assert_eq!(desc(ids[0]).unwrap().kind, KIND_STYLE_ROWS);
}

#[test]
fn stale_generation_batch_fails_closed_with_zero_state_change() {
    fresh();
    let buf = filled(0x15);
    let old = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        1,
        3,
        KIND_STYLE_ROWS,
        buf.0.as_ptr(),
        16,
        4,
    )
    .unwrap();
    let other = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        2,
        1,
        KIND_STYLE_ROWS,
        buf.0.as_ptr(),
        8,
        4,
    )
    .unwrap();
    assert_eq!((old, other), (1, 2));
    let epoch_before = epoch();
    let before = desc(old).unwrap();
    let err = publish_batch(&[
        style_spec(1, 2, KIND_STYLE_ROWS, &buf, 16, 4),
        style_spec(2, 2, KIND_STYLE_ROWS, &buf, 8, 4),
    ])
    .unwrap_err();
    assert_eq!(err, SegmentError::StaleGeneration);
    assert_eq!(count(), 2);
    assert_eq!(epoch(), epoch_before);
    assert_eq!(desc(old).unwrap(), before);
    assert_eq!(resolve(old, KIND_STYLE_ROWS, 16, 4).unwrap(), &buf.0[..16]);
    assert_eq!(desc(other).unwrap().owner_generation, 1);
    assert_eq!(
        publish(
            ArenaSlot::Style,
            OWNER_NS_STYLE,
            3,
            1,
            KIND_STYLE_ROWS,
            buf.0.as_ptr(),
            8,
            4,
        )
        .unwrap(),
        3,
        "failed batch consumed no ids"
    );

    let ids = publish_batch(&[style_spec(1, 3, KIND_STYLE_UST1, &buf, 8, 4)]).unwrap();
    assert_eq!(ids, vec![4], "equal generation is allowed and replaces the owner set");
    assert_eq!(desc(old).unwrap_err(), SegmentError::StaleGeneration);
    assert_eq!(resolve(ids[0], KIND_STYLE_UST1, 8, 4).unwrap(), &buf.0[..8]);
    assert_eq!(count(), 3);
}

#[test]
fn mixed_generations_and_duplicate_kinds_fail_closed() {
    fresh();
    let buf = filled(0x16);
    for specs in [
        vec![
            style_spec(1, 2, KIND_STYLE_ROWS, &buf, 8, 4),
            style_spec(1, 3, KIND_STYLE_UST1, &buf, 8, 4),
        ],
        vec![
            style_spec(1, 3, KIND_STYLE_ROWS, &buf, 8, 4),
            style_spec(1, 2, KIND_STYLE_UST1, &buf, 8, 4),
        ],
    ] {
        assert_eq!(
            publish_batch(&specs).unwrap_err(),
            SegmentError::StaleGeneration,
            "mixed generations for one owner in a batch fail closed"
        );
    }
    assert_eq!(
        publish_batch(&[
            style_spec(1, 1, KIND_STYLE_ROWS, &buf, 8, 4),
            style_spec(1, 1, KIND_STYLE_ROWS, &buf, 8, 4),
        ])
        .unwrap_err(),
        SegmentError::InvalidArgument,
        "duplicate kind for one owner in a batch fails closed"
    );
    assert_eq!(count(), 0);
    assert_eq!(epoch(), 0);

    let ids = publish_batch(&[
        style_spec(1, 1, KIND_STYLE_ROWS, &buf, 8, 4),
        style_spec(2, 1, KIND_STYLE_ROWS, &buf, 8, 4),
        style_spec(1, 1, KIND_STYLE_UST1, &buf, 8, 4),
    ])
    .unwrap();
    assert_eq!(ids, vec![1, 2, 3], "same kind under different owners is allowed");
    assert_eq!(count(), 3);
    assert_eq!(epoch(), 1);
}

#[test]
fn partial_invalid_batch_leaves_prior_entries_intact() {
    fresh();
    let buf = filled(0x17);
    let base = buf.0.as_ptr();
    let prior = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        1,
        1,
        KIND_STYLE_ROWS,
        base,
        16,
        4,
    )
    .unwrap();
    let prior2 = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        2,
        1,
        KIND_STYLE_ROWS,
        base,
        8,
        4,
    )
    .unwrap();
    assert_eq!((prior, prior2), (1, 2));
    let epoch_before = epoch();
    let before = desc(prior).unwrap();
    let misaligned_ptr = (base as usize + 1) as *const u8;
    let invalid_specs: Vec<(SegmentSpec, SegmentError)> = vec![
        (
            SegmentSpec::new(ArenaSlot::Style, OWNER_NS_STYLE, 1, 2, 0, base, 16, 4),
            SegmentError::InvalidArgument,
        ),
        (
            SegmentSpec::new(ArenaSlot::Style, OWNER_NS_STYLE, 1, 2, 13, base, 16, 4),
            SegmentError::InvalidArgument,
        ),
        (
            SegmentSpec::new(ArenaSlot::Style, 4, 1, 2, KIND_STYLE_ROWS, base, 16, 4),
            SegmentError::InvalidOwner,
        ),
        (
            SegmentSpec::new(ArenaSlot::Style, OWNER_NS_STYLE, 0, 2, KIND_STYLE_ROWS, base, 16, 4),
            SegmentError::InvalidOwner,
        ),
        (style_spec(1, 2, KIND_STYLE_ROWS, &buf, 16, 0), SegmentError::Misaligned),
        (style_spec(1, 2, KIND_STYLE_ROWS, &buf, 16, 3), SegmentError::Misaligned),
        (style_spec(1, 2, KIND_STYLE_ROWS, &buf, 16, 65), SegmentError::Misaligned),
        (
            SegmentSpec::new(
                ArenaSlot::Style,
                OWNER_NS_STYLE,
                1,
                2,
                KIND_STYLE_ROWS,
                misaligned_ptr,
                16,
                4,
            ),
            SegmentError::Misaligned,
        ),
        (
            SegmentSpec::new(
                ArenaSlot::Style,
                OWNER_NS_STYLE,
                1,
                2,
                KIND_STYLE_ROWS,
                std::ptr::null(),
                16,
                4,
            ),
            SegmentError::InvalidArgument,
        ),
        (
            SegmentSpec::new(ArenaSlot::Style, OWNER_NS_STYLE, 1, 2, KIND_STYLE_ROWS, base, 0, 4),
            SegmentError::InvalidArgument,
        ),
        (
            SegmentSpec::new(
                ArenaSlot::Style,
                OWNER_NS_STYLE,
                1,
                2,
                KIND_STYLE_ROWS,
                usize::MAX as *const u8,
                2,
                1,
            ),
            SegmentError::InvalidArgument,
        ),
    ];
    for (bad, expected) in invalid_specs {
        let batch = [style_spec(1, 2, KIND_STYLE_ROWS, &buf, 16, 4), bad];
        let err = publish_batch(&batch).unwrap_err();
        assert_eq!(err, expected);
        assert_eq!(count(), 2, "error {err:?}");
        assert_eq!(epoch(), epoch_before, "error {err:?}");
        assert_eq!(desc(prior).unwrap(), before);
        assert_eq!(resolve(prior, KIND_STYLE_ROWS, 16, 4).unwrap(), &buf.0[..16]);
        assert_eq!(desc(prior2).unwrap().id, prior2);
    }

    let stale_then_bad = [
        style_spec(1, 0, KIND_STYLE_UST1, &buf, 16, 4),
        SegmentSpec::new(ArenaSlot::Style, OWNER_NS_STYLE, 1, 2, 0, base, 16, 4),
    ];
    assert_eq!(
        publish_batch(&stale_then_bad).unwrap_err(),
        SegmentError::InvalidArgument,
        "static validation of every spec runs before generation checks"
    );
    let two_bad = [
        SegmentSpec::new(ArenaSlot::Style, OWNER_NS_STYLE, 1, 2, 0, base, 16, 4),
        SegmentSpec::new(ArenaSlot::Style, 99, 1, 2, KIND_STYLE_ROWS, base, 16, 4),
    ];
    assert_eq!(publish_batch(&two_bad).unwrap_err(), SegmentError::InvalidArgument);
    let two_bad_rev = [
        SegmentSpec::new(ArenaSlot::Style, 99, 1, 2, KIND_STYLE_ROWS, base, 16, 4),
        SegmentSpec::new(ArenaSlot::Style, OWNER_NS_STYLE, 1, 2, 0, base, 16, 4),
    ];
    assert_eq!(publish_batch(&two_bad_rev).unwrap_err(), SegmentError::InvalidOwner);
    assert_eq!(count(), 2);
    assert_eq!(epoch(), epoch_before);

    let next = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        3,
        1,
        KIND_STYLE_ROWS,
        base,
        8,
        4,
    )
    .unwrap();
    assert_eq!(next, 3, "failed batches consumed no ids");
}

#[test]
fn capacity_reclaim_and_table_full_atomicity() {
    fresh();
    let buf = filled(0x18);
    for handle in 1..=HANDOFF_MAX_SEGMENTS as u32 {
        let id = publish(
            ArenaSlot::Style,
            OWNER_NS_STYLE,
            handle,
            1,
            KIND_STYLE_ROWS,
            buf.0.as_ptr(),
            8,
            4,
        )
        .unwrap();
        assert_eq!(id, handle);
    }
    assert_eq!(count(), 64);
    let epoch_before = epoch();

    assert_eq!(
        publish_batch(&[style_spec(100, 1, KIND_STYLE_ROWS, &buf, 8, 4)]).unwrap_err(),
        SegmentError::TableFullOrOom
    );
    assert_eq!(
        publish_batch(&[
            style_spec(1, 2, KIND_STYLE_ROWS, &buf, 8, 4),
            style_spec(1, 2, KIND_STYLE_UST1, &buf, 8, 4),
        ])
        .unwrap_err(),
        SegmentError::TableFullOrOom,
        "replacing one live segment with two exceeds the 64-entry table"
    );
    assert_eq!(count(), 64);
    assert_eq!(epoch(), epoch_before);
    for handle in 1..=64u32 {
        assert_eq!(resolve(handle, KIND_STYLE_ROWS, 8, 4).unwrap(), &buf.0[..8]);
        assert_eq!(desc(handle).unwrap().owner_generation, 1);
    }

    let ids = publish_batch(&[style_spec(1, 2, KIND_STYLE_ROWS, &buf, 8, 4)]).unwrap();
    assert_eq!(ids, vec![65]);
    assert_eq!(count(), 64);
    assert_eq!(epoch(), epoch_before + 1);
    assert_eq!(
        desc(1).unwrap_err(),
        SegmentError::InvalidId,
        "the replaced owner slot was recycled for the new segment"
    );
    assert_eq!(desc(65).unwrap().owner_generation, 2);
    assert_eq!(resolve(65, KIND_STYLE_ROWS, 8, 4).unwrap(), &buf.0[..8]);
    assert_eq!(desc(2).unwrap().owner_generation, 1);

    let epoch_after = epoch();
    assert_eq!(
        publish_batch(&[style_spec(101, 1, KIND_STYLE_ROWS, &buf, 8, 4)]).unwrap_err(),
        SegmentError::TableFullOrOom
    );
    assert_eq!(count(), 64);
    assert_eq!(epoch(), epoch_after);
}

#[test]
fn batch_reclaims_replaced_owner_entries_and_stale_tombstones() {
    fresh();
    let buf = filled(0x19);
    for handle in 1..=64u32 {
        publish(
            ArenaSlot::Style,
            OWNER_NS_STYLE,
            handle,
            1,
            KIND_STYLE_ROWS,
            buf.0.as_ptr(),
            8,
            4,
        )
        .unwrap();
    }
    assert_eq!(invalidate_owner(ArenaSlot::Style, 64), 1);
    assert_eq!(count(), 63);
    let ids = publish_batch(&[
        style_spec(1, 2, KIND_STYLE_ROWS, &buf, 8, 4),
        style_spec(1, 2, KIND_STYLE_UST1, &buf, 8, 4),
    ])
    .unwrap();
    assert_eq!(ids, vec![65, 66]);
    assert_eq!(count(), 64);
    assert_eq!(
        desc(1).unwrap_err(),
        SegmentError::InvalidId,
        "retired owner 1 entry (oldest id) was recycled"
    );
    assert_eq!(
        desc(64).unwrap_err(),
        SegmentError::InvalidId,
        "pre-existing stale tombstone id 64 was recycled next"
    );
    assert_eq!(desc(65).unwrap().owner_handle, 1);
    assert_eq!(desc(65).unwrap().kind, KIND_STYLE_ROWS);
    assert_eq!(desc(66).unwrap().owner_handle, 1);
    assert_eq!(desc(66).unwrap().kind, KIND_STYLE_UST1);
    assert_eq!(resolve(65, KIND_STYLE_ROWS, 8, 4).unwrap(), &buf.0[..8]);
    assert_eq!(resolve(66, KIND_STYLE_UST1, 8, 4).unwrap(), &buf.0[..8]);
    for handle in 2..=63u32 {
        assert_eq!(resolve(handle, KIND_STYLE_ROWS, 8, 4).unwrap(), &buf.0[..8]);
    }
}

#[test]
fn batch_prefers_empty_slots_and_keeps_unrelated_stale_tombstones() {
    fresh();
    let buf = filled(0x1a);
    let first = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        1,
        1,
        KIND_STYLE_ROWS,
        buf.0.as_ptr(),
        8,
        4,
    )
    .unwrap();
    assert_eq!(invalidate_owner(ArenaSlot::Style, 1), 1);
    let ids = publish_batch(&[
        style_spec(2, 1, KIND_STYLE_ROWS, &buf, 8, 4),
        style_spec(2, 1, KIND_STYLE_UST1, &buf, 8, 4),
    ])
    .unwrap();
    assert_eq!(ids, vec![2, 3]);
    assert_eq!(
        desc(first).unwrap_err(),
        SegmentError::StaleGeneration,
        "empty slots are used before stale tombstones, matching publish()"
    );
    assert_eq!(count(), 2);
    assert_eq!(resolve(2, KIND_STYLE_ROWS, 8, 4).unwrap(), &buf.0[..8]);
    assert_eq!(resolve(3, KIND_STYLE_UST1, 8, 4).unwrap(), &buf.0[..8]);
}

#[test]
fn batch_owner_scope_is_slot_namespace_and_handle() {
    fresh();
    let buf = filled(0x1b);
    let layout_h5 = publish(
        ArenaSlot::Layout,
        OWNER_NS_LAYOUT,
        5,
        1,
        KIND_LAYOUT_ROWS,
        buf.0.as_ptr(),
        8,
        4,
    )
    .unwrap();
    let style_h5 = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        5,
        1,
        KIND_STYLE_ROWS,
        buf.0.as_ptr(),
        8,
        4,
    )
    .unwrap();
    let render_h5 = publish(
        ArenaSlot::Render,
        OWNER_NS_RENDER,
        5,
        1,
        KIND_LAYOUT_LINES,
        buf.0.as_ptr(),
        8,
        4,
    )
    .unwrap();
    let style_ns_layout_h6 = publish(
        ArenaSlot::Style,
        OWNER_NS_LAYOUT,
        6,
        1,
        KIND_STYLE_ROWS,
        buf.0.as_ptr(),
        8,
        4,
    )
    .unwrap();
    let style_ns_style_h6 = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        6,
        1,
        KIND_STYLE_ROWS,
        buf.0.as_ptr(),
        8,
        4,
    )
    .unwrap();
    assert_eq!(count(), 5);
    let ids = publish_batch(&[
        style_spec(5, 2, KIND_STYLE_ROWS, &buf, 8, 4),
        style_spec(6, 2, KIND_STYLE_ROWS, &buf, 8, 4),
    ])
    .unwrap();
    assert_eq!(ids, vec![6, 7]);
    assert_eq!(desc(style_h5).unwrap_err(), SegmentError::StaleGeneration);
    assert_eq!(desc(style_ns_style_h6).unwrap_err(), SegmentError::StaleGeneration);
    assert_eq!(desc(layout_h5).unwrap().id, layout_h5);
    assert_eq!(desc(render_h5).unwrap().id, render_h5);
    assert_eq!(desc(style_ns_layout_h6).unwrap().id, style_ns_layout_h6);
    assert_eq!(resolve(layout_h5, KIND_LAYOUT_ROWS, 8, 4).unwrap(), &buf.0[..8]);
    assert_eq!(resolve(render_h5, KIND_LAYOUT_LINES, 8, 4).unwrap(), &buf.0[..8]);
    assert_eq!(
        resolve(style_ns_layout_h6, KIND_STYLE_ROWS, 8, 4).unwrap(),
        &buf.0[..8]
    );
    assert_eq!(count(), 5);
}

#[test]
fn batch_font_global_owner_handle_zero_and_zero_length_segments() {
    fresh();
    let buf = filled(0x1c);
    let font_id = publish_batch(&[SegmentSpec::new(
        ArenaSlot::Font,
        OWNER_NS_FONT,
        0,
        1,
        KIND_FONT_ADVANCES,
        buf.0.as_ptr(),
        8,
        4,
    )])
    .unwrap();
    assert_eq!(font_id, vec![1]);
    assert_eq!(desc(1).unwrap().slot, 0);
    assert_eq!(desc(1).unwrap().owner_handle, 0);
    let epoch_before = epoch();
    assert_eq!(
        publish_batch(&[SegmentSpec::new(
            ArenaSlot::Style,
            OWNER_NS_STYLE,
            0,
            1,
            KIND_STYLE_ROWS,
            buf.0.as_ptr(),
            8,
            4,
        )])
        .unwrap_err(),
        SegmentError::InvalidOwner
    );
    assert_eq!(count(), 1);
    assert_eq!(epoch(), epoch_before);

    let zero_ids = publish_batch(&[
        SegmentSpec::new(
            ArenaSlot::Style,
            OWNER_NS_STYLE,
            2,
            1,
            KIND_STYLE_ROWS,
            std::ptr::null(),
            0,
            1,
        ),
        SegmentSpec::new(
            ArenaSlot::Style,
            OWNER_NS_STYLE,
            2,
            1,
            KIND_STYLE_UST1,
            std::ptr::null(),
            0,
            4,
        ),
    ])
    .unwrap();
    assert_eq!(zero_ids, vec![2, 3]);
    let d0 = desc(zero_ids[0]).unwrap();
    assert_eq!((d0.ptr, d0.len, d0.align), (0, 0, 1));
    let d1 = desc(zero_ids[1]).unwrap();
    assert_eq!((d1.ptr, d1.len, d1.align), (0, 0, 4));
    assert_eq!(resolve(zero_ids[0], KIND_STYLE_ROWS, 0, 1).unwrap(), &[] as &[u8]);
    assert_eq!(resolve(zero_ids[1], KIND_STYLE_UST1, 0, 4).unwrap(), &[] as &[u8]);
    assert_eq!(validate(zero_ids[0], KIND_STYLE_ROWS, 0, 1), Ok(()));
    assert_eq!(
        validate(zero_ids[0], KIND_STYLE_ROWS, 0, 4).unwrap_err(),
        SegmentError::Misaligned
    );
    assert_eq!(
        publish_batch(&[SegmentSpec::new(
            ArenaSlot::Style,
            OWNER_NS_STYLE,
            3,
            1,
            KIND_STYLE_ROWS,
            buf.0.as_ptr(),
            0,
            4,
        )])
        .unwrap_err(),
        SegmentError::InvalidArgument
    );
    assert_eq!(count(), 3);
}

#[test]
fn monotonic_ids_and_single_use_release_preserved_across_batches() {
    fresh();
    let buf = filled(0x1d);
    let ids = publish_batch(&[
        style_spec(1, 1, KIND_STYLE_ROWS, &buf, 8, 4),
        style_spec(1, 1, KIND_STYLE_UST1, &buf, 8, 4),
    ])
    .unwrap();
    assert_eq!(ids, vec![1, 2]);
    release(2).unwrap();
    assert_eq!(release(2).unwrap_err(), SegmentError::InvalidId);
    assert_eq!(desc(2).unwrap_err(), SegmentError::InvalidId);
    assert_eq!(
        resolve(2, KIND_STYLE_UST1, 8, 4).unwrap_err(),
        SegmentError::InvalidId
    );
    let ids2 = publish_batch(&[style_spec(2, 1, KIND_STYLE_ROWS, &buf, 8, 4)]).unwrap();
    assert_eq!(ids2, vec![3], "ids stay monotonic across batches and releases");
    assert_eq!(count(), 2);
    assert_eq!(resolve(1, KIND_STYLE_ROWS, 8, 4).unwrap(), &buf.0[..8]);
    assert_eq!(resolve(3, KIND_STYLE_ROWS, 8, 4).unwrap(), &buf.0[..8]);
}

#[test]
fn mixed_owner_batch_is_atomic_on_generation_and_commits_once() {
    fresh();
    let buf = filled(0x1e);
    let owner2_old = publish(
        ArenaSlot::Layout,
        OWNER_NS_LAYOUT,
        2,
        5,
        KIND_LAYOUT_ROWS,
        buf.0.as_ptr(),
        8,
        4,
    )
    .unwrap();
    let owner1_old = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        1,
        1,
        KIND_STYLE_ROWS,
        buf.0.as_ptr(),
        8,
        4,
    )
    .unwrap();
    assert_eq!((owner2_old, owner1_old), (1, 2));
    let epoch_before = epoch();
    let err = publish_batch(&[
        style_spec(1, 2, KIND_STYLE_ROWS, &buf, 8, 4),
        SegmentSpec::new(
            ArenaSlot::Layout,
            OWNER_NS_LAYOUT,
            2,
            4,
            KIND_LAYOUT_ROWS,
            buf.0.as_ptr(),
            8,
            4,
        ),
    ])
    .unwrap_err();
    assert_eq!(err, SegmentError::StaleGeneration);
    assert_eq!(count(), 2);
    assert_eq!(epoch(), epoch_before);
    assert_eq!(desc(owner1_old).unwrap().owner_generation, 1);
    assert_eq!(desc(owner2_old).unwrap().owner_generation, 5);
    assert_eq!(
        resolve(owner1_old, KIND_STYLE_ROWS, 8, 4).unwrap(),
        &buf.0[..8]
    );

    let ids = publish_batch(&[
        style_spec(1, 2, KIND_STYLE_ROWS, &buf, 8, 4),
        SegmentSpec::new(
            ArenaSlot::Layout,
            OWNER_NS_LAYOUT,
            2,
            6,
            KIND_LAYOUT_ROWS,
            buf.0.as_ptr(),
            8,
            4,
        ),
    ])
    .unwrap();
    assert_eq!(ids, vec![3, 4]);
    assert_eq!(count(), 2);
    assert_eq!(epoch(), epoch_before + 1, "a multi-segment batch bumps epoch once");
    assert_eq!(desc(owner1_old).unwrap_err(), SegmentError::StaleGeneration);
    assert_eq!(desc(owner2_old).unwrap_err(), SegmentError::StaleGeneration);
    assert_eq!(resolve(3, KIND_STYLE_ROWS, 8, 4).unwrap(), &buf.0[..8]);
    assert_eq!(resolve(4, KIND_LAYOUT_ROWS, 8, 4).unwrap(), &buf.0[..8]);
    assert_eq!(desc(3).unwrap().slot, ArenaSlot::Style.index() as u32);
    assert_eq!(desc(4).unwrap().slot, ArenaSlot::Layout.index() as u32);
    assert_eq!(desc(3).unwrap().kind, KIND_STYLE_ROWS);
    assert_eq!(desc(4).unwrap().kind, KIND_LAYOUT_ROWS);
}

#[test]
fn batch_allows_multiple_zero_length_kinds_and_mixed_lengths() {
    fresh();
    let buf = filled(0x1f);
    let ids = publish_batch(&[
        style_spec(1, 1, KIND_STYLE_ROWS, &buf, 24, 4),
        SegmentSpec::new(
            ArenaSlot::Style,
            OWNER_NS_STYLE,
            1,
            1,
            KIND_LAYOUT_GLYPHS,
            std::ptr::null(),
            0,
            8,
        ),
    ])
    .unwrap();
    assert_eq!(ids, vec![1, 2]);
    assert_eq!(resolve(ids[0], KIND_STYLE_ROWS, 24, 4).unwrap(), &buf.0[..24]);
    assert_eq!(
        resolve(ids[1], KIND_LAYOUT_GLYPHS, 0, 8).unwrap(),
        &[] as &[u8]
    );
    assert_eq!(count(), 2);
}
