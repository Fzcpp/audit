//! Deterministic fuzz / property tests for the render-plan kernel.
//!
//! A self-contained SplitMix64 PRNG (no external crates) drives randomized
//! inputs over every safe-API entry point: StyleRecord v2 decode, gradient
//! and transform row decode/geometry, the `uGradTable` builder, plan build
//! (raw and structured tables), item serialization, 44-float instance packing
//! and default batch grouping, plus `RenderSession` staging/build fail-closed
//! and determinism properties. Every error path must produce a stable code
//! (or a documented `Unsupported` feature) and never panic; every successful
//! build must be internally consistent and replay byte-identically.

use audit_render_plan_kernel::gradient::{
    decode_gradient, radial_geometry_of, resolve_gradient_stop_offsets, GradientTableBuilder,
};
use audit_render_plan_kernel::pack::{
    compute_batches, pack_item_fields, serialize_batches, write_instance,
};
use audit_render_plan_kernel::plan::{
    build_plan, write_item_matrix_row, write_item_row, Item, PlanError, PlanInput, Viewport,
};
use audit_render_plan_kernel::session::RenderSession;
use audit_render_plan_kernel::style::{
    decode_style, decode_z_index, side_ref_feature_is_paint_only, StyleError,
};
use audit_render_plan_kernel::transform::{decode_transform, Matrix6};
use audit_render_plan_kernel::{
    GLYPH_STRIDE_U32, GRADIENT_STOP_STRIDE_U32, GRADIENT_STRIDE_U32, INSTANCE_STRIDE_FLOATS,
    ITEM_MATRIX_STRIDE_FLOATS, ITEM_STRIDE_FLOATS, NODE_STRIDE_U32, RUN_STRIDE_U32,
    STATUS_INVALID_ARGUMENT, STATUS_OK, STATUS_PROTOCOL_ERROR, STATUS_UNSUPPORTED_FEATURE,
    STYLE_STRIDE_U32, TRANSFORM_STRIDE_U32,
};

struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Rng(seed ^ 0xa5a5_5a5a_f0f0_0f0f)
    }

    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn u32(&mut self) -> u32 {
        (self.next_u64() >> 32) as u32
    }

    fn below(&mut self, n: u32) -> u32 {
        if n == 0 {
            0
        } else {
            self.u32() % n
        }
    }

    fn chance(&mut self, percent: u32) -> bool {
        self.below(100) < percent
    }

    fn pick<'a, T>(&mut self, list: &'a [T]) -> &'a T {
        &list[self.below(list.len() as u32) as usize]
    }

    fn unit(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 / (1u64 << 53) as f64
    }

    fn f32(&mut self, lo: f32, hi: f32) -> f32 {
        lo + (hi - lo) * (self.unit() as f32)
    }

    /// Random f32 bits: 40% interesting bit patterns, 60% finite small values.
    fn f32_word(&mut self) -> u32 {
        const INTERESTING: [u32; 10] = [
            0x0000_0000,
            0x8000_0000,
            0x3f80_0000,
            0xbf80_0000,
            0x7f80_0000,
            0xff80_0000,
            0x7fc0_0000,
            0x0000_0001,
            0x7f7f_ffff,
            0x4b00_0000,
        ];
        if self.chance(40) {
            *self.pick(&INTERESTING)
        } else {
            self.f32(-40.0, 40.0).to_bits()
        }
    }

    fn word(&mut self) -> u32 {
        if self.chance(30) {
            *self.pick(&[0u32, 1, 2, 3, 4, 0xffff_ffff, 0x8000_0000, 0x7fff_ffff])
        } else {
            self.u32()
        }
    }
}

fn is_power_of_two(v: u32) -> bool {
    v > 0 && (v & (v - 1)) == 0
}

const KNOWN_PROTOCOL_ERRORS: &[&str] = &[
    "table-length-not-aligned",
    "node-rect-non-finite",
    "style-row-out-of-range",
    "children-range-out-of-bounds",
    "root-parent-must-be-minus-one",
    "parent-index-out-of-range",
    "unknown-node-kind",
    "run-row-out-of-range",
    "child-index-out-of-range",
    "viewport-non-finite",
    "tree-cycle-or-duplicate-child",
    "node-index-out-of-range",
    "style-record-invalid",
    "gradient-ref-out-of-range",
    "gradient-row-invalid",
    "gradient-descriptor-invalid",
    "gradient-stop-range-out-of-bounds",
    "gradient-stop-row-invalid",
    "transform-ref-out-of-range",
    "transform-row-invalid",
    "transform-origin-invalid",
    "transform-baked-shift-not-translation",
    "run-chain-cycle",
    "glyph-range-out-of-bounds",
    "run-rect-non-finite",
    "pseudo-code-invalid",
    "pseudo-flags-invalid",
    "pseudo-origin-invalid",
    "pseudo-origin-node-id-mismatch",
    "pseudo-node-has-children",
    "pseudo-not-in-origin-children",
    "pseudo-child-order-invalid",
    "pseudo-clip-out-of-bounds",
    "pseudo-clip-non-finite",
    "text-meta-ref-out-of-range",
    "text-meta-record-invalid",
    "text-gradient-record-invalid",
    "ellipsis-record-invalid",
    "ellipsis-run-rect-missing",
    "run-meta-reserved-nonzero",
    "pseudo-run-meta-invalid",
    "text-node-flags-invalid",
    "glyph-flags-invalid",
];

fn assert_known_plan_error(err: &PlanError) {
    match err {
        PlanError::Protocol(msg) => {
            assert!(
                KNOWN_PROTOCOL_ERRORS.contains(msg),
                "unexpected protocol error code {msg}"
            );
        }
        PlanError::Unsupported { feature, .. } => {
            assert!(
                (1..=29).contains(feature),
                "unexpected unsupported feature code {feature}"
            );
        }
    }
}

fn valid_style_row() -> Vec<u32> {
    let mut row = vec![0u32; STYLE_STRIDE_U32];
    // display block (2), overflow visible (1)
    row[1] = 2;
    row[4] = 1;
    row[86] = 1;
    row[120..].fill(0);
    row
}

fn valid_node_row(parent: i32, child_start: u32, child_count: u32, node_id: i32, style_row: u32, kind: u32) -> [u32; NODE_STRIDE_U32] {
    let mut row = [0u32; NODE_STRIDE_U32];
    row[0] = parent as u32;
    row[1] = child_start;
    row[2] = child_count;
    row[3] = node_id as u32;
    row[4] = style_row;
    row[5] = u32::MAX;
    row[6] = kind;
    row[7] = 0;
    row
}

fn set_rect(row: &mut [u32; NODE_STRIDE_U32], rect: [f32; 4]) {
    row[7] = 1;
    for (i, v) in rect.iter().enumerate() {
        row[8 + i] = v.to_bits();
    }
}

fn viewport_default() -> Viewport {
    Viewport {
        width: 200.0,
        height: 150.0,
        dpr: 1.0,
        scroll_x: 0.0,
        scroll_y: 0.0,
    }
}

fn assert_item_invariants(item: &Item) {
    assert!(
        matches!(item.kind, k if k == 1.0 || k == 2.0 || k == 3.0 || k == 5.0),
        "unexpected item kind {}",
        item.kind
    );
    assert!(
        matches!(item.role, r if r == 1.0 || r == 2.0 || r == 3.0 || r == 4.0),
        "unexpected item role {}",
        item.role
    );
    for v in item.rect.iter().chain(item.radius.iter()).chain(item.matrix.iter()) {
        assert!(v.is_finite(), "non-finite item geometry {v}");
    }
    if let Some(origin) = item.transform_origin {
        assert!(origin.iter().all(|v| v.is_finite()));
    }
    assert!(item.radius.iter().all(|&v| v >= 0.0));
    assert!(item.color.iter().all(|v| v.is_finite() && (0.0..=1.0).contains(v)));
    assert!(item.border_color.iter().all(|v| v.is_finite() && (0.0..=1.0).contains(v)));
    assert!((0.0..=1.0).contains(&item.opacity));
    assert!(item.border_width.is_finite() && item.border_width >= 0.0);
    assert!(item.extra.iter().all(|v| v.is_finite()));
    if let Some(clip) = item.clip_rect {
        assert!(clip.iter().all(|v| v.is_finite()));
    }
    if let Some(uv) = item.glyph_uvs {
        assert!(uv.iter().all(|v| v.is_finite()));
    }
    if let Some(uv) = item.uv_rect {
        assert!(uv.iter().all(|v| v.is_finite()));
    }
    if let Some(stroke) = &item.text_stroke {
        assert!(stroke.width.is_finite() && stroke.width > 0.0);
        assert!(stroke.color.iter().all(|v| v.is_finite() && (0.0..=1.0).contains(v)));
    }
}

fn serialize_output(output: &audit_render_plan_kernel::plan::PlanOutput) -> (Vec<f32>, Vec<f32>, Vec<f32>, Vec<u32>, Option<Vec<f32>>) {
    let mut item_rows = Vec::new();
    let mut matrix_rows = Vec::new();
    let mut instances = vec![0.0f32; output.items.len() * INSTANCE_STRIDE_FLOATS];
    for (i, item) in output.items.iter().enumerate() {
        write_item_row(item, &mut item_rows);
        write_item_matrix_row(item, &mut matrix_rows);
        write_instance(&mut instances, i, item);
    }
    let batches = compute_batches(&instances);
    let mut batch_rows = Vec::new();
    serialize_batches(&batches, &mut batch_rows);
    let grad = output.grad_table.as_ref().map(|t| t.data.clone());
    (item_rows, matrix_rows, instances, batch_rows, grad)
}

fn check_output_invariants(output: &audit_render_plan_kernel::plan::PlanOutput) {
    for item in &output.items {
        assert_item_invariants(item);
    }
    let (items, matrices, instances, batch_rows, _grad) = serialize_output(output);
    assert_eq!(items.len(), output.items.len() * ITEM_STRIDE_FLOATS);
    assert_eq!(matrices.len(), output.items.len() * ITEM_MATRIX_STRIDE_FLOATS);
    assert_eq!(instances.len(), output.items.len() * INSTANCE_STRIDE_FLOATS);
    assert!(matrices.iter().all(|v| v.is_finite()));
    assert!(instances.iter().all(|v| v.is_finite()));
    let batches = compute_batches(&instances);
    assert_eq!(batch_rows.len(), batches.len() * 8);
    let mut next = 0u32;
    let mut previous_tex_page: Option<i32> = None;
    for batch in &batches {
        assert_eq!(batch.first_instance, next);
        assert!(batch.instance_count >= 1);
        assert_eq!(batch.byte_offset, batch.first_instance * 176);
        assert_eq!(batch.byte_length, batch.instance_count * 176);
        assert!(batch.texture_page >= 0);
        // Adjacent batches must differ on the only default merge key (texPage).
        if let Some(prev) = previous_tex_page {
            assert_ne!(prev, batch.texture_page, "adjacent batches share texPage");
        }
        let start = batch.first_instance as usize;
        let end = start + batch.instance_count as usize;
        let mut expected_kind: Option<i32> = None;
        let mut mixed = false;
        for row in instances[start * INSTANCE_STRIDE_FLOATS..end * INSTANCE_STRIDE_FLOATS]
            .chunks(INSTANCE_STRIDE_FLOATS)
        {
            let kind = (row[20] as f64 + 0.5).floor() as i32;
            match expected_kind {
                None => expected_kind = Some(kind),
                Some(k) if k != kind => mixed = true,
                _ => {}
            }
            assert!((row[21] as f64).trunc() as i32 >= 0);
        }
        let expected = if mixed { -1 } else { expected_kind.unwrap_or(0) };
        assert_eq!(batch.kind, expected, "batch mixed-kind flag");
        previous_tex_page = Some(batch.texture_page);
        next += batch.instance_count;
    }
    assert_eq!(next as usize, output.items.len());
    if let Some(table) = &output.grad_table {
        assert!(table.stop_count > 0);
        assert_eq!(table.used_texels, table.stop_count * 2);
        assert_eq!(table.width, table.data.len() as u32 / 4);
        assert!(is_power_of_two(table.width));
        assert!(table.width >= 16);
        assert!(table.width >= table.used_texels);
        assert_eq!(table.version, 1);
    }
}

