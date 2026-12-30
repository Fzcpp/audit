//! ABI surface, session lifecycle, HIT1 negative matrix, atomicity and
//! mutation-safety tests for crates/audit-hit-kernel.

mod support;

use audit_hit_kernel::hit1::decode_scene;
use audit_hit_kernel::query::hit_test;
use audit_hit_kernel::wasm_abi::*;
use audit_hit_kernel::*;
use support::*;

fn stage_words(words: &[u32]) -> *const u32 {
    let bytes = (words.len() * 4) as u32;
    let ptr = air_hit_input_ensure(bytes);
    assert!(!ptr.is_null(), "staging allocation failed");
    unsafe {
        std::ptr::copy_nonoverlapping(words.as_ptr(), ptr as *mut u32, words.len());
    }
    ptr as *const u32
}

fn set_scene_words(handle: u32, words: &[u32]) -> u32 {
    let ptr = stage_words(words);
    air_hit_set_scene(handle, ptr, words.len() as u32)
}

fn read_u32_list(
    handle: u32,
    count_fn: extern "C" fn(u32) -> u32,
    ptr_fn: extern "C" fn(u32) -> *const u32,
) -> Vec<u32> {
    let n = count_fn(handle) as usize;
    if n == 0 {
        assert!(ptr_fn(handle).is_null());
        return Vec::new();
    }
    let ptr = ptr_fn(handle);
    assert!(!ptr.is_null());
    unsafe { std::slice::from_raw_parts(ptr, n).to_vec() }
}

fn read_hits(handle: u32) -> Vec<u32> {
    read_u32_list(handle, air_hit_hit_count, air_hit_hits_ptr)
}

fn read_path(handle: u32) -> Vec<u32> {
    read_u32_list(handle, air_hit_path_count, air_hit_path_ptr)
}

fn simple_scene() -> Built {
    // document(0) -> element(1) style 0 box [0,0,100,100]
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let doc = b.node(NodeSpec::document(100));
    let el = b.node(NodeSpec::element(1).parent(doc).style(st).box_rect(0.0, 0.0, 100.0, 100.0));
    let _ = el;
    b.build()
}

fn expect_err(words: &[u32], expected: u32, label: &str) {
    match decode_scene(words) {
        Ok(_) => panic!("{label}: expected error {expected}, got Ok"),
        Err(status) => assert_eq!(status, expected, "{label}: status code"),
    }
}

#[test]
fn abi_version_export_surface_and_core_embed() {
    assert_eq!(air_hit_abi_version(), 1);
    assert_eq!(core_embed::ABI_VERSION, 1);
    assert_eq!(core_embed::NAMESPACE_PREFIX, "air_hit_");
    assert_eq!(core_embed::EXPORT_FUNCTION_COUNT, 11);
    assert_eq!(core_embed::WASM_EXPORT_COUNT, 14);
    assert_eq!(core_embed::WASM_IMPORT_COUNT, 0);
    assert_eq!(core_embed::NON_FUNCTION_EXPORT_NAMES, ["memory", "__data_end", "__heap_base"]);
    assert_eq!(core_embed::EXPORT_FUNCTION_NAMES.len(), 11);
    let mut sorted = core_embed::EXPORT_FUNCTION_NAMES;
    sorted.sort_unstable();
    assert_eq!(sorted, core_embed::EXPORT_FUNCTION_NAMES, "export names must be sorted");
    for name in core_embed::EXPORT_FUNCTION_NAMES {
        assert!(name.starts_with("air_hit_"), "{name} prefix");
    }
    let symbols = core_embed::export_symbols();
    for (i, sym) in symbols.iter().enumerate() {
        assert_eq!(sym.name, core_embed::EXPORT_FUNCTION_NAMES[i]);
        assert_ne!(sym.address, 0);
    }
    assert_eq!(core_embed::init(), STATUS_OK);
}

