//! Session state for the `air_anim_*` namespace.
//!
//! A session owns:
//! - the decoded non-canonical UST1 side-table document (all 12 tables) and
//!   its decoded `animations` rows;
//! - the decoded KEY1 keyframes blob (optional: animations without keyframes
//!   resolve to no frames, matching the JS provider lookup);
//! - the persistent transition registry keyed by `(node_id, pseudo)`;
//! - the output 128-word style rows and output UST1 side-table words.
//!
//! Mutating calls are atomic: a failed `set_side_tables` / `set_keyframes` /
//! `sample` leaves the previous side tables/outputs untouched and only
//! updates `last_status`.

use std::collections::BTreeSet;

use audit_ust1::Ust1Document;

use crate::anim::{decode_all_animation_rows, AnimationStyle};
use crate::key1::{decode_key1_words, KeyframesBlob};
use crate::output::{apply_overrides, bytes_to_words, words_to_bytes};
use crate::sample::{AnimOverrides, SampleContext};
use crate::style_row::{decode_style_row, STYLE_STRIDE_WORDS};
use crate::transition::{
    apply_transition_overrides, capture_computed, TransitionRegistry,
};
use crate::tree::decode_nodes;
use crate::{
    STATUS_INTERNAL_ERROR, STATUS_INVALID_ARGUMENT, STATUS_INVALID_KEYFRAMES,
    STATUS_INVALID_SIDE_TABLES, STATUS_INVALID_STYLE_ROWS, STATUS_INVALID_TREE, STATUS_OK,
    STATUS_SIDE_TABLES_NOT_SET, MAX_UST1_WORDS,
};

pub const SAMPLE_FLAG_ANIMATIONS: u32 = 1 << 0;
pub const SAMPLE_FLAG_TRANSITIONS: u32 = 1 << 1;
/// Opt-in `anim-v2` extension: the node table carries an `ANC1` context
/// header (viewport / rootFontSize / startMs / per-record pause elapsed).
#[cfg(feature = "anim-v2")]
pub const SAMPLE_FLAG_CONTEXT: u32 = 1 << 2;
/// Opt-in `anim-v2` extension: append the `ANM1` metadata block after the
/// sampled style rows (override masks, transition counters, active tracks).
#[cfg(feature = "anim-v2")]
pub const SAMPLE_FLAG_METADATA: u32 = 1 << 3;
#[cfg(feature = "anim-v2")]
pub const SAMPLE_FLAGS_KNOWN: u32 =
    SAMPLE_FLAG_ANIMATIONS | SAMPLE_FLAG_TRANSITIONS | SAMPLE_FLAG_CONTEXT | SAMPLE_FLAG_METADATA;
#[cfg(not(feature = "anim-v2"))]
pub const SAMPLE_FLAGS_KNOWN: u32 = SAMPLE_FLAG_ANIMATIONS | SAMPLE_FLAG_TRANSITIONS;

#[derive(Debug, Default)]
pub struct KernelSession {
    side_tables: Option<Ust1Document>,
    animation_rows: Vec<AnimationStyle>,
    keyframes: Option<KeyframesBlob>,
    registry: TransitionRegistry,
    /// Sampled 128-word rows, optionally followed by the `ANM1` metadata
    /// block when `SAMPLE_FLAG_METADATA` (feature `anim-v2`) is set.
    styles_out: Vec<u32>,
    styles_count: u32,
    side_tables_out: Vec<u32>,
    last_status: u32,
}

impl KernelSession {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn last_status(&self) -> u32 {
        self.last_status
    }

    /// Record an ABI-level argument error on the session without touching
    /// side tables or outputs.
    pub fn record_status(&mut self, code: u32) -> u32 {
        self.last_status = code;
        code
    }

