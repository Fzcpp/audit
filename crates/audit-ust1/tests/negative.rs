mod common;

use audit_ust1::*;
use common::*;

fn canonical_sample() -> Vec<u8> {
    encode_canonical(&sample_document()).unwrap()
}

fn mutate_header(bytes: &[u8], word: usize, value: u32) -> Result<Ust1Document, Ust1Error> {
    decode(&mutated_with_checksum(bytes, |b| set_word(b, word, value)))
}

#[test]
fn header_field_negative_matrix() {
    let bytes = canonical_sample();
    let total = get_word(&bytes, 5);

    assert_eq!(
        mutate_header(&bytes, 0, 0x1234_5678),
        Err(Ust1Error::BadMagic(0x1234_5678))
    );
    assert_eq!(
        mutate_header(&bytes, 1, 2),
        Err(Ust1Error::UnsupportedVersion(2))
    );
    assert_eq!(
        mutate_header(&bytes, 2, 2),
        Err(Ust1Error::UnsupportedSchemaRev(2))
    );
    assert_eq!(
        mutate_header(&bytes, 3, 0),
        Err(Ust1Error::UnsupportedStyleSchemaRev(0))
    );
    let flags = get_word(&bytes, 4);
    assert_eq!(
        mutate_header(&bytes, 4, flags | 0x4),
        Err(Ust1Error::UnknownFlags(flags | 0x4))
    );
    assert_eq!(
        mutate_header(&bytes, 13, 1),
        Err(Ust1Error::ReservedWordNonZero { word: 13 })
    );
    assert_eq!(
        mutate_header(&bytes, 15, 1),
        Err(Ust1Error::ReservedWordNonZero { word: 15 })
    );
    assert_eq!(
        mutate_header(&bytes, 5, total + 1),
        Err(Ust1Error::TotalWordsMismatch {
            declared: total + 1,
            actual: total as usize
        })
    );
    assert_eq!(
        mutate_header(&bytes, 5, UST1_MAX_WORDS as u32 + 1),
        Err(Ust1Error::WordCountOverflow {
            words: UST1_MAX_WORDS + 1,
            max: UST1_MAX_WORDS
        })
    );
    assert_eq!(
        mutate_header(&bytes, 7, 11),
        Err(Ust1Error::BadTableCount(11))
    );
    assert_eq!(
        mutate_header(&bytes, 11, 17),
        Err(Ust1Error::BadTableDirOffset(17))
    );
    assert_eq!(
        mutate_header(&bytes, 12, 71),
        Err(Ust1Error::BadTableDirWords(71))
    );
}

#[test]
fn checksum_negative_matrix() {
    let bytes = canonical_sample();
    let declared = get_word(&bytes, 14);

    // Corrupt a data byte without repairing the checksum.
    let mut bad = bytes.clone();
    let idx = bytes.len() - 1;
    bad[idx] ^= 0x01;
    match decode(&bad) {
        Err(Ust1Error::ChecksumMismatch { declared: d, .. }) => assert_eq!(d, declared),
        other => panic!("expected checksum mismatch, got {other:?}"),
    }

    // Corrupt the checksum word itself.
    let mut bad_sum = bytes.clone();
    set_word(&mut bad_sum, 14, declared ^ 0x1);
    match decode(&bad_sum) {
        Err(Ust1Error::ChecksumMismatch {
            declared: d,
            computed,
        }) => {
            assert_eq!(d, declared ^ 0x1);
            assert_eq!(computed, declared);
        }
        other => panic!("expected checksum mismatch, got {other:?}"),
    }
}

#[test]
fn directory_negative_matrix() {
    let bytes = canonical_sample();

    // kind / order
    assert_eq!(
        mutate_header(&bytes, dir_base(0), 1),
        Err(Ust1Error::BadTableKind { index: 0, kind: 1 })
    );
    assert_eq!(
        mutate_header(&bytes, dir_base(1), 0),
        Err(Ust1Error::BadTableKind { index: 1, kind: 0 })
    );
    // table version
    assert_eq!(
        mutate_header(&bytes, dir_base(0) + 1, 2),
        Err(Ust1Error::UnsupportedTableVersion {
            kind: 0,
            version: 2
        })
    );
    // unknown field masks
    assert_eq!(
        mutate_header(&bytes, dir_base(0) + 2, 1),
        Err(Ust1Error::UnknownFieldMask {
            kind: 0,
            lo: 1,
            hi: 0
        })
    );
    assert_eq!(
        mutate_header(&bytes, dir_base(0) + 3, 1),
        Err(Ust1Error::UnknownFieldMask {
            kind: 0,
            lo: 0,
            hi: 1
        })
    );
    assert_eq!(
        mutate_header(&bytes, dir_base(7) + 2, GRID_KNOWN_FIELD_MASK | 0x80),
        Err(Ust1Error::UnknownFieldMask {
            kind: 7,
            lo: GRID_KNOWN_FIELD_MASK | 0x80,
            hi: 0
        })
    );
    // row count limit / overflow
    assert_eq!(
        mutate_header(&bytes, dir_base(0) + 4, UST1_MAX_ROWS_PER_TABLE as u32 + 1),
        Err(Ust1Error::RowCountLimit {
            kind: 0,
            count: UST1_MAX_ROWS_PER_TABLE as u32 + 1
        })
    );
    assert_eq!(
        mutate_header(&bytes, dir_base(0) + 4, 1_000_000),
        Err(Ust1Error::RowCountOverflow {
            kind: 0,
            count: 1_000_000
        })
    );
    // rows offset mismatch
    let rows_offset = get_word(&bytes, dir_base(0) + 5);
    assert_eq!(
        mutate_header(&bytes, dir_base(0) + 5, rows_offset + 1),
        Err(Ust1Error::RowsOffsetMismatch {
            kind: 0,
            declared: rows_offset + 1,
            expected: rows_offset
        })
    );
}

