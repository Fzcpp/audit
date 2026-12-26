//! Pure byte-level minimal TrueType / TTC fixtures (no font binary files).

fn push_u16(out: &mut Vec<u8>, v: u16) {
    out.extend_from_slice(&v.to_be_bytes());
}

fn push_i16(out: &mut Vec<u8>, v: i16) {
    out.extend_from_slice(&v.to_be_bytes());
}

fn push_u32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_be_bytes());
}

fn checksum(data: &[u8]) -> u32 {
    let mut sum = 0u32;
    for chunk in data.chunks(4) {
        let mut buf = [0u8; 4];
        buf[..chunk.len()].copy_from_slice(chunk);
        sum = sum.wrapping_add(u32::from_be_bytes(buf));
    }
    sum
}

fn build_cmap_format4_subtable() -> Vec<u8> {
    let mut sub = Vec::new();
    push_u16(&mut sub, 4); // format
    push_u16(&mut sub, 64); // length (14 header + 6*4 arrays + 2 reservedPad)
    push_u16(&mut sub, 0); // language
    push_u16(&mut sub, 12); // segCountX2 (6 segments incl. sentinel)
    push_u16(&mut sub, 8); // searchRange
    push_u16(&mut sub, 2); // entrySelector
    push_u16(&mut sub, 4); // rangeShift

    for end in [65u16, 86, 0x4E00, 0x4E01, 0x4E2D, 0xFFFF] {
        push_u16(&mut sub, end);
    }
    push_u16(&mut sub, 0); // reservedPad
    for start in [65u16, 86, 0x4E00, 0x4E01, 0x4E2D, 0xFFFF] {
        push_u16(&mut sub, start);
    }
    // U+4E00(19968) maps to glyph 3, U+4E01(19969) wraps to glyph 0 (-19969), U+4E2D(20013) to 3.
    for delta in [-64i16, -84, -19965, -19969, -20010, 1] {
        push_i16(&mut sub, delta);
    }
    for _ in 0..6 {
        push_u16(&mut sub, 0); // idRangeOffset
    }
    assert_eq!(sub.len(), 64);
    sub
}

pub fn build_cmap_format4() -> Vec<u8> {
    let sub = build_cmap_format4_subtable();
    let mut cmap = Vec::new();
    push_u16(&mut cmap, 0); // version
    push_u16(&mut cmap, 2); // numTables
    push_u16(&mut cmap, 0); // platform 0 (Unicode)
    push_u16(&mut cmap, 3); // encoding 3 (BMP)
    push_u32(&mut cmap, 20);
    push_u16(&mut cmap, 3); // platform 3 (Windows)
    push_u16(&mut cmap, 1); // encoding 1 (Unicode BMP)
    push_u32(&mut cmap, 20);
    cmap.extend_from_slice(&sub);
    cmap
}

/// Minimal format 14 (Unicode Variation Sequences) subtable: one variation selector record
/// (U+FE0F) that carries no default or non-default UVS mappings.
pub fn build_cmap_format14() -> Vec<u8> {
    let mut sub = Vec::new();
    push_u16(&mut sub, 14); // format
    push_u32(&mut sub, 21); // length: 10-byte header + one 11-byte variation selector record
    push_u32(&mut sub, 1); // numVarSelectorRecords
    sub.extend_from_slice(&[0x00, 0xFE, 0x0F]); // varSelector = U+FE0F (uint24)
    push_u32(&mut sub, 0); // defaultUVSOffset (NULL)
    push_u32(&mut sub, 0); // nonDefaultUVSOffset (NULL)
    assert_eq!(sub.len(), 21);
    sub
}

fn build_cmap_with_subtables(entries: &[(u16, u16, Vec<u8>)]) -> Vec<u8> {
    let header_len = 4 + entries.len() * 8;
    let mut cmap = Vec::new();
    push_u16(&mut cmap, 0); // version
    push_u16(&mut cmap, entries.len() as u16);
    let mut payload = Vec::new();
    for (platform, encoding, sub) in entries {
        push_u16(&mut cmap, *platform);
        push_u16(&mut cmap, *encoding);
        push_u32(&mut cmap, (header_len + payload.len()) as u32);
        payload.extend_from_slice(sub);
    }
    cmap.extend_from_slice(&payload);
    cmap
}

