use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use crate::input::{
    bounded_table_span, is_valid_intrinsic_pair, is_valid_viewport_dimension, sanitized_intrinsic_pair, FirstLineText,
    FontMetrics, InlineEntry, LineBox, TextMetrics, Viewport, MAX_TABLE_SPAN, MAX_TEXT_OFFSET,
};

/// M285: cheap Fx-style hasher (multiply-rotate) replacing SipHash for the
/// kernel's internal maps. This drops the SipHash13 code that the FULL first
/// call used to pay Liftoff for, shrinking touched codesize.
///
/// Safety invariant (verified against every consumer): no production
/// iteration over these maps/sets can affect output order, because every
/// iteration is one of:
/// - membership-only: `seen_extra` (duplicate key rejection in
///   `decode_style_extras`), `removed_set`, and `force_output` (write-only:
///   inserted/removed/cleared, never read);
/// - lookup-only: `id_to_slot`, `style_ids`, `texts`,
///   `subtree_cache` (`SESSIONS`), `digest_index`, `quick_index`,
///   `LinesOf.map`, `subgrid_origins`, `out_of_flow_cache`, `runs_before`,
///   and `V1Source.paths`;
/// - per-list re-sort by an explicit order key: `build_full_session` /
///   `sort_children_of` sort each node's `children` list by recorded
///   (order, node_id); parent reachability never relies on hash iteration
///   order (`validate_parent_chains` walks the recorded parent array);
/// - independent per-entry mutation: `LayoutCache::into_parts*` only
///   converts each entry in place (`entries.values_mut()`), and the
///   `touched` Vec it returns is discarded/insertion-ordered by its
///   caller (`WASM_BODY7_FAST` uses `touched_vec` insertion order);
/// - membership-based name resolution: `parse_areas` results feed
///   `add_area_names`, whose appends only matter through
///   `find_named`/`find_named_span` membership tests
///   (`any(|n| n == name)`), never through per-line name ordering.
///
/// Keys are host-generated (node/style ids, slot indices, style field
/// names, template digests), not attacker-controlled, so a weak
/// non-cryptographic hasher is sufficient. `Eq` resolves any collisions,
/// so correctness never depends on hash quality.
///
/// Trailing-NUL tradeoff: `write` zero-pads the <8-byte remainder into a
/// zeroed `[u8; 8]` word and mixes no length. Since `str` hashing is
/// `write(bytes)` then `write_u8(0xff)`, `""` hashes like `"\0"` and
/// `"a"` like `"a\0"` ... `"a\0\0\0\0\0\0\0"`. These extra collisions only
/// cost a few `Eq` comparisons; string keys here are host-generated
/// (area/style names), so this is acceptable. If future string keys ever
/// matter, mix `rem.len()` / total length into the remainder word.
#[derive(Default)]
pub(crate) struct FxHasher {
    hash: u64,
}

const FX_SEED: u64 = 0x51_7c_c1_b7_27_22_0a_95;

impl FxHasher {
    #[inline]
    fn add(&mut self, word: u64) {
        self.hash = (self.hash.rotate_left(5) ^ word).wrapping_mul(FX_SEED);
    }
}

impl std::hash::Hasher for FxHasher {
    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        let mut chunks = bytes.chunks_exact(8);
        for c in &mut chunks {
            self.add(u64::from_le_bytes(c.try_into().unwrap()));
        }
        let rem = chunks.remainder();
        if !rem.is_empty() {
            let mut buf = [0u8; 8];
            buf[..rem.len()].copy_from_slice(rem);
            self.add(u64::from_le_bytes(buf));
        }
    }

    #[inline]
    fn write_u8(&mut self, n: u8) { self.add(n as u64); }
    #[inline]
    fn write_u16(&mut self, n: u16) { self.add(n as u64); }
    #[inline]
    fn write_u32(&mut self, n: u32) { self.add(n as u64); }
    #[inline]
    fn write_u64(&mut self, n: u64) { self.add(n); }
    #[inline]
    fn write_usize(&mut self, n: usize) { self.add(n as u64); }
    #[inline]
    fn write_i32(&mut self, n: i32) { self.add(n as u64); }
    #[inline]
    fn write_i64(&mut self, n: i64) { self.add(n as u64); }
    #[inline]
    fn write_isize(&mut self, n: isize) { self.add(n as u64); }

    #[inline]
    fn finish(&self) -> u64 {
        self.hash
    }
}

pub(crate) type FxBuildHasher = std::hash::BuildHasherDefault<FxHasher>;
pub(crate) type FxHashMap<K, V> = HashMap<K, V, FxBuildHasher>;
pub(crate) type FxHashSet<T> = HashSet<T, FxBuildHasher>;

use crate::layout::{
    run_layout_source, style_field_index, style_field_key, BoxRecord, CacheScratch, CachedSubtree, CompiledStyle,
    LayoutCache, LayoutSource, StyleRaw, TemplateMode, WASM_BODY10_FAST, WASM_BODY11_FAST,
    STYLE_FIELD_COUNT, WASM_BODY9_FAST,
};

pub const AUDIT_STATUS_OK: u32 = 0;
pub const AUDIT_STATUS_RESYNC: u32 = 1;
pub const AUDIT_STATUS_PROTOCOL_ERROR: u32 = 2;

pub const AUDIT_STEP_FULL: u32 = 0;
pub const AUDIT_STEP_DELTA: u32 = 1;

pub const AUDIT_NODE_STRIDE: u32 = 64;
pub const AUDIT_NODE_OFF_NODE_ID: u32 = 0;
pub const AUDIT_NODE_OFF_PARENT_LOCAL: u32 = 4;
pub const AUDIT_NODE_OFF_STYLE_ID: u32 = 8;
pub const AUDIT_NODE_OFF_FLAGS: u32 = 12;
pub const AUDIT_NODE_OFF_TEXT_INDEX: u32 = 16;
pub const AUDIT_NODE_OFF_TEXT_BYTE_OFFSET: u32 = 16;
pub const AUDIT_NODE_OFF_ORDER: u32 = 20;
pub const AUDIT_NODE_OFF_AUX_OFFSET: u32 = 24;
pub const AUDIT_NODE_OFF_FIRST_FONT_METRICS_OFFSET: u32 = 24;
pub const AUDIT_NODE_OFF_FIRST_STYLE_ID: u32 = 28;
pub const AUDIT_NODE_OFF_INTRINSIC_W: u32 = 32;
pub const AUDIT_NODE_OFF_INTRINSIC_H: u32 = 36;
pub const AUDIT_NODE_OFF_COL_SPAN: u32 = 40;
pub const AUDIT_NODE_OFF_ROW_SPAN: u32 = 44;
pub const AUDIT_NODE_OFF_TAG_OFF: u32 = 48;
pub const AUDIT_NODE_OFF_TAG_LEN: u32 = 52;
pub const AUDIT_NODE_OFF_RESERVED_56: u32 = 56;
pub const AUDIT_NODE_OFF_PARENT_NODE_ID: u32 = 56;
pub const AUDIT_NODE_OFF_RESERVED_60: u32 = 60;

pub const AUDIT_NODE_FLAG_REMOVE: u32 = 1 << 0;
pub const AUDIT_NODE_FLAG_REPLACE_CHILDREN: u32 = 1 << 1;
pub const AUDIT_NODE_FLAG_HAS_TEXT: u32 = 1 << 2;
pub const AUDIT_NODE_FLAG_IS_NEW: u32 = 1 << 3;
pub const AUDIT_NODE_FLAG_MOVE: u32 = 1 << 4;
pub const AUDIT_NODE_FLAG_SET_STYLE: u32 = 1 << 5;
pub const AUDIT_NODE_FLAG_SET_TEXT: u32 = 1 << 6;
pub const AUDIT_NODE_FLAG_HAS_INTRINSIC: u32 = 1 << 7;
pub const AUDIT_NODE_FLAG_TRANSFORM_CB: u32 = 1 << 8;
pub const AUDIT_NODE_FLAG_FIRST_LINE: u32 = 1 << 9;
pub const AUDIT_NODE_FLAG_KEEP_PARENT: u32 = 1 << 10;
pub const AUDIT_NODE_FLAG_HAS_FONT_METRICS: u32 = 1 << 11;
pub const AUDIT_NODE_FLAG_HAS_FIRST_FONT_METRICS: u32 = 1 << 12;
pub const AUDIT_NODE_FLAG_NO_TEXT_METRICS: u32 = 1 << 13;
pub const AUDIT_NODE_FLAG_PARENT_BY_ID: u32 = 1 << 14;
pub const AUDIT_NODE_FLAG_SET_TAG: u32 = 1 << 15;
pub const AUDIT_NODE_FLAG_CLEAR_FIRST_LINE: u32 = 1 << 16;
pub const AUDIT_NODE_FLAG_SET_SPAN: u32 = 1 << 17;

pub const AUDIT_ROOT_LOCAL: i32 = -1;
pub const AUDIT_PARENT_UNCHANGED: i32 = -2;
pub const AUDIT_NO_CHANGE_U32: u32 = u32::MAX;

pub const AUDIT_OUTPUT_STRIDE: u32 = 12;
pub const AUDIT_OUT_NODE_ID: usize = 0;
pub const AUDIT_OUT_X: usize = 1;
pub const AUDIT_OUT_Y: usize = 2;
pub const AUDIT_OUT_W: usize = 3;
pub const AUDIT_OUT_H: usize = 4;
pub const AUDIT_OUT_CONTENT_X: usize = 5;
pub const AUDIT_OUT_CONTENT_Y: usize = 6;
pub const AUDIT_OUT_CONTENT_W: usize = 7;
pub const AUDIT_OUT_CONTENT_H: usize = 8;
pub const AUDIT_OUT_BASELINE_Y: usize = 9;
pub const AUDIT_OUT_BOX_FLAGS: usize = 10;
pub const AUDIT_OUT_LINE_COUNT: usize = 11;

pub const AUDIT_OUT_FLAG_RECT: u32 = 1;
pub const AUDIT_OUT_FLAG_CONTENT: u32 = 2;

// M1217: cap on a single ensure-capacity grow. A forged u32::MAX request
// must not abort the instance with a multi-GiB resize; legitimate frames
// need at most node_count (<= 1M, enforced in step_on_input) * 64 B of
// input plus style/aux of the same order.
pub(crate) const MAX_BUFFER_BYTES: usize = 512 * 1024 * 1024;

// M522: per-line LineBox output (read-only side buffer, 8 f32 per line row):
// [node_id, line_index, start_char, end_char, x, width, baseline_y, flags].
// Rows follow box output slot order (live_slots ascending), then line_index
// ascending within a node. x/width/baseline_y are global CSS px in the same
// coordinate space as the box rect; start_char/end_char are character offsets
// relative to node text (kernel LineBox convention). Flags: bit0 = first line
// of the node (line_index == 0), bit1 = last line of the node.
pub const AUDIT_LINE_STRIDE: u32 = 8;
pub const AUDIT_LINE_NODE_ID: usize = 0;
pub const AUDIT_LINE_INDEX: usize = 1;
pub const AUDIT_LINE_START: usize = 2;
pub const AUDIT_LINE_END: usize = 3;
pub const AUDIT_LINE_X: usize = 4;
pub const AUDIT_LINE_WIDTH: usize = 5;
pub const AUDIT_LINE_BASELINE_Y: usize = 6;
pub const AUDIT_LINE_FLAGS: usize = 7;

pub const AUDIT_LINE_FLAG_FIRST: u32 = 1;
pub const AUDIT_LINE_FLAG_LAST: u32 = 2;

const ROOT_SENTINEL: u32 = 0xFFFF_FFFF;
const STYLE_TYPED_MARKER: u8 = 0xFF;
const STYLE_SCHEMA_REV: u8 = 2;
const INHERITED_MASK: u16 = crate::style::MASK_FONT | crate::style::MASK_TEXT;


#[derive(Clone, PartialEq)]
struct TextBundle {
    text: String,
    inline: Option<Vec<InlineEntry>>,
    text_metrics: Option<TextMetrics>,
    font_metrics: Option<FontMetrics>,
    metrics_rev: u32,
}

impl Default for TextBundle {
    fn default() -> Self {
        Self {
            text: String::new(),
            inline: None,
            text_metrics: None,
            font_metrics: None,
            metrics_rev: 0,
        }
    }
}

#[derive(Clone, PartialEq)]
struct FirstLineRef {
    style_idx: usize,
    font_metrics: Option<FontMetrics>,
}

#[derive(Clone, PartialEq)]
struct NodeSlot {
    node_id: u32,
    parent: Option<usize>,
    children: Vec<usize>,
    order: u32,
    style_idx: usize,
    text_ref: u32,
    tag_flags: u8,
    col_span: usize,
    row_span: usize,
    transform_containing_block: bool,
    intrinsic: Option<[f32; 2]>,
    first_line: Option<FirstLineRef>,
}

struct SessionTree {
    slots: Vec<Option<NodeSlot>>,
    free_slots: Vec<usize>,
    id_to_slot: FxHashMap<u32, usize>,
    live_slots: Vec<usize>,
    live_order_dirty: bool,
    roots: Vec<usize>,
    fixed_slots: Vec<usize>,
    styles: Vec<CompiledStyle>,
    style_ids: FxHashMap<u32, usize>,
    texts: FxHashMap<u32, TextBundle>,
    free_text_refs: Vec<u32>,
    next_text_ref: u32,
    dirty: FxHashSet<usize>,
    force_output: FxHashSet<usize>,
    subtree_cache: FxHashMap<usize, Vec<CachedSubtree>>,
    cache_scratch: CacheScratch,
    last_viewport: Option<(u32, u32, u32)>,
    awaiting_full: bool,
}

impl SessionTree {
    fn new() -> Self {
        Self {
            slots: Vec::new(),
            free_slots: Vec::new(),
            id_to_slot: FxHashMap::default(),
            live_slots: Vec::new(),
            live_order_dirty: false,
            roots: Vec::new(),
            fixed_slots: Vec::new(),
            styles: Vec::new(),
            style_ids: FxHashMap::default(),
            texts: FxHashMap::default(),
            free_text_refs: Vec::new(),
            next_text_ref: 0,
            dirty: FxHashSet::default(),
            force_output: FxHashSet::default(),
            subtree_cache: FxHashMap::default(),
            cache_scratch: CacheScratch::default(),
            last_viewport: None,
            awaiting_full: true,
        }
    }

    fn with_capacity(hint: usize) -> Self {
        let map_cap = hint.max(1);
        let root_cap = hint.clamp(1, 16);
        Self {
            slots: Vec::with_capacity(hint),
            free_slots: Vec::new(),
            id_to_slot: FxHashMap::with_capacity_and_hasher(map_cap, Default::default()),
            live_slots: Vec::with_capacity(hint),
            live_order_dirty: false,
            roots: Vec::with_capacity(root_cap),
            fixed_slots: Vec::new(),
            styles: Vec::new(),
            style_ids: FxHashMap::with_capacity_and_hasher(map_cap, Default::default()),
            texts: FxHashMap::with_capacity_and_hasher(map_cap, Default::default()),
            free_text_refs: Vec::new(),
            next_text_ref: 0,
            dirty: FxHashSet::with_capacity_and_hasher(map_cap, Default::default()),
            force_output: FxHashSet::default(),
            subtree_cache: FxHashMap::with_capacity_and_hasher(map_cap, Default::default()),
            cache_scratch: CacheScratch::default(),
            last_viewport: None,
            awaiting_full: true,
        }
    }

    fn alloc_text_ref(&mut self, bundle: TextBundle) -> u32 {
        let id = match self.free_text_refs.pop() {
            Some(recycled) => recycled,
            None => {
                let next = self.next_text_ref.wrapping_add(1);
                if next != 0 && next > self.next_text_ref {
                    // M383: every id <= next_text_ref is live while the free
                    // list is empty (released ids are always pushed there and
                    // reused first), so the sequential id needs no map probe.
                    self.next_text_ref = next;
                    next
                } else {
                    loop {
                        self.next_text_ref = self.next_text_ref.wrapping_add(1);
                        if self.next_text_ref != 0 && !self.texts.contains_key(&self.next_text_ref) {
                            break;
                        }
                    }
                    self.next_text_ref
                }
            }
        };
        self.texts.insert(id, bundle);
        id
    }

    fn release_text_ref(&mut self, id: u32) {
        if id == 0 {
            return;
        }
        // M476: alloc_text_ref always mints a fresh id per slot, so ref count is always 1 and
        // the old ref-count map only duplicated texts.keys() presence.
        if self.texts.remove(&id).is_some() {
            self.free_text_refs.push(id);
        }
    }

    fn mark_dirty_with_ancestors(&mut self, slot: usize) {
        let mut cursor = Some(slot);
        let mut guard = 0usize;
        while let Some(current) = cursor {
            if guard > self.slots.len() {
                break;
            }
            guard += 1;
            let parent = match self.slots.get(current).and_then(|slot| slot.as_ref()) {
                Some(node) => node.parent,
                None => break,
            };
            if !self.dirty.insert(current) {
                break;
            }
            cursor = parent;
        }
    }

    fn mark_dirty_subtree(&mut self, slot: usize) {
        if self.slots.get(slot).and_then(|entry| entry.as_ref()).is_none() {
            return;
        }
        self.mark_dirty_with_ancestors(slot);
        let slots_len = self.slots.len();
        let mut stack: Vec<usize> = Vec::new();
        if let Some(node) = self.slots.get(slot).and_then(|entry| entry.as_ref()) {
            for &kid in node.children.iter().rev() {
                stack.push(kid);
            }
        }
        let Self { slots, dirty, .. } = self;
        let mut steps = 0usize;
        while let Some(current) = stack.pop() {
            steps += 1;
            if steps > slots_len.saturating_add(1) {
                break;
            }
            let Some(node) = slots.get(current).and_then(|entry| entry.as_ref()) else {
                continue;
            };
            dirty.insert(current);
            for &kid in node.children.iter().rev() {
                stack.push(kid);
            }
        }
    }

    fn mark_subtree_output(&mut self, slot: usize) {
        if self.slots.get(slot).and_then(|entry| entry.as_ref()).is_none() {
            return;
        }
        let mut stack = vec![slot];
        while let Some(current) = stack.pop() {
            let Some(node) = self.slots.get(current).and_then(|entry| entry.as_ref()) else {
                continue;
            };
            self.force_output.insert(current);
            for &kid in node.children.iter().rev() {
                stack.push(kid);
            }
        }
    }

    fn mark_all_dirty(&mut self) {
        self.dirty.extend(self.live_slots.iter().copied());
    }

    fn sort_children_of(&mut self, owner: usize) {
        let count = match self.slots.get(owner).and_then(|slot| slot.as_ref()) {
            Some(node) => node.children.len(),
            None => return,
        };
        if count < 2 {
            return;
        }
        let mut kids = match self.slots.get_mut(owner).and_then(|slot| slot.as_mut()) {
            Some(node) => std::mem::take(&mut node.children),
            None => return,
        };
        if count <= LOCAL_SORT_INSERTION_MAX {
            stable_sort_slots_small(&self.slots, &mut kids);
        } else {
            stable_sort_slots_large(&self.slots, &mut kids);
        }
        if let Some(node) = self.slots.get_mut(owner).and_then(|slot| slot.as_mut()) {
            node.children = kids;
        }
    }

    fn sort_roots(&mut self) {
        let count = self.roots.len();
        if count < 2 {
            return;
        }
        if count <= LOCAL_SORT_INSERTION_MAX {
            stable_sort_slots_small(&self.slots, &mut self.roots);
        } else {
            let Self { slots, roots, .. } = self;
            stable_sort_slots_large(slots, roots);
        }
    }

    fn rebuild_derived(&mut self) {
        self.live_slots.clear();
        self.live_slots.reserve(self.slots.len());
        self.roots.clear();
        self.fixed_slots.clear();
        for (index, slot) in self.slots.iter().enumerate() {
            if let Some(node) = slot {
                self.live_slots.push(index);
                if self.styles.get(node.style_idx).map(|s| s.is_fixed()).unwrap_or(false) {
                    self.fixed_slots.push(index);
                }
            }
        }
        for entry in self.slots.iter_mut() {
            if let Some(node) = entry {
                node.children.clear();
            }
        }
        let mut roots: Vec<usize> = Vec::new();
        let snapshot_parents: Vec<Option<usize>> = self.slots.iter().map(|entry| entry.as_ref().and_then(|n| n.parent)).collect();
        for index in 0..self.slots.len() {
            if self.slots[index].is_none() {
                continue;
            }
            match snapshot_parents[index] {
                Some(parent) if parent < self.slots.len() && parent != index => {
                    if self.slots[parent].is_some() {
                        if let Some(Some(parent_node)) = self.slots.get_mut(parent) {
                            parent_node.children.push(index);
                        }
                    } else {
                        if let Some(Some(n)) = self.slots.get_mut(index) {
                            n.parent = None;
                        }
                        roots.push(index);
                    }
                }
                _ => {
                    if snapshot_parents[index].is_some() {
                        if let Some(Some(n)) = self.slots.get_mut(index) {
                            n.parent = None;
                        }
                    }
                    roots.push(index);
                }
            }
        }
        self.roots = roots;
        for index in 0..self.slots.len() {
            if self.slots[index].is_some() {
                self.sort_children_of(index);
            }
        }
        self.sort_roots();
        self.live_order_dirty = false;
    }

    fn sorted_live_slots(&mut self) -> &[usize] {
        if self.live_order_dirty {
            self.sort_live_slots_cold();
        }
        self.live_slots.as_slice()
    }

    #[cold]
    #[inline(never)]
    fn sort_live_slots_cold(&mut self) {
        // M363: local ascending sort keeps the std slice::sort_unstable
        // monomorphization out of the binary; live_slots entries are unique
        // slot indices so the sorted result is identical.
        sort_live_indices(&mut self.live_slots);
        self.live_order_dirty = false;
    }

    fn validate_tree(&self) -> bool {
        for &root in &self.roots {
            if self.slots.get(root).and_then(|s| s.as_ref()).map_or(true, |n| n.parent.is_some()) {
                return false;
            }
        }
        let mut visited = vec![false; self.slots.len()];
        let mut stack: Vec<usize> = self.roots.iter().rev().copied().collect();
        while let Some(current) = stack.pop() {
            if current >= self.slots.len() || visited[current] {
                return false;
            }
            visited[current] = true;
            let Some(node) = self.slots[current].as_ref() else { return false };
            for &kid in &node.children {
                stack.push(kid);
            }
        }
        self.live_slots.iter().all(|&slot| visited[slot])
    }

    fn layout_and_write(&mut self, viewport: Viewport, _full: bool, output: &mut Vec<f32>, line_output: &mut Vec<f32>) -> Result<(), ()> {
        self.sorted_live_slots();
        let vp_key = (viewport.width.to_bits(), viewport.height.to_bits(), 0u32);
        if self.last_viewport != Some(vp_key) {
            self.mark_all_dirty();
            if !self.subtree_cache.is_empty() {
                clear_subtree_cache_cold(&mut self.subtree_cache);
            }
            self.cache_scratch = CacheScratch::default();
        }

        let mut cache = LayoutCache::new_with_scratch(
            std::mem::take(&mut self.dirty),
            std::mem::take(&mut self.subtree_cache),
            std::mem::take(&mut self.cache_scratch),
        );
        cache.configure_template(TemplateMode::Off, true);

        let (mut out_boxes, cache_out) = {
            let tree: &SessionTree = &*self;
            let bundles: Vec<Option<&TextBundle>> = tree
                .slots
                .iter()
                .map(|slot| slot.as_ref().and_then(|node| tree.texts.get(&node.text_ref)))
                .collect();
            let source = AuditSource { tree, bundles: &bundles };
            run_layout_source(&viewport, source, &tree.styles, Some(cache))
        };

        let (
            entries,
            _hits,
            _misses,
            _reflow_nodes,
            touched_out,
            mut dirty_slots,
            mut cache_scratch,
        ) = cache_out.expect("cached layout returns cache").into_parts_with_scratch();

        self.subtree_cache = entries;
        // M434: recycle the frame touched buffer into the scratch pool instead of
        // dropping it (into_parts_with_scratch hands it out and leaves Vec::new()).
        cache_scratch.put_touched(touched_out);
        self.cache_scratch = cache_scratch;

        output.clear();
        output.reserve(self.live_slots.len() * AUDIT_OUTPUT_STRIDE as usize);
        line_output.clear();
        write_output_rows(&self.slots, &self.live_slots, &out_boxes, output, line_output);

        dirty_slots.clear();
        self.dirty = dirty_slots;
        self.force_output.clear();

        recycle_frame_buffers(&mut self.cache_scratch, &mut out_boxes);

        self.last_viewport = Some(vp_key);
        Ok(())
    }
}

fn sort_live_indices(items: &mut [usize]) {
    let n = items.len();
    if n < 2 {
        return;
    }
    if n <= LOCAL_SORT_INSERTION_MAX {
        sort_live_indices_small(items);
    } else {
        sort_live_indices_large(items);
    }
}

fn sort_live_indices_small(items: &mut [usize]) {
    for i in 1..items.len() {
        let cur = items[i];
        let mut j = i;
        while j > 0 && items[j - 1] > cur {
            items[j] = items[j - 1];
            j -= 1;
        }
        items[j] = cur;
    }
}

#[cold]
#[inline(never)]
fn sort_live_indices_large(items: &mut [usize]) {
    let n = items.len();
    let mut scratch: Vec<usize> = vec![0usize; n];
    let mut width = 1usize;
    while width < n {
        let mut start = 0usize;
        while start < n {
            // M1217: checked arithmetic; `start + width * 2` must not wrap
            // when n approaches the 1M node cap (all three local sorts).
            let mid = start.checked_add(width).map_or(n, |v| v.min(n));
            let doubled = width.checked_mul(2).unwrap_or(n);
            let end = start.checked_add(doubled).map_or(n, |v| v.min(n));
            let (mut left, mut right, mut out) = (start, mid, start);
            while left < mid && right < end {
                let a = items[left];
                let b = items[right];
                if a <= b {
                    scratch[out] = a;
                    left += 1;
                } else {
                    scratch[out] = b;
                    right += 1;
                }
                out += 1;
            }
            while left < mid {
                scratch[out] = items[left];
                left += 1;
                out += 1;
            }
            while right < end {
                scratch[out] = items[right];
                right += 1;
                out += 1;
            }
            start = end;
        }
        items.copy_from_slice(&scratch[..n]);
        width = width.checked_mul(2).unwrap_or(n);
    }
}

#[cold]
#[inline(never)]
fn clear_subtree_cache_cold(cache: &mut FxHashMap<usize, Vec<CachedSubtree>>) {
    cache.clear();
}

#[inline(never)]
fn write_output_rows(
    slots: &[Option<NodeSlot>],
    ordered: &[usize],
    out_boxes: &[Option<BoxRecord>],
    output: &mut Vec<f32>,
    line_output: &mut Vec<f32>,
) {
    for &slot_index in ordered {
        let node_id = slots[slot_index].as_ref().map(|n| n.node_id).unwrap_or(0);
        let (rect, content, baseline, lines_len, flags) =
            match out_boxes.get(slot_index).and_then(|entry| entry.as_ref()) {
                Some(record) => (
                    record.rect,
                    record.content,
                    record.lines.first().map(|line| line.baseline).unwrap_or(0.0),
                    record.lines.len(),
                    AUDIT_OUT_FLAG_RECT | AUDIT_OUT_FLAG_CONTENT,
                ),
                None => ([0.0; 4], [0.0; 4], 0.0, 0, 0u32),
            };
        push_box_row(output, node_id, rect, content, baseline, flags, lines_len);
        if lines_len > 0 {
            if let Some(record) = out_boxes.get(slot_index).and_then(|entry| entry.as_ref()) {
                push_line_rows(line_output, node_id, &record.lines);
            }
        }
    }
}

