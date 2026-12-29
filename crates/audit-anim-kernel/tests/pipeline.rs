//! Full-pipeline integration test through the safe Rust session API:
//! UST1 doc encode/decode -> KEY1 keyframes -> sample -> output rows and
//! output UST1 side tables -> stateful transition frames.

use audit_anim_kernel::anim::{
    ANIM_ENTRY_KIND_ANIMATION, ANIM_ENTRY_KIND_TRANSITION, EASING_KIND_KEYWORD,
};
use audit_anim_kernel::key1::KEY1_MAGIC;
use audit_anim_kernel::session::{KernelSession, SAMPLE_FLAG_ANIMATIONS, SAMPLE_FLAG_TRANSITIONS};
use audit_anim_kernel::style_row::{
    WORD_ANIMATIONS_REF, WORD_OPACITY_KIND, WORD_OPACITY_VALUE, WORD_TRANSFORM_REF,
};
use audit_anim_kernel::{
    STATUS_OK, STATUS_SIDE_TABLES_NOT_SET,
};
use audit_ust1::{
    AnimationEntry, AnimationsRow, SideTables, TransformRow, Ust1Document,
};

fn keyframes_blob(strings: &[&str], keyframes: &[(u32, u32, u32)], stops: &[(f32, u32, u32)]) -> Vec<u32> {
    let mut pool: Vec<u32> = Vec::new();
    for s in strings {
        let bytes = s.as_bytes();
        pool.push(bytes.len() as u32);
        for c in bytes.chunks(4) {
            let mut b = [0u8; 4];
            b[..c.len()].copy_from_slice(c);
            pool.push(u32::from_le_bytes(b));
        }
    }
    let keyframe_offset = 12usize;
    let stop_offset = keyframe_offset + keyframes.len() * 4;
    let pool_offset = stop_offset + stops.len() * 4;
    let total = pool_offset + pool.len();
    let mut w = vec![0u32; total];
    w[0] = KEY1_MAGIC;
    w[1] = 1;
    w[2] = 0;
    w[3] = total as u32;
    w[4] = strings.len() as u32;
    w[5] = if strings.is_empty() { 0 } else { pool_offset as u32 };
    w[6] = keyframes.len() as u32;
    w[7] = if keyframes.is_empty() { 0 } else { keyframe_offset as u32 };
    w[8] = stops.len() as u32;
    w[9] = if stops.is_empty() { 0 } else { stop_offset as u32 };
    for (i, k) in keyframes.iter().enumerate() {
        w[keyframe_offset + i * 4] = k.0;
        w[keyframe_offset + i * 4 + 1] = k.1;
        w[keyframe_offset + i * 4 + 2] = k.2;
    }
    for (i, s) in stops.iter().enumerate() {
        w[stop_offset + i * 4] = if s.0 == 0.0 { 0 } else { s.0.to_bits() };
        w[stop_offset + i * 4 + 1] = s.1;
        w[stop_offset + i * 4 + 2] = s.2;
    }
    w[pool_offset..].copy_from_slice(&pool);
    w
}

fn animation_entry(keyframes_ref: u32) -> AnimationEntry {
    AnimationEntry {
        entry_kind: ANIM_ENTRY_KIND_ANIMATION,
        keyframes_ref,
        property_id: 0,
        duration: 1.0,
        delay: 0.0,
        easing_kind: EASING_KIND_KEYWORD,
        easing_keyword: 1,
        bezier_x1: 0.0,
        bezier_y1: 0.0,
        bezier_x2: 0.0,
        bezier_y2: 0.0,
        steps_count: 0,
        steps_position: 0,
        iteration_kind: 1,
        iteration_count: 1.0,
        direction: 1,
        fill_mode: 1,
        play_state: 1,
        easing_stops: Vec::new(),
    }
}

fn transition_entry(property_id: u32, duration: f32) -> AnimationEntry {
    AnimationEntry {
        entry_kind: ANIM_ENTRY_KIND_TRANSITION,
        keyframes_ref: 0,
        property_id,
        duration,
        delay: 0.0,
        easing_kind: EASING_KIND_KEYWORD,
        easing_keyword: 1,
        bezier_x1: 0.0,
        bezier_y1: 0.0,
        bezier_x2: 0.0,
        bezier_y2: 0.0,
        steps_count: 0,
        steps_position: 0,
        iteration_kind: 0,
        iteration_count: 0.0,
        direction: 0,
        fill_mode: 0,
        play_state: 0,
        easing_stops: Vec::new(),
    }
}

fn style_row(opacity: f32, animations_ref: u32, transform_ref: u32) -> [u32; 128] {
    let mut row = [0u32; 128];
    row[75] = 1;
    row[76] = 16.0f32.to_bits();
    row[WORD_OPACITY_KIND] = 1;
    row[WORD_OPACITY_VALUE] = opacity.to_bits();
    row[WORD_ANIMATIONS_REF] = animations_ref;
    row[WORD_TRANSFORM_REF] = transform_ref;
    row[93 + 3] = 1.0f32.to_bits();
    row[97 + 3] = 1.0f32.to_bits();
    row
}

fn node_row(node_id: i32, style_row: u32) -> [u32; 8] {
    [(-1i32) as u32, 0, 0, node_id as u32, style_row, 0, 0, 0]
}

