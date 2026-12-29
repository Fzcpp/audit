mod common;

use audit_ust1::*;
use common::*;

#[test]
fn canonical_roundtrip_header_directory_and_all_tables() {
    let doc = sample_document();
    assert!(validate_document(&doc).is_ok());
    for kind in TableKind::ALL {
        assert!(
            doc.tables.row_count(kind) > 0,
            "sample table {} empty",
            kind.name()
        );
    }

    let bytes = encode_canonical(&doc).unwrap();
    assert_eq!(bytes.len() % 4, 0);
    let word_count = bytes.len() / 4;
    assert_eq!(&bytes[0..4], b"UST1");
    assert_eq!(get_word(&bytes, 0), UST1_MAGIC);
    assert_eq!(get_word(&bytes, 1), UST1_VERSION);
    assert_eq!(get_word(&bytes, 2), UST1_SCHEMA_REV);
    assert_eq!(get_word(&bytes, 3), UST1_STYLE_SCHEMA_REV);
    let flags = get_word(&bytes, 4);
    assert_eq!(
        flags & FLAG_CANONICAL_SORTED_ROWS,
        FLAG_CANONICAL_SORTED_ROWS
    );
    assert_eq!(flags & FLAG_HAS_STRING_POOL, FLAG_HAS_STRING_POOL);
    assert_eq!(flags & !UST1_KNOWN_FLAGS, 0);
    assert_eq!(get_word(&bytes, 5) as usize, word_count);
    assert_eq!(get_word(&bytes, 6), 42);
    assert_eq!(get_word(&bytes, 7), 12);
    assert_eq!(get_word(&bytes, 8) as usize, doc.strings.len());
    assert_eq!(get_word(&bytes, 11), 16);
    assert_eq!(get_word(&bytes, 12), 72);
    assert_eq!(get_word(&bytes, 13), 0);
    assert_eq!(get_word(&bytes, 15), 0);
    assert_eq!(get_word(&bytes, 14), compute_checksum(&bytes).unwrap());

    let decoded = decode_with_header(&bytes).unwrap();
    assert_eq!(decoded.header.magic, UST1_MAGIC);
    assert_eq!(decoded.header.version, 1);
    assert_eq!(decoded.header.schema_rev, 1);
    assert_eq!(decoded.header.style_schema_rev, 1);
    assert_eq!(decoded.header.flags, flags);
    assert_eq!(decoded.header.total_words as usize, word_count);
    assert_eq!(decoded.header.style_count, 42);
    assert_eq!(decoded.header.table_count, 12);
    assert_eq!(decoded.header.string_count as usize, doc.strings.len());
    assert_eq!(
        decoded.header.string_pool_offset_words as usize,
        word_count - decoded.header.string_pool_word_count as usize
    );
    assert_eq!(decoded.header.table_dir_offset_words, 16);
    assert_eq!(decoded.header.table_dir_word_count, 72);
    assert_eq!(decoded.header.checksum32, get_word(&bytes, 14));

    let mut expected_offset = UST1_ROWS_BASE_OFFSET_WORDS as u32;
    for (i, kind) in TableKind::ALL.iter().enumerate() {
        let entry = decoded.directory[i];
        assert_eq!(entry.kind, *kind);
        assert_eq!(entry.kind.as_u32() as usize, i);
        assert_eq!(entry.table_version, 1);
        let expected_mask = if *kind == TableKind::GridTracks {
            grid_tracks_field_mask(&doc.tables.grid_tracks)
        } else {
            canonical_field_mask(*kind)
        };
        assert_eq!(entry.field_mask_lo, expected_mask);
        assert_eq!(entry.field_mask_hi, 0);
        assert_eq!(entry.row_count as usize, doc.tables.row_count(*kind));
        assert!(entry.row_count > 0);
        assert_eq!(entry.rows_offset_words, expected_offset);
        let rows_words: usize = table_row_words(&decoded.document, *kind)
            .iter()
            .map(|words| words.len())
            .sum();
        expected_offset += rows_words as u32;
    }
    assert_eq!(
        expected_offset as usize,
        decoded.header.string_pool_offset_words as usize
    );

    let canonical = canonicalize(&doc).unwrap();
    assert_eq!(decoded.document, canonical);
    assert_eq!(encode_canonical(&decoded.document).unwrap(), bytes);
    assert_eq!(validate_bytes(&bytes).unwrap(), decoded.header);
    assert_eq!(decode(&bytes).unwrap(), canonical);
    assert_eq!(encode_canonical(&canonical).unwrap(), bytes);
}