// M522: out-of-line so the text-free hot path only pays a zero-length branch;
// rows are appended in (slot order, line_index) order while record.lines is
// still alive (before recycle_frame_buffers returns the Vec to the pool).
#[inline(never)]
fn push_line_rows(line_output: &mut Vec<f32>, node_id: u32, lines: &[LineBox]) {
    let last = lines.len() - 1;
    for (line_index, line) in lines.iter().enumerate() {
        let mut flags = 0u32;
        if line_index == 0 {
            flags |= AUDIT_LINE_FLAG_FIRST;
        }
        if line_index == last {
            flags |= AUDIT_LINE_FLAG_LAST;
        }
        let row: [f32; AUDIT_LINE_STRIDE as usize] = [
            node_id as f32,
            line_index as f32,
            line.start as f32,
            line.end as f32,
            line.x,
            line.width,
            line.baseline,
            flags as f32,
        ];
        line_output.extend_from_slice(&row);
    }
}

#[inline(never)]
fn recycle_frame_buffers(cache_scratch: &mut CacheScratch, out_boxes: &mut Vec<Option<BoxRecord>>) {
    if WASM_BODY10_FAST {
        for slot in out_boxes.iter_mut() {
            if let Some(record) = slot.as_mut() {
                let lines = std::mem::take(&mut record.lines);
                cache_scratch.recycle_output_lines(lines);
            }
        }
    }
    if WASM_BODY11_FAST {
        cache_scratch.put_engine_out(std::mem::take(out_boxes));
    }
}

fn push_box_row(
    output: &mut Vec<f32>,
    node_id: u32,
    rect: [f32; 4],
    content: [f32; 4],
    baseline: f32,
    flags: u32,
    lines_len: usize,
) {
    let row: [f32; AUDIT_OUTPUT_STRIDE as usize] = [
        node_id as f32,
        rect[0],
        rect[1],
        rect[2],
        rect[3],
        content[0],
        content[1],
        content[2],
        content[3],
        baseline,
        flags as f32,
        lines_len as f32,
    ];
    output.extend_from_slice(&row);
}

#[derive(Clone, Copy)]
struct AuditSource<'a> {
    tree: &'a SessionTree,
    bundles: &'a [Option<&'a TextBundle>],
}

impl<'a> AuditSource<'a> {
    /// M363: single out-of-line TextBundle lookup shared by the five
    /// LayoutSource accessors instead of five inlined hash lookups.
    /// M457 prototype: slot -> bundle pointer table built once per layout pass, so the
    /// ~3 accessor probes per node are direct indexing instead of HashMap lookups.
    #[inline(never)]
    fn bundle_of(&self, index: usize) -> Option<&'a TextBundle> {
        self.bundles.get(index).copied().flatten()
    }
}

impl<'a> LayoutSource<'a> for AuditSource<'a> {
    fn slot_count(&self) -> usize {
        self.tree.slots.len()
    }
    fn live_slots(&self) -> &'a [usize] {
        self.tree.live_slots.as_slice()
    }
    fn roots(&self) -> &'a [usize] {
        self.tree.roots.as_slice()
    }
    fn children(&self, index: usize) -> &'a [usize] {
        self.tree.slots.get(index).and_then(|s| s.as_ref()).map(|n| n.children.as_slice()).unwrap_or(&[])
    }
    fn parent(&self, index: usize) -> Option<usize> {
        self.tree.slots.get(index).and_then(|s| s.as_ref()).and_then(|n| n.parent)
    }
    fn lookup_path(&self, path: &str) -> Option<usize> {
        let id: u32 = path.strip_prefix('n')?.parse().ok()?;
        self.tree.id_to_slot.get(&id).copied()
    }
    fn style_index(&self, index: usize) -> usize {
        self.tree.slots.get(index).and_then(|s| s.as_ref()).map(|n| n.style_idx).unwrap_or(0)
    }
    fn first_line_style_index(&self, index: usize) -> Option<usize> {
        self.tree.slots.get(index).and_then(|s| s.as_ref())?.first_line.as_ref().map(|f| f.style_idx)
    }
    fn first_line_font_metrics(&self, index: usize) -> Option<&'a FontMetrics> {
        self.tree.slots.get(index).and_then(|s| s.as_ref())?.first_line.as_ref()?.font_metrics.as_ref()
    }
    fn text(&self, index: usize) -> &'a str {
        self.bundle_of(index).map(|t| t.text.as_str()).unwrap_or("")
    }
    fn tag(&self, index: usize) -> &'a str {
        // M383: only v2_template's canonicalization/quicking reads the raw
        // tag string, and AuditSource runs with TemplateMode::Off + disabled
        // (audit_abi::layout_and_write), so the classified literals are enough
        // for that unreachable path. Layout itself uses tag_flags.
        match self.tag_flags(index) {
            crate::layout::TAG_BUTTON => "button",
            crate::layout::TAG_INPUT => "input",
            crate::layout::TAG_SELECT => "select",
            crate::layout::TAG_TEXTAREA => "textarea",
            crate::layout::TAG_BR => "br",
            _ => "",
        }
    }
    fn tag_flags(&self, index: usize) -> u8 {
        self.tree.slots.get(index).and_then(|s| s.as_ref()).map(|n| n.tag_flags).unwrap_or(0)
    }
    fn intrinsic(&self, index: usize) -> Option<[f32; 2]> {
        // M1217: drop non-finite/negative intrinsic sizes at the source
        // boundary so ratio division downstream never sees NaN/Inf.
        self.tree
            .slots
            .get(index)
            .and_then(|s| s.as_ref())
            .and_then(|n| n.intrinsic)
            .and_then(|[w, h]| sanitized_intrinsic_pair(w, h))
    }
    fn col_span(&self, index: usize) -> usize {
        self.tree.slots.get(index).and_then(|s| s.as_ref()).map(|n| bounded_table_span(n.col_span)).unwrap_or(1)
    }
    fn row_span(&self, index: usize) -> usize {
        self.tree.slots.get(index).and_then(|s| s.as_ref()).map(|n| bounded_table_span(n.row_span)).unwrap_or(1)
    }
    fn transform_containing_block(&self, index: usize) -> bool {
        self.tree.slots.get(index).and_then(|s| s.as_ref()).map(|n| n.transform_containing_block).unwrap_or(false)
    }
    fn text_metrics(&self, index: usize) -> Option<&'a TextMetrics> {
        self.bundle_of(index).and_then(|t| t.text_metrics.as_ref())
    }
    fn font_metrics(&self, index: usize) -> Option<&'a FontMetrics> {
        self.bundle_of(index).and_then(|t| t.font_metrics.as_ref())
    }
    fn inline(&self, index: usize) -> Option<&'a Vec<InlineEntry>> {
        self.bundle_of(index).and_then(|t| t.inline.as_ref())
    }
    fn metrics_rev(&self, index: usize) -> u32 {
        self.bundle_of(index).map(|t| t.metrics_rev).unwrap_or(0)
    }
    fn fixed_slots(&self) -> Option<&'a [usize]> {
        Some(self.tree.fixed_slots.as_slice())
    }
}

/// M383: wire strings on the hot FULL path are ASCII; a byte scan validates
/// that case without compiling std's 1.8 KB UTF-8 validator into the touched
/// set. Non-ASCII input still goes through std::str::from_utf8, so the
/// accepted/rejected set is identical to before (including overlongs,
/// surrogates and truncated sequences).
#[inline(never)]
fn decode_utf8(bytes: &[u8]) -> Result<&str, ()> {
    if bytes.is_ascii() {
        // SAFETY: every byte is < 0x80, which is always valid UTF-8.
        return Ok(unsafe { std::str::from_utf8_unchecked(bytes) });
    }
    std::str::from_utf8(bytes).map_err(|_| ())
}

struct ByteReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> ByteReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }
    fn remaining(&self) -> usize {
        self.data.len().saturating_sub(self.pos)
    }
    fn take(&mut self, n: usize) -> Result<&'a [u8], ()> {
        if n > self.remaining() {
            return Err(());
        }
        // M1217: end fits because n <= remaining <= len - pos, but spell
        // the addition checked so the invariant is local, not derived.
        let end = self.pos.checked_add(n).ok_or(())?;
        let out = &self.data[self.pos..end];
        self.pos = end;
        Ok(out)
    }
    fn u8(&mut self) -> Result<u8, ()> {
        Ok(self.take(1)?[0])
    }
    fn bool_(&mut self) -> Result<bool, ()> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(()),
        }
    }
    fn u32le(&mut self) -> Result<u32, ()> {
        let b = self.take(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }
    fn u64le(&mut self) -> Result<u64, ()> {
        let lo = self.u32le()? as u64;
        let hi = self.u32le()? as u64;
        Ok(lo | (hi << 32))
    }
    #[inline(never)]
    fn f32le(&mut self) -> Result<f32, ()> {
        Ok(f32::from_bits(self.u32le()?))
    }
    // M1217: metric/geometry floats must be finite. The wire format carries
    // f32 bits verbatim, so a forged NaN/Inf would otherwise poison layout
    // (max() drops NaN asymmetrically, Inf propagates into box output).
    // Style *numbers* already reject non-finite f64; do the same for f32 metrics.
    #[inline(never)]
    fn finite_f32le(&mut self) -> Result<f32, ()> {
        let v = self.f32le()?;
        if v.is_finite() { Ok(v) } else { Err(()) }
    }
    fn varint(&mut self) -> Result<u32, ()> {
        let mut value = 0u32;
        for index in 0..5 {
            let byte = self.u8()?;
            if index == 4 && byte > 0x0F {
                return Err(());
            }
            // M1217: index <= 4 so shift <= 28; checked_shl keeps the bound explicit.
            value |= ((byte & 0x7F) as u32).checked_shl((index * 7) as u32).ok_or(())?;
            if byte & 0x80 == 0 {
                return Ok(value);
            }
        }
        Err(())
    }
    fn count(&mut self) -> Result<usize, ()> {
        let count = self.varint()? as usize;
        if count > self.remaining() {
            return Err(());
        }
        Ok(count)
    }
    #[inline(never)]
    fn opt_f32(&mut self) -> Result<Option<f32>, ()> {
        if self.bool_()? {
            Ok(Some(self.finite_f32le()?))
        } else {
            Ok(None)
        }
    }
    fn string_ref(&mut self) -> Result<&'a str, ()> {
        let len = self.varint()? as usize;
        if len > self.remaining() {
            return Err(());
        }
        decode_utf8(self.take(len)?)
    }
    fn opt_f32_array(&mut self) -> Result<Option<Vec<f32>>, ()> {
        if self.bool_()? {
            let len = self.count()?;
            let mut out = Vec::with_capacity(len.min(4096));
            for _ in 0..len {
                out.push(self.finite_f32le()?);
            }
            Ok(Some(out))
        } else {
            Ok(None)
        }
    }
}

fn decode_style_value(r: &mut ByteReader) -> Result<StyleRaw, ()> {
    match r.u8()? {
        0 => Ok(StyleRaw::Null),
        1 => Ok(StyleRaw::Str(r.string_ref()?.into())),
        2 => {
            let bits = r.u64le()?;
            let number = f64::from_bits(bits);
            if !number.is_finite() {
                return Err(());
            }
            Ok(StyleRaw::Num(number))
        }
        3 => Ok(StyleRaw::Bool(r.bool_()?)),
        _ => Err(()),
    }
}

fn decode_style_value_arena(r: &mut ByteReader, arena: &mut String) -> Result<StyleRaw, ()> {
    let tag = r.u8()?;
    if tag == 1 {
        let text = r.string_ref()?;
        let start = arena.len() as u32;
        arena.push_str(text);
        return Ok(StyleRaw::Span(start, text.len() as u32));
    }
    decode_style_value_arena_slow(tag, r)
}

/// M363: CSS values in the cold 241-node FULL stream are strings; the
/// null/number/bool wire variants stay out of the hot decoder body.
#[cold]
#[inline(never)]
fn decode_style_value_arena_slow(tag: u8, r: &mut ByteReader) -> Result<StyleRaw, ()> {
    match tag {
        0 => Ok(StyleRaw::Null),
        2 => {
            let bits = r.u64le()?;
            let number = f64::from_bits(bits);
            if !number.is_finite() {
                return Err(());
            }
            Ok(StyleRaw::Num(number))
        }
        3 => Ok(StyleRaw::Bool(r.bool_()?)),
        _ => Err(()),
    }
}

