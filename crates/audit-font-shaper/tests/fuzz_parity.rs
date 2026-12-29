//! M128 deterministic fuzz / property / parity tests for the audit-font-shaper shell.
//!
//! Covers malformed and truncated font bytes, face-index edges, size transitions, staged
//! buffer caps, cache resets, and stock `ttf-parser` parity. Every case is deterministic
//! (fixed seeds and fixture-built fonts). Real system fonts are optional and silently skipped
//! when absent per AGENTS.md; the mandatory fixture portion of each real-font test always runs.

use audit_font_shaper::core_embed::FaceMetrics;
use audit_font_shaper::{
    fixture, is_combining_mark_or_variation_selector, kern_table_kern_units, Engine, GlyphBBoxCode,
    ShaperError, ShapingCode, MAX_INPUT_CAPACITY,
};
use std::panic::{catch_unwind, AssertUnwindSafe};
use ttf_parser::{Face, GlyphId};

const SAMPLE_CPS: [u32; 15] = [
    0, 32, 65, 86, 0x0301, 0x4E00, 0x4E01, 0x4E2D, 0xD800, 0xDFFF, 0xFE0F, 0xFFFF, 0x1F600,
    0x11_0000, u32::MAX,
];

fn code_points_bytes(cps: &[u32]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(cps.len() * 4);
    for cp in cps {
        bytes.extend_from_slice(&cp.to_le_bytes());
    }
    bytes
}

fn stage_bytes(engine: &mut Engine, bytes: &[u8]) {
    let ptr = engine.ensure_input_capacity(bytes.len() as u32);
    assert!(!ptr.is_null(), "input pointer must be non-null");
    if !bytes.is_empty() {
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
        }
    }
    assert_eq!(engine.input_len(), bytes.len() as u32);
}

fn assert_error_in_range(err: ShaperError) {
    let code = err.code();
    assert!(
        (1..=9).contains(&code),
        "error code {code} outside the documented ABI range: {err:?}"
    );
}

fn assert_queries_safe(m: &FaceMetrics, context: &str) {
    assert!(m.units_per_em() > 0, "{context}: units_per_em must be > 0");
    for (label, value) in [
        ("ascender", m.ascender_px()),
        ("descender", m.descender_px()),
        ("line_height", m.line_height_px()),
    ] {
        assert!(value.is_finite(), "{context}: {label} not finite ({value})");
    }
    for &cp in &SAMPLE_CPS {
        let adv = m.advance_of(cp);
        assert!(
            adv.is_finite() && adv >= 0.0,
            "{context}: advance U+{cp:X} = {adv}"
        );
        for other in [65u32, 86, 0x4E00, 0xD800, u32::MAX] {
            assert!(
                m.kern_of(cp, other).is_finite(),
                "{context}: kern ({cp:#X},{other:#X}) not finite"
            );
            assert!(
                m.kern_of(other, cp).is_finite(),
                "{context}: kern ({other:#X},{cp:#X}) not finite"
            );
        }
        match m.glyph_bbox(cp) {
            Ok(rect) => assert!(
                rect.iter().all(|v| v.is_finite()),
                "{context}: bbox U+{cp:X} non-finite"
            ),
            Err(code) => assert!(
                matches!(code, GlyphBBoxCode::NoGlyph | GlyphBBoxCode::NoOutline),
                "{context}: bbox U+{cp:X} unexpected code {code:?}"
            ),
        }
        let shaping = m.check_supported_shaping(&[cp, 65, 86]);
        assert!(
            matches!(
                shaping,
                ShapingCode::Ok
                    | ShapingCode::UnsupportedLigature
                    | ShapingCode::UnsupportedContextual
            ),
            "{context}: shaping U+{cp:X} unexpected code {shaping:?}"
        );
    }
    let mut out = vec![f32::NAN; 3];
    let n = m.fill_advances(&[65, 0x4E00, 0xD800], &mut out);
    assert_eq!(n, 3, "{context}: fill_advances count");
    assert!(
        out.iter().all(|v| v.is_finite() && *v >= 0.0),
        "{context}: fill_advances values"
    );
}

struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed | 1)
    }

    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    fn next_u32(&mut self) -> u32 {
        (self.next_u64() >> 32) as u32
    }

    fn below(&mut self, n: u32) -> u32 {
        if n == 0 {
            0
        } else {
            self.next_u32() % n
        }
    }

    fn bool(&mut self) -> bool {
        self.next_u64() & 1 == 1
    }

    fn byte(&mut self) -> u8 {
        (self.next_u64() >> 40) as u8
    }
}

fn special_or_random_cp(rng: &mut Rng) -> u32 {
    let specials = [
        0u32, 32, 65, 86, 0x0301, 0xFE0F, 0x4E00, 0x4E01, 0x4E2D, 0xD800, 0xDFFF, 0xFFFF, 0x1F600,
        0x10FFFF, 0x110000, u32::MAX,
    ];
    if rng.bool() {
        specials[rng.below(specials.len() as u32) as usize]
    } else {
        rng.next_u32()
    }
}