pub fn build_cmap_format4_with_format14() -> Vec<u8> {
    let sub4 = build_cmap_format4_subtable();
    build_cmap_with_subtables(&[
        (0, 3, sub4.clone()),
        (0, 5, build_cmap_format14()),
        (3, 1, sub4),
    ])
}

pub fn build_cmap_format12() -> Vec<u8> {
    // Format 12 (segmented coverage) mapping A->1, V->2, U+4E00->3 like the format 4 fixture.
    let mut sub = Vec::new();
    push_u16(&mut sub, 12); // format
    push_u16(&mut sub, 0); // reserved
    push_u32(&mut sub, 52); // length: 16-byte header + 3 groups * 12 bytes
    push_u32(&mut sub, 0); // language
    push_u32(&mut sub, 3); // numGroups
    for (start, glyph) in [(65u32, 1u32), (86, 2), (0x4E00, 3)] {
        push_u32(&mut sub, start);
        push_u32(&mut sub, start);
        push_u32(&mut sub, glyph);
    }
    assert_eq!(sub.len(), 52);
    // Records sorted by platform/encoding: platform 0 encoding 4 (format 12) then encoding 5
    // (format 14), matching the Noto Sans CJK face 0 cmap layout shape.
    build_cmap_with_subtables(&[(0, 4, sub), (0, 5, build_cmap_format14())])
}

pub fn build_cmap_format14_only() -> Vec<u8> {
    build_cmap_with_subtables(&[(0, 5, build_cmap_format14())])
}

fn build_cmap_with_single_format(format: u16, subtable: &[u8]) -> Vec<u8> {
    let mut cmap = Vec::new();
    push_u16(&mut cmap, 0);
    push_u16(&mut cmap, 2);
    push_u16(&mut cmap, 0);
    push_u16(&mut cmap, 3);
    push_u32(&mut cmap, 20);
    push_u16(&mut cmap, 3);
    push_u16(&mut cmap, 1);
    push_u32(&mut cmap, 20);
    let _ = format;
    cmap.extend_from_slice(subtable);
    cmap
}

fn build_cmap_format0_subtable() -> Vec<u8> {
    let mut sub = Vec::new();
    push_u16(&mut sub, 0);
    push_u16(&mut sub, 262);
    push_u16(&mut sub, 0);
    for _ in 0..256 {
        sub.push(0);
    }
    sub[6 + 65] = 1;
    sub[6 + 86] = 2;
    assert_eq!(sub.len(), 262);
    sub
}

pub fn build_cmap_format0() -> Vec<u8> {
    let sub = build_cmap_format0_subtable();
    build_cmap_with_single_format(0, &sub)
}

pub fn build_cmap_format0_with_format14() -> Vec<u8> {
    let sub0 = build_cmap_format0_subtable();
    build_cmap_with_subtables(&[
        (0, 3, sub0.clone()),
        (0, 5, build_cmap_format14()),
        (3, 1, sub0),
    ])
}

pub fn build_cmap_format6() -> Vec<u8> {
    let mut sub = Vec::new();
    push_u16(&mut sub, 6);
    push_u16(&mut sub, 14);
    push_u16(&mut sub, 0);
    push_u16(&mut sub, 65);
    push_u16(&mut sub, 2);
    push_u16(&mut sub, 1);
    push_u16(&mut sub, 2);
    assert_eq!(sub.len(), 14);
    build_cmap_with_single_format(6, &sub)
}

