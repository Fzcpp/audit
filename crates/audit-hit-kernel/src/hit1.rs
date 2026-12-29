//! HIT1 scene blob decode and atomic fail-closed validation (M199 §4).
//!
//! Wire layout (u32 words, little-endian, 4-byte aligned):
//!
//! Header (16 words): `[magic 0x31544948, version 1, flags (bit0 has
//! transform rows), totalWords, nodeCount, nodeOffsetWords, childCount,
//! childOffsetWords, styleCount, styleOffsetWords, boxCount, boxOffsetWords,
//! transformCount, transformOffsetWords, reserved0 = 0, reserved1 = 0]`.
//!
//! Sections: `HitNodeRow` stride 16, children CSR stride 1, StyleRecord v2
//! style rows stride 128, `HitBoxRow` stride 16, render-compatible transform
//! rows stride 20. Non-empty sections must start at or after word 16, stay
//! in bounds and not overlap; empty sections carry offset 0 (or any in-bounds
//! offset at or after 16, ignored).
//!
//! Everything is validated before any state changes: a rejected blob leaves
//! the session's previous scene untouched.

use crate::geometry::Rect;
use crate::style::{decode_style, HitStyle};
use crate::transform::{decode_transform, HitTransformRow};
use crate::{
    f32_word_to_f64, HIT1_AUX_NONE, HIT1_BOX_STRIDE_U32, HIT1_FLAG_HAS_TRANSFORMS,
    HIT1_HEADER_WORDS, HIT1_MAGIC, HIT1_MAX_NODES, HIT1_MAX_WORDS, HIT1_NODE_STRIDE_U32,
    HIT1_STYLE_STRIDE_U32, HIT1_TRANSFORM_STRIDE_U32, HIT1_VERSION, NODE_FLAG_DISPLAY_NONE,
    NODE_FLAG_HIDDEN_ATTR, NODE_FLAG_HIDDEN_INPUT, NODE_FLAG_KNOWN, NODE_FLAG_POSITION_ABSOLUTE,
    NODE_FLAG_POSITION_FIXED, NODE_FLAG_STACKING_ISOLATION, NODE_FLAG_STACKING_TRANSFORM,
    NODE_FLAG_TEXT, NODE_KIND_COMMENT, NODE_KIND_DOCUMENT, NODE_KIND_TEXT,
    STATUS_HIT1_BAD_FLAGS, STATUS_HIT1_BAD_LAYOUT, STATUS_HIT1_BAD_MAGIC, STATUS_HIT1_BAD_ROW,
    STATUS_HIT1_BAD_VERSION, STATUS_HIT1_NON_FINITE_GEOMETRY, STATUS_HIT1_OUT_OF_RANGE,
    STATUS_INVALID_ARGUMENT,
};

/// One validated `HitNodeRow`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HitNode {
    pub parent: i32,
    pub child_start: u32,
    pub child_count: u32,
    pub node_id: i32,
    pub style_row: u32,
    pub box_start: u32,
    pub box_count: u32,
    pub kind: u8,
    pub flags: u8,
    pub transform_row: u32,
}

/// One validated `HitBoxRow` (coordinates are f32-widened f64 CSS px).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HitBox {
    pub node_row: u32,
    pub box_index: u32,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub clip: Option<Rect>,
}

impl HitBox {
    pub fn rect(&self) -> Rect {
        Rect {
            x: self.x,
            y: self.y,
            w: self.w,
            h: self.h,
        }
    }
}

/// Effective per-node style view: decoded computed style merged with the
/// node-level host override flags.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct NodeView {
    pub has_style: bool,
    pub display_none: bool,
    pub display_contents: bool,
    pub display_specified: bool,
    pub display_flex_grid: bool,
    /// 0 unset, 1 static, 2 relative, 3 absolute, 4 fixed, 5 sticky.
    pub position: u8,
    pub overflow_clip_x: bool,
    pub overflow_clip_y: bool,
    pub z_index: i32,
    pub opacity: f64,
    pub visibility_hidden: bool,
    pub pointer_events_none: bool,
    pub radius: [f64; 4],
    /// Stacking-context transform marker (flag bit 5 or style word 110).
    pub transform_ctx: bool,
    pub isolation: bool,
    pub hidden_attr: bool,
    pub hidden_input: bool,
    pub has_transform_row: bool,
}

