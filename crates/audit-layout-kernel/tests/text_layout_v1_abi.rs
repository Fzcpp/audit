//! M389 TEXT-1: `text-layout-v1` additive C ABI contract tests.
//!
//! Exercises the 5 `air_layout_text_*` exports against the committed JS-oracle
//! corpus (`fixtures/text_layout_v1_parity_corpus.json` + `text_layout_v1_font.faf1`):
//!
//! - `air_layout_text_cluster_boundaries`: UAX #29 cluster boundaries (query mode,
//!   truncation, empty text, strict UTF-8 rejection);
//! - `air_layout_text_break_opportunities`: sequence-level break opportunities over
//!   the registered FontChain (kinsoku read from the baked FAF1 tables);
//! - `air_layout_text_kinsoku_intervals`: baked prohibit-start / prohibit-end
//!   interval pairs matching `buildLineBreakProhibitIntervals()`;
//! - `air_layout_text_measure`: letter-spacing / word-spacing / tabular-nums
//!   per-scalar advances + line-box metrics;
//! - negative matrix: invalid handle / font id / kind / flags / white-space /
//!   text-transform, null / misaligned / out-of-arena pointers, missing glyph,
//!   zero font size — every failure is atomic (no output written, count untouched).
//!
//! Every test runs inside a freshly spawned thread so the thread-local
//! Layout-slot arena and v2 session registry start pristine.

#![cfg(feature = "text-layout-v1")]

use audit_layout_kernel::core_embed::v2_abi::*;
use audit_layout_kernel::text_layout::*;
use std::ptr;

const FONT_FIXTURE: &[u8] = include_bytes!("fixtures/text_layout_v1_font.faf1");
const CORPUS_JSON: &str = include_str!("fixtures/text_layout_v1_parity_corpus.json");
const FONT_ID: u32 = 7;

fn run_isolated(f: impl FnOnce() + Send + 'static) {
    std::thread::spawn(f).join().expect("text-layout-v1 ABI test panicked");
}

struct Stage {
    base: *mut u8,
    cursor: usize,
    capacity: usize,
}

impl Stage {
    fn new(requested: usize) -> Self {
        let base = air_layout_input_ensure_capacity(requested as u32);
        assert!(!base.is_null(), "stage_ensure returned null");
        let capacity = air_layout_input_capacity() as usize;
        assert!(capacity >= requested);
        Self {
            base,
            cursor: 0,
            capacity,
        }
    }

    fn alloc_bytes(&mut self, bytes: usize, align: usize) -> *mut u8 {
        let a = align.max(1);
        self.cursor = (self.cursor + a - 1) & !(a - 1);
        assert!(
            self.cursor + bytes <= self.capacity,
            "stage overflow: {} + {} > {}",
            self.cursor,
            bytes,
            self.capacity
        );
        let p = unsafe { self.base.add(self.cursor) };
        self.cursor += bytes.max(1);
        p
    }

    fn put<T: Copy>(&mut self, value: T) -> *mut T {
        let p = self.alloc_bytes(std::mem::size_of::<T>(), std::mem::align_of::<T>()) as *mut T;
        unsafe { p.write(value) };
        p
    }

    fn put_slice<T: Copy>(&mut self, values: &[T]) -> *mut T {
        if values.is_empty() {
            return ptr::null_mut();
        }
        let p = self.alloc_bytes(
            values.len() * std::mem::size_of::<T>(),
            std::mem::align_of::<T>(),
        ) as *mut T;
        unsafe { std::ptr::copy_nonoverlapping(values.as_ptr(), p, values.len()) };
        p
    }
}

fn register_fixture_font(handle: u32, font_asset_id: u32) {
    let mut stage = Stage::new(16 * 1024);
    let p = stage.put_slice(FONT_FIXTURE);
    let status = air_layout_register_font_asset(
        handle,
        font_asset_id,
        p as *const u8,
        FONT_FIXTURE.len() as u32,
    );
    assert_eq!(status, V2_ABI_ERR_OK, "register fixture font asset");
}

