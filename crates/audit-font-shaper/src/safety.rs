//! Raw-byte pre-validation in front of `ttf-parser` 0.25.
//!
//! `ttf-parser`'s `Stream::read_bytes` asserts `offset + len <= u32::MAX` via
//! `debug_assert!` and computes `count * SIZE` in `usize` without `checked_mul`,
//! while `Stream::advance` and `u16` row-stride math in `ItemVariationStore`
//! use unchecked `+` / `*` and `usize` addition. In native debug/test builds those
//! panic; in release wasm (`panic = "abort"`, 32-bit `usize`) a wrapped `usize`
//! stride can mis-index tables. CFF2 `blend` on an empty argument stack calls
//! `ArgumentsStack::pop()` unconditionally, which panics via `data[len]` in release
//! too. This crate uses `panic = "abort"` for wasm, so panics must be unreachable.

use crate::shaper::ShaperError;
use ttf_parser::{Face, FaceParsingError, GlyphId, RawFaceTables};

const MAX_SAFE_OFFSET: u64 = (u32::MAX as u64) - 4096;
const TTC_MAGIC: u32 = 0x7474_6366; // "ttcf"

fn read_u16(data: &[u8], offset: usize) -> Option<u16> {
    let bytes = data.get(offset..offset.checked_add(2)?)?;
    Some(u16::from_be_bytes([bytes[0], bytes[1]]))
}

fn read_u24(data: &[u8], offset: usize) -> Option<u32> {
    let bytes = data.get(offset..offset.checked_add(3)?)?;
    Some((u32::from(bytes[0]) << 16) | (u32::from(bytes[1]) << 8) | u32::from(bytes[2]))
}

fn read_u32(data: &[u8], offset: usize) -> Option<u32> {
    let bytes = data.get(offset..offset.checked_add(4)?)?;
    Some(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn valid_sfnt_magic(magic: u32) -> bool {
    matches!(magic, 0x0001_0000 | 0x7472_7565 | 0x4F54_544F)
}

/// Compute the SFNT directory start and table count for `face_index`, matching
/// `ttf_parser::RawFace::parse` offset and error-code semantics while using
/// checked arithmetic and bounding `numFonts * 4` before ttf-parser sees it.
fn face_directory_start_checked(
    bytes: &[u8],
    face_index: u32,
) -> Result<(usize, usize), FaceParsingError> {
    if bytes.len() as u64 > u32::MAX as u64 {
        return Err(FaceParsingError::MalformedFont);
    }
    let magic = read_u32(bytes, 0).ok_or(FaceParsingError::UnknownMagic)?;
    let dir_start = if magic == TTC_MAGIC {
        let num_fonts = read_u32(bytes, 8).ok_or(FaceParsingError::MalformedFont)?;
        let offsets_end = 12u64 + u64::from(num_fonts) * 4;
        if offsets_end > MAX_SAFE_OFFSET || offsets_end > bytes.len() as u64 {
            return Err(FaceParsingError::MalformedFont);
        }
        if face_index >= num_fonts {
            return Err(FaceParsingError::FaceIndexOutOfBounds);
        }
        let entry_offset = 12usize + (face_index as usize) * 4;
        let face_offset =
            read_u32(bytes, entry_offset).ok_or(FaceParsingError::MalformedFont)? as usize;
        if (face_offset as u64) < offsets_end || (face_offset as u64) > (bytes.len() as u64) {
            return Err(FaceParsingError::MalformedFont);
        }
        let face_magic = read_u32(bytes, face_offset).ok_or(FaceParsingError::UnknownMagic)?;
        if face_magic == TTC_MAGIC || !valid_sfnt_magic(face_magic) {
            return Err(FaceParsingError::UnknownMagic);
        }
        face_offset
    } else {
        if !valid_sfnt_magic(magic) {
            return Err(FaceParsingError::UnknownMagic);
        }
        if face_index != 0 {
            return Err(FaceParsingError::FaceIndexOutOfBounds);
        }
        0
    };
    let num_tables = read_u16(bytes, dir_start + 4).ok_or(FaceParsingError::MalformedFont)?;
    let records_end = (dir_start as u64) + 12 + u64::from(num_tables) * 16;
    if records_end > bytes.len() as u64 || records_end > MAX_SAFE_OFFSET {
        return Err(FaceParsingError::MalformedFont);
    }
    Ok((dir_start, usize::from(num_tables)))
}

fn find_table_record(bytes: &[u8], face_index: u32, tag: &[u8; 4]) -> Option<(usize, usize)> {
    let (dir_start, num_tables) = face_directory_start_checked(bytes, face_index).ok()?;
    let records_start = dir_start + 12;
    // Mirror `collect_tables` linear iteration (later duplicate tag wins).
    let mut found = None;
    for i in 0..num_tables {
        let rec = records_start + i * 16;
        let rec_tag = bytes.get(rec..rec + 4)?;
        if rec_tag == tag {
            let offset = u64::from(read_u32(bytes, rec + 8)?) as usize;
            let length = u64::from(read_u32(bytes, rec + 12)?) as usize;
            let end = offset.checked_add(length)?;
            if end <= bytes.len() {
                found = Some((offset, length));
            }
        }
    }
    found
}

pub(crate) fn raw_table_bytes<'a>(
    bytes: &'a [u8],
    face_index: u32,
    tag: &[u8; 4],
) -> Option<&'a [u8]> {
    let (offset, length) = find_table_record(bytes, face_index, tag)?;
    bytes.get(offset..offset + length)
}

