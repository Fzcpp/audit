//! FNV-1a-32 checksum over the UST1 stream with the checksum word zeroed.

use crate::constants::UST1_HEADER_WORDS;
use crate::error::Ust1Error;

pub const FNV1A32_OFFSET_BASIS: u32 = 0x811c_9dc5;
pub const FNV1A32_PRIME: u32 = 0x0100_0193;

/// Byte offset range of header word 14 (`checksum32`) inside the stream.
const CHECKSUM_WORD: usize = 14;
const CHECKSUM_BYTE_RANGE: core::ops::Range<usize> = CHECKSUM_WORD * 4..CHECKSUM_WORD * 4 + 4;

pub fn fnv1a32(bytes: &[u8]) -> u32 {
    let mut hash = FNV1A32_OFFSET_BASIS;
    for &byte in bytes {
        hash ^= byte as u32;
        hash = hash.wrapping_mul(FNV1A32_PRIME);
    }
    hash
}

/// Compute the UST1 checksum over a complete stream, treating header word 14
/// (bytes 56..60) as zero. Inputs shorter than the 16-word header are rejected
/// with [`Ust1Error::TruncatedHeader`] so the zeroed checksum word is always
/// part of the hashed range.
pub fn compute_checksum(bytes: &[u8]) -> Result<u32, Ust1Error> {
    let header_bytes = UST1_HEADER_WORDS * 4;
    if bytes.len() < header_bytes {
        return Err(Ust1Error::TruncatedHeader);
    }
    let mut hash = FNV1A32_OFFSET_BASIS;
    let zero = [0u8; 4];
    for (index, &byte) in bytes.iter().enumerate() {
        let b = if CHECKSUM_BYTE_RANGE.contains(&index) {
            zero[index - CHECKSUM_BYTE_RANGE.start]
        } else {
            byte
        };
        hash ^= b as u32;
        hash = hash.wrapping_mul(FNV1A32_PRIME);
    }
    Ok(hash)
}

/// Write the computed checksum into header word 14 of `bytes`.
pub fn update_checksum(bytes: &mut [u8]) -> Result<u32, Ust1Error> {
    let checksum = compute_checksum(bytes)?;
    bytes[CHECKSUM_BYTE_RANGE].copy_from_slice(&checksum.to_le_bytes());
    Ok(checksum)
}