/// Random byte soup (with occasional valid SFNT/TTC magics) must never panic; failures stay
/// typed (1..=9), successes answer every query safely, and the Engine shell agrees with
/// `FaceMetrics::parse` on the same bytes/index.
#[test]
fn deterministic_byte_soup_never_panics_and_error_codes_are_typed() {
    let mut rng = Rng::new(0x5EED_1280);
    let special_lengths = [0usize, 1, 2, 3, 4, 8, 11, 12, 13, 16, 28, 64, 128, 255, 512];
    let magics: [&[u8; 4]; 4] = [b"\x00\x01\x00\x00", b"true", b"OTTO", b"ttcf"];
    let mut checked = 0usize;
    for case in 0..400usize {
        let len = if case < special_lengths.len() {
            special_lengths[case]
        } else {
            rng.below(512) as usize
        };
        let mut bytes = vec![0u8; len];
        for b in bytes.iter_mut() {
            *b = rng.byte();
        }
        // Plant a valid SFNT/TTC magic on a subset so random payloads reach deeper parsers.
        if case % 5 == 0 && len >= 4 {
            bytes[..4].copy_from_slice(magics[case % magics.len()]);
        }
        let face_index = [0u32, 1, 2, u32::MAX][case % 4];

        let res = catch_unwind(AssertUnwindSafe(|| {
            FaceMetrics::parse(&bytes, face_index, 16.0)
        }));
        assert!(res.is_ok(), "case {case} len {len} idx {face_index}: parse panicked");
        let parsed = res.unwrap();
        match &parsed {
            Ok(m) => assert_queries_safe(m, &format!("soup case {case} len {len}")),
            Err(err) => assert_error_in_range(*err),
        }

        // Engine shell parity on the same bytes/index (fail-closed post-state on error).
        let mut engine = Engine::new();
        stage_bytes(&mut engine, &bytes);
        let engine_code = catch_unwind(AssertUnwindSafe(|| engine.parse_face(face_index, 16.0)))
            .unwrap_or_else(|_| panic!("soup case {case}: Engine::parse_face panicked"));
        match &parsed {
            Ok(_) => assert_eq!(engine_code, 0, "soup case {case}"),
            Err(err) => assert_eq!(engine_code, err.code(), "soup case {case}"),
        }
        if parsed.is_err() {
            assert!(!engine.has_metrics(), "soup case {case}");
            assert_eq!(engine.fill_advances(1), 0, "soup case {case}");
            assert_eq!(
                engine.glyph_bbox(65),
                GlyphBBoxCode::NoFace.code(),
                "soup case {case}"
            );
            assert_eq!(
                engine.check_shaping(1),
                ShapingCode::InvalidInput.code(),
                "soup case {case}"
            );
        }
        checked += 1;
    }
    assert_eq!(checked, 400);
}

/// Mutations (truncate / overwrite / bit-flip / hostile pattern windows) of every fixture
/// kind must never panic, keep parse errors typed, and leave every successful parse answering
/// queries safely; every fifth mutation also checks Engine shell equality with fresh metrics.
#[test]
fn mutated_fixture_fonts_fuzz_never_panic_and_stay_fail_closed() {
    let bases: [(&str, Vec<u8>); 7] = [
        ("minimal", fixture::build_minimal_ttf()),
        ("gsub", fixture::build_minimal_ttf_with_gsub()),
        ("outlines", fixture::build_minimal_ttf_with_outlines()),
        ("gpos", fixture::build_minimal_ttf_with_options(1000, true, true)),
        ("cmap12+14", fixture::build_minimal_ttf_with_cmap_format12_and_format14()),
        ("ttc", fixture::build_minimal_ttc()),
        ("ttc-fmt14", fixture::build_minimal_ttc_with_format14()),
    ];
    let mut rng = Rng::new(0xC0FF_EE12_8000_0001);
    let mut cases = 0usize;
    for (name, base) in &bases {
        assert!(base.len() > 32, "{name} fixture unexpectedly tiny");
        for case in 0..50usize {
            let mut bytes = base.clone();
            let op = case % 5;
            match op {
                0 => {
                    let keep = rng.below(bytes.len() as u32 + 1) as usize;
                    bytes.truncate(keep);
                }
                1 => {
                    let i = rng.below(bytes.len() as u32) as usize;
                    bytes[i] = rng.byte();
                }
                2 => {
                    let flips = 1 + rng.below(4) as usize;
                    for _ in 0..flips {
                        let i = rng.below(bytes.len() as u32) as usize;
                        bytes[i] ^= 1u8 << rng.below(8);
                    }
                }
                3 => {
                    let i = rng.below(bytes.len() as u32) as usize;
                    bytes[i] = if rng.bool() { 0x00 } else { 0xFF };
                }
                _ => {
                    let i = rng.below(bytes.len() as u32) as usize;
                    let n = (1 + rng.below(8) as usize).min(bytes.len() - i);
                    for b in &mut bytes[i..i + n] {
                        *b = match rng.below(4) {
                            0 => 0x00,
                            1 => 0xFF,
                            2 => 0x80,
                            _ => 0x7F,
                        };
                    }
                }
            }
            let face_index = [0u32, 1, 2, u32::MAX][case % 4];
            let res = catch_unwind(AssertUnwindSafe(|| {
                FaceMetrics::parse(&bytes, face_index, 16.0)
            }));
            assert!(
                res.is_ok(),
                "{name} case {case} op {op} idx {face_index}: parse panicked"
            );
            match res.unwrap() {
                Ok(m) => assert_queries_safe(&m, &format!("{name} case {case} op {op}")),
                Err(err) => assert_error_in_range(err),
            }

            if case % 5 == 0 {
                let mut engine = Engine::new();
                stage_bytes(&mut engine, &bytes);
                let engine_code =
                    catch_unwind(AssertUnwindSafe(|| engine.parse_face(face_index, 16.0)))
                        .unwrap_or_else(|_| panic!("{name} case {case}: Engine parse panicked"));
                let fresh = FaceMetrics::parse(&bytes, face_index, 16.0);
                match &fresh {
                    Ok(_) => assert_eq!(engine_code, 0, "{name} case {case}"),
                    Err(err) => {
                        assert_eq!(engine_code, err.code(), "{name} case {case}");
                        assert!(!engine.has_metrics(), "{name} case {case}");
                    }
                }
                if let Ok(fresh_m) = fresh {
                    assert_eq!(engine.units_per_em(), fresh_m.units_per_em());
                    for &cp in &SAMPLE_CPS {
                        assert_eq!(
                            engine.advance_of(cp).to_bits(),
                            fresh_m.advance_of(cp).to_bits(),
                            "{name} case {case} advance U+{cp:X}"
                        );
                        assert_eq!(
                            engine.kern_of(cp, 86).to_bits(),
                            fresh_m.kern_of(cp, 86).to_bits(),
                            "{name} case {case} kern U+{cp:X}"
                        );
                        let code = engine.glyph_bbox(cp);
                        match fresh_m.glyph_bbox(cp) {
                            Ok(rect) => {
                                assert_eq!(code, 0, "{name} case {case} bbox U+{cp:X}");
                                let base = engine.output_ptr();
                                let out = unsafe {
                                    [*base, *base.add(1), *base.add(2), *base.add(3)]
                                };
                                assert_eq!(
                                    out.map(f32::to_bits),
                                    rect.map(f32::to_bits),
                                    "{name} case {case} bbox output U+{cp:X}"
                                );
                            }
                            Err(e) => {
                                assert_eq!(code, e.code(), "{name} case {case} bbox U+{cp:X}")
                            }
                        }
                    }
                }
            }
            cases += 1;
        }
    }
    assert_eq!(cases, 350);
}