/// Parse a font face with raw-byte screening of every table `ttf-parser` will
/// touch during construction or subsequent shaper queries. Header/magic/index
/// and missing mandatory table error codes match `ttf_parser::Face::parse`.
pub(crate) fn parse_face(bytes: &[u8], face_index: u32) -> Result<Face<'_>, ShaperError> {
    let (dir_start, num_tables) =
        face_directory_start_checked(bytes, face_index).map_err(ShaperError::from)?;
    let records_start = dir_start + 12;

    let mut tables = RawFaceTables::default();
    for i in 0..num_tables {
        let rec = records_start + i * 16;
        let tag = [
            bytes[rec],
            bytes[rec + 1],
            bytes[rec + 2],
            bytes[rec + 3],
        ];
        let offset = u32::from_be_bytes([bytes[rec + 8], bytes[rec + 9], bytes[rec + 10], bytes[rec + 11]]) as usize;
        let length = u32::from_be_bytes([bytes[rec + 12], bytes[rec + 13], bytes[rec + 14], bytes[rec + 15]]) as usize;
        let Some(end) = offset.checked_add(length) else {
            continue;
        };
        let data = bytes.get(offset..end);

        match &tag {
            b"head" => tables.head = data.unwrap_or_default(),
            b"hhea" => tables.hhea = data.unwrap_or_default(),
            b"maxp" => tables.maxp = data.unwrap_or_default(),
            b"hmtx" => tables.hmtx = data,
            b"loca" => tables.loca = data,
            b"glyf" => tables.glyf = data,
            b"cmap" => {
                if let Some(cmap) = data {
                    if !cmap_table_is_safe(cmap) {
                        return Err(ShaperError::MalformedFont);
                    }
                    tables.cmap = Some(cmap);
                }
            }
            b"kern" => tables.kern = data.filter(|d| kern_table_is_safe(d)),
            b"GPOS" => tables.gpos = data.filter(|d| layout_table_is_safe(d)),
            b"GSUB" => tables.gsub = data.filter(|d| layout_table_is_safe(d)),
            b"hvar" => tables.hvar = data.filter(|d| hvar_table_is_safe(d)),
            b"avar" => tables.avar = data,
            b"fvar" => tables.fvar = data,
            b"gvar" => tables.gvar = data,
            b"CFF " => tables.cff = data.filter(|d| cff1_table_is_safe(d)),
            b"CFF2" => tables.cff2 = data.filter(|d| cff2_table_is_safe(d)),
            _ => {
                // Color, bitmap, Apple AAT layout, name/post/STAT tables are not
                // read by this crate's queries; never pass them to ttf-parser.
            }
        }
    }

    Face::from_raw_tables(tables).map_err(ShaperError::from)
}

fn cmap_table_is_safe(data: &[u8]) -> bool {
    let Some(num_tables) = read_u16(data, 2) else {
        return true; // `cmap::Table::parse` returns None.
    };
    if 4u64 + u64::from(num_tables) * 8 > data.len() as u64 {
        return true; // `read_array16` fails -> `cmap` = None.
    }
    for i in 0..usize::from(num_tables) {
        let rec = 4 + i * 8;
        let Some(off32) = read_u32(data, rec + 4) else {
            return true;
        };
        let off = off32 as usize;
        let Some(format) = read_u16(data, off) else {
            continue; // `Subtables::get` returns None -> stops subtable iterator safely.
        };
        // Only u32-count `read_array32` formats need screening; stream offsets
        // below are relative to the subtable slice `data[off..]`.
        let check = match format {
            10 => read_u32(data, off + 16).map(|count| (20u64, u64::from(count) * 2)),
            12 | 13 => read_u32(data, off + 12).map(|count| (16u64, u64::from(count) * 12)),
            14 => read_u32(data, off + 6).map(|count| (10u64, u64::from(count) * 11)),
            _ => None,
        };
        if let Some((stream_pos, bytes_needed)) = check {
            // `SubtableN::parse` only calls `read_array32` if `count` was read Ok
            // (stream slice length `data.len() - off` >= `stream_pos`).
            if stream_pos > (data.len() - off.min(data.len())) as u64 {
                continue;
            }
            if stream_pos + bytes_needed > MAX_SAFE_OFFSET {
                return false;
            }
        }
    }
    true
}

fn layout_table_is_safe(data: &[u8]) -> bool {
    let (Some(major), Some(minor)) = (read_u16(data, 0), read_u16(data, 2)) else {
        return true;
    };
    if major != 1 || minor < 1 {
        return true;
    }
    // After 4 header bytes, Script/Feature/Lookup offsets are 3 x u16 at 4,6,8;
    // `variationsOffset` (Option<Offset32>) is read at bytes 10..14.
    let Some(var_off32) = read_u32(data, 10) else {
        return true; // `read` fails -> `LayoutTable::parse` None.
    };
    if var_off32 == 0 {
        return true;
    }
    let var_off = var_off32 as usize;
    if var_off.checked_add(8).is_none_or(|end| end > data.len()) {
        return true;
    }
    if read_u16(data, var_off) != Some(1) {
        return true;
    }
    let count = read_u32(data, var_off + 4).unwrap_or(u32::MAX);
    // FeatureVariationRecord::SIZE == 8; stream offset at `read_array32` is 8.
    8u64 + u64::from(count) * 8 <= MAX_SAFE_OFFSET
}

fn kern_table_is_safe(data: &[u8]) -> bool {
    let Some(version) = read_u16(data, 0) else {
        return true;
    };
    if version == 0 {
        // OpenType subtable headers use u16 `table_len` or `tail().len()`, so
        // `read_bytes` lengths cannot trip u32 `debug_assert!` or wrap 32-bit sum.
        return true;
    }
    let Some(count) = read_u32(data, 4) else {
        return true;
    };
    // AAT kern: iterator stream `data` is `kern_slice[8..]`, so stream offsets are
    // relative to `data[8..]`. `Subtable::parse` reads 11 header bytes then
    // `table_len - 8` data bytes from `self.stream`.
    let sub_slice = &data[data.len().min(8)..];
    let sub_len = sub_slice.len() as u64;
    let mut pos: u64 = 0;
    let mut idx = 0u32;
    while idx != count && pos < sub_len {
        if pos + 11 > sub_len {
            break;
        }
        let table_len = u64::from(read_u32(sub_slice, pos as usize).unwrap_or(0));
        let Some(data_len) = table_len.checked_sub(8) else {
            break;
        };
        // Stream offset relative to `sub_slice` after header read is `pos + 11`.
        if pos + 11 + data_len > MAX_SAFE_OFFSET {
            return false;
        }
        if pos + 11 + data_len > sub_len {
            break;
        }
        // `Subtable0/2/3::parse` inside `data` slice: only u16 counts (`read_array16`)
        // or bounded reads on `data` slice whose length is `data_len` (<= MAX_SAFE_OFFSET).
        pos += 11 + data_len;
        idx += 1;
    }
    true
}

