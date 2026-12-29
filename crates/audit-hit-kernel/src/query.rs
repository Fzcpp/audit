//! Hit-test traversal ported from the M194 canonical JS oracle
//! (`src/air-input/hit-test.mjs`, `runHitTest`).
//!
//! The traversal shares one code path for the single-topmost result
//! (`collectAll = false`: one hit + ancestor path) and the full hit list
//! (`collectAll = true`: every hit topmost-first, deduplicated, text hits
//! merged into their parent element), matching `hitTestDocument` and
//! `collectHitElementsAtPoint`.

use std::cmp::Ordering;

use crate::geometry::{
    axis_clip_intersect, clip_contains_point, compare_stack_keys, intersect_rects,
    point_in_rounded_rect, scale_corner_radii_for_overlap, transform_rect_aabb, Radii, Rect,
};
use crate::hit1::{HitScene, NodeView};
use crate::transform::{
    compute_own_transform, local_compose_of, local_matrix_for_children, LocalTransform,
    OwnTransform,
};
use crate::{
    HIT1_AUX_NONE, MAX_CHAIN_DEPTH, MAX_VISITED, NODE_KIND_DOCUMENT, NODE_KIND_ELEMENT,
    NODE_KIND_TEXT,
};

/// Outcome of one hit test.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HitTestResult {
    /// Node row indices, topmost-first. Single mode holds at most one row;
    /// collectAll mode holds every hit (text hits resolved to their parent
    /// element), deduplicated.
    pub hits: Vec<u32>,
    /// Element ancestor chain root..topmost hit (element rows only; text,
    /// comment and document rows are excluded), computed for the topmost hit
    /// in both modes. Empty when there is no hit.
    pub path: Vec<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Candidate {
    node: u32,
    order: i64,
}

#[derive(Clone, Debug)]
struct KeyedCandidate {
    node: u32,
    key: Vec<i64>,
    order: i64,
}

#[derive(Clone, Debug)]
struct Ctx {
    base_key: Vec<i64>,
    parent_key: Vec<i64>,
    parent_order: i64,
    eff_visibility_hidden: bool,
    eff_pointer_none: bool,
    has_transformed_ancestor: bool,
    parent_element: Option<u32>,
    parent_raw_style: u32,
    parent_transform: Option<LocalTransform>,
    ctx_local: Option<LocalTransform>,
    parent_is_flex_grid: bool,
}

impl Ctx {
    fn root() -> Ctx {
        Ctx {
            base_key: Vec::new(),
            parent_key: Vec::new(),
            parent_order: 0,
            eff_visibility_hidden: false,
            eff_pointer_none: false,
            has_transformed_ancestor: false,
            parent_element: None,
            parent_raw_style: HIT1_AUX_NONE,
            parent_transform: None,
            ctx_local: None,
            parent_is_flex_grid: false,
        }
    }
}

struct RunState<'a> {
    scene: &'a HitScene,
    x: f64,
    y: f64,
    collect_all: bool,
    order: i64,
    visited: u64,
    best: Option<(Candidate, Vec<i64>)>,
    candidates: Vec<KeyedCandidate>,
}

fn apply_shift(rect: &Rect, shift: Option<[f64; 2]>) -> Rect {
    match shift {
        Some([bx, by]) => Rect {
            x: rect.x - bx,
            y: rect.y - by,
            w: rect.w,
            h: rect.h,
        },
        None => *rect,
    }
}

fn radii_for_node(view: &NodeView, primary_box: Option<&Rect>) -> Option<Radii> {
    let box_rect = primary_box?;
    if !view.has_style || !(box_rect.w > 0.0) || !(box_rect.h > 0.0) {
        return None;
    }
    let r = view.radius;
    if !r.iter().any(|&v| v > 0.0) {
        return None;
    }
    let pairs: Radii = [
        [r[0], r[0]],
        [r[1], r[1]],
        [r[2], r[2]],
        [r[3], r[3]],
    ];
    scale_corner_radii_for_overlap(&pairs, box_rect.w, box_rect.h)
}

