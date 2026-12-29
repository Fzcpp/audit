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
use crate::sample::{sample_animations, AnimOverrides};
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
pub const SAMPLE_FLAGS_KNOWN: u32 = SAMPLE_FLAG_ANIMATIONS | SAMPLE_FLAG_TRANSITIONS;

#[derive(Debug, Default)]
pub struct KernelSession {
    side_tables: Option<Ust1Document>,
    animation_rows: Vec<AnimationStyle>,
    keyframes: Option<KeyframesBlob>,
    registry: TransitionRegistry,
    styles_out: Vec<u32>,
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
                self.side_tables_out.clear();
                self.last_status = STATUS_OK;
            }
            Err(_) => {
                self.last_status = STATUS_INVALID_KEYFRAMES;
            }
        }
        self.last_status
    }

    /// Sample all node rows at `time_ms` (startMs 0).
    ///
    /// `styles` is a flat table of 128-word StyleRecord v2 rows; `nodes` is a
    /// flat table of 8-word AnimNodeRow records; `flags` bit0 enables CSS
    /// animations, bit1 enables CSS transitions (stateful registry).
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
        let node_list = match decode_nodes(nodes, style_row_count) {
            Ok(n) => n,
            Err(_) => return fail(self, STATUS_INVALID_TREE),
        };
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
            // Empty tree: valid, zero output rows/words.
            if transitions_enabled {
                let seen: BTreeSet<i32> = BTreeSet::new();
                registry.prune_by_node_ids(&seen);
                self.registry = registry;
            }
            self.styles_out.clear();
            self.side_tables_out.clear();
            self.last_status = STATUS_OK;
            return STATUS_OK;
        }

        let mut out_doc = doc.clone();
        let mut out_styles: Vec<u32> = Vec::with_capacity(node_list.len() * STYLE_STRIDE_WORDS);
        let mut dirty = false;
        let mut visited: BTreeSet<i32> = BTreeSet::new();
        for node in &node_list {
            let row_start = node.style_row as usize * STYLE_STRIDE_WORDS;
            let mut row = [0u32; STYLE_STRIDE_WORDS];
            row.copy_from_slice(&styles[row_start..row_start + STYLE_STRIDE_WORDS]);
            let static_style = match decode_style_row(&row, doc) {
                Ok(s) => s,
                Err(_) => return fail(self, STATUS_INVALID_STYLE_ROWS),
            };
            let mut overrides = AnimOverrides::default();
            if flags & SAMPLE_FLAG_ANIMATIONS != 0 {
                if let Some(anim_ref) = static_style.animation_ref {
                    let anim_style = &self.animation_rows[(anim_ref - 1) as usize];
                    if let Some(ov) = sample_animations(
                        anim_style,
                        self.keyframes.as_ref(),
                        time_ms,
                        &static_style,
                    ) {
                        overrides = ov;
                    }
                }
            }
            if transitions_enabled {
                let computed = capture_computed(&static_style);
                let records = static_style
                    .animation_ref
                    .map(|r| self.animation_rows[(r - 1) as usize].transitions.as_slice());
                let advance = registry.advance(
                    (node.node_id, node.pseudo),
                    &computed,
                    records,
                    time_ms,
                );
                if !advance.overrides.is_empty() {
                    apply_transition_overrides(&mut overrides, &advance.overrides);
                }
            }
            let out_row = match apply_overrides(&row, &static_style, &overrides, &mut out_doc, &mut dirty) {
                Ok(r) => r,
                Err(_) => return fail(self, STATUS_INTERNAL_ERROR),
            };
            out_styles.extend_from_slice(&out_row);
            visited.insert(node.node_id);
        }
        if transitions_enabled {
            registry.prune_by_node_ids(&visited);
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
        self.side_tables_out = side_words;
        self.last_status = STATUS_OK;
        STATUS_OK
    }

    pub fn styles_out(&self) -> &[u32] {
        &self.styles_out
    }

    pub fn styles_count(&self) -> u32 {
        (self.styles_out.len() / STYLE_STRIDE_WORDS) as u32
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
