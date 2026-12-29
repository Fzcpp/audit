//! SVG1 snapshot blob codec (M199 §5 Phase 6).
//!
//! All words are little-endian `u32`, 4-byte aligned. Layout:
//!
//! Header (20 words):
//! `magic 0x31475653 ("SVG1"), version 1, flags, totalWords, nodeCount,
//! nodeOffsetWords, attrCount, attrOffsetWords, styleCount, styleOffsetWords,
//! customCount, customOffsetWords, stringCount, stringPoolOffsetWords,
//! stringPoolWordCount, reserved0, widthStringId, heightStringId,
//! colorStringId, overrideColorStringId`.
//!
//! Sections are in-bounds and non-overlapping, and every unclaimed word between
//! the header and `totalWords` must be zero (fail-closed). Node rows are 16
//! words, attr/style rows 3 words, custom rows 2 words; the string pool is
//! `stringCount` entries of `[u32 byteLength, UTF-8 bytes zero-padded to a
//! 4-byte boundary]`, valid UTF-8 only, no duplicates, <= 64 MiB.
//!
//! See `README.md` for the full field tables.

use std::collections::{HashMap, HashSet};

use crate::text::{is_custom_prop_name, js_to_lower};
use crate::{
    SVG1_ATTR_STRIDE, SVG1_CUSTOM_STRIDE, SVG1_HEADER_WORDS, SVG1_MAGIC, SVG1_MAX_INPUT_BYTES,
    SVG1_NODE_STRIDE, SVG1_STRING_POOL_MAX_BYTES, SVG1_STYLE_STRIDE, SVG1_VERSION, MAX_DEPTH,
};

pub const NODE_TYPE_ELEMENT: u32 = 1;
pub const NODE_TYPE_TEXT: u32 = 3;
pub const NODE_TYPE_COMMENT: u32 = 8;

pub const FLAG_WIDTH_OVERRIDE: u32 = 1 << 0;
pub const FLAG_HEIGHT_OVERRIDE: u32 = 1 << 1;
pub const FLAG_COLOR: u32 = 1 << 2;
pub const FLAG_OVERRIDE_COLOR: u32 = 1 << 3;
pub const KNOWN_FLAGS: u32 = FLAG_WIDTH_OVERRIDE | FLAG_HEIGHT_OVERRIDE | FLAG_COLOR | FLAG_OVERRIDE_COLOR;

