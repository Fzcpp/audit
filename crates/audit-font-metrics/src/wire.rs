use crate::error::FontMetricsError;
use crate::model::{
    CodePointRange, FAF1_INTERVAL_BYTES, FAF1_MAX_CODE_POINT, FAF1_SURROGATE_END,
    FAF1_SURROGATE_START,
};

pub(crate) fn fnv1a32_bytes(bytes: &[u8]) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for &byte in bytes {
        hash ^= u32::from(byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

pub(crate) fn fnv1a32_with_zeroed_range(bytes: &[u8], zero_start: usize, zero_len: usize) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    let zero_end = zero_start.saturating_add(zero_len);
    for (index, &byte) in bytes.iter().enumerate() {
        let value = if index >= zero_start && index < zero_end {
            0
        } else {
            byte
        };
        hash ^= u32::from(value);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

pub(crate) fn read_u32(bytes: &[u8], offset: usize) -> Result<u32, FontMetricsError> {
    let end = offset
        .checked_add(4)
        .ok_or(FontMetricsError::OutOfBounds { offset, width: 4 })?;
    let slice = bytes
        .get(offset..end)
        .ok_or(FontMetricsError::OutOfBounds { offset, width: 4 })?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

pub(crate) fn read_f32_bits(bytes: &[u8], offset: usize) -> Result<f32, FontMetricsError> {
    read_u32(bytes, offset).map(f32::from_bits)
}

pub(crate) fn put_u32(buf: &mut [u8], offset: usize, value: u32) {
    buf[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
}

pub(crate) fn put_f32(buf: &mut [u8], offset: usize, value: f32) {
    put_u32(buf, offset, value.to_bits());
}

pub(crate) fn is_surrogate(value: u32) -> bool {
    (FAF1_SURROGATE_START..=FAF1_SURROGATE_END).contains(&value)
}

/// Strict sorted/non-overlapping interval decode shared by v1 and v2.
/// Caller must already have validated that `[start_offset, start_offset + count * 8)`
/// lies inside `bytes`. When `reject_adjacent` is set (v2 canonical form), two
/// intervals with `start == previous_end + 1` are rejected because a canonical
/// encoder merges them.
pub(crate) fn read_intervals(
    bytes: &[u8],
    section: &'static str,
    start_offset: usize,
    count: u32,
    reject_adjacent: bool,
) -> Result<Vec<CodePointRange>, FontMetricsError> {
    let required = u64::from(count)
        .checked_mul(FAF1_INTERVAL_BYTES as u64)
        .ok_or(FontMetricsError::SectionOutOfBounds {
            section,
            offset: u32::try_from(start_offset).unwrap_or(u32::MAX),
            length: 0,
            limit: bytes.len(),
        })?;
    let end = (start_offset as u64).checked_add(required).ok_or(
        FontMetricsError::SectionOutOfBounds {
            section,
            offset: u32::try_from(start_offset).unwrap_or(u32::MAX),
            length: required,
            limit: bytes.len(),
        },
    )?;
    if end > bytes.len() as u64 {
        return Err(FontMetricsError::SectionOutOfBounds {
            section,
            offset: u32::try_from(start_offset).unwrap_or(u32::MAX),
            length: required,
            limit: bytes.len(),
        });
    }
    let mut intervals = Vec::with_capacity(count as usize);
    let mut prev_end: Option<u32> = None;
    for index in 0..count as usize {
        let offset = start_offset + index * FAF1_INTERVAL_BYTES;
        let start = read_u32(bytes, offset)?;
        let end = read_u32(bytes, offset + 4)?;
        if start > FAF1_MAX_CODE_POINT || end > FAF1_MAX_CODE_POINT {
            return Err(FontMetricsError::IntervalOutOfRange {
                section,
                index,
                start,
                end,
            });
        }
        if end < start {
            return Err(FontMetricsError::IntervalInverted {
                section,
                index,
                start,
                end,
            });
        }
        if let Some(previous_end) = prev_end {
            if start <= previous_end {
                return Err(FontMetricsError::IntervalNotSorted {
                    section,
                    index,
                    start,
                    previous_end,
                });
            }
            if reject_adjacent && start == previous_end + 1 {
                return Err(FontMetricsError::IntervalAdjacent {
                    section,
                    index,
                    start,
                    previous_end,
                });
            }
        }
        if start <= FAF1_SURROGATE_END && end >= FAF1_SURROGATE_START {
            return Err(FontMetricsError::IntervalIntersectsSurrogate {
                section,
                index,
                start,
                end,
            });
        }
        intervals.push(CodePointRange { start, end });
        prev_end = Some(end);
    }
    Ok(intervals)
}
