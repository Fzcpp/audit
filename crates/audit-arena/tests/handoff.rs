use audit_arena::handoff::{
    count, desc, epoch, invalidate_all, invalidate_owner, kind_name, ptr, publish, release,
    reset_thread_for_test, resolve, validate, SegmentDesc, SegmentError, HANDOFF_MAX_ALIGN,
    HANDOFF_MAX_SEGMENTS, KIND_FONT_ADVANCES, KIND_LAYOUT_CHILDREN, KIND_LAYOUT_CLIP_WORDS,
    KIND_LAYOUT_GLYPHS, KIND_LAYOUT_LINES, KIND_LAYOUT_PSEUDO, KIND_LAYOUT_ROWS,
    KIND_LAYOUT_STICKY, KIND_LAYOUT_TEXT_OUT, KIND_LAYOUT_TREE_LINKS, KIND_STYLE_ROWS,
    KIND_STYLE_UST1, OWNER_NS_FONT, OWNER_NS_LAYOUT, OWNER_NS_RENDER, OWNER_NS_STYLE,
    SEGMENT_DESC_BYTES,
};
use audit_arena::ArenaSlot;

#[repr(align(64))]
struct Aligned64([u8; 128]);

fn fresh() {
    reset_thread_for_test();
}

fn aligned64_filled(seed: u8) -> Aligned64 {
    let mut buf = Aligned64([0u8; 128]);
    for (i, byte) in buf.0.iter_mut().enumerate() {
        *byte = seed.wrapping_add(i as u8);
    }
    buf
}

