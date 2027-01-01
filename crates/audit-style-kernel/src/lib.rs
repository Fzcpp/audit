//! audit-style-kernel — prototype Rust style kernel (ADR-030 / M8 survey;
//! slice 1 + slice 2 value families)
//!
//! Standalone crate (can later fold into `audit-layout-kernel`). Implements:
//!   - native APR1 v1 decode (`apr1`),
//!   - bucket-indexed selector matching + media evaluation (`selector`),
//!   - selector-string parsing for both runtime dialects (`selector_parse`,
//!     VNODE-1a M392; ABI exports behind the default-off `selector-parse`
//!     feature),
//!   - VNODE-1b selector query kernel (`selector_query`, M432: CSP1 query
//!     program decode + VQ1 snapshot decode + DOM selector matcher; ABI
//!     exports behind the default-off `selector-query` feature),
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
pub mod content;
pub mod contract;
#[cfg(feature = "computed-extras")]
pub mod computed_extras;
pub mod core_embed;
pub mod emit;
pub mod grid;
pub mod rev1;
pub mod selector;
pub mod selector_parse;
#[cfg(feature = "selector-query")]
pub mod selector_query;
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
    /// Non-canonical UST1 v1 side-table stream stored as little-endian `u32`
    /// words so the backing allocation is 4-byte aligned for the `STYLE_UST1`
    /// handoff segment (`air_style_side_bytes_ptr/len` still expose
    /// `words.len() * 4` bytes with the identical byte sequence).
    pub side_bytes: Vec<u32>,
    /// Monotonic output generation, incremented on every successful
    /// [`KernelSession::resolve`] (checked add; wrapping fails closed with
    /// [`STATUS_OUTPUT_GENERATION_OVERFLOW`]). Published handoff segments
    /// carry this value as `SegmentDesc::owner_generation`.
    pub output_generation: u32,
    /// Published handoff segment ids for `[STYLE_ROWS, STYLE_UST1]` (`0` when
    /// none); only present with the default-off `abi-v3` feature.
    #[cfg(feature = "abi-v3")]
    pub segment_ids: [u32; 2],
    /// Encoded `SCT1` v1 content table (per-node `ContentInfo` rows); only
    /// present with the default-off `content-info` feature (M252).
    #[cfg(feature = "content-info")]
    pub content_bytes: Vec<u8>,
    /// Session-owned encoded SCX1 v1 table (`computed-extras` feature);
    /// empty before the first successful `resolve`. Never shared across
    /// sessions on the same wasm instance.
    #[cfg(feature = "computed-extras")]
    pub extras_bytes: Vec<u8>,
    /// Session-owned encoded SCR1 v1 custom-properties table
    /// (`computed-extras` feature); empty before the first successful
    /// `resolve`. After a successful `resolve` with `E == 0` this holds the
    /// valid 20-byte SCR1 header (`count = 0`, `len = 20`, `ptr != 0`).
    #[cfg(feature = "computed-extras")]
    pub custom_props_bytes: Vec<u8>,
    /// Total SCR1 entry count `E` from the last successful `resolve`
    /// (`0` before `resolve`).
    #[cfg(feature = "computed-extras")]
    pub custom_props_count: u32,
    /// Session-owned encoded SGP1 v1 SVG-paint per-node word stream
    /// (`svg-paint` feature, M486); empty before the first successful
    /// `resolve`. Never shared across sessions on the same wasm instance.
    #[cfg(feature = "svg-paint")]
    pub svg_paint_bytes: Vec<u8>,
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
/// M245 (`abi-v3`): `air_style_publish_segments` called before a successful
/// `resolve` produced an output.
pub const STATUS_OUTPUT_NOT_RESOLVED: u32 = 22;
/// M245: `resolve` failed closed because `output_generation` would wrap
/// `u32` (`checked_add`); previous output and generation stay untouched.
pub const STATUS_OUTPUT_GENERATION_OVERFLOW: u32 = 23;
pub const STATUS_SIDE_ENCODE_FAILED: u32 = 30;
/// M245 (`abi-v3`): base for handoff errors `31 + SegmentError::code()`
/// (`31..=41`; see `audit_arena::handoff::SegmentError`).
pub const STATUS_HANDOFF_ERROR_BASE: u32 = 31;
pub const TREE_ERROR_BASE: u32 = 100;