pub fn build_gsub_liga_and_ccmp() -> Vec<u8> {
    // Glyphs in the minimal fixture: 0=.notdef 1=A(65) 2=V(86) 3=CJK, plus a ligature glyph 4
    // appended by build_minimal_ttf_with_gsub (hmtx has 5 advances there).
    // GSUB feature 0 (liga, lookup 0=Ligature): f -> glyph(lig) with components [1,2]
    // i.e. 'A' followed by 'V' shapes into ligature glyph 4 (advance differs from 1+2).
    // GSUB feature 1 (ccmp, lookup 1=Context Format1): coverage [1], rule input [2]
    // i.e. 'A' followed by 'V' also has a contextual rule -- ligature wins by order in the
    // checker (liga is checked first at each start), yielding code 41 for "AV" and the
    // contextual code is exercised with a font that only carries ccmp (see below).
    // ScriptList: 'dflt' -> LangSys at 4, features [0 = ccmp, 1 = liga]
    let mut script_list = Vec::new();
    push_u16(&mut script_list, 1);
    script_list.extend_from_slice(b"dflt");
    push_u16(&mut script_list, 8);
    push_u16(&mut script_list, 4);
    push_u16(&mut script_list, 0);
    push_u16(&mut script_list, 0);
    push_u16(&mut script_list, 0xFFFF);
    push_u16(&mut script_list, 2);
    push_u16(&mut script_list, 0);
    push_u16(&mut script_list, 1);
    assert_eq!(script_list.len(), 22);

    // FeatureList: record 0 'ccmp' -> feature table at 14 (lookup 1, Context);
    // record 1 'liga' -> feature table at 20 (lookup 0, Ligature).
    let mut feature_list = Vec::new();
    push_u16(&mut feature_list, 2);
    feature_list.extend_from_slice(b"ccmp");
    push_u16(&mut feature_list, 14);
    feature_list.extend_from_slice(b"liga");
    push_u16(&mut feature_list, 20);
    // feature 0 table (ccmp): params, count=1, lookup=1
    push_u16(&mut feature_list, 0);
    push_u16(&mut feature_list, 1);
    push_u16(&mut feature_list, 1);
    // feature 1 table (liga): params, count=1, lookup=0
    push_u16(&mut feature_list, 0);
    push_u16(&mut feature_list, 1);
    push_u16(&mut feature_list, 0);
    assert_eq!(feature_list.len(), 26);

    // Lookup 0: LigatureSubstitution Format1, coverage [1] at 8, LigatureSet at 14:
    //   set: count=1, ligatureOffset=4 (record at set+4); record: glyph=4, componentCount=2, components=[2]
    let mut lig_sub = Vec::new();
    push_u16(&mut lig_sub, 1);
    push_u16(&mut lig_sub, 8);
    push_u16(&mut lig_sub, 1);
    push_u16(&mut lig_sub, 14);
    push_u16(&mut lig_sub, 1);
    push_u16(&mut lig_sub, 1);
    push_u16(&mut lig_sub, 1);
    push_u16(&mut lig_sub, 1);
    push_u16(&mut lig_sub, 4);
    push_u16(&mut lig_sub, 4);
    push_u16(&mut lig_sub, 2);
    push_u16(&mut lig_sub, 2);
    assert_eq!(lig_sub.len(), 24);

    let mut lookup0 = Vec::new();
    push_u16(&mut lookup0, 4);
    push_u16(&mut lookup0, 0);
    push_u16(&mut lookup0, 1);
    push_u16(&mut lookup0, 8);
    lookup0.extend_from_slice(&lig_sub);
    assert_eq!(lookup0.len(), 32);

    // Lookup 1: ContextLookup Format1, coverage [1] at 8, RuleSet at 14:
    //   set: count=1, ruleOffset=4; rule: inputCount=2, lookupCount=0, input=[2]
    let mut ctx_sub = Vec::new();
    push_u16(&mut ctx_sub, 1);
    push_u16(&mut ctx_sub, 8);
    push_u16(&mut ctx_sub, 1);
    push_u16(&mut ctx_sub, 14);
    push_u16(&mut ctx_sub, 1);
    push_u16(&mut ctx_sub, 1);
    push_u16(&mut ctx_sub, 1);
    push_u16(&mut ctx_sub, 1);
    push_u16(&mut ctx_sub, 4);
    push_u16(&mut ctx_sub, 2);
    push_u16(&mut ctx_sub, 0);
    push_u16(&mut ctx_sub, 2);
    assert_eq!(ctx_sub.len(), 24);

    let mut lookup1 = Vec::new();
    push_u16(&mut lookup1, 5);
    push_u16(&mut lookup1, 0);
    push_u16(&mut lookup1, 1);
    push_u16(&mut lookup1, 8);
    lookup1.extend_from_slice(&ctx_sub);
    assert_eq!(lookup1.len(), 32);

    let mut lookup_list = Vec::new();
    push_u16(&mut lookup_list, 2);
    push_u16(&mut lookup_list, 6);
    push_u16(&mut lookup_list, 38);
    lookup_list.extend_from_slice(&lookup0);
    lookup_list.extend_from_slice(&lookup1);
    assert_eq!(lookup_list.len(), 70);

    let mut gsub = Vec::new();
    push_u16(&mut gsub, 1);
    push_u16(&mut gsub, 0);
    push_u16(&mut gsub, 10);
    push_u16(&mut gsub, 32);
    push_u16(&mut gsub, 58);
    gsub.extend_from_slice(&script_list);
    gsub.extend_from_slice(&feature_list);
    gsub.extend_from_slice(&lookup_list);
    assert_eq!(gsub.len(), 128);
    gsub
}