#[test]
fn string_pool_flag_and_layout_negative_matrix() {
    let empty = encode(&Ust1Document::default()).unwrap();
    assert_eq!(
        mutate_header(&empty, 4, FLAG_HAS_STRING_POOL),
        Err(Ust1Error::StringPoolFlagMismatch)
    );
    assert_eq!(
        mutate_header(&empty, 8, 1),
        Err(Ust1Error::StringPoolFlagMismatch)
    );
    assert_eq!(
        mutate_header(&empty, 9, 88),
        Err(Ust1Error::StringPoolFlagMismatch)
    );
    assert_eq!(
        mutate_header(&empty, 10, 1),
        Err(Ust1Error::StringPoolFlagMismatch)
    );

    let bytes = canonical_sample();
    let pool_offset = get_word(&bytes, 9);
    let pool_words = get_word(&bytes, 10);
    let flags = get_word(&bytes, 4);
    assert_eq!(
        mutate_header(&bytes, 4, flags & !FLAG_HAS_STRING_POOL),
        Err(Ust1Error::StringPoolFlagMismatch)
    );
    assert_eq!(
        mutate_header(&bytes, 8, 0),
        Err(Ust1Error::StringPoolFlagMismatch)
    );
    assert_eq!(
        mutate_header(&bytes, 9, pool_offset + 1),
        Err(Ust1Error::StringPoolOffsetMismatch {
            declared: pool_offset + 1,
            expected: pool_offset
        })
    );
    assert_eq!(
        mutate_header(&bytes, 10, pool_words + 1),
        Err(Ust1Error::StringPoolSizeMismatch {
            declared: pool_words + 1,
            available: pool_words
        })
    );
    assert_eq!(
        mutate_header(&bytes, 10, pool_words - 1),
        Err(Ust1Error::TrailingWords { extra_words: 1 })
    );
    let too_many = get_word(&bytes, 8) + pool_words + 5;
    assert_eq!(
        mutate_header(&bytes, 8, too_many),
        Err(Ust1Error::StringCountMismatch {
            count: too_many,
            pool_words
        })
    );
}

#[test]
fn string_pool_content_negative_matrix() {
    let bytes = canonical_sample();
    let pool_offset = get_word(&bytes, 9) as usize;
    let string_count = get_word(&bytes, 8) as usize;
    let byte_area_word = pool_offset + string_count + 1;

    // offsets[0] != 0
    let bad = mutated_with_checksum(&bytes, |b| set_word(b, pool_offset, 1));
    assert_eq!(
        decode(&bad),
        Err(Ust1Error::StringOffsetsNotMonotonic { index: 0 })
    );

    // offsets out of bounds
    let bad = mutated_with_checksum(&bytes, |b| set_word(b, pool_offset + 1, u32::MAX));
    assert_eq!(
        decode(&bad),
        Err(Ust1Error::StringOffsetOutOfBounds { index: 1 })
    );

    // non-monotonic offsets
    let off1 = get_word(&bytes, pool_offset + 1);
    assert!(off1 >= 1);
    let bad = mutated_with_checksum(&bytes, |b| set_word(b, pool_offset + 2, off1 - 1));
    assert_eq!(
        decode(&bad),
        Err(Ust1Error::StringOffsetsNotMonotonic { index: 2 })
    );

    // invalid UTF-8 at the first string
    let orig = get_word(&bytes, byte_area_word);
    let bad = mutated_with_checksum(&bytes, |b| {
        set_word(b, byte_area_word, (orig & 0xffff_ff00) | 0xff)
    });
    assert_eq!(decode(&bad), Err(Ust1Error::InvalidUtf8 { index: 0 }));

    // duplicate strings: ["a","b"] -> ["a","a"]
    let dup_doc = Ust1Document {
        strings: vec!["a".to_string(), "b".to_string()],
        ..Ust1Document::default()
    };
    let dup_bytes = encode(&dup_doc).unwrap();
    let dup_pool = get_word(&dup_bytes, 9) as usize;
    let dup_area = dup_pool + 2 + 1;
    assert_eq!(
        get_word(&dup_bytes, dup_area),
        u32::from_le_bytes(*b"ab\0\0")
    );
    let bad = mutated_with_checksum(&dup_bytes, |b| {
        set_word(b, dup_area, u32::from_le_bytes(*b"aa\0\0"))
    });
    assert_eq!(decode(&bad), Err(Ust1Error::DuplicateString { index: 1 }));

    // non-zero padding
    let one_doc = Ust1Document {
        strings: vec!["a".to_string()],
        ..Ust1Document::default()
    };
    let one = encode(&one_doc).unwrap();
    let one_area = get_word(&one, 9) as usize + 2;
    assert_eq!(get_word(&one, one_area), u32::from_le_bytes(*b"a\0\0\0"));
    let bad = mutated_with_checksum(&one, |b| {
        set_word(b, one_area, u32::from_le_bytes(*b"a\x01\0\0"))
    });
    assert_eq!(decode(&bad), Err(Ust1Error::StringPoolPaddingNonZero));

    // padding larger than 3 bytes
    let mut padded = one.clone();
    padded.extend_from_slice(&[0, 0, 0, 0]);
    let new_total = (padded.len() / 4) as u32;
    set_word(&mut padded, 5, new_total);
    let new_pool_words = get_word(&padded, 10) + 1;
    set_word(&mut padded, 10, new_pool_words);
    fix_checksum(&mut padded);
    assert_eq!(
        decode(&padded),
        Err(Ust1Error::LimitExceeded {
            context: "stringPool.padding",
            value: 7,
            limit: 3
        })
    );
}

#[test]
fn trailing_and_truncation_negative_matrix() {
    let bytes = canonical_sample();
    // Extra word with totalWords updated and checksum repaired.
    let mut trailing = bytes.clone();
    trailing.extend_from_slice(&0u32.to_le_bytes());
    let new_total = (trailing.len() / 4) as u32;
    set_word(&mut trailing, 5, new_total);
    fix_checksum(&mut trailing);
    assert_eq!(
        decode(&trailing),
        Err(Ust1Error::TrailingWords { extra_words: 1 })
    );

    // Empty document trailing word (no pool path).
    let empty = encode(&Ust1Document::default()).unwrap();
    let mut trailing = empty.clone();
    trailing.extend_from_slice(&0u32.to_le_bytes());
    let trailing_words = (trailing.len() / 4) as u32;
    set_word(&mut trailing, 5, trailing_words);
    fix_checksum(&mut trailing);
    assert_eq!(
        decode(&trailing),
        Err(Ust1Error::TrailingWords { extra_words: 1 })
    );

    // Truncate to header+directory and repair totalWords/checksum.
    let mut cut = bytes[..88 * 4].to_vec();
    set_word(&mut cut, 5, 88);
    fix_checksum(&mut cut);
    assert_eq!(
        decode(&cut),
        Err(Ust1Error::RowCountOverflow { kind: 0, count: 2 })
    );

    // Raw truncations at every word boundary fail.
    for words in 0..bytes.len() / 4 {
        assert!(
            decode(&bytes[..words * 4]).is_err(),
            "truncation to {words} words unexpectedly decoded"
        );
    }
    // Unaligned truncation.
    assert_eq!(
        decode(&bytes[..bytes.len() - 1]),
        Err(Ust1Error::UnalignedLength(bytes.len() - 1))
    );
    for short in 1..=60usize {
        if short % 4 == 0 {
            assert_eq!(decode(&bytes[..short]), Err(Ust1Error::TruncatedHeader));
        } else {
            assert_eq!(
                decode(&bytes[..short]),
                Err(Ust1Error::UnalignedLength(short))
            );
        }
    }
}

