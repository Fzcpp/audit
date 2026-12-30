//! Default build (without the opt-in `anim-v2` feature): the extension flag
//! bits stay unknown and rejected, and the frozen default path is unchanged.
#![cfg(not(feature = "anim-v2"))]

use audit_anim_kernel::session::{KernelSession, SAMPLE_FLAG_ANIMATIONS};
use audit_anim_kernel::style_row::{WORD_ANIMATIONS_REF, WORD_OPACITY_KIND, WORD_OPACITY_VALUE};
use audit_anim_kernel::{STATUS_INVALID_ARGUMENT, STATUS_OK};
use audit_ust1::{AnimationEntry, AnimationsRow, SideTables, Ust1Document};

fn doc_bytes() -> Vec<u8> {
    let entry = AnimationEntry {
        entry_kind: 1,
        keyframes_ref: 0,
        property_id: 0,
        duration: 1.0,
        delay: 0.0,
        easing_kind: 1,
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
    };
    let mut tables = SideTables::default();
    tables.animations.push(AnimationsRow { entries: vec![entry] });
    let doc = Ust1Document { style_count: 0, strings: Vec::new(), tables };
    audit_ust1::encode(&doc).unwrap()
}

fn style_row() -> [u32; 128] {
    let mut row = [0u32; 128];
    row[75] = 1;
    row[76] = 16.0f32.to_bits();
    row[WORD_OPACITY_KIND] = 1;
    row[WORD_OPACITY_VALUE] = 1.0f32.to_bits();
    row[93 + 3] = 1.0f32.to_bits();
    row[97 + 3] = 1.0f32.to_bits();
    row[WORD_ANIMATIONS_REF] = 1;
    row
}

fn node_row() -> [u32; 8] {
    [(-1i32) as u32, 0, 0, 1, 0, 0, 0, 0]
}

#[test]
fn default_build_rejects_anim_v2_context_and_metadata_flags() {
    let mut session = KernelSession::new();
    assert_eq!(session.set_side_tables_bytes(&doc_bytes()), STATUS_OK);
    let row = style_row();
    let node = node_row();
    // Flags bit2 (context) / bit3 (metadata) are unknown without anim-v2.
    assert_eq!(session.sample(0.0, &row, &node, 1 << 2), STATUS_INVALID_ARGUMENT);
    assert_eq!(session.sample(0.0, &row, &node, 1 << 3), STATUS_INVALID_ARGUMENT);
    assert_eq!(session.sample(0.0, &row, &node, 0xF), STATUS_INVALID_ARGUMENT);
    // The default path still works and emits exactly one 128-word row.
    assert_eq!(session.sample(0.0, &row, &node, SAMPLE_FLAG_ANIMATIONS), STATUS_OK);
    assert_eq!(session.styles_count(), 1);
    assert_eq!(session.styles_out().len(), 128);
    assert_eq!(session.side_tables_word_count(), 0);
}