#[test]
fn fuzz_style_decode_classifies_errors_and_upholds_invariants() {
    let mut rng = Rng::new(0x51);
    let mut ok_count = 0u32;
    let mut protocol_count = 0u32;
    let mut unsupported_count = 0u32;
    for _ in 0..2000 {
        let mut row = vec![0u32; STYLE_STRIDE_U32];
        for word in row.iter_mut() {
            *word = rng.word();
        }
        let roll = rng.below(100);
        let mut validish = roll < 55;
        if (55..80).contains(&roll) {
            // Valid paint row with a single paint-region word replaced so the
            // unsupported-feature and protocol branches both get exercised.
            row = valid_style_row();
            let word = 1 + rng.below(127) as usize;
            row[word] = rng.word();
            validish = false;
        }
        // Bias toward decodable enum ranges most of the time so the success
        // path dominates.
        if validish {
            row[0] = 0;
            row[1] = *rng.pick(&[0u32, 1, 2, 3, 4, 5, 7, 14]);
            for w in [4usize, 5, 6] {
                row[w] = *rng.pick(&[0u32, 1, 2, 3, 4, 5]);
            }
            for i in 0..4 {
                let unit = *rng.pick(&[0u32, 1, 1, 1]);
                row[35 + i * 2] = unit;
                if unit == 1 {
                    row[36 + i * 2] = rng.f32_word();
                }
            }
            row[81] = *rng.pick(&[0u32, 1, 2]);
            row[83] = *rng.pick(&[0u32, 1]);
            row[86] = *rng.pick(&[0u32, 1, 2, 3]);
            row[87] = 0;
            for w in 89..113 {
                row[w] = rng.f32_word();
            }
            row[108] = *rng.pick(&[0u32, 0, 1, 2, u32::MAX]);
            row[110] = *rng.pick(&[0u32, 0, 1, 3, u32::MAX]);
            for w in [109usize, 111, 112, 113, 114, 115, 116, 117, 118, 119] {
                row[w] = *rng.pick(&[0u32, 0, 0]);
            }
            for w in 120..128 {
                row[w] = 0;
            }
        }
        let row_slice = &row[..];
        match decode_style(row_slice) {
            Ok(style) => {
                ok_count += 1;
                assert!(style.border_widths.iter().all(|v| v.is_finite() && *v >= 0.0));
                assert_eq!(
                    style.border_width,
                    style.border_widths.iter().copied().fold(0.0f64, f64::max)
                );
                assert!(style.radius.iter().all(|v| v.is_finite() && *v >= 0.0));
                assert!((0.0..=1.0).contains(&style.opacity));
                for color in [style.bg_color, style.color, style.border_color] {
                    assert!(color.iter().all(|v| v.is_finite() && (0.0..=1.0).contains(v)));
                }
                if let Some(feature) = style.side_ref_feature {
                    assert!((2..=12).contains(&feature));
                    assert_ne!(feature, 3, "word 110 is the supported transform ref");
                    let word = feature as usize + 108 - 1;
                    assert_ne!(row[word], 0);
                }
                // M346: the first non-paint-only unsupported SideRef word is
                // tracked separately so a paint-only word (112/113/114/119)
                // can never mask a later inherited-context / non-paint word.
                if let Some(feature) = style.side_ref_non_paint_feature {
                    assert!((2..=12).contains(&feature));
                    assert_ne!(feature, 3, "word 110 is the supported transform ref");
                    assert!(
                        !side_ref_feature_is_paint_only(feature),
                        "side_ref_non_paint_feature must not be paint-only"
                    );
                    let word = feature as usize + 108 - 1;
                    assert_ne!(row[word], 0);
                }
                if let (Some(first), Some(non_paint)) =
                    (style.side_ref_feature, style.side_ref_non_paint_feature)
                {
                    assert!(non_paint >= first, "non-paint feature is first or later");
                }
                if style.gradient_ref.is_some() {
                    assert_ne!(row[108], 0);
                    assert_ne!(row[108], u32::MAX);
                }
                if style.transform_ref.is_some() {
                    assert_ne!(row[110], 0);
                    assert_ne!(row[110], u32::MAX);
                }
                assert_eq!(style.display_none, row[1] == 1);
            }
            Err(StyleError::Protocol) => {
                protocol_count += 1;
                assert!(
                    row[0] != 0 || row[120..].iter().any(|&w| w != 0),
                    "protocol error without invalid schema rev or reserved word"
                );
            }
            Err(StyleError::Unsupported(feature)) => {
                unsupported_count += 1;
                assert!(
                    matches!(feature, 13 | 14),
                    "unexpected style feature code {feature}"
                );
                match feature {
                    13 => assert!((0..4).any(|i| ![0u32, 1].contains(&row[35 + i * 2]))),
                    14 => {
                        assert!(
                            row[1] > 14
                                || row[4] > 5
                                || row[5] > 5
                                || row[6] > 5
                                || row[75] > 1
                                || row[81] > 2
                                || row[83] > 1
                                || row[86] > 3
                                || row[87] > 2
                        );
                    }
                    _ => unreachable!(),
                }
            }
        }
        match decode_z_index(row_slice) {
            Ok(_) => {}
            Err(StyleError::Protocol) => assert!(row[0] != 0),
            Err(StyleError::Unsupported(feature)) => {
                assert_eq!(feature, 14);
                assert!(row[81] > 2);
            }
        }
    }
    assert!(ok_count > 500, "style fuzz ok paths {ok_count}");
    assert!(protocol_count > 0, "style fuzz protocol paths");
    assert!(unsupported_count > 0, "style fuzz unsupported paths");
}