fn u32_list(value: &serde_json::Value) -> Vec<u32> {
    value
        .as_array()
        .expect("u32 array")
        .iter()
        .map(|entry| u32::try_from(entry.as_u64().expect("u64 entry")).expect("fits u32"))
        .collect()
}

fn corpus() -> serde_json::Value {
    serde_json::from_str(CORPUS_JSON).expect("text-layout-v1 corpus JSON parses")
}

/// typed StyleRecord v2 word 80 `WHITE_SPACE` codes (0 = unset sentinel -> Normal,
/// 1 normal / 2 nowrap / 3 pre / 4 pre-wrap / 5 pre-line / 6 break-spaces -> PreWrap).
fn white_space_code(corpus: &serde_json::Value, name: &str) -> u32 {
    let code = corpus["whiteSpaceCodes"][name]
        .as_u64()
        .unwrap_or_else(|| panic!("corpus whiteSpaceCodes missing {name}"));
    assert_eq!(corpus["whiteSpaceCodes"]["normal"], 1);
    assert_eq!(corpus["whiteSpaceCodes"]["nowrap"], 2);
    assert_eq!(corpus["whiteSpaceCodes"]["pre"], 3);
    assert_eq!(corpus["whiteSpaceCodes"]["pre-wrap"], 4);
    assert_eq!(corpus["whiteSpaceCodes"]["pre-line"], 5);
    assert_eq!(corpus["whiteSpaceCodes"]["break-spaces"], 6);
    u32::try_from(code).expect("white-space code fits u32")
}

#[test]
fn m389_text_layout_abi_version_and_smoke() {
    run_isolated(|| {
        assert_eq!(air_layout_text_abi_version(), 1);
        let handle = air_layout_session_new();
        assert_ne!(handle, 0);
        register_fixture_font(handle, FONT_ID);
        let mut stage = Stage::new(16 * 1024);

        // cluster boundaries of "abc"
        let text = stage.put_slice(b"abc");
        let out = stage.put_slice(&[0u32; 8]);
        let count = stage.put(0u32);
        assert_eq!(
            air_layout_text_cluster_boundaries(text, 3, out, 8, count),
            V2_ABI_ERR_OK
        );
        assert_eq!(unsafe { *count }, 4);
        assert_eq!(unsafe { std::slice::from_raw_parts(out, 4) }, &[0, 1, 2, 3]);

        // break opportunities of "中文"
        let cjk = stage.put_slice("中文".as_bytes());
        let count = stage.put(0u32);
        assert_eq!(
            air_layout_text_break_opportunities(handle, FONT_ID, cjk, 6, 0, out, 8, count),
            V2_ABI_ERR_OK
        );
        assert_eq!(unsafe { *count }, 1);
        assert_eq!(unsafe { *out }, 1);

        // prohibit-start interval count > 0 and matches the first JS oracle interval
        let count = stage.put(0u32);
        assert_eq!(
            air_layout_text_kinsoku_intervals(handle, FONT_ID, 0, out, 8, count),
            V2_ABI_ERR_OK
        );
        let total = unsafe { *count };
        assert!(total > 8, "prohibit-start table exceeds the truncation window");
        assert_eq!(unsafe { std::slice::from_raw_parts(out, 2) }, &[33, 33]);

        // measure "AV" (kern -1.5 in the fixture): A=10, V=10-1.5=8.5
        let av = stage.put_slice(b"AV");
        let options = stage.put(V2AbiTextLayoutOptions {
            font_size_px: 16.0,
            letter_spacing_px: 0.0,
            word_spacing_px: 0.0,
            line_height_px: 17.0,
            white_space: 0,
            text_transform: 0,
            tab_size: 8,
            flags: V2_ABI_TEXT_LAYOUT_OPT_APPLY_KERNING
                | V2_ABI_TEXT_LAYOUT_OPT_CLUSTER_LETTER_SPACING,
        });
        let advances = stage.put_slice(&[0.0f32; 4]);
        let count = stage.put(0u32);
        let metrics = stage.put(V2AbiTextLayoutMetrics {
            ascent: 0.0,
            descent: 0.0,
            normal_line_height: 0.0,
            line_ascent: 0.0,
            line_box_height: 0.0,
            x_height: 0.0,
            reserved0: 0,
            reserved1: 0,
        });
        assert_eq!(
            air_layout_text_measure(
                handle, FONT_ID, av, 2, options, advances, 4, count, metrics,
            ),
            V2_ABI_ERR_OK
        );
        assert_eq!(unsafe { *count }, 2);
        let got = unsafe { std::slice::from_raw_parts(advances, 2) };
        assert!((got[0] - 10.0).abs() <= 1e-4, "A advance {}", got[0]);
        assert!((got[1] - 8.5).abs() <= 1e-4, "V advance {}", got[1]);
        let m = unsafe { *metrics };
        assert!((m.ascent - 12.0).abs() <= 1e-4);
        assert!((m.descent - 4.0).abs() <= 1e-4);
        assert!((m.normal_line_height - 17.0).abs() <= 1e-4);
        assert!((m.line_ascent - 12.5).abs() <= 1e-4);
        assert!((m.line_box_height - 17.0).abs() <= 1e-4);
        assert!((m.x_height - 7.0).abs() <= 1e-4);
        air_layout_session_free(handle);
    });
}