#[test]
fn non_canonical_roundtrip_preserves_order_and_strings() {
    let doc = sample_document();
    let bytes = encode(&doc).unwrap();
    let flags = get_word(&bytes, 4);
    assert_eq!(flags & FLAG_CANONICAL_SORTED_ROWS, 0);
    assert_eq!(flags & FLAG_HAS_STRING_POOL, FLAG_HAS_STRING_POOL);
    let decoded = decode(&bytes).unwrap();
    assert_eq!(decoded, doc);
    assert_eq!(encode(&decoded).unwrap(), bytes);
}

#[test]
fn empty_document_roundtrip_and_clear_semantics() {
    let doc = Ust1Document::default();
    let bytes = encode(&doc).unwrap();
    assert_eq!(bytes.len(), 88 * 4);
    assert_eq!(get_word(&bytes, 4), 0);
    assert_eq!(get_word(&bytes, 5) as usize, 88);
    assert_eq!(get_word(&bytes, 8), 0);
    assert_eq!(get_word(&bytes, 9), 0);
    assert_eq!(get_word(&bytes, 10), 0);
    for i in 0..12 {
        assert_eq!(get_word(&bytes, dir_base(i) + 4), 0);
        assert_eq!(get_word(&bytes, dir_base(i) + 5), 88);
    }
    assert_eq!(decode(&bytes).unwrap(), doc);

    let canonical = encode_canonical(&doc).unwrap();
    assert_eq!(canonical.len(), 88 * 4);
    assert_eq!(get_word(&canonical, 4), FLAG_CANONICAL_SORTED_ROWS);
    assert_eq!(decode(&canonical).unwrap(), doc);

    assert_eq!(decode(&[]), Err(Ust1Error::EmptyStream));
    assert_eq!(decode_clearable(&[]), Ok(None));
    assert_eq!(decode(&[0u8; 4]), Err(Ust1Error::TruncatedHeader));
    assert_eq!(decode_clearable(&[0u8; 4]), Err(Ust1Error::TruncatedHeader));
    assert_eq!(decode(&[0u8; 3]), Err(Ust1Error::UnalignedLength(3)));
    assert_eq!(decode(&[0u8; 60]), Err(Ust1Error::TruncatedHeader));
}

#[test]
fn fnv1a32_known_vectors_and_checksum_zeroing() {
    assert_eq!(fnv1a32(b""), 0x811c_9dc5);
    assert_eq!(fnv1a32(b"hello"), 0x4f9f_2cab);
    let bytes = encode_canonical(&sample_document()).unwrap();
    let declared = get_word(&bytes, 14);
    assert_eq!(compute_checksum(&bytes).unwrap(), declared);
    let mut zeroed = bytes.clone();
    set_word(&mut zeroed, 14, 0);
    assert_eq!(compute_checksum(&zeroed).unwrap(), declared);
    let mut updated = bytes.clone();
    set_word(&mut updated, 14, 0);
    assert_eq!(update_checksum(&mut updated).unwrap(), declared);
    assert_eq!(get_word(&updated, 14), declared);
    assert_eq!(
        update_checksum(&mut [0u8; 8]),
        Err(Ust1Error::TruncatedHeader)
    );
    // compute_checksum enforces the 16-word header so the zeroed checksum
    // word is always part of the hashed range.
    assert_eq!(compute_checksum(&[]), Err(Ust1Error::TruncatedHeader));
    assert_eq!(
        compute_checksum(&[0u8; 60]),
        Err(Ust1Error::TruncatedHeader)
    );
    assert_eq!(compute_checksum(&[0u8; 64]).unwrap(), fnv1a32(&[0u8; 64]));
    let mut header_zeroed = [0u8; 64];
    header_zeroed[15] = 1;
    let mut header_expect = header_zeroed;
    header_expect[56..60].fill(0);
    assert_eq!(
        compute_checksum(&header_zeroed).unwrap(),
        fnv1a32(&header_expect)
    );
}

#[test]
fn canonical_encode_is_deterministic_and_idempotent() {
    let doc = sample_document();
    let a = encode_canonical(&doc).unwrap();
    let b = encode_canonical(&doc).unwrap();
    assert_eq!(a, b);
    let once = canonicalize(&doc).unwrap();
    let twice = canonicalize(&once).unwrap();
    assert_eq!(once, twice);
    assert_eq!(encode_canonical(&once).unwrap(), a);
    let decoded = decode(&a).unwrap();
    assert_eq!(encode_canonical(&decoded).unwrap(), a);
}