/// Every truncation length of every fixture must produce the same accept/reject outcome and
/// exact error code as stock `ttf-parser` (our only allowed divergence is rejecting where the
/// documented strict checks fire: MalformedFont screening / UnsupportedCmapFormat / zero upem).
#[test]
fn truncation_outcomes_match_stock_ttf_parser() {
    let bases: [(&str, Vec<u8>, u32); 6] = [
        ("minimal", fixture::build_minimal_ttf(), 1),
        ("gsub", fixture::build_minimal_ttf_with_gsub(), 1),
        ("outlines", fixture::build_minimal_ttf_with_outlines(), 1),
        ("gpos", fixture::build_minimal_ttf_with_options(1000, true, true), 1),
        ("cmap12+14", fixture::build_minimal_ttf_with_cmap_format12_and_format14(), 1),
        ("ttc", fixture::build_minimal_ttc(), 2),
    ];
    let mut compared = 0usize;
    for (name, bytes, faces) in &bases {
        for len in 0..=bytes.len() {
            let slice = &bytes[..len];
            for idx in 0..=*faces {
                let stock = Face::parse(slice, idx);
                let ours = FaceMetrics::parse(slice, idx, 16.0);
                match (&stock, &ours) {
                    (Err(stock_err), Err(our_err)) => {
                        assert_eq!(
                            *our_err,
                            ShaperError::from(*stock_err),
                            "{name} truncation len {len} idx {idx}"
                        );
                    }
                    (Err(stock_err), Ok(_)) => panic!(
                        "{name} truncation len {len} idx {idx}: stock rejected ({stock_err:?}) but shaper parsed"
                    ),
                    (Ok(_), Ok(m)) => {
                        assert_queries_safe(m, &format!("{name} len {len} idx {idx}"))
                    }
                    (Ok(_), Err(our_err)) => {
                        assert!(
                            matches!(
                                our_err,
                                ShaperError::UnsupportedCmapFormat
                                    | ShaperError::ZeroUnitsPerEm
                                    | ShaperError::MalformedFont
                            ),
                            "{name} truncation len {len} idx {idx}: unexpected strict error {our_err:?}"
                        );
                    }
                }
                compared += 1;
            }
        }
    }
    assert!(compared > 3000, "only compared {compared} truncation cases");
}

fn rename_table_tag(ttf: &[u8], tag: &[u8; 4], replacement: &[u8; 4]) -> Vec<u8> {
    let mut out = ttf.to_vec();
    let n = u16::from_be_bytes([out[4], out[5]]) as usize;
    let mut found = false;
    for i in 0..n {
        let rec = 12 + i * 16;
        if &out[rec..rec + 4] == tag {
            out[rec..rec + 4].copy_from_slice(replacement);
            found = true;
        }
    }
    assert!(
        found,
        "fixture must contain table {}",
        String::from_utf8_lossy(tag)
    );
    out
}