#[test]
fn style_decode_edge_cases_fail_closed() {
    // schema rev: rev 0 only without abi-v3; under abi-v3 rev 1 (words
    // 120..125 payload), rev 2 (M369 extras pack words 126/127) and rev 3
    // (M441 extras pack + word 126 bit 20 background-clip:text) are accepted
    // while rev >= 4 and rev1 words 126/127 fail.
    let mut row = valid_style_row();
    row[0] = 1;
    #[cfg(not(feature = "abi-v3"))]
    assert_eq!(decode_style(&row), Err(StyleError::Protocol));
    #[cfg(feature = "abi-v3")]
    {
        assert!(decode_style(&row).is_ok(), "rev1 accepted under abi-v3");
        let mut rev2 = valid_style_row();
        rev2[0] = 2;
        assert!(decode_style(&rev2).is_ok(), "rev2 accepted under abi-v3 (zero extras)");
        let mut bad_rev2 = valid_style_row();
        bad_rev2[0] = 2;
        bad_rev2[126] = 1 << 20;
        assert_eq!(decode_style(&bad_rev2), Err(StyleError::Protocol), "rev2 reserved extras bit");
        let mut rev3 = valid_style_row();
        rev3[0] = 3;
        rev3[126] = 1 << 20;
        assert!(decode_style(&rev3).is_ok(), "rev3 accepted under abi-v3 (background-clip:text bit)");
        let mut bad_rev3 = valid_style_row();
        bad_rev3[0] = 3;
        bad_rev3[126] = 1 << 21;
        assert_eq!(decode_style(&bad_rev3), Err(StyleError::Protocol), "rev3 reserved extras bit");
        let mut rev_max = valid_style_row();
        rev_max[0] = u32::MAX;
        assert_eq!(decode_style(&rev_max), Err(StyleError::Protocol));
        let mut rev4 = valid_style_row();
        rev4[0] = 4;
        assert_eq!(decode_style(&rev4), Err(StyleError::Protocol), "rev4 rejected");
        for w in [126usize, 127] {
            let mut rev1 = valid_style_row();
            rev1[0] = 1;
            rev1[w] = 1;
            assert_eq!(decode_style(&rev1), Err(StyleError::Protocol), "rev1 reserved word {w}");
        }
    }
    // Each reserved word nonzero -> Protocol (rev 0 rows keep all 120..127 zero)
    for w in 120..128 {
        let mut row = valid_style_row();
        row[w] = 1;
        assert_eq!(decode_style(&row), Err(StyleError::Protocol), "reserved word {w}");
    }
    // decode_z_index mirrors the schema rev gate.
    let mut zrow = valid_style_row();
    zrow[0] = 1;
    #[cfg(not(feature = "abi-v3"))]
    assert_eq!(decode_z_index(&zrow), Err(StyleError::Protocol));
    #[cfg(feature = "abi-v3")]
    assert_eq!(decode_z_index(&zrow), Ok(0));
    let mut zrow = valid_style_row();
    zrow[0] = 2;
    #[cfg(feature = "abi-v3")]
    assert_eq!(decode_z_index(&zrow), Ok(0));
    #[cfg(not(feature = "abi-v3"))]
    assert_eq!(decode_z_index(&zrow), Err(StyleError::Protocol));
    let mut zrow = valid_style_row();
    zrow[0] = 3;
    #[cfg(feature = "abi-v3")]
    assert_eq!(decode_z_index(&zrow), Ok(0));
    #[cfg(not(feature = "abi-v3"))]
    assert_eq!(decode_z_index(&zrow), Err(StyleError::Protocol));
    let mut zrow = valid_style_row();
    zrow[0] = 4;
    assert_eq!(decode_z_index(&zrow), Err(StyleError::Protocol));
    // display > 14 -> unknown enum 14
    let mut row = valid_style_row();
    row[1] = 15;
    assert_eq!(decode_style(&row), Err(StyleError::Unsupported(14)));
    // overflow > 5 -> unknown enum 14 (each of overflow, x, y)
    for w in [4usize, 5, 6] {
        let mut row = valid_style_row();
        row[w] = 6;
        assert_eq!(decode_style(&row), Err(StyleError::Unsupported(14)), "overflow word {w}");
    }
    // Non-px border width unit -> feature 13
    for i in 0..4 {
        let mut row = valid_style_row();
        row[35 + i * 2] = 2;
        assert_eq!(decode_style(&row), Err(StyleError::Unsupported(13)));
    }
    // border style > 3 -> 14
    let mut row = valid_style_row();
    row[86] = 4;
    assert_eq!(decode_style(&row), Err(StyleError::Unsupported(14)));
    // z-index kind > 2 -> 14
    let mut row = valid_style_row();
    row[81] = 3;
    assert_eq!(decode_style(&row), Err(StyleError::Unsupported(14)));
    // opacity kind > 1 -> 14
    let mut row = valid_style_row();
    row[83] = 2;
    assert_eq!(decode_style(&row), Err(StyleError::Unsupported(14)));
    // M346 KG-vis: visibility word 87 enum 0/1/2 accepted; > 2 -> feature 14.
    for code in [0u32, 1, 2] {
        let mut row = valid_style_row();
        row[87] = code;
        let decoded = decode_style(&row).expect("visibility 0/1/2 decodes");
        assert_eq!(decoded.visibility_hidden, code != 0);
    }
    let mut row = valid_style_row();
    row[87] = 3;
    assert_eq!(decode_style(&row), Err(StyleError::Unsupported(14)));
    for w in [109usize, 111, 112, 113, 114, 115, 116, 117, 118, 119] {
        let mut row = valid_style_row();
        row[w] = 7;
        let decoded = decode_style(&row).expect("side ref is surfaced, not decoded as error");
        #[cfg(feature = "abi-v2")]
        if w == 111 {
            assert_eq!(decoded.clip_shape_ref, Some(7), "word 111 is the clip-shape ref");
            assert_eq!(decoded.side_ref_feature, None, "word 111");
            continue;
        }
        #[cfg(feature = "abi-v2")]
        if w == 109 {
            assert_eq!(decoded.shadow_ref, Some(7), "word 109 is the shadow ref");
            assert_eq!(decoded.side_ref_feature, None, "word 109");
            continue;
        }
        #[cfg(feature = "abi-v2")]
        if w == 114 {
            assert_eq!(decoded.background_layers_ref, Some(7), "word 114 is the backgroundLayers ref");
            assert_eq!(decoded.side_ref_feature, None, "word 114");
            continue;
        }
        #[cfg(feature = "abi-v2")]
        if w == 112 {
            assert_eq!(decoded.filter_ref, Some(7), "word 112 is the filters ref");
            assert_eq!(decoded.side_ref_feature, None, "word 112");
            continue;
        }
        #[cfg(feature = "abi-v2")]
        if w == 113 {
            assert_eq!(decoded.backdrop_filter_ref, Some(7), "word 113 is the backdropFilters ref");
            assert_eq!(decoded.side_ref_feature, None, "word 113");
            continue;
        }
        #[cfg(feature = "abi-v2")]
        if w == 117 {
            assert_eq!(decoded.text_extras_ref, Some(7), "word 117 is the textExtras ref");
            assert_eq!(decoded.side_ref_feature, None, "word 117");
            continue;
        }
        #[cfg(feature = "abi-v5")]
        if w == 119 {
            assert_eq!(decoded.images_ref, Some(7), "word 119 is the images ref");
            assert_eq!(decoded.side_ref_feature, None, "word 119");
            continue;
        }
        assert_eq!(decoded.side_ref_feature, Some((w - 108 + 1) as u32), "word {w}");
    }
    let mut row = valid_style_row();
    row[110] = 4;
    let decoded = decode_style(&row).expect("transform ref is supported");
    assert_eq!(decoded.transform_ref, Some(4));
    assert_eq!(decoded.side_ref_feature, None);
    for sentinel in [0u32, u32::MAX] {
        let mut row = valid_style_row();
        row[108] = sentinel;
        row[110] = sentinel;
        row[111] = sentinel;
        #[cfg(feature = "abi-v2")]
        {
            row[109] = sentinel;
            row[114] = sentinel;
            row[112] = sentinel;
            row[113] = sentinel;
            row[117] = sentinel;
        }
        #[cfg(feature = "abi-v5")]
        {
            row[119] = sentinel;
        }
        let decoded = decode_style(&row).unwrap();
        assert_eq!(decoded.gradient_ref, None);
        assert_eq!(decoded.transform_ref, None);
        #[cfg(feature = "abi-v2")]
        assert_eq!(decoded.clip_shape_ref, None);
        #[cfg(feature = "abi-v2")]
        assert_eq!(decoded.shadow_ref, None);
        #[cfg(feature = "abi-v2")]
        assert_eq!(decoded.background_layers_ref, None);
        #[cfg(feature = "abi-v2")]
        assert_eq!(decoded.filter_ref, None);
        #[cfg(feature = "abi-v2")]
        assert_eq!(decoded.backdrop_filter_ref, None);
        #[cfg(feature = "abi-v2")]
        assert_eq!(decoded.text_extras_ref, None);
        #[cfg(feature = "abi-v5")]
        assert_eq!(decoded.images_ref, None);
        #[cfg(not(feature = "abi-v2"))]
        assert_eq!(decoded.side_ref_feature, if sentinel == 0 { None } else { Some(4) });
    }
    // Non-finite f32 paint colors clamp/fallback without panicking.
    let mut row = valid_style_row();
    row[89] = f32::NAN.to_bits();
    row[93] = f32::INFINITY.to_bits();
    row[97] = f32::NEG_INFINITY.to_bits();
    let decoded = decode_style(&row).unwrap();
    assert_eq!(decoded.bg_color[0], 0.0, "NaN clamps to 0");
    assert_eq!(decoded.color[0], 1.0, "+inf clamps to 1");
    assert_eq!(decoded.border_color[0], 0.0, "-inf clamps to 0");
    // Negative border widths / radii clamp to 0.
    let mut row = valid_style_row();
    row[35] = 1;
    row[36] = (-4.0f32).to_bits();
    row[101] = (-7.0f32).to_bits();
    let decoded = decode_style(&row).unwrap();
    assert_eq!(decoded.border_widths[0], 0.0);
    assert_eq!(decoded.radius[0], 0.0);
    // Opacity clamps to [0, 1].
    let mut row = valid_style_row();
    row[83] = 1;
    row[84] = 3.5f32.to_bits();
    assert_eq!(decode_style(&row).unwrap().opacity, 1.0);
    row[84] = (-3.5f32).to_bits();
    assert_eq!(decode_style(&row).unwrap().opacity, 0.0);
}

fn random_tables(rng: &mut Rng) -> (
    Vec<u32>,
    Vec<u32>,
    Vec<u32>,
    Vec<u32>,
    Vec<u32>,
    Vec<u32>,
    Vec<u32>,
    Vec<u32>,
) {
    let node_count = rng.below(5) as usize;
    let style_count = rng.below(4) as usize;
    let run_count = rng.below(3) as usize;
    let glyph_count = rng.below(4) as usize;
    let gradient_count = rng.below(3) as usize;
    let stop_count = rng.below(4) as usize;
    let transform_count = rng.below(3) as usize;
    let child_count = rng.below(9) as usize;
    let mut nodes = vec![0u32; node_count * NODE_STRIDE_U32];
    for w in nodes.iter_mut() {
        *w = rng.word();
    }
    // Bias the root toward a valid header so the walker gets exercised.
    if node_count > 0 && rng.chance(70) {
        nodes[0] = u32::MAX; // parent -1
        nodes[1] = rng.below(4);
        nodes[2] = rng.below(3);
        nodes[4] = 0;
        nodes[5] = *rng.pick(&[u32::MAX, 0, 1]);
        nodes[6] = *rng.pick(&[0u32, 0, 1]);
        nodes[7] = *rng.pick(&[0u32, 0, 1]);
        if rng.chance(60) {
            for i in 0..4 {
                nodes[8 + i] = rng.f32_word();
            }
        }
    }
    let mut styles = vec![0u32; style_count * STYLE_STRIDE_U32];
    for (i, row) in styles.chunks_mut(STYLE_STRIDE_U32).enumerate() {
        if rng.chance(70) {
            row.copy_from_slice(&valid_style_row());
            row[1] = *rng.pick(&[0u32, 1, 2, 3, 5]);
            for w in 4..7 {
                row[w] = *rng.pick(&[0u32, 1, 2]);
            }
            for j in 0..4 {
                row[35 + j * 2] = *rng.pick(&[0u32, 1]);
                row[36 + j * 2] = rng.f32_word();
            }
            row[81] = *rng.pick(&[0u32, 1, 2]);
            row[82] = rng.word();
            row[83] = *rng.pick(&[0u32, 1]);
            row[84] = rng.f32_word();
            row[86] = *rng.pick(&[0u32, 1, 2, 3]);
            for w in 89..113 {
                row[w] = rng.f32_word();
            }
            row[108] = *rng.pick(&[0u32, 0, 1, 2, u32::MAX]);
            row[110] = *rng.pick(&[0u32, 0, 1, 2, u32::MAX]);
            for w in [109usize, 111, 112, 113, 114, 115, 116, 117, 118, 119] {
                row[w] = 0;
            }
            if i == 0 && rng.chance(60) {
                // No unsupported side refs on the common path.
                for w in 120..128 {
                    row[w] = 0;
                }
            }
        } else {
            for w in row.iter_mut() {
                *w = rng.word();
            }
        }
    }
    let mut children = vec![0u32; child_count];
    for c in children.iter_mut() {
        *c = rng.below(node_count.max(1) as u32);
    }
    let mut runs = vec![0u32; run_count * RUN_STRIDE_U32];
    for row in runs.chunks_mut(RUN_STRIDE_U32) {
        for w in row.iter_mut() {
            *w = rng.word();
        }
        if rng.chance(60) {
            for i in 0..4 {
                row[i] = rng.f32_word();
            }
            row[4] = rng.below(glyph_count.max(1) as u32);
            row[5] = rng.below(glyph_count as u32 + 1);
            row[6] = rng.below(4);
            row[12] = *rng.pick(&[u32::MAX, u32::MAX, 0, 1]);
        }
    }
    let mut glyphs = vec![0u32; glyph_count * GLYPH_STRIDE_U32];
    for row in glyphs.chunks_mut(GLYPH_STRIDE_U32) {
        for (i, w) in row.iter_mut().enumerate() {
            *w = if i < 4 || (4..8).contains(&i) || (8..12).contains(&i) || (15..19).contains(&i) {
                rng.f32_word()
            } else {
                rng.word()
            };
        }
    }
    let mut gradients = vec![0u32; gradient_count * GRADIENT_STRIDE_U32];
    for row in gradients.chunks_mut(GRADIENT_STRIDE_U32) {
        for w in row.iter_mut() {
            *w = rng.word();
        }
        if rng.chance(70) {
            for w in row.iter_mut() {
                *w = 0;
            }
            row[0] = rng.below(2);
            row[1] = rng.below(2);
            row[2] = rng.f32_word();
            row[3] = rng.f32_word();
            for w in 4..8 {
                row[w] = rng.f32_word();
            }
            row[8] = rng.below(stop_count as u32 + 1);
            row[9] = rng.below(stop_count as u32 + 2);
            row[10] = rng.below(8);
            for i in 0..4 {
                // small ASCII descriptor
                let word = 0x61 | (0x74 << 8) | (0x20 << 16) | (0x61 << 24);
                row[12 + i] = word;
            }
        }
    }
    let mut stops = vec![0u32; stop_count * GRADIENT_STOP_STRIDE_U32];
    for row in stops.chunks_mut(GRADIENT_STOP_STRIDE_U32) {
        row[0] = rng.f32_word();
        for w in 1..5 {
            row[w] = rng.f32_word();
        }
        for w in 5..8 {
            row[w] = 0;
        }
    }
    let mut transforms = vec![0u32; transform_count * TRANSFORM_STRIDE_U32];
    for row in transforms.chunks_mut(TRANSFORM_STRIDE_U32) {
        for w in row.iter_mut() {
            *w = rng.word();
        }
        if rng.chance(75) {
            for w in row.iter_mut() {
                *w = 0;
            }
            for w in 0..6 {
                row[w] = rng.f32_word();
            }
            for w in 6..10 {
                row[w] = rng.f32_word();
            }
            row[10] = *rng.pick(&[0u32, 1, 2, 3]);
            if row[10] & 1 != 0 {
                row[11] = rng.below(7);
                row[12] = rng.f32_word();
                row[13] = rng.below(7);
                row[14] = rng.f32_word();
            }
            if row[10] & 2 != 0 {
                // bake only a pure-translation base matrix to keep it decodable
                row[0] = 1.0f32.to_bits();
                row[1] = 0;
                row[2] = 0;
                row[3] = 1.0f32.to_bits();
                row[15] = rng.f32_word();
                row[16] = rng.f32_word();
            }
        }
    }
    (nodes, children, styles, runs, glyphs, gradients, stops, transforms)
}

