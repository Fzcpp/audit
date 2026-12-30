//! Hit-test semantics tests mirroring the M194 canonical JS oracle
//! (`src/air-input/hit-test.mjs`): display/hidden pruning, computed
//! pointer-events/visibility inheritance, clip/overflow containing-block
//! escape, transforms, rounded rects, multi-rect boxes, stacking keys,
//! text-to-element resolution, collectAll and path outputs.

mod support;

use audit_hit_kernel::hit1::{decode_scene, HitScene};
use audit_hit_kernel::query::hit_test;
use audit_hit_kernel::*;
use support::*;

fn scene_of(built: &Built) -> HitScene {
    decode_scene(&built.words).expect("valid HIT1 scene")
}

fn hit(scene: &HitScene, x: f64, y: f64) -> Vec<u32> {
    hit_test(scene, x, y, false).hits
}

fn hit_all(scene: &HitScene, x: f64, y: f64) -> Vec<u32> {
    hit_test(scene, x, y, true).hits
}

fn path(scene: &HitScene, x: f64, y: f64) -> Vec<u32> {
    hit_test(scene, x, y, false).path
}

/// document(0) -> html(1) -> body(2) with computed style row 0; returns
/// builder with those three nodes added. Node indices start at 3.
fn doc_scene() -> (SceneBuilder, usize) {
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let doc = b.node(NodeSpec::document(1000));
    let html = b.node(NodeSpec::element(1).parent(doc).style(st));
    let body = b.node(NodeSpec::element(2).parent(html).style(st));
    (b, body)
}

#[test]
fn overlapping_siblings_child_above_parent_and_path() {
    let (mut b, body) = doc_scene();
    let st = 0usize;
    let back = b.node(NodeSpec::element(3).parent(body).style(st).box_rect(0.0, 0.0, 100.0, 100.0));
    let front = b.node(NodeSpec::element(4).parent(body).style(st).box_rect(50.0, 50.0, 100.0, 100.0));
    let sc = scene_of(&b.build());

    assert_eq!(hit(&sc, 60.0, 60.0), vec![front as u32]);
    assert_eq!(path(&sc, 60.0, 60.0), vec![1, 2, front as u32]);
    assert_eq!(hit_all(&sc, 60.0, 60.0), vec![front as u32, back as u32]);
    assert_eq!(hit(&sc, 10.0, 10.0), vec![back as u32]);

    // Child paints above parent; parent remains target outside child box.
    let (mut b, body) = doc_scene();
    let parent = b.node(NodeSpec::element(10).parent(body).style(st).box_rect(0.0, 0.0, 200.0, 200.0));
    let child = b.node(NodeSpec::element(11).parent(parent).style(st).box_rect(20.0, 20.0, 50.0, 50.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 30.0, 30.0), vec![child as u32]);
    assert_eq!(path(&sc, 30.0, 30.0), vec![1, 2, parent as u32, child as u32]);
    assert_eq!(hit(&sc, 150.0, 150.0), vec![parent as u32]);
}