/// Fully validated HIT1 scene.
#[derive(Clone, Debug)]
pub struct HitScene {
    pub nodes: Vec<HitNode>,
    pub children: Vec<u32>,
    pub styles: Vec<HitStyle>,
    pub boxes: Vec<HitBox>,
    pub transforms: Vec<HitTransformRow>,
    pub views: Vec<NodeView>,
    pub roots: Vec<u32>,
    /// Per-node own clip rectangle: the first box (in row order) carrying a
    /// clip rect, matching JS `boxesFromRaw` (box 0 wins; otherwise the first
    /// later box with a clip is adopted as the node's clip).
    pub primary_clip: Vec<Option<Rect>>,
}

struct Section {
    count: u32,
    offset: u32,
    stride: usize,
}

fn section_ranges(words: &[u32], sections: &[Section]) -> Result<(), u32> {
    let total = words.len() as u64;
    let mut ranges: Vec<(u64, u64)> = Vec::new();
    for s in sections {
        if s.count == 0 {
            let offset = s.offset as u64;
            if offset != 0 && !(offset >= HIT1_HEADER_WORDS as u64 && offset <= total) {
                return Err(STATUS_HIT1_BAD_LAYOUT);
            }
            continue;
        }
        let start = s.offset as u64;
        if start < HIT1_HEADER_WORDS as u64 {
            return Err(STATUS_HIT1_BAD_LAYOUT);
        }
        let needed = (s.count as u64)
            .checked_mul(s.stride as u64)
            .ok_or(STATUS_HIT1_BAD_LAYOUT)?;
        let end = start.checked_add(needed).ok_or(STATUS_HIT1_BAD_LAYOUT)?;
        if end > total {
            return Err(STATUS_HIT1_BAD_LAYOUT);
        }
        ranges.push((start, end));
    }
    ranges.sort_unstable();
    for pair in ranges.windows(2) {
        if pair[0].1 > pair[1].0 {
            return Err(STATUS_HIT1_BAD_LAYOUT);
        }
    }
    Ok(())
}

fn read_box_row(row: &[u32]) -> Result<(u32, u32, f64, f64, f64, f64, Option<Rect>), u32> {
    let node_row = row[0];
    let box_index = row[1];
    let flags = row[2];
    if flags & !crate::BOX_FLAG_HAS_CLIP_RECT != 0 {
        return Err(STATUS_HIT1_BAD_ROW);
    }
    if row[3] != 0 {
        return Err(STATUS_HIT1_BAD_ROW);
    }
    for &word in &row[12..16] {
        if word != 0 {
            return Err(STATUS_HIT1_BAD_ROW);
        }
    }
    let x = f32_word_to_f64(row[4]);
    let y = f32_word_to_f64(row[5]);
    let w = f32_word_to_f64(row[6]);
    let h = f32_word_to_f64(row[7]);
    if !x.is_finite() || !y.is_finite() || !w.is_finite() || !h.is_finite() {
        return Err(STATUS_HIT1_NON_FINITE_GEOMETRY);
    }
    if w < 0.0 || h < 0.0 {
        return Err(STATUS_HIT1_BAD_ROW);
    }
    if !(x + w).is_finite() || !(y + h).is_finite() {
        return Err(STATUS_HIT1_NON_FINITE_GEOMETRY);
    }
    let clip = if flags & crate::BOX_FLAG_HAS_CLIP_RECT != 0 {
        let cx = f32_word_to_f64(row[8]);
        let cy = f32_word_to_f64(row[9]);
        let cw = f32_word_to_f64(row[10]);
        let ch = f32_word_to_f64(row[11]);
        if !cx.is_finite() || !cy.is_finite() || !cw.is_finite() || !ch.is_finite() {
            return Err(STATUS_HIT1_NON_FINITE_GEOMETRY);
        }
        if cw < 0.0 || ch < 0.0 {
            return Err(STATUS_HIT1_BAD_ROW);
        }
        if !(cx + cw).is_finite() || !(cy + ch).is_finite() {
            return Err(STATUS_HIT1_NON_FINITE_GEOMETRY);
        }
        Some(Rect {
            x: cx,
            y: cy,
            w: cw,
            h: ch,
        })
    } else {
        for &word in &row[8..12] {
            if word != 0 {
                return Err(STATUS_HIT1_BAD_ROW);
            }
        }
        None
    };
    Ok((node_row, box_index, x, y, w, h, clip))
}

