//! Audit core ABI v2 Phase 5 hit-test kernel (M201, standalone slice).
//!
//! Pure-Rust, dependency-free implementation of the `air_hit_*` namespace
//! designed in M199 §4: an atomic HIT1 scene decoder/validator plus the
//! hit-test traversal ported from the unique M194 canonical JS oracle
//! (`src/air-input/hit-test.mjs`, which re-exports through
//! `src/air-vnode/hit-test.mjs`).
//!
//! The crate is deliberately standalone: it is not linked into
//! `crates/audit-core` yet and keeps 0 imports. The `wasm-abi` feature
//! (default on) compiles the eleven `#[no_mangle]` `air_hit_*` exports for
//! standalone cross-language parity; linking the rlib later into the core
//! with `default-features = false` leaks zero extra exports into the v1
//! module until the core ABI v2 cutover turns the feature on.
//!
//! `ABI.md` is the contract: export signatures, typed status codes, the HIT1
//! blob layout (16-word header, 16-u32 `HitNodeRow`, 16-u32 `HitBoxRow`,
//! 128-u32 StyleRecord v2 style rows, 20-u32 render-compatible transform
//! rows), validation rules and the ported hit-test semantics.
//!
//! Ported semantics (M194 `air-input/hit-test.mjs`): `display: none` subtree
//! pruning, `display: contents` boxless pass-through, computed
//! `pointer-events` / `visibility` values with no-style inheritance,
//! `[hidden]` / hidden-input pruning, `clipRect` intersection, per-axis
//! `overflow` clipping with `absolute` containing-block escape and `fixed`
//! escape without a transformed ancestor, exact inverse-transform quad tests
//! with singular-matrix rejection, rounded-rect containment with CSS global
//! overlap scaling, multi-rect boxes, stacking keys `[layer, zIndex, order]`
//! with stacking-context isolation, text-to-nearest-element targets, and
//! topmost-first `collectAll` plus ancestor `path` outputs.

#![deny(unsafe_code)]

pub mod core_embed;
pub mod geometry;
pub mod hit1;
pub mod query;
pub mod style;
pub mod transform;
#[cfg(feature = "wasm-abi")]
#[allow(unsafe_code)]
pub mod wasm_abi;

/// Namespace ABI version returned by `air_hit_abi_version` (core ABI v2
/// Phase 5, namespace ABI 1 per M199 §4).
pub const AIR_HIT_ABI_VERSION: u32 = 1;

// Status codes shared by `air_hit_set_scene`, `air_hit_test`,
// `air_hit_session_free` and `air_hit_last_status`.
/// Operation completed successfully.
pub const STATUS_OK: u32 = 0;
/// Handle 0, a freed handle, or a handle never issued by `session_new`.
pub const STATUS_INVALID_HANDLE: u32 = 1;
/// Bad test flags (bits 1..31), null/misaligned/out-of-memory pointer, or an
/// out-of-range `word_count` argument.
pub const STATUS_INVALID_ARGUMENT: u32 = 2;
/// `air_hit_test` called on a session with no successfully decoded scene.
pub const STATUS_NO_SCENE: u32 = 3;
/// `air_hit_test` point coordinate is NaN or infinite.
pub const STATUS_NON_FINITE_POINT: u32 = 4;
/// HIT1 word 0 is not `0x31544948` ("HIT1").
pub const STATUS_HIT1_BAD_MAGIC: u32 = 10;
/// HIT1 word 1 is not version 1.
pub const STATUS_HIT1_BAD_VERSION: u32 = 11;
/// Unknown HIT1 header flag bits or transform-presence flag mismatch.
pub const STATUS_HIT1_BAD_FLAGS: u32 = 12;
/// Header/word-count mismatch, reserved header words, or section
/// offset/stride/overlap/bounds violations.
pub const STATUS_HIT1_BAD_LAYOUT: u32 = 13;
/// Counts over hard limits (nodes > 1,000,000, box_count > 64) or row
/// references (parent/child/style/box/transform/box coverage) out of range.
pub const STATUS_HIT1_OUT_OF_RANGE: u32 = 14;
/// Structurally invalid row payload: reserved words, unknown enum/flags,
/// kind/flag mismatch, tree/CSR inconsistency, invalid style/transform row
/// fields, negative box dimensions.
pub const STATUS_HIT1_BAD_ROW: u32 = 15;
/// Non-finite or overflowing geometry: box/clip/radius/transform values.
pub const STATUS_HIT1_NON_FINITE_GEOMETRY: u32 = 16;

/// HIT1 magic word 0: ASCII "HIT1" little-endian (`"HIT1"`).
pub const HIT1_MAGIC: u32 = 0x3154_4948;
/// HIT1 blob version accepted by this kernel.
pub const HIT1_VERSION: u32 = 1;