#[test]
fn session_lifecycle_and_argument_validation() {
    let h1 = air_hit_session_new();
    let h2 = air_hit_session_new();
    assert_ne!(h1, 0);
    assert_ne!(h2, 0);
    assert_ne!(h1, h2);
    assert_eq!(air_hit_last_status(h1), STATUS_OK);
    assert_eq!(air_hit_hit_count(h1), 0);
    assert!(air_hit_hits_ptr(h1).is_null());
    assert_eq!(air_hit_path_count(h1), 0);
    assert!(air_hit_path_ptr(h1).is_null());

    // Invalid handles.
    assert_eq!(air_hit_session_free(0), STATUS_INVALID_HANDLE);
    assert_eq!(air_hit_session_free(h1 + 100), STATUS_INVALID_HANDLE);
    assert_eq!(air_hit_last_status(0), STATUS_INVALID_HANDLE);
    assert_eq!(air_hit_hit_count(0), 0);
    assert!(air_hit_hits_ptr(0).is_null());
    assert!(air_hit_path_ptr(0).is_null());
    assert_eq!(air_hit_test(0, 0.0, 0.0, 0), STATUS_INVALID_HANDLE);
    assert_eq!(air_hit_set_scene(0, std::ptr::null(), 0), STATUS_INVALID_HANDLE);

    // No scene / bad flags / non-finite point precedence.
    assert_eq!(air_hit_test(h1, 0.0, 0.0, 0), STATUS_NO_SCENE);
    assert_eq!(air_hit_last_status(h1), STATUS_NO_SCENE);
    assert_eq!(air_hit_test(h1, 0.0, 0.0, 2), STATUS_INVALID_ARGUMENT);
    assert_eq!(air_hit_last_status(h1), STATUS_INVALID_ARGUMENT);
    assert_eq!(air_hit_test(h1, f32::NAN, 0.0, 0), STATUS_NON_FINITE_POINT);
    assert_eq!(air_hit_last_status(h1), STATUS_NON_FINITE_POINT);
    assert_eq!(air_hit_test(h1, 0.0, f32::INFINITY, 0), STATUS_NON_FINITE_POINT);
    assert_eq!(air_hit_test(h1, 0.0, 0.0, u32::MAX), STATUS_INVALID_ARGUMENT);

    // set_scene pointer/word-count argument validation.
    assert_eq!(air_hit_set_scene(h1, std::ptr::null(), 16), STATUS_INVALID_ARGUMENT);
    let valid = simple_scene();
    let ptr = stage_words(&valid.words);
    assert_eq!(air_hit_set_scene(h1, ptr, 0), STATUS_INVALID_ARGUMENT);
    assert_eq!(
        air_hit_set_scene(h1, ptr, (HIT1_MAX_WORDS as u32) + 1),
        STATUS_INVALID_ARGUMENT
    );
    // Misaligned pointer.
    let misaligned = (ptr as usize + 1) as *const u32;
    assert_eq!(air_hit_set_scene(h1, misaligned, 16), STATUS_INVALID_ARGUMENT);
    // Truncated header (8 words) -> BAD_LAYOUT.
    assert_eq!(air_hit_set_scene(h1, ptr, 8), STATUS_HIT1_BAD_LAYOUT);
    assert_eq!(air_hit_last_status(h1), STATUS_HIT1_BAD_LAYOUT);

    // Valid scene via staging.
    assert_eq!(set_scene_words(h1, &valid.words), STATUS_OK);
    assert_eq!(air_hit_last_status(h1), STATUS_OK);
    assert_eq!(air_hit_test(h1, 50.0, 50.0, 0), STATUS_OK);
    assert_eq!(read_hits(h1), vec![1]);
    assert_eq!(read_path(h1), vec![1]);
    assert_eq!(air_hit_test(h1, 150.0, 50.0, 0), STATUS_OK);
    assert_eq!(read_hits(h1), Vec::<u32>::new());
    assert!(air_hit_hits_ptr(h1).is_null());
    assert!(air_hit_path_ptr(h1).is_null());

    // input_ensure bounds.
    assert!(!air_hit_input_ensure(0).is_null());
    assert!(air_hit_input_ensure(HIT1_MAX_STAGE_BYTES as u32 + 1).is_null());
    let staged = air_hit_input_ensure(64);
    assert!(!staged.is_null());
    assert_eq!(staged as usize % 4, 0);

    // Multi-session isolation.
    let mut other = SceneBuilder::new();
    let st = other.style(StyleSpec::computed());
    let root = other.node(NodeSpec::element(7));
    other.node(NodeSpec::element(8).parent(root).style(st).box_rect(200.0, 0.0, 50.0, 50.0));
    let other_built = other.build();
    assert_eq!(set_scene_words(h2, &other_built.words), STATUS_OK);
    assert_eq!(air_hit_test(h2, 210.0, 10.0, 0), STATUS_OK);
    assert_eq!(read_hits(h2), vec![1]);
    assert_eq!(air_hit_test(h1, 50.0, 50.0, 0), STATUS_OK);
    assert_eq!(read_hits(h1), vec![1]);
    assert_eq!(air_hit_test(h1, 210.0, 10.0, 0), STATUS_OK);
    assert!(read_hits(h1).is_empty());

    // Free and handle reuse.
    assert_eq!(air_hit_session_free(h1), STATUS_OK);
    assert_eq!(air_hit_session_free(h1), STATUS_INVALID_HANDLE);
    assert_eq!(air_hit_last_status(h1), STATUS_INVALID_HANDLE);
    assert_eq!(air_hit_test(h1, 0.0, 0.0, 0), STATUS_INVALID_HANDLE);
    let h3 = air_hit_session_new();
    assert_ne!(h3, 0);
    assert_eq!(air_hit_last_status(h3), STATUS_OK);
    assert_eq!(air_hit_session_free(h3), STATUS_OK);
    assert_eq!(air_hit_session_free(h2), STATUS_OK);
}

