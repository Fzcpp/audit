//! Pure Rust TrueType / TTC advance and kerning shaper metrics.
//!
//! Kerning resolution order for `(leftCp, rightCp)`:
//! 1. OpenType GPOS `kern` feature PairPos subtables (Format 1 PairSet, Format 2 ClassPair,
//!    reached through ttf-parser's `PositioningSubtable` parser, which also unwraps Extension
//!    Positioning lookup type 9) when a GPOS `kern` rule matches the glyph pair.
//!    Boundaries: only direct two-glyph pair positioning is applied. Contextual / chained
//!    contextual pair adjustments, glyph-class lookups through lookup flags (mark filtering,
//!    ligature/base skipping), language-system-specific feature variations beyond the script's
//!    default and listed language systems, Device-table hinting deltas, and variation-store
//!    (`DeltaFormat` 0x8000) advance deltas are not simulated.
//! 2. Legacy `kern` table horizontal, non-variable, non-cross-stream subtables (OpenType/Apple
//!    formats 0, 2, 3 via `face.tables().kern`); state-machine subtables are skipped.
//! 3. `0.0` when neither source has a matching rule.
//!
//! Combining marks and variation selectors are zero-width by definition: their advance is
//! always `0.0` and kerning pairs involving them are `0.0`.
//!
//! Complex shaping honesty: this crate implements advance + direct pair kerning only, with no
//! GSUB substitution. `fs_check_shaping` (same code-point input buffer as `fs_fill_advances`)
//! reports `41` when a GSUB `liga`/`clig` ligature rule matches a subsequence and `42` when a
//! GSUB contextual / chained contextual / reverse-chaining rule matches; callers must treat
//! such sequences as unsupported instead of presenting summed plain advances as shaped width.
//! Fonts whose Unicode cmap offers no format 4 / 12 base mapping subtable are rejected at parse
//! time (9); format 14 Unicode Variation Sequence subtables are ignored because
//! `Face::glyph_index` never reads them for base code point mapping.

mod shaper;

pub mod fixture;

pub use shaper::{
    fnv1a_32, is_combining_mark_or_variation_selector, kern_table_kern_units, ShaperError, ShapingCode,
};

use shaper::FaceMetrics;
use std::cell::RefCell;

pub struct Engine {
    input: Vec<u8>,
    metrics: Option<FaceMetrics>,
    advance_output: Vec<f32>,
}

impl Engine {
    pub fn new() -> Self {
        Self {
            input: Vec::new(),
            metrics: None,
            advance_output: Vec::new(),
        }
    }

    pub fn input_ptr(&mut self) -> *mut u8 {
        self.input.as_mut_ptr()
    }

    pub fn input_len(&self) -> u32 {
        self.input.len() as u32
    }

    pub fn ensure_input_capacity(&mut self, bytes: u32) -> *mut u8 {
        self.input.resize(bytes as usize, 0);
        self.input.as_mut_ptr()
    }

    pub fn parse_face(&mut self, face_index: u32, font_size_px: f32) -> i32 {
        match FaceMetrics::parse(&self.input, face_index, font_size_px) {
            Ok(metrics) => {
                self.metrics = Some(metrics);
                0
            }
            Err(err) => {
                self.metrics = None;
                err.code()
            }
        }
    }

    pub fn read_code_points(&self, code_point_count: u32) -> Option<Vec<u32>> {
        let count = code_point_count as usize;
        let byte_len = count.checked_mul(4)?;
        if byte_len > self.input.len() {
            return None;
        }
        let mut cps = Vec::with_capacity(count);
        for i in 0..count {
            let off = i * 4;
            let cp = u32::from_le_bytes([
                self.input[off],
                self.input[off + 1],
                self.input[off + 2],
                self.input[off + 3],
            ]);
            cps.push(cp);
        }
        Some(cps)
    }

    pub fn fill_advances(&mut self, code_point_count: u32) -> u32 {
        let Some(cps) = self.read_code_points(code_point_count) else {
            return 0;
        };
        let Some(metrics) = self.metrics.as_ref() else {
            return 0;
        };
        metrics.fill_advances(&cps, &mut self.advance_output)
    }

    pub fn check_shaping(&self, code_point_count: u32) -> i32 {
        let Some(metrics) = self.metrics.as_ref() else {
            return ShapingCode::Ok.code();
        };
        let Some(cps) = self.read_code_points(code_point_count) else {
            return ShapingCode::Ok.code();
        };
        metrics.check_supported_shaping(&cps).code()
    }

    pub fn metrics(&self) -> Option<&FaceMetrics> {
        self.metrics.as_ref()
    }