/// Targeted malformed inputs with exact error codes on both `FaceMetrics::parse` and the
/// `Engine` shell, plus fail-closed post-state after every failure.
#[test]
fn malformed_font_error_codes_are_stable_and_fail_closed() {
    let minimal = fixture::build_minimal_ttf();
    let ttc = fixture::build_minimal_ttc();
    let mut cases: Vec<(&str, Vec<u8>, u32, ShaperError)> = Vec::new();
    cases.push(("empty", Vec::new(), 0, ShaperError::UnknownMagic));
    cases.push(("one-byte", vec![0u8], 0, ShaperError::UnknownMagic));
    cases.push(("three-bytes", vec![0, 1, 0], 0, ShaperError::UnknownMagic));
    cases.push(("bad-magic", b"BAD!".to_vec(), 0, ShaperError::UnknownMagic));
    cases.push(("all-ff", vec![0xFF; 8], 0, ShaperError::UnknownMagic));
    cases.push(("trunc-5", minimal[..5].to_vec(), 0, ShaperError::MalformedFont));
    cases.push(("trunc-12", minimal[..12].to_vec(), 0, ShaperError::MalformedFont));
    cases.push(("trunc-30", minimal[..30].to_vec(), 0, ShaperError::MalformedFont));
    cases.push(("ttf-idx-1", minimal.clone(), 1, ShaperError::FaceIndexOutOfBounds));
    cases.push(("ttf-idx-max", minimal.clone(), u32::MAX, ShaperError::FaceIndexOutOfBounds));
    cases.push(("ttc-idx-2", ttc.clone(), 2, ShaperError::FaceIndexOutOfBounds));
    cases.push(("ttc-idx-max", ttc.clone(), u32::MAX, ShaperError::FaceIndexOutOfBounds));
    let mut ttc_bad_count = ttc.clone();
    ttc_bad_count[8..12].copy_from_slice(&1000u32.to_be_bytes());
    cases.push(("ttc-numfonts-1000", ttc_bad_count, 0, ShaperError::MalformedFont));
    cases.push((
        "no-head",
        rename_table_tag(&minimal, b"head", b"xxxx"),
        0,
        ShaperError::NoHeadTable,
    ));
    cases.push((
        "no-hhea",
        rename_table_tag(&minimal, b"hhea", b"xxxx"),
        0,
        ShaperError::NoHheaTable,
    ));
    cases.push((
        "no-maxp",
        rename_table_tag(&minimal, b"maxp", b"xxxx"),
        0,
        ShaperError::NoMaxpTable,
    ));
    // ttf-parser 0.25.1 rejects `unitsPerEm` outside 16..=16384 in head::Table::parse (None ->
    // NoHeadTable), so our ZeroUnitsPerEm (code 8) guard sits behind that check; the shell
    // must report the same NoHeadTable as stock for 0 / 15 / 16385.
    cases.push((
        "upem-0",
        fixture::build_minimal_ttf_with_options(0, false, false),
        0,
        ShaperError::NoHeadTable,
    ));
    cases.push((
        "upem-15",
        fixture::build_minimal_ttf_with_options(15, false, false),
        0,
        ShaperError::NoHeadTable,
    ));
    cases.push((
        "upem-16385",
        fixture::build_minimal_ttf_with_options(16385, false, false),
        0,
        ShaperError::NoHeadTable,
    ));
    cases.push((
        "cmap-fmt-0",
        fixture::build_minimal_ttf_with_cmap_format(0),
        0,
        ShaperError::UnsupportedCmapFormat,
    ));
    cases.push((
        "cmap-fmt-6",
        fixture::build_minimal_ttf_with_cmap_format(6),
        0,
        ShaperError::UnsupportedCmapFormat,
    ));
    cases.push((
        "cmap-fmt14-only",
        fixture::build_minimal_ttf_with_cmap_format14_only(),
        0,
        ShaperError::UnsupportedCmapFormat,
    ));

    for (label, bytes, idx, expected) in &cases {
        assert_error_in_range(*expected);
        let res = FaceMetrics::parse(bytes, *idx, 16.0);
        assert_eq!(res.err(), Some(*expected), "{label}: FaceMetrics error");
        let mut engine = Engine::new();
        if !bytes.is_empty() {
            stage_bytes(&mut engine, bytes);
        } else {
            engine.ensure_input_capacity(0);
        }
        assert_eq!(
            engine.parse_face(*idx, 16.0),
            expected.code(),
            "{label}: Engine error code"
        );
        assert!(!engine.has_metrics(), "{label}: failure must clear metrics");
        assert_eq!(engine.fill_advances(1), 0, "{label}");
        assert_eq!(
            engine.glyph_bbox(65),
            GlyphBBoxCode::NoFace.code(),
            "{label}"
        );
        assert_eq!(
            engine.check_shaping(1),
            ShapingCode::InvalidInput.code(),
            "{label}"
        );
    }

    // Invalid finite/non-finite sizes fail closed and clear resident metrics.
    for bad in [
        f32::NAN,
        f32::INFINITY,
        f32::NEG_INFINITY,
        -1.0,
        -1e-30,
        -f32::MIN_POSITIVE,
    ] {
        assert_eq!(
            FaceMetrics::parse(&minimal, 0, bad).err(),
            Some(ShaperError::InvalidFontSize),
            "size {bad:?}"
        );
        let mut engine = Engine::new();
        stage_bytes(&mut engine, &minimal);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(
            engine.parse_face(0, bad),
            ShaperError::InvalidFontSize.code(),
            "size {bad:?}"
        );
        assert!(!engine.has_metrics(), "size {bad:?}");
    }

    // -0.0 is a valid zero size (IEEE) and yields zero scaled metrics.
    let zero = FaceMetrics::parse(&minimal, 0, -0.0).unwrap();
    assert_eq!(zero.advance_of(65), 0.0);
    assert_eq!(zero.ascender_px(), 0.0);
    assert_eq!(zero.line_height_px(), 0.0);

    // Out-of-range unitsPerEm is rejected by both implementations with the same NoHeadTable;
    // stock ttf-parser accepts format 0/6 cmaps while this shaper rejects them with the
    // dedicated UnsupportedCmapFormat code (documented strictness divergence, fail-closed).
    assert_eq!(
        Face::parse(&fixture::build_minimal_ttf_with_options(0, false, false), 0)
            .err()
            .map(ShaperError::from),
        Some(ShaperError::NoHeadTable)
    );
    assert_eq!(
        FaceMetrics::parse(&fixture::build_minimal_ttf_with_options(0, false, false), 0, 16.0).err(),
        Some(ShaperError::NoHeadTable)
    );
    assert!(Face::parse(&fixture::build_minimal_ttf_with_cmap_format(0), 0).is_ok());
    assert!(Face::parse(&fixture::build_minimal_ttf_with_cmap_format(6), 0).is_ok());
    assert_eq!(
        FaceMetrics::parse(&fixture::build_minimal_ttf_with_cmap_format(0), 0, 16.0).err(),
        Some(ShaperError::UnsupportedCmapFormat)
    );
    assert_eq!(
        FaceMetrics::parse(&fixture::build_minimal_ttf_with_cmap_format(6), 0, 16.0).err(),
        Some(ShaperError::UnsupportedCmapFormat)
    );
    // ZeroUnitsPerEm (code 8) is a reserved defensive code behind ttf-parser's range check.
    assert_eq!(ShaperError::ZeroUnitsPerEm.code(), 8);
}