#[test]
fn non_finite_f32_rejected_on_encode_and_decode() {
    let bytes = canonical_sample();
    // gradients row 0 starts at word 88; angle.value is word 90.
    for bits in [0x7fc0_0000u32, 0x7f80_0000, 0xff80_0000] {
        let bad = mutated_with_checksum(&bytes, |b| set_word(b, 90, bits));
        assert_eq!(
            decode(&bad),
            Err(Ust1Error::NonFiniteF32 {
                context: "gradients.angle"
            })
        );
    }

    type DocMutation = Box<dyn Fn(&mut Ust1Document)>;
    let cases: Vec<(&str, DocMutation)> = vec![
        (
            "gradients",
            Box::new(|d| d.tables.gradients[0].angle.value = f32::NAN),
        ),
        (
            "shadows",
            Box::new(|d| d.tables.shadows[0].layers[0].offset_x = f32::NAN),
        ),
        (
            "transforms",
            Box::new(|d| d.tables.transforms[0].matrix[0] = f32::NAN),
        ),
        (
            "clipShapes",
            Box::new(|d| d.tables.clip_shapes[0].inset_top.value = f32::NAN),
        ),
        (
            "filters",
            Box::new(|d| d.tables.filters[0].steps[0].value = f32::NAN),
        ),
        (
            "backdropFilters",
            Box::new(|d| d.tables.backdrop_filters[0].steps[0].value = f32::NAN),
        ),
        (
            "backgroundLayers",
            Box::new(|d| d.tables.background_layers[0].layers[0].color[0] = f32::NAN),
        ),
        (
            "gridTracks",
            Box::new(|d| d.tables.grid_tracks[0].tracks[0].value = f32::NAN),
        ),
        (
            "animations",
            Box::new(|d| d.tables.animations[0].entries[0].duration = f32::NAN),
        ),
        (
            "textExtras",
            Box::new(|d| d.tables.text_extras[0].text_stroke_width = f32::NAN),
        ),
        (
            "tableStyles",
            Box::new(|d| d.tables.table_styles[0].border_spacing_x.value = f32::NAN),
        ),
        (
            "images",
            Box::new(|d| d.tables.images[0].intrinsic_width = f32::NAN),
        ),
    ];
    for (_label, mutate) in cases {
        let mut doc = sample_document();
        mutate(&mut doc);
        assert!(matches!(
            validate_document(&doc),
            Err(Ust1Error::NonFiniteF32 { .. })
        ));
        assert!(matches!(encode(&doc), Err(Ust1Error::NonFiniteF32 { .. })));
        assert!(matches!(
            encode_canonical(&doc),
            Err(Ust1Error::NonFiniteF32 { .. })
        ));
    }
    for value in [f32::INFINITY, f32::NEG_INFINITY] {
        let mut doc = sample_document();
        doc.tables.gradients[0].angle.value = value;
        assert!(matches!(
            validate_document(&doc),
            Err(Ust1Error::NonFiniteF32 { .. })
        ));
    }
}

#[test]
fn invalid_enum_bool_and_ref_bytes_are_rejected() {
    let bytes = canonical_sample();

    // gradients.kind invalid enum at first gradient row.
    let gradients_offset = get_word(&bytes, dir_base(0) + 5) as usize;
    let bad = mutated_with_checksum(&bytes, |b| set_word(b, gradients_offset, 99));
    assert_eq!(
        decode(&bad),
        Err(Ust1Error::InvalidEnum {
            context: "gradients.kind",
            value: 99
        })
    );

    // gradients.angle.unit invalid enum.
    let bad = mutated_with_checksum(&bytes, |b| set_word(b, gradients_offset + 1, 42));
    assert_eq!(
        decode(&bad),
        Err(Ust1Error::InvalidEnum {
            context: "gradients.angle",
            value: 42
        })
    );

    // shadows layer inset word must be 0/1.
    let shadows_offset = get_word(&bytes, dir_base(1) + 5) as usize;
    let bad = mutated_with_checksum(&bytes, |b| set_word(b, shadows_offset + 12, 2));
    assert_eq!(
        decode(&bad),
        Err(Ust1Error::InvalidBool {
            context: "shadows.inset",
            value: 2
        })
    );

    // textExtras hasTextStroke word must be 0/1.
    let text_offset = get_word(&bytes, dir_base(9) + 5) as usize;
    let bad = mutated_with_checksum(&bytes, |b| set_word(b, text_offset, 2));
    assert_eq!(
        decode(&bad),
        Err(Ust1Error::InvalidBool {
            context: "textExtras.hasTextStroke",
            value: 2
        })
    );

    // backgroundLayers.gradientRef out of range.
    let bg_offset = get_word(&bytes, dir_base(6) + 5) as usize;
    let gradient_count = get_word(&bytes, dir_base(0) + 4);
    let bad = mutated_with_checksum(&bytes, |b| set_word(b, bg_offset + 6, 99));
    assert_eq!(
        decode(&bad),
        Err(Ust1Error::InvalidRef {
            context: "backgroundLayers.gradientRef",
            value: 99,
            limit: gradient_count
        })
    );

    // images.resourceId out of string range.
    let images_offset = get_word(&bytes, dir_base(11) + 5) as usize;
    let string_count = get_word(&bytes, 8);
    let bad = mutated_with_checksum(&bytes, |b| set_word(b, images_offset, 999));
    assert_eq!(
        decode(&bad),
        Err(Ust1Error::InvalidRef {
            context: "images.resourceId",
            value: 999,
            limit: string_count
        })
    );
}