    pub fn output_ptr(&self) -> *mut f32 {
        self.advance_output.as_ptr() as *mut f32
    }
}

impl Default for Engine {
    fn default() -> Self {
        Self::new()
    }
}

thread_local! {
    static ENGINE: RefCell<Engine> = RefCell::new(Engine::new());
}

#[no_mangle]
pub extern "C" fn fs_input_ptr() -> *mut u8 {
    ENGINE.with(|e| e.borrow_mut().input_ptr())
}

#[no_mangle]
pub extern "C" fn fs_input_capacity() -> u32 {
    ENGINE.with(|e| e.borrow().input_len())
}

#[no_mangle]
pub extern "C" fn fs_input_ensure_capacity(bytes: u32) -> *mut u8 {
    ENGINE.with(|e| e.borrow_mut().ensure_input_capacity(bytes))
}

#[no_mangle]
pub extern "C" fn fs_parse_face(face_index: u32, font_size_px: f32) -> i32 {
    ENGINE.with(|e| e.borrow_mut().parse_face(face_index, font_size_px))
}

#[no_mangle]
pub extern "C" fn fs_units_per_em() -> u32 {
    ENGINE.with(|e| e.borrow().metrics().map(|m| m.units_per_em()).unwrap_or(0))
}

#[no_mangle]
pub extern "C" fn fs_font_hash() -> u32 {
    ENGINE.with(|e| e.borrow().metrics().map(|m| m.font_hash()).unwrap_or(0))
}

#[no_mangle]
pub extern "C" fn fs_ascender_px() -> f32 {
    ENGINE.with(|e| e.borrow().metrics().map(|m| m.ascender_px()).unwrap_or(0.0))
}

#[no_mangle]
pub extern "C" fn fs_descender_px() -> f32 {
    ENGINE.with(|e| e.borrow().metrics().map(|m| m.descender_px()).unwrap_or(0.0))
}

#[no_mangle]
pub extern "C" fn fs_line_height_px() -> f32 {
    ENGINE.with(|e| e.borrow().metrics().map(|m| m.line_height_px()).unwrap_or(0.0))
}

#[no_mangle]
pub extern "C" fn fs_advance_of(code_point: u32) -> f32 {
    ENGINE.with(|e| {
        e.borrow()
            .metrics()
            .map(|m| m.advance_of(code_point))
            .unwrap_or(0.0)
    })
}

#[no_mangle]
pub extern "C" fn fs_kern_of(left_cp: u32, right_cp: u32) -> f32 {
    ENGINE.with(|e| {
        e.borrow()
            .metrics()
            .map(|m| m.kern_of(left_cp, right_cp))
            .unwrap_or(0.0)
    })
}

#[no_mangle]
pub extern "C" fn fs_output_ptr() -> *mut f32 {
    ENGINE.with(|e| e.borrow().output_ptr())
}

#[no_mangle]
pub extern "C" fn fs_fill_advances(code_point_count: u32) -> u32 {
    ENGINE.with(|e| e.borrow_mut().fill_advances(code_point_count))
}