#[test]
fn hit1_header_negative_matrix() {
    let base = simple_scene();
    assert!(decode_scene(&base.words).is_ok());

    let mut w = base.words.clone();
    w[0] = 0x1234_5678;
    expect_err(&w, STATUS_HIT1_BAD_MAGIC, "bad magic");

    let mut w = base.words.clone();
    w[1] = 2;
    expect_err(&w, STATUS_HIT1_BAD_VERSION, "bad version");

    let mut w = base.words.clone();
    w[2] = 2;
    expect_err(&w, STATUS_HIT1_BAD_FLAGS, "unknown header flag bit1");

    let mut w = base.words.clone();
    w[2] = HIT1_FLAG_HAS_TRANSFORMS;
    expect_err(&w, STATUS_HIT1_BAD_FLAGS, "transform flag set with 0 transforms");

    let mut w = base.words.clone();
    w[14] = 1;
    expect_err(&w, STATUS_HIT1_BAD_LAYOUT, "reserved0 nonzero");

    let mut w = base.words.clone();
    w[15] = 1;
    expect_err(&w, STATUS_HIT1_BAD_LAYOUT, "reserved1 nonzero");

    let mut w = base.words.clone();
    w[3] = w[3] as u32 + 1;
    expect_err(&w, STATUS_HIT1_BAD_LAYOUT, "totalWords mismatch");

    let mut w = base.words.clone();
    w[5] = 8;
    expect_err(&w, STATUS_HIT1_BAD_LAYOUT, "node section inside header");

    let mut w = base.words.clone();
    w[5] = w[3];
    expect_err(&w, STATUS_HIT1_BAD_LAYOUT, "node section out of bounds");

    let mut w = base.words.clone();
    // child section overlaps the node section
    w[6] = 1;
    w[7] = 16;
    w[3] = (w[3] as u32) + 1;
    w.resize(w.len() + 1, 0);
    expect_err(&w, STATUS_HIT1_BAD_LAYOUT, "overlapping node/child sections");

    let mut w = base.words.clone();
    // empty style section with out-of-bounds offset
    w[8] = 0;
    w[9] = w[3] as u32 + 5;
    expect_err(&w, STATUS_HIT1_BAD_LAYOUT, "empty section offset out of bounds");

    // Empty section offset 0 or in-bounds is accepted (single-node scene with
    // no children / styles / boxes / transforms).
    let mut b1 = SceneBuilder::new();
    b1.node(NodeSpec::element(1).box_rect(0.0, 0.0, 10.0, 10.0));
    let single = b1.build();
    assert!(decode_scene(&single.words).is_ok());
    let mut w = single.words.clone();
    w[6] = 0;
    w[7] = 0;
    assert!(decode_scene(&w).is_ok(), "empty child section offset 0 accepted");
    let mut w = single.words.clone();
    w[6] = 0;
    w[7] = 16;
    assert!(decode_scene(&w).is_ok(), "empty child section in-bounds offset accepted");

    // Truncated header and empty stream.
    expect_err(&base.words[..8], STATUS_HIT1_BAD_LAYOUT, "truncated header");
    expect_err(&[], STATUS_HIT1_BAD_LAYOUT, "empty words");
    // Empty scene (0 nodes) is valid and yields no hits.
    let mut empty = vec![0u32; 16];
    empty[0] = HIT1_MAGIC;
    empty[1] = HIT1_VERSION;
    empty[3] = 16;
    let scene = decode_scene(&empty).expect("empty scene decodes");
    assert!(hit_test(&scene, 1.0, 1.0, false).hits.is_empty());
    assert!(hit_test(&scene, 1.0, 1.0, true).hits.is_empty());
}