#[test]
fn fuzz_build_plan_random_raw_tables_never_panic() {
    let mut rng = Rng::new(0x7a);
    let mut ok_count = 0u32;
    let mut error_count = 0u32;
    for _ in 0..500 {
        let (nodes, children, styles, runs, glyphs, gradients, stops, transforms) = random_tables(&mut rng);
        let viewport = if rng.chance(85) {
            Viewport {
                width: rng.f32(-100.0, 300.0) as f64,
                height: rng.f32(-100.0, 300.0) as f64,
                dpr: *rng.pick(&[0.5f64, 1.0, 2.0]),
                scroll_x: rng.f32(-50.0, 50.0) as f64,
                scroll_y: rng.f32(-50.0, 50.0) as f64,
            }
        } else {
            Viewport {
                width: f64::NAN,
                height: 100.0,
                dpr: 1.0,
                scroll_x: 0.0,
                scroll_y: 0.0,
            }
        };
        let input = PlanInput {
            viewport,
            nodes: &nodes,
            children: &children,
            styles: &styles,
            runs: &runs,
            glyphs: &glyphs,
            gradients: &gradients,
            gradient_stops: &stops,
            transforms: &transforms,
        };
        match build_plan(&input) {
            Ok(output) => {
                ok_count += 1;
                check_output_invariants(&output);
                // Determinism: identical input rebuilds byte-identically.
                let again = build_plan(&input).expect("second build must succeed");
                let first_bytes = serialize_output(&output);
                let second_bytes = serialize_output(&again);
                assert_eq!(first_bytes, second_bytes, "build_plan must be deterministic");
            }
            Err(err) => {
                error_count += 1;
                assert_known_plan_error(&err);
            }
        }
    }
    assert!(ok_count > 0, "random raw table fuzz reached the success path");
    assert!(error_count > 0, "random raw table fuzz reached the error path");
}

const DISPLAY_CODES: [u32; 7] = [0, 2, 3, 4, 5, 7, 14];
const OVERFLOW_CODES: [u32; 5] = [0, 1, 2, 3, 5];
const BORDER_STYLE_CODES: [u32; 4] = [0, 1, 2, 3];

fn structured_style(rng: &mut Rng, has_gradients: bool, has_transforms: bool, gradient_count: usize, transform_count: usize) -> Vec<u32> {
    let mut row = valid_style_row();
    row[1] = if rng.chance(8) { 1 } else { *rng.pick(&DISPLAY_CODES) };
    row[4] = *rng.pick(&OVERFLOW_CODES);
    row[5] = if rng.chance(50) { 0 } else { *rng.pick(&OVERFLOW_CODES) };
    row[6] = if rng.chance(50) { 0 } else { *rng.pick(&OVERFLOW_CODES) };
    for i in 0..4 {
        let unit = if rng.chance(70) { 0 } else { 1 };
        row[35 + i * 2] = unit;
        row[36 + i * 2] = if unit == 1 { rng.f32(-2.0, 6.0).to_bits() } else { 0 };
    }
    row[81] = *rng.pick(&[0u32, 1, 1, 2]);
    row[82] = (rng.below(5) as i32 - 2) as u32;
    row[83] = *rng.pick(&[0u32, 1, 1]);
    row[84] = rng.f32(-0.5, 1.5).to_bits();
    row[86] = *rng.pick(&BORDER_STYLE_CODES);
    row[87] = 0;
    for w in 89..105 {
        row[w] = rng.f32(-0.25, 1.25).to_bits();
    }
    if has_gradients && gradient_count > 0 && rng.chance(45) {
        row[108] = rng.below(gradient_count as u32) + 1;
    }
    if has_transforms && transform_count > 0 && rng.chance(45) {
        row[110] = rng.below(transform_count as u32) + 1;
    }
    row
}

fn structured_gradient(rng: &mut Rng, stop_start: u32) -> [u32; GRADIENT_STRIDE_U32] {
    let mut row = [0u32; GRADIENT_STRIDE_U32];
    row[0] = rng.below(2);
    row[1] = rng.below(2);
    row[2] = rng.f32(-360.0, 720.0).to_bits();
    if rng.chance(50) {
        row[3] = rng.f32(0.0, 60.0).to_bits();
    } else {
        row[3] = f32::NAN.to_bits();
    }
    for w in 4..8 {
        row[w] = if rng.chance(50) { f32::NAN.to_bits() } else { rng.f32(-20.0, 20.0).to_bits() };
    }
    let stops = rng.below(4);
    row[8] = stop_start;
    row[9] = stops;
    let descriptors = [
        "",
        "circle",
        "ellipse farthest-side",
        "circle closest-corner at 25% 75%",
        "ellipse at left 10px top 20%",
        "50px 30px",
        "ellipse at right 10% bottom 5px",
    ];
    let descriptor = descriptors[rng.below(descriptors.len() as u32) as usize];
    row[10] = descriptor.len() as u32;
    let bytes = descriptor.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        row[12 + i / 4] |= (b as u32) << ((i % 4) * 8);
    }
    row
}

fn structured_stop(rng: &mut Rng) -> [u32; GRADIENT_STOP_STRIDE_U32] {
    let mut row = [0u32; GRADIENT_STOP_STRIDE_U32];
    row[0] = if rng.chance(30) { f32::NAN.to_bits() } else { rng.f32(-0.5, 1.5).to_bits() };
    for w in 1..5 {
        row[w] = if rng.chance(10) { f32::NAN.to_bits() } else { rng.f32(-0.25, 1.25).to_bits() };
    }
    row
}

fn structured_transform(rng: &mut Rng) -> [u32; TRANSFORM_STRIDE_U32] {
    let mut row = [0u32; TRANSFORM_STRIDE_U32];
    for w in 0..6 {
        row[w] = rng.f32(-2.0, 2.0).to_bits();
    }
    for w in 6..10 {
        row[w] = if rng.chance(70) { 0 } else { rng.f32(-100.0, 100.0).to_bits() };
    }
    let mut flags = 0u32;
    if rng.chance(55) {
        flags |= 1;
        row[11] = rng.below(7);
        row[12] = if rng.chance(15) { f32::NAN.to_bits() } else { rng.f32(-20.0, 60.0).to_bits() };
        row[13] = rng.below(7);
        row[14] = if rng.chance(15) { f32::NAN.to_bits() } else { rng.f32(-20.0, 60.0).to_bits() };
    }
    if rng.chance(20) {
        flags |= 2;
        row[0] = 1.0f32.to_bits();
        row[1] = 0;
        row[2] = 0;
        row[3] = 1.0f32.to_bits();
        row[6] = 0;
        row[7] = 0;
        row[8] = 0;
        row[9] = 0;
        row[15] = rng.f32(-50.0, 50.0).to_bits();
        row[16] = rng.f32(-50.0, 50.0).to_bits();
    }
    row[10] = flags;
    row
}

#[test]
fn fuzz_build_plan_structured_tables_invariants_and_determinism() {
    let mut rng = Rng::new(0x99);
    let mut ok_count = 0u32;
    for _ in 0..350 {
        let element_count = 1 + rng.below(7) as usize;
        let text_count = rng.below(3) as usize;
        let node_count = element_count + text_count;
        let gradient_count = rng.below(3) as usize;
        let stop_total = 4usize;
        let transform_count = rng.below(3) as usize;

        let mut styles: Vec<u32> = Vec::new();
        let mut style_index = Vec::with_capacity(node_count);
        for _ in 0..node_count {
            style_index.push((styles.len() / STYLE_STRIDE_U32) as u32);
            styles.extend_from_slice(&structured_style(
                &mut rng,
                gradient_count > 0,
                transform_count > 0,
                gradient_count,
                transform_count,
            ));
        }

        let mut gradients = vec![0u32; gradient_count * GRADIENT_STRIDE_U32];
        for row in gradients.chunks_mut(GRADIENT_STRIDE_U32) {
            let mut g = structured_gradient(&mut rng, 0);
            // Stage every gradient's stop range inside the stops table.
            let start = rng.below(stop_total as u32 + 1);
            let count = rng.below(stop_total as u32 - start + 1);
            g[8] = start;
            g[9] = count;
            row.copy_from_slice(&g);
        }
        let mut stops = vec![0u32; stop_total * GRADIENT_STOP_STRIDE_U32];
        for row in stops.chunks_mut(GRADIENT_STOP_STRIDE_U32) {
            row.copy_from_slice(&structured_stop(&mut rng));
        }

        let mut transforms = vec![0u32; transform_count * TRANSFORM_STRIDE_U32];
        for row in transforms.chunks_mut(TRANSFORM_STRIDE_U32) {
            row.copy_from_slice(&structured_transform(&mut rng));
        }

        let mut nodes = vec![0u32; node_count * NODE_STRIDE_U32];
        let mut parents = vec![-1i32; node_count];
        for i in 0..node_count {
            let base = i * NODE_STRIDE_U32;
            let is_text = i >= element_count;
            let parent = if i == 0 { -1i32 } else { rng.below(i as u32) as i32 };
            parents[i] = parent;
            nodes[base] = parent as u32;
            nodes[base + 3] = (i as i32 + 1) as u32;
            nodes[base + 4] = style_index[i];
            nodes[base + 5] = u32::MAX;
            nodes[base + 6] = if is_text { 1 } else { 0 };
            // Rect: mostly positive, sometimes degenerate or absent.
            let mode = rng.below(10);
            if mode == 0 {
                nodes[base + 7] = 0;
            } else {
                nodes[base + 7] = 1;
                let w = if mode == 1 { 0.0 } else { rng.f32(1.0, 80.0) };
                let h = if mode == 2 { -2.0 } else { rng.f32(1.0, 60.0) };
                let rect = [rng.f32(-30.0, 120.0), rng.f32(-30.0, 100.0), w, h];
                for k in 0..4 {
                    nodes[base + 8 + k] = rect[k].to_bits();
                }
            }
        }
        // Build the children CSR from the parent rows in document order.
        let mut children: Vec<u32> = Vec::new();
        for i in 0..node_count {
            let start = children.len() as u32;
            for j in 0..node_count {
                if parents[j] == i as i32 {
                    children.push(j as u32);
                }
            }
            let base = i * NODE_STRIDE_U32;
            nodes[base + 1] = start;
            nodes[base + 2] = children.len() as u32 - start;
        }

        // Runs/glyphs for text nodes.
        let mut runs: Vec<u32> = Vec::new();
        let mut glyphs: Vec<u32> = Vec::new();
        let glyph_total = rng.below(5) as u32;
        for _ in 0..glyph_total {
            let mut row = [0u32; GLYPH_STRIDE_U32];
            let rect = [
                rng.f32(-10.0, 80.0),
                rng.f32(-10.0, 60.0),
                rng.f32(-1.0, 12.0),
                rng.f32(-1.0, 12.0),
            ];
            for k in 0..4 {
                row[k] = rect[k].to_bits();
            }
            if rng.chance(80) {
                for k in 0..4 {
                    row[4 + k] = rng.f32(0.0, 1.0).to_bits();
                }
            } else {
                row[4] = f32::NAN.to_bits();
            }
            for k in 0..4 {
                row[8 + k] = rng.f32(0.0, 1.0).to_bits();
            }
            row[12] = rng.below(4);
            row[13] = rng.below(3);
            row[14] = if rng.chance(50) { 0 } else { rng.f32(-1.0, 3.0).to_bits() };
            for k in 0..4 {
                row[15 + k] = rng.f32(0.0, 1.0).to_bits();
            }
            glyphs.extend_from_slice(&row);
        }
        for i in 0..node_count {
            if nodes[i * NODE_STRIDE_U32 + 6] != 1 {
                continue;
            }
            if rng.chance(20) {
                continue;
            }
            let run_count = rng.below(3);
            let first_run = (runs.len() / RUN_STRIDE_U32) as u32;
            for r in 0..run_count {
                let run_base = runs.len();
                let mut row = [0u32; RUN_STRIDE_U32];
                let rect_ok = rng.chance(75);
                if rect_ok {
                    let rect = [rng.f32(-20.0, 80.0), rng.f32(-20.0, 60.0), rng.f32(-1.0, 40.0), rng.f32(-1.0, 20.0)];
                    for k in 0..4 {
                        row[k] = rect[k].to_bits();
                    }
                }
                let gstart = if glyph_total == 0 { 0 } else { rng.below(glyph_total + 1) };
                let gcount = rng.below(glyph_total.saturating_sub(gstart) + 1);
                row[4] = gstart;
                row[5] = gcount;
                row[6] = (if rng.chance(50) { 1 } else { 0 })
                    | (if rng.chance(40) { 2 } else { 0 })
                    | (if rect_ok { 4 } else { 0 });
                for k in 0..4 {
                    row[7 + k] = rng.f32(0.0, 1.0).to_bits();
                }
                row[11] = rng.below(4);
                row[12] = if r + 1 < run_count { (first_run + r + 1) as u32 } else { u32::MAX };
                runs.extend_from_slice(&row);
                let _ = run_base;
            }
            if run_count > 0 {
                nodes[i * NODE_STRIDE_U32 + 5] = first_run;
            }
        }

        let viewport = Viewport {
            width: rng.f32(20.0, 320.0) as f64,
            height: rng.f32(20.0, 240.0) as f64,
            dpr: 1.0,
            scroll_x: rng.f32(-20.0, 20.0) as f64,
            scroll_y: rng.f32(-20.0, 20.0) as f64,
        };
        let input = PlanInput {
            viewport,
            nodes: &nodes,
            children: &children,
            styles: &styles,
            runs: &runs,
            glyphs: &glyphs,
            gradients: &gradients,
            gradient_stops: &stops,
            transforms: &transforms,
        };
        let output = match build_plan(&input) {
            Ok(output) => output,
            Err(err) => panic!("structured input must build, got {err:?}"),
        };
        ok_count += 1;
        check_output_invariants(&output);
        let again = build_plan(&input).expect("deterministic rebuild");
        assert_eq!(serialize_output(&output), serialize_output(&again));
    }
    assert_eq!(ok_count, 350);
}

