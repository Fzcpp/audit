//! Opt-in `anim-v2` ABI extension for the `air_anim_*` namespace (M279).
//!
//! The frozen core v3 surface exposes 12 `air_anim_*` functions; this module
//! closes the M225 review ABI gaps without adding exports, by extending two
//! existing `air_anim_sample` inputs/outputs behind the default-off
//! `anim-v2` Cargo feature:
//!
//! - `SAMPLE_FLAG_CONTEXT` (bit2): the node table starts with a 16-word
//!   `ANC1` context header (viewport width/height, rootFontSize, startMs)
//!   and may carry trailing 8-word per-record pause elapsed entries;
//! - `SAMPLE_FLAG_METADATA` (bit3): `ANM1` metadata block appended after the
//!   `nodeCount * 128` sampled style rows (discoverable at
//!   `air_anim_styles_ptr + styles_count * 128`), carrying a per-node
//!   override mask (including overrides whose value equals the static row),
//!   transition started/retargeted/settled/track/running counters and the
//!   active track list (`inspect().tracks`).
//!
//! With the feature off both flag bits stay rejected (`STATUS_INVALID_ARGUMENT`)
//! and the default builds keep the exact original byte behaviour.
//!
//! All multi-word numbers on the wire are f64 little-endian (low u32 word
//! first, then high u32 word); f32 easing fields are raw IEEE-754 bits.

use crate::anim::EasingSpec;
use crate::sample::{AnimOverrides, PauseElapsed, SampleContext};
use crate::transition::{TrackSnapshot, TransKind, TransValue};

pub const CONTEXT_MAGIC: u32 = 0x3143_4E41; // "ANC1" (bytes 41 4E 43 31)
pub const CONTEXT_VERSION: u32 = 1;
pub const CONTEXT_HEADER_WORDS: usize = 16;
pub const CONTEXT_FLAG_VIEWPORT: u32 = 1 << 0;
pub const CONTEXT_FLAG_ROOT_FONT_SIZE: u32 = 1 << 1;
pub const CONTEXT_FLAG_START_MS: u32 = 1 << 2;
pub const CONTEXT_FLAG_PAUSE_ELAPSED: u32 = 1 << 3;
pub const CONTEXT_FLAGS_KNOWN: u32 =
    CONTEXT_FLAG_VIEWPORT | CONTEXT_FLAG_ROOT_FONT_SIZE | CONTEXT_FLAG_START_MS | CONTEXT_FLAG_PAUSE_ELAPSED;
pub const PAUSE_ENTRY_WORDS: usize = 8;

pub const METADATA_MAGIC: u32 = 0x314D_4E41; // "ANM1" (bytes 41 4E 4D 31)
pub const METADATA_VERSION: u32 = 1;
pub const METADATA_HEADER_WORDS: usize = 16;
pub const METADATA_NODE_RECORD_WORDS: usize = 12;
pub const TRACK_RECORD_PREFIX_WORDS: usize = 16;

/// `overrideMask` bits, one per override kind the kernel can apply.
pub const OVERRIDE_BIT_OPACITY: u32 = 1 << 0;
pub const OVERRIDE_BIT_TRANSFORM: u32 = 1 << 1;
pub const OVERRIDE_BIT_COLOR: u32 = 1 << 2;
pub const OVERRIDE_BIT_BG_COLOR: u32 = 1 << 3;
pub const OVERRIDE_BIT_BORDER_COLOR: u32 = 1 << 4;
pub const OVERRIDE_BIT_BORDER_WIDTH: u32 = 1 << 5;
pub const OVERRIDE_BIT_BORDER_STYLE: u32 = 1 << 6;
pub const OVERRIDE_BIT_RADIUS: u32 = 1 << 7;
pub const OVERRIDE_BIT_VISIBILITY: u32 = 1 << 8;
pub const OVERRIDE_BIT_SHADOW: u32 = 1 << 9;
pub const OVERRIDE_BIT_TEXT_SHADOW: u32 = 1 << 10;
pub const OVERRIDE_MASK_KNOWN: u32 = (1 << 11) - 1;

fn read_f64(words: &[u32], at: usize) -> f64 {
    let lo = words[at] as u64;
    let hi = words[at + 1] as u64;
    f64::from_bits(lo | (hi << 32))
}

fn push_f64(out: &mut Vec<u32>, value: f64) {
    let bits = value.to_bits();
    out.push((bits & 0xFFFF_FFFF) as u32);
    out.push((bits >> 32) as u32);
}

fn clean_zero(value: f64) -> f64 {
    if value == 0.0 {
        0.0
    } else {
        value
    }
}