/// Typed SVG1 decode/validation errors (`SVG1_ERROR_BASE + index`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Svg1Error {
    BadMagic(u32),
    UnsupportedVersion(u32),
    UnknownFlags(u32),
    TruncatedHeader(usize),
    TotalWordsMismatch { declared: u32, actual: usize },
    ReservedWordNonZero { word: usize, value: u32 },
    OptionFieldInconsistent { field: &'static str },
    SectionOutOfBounds { section: &'static str },
    SectionOverlap { first: &'static str, second: &'static str },
    GapWordNonZero { word: usize, value: u32 },
    StringPoolSizeMismatch { declared: u32, actual: usize },
    StringPoolPaddingNonZero { string: usize },
    InvalidUtf8 { string: usize },
    DuplicateString { string: usize },
    StringPoolTooLarge(usize),
    NodeCountInvalid,
    NodeRowInvalid { row: usize, field: &'static str },
    RootInvalid(&'static str),
    ChildLinkInvalid { node: usize, field: &'static str },
    AttrRowInvalid { row: usize, field: &'static str },
    StyleRowInvalid { row: usize, field: &'static str },
    CustomRowInvalid { row: usize, field: &'static str },
    TreeTooDeep { node: usize, depth: usize },
    InputTooLarge(usize),
}

impl Svg1Error {
    /// Stable status code (`100..=123`) returned by `air_svg_set_input`.
    pub fn code(&self) -> u32 {
        match self {
            Svg1Error::BadMagic(_) => 100,
            Svg1Error::UnsupportedVersion(_) => 101,
            Svg1Error::UnknownFlags(_) => 102,
            Svg1Error::TruncatedHeader(_) => 103,
            Svg1Error::TotalWordsMismatch { .. } => 104,
            Svg1Error::ReservedWordNonZero { .. } => 105,
            Svg1Error::OptionFieldInconsistent { .. } => 106,
            Svg1Error::SectionOutOfBounds { .. } => 107,
            Svg1Error::SectionOverlap { .. } => 108,
            Svg1Error::GapWordNonZero { .. } => 109,
            Svg1Error::StringPoolSizeMismatch { .. } => 110,
            Svg1Error::StringPoolPaddingNonZero { .. } => 111,
            Svg1Error::InvalidUtf8 { .. } => 112,
            Svg1Error::DuplicateString { .. } => 113,
            Svg1Error::StringPoolTooLarge(_) => 114,
            Svg1Error::NodeCountInvalid => 115,
            Svg1Error::NodeRowInvalid { .. } => 116,
            Svg1Error::RootInvalid(_) => 117,
            Svg1Error::ChildLinkInvalid { .. } => 118,
            Svg1Error::AttrRowInvalid { .. } => 119,
            Svg1Error::StyleRowInvalid { .. } => 120,
            Svg1Error::CustomRowInvalid { .. } => 121,
            Svg1Error::TreeTooDeep { .. } => 122,
            Svg1Error::InputTooLarge(_) => 123,
        }
    }

    /// Stable symbolic name (for logs and cross-language test tables).
    pub fn name(&self) -> &'static str {
        match self {
            Svg1Error::BadMagic(_) => "BAD_MAGIC",
            Svg1Error::UnsupportedVersion(_) => "UNSUPPORTED_VERSION",
            Svg1Error::UnknownFlags(_) => "UNKNOWN_FLAGS",
            Svg1Error::TruncatedHeader(_) => "TRUNCATED_HEADER",
            Svg1Error::TotalWordsMismatch { .. } => "TOTAL_WORDS_MISMATCH",
            Svg1Error::ReservedWordNonZero { .. } => "RESERVED_WORD_NON_ZERO",
            Svg1Error::OptionFieldInconsistent { .. } => "OPTION_FIELD_INCONSISTENT",
            Svg1Error::SectionOutOfBounds { .. } => "SECTION_OUT_OF_BOUNDS",
            Svg1Error::SectionOverlap { .. } => "SECTION_OVERLAP",
            Svg1Error::GapWordNonZero { .. } => "GAP_WORD_NON_ZERO",
            Svg1Error::StringPoolSizeMismatch { .. } => "STRING_POOL_SIZE_MISMATCH",
            Svg1Error::StringPoolPaddingNonZero { .. } => "STRING_POOL_PADDING_NON_ZERO",
            Svg1Error::InvalidUtf8 { .. } => "INVALID_UTF8",
            Svg1Error::DuplicateString { .. } => "DUPLICATE_STRING",
            Svg1Error::StringPoolTooLarge(_) => "STRING_POOL_TOO_LARGE",
            Svg1Error::NodeCountInvalid => "NODE_COUNT_INVALID",
            Svg1Error::NodeRowInvalid { .. } => "NODE_ROW_INVALID",
            Svg1Error::RootInvalid(_) => "ROOT_INVALID",
            Svg1Error::ChildLinkInvalid { .. } => "CHILD_LINK_INVALID",
            Svg1Error::AttrRowInvalid { .. } => "ATTR_ROW_INVALID",
            Svg1Error::StyleRowInvalid { .. } => "STYLE_ROW_INVALID",
            Svg1Error::CustomRowInvalid { .. } => "CUSTOM_ROW_INVALID",
            Svg1Error::TreeTooDeep { .. } => "TREE_TOO_DEEP",
            Svg1Error::InputTooLarge(_) => "INPUT_TOO_LARGE",
        }
    }
}

impl std::fmt::Display for Svg1Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} {:?}", self.name(), self)
    }
}

/// One SVG1 node row (16 u32 words, 64 B).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Svg1Node {
    pub parent: i32,
    pub child_start: u32,
    pub child_count: u32,
    pub node_id: i32,
    pub node_type: u32,
    pub tag_string_id: u32,
    pub attr_start: u32,
    pub attr_count: u32,
    pub text_string_id: u32,
    pub style_start: u32,
    pub style_count: u32,
    pub custom_start: u32,
    pub custom_count: u32,
    pub flags: u32,
}

/// One SVG1 attr row (3 u32 words).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Svg1Attr {
    pub name_string_id: u32,
    pub value_string_id: u32,
    pub flags: u32,
}

/// One SVG1 style row (3 u32 words): resolved presentation property.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Svg1Style {
    pub property_string_id: u32,
    pub value_string_id: u32,
    pub flags: u32,
}

/// One SVG1 custom row (2 u32 words): custom-property scope addition.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Svg1Custom {
    pub name_string_id: u32,
    pub value_string_id: u32,
}