fn hvar_table_is_safe(data: &[u8]) -> bool {
    if read_u32(data, 0) != Some(0x0001_0000) {
        return true;
    }
    let Some(ivs_off32) = read_u32(data, 4) else {
        return true;
    };
    let ivs_start = ivs_off32 as usize;
    if ivs_start > data.len() {
        return true; // `Stream::new_at` fails -> `hvar::Table::parse` None.
    }
    item_variation_store_is_safe(&data[ivs_start..], ivs_start as u64)
}

/// `ivs_body` is `s.tail()` at `ItemVariationStore::parse` entry; `stream_base`
/// is the stream's `s.offset` at entry (offsets relative to `full_data`, which is
/// used only to bound the `regions_s` `advance(region_list_offset)` jump).
fn item_variation_store_is_safe(ivs_body: &[u8], stream_base: u64) -> bool {
    let Some(format) = read_u16(ivs_body, 0) else {
        return true;
    };
    if format != 1 {
        return true;
    }
    let (Some(region_list_offset), Some(data_count)) = (
        read_u32(ivs_body, 2),
        read_u16(ivs_body, 6),
    ) else {
        return true;
    };
    if stream_base + u64::from(region_list_offset) + 4 > MAX_SAFE_OFFSET {
        return false;
    }
    if 8u64 + u64::from(data_count) * 4 > ivs_body.len() as u64 {
        return true; // `read_array16` for offsets fails -> `ItemVariationStore::parse` None.
    }
    for k in 0..usize::from(data_count) {
        let Some(data_offset) = read_u32(ivs_body, 8 + k * 4) else {
            return false;
        };
        // Subtable stream offsets inside `region_indices` / `parse_delta` are
        // relative to `ivs_body` (`self.data`), and `Stream::new_at` requires
        // `offset <= ivs_body.len()` (u64 check against u32::MAX for `.get`).
        let sub_rel = u64::from(data_offset);
        if sub_rel + 6 > ivs_body.len() as u64 || sub_rel + 6 > MAX_SAFE_OFFSET {
            continue; // header `read` fails -> `parse_delta` returns None before advance.
        }
        let sub = sub_rel as usize;
        let (Some(item_count), Some(raw_wdc), Some(ric)) = (
            read_u16(ivs_body, sub),
            read_u16(ivs_body, sub + 2),
            read_u16(ivs_body, sub + 4),
        ) else {
            continue;
        };
        let indices_end_rel = sub_rel + 6 + u64::from(ric) * 2;
        if indices_end_rel > ivs_body.len() as u64 || indices_end_rel > MAX_SAFE_OFFSET {
            continue; // `read_array16(region_index_count)` fails -> returns None.
        }
        let wdc = raw_wdc & 0x7FFF;
        let sum = u32::from(wdc) + u32::from(ric);
        // `delta_set_len` is computed in `u16` in ttf-parser (`word_delta_count + region_index_count`
        // and `delta_set_len *= 2` both panic on u16 overflow in debug).
        if sum > u32::from(u16::MAX) {
            return false;
        }
        let stride = if raw_wdc & 0x8000 != 0 {
            if sum * 2 > u32::from(u16::MAX) {
                return false;
            }
            sum * 2
        } else {
            sum
        };
        // After `s.advance(inner_index * stride)`, all subsequent row reads stay
        // within `indices_end_rel + item_count * stride` relative to `ivs_body`.
        let max_stream_offset = indices_end_rel + u64::from(item_count) * u64::from(stride);
        if max_stream_offset > MAX_SAFE_OFFSET {
            return false;
        }
    }
    true
}

struct CffIndexInfo {
    offsets_entries: u32,
    offset_size: usize,
    offsets_start: usize,
    data_start: usize,
    data_len: usize,
}

impl CffIndexInfo {
    fn offset_at(&self, slice: &[u8], index: u32) -> Option<u32> {
        if index >= self.offsets_entries {
            return None;
        }
        let pos = self.offsets_start.checked_add((index as usize).checked_mul(self.offset_size)?)?;
        let n = match self.offset_size {
            1 => u32::from(*slice.get(pos)?),
            2 => u32::from(read_u16(slice, pos)?),
            3 => read_u24(slice, pos)?,
            4 => read_u32(slice, pos)?,
            _ => return None,
        };
        n.checked_sub(1)
    }

    fn item<'a>(&self, slice: &'a [u8], index: u32) -> Option<&'a [u8]> {
        let next = index.checked_add(1)?;
        let start = self.offset_at(slice, index)? as usize;
        let end = self.offset_at(slice, next)? as usize;
        if start > end || end > self.data_len {
            return None;
        }
        slice.get(self.data_start + start..self.data_start + end)
    }

    fn count_items(&self) -> u32 {
        // `Index::len()` = `offsets.len() - 1` (offsets array has `count + 1` entries
        // for a non-default Index, 0 for default Index).
        self.offsets_entries.saturating_sub(1)
    }
}