#[test]
fn z_index_stack_keys_and_stacking_context_isolation() {
    let (mut b, body) = doc_scene();
    let row_z1 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = 1;
        s
    });
    let row_z5 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = 5;
        s
    });
    b.node(NodeSpec::element(3).parent(body).style(row_z5).box_rect(0.0, 0.0, 100.0, 100.0));
    b.node(NodeSpec::element(4).parent(body).style(row_z1).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![3], "z=5 wins over later z=1");

    let (mut b, body) = doc_scene();
    let row_z5 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = 5;
        s
    });
    let row_z1 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = 1;
        s
    });
    b.node(NodeSpec::element(3).parent(body).style(row_z5).box_rect(0.0, 0.0, 100.0, 100.0));
    b.node(NodeSpec::element(4).parent(body).style(row_z1).box_rect(0.0, 0.0, 100.0, 100.0));
    let third = b.node(NodeSpec::element(5).parent(body).style(row_z5).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![third as u32], "equal z ties by DOM order");

    // Stacking context isolation: parent z=5 subtree stays above sibling z=4;
    // sibling z=6 wins.
    let (mut b, body) = doc_scene();
    let row_z5 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = 5;
        s
    });
    let row_z4 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = 4;
        s
    });
    let row_plain = b.style(StyleSpec::computed());
    let ctx = b.node(NodeSpec::element(3).parent(body).style(row_z5).box_rect(0.0, 0.0, 200.0, 200.0));
    let kid = b.node(NodeSpec::element(4).parent(ctx).style(row_plain).box_rect(20.0, 20.0, 40.0, 40.0));
    let sib = b.node(NodeSpec::element(5).parent(body).style(row_z4).box_rect(0.0, 0.0, 200.0, 200.0));
    let built = b.build();
    let sc = scene_of(&built);
    assert_eq!(hit(&sc, 30.0, 30.0), vec![kid as u32]);
    let mut words = built.words.clone();
    // Switch sib to z=6.
    let off = built.style_word(row_z4, 82);
    words[off] = 6u32;
    let sc = scene_of(&Built { words, ..built });
    assert_eq!(hit(&sc, 30.0, 30.0), vec![sib as u32], "z=6 sibling beats z=5 context subtree");

    // Negative z paints below normal flow; positive z hoists out of a
    // non-context parent.
    let (mut b, body) = doc_scene();
    let row_plain = b.style(StyleSpec::computed());
    let row_neg = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = -1;
        s
    });
    let row_z10 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = 10;
        s
    });
    let row_z5 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = 5;
        s
    });
    let flow = b.node(NodeSpec::element(3).parent(body).style(row_plain).box_rect(0.0, 0.0, 100.0, 100.0));
    let neg = b.node(NodeSpec::element(4).parent(body).style(row_neg).box_rect(0.0, 0.0, 100.0, 100.0));
    let _ = neg;
    let wrap = b.node(NodeSpec::element(5).parent(body).style(row_plain).box_rect(300.0, 0.0, 100.0, 100.0));
    let hoist = b.node(NodeSpec::element(6).parent(wrap).style(row_z10).box_rect(310.0, 10.0, 30.0, 30.0));
    let mid = b.node(NodeSpec::element(7).parent(body).style(row_z5).box_rect(300.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![flow as u32], "negative z below flow");
    assert_eq!(hit(&sc, 315.0, 15.0), vec![hoist as u32]);
    assert_eq!(hit(&sc, 305.0, 5.0), vec![mid as u32]);

    // Opacity < 1 creates a stacking context that isolates the z=10 kid.
    let (mut b, body) = doc_scene();
    let row_ctx_opacity = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.opacity = 0.5;
        s
    });
    let row_z10 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = 10;
        s
    });
    let row_z5 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = 5;
        s
    });
    let ctx = b.node(NodeSpec::element(3).parent(body).style(row_ctx_opacity).box_rect(0.0, 0.0, 200.0, 200.0));
    b.node(NodeSpec::element(4).parent(ctx).style(row_z10).box_rect(0.0, 0.0, 100.0, 100.0));
    let sib = b.node(NodeSpec::element(5).parent(body).style(row_z5).box_rect(0.0, 0.0, 200.0, 200.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![sib as u32], "opacity context isolates z=10 kid");

    // Same structure without opacity: kid z=10 wins over sib z=5.
    let (mut b, body) = doc_scene();
    let row_plain = b.style(StyleSpec::computed());
    let row_z10 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = 10;
        s
    });
    let row_z5 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = 5;
        s
    });
    let ctx = b.node(NodeSpec::element(3).parent(body).style(row_plain).box_rect(0.0, 0.0, 200.0, 200.0));
    let kid = b.node(NodeSpec::element(4).parent(ctx).style(row_z10).box_rect(0.0, 0.0, 100.0, 100.0));
    b.node(NodeSpec::element(5).parent(body).style(row_z5).box_rect(0.0, 0.0, 200.0, 200.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![kid as u32]);

    // Isolation flag bit4 creates the same context.
    let built = {
        let mut b = SceneBuilder::new();
        let row_ctx_iso = b.style({
            let mut s = StyleSpec::computed();
            s.position = 2;
            s
        });
        let row_z10 = b.style({
            let mut s = StyleSpec::computed();
            s.position = 2;
            s.z_index = 10;
            s
        });
        let row_z5 = b.style({
            let mut s = StyleSpec::computed();
            s.position = 2;
            s.z_index = 5;
            s
        });
        let body = b.node(NodeSpec::element(1));
        let ctx = b.node(
            NodeSpec::element(2)
                .parent(body)
                .style(row_ctx_iso)
                .flags(NODE_FLAG_STACKING_ISOLATION)
                .box_rect(0.0, 0.0, 200.0, 200.0),
        );
        b.node(NodeSpec::element(3).parent(ctx).style(row_z10).box_rect(0.0, 0.0, 100.0, 100.0));
        let sib = b.node(NodeSpec::element(4).parent(body).style(row_z5).box_rect(0.0, 0.0, 200.0, 200.0));
        (b.build(), sib)
    };
    let sc = scene_of(&built.0);
    assert_eq!(hit(&sc, 10.0, 10.0), vec![built.1 as u32], "isolation flag isolates kid");

    // Transform stacking-context marker (flag bit5) even with identity row.
    let mut b = SceneBuilder::new();
    let row_plain = b.style(StyleSpec::computed());
    let row_z10 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = 10;
        s
    });
    let row_z5 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = 5;
        s
    });
    let ident = b.transform(TransformSpec::origin([1.0, 0.0, 0.0, 1.0, 0.0, 0.0]));
    let body = b.node(NodeSpec::element(1));
    let ctx = b.node(
        NodeSpec::element(2)
            .parent(body)
            .style(row_plain)
            .transform(ident)
            .flags(NODE_FLAG_STACKING_TRANSFORM)
            .box_rect(0.0, 0.0, 200.0, 200.0),
    );
    b.node(NodeSpec::element(3).parent(ctx).style(row_z10).box_rect(0.0, 0.0, 100.0, 100.0));
    let sib = b.node(NodeSpec::element(4).parent(body).style(row_z5).box_rect(0.0, 0.0, 200.0, 200.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![sib as u32], "transform flag context");

    // STYLE word 110 TRANSFORM_REF marker also forms a context.
    let mut b = SceneBuilder::new();
    let row_ref = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.transform_ref = 3;
        s
    });
    let row_z10 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = 10;
        s
    });
    let row_z5 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = 5;
        s
    });
    let body = b.node(NodeSpec::element(1));
    let ctx = b.node(NodeSpec::element(2).parent(body).style(row_ref).box_rect(0.0, 0.0, 200.0, 200.0));
    b.node(NodeSpec::element(3).parent(ctx).style(row_z10).box_rect(0.0, 0.0, 100.0, 100.0));
    let sib = b.node(NodeSpec::element(4).parent(body).style(row_z5).box_rect(0.0, 0.0, 200.0, 200.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![sib as u32], "word110 marker context");

    // Static position ignores z-index unless a flex/grid item or child of a
    // flex/grid container.
    let mut b = SceneBuilder::new();
    let row_static_z5 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 1;
        s.z_index = 5;
        s
    });
    let row_plain = b.style(StyleSpec::computed());
    let body = b.node(NodeSpec::element(1));
    b.node(NodeSpec::element(2).parent(body).style(row_static_z5).box_rect(0.0, 0.0, 100.0, 100.0));
    let later = b.node(NodeSpec::element(3).parent(body).style(row_plain).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![later as u32], "static z-index ignored");

    let mut b = SceneBuilder::new();
    let row_flex_z5 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 1;
        s.z_index = 5;
        s.display = 5; // flex: own flex/grid item exception
        s
    });
    let row_plain = b.style(StyleSpec::computed());
    let body = b.node(NodeSpec::element(1));
    let item = b.node(NodeSpec::element(2).parent(body).style(row_flex_z5).box_rect(0.0, 0.0, 100.0, 100.0));
    b.node(NodeSpec::element(3).parent(body).style(row_plain).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![item as u32], "static flex item z applies");

    let mut b = SceneBuilder::new();
    let row_flex_parent = b.style({
        let mut s = StyleSpec::computed();
        s.display = 7; // grid
        s
    });
    let row_static_z5 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 1;
        s.z_index = 5;
        s
    });
    let row_plain = b.style(StyleSpec::computed());
    let body = b.node(NodeSpec::element(1));
    let parent = b.node(NodeSpec::element(2).parent(body).style(row_flex_parent).box_rect(0.0, 0.0, 200.0, 200.0));
    let item = b.node(NodeSpec::element(3).parent(parent).style(row_static_z5).box_rect(0.0, 0.0, 100.0, 100.0));
    b.node(NodeSpec::element(4).parent(body).style(row_plain).box_rect(0.0, 0.0, 200.0, 200.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![item as u32], "static child of grid parent z applies");
}

#[test]
fn display_none_contents_hidden_and_hidden_input() {
    let (mut b, body) = doc_scene();
    let row_plain = 0usize;
    let row_none = b.style({
        let mut s = StyleSpec::computed();
        s.display = 1; // none
        s
    });
    let under = b.node(NodeSpec::element(3).parent(body).style(row_plain).box_rect(0.0, 0.0, 100.0, 100.0));
    let gone = b.node(NodeSpec::element(4).parent(body).style(row_none).box_rect(0.0, 0.0, 100.0, 100.0));
    b.node(NodeSpec::element(5).parent(gone).style(row_plain).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![under as u32], "display none prunes subtree");
    assert_eq!(hit_all(&sc, 10.0, 10.0), vec![under as u32]);

    // display none override flag prunes even with computed block style.
    let (mut b, body) = doc_scene();
    let row_plain = 0usize;
    let under = b.node(NodeSpec::element(3).parent(body).style(row_plain).box_rect(0.0, 0.0, 100.0, 100.0));
    let gone = b.node(
        NodeSpec::element(4)
            .parent(body)
            .style(row_plain)
            .flags(NODE_FLAG_DISPLAY_NONE)
            .box_rect(0.0, 0.0, 100.0, 100.0),
    );
    b.node(NodeSpec::element(5).parent(gone).style(row_plain).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![under as u32]);

    // display: contents wrapper itself never hits; children do.
    let (mut b, body) = doc_scene();
    let row_plain = 0usize;
    let row_contents = b.style({
        let mut s = StyleSpec::computed();
        s.display = 11;
        s
    });
    let wrap = b.node(NodeSpec::element(3).parent(body).style(row_contents).box_rect(0.0, 0.0, 100.0, 100.0));
    let inner = b.node(NodeSpec::element(4).parent(wrap).style(row_plain).box_rect(10.0, 10.0, 20.0, 20.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 15.0, 15.0), vec![inner as u32]);
    assert_eq!(hit_all(&sc, 15.0, 15.0), vec![inner as u32]);
    assert_eq!(path(&sc, 15.0, 15.0), vec![1, 2, wrap as u32, inner as u32], "path includes the contents element row");

    // Hidden attribute prunes only when display is not explicitly specified.
    let (mut b, body) = doc_scene();
    let row_plain = 0usize;
    let plain = b.node(NodeSpec::element(3).parent(body).style(row_plain).box_rect(0.0, 0.0, 100.0, 100.0));
    let gone = b.node(
        NodeSpec::element(4)
            .parent(body)
            .flags(NODE_FLAG_HIDDEN_ATTR)
            .box_rect(0.0, 0.0, 100.0, 100.0),
    );
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![plain as u32], "hidden attr without style prunes");
    let _ = gone;

    // Explicit computed display (block) overrides [hidden]; unset display (0)
    // does not.
    let mut b = SceneBuilder::new();
    let row_block = b.style(StyleSpec::computed());
    let body = b.node(NodeSpec::element(1));
    let hidden_block = b.node(
        NodeSpec::element(2)
            .parent(body)
            .style(row_block)
            .flags(NODE_FLAG_HIDDEN_ATTR)
            .box_rect(0.0, 0.0, 100.0, 100.0),
    );
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![hidden_block as u32], "explicit display overrides hidden");
    let mut b = SceneBuilder::new();
    let row_unset = b.style({
        let mut s = StyleSpec::computed();
        s.display = 0;
        s
    });
    let body = b.node(NodeSpec::element(1));
    let plain = b.node(NodeSpec::element(2).parent(body).style(row_unset).box_rect(0.0, 0.0, 100.0, 100.0));
    b.node(
        NodeSpec::element(3)
            .parent(body)
            .style(row_unset)
            .flags(NODE_FLAG_HIDDEN_ATTR)
            .box_rect(0.0, 0.0, 100.0, 100.0),
    );
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![plain as u32], "unset display + hidden prunes");

    // Form-control hidden input flag prunes unless display specified.
    let mut b = SceneBuilder::new();
    let row_block = b.style(StyleSpec::computed());
    let body = b.node(NodeSpec::element(1));
    let plain = b.node(NodeSpec::element(2).parent(body).style(row_block).box_rect(0.0, 0.0, 100.0, 100.0));
    let hid = b.node(
        NodeSpec::element(3)
            .parent(body)
            .style(row_block)
            .flags(NODE_FLAG_HIDDEN_INPUT)
            .box_rect(0.0, 0.0, 100.0, 100.0),
    );
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![hid as u32], "hidden input flag with explicit display still hits (later DOM wins)");
    let _ = plain;
    let mut b = SceneBuilder::new();
    let body = b.node(NodeSpec::element(1));
    let plain = b.node(NodeSpec::element(2).parent(body).box_rect(0.0, 0.0, 100.0, 100.0));
    b.node(
        NodeSpec::element(3)
            .parent(body)
            .flags(NODE_FLAG_HIDDEN_INPUT)
            .box_rect(0.0, 0.0, 100.0, 100.0),
    );
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![plain as u32], "hidden input without style prunes");
}