/// HIT1 header length in u32 words.
pub const HIT1_HEADER_WORDS: usize = 16;
/// `HitNodeRow` stride in u32 words (64 B).
pub const HIT1_NODE_STRIDE_U32: usize = 16;
/// `HitBoxRow` stride in u32 words (64 B).
pub const HIT1_BOX_STRIDE_U32: usize = 16;
/// StyleRecord v2 row stride in u32 words (512 B).
pub const HIT1_STYLE_STRIDE_U32: usize = 128;
/// Transform row stride in u32 words (80 B), identical to render transforms.
pub const HIT1_TRANSFORM_STRIDE_U32: usize = 20;

/// Sentinel for absent style/transform/box references (`AUX_NONE`).
pub const HIT1_AUX_NONE: u32 = 0xffff_ffff;

/// Header flag bit 0: transform section present (`transformCount > 0`).
pub const HIT1_FLAG_HAS_TRANSFORMS: u32 = 1;

/// Hard per-node box cap (fail closed above 64).
pub const HIT1_MAX_BOXES_PER_NODE: u32 = 64;
/// Hard node-count cap (matches the JS `MAX_VISITED` budget).
pub const HIT1_MAX_NODES: usize = 1_000_000;
/// Hard scene-size cap in u32 words (64 MiB).
pub const HIT1_MAX_WORDS: usize = 16 * 1024 * 1024;
/// Hard staging/input byte cap (`HIT1_MAX_WORDS * 4`, 64 MiB).
pub const HIT1_MAX_STAGE_BYTES: u64 = (HIT1_MAX_WORDS as u64) * 4;

/// `HitNodeRow.kind`: element node.
pub const NODE_KIND_ELEMENT: u32 = 0;
/// `HitNodeRow.kind`: text node (hits resolve to the nearest element).
pub const NODE_KIND_TEXT: u32 = 1;
/// `HitNodeRow.kind`: document / fragment node (traverses children only).
pub const NODE_KIND_DOCUMENT: u32 = 2;
/// `HitNodeRow.kind`: comment node (ignored).
pub const NODE_KIND_COMMENT: u32 = 3;

/// Node flag bit 0: `[hidden]` attribute (prunes without explicit display).
pub const NODE_FLAG_HIDDEN_ATTR: u32 = 1 << 0;
/// Node flag bit 1: force `display: none` (host override).
pub const NODE_FLAG_DISPLAY_NONE: u32 = 1 << 1;
/// Node flag bit 2: force `position: fixed`.
pub const NODE_FLAG_POSITION_FIXED: u32 = 1 << 2;
/// Node flag bit 3: force `position: absolute`.
pub const NODE_FLAG_POSITION_ABSOLUTE: u32 = 1 << 3;
/// Node flag bit 4: `isolation: isolate` stacking-context marker (host).
pub const NODE_FLAG_STACKING_ISOLATION: u32 = 1 << 4;
/// Node flag bit 5: style transform / `TRANSFORM_REF` present (even if
/// identity) stacking-context marker (host).
pub const NODE_FLAG_STACKING_TRANSFORM: u32 = 1 << 5;
/// Node flag bit 6: form-control hidden input (`input[type=hidden]`).
pub const NODE_FLAG_HIDDEN_INPUT: u32 = 1 << 6;
/// Node flag bit 7: text node (must agree with `kind == 1`).
pub const NODE_FLAG_TEXT: u32 = 1 << 7;
/// All defined `HitNodeRow.flags` bits; bits 8..31 are reserved zero.
pub const NODE_FLAG_KNOWN: u32 = 0xff;

/// `HitBoxRow.flags` bit 0: `clip_x/y/w/h` carry a clip rectangle.
pub const BOX_FLAG_HAS_CLIP_RECT: u32 = 1;

/// `air_hit_test` flags bit 0: collect every hit topmost-first.
pub const TEST_FLAG_COLLECT_ALL: u32 = 1;

/// Maximum ancestor-chain depth (JS `MAX_CHAIN_DEPTH`).
pub const MAX_CHAIN_DEPTH: u32 = 256;
/// Maximum visited nodes per traversal (JS `MAX_VISITED`).
pub const MAX_VISITED: u64 = 1_000_000;

/// `i64` key component for stacking-order comparison.
pub type StackKey = [i64; 3];

/// Convert a raw f32 IEEE-754 word into an f64 (inputs are always
/// f32-widened in JS arithmetic).
#[inline]
pub fn f32_word_to_f64(word: u32) -> f64 {
    f32::from_bits(word) as f64
}

/// Canonicalize negative zero to positive zero (JS `value === 0 ? 0 : value`).
#[inline]
pub fn canon_zero(value: f64) -> f64 {
    if value == 0.0 {
        0.0
    } else {
        value
    }
}

/// Clean tiny values (`|v| < 1e-12` -> 0), matching JS `cleanEpsilon`.
#[inline]
pub fn clean_epsilon(value: f64) -> f64 {
    if !value.is_finite() {
        return value;
    }
    if value.abs() < 1e-12 {
        0.0
    } else {
        canon_zero(value)
    }
}

/// Finite-or-fallback helper.
#[inline]
pub fn finite_or(value: f64, fallback: f64) -> f64 {
    if value.is_finite() {
        value
    } else {
        fallback
    }
}