fn publish_style(handle: u32, generation: u32, kind: u32, buf: &Aligned64, len: u32, align: u32) -> Result<u32, SegmentError> {
    publish(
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
fn descriptor_is_32_bytes_of_8_le_u32_words() {
    fresh();
    assert_eq!(SEGMENT_DESC_BYTES, 32);
    assert_eq!(std::mem::size_of::<SegmentDesc>(), 32);
    assert_eq!(std::mem::align_of::<SegmentDesc>(), 4);
    assert_eq!(HANDOFF_MAX_SEGMENTS, 64);
    assert_eq!(HANDOFF_MAX_ALIGN, 64);

    let buf = aligned64_filled(0x10);
    let id = publish(
        ArenaSlot::Layout,
        OWNER_NS_LAYOUT,
        7,
        3,
        KIND_LAYOUT_LINES,
        buf.0.as_ptr(),
        16,
        4,
    )
    .unwrap();
    assert_eq!(id, 1);
    let d = desc(id).unwrap();
    assert_eq!(d.id, 1);
    assert_eq!(d.kind, KIND_LAYOUT_LINES);
    assert_eq!(d.slot, 2);
    assert_eq!(d.slot_enum(), Some(ArenaSlot::Layout));
    assert_eq!(d.owner_handle, 7);
    assert_eq!(d.owner_generation, 3);
    assert_eq!(d.ptr, buf.0.as_ptr() as usize as u32);
    assert_eq!(d.len, 16);
    assert_eq!(d.align, 4);

    let bytes = d.to_le_bytes();
    assert_eq!(bytes.len(), 32);
    assert_eq!(&bytes[0..4], &1u32.to_le_bytes());
    assert_eq!(&bytes[4..8], &KIND_LAYOUT_LINES.to_le_bytes());
    assert_eq!(&bytes[8..12], &2u32.to_le_bytes());
    assert_eq!(&bytes[12..16], &7u32.to_le_bytes());
    assert_eq!(&bytes[16..20], &3u32.to_le_bytes());
    assert_eq!(&bytes[20..24], &(buf.0.as_ptr() as usize as u32).to_le_bytes());
    assert_eq!(&bytes[24..28], &16u32.to_le_bytes());
    assert_eq!(&bytes[28..32], &4u32.to_le_bytes());
    assert_eq!(SegmentDesc::from_le_bytes(bytes), d);
}

#[test]
fn lifecycle_publish_desc_resolve_release() {
    fresh();
    assert_eq!(count(), 0);
    let buf = aligned64_filled(0x20);
    let id = publish_style(1, 1, KIND_STYLE_ROWS, &buf, 24, 4).unwrap();
    assert_eq!(id, 1);
    assert_eq!(count(), 1);
    let d = desc(id).unwrap();
    assert_eq!(d.len, 24);
    let resolved = resolve(id, KIND_STYLE_ROWS, 24, 4).unwrap();
    assert_eq!(resolved, &buf.0[..24]);
    assert_eq!(validate(id, KIND_STYLE_ROWS, 24, 4), Ok(()));
    assert_eq!(ptr(id).unwrap(), buf.0.as_ptr());

    release(id).unwrap();
    assert_eq!(count(), 0);
    assert_eq!(resolve(id, KIND_STYLE_ROWS, 24, 4).unwrap_err(), SegmentError::InvalidId);
    assert_eq!(desc(id).unwrap_err(), SegmentError::InvalidId);
    assert_eq!(ptr(id).unwrap_err(), SegmentError::InvalidId);
    assert_eq!(validate(id, KIND_STYLE_ROWS, 24, 4).unwrap_err(), SegmentError::InvalidId);
    assert_eq!(release(id).unwrap_err(), SegmentError::InvalidId);

    let id2 = publish_style(1, 1, KIND_STYLE_ROWS, &buf, 24, 4).unwrap();
    assert_eq!(id2, 2, "ids are monotonic and never reused after release");
    assert_eq!(count(), 1);
}

#[test]
fn all_twelve_kinds_publish_resolve_and_invalid_kind_fails() {
    fresh();
    let buf = aligned64_filled(0x30);
    let kinds = [
        KIND_STYLE_ROWS,
        KIND_STYLE_UST1,
        KIND_LAYOUT_ROWS,
        KIND_LAYOUT_LINES,
        KIND_LAYOUT_GLYPHS,
        KIND_LAYOUT_TEXT_OUT,
        KIND_FONT_ADVANCES,
        KIND_LAYOUT_STICKY,
        KIND_LAYOUT_PSEUDO,
        KIND_LAYOUT_CLIP_WORDS,
        KIND_LAYOUT_TREE_LINKS,
        KIND_LAYOUT_CHILDREN,
    ];
    assert_eq!(kinds, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    let mut ids = Vec::new();
    for (i, &kind) in kinds.iter().enumerate() {
        assert_ne!(kind_name(kind), "UNKNOWN");
        let id = publish_style(1, 1, kind, &buf, 32, 4).unwrap();
        assert_eq!(id, i as u32 + 1);
        ids.push(id);
        assert_eq!(desc(id).unwrap().kind, kind);
        assert_eq!(resolve(id, kind, 32, 4).unwrap(), &buf.0[..32]);
    }
    assert_eq!(count(), 12);
    assert_eq!(kind_name(0), "UNKNOWN");
    assert_eq!(kind_name(13), "UNKNOWN");

    let epoch_before = epoch();
    for bad in [0u32, 13, 99, u32::MAX] {
        assert_eq!(
            publish_style(2, 1, bad, &buf, 8, 4).unwrap_err(),
            SegmentError::InvalidArgument
        );
    }
    assert_eq!(count(), 12);
    assert_eq!(epoch(), epoch_before);

    assert_eq!(
        resolve(ids[0], KIND_STYLE_UST1, 32, 4).unwrap_err(),
        SegmentError::KindMismatch
    );
    assert_eq!(
        validate(ids[0], KIND_LAYOUT_ROWS, 32, 4).unwrap_err(),
        SegmentError::KindMismatch
    );
}

#[test]
fn slots_are_recorded_and_invalidate_all_is_slot_scoped() {
    fresh();
    let buf = aligned64_filled(0x40);
    let font = publish(
        ArenaSlot::Font,
        OWNER_NS_FONT,
        0,
        1,
        KIND_FONT_ADVANCES,
        buf.0.as_ptr(),
        8,
        4,
    )
    .unwrap();
    let style = publish(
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
    let layout = publish(
        ArenaSlot::Layout,
        OWNER_NS_LAYOUT,
        2,
        1,
        KIND_LAYOUT_ROWS,
        buf.0.as_ptr(),
        8,
        4,
    )
    .unwrap();
    let render = publish(
        ArenaSlot::Render,
        OWNER_NS_RENDER,
        3,
        1,
        KIND_LAYOUT_TREE_LINKS,
        buf.0.as_ptr(),
        8,
        4,
    )
    .unwrap();
    assert_eq!(desc(font).unwrap().slot, 0);
    assert_eq!(desc(style).unwrap().slot, 1);
    assert_eq!(desc(layout).unwrap().slot, 2);
    assert_eq!(desc(render).unwrap().slot, 3);
    assert_eq!(count(), 4);

    let epoch_before = epoch();
    assert_eq!(invalidate_all(ArenaSlot::Layout), 1);
    assert_eq!(epoch(), epoch_before + 1);
    assert_eq!(count(), 3);
    assert_eq!(
        resolve(layout, KIND_LAYOUT_ROWS, 8, 4).unwrap_err(),
        SegmentError::StaleEpoch
    );
    assert_eq!(desc(layout).unwrap_err(), SegmentError::StaleEpoch);
    assert_eq!(ptr(layout).unwrap_err(), SegmentError::StaleEpoch);
    assert_eq!(release(layout).unwrap_err(), SegmentError::StaleEpoch);
    assert_eq!(invalidate_all(ArenaSlot::Layout), 0);
    assert_eq!(epoch(), epoch_before + 1);

    assert_eq!(resolve(font, KIND_FONT_ADVANCES, 8, 4).unwrap(), &buf.0[..8]);
    assert_eq!(resolve(style, KIND_STYLE_ROWS, 8, 4).unwrap(), &buf.0[..8]);
    assert_eq!(
        resolve(render, KIND_LAYOUT_TREE_LINKS, 8, 4).unwrap(),
        &buf.0[..8]
    );
}

#[test]
fn invalidate_owner_is_owner_and_slot_scoped() {
    fresh();
    let buf = aligned64_filled(0x50);
    let a = publish_style(7, 1, KIND_STYLE_ROWS, &buf, 8, 4).unwrap();
    let b = publish_style(7, 1, KIND_STYLE_UST1, &buf, 8, 4).unwrap();
    let c = publish_style(8, 1, KIND_STYLE_ROWS, &buf, 8, 4).unwrap();
    let d = publish(
        ArenaSlot::Layout,
        OWNER_NS_LAYOUT,
        7,
        1,
        KIND_LAYOUT_ROWS,
        buf.0.as_ptr(),
        8,
        4,
    )
    .unwrap();
    let e = publish(
        ArenaSlot::Font,
        OWNER_NS_FONT,
        0,
        1,
        KIND_FONT_ADVANCES,
        buf.0.as_ptr(),
        8,
        4,
    )
    .unwrap();
    assert_eq!(count(), 5);

    let epoch_before = epoch();
    assert_eq!(invalidate_owner(ArenaSlot::Style, 7), 2);
    assert_eq!(epoch(), epoch_before + 1);
    assert_eq!(count(), 3);
    for id in [a, b] {
        assert_eq!(
            resolve(id, desc(id).map(|x| x.kind).unwrap_or(0), 8, 4).unwrap_err(),
            SegmentError::StaleGeneration
        );
    }
    assert_eq!(resolve(a, KIND_STYLE_ROWS, 8, 4).unwrap_err(), SegmentError::StaleGeneration);
    assert_eq!(resolve(b, KIND_STYLE_UST1, 8, 4).unwrap_err(), SegmentError::StaleGeneration);
    assert_eq!(desc(a).unwrap_err(), SegmentError::StaleGeneration);
    assert_eq!(release(a).unwrap_err(), SegmentError::StaleGeneration);
    assert_eq!(resolve(c, KIND_STYLE_ROWS, 8, 4).unwrap(), &buf.0[..8]);
    assert_eq!(resolve(d, KIND_LAYOUT_ROWS, 8, 4).unwrap(), &buf.0[..8]);
    assert_eq!(resolve(e, KIND_FONT_ADVANCES, 8, 4).unwrap(), &buf.0[..8]);

    assert_eq!(invalidate_owner(ArenaSlot::Style, 7), 0);
    assert_eq!(invalidate_owner(ArenaSlot::Style, 999), 0);
    assert_eq!(epoch(), epoch_before + 1);

    assert_eq!(invalidate_owner(ArenaSlot::Layout, 7), 1);
    assert_eq!(resolve(d, KIND_LAYOUT_ROWS, 8, 4).unwrap_err(), SegmentError::StaleGeneration);
    assert_eq!(resolve(e, KIND_FONT_ADVANCES, 8, 4).unwrap(), &buf.0[..8]);
    assert_eq!(invalidate_owner(ArenaSlot::Style, 8), 1);
    assert_eq!(count(), 1);
}

#[test]
fn generation_staleness_and_republish_semantics() {
    fresh();
    let buf = aligned64_filled(0x60);
    let id1 = publish_style(5, 1, KIND_STYLE_ROWS, &buf, 16, 4).unwrap();
    assert_eq!(id1, 1);

    let id2 = publish_style(5, 2, KIND_STYLE_ROWS, &buf, 16, 4).unwrap();
    assert_eq!(id2, 2);
    assert_eq!(resolve(id1, KIND_STYLE_ROWS, 16, 4).unwrap_err(), SegmentError::StaleGeneration);
    assert_eq!(desc(id1).unwrap_err(), SegmentError::StaleGeneration);
    assert_eq!(resolve(id2, KIND_STYLE_ROWS, 16, 4).unwrap(), &buf.0[..16]);
    assert_eq!(count(), 1);

    let epoch_before = epoch();
    assert_eq!(
        publish_style(5, 1, KIND_STYLE_ROWS, &buf, 16, 4).unwrap_err(),
        SegmentError::StaleGeneration
    );
    assert_eq!(epoch(), epoch_before);
    assert_eq!(count(), 1);
    assert_eq!(resolve(id2, KIND_STYLE_ROWS, 16, 4).unwrap(), &buf.0[..16]);

    let id3 = publish_style(5, 2, KIND_STYLE_ROWS, &buf, 16, 4).unwrap();
    assert_eq!(id3, 3);
    assert_eq!(resolve(id2, KIND_STYLE_ROWS, 16, 4).unwrap_err(), SegmentError::StaleGeneration);
    assert_eq!(resolve(id3, KIND_STYLE_ROWS, 16, 4).unwrap(), &buf.0[..16]);

    let id4 = publish_style(5, 2, KIND_STYLE_UST1, &buf, 16, 4).unwrap();
    assert_eq!(id4, 4);
    assert_eq!(resolve(id3, KIND_STYLE_ROWS, 16, 4).unwrap(), &buf.0[..16]);
    assert_eq!(resolve(id4, KIND_STYLE_UST1, 16, 4).unwrap(), &buf.0[..16]);
    assert_eq!(count(), 2);

    let id5 = publish_style(5, 3, KIND_STYLE_ROWS, &buf, 16, 4).unwrap();
    assert_eq!(id5, 5);
    assert_eq!(resolve(id3, KIND_STYLE_ROWS, 16, 4).unwrap_err(), SegmentError::StaleGeneration);
    assert_eq!(resolve(id4, KIND_STYLE_UST1, 16, 4).unwrap_err(), SegmentError::StaleGeneration);
    assert_eq!(resolve(id5, KIND_STYLE_ROWS, 16, 4).unwrap(), &buf.0[..16]);
    assert_eq!(count(), 1);

    assert_eq!(invalidate_owner(ArenaSlot::Style, 5), 1);
    assert_eq!(count(), 0);
    let id6 = publish_style(5, 0, KIND_STYLE_ROWS, &buf, 16, 4).unwrap();
    assert_eq!(id6, 6);
    assert_eq!(resolve(id6, KIND_STYLE_ROWS, 16, 4).unwrap(), &buf.0[..16]);
    assert_eq!(resolve(id5, KIND_STYLE_ROWS, 16, 4).unwrap_err(), SegmentError::StaleGeneration);
}

#[test]
fn invalid_owner_fails_closed() {
    fresh();
    let buf = aligned64_filled(0x70);
    let epoch_before = epoch();
    for bad_ns in [4u32, 7, 100, u32::MAX] {
        assert_eq!(
            publish(ArenaSlot::Style, bad_ns, 1, 1, KIND_STYLE_ROWS, buf.0.as_ptr(), 8, 4).unwrap_err(),
            SegmentError::InvalidOwner
        );
    }
    for slot in [ArenaSlot::Style, ArenaSlot::Layout, ArenaSlot::Render] {
        let ns = slot.index() as u32;
        assert_eq!(
            publish(slot, ns, 0, 1, KIND_STYLE_ROWS, buf.0.as_ptr(), 8, 4).unwrap_err(),
            SegmentError::InvalidOwner
        );
    }
    assert_eq!(
        publish(ArenaSlot::Font, OWNER_NS_STYLE, 0, 1, KIND_FONT_ADVANCES, buf.0.as_ptr(), 8, 4).unwrap_err(),
        SegmentError::InvalidOwner
    );
    assert_eq!(count(), 0);
    assert_eq!(epoch(), epoch_before);

    assert!(publish(
        ArenaSlot::Font,
        OWNER_NS_FONT,
        0,
        1,
        KIND_FONT_ADVANCES,
        buf.0.as_ptr(),
        8,
        4
    )
    .is_ok());
    for (ns, slot) in [
        (OWNER_NS_FONT, ArenaSlot::Font),
        (OWNER_NS_STYLE, ArenaSlot::Style),
        (OWNER_NS_LAYOUT, ArenaSlot::Layout),
        (OWNER_NS_RENDER, ArenaSlot::Render),
    ] {
        assert!(publish(slot, ns, 1, 1, KIND_LAYOUT_ROWS, buf.0.as_ptr(), 8, 4).is_ok());
    }
    assert_eq!(count(), 5);
}

#[test]
fn alignment_and_pointer_validation_on_publish() {
    fresh();
    let buf = aligned64_filled(0x80);
    let base = buf.0.as_ptr();

    let epoch_before = epoch();
    for bad_align in [0u32, 3, 5, 6, 65, 128, u32::MAX] {
        assert_eq!(
            publish_style(1, 1, KIND_STYLE_ROWS, &buf, 16, bad_align).unwrap_err(),
            SegmentError::Misaligned,
            "align {bad_align} must fail closed"
        );
    }
    assert_eq!(count(), 0);
    assert_eq!(epoch(), epoch_before);

    for (i, good_align) in [1u32, 2, 4, 8, 16, 32, 64].iter().enumerate() {
        let id = publish_style(10 + i as u32, 1, KIND_STYLE_ROWS, &buf, 16, *good_align).unwrap();
        assert_eq!(desc(id).unwrap().align, *good_align);
    }
    assert_eq!(count(), 7);

    for (offset, align) in [(1usize, 4u32), (2, 4), (4, 8), (1, 2), (8, 16), (32, 64)] {
        let misaligned = (base as usize + offset) as *const u8;
        assert_eq!(
            publish(
                ArenaSlot::Style,
                OWNER_NS_STYLE,
                20,
                1,
                KIND_STYLE_ROWS,
                misaligned,
                8,
                align
            )
            .unwrap_err(),
            SegmentError::Misaligned,
            "offset {offset} must not satisfy align {align}"
        );
    }
    let aligned_offset = (base as usize + 4) as *const u8;
    assert!(publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        21,
        1,
        KIND_STYLE_ROWS,
        aligned_offset,
        8,
        4
    )
    .is_ok());

    assert_eq!(
        publish(
            ArenaSlot::Style,
            OWNER_NS_STYLE,
            22,
            1,
            KIND_STYLE_ROWS,
            std::ptr::null(),
            8,
            4
        )
        .unwrap_err(),
        SegmentError::InvalidArgument
    );
    assert_eq!(
        publish(
            ArenaSlot::Style,
            OWNER_NS_STYLE,
            22,
            1,
            KIND_STYLE_ROWS,
            base,
            0,
            4
        )
        .unwrap_err(),
        SegmentError::InvalidArgument
    );
    assert_eq!(
        publish(
            ArenaSlot::Style,
            OWNER_NS_STYLE,
            22,
            1,
            KIND_STYLE_ROWS,
            usize::MAX as *const u8,
            2,
            1
        )
        .unwrap_err(),
        SegmentError::InvalidArgument
    );
}

#[test]
fn resolve_len_and_align_mismatch_fail_closed() {
    fresh();
    let buf = aligned64_filled(0x90);
    let id = publish_style(1, 1, KIND_LAYOUT_ROWS, &buf, 16, 8).unwrap();

    for bad_len in [0u32, 8, 15, 17, 32] {
        assert_eq!(
            resolve(id, KIND_LAYOUT_ROWS, bad_len, 8).unwrap_err(),
            SegmentError::LenMismatch
        );
        assert_eq!(
            validate(id, KIND_LAYOUT_ROWS, bad_len, 8).unwrap_err(),
            SegmentError::LenMismatch
        );
    }
    assert_eq!(resolve(id, KIND_LAYOUT_ROWS, 16, 8).unwrap(), &buf.0[..16]);
    for ok_align in [1u32, 2, 4, 8] {
        assert_eq!(resolve(id, KIND_LAYOUT_ROWS, 16, ok_align).unwrap(), &buf.0[..16]);
        assert_eq!(validate(id, KIND_LAYOUT_ROWS, 16, ok_align), Ok(()));
    }
    for bad_align in [0u32, 3, 16, 32, 64, 65, u32::MAX] {
        assert_eq!(
            resolve(id, KIND_LAYOUT_ROWS, 16, bad_align).unwrap_err(),
            SegmentError::Misaligned
        );
        assert_eq!(
            validate(id, KIND_LAYOUT_ROWS, 16, bad_align).unwrap_err(),
            SegmentError::Misaligned
        );
    }
    assert_eq!(
        resolve(id, KIND_STYLE_ROWS, 15, 0).unwrap_err(),
        SegmentError::KindMismatch,
        "kind is checked before len and align"
    );
    assert_eq!(
        resolve(id, KIND_LAYOUT_ROWS, 15, 0).unwrap_err(),
        SegmentError::LenMismatch,
        "len is checked before align"
    );

    let declared_4 = publish_style(2, 1, KIND_LAYOUT_ROWS, &buf, 16, 4).unwrap();
    assert_eq!(
        resolve(declared_4, KIND_LAYOUT_ROWS, 16, 8).unwrap_err(),
        SegmentError::Misaligned,
        "descriptor align 4 does not satisfy requested align 8 even if ptr happens 64-aligned"
    );
}

#[test]
fn zero_length_segments_are_never_dereferenced() {
    fresh();
    let id = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        1,
        1,
        KIND_STYLE_ROWS,
        std::ptr::null(),
        0,
        1,
    )
    .unwrap();
    let d = desc(id).unwrap();
    assert_eq!(d.ptr, 0);
    assert_eq!(d.len, 0);
    assert_eq!(d.align, 1);
    assert_eq!(ptr(id).unwrap(), std::ptr::null());
    assert_eq!(resolve(id, KIND_STYLE_ROWS, 0, 1).unwrap(), &[] as &[u8]);
    assert_eq!(
        resolve(id, KIND_STYLE_ROWS, 0, 64).unwrap_err(),
        SegmentError::Misaligned,
        "declared align 1 does not satisfy requested align 64 even for zero-length segments"
    );
    assert_eq!(
        validate(id, KIND_STYLE_ROWS, 0, 64).unwrap_err(),
        SegmentError::Misaligned
    );
    assert_eq!(
        resolve(id, KIND_STYLE_ROWS, 4, 1).unwrap_err(),
        SegmentError::LenMismatch
    );
    assert_eq!(
        resolve(id, KIND_STYLE_ROWS, 0, 65).unwrap_err(),
        SegmentError::Misaligned
    );
    release(id).unwrap();
    assert_eq!(resolve(id, KIND_STYLE_ROWS, 0, 1).unwrap_err(), SegmentError::InvalidId);

    let id2 = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        1,
        1,
        KIND_STYLE_UST1,
        std::ptr::null(),
        0,
        64,
    )
    .unwrap();
    assert_eq!(desc(id2).unwrap().align, 64);
    assert_eq!(resolve(id2, KIND_STYLE_UST1, 0, 64).unwrap(), &[] as &[u8]);
}

#[test]
fn capacity_limit_fails_closed_without_evicting_live_segments() {
    fresh();
    let buf = aligned64_filled(0xa0);
    let mut ids = Vec::new();
    for handle in 1..=HANDOFF_MAX_SEGMENTS as u32 {
        let id = publish_style(handle, 1, KIND_STYLE_ROWS, &buf, 8, 4).unwrap();
        assert_eq!(id, handle);
        ids.push(id);
    }
    assert_eq!(count(), 64);
    let epoch_full = epoch();

    assert_eq!(
        publish_style(65, 1, KIND_STYLE_ROWS, &buf, 8, 4).unwrap_err(),
        SegmentError::TableFullOrOom
    );
    assert_eq!(count(), 64);
    assert_eq!(epoch(), epoch_full);
    for (i, &id) in ids.iter().enumerate() {
        assert_eq!(resolve(id, KIND_STYLE_ROWS, 8, 4).unwrap(), &buf.0[..8]);
        assert_eq!(desc(id).unwrap().owner_handle, i as u32 + 1);
    }

    release(10).unwrap();
    assert_eq!(count(), 63);
    assert_eq!(resolve(10, KIND_STYLE_ROWS, 8, 4).unwrap_err(), SegmentError::InvalidId);
    assert_eq!(release(10).unwrap_err(), SegmentError::InvalidId);
    let id65 = publish_style(65, 1, KIND_STYLE_ROWS, &buf, 8, 4).unwrap();
    assert_eq!(id65, 65, "failed publish did not consume an id");
    assert_eq!(count(), 64);

    assert_eq!(
        publish_style(66, 1, KIND_STYLE_ROWS, &buf, 8, 4).unwrap_err(),
        SegmentError::TableFullOrOom
    );
    assert_eq!(invalidate_owner(ArenaSlot::Style, 20), 1);
    assert_eq!(count(), 63);
    assert_eq!(
        resolve(20, KIND_STYLE_ROWS, 8, 4).unwrap_err(),
        SegmentError::StaleGeneration
    );
    let id66 = publish_style(66, 1, KIND_STYLE_ROWS, &buf, 8, 4).unwrap();
    assert_eq!(id66, 66);
    assert_eq!(count(), 64);
    assert_eq!(
        resolve(20, KIND_STYLE_ROWS, 8, 4).unwrap_err(),
        SegmentError::InvalidId,
        "the oldest stale tombstone was reclaimed for the new live segment"
    );
    assert_eq!(resolve(id66, KIND_STYLE_ROWS, 8, 4).unwrap(), &buf.0[..8]);
    assert_eq!(
        publish_style(67, 1, KIND_STYLE_ROWS, &buf, 8, 4).unwrap_err(),
        SegmentError::TableFullOrOom
    );
}

#[test]
fn stale_tombstones_are_reclaimed_oldest_id_first() {
    fresh();
    let buf = aligned64_filled(0xb0);
    for handle in 1..=64u32 {
        publish_style(handle, 1, KIND_STYLE_ROWS, &buf, 8, 4).unwrap();
    }
    assert_eq!(invalidate_owner(ArenaSlot::Style, 30), 1);
    assert_eq!(invalidate_owner(ArenaSlot::Style, 10), 1);
    assert_eq!(count(), 62);

    let id65 = publish_style(100, 1, KIND_STYLE_ROWS, &buf, 8, 4).unwrap();
    assert_eq!(id65, 65);
    assert_eq!(
        resolve(10, KIND_STYLE_ROWS, 8, 4).unwrap_err(),
        SegmentError::InvalidId
    );
    assert_eq!(
        resolve(30, KIND_STYLE_ROWS, 8, 4).unwrap_err(),
        SegmentError::StaleGeneration
    );

    let id66 = publish_style(101, 1, KIND_STYLE_ROWS, &buf, 8, 4).unwrap();
    assert_eq!(id66, 66);
    assert_eq!(
        resolve(30, KIND_STYLE_ROWS, 8, 4).unwrap_err(),
        SegmentError::InvalidId
    );
    assert_eq!(count(), 64);
}

#[test]
fn registry_is_thread_local_and_isolated() {
    fresh();
    let buf = aligned64_filled(0xc0);
    let main_id = publish_style(1, 1, KIND_STYLE_ROWS, &buf, 8, 4).unwrap();
    assert_eq!(main_id, 1);
    assert_eq!(count(), 1);
    let main_epoch = epoch();
    assert!(main_epoch > 0);

    let handle = std::thread::spawn(|| {
        assert_eq!(count(), 0);
        assert_eq!(epoch(), 0);
        assert_eq!(
            resolve(1, KIND_STYLE_ROWS, 8, 4).unwrap_err(),
            SegmentError::InvalidId
        );
        assert_eq!(desc(1).unwrap_err(), SegmentError::InvalidId);
        let local = Aligned64([7u8; 128]);
        let id = publish(
            ArenaSlot::Layout,
            OWNER_NS_LAYOUT,
            9,
            4,
            KIND_LAYOUT_ROWS,
            local.0.as_ptr(),
            8,
            4,
        )
        .unwrap();
        assert_eq!(id, 1);
        assert_eq!(count(), 1);
        assert_eq!(desc(id).unwrap().kind, KIND_LAYOUT_ROWS);
        assert_eq!(resolve(id, KIND_LAYOUT_ROWS, 8, 4).unwrap(), &local.0[..8]);
        assert_eq!(invalidate_owner(ArenaSlot::Style, 1), 0);
        assert_eq!(invalidate_all(ArenaSlot::Layout), 1);
        assert_eq!(count(), 0);
        (id, epoch())
    })
    .join()
    .unwrap();
    assert_eq!(handle.0, 1);
    assert_eq!(handle.1, 2);

    assert_eq!(count(), 1);
    assert_eq!(desc(main_id).unwrap().kind, KIND_STYLE_ROWS);
    assert_eq!(resolve(main_id, KIND_STYLE_ROWS, 8, 4).unwrap(), &buf.0[..8]);

    let a = std::thread::spawn(|| {
        let local = Aligned64([1u8; 128]);
        let mut ids = Vec::new();
        for i in 0..4u32 {
            ids.push(
                publish(
                    ArenaSlot::Render,
                    OWNER_NS_RENDER,
                    i + 1,
                    1,
                    KIND_LAYOUT_TREE_LINKS,
                    local.0.as_ptr(),
                    8,
                    4,
                )
                .unwrap(),
            );
        }
        (ids, count())
    });
    let b = std::thread::spawn(|| {
        let local = Aligned64([2u8; 128]);
        let mut ids = Vec::new();
        for i in 0..4u32 {
            ids.push(
                publish(
                    ArenaSlot::Font,
                    OWNER_NS_FONT,
                    i + 1,
                    1,
                    KIND_FONT_ADVANCES,
                    local.0.as_ptr(),
                    8,
                    4,
                )
                .unwrap(),
            );
        }
        (ids, count())
    });
    let (a, b) = (a.join().unwrap(), b.join().unwrap());
    assert_eq!(a.0, vec![1, 2, 3, 4]);
    assert_eq!(a.1, 4);
    assert_eq!(b.0, vec![1, 2, 3, 4]);
    assert_eq!(b.1, 4);
    assert_eq!(count(), 1);
}

#[test]
fn resolve_borrows_the_producer_buffer_without_copying() {
    fresh();
    let mut words: Vec<u32> = vec![0x1122_3344, 0x5566_7788, 0x99aa_bbcc, 0xddee_ff00];
    let len = (words.len() * 4) as u32;
    let id = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        1,
        1,
        KIND_STYLE_ROWS,
        words.as_ptr() as *const u8,
        len,
        4,
    )
    .unwrap();
    let expected: Vec<u8> = words.iter().flat_map(|w| w.to_le_bytes()).collect();
    let d = desc(id).unwrap();
    assert_eq!(d.ptr, words.as_ptr() as usize as u32);
    assert_eq!(d.len, len);

    let resolved = resolve(id, KIND_STYLE_ROWS, len, 4).unwrap();
    assert_eq!(resolved.as_ptr(), words.as_ptr() as *const u8);
    assert_eq!(resolved, expected.as_slice());
    assert_eq!(ptr(id).unwrap(), words.as_ptr() as *const u8);
    let resolved_again = resolve(id, KIND_STYLE_ROWS, len, 4).unwrap();
    assert_eq!(resolved_again.as_ptr(), resolved.as_ptr());
    let _ = (resolved, resolved_again);

    words[0] = 0xdead_beef;
    let after: Vec<u8> = words.iter().flat_map(|w| w.to_le_bytes()).collect();
    assert_eq!(resolve(id, KIND_STYLE_ROWS, len, 4).unwrap(), after.as_slice());
    assert_ne!(after, expected);

    release(id).unwrap();
    assert_eq!(
        resolve(id, KIND_STYLE_ROWS, len, 4).unwrap_err(),
        SegmentError::InvalidId
    );
}