#[test]
fn node_row_negative_matrix() {
    let base = simple_scene();
    assert!(decode_scene(&base.words).is_ok());

    let mut w = base.words.clone();
    w[base.node_word(1, 10)] = 1;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "node reserved word 10 nonzero");

    let mut w = base.words.clone();
    w[base.node_word(1, 15)] = 1;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "node reserved word 15 nonzero");

    let mut w = base.words.clone();
    w[base.node_word(1, 7)] = 4;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "node kind 4");

    let mut w = base.words.clone();
    w[base.node_word(1, 8)] = 0x100;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "node flag bit8");

    let mut w = base.words.clone();
    w[base.node_word(1, 7)] = 1; // text kind, flag bit7 clear
    expect_err(&w, STATUS_HIT1_BAD_ROW, "text kind without text flag");

    let mut w = base.words.clone();
    w[base.node_word(1, 8)] |= NODE_FLAG_TEXT; // element with text flag
    expect_err(&w, STATUS_HIT1_BAD_ROW, "element with text flag");

    let mut w = base.words.clone();
    w[base.node_word(1, 6)] = 65;
    expect_err(&w, STATUS_HIT1_OUT_OF_RANGE, "box_count above 64");

    let mut w = base.words.clone();
    w[base.node_word(1, 5)] = 1;
    w[base.node_word(1, 6)] = 1;
    expect_err(&w, STATUS_HIT1_OUT_OF_RANGE, "box range out of bounds");

    let mut w = base.words.clone();
    w[base.node_word(1, 1)] = 1;
    w[base.node_word(1, 2)] = 1;
    expect_err(&w, STATUS_HIT1_OUT_OF_RANGE, "child range out of bounds");

    let mut w = base.words.clone();
    w[base.node_word(1, 4)] = 1; // style_row out of range
    expect_err(&w, STATUS_HIT1_OUT_OF_RANGE, "style_row out of range");

    let mut w = base.words.clone();
    w[base.node_word(1, 9)] = 0; // transform_row out of range (0 transforms)
    expect_err(&w, STATUS_HIT1_OUT_OF_RANGE, "transform_row out of range");

    let mut w = base.words.clone();
    w[base.node_word(1, 0)] = (-2i32) as u32;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "parent -2");

    let mut w = base.words.clone();
    w[base.node_word(1, 0)] = 1;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "self parent");

    let mut w = base.words.clone();
    w[base.node_word(1, 0)] = 9;
    expect_err(&w, STATUS_HIT1_OUT_OF_RANGE, "parent out of range");

    let mut w = base.words.clone();
    w[base.node_word(1, 8)] = NODE_FLAG_POSITION_FIXED | NODE_FLAG_POSITION_ABSOLUTE;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "both position override flags");

    // Text with children is rejected.
    let mut b = SceneBuilder::new();
    let t = b.node(NodeSpec::text(1));
    b.node(NodeSpec::element(2).parent(t));
    expect_err(&b.build().words, STATUS_HIT1_BAD_ROW, "text node with children");

    // Comment with boxes/style/transform rejected.
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    let c = b.node(NodeSpec::comment(1).style(st));
    let _ = c;
    expect_err(&b.build().words, STATUS_HIT1_BAD_ROW, "comment with style row");

    let mut b = SceneBuilder::new();
    b.node(NodeSpec::comment(1).box_rect(0.0, 0.0, 10.0, 10.0));
    expect_err(&b.build().words, STATUS_HIT1_BAD_ROW, "comment with box");

    // Document with a style row rejected.
    let mut b = SceneBuilder::new();
    let st = b.style(StyleSpec::computed());
    b.node(NodeSpec::document(1).style(st));
    expect_err(&b.build().words, STATUS_HIT1_BAD_ROW, "document with style row");
}

