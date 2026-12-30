//! audit-anim-kernel — animation/transition sampling kernel for core ABI v2
//! Phase 6/4d (M199 §6, M203).
//!
//! Namespace `air_anim_*`, ABI version 1, 12 exports (see `ABI.md`):
//!   air_anim_abi_version, air_anim_session_new, air_anim_session_free,
//!   air_anim_input_ensure, air_anim_set_side_tables, air_anim_set_keyframes,
//!   air_anim_sample, air_anim_styles_ptr, air_anim_styles_count,
//!   air_anim_side_tables_ptr, air_anim_side_tables_word_count,
//!   air_anim_last_status.
//!
//! The opt-in, default-off `anim-v2` Cargo feature (M279) extends the
//! existing `air_anim_sample` flags without adding exports: bit2 carries a
//! context input block (viewport / rootFontSize / startMs / per-record pause
//! elapsed) in the node table and bit3 appends a metadata output block
//! (override mask, transition counters, active track inspection) after the
//! sampled rows. With the feature off both bits stay rejected as unknown and
//! the default 12-function / 15-export surface behaves unchanged.
//!
//! Inputs:
//! - UST1 v1 non-canonical side-table stream (`audit-ust1`) whose table 8
//!   `animations` rows carry structured animation/transition entries and whose
//!   merged UTF-8 string pool carries `keyframesRef` names and transition
//!   `propertyId` names. Canonical streams are rejected fail-closed.
//! - KEY1 keyframes blob (header + KeyframeRow + StopRow + string pool).
//! - 128-word StyleRecord v2 rows (rev 0/1/2) and 8-word AnimNodeRow trees.
//!
//! Semantics are ports of the production JS oracle in
//! `src/air-runtime/render-plan.mjs`:
//! `sampleAnimatedStyle` (animations are pure per-time sampling with
//! delay/iteration/direction/fill/paused, per-segment easing, premultiplied
//! color mixes, shadow/text-shadow/radius/visibility/border-style discrete
//! rules and the two-pass `currentColor` evaluation),
//! `sampleTransitionTrack` / `createTransitionRegistry` (stateful per
//! `(node_id, pseudo)` registry with retarget/settle and node-id pruning).
//!
//! CSS value parsing is NOT duplicated here: [`values`] includes the
//! audit-style-kernel parser source (`crates/audit-style-kernel/src/values.rs`)
//! by path, reusing every color/length/shadow/transform/animation shorthand
//! rule against the JS `src/air-style/values.mjs` oracle. A path dependency on
//! the style kernel crate would pull its 15 `air_style_*` `#[no_mangle]`
//! exports into this crate's standalone wasm cdylib; including the parser
//! source keeps this namespace's export surface exactly 12 functions while
//! sharing one parser implementation (a future shared `audit-css-values` crate
//! can replace the path include without behaviour changes).

#[path = "../../audit-style-kernel/src/values.rs"]
pub mod values;

// M236 moved grid shorthand expansion (`grid-column` / `grid-row` /
// `grid-area` / `grid-template`) from `values.rs` into `grid.rs`, which
// `values.rs` calls as `crate::grid::*`; include it next to `values` so the
// shared parser tree compiles in this crate too (grid.rs only uses
// `crate::values`).
#[path = "../../audit-style-kernel/src/grid.rs"]
pub mod grid;

// M272 added `contract.rs` (StyleRecord v2/v1 constants + keyword lookup);
// `values.rs` now calls `crate::contract::lookup(crate::contract::V2_*)`,
// so include it next to `values`/`grid` to keep the shared parser tree
// compiling in this crate too (contract.rs is self-contained, no deps).
#[path = "../../audit-style-kernel/src/contract.rs"]
pub mod contract;

pub mod anim;
pub mod core_embed;
pub mod easing;
#[cfg(feature = "anim-v2")]
pub mod extension;
pub mod key1;
pub mod output;
pub mod sample;
pub mod session;
pub mod style_row;
pub mod transition;
pub mod tree;
#[cfg(feature = "wasm-abi")]
pub mod wasm_abi;

/// Namespace ABI version returned by `air_anim_abi_version`.
pub const ABI_VERSION: u32 = 1;

/// Capability bit reserved for this namespace in core ABI v2 (`CAP_ANIM`).
pub const CAP_ANIM: u32 = 0x400;

/// Status codes returned by the `air_anim_*` exports and stored in
/// `air_anim_last_status`.
pub const STATUS_OK: u32 = 0;
/// Unknown/zero session handle.
pub const STATUS_INVALID_HANDLE: u32 = 1;
/// Malformed argument: bad flags, non-finite time, misaligned pointer/length,
/// null pointer with non-zero length, out-of-bounds wasm memory range, or a
/// count that is not a multiple of the row stride.
pub const STATUS_INVALID_ARGUMENT: u32 = 2;
/// `air_anim_sample` was called before `air_anim_set_side_tables` succeeded.
pub const STATUS_SIDE_TABLES_NOT_SET: u32 = 3;
/// UST1 stream rejected fail-closed (bad magic/version/checksum/rows,
/// canonical flag set, or a semantically invalid `animations` row).
pub const STATUS_INVALID_SIDE_TABLES: u32 = 4;
/// KEY1 blob rejected fail-closed (magic/version/flags/offsets/overlap/refs/
/// UTF-8/duplicate strings or keyframes/offset range/declaration syntax).
pub const STATUS_INVALID_KEYFRAMES: u32 = 5;
/// 128-word StyleRecord v2 row rejected fail-closed (schema rev, reserved
/// words, enum/kind range, non-finite paint values, out-of-range side refs).
pub const STATUS_INVALID_STYLE_ROWS: u32 = 6;
/// 8-word AnimNodeRow table rejected fail-closed (stride, parent/child/
/// style-row/pseudo bounds, cycle, reserved/flags non-zero).
pub const STATUS_INVALID_TREE: u32 = 7;
/// Internal failure (e.g. re-encoding the output UST1 side tables).
pub const STATUS_INTERNAL_ERROR: u32 = 8;

/// Hard cap for the per-namespace input staging buffer (64 MiB).
pub const MAX_STAGE_BYTES: u32 = 64 * 1024 * 1024;

/// Hard cap for a UST1 word stream accepted by `set_side_tables` (64 MiB).
pub const MAX_UST1_WORDS: u32 = 16 * 1024 * 1024;