#[test]
fn duplicate_rows_rejected_in_noncanonical_decode() {
    // Two same-length gradient rows (one stop each) differing only in kind.
    let make_gradient = |kind: u32| GradientRow {
        kind,
        angle: Length::new(1, 0.0, 0.0),
        stops: vec![GradientStop {
            offset: Length::new(2, 0.0, 0.0),
            color: [1.0, 1.0, 1.0, 1.0],
        }],
        ..GradientRow::default()
    };
    let doc = Ust1Document {
        tables: SideTables {
            gradients: vec![make_gradient(1), make_gradient(2)],
            ..SideTables::default()
        },
        ..Ust1Document::default()
    };
    let bytes = encode(&doc).unwrap();
    let start = get_word(&bytes, dir_base(0) + 5) as usize;
    let row_len = table_row_words(&doc, TableKind::Gradients)[0].len();
    assert_eq!(row_len, 32);
    let mut bad = bytes.clone();
    for i in 0..row_len {
        let w = get_word(&bytes, start + i);
        set_word(&mut bad, start + row_len + i, w);
    }
    fix_checksum(&mut bad);
    assert_eq!(
        decode(&bad),
        Err(Ust1Error::DuplicateRow { kind: 0, index: 1 })
    );
}

#[test]
fn semantic_row_negative_matrix() {
    // gradients: zero stops
    let mut doc = sample_document();
    doc.tables.gradients[0].stops.clear();
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "gradients.stops",
            ..
        })
    ));

    // color out of range
    let mut doc = sample_document();
    doc.tables.gradients[0].stops[0].color[0] = 2.0;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "gradients.stop.color",
            ..
        })
    ));

    // shadows: combined target counts must match layers
    let mut doc = sample_document();
    doc.tables.shadows[1].box_layers = 0;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "shadows.boxLayers/textLayers",
            ..
        })
    ));
    let mut doc = sample_document();
    doc.tables.shadows[0].layers[0].blur = -1.0;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "shadows.blur",
            ..
        })
    ));

    // clipShapes: polygon needs >=3 points; radius uses the ASV2 radius
    // kind mapping (0 unset | 1 length | 2 keyword)
    let mut doc = sample_document();
    doc.tables.clip_shapes[0].points.truncate(2);
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "clipShapes.points",
            ..
        })
    ));
    let mut doc = sample_document();
    doc.tables.clip_shapes[0].radius = Axis {
        kind: 2,
        keyword: 0,
        unit: 0,
        value: 0.0,
        px_term: 0.0,
    };
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "clipShapes.radius",
            ..
        })
    ));

    // filters
    let mut doc = sample_document();
    doc.tables.filters[0].steps.clear();
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "filters.steps",
            ..
        })
    ));
    let mut doc = sample_document();
    doc.tables.filters[0].steps[0].resource_id = 0;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidRef {
            context: "filters.resourceId",
            ..
        })
    ));
    let mut doc = sample_document();
    doc.tables.filters[0].steps[0].shadow_ref = 1;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "filters.shadowRef",
            ..
        })
    ));
    let mut doc = sample_document();
    doc.tables.filters[0].steps[2].resource_id = 1;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "filters.resourceId",
            ..
        })
    ));
    let mut doc = sample_document();
    doc.tables.filters[0].steps[1].blur = -1.0;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "filters.blur",
            ..
        })
    ));
    let mut doc = sample_document();
    doc.tables.filters[0].steps.push(FilterStep {
        kind: 6,
        value: 1.5,
        color: [0.0, 0.0, 0.0, 1.0],
        ..FilterStep::default()
    });
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "filters.value",
            ..
        })
    ));
    let mut doc = sample_document();
    doc.tables.filters[0].steps[1].shadow_ref = 99;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidRef {
            context: "filters.shadowRef",
            ..
        })
    ));

    // backgroundLayers
    let mut doc = sample_document();
    doc.tables.background_layers[0].layers[0].image_ref = 1;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "backgroundLayers.gradientRef",
            ..
        })
    ));
    let mut doc = sample_document();
    doc.tables.background_layers[1].layers[0].gradient_ref = 1;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "backgroundLayers.imageRef",
            ..
        })
    ));
    let mut doc = sample_document();
    doc.tables.background_layers[0].layers[0].gradient_ref = 99;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidRef {
            context: "backgroundLayers.gradientRef",
            ..
        })
    ));

    // animations
    let mut doc = sample_document();
    doc.tables.animations[1].entries[0].property_id = 0;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidRef {
            context: "animations.propertyId",
            ..
        })
    ));
    let mut doc = sample_document();
    doc.tables.animations[0].entries[0].property_id = 3;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "animations.propertyId",
            ..
        })
    ));
    let mut doc = sample_document();
    doc.tables.animations[0].entries[0].easing_keyword = 0;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidEnum {
            context: "animations.easingKeyword",
            value: 0
        })
    ));
    let mut doc = sample_document();
    doc.tables.animations[1].entries[0].easing_keyword = 1;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "animations.bezier",
            ..
        })
    ));
    let mut doc = sample_document();
    doc.tables.animations[2].entries[0].easing_stops.truncate(2);
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "animations.easingStops",
            ..
        })
    ));
    let mut doc = sample_document();
    doc.tables.animations[2].entries[0].easing_stops = vec![1.0, 0.0, 0.0, 1.0];
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "animations.easingStops",
            ..
        })
    ));
    let mut doc = sample_document();
    doc.tables.animations[0].entries[0].iteration_count = 1.0;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "animations.iterationCount",
            ..
        })
    ));

    // textExtras
    let mut doc = sample_document();
    doc.tables.text_extras[0].font_variant_numeric_mask = 0x400;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidEnum {
            context: "textExtras.fontVariantNumericMask",
            ..
        })
    ));
    let mut doc = sample_document();
    doc.tables.text_extras[0].font_variant_numeric_mask =
        FONT_VARIANT_LINING | FONT_VARIANT_OLDSTYLE;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "textExtras.fontVariantNumericMask",
            ..
        })
    ));

    // tableStyles
    let mut doc = sample_document();
    doc.tables.table_styles[1].border_spacing_count = 3;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "tableStyles.borderSpacingCount",
            ..
        })
    ));
    let mut doc = sample_document();
    doc.tables.table_styles[1].border_spacing_x.unit = 2;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidEnum {
            context: "tableStyles.borderSpacing",
            ..
        })
    ));
    let mut doc = sample_document();
    doc.tables.table_styles[0].border_spacing_x = Length::new(1, 5.0, 0.0);
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "tableStyles.borderSpacing",
            ..
        })
    ));

    // images
    let mut doc = sample_document();
    doc.tables.images[0].intrinsic_width = -1.0;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "images.intrinsic",
            ..
        })
    ));
}