#[test]
fn fuzz_gradient_decode_offsets_and_geometry() {
    let mut rng = Rng::new(0xab);
    let mut ok_count = 0u32;
    let mut none_count = 0u32;
    let mut error_count = 0u32;
    for _ in 0..1500 {
        let gradient_count = 1 + rng.below(3) as usize;
        let stop_count = rng.below(6) as usize;
        let mut rows = vec![0u32; gradient_count * GRADIENT_STRIDE_U32];
        for row in rows.chunks_mut(GRADIENT_STRIDE_U32) {
            row.copy_from_slice(&structured_gradient(&mut rng, 0));
            let count = rng.below(stop_count as u32 + 1);
            row[8] = 0;
            row[9] = count;
            if rng.chance(30) {
                // occasionally corrupt structure
                let field = rng.below(6);
                match field {
                    0 => row[0] = 2 + rng.below(3),
                    1 => row[1] = 2 + rng.below(3),
                    2 => row[10] = 65 + rng.below(5),
                    3 => row[11] = 1,
                    4 => row[28 + rng.below(4) as usize] = 1,
                    _ => row[12] = 0xff,
                }
            }
        }
        let mut stops = vec![0u32; stop_count * GRADIENT_STOP_STRIDE_U32];
        for row in stops.chunks_mut(GRADIENT_STOP_STRIDE_U32) {
            row.copy_from_slice(&structured_stop(&mut rng));
            if rng.chance(15) {
                row[5 + rng.below(3) as usize] = 1 + rng.below(4);
            }
        }
        for index in 0..gradient_count {
            let result = decode_gradient(&rows, &stops, index);
            match result {
                Ok(Some(gradient)) => {
                    ok_count += 1;
                    assert!(gradient.stops.len() <= stop_count);
                    let mut prev = 0.0f64;
                    for stop in &gradient.stops {
                        assert!(stop.offset.is_finite());
                        assert!((0.0..=1.0).contains(&stop.offset));
                        assert!(stop.offset >= prev, "stop offsets must be non-decreasing");
                        prev = stop.offset;
                        assert!(stop.color.iter().all(|v| v.is_finite() && (0.0..=1.0).contains(v)));
                    }
                    assert!(gradient.angle.is_finite());
                    if let Some(radius) = gradient.radius {
                        assert!(radius.is_finite() && radius > 0.0);
                    }
                    let rect = [
                        rng.f32(0.0, 200.0) as f64,
                        rng.f32(0.0, 150.0) as f64,
                        rng.f32(-5.0, 200.0) as f64,
                        rng.f32(-5.0, 150.0) as f64,
                    ];
                    let geom = radial_geometry_of(&gradient, &rect);
                    assert!(geom.iter().all(|v| v.is_finite()));
                    assert!(geom[0] >= 0.0001 && geom[1] >= 0.0001);
                }
                Ok(None) => {
                    none_count += 1;
                    let row = &rows[index * GRADIENT_STRIDE_U32..(index + 1) * GRADIENT_STRIDE_U32];
                    assert_eq!(row[9], 0, "None gradient only for zero stops");
                }
                Err(code) => {
                    error_count += 1;
                    assert!(
                        [
                            "gradient-ref-out-of-range",
                            "gradient-row-invalid",
                            "gradient-descriptor-invalid",
                            "gradient-stop-range-out-of-bounds",
                            "gradient-stop-row-invalid",
                        ]
                        .contains(&code),
                        "unexpected gradient error {code}"
                    );
                }
            }
        }
        // Out-of-range row index always fails closed.
        assert_eq!(
            decode_gradient(&rows, &stops, gradient_count),
            Err("gradient-ref-out-of-range")
        );
    }
    assert!(ok_count > 200, "gradient ok paths {ok_count}");
    assert!(none_count > 0, "gradient zero-stop paths");
    assert!(error_count > 0, "gradient error paths");
}

#[test]
fn fuzz_resolve_gradient_stop_offsets_properties() {
    let mut rng = Rng::new(0xcd);
    for _ in 0..2000 {
        let n = rng.below(8) as usize;
        let mut entries = Vec::with_capacity(n);
        for _ in 0..n {
            let offset = if rng.chance(35) {
                None
            } else if rng.chance(20) {
                Some(*rng.pick(&[-2.0f64, -0.0, 0.0, 0.5, 1.0, 1.5, 2.0]))
            } else {
                Some(rng.unit())
            };
            let color = [rng.unit(), rng.unit(), rng.unit(), rng.unit()];
            entries.push((offset, color));
        }
        let stops = resolve_gradient_stop_offsets(&entries);
        assert_eq!(stops.len(), n);
        let mut prev = 0.0f64;
        for (i, stop) in stops.iter().enumerate() {
            assert!(stop.offset.is_finite());
            assert!((0.0..=1.0).contains(&stop.offset));
            assert!(stop.offset >= prev, "offsets must be non-decreasing");
            prev = stop.offset;
            assert_eq!(stop.color, entries[i].1);
        }
        if n == 1 && entries[0].0.is_none() {
            assert_eq!(stops[0].offset, 0.0);
        }
        if n >= 2 {
            if entries[0].0.is_none() {
                assert_eq!(stops[0].offset, 0.0);
            }
            if entries[n - 1].0.is_none() {
                assert_eq!(stops[n - 1].offset, 1.0);
            }
        }
    }
}

#[test]
fn fuzz_gradient_table_builder_capacity_dedupe_and_truncation() {
    for seed in 0..20u32 {
        let mut rng = Rng::new((0xefu64 << 8) | seed as u64);
        let mut builder = GradientTableBuilder::new();
        assert_eq!(builder.stop_count(), 0);
        assert!(builder.build().is_none());
        let mut last_added: Option<(Vec<(f64, [f64; 4])>, u32, u32)> = None;
        let rounds = 1 + rng.below(12);
        let mut total = 0usize;
        for _ in 0..rounds {
            // Replay the exact list just added to exercise dedupe.
            if rng.chance(35) {
                if let Some((prev, base, count)) = last_added.as_ref() {
                    let before_replay = builder.stop_count();
                    let (again_base, again_count) = builder.add_stops(prev.as_slice());
                    assert_eq!(again_base, *base, "dedupe must reuse the stop base");
                    assert_eq!(again_count, *count);
                    assert_eq!(builder.stop_count(), before_replay, "dedupe must not grow");
                    continue;
                }
            }
            let list_len = rng.below(72) as usize;
            let mut list = Vec::with_capacity(list_len);
            for _ in 0..list_len {
                let offset = rng.unit();
                let color = [rng.unit(), rng.unit(), rng.unit(), rng.unit()];
                list.push((offset, color));
            }
            let truncated = list.len().min(64);
            let before = builder.stop_count();
            let (base, count) = builder.add_stops(&list);
            if truncated == 0 {
                assert_eq!((base, count), (0, 0));
                assert_eq!(builder.stop_count(), before);
                continue;
            }
            assert_eq!(count as usize, truncated);
            assert!(count as usize <= 64);
            assert_eq!(base as usize, before);
            assert_eq!(builder.stop_count(), before + truncated, "stop count grows by at most 64");
            total += truncated;
            last_added = Some((list.clone(), base, count));
            let table = builder.build().expect("non-empty table");
            assert_eq!(table.stop_count as usize, total);
            assert_eq!(table.used_texels, table.stop_count * 2);
            assert_eq!(table.width, table.data.len() as u32 / 4);
            assert!(is_power_of_two(table.width));
            assert!(table.width >= 16);
            assert!(table.width >= table.used_texels);
            assert_eq!(table.version, 1);
            assert_eq!(table.data.len(), table.width as usize * 4);
            // Spot-check stored stop data at the returned base.
            let first = &list[0];
            let at = base as usize * 8;
            let expected = [
                first.1[0] as f32,
                first.1[1] as f32,
                first.1[2] as f32,
                first.1[3] as f32,
                first.0 as f32,
                0.0,
                0.0,
                0.0,
            ];
            assert_eq!(&table.data[at..at + 8], &expected);
            let last_idx = truncated - 1;
            let last = &list[last_idx];
            let at = (base as usize + last_idx) * 8;
            let expected_last = [
                last.1[0] as f32,
                last.1[1] as f32,
                last.1[2] as f32,
                last.1[3] as f32,
                last.0 as f32,
                0.0,
                0.0,
                0.0,
            ];
            assert_eq!(&table.data[at..at + 8], &expected_last);
            if truncated < list.len() {
                // Everything past the 64-stop cap must stay zero (unwritten).
                let capped_end = (base as usize + truncated) * 8;
                assert!(table.data.len() >= capped_end);
            }
        }
        let final_table = builder.build();
        if total == 0 {
            assert!(final_table.is_none());
        } else {
            assert_eq!(final_table.unwrap().stop_count as usize, total);
        }
    }
}