#[no_mangle]
pub extern "C" fn fs_check_shaping(code_point_count: u32) -> i32 {
    ENGINE.with(|e| e.borrow().check_shaping(code_point_count))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ttf_parser::{Face, GlyphId};

    #[test]
    fn fixture_parses_with_ttf_parser_and_has_exact_tables() {
        let ttf = fixture::build_minimal_ttf();
        let face = Face::parse(&ttf, 0).expect("minimal fixture must parse");
        assert_eq!(face.units_per_em(), 1000);
        assert_eq!(face.tables().hhea.ascender, 800);
        assert_eq!(face.tables().hhea.descender, -200);
        assert_eq!(face.tables().hhea.line_gap, 0);
        assert_eq!(face.tables().hhea.number_of_metrics, 4);
        assert_eq!(face.glyph_index('A'), Some(ttf_parser::GlyphId(1)));
        assert_eq!(face.glyph_index('V'), Some(ttf_parser::GlyphId(2)));
        assert_eq!(face.glyph_index('\u{4E00}'), Some(ttf_parser::GlyphId(3)));
        assert_eq!(face.glyph_index('\u{4E01}'), None);
        assert_eq!(
            face.glyph_hor_advance(ttf_parser::GlyphId(1)),
            Some(600)
        );
        assert_eq!(face.tables().kern.is_some(), true);
    }

    #[test]
    fn fixture_font_metrics_advances_and_kern_precision() {
        let ttf = fixture::build_minimal_ttf();
        let mut engine = Engine::new();
        let ptr = engine.ensure_input_capacity(ttf.len() as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(ttf.as_ptr(), ptr, ttf.len());
        }
        assert_eq!(engine.parse_face(0, 16.0), 0);
        let m = engine.metrics().unwrap();
        assert_eq!(m.units_per_em(), 1000);
        assert!((m.ascender_px() - 12.8).abs() < 1e-4);
        assert!((m.descender_px() - -3.2).abs() < 1e-4);
        assert!((m.line_height_px() - 16.0).abs() < 1e-4);
        assert!((m.advance_of(65) - 9.6).abs() < 1e-4);
        assert!((m.advance_of(86) - 9.92).abs() < 1e-4);
        assert!((m.advance_of(0x4E00) - 16.0).abs() < 1e-4);
        assert!((m.advance_of(0x1F600) - 8.0).abs() < 1e-4, "emoji unmapped uses glyph0 500 units -> 8px");
        assert!((m.kern_of(65, 86) - -0.8).abs() < 1e-4);
        assert!((m.kern_of(86, 65) - -0.48).abs() < 1e-4);
        assert_eq!(m.kern_of(65, 65), 0.0);
        assert_eq!(m.kern_of(0xD800, 65), 0.0);
    }

    #[test]
    fn fill_advances_reads_codepoints_from_input_and_writes_output() {
        let ttf = fixture::build_minimal_ttf();
        let mut engine = Engine::new();
        let ptr = engine.ensure_input_capacity(ttf.len() as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(ttf.as_ptr(), ptr, ttf.len());
        }
        assert_eq!(engine.parse_face(0, 16.0), 0);

        let cps = [65u32, 0x1F600, 0x4E00];
        let ptr = engine.ensure_input_capacity(12);
        unsafe {
            std::ptr::copy_nonoverlapping(cps.as_ptr() as *const u8, ptr, 12);
        }
        assert_eq!(engine.fill_advances(3), 3);
        let base = engine.output_ptr();
        let out = unsafe { [*base, *base.add(1), *base.add(2)] };
        assert!((out[0] - 9.6).abs() < 1e-4);
        assert!((out[1] - 8.0).abs() < 1e-4);
        assert!((out[2] - 16.0).abs() < 1e-4);
    }

    #[test]
    fn ttc_face_index_selection_and_error_codes() {
        let ttc = fixture::build_minimal_ttc();
        let mut engine = Engine::new();
        let ptr = engine.ensure_input_capacity(ttc.len() as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(ttc.as_ptr(), ptr, ttc.len());
        }
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(engine.metrics().unwrap().units_per_em(), 1000);
        assert!((engine.metrics().unwrap().advance_of(65) - 9.6).abs() < 1e-4);

        assert_eq!(engine.parse_face(1, 16.0), 0);
        assert_eq!(engine.metrics().unwrap().units_per_em(), 2000);
        assert!((engine.metrics().unwrap().advance_of(65) - 4.8).abs() < 1e-4);

        assert_eq!(engine.parse_face(2, 16.0), ShaperError::FaceIndexOutOfBounds.code());
        assert_ne!(engine.parse_face(2, 16.0), 0);
        assert!(engine.metrics().is_none());
        assert_eq!(engine.fill_advances(1), 0);

        assert_eq!(engine.parse_face(0, -1.0), ShaperError::InvalidFontSize.code());
        assert_eq!(engine.parse_face(0, f32::NAN), ShaperError::InvalidFontSize.code());
        assert_eq!(engine.parse_face(0, f32::INFINITY), ShaperError::InvalidFontSize.code());
        assert_eq!(engine.parse_face(0, 0.0), 0);

        engine.ensure_input_capacity(4);
        engine.input[0..4].copy_from_slice(b"BAD!");
        assert_eq!(engine.parse_face(0, 16.0), ShaperError::UnknownMagic.code());

        engine.ensure_input_capacity(100);
        engine.input.fill(0);
        assert_eq!(engine.parse_face(0, 16.0), ShaperError::UnknownMagic.code());
    }

    #[test]
    fn missing_tables_and_truncated_font_return_nonzero() {
        let mut truncated = fixture::build_minimal_ttf();
        truncated.truncate(30);
        let err = FaceMetrics::parse(&truncated, 0, 16.0).unwrap_err();
        assert_ne!(err.code(), 0);

        // Remove hhea from table directory by corrupting its tag
        let mut no_hhea = fixture::build_minimal_ttf();
        let num_tables = u16::from_be_bytes([no_hhea[4], no_hhea[5]]) as usize;
        for i in 0..num_tables {
            let rec = 12 + i * 16;
            if &no_hhea[rec..rec + 4] == b"hhea" {
                no_hhea[rec..rec + 4].copy_from_slice(b"xxxx");
            }
        }
        let err = FaceMetrics::parse(&no_hhea, 0, 16.0).unwrap_err();
        assert_eq!(err, ShaperError::NoHheaTable);
    }

    #[test]
    fn gpos_pair_kern_overrides_and_falls_back_to_kern_table() {
        let ttf_gpos = fixture::build_minimal_ttf_with_options(1000, true, true);
        let m = FaceMetrics::parse(&ttf_gpos, 0, 16.0).unwrap();
        // A-V matched by GPOS (-40 units -> -0.64px) takes precedence over kern (-50)
        assert!((m.kern_of(65, 86) - -0.64).abs() < 1e-4);
        // V-A is not in GPOS, falls back to kern table (-30 units -> -0.48px)
        assert!((m.kern_of(86, 65) - -0.48).abs() < 1e-4);

        let ttf_kern_only = fixture::build_minimal_ttf_with_options(1000, true, false);
        let mk = FaceMetrics::parse(&ttf_kern_only, 0, 16.0).unwrap();
        assert!((mk.kern_of(65, 86) - -0.8).abs() < 1e-4);

        // Direct kern-table helper accuracy
        let face = Face::parse(&ttf_kern_only, 0).unwrap();
        assert_eq!(
            kern_table_kern_units(&face, ttf_parser::GlyphId(1), ttf_parser::GlyphId(2)),
            -50
        );
    }

    #[test]
    fn combining_marks_have_zero_advance_and_no_kerning() {
        let ttf = fixture::build_minimal_ttf();
        let m = FaceMetrics::parse(&ttf, 0, 16.0).unwrap();
        assert_eq!(m.advance_of(0x0301), 0.0);
        assert_eq!(m.advance_of(0xFE0F), 0.0);
        assert_eq!(m.advance_of(0xE0100), 0.0);
        assert_eq!(m.kern_of(65, 0x0301), 0.0);
        assert_eq!(m.kern_of(0x0301, 65), 0.0);
        assert!(is_combining_mark_or_variation_selector(0x0301));
        assert!(is_combining_mark_or_variation_selector(0xFE00));
        assert!(!is_combining_mark_or_variation_selector(65));
        assert!(!is_combining_mark_or_variation_selector(0x4E00));
    }

    #[test]
    fn gsub_ligature_and_contextual_sequences_are_reported_not_silently_summed() {
        let ttf = fixture::build_minimal_ttf_with_gsub();
        let m = FaceMetrics::parse(&ttf, 0, 16.0).unwrap();
        // Ligature A+V is checked before the ccmp contextual rule at the same start.
        assert_eq!(
            m.check_supported_shaping(&[65, 86]),
            ShapingCode::UnsupportedLigature
        );
        assert_eq!(m.check_supported_shaping(&[65, 86]).code(), 41);
        // Non-matching sequences stay Ok (checked at every start position).
        assert_eq!(m.check_supported_shaping(&[86, 65]), ShapingCode::Ok);
        assert_eq!(m.check_supported_shaping(&[65]), ShapingCode::Ok);
        assert_eq!(m.check_supported_shaping(&[]), ShapingCode::Ok);
        assert_eq!(m.check_supported_shaping(&[0x4E00, 0x4E00]), ShapingCode::Ok);
        // Plain advances still meter individually; the checker is what forbids summing them.
        assert!((m.advance_of(65) - 9.6).abs() < 1e-4);
        assert!((m.advance_of(86) - 9.92).abs() < 1e-4);
    }

    #[test]
    fn unsupported_cmap_formats_are_rejected_at_parse() {
        for format in [0u16, 6] {
            let ttf = fixture::build_minimal_ttf_with_cmap_format(format);
            let err = FaceMetrics::parse(&ttf, 0, 16.0).unwrap_err();
            assert_eq!(err, ShaperError::UnsupportedCmapFormat, "format {format}");
            assert_eq!(err.code(), 9);
        }
        // Format 4 remains accepted (existing fixture).
        assert!(FaceMetrics::parse(&fixture::build_minimal_ttf(), 0, 16.0).is_ok());
    }

    #[test]
    fn cmap_format14_uvs_is_ignored_and_base_unicode_mapping_is_preserved() {
        let base = FaceMetrics::parse(&fixture::build_minimal_ttf(), 0, 16.0).unwrap();
        for font in [
            fixture::build_minimal_ttf_with_cmap_format14(),
            fixture::build_minimal_ttf_with_cmap_format12_and_format14(),
        ] {
            let m = FaceMetrics::parse(&font, 0, 16.0).unwrap();
            assert_eq!(m.units_per_em(), base.units_per_em());
            assert_eq!(m.ascender_px().to_bits(), base.ascender_px().to_bits());
            assert_eq!(m.descender_px().to_bits(), base.descender_px().to_bits());
            assert_eq!(m.line_height_px().to_bits(), base.line_height_px().to_bits());
            for cp in [65u32, 86, 0x4E00, 0x4E01, 0x1F600, 0x0301] {
                assert_eq!(
                    m.advance_of(cp).to_bits(),
                    base.advance_of(cp).to_bits(),
                    "advance U+{cp:04X}"
                );
            }
            assert_eq!(m.kern_of(65, 86).to_bits(), base.kern_of(65, 86).to_bits());
            assert_eq!(m.kern_of(86, 65).to_bits(), base.kern_of(86, 65).to_bits());
            assert_eq!(m.kern_of(65, 65).to_bits(), base.kern_of(65, 65).to_bits());
        }
        let uvs_font = fixture::build_minimal_ttf_with_cmap_format14();
        let face = Face::parse(&uvs_font, 0).unwrap();
        assert_eq!(face.glyph_index('A'), Some(GlyphId(1)));
        assert_eq!(face.glyph_index('V'), Some(GlyphId(2)));
        assert_eq!(face.glyph_index('\u{4E00}'), Some(GlyphId(3)));
        assert_eq!(face.glyph_index('\u{4E01}'), None);
    }

    #[test]
    fn ttc_faces_with_cmap_format14_parse_and_preserve_per_face_metrics() {
        let ttc = fixture::build_minimal_ttc_with_format14();
        let face0 = FaceMetrics::parse(&ttc, 0, 16.0).unwrap();
        let face1 = FaceMetrics::parse(&ttc, 1, 16.0).unwrap();
        assert_eq!(face0.units_per_em(), 1000);
        assert_eq!(face1.units_per_em(), 2000);
        assert!((face0.advance_of(65) - 9.6).abs() < 1e-4);
        assert!((face1.advance_of(65) - 4.8).abs() < 1e-4);
        assert!((face0.kern_of(65, 86) - -0.8).abs() < 1e-4);
        assert!((face1.kern_of(65, 86) - -0.4).abs() < 1e-4);
        assert_eq!(
            FaceMetrics::parse(&ttc, 2, 16.0).unwrap_err(),
            ShaperError::FaceIndexOutOfBounds
        );
    }

    #[test]
    fn cmap_format14_needs_a_supported_base_unicode_mapping() {
        let uvs_only = fixture::build_minimal_ttf_with_cmap_format14_only();
        let err = FaceMetrics::parse(&uvs_only, 0, 16.0).unwrap_err();
        assert_eq!(err, ShaperError::UnsupportedCmapFormat);
        assert_eq!(err.code(), 9);

        let fmt0_uvs = fixture::build_minimal_ttf_with_cmap_format0_and_format14();
        assert_eq!(
            FaceMetrics::parse(&fmt0_uvs, 0, 16.0).unwrap_err(),
            ShaperError::UnsupportedCmapFormat
        );
    }

    #[test]
    fn check_shaping_engine_buffer_path_matches_face_metrics() {
        let ttf = fixture::build_minimal_ttf_with_gsub();
        let mut engine = Engine::new();
        let ptr = engine.ensure_input_capacity(ttf.len() as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(ttf.as_ptr(), ptr, ttf.len());
        }
        assert_eq!(engine.parse_face(0, 16.0), 0);
        let cps = [65u32, 86];
        let ptr = engine.ensure_input_capacity(cps.len() as u32 * 4);
        unsafe {
            std::ptr::copy_nonoverlapping(cps.as_ptr() as *const u8, ptr, cps.len() * 4);
        }
        assert_eq!(engine.check_shaping(2), ShapingCode::UnsupportedLigature.code());
    }

    #[test]
    fn fnv1a_hash_deterministic_and_sensitive() {
        let a = fixture::build_minimal_ttf();
        let mut b = a.clone();
        b[20] ^= 1;
        assert_eq!(fnv1a_32(&a), fnv1a_32(&a));
        assert_ne!(fnv1a_32(&a), fnv1a_32(&b));
        assert_eq!(fnv1a_32(&[]), 0x811c_9dc5);
        assert_eq!(fnv1a_32(b"a"), 0xe40c_292c);
    }
}