#[test]
fn tree_and_box_negative_matrix() {
    // Child entry out of range.
    let mut b = SceneBuilder::new();
    let r = b.node(NodeSpec::element(1));
    b.node(NodeSpec::element(2).parent(r));
    let built = b.build();
    let mut w = built.words.clone();
    w[built.child_offset] = 5;
    expect_err(&w, STATUS_HIT1_OUT_OF_RANGE, "child entry out of range");

    // Parent/child mismatch.
    let mut w = built.words.clone();
    w[built.node_word(1, 0)] = (-1i32) as u32;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "parent/child mismatch");

    // Sum child_count mismatch (unreferenced CSR entry).
    let mut w = built.words.clone();
    w[built.node_word(0, 2)] = 0;
    expect_err(&w, STATUS_HIT1_OUT_OF_RANGE, "sum child_count mismatch");

    // Duplicate child reference (two parents claim the same node).
    let mut b = SceneBuilder::new();
    let r = b.node(NodeSpec::element(1));
    let p2 = b.node(NodeSpec::element(2).parent(r));
    let c = b.node(NodeSpec::element(3).parent(r));
    let _ = (p2, c);
    let built = b.build();
    let mut w = built.words.clone();
    // point child 1's parent at node 2 instead of 0; node 0 still lists it
    w[built.node_word(1, 0)] = 2;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "parent mismatch after mutation");

    // Cycle: two nodes parent each other, no root.
    let mut b = SceneBuilder::new();
    let a = b.node(NodeSpec::element(1).parent(1));
    b.node(NodeSpec::element(2).parent(a));
    expect_err(&b.build().words, STATUS_HIT1_BAD_ROW, "self-parent cycle");

    let mut b = SceneBuilder::new();
    let a = b.node(NodeSpec::element(1));
    let c = b.node(NodeSpec::element(2).parent(a));
    let built = b.build();
    let mut w = built.words.clone();
    w[built.node_word(0, 0)] = c as u32;
    // children: root lists c; c lists nothing; sum children = 1 ok; ref_count[c]=1 but parent of c = a
    expect_err(&w, STATUS_HIT1_BAD_ROW, "parent/child mismatch cycle attempt");

    // Box rows.
    let mut b = SceneBuilder::new();
    let r = b.node(NodeSpec::element(1));
    b.node(NodeSpec::element(2).parent(r).box_rect(0.0, 0.0, 10.0, 10.0));
    let built = b.build();
    assert!(decode_scene(&built.words).is_ok());
    let base_box = 1; // node 1 has the single box row at index 0

    let mut w = built.words.clone();
    w[built.box_word(0, 2)] = 2;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "box flag bit1");

    let mut w = built.words.clone();
    w[built.box_word(0, 3)] = 1;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "box reserved word3");

    let mut w = built.words.clone();
    w[built.box_word(0, 12)] = 1;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "box reserved word12");

    let mut w = built.words.clone();
    w[built.box_word(0, 4)] = f32::NAN.to_bits();
    expect_err(&w, STATUS_HIT1_NON_FINITE_GEOMETRY, "box NaN x");

    let mut w = built.words.clone();
    w[built.box_word(0, 5)] = f32::INFINITY.to_bits();
    expect_err(&w, STATUS_HIT1_NON_FINITE_GEOMETRY, "box Inf y");

    let mut w = built.words.clone();
    w[built.box_word(0, 6)] = f32_bits(-1.0);
    expect_err(&w, STATUS_HIT1_BAD_ROW, "box negative width");

    let mut w = built.words.clone();
    w[built.box_word(0, 7)] = f32_bits(-1.0);
    expect_err(&w, STATUS_HIT1_BAD_ROW, "box negative height");

    let mut w = built.words.clone();
    w[built.box_word(0, 8)] = 1;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "clip words nonzero without flag");

    let mut w = built.words.clone();
    w[built.box_word(0, 2)] = 1;
    w[built.box_word(0, 8)] = f32::NAN.to_bits();
    expect_err(&w, STATUS_HIT1_NON_FINITE_GEOMETRY, "clip NaN x");

    let mut w = built.words.clone();
    w[built.box_word(0, 2)] = 1;
    w[built.box_word(0, 10)] = f32_bits(-5.0);
    expect_err(&w, STATUS_HIT1_BAD_ROW, "clip negative width");

    let mut w = built.words.clone();
    w[built.box_word(0, 0)] = 9;
    expect_err(&w, STATUS_HIT1_OUT_OF_RANGE, "box node_row out of range");

    let mut w = built.words.clone();
    w[built.box_word(0, 1)] = 1;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "box_index wrong");

    let mut w = built.words.clone();
    w[built.box_word(0, 0)] = 0;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "box node_row mismatch");

    let _ = base_box;
    // Unreferenced extra box row.
    let mut b = SceneBuilder::new();
    let r = b.node(NodeSpec::element(1));
    b.node(
        NodeSpec::element(2)
            .parent(r)
            .box_rect(0.0, 0.0, 10.0, 10.0)
            .box_rect(20.0, 0.0, 10.0, 10.0),
    );
    let built = b.build();
    assert!(decode_scene(&built.words).is_ok());
    let mut w = built.words.clone();
    w[built.node_word(1, 6)] = 1; // box_count 1, boxCount 2
    expect_err(&w, STATUS_HIT1_OUT_OF_RANGE, "uncovered box row");
}

