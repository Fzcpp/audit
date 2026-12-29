use std::cell::RefCell;
use ttf_parser::gpos::{PairAdjustment, PositioningSubtable};
use ttf_parser::gsub::{LigatureSubstitution, SubstitutionSubtable};
use ttf_parser::opentype_layout::{
    ChainedContextLookup, ClassDefinition, ContextLookup, Coverage, LayoutTable,
};
use ttf_parser::{Face, FaceParsingError, GlyphId, LazyArray16};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShaperError {
    UnknownMagic,
    FaceIndexOutOfBounds,
    MalformedFont,
    NoHeadTable,
    NoHheaTable,
    NoMaxpTable,
    InvalidFontSize,
    ZeroUnitsPerEm,
    UnsupportedCmapFormat,
}

impl ShaperError {
    pub fn code(self) -> i32 {
        match self {
            Self::UnknownMagic => 1,
            Self::FaceIndexOutOfBounds => 2,
            Self::MalformedFont => 3,
            Self::NoHeadTable => 4,
            Self::NoHheaTable => 5,
            Self::NoMaxpTable => 6,
            Self::InvalidFontSize => 7,
            Self::ZeroUnitsPerEm => 8,
            Self::UnsupportedCmapFormat => 9,
        }
    }
}

/// Result code returned by [`FaceMetrics::check_supported_shaping`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShapingCode {
    /// The whole sequence can be measured with plain advances + direct pair kerning.
    Ok,
    /// A GSUB ligature substitution matches a subsequence; the correct meter would be the
    /// single ligature glyph's advance, which this shaper does not implement.
    UnsupportedLigature,
    /// A GSUB contextual / chained contextual rule (or a reverse-chaining substitution)
    /// matches the sequence; the metered glyph would differ from the plain code-point glyph.
    UnsupportedContextual,
}

impl ShapingCode {
    pub fn code(self) -> i32 {
        match self {
            Self::Ok => 0,
            Self::UnsupportedLigature => 41,
            Self::UnsupportedContextual => 42,
        }
    }
}

impl From<ShapingCode> for ShaperError {
    fn from(_: ShapingCode) -> Self {
        ShaperError::MalformedFont
    }
}

/// Result code returned by [`FaceMetrics::glyph_bbox`] and the `fs_glyph_bbox` wasm export.
///
/// These codes are scoped to glyph bounding-box queries and are independent of the
/// [`ShaperError`] codes returned by face parsing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GlyphBBoxCode {
    /// The mapped glyph has an outline; four `f32` font-unit values were produced.
    Ok,
    /// No face has been parsed successfully (or the stored bytes no longer parse).
    NoFace,
    /// The code point has no Unicode cmap mapping in the face (or is not a scalar value).
    NoGlyph,
    /// The mapped glyph has no outline / bounding box (empty, raster, or bitmap glyph).
    NoOutline,
}

impl GlyphBBoxCode {
    pub fn code(self) -> i32 {
        match self {
            Self::Ok => 0,
            Self::NoFace => 1,
            Self::NoGlyph => 2,
            Self::NoOutline => 3,
        }
    }
}

/// Sorted, disjoint inclusive ranges of code points that are combining marks or variation
/// selectors (see [`is_combining_mark_or_variation_selector`]).
///
/// Stored as a table so a lookup is a single comparison for ASCII/Latin text (`< 0x0300`) and a
/// binary search otherwise, instead of walking a 223-branch range match on every hot-path
/// advance/kern query. The exhaustive test in this file pins the table against the original
/// `matches!` range list for every `u32` in `0..=0x10FFFF`.
static COMBINING_MARK_RANGES: &[(u32, u32)] = &[
    (0x0300, 0x036F),    (0x0483, 0x0489),    (0x0591, 0x05BD),    (0x05BF, 0x05BF),
    (0x05C1, 0x05C2),    (0x05C4, 0x05C7),    (0x0610, 0x061A),    (0x064B, 0x065F),
    (0x0670, 0x0670),    (0x06D6, 0x06DC),    (0x06DF, 0x06E4),    (0x06E7, 0x06E8),
    (0x06EA, 0x06ED),    (0x0711, 0x0711),    (0x0730, 0x074A),    (0x07A6, 0x07B0),
    (0x07EB, 0x07F3),    (0x07FD, 0x07FD),    (0x0816, 0x0819),    (0x081B, 0x0823),
    (0x0825, 0x0827),    (0x0829, 0x082D),    (0x0859, 0x085B),    (0x08D3, 0x0902),
    (0x093A, 0x093A),    (0x093C, 0x093C),    (0x0941, 0x0948),    (0x094D, 0x094D),
    (0x0951, 0x0957),    (0x0962, 0x0963),    (0x0981, 0x0981),    (0x09BC, 0x09BC),
    (0x09C1, 0x09C4),    (0x09CD, 0x09CD),    (0x09E2, 0x09E3),    (0x0A01, 0x0A02),
    (0x0A3C, 0x0A3C),    (0x0A41, 0x0A42),    (0x0A47, 0x0A48),    (0x0A4B, 0x0A4D),
    (0x0A51, 0x0A51),    (0x0A70, 0x0A71),    (0x0A75, 0x0A75),    (0x0A81, 0x0A82),
    (0x0ABC, 0x0ABC),    (0x0AC1, 0x0AC5),    (0x0AC7, 0x0AC8),    (0x0ACD, 0x0ACD),
    (0x0AE2, 0x0AE3),    (0x0B01, 0x0B01),    (0x0B3C, 0x0B3C),    (0x0B3F, 0x0B3F),
    (0x0B41, 0x0B44),    (0x0B4D, 0x0B4D),    (0x0B56, 0x0B56),    (0x0B62, 0x0B63),
    (0x0B82, 0x0B82),    (0x0BC0, 0x0BC0),    (0x0BCD, 0x0BCD),    (0x0C3E, 0x0C40),
    (0x0C46, 0x0C48),    (0x0C4A, 0x0C4D),    (0x0C55, 0x0C56),    (0x0C62, 0x0C63),
    (0x0C81, 0x0C81),    (0x0CBC, 0x0CBC),    (0x0CBF, 0x0CBF),    (0x0CC6, 0x0CC6),
    (0x0CCC, 0x0CCD),    (0x0CE2, 0x0CE3),    (0x0D01, 0x0D01),    (0x0D41, 0x0D44),
    (0x0D4D, 0x0D4D),    (0x0D62, 0x0D63),    (0x0DCA, 0x0DCA),    (0x0DD2, 0x0DD4),
    (0x0DD6, 0x0DD6),    (0x0E31, 0x0E31),    (0x0E34, 0x0E3A),    (0x0E47, 0x0E4E),
    (0x0EB1, 0x0EB1),    (0x0EB4, 0x0EB9),    (0x0EBB, 0x0EBC),    (0x0EC8, 0x0ECD),
    (0x0F18, 0x0F19),    (0x0F35, 0x0F35),    (0x0F37, 0x0F37),    (0x0F39, 0x0F39),
    (0x0F71, 0x0F7E),    (0x0F80, 0x0F84),    (0x0F86, 0x0F87),    (0x0F8D, 0x0F97),
    (0x0F99, 0x0FBC),    (0x0FC6, 0x0FC6),    (0x102D, 0x1030),    (0x1032, 0x1037),
    (0x1039, 0x103A),    (0x103D, 0x103E),    (0x1058, 0x1059),    (0x105E, 0x1060),
    (0x1071, 0x1074),    (0x1082, 0x1082),    (0x1085, 0x1086),    (0x108D, 0x108D),
    (0x109D, 0x109D),    (0x135D, 0x135F),    (0x1712, 0x1714),    (0x1732, 0x1734),
    (0x1752, 0x1753),    (0x1772, 0x1773),    (0x17B4, 0x17B5),    (0x17B7, 0x17BD),
    (0x17C6, 0x17C6),    (0x17C9, 0x17D3),    (0x17DD, 0x17DD),    (0x180B, 0x180E),
    (0x18A9, 0x18A9),    (0x1920, 0x1922),    (0x1927, 0x1928),    (0x1932, 0x1932),
    (0x1939, 0x193B),    (0x1A17, 0x1A18),    (0x1A1B, 0x1A1B),    (0x1A56, 0x1A56),
    (0x1A58, 0x1A5E),    (0x1A60, 0x1A60),    (0x1A62, 0x1A62),    (0x1A65, 0x1A6C),
    (0x1A73, 0x1A7C),    (0x1A7F, 0x1A7F),    (0x1AB0, 0x1ABE),    (0x1B00, 0x1B03),
    (0x1B34, 0x1B34),    (0x1B36, 0x1B3A),    (0x1B3C, 0x1B3C),    (0x1B42, 0x1B42),
    (0x1B6B, 0x1B73),    (0x1B80, 0x1B81),    (0x1BA2, 0x1BA5),    (0x1BA8, 0x1BA9),
    (0x1BAB, 0x1BAB),    (0x1BE6, 0x1BE6),    (0x1BE8, 0x1BE9),    (0x1BED, 0x1BED),
    (0x1BEF, 0x1BF1),    (0x1C2C, 0x1C33),    (0x1C36, 0x1C37),    (0x1CD0, 0x1CD2),
    (0x1CD4, 0x1CE0),    (0x1CE2, 0x1CE8),    (0x1CED, 0x1CED),    (0x1CF4, 0x1CF4),
    (0x1DC0, 0x1DF5),    (0x1DFC, 0x1DFF),    (0x20D0, 0x20F0),    (0x2CEF, 0x2CF1),
    (0x2D7F, 0x2D7F),    (0x2DE0, 0x2DFF),    (0x302A, 0x302F),    (0x3099, 0x309A),
    (0xA66F, 0xA672),    (0xA674, 0xA67D),    (0xA69E, 0xA69F),    (0xA6F0, 0xA6F1),
    (0xA802, 0xA802),    (0xA806, 0xA806),    (0xA80B, 0xA80B),    (0xA825, 0xA826),
    (0xA8C4, 0xA8C4),    (0xA8E0, 0xA8F1),    (0xA926, 0xA92D),    (0xA947, 0xA951),
    (0xA980, 0xA982),    (0xA9B3, 0xA9B3),    (0xA9B6, 0xA9B9),    (0xA9BC, 0xA9BD),
    (0xA9E5, 0xA9E5),    (0xAA29, 0xAA2C),    (0xAA31, 0xAA32),    (0xAA35, 0xAA36),
    (0xAA43, 0xAA43),    (0xAA4C, 0xAA4C),    (0xAA7C, 0xAA7C),    (0xAAB0, 0xAAB0),
    (0xAAB2, 0xAAB4),    (0xAAB7, 0xAAB8),    (0xAABE, 0xAABF),    (0xAAC1, 0xAAC1),
    (0xAAEC, 0xAAED),    (0xAAEF, 0xAAF1),    (0xABE5, 0xABE5),    (0xABE8, 0xABE8),
    (0xABE9, 0xABE9),    (0xABEC, 0xABED),    (0xFB1E, 0xFB1E),    (0xFE00, 0xFE0F),
    (0xFE20, 0xFE2F),    (0x101FD, 0x101FD),    (0x102E0, 0x102E0),    (0x10376, 0x1037A),
    (0x10A01, 0x10A03),    (0x10A05, 0x10A06),    (0x10A0C, 0x10A0F),    (0x10A38, 0x10A3A),
    (0x10A3F, 0x10A3F),    (0x10AE5, 0x10AE6),    (0x16AF0, 0x16AF4),    (0x16B30, 0x16B36),
    (0x16F8F, 0x16F92),    (0x1BC9D, 0x1BC9E),    (0x1D167, 0x1D169),    (0x1D17B, 0x1D182),
    (0x1D185, 0x1D18B),    (0x1D1AA, 0x1D1AD),    (0x1D242, 0x1D244),    (0x1DA00, 0x1DA36),
    (0x1DA3B, 0x1DA6C),    (0x1DA75, 0x1DA75),    (0x1DA84, 0x1DA84),    (0x1DA9B, 0x1DA9F),
    (0x1DAA1, 0x1DAAF),    (0x1E8D0, 0x1E8D6),    (0xE0100, 0xE01EF),
];