#[test]
fn pointer_events_and_visibility_inheritance() {
    let row_plain = StyleSpec::computed();
    let row_pe_none = {
        let mut s = StyleSpec::computed();
        s.pointer_events = 1;
        s
    };
    let row_vis_hidden = {
        let mut s = StyleSpec::computed();
        s.visibility = 1;
        s
    };
    let row_vis_collapse = {
        let mut s = StyleSpec::computed();
        s.visibility = 2;
        s
    };

    // pointer-events none overlay passes through; child with no style
    // inherits none; explicit auto child hits.
    let mut b = SceneBuilder::new();
    let st_plain = b.style(row_plain.clone());
    let st_none = b.style(row_pe_none.clone());
    let body = b.node(NodeSpec::element(1));
    let bottom = b.node(NodeSpec::element(2).parent(body).style(st_plain).box_rect(0.0, 0.0, 100.0, 100.0));
    let overlay = b.node(NodeSpec::element(3).parent(body).style(st_none).box_rect(0.0, 0.0, 100.0, 100.0));
    let inherited_child = b.node(NodeSpec::element(4).parent(overlay).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![bottom as u32], "pe:none passes through; child without style inherits none");
    let _ = inherited_child;

    // Child with explicit computed auto hits through a none parent.
    let mut b = SceneBuilder::new();
    let st_plain = b.style(row_plain.clone());
    let st_none = b.style(row_pe_none.clone());
    let st_auto = b.style(StyleSpec::computed());
    let body = b.node(NodeSpec::element(1));
    let bottom = b.node(NodeSpec::element(2).parent(body).style(st_plain).box_rect(0.0, 0.0, 100.0, 100.0));
    let overlay = b.node(NodeSpec::element(3).parent(body).style(st_none).box_rect(0.0, 0.0, 100.0, 100.0));
    b.node(NodeSpec::element(4).parent(overlay).style(st_auto).box_rect(0.0, 0.0, 30.0, 30.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![3], "explicit auto child hits through none parent");
    assert_eq!(hit(&sc, 50.0, 50.0), vec![bottom as u32], "outside auto child passes through");

    // visibility: hidden skips the node; no-style child inherits hidden;
    // explicit visible child hits; collapse behaves like hidden.
    let mut b = SceneBuilder::new();
    let st_visible = b.style(StyleSpec::computed());
    let st_hidden = b.style(row_vis_hidden.clone());
    let body = b.node(NodeSpec::element(1));
    let parent = b.node(NodeSpec::element(2).parent(body).style(st_hidden).box_rect(0.0, 0.0, 200.0, 200.0));
    let hidden_kid = b.node(NodeSpec::element(3).parent(parent).box_rect(0.0, 0.0, 50.0, 50.0));
    let visible_kid = b.node(NodeSpec::element(4).parent(parent).style(st_visible).box_rect(60.0, 0.0, 50.0, 50.0));
    let sc = scene_of(&b.build());
    assert!(hit(&sc, 10.0, 10.0).is_empty(), "hidden node + no-style child hidden");
    assert_eq!(hit(&sc, 70.0, 10.0), vec![visible_kid as u32]);
    assert_eq!(path(&sc, 70.0, 10.0), vec![body as u32, parent as u32, visible_kid as u32]);
    let _ = hidden_kid;

    let mut b = SceneBuilder::new();
    let st_collapse = b.style(row_vis_collapse);
    let st_visible = b.style(StyleSpec::computed());
    let body = b.node(NodeSpec::element(1));
    let plain = b.node(NodeSpec::element(2).parent(body).style(st_visible).box_rect(0.0, 0.0, 100.0, 100.0));
    b.node(NodeSpec::element(3).parent(body).style(st_collapse).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![plain as u32], "visibility collapse skipped");
}

#[test]
fn clip_rect_and_multi_rect() {
    // Nested clipRect intersection (element + subtree exclusion).
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let outer = b.node(
        NodeSpec::element(1)
            .style(st)
            .box_spec(BoxSpec::new(0.0, 0.0, 300.0, 300.0).with_clip(0.0, 0.0, 100.0, 100.0)),
    );
    let inner = b.node(
        NodeSpec::element(2)
            .parent(outer)
            .style(st)
            .box_spec(BoxSpec::new(0.0, 0.0, 300.0, 300.0).with_clip(50.0, 50.0, 100.0, 100.0)),
    );
    let leaf = b.node(NodeSpec::element(3).parent(inner).style(st).box_rect(0.0, 0.0, 300.0, 300.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 25.0, 25.0), vec![outer as u32]);
    assert!(hit(&sc, 120.0, 120.0).is_empty());
    assert_eq!(hit(&sc, 50.0, 50.0), vec![leaf as u32]);
    assert_eq!(hit(&sc, 99.5, 99.5), vec![leaf as u32]);
    assert!(hit(&sc, 100.0, 100.0).is_empty());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![outer as u32]);

    // Multi-rect: any box hits; the first box carrying a clip adopts the node
    // clip (JS boxesFromRaw contract).
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let node = b.node(
        NodeSpec::element(1)
            .style(st)
            .box_spec(BoxSpec::new(0.0, 0.0, 10.0, 10.0))
            .box_spec(BoxSpec::new(50.0, 50.0, 10.0, 10.0).with_clip(50.0, 50.0, 10.0, 10.0)),
    );
    let sc = scene_of(&b.build());
    assert!(hit(&sc, 5.0, 5.0).is_empty(), "adopted clip from second box excludes first box");
    assert_eq!(hit(&sc, 55.0, 55.0), vec![node as u32]);
    // Point inside second box but outside its own clip.
    assert!(hit(&sc, 65.0, 55.0).is_empty());

    // Multi-rect without clips: either box hits.
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let node = b.node(
        NodeSpec::element(1)
            .style(st)
            .box_spec(BoxSpec::new(0.0, 0.0, 10.0, 10.0))
            .box_spec(BoxSpec::new(50.0, 50.0, 10.0, 10.0)),
    );
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 5.0, 5.0), vec![node as u32]);
    assert_eq!(hit(&sc, 55.0, 55.0), vec![node as u32]);
    assert!(hit(&sc, 20.0, 20.0).is_empty());
}

