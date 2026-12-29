mod common;

use std::cmp::Ordering;

use audit_ust1::*;
use common::*;

fn compare_le_bytes(a: &[u32], b: &[u32]) -> Ordering {
    let common = a.len().min(b.len());
    for i in 0..common {
        if a[i] != b[i] {
            return a[i].to_le_bytes().cmp(&b[i].to_le_bytes());
        }
    }
    a.len().cmp(&b.len())
}

fn assert_canonical_rows_sorted(doc: &Ust1Document) {
    for kind in TableKind::ALL {
        let rows = table_row_words(doc, kind);
        for i in 1..rows.len() {
            assert_eq!(
                compare_le_bytes(&rows[i - 1], &rows[i]),
                Ordering::Less,
                "table {} rows {} and {} are not strictly ascending",
                kind.name(),
                i - 1,
                i
            );
        }
    }
}

#[test]
fn canonicalize_sorts_dedups_strings_and_remaps_ids() {
    let mut doc = Ust1Document {
        style_count: 0,
        strings: vec![
            "zeta".to_string(),
            "alpha".to_string(),
            "alpha".to_string(),
            "beta".to_string(),
            "line".to_string(),
        ],
        tables: SideTables::default(),
    };
    doc.tables.text_extras.push(TextExtrasRow {
        font_family_id: 1, // zeta -> canonical 4
        ..TextExtrasRow::default()
    });
    doc.tables.images.push(ImagesRow {
        resource_id: 2, // alpha -> canonical 1
        object_position_x: Axis::unset(),
        object_position_y: Axis::unset(),
        ..ImagesRow::default()
    });
    doc.tables.filters.push(FilterRow {
        steps: vec![FilterStep {
            kind: 10,
            resource_id: 4, // beta -> canonical 2
            color: [0.0, 0.0, 0.0, 1.0],
            ..FilterStep::default()
        }],
    });
    doc.tables.animations.push(AnimationsRow {
        entries: vec![
            AnimationEntry {
                entry_kind: 1,
                keyframes_ref: 1, // zeta -> canonical 4
                duration: 1.0,
                easing_kind: 1,
                easing_keyword: 1,
                direction: 1,
                play_state: 1,
                ..AnimationEntry::default()
            },
            AnimationEntry {
                entry_kind: 2,
                property_id: 4, // beta -> canonical 2
                duration: 0.5,
                ..AnimationEntry::default()
            },
        ],
    });
    doc.tables.grid_tracks.push(GridTracksRow {
        axis: 1,
        tracks: vec![TrackNode {
            kind: 9,
            name_ids: vec![5], // line -> canonical 3
            ..TrackNode::simple(9)
        }],
        column_start: GridLine {
            kind: 3,
            value: 1,
            name: 1,
        }, // zeta -> 4
        template_areas: 4, // beta -> 2
        area: 5,           // line -> 3
        grid_flags: GRID_FLAG_EXPLICIT | GRID_FLAG_TEMPLATE_AREAS_PRESENT,
        ..GridTracksRow::default()
    });

    let canonical = canonicalize(&doc).unwrap();
    assert_eq!(canonical.strings, vec!["alpha", "beta", "line", "zeta"]);
    assert_eq!(canonical.tables.text_extras[0].font_family_id, 4);
    assert_eq!(
        canonical.string_id(canonical.tables.text_extras[0].font_family_id),
        Some("zeta")
    );
    assert_eq!(canonical.tables.images[0].resource_id, 1);
    assert_eq!(
        canonical.string_id(canonical.tables.images[0].resource_id),
        Some("alpha")
    );
    assert_eq!(canonical.tables.filters[0].steps[0].resource_id, 2);
    assert_eq!(
        canonical.string_id(canonical.tables.filters[0].steps[0].resource_id),
        Some("beta")
    );

    let entries = &canonical.tables.animations[0].entries;
    assert_eq!(entries[0].keyframes_ref, 4);
    assert_eq!(canonical.string_id(entries[0].keyframes_ref), Some("zeta"));
    assert_eq!(entries[1].property_id, 2);
    assert_eq!(canonical.string_id(entries[1].property_id), Some("beta"));

    let grid = &canonical.tables.grid_tracks[0];
    assert_eq!(grid.template_areas, 2);
    assert_eq!(canonical.string_id(grid.template_areas), Some("beta"));
    assert_eq!(grid.area, 3);
    assert_eq!(canonical.string_id(grid.area), Some("line"));
    assert_eq!(
        grid.column_start,
        GridLine {
            kind: 3,
            value: 1,
            name: 4
        }
    );
    assert_eq!(canonical.string_id(grid.column_start.name), Some("zeta"));
    assert_eq!(grid.tracks[0].name_ids, vec![3]);
    assert_eq!(
        canonical.string_id(grid.tracks[0].name_ids[0]),
        Some("line")
    );

    let bytes = encode_canonical(&doc).unwrap();
    let decoded = decode(&bytes).unwrap();
    assert_eq!(decoded, canonical);
}