#[test]
fn missing_ref_negative_matrix() {
    let mut doc = sample_document();
    doc.tables.images[0].resource_id = 999;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidRef {
            context: "images.resourceId",
            ..
        })
    ));

    let mut doc = sample_document();
    doc.tables.text_extras[0].font_family_id = 999;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidRef {
            context: "textExtras.fontFamilyId",
            ..
        })
    ));

    let mut doc = sample_document();
    doc.tables.animations[0].entries[0].keyframes_ref = 999;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidRef {
            context: "animations.keyframesRef",
            ..
        })
    ));

    let mut doc = sample_document();
    doc.tables.animations[1].entries[0].property_id = 999;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidRef {
            context: "animations.propertyId",
            ..
        })
    ));

    let mut doc = sample_document();
    doc.tables.grid_tracks[0].template_areas = 999;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidRef {
            context: "gridTracks.templateAreas",
            ..
        })
    ));

    let mut doc = sample_document();
    doc.tables.grid_tracks[0].area = 999;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidRef {
            context: "gridTracks.area",
            ..
        })
    ));

    let mut doc = sample_document();
    doc.tables.grid_tracks[0].column_start = GridLine {
        kind: 3,
        value: 1,
        name: 999,
    };
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidRef {
            context: "gridTracks.columnStart",
            ..
        })
    ));

    let mut doc = sample_document();
    doc.tables.grid_tracks[1].column_tracks[0].name_ids = vec![999];
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidRef {
            context: "gridTracks.columnTracks",
            ..
        })
    ));

    let mut doc = sample_document();
    doc.tables.filters[0].steps[1].resource_id = 999;
    // dropShadow forbids resourceId; either way it must fail closed.
    assert!(validate_document(&doc).is_err());
    doc.tables.filters[0].steps[1].resource_id = 0;
    doc.tables.filters[0].steps[0].resource_id = 999;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidRef {
            context: "filters.resourceId",
            ..
        })
    ));
}

#[test]
fn grid_tracks_extension_negative_matrix() {
    let mut doc = sample_document();
    doc.tables.grid_tracks[0].auto_flow = 0x8;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidEnum {
            context: "gridTracks.autoFlow",
            value: 8
        })
    ));

    let mut doc = sample_document();
    doc.tables.grid_tracks[0].auto_flow = GRID_AUTO_FLOW_ROW | GRID_AUTO_FLOW_COLUMN;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "gridTracks.autoFlow",
            ..
        })
    ));

    let mut doc = sample_document();
    doc.tables.grid_tracks[0].grid_flags |= 0x4;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidEnum {
            context: "gridTracks.flags",
            ..
        })
    ));

    // template_areas nonzero requires templateAreasPresent bit
    let mut doc = sample_document();
    doc.tables.grid_tracks[1].template_areas = 1;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "gridTracks.templateAreas",
            ..
        })
    ));

    // non-default extension payload requires explicit bit
    let mut doc = sample_document();
    doc.tables.grid_tracks[1].grid_flags = 0;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "gridTracks.flags",
            ..
        })
    ));

    // templateAreasPresent alone requires explicit bit
    let mut doc = sample_document();
    doc.tables.grid_tracks[1].grid_flags = GRID_FLAG_TEMPLATE_AREAS_PRESENT;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "gridTracks.flags",
            ..
        })
    ));

    // grid line validation
    let cases: Vec<(GridLine, Ust1Error)> = vec![
        (
            GridLine {
                kind: 5,
                value: 0,
                name: 0,
            },
            Ust1Error::InvalidEnum {
                context: "gridTracks.columnStart",
                value: 5,
            },
        ),
        (
            GridLine {
                kind: 0,
                value: 5,
                name: 0,
            },
            Ust1Error::InvalidValue {
                context: "gridTracks.columnStart",
                value: 5,
            },
        ),
        (
            GridLine {
                kind: 2,
                value: 0,
                name: 0,
            },
            Ust1Error::InvalidValue {
                context: "gridTracks.columnStart",
                value: 0,
            },
        ),
        (
            GridLine {
                kind: 3,
                value: 1,
                name: 0,
            },
            Ust1Error::InvalidRef {
                context: "gridTracks.columnStart",
                value: 0,
                limit: 9,
            },
        ),
        (
            GridLine {
                kind: 4,
                value: 1,
                name: 999,
            },
            Ust1Error::InvalidRef {
                context: "gridTracks.columnStart",
                value: 999,
                limit: 9,
            },
        ),
        (
            GridLine {
                kind: 4,
                value: 0,
                name: 1,
            },
            Ust1Error::InvalidValue {
                context: "gridTracks.columnStart",
                value: 0,
            },
        ),
    ];
    for (line, expected) in cases {
        let mut doc = sample_document();
        doc.tables.grid_tracks[0].column_start = line;
        assert_eq!(validate_document(&doc), Err(expected));
    }

    // track validation
    let mut doc = sample_document();
    doc.tables.grid_tracks[1].column_tracks[0].name_ids.clear();
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "gridTracks.columnTracks",
            ..
        })
    ));

    let mut doc = sample_document();
    doc.tables.grid_tracks[0].tracks[0].name_ids = vec![1];
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "gridTracks.tracks",
            ..
        })
    ));

    let mut doc = sample_document();
    doc.tables.grid_tracks[0].tracks[0] = TrackNode {
        kind: 8,
        count_kind: 0,
        ..TrackNode::simple(8)
    };
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "gridTracks.tracks",
            ..
        })
    ));

    let mut doc = sample_document();
    doc.tables.grid_tracks[0].tracks[0] = TrackNode {
        kind: 6,
        min: Some(Box::new(TrackNode {
            kind: 3,
            unit: 0,
            value: 1.0,
            ..TrackNode::simple(3)
        })),
        max: Some(Box::new(TrackNode::simple(1))),
        ..TrackNode::simple(6)
    };
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "gridTracks.tracks",
            ..
        })
    ));

    let mut doc = sample_document();
    doc.tables.grid_tracks[0].tracks[0].min = Some(Box::new(TrackNode::simple(1)));
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "gridTracks.tracks",
            ..
        })
    ));

    // max track nesting depth 8: 9 levels exceed the limit
    fn nested(depth: usize) -> TrackNode {
        if depth == 0 {
            TrackNode {
                kind: 2,
                unit: 1,
                value: 10.0,
                px_term: 0.0,
                count_kind: 0,
                count: 0,
                min: None,
                max: None,
                fit_value: None,
                tracks: Vec::new(),
                name_ids: Vec::new(),
            }
        } else {
            TrackNode {
                kind: 8,
                count_kind: 1,
                count: 1,
                tracks: vec![nested(depth - 1)],
                ..TrackNode::simple(8)
            }
        }
    }
    let mut doc = sample_document();
    doc.tables.grid_tracks[0].tracks = vec![nested(8)];
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::LimitExceeded {
            context: "gridTracks.tracks",
            value: 9,
            limit: 8
        })
    ));
    // depth 8 is valid
    let mut doc8 = sample_document();
    doc8.tables.grid_tracks[0].tracks = vec![nested(7)];
    assert!(validate_document(&doc8).is_ok());
    let bytes8 = encode_canonical(&doc8).unwrap();
    assert!(decode(&bytes8).is_ok());
}