fn staged_is_known_gsub(bytes: &[u8], fonts: &[(&str, Vec<u8>, bool)]) -> bool {
    fonts
        .iter()
        .any(|(_, font, has_gsub)| *has_gsub && font.as_slice() == bytes)
}

#[derive(Clone)]
struct Resident {
    bytes: Vec<u8>,
    face_index: u32,
    size_bits: u32,
    has_gsub: bool,
}

/// Deterministic state-machine fuzz over the Engine shell: random staging, parse_face,
/// size/face transitions, fill_advances/check_shaping counts (including under-sized staged
/// buffers), glyph bbox output-buffer reads, oversized capacity requests, and hostile counts.
/// Every observable result is checked against a fresh `FaceMetrics` oracle of the resident
/// source bytes.
#[test]
fn engine_shell_state_machine_fuzz_matches_fresh_oracle() {
    let fonts: Vec<(&str, Vec<u8>, bool)> = vec![
        ("minimal", fixture::build_minimal_ttf(), false),
        ("gsub", fixture::build_minimal_ttf_with_gsub(), true),
        ("outlines", fixture::build_minimal_ttf_with_outlines(), false),
        ("gpos", fixture::build_minimal_ttf_with_options(1000, true, true), false),
        ("ttc", fixture::build_minimal_ttc(), false),
    ];
    let sizes: [f32; 8] = [16.0, 32.0, 0.0, -0.0, 0.5, 12.5, 100.0, 7.25];
    let bad_sizes: [f32; 4] = [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, -1.0];
    let mut rng = Rng::new(0x128F_00D0_1234_5678);
    let mut engine = Engine::new();
    let mut staged: Vec<u8> = Vec::new();
    let mut resident: Option<Resident> = None;
    let mut ops_done = 0usize;

    for step in 0..900usize {
        match rng.below(9) {
            0 => {
                let len = rng.below(64) as usize;
                let mut bytes = vec![0u8; len];
                for b in bytes.iter_mut() {
                    *b = rng.byte();
                }
                stage_bytes(&mut engine, &bytes);
                staged = bytes;
            }
            1 => {
                let (_, bytes, _) = &fonts[rng.below(fonts.len() as u32) as usize];
                stage_bytes(&mut engine, bytes);
                staged = bytes.clone();
            }
            2 | 3 => {
                let idx = [0u32, 1, 2, u32::MAX][rng.below(4) as usize];
                let (size, valid_size) = if rng.bool() {
                    (sizes[rng.below(sizes.len() as u32) as usize], true)
                } else {
                    (bad_sizes[rng.below(bad_sizes.len() as u32) as usize], false)
                };
                let expected = if !valid_size {
                    Err(ShaperError::InvalidFontSize)
                } else if staged.is_empty() {
                    Err(ShaperError::UnknownMagic)
                } else {
                    FaceMetrics::parse(&staged, idx, size).map(|_| ())
                };
                let expected_code = match expected {
                    Ok(()) => 0,
                    Err(err) => err.code(),
                };
                let got = engine.parse_face(idx, size);
                assert_eq!(
                    got, expected_code,
                    "step {step}: parse_face idx={idx} size={size:?}"
                );
                if got == 0 {
                    resident = Some(Resident {
                        bytes: staged.clone(),
                        face_index: idx,
                        size_bits: size.to_bits(),
                        has_gsub: staged_is_known_gsub(&staged, &fonts),
                    });
                } else {
                    resident = None;
                    assert!(!engine.has_metrics(), "step {step}");
                }
            }
            4 => {
                let cp = special_or_random_cp(&mut rng);
                match &resident {
                    None => {
                        assert!(!engine.has_metrics(), "step {step}");
                        assert_eq!(
                            engine.glyph_bbox(cp),
                            GlyphBBoxCode::NoFace.code(),
                            "step {step}"
                        );
                        assert_eq!(engine.fill_advances(1), 0, "step {step}");
                        assert_eq!(
                            engine.check_shaping(1),
                            ShapingCode::InvalidInput.code(),
                            "step {step}"
                        );
                    }
                    Some(res) => {
                        let size = f32::from_bits(res.size_bits);
                        let fresh = FaceMetrics::parse(&res.bytes, res.face_index, size).unwrap();
                        assert_eq!(engine.units_per_em(), fresh.units_per_em(), "step {step}");
                        assert_eq!(
                            engine.advance_of(cp).to_bits(),
                            fresh.advance_of(cp).to_bits(),
                            "step {step} advance U+{cp:X}"
                        );
                        assert_eq!(
                            engine.kern_of(cp, 86).to_bits(),
                            fresh.kern_of(cp, 86).to_bits(),
                            "step {step} kern U+{cp:X}"
                        );
                        let bbox_code = engine.glyph_bbox(cp);
                        match fresh.glyph_bbox(cp) {
                            Ok(rect) => {
                                assert_eq!(bbox_code, 0, "step {step} bbox U+{cp:X}");
                                let base = engine.output_ptr();
                                let out = unsafe {
                                    [*base, *base.add(1), *base.add(2), *base.add(3)]
                                };
                                assert_eq!(
                                    out.map(f32::to_bits),
                                    rect.map(f32::to_bits),
                                    "step {step} bbox output U+{cp:X}"
                                );
                            }
                            Err(code) => {
                                assert_eq!(bbox_code, code.code(), "step {step} bbox U+{cp:X}")
                            }
                        }
                    }
                }
            }
            5 => {
                let count = rng.below(6) as usize;
                let mut cps = Vec::with_capacity(count + 2);
                for _ in 0..count + 2 {
                    cps.push(special_or_random_cp(&mut rng));
                }
                let stage_count = count + rng.below(3) as usize;
                let bytes = code_points_bytes(&cps[..stage_count]);
                stage_bytes(&mut engine, &bytes);
                staged = bytes;
                let got = engine.fill_advances(count as u32);
                match &resident {
                    None => assert_eq!(got, 0, "step {step}"),
                    Some(res) => {
                        let available = staged.len() / 4;
                        if count > available {
                            assert_eq!(
                                got, 0,
                                "step {step}: under-sized buffer must write 0 advances"
                            );
                        } else {
                            assert_eq!(got, count as u32, "step {step}");
                            let size = f32::from_bits(res.size_bits);
                            let fresh = FaceMetrics::parse(&res.bytes, res.face_index, size).unwrap();
                            let mut expected = Vec::new();
                            assert_eq!(
                                fresh.fill_advances(&cps[..count], &mut expected),
                                count as u32
                            );
                            let base = engine.output_ptr();
                            let out = unsafe { std::slice::from_raw_parts(base, count) };
                            for i in 0..count {
                                assert_eq!(
                                    out[i].to_bits(),
                                    expected[i].to_bits(),
                                    "step {step} fill {i}"
                                );
                            }
                        }
                    }
                }
            }
            6 => {
                let count = rng.below(6) as usize;
                let mut cps = Vec::with_capacity(count + 2);
                for _ in 0..count + 2 {
                    cps.push(special_or_random_cp(&mut rng));
                }
                let stage_count = count + rng.below(3) as usize;
                let bytes = code_points_bytes(&cps[..stage_count]);
                stage_bytes(&mut engine, &bytes);
                staged = bytes;
                let got = engine.check_shaping(count as u32);
                match &resident {
                    None => assert_eq!(
                        got,
                        ShapingCode::InvalidInput.code(),
                        "step {step}: no face must fail closed"
                    ),
                    Some(res) => {
                        if !res.has_gsub {
                            assert_eq!(
                                got,
                                ShapingCode::Ok.code(),
                                "step {step}: no GSUB rules -> Ok"
                            );
                        } else if count * 4 > staged.len() {
                            assert_eq!(
                                got,
                                ShapingCode::InvalidInput.code(),
                                "step {step}: under-sized buffer must fail closed"
                            );
                        } else {
                            let size = f32::from_bits(res.size_bits);
                            let fresh = FaceMetrics::parse(&res.bytes, res.face_index, size).unwrap();
                            assert_eq!(
                                got,
                                fresh.check_supported_shaping(&cps[..count]).code(),
                                "step {step}"
                            );
                        }
                    }
                }
            }
            7 => {
                let request = [MAX_INPUT_CAPACITY + 1, u32::MAX][rng.below(2) as usize];
                let before = engine.input_len();
                let before_capacity = engine.input_capacity();
                let before_ptr = engine.input_ptr();
                let ptr = engine.ensure_input_capacity(request);
                assert!(ptr.is_null(), "step {step}");
                assert_eq!(
                    engine.input_len(),
                    before,
                    "step {step}: oversized capacity request must be refused"
                );
                assert_eq!(
                    engine.input_capacity(),
                    before_capacity,
                    "step {step}: oversized capacity request must not change capacity"
                );
                assert_eq!(engine.input_ptr(), before_ptr, "step {step}");
            }
            _ => {
                let count = [u32::MAX, u32::MAX / 4, 1_000_000, 9999][rng.below(4) as usize];
                let got = engine.fill_advances(count);
                if resident.is_none() || count as usize > staged.len() / 4 {
                    assert_eq!(got, 0, "step {step}");
                }
                let shape = engine.check_shaping(count);
                match &resident {
                    None => assert_eq!(
                        shape,
                        ShapingCode::InvalidInput.code(),
                        "step {step}: no face must fail closed"
                    ),
                    Some(res) if res.has_gsub && count as usize > staged.len() / 4 => {
                        assert_eq!(
                            shape,
                            ShapingCode::InvalidInput.code(),
                            "step {step}: hostile count must fail closed"
                        );
                    }
                    Some(_) => {}
                }
            }
        }
        ops_done += 1;
    }
    assert_eq!(ops_done, 900);
}