#[test]
fn m389_cluster_boundaries_abi_matches_corpus() {
    run_isolated(|| {
        let corpus = corpus();
        let cases = corpus["graphemeCases"].as_array().expect("graphemeCases");
        let mut stage = Stage::new(64 * 1024);
        let out_cap = 64usize;
        let out = stage.put_slice(&vec![0u32; out_cap]);
        for case in cases {
            let text = case["text"].as_str().expect("text");
            let expected = u32_list(&case["boundaries"]);
            let bytes = text.as_bytes();
            let text_ptr = if bytes.is_empty() {
                ptr::null()
            } else {
                stage.put_slice(bytes)
            };
            // query mode: cap 0 + null out -> total count only
            let count = stage.put(0u32);
            assert_eq!(
                air_layout_text_cluster_boundaries(text_ptr, bytes.len() as u32, ptr::null_mut(), 0, count),
                V2_ABI_ERR_OK,
                "query {text:?}"
            );
            assert_eq!(unsafe { *count } as usize, expected.len(), "query count {text:?}");
            // full write
            let count = stage.put(0u32);
            assert_eq!(
                air_layout_text_cluster_boundaries(
                    text_ptr,
                    bytes.len() as u32,
                    out,
                    out_cap as u32,
                    count
                ),
                V2_ABI_ERR_OK,
                "full {text:?}"
            );
            assert_eq!(unsafe { *count } as usize, expected.len(), "count {text:?}");
            let got = unsafe { std::slice::from_raw_parts(out, expected.len()) };
            assert_eq!(got, expected.as_slice(), "boundaries {text:?}");
        }
        // truncation: cap 2 writes first two, reports total
        let bytes = "中文日本".as_bytes();
        let text_ptr = stage.put_slice(bytes);
        let count = stage.put(0u32);
        let trunc = stage.put_slice(&[0u32; 2]);
        assert_eq!(
            air_layout_text_cluster_boundaries(text_ptr, bytes.len() as u32, trunc, 2, count),
            V2_ABI_ERR_OK
        );
        assert_eq!(unsafe { *count }, 5);
        assert_eq!(unsafe { std::slice::from_raw_parts(trunc, 2) }, &[0, 1]);
        // empty text: null ptr + len 0 -> 0 boundaries, status OK
        let count = stage.put(0u32);
        assert_eq!(
            air_layout_text_cluster_boundaries(ptr::null(), 0, ptr::null_mut(), 0, count),
            V2_ABI_ERR_OK
        );
        assert_eq!(unsafe { *count }, 0);
    });
}