    /// Decode + validate a UST1 v1 non-canonical stream. Rejects canonical
    /// streams, semantically invalid animation rows, and documents that
    /// cannot be deterministically re-encoded (needed for output side tables).
    pub fn set_side_tables_bytes(&mut self, bytes: &[u8]) -> u32 {
        let decoded = match audit_ust1::decode_with_header(bytes) {
            Ok(d) => d,
            Err(_) => {
                self.last_status = STATUS_INVALID_SIDE_TABLES;
                return self.last_status;
            }
        };
        if decoded.header.is_canonical() {
            self.last_status = STATUS_INVALID_SIDE_TABLES;
            return self.last_status;
        }
        let animation_rows = match decode_all_animation_rows(&decoded.document) {
            Ok(rows) => rows,
            Err(_) => {
                self.last_status = STATUS_INVALID_SIDE_TABLES;
                return self.last_status;
            }
        };
        // The output side-table stream re-encodes this document when a
        // transform/shadow override is produced; verify re-encodability now
        // so sampling never fails on the input round-trip.
        if audit_ust1::encode(&decoded.document).is_err() {
            self.last_status = STATUS_INVALID_SIDE_TABLES;
            return self.last_status;
        }
        self.side_tables = Some(decoded.document);
        self.animation_rows = animation_rows;
        self.styles_out.clear();
        self.styles_count = 0;
        self.side_tables_out.clear();
        self.last_status = STATUS_OK;
        self.last_status
    }

    pub fn set_side_tables_words(&mut self, words: &[u32]) -> u32 {
        if words.len() > MAX_UST1_WORDS as usize {
            self.last_status = STATUS_INVALID_ARGUMENT;
            return self.last_status;
        }
        let bytes = words_to_bytes(words);
        self.set_side_tables_bytes(&bytes)
    }

    pub fn set_keyframes_words(&mut self, words: &[u32]) -> u32 {
        match decode_key1_words(words) {
            Ok(blob) => {
                self.keyframes = Some(blob);
                self.styles_out.clear();
                self.styles_count = 0;
                self.side_tables_out.clear();
                self.last_status = STATUS_OK;
            }
            Err(_) => {
                self.last_status = STATUS_INVALID_KEYFRAMES;
            }
        }
        self.last_status
    }

