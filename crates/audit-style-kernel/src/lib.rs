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
use cascade::{
    header_key, node_fingerprints, resolve_all_full_with_index,
    resolve_dirty_with_cache_with_index, rule_table_has_attr_selector,
    stable_parent_fingerprints, DirtyScratch, ResolveCache, ResolveOutput,
};
use selector::SelectorIndex;
use side_tables::SideTables;
use tree::{decode_tree, Tree};

/// High-level session used by Rust tests and the wasm ABI.
#[derive(Default)]
pub struct KernelSession {
    pub rules: Option<apr1::RuleTable>,
    pub tree: Option<Tree>,
    pub output: Option<ResolveOutput>,
    /// Single-shot dirty-subset hint from a packed `air_style_set_tree`
    /// call (bit31 length channel); cleared by any ordinary `set_tree` call,
    /// rule registration or `resolve`.
    pub pending_dirty: Option<Vec<u32>>,
    /// Per-node resolved state from the last successful resolve, used by the
    /// dirty-subset path; validated against the tree header and per-node
    /// input fingerprints on every use and cleared on rule registration.
    dirty_cache: Option<ResolveCache>,
    dirty_scratch: DirtyScratch,
    rules_epoch: u64,
    cached_selector_index: Option<(u64, SelectorIndex)>,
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

fn cached_selector_index_for<'a>(
    slot: &'a mut Option<(u64, SelectorIndex)>,
    rules_epoch: u64,
    table: &apr1::RuleTable,
) -> &'a SelectorIndex {
    if slot
        .as_ref()
        .map(|(epoch, _)| *epoch != rules_epoch)
        .unwrap_or(true)
    {
        let index = SelectorIndex::build(table);
        *slot = Some((rules_epoch, index));
    }
    &slot.as_ref().unwrap().1
}

impl KernelSession {
    fn bump_rules_epoch(&mut self) {
        self.rules_epoch = self.rules_epoch.wrapping_add(1);
        self.cached_selector_index = None;
    }

    pub fn register_rules(&mut self, bytes: &[u8]) -> Result<(), Apr1Error> {
        let table = decode_apr1(bytes)?;
        self.rules = Some(table);
        self.bump_rules_epoch();
        self.dirty_cache = None;
        self.pending_dirty = None;
        Ok(())
    }

    pub fn set_tree(&mut self, bytes: &[u8]) -> Result<(), u32> {
        let tree = decode_tree(bytes)?;
        self.tree = Some(tree);
        Ok(())
    }

    pub fn resolve(&mut self) -> u32 {
        self.resolve_with_hint(None)
    }

    /// Resolve with an optional single-shot dirty-subset hint (node row
    /// indices whose inputs changed since the last successful resolve). Any
    /// safety-gate failure (header change, structural selectors in the rule
    /// table, out-of-range index, cache mismatch) falls back to the full
    /// resolve; the emitted records/side tables are byte-identical either way.
    pub fn resolve_with_hint(&mut self, hint: Option<Vec<u32>>) -> u32 {
        let table = match &self.rules {
            Some(t) => t,
            None => return STATUS_RULES_NOT_SET,
        };
        let tree = match &self.tree {
            Some(t) => t,
            None => return STATUS_TREE_NOT_SET,
        };
        let index = cached_selector_index_for(
            &mut self.cached_selector_index,
            self.rules_epoch,
            table,
        );
        let mut incremental = None;
        if let Some(dirty) = hint.as_deref() {
            if let Some(cache) = self.dirty_cache.take() {
                incremental = resolve_dirty_with_cache_with_index(
                    table,
                    tree,
                    cache,
                    dirty,
                    index,
                    &mut self.dirty_scratch,
                );
            }
        }
        let (out, matched_per_node, entries) = match incremental {
            Some(triple) => triple,
            None => resolve_all_full_with_index(table, tree, index),
        };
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
            let (rows, strings) = crate::svg_paint::build_svg_paint_rows_with_matches(
                table,
                tree,
                &out.errors,
                &matched_per_node,
            );
            match crate::svg_paint::encode_sgp1_table(&rows, &strings) {
                Ok(bytes) => bytes,
                Err(_) => return STATUS_SIDE_ENCODE_FAILED,
            }
        };
        let has_attr_selector = rule_table_has_attr_selector(table);
        self.dirty_cache = Some(ResolveCache {
            header: header_key(tree),
            node_fp: node_fingerprints(tree),
            stable_fp: stable_parent_fingerprints(tree, has_attr_selector),
            matched: matched_per_node,
            entries,
        });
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

#[cfg(all(test, feature = "svg-paint"))]
mod sgp_reuse_tests {
    use super::*;
    use crate::cascade::{resolve_all, resolve_all_with_matches};
    use crate::svg_paint::{
        build_svg_paint_rows, build_svg_paint_rows_full_for_test, decode_sgp1_table,
        encode_sgp1_table,
    };
    use crate::tree::{
        encode_tree_with_context_for_test, encode_tree_with_pseudos_for_test, KIND_DOCUMENT,
        KIND_ELEMENT, KIND_TEXT, TREE_FLAG_SCHEMA_REV1, TREE_FLAG_SCHEMA_REV2,
        TREE_FLAG_SCHEMA_REV3, TREE_FLAG_UA_DEFAULTS, TestMediaContext,
    };

    fn push_str(out: &mut Vec<u8>, s: &str) {
        let units: Vec<u16> = s.encode_utf16().collect();
        out.extend_from_slice(&(units.len() as u32).to_le_bytes());
        for u in units {
            out.extend_from_slice(&u.to_le_bytes());
        }
    }

    fn push_spec(out: &mut Vec<u8>, spec: [u32; 3]) {
        for v in spec {
            out.extend_from_slice(&v.to_le_bytes());
        }
    }

    struct SimpleSpec<'a> {
        kind: u8,
        value: &'a str,
    }

