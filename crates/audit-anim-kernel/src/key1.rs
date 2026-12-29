//! KEY1 keyframes blob decoder (M199 §6), fail-closed.
//!
//! Header 12 u32 words:
//!   0 magic 0x3159454B ("KEY1"), 1 version 1, 2 flags (must be 0),
//!   3 totalWords, 4 stringCount, 5 stringPoolOffsetWords,
//!   6 keyframeCount, 7 keyframeOffsetWords,
//!   8 stopCount, 9 stopOffsetWords, 10..11 reserved (must be 0).
//!
//! KeyframeRow stride 4 u32:
//!   [name_string_id, stop_start, stop_count, reserved(0)].
//! StopRow stride 4 u32:
//!   [offset f32 bits (0..=1), declaration_string_id,
//!    timing_function_string_id (0 = inherit), reserved(0)].
//! String pool: `stringCount` entries, each `[u32 byteLength, UTF-8 bytes
//! padded to a 4-byte boundary]`; valid UTF-8, no duplicates, all sections
//! in-bounds and non-overlapping.

use std::collections::BTreeMap;

use crate::STATUS_INVALID_KEYFRAMES;

pub const KEY1_MAGIC: u32 = 0x3159_454B;
pub const KEY1_VERSION: u32 = 1;
pub const KEY1_HEADER_WORDS: usize = 12;
pub const KEY1_KEYFRAME_STRIDE: usize = 4;
pub const KEY1_STOP_STRIDE: usize = 4;
pub const KEY1_MAX_WORDS: usize = 16 * 1024 * 1024;
pub const KEY1_MAX_STRINGS: usize = 65_536;
pub const KEY1_MAX_KEYFRAMES: usize = 65_536;
pub const KEY1_MAX_STOPS: usize = 1_048_576;
pub const KEY1_MAX_STRING_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Key1Error {
    pub code: &'static str,
}

impl Key1Error {
    fn new(code: &'static str) -> Self {
        Self { code }
    }
}

impl core::fmt::Display for Key1Error {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "KEY1 decode error: {}", self.code)
    }
}

impl std::error::Error for Key1Error {}