fn point_in_box(
    box_rect: &Rect,
    transform: Option<&LocalTransform>,
    radii: Option<&Radii>,
    x: f64,
    y: f64,
) -> bool {
    if let Some(t) = transform {
        let Some(inv) = t.inverse else {
            return false;
        };
        let px = inv[0] * x + inv[2] * y + inv[4];
        let py = inv[1] * x + inv[3] * y + inv[5];
        if px < box_rect.x
            || px >= box_rect.x + box_rect.w
            || py < box_rect.y
            || py >= box_rect.y + box_rect.h
        {
            return false;
        }
        return match radii {
            None => true,
            Some(r) => point_in_rounded_rect(px, py, box_rect, r),
        };
    }
    if x < box_rect.x
        || x >= box_rect.x + box_rect.w
        || y < box_rect.y
        || y >= box_rect.y + box_rect.h
    {
        return false;
    }
    match radii {
        None => true,
        Some(r) => point_in_rounded_rect(x, y, box_rect, r),
    }
}

#[allow(clippy::too_many_arguments)]
fn point_in_boxes(
    scene: &HitScene,
    box_start: usize,
    box_end: usize,
    shift: Option<[f64; 2]>,
    transform: Option<&LocalTransform>,
    radii: Option<&Radii>,
    x: f64,
    y: f64,
) -> bool {
    for box_row in &scene.boxes[box_start..box_end] {
        let rect = apply_shift(&box_row.rect(), shift);
        if point_in_box(&rect, transform, radii, x, y) {
            return true;
        }
    }
    false
}

impl<'a> RunState<'a> {
    fn consider(&mut self, node: u32, key: Vec<i64>, order: i64) {
        if self.collect_all {
            self.candidates.push(KeyedCandidate {
                node,
                key: key.clone(),
                order,
            });
        }
        match &self.best {
            None => self.best = Some((Candidate { node, order }, key)),
            Some((best, best_key)) => {
                let cmp = compare_stack_keys(&key, best_key);
                if cmp > 0 || (cmp == 0 && order > best.order) {
                    self.best = Some((Candidate { node, order }, key));
                }
            }
        }
    }

    fn visit_children(
        &mut self,
        node: u32,
        ctx: &Ctx,
        depth: u32,
        inherited_clip: Option<Rect>,
        overflow_clip: Option<Rect>,
        cb_overflow_clip: Option<Rect>,
    ) {
        let scene = self.scene;
        let n = scene.nodes[node as usize];
        for k in 0..n.child_count as usize {
            let child = scene.children[n.child_start as usize + k];
            self.visit(
                child,
                ctx,
                depth + 1,
                inherited_clip,
                overflow_clip,
                cb_overflow_clip,
            );
        }
    }