/// Validated SVG1 document with strings resolved to owned UTF-8.
#[derive(Debug, Clone, Default)]
pub struct Svg1Doc {
    pub flags: u32,
    pub nodes: Vec<Svg1Node>,
    pub attrs: Vec<Svg1Attr>,
    pub styles: Vec<Svg1Style>,
    pub customs: Vec<Svg1Custom>,
    /// String pool entries; StringId `n` (1-based) maps to `strings[n - 1]`.
    pub strings: Vec<String>,
    /// Resolved `options.width` override (flags bit0), already trimmed.
    pub width: Option<String>,
    /// Resolved `options.height` override (flags bit1), already trimmed.
    pub height: Option<String>,
    /// Resolved `options.color` (flags bit2), raw pool string (trimmed later).
    pub color: Option<String>,
    /// Resolved `options.overrideColor` (flags bit3), raw pool string.
    pub override_color: Option<String>,
}

/// Checked `start .. start + count` range into a section of `len` rows.
/// Uses `checked_add` so 32-bit `usize` targets (wasm32) cannot wrap.
fn checked_row_range(start: u32, count: u32, len: usize) -> Option<std::ops::Range<usize>> {
    let start = start as usize;
    let end = start.checked_add(count as usize)?;
    if end > len {
        None
    } else {
        Some(start..end)
    }
}

impl Svg1Doc {
    /// StringId lookup: `0` = none, `1..=strings.len()` = pool entry.
    pub fn string(&self, id: u32) -> Option<&str> {
        if id == 0 {
            return None;
        }
        self.strings.get((id - 1) as usize).map(|s| s.as_str())
    }

    pub fn node_attrs(&self, node: &Svg1Node) -> &[Svg1Attr] {
        match checked_row_range(node.attr_start, node.attr_count, self.attrs.len()) {
            Some(range) => &self.attrs[range],
            None => &[],
        }
    }

    pub fn node_styles(&self, node: &Svg1Node) -> &[Svg1Style] {
        match checked_row_range(node.style_start, node.style_count, self.styles.len()) {
            Some(range) => &self.styles[range],
            None => &[],
        }
    }

    pub fn node_customs(&self, node: &Svg1Node) -> &[Svg1Custom] {
        match checked_row_range(node.custom_start, node.custom_count, self.customs.len()) {
            Some(range) => &self.customs[range],
            None => &[],
        }
    }

    pub fn child_rows(&self, node: &Svg1Node) -> Vec<usize> {
        match checked_row_range(node.child_start, node.child_count, self.nodes.len()) {
            Some(range) => range.collect(),
            None => Vec::new(),
        }
    }
}

fn read_words_le(bytes: &[u8]) -> Vec<u32> {
    let mut out = Vec::with_capacity(bytes.len() / 4);
    for chunk in bytes.chunks_exact(4) {
        out.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
    }
    out
}

/// Decode a byte stream (length must be a multiple of 4) as an SVG1 blob.
pub fn decode_svg1_bytes(bytes: &[u8]) -> Result<Svg1Doc, Svg1Error> {
    if bytes.len() % 4 != 0 {
        return Err(Svg1Error::TruncatedHeader(bytes.len() / 4));
    }
    let words = read_words_le(bytes);
    decode_svg1(&words)
}

fn section_range(
    name: &'static str,
    offset: u32,
    len_words: usize,
    total: usize,
) -> Result<(usize, usize), Svg1Error> {
    let off = offset as usize;
    let end = off
        .checked_add(len_words)
        .ok_or(Svg1Error::SectionOutOfBounds { section: name })?;
    if off < SVG1_HEADER_WORDS || off > total || end > total {
        return Err(Svg1Error::SectionOutOfBounds { section: name });
    }
    Ok((off, end))
}