#[test]
fn style_row_negative_matrix() {
    fn scene_with_style(spec: StyleSpec) -> Built {
        let mut b = SceneBuilder::new();
        let st = b.style(spec);
        b.node(NodeSpec::element(1).style(st).box_rect(0.0, 0.0, 10.0, 10.0));
        b.build()
    }
    let mut s = StyleSpec::computed();
    s.rev = 2;
    expect_err(&scene_with_style(s).words, STATUS_HIT1_BAD_ROW, "style rev 2");

    let mut s = StyleSpec::computed();
    s.rev = 0;
    s.display_override = 1;
    let built = scene_with_style(s);
    let mut w = built.words.clone();
    w[built.style_word(0, 120)] = 1;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "rev0 word120 nonzero");
    let mut w = built.words.clone();
    w[built.style_word(0, 127)] = 1;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "rev0 word127 nonzero");

    let mut s = StyleSpec::computed();
    s.rev = 1;
    s.display_override = 22;
    expect_err(&scene_with_style(s).words, STATUS_HIT1_BAD_ROW, "rev1 displayOverride 22");

    let mut s = StyleSpec::computed();
    s.rev = 1;
    s.text_overflow = 3;
    expect_err(&scene_with_style(s).words, STATUS_HIT1_BAD_ROW, "rev1 textOverflow 3");

    let mut s = StyleSpec::computed();
    s.rev = 1;
    s.vertical_align_unit = 7;
    expect_err(&scene_with_style(s).words, STATUS_HIT1_BAD_ROW, "rev1 vertical align unit 7");

    let mut s = StyleSpec::computed();
    s.rev = 1;
    s.vertical_align_unit = 0;
    s.vertical_align_value = 1;
    expect_err(&scene_with_style(s).words, STATUS_HIT1_BAD_ROW, "rev1 unit0 with value");

    let mut s = StyleSpec::computed();
    s.rev = 1;
    s.vertical_align_unit = 1;
    s.vertical_align_value = f32::NAN.to_bits();
    expect_err(&scene_with_style(s).words, STATUS_HIT1_BAD_ROW, "rev1 vertical align NaN");

    let mut s = StyleSpec::computed();
    s.rev = 1;
    s.transform_pct_flags = 16;
    expect_err(&scene_with_style(s).words, STATUS_HIT1_BAD_ROW, "rev1 transform flags 16");

    let mut s = StyleSpec::computed();
    s.rev = 1;
    s.text_overflow = 2;
    s.vertical_align_unit = 2;
    s.vertical_align_value = f32_bits(1.5);
    s.transform_pct_flags = 0x0f;
    s.display_override = 12;
    assert!(decode_scene(&scene_with_style(s).words).is_ok(), "valid rev1 accepted");

    let mut s = StyleSpec::computed();
    s.display = 15;
    expect_err(&scene_with_style(s).words, STATUS_HIT1_BAD_ROW, "display code 15");

    let mut s = StyleSpec::computed();
    s.position = 6;
    expect_err(&scene_with_style(s).words, STATUS_HIT1_BAD_ROW, "position code 6");

    let mut s = StyleSpec::computed();
    s.overflow = 6;
    expect_err(&scene_with_style(s).words, STATUS_HIT1_BAD_ROW, "overflow code 6");

    let mut s = StyleSpec::computed();
    s.overflow_x = 6;
    expect_err(&scene_with_style(s).words, STATUS_HIT1_BAD_ROW, "overflow_x code 6");

    let mut s = StyleSpec::computed();
    s.z_kind = 3;
    expect_err(&scene_with_style(s).words, STATUS_HIT1_BAD_ROW, "z-index kind 3");

    let mut s = StyleSpec::computed();
    s.opacity_kind = 2;
    expect_err(&scene_with_style(s).words, STATUS_HIT1_BAD_ROW, "opacity kind 2");

    let mut s = StyleSpec::computed();
    s.opacity = f32::NAN;
    expect_err(&scene_with_style(s).words, STATUS_HIT1_BAD_ROW, "opacity NaN");

    let mut s = StyleSpec::computed();
    s.visibility = 3;
    expect_err(&scene_with_style(s).words, STATUS_HIT1_BAD_ROW, "visibility code 3");

    let mut s = StyleSpec::computed();
    s.pointer_events = 2;
    expect_err(&scene_with_style(s).words, STATUS_HIT1_BAD_ROW, "pointer-events code 2");

    let mut s = StyleSpec::computed();
    s.radius[0] = f32::NAN;
    expect_err(&scene_with_style(s).words, STATUS_HIT1_NON_FINITE_GEOMETRY, "radius NaN");

    // Rev1 reserved word 126 nonzero.
    let built = scene_with_style({
        let mut s = StyleSpec::computed();
        s.rev = 1;
        s
    });
    let mut w = built.words.clone();
    w[built.style_word(0, 126)] = 1;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "rev1 reserved 126");
    let mut w = built.words.clone();
    w[built.style_word(0, 127)] = 1;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "rev1 reserved 127");
}