/// One keyframe stop with its declaration block parsed into kebab-case
/// property -> value strings (last declaration per property wins, matching
/// the JS keyframes object shape).
#[derive(Debug, Clone, PartialEq)]
pub struct KeyframeFrame {
    pub offset: f64,
    pub declarations: BTreeMap<String, String>,
    /// Per-segment `animation-timing-function` (`None` when string id is 0 or
    /// the referenced string is empty/whitespace).
    pub timing_function: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct KeyframesBlob {
    /// Keyed by trimmed lowercase keyframe name. `display_names` preserves
    /// the decoded spelling (index order == keyframe row order).
    pub keyframes: BTreeMap<String, Vec<KeyframeFrame>>,
    pub display_names: Vec<String>,
}

impl KeyframesBlob {
    /// JS `keyframesLookupOf` semantics: trim + lowercase, absent -> None.
    pub fn lookup(&self, name: &str) -> Option<&[KeyframeFrame]> {
        let key = name.trim().to_lowercase();
        self.keyframes.get(&key).map(|v| v.as_slice())
    }
}

fn parse_declarations(text: &str) -> Result<BTreeMap<String, String>, Key1Error> {
    let mut out = BTreeMap::new();
    let segments = crate::values::split_top_level(text, ';');
    for segment in segments {
        let seg = segment.trim();
        if seg.is_empty() {
            continue;
        }
        // Find the first top-level ':' (not inside quotes/parens).
        let chars: Vec<char> = seg.chars().collect();
        let mut depth = 0i32;
        let mut quote: Option<char> = None;
        let mut escaped = false;
        let mut colon = None;
        for (i, ch) in chars.iter().copied().enumerate() {
            if let Some(q) = quote {
                if escaped {
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == q {
                    quote = None;
                }
                continue;
            }
            if ch == '"' || ch == '\'' {
                quote = Some(ch);
            } else if ch == '(' {
                depth += 1;
            } else if ch == ')' {
                depth -= 1;
                if depth < 0 {
                    return Err(Key1Error::new("UnbalancedDeclaration"));
                }
            } else if ch == ':' && depth == 0 {
                colon = Some(i);
                break;
            }
        }
        if quote.is_some() || depth != 0 {
            return Err(Key1Error::new("UnbalancedDeclaration"));
        }
        let colon = match colon {
            Some(c) => c,
            None => return Err(Key1Error::new("MalformedDeclaration")),
        };
        let prop: String = chars[..colon].iter().collect::<String>().trim().to_lowercase();
        let value: String = chars[colon + 1..].iter().collect::<String>().trim().to_string();
        if prop.is_empty() {
            return Err(Key1Error::new("MalformedDeclaration"));
        }
        // Last declaration wins within one block (CSS declaration list).
        out.insert(prop, value);
    }
    Ok(out)
}

/// Decode a KEY1 blob from little-endian u32 words.
pub fn decode_key1_words(words: &[u32]) -> Result<KeyframesBlob, Key1Error> {
    if words.len() < KEY1_HEADER_WORDS {
        return Err(Key1Error::new("TruncatedHeader"));
    }
    if words.len() > KEY1_MAX_WORDS {
        return Err(Key1Error::new("WordCountOverflow"));
    }
    if words[0] != KEY1_MAGIC {
        return Err(Key1Error::new("BadMagic"));
    }
    if words[1] != KEY1_VERSION {
        return Err(Key1Error::new("UnsupportedVersion"));
    }
    if words[2] != 0 {
        return Err(Key1Error::new("UnknownFlags"));
    }
    if words[3] as usize != words.len() {
        return Err(Key1Error::new("TotalWordsMismatch"));
    }
    if words[10] != 0 || words[11] != 0 {
        return Err(Key1Error::new("ReservedWordNonZero"));
    }
    let string_count = words[4] as usize;
    let string_pool_offset = words[5] as usize;
    let keyframe_count = words[6] as usize;
    let keyframe_offset = words[7] as usize;
    let stop_count = words[8] as usize;
    let stop_offset = words[9] as usize;

    if string_count > KEY1_MAX_STRINGS {
        return Err(Key1Error::new("StringCountLimit"));
    }
    if keyframe_count > KEY1_MAX_KEYFRAMES {
        return Err(Key1Error::new("KeyframeCountLimit"));
    }
    if stop_count > KEY1_MAX_STOPS {
        return Err(Key1Error::new("StopCountLimit"));
    }

    let total = words.len();
    // Section presence/offset rules.
    if string_count == 0 {
        if string_pool_offset != 0 {
            return Err(Key1Error::new("StringPoolOffset"));
        }
    } else if string_pool_offset < KEY1_HEADER_WORDS || string_pool_offset >= total {
        return Err(Key1Error::new("StringPoolOffset"));
    }
    if keyframe_count == 0 {
        if keyframe_offset != 0 {
            return Err(Key1Error::new("KeyframeOffset"));
        }
    } else {
        if keyframe_offset < KEY1_HEADER_WORDS || keyframe_offset >= total {
            return Err(Key1Error::new("KeyframeOffset"));
        }
    }
    if stop_count == 0 {
        if stop_offset != 0 {
            return Err(Key1Error::new("StopOffset"));
        }
    } else if stop_offset < KEY1_HEADER_WORDS || stop_offset >= total {
        return Err(Key1Error::new("StopOffset"));
    }

    let keyframe_end = keyframe_offset
        .checked_add(keyframe_count.checked_mul(KEY1_KEYFRAME_STRIDE).ok_or_else(|| Key1Error::new("KeyframeOverflow"))?)
        .ok_or_else(|| Key1Error::new("KeyframeOverflow"))?;
    let stop_end = stop_offset
        .checked_add(stop_count.checked_mul(KEY1_STOP_STRIDE).ok_or_else(|| Key1Error::new("StopOverflow"))?)
        .ok_or_else(|| Key1Error::new("StopOverflow"))?;
    if keyframe_count > 0 && keyframe_end > total {
        return Err(Key1Error::new("KeyframeTruncated"));
    }
    if stop_count > 0 && stop_end > total {
        return Err(Key1Error::new("StopTruncated"));
    }

    // Parse the string pool and derive its word range.
    let mut strings: Vec<String> = Vec::with_capacity(string_count);
    let mut pool_end = string_pool_offset;
    if string_count > 0 {
        let mut cursor = string_pool_offset;
        let mut total_bytes = 0usize;
        for _ in 0..string_count {
            if cursor >= total {
                return Err(Key1Error::new("StringPoolTruncated"));
            }
            let byte_len = words[cursor] as usize;
            cursor += 1;
            total_bytes = total_bytes
                .checked_add(byte_len)
                .ok_or_else(|| Key1Error::new("StringPoolOverflow"))?;
            if total_bytes > KEY1_MAX_STRING_BYTES {
                return Err(Key1Error::new("StringPoolOverflow"));
            }
            let word_len = byte_len.div_ceil(4);
            let bytes_end = cursor
                .checked_add(word_len)
                .ok_or_else(|| Key1Error::new("StringPoolTruncated"))?;
            if bytes_end > total {
                return Err(Key1Error::new("StringPoolTruncated"));
            }
            let mut bytes: Vec<u8> = Vec::with_capacity(word_len * 4);
            for word in &words[cursor..bytes_end] {
                bytes.extend_from_slice(&word.to_le_bytes());
            }
            bytes.truncate(byte_len);
            let text = String::from_utf8(bytes).map_err(|_| Key1Error::new("InvalidUtf8"))?;
            // Padding bytes of the last word must be zero (deterministic pool).
            if byte_len % 4 != 0 {
                let last = words[bytes_end - 1].to_le_bytes();
                for b in &last[byte_len % 4..] {
                    if *b != 0 {
                        return Err(Key1Error::new("NonZeroStringPadding"));
                    }
                }
            }
            strings.push(text);
            cursor = bytes_end;
        }
        pool_end = cursor;
    }

    // Section overlap checks (header [0,12), keyframes, stops, pool).
    let mut ranges: Vec<(usize, usize, &'static str)> = vec![(0, KEY1_HEADER_WORDS, "header")];
    if keyframe_count > 0 {
        ranges.push((keyframe_offset, keyframe_end, "keyframes"));
    }
    if stop_count > 0 {
        ranges.push((stop_offset, stop_end, "stops"));
    }
    if string_count > 0 {
        ranges.push((string_pool_offset, pool_end, "strings"));
    }
    for i in 0..ranges.len() {
        for j in (i + 1)..ranges.len() {
            let (a0, a1, _) = ranges[i];
            let (b0, b1, _) = ranges[j];
            if a0 < b1 && b0 < a1 {
                return Err(Key1Error::new("SectionOverlap"));
            }
        }
    }

    // Duplicate strings are rejected fail-closed (matches UST1 pool rules).
    {
        let mut seen: BTreeMap<&str, usize> = BTreeMap::new();
        for (i, s) in strings.iter().enumerate() {
            if seen.insert(s.as_str(), i).is_some() {
                return Err(Key1Error::new("DuplicateString"));
            }
        }
    }

    let string_of = |id: u32, allow_zero: bool| -> Result<Option<&str>, Key1Error> {
        if id == 0 {
            return if allow_zero {
                Ok(None)
            } else {
                Err(Key1Error::new("InvalidStringRef"))
            };
        }
        strings
            .get((id - 1) as usize)
            .map(|s| Some(s.as_str()))
            .ok_or_else(|| Key1Error::new("InvalidStringRef"))
    };

    let mut blob = KeyframesBlob::default();
    for k in 0..keyframe_count {
        let base = keyframe_offset + k * KEY1_KEYFRAME_STRIDE;
        let name_id = words[base];
        let stop_start = words[base + 1] as usize;
        let stop_count_row = words[base + 2] as usize;
        let reserved = words[base + 3];
        if reserved != 0 {
            return Err(Key1Error::new("ReservedWordNonZero"));
        }
        if stop_count_row == 0 {
            return Err(Key1Error::new("EmptyKeyframe"));
        }
        let stop_end_row = stop_start
            .checked_add(stop_count_row)
            .ok_or_else(|| Key1Error::new("StopRangeOverflow"))?;
        if stop_end_row > stop_count {
            return Err(Key1Error::new("StopRange"));
        }
        let name = string_of(name_id, false)?.ok_or_else(|| Key1Error::new("InvalidStringRef"))?;
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(Key1Error::new("EmptyKeyframeName"));
        }
        let key = trimmed.to_lowercase();
        if blob.keyframes.contains_key(&key) {
            return Err(Key1Error::new("DuplicateKeyframe"));
        }
        let mut frames: Vec<KeyframeFrame> = Vec::with_capacity(stop_count_row);
        for s in stop_start..stop_end_row {
            let sbase = stop_offset + s * KEY1_STOP_STRIDE;
            let offset_bits = words[sbase];
            let decl_id = words[sbase + 1];
            let timing_id = words[sbase + 2];
            let sreserved = words[sbase + 3];
            if sreserved != 0 {
                return Err(Key1Error::new("ReservedWordNonZero"));
            }
            let offset = f32::from_bits(offset_bits) as f64;
            if !offset.is_finite() || !(0.0..=1.0).contains(&offset) {
                return Err(Key1Error::new("InvalidOffset"));
            }
            let decl_text = string_of(decl_id, false)?.ok_or_else(|| Key1Error::new("InvalidStringRef"))?;
            let declarations = parse_declarations(decl_text)?;
            let timing_function = match string_of(timing_id, true)? {
                Some(text) if !text.trim().is_empty() => Some(text.to_string()),
                _ => None,
            };
            frames.push(KeyframeFrame {
                offset: if offset == 0.0 { 0.0 } else { offset },
                declarations,
                timing_function,
            });
        }
        blob.display_names.push(trimmed.to_string());
        blob.keyframes.insert(key, frames);
    }
    Ok(blob)
}

/// Decode KEY1 from a little-endian byte slice (length must be a multiple of 4).
pub fn decode_key1_bytes(bytes: &[u8]) -> Result<KeyframesBlob, Key1Error> {
    if bytes.len() % 4 != 0 {
        return Err(Key1Error::new("UnalignedLength"));
    }
    let words: Vec<u32> = bytes
        .chunks_exact(4)
        .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect();
    decode_key1_words(&words)
}

pub fn status_of(_error: &Key1Error) -> u32 {
    STATUS_INVALID_KEYFRAMES
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_valid_key1() -> Vec<u32> {
        // Header + 2 keyframes + 3 stops + string pool.
        let strings = ["fade", "opacity: 1", "opacity: 0", "spin", "ease-in"];
        let mut pool: Vec<u32> = Vec::new();
        for s in strings {
            let bytes = s.as_bytes();
            pool.push(bytes.len() as u32);
            for c in bytes.chunks(4) {
                let mut b = [0u8; 4];
                b[..c.len()].copy_from_slice(c);
                pool.push(u32::from_le_bytes(b));
            }
        }
        let keyframe_offset = 12usize;
        let stop_offset = keyframe_offset + 2 * 4;
        let pool_offset = stop_offset + 3 * 4;
        let total = pool_offset + pool.len();
        let mut w = vec![0u32; total];
        w[0] = KEY1_MAGIC;
        w[1] = KEY1_VERSION;
        w[2] = 0;
        w[3] = total as u32;
        w[4] = strings.len() as u32;
        w[5] = pool_offset as u32;
        w[6] = 2;
        w[7] = keyframe_offset as u32;
        w[8] = 3;
        w[9] = stop_offset as u32;
        // keyframe 0: "fade" stops 0..2 ; keyframe 1: "spin" stops 0..1
        w[12] = 1;
        w[13] = 0;
        w[14] = 2;
        w[15] = 0;
        w[16] = 4;
        w[17] = 0;
        w[18] = 1;
        w[19] = 0;
        // stops
        let f0 = 0.0f32.to_bits();
        let f1 = 1.0f32.to_bits();
        w[20] = f0;
        w[21] = 2;
        w[22] = 0;
        w[23] = 0;
        w[24] = f1;
        w[25] = 3;
        w[26] = 5;
        w[27] = 0;
        w[28] = f0;
        w[29] = 2;
        w[30] = 0;
        w[31] = 0;
        w[pool_offset..].copy_from_slice(&pool);
        w
    }

    #[test]
    fn decodes_valid_blob() {
        let blob = decode_key1_words(&build_valid_key1()).expect("valid KEY1");
        let frames = blob.lookup("FADE").expect("case-insensitive lookup");
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].offset, 0.0);
        assert_eq!(frames[0].declarations.get("opacity").map(String::as_str), Some("1"));
        assert_eq!(frames[0].timing_function, None);
        assert_eq!(frames[1].declarations.get("opacity").map(String::as_str), Some("0"));
        assert_eq!(frames[1].timing_function.as_deref(), Some("ease-in"));
        assert!(blob.lookup("spin").is_some());
    }

