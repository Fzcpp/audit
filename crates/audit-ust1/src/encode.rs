//! UST1 stream encoder (non-canonical and canonical).

use crate::canonical;
use crate::checksum;
use crate::codec::{
    encode_row_words, grid_tracks_field_mask, text_extras_field_mask, visit_kind_rows,
};
use crate::constants::*;
use crate::error::Ust1Error;
use crate::types::*;
use crate::validate;

/// Encode a document deterministically in its current order (flags bit0
/// clear). Duplicate rows/strings are rejected fail-closed.
pub fn encode(doc: &Ust1Document) -> Result<Vec<u8>, Ust1Error> {
    validate::validate_document(doc)?;
    build_stream(doc, false)
}

/// Canonicalize (sort/dedup strings and rows, remapping refs) and encode
/// with flags bit0 set. Equal logical documents produce identical bytes.
pub fn encode_canonical(doc: &Ust1Document) -> Result<Vec<u8>, Ust1Error> {
    let canonical_doc = canonical::canonicalize(doc)?;
    build_stream(&canonical_doc, true)
}

pub(crate) fn build_stream(doc: &Ust1Document, canonical: bool) -> Result<Vec<u8>, Ust1Error> {
    let mut table_entries: Vec<TableDirEntry> = Vec::with_capacity(UST1_TABLE_COUNT);
    let mut table_words: Vec<u32> = Vec::new();
    let mut cursor: usize = UST1_ROWS_BASE_OFFSET_WORDS;

    for kind in TableKind::ALL {
        let mask = if kind == TableKind::GridTracks {
            grid_tracks_field_mask(&doc.tables.grid_tracks)
        } else if kind == TableKind::TextExtras {
            text_extras_field_mask(&doc.tables.text_extras)
        } else {
            canonical_field_mask(kind)
        };
        let row_count = doc.tables.row_count(kind);
        if row_count > UST1_MAX_ROWS_PER_TABLE {
            return Err(Ust1Error::RowCountLimit {
                kind: kind.as_u32(),
                count: row_count as u32,
            });
        }
        let start = table_words.len();
        let mut count_seen = 0usize;
        visit_kind_rows(&doc.tables, kind, |_index, row| {
            let words = encode_row_words(kind, &row, mask)?;
            table_words.extend_from_slice(&words);
            count_seen += 1;
            Ok(())
        })?;
        if count_seen != row_count {
            return Err(Ust1Error::InvalidValue {
                context: "table row count mismatch",
                value: count_seen as u32,
            });
        }
        let words_len = table_words.len() - start;
        let offset = u32::try_from(cursor).map_err(|_| Ust1Error::WordCountOverflow {
            words: cursor,
            max: UST1_MAX_WORDS,
        })?;
        cursor = cursor
            .checked_add(words_len)
            .ok_or(Ust1Error::WordCountOverflow {
                words: usize::MAX,
                max: UST1_MAX_WORDS,
            })?;
        table_entries.push(TableDirEntry {
            kind,
            table_version: UST1_TABLE_VERSION,
            field_mask_lo: mask,
            field_mask_hi: 0,
            row_count: row_count as u32,
            rows_offset_words: offset,
        });
    }
    let (pool_offset, pool_words) = if doc.strings.is_empty() {
        (0u32, Vec::new())
    } else {
        let offset = u32::try_from(cursor).map_err(|_| Ust1Error::WordCountOverflow {
            words: cursor,
            max: UST1_MAX_WORDS,
        })?;
        let pool = build_pool(&doc.strings)?;
        (offset, pool)
    };
    let total_words = cursor
        .checked_add(pool_words.len())
        .ok_or(Ust1Error::WordCountOverflow {
            words: usize::MAX,
            max: UST1_MAX_WORDS,
        })?;
    if total_words > UST1_MAX_WORDS {
        return Err(Ust1Error::WordCountOverflow {
            words: total_words,
            max: UST1_MAX_WORDS,
        });
    }
    let string_count =
        u32::try_from(doc.strings.len()).map_err(|_| Ust1Error::WordCountOverflow {
            words: usize::MAX,
            max: UST1_MAX_WORDS,
        })?;

    let flags = (if canonical {
        FLAG_CANONICAL_SORTED_ROWS
    } else {
        0
    }) | (if doc.strings.is_empty() {
        0
    } else {
        FLAG_HAS_STRING_POOL
    });

    let mut words: Vec<u32> = Vec::with_capacity(total_words);
    words.push(UST1_MAGIC);
    words.push(UST1_VERSION);
    words.push(UST1_SCHEMA_REV);
    words.push(UST1_STYLE_SCHEMA_REV);
    words.push(flags);
    words.push(total_words as u32);
    words.push(doc.style_count);
    words.push(UST1_TABLE_COUNT as u32);
    words.push(string_count);
    words.push(pool_offset);
    words.push(pool_words.len() as u32);
    words.push(UST1_TABLE_DIR_OFFSET_WORDS);
    words.push(UST1_TABLE_DIR_WORDS as u32);
    words.push(0);
    words.push(0);
    words.push(0);
    for entry in &table_entries {
        words.push(entry.kind.as_u32());
        words.push(entry.table_version);
        words.push(entry.field_mask_lo);
        words.push(entry.field_mask_hi);
        words.push(entry.row_count);
        words.push(entry.rows_offset_words);
    }
    words.extend_from_slice(&table_words);
    words.extend_from_slice(&pool_words);
    debug_assert_eq!(words.len(), total_words);

    let mut bytes = Vec::with_capacity(total_words * 4);
    for word in &words {
        bytes.extend_from_slice(&word.to_le_bytes());
    }
    checksum::update_checksum(&mut bytes)?;
    Ok(bytes)
}

/// Build the string pool words: `(count + 1)` byte offsets followed by the
/// UTF-8 byte area padded to a u32 boundary with zero bytes.
pub(crate) fn build_pool(strings: &[String]) -> Result<Vec<u32>, Ust1Error> {
    let mut bytes: Vec<u8> = Vec::new();
    let mut offsets: Vec<u32> = Vec::with_capacity(strings.len() + 1);
    offsets.push(0);
    for s in strings {
        bytes.extend_from_slice(s.as_bytes());
        let len = u32::try_from(bytes.len()).map_err(|_| Ust1Error::WordCountOverflow {
            words: usize::MAX,
            max: UST1_MAX_WORDS,
        })?;
        offsets.push(len);
    }
    while !bytes.len().is_multiple_of(4) {
        bytes.push(0);
    }
    let mut words = offsets;
    words.reserve(bytes.len() / 4);
    for chunk in bytes.chunks_exact(4) {
        words.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
    }
    Ok(words)
}