/// Returns true when the font face exists and passed parity checks; missing or unparseable
/// candidates are skipped (never failed) per AGENTS.md.
fn check_real_font_parity(path: &str, face_index: u32) -> bool {
    let Ok(bytes) = std::fs::read(path) else {
        return false;
    };
    let Ok(stock) = Face::parse(&bytes, face_index) else {
        return false;
    };
    let m = match FaceMetrics::parse(&bytes, face_index, 18.0) {
        Ok(m) => m,
        Err(err) => panic!("{path}#{face_index}: stock parsed but shaper rejected with {err:?}"),
    };
    let size = 18.0f32;
    let upem = f32::from(stock.units_per_em());
    assert_eq!(
        m.units_per_em(),
        u32::from(stock.units_per_em()),
        "{path}#{face_index} units_per_em"
    );
    let hhea = stock.tables().hhea;
    let ascender = size * f32::from(hhea.ascender) / upem;
    let descender = size * f32::from(hhea.descender) / upem;
    let line_units =
        i32::from(hhea.ascender) - i32::from(hhea.descender) + i32::from(hhea.line_gap);
    let line_height = size * (line_units as f32) / upem;
    assert_eq!(
        m.ascender_px().to_bits(),
        ascender.to_bits(),
        "{path}#{face_index} ascender"
    );
    assert_eq!(
        m.descender_px().to_bits(),
        descender.to_bits(),
        "{path}#{face_index} descender"
    );
    assert_eq!(
        m.line_height_px().to_bits(),
        line_height.to_bits(),
        "{path}#{face_index} line_height"
    );

    let mut sample: Vec<u32> = (32u32..0x300).collect();
    sample.extend(0x3000u32..0x3020);
    sample.extend(0x4E00u32..0x4E20);
    sample.extend([
        0x0301u32, 0xFE0F, 0x1F600, 0xD800, 0x10FFFF, 0xFFFF, 0x110000, u32::MAX,
    ]);
    for &cp in &sample {
        let ours = m.advance_of(cp);
        assert!(ours.is_finite() && ours >= 0.0, "{path}#{face_index} advance U+{cp:X}");
        let expected = match char::from_u32(cp) {
            Some(ch) => {
                let glyph = stock.glyph_index(ch).unwrap_or(GlyphId(0));
                size * f32::from(stock.glyph_hor_advance(glyph).unwrap_or(0)) / upem
            }
            None => size * f32::from(stock.glyph_hor_advance(GlyphId(0)).unwrap_or(0)) / upem,
        };
        if is_combining_mark_or_variation_selector(cp) {
            assert_eq!(ours, 0.0, "{path}#{face_index} combining U+{cp:X}");
        } else {
            assert_eq!(
                ours.to_bits(),
                expected.to_bits(),
                "{path}#{face_index} advance U+{cp:X}: ours={ours} stock={expected}"
            );
        }

        let expected_bbox = match char::from_u32(cp) {
            Some(ch) => match stock.glyph_index(ch) {
                Some(g) if g.0 != 0 => match stock.glyph_bounding_box(g) {
                    Some(rect) => Ok([
                        f32::from(rect.x_min),
                        f32::from(rect.y_min),
                        f32::from(rect.x_max),
                        f32::from(rect.y_max),
                    ]),
                    None => Err(GlyphBBoxCode::NoOutline),
                },
                _ => Err(GlyphBBoxCode::NoGlyph),
            },
            None => Err(GlyphBBoxCode::NoGlyph),
        };
        assert_eq!(
            m.glyph_bbox(cp),
            expected_bbox,
            "{path}#{face_index} bbox U+{cp:X}"
        );
    }

    let has_gpos = stock.tables().gpos.is_some();
    let pairs: [(u32, u32); 14] = [
        (65, 86),
        (86, 65),
        (84, 65),
        (65, 84),
        (70, 65),
        (80, 65),
        (0x54, 0x6F),
        (0x41, 0x56),
        (0x56, 0x41),
        (0x4E00, 0x4E01),
        (0x30, 0x2E),
        (0x76, 0x61),
        (0x41, 0x41),
        (0x54, 0x2E),
    ];
    for &(left, right) in &pairs {
        let ours = m.kern_of(left, right);
        assert!(ours.is_finite(), "{path}#{face_index} kern ({left},{right})");
        if !has_gpos {
            let expected = if is_combining_mark_or_variation_selector(left)
                || is_combining_mark_or_variation_selector(right)
            {
                0.0
            } else {
                match (char::from_u32(left), char::from_u32(right)) {
                    (Some(l), Some(r)) => {
                        let gl = stock.glyph_index(l).unwrap_or(GlyphId(0));
                        let gr = stock.glyph_index(r).unwrap_or(GlyphId(0));
                        size * (kern_table_kern_units(&stock, gl, gr) as f32) / upem
                    }
                    _ => 0.0,
                }
            };
            assert_eq!(
                ours.to_bits(),
                expected.to_bits(),
                "{path}#{face_index} kern ({left},{right}): ours={ours} stock={expected}"
            );
        }
    }
    true
}