pub fn build_kern_format0() -> Vec<u8> {
    let mut kern = Vec::new();
    push_u16(&mut kern, 0); // version (OpenType)
    push_u16(&mut kern, 1); // nTables

    push_u16(&mut kern, 0); // subtable version
    push_u16(&mut kern, 26); // subtable length
    push_u16(&mut kern, 0x0001); // byte0 = format 0, byte1 = coverage 0x01 (horizontal)

    push_u16(&mut kern, 2); // nPairs
    push_u16(&mut kern, 12); // searchRange = 6 * 2
    push_u16(&mut kern, 1); // entrySelector
    push_u16(&mut kern, 0); // rangeShift

    // Pairs sorted by (left << 16 | right): (1,2) then (2,1)
    push_u16(&mut kern, 1);
    push_u16(&mut kern, 2);
    push_i16(&mut kern, -50);

    push_u16(&mut kern, 2);
    push_u16(&mut kern, 1);
    push_i16(&mut kern, -30);

    assert_eq!(kern.len(), 30);
    kern
}

pub fn build_gpos_kern() -> Vec<u8> {
    // ScriptList: 'dflt' -> default LangSys -> feature 0
    let mut script_list = Vec::new();
    push_u16(&mut script_list, 1);
    script_list.extend_from_slice(b"dflt");
    push_u16(&mut script_list, 8);
    push_u16(&mut script_list, 4); // defaultLangSysOffset
    push_u16(&mut script_list, 0); // langSysCount
    push_u16(&mut script_list, 0); // lookupOrder
    push_u16(&mut script_list, 0xFFFF); // reqFeatureIndex
    push_u16(&mut script_list, 1); // featureIndexCount
    push_u16(&mut script_list, 0); // featureIndices[0] = 0
    assert_eq!(script_list.len(), 20);

    // FeatureList: 'kern' -> lookup 0
    let mut feature_list = Vec::new();
    push_u16(&mut feature_list, 1);
    feature_list.extend_from_slice(b"kern");
    push_u16(&mut feature_list, 8);
    push_u16(&mut feature_list, 0); // featureParams
    push_u16(&mut feature_list, 1); // lookupIndexCount
    push_u16(&mut feature_list, 0); // lookupIndices[0]
    assert_eq!(feature_list.len(), 14);

    // LookupList -> Lookup (type 2 PairPos) -> PairPos Format1 + PairSet + Coverage
    let mut pair_pos = Vec::new();
    push_u16(&mut pair_pos, 1); // posFormat = 1
    push_u16(&mut pair_pos, 18); // coverageOffset
    push_u16(&mut pair_pos, 0x0004); // valueFormat1 = xAdvance
    push_u16(&mut pair_pos, 0x0000); // valueFormat2 = none
    push_u16(&mut pair_pos, 1); // pairSetCount
    push_u16(&mut pair_pos, 12); // pairSetOffsets[0]
    push_u16(&mut pair_pos, 1); // pairValueCount
    push_u16(&mut pair_pos, 2); // secondGlyph = glyph2 (V)
    push_i16(&mut pair_pos, -40); // value1.xAdvance = -40 units (-0.64px at 16px/upem1000)
    push_u16(&mut pair_pos, 1); // coverage format 1
    push_u16(&mut pair_pos, 1); // coverage glyph count
    push_u16(&mut pair_pos, 1); // glyph 1 (A)
    assert_eq!(pair_pos.len(), 24);

    let mut lookup = Vec::new();
    push_u16(&mut lookup, 2); // lookupType = Pair Adjustment
    push_u16(&mut lookup, 0); // flag
    push_u16(&mut lookup, 1); // subTableCount
    push_u16(&mut lookup, 8); // subtableOffsets[0]
    lookup.extend_from_slice(&pair_pos);
    assert_eq!(lookup.len(), 32);

    let mut lookup_list = Vec::new();
    push_u16(&mut lookup_list, 1); // lookupCount
    push_u16(&mut lookup_list, 4); // lookupOffsets[0]
    lookup_list.extend_from_slice(&lookup);
    assert_eq!(lookup_list.len(), 36);

    let mut gpos = Vec::new();
    push_u16(&mut gpos, 1); // majorVersion
    push_u16(&mut gpos, 0); // minorVersion
    push_u16(&mut gpos, 10); // scriptListOffset
    push_u16(&mut gpos, 30); // featureListOffset (10 + 20)
    push_u16(&mut gpos, 44); // lookupListOffset (30 + 14)
    gpos.extend_from_slice(&script_list);
    gpos.extend_from_slice(&feature_list);
    gpos.extend_from_slice(&lookup_list);
    assert_eq!(gpos.len(), 80);
    gpos
}