#[test]
fn grid_auto_tracks_negative_matrix() {
    // autoColumns invalid track node
    let mut doc = sample_document();
    doc.tables.grid_tracks[0].auto_columns[0] = TrackNode::simple(99);
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidEnum {
            context: "gridTracks.autoColumns",
            value: 99
        })
    ));

    // autoRows repeat track with a non-positive integer count
    let mut doc = sample_document();
    doc.tables.grid_tracks[1].auto_rows[0] = TrackNode {
        kind: 8,
        count_kind: 1,
        count: 0,
        ..TrackNode::simple(8)
    };
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "gridTracks.autoRows",
            ..
        })
    ));

    // non-empty auto payload without the explicit flag
    let mut doc = sample_document();
    doc.tables.grid_tracks[0].grid_flags = GRID_FLAG_TEMPLATE_AREAS_PRESENT;
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidValue {
            context: "gridTracks.flags",
            ..
        })
    ));

    // autoRows named track StringId out of range
    let mut doc = sample_document();
    doc.tables.grid_tracks[1].auto_rows[0] = TrackNode {
        kind: 9,
        name_ids: vec![999],
        ..TrackNode::simple(9)
    };
    assert!(matches!(
        validate_document(&doc),
        Err(Ust1Error::InvalidRef {
            context: "gridTracks.autoRows",
            ..
        })
    ));

    // Payload-derived mask bits must match the table payload in every stream:
    // an empty gridTracks table with bit5/bit6 set is rejected as
    // non-canonical (canonical and non-canonical alike).
    let empty = encode(&Ust1Document::default()).unwrap();
    let grid_mask_word = dir_base(TableKind::GridTracks.index()) + 2;
    let bad_nc = mutated_with_checksum(&empty, |b| {
        set_word(
            b,
            grid_mask_word,
            GRID_CANONICAL_BASE_FIELD_MASK | GRID_EXT_AUTO_COLUMNS,
        )
    });
    assert_eq!(
        decode(&bad_nc),
        Err(Ust1Error::NonCanonicalFieldMask {
            kind: TableKind::GridTracks.as_u32(),
            lo: GRID_CANONICAL_BASE_FIELD_MASK | GRID_EXT_AUTO_COLUMNS,
            hi: 0
        })
    );
    let mut canon = empty.clone();
    set_word(&mut canon, 4, FLAG_CANONICAL_SORTED_ROWS);
    let bad_canon = mutated_with_checksum(&canon, |b| {
        set_word(
            b,
            grid_mask_word,
            GRID_CANONICAL_BASE_FIELD_MASK | GRID_EXT_AUTO_ROWS,
        )
    });
    assert_eq!(
        decode(&bad_canon),
        Err(Ust1Error::NonCanonicalFieldMask {
            kind: TableKind::GridTracks.as_u32(),
            lo: GRID_CANONICAL_BASE_FIELD_MASK | GRID_EXT_AUTO_ROWS,
            hi: 0
        })
    );

    // A canonical gridTracks mask missing base bits is rejected.
    let mut doc = sample_document();
    doc.tables.grid_tracks[0].auto_columns.clear();
    doc.tables.grid_tracks[1].auto_rows.clear();
    let plain = encode_canonical(&doc).unwrap();
    let bad_base = mutated_with_checksum(&plain, |b| {
        set_word(
            b,
            grid_mask_word,
            GRID_CANONICAL_BASE_FIELD_MASK & !GRID_EXT_FLAGS,
        )
    });
    assert!(matches!(
        decode(&bad_base),
        Err(Ust1Error::NonCanonicalFieldMask {
            kind: 7,
            ..
        })
    ));
}

fn clip_shape_with(field: &str, axis: Axis) -> Ust1Document {
    let mut doc = sample_document();
    match field {
        "radius" => doc.tables.clip_shapes[1].radius = axis,
        "radiusX" => doc.tables.clip_shapes[1].radius_x = axis,
        "radiusY" => doc.tables.clip_shapes[1].radius_y = axis,
        "positionX" => doc.tables.clip_shapes[1].position_x = axis,
        "positionY" => doc.tables.clip_shapes[1].position_y = axis,
        other => panic!("unknown field {other}"),
    }
    doc
}

fn clip_axis(doc: &Ust1Document, field: &str) -> Axis {
    let row = &doc.tables.clip_shapes[1];
    match field {
        "radius" => row.radius,
        "radiusX" => row.radius_x,
        "radiusY" => row.radius_y,
        "positionX" => row.position_x,
        "positionY" => row.position_y,
        other => panic!("unknown field {other}"),
    }
}