#[test]
fn minus_zero_normalization_and_canonical_rejection() {
    let mut doc = sample_document();
    doc.tables.gradients[0].angle.value = -0.0;
    let noncanonical = encode(&doc).unwrap();
    // gradients is kind 0, rows start at word 88; row 0: kind(88), angle.unit(89),
    // angle.value(90)...
    assert_eq!(get_word(&noncanonical, 90), 0u32);
    let decoded = decode(&noncanonical).unwrap();
    assert_eq!(decoded.tables.gradients[0].angle.value.to_bits(), 0);

    // Non-canonical decoder accepts -0 bits and normalizes to +0.
    let plain = encode(&sample_document()).unwrap();
    let mut with_neg_zero = plain.clone();
    set_word(&mut with_neg_zero, 90, 0x8000_0000);
    fix_checksum(&mut with_neg_zero);
    let decoded = decode(&with_neg_zero).unwrap();
    assert_eq!(decoded.tables.gradients[0].angle.value.to_bits(), 0);

    // Canonical encoder writes +0 and rejects non-canonical -0 bit patterns.
    let canonical_doc_bytes = encode_canonical(&doc).unwrap();
    assert_eq!(get_word(&canonical_doc_bytes, 90), 0u32);
    let mut canonical_neg_zero = canonical_doc_bytes.clone();
    set_word(&mut canonical_neg_zero, 90, 0x8000_0000);
    fix_checksum(&mut canonical_neg_zero);
    assert_eq!(
        decode(&canonical_neg_zero),
        Err(Ust1Error::NonCanonicalNegativeZero {
            context: "gradients.angle"
        })
    );
}

#[test]
fn utf8_string_pool_roundtrip_with_empty_and_multibyte_strings() {
    let doc = Ust1Document {
        style_count: 1,
        strings: vec![
            "zeta".to_string(),
            String::new(),
            "汉字/😀".to_string(),
            "alpha".to_string(),
        ],
        tables: SideTables::default(),
    };
    let canonical = encode_canonical(&doc).unwrap();
    let decoded = decode(&canonical).unwrap();
    assert_eq!(
        decoded.strings,
        vec![
            String::new(),
            "alpha".to_string(),
            "zeta".to_string(),
            "汉字/😀".to_string(),
        ]
    );
    assert_eq!(decoded.string_id(1), Some(""));
    assert_eq!(decoded.string_id(2), Some("alpha"));
    assert_eq!(decoded.string_id(4), Some("汉字/😀"));
    assert_eq!(decoded.string_id(0), None);
    assert_eq!(decoded.string_id(5), None);
    // padding bytes in the canonical encoding are zero
    let pool_offset = get_word(&canonical, 9) as usize;
    let pool_words = get_word(&canonical, 10) as usize;
    let string_count = get_word(&canonical, 8) as usize;
    let offsets_start = pool_offset;
    let data_start = offsets_start + string_count + 1;
    let data_len = get_word(&canonical, offsets_start + string_count) as usize;
    let area_bytes = (pool_words - (string_count + 1)) * 4;
    assert!(area_bytes >= data_len && area_bytes - data_len < 4);
    let data_byte_start = data_start * 4;
    for b in &canonical[data_byte_start + data_len..data_byte_start + area_bytes] {
        assert_eq!(*b, 0);
    }

    let noncanonical = encode(&doc).unwrap();
    assert_eq!(decode(&noncanonical).unwrap(), doc);
}

