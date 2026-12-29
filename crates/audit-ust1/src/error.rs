//! Typed fail-closed errors returned by the UST1 codec.

use std::fmt;

use crate::constants::UST1_MAX_ROWS_PER_TABLE;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ust1Error {
    /// Zero-length input to strict `decode`; distinct from a truncated header.
    /// `decode_clearable` maps this case to `Ok(None)`.
    EmptyStream,
    /// Byte length is not a multiple of 4 (word aligned).
    UnalignedLength(usize),
    /// Non-empty input shorter than the 16-word header.
    TruncatedHeader,
    /// Non-empty input shorter than the full 16-word header plus 72-word
    /// table directory (word 88), even when header and checksum are valid.
    TruncatedTableDirectory,
    /// Bounds/truncation failure while reading the named field.
    Truncated {
        context: &'static str,
    },
    BadMagic(u32),
    UnsupportedVersion(u32),
    UnsupportedSchemaRev(u32),
    UnsupportedStyleSchemaRev(u32),
    UnknownFlags(u32),
    StringPoolFlagMismatch,
    ReservedWordNonZero {
        word: usize,
    },
    WordCountOverflow {
        words: usize,
        max: usize,
    },
    TotalWordsMismatch {
        declared: u32,
        actual: usize,
    },
    BadTableCount(u32),
    BadTableDirOffset(u32),
    BadTableDirWords(u32),
    BadTableKind {
        index: usize,
        kind: u32,
    },
    UnsupportedTableVersion {
        kind: u32,
        version: u32,
    },
    UnknownFieldMask {
        kind: u32,
        lo: u32,
        hi: u32,
    },
    NonCanonicalFieldMask {
        kind: u32,
        lo: u32,
        hi: u32,
    },
    RowCountLimit {
        kind: u32,
        count: u32,
    },
    RowCountOverflow {
        kind: u32,
        count: u32,
    },
    RowsOffsetMismatch {
        kind: u32,
        declared: u32,
        expected: u32,
    },
    StringPoolOffsetMismatch {
        declared: u32,
        expected: u32,
    },
    StringPoolSizeMismatch {
        declared: u32,
        available: u32,
    },
    StringCountMismatch {
        count: u32,
        pool_words: u32,
    },
    StringOffsetsNotMonotonic {
        index: usize,
    },
    StringOffsetOutOfBounds {
        index: usize,
    },
    StringPoolPaddingNonZero,
    InvalidUtf8 {
        index: usize,
    },
    DuplicateString {
        index: usize,
    },
    StringsNotSorted {
        index: usize,
    },
    NonFiniteF32 {
        context: &'static str,
    },
    NonCanonicalNegativeZero {
        context: &'static str,
    },
    InvalidBool {
        context: &'static str,
        value: u32,
    },
    InvalidEnum {
        context: &'static str,
        value: u32,
    },
    InvalidRef {
        context: &'static str,
        value: u32,
        limit: u32,
    },
    LimitExceeded {
        context: &'static str,
        value: u32,
        limit: u32,
    },
    InvalidValue {
        context: &'static str,
        value: u32,
    },
    DuplicateRow {
        kind: u32,
        index: usize,
    },
    RowsNotSorted {
        kind: u32,
        index: usize,
    },
    ChecksumMismatch {
        declared: u32,
        computed: u32,
    },
    TrailingWords {
        extra_words: usize,
    },
}