#[test]
fn epoch_bumps_only_on_state_changes() {
    fresh();
    assert_eq!(epoch(), 0);
    let buf = aligned64_filled(0xd0);
    assert_eq!(
        publish_style(1, 1, 0, &buf, 8, 4).unwrap_err(),
        SegmentError::InvalidArgument
    );
    assert_eq!(epoch(), 0);
    let id = publish_style(1, 1, KIND_STYLE_ROWS, &buf, 8, 4).unwrap();
    assert_eq!(epoch(), 1);
    assert!(desc(id).is_ok());
    assert!(resolve(id, KIND_STYLE_ROWS, 8, 4).is_ok());
    assert_eq!(validate(id, KIND_STYLE_ROWS, 8, 4), Ok(()));
    assert_eq!(epoch(), 1);
    assert_eq!(release(0).unwrap_err(), SegmentError::InvalidId);
    assert_eq!(release(999).unwrap_err(), SegmentError::InvalidId);
    assert_eq!(epoch(), 1);
    assert_eq!(invalidate_owner(ArenaSlot::Style, 999), 0);
    assert_eq!(invalidate_all(ArenaSlot::Layout), 0);
    assert_eq!(epoch(), 1);
    assert_eq!(invalidate_owner(ArenaSlot::Style, 1), 1);
    assert_eq!(epoch(), 2);
    assert_eq!(invalidate_owner(ArenaSlot::Style, 1), 0);
    assert_eq!(epoch(), 2);

    let id2 = publish_style(2, 1, KIND_STYLE_ROWS, &buf, 8, 4).unwrap();
    assert_eq!(epoch(), 3);
    release(id2).unwrap();
    assert_eq!(epoch(), 4);
    let id3 = publish_style(3, 1, KIND_STYLE_ROWS, &buf, 8, 4).unwrap();
    assert_eq!(invalidate_all(ArenaSlot::Style), 1);
    assert_eq!(epoch(), 6);
    assert_eq!(resolve(id3, KIND_STYLE_ROWS, 8, 4).unwrap_err(), SegmentError::StaleEpoch);
}