/// Strictly decode and validate an SVG1 word stream; fail-closed on any
/// structural violation.
pub fn decode_svg1(words: &[u32]) -> Result<Svg1Doc, Svg1Error> {
    if words.len() > SVG1_MAX_INPUT_BYTES / 4 {
        return Err(Svg1Error::InputTooLarge(words.len() * 4));
    }
    if words.len() < SVG1_HEADER_WORDS {
        return Err(Svg1Error::TruncatedHeader(words.len()));
    }
    let magic = words[0];
    if magic != SVG1_MAGIC {
        return Err(Svg1Error::BadMagic(magic));
    }
    let version = words[1];
    if version != SVG1_VERSION {
        return Err(Svg1Error::UnsupportedVersion(version));
    }
    let flags = words[2];
    if flags & !KNOWN_FLAGS != 0 {
        return Err(Svg1Error::UnknownFlags(flags));
    }
    let total_words = words[3] as usize;
    if total_words != words.len() {
        return Err(Svg1Error::TotalWordsMismatch {
            declared: words[3],
            actual: words.len(),
        });
    }
    if words[15] != 0 {
        return Err(Svg1Error::ReservedWordNonZero {
            word: 15,
            value: words[15],
        });
    }

    let node_count = words[4] as usize;
    let node_off = words[5];
    let attr_count = words[6] as usize;
    let attr_off = words[7];
    let style_count = words[8] as usize;
    let style_off = words[9];
    let custom_count = words[10] as usize;
    let custom_off = words[11];
    let string_count = words[12] as usize;
    let pool_off = words[13];
    let pool_words = words[14] as usize;

    if node_count == 0 {
        return Err(Svg1Error::NodeCountInvalid);
    }
    let node_len = node_count
        .checked_mul(SVG1_NODE_STRIDE)
        .ok_or(Svg1Error::NodeCountInvalid)?;
    let attr_len = attr_count
        .checked_mul(SVG1_ATTR_STRIDE)
        .ok_or(Svg1Error::AttrRowInvalid {
            row: 0,
            field: "count overflow",
        })?;
    let style_len = style_count
        .checked_mul(SVG1_STYLE_STRIDE)
        .ok_or(Svg1Error::StyleRowInvalid {
            row: 0,
            field: "count overflow",
        })?;
    let custom_len = custom_count
        .checked_mul(SVG1_CUSTOM_STRIDE)
        .ok_or(Svg1Error::CustomRowInvalid {
            row: 0,
            field: "count overflow",
        })?;

    let node_range = section_range("nodes", node_off, node_len, total_words)?;
    let attr_range = section_range("attrs", attr_off, attr_len, total_words)?;
    let style_range = section_range("styles", style_off, style_len, total_words)?;
    let custom_range = section_range("customs", custom_off, custom_len, total_words)?;
    let pool_range = section_range("stringPool", pool_off, pool_words, total_words)?;

    // Non-overlap check over non-empty sections (empty sections occupy no
    // words and may share an offset).
    let mut ranges: Vec<(&'static str, usize, usize)> = Vec::new();
    for (name, (start, end)) in [
        ("nodes", node_range),
        ("attrs", attr_range),
        ("styles", style_range),
        ("customs", custom_range),
        ("stringPool", pool_range),
    ] {
        if end > start {
            ranges.push((name, start, end));
        }
    }
    ranges.sort_by_key(|r| r.1);
    for pair in ranges.windows(2) {
        if pair[1].1 < pair[0].2 {
            return Err(Svg1Error::SectionOverlap {
                first: pair[0].0,
                second: pair[1].0,
            });
        }
    }
    // Every word between the header and totalWords must belong to a section
    // or be zero (no hidden payload).
    let mut covered = vec![false; total_words];
    for w in covered.iter_mut().take(SVG1_HEADER_WORDS) {
        *w = true;
    }
    for (_, start, end) in &ranges {
        for w in covered.iter_mut().take(*end).skip(*start) {
            *w = true;
        }
    }
    for (i, flag) in covered.iter().enumerate() {
        if !flag && words[i] != 0 {
            return Err(Svg1Error::GapWordNonZero {
                word: i,
                value: words[i],
            });
        }
    }

    // ---- string pool ----
    // Every pool entry consumes at least its `u32 byteLength` word, so a
    // string count above the declared pool words can never be valid. Reject
    // it before any reservation so a hostile header cannot amplify memory or
    // abort the shared wasm instance.
    if string_count > pool_words {
        return Err(Svg1Error::StringPoolSizeMismatch {
            declared: words[14],
            actual: string_count,
        });
    }
    // Reservations grow with entries actually validated (never with the raw
    // header count) and are fallible: allocation failure maps to typed 114.
    let mut strings: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let (pool_start, pool_end) = pool_range;
    let mut pos = pool_start;
    let mut total_bytes = 0usize;
    for idx in 0..string_count {
        if pos >= pool_end {
            return Err(Svg1Error::StringPoolSizeMismatch {
                declared: words[14],
                actual: pos - pool_start,
            });
        }
        let byte_len = words[pos] as usize;
        pos += 1;
        total_bytes = total_bytes
            .checked_add(byte_len)
            .ok_or(Svg1Error::StringPoolTooLarge(byte_len))?;
        if byte_len > SVG1_STRING_POOL_MAX_BYTES || total_bytes > SVG1_STRING_POOL_MAX_BYTES {
            return Err(Svg1Error::StringPoolTooLarge(total_bytes));
        }
        let word_len = (byte_len + 3) / 4;
        let next = match pos.checked_add(word_len) {
            Some(next) => next,
            None => {
                return Err(Svg1Error::StringPoolSizeMismatch {
                    declared: words[14],
                    actual: pool_end - pool_start,
                })
            }
        };
        if next > pool_end {
            return Err(Svg1Error::StringPoolSizeMismatch {
                declared: words[14],
                actual: pool_end - pool_start,
            });
        }
        let mut bytes = Vec::new();
        bytes
            .try_reserve_exact(word_len * 4)
            .map_err(|_| Svg1Error::StringPoolTooLarge(total_bytes))?;
        for w in &words[pos..next] {
            bytes.extend_from_slice(&w.to_le_bytes());
        }
        if bytes[byte_len..].iter().any(|b| *b != 0) {
            return Err(Svg1Error::StringPoolPaddingNonZero { string: idx + 1 });
        }
        bytes.truncate(byte_len);
        let s = String::from_utf8(bytes).map_err(|_| Svg1Error::InvalidUtf8 { string: idx + 1 })?;
        if seen.contains(&s) {
            return Err(Svg1Error::DuplicateString { string: idx + 1 });
        }
        seen.try_reserve(1)
            .map_err(|_| Svg1Error::StringPoolTooLarge(total_bytes))?;
        strings
            .try_reserve(1)
            .map_err(|_| Svg1Error::StringPoolTooLarge(total_bytes))?;
        let mut owned = String::new();
        owned
            .try_reserve_exact(s.len())
            .map_err(|_| Svg1Error::StringPoolTooLarge(total_bytes))?;
        owned.push_str(&s);
        seen.insert(owned);
        strings.push(s);
        pos = next;
    }
    if pos != pool_end {
        return Err(Svg1Error::StringPoolSizeMismatch {
            declared: words[14],
            actual: pos - pool_start,
        });
    }
    let get_str = |id: u32| -> Option<&str> {
        if id == 0 {
            None
        } else {
            strings.get((id - 1) as usize).map(|s| s.as_str())
        }
    };

    // ---- option string ids ----
    let width_id = words[16];
    let height_id = words[17];
    let color_id = words[18];
    let override_color_id = words[19];
    for (field, flag_set, id) in [
        ("widthStringId", flags & FLAG_WIDTH_OVERRIDE != 0, width_id),
        ("heightStringId", flags & FLAG_HEIGHT_OVERRIDE != 0, height_id),
        ("colorStringId", flags & FLAG_COLOR != 0, color_id),
        (
            "overrideColorStringId",
            flags & FLAG_OVERRIDE_COLOR != 0,
            override_color_id,
        ),
    ] {
        if flag_set != (id != 0) {
            return Err(Svg1Error::OptionFieldInconsistent { field });
        }
        if id as usize > string_count {
            return Err(Svg1Error::OptionFieldInconsistent { field });
        }
    }
    let clone_checked = |s: &str| -> Result<String, Svg1Error> {
        let mut out = String::new();
        out.try_reserve_exact(s.len())
            .map_err(|_| Svg1Error::StringPoolTooLarge(s.len()))?;
        out.push_str(s);
        Ok(out)
    };
    let opt_string = |id: u32| -> Result<Option<String>, Svg1Error> {
        if id == 0 {
            Ok(None)
        } else {
            Ok(Some(clone_checked(get_str(id).unwrap_or(""))?))
        }
    };
    let width = opt_string(width_id)?;
    let height = opt_string(height_id)?;
    let color = opt_string(color_id)?;
    let override_color = opt_string(override_color_id)?;

    // ---- node rows ----
    let mut nodes: Vec<Svg1Node> = Vec::with_capacity(node_count);
    let base = node_off as usize;
    for row in 0..node_count {
        let w = &words[base + row * SVG1_NODE_STRIDE..base + (row + 1) * SVG1_NODE_STRIDE];
        let node = Svg1Node {
            parent: w[0] as i32,
            child_start: w[1],
            child_count: w[2],
            node_id: w[3] as i32,
            node_type: w[4],
            tag_string_id: w[5],
            attr_start: w[6],
            attr_count: w[7],
            text_string_id: w[8],
            style_start: w[9],
            style_count: w[10],
            custom_start: w[11],
            custom_count: w[12],
            flags: w[13],
        };
        if node.flags != 0 {
            return Err(Svg1Error::NodeRowInvalid {
                row,
                field: "flags",
            });
        }
        if w[14] != 0 {
            return Err(Svg1Error::NodeRowInvalid {
                row,
                field: "reserved0",
            });
        }
        if w[15] != 0 {
            return Err(Svg1Error::NodeRowInvalid {
                row,
                field: "reserved1",
            });
        }
        if row == 0 {
            if node.parent != -1 {
                return Err(Svg1Error::RootInvalid("parent"));
            }
        } else if node.parent < 0 || node.parent >= row as i32 {
            return Err(Svg1Error::NodeRowInvalid {
                row,
                field: "parent",
            });
        }
        match node.node_type {
            NODE_TYPE_ELEMENT => {
                if node.tag_string_id == 0 || node.tag_string_id as usize > string_count {
                    return Err(Svg1Error::NodeRowInvalid {
                        row,
                        field: "tagStringId",
                    });
                }
                let tag = get_str(node.tag_string_id).unwrap_or("");
                if tag.is_empty() || tag != js_to_lower(tag) {
                    return Err(Svg1Error::NodeRowInvalid {
                        row,
                        field: "tag",
                    });
                }
                if node.text_string_id != 0 {
                    return Err(Svg1Error::NodeRowInvalid {
                        row,
                        field: "textStringId",
                    });
                }
                if checked_row_range(node.child_start, node.child_count, node_count).is_none() {
                    return Err(Svg1Error::ChildLinkInvalid {
                        node: row,
                        field: "child range",
                    });
                }
                if checked_row_range(node.attr_start, node.attr_count, attr_count).is_none() {
                    return Err(Svg1Error::NodeRowInvalid {
                        row,
                        field: "attr range",
                    });
                }
                if checked_row_range(node.style_start, node.style_count, style_count).is_none() {
                    return Err(Svg1Error::NodeRowInvalid {
                        row,
                        field: "style range",
                    });
                }
                if checked_row_range(node.custom_start, node.custom_count, custom_count).is_none() {
                    return Err(Svg1Error::NodeRowInvalid {
                        row,
                        field: "custom range",
                    });
                }
            }
            NODE_TYPE_TEXT => {
                if node.tag_string_id != 0 {
                    return Err(Svg1Error::NodeRowInvalid {
                        row,
                        field: "tagStringId",
                    });
                }
                if node.text_string_id == 0 || node.text_string_id as usize > string_count {
                    return Err(Svg1Error::NodeRowInvalid {
                        row,
                        field: "textStringId",
                    });
                }
                if node.child_count != 0
                    || node.attr_count != 0
                    || node.style_count != 0
                    || node.custom_count != 0
                {
                    return Err(Svg1Error::NodeRowInvalid {
                        row,
                        field: "text payload",
                    });
                }
                if checked_row_range(node.attr_start, 0, attr_count).is_none()
                    || checked_row_range(node.style_start, 0, style_count).is_none()
                    || checked_row_range(node.custom_start, 0, custom_count).is_none()
                {
                    return Err(Svg1Error::NodeRowInvalid {
                        row,
                        field: "start range",
                    });
                }
                if checked_row_range(node.child_start, 0, node_count).is_none() {
                    return Err(Svg1Error::ChildLinkInvalid {
                        node: row,
                        field: "child range",
                    });
                }
            }
            NODE_TYPE_COMMENT => {
                if node.tag_string_id != 0 {
                    return Err(Svg1Error::NodeRowInvalid {
                        row,
                        field: "tagStringId",
                    });
                }
                if node.text_string_id as usize > string_count {
                    return Err(Svg1Error::NodeRowInvalid {
                        row,
                        field: "textStringId",
                    });
                }
                if node.child_count != 0
                    || node.attr_count != 0
                    || node.style_count != 0
                    || node.custom_count != 0
                {
                    return Err(Svg1Error::NodeRowInvalid {
                        row,
                        field: "comment payload",
                    });
                }
                if checked_row_range(node.attr_start, 0, attr_count).is_none()
                    || checked_row_range(node.style_start, 0, style_count).is_none()
                    || checked_row_range(node.custom_start, 0, custom_count).is_none()
                    || checked_row_range(node.child_start, 0, node_count).is_none()
                {
                    return Err(Svg1Error::NodeRowInvalid {
                        row,
                        field: "start range",
                    });
                }
            }
            _ => {
                return Err(Svg1Error::NodeRowInvalid {
                    row,
                    field: "nodeType",
                });
            }
        }
        nodes.push(node);
    }

    // Root must be an element with tag "svg".
    let root = &nodes[0];
    if root.node_type != NODE_TYPE_ELEMENT {
        return Err(Svg1Error::RootInvalid("nodeType"));
    }
    if get_str(root.tag_string_id) != Some("svg") {
        return Err(Svg1Error::RootInvalid("tag"));
    }

    // Child CSR consistency + depth.
    let mut refs = vec![0u32; node_count];
    let mut depth = vec![0usize; node_count];
    for (row, node) in nodes.iter().enumerate() {
        let Some(child_range) = checked_row_range(node.child_start, node.child_count, node_count)
        else {
            return Err(Svg1Error::ChildLinkInvalid {
                node: row,
                field: "child range",
            });
        };
        for c in child_range {
            if c >= node_count {
                return Err(Svg1Error::ChildLinkInvalid {
                    node: row,
                    field: "child index",
                });
            }
            if nodes[c].parent != row as i32 {
                return Err(Svg1Error::ChildLinkInvalid {
                    node: row,
                    field: "child parent",
                });
            }
            refs[c] += 1;
            if refs[c] > 1 {
                return Err(Svg1Error::ChildLinkInvalid {
                    node: row,
                    field: "duplicate child",
                });
            }
            depth[c] = depth[row] + 1;
            if depth[c] > MAX_DEPTH {
                return Err(Svg1Error::TreeTooDeep {
                    node: c,
                    depth: depth[c],
                });
            }
        }
    }
    for (row, r) in refs.iter().enumerate() {
        if row == 0 {
            if *r != 0 {
                return Err(Svg1Error::ChildLinkInvalid {
                    node: row,
                    field: "root referenced as child",
                });
            }
        } else if *r != 1 {
            return Err(Svg1Error::ChildLinkInvalid {
                node: row,
                field: "orphan",
            });
        }
    }

    // ---- attr rows ----
    let mut attrs: Vec<Svg1Attr> = Vec::with_capacity(attr_count);
    let abase = attr_off as usize;
    for row in 0..attr_count {
        let w = &words[abase + row * SVG1_ATTR_STRIDE..abase + (row + 1) * SVG1_ATTR_STRIDE];
        let attr = Svg1Attr {
            name_string_id: w[0],
            value_string_id: w[1],
            flags: w[2],
        };
        if attr.name_string_id == 0 || attr.name_string_id as usize > string_count {
            return Err(Svg1Error::AttrRowInvalid {
                row,
                field: "nameStringId",
            });
        }
        if attr.value_string_id == 0 || attr.value_string_id as usize > string_count {
            return Err(Svg1Error::AttrRowInvalid {
                row,
                field: "valueStringId",
            });
        }
        if attr.flags & !1 != 0 {
            return Err(Svg1Error::AttrRowInvalid {
                row,
                field: "flags",
            });
        }
        let name = get_str(attr.name_string_id).unwrap_or("");
        let has_colon = name.contains(':');
        if has_colon != (attr.flags & 1 != 0) {
            return Err(Svg1Error::AttrRowInvalid {
                row,
                field: "namespace flag",
            });
        }
        attrs.push(attr);
    }

    // ---- style rows ----
    let mut styles: Vec<Svg1Style> = Vec::with_capacity(style_count);
    let sbase = style_off as usize;
    for row in 0..style_count {
        let w = &words[sbase + row * SVG1_STYLE_STRIDE..sbase + (row + 1) * SVG1_STYLE_STRIDE];
        let style = Svg1Style {
            property_string_id: w[0],
            value_string_id: w[1],
            flags: w[2],
        };
        if style.property_string_id == 0 || style.property_string_id as usize > string_count {
            return Err(Svg1Error::StyleRowInvalid {
                row,
                field: "propertyStringId",
            });
        }
        if style.value_string_id == 0 || style.value_string_id as usize > string_count {
            return Err(Svg1Error::StyleRowInvalid {
                row,
                field: "valueStringId",
            });
        }
        if style.flags != 0 {
            return Err(Svg1Error::StyleRowInvalid {
                row,
                field: "flags",
            });
        }
        styles.push(style);
    }

    // ---- custom rows ----
    let mut customs: Vec<Svg1Custom> = Vec::with_capacity(custom_count);
    let cbase = custom_off as usize;
    for row in 0..custom_count {
        let w = &words[cbase + row * SVG1_CUSTOM_STRIDE..cbase + (row + 1) * SVG1_CUSTOM_STRIDE];
        let custom = Svg1Custom {
            name_string_id: w[0],
            value_string_id: w[1],
        };
        if custom.name_string_id == 0 || custom.name_string_id as usize > string_count {
            return Err(Svg1Error::CustomRowInvalid {
                row,
                field: "nameStringId",
            });
        }
        if custom.value_string_id == 0 || custom.value_string_id as usize > string_count {
            return Err(Svg1Error::CustomRowInvalid {
                row,
                field: "valueStringId",
            });
        }
        let name = get_str(custom.name_string_id).unwrap_or("");
        if !is_custom_prop_name(name) {
            return Err(Svg1Error::CustomRowInvalid {
                row,
                field: "name",
            });
        }
        customs.push(custom);
    }

    Ok(Svg1Doc {
        flags,
        nodes,
        attrs,
        styles,
        customs,
        strings,
        width,
        height,
        color,
        override_color,
    })
}

/// Deterministic SVG1 encoder (canonical section order: header, nodes, attrs,
/// styles, customs, string pool). Used by Rust round-trip tests and by hosts
/// that want to pack a document from Rust.
pub fn encode_svg1(doc: &Svg1Doc) -> Result<Vec<u32>, Svg1Error> {
    let node_words = doc.nodes.len() * SVG1_NODE_STRIDE;
    let attr_words = doc.attrs.len() * SVG1_ATTR_STRIDE;
    let style_words = doc.styles.len() * SVG1_STYLE_STRIDE;
    let custom_words = doc.customs.len() * SVG1_CUSTOM_STRIDE;
    let node_off = SVG1_HEADER_WORDS;
    let attr_off = node_off + node_words;
    let style_off = attr_off + attr_words;
    let custom_off = style_off + style_words;
    let pool_off = custom_off + custom_words;
    let mut pool: Vec<u32> = Vec::new();
    let mut string_ids: HashMap<&str, u32> = HashMap::new();
    let mut dedup: Vec<String> = Vec::new();
    for s in &doc.strings {
        let id = dedup.len() as u32 + 1;
        dedup.push(s.clone());
        string_ids.insert(s.as_str(), id);
    }
    for s in &doc.strings {
        pool.push(s.len() as u32);
        let mut bytes = s.as_bytes().to_vec();
        while bytes.len() % 4 != 0 {
            bytes.push(0);
        }
        for chunk in bytes.chunks_exact(4) {
            pool.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
    }
    let total = pool_off + pool.len();
    let words_len = total;
    let mut words = vec![0u32; words_len];
    words[0] = SVG1_MAGIC;
    words[1] = SVG1_VERSION;
    words[2] = doc.flags;
    words[3] = total as u32;
    words[4] = doc.nodes.len() as u32;
    words[5] = node_off as u32;
    words[6] = doc.attrs.len() as u32;
    words[7] = attr_off as u32;
    words[8] = doc.styles.len() as u32;
    words[9] = style_off as u32;
    words[10] = doc.customs.len() as u32;
    words[11] = custom_off as u32;
    words[12] = doc.strings.len() as u32;
    words[13] = pool_off as u32;
    words[14] = pool.len() as u32;
    words[15] = 0;
    let id_of = |s: &str| -> u32 { *string_ids.get(s).unwrap_or(&0) };
    let opt_id = |o: &Option<String>| -> u32 { o.as_deref().map(id_of).unwrap_or(0) };
    words[16] = opt_id(&doc.width);
    words[17] = opt_id(&doc.height);
    words[18] = opt_id(&doc.color);
    words[19] = opt_id(&doc.override_color);
    for (i, n) in doc.nodes.iter().enumerate() {
        let base = node_off + i * SVG1_NODE_STRIDE;
        words[base] = n.parent as u32;
        words[base + 1] = n.child_start;
        words[base + 2] = n.child_count;
        words[base + 3] = n.node_id as u32;
        words[base + 4] = n.node_type;
        words[base + 5] = n.tag_string_id;
        words[base + 6] = n.attr_start;
        words[base + 7] = n.attr_count;
        words[base + 8] = n.text_string_id;
        words[base + 9] = n.style_start;
        words[base + 10] = n.style_count;
        words[base + 11] = n.custom_start;
        words[base + 12] = n.custom_count;
        words[base + 13] = n.flags;
    }
    for (i, a) in doc.attrs.iter().enumerate() {
        let base = attr_off + i * SVG1_ATTR_STRIDE;
        words[base] = a.name_string_id;
        words[base + 1] = a.value_string_id;
        words[base + 2] = a.flags;
    }
    for (i, s) in doc.styles.iter().enumerate() {
        let base = style_off + i * SVG1_STYLE_STRIDE;
        words[base] = s.property_string_id;
        words[base + 1] = s.value_string_id;
        words[base + 2] = s.flags;
    }
    for (i, c) in doc.customs.iter().enumerate() {
        let base = custom_off + i * SVG1_CUSTOM_STRIDE;
        words[base] = c.name_string_id;
        words[base + 1] = c.value_string_id;
    }
    words[pool_off..pool_off + pool.len()].copy_from_slice(&pool);
    Ok(words)
}