/// Decoded `ANC1` context node table: the sampling context plus the slice
/// containing only the real `nodeCount * 8` AnimNodeRow words.
#[derive(Debug, Clone, PartialEq)]
pub struct DecodedContext<'a> {
    pub context: SampleContext,
    pub node_words: &'a [u32],
}

/// Parse + validate the `ANC1` context header and trailing pause entries.
/// Structural errors are returned as stable code strings; `KernelSession`
/// maps any error to `STATUS_INVALID_ARGUMENT`.
pub fn parse_context_table(words: &[u32]) -> Result<DecodedContext<'_>, &'static str> {
    if words.len() < CONTEXT_HEADER_WORDS {
        return Err("ShortContextHeader");
    }
    if words[0] != CONTEXT_MAGIC {
        return Err("BadContextMagic");
    }
    if words[1] != CONTEXT_VERSION {
        return Err("UnsupportedContextVersion");
    }
    if words[2] != CONTEXT_HEADER_WORDS as u32 {
        return Err("BadContextHeaderWords");
    }
    let node_count = words[3] as usize;
    let flags = words[4];
    if flags & !CONTEXT_FLAGS_KNOWN != 0 {
        return Err("UnknownContextFlags");
    }
    let pause_count = words[5] as usize;
    if words[6] != 0 || words[7] != 0 {
        return Err("ReservedWordNonZero");
    }
    let mut viewport_width = 0.0f64;
    let mut viewport_height = 0.0f64;
    if flags & CONTEXT_FLAG_VIEWPORT != 0 {
        viewport_width = read_f64(words, 8);
        viewport_height = read_f64(words, 10);
        if !viewport_width.is_finite()
            || !viewport_height.is_finite()
            || viewport_width < 0.0
            || viewport_height < 0.0
        {
            return Err("InvalidViewport");
        }
        viewport_width = clean_zero(viewport_width);
        viewport_height = clean_zero(viewport_height);
    }
    let root_font_size = if flags & CONTEXT_FLAG_ROOT_FONT_SIZE != 0 {
        let value = read_f64(words, 12);
        if !value.is_finite() || value < 0.0 {
            return Err("InvalidRootFontSize");
        }
        clean_zero(value)
    } else {
        16.0
    };
    let start_ms = if flags & CONTEXT_FLAG_START_MS != 0 {
        let value = read_f64(words, 14);
        if !value.is_finite() {
            return Err("InvalidStartMs");
        }
        clean_zero(value)
    } else {
        0.0
    };
    if flags & CONTEXT_FLAG_PAUSE_ELAPSED == 0 && pause_count != 0 {
        return Err("PauseEntriesWithoutFlag");
    }
    let node_words_len = node_count
        .checked_mul(crate::tree::ANIM_NODE_STRIDE_U32)
        .ok_or("LengthOverflow")?;
    let node_end = CONTEXT_HEADER_WORDS
        .checked_add(node_words_len)
        .ok_or("LengthOverflow")?;
    let pause_words_len = pause_count.checked_mul(PAUSE_ENTRY_WORDS).ok_or("LengthOverflow")?;
    let total = node_end.checked_add(pause_words_len).ok_or("LengthOverflow")?;
    if total != words.len() {
        return Err("ContextLengthMismatch");
    }
    let mut pause_elapsed: Vec<PauseElapsed> = Vec::with_capacity(pause_count);
    let mut previous: Option<(u32, u32)> = None;
    for i in 0..pause_count {
        let base = node_end + i * PAUSE_ENTRY_WORDS;
        if words[base + 4] != 0 || words[base + 5] != 0 || words[base + 6] != 0 || words[base + 7] != 0 {
            return Err("ReservedWordNonZero");
        }
        let node_row = words[base];
        let record_index = words[base + 1];
        if node_row as usize >= node_count {
            return Err("PauseNodeRowOutOfRange");
        }
        let elapsed_ms = read_f64(words, base + 2);
        if !elapsed_ms.is_finite() {
            return Err("NonFinitePauseElapsed");
        }
        let pair = (node_row, record_index);
        if let Some(prev) = previous {
            if pair.0 < prev.0 || (pair.0 == prev.0 && pair.1 <= prev.1) {
                return Err("UnsortedPauseEntries");
            }
        }
        previous = Some(pair);
        pause_elapsed.push(PauseElapsed {
            node_row,
            record_index,
            elapsed_ms: clean_zero(elapsed_ms),
        });
    }
    Ok(DecodedContext {
        context: SampleContext {
            viewport_width,
            viewport_height,
            root_font_size,
            start_ms,
            pause_elapsed,
        },
        node_words: &words[CONTEXT_HEADER_WORDS..node_end],
    })
}