#[test]
fn overflow_clipping_containing_block_and_fixed_escape() {
    // overflow hidden clipper clips a translated descendant at its visual point.
    let row_hidden = {
        let mut s = StyleSpec::computed();
        s.overflow = 2;
        s.overflow_x = 2;
        s.overflow_y = 2;
        s
    };
    let mut b = SceneBuilder::new();
    let st_plain = b.style(StyleSpec::computed());
    let st_hidden = b.style(row_hidden.clone());
    let tr = b.transform(TransformSpec::origin([1.0, 0.0, 0.0, 1.0, 150.0, 0.0]));
    let under = b.node(NodeSpec::element(1).style(st_plain).box_rect(0.0, 0.0, 600.0, 600.0));
    let _ = under;
    let clipper = b.node(NodeSpec::element(2).style(st_hidden).box_rect(200.0, 200.0, 100.0, 100.0));
    b.node(NodeSpec::element(3).parent(clipper).style(st_plain).transform(tr).box_rect(200.0, 200.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 360.0, 250.0), vec![0], "overflow hidden clips translated descendant");
    assert_eq!(hit(&sc, 250.0, 250.0), vec![clipper as u32], "clipper itself hits");

    // overflow-x hidden only; y axis unclipped.
    let row_ovx = {
        let mut s = StyleSpec::computed();
        s.overflow = 1;
        s.overflow_x = 2;
        s.overflow_y = 1;
        s
    };
    let mut b = SceneBuilder::new();
    let st_plain = b.style(StyleSpec::computed());
    let st_ovx = b.style(row_ovx);
    let under = b.node(NodeSpec::element(1).style(st_plain).box_rect(0.0, 0.0, 600.0, 600.0));
    let clipper = b.node(NodeSpec::element(2).style(st_ovx).box_rect(0.0, 0.0, 100.0, 100.0));
    let kid = b.node(NodeSpec::element(3).parent(clipper).style(st_plain).box_rect(50.0, 50.0, 200.0, 200.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 150.0, 60.0), vec![under as u32], "x clip rejects");
    assert_eq!(hit(&sc, 80.0, 150.0), vec![kid as u32], "y axis unclipped");
    assert_eq!(hit(&sc, 10.0, 60.0), vec![clipper as u32]);

    // Absolute descendant escapes an unpositioned overflow clipper.
    let row_abs = {
        let mut s = StyleSpec::computed();
        s.position = 3;
        s
    };
    let mut b = SceneBuilder::new();
    let st_plain = b.style(StyleSpec::computed());
    let st_hidden = b.style(row_hidden.clone());
    let st_abs = b.style(row_abs.clone());
    let under = b.node(NodeSpec::element(1).style(st_plain).box_rect(0.0, 0.0, 600.0, 600.0));
    let clipper = b.node(NodeSpec::element(2).style(st_hidden).box_rect(200.0, 200.0, 100.0, 100.0));
    let kid = b.node(NodeSpec::element(3).parent(clipper).style(st_abs).box_rect(350.0, 200.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 360.0, 250.0), vec![kid as u32], "absolute escapes static clipper");
    assert_eq!(hit(&sc, 250.0, 250.0), vec![clipper as u32]);
    let _ = under;

    // Positioned clipper constrains the absolute descendant.
    let row_relative = {
        let mut s = StyleSpec::computed();
        s.position = 2;
        s
    };
    let mut b = SceneBuilder::new();
    let st_plain = b.style(StyleSpec::computed());
    let st_hidden_rel = b.style({
        let mut s = row_hidden.clone();
        s.position = 2;
        s
    });
    let st_abs = b.style(row_abs.clone());
    let under = b.node(NodeSpec::element(1).style(st_plain).box_rect(0.0, 0.0, 600.0, 600.0));
    let clipper = b.node(NodeSpec::element(2).style(st_hidden_rel).box_rect(200.0, 200.0, 100.0, 100.0));
    b.node(NodeSpec::element(3).parent(clipper).style(st_abs).box_rect(350.0, 200.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 360.0, 250.0), vec![under as u32], "positioned clipper clips absolute child");
    let _ = row_relative;

    // Nested unpositioned clipper: absolute child uses the outer positioned
    // containing block clip and bypasses the inner clip.
    let mut b = SceneBuilder::new();
    let st_hidden_rel = b.style({
        let mut s = row_hidden.clone();
        s.position = 2;
        s
    });
    let st_hidden = b.style(row_hidden.clone());
    let st_abs = b.style(row_abs.clone());
    let outer = b.node(NodeSpec::element(1).style(st_hidden_rel).box_rect(0.0, 0.0, 600.0, 600.0));
    let inner = b.node(NodeSpec::element(2).parent(outer).style(st_hidden).box_rect(200.0, 200.0, 100.0, 100.0));
    let kid = b.node(NodeSpec::element(3).parent(inner).style(st_abs).box_rect(350.0, 200.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 360.0, 250.0), vec![kid as u32], "absolute uses positioned containing block clip");
    assert_eq!(hit(&sc, 250.0, 250.0), vec![inner as u32]);

    // Fixed descendant escapes without a transformed ancestor, stays clipped
    // with one; the flag bit2 fixed override works the same.
    let row_fixed = {
        let mut s = StyleSpec::computed();
        s.position = 4;
        s
    };
    let mut b = SceneBuilder::new();
    let st_hidden = b.style(row_hidden.clone());
    let st_fixed = b.style(row_fixed.clone());
    let clipper = b.node(NodeSpec::element(2).style(st_hidden).box_rect(200.0, 200.0, 100.0, 100.0));
    let kid = b.node(NodeSpec::element(3).parent(clipper).style(st_fixed).box_rect(350.0, 200.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 360.0, 250.0), vec![kid as u32], "fixed escapes untransformed clipper");
    assert_eq!(hit(&sc, 250.0, 250.0), vec![clipper as u32]);

    let mut b = SceneBuilder::new();
    let st_plain = b.style(StyleSpec::computed());
    let st_hidden = b.style(row_hidden.clone());
    let st_fixed = b.style(row_fixed.clone());
    let tr = b.transform(TransformSpec::origin([1.0, 0.0, 0.0, 1.0, 1.0, 0.0]));
    let under = b.node(NodeSpec::element(1).style(st_plain).box_rect(0.0, 0.0, 600.0, 600.0));
    let clipper = b.node(NodeSpec::element(2).style(st_hidden).transform(tr).box_rect(200.0, 200.0, 100.0, 100.0));
    b.node(NodeSpec::element(3).parent(clipper).style(st_fixed).box_rect(350.0, 200.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    // clipper translated +1px: its box is [201,301] and clip tail; point 360,250 is outside
    assert_eq!(hit(&sc, 360.0, 250.0), vec![under as u32], "fixed stays clipped under transformed ancestor");

    // Fixed override flag bit2 behaves like position fixed.
    let mut b = SceneBuilder::new();
    let st_plain = b.style(StyleSpec::computed());
    let st_hidden = b.style(row_hidden.clone());
    let under = b.node(NodeSpec::element(1).style(st_plain).box_rect(0.0, 0.0, 600.0, 600.0));
    let clipper = b.node(NodeSpec::element(2).style(st_hidden).box_rect(200.0, 200.0, 100.0, 100.0));
    let kid = b.node(
        NodeSpec::element(3)
            .parent(clipper)
            .style(st_plain)
            .flags(NODE_FLAG_POSITION_FIXED)
            .box_rect(350.0, 200.0, 100.0, 100.0),
    );
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 360.0, 250.0), vec![kid as u32]);
    let _ = (under, clipper);

    // Absolute override flag bit3 escapes a static overflow clipper.
    let mut b = SceneBuilder::new();
    let st_plain = b.style(StyleSpec::computed());
    let st_hidden = b.style(row_hidden.clone());
    let under = b.node(NodeSpec::element(1).style(st_plain).box_rect(0.0, 0.0, 600.0, 600.0));
    let clipper = b.node(NodeSpec::element(2).style(st_hidden).box_rect(200.0, 200.0, 100.0, 100.0));
    let kid = b.node(
        NodeSpec::element(3)
            .parent(clipper)
            .style(st_plain)
            .flags(NODE_FLAG_POSITION_ABSOLUTE)
            .box_rect(350.0, 200.0, 100.0, 100.0),
    );
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 360.0, 250.0), vec![kid as u32]);
    assert_eq!(hit(&sc, 250.0, 250.0), vec![clipper as u32]);
    let _ = under;
}