#[test]
fn transform_row_negative_matrix() {
    fn scene_with_transform(spec: TransformSpec) -> Built {
        let mut b = SceneBuilder::new();
        let st = b.style(StyleSpec::computed());
        let tr = b.transform(spec);
        b.node(
            NodeSpec::element(1)
                .style(st)
                .transform(tr)
                .box_rect(0.0, 0.0, 10.0, 10.0),
        );
        b.build()
    }
    let base = scene_with_transform(TransformSpec::origin([1.0, 0.0, 0.0, 1.0, 5.0, 0.0]));
    assert!(decode_scene(&base.words).is_ok());

    let mut w = base.words.clone();
    w[base.transform_word(0, 0)] = f32::NAN.to_bits();
    expect_err(&w, STATUS_HIT1_NON_FINITE_GEOMETRY, "matrix NaN");

    let mut w = base.words.clone();
    w[base.transform_word(0, 6)] = f32::INFINITY.to_bits();
    expect_err(&w, STATUS_HIT1_NON_FINITE_GEOMETRY, "pct NaN/Inf");

    let mut w = base.words.clone();
    w[base.transform_word(0, 10)] = 4;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "unknown transform flag bit2");

    let mut w = base.words.clone();
    w[base.transform_word(0, 17)] = 1;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "transform reserved word17");

    let mut w = base.words.clone();
    w[base.transform_word(0, 11)] = 7;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "origin unit 7");

    // Origin unit 6 (unresolved token -> box center) is a valid unit code.
    let mut w = base.words.clone();
    w[base.transform_word(0, 11)] = 6;
    w[base.transform_word(0, 13)] = 6;
    assert!(decode_scene(&w).is_ok(), "origin unit 6 accepted");

    let mut w = base.words.clone();
    w[base.transform_word(0, 12)] = f32::NAN.to_bits();
    expect_err(&w, STATUS_HIT1_NON_FINITE_GEOMETRY, "origin value NaN");

    let mut w = base.words.clone();
    w[base.transform_word(0, 10)] = 0;
    w[base.transform_word(0, 11)] = 1;
    expect_err(&w, STATUS_HIT1_BAD_ROW, "origin flag clear with nonzero origin words");

    let mut w = base.words.clone();
    w[base.transform_word(0, 10)] = 0;
    w[base.transform_word(0, 11)] = 0;
    w[base.transform_word(0, 12)] = 0;
    w[base.transform_word(0, 13)] = 0;
    w[base.transform_word(0, 14)] = 0;
    assert!(decode_scene(&w).is_ok(), "origin-clear row valid");

    // Baked shift on a non-pure-translation base matrix.
    let built = scene_with_transform(
        TransformSpec::origin([2.0, 0.0, 0.0, 2.0, 0.0, 0.0]).with_baked(5.0, 0.0),
    );
    expect_err(&built.words, STATUS_HIT1_BAD_ROW, "baked shift non-translation");

    let built = scene_with_transform(
        TransformSpec::origin([1.0, 0.0, 0.0, 1.0, 5.0, 0.0]).with_baked(f32::NAN, 0.0),
    );
    expect_err(&built.words, STATUS_HIT1_NON_FINITE_GEOMETRY, "baked shift NaN");

    let mut w = base.words.clone();
    w[base.transform_word(0, 15)] = f32_bits(1.0);
    expect_err(&w, STATUS_HIT1_BAD_ROW, "baked words nonzero without flag");

    let built = scene_with_transform(TransformSpec::local_matrix([1.0, 0.0, 0.0, 1.0, 5.0, 0.0]));
    assert!(decode_scene(&built.words).is_ok(), "localMatrix row valid");
}