pub fn build_head(units_per_em: u16) -> Vec<u8> {
    let mut head = Vec::new();
    push_u32(&mut head, 0x0001_0000); // version
    push_u32(&mut head, 0x0001_0000); // fontRevision
    push_u32(&mut head, 0); // checkSumAdjustment
    push_u32(&mut head, 0x5F0F_3CF5); // magicNumber
    push_u16(&mut head, 0x0003); // flags
    push_u16(&mut head, units_per_em);
    push_u32(&mut head, 0); // created hi
    push_u32(&mut head, 0); // created lo
    push_u32(&mut head, 0); // modified hi
    push_u32(&mut head, 0); // modified lo
    push_i16(&mut head, 0); // xMin
    push_i16(&mut head, -200); // yMin
    push_i16(&mut head, 1000); // xMax
    push_i16(&mut head, 800); // yMax
    push_u16(&mut head, 0); // macStyle
    push_u16(&mut head, 8); // lowestRecPPEM
    push_i16(&mut head, 2); // fontDirectionHint
    push_i16(&mut head, 0); // indexToLocFormat = 0
    push_i16(&mut head, 0); // glyphDataFormat
    assert_eq!(head.len(), 54);
    head
}

pub fn build_hhea(ascender: i16, descender: i16, line_gap: i16, number_of_hmetrics: u16) -> Vec<u8> {
    let mut hhea = Vec::new();
    push_u32(&mut hhea, 0x0001_0000); // version
    push_i16(&mut hhea, ascender);
    push_i16(&mut hhea, descender);
    push_i16(&mut hhea, line_gap);
    push_u16(&mut hhea, 1000); // advanceWidthMax
    push_i16(&mut hhea, 0); // minLeftSideBearing
    push_i16(&mut hhea, 0); // minRightSideBearing
    push_i16(&mut hhea, 1000); // xMaxExtent
    push_i16(&mut hhea, 1); // caretSlopeRise
    push_i16(&mut hhea, 0); // caretSlopeRun
    push_i16(&mut hhea, 0); // caretOffset
    for _ in 0..4 {
        push_i16(&mut hhea, 0); // reserved
    }
    push_i16(&mut hhea, 0); // metricDataFormat
    push_u16(&mut hhea, number_of_hmetrics);
    assert_eq!(hhea.len(), 36);
    hhea
}

