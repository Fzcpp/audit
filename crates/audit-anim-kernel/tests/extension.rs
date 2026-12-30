//! M279 `anim-v2` ABI gap closure tests: context input block
//! (`SAMPLE_FLAG_CONTEXT`: viewport / rootFontSize / startMs / per-record
//! pause elapsed), metadata output block (`SAMPLE_FLAG_METADATA`: override
//! masks, transition counters, active track inspection) and their fail-closed
//! validation.
#![cfg(feature = "anim-v2")]

use audit_anim_kernel::anim::{
    ANIM_ENTRY_KIND_ANIMATION, ANIM_ENTRY_KIND_TRANSITION, EASING_KIND_KEYWORD,
};
use audit_anim_kernel::extension::{
    encode_context_table, CONTEXT_FLAG_PAUSE_ELAPSED, CONTEXT_FLAG_ROOT_FONT_SIZE,
    CONTEXT_FLAG_START_MS, CONTEXT_FLAG_VIEWPORT, CONTEXT_HEADER_WORDS, CONTEXT_MAGIC,
    METADATA_HEADER_WORDS, METADATA_MAGIC, METADATA_NODE_RECORD_WORDS, METADATA_VERSION,
    OVERRIDE_BIT_BORDER_STYLE, OVERRIDE_BIT_OPACITY, OVERRIDE_BIT_SHADOW,
};
use audit_anim_kernel::key1::KEY1_MAGIC;
use audit_anim_kernel::sample::{PauseElapsed, SampleContext};
use audit_anim_kernel::session::{
    KernelSession, SAMPLE_FLAG_ANIMATIONS, SAMPLE_FLAG_CONTEXT, SAMPLE_FLAG_METADATA,
    SAMPLE_FLAG_TRANSITIONS,
};
use audit_anim_kernel::style_row::{
    WORD_ANIMATIONS_REF, WORD_BORDER_STYLE, WORD_OPACITY_KIND, WORD_OPACITY_VALUE,
    WORD_SHADOW_REF, WORD_TRANSFORM_REF,
};
use audit_anim_kernel::{
    STATUS_INVALID_ARGUMENT, STATUS_INVALID_TREE, STATUS_OK, STATUS_SIDE_TABLES_NOT_SET,
};
use audit_ust1::{
    AnimationEntry, AnimationsRow, ShadowLayer, ShadowsRow, SideTables, TransformRow,
    Ust1Document,
};

fn push_f64(out: &mut Vec<u32>, value: f64) {
    let bits = value.to_bits();
    out.push((bits & 0xFFFF_FFFF) as u32);
    out.push((bits >> 32) as u32);
}

fn read_f64(words: &[u32], at: usize) -> f64 {
    let lo = words[at] as u64;
    let hi = words[at + 1] as u64;
    f64::from_bits(lo | (hi << 32))
}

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