#[test]
fn clip_shape_radius_uses_asv2_kind_mapping() {
    // ASV2 radius kind mapping: 0 unset | 1 length | 2 keyword; kind > 2 is
    // rejected. This is distinct from the position-axis kind mapping.
    let radius_fields = [
        ("radius", "clipShapes.radius"),
        ("radiusX", "clipShapes.radiusX"),
        ("radiusY", "clipShapes.radiusY"),
    ];

    let invalid_value_cases: Vec<(Axis, u32)> = vec![
        (
            Axis {
                kind: 3,
                keyword: 1,
                unit: 1,
                value: 1.0,
                px_term: 0.0,
            },
            3,
        ),
        (
            Axis {
                kind: 1,
                keyword: 2,
                unit: 1,
                value: 0.0,
                px_term: 0.0,
            },
            1,
        ),
        (
            Axis {
                kind: 1,
                keyword: 0,
                unit: 0,
                value: 0.0,
                px_term: 0.0,
            },
            1,
        ),
        (
            Axis {
                kind: 2,
                keyword: 0,
                unit: 0,
                value: 0.0,
                px_term: 0.0,
            },
            2,
        ),
        (
            Axis {
                kind: 2,
                keyword: 1,
                unit: 1,
                value: 0.0,
                px_term: 0.0,
            },
            2,
        ),
        (
            Axis {
                kind: 2,
                keyword: 1,
                unit: 0,
                value: 4.0,
                px_term: 0.0,
            },
            2,
        ),
        (
            Axis {
                kind: 0,
                keyword: 1,
                unit: 0,
                value: 0.0,
                px_term: 0.0,
            },
            0,
        ),
        (
            Axis {
                kind: 0,
                keyword: 0,
                unit: 1,
                value: 0.0,
                px_term: 0.0,
            },
            0,
        ),
        (
            Axis {
                kind: 0,
                keyword: 0,
                unit: 0,
                value: 1.0,
                px_term: 0.0,
            },
            0,
        ),
    ];
    for (field, context) in radius_fields {
        for (axis, value) in &invalid_value_cases {
            assert_eq!(
                validate_document(&clip_shape_with(field, *axis)),
                Err(Ust1Error::InvalidValue {
                    context,
                    value: *value
                }),
                "{field}: {axis:?}"
            );
        }
        // Negative lengths are only allowed for linear (unit 8) radii.
        assert_eq!(
            validate_document(&clip_shape_with(
                field,
                Axis {
                    kind: 1,
                    keyword: 0,
                    unit: 2,
                    value: -1.0,
                    px_term: 0.0,
                }
            )),
            Err(Ust1Error::InvalidValue {
                context,
                value: (-1.0f32).to_bits()
            })
        );
        assert_eq!(
            validate_document(&clip_shape_with(
                field,
                Axis {
                    kind: 1,
                    keyword: 0,
                    unit: 2,
                    value: 1.0,
                    px_term: 0.5,
                }
            )),
            Err(Ust1Error::InvalidValue {
                context,
                value: 0.5f32.to_bits()
            })
        );
        assert_eq!(
            validate_document(&clip_shape_with(
                field,
                Axis {
                    kind: 2,
                    keyword: 5,
                    unit: 0,
                    value: 0.0,
                    px_term: 0.0,
                }
            )),
            Err(Ust1Error::InvalidEnum { context, value: 5 })
        );
        assert_eq!(
            validate_document(&clip_shape_with(
                field,
                Axis {
                    kind: 1,
                    keyword: 0,
                    unit: 10,
                    value: 0.0,
                    px_term: 0.0,
                }
            )),
            Err(Ust1Error::InvalidEnum { context, value: 10 })
        );
        assert_eq!(
            validate_document(&clip_shape_with(
                field,
                Axis {
                    kind: 1,
                    keyword: 0,
                    unit: 1,
                    value: f32::NAN,
                    px_term: 0.0,
                }
            )),
            Err(Ust1Error::NonFiniteF32 { context })
        );
        assert_eq!(
            validate_document(&clip_shape_with(
                field,
                Axis {
                    kind: 1,
                    keyword: 0,
                    unit: 8,
                    value: 0.0,
                    px_term: f32::INFINITY,
                }
            )),
            Err(Ust1Error::NonFiniteF32 { context })
        );
    }

    let valid_radii = [
        Axis::unset(),
        Axis {
            kind: 1,
            keyword: 0,
            unit: 1,
            value: 8.0,
            px_term: 0.0,
        },
        Axis {
            kind: 1,
            keyword: 0,
            unit: 2,
            value: 40.0,
            px_term: 0.0,
        },
        Axis {
            kind: 1,
            keyword: 0,
            unit: 2,
            value: 0.0,
            px_term: 0.0,
        },
        Axis {
            kind: 1,
            keyword: 0,
            unit: 8,
            value: -25.0,
            px_term: 10.0,
        },
        Axis {
            kind: 2,
            keyword: 1,
            unit: 0,
            value: 0.0,
            px_term: 0.0,
        },
        Axis {
            kind: 2,
            keyword: 4,
            unit: 0,
            value: 0.0,
            px_term: 0.0,
        },
    ];
    for (field, _) in radius_fields {
        for axis in &valid_radii {
            let doc = clip_shape_with(field, *axis);
            assert_eq!(validate_document(&doc), Ok(()), "{field}: {axis:?}");
            let decoded = decode(&encode(&doc).unwrap()).unwrap();
            assert_eq!(clip_axis(&decoded, field), *axis);
            let canonical = canonicalize(&doc).unwrap();
            assert_eq!(decode(&encode_canonical(&doc).unwrap()).unwrap(), canonical);
        }
    }
}

#[test]
fn clip_shape_position_axis_kind_mapping() {
    // Position-axis mapping stays 0 unset | 1 keyword | 2 length | 3 edge+offset.
    for (field, context) in [
        ("positionX", "clipShapes.positionX"),
        ("positionY", "clipShapes.positionY"),
    ] {
        let valid = [
            Axis::unset(),
            Axis {
                kind: 1,
                keyword: 5,
                unit: 0,
                value: 0.0,
                px_term: 0.0,
            },
            Axis {
                kind: 2,
                keyword: 0,
                unit: 2,
                value: 25.0,
                px_term: 0.0,
            },
            Axis {
                kind: 3,
                keyword: 1,
                unit: 1,
                value: 4.0,
                px_term: 0.0,
            },
        ];
        for axis in valid {
            let doc = clip_shape_with(field, axis);
            assert_eq!(validate_document(&doc), Ok(()), "{field}: {axis:?}");
            let decoded = decode(&encode(&doc).unwrap()).unwrap();
            assert_eq!(clip_axis(&decoded, field), axis);
        }
        let invalid = [
            Axis {
                kind: 4,
                keyword: 1,
                unit: 1,
                value: 0.0,
                px_term: 0.0,
            },
            Axis {
                kind: 1,
                keyword: 0,
                unit: 0,
                value: 0.0,
                px_term: 0.0,
            },
            Axis {
                kind: 1,
                keyword: 0,
                unit: 1,
                value: 0.0,
                px_term: 0.0,
            },
            Axis {
                kind: 2,
                keyword: 1,
                unit: 1,
                value: 0.0,
                px_term: 0.0,
            },
            Axis {
                kind: 2,
                keyword: 0,
                unit: 0,
                value: 0.0,
                px_term: 0.0,
            },
            Axis {
                kind: 3,
                keyword: 1,
                unit: 0,
                value: 0.0,
                px_term: 0.0,
            },
        ];
        for axis in invalid {
            assert!(
                validate_document(&clip_shape_with(field, axis)).is_err(),
                "{field}: {axis:?}"
            );
        }
        assert_eq!(
            validate_document(&clip_shape_with(
                field,
                Axis {
                    kind: 1,
                    keyword: 6,
                    unit: 0,
                    value: 0.0,
                    px_term: 0.0,
                }
            )),
            Err(Ust1Error::InvalidEnum { context, value: 6 })
        );
    }
}