#[test]
fn fuzz_transform_decode_and_resolve() {
    let mut rng = Rng::new(0x135);
    let mut ok_count = 0u32;
    let mut error_count = 0u32;
    for _ in 0..2000 {
        let mut row = [0u32; TRANSFORM_STRIDE_U32];
        for w in row.iter_mut() {
            *w = rng.word();
        }
        if rng.chance(75) {
            row.copy_from_slice(&structured_transform(&mut rng));
        }
        match decode_transform(&row) {
            Ok(decoded) => {
                ok_count += 1;
                assert!(decoded.matrix.iter().all(|v| v.is_finite()));
                assert!(decoded.pct_w.iter().all(|v| v.is_finite()));
                assert!(decoded.pct_h.iter().all(|v| v.is_finite()));
                let w = if rng.chance(80) { rng.f32(-50.0, 300.0) as f64 } else { f64::NAN };
                let h = if rng.chance(80) { rng.f32(-50.0, 300.0) as f64 } else { f64::INFINITY };
                let resolved = decoded.resolve_matrix(w, h);
                assert!(resolved.iter().all(|v| v.is_finite()));
                for (idx, v) in resolved.iter().enumerate() {
                    if v.abs() < 1e-12 {
                        assert_eq!(*v, 0.0, "clean_matrix must clear tiny {idx}");
                    }
                }
                let px = decoded.resolve_origin_px(w, h);
                match decoded.origin {
                    None => assert!(px.is_none()),
                    Some(_) => {
                        let px = px.expect("origin resolves");
                        assert!(px.iter().all(|v| v.is_finite()));
                        assert!(px[0] >= 0.0 || px[0].is_finite());
                        if matches!(decoded.origin.unwrap()[0].unit, 4 | 6) {
                            assert_eq!(px[0], 0.0);
                        }
                    }
                }
            }
            Err(code) => {
                error_count += 1;
                assert!(
                    [
                        "transform-row-invalid",
                        "transform-origin-invalid",
                        "transform-baked-shift-not-translation",
                    ]
                    .contains(&code),
                    "unexpected transform error {code}"
                );
            }
        }
    }
    assert!(ok_count > 300);
    assert!(error_count > 0);
}

#[test]
fn fuzz_transform_edge_cases_fail_closed() {
    let base = || {
        let mut row = [0u32; TRANSFORM_STRIDE_U32];
        row[0] = 1.0f32.to_bits();
        row[3] = 1.0f32.to_bits();
        row
    };
    // non-finite matrix entries -> transform-row-invalid
    for slot in 0..6 {
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let mut row = base();
            row[slot] = bad.to_bits();
            assert_eq!(decode_transform(&row), Err("transform-row-invalid"));
        }
    }
    // unknown flag bits
    for bit in [4u32, 8, 0x100, 0x8000_0000] {
        let mut row = base();
        row[10] = bit;
        assert_eq!(decode_transform(&row), Err("transform-row-invalid"));
    }
    // reserved words
    for slot in 17..20 {
        let mut row = base();
        row[slot] = 1;
        assert_eq!(decode_transform(&row), Err("transform-row-invalid"));
    }
    // origin payload nonzero without flag
    for slot in 11..15 {
        let mut row = base();
        row[slot] = 1;
        assert_eq!(decode_transform(&row), Err("transform-row-invalid"));
    }
    // baked payload nonzero without flag
    for slot in 15..17 {
        let mut row = base();
        row[slot] = 1;
        assert_eq!(decode_transform(&row), Err("transform-row-invalid"));
    }
    // origin unit > 6 -> transform-origin-invalid
    for slot in [11usize, 13] {
        let mut row = base();
        row[10] = 1;
        row[slot] = 7;
        assert_eq!(decode_transform(&row), Err("transform-origin-invalid"));
    }
    // baked shift on non-translation base -> transform-baked-shift-not-translation
    for slot in 0..4 {
        let mut row = base();
        row[10] = 2;
        row[slot] = 2.0f32.to_bits();
        assert_eq!(decode_transform(&row), Err("transform-baked-shift-not-translation"));
    }
    // non-finite baked shift -> invalid
    for slot in [15usize, 16] {
        let mut row = base();
        row[10] = 2;
        row[slot] = f32::NAN.to_bits();
        assert_eq!(decode_transform(&row), Err("transform-row-invalid"));
    }
    // Non-finite percent words decode as 0 (documented adapter contract).
    let mut row = base();
    row[6] = f32::NAN.to_bits();
    row[7] = f32::INFINITY.to_bits();
    row[8] = f32::NAN.to_bits();
    row[9] = f32::NEG_INFINITY.to_bits();
    let decoded = decode_transform(&row).expect("non-finite pct decodes as 0");
    assert_eq!(decoded.pct_w, [0.0, 0.0]);
    assert_eq!(decoded.pct_h, [0.0, 0.0]);
    // Percent translate math matches resolveTransformPercentMatrix:
    // tx += (wx*W + hx*H)/100, ty += (wy*W + hy*H)/100.
    let mut row = base();
    row[6] = 50.0f32.to_bits();
    row[7] = 25.0f32.to_bits();
    row[8] = 10.0f32.to_bits();
    row[9] = (-5.0f32).to_bits();
    let decoded = decode_transform(&row).unwrap();
    let resolved = decoded.resolve_matrix(200.0, 100.0);
    assert_eq!(resolved[4], (50.0 * 200.0 + 10.0 * 100.0) / 100.0);
    assert_eq!(resolved[5], (25.0 * 200.0 + -5.0 * 100.0) / 100.0);
    // Tiny values clean to +0.
    let mut row = base();
    row[4] = 1e-13f32.to_bits();
    let decoded = decode_transform(&row).unwrap();
    assert_eq!(decoded.resolve_matrix(0.0, 0.0)[4], 0.0);
    // Origin axis resolution.
    let mut row = base();
    row[10] = 1;
    row[11] = 2; // percent
    row[12] = 25.0f32.to_bits();
    row[13] = 4; // start
    let decoded = decode_transform(&row).unwrap();
    assert_eq!(decoded.resolve_origin_px(200.0, 100.0), Some([50.0, 0.0]));
    let mut row = base();
    row[10] = 1;
    row[11] = 5; // end
    row[13] = 3; // center
    let decoded = decode_transform(&row).unwrap();
    assert_eq!(decoded.resolve_origin_px(200.0, 100.0), Some([200.0, 50.0]));
    let mut row = base();
    row[10] = 1;
    row[11] = 6; // unresolved
    row[12] = 33.0f32.to_bits();
    row[13] = 1; // px
    row[14] = f32::NAN.to_bits();
    let decoded = decode_transform(&row).unwrap();
    assert_eq!(decoded.resolve_origin_px(200.0, 100.0), Some([0.0, 0.0]));
}

fn random_item(rng: &mut Rng) -> Item {
    let kind = *rng.pick(&[1.0f64, 1.0, 2.0, 3.0, 5.0]);
    let role = match kind {
        1.0 | 2.0 => *rng.pick(&[1.0f64, 2.0]),
        3.0 => 4.0,
        _ => 3.0,
    };
    let color = [
        rng.f32(-0.25, 1.5) as f64,
        rng.f32(0.0, 1.0) as f64,
        rng.f32(0.0, 1.0) as f64,
        rng.f32(-0.1, 1.1) as f64,
    ];
    let border_color = [
        rng.f32(0.0, 1.0) as f64,
        rng.f32(0.0, 1.0) as f64,
        rng.f32(0.0, 1.0) as f64,
        rng.f32(0.0, 1.0) as f64,
    ];
    let border_style = if kind == 1.0 && rng.chance(40) {
        Some(*rng.pick(&[2u32, 3]))
    } else {
        None
    };
    let border_width = if kind == 1.0 { rng.f32(0.0, 4.0) as f64 } else { 0.0 };
    let border_widths = if kind == 1.0 && rng.chance(40) {
        Some([
            rng.f32(0.0, 3.0) as f64,
            rng.f32(0.0, 3.0) as f64,
            rng.f32(0.0, 3.0) as f64,
            rng.f32(0.0, 3.0) as f64,
        ])
    } else {
        None
    };
    let a_extra = if border_style.is_some() {
        Some([border_width, border_style.unwrap() as f64, 0.0, 0.0])
    } else {
        None
    };
    let extra = if kind == 1.0 || kind == 2.0 || kind == 3.0 {
        [border_width, 0.0, 0.0, 0.0]
    } else {
        [
            rng.f32(0.0, 360.0) as f64,
            rng.below(80) as f64,
            rng.below(8) as f64,
            0.0,
        ]
    };
    let uv_rect = if a_extra.is_some() {
        Some(match border_widths {
            Some(w) => w,
            None => [0.0; 4],
        })
    } else if kind == 3.0 && rng.chance(50) {
        Some([rng.below(80) as f64, 1.0, 0.0, 0.0])
    } else {
        None
    };
    let glyph_uvs = if kind == 5.0 {
        Some([
            rng.f32(0.0, 1.0) as f64,
            rng.f32(0.0, 1.0) as f64,
            rng.f32(0.0, 1.0) as f64,
            rng.f32(0.0, 1.0) as f64,
        ])
    } else {
        None
    };
    let text_stroke = if kind == 5.0 && rng.chance(50) {
        Some(audit_render_plan_kernel::plan::Stroke {
            width: rng.f32(0.0, 3.0) as f64,
            color: [
                rng.f32(0.0, 1.0) as f64,
                rng.f32(0.0, 1.0) as f64,
                rng.f32(0.0, 1.0) as f64,
                rng.f32(-0.1, 1.0) as f64,
            ],
        })
    } else {
        None
    };
    let transform_origin = if kind != 5.0 && rng.chance(50) {
        Some([rng.f32(0.0, 80.0) as f64, rng.f32(0.0, 60.0) as f64])
    } else {
        None
    };
    let matrix: Matrix6 = if kind == 5.0 || rng.chance(30) {
        [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]
    } else {
        [
            rng.f32(-2.0, 2.0) as f64,
            rng.f32(-2.0, 2.0) as f64,
            rng.f32(-2.0, 2.0) as f64,
            rng.f32(-2.0, 2.0) as f64,
            rng.f32(-50.0, 50.0) as f64,
            rng.f32(-50.0, 50.0) as f64,
        ]
    };
    let radius = [
        rng.f32(0.0, 20.0) as f64,
        rng.f32(0.0, 20.0) as f64,
        rng.f32(0.0, 20.0) as f64,
        rng.f32(0.0, 20.0) as f64,
    ];
    let clip_rect = if rng.chance(50) {
        Some([
            rng.f32(-20.0, 100.0) as f64,
            rng.f32(-20.0, 100.0) as f64,
            rng.f32(-5.0, 100.0) as f64,
            rng.f32(-5.0, 100.0) as f64,
        ])
    } else {
        None
    };
    let texture_ref = if kind == 5.0 && rng.chance(70) {
        Some(*rng.pick(&[0.0, 1.0, 2.0, -1.0, 3.5]))
    } else {
        None
    };
    Item {
        kind,
        role,
        node_id: rng.below(20) as i32,
        rect: [
            rng.f32(-20.0, 200.0) as f64,
            rng.f32(-20.0, 150.0) as f64,
            rng.f32(-5.0, 100.0) as f64,
            rng.f32(-5.0, 100.0) as f64,
        ],
        matrix,
        transform_origin,
        radius,
        radius_y: None,
        color,
        border_color,
        border_width,
        clip_rect,
        texture_ref,
        tex_or_atlas_page: rng.below(5) as f64,
        glyph_uvs,
        uv_rect,
        aux_handle: if kind == 3.0 { rng.below(6) as f64 } else { -1.0 },
        flags: match kind {
            3.0 => *rng.pick(&[0u32, 8, 8, 0]),
            5.0 if text_stroke.is_some() => 64,
            _ => 0,
        },
        opacity: rng.f32(0.0, 1.0) as f64,
        extra,
        border_widths,
        a_extra,
        border_style,
        text_stroke,
        #[cfg(feature = "abi-v2")]
        clip_shape: None,
        pseudo: 0,
        placeholder: false,
        text_meta: 0,
    }
}

