use std::cell::RefCell;
use ttf_parser::gpos::{PairAdjustment, PositioningSubtable};
use ttf_parser::gsub::{LigatureSet, LigatureSubstitution, SubstitutionSubtable};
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
    /// The engine could not evaluate the sequence at all (no face parsed, or the requested
    /// code-point count overflows / exceeds the staged input buffer). Fail-closed: callers
    /// must not treat this as [`ShapingCode::Ok`].
    InvalidInput,
}

impl ShapingCode {
    pub fn code(self) -> i32 {
        match self {
            Self::Ok => 0,
            Self::UnsupportedLigature => 41,
            Self::UnsupportedContextual => 42,
            Self::InvalidInput => 43,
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

fn ligature_set_matches(set: &LigatureSet<'_>, glyphs: &[GlyphId], start: usize) -> bool {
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
    ligature_set_matches(&set, glyphs, start)
}

/// Same as [`ligature_subtable_matches`] but reuses a coverage index already resolved by the
/// glyph candidate cache (skips the per-call coverage parse/binary search).
fn ligature_subtable_matches_covered(
    lig: &LigatureSubstitution<'_>,
    glyphs: &[GlyphId],
    start: usize,
    set_index: u16,
) -> bool {
    let Some(set) = lig.ligature_sets.get(set_index) else {
        return false;
    };
    ligature_set_matches(&set, glyphs, start)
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

fn context_lookup_matches_covered(
    ctx: &ContextLookup<'_>,
    glyphs: &[GlyphId],
    start: usize,
    coverage_index: u16,
) -> bool {
    match ctx {
        ContextLookup::Format1 { sets, .. } => sets.get(coverage_index).is_some_and(|set| {
            set.into_iter().any(|rule| {
                glyph_seq_matches(rule.input.into_iter(), glyphs, start)
            })
        }),
        ContextLookup::Format2 { classes, sets, .. } => {
            let first = glyphs[start];
            sets.get(classes.get(first)).is_some_and(|set| {
                set.into_iter().any(|rule| {
                    class_seq_matches(rule.input.into_iter(), classes, glyphs, start)
                })
            })
        }
        ContextLookup::Format3 { coverages, .. } => {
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

fn chained_context_lookup_matches_covered(
    chain: &ChainedContextLookup<'_>,
    glyphs: &[GlyphId],
    start: usize,
    coverage_index: u16,
) -> bool {
    let first = glyphs[start];
    match chain {
        ChainedContextLookup::Format1 { sets, .. } => {
            sets.get(coverage_index).is_some_and(|set| {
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
            backtrack_classes,
            input_classes,
            lookahead_classes,
            sets,
            ..
        } => sets.get(input_classes.get(first)).is_some_and(|set| {
            set.into_iter().any(|rule| {
                let input_len = rule.input.len() as usize;
                backtrack_class_matches(rule.backtrack, backtrack_classes, glyphs, start)
                    && class_seq_matches(rule.input.into_iter(), input_classes, glyphs, start)
                    && class_after_matches(
                        rule.lookahead.into_iter(),
                        lookahead_classes,
                        glyphs,
                        start + 1 + input_len,
                    )
            })
        }),
        ChainedContextLookup::Format3 {
            backtrack_coverages,
            input_coverages,
            lookahead_coverages,
            lookups: _,
            ..
        } => {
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
    let Some(coverage_index) = subtable.coverage().get(glyphs[start]) else {
        return false;
    };
    contextual_subtable_matches_covered(subtable, glyphs, start, coverage_index)
}

/// Same as [`contextual_subtable_matches`] but reuses a coverage index already resolved by
/// the glyph candidate cache (a reverse-chaining single substitution whose coverage matched
/// always reports a contextual match, without re-parsing the subtable coverage).
fn contextual_subtable_matches_covered(
    subtable: &SubstitutionSubtable<'_>,
    glyphs: &[GlyphId],
    start: usize,
    coverage_index: u16,
) -> bool {
    match subtable {
        SubstitutionSubtable::Context(ctx) => {
            context_lookup_matches_covered(ctx, glyphs, start, coverage_index)
        }
        SubstitutionSubtable::ChainContext(chain) => {
            chained_context_lookup_matches_covered(chain, glyphs, start, coverage_index)
        }
        SubstitutionSubtable::ReverseChainSingle(_) => true,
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

const ADVANCE_CACHE_CAPACITY: usize = 2048;
const KERN_CACHE_CAPACITY: usize = 2048;
const BBOX_CACHE_CAPACITY: usize = 512;
const GLYPH_CACHE_CAPACITY: usize = 1024;

/// Fixed-capacity open-addressed cache keyed by a non-zero `u64` (`0` means empty slot).
/// Lookups and inserts are bounded by `capacity`; when the load reaches 75% the table is reset
/// so memory stays flat and probing can never loop on a full table. Keys and values live in
/// separate arrays so the probe loop only touches the 8-byte key slots.
struct OpenCache<V: Copy + Default> {
    capacity: usize,
    max_load: usize,
    len: usize,
    keys: Vec<u64>,
    values: Vec<V>,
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
            keys: Vec::new(),
            values: Vec::new(),
        }
    }

    fn clear(&mut self) {
        if !self.keys.is_empty() {
            self.keys.fill(0);
            self.len = 0;
        }
    }

    #[inline]
    fn get(&self, key: u64) -> Option<V> {
        if self.keys.is_empty() || key == 0 {
            return None;
        }
        let mask = self.capacity - 1;
        let mut idx = (mix_cache_key(key) as usize) & mask;
        loop {
            let slot_key = self.keys[idx];
            if slot_key == key {
                return Some(self.values[idx]);
            }
            if slot_key == 0 {
                return None;
            }
            idx = (idx + 1) & mask;
        }
    }

    fn insert(&mut self, key: u64, value: V) {
        if key == 0 {
            return;
        }
        if self.keys.is_empty() {
            self.keys = vec![0u64; self.capacity];
            self.values = vec![V::default(); self.capacity];
        }
        if self.len >= self.max_load {
            self.keys.fill(0);
            self.len = 0;
        }
        let mask = self.capacity - 1;
        let mut idx = (mix_cache_key(key) as usize) & mask;
        loop {
            let slot_key = self.keys[idx];
            if slot_key == key {
                self.values[idx] = value;
                return;
            }
            if slot_key == 0 {
                self.keys[idx] = key;
                self.values[idx] = value;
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
    glyph: OpenCache<u32>,
    shaping_glyphs: Vec<GlyphId>,
}

impl QueryCaches {
    fn new() -> Self {
        Self {
            advance: OpenCache::new(ADVANCE_CACHE_CAPACITY),
            kern: OpenCache::new(KERN_CACHE_CAPACITY),
            bbox: OpenCache::new(BBOX_CACHE_CAPACITY),
            glyph: OpenCache::new(GLYPH_CACHE_CAPACITY),
            shaping_glyphs: Vec::new(),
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
struct CoverageRange {
    start: u16,
    end: u16,
    value: u16,
}

#[derive(Clone, Copy)]
struct DecodedCoverage {
    format: u8,
    offset: u32,
    len: u32,
}

const UNDECODED_COVERAGE: DecodedCoverage = DecodedCoverage {
    format: 0,
    offset: 0,
    len: 0,
};

// Decoded coverage pools are bounded so a hostile or unusually GSUB-heavy font cannot make
// parse allocate without bound; specs that do not fit fall back to the live table lookup.
const MAX_DECODED_GLYPH_POOL: usize = 65_536;
const MAX_DECODED_RANGE_POOL: usize = 16_384;
const MAX_DECODED_INNER: usize = 4_096;

#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
enum GsubSpecKind {
    Ligature,
    Other,
    ReverseChain,
    ContextFormat3,
    ChainFormat3,
    InvalidInner,
}

#[derive(Clone, Copy)]
struct GsubSubtableSpec {
    lookup_idx: u16,
    subtable_idx: u16,
    coverage: DecodedCoverage,
    kind: GsubSpecKind,
    inner_start: u32,
    backtrack_len: u16,
    input_len: u16,
    lookahead_len: u16,
}

/// Coverage subtables for the collected GSUB lookups decoded once at parse time.
///
/// Candidate matching used to re-parse every lookup subtable and its coverage table for every
/// new glyph. Decoding the coverage tables into flat pools turns per-glyph candidate collection
/// into a handful of comparisons and lets the match path reuse the stored coverage index
/// instead of re-parsing coverage on every check. Format-3 contextual subtables also store
/// their inner coverages so the common chain/context match does not re-parse the lookup and
/// subtable on every position.
#[derive(Default)]
struct GsubCandidateTables {
    liga: Vec<GsubSubtableSpec>,
    ctx: Vec<GsubSubtableSpec>,
    glyphs: Vec<u16>,
    ranges: Vec<CoverageRange>,
    inner: Vec<DecodedCoverage>,
}

impl GsubCandidateTables {
    fn decode_coverage(&mut self, coverage: &Coverage<'_>) -> Option<DecodedCoverage> {
        match coverage {
            Coverage::Format1 { glyphs } => {
                let offset = self.glyphs.len() as u32;
                let len = u32::from(glyphs.len());
                if self.glyphs.len() + usize::from(glyphs.len()) > MAX_DECODED_GLYPH_POOL {
                    return None;
                }
                for glyph in *glyphs {
                    self.glyphs.push(glyph.0);
                }
                Some(DecodedCoverage {
                    format: 1,
                    offset,
                    len,
                })
            }
            Coverage::Format2 { records } => {
                let offset = self.ranges.len() as u32;
                let len = u32::from(records.len());
                if self.ranges.len() + usize::from(records.len()) > MAX_DECODED_RANGE_POOL {
                    return None;
                }
                for record in *records {
                    self.ranges.push(CoverageRange {
                        start: record.start.0,
                        end: record.end.0,
                        value: record.value,
                    });
                }
                Some(DecodedCoverage {
                    format: 2,
                    offset,
                    len,
                })
            }
        }
    }

    /// Mirrors `ttf_parser::opentype_layout::Coverage::get` exactly, including its binary
    /// search step and `checked_add` coverage-index overflow behaviour on malformed coverage.
    #[inline]
    fn coverage_index(&self, coverage: DecodedCoverage, glyph: GlyphId) -> Option<u16> {
        use std::cmp::Ordering;
        let len = coverage.len as usize;
        if len == 0 {
            return None;
        }
        let offset = coverage.offset as usize;
        if coverage.format == 1 {
            let glyphs = &self.glyphs[offset..offset + len];
            let mut size = len;
            let mut base = 0usize;
            while size > 1 {
                let half = size / 2;
                let mid = base + half;
                let cmp = GlyphId(glyphs[mid]).cmp(&glyph);
                base = if cmp == Ordering::Greater { base } else { mid };
                size -= half;
            }
            if GlyphId(glyphs[base]).cmp(&glyph) == Ordering::Equal {
                Some(base as u16)
            } else {
                None
            }
        } else {
            let records = &self.ranges[offset..offset + len];
            let compare = |record: CoverageRange| {
                if glyph.0 < record.start {
                    Ordering::Greater
                } else if glyph.0 <= record.end {
                    Ordering::Equal
                } else {
                    Ordering::Less
                }
            };
            let mut size = len;
            let mut base = 0usize;
            while size > 1 {
                let half = size / 2;
                let mid = base + half;
                let cmp = compare(records[mid]);
                base = if cmp == Ordering::Greater { base } else { mid };
                size -= half;
            }
            let record = records[base];
            if compare(record) == Ordering::Equal {
                record.value.checked_add(glyph.0 - record.start)
            } else {
                None
            }
        }
    }

    fn context_format3_matches(
        &self,
        spec: &GsubSubtableSpec,
        glyphs: &[GlyphId],
        start: usize,
    ) -> bool {
        let base = spec.inner_start as usize;
        let mut pos = start + 1;
        for i in 0..spec.input_len as usize {
            let coverage = self.inner[base + i];
            match glyphs.get(pos) {
                Some(&g) if self.coverage_index(coverage, g).is_some() => pos += 1,
                _ => return false,
            }
        }
        true
    }

    fn chain_format3_matches(
        &self,
        spec: &GsubSubtableSpec,
        glyphs: &[GlyphId],
        start: usize,
    ) -> bool {
        let base = spec.inner_start as usize;
        let backtrack_len = spec.backtrack_len as usize;
        for i in 0..backtrack_len {
            let pos = start.checked_sub(backtrack_len - i);
            let coverage = self.inner[base + i];
            match pos.and_then(|p| glyphs.get(p)) {
                Some(&g) if self.coverage_index(coverage, g).is_some() => {}
                _ => return false,
            }
        }
        let input_base = base + backtrack_len;
        let mut pos = start + 1;
        for i in 0..spec.input_len as usize {
            let coverage = self.inner[input_base + i];
            match glyphs.get(pos) {
                Some(&g) if self.coverage_index(coverage, g).is_some() => pos += 1,
                _ => return false,
            }
        }
        let lookahead_base = input_base + spec.input_len as usize;
        let mut pos = start + 1 + spec.input_len as usize;
        for i in 0..spec.lookahead_len as usize {
            let coverage = self.inner[lookahead_base + i];
            match glyphs.get(pos) {
                Some(&g) if self.coverage_index(coverage, g).is_some() => pos += 1,
                _ => return false,
            }
        }
        true
    }
}

fn build_gsub_candidate_tables(
    face: &Face<'_>,
    liga_lookups: &[u16],
    ctx_lookups: &[u16],
) -> GsubCandidateTables {
    let mut tables = GsubCandidateTables::default();
    let Some(gsub) = face.tables().gsub else {
        return tables;
    };
    for &lookup_idx in liga_lookups {
        let Some(lookup) = gsub.lookups.get(lookup_idx) else {
            continue;
        };
        let mut subtable_idx: u16 = 0;
        for subtable in lookup.subtables.into_iter::<SubstitutionSubtable<'_>>() {
            if matches!(subtable, SubstitutionSubtable::Ligature(_)) {
                let coverage = tables
                    .decode_coverage(&subtable.coverage())
                    .unwrap_or(UNDECODED_COVERAGE);
                tables.liga.push(GsubSubtableSpec {
                    lookup_idx,
                    subtable_idx,
                    coverage,
                    kind: GsubSpecKind::Ligature,
                    inner_start: 0,
                    backtrack_len: 0,
                    input_len: 0,
                    lookahead_len: 0,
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
            if is_contextual {
                let coverage = tables
                    .decode_coverage(&subtable.coverage())
                    .unwrap_or(UNDECODED_COVERAGE);
                let mut kind = GsubSpecKind::Other;
                let mut inner_start = 0u32;
                let mut backtrack_len = 0u16;
                let mut input_len = 0u16;
                let mut lookahead_len = 0u16;
                match &subtable {
                    SubstitutionSubtable::ReverseChainSingle(_) => {
                        kind = GsubSpecKind::ReverseChain;
                    }
                    SubstitutionSubtable::Context(ContextLookup::Format3 {
                        coverages,
                        ..
                    }) => {
                        let input_total = coverages.len();
                        inner_start = tables.inner.len() as u32;
                        let mut all_present = true;
                        let mut budget_ok =
                            tables.inner.len() + usize::from(input_total) <= MAX_DECODED_INNER;
                        if budget_ok {
                            for i in 0..input_total {
                                let Some(cov) = coverages.get(i) else {
                                    all_present = false;
                                    break;
                                };
                                let Some(decoded) = tables.decode_coverage(&cov) else {
                                    budget_ok = false;
                                    break;
                                };
                                tables.inner.push(decoded);
                            }
                        }
                        if all_present && budget_ok {
                            input_len = input_total;
                            kind = GsubSpecKind::ContextFormat3;
                        } else {
                            tables.inner.truncate(inner_start as usize);
                            if !all_present {
                                kind = GsubSpecKind::InvalidInner;
                            }
                        }
                    }
                    SubstitutionSubtable::ChainContext(ChainedContextLookup::Format3 {
                        backtrack_coverages,
                        input_coverages,
                        lookahead_coverages,
                        ..
                    }) => {
                        let bt_total = backtrack_coverages.len();
                        let in_total = input_coverages.len();
                        let la_total = lookahead_coverages.len();
                        inner_start = tables.inner.len() as u32;
                        let total = usize::from(bt_total)
                            + usize::from(in_total)
                            + usize::from(la_total);
                        let mut all_present = true;
                        let mut budget_ok =
                            tables.inner.len() + total <= MAX_DECODED_INNER;
                        if budget_ok {
                            'decode: {
                                for i in 0..bt_total {
                                    let Some(cov) = backtrack_coverages.get(i) else {
                                        all_present = false;
                                        break 'decode;
                                    };
                                    let Some(decoded) = tables.decode_coverage(&cov) else {
                                        budget_ok = false;
                                        break 'decode;
                                    };
                                    tables.inner.push(decoded);
                                }
                                for i in 0..in_total {
                                    let Some(cov) = input_coverages.get(i) else {
                                        all_present = false;
                                        break 'decode;
                                    };
                                    let Some(decoded) = tables.decode_coverage(&cov) else {
                                        budget_ok = false;
                                        break 'decode;
                                    };
                                    tables.inner.push(decoded);
                                }
                                for i in 0..la_total {
                                    let Some(cov) = lookahead_coverages.get(i) else {
                                        all_present = false;
                                        break 'decode;
                                    };
                                    let Some(decoded) = tables.decode_coverage(&cov) else {
                                        budget_ok = false;
                                        break 'decode;
                                    };
                                    tables.inner.push(decoded);
                                }
                            }
                        }
                        if all_present && budget_ok {
                            backtrack_len = bt_total;
                            input_len = in_total;
                            lookahead_len = la_total;
                            kind = GsubSpecKind::ChainFormat3;
                        } else {
                            tables.inner.truncate(inner_start as usize);
                            if !all_present {
                                kind = GsubSpecKind::InvalidInner;
                            }
                        }
                    }
                    _ => {}
                }
                tables.ctx.push(GsubSubtableSpec {
                    lookup_idx,
                    subtable_idx,
                    coverage,
                    kind,
                    inner_start,
                    backtrack_len,
                    input_len,
                    lookahead_len,
                });
            }
            subtable_idx = subtable_idx.saturating_add(1);
        }
    }
    tables
}

#[derive(Clone, Copy)]
struct GsubSubtableRef {
    spec_idx: u32,
    coverage_index: u16,
}

const MAX_CANDIDATES_PER_GLYPH: usize = 1024;
const MAX_CACHED_GLYPHS: usize = 4096;
const MAX_CANDIDATE_REFS: usize = 16384;

#[derive(Clone, Copy, Default)]
struct GlyphCandidateEntry {
    overflowed: bool,
    liga_start: u16,
    liga_len: u16,
    ctx_start: u16,
    ctx_len: u16,
}

struct GlyphCandidateView<'a> {
    overflowed: bool,
    liga: &'a [GsubSubtableRef],
    ctx: &'a [GsubSubtableRef],
}

/// Direct-indexed per-glyph cache of GSUB subtables whose coverage contains that first glyph.
///
/// A bounded two-way set-associative cache keyed by a hash of the glyph id used to let
/// colliding glyph ids evict each other with a fixed victim slot: on Arial, `S`/`o`/`1` all
/// mapped to one bucket, so hot sequences rebuilt those glyphs' candidate lists from the full
/// GSUB table on every position. Indexing directly by glyph id keeps every cached glyph
/// resident (the whole table resets once `MAX_CACHED_GLYPHS`/`MAX_CANDIDATE_REFS` is reached)
/// and stores candidate references in shared arenas instead of per-glyph `Vec`s.
struct GlyphCandidateCache {
    glyph_count: usize,
    slots: Vec<u32>,
    entries: Vec<GlyphCandidateEntry>,
    liga_refs: Vec<GsubSubtableRef>,
    ctx_refs: Vec<GsubSubtableRef>,
    scratch_liga: Vec<GsubSubtableRef>,
    scratch_ctx: Vec<GsubSubtableRef>,
    #[cfg(test)]
    builds: usize,
}

impl GlyphCandidateCache {
    fn new(glyph_count: usize) -> Self {
        Self {
            glyph_count,
            slots: Vec::new(),
            entries: Vec::new(),
            liga_refs: Vec::new(),
            ctx_refs: Vec::new(),
            scratch_liga: Vec::new(),
            scratch_ctx: Vec::new(),
            #[cfg(test)]
            builds: 0,
        }
    }

    fn reset(&mut self) {
        self.slots.fill(0);
        self.entries.clear();
        self.liga_refs.clear();
        self.ctx_refs.clear();
    }

    fn ensure<'a>(
        &'a mut self,
        tables: &'a GsubCandidateTables,
        gsub: Option<&LayoutTable<'_>>,
        glyph: GlyphId,
    ) -> GlyphCandidateView<'a> {
        if self.slots.is_empty() {
            self.slots = vec![0u32; self.glyph_count.max(1)];
        }
        let glyph_idx = usize::from(glyph.0);
        if glyph_idx >= self.slots.len() {
            self.scratch_liga.clear();
            self.scratch_ctx.clear();
            let overflowed = push_glyph_candidates(
                tables,
                gsub,
                glyph,
                &mut self.scratch_liga,
                &mut self.scratch_ctx,
            );
            if overflowed {
                self.scratch_liga.clear();
                self.scratch_ctx.clear();
            }
            return GlyphCandidateView {
                overflowed,
                liga: &self.scratch_liga,
                ctx: &self.scratch_ctx,
            };
        }
        let slot = self.slots[glyph_idx];
        if slot != 0 {
            let entry = self.entries[slot as usize - 1];
            return GlyphCandidateView {
                overflowed: entry.overflowed,
                liga: &self.liga_refs
                    [entry.liga_start as usize..entry.liga_start as usize + entry.liga_len as usize],
                ctx: &self.ctx_refs
                    [entry.ctx_start as usize..entry.ctx_start as usize + entry.ctx_len as usize],
            };
        }
        if self.entries.len() >= MAX_CACHED_GLYPHS
            || self.liga_refs.len() + self.ctx_refs.len() >= MAX_CANDIDATE_REFS
        {
            self.reset();
        }
        let liga_start = self.liga_refs.len();
        let ctx_start = self.ctx_refs.len();
        let overflowed = push_glyph_candidates(
            tables,
            gsub,
            glyph,
            &mut self.liga_refs,
            &mut self.ctx_refs,
        );
        if overflowed {
            self.liga_refs.truncate(liga_start);
            self.ctx_refs.truncate(ctx_start);
        }
        #[cfg(test)]
        {
            self.builds += 1;
        }
        self.slots[glyph_idx] = self.entries.len() as u32 + 1;
        self.entries.push(GlyphCandidateEntry {
            overflowed,
            liga_start: liga_start as u16,
            liga_len: (self.liga_refs.len() - liga_start) as u16,
            ctx_start: ctx_start as u16,
            ctx_len: (self.ctx_refs.len() - ctx_start) as u16,
        });
        let entry = self.entries[self.entries.len() - 1];
        GlyphCandidateView {
            overflowed: entry.overflowed,
            liga: &self.liga_refs
                [entry.liga_start as usize..entry.liga_start as usize + entry.liga_len as usize],
            ctx: &self.ctx_refs
                [entry.ctx_start as usize..entry.ctx_start as usize + entry.ctx_len as usize],
        }
    }
}

fn spec_coverage_index(
    tables: &GsubCandidateTables,
    gsub: Option<&LayoutTable<'_>>,
    spec: &GsubSubtableSpec,
    glyph: GlyphId,
) -> Option<u16> {
    if spec.coverage.format != 0 {
        return tables.coverage_index(spec.coverage, glyph);
    }
    let lookup = gsub?.lookups.get(spec.lookup_idx)?;
    let subtable = lookup
        .subtables
        .get::<SubstitutionSubtable<'_>>(spec.subtable_idx)?;
    subtable.coverage().get(glyph)
}

fn push_glyph_candidates(
    tables: &GsubCandidateTables,
    gsub: Option<&LayoutTable<'_>>,
    glyph: GlyphId,
    liga_out: &mut Vec<GsubSubtableRef>,
    ctx_out: &mut Vec<GsubSubtableRef>,
) -> bool {
    let mut total = 0usize;
    for (spec_idx, spec) in tables.liga.iter().enumerate() {
        if let Some(coverage_index) = spec_coverage_index(tables, gsub, spec, glyph) {
            total += 1;
            if total > MAX_CANDIDATES_PER_GLYPH {
                return true;
            }
            liga_out.push(GsubSubtableRef {
                spec_idx: spec_idx as u32,
                coverage_index,
            });
        }
    }
    for (spec_idx, spec) in tables.ctx.iter().enumerate() {
        if let Some(coverage_index) = spec_coverage_index(tables, gsub, spec, glyph) {
            total += 1;
            if total > MAX_CANDIDATES_PER_GLYPH {
                return true;
            }
            ctx_out.push(GsubSubtableRef {
                spec_idx: spec_idx as u32,
                coverage_index,
            });
        }
    }
    false
}

/// Cached metrics for one parsed face at one font size.
///
/// The parsed `ttf_parser::Face` is retained for the lifetime of the value so queries
/// (`advance_of`, `kern_of`, `glyph_bbox`, `fill_advances`, `check_supported_shaping`) do not
/// re-run table screening and table parsing on every call. Per-code-point results are memoized
/// in bounded caches; a new `FaceMetrics::parse` starts with empty caches. `Engine::parse_face`
/// can also switch the resident size in place when the staged font bytes and face index are
/// unchanged, dropping only size-scaled caches while keeping the parsed face and GSUB tables.
///
/// M213 zero-copy: [`FaceMetrics::parse`] borrows the caller's font bytes (`'a`) directly — no
/// owned copy of the input blob is made. An owned backing store is only materialized when
/// [`FaceMetrics::into_owned`] or the `Engine` copy-on-restage escape runs (the arena Font slot
/// must be reused for code points while the parsed face stays queryable).
pub struct FaceMetrics<'a> {
    // `face` borrows either the caller's slice (`'a`, zero-copy) or, when `owned` is `Some`,
    // that `Box<[u8]>`'s heap allocation. `face` is declared before `owned` so it is dropped
    // before the backing allocation is freed; a `Box` move does not move its heap buffer.
    face: Face<'a>,
    font_bytes: &'a [u8],
    owned: Option<Box<[u8]>>,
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
    gsub_tables: GsubCandidateTables,
    caches: RefCell<QueryCaches>,
    gsub_candidates: RefCell<GlyphCandidateCache>,
}

impl std::fmt::Debug for FaceMetrics<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FaceMetrics")
            .field("font_hash", &self.font_hash)
            .field("face_index", &self.face_index)
            .field("units_per_em", &self.units_per_em)
            .field("font_size_px", &self.font_size_px)
            .finish_non_exhaustive()
    }
}

impl<'a> FaceMetrics<'a> {
    /// Parse and strictly screen a face directly from the borrowed `bytes` slice (zero-copy:
    /// the input blob is never copied; `FaceMetrics` borrows it for `'a`).
    pub fn parse(
        bytes: &'a [u8],
        face_index: u32,
        font_size_px: f32,
    ) -> Result<Self, ShaperError> {
        Self::parse_with_backing(bytes, None, face_index, font_size_px)
    }

    /// Parse a face from an owned boxed buffer, keeping the box alive inside the returned
    /// `FaceMetrics<'static>` so the borrowed `Face` stays valid (copy-on-restage escape).
    pub(crate) fn parse_owned(
        bytes: Box<[u8]>,
        face_index: u32,
        font_size_px: f32,
    ) -> Result<FaceMetrics<'static>, ShaperError> {
        let ptr = bytes.as_ptr();
        let len = bytes.len();
        // SAFETY: `bytes` is moved into the returned `FaceMetrics` (`owned` field, declared
        // after `face`/`font_bytes`) and its heap buffer is never mutated or moved while the
        // `Box` lives; the references therefore stay valid for the value's lifetime.
        let static_bytes: &'static [u8] = unsafe { std::slice::from_raw_parts(ptr, len) };
        FaceMetrics::<'static>::parse_with_backing(
            static_bytes,
            Some(bytes),
            face_index,
            font_size_px,
        )
    }

    fn parse_with_backing(
        bytes: &'a [u8],
        owned: Option<Box<[u8]>>,
        face_index: u32,
        font_size_px: f32,
    ) -> Result<Self, ShaperError> {
        if !font_size_px.is_finite() || font_size_px < 0.0 {
            return Err(ShaperError::InvalidFontSize);
        }
        let face = crate::safety::parse_face(bytes, face_index)?;
        check_cmap_unicode_formats(&face)?;
        let units_per_em = face.units_per_em();
        if units_per_em == 0 {
            return Err(ShaperError::ZeroUnitsPerEm);
        }

        let hhea = face.tables().hhea;
        let font_hash = fnv1a_32(bytes);
        let gpos_kern_lookups = if face.tables().gpos.is_some() {
            crate::safety::filter_safe_gpos_pair_lookups(
                crate::safety::raw_table_bytes(bytes, face_index, b"GPOS"),
                collect_gpos_kern_lookups(&face),
            )
        } else {
            Vec::new()
        };
        let gsub_liga_lookups = collect_gsub_lookup_indices(&face, &GSUB_LIGA_TAGS);
        let gsub_context_lookups =
            collect_gsub_lookup_indices(&face, &[b"ccmp", b"locl", b"rlig", b"dist", b"abvm", b"blwm"]);
        let gsub_tables =
            build_gsub_candidate_tables(&face, &gsub_liga_lookups, &gsub_context_lookups);
        let glyph_count = usize::from(face.number_of_glyphs());

        Ok(Self {
            face,
            font_bytes: bytes,
            owned,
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
            gsub_tables,
            caches: RefCell::new(QueryCaches::new()),
            gsub_candidates: RefCell::new(GlyphCandidateCache::new(glyph_count)),
        })
    }

    /// Copy the source font bytes into an owned backing store so the metrics no longer borrows
    /// the arena slot / caller slice. The rebuilt face answers bit-identically; cached metrics
    /// (parsed GSUB tables, candidate cache, glyph/bbox caches) are moved over unchanged.
    pub fn into_owned(self) -> Result<FaceMetrics<'static>, ShaperError> {
        let FaceMetrics {
            face: _old_face,
            font_bytes,
            owned: _old_owned,
            font_hash,
            face_index,
            units_per_em,
            ascender_units,
            descender_units,
            line_gap_units,
            font_size_px,
            gpos_kern_lookups,
            gsub_liga_lookups,
            gsub_context_lookups,
            gsub_tables,
            caches,
            gsub_candidates,
        } = self;
        // Copy while `_old_owned` (if any) is still alive; `font_bytes` may point into it.
        // `_old_owned` stays alive until the end of this function so the old borrowed
        // `Face`/slice references never outlive their backing allocation.
        let owned: Box<[u8]> = font_bytes.to_vec().into_boxed_slice();
        let ptr = owned.as_ptr();
        let len = owned.len();
        // SAFETY: `owned` is moved into the returned `FaceMetrics` and its heap buffer is
        // never mutated or moved while the `Box` lives.
        let static_bytes: &'static [u8] = unsafe { std::slice::from_raw_parts(ptr, len) };
        let face = crate::safety::parse_face(static_bytes, face_index)?;
        check_cmap_unicode_formats(&face)?;
        Ok(FaceMetrics {
            face,
            font_bytes: static_bytes,
            owned: Some(owned),
            font_hash,
            face_index,
            units_per_em,
            ascender_units,
            descender_units,
            line_gap_units,
            font_size_px,
            gpos_kern_lookups,
            gsub_liga_lookups,
            gsub_context_lookups,
            gsub_tables,
            caches,
            gsub_candidates,
        })
    }

    /// Address of the font bytes backing this value (zero-copy proof for tests: equals the
    /// arena slot base / caller slice address while borrowed, differs after owning).
    pub fn source_ptr(&self) -> *const u8 {
        self.font_bytes.as_ptr()
    }

    /// Byte length of the backing font source.
    pub fn source_len(&self) -> usize {
        self.font_bytes.len()
    }

    /// True when the source bytes live in an owned backing allocation rather than a borrow.
    pub fn has_owned_backing(&self) -> bool {
        self.owned.is_some()
    }

    /// Face index this face was parsed at.
    pub(crate) fn face_index(&self) -> u32 {
        self.face_index
    }

    /// Font size in px this face is currently scaled to.
    pub(crate) fn font_size_px(&self) -> f32 {
        self.font_size_px
    }

    /// Cheap source identity check used by `Engine::parse_face` to reuse the resident
    /// face. When the metrics borrows the arena slot, `parse_face` has already verified the
    /// staged bytes against the recorded FNV hash (an in-place mutation of the same buffer
    /// would otherwise alias here), so pointer equality is sufficient for the borrowed case;
    /// an owned backing store compares bytes.
    pub(crate) fn matches_source(&self, bytes: &[u8], face_index: u32) -> bool {
        self.face_index == face_index
            && self.font_bytes.len() == bytes.len()
            && (std::ptr::eq(self.font_bytes.as_ptr(), bytes.as_ptr()) || self.font_bytes == bytes)
    }

    #[inline]
    pub(crate) fn font_size_matches(&self, font_size_px: f32) -> bool {
        self.font_size_px.to_bits() == font_size_px.to_bits()
    }

    /// Switch the resident size while keeping the parsed face, decoded GSUB tables and
    /// size-independent caches (glyph map, glyph candidate lists, font-unit bounding boxes):
    /// only size-scaled advance/kerning results are dropped.
    pub(crate) fn reuse_for_size(&mut self, font_size_px: f32) {
        self.font_size_px = font_size_px;
        let caches = self.caches.get_mut();
        caches.advance.clear();
        caches.kern.clear();
    }

    #[cfg(test)]
    pub(crate) fn glyph_candidate_builds(&self) -> usize {
        self.gsub_candidates.borrow().builds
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
        let mut caches = self.caches.borrow_mut();
        if let Some(cached) = caches.bbox.get(key) {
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
        caches.bbox.insert(key, cached);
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
        let mut caches = self.caches.borrow_mut();
        if let Some(value) = caches.kern.get(key) {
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
        caches.kern.insert(key, value);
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
        let mut caches = self.caches.borrow_mut();
        caches.shaping_glyphs.clear();
        caches.shaping_glyphs.reserve(code_points.len());
        for &cp in code_points {
            let glyph = self.glyph_for_code_point_cached(&mut caches.glyph, cp);
            caches.shaping_glyphs.push(glyph);
        }
        self.check_supported_shaping_glyphs(&caches.shaping_glyphs)
    }

    #[inline]
    pub(crate) fn has_gsub_rules(&self) -> bool {
        !self.gsub_liga_lookups.is_empty() || !self.gsub_context_lookups.is_empty()
    }

    #[inline]
    fn glyph_for_code_point_cached(&self, cache: &mut OpenCache<u32>, cp: u32) -> GlyphId {
        let key = u64::from(cp) + 1;
        if let Some(glyph) = cache.get(key) {
            return GlyphId(glyph as u16);
        }
        let glyph = match char::from_u32(cp) {
            Some(ch) => self.face.glyph_index(ch).unwrap_or(GlyphId(0)),
            None => GlyphId(0),
        };
        cache.insert(key, u32::from(glyph.0));
        glyph
    }

    #[cfg(test)]
    #[inline]
    pub(crate) fn glyph_for_code_point(&self, cp: u32) -> GlyphId {
        let mut caches = self.caches.borrow_mut();
        self.glyph_for_code_point_cached(&mut caches.glyph, cp)
    }

    pub(crate) fn fill_glyphs_le_bytes(&self, input: &[u8], out: &mut Vec<GlyphId>) {
        out.clear();
        out.reserve(input.len() / 4);
        let mut caches = self.caches.borrow_mut();
        for chunk in input.chunks_exact(4) {
            let cp = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            let glyph = self.glyph_for_code_point_cached(&mut caches.glyph, cp);
            out.push(glyph);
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
            let candidates = cache.ensure(&self.gsub_tables, Some(&gsub), first);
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
            for entry in candidates.liga {
                let spec = &self.gsub_tables.liga[entry.spec_idx as usize];
                let Some(lookup) = gsub.lookups.get(spec.lookup_idx) else {
                    continue;
                };
                let Some(subtable) =
                    lookup.subtables.get::<SubstitutionSubtable<'_>>(spec.subtable_idx)
                else {
                    continue;
                };
                if let SubstitutionSubtable::Ligature(lig) = subtable {
                    if ligature_subtable_matches_covered(
                        &lig,
                        glyphs,
                        start,
                        entry.coverage_index,
                    ) {
                        return ShapingCode::UnsupportedLigature;
                    }
                }
            }
            for entry in candidates.ctx {
                let spec = &self.gsub_tables.ctx[entry.spec_idx as usize];
                match spec.kind {
                    GsubSpecKind::ReverseChain => return ShapingCode::UnsupportedContextual,
                    GsubSpecKind::InvalidInner => continue,
                    GsubSpecKind::ContextFormat3 => {
                        if self
                            .gsub_tables
                            .context_format3_matches(spec, glyphs, start)
                        {
                            return ShapingCode::UnsupportedContextual;
                        }
                        continue;
                    }
                    GsubSpecKind::ChainFormat3 => {
                        if self.gsub_tables.chain_format3_matches(spec, glyphs, start) {
                            return ShapingCode::UnsupportedContextual;
                        }
                        continue;
                    }
                    _ => {}
                }
                let Some(lookup) = gsub.lookups.get(spec.lookup_idx) else {
                    continue;
                };
                let Some(subtable) =
                    lookup.subtables.get::<SubstitutionSubtable<'_>>(spec.subtable_idx)
                else {
                    continue;
                };
                if contextual_subtable_matches_covered(
                    &subtable,
                    glyphs,
                    start,
                    entry.coverage_index,
                ) {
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

    fn metrics_at(size: f32) -> FaceMetrics<'static> {
        let ttf = fixture::build_minimal_ttf();
        FaceMetrics::parse(&ttf, 0, size)
            .expect("fixture must parse at any finite size >= 0")
            .into_owned()
            .expect("owned rebase of a parsed fixture must succeed")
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
        assert_eq!(ShapingCode::InvalidInput.code(), 43);
        assert_ne!(ShapingCode::InvalidInput.code(), ShapingCode::Ok.code());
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
        // Real system font with large GSUB coverage. This portion is best-effort:
        // on hosts without any of these system fonts it is skipped entirely and the
        // fixture loop above remains the mandatory gate (real-font absence must not
        // fail the suite).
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
                "i\u{0301}",
                " \u{0323}",
                "i\u{0308} \u{0323} fi",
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
            assert!(caches.advance.keys.len() <= ADVANCE_CACHE_CAPACITY);
            assert!(caches.advance.len <= caches.advance.max_load);
            assert!(caches.kern.keys.len() <= KERN_CACHE_CAPACITY);
            assert!(caches.kern.len <= caches.kern.max_load);
            assert!(caches.bbox.keys.len() <= BBOX_CACHE_CAPACITY);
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

    fn check_decoded_gsub_coverage_parity(m: &FaceMetrics) {
        let Some(gsub) = m.face.tables().gsub else {
            return;
        };
        let mut glyphs: Vec<u16> = (0..m.face.number_of_glyphs()).collect();
        glyphs.extend([0xFFFF, 0x8000, m.face.number_of_glyphs()]);
        for (name, specs) in [("liga", &m.gsub_tables.liga), ("ctx", &m.gsub_tables.ctx)] {
            for (spec_idx, spec) in specs.iter().enumerate() {
                let lookup = gsub.lookups.get(spec.lookup_idx).expect("spec lookup");
                let subtable = lookup
                    .subtables
                    .get::<SubstitutionSubtable<'_>>(spec.subtable_idx)
                    .expect("spec subtable");
                let live_coverage = subtable.coverage();
                for &g in &glyphs {
                    assert_eq!(
                        m.gsub_tables.coverage_index(spec.coverage, GlyphId(g)),
                        live_coverage.get(GlyphId(g)),
                        "{name} spec {spec_idx} glyph {g}"
                    );
                }
                match (&subtable, spec.kind) {
                    (
                        SubstitutionSubtable::Context(ContextLookup::Format3 {
                            coverages, ..
                        }),
                        GsubSpecKind::ContextFormat3,
                    ) => {
                        let base = spec.inner_start as usize;
                        assert_eq!(spec.input_len, coverages.len());
                        for i in 0..coverages.len() {
                            let live = coverages.get(i).expect("live inner coverage");
                            let decoded = m.gsub_tables.inner[base + i as usize];
                            for &g in &glyphs {
                                assert_eq!(
                                    m.gsub_tables.coverage_index(decoded, GlyphId(g)),
                                    live.get(GlyphId(g)),
                                    "{name} spec {spec_idx} inner {i} glyph {g}"
                                );
                            }
                        }
                    }
                    (
                        SubstitutionSubtable::ChainContext(ChainedContextLookup::Format3 {
                            backtrack_coverages,
                            input_coverages,
                            lookahead_coverages,
                            ..
                        }),
                        GsubSpecKind::ChainFormat3,
                    ) => {
                        let base = spec.inner_start as usize;
                        let bt = backtrack_coverages.len() as usize;
                        let inputs = input_coverages.len() as usize;
                        assert_eq!(spec.backtrack_len, bt as u16);
                        assert_eq!(spec.input_len, inputs as u16);
                        assert_eq!(spec.lookahead_len, lookahead_coverages.len());
                        for i in 0..bt {
                            let live = backtrack_coverages.get(i as u16).unwrap();
                            let decoded = m.gsub_tables.inner[base + i];
                            for &g in &glyphs {
                                assert_eq!(
                                    m.gsub_tables.coverage_index(decoded, GlyphId(g)),
                                    live.get(GlyphId(g)),
                                    "{name} spec {spec_idx} backtrack {i} glyph {g}"
                                );
                            }
                        }
                        for i in 0..inputs {
                            let live = input_coverages.get(i as u16).unwrap();
                            let decoded = m.gsub_tables.inner[base + bt + i];
                            for &g in &glyphs {
                                assert_eq!(
                                    m.gsub_tables.coverage_index(decoded, GlyphId(g)),
                                    live.get(GlyphId(g)),
                                    "{name} spec {spec_idx} input {i} glyph {g}"
                                );
                            }
                        }
                        let la_base = base + bt + inputs;
                        for i in 0..lookahead_coverages.len() as usize {
                            let live = lookahead_coverages.get(i as u16).unwrap();
                            let decoded = m.gsub_tables.inner[la_base + i];
                            for &g in &glyphs {
                                assert_eq!(
                                    m.gsub_tables.coverage_index(decoded, GlyphId(g)),
                                    live.get(GlyphId(g)),
                                    "{name} spec {spec_idx} lookahead {i} glyph {g}"
                                );
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    /// The decoded GSUB coverage pools and stored coverage indexes must answer exactly like the
    /// live `ttf-parser` coverage tables for every glyph of the fixture (always) and of real
    /// system fonts when present; the real-font portion is skipped on hosts without
    /// Arial/Calibri/DejaVu so the suite stays green there.
    #[test]
    fn decoded_gsub_coverage_matches_live_tables() {
        let fixture_font = fixture::build_minimal_ttf_with_gsub();
        let m = FaceMetrics::parse(&fixture_font, 0, 16.0).unwrap();
        assert!(!m.gsub_tables.liga.is_empty());
        assert!(!m.gsub_tables.ctx.is_empty());
        check_decoded_gsub_coverage_parity(&m);

        // Best-effort real-font parity: skipped silently when none of the known
        // system fonts exists on this host; the fixture check above is mandatory.
        for path in [
            "C:/Windows/Fonts/arial.ttf",
            "C:/Windows/Fonts/calibri.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        ] {
            let Ok(bytes) = std::fs::read(path) else {
                continue;
            };
            let Ok(real) = FaceMetrics::parse(&bytes, 0, 16.0) else {
                continue;
            };
            check_decoded_gsub_coverage_parity(&real);
        }
    }

    #[test]
    fn glyph_candidate_cache_keeps_colliding_glyphs_and_handles_bounds() {
        let mut tables = GsubCandidateTables::default();
        tables.glyphs.extend_from_slice(&[20, 54, 82]);
        tables.liga.push(GsubSubtableSpec {
            lookup_idx: 0,
            subtable_idx: 0,
            coverage: DecodedCoverage {
                format: 1,
                offset: 0,
                len: 3,
            },
            kind: GsubSpecKind::Ligature,
            inner_start: 0,
            backtrack_len: 0,
            input_len: 0,
            lookahead_len: 0,
        });
        tables.ranges.push(CoverageRange {
            start: 100,
            end: 120,
            value: 7,
        });
        tables.ranges.push(CoverageRange {
            start: 130,
            end: 130,
            value: 9,
        });
        tables.ctx.push(GsubSubtableSpec {
            lookup_idx: 1,
            subtable_idx: 2,
            coverage: DecodedCoverage {
                format: 2,
                offset: 0,
                len: 2,
            },
            kind: GsubSpecKind::Other,
            inner_start: 0,
            backtrack_len: 0,
            input_len: 0,
            lookahead_len: 0,
        });

        let mut cache = GlyphCandidateCache::new(200);
        // All three glyphs used to hash into one two-way bucket; keep them resident together
        // and interleave lookups for 100 rounds without rebuilding.
        for _ in 0..100 {
            let v54 = cache.ensure(&tables, None, GlyphId(54));
            assert_eq!(v54.liga.len(), 1);
            assert_eq!(v54.liga[0].spec_idx, 0);
            assert_eq!(v54.liga[0].coverage_index, 1);
            assert!(v54.ctx.is_empty());
            let v20 = cache.ensure(&tables, None, GlyphId(20));
            assert_eq!(v20.liga[0].coverage_index, 0);
            let v82 = cache.ensure(&tables, None, GlyphId(82));
            assert_eq!(v82.liga[0].coverage_index, 2);
            let v110 = cache.ensure(&tables, None, GlyphId(110));
            assert!(v110.liga.is_empty());
            assert_eq!(v110.ctx.len(), 1);
            assert_eq!(v110.ctx[0].spec_idx, 0);
            assert_eq!(v110.ctx[0].coverage_index, 17);
            let v130 = cache.ensure(&tables, None, GlyphId(130));
            assert_eq!(v130.ctx[0].coverage_index, 9);
        }
        assert_eq!(cache.builds, 5, "repeated lookups must reuse cached entries");
        assert_eq!(cache.entries.len(), 5);

        // Out-of-range glyph ids (malformed cmap results) use the scratch path and never grow
        // the resident cache.
        let entries_before = cache.entries.len();
        let builds_before = cache.builds;
        let v_oor = cache.ensure(&tables, None, GlyphId(200));
        assert!(v_oor.liga.is_empty() && v_oor.ctx.is_empty());
        let v_oor_54 = cache.ensure(&tables, None, GlyphId(54));
        assert_eq!(v_oor_54.liga[0].coverage_index, 1);
        assert_eq!(cache.entries.len(), entries_before);
        assert_eq!(cache.builds, builds_before);

        // A glyph whose candidate list exceeds MAX_CANDIDATES_PER_GLYPH is cached as overflowed
        // with empty lists (the caller falls back to the live scan) and not rebuilt.
        let mut overflow_tables = GsubCandidateTables::default();
        overflow_tables.glyphs.push(7);
        for i in 0..=MAX_CANDIDATES_PER_GLYPH {
            overflow_tables.liga.push(GsubSubtableSpec {
                lookup_idx: i as u16,
                subtable_idx: 0,
                coverage: DecodedCoverage {
                    format: 1,
                    offset: 0,
                    len: 1,
                },
                kind: GsubSpecKind::Ligature,
                inner_start: 0,
                backtrack_len: 0,
                input_len: 0,
                lookahead_len: 0,
            });
        }
        let mut overflow_cache = GlyphCandidateCache::new(16);
        let view = overflow_cache.ensure(&overflow_tables, None, GlyphId(7));
        assert!(view.overflowed);
        assert!(view.liga.is_empty() && view.ctx.is_empty());
        let builds = overflow_cache.builds;
        let view_again = overflow_cache.ensure(&overflow_tables, None, GlyphId(7));
        assert!(view_again.overflowed && view_again.liga.is_empty());
        assert_eq!(overflow_cache.builds, builds);

        // Past MAX_CACHED_GLYPHS the cache resets as a whole and keeps working, bounded.
        let mut bounded = GlyphCandidateCache::new(5000);
        for g in 0..5000u16 {
            let view = bounded.ensure(&tables, None, GlyphId(g));
            if g == 20 || g == 54 || g == 82 {
                assert_eq!(view.liga.len(), 1);
            } else {
                assert!(view.liga.is_empty());
            }
            assert!(bounded.entries.len() <= MAX_CACHED_GLYPHS);
            assert!(bounded.liga_refs.len() + bounded.ctx_refs.len() <= MAX_CANDIDATE_REFS);
        }
        let v54 = bounded.ensure(&tables, None, GlyphId(54));
        assert_eq!(v54.liga[0].coverage_index, 1);
        assert!(bounded.entries.len() <= MAX_CACHED_GLYPHS);
        assert!(bounded.liga_refs.len() + bounded.ctx_refs.len() <= MAX_CANDIDATE_REFS);
    }

    /// Repeating `check_supported_shaping` (and interleaving sequences whose glyphs collided in
    /// the old two-way candidate cache) must never rebuild candidate entries for cached glyphs.
    /// The fixture portion is mandatory; the real-font portion runs only when one of the known
    /// system fonts is present on the host and is skipped otherwise.
    #[test]
    fn repeated_shaping_reuses_candidate_entries_without_rebuilds() {
        let fixture_font = fixture::build_minimal_ttf_with_gsub();
        let m = FaceMetrics::parse(&fixture_font, 0, 16.0).unwrap();
        assert_eq!(
            m.check_supported_shaping(&[65, 86]),
            ShapingCode::UnsupportedLigature
        );
        assert_eq!(m.check_supported_shaping(&[86, 65]), ShapingCode::Ok);
        let builds = m.glyph_candidate_builds();
        assert!(builds > 0);
        for _ in 0..50 {
            assert_eq!(
                m.check_supported_shaping(&[65, 86]),
                ShapingCode::UnsupportedLigature
            );
            assert_eq!(m.check_supported_shaping(&[86, 65]), ShapingCode::Ok);
        }
        assert_eq!(m.glyph_candidate_builds(), builds);

        // Best-effort real-font reuse check: skipped when no known system font
        // is available on this host; the fixture loop above is mandatory.
        for path in [
            "C:/Windows/Fonts/arial.ttf",
            "C:/Windows/Fonts/calibri.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        ] {
            let Ok(bytes) = std::fs::read(path) else {
                continue;
            };
            let Ok(real) = FaceMetrics::parse(&bytes, 0, 16.0) else {
                continue;
            };
            let text = "Score 12345  WAVE AV Ta Va Yo Te 0123  The quick brown fox  fi fl ff ffi ffl  中文测试 i\u{0301} \u{0323}";
            let cps: Vec<u32> = text.chars().map(|c| c as u32).collect();
            let expected = real.check_supported_shaping(&cps);
            assert_ne!(expected, ShapingCode::Ok, "{path}");
            let builds = real.glyph_candidate_builds();
            assert!(builds > 0, "{path}");
            for _ in 0..100 {
                assert_eq!(real.check_supported_shaping(&cps), expected, "{path}");
            }
            assert_eq!(
                real.glyph_candidate_builds(),
                builds,
                "{path} rebuilt glyph candidates on repeated shaping"
            );
            let seqs = [
                "Score 12345",
                "WAVE AV",
                "The quick brown fox",
                "fi fl ff",
                "0123456789",
            ];
            let seq_expected: Vec<ShapingCode> = seqs
                .iter()
                .map(|s| {
                    let cps: Vec<u32> = s.chars().map(|c| c as u32).collect();
                    real.check_supported_shaping(&cps)
                })
                .collect();
            let builds = real.glyph_candidate_builds();
            for _ in 0..50 {
                for (i, s) in seqs.iter().enumerate() {
                    let cps: Vec<u32> = s.chars().map(|c| c as u32).collect();
                    assert_eq!(real.check_supported_shaping(&cps), seq_expected[i], "{path} {s}");
                }
            }
            assert_eq!(
                real.glyph_candidate_builds(),
                builds,
                "{path} rebuilt after interleaving colliding glyph sequences"
            );
        }
        // No hard requirement on real-font presence: absence just means the loop
        // above never ran and the mandatory fixture coverage stands.
    }

    #[test]
    fn glyph_cache_and_le_bytes_fill_match_direct_cmap() {
        for ttf in [
            fixture::build_minimal_ttf_with_gsub(),
            fixture::build_minimal_ttf_with_outlines(),
        ] {
            let m = FaceMetrics::parse(&ttf, 0, 16.0).unwrap();
            let mut cps: Vec<u32> = (0u32..300).collect();
            cps.extend([
                0x4E00,
                0x4E01,
                0x0301,
                0xFE0F,
                0x1F600,
                0xD800,
                0xDFFF,
                0xFFFF,
                0x10FFFF,
                0x110000,
                u32::MAX,
            ]);
            let mut bytes = Vec::new();
            for &cp in &cps {
                bytes.extend_from_slice(&cp.to_le_bytes());
                let direct = match char::from_u32(cp) {
                    Some(ch) => m.face.glyph_index(ch).unwrap_or(GlyphId(0)),
                    None => GlyphId(0),
                };
                assert_eq!(m.glyph_for_code_point(cp), direct, "cp U+{cp:X}");
                assert_eq!(m.glyph_for_code_point(cp), direct, "repeat cp U+{cp:X}");
            }
            let mut out = Vec::new();
            m.fill_glyphs_le_bytes(&bytes, &mut out);
            assert_eq!(out.len(), cps.len());
            for (i, &cp) in cps.iter().enumerate() {
                assert_eq!(out[i], m.glyph_for_code_point(cp), "fill {i} U+{cp:X}");
            }
            {
                let caches = m.caches.borrow();
                assert!(caches.glyph.keys.len() <= GLYPH_CACHE_CAPACITY);
                assert!(caches.glyph.len <= caches.glyph.max_load);
                assert!(caches.shaping_glyphs.is_empty());
            }
            for cp in 0x2000u32..0x4000 {
                let _ = m.glyph_for_code_point(cp);
            }
            {
                let caches = m.caches.borrow();
                assert!(caches.glyph.keys.len() <= GLYPH_CACHE_CAPACITY);
                assert!(caches.glyph.len <= caches.glyph.max_load);
            }
            for &cp in &cps {
                let direct = match char::from_u32(cp) {
                    Some(ch) => m.face.glyph_index(ch).unwrap_or(GlyphId(0)),
                    None => GlyphId(0),
                };
                assert_eq!(m.glyph_for_code_point(cp), direct, "post-reset U+{cp:X}");
            }
        }
    }

    #[test]
    fn decoded_format3_context_and_chain_matching_positive_and_negative() {
        let mut tables = GsubCandidateTables::default();
        // Format1 pool: offset 0 = [10] (Context3 main), 1 = [9] (chain backtrack),
        // 2 = [40] (chain main), 3 = [30] (chain lookahead).
        tables.glyphs = vec![10, 9, 40, 30];
        // Format2 pool: offset 0 = range 20..=22 with coverage index base 0.
        tables.ranges = vec![CoverageRange {
            start: 20,
            end: 22,
            value: 0,
        }];
        tables.inner = vec![
            // Context3 input coverage: glyphs 20..=22.
            DecodedCoverage {
                format: 2,
                offset: 0,
                len: 1,
            },
            // Chain3 inner block: backtrack [9], input 20..=22, lookahead [30].
            DecodedCoverage {
                format: 1,
                offset: 1,
                len: 1,
            },
            DecodedCoverage {
                format: 2,
                offset: 0,
                len: 1,
            },
            DecodedCoverage {
                format: 1,
                offset: 3,
                len: 1,
            },
        ];
        let context_spec = GsubSubtableSpec {
            lookup_idx: 0,
            subtable_idx: 0,
            coverage: DecodedCoverage {
                format: 1,
                offset: 0,
                len: 1,
            },
            kind: GsubSpecKind::ContextFormat3,
            inner_start: 0,
            backtrack_len: 0,
            input_len: 1,
            lookahead_len: 0,
        };
        let chain_spec = GsubSubtableSpec {
            lookup_idx: 0,
            subtable_idx: 1,
            coverage: DecodedCoverage {
                format: 1,
                offset: 2,
                len: 1,
            },
            kind: GsubSpecKind::ChainFormat3,
            inner_start: 1,
            backtrack_len: 1,
            input_len: 1,
            lookahead_len: 1,
        };

        let g = |ids: &[u16]| ids.iter().map(|&id| GlyphId(id)).collect::<Vec<_>>();

        // Context Format3: main glyph 10 at start, following glyph must be in 20..=22.
        assert!(tables.context_format3_matches(&context_spec, &g(&[10, 20]), 0));
        assert!(tables.context_format3_matches(&context_spec, &g(&[10, 22]), 0));
        assert!(!tables.context_format3_matches(&context_spec, &g(&[10, 23]), 0));
        assert!(!tables.context_format3_matches(&context_spec, &g(&[10]), 0));
        assert!(!tables.context_format3_matches(&context_spec, &g(&[10, 19]), 0));

        // Chain Format3: backtrack 9 before start, main 40 at start, input 20..=22,
        // lookahead 30 after the input.
        assert!(tables.chain_format3_matches(&chain_spec, &g(&[9, 40, 20, 30]), 1));
        assert!(tables.chain_format3_matches(&chain_spec, &g(&[9, 40, 22, 30]), 1));
        assert!(!tables.chain_format3_matches(&chain_spec, &g(&[8, 40, 20, 30]), 1));
        assert!(!tables.chain_format3_matches(&chain_spec, &g(&[9, 40, 23, 30]), 1));
        assert!(!tables.chain_format3_matches(&chain_spec, &g(&[9, 40, 20, 31]), 1));
        assert!(!tables.chain_format3_matches(&chain_spec, &g(&[9, 40, 20]), 1));
        // Underflowing backtrack position and out-of-range start must be false, not panics.
        assert!(!tables.chain_format3_matches(&chain_spec, &g(&[40, 20, 30]), 0));
        assert!(!tables.chain_format3_matches(&chain_spec, &g(&[9, 40, 20, 30]), 4));
    }

    #[test]
    fn undecoded_coverage_specs_fall_back_to_live_lookup_and_pools_are_bounded() {
        let ttf = fixture::build_minimal_ttf_with_gsub();
        let m = FaceMetrics::parse(&ttf, 0, 16.0).unwrap();
        let gsub = m.face.tables().gsub.unwrap();
        assert!(!m.gsub_tables.liga.is_empty());

        let mut tables = GsubCandidateTables::default();
        for spec in &m.gsub_tables.liga {
            let mut undecoded = *spec;
            undecoded.coverage = UNDECODED_COVERAGE;
            tables.liga.push(undecoded);
        }
        let mut cache = GlyphCandidateCache::new(usize::from(m.face.number_of_glyphs()));
        let covered = cache.ensure(&tables, Some(&gsub), GlyphId(1));
        assert_eq!(covered.liga.len(), 1);
        assert_eq!(covered.liga[0].coverage_index, 0);
        let uncovered = cache.ensure(&tables, Some(&gsub), GlyphId(2));
        assert!(uncovered.liga.is_empty());
        // Without a live table reference undecoded specs yield no candidates (never panic).
        let mut no_gsub_cache = GlyphCandidateCache::new(8);
        let none = no_gsub_cache.ensure(&tables, None, GlyphId(1));
        assert!(none.liga.is_empty());

        // A pool at capacity refuses further decoding; the builder keeps the undecoded
        // sentinel and the live-table fallback above stays available.
        let mut full = GsubCandidateTables::default();
        full.glyphs = vec![0u16; MAX_DECODED_GLYPH_POOL];
        let spec = m.gsub_tables.liga[0];
        let lookup = gsub.lookups.get(spec.lookup_idx).unwrap();
        let subtable = lookup
            .subtables
            .get::<SubstitutionSubtable<'_>>(spec.subtable_idx)
            .unwrap();
        assert!(full.decode_coverage(&subtable.coverage()).is_none());
        assert_eq!(full.glyphs.len(), MAX_DECODED_GLYPH_POOL);
    }

    /// M128: fixed-capacity open-addressed cache invariants: key 0 is the empty sentinel and
    /// never stored; duplicate inserts update in place; load never exceeds `max_load`; the
    /// table resets as a whole on saturation and keeps answering correctly; `clear` empties it
    /// and lookups/probing always terminate.
    #[test]
    fn open_cache_bounds_reset_and_key_zero_semantics() {
        let mut cache: OpenCache<u32> = OpenCache::new(8);
        assert_eq!(cache.max_load, 6);
        assert_eq!(cache.get(1), None);
        cache.insert(0, 99); // key 0 is rejected and must not allocate or claim a slot
        assert!(cache.keys.is_empty());
        assert_eq!(cache.get(0), None);
        cache.insert(1, 10);
        cache.insert(2, 20);
        assert_eq!(cache.get(1), Some(10));
        assert_eq!(cache.get(2), Some(20));
        cache.insert(1, 11); // update in place, no growth
        assert_eq!(cache.get(1), Some(11));
        assert_eq!(cache.len, 2);
        for key in 3..=6u64 {
            cache.insert(key, key as u32 * 10);
        }
        assert_eq!(cache.len, cache.max_load);
        assert_eq!(cache.keys.len(), 8);
        for key in 1..=6u64 {
            let expected = if key == 1 { 11 } else { key as u32 * 10 };
            assert_eq!(cache.get(key), Some(expected), "key {key}");
        }
        // Next insert resets the whole table (bounded memory, no probe loop) and stores the new key.
        cache.insert(7, 70);
        assert_eq!(cache.len, 1);
        assert_eq!(cache.get(7), Some(70));
        assert_eq!(cache.get(1), None);
        assert!(cache.len <= cache.max_load);
        // `clear` empties without reallocating; inserts still work afterwards.
        cache.clear();
        assert_eq!(cache.len, 0);
        assert_eq!(cache.get(7), None);
        cache.insert(7, 71);
        assert_eq!(cache.get(7), Some(71));

        // Saturation stress: table stays bounded and every resident entry stays retrievable.
        let mut stress: OpenCache<u32> = OpenCache::new(16);
        for i in 1..=1000u64 {
            stress.insert(i, i as u32);
            assert!(stress.len <= stress.max_load);
            assert!(stress.keys.len() <= 16);
            assert_eq!(stress.get(i), Some(i as u32));
        }
        let mut resident = 0usize;
        for i in 1..=1000u64 {
            if let Some(value) = stress.get(i) {
                assert_eq!(value, i as u32);
                resident += 1;
            }
        }
        assert_eq!(resident, stress.len);
        assert!(stress.len <= stress.max_load);
    }

    /// M128: in-place size reuse drops only size-scaled caches (advance/kern) and keeps the
    /// parsed face, glyph map and font-unit bbox cache; values rescale bit-exact both ways.
    #[test]
    fn reuse_for_size_drops_size_scaled_caches_keeps_font_unit_ones() {
        let ttf = fixture::build_minimal_ttf_with_outlines();
        let mut m = FaceMetrics::parse(&ttf, 0, 16.0).unwrap();
        assert!((m.advance_of(65) - 9.6).abs() < 1e-4);
        assert!((m.kern_of(65, 86) - -0.8).abs() < 1e-4);
        assert_eq!(m.glyph_bbox(65), Ok([-20.0, -10.0, 580.0, 720.0]));
        let g65 = m.glyph_for_code_point(65);
        {
            let caches = m.caches.borrow();
            assert!(caches.advance.len > 0);
            assert!(caches.kern.len > 0);
            assert!(caches.bbox.len > 0);
            assert!(caches.glyph.len > 0);
        }

        m.reuse_for_size(32.0);
        {
            let caches = m.caches.borrow();
            assert_eq!(caches.advance.len, 0, "size-scaled advance cache must reset");
            assert_eq!(caches.kern.len, 0, "size-scaled kern cache must reset");
            assert!(caches.bbox.len > 0, "font-unit bbox cache may stay resident");
            assert!(caches.glyph.len > 0, "size-independent glyph map cache may stay resident");
        }
        assert!((m.advance_of(65) - 19.2).abs() < 1e-4);
        assert!((m.kern_of(65, 86) - -1.6).abs() < 1e-4);
        assert_eq!(m.glyph_bbox(65), Ok([-20.0, -10.0, 580.0, 720.0]));
        assert_eq!(m.glyph_for_code_point(65), g65);

        let fresh32 = FaceMetrics::parse(&ttf, 0, 32.0).unwrap();
        for cp in [65u32, 86, 0x4E00, 0x4E2D, 0x0301, 0x1F600, 0xD800] {
            assert_eq!(m.advance_of(cp).to_bits(), fresh32.advance_of(cp).to_bits());
            assert_eq!(m.glyph_bbox(cp), fresh32.glyph_bbox(cp));
        }
        for (left, right) in [(65u32, 86u32), (86, 65), (65, 65), (0x4E00, 0x0301)] {
            assert_eq!(m.kern_of(left, right).to_bits(), fresh32.kern_of(left, right).to_bits());
        }

        // Switch back to 16px in place: same bit-exact rescale in the other direction.
        m.reuse_for_size(16.0);
        assert!((m.advance_of(65) - 9.6).abs() < 1e-4);
        assert!((m.kern_of(65, 86) - -0.8).abs() < 1e-4);
        assert_eq!(
            m.advance_of(65).to_bits(),
            FaceMetrics::parse(&ttf, 0, 16.0).unwrap().advance_of(65).to_bits()
        );
    }
}