impl fmt::Display for Ust1Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Ust1Error::EmptyStream => write!(f, "empty UST1 stream"),
            Ust1Error::UnalignedLength(n) => {
                write!(f, "UST1 byte length {n} is not a multiple of 4")
            }
            Ust1Error::TruncatedHeader => write!(f, "truncated UST1 header"),
            Ust1Error::TruncatedTableDirectory => write!(f, "truncated UST1 table directory"),
            Ust1Error::Truncated { context } => write!(f, "truncated UST1 stream at {context}"),
            Ust1Error::BadMagic(v) => write!(f, "bad UST1 magic 0x{v:08x}"),
            Ust1Error::UnsupportedVersion(v) => write!(f, "unsupported UST1 version {v}"),
            Ust1Error::UnsupportedSchemaRev(v) => write!(f, "unsupported UST1 schemaRev {v}"),
            Ust1Error::UnsupportedStyleSchemaRev(v) => {
                write!(f, "unsupported UST1 styleSchemaRev {v}")
            }
            Ust1Error::UnknownFlags(v) => write!(f, "unknown UST1 flags 0x{v:08x}"),
            Ust1Error::StringPoolFlagMismatch => {
                write!(f, "string pool flag/fields are inconsistent")
            }
            Ust1Error::ReservedWordNonZero { word } => {
                write!(f, "reserved header word {word} is non-zero")
            }
            Ust1Error::WordCountOverflow { words, max } => {
                write!(f, "UST1 word count {words} exceeds maximum {max}")
            }
            Ust1Error::TotalWordsMismatch { declared, actual } => {
                write!(
                    f,
                    "header totalWords {declared} does not match actual {actual}"
                )
            }
            Ust1Error::BadTableCount(v) => write!(f, "unsupported tableCount {v} (expected 12)"),
            Ust1Error::BadTableDirOffset(v) => {
                write!(f, "unsupported tableDirOffsetWords {v} (expected 16)")
            }
            Ust1Error::BadTableDirWords(v) => {
                write!(f, "unsupported tableDirWordCount {v} (expected 72)")
            }
            Ust1Error::BadTableKind { index, kind } => {
                write!(
                    f,
                    "table directory entry {index} has unexpected kind {kind}"
                )
            }
            Ust1Error::UnsupportedTableVersion { kind, version } => {
                write!(f, "table {kind} has unsupported version {version}")
            }
            Ust1Error::UnknownFieldMask { kind, lo, hi } => {
                write!(
                    f,
                    "table {kind} field mask 0x{hi:08x}{lo:08x} has unknown bits"
                )
            }
            Ust1Error::NonCanonicalFieldMask { kind, lo, hi } => {
                write!(
                    f,
                    "table {kind} field mask 0x{hi:08x}{lo:08x} is not canonical"
                )
            }
            Ust1Error::RowCountLimit { kind, count } => {
                write!(
                    f,
                    "table {kind} row count {count} exceeds limit {UST1_MAX_ROWS_PER_TABLE}"
                )
            }
            Ust1Error::RowCountOverflow { kind, count } => {
                write!(
                    f,
                    "table {kind} row count {count} cannot fit remaining words"
                )
            }
            Ust1Error::RowsOffsetMismatch {
                kind,
                declared,
                expected,
            } => {
                write!(
                    f,
                    "table {kind} rowsOffsetWords {declared} != expected {expected}"
                )
            }
            Ust1Error::StringPoolOffsetMismatch { declared, expected } => {
                write!(f, "string pool offset {declared} != expected {expected}")
            }
            Ust1Error::StringPoolSizeMismatch {
                declared,
                available,
            } => {
                write!(
                    f,
                    "string pool size {declared} exceeds available {available}"
                )
            }
            Ust1Error::StringCountMismatch { count, pool_words } => {
                write!(
                    f,
                    "stringCount {count} does not fit pool words {pool_words}"
                )
            }
            Ust1Error::StringOffsetsNotMonotonic { index } => {
                write!(f, "string offset entry {index} is not monotonic")
            }
            Ust1Error::StringOffsetOutOfBounds { index } => {
                write!(f, "string offset entry {index} is out of bounds")
            }
            Ust1Error::StringPoolPaddingNonZero => write!(f, "string pool padding is non-zero"),
            Ust1Error::InvalidUtf8 { index } => write!(f, "string {index} is not valid UTF-8"),
            Ust1Error::DuplicateString { index } => write!(f, "string {index} is a duplicate"),
            Ust1Error::StringsNotSorted { index } => {
                write!(f, "string {index} is not in canonical ascending order")
            }
            Ust1Error::NonFiniteF32 { context } => {
                write!(f, "non-finite f32 at {context}")
            }
            Ust1Error::NonCanonicalNegativeZero { context } => {
                write!(f, "negative zero f32 in canonical stream at {context}")
            }
            Ust1Error::InvalidBool { context, value } => {
                write!(f, "invalid bool word {value} at {context}")
            }
            Ust1Error::InvalidEnum { context, value } => {
                write!(f, "invalid enum code {value} at {context}")
            }
            Ust1Error::InvalidRef {
                context,
                value,
                limit,
            } => {
                write!(
                    f,
                    "reference {value} out of range (limit {limit}) at {context}"
                )
            }
            Ust1Error::LimitExceeded {
                context,
                value,
                limit,
            } => {
                write!(f, "value {value} exceeds limit {limit} at {context}")
            }
            Ust1Error::InvalidValue { context, value } => {
                write!(f, "invalid value {value} at {context}")
            }
            Ust1Error::DuplicateRow { kind, index } => {
                write!(f, "table {kind} row {index} duplicates an earlier row")
            }
            Ust1Error::RowsNotSorted { kind, index } => {
                write!(
                    f,
                    "table {kind} row {index} is not in canonical ascending order"
                )
            }
            Ust1Error::ChecksumMismatch { declared, computed } => {
                write!(
                    f,
                    "checksum mismatch: declared 0x{declared:08x}, computed 0x{computed:08x}"
                )
            }
            Ust1Error::TrailingWords { extra_words } => {
                write!(f, "{extra_words} trailing word(s) after the last section")
            }
        }
    }
}

impl std::error::Error for Ust1Error {}
