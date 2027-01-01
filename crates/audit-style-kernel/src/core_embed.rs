//! Safe embedding API for linking the style kernel as an rlib into
//! `crates/audit-core` (and for native Rust callers).
//!
//! The standalone wasm ABI (`crate::abi`) exposes 15 `air_style_*` functions
//! over linear memory (17 with the default-off `abi-v3` handoff-producer
//! feature, which adds `air_style_publish_segments` and
//! `air_style_segment_id`; 18 with the default-off `content-info` feature,
//! which adds `air_style_content_count`, `air_style_content_ptr` and
//! `air_style_content_len`; 23 with the default-off `selector-parse` feature,
//! which adds the 8 `air_style_selector_*` VNODE-1a parser exports; see
//! [`ABI_FUNCTION_EXPORTS`] for the exact per-feature list). When this crate is linked into `audit-core`
//! as an rlib, those `#[no_mangle]` symbols are folded into the embedding
//! cdylib and share its single memory. All mutable state lives in crate-local
//! thread-local state (the `SESSIONS` `RefCell` and the `audit-arena`
//! singleton's Style slot; see `abi`), so linking cannot introduce duplicate
//! or aliasing global symbols; on the single-threaded `wasm32-unknown-unknown`
//! target the semantics match the prior global state.
//!
//! Embedders should call [`init`] once at startup (idempotent). [`force_link`]
//! keeps every ABI entry point referenced so the linker retains the exported
//! symbols in the embedding cdylib. The helpers below mirror the ABI status
//! contract without raw pointers and return owned data, so they can be
//! interleaved across sessions; [`KernelSession`] is the fully session-owned
//! reentrant API for Rust callers that do not need handle indirection.

pub use crate::KernelSession;
pub use crate::{
    ABI_VERSION, STATUS_BAD_HANDLE, STATUS_HANDOFF_ERROR_BASE, STATUS_INPUT_MISALIGNED,
    STATUS_OK, STATUS_OUT_OF_BOUNDS, STATUS_OUTPUT_GENERATION_OVERFLOW, STATUS_OUTPUT_NOT_RESOLVED,
    STATUS_RULES_NOT_SET, STATUS_TREE_NOT_SET, TREE_ERROR_BASE,
};

use crate::abi;

/// Number of `air_style_*` functions exported by the standalone wasm module
/// for the active Cargo feature set (default 15; `content-info` +3;
/// `abi-v3` +2; `selector-parse` +8; `selector-query` +5; `values-parse`
/// +11; `inline-parse` +11; `clip-geometry-box` +2; `values-parse-ext` +9;
/// `inline-parse-ext` +3; `computed-extras` +8). The other 3 module exports
/// (`memory`, `__data_end`, `__heap_base`) are emitted by the wasm linker.
pub const ABI_FUNCTION_EXPORT_COUNT: usize = 15
    + if cfg!(feature = "content-info") { 3 } else { 0 }
    + if cfg!(feature = "abi-v3") { 2 } else { 0 }
    + if cfg!(feature = "selector-parse") { 8 } else { 0 }
    + if cfg!(feature = "selector-query") { 5 } else { 0 }
    + if cfg!(feature = "values-parse") { 11 } else { 0 }
    + if cfg!(feature = "inline-parse") { 11 } else { 0 }
    + if cfg!(feature = "clip-geometry-box") { 2 } else { 0 }
    + if cfg!(feature = "values-parse-ext") { 33 } else { 0 }
    + if cfg!(feature = "inline-parse-ext") { 3 } else { 0 }
    + if cfg!(feature = "computed-extras") { 8 } else { 0 }
    + if cfg!(feature = "svg-paint") { 3 } else { 0 };