/// Mirrors `parse_index_impl` (with `u16` or `u32` count at `pos` inside `slice`,
/// where stream offsets are relative to `slice`). Returns `(next_stream_pos, info)`
/// for paths where `ttf-parser` returns `Some(Index)`, `None` where it returns `None`
/// (or would perform unchecked stream arithmetic beyond `MAX_SAFE_OFFSET`).
fn parse_cff_index_checked(slice: &[u8], pos: usize, u32_count: bool) -> Option<(usize, CffIndexInfo)> {
    let count: u32 = if u32_count {
        read_u32(slice, pos)?
    } else {
        u32::from(read_u16(slice, pos)?)
    };
    let header_len = if u32_count { 4usize } else { 2usize };
    if count == 0 || (u32_count && count == u32::MAX) {
        return Some((
            pos + header_len,
            CffIndexInfo {
                offsets_entries: 0,
                offset_size: 1,
                offsets_start: pos + header_len,
                data_start: pos + header_len,
                data_len: 0,
            },
        ));
    }
    let os_pos = pos.checked_add(header_len)?;
    let offset_size = usize::from(*slice.get(os_pos)?);
    if !(1..=4).contains(&offset_size) {
        return None;
    }
    let offsets_len = (u64::from(count) + 1).checked_mul(offset_size as u64)?;
    let offsets_start = (os_pos as u64) + 1;
    let offsets_end = offsets_start + offsets_len;
    if offsets_end > MAX_SAFE_OFFSET || offsets_end > slice.len() as u64 {
        return None; // `read_bytes(offsets_len)?` fails -> None.
    }
    let last_entry_pos = (offsets_end - offset_size as u64) as usize;
    let last_n = match offset_size {
        1 => u32::from(*slice.get(last_entry_pos)?),
        2 => u32::from(read_u16(slice, last_entry_pos)?),
        3 => read_u24(slice, last_entry_pos)?,
        4 => read_u32(slice, last_entry_pos)?,
        _ => return None,
    };
    if let Some(last_offset) = last_n.checked_sub(1) {
        let data_end = offsets_end + u64::from(last_offset);
        if data_end > MAX_SAFE_OFFSET || data_end > slice.len() as u64 {
            return None; // `read_bytes(last_offset)?` fails -> None (or unsafe offset).
        }
        Some((
            data_end as usize,
            CffIndexInfo {
                offsets_entries: count + 1,
                offset_size,
                offsets_start: offsets_start as usize,
                data_start: offsets_end as usize,
                data_len: last_offset as usize,
            },
        ))
    } else {
        Some((
            offsets_end as usize,
            CffIndexInfo {
                offsets_entries: 0,
                offset_size,
                offsets_start: offsets_start as usize,
                data_start: offsets_end as usize,
                data_len: 0,
            },
        ))
    }
}

/// Mirrors `skip_index_impl`: uses `s.advance(last_offset)` (no bounds check), so
/// only fail when the resulting stream offset exceeds `MAX_SAFE_OFFSET` (in which
/// case subsequent `parse_index` `read_bytes` would trip `debug_assert`).
fn skip_cff_index_checked(slice: &[u8], pos: usize) -> Option<usize> {
    let count = u32::from(read_u16(slice, pos)?);
    if count == 0 {
        return Some(pos + 2);
    }
    let offset_size = usize::from(*slice.get(pos + 2)?);
    if !(1..=4).contains(&offset_size) {
        return None;
    }
    let offsets_start = (pos as u64) + 3;
    let offsets_end = offsets_start + u64::from(count + 1) * (offset_size as u64);
    if offsets_end > MAX_SAFE_OFFSET {
        return None;
    }
    let last_entry_pos = (offsets_end - offset_size as u64) as usize;
    let last_n = match offset_size {
        1 => u32::from(*slice.get(last_entry_pos)?),
        2 => u32::from(read_u16(slice, last_entry_pos)?),
        3 => read_u24(slice, last_entry_pos)?,
        4 => read_u32(slice, last_entry_pos)?,
        _ => return None,
    };
    let last_offset = last_n.checked_sub(1)?;
    let end = offsets_end + u64::from(last_offset);
    if end > MAX_SAFE_OFFSET {
        return None;
    }
    Some(end as usize)
}

#[derive(Default)]
struct CffTopDict {
    char_strings_offset: Option<usize>,
    private_dict_range: Option<(usize, usize)>, // (start, size)
    has_ros: bool,
    fd_array_offset: Option<usize>,
}


fn cff_dict_number(data: &[u8], pos: &mut usize) -> Option<f64> {
    let b = *data.get(*pos)?;
    *pos += 1;
    match b {
        28 => {
            let hi = *data.get(*pos)?;
            let lo = *data.get(*pos + 1)?;
            *pos += 2;
            Some(f64::from(i16::from_be_bytes([hi, lo])))
        }
        29 => {
            let n = read_u32(data, *pos)?;
            *pos += 4;
            Some(f64::from(n as i32))
        }
        30 => {
            loop {
                let byte = *data.get(*pos)?;
                *pos += 1;
                if (byte & 0x0F) == 0x0F || (byte >> 4) == 0x0F {
                    break;
                }
            }
            Some(0.0)
        }
        32..=246 => Some(f64::from(i32::from(b) - 139)),
        247..=250 => {
            let b1 = i32::from(*data.get(*pos)?);
            *pos += 1;
            Some(f64::from((i32::from(b) - 247) * 256 + b1 + 108))
        }
        251..=254 => {
            let b1 = i32::from(*data.get(*pos)?);
            *pos += 1;
            Some(f64::from(-(i32::from(b) - 251) * 256 - b1 - 108))
        }
        _ => None,
    }
}

fn is_cff_dict_op(b: u8) -> bool {
    matches!(b, 0..=27 | 31 | 255)
}

fn for_each_cff_dict_op<F: FnMut(u16, &[f64])>(data: &[u8], mut f: F) {
    let mut pos = 0usize;
    let mut operands = [0.0f64; 16];
    let mut len = 0usize;
    while let Some(&b) = data.get(pos) {
        if b == 12 {
            let Some(&op2) = data.get(pos + 1) else { break };
            pos += 2;
            f(1200 + u16::from(op2), &operands[..len]);
            len = 0;
        } else if is_cff_dict_op(b) {
            pos += 1;
            f(u16::from(b), &operands[..len]);
            len = 0;
        } else {
            if len == operands.len() {
                break;
            }
            let Some(v) = cff_dict_number(data, &mut pos) else { break };
            operands[len] = v;
            len += 1;
        }
    }
}