fn decode_style_typed(r: &mut ByteReader) -> Result<CompiledStyle, ()> {
    if r.u8()? != STYLE_TYPED_MARKER || r.u8()? != STYLE_SCHEMA_REV {
        return Err(());
    }
    let wire_font_metrics_id = r.u32le()?;
    let field_count = r.count()?;
    if field_count > STYLE_FIELD_COUNT {
        return Err(());
    }
    if !WASM_BODY9_FAST {
        let mut entries: Vec<(Cow<'static, str>, StyleRaw)> = Vec::with_capacity(field_count);
        let mut last_index: Option<usize> = None;
        for _ in 0..field_count {
            let index = r.varint()? as usize;
            if index >= STYLE_FIELD_COUNT || last_index.map_or(false, |last| index <= last) {
                return Err(());
            }
            last_index = Some(index);
            let key = style_field_key(index).ok_or(())?;
            let value = decode_style_value(r)?;
            entries.push((Cow::Owned(key.to_string()), value));
        }
        let extra_count = r.count()?;
        let mut seen_extra: FxHashSet<String> = FxHashSet::with_capacity_and_hasher(extra_count, Default::default());
        for _ in 0..extra_count {
            let key = r.string_ref()?.to_owned();
            if style_field_index(&key).is_some() || !seen_extra.insert(key.clone()) {
                return Err(());
            }
            let value = decode_style_value(r)?;
            entries.push((Cow::Owned(key), value));
        }
        let style = CompiledStyle::from_entries(entries);
        if wire_font_metrics_id != style.font_metrics_id()
            && !(wire_font_metrics_id == 0 && style.is_empty())
        {
            return Err(());
        }
        return Ok(style);
    }
    let mut arena = String::with_capacity(field_count.saturating_mul(10).max(16));
    // M476: decode typed field values straight into stack slots + present mask (no per-style
    // fields Vec allocation/copy). decode_style_value_arena only yields Span/Null/Num/Bool, so an
    // early error return cannot leak any initialized slot (no Drop payloads).
    let mut slots: [std::mem::MaybeUninit<StyleRaw>; STYLE_FIELD_COUNT] =
        [const { std::mem::MaybeUninit::uninit() }; STYLE_FIELD_COUNT];
    let mut present = [false; STYLE_FIELD_COUNT];
    let mut last_index: Option<usize> = None;
    for _ in 0..field_count {
        let index = r.varint()? as usize;
        if index >= STYLE_FIELD_COUNT || last_index.map_or(false, |last| index <= last) {
            return Err(());
        }
        last_index = Some(index);
        let value = decode_style_value_arena(r, &mut arena)?;
        slots[index].write(value);
        present[index] = true;
    }
    let extra_count = r.count()?;
    let extras: Vec<(Cow<'static, str>, StyleRaw)> = if extra_count == 0 {
        Vec::new()
    } else {
        decode_style_extras(r, extra_count, &mut arena)?
    };
    let style = CompiledStyle::from_typed_slots(arena, &mut slots, &present, field_count, extras);
    if wire_font_metrics_id != style.font_metrics_id() && !(wire_font_metrics_id == 0 && style.is_empty()) {
        return Err(());
    }
    Ok(style)
}

#[cold]
#[inline(never)]
fn decode_style_extras(
    r: &mut ByteReader,
    extra_count: usize,
    arena: &mut String,
) -> Result<Vec<(Cow<'static, str>, StyleRaw)>, ()> {
    let mut extras: Vec<(Cow<'static, str>, StyleRaw)> = Vec::with_capacity(extra_count);
    let mut seen_extra: FxHashSet<String> = FxHashSet::with_capacity_and_hasher(extra_count, Default::default());
    for _ in 0..extra_count {
        let key = r.string_ref()?.to_owned();
        if style_field_index(&key).is_some() || !seen_extra.insert(key.clone()) {
            return Err(());
        }
        let value = decode_style_value_arena(r, arena)?;
        extras.push((Cow::Owned(key), value));
    }
    Ok(extras)
}

fn read_font_metrics_from(r: &mut ByteReader) -> Result<FontMetrics, ()> {
    Ok(FontMetrics {
        ascent: r.finite_f32le()?,
        descent: r.finite_f32le()?,
        strut_ascent: r.finite_f32le()?,
        normal_line_height: r.opt_f32()?,
        line_ascent: r.finite_f32le()?,
        line_box_height: r.finite_f32le()?,
        primary_normal_line_height: r.opt_f32()?,
        primary_line_ascent: r.opt_f32()?,
    })
}

fn read_text_metrics_from(r: &mut ByteReader) -> Result<TextMetrics, ()> {
    Ok(TextMetrics {
        width: r.finite_f32le()?,
        ascent: r.finite_f32le()?,
        descent: r.finite_f32le()?,
        normal_line_height: r.opt_f32()?,
        x_height: r.finite_f32le()?,
        strut_ascent: r.finite_f32le()?,
        line_ascent: r.finite_f32le()?,
        line_box_height: r.finite_f32le()?,
    })
}

#[cold]
#[inline(never)]
fn decode_first_line_text(r: &mut ByteReader) -> Result<FirstLineText, ()> {
    Ok(FirstLineText {
        width: r.finite_f32le()?,
        ascent: r.finite_f32le()?,
        descent: r.finite_f32le()?,
        normal_line_height: r.opt_f32()?,
        trim_width: r.opt_f32()?,
        strut_ascent: r.finite_f32le()?,
        natural_line_height: r.opt_f32()?,
        line_ascent: r.finite_f32le()?,
        line_box_height: r.finite_f32le()?,
        advances: r.opt_f32_array()?,
    })
}

/// M383: the text / text-offset / advances option triple of an inline Text
/// entry is decoded by one out-of-line helper instead of three separate
/// opt_* bodies; the wire order and error semantics match the previous
/// opt_string / opt_u32 / opt_f32_array sequence exactly.
#[inline(never)]
fn decode_inline_text_fields(
    r: &mut ByteReader,
) -> Result<(Option<String>, Option<usize>, Option<Vec<f32>>), ()> {
    let text = if r.bool_()? {
        Some(r.string_ref()?.to_owned())
    } else {
        None
    };
    let text_offset = if r.bool_()? {
        // M1217: text_offset is added to per-char indices in inline/flex
        // layout (`offset + index`); a forged near-usize::MAX value would
        // overflow those additions. Cap it and propagate the sum bound.
        let v = r.varint()? as usize;
        if v > MAX_TEXT_OFFSET {
            return Err(());
        }
        Some(v)
    } else {
        None
    };
    let advances = if r.bool_()? {
        let len = r.count()?;
        let mut out = Vec::with_capacity(len.min(4096));
        for _ in 0..len {
            out.push(r.finite_f32le()?);
        }
        Some(out)
    } else {
        None
    };
    Ok((text, text_offset, advances))
}

fn decode_inline_entry(r: &mut ByteReader) -> Result<InlineEntry, ()> {
    match r.u8()? {
        0 => {
            let width = r.finite_f32le()?;
            let ascent = r.finite_f32le()?;
            let descent = r.finite_f32le()?;
            let normal_line_height = r.opt_f32()?;
            let trim_width = r.opt_f32()?;
            let strut_ascent = r.finite_f32le()?;
            let (text, text_offset, advances) = decode_inline_text_fields(r)?;
            let line_ascent = r.finite_f32le()?;
            let line_box_height = r.finite_f32le()?;
            let advance_only = r.bool_()?;
            let natural_line_height = r.opt_f32()?;
            let first_line = if r.bool_()? {
                Some(decode_first_line_text(r)?)
            } else {
                None
            };
            Ok(InlineEntry::Text {
                width,
                ascent,
                descent,
                normal_line_height,
                trim_width,
                strut_ascent,
                text,
                text_offset,
                advances,
                line_ascent,
                line_box_height,
                advance_only,
                natural_line_height,
                first_line,
            })
        }
        1 => decode_inline_element_entry(r),
        _ => Err(()),
    }
}

#[cold]
#[inline(never)]
fn decode_inline_element_entry(r: &mut ByteReader) -> Result<InlineEntry, ()> {
    let node_id = r.varint()?;
    if node_id == 0 || node_id == ROOT_SENTINEL {
        return Err(());
    }
    let mut path = String::with_capacity(12);
    path.push('n');
    crate::style::push_u32_dec(&mut path, node_id);
    Ok(InlineEntry::Element { path })
}


fn decode_text_bundle(r: &mut ByteReader) -> Result<TextBundle, ()> {
    let text = r.string_ref()?.to_owned();
    let inline = if r.bool_()? {
        let count = r.count()?;
        let mut entries = Vec::with_capacity(count.min(4096));
        for _ in 0..count {
            entries.push(decode_inline_entry(r)?);
        }
        Some(entries)
    } else {
        None
    };
    let text_metrics = if r.bool_()? {
        Some(read_text_metrics_from(r)?)
    } else {
        None
    };
    let font_metrics = if r.bool_()? {
        Some(read_font_metrics_from(r)?)
    } else {
        None
    };
    let metrics_rev = r.u32le()?;
    Ok(TextBundle { text, inline, text_metrics, font_metrics, metrics_rev })
}

thread_local! {
    // M363: const-initialized thread-locals skip the lazy-init branch and
    // LazyStorage::initialize call sites in audit_step / the ABI exports.
    static INPUT_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static STYLE_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static AUX_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUTPUT_BUF: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
    static LINE_OUTPUT_BUF: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
    static SESSIONS: RefCell<FxHashMap<u32, SessionTree>> = const { RefCell::new(HashMap::with_hasher(std::hash::BuildHasherDefault::new())) };
    static STATUS: RefCell<u32> = const { RefCell::new(AUDIT_STATUS_OK) };
    static BOX_COUNT: RefCell<u32> = const { RefCell::new(0) };
    static INPUT_CAPACITY_CACHE: RefCell<u32> = const { RefCell::new(0) };
    static STYLE_CAPACITY_CACHE: RefCell<u32> = const { RefCell::new(0) };
    static AUX_CAPACITY_CACHE: RefCell<u32> = const { RefCell::new(0) };
}

fn ensure_vec_capacity(slot: &'static std::thread::LocalKey<RefCell<Vec<u8>>>, cap_cache: &'static std::thread::LocalKey<RefCell<u32>>, bytes: u32) -> *mut u8 {
    slot.with(|cell| {
        let mut vec = cell.borrow_mut();
        ensure_vec_inner(&mut vec, cap_cache, bytes)
    })
}

fn ensure_vec_inner(vec: &mut Vec<u8>, cap_cache: &'static std::thread::LocalKey<RefCell<u32>>, bytes: u32) -> *mut u8 {
    {
    // M1217: cap the grow so a forged u32::MAX request cannot abort the
    // instance with a multi-GiB resize; legitimate frames stay well under.
    let target = (bytes as usize).min(MAX_BUFFER_BYTES).max(64);
    if vec.len() < target {
        vec.resize(target, 0);
    }
    let ptr = vec.as_mut_ptr();
    cap_cache.with(|c| *c.borrow_mut() = vec.len().min(u32::MAX as usize) as u32);
    ptr
    }
}

fn capacity_of(slot: &'static std::thread::LocalKey<RefCell<Vec<u8>>>, cap_cache: &'static std::thread::LocalKey<RefCell<u32>>) -> u32 {
    cap_cache.with(|c| {
        let cached = *c.borrow();
        if cached != 0 {
            return cached;
        }
        let value = slot.with(|cell| cell.borrow().len().min(u32::MAX as usize) as u32);
        *c.borrow_mut() = value;
        value
    })
}

#[no_mangle]
pub extern "C" fn audit_input_ptr() -> *mut u8 {
    INPUT_BUF.with(|cell| cell.borrow_mut().as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn audit_input_capacity() -> u32 {
    capacity_of(&INPUT_BUF, &INPUT_CAPACITY_CACHE)
}

#[no_mangle]
pub extern "C" fn audit_input_ensure_capacity(bytes: u32) -> *mut u8 {
    ensure_vec_capacity(&INPUT_BUF, &INPUT_CAPACITY_CACHE, bytes)
}

#[no_mangle]
pub extern "C" fn audit_style_ptr() -> *mut u8 {
    STYLE_BUF.with(|cell| cell.borrow_mut().as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn audit_style_capacity() -> u32 {
    capacity_of(&STYLE_BUF, &STYLE_CAPACITY_CACHE)
}

#[no_mangle]
pub extern "C" fn audit_style_ensure_capacity(bytes: u32) -> *mut u8 {
    ensure_vec_capacity(&STYLE_BUF, &STYLE_CAPACITY_CACHE, bytes)
}

#[no_mangle]
pub extern "C" fn audit_aux_ptr() -> *mut u8 {
    AUX_BUF.with(|cell| cell.borrow_mut().as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn audit_aux_capacity() -> u32 {
    capacity_of(&AUX_BUF, &AUX_CAPACITY_CACHE)
}

#[no_mangle]
pub extern "C" fn audit_aux_ensure_capacity(bytes: u32) -> *mut u8 {
    ensure_vec_capacity(&AUX_BUF, &AUX_CAPACITY_CACHE, bytes)
}

#[no_mangle]
pub extern "C" fn audit_output_ptr() -> *mut f32 {
    OUTPUT_BUF.with(|cell| cell.borrow_mut().as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn audit_output_stride() -> u32 {
    AUDIT_OUTPUT_STRIDE
}

#[no_mangle]
pub extern "C" fn audit_line_output_ptr() -> *mut f32 {
    LINE_OUTPUT_BUF.with(|cell| cell.borrow_mut().as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn audit_line_output_count() -> u32 {
    LINE_OUTPUT_BUF.with(|cell| (cell.borrow().len() / AUDIT_LINE_STRIDE as usize) as u32)
}

#[no_mangle]
pub extern "C" fn audit_line_output_stride() -> u32 {
    AUDIT_LINE_STRIDE
}

#[no_mangle]
pub extern "C" fn audit_status() -> u32 {
    STATUS.with(|s| *s.borrow())
}

#[no_mangle]
pub extern "C" fn audit_box_count() -> u32 {
    BOX_COUNT.with(|s| *s.borrow())
}

#[no_mangle]
pub extern "C" fn audit_session_new(session_id: u32, width: f32, height: f32, dpr: f32) -> i32 {
    if !is_valid_viewport_dimension(width) || !is_valid_viewport_dimension(height) || !dpr.is_finite() || dpr <= 0.0 {
        STATUS.with(|s| *s.borrow_mut() = AUDIT_STATUS_PROTOCOL_ERROR);
        return 2;
    }
    store_session(session_id, SessionTree::new());
    STATUS.with(|s| *s.borrow_mut() = AUDIT_STATUS_OK);
    BOX_COUNT.with(|s| *s.borrow_mut() = 0);
    0
}

#[no_mangle]
pub extern "C" fn audit_session_free(session_id: u32) {
    SESSIONS.with(|s| {
        s.borrow_mut().remove(&session_id);
    });
}

#[no_mangle]
pub extern "C" fn audit_session_exists(session_id: u32) -> u32 {
    SESSIONS.with(|s| if s.borrow().contains_key(&session_id) { 1 } else { 0 })
}

#[no_mangle]
pub extern "C" fn audit_session_count() -> u32 {
    SESSIONS.with(|s| s.borrow().len().min(u32::MAX as usize) as u32)
}

#[no_mangle]
pub extern "C" fn audit_debug_slot_len(session_id: u32) -> u32 {
    SESSIONS.with(|s| s.borrow().get(&session_id).map(|t| t.slots.len()).unwrap_or(0) as u32)
}

#[no_mangle]
pub extern "C" fn audit_debug_text_count(session_id: u32) -> u32 {
    SESSIONS.with(|s| s.borrow().get(&session_id).map(|t| t.texts.len()).unwrap_or(0) as u32)
}

fn read_u32le_at(buf: &[u8], offset: usize) -> u32 {
    // M1217: never panic on a forged/truncated frame. Callers validate
    // lengths before reading header fields, but sort keys and record
    // views also flow through here; an out-of-range read yields 0
    // instead of trapping the instance.
    let end = offset.checked_add(4).unwrap_or(usize::MAX);
    match buf.get(offset..end) {
        Some(b) if b.len() == 4 => u32::from_le_bytes([b[0], b[1], b[2], b[3]]),
        _ => 0,
    }
}

fn read_i32le_at(buf: &[u8], offset: usize) -> i32 {
    read_u32le_at(buf, offset) as i32
}

fn read_f32le_at(buf: &[u8], offset: usize) -> f32 {
    f32::from_bits(read_u32le_at(buf, offset))
}

struct RecordView<'a> {
    buf: &'a [u8],
    base: usize,
    aux: &'a [u8],
}

impl<'a> RecordView<'a> {
    fn u32_field(&self, offset: u32) -> u32 {
        read_u32le_at(self.buf, self.base + offset as usize)
    }
    fn i32_field(&self, offset: u32) -> i32 {
        read_i32le_at(self.buf, self.base + offset as usize)
    }
    fn f32_field(&self, offset: u32) -> f32 {
        read_f32le_at(self.buf, self.base + offset as usize)
    }

    /// M383: the layout engine only compares node tags against the five
    /// literals classified by layout::classify_tag; validate the wire tag as
    /// UTF-8 and keep its classification (u8) on the NodeSlot instead of
    /// allocating one String per node. Distinct unclassified tags all map to
    /// 0; a SET_TAG between two of them skips the dirty mark, which cannot
    /// change layout output because neither tag affects layout.
    fn tag_flags(&self) -> Result<u8, ()> {
        let off = self.u32_field(AUDIT_NODE_OFF_TAG_OFF) as usize;
        let len = self.u32_field(AUDIT_NODE_OFF_TAG_LEN) as usize;
        if len == 0 {
            return Ok(0);
        }
        if off.checked_add(len).map_or(true, |end| end > self.aux.len()) {
            return Err(());
        }
        let tag = decode_utf8(&self.aux[off..off + len])?;
        Ok(crate::layout::classify_tag(tag))
    }

    fn font_metrics_at_aux(&self, flag: u32, byte_offset_in_aux: usize) -> Result<Option<FontMetrics>, ()> {
        let flags = self.u32_field(AUDIT_NODE_OFF_FLAGS);
        if flags & flag == 0 {
            return Ok(None);
        }
        if byte_offset_in_aux >= self.aux.len() {
            return Err(());
        }
        let mut r = ByteReader::new(&self.aux[byte_offset_in_aux..]);
        read_font_metrics_from(&mut r).map(Some)
    }

    fn text_bundle(&self) -> Result<TextBundle, ()> {
        let off = self.u32_field(AUDIT_NODE_OFF_TEXT_INDEX) as usize;
        if off >= self.aux.len() {
            return Ok(TextBundle::default());
        }
        let mut r = ByteReader::new(&self.aux[off..]);
        decode_text_bundle(&mut r)
    }
}

impl SessionTree {

    fn remove_subtree(&mut self, slot: usize) -> Result<(), ()> {
        let parent = self.slots.get(slot).and_then(|s| s.as_ref()).and_then(|n| n.parent);
        let mut removed = vec![slot];
        let mut index = 0usize;
        while index < removed.len() {
            let current = removed[index];
            index += 1;
            if let Some(node) = self.slots.get(current).and_then(|s| s.as_ref()) {
                for &kid in &node.children {
                    if !removed.contains(&kid) {
                        removed.push(kid);
                    }
                }
            }
        }
        let removed_set: FxHashSet<usize> = removed.iter().copied().collect();
        for &entry in &removed {
            if let Some(node) = self.slots[entry].take() {
                self.id_to_slot.remove(&node.node_id);
                self.release_text_ref(node.text_ref);
            }
            self.free_slots.push(entry);
            self.dirty.remove(&entry);
            self.force_output.remove(&entry);
            self.subtree_cache.remove(&entry);
        }
        self.live_slots.retain(|s| !removed_set.contains(s));
        self.fixed_slots.retain(|s| !removed_set.contains(s));
        match parent {
            Some(parent) => {
                if let Some(Some(p)) = self.slots.get_mut(parent) {
                    p.children.retain(|kid| !removed_set.contains(kid));
                }
                self.mark_dirty_with_ancestors(parent);
            }
            None => {
                self.roots.retain(|r| !removed_set.contains(r));
                self.mark_all_dirty();
            }
        }
        Ok(())
    }

    fn insert_detached_slot(
        &mut self,
        node_id: u32,
        order: u32,
        style_idx: usize,
        text_ref: u32,
        tag_flags: u8,
        flags: u32,
        intrinsic_w: f32,
        intrinsic_h: f32,
        col_span: u32,
        row_span: u32,
        first_line: Option<FirstLineRef>,
    ) -> Result<usize, ()> {
        if node_id == 0 || node_id == ROOT_SENTINEL || self.id_to_slot.contains_key(&node_id) {
            return Err(());
        }
        if first_line.as_ref().map_or(false, |f| f.style_idx >= self.styles.len()) {
            return Err(());
        }
        let node = NodeSlot {
            node_id,
            parent: None,
            children: Vec::new(),
            order,
            style_idx,
            text_ref,
            tag_flags,
            col_span: bounded_table_span(col_span as usize),
            row_span: bounded_table_span(row_span as usize),
            transform_containing_block: flags & AUDIT_NODE_FLAG_TRANSFORM_CB != 0,
            intrinsic: if flags & AUDIT_NODE_FLAG_HAS_INTRINSIC != 0 {
                // M1217: negative/non-finite intrinsic poisons replaced
                // ratio math; drop it (node behaves as auto-sized).
                sanitized_intrinsic_pair(intrinsic_w, intrinsic_h)
            } else {
                None
            },
            first_line,
        };
        let slot = match self.free_slots.pop() {
            Some(free_idx) => {
                self.slots[free_idx] = Some(node);
                free_idx
            }
            None => {
                let idx = self.slots.len();
                self.slots.push(Some(node));
                idx
            }
        };
        self.id_to_slot.insert(node_id, slot);
        self.live_slots.push(slot);
        self.live_order_dirty = true;
        if self.styles.get(style_idx).map(|s| s.is_fixed()).unwrap_or(false) {
            self.fixed_slots.push(slot);
        }
        self.dirty.insert(slot);
        Ok(slot)
    }

    fn apply_set_style(&mut self, slot: usize, style_id: u32) -> Result<(), ()> {
        let new_style_idx = *self.style_ids.get(&style_id).ok_or(())?;
        let old_style_idx = self.slots[slot].as_ref().ok_or(())?.style_idx;
        if old_style_idx == new_style_idx {
            return Ok(());
        }
        let changed_mask = self.styles[old_style_idx].changed_mask(&self.styles[new_style_idx]);
        let old_display_none = self.styles[old_style_idx].display() == "none";
        let new_display_none = self.styles[new_style_idx].display() == "none";
        let old_fixed = self.styles[old_style_idx].is_fixed();
        let new_fixed = self.styles[new_style_idx].is_fixed();
        if let Some(node) = self.slots.get_mut(slot).and_then(|s| s.as_mut()) {
            node.style_idx = new_style_idx;
        }
        if old_fixed != new_fixed {
            if new_fixed {
                if !self.fixed_slots.contains(&slot) {
                    self.fixed_slots.push(slot);
                }
            } else {
                self.fixed_slots.retain(|s| *s != slot);
            }
        }
        if old_display_none != new_display_none {
            self.mark_dirty_with_ancestors(slot);
            self.mark_subtree_output(slot);
        } else if changed_mask != 0 {
            if changed_mask & (INHERITED_MASK | crate::style::MASK_FIRST_LINE) != 0 {
                self.mark_dirty_subtree(slot);
            } else {
                self.mark_dirty_with_ancestors(slot);
            }
        }
        Ok(())
    }

    fn apply_set_text(&mut self, slot: usize, bundle: TextBundle) {
        let old_ref = self.slots.get(slot).and_then(|s| s.as_ref()).map(|n| n.text_ref).unwrap_or(0);
        let text_ref = self.alloc_text_ref(bundle);
        if let Some(node) = self.slots.get_mut(slot).and_then(|s| s.as_mut()) {
            node.text_ref = text_ref;
        }
        self.release_text_ref(old_ref);
        self.mark_dirty_subtree(slot);
        self.subtree_cache.remove(&slot);
    }
}

fn register_styles(session: &mut SessionTree, style_bytes: &[u8]) -> Result<(), u32> {
    if style_bytes.is_empty() {
        return Ok(());
    }
    if style_bytes.len() < 4 {
        return Err(AUDIT_STATUS_PROTOCOL_ERROR);
    }
    let count = read_u32le_at(style_bytes, 0) as usize;
    // Each record carries an 8-byte header (style_id + record_len) after the
    // 4-byte count, so a well-formed frame can hold at most
    // (len - 4) / 8 records. Validate before reserving: a forged count must
    // return PROTOCOL_ERROR instead of panicking (abort traps the instance)
    // or forcing a multi-hundred-MiB reserve from a tiny buffer.
    if count > style_bytes.len().saturating_sub(4) / 8 {
        return Err(AUDIT_STATUS_PROTOCOL_ERROR);
    }
    // Pre-size so a fresh FULL session does not grow the style maps while
    // inserting (M267 cold-first-call: HashMap growth on first touch).
    let incoming = count.saturating_sub(session.style_ids.len());
    if incoming > 0 {
        session.style_ids.reserve(incoming);
        session.styles.reserve(incoming);
    }
    let mut pos = 4usize;
    for _ in 0..count {
        if pos.checked_add(8).map_or(true, |end| end > style_bytes.len()) {
            return Err(AUDIT_STATUS_PROTOCOL_ERROR);
        }
        let style_id = read_u32le_at(style_bytes, pos);
        let record_len = read_u32le_at(style_bytes, pos + 4) as usize;
        pos += 8;
        if style_id == 0 || pos.checked_add(record_len).map_or(true, |end| end > style_bytes.len()) {
            return Err(AUDIT_STATUS_PROTOCOL_ERROR);
        }
        let mut sub = ByteReader::new(&style_bytes[pos..pos + record_len]);
        let style = decode_style_typed(&mut sub).map_err(|_| AUDIT_STATUS_PROTOCOL_ERROR)?;
        if sub.remaining() != 0 {
            return Err(AUDIT_STATUS_PROTOCOL_ERROR);
        }
        match session.style_ids.get(&style_id).copied() {
            Some(existing_idx) => check_duplicate_style(session, existing_idx, style)?,
            None => {
                let idx = session.styles.len();
                session.styles.push(style);
                session.style_ids.insert(style_id, idx);
            }
        }
        pos += record_len;
    }
    Ok(())
}

#[cold]
#[inline(never)]
fn check_duplicate_style(session: &SessionTree, existing_idx: usize, style: CompiledStyle) -> Result<(), u32> {
    if session.styles[existing_idx] != style {
        return Err(AUDIT_STATUS_PROTOCOL_ERROR);
    }
    Ok(())
}

fn resolve_slot_of_id(session: &SessionTree, input_bytes: &[u8], local_index: u32, self_local: u32) -> Result<Option<usize>, u32> {
    if local_index == self_local {
        return Err(AUDIT_STATUS_PROTOCOL_ERROR);
    }
    let base = local_index as usize * AUDIT_NODE_STRIDE as usize;
    if base + 4 > input_bytes.len() {
        return Err(AUDIT_STATUS_PROTOCOL_ERROR);
    }
    let id = read_u32le_at(input_bytes, base);
    session
        .id_to_slot
        .get(&id)
        .copied()
        .map(Some)
        .ok_or(AUDIT_STATUS_RESYNC)
}

fn store_session(session_id: u32, session: SessionTree) {
    SESSIONS.with(|cell| {
        let mut map = cell.borrow_mut();
        if map.capacity() == 0 {
            *map = FxHashMap::with_capacity_and_hasher(4, Default::default());
        }
        map.insert(session_id, session);
    });
}

#[inline(never)]
fn step_on_input(
    session_id: u32,
    kind: u32,
    node_count: u32,
    viewport_w: f32,
    viewport_h: f32,
    input_bytes: &[u8],
    style_bytes: &[u8],
    aux_bytes: &[u8],
    output: &mut Vec<f32>,
    line_output: &mut Vec<f32>,
) -> u32 {
    let viewport = Viewport { width: viewport_w, height: viewport_h };
    let required = (node_count as usize).saturating_mul(AUDIT_NODE_STRIDE as usize);
    if node_count > 1_000_000 || input_bytes.len() < required {
        return AUDIT_STATUS_PROTOCOL_ERROR;
    }
    // M1217: audit_step validates the viewport too, but step_on_input is
    // also reachable via the test helper; absurd finite values (1e30)
    // would overflow downstream layout arithmetic into Inf/NaN boxes.
    if !is_valid_viewport_dimension(viewport_w) || !is_valid_viewport_dimension(viewport_h) {
        return AUDIT_STATUS_PROTOCOL_ERROR;
    }

    if kind == AUDIT_STEP_FULL {
        let mut session = SessionTree::with_capacity(node_count as usize);
        let build_result = (|| {
            register_styles(&mut session, style_bytes)?;
            build_full_session(&mut session, node_count, input_bytes, aux_bytes).map_err(|_| AUDIT_STATUS_PROTOCOL_ERROR)
        })();
        if let Err(code) = build_result {
            return store_failed_full(session_id, session, code);
        }
        match session.layout_and_write(viewport, true, output, line_output) {
            Ok(()) => {
                session.awaiting_full = false;
                store_session(session_id, session);
                AUDIT_STATUS_OK
            }
            Err(()) => store_failed_full(session_id, session, AUDIT_STATUS_PROTOCOL_ERROR),
        }
    } else if kind == AUDIT_STEP_DELTA {
        apply_delta_isolated(session_id, node_count, viewport, input_bytes, style_bytes, aux_bytes, output, line_output)
    } else {
        AUDIT_STATUS_PROTOCOL_ERROR
    }
}

/// M337: FULL failure cleanup kept out of the audit_step inline body; the
/// 241-node cold first call never takes this branch, so keeping it in a
/// separate cold function keeps its Liftoff compile out of the touched set.
#[cold]
#[inline(never)]
fn store_failed_full(session_id: u32, mut session: SessionTree, code: u32) -> u32 {
    session.awaiting_full = true;
    store_session(session_id, session);
    code
}

#[inline(never)]
fn apply_delta_isolated(
    session_id: u32,
    node_count: u32,
    viewport: Viewport,
    input_bytes: &[u8],
    style_bytes: &[u8],
    aux_bytes: &[u8],
    output: &mut Vec<f32>,
    line_output: &mut Vec<f32>,
) -> u32 {
    // In-place Delta with failure isolation: successful frames keep subtree_cache and cache_scratch
    // across frames for incremental cache hits. Any failure (including RESYNC and PROTOCOL_ERROR)
    // marks the session awaiting_full = true so every subsequent Delta returns RESYNC until Full rebuilds.
    let result: Result<(), u32> = SESSIONS.with(|s| {
        let mut map = s.borrow_mut();
        let Some(session) = map.get_mut(&session_id) else {
            return Err(AUDIT_STATUS_RESYNC);
        };
        if session.awaiting_full {
            return Err(AUDIT_STATUS_RESYNC);
        }
        apply_delta_body(session, node_count, viewport, input_bytes, style_bytes, aux_bytes, output, line_output)
    });

    match result {
        Ok(()) => AUDIT_STATUS_OK,
        Err(code) => {
            SESSIONS.with(|s| {
                if let Some(orig) = s.borrow_mut().get_mut(&session_id) {
                    orig.awaiting_full = true;
                }
            });
            output.clear();
            line_output.clear();
            code
        }
    }
}

#[inline(never)]
fn apply_delta_body(
    session: &mut SessionTree,
    node_count: u32,
    viewport: Viewport,
    input_bytes: &[u8],
    style_bytes: &[u8],
    aux_bytes: &[u8],
    output: &mut Vec<f32>,
    line_output: &mut Vec<f32>,
) -> Result<(), u32> {
    register_styles(session, style_bytes)?;
    let vp_changed = session.last_viewport.map_or(true, |vp| {
        vp.0 != viewport.width.to_bits() || vp.1 != viewport.height.to_bits()
    });

    let mut touched_records: Vec<usize> = Vec::with_capacity(node_count as usize);
    let mut removed_ids: Vec<u32> = Vec::new();

    for i in 0..node_count as usize {
        let rec = RecordView { buf: input_bytes, base: i * AUDIT_NODE_STRIDE as usize, aux: aux_bytes };
        let node_id = rec.u32_field(AUDIT_NODE_OFF_NODE_ID);
        let flags = rec.u32_field(AUDIT_NODE_OFF_FLAGS);
        if node_id == 0 || node_id == ROOT_SENTINEL {
            return Err(AUDIT_STATUS_PROTOCOL_ERROR);
        }
        touched_records.push(i);
        let exists = session.id_to_slot.get(&node_id).map_or(false, |&slot| session.slots.get(slot).map_or(false, |s| s.is_some()));
        if !exists && flags & AUDIT_NODE_FLAG_IS_NEW == 0 {
            return Err(AUDIT_STATUS_PROTOCOL_ERROR);
        }
        if flags & AUDIT_NODE_FLAG_REMOVE != 0 {
            removed_ids.push(node_id);
            continue;
        }
        if !exists {
            let style_id = rec.u32_field(AUDIT_NODE_OFF_STYLE_ID);
            let Some(&style_idx) = session.style_ids.get(&style_id) else {
                return Err(AUDIT_STATUS_PROTOCOL_ERROR);
            };
            let text_ref = session.alloc_text_ref(TextBundle::default());
            let tag = match rec.tag_flags() { Ok(t) => t, Err(_) => return Err(AUDIT_STATUS_PROTOCOL_ERROR) };
            let first_line = if flags & AUDIT_NODE_FLAG_FIRST_LINE != 0 {
                let fsid = rec.u32_field(AUDIT_NODE_OFF_FIRST_STYLE_ID);
                let Some(&fs_idx) = session.style_ids.get(&fsid) else {
                    return Err(AUDIT_STATUS_PROTOCOL_ERROR);
                };
                let fm = match rec.font_metrics_at_aux(AUDIT_NODE_FLAG_HAS_FIRST_FONT_METRICS, rec.u32_field(AUDIT_NODE_OFF_AUX_OFFSET) as usize) {
                    Ok(v) => v,
                    Err(_) => return Err(AUDIT_STATUS_PROTOCOL_ERROR),
                };
                Some(FirstLineRef { style_idx: fs_idx, font_metrics: fm })
            } else {
                None
            };
            if session.insert_detached_slot(
                node_id,
                rec.u32_field(AUDIT_NODE_OFF_ORDER),
                style_idx,
                text_ref,
                tag,
                flags,
                rec.f32_field(AUDIT_NODE_OFF_INTRINSIC_W),
                rec.f32_field(AUDIT_NODE_OFF_INTRINSIC_H),
                rec.u32_field(AUDIT_NODE_OFF_COL_SPAN),
                rec.u32_field(AUDIT_NODE_OFF_ROW_SPAN),
                first_line,
            ).is_err() {
                return Err(AUDIT_STATUS_PROTOCOL_ERROR);
            }
        }
    }

    for node_id in removed_ids {
        if let Some(slot) = session.id_to_slot.get(&node_id).copied() {
            if session.remove_subtree(slot).is_err() {
                return Err(AUDIT_STATUS_PROTOCOL_ERROR);
            }
        }
    }

    for i in touched_records {
        let rec = RecordView { buf: input_bytes, base: i * AUDIT_NODE_STRIDE as usize, aux: aux_bytes };
        let node_id = rec.u32_field(AUDIT_NODE_OFF_NODE_ID);
        let flags = rec.u32_field(AUDIT_NODE_OFF_FLAGS);
        if flags & AUDIT_NODE_FLAG_REMOVE != 0 {
            continue;
        }
        let Some(slot) = session.id_to_slot.get(&node_id).copied() else {
            return Err(AUDIT_STATUS_PROTOCOL_ERROR);
        };
        if session.slots[slot].is_none() {
            continue;
        }

        if flags & AUDIT_NODE_FLAG_SET_STYLE != 0 {
            let style_id = rec.u32_field(AUDIT_NODE_OFF_STYLE_ID);
            if session.apply_set_style(slot, style_id).is_err() {
                return Err(AUDIT_STATUS_PROTOCOL_ERROR);
            }
        }
        if flags & (AUDIT_NODE_FLAG_HAS_TEXT | AUDIT_NODE_FLAG_SET_TEXT) != 0 {
            let bundle = match rec.text_bundle() { Ok(b) => b, Err(_) => return Err(AUDIT_STATUS_PROTOCOL_ERROR) };
            session.apply_set_text(slot, bundle);
        }
        if flags & AUDIT_NODE_FLAG_SET_TAG != 0 {
            let tag_flags = match rec.tag_flags() { Ok(t) => t, Err(_) => return Err(AUDIT_STATUS_PROTOCOL_ERROR) };
            let changed = session.slots[slot].as_ref().map(|n| n.tag_flags != tag_flags).unwrap_or(false);
            if let Some(Some(node)) = session.slots.get_mut(slot) {
                node.tag_flags = tag_flags;
            }
            if changed {
                session.mark_dirty_subtree(slot);
            }
        }
        if flags & AUDIT_NODE_FLAG_CLEAR_FIRST_LINE != 0 {
            let had = session.slots[slot].as_ref().map(|n| n.first_line.is_some()).unwrap_or(false);
            if let Some(Some(node)) = session.slots.get_mut(slot) {
                node.first_line = None;
            }
            if had {
                session.mark_dirty_subtree(slot);
            }
        } else if flags & AUDIT_NODE_FLAG_FIRST_LINE != 0 {
            let fsid = rec.u32_field(AUDIT_NODE_OFF_FIRST_STYLE_ID);
            let Some(&fs_idx) = session.style_ids.get(&fsid) else {
                return Err(AUDIT_STATUS_PROTOCOL_ERROR);
            };
            let fm = match rec.font_metrics_at_aux(AUDIT_NODE_FLAG_HAS_FIRST_FONT_METRICS, rec.u32_field(AUDIT_NODE_OFF_AUX_OFFSET) as usize) {
                Ok(v) => v,
                Err(_) => return Err(AUDIT_STATUS_PROTOCOL_ERROR),
            };
            let next_first = Some(FirstLineRef { style_idx: fs_idx, font_metrics: fm });
            if session.slots[slot].as_ref().map(|n| n.first_line != next_first).unwrap_or(false) {
                if let Some(Some(node)) = session.slots.get_mut(slot) {
                    node.first_line = next_first;
                }
                session.mark_dirty_subtree(slot);
            }
        }
        if flags & AUDIT_NODE_FLAG_SET_SPAN != 0 {
            let cs = bounded_table_span(rec.u32_field(AUDIT_NODE_OFF_COL_SPAN) as usize);
            let rs = bounded_table_span(rec.u32_field(AUDIT_NODE_OFF_ROW_SPAN) as usize);
            let changed = session.slots[slot].as_ref().map(|n| n.col_span != cs || n.row_span != rs).unwrap_or(false);
            if let Some(Some(node)) = session.slots.get_mut(slot) {
                node.col_span = cs;
                node.row_span = rs;
            }
            if changed {
                session.mark_dirty_subtree(slot);
            }
        }

        let parent_local = rec.i32_field(AUDIT_NODE_OFF_PARENT_LOCAL);
        let keep_parent = (flags & AUDIT_NODE_FLAG_KEEP_PARENT != 0 || parent_local == AUDIT_PARENT_UNCHANGED)
            && flags & AUDIT_NODE_FLAG_PARENT_BY_ID == 0;
        let mut new_parent = session.slots[slot].as_ref().unwrap().parent;
        if !keep_parent {
            if flags & AUDIT_NODE_FLAG_PARENT_BY_ID != 0 {
                let parent_node_id = rec.u32_field(AUDIT_NODE_OFF_PARENT_NODE_ID);
                new_parent = if parent_node_id == 0 || parent_node_id == ROOT_SENTINEL {
                    None
                } else {
                    match session.id_to_slot.get(&parent_node_id).copied() {
                        Some(slot_index) if session.slots.get(slot_index).map_or(false, |s| s.is_some()) => Some(slot_index),
                        _ => return Err(AUDIT_STATUS_RESYNC),
                    }
                };
            } else {
                new_parent = if parent_local < 0 {
                    None
                } else if (parent_local as u32) < node_count {
                    match resolve_slot_of_id(&session, input_bytes, parent_local as u32, i as u32) {
                        Ok(p) => p,
                        Err(code) => return Err(code),
                    }
                } else {
                    return Err(AUDIT_STATUS_RESYNC);
                };
            }
        }
        let new_order = if keep_parent && flags & AUDIT_NODE_FLAG_MOVE == 0 {
            session.slots[slot].as_ref().unwrap().order
        } else {
            rec.u32_field(AUDIT_NODE_OFF_ORDER)
        };

        let old_parent = session.slots[slot].as_ref().unwrap().parent;
        let old_order = session.slots[slot].as_ref().unwrap().order;
        if old_parent != new_parent || old_order != new_order {
            if let Some(Some(node)) = session.slots.get_mut(slot) {
                node.parent = new_parent;
                node.order = new_order;
            }
            if let Some(op) = old_parent {
                session.mark_dirty_with_ancestors(op);
            }
            if let Some(np) = new_parent {
                session.mark_dirty_with_ancestors(np);
            }
            session.mark_dirty_subtree(slot);
        }

        let old_intrinsic = session.slots[slot].as_ref().unwrap().intrinsic;
        let old_tcb = session.slots[slot].as_ref().unwrap().transform_containing_block;
        let new_intrinsic = if flags & AUDIT_NODE_FLAG_HAS_INTRINSIC != 0 {
            // M1217: reject (drop) non-finite/negative intrinsic pairs.
            let w = rec.f32_field(AUDIT_NODE_OFF_INTRINSIC_W);
            let h = rec.f32_field(AUDIT_NODE_OFF_INTRINSIC_H);
            if is_valid_intrinsic_pair(w, h) { Some((w, h)) } else { None }
        } else {
            None
        };
        let new_tcb = flags & AUDIT_NODE_FLAG_TRANSFORM_CB != 0;
        if old_intrinsic.map(|v| (v[0].to_bits(), v[1].to_bits())) != new_intrinsic.map(|v| (v.0.to_bits(), v.1.to_bits()))
            || old_tcb != new_tcb
        {
            if let Some(Some(node)) = session.slots.get_mut(slot) {
                node.intrinsic = new_intrinsic.map(|(w, h)| [w, h]);
                node.transform_containing_block = new_tcb;
            }
            session.mark_dirty_subtree(slot);
        }

        if flags & (AUDIT_NODE_FLAG_REPLACE_CHILDREN | AUDIT_NODE_FLAG_MOVE) != 0 {
            session.mark_dirty_subtree(slot);
            if let Some(np) = new_parent {
                session.mark_dirty_with_ancestors(np);
            }
        }
    }

    session.rebuild_derived();
    if !session.validate_tree() {
        return Err(AUDIT_STATUS_PROTOCOL_ERROR);
    }
    if vp_changed {
        session.mark_all_dirty();
        session.subtree_cache.clear();
    }
    session.layout_and_write(viewport, false, output, line_output).map_err(|_| AUDIT_STATUS_PROTOCOL_ERROR)?;
    Ok(())
}

#[inline(never)]
fn build_full_session(
    session: &mut SessionTree,
    node_count: u32,
    input_bytes: &[u8],
    aux_bytes: &[u8],
) -> Result<(), ()> {
    // M458: a FULL build normally runs on a freshly allocated SessionTree
    // (`step_on_input` creates it), so the slot/text drop glue and hash-map
    // clears below never execute on the cold-mount first call. Skip the reset
    // cluster while every container is empty; populated sessions still clear
    // through the same out-of-line helper.
    if !session.slots.is_empty()
        || !session.free_slots.is_empty()
        || !session.id_to_slot.is_empty()
        || !session.live_slots.is_empty()
        || !session.roots.is_empty()
        || !session.fixed_slots.is_empty()
        || !session.texts.is_empty()
        || !session.free_text_refs.is_empty()
        || !session.dirty.is_empty()
        || !session.force_output.is_empty()
        || !session.subtree_cache.is_empty()
    {
        reset_full_session_cold(session);
    }
    session.live_order_dirty = false;
    session.next_text_ref = 0;
    session.last_viewport = None;
    let count = node_count as usize;
    // Pre-size per-FULL containers (M267): a fresh session would otherwise
    // grow id/text maps and slot vectors repeatedly during build. Every
    // node allocates exactly one text ref in FULL, so text maps size to count.
    session.slots.reserve(count);
    session.id_to_slot.reserve(count);
    session.texts.reserve(count);
    session.live_slots.reserve(count);

    let mut parent_of: Vec<u32> = vec![u32::MAX; count];
    for i in 0..count {
        let rec = RecordView { buf: input_bytes, base: i * AUDIT_NODE_STRIDE as usize, aux: aux_bytes };
        let node_id = rec.u32_field(AUDIT_NODE_OFF_NODE_ID);
        if node_id == 0 || node_id == ROOT_SENTINEL {
            return Err(());
        }
        // M476: one hash probe per node via entry() instead of contains_key + insert. The vacant
        // entry is held until after the slot push so duplicate-id rejection keeps the baseline
        // failure state (first slot kept, duplicate record rejected before push: slot_len == 1).
        let vacant_slot = match session.id_to_slot.entry(node_id) {
            std::collections::hash_map::Entry::Occupied(_) => return Err(()),
            std::collections::hash_map::Entry::Vacant(entry) => entry,
        };
        let parent_local = rec.i32_field(AUDIT_NODE_OFF_PARENT_LOCAL);
        if parent_local < -1 {
            return Err(());
        }
        if parent_local >= 0 {
            parent_of[i] = parent_local as u32;
        }
        let style_id = rec.u32_field(AUDIT_NODE_OFF_STYLE_ID);
        let style_idx = *session.style_ids.get(&style_id).ok_or(())?;
        session.slots.push(Some(NodeSlot {
            node_id,
            parent: None,
            children: Vec::new(),
            order: rec.u32_field(AUDIT_NODE_OFF_ORDER),
            style_idx,
            text_ref: 0,
            tag_flags: 0,
            col_span: bounded_table_span(rec.u32_field(AUDIT_NODE_OFF_COL_SPAN) as usize),
            row_span: bounded_table_span(rec.u32_field(AUDIT_NODE_OFF_ROW_SPAN) as usize),
            transform_containing_block: rec.u32_field(AUDIT_NODE_OFF_FLAGS) & AUDIT_NODE_FLAG_TRANSFORM_CB != 0,
            intrinsic: if rec.u32_field(AUDIT_NODE_OFF_FLAGS) & AUDIT_NODE_FLAG_HAS_INTRINSIC != 0 {
                sanitized_intrinsic_pair(
                    rec.f32_field(AUDIT_NODE_OFF_INTRINSIC_W),
                    rec.f32_field(AUDIT_NODE_OFF_INTRINSIC_H),
                )
            } else {
                None
            },
            first_line: None,
        }));
        let slot = session.slots.len() - 1;
        vacant_slot.insert(slot);
    }

    // Validate every parent chain terminates at a root (and reject cycles).
    // Each record contributes exactly one parent, so reachability from the
    // roots is equivalent to each chain reaching a root; this replaces the
    // transient children_map hash map and its per-parent Vec allocations.
    // parent_of is already recorded by the first pass (u32::MAX == root).
    let mut roots_local: Vec<usize> = Vec::new();
    for i in 0..count {
        let parent = parent_of[i];
        if parent == u32::MAX {
            roots_local.push(i);
        } else if parent as usize >= count || parent as usize == i {
            return Err(());
        }
    }
    validate_parent_chains(&parent_of)?;

    if roots_local.len() > 1 {
        assign_sorted_roots_cold(session, input_bytes, &roots_local);
    } else if let Some(&slot) = roots_local.first() {
        if let Some(node) = session.slots[slot].as_mut() {
            node.order = 0;
            node.parent = None;
        }
        session.roots.push(slot);
    }

    for i in 0..count {
        let rec = RecordView { buf: input_bytes, base: i * AUDIT_NODE_STRIDE as usize, aux: aux_bytes };
        let flags = rec.u32_field(AUDIT_NODE_OFF_FLAGS);
        if flags & AUDIT_NODE_FLAG_REMOVE != 0 {
            return Err(());
        }
        let tag_flags = rec.tag_flags()?;
        let parent = parent_of[i];
        if parent != u32::MAX {
            let parent_slot = parent as usize;
            let node_order = rec.u32_field(AUDIT_NODE_OFF_ORDER);
            session.slots[i].as_mut().unwrap().parent = Some(parent_slot);
            session.slots[parent_slot].as_mut().unwrap().children.push(i);
            session.slots[i].as_mut().unwrap().order = node_order;
        }
        if let Some(node) = session.slots[i].as_mut() {
            node.tag_flags = tag_flags;
        }

        let bundle = if flags & (AUDIT_NODE_FLAG_HAS_TEXT | AUDIT_NODE_FLAG_SET_TEXT) != 0 {
            Some(rec.text_bundle()?)
        } else {
            None
        };
        let text_ref = match bundle {
            Some(bundle) => session.alloc_text_ref(bundle),
            None => alloc_default_text_ref_cold(&mut *session),
        };
        session.slots[i].as_mut().unwrap().text_ref = text_ref;

        if flags & AUDIT_NODE_FLAG_FIRST_LINE != 0 {
            assign_full_first_line_cold(&mut *session, i, &rec)?;
        }
    }

    for i in 0..count {
        session.sort_children_of(i);
        if let Some(node) = session.slots[i].as_ref() {
            if session.styles.get(node.style_idx).map(|s| s.is_fixed()).unwrap_or(false) {
                session.fixed_slots.push(i);
            }
            session.live_slots.push(i);
        }
    }
    session.awaiting_full = false;

    Ok(())
}

/// M458: out-of-line reset for a populated session rebuilt by FULL. Keeping the
/// container clears (and their NodeSlot/TextBundle/subtree-cache drop glue)
/// here means the cold-mount first call only pays the emptiness checks.
#[cold]
#[inline(never)]
fn reset_full_session_cold(session: &mut SessionTree) {
    session.slots.clear();
    session.free_slots.clear();
    session.id_to_slot.clear();
    session.live_slots.clear();
    session.roots.clear();
    session.fixed_slots.clear();
    session.texts.clear();
    session.free_text_refs.clear();
    session.dirty.clear();
    session.force_output.clear();
    session.subtree_cache.clear();
}

/// M363: parent-chain validation replacing the transient children_map DFS
/// (same acceptance set: every node reaches a root and no parent cycle exists;
/// each record carries a single parent so duplicate visits cannot occur).
fn validate_parent_chains(parent_of: &[u32]) -> Result<(), ()> {
    let mut state = vec![0u8; parent_of.len()];
    for start in 0..parent_of.len() {
        if state[start] == 2 {
            continue;
        }
        let mut cur = start;
        loop {
            // M1217: a forged parent index >= len must be a clean Err,
            // never an index panic (build_full_session pre-checks this,
            // but the helper must stay sound on its own).
            if cur >= parent_of.len() {
                return Err(());
            }
            if state[cur] == 2 {
                break;
            }
            if state[cur] == 1 {
                return Err(());
            }
            state[cur] = 1;
            let parent = parent_of[cur];
            if parent == u32::MAX {
                break;
            }
            cur = parent as usize;
        }
        let mut cur = start;
        while cur < parent_of.len() && state[cur] == 1 {
            state[cur] = 2;
            let parent = parent_of[cur];
            if parent == u32::MAX {
                break;
            }
            cur = parent as usize;
        }
    }
    Ok(())
}

#[cold]
#[inline(never)]
fn assign_sorted_roots_cold(session: &mut SessionTree, input_bytes: &[u8], roots_local: &[usize]) {
    let mut roots_sorted = roots_local.to_vec();
    if roots_sorted.len() > LOCAL_SORT_INSERTION_MAX {
        stable_sort_roots_large(input_bytes, &mut roots_sorted);
    } else {
        stable_sort_roots_small(input_bytes, &mut roots_sorted);
    }
    for (position, &slot) in roots_sorted.iter().enumerate() {
        if let Some(node) = session.slots[slot].as_mut() {
            node.order = position as u32;
            node.parent = None;
        }
        session.roots.push(slot);
    }
}

#[cold]
#[inline(never)]
fn alloc_default_text_ref_cold(session: &mut SessionTree) -> u32 {
    session.alloc_text_ref(TextBundle::default())
}

#[cold]
#[inline(never)]
fn assign_full_first_line_cold(session: &mut SessionTree, index: usize, rec: &RecordView) -> Result<(), ()> {
    let fsid = rec.u32_field(AUDIT_NODE_OFF_FIRST_STYLE_ID);
    let fs_idx = *session.style_ids.get(&fsid).ok_or(())?;
    let fm = rec.font_metrics_at_aux(AUDIT_NODE_FLAG_HAS_FIRST_FONT_METRICS, rec.u32_field(AUDIT_NODE_OFF_AUX_OFFSET) as usize + 0)?;
    session.slots[index].as_mut().unwrap().first_line = Some(FirstLineRef { style_idx: fs_idx, font_metrics: fm });
    Ok(())
}

/// M337: std stable sort (`driftsort_main` + `drift::sort`) pulled ~7.3 KB of
/// cold touched codesize into the 241-node FULL first call for 1–2 sorts of at
/// most tens of items. Lists up to this bound use the local stable insertion
/// sort; larger lists call the out-of-line bottom-up merge helpers below.
/// Both preserve the previous `(order, node_id)` ascending / equal-key input-
/// order semantics of `slice::sort_by`.
const LOCAL_SORT_INSERTION_MAX: usize = 32;

#[inline]
fn slot_sort_key(slots: &[Option<NodeSlot>], index: usize) -> (u32, u32) {
    // M1217: a stale child index (e.g. after remove_subtree races the
    // children list) must sort as the neutral key instead of panicking.
    match slots.get(index).and_then(|s| s.as_ref()) {
        Some(node) => (node.order, node.node_id),
        None => (0, 0),
    }
}

fn stable_sort_slots_small(slots: &[Option<NodeSlot>], items: &mut [usize]) {
    for i in 1..items.len() {
        let cur = items[i];
        let key = slot_sort_key(slots, cur);
        let mut j = i;
        while j > 0 {
            let prev = items[j - 1];
            if slot_sort_key(slots, prev) <= key {
                break;
            }
            items[j] = prev;
            j -= 1;
        }
        items[j] = cur;
    }
}

#[cold]
#[inline(never)]
fn stable_sort_slots_large(slots: &[Option<NodeSlot>], items: &mut [usize]) {
    let n = items.len();
    if n < 2 {
        return;
    }
    if n <= LOCAL_SORT_INSERTION_MAX {
        stable_sort_slots_small(slots, items);
        return;
    }
    let mut scratch: Vec<usize> = vec![0usize; n];
    let mut width = 1usize;
    while width < n {
        let mut start = 0usize;
        while start < n {
            // M1217: checked arithmetic; `start + width * 2` must not wrap
            // when n approaches the 1M node cap (all three local sorts).
            let mid = start.checked_add(width).map_or(n, |v| v.min(n));
            let doubled = width.checked_mul(2).unwrap_or(n);
            let end = start.checked_add(doubled).map_or(n, |v| v.min(n));
            let (mut left, mut right, mut out) = (start, mid, start);
            while left < mid && right < end {
                let a = items[left];
                let b = items[right];
                if slot_sort_key(slots, a) <= slot_sort_key(slots, b) {
                    scratch[out] = a;
                    left += 1;
                } else {
                    scratch[out] = b;
                    right += 1;
                }
                out += 1;
            }
            while left < mid {
                scratch[out] = items[left];
                left += 1;
                out += 1;
            }
            while right < end {
                scratch[out] = items[right];
                right += 1;
                out += 1;
            }
            start = end;
        }
        items.copy_from_slice(&scratch[..n]);
        width = width.checked_mul(2).unwrap_or(n);
    }
}

fn stable_sort_roots_small(input_bytes: &[u8], items: &mut [usize]) {
    for i in 1..items.len() {
        let cur = items[i];
        let key = input_order(input_bytes, cur);
        let mut j = i;
        while j > 0 {
            let prev = items[j - 1];
            if input_order(input_bytes, prev) <= key {
                break;
            }
            items[j] = prev;
            j -= 1;
        }
        items[j] = cur;
    }
}

#[cold]
#[inline(never)]
fn stable_sort_roots_large(input_bytes: &[u8], items: &mut [usize]) {
    let n = items.len();
    if n < 2 {
        return;
    }
    if n <= LOCAL_SORT_INSERTION_MAX {
        stable_sort_roots_small(input_bytes, items);
        return;
    }
    let mut scratch: Vec<usize> = vec![0usize; n];
    let mut width = 1usize;
    while width < n {
        let mut start = 0usize;
        while start < n {
            // M1217: checked arithmetic; `start + width * 2` must not wrap
            // when n approaches the 1M node cap (all three local sorts).
            let mid = start.checked_add(width).map_or(n, |v| v.min(n));
            let doubled = width.checked_mul(2).unwrap_or(n);
            let end = start.checked_add(doubled).map_or(n, |v| v.min(n));
            let (mut left, mut right, mut out) = (start, mid, start);
            while left < mid && right < end {
                let a = items[left];
                let b = items[right];
                if input_order(input_bytes, a) <= input_order(input_bytes, b) {
                    scratch[out] = a;
                    left += 1;
                } else {
                    scratch[out] = b;
                    right += 1;
                }
                out += 1;
            }
            while left < mid {
                scratch[out] = items[left];
                left += 1;
                out += 1;
            }
            while right < end {
                scratch[out] = items[right];
                right += 1;
                out += 1;
            }
            start = end;
        }
        items.copy_from_slice(&scratch[..n]);
        width = width.checked_mul(2).unwrap_or(n);
    }
}

fn input_order(input_bytes: &[u8], index: usize) -> u32 {
    read_u32le_at(input_bytes, index * AUDIT_NODE_STRIDE as usize + AUDIT_NODE_OFF_ORDER as usize)
}

#[no_mangle]
pub extern "C" fn audit_step(session_id: u32, kind: u32, node_count: u32, viewport_w: f32, viewport_h: f32) -> i32 {
    if !is_valid_viewport_dimension(viewport_w) || !is_valid_viewport_dimension(viewport_h) {
        STATUS.with(|s| *s.borrow_mut() = AUDIT_STATUS_PROTOCOL_ERROR);
        BOX_COUNT.with(|s| *s.borrow_mut() = 0);
        LINE_OUTPUT_BUF.with(|l| l.borrow_mut().clear());
        return 2;
    }
    let code = INPUT_BUF.with(|input| {
        let input_ref = input.borrow();
        let required = (node_count as usize).saturating_mul(AUDIT_NODE_STRIDE as usize);
        if required > input_ref.len() {
            return AUDIT_STATUS_PROTOCOL_ERROR;
        }
        STYLE_BUF.with(|style| {
            AUX_BUF.with(|aux| {
                OUTPUT_BUF.with(|output| {
                    LINE_OUTPUT_BUF.with(|line_output| {
                        let mut out = output.borrow_mut();
                        let mut lines = line_output.borrow_mut();
                        let bytes = input_ref.as_slice();
                        let style_bytes = style.borrow();
                        let aux_bytes = aux.borrow();
                        step_on_input(
                            session_id,
                            kind,
                            node_count,
                            viewport_w,
                            viewport_h,
                            &bytes[..required],
                            style_bytes.as_slice(),
                            aux_bytes.as_slice(),
                            &mut out,
                            &mut lines,
                        )
                    })
                })
            })
        })
    });

    STATUS.with(|s| *s.borrow_mut() = code);
    let count = if code == AUDIT_STATUS_OK {
        OUTPUT_BUF.with(|o| (o.borrow().len() / AUDIT_OUTPUT_STRIDE as usize) as u32)
    } else {
        OUTPUT_BUF.with(|o| o.borrow_mut().clear());
        0
    };
    if code != AUDIT_STATUS_OK {
        LINE_OUTPUT_BUF.with(|l| l.borrow_mut().clear());
    }
    BOX_COUNT.with(|s| *s.borrow_mut() = count);
    code as i32
}

#[cfg(test)]
pub(crate) fn local_step_for_tests(
    session_id: u32,
    kind: u32,
    node_count: u32,
    viewport_w: f32,
    viewport_h: f32,
    input_bytes: &[u8],
    style_bytes: &[u8],
    aux_bytes: &[u8],
) -> u32 {
    OUTPUT_BUF.with(|o| {
        let mut out = o.borrow_mut();
        LINE_OUTPUT_BUF.with(|line_output| {
            let mut lines = line_output.borrow_mut();
            let code = step_on_input(
                session_id,
                kind,
                node_count,
                viewport_w,
                viewport_h,
                input_bytes,
                style_bytes,
                aux_bytes,
                &mut out,
                &mut lines,
            );
            STATUS.with(|s| *s.borrow_mut() = code);
            let count = if code == AUDIT_STATUS_OK {
                (out.len() / AUDIT_OUTPUT_STRIDE as usize) as u32
            } else {
                out.clear();
                lines.clear();
                0
            };
            BOX_COUNT.with(|s| *s.borrow_mut() = count);
            code
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layout::style_field_index_of;

    fn write_varint(out: &mut Vec<u8>, mut value: u32) {
        loop {
            let mut byte = (value & 0x7F) as u8;
            value >>= 7;
            if value != 0 {
                byte |= 0x80;
            }
            out.push(byte);
            if value == 0 {
                break;
            }
        }
    }

    fn write_style_value(out: &mut Vec<u8>, value: &str) {
        out.push(1);
        write_varint(out, value.len() as u32);
        out.extend_from_slice(value.as_bytes());
    }

    fn typed_style_blob(styles: &[(u32, &[(&str, &str)])]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&(styles.len() as u32).to_le_bytes());
        for &(id, fields) in styles {
            let mut arena = String::new();
            let mut sorted: Vec<(usize, &str)> = fields
                .iter()
                .map(|(key, value)| (style_field_index_of(key).expect("known field"), *value))
                .collect();
            sorted.sort_by_key(|(idx, _)| *idx);
            let mut fvals: Vec<(u16, StyleRaw)> = Vec::new();
            for (index, value) in &sorted {
                let start = arena.len() as u32;
                arena.push_str(value);
                fvals.push((*index as u16, StyleRaw::Span(start, value.len() as u32)));
            }
            let font_id = CompiledStyle::from_typed_entries(arena.clone(), fvals, Vec::new()).font_metrics_id();

            let mut body = Vec::new();
            body.push(STYLE_TYPED_MARKER);
            body.push(STYLE_SCHEMA_REV);
            body.extend_from_slice(&font_id.to_le_bytes());
            write_varint(&mut body, sorted.len() as u32);
            for (index, value) in &sorted {
                write_varint(&mut body, *index as u32);
                write_style_value(&mut body, value);
            }
            write_varint(&mut body, 0);

            out.extend_from_slice(&id.to_le_bytes());
            out.extend_from_slice(&(body.len() as u32).to_le_bytes());
            out.extend_from_slice(&body);
        }
        out
    }

    struct NodeSpec<'a> {
        id: u32,
        parent_local: i32,
        style_id: u32,
        flags: u32,
        order: u32,
        text: Option<&'a str>,
        advances: Option<&'a [f32]>,
        font_metrics: Option<(f32, f32, f32)>,
        width: Option<f32>,
    }

    fn write_font_metrics_bytes(aux: &mut Vec<u8>, ascent: f32, descent: f32) {
        for f in [ascent, descent, ascent] { aux.extend_from_slice(&f.to_le_bytes()); }
        aux.push(1); aux.extend_from_slice(&20.0f32.to_le_bytes());
        for f in [ascent, 20.0] { aux.extend_from_slice(&f.to_le_bytes()); }
        aux.push(1); aux.extend_from_slice(&20.0f32.to_le_bytes());
        aux.push(1); aux.extend_from_slice(&ascent.to_le_bytes());
    }

    fn write_text_bundle_bytes(aux: &mut Vec<u8>, text_str: &str, font_metrics: Option<(f32, f32, f32)>, advances: Option<&[f32]>) {
        let bytes = text_str.as_bytes();
        write_varint(aux, bytes.len() as u32);
        aux.extend_from_slice(bytes);
        if text_str.is_empty() {
            aux.push(0);
        } else {
            aux.push(1);
            write_varint(aux, 1);
            let (ta, td) = font_metrics.map(|m| (m.0, m.1)).unwrap_or((14.0f32, 4.0f32));
            let adv_sum: f32 = advances.map(|a| a.iter().sum()).unwrap_or(0.0);
            let width = if adv_sum > 0.0 { adv_sum } else { ta * 3.0 };
            inline_entry_text(aux, width, ta, td, text_str, advances);
        }
        let (ta, td) = font_metrics.map(|m| (m.0, m.1)).unwrap_or((14.0f32, 4.0f32));
        let tm_w: f32 = advances.map(|a| a.iter().sum()).unwrap_or(ta * 3.0);
        if text_str.trim().is_empty() {
            aux.push(0);
        } else {
            aux.push(1);
            for f in [tm_w, ta, td] { aux.extend_from_slice(&f.to_le_bytes()); }
            aux.push(1); aux.extend_from_slice(&20.0f32.to_le_bytes());
            for f in [ta * 0.5, ta, ta, 20.0] { aux.extend_from_slice(&f.to_le_bytes()); }
        }
        if font_metrics.is_some() || !text_str.trim().is_empty() {
            aux.push(1);
            write_font_metrics_bytes(aux, ta, td);
        } else {
            aux.push(0);
        }
        aux.extend_from_slice(&0u32.to_le_bytes());
    }

    fn inline_entry_text(out: &mut Vec<u8>, width: f32, ta: f32, td: f32, text_str: &str, advances: Option<&[f32]>) {
        out.push(0);
        out.extend_from_slice(&width.to_le_bytes());
        out.extend_from_slice(&ta.to_le_bytes());
        out.extend_from_slice(&td.to_le_bytes());
        out.push(1); out.extend_from_slice(&20.0f32.to_le_bytes());
        out.push(1); out.extend_from_slice(&width.to_le_bytes());
        out.extend_from_slice(&ta.to_le_bytes());
        out.push(1);
        write_varint(out, text_str.len() as u32);
        out.extend_from_slice(text_str.as_bytes());
        out.push(1); write_varint(out, 0);
        match advances {
            Some(adv) => {
                out.push(1);
                write_varint(out, adv.len() as u32);
                for &a in adv { out.extend_from_slice(&a.to_le_bytes()); }
            }
            None => out.push(0),
        }
        out.extend_from_slice(&14.0f32.to_le_bytes());
        out.extend_from_slice(&20.0f32.to_le_bytes());
        out.push(0);
        out.push(1); out.extend_from_slice(&20.0f32.to_le_bytes());
        out.push(0);
    }

    fn encode_nodes(specs: &[NodeSpec]) -> (Vec<u8>, Vec<u8>) {
        let mut input = vec![0u8; specs.len() * AUDIT_NODE_STRIDE as usize];
        let mut aux = Vec::new();
        for (i, spec) in specs.iter().enumerate() {
            let base = i * AUDIT_NODE_STRIDE as usize;
            let mut flags = spec.flags;
            let tag_bytes: &[u8] = b"div";
            let tag_off = aux.len();
            aux.extend_from_slice(tag_bytes);
            put_u32(&mut input, base + AUDIT_NODE_OFF_NODE_ID as usize, spec.id);
            put_i32(&mut input, base + AUDIT_NODE_OFF_PARENT_LOCAL as usize, spec.parent_local);
            put_u32(&mut input, base + AUDIT_NODE_OFF_STYLE_ID as usize, spec.style_id);
            put_u32(&mut input, base + AUDIT_NODE_OFF_ORDER as usize, spec.order);
            put_u32(&mut input, base + AUDIT_NODE_OFF_COL_SPAN as usize, 1);
            put_u32(&mut input, base + AUDIT_NODE_OFF_ROW_SPAN as usize, 1);
            put_u32(&mut input, base + AUDIT_NODE_OFF_TAG_OFF as usize, tag_off as u32);
            put_u32(&mut input, base + AUDIT_NODE_OFF_TAG_LEN as usize, tag_bytes.len() as u32);

            if spec.text.is_some() || spec.font_metrics.is_some() {
                flags |= AUDIT_NODE_FLAG_HAS_TEXT;
                let off = aux.len();
                put_u32(&mut input, base + AUDIT_NODE_OFF_TEXT_INDEX as usize, off as u32);
                write_text_bundle_bytes(&mut aux, spec.text.unwrap_or(""), spec.font_metrics, spec.advances);
            }
            if let Some(w) = spec.width {
                flags |= AUDIT_NODE_FLAG_HAS_INTRINSIC;
                put_f32(&mut input, base + AUDIT_NODE_OFF_INTRINSIC_W as usize, w);
                put_f32(&mut input, base + AUDIT_NODE_OFF_INTRINSIC_H as usize, 20.0);
            }
            put_u32(&mut input, base + AUDIT_NODE_OFF_FLAGS as usize, flags);
        }
        (input, aux)
    }

    fn put_u32(buf: &mut [u8], offset: usize, value: u32) {
        buf[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
    }
    fn put_i32(buf: &mut [u8], offset: usize, value: i32) {
        buf[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
    }
    fn put_f32(buf: &mut [u8], offset: usize, value: f32) {
        buf[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
    }

    fn flex_fixture() -> (Vec<u8>, Vec<u8>, Vec<u8>) {
        let styles = typed_style_blob(&[
            (1, &[("display", "flex"), ("width", "300px"), ("height", "100px"), ("columnGap", "10px")]),
            (2, &[("width", "50px"), ("height", "40px")]),
            (3, &[("width", "80px"), ("height", "40px")]),
        ]);
        let (input, aux) = encode_nodes(&[
            NodeSpec { id: 10, parent_local: -1, style_id: 1, flags: 0, order: 0, text: None, advances: None, font_metrics: None, width: None },
            NodeSpec { id: 11, parent_local: 0, style_id: 2, flags: 0, order: 0, text: None, advances: None, font_metrics: None, width: None },
            NodeSpec { id: 12, parent_local: 0, style_id: 3, flags: 0, order: 1, text: None, advances: None, font_metrics: None, width: None },
        ]);
        (input, styles, aux)
    }

    fn row_map() -> HashMap<u32, [f32; AUDIT_OUTPUT_STRIDE as usize]> {
        OUTPUT_BUF.with(|o| {
            let out = o.borrow();
            let mut map = HashMap::new();
            for chunk in out.chunks(AUDIT_OUTPUT_STRIDE as usize) {
                let mut arr = [0.0f32; AUDIT_OUTPUT_STRIDE as usize];
                arr.copy_from_slice(chunk);
                map.insert(arr[0] as u32, arr);
            }
            map
        })
    }

    fn line_rows() -> Vec<[f32; AUDIT_LINE_STRIDE as usize]> {
        LINE_OUTPUT_BUF.with(|l| {
            let out = l.borrow();
            out.chunks(AUDIT_LINE_STRIDE as usize)
                .map(|chunk| {
                    let mut arr = [0.0f32; AUDIT_LINE_STRIDE as usize];
                    arr.copy_from_slice(chunk);
                    arr
                })
                .collect()
        })
    }

    #[test]
    fn shared_buffers_grow_and_survive_without_freeing() {
        let p1 = audit_input_ensure_capacity(1024);
        assert!(!p1.is_null());
        INPUT_BUF.with(|b| {
            let mut v = b.borrow_mut();
            v[10] = 0xAB;
            assert_eq!(v.len(), 1024);
        });
        let p2 = audit_input_ensure_capacity(4096);
        assert!(!p2.is_null());
        assert!(audit_input_capacity() >= 4096);
        INPUT_BUF.with(|b| {
            let v = b.borrow();
            assert_eq!(v[10], 0xAB, "resize must preserve previously written bytes");
        });
        let p3 = audit_input_ensure_capacity(256);
        assert!(!p3.is_null());
        assert!(audit_input_capacity() >= 4096, "capacity is retained across smaller requests");

        let sp1 = audit_style_ensure_capacity(512);
        assert!(!sp1.is_null());
        let sp2 = audit_style_ensure_capacity(2048);
        assert!(!sp2.is_null());
        assert!(audit_style_capacity() >= 2048);

        let ap1 = audit_aux_ensure_capacity(256);
        assert!(!ap1.is_null());
        let ap2 = audit_aux_ensure_capacity(1024);
        assert!(!ap2.is_null());
        assert!(audit_aux_capacity() >= 1024);
    }

    #[test]
    fn soa_output_offsets_and_delta_preserve_siblings() {
        let (input, styles, aux) = flex_fixture();
        assert_eq!(
            local_step_for_tests(7001, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_box_count(), 3);
        assert_eq!(audit_output_stride(), 12);
        let map = row_map();
        assert_eq!(map[&10][AUDIT_OUT_W], 300.0);
        assert_eq!(map[&10][AUDIT_OUT_H], 100.0);
        assert_eq!(map[&11][AUDIT_OUT_X], 0.0);
        assert_eq!(map[&11][AUDIT_OUT_W], 50.0);
        assert_eq!(map[&12][AUDIT_OUT_X], 60.0);
        assert_eq!(map[&12][AUDIT_OUT_W], 80.0);
        let sibling_before_x = map[&12][AUDIT_OUT_X];

        let mut updated = input.clone();
        put_u32(&mut updated, AUDIT_NODE_STRIDE as usize + AUDIT_NODE_OFF_STYLE_ID as usize, 3);
        put_u32(
            &mut updated,
            AUDIT_NODE_STRIDE as usize + AUDIT_NODE_OFF_FLAGS as usize,
            AUDIT_NODE_FLAG_SET_STYLE | AUDIT_NODE_FLAG_KEEP_PARENT,
        );
        assert_eq!(
            local_step_for_tests(7001, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &updated[64..128], &styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_box_count(), 3, "audit output is a full snapshot of live boxes");
        let map2 = row_map();
        assert_eq!(map2[&11][AUDIT_OUT_W], 80.0);
        assert_eq!(map2[&12][AUDIT_OUT_W], 80.0, "untouched sibling width must not be cleared");
        assert_eq!(map2[&12][AUDIT_OUT_X], 90.0, "sibling shifts right by +30px delta and keeps non-zero width");
        let _ = sibling_before_x;
        SESSIONS.with(|s| s.borrow_mut().remove(&7001));
    }

    #[test]
    fn session_free_and_recreate_with_same_id_is_clean() {
        assert_eq!(audit_session_new(9001, 300.0, 100.0, 1.0), 0);
        let (input, styles, aux) = flex_fixture();
        assert_eq!(
            local_step_for_tests(9001, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_box_count(), 3);

        audit_session_free(9001);
        assert_eq!(
            local_step_for_tests(9001, AUDIT_STEP_DELTA, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_RESYNC,
            "delta after session_free must report RESYNC"
        );

        assert_eq!(audit_session_new(9001, 300.0, 100.0, 1.0), 0);
        assert_eq!(
            local_step_for_tests(9001, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_box_count(), 3);
        let map = row_map();
        assert_eq!(map.len(), 3, "recreated session id must not inherit boxes from old session");
        assert!(map.contains_key(&11) && map.contains_key(&12));
        audit_session_free(9001);
    }

    #[test]
    fn remove_and_resync_paths() {
        let (input, styles, aux) = flex_fixture();
        assert_eq!(
            local_step_for_tests(7002, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        let mut remove_rec = Vec::new();
        remove_rec.extend_from_slice(&input[64..128]);
        put_u32(&mut remove_rec, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_REMOVE);
        assert_eq!(
            local_step_for_tests(7002, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &remove_rec, &styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_box_count(), 2);
        let map = row_map();
        assert!(!map.contains_key(&11));
        assert!(map.contains_key(&12));
        audit_session_free(7002);
    }

    #[test]
    fn delta_protocol_error_is_atomic_and_marks_awaiting_full() {
        let (input, styles, aux) = flex_fixture();
        assert_eq!(
            local_step_for_tests(7101, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_box_count(), 3);

        let mut batch = Vec::new();
        let mut remove_rec = input[64..128].to_vec();
        put_u32(&mut remove_rec, AUDIT_NODE_OFF_NODE_ID as usize, 11);
        put_u32(&mut remove_rec, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_REMOVE);
        batch.extend_from_slice(&remove_rec);

        let mut bad_style = input[128..192].to_vec();
        put_u32(&mut bad_style, AUDIT_NODE_OFF_NODE_ID as usize, 12);
        put_u32(&mut bad_style, AUDIT_NODE_OFF_STYLE_ID as usize, 99999);
        put_u32(&mut bad_style, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_SET_STYLE | AUDIT_NODE_FLAG_KEEP_PARENT);
        batch.extend_from_slice(&bad_style);

        let empty_styles = 0u32.to_le_bytes();
        assert_eq!(
            local_step_for_tests(7101, AUDIT_STEP_DELTA, 2, 300.0, 100.0, &batch, &empty_styles, &aux),
            AUDIT_STATUS_PROTOCOL_ERROR,
            "mixed REMOVE + unknown SET_STYLE must fail with status=2"
        );

        SESSIONS.with(|s| {
            let map = s.borrow();
            let tree = map.get(&7101).unwrap();
            assert!(tree.awaiting_full, "protocol error must set awaiting_full on original session");
            assert_eq!(map.get(&7101).map(|_| 1).unwrap_or(0), 1);
        });

        let mut good_delta = input[64..128].to_vec();
        put_u32(&mut good_delta, AUDIT_NODE_OFF_STYLE_ID as usize, 3);
        put_u32(&mut good_delta, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_SET_STYLE | AUDIT_NODE_FLAG_KEEP_PARENT);
        assert_eq!(
            local_step_for_tests(7101, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &good_delta, &empty_styles, &aux),
            AUDIT_STATUS_RESYNC,
            "next delta after protocol error must return RESYNC(1)"
        );

        // Original isolated session must never serve further Deltas until Full rebuild.
        assert_eq!(
            local_step_for_tests(7101, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &good_delta, &empty_styles, &aux),
            AUDIT_STATUS_RESYNC,
            "second Delta after protocol error must also return RESYNC(1)"
        );
        assert_eq!(
            local_step_for_tests(7101, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK,
            "Full rebuild recovers cleanly"
        );
        assert_eq!(row_map().len(), 3);
        let map_after = row_map();
        assert!(map_after.contains_key(&11), "Full rebuild restores node 11 cleanly");
        assert!(map_after.contains_key(&12) && map_after.contains_key(&10));
        audit_session_free(7101);
    }

    #[test]
    fn churn_reuses_slots_and_reclaims_text_bundles() {
        let (input, styles, aux) = flex_fixture();
        assert_eq!(
            local_step_for_tests(7201, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );

        let mut one = input[64..128].to_vec();
        for cycle in 0..10_000u32 {
            put_u32(&mut one, AUDIT_NODE_OFF_NODE_ID as usize, 50_000 + cycle);
            put_u32(&mut one, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_IS_NEW | AUDIT_NODE_FLAG_KEEP_PARENT);
            put_u32(&mut one, AUDIT_NODE_OFF_PARENT_NODE_ID as usize, 10);
            put_u32(&mut one, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_IS_NEW | AUDIT_NODE_FLAG_PARENT_BY_ID);
            assert_eq!(
                local_step_for_tests(7201, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &one, &[], &aux),
                AUDIT_STATUS_OK,
                "insert cycle {} failed",
                cycle
            );
            let mut rem = one.clone();
            put_u32(&mut rem, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_REMOVE);
            assert_eq!(
                local_step_for_tests(7201, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &rem, &[], &aux),
                AUDIT_STATUS_OK,
                "remove cycle {} failed",
                cycle
            );
        }
        let slots_len = SESSIONS.with(|s| s.borrow().get(&7201).unwrap().slots.len());
        assert!(slots_len <= 16, "slots.len() must stay bounded after 10k insert/remove cycles, got {}", slots_len);

        let text_styles = typed_style_blob(&[
            (10, &[("display", "block"), ("fontSize", "14px"), ("lineHeight", "20px")]),
        ]);
        let (mut text_input, mut text_aux) = encode_nodes(&[NodeSpec {
            id: 99, parent_local: -1, style_id: 10, flags: 0, order: 0,
            text: Some("abc"), advances: Some(&[10.0, 10.0, 10.0]), font_metrics: Some((14.0, 4.0, 0.0)), width: None,
        }]);
        assert_eq!(
            local_step_for_tests(7202, AUDIT_STEP_FULL, 1, 300.0, 100.0, &text_input, &text_styles, &text_aux),
            AUDIT_STATUS_OK
        );
        for i in 0..10_000usize {
            text_input.clear();
            text_aux.clear();
            let t = format!("hello world {}", i);
            let adv = vec![8.0f32; t.chars().count()];
            text_input = encode_nodes(&[NodeSpec {
                id: 99, parent_local: -2, style_id: 10, flags: AUDIT_NODE_FLAG_SET_TEXT | AUDIT_NODE_FLAG_KEEP_PARENT, order: 0,
                text: Some(&t), advances: Some(&adv), font_metrics: Some((14.0, 4.0, 0.0)), width: None,
            }]).0;
            let (_, a2) = encode_nodes(&[NodeSpec {
                id: 99, parent_local: -2, style_id: 10, flags: AUDIT_NODE_FLAG_SET_TEXT | AUDIT_NODE_FLAG_KEEP_PARENT, order: 0,
                text: Some(&t), advances: Some(&adv), font_metrics: Some((14.0, 4.0, 0.0)), width: None,
            }]);
            text_aux = a2;
            assert_eq!(
                local_step_for_tests(7202, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &text_input, &[], &text_aux),
                AUDIT_STATUS_OK,
            );
        }
        let text_count = SESSIONS.with(|s| s.borrow().get(&7202).unwrap().texts.len());
        assert!(text_count <= 2, "texts table must be reclaimed on SetText churn, got {}", text_count);
        audit_session_free(7201);
        audit_session_free(7202);
    }

    #[test]
    fn session_new_requires_full_and_unknown_node_without_is_new_is_protocol_error() {
        assert_eq!(audit_session_new(4242, 300.0, 200.0, 1.0), 0);
        let empty_styles = 0u32.to_le_bytes();
        let mut probe = vec![0u8; 64];
        put_u32(&mut probe, 0, 12345);
        put_i32(&mut probe, 4, -2);
        put_u32(&mut probe, 8, 2);
        put_u32(&mut probe, 12, AUDIT_NODE_FLAG_SET_STYLE | AUDIT_NODE_FLAG_KEEP_PARENT);
        assert_eq!(
            local_step_for_tests(4242, AUDIT_STEP_DELTA, 1, 300.0, 200.0, &probe, &empty_styles, &[]),
            AUDIT_STATUS_RESYNC,
            "audit_session_new without Full must make Delta return RESYNC(1)"
        );
        audit_session_free(4242);

        // Full with nodes 10, 11, 12; then SetStyle on unknown 88888 without IS_NEW -> PROTOCOL_ERROR(2)
        let (input, styles, aux) = flex_fixture();
        assert_eq!(
            local_step_for_tests(4242, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        put_u32(&mut probe, 0, 88888);
        put_u32(&mut probe, 12, AUDIT_NODE_FLAG_SET_STYLE | AUDIT_NODE_FLAG_KEEP_PARENT);
        assert_eq!(
            local_step_for_tests(4242, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &probe, &empty_styles, &[]),
            AUDIT_STATUS_PROTOCOL_ERROR,
            "SetStyle without IS_NEW on unknown node_id must return PROTOCOL_ERROR(2)"
        );
        assert_eq!(OUTPUT_BUF.with(|o| o.borrow().len()), 0);
        assert_eq!(audit_box_count(), 0);
        assert_eq!(
            local_step_for_tests(4242, AUDIT_STEP_DELTA, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_RESYNC,
            "subsequent valid Delta must return RESYNC(1) until Full"
        );

        // Mixed batch [IS_NEW new node] + [no IS_NEW unknown node] -> whole batch rejected, no ghost node
        assert_eq!(
            local_step_for_tests(4242, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        let mut mixed = Vec::new();
        let mut new_rec = input[64..128].to_vec();
        put_u32(&mut new_rec, 0, 70001);
        put_i32(&mut new_rec, 4, -2);
        put_u32(&mut new_rec, 12, AUDIT_NODE_FLAG_IS_NEW | AUDIT_NODE_FLAG_PARENT_BY_ID);
        put_u32(&mut new_rec, 56, 10);
        mixed.extend_from_slice(&new_rec);
        let mut bad_rec = input[64..128].to_vec();
        put_u32(&mut bad_rec, 0, 88889);
        put_u32(&mut bad_rec, 12, AUDIT_NODE_FLAG_SET_STYLE | AUDIT_NODE_FLAG_KEEP_PARENT);
        mixed.extend_from_slice(&bad_rec);
        assert_eq!(
            local_step_for_tests(4242, AUDIT_STEP_DELTA, 2, 300.0, 100.0, &mixed, &empty_styles, &aux),
            AUDIT_STATUS_PROTOCOL_ERROR
        );
        assert_eq!(
            local_step_for_tests(4242, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &new_rec, &empty_styles, &aux),
            AUDIT_STATUS_RESYNC,
            "after rejected mixed batch even a valid IS_NEW delta must return RESYNC until Full"
        );
        assert_eq!(
            local_step_for_tests(4242, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        let live_ids = row_map().keys().copied().collect::<HashSet<u32>>();
        assert_eq!(live_ids, [10u32, 11, 12].into_iter().collect::<HashSet<u32>>(), "no ghost nodes after Full recovery");
        audit_session_free(4242);
    }

    #[test]
    fn delta_preserves_subtree_cache_across_frames() {
        let (input, styles, aux) = flex_fixture();
        assert_eq!(
            local_step_for_tests(7301, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        let cache_len_after_full = SESSIONS.with(|s| s.borrow().get(&7301).unwrap().subtree_cache.len());
        assert!(cache_len_after_full > 0, "Full must populate subtree cache");

        // Pure style delta on child 11 must keep subtree_cache populated and reuse scratch
        let mut upd = input[64..128].to_vec();
        put_u32(&mut upd, AUDIT_NODE_OFF_STYLE_ID as usize, 3);
        put_u32(&mut upd, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_SET_STYLE | AUDIT_NODE_FLAG_KEEP_PARENT);
        assert_eq!(
            local_step_for_tests(7301, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &upd, &[], &aux),
            AUDIT_STATUS_OK
        );
        let cache_ptr_1 = SESSIONS.with(|s| {
            let map = s.borrow();
            let t = map.get(&7301).unwrap();
            assert!(t.subtree_cache.len() > 0, "subtree cache must not be cleared between Deltas");
            (&t.subtree_cache as *const _) as usize
        });
        assert_eq!(
            local_step_for_tests(7301, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &upd, &[], &aux),
            AUDIT_STATUS_OK
        );
        let cache_ptr_2 = SESSIONS.with(|s| {
            let map = s.borrow();
            (&map.get(&7301).unwrap().subtree_cache as *const _) as usize
        });
        assert_eq!(cache_ptr_1, cache_ptr_2, "same SessionTree map instance retained across deltas");
        audit_session_free(7301);
    }

    #[test]
    fn delta_registers_new_style_bytes_and_applies_it() {
        let (input, base_styles, aux) = flex_fixture();
        assert_eq!(
            local_step_for_tests(7401, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &base_styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(row_map()[&11][AUDIT_OUT_W], 50.0);

        // Upload a brand-new style_id=77 with width=123px, height=44px in style buffer alongside Delta SetStyle
        let new_styles = typed_style_blob(&[(77, &[("width", "123px"), ("height", "44px")])]);
        let mut upd = input[64..128].to_vec();
        put_u32(&mut upd, AUDIT_NODE_OFF_STYLE_ID as usize, 77);
        put_u32(&mut upd, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_SET_STYLE | AUDIT_NODE_FLAG_KEEP_PARENT);
        assert_eq!(
            local_step_for_tests(7401, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &upd, &new_styles, &aux),
            AUDIT_STATUS_OK
        );
        let m = row_map();
        assert_eq!(m[&11][AUDIT_OUT_W], 123.0, "delta must register new style_bytes and apply width=123");
        assert_eq!(m[&11][AUDIT_OUT_H], 44.0);

        // Subsequent Delta with 4-byte zero-count style header must NOT re-parse or lose style 77
        let zero_styles = 0u32.to_le_bytes();
        assert_eq!(
            local_step_for_tests(7401, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &upd, &zero_styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(row_map()[&11][AUDIT_OUT_W], 123.0);
        audit_session_free(7401);
    }

    #[test]
    fn remove_unknown_node_without_is_new_returns_protocol_error() {
        let (input, styles, aux) = flex_fixture();
        assert_eq!(
            local_step_for_tests(7501, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_box_count(), 3);

        let mut rem = input[64..128].to_vec();
        put_u32(&mut rem, 0, 99977);
        put_u32(&mut rem, 12, AUDIT_NODE_FLAG_REMOVE | AUDIT_NODE_FLAG_KEEP_PARENT);
        assert_eq!(
            local_step_for_tests(7501, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &rem, &[], &aux),
            AUDIT_STATUS_PROTOCOL_ERROR
        );
        assert_eq!(audit_box_count(), 0);

        assert_eq!(
            local_step_for_tests(7501, AUDIT_STEP_DELTA, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_RESYNC
        );
        assert_eq!(
            local_step_for_tests(7501, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(row_map().len(), 3);

        let mut ins = input[64..128].to_vec();
        put_u32(&mut ins, 0, 70009);
        put_i32(&mut ins, 4, -2);
        put_u32(&mut ins, 12, AUDIT_NODE_FLAG_IS_NEW | AUDIT_NODE_FLAG_PARENT_BY_ID);
        put_u32(&mut ins, 56, 10);
        assert_eq!(
            local_step_for_tests(7501, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &ins, &[], &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(row_map().len(), 4);
        audit_session_free(7501);
    }

    #[test]
    fn session_registry_exports_track_exists_and_count() {
        let base = audit_session_count();
        assert_eq!(audit_session_exists(88001), 0);
        audit_session_free(88001);
        assert_eq!(audit_session_count(), base, "freeing an absent session must be a no-op");

        assert_eq!(audit_session_new(88001, 300.0, 100.0, 1.0), 0);
        assert_eq!(audit_status(), AUDIT_STATUS_OK);
        assert_eq!(audit_session_exists(88001), 1);
        assert_eq!(audit_session_count(), base + 1);
        assert_eq!(audit_debug_slot_len(88001), 0, "fresh session has no slots before Full");
        assert_eq!(audit_debug_text_count(88001), 0, "fresh session has no texts before Full");
        assert_eq!(audit_debug_slot_len(88009), 0, "unknown session reports zero slots");
        assert_eq!(audit_debug_text_count(88009), 0, "unknown session reports zero texts");

        let (input, styles, aux) = flex_fixture();
        assert_eq!(
            local_step_for_tests(88001, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_session_exists(88001), 1);
        assert_eq!(audit_session_count(), base + 1);
        assert_eq!(audit_debug_slot_len(88001), 3);
        assert!(audit_debug_text_count(88001) >= 1, "Full must allocate text bundles");

        audit_session_free(88001);
        assert_eq!(audit_session_exists(88001), 0);
        assert_eq!(audit_session_count(), base, "session count must fall back after free");
        assert_eq!(audit_debug_slot_len(88001), 0);
        assert_eq!(audit_debug_text_count(88001), 0);
    }

    #[test]
    fn session_new_rejects_non_positive_or_nonfinite_viewport() {
        let base = audit_session_count();
        for (w, h, dpr) in [
            (0.0, 100.0, 1.0),
            (-1.0, 100.0, 1.0),
            (300.0, 0.0, 1.0),
            (300.0, -5.0, 1.0),
            (300.0, 100.0, 0.0),
            (300.0, 100.0, -1.0),
            (f32::NAN, 100.0, 1.0),
            (300.0, f32::INFINITY, 1.0),
            (300.0, 100.0, f32::NAN),
        ] {
            assert_eq!(audit_session_new(88002, w, h, dpr), 2, "viewport {w} {h} {dpr} must be rejected");
            assert_eq!(audit_status(), AUDIT_STATUS_PROTOCOL_ERROR);
            assert_eq!(audit_box_count(), 0);
            assert_eq!(audit_session_exists(88002), 0, "rejected session_new must not register a session");
            assert_eq!(audit_session_count(), base);
        }
        assert_eq!(audit_session_new(88002, 300.0, 100.0, 1.0), 0);
        assert_eq!(audit_status(), AUDIT_STATUS_OK);
        assert_eq!(audit_session_exists(88002), 1);
        audit_session_free(88002);
        assert_eq!(audit_session_count(), base);
    }

    fn load_shared_buffers(input: &[u8], styles: &[u8], aux: &[u8]) {
        let ip = audit_input_ensure_capacity(input.len() as u32);
        unsafe { std::slice::from_raw_parts_mut(ip, input.len()).copy_from_slice(input); }
        let sp = audit_style_ensure_capacity(styles.len() as u32);
        unsafe { std::slice::from_raw_parts_mut(sp, styles.len()).copy_from_slice(styles); }
        let ap = audit_aux_ensure_capacity(aux.len() as u32);
        unsafe { std::slice::from_raw_parts_mut(ap, aux.len()).copy_from_slice(aux); }
    }

    #[test]
    fn step_rejects_unknown_kind_and_nonpositive_viewport() {
        // Go through the real FFI audit_step: unknown-kind rejection lives in
        // step_on_input, viewport validation lives in the audit_step wrapper.
        let (input, styles, aux) = flex_fixture();
        load_shared_buffers(&input, &styles, &aux);
        assert_eq!(audit_step(88003, AUDIT_STEP_FULL, 3, 300.0, 100.0), 0);
        assert_eq!(audit_box_count(), 3);

        for kind in [2u32, 99, u32::MAX] {
            assert_eq!(
                audit_step(88003, kind, 3, 300.0, 100.0),
                2,
                "unknown step kind {} must be rejected",
                kind
            );
            assert_eq!(audit_status(), AUDIT_STATUS_PROTOCOL_ERROR);
            assert_eq!(audit_box_count(), 0);
        }
        for (w, h) in [(0.0, 100.0), (300.0, 0.0), (-1.0, 100.0), (300.0, -1.0), (f32::NAN, 100.0), (300.0, f32::INFINITY)] {
            assert_eq!(
                audit_step(88003, AUDIT_STEP_FULL, 3, w, h),
                2,
                "step viewport {}x{} must be rejected",
                w,
                h
            );
            assert_eq!(audit_box_count(), 0);
        }

        load_shared_buffers(&input, &styles, &aux);
        assert_eq!(
            audit_step(88003, AUDIT_STEP_FULL, 3, 300.0, 100.0),
            0,
            "a valid Full must still succeed after rejected frames"
        );
        assert_eq!(row_map().len(), 3);
        audit_session_free(88003);
    }

    #[test]
    fn step_rejects_node_count_beyond_declared_cap_and_truncated_input() {
        let (input, styles, aux) = flex_fixture();
        for count in [1_000_001u32, u32::MAX] {
            assert_eq!(
                local_step_for_tests(88004, AUDIT_STEP_FULL, count, 300.0, 100.0, &input, &styles, &aux),
                AUDIT_STATUS_PROTOCOL_ERROR,
                "node_count {} above the 1_000_000 cap must be rejected without allocation",
                count
            );
            assert_eq!(audit_box_count(), 0);
        }
        // Truncated input: 3 nodes required but only 128 bytes (2 records) supplied.
        assert_eq!(
            local_step_for_tests(88004, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input[..128], &styles, &aux),
            AUDIT_STATUS_PROTOCOL_ERROR,
            "input shorter than node_count * stride must be rejected"
        );
        assert_eq!(audit_box_count(), 0);

        assert_eq!(
            local_step_for_tests(88004, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK,
            "session must stay usable after rejected oversize frames"
        );
        audit_session_free(88004);
    }

    #[test]
    fn full_rejects_duplicate_and_zero_and_sentinel_node_ids() {
        let (mut input, styles, aux) = flex_fixture();
        let base = audit_session_count();

        let mut dup = input.clone();
        put_u32(&mut dup, AUDIT_NODE_STRIDE as usize, 10);
        assert_eq!(
            local_step_for_tests(88005, AUDIT_STEP_FULL, 3, 300.0, 100.0, &dup, &styles, &aux),
            AUDIT_STATUS_PROTOCOL_ERROR,
            "duplicate node_id in Full must be rejected"
        );
        assert_eq!(audit_box_count(), 0);

        let mut zero = input.clone();
        put_u32(&mut zero, 0, 0);
        assert_eq!(
            local_step_for_tests(88005, AUDIT_STEP_FULL, 3, 300.0, 100.0, &zero, &styles, &aux),
            AUDIT_STATUS_PROTOCOL_ERROR,
            "node_id 0 in Full must be rejected"
        );
        assert_eq!(audit_box_count(), 0);

        let mut sentinel = input.clone();
        put_u32(&mut sentinel, 0, ROOT_SENTINEL);
        assert_eq!(
            local_step_for_tests(88005, AUDIT_STEP_FULL, 3, 300.0, 100.0, &sentinel, &styles, &aux),
            AUDIT_STATUS_PROTOCOL_ERROR,
            "node_id 0xFFFFFFFF in Full must be rejected"
        );
        assert_eq!(audit_box_count(), 0);

        assert_eq!(
            local_step_for_tests(88005, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK,
            "the unmodified fixture must still build after rejected duplicates"
        );
        assert_eq!(audit_session_count(), base + 1);
        audit_session_free(88005);
        assert_eq!(audit_session_count(), base);
        let _ = &mut input;
    }

    #[test]
    fn full_with_zero_nodes_is_ok_and_empty() {
        let empty_styles = 0u32.to_le_bytes();
        assert_eq!(
            local_step_for_tests(88006, AUDIT_STEP_FULL, 0, 300.0, 100.0, &[], &empty_styles, &[]),
            AUDIT_STATUS_OK,
            "zero-node Full is a valid empty tree"
        );
        assert_eq!(audit_status(), AUDIT_STATUS_OK);
        assert_eq!(audit_box_count(), 0);
        assert_eq!(audit_session_exists(88006), 1);
        assert_eq!(audit_debug_slot_len(88006), 0);
        let mut probe = vec![0u8; 64];
        put_u32(&mut probe, 0, 77001);
        put_u32(&mut probe, 12, AUDIT_NODE_FLAG_SET_STYLE | AUDIT_NODE_FLAG_KEEP_PARENT);
        assert_eq!(
            local_step_for_tests(88006, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &probe, &empty_styles, &[]),
            AUDIT_STATUS_PROTOCOL_ERROR,
            "Delta on unknown node in an empty tree must be PROTOCOL_ERROR(2)"
        );
        assert_eq!(
            local_step_for_tests(88006, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &probe, &empty_styles, &[]),
            AUDIT_STATUS_RESYNC,
            "next Delta after the error must be RESYNC(1) (awaiting_full)"
        );
        audit_session_free(88006);
    }

    #[test]
    fn register_styles_rejects_conflicting_reregistration_and_truncated_records() {
        let (input, styles, aux) = flex_fixture();
        assert_eq!(
            local_step_for_tests(88007, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );

        // Re-register style_id 2 with a different width (999px): must conflict.
        let conflicting = typed_style_blob(&[(2, &[("width", "999px"), ("height", "40px")])]);
        assert_eq!(
            register_styles(&mut SessionTree::new(), &conflicting),
            Ok(()),
            "control: the conflicting blob is well-formed on a fresh session"
        );
        SESSIONS.with(|s| {
            let mut map = s.borrow_mut();
            let session = map.get_mut(&88007).unwrap();
            assert_eq!(register_styles(session, &conflicting), Err(AUDIT_STATUS_PROTOCOL_ERROR));
            // Identical re-registration is a no-op success.
            let identical = typed_style_blob(&[(2, &[("width", "50px"), ("height", "40px")])]);
            assert_eq!(register_styles(session, &identical), Ok(()));
            // Truncated header / truncated record body are protocol errors.
            assert_eq!(register_styles(session, &[1, 2]), Err(AUDIT_STATUS_PROTOCOL_ERROR));
            assert_eq!(register_styles(session, &conflicting[..6]), Err(AUDIT_STATUS_PROTOCOL_ERROR));
            assert_eq!(register_styles(session, &[0, 0, 0, 0]), Ok(()), "zero-count header is valid");
            assert_eq!(register_styles(session, &[]), Ok(()), "empty style buffer is valid");
        });
        audit_session_free(88007);
    }

    #[test]
    fn interleaved_sessions_do_not_cross_contaminate() {
        let (input_a, styles_a, aux_a) = flex_fixture();
        let (input_b, styles_b, aux_b) = flex_fixture();
        assert_eq!(audit_session_new(88011, 300.0, 100.0, 1.0), 0);
        assert_eq!(audit_session_new(88012, 300.0, 100.0, 1.0), 0);

        assert_eq!(
            local_step_for_tests(88011, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input_a, &styles_a, &aux_a),
            AUDIT_STATUS_OK
        );
        assert_eq!(row_map()[&11][AUDIT_OUT_W], 50.0);

        assert_eq!(
            local_step_for_tests(88012, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input_b, &styles_b, &aux_b),
            AUDIT_STATUS_OK
        );
        assert_eq!(row_map()[&11][AUDIT_OUT_W], 50.0);

        // Delta on A changes A's child 11 width to 80; B must keep width 50.
        let mut upd_a = input_a[64..128].to_vec();
        put_u32(&mut upd_a, AUDIT_NODE_OFF_STYLE_ID as usize, 3);
        put_u32(&mut upd_a, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_SET_STYLE | AUDIT_NODE_FLAG_KEEP_PARENT);
        assert_eq!(
            local_step_for_tests(88011, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &upd_a, &[], &aux_a),
            AUDIT_STATUS_OK
        );
        assert_eq!(row_map()[&11][AUDIT_OUT_W], 80.0, "A observes its own delta");

        let mut upd_b = input_b[64..128].to_vec();
        put_u32(&mut upd_b, AUDIT_NODE_OFF_STYLE_ID as usize, 2);
        put_u32(&mut upd_b, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_SET_STYLE | AUDIT_NODE_FLAG_KEEP_PARENT);
        assert_eq!(
            local_step_for_tests(88012, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &upd_b, &[], &aux_b),
            AUDIT_STATUS_OK
        );
        assert_eq!(row_map()[&11][AUDIT_OUT_W], 50.0, "B is unaffected by A's delta");
        assert_eq!(audit_debug_slot_len(88011), 3);
        assert_eq!(audit_debug_slot_len(88012), 3);

        // Poison A with a protocol error; B must stay live and keep accepting deltas.
        let mut bad = input_a[64..128].to_vec();
        put_u32(&mut bad, 0, 99991);
        put_u32(&mut bad, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_SET_STYLE | AUDIT_NODE_FLAG_KEEP_PARENT);
        assert_eq!(
            local_step_for_tests(88011, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &bad, &[], &aux_a),
            AUDIT_STATUS_PROTOCOL_ERROR
        );
        assert_eq!(
            local_step_for_tests(88012, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &upd_b, &[], &aux_b),
            AUDIT_STATUS_OK,
            "B must not enter awaiting_full because A failed"
        );
        assert_eq!(row_map()[&11][AUDIT_OUT_W], 50.0);
        assert_eq!(
            local_step_for_tests(88011, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &upd_a, &[], &aux_a),
            AUDIT_STATUS_RESYNC,
            "only the poisoned session A awaits Full"
        );

        // Freeing A removes only A; B survives, then A can be recreated cleanly.
        audit_session_free(88011);
        assert_eq!(audit_session_exists(88011), 0);
        assert_eq!(audit_session_exists(88012), 1);
        assert_eq!(
            local_step_for_tests(88012, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &upd_b, &[], &aux_b),
            AUDIT_STATUS_OK,
            "B stays usable after A is freed"
        );
        assert_eq!(audit_session_new(88011, 300.0, 100.0, 1.0), 0);
        assert_eq!(
            local_step_for_tests(88011, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input_a, &styles_a, &aux_a),
            AUDIT_STATUS_OK
        );
        assert_eq!(row_map()[&11][AUDIT_OUT_W], 50.0, "recreated A starts clean without ghost delta state");
        audit_session_free(88011);
        audit_session_free(88012);
    }

    #[test]
    fn dispose_recreate_with_same_tree_ids_has_no_residue() {
        let base = audit_session_count();
        let (input, styles, aux) = flex_fixture();
        assert_eq!(
            local_step_for_tests(88021, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_debug_slot_len(88021), 3);
        audit_session_free(88021);
        assert_eq!(audit_session_count(), base);
        assert_eq!(audit_session_exists(88021), 0);

        // Re-mount the same node ids under a fresh session: no stale slots may leak.
        assert_eq!(
            local_step_for_tests(88021, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_debug_slot_len(88021), 3);
        let ids: HashSet<u32> = row_map().keys().copied().collect();
        assert_eq!(ids, [10u32, 11, 12].into_iter().collect::<HashSet<u32>>());
        audit_session_free(88021);
        assert_eq!(audit_session_count(), base);
    }

    #[test]
    fn parent_reference_errors_split_resync_and_protocol() {
        let (input, styles, aux) = flex_fixture();
        assert_eq!(
            local_step_for_tests(88031, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );

        // PARENT_BY_ID pointing at an unknown kernel node id -> RESYNC(1).
        let mut by_id = input[64..128].to_vec();
        put_u32(&mut by_id, 0, 77031);
        put_i32(&mut by_id, AUDIT_NODE_OFF_PARENT_LOCAL as usize, AUDIT_PARENT_UNCHANGED);
        put_u32(&mut by_id, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_IS_NEW | AUDIT_NODE_FLAG_PARENT_BY_ID);
        put_u32(&mut by_id, AUDIT_NODE_OFF_PARENT_NODE_ID as usize, 99993);
        assert_eq!(
            local_step_for_tests(88031, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &by_id, &[], &aux),
            AUDIT_STATUS_RESYNC,
            "unknown PARENT_BY_ID parent must return RESYNC(1)"
        );
        assert_eq!(audit_box_count(), 0);
        assert_eq!(
            local_step_for_tests(88031, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK,
            "Full recovers after RESYNC"
        );

        // parent_local out of range (beyond node_count) -> RESYNC(1).
        let mut oob = input[64..128].to_vec();
        put_u32(&mut oob, 0, 11);
        put_i32(&mut oob, AUDIT_NODE_OFF_PARENT_LOCAL as usize, 7);
        put_u32(&mut oob, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_MOVE);
        assert_eq!(
            local_step_for_tests(88031, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &oob, &[], &aux),
            AUDIT_STATUS_RESYNC,
            "out-of-range parent_local must return RESYNC(1)"
        );

        assert_eq!(
            local_step_for_tests(88031, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK,
            "Full recovers after second RESYNC"
        );
        // parent_local pointing at itself -> PROTOCOL_ERROR(2) via resolve_slot_of_id.
        let mut self_parent = input[64..128].to_vec();
        put_u32(&mut self_parent, 0, 11);
        put_i32(&mut self_parent, AUDIT_NODE_OFF_PARENT_LOCAL as usize, 0);
        put_u32(&mut self_parent, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_MOVE);
        assert_eq!(
            local_step_for_tests(88031, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &self_parent, &[], &aux),
            AUDIT_STATUS_PROTOCOL_ERROR,
            "self-parent local index must return PROTOCOL_ERROR(2)"
        );
        audit_session_free(88031);
    }

    #[test]
    fn delta_unknown_first_line_style_is_protocol_error() {
        let (input, styles, aux) = flex_fixture();
        assert_eq!(
            local_step_for_tests(88041, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        let mut rec = input[64..128].to_vec();
        put_u32(&mut rec, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_FIRST_LINE | AUDIT_NODE_FLAG_KEEP_PARENT);
        put_u32(&mut rec, AUDIT_NODE_OFF_FIRST_STYLE_ID as usize, 99995);
        assert_eq!(
            local_step_for_tests(88041, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &rec, &[], &aux),
            AUDIT_STATUS_PROTOCOL_ERROR,
            "unknown first-line style id must return PROTOCOL_ERROR(2)"
        );
        assert_eq!(audit_box_count(), 0);
        assert_eq!(
            local_step_for_tests(88041, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &rec, &[], &aux),
            AUDIT_STATUS_RESYNC,
            "subsequent Delta must be RESYNC(1) until Full"
        );
        assert_eq!(
            local_step_for_tests(88041, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        audit_session_free(88041);
    }

    #[test]
    fn text_pool_allocates_per_node_and_reclaims_on_remove_and_set_text() {
        let text_styles = typed_style_blob(&[
            (10, &[("display", "block"), ("fontSize", "14px"), ("lineHeight", "20px")]),
        ]);
        // Root plus three text leaves. Rust alloc_text_ref is per-record: identical
        // bundle bytes still allocate distinct refs here (the JS interning layer in
        // session.mjs is what dedups identical bundles before encoding). Reuse in
        // Rust is free-list recycling on release.
        let (input, aux) = encode_nodes(&[
            NodeSpec { id: 90, parent_local: -1, style_id: 10, flags: 0, order: 0, text: None, advances: None, font_metrics: None, width: None },
            NodeSpec { id: 91, parent_local: 0, style_id: 10, flags: 0, order: 0, text: Some("abc"), advances: Some(&[10.0, 10.0, 10.0]), font_metrics: Some((14.0, 4.0, 0.0)), width: None },
            NodeSpec { id: 92, parent_local: 0, style_id: 10, flags: 0, order: 1, text: Some("abc"), advances: Some(&[10.0, 10.0, 10.0]), font_metrics: Some((14.0, 4.0, 0.0)), width: None },
            NodeSpec { id: 93, parent_local: 0, style_id: 10, flags: 0, order: 2, text: Some("xyz"), advances: Some(&[10.0, 10.0, 10.0]), font_metrics: Some((14.0, 4.0, 0.0)), width: None },
        ]);
        assert_eq!(
            local_step_for_tests(88051, AUDIT_STEP_FULL, 4, 300.0, 100.0, &input, &text_styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_box_count(), 4);
        let (r91, r92, text_count) = SESSIONS.with(|s| {
            let borrowed = s.borrow();
            let tree = borrowed.get(&88051).unwrap();
            let r91 = tree.slots[tree.id_to_slot[&91]].as_ref().unwrap().text_ref;
            let r92 = tree.slots[tree.id_to_slot[&92]].as_ref().unwrap().text_ref;
            (r91, r92, tree.texts.len())
        });
        assert_ne!(r91, r92, "Rust text alloc is per-record, not content-deduped");
        assert_eq!(text_count, 4, "one text ref per node after Full");

        // Removing leaf 91 reclaims its bundle onto the free list.
        let mut rem91 = vec![0u8; AUDIT_NODE_STRIDE as usize];
        put_u32(&mut rem91, 0, 91);
        put_u32(&mut rem91, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_REMOVE);
        assert_eq!(
            local_step_for_tests(88051, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &rem91, &[], &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_debug_text_count(88051), 3);
        let recycled = SESSIONS.with(|s| {
            let borrowed = s.borrow();
            borrowed.get(&88051).unwrap().free_text_refs.contains(&r91)
        });
        assert!(recycled, "released text ref must return to the free list");

        // SetText on 93 ("xyz" -> "abc") recycles the freed ref and releases the old bundle.
        let (set_input, set_aux) = encode_nodes(&[NodeSpec {
            id: 93, parent_local: -2, style_id: 10, flags: AUDIT_NODE_FLAG_SET_TEXT | AUDIT_NODE_FLAG_KEEP_PARENT, order: 2,
            text: Some("abc"), advances: Some(&[10.0, 10.0, 10.0]), font_metrics: Some((14.0, 4.0, 0.0)), width: None,
        }]);
        assert_eq!(
            local_step_for_tests(88051, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &set_input, &[], &set_aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_debug_text_count(88051), 3, "SetText must keep the pool size stable");
        let r93 = SESSIONS.with(|s| {
            let borrowed = s.borrow();
            let tree = borrowed.get(&88051).unwrap();
            tree.slots[tree.id_to_slot[&93]].as_ref().unwrap().text_ref
        });
        assert_eq!(r93, r91, "alloc_text_ref must recycle the freed ref");

        // Removing both remaining text leaves leaves only the root default bundle.
        for node_id in [92u32, 93] {
            let mut rem = vec![0u8; AUDIT_NODE_STRIDE as usize];
            put_u32(&mut rem, 0, node_id);
            put_u32(&mut rem, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_REMOVE);
            assert_eq!(
                local_step_for_tests(88051, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &rem, &[], &aux),
                AUDIT_STATUS_OK
            );
        }
        assert_eq!(audit_debug_text_count(88051), 1, "only the root default bundle remains");
        audit_session_free(88051);
    }

    #[test]
    fn oversize_claimed_strings_are_rejected_without_panic() {
        let (input, styles, aux) = flex_fixture();
        assert_eq!(
            local_step_for_tests(88061, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );

        // Tag claiming a huge length far beyond the aux buffer -> PROTOCOL_ERROR(2), no panic/OOB.
        let mut bad_tag = input[64..128].to_vec();
        put_u32(&mut bad_tag, 0, 11);
        put_u32(&mut bad_tag, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_SET_TAG | AUDIT_NODE_FLAG_KEEP_PARENT);
        put_u32(&mut bad_tag, AUDIT_NODE_OFF_TAG_OFF as usize, 0);
        put_u32(&mut bad_tag, AUDIT_NODE_OFF_TAG_LEN as usize, 0x7FFF_FFFF);
        assert_eq!(
            local_step_for_tests(88061, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &bad_tag, &[], &aux),
            AUDIT_STATUS_PROTOCOL_ERROR,
            "oversize tag length must be rejected as PROTOCOL_ERROR(2)"
        );
        assert_eq!(audit_box_count(), 0);
        assert_eq!(
            local_step_for_tests(88061, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK,
            "Full recovers after oversize tag rejection"
        );

        // Text bundle whose leading varint claims ~2GiB of text beyond the aux buffer -> 2.
        let mut bad_aux = Vec::new();
        write_varint(&mut bad_aux, 0x7FFF_FFFFu32);
        bad_aux.extend_from_slice(b"short");
        let mut bad_text = input[64..128].to_vec();
        put_u32(&mut bad_text, 0, 11);
        put_u32(&mut bad_text, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_SET_TEXT | AUDIT_NODE_FLAG_KEEP_PARENT);
        put_u32(&mut bad_text, AUDIT_NODE_OFF_TEXT_INDEX as usize, 0);
        assert_eq!(
            local_step_for_tests(88061, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &bad_text, &[], &bad_aux),
            AUDIT_STATUS_PROTOCOL_ERROR,
            "oversize claimed text length must be rejected as PROTOCOL_ERROR(2)"
        );
        assert_eq!(audit_box_count(), 0);
        audit_session_free(88061);
    }

    #[test]
    fn delta_set_text_with_unregistered_text_payload_is_protocol_error_without_pool_pollution() {
        // Review P2-1: a SET_TEXT record whose inline text payload was never
        // registered (here: a dangling aux offset into bytes that are not a
        // decodable bundle) must be PROTOCOL_ERROR(2), set awaiting_full,
        // leave boxCount 0, and not half-register the bad bundle into the
        // text pool. The next Delta answers RESYNC(1) and a valid Full heals.
        let text_styles = typed_style_blob(&[
            (20, &[("display", "block"), ("fontSize", "14px"), ("lineHeight", "20px")]),
        ]);
        let (input, aux) = encode_nodes(&[
            NodeSpec { id: 210, parent_local: -1, style_id: 20, flags: 0, order: 0, text: None, advances: None, font_metrics: None, width: None },
            NodeSpec { id: 211, parent_local: 0, style_id: 20, flags: 0, order: 0, text: Some("hello"), advances: Some(&[10.0, 10.0, 10.0, 10.0, 10.0]), font_metrics: Some((14.0, 4.0, 0.0)), width: None },
        ]);
        assert_eq!(
            local_step_for_tests(88071, AUDIT_STEP_FULL, 2, 300.0, 100.0, &input, &text_styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_box_count(), 2);
        let (text_count_before, style_count_before, leaf_ref_before, leaf_text_before) = SESSIONS.with(|s| {
            let borrowed = s.borrow();
            let tree = borrowed.get(&88071).unwrap();
            let leaf_ref = tree.slots[tree.id_to_slot[&211]].as_ref().unwrap().text_ref;
            let leaf_text = tree.texts.get(&leaf_ref).map(|b| b.text.clone()).unwrap_or_default();
            (tree.texts.len(), tree.styles.len(), leaf_ref, leaf_text)
        });
        assert_eq!(leaf_text_before, "hello");
        assert_eq!(text_count_before, 2, "root default bundle + hello leaf bundle");

        // SET_TEXT on 211 pointing at aux bytes that are not a bundle: the
        // leading varint claims ~2GiB of text, so decode fails before any
        // alloc_text_ref can register the payload.
        let mut bad_aux = Vec::new();
        write_varint(&mut bad_aux, 0x7FFF_FFFFu32);
        bad_aux.extend_from_slice(b"short");
        let mut bad = vec![0u8; AUDIT_NODE_STRIDE as usize];
        put_u32(&mut bad, 0, 211);
        put_i32(&mut bad, AUDIT_NODE_OFF_PARENT_LOCAL as usize, AUDIT_PARENT_UNCHANGED);
        put_u32(&mut bad, AUDIT_NODE_OFF_STYLE_ID as usize, 20);
        put_u32(&mut bad, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_SET_TEXT | AUDIT_NODE_FLAG_KEEP_PARENT);
        put_u32(&mut bad, AUDIT_NODE_OFF_TEXT_INDEX as usize, 0);
        assert_eq!(
            local_step_for_tests(88071, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &bad, &[], &bad_aux),
            AUDIT_STATUS_PROTOCOL_ERROR,
            "SET_TEXT with unregistered/undecodable text payload must return PROTOCOL_ERROR(2)"
        );
        assert_eq!(audit_box_count(), 0);
        assert_eq!(audit_status(), AUDIT_STATUS_PROTOCOL_ERROR);
        assert_eq!(
            audit_debug_text_count(88071), text_count_before as u32,
            "failed Delta must not half-register the bad bundle (text pool unchanged)"
        );
        let (text_count_after, style_count_after, leaf_ref_after, leaf_text_after, awaiting) = SESSIONS.with(|s| {
            let borrowed = s.borrow();
            let tree = borrowed.get(&88071).unwrap();
            let leaf_ref = tree.slots[tree.id_to_slot[&211]].as_ref().unwrap().text_ref;
            let leaf_text = tree.texts.get(&leaf_ref).map(|b| b.text.clone()).unwrap_or_default();
            (tree.texts.len(), tree.styles.len(), leaf_ref, leaf_text, tree.awaiting_full)
        });
        assert_eq!(text_count_after, text_count_before, "text pool size must be unchanged after refusal");
        assert_eq!(style_count_after, style_count_before, "style pool must be unchanged after refusal");
        assert_eq!(leaf_ref_after, leaf_ref_before, "leaf text_ref must be unchanged after refusal");
        assert_eq!(leaf_text_after, "hello", "leaf bundle must be unchanged after refusal");
        assert!(awaiting, "protocol error must set awaiting_full");

        // Next Delta is RESYNC(1) (awaiting_full), then a valid Full recovers
        // with the same pools and the restored leaf text.
        let mut good = vec![0u8; AUDIT_NODE_STRIDE as usize];
        put_u32(&mut good, 0, 211);
        put_i32(&mut good, AUDIT_NODE_OFF_PARENT_LOCAL as usize, AUDIT_PARENT_UNCHANGED);
        put_u32(&mut good, AUDIT_NODE_OFF_STYLE_ID as usize, 20);
        put_u32(&mut good, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_SET_STYLE | AUDIT_NODE_FLAG_KEEP_PARENT);
        assert_eq!(
            local_step_for_tests(88071, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &good, &[], &aux),
            AUDIT_STATUS_RESYNC,
            "Delta after protocol error must answer RESYNC(1) while awaiting_full"
        );
        assert_eq!(audit_box_count(), 0);
        assert_eq!(
            local_step_for_tests(88071, AUDIT_STEP_FULL, 2, 300.0, 100.0, &input, &text_styles, &aux),
            AUDIT_STATUS_OK,
            "valid Full must recover after unregistered-text rejection"
        );
        assert_eq!(audit_box_count(), 2);
        assert_eq!(audit_debug_text_count(88071), text_count_before as u32);
        audit_session_free(88071);
        assert_eq!(audit_debug_text_count(88071), 0);
    }

    #[test]
    fn register_styles_rejects_forged_counts_without_panic_or_huge_reserve() {
        // M267-R2: the pre-size reserve ran on the unvalidated wire count.
        // count=0xFFFFFFFF over a 64-byte frame panicked (abort traps the
        // instance, RefCells stay borrowed); count=1_000_000 grew memory to
        // ~1.3 GiB before returning. Records are >= 8 bytes, so both frames
        // exceed (len - 4) / 8 and must fail soft with PROTOCOL_ERROR.
        let sid = 88501u32;
        let (input, styles, aux) = flex_fixture();
        assert_eq!(
            local_step_for_tests(sid, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_box_count(), 3);

        let forged = |count: u32| -> Vec<u8> {
            let mut buf = vec![0u8; 64];
            buf[0..4].copy_from_slice(&count.to_le_bytes());
            buf
        };
        for count in [u32::MAX, 1_000_000u32] {
            let frame = forged(count);
            assert_eq!(
                local_step_for_tests(sid, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &frame, &aux),
                AUDIT_STATUS_PROTOCOL_ERROR,
                "forged count {} over a 64-byte frame must return PROTOCOL_ERROR(2), not trap",
                count
            );
            assert_eq!(audit_status(), AUDIT_STATUS_PROTOCOL_ERROR);
            // Style pool untouched: register_styles failed before any insert
            // or reserve; FULL stores the failed fresh session (empty pool,
            // awaiting_full) per step_on_input semantics.
            let (style_len, style_cap) = SESSIONS.with(|s| {
                let borrowed = s.borrow();
                let tree = borrowed.get(&sid).unwrap();
                (tree.styles.len(), tree.styles.capacity())
            });
            assert_eq!(style_len, 0, "forged frame must not insert styles (count={})", count);
            assert!(
                style_cap < 1024,
                "forged count {} must not force a huge reserve, capacity={}",
                count, style_cap
            );

            // Instance still usable: a valid Full rebuilds and a Delta applies.
            assert_eq!(
                local_step_for_tests(sid, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
                AUDIT_STATUS_OK,
                "valid FULL must succeed after forged count {} rejection (instance not trapped)",
                count
            );
            assert_eq!(audit_box_count(), 3);
            assert_eq!(audit_status(), AUDIT_STATUS_OK);
            let mut delta_rec = input[64..128].to_vec();
            put_u32(&mut delta_rec, AUDIT_NODE_OFF_STYLE_ID as usize, 3);
            put_u32(
                &mut delta_rec,
                AUDIT_NODE_OFF_FLAGS as usize,
                AUDIT_NODE_FLAG_SET_STYLE | AUDIT_NODE_FLAG_KEEP_PARENT,
            );
            assert_eq!(
                local_step_for_tests(sid, AUDIT_STEP_DELTA, 1, 300.0, 100.0, &delta_rec, &[], &aux),
                AUDIT_STATUS_OK,
                "valid DELTA must succeed after forged count {} rejection",
                count
            );
            assert_eq!(audit_box_count(), 3);
        }

        // Direct guard: the boundary itself — a 12-byte frame may declare at
        // most one record: count=2 must fail pre-reserve, count=1 proceeds
        // to per-record validation (and fails there on the zeroed record).
        let mut session = SessionTree::new();
        let two_head = {
            let mut buf = vec![0u8; 12];
            buf[0..4].copy_from_slice(&2u32.to_le_bytes());
            buf
        };
        assert_eq!(register_styles(&mut session, &two_head), Err(AUDIT_STATUS_PROTOCOL_ERROR));
        let one_head = {
            let mut buf = vec![0u8; 12];
            buf[0..4].copy_from_slice(&1u32.to_le_bytes());
            buf
        };
        assert_eq!(register_styles(&mut session, &one_head), Err(AUDIT_STATUS_PROTOCOL_ERROR));
        assert!(session.styles.is_empty() && session.style_ids.is_empty());

        audit_session_free(sid);
    }

    fn m337_sort_slot(order: u32, node_id: u32) -> Option<NodeSlot> {
        Some(NodeSlot {
            node_id,
            parent: None,
            children: Vec::new(),
            order,
            style_idx: 0,
            text_ref: 0,
            tag_flags: 0,
            col_span: 1,
            row_span: 1,
            transform_containing_block: false,
            intrinsic: None,
            first_line: None,
        })
    }

    #[test]
    fn m337_sort_roots_method_matches_stable_order() {
        for n in [5usize, 40] {
            let mut tree = SessionTree::new();
            for i in 0..n {
                let order = ((i * 13 + 1) % 5) as u32;
                let node_id = 200 + ((i * 11 + 3) % n) as u32;
                tree.slots.push(m337_sort_slot(order, node_id));
                tree.roots.push(i);
            }
            let mut expected: Vec<usize> = (0..n).collect();
            expected.sort_by_key(|&idx| {
                let slot = tree.slots[idx].as_ref().unwrap();
                (slot.order, slot.node_id)
            });
            tree.sort_roots();
            assert_eq!(tree.roots, expected, "sort_roots (order,node_id) mismatch at n={}", n);
        }
    }

    #[test]
    fn m337_local_stable_sort_helpers_preserve_equal_key_order() {
        for n in [2usize, 5, 16, 32, 33, 47, 64, 65] {
            let mut slots: Vec<Option<NodeSlot>> = Vec::with_capacity(n);
            for i in 0..n {
                let order = ((i * 7) % 5) as u32;
                let node_id = ((i * 3) % 4) as u32;
                slots.push(m337_sort_slot(order, node_id));
            }
            let mut items: Vec<usize> = (0..n).collect();
            items.rotate_left(n / 2);
            items.reverse();
            let key = |idx: usize| {
                let s = slots[idx].as_ref().unwrap();
                (s.order, s.node_id)
            };
            let mut expected = items.clone();
            expected.sort_by_key(|&idx| key(idx));
            let mut small = items.clone();
            stable_sort_slots_small(&slots, &mut small);
            assert_eq!(small, expected, "small (order,node_id) sort mismatch at n={}", n);
            let mut large = items.clone();
            stable_sort_slots_large(&slots, &mut large);
            assert_eq!(large, expected, "large (order,node_id) sort mismatch at n={}", n);

            // Roots sort: stable by input_order only; duplicate orders keep input relative order.
            let mut input_bytes = vec![0u8; n * AUDIT_NODE_STRIDE as usize];
            for i in 0..n {
                put_u32(&mut input_bytes, i * AUDIT_NODE_STRIDE as usize + AUDIT_NODE_OFF_ORDER as usize, ((i * 11) % 6) as u32);
            }
            let mut expected_roots = items.clone();
            expected_roots.sort_by_key(|&idx| input_order(&input_bytes, idx));
            let mut roots_small = items.clone();
            stable_sort_roots_small(&input_bytes, &mut roots_small);
            assert_eq!(roots_small, expected_roots, "small root order sort mismatch at n={}", n);
            let mut roots_large = items.clone();
            stable_sort_roots_large(&input_bytes, &mut roots_large);
            assert_eq!(roots_large, expected_roots, "large root order sort mismatch at n={}", n);
        }
    }

    #[test]
    fn m337_step_full_sorts_large_children_and_roots_with_stable_keys() {
        let styles = typed_style_blob(&[
            (1, &[("display", "block"), ("width", "100px")]),
            (2, &[("display", "block"), ("width", "100px"), ("height", "10px")]),
        ]);

        // >32 children: exercises the out-of-line merge path; duplicate orders tie by node_id.
        let child_count = 40u32;
        let mut specs: Vec<NodeSpec> = Vec::new();
        specs.push(NodeSpec { id: 1, parent_local: -1, style_id: 1, flags: 0, order: 0, text: None, advances: None, font_metrics: None, width: None });
        let mut pairs: Vec<(u32, u32)> = Vec::new();
        for i in 0..child_count {
            // node_id order intentionally differs from record order so the
            // (order, node_id) tie-break is distinguishable from input stability.
            let id = 100 + ((i * 13 + 7) % child_count);
            let order = (i * 17 + 3) % 7;
            pairs.push((id, order));
            specs.push(NodeSpec { id, parent_local: 0, style_id: 2, flags: 0, order, text: None, advances: None, font_metrics: None, width: None });
        }
        let (input, aux) = encode_nodes(&specs);
        let sid = 88701u32;
        assert_eq!(
            local_step_for_tests(sid, AUDIT_STEP_FULL, specs.len() as u32, 100.0, 1000.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        let map = row_map();
        let mut expected = pairs.clone();
        expected.sort_by_key(|&(id, order)| (order, id));
        for (rank, (id, _)) in expected.iter().enumerate() {
            let row = &map[id];
            assert_eq!(row[AUDIT_OUT_Y], (rank as f32) * 10.0, "node {} expected y at sorted rank {}", id, rank);
            assert_eq!(row[AUDIT_OUT_H], 10.0);
        }
        audit_session_free(sid);

        // <=32 children: small insertion path, duplicate orders tie by node_id.
        let small_orders = [3u32, 1, 2, 1, 0, 2, 1];
        let mut small_specs: Vec<NodeSpec> = Vec::new();
        small_specs.push(NodeSpec { id: 2, parent_local: -1, style_id: 1, flags: 0, order: 0, text: None, advances: None, font_metrics: None, width: None });
        let mut small_pairs: Vec<(u32, u32)> = Vec::new();
        for (i, order) in small_orders.iter().enumerate() {
            let id = 500 + ((i * 5 + 3) % 7) as u32;
            small_pairs.push((id, *order));
            small_specs.push(NodeSpec { id, parent_local: 0, style_id: 2, flags: 0, order: *order, text: None, advances: None, font_metrics: None, width: None });
        }
        let (small_input, small_aux) = encode_nodes(&small_specs);
        let sid2 = 88702u32;
        assert_eq!(
            local_step_for_tests(sid2, AUDIT_STEP_FULL, small_specs.len() as u32, 100.0, 1000.0, &small_input, &styles, &small_aux),
            AUDIT_STATUS_OK
        );
        let map2 = row_map();
        let mut expected_small = small_pairs.clone();
        expected_small.sort_by_key(|&(id, order)| (order, id));
        for (rank, (id, _)) in expected_small.iter().enumerate() {
            assert_eq!(map2[id][AUDIT_OUT_Y], (rank as f32) * 10.0, "small node {} rank {}", id, rank);
        }
        audit_session_free(sid2);

        // >32 roots: sorted stably by recorded input order only (ties keep record order).
        for (root_count, sid3) in [(40usize, 88703u32), (7usize, 88704u32)] {
            let mut root_specs: Vec<NodeSpec> = Vec::new();
            let mut root_pairs: Vec<(u32, u32)> = Vec::new();
            for i in 0..root_count {
                // Scrambled node_id order: roots must sort stably by recorded
                // input order only (ties keep record order, not node_id order).
                let id = 200 + ((i * 11 + 3) % root_count) as u32;
                let order = ((i * 13 + 1) % 5) as u32;
                root_pairs.push((id, order));
                root_specs.push(NodeSpec { id, parent_local: -1, style_id: 2, flags: 0, order, text: None, advances: None, font_metrics: None, width: None });
            }
            let (root_input, root_aux) = encode_nodes(&root_specs);
            assert_eq!(
                local_step_for_tests(sid3, AUDIT_STEP_FULL, root_specs.len() as u32, 100.0, 1000.0, &root_input, &styles, &root_aux),
                AUDIT_STATUS_OK
            );
            let mut expected_roots = root_pairs.clone();
            expected_roots.sort_by_key(|&(_id, order)| order);
            let expected_ids: Vec<u32> = expected_roots.iter().map(|&(id, _)| id).collect();
            let (got_ids, got_orders) = SESSIONS.with(|s| {
                let borrowed = s.borrow();
                let tree = borrowed.get(&sid3).unwrap();
                let ids: Vec<u32> = tree.roots.iter().map(|&slot| tree.slots[slot].as_ref().unwrap().node_id).collect();
                let orders: Vec<u32> = tree.roots.iter().map(|&slot| tree.slots[slot].as_ref().unwrap().order).collect();
                (ids, orders)
            });
            assert_eq!(got_ids, expected_ids, "root order mismatch at root_count={}", root_count);
            let expected_positions: Vec<u32> = (0..root_count as u32).collect();
            assert_eq!(got_orders, expected_positions, "root node.order must be sorted position at root_count={}", root_count);
            audit_session_free(sid3);
        }
    }

    fn reference_parent_chain_ok(parent_of: &[u32]) -> bool {
        let n = parent_of.len();
        let mut children: Vec<Vec<usize>> = vec![Vec::new(); n];
        let mut roots: Vec<usize> = Vec::new();
        for i in 0..n {
            let p = parent_of[i];
            if p == u32::MAX {
                roots.push(i);
            } else {
                let p = p as usize;
                if p >= n || p == i {
                    return false;
                }
                children[p].push(i);
            }
        }
        let mut visited = vec![false; n];
        let mut stack: Vec<usize> = roots.iter().rev().copied().collect();
        while let Some(current) = stack.pop() {
            if visited[current] {
                return false;
            }
            visited[current] = true;
            for &kid in children[current].iter().rev() {
                stack.push(kid);
            }
        }
        visited.iter().all(|&v| v)
    }

    #[test]
    fn m363_validate_parent_chains_matches_reference_reachability() {
        for n in 1..=4usize {
            let choices = n + 1;
            let total = choices.pow(n as u32);
            for mut code in 0..total {
                let mut parent_of = Vec::with_capacity(n);
                for _ in 0..n {
                    let choice = code % choices;
                    code /= choices;
                    parent_of.push(if choice == n { u32::MAX } else { choice as u32 });
                }
                let expected = reference_parent_chain_ok(&parent_of);
                let actual = validate_parent_chains(&parent_of).is_ok();
                assert_eq!(actual, expected, "parent-chain mismatch for {:?}", parent_of);
            }
        }
        assert!(validate_parent_chains(&[u32::MAX, 0, 1, 2]).is_ok());
        assert!(validate_parent_chains(&[u32::MAX, u32::MAX, 0, 1]).is_ok());
        assert!(validate_parent_chains(&[1, 0]).is_err());
        assert!(validate_parent_chains(&[u32::MAX, 2, 1]).is_err());
        assert!(validate_parent_chains(&[0]).is_err());
    }

    #[test]
    fn m363_large_child_sort_boundaries_match_std_stable_order() {
        let styles = typed_style_blob(&[
            (1, &[("display", "block"), ("width", "100px")]),
            (2, &[("display", "block"), ("width", "100px"), ("height", "10px")]),
        ]);
        for (index, child_count) in [32u32, 33, 64, 96, 129].iter().enumerate() {
            let mut specs: Vec<NodeSpec> = Vec::new();
            specs.push(NodeSpec { id: 1, parent_local: -1, style_id: 1, flags: 0, order: 0, text: None, advances: None, font_metrics: None, width: None });
            let mut pairs: Vec<(u32, u32)> = Vec::new();
            for i in 0..*child_count {
                let id = 1000 + ((i * 29 + 11) % *child_count);
                let order = (i * 17 + 5) % 5;
                pairs.push((id, order));
                specs.push(NodeSpec { id, parent_local: 0, style_id: 2, flags: 0, order, text: None, advances: None, font_metrics: None, width: None });
            }
            let (input, aux) = encode_nodes(&specs);
            let sid = 88900u32 + index as u32;
            assert_eq!(
                local_step_for_tests(sid, AUDIT_STEP_FULL, specs.len() as u32, 100.0, 4000.0, &input, &styles, &aux),
                AUDIT_STATUS_OK
            );
            let map = row_map();
            let mut expected = pairs.clone();
            expected.sort_by_key(|&(id, order)| (order, id));
            for (rank, (id, _)) in expected.iter().enumerate() {
                let row = &map[id];
                assert_eq!(row[AUDIT_OUT_Y], (rank as f32) * 10.0, "children={} node {} rank {}", child_count, id, rank);
                assert_eq!(row[AUDIT_OUT_H], 10.0);
            }
            audit_session_free(sid);
        }
    }

    #[test]
    fn m363_sort_live_indices_matches_sorted_permutation_and_dirty_flush() {
        for n in [0usize, 1, 2, 5, 16, 32, 33, 47, 64, 65, 193] {
            let mut items: Vec<usize> = (0..n).collect();
            if n > 2 {
                items.rotate_left(n / 3);
                items.reverse();
                for i in (0..n.saturating_sub(1)).step_by(2) {
                    items.swap(i, i + 1);
                }
            }
            let mut expected = items.clone();
            expected.sort_unstable();
            sort_live_indices(&mut items);
            assert_eq!(items, expected, "sort_live_indices mismatch at n={}", n);
        }
        let mut tree = SessionTree::new();
        for i in 0..40usize {
            tree.slots.push(m337_sort_slot((i * 7) as u32, 100 + i as u32));
            tree.live_slots.push(i);
        }
        tree.live_slots.reverse();
        tree.live_slots.rotate_left(13);
        tree.live_order_dirty = true;
        let expected: Vec<usize> = (0..40usize).collect();
        assert_eq!(tree.sorted_live_slots(), expected.as_slice());
        assert!(!tree.live_order_dirty);
    }

    #[test]
    fn m363_decode_style_cold_paths_keep_wire_contract() {
        let mut arena = String::new();
        fn dec(bytes: &[u8], arena: &mut String) -> Result<StyleRaw, ()> {
            decode_style_value_arena(&mut ByteReader::new(bytes), arena)
        }
        assert!(matches!(dec(&[0], &mut arena), Ok(StyleRaw::Null)));
        assert!(matches!(dec(&[1, 3, b'a', b'b', b'c'], &mut arena), Ok(StyleRaw::Span(0, 3))));
        assert!(matches!(dec(&[1, 2, b'h', b'i'], &mut arena), Ok(StyleRaw::Span(3, 2))));
        let mut num = vec![2];
        num.extend_from_slice(&1.5f64.to_le_bytes());
        assert!(matches!(dec(&num, &mut arena), Ok(StyleRaw::Num(v)) if v == 1.5));
        let mut inf = vec![2];
        inf.extend_from_slice(&f64::INFINITY.to_le_bytes());
        assert!(dec(&inf, &mut arena).is_err());
        assert!(matches!(dec(&[3, 1], &mut arena), Ok(StyleRaw::Bool(true))));
        assert!(matches!(dec(&[3, 0], &mut arena), Ok(StyleRaw::Bool(false))));
        assert!(dec(&[3, 2], &mut arena).is_err());
        assert!(dec(&[4], &mut arena).is_err());

        fn push_str(out: &mut Vec<u8>, text: &str) {
            write_varint(out, text.len() as u32);
            out.extend_from_slice(text.as_bytes());
        }
        let mut raw = Vec::new();
        push_str(&mut raw, "foo");
        write_style_value(&mut raw, "bar");
        push_str(&mut raw, "baz");
        raw.push(2);
        raw.extend_from_slice(&2.5f64.to_le_bytes());
        assert!(style_field_index("foo").is_none(), "foo must be unknown field");
        assert!(style_field_index("baz").is_none(), "baz must be unknown field");
        let mut reader = ByteReader::new(&raw);
        let extras = decode_style_extras(&mut reader, 2, &mut arena).unwrap();
        assert_eq!(extras.len(), 2);
        assert_eq!(extras[0].0.as_ref(), "foo");
        assert!(extras[0].1 == StyleRaw::Span(5, 3));
        assert_eq!(extras[1].0.as_ref(), "baz");
        assert!(matches!(extras[1].1, StyleRaw::Num(v) if v == 2.5));

        let mut known = Vec::new();
        push_str(&mut known, "display");
        write_style_value(&mut known, "block");
        assert!(decode_style_extras(&mut ByteReader::new(&known), 1, &mut arena).is_err());

        let mut dup = Vec::new();
        push_str(&mut dup, "foo");
        write_style_value(&mut dup, "a");
        push_str(&mut dup, "foo");
        write_style_value(&mut dup, "b");
        assert!(decode_style_extras(&mut ByteReader::new(&dup), 2, &mut arena).is_err());

        let mut session = SessionTree::new();
        let styles = typed_style_blob(&[(1, &[("display", "block"), ("width", "10px")])]);
        assert!(register_styles(&mut session, &styles).is_ok());
        let existing = session.styles[0].clone();
        assert!(check_duplicate_style(&session, 0, existing).is_ok());
        let different = CompiledStyle::from_typed_entries(String::new(), Vec::new(), Vec::new());
        assert!(check_duplicate_style(&session, 0, different).is_err());
    }

    #[test]
    fn m363_build_full_cold_default_text_and_first_line_paths() {
        let styles = typed_style_blob(&[
            (1, &[("display", "block"), ("width", "100px")]),
            (2, &[("display", "block"), ("width", "100px"), ("height", "10px")]),
        ]);
        let (input, aux) = encode_nodes(&[
            NodeSpec { id: 1, parent_local: -1, style_id: 1, flags: 0, order: 0, text: None, advances: None, font_metrics: None, width: None },
            NodeSpec { id: 2, parent_local: 0, style_id: 2, flags: 0, order: 0, text: None, advances: None, font_metrics: None, width: None },
        ]);
        let sid = 88950u32;
        assert_eq!(local_step_for_tests(sid, AUDIT_STEP_FULL, 2, 100.0, 100.0, &input, &styles, &aux), AUDIT_STATUS_OK);
        assert_eq!(audit_box_count(), 2);
        assert_eq!(audit_debug_text_count(sid), 2, "plain FULL allocates default bundle per node");
        audit_session_free(sid);

        let mut input2 = input.clone();
        let mut aux2 = aux.clone();
        let fm_off = aux2.len();
        write_font_metrics_bytes(&mut aux2, 14.0, 4.0);
        let base = AUDIT_NODE_STRIDE as usize;
        put_u32(&mut input2, base + AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_FIRST_LINE | AUDIT_NODE_FLAG_HAS_FIRST_FONT_METRICS);
        put_u32(&mut input2, base + AUDIT_NODE_OFF_FIRST_STYLE_ID as usize, 1);
        put_u32(&mut input2, base + AUDIT_NODE_OFF_AUX_OFFSET as usize, fm_off as u32);
        let sid2 = 88951u32;
        assert_eq!(local_step_for_tests(sid2, AUDIT_STEP_FULL, 2, 100.0, 100.0, &input2, &styles, &aux2), AUDIT_STATUS_OK);
        let has_first = SESSIONS.with(|s| {
            let borrowed = s.borrow();
            let tree = borrowed.get(&sid2).unwrap();
            tree.slots[1].as_ref().unwrap().first_line.is_some()
        });
        assert!(has_first, "FIRST_LINE cold path must populate first_line");
        audit_session_free(sid2);

        let mut input3 = input2.clone();
        put_u32(&mut input3, base + AUDIT_NODE_OFF_FIRST_STYLE_ID as usize, 999);
        let sid3 = 88952u32;
        assert_eq!(local_step_for_tests(sid3, AUDIT_STEP_FULL, 2, 100.0, 100.0, &input3, &styles, &aux2), AUDIT_STATUS_PROTOCOL_ERROR);
        assert_eq!(audit_box_count(), 0);
        audit_session_free(sid3);
    }

    #[test]
    fn m383_classify_tag_matches_layout_literals() {
        use crate::layout::{classify_tag, TAG_BR, TAG_BUTTON, TAG_FORM_CONTROL, TAG_INPUT, TAG_SELECT, TAG_TEXTAREA};
        assert_eq!(classify_tag("button"), TAG_BUTTON);
        assert_eq!(classify_tag("input"), TAG_INPUT);
        assert_eq!(classify_tag("select"), TAG_SELECT);
        assert_eq!(classify_tag("textarea"), TAG_TEXTAREA);
        assert_eq!(classify_tag("br"), TAG_BR);
        assert_eq!(TAG_FORM_CONTROL, TAG_BUTTON | TAG_INPUT | TAG_SELECT | TAG_TEXTAREA);
        for other in ["", "div", "span", "button ", "Button", "INPUT", "brr", "按钮", "td", "a"] {
            assert_eq!(classify_tag(other), 0, "unexpected flags for {:?}", other);
        }
    }

    #[test]
    fn m383_decode_utf8_ascii_fast_path_matches_std() {
        let cases: &[&[u8]] = &[
            b"", b"div", b"Hello, world", b"8/8", b"3.6", b"button",
            "按钮".as_bytes(), "é".as_bytes(), "aé中".as_bytes(),
            &[0xff], &[0xc0, 0xaf], &[0xed, 0xa0, 0x80], &[0xe4, 0xb8], &[0x80], &[0xf4, 0x90, 0x80, 0x80],
            b"abc\xffdef",
        ];
        for bytes in cases {
            let fast = decode_utf8(bytes);
            let std_res = std::str::from_utf8(bytes).map_err(|_| ());
            assert_eq!(fast, std_res, "decode_utf8 mismatch for {:?}", bytes);
        }
    }

    #[test]
    fn m383_alloc_text_ref_sequential_fast_path_free_list_and_wrap() {
        let mut tree = SessionTree::new();
        let mut bundle = || TextBundle::default();
        assert_eq!(tree.alloc_text_ref(bundle()), 1);
        assert_eq!(tree.alloc_text_ref(bundle()), 2);
        assert_eq!(tree.alloc_text_ref(bundle()), 3);
        tree.release_text_ref(2);
        assert!(tree.free_text_refs.contains(&2));
        assert_eq!(tree.alloc_text_ref(bundle()), 2, "free list is reused first");
        assert_eq!(tree.alloc_text_ref(bundle()), 4, "sequential fast path continues");
        tree.release_text_ref(3);
        tree.release_text_ref(2);
        assert_eq!(tree.alloc_text_ref(bundle()), 2);
        assert_eq!(tree.alloc_text_ref(bundle()), 3);
        let mut wrap = SessionTree::new();
        wrap.next_text_ref = u32::MAX;
        wrap.texts.insert(1, TextBundle::default());
        assert_eq!(wrap.alloc_text_ref(bundle()), 2, "wrap skips 0 and the occupied id 1");
        assert_eq!(wrap.alloc_text_ref(bundle()), 3);
    }

    #[test]
    fn m476_text_ref_release_idempotent_and_wrap_skips_occupied() {
        let mut tree = SessionTree::new();
        let bundle = || TextBundle::default();
        let id = tree.alloc_text_ref(bundle());
        assert_eq!(id, 1);
        assert_eq!(tree.texts.len(), 1);
        tree.release_text_ref(id);
        assert!(tree.texts.is_empty());
        assert_eq!(tree.free_text_refs, vec![1]);
        tree.release_text_ref(id);
        assert_eq!(tree.free_text_refs, vec![1], "double release must not push the id twice");
        tree.release_text_ref(0);
        assert_eq!(tree.free_text_refs, vec![1], "id 0 is ignored");
        assert_eq!(tree.alloc_text_ref(bundle()), 1, "released id is reused first");

        let mut wrap = SessionTree::new();
        wrap.next_text_ref = u32::MAX;
        wrap.texts.insert(1, TextBundle::default());
        wrap.texts.insert(2, TextBundle::default());
        assert_eq!(wrap.alloc_text_ref(bundle()), 3, "wrap skips 0 and occupied ids 1 and 2");
        assert_eq!(wrap.texts.len(), 3);
        assert!(wrap.texts.contains_key(&3));
        assert!(wrap.free_text_refs.is_empty());
    }

    #[test]
    fn m383_audit_source_tag_flags_and_literal_mapping() {
        use crate::layout::{TAG_BR, TAG_BUTTON, TAG_INPUT, TAG_SELECT, TAG_TEXTAREA};
        let mut tree = SessionTree::new();
        tree.slots.push(Some(NodeSlot {
            node_id: 1,
            parent: None,
            children: Vec::new(),
            order: 0,
            style_idx: 0,
            text_ref: 0,
            tag_flags: TAG_BUTTON | TAG_INPUT | TAG_SELECT | TAG_TEXTAREA | TAG_BR,
            col_span: 1,
            row_span: 1,
            transform_containing_block: false,
            intrinsic: None,
            first_line: None,
        }));
        {
            let src = AuditSource { tree: &tree, bundles: &[] };
            assert_eq!(src.tag_flags(0), TAG_BUTTON | TAG_INPUT | TAG_SELECT | TAG_TEXTAREA | TAG_BR);
            assert_eq!(src.tag(0), "");
        }
        tree.slots.push(None);
        {
            let src = AuditSource { tree: &tree, bundles: &[] };
            assert_eq!(src.tag_flags(1), 0, "empty slot has neutral flags");
            assert_eq!(src.tag(1), "");
        }
        for (flag, name) in [
            (TAG_BUTTON, "button"),
            (TAG_INPUT, "input"),
            (TAG_SELECT, "select"),
            (TAG_TEXTAREA, "textarea"),
            (TAG_BR, "br"),
            (0u8, ""),
        ] {
            tree.slots[0].as_mut().unwrap().tag_flags = flag;
            let src = AuditSource { tree: &tree, bundles: &[] };
            assert_eq!(src.tag_flags(0), flag);
            assert_eq!(src.tag(0), name);
        }
    }

    #[test]
    fn m458_reset_full_session_cold_clears_all_containers() {
        let mut tree = SessionTree::new();
        tree.slots.push(None);
        tree.free_slots.push(4);
        tree.id_to_slot.insert(1, 0);
        tree.live_slots.push(0);
        tree.roots.push(0);
        tree.fixed_slots.push(0);
        tree.texts.insert(1, TextBundle::default());
        tree.free_text_refs.push(9);
        tree.dirty.insert(0);
        tree.force_output.insert(0);
        tree.subtree_cache.insert(0, Vec::new());
        reset_full_session_cold(&mut tree);
        assert!(tree.slots.is_empty());
        assert!(tree.free_slots.is_empty());
        assert!(tree.id_to_slot.is_empty());
        assert!(tree.live_slots.is_empty());
        assert!(tree.roots.is_empty());
        assert!(tree.fixed_slots.is_empty());
        assert!(tree.texts.is_empty());
        assert!(tree.free_text_refs.is_empty());
        assert!(tree.dirty.is_empty());
        assert!(tree.force_output.is_empty());
        assert!(tree.subtree_cache.is_empty());
    }

    #[test]
    fn m458_build_full_session_reset_matches_fresh_session() {
        let styles = typed_style_blob(&[
            (1, &[("display", "block"), ("width", "100px"), ("height", "20px")]),
            (2, &[("display", "block"), ("width", "60px"), ("height", "10px")]),
        ]);
        let (input_a, aux_a) = encode_nodes(&[
            NodeSpec { id: 1, parent_local: -1, style_id: 1, flags: 0, order: 0, text: Some("AA"), advances: Some(&[8.0, 8.0]), font_metrics: Some((14.0, 4.0, 20.0)), width: None },
            NodeSpec { id: 2, parent_local: 0, style_id: 2, flags: 0, order: 0, text: None, advances: None, font_metrics: None, width: None },
        ]);
        let (input_b, aux_b) = encode_nodes(&[
            NodeSpec { id: 7, parent_local: -1, style_id: 2, flags: 0, order: 0, text: Some("B"), advances: Some(&[9.0]), font_metrics: Some((14.0, 4.0, 20.0)), width: None },
        ]);
        let viewport = Viewport { width: 200.0, height: 100.0 };

        let mut fresh = SessionTree::new();
        register_styles(&mut fresh, &styles).unwrap();
        build_full_session(&mut fresh, 1, &input_b, &aux_b).unwrap();
        let mut fresh_out = Vec::new();
        let mut fresh_lines = Vec::new();
        fresh.layout_and_write(viewport.clone(), true, &mut fresh_out, &mut fresh_lines).unwrap();
        assert_eq!(fresh_out.len(), AUDIT_OUTPUT_STRIDE as usize);
        assert_eq!(fresh_lines.len(), AUDIT_LINE_STRIDE as usize);

        let mut reused = SessionTree::new();
        register_styles(&mut reused, &styles).unwrap();
        build_full_session(&mut reused, 2, &input_a, &aux_a).unwrap();
        let mut out_a = Vec::new();
        let mut lines_a = Vec::new();
        reused.layout_and_write(viewport.clone(), true, &mut out_a, &mut lines_a).unwrap();
        assert_eq!(out_a.len(), 2 * AUDIT_OUTPUT_STRIDE as usize);
        assert_eq!(lines_a.len(), AUDIT_LINE_STRIDE as usize);
        assert_eq!(reused.texts.len(), 2);

        build_full_session(&mut reused, 1, &input_b, &aux_b).unwrap();
        let mut out_b = Vec::new();
        let mut lines_b = Vec::new();
        reused.layout_and_write(viewport, true, &mut out_b, &mut lines_b).unwrap();
        assert_eq!(out_b, fresh_out, "FULL rebuild over a populated session must match a fresh session bit-for-bit");
        assert_eq!(lines_b, fresh_lines, "line rows must match a fresh session bit-for-bit");
        assert_eq!(reused.slots.len(), 1);
        assert_eq!(reused.live_slots, vec![0]);
        assert_eq!(reused.roots, vec![0]);
        assert_eq!(reused.id_to_slot.len(), 1);
        assert_eq!(reused.texts.len(), 1);
        assert_eq!(reused.next_text_ref, 1, "text refs restart after reset");
    }

    const M522_ADV_AA_BB_CC: [f32; 8] = [10.0, 10.0, 8.0, 10.0, 10.0, 8.0, 10.0, 10.0];

    #[test]
    fn m522_line_rows_wrapped_latin_cjk_and_field_correctness() {
        assert_eq!(audit_line_output_stride(), 8);
        assert_eq!(AUDIT_LINE_STRIDE, 8);
        assert_eq!(audit_line_output_count(), 0, "line buffer starts empty");
        assert!(!audit_line_output_ptr().is_null());
        let styles = typed_style_blob(&[
            (1, &[("display", "block"), ("width", "50px"), ("fontSize", "14px"), ("lineHeight", "20px")]),
            (2, &[("display", "block"), ("width", "25px"), ("fontSize", "14px"), ("lineHeight", "20px")]),
        ]);
        let (input, aux) = encode_nodes(&[
            NodeSpec { id: 30, parent_local: -1, style_id: 1, flags: 0, order: 0, text: Some("aa bb cc"), advances: Some(&M522_ADV_AA_BB_CC), font_metrics: Some((14.0, 4.0, 0.0)), width: None },
            NodeSpec { id: 40, parent_local: -1, style_id: 2, flags: 0, order: 1, text: Some("中文测试换行"), advances: Some(&[10.0; 6]), font_metrics: Some((14.0, 4.0, 0.0)), width: None },
        ]);
        let sid = 8952201u32;
        assert_eq!(
            local_step_for_tests(sid, AUDIT_STEP_FULL, 2, 400.0, 300.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        let lines = line_rows();
        assert_eq!(lines.len(), 5, "2 latin lines + 3 CJK lines, got {:?}", lines);
        assert_eq!(audit_line_output_count(), 5);
        assert_eq!(LINE_OUTPUT_BUF.with(|l| l.borrow().len()), 5 * AUDIT_LINE_STRIDE as usize);
        assert_eq!(audit_box_count(), 2);

        // Latin node 30: "aa bb cc" at 50px -> "aa bb" (0..5, 48px) then "cc" (6..8, 20px).
        let l0 = lines[0];
        assert_eq!(l0[AUDIT_LINE_NODE_ID], 30.0);
        assert_eq!(l0[AUDIT_LINE_INDEX], 0.0);
        assert_eq!(l0[AUDIT_LINE_START], 0.0);
        assert_eq!(l0[AUDIT_LINE_END], 5.0);
        assert_eq!(l0[AUDIT_LINE_WIDTH], 48.0);
        assert_eq!(l0[AUDIT_LINE_FLAGS] as u32, AUDIT_LINE_FLAG_FIRST);
        let l1 = lines[1];
        assert_eq!(l1[AUDIT_LINE_NODE_ID], 30.0);
        assert_eq!(l1[AUDIT_LINE_INDEX], 1.0);
        assert_eq!(l1[AUDIT_LINE_START], 6.0);
        assert_eq!(l1[AUDIT_LINE_END], 8.0);
        assert_eq!(l1[AUDIT_LINE_WIDTH], 20.0);
        assert_eq!(l1[AUDIT_LINE_FLAGS] as u32, AUDIT_LINE_FLAG_LAST);
        assert!(l1[AUDIT_LINE_BASELINE_Y] > l0[AUDIT_LINE_BASELINE_Y], "wrapped baseline must advance");
        assert_eq!(l1[AUDIT_LINE_BASELINE_Y] - l0[AUDIT_LINE_BASELINE_Y], 20.0);

        // CJK node 40: 6 chars, 10px advance, 25px width -> 2 chars per line.
        let node40: Vec<_> = lines.iter().filter(|r| r[AUDIT_LINE_NODE_ID] == 40.0).collect();
        assert_eq!(node40.len(), 3);
        for (i, row) in node40.iter().enumerate() {
            assert_eq!(row[AUDIT_LINE_INDEX], i as f32, "line_index ascending");
            assert_eq!(row[AUDIT_LINE_START], (i * 2) as f32);
            assert_eq!(row[AUDIT_LINE_END], ((i + 1) * 2) as f32);
            assert_eq!(row[AUDIT_LINE_WIDTH], 20.0);
            let expected_flags = if i == 0 { AUDIT_LINE_FLAG_FIRST } else if i == 2 { AUDIT_LINE_FLAG_LAST } else { 0 };
            assert_eq!(row[AUDIT_LINE_FLAGS] as u32, expected_flags, "first/middle/last flags at line {}", i);
            if i > 0 {
                assert!(row[AUDIT_LINE_BASELINE_Y] > node40[i - 1][AUDIT_LINE_BASELINE_Y]);
            }
        }

        // Row order: slot order (node 30 rows, then node 40 rows), line_index ascending.
        let ids: Vec<u32> = lines.iter().map(|r| r[AUDIT_LINE_NODE_ID] as u32).collect();
        assert_eq!(ids, vec![30, 30, 40, 40, 40]);

        // x/width within each node's box; first baseline equals the box baselineY column.
        let boxes = row_map();
        for row in &lines {
            let node = row[AUDIT_LINE_NODE_ID] as u32;
            let line_idx = row[AUDIT_LINE_INDEX] as usize;
            let bx = boxes[&node][AUDIT_OUT_X];
            let bw = boxes[&node][AUDIT_OUT_W];
            assert!(row[AUDIT_LINE_X] >= bx - 0.01, "line x {} before box x {}", row[AUDIT_LINE_X], bx);
            assert!(row[AUDIT_LINE_X] + row[AUDIT_LINE_WIDTH] <= bx + bw + 0.01, "line overflows box");
            if line_idx == 0 {
                assert_eq!(row[AUDIT_LINE_BASELINE_Y], boxes[&node][AUDIT_OUT_BASELINE_Y]);
            }
        }
        let box_lines: u32 = boxes.values().map(|b| b[AUDIT_OUT_LINE_COUNT] as u32).sum();
        assert_eq!(box_lines, 5, "box lineCount column matches exported row count");
        audit_session_free(sid);
    }

    #[test]
    fn m522_line_rows_single_line_and_empty_text() {
        let styles = typed_style_blob(&[
            (1, &[("display", "block"), ("width", "100px"), ("fontSize", "14px"), ("lineHeight", "20px")]),
        ]);
        let (input, aux) = encode_nodes(&[
            NodeSpec { id: 50, parent_local: -1, style_id: 1, flags: 0, order: 0, text: Some("hello"), advances: Some(&[10.0; 5]), font_metrics: Some((14.0, 4.0, 0.0)), width: None },
        ]);
        assert_eq!(
            local_step_for_tests(8952211, AUDIT_STEP_FULL, 1, 300.0, 200.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        let lines = line_rows();
        assert_eq!(lines.len(), 1);
        let row = lines[0];
        assert_eq!(row[AUDIT_LINE_NODE_ID], 50.0);
        assert_eq!(row[AUDIT_LINE_INDEX], 0.0);
        assert_eq!(row[AUDIT_LINE_START], 0.0);
        assert_eq!(row[AUDIT_LINE_END], 5.0);
        assert_eq!(row[AUDIT_LINE_WIDTH], 50.0);
        assert_eq!(row[AUDIT_LINE_FLAGS] as u32, AUDIT_LINE_FLAG_FIRST | AUDIT_LINE_FLAG_LAST, "single line is both first and last");
        audit_session_free(8952211);

        // Empty text (no text bundle) and empty-string text bundle both emit zero line rows.
        let (empty_input, empty_aux) = encode_nodes(&[
            NodeSpec { id: 51, parent_local: -1, style_id: 1, flags: 0, order: 0, text: None, advances: None, font_metrics: None, width: None },
            NodeSpec { id: 52, parent_local: -1, style_id: 1, flags: 0, order: 1, text: Some(""), advances: None, font_metrics: Some((14.0, 4.0, 0.0)), width: None },
        ]);
        assert_eq!(
            local_step_for_tests(8952212, AUDIT_STEP_FULL, 2, 300.0, 200.0, &empty_input, &styles, &empty_aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_box_count(), 2);
        assert_eq!(audit_line_output_count(), 0);
        assert!(line_rows().is_empty());
        assert_eq!(LINE_OUTPUT_BUF.with(|l| l.borrow().len()), 0);
        audit_session_free(8952212);
    }

    #[test]
    fn m522_line_rows_update_across_delta_steps() {
        let styles = typed_style_blob(&[
            (1, &[("display", "block"), ("width", "100px"), ("fontSize", "14px"), ("lineHeight", "20px")]),
        ]);
        let (input, aux) = encode_nodes(&[
            NodeSpec { id: 60, parent_local: -1, style_id: 1, flags: 0, order: 0, text: Some("aa bb cc"), advances: Some(&M522_ADV_AA_BB_CC), font_metrics: Some((14.0, 4.0, 0.0)), width: None },
        ]);
        let sid = 8952221u32;
        assert_eq!(
            local_step_for_tests(sid, AUDIT_STEP_FULL, 1, 400.0, 300.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        let init = line_rows();
        assert_eq!(init.len(), 1, "100px fits the whole string on one line");
        assert_eq!(init[0][AUDIT_LINE_START], 0.0);
        assert_eq!(init[0][AUDIT_LINE_END], 8.0);
        assert_eq!(init[0][AUDIT_LINE_FLAGS] as u32, AUDIT_LINE_FLAG_FIRST | AUDIT_LINE_FLAG_LAST);

        // Delta 1: SetStyle narrows the box to 48px -> wraps into 2 lines.
        let narrow_styles = typed_style_blob(&[
            (2, &[("display", "block"), ("width", "48px"), ("fontSize", "14px"), ("lineHeight", "20px")]),
        ]);
        let (delta1, _) = encode_nodes(&[
            NodeSpec { id: 60, parent_local: AUDIT_PARENT_UNCHANGED, style_id: 2, flags: AUDIT_NODE_FLAG_SET_STYLE | AUDIT_NODE_FLAG_KEEP_PARENT, order: 0, text: None, advances: None, font_metrics: None, width: None },
        ]);
        assert_eq!(
            local_step_for_tests(sid, AUDIT_STEP_DELTA, 1, 400.0, 300.0, &delta1, &narrow_styles, &[]),
            AUDIT_STATUS_OK
        );
        let wrapped = line_rows();
        assert_eq!(wrapped.len(), 2, "narrow delta must replace line rows, got {:?}", wrapped);
        assert_eq!(audit_line_output_count(), 2);
        assert_eq!((wrapped[0][AUDIT_LINE_START], wrapped[0][AUDIT_LINE_END], wrapped[0][AUDIT_LINE_WIDTH]), (0.0, 5.0, 48.0));
        assert_eq!((wrapped[1][AUDIT_LINE_START], wrapped[1][AUDIT_LINE_END], wrapped[1][AUDIT_LINE_WIDTH]), (6.0, 8.0, 20.0));
        assert_eq!(wrapped[0][AUDIT_LINE_FLAGS] as u32, AUDIT_LINE_FLAG_FIRST);
        assert_eq!(wrapped[1][AUDIT_LINE_FLAGS] as u32, AUDIT_LINE_FLAG_LAST);

        // Delta 2: SetText replaces "aa bb cc" with "abcd efgh" at 48px -> "abcd" / "efgh".
        let adv2 = [10.0f32, 10.0, 10.0, 10.0, 8.0, 10.0, 10.0, 10.0, 10.0];
        let (delta2, aux2) = encode_nodes(&[
            NodeSpec { id: 60, parent_local: AUDIT_PARENT_UNCHANGED, style_id: 2, flags: AUDIT_NODE_FLAG_SET_TEXT | AUDIT_NODE_FLAG_KEEP_PARENT, order: 0, text: Some("abcd efgh"), advances: Some(&adv2), font_metrics: Some((14.0, 4.0, 0.0)), width: None },
        ]);
        assert_eq!(
            local_step_for_tests(sid, AUDIT_STEP_DELTA, 1, 400.0, 300.0, &delta2, &[], &aux2),
            AUDIT_STATUS_OK
        );
        let updated = line_rows();
        assert_eq!(updated.len(), 2);
        assert_eq!((updated[0][AUDIT_LINE_START], updated[0][AUDIT_LINE_END], updated[0][AUDIT_LINE_WIDTH]), (0.0, 4.0, 40.0));
        assert_eq!((updated[1][AUDIT_LINE_START], updated[1][AUDIT_LINE_END], updated[1][AUDIT_LINE_WIDTH]), (5.0, 9.0, 40.0));
        assert!(updated[1][AUDIT_LINE_BASELINE_Y] > updated[0][AUDIT_LINE_BASELINE_Y]);

        // Delta 3: Repeat the identical SetText delta -> deterministic identical rows.
        let (repeat, aux2b) = encode_nodes(&[
            NodeSpec { id: 60, parent_local: AUDIT_PARENT_UNCHANGED, style_id: 2, flags: AUDIT_NODE_FLAG_SET_TEXT | AUDIT_NODE_FLAG_KEEP_PARENT, order: 0, text: Some("abcd efgh"), advances: Some(&adv2), font_metrics: Some((14.0, 4.0, 0.0)), width: None },
        ]);
        assert_eq!(
            local_step_for_tests(sid, AUDIT_STEP_DELTA, 1, 400.0, 300.0, &repeat, &[], &aux2b),
            AUDIT_STATUS_OK
        );
        assert_eq!(line_rows(), updated, "line rows are deterministic across identical delta frames");
        let _ = delta1;
        audit_session_free(sid);
    }

    #[test]
    fn m522_line_rows_clear_on_protocol_error_resync_and_invalid_viewport() {
        let styles = typed_style_blob(&[
            (1, &[("display", "block"), ("width", "50px"), ("fontSize", "14px"), ("lineHeight", "20px")]),
        ]);
        let (input, aux) = encode_nodes(&[
            NodeSpec { id: 70, parent_local: -1, style_id: 1, flags: 0, order: 0, text: Some("aa bb cc"), advances: Some(&M522_ADV_AA_BB_CC), font_metrics: Some((14.0, 4.0, 0.0)), width: None },
        ]);
        let sid = 8952231u32;
        assert_eq!(
            local_step_for_tests(sid, AUDIT_STEP_FULL, 1, 400.0, 300.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_line_output_count(), 2);

        // Unknown style id on SET_STYLE -> PROTOCOL_ERROR and line output cleared.
        let mut bad = input.clone();
        put_u32(&mut bad, AUDIT_NODE_OFF_STYLE_ID as usize, 999_999);
        put_u32(&mut bad, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_SET_STYLE | AUDIT_NODE_FLAG_KEEP_PARENT);
        assert_eq!(
            local_step_for_tests(sid, AUDIT_STEP_DELTA, 1, 400.0, 300.0, &bad, &[], &aux),
            AUDIT_STATUS_PROTOCOL_ERROR
        );
        assert_eq!(audit_box_count(), 0);
        assert_eq!(audit_line_output_count(), 0, "protocol error clears line count");
        assert_eq!(LINE_OUTPUT_BUF.with(|l| l.borrow().len()), 0, "protocol error clears line buffer");

        // Full recovers; then an unknown PARENT_BY_ID delta -> RESYNC and clearing again.
        assert_eq!(
            local_step_for_tests(sid, AUDIT_STEP_FULL, 1, 400.0, 300.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_line_output_count(), 2, "Full recovery repopulates line rows");
        let (mut resync, _) = encode_nodes(&[
            NodeSpec { id: 71, parent_local: AUDIT_PARENT_UNCHANGED, style_id: 1, flags: AUDIT_NODE_FLAG_IS_NEW | AUDIT_NODE_FLAG_PARENT_BY_ID, order: 0, text: None, advances: None, font_metrics: None, width: None },
        ]);
        put_u32(&mut resync, AUDIT_NODE_OFF_PARENT_NODE_ID as usize, 999_999);
        assert_eq!(
            local_step_for_tests(sid, AUDIT_STEP_DELTA, 1, 400.0, 300.0, &resync, &[], &aux),
            AUDIT_STATUS_RESYNC
        );
        assert_eq!(audit_line_output_count(), 0, "RESYNC clears line count");
        assert_eq!(LINE_OUTPUT_BUF.with(|l| l.borrow().len()), 0);

        // Recover once more, then invalid viewport on the exported audit_step clears lines.
        assert_eq!(
            local_step_for_tests(sid, AUDIT_STEP_FULL, 1, 400.0, 300.0, &input, &styles, &aux),
            AUDIT_STATUS_OK
        );
        assert_eq!(audit_line_output_count(), 2);
        assert_eq!(audit_step(sid, AUDIT_STEP_FULL, 1, 0.0, 300.0), 2);
        assert_eq!(audit_line_output_count(), 0);
        assert_eq!(LINE_OUTPUT_BUF.with(|l| l.borrow().len()), 0);
        assert_eq!(audit_step(sid, AUDIT_STEP_FULL, 1, 400.0, f32::NAN), 2);
        assert_eq!(audit_line_output_count(), 0);
        audit_session_free(sid);
    }

    // ---- M1217 hardening tests (panic-safety / finite / bounds) ----

    fn m1217_font_metrics_bytes(bad_ascent: Option<f32>) -> Vec<u8> {
        // Wire shape from write_font_metrics_bytes, with one forged axis.
        let ascent = bad_ascent.unwrap_or(14.0);
        let mut aux = Vec::new();
        for f in [ascent, 4.0f32, ascent] { aux.extend_from_slice(&f.to_le_bytes()); }
        aux.push(1); aux.extend_from_slice(&20.0f32.to_le_bytes());
        for f in [ascent, 20.0f32] { aux.extend_from_slice(&f.to_le_bytes()); }
        aux.push(1); aux.extend_from_slice(&20.0f32.to_le_bytes());
        aux.push(1); aux.extend_from_slice(&ascent.to_le_bytes());
        aux
    }

    #[test]
    fn m1217_read_u32le_at_never_panics_on_truncated_buf() {
        assert_eq!(read_u32le_at(&[1, 2, 3, 4], 0), 0x0403_0201);
        assert_eq!(read_u32le_at(&[1, 2], 0), 0, "short buf yields 0, not a panic");
        assert_eq!(read_u32le_at(&[], 0), 0);
        assert_eq!(read_u32le_at(&[1, 2, 3, 4], 3), 0, "partial tail yields 0");
        assert_eq!(read_u32le_at(&[1, 2, 3, 4], usize::MAX - 1), 0, "near-MAX offset yields 0");
        assert_eq!(read_i32le_at(&[0xff, 0xff, 0xff, 0xff], 0), -1);
        assert_eq!(read_i32le_at(&[1], 0), 0);
    }

    #[test]
    fn m1217_validate_parent_chains_rejects_oob_parent_without_panic() {
        assert!(validate_parent_chains(&[u32::MAX, 0]).is_ok());
        assert!(validate_parent_chains(&[5]).is_err(), "parent index 5 in a 1-node slice must Err, not panic");
        assert!(validate_parent_chains(&[u32::MAX, 99]).is_err());
        assert!(validate_parent_chains(&[1, 0]).is_err(), "2-cycle still rejected");
        assert!(validate_parent_chains(&[]).is_ok());
    }

    #[test]
    fn m1217_slot_sort_key_and_source_accessors_tolerate_stale_indices() {
        let mut tree = SessionTree::new();
        tree.slots.push(m337_sort_slot(7, 42));
        tree.slots.push(None);
        assert_eq!(slot_sort_key(&tree.slots, 0), (7, 42));
        assert_eq!(slot_sort_key(&tree.slots, 1), (0, 0), "empty slot sorts neutral, no panic");
        assert_eq!(slot_sort_key(&tree.slots, 999), (0, 0), "stale index sorts neutral, no panic");
        let src = AuditSource { tree: &tree, bundles: &[] };
        assert_eq!(src.col_span(999), 1);
        assert_eq!(src.row_span(999), 1);
        assert_eq!(src.style_index(999), 0);
        assert_eq!(src.parent(999), None);
        assert_eq!(src.children(999).len(), 0);
        assert_eq!(src.tag_flags(999), 0);
        assert_eq!(src.intrinsic(999), None);
        assert!(!src.transform_containing_block(999));
        assert_eq!(src.first_line_style_index(999), None);
    }

    #[test]
    fn m1217_source_sanitizes_intrinsic_and_bounds_spans() {
        let mut tree = SessionTree::new();
        let mut slot = m337_sort_slot(0, 1).unwrap();
        slot.intrinsic = Some([300.0, 150.0]);
        slot.col_span = usize::MAX;
        slot.row_span = 0;
        tree.slots.push(Some(slot));
        {
            let src = AuditSource { tree: &tree, bundles: &[] };
            assert_eq!(src.intrinsic(0), Some([300.0, 150.0]));
            assert_eq!(src.col_span(0), MAX_TABLE_SPAN, "span capped at MAX_TABLE_SPAN");
            assert_eq!(src.row_span(0), 1, "span 0 floors to 1");
        }
        tree.slots[0].as_mut().unwrap().intrinsic = Some([f32::NAN, 10.0]);
        {
            let src = AuditSource { tree: &tree, bundles: &[] };
            assert_eq!(src.intrinsic(0), None, "NaN intrinsic dropped at source boundary");
        }
        tree.slots[0].as_mut().unwrap().intrinsic = Some([-5.0, 10.0]);
        {
            let src = AuditSource { tree: &tree, bundles: &[] };
            assert_eq!(src.intrinsic(0), None, "negative intrinsic dropped at source boundary");
        }
    }

    #[test]
    fn m1217_finite_f32le_rejects_nan_and_inf() {
        let mut ok = Vec::new();
        ok.extend_from_slice(&14.0f32.to_le_bytes());
        ok.extend_from_slice(&(-0.0f32).to_le_bytes());
        let mut r = ByteReader::new(&ok);
        assert_eq!(r.finite_f32le().unwrap(), 14.0);
        assert_eq!(r.finite_f32le().unwrap().to_bits(), (-0.0f32).to_bits(), "-0.0 is finite and kept bit-exact");

        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let bytes = bad.to_le_bytes();
            let mut br = ByteReader::new(&bytes);
            assert!(br.finite_f32le().is_err(), "finite_f32le must reject {bad}");
        }

        let nan_metrics = m1217_font_metrics_bytes(Some(f32::NAN));
        assert!(
            read_font_metrics_from(&mut ByteReader::new(&nan_metrics)).is_err(),
            "NaN font-metrics ascent must be PROTOCOL_ERROR-class Err"
        );
        let good_metrics = m1217_font_metrics_bytes(None);
        assert!(read_font_metrics_from(&mut ByteReader::new(&good_metrics)).is_ok());

        // opt_f32_array / advances path rejects a forged Inf advance.
        let mut arr = vec![1u8]; // present
        write_varint(&mut arr, 2);
        arr.extend_from_slice(&10.0f32.to_le_bytes());
        arr.extend_from_slice(&f32::INFINITY.to_le_bytes());
        assert!(ByteReader::new(&arr).opt_f32_array().is_err(), "Inf advance must be rejected");
    }

    #[test]
    fn m1217_decode_inline_text_fields_rejects_huge_text_offset() {
        // text present=false, offset present=true with a forged huge varint,
        // advances present=false.
        let mut bytes = vec![0u8, 1u8];
        write_varint(&mut bytes, 999_999_999);
        bytes.push(0);
        assert!(
            decode_inline_text_fields(&mut ByteReader::new(&bytes)).is_err(),
            "textOffset above MAX_TEXT_OFFSET must Err"
        );
        let mut ok_bytes = vec![0u8, 1u8];
        write_varint(&mut ok_bytes, 5);
        ok_bytes.push(0);
        let (_, off, _) = decode_inline_text_fields(&mut ByteReader::new(&ok_bytes)).unwrap();
        assert_eq!(off, Some(5));
    }

    #[test]
    fn m1217_byte_reader_take_and_varint_stay_in_bounds() {
        let data = [1u8, 2, 3, 4, 5];
        let mut r = ByteReader::new(&data);
        assert_eq!(r.take(5).unwrap().len(), 5);
        assert_eq!(r.remaining(), 0);
        assert!(r.take(1).is_err(), "over-take errors, never panics");
        let mut r2 = ByteReader::new(&data);
        assert!(r2.take(usize::MAX).is_err());

        // varint: 5-byte ceiling guards exist already; verify round-trip
        // and that an overlong/truncated stream errs without panic.
        let mut enc = Vec::new();
        write_varint(&mut enc, 300);
        assert_eq!(ByteReader::new(&enc).varint().unwrap(), 300);
        let trunc = [0x80u8, 0x80];
        assert!(ByteReader::new(&trunc).varint().is_err(), "truncated varint errs");
        let overlong = [0xffu8, 0xff, 0xff, 0xff, 0xff, 0x01];
        assert!(ByteReader::new(&overlong).varint().is_err(), "6th byte / oversized 5th byte errs");
    }

    #[test]
    fn m1217_ensure_capacity_caps_forged_huge_request() {
        // A u32::MAX request must not abort with a multi-GiB resize.
        let p = audit_input_ensure_capacity(u32::MAX);
        assert!(!p.is_null());
        assert!(
            audit_input_capacity() <= MAX_BUFFER_BYTES as u32,
            "capacity capped at MAX_BUFFER_BYTES, got {}",
            audit_input_capacity()
        );
        // Normal requests still grow exactly as before.
        let p2 = audit_input_ensure_capacity(1024);
        assert!(!p2.is_null());
        assert!(audit_input_capacity() >= 1024);
    }

    #[test]
    fn m1217_full_and_delta_reject_nonfinite_intrinsic_without_poisoning_boxes() {
        // Full with a NaN intrinsic must still lay out (intrinsic dropped)
        // and every emitted box coordinate must stay finite.
        let styles = typed_style_blob(&[
            (1, &[("display", "block"), ("width", "100px"), ("height", "40px")]),
        ]);
        let (mut input, aux) = encode_nodes(&[
            NodeSpec { id: 9191, parent_local: -1, style_id: 1, flags: 0, order: 0, text: None, advances: None, font_metrics: None, width: None },
        ]);
        put_u32(&mut input, AUDIT_NODE_OFF_FLAGS as usize, AUDIT_NODE_FLAG_HAS_INTRINSIC);
        put_f32(&mut input, AUDIT_NODE_OFF_INTRINSIC_W as usize, f32::NAN);
        put_f32(&mut input, AUDIT_NODE_OFF_INTRINSIC_H as usize, f32::INFINITY);
        let sid = 8966101u32;
        assert_eq!(
            local_step_for_tests(sid, AUDIT_STEP_FULL, 1, 300.0, 200.0, &input, &styles, &aux),
            AUDIT_STATUS_OK,
            "Full with forged intrinsic must not trap"
        );
        for row in row_map().values() {
            assert!(row.iter().all(|v| v.is_finite()), "no NaN/Inf may reach box output: {row:?}");
        }
        audit_session_free(sid);
    }

    #[test]
    fn m1217_oversize_viewport_rejected_at_abi_boundary() {
        let (input, styles, aux) = flex_fixture();
        for w in [1e30f32, f32::INFINITY] {
            assert_eq!(
                local_step_for_tests(8966102, AUDIT_STEP_FULL, 3, w, 100.0, &input, &styles, &aux),
                AUDIT_STATUS_PROTOCOL_ERROR,
                "step_on_input must reject viewport width {w}"
            );
            assert_eq!(audit_session_new(8966102, w, 100.0, 1.0), 2);
        }
        assert_eq!(
            local_step_for_tests(8966102, AUDIT_STEP_FULL, 3, 300.0, 100.0, &input, &styles, &aux),
            AUDIT_STATUS_OK,
            "valid viewport still works after rejections"
        );
        audit_session_free(8966102);
    }

    #[test]
    fn m1217_full_with_huge_table_span_is_bounded_not_fatal() {
        let styles = typed_style_blob(&[
            (1, &[("display", "block"), ("width", "100px")]),
            (2, &[("display", "block"), ("width", "100px"), ("height", "10px")]),
        ]);
        let (mut input, aux) = encode_nodes(&[
            NodeSpec { id: 9201, parent_local: -1, style_id: 1, flags: 0, order: 0, text: None, advances: None, font_metrics: None, width: None },
            NodeSpec { id: 9202, parent_local: 0, style_id: 2, flags: 0, order: 0, text: None, advances: None, font_metrics: None, width: None },
        ]);
        let base = AUDIT_NODE_STRIDE as usize;
        put_u32(&mut input, base + AUDIT_NODE_OFF_COL_SPAN as usize, u32::MAX);
        put_u32(&mut input, base + AUDIT_NODE_OFF_ROW_SPAN as usize, u32::MAX);
        let sid = 8966103u32;
        assert_eq!(
            local_step_for_tests(sid, AUDIT_STEP_FULL, 2, 300.0, 200.0, &input, &styles, &aux),
            AUDIT_STATUS_OK,
            "huge spans clamp to MAX_TABLE_SPAN instead of allocating GiBs"
        );
        let (cs, rs) = SESSIONS.with(|s| {
            let borrowed = s.borrow();
            let tree = borrowed.get(&sid).unwrap();
            let node = tree.slots[1].as_ref().unwrap();
            (node.col_span, node.row_span)
        });
        assert_eq!((cs, rs), (MAX_TABLE_SPAN, MAX_TABLE_SPAN));
        audit_session_free(sid);
    }
}