pub fn build_maxp(num_glyphs: u16) -> Vec<u8> {
    let mut maxp = Vec::new();
    push_u32(&mut maxp, 0x0001_0000);
    push_u16(&mut maxp, num_glyphs);
    for _ in 0..13 {
        push_u16(&mut maxp, 0);
    }
    assert_eq!(maxp.len(), 32);
    maxp
}

pub fn build_hmtx() -> Vec<u8> {
    let mut hmtx = Vec::new();
    for adv in [500u16, 600, 620, 1000] {
        push_u16(&mut hmtx, adv);
        push_i16(&mut hmtx, 0);
    }
    hmtx
}

pub fn build_loca(num_glyphs: u16) -> Vec<u8> {
    let mut loca = Vec::new();
    for _ in 0..=num_glyphs {
        push_u16(&mut loca, 0);
    }
    loca
}

fn build_sfnt_with_tables(tables: Vec<([u8; 4], Vec<u8>)>, absolute_base: u32) -> Vec<u8> {
    let mut sorted = tables;
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    let num_tables = sorted.len() as u16;
    let entry_selector = (31u32 - (num_tables as u32).leading_zeros()) as u16;
    let search_range = (1u16 << entry_selector) * 16;
    let range_shift = num_tables * 16 - search_range;

    let header_size = 12 + (num_tables as usize) * 16;
    let mut offset = (absolute_base as usize) + header_size;
    let mut records = Vec::new();
    let mut blobs = Vec::new();

    for (tag, data) in sorted {
        let padded_len = (data.len() + 3) & !3;
        let sum = checksum(&data);
        push_u32(&mut records, u32::from_be_bytes(tag));
        push_u32(&mut records, sum);
        push_u32(&mut records, offset as u32);
        push_u32(&mut records, data.len() as u32);

        let mut padded = data;
        padded.resize(padded_len, 0);
        blobs.extend_from_slice(&padded);
        offset += padded_len;
    }

    let mut out = Vec::new();
    push_u32(&mut out, 0x0001_0000); // sfnt version 1.0
    push_u16(&mut out, num_tables);
    push_u16(&mut out, search_range);
    push_u16(&mut out, entry_selector);
    push_u16(&mut out, range_shift);
    out.extend_from_slice(&records);
    out.extend_from_slice(&blobs);
    out
}

fn build_minimal_ttf_with_cmap(cmap: Vec<u8>, units_per_em: u16, include_kern: bool) -> Vec<u8> {
    let mut tables = vec![
        (*b"cmap", cmap),
        (*b"glyf", Vec::new()),
        (*b"head", build_head(units_per_em)),
        (*b"hhea", build_hhea(800, -200, 0, 4)),
        (*b"hmtx", build_hmtx()),
        (*b"loca", build_loca(4)),
        (*b"maxp", build_maxp(4)),
    ];
    if include_kern {
        tables.push((*b"kern", build_kern_format0()));
    }
    build_sfnt_with_tables(tables, 0)
}

pub fn build_minimal_ttf_with_options(
    units_per_em: u16,
    include_kern: bool,
    include_gpos: bool,
) -> Vec<u8> {
    let mut tables = vec![
        (*b"cmap", build_cmap_format4()),
        (*b"glyf", Vec::new()),
        (*b"head", build_head(units_per_em)),
        (*b"hhea", build_hhea(800, -200, 0, 4)),
        (*b"hmtx", build_hmtx()),
        (*b"loca", build_loca(4)),
        (*b"maxp", build_maxp(4)),
    ];
    if include_kern {
        tables.push((*b"kern", build_kern_format0()));
    }
    if include_gpos {
        tables.push((*b"GPOS", build_gpos_kern()));
    }
    build_sfnt_with_tables(tables, 0)
}

pub fn build_minimal_ttf() -> Vec<u8> {
    build_minimal_ttf_with_options(1000, true, false)
}