#[test]
fn m389_break_opportunities_and_kinsoku_abi_match_corpus() {
    run_isolated(|| {
        let corpus = corpus();
        let handle = air_layout_session_new();
        register_fixture_font(handle, FONT_ID);
        let mut stage = Stage::new(64 * 1024);
        let out_cap = 64usize;
        let out = stage.put_slice(&vec![0u32; out_cap]);

        let cases = corpus["breakCases"].as_array().expect("breakCases");
        for case in cases {
            let name = case["name"].as_str().expect("name");
            let normalized = case["normalizedText"].as_str().expect("normalizedText");
            let preserve = u32::from(case["preserveSpaces"].as_bool().expect("preserveSpaces"));
            let expected = u32_list(&case["opportunities"]);
            let bytes = normalized.as_bytes();
            let text_ptr = if bytes.is_empty() {
                ptr::null()
            } else {
                stage.put_slice(bytes)
            };
            let count = stage.put(0u32);
            assert_eq!(
                air_layout_text_break_opportunities(
                    handle,
                    FONT_ID,
                    text_ptr,
                    bytes.len() as u32,
                    preserve,
                    out,
                    out_cap as u32,
                    count,
                ),
                V2_ABI_ERR_OK,
                "break case {name}"
            );
            assert_eq!(unsafe { *count } as usize, expected.len(), "break count {name}");
            let got = unsafe { std::slice::from_raw_parts(out, expected.len()) };
            assert_eq!(got, expected.as_slice(), "break case {name}");
        }

        // kinsoku interval tables (kind 0 start / 1 end) match the JS oracle
        for (kind, key) in [(0u32, "start"), (1u32, "end")] {
            let expected: Vec<u32> = corpus["kinsoku"][key]
                .as_array()
                .expect("kinsoku intervals")
                .iter()
                .flat_map(|pair| {
                    let pair = pair.as_array().expect("pair");
                    [
                        u32::try_from(pair[0].as_u64().unwrap()).unwrap(),
                        u32::try_from(pair[1].as_u64().unwrap()).unwrap(),
                    ]
                })
                .collect();
            let interval_count = expected.len() / 2;
            let words = stage.put_slice(&vec![0u32; expected.len()]);
            let count = stage.put(0u32);
            assert_eq!(
                air_layout_text_kinsoku_intervals(
                    handle,
                    FONT_ID,
                    kind,
                    words,
                    expected.len() as u32,
                    count,
                ),
                V2_ABI_ERR_OK,
                "kinsoku kind {kind}"
            );
            assert_eq!(unsafe { *count } as usize, interval_count, "kinsoku count kind {kind}");
            let got = unsafe { std::slice::from_raw_parts(words, expected.len()) };
            assert_eq!(got, expected.as_slice(), "kinsoku words kind {kind}");
        }
        // query mode for kinsoku (cap 0 + null out)
        let count = stage.put(0u32);
        assert_eq!(
            air_layout_text_kinsoku_intervals(handle, FONT_ID, 0, ptr::null_mut(), 0, count),
            V2_ABI_ERR_OK
        );
        assert_eq!(
            unsafe { *count } as usize,
            corpus["kinsoku"]["start"].as_array().unwrap().len()
        );
        air_layout_session_free(handle);
    });
}