    #[test]
    fn rejects_bad_magic_and_reserved() {
        let mut w = build_valid_key1();
        w[0] = 0x1234;
        assert_eq!(decode_key1_words(&w).unwrap_err().code, "BadMagic");
        let mut w = build_valid_key1();
        w[10] = 1;
        assert_eq!(decode_key1_words(&w).unwrap_err().code, "ReservedWordNonZero");
    }

    #[test]
    fn rejects_overlap_and_bad_refs_and_duplicates() {
        let mut w = build_valid_key1();
        w[9] = 12; // stop_offset overlaps header/keyframes
        assert_eq!(decode_key1_words(&w).unwrap_err().code, "SectionOverlap");
        let mut w = build_valid_key1();
        w[12] = 99; // name string id out of range
        assert_eq!(decode_key1_words(&w).unwrap_err().code, "InvalidStringRef");
        let mut w = build_valid_key1();
        // duplicate keyframe name: point row 1 at same name string id 1
        w[16] = 1;
        assert_eq!(decode_key1_words(&w).unwrap_err().code, "DuplicateKeyframe");
        let mut w = build_valid_key1();
        w[20] = 2.0f32.to_bits(); // offset > 1
        assert_eq!(decode_key1_words(&w).unwrap_err().code, "InvalidOffset");
    }
}