#[test]
fn transforms_origin_local_matrix_singular_and_baked_shift() {
    // translate(50,30) via ORIGIN_PRESENT row: visual box shifts; old box misses.
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let tr = b.transform(TransformSpec::origin([1.0, 0.0, 0.0, 1.0, 50.0, 30.0]));
    let btn = b.node(NodeSpec::element(1).style(st).transform(tr).box_rect(100.0, 100.0, 80.0, 40.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 170.0, 145.0), vec![btn as u32]);
    assert!(hit(&sc, 120.0, 115.0).is_empty());
    assert!(hit(&sc, 149.9, 145.0).is_empty());
    assert_eq!(hit(&sc, 229.999, 169.999), vec![btn as u32]);
    assert!(hit(&sc, 230.0, 145.0).is_empty());
    assert!(hit(&sc, 170.0, 170.0).is_empty());

    // scale(2) around default 50% 50% origin (unit 0 unset = center).
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let tr = b.transform(TransformSpec::origin([2.0, 0.0, 0.0, 2.0, 0.0, 0.0]));
    let pop = b.node(NodeSpec::element(1).style(st).transform(tr).box_rect(100.0, 100.0, 40.0, 20.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 85.0, 95.0), vec![pop as u32]);
    assert_eq!(hit(&sc, 155.0, 125.0), vec![pop as u32]);
    assert_eq!(hit(&sc, 120.0, 110.0), vec![pop as u32]);
    assert!(hit(&sc, 79.9, 110.0).is_empty());
    assert!(hit(&sc, 160.0, 110.0).is_empty());
    assert!(hit(&sc, 120.0, 89.9).is_empty());
    assert!(hit(&sc, 120.0, 130.0).is_empty());

    // Explicit origins: left top (units 4) and right bottom (units 5).
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let tr_tl = b.transform(
        TransformSpec::origin([2.0, 0.0, 0.0, 2.0, 0.0, 0.0]).with_origin((4, 0.0), (4, 0.0)),
    );
    let tr_br = b.transform(
        TransformSpec::origin([2.0, 0.0, 0.0, 2.0, 0.0, 0.0]).with_origin((5, 0.0), (5, 0.0)),
    );
    let a = b.node(NodeSpec::element(1).style(st).transform(tr_tl).box_rect(100.0, 100.0, 40.0, 20.0));
    let c = b.node(NodeSpec::element(2).style(st).transform(tr_br).box_rect(300.0, 300.0, 40.0, 20.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 175.0, 135.0), vec![a as u32]);
    assert!(hit(&sc, 90.0, 110.0).is_empty());
    assert_eq!(hit(&sc, 265.0, 285.0), vec![c as u32]);
    assert!(hit(&sc, 345.0, 305.0).is_empty());

    // rotate(90deg) exact quad.
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let tr = b.transform(TransformSpec::origin([0.0, 1.0, -1.0, 0.0, 0.0, 0.0]));
    let badge = b.node(NodeSpec::element(1).style(st).transform(tr).box_rect(100.0, 50.0, 100.0, 40.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 150.0, 25.0), vec![badge as u32]);
    assert_eq!(hit(&sc, 150.0, 115.0), vec![badge as u32]);
    assert_eq!(hit(&sc, 165.0, 70.0), vec![badge as u32]);
    assert_eq!(hit(&sc, 135.0, 70.0), vec![badge as u32]);
    assert!(hit(&sc, 105.0, 55.0).is_empty());
    assert_eq!(hit(&sc, 170.0, 20.0), vec![badge as u32]);
    assert!(hit(&sc, 170.01, 20.0).is_empty());
    assert!(hit(&sc, 130.0, 50.0).is_empty());

    // Percent translate coefficients resolve against the primary box.
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let tr = b.transform(TransformSpec::origin([1.0, 0.0, 0.0, 1.0, 0.0, 0.0]).with_pct(50.0, 0.0, 0.0, 0.0));
    let el = b.node(NodeSpec::element(1).style(st).transform(tr).box_rect(100.0, 100.0, 80.0, 40.0));
    let sc = scene_of(&b.build());
    // tx = 50% * 80 = 40 -> visual [140,220)x[100,140)
    assert_eq!(hit(&sc, 150.0, 110.0), vec![el as u32]);
    assert!(hit(&sc, 120.0, 110.0).is_empty());
    assert!(hit(&sc, 220.0, 110.0).is_empty());

    // Singular scale(0) makes the node unhittable and falls through.
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let tr = b.transform(TransformSpec::origin([0.0, 0.0, 0.0, 0.0, 0.0, 0.0]));
    let under = b.node(NodeSpec::element(1).style(st).box_rect(0.0, 0.0, 100.0, 100.0));
    b.node(NodeSpec::element(2).style(st).transform(tr).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 50.0, 50.0), vec![under as u32]);

    // Singular localMatrix is unhittable too.
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let lm = b.transform(TransformSpec::local_matrix([0.0, 0.0, 0.0, 0.0, 0.0, 0.0]));
    let under = b.node(NodeSpec::element(1).style(st).box_rect(0.0, 0.0, 100.0, 100.0));
    b.node(NodeSpec::element(2).style(st).transform(lm).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 50.0, 50.0), vec![under as u32]);

    // Identity transform row keeps plain layout rect hits.
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let tr = b.transform(TransformSpec::origin([1.0, 0.0, 0.0, 1.0, 0.0, 0.0]));
    let el = b.node(NodeSpec::element(1).style(st).transform(tr).box_rect(10.0, 10.0, 100.0, 50.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![el as u32]);
    assert_eq!(hit(&sc, 109.9, 59.9), vec![el as u32]);
    assert!(hit(&sc, 110.0, 10.0).is_empty());

    // localMatrix chain world = rootLocal * midLocal.
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let l_root = b.transform(TransformSpec::local_matrix([2.0, 0.0, 0.0, 2.0, 0.0, 0.0]));
    let l_mid = b.transform(TransformSpec::local_matrix([1.0, 0.0, 0.0, 1.0, 50.0, 30.0]));
    let root_m = b.node(NodeSpec::element(1).style(st).transform(l_root).box_rect(0.0, 0.0, 100.0, 100.0));
    let mid_m = b.node(NodeSpec::element(2).parent(root_m).style(st).transform(l_mid).box_rect(0.0, 0.0, 60.0, 60.0));
    let leaf = b.node(NodeSpec::element(3).parent(mid_m).style(st).box_rect(10.0, 10.0, 20.0, 10.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 130.0, 90.0), vec![leaf as u32]);
    assert_eq!(hit(&sc, 90.0, 60.0), vec![root_m as u32]);
    assert_eq!(hit(&sc, 70.0, 50.0), vec![root_m as u32]);
    assert_eq!(hit(&sc, 119.0, 90.0), vec![mid_m as u32]);
    assert_eq!(hit(&sc, 161.0, 90.0), vec![mid_m as u32]);

    // localMatrix ancestor composes with descendant own origin transform.
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let l_parent = b.transform(TransformSpec::local_matrix([1.0, 0.0, 0.0, 1.0, 100.0, 0.0]));
    let t_child = b.transform(TransformSpec::origin([2.0, 0.0, 0.0, 2.0, 0.0, 0.0]));
    let p = b.node(NodeSpec::element(1).style(st).transform(l_parent).box_rect(0.0, 0.0, 200.0, 200.0));
    let c = b.node(NodeSpec::element(2).parent(p).style(st).transform(t_child).box_rect(20.0, 20.0, 20.0, 20.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 115.0, 15.0), vec![c as u32]);
    assert_eq!(hit(&sc, 145.0, 45.0), vec![c as u32]);
    assert_eq!(hit(&sc, 109.0, 30.0), vec![p as u32]);
    assert!(hit(&sc, 30.0, 30.0).is_empty());

    // BAKED_SHIFT: post-bake box [150,230)x[130,170); matrix translation
    // [1,0,0,1,50,30] applied to the pre-bake box [100,180)x[100,140).
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let tr = b
        .transform(TransformSpec::origin([1.0, 0.0, 0.0, 1.0, 50.0, 30.0]).with_baked(50.0, 30.0));
    let btn = b.node(NodeSpec::element(1).style(st).transform(tr).box_rect(150.0, 130.0, 80.0, 40.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 170.0, 145.0), vec![btn as u32]);
    assert!(hit(&sc, 120.0, 115.0).is_empty());
    assert!(hit(&sc, 240.0, 150.0).is_empty());
}

