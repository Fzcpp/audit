//! M514/M519: CSS `clip-path` `<geometry-box>` reference-box side channel
//! (`clip-geometry-box` Cargo feature, default off).
//!
//! The UST1 `clipShapes` row field set is frozen (no reference-box kind
//! field; `refBoxX/Y/W/H` stay the stored fallback rect and `kind` stays the
//! basic-shape kind), so the explicit CSS geometry-box keyword chosen by the
//! cascade rides a separate thread-local packed map of `[nodeIndex, code, ...]`
//! pairs rebuilt at the start of every `resolve_all` build.
//!
//! - `nodeIndex` is the 0-based node row index: the exact index used for the
//!   StyleRecord rows (`air_style_styles_ptr` / `air_style_node_count`), the
//!   error rows (`air_style_errors_ptr`) and `entries[node_index]` in
//!   `cascade::resolve_all` (node 0 is the document root, element rows start
//!   at 1). Every node with an explicit geometry-box keyword records its own
//!   code, even when sibling nodes with different boxes intern to the same
//!   canonical UST1 `clipShapes` row (the shape row cannot carry the box).
//! - `code` is the CSS reference-box code: `1` border-box (also the
//!   `margin-box` / `view-box` fallback), `2` padding-box, `3` content-box,
//!   `4` fill-box, `5` stroke-box.
//!
//! Plain shapes without an explicit geometry-box keyword are omitted. The map
//! is exposed through the raw wasm ABI as `air_style_clip_refbox_map_ptr()` /
//! `air_style_clip_refbox_map_len()` (u32 word count, always even; pointer `0`
//! when empty) plus the parser probe `air_style_clip_parse_box_kind(ptr, len)`.
//! The JS wiring step translates `4` (fill-box) -> `3` and `5` (stroke-box) ->
//! `1` before staging rows through `air_render_set_clip_refbox` (the render
//! kernel computes border/padding/content boxes only).

use std::cell::RefCell;

pub const CLIP_REFBOX_CODE_NONE: u32 = 0;
pub const CLIP_REFBOX_CODE_BORDER_BOX: u32 = 1;
pub const CLIP_REFBOX_CODE_PADDING_BOX: u32 = 2;
pub const CLIP_REFBOX_CODE_CONTENT_BOX: u32 = 3;
pub const CLIP_REFBOX_CODE_FILL_BOX: u32 = 4;
pub const CLIP_REFBOX_CODE_STROKE_BOX: u32 = 5;

#[derive(Default)]
struct RefBoxState {
    pairs: Vec<(u32, u32)>,
    words: Vec<u32>,
}

impl RefBoxState {
    fn rebuild_words(&mut self) {
        let mut entries: Vec<(u32, u32)> = Vec::new();
        for &(node_index, code) in &self.pairs {
            if code == CLIP_REFBOX_CODE_NONE {
                continue;
            }
            match entries.iter_mut().find(|(id, _)| *id == node_index) {
                Some(entry) => entry.1 = code,
                None => entries.push((node_index, code)),
            }
        }
        self.words.clear();
        for (node_index, code) in entries {
            self.words.push(node_index);
            self.words.push(code);
        }
    }
}

thread_local! {
    static REFBOX_STATE: RefCell<RefBoxState> = RefCell::new(RefBoxState::default());
}

/// Reset the thread-local map for a new `resolve_all` build.
pub fn begin_build() {
    REFBOX_STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        state.pairs.clear();
        state.words.clear();
    });
}

/// Record one resolved node's `(node row index, refbox code)` pair.
/// Pairs with a zero code are ignored.
pub fn record(node_index: u32, code: u32) {
    if code == CLIP_REFBOX_CODE_NONE {
        return;
    }
    REFBOX_STATE.with(|cell| cell.borrow_mut().pairs.push((node_index, code)));
}

/// Pointer to the packed `[nodeIndex, code, ...]` word buffer (`0` when
/// empty); valid until the next resolve.
pub fn refbox_map_ptr() -> u32 {
    REFBOX_STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        state.rebuild_words();
        if state.words.is_empty() {
            0
        } else {
            state.words.as_ptr() as u32
        }
    })
}

/// Number of `u32` words in the packed refbox map (`0` when empty; always
/// even when non-zero).
pub fn refbox_map_len() -> u32 {
    REFBOX_STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        state.rebuild_words();
        state.words.len() as u32
    })
}

/// Snapshot copy of the packed map words (Rust-side test helper; no pointer
/// truncation on 64-bit hosts).
pub fn refbox_map_snapshot() -> Vec<u32> {
    REFBOX_STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        state.rebuild_words();
        state.words.clone()
    })
}

/// Parse probe result for `air_style_clip_parse_box_kind`: `1..=5` when an
/// explicit geometry-box keyword was present and the shape parsed, `0` for a
/// valid plain shape without a geometry-box keyword, `-1` for invalid input.
pub fn parse_box_kind(text: &str) -> i32 {
    match crate::values::parse_clip_path_with_box(text) {
        Some((_, code)) => code as i32,
        None => -1,
    }
}