fn gradient_a() -> GradientRow {
    GradientRow {
        kind: 1,
        angle: Length::new(1, 45.0, 0.0),
        stops: vec![GradientStop {
            offset: Length::new(2, 0.0, 0.0),
            color: [1.0, 0.0, 0.0, 1.0],
        }],
        ..GradientRow::default()
    }
}

fn gradient_b() -> GradientRow {
    GradientRow {
        kind: 2,
        shape: 1,
        stops: vec![GradientStop {
            offset: Length::new(2, 0.0, 0.0),
            color: [1.0, 1.0, 1.0, 1.0],
        }],
        ..GradientRow::default()
    }
}

fn shadow_with_offset(offset_x: f32) -> ShadowsRow {
    ShadowsRow {
        target: 1,
        layers: vec![ShadowLayer {
            offset_x,
            offset_y: 0.0,
            blur: 0.0,
            spread: 0.0,
            color: [0.0, 0.0, 0.0, 1.0],
            inset: false,
        }],
        ..ShadowsRow::default()
    }
}

#[test]
fn canonicalize_dedups_sorts_rows_and_remaps_cross_refs() {
    let g_a = gradient_a();
    let g_b = gradient_b();
    let s_a = shadow_with_offset(1.0);
    let s_b = shadow_with_offset(2.0);

    let mut doc = Ust1Document {
        style_count: 0,
        strings: Vec::new(),
        tables: SideTables::default(),
    };
    doc.tables.gradients = vec![g_a.clone(), g_b.clone(), g_a.clone()];
    doc.tables.shadows = vec![s_a.clone(), s_b.clone(), s_a.clone()];
    doc.tables.filters = vec![
        FilterRow {
            steps: vec![FilterStep {
                kind: 11,
                shadow_ref: 2, // s_b
                blur: 2.0,
                color: [0.0, 0.0, 0.0, 1.0],
                ..FilterStep::default()
            }],
        },
        FilterRow {
            steps: vec![FilterStep {
                kind: 11,
                shadow_ref: 3, // duplicate s_a
                blur: 3.0,
                color: [0.0, 0.0, 0.0, 1.0],
                ..FilterStep::default()
            }],
        },
    ];
    doc.tables.background_layers = vec![
        BackgroundLayersRow {
            layers: vec![BackgroundLayer {
                kind: 2,
                gradient_ref: 1, // g_a
                ..BackgroundLayer::default()
            }],
        },
        BackgroundLayersRow {
            layers: vec![BackgroundLayer {
                kind: 2,
                gradient_ref: 2, // g_b
                ..BackgroundLayer::default()
            }],
        },
    ];

    let canonical = canonicalize(&doc).unwrap();
    // duplicates collapsed
    assert_eq!(canonical.tables.gradients.len(), 2);
    assert_eq!(canonical.tables.shadows.len(), 2);
    // gA (first word kind 1) sorts before gB (kind 2).
    assert_eq!(canonical.tables.gradients[0], g_a);
    assert_eq!(canonical.tables.gradients[1], g_b);
    // little-endian byte compare: 2.0f32 bits (00 00 00 40) < 1.0f32 bits (00 00 80 3f)
    assert_eq!(canonical.tables.shadows[0], s_b);
    assert_eq!(canonical.tables.shadows[1], s_a);
    // filter shadow refs remapped to the canonical shadow row ids and deduped
    assert_eq!(canonical.tables.filters.len(), 2);
    let mut refs: Vec<u32> = canonical
        .tables
        .filters
        .iter()
        .map(|row| row.steps[0].shadow_ref)
        .collect();
    refs.sort_unstable();
    assert_eq!(refs, vec![1, 2]);
    for row in &canonical.tables.filters {
        let target = &canonical.tables.shadows[(row.steps[0].shadow_ref - 1) as usize];
        assert!(target == &s_a || target == &s_b);
    }
    // background layer gradient refs remapped to canonical gradient ids
    let mut bg_refs: Vec<u32> = canonical
        .tables
        .background_layers
        .iter()
        .map(|row| row.layers[0].gradient_ref)
        .collect();
    bg_refs.sort_unstable();
    assert_eq!(bg_refs, vec![1, 2]);

    assert_canonical_rows_sorted(&canonical);
    let bytes = encode_canonical(&doc).unwrap();
    let decoded = decode(&bytes).unwrap();
    assert_eq!(decoded, canonical);
}