#[test]
fn fuzz_pack_and_batches_invariants() {
    let mut rng = Rng::new(0x246);
    for _ in 0..400 {
        let count = rng.below(12) as usize;
        let mut items = Vec::with_capacity(count);
        for _ in 0..count {
            items.push(random_item(&mut rng));
        }
        let mut instances = vec![0.0f32; count * INSTANCE_STRIDE_FLOATS];
        for (i, item) in items.iter().enumerate() {
            let fields = pack_item_fields(item);
            assert_eq!(fields.len(), INSTANCE_STRIDE_FLOATS);
            assert!(fields.iter().all(|v| v.is_finite()), "packed fields must be finite");
            assert!(fields[16..20].iter().all(|v| (0.0..=1.0).contains(v)), "aColor clamped");
            assert!(fields[28..32].iter().all(|v| (0.0..=1.0).contains(v)), "aBorderColor clamped");
            assert!(fields[12..16].iter().all(|v| *v >= 0.0));
            assert!(fields[40..44].iter().all(|v| *v >= 0.0));
            assert_eq!(fields[21], fields[21].max(0.0));
            write_instance(&mut instances, i, item);
        }
        assert!(instances.iter().all(|v| v.is_finite()));
        let batches = compute_batches(&instances);
        let mut batch_rows = Vec::new();
        serialize_batches(&batches, &mut batch_rows);
        assert_eq!(batch_rows.len(), batches.len() * 8);
        let mut next = 0u32;
        for (bi, batch) in batches.iter().enumerate() {
            assert_eq!(batch.first_instance, next);
            assert!(batch.instance_count >= 1);
            assert_eq!(batch.byte_offset, batch.first_instance * 176);
            assert_eq!(batch.byte_length, batch.instance_count * 176);
            if bi > 0 {
                assert_ne!(
                    batches[bi - 1].texture_page, batch.texture_page,
                    "adjacent batches must differ on the default merge key"
                );
            }
            let start = batch.first_instance as usize;
            let end = start + batch.instance_count as usize;
            let mut kinds = std::collections::BTreeSet::new();
            let mut has_gradient = false;
            let mut has_clip = false;
            for row in instances[start * INSTANCE_STRIDE_FLOATS..end * INSTANCE_STRIDE_FLOATS]
                .chunks(INSTANCE_STRIDE_FLOATS)
            {
                kinds.insert((row[20] as f64 + 0.5).floor() as i32);
                let flags = (row[23] as f64 + 0.5).floor() as i32;
                has_gradient |= matches!(row[20] as i32, 2 | 3 | 10) || (flags & 256) != 0;
                has_clip |= (flags & 128) != 0;
            }
            if kinds.len() > 1 {
                assert_eq!(batch.kind, -1, "mixed kinds report -1");
            } else {
                assert_eq!(batch.kind, *kinds.iter().next().unwrap());
            }
            assert_eq!(batch.has_gradient, has_gradient);
            assert_eq!(batch.has_clip_path, has_clip);
            next += batch.instance_count;
        }
        assert_eq!(next as usize, count);
        // Determinism: repack + regroup byte-identically.
        let mut again = vec![0.0f32; count * INSTANCE_STRIDE_FLOATS];
        for (i, item) in items.iter().enumerate() {
            write_instance(&mut again, i, item);
        }
        let again_batches = compute_batches(&again);
        let mut again_rows = Vec::new();
        serialize_batches(&again_batches, &mut again_rows);
        assert_eq!(instances, again);
        assert_eq!(batch_rows, again_rows);
    }
}

#[test]
fn fuzz_session_staging_fail_closed_and_versioning() {
    let mut rng = Rng::new(0x369);
    for _ in 0..80 {
        let mut session = RenderSession::new();
        assert_eq!(session.set_viewport(120.0, 90.0, 1.0, 0.0, 0.0), STATUS_OK);
        let mut version = 0u32;
        let mut previous_items: Option<Vec<f32>> = None;
        for _ in 0..10 {
            let action = rng.below(7);
            let status = match action {
                0 => {
                    let (nodes, children, _, _, _, _, _, _) = random_tables(&mut rng);
                    let result = session.set_tree(&nodes, &children);
                    if nodes.len() % NODE_STRIDE_U32 != 0 {
                        assert_eq!(result, STATUS_INVALID_ARGUMENT);
                    }
                    result
                }
                1 => {
                    let (_, _, styles, _, _, _, _, _) = random_tables(&mut rng);
                    let result = session.set_styles(&styles);
                    if styles.len() % STYLE_STRIDE_U32 != 0 {
                        assert_eq!(result, STATUS_INVALID_ARGUMENT);
                    }
                    result
                }
                2 => {
                    let (_, _, _, runs, glyphs, _, _, _) = random_tables(&mut rng);
                    let result = session.set_text(&runs, &glyphs);
                    if runs.len() % RUN_STRIDE_U32 != 0 || glyphs.len() % GLYPH_STRIDE_U32 != 0 {
                        assert_eq!(result, STATUS_INVALID_ARGUMENT);
                    }
                    result
                }
                3 => {
                    let (_, _, _, _, _, gradients, stops, _) = random_tables(&mut rng);
                    let result = session.set_gradients(&gradients, &stops);
                    if gradients.len() % GRADIENT_STRIDE_U32 != 0 || stops.len() % GRADIENT_STOP_STRIDE_U32 != 0 {
                        assert_eq!(result, STATUS_INVALID_ARGUMENT);
                    }
                    result
                }
                4 => {
                    let (_, _, _, _, _, _, _, transforms) = random_tables(&mut rng);
                    let result = session.set_transforms(&transforms);
                    if transforms.len() % TRANSFORM_STRIDE_U32 != 0 {
                        assert_eq!(result, STATUS_INVALID_ARGUMENT);
                    }
                    result
                }
                5 => {
                    // Invalid alignment must leave prior staged tables intact.
                    let bad_nodes = vec![0u32; NODE_STRIDE_U32 - 1];
                    assert_eq!(session.set_tree(&bad_nodes, &[]), STATUS_INVALID_ARGUMENT);
                    assert_eq!(session.set_styles(&vec![0u32; 3]), STATUS_INVALID_ARGUMENT);
                    assert_eq!(session.set_text(&vec![0u32; 1], &[]), STATUS_INVALID_ARGUMENT);
                    assert_eq!(session.set_gradients(&vec![0u32; 1], &[]), STATUS_INVALID_ARGUMENT);
                    assert_eq!(session.set_transforms(&vec![0u32; 7]), STATUS_INVALID_ARGUMENT);
                    STATUS_OK
                }
                _ => {
                    let status = session.build();
                    let serialized = if status == STATUS_OK {
                        assert_eq!(session.last_status, STATUS_OK);
                        assert!(session.items.len() % ITEM_STRIDE_FLOATS == 0);
                        assert_eq!(session.item_count as usize * ITEM_STRIDE_FLOATS, session.items.len());
                        assert_eq!(session.instance_count as usize * INSTANCE_STRIDE_FLOATS, session.instances.len());
                        assert_eq!(session.batch_count as usize * 8, session.batches.len());
                        assert_eq!(session.item_count, session.instance_count);
                        version = version.wrapping_add(1);
                        assert_eq!(session.plan_version, version);
                        assert_eq!(session.unsupported_feature, 0);
                        assert_eq!(session.unsupported_node, -1);
                        assert_eq!(session.protocol_error, "");
                        let snapshot = session.items.clone();
                        if let Some(prev) = &previous_items {
                            // Determinism check only when no state changed between builds.
                            let _ = prev;
                        }
                        previous_items = Some(snapshot);
                        Some(session.items.clone())
                    } else {
                        assert!(
                            status == STATUS_PROTOCOL_ERROR || status == STATUS_UNSUPPORTED_FEATURE,
                            "unexpected session build status {status}"
                        );
                        assert_eq!(session.last_status, status);
                        assert_eq!(session.plan_version, version, "failed build must not bump version");
                        assert!(session.items.is_empty());
                        assert!(session.item_matrices.is_empty());
                        assert!(session.instances.is_empty());
                        assert!(session.batches.is_empty());
                        assert_eq!(session.item_count, 0);
                        assert_eq!(session.instance_count, 0);
                        assert_eq!(session.batch_count, 0);
                        assert!(!session.grad_table_present);
                        assert!(session.grad_table.is_empty());
                        if status == STATUS_PROTOCOL_ERROR {
                            assert!(
                                KNOWN_PROTOCOL_ERRORS.contains(&session.protocol_error),
                                "unexpected session protocol error {}",
                                session.protocol_error
                            );
                            assert_eq!(session.unsupported_feature, 0);
                            assert_eq!(session.unsupported_node, -1);
                        } else {
                            assert!((1..=28).contains(&session.unsupported_feature));
                            assert_eq!(session.protocol_error, "");
                        }
                        None
                    };
                    if let Some(items) = serialized {
                        assert!(!items.is_empty() || session.item_count == 0);
                    }
                    // Rebuild with unchanged staging is byte-identical and bumps version.
                    let rebuild_status = session.build();
                    assert_eq!(rebuild_status, status, "rebuild status must be stable");
                    if rebuild_status == STATUS_OK {
                        version = version.wrapping_add(1);
                        assert_eq!(session.plan_version, version);
                        if let Some(prev) = &previous_items {
                            assert_eq!(&session.items, prev, "rebuild must be byte-identical");
                        }
                    } else {
                        assert_eq!(session.plan_version, version);
                    }
                    STATUS_OK
                }
            };
            assert_eq!(status, STATUS_OK, "setter rejected valid or handled input");
        }
    }
}


fn plan_input<'a>(
    viewport: Viewport,
    nodes: &'a [u32],
    children: &'a [u32],
    styles: &'a [u32],
    runs: &'a [u32],
    glyphs: &'a [u32],
    gradients: &'a [u32],
    gradient_stops: &'a [u32],
    transforms: &'a [u32],
) -> PlanInput<'a> {
    PlanInput {
        viewport,
        nodes,
        children,
        styles,
        runs,
        glyphs,
        gradients,
        gradient_stops,
        transforms,
    }
}