pub fn build_minimal_ttf_with_cmap_format14() -> Vec<u8> {
    build_minimal_ttf_with_cmap(build_cmap_format4_with_format14(), 1000, true)
}

pub fn build_minimal_ttf_with_cmap_format12_and_format14() -> Vec<u8> {
    build_minimal_ttf_with_cmap(build_cmap_format12(), 1000, true)
}

pub fn build_minimal_ttf_with_cmap_format14_only() -> Vec<u8> {
    build_minimal_ttf_with_cmap(build_cmap_format14_only(), 1000, true)
}

pub fn build_minimal_ttf_with_cmap_format0_and_format14() -> Vec<u8> {
    build_minimal_ttf_with_cmap(build_cmap_format0_with_format14(), 1000, true)
}

pub fn build_minimal_ttf_with_gsub() -> Vec<u8> {
    let mut tables = vec![
        (*b"cmap", build_cmap_format4()),
        (*b"glyf", Vec::new()),
        (*b"GSUB", build_gsub_liga_and_ccmp()),
        (*b"head", build_head(1000)),
        (*b"hhea", build_hhea(800, -200, 0, 5)),
        (*b"hmtx", {
            let mut hmtx = build_hmtx();
            push_u16(&mut hmtx, 400);
            push_i16(&mut hmtx, 0);
            hmtx
        }),
        (*b"loca", build_loca(5)),
        (*b"maxp", build_maxp(5)),
        (*b"kern", build_kern_format0()),
    ];
    tables.dedup_by(|a, b| a.0 == b.0);
    build_sfnt_with_tables(tables, 0)
}

pub fn build_minimal_ttf_with_cmap_format(format: u16) -> Vec<u8> {
    let cmap = match format {
        0 => build_cmap_format0(),
        6 => build_cmap_format6(),
        _ => build_cmap_format4(),
    };
    let tables = vec![
        (*b"cmap", cmap),
        (*b"glyf", Vec::new()),
        (*b"head", build_head(1000)),
        (*b"hhea", build_hhea(800, -200, 0, 4)),
        (*b"hmtx", build_hmtx()),
        (*b"loca", build_loca(4)),
        (*b"maxp", build_maxp(4)),
    ];
    build_sfnt_with_tables(tables, 0)
}

fn build_glyf_and_loca(num_glyphs: u16, boxes: &[(u16, [i16; 4])]) -> (Vec<u8>, Vec<u8>) {
    let mut glyf = Vec::new();
    let mut loca = Vec::new();
    for gid in 0..num_glyphs {
        push_u16(&mut loca, (glyf.len() / 2) as u16);
        let Some((_, [x_min, y_min, x_max, y_max])) = boxes.iter().find(|(g, _)| *g == gid) else {
            continue;
        };
        let start = glyf.len();
        push_i16(&mut glyf, 1); // numberOfContours: one rectangle contour
        push_i16(&mut glyf, *x_min);
        push_i16(&mut glyf, *y_min);
        push_i16(&mut glyf, *x_max);
        push_i16(&mut glyf, *y_max);
        push_u16(&mut glyf, 3); // endPtsOfContours[0] = 3 (four points)
        push_u16(&mut glyf, 0); // instructionLength
        for _ in 0..4 {
            glyf.push(0x01); // on-curve point, 16-bit signed coordinate deltas
        }
        let dx = x_max.wrapping_sub(*x_min);
        for delta in [*x_min, dx, 0, x_min.wrapping_sub(*x_max)] {
            push_i16(&mut glyf, delta);
        }
        let dy = y_max.wrapping_sub(*y_min);
        for delta in [*y_min, 0, dy, 0] {
            push_i16(&mut glyf, delta);
        }
        assert_eq!(glyf.len() - start, 34);
    }
    push_u16(&mut loca, (glyf.len() / 2) as u16);
    (glyf, loca)
}