#[test]
fn m389_measure_abi_matches_corpus() {
    run_isolated(|| {
        let corpus = corpus();
        let handle = air_layout_session_new();
        register_fixture_font(handle, FONT_ID);
        let mut stage = Stage::new(64 * 1024);
        let cases = corpus["measureCases"].as_array().expect("measureCases");
        for case in cases {
            let name = case["name"].as_str().expect("name");
            let input = &case["input"];
            let expected = &case["expected"];
            let text = input["text"].as_str().expect("text");
            let bytes = text.as_bytes();
            let text_ptr = stage.put_slice(bytes);
            let flags = V2_ABI_TEXT_LAYOUT_OPT_APPLY_KERNING
                | V2_ABI_TEXT_LAYOUT_OPT_CLUSTER_LETTER_SPACING
                | if input["tabularNumeric"].as_bool().expect("tabularNumeric") {
                    V2_ABI_TEXT_LAYOUT_OPT_TABULAR_NUMERIC
                } else {
                    0
                };
            let options = stage.put(V2AbiTextLayoutOptions {
                font_size_px: corpus["fontSizePx"].as_f64().unwrap() as f32,
                letter_spacing_px: input["letterSpacing"].as_f64().unwrap() as f32,
                word_spacing_px: input["wordSpacing"].as_f64().unwrap() as f32,
                line_height_px: corpus["lineHeightPx"].as_f64().unwrap() as f32,
                white_space: white_space_code(
                    &corpus,
                    input["whiteSpace"].as_str().expect("whiteSpace"),
                ),
                text_transform: 0,
                tab_size: 8,
                flags,
            });
            let expected_advances: Vec<f32> = expected["advances"]
                .as_array()
                .expect("advances")
                .iter()
                .map(|value| value.as_f64().expect("f64") as f32)
                .collect();
            let advances = stage.put_slice(&vec![0.0f32; expected_advances.len()]);
            let count = stage.put(0u32);
            let metrics = stage.put(V2AbiTextLayoutMetrics {
                ascent: 0.0,
                descent: 0.0,
                normal_line_height: 0.0,
                line_ascent: 0.0,
                line_box_height: 0.0,
                x_height: 0.0,
                reserved0: 0,
                reserved1: 0,
            });
            let status = air_layout_text_measure(
                handle,
                FONT_ID,
                text_ptr,
                bytes.len() as u32,
                options,
                advances,
                expected_advances.len() as u32,
                count,
                metrics,
            );
            assert_eq!(status, V2_ABI_ERR_OK, "measure case {name}");
            assert_eq!(
                unsafe { *count } as usize,
                expected_advances.len(),
                "measure case {name}: scalar count"
            );
            let got = unsafe { std::slice::from_raw_parts(advances, expected_advances.len()) };
            for (index, (actual, wanted)) in got.iter().zip(expected_advances.iter()).enumerate() {
                assert!(
                    (actual - wanted).abs() <= 1e-4,
                    "measure case {name}: advance[{index}] actual {actual} expected {wanted}"
                );
            }
            let m = unsafe { *metrics };
            for (label, actual, key) in [
                ("ascent", m.ascent, "ascent"),
                ("descent", m.descent, "descent"),
                ("normal_line_height", m.normal_line_height, "normalLineHeight"),
                ("line_ascent", m.line_ascent, "lineAscent"),
                ("line_box_height", m.line_box_height, "lineBoxHeight"),
            ] {
                let wanted = expected[key].as_f64().expect(key) as f32;
                assert!(
                    (actual - wanted).abs() <= 1e-4,
                    "measure case {name}: {label} actual {actual} expected {wanted}"
                );
            }
        }
        air_layout_session_free(handle);
    });
}