#[test]
fn rounded_rect_radii_overlap_scaling_transform_and_multi_rect() {
    // Plain rect contract without radius.
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let plain = b.node(NodeSpec::element(1).style(st).box_rect(500.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 505.0, 5.0), vec![plain as u32]);

    // Radius 30 cuts corners; interior quarter circle hits.
    let mut b = SceneBuilder::new();
    let st_round = b.style({
        let mut s = StyleSpec::computed();
        s.radius = [30.0, 30.0, 30.0, 30.0];
        s
    });
    let round = b.node(NodeSpec::element(1).style(st_round).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert!(hit(&sc, 5.0, 5.0).is_empty());
    assert_eq!(hit(&sc, 12.0, 12.0), vec![round as u32]);
    assert_eq!(hit(&sc, 50.0, 50.0), vec![round as u32]);
    assert_eq!(hit(&sc, 50.0, 1.0), vec![round as u32]);
    assert!(hit(&sc, 95.0, 95.0).is_empty());
    assert_eq!(hit(&sc, 88.0, 88.0), vec![round as u32]);

    // Global overlap scaling: radius 80 on 100x100 scales to 50.
    let mut b = SceneBuilder::new();
    let st_big = b.style({
        let mut s = StyleSpec::computed();
        s.radius = [80.0, 80.0, 80.0, 80.0];
        s
    });
    b.node(NodeSpec::element(1).style(st_big).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert!(hit(&sc, 5.0, 5.0).is_empty());
    assert_eq!(hit(&sc, 20.0, 20.0), vec![0], "overlap scaling shrinks 80 -> 50");

    // Rounded corners under transform.
    let mut b = SceneBuilder::new();
    let st_len = {
        let mut s = StyleSpec::computed();
        s.radius = [30.0, 30.0, 30.0, 30.0];
        s
    };
    let st_round = b.style(st_len.clone());
    let tr = b.transform(TransformSpec::origin([1.0, 0.0, 0.0, 1.0, 200.0, 0.0]));
    let moved = b.node(NodeSpec::element(1).style(st_round).transform(tr).box_rect(600.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert!(hit(&sc, 805.0, 5.0).is_empty());
    assert_eq!(hit(&sc, 812.0, 12.0), vec![moved as u32]);
    assert!(hit(&sc, 605.0, 5.0).is_empty());

    // Multiple boxes with radius.
    let mut b = SceneBuilder::new();
    let st_round = b.style(st_len.clone());
    let node = b.node(
        NodeSpec::element(1)
            .style(st_round)
            .box_rect(0.0, 0.0, 100.0, 100.0)
            .box_rect(200.0, 0.0, 100.0, 100.0),
    );
    let sc = scene_of(&b.build());
    assert!(hit(&sc, 5.0, 5.0).is_empty());
    assert_eq!(hit(&sc, 12.0, 12.0), vec![node as u32]);
    assert!(hit(&sc, 205.0, 5.0).is_empty());
    assert_eq!(hit(&sc, 212.0, 12.0), vec![node as u32]);

    // Negative radii clamp to zero -> plain rect contract.
    let mut b = SceneBuilder::new();
    let st_neg = b.style({
        let mut s = StyleSpec::computed();
        s.radius = [-30.0, 0.0, 0.0, 0.0];
        s
    });
    let node = b.node(NodeSpec::element(1).style(st_neg).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 5.0, 5.0), vec![node as u32]);
}

#[test]
fn text_targets_collect_all_dedup_and_text_styles() {
    // Text hits resolve to the parent element; path excludes the text row.
    let (mut b, body) = doc_scene();
    let st = 0usize;
    let label = b.node(NodeSpec::element(3).parent(body).style(st).box_rect(0.0, 0.0, 200.0, 50.0));
    let txt = b.node(NodeSpec::text(4).parent(label).box_rect(10.0, 10.0, 50.0, 20.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 20.0, 15.0), vec![label as u32]);
    assert_eq!(path(&sc, 20.0, 15.0), vec![1, 2, label as u32]);
    assert_eq!(hit_all(&sc, 20.0, 15.0), vec![label as u32], "parent + text dedup to one element");
    assert_eq!(hit(&sc, 150.0, 5.0), vec![label as u32], "parent own box still hits");
    let _ = txt;

    // Two text children of the same parent dedup in collectAll.
    let (mut b, body) = doc_scene();
    let st = 0usize;
    let parent = b.node(NodeSpec::element(3).parent(body).style(st).box_rect(0.0, 0.0, 200.0, 50.0));
    b.node(NodeSpec::text(4).parent(parent).box_rect(10.0, 10.0, 50.0, 20.0));
    b.node(NodeSpec::text(5).parent(parent).box_rect(10.0, 10.0, 50.0, 20.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit_all(&sc, 20.0, 15.0), vec![parent as u32]);

    // Text directly under a document has no parent element -> no hit.
    let mut b = SceneBuilder::new();
    let doc = b.node(NodeSpec::document(1));
    b.node(NodeSpec::text(2).parent(doc).box_rect(0.0, 0.0, 10.0, 10.0));
    let sc = scene_of(&b.build());
    assert!(hit(&sc, 5.0, 5.0).is_empty());

    // Text with no style inherits parent visibility/pointer-events.
    let mut b = SceneBuilder::new();
    let st_hidden = b.style({
        let mut s = StyleSpec::computed();
        s.visibility = 1;
        s
    });
    let st_pe_none = b.style({
        let mut s = StyleSpec::computed();
        s.pointer_events = 1;
        s
    });
    let body = b.node(NodeSpec::element(1));
    let p1 = b.node(NodeSpec::element(2).parent(body).style(st_hidden).box_rect(0.0, 0.0, 100.0, 100.0));
    b.node(NodeSpec::text(3).parent(p1).box_rect(0.0, 0.0, 50.0, 50.0));
    let p2 = b.node(NodeSpec::element(4).parent(body).style(st_pe_none).box_rect(200.0, 0.0, 100.0, 100.0));
    b.node(NodeSpec::text(5).parent(p2).box_rect(200.0, 0.0, 50.0, 50.0));
    let sc = scene_of(&b.build());
    assert!(hit(&sc, 10.0, 10.0).is_empty(), "text inherits hidden visibility");
    assert!(hit(&sc, 210.0, 10.0).is_empty(), "text inherits pointer-events none");

    // Text own style visibility visible / pointer auto overrides parents.
    let mut b = SceneBuilder::new();
    let st_hidden = b.style({
        let mut s = StyleSpec::computed();
        s.visibility = 1;
        s.pointer_events = 1;
        s
    });
    let st_visible = b.style(StyleSpec::computed());
    let p = b.node(NodeSpec::element(1).style(st_hidden).box_rect(0.0, 0.0, 100.0, 100.0));
    let t = b.node(NodeSpec::text(2).parent(p).style(st_visible).box_rect(0.0, 0.0, 50.0, 50.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![p as u32]);
    let _ = t;

    // Text own display:none prunes the text only.
    let mut b = SceneBuilder::new();
    let st_plain = b.style(StyleSpec::computed());
    let st_none = b.style({
        let mut s = StyleSpec::computed();
        s.display = 1;
        s
    });
    let p = b.node(NodeSpec::element(1).style(st_plain).box_rect(0.0, 0.0, 100.0, 100.0));
    b.node(NodeSpec::text(2).parent(p).style(st_none).box_rect(10.0, 10.0, 20.0, 20.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 15.0, 15.0), vec![p as u32], "parent own box still hits");
    assert_eq!(hit(&sc, 5.0, 5.0), vec![p as u32]);

    // Text under display:contents maps to the grandparent element (JS ctx).
    let (mut b, body) = doc_scene();
    let st_contents = b.style({
        let mut s = StyleSpec::computed();
        s.display = 11;
        s
    });
    b.nodes[body].boxes.push(BoxSpec::new(0.0, 0.0, 100.0, 100.0));
    let wrap = b.node(NodeSpec::element(3).parent(body).style(st_contents).box_rect(0.0, 0.0, 100.0, 100.0));
    b.node(NodeSpec::text(4).parent(wrap).box_rect(10.0, 10.0, 20.0, 20.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 15.0, 15.0), vec![body as u32], "contents wrapper text maps to grandparent");

    // Text inherits the parent element's style transform as its frame.
    let mut b = SceneBuilder::new();
    let st_plain = b.style(StyleSpec::computed());
    let st_vis_hidden = b.style({
        let mut s = StyleSpec::computed();
        s.visibility = 1;
        s
    });
    let st_visible = b.style(StyleSpec::computed());
    let tr = b.transform(TransformSpec::origin([1.0, 0.0, 0.0, 1.0, 50.0, 30.0]));
    let p = b.node(
        NodeSpec::element(1)
            .style(st_vis_hidden)
            .transform(tr)
            .box_rect(100.0, 100.0, 80.0, 40.0),
    );
    b.node(NodeSpec::text(2).parent(p).style(st_visible).box_rect(100.0, 100.0, 80.0, 40.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 170.0, 145.0), vec![p as u32], "text follows parent transform");
    assert!(hit(&sc, 120.0, 115.0).is_empty());
    let _ = (st_plain, st_visible);

    // Text with own distinct style row applies its own transform; the same
    // style row as the parent ignores the text transform row.
    let mut b = SceneBuilder::new();
    let st_parent = b.style({
        let mut s = StyleSpec::computed();
        s.visibility = 1;
        s
    });
    let st_text = b.style(StyleSpec::computed());
    let tr = b.transform(TransformSpec::origin([2.0, 0.0, 0.0, 2.0, 0.0, 0.0]));
    let p = b.node(NodeSpec::element(1).style(st_parent).box_rect(100.0, 100.0, 40.0, 20.0));
    b.node(
        NodeSpec::text(2)
            .parent(p)
            .style(st_text)
            .transform(tr)
            .box_rect(100.0, 100.0, 40.0, 20.0),
    );
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 85.0, 95.0), vec![p as u32]);
    assert_eq!(hit(&sc, 120.0, 110.0), vec![p as u32]);
    assert!(hit(&sc, 79.9, 110.0).is_empty());

    let mut b = SceneBuilder::new();
    let st_same = b.style({
        let mut s = StyleSpec::computed();
        s.visibility = 1;
        s
    });
    let tr_same = b.transform(TransformSpec::origin([2.0, 0.0, 0.0, 2.0, 0.0, 0.0]));
    let p = b.node(NodeSpec::element(1).style(st_same).box_rect(100.0, 100.0, 40.0, 20.0));
    b.node(
        NodeSpec::text(2)
            .parent(p)
            .style(st_same)
            .transform(tr_same)
            .box_rect(100.0, 100.0, 40.0, 20.0),
    );
    let sc = scene_of(&b.build());
    // Text uses parent style row -> hidden (no visibility override) and own
    // transform skipped -> no hit at enlarged corner.
    assert!(hit(&sc, 85.0, 95.0).is_empty());
}

#[test]
fn collect_all_order_path_and_rev1_display_override() {
    // Topmost-first collect order with stacking keys and nested contexts.
    let (mut b, body) = doc_scene();
    let st_plain = 0usize;
    let row_z3 = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = 3;
        s
    });
    let row_zneg = b.style({
        let mut s = StyleSpec::computed();
        s.position = 2;
        s.z_index = -1;
        s
    });
    let mid = b.node(NodeSpec::element(3).parent(body).style(st_plain).box_rect(0.0, 0.0, 100.0, 100.0));
    let top = b.node(NodeSpec::element(4).parent(body).style(row_z3).box_rect(0.0, 0.0, 100.0, 100.0));
    let bottom = b.node(NodeSpec::element(5).parent(body).style(row_zneg).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit_all(&sc, 10.0, 10.0), vec![top as u32, mid as u32, bottom as u32]);
    assert_eq!(path(&sc, 10.0, 10.0), vec![1, 2, top as u32]);
    assert_eq!(hit(&sc, 10.0, 10.0), vec![top as u32]);

    // Rev1 displayOverride: none prunes, contents traverses, flex promotes
    // static z-index item.
    let mut b = SceneBuilder::new();
    let st_override_none = b.style({
        let mut s = StyleSpec::computed();
        s.rev = 1;
        s.display_override = 1;
        s
    });
    let st_plain = b.style(StyleSpec::computed());
    let body = b.node(NodeSpec::element(1));
    let under = b.node(NodeSpec::element(2).parent(body).style(st_plain).box_rect(0.0, 0.0, 100.0, 100.0));
    let gone = b.node(NodeSpec::element(3).parent(body).style(st_override_none).box_rect(0.0, 0.0, 100.0, 100.0));
    b.node(NodeSpec::element(4).parent(gone).style(st_plain).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![under as u32], "rev1 displayOverride none prunes subtree");

    let mut b = SceneBuilder::new();
    let st_override_contents = b.style({
        let mut s = StyleSpec::computed();
        s.rev = 1;
        s.display_override = 12;
        s
    });
    let st_plain = b.style(StyleSpec::computed());
    let body = b.node(NodeSpec::element(1));
    let wrap = b.node(NodeSpec::element(2).parent(body).style(st_override_contents).box_rect(0.0, 0.0, 100.0, 100.0));
    let inner = b.node(NodeSpec::element(3).parent(wrap).style(st_plain).box_rect(10.0, 10.0, 20.0, 20.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 15.0, 15.0), vec![inner as u32], "rev1 displayOverride contents traverses");

    let mut b = SceneBuilder::new();
    let st_override_flex = b.style({
        let mut s = StyleSpec::computed();
        s.rev = 1;
        s.display_override = 5;
        s.position = 1;
        s.z_index = 5;
        s
    });
    let st_plain = b.style(StyleSpec::computed());
    let body = b.node(NodeSpec::element(1));
    let item = b.node(NodeSpec::element(2).parent(body).style(st_override_flex).box_rect(0.0, 0.0, 100.0, 100.0));
    b.node(NodeSpec::element(3).parent(body).style(st_plain).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![item as u32], "rev1 displayOverride flex promotes static z");
    let _ = (under, st_override_contents, st_override_flex);
}

#[test]
fn depth_limit_roots_and_children_limits() {
    // Depth limit: nodes deeper than 256 are skipped (JS MAX_CHAIN_DEPTH).
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let mut prev: Option<usize> = None;
    let mut rows = Vec::new();
    for i in 0..260 {
        let mut spec = NodeSpec::element(i as i32).style(st).box_rect(0.0, 0.0, 100.0, 100.0);
        if let Some(p) = prev {
            spec = spec.parent(p);
        }
        prev = Some(b.node(spec));
        rows.push(prev.unwrap());
    }
    let sc = scene_of(&b.build());
    let res = hit_test(&sc, 50.0, 50.0, false);
    assert_eq!(res.hits, vec![rows[256] as u32], "deepest visited node at depth 256");
    assert_eq!(res.path.len(), 257);

    // Multiple roots: later root paints on top; collectAll lists both.
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let r0 = b.node(NodeSpec::element(1).style(st).box_rect(0.0, 0.0, 100.0, 100.0));
    let r1 = b.node(NodeSpec::element(2).style(st).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![r1 as u32]);
    assert_eq!(hit_all(&sc, 10.0, 10.0), vec![r1 as u32, r0 as u32]);

    // Comment nodes are ignored; document nodes traverse children with ctx.
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let root = b.node(NodeSpec::document(1));
    let c = b.node(NodeSpec::comment(2).parent(root));
    let el = b.node(NodeSpec::element(3).parent(root).style(st).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 10.0, 10.0), vec![el as u32]);
    assert_eq!(path(&sc, 10.0, 10.0), vec![el as u32], "document excluded from path");
    let _ = c;
}

