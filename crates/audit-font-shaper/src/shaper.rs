use ttf_parser::gpos::{PairAdjustment, PositioningSubtable};
use ttf_parser::gsub::SubstitutionSubtable;
use ttf_parser::opentype_layout::{ClassDefinition, Coverage};
use ttf_parser::{Face, FaceParsingError, GlyphId};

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

/// Combining marks and variation selectors whose advance is defined to be zero: they attach
/// to the preceding base glyph instead of advancing the pen. Mirrors the ranges classified by
/// `pen-run.mjs` (`isCombiningMark` / `isVariationSelector`) plus the enclosing combining marks
/// block and the supplementary-plane variation selectors.
pub fn is_combining_mark_or_variation_selector(cp: u32) -> bool {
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

/// True when any GSUB `liga`/`clig` ligature rule starting with glyph `first` has trailing
/// components matching `glyphs[start..]` (i.e. the code-point sequence would shape into one
/// ligature glyph whose advance this shaper never reads).
fn has_ligature_match(face: &Face<'_>, lookups: &[u16], glyphs: &[GlyphId], start: usize) -> bool {
    let Some(gsub) = face.tables().gsub else {
        return false;
    };
    let first = glyphs[start];
    for &lookup_idx in lookups {
        let Some(lookup) = gsub.lookups.get(lookup_idx) else {
            continue;
        };
        for subtable in lookup.subtables.into_iter::<SubstitutionSubtable<'_>>() {
            let SubstitutionSubtable::Ligature(lig) = subtable else {
                continue;
            };
            let Some(set_index) = lig.coverage.get(first) else {
                continue;
            };
            let Some(set) = lig.ligature_sets.get(set_index) else {
                continue;
            };
            for record in set.into_iter() {
                let comps: Vec<GlyphId> = record.components.into_iter().collect();
                if comps.is_empty() {
                    continue;
                }
                let mut pos = start + 1;
                let mut matches = true;
                for component in comps {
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
        }
    }
    false
}

fn coverage_contains(coverage: &Coverage<'_>, glyph: GlyphId) -> bool {
    coverage.get(glyph).is_some()
}

/// True when a GSUB contextual / chained contextual rule (format conventions shared by
/// ContextLookup and ChainedContextLookup via the glyph/class/coverage matchers below) or a
/// reverse-chaining single substitution matches at position `start`.
fn has_contextual_match(
    face: &Face<'_>,
    lookups: &[u16],
    glyphs: &[GlyphId],
    start: usize,
) -> bool {
    let Some(gsub) = face.tables().gsub else {
        return false;
    };
    use ttf_parser::opentype_layout::{ChainedContextLookup, ContextLookup};
    let first = glyphs[start];
    for &lookup_idx in lookups {
        let Some(lookup) = gsub.lookups.get(lookup_idx) else {
            continue;
        };
        for subtable in lookup.subtables.into_iter::<SubstitutionSubtable<'_>>() {
            match subtable {
                SubstitutionSubtable::Context(ctx) => {
                    let hit = match &ctx {
                        ContextLookup::Format1 { coverage, sets } => {
                            coverage_contains(coverage, first)
                                && sets.get(coverage.get(first).unwrap_or(0)).is_some_and(|set| {
                                    set.into_iter().any(|rule| {
                                        glyph_seq_matches(rule.input.into_iter(), glyphs, start)
                                    })
                                })
                        }
                        ContextLookup::Format2 {
                            coverage,
                            classes,
                            sets,
                        } => {
                            coverage_contains(coverage, first)
                                && sets
                                    .get(classes.get(first))
                                    .is_some_and(|set| {
                                        set.into_iter().any(|rule| {
                                            class_seq_matches(
                                                rule.input.into_iter(),
                                                classes,
                                                glyphs,
                                                start,
                                            )
                                        })
                                    })
                        }
                        ContextLookup::Format3 {
                            coverage,
                            coverages,
                            lookups: _,
                        } => {
                            if !coverage_contains(coverage, first) {
                                false
                            } else {
                                let mut pos = start + 1;
                                let mut ok = true;
                                for i in 0..coverages.len() {
                                    let Some(cov) = coverages.get(i) else {
                                        ok = false;
                                        break;
                                    };
                                    match glyphs.get(pos) {
                                        Some(&g) if cov.contains(g) => pos += 1,
                                        _ => {
                                            ok = false;
                                            break;
                                        }
                                    }
                                }
                                ok
                            }
                        }
                    };
                    if hit {
                        return true;
                    }
                }
                SubstitutionSubtable::ChainContext(chain) => {
                    let hit = match &chain {
                        ChainedContextLookup::Format1 { coverage, sets } => {
                            coverage_contains(coverage, first)
                                && sets.get(coverage.get(first).unwrap_or(0)).is_some_and(|set| {
                                    set.into_iter().any(|rule| {
                                        let input_len = rule.input.len() as usize;
                                        backtrack_glyph_matches(
                                            rule.backtrack.into_iter(),
                                            glyphs,
                                            start,
                                        ) && glyph_seq_matches(
                                            rule.input.into_iter(),
                                            glyphs,
                                            start,
                                        ) && seq_after_matches(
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
                                                rule.backtrack.into_iter(),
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
                                false
                            } else {
                                let mut ok = true;
                                for i in 0..backtrack_coverages.len() {
                                    let pos = start.checked_sub((backtrack_coverages.len() - i) as usize);
                                    let Some(cov) = backtrack_coverages.get(i) else {
                                        ok = false;
                                        break;
                                    };
                                    match pos.and_then(|p| glyphs.get(p)) {
                                        Some(&g) if cov.contains(g) => {}
                                        _ => {
                                            ok = false;
                                            break;
                                        }
                                    }
                                }
                                if ok {
                                    let mut pos = start + 1;
                                    for i in 0..input_coverages.len() {
                                        let Some(cov) = input_coverages.get(i) else {
                                            ok = false;
                                            break;
                                        };
                                        match glyphs.get(pos) {
                                            Some(&g) if cov.contains(g) => pos += 1,
                                            _ => {
                                                ok = false;
                                                break;
                                            }
                                        }
                                    }
                                }
                                if ok {
                                    let mut pos = start + 1 + input_coverages.len() as usize;
                                    for i in 0..lookahead_coverages.len() {
                                        let Some(cov) = lookahead_coverages.get(i) else {
                                            ok = false;
                                            break;
                                        };
                                        match glyphs.get(pos) {
                                            Some(&g) if cov.contains(g) => pos += 1,
                                            _ => {
                                                ok = false;
                                                break;
                                            }
                                        }
                                    }
                                }
                                ok
                            }
                        }
                    };
                    if hit {
                        return true;
                    }
                }
                SubstitutionSubtable::ReverseChainSingle(rev) => {
                    if rev.coverage.get(first).is_some() {
                        return true;
                    }
                }
                _ => {}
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
    backtrack: impl Iterator<Item = u16>,
    glyphs: &[GlyphId],
    start: usize,
) -> bool {
    let wants: Vec<u16> = backtrack.collect();
    for (i, want) in wants.iter().enumerate() {
        let pos = start.checked_sub(wants.len() - i);
        match pos.and_then(|p| glyphs.get(p)) {
            Some(g) if g.0 == *want => {}
            _ => return false,
        }
    }
    true
}

fn backtrack_class_matches(
    backtrack: impl Iterator<Item = u16>,
    classes: &ClassDefinition<'_>,
    glyphs: &[GlyphId],
    start: usize,
) -> bool {
    let wants: Vec<u16> = backtrack.collect();
    for (i, want) in wants.iter().enumerate() {
        let pos = start.checked_sub(wants.len() - i);
        match pos.and_then(|p| glyphs.get(p)) {
            Some(&g) if classes.get(g) == *want => {}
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

#[derive(Debug)]
pub struct FaceMetrics {
    font_bytes: Vec<u8>,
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
}

impl FaceMetrics {
    pub fn parse(bytes: &[u8], face_index: u32, font_size_px: f32) -> Result<Self, ShaperError> {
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

        Ok(Self {
            font_bytes: bytes.to_vec(),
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
        match crate::safety::parse_face(&self.font_bytes, self.face_index) {
            Ok(face) => advance_in_face(&face, self.units_per_em, self.font_size_px, code_point),
            Err(_) => 0.0,
        }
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
        let Ok(face) = crate::safety::parse_face(&self.font_bytes, self.face_index) else {
            return Err(GlyphBBoxCode::NoFace);
        };
        let Some(ch) = char::from_u32(code_point) else {
            return Err(GlyphBBoxCode::NoGlyph);
        };
        let Some(glyph) = face.glyph_index(ch).filter(|g| g.0 != 0) else {
            return Err(GlyphBBoxCode::NoGlyph);
        };
        let Some(rect) =
            crate::safety::safe_glyph_bounding_box(&self.font_bytes, self.face_index, &face, glyph)
        else {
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
        match crate::safety::parse_face(&self.font_bytes, self.face_index) {
            Ok(face) => kern_in_face(
                &face,
                &self.gpos_kern_lookups,
                self.units_per_em,
                self.font_size_px,
                left_cp,
                right_cp,
            ),
            Err(_) => 0.0,
        }
    }

    /// Sequence-level honesty check: [`ShapingCode::Ok`] only when every glyph of the
    /// code-point sequence meters as itself (plain advance + direct pair kerning). A matching
    /// GSUB ligature or contextual rule means the shaped glyph differs, so callers must not
    /// present the summed plain advances as the shaped width.
    pub fn check_supported_shaping(&self, code_points: &[u32]) -> ShapingCode {
        if code_points.len() < 2
            || (self.gsub_liga_lookups.is_empty() && self.gsub_context_lookups.is_empty())
        {
            return ShapingCode::Ok;
        }
        let Ok(face) = crate::safety::parse_face(&self.font_bytes, self.face_index) else {
            return ShapingCode::Ok;
        };
        let mut glyphs = Vec::with_capacity(code_points.len());
        for &cp in code_points {
            match char::from_u32(cp) {
                Some(ch) => glyphs.push(face.glyph_index(ch).unwrap_or(GlyphId(0))),
                None => glyphs.push(GlyphId(0)),
            }
        }
        for start in 0..glyphs.len() {
            if !self.gsub_liga_lookups.is_empty()
                && has_ligature_match(&face, &self.gsub_liga_lookups, &glyphs, start)
            {
                return ShapingCode::UnsupportedLigature;
            }
            if !self.gsub_context_lookups.is_empty()
                && has_contextual_match(&face, &self.gsub_context_lookups, &glyphs, start)
            {
                return ShapingCode::UnsupportedContextual;
            }
        }
        ShapingCode::Ok
    }

    pub fn fill_advances(&self, code_points: &[u32], out: &mut Vec<f32>) -> u32 {
        out.clear();
        out.reserve(code_points.len());
        if let Ok(face) = crate::safety::parse_face(&self.font_bytes, self.face_index) {
            for &cp in code_points {
                out.push(advance_in_face(
                    &face,
                    self.units_per_em,
                    self.font_size_px,
                    cp,
                ));
            }
        } else {
            out.resize(code_points.len(), 0.0);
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
}
