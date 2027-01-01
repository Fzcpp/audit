//! Strict fail-closed UST1 stream decoder and validator.

use std::cmp::Ordering;
use std::collections::BTreeSet;

use crate::checksum;
use crate::codec::{
    compare_words_le_bytes, decode_animations_row, decode_background_layers_row,
    decode_clip_shapes_row, decode_filter_row, decode_gradients_row, decode_grid_tracks_row,
    decode_images_row, decode_shadows_row, decode_table_styles_row, decode_text_extras_row,
    decode_transforms_row, encode_row_words, grid_tracks_field_mask, text_extras_field_mask, visit_kind_rows, WordReader,
};
use crate::constants::*;
use crate::error::Ust1Error;
use crate::types::*;
use crate::validate;

/// Decode and fully validate a UST1 stream. A zero-length slice is
/// [`Ust1Error::EmptyStream`]; use [`decode_clearable`] for clear semantics.
pub fn decode(bytes: &[u8]) -> Result<Ust1Document, Ust1Error> {
    decode_with_header(bytes).map(|decoded| decoded.document)
}

/// Decode and validate a UST1 stream, returning the parsed header, table
/// directory and decoded document.
pub fn decode_with_header(bytes: &[u8]) -> Result<DecodedUst1, Ust1Error> {
    if bytes.is_empty() {
        return Err(Ust1Error::EmptyStream);
    }
    if !bytes.len().is_multiple_of(4) {
        return Err(Ust1Error::UnalignedLength(bytes.len()));
    }
    let word_len = bytes.len() / 4;
    if word_len < UST1_HEADER_WORDS {
        return Err(Ust1Error::TruncatedHeader);
    }
    if word_len > UST1_MAX_WORDS {
        return Err(Ust1Error::WordCountOverflow {
            words: word_len,
            max: UST1_MAX_WORDS,
        });
    }
    let mut words: Vec<u32> = Vec::with_capacity(word_len);
    for chunk in bytes.chunks_exact(4) {
        words.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
    }

    let magic = words[0];
    if magic != UST1_MAGIC {
        return Err(Ust1Error::BadMagic(magic));
    }
    let version = words[1];
    if version != UST1_VERSION {
        return Err(Ust1Error::UnsupportedVersion(version));
    }
    let schema_rev = words[2];
    if schema_rev != UST1_SCHEMA_REV {
        return Err(Ust1Error::UnsupportedSchemaRev(schema_rev));
    }
    let style_schema_rev = words[3];
    if style_schema_rev != UST1_STYLE_SCHEMA_REV {
        return Err(Ust1Error::UnsupportedStyleSchemaRev(style_schema_rev));
    }
    let flags = words[4];
    if flags & !UST1_KNOWN_FLAGS != 0 {
        return Err(Ust1Error::UnknownFlags(flags));
    }
    if words[13] != 0 {
        return Err(Ust1Error::ReservedWordNonZero { word: 13 });
    }
    if words[15] != 0 {
        return Err(Ust1Error::ReservedWordNonZero { word: 15 });
    }
    let total_words = words[5];
    if total_words as usize > UST1_MAX_WORDS {
        return Err(Ust1Error::WordCountOverflow {
            words: total_words as usize,
            max: UST1_MAX_WORDS,
        });
    }
    if total_words as usize != word_len {
        return Err(Ust1Error::TotalWordsMismatch {
            declared: total_words,
            actual: word_len,
        });
    }
    let declared_checksum = words[14];
    let computed_checksum = checksum::compute_checksum(bytes)?;
    if declared_checksum != computed_checksum {
        return Err(Ust1Error::ChecksumMismatch {
            declared: declared_checksum,
            computed: computed_checksum,
        });
    }

    let style_count = words[6];
    let table_count = words[7];
    if table_count as usize != UST1_TABLE_COUNT {
        return Err(Ust1Error::BadTableCount(table_count));
    }
    let string_count = words[8];
    let string_pool_offset = words[9];
    let string_pool_words = words[10];
    let table_dir_offset = words[11];
    if table_dir_offset != UST1_TABLE_DIR_OFFSET_WORDS {
        return Err(Ust1Error::BadTableDirOffset(table_dir_offset));
    }
    let table_dir_words = words[12];
    if table_dir_words as usize != UST1_TABLE_DIR_WORDS {
        return Err(Ust1Error::BadTableDirWords(table_dir_words));
    }
    let table_dir_end = table_dir_offset as usize + table_dir_words as usize;

    let canonical = flags & FLAG_CANONICAL_SORTED_ROWS != 0;
    let has_pool = flags & FLAG_HAS_STRING_POOL != 0;
    if has_pool {
        if string_count == 0 || string_pool_words == 0 || string_pool_offset == 0 {
            return Err(Ust1Error::StringPoolFlagMismatch);
        }
    } else if string_count != 0 || string_pool_words != 0 || string_pool_offset != 0 {
        return Err(Ust1Error::StringPoolFlagMismatch);
    }

    if word_len < UST1_ROWS_BASE_OFFSET_WORDS || word_len < table_dir_end {
        return Err(Ust1Error::TruncatedTableDirectory);
    }

    let mut directory: Vec<TableDirEntry> = Vec::with_capacity(UST1_TABLE_COUNT);
    for index in 0..UST1_TABLE_COUNT {
        let base = UST1_HEADER_WORDS + index * UST1_TABLE_DIR_ENTRY_WORDS;
        let entry = words
            .get(base..base + UST1_TABLE_DIR_ENTRY_WORDS)
            .ok_or(Ust1Error::TruncatedTableDirectory)?;
        let kind_raw = entry[0];
        if kind_raw as usize != index {
            return Err(Ust1Error::BadTableKind {
                index,
                kind: kind_raw,
            });
        }
        let kind = TableKind::from_u32(kind_raw).expect("kind index validated");
        let table_version = entry[1];
        if table_version != UST1_TABLE_VERSION {
            return Err(Ust1Error::UnsupportedTableVersion {
                kind: kind_raw,
                version: table_version,
            });
        }
        let field_mask_lo = entry[2];
        let field_mask_hi = entry[3];
        if field_mask_hi != 0 || field_mask_lo & !known_field_mask(kind) != 0 {
            return Err(Ust1Error::UnknownFieldMask {
                kind: kind_raw,
                lo: field_mask_lo,
                hi: field_mask_hi,
            });
        }
        let canonical_mask_ok = if kind == TableKind::GridTracks {
            field_mask_lo & GRID_CANONICAL_BASE_FIELD_MASK == GRID_CANONICAL_BASE_FIELD_MASK
        } else if kind == TableKind::TextExtras {
            field_mask_lo & TEXT_EXTRAS_CANONICAL_FIELD_MASK == TEXT_EXTRAS_CANONICAL_FIELD_MASK
        } else {
            field_mask_lo == canonical_field_mask(kind)
        };
        if canonical && (!canonical_mask_ok || field_mask_hi != 0) {
            return Err(Ust1Error::NonCanonicalFieldMask {
                kind: kind_raw,
                lo: field_mask_lo,
                hi: field_mask_hi,
            });
        }
        let row_count = entry[4];
        if row_count as usize > UST1_MAX_ROWS_PER_TABLE {
            return Err(Ust1Error::RowCountLimit {
                kind: kind_raw,
                count: row_count,
            });
        }
        let rows_offset_words = entry[5];
        directory.push(TableDirEntry {
            kind,
            table_version,
            field_mask_lo,
            field_mask_hi,
            row_count,
            rows_offset_words,
        });
    }
    let directory: [TableDirEntry; UST1_TABLE_COUNT] = directory
        .try_into()
        .map_err(|_| Ust1Error::BadTableCount(table_count))?;

    let mut reader = WordReader::new(&words, UST1_ROWS_BASE_OFFSET_WORDS, word_len, canonical);
    let mut tables = SideTables::default();

    for entry in &directory {
        let expected_offset =
            u32::try_from(reader.cursor()).map_err(|_| Ust1Error::WordCountOverflow {
                words: reader.cursor(),
                max: UST1_MAX_WORDS,
            })?;
        if entry.rows_offset_words != expected_offset {
            return Err(Ust1Error::RowsOffsetMismatch {
                kind: entry.kind.as_u32(),
                declared: entry.rows_offset_words,
                expected: expected_offset,
            });
        }
        let row_count = entry.row_count as usize;
        let min_words = min_row_words(entry.kind, entry.field_mask_lo);
        if row_count > reader.remaining() / min_words {
            return Err(Ust1Error::RowCountOverflow {
                kind: entry.kind.as_u32(),
                count: entry.row_count,
            });
        }
        match entry.kind {
            TableKind::Gradients => {
                for _ in 0..row_count {
                    tables.gradients.push(decode_gradients_row(&mut reader)?);
                }
            }
            TableKind::Shadows => {
                for _ in 0..row_count {
                    tables.shadows.push(decode_shadows_row(&mut reader)?);
                }
            }
            TableKind::Transforms => {
                for _ in 0..row_count {
                    tables.transforms.push(decode_transforms_row(&mut reader)?);
                }
            }
            TableKind::ClipShapes => {
                for _ in 0..row_count {
                    tables
                        .clip_shapes
                        .push(decode_clip_shapes_row(&mut reader)?);
                }
            }
            TableKind::Filters => {
                for _ in 0..row_count {
                    tables.filters.push(decode_filter_row(&mut reader)?);
                }
            }
            TableKind::BackdropFilters => {
                for _ in 0..row_count {
                    tables
                        .backdrop_filters
                        .push(decode_filter_row(&mut reader)?);
                }
            }
            TableKind::BackgroundLayers => {
                for _ in 0..row_count {
                    tables
                        .background_layers
                        .push(decode_background_layers_row(&mut reader)?);
                }
            }
            TableKind::GridTracks => {
                for _ in 0..row_count {
                    tables
                        .grid_tracks
                        .push(decode_grid_tracks_row(&mut reader, entry.field_mask_lo)?);
                }
                let derived =
                    grid_tracks_field_mask(&tables.grid_tracks) & GRID_PAYLOAD_FIELD_MASK;
                if entry.field_mask_lo & GRID_PAYLOAD_FIELD_MASK != derived {
                    return Err(Ust1Error::NonCanonicalFieldMask {
                        kind: entry.kind.as_u32(),
                        lo: entry.field_mask_lo,
                        hi: entry.field_mask_hi,
                    });
                }
            }
            TableKind::Animations => {
                for _ in 0..row_count {
                    tables.animations.push(decode_animations_row(&mut reader)?);
                }
            }
            TableKind::TextExtras => {
                for _ in 0..row_count {
                    tables
                        .text_extras
                        .push(decode_text_extras_row(&mut reader, entry.field_mask_lo)?);
                }
                let derived = text_extras_field_mask(&tables.text_extras)
                    & TEXT_EXTRAS_PAYLOAD_FIELD_MASK;
                if entry.field_mask_lo & TEXT_EXTRAS_PAYLOAD_FIELD_MASK != derived {
                    return Err(Ust1Error::NonCanonicalFieldMask {
                        kind: entry.kind.as_u32(),
                        lo: entry.field_mask_lo,
                        hi: entry.field_mask_hi,
                    });
                }
            }
            TableKind::TableStyles => {
                for _ in 0..row_count {
                    tables
                        .table_styles
                        .push(decode_table_styles_row(&mut reader)?);
                }
            }
            TableKind::Images => {
                for _ in 0..row_count {
                    tables.images.push(decode_images_row(&mut reader)?);
                }
            }
        }
    }

    let cursor = reader.cursor();
    let strings = if has_pool {
        let expected_offset = u32::try_from(cursor).map_err(|_| Ust1Error::WordCountOverflow {
            words: cursor,
            max: UST1_MAX_WORDS,
        })?;
        if string_pool_offset != expected_offset {
            return Err(Ust1Error::StringPoolOffsetMismatch {
                declared: string_pool_offset,
                expected: expected_offset,
            });
        }
        let available = word_len - cursor;
        if string_pool_words as usize > available {
            return Err(Ust1Error::StringPoolSizeMismatch {
                declared: string_pool_words,
                available: available as u32,
            });
        }
        if (string_pool_words as usize) < available {
            return Err(Ust1Error::TrailingWords {
                extra_words: available - string_pool_words as usize,
            });
        }
        let pool = &words[cursor..cursor + string_pool_words as usize];
        decode_pool(pool, string_count, canonical)?
    } else {
        if cursor != word_len {
            return Err(Ust1Error::TrailingWords {
                extra_words: word_len - cursor,
            });
        }
        Vec::new()
    };

    let ctx = validate::RefCtx {
        strings: strings.len() as u32,
        counts: row_counts_u32(&tables),
    };
    validate::validate_tables(&tables, &ctx, false)?;

    for entry in &directory {
        let mut seen: BTreeSet<Vec<u32>> = BTreeSet::new();
        let mut previous: Option<Vec<u32>> = None;
        visit_kind_rows(&tables, entry.kind, |index, row| {
            let words = encode_row_words(entry.kind, &row, entry.field_mask_lo)?;
            if !seen.insert(words.clone()) {
                return Err(Ust1Error::DuplicateRow {
                    kind: entry.kind.as_u32(),
                    index,
                });
            }
            if canonical {
                if let Some(prev) = &previous {
                    if compare_words_le_bytes(prev, &words) != Ordering::Less {
                        return Err(Ust1Error::RowsNotSorted {
                            kind: entry.kind.as_u32(),
                            index,
                        });
                    }
                }
                previous = Some(words);
            }
            Ok(())
        })?;
    }

    let header = Ust1Header {
        magic,
        version,
        schema_rev,
        style_schema_rev,
        flags,
        total_words,
        style_count,
        table_count,
        string_count,
        string_pool_offset_words: string_pool_offset,
        string_pool_word_count: string_pool_words,
        table_dir_offset_words: table_dir_offset,
        table_dir_word_count: table_dir_words,
        checksum32: declared_checksum,
    };
    Ok(DecodedUst1 {
        header,
        directory,
        document: Ust1Document {
            style_count,
            strings,
            tables,
        },
    })
}