#[test]
fn atomicity_failed_set_scene_preserves_scene_and_results() {
    let h = air_hit_session_new();
    let valid = simple_scene();
    assert_eq!(set_scene_words(h, &valid.words), STATUS_OK);
    assert_eq!(air_hit_test(h, 50.0, 50.0, 0), STATUS_OK);
    assert_eq!(read_hits(h), vec![1]);
    assert_eq!(read_path(h), vec![1]);

    let mut bad = valid.words.clone();
    bad[0] = 0;
    assert_eq!(set_scene_words(h, &bad), STATUS_HIT1_BAD_MAGIC);
    assert_eq!(air_hit_last_status(h), STATUS_HIT1_BAD_MAGIC);
    // Previous scene and results are intact.
    assert_eq!(read_hits(h), vec![1]);
    assert_eq!(read_path(h), vec![1]);
    assert_eq!(air_hit_test(h, 50.0, 50.0, 0), STATUS_OK);
    assert_eq!(read_hits(h), vec![1]);
    assert_eq!(air_hit_test(h, 500.0, 500.0, 0), STATUS_OK);
    assert!(read_hits(h).is_empty());

    // Successful replacement clears result buffers and sets last_status OK.
    assert_eq!(air_hit_test(h, 50.0, 50.0, 0), STATUS_OK);
    assert_eq!(read_hits(h), vec![1]);
    let mut other = SceneBuilder::new();
    let st = other.style(StyleSpec::computed());
    other.node(NodeSpec::element(5).style(st).box_rect(0.0, 0.0, 10.0, 10.0));
    assert_eq!(set_scene_words(h, &other.build().words), STATUS_OK);
    assert_eq!(air_hit_last_status(h), STATUS_OK);
    assert_eq!(air_hit_hit_count(h), 0);
    assert_eq!(air_hit_path_count(h), 0);
    assert_eq!(air_hit_test(h, 50.0, 50.0, 0), STATUS_OK);
    assert!(read_hits(h).is_empty());
    assert_eq!(air_hit_test(h, 5.0, 5.0, 0), STATUS_OK);
    assert_eq!(read_hits(h), vec![0]);
    assert_eq!(read_path(h), vec![0]);
    assert_eq!(air_hit_session_free(h), STATUS_OK);
}

#[test]
fn fuzz_mutations_and_truncations_never_panic() {
    let base = simple_scene().words;
    // All truncations are rejected.
    for len in 0..base.len() {
        assert!(decode_scene(&base[..len]).is_err(), "truncation {len} must reject");
    }
    let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut next = || {
        state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (state >> 33) as u32
    };
    let allowed = [
        STATUS_INVALID_ARGUMENT,
        STATUS_HIT1_BAD_MAGIC,
        STATUS_HIT1_BAD_VERSION,
        STATUS_HIT1_BAD_FLAGS,
        STATUS_HIT1_BAD_LAYOUT,
        STATUS_HIT1_OUT_OF_RANGE,
        STATUS_HIT1_BAD_ROW,
        STATUS_HIT1_NON_FINITE_GEOMETRY,
    ];
    for _ in 0..3000 {
        let mut w = base.clone();
        let mutations = 1 + (next() % 4) as usize;
        for _ in 0..mutations {
            let idx = (next() as usize) % w.len();
            let pick = next() % 6;
            w[idx] = match pick {
                0 => 0,
                1 => u32::MAX,
                2 => f32::NAN.to_bits(),
                3 => f32::INFINITY.to_bits(),
                4 => next(),
                _ => w[idx] ^ (1u32 << (next() % 32)),
            };
        }
        if let Err(status) = decode_scene(&w) {
            assert!(allowed.contains(&status), "unexpected status {status}");
        }
    }
}