#[test]
fn unresolved_origin_units_center_and_tiny_transform_values_are_preserved() {
    use audit_hit_kernel::transform::ORIGIN_UNIT_UNRESOLVED;

    // Origin unit 6 (unresolved length / wrong-axis keyword) falls back to the
    // box center like the JS oracle (parseCssTransformOrigin -> 50% 50%), not
    // top-left. scale(2) around the center of box [100,140)x[100,120) maps to
    // [80,160)x[90,130); a top-left origin would map to [100,180)x[100,140).
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let tr = b.transform(
        TransformSpec::origin([2.0, 0.0, 0.0, 2.0, 0.0, 0.0])
            .with_origin((ORIGIN_UNIT_UNRESOLVED, 7.5), (ORIGIN_UNIT_UNRESOLVED, 7.5)),
    );
    let pop = b.node(NodeSpec::element(1).style(st).transform(tr).box_rect(100.0, 100.0, 40.0, 20.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 85.0, 95.0), vec![pop as u32], "center-scaled interior");
    assert_eq!(hit(&sc, 155.0, 125.0), vec![pop as u32], "center-scaled interior");
    assert!(hit(&sc, 79.9, 110.0).is_empty());
    assert!(hit(&sc, 160.0, 110.0).is_empty());
    assert!(hit(&sc, 170.0, 135.0).is_empty(), "top-left-only region must miss");
    assert!(hit(&sc, 120.0, 89.9).is_empty());

    // Mixed axes: x explicit start (unit 4), y unresolved (unit 6 -> center).
    // Anchor (100, 110): scale(2) maps to [100,180)x[90,130).
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let tr = b.transform(
        TransformSpec::origin([2.0, 0.0, 0.0, 2.0, 0.0, 0.0])
            .with_origin((4, 0.0), (ORIGIN_UNIT_UNRESOLVED, 0.0)),
    );
    let mixed = b.node(NodeSpec::element(1).style(st).transform(tr).box_rect(100.0, 100.0, 40.0, 20.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 105.0, 95.0), vec![mixed as u32]);
    assert_eq!(hit(&sc, 175.0, 125.0), vec![mixed as u32]);
    assert!(hit(&sc, 85.0, 95.0).is_empty());
    assert!(hit(&sc, 120.0, 89.9).is_empty());
    assert!(hit(&sc, 105.0, 135.0).is_empty());

    // Sub-1e-12 translation values are not zeroed to identity (JS record path
    // keeps them): translate(1e-13, 0) moves the right edge x=100 inside
    // (100 - 1e-13 < 100) and the left edge x=0 outside (-1e-13 < 0).
    let eps = 1e-13f32;
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let tr = b.transform(TransformSpec::origin([1.0, 0.0, 0.0, 1.0, eps, 0.0]));
    let tiny = b.node(NodeSpec::element(1).style(st).transform(tr).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 100.0, 50.0), vec![tiny as u32], "right edge included by tiny translation");
    assert!(hit(&sc, 0.0, 50.0).is_empty(), "left edge excluded by tiny translation");
    assert_eq!(hit(&sc, 99.5, 50.0), vec![tiny as u32]);

    // The same sub-1e-12 magnitude produced by the percent fold is preserved.
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let tr = b
        .transform(TransformSpec::origin([1.0, 0.0, 0.0, 1.0, 0.0, 0.0]).with_pct(eps, 0.0, 0.0, 0.0));
    let pct = b.node(NodeSpec::element(1).style(st).transform(tr).box_rect(0.0, 0.0, 100.0, 100.0));
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 100.0, 50.0), vec![pct as u32], "tiny pct-folded tx included");
    assert!(hit(&sc, 0.0, 50.0).is_empty(), "tiny pct-folded tx excludes left edge");
}