/// Decode a stream with clear semantics: an empty byte slice maps to
/// `Ok(None)` (clear), while any non-empty malformed input stays an error.
pub fn decode_clearable(bytes: &[u8]) -> Result<Option<Ust1Document>, Ust1Error> {
    if bytes.is_empty() {
        return Ok(None);
    }
    decode(bytes).map(Some)
}

/// Full validate pass over encoded bytes; returns the parsed header.
pub fn validate_bytes(bytes: &[u8]) -> Result<Ust1Header, Ust1Error> {
    decode_with_header(bytes).map(|decoded| decoded.header)
}

fn row_counts_u32(tables: &SideTables) -> [u32; UST1_TABLE_COUNT] {
    let counts = tables.row_counts();
    let mut out = [0u32; UST1_TABLE_COUNT];
    for (i, count) in counts.iter().enumerate() {
        out[i] = *count as u32;
    }
    out
}

fn decode_pool(pool: &[u32], string_count: u32, canonical: bool) -> Result<Vec<String>, Ust1Error> {
    let count = string_count as usize;
    let offset_words = count.checked_add(1).ok_or(Ust1Error::StringCountMismatch {
        count: string_count,
        pool_words: pool.len() as u32,
    })?;
    if offset_words > pool.len() {
        return Err(Ust1Error::StringCountMismatch {
            count: string_count,
            pool_words: pool.len() as u32,
        });
    }
    let offsets = &pool[..offset_words];
    if offsets[0] != 0 {
        return Err(Ust1Error::StringOffsetsNotMonotonic { index: 0 });
    }
    let byte_len = (pool.len() - offset_words) * 4;
    for i in 1..offset_words {
        let prev = offsets[i - 1] as usize;
        let cur = offsets[i] as usize;
        if cur < prev {
            return Err(Ust1Error::StringOffsetsNotMonotonic { index: i });
        }
        if cur > byte_len {
            return Err(Ust1Error::StringOffsetOutOfBounds { index: i });
        }
    }
    let data_len = *offsets.last().expect("offset table has at least one entry") as usize;
    if data_len > byte_len {
        return Err(Ust1Error::StringOffsetOutOfBounds { index: count });
    }
    let padding = byte_len - data_len;
    if padding > 3 {
        return Err(Ust1Error::LimitExceeded {
            context: "stringPool.padding",
            value: padding as u32,
            limit: 3,
        });
    }
    let mut data = Vec::with_capacity(byte_len);
    for word in &pool[offset_words..] {
        data.extend_from_slice(&word.to_le_bytes());
    }
    if data[data_len..].iter().any(|&b| b != 0) {
        return Err(Ust1Error::StringPoolPaddingNonZero);
    }
    let mut strings: Vec<String> = Vec::new();
    let mut seen: BTreeSet<&str> = BTreeSet::new();
    let mut previous: Option<&str> = None;
    for i in 0..count {
        let start = offsets[i] as usize;
        let end = offsets[i + 1] as usize;
        let slice = &data[start..end];
        let text = std::str::from_utf8(slice).map_err(|_| Ust1Error::InvalidUtf8 { index: i })?;
        if !seen.insert(text) {
            return Err(Ust1Error::DuplicateString { index: i });
        }
        if canonical {
            if let Some(prev) = previous {
                if prev.as_bytes() >= text.as_bytes() {
                    return Err(Ust1Error::StringsNotSorted { index: i });
                }
            }
            previous = Some(text);
        }
        strings.push(text.to_owned());
    }
    Ok(strings)
}