/// Build an `ANC1` context node table from node row words and a
/// `SampleContext`. Presence flags cover non-default context fields
/// (`viewport != 0,0`, `rootFontSize != 16`, `startMs != 0`, pause entries).
/// Callers that need explicit zero-valued presence flags can construct the
/// 16-word header directly (see `ABI.md`).
pub fn encode_context_table(context: &SampleContext, node_words: &[u32]) -> Vec<u32> {
    let mut out: Vec<u32> = Vec::with_capacity(CONTEXT_HEADER_WORDS + node_words.len() + context.pause_elapsed.len() * PAUSE_ENTRY_WORDS);
    let mut flags = 0u32;
    if context.viewport_width != 0.0 || context.viewport_height != 0.0 {
        flags |= CONTEXT_FLAG_VIEWPORT;
    }
    if context.root_font_size != 16.0 {
        flags |= CONTEXT_FLAG_ROOT_FONT_SIZE;
    }
    if context.start_ms != 0.0 {
        flags |= CONTEXT_FLAG_START_MS;
    }
    if !context.pause_elapsed.is_empty() {
        flags |= CONTEXT_FLAG_PAUSE_ELAPSED;
    }
    out.push(CONTEXT_MAGIC);
    out.push(CONTEXT_VERSION);
    out.push(CONTEXT_HEADER_WORDS as u32);
    out.push((node_words.len() / crate::tree::ANIM_NODE_STRIDE_U32) as u32);
    out.push(flags);
    out.push(context.pause_elapsed.len() as u32);
    out.push(0);
    out.push(0);
    push_f64(&mut out, context.viewport_width);
    push_f64(&mut out, context.viewport_height);
    push_f64(&mut out, context.root_font_size);
    push_f64(&mut out, context.start_ms);
    out.extend_from_slice(node_words);
    for entry in &context.pause_elapsed {
        out.push(entry.node_row);
        out.push(entry.record_index);
        push_f64(&mut out, entry.elapsed_ms);
        out.push(0);
        out.push(0);
        out.push(0);
        out.push(0);
    }
    out
}

/// Bitmask of every override kind present in the merged override set. A
/// field is `Some` even when the sampled value equals the static row value,
/// so this mask is exact where a row-diff based decoder undercounts discrete
/// overrides that equal the static value.
pub fn overrides_mask(overrides: &AnimOverrides) -> u32 {
    let mut mask = 0u32;
    if overrides.opacity.is_some() {
        mask |= OVERRIDE_BIT_OPACITY;
    }
    if overrides.transform.is_some() {
        mask |= OVERRIDE_BIT_TRANSFORM;
    }
    if overrides.color.is_some() {
        mask |= OVERRIDE_BIT_COLOR;
    }
    if overrides.bg_color.is_some() {
        mask |= OVERRIDE_BIT_BG_COLOR;
    }
    if overrides.border_color.is_some() {
        mask |= OVERRIDE_BIT_BORDER_COLOR;
    }
    if overrides.border_width.is_some() {
        mask |= OVERRIDE_BIT_BORDER_WIDTH;
    }
    if overrides.border_style.is_some() {
        mask |= OVERRIDE_BIT_BORDER_STYLE;
    }
    if overrides.radius.is_some() {
        mask |= OVERRIDE_BIT_RADIUS;
    }
    if overrides.visibility.is_some() {
        mask |= OVERRIDE_BIT_VISIBILITY;
    }
    if overrides.shadow.is_some() {
        mask |= OVERRIDE_BIT_SHADOW;
    }
    if overrides.text_shadow.is_some() {
        mask |= OVERRIDE_BIT_TEXT_SHADOW;
    }
    mask
}

/// Bitmask of the transition override kinds produced by one registry advance
/// (`AdvanceResult::overrides`, bit index == `TransKind::index()`).
pub fn transition_overrides_mask(overrides: &[(TransKind, TransValue)]) -> u32 {
    let mut mask = 0u32;
    for (kind, _) in overrides {
        mask |= 1u32 << kind.index();
    }
    mask
}

/// Per-node metadata gathered during one sample pass (only when
/// `SAMPLE_FLAG_METADATA` is set).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct NodeVisitMeta {
    pub node_id: i32,
    pub pseudo: u32,
    pub override_mask: u32,
    pub transition_mask: u32,
    pub started_count: u32,
    pub retargeted_count: u32,
    pub settled_count: u32,
    pub track_count: u32,
    pub running_count: u32,
    pub tracks: Vec<TrackSnapshot>,
}

