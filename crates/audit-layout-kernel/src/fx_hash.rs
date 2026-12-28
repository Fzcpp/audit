use std::collections::{HashMap, HashSet};

/// M285: cheap Fx-style hasher (multiply-rotate) replacing SipHash for the
/// kernel's internal maps. This drops the SipHash13 code that the FULL first
/// call used to pay Liftoff for, shrinking touched codesize.
///
/// Keys are host-generated (node/style ids, slot indices, style field
/// names, template digests), not attacker-controlled, so a weak
/// non-cryptographic hasher is sufficient. `Eq` resolves any collisions,
/// so correctness never depends on hash quality.
///
/// Trailing-NUL tradeoff: `write` zero-pads the <8-byte remainder into a
/// zeroed `[u8; 8]` word and mixes no length. Since `str` hashing is
/// `write(bytes)` then `write_u8(0xff)`, `""` hashes like `"\0"` and
/// `"a"` like `"a\0"` ... `"a\0\0\0\0\0\0\0"`. These extra collisions only
/// cost a few `Eq` comparisons; string keys here are host-generated
/// (area/style names), so this is acceptable. If future string keys ever
/// matter, mix `rem.len()` / total length into the remainder word.
#[derive(Default)]
pub struct FxHasher {
    hash: u64,
}

const FX_SEED: u64 = 0x51_7c_c1_b7_27_22_0a_95;

impl FxHasher {
    #[inline]
    fn add(&mut self, word: u64) {
        self.hash = (self.hash.rotate_left(5) ^ word).wrapping_mul(FX_SEED);
    }
}

impl std::hash::Hasher for FxHasher {
    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        let mut chunks = bytes.chunks_exact(8);
        for c in &mut chunks {
            self.add(u64::from_le_bytes(c.try_into().unwrap()));
        }
        let rem = chunks.remainder();
        if !rem.is_empty() {
            let mut buf = [0u8; 8];
            buf[..rem.len()].copy_from_slice(rem);
            self.add(u64::from_le_bytes(buf));
        }
    }

    #[inline]
    fn write_u8(&mut self, n: u8) { self.add(n as u64); }
    #[inline]
    fn write_u16(&mut self, n: u16) { self.add(n as u64); }
    #[inline]
    fn write_u32(&mut self, n: u32) { self.add(n as u64); }
    #[inline]
    fn write_u64(&mut self, n: u64) { self.add(n); }
    #[inline]
    fn write_usize(&mut self, n: usize) { self.add(n as u64); }
    #[inline]
    fn write_i32(&mut self, n: i32) { self.add(n as u64); }
    #[inline]
    fn write_i64(&mut self, n: i64) { self.add(n as u64); }
    #[inline]
    fn write_isize(&mut self, n: isize) { self.add(n as u64); }

    #[inline]
    fn finish(&self) -> u64 {
        self.hash
    }
}

pub type FxBuildHasher = std::hash::BuildHasherDefault<FxHasher>;
pub type FxHashMap<K, V> = HashMap<K, V, FxBuildHasher>;
pub type FxHashSet<T> = HashSet<T, FxBuildHasher>;