/// Decode and fully validate one HIT1 blob (u32 words). Pure function: no
/// state is mutated and a malformed blob returns a typed status code.
pub fn decode_scene(words: &[u32]) -> Result<HitScene, u32> {
    if words.len() < HIT1_HEADER_WORDS {
        return Err(STATUS_HIT1_BAD_LAYOUT);
    }
    if words.len() > HIT1_MAX_WORDS {
        return Err(STATUS_INVALID_ARGUMENT);
    }
    let total = words.len();
    if words[0] != HIT1_MAGIC {
        return Err(STATUS_HIT1_BAD_MAGIC);
    }
    if words[1] != HIT1_VERSION {
        return Err(STATUS_HIT1_BAD_VERSION);
    }
    let header_flags = words[2];
    if header_flags & !HIT1_FLAG_HAS_TRANSFORMS != 0 {
        return Err(STATUS_HIT1_BAD_FLAGS);
    }
    if words[3] as u64 != total as u64 {
        return Err(STATUS_HIT1_BAD_LAYOUT);
    }
    if words[14] != 0 || words[15] != 0 {
        return Err(STATUS_HIT1_BAD_LAYOUT);
    }
    let node_count = words[4];
    let node_offset = words[5];
    let child_count = words[6];
    let child_offset = words[7];
    let style_count = words[8];
    let style_offset = words[9];
    let box_count = words[10];
    let box_offset = words[11];
    let transform_count = words[12];
    let transform_offset = words[13];

    if node_count as u64 > HIT1_MAX_NODES as u64 {
        return Err(STATUS_HIT1_OUT_OF_RANGE);
    }
    if (header_flags & HIT1_FLAG_HAS_TRANSFORMS != 0) != (transform_count > 0) {
        return Err(STATUS_HIT1_BAD_FLAGS);
    }

    section_ranges(
        words,
        &[
            Section {
                count: node_count,
                offset: node_offset,
                stride: HIT1_NODE_STRIDE_U32,
            },
            Section {
                count: child_count,
                offset: child_offset,
                stride: 1,
            },
            Section {
                count: style_count,
                offset: style_offset,
                stride: HIT1_STYLE_STRIDE_U32,
            },
            Section {
                count: box_count,
                offset: box_offset,
                stride: HIT1_BOX_STRIDE_U32,
            },
            Section {
                count: transform_count,
                offset: transform_offset,
                stride: HIT1_TRANSFORM_STRIDE_U32,
            },
        ],
    )?;

    let n_nodes = node_count as usize;
    let mut nodes: Vec<HitNode> = Vec::with_capacity(n_nodes);
    for i in 0..n_nodes {
        let base = node_offset as usize + i * HIT1_NODE_STRIDE_U32;
        let row = &words[base..base + HIT1_NODE_STRIDE_U32];
        for &word in &row[10..16] {
            if word != 0 {
                return Err(STATUS_HIT1_BAD_ROW);
            }
        }
        let parent = row[0] as i32;
        let child_start = row[1];
        let child_cnt = row[2];
        let node_id = row[3] as i32;
        let style_row = row[4];
        let box_start = row[5];
        let box_cnt = row[6];
        let kind = row[7];
        let flags = row[8];
        let transform_row = row[9];

        if kind > NODE_KIND_COMMENT {
            return Err(STATUS_HIT1_BAD_ROW);
        }
        if flags & !NODE_FLAG_KNOWN != 0 {
            return Err(STATUS_HIT1_BAD_ROW);
        }
        if (kind == NODE_KIND_TEXT) != (flags & NODE_FLAG_TEXT != 0) {
            return Err(STATUS_HIT1_BAD_ROW);
        }
        if box_cnt > crate::HIT1_MAX_BOXES_PER_NODE {
            return Err(STATUS_HIT1_OUT_OF_RANGE);
        }
        if (box_start as u64) + (box_cnt as u64) > (box_count as u64) {
            return Err(STATUS_HIT1_OUT_OF_RANGE);
        }
        if (child_start as u64) + (child_cnt as u64) > (child_count as u64) {
            return Err(STATUS_HIT1_OUT_OF_RANGE);
        }
        if matches!(kind, NODE_KIND_TEXT | NODE_KIND_COMMENT) && child_cnt > 0 {
            return Err(STATUS_HIT1_BAD_ROW);
        }
        if kind == NODE_KIND_COMMENT
            && (box_cnt != 0 || style_row != HIT1_AUX_NONE || transform_row != HIT1_AUX_NONE)
        {
            return Err(STATUS_HIT1_BAD_ROW);
        }
        if kind == NODE_KIND_DOCUMENT
            && (box_cnt != 0 || style_row != HIT1_AUX_NONE || transform_row != HIT1_AUX_NONE)
        {
            return Err(STATUS_HIT1_BAD_ROW);
        }
        if parent == -1 {
            // root
        } else if parent < -1 {
            return Err(STATUS_HIT1_BAD_ROW);
        } else if parent as usize == i {
            return Err(STATUS_HIT1_BAD_ROW);
        } else if parent as usize >= n_nodes {
            return Err(STATUS_HIT1_OUT_OF_RANGE);
        }
        if style_row != HIT1_AUX_NONE && style_row as u64 >= style_count as u64 {
            return Err(STATUS_HIT1_OUT_OF_RANGE);
        }
        if transform_row != HIT1_AUX_NONE && transform_row as u64 >= transform_count as u64 {
            return Err(STATUS_HIT1_OUT_OF_RANGE);
        }
        if flags & NODE_FLAG_POSITION_FIXED != 0 && flags & NODE_FLAG_POSITION_ABSOLUTE != 0 {
            return Err(STATUS_HIT1_BAD_ROW);
        }

        nodes.push(HitNode {
            parent,
            child_start,
            child_count: child_cnt,
            node_id,
            style_row,
            box_start,
            box_count: box_cnt,
            kind: kind as u8,
            flags: flags as u8,
            transform_row,
        });
    }

    // Children CSR: exact parent/child consistency, single-parent forest.
    let children_start = child_offset as usize;
    let mut children: Vec<u32> = Vec::with_capacity(child_count as usize);
    if child_count > 0 {
        children.extend_from_slice(&words[children_start..children_start + child_count as usize]);
    }
    let mut ref_count = vec![0u32; n_nodes];
    let mut sum_children: u64 = 0;
    for (p, n) in nodes.iter().enumerate() {
        sum_children += n.child_count as u64;
        for k in 0..n.child_count as usize {
            let c = children[n.child_start as usize + k];
            if c as u64 >= n_nodes as u64 {
                return Err(STATUS_HIT1_OUT_OF_RANGE);
            }
            let ci = c as usize;
            if ci == p {
                return Err(STATUS_HIT1_BAD_ROW);
            }
            if nodes[ci].parent != p as i32 {
                return Err(STATUS_HIT1_BAD_ROW);
            }
            if ref_count[ci] >= 1 {
                return Err(STATUS_HIT1_BAD_ROW);
            }
            ref_count[ci] = 1;
        }
    }
    if sum_children != child_count as u64 {
        return Err(STATUS_HIT1_OUT_OF_RANGE);
    }
    for (i, n) in nodes.iter().enumerate() {
        if n.parent == -1 {
            if ref_count[i] != 0 {
                return Err(STATUS_HIT1_BAD_ROW);
            }
        } else if ref_count[i] != 1 {
            return Err(STATUS_HIT1_BAD_ROW);
        }
    }
    let mut roots: Vec<u32> = Vec::new();
    for (i, n) in nodes.iter().enumerate() {
        if n.parent == -1 {
            roots.push(i as u32);
        }
    }
    if n_nodes > 0 && roots.is_empty() {
        return Err(STATUS_HIT1_BAD_ROW);
    }
    // Reachability: every node must be reachable from a root (no cycles or
    // detached components).
    {
        let mut seen = vec![false; n_nodes];
        let mut stack: Vec<u32> = roots.clone();
        let mut reached = 0usize;
        while let Some(cur) = stack.pop() {
            let idx = cur as usize;
            if seen[idx] {
                return Err(STATUS_HIT1_BAD_ROW);
            }
            seen[idx] = true;
            reached += 1;
            let n = nodes[idx];
            for k in 0..n.child_count as usize {
                stack.push(children[n.child_start as usize + k]);
            }
        }
        if reached != n_nodes {
            return Err(STATUS_HIT1_BAD_ROW);
        }
    }

    // Styles: strict decode every row (used or not).
    let mut styles: Vec<HitStyle> = Vec::with_capacity(style_count as usize);
    for i in 0..style_count as usize {
        let base = style_offset as usize + i * HIT1_STYLE_STRIDE_U32;
        let row = &words[base..base + HIT1_STYLE_STRIDE_U32];
        styles.push(decode_style(row)?);
    }

    // Transforms: strict decode every row.
    let mut transforms: Vec<HitTransformRow> = Vec::with_capacity(transform_count as usize);
    for i in 0..transform_count as usize {
        let base = transform_offset as usize + i * HIT1_TRANSFORM_STRIDE_U32;
        let row = &words[base..base + HIT1_TRANSFORM_STRIDE_U32];
        transforms.push(decode_transform(row)?);
    }

    // Boxes: validate every row, then require exact node ownership/order.
    let mut boxes: Vec<HitBox> = Vec::with_capacity(box_count as usize);
    for j in 0..box_count as usize {
        let base = box_offset as usize + j * HIT1_BOX_STRIDE_U32;
        let row = &words[base..base + HIT1_BOX_STRIDE_U32];
        let (node_row, box_index, x, y, w, h, clip) = read_box_row(row)?;
        if node_row as u64 >= n_nodes as u64 {
            return Err(STATUS_HIT1_OUT_OF_RANGE);
        }
        boxes.push(HitBox {
            node_row,
            box_index,
            x,
            y,
            w,
            h,
            clip,
        });
    }
    let mut primary_clip: Vec<Option<Rect>> = vec![None; n_nodes];
    let mut covered: u64 = 0;
    for (i, n) in nodes.iter().enumerate() {
        let mut clip: Option<Rect> = None;
        for k in 0..n.box_count as usize {
            let idx = n.box_start as usize + k;
            let b = &boxes[idx];
            if b.node_row != i as u32 || b.box_index != k as u32 {
                return Err(STATUS_HIT1_BAD_ROW);
            }
            if clip.is_none() && b.clip.is_some() {
                clip = b.clip;
            }
            covered += 1;
        }
        primary_clip[i] = clip;
    }
    if covered != box_count as u64 {
        return Err(STATUS_HIT1_OUT_OF_RANGE);
    }

    // Effective per-node views.
    let mut views: Vec<NodeView> = Vec::with_capacity(n_nodes);
    for n in &nodes {
        let style_opt = if n.style_row != HIT1_AUX_NONE {
            Some(styles[n.style_row as usize])
        } else {
            None
        };
        let base = style_opt.unwrap_or(HitStyle::EMPTY);
        let flags = n.flags as u32;
        let display_none_override = flags & NODE_FLAG_DISPLAY_NONE != 0;
        let display_none = display_none_override || base.display_none;
        let display_contents = if display_none_override {
            false
        } else {
            base.display_contents
        };
        let display_specified = display_none_override || base.display_specified;
        let position = if flags & NODE_FLAG_POSITION_FIXED != 0 {
            4
        } else if flags & NODE_FLAG_POSITION_ABSOLUTE != 0 {
            3
        } else {
            base.position
        };
        let transform_ctx =
            (flags & NODE_FLAG_STACKING_TRANSFORM != 0) || base.transform_ref_present;
        views.push(NodeView {
            has_style: style_opt.is_some(),
            display_none,
            display_contents,
            display_specified,
            display_flex_grid: base.display_flex_grid,
            position,
            overflow_clip_x: base.overflow_clip_x,
            overflow_clip_y: base.overflow_clip_y,
            z_index: base.z_index,
            opacity: base.opacity,
            visibility_hidden: base.visibility_hidden,
            pointer_events_none: base.pointer_events_none,
            radius: base.radius,
            transform_ctx,
            isolation: flags & NODE_FLAG_STACKING_ISOLATION != 0,
            hidden_attr: flags & NODE_FLAG_HIDDEN_ATTR != 0,
            hidden_input: flags & NODE_FLAG_HIDDEN_INPUT != 0,
            has_transform_row: n.transform_row != HIT1_AUX_NONE,
        });
    }

    Ok(HitScene {
        nodes,
        children,
        styles,
        boxes,
        transforms,
        views,
        roots,
        primary_clip,
    })
}

/// Convenience: number of nodes in a decoded scene.
impl HitScene {
    pub fn node_count(&self) -> usize {
        self.nodes.len()
    }
}