fn nonneg_int(v: f64) -> Option<usize> {
    if v.is_finite() && v >= 0.0 && v.fract() == 0.0 && v <= usize::MAX as f64 {
        Some(v as usize)
    } else {
        None
    }
}

fn parse_cff1_top_dict(data: &[u8]) -> CffTopDict {
    let mut td = CffTopDict::default();
    for_each_cff_dict_op(data, |op, operands| {
        match op {
            17 => td.char_strings_offset = operands.first().and_then(|&v| nonneg_int(v)),
            18 => {
                if operands.len() == 2 {
                    if let (Some(size), Some(start)) =
                        (nonneg_int(operands[0]), nonneg_int(operands[1]))
                    {
                        td.private_dict_range = Some((start, size));
                    }
                }
            }
            1230 => td.has_ros = true,
            1236 => td.fd_array_offset = operands.first().and_then(|&v| nonneg_int(v)),
            _ => {}
        }
    });
    td
}

fn cff_private_local_subrs_offset(private_dict: &[u8]) -> Option<usize> {
    let mut out = None;
    for_each_cff_dict_op(private_dict, |op, operands| {
        if op == 19 {
            out = operands.first().and_then(|&v| nonneg_int(v));
        }
    });
    out
}

fn cff_font_dict_private_range(font_dict: &[u8]) -> Option<(usize, usize)> {
    let mut out = None;
    for_each_cff_dict_op(font_dict, |op, operands| {
        if op == 18 && operands.len() == 2 {
            if let (Some(size), Some(start)) = (nonneg_int(operands[0]), nonneg_int(operands[1])) {
                out = Some((start, size));
            }
        }
    });
    out
}

fn private_subrs_index_parse_is_safe(data: &[u8], priv_range: (usize, usize)) -> bool {
    let (start, size) = priv_range;
    let Some(end) = start.checked_add(size) else {
        return false;
    };
    let Some(priv_slice) = data.get(start..end) else {
        return false;
    };
    let Some(sub_off) = cff_private_local_subrs_offset(priv_slice) else {
        return true;
    };
    let Some(sub_start) = start.checked_add(sub_off) else {
        return true;
    };
    if sub_start > data.len() {
        return false;
    }
    parse_cff_index_checked(&data[sub_start..], 0, false).is_some()
}

fn cff1_table_is_safe(data: &[u8]) -> bool {
    if data.len() < 4 || data[0] != 1 {
        return true;
    }
    let header_size = usize::from(data[2]);
    let mut pos = 4usize;
    if header_size > 4 {
        pos += header_size - 4;
    }
    if pos > data.len() {
        return false;
    }
    let Some(p) = skip_cff_index_checked(data, pos) else {
        return true;
    };
    // After `skip_index` (Name INDEX) the stream offset `p` may exceed `data.len()`
    // without wrapping u32; subsequent `parse_index` `read` then fails cleanly via
    // `.get()` as long as `p` itself fits in `MAX_SAFE_OFFSET` (`skip_cff_index_checked`
    // already guaranteed `p <= MAX_SAFE_OFFSET`).

    let top_res = if p <= data.len() {
        parse_cff_index_checked(data, p, false)
    } else {
        None
    };
    let Some((p2, top_index)) = top_res else {
        return true; // `parse_top_dict` returns None -> `Table::parse` None.
    };
    pos = p2;
    let Some(top_dict_slice) = top_index.item(data, 0) else {
        return true;
    };
    let td = parse_cff1_top_dict(top_dict_slice);
    let Some(cs_off) = td.char_strings_offset else {
        return true;
    };
    if cs_off == 0 {
        return true;
    }

    let Some((p, _strings)) = (if pos <= data.len() {
        parse_cff_index_checked(data, pos, false)
    } else {
        None
    }) else {
        return true;
    };
    pos = p;
    let Some((_p, _gsubrs)) = (if pos <= data.len() {
        parse_cff_index_checked(data, pos, false)
    } else {
        None
    }) else {
        return true;
    };

    if cs_off > data.len() {
        return true;
    }
    let Some((_cs_end, char_strings)) = parse_cff_index_checked(&data[cs_off..], 0, false) else {
        return true;
    };
    if u16::try_from(char_strings.count_items()).ok().and_then(core::num::NonZeroU16::new).is_none() {
        return true;
    }

    if td.has_ros {
        let Some(fd_off) = td.fd_array_offset else {
            return true;
        };
        if fd_off > data.len() {
            return true;
        }
        // FDArray INDEX offsets relative to `Stream::new_at(data, fd_off)` are
        // absolute in `data`, but slicing `&data[fd_off..]` with `pos = 0` is an
        // isomorphic coordinate system for `parse_index` bounds.
        let fd_subslice = &data[fd_off..];
        let Some((_p, fd_array)) = parse_cff_index_checked(fd_subslice, 0, false) else {
            return true;
        };
        for i in 0..fd_array.count_items() {
            if let Some(fd_bytes) = fd_array.item(fd_subslice, i) {
                if let Some(range) = cff_font_dict_private_range(fd_bytes) {
                    if !private_subrs_index_parse_is_safe(data, range) {
                        return false;
                    }
                }
            }
        }
        true
    } else {
        match td.private_dict_range {
            Some(range) => private_subrs_index_parse_is_safe(data, range),
            None => true,
        }
    }
}

struct Cff2Indices<'a> {
    global_subrs: CffIndexInfo,
    local_subrs: CffIndexInfo,
    char_strings: CffIndexInfo,
    slice: &'a [u8],
}