fn animation_entry(keyframes_ref: u32, duration: f32, play_state: u32) -> AnimationEntry {
    AnimationEntry {
        entry_kind: ANIM_ENTRY_KIND_ANIMATION,
        keyframes_ref,
        property_id: 0,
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
        iteration_kind: 1,
        iteration_count: 1.0,
        direction: 1,
        fill_mode: 1,
        play_state,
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

fn base_row() -> [u32; 128] {
    let mut row = [0u32; 128];
    row[75] = 1;
    row[76] = 16.0f32.to_bits();
    row[WORD_OPACITY_KIND] = 1;
    row[WORD_OPACITY_VALUE] = 1.0f32.to_bits();
    row[93 + 3] = 1.0f32.to_bits();
    row[97 + 3] = 1.0f32.to_bits();
    row
}

fn node_row(node_id: i32, style_row: u32) -> [u32; 8] {
    [(-1i32) as u32, 0, 0, node_id as u32, style_row, 0, 0, 0]
}

fn context_header(
    flags: u32,
    node_count: u32,
    pause_count: u32,
    vw: f64,
    vh: f64,
    root: f64,
    start: f64,
) -> Vec<u32> {
    let mut v = vec![
        CONTEXT_MAGIC,
        1,
        CONTEXT_HEADER_WORDS as u32,
        node_count,
        flags,
        pause_count,
        0,
        0,
    ];
    push_f64(&mut v, vw);
    push_f64(&mut v, vh);
    push_f64(&mut v, root);
    push_f64(&mut v, start);
    v
}

fn pause_entry(node_row: u32, record_index: u32, elapsed_ms: f64) -> Vec<u32> {
    let mut v = vec![node_row, record_index];
    push_f64(&mut v, elapsed_ms);
    v.extend_from_slice(&[0, 0, 0, 0]);
    v
}

fn doc_bytes(entries: &[AnimationEntry], strings: &[&str]) -> Vec<u8> {
    let mut tables = SideTables::default();
    if !entries.is_empty() {
        tables.animations.push(AnimationsRow { entries: entries.to_vec() });
    }
    let doc = Ust1Document {
        style_count: 0,
        strings: strings.iter().map(|s| s.to_string()).collect(),
        tables,
    };
    audit_ust1::encode(&doc).unwrap()
}

fn output_transform(session: &KernelSession, row: usize) -> [f64; 6] {
    let out = session.styles_out();
    let ref_word = out[row * 128 + WORD_TRANSFORM_REF];
    let bytes = audit_anim_kernel::output::words_to_bytes(session.side_tables_out());
    let decoded = audit_ust1::decode_with_header(&bytes).unwrap();
    let trow = &decoded.document.tables.transforms[(ref_word - 1) as usize];
    [
        trow.matrix[0] as f64,
        trow.matrix[1] as f64,
        trow.matrix[2] as f64,
        trow.matrix[3] as f64,
        trow.matrix[4] as f64,
        trow.matrix[5] as f64,
    ]
}

fn opacity_out(session: &KernelSession, row: usize) -> f32 {
    f32::from_bits(session.styles_out()[row * 128 + WORD_OPACITY_VALUE])
}

fn metadata_of(session: &KernelSession) -> &[u32] {
    &session.styles_out()[session.styles_count() as usize * 128..]
}

fn check_meta_header(meta: &[u32], node_count: usize) {
    assert_eq!(meta.len() >= METADATA_HEADER_WORDS, true);
    assert_eq!(meta[0], METADATA_MAGIC);
    assert_eq!(meta[1], METADATA_VERSION);
    assert_eq!(meta[2], METADATA_HEADER_WORDS as u32);
    assert_eq!(meta[3], node_count as u32);
    assert_eq!(meta[4], METADATA_NODE_RECORD_WORDS as u32);
    assert_eq!(meta[13], meta.len() as u32);
}

// ---------------------------------------------------------------------------
// Context input block (viewport / rootFontSize / startMs / pause elapsed)
// ---------------------------------------------------------------------------

#[test]
fn context_viewport_and_root_font_size_control_length_resolution() {
    let strings = [
        "mv", "transform: translateX(2rem)", "mvw", "transform: translateX(10vw)", "bwp",
        "border-width: 10%",
    ];
    let kf = keyframes_blob(
        &strings,
        &[(1, 0, 2), (3, 2, 2), (5, 4, 2)],
        &[
            (0.0, 2, 0),
            (1.0, 2, 0),
            (0.0, 4, 0),
            (1.0, 4, 0),
            (0.0, 6, 0),
            (1.0, 6, 0),
        ],
    );
    let node = node_row(1, 0);
    let flags_plain = SAMPLE_FLAG_ANIMATIONS;
    let flags_ctx = SAMPLE_FLAG_ANIMATIONS | SAMPLE_FLAG_CONTEXT;

    // 2rem: default rootFontSize 16 -> 32px; context rootFontSize 20 -> 40px.
    let mut session = KernelSession::new();
    assert_eq!(session.set_side_tables_bytes(&doc_bytes(&[animation_entry(1, 1.0, 1)], &strings)), STATUS_OK);
    assert_eq!(session.set_keyframes_words(&kf), STATUS_OK);
    let mut row = base_row();
    row[WORD_ANIMATIONS_REF] = 1;
    assert_eq!(session.sample(500.0, &row, &node, flags_plain), STATUS_OK);
    assert!((output_transform(&session, 0)[4] - 32.0).abs() < 1e-4);
    let mut ctx = SampleContext::default();
    ctx.root_font_size = 20.0;
    let table = encode_context_table(&ctx, &node);
    assert_eq!(session.sample(500.0, &row, &table, flags_ctx), STATUS_OK);
    assert!((output_transform(&session, 0)[4] - 40.0).abs() < 1e-4);

    // 10vw: default viewport 0 -> 0px; context viewport 200x100 -> 20px.
    let mut session = KernelSession::new();
    assert_eq!(session.set_side_tables_bytes(&doc_bytes(&[animation_entry(3, 1.0, 1)], &strings)), STATUS_OK);
    assert_eq!(session.set_keyframes_words(&kf), STATUS_OK);
    let mut row = base_row();
    row[WORD_ANIMATIONS_REF] = 1;
    assert_eq!(session.sample(500.0, &row, &node, flags_plain), STATUS_OK);
    assert!(output_transform(&session, 0)[4].abs() < 1e-6);
    let mut ctx = SampleContext::default();
    ctx.viewport_width = 200.0;
    ctx.viewport_height = 100.0;
    let table = encode_context_table(&ctx, &node);
    assert_eq!(session.sample(500.0, &row, &table, flags_ctx), STATUS_OK);
    assert!((output_transform(&session, 0)[4] - 20.0).abs() < 1e-4);

    // border-width: 10% resolves against percentBase = viewport.width ||
    // fontSize: default 16 -> 1.6px; viewport 200 -> 20px.
    let mut session = KernelSession::new();
    assert_eq!(session.set_side_tables_bytes(&doc_bytes(&[animation_entry(5, 1.0, 1)], &strings)), STATUS_OK);
    assert_eq!(session.set_keyframes_words(&kf), STATUS_OK);
    let mut row = base_row();
    row[WORD_ANIMATIONS_REF] = 1;
    assert_eq!(session.sample(500.0, &row, &node, flags_plain), STATUS_OK);
    let bw_default = f32::from_bits(session.styles_out()[36]) as f64;
    assert!((bw_default - 1.6).abs() < 1e-4, "default percentBase={bw_default}");
    let mut ctx = SampleContext::default();
    ctx.viewport_width = 200.0;
    let table = encode_context_table(&ctx, &node);
    assert_eq!(session.sample(500.0, &row, &table, flags_ctx), STATUS_OK);
    let bw_vw = f32::from_bits(session.styles_out()[36]) as f64;
    assert!((bw_vw - 20.0).abs() < 1e-4, "viewport percentBase={bw_vw}");
}

#[test]
fn context_pause_elapsed_overrides_per_record() {
    let strings = [
        "fade", "move", "opacity: 0", "opacity: 1", "transform: translateX(0px)",
        "transform: translateX(40px)",
    ];
    let kf = keyframes_blob(
        &strings,
        &[(1, 0, 2), (2, 2, 2)],
        &[(0.0, 3, 0), (1.0, 4, 0), (0.0, 5, 0), (1.0, 6, 0)],
    );
    let entries = [animation_entry(1, 1.0, 2), animation_entry(2, 1.0, 1)];
    let mut session = KernelSession::new();
    assert_eq!(session.set_side_tables_bytes(&doc_bytes(&entries, &strings)), STATUS_OK);
    assert_eq!(session.set_keyframes_words(&kf), STATUS_OK);
    let mut row = base_row();
    row[WORD_OPACITY_VALUE] = 0.25f32.to_bits();
    row[WORD_ANIMATIONS_REF] = 1;
    let node = node_row(4, 0);

    // No pause overrides: record 0 is paused (elapsed 0 -> opacity 0), record
    // 1 runs at t=250ms -> translateX(10px).
    assert_eq!(session.sample(250.0, &row, &node, SAMPLE_FLAG_ANIMATIONS), STATUS_OK);
    assert!(opacity_out(&session, 0).abs() < 1e-6, "paused default opacity");
    assert!((output_transform(&session, 0)[4] - 10.0).abs() < 1e-4);

    // Pause elapsed overrides: record 0 at 500ms -> opacity 0.5 even though
    // it is paused; record 1 overridden to 750ms -> translateX(30px) even
    // though the sample time is 250ms (matches JS recordElapsedMs).
    let ctx = SampleContext {
        pause_elapsed: vec![
            PauseElapsed { node_row: 0, record_index: 0, elapsed_ms: 500.0 },
            PauseElapsed { node_row: 0, record_index: 1, elapsed_ms: 750.0 },
        ],
        ..SampleContext::default()
    };
    let table = encode_context_table(&ctx, &node);
    assert_eq!(
        session.sample(250.0, &row, &table, SAMPLE_FLAG_ANIMATIONS | SAMPLE_FLAG_CONTEXT),
        STATUS_OK
    );
    assert!((opacity_out(&session, 0) - 0.5).abs() < 1e-6);
    assert!((output_transform(&session, 0)[4] - 30.0).abs() < 1e-4);

    // Pause entry for a record index outside the node's animations row fails
    // closed with STATUS_INVALID_ARGUMENT and leaves outputs untouched.
    let prev_styles = session.styles_out().to_vec();
    let bad_ctx = SampleContext {
        pause_elapsed: vec![PauseElapsed { node_row: 0, record_index: 2, elapsed_ms: 100.0 }],
        ..SampleContext::default()
    };
    let bad_table = encode_context_table(&bad_ctx, &node);
    assert_eq!(
        session.sample(250.0, &row, &bad_table, SAMPLE_FLAG_ANIMATIONS | SAMPLE_FLAG_CONTEXT),
        STATUS_INVALID_ARGUMENT
    );
    assert_eq!(session.styles_out(), prev_styles.as_slice());
}

#[test]
fn context_start_ms_offsets_animation_and_transition_clock() {
    // Animation: opaque 0 -> 1 over 1s, time 600ms with startMs 100 =>
    // elapsed 500ms => 0.5 (default startMs 0 => 0.6).
    let strings = ["op", "opacity: 0", "opacity: 1"];
    let kf = keyframes_blob(&strings, &[(1, 0, 2)], &[(0.0, 2, 0), (1.0, 3, 0)]);
    let mut session = KernelSession::new();
    assert_eq!(session.set_side_tables_bytes(&doc_bytes(&[animation_entry(1, 1.0, 1)], &strings)), STATUS_OK);
    assert_eq!(session.set_keyframes_words(&kf), STATUS_OK);
    let mut row = base_row();
    row[WORD_ANIMATIONS_REF] = 1;
    let node = node_row(1, 0);
    assert_eq!(session.sample(600.0, &row, &node, SAMPLE_FLAG_ANIMATIONS), STATUS_OK);
    assert!((opacity_out(&session, 0) - 0.6).abs() < 1e-5);
    let mut ctx = SampleContext::default();
    ctx.start_ms = 100.0;
    let table = encode_context_table(&ctx, &node);
    assert_eq!(
        session.sample(600.0, &row, &table, SAMPLE_FLAG_ANIMATIONS | SAMPLE_FLAG_CONTEXT),
        STATUS_OK
    );
    assert!((opacity_out(&session, 0) - 0.5).abs() < 1e-5);

    // Transition: startMs shifts now_ms in the registry (now = time - start).
    let mut session = KernelSession::new();
    assert_eq!(
        session.set_side_tables_bytes(&doc_bytes(&[transition_entry(1, 0.4)], &["opacity"])),
        STATUS_OK
    );
    let flags = SAMPLE_FLAG_TRANSITIONS | SAMPLE_FLAG_CONTEXT;
    let make_row = |opacity: f32| {
        let mut row = base_row();
        row[WORD_OPACITY_VALUE] = opacity.to_bits();
        row[WORD_ANIMATIONS_REF] = 1;
        row
    };
    let ctx = SampleContext { start_ms: 1000.0, ..SampleContext::default() };
    let table = encode_context_table(&ctx, &node);
    // now 0 baseline.
    assert_eq!(session.sample(1000.0, &make_row(1.0), &table, flags), STATUS_OK);
    assert!((opacity_out(&session, 0) - 1.0).abs() < 1e-6);
    // now 100: opacity changes to 0 -> track starts at now=100.
    assert_eq!(session.sample(1100.0, &make_row(0.0), &table, flags), STATUS_OK);
    assert!((opacity_out(&session, 0) - 1.0).abs() < 1e-6);
    // now 300: 200/400 elapsed => 0.5.
    assert_eq!(session.sample(1300.0, &make_row(0.0), &table, flags), STATUS_OK);
    assert!((opacity_out(&session, 0) - 0.5).abs() < 1e-5);
}

#[test]
fn context_header_validation_fail_closed_and_atomic() {
    let mut session = KernelSession::new();
    assert_eq!(
        session.set_side_tables_bytes(&doc_bytes(&[transition_entry(1, 0.4)], &["opacity"])),
        STATUS_OK
    );
    let node = node_row(1, 0);
    let mut row = base_row();
    row[WORD_ANIMATIONS_REF] = 1;
    // Baseline frame for atomicity checks.
    let flags_ctx = SAMPLE_FLAG_TRANSITIONS | SAMPLE_FLAG_CONTEXT;
    let good = encode_context_table(&SampleContext::default(), &node);
    assert_eq!(session.sample(0.0, &row, &good, flags_ctx), STATUS_OK);
    let baseline_styles = session.styles_out().to_vec();
    let baseline_registry = session.registry().len();

    let mut expect_invalid = |words: &[u32]| {
        assert_eq!(session.sample(50.0, &row, words, flags_ctx), STATUS_INVALID_ARGUMENT);
        assert_eq!(session.last_status(), STATUS_INVALID_ARGUMENT);
    };

    let mut bad = encode_context_table(&SampleContext::default(), &node);
    bad[0] ^= 1;
    expect_invalid(&bad);
    let mut bad = encode_context_table(&SampleContext::default(), &node);
    bad[1] = 2;
    expect_invalid(&bad);
    let mut bad = encode_context_table(&SampleContext::default(), &node);
    bad[2] = 15;
    expect_invalid(&bad);
    let mut bad = encode_context_table(&SampleContext::default(), &node);
    bad[4] |= 0x10;
    expect_invalid(&bad);
    let mut bad = encode_context_table(&SampleContext::default(), &node);
    bad[6] = 1;
    expect_invalid(&bad);
    let mut bad = encode_context_table(&SampleContext::default(), &node);
    bad[7] = 1;
    expect_invalid(&bad);
    // Node count mismatch (header says 2, table carries 1 node).
    let mut bad = context_header(0, 2, 0, 0.0, 0.0, 16.0, 0.0);
    bad.extend_from_slice(&node);
    expect_invalid(&bad);
    // Negative / non-finite viewport.
    let mut bad = context_header(CONTEXT_FLAG_VIEWPORT, 1, 0, -1.0, 10.0, 16.0, 0.0);
    bad.extend_from_slice(&node);
    expect_invalid(&bad);
    let mut bad = context_header(CONTEXT_FLAG_VIEWPORT, 1, 0, f64::NAN, 10.0, 16.0, 0.0);
    bad.extend_from_slice(&node);
    expect_invalid(&bad);
    // Negative rootFontSize / non-finite startMs.
    let mut bad = context_header(CONTEXT_FLAG_ROOT_FONT_SIZE, 1, 0, 0.0, 0.0, -1.0, 0.0);
    bad.extend_from_slice(&node);
    expect_invalid(&bad);
    let mut bad = context_header(CONTEXT_FLAG_START_MS, 1, 0, 0.0, 0.0, 16.0, f64::INFINITY);
    bad.extend_from_slice(&node);
    expect_invalid(&bad);
    // Pause entries without the flag bit.
    let mut bad = context_header(0, 1, 1, 0.0, 0.0, 16.0, 0.0);
    bad.extend_from_slice(&node);
    bad.extend_from_slice(&pause_entry(0, 0, 100.0));
    expect_invalid(&bad);
    // Pause entry node row out of range.
    let mut bad = context_header(CONTEXT_FLAG_PAUSE_ELAPSED, 1, 1, 0.0, 0.0, 16.0, 0.0);
    bad.extend_from_slice(&node);
    bad.extend_from_slice(&pause_entry(1, 0, 100.0));
    expect_invalid(&bad);
    // Unsorted/duplicate pause entries.
    let mut bad = context_header(CONTEXT_FLAG_PAUSE_ELAPSED, 1, 2, 0.0, 0.0, 16.0, 0.0);
    bad.extend_from_slice(&node);
    bad.extend_from_slice(&pause_entry(0, 1, 100.0));
    bad.extend_from_slice(&pause_entry(0, 0, 100.0));
    expect_invalid(&bad);
    // Non-finite pause elapsed + reserved word.
    let mut bad = context_header(CONTEXT_FLAG_PAUSE_ELAPSED, 1, 1, 0.0, 0.0, 16.0, 0.0);
    bad.extend_from_slice(&node);
    bad.extend_from_slice(&pause_entry(0, 0, f64::NAN));
    expect_invalid(&bad);
    let mut bad = context_header(CONTEXT_FLAG_PAUSE_ELAPSED, 1, 1, 0.0, 0.0, 16.0, 0.0);
    bad.extend_from_slice(&node);
    let mut entry = pause_entry(0, 0, 100.0);
    entry[7] = 1;
    bad.extend_from_slice(&entry);
    expect_invalid(&bad);

    // Malformed AnimNodeRow inside a valid context table -> STATUS_INVALID_TREE.
    let mut bad_node = node;
    bad_node[5] = 3;
    let table = encode_context_table(&SampleContext::default(), &bad_node);
    assert_eq!(session.sample(50.0, &row, &table, flags_ctx), STATUS_INVALID_TREE);

    // Every failed sample left the previous outputs and registry untouched.
    assert_eq!(session.styles_out(), baseline_styles.as_slice());
    assert_eq!(session.registry().len(), baseline_registry);
}

// ---------------------------------------------------------------------------
// Metadata output block (override masks, counters, active tracks)
// ---------------------------------------------------------------------------

#[test]
fn metadata_transition_counters_and_tracks_inspect() {
    let mut session = KernelSession::new();
    assert_eq!(
        session.set_side_tables_bytes(&doc_bytes(&[transition_entry(1, 0.5)], &["opacity"])),
        STATUS_OK
    );
    let node = node_row(7, 0);
    let flags = SAMPLE_FLAG_TRANSITIONS | SAMPLE_FLAG_METADATA;
    let make = |opacity: f32| {
        let mut row = base_row();
        row[WORD_ANIMATIONS_REF] = 1;
        row[WORD_OPACITY_KIND] = 1;
        row[WORD_OPACITY_VALUE] = opacity.to_bits();
        row
    };

    // Baseline t=0: no tracks, no counters.
    assert_eq!(session.sample(0.0, &make(1.0), &node, flags), STATUS_OK);
    assert_eq!(session.styles_count(), 1);
    let meta = metadata_of(&session);
    check_meta_header(meta, 1);
    assert_eq!(meta[5], 0, "no track words on baseline");
    assert_eq!(meta[6], 0);
    let rec = &meta[16..28];
    assert_eq!(rec[0], 0);
    assert_eq!(rec[1], 0);
    assert_eq!(&rec[2..7], &[0, 0, 0, 0, 0]);
    assert_eq!(rec[7], 0);
    assert_eq!(rec[8], 0);
    assert_eq!(rec[9], 7);
    assert_eq!(rec[10], 0);

    // t=100 opacity 1 -> 0: track starts, sampled value is `from` (1.0).
    assert_eq!(session.sample(100.0, &make(0.0), &node, flags), STATUS_OK);
    assert!((opacity_out(&session, 0) - 1.0).abs() < 1e-6);
    let meta = metadata_of(&session);
    check_meta_header(meta, 1);
    assert_eq!(meta[7], 1, "totalStartedCount");
    assert_eq!(meta[8], 0);
    assert_eq!(meta[9], 0);
    assert_eq!(meta[10], 1, "totalRunningCount");
    assert_eq!(meta[11], 1, "trackRecordCount");
    let rec = &meta[16..28];
    assert_eq!(rec[0], OVERRIDE_BIT_OPACITY);
    assert_eq!(rec[1], 1 << 0);
    assert_eq!(&rec[2..7], &[1, 0, 0, 1, 1]); // started, retargeted, settled, track, running
    assert_eq!(rec[7], (METADATA_HEADER_WORDS + METADATA_NODE_RECORD_WORDS) as u32);
    assert_eq!(rec[8], 1);
    let track = &meta[rec[7] as usize..];
    assert_eq!(track[0], 0, "opacity track kind");
    assert_eq!(track[1] as usize, track.len(), "recordWords");
    assert!((read_f64(track, 2) - 100.0).abs() < 1e-9, "startTimeMs");
    assert!((read_f64(track, 4) - 500.0).abs() < 1e-9, "durationMs");
    assert!(read_f64(track, 6).abs() < 1e-9, "delayMs");
    assert_eq!(&track[8..16], &[1, 1, 0, 0, 0, 0, 0, 0], "linear easing");
    assert!((read_f64(track, 16) - 1.0).abs() < 1e-9, "from");
    assert!(read_f64(track, 18).abs() < 1e-9, "to");

    // t=350 mid track: value 0.5, start stays 100.
    assert_eq!(session.sample(350.0, &make(0.0), &node, flags), STATUS_OK);
    assert!((opacity_out(&session, 0) - 0.5).abs() < 1e-5);
    let meta = metadata_of(&session);
    let rec = &meta[16..28];
    assert_eq!(&rec[2..7], &[0, 0, 0, 1, 1]);
    let track = &meta[rec[7] as usize..];
    assert!((read_f64(track, 2) - 100.0).abs() < 1e-9);

    // t=400 retarget (opacity back to 1) while active: retarget from the
    // exact interpolated value 0.4 at interruption; new track starts 400.
    assert_eq!(session.sample(400.0, &make(1.0), &node, flags), STATUS_OK);
    let meta = metadata_of(&session);
    check_meta_header(meta, 1);
    assert_eq!(meta[7], 0); // no track started in this sample call
    assert_eq!(meta[8], 1); // retargeted
    assert_eq!(meta[9], 0);
    let rec = &meta[16..28];
    assert_eq!(&rec[2..7], &[0, 1, 0, 1, 1]);
    let track = &meta[rec[7] as usize..];
    assert_eq!(track[0], 0);
    assert!((read_f64(track, 2) - 400.0).abs() < 1e-9, "retarget start");
    assert!((read_f64(track, 16) - 0.4).abs() < 1e-6, "retarget from");
    assert!((read_f64(track, 18) - 1.0).abs() < 1e-9, "retarget to");
    assert!((opacity_out(&session, 0) - 0.4).abs() < 1e-6);

    // t=950: the 400+500 track settled -> dropped, no overrides.
    assert_eq!(session.sample(950.0, &make(1.0), &node, flags), STATUS_OK);
    assert!((opacity_out(&session, 0) - 1.0).abs() < 1e-6);
    let meta = metadata_of(&session);
    check_meta_header(meta, 1);
    assert_eq!(meta[9], 1, "totalSettledCount");
    assert_eq!(meta[11], 0);
    let rec = &meta[16..28];
    assert_eq!(rec[0], 0);
    assert_eq!(rec[1], 0);
    assert_eq!(&rec[2..7], &[0, 0, 1, 0, 0]);
    assert_eq!(rec[7], 0);
    assert_eq!(rec[8], 0);
    assert!(session.registry().tracks_snapshot((7, 0)).is_empty());
}

#[test]
fn metadata_track_values_for_transform_and_shadow() {
    // Transform track: from [1,0,0,1,0,0] to [1,0,0,1,40,0].
    let mut tables = SideTables::default();
    tables.animations.push(AnimationsRow { entries: vec![transition_entry(1, 0.4)] });
    tables.transforms.push(TransformRow { matrix: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0], ..Default::default() });
    tables.transforms.push(TransformRow { matrix: [1.0, 0.0, 0.0, 1.0, 40.0, 0.0], ..Default::default() });
    tables.shadows.push(ShadowsRow {
        target: 1,
        box_layers: 0,
        text_layers: 0,
        layers: vec![ShadowLayer {
            offset_x: 0.0,
            offset_y: 0.0,
            blur: 2.0,
            spread: 0.0,
            color: [0.0, 0.0, 0.0, 0.5],
            inset: false,
        }],
    });
    tables.shadows.push(ShadowsRow {
        target: 1,
        box_layers: 0,
        text_layers: 0,
        layers: vec![ShadowLayer {
            offset_x: 10.0,
            offset_y: 0.0,
            blur: 2.0,
            spread: 0.0,
            color: [0.0, 0.0, 0.0, 0.5],
            inset: false,
        }],
    });
    let doc = Ust1Document {
        style_count: 0,
        strings: vec!["all".to_string()],
        tables,
    };
    let bytes = audit_ust1::encode(&doc).unwrap();
    let mut session = KernelSession::new();
    assert_eq!(session.set_side_tables_bytes(&bytes), STATUS_OK);
    let flags = SAMPLE_FLAG_TRANSITIONS | SAMPLE_FLAG_METADATA;
    let node = node_row(3, 0);
    let make = |transform_ref: u32, shadow_ref: u32| {
        let mut row = base_row();
        row[WORD_ANIMATIONS_REF] = 1;
        row[WORD_TRANSFORM_REF] = transform_ref;
        row[WORD_SHADOW_REF] = shadow_ref;
        row
    };
    assert_eq!(session.sample(0.0, &make(1, 1), &node, flags), STATUS_OK);
    // Change both transform and shadow static refs at t=100 -> two tracks.
    assert_eq!(session.sample(100.0, &make(2, 2), &node, flags), STATUS_OK);
    let meta = metadata_of(&session);
    check_meta_header(meta, 1);
    let rec = &meta[16..28];
    assert_eq!(rec[0], OVERRIDE_BIT_SHADOW | (1 << 1), "transform + shadow override bits");
    assert_eq!(rec[1], (1 << 1) | (1 << 9), "transition mask bits 1 and 9");
    assert_eq!(&rec[2..7], &[2, 0, 0, 2, 1]); // two tracks started
    assert_eq!(rec[8], 2);

    // Track 0: kind 1 transform, 16 prefix + 12 + 12 = 40 words.
    let t0 = rec[7] as usize;
    assert_eq!(meta[t0], 1);
    assert_eq!(meta[t0 + 1], 40);
    assert!((read_f64(meta, t0 + 16) - 1.0).abs() < 1e-12);
    assert!((read_f64(meta, t0 + 16 + 8) - 0.0).abs() < 1e-12);
    assert!((read_f64(meta, t0 + 16 + 12 + 8) - 40.0).abs() < 1e-12, "to tx");

    // Track 1: kind 9 shadow, 16 prefix + from (1+17) + to (1+17) = 52 words.
    let t1 = t0 + 40;
    assert_eq!(meta[t1], 9);
    assert_eq!(meta[t1 + 1], 52);
    assert_eq!(meta[t1 + 16], 1, "from layer count");
    assert!((read_f64(meta, t1 + 16 + 1) - 0.0).abs() < 1e-12, "from x");
    assert!((read_f64(meta, t1 + 16 + 15) - 0.5).abs() < 1e-12, "from color alpha");
    assert_eq!(meta[t1 + 16 + 17], 0, "from inset");
    let to_base = t1 + 16 + 18;
    assert_eq!(meta[to_base], 1, "to layer count");
    assert!((read_f64(meta, to_base + 1) - 10.0).abs() < 1e-12, "to x");
    assert_eq!(meta[to_base + 17], 0, "to inset");

    // Mid track t=300: transform tx = 20, shadow x = 5.
    assert_eq!(session.sample(300.0, &make(2, 2), &node, flags), STATUS_OK);
    let tx = output_transform(&session, 0)[4];
    assert!((tx - 20.0).abs() < 1e-4, "mid transform tx={tx}");
    let meta = metadata_of(&session);
    let rec = &meta[16..28];
    let t0 = rec[7] as usize;
    let t1 = t0 + meta[t0 + 1] as usize;
    assert_eq!(meta[t1], 9);
    let last = meta.len();
    let to_base = last - 18; // to-value starts 18 words before the end (1+17)
    assert!((read_f64(meta, to_base + 1) - 10.0).abs() < 1e-12);
}

#[test]
fn metadata_override_mask_reports_static_equal_discrete_override() {
    let mut session = KernelSession::new();
    assert_eq!(
        session.set_side_tables_bytes(&doc_bytes(&[transition_entry(1, 0.5)], &["border-style"])),
        STATUS_OK
    );
    let node = node_row(5, 0);
    let flags = SAMPLE_FLAG_TRANSITIONS | SAMPLE_FLAG_METADATA;
    let make = |border_style: u32| {
        let mut row = base_row();
        row[WORD_ANIMATIONS_REF] = 1;
        row[WORD_BORDER_STYLE] = border_style;
        row[35] = 1;
        row[36] = 2.0f32.to_bits();
        row
    };
    // Baseline: solid (1).
    assert_eq!(session.sample(0.0, &make(1), &node, flags), STATUS_OK);
    // Change to dashed (2) at t=100 -> track from 1 to 2.
    assert_eq!(session.sample(100.0, &make(2), &node, flags), STATUS_OK);
    // At t=350 progress 0.5 -> discrete flip picks `to` = 2, which equals the
    // input/static row value: the output row is byte-identical to the input
    // row, yet the metadata override/transition mask reports borderStyle.
    assert_eq!(session.sample(350.0, &make(2), &node, flags), STATUS_OK);
    let input = make(2);
    assert_eq!(&session.styles_out()[..128], &input[..], "discrete override equals static row");
    let meta = metadata_of(&session);
    check_meta_header(meta, 1);
    let rec = &meta[16..28];
    assert_eq!(rec[0], OVERRIDE_BIT_BORDER_STYLE);
    assert_eq!(rec[1], 1 << 6);
    assert_eq!(&rec[2..7], &[0, 0, 0, 1, 1]);
    let tracks_check = session.registry().tracks_snapshot((5, 0));
    assert_eq!(tracks_check.len(), 1);
    assert_eq!(tracks_check[0].kind.index(), 6);
}

#[test]
fn metadata_animation_override_mask_includes_static_equal_values() {
    let strings = ["same", "opacity: 0.5"];
    let kf = keyframes_blob(&strings, &[(1, 0, 2)], &[(0.0, 2, 0), (1.0, 2, 0)]);
    let mut session = KernelSession::new();
    assert_eq!(session.set_side_tables_bytes(&doc_bytes(&[animation_entry(1, 1.0, 1)], &strings)), STATUS_OK);
    assert_eq!(session.set_keyframes_words(&kf), STATUS_OK);
    let mut row = base_row();
    row[WORD_ANIMATIONS_REF] = 1;
    row[WORD_OPACITY_VALUE] = 0.5f32.to_bits();
    let node = node_row(2, 0);
    assert_eq!(
        session.sample(250.0, &row, &node, SAMPLE_FLAG_ANIMATIONS | SAMPLE_FLAG_METADATA),
        STATUS_OK
    );
    assert_eq!(&session.styles_out()[..128], &row[..], "animated opacity equals static row");
    let meta = metadata_of(&session);
    check_meta_header(meta, 1);
    let rec = &meta[16..28];
    assert_eq!(rec[0], OVERRIDE_BIT_OPACITY);
    assert_eq!(rec[1], 0, "no transition override bits when transitions are off");
    assert_eq!(&rec[2..7], &[0, 0, 0, 0, 0]);
}

#[test]
fn metadata_absent_without_flag_and_empty_tree_emits_header() {
    let strings = ["op", "opacity: 0", "opacity: 1"];
    let kf = keyframes_blob(&strings, &[(1, 0, 2)], &[(0.0, 2, 0), (1.0, 3, 0)]);
    let mut session = KernelSession::new();
    assert_eq!(session.set_side_tables_bytes(&doc_bytes(&[animation_entry(1, 1.0, 1)], &strings)), STATUS_OK);
    assert_eq!(session.set_keyframes_words(&kf), STATUS_OK);
    let mut row = base_row();
    row[WORD_ANIMATIONS_REF] = 1;
    let nodes = [node_row(1, 0), node_row(2, 0)].concat();
    // No metadata flag: exactly nodeCount * 128 words, no trailing block.
    assert_eq!(session.sample(250.0, &[row, row].concat(), &nodes, SAMPLE_FLAG_ANIMATIONS), STATUS_OK);
    assert_eq!(session.styles_count(), 2);
    assert_eq!(session.styles_out().len(), 2 * 128);

    // Context flag only: still no trailing metadata block.
    let ctx_table = encode_context_table(&SampleContext::default(), &nodes);
    assert_eq!(
        session.sample(250.0, &[row, row].concat(), &ctx_table, SAMPLE_FLAG_ANIMATIONS | SAMPLE_FLAG_CONTEXT),
        STATUS_OK
    );
    assert_eq!(session.styles_out().len(), 2 * 128);

    // Empty tree + metadata flag: only the 16-word header with nodeCount 0.
    assert_eq!(
        session.sample(0.0, &[] as &[u32], &[] as &[u32], SAMPLE_FLAG_METADATA),
        STATUS_OK
    );
    assert_eq!(session.styles_count(), 0);
    let meta = &session.styles_out()[..];
    check_meta_header(meta, 0);
    assert_eq!(meta[5], 0);
    assert_eq!(meta[6], 0);
    assert_eq!(meta[7], 0);
    assert_eq!(meta[11], 0);
    assert_eq!(session.side_tables_word_count(), 0);
}

#[test]
fn metadata_multi_node_records_and_aggregate_totals() {
    // Two nodes, one unchanged and one starting a transition: per-node
    // records follow node row order and header aggregates sum them.
    let mut session = KernelSession::new();
    assert_eq!(
        session.set_side_tables_bytes(&doc_bytes(&[transition_entry(1, 0.4)], &["opacity"])),
        STATUS_OK
    );
    let flags = SAMPLE_FLAG_TRANSITIONS | SAMPLE_FLAG_METADATA;
    let make = |opacity: f32| {
        let mut row = base_row();
        row[WORD_ANIMATIONS_REF] = 1;
        row[WORD_OPACITY_VALUE] = opacity.to_bits();
        row
    };
    let nodes = [node_row(10, 0), node_row(11, 1)].concat();
    assert_eq!(session.sample(0.0, &[make(1.0), make(1.0)].concat(), &nodes, flags), STATUS_OK);
    assert_eq!(session.sample(100.0, &[make(1.0), make(0.0)].concat(), &nodes, flags), STATUS_OK);
    assert_eq!(session.styles_count(), 2);
    let meta = metadata_of(&session);
    check_meta_header(meta, 2);
    assert_eq!(meta[7], 1, "totalStarted across nodes");
    assert_eq!(meta[10], 1, "totalRunning across nodes");
    assert_eq!(meta[11], 1, "trackRecordCount across nodes");
    let n0 = &meta[16..28];
    let n1 = &meta[28..40];
    assert_eq!(n0[0], 0);
    assert_eq!(&n0[2..7], &[0, 0, 0, 0, 0]);
    assert_eq!(n0[9], 10);
    assert_eq!(n1[0], OVERRIDE_BIT_OPACITY);
    assert_eq!(&n1[2..7], &[1, 0, 0, 1, 1]);
    assert_eq!(n1[9], 11);
    assert_eq!(n1[7], (METADATA_HEADER_WORDS + 2 * METADATA_NODE_RECORD_WORDS) as u32);
    assert_eq!(session.styles_out().len(), 2 * 128 + meta.len());
}

#[test]
fn unknown_flag_bits_still_rejected_in_anim_v2_build() {
    let mut session = KernelSession::new();
    assert_eq!(session.set_side_tables_bytes(&doc_bytes(&[], &[])), STATUS_OK);
    let node = node_row(1, 0);
    let row = base_row();
    assert_eq!(session.sample(0.0, &row, &node, 1 << 4), STATUS_INVALID_ARGUMENT);
    assert_eq!(session.sample(0.0, &row, &node, 0xffff_ffff), STATUS_INVALID_ARGUMENT);
    // Session with no side tables still reports side-tables-not-set first.
    let mut fresh = KernelSession::new();
    assert_eq!(fresh.sample(0.0, &row, &node, SAMPLE_FLAG_ANIMATIONS), STATUS_SIDE_TABLES_NOT_SET);
}