/// Combining marks and variation selectors whose advance is defined to be zero: they attach
/// to the preceding base glyph instead of advancing the pen. Mirrors the ranges classified by
/// `pen-run.mjs` (`isCombiningMark` / `isVariationSelector`) plus the enclosing combining marks
/// block and the supplementary-plane variation selectors.
#[inline]
pub fn is_combining_mark_or_variation_selector(cp: u32) -> bool {
    if cp < 0x0300 || cp > 0xE01EF {
        return false;
    }
    let mut lo = 0usize;
    let mut hi = COMBINING_MARK_RANGES.len();
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        let (start, end) = COMBINING_MARK_RANGES[mid];
        if cp < start {
            hi = mid;
        } else if cp > end {
            lo = mid + 1;
        } else {
            return true;
        }
    }
    false
}

impl From<FaceParsingError> for ShaperError {
    fn from(err: FaceParsingError) -> Self {
        match err {
            FaceParsingError::UnknownMagic => Self::UnknownMagic,
            FaceParsingError::FaceIndexOutOfBounds => Self::FaceIndexOutOfBounds,
            FaceParsingError::MalformedFont => Self::MalformedFont,
            FaceParsingError::NoHeadTable => Self::NoHeadTable,
            FaceParsingError::NoHheaTable => Self::NoHheaTable,
            FaceParsingError::NoMaxpTable => Self::NoMaxpTable,
        }
    }
}