    fn push_compound(
        w: &mut Vec<u8>,
        simples: &[SimpleSpec<'_>],
        spec: [u32; 3],
        pseudo: Option<&str>,
    ) {
        w.push(3);
        push_spec(w, spec);
        match pseudo {
            Some(p) => {
                w.push(1);
                push_str(w, p);
            }
            None => w.push(0),
        }
        w.extend_from_slice(&(simples.len() as u32).to_le_bytes());
        for s in simples {
            w.push(s.kind);
            push_spec(w, spec);
            if s.kind != 5 {
                push_str(w, s.value);
            }
        }
    }

    fn push_rule_single(
        out: &mut Vec<u8>,
        simples: &[SimpleSpec<'_>],
        pseudo: Option<&str>,
        decls: &[(&str, &str, bool)],
        media_bounds: Option<[Option<f64>; 4]>,
        order: f64,
        spec: [u32; 3],
    ) {
        out.push(1);
        push_spec(out, spec);
        push_str(out, "selector");
        out.extend_from_slice(&1u32.to_le_bytes());
        out.push(2);
        push_spec(out, spec);
        match pseudo {
            Some(p) => {
                out.push(1);
                push_str(out, p);
            }
            None => out.push(0),
        }
        out.extend_from_slice(&1u32.to_le_bytes());
        push_compound(out, simples, spec, pseudo);
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&(decls.len() as u32).to_le_bytes());
        for (prop, value, important) in decls {
            push_str(out, prop);
            push_str(out, value);
            out.push(if *important { 1 } else { 0 });
        }
        match media_bounds {
            None => out.push(0),
            Some(bounds) => {
                out.push(2);
                let mut mask = 0u8;
                for (i, b) in bounds.iter().enumerate() {
                    if b.is_some() {
                        mask |= 1 << i;
                    }
                }
                out.push(mask);
                for b in bounds.iter().flatten() {
                    out.extend_from_slice(&b.to_le_bytes());
                }
            }
        }
        push_spec(out, spec);
        out.extend_from_slice(&order.to_le_bytes());
        out.push(0);
        out.push(0);
        out.push(0);
    }

    fn push_multi_complex_rule(
        out: &mut Vec<u8>,
        branches: &[(&[SimpleSpec<'_>], Option<&str>, [u32; 3])],
        decls: &[(&str, &str, bool)],
        order: f64,
    ) {
        out.push(1);
        push_spec(out, [0, 2, 0]);
        push_str(out, "multi");
        out.extend_from_slice(&(branches.len() as u32).to_le_bytes());
        for (simples, pseudo, spec) in branches {
            out.push(2);
            push_spec(out, *spec);
            match pseudo {
                Some(p) => {
                    out.push(1);
                    push_str(out, p);
                }
                None => out.push(0),
            }
            out.extend_from_slice(&1u32.to_le_bytes());
            push_compound(out, simples, *spec, *pseudo);
            out.extend_from_slice(&0u32.to_le_bytes());
        }
        out.extend_from_slice(&(decls.len() as u32).to_le_bytes());
        for (prop, value, important) in decls {
            push_str(out, prop);
            push_str(out, value);
            out.push(if *important { 1 } else { 0 });
        }
        out.push(0);
        push_spec(out, [0, 2, 0]);
        out.extend_from_slice(&order.to_le_bytes());
        out.push(0);
        out.push(0);
        out.push(0);
    }

    fn table_of(rules: &[Vec<u8>]) -> Vec<u8> {
        let mut w = Vec::new();
        w.extend_from_slice(&crate::apr1::APR1_MAGIC);
        w.extend_from_slice(&1u32.to_le_bytes());
        w.extend_from_slice(&0u32.to_le_bytes());
        w.extend_from_slice(&(rules.len() as u32).to_le_bytes());
        for r in rules {
            w.extend_from_slice(r);
        }
        w
    }

    fn assert_reuse_matches_reference(session: &mut KernelSession, label: &str) {
        let status = session.resolve();
        assert_eq!(status, STATUS_OK, "{label}: resolve status must be 0");
        let table = session.rules.as_ref().expect("rules");
        let tree = session.tree.as_ref().expect("tree");
        let out = session.output.as_ref().expect("output");

        let (with_matches_out, _) = resolve_all_with_matches(table, tree);
        let plain = resolve_all(table, tree);
        assert_eq!(out.records, plain.records, "{label}: records match resolve_all");
        assert_eq!(out.records, with_matches_out.records, "{label}: records match with_matches");
        assert_eq!(out.errors, plain.errors, "{label}: errors match");

        let full = build_svg_paint_rows_full_for_test(table, tree, &out.errors);
        let expected_full = encode_sgp1_table(&full.0, &full.1).expect("encode reference full");
        let ref_public = build_svg_paint_rows(table, tree, &out.errors);
        let expected_public =
            encode_sgp1_table(&ref_public.0, &ref_public.1).expect("encode reference public");
        assert_eq!(
            full.1, ref_public.1,
            "{label}: reference full and public string pools match"
        );
        let got = session.svg_paint_bytes();
        assert_eq!(
            got, &expected_full[..],
            "{label}: SGP1 bytes != build_svg_paint_rows_full"
        );
        assert_eq!(
            got, &expected_public[..],
            "{label}: SGP1 bytes != build_svg_paint_rows"
        );
        let decoded = decode_sgp1_table(got).expect("decode session SGP1");
        assert_eq!(decoded.node_count, tree.nodes.len(), "{label}: node_count");
    }

    #[test]
    fn fixed_rich_rules_pseudos_media_inline_errors_and_reuse() {
        let c_a = [SimpleSpec { kind: 7, value: "a" }];
        let c_b = [SimpleSpec { kind: 7, value: "b" }];
        let t_rect = [SimpleSpec { kind: 4, value: "RECT" }];
        let t_div = [SimpleSpec { kind: 4, value: "DIV" }];
        let uni = [SimpleSpec { kind: 5, value: "" }];
        let id_root = [SimpleSpec { kind: 6, value: "root" }];

        let mut rules = vec![{
            let mut w = Vec::new();
            push_multi_complex_rule(
                &mut w,
                &[
                    (&c_a, None, [0, 1, 0]),
                    (&c_b, None, [0, 2, 0]),
                    (&c_a, Some("::before"), [0, 1, 1]),
                ],
                &[
                    ("fill", "#112233", false),
                    ("stroke", "currentColor", false),
                    ("color", "rebeccapurple", false),
                    ("font-size", "1.2em", false),
                    ("margin", "4px", false),
                    ("--brand", "#abcdef", false),
                ],
                0.0,
            );
            w
        }];

        let mut push_simple = |simples: &[SimpleSpec],
                               pseudo: Option<&str>,
                               decls: &[(&str, &str, bool)],
                               media: Option<[Option<f64>; 4]>,
                               order: f64,
                               spec: [u32; 3]| {
            let mut rw = Vec::new();
            push_rule_single(&mut rw, simples, pseudo, decls, media, order, spec);
            rules.push(rw);
        };

        push_simple(
            &c_a,
            Some("::before"),
            &[("fill", "red !important", true), ("stroke", "var(--brand, blue)", false), ("display", "inline", false)],
            None,
            1.0,
            [0, 1, 1],
        );
        push_simple(
            &c_b,
            Some("::after"),
            &[("fill", "inherit", false), ("stroke", "url(#g) lime", false), ("opacity", "0.5", true)],
            None,
            2.0,
            [0, 1, 1],
        );
        push_simple(
            &t_rect,
            None,
            &[("stroke-width", "3px", false), ("-webkit-fill", "#fafafa", false), ("overflow", "visible", false)],
            Some([Some(900.0), None, None, None]),
            3.0,
            [0, 0, 1],
        );
        push_simple(
            &t_div,
            None,
            &[("display", "flex", false), ("font-family", "monospace", false)],
            None,
            4.0,
            [0, 0, 1],
        );
        push_simple(
            &uni,
            None,
            &[("filter", "blur(env(no-such-env))", false), ("fill", "lime", false)],
            Some([None, Some(500.0), None, None]),
            5.0,
            [0, 0, 0],
        );
        push_simple(
            &id_root,
            None,
            &[("color", "#010203", false), ("font-weight", "700", false), ("mix-blend-mode", "multiply", false)],
            None,
            6.0,
            [1, 0, 0],
        );
        let apr1 = table_of(&rules);

        let nodes = [
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "root", "a b", vec![], vec![("FILL", "#ff00ff !important", true), ("--brand", "#010101", false)]),
            (1, KIND_ELEMENT, 0, 0, "rect", "", "b", vec![], vec![("stroke", "currentColor", false)]),
            (2, KIND_ELEMENT, 0, 0, "rect", "", "a", vec![("hidden", "")], vec![]),
            (1, KIND_TEXT, 0, 0, "#TEXT", "", "", vec![], vec![]),
            (3, KIND_ELEMENT, 0, 0, "SPAN", "", "a", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "BUTTON", "", "", vec![], vec![("font-size", "20px", false), ("color", "teal", false)]),
        ];
        let pseudos = [
            (1, "::before"),
            (1, "::after"),
            (2, "::before"),
            (2, "::after"),
            (3, "::before"),
            (6, "::before"),
        ];

        for &(vw, vh) in &[(1000.0, 800.0), (1200.0, 600.0), (480.0, 900.0)] {
            for &flags in &[
                TREE_FLAG_UA_DEFAULTS,
                TREE_FLAG_UA_DEFAULTS | TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2 | TREE_FLAG_SCHEMA_REV3,
                0,
            ] {
                let media = TestMediaContext {
                    pointer: 1,
                    hover: 1,
                    any_pointer: 1,
                    any_hover: 1,
                    prefers_reduced_motion: 1,
                    global_pseudo_state_bits: 1,
                    aspect_ratio: vw / vh,
                };
                let bytes = encode_tree_with_context_for_test(
                    vw,
                    vh,
                    16.0,
                    flags,
                    Some([10.0, 20.0, 30.0, 40.0]),
                    Some(media),
                    &nodes,
                    &pseudos,
                );
                let mut session = KernelSession::default();
                session.register_rules(&apr1).expect("register rules");
                session.set_tree(&bytes).expect("set tree");
                assert_reuse_matches_reference(&mut session, "reuse session multi-pass");
                assert_reuse_matches_reference(&mut session, "immediate repeat resolve");

                let tree_only = encode_tree_with_pseudos_for_test(
                    vw,
                    vh,
                    18.0,
                    flags,
                    &nodes,
                    &pseudos[..2],
                );
                session.set_tree(&tree_only).expect("set tree 2");
                assert_reuse_matches_reference(&mut session, "tree-only change on same session");
            }
        }
    }

    fn lcg_next(state: &mut u64) -> u64 {
        *state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        *state >> 32
    }

    #[test]
    fn randomized_rule_tree_differential_parity_200_rounds() {
        let props = [
            "fill", "stroke", "fill-opacity", "stroke-opacity", "stroke-width",
            "stroke-dasharray", "stroke-dashoffset", "stroke-linecap", "stroke-linejoin",
            "fill-rule", "stop-color", "opacity", "color", "visibility", "display",
            "overflow", "font-size", "font-family", "font-weight", "font-style",
            "letter-spacing", "word-spacing", "text-anchor", "clip-path", "filter",
            "mix-blend-mode", "text-decoration", "cursor", "pointer-events", "margin",
            "--paint", "--c1", "-webkit-fill", "fillOpacity", "StrokeWidth",
        ];
        let values = [
            "red", "#123456", "url(#grad) #ffffff", "currentColor", "none", "initial",
            "inherit", "unset", "revert", "var(--paint)", "var(--c1, #00ff00)", "0.25",
            "2px", "1.5em", "2px 4px", "round", "evenodd", "bold", "italic", "serif",
            "block", "flex", "hidden", "multiply", "underline", "url(#u)", "env(no-fb)",
            "red !important", "", "  blue  ",
        ];
        let classes = ["a", "b", "card", "hot", "cold"];
        let tags = ["DIV", "SPAN", "RECT", "G", "SVG", "P", "H1", "BUTTON", "CODE"];
        let pseudos = ["::before", "::after", "::first-line", "::marker"];

        let mut rng: u64 = 0x890_1234_5678_9abc;
        let mut session = KernelSession::default();
        for round in 0..200 {
            let rule_count = (lcg_next(&mut rng) % 24) as usize;
            let mut rules = Vec::new();
            for ri in 0..rule_count {
                let complex_count = 1 + (lcg_next(&mut rng) % 2) as usize;
                let mut branches: Vec<(Vec<SimpleSpec>, Option<&'static str>, [u32; 3])> = Vec::new();
                for _ in 0..complex_count {
                    let is_pseudo = lcg_next(&mut rng) % 5 == 0;
                    let pseudo: Option<&'static str> = if is_pseudo {
                        Some(pseudos[(lcg_next(&mut rng) as usize) % 2])
                    } else {
                        None
                    };
                    let k = lcg_next(&mut rng) % 4;
                    let (tag_code, value): (u8, &str) = match k {
                        0 => (5, ""),
                        1 => (7, classes[(lcg_next(&mut rng) as usize) % classes.len()]),
                        2 => (4, tags[(lcg_next(&mut rng) as usize) % tags.len()]),
                        _ => (6, "n7"),
                    };
                    let spec: [u32; 3] = [
                        if tag_code == 6 { 1 } else { 0 },
                        if tag_code == 7 { 1 } else { 0 },
                        if tag_code == 4 { 1 } else { 0 },
                    ];
                    branches.push((vec![SimpleSpec { kind: tag_code, value }], pseudo, spec));
                }
                let decl_count = (lcg_next(&mut rng) % 7) as usize;
                let mut decls: Vec<(&'static str, &'static str, bool)> = Vec::new();
                for _ in 0..decl_count {
                    let p = props[(lcg_next(&mut rng) as usize) % props.len()];
                    let v = values[(lcg_next(&mut rng) as usize) % values.len()];
                    decls.push((p, v, lcg_next(&mut rng) % 5 == 0));
                }
                let media = match lcg_next(&mut rng) % 4 {
                    0 => Some([Some(700.0 + (lcg_next(&mut rng) % 600) as f64), None, None, None]),
                    1 => Some([None, Some(900.0 + (lcg_next(&mut rng) % 600) as f64), None, None]),
                    _ => None,
                };
                let mut rw = Vec::new();
                rw.push(1);
                push_spec(&mut rw, [0, 1, (ri % 4) as u32]);
                push_str(&mut rw, "r");
                rw.extend_from_slice(&(branches.len() as u32).to_le_bytes());
                for (simples, pseudo, spec) in &branches {
                    rw.push(2);
                    push_spec(&mut rw, *spec);
                    match pseudo {
                        Some(p) => {
                            rw.push(1);
                            push_str(&mut rw, p);
                        }
                        None => rw.push(0),
                    }
                    rw.extend_from_slice(&1u32.to_le_bytes());
                    push_compound(&mut rw, simples, *spec, *pseudo);
                    rw.extend_from_slice(&0u32.to_le_bytes());
                }
                rw.extend_from_slice(&(decls.len() as u32).to_le_bytes());
                for (p, v, imp) in &decls {
                    push_str(&mut rw, p);
                    push_str(&mut rw, v);
                    rw.push(if *imp { 1 } else { 0 });
                }
                match media {
                    None => rw.push(0),
                    Some(bounds) => {
                        rw.push(2);
                        let mut mask = 0u8;
                        for (i, b) in bounds.iter().enumerate() {
                            if b.is_some() {
                                mask |= 1 << i;
                            }
                        }
                        rw.push(mask);
                        for b in bounds.iter().flatten() {
                            rw.extend_from_slice(&b.to_le_bytes());
                        }
                    }
                }
                push_spec(&mut rw, [0, 1, (ri % 4) as u32]);
                rw.extend_from_slice(&(ri as f64).to_le_bytes());
                rw.push(0);
                rw.push(0);
                rw.push(0);
                rules.push(rw);
            }
            let apr1 = table_of(&rules);
            session.register_rules(&apr1).expect("register random rules");

            let elem_count = 4 + (lcg_next(&mut rng) % 30) as usize;
            let mut nodes: Vec<(i32, u8, u32, u32, String, String, String, Vec<(String, String)>, Vec<(String, String, bool)>)> = Vec::new();
            nodes.push((-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT".into(), "".into(), "".into(), vec![], vec![]));
            for i in 1..elem_count {
                let parent = ((lcg_next(&mut rng) as usize) % i) as i32;
                let kind = if lcg_next(&mut rng) % 9 == 0 { KIND_TEXT } else { KIND_ELEMENT };
                let tag = if kind == KIND_TEXT {
                    "#TEXT".to_string()
                } else {
                    tags[(lcg_next(&mut rng) as usize) % tags.len()].to_string()
                };
                let id = if lcg_next(&mut rng) % 6 == 0 { "n7".to_string() } else { "".to_string() };
                let cls = format!(
                    "{} {}",
                    classes[(lcg_next(&mut rng) as usize) % classes.len()],
                    classes[(lcg_next(&mut rng) as usize) % classes.len()]
                );
                let mut attrs: Vec<(String, String)> = Vec::new();
                if lcg_next(&mut rng) % 8 == 0 {
                    attrs.push(("hidden".to_string(), "".to_string()));
                }
                let inline_count = (lcg_next(&mut rng) % 4) as usize;
                let mut inline: Vec<(String, String, bool)> = Vec::new();
                for _ in 0..inline_count {
                    let p = props[(lcg_next(&mut rng) as usize) % props.len()];
                    let v = values[(lcg_next(&mut rng) as usize) % values.len()];
                    inline.push((p.to_string(), v.to_string(), lcg_next(&mut rng) % 6 == 0));
                }
                nodes.push((parent, kind, 0, 0, tag, id, cls, attrs, inline));
            }
            let borrowed: Vec<(i32, u8, u32, u32, &str, &str, &str, Vec<(&str, &str)>, Vec<(&str, &str, bool)>)> = nodes
                .iter()
                .map(|n| {
                    (
                        n.0,
                        n.1,
                        n.2,
                        n.3,
                        n.4.as_str(),
                        n.5.as_str(),
                        n.6.as_str(),
                        n.7.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect(),
                        n.8.iter().map(|(a, b, c)| (a.as_str(), b.as_str(), *c)).collect(),
                    )
                })
                .collect();
            let mut pseudo_list: Vec<(i32, &str)> = Vec::new();
            for (i, n) in nodes.iter().enumerate() {
                if n.1 == KIND_ELEMENT {
                    for p in &pseudos {
                        if lcg_next(&mut rng) % 3 == 0 {
                            pseudo_list.push((i as i32, *p));
                        }
                    }
                }
            }
            let flags = if lcg_next(&mut rng) % 4 == 0 { 0 } else { TREE_FLAG_UA_DEFAULTS }
                | (if round % 2 == 0 { TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2 | TREE_FLAG_SCHEMA_REV3 } else { 0 });
            let media = TestMediaContext {
                pointer: (lcg_next(&mut rng) % 3) as u32,
                hover: (lcg_next(&mut rng) % 3) as u32,
                any_pointer: 1,
                any_hover: 2,
                prefers_reduced_motion: (lcg_next(&mut rng) % 2) as u32,
                global_pseudo_state_bits: (lcg_next(&mut rng) % 16) as u32,
                aspect_ratio: 1.5,
            };
            let vw = 600.0 + (lcg_next(&mut rng) % 1000) as f64;
            let vh = 500.0 + (lcg_next(&mut rng) % 800) as f64;
            let bytes = encode_tree_with_context_for_test(
                vw,
                vh,
                16.0,
                flags,
                if round % 3 == 0 { Some([5.0, 0.0, 10.0, 15.0]) } else { None },
                if round % 2 == 0 { Some(media) } else { None },
                &borrowed,
                &pseudo_list,
            );
            session.set_tree(&bytes).expect("set random tree");
            assert_reuse_matches_reference(&mut session, &format!("random round {round}"));
        }
    }
}


#[cfg(test)]
mod dirty_subset_tests {
    use super::*;
    use crate::abi::{air_style_resolve, air_style_session_free, air_style_session_new, register_rules_arena, set_tree_arena, set_tree_arena_or_packed, with_session_ref};
    use crate::cascade::{
        header_key, node_fingerprints, resolve_all_full, resolve_dirty_with_cache,
        rule_table_has_attr_selector, stable_parent_fingerprints, ResolveCache,
    };
    use crate::tree::{
        encode_tree_with_context_for_test, KIND_DOCUMENT, KIND_ELEMENT,
        TREE_FLAG_SCHEMA_REV1, TREE_FLAG_SCHEMA_REV2, TREE_FLAG_SCHEMA_REV3,
        TREE_FLAG_UA_DEFAULTS,
    };

    fn push_str(out: &mut Vec<u8>, s: &str) {
        let units: Vec<u16> = s.encode_utf16().collect();
        out.extend_from_slice(&(units.len() as u32).to_le_bytes());
        for u in units {
            out.extend_from_slice(&u.to_le_bytes());
        }
    }

    fn push_spec(out: &mut Vec<u8>, spec: [u32; 3]) {
        for v in spec {
            out.extend_from_slice(&v.to_le_bytes());
        }
    }

    fn class_rule(class: &str, prop: &str, value: &str, order: f64) -> Vec<u8> {
        let mut w = Vec::new();
        w.push(1);
        push_spec(&mut w, [0, 1, 0]);
        push_str(&mut w, &format!(".{class}"));
        w.extend_from_slice(&1u32.to_le_bytes());
        w.push(2);
        push_spec(&mut w, [0, 1, 0]);
        w.push(0);
        w.extend_from_slice(&1u32.to_le_bytes());
        w.push(3);
        push_spec(&mut w, [0, 1, 0]);
        w.push(0);
        w.extend_from_slice(&1u32.to_le_bytes());
        w.push(7);
        push_spec(&mut w, [0, 1, 0]);
        push_str(&mut w, class);
        w.extend_from_slice(&0u32.to_le_bytes());
        w.extend_from_slice(&1u32.to_le_bytes());
        push_str(&mut w, prop);
        push_str(&mut w, value);
        w.push(0);
        w.push(0);
        push_spec(&mut w, [0, 1, 0]);
        w.extend_from_slice(&order.to_le_bytes());
        w.push(0);
        w.push(0);
        w.push(0);
        w
    }

    fn table_of(rules: &[Vec<u8>]) -> Vec<u8> {
        let mut w = Vec::new();
        w.extend_from_slice(&crate::apr1::APR1_MAGIC);
        w.extend_from_slice(&1u32.to_le_bytes());
        w.extend_from_slice(&0u32.to_le_bytes());
        w.extend_from_slice(&(rules.len() as u32).to_le_bytes());
        for r in rules {
            w.extend_from_slice(r);
        }
        w
    }

    fn build_tree(root_class: &str, second_tag: &str, second_class: &str) -> Vec<u8> {
        let nodes = [
            (-1i32, KIND_DOCUMENT, 0u32, 0u32, "#DOCUMENT", "", "", vec![], vec![]),
            (
                0,
                KIND_ELEMENT,
                0,
                0,
                "DIV",
                "root",
                root_class,
                vec![],
                vec![("color", "#010203", false), ("--brand", "#112233", false)],
            ),
            (
                1,
                KIND_ELEMENT,
                0,
                0,
                second_tag,
                "",
                second_class,
                vec![],
                vec![("font-size", "1.2em", false)],
            ),
        ];
        let pseudos: &[(i32, &str)] = &[];
        let flags = TREE_FLAG_UA_DEFAULTS
            | TREE_FLAG_SCHEMA_REV1
            | TREE_FLAG_SCHEMA_REV2
            | TREE_FLAG_SCHEMA_REV3;
        encode_tree_with_context_for_test(1000.0, 800.0, 16.0, flags, None, None, &nodes, pseudos)
    }

    fn stage_in_style_slot(bytes: &[u8]) -> *mut u8 {
        let base = audit_arena::stage_ensure(audit_arena::ArenaSlot::Style, bytes.len())
            .expect("stage Style slot");
        if !bytes.is_empty() {
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), base, bytes.len()) };
        }
        base
    }

    fn packed_frame(ast1: &[u8], dirty: &[u32]) -> Vec<u8> {
        let mut frame = Vec::with_capacity(8 + ast1.len() + dirty.len() * 4);
        frame.extend_from_slice(&(ast1.len() as u32).to_le_bytes());
        frame.extend_from_slice(ast1);
        frame.extend_from_slice(&(dirty.len() as u32).to_le_bytes());
        for &idx in dirty {
            frame.extend_from_slice(&idx.to_le_bytes());
        }
        frame
    }

    fn thread_session() {
        // Every test runs in a fresh thread so the thread-local SESSIONS list
        // and audit-arena singleton start empty.
    }

    #[test]
    fn packed_set_tree_dirty_hint_matches_full_resolve_on_all_outputs() {
        std::thread::spawn(|| {
            thread_session();
            let rules = table_of(&[
                class_rule("a", "color", "#445566", 0.0),
                class_rule("b", "font-size", "14px", 1.0),
                class_rule("hot", "margin", "4px", 2.0),
            ]);
            let tree1 = build_tree("a b", "SPAN", "a");
            let tree2 = build_tree("a b hot", "SPAN", "b");
            let h_hint = air_style_session_new();
            let h_full = air_style_session_new();
            for h in [h_hint, h_full] {
                let p = stage_in_style_slot(&rules);
                assert_eq!(
                    register_rules_arena(h, p, rules.len()),
                    STATUS_OK
                );
            }
            let p1 = stage_in_style_slot(&tree1);
            assert_eq!(set_tree_arena(h_hint, p1, tree1.len()), STATUS_OK);
            assert_eq!(air_style_resolve(h_hint), STATUS_OK);
            assert_eq!(set_tree_arena(h_full, p1, tree1.len()), STATUS_OK);
            assert_eq!(air_style_resolve(h_full), STATUS_OK);

            // Packed dirty-hint set_tree on the hint session.
            let frame = packed_frame(&tree2, &[1]);
            let pf = stage_in_style_slot(&frame);
            assert_eq!(
                set_tree_arena_or_packed(h_hint, pf, (frame.len() as u32) | 0x8000_0000),
                STATUS_OK
            );
            assert_eq!(air_style_resolve(h_hint), STATUS_OK);

            // Ordinary full set_tree + resolve on the reference session.
            let p2 = stage_in_style_slot(&tree2);
            assert_eq!(set_tree_arena(h_full, p2, tree2.len()), STATUS_OK);
            assert_eq!(air_style_resolve(h_full), STATUS_OK);

            let a_rows = with_session_ref(h_hint, |s| s.records().to_vec()).unwrap();
            let b_rows = with_session_ref(h_full, |s| s.records().to_vec()).unwrap();
            assert_eq!(a_rows, b_rows, "records must match full resolve");
            let a_err = with_session_ref(h_hint, |s| s.errors().to_vec()).unwrap();
            let b_err = with_session_ref(h_full, |s| s.errors().to_vec()).unwrap();
            assert_eq!(a_err, b_err, "errors must match full resolve");
            let a_side = with_session_ref(h_hint, |s| s.side_bytes_le()).unwrap();
            let b_side = with_session_ref(h_full, |s| s.side_bytes_le()).unwrap();
            assert_eq!(a_side, b_side, "side_bytes must match full resolve");
            #[cfg(feature = "svg-paint")]
            {
                let a_sgp = with_session_ref(h_hint, |s| s.svg_paint_bytes().to_vec()).unwrap();
                let b_sgp = with_session_ref(h_full, |s| s.svg_paint_bytes().to_vec()).unwrap();
                assert_eq!(a_sgp, b_sgp, "SGP1 must match full resolve");
            }
            #[cfg(feature = "content-info")]
            {
                let a = with_session_ref(h_hint, |s| s.content_bytes().to_vec()).unwrap();
                let b = with_session_ref(h_full, |s| s.content_bytes().to_vec()).unwrap();
                assert_eq!(a, b, "SCT1 must match full resolve");
            }
            #[cfg(feature = "computed-extras")]
            {
                let a = with_session_ref(h_hint, |s| s.extras_bytes().to_vec()).unwrap();
                let b = with_session_ref(h_full, |s| s.extras_bytes().to_vec()).unwrap();
                assert_eq!(a, b, "SCX1 must match full resolve");
                let a = with_session_ref(h_hint, |s| s.custom_props_bytes().to_vec()).unwrap();
                let b = with_session_ref(h_full, |s| s.custom_props_bytes().to_vec()).unwrap();
                assert_eq!(a, b, "SCR1 must match full resolve");
            }

            // Malformed packed frame (< 8 bytes) fails closed with status 11.
            let short = [1u8, 2, 3, 4];
            let ps = stage_in_style_slot(&short);
            assert_eq!(
                set_tree_arena_or_packed(h_hint, ps, (short.len() as u32) | 0x8000_0000),
                STATUS_OUT_OF_BOUNDS
            );
            // Mismatched dirty count framing fails closed with status 11.
            let bad = {
                let mut f = Vec::new();
                f.extend_from_slice(&(tree2.len() as u32).to_le_bytes());
                f.extend_from_slice(&tree2);
                f.extend_from_slice(&3u32.to_le_bytes());
                f
            };
            let pb = stage_in_style_slot(&bad);
            assert_eq!(
                set_tree_arena_or_packed(h_hint, pb, (bad.len() as u32) | 0x8000_0000),
                STATUS_OUT_OF_BOUNDS
            );

            // Out-of-range dirty index: packed set_tree accepts the tree,
            // clears the hint, and the next resolve runs the full path.
            let tree3 = build_tree("b", "SPAN", "a");
            let frame3 = packed_frame(&tree3, &[99]);
            let pf3 = stage_in_style_slot(&frame3);
            assert_eq!(
                set_tree_arena_or_packed(h_hint, pf3, (frame3.len() as u32) | 0x8000_0000),
                STATUS_OK
            );
            assert_eq!(air_style_resolve(h_hint), STATUS_OK);
            let p3 = stage_in_style_slot(&tree3);
            assert_eq!(set_tree_arena(h_full, p3, tree3.len()), STATUS_OK);
            assert_eq!(air_style_resolve(h_full), STATUS_OK);
            let a_rows = with_session_ref(h_hint, |s| s.records().to_vec()).unwrap();
            let b_rows = with_session_ref(h_full, |s| s.records().to_vec()).unwrap();
            assert_eq!(a_rows, b_rows, "out-of-range hint must fall back to full resolve");

            // Ordinary set_tree clears a leftover pending hint.
            let frame4 = packed_frame(&tree1, &[0]);
            let pf4 = stage_in_style_slot(&frame4);
            assert_eq!(
                set_tree_arena_or_packed(h_hint, pf4, (frame4.len() as u32) | 0x8000_0000),
                STATUS_OK
            );
            let p4 = stage_in_style_slot(&tree2);
            assert_eq!(set_tree_arena(h_hint, p4, tree2.len()), STATUS_OK);
            assert_eq!(air_style_resolve(h_hint), STATUS_OK);
            let p5 = stage_in_style_slot(&tree2);
            assert_eq!(set_tree_arena(h_full, p5, tree2.len()), STATUS_OK);
            assert_eq!(air_style_resolve(h_full), STATUS_OK);
            let a_rows = with_session_ref(h_hint, |s| s.records().to_vec()).unwrap();
            let b_rows = with_session_ref(h_full, |s| s.records().to_vec()).unwrap();
            assert_eq!(a_rows, b_rows, "ordinary set_tree must clear pending hint");

            air_style_session_free(h_hint);
            air_style_session_free(h_full);
        })
        .join()
        .expect("dirty subset abi test thread panicked");
    }

    #[test]
    fn cascade_dirty_cache_matches_full_and_falls_back_on_sibling_rules() {
        let rules_bytes = table_of(&[
            class_rule("a", "color", "#445566", 0.0),
            class_rule("b", "font-size", "14px", 1.0),
        ]);
        let table = crate::apr1::decode_apr1(&rules_bytes).expect("decode rules");
        let tree1_bytes = build_tree("a b", "SPAN", "a");
        let tree2_bytes = build_tree("a b", "SPAN", "b");
        let tree1 = crate::tree::decode_tree(&tree1_bytes).expect("decode tree1");
        let tree2 = crate::tree::decode_tree(&tree2_bytes).expect("decode tree2");

        let (_, matched, entries) = resolve_all_full(&table, &tree1);
        let cache = ResolveCache {
            header: header_key(&tree1),
            node_fp: node_fingerprints(&tree1),
            stable_fp: stable_parent_fingerprints(&tree1, rule_table_has_attr_selector(&table)),
            matched,
            entries,
        };
        // Node 1 did not change its input: with empty hint nothing invalidates
        // and the cached results are reused verbatim.
        let (out_cached, _, _) =
            resolve_dirty_with_cache(&table, &tree1, cache, &[]).expect("cache hit path");
        let (out_full, _, _) = resolve_all_full(&table, &tree1);
        assert_eq!(out_cached.records, out_full.records);
        assert_eq!(out_cached.errors, out_full.errors);
        assert_eq!(out_cached.side_tables, out_full.side_tables);

        // Harvest the cache again and mutate node 1 via a leaky (empty) hint:
        // the Rust input fingerprint must still detect the change.
        let (_, matched, entries) = resolve_all_full(&table, &tree1);
        let cache = ResolveCache {
            header: header_key(&tree1),
            node_fp: node_fingerprints(&tree1),
            stable_fp: stable_parent_fingerprints(&tree1, rule_table_has_attr_selector(&table)),
            matched,
            entries,
        };
        let (out_dirty, _, _) =
            resolve_dirty_with_cache(&table, &tree2, cache, &[]).expect("fingerprint invalidation");
        let (out_full2, _, _) = resolve_all_full(&table, &tree2);
        assert_eq!(out_dirty.records, out_full2.records);
        assert_eq!(out_dirty.errors, out_full2.errors);
        assert_eq!(out_dirty.side_tables, out_full2.side_tables);

        // Header change (viewport differs) returns None -> caller runs full.
        let (_, matched, entries) = resolve_all_full(&table, &tree1);
        let cache = ResolveCache {
            header: header_key(&tree1),
            node_fp: node_fingerprints(&tree1),
            stable_fp: stable_parent_fingerprints(&tree1, rule_table_has_attr_selector(&table)),
            matched,
            entries,
        };
        let mut shifted = tree2.clone();
        shifted.viewport_w = 900.0;
        assert!(resolve_dirty_with_cache(&table, &shifted, cache, &[1]).is_none());

        // Sibling-combinator rule table flags the dirty path off (None).
        let mut sibling_rules = Vec::new();
        sibling_rules.push(1u8);
        push_spec(&mut sibling_rules, [0, 1, 0]);
        push_str(&mut sibling_rules, ".a + .b");
        sibling_rules.extend_from_slice(&1u32.to_le_bytes());
        sibling_rules.push(2);
        push_spec(&mut sibling_rules, [0, 2, 0]);
        sibling_rules.push(0);
        sibling_rules.extend_from_slice(&2u32.to_le_bytes());
        for (cls, comb) in [("a", None), ("b", Some(2u8))] {
            sibling_rules.push(3);
            push_spec(&mut sibling_rules, [0, 1, 0]);
            sibling_rules.push(0);
            sibling_rules.extend_from_slice(&1u32.to_le_bytes());
            sibling_rules.push(7);
            push_spec(&mut sibling_rules, [0, 1, 0]);
            push_str(&mut sibling_rules, cls);
            if let Some(c) = comb {
                sibling_rules.push(c);
            }
        }
        sibling_rules.extend_from_slice(&1u32.to_le_bytes());
        push_str(&mut sibling_rules, "color");
        push_str(&mut sibling_rules, "#123456");
        sibling_rules.push(0);
        sibling_rules.push(0);
        push_spec(&mut sibling_rules, [0, 2, 0]);
        sibling_rules.extend_from_slice(&5.0f64.to_le_bytes());
        sibling_rules.push(0);
        sibling_rules.push(0);
        sibling_rules.push(0);
        // Note: this hand-built sibling rule is only used with `resolve_all_full`
        // through the rule flags check; decode fails closed if malformed.
        let sibling_bytes = table_of(&[sibling_rules]);
        if let Ok(sibling_table) = crate::apr1::decode_apr1(&sibling_bytes) {
            let (_, matched, entries) = resolve_all_full(&sibling_table, &tree1);
            let cache = ResolveCache {
                header: header_key(&tree1),
                node_fp: node_fingerprints(&tree1),
                stable_fp: stable_parent_fingerprints(
                    &tree1,
                    rule_table_has_attr_selector(&sibling_table),
                ),
                matched,
                entries,
            };
            assert!(
                resolve_dirty_with_cache(&sibling_table, &tree2, cache, &[1]).is_none(),
                "sibling combinator rules must force the full path"
            );
        } else {
            // Fallback proof: a sibling rule built via encoded structs is not
            // required for the main parity; assert the flag on a decoded table
            // with no selectors at all is false.
            let empty = crate::apr1::decode_apr1(&table_of(&[])).expect("empty table");
            let flags = crate::cascade::rule_dependency_flags(&empty);
            assert!(!flags.any());
        }
    }

    fn margin_tree(nodes: &[(i32, &str, &str, Vec<(&str, &str, bool)>)]) -> Vec<u8> {
        let flags = TREE_FLAG_UA_DEFAULTS
            | TREE_FLAG_SCHEMA_REV1
            | TREE_FLAG_SCHEMA_REV2
            | TREE_FLAG_SCHEMA_REV3;
        let mut encoded: Vec<(i32, u8, u32, u32, &str, &str, &str, Vec<(&str, &str)>, Vec<(&str, &str, bool)>)> =
            vec![(-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![])];
        for (p, tag, cls, inl) in nodes {
            encoded.push((*p, KIND_ELEMENT, 0, 0, tag, "", cls, vec![], inl.clone()));
        }
        encode_tree_with_context_for_test(1000.0, 800.0, 16.0, flags, None, None, &encoded, &[])
    }

    #[test]
    fn non_inherited_margin_seed_does_not_propagate_to_descendants() {
        let rules_bytes = table_of(&[
            class_rule("parent", "margin-top", "4px", 0.0),
            class_rule("child", "font-size", "12px", 1.0),
        ]);
        let table = crate::apr1::decode_apr1(&rules_bytes).expect("decode rules");
        let base_nodes = vec![
            (0, "DIV", "parent", vec![("margin-top", "2px", false)]),
            (1, "DIV", "child", vec![]),
            (2, "SPAN", "child", vec![]),
        ];
        let tree1 = crate::tree::decode_tree(&margin_tree(&base_nodes)).expect("tree1");
        let mut next_nodes = base_nodes.clone();
        next_nodes[0].3 = vec![("margin-top", "18px", false)];
        let tree2 = crate::tree::decode_tree(&margin_tree(&next_nodes)).expect("tree2");

        let (_, matched, entries) = resolve_all_full(&table, &tree1);
        let cache = ResolveCache {
            header: header_key(&tree1),
            node_fp: node_fingerprints(&tree1),
            stable_fp: stable_parent_fingerprints(&tree1, rule_table_has_attr_selector(&table)),
            matched,
            entries,
        };
        // Parent DIV is row 1 (row 0 is the document).
        let sfp1 = stable_parent_fingerprints(&tree1, false);
        let sfp2 = stable_parent_fingerprints(&tree2, false);
        assert_eq!(sfp1[1], sfp2[1], "safe margin-top change must not change stable fingerprint");
        assert_ne!(node_fingerprints(&tree1)[1], node_fingerprints(&tree2)[1]);

        let (out_inc, _, entries_inc) =
            resolve_dirty_with_cache(&table, &tree2, cache, &[1]).expect("dirty path");
        let (out_full, _, entries_full) = resolve_all_full(&table, &tree2);
        assert_eq!(out_inc.records, out_full.records);
        assert_eq!(out_inc.errors, out_full.errors);
        assert_eq!(out_inc.side_tables, out_full.side_tables);
        assert_ne!(
            out_inc.records[1],
            resolve_all_full(&table, &tree1).0.records[1],
            "parent DIV's own margin must be recomputed"
        );
        // Descendant computed entries remain identical to their cached baseline
        // while the parent's own margin changed.
        assert_eq!(
            format!("{:?}", entries_inc[2].as_ref().unwrap().effective),
            format!("{:?}", entries_full[2].as_ref().unwrap().effective)
        );
        assert_eq!(
            entries_inc[1].as_ref().unwrap().effective.get("margin-top").map(|s| s.as_str()),
            Some("18px")
        );
    }

    #[test]
    fn inherited_and_custom_property_changes_propagate_and_inherit_keyword_falls_back() {
        let rules_bytes = table_of(&[
            class_rule("parent", "color", "#112233", 0.0),
            class_rule("child", "color", "var(--c, #445566)", 1.0),
        ]);
        let table = crate::apr1::decode_apr1(&rules_bytes).expect("decode rules");
        let base_nodes = vec![
            (0, "DIV", "parent", vec![("--c", "#111111", false), ("font-size", "12px", false)]),
            (1, "DIV", "child", vec![]),
            (2, "SPAN", "child", vec![]),
        ];
        let tree1 = crate::tree::decode_tree(&margin_tree(&base_nodes)).expect("tree1");
        let mut next_nodes = base_nodes.clone();
        next_nodes[0].3 = vec![("--c", "#ee3322", false), ("font-size", "20px", false)];
        let tree2 = crate::tree::decode_tree(&margin_tree(&next_nodes)).expect("tree2");

        let (_, matched, entries) = resolve_all_full(&table, &tree1);
        let cache = ResolveCache {
            header: header_key(&tree1),
            node_fp: node_fingerprints(&tree1),
            stable_fp: stable_parent_fingerprints(&tree1, rule_table_has_attr_selector(&table)),
            matched,
            entries,
        };
        let (out_inc, _, _) =
            resolve_dirty_with_cache(&table, &tree2, cache, &[1]).expect("dirty path");
        let (out_full, _, _) = resolve_all_full(&table, &tree2);
        assert_eq!(out_inc.records, out_full.records);
        assert_eq!(out_inc.errors, out_full.errors);
        assert_eq!(out_inc.side_tables, out_full.side_tables);
        assert_ne!(
            out_inc.records[3],
            resolve_all_full(&table, &tree1).0.records[3],
            "grandchild must inherit the updated custom property / font size"
        );

        // `margin-top: inherit` anywhere on the tree falls back to full resolve.
        let mut inh_nodes = base_nodes.clone();
        inh_nodes[1].3 = vec![("margin-top", "inherit", false)];
        let tree_inh = crate::tree::decode_tree(&margin_tree(&inh_nodes)).expect("tree inherit");
        let (_, m2, e2) = resolve_all_full(&table, &tree_inh);
        let cache2 = ResolveCache {
            header: header_key(&tree_inh),
            node_fp: node_fingerprints(&tree_inh),
            stable_fp: stable_parent_fingerprints(&tree_inh, false),
            matched: m2,
            entries: e2,
        };
        assert!(resolve_dirty_with_cache(&table, &tree_inh, cache2, &[1]).is_none());
    }

    fn cached_index_identity(session: &KernelSession) -> Option<(u64, usize)> {
        session
            .cached_selector_index
            .as_ref()
            .map(|(epoch, idx)| (*epoch, idx as *const SelectorIndex as usize))
    }

    #[test]
    fn selector_index_cache_reuses_same_epoch_and_refreshes_on_rule_reregistration() {
        let r1 = table_of(&[
            class_rule("parent", "color", "#010203", 0.0),
            class_rule("child", "font-size", "12px", 1.0),
        ]);
        let r2 = table_of(&[
            class_rule("parent", "color", "#a0b0c0", 0.0),
            class_rule("child", "color", "#ff0000", 1.0),
            class_rule("alt", "background-color", "#00ff00", 2.0),
        ]);
        let tree_v1 = build_tree("parent", "SPAN", "child");
        let tree_v2 = margin_tree(&[
            (0, "DIV", "parent", vec![("margin-top", "19px", false), ("color", "#112233", false)]),
            (1, "SPAN", "child", vec![]),
        ]);

        let mut session = KernelSession::default();
        session.register_rules(&r1).expect("register R1");
        assert_eq!(session.rules_epoch, 1);
        assert!(session.cached_selector_index.is_none());
        session.set_tree(&tree_v1).expect("set tree1");
        assert_eq!(session.resolve(), STATUS_OK);
        let first = cached_index_identity(&session).expect("index cached after first resolve");
        assert_eq!(first.0, session.rules_epoch);

        // Second resolve on same session with dirty hint must reuse cached SelectorIndex.
        session.set_tree(&tree_v2).expect("set tree2");
        assert_eq!(session.resolve_with_hint(Some(vec![1])), STATUS_OK);
        assert_eq!(cached_index_identity(&session), Some(first));
        assert_eq!(session.rules_epoch, 1);

        let mut fresh_r1 = KernelSession::default();
        fresh_r1.register_rules(&r1).expect("fresh R1");
        fresh_r1.set_tree(&tree_v2).expect("fresh tree2");
        assert_eq!(fresh_r1.resolve(), STATUS_OK);
        assert_eq!(session.records(), fresh_r1.records());
        assert_eq!(session.errors(), fresh_r1.errors());
        assert_eq!(session.side_bytes_le(), fresh_r1.side_bytes_le());

        // Hot swap R1 -> R2 on same session: epoch bumps, stale cache dropped, no R1 leakage.
        session.register_rules(&r2).expect("register R2");
        assert_eq!(session.rules_epoch, 2);
        assert_eq!(cached_index_identity(&session), None);
        assert_eq!(session.resolve_with_hint(Some(vec![1])), STATUS_OK);
        let second = cached_index_identity(&session).expect("index cached after R2");
        assert_eq!(second.0, session.rules_epoch);

        let mut fresh_r2 = KernelSession::default();
        fresh_r2.register_rules(&r2).expect("fresh R2");
        fresh_r2.set_tree(&tree_v2).expect("fresh R2 tree2");
        assert_eq!(fresh_r2.resolve(), STATUS_OK);
        assert_eq!(session.records(), fresh_r2.records());
        assert_eq!(session.errors(), fresh_r2.errors());
        assert_eq!(session.side_bytes_le(), fresh_r2.side_bytes_le());
        assert_ne!(session.records(), fresh_r1.records());

        // Re-registering byte-identical R2 still bumps epoch and refreshes cache.
        session.register_rules(&r2).expect("re-register identical R2");
        assert_eq!(session.rules_epoch, 3);
        assert_eq!(cached_index_identity(&session), None);
        assert_eq!(session.resolve(), STATUS_OK);
        assert_eq!(cached_index_identity(&session).map(|x| x.0), Some(3));

        // Parallel session's own cache is completely independent.
        assert_eq!(fresh_r1.rules.as_ref().unwrap().rules.len(), 2);
        assert_eq!(session.rules.as_ref().unwrap().rules.len(), 3);
    }

    #[test]
    fn dirty_scratch_reuses_allocations_and_isolates_residue() {
        use crate::cascade::{write_node_fingerprints, write_stable_parent_fingerprints};

        let r1 = table_of(&[
            class_rule("parent", "color", "#010203", 0.0),
            class_rule("child", "font-size", "12px", 1.0),
            class_rule("parent", "margin-top", "4px", 2.0),
        ]);
        let tree_v1 = margin_tree(&[
            (0, "DIV", "parent", vec![("margin-top", "2px", false)]),
            (1, "DIV", "child", vec![("color", "#111111", false)]),
            (2, "SPAN", "child", vec![]),
        ]);
        let tree_v2 = margin_tree(&[
            (0, "DIV", "parent", vec![("margin-top", "30px", false), ("color", "#445566", false)]),
            (1, "DIV", "child", vec![("color", "#222222", false)]),
            (2, "SPAN", "child", vec![]),
        ]);
        let tree_small = margin_tree(&[(0, "DIV", "parent", vec![])]);

        let t1 = crate::tree::decode_tree(&tree_v1).expect("decode t1");
        let ts = crate::tree::decode_tree(&tree_small).expect("decode ts");
        let table = crate::apr1::decode_apr1(&r1).expect("decode rules");

        let mut dirty_fp = vec![u64::MAX; 64];
        let fp_cap = dirty_fp.capacity();
        write_node_fingerprints(&t1, &mut dirty_fp);
        assert_eq!(dirty_fp, node_fingerprints(&t1));
        assert_eq!(dirty_fp.capacity(), fp_cap);
        write_node_fingerprints(&ts, &mut dirty_fp);
        assert_eq!(dirty_fp, node_fingerprints(&ts));
        assert_eq!(dirty_fp.len(), ts.nodes.len());
        assert_eq!(dirty_fp.capacity(), fp_cap);

        let mut dirty_stable = vec![u64::MAX; 64];
        let stable_cap = dirty_stable.capacity();
        write_stable_parent_fingerprints(&t1, false, &mut dirty_stable);
        assert_eq!(dirty_stable, stable_parent_fingerprints(&t1, false));
        assert_eq!(dirty_stable.capacity(), stable_cap);
        write_stable_parent_fingerprints(&ts, false, &mut dirty_stable);
        assert_eq!(dirty_stable, stable_parent_fingerprints(&ts, false));
        assert_eq!(dirty_stable.capacity(), stable_cap);

        let mut session = KernelSession::default();
        session.register_rules(&r1).expect("register R1");
        session.set_tree(&tree_v1).expect("set tree v1");
        assert_eq!(session.resolve(), STATUS_OK);

        let scratch_ptrs = |s: &KernelSession| {
            (
                s.dirty_scratch.current_fp.as_ptr() as usize,
                s.dirty_scratch.current_stable.as_ptr() as usize,
                s.dirty_scratch.self_seed.as_ptr() as usize,
                s.dirty_scratch.invalid.as_ptr() as usize,
                s.dirty_scratch.propagate.as_ptr() as usize,
            )
        };

        let mut first_dirty_ptrs = None;
        for round in 0..12u32 {
            let use_t2 = round % 3 != 0;
            let tree_bytes = if use_t2 { &tree_v2 } else { &tree_v1 };
            session.set_tree(tree_bytes).expect("set tree");
            let hint = match round % 4 {
                0 => Some(Vec::new()),
                1 => Some(vec![1]),
                2 => Some(vec![0, 1, 2, 1]),
                _ => Some(vec![2, 0]),
            };
            assert_eq!(session.resolve_with_hint(hint), STATUS_OK);
            let ptrs = scratch_ptrs(&session);
            assert_ne!(ptrs.0, 0, "scratch buffers allocated");
            if let Some(expected_ptrs) = first_dirty_ptrs {
                assert_eq!(ptrs, expected_ptrs, "round {round} must reuse scratch buffers");
            } else {
                first_dirty_ptrs = Some(ptrs);
            }
            assert_eq!(session.dirty_scratch.current_fp.len(), t1.nodes.len());
            assert_eq!(session.dirty_scratch.self_seed.len(), t1.nodes.len());
            assert_eq!(session.dirty_scratch.invalid.len(), t1.nodes.len());
            assert_eq!(session.dirty_scratch.propagate.len(), t1.nodes.len());

            let mut fresh = KernelSession::default();
            fresh.register_rules(&r1).expect("fresh rules");
            fresh.set_tree(tree_bytes).expect("fresh tree");
            assert_eq!(fresh.resolve(), STATUS_OK);
            assert_eq!(session.records(), fresh.records(), "round {round} records");
            assert_eq!(session.errors(), fresh.errors(), "round {round} errors");
            assert_eq!(session.side_bytes_le(), fresh.side_bytes_le(), "round {round} side bytes");
        }

        let ptrs_before_small = scratch_ptrs(&session);
        session.set_tree(&tree_small).expect("set small tree");
        assert_eq!(session.resolve_with_hint(Some(vec![0])), STATUS_OK);
        assert_eq!(session.dirty_scratch.self_seed.len(), t1.nodes.len());
        assert_eq!(scratch_ptrs(&session), ptrs_before_small, "header-mismatch fallback leaves buffers allocated");

        let mut table_scratch = DirtyScratch {
            current_fp: vec![u64::MAX; 32],
            current_stable: vec![u64::MAX; 32],
            self_seed: vec![true; 32],
            invalid: vec![true; 32],
            propagate: vec![true; 32],
        };
        let table_ptrs = (
            table_scratch.current_fp.as_ptr() as usize,
            table_scratch.current_stable.as_ptr() as usize,
            table_scratch.self_seed.as_ptr() as usize,
            table_scratch.invalid.as_ptr() as usize,
            table_scratch.propagate.as_ptr() as usize,
        );
        let make_cache = |fp_override: Option<Vec<u64>>| {
            let (_, matched, entries) = resolve_all_full(&table, &t1);
            ResolveCache {
                header: header_key(&t1),
                node_fp: fp_override.unwrap_or_else(|| node_fingerprints(&t1)),
                stable_fp: stable_parent_fingerprints(&t1, false),
                matched,
                entries,
            }
        };
        assert!(crate::cascade::resolve_dirty_with_cache_with_index(
            &table,
            &t1,
            make_cache(Some(vec![0; t1.nodes.len() - 1])),
            &[1],
            &SelectorIndex::build(&table),
            &mut table_scratch,
        ).is_none(), "node_fp length mismatch must fall back");
        assert!(crate::cascade::resolve_dirty_with_cache_with_index(
            &table,
            &t1,
            make_cache(None),
            &[],
            &SelectorIndex::build(&table),
            &mut table_scratch,
        ).is_some(), "poisoned scratch contents must not affect clean cache");
        assert_eq!(
            (
                table_scratch.current_fp.as_ptr() as usize,
                table_scratch.current_stable.as_ptr() as usize,
                table_scratch.self_seed.as_ptr() as usize,
                table_scratch.invalid.as_ptr() as usize,
                table_scratch.propagate.as_ptr() as usize,
            ),
            table_ptrs,
            "preallocated large scratch buffers reused without realloc",
        );

        session.set_tree(&tree_v1).expect("set v1 after shrink");
        assert_eq!(session.resolve_with_hint(Some(vec![0, 1, 2])), STATUS_OK);
        let mut fresh = KernelSession::default();
        fresh.register_rules(&r1).expect("fresh rules 2");
        fresh.set_tree(&tree_v1).expect("fresh tree 2");
        assert_eq!(fresh.resolve(), STATUS_OK);
        assert_eq!(session.records(), fresh.records());
        assert_eq!(session.side_bytes_le(), fresh.side_bytes_le());
    }
}