#[test]
fn text_shared_style_row_skips_own_transform() {
    // Text whose style_row equals its parent's (same computed style row,
    // mirroring the JS oracle's `ownStyle === ctx.parentRawStyle` identity
    // test) ignores its own transform row and inherits the parent element's
    // frame transform instead.
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let parent_tr = b.transform(TransformSpec::origin([1.0, 0.0, 0.0, 1.0, 50.0, 0.0]));
    let text_tr = b.transform(TransformSpec::origin([1.0, 0.0, 0.0, 1.0, 0.0, 100.0]));
    let parent = b.node(
        NodeSpec::element(1)
            .style(st)
            .transform(parent_tr)
            .box_rect(0.0, 0.0, 100.0, 100.0),
    );
    b.node(
        NodeSpec::text(2)
            .parent(parent)
            .style(st)
            .transform(text_tr)
            .box_rect(0.0, 0.0, 100.0, 100.0),
    );
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 60.0, 10.0), vec![parent as u32], "text follows parent frame transform");
    assert!(hit(&sc, 60.0, 110.0).is_empty(), "shared-style text ignores its own transform row");
    assert!(hit(&sc, 10.0, 10.0).is_empty());

    // A distinct style row makes the text's own transform row effective.
    let mut b = SceneBuilder::new();
    let st_parent = b.style(StyleSpec::computed());
    let st_text = b.style(StyleSpec::computed());
    let tr = b.transform(TransformSpec::origin([1.0, 0.0, 0.0, 1.0, 60.0, 0.0]));
    let parent = b.node(NodeSpec::element(1).style(st_parent).box_rect(0.0, 0.0, 50.0, 50.0));
    b.node(
        NodeSpec::text(2)
            .parent(parent)
            .style(st_text)
            .transform(tr)
            .box_rect(0.0, 0.0, 50.0, 50.0),
    );
    let sc = scene_of(&b.build());
    assert_eq!(hit(&sc, 70.0, 10.0), vec![parent as u32], "distinct-style text applies own transform");
    assert_eq!(hit(&sc, 10.0, 10.0), vec![parent as u32], "parent box hit");
    assert!(hit(&sc, 50.0, 10.0).is_empty());
}