fn encode_easing(easing: &EasingSpec, out: &mut Vec<u32>) {
    match easing {
        EasingSpec::Keyword(code) => {
            out.push(1);
            out.push(*code);
            out.extend_from_slice(&[0, 0, 0, 0, 0, 0]);
        }
        EasingSpec::CubicBezier { x1, y1, x2, y2 } => {
            out.push(2);
            out.push(0);
            out.push((*x1 as f32).to_bits());
            out.push((*y1 as f32).to_bits());
            out.push((*x2 as f32).to_bits());
            out.push((*y2 as f32).to_bits());
            out.push(0);
            out.push(0);
        }
        EasingSpec::Steps { count, position } => {
            out.push(3);
            out.push(0);
            out.extend_from_slice(&[0, 0, 0, 0]);
            out.push(*count);
            out.push(*position);
        }
    }
}

fn encode_track_value(value: &TransValue, out: &mut Vec<u32>) {
    match value {
        TransValue::Number(v) => push_f64(out, *v),
        TransValue::Transform(m) => {
            for v in m {
                push_f64(out, *v);
            }
        }
        TransValue::Color(c) => {
            for v in c {
                push_f64(out, *v);
            }
        }
        TransValue::Radius(r) => {
            for v in r {
                push_f64(out, *v);
            }
        }
        TransValue::BorderStyle(code) => out.push(*code),
        TransValue::Visibility(code) => out.push(*code),
        TransValue::Shadow(layers) => {
            out.push(layers.len() as u32);
            for layer in layers {
                push_f64(out, layer.x);
                push_f64(out, layer.y);
                push_f64(out, layer.blur);
                push_f64(out, layer.spread);
                for c in layer.color {
                    push_f64(out, c);
                }
                out.push(if layer.inset { 1 } else { 0 });
            }
        }
    }
}

fn encode_track(track: &TrackSnapshot, out: &mut Vec<u32>) {
    let start = out.len();
    out.push(track.kind.index() as u32);
    out.push(0); // recordWords placeholder
    push_f64(out, track.start_time_ms);
    push_f64(out, track.duration_ms);
    push_f64(out, track.delay_ms);
    encode_easing(&track.easing, out);
    encode_track_value(&track.from, out);
    encode_track_value(&track.to, out);
    let words = (out.len() - start) as u32;
    out[start + 1] = words;
}

/// Encode the `ANM1` metadata block (header + per-node 12-word records +
/// active track records). Appended after the sampled style rows in
/// `styles_out`.
pub fn encode_metadata_block(nodes: &[NodeVisitMeta]) -> Vec<u32> {
    let node_count = nodes.len();
    let tracks_offset = METADATA_HEADER_WORDS + node_count * METADATA_NODE_RECORD_WORDS;
    let mut track_words: Vec<u32> = Vec::new();
    let mut records: Vec<u32> = Vec::with_capacity(node_count * METADATA_NODE_RECORD_WORDS);
    let mut total_started = 0u32;
    let mut total_retargeted = 0u32;
    let mut total_settled = 0u32;
    let mut total_running = 0u32;
    let mut track_record_count = 0u32;
    for node in nodes {
        let track_record_offset = if node.tracks.is_empty() {
            0
        } else {
            (tracks_offset + track_words.len()) as u32
        };
        for track in &node.tracks {
            encode_track(track, &mut track_words);
        }
        records.push(node.override_mask & OVERRIDE_MASK_KNOWN);
        records.push(node.transition_mask & OVERRIDE_MASK_KNOWN);
        records.push(node.started_count);
        records.push(node.retargeted_count);
        records.push(node.settled_count);
        records.push(node.track_count);
        records.push(node.running_count);
        records.push(track_record_offset);
        records.push(node.tracks.len() as u32);
        records.push(node.node_id as u32);
        records.push(node.pseudo);
        records.push(0);
        total_started = total_started.wrapping_add(node.started_count);
        total_retargeted = total_retargeted.wrapping_add(node.retargeted_count);
        total_settled = total_settled.wrapping_add(node.settled_count);
        total_running = total_running.wrapping_add(node.running_count);
        track_record_count = track_record_count.wrapping_add(node.tracks.len() as u32);
    }
    let total_words = tracks_offset + track_words.len();
    let mut out: Vec<u32> = Vec::with_capacity(total_words);
    out.push(METADATA_MAGIC);
    out.push(METADATA_VERSION);
    out.push(METADATA_HEADER_WORDS as u32);
    out.push(node_count as u32);
    out.push(METADATA_NODE_RECORD_WORDS as u32);
    out.push(if track_words.is_empty() { 0 } else { tracks_offset as u32 });
    out.push(track_words.len() as u32);
    out.push(total_started);
    out.push(total_retargeted);
    out.push(total_settled);
    out.push(total_running);
    out.push(track_record_count);
    out.push(0); // metadataFlags
    out.push(total_words as u32);
    out.push(0);
    out.push(0);
    out.extend_from_slice(&records);
    out.extend_from_slice(&track_words);
    out
}