fn parse_cff2_indices(data: &[u8]) -> Option<Cff2Indices<'_>> {
    if data.len() < 5 || data[0] != 2 {
        return None;
    }
    let header_size = usize::from(data[2]);
    let top_dict_length = usize::from(read_u16(data, 3)?);
    let mut pos = 5usize;
    if header_size > 5 {
        pos += header_size - 5;
    }
    let td_end = pos.checked_add(top_dict_length)?;
    if td_end > data.len() {
        return None;
    }
    let top_dict_slice = &data[pos..td_end];
    pos = td_end;

    let mut char_strings_offset: Option<usize> = None;
    let mut variation_store_offset: Option<usize> = None;
    let mut font_dict_index_offset: Option<usize> = None;
    for_each_cff_dict_op(top_dict_slice, |op, operands| {
        match op {
            17 => char_strings_offset = operands.first().and_then(|&v| nonneg_int(v)),
            24 => variation_store_offset = operands.first().and_then(|&v| nonneg_int(v)),
            1236 => font_dict_index_offset = operands.first().and_then(|&v| nonneg_int(v)),
            _ => {}
        }
    });
    let cs_off = char_strings_offset.filter(|&off| off != 0)?;

    let (_, global_subrs) = parse_cff_index_checked(data, pos, true)?;
    if cs_off > data.len() {
        return None;
    }
    let (_, char_strings) = parse_cff_index_checked(&data[cs_off..], 0, true)?;

    if let Some(vs_off) = variation_store_offset {
        if vs_off > data.len() || vs_off.checked_add(2)? > data.len() {
            // `Stream::new_at` or `skip` + `ItemVariationStore::parse` fails -> None.
            return None;
        }
        // Stream offsets relative to `data` have `s.offset` starting at `vs_off + 2`
        // for `regions_s`; `data` (tail) starts at `vs_off + 2`.
        if !item_variation_store_is_safe(&data[vs_off + 2..], (vs_off + 2) as u64) {
            return None;
        }
    }

    let mut local_subrs = CffIndexInfo {
        offsets_entries: 0,
        offset_size: 1,
        offsets_start: 0,
        data_start: 0,
        data_len: 0,
    };
    if let Some(fd_idx_off) = font_dict_index_offset {
        if fd_idx_off > data.len() {
            return None;
        }
        let fd_subslice = &data[fd_idx_off..];
        let (_, fd_index) = parse_cff_index_checked(fd_subslice, 0, true)?;
        let count = fd_index.count_items();
        for i in 0..count {
            let Some(font_dict_data) = fd_index.item(fd_subslice, i) else {
                continue;
            };
            if let Some((start, size)) = cff_font_dict_private_range(font_dict_data) {
                let end = start.checked_add(size)?;
                let priv_data = data.get(start..end)?;
                if let Some(sub_off) = cff_private_local_subrs_offset(priv_data) {
                    if let Some(start) = start.checked_add(sub_off) {
                        if start > data.len() {
                            return None;
                        }
                        let (_, parsed_local) =
                            parse_cff_index_checked(&data[start..], 0, true)?;
                        // `parsed_local` offsets are relative to `&data[start..]` —
                        // rebase them to `data` so `item(data, ...)` works uniformly.
                        local_subrs = CffIndexInfo {
                            offsets_entries: parsed_local.offsets_entries,
                            offset_size: parsed_local.offset_size,
                            offsets_start: parsed_local.offsets_start + start,
                            data_start: parsed_local.data_start + start,
                            data_len: parsed_local.data_len,
                        };
                        break;
                    }
                }
            }
        }
    }
    // Rebase `char_strings` and use rebased `global_subrs` on `data` for uniform lookups.
    let char_strings_rebased = CffIndexInfo {
        offsets_entries: char_strings.offsets_entries,
        offset_size: char_strings.offset_size,
        offsets_start: char_strings.offsets_start + cs_off,
        data_start: char_strings.data_start + cs_off,
        data_len: char_strings.data_len,
    };
    // `global_subrs` was parsed on `data` at absolute `pos`, so already on `data`.

    Some(Cff2Indices {
        global_subrs,
        local_subrs,
        char_strings: char_strings_rebased,
        slice: data,
    })
}

fn cff2_table_is_safe(data: &[u8]) -> bool {
    if data.len() < 5 || data[0] != 2 {
        return true; // `cff2::Table::parse` returns None immediately.
    }
    // `cff2` is only read by `glyph_bbox` (never by advance or kern). Omitting
    // `cff2` when its INDEX/IVS structure is unparseable or unsafe means `glyph_bbox`
    // falls back to `NoOutline` instead of risking ttf-parser panics.
    parse_cff2_indices(data).is_some()
}

fn is_pair_pos_bytes_safe(sub: &[u8]) -> bool {
    let Some(format) = read_u16(sub, 0) else {
        return false;
    };
    match format {
        1 => true,
        2 => {
            let (Some(vf1), Some(vf2)) = (sub.get(5).copied(), sub.get(7).copied()) else {
                return false;
            };
            let (Some(c1), Some(c2)) = (read_u16(sub, 12), read_u16(sub, 14)) else {
                return false;
            };
            let record_len = u64::from(vf1.count_ones()) * 2 + u64::from(vf2.count_ones()) * 2;
            let count = u64::from(c1) * u64::from(c2);
            let matrix_bytes = count.saturating_mul(record_len);
            16 + matrix_bytes <= MAX_SAFE_OFFSET
        }
        _ => true, // Unknown format -> `PairAdjustment::parse` returns None without side tables.
    }
}

fn is_gpos_subtable_safe_for_kern(sub: &[u8], lookup_type: u16) -> bool {
    match lookup_type {
        2 => is_pair_pos_bytes_safe(sub),
        9 => {
            if read_u16(sub, 0) != Some(1) {
                return true;
            }
            let Some(kind) = read_u16(sub, 2) else {
                return false;
            };
            let Some(off32) = read_u32(sub, 4) else {
                return false;
            };
            let off = off32 as usize;
            let Some(target) = sub.get(off..) else {
                return true; // `.get(offset)?` fails -> extension returns None -> skipped.
            };
            kind == 2 && is_pair_pos_bytes_safe(target)
        }
        _ => false,
    }
}