    fn visit(
        &mut self,
        node: u32,
        ctx: &Ctx,
        depth: u32,
        inherited_clip: Option<Rect>,
        overflow_clip: Option<Rect>,
        cb_overflow_clip: Option<Rect>,
    ) {
        if depth > MAX_CHAIN_DEPTH {
            return;
        }
        self.visited += 1;
        if self.visited > MAX_VISITED {
            return;
        }
        let kind = self.scene.nodes[node as usize].kind as u32;
        match kind {
            NODE_KIND_ELEMENT => self.visit_element(
                node,
                ctx,
                depth,
                inherited_clip,
                overflow_clip,
                cb_overflow_clip,
            ),
            NODE_KIND_TEXT => {
                self.visit_text(node, ctx, inherited_clip, overflow_clip);
            }
            NODE_KIND_DOCUMENT => self.visit_children(
                node,
                ctx,
                depth,
                inherited_clip,
                overflow_clip,
                cb_overflow_clip,
            ),
            _ => {}
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn visit_element(
        &mut self,
        node: u32,
        ctx: &Ctx,
        depth: u32,
        inherited_clip: Option<Rect>,
        overflow_clip: Option<Rect>,
        cb_overflow_clip: Option<Rect>,
    ) {
        let scene = self.scene;
        let idx = node as usize;
        let n = scene.nodes[idx];
        let view = scene.views[idx];

        // display:none prunes the subtree; [hidden]/hidden-input prune only
        // when display is not explicitly specified; display:contents skips
        // the wrapper itself and traverses children with the unchanged ctx.
        if view.display_none {
            return;
        }
        if !view.display_specified && (view.hidden_attr || view.hidden_input) {
            return;
        }
        if view.display_contents {
            self.visit_children(node, ctx, depth, inherited_clip, overflow_clip, cb_overflow_clip);
            return;
        }

        self.order += 1;
        let my_order = self.order;

        // z-index applicability: explicit static ignores z-index except for
        // flex/grid items (own flex/grid display or a flex/grid parent).
        let z_applies_base = view.position != 1 || view.display_flex_grid;
        let base_z = if z_applies_base { view.z_index } else { 0 };
        let z_applies = z_applies_base || ctx.parent_is_flex_grid;
        let effective_z = if z_applies { view.z_index } else { 0 };
        let base_context =
            base_z != 0 || view.opacity < 1.0 || view.transform_ctx || view.isolation;
        let forms_context = base_context || effective_z != 0;

        let (key, child_base_key) = if forms_context {
            let layer: i64 = if effective_z < 0 {
                0
            } else if effective_z > 0 {
                2
            } else {
                1
            };
            let mut k = ctx.base_key.clone();
            k.push(layer);
            k.push(effective_z as i64);
            k.push(my_order);
            (k.clone(), k)
        } else {
            let mut k = ctx.base_key.clone();
            k.push(1);
            k.push(0);
            k.push(my_order);
            (k, ctx.base_key.clone())
        };

        let has_box = n.box_count > 0;
        let box_start = n.box_start as usize;
        let box_end = box_start + n.box_count as usize;
        let primary_box = if has_box {
            Some(scene.boxes[box_start].rect())
        } else {
            None
        };
        let own: Option<OwnTransform> = if has_box && view.has_transform_row {
            let row = &scene.transforms[n.transform_row as usize];
            compute_own_transform(row, primary_box.as_ref().unwrap())
        } else {
            None
        };
        let shift: Option<[f64; 2]> = if has_box && view.has_transform_row {
            scene.transforms[n.transform_row as usize].baked_shift
        } else {
            None
        };
        let transform = local_compose_of(ctx.ctx_local, own);

        // Own clipRect: transform four corners to an AABB, intersect with the
        // inherited clip and reject when the point falls outside.
        let mut clip = inherited_clip;
        if let Some(own_clip_rect) = scene.primary_clip[idx] {
            let own_clip =
                transform_rect_aabb(&own_clip_rect, transform.as_ref().and_then(|t| t.matrix.as_ref()));
            let Some(own_clip) = own_clip else {
                return;
            };
            clip = match clip {
                Some(c) => match intersect_rects(&c, &own_clip) {
                    Some(x) => Some(x),
                    None => return,
                },
                None => Some(own_clip),
            };
            let Some(c) = clip else {
                return;
            };
            if !clip_contains_point(&c, self.x, self.y) {
                return;
            }
        }

        // Overflow clipping escape: absolute descendants use the containing
        // block clip (cbOverflowClip); fixed descendants escape when no
        // transformed ancestor exists.
        let own_position = view.position;
        let mut inherited_overflow = overflow_clip;
        if own_position == 3 {
            inherited_overflow = cb_overflow_clip;
        } else if own_position == 4 && !ctx.has_transformed_ancestor {
            inherited_overflow = None;
        }

        let (eff_vis, eff_ptr) = if view.has_style {
            (view.visibility_hidden, view.pointer_events_none)
        } else {
            (ctx.eff_visibility_hidden, ctx.eff_pointer_none)
        };

        let radii = radii_for_node(&view, primary_box.as_ref());
        if has_box
            && !eff_vis
            && !eff_ptr
            && inherited_overflow.map_or(true, |r| clip_contains_point(&r, self.x, self.y))
            && point_in_boxes(
                scene,
                box_start,
                box_end,
                shift,
                transform.as_ref(),
                radii.as_ref(),
                self.x,
                self.y,
            )
        {
            self.consider(node, key.clone(), my_order);
        }

        let child_count = n.child_count as usize;
        if child_count == 0 {
            return;
        }
        let clip_x = view.overflow_clip_x;
        let clip_y = view.overflow_clip_y;
        let mut child_overflow = inherited_overflow;
        let is_positioned = matches!(own_position, 2 | 3 | 4 | 5);
        let reset_cb = if is_positioned {
            inherited_overflow
        } else {
            cb_overflow_clip
        };
        let mut child_cb_overflow = reset_cb;
        if (clip_x || clip_y) && has_box {
            let primary = apply_shift(primary_box.as_ref().unwrap(), shift);
            let anc_rect = match &transform {
                Some(t) => transform_rect_aabb(&primary, t.matrix.as_ref()),
                None => Some(primary),
            };
            if let Some(anc_rect) = anc_rect {
                child_overflow = axis_clip_intersect(inherited_overflow, &anc_rect, clip_x, clip_y);
                if is_positioned {
                    child_cb_overflow = axis_clip_intersect(reset_cb, &anc_rect, clip_x, clip_y);
                }
            }
        }
        let child_local_chain = if own.as_ref().map_or(false, |o| o.composes_children) {
            local_matrix_for_children(ctx.ctx_local, own.as_ref())
        } else {
            ctx.ctx_local
        };
        let text_frame_transform = match own {
            Some(o) if !o.composes_children => transform,
            _ => child_local_chain,
        };
        let child_ctx = Ctx {
            base_key: child_base_key,
            parent_key: key,
            parent_order: my_order,
            eff_visibility_hidden: eff_vis,
            eff_pointer_none: eff_ptr,
            has_transformed_ancestor: ctx.has_transformed_ancestor
                || own.is_some()
                || ctx.ctx_local.is_some(),
            parent_element: Some(node),
            parent_raw_style: n.style_row,
            parent_transform: text_frame_transform,
            ctx_local: child_local_chain,
            parent_is_flex_grid: view.display_flex_grid,
        };
        for k in 0..child_count {
            let child = scene.children[n.child_start as usize + k];
            self.visit(
                child,
                &child_ctx,
                depth + 1,
                clip,
                child_overflow,
                child_cb_overflow,
            );
        }
    }

    fn visit_text(
        &mut self,
        node: u32,
        ctx: &Ctx,
        inherited_clip: Option<Rect>,
        overflow_clip: Option<Rect>,
    ) {
        let scene = self.scene;
        let idx = node as usize;
        let n = scene.nodes[idx];
        let view = scene.views[idx];
        if view.display_none {
            return;
        }
        if n.box_count == 0 {
            return;
        }
        let box_start = n.box_start as usize;
        let box_end = box_start + n.box_count as usize;
        let primary_box = scene.boxes[box_start].rect();

        let own_style_and_distinct = view.has_style && n.style_row != ctx.parent_raw_style;
        let own: Option<OwnTransform> = if own_style_and_distinct && view.has_transform_row {
            let row = &scene.transforms[n.transform_row as usize];
            compute_own_transform(row, &primary_box)
        } else {
            None
        };
        let own_used = own.is_some();
        // Baked shift belongs to the node's own transform row whenever that
        // row is used for the text node (its style row is distinct from the
        // parent's), even when the base matrix resolves to identity.
        let shift: Option<[f64; 2]> = if own_style_and_distinct && view.has_transform_row {
            scene.transforms[n.transform_row as usize].baked_shift
        } else {
            None
        };
        let transform = if own_used {
            local_compose_of(ctx.ctx_local, own)
        } else {
            ctx.ctx_local.or(ctx.parent_transform)
        };

        if let Some(own_clip_rect) = scene.primary_clip[idx] {
            let own_clip =
                transform_rect_aabb(&own_clip_rect, transform.as_ref().and_then(|t| t.matrix.as_ref()));
            let Some(own_clip) = own_clip else {
                return;
            };
            let clip = match inherited_clip {
                Some(c) => intersect_rects(&c, &own_clip),
                None => Some(own_clip),
            };
            let Some(clip) = clip else {
                return;
            };
            if !clip_contains_point(&clip, self.x, self.y) {
                return;
            }
        }

        let radii = radii_for_node(&view, Some(&primary_box));
        if !point_in_boxes(
            scene,
            box_start,
            box_end,
            shift,
            transform.as_ref(),
            radii.as_ref(),
            self.x,
            self.y,
        ) {
            return;
        }
        let eff_vis = if view.has_style {
            view.visibility_hidden
        } else {
            ctx.eff_visibility_hidden
        };
        if eff_vis {
            return;
        }
        let eff_ptr = if view.has_style {
            view.pointer_events_none
        } else {
            ctx.eff_pointer_none
        };
        if eff_ptr {
            return;
        }
        if let Some(oc) = overflow_clip {
            if !clip_contains_point(&oc, self.x, self.y) {
                return;
            }
        }
        if let Some(parent) = ctx.parent_element {
            self.consider(parent, ctx.parent_key.clone(), ctx.parent_order);
        }
    }

    fn finish(self) -> HitTestResult {
        if self.collect_all {
            let mut sorted = self.candidates;
            sorted.sort_by(|a, b| {
                let c = compare_stack_keys(&b.key, &a.key);
                if c != 0 {
                    return if c < 0 {
                        Ordering::Less
                    } else {
                        Ordering::Greater
                    };
                }
                let d = b.order - a.order;
                if d < 0 {
                    Ordering::Less
                } else if d > 0 {
                    Ordering::Greater
                } else {
                    Ordering::Equal
                }
            });
            let mut seen = vec![false; self.scene.nodes.len()];
            let mut hits: Vec<u32> = Vec::new();
            for c in sorted {
                let i = c.node as usize;
                if !seen[i] {
                    seen[i] = true;
                    hits.push(c.node);
                }
            }
            let path = hits
                .first()
                .map(|&h| compute_path(self.scene, h))
                .unwrap_or_default();
            HitTestResult { hits, path }
        } else {
            let hits = match self.best {
                Some((c, _)) => vec![c.node],
                None => Vec::new(),
            };
            let path = hits
                .first()
                .map(|&h| compute_path(self.scene, h))
                .unwrap_or_default();
            HitTestResult { hits, path }
        }
    }
}

/// Element ancestor chain outermost..target (text/comment/document rows are
/// never included, matching the JS `nodeType === 1` parent walk).
fn compute_path(scene: &HitScene, node: u32) -> Vec<u32> {
    let mut out: Vec<u32> = Vec::new();
    let mut cur = node;
    loop {
        let n = scene.nodes[cur as usize];
        if n.kind as u32 != NODE_KIND_ELEMENT {
            break;
        }
        out.push(cur);
        if n.parent < 0 {
            break;
        }
        cur = n.parent as u32;
    }
    out.reverse();
    out
}

/// Run the hit-test traversal at `(x, y)` (finite CSS px coordinates).
/// `collect_all` mirrors the `collectAll` flag: full topmost-first hit list;
/// otherwise the single topmost hit. The path is the topmost hit's element
/// ancestor chain in both modes.
pub fn hit_test(scene: &HitScene, x: f64, y: f64, collect_all: bool) -> HitTestResult {
    if !x.is_finite() || !y.is_finite() {
        return HitTestResult::default();
    }
    let mut state = RunState {
        scene,
        x,
        y,
        collect_all,
        order: 0,
        visited: 0,
        best: None,
        candidates: Vec::new(),
    };
    let root_ctx = Ctx::root();
    for &root in &scene.roots {
        state.visit(root, &root_ctx, 0, None, None, None);
    }
    state.finish()
}
