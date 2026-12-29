//! audit-style-kernel — prototype Rust style kernel (ADR-030 / M8 survey;
//! slice 1 + slice 2 value families)
//!
//! Standalone crate (can later fold into `audit-layout-kernel`). Implements:
//!   - native APR1 v1 decode (`apr1`),
//!   - bucket-indexed selector matching + media evaluation (`selector`),
//!   - cascade / custom properties / shorthand / inheritance / legacy record
//!     computation (`cascade`),
//!   - StyleRecord v2 128-word emit + typed side tables (`emit`,
//!     `side_tables`), emitted as a non-canonical UST1 v1 stream (`ust1`),
//!   - a prototype wasm ABI (`abi`, namespace `air_style_*`, 0 imports),
//!   - a safe embedding surface (`core_embed`) for rlib linkage into
//!     `crates/audit-core` (init/force-link plus session handle helpers).
//!
//! Not wired to the runtime. The supported corpus subset and out-of-slice
//! features are documented in `crates/audit-style-kernel/README.md`.

pub mod abi;
pub mod apr1;
pub mod cascade;
pub mod contract;
pub mod core_embed;
pub mod emit;
pub mod grid;
pub mod rev1;
pub mod selector;
pub mod side_tables;
pub mod tree;
pub mod ust1;
pub mod values;

use apr1::{decode_apr1, Apr1Error};
use cascade::{resolve_all, ResolveOutput};
use side_tables::SideTables;
use tree::{decode_tree, Tree};

/// High-level session used by Rust tests and the wasm ABI.
#[derive(Default)]
pub struct KernelSession {
    pub rules: Option<apr1::RuleTable>,
    pub tree: Option<Tree>,
    pub output: Option<ResolveOutput>,
    pub side_bytes: Vec<u8>,
}

/// Value returned by `air_style_abi_version()` and `core_embed::abi_version()`.
pub const ABI_VERSION: u32 = 1;

pub const STATUS_OK: u32 = 0;
pub const STATUS_BAD_HANDLE: u32 = 10;
pub const STATUS_OUT_OF_BOUNDS: u32 = 11;
/// M212 zero-copy input: `ptr` lies inside the shared `audit-arena` Style
/// slot window but violates the 4-byte input alignment
/// (`audit_arena::ArenaError::Misaligned`). Pointers outside the window
/// (null, out-of-slot, stale after relocation, oversized/truncated spans)
/// keep reporting [`STATUS_OUT_OF_BOUNDS`].
pub const STATUS_INPUT_MISALIGNED: u32 = 12;
pub const STATUS_RULES_NOT_SET: u32 = 20;
pub const STATUS_TREE_NOT_SET: u32 = 21;
pub const STATUS_SIDE_ENCODE_FAILED: u32 = 30;
pub const TREE_ERROR_BASE: u32 = 100;

impl KernelSession {
    pub fn register_rules(&mut self, bytes: &[u8]) -> Result<(), Apr1Error> {
        let table = decode_apr1(bytes)?;
        self.rules = Some(table);
        Ok(())
    }

    pub fn set_tree(&mut self, bytes: &[u8]) -> Result<(), u32> {
        let tree = decode_tree(bytes)?;
        self.tree = Some(tree);
        Ok(())
    }

    pub fn resolve(&mut self) -> u32 {
        let table = match &self.rules {
            Some(t) => t,
            None => return STATUS_RULES_NOT_SET,
        };
        let tree = match &self.tree {
            Some(t) => t,
            None => return STATUS_TREE_NOT_SET,
        };
        let out = resolve_all(table, tree);
        let side_bytes = match ust1::encode_side_tables_ust1(&out.side_tables) {
            Ok(bytes) => bytes,
            Err(_) => return STATUS_SIDE_ENCODE_FAILED,
        };
        self.side_bytes = side_bytes;
        self.output = Some(out);
        STATUS_OK
    }

    pub fn records(&self) -> &[[u32; 128]] {
        match &self.output {
            Some(out) => &out.records,
            None => &[],
        }
    }

    pub fn errors(&self) -> &[u32] {
        match &self.output {
            Some(out) => &out.errors,
            None => &[],
        }
    }

    pub fn side_tables(&self) -> Option<&SideTables> {
        self.output.as_ref().map(|o| &o.side_tables)
    }
}