#[test]
fn asv2_golden_corpus_clip_shape_rows_validate() {
    // Exact clipShapes rows decoded with decodeSideTablesV2 from the M144
    // golden corpus fixtures (test/air-ust1/golden/*.json):
    // clip-shape-variants.json row 2, rich-all-tables.json row 0,
    // supplementary-typed-rows.json row 1.
    let clip_variants_row2 = ClipShapeRow {
        kind: 4,
        fill_rule: 0,
        points: Vec::new(),
        inset_top: Length::unset(),
        inset_right: Length::unset(),
        inset_bottom: Length::unset(),
        inset_left: Length::unset(),
        round_horizontal: Vec::new(),
        round_vertical: Vec::new(),
        radius: Axis::unset(),
        radius_x: Axis {
            kind: 1,
            keyword: 0,
            unit: 2,
            value: 40.0,
            px_term: 0.0,
        },
        radius_y: Axis {
            kind: 1,
            keyword: 0,
            unit: 2,
            value: 30.0,
            px_term: 0.0,
        },
        position_x: Axis {
            kind: 1,
            keyword: 5,
            unit: 0,
            value: 0.0,
            px_term: 0.0,
        },
        position_y: Axis {
            kind: 1,
            keyword: 5,
            unit: 0,
            value: 0.0,
            px_term: 0.0,
        },
        ref_box_x: 0.0,
        ref_box_y: 0.0,
        ref_box_w: 1.0,
        ref_box_h: 1.0,
    };
    let rich_all_tables_row = ClipShapeRow {
        kind: 3,
        fill_rule: 0,
        points: Vec::new(),
        inset_top: Length::unset(),
        inset_right: Length::unset(),
        inset_bottom: Length::unset(),
        inset_left: Length::unset(),
        round_horizontal: Vec::new(),
        round_vertical: Vec::new(),
        radius: Axis {
            kind: 1,
            keyword: 0,
            unit: 2,
            value: 40.0,
            px_term: 0.0,
        },
        radius_x: Axis::unset(),
        radius_y: Axis::unset(),
        position_x: Axis {
            kind: 2,
            keyword: 0,
            unit: 2,
            value: 25.0,
            px_term: 0.0,
        },
        position_y: Axis {
            kind: 2,
            keyword: 0,
            unit: 2,
            value: 75.0,
            px_term: 0.0,
        },
        ref_box_x: 0.0,
        ref_box_y: 0.0,
        ref_box_w: 1.0,
        ref_box_h: 1.0,
    };
    let supplementary_row = ClipShapeRow {
        kind: 6,
        fill_rule: 1,
        points: Vec::new(),
        inset_top: Length::new(1, 10.0, 0.0),
        inset_right: Length::new(1, 100.0, 0.0),
        inset_bottom: Length::new(1, 20.0, 0.0),
        inset_left: Length::new(1, 50.0, 0.0),
        round_horizontal: Vec::new(),
        round_vertical: Vec::new(),
        radius: Axis::unset(),
        radius_x: Axis::unset(),
        radius_y: Axis::unset(),
        position_x: Axis {
            kind: 1,
            keyword: 1,
            unit: 0,
            value: 0.0,
            px_term: 0.0,
        },
        position_y: Axis {
            kind: 1,
            keyword: 3,
            unit: 0,
            value: 0.0,
            px_term: 0.0,
        },
        ref_box_x: 0.0,
        ref_box_y: 0.0,
        ref_box_w: 200.0,
        ref_box_h: 100.0,
    };
    for row in [clip_variants_row2, rich_all_tables_row, supplementary_row] {
        let doc = Ust1Document {
            style_count: 0,
            strings: Vec::new(),
            tables: SideTables {
                clip_shapes: vec![row],
                ..SideTables::default()
            },
        };
        assert_eq!(validate_document(&doc), Ok(()));
        assert_eq!(decode(&encode(&doc).unwrap()).unwrap(), doc);
        let canonical = canonicalize(&doc).unwrap();
        assert_eq!(decode(&encode_canonical(&doc).unwrap()).unwrap(), canonical);
    }
}

#[test]
fn short_table_directory_streams_fail_closed() {
    // Minimal 16-word stream with a valid header and checksum (review repro).
    let mut header_only = vec![0u8; UST1_HEADER_WORDS * 4];
    set_word(&mut header_only, 0, UST1_MAGIC);
    set_word(&mut header_only, 1, UST1_VERSION);
    set_word(&mut header_only, 2, UST1_SCHEMA_REV);
    set_word(&mut header_only, 3, UST1_STYLE_SCHEMA_REV);
    set_word(&mut header_only, 5, UST1_HEADER_WORDS as u32);
    set_word(&mut header_only, 7, UST1_TABLE_COUNT as u32);
    set_word(&mut header_only, 11, 16);
    set_word(&mut header_only, 12, UST1_TABLE_DIR_WORDS as u32);
    fix_checksum(&mut header_only);
    assert_eq!(
        decode(&header_only),
        Err(Ust1Error::TruncatedTableDirectory)
    );
    assert_eq!(
        decode_clearable(&header_only),
        Err(Ust1Error::TruncatedTableDirectory)
    );
    assert_eq!(
        validate_bytes(&header_only),
        Err(Ust1Error::TruncatedTableDirectory)
    );

    // Every valid-checksum word length from 16..=87 must return a typed
    // truncation error instead of panicking while reading the directory.
    let base = canonical_sample();
    for words in UST1_HEADER_WORDS..UST1_ROWS_BASE_OFFSET_WORDS {
        let mut cut = base[..words * 4].to_vec();
        set_word(&mut cut, 5, words as u32);
        fix_checksum(&mut cut);
        assert_eq!(get_word(&cut, 14), compute_checksum(&cut).unwrap());
        assert_eq!(
            decode(&cut),
            Err(Ust1Error::TruncatedTableDirectory),
            "{words}-word stream"
        );
        assert_eq!(
            decode_clearable(&cut),
            Err(Ust1Error::TruncatedTableDirectory),
            "{words}-word stream"
        );
    }

    // At 88 words (header + zero directory) directory validation runs and
    // still fails closed with a typed error, never a panic.
    let mut dir_only = header_only.clone();
    dir_only.resize(UST1_ROWS_BASE_OFFSET_WORDS * 4, 0);
    set_word(&mut dir_only, 5, UST1_ROWS_BASE_OFFSET_WORDS as u32);
    fix_checksum(&mut dir_only);
    assert_eq!(
        decode(&dir_only),
        Err(Ust1Error::UnsupportedTableVersion {
            kind: 0,
            version: 0
        })
    );
}