/// Split a little-endian byte stream into 4-byte-aligned `u32` words; returns
/// `None` fail-closed when the length is not a multiple of 4.
fn words_from_le_bytes(bytes: &[u8]) -> Option<Vec<u32>> {
    if bytes.len() % 4 != 0 {
        return None;
    }
    let mut words = Vec::with_capacity(bytes.len() / 4);
    for chunk in bytes.chunks_exact(4) {
        words.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
    }
    Some(words)
}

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
        let side_words = match words_from_le_bytes(&side_bytes) {
            Some(words) => words,
            None => return STATUS_SIDE_ENCODE_FAILED,
        };
        let next_generation = match self.output_generation.checked_add(1) {
            Some(next) => next,
            None => return STATUS_OUTPUT_GENERATION_OVERFLOW,
        };
        #[cfg(feature = "content-info")]
        let content_bytes = match crate::content::encode_content_table(&out.content_rows) {
            Ok(bytes) => bytes,
            Err(_) => return STATUS_SIDE_ENCODE_FAILED,
        };
        #[cfg(feature = "computed-extras")]
        let (extras_bytes, custom_props_bytes, custom_props_count) = {
            let extras = crate::computed_extras::encode_scx1_table(&out.computed_extra_rows);
            let custom = crate::computed_extras::encode_scr1_table(&out.custom_prop_rows);
            match (extras, custom) {
                (Ok(extras_bytes), Ok((custom_props_bytes, custom_props_count))) => {
                    (extras_bytes, custom_props_bytes, custom_props_count)
                }
                _ => return STATUS_SIDE_ENCODE_FAILED,
            }
        };
        #[cfg(feature = "svg-paint")]
        let svg_paint_bytes = {
            let (rows, strings) = crate::svg_paint::build_svg_paint_rows(table, tree, &out.errors);
            match crate::svg_paint::encode_sgp1_table(&rows, &strings) {
                Ok(bytes) => bytes,
                Err(_) => return STATUS_SIDE_ENCODE_FAILED,
            }
        };
        self.side_bytes = side_words;
        self.output = Some(out);
        self.output_generation = next_generation;
        #[cfg(feature = "content-info")]
        {
            self.content_bytes = content_bytes;
        }
        #[cfg(feature = "computed-extras")]
        {
            self.extras_bytes = extras_bytes;
            self.custom_props_bytes = custom_props_bytes;
            self.custom_props_count = custom_props_count;
        }
        #[cfg(feature = "svg-paint")]
        {
            self.svg_paint_bytes = svg_paint_bytes;
        }
        STATUS_OK
    }

    /// Encoded `SCT1` v1 content table (M252, `content-info` feature); empty
    /// before a successful `resolve`.
    #[cfg(feature = "content-info")]
    pub fn content_bytes(&self) -> &[u8] {
        &self.content_bytes
    }

    /// Session-owned `SCX1` byte slice (`computed-extras` feature).
    #[cfg(feature = "computed-extras")]
    pub fn extras_bytes(&self) -> &[u8] {
        &self.extras_bytes
    }

    /// Session-owned `SCR1` byte slice (`computed-extras` feature).
    #[cfg(feature = "computed-extras")]
    pub fn custom_props_bytes(&self) -> &[u8] {
        &self.custom_props_bytes
    }

    /// Session-owned `SGP1` byte slice (`svg-paint` feature, M486); empty
    /// before a successful `resolve`.
    #[cfg(feature = "svg-paint")]
    pub fn svg_paint_bytes(&self) -> &[u8] {
        &self.svg_paint_bytes
    }

    /// Copy of the UST1 side-table stream as bytes (little-endian words);
    /// identical to the `air_style_side_bytes_ptr/len` payload.
    pub fn side_bytes_le(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.side_bytes.len() * 4);
        for word in &self.side_bytes {
            out.extend_from_slice(&word.to_le_bytes());
        }
        out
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

// M489 PARSE-1d: bounded CSS value parse ABI over `values` behind the
// default-off `values-parse` feature (appended at end-of-file so the
// default-profile source line layout stays byte-stable).
#[cfg(feature = "values-parse")]
pub mod values_parse;

// M501 PARSE-1c: bounded inline CSSOM parse + shorthand expansion ABI over
// `style.mjs` / `style-grammar.mjs` semantics behind the default-off
// `inline-parse` feature (appended at end-of-file so the default-profile
// source line layout stays byte-stable).
#[cfg(feature = "inline-parse")]
pub mod inline;
#[cfg(feature = "inline-parse")]
pub mod inline_grammar;

// M514: CSS `clip-path` <geometry-box> reference-box side channel behind the
// default-off `clip-geometry-box` feature (appended at end-of-file so the
// default-profile source line layout stays byte-stable).
#[cfg(feature = "clip-geometry-box")]
pub mod clip_geometry_box;

// M486 SGP1: SVG paint per-node word-stream carrier behind the default-off
// `svg-paint` feature (appended at end-of-file so the default-profile source
// line layout stays byte-stable).
#[cfg(feature = "svg-paint")]
pub mod svg_paint;

// M537: extended values parse ABI over `values` (shadow list, font-style,
// gradient, object/background position, background-size, clip-path,
// animation/transition shorthand) behind the default-off `values-parse-ext`
// feature (appended at end-of-file so the default-profile source line layout
// stays byte-stable).
#[cfg(feature = "values-parse-ext")]
pub mod values_ext;

// M537: inline serialization slice over `inline::serialize_entries` behind the
// default-off `inline-parse-ext` feature (appended at end-of-file so the
// default-profile source line layout stays byte-stable).
#[cfg(feature = "inline-parse-ext")]
pub mod inline_ext;

// M142 VALABI: share the anim kernel's easing engine source via `#[path]`
// (easing.rs is self-contained: no crate:: references) so the style kernel can
// evaluate timing functions without a Cargo dependency cycle.
#[path = "../../audit-anim-kernel/src/easing.rs"]
pub mod easing;