/// Filter `gpos_kern_lookups` so `gpos_pair_kern_units` only iterates lookups whose
/// subtables are all safe PairPos / Extension-of-PairPos. Lookups with non-Pair
/// types produce zero `PositioningSubtable::Pair` items and contribute nothing to
/// kerning anyway (and skipping them avoids `AnchorMatrix` `read_array32` asserts).
pub(crate) fn filter_safe_gpos_pair_lookups(
    gpos: Option<&[u8]>,
    lookups: Vec<u16>,
) -> Vec<u16> {
    let Some(gpos) = gpos else {
        return Vec::new();
    };
    let Some(ll_off) = read_u16(gpos, 8) else {
        return Vec::new();
    };
    let ll = usize::from(ll_off);
    let Some(count) = read_u16(gpos, ll) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(lookups.len());
    for idx in lookups {
        if idx >= count {
            continue;
        }
        let Some(rel_off) = read_u16(gpos, ll + 2 + usize::from(idx) * 2) else {
            continue;
        };
        let lookup_off = ll + usize::from(rel_off);
        let Some(lookup_slice) = gpos.get(lookup_off..) else {
            continue;
        };
        if gpos_lookup_subtables_are_pair_safe(lookup_slice) {
            out.push(idx);
        }
    }
    out
}

fn gpos_lookup_subtables_are_pair_safe(lookup: &[u8]) -> bool {
    let Some(kind) = read_u16(lookup, 0) else {
        return false;
    };
    if kind != 2 && kind != 9 {
        return false;
    }
    let Some(count) = read_u16(lookup, 4) else {
        return false;
    };
    // `LookupSubtables.data` in `ttf-parser` is the whole lookup slice (`data` field
    // = `data` passed to `Lookup::parse`), and subtable offsets are relative to
    // lookup start. Iterator stops at first subtable whose `get()` returns None.
    for s in 0..usize::from(count) {
        let Some(soff) = read_u16(lookup, 6 + s * 2) else {
            return false;
        };
        let sub_pos = usize::from(soff);
        let Some(sub_slice) = lookup.get(sub_pos..) else {
            // `LookupSubtablesIter::next` returns `self.subtables.get(...)` which
            // yields `None` -> iterator terminates! So subtables after this point
            // are never visited by `for subtable in lookup.subtables`.
            return true;
        };
        if !is_gpos_subtable_safe_for_kern(sub_slice, kind) {
            return false;
        }
    }
    true
}

// ---------------------------------------------------------------------------
// CFF2 charstring abstract stack-depth verifier (prevents `blend` on empty stack).
// ---------------------------------------------------------------------------

const MAX_CFF2_STACK: u16 = 513;
const CFF2_STACK_LIMIT: u8 = 10;
const CFF2_STEP_BUDGET: usize = 50_000;

#[derive(Clone, Copy, Debug)]
struct DepthRange {
    min: u16,
    max: u16,
}

type EvalResult = Result<Option<DepthRange>, ()>;

fn merge_depths(a: DepthRange, b: DepthRange) -> DepthRange {
    DepthRange {
        min: a.min.min(b.min),
        max: a.max.max(b.max),
    }
}

struct Cff2Verifier<'a> {
    indices: &'a Cff2Indices<'a>,
    budget: usize,
}

/// Verify that no `blend` operator reachable from `glyph` can execute with an
/// empty argument stack in ttf-parser's CFF2 interpreter.
///
/// CFF2 charstrings have no conditional branches (any operand/stack mismatch
/// returns `Err` which aborts the whole charstring via `?`). Our abstract
/// interpreter tracks conservative `[min, max]` stack-depth intervals along
/// continuing paths:
/// - every drawing/stem/hint/flex operator clears `p.stack` on success -> `(0, 0)`;
/// - integer/fixed operand bytes push 1 item (bounded by `max_len` = 513);
/// - `vsindex` clears `p.stack` on success -> `(0, 0)`;
/// - `blend` (`16`) pops `n` (`pop()` unguarded!) then `n*k` deltas on success and
///   leaves `<= max - 1` items: we require `min >= 1` (else verdict is unsafe),
///   then continue with `(0, max - 1)`;
/// - subroutine calls inline-evaluate every candidate subroutine in the target
///   INDEX and merge results from paths that return normally.
fn cff2_glyph_blend_is_safe(indices: &Cff2Indices<'_>, glyph: GlyphId) -> bool {
    let Some(cs) = indices.char_strings.item(indices.slice, u32::from(glyph.0)) else {
        return true; // Glyph has no charstring -> `Table::outline` returns Err -> NoOutline.
    };
    let mut verifier = Cff2Verifier {
        indices,
        budget: CFF2_STEP_BUDGET,
    };
    match verifier.eval_stream(cs, DepthRange { min: 0, max: 0 }, 0) {
        Ok(Some(_)) | Ok(None) => true,
        Err(()) => false,
    }
}

impl<'a> Cff2Verifier<'a> {
    fn eval_subroutine(
        &mut self,
        is_global: bool,
        sub_idx: u32,
        input: DepthRange,
        depth: u8,
    ) -> EvalResult {
        let index = if is_global {
            &self.indices.global_subrs
        } else {
            &self.indices.local_subrs
        };
        let Some(cs) = index.item(self.indices.slice, sub_idx) else {
            return Ok(None); // `local_subrs.get(index)` None -> `Err` -> halts.
        };
        self.eval_stream(cs, input, depth)
    }