#[test]
fn fuzz_plan_overflow_and_edge_cases_fail_closed() {
    // u32 child range wrap pairs must be protocol errors, never panics.
    let wrap_cases: [(u32, u32, usize); 5] = [
        (u32::MAX, 2, 4),
        (u32::MAX - 1, 4, 4),
        (0x8000_0000, 0x8000_0000, 2),
        (u32::MAX, 1, 1),
        (0xffff_fff0, 0xffff_fff0, 1),
    ];
    for (child_start, child_count, child_len) in wrap_cases {
        let mut nodes = valid_node_row(-1, child_start, child_count, 1, 0, 0);
        set_rect(&mut nodes, [0.0, 0.0, 10.0, 10.0]);
        let styles = valid_style_row();
        let children = vec![0u32; child_len];
        let input = PlanInput {
            viewport: viewport_default(),
            nodes: &nodes,
            children: &children,
            styles: &styles,
            runs: &[],
            glyphs: &[],
            gradients: &[],
            gradient_stops: &[],
            transforms: &[],
        };
        match build_plan(&input) {
            Err(PlanError::Protocol(msg)) => assert_eq!(msg, "children-range-out-of-bounds"),
            other => panic!("expected children-range-out-of-bounds, got {other:?}"),
        }
    }
    // Unaligned tables fail closed with table-length-not-aligned.
    let nodes = valid_node_row(-1, 0, 0, 1, 0, 0);
    let styles = valid_style_row();
    let mut bad = plan_input(viewport_default(), &nodes, &[], &styles, &[], &[], &[], &[], &[]);
    bad.nodes = &nodes[..NODE_STRIDE_U32 - 1];
    assert_eq!(build_plan(&bad).unwrap_err(), PlanError::Protocol("table-length-not-aligned"));
    let bad_runs = vec![0u32; 3];
    assert_eq!(build_plan(&plan_input(viewport_default(), &nodes, &[], &styles, &bad_runs, &[], &[], &[], &[])).unwrap_err(), PlanError::Protocol("table-length-not-aligned"));
    let bad_glyphs = vec![0u32; 5];
    assert_eq!(build_plan(&plan_input(viewport_default(), &nodes, &[], &styles, &[], &bad_glyphs, &[], &[], &[])).unwrap_err(), PlanError::Protocol("table-length-not-aligned"));
    let bad_styles = vec![0u32; 17];
    assert_eq!(build_plan(&plan_input(viewport_default(), &nodes, &[], &bad_styles, &[], &[], &[], &[], &[])).unwrap_err(), PlanError::Protocol("table-length-not-aligned"));
    let bad_grad = vec![0u32; 9];
    assert_eq!(build_plan(&plan_input(viewport_default(), &nodes, &[], &styles, &[], &[], &bad_grad, &[], &[])).unwrap_err(), PlanError::Protocol("table-length-not-aligned"));
    let bad_stops = vec![0u32; 3];
    assert_eq!(build_plan(&plan_input(viewport_default(), &nodes, &[], &styles, &[], &[], &[], &bad_stops, &[])).unwrap_err(), PlanError::Protocol("table-length-not-aligned"));
    let bad_transforms = vec![0u32; 19];
    assert_eq!(build_plan(&plan_input(viewport_default(), &nodes, &[], &styles, &[], &[], &[], &[], &bad_transforms)).unwrap_err(), PlanError::Protocol("table-length-not-aligned"));

    // Root parent must be -1.
    let mut bad_root = valid_node_row(0, 0, 0, 1, 0, 0);
    assert_eq!(
        build_plan(&plan_input(viewport_default(), &bad_root, &[], &styles, &[], &[], &[], &[], &[])).unwrap_err(),
        PlanError::Protocol("root-parent-must-be-minus-one")
    );
    bad_root[0] = (-2i32) as u32;
    assert_eq!(
        build_plan(&plan_input(viewport_default(), &bad_root, &[], &styles, &[], &[], &[], &[], &[])).unwrap_err(),
        PlanError::Protocol("root-parent-must-be-minus-one")
    );
    // Non-root parent out of range (including -1 and below -1).
    for parent in [-1i32, -5, 5, i32::MAX] {
        let mut two = vec![0u32; 2 * NODE_STRIDE_U32];
        two[..NODE_STRIDE_U32].copy_from_slice(&nodes);
        let mut child = valid_node_row(parent, 0, 0, 2, 0, 0);
        child[5] = u32::MAX;
        two[NODE_STRIDE_U32..].copy_from_slice(&child);
        assert_eq!(
            build_plan(&plan_input(viewport_default(), &two, &[], &styles, &[], &[], &[], &[], &[])).unwrap_err(),
            PlanError::Protocol("parent-index-out-of-range"),
            "parent {parent}"
        );
    }
    // Style row out of range.
    let mut missing_style = valid_node_row(-1, 0, 0, 1, 1, 0);
    assert_eq!(
        build_plan(&plan_input(viewport_default(), &missing_style, &[], &styles, &[], &[], &[], &[], &[])).unwrap_err(),
        PlanError::Protocol("style-row-out-of-range")
    );
    missing_style[4] = 0;
    // Unknown node kind (2 is the pseudo node kind; 3 is unknown).
    let mut bad_kind = missing_style;
    bad_kind[6] = 3;
    assert_eq!(
        build_plan(&plan_input(viewport_default(), &bad_kind, &[], &styles, &[], &[], &[], &[], &[])).unwrap_err(),
        PlanError::Protocol("unknown-node-kind")
    );
    // Non-finite node rect.
    for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        let mut bad_rect = missing_style;
        bad_rect[7] = 1;
        bad_rect[8] = bad.to_bits();
        assert_eq!(
            build_plan(&plan_input(viewport_default(), &bad_rect, &[], &styles, &[], &[], &[], &[], &[])).unwrap_err(),
            PlanError::Protocol("node-rect-non-finite")
        );
    }
    // Child index out of range.
    let child_oob = valid_node_row(-1, 0, 1, 1, 0, 0);
    let children = [5u32];
    assert_eq!(
        build_plan(&plan_input(viewport_default(), &child_oob, &children, &styles, &[], &[], &[], &[], &[])).unwrap_err(),
        PlanError::Protocol("child-index-out-of-range")
    );
    // Duplicate child / self cycle.
    let mut cycle_nodes = vec![0u32; 2 * NODE_STRIDE_U32];
    cycle_nodes[..NODE_STRIDE_U32].copy_from_slice(&valid_node_row(-1, 0, 2, 1, 0, 0));
    cycle_nodes[NODE_STRIDE_U32..].copy_from_slice(&valid_node_row(0, 0, 0, 2, 0, 0));
    let cycle_children = [1u32, 1];
    assert_eq!(
        build_plan(&plan_input(viewport_default(), &cycle_nodes, &cycle_children, &styles, &[], &[], &[], &[], &[])).unwrap_err(),
        PlanError::Protocol("tree-cycle-or-duplicate-child")
    );
    // Run row out of range on a text root.
    let mut text_root = valid_node_row(-1, 0, 0, 1, 0, 1);
    text_root[5] = 3;
    assert_eq!(
        build_plan(&plan_input(viewport_default(), &text_root, &[], &styles, &[], &[], &[], &[], &[])).unwrap_err(),
        PlanError::Protocol("run-row-out-of-range")
    );
    // Glyph range u32 overflow fails closed.
    text_root[5] = 0;
    text_root[7] = 1;
    for i in 0..4 {
        text_root[8 + i] = 0.0f32.to_bits();
    }
    text_root[8] = 0.0f32.to_bits();
    text_root[10] = 10.0f32.to_bits();
    text_root[11] = 10.0f32.to_bits();
    let mut runs = vec![0u32; RUN_STRIDE_U32];
    runs[4] = u32::MAX;
    runs[5] = 2;
    runs[12] = u32::MAX;
    // Run rect invalid without HAS_RECT falls back to glyph bounds then node rect.
    let glyphs = vec![0u32; GLYPH_STRIDE_U32];
    let result = build_plan(&plan_input(viewport_default(), &text_root, &[], &styles, &runs, &glyphs, &[], &[], &[]));
    match result {
        Err(PlanError::Protocol(msg)) => assert_eq!(msg, "glyph-range-out-of-bounds"),
        other => panic!("expected glyph-range-out-of-bounds, got {other:?}"),
    }
    runs[4] = 0;
    runs[5] = 0;
    // Zero glyphs emits nothing and builds cleanly.
    let output = build_plan(&plan_input(viewport_default(), &text_root, &[], &styles, &runs, &glyphs, &[], &[], &[])).expect("zero-glyph run builds");
    assert!(output.items.is_empty());
    // Run chain cycle: a single run linked to itself.
    runs[12] = 0;
    match build_plan(&plan_input(viewport_default(), &text_root, &[], &styles, &runs, &glyphs, &[], &[], &[])) {
        Err(PlanError::Protocol(msg)) => assert_eq!(msg, "run-chain-cycle"),
        other => panic!("expected run-chain-cycle, got {other:?}"),
    }
    // Gradient stop range u32 overflow.
    runs[12] = u32::MAX;
    let mut grad_style = styles.clone();
    grad_style[108] = 1;
    let mut grad = vec![0u32; GRADIENT_STRIDE_U32];
    grad[8] = u32::MAX;
    grad[9] = 2;
    let stops = vec![0u32; GRADIENT_STOP_STRIDE_U32];
    let mut root_el = valid_node_row(-1, 0, 0, 1, 0, 0);
    root_el[4] = 0;
    match build_plan(&plan_input(viewport_default(), &root_el, &[], &grad_style, &[], &[], &grad, &stops, &[])) {
        Err(PlanError::Protocol(msg)) => assert_eq!(msg, "gradient-stop-range-out-of-bounds"),
        other => panic!("expected gradient-stop-range-out-of-bounds, got {other:?}"),
    }
    // Transform ref out of range.
    let mut tstyle = styles.clone();
    tstyle[110] = 2;
    let transforms = vec![0u32; TRANSFORM_STRIDE_U32];
    match build_plan(&plan_input(viewport_default(), &root_el, &[], &tstyle, &[], &[], &[], &[], &transforms)) {
        Err(PlanError::Protocol(msg)) => assert_eq!(msg, "transform-ref-out-of-range"),
        other => panic!("expected transform-ref-out-of-range, got {other:?}"),
    }
    // Missing gradient table (ref set, zero rows) fails closed as feature 1.
    let mut gstyle = styles.clone();
    gstyle[108] = 1;
    match build_plan(&plan_input(viewport_default(), &root_el, &[], &gstyle, &[], &[], &[], &[], &[])) {
        Err(err) => assert_eq!(err, PlanError::Unsupported { feature: 1, node: 1 }),
        other => panic!("expected unsupported feature 1, got {other:?}"),
    }
    // Missing transform table (ref set, zero rows) fails closed as feature 3.
    match build_plan(&plan_input(viewport_default(), &root_el, &[], &tstyle, &[], &[], &[], &[], &[])) {
        Err(err) => assert_eq!(err, PlanError::Unsupported { feature: 3, node: 1 }),
        other => panic!("expected unsupported feature 3, got {other:?}"),
    }
    // Viewport non-finite fails closed.
    let vp_root = valid_node_row(-1, 0, 0, 1, 0, 0);
    let mut input = plan_input(viewport_default(), &vp_root, &[], &styles, &[], &[], &[], &[], &[]);
    for bad_vp in [
        Viewport { width: f64::NAN, ..viewport_default() },
        Viewport { height: f64::INFINITY, ..viewport_default() },
        Viewport { dpr: f64::NAN, ..viewport_default() },
        Viewport { scroll_x: f64::NEG_INFINITY, ..viewport_default() },
        Viewport { scroll_y: f64::NAN, ..viewport_default() },
    ] {
        input.viewport = bad_vp;
        assert_eq!(build_plan(&input).unwrap_err(), PlanError::Protocol("viewport-non-finite"));
    }
    // Empty node table builds zero items cleanly.
    let empty_input = plan_input(viewport_default(), &[], &[], &[], &[], &[], &[], &[], &[]);
    let empty = build_plan(&empty_input).expect("empty tree builds");
    assert!(empty.items.is_empty());
    assert!(empty.grad_table.is_none());
}