    /// Sample all node rows at `time_ms` (startMs 0 by default).
    ///
    /// `styles` is a flat table of 128-word StyleRecord v2 rows; `nodes` is a
    /// flat table of 8-word AnimNodeRow records; `flags` bit0 enables CSS
    /// animations, bit1 enables CSS transitions (stateful registry).
    ///
    /// With the opt-in `anim-v2` feature, `flags` bit2 (`SAMPLE_FLAG_CONTEXT`)
    /// makes `nodes` an `ANC1` context table (16-word header + AnimNodeRows +
    /// optional pause elapsed entries) and bit3 (`SAMPLE_FLAG_METADATA`)
    /// appends an `ANM1` metadata block after the sampled rows. Without the
    /// feature bits 2..31 stay rejected with `STATUS_INVALID_ARGUMENT`.
    pub fn sample(&mut self, time_ms: f64, styles: &[u32], nodes: &[u32], flags: u32) -> u32 {
        let fail = |sess: &mut KernelSession, code: u32| -> u32 {
            sess.last_status = code;
            code
        };
        if flags & !SAMPLE_FLAGS_KNOWN != 0 {
            return fail(self, STATUS_INVALID_ARGUMENT);
        }
        if !time_ms.is_finite() {
            return fail(self, STATUS_INVALID_ARGUMENT);
        }
        if styles.len() % STYLE_STRIDE_WORDS != 0 || nodes.len() % crate::tree::ANIM_NODE_STRIDE_U32 != 0 {
            return fail(self, STATUS_INVALID_ARGUMENT);
        }
        let doc = match &self.side_tables {
            Some(d) => d,
            None => return fail(self, STATUS_SIDE_TABLES_NOT_SET),
        };
        let style_row_count = styles.len() / STYLE_STRIDE_WORDS;
        #[cfg(feature = "anim-v2")]
        let metadata_flag = flags & SAMPLE_FLAG_METADATA != 0;
        #[cfg(feature = "anim-v2")]
        let (context, node_words) = if flags & SAMPLE_FLAG_CONTEXT != 0 {
            match crate::extension::parse_context_table(nodes) {
                Ok(decoded) => (decoded.context, decoded.node_words),
                Err(_) => return fail(self, STATUS_INVALID_ARGUMENT),
            }
        } else {
            (SampleContext::default(), nodes)
        };
        #[cfg(not(feature = "anim-v2"))]
        let (context, node_words) = (SampleContext::default(), nodes);
        let node_list = match decode_nodes(node_words, style_row_count) {
            Ok(n) => n,
            Err(_) => return fail(self, STATUS_INVALID_TREE),
        };
        #[cfg(feature = "anim-v2")]
        let mut pause_by_node: Vec<Vec<(u32, f64)>> = vec![Vec::new(); node_list.len()];
        #[cfg(feature = "anim-v2")]
        for entry in &context.pause_elapsed {
            pause_by_node[entry.node_row as usize].push((entry.record_index, entry.elapsed_ms));
        }
        let now_ms = time_ms - context.start_ms;
        let transitions_enabled = flags & SAMPLE_FLAG_TRANSITIONS != 0;
        // Snapshot the persistent transition registry: any later failure
        // (style row decode, override application, side-table re-encode)
        // discards the scratch copy so a failed call mutates nothing but
        // `last_status`.
        let mut registry = if transitions_enabled {
            self.registry.clone()
        } else {
            TransitionRegistry::new()
        };
        if node_list.is_empty() {
            // Empty tree: valid, zero output rows/words (a metadata block is
            // still emitted when requested: a 16-word header with nodeCount 0).
            if transitions_enabled {
                let seen: BTreeSet<i32> = BTreeSet::new();
                registry.prune_by_node_ids(&seen);
                self.registry = registry;
            }
            #[cfg(feature = "anim-v2")]
            if metadata_flag {
                self.styles_out = crate::extension::encode_metadata_block(&[]);
            } else {
                self.styles_out.clear();
            }
            #[cfg(not(feature = "anim-v2"))]
            self.styles_out.clear();
            self.styles_count = 0;
            self.side_tables_out.clear();
            self.last_status = STATUS_OK;
            return STATUS_OK;
        }

        let mut out_doc = doc.clone();
        let mut out_styles: Vec<u32> = Vec::with_capacity(node_list.len() * STYLE_STRIDE_WORDS);
        let mut dirty = false;
        let mut visited: BTreeSet<i32> = BTreeSet::new();
        #[cfg(feature = "anim-v2")]
        let mut node_metas: Vec<crate::extension::NodeVisitMeta> = if metadata_flag {
            Vec::with_capacity(node_list.len())
        } else {
            Vec::new()
        };
        for (node_index, node) in node_list.iter().enumerate() {
            #[cfg(not(feature = "anim-v2"))]
            let _ = node_index;
            let row_start = node.style_row as usize * STYLE_STRIDE_WORDS;
            let mut row = [0u32; STYLE_STRIDE_WORDS];
            row.copy_from_slice(&styles[row_start..row_start + STYLE_STRIDE_WORDS]);
            let static_style = match decode_style_row(&row, doc) {
                Ok(s) => s,
                Err(_) => return fail(self, STATUS_INVALID_STYLE_ROWS),
            };
            #[cfg(feature = "anim-v2")]
            let record_elapsed: Vec<Option<f64>> = {
                let entries = &pause_by_node[node_index];
                if entries.is_empty() {
                    Vec::new()
                } else {
                    let anim_ref = match static_style.animation_ref {
                        Some(r) => r,
                        None => return fail(self, STATUS_INVALID_ARGUMENT),
                    };
                    let anim_count = self.animation_rows[(anim_ref - 1) as usize].animations.len();
                    let mut elapsed: Vec<Option<f64>> = vec![None; anim_count];
                    for &(record_index, ms) in entries {
                        if record_index as usize >= anim_count {
                            return fail(self, STATUS_INVALID_ARGUMENT);
                        }
                        elapsed[record_index as usize] = Some(ms);
                    }
                    elapsed
                }
            };
            let mut overrides = AnimOverrides::default();
            if flags & SAMPLE_FLAG_ANIMATIONS != 0 {
                if let Some(anim_ref) = static_style.animation_ref {
                    let anim_style = &self.animation_rows[(anim_ref - 1) as usize];
                    #[cfg(feature = "anim-v2")]
                    let sampled = crate::sample::sample_animations_with_context(
                        anim_style,
                        self.keyframes.as_ref(),
                        time_ms,
                        &static_style,
                        &context,
                        &record_elapsed,
                    );
                    #[cfg(not(feature = "anim-v2"))]
                    let sampled = crate::sample::sample_animations(
                        anim_style,
                        self.keyframes.as_ref(),
                        time_ms,
                        &static_style,
                    );
                    if let Some(ov) = sampled {
                        overrides = ov;
                    }
                }
            }
            #[cfg(feature = "anim-v2")]
            let mut advance = crate::transition::AdvanceResult::default();
            if transitions_enabled {
                let computed = capture_computed(&static_style);
                let records = static_style
                    .animation_ref
                    .map(|r| self.animation_rows[(r - 1) as usize].transitions.as_slice());
                #[cfg(feature = "anim-v2")]
                {
                    advance = registry.advance((node.node_id, node.pseudo), &computed, records, now_ms);
                    if !advance.overrides.is_empty() {
                        apply_transition_overrides(&mut overrides, &advance.overrides);
                    }
                }
                #[cfg(not(feature = "anim-v2"))]
                {
                    let advance = registry.advance((node.node_id, node.pseudo), &computed, records, now_ms);
                    if !advance.overrides.is_empty() {
                        apply_transition_overrides(&mut overrides, &advance.overrides);
                    }
                }
            }
            let out_row = match apply_overrides(&row, &static_style, &overrides, &mut out_doc, &mut dirty) {
                Ok(r) => r,
                Err(_) => return fail(self, STATUS_INTERNAL_ERROR),
            };
            #[cfg(feature = "anim-v2")]
            if metadata_flag {
                let tracks = if transitions_enabled {
                    registry.tracks_snapshot((node.node_id, node.pseudo))
                } else {
                    Vec::new()
                };
                node_metas.push(crate::extension::NodeVisitMeta {
                    node_id: node.node_id,
                    pseudo: node.pseudo,
                    override_mask: crate::extension::overrides_mask(&overrides),
                    transition_mask: crate::extension::transition_overrides_mask(&advance.overrides),
                    started_count: advance.started_count,
                    retargeted_count: advance.retargeted_count,
                    settled_count: advance.settled_count,
                    track_count: advance.track_count,
                    running_count: advance.running_count,
                    tracks,
                });
            }
            out_styles.extend_from_slice(&out_row);
            visited.insert(node.node_id);
        }
        if transitions_enabled {
            registry.prune_by_node_ids(&visited);
        }
        #[cfg(feature = "anim-v2")]
        if metadata_flag {
            out_styles.extend_from_slice(&crate::extension::encode_metadata_block(&node_metas));
        }
        let side_words: Vec<u32> = if dirty {
            let bytes = match audit_ust1::encode(&out_doc) {
                Ok(b) => b,
                Err(_) => return fail(self, STATUS_INTERNAL_ERROR),
            };
            bytes_to_words(&bytes)
        } else {
            Vec::new()
        };
        if transitions_enabled {
            self.registry = registry;
        }
        self.styles_out = out_styles;
        self.styles_count = node_list.len() as u32;
        self.side_tables_out = side_words;
        self.last_status = STATUS_OK;
        STATUS_OK
    }

    /// Sampled output words: `styles_count() * 128` style rows, optionally
    /// followed by the `ANM1` metadata block when `SAMPLE_FLAG_METADATA`
    /// (feature `anim-v2`) was passed.
    pub fn styles_out(&self) -> &[u32] {
        &self.styles_out
    }

    /// Number of sampled 128-word style rows (AnimNodeRow count).
    pub fn styles_count(&self) -> u32 {
        self.styles_count
    }

    pub fn side_tables_out(&self) -> &[u32] {
        &self.side_tables_out
    }

    pub fn side_tables_word_count(&self) -> u32 {
        self.side_tables_out.len() as u32
    }

    pub fn registry(&self) -> &TransitionRegistry {
        &self.registry
    }
}