fn build_order_doc(reverse: bool, duplicates: bool) -> Ust1Document {
    let g_a = gradient_a();
    let g_b = gradient_b();
    let s_a = shadow_with_offset(1.0);
    let s_b = shadow_with_offset(2.0);

    let (gradients, gid_a, gid_b) = if reverse {
        (vec![g_b.clone(), g_a.clone()], 2u32, 1u32)
    } else {
        (vec![g_a.clone(), g_b.clone()], 1u32, 2u32)
    };
    let (shadows, sid_a, sid_b) = if reverse {
        (vec![s_b.clone(), s_a.clone()], 2u32, 1u32)
    } else {
        (vec![s_a.clone(), s_b.clone()], 1u32, 2u32)
    };
    let mut gradients = gradients;
    let mut shadows = shadows;
    if duplicates {
        gradients.push(g_a.clone());
        shadows.push(s_b.clone());
    }
    let filters = vec![
        FilterRow {
            steps: vec![FilterStep {
                kind: 11,
                shadow_ref: sid_a,
                blur: 2.0,
                color: [0.0, 0.0, 0.0, 1.0],
                ..FilterStep::default()
            }],
        },
        FilterRow {
            steps: vec![FilterStep {
                kind: 11,
                shadow_ref: sid_b,
                blur: 3.0,
                color: [0.0, 0.0, 0.0, 1.0],
                ..FilterStep::default()
            }],
        },
    ];
    let background_layers = vec![
        BackgroundLayersRow {
            layers: vec![BackgroundLayer {
                kind: 2,
                gradient_ref: gid_a,
                ..BackgroundLayer::default()
            }],
        },
        BackgroundLayersRow {
            layers: vec![BackgroundLayer {
                kind: 2,
                gradient_ref: gid_b,
                ..BackgroundLayer::default()
            }],
        },
    ];
    Ust1Document {
        style_count: 5,
        strings: Vec::new(),
        tables: SideTables {
            gradients,
            shadows,
            filters,
            background_layers,
            ..SideTables::default()
        },
    }
}

#[test]
fn canonical_bytes_independent_of_row_order_insertion_and_duplicates() {
    let base = encode_canonical(&build_order_doc(false, false)).unwrap();
    let reversed = encode_canonical(&build_order_doc(true, false)).unwrap();
    let duplicated = encode_canonical(&build_order_doc(false, true)).unwrap();
    let reversed_duplicated = encode_canonical(&build_order_doc(true, true)).unwrap();
    assert_eq!(base, reversed);
    assert_eq!(base, duplicated);
    assert_eq!(base, reversed_duplicated);
    let decoded = decode(&base).unwrap();
    assert_eq!(decoded.tables.gradients.len(), 2);
    assert_eq!(decoded.tables.shadows.len(), 2);
    assert_eq!(decoded.tables.filters.len(), 2);
    assert_eq!(decoded.tables.background_layers.len(), 2);
    assert_eq!(decoded.tables.shadows[0], shadow_with_offset(2.0));
    assert_eq!(decoded.tables.shadows[1], shadow_with_offset(1.0));
}

#[test]
fn canonical_flag_rejects_unsorted_rows_strings_and_noncanonical_masks() {
    // Unsorted rows: gB (kind 2) before gA (kind 1).
    let doc = Ust1Document {
        tables: SideTables {
            gradients: vec![gradient_b(), gradient_a()],
            ..SideTables::default()
        },
        ..Ust1Document::default()
    };
    let mut bytes = encode(&doc).unwrap();
    set_word(&mut bytes, 4, FLAG_CANONICAL_SORTED_ROWS);
    fix_checksum(&mut bytes);
    assert_eq!(
        decode(&bytes),
        Err(Ust1Error::RowsNotSorted { kind: 0, index: 1 })
    );

    // Unsorted strings: "b" before "a".
    let doc = Ust1Document {
        strings: vec!["b".to_string(), "a".to_string()],
        ..Ust1Document::default()
    };
    let mut bytes = encode(&doc).unwrap();
    set_word(
        &mut bytes,
        4,
        FLAG_CANONICAL_SORTED_ROWS | FLAG_HAS_STRING_POOL,
    );
    fix_checksum(&mut bytes);
    assert_eq!(
        decode(&bytes),
        Err(Ust1Error::StringsNotSorted { index: 1 })
    );

    // Canonical flag requires canonical full field masks.
    let empty = encode(&Ust1Document::default()).unwrap();
    let text_mask_word = dir_base(TableKind::TextExtras.index()) + 2;
    assert_eq!(
        get_word(&empty, text_mask_word),
        TEXT_EXTRAS_KNOWN_FIELD_MASK
    );
    let mut canonical_bytes = empty.clone();
    set_word(&mut canonical_bytes, 4, FLAG_CANONICAL_SORTED_ROWS);
    set_word(&mut canonical_bytes, text_mask_word, 0);
    fix_checksum(&mut canonical_bytes);
    assert_eq!(
        decode(&canonical_bytes),
        Err(Ust1Error::NonCanonicalFieldMask {
            kind: TableKind::TextExtras.as_u32(),
            lo: 0,
            hi: 0
        })
    );
    // Without the canonical flag the subset mask is accepted for empty rows.
    let mut relaxed = empty.clone();
    set_word(&mut relaxed, text_mask_word, 0);
    fix_checksum(&mut relaxed);
    assert_eq!(decode(&relaxed).unwrap(), Ust1Document::default());
}