#[test]
fn animation_pipeline_and_output_rows() {
    let mut doc_tables = SideTables::default();
    doc_tables.animations.push(AnimationsRow { entries: vec![animation_entry(1)] });
    let doc = Ust1Document {
        style_count: 0,
        strings: vec!["fade".to_string()],
        tables: doc_tables,
    };
    let bytes = audit_ust1::encode(&doc).unwrap();
    let kf = keyframes_blob(
        &["fade", "opacity: 1", "opacity: 0"],
        &[(1, 0, 2)],
        &[(0.0, 2, 0), (1.0, 3, 0)],
    );
    let mut session = KernelSession::new();
    assert_eq!(session.sample(0.0, &[0u32; 128], &[0u32; 8], 1), STATUS_SIDE_TABLES_NOT_SET);
    assert_eq!(session.set_side_tables_bytes(&bytes), STATUS_OK);
    assert_eq!(session.set_keyframes_words(&kf), STATUS_OK);
    let row = style_row(0.25, 1, 0);
    let node = node_row(7, 0);
    assert_eq!(session.sample(250.0, &row, &node, SAMPLE_FLAG_ANIMATIONS), STATUS_OK);
    assert_eq!(session.styles_count(), 1);
    let out = session.styles_out();
    assert_eq!(out.len(), 128);
    assert_eq!(out[WORD_OPACITY_KIND], 1);
    let opacity = f32::from_bits(out[WORD_OPACITY_VALUE]) as f64;
    assert!((opacity - 0.75).abs() < 1e-6, "opacity={opacity}");
    assert_eq!(session.side_tables_word_count(), 0, "no side-table override");
}

#[test]
fn transform_override_emits_non_canonical_output_stream() {
    let mut tables = SideTables::default();
    tables.animations.push(AnimationsRow { entries: vec![animation_entry(1)] });
    tables.transforms.push(TransformRow {
        matrix: [1.0, 0.0, 0.0, 1.0, 5.0, 6.0],
        ..Default::default()
    });
    let doc = Ust1Document { style_count: 0, strings: vec!["mv".to_string()], tables };
    let bytes = audit_ust1::encode(&doc).unwrap();
    let kf = keyframes_blob(
        &["mv", "transform: translateX(0px)", "transform: translateX(40px)"],
        &[(1, 0, 2)],
        &[(0.0, 2, 0), (1.0, 3, 0)],
    );
    let mut session = KernelSession::new();
    assert_eq!(session.set_side_tables_bytes(&bytes), STATUS_OK);
    assert_eq!(session.set_keyframes_words(&kf), STATUS_OK);
    let row = style_row(1.0, 1, 1);
    let node = node_row(1, 0);
    assert_eq!(session.sample(500.0, &row, &node, 1), STATUS_OK);
    let out = session.styles_out();
    let new_ref = out[WORD_TRANSFORM_REF];
    assert_eq!(new_ref, 2, "appended transform row id");
    assert!(session.side_tables_word_count() > 0);
    let out_bytes = audit_anim_kernel::output::words_to_bytes(session.side_tables_out());
    let decoded = audit_ust1::decode_with_header(&out_bytes).unwrap();
    assert!(!decoded.header.is_canonical());
    assert_eq!(decoded.document.tables.transforms.len(), 2);
    let matrix = decoded.document.tables.transforms[1].matrix;
    assert!((matrix[4] - 20.0).abs() < 1e-4, "tx={}", matrix[4]);
    assert_eq!(decoded.document.strings, doc.strings);
}

#[test]
fn transition_registry_frames_through_session() {
    let mut tables = SideTables::default();
    tables.animations.push(AnimationsRow {
        entries: vec![transition_entry(1, 0.4)],
    });
    let doc = Ust1Document {
        style_count: 0,
        strings: vec!["opacity".to_string()],
        tables,
    };
    let bytes = audit_ust1::encode(&doc).unwrap();
    let mut session = KernelSession::new();
    assert_eq!(session.set_side_tables_bytes(&bytes), STATUS_OK);
    let node = node_row(9, 0);
    let flags = SAMPLE_FLAG_TRANSITIONS;
    // Baseline at t=0 (opacity 1).
    assert_eq!(session.sample(0.0, &style_row(1.0, 1, 0), &node, flags), STATUS_OK);
    assert_eq!(f32::from_bits(session.styles_out()[WORD_OPACITY_VALUE]), 1.0);
    // Change to opacity 0 at t=100 -> track starts, elapsed 0 -> from 1.
    assert_eq!(session.sample(100.0, &style_row(0.0, 1, 0), &node, flags), STATUS_OK);
    assert_eq!(f32::from_bits(session.styles_out()[WORD_OPACITY_VALUE]), 1.0);
    // Mid track at t=300 -> 0.5.
    assert_eq!(session.sample(300.0, &style_row(0.0, 1, 0), &node, flags), STATUS_OK);
    let mid = f32::from_bits(session.styles_out()[WORD_OPACITY_VALUE]);
    assert!((mid - 0.5).abs() < 1e-6, "mid={mid}");
    // Settled at t=600 -> 0, track dropped; next frame stays 0.
    assert_eq!(session.sample(600.0, &style_row(0.0, 1, 0), &node, flags), STATUS_OK);
    assert_eq!(f32::from_bits(session.styles_out()[WORD_OPACITY_VALUE]), 0.0);
    assert_eq!(session.sample(700.0, &style_row(0.0, 1, 0), &node, flags), STATUS_OK);
    assert_eq!(f32::from_bits(session.styles_out()[WORD_OPACITY_VALUE]), 0.0);
}
