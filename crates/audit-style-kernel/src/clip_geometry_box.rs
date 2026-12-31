//! M514: CSS `clip-path` `<geometry-box>` reference-box side channel
//! (`clip-geometry-box` Cargo feature, default off).
//!
//! The UST1 `clipShapes` row field set is frozen (no reference-box kind
//! field; `refBoxX/Y/W/H` stay the stored fallback rect and `kind` stays the
//! basic-shape kind), so the explicit CSS geometry-box keyword chosen by the
//! cascade rides a separate thread-local packed map of `[rowId, code, ...]`
//! pairs rebuilt at the start of every `resolve_all` build.
//!
//! - `rowId` is the 1-based UST1 `clipShapes` row id, identical to the
//!   StyleRecord v2 word 111 clip-shape ref;
//! - `code` is the CSS reference-box code: `1` border-box (also the
//!   `margin-box` / `view-box` fallback), `2` padding-box, `3` content-box,
//!   `4` fill-box, `5` stroke-box.
//!
//! Rows whose nodes all carried the same explicit code appear once; a row
//! interned by nodes with conflicting codes is omitted (the consumer falls
//! back to the CSS default border-box), and plain shapes without an explicit
//! geometry-box keyword are omitted. The map is exposed through the raw wasm
//! ABI as `air_style_clip_refbox_map_ptr()` / `air_style_clip_refbox_map_len()`
//! (word count, always even; pointer `0` when empty) plus the parser probe
//! `air_style_clip_parse_box_kind(ptr, len)`.

use std::cell::RefCell;

pub const CLIP_REFBOX_CODE_NONE: u32 = 0;
pub const CLIP_REFBOX_CODE_BORDER_BOX: u32 = 1;
pub const CLIP_REFBOX_CODE_PADDING_BOX: u32 = 2;
pub const CLIP_REFBOX_CODE_CONTENT_BOX: u32 = 3;
pub const CLIP_REFBOX_CODE_FILL_BOX: u32 = 4;
pub const CLIP_REFBOX_CODE_STROKE_BOX: u32 = 5;

const CONFLICT: u32 = u32::MAX;

#[derive(Default)]
struct RefBoxState {
    pairs: Vec<(u32, u32)>,
    words: Vec<u32>,
}

impl RefBoxState {
    fn rebuild_words(&mut self) {
        let mut entries: Vec<(u32, u32)> = Vec::new();
        for &(row_id, code) in &self.pairs {
            if row_id == 0 || code == CLIP_REFBOX_CODE_NONE {
                continue;
            }
            match entries.iter().find(|(id, _)| *id == row_id) {
                Some((_, existing)) if *existing == code => {}
                Some(_) => {
                    entries.retain(|(id, _)| *id != row_id);
                    entries.push((row_id, CONFLICT));
                }
                None => entries.push((row_id, code)),
            }
        }
        self.words.clear();
        for (row_id, code) in entries {
            if code == CONFLICT {
                continue;
            }
            self.words.push(row_id);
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

/// Record one resolved node's `(clipShapes row id, refbox code)` pair.
/// Pairs with a zero row id or zero code are ignored.
pub fn record(row_id: u32, code: u32) {
    if row_id == 0 || code == CLIP_REFBOX_CODE_NONE {
        return;
    }
    REFBOX_STATE.with(|cell| cell.borrow_mut().pairs.push((row_id, code)));
}

/// Pointer to the packed `[rowId, code, ...]` word buffer (`0` when empty);
/// valid until the next resolve.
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
