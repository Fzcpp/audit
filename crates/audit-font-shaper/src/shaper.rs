use ttf_parser::gpos::{PairAdjustment, PositioningSubtable};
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
        }
    }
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
    let mut total = 0i32;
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
                total += i32::from(v1.x_advance) + i32::from(v2.x_advance);
                found = true;
            }
        }
    }

    if found {
        Some(total)
    } else {
        None
    }
}

pub fn kern_table_kern_units(face: &Face<'_>, left: GlyphId, right: GlyphId) -> i32 {
    let mut total = 0i32;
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
                total += i32::from(value);
            }
        }
    }
    total
}

fn advance_in_face(face: &Face<'_>, units_per_em: u32, font_size_px: f32, code_point: u32) -> f32 {
    let units = match char::from_u32(code_point) {
        Some(ch) => {
            let glyph = face.glyph_index(ch).unwrap_or(GlyphId(0));
            face.glyph_hor_advance(glyph).unwrap_or(0)
        }
        None => face.glyph_hor_advance(GlyphId(0)).unwrap_or(0),
    };
    font_size_px * (f32::from(units)) / (units_per_em as f32)
}

fn kern_in_face(
    face: &Face<'_>,
    gpos_kern_lookups: &[u16],
    units_per_em: u32,
    font_size_px: f32,
    left_cp: u32,
    right_cp: u32,
) -> f32 {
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

    font_size_px * (units as f32) / (units_per_em as f32)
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
}

impl FaceMetrics {
    pub fn parse(bytes: &[u8], face_index: u32, font_size_px: f32) -> Result<Self, ShaperError> {
        if !font_size_px.is_finite() || font_size_px < 0.0 {
            return Err(ShaperError::InvalidFontSize);
        }
        let face = Face::parse(bytes, face_index).map_err(ShaperError::from)?;
        let units_per_em = face.units_per_em();
        if units_per_em == 0 {
            return Err(ShaperError::ZeroUnitsPerEm);
        }

        let hhea = face.tables().hhea;
        let font_hash = fnv1a_32(bytes);
        let gpos_kern_lookups = collect_gpos_kern_lookups(&face);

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
        self.font_size_px * (f32::from(self.ascender_units)) / (self.units_per_em as f32)
    }

    #[inline]
    pub fn descender_px(&self) -> f32 {
        self.font_size_px * (f32::from(self.descender_units)) / (self.units_per_em as f32)
    }

    #[inline]
    pub fn line_height_px(&self) -> f32 {
        let line_units = i32::from(self.ascender_units) - i32::from(self.descender_units)
            + i32::from(self.line_gap_units);
        self.font_size_px * (line_units as f32) / (self.units_per_em as f32)
    }

    pub fn advance_of(&self, code_point: u32) -> f32 {
        match Face::parse(&self.font_bytes, self.face_index) {
            Ok(face) => advance_in_face(&face, self.units_per_em, self.font_size_px, code_point),
            Err(_) => 0.0,
        }
    }

    pub fn kern_of(&self, left_cp: u32, right_cp: u32) -> f32 {
        match Face::parse(&self.font_bytes, self.face_index) {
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

    pub fn fill_advances(&self, code_points: &[u32], out: &mut Vec<f32>) -> u32 {
        out.clear();
        out.reserve(code_points.len());
        if let Ok(face) = Face::parse(&self.font_bytes, self.face_index) {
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