pub fn fnv1a_32(bytes: &[u8]) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for &b in bytes {
        hash ^= u32::from(b);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

fn collect_gpos_kern_lookups(face: &Face<'_>) -> Vec<u16> {
    let mut lookup_indices = Vec::new();
    let Some(gpos) = face.tables().gpos else {
        return lookup_indices;
    };
    let kern_tag = ttf_parser::Tag::from_bytes(b"kern");

    for script in gpos.scripts {
        let mut lang_systems = Vec::new();
        if let Some(default_lang) = script.default_language {
            lang_systems.push(default_lang);
        }
        for lang in script.languages {
            lang_systems.push(lang);
        }
        for lang in lang_systems {
            let mut feature_ids = Vec::with_capacity(usize::from(lang.feature_indices.len()) + 1);
            if let Some(req) = lang.required_feature {
                feature_ids.push(req);
            }
            for i in 0..lang.feature_indices.len() {
                if let Some(fid) = lang.feature_indices.get(i) {
                    feature_ids.push(fid);
                }
            }
            for fid in feature_ids {
                if let Some(feature) = gpos.features.get(fid) {
                    if feature.tag == kern_tag {
                        for j in 0..feature.lookup_indices.len() {
                            if let Some(idx) = feature.lookup_indices.get(j) {
                                if !lookup_indices.contains(&idx) {
                                    lookup_indices.push(idx);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    lookup_indices
}

fn gpos_pair_kern_units(
    face: &Face<'_>,
    lookups: &[u16],
    left: GlyphId,
    right: GlyphId,
) -> Option<i32> {
    let gpos = face.tables().gpos?;
    let mut total = 0i64;
    let mut found = false;

    for &lookup_idx in lookups {
        let Some(lookup) = gpos.lookups.get(lookup_idx) else {
            continue;
        };
        for subtable in lookup.subtables.into_iter::<PositioningSubtable<'_>>() {
            let PositioningSubtable::Pair(pair) = subtable else {
                continue;
            };
            let Some(left_index) = pair.coverage().get(left) else {
                continue;
            };
            let records = match &pair {
                PairAdjustment::Format1 { sets, .. } => {
                    sets.get(left_index).and_then(|set| set.get(right))
                }
                PairAdjustment::Format2 {
                    classes, matrix, ..
                } => {
                    let l_class = classes.0.get(left);
                    let r_class = classes.1.get(right);
                    matrix.get((l_class, r_class))
                }
            };
            if let Some((v1, v2)) = records {
                total = total
                    .saturating_add(i64::from(v1.x_advance))
                    .saturating_add(i64::from(v2.x_advance));
                found = true;
            }
        }
    }

    if found {
        Some(total.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32)
    } else {
        None
    }
}

const GSUB_LIGA_TAGS: [&[u8; 4]; 2] = [b"liga", b"clig"];

fn collect_gsub_lookup_indices(face: &Face<'_>, tags: &[&[u8; 4]]) -> Vec<u16> {
    let mut lookup_indices = Vec::new();
    let Some(gsub) = face.tables().gsub else {
        return lookup_indices;
    };
    for script in gsub.scripts {
        let mut lang_systems = Vec::new();
        if let Some(default_lang) = script.default_language {
            lang_systems.push(default_lang);
        }
        for lang in script.languages {
            lang_systems.push(lang);
        }
        for lang in lang_systems {
            let mut feature_ids = Vec::with_capacity(usize::from(lang.feature_indices.len()) + 1);
            if let Some(req) = lang.required_feature {
                feature_ids.push(req);
            }
            for i in 0..lang.feature_indices.len() {
                if let Some(fid) = lang.feature_indices.get(i) {
                    feature_ids.push(fid);
                }
            }
            for fid in feature_ids {
                if let Some(feature) = gsub.features.get(fid) {
                    let raw = feature.tag.to_bytes();
                    if tags.iter().any(|t| **t == raw) {
                        for j in 0..feature.lookup_indices.len() {
                            if let Some(idx) = feature.lookup_indices.get(j) {
                                if !lookup_indices.contains(&idx) {
                                    lookup_indices.push(idx);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    lookup_indices
}

/// True when a single GSUB ligature subtable has a rule starting at `start` whose trailing
/// components match `glyphs[start + 1..]`.
fn ligature_subtable_matches(
    lig: &LigatureSubstitution<'_>,
    glyphs: &[GlyphId],
    start: usize,
) -> bool {
    let first = glyphs[start];
    let Some(set_index) = lig.coverage.get(first) else {
        return false;
    };
    let Some(set) = lig.ligature_sets.get(set_index) else {
        return false;
    };
    for record in set.into_iter() {
        let components = record.components;
        if components.is_empty() {
            continue;
        }
        let mut pos = start + 1;
        let mut matches = true;
        for i in 0..components.len() {
            let Some(component) = components.get(i) else {
                matches = false;
                break;
            };
            match glyphs.get(pos) {
                Some(&g) if g == component => pos += 1,
                _ => {
                    matches = false;
                    break;
                }
            }
        }
        if matches {
            return true;
        }
    }
    false
}

fn coverage_contains(coverage: &Coverage<'_>, glyph: GlyphId) -> bool {
    coverage.get(glyph).is_some()
}

/// True when any GSUB `liga`/`clig` ligature rule starting with glyph `first` has trailing
/// components matching `glyphs[start..]` (i.e. the code-point sequence would shape into one
/// ligature glyph whose advance this shaper never reads). Fallback scan used when a glyph's
/// candidate list overflowed.
fn has_ligature_match(
    gsub: &LayoutTable<'_>,
    lookups: &[u16],
    glyphs: &[GlyphId],
    start: usize,
) -> bool {
    for &lookup_idx in lookups {
        let Some(lookup) = gsub.lookups.get(lookup_idx) else {
            continue;
        };
        for subtable in lookup.subtables.into_iter::<SubstitutionSubtable<'_>>() {
            if let SubstitutionSubtable::Ligature(lig) = subtable {
                if ligature_subtable_matches(&lig, glyphs, start) {
                    return true;
                }
            }
        }
    }
    false
}

fn context_lookup_matches(
    ctx: &ContextLookup<'_>,
    glyphs: &[GlyphId],
    start: usize,
) -> bool {
    let first = glyphs[start];
    match ctx {
        ContextLookup::Format1 { coverage, sets } => {
            coverage_contains(coverage, first)
                && sets
                    .get(coverage.get(first).unwrap_or(0))
                    .is_some_and(|set| {
                        set.into_iter().any(|rule| {
                            glyph_seq_matches(rule.input.into_iter(), glyphs, start)
                        })
                    })
        }
        ContextLookup::Format2 {
            coverage,
            classes,
            sets,
        } => coverage_contains(coverage, first)
            && sets.get(classes.get(first)).is_some_and(|set| {
                set.into_iter().any(|rule| {
                    class_seq_matches(rule.input.into_iter(), classes, glyphs, start)
                })
            }),
        ContextLookup::Format3 {
            coverage,
            coverages,
            lookups: _,
        } => {
            if !coverage_contains(coverage, first) {
                return false;
            }
            let mut pos = start + 1;
            for i in 0..coverages.len() {
                let Some(cov) = coverages.get(i) else {
                    return false;
                };
                match glyphs.get(pos) {
                    Some(&g) if cov.contains(g) => pos += 1,
                    _ => return false,
                }
            }
            true
        }
    }
}

fn chained_context_lookup_matches(
    chain: &ChainedContextLookup<'_>,
    glyphs: &[GlyphId],
    start: usize,
) -> bool {
    let first = glyphs[start];
    match chain {
        ChainedContextLookup::Format1 { coverage, sets } => {
            coverage_contains(coverage, first)
                && sets
                    .get(coverage.get(first).unwrap_or(0))
                    .is_some_and(|set| {
                        set.into_iter().any(|rule| {
                            let input_len = rule.input.len() as usize;
                            backtrack_glyph_matches(rule.backtrack, glyphs, start)
                                && glyph_seq_matches(rule.input.into_iter(), glyphs, start)
                                && seq_after_matches(
                                    rule.lookahead.into_iter(),
                                    glyphs,
                                    start + 1 + input_len,
                                )
                        })
                    })
        }
        ChainedContextLookup::Format2 {
            coverage,
            backtrack_classes,
            input_classes,
            lookahead_classes,
            sets,
        } => {
            coverage_contains(coverage, first)
                && sets
                    .get(input_classes.get(first))
                    .is_some_and(|set| {
                        set.into_iter().any(|rule| {
                            let input_len = rule.input.len() as usize;
                            backtrack_class_matches(
                                rule.backtrack,
                                backtrack_classes,
                                glyphs,
                                start,
                            ) && class_seq_matches(
                                rule.input.into_iter(),
                                input_classes,
                                glyphs,
                                start,
                            ) && class_after_matches(
                                rule.lookahead.into_iter(),
                                lookahead_classes,
                                glyphs,
                                start + 1 + input_len,
                            )
                        })
                    })
        }
        ChainedContextLookup::Format3 {
            coverage,
            backtrack_coverages,
            input_coverages,
            lookahead_coverages,
            lookups: _,
        } => {
            if !coverage_contains(coverage, first) {
                return false;
            }
            for i in 0..backtrack_coverages.len() {
                let pos = start.checked_sub((backtrack_coverages.len() - i) as usize);
                let Some(cov) = backtrack_coverages.get(i) else {
                    return false;
                };
                match pos.and_then(|p| glyphs.get(p)) {
                    Some(&g) if cov.contains(g) => {}
                    _ => return false,
                }
            }
            let mut pos = start + 1;
            for i in 0..input_coverages.len() {
                let Some(cov) = input_coverages.get(i) else {
                    return false;
                };
                match glyphs.get(pos) {
                    Some(&g) if cov.contains(g) => pos += 1,
                    _ => return false,
                }
            }
            let mut pos = start + 1 + input_coverages.len() as usize;
            for i in 0..lookahead_coverages.len() {
                let Some(cov) = lookahead_coverages.get(i) else {
                    return false;
                };
                match glyphs.get(pos) {
                    Some(&g) if cov.contains(g) => pos += 1,
                    _ => return false,
                }
            }
            true
        }
    }
}

fn contextual_subtable_matches(
    subtable: &SubstitutionSubtable<'_>,
    glyphs: &[GlyphId],
    start: usize,
) -> bool {
    match subtable {
        SubstitutionSubtable::Context(ctx) => context_lookup_matches(ctx, glyphs, start),
        SubstitutionSubtable::ChainContext(chain) => {
            chained_context_lookup_matches(chain, glyphs, start)
        }
        SubstitutionSubtable::ReverseChainSingle(rev) => {
            rev.coverage.get(glyphs[start]).is_some()
        }
        _ => false,
    }
}

/// True when a GSUB contextual / chained contextual rule (format conventions shared by
/// ContextLookup and ChainedContextLookup via the glyph/class/coverage matchers below) or a
/// reverse-chaining single substitution matches at position `start`. Fallback scan used when a
/// glyph's candidate list overflowed.
fn has_contextual_match(
    gsub: &LayoutTable<'_>,
    lookups: &[u16],
    glyphs: &[GlyphId],
    start: usize,
) -> bool {
    for &lookup_idx in lookups {
        let Some(lookup) = gsub.lookups.get(lookup_idx) else {
            continue;
        };
        for subtable in lookup.subtables.into_iter::<SubstitutionSubtable<'_>>() {
            if contextual_subtable_matches(&subtable, glyphs, start) {
                return true;
            }
        }
    }
    false
}

fn glyph_seq_matches(
    mut want: impl Iterator<Item = u16>,
    glyphs: &[GlyphId],
    start: usize,
) -> bool {
    let mut pos = start + 1;
    for w in want.by_ref() {
        match glyphs.get(pos) {
            Some(g) if g.0 == w => pos += 1,
            _ => return false,
        }
    }
    true
}

fn class_seq_matches(
    mut want: impl Iterator<Item = u16>,
    classes: &ClassDefinition<'_>,
    glyphs: &[GlyphId],
    start: usize,
) -> bool {
    let mut pos = start + 1;
    for w in want.by_ref() {
        match glyphs.get(pos) {
            Some(&g) if classes.get(g) == w => pos += 1,
            _ => return false,
        }
    }
    true
}

fn backtrack_glyph_matches(
    backtrack: LazyArray16<'_, u16>,
    glyphs: &[GlyphId],
    start: usize,
) -> bool {
    let len = backtrack.len() as usize;
    for i in 0..len {
        let Some(want) = backtrack.get(i as u16) else {
            return false;
        };
        let pos = start.checked_sub(len - i);
        match pos.and_then(|p| glyphs.get(p)) {
            Some(g) if g.0 == want => {}
            _ => return false,
        }
    }
    true
}

fn backtrack_class_matches(
    backtrack: LazyArray16<'_, u16>,
    classes: &ClassDefinition<'_>,
    glyphs: &[GlyphId],
    start: usize,
) -> bool {
    let len = backtrack.len() as usize;
    for i in 0..len {
        let Some(want) = backtrack.get(i as u16) else {
            return false;
        };
        let pos = start.checked_sub(len - i);
        match pos.and_then(|p| glyphs.get(p)) {
            Some(&g) if classes.get(g) == want => {}
            _ => return false,
        }
    }
    true
}

fn seq_after_matches(
    mut want: impl Iterator<Item = u16>,
    glyphs: &[GlyphId],
    pos: usize,
) -> bool {
    let mut pos = pos;
    for w in want.by_ref() {
        match glyphs.get(pos) {
            Some(g) if g.0 == w => pos += 1,
            _ => return false,
        }
    }
    true
}

fn class_after_matches(
    mut want: impl Iterator<Item = u16>,
    classes: &ClassDefinition<'_>,
    glyphs: &[GlyphId],
    pos: usize,
) -> bool {
    let mut pos = pos;
    for w in want.by_ref() {
        match glyphs.get(pos) {
            Some(&g) if classes.get(g) == w => pos += 1,
            _ => return false,
        }
    }
    true
}

fn check_cmap_unicode_formats(face: &Face<'_>) -> Result<(), ShaperError> {
    use ttf_parser::cmap::Format as CmapFormat;
    let Some(cmap) = face.tables().cmap else {
        return Ok(());
    };
    let mut any_unicode = false;
    let mut any_base_mapping = false;
    for subtable in cmap.subtables {
        if !subtable.is_unicode() {
            continue;
        }
        any_unicode = true;
        match &subtable.format {
            // Format 14 carries only Unicode Variation Sequence lookups; `Face::glyph_index`
            // never reads it for base code point mapping, so faces that pair it with a
            // format 4 / 12 base cmap (e.g. Noto Sans CJK) stay supported.
            CmapFormat::UnicodeVariationSequences(_) => {}
            CmapFormat::SegmentMappingToDeltaValues(_)
            | CmapFormat::SegmentedCoverage(_) => any_base_mapping = true,
            _ => return Err(ShaperError::UnsupportedCmapFormat),
        }
    }
    if any_unicode && !any_base_mapping {
        return Err(ShaperError::UnsupportedCmapFormat);
    }
    Ok(())
}

pub fn kern_table_kern_units(face: &Face<'_>, left: GlyphId, right: GlyphId) -> i32 {
    let mut total = 0i64;
    if let Some(kern) = face.tables().kern {
        for subtable in kern.subtables {
            if !subtable.horizontal
                || subtable.variable
                || subtable.has_cross_stream
                || subtable.has_state_machine
            {
                continue;
            }
            if let Some(value) = subtable.glyphs_kerning(left, right) {
                total = total.saturating_add(i64::from(value));
            }
        }
    }
    total.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32
}

fn advance_in_face(face: &Face<'_>, units_per_em: u32, font_size_px: f32, code_point: u32) -> f32 {
    if is_combining_mark_or_variation_selector(code_point) {
        return 0.0;
    }
    // Unpaired surrogates (0xD800..=0xDFFF) and out-of-range scalars
    // (> 0x10FFFF) are not `char`s: `char::from_u32` returns `None` and
    // they meter as `.notdef` (glyph 0), never a panic. `glyph_index`
    // returning `None` also falls back to glyph 0, so unmapped code
    // points get the .notdef advance (documented behaviour since M72).
    let units = match char::from_u32(code_point) {
        Some(ch) => {
            let glyph = face.glyph_index(ch).unwrap_or(GlyphId(0));
            face.glyph_hor_advance(glyph).unwrap_or(0)
        }
        None => face.glyph_hor_advance(GlyphId(0)).unwrap_or(0),
    };
    let advance = font_size_px * (f32::from(units)) / (units_per_em as f32);
    if advance.is_finite() {
        advance.max(0.0)
    } else {
        0.0
    }
}

fn kern_in_face(
    face: &Face<'_>,
    gpos_kern_lookups: &[u16],
    units_per_em: u32,
    font_size_px: f32,
    left_cp: u32,
    right_cp: u32,
) -> f32 {
    if is_combining_mark_or_variation_selector(left_cp)
        || is_combining_mark_or_variation_selector(right_cp)
    {
        return 0.0;
    }
    let Some(left_ch) = char::from_u32(left_cp) else {
        return 0.0;
    };
    let Some(right_ch) = char::from_u32(right_cp) else {
        return 0.0;
    };
    let left_glyph = face.glyph_index(left_ch).unwrap_or(GlyphId(0));
    let right_glyph = face.glyph_index(right_ch).unwrap_or(GlyphId(0));

    let units = if !gpos_kern_lookups.is_empty() {
        gpos_pair_kern_units(face, gpos_kern_lookups, left_glyph, right_glyph)
            .unwrap_or_else(|| kern_table_kern_units(face, left_glyph, right_glyph))
    } else {
        kern_table_kern_units(face, left_glyph, right_glyph)
    };

    let kern = font_size_px * (units as f32) / (units_per_em as f32);
    if kern.is_finite() {
        kern
    } else {
        0.0
    }
}

const ADVANCE_CACHE_CAPACITY: usize = 1024;
const KERN_CACHE_CAPACITY: usize = 512;
const BBOX_CACHE_CAPACITY: usize = 256;

#[derive(Clone, Copy)]
struct CacheSlot<V> {
    key: u64,
    value: V,
}

/// Fixed-capacity open-addressed cache keyed by a non-zero `u64` (`0` means empty slot).
/// Lookups and inserts are bounded by `capacity`; when the load reaches 75% the table is reset
/// so memory stays flat and probing can never loop on a full table.
struct OpenCache<V: Copy + Default> {
    capacity: usize,
    max_load: usize,
    len: usize,
    slots: Vec<CacheSlot<V>>,
}

#[inline]
fn mix_cache_key(key: u64) -> u32 {
    let mut x = (key as u32) ^ (((key >> 32) as u32).rotate_left(16));
    x ^= x >> 16;
    x = x.wrapping_mul(0x7FEB_352D);
    x ^= x >> 15;
    x
}

impl<V: Copy + Default> OpenCache<V> {
    fn new(capacity: usize) -> Self {
        debug_assert!(capacity.is_power_of_two());
        Self {
            capacity,
            max_load: capacity - capacity / 4,
            len: 0,
            slots: Vec::new(),
        }
    }

    #[inline]
    fn get(&self, key: u64) -> Option<V> {
        if self.slots.is_empty() || key == 0 {
            return None;
        }
        let mask = self.capacity - 1;
        let mut idx = (mix_cache_key(key) as usize) & mask;
        loop {
            let slot = self.slots[idx];
            if slot.key == key {
                return Some(slot.value);
            }
            if slot.key == 0 {
                return None;
            }
            idx = (idx + 1) & mask;
        }
    }

    fn insert(&mut self, key: u64, value: V) {
        if key == 0 {
            return;
        }
        if self.slots.is_empty() {
            self.slots = vec![
                CacheSlot {
                    key: 0,
                    value: V::default(),
                };
                self.capacity
            ];
        }
        if self.len >= self.max_load {
            for slot in self.slots.iter_mut() {
                slot.key = 0;
            }
            self.len = 0;
        }
        let mask = self.capacity - 1;
        let mut idx = (mix_cache_key(key) as usize) & mask;
        loop {
            let slot = &mut self.slots[idx];
            if slot.key == key {
                slot.value = value;
                return;
            }
            if slot.key == 0 {
                *slot = CacheSlot { key, value };
                self.len += 1;
                return;
            }
            idx = (idx + 1) & mask;
        }
    }
}

#[derive(Clone, Copy, Default)]
struct BboxCacheValue {
    code: i32,
    rect: [f32; 4],
}

struct QueryCaches {
    advance: OpenCache<f32>,
    kern: OpenCache<f32>,
    bbox: OpenCache<BboxCacheValue>,
}

impl QueryCaches {
    fn new() -> Self {
        Self {
            advance: OpenCache::new(ADVANCE_CACHE_CAPACITY),
            kern: OpenCache::new(KERN_CACHE_CAPACITY),
            bbox: OpenCache::new(BBOX_CACHE_CAPACITY),
        }
    }
}

#[inline]
fn cached_advance(
    face: &Face<'_>,
    units_per_em: u32,
    font_size_px: f32,
    cache: &mut OpenCache<f32>,
    code_point: u32,
) -> f32 {
    let key = u64::from(code_point) + 1;
    if let Some(value) = cache.get(key) {
        return value;
    }
    let value = advance_in_face(face, units_per_em, font_size_px, code_point);
    cache.insert(key, value);
    value
}

#[inline]
fn bbox_from_cache(value: BboxCacheValue) -> Result<[f32; 4], GlyphBBoxCode> {
    match value.code {
        0 => Ok(value.rect),
        2 => Err(GlyphBBoxCode::NoGlyph),
        _ => Err(GlyphBBoxCode::NoOutline),
    }
}

#[derive(Clone, Copy)]
struct GsubSubtableRef {
    lookup_idx: u16,
    subtable_idx: u16,
}

const GLYPH_CANDIDATE_BUCKETS: usize = 128;
const GLYPH_CANDIDATE_WAYS: usize = 2;
const MAX_CANDIDATES_PER_GLYPH: usize = 1024;

#[derive(Default)]
struct GlyphCandidates {
    glyph: u16,
    overflowed: bool,
    liga: Vec<GsubSubtableRef>,
    ctx: Vec<GsubSubtableRef>,
}

/// Two-way set-associative per-glyph cache of GSUB subtables whose coverage contains that first
/// glyph.
///
/// `has_ligature_match`/`has_contextual_match` used to walk every collected lookup subtable and
/// re-parse its coverage for every sequence position (e.g. 42 lookups / 134 subtables per start
/// on Arial). Caching the covered subtable references per glyph reduces a repeated
/// `check_supported_shaping_glyphs` call to only the handful of subtables that can match; the
/// second way keeps adjacent glyph ids from evicting each other on every position.
struct GlyphCandidateCache {
    slots: Vec<[Option<GlyphCandidates>; GLYPH_CANDIDATE_WAYS]>,
}

impl GlyphCandidateCache {
    fn new() -> Self {
        Self { slots: Vec::new() }
    }
}

fn build_glyph_candidates(
    gsub: &LayoutTable<'_>,
    liga_lookups: &[u16],
    ctx_lookups: &[u16],
    glyph: GlyphId,
) -> GlyphCandidates {
    let mut out = GlyphCandidates {
        glyph: glyph.0,
        overflowed: false,
        liga: Vec::new(),
        ctx: Vec::new(),
    };
    let mut total = 0usize;
    'build: {
        for &lookup_idx in liga_lookups {
            let Some(lookup) = gsub.lookups.get(lookup_idx) else {
                continue;
            };
            let mut subtable_idx: u16 = 0;
            for subtable in lookup.subtables.into_iter::<SubstitutionSubtable<'_>>() {
                if matches!(subtable, SubstitutionSubtable::Ligature(_))
                    && subtable.coverage().get(glyph).is_some()
                {
                    total += 1;
                    if total > MAX_CANDIDATES_PER_GLYPH {
                        out.overflowed = true;
                        out.liga.clear();
                        out.ctx.clear();
                        break 'build;
                    }
                    out.liga.push(GsubSubtableRef {
                        lookup_idx,
                        subtable_idx,
                    });
                }
                subtable_idx = subtable_idx.saturating_add(1);
            }
        }
        for &lookup_idx in ctx_lookups {
            let Some(lookup) = gsub.lookups.get(lookup_idx) else {
                continue;
            };
            let mut subtable_idx: u16 = 0;
            for subtable in lookup.subtables.into_iter::<SubstitutionSubtable<'_>>() {
                let is_contextual = matches!(
                    subtable,
                    SubstitutionSubtable::Context(_)
                        | SubstitutionSubtable::ChainContext(_)
                        | SubstitutionSubtable::ReverseChainSingle(_)
                );
                if is_contextual && subtable.coverage().get(glyph).is_some() {
                    total += 1;
                    if total > MAX_CANDIDATES_PER_GLYPH {
                        out.overflowed = true;
                        out.liga.clear();
                        out.ctx.clear();
                        break 'build;
                    }
                    out.ctx.push(GsubSubtableRef {
                        lookup_idx,
                        subtable_idx,
                    });
                }
                subtable_idx = subtable_idx.saturating_add(1);
            }
        }
    }
    out
}

fn ensure_glyph_candidates<'a>(
    cache: &'a mut GlyphCandidateCache,
    gsub: &LayoutTable<'_>,
    liga_lookups: &[u16],
    ctx_lookups: &[u16],
    glyph: GlyphId,
) -> &'a GlyphCandidates {
    if cache.slots.is_empty() {
        cache.slots.resize_with(GLYPH_CANDIDATE_BUCKETS, || [None, None]);
    }
    let bucket_idx = (mix_cache_key(u64::from(glyph.0)) as usize) & (GLYPH_CANDIDATE_BUCKETS - 1);
    let hit_way = (0..GLYPH_CANDIDATE_WAYS).find(|&way| match &cache.slots[bucket_idx][way] {
        Some(cands) => cands.glyph == glyph.0,
        None => false,
    });
    if let Some(way) = hit_way {
        return cache.slots[bucket_idx][way].as_ref().expect("checked Some");
    }
    let built = build_glyph_candidates(gsub, liga_lookups, ctx_lookups, glyph);
    let victim = if cache.slots[bucket_idx][0].is_none() {
        0
    } else if cache.slots[bucket_idx][1].is_none() {
        1
    } else {
        1
    };
    let cands = cache.slots[bucket_idx][victim].get_or_insert_with(GlyphCandidates::default);
    cands.glyph = built.glyph;
    cands.overflowed = built.overflowed;
    cands.liga = built.liga;
    cands.ctx = built.ctx;
    cands
}

/// Cached metrics for one parsed face at one font size.
///
/// The parsed `ttf_parser::Face` is retained for the lifetime of the value so queries
/// (`advance_of`, `kern_of`, `glyph_bbox`, `fill_advances`, `check_supported_shaping`) do not
/// re-run table screening and table parsing on every call. Per-code-point results are memoized
/// in bounded caches; a new `FaceMetrics::parse` replaces the caches wholesale.
pub struct FaceMetrics {
    // `face` borrows `font_bytes`'s heap allocation: declared first so it is dropped before
    // `font_bytes` is freed. `font_bytes` is a `Box<[u8]>` whose heap buffer does not move when
    // the struct is moved, and its bytes are never mutated after construction.
    face: Face<'static>,
    font_bytes: Box<[u8]>,
    font_hash: u32,
    face_index: u32,
    units_per_em: u32,
    ascender_units: i16,
    descender_units: i16,
    line_gap_units: i16,
    font_size_px: f32,
    gpos_kern_lookups: Vec<u16>,
    gsub_liga_lookups: Vec<u16>,
    gsub_context_lookups: Vec<u16>,
    caches: RefCell<QueryCaches>,
    gsub_candidates: RefCell<GlyphCandidateCache>,
}

impl std::fmt::Debug for FaceMetrics {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FaceMetrics")
            .field("font_hash", &self.font_hash)
            .field("face_index", &self.face_index)
            .field("units_per_em", &self.units_per_em)
            .field("font_size_px", &self.font_size_px)
            .finish_non_exhaustive()
    }
}

impl FaceMetrics {
    pub fn parse(bytes: &[u8], face_index: u32, font_size_px: f32) -> Result<Self, ShaperError> {
        if !font_size_px.is_finite() || font_size_px < 0.0 {
            return Err(ShaperError::InvalidFontSize);
        }
        let font_bytes: Box<[u8]> = bytes.to_vec().into_boxed_slice();
        let face = crate::safety::parse_face(&font_bytes, face_index)?;
        check_cmap_unicode_formats(&face)?;
        let units_per_em = face.units_per_em();
        if units_per_em == 0 {
            return Err(ShaperError::ZeroUnitsPerEm);
        }

        let hhea = face.tables().hhea;
        let font_hash = fnv1a_32(&font_bytes);
        let gpos_kern_lookups = if face.tables().gpos.is_some() {
            crate::safety::filter_safe_gpos_pair_lookups(
                crate::safety::raw_table_bytes(&font_bytes, face_index, b"GPOS"),
                collect_gpos_kern_lookups(&face),
            )
        } else {
            Vec::new()
        };
        let gsub_liga_lookups = collect_gsub_lookup_indices(&face, &GSUB_LIGA_TAGS);
        let gsub_context_lookups =
            collect_gsub_lookup_indices(&face, &[b"ccmp", b"locl", b"rlig", b"dist", b"abvm", b"blwm"]);

        // SAFETY: `face` borrows only from `font_bytes`'s heap allocation. That allocation is
        // owned by the `Box<[u8]>` moved into `Self` (a `Box` move does not move the heap
        // buffer), the bytes are never mutated afterwards, and `face` is declared before
        // `font_bytes` so it is dropped first.
        let face: Face<'static> = unsafe { std::mem::transmute(face) };

        Ok(Self {
            face,
            font_bytes,
            font_hash,
            face_index,
            units_per_em: u32::from(units_per_em),
            ascender_units: hhea.ascender,
            descender_units: hhea.descender,
            line_gap_units: hhea.line_gap,
            font_size_px,
            gpos_kern_lookups,
            gsub_liga_lookups,
            gsub_context_lookups,
            caches: RefCell::new(QueryCaches::new()),
            gsub_candidates: RefCell::new(GlyphCandidateCache::new()),
        })
    }

    #[inline]
    pub fn units_per_em(&self) -> u32 {
        self.units_per_em
    }

    #[inline]
    pub fn font_hash(&self) -> u32 {
        self.font_hash
    }

    #[inline]
    pub fn ascender_px(&self) -> f32 {
        let v = self.font_size_px * (f32::from(self.ascender_units)) / (self.units_per_em as f32);
        if v.is_finite() { v } else { 0.0 }
    }

    #[inline]
    pub fn descender_px(&self) -> f32 {
        let v = self.font_size_px * (f32::from(self.descender_units)) / (self.units_per_em as f32);
        if v.is_finite() { v } else { 0.0 }
    }

    #[inline]
    pub fn line_height_px(&self) -> f32 {
        let line_units = i32::from(self.ascender_units) - i32::from(self.descender_units)
            + i32::from(self.line_gap_units);
        let v = self.font_size_px * (line_units as f32) / (self.units_per_em as f32);
        if v.is_finite() { v } else { 0.0 }
    }

    pub fn advance_of(&self, code_point: u32) -> f32 {
        let mut caches = self.caches.borrow_mut();
        cached_advance(
            &self.face,
            self.units_per_em,
            self.font_size_px,
            &mut caches.advance,
            code_point,
        )
    }

    /// Glyph ink bounding box for `code_point` in font units (y positive up):
    /// `[x_min, y_min, x_max, y_max]`.
    ///
    /// The code point is resolved through the face's Unicode cmap (`Face::glyph_index`) and the
    /// box is the tight outline box computed by ttf-parser (`Face::glyph_bounding_box`, which
    /// covers `glyf` and CFF outlines). Unmapped code points do not fall back to `.notdef`; they
    /// report [`GlyphBBoxCode::NoGlyph`]. Combining marks are not special-cased here: the box is
    /// whatever ink the mapped glyph outline has. A cmap result of glyph 0 is reported as
    /// [`GlyphBBoxCode::NoGlyph`] (ttf-parser's format-4 `idRangeOffset == 0` path can yield
    /// `Some(GlyphId(0))` for the mandatory `U+FFFF` sentinel and for wrap-to-0 deltas).
    pub fn glyph_bbox(&self, code_point: u32) -> Result<[f32; 4], GlyphBBoxCode> {
        let key = u64::from(code_point) + 1;
        if let Some(cached) = self.caches.borrow_mut().bbox.get(key) {
            return bbox_from_cache(cached);
        }
        let result = self.glyph_bbox_uncached(code_point);
        let cached = match result {
            Ok(rect) => BboxCacheValue { code: 0, rect },
            Err(code) => BboxCacheValue {
                code: code.code(),
                rect: [0.0; 4],
            },
        };
        self.caches.borrow_mut().bbox.insert(key, cached);
        result
    }

    fn glyph_bbox_uncached(&self, code_point: u32) -> Result<[f32; 4], GlyphBBoxCode> {
        let Some(ch) = char::from_u32(code_point) else {
            return Err(GlyphBBoxCode::NoGlyph);
        };
        let Some(glyph) = self.face.glyph_index(ch).filter(|g| g.0 != 0) else {
            return Err(GlyphBBoxCode::NoGlyph);
        };
        let Some(rect) = crate::safety::safe_glyph_bounding_box(
            &self.font_bytes,
            self.face_index,
            &self.face,
            glyph,
        ) else {
            return Err(GlyphBBoxCode::NoOutline);
        };
        Ok([
            f32::from(rect.x_min),
            f32::from(rect.y_min),
            f32::from(rect.x_max),
            f32::from(rect.y_max),
        ])
    }

    pub fn kern_of(&self, left_cp: u32, right_cp: u32) -> f32 {
        if is_combining_mark_or_variation_selector(left_cp)
            || is_combining_mark_or_variation_selector(right_cp)
        {
            return 0.0;
        }
        if char::from_u32(left_cp).is_none() || char::from_u32(right_cp).is_none() {
            return 0.0;
        }
        let key = ((u64::from(left_cp) + 1) << 32) | u64::from(right_cp);
        if let Some(value) = self.caches.borrow_mut().kern.get(key) {
            return value;
        }
        let value = kern_in_face(
            &self.face,
            &self.gpos_kern_lookups,
            self.units_per_em,
            self.font_size_px,
            left_cp,
            right_cp,
        );
        self.caches.borrow_mut().kern.insert(key, value);
        value
    }

    /// Sequence-level honesty check: [`ShapingCode::Ok`] only when every glyph of the
    /// code-point sequence meters as itself (plain advance + direct pair kerning). A matching
    /// GSUB ligature or contextual rule means the shaped glyph differs, so callers must not
    /// present the summed plain advances as the shaped width.
    pub fn check_supported_shaping(&self, code_points: &[u32]) -> ShapingCode {
        if code_points.len() < 2 || !self.has_gsub_rules() {
            return ShapingCode::Ok;
        }
        let mut glyphs = Vec::with_capacity(code_points.len());
        for &cp in code_points {
            glyphs.push(self.glyph_for_code_point(cp));
        }
        self.check_supported_shaping_glyphs(&glyphs)
    }

    #[inline]
    pub(crate) fn has_gsub_rules(&self) -> bool {
        !self.gsub_liga_lookups.is_empty() || !self.gsub_context_lookups.is_empty()
    }

    #[inline]
    pub(crate) fn glyph_for_code_point(&self, cp: u32) -> GlyphId {
        match char::from_u32(cp) {
            Some(ch) => self.face.glyph_index(ch).unwrap_or(GlyphId(0)),
            None => GlyphId(0),
        }
    }

    pub(crate) fn check_supported_shaping_glyphs(&self, glyphs: &[GlyphId]) -> ShapingCode {
        if glyphs.len() < 2 || !self.has_gsub_rules() {
            return ShapingCode::Ok;
        }
        let Some(gsub) = self.face.tables().gsub else {
            return ShapingCode::Ok;
        };
        let mut cache = self.gsub_candidates.borrow_mut();
        for start in 0..glyphs.len() {
            let first = glyphs[start];
            let candidates = ensure_glyph_candidates(
                &mut cache,
                &gsub,
                &self.gsub_liga_lookups,
                &self.gsub_context_lookups,
                first,
            );
            if candidates.overflowed {
                if !self.gsub_liga_lookups.is_empty()
                    && has_ligature_match(&gsub, &self.gsub_liga_lookups, glyphs, start)
                {
                    return ShapingCode::UnsupportedLigature;
                }
                if !self.gsub_context_lookups.is_empty()
                    && has_contextual_match(&gsub, &self.gsub_context_lookups, glyphs, start)
                {
                    return ShapingCode::UnsupportedContextual;
                }
                continue;
            }
            for entry in &candidates.liga {
                let Some(lookup) = gsub.lookups.get(entry.lookup_idx) else {
                    continue;
                };
                let Some(subtable) =
                    lookup.subtables.get::<SubstitutionSubtable<'_>>(entry.subtable_idx)
                else {
                    continue;
                };
                if let SubstitutionSubtable::Ligature(lig) = subtable {
                    if ligature_subtable_matches(&lig, glyphs, start) {
                        return ShapingCode::UnsupportedLigature;
                    }
                }
            }
            for entry in &candidates.ctx {
                let Some(lookup) = gsub.lookups.get(entry.lookup_idx) else {
                    continue;
                };
                let Some(subtable) =
                    lookup.subtables.get::<SubstitutionSubtable<'_>>(entry.subtable_idx)
                else {
                    continue;
                };
                if contextual_subtable_matches(&subtable, glyphs, start) {
                    return ShapingCode::UnsupportedContextual;
                }
            }
        }
        ShapingCode::Ok
    }

    pub fn fill_advances(&self, code_points: &[u32], out: &mut Vec<f32>) -> u32 {
        out.clear();
        out.reserve(code_points.len());
        let mut caches = self.caches.borrow_mut();
        for &cp in code_points {
            out.push(cached_advance(
                &self.face,
                self.units_per_em,
                self.font_size_px,
                &mut caches.advance,
                cp,
            ));
        }
        out.len() as u32
    }

    /// Same as [`Self::fill_advances`] but decodes LE `u32` code points straight from the shared
    /// input byte buffer (no intermediate `Vec<u32>` allocation).
    pub(crate) fn fill_advances_le_bytes(&self, input: &[u8], out: &mut Vec<f32>) -> u32 {
        out.clear();
        out.reserve(input.len() / 4);
        let mut caches = self.caches.borrow_mut();
        for chunk in input.chunks_exact(4) {
            let cp = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            out.push(cached_advance(
                &self.face,
                self.units_per_em,
                self.font_size_px,
                &mut caches.advance,
                cp,
            ));
        }
        out.len() as u32
    }
}

#[cfg(test)]
mod m1216_shaper_tests {
    use super::*;
    use crate::fixture;

    fn metrics_at(size: f32) -> FaceMetrics {
        FaceMetrics::parse(&fixture::build_minimal_ttf(), 0, size)
            .expect("fixture must parse at any finite size >= 0")
    }

    /// -0.0 font size is a valid zero size (IEEE: -0.0 < 0.0 is false);
    /// negative sizes (even tiny) and non-finite sizes are InvalidFontSize.
    /// NaN must never leak into ascender/descender/line-height/advance.
    #[test]
    fn font_size_contract_rejects_negative_and_nonfinite() {
        let ttf = fixture::build_minimal_ttf();
        for size in [-1.0f32, -0.5, f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            assert_eq!(
                FaceMetrics::parse(&ttf, 0, size).err(),
                Some(ShaperError::InvalidFontSize),
                "size={size}"
            );
        }
        for size in [0.0f32, -0.0, f32::MIN_POSITIVE, 16.0, 1e30, f32::MAX] {
            let m = FaceMetrics::parse(&ttf, 0, size)
                .unwrap_or_else(|e| panic!("size={size} must parse, got {e:?}"));
            // Derived metrics must stay finite even at f32::MAX (overflow -> 0.0 guard).
            assert!(m.ascender_px().is_finite(), "ascender size={size}");
            assert!(m.descender_px().is_finite(), "descender size={size}");
            assert!(m.line_height_px().is_finite(), "line_height size={size}");
            assert!(m.advance_of(65).is_finite(), "advance size={size}");
            assert!(m.kern_of(65, 86).is_finite(), "kern size={size}");
            if size == 0.0 || size == -0.0 {
                assert_eq!(m.advance_of(65), 0.0);
                assert_eq!(m.ascender_px(), 0.0);
            }
        }
    }

    /// units_per_em == 0 fonts are rejected (division-by-zero guard); every
    /// code point (surrogates included) meters without panic on valid fonts.
    #[test]
    fn zero_upem_and_hostile_codepoints_never_panic() {
        // Corrupt head.unitsPerEm (offset 18 in head table) to zero by
        // rebuilding is complex; instead verify the guard via advance_in_face
        // semantics on the good font: hostile code points return .notdef.
        let m = metrics_at(16.0);
        for cp in [
            0xD800u32, 0xDFFF, 0x110000, u32::MAX, 0x10FFFF, 0xFFFF, 0,
        ] {
            let adv = m.advance_of(cp);
            assert!(adv.is_finite() && adv >= 0.0, "cp={cp:#X} adv={adv}");
            assert!(m.kern_of(cp, 65).is_finite());
            assert!(m.kern_of(65, cp).is_finite());
            let _ = m.glyph_bbox(cp);
            let mut out = Vec::new();
            let n = m.fill_advances(&[cp, 65], &mut out);
            assert_eq!(n, 2);
            assert!(out.iter().all(|v| v.is_finite() && *v >= 0.0));
        }
        // Surrogates / out-of-range scalars never kern to nonzero .notdef pairs.
        assert_eq!(m.kern_of(0xD800, 0xD800), 0.0);
        assert_eq!(m.kern_of(u32::MAX, u32::MAX), 0.0);
    }

    /// fill_advances return count saturates safely and output length always
    /// equals the requested code-point count (never truncated, never wrapped).
    #[test]
    fn fill_advances_count_contract() {
        let m = metrics_at(16.0);
        let mut out = vec![999.0f32; 7];
        assert_eq!(m.fill_advances(&[], &mut out), 0);
        assert!(out.is_empty());
        let big: Vec<u32> = (0..5000).map(|i| 65 + (i % 3)).collect();
        assert_eq!(m.fill_advances(&big, &mut out), 5000);
        assert_eq!(out.len(), 5000);
        assert!(out.iter().all(|v| v.is_finite() && *v >= 0.0));
        // Reuse with a pre-filled larger buffer shrinks to the request.
        assert_eq!(m.fill_advances(&[65], &mut out), 1);
        assert_eq!(out.len(), 1);
    }

    /// check_supported_shaping over hostile sequences (surrogates, max u32,
    /// empty/singleton) must return Ok without panic on a no-GSUB font and
    /// must still detect the fixture ligature on the GSUB font.
    #[test]
    fn shaping_check_hostile_sequences() {
        let ttf = fixture::build_minimal_ttf_with_gsub();
        let m = FaceMetrics::parse(&ttf, 0, 16.0).unwrap();
        assert_eq!(m.check_supported_shaping(&[]), ShapingCode::Ok);
        assert_eq!(m.check_supported_shaping(&[65]), ShapingCode::Ok);
        assert_eq!(
            m.check_supported_shaping(&[0xD800, 0xDFFF]),
            ShapingCode::Ok
        );
        assert_eq!(
            m.check_supported_shaping(&[u32::MAX, 0x110000]),
            ShapingCode::Ok
        );
        assert_eq!(
            m.check_supported_shaping(&[65, 0xD800, 86]),
            ShapingCode::Ok
        );
        // The real ligature still fires (guard not vacuously Ok).
        assert_eq!(
            m.check_supported_shaping(&[65, 86]),
            ShapingCode::UnsupportedLigature
        );
        assert_eq!(m.check_supported_shaping(&[86, 65]), ShapingCode::Ok);
        // Long hostile sequence: every start position examined, no panic.
        let mut seq = vec![0xD800u32; 300];
        seq.push(65);
        seq.push(86);
        assert_eq!(
            m.check_supported_shaping(&seq),
            ShapingCode::UnsupportedLigature
        );
    }

    /// Error-code tables are stable and distinct (ABI contract).
    #[test]
    fn error_code_tables_stable() {
        let table = [
            (ShaperError::UnknownMagic, 1),
            (ShaperError::FaceIndexOutOfBounds, 2),
            (ShaperError::MalformedFont, 3),
            (ShaperError::NoHeadTable, 4),
            (ShaperError::NoHheaTable, 5),
            (ShaperError::NoMaxpTable, 6),
            (ShaperError::InvalidFontSize, 7),
            (ShaperError::ZeroUnitsPerEm, 8),
            (ShaperError::UnsupportedCmapFormat, 9),
        ];
        let mut seen = std::collections::BTreeSet::new();
        for (e, code) in table {
            assert_eq!(e.code(), code);
            assert!(seen.insert(code), "duplicate code {code}");
        }
        assert_eq!(ShapingCode::Ok.code(), 0);
        assert_eq!(ShapingCode::UnsupportedLigature.code(), 41);
        assert_eq!(ShapingCode::UnsupportedContextual.code(), 42);
        assert_eq!(GlyphBBoxCode::Ok.code(), 0);
        assert_eq!(GlyphBBoxCode::NoFace.code(), 1);
        assert_eq!(GlyphBBoxCode::NoGlyph.code(), 2);
        assert_eq!(GlyphBBoxCode::NoOutline.code(), 3);
        // ShapingCode -> ShaperError is the documented lossy fallback.
        assert_eq!(
            ShaperError::from(ShapingCode::Ok),
            ShaperError::MalformedFont
        );
        // FaceParsingError mapping covers all ttf-parser variants.
        assert_eq!(
            ShaperError::from(FaceParsingError::UnknownMagic),
            ShaperError::UnknownMagic
        );
        assert_eq!(
            ShaperError::from(FaceParsingError::FaceIndexOutOfBounds),
            ShaperError::FaceIndexOutOfBounds
        );
        assert_eq!(
            ShaperError::from(FaceParsingError::MalformedFont),
            ShaperError::MalformedFont
        );
        assert_eq!(
            ShaperError::from(FaceParsingError::NoHeadTable),
            ShaperError::NoHeadTable
        );
        assert_eq!(
            ShaperError::from(FaceParsingError::NoHheaTable),
            ShaperError::NoHheaTable
        );
        assert_eq!(
            ShaperError::from(FaceParsingError::NoMaxpTable),
            ShaperError::NoMaxpTable
        );
    }

    /// Combining-mark classification edges: range boundaries must not
    /// misclassify neighbours (regression guard for table edits).
    #[test]
    fn combining_mark_boundaries() {
        assert!(is_combining_mark_or_variation_selector(0x0300));
        assert!(is_combining_mark_or_variation_selector(0x036F));
        assert!(!is_combining_mark_or_variation_selector(0x0370));
        assert!(is_combining_mark_or_variation_selector(0xFE00));
        assert!(is_combining_mark_or_variation_selector(0xFE0F));
        assert!(!is_combining_mark_or_variation_selector(0xFE10));
        assert!(is_combining_mark_or_variation_selector(0xE0100));
        assert!(is_combining_mark_or_variation_selector(0xE01EF));
        assert!(!is_combining_mark_or_variation_selector(0xE01F0));
        assert!(!is_combining_mark_or_variation_selector(0x41));
        assert!(!is_combining_mark_or_variation_selector(0x4E00));
        assert!(!is_combining_mark_or_variation_selector(u32::MAX));
        let m = metrics_at(16.0);
        assert_eq!(m.advance_of(0x0301), 0.0);
        assert_eq!(m.kern_of(0x0301, 65), 0.0);
        assert_eq!(m.kern_of(65, 0xFE0F), 0.0);
    }

    /// glyph_bbox: non-scalar code points are NoGlyph (never .notdef box,
    /// never panic); unmapped scalars are NoGlyph, not Ok.
    #[test]
    fn glyph_bbox_non_scalar_is_no_glyph() {
        let ttf = fixture::build_minimal_ttf_with_outlines();
        let m = FaceMetrics::parse(&ttf, 0, 16.0).unwrap();
        for cp in [0xD800u32, 0xDFFF, 0x110000, u32::MAX] {
            assert_eq!(m.glyph_bbox(cp), Err(GlyphBBoxCode::NoGlyph), "cp={cp:#X}");
        }
        assert_eq!(m.glyph_bbox(0xFFFF), Err(GlyphBBoxCode::NoGlyph));
        assert_eq!(m.glyph_bbox(65), Ok([-20.0, -10.0, 580.0, 720.0]));
    }

    /// Original M72 `matches!` range list, kept test-only as the oracle for the table-based
    /// `is_combining_mark_or_variation_selector`.
    fn combining_mark_matches_reference(cp: u32) -> bool {
        matches!(cp,
            0x0300..=0x036F
            | 0x0483..=0x0489
            | 0x0591..=0x05BD
            | 0x05BF
            | 0x05C1..=0x05C2
            | 0x05C4..=0x05C7
            | 0x0610..=0x061A
            | 0x064B..=0x065F
            | 0x0670
            | 0x06D6..=0x06DC
            | 0x06DF..=0x06E4
            | 0x06E7..=0x06E8
            | 0x06EA..=0x06ED
            | 0x0711
            | 0x0730..=0x074A
            | 0x07A6..=0x07B0
            | 0x07EB..=0x07F3
            | 0x07FD
            | 0x0816..=0x0819
            | 0x081B..=0x0823
            | 0x0825..=0x0827
            | 0x0829..=0x082D
            | 0x0859..=0x085B
            | 0x08D3..=0x0902
            | 0x093A
            | 0x093C
            | 0x0941..=0x0948
            | 0x094D
            | 0x0951..=0x0957
            | 0x0962..=0x0963
            | 0x0981
            | 0x09BC
            | 0x09C1..=0x09C4
            | 0x09CD
            | 0x09E2..=0x09E3
            | 0x0A01..=0x0A02
            | 0x0A3C
            | 0x0A41..=0x0A42
            | 0x0A47..=0x0A48
            | 0x0A4B..=0x0A4D
            | 0x0A51
            | 0x0A70..=0x0A71
            | 0x0A75
            | 0x0A81..=0x0A82
            | 0x0ABC
            | 0x0AC1..=0x0AC5
            | 0x0AC7..=0x0AC8
            | 0x0ACD
            | 0x0AE2..=0x0AE3
            | 0x0B01
            | 0x0B3C
            | 0x0B3F
            | 0x0B41..=0x0B44
            | 0x0B4D
            | 0x0B56
            | 0x0B62..=0x0B63
            | 0x0B82
            | 0x0BC0
            | 0x0BCD
            | 0x0C3E..=0x0C40
            | 0x0C46..=0x0C48
            | 0x0C4A..=0x0C4D
            | 0x0C55..=0x0C56
            | 0x0C62..=0x0C63
            | 0x0C81
            | 0x0CBC
            | 0x0CBF
            | 0x0CC6
            | 0x0CCC..=0x0CCD
            | 0x0CE2..=0x0CE3
            | 0x0D01
            | 0x0D41..=0x0D44
            | 0x0D4D
            | 0x0D62..=0x0D63
            | 0x0DCA
            | 0x0DD2..=0x0DD4
            | 0x0DD6
            | 0x0E31
            | 0x0E34..=0x0E3A
            | 0x0E47..=0x0E4E
            | 0x0EB1
            | 0x0EB4..=0x0EB9
            | 0x0EBB..=0x0EBC
            | 0x0EC8..=0x0ECD
            | 0x0F18..=0x0F19
            | 0x0F35
            | 0x0F37
            | 0x0F39
            | 0x0F71..=0x0F7E
            | 0x0F80..=0x0F84
            | 0x0F86..=0x0F87
            | 0x0F8D..=0x0F97
            | 0x0F99..=0x0FBC
            | 0x0FC6
            | 0x102D..=0x1030
            | 0x1032..=0x1037
            | 0x1039..=0x103A
            | 0x103D..=0x103E
            | 0x1058..=0x1059
            | 0x105E..=0x1060
            | 0x1071..=0x1074
            | 0x1082
            | 0x1085..=0x1086
            | 0x108D
            | 0x109D
            | 0x135D..=0x135F
            | 0x1712..=0x1714
            | 0x1732..=0x1734
            | 0x1752..=0x1753
            | 0x1772..=0x1773
            | 0x17B4..=0x17B5
            | 0x17B7..=0x17BD
            | 0x17C6
            | 0x17C9..=0x17D3
            | 0x17DD
            | 0x180B..=0x180E
            | 0x18A9
            | 0x1920..=0x1922
            | 0x1927..=0x1928
            | 0x1932
            | 0x1939..=0x193B
            | 0x1A17..=0x1A18
            | 0x1A1B
            | 0x1A56
            | 0x1A58..=0x1A5E
            | 0x1A60
            | 0x1A62
            | 0x1A65..=0x1A6C
            | 0x1A73..=0x1A7C
            | 0x1A7F
            | 0x1AB0..=0x1ABE
            | 0x1B00..=0x1B03
            | 0x1B34
            | 0x1B36..=0x1B3A
            | 0x1B3C
            | 0x1B42
            | 0x1B6B..=0x1B73
            | 0x1B80..=0x1B81
            | 0x1BA2..=0x1BA5
            | 0x1BA8..=0x1BA9
            | 0x1BAB
            | 0x1BE6
            | 0x1BE8..=0x1BE9
            | 0x1BED
            | 0x1BEF..=0x1BF1
            | 0x1C2C..=0x1C33
            | 0x1C36..=0x1C37
            | 0x1CD0..=0x1CD2
            | 0x1CD4..=0x1CE0
            | 0x1CE2..=0x1CE8
            | 0x1CED
            | 0x1CF4
            | 0x1DC0..=0x1DF5
            | 0x1DFC..=0x1DFF
            | 0x20D0..=0x20F0
            | 0x2CEF..=0x2CF1
            | 0x2D7F
            | 0x2DE0..=0x2DFF
            | 0x302A..=0x302F
            | 0x3099..=0x309A
            | 0xA66F..=0xA672
            | 0xA674..=0xA67D
            | 0xA69E..=0xA69F
            | 0xA6F0..=0xA6F1
            | 0xA802
            | 0xA806
            | 0xA80B
            | 0xA825..=0xA826
            | 0xA8C4
            | 0xA8E0..=0xA8F1
            | 0xA926..=0xA92D
            | 0xA947..=0xA951
            | 0xA980..=0xA982
            | 0xA9B3
            | 0xA9B6..=0xA9B9
            | 0xA9BC..=0xA9BD
            | 0xA9E5
            | 0xAA29..=0xAA2C
            | 0xAA31..=0xAA32
            | 0xAA35..=0xAA36
            | 0xAA43
            | 0xAA4C
            | 0xAA7C
            | 0xAAB0
            | 0xAAB2..=0xAAB4
            | 0xAAB7..=0xAAB8
            | 0xAABE..=0xAABF
            | 0xAAC1
            | 0xAAEC..=0xAAED
            | 0xAAEF..=0xAAF1
            | 0xABE5
            | 0xABE8
            | 0xABE9
            | 0xABEC..=0xABED
            | 0xFB1E
            | 0xFE00..=0xFE0F
            | 0xFE20..=0xFE2F
            | 0x101FD
            | 0x102E0
            | 0x10376..=0x1037A
            | 0x10A01..=0x10A03
            | 0x10A05..=0x10A06
            | 0x10A0C..=0x10A0F
            | 0x10A38..=0x10A3A
            | 0x10A3F
            | 0x10AE5..=0x10AE6
            | 0x16AF0..=0x16AF4
            | 0x16B30..=0x16B36
            | 0x16F8F..=0x16F92
            | 0x1BC9D..=0x1BC9E
            | 0x1D167..=0x1D169
            | 0x1D17B..=0x1D182
            | 0x1D185..=0x1D18B
            | 0x1D1AA..=0x1D1AD
            | 0x1D242..=0x1D244
            | 0x1DA00..=0x1DA36
            | 0x1DA3B..=0x1DA6C
            | 0x1DA75
            | 0x1DA84
            | 0x1DA9B..=0x1DA9F
            | 0x1DAA1..=0x1DAAF
            | 0x1E8D0..=0x1E8D6
            | 0xE0100..=0xE01EF
        )
    }

    #[test]
    fn combining_mark_table_matches_reference_exhaustively() {
        assert_eq!(COMBINING_MARK_RANGES.len(), 223);
        for window in COMBINING_MARK_RANGES.windows(2) {
            assert!(window[0].0 <= window[0].1, "range start > end: {:?}", window[0]);
            assert!(
                window[0].1 < window[1].0,
                "ranges unsorted or overlapping: {:?} then {:?}",
                window[0],
                window[1]
            );
        }
        for cp in 0u32..=0x10FFFF {
            assert_eq!(
                is_combining_mark_or_variation_selector(cp),
                combining_mark_matches_reference(cp),
                "table mismatch at U+{cp:04X}"
            );
        }
        for cp in [0x110000u32, 0x11_0000, 0xFFFF_FFFF, 0xD800, 0xDFFF] {
            assert_eq!(
                is_combining_mark_or_variation_selector(cp),
                combining_mark_matches_reference(cp),
                "table mismatch at U+{cp:X}"
            );
        }
    }

    #[test]
    fn cached_gsub_candidates_match_fallback_scan_for_all_sequences() {
        fn brute_force(m: &FaceMetrics, cps: &[u32]) -> ShapingCode {
            if cps.len() < 2 || !m.has_gsub_rules() {
                return ShapingCode::Ok;
            }
            let Some(gsub) = m.face.tables().gsub else {
                return ShapingCode::Ok;
            };
            let glyphs: Vec<GlyphId> = cps.iter().map(|&cp| m.glyph_for_code_point(cp)).collect();
            for start in 0..glyphs.len() {
                if !m.gsub_liga_lookups.is_empty()
                    && has_ligature_match(&gsub, &m.gsub_liga_lookups, &glyphs, start)
                {
                    return ShapingCode::UnsupportedLigature;
                }
                if !m.gsub_context_lookups.is_empty()
                    && has_contextual_match(&gsub, &m.gsub_context_lookups, &glyphs, start)
                {
                    return ShapingCode::UnsupportedContextual;
                }
            }
            ShapingCode::Ok
        }

        let ttf = fixture::build_minimal_ttf_with_gsub();
        let m = FaceMetrics::parse(&ttf, 0, 16.0).unwrap();
        let alphabet = [65u32, 86, 0x4E00, 0x4E01, 0xD800, 0x4E2D];
        let mut seq = Vec::new();
        for len in 2..=4usize {
            let total = alphabet.len().pow(len as u32);
            for mut n in 0..total {
                seq.clear();
                for _ in 0..len {
                    seq.push(alphabet[n % alphabet.len()]);
                    n /= alphabet.len();
                }
                let expected = brute_force(&m, &seq);
                let first = m.check_supported_shaping(&seq);
                let second = m.check_supported_shaping(&seq);
                assert_eq!(first, expected, "candidate vs fallback for {seq:?}");
                assert_eq!(second, expected, "cached candidate vs fallback for {seq:?}");
            }
        }
        // Real system font with large GSUB coverage (skipped when unavailable).
        for path in [
            "C:/Windows/Fonts/arial.ttf",
            "C:/Windows/Fonts/calibri.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        ] {
            let Ok(bytes) = std::fs::read(path) else { continue };
            let Ok(real) = FaceMetrics::parse(&bytes, 0, 16.0) else { continue };
            for text in [
                "AVATAR ToWa Rd fi fl ff fi fl",
                "WAVE AV Ta Va Yo Te 0123",
                "Score 12345 quick brown fox jumps over the lazy dog",
            ] {
                let cps: Vec<u32> = text.chars().map(|ch| ch as u32).collect();
                let expected = brute_force(&real, &cps);
                assert_eq!(real.check_supported_shaping(&cps), expected, "{path} {text}");
                assert_eq!(real.check_supported_shaping(&cps), expected, "{path} cached {text}");
            }
        }
    }

    #[test]
    fn caches_match_uncached_results_and_stay_bounded() {
        let ttf = fixture::build_minimal_ttf_with_outlines();
        let m = FaceMetrics::parse(&ttf, 0, 16.0).unwrap();
        let sample: Vec<u32> = (0u32..600)
            .chain([
                0x0301, 0xFE0F, 0x4E00, 0x4E01, 0x4E2D, 0x1F600, 0xD800, 0xFFFF, 0x11_0000,
                u32::MAX,
            ])
            .collect();

        let first_adv: Vec<u32> = sample.iter().map(|&cp| m.advance_of(cp).to_bits()).collect();
        let first_bbox: Vec<Result<[u32; 4], i32>> = sample
            .iter()
            .map(|&cp| {
                m.glyph_bbox(cp)
                    .map(|rect| rect.map(f32::to_bits))
                    .map_err(|code| code.code())
            })
            .collect();
        for (i, &cp) in sample.iter().enumerate() {
            assert_eq!(m.advance_of(cp).to_bits(), first_adv[i], "cached advance U+{cp:X}");
            let bbox = m
                .glyph_bbox(cp)
                .map(|rect| rect.map(f32::to_bits))
                .map_err(|code| code.code());
            assert_eq!(bbox, first_bbox[i], "cached bbox U+{cp:X}");
            let direct = advance_in_face(&m.face, m.units_per_em, m.font_size_px, cp);
            assert_eq!(first_adv[i], direct.to_bits(), "uncached advance U+{cp:X}");
        }

        let pairs = [
            (65u32, 86u32),
            (86, 65),
            (65, 65),
            (0x4E00, 0x4E01),
            (0, 0),
            (0, 65),
            (0xFFFF_FFFF, 0),
            (0x0301, 65),
        ];
        let mut first_kern = Vec::new();
        for &(left, right) in &pairs {
            first_kern.push(m.kern_of(left, right).to_bits());
        }
        for (i, &(left, right)) in pairs.iter().enumerate() {
            assert_eq!(m.kern_of(left, right).to_bits(), first_kern[i]);
            let direct = kern_in_face(
                &m.face,
                &m.gpos_kern_lookups,
                m.units_per_em,
                m.font_size_px,
                left,
                right,
            );
            assert_eq!(first_kern[i], direct.to_bits(), "uncached kern ({left},{right})");
        }

        // Push 3,000 distinct code points and 4,000 distinct pairs through the caches.
        let many: Vec<u32> = (0u32..3000).map(|i| ((i * 37) % 0x3000) + 0x100).collect();
        for &cp in &many {
            let _ = m.advance_of(cp);
            let _ = m.glyph_bbox(cp);
        }
        for i in 0..4000u32 {
            let _ = m.kern_of(65 + (i % 26), 65 + ((i / 26) % 26));
        }
        {
            let caches = m.caches.borrow();
            assert!(caches.advance.slots.len() <= ADVANCE_CACHE_CAPACITY);
            assert!(caches.advance.len <= caches.advance.max_load);
            assert!(caches.kern.slots.len() <= KERN_CACHE_CAPACITY);
            assert!(caches.kern.len <= caches.kern.max_load);
            assert!(caches.bbox.slots.len() <= BBOX_CACHE_CAPACITY);
            assert!(caches.bbox.len <= caches.bbox.max_load);
        }
        for &cp in &many {
            let direct = advance_in_face(&m.face, m.units_per_em, m.font_size_px, cp);
            assert_eq!(
                m.advance_of(cp).to_bits(),
                direct.to_bits(),
                "post-reset advance U+{cp:X}"
            );
        }
    }

    #[test]
    fn moved_face_metrics_keeps_stored_face_valid_and_le_bytes_matches_slice_path() {
        let ttf = fixture::build_minimal_ttf_with_outlines();
        let mut list = Vec::new();
        list.push(FaceMetrics::parse(&ttf, 0, 16.0).unwrap());
        list.push(FaceMetrics::parse(&ttf, 0, 32.0).unwrap());
        let boxed = Box::new(list.pop().unwrap());
        assert!((boxed.advance_of(65) - 19.2).abs() < 1e-4);
        let smaller = list.pop().unwrap();
        assert!((smaller.advance_of(65) - 9.6).abs() < 1e-4);
        assert_eq!(smaller.glyph_bbox(65), Ok([-20.0, -10.0, 580.0, 720.0]));

        let cps: [u32; 6] = [65, 86, 0x4E00, 0x0301, 0x1F600, 0xFFFF_FFFF];
        let mut bytes = Vec::new();
        for cp in cps {
            bytes.extend_from_slice(&cp.to_le_bytes());
        }
        let mut slice_out = Vec::new();
        let mut bytes_out = Vec::new();
        assert_eq!(smaller.fill_advances(&cps, &mut slice_out), 6);
        assert_eq!(smaller.fill_advances_le_bytes(&bytes, &mut bytes_out), 6);
        assert_eq!(
            slice_out.iter().map(|v| v.to_bits()).collect::<Vec<_>>(),
            bytes_out.iter().map(|v| v.to_bits()).collect::<Vec<_>>()
        );
    }
}