#[test]
fn grid_tracks_extended_fields_and_font_chain_survive_decode() {
    let doc = sample_document();
    let decoded = decode(&encode(&doc).unwrap()).unwrap();
    let grid = decoded
        .tables
        .grid_tracks
        .iter()
        .find(|r| r.axis == 1)
        .unwrap();
    assert_eq!(grid.auto_flow, GRID_AUTO_FLOW_ROW | GRID_AUTO_FLOW_DENSE);
    assert_eq!(
        grid.column_start,
        GridLine {
            kind: 1,
            value: 2,
            name: 0
        }
    );
    assert_eq!(
        grid.column_end,
        GridLine {
            kind: 2,
            value: 3,
            name: 0
        }
    );
    assert_eq!(grid.row_start, GridLine::default());
    assert_eq!(grid.row_end, GridLine::default());
    assert_eq!(grid.template_areas, STR_AREA_HEADER);
    assert_eq!(grid.area, STR_LINE_ONE);
    assert_eq!(
        grid.grid_flags,
        GRID_FLAG_EXPLICIT | GRID_FLAG_TEMPLATE_AREAS_PRESENT
    );
    assert_eq!(grid.auto_columns.len(), 1);
    assert_eq!(grid.auto_columns[0].kind, 2);
    assert_eq!(grid.auto_columns[0].value, 60.0);
    assert!(grid.auto_rows.is_empty());

    let grid_both = decoded
        .tables
        .grid_tracks
        .iter()
        .find(|r| r.axis == 3)
        .unwrap();
    assert_eq!(grid_both.tracks.len(), grid_both.column_tracks.len());
    assert_eq!(grid_both.column_tracks[0].kind, 9);
    assert_eq!(grid_both.column_tracks[0].name_ids, vec![STR_LINE_NAME_A]);
    assert_eq!(grid_both.row_tracks[0].kind, 1);
    assert_eq!(
        grid_both.column_start,
        GridLine {
            kind: 3,
            value: 1,
            name: STR_SPIN
        }
    );
    assert_eq!(
        grid_both.column_end,
        GridLine {
            kind: 4,
            value: 2,
            name: STR_SPIN
        }
    );
    assert_eq!(grid_both.grid_flags, GRID_FLAG_EXPLICIT);
    assert!(grid_both.auto_columns.is_empty());
    assert_eq!(grid_both.auto_rows.len(), 1);
    assert_eq!(grid_both.auto_rows[0].kind, 1);

    let tx = decoded
        .tables
        .text_extras
        .iter()
        .find(|r| r.font_chain_id == 7)
        .unwrap();
    assert_eq!(tx.font_family_id, STR_ARIAL);
    assert!(tx.has_text_stroke);
    assert_eq!(tx.flex_basis_kind, 1);

    let clip = decoded
        .tables
        .clip_shapes
        .iter()
        .find(|r| r.kind == 2)
        .unwrap();
    assert_eq!(
        clip.radius,
        Axis {
            kind: 1,
            keyword: 0,
            unit: 1,
            value: 8.0,
            px_term: 0.0,
        }
    );
    assert_eq!(
        clip.radius_x,
        Axis {
            kind: 2,
            keyword: 2,
            unit: 0,
            value: 0.0,
            px_term: 0.0,
        }
    );
    assert_eq!(
        clip.radius_y,
        Axis {
            kind: 1,
            keyword: 0,
            unit: 8,
            value: -2.5,
            px_term: 1.25,
        }
    );
}

#[test]
fn grid_auto_tracks_derive_mask_bits_and_keep_base_mask_without_payload() {
    let make = |auto_columns: Vec<TrackNode>, auto_rows: Vec<TrackNode>| {
        let explicit = if auto_columns.is_empty() && auto_rows.is_empty() {
            0
        } else {
            GRID_FLAG_EXPLICIT
        };
        Ust1Document {
            style_count: 0,
            strings: Vec::new(),
            tables: SideTables {
                grid_tracks: vec![GridTracksRow {
                    axis: 1,
                    tracks: vec![TrackNode::simple(1)],
                    grid_flags: explicit,
                    auto_columns,
                    auto_rows,
                    ..GridTracksRow::default()
                }],
                ..SideTables::default()
            },
        }
    };
    // No auto payload: mask stays the pre-extension canonical 0x1f.
    let plain = make(Vec::new(), Vec::new());
    assert_eq!(grid_tracks_field_mask(&plain.tables.grid_tracks), 0x1f);
    let plain_bytes = encode(&plain).unwrap();
    assert_eq!(get_word(&plain_bytes, dir_base(TableKind::GridTracks.index()) + 2), 0x1f);

    // Each payload bit is set iff the table holds a non-empty list.
    let cols = make(vec![TrackNode::simple(1)], Vec::new());
    assert_eq!(
        grid_tracks_field_mask(&cols.tables.grid_tracks),
        0x1f | GRID_EXT_AUTO_COLUMNS
    );
    let rows = make(Vec::new(), vec![TrackNode::simple(1), TrackNode::simple(1)]);
    assert_eq!(
        grid_tracks_field_mask(&rows.tables.grid_tracks),
        0x1f | GRID_EXT_AUTO_ROWS
    );
    let both = make(vec![TrackNode::simple(1)], vec![TrackNode::simple(1)]);
    assert_eq!(
        grid_tracks_field_mask(&both.tables.grid_tracks),
        GRID_KNOWN_FIELD_MASK
    );

    for doc in [plain, cols, rows, both] {
        assert!(validate_document(&doc).is_ok());
        let bytes = encode(&doc).unwrap();
        let mask = grid_tracks_field_mask(&doc.tables.grid_tracks);
        assert_eq!(
            get_word(&bytes, dir_base(TableKind::GridTracks.index()) + 2),
            mask
        );
        let decoded = decode(&bytes).unwrap();
        assert_eq!(decoded, doc);
        assert_eq!(encode(&decoded).unwrap(), bytes, "non-canonical fixed point");
        let canon = encode_canonical(&doc).unwrap();
        assert_eq!(decode(&canon).unwrap(), canonicalize(&doc).unwrap());
        assert_eq!(
            get_word(&canon, dir_base(TableKind::GridTracks.index()) + 2),
            mask
        );
    }
}