#[test]
fn reset_thread_for_test_restores_initial_state() {
    fresh();
    let buf = aligned64_filled(0xe0);
    let id = publish_style(1, 1, KIND_STYLE_ROWS, &buf, 8, 4).unwrap();
    assert_eq!(id, 1);
    assert_eq!(count(), 1);
    assert!(epoch() > 0);
    reset_thread_for_test();
    assert_eq!(count(), 0);
    assert_eq!(epoch(), 0);
    assert_eq!(resolve(id, KIND_STYLE_ROWS, 8, 4).unwrap_err(), SegmentError::InvalidId);
    let id2 = publish_style(1, 1, KIND_STYLE_ROWS, &buf, 8, 4).unwrap();
    assert_eq!(id2, 1);
}

#[test]
fn invalid_ids_fail_closed() {
    fresh();
    assert_eq!(desc(0).unwrap_err(), SegmentError::InvalidId);
    assert_eq!(desc(1).unwrap_err(), SegmentError::InvalidId);
    assert_eq!(resolve(0, KIND_STYLE_ROWS, 0, 1).unwrap_err(), SegmentError::InvalidId);
    assert_eq!(resolve(42, KIND_STYLE_ROWS, 0, 1).unwrap_err(), SegmentError::InvalidId);
    assert_eq!(validate(0, KIND_STYLE_ROWS, 0, 1).unwrap_err(), SegmentError::InvalidId);
    assert_eq!(ptr(0).unwrap_err(), SegmentError::InvalidId);
    assert_eq!(release(0).unwrap_err(), SegmentError::InvalidId);
    assert_eq!(count(), 0);
    assert_eq!(epoch(), 0);
}