#[test]
fn m389_text_layout_negative_matrix_is_atomic() {
    run_isolated(|| {
        let handle = air_layout_session_new();
        register_fixture_font(handle, FONT_ID);
        let mut stage = Stage::new(32 * 1024);
        let text = stage.put_slice(b"AV");
        let sentinel_advances = [7.5f32; 4];
        let advances = stage.put_slice(&sentinel_advances);
        let count = stage.put(0xDEAD_BEEFu32);
        let metrics = stage.put(V2AbiTextLayoutMetrics {
            ascent: -1.0,
            descent: -1.0,
            normal_line_height: -1.0,
            line_ascent: -1.0,
            line_box_height: -1.0,
            x_height: -1.0,
            reserved0: 0,
            reserved1: 0,
        });
        let options = stage.put(V2AbiTextLayoutOptions {
            font_size_px: 16.0,
            letter_spacing_px: 0.0,
            word_spacing_px: 0.0,
            line_height_px: 17.0,
            white_space: 0,
            text_transform: 0,
            tab_size: 8,
            flags: V2_ABI_TEXT_LAYOUT_OPT_APPLY_KERNING
                | V2_ABI_TEXT_LAYOUT_OPT_CLUSTER_LETTER_SPACING,
        });
        let assert_untouched = |label: &str| {
            assert_eq!(unsafe { *count }, 0xDEAD_BEEF, "{label}: count untouched");
            assert_eq!(
                unsafe { std::slice::from_raw_parts(advances, 4) },
                &sentinel_advances,
                "{label}: advances untouched"
            );
            let m = unsafe { *metrics };
            assert_eq!(m.ascent, -1.0, "{label}: metrics untouched");
        };

        // invalid handle (0 and unknown) -> 32
        assert_eq!(
            air_layout_text_measure(0, FONT_ID, text, 2, options, advances, 4, count, metrics),
            V2_ABI_ERR_INVALID_HANDLE
        );
        assert_eq!(
            air_layout_text_measure(999_999, FONT_ID, text, 2, options, advances, 4, count, metrics),
            V2_ABI_ERR_INVALID_HANDLE
        );
        assert_untouched("invalid handle");

        // invalid / unregistered font id -> 22 / 23
        assert_eq!(
            air_layout_text_measure(
                handle,
                V2_ABI_FONT_ASSET_NONE,
                text,
                2,
                options,
                advances,
                4,
                count,
                metrics
            ),
            V2_ABI_ERR_INVALID_FONT_ASSET_ID
        );
        assert_eq!(
            air_layout_text_measure(handle, 4242, text, 2, options, advances, 4, count, metrics),
            V2_ABI_ERR_FONT_ASSET_MISSING
        );
        assert_untouched("font id");

        // null options pointer -> 29; misaligned options pointer -> 30
        assert_eq!(
            air_layout_text_measure(
                handle,
                FONT_ID,
                text,
                2,
                ptr::null(),
                advances,
                4,
                count,
                metrics
            ),
            V2_ABI_ERR_NULL_POINTER
        );
        let misaligned = unsafe { (options as *const u8).add(1) } as *const V2AbiTextLayoutOptions;
        assert_eq!(
            air_layout_text_measure(
                handle,
                FONT_ID,
                text,
                2,
                misaligned,
                advances,
                4,
                count,
                metrics
            ),
            V2_ABI_ERR_MISALIGNED_POINTER
        );
        assert_untouched("options pointer");

        // out-of-arena pointer (stack memory) -> 43
        let stack = [0u32; 4];
        assert_eq!(
            air_layout_text_measure(
                handle,
                FONT_ID,
                text,
                2,
                options,
                stack.as_ptr() as *mut f32,
                4,
                count,
                metrics
            ),
            V2_ABI_ERR_ARENA_POINTER
        );
        assert_untouched("arena pointer");

        // invalid white-space / flags -> 36; unsupported text-transform -> 39
        // StyleRecord v2 word-80 codes: 0 (unset) -> Normal, 1..6 accepted; >= 7 rejected.
        let bad_ws = stage.put(V2AbiTextLayoutOptions {
            white_space: 7,
            ..unsafe { *options }
        });
        assert_eq!(
            air_layout_text_measure(handle, FONT_ID, text, 2, bad_ws, advances, 4, count, metrics),
            V2_ABI_ERR_INVALID_RECORD
        );
        let bad_ws_high = stage.put(V2AbiTextLayoutOptions {
            white_space: 9,
            ..unsafe { *options }
        });
        assert_eq!(
            air_layout_text_measure(handle, FONT_ID, text, 2, bad_ws_high, advances, 4, count, metrics),
            V2_ABI_ERR_INVALID_RECORD
        );
        // tab_size has no sentinel: 0 is rejected, 8 is the CSS default.
        let zero_tab = stage.put(V2AbiTextLayoutOptions {
            tab_size: 0,
            ..unsafe { *options }
        });
        assert_eq!(
            air_layout_text_measure(handle, FONT_ID, text, 2, zero_tab, advances, 4, count, metrics),
            V2_ABI_ERR_INVALID_RECORD
        );
        let bad_flags = stage.put(V2AbiTextLayoutOptions {
            flags: 1 << 9,
            ..unsafe { *options }
        });
        assert_eq!(
            air_layout_text_measure(
                handle,
                FONT_ID,
                text,
                2,
                bad_flags,
                advances,
                4,
                count,
                metrics
            ),
            V2_ABI_ERR_INVALID_RECORD
        );
        let bad_transform = stage.put(V2AbiTextLayoutOptions {
            text_transform: 1,
            ..unsafe { *options }
        });
        assert_eq!(
            air_layout_text_measure(
                handle,
                FONT_ID,
                text,
                2,
                bad_transform,
                advances,
                4,
                count,
                metrics
            ),
            V2_ABI_ERR_FONT_RUN
        );
        assert_untouched("options record");

        // missing glyph (U+2603 not in fixture cmap) -> 25; zero font size -> 39
        let snowman = stage.put_slice("a\u{2603}".as_bytes());
        assert_eq!(
            air_layout_text_measure(
                handle,
                FONT_ID,
                snowman,
                "a\u{2603}".len() as u32,
                options,
                advances,
                4,
                count,
                metrics
            ),
            V2_ABI_ERR_FONT_ADVANCE
        );
        let zero_size = stage.put(V2AbiTextLayoutOptions {
            font_size_px: 0.0,
            ..unsafe { *options }
        });
        assert_eq!(
            air_layout_text_measure(
                handle,
                FONT_ID,
                text,
                2,
                zero_size,
                advances,
                4,
                count,
                metrics
            ),
            V2_ABI_ERR_FONT_RUN
        );
        assert_untouched("glyph / size");

        // invalid UTF-8 -> 36; invalid preserve_spaces / kind -> 36
        let bad_utf8 = stage.put_slice(&[0x61, 0xff, 0x62]);
        assert_eq!(
            air_layout_text_cluster_boundaries(bad_utf8, 3, advances as *mut u32, 4, count),
            V2_ABI_ERR_INVALID_RECORD
        );
        assert_eq!(
            air_layout_text_break_opportunities(
                handle, FONT_ID, text, 2, 2, advances as *mut u32, 4, count
            ),
            V2_ABI_ERR_INVALID_RECORD
        );
        assert_eq!(
            air_layout_text_kinsoku_intervals(
                handle,
                FONT_ID,
                2,
                advances as *mut u32,
                4,
                count
            ),
            V2_ABI_ERR_INVALID_RECORD
        );
        // null text pointer with non-zero length -> 29
        assert_eq!(
            air_layout_text_cluster_boundaries(ptr::null(), 3, advances as *mut u32, 4, count),
            V2_ABI_ERR_NULL_POINTER
        );
        assert_untouched("text / kind");

        // overlapping output spans (advances == out_count) -> 36, atomic
        let overlap_ptr = stage.put_slice(&[0.0f32; 4]);
        assert_eq!(
            air_layout_text_measure(
                handle,
                FONT_ID,
                text,
                2,
                options,
                overlap_ptr,
                4,
                overlap_ptr as *mut u32,
                metrics
            ),
            V2_ABI_ERR_INVALID_RECORD
        );
        assert_eq!(unsafe { *overlap_ptr }, 0.0, "overlap rejection leaves buffer untouched");
        assert_untouched("overlap");

        // measure accepts a null metrics pointer (metrics optional) and still writes advances
        let ok_advances = stage.put_slice(&[0.0f32; 4]);
        let ok_count = stage.put(0u32);
        assert_eq!(
            air_layout_text_measure(
                handle,
                FONT_ID,
                text,
                2,
                options,
                ok_advances,
                4,
                ok_count,
                ptr::null_mut()
            ),
            V2_ABI_ERR_OK
        );
        assert_eq!(unsafe { *ok_count }, 2);
        assert_eq!(unsafe { *ok_advances }, 10.0);

        // StyleRecord word-80 code 0 (unset sentinel) resolves to Normal; 6 (break-spaces)
        // resolves to PreWrap: "a  b" collapses to "a b" (3 scalars) vs preserved (4 scalars).
        for (code, expected_scalars) in [(0u32, 3u32), (1, 3), (4, 4), (6, 4)] {
            let ws_options = stage.put(V2AbiTextLayoutOptions {
                white_space: code,
                ..unsafe { *options }
            });
            let spaced = stage.put_slice("a  b".as_bytes());
            let out = stage.put_slice(&[0.0f32; 4]);
            let out_count = stage.put(0u32);
            assert_eq!(
                air_layout_text_measure(
                    handle,
                    FONT_ID,
                    spaced,
                    4,
                    ws_options,
                    out,
                    4,
                    out_count,
                    ptr::null_mut()
                ),
                V2_ABI_ERR_OK,
                "white_space code {code}"
            );
            assert_eq!(unsafe { *out_count }, expected_scalars, "white_space code {code}");
        }
        air_layout_session_free(handle);
    });
}