/// Minimal TTF whose `glyf`/`loca` tables carry a rectangular outline per listed
/// `(glyph_id, [x_min, y_min, x_max, y_max])` entry; unlisted glyphs stay empty.
pub fn build_minimal_ttf_with_glyph_boxes(boxes: &[(u16, [i16; 4])]) -> Vec<u8> {
    let (glyf, loca) = build_glyf_and_loca(4, boxes);
    let tables = vec![
        (*b"cmap", build_cmap_format4()),
        (*b"glyf", glyf),
        (*b"head", build_head(1000)),
        (*b"hhea", build_hhea(800, -200, 0, 4)),
        (*b"hmtx", build_hmtx()),
        (*b"loca", loca),
        (*b"maxp", build_maxp(4)),
        (*b"kern", build_kern_format0()),
    ];
    build_sfnt_with_tables(tables, 0)
}

/// Outlined fixture: glyph 1 ('A') spans negative and positive x/y, glyph 2 ('V') sits in the
/// positive quadrant, glyph 3 (CJK) carries a full-em box with a negative descender. Glyph 0
/// (`.notdef`) also carries an outline so the `GlyphId(0)` regression is observable: pre-fix,
/// `U+FFFF` (sentinel) and `U+4E01` (format-4 segment whose delta wraps to glyph 0) returned
/// status 0 with this box; post-fix both report NoGlyph.
pub fn build_minimal_ttf_with_outlines() -> Vec<u8> {
    build_minimal_ttf_with_glyph_boxes(&[
        (0, [100, 200, 300, 400]),
        (1, [-20, -10, 580, 720]),
        (2, [10, 0, 600, 700]),
        (3, [0, -120, 1000, 880]),
    ])
}

fn build_minimal_ttc_from_faces(face0: &[u8], face1: &[u8]) -> Vec<u8> {
    let header_size = 12 + 4 * 2;
    let face0_base = header_size as u32;
    let face1_base = (header_size + face0.len()) as u32;
    let face0_abs = build_sfnt_with_tables(extract_tables_for_reloc(face0), face0_base);
    let face1_abs = build_sfnt_with_tables(extract_tables_for_reloc(face1), face1_base);

    let mut ttc = Vec::new();
    ttc.extend_from_slice(b"ttcf");
    push_u32(&mut ttc, 0x0001_0000);
    push_u32(&mut ttc, 2);
    push_u32(&mut ttc, face0_base);
    push_u32(&mut ttc, face1_base);
    ttc.extend_from_slice(&face0_abs);
    ttc.extend_from_slice(&face1_abs);
    ttc
}

pub fn build_minimal_ttc() -> Vec<u8> {
    let face0 = build_minimal_ttf_with_options(1000, true, false);
    let face1 = build_minimal_ttf_with_options(2000, true, false);
    build_minimal_ttc_from_faces(&face0, &face1)
}

pub fn build_minimal_ttc_with_format14() -> Vec<u8> {
    let face0 = build_minimal_ttf_with_cmap(build_cmap_format4_with_format14(), 1000, true);
    let face1 = build_minimal_ttf_with_cmap(build_cmap_format4_with_format14(), 2000, true);
    build_minimal_ttc_from_faces(&face0, &face1)
}

fn extract_tables_for_reloc(sfnt: &[u8]) -> Vec<([u8; 4], Vec<u8>)> {
    let num_tables = u16::from_be_bytes([sfnt[4], sfnt[5]]) as usize;
    let mut out = Vec::with_capacity(num_tables);
    for i in 0..num_tables {
        let rec = 12 + i * 16;
        let tag = [sfnt[rec], sfnt[rec + 1], sfnt[rec + 2], sfnt[rec + 3]];
        let offset = u32::from_be_bytes([
            sfnt[rec + 8],
            sfnt[rec + 9],
            sfnt[rec + 10],
            sfnt[rec + 11],
        ]) as usize;
        let length = u32::from_be_bytes([
            sfnt[rec + 12],
            sfnt[rec + 13],
            sfnt[rec + 14],
            sfnt[rec + 15],
        ]) as usize;
        out.push((tag, sfnt[offset..offset + length].to_vec()));
    }
    out
}