#[test]
fn segment_error_codes_are_stable() {
    let expected = [
        (SegmentError::Ok, 0, "OK"),
        (SegmentError::InvalidId, 1, "INVALID_ID"),
        (SegmentError::KindMismatch, 2, "KIND_MISMATCH"),
        (SegmentError::LenMismatch, 3, "LEN_MISMATCH"),
        (SegmentError::Misaligned, 4, "MISALIGNED"),
        (SegmentError::StaleGeneration, 5, "STALE_GENERATION"),
        (SegmentError::StaleEpoch, 6, "STALE_EPOCH"),
        (SegmentError::TableFullOrOom, 7, "TABLE_FULL_OR_OOM"),
        (SegmentError::InvalidOwner, 8, "INVALID_OWNER"),
        (SegmentError::InvalidArgument, 9, "INVALID_ARGUMENT"),
        (SegmentError::Unsupported, 10, "UNSUPPORTED"),
    ];
    for (err, code, name) in expected {
        assert_eq!(err.code(), code);
        assert_eq!(SegmentError::from_code(code), Some(err));
        assert_eq!(err.as_str(), name);
        assert_eq!(err.to_string(), name);
    }
    assert_eq!(SegmentError::from_code(11), None);
    assert_eq!(SegmentError::from_code(u32::MAX), None);
}