const fn build_abi_function_exports<const N: usize>() -> [&'static str; N] {
    const BASE: [&'static str; 15] = [
        "air_style_abi_version",
        "air_style_session_new",
        "air_style_session_free",
        "air_style_input_ensure",
        "air_style_input_ptr",
        "air_style_register_rules",
        "air_style_set_tree",
        "air_style_resolve",
        "air_style_node_count",
        "air_style_styles_ptr",
        "air_style_errors_ptr",
        "air_style_recomputed_count",
        "air_style_side_bytes_ptr",
        "air_style_side_bytes_len",
        "air_style_side_row_count",
    ];
    const CONTENT: [&'static str; 3] = [
        "air_style_content_count",
        "air_style_content_ptr",
        "air_style_content_len",
    ];
    const HANDOFF: [&'static str; 2] = ["air_style_publish_segments", "air_style_segment_id"];
    const SELECTOR: [&'static str; 8] = [
        "air_style_selector_abi_version",
        "air_style_selector_parse",
        "air_style_selector_program_ptr",
        "air_style_selector_program_len",
        "air_style_selector_error_code",
        "air_style_selector_error_position",
        "air_style_selector_error_message_ptr",
        "air_style_selector_error_message_len",
    ];
    const SELECTOR_QUERY: [&'static str; 5] = [
        "air_style_selector_query_abi_version",
        "air_style_selector_query_program_ensure",
        "air_style_selector_query",
        "air_style_selector_query_result_count",
        "air_style_selector_query_result_ptr",
    ];
    const VALUES_PARSE: [&'static str; 11] = [
        "air_style_value_abi_version",
        "air_style_value_parse_length",
        "air_style_value_parse_color",
        "air_style_value_parse_filter",
        "air_style_value_parse_transform",
        "air_style_value_result_ptr",
        "air_style_value_result_count",
        "air_style_value_result_stride",
        "air_style_value_text_ptr",
        "air_style_value_text_len",
        "air_style_value_error_code",
    ];
    const INLINE_PARSE: [&'static str; 11] = [
        "air_style_inline_abi_version",
        "air_style_inline_parse_css_text",
        "air_style_inline_set_property",
        "air_style_inline_validate_longhand",
        "air_style_inline_is_dynamic",
        "air_style_inline_entry_count",
        "air_style_inline_entry_stride_u32",
        "air_style_inline_entry_ptr",
        "air_style_inline_text_pool_ptr",
        "air_style_inline_text_pool_len",
        "air_style_inline_error_code",
    ];
    const CLIP_GEOMETRY_BOX: [&'static str; 2] = [
        "air_style_clip_refbox_map_len",
        "air_style_clip_refbox_map_ptr",
    ];
    const VALUES_PARSE_EXT: [&'static str; 33] = [
        "air_style_value_parse_shadow_list",
        "air_style_value_parse_font_style",
        "air_style_value_parse_gradient",
        "air_style_value_parse_object_position",
        "air_style_value_parse_background_position",
        "air_style_value_parse_background_size",
        "air_style_value_parse_clip_path",
        "air_style_value_parse_animation_shorthand",
        "air_style_value_parse_transition_shorthand",
        "air_style_value_evaluate_calc",
        "air_style_value_resolve_length",
        "air_style_value_resolve_vars",
        "air_style_value_expand_shorthand",
        "air_style_value_decompose_affine_percent_calc",
        "air_style_value_parse_background_image_layers",
        "air_style_value_parse_keyframes",
        "air_style_value_resolve_clip_path",
        "air_style_value_serialize_animation_shorthand",
        "air_style_value_serialize_transition_shorthand",
        "air_style_value_evaluate_timing_function",
        "air_style_value_sample_animation_progress",
        "air_style_value_is_valid_mix_blend_mode",
        "air_style_value_is_valid_isolation",
        "air_style_value_is_valid_text_decoration",
        "air_style_value_normalize_grid_line",
        "air_style_value_parse_alignment_keyword",
        "air_style_value_parse_animation_longhands",
        "air_style_value_parse_transition_longhands",
        "air_style_value_parse_flex_basis",
        "air_style_value_parse_font_variant_numeric",
        "air_style_value_parse_css_content",
        "air_style_value_parse_grid_auto_flow",
        "air_style_value_parse_grid_track_list",
    ];
    const INLINE_PARSE_EXT: [&'static str; 3] = [
        "air_style_inline_serialize_entries",
        "air_style_inline_serialize_result_ptr",
        "air_style_inline_serialize_result_len",
    ];
    const COMPUTED_EXTRAS: [&'static str; 8] = [
        "air_style_extras_count",
        "air_style_extras_ptr",
        "air_style_extras_len",
        "air_style_extras_stride_u32",
        "air_style_custom_props_count",
        "air_style_custom_props_ptr",
        "air_style_custom_props_len",
        "air_style_custom_props_stride_u32",
    ];
    const SVG_PAINT: [&'static str; 3] = [
        "air_style_svg_paint_abi_version",
        "air_style_svg_paint_ptr",
        "air_style_svg_paint_len",
    ];
    let mut out = [""; N];
    let mut n = 0usize;
    let mut i = 0usize;
    while i < BASE.len() {
        out[n] = BASE[i];
        n += 1;
        i += 1;
    }
    if cfg!(feature = "content-info") {
        let mut i = 0usize;
        while i < CONTENT.len() {
            out[n] = CONTENT[i];
            n += 1;
            i += 1;
        }
    }
    if cfg!(feature = "abi-v3") {
        let mut i = 0usize;
        while i < HANDOFF.len() {
            out[n] = HANDOFF[i];
            n += 1;
            i += 1;
        }
    }
    if cfg!(feature = "selector-parse") {
        let mut i = 0usize;
        while i < SELECTOR.len() {
            out[n] = SELECTOR[i];
            n += 1;
            i += 1;
        }
    }
    if cfg!(feature = "selector-query") {
        let mut i = 0usize;
        while i < SELECTOR_QUERY.len() {
            out[n] = SELECTOR_QUERY[i];
            n += 1;
            i += 1;
        }
    }
    if cfg!(feature = "values-parse") {
        let mut i = 0usize;
        while i < VALUES_PARSE.len() {
            out[n] = VALUES_PARSE[i];
            n += 1;
            i += 1;
        }
    }
    if cfg!(feature = "inline-parse") {
        let mut i = 0usize;
        while i < INLINE_PARSE.len() {
            out[n] = INLINE_PARSE[i];
            n += 1;
            i += 1;
        }
    }
    if cfg!(feature = "clip-geometry-box") {
        let mut i = 0usize;
        while i < CLIP_GEOMETRY_BOX.len() {
            out[n] = CLIP_GEOMETRY_BOX[i];
            n += 1;
            i += 1;
        }
    }
    if cfg!(feature = "values-parse-ext") {
        let mut i = 0usize;
        while i < VALUES_PARSE_EXT.len() {
            out[n] = VALUES_PARSE_EXT[i];
            n += 1;
            i += 1;
        }
    }
    if cfg!(feature = "inline-parse-ext") {
        let mut i = 0usize;
        while i < INLINE_PARSE_EXT.len() {
            out[n] = INLINE_PARSE_EXT[i];
            n += 1;
            i += 1;
        }
    }
    if cfg!(feature = "computed-extras") {
        let mut i = 0usize;
        while i < COMPUTED_EXTRAS.len() {
            out[n] = COMPUTED_EXTRAS[i];
            n += 1;
            i += 1;
        }
    }
    if cfg!(feature = "svg-paint") {
        let mut i = 0usize;
        while i < SVG_PAINT.len() {
            out[n] = SVG_PAINT[i];
            n += 1;
            i += 1;
        }
    }
    out
}

/// Names of the `air_style_*` functions exported by the standalone wasm
/// module for the active feature set.
///
/// Default features: 15 functions (the other 3 of the 18 module exports —
/// `memory`, `__data_end`, `__heap_base` — are emitted by the wasm linker).
/// With the default-off `content-info` feature (M252): +3
/// (`air_style_content_count`, `air_style_content_ptr`,
/// `air_style_content_len`). With the default-off `abi-v3` feature (M245):
/// +2 (`air_style_publish_segments`, `air_style_segment_id`). With the
/// default-off `selector-parse` feature (M392): +8
/// (`air_style_selector_abi_version`, `air_style_selector_parse`,
/// `air_style_selector_program_ptr`, `air_style_selector_program_len`,
/// `air_style_selector_error_code`, `air_style_selector_error_position`,
/// `air_style_selector_error_message_ptr`,
/// `air_style_selector_error_message_len`). With the default-off
/// `selector-query` feature (M432, implies `selector-parse`): +5
/// (`air_style_selector_query_abi_version`,
/// `air_style_selector_query_program_ensure`, `air_style_selector_query`,
/// `air_style_selector_query_result_count`,
/// `air_style_selector_query_result_ptr`). With the default-off
/// `values-parse` feature (M489): +11 (`air_style_value_abi_version`,
/// `air_style_value_parse_length`, `air_style_value_parse_color`,
/// `air_style_value_parse_filter`, `air_style_value_parse_transform`,
/// `air_style_value_result_ptr`, `air_style_value_result_count`,
/// `air_style_value_result_stride`, `air_style_value_text_ptr`,
/// `air_style_value_text_len`, `air_style_value_error_code`). With the
/// default-off `inline-parse` feature (M501): +11
/// (`air_style_inline_abi_version`, `air_style_inline_parse_css_text`,
/// `air_style_inline_set_property`, `air_style_inline_validate_longhand`,
/// `air_style_inline_is_dynamic`, `air_style_inline_entry_count`,
/// `air_style_inline_entry_stride_u32`, `air_style_inline_entry_ptr`,
/// `air_style_inline_text_pool_ptr`, `air_style_inline_text_pool_len`,
/// `air_style_inline_error_code`). With the default-off `clip-geometry-box`
/// feature (M519): +2 (`air_style_clip_refbox_map_len`,
/// `air_style_clip_refbox_map_ptr`; the test-helper
/// `air_style_clip_parse_box_kind` probe is not part of the embed surface).
pub const ABI_FUNCTION_EXPORTS: [&'static str; ABI_FUNCTION_EXPORT_COUNT] =
    build_abi_function_exports::<ABI_FUNCTION_EXPORT_COUNT>();

/// Idempotent initialization hook for embedders.
///
/// Touches the thread-local state holder and retains the `air_style_*` ABI
/// symbols via [`force_link`]. Safe to call from every thread; each thread
/// gets its own session table and input scratch.
pub fn init() {
    abi::touch_state();
    #[cfg(feature = "values-parse")]
    abi::values_touch_state();
    #[cfg(feature = "inline-parse")]
    abi::inline_touch_state();
    #[cfg(feature = "inline-parse-ext")]
    abi::inline_ext_touch_state();
    force_link();
}

/// Keep every `#[no_mangle] air_style_*` export reachable from the linked
/// artifact. Calling [`init`] invokes this; calling it directly is also safe
/// and idempotent.
pub fn force_link() {
    let symbols: [usize; 15] = [
        abi::air_style_abi_version as *const () as usize,
        abi::air_style_session_new as *const () as usize,
        abi::air_style_session_free as *const () as usize,
        abi::air_style_input_ensure as *const () as usize,
        abi::air_style_input_ptr as *const () as usize,
        abi::air_style_register_rules as *const () as usize,
        abi::air_style_set_tree as *const () as usize,
        abi::air_style_resolve as *const () as usize,
        abi::air_style_node_count as *const () as usize,
        abi::air_style_styles_ptr as *const () as usize,
        abi::air_style_errors_ptr as *const () as usize,
        abi::air_style_recomputed_count as *const () as usize,
        abi::air_style_side_bytes_ptr as *const () as usize,
        abi::air_style_side_bytes_len as *const () as usize,
        abi::air_style_side_row_count as *const () as usize,
    ];
    let _ = core::hint::black_box(symbols);
    #[cfg(feature = "abi-v3")]
    {
        let extra: [usize; 2] = [
            abi::air_style_publish_segments as *const () as usize,
            abi::air_style_segment_id as *const () as usize,
        ];
        let _ = core::hint::black_box(extra);
    }
    #[cfg(feature = "content-info")]
    {
        let extra: [usize; 3] = [
            abi::air_style_content_count as *const () as usize,
            abi::air_style_content_ptr as *const () as usize,
            abi::air_style_content_len as *const () as usize,
        ];
        let _ = core::hint::black_box(extra);
    }
    #[cfg(feature = "selector-parse")]
    {
        let extra: [usize; 8] = [
            abi::air_style_selector_abi_version as *const () as usize,
            abi::air_style_selector_parse as *const () as usize,
            abi::air_style_selector_program_ptr as *const () as usize,
            abi::air_style_selector_program_len as *const () as usize,
            abi::air_style_selector_error_code as *const () as usize,
            abi::air_style_selector_error_position as *const () as usize,
            abi::air_style_selector_error_message_ptr as *const () as usize,
            abi::air_style_selector_error_message_len as *const () as usize,
        ];
        let _ = core::hint::black_box(extra);
    }
    #[cfg(feature = "selector-query")]
    {
        let extra: [usize; 5] = [
            abi::air_style_selector_query_abi_version as *const () as usize,
            abi::air_style_selector_query_program_ensure as *const () as usize,
            abi::air_style_selector_query as *const () as usize,
            abi::air_style_selector_query_result_count as *const () as usize,
            abi::air_style_selector_query_result_ptr as *const () as usize,
        ];
        let _ = core::hint::black_box(extra);
    }
    #[cfg(feature = "values-parse")]
    {
        let extra: [usize; 11] = [
            abi::air_style_value_abi_version as *const () as usize,
            abi::air_style_value_parse_length as *const () as usize,
            abi::air_style_value_parse_color as *const () as usize,
            abi::air_style_value_parse_filter as *const () as usize,
            abi::air_style_value_parse_transform as *const () as usize,
            abi::air_style_value_result_ptr as *const () as usize,
            abi::air_style_value_result_count as *const () as usize,
            abi::air_style_value_result_stride as *const () as usize,
            abi::air_style_value_text_ptr as *const () as usize,
            abi::air_style_value_text_len as *const () as usize,
            abi::air_style_value_error_code as *const () as usize,
        ];
        let _ = core::hint::black_box(extra);
    }
    #[cfg(feature = "inline-parse")]
    {
        let extra: [usize; 11] = [
            abi::air_style_inline_abi_version as *const () as usize,
            abi::air_style_inline_parse_css_text as *const () as usize,
            abi::air_style_inline_set_property as *const () as usize,
            abi::air_style_inline_validate_longhand as *const () as usize,
            abi::air_style_inline_is_dynamic as *const () as usize,
            abi::air_style_inline_entry_count as *const () as usize,
            abi::air_style_inline_entry_stride_u32 as *const () as usize,
            abi::air_style_inline_entry_ptr as *const () as usize,
            abi::air_style_inline_text_pool_ptr as *const () as usize,
            abi::air_style_inline_text_pool_len as *const () as usize,
            abi::air_style_inline_error_code as *const () as usize,
        ];
        let _ = core::hint::black_box(extra);
    }
    #[cfg(feature = "clip-geometry-box")]
    {
        let extra: [usize; 2] = [
            abi::air_style_clip_refbox_map_len as *const () as usize,
            abi::air_style_clip_refbox_map_ptr as *const () as usize,
        ];
        let _ = core::hint::black_box(extra);
    }
    #[cfg(feature = "values-parse-ext")]
    {
        let extra: [usize; 33] = [
            abi::air_style_value_parse_shadow_list as *const () as usize,
            abi::air_style_value_parse_font_style as *const () as usize,
            abi::air_style_value_parse_gradient as *const () as usize,
            abi::air_style_value_parse_object_position as *const () as usize,
            abi::air_style_value_parse_background_position as *const () as usize,
            abi::air_style_value_parse_background_size as *const () as usize,
            abi::air_style_value_parse_clip_path as *const () as usize,
            abi::air_style_value_parse_animation_shorthand as *const () as usize,
            abi::air_style_value_parse_transition_shorthand as *const () as usize,
            abi::air_style_value_evaluate_calc as *const () as usize,
            abi::air_style_value_resolve_length as *const () as usize,
            abi::air_style_value_resolve_vars as *const () as usize,
            abi::air_style_value_expand_shorthand as *const () as usize,
            abi::air_style_value_decompose_affine_percent_calc as *const () as usize,
            abi::air_style_value_parse_background_image_layers as *const () as usize,
            abi::air_style_value_parse_keyframes as *const () as usize,
            abi::air_style_value_resolve_clip_path as *const () as usize,
            abi::air_style_value_serialize_animation_shorthand as *const () as usize,
            abi::air_style_value_serialize_transition_shorthand as *const () as usize,
            abi::air_style_value_evaluate_timing_function as *const () as usize,
            abi::air_style_value_sample_animation_progress as *const () as usize,
            abi::air_style_value_is_valid_mix_blend_mode as *const () as usize,
            abi::air_style_value_is_valid_isolation as *const () as usize,
            abi::air_style_value_is_valid_text_decoration as *const () as usize,
            abi::air_style_value_normalize_grid_line as *const () as usize,
            abi::air_style_value_parse_alignment_keyword as *const () as usize,
            abi::air_style_value_parse_animation_longhands as *const () as usize,
            abi::air_style_value_parse_transition_longhands as *const () as usize,
            abi::air_style_value_parse_flex_basis as *const () as usize,
            abi::air_style_value_parse_font_variant_numeric as *const () as usize,
            abi::air_style_value_parse_css_content as *const () as usize,
            abi::air_style_value_parse_grid_auto_flow as *const () as usize,
            abi::air_style_value_parse_grid_track_list as *const () as usize,
        ];
        let _ = core::hint::black_box(extra);
    }
    #[cfg(feature = "inline-parse-ext")]
    {
        let extra: [usize; 3] = [
            abi::air_style_inline_serialize_entries as *const () as usize,
            abi::air_style_inline_serialize_result_ptr as *const () as usize,
            abi::air_style_inline_serialize_result_len as *const () as usize,
        ];
        let _ = core::hint::black_box(extra);
    }
    #[cfg(feature = "computed-extras")]
    {
        let extra: [usize; 8] = [
            abi::air_style_extras_count as *const () as usize,
            abi::air_style_extras_ptr as *const () as usize,
            abi::air_style_extras_len as *const () as usize,
            abi::air_style_extras_stride_u32 as *const () as usize,
            abi::air_style_custom_props_count as *const () as usize,
            abi::air_style_custom_props_ptr as *const () as usize,
            abi::air_style_custom_props_len as *const () as usize,
            abi::air_style_custom_props_stride_u32 as *const () as usize,
        ];
        let _ = core::hint::black_box(extra);
    }
    #[cfg(feature = "svg-paint")]
    {
        let extra: [usize; 3] = [
            abi::air_style_svg_paint_abi_version as *const () as usize,
            abi::air_style_svg_paint_ptr as *const () as usize,
            abi::air_style_svg_paint_len as *const () as usize,
        ];
        let _ = core::hint::black_box(extra);
    }
}

/// ABI version (`air_style_abi_version()`).
pub fn abi_version() -> u32 {
    ABI_VERSION
}

/// Create a session, returning its 1-based handle (never 0).
pub fn session_new() -> u32 {
    abi::air_style_session_new()
}

/// Free a session handle. Returns `true` when a live session was released;
/// handle 0 and already-freed handles return `false` without side effects.
pub fn session_free(handle: u32) -> bool {
    abi::session_free(handle)
}

/// Decode and install an APR1 v1 rule table for `handle`.
///
/// Returns `0` on success, `1..=9` for APR1 decode errors (atomic: previous
/// rules stay) and `10` for a bad handle. The borrowed `bytes` slice is
/// decoded in place (no owned `Vec<u8>` input copy); the raw pointer ABI
/// ([`crate::abi::air_style_register_rules`]) requires blobs to live inside
/// the shared `audit-arena` Style slot window (M212).
pub fn register_rules(handle: u32, bytes: &[u8]) -> u32 {
    abi::register_rules_bytes(handle, bytes)
}

/// Decode and install an AST1 tree snapshot for `handle`.
///
/// Returns `0` on success, `100 + tree error` (`101..=108`) for AST1 decode
/// errors (atomic: previous tree stays) and `10` for a bad handle. The
/// borrowed `bytes` slice is decoded in place; the raw pointer ABI
/// ([`crate::abi::air_style_set_tree`]) requires blobs to live inside the
/// shared `audit-arena` Style slot window (M212).
pub fn set_tree(handle: u32, bytes: &[u8]) -> u32 {
    abi::set_tree_bytes(handle, bytes)
}

/// Run the cascade and emit records/side tables. Returns `0` on success,
/// `10` bad handle, `20` rules not set, `21` tree not set.
pub fn resolve(handle: u32) -> u32 {
    abi::air_style_resolve(handle)
}

/// Number of node record rows (`node_count` in the ABI; zero for bad handles).
pub fn node_count(handle: u32) -> u32 {
    abi::air_style_node_count(handle)
}

/// Number of elements successfully emitted (zero for bad handles).
pub fn recomputed_count(handle: u32) -> u32 {
    abi::air_style_recomputed_count(handle)
}

/// Length in bytes of the UST1 side-table stream (zero for bad handles).
pub fn side_bytes_len(handle: u32) -> u32 {
    abi::air_style_side_bytes_len(handle)
}

/// Row count for side-table `kind` 0..11 (zero for bad handles or out-of-range
/// kinds or before `resolve`).
pub fn side_row_count(handle: u32, kind: u32) -> u32 {
    abi::air_style_side_row_count(handle, kind)
}

/// Copy of the 128-word StyleRecord rows, or `None` for a bad handle.
pub fn records(handle: u32) -> Option<Vec<[u32; 128]>> {
    abi::with_session_ref(handle, |session| session.records().to_vec())
}

/// Copy of the per-node row error codes, or `None` for a bad handle.
pub fn errors(handle: u32) -> Option<Vec<u32>> {
    abi::with_session_ref(handle, |session| session.errors().to_vec())
}

/// Copy of the UST1 side-table stream, or `None` for a bad handle.
pub fn side_bytes(handle: u32) -> Option<Vec<u8>> {
    abi::with_session_ref(handle, |session| session.side_bytes_le())
}

/// Number of `SCT1` content rows (`content-info`; equals `node_count` after a
/// successful `resolve`, zero before resolve or for a bad handle).
#[cfg(feature = "content-info")]
pub fn content_count(handle: u32) -> u32 {
    abi::air_style_content_count(handle)
}

/// Length in bytes of the `SCT1` content table (`content-info`; zero before
/// resolve or for a bad handle).
#[cfg(feature = "content-info")]
pub fn content_len(handle: u32) -> u32 {
    abi::air_style_content_len(handle)
}

/// Copy of the `SCT1` v1 content table, or `None` for a bad handle (empty
/// before a successful `resolve`).
#[cfg(feature = "content-info")]
pub fn content_bytes(handle: u32) -> Option<Vec<u8>> {
    abi::with_session_ref(handle, |session| session.content_bytes().to_vec())
}

/// Number of SCX1 rows (`computed-extras`; equals `node_count` after `resolve`).
#[cfg(feature = "computed-extras")]
pub fn extras_count(handle: u32) -> u32 {
    abi::air_style_extras_count(handle)
}

#[cfg(feature = "computed-extras")]
pub fn extras_ptr(handle: u32) -> u32 {
    abi::air_style_extras_ptr(handle)
}

#[cfg(feature = "computed-extras")]
pub fn extras_len(handle: u32) -> u32 {
    abi::air_style_extras_len(handle)
}

#[cfg(feature = "computed-extras")]
pub fn extras_stride_u32() -> u32 {
    abi::air_style_extras_stride_u32()
}

#[cfg(feature = "computed-extras")]
pub fn custom_props_count(handle: u32) -> u32 {
    abi::air_style_custom_props_count(handle)
}

#[cfg(feature = "computed-extras")]
pub fn custom_props_ptr(handle: u32) -> u32 {
    abi::air_style_custom_props_ptr(handle)
}

#[cfg(feature = "computed-extras")]
pub fn custom_props_len(handle: u32) -> u32 {
    abi::air_style_custom_props_len(handle)
}

#[cfg(feature = "computed-extras")]
pub fn custom_props_stride_u32() -> u32 {
    abi::air_style_custom_props_stride_u32()
}

/// Copy of the session's `SCX1` v1 table (`computed-extras`), or `None` for a
/// bad handle (empty before `resolve`).
#[cfg(feature = "computed-extras")]
pub fn extras_bytes(handle: u32) -> Option<Vec<u8>> {
    abi::with_session_ref(handle, |session| session.extras_bytes().to_vec())
}

/// Copy of the session's `SCR1` v1 table (`computed-extras`), or `None` for a
/// bad handle (empty before `resolve`).
#[cfg(feature = "computed-extras")]
pub fn custom_props_bytes(handle: u32) -> Option<Vec<u8>> {
    abi::with_session_ref(handle, |session| session.custom_props_bytes().to_vec())
}

/// Publish the session outputs as `STYLE_ROWS` / `STYLE_UST1` handoff
/// segments (`abi-v3`; status semantics of
/// [`crate::abi::air_style_publish_segments`]).
#[cfg(feature = "abi-v3")]
pub fn publish_segments(handle: u32) -> u32 {
    abi::air_style_publish_segments(handle)
}

/// Current live segment id for `kind` (`1` STYLE_ROWS, `2` STYLE_UST1; `0`
/// when none/stale/released/invalid) (`abi-v3`).
#[cfg(feature = "abi-v3")]
pub fn segment_id(handle: u32, kind: u32) -> u32 {
    abi::air_style_segment_id(handle, kind)
}

/// Copy of the session's `SGP1` v1 table (`svg-paint`, M486), or `None` for a
/// bad handle (empty before `resolve`).
#[cfg(feature = "svg-paint")]
pub fn svg_paint_bytes(handle: u32) -> Option<Vec<u8>> {
    abi::with_session_ref(handle, |session| session.svg_paint_bytes().to_vec())
}