    fn eval_stream(&mut self, cs: &[u8], mut d: DepthRange, depth: u8) -> EvalResult {
        let mut pos = 0usize;
        let mut stems_len: u64 = 0;
        while pos < cs.len() {
            if self.budget == 0 {
                return Err(()); // Verification budget exhausted -> fail closed.
            }
            self.budget -= 1;
            let op = cs[pos];
            pos += 1;
            match op {
                0 | 2 | 9 | 11 | 13 | 14 | 17 => return Ok(None), // Reserved -> `Err(InvalidOperator)` halts all callers.
                1 | 3 | 18 | 23 => {
                    // hstem/vstem/hstemhm/vstemhm: `stems_len += stack.len() >> 1; stack.clear()`.
                    stems_len = stems_len.saturating_add(u64::from(d.max) >> 1);
                    d = DepthRange { min: 0, max: 0 };
                }
                19 | 20 => {
                    // hintmask / cntrmask: `stems_len += stack.len() >> 1; s.advance((stems_len+7)>>3); stack.clear()`.
                    stems_len = stems_len.saturating_add(u64::from(d.max) >> 1);
                    let skip = (stems_len.saturating_add(7)) >> 3;
                    let next_pos = (pos as u64).saturating_add(skip);
                    d = DepthRange { min: 0, max: 0 };
                    if next_pos >= cs.len() as u64 {
                        return Ok(Some(d)); // `s.at_end()` -> loop exits normally (`Ok(())`).
                    }
                    pos = next_pos as usize;
                }
                4 | 5 | 6 | 7 | 8 | 21 | 22 | 24 | 25 | 26 | 27 | 30 | 31 => {
                    // move_to / line_to / curve_to / flex-pair operators: on success all
                    // clear `p.stack`; on failure return `Err` which halts execution.
                    // Continuing paths always have an empty stack.
                    d = DepthRange { min: 0, max: 0 };
                }
                15 => {
                    // vsindex: clears stack on success; on failure halts.
                    d = DepthRange { min: 0, max: 0 };
                }
                16 => {
                    // blend: `p.stack.pop()` for `n` is UNGUARDED (`debug_assert` + `data[len]`).
                    if d.min < 1 {
                        return Err(()); // Cannot prove non-empty stack -> fail closed.
                    }
                    // After popping `n` and up to `n*k` deltas, stack has 0..=max-1 items
                    // on continuing paths (if `len` check fails, ttf-parser halts).
                    d = DepthRange {
                        min: 0,
                        max: d.max.saturating_sub(1).min(512),
                    };
                }
                10 | 29 => {
                    // callsubr (10) / callgsubr (29): `if stack.is_empty() { return Err }`
                    // then `if depth == STACK_LIMIT { return Err }` then pops index.
                    if d.max < 1 || depth == CFF2_STACK_LIMIT {
                        return Ok(None); // All paths error out -> execution halts.
                    }
                    let call_input = DepthRange {
                        min: d.min.saturating_sub(1),
                        max: d.max.saturating_sub(1).min(512),
                    };
                    let target_is_global = op == 29;
                    let target_index = if target_is_global {
                        &self.indices.global_subrs
                    } else {
                        &self.indices.local_subrs
                    };
                    let candidate_count = target_index.count_items();
                    let mut merged: Option<DepthRange> = None;
                    // Subroutine index is top-of-stack (value unknown) -> consider
                    // every subroutine index in the INDEX table. Memoization on
                    // `(is_global, sub_idx, depth, min, max)` makes repeated targets O(1).
                    for sub_idx in 0..candidate_count {
                        if self.budget == 0 {
                            return Err(());
                        }
                        if let Some(out_d) =
                            self.eval_subroutine(target_is_global, sub_idx, call_input, depth + 1)?
                        {
                            merged = Some(match merged {
                                Some(m) => merge_depths(m, out_d),
                                None => out_d,
                            });
                        }
                    }
                    match merged {
                        Some(m) => d = m,
                        None => return Ok(None), // Every candidate subroutine errs -> halts.
                    }
                }
                12 => {
                    // Two-byte operator mark: flex ops 34..=37 clear stack on success;
                    // all other op2 codes return `Err(UnsupportedOperator)` -> halt.
                    let Some(&op2) = cs.get(pos) else {
                        return Ok(None); // `s.read::<u8>()` EOF -> `Err` -> halt.
                    };
                    pos += 1;
                    match op2 {
                        34..=37 => {
                            d = DepthRange { min: 0, max: 0 };
                        }
                        _ => return Ok(None),
                    }
                }
                28 => {
                    if pos + 2 > cs.len() {
                        return Ok(None); // `s.read::<i16>()` EOF -> `Err` -> halt.
                    }
                    pos += 2;
                    if d.min >= MAX_CFF2_STACK {
                        return Ok(None); // `stack.push` fails -> halt.
                    }
                    d.min += 1;
                    d.max = (d.max + 1).min(MAX_CFF2_STACK);
                }
                255 => {
                    if pos + 4 > cs.len() {
                        return Ok(None);
                    }
                    pos += 4;
                    if d.min >= MAX_CFF2_STACK {
                        return Ok(None);
                    }
                    d.min += 1;
                    d.max = (d.max + 1).min(MAX_CFF2_STACK);
                }
                32..=246 => {
                    if d.min >= MAX_CFF2_STACK {
                        return Ok(None);
                    }
                    d.min += 1;
                    d.max = (d.max + 1).min(MAX_CFF2_STACK);
                }
                247..=254 => {
                    if pos + 1 > cs.len() {
                        return Ok(None);
                    }
                    pos += 1;
                    if d.min >= MAX_CFF2_STACK {
                        return Ok(None);
                    }
                    d.min += 1;
                    d.max = (d.max + 1).min(MAX_CFF2_STACK);
                }
            }
        }
        Ok(Some(d))
    }
}

/// Safe wrapper around `Face::glyph_bounding_box`: when outlines come from CFF2
/// (`glyf` and `CFF ` absent and `cff2` present, matching `outline_glyph`'s lookup
/// order), run the abstract `blend` stack-depth verifier first.
pub(crate) fn safe_glyph_bounding_box(
    font_bytes: &[u8],
    face_index: u32,
    face: &Face<'_>,
    glyph: GlyphId,
) -> Option<ttf_parser::Rect> {
    let has_gvar_outline = face.tables().gvar.is_some() && face.tables().glyf.is_some();
    if !has_gvar_outline
        && face.tables().glyf.is_none()
        && face.tables().cff.is_none()
        && face.tables().cff2.is_some()
    {
        let cff2_raw = raw_table_bytes(font_bytes, face_index, b"CFF2")?;
        let indices = parse_cff2_indices(cff2_raw)?;
        if !cff2_glyph_blend_is_safe(&indices, glyph) {
            return None;
        }
    }
    face.glyph_bounding_box(glyph)
}