/// Real system font parity against stock `ttf-parser` (metrics, advances, glyph bboxes and
/// kern table when GPOS is absent). Candidate fonts are optional: absent paths are skipped
/// silently while a mandatory fixture parity section always runs.
#[test]
fn real_system_fonts_match_stock_and_skip_absent_fonts() {
    // Mandatory fixture parity: outlined fixture bbox and advance must equal stock ttf-parser.
    let outline_font = fixture::build_minimal_ttf_with_outlines();
    let stock = Face::parse(&outline_font, 0).unwrap();
    let m = FaceMetrics::parse(&outline_font, 0, 18.0).unwrap();
    for (cp, ch) in [(65u32, 'A'), (86, 'V'), (0x4E00, '\u{4E00}')] {
        let g = stock.glyph_index(ch).unwrap();
        let rect = stock.glyph_bounding_box(g).unwrap();
        assert_eq!(
            m.glyph_bbox(cp),
            Ok([
                f32::from(rect.x_min),
                f32::from(rect.y_min),
                f32::from(rect.x_max),
                f32::from(rect.y_max)
            ]),
            "fixture bbox U+{cp:X}"
        );
        let expected = 18.0 * f32::from(stock.glyph_hor_advance(g).unwrap()) / 1000.0;
        assert_eq!(m.advance_of(cp).to_bits(), expected.to_bits(), "fixture advance U+{cp:X}");
    }
    // A missing font path is skipped, never failed (AGENTS.md real-font skip convention).
    assert!(!check_real_font_parity("/definitely/not/a/real/font/path.ttf", 0));
    assert!(!check_real_font_parity("Z:/definitely/not/a/real/font/path.ttf", 0));

    let candidates: &[(&str, u32)] = &[
        ("C:/Windows/Fonts/arial.ttf", 0),
        ("C:/Windows/Fonts/arialbd.ttf", 0),
        ("C:/Windows/Fonts/calibri.ttf", 0),
        ("C:/Windows/Fonts/consola.ttf", 0),
        ("C:/Windows/Fonts/tahoma.ttf", 0),
        ("C:/Windows/Fonts/segoeui.ttf", 0),
        ("C:/Windows/Fonts/times.ttf", 0),
        ("C:/Windows/Fonts/verdana.ttf", 0),
        ("C:/Windows/Fonts/georgia.ttf", 0),
        ("C:/Windows/Fonts/cour.ttf", 0),
        ("C:/Windows/Fonts/msyh.ttc", 0),
        ("C:/Windows/Fonts/msyh.ttc", 1),
        ("C:/Windows/Fonts/simsun.ttc", 0),
        ("C:/Windows/Fonts/msgothic.ttc", 0),
        ("C:/Windows/Fonts/cambria.ttc", 0),
        ("C:/Windows/Fonts/YuGothM.ttc", 0),
        ("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 0),
        ("/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf", 0),
        ("/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf", 0),
        ("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", 0),
        ("/System/Library/Fonts/Helvetica.ttc", 0),
        ("/System/Library/Fonts/Supplemental/Arial.ttf", 0),
    ];
    let mut checked = 0usize;
    for &(path, idx) in candidates {
        if check_real_font_parity(path, idx) {
            checked += 1;
        }
    }
    eprintln!("M128 real-font parity: checked {checked} present system font faces (absent skipped)");
}