#[test]
fn grid_auto_tracks_absent_and_empty_lists_roundtrip() {
    // A row with an empty auto list encodes no list words and decodes back to
    // an empty list; a table with a non-empty auto list marks the bit for all
    // rows and the empty row round-trips as a zero-count list.
    let doc = Ust1Document {
        style_count: 0,
        strings: Vec::new(),
        tables: SideTables {
            grid_tracks: vec![
                GridTracksRow {
                    axis: 1,
                    tracks: vec![TrackNode::simple(1)],
                    auto_columns: vec![TrackNode::simple(1)],
                    grid_flags: GRID_FLAG_EXPLICIT,
                    ..GridTracksRow::default()
                },
                GridTracksRow {
                    axis: 2,
                    tracks: vec![TrackNode::simple(1)],
                    auto_columns: Vec::new(),
                    auto_rows: Vec::new(),
                    ..GridTracksRow::default()
                },
            ],
            ..SideTables::default()
        },
    };
    let bytes = encode(&doc).unwrap();
    let mask = grid_tracks_field_mask(&doc.tables.grid_tracks);
    assert_eq!(mask, 0x1f | GRID_EXT_AUTO_COLUMNS);
    assert_eq!(decode(&bytes).unwrap(), doc);
    assert_eq!(encode(&decode(&bytes).unwrap()).unwrap(), bytes);
    let canon = encode_canonical(&doc).unwrap();
    let decoded_canon = decode(&canon).unwrap();
    assert_eq!(decoded_canon, canonicalize(&doc).unwrap());
}

#[test]
fn grid_flags_absent_and_explicit_empty_variants_are_valid() {
    let make = |grid_flags: u32, template_areas: u32| Ust1Document {
        style_count: 0,
        strings: vec!["areas".to_string()],
        tables: SideTables {
            grid_tracks: vec![GridTracksRow {
                axis: 1,
                tracks: vec![TrackNode::simple(1)],
                grid_flags,
                template_areas,
                ..GridTracksRow::default()
            }],
            ..SideTables::default()
        },
    };
    // all-default, absent
    let doc = make(0, 0);
    assert!(validate_document(&doc).is_ok());
    assert_eq!(decode(&encode(&doc).unwrap()).unwrap(), doc);
    assert_eq!(decode(&encode_canonical(&doc).unwrap()).unwrap(), doc);
    // explicit bit with all-default payload = explicitly declared empty
    let doc = make(GRID_FLAG_EXPLICIT, 0);
    assert!(validate_document(&doc).is_ok());
    assert_eq!(decode(&encode(&doc).unwrap()).unwrap(), doc);
    // templateAreasPresent alone requires explicit; both set means explicit empty
    let doc = make(GRID_FLAG_EXPLICIT | GRID_FLAG_TEMPLATE_AREAS_PRESENT, 0);
    assert!(validate_document(&doc).is_ok());
    assert_eq!(decode(&encode(&doc).unwrap()).unwrap(), doc);
    // template string with present bit set
    let doc = make(GRID_FLAG_EXPLICIT | GRID_FLAG_TEMPLATE_AREAS_PRESENT, 1);
    assert!(validate_document(&doc).is_ok());
    assert_eq!(decode(&encode(&doc).unwrap()).unwrap(), doc);
}