#[test]
fn encode_rejects_duplicates_and_canonicalize_removes_them() {
    // Duplicate rows
    let doc = Ust1Document {
        tables: SideTables {
            gradients: vec![gradient_a(), gradient_a()],
            ..SideTables::default()
        },
        ..Ust1Document::default()
    };
    assert_eq!(
        validate_document(&doc),
        Err(Ust1Error::DuplicateRow { kind: 0, index: 1 })
    );
    assert_eq!(
        encode(&doc),
        Err(Ust1Error::DuplicateRow { kind: 0, index: 1 })
    );
    let canonical = canonicalize(&doc).unwrap();
    assert_eq!(canonical.tables.gradients.len(), 1);
    let bytes = encode_canonical(&doc).unwrap();
    assert_eq!(decode(&bytes).unwrap().tables.gradients.len(), 1);

    // Duplicate strings
    let doc = Ust1Document {
        strings: vec!["alpha".to_string(), "alpha".to_string()],
        ..Ust1Document::default()
    };
    assert_eq!(
        validate_document(&doc),
        Err(Ust1Error::DuplicateString { index: 1 })
    );
    assert_eq!(encode(&doc), Err(Ust1Error::DuplicateString { index: 1 }));
    let canonical = canonicalize(&doc).unwrap();
    assert_eq!(canonical.strings, vec!["alpha"]);
    let bytes = encode_canonical(&doc).unwrap();
    assert_eq!(decode(&bytes).unwrap().strings, vec!["alpha"]);
}

#[test]
fn canonicalize_remaps_auto_track_strings_and_keeps_auto_payload_in_row_key() {
    let doc = Ust1Document {
        style_count: 0,
        strings: vec![
            "zeta".to_string(),
            "alpha".to_string(),
            "alpha".to_string(),
            "beta".to_string(),
            "line".to_string(),
        ],
        tables: SideTables {
            grid_tracks: vec![
                GridTracksRow {
                    axis: 1,
                    tracks: vec![TrackNode::simple(1)],
                    auto_columns: vec![TrackNode {
                        kind: 9,
                        name_ids: vec![4], // beta -> canonical 2
                        ..TrackNode::simple(9)
                    }],
                    auto_rows: vec![TrackNode {
                        kind: 9,
                        name_ids: vec![5], // line -> canonical 3
                        ..TrackNode::simple(9)
                    }],
                    grid_flags: GRID_FLAG_EXPLICIT,
                    ..GridTracksRow::default()
                },
                GridTracksRow {
                    axis: 1,
                    tracks: vec![TrackNode::simple(1)],
                    auto_columns: vec![TrackNode {
                        kind: 9,
                        name_ids: vec![2], // alpha -> canonical 1
                        ..TrackNode::simple(9)
                    }],
                    grid_flags: GRID_FLAG_EXPLICIT,
                    ..GridTracksRow::default()
                },
            ],
            ..SideTables::default()
        },
    };
    let canonical = canonicalize(&doc).unwrap();
    assert_eq!(canonical.strings, vec!["alpha", "beta", "line", "zeta"]);
    assert_eq!(
        grid_tracks_field_mask(&canonical.tables.grid_tracks),
        GRID_KNOWN_FIELD_MASK
    );
    assert_eq!(
        canonical.tables.grid_tracks.len(),
        2,
        "rows differing only in auto payload are not deduplicated"
    );
    let by_name = |name: &str| {
        canonical
            .tables
            .grid_tracks
            .iter()
            .find(|row| {
                row.auto_columns
                    .first()
                    .is_some_and(|node| canonical.string_id(node.name_ids[0]) == Some(name))
            })
            .unwrap_or_else(|| panic!("row with auto column name {name}"))
    };
    let alpha_row = by_name("alpha");
    assert!(alpha_row.auto_rows.is_empty());
    let beta_row = by_name("beta");
    assert_eq!(canonical.string_id(beta_row.auto_rows[0].name_ids[0]), Some("line"));
    let bytes = encode_canonical(&doc).unwrap();
    assert_eq!(decode(&bytes).unwrap(), canonical);
}
