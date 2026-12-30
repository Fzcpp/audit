//! VNODE-1b selector query kernel slice (M432): CSP1 query-program decoder,
//! VQ1 snapshot decoder and DOM selector matcher behind the default-off
//! `selector-query` Cargo feature (which implies `selector-parse`).
//!
//! The matcher is a Rust port of the JS oracle `src/air-vnode/query.mjs`
//! (`matchesCompound` / `matchesAnyGroup` / `matchesComplexAt` /
//! `matchesPseudo` / `matchesHasRelative` / `matchesHasChainFromAnchor` /
//! `queryAll` / `queryOne` / `matchesElement` / `closestMatch`). All semantic
//! state derivation (form validity, disabled chains, default-button tree
//! order, contenteditable, link classification, first strong direction) is
//! computed by the JS object layer and carried in the snapshot as `flagsA`
//! (injected `_pseudo` mask) and `flagsB` (derived effective state); the
//! kernel only evaluates predicates over those bits and the element graph.
//!
//! ## VQ1 snapshot format (little-endian, deterministic)
//!
//! ```text
//! header (72 bytes, 4-aligned):
//!   0  magic[4] = "VQ1\0"
//!   4  u32 version = 1
//!   8  u32 flags (bit0 hasDocumentElement, bit1 hasActiveElement)
//!   12 u32 nodeCount
//!   16 u32 rootIndex (query root element index or 0xffffffff)
//!   20 u32 documentElementIndex (0xffffffff none)
//!   24 u32 activeElementIndex (0xffffffff none)
//!   28 u32 walkRootsOffset
//!   32 u32 walkRootsCount
//!   36 u32 nodesOffset
//!   40 u32 stringsOffset
//!   44 u32 stringsLen (bytes, even)
//!   48 u32 classRefsOffset
//!   52 u32 classRefsCount
//!   56 u32 attrRefsOffset
//!   60 u32 attrRefsCount
//!   64 u32 totalBytes
//!   68 u32 reserved = 0
//! node row (stride 80 bytes):
//!   0  u32 parentIndex      4  u32 firstChild       8  u32 lastChild
//!   12 u32 nextSibling      16 u32 prevSibling      20 u32 childCount
//!   24 u32 elementIndex     28 u32 siblingCount     32 u32 tagOff
//!   36 u32 tagLen           40 u32 idOff            44 u32 idLen
//!   48 u32 classRefIndex    52 u32 classCount       56 u32 attrRefIndex
//!   60 u32 attrCount        64 u32 flagsA           68 u32 flagsB
//!   72 u8  firstStrongDir   73 u8  isTemplate       74 u16 reserved
//! tables: strings UTF-16LE units; classRefs 8 B {strOff, strLen}; attrRefs
//!   16 B {nameOff, nameLen, valOff, valLen}; walkRoots u32[] node indices.
//! ```
//!
//! ## CSP1 query program
//!
//! Decoded by [`decode_query_program`] from the exact byte layout emitted by
//! `crate::selector_parse::encode_query_program` (dialect `1`, flags `0`).
//! Any malformed header, trailing byte, bad opcode/combinator/pseudo variant,
//! out-of-bounds string or limit violation fails closed with status `3`.
//!
//! ## ABI status vocabulary (`air_style_selector_query`)
//!
//! `0` ok; `1` invalid snapshot (magic/version/flags/offsets/truncated/
//! totalBytes/reserved/stride field); `2` invalid snapshot graph (index out of
//! range/cycle/string or ref bounds); `3` invalid program; `4` invalid mode;
//! `5` invalid target index; `6` invalid scope index; `7` result overflow;
//! `8` empty program (`program_len == 0`); `11` out-of-bounds pointer/len;
//! `12` misaligned pointer (4-byte alignment).

use crate::selector_parse::{
    js_to_lowercase, AttrOp, QueryAttr, QueryComplex, QueryCompound, QueryGroup, QueryPart,
    QueryPseudo, QueryPseudoKind, QueryRelative, CSP1_MAGIC, CSP1_VERSION, DIALECT_QUERY,
};

/// `air_style_selector_query_abi_version()`.
pub const SELECTOR_QUERY_ABI_VERSION: u32 = 1;

pub const VQ1_MAGIC: [u8; 4] = *b"VQ1\0";
pub const VQ1_VERSION: u32 = 1;
pub const VQ1_HEADER_BYTES: usize = 72;
pub const VQ1_NODE_STRIDE: usize = 80;
pub const VQ1_CLASS_REF_STRIDE: usize = 8;
pub const VQ1_ATTR_REF_STRIDE: usize = 16;

/// Sentinel for "absent" indices / string refs.
pub const NO_INDEX: u32 = u32::MAX;

/// Encoder / decoder limits (fail closed).
pub const MAX_NODES: usize = 1_000_000;
pub const MAX_PROGRAM_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_SNAPSHOT_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_STRING_UNITS: usize = 1 << 20;
pub const MAX_SELECTORS: usize = 65_536;
pub const MAX_COMPLEX_PARTS: usize = 256;
pub const MAX_NESTING_DEPTH: usize = 64;
pub const MAX_LIST_ITEMS: usize = 65_536;

// ABI status codes (0/1..8; 11/12 reuse the crate-wide input statuses).
pub const STATUS_INVALID_SNAPSHOT: u32 = 1;
pub const STATUS_INVALID_SNAPSHOT_GRAPH: u32 = 2;
pub const STATUS_INVALID_PROGRAM: u32 = 3;
pub const STATUS_INVALID_MODE: u32 = 4;
pub const STATUS_INVALID_TARGET: u32 = 5;
pub const STATUS_INVALID_SCOPE: u32 = 6;
pub const STATUS_RESULT_OVERFLOW: u32 = 7;
pub const STATUS_EMPTY_PROGRAM: u32 = 8;

// Query modes.
pub const MODE_ALL: u32 = 0;
pub const MODE_FIRST: u32 = 1;
pub const MODE_MATCHES: u32 = 2;
pub const MODE_CLOSEST: u32 = 3;

// flagsA — injected `_pseudo` mask (query.mjs `hasPseudo`).
pub const PSEUDO_HOVER: u32 = 1 << 0;
pub const PSEUDO_ACTIVE: u32 = 1 << 1;
pub const PSEUDO_FOCUS: u32 = 1 << 2;
pub const PSEUDO_FOCUS_VISIBLE: u32 = 1 << 3;
pub const PSEUDO_FOCUS_WITHIN: u32 = 1 << 4;
pub const PSEUDO_VISITED: u32 = 1 << 5;
pub const PSEUDO_TARGET: u32 = 1 << 6;
pub const PSEUDO_CHECKED: u32 = 1 << 7;
pub const PSEUDO_DISABLED: u32 = 1 << 8;
pub const PSEUDO_REQUIRED: u32 = 1 << 9;
pub const PSEUDO_OPTIONAL: u32 = 1 << 10;
pub const PSEUDO_INDETERMINATE: u32 = 1 << 11;
pub const PSEUDO_DEFAULT: u32 = 1 << 12;
pub const PSEUDO_READ_ONLY: u32 = 1 << 13;
pub const PSEUDO_READ_WRITE: u32 = 1 << 14;
pub const PSEUDO_PLACEHOLDER_SHOWN: u32 = 1 << 15;
pub const PSEUDO_AUTOFILL: u32 = 1 << 16;
pub const PSEUDO_USER_INVALID: u32 = 1 << 17;
pub const PSEUDO_USER_VALID: u32 = 1 << 18;
pub const PSEUDO_VALID: u32 = 1 << 19;
pub const PSEUDO_INVALID: u32 = 1 << 20;
pub const PSEUDO_IN_RANGE: u32 = 1 << 21;
pub const PSEUDO_OUT_OF_RANGE: u32 = 1 << 22;
pub const PSEUDO_LINK: u32 = 1 << 23;
pub const PSEUDO_ANY_LINK: u32 = 1 << 24;
pub const PSEUDO_LOCAL_LINK: u32 = 1 << 25;
pub const PSEUDO_LANG: u32 = 1 << 26;
pub const PSEUDO_DIR: u32 = 1 << 27;
pub const FLAGS_A_KNOWN_MASK: u32 = 0x0fff_ffff;

// flagsB — derived effective state.
pub const STATE_DISABLEABLE: u32 = 1 << 0;
pub const STATE_EFFECTIVE_DISABLED: u32 = 1 << 1;
pub const STATE_CHECKED_NATURAL: u32 = 1 << 2;
pub const STATE_REQUIRED_NATURAL: u32 = 1 << 3;
pub const STATE_OPTIONAL_NATURAL: u32 = 1 << 4;
pub const STATE_WRITABLE_NATURAL: u32 = 1 << 5;
pub const STATE_VALID_NATURAL: u32 = 1 << 6;
pub const STATE_INVALID_NATURAL: u32 = 1 << 7;
pub const STATE_IN_RANGE_NATURAL: u32 = 1 << 8;
pub const STATE_OUT_OF_RANGE_NATURAL: u32 = 1 << 9;
pub const STATE_INDETERMINATE_NATURAL: u32 = 1 << 10;
pub const STATE_DEFAULT_NATURAL: u32 = 1 << 11;
pub const STATE_PLACEHOLDER_SHOWN_NATURAL: u32 = 1 << 12;
pub const STATE_LINK_NATURAL: u32 = 1 << 13;
pub const STATE_LOCAL_LINK_NATURAL: u32 = 1 << 14;
pub const STATE_HAS_NON_EMPTY_TEXT_CHILD: u32 = 1 << 15;
pub const STATE_IS_TEMPLATE: u32 = 1 << 16;
pub const STATE_IS_SVG: u32 = 1 << 17;
pub const FLAGS_B_KNOWN_MASK: u32 = 0x0003_ffff;

// ---------------------------------------------------------------------------
// JS string helpers over UTF-16 code units
// ---------------------------------------------------------------------------

fn ascii_units(s: &str) -> Vec<u16> {
    s.bytes().map(|b| b as u16).collect()
}

fn units_eq_ascii(units: &[u16], s: &str) -> bool {
    units.len() == s.len() && units.iter().zip(s.bytes()).all(|(&u, b)| u == b as u16)
}

/// ECMAScript `String.prototype.trim` whitespace set.
fn is_js_whitespace(u: u16) -> bool {
    matches!(
        u,
        0x0009
            | 0x000a
            | 0x000b
            | 0x000c
            | 0x000d
            | 0x0020
            | 0x00a0
            | 0x1680
            | 0x2000..=0x200a
            | 0x2028
            | 0x2029
            | 0x202f
            | 0x205f
            | 0x3000
            | 0xfeff
    )
}

fn js_trim_units(s: &[u16]) -> &[u16] {
    let mut start = 0usize;
    let mut end = s.len();
    while start < end && is_js_whitespace(s[start]) {
        start += 1;
    }
    while end > start && is_js_whitespace(s[end - 1]) {
        end -= 1;
    }
    &s[start..end]
}

/// JS `String.prototype.toLowerCase` over UTF-16 units (shared with the
/// selector parser: ASCII fast path, Unicode full lowercase, lone surrogates
/// pass through unchanged).
fn js_lower(units: &[u16]) -> Vec<u16> {
    js_to_lowercase(units)
}

/// SVG attribute-name case whitelist (58 entries, identical to
/// `src/air-vnode/helpers.mjs` `SVG_ATTR_CASE_MAP` and
/// `crates/audit-svg-kernel/src/serialize.rs`).
fn svg_attr_case_map(lower: &str) -> Option<&'static str> {
    Some(match lower {
        "viewbox" => "viewBox",
        "preserveaspectratio" => "preserveAspectRatio",
        "gradientunits" => "gradientUnits",
        "gradienttransform" => "gradientTransform",
        "clippath" => "clipPath",
        "clippathunits" => "clipPathUnits",
        "basefrequency" => "baseFrequency",
        "stddeviation" => "stdDeviation",
        "stitchtiles" => "stitchTiles",
        "markerwidth" => "markerWidth",
        "markerheight" => "markerHeight",
        "markerunits" => "markerUnits",
        "refx" => "refX",
        "refy" => "refY",
        "patternunits" => "patternUnits",
        "patterncontentunits" => "patternContentUnits",
        "patterntransform" => "patternTransform",
        "textlength" => "textLength",
        "lengthadjust" => "lengthAdjust",
        "startoffset" => "startOffset",
        "spreadmethod" => "spreadMethod",
        "filterunits" => "filterUnits",
        "primitiveunits" => "primitiveUnits",
        "maskunits" => "maskUnits",
        "maskcontentunits" => "maskContentUnits",
        "xchannelselector" => "xChannelSelector",
        "ychannelselector" => "yChannelSelector",
        "viewtarget" => "viewTarget",
        "zoomandpan" => "zoomAndPan",
        "numoctaves" => "numOctaves",
        "diffuseconstant" => "diffuseConstant",
        "specularconstant" => "specularConstant",
        "specularexponent" => "specularExponent",
        "surfacescale" => "surfaceScale",
        "kernelmatrix" => "kernelMatrix",
        "kernelunitlength" => "kernelUnitLength",
        "targetx" => "targetX",
        "targety" => "targetY",
        "edgemode" => "edgeMode",
        "preservealpha" => "preserveAlpha",
        "tablevalues" => "tableValues",
        "pathlength" => "pathLength",
        "attributename" => "attributeName",
        "attributetype" => "attributeType",
        "repeatcount" => "repeatCount",
        "repeatdur" => "repeatDur",
        "calcmode" => "calcMode",
        "keytimes" => "keyTimes",
        "keysplines" => "keySplines",
        "keypoints" => "keyPoints",
        "systemlanguage" => "systemLanguage",
        "requiredfeatures" => "requiredFeatures",
        "requiredextensions" => "requiredExtensions",
        "pointsatx" => "pointsAtX",
        "pointsaty" => "pointsAtY",
        "pointsatz" => "pointsAtZ",
        "limitingconeangle" => "limitingConeAngle",
        "filterres" => "filterRes",
        _ => return None,
    })
}

/// `canonicalAttrName(name, isSvg)` from `src/air-vnode/helpers.mjs`:
/// lowercase, then SVG camelCase restoration when the node is in the SVG
/// namespace.
pub fn canonical_attr_units(name: &[u16], is_svg: bool) -> Vec<u16> {
    let lower = js_lower(name);
    if is_svg && lower.iter().all(|&u| u < 0x80) {
        let mut s = String::with_capacity(lower.len());
        for &u in &lower {
            s.push(u as u8 as char);
        }
        if let Some(mapped) = svg_attr_case_map(&s) {
            return ascii_units(mapped);
        }
    }
    lower
}

// ---------------------------------------------------------------------------
// CSP1 query-program decoder
// ---------------------------------------------------------------------------

struct Csp1Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Csp1Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Csp1Reader { bytes, pos: 0 }
    }

    fn remaining(&self) -> usize {
        self.bytes.len().saturating_sub(self.pos)
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], u32> {
        let end = self.pos.checked_add(n).ok_or(STATUS_INVALID_PROGRAM)?;
        if end > self.bytes.len() {
            return Err(STATUS_INVALID_PROGRAM);
        }
        let slice = &self.bytes[self.pos..end];
        self.pos = end;
        Ok(slice)
    }

    fn u8(&mut self) -> Result<u8, u32> {
        Ok(self.take(1)?[0])
    }

    fn u32(&mut self) -> Result<u32, u32> {
        let b = self.take(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn f64(&mut self) -> Result<f64, u32> {
        let b = self.take(8)?;
        Ok(f64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    fn boolean(&mut self) -> Result<bool, u32> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(STATUS_INVALID_PROGRAM),
        }
    }

    fn string(&mut self) -> Result<Vec<u16>, u32> {
        let count = self.u32()? as usize;
        if count > MAX_STRING_UNITS {
            return Err(STATUS_INVALID_PROGRAM);
        }
        let byte_len = count.checked_mul(2).ok_or(STATUS_INVALID_PROGRAM)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.chunks_exact(2) {
            out.push(u16::from_le_bytes([chunk[0], chunk[1]]));
        }
        Ok(out)
    }

    fn opt_string(&mut self) -> Result<Option<Vec<u16>>, u32> {
        if self.boolean()? {
            Ok(Some(self.string()?))
        } else {
            Ok(None)
        }
    }
}

fn read_query_complex(r: &mut Csp1Reader<'_>, depth: usize) -> Result<QueryComplex, u32> {
    if depth > MAX_NESTING_DEPTH {
        return Err(STATUS_INVALID_PROGRAM);
    }
    let part_count = r.u32()? as usize;
    if part_count == 0 || part_count > MAX_COMPLEX_PARTS {
        return Err(STATUS_INVALID_PROGRAM);
    }
    // Every part is at least 1 byte (combinator) + minimal compound (11 bytes).
    if part_count > r.remaining() {
        return Err(STATUS_INVALID_PROGRAM);
    }
    let mut parts = Vec::with_capacity(part_count);
    for i in 0..part_count {
        let combinator = r.u8()?;
        if combinator > 4 {
            return Err(STATUS_INVALID_PROGRAM);
        }
        if i == 0 && combinator != 0 {
            return Err(STATUS_INVALID_PROGRAM);
        }
        if i > 0 && combinator == 0 {
            return Err(STATUS_INVALID_PROGRAM);
        }
        let compound = read_query_compound(r, depth)?;
        parts.push(QueryPart { combinator, compound });
    }
    Ok(parts)
}

fn read_query_compound(r: &mut Csp1Reader<'_>, depth: usize) -> Result<QueryCompound, u32> {
    let tag = r.opt_string()?;
    let id = r.opt_string()?;

    let class_count = r.u32()? as usize;
    if class_count > MAX_LIST_ITEMS || class_count > r.remaining() / 4 {
        return Err(STATUS_INVALID_PROGRAM);
    }
    let mut classes = Vec::with_capacity(class_count);
    for _ in 0..class_count {
        classes.push(r.string()?);
    }

    let attr_count = r.u32()? as usize;
    if attr_count > MAX_LIST_ITEMS || attr_count > r.remaining() / 7 {
        return Err(STATUS_INVALID_PROGRAM);
    }
    let mut attrs = Vec::with_capacity(attr_count);
    for _ in 0..attr_count {
        let name = r.string()?;
        let op_code = r.u8()?;
        let op = match op_code {
            0 => AttrOp::None,
            1 => AttrOp::Equals,
            2 => AttrOp::Includes,
            3 => AttrOp::DashMatch,
            4 => AttrOp::Prefix,
            5 => AttrOp::Suffix,
            6 => AttrOp::Substring,
            _ => return Err(STATUS_INVALID_PROGRAM),
        };
        let value = r.opt_string()?;
        let case_insensitive = r.boolean()?;
        attrs.push(QueryAttr {
            name,
            op,
            value,
            case_insensitive,
        });
    }

    let pseudo_count = r.u32()? as usize;
    if pseudo_count > MAX_LIST_ITEMS || pseudo_count > r.remaining() / 6 {
        return Err(STATUS_INVALID_PROGRAM);
    }
    let mut pseudos = Vec::with_capacity(pseudo_count);
    for _ in 0..pseudo_count {
        let name = r.string()?;
        let variant = r.u8()?;
        let kind = match variant {
            0 => QueryPseudoKind::Plain,
            1 => {
                let count = read_group_count(r)?;
                let mut groups = Vec::with_capacity(count);
                for _ in 0..count {
                    groups.push(read_query_complex(r, depth + 1)?);
                }
                QueryPseudoKind::Groups(groups)
            }
            2 => {
                let count = read_group_count(r)?;
                let mut rels = Vec::with_capacity(count);
                for _ in 0..count {
                    let combinator = r.u8()?;
                    if !(1..=4).contains(&combinator) {
                        return Err(STATUS_INVALID_PROGRAM);
                    }
                    let parts = read_query_complex(r, depth + 1)?;
                    rels.push(QueryRelative { combinator, parts });
                }
                QueryPseudoKind::Has(rels)
            }
            3 => QueryPseudoKind::Arg(r.string()?),
            4 => {
                let a = r.f64()?;
                let b = r.f64()?;
                QueryPseudoKind::Nth { a, b }
            }
            5 => {
                let a = r.f64()?;
                let b = r.f64()?;
                let count = read_group_count(r)?;
                let mut of_groups = Vec::with_capacity(count);
                for _ in 0..count {
                    of_groups.push(read_query_complex(r, depth + 1)?);
                }
                QueryPseudoKind::NthOf { a, b, of_groups }
            }
            _ => return Err(STATUS_INVALID_PROGRAM),
        };
        pseudos.push(QueryPseudo { name, kind });
    }

    let unsupported = r.boolean()?;
    Ok(QueryCompound {
        tag,
        id,
        classes,
        attrs,
        pseudos,
        unsupported,
    })
}

fn read_group_count(r: &mut Csp1Reader<'_>) -> Result<usize, u32> {
    let count = r.u32()? as usize;
    if count == 0 || count > MAX_SELECTORS || count > r.remaining() {
        return Err(STATUS_INVALID_PROGRAM);
    }
    Ok(count)
}

/// Decode a CSP1 query-dialect program. Returns status `3`
/// ([`STATUS_INVALID_PROGRAM`]) for any malformed header, payload, trailing
/// bytes, bad opcode/combinator/variant or limit violation.
pub fn decode_query_program(bytes: &[u8]) -> Result<QueryGroup, u32> {
    if bytes.len() > MAX_PROGRAM_BYTES || bytes.len() < 20 {
        return Err(STATUS_INVALID_PROGRAM);
    }
    let mut r = Csp1Reader::new(bytes);
    let magic = r.take(4)?;
    if magic != CSP1_MAGIC {
        return Err(STATUS_INVALID_PROGRAM);
    }
    if r.u32()? != CSP1_VERSION {
        return Err(STATUS_INVALID_PROGRAM);
    }
    if r.u32()? != DIALECT_QUERY {
        return Err(STATUS_INVALID_PROGRAM);
    }
    if r.u32()? != 0 {
        return Err(STATUS_INVALID_PROGRAM);
    }
    let selector_count = r.u32()? as usize;
    if selector_count == 0 || selector_count > MAX_SELECTORS || selector_count > r.remaining() {
        return Err(STATUS_INVALID_PROGRAM);
    }
    let mut group = Vec::with_capacity(selector_count);
    for _ in 0..selector_count {
        group.push(read_query_complex(&mut r, 0)?);
    }
    if r.pos != bytes.len() {
        return Err(STATUS_INVALID_PROGRAM);
    }
    Ok(group)
}

// ---------------------------------------------------------------------------
// VQ1 snapshot structures and decoder
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NodeRow {
    pub parent: u32,
    pub first_child: u32,
    pub last_child: u32,
    pub next_sibling: u32,
    pub prev_sibling: u32,
    pub child_count: u32,
    pub element_index: u32,
    pub sibling_count: u32,
    pub tag_off: u32,
    pub tag_len: u32,
    pub id_off: u32,
    pub id_len: u32,
    pub class_ref_index: u32,
    pub class_count: u32,
    pub attr_ref_index: u32,
    pub attr_count: u32,
    pub flags_a: u32,
    pub flags_b: u32,
    pub first_strong_dir: u8,
    pub is_template: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    pub flags: u32,
    pub root_index: u32,
    pub document_element_index: u32,
    pub active_element_index: u32,
    pub walk_roots: Vec<u32>,
    pub nodes: Vec<NodeRow>,
    pub strings: Vec<u16>,
    pub class_refs: Vec<(u32, u32)>,
    pub attr_refs: Vec<(u32, u32, u32, u32)>,
}

fn rd_u32(bytes: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([
        bytes[off],
        bytes[off + 1],
        bytes[off + 2],
        bytes[off + 3],
    ])
}

fn table_span_ok(
    off: usize,
    count: usize,
    stride: usize,
    align: usize,
    total: usize,
) -> Result<(), u32> {
    let span = count.checked_mul(stride).ok_or(STATUS_INVALID_SNAPSHOT)?;
    if count == 0 {
        if off > total {
            return Err(STATUS_INVALID_SNAPSHOT);
        }
        return Ok(());
    }
    if off < VQ1_HEADER_BYTES || off % align != 0 {
        return Err(STATUS_INVALID_SNAPSHOT);
    }
    let end = off.checked_add(span).ok_or(STATUS_INVALID_SNAPSHOT)?;
    if end > total {
        return Err(STATUS_INVALID_SNAPSHOT);
    }
    Ok(())
}

fn valid_str_ref(off: u32, len: u32, strings_len: usize) -> bool {
    if off == NO_INDEX {
        return len == 0;
    }
    let o = off as usize;
    let l = len as usize;
    let Some(bytes) = l.checked_mul(2) else {
        return false;
    };
    let Some(end) = o.checked_add(bytes) else {
        return false;
    };
    o % 2 == 0 && end <= strings_len
}

/// Decode and validate a VQ1 snapshot. Returns `1`
/// ([`STATUS_INVALID_SNAPSHOT`]) for header/format violations and `2`
/// ([`STATUS_INVALID_SNAPSHOT_GRAPH`]) for graph/index/ref violations.
pub fn decode_snapshot(bytes: &[u8]) -> Result<Snapshot, u32> {
    if bytes.len() < VQ1_HEADER_BYTES || bytes.len() > MAX_SNAPSHOT_BYTES {
        return Err(STATUS_INVALID_SNAPSHOT);
    }
    if bytes[0..4] != VQ1_MAGIC {
        return Err(STATUS_INVALID_SNAPSHOT);
    }
    if rd_u32(bytes, 4) != VQ1_VERSION {
        return Err(STATUS_INVALID_SNAPSHOT);
    }
    let flags = rd_u32(bytes, 8);
    if flags & !0x3 != 0 {
        return Err(STATUS_INVALID_SNAPSHOT);
    }
    let node_count = rd_u32(bytes, 12) as usize;
    if node_count > MAX_NODES {
        return Err(STATUS_INVALID_SNAPSHOT);
    }
    let root_index = rd_u32(bytes, 16);
    let doc_index = rd_u32(bytes, 20);
    let active_index = rd_u32(bytes, 24);
    let walk_roots_off = rd_u32(bytes, 28) as usize;
    let walk_roots_count = rd_u32(bytes, 32) as usize;
    let nodes_off = rd_u32(bytes, 36) as usize;
    let strings_off = rd_u32(bytes, 40) as usize;
    let strings_len = rd_u32(bytes, 44) as usize;
    let class_off = rd_u32(bytes, 48) as usize;
    let class_count = rd_u32(bytes, 52) as usize;
    let attr_off = rd_u32(bytes, 56) as usize;
    let attr_count = rd_u32(bytes, 60) as usize;
    let total_bytes = rd_u32(bytes, 64) as usize;
    let reserved = rd_u32(bytes, 68);
    if reserved != 0 {
        return Err(STATUS_INVALID_SNAPSHOT);
    }
    if total_bytes != bytes.len() {
        return Err(STATUS_INVALID_SNAPSHOT);
    }
    if strings_len % 2 != 0 {
        return Err(STATUS_INVALID_SNAPSHOT);
    }
    if ((flags & 1) != 0) != (doc_index != NO_INDEX) {
        return Err(STATUS_INVALID_SNAPSHOT);
    }
    if ((flags & 2) != 0) != (active_index != NO_INDEX) {
        return Err(STATUS_INVALID_SNAPSHOT);
    }
    table_span_ok(walk_roots_off, walk_roots_count, 4, 4, total_bytes)?;
    table_span_ok(nodes_off, node_count, VQ1_NODE_STRIDE, 4, total_bytes)?;
    table_span_ok(strings_off, strings_len, 1, 2, total_bytes)?;
    table_span_ok(class_off, class_count, VQ1_CLASS_REF_STRIDE, 4, total_bytes)?;
    table_span_ok(attr_off, attr_count, VQ1_ATTR_REF_STRIDE, 4, total_bytes)?;

    let mut strings = Vec::with_capacity(strings_len / 2);
    if strings_len > 0 {
        let raw = &bytes[strings_off..strings_off + strings_len];
        for chunk in raw.chunks_exact(2) {
            strings.push(u16::from_le_bytes([chunk[0], chunk[1]]));
        }
    }

    let mut walk_roots = Vec::with_capacity(walk_roots_count);
    for i in 0..walk_roots_count {
        walk_roots.push(rd_u32(bytes, walk_roots_off + i * 4));
    }

    let mut class_refs = Vec::with_capacity(class_count);
    for i in 0..class_count {
        let base = class_off + i * VQ1_CLASS_REF_STRIDE;
        class_refs.push((rd_u32(bytes, base), rd_u32(bytes, base + 4)));
    }

    let mut attr_refs = Vec::with_capacity(attr_count);
    for i in 0..attr_count {
        let base = attr_off + i * VQ1_ATTR_REF_STRIDE;
        attr_refs.push((
            rd_u32(bytes, base),
            rd_u32(bytes, base + 4),
            rd_u32(bytes, base + 8),
            rd_u32(bytes, base + 12),
        ));
    }

    let mut nodes = Vec::with_capacity(node_count);
    for i in 0..node_count {
        let base = nodes_off + i * VQ1_NODE_STRIDE;
        let row = NodeRow {
            parent: rd_u32(bytes, base),
            first_child: rd_u32(bytes, base + 4),
            last_child: rd_u32(bytes, base + 8),
            next_sibling: rd_u32(bytes, base + 12),
            prev_sibling: rd_u32(bytes, base + 16),
            child_count: rd_u32(bytes, base + 20),
            element_index: rd_u32(bytes, base + 24),
            sibling_count: rd_u32(bytes, base + 28),
            tag_off: rd_u32(bytes, base + 32),
            tag_len: rd_u32(bytes, base + 36),
            id_off: rd_u32(bytes, base + 40),
            id_len: rd_u32(bytes, base + 44),
            class_ref_index: rd_u32(bytes, base + 48),
            class_count: rd_u32(bytes, base + 52),
            attr_ref_index: rd_u32(bytes, base + 56),
            attr_count: rd_u32(bytes, base + 60),
            flags_a: rd_u32(bytes, base + 64),
            flags_b: rd_u32(bytes, base + 68),
            first_strong_dir: bytes[base + 72],
            is_template: bytes[base + 73] != 0,
            // bytes[base + 74..76] reserved
        };
        let row_reserved = u16::from_le_bytes([bytes[base + 74], bytes[base + 75]]);
        if row_reserved != 0 {
            return Err(STATUS_INVALID_SNAPSHOT);
        }
        if row.first_strong_dir > 2 {
            return Err(STATUS_INVALID_SNAPSHOT);
        }
        if bytes[base + 73] > 1 {
            return Err(STATUS_INVALID_SNAPSHOT);
        }
        if row.flags_a & !FLAGS_A_KNOWN_MASK != 0 {
            return Err(STATUS_INVALID_SNAPSHOT);
        }
        if row.flags_b & !FLAGS_B_KNOWN_MASK != 0 {
            return Err(STATUS_INVALID_SNAPSHOT);
        }
        nodes.push(row);
    }

    // ---- graph validation (status 2) ----
    let idx_ok = |v: u32| v == NO_INDEX || (v as usize) < node_count;
    if !idx_ok(root_index) || !idx_ok(doc_index) || !idx_ok(active_index) {
        return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
    }
    for &wr in &walk_roots {
        if wr as usize >= node_count {
            return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
        }
    }
    for &(off, len) in &class_refs {
        if !valid_str_ref(off, len, strings_len) {
            return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
        }
    }
    for &(noff, nlen, voff, vlen) in &attr_refs {
        if !valid_str_ref(noff, nlen, strings_len) || !valid_str_ref(voff, vlen, strings_len) {
            return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
        }
    }
    for n in &nodes {
        if !idx_ok(n.parent)
            || !idx_ok(n.first_child)
            || !idx_ok(n.last_child)
            || !idx_ok(n.next_sibling)
            || !idx_ok(n.prev_sibling)
        {
            return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
        }
        if !valid_str_ref(n.tag_off, n.tag_len, strings_len)
            || !valid_str_ref(n.id_off, n.id_len, strings_len)
        {
            return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
        }
        if n.class_count == 0 {
            if n.class_ref_index != NO_INDEX && n.class_ref_index as usize > class_refs.len() {
                return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
            }
        } else {
            let end = (n.class_ref_index as usize).checked_add(n.class_count as usize);
            if n.class_ref_index == NO_INDEX || end.map_or(true, |e| e > class_refs.len()) {
                return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
            }
        }
        if n.attr_count == 0 {
            if n.attr_ref_index != NO_INDEX && n.attr_ref_index as usize > attr_refs.len() {
                return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
            }
        } else {
            let end = (n.attr_ref_index as usize).checked_add(n.attr_count as usize);
            if n.attr_ref_index == NO_INDEX || end.map_or(true, |e| e > attr_refs.len()) {
                return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
            }
        }
        if n.element_index != NO_INDEX
            && (n.sibling_count == 0 || n.element_index >= n.sibling_count)
        {
            return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
        }
        if n.child_count == 0 {
            if n.first_child != NO_INDEX || n.last_child != NO_INDEX {
                return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
            }
        } else if n.first_child == NO_INDEX || n.last_child == NO_INDEX {
            return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
        }
    }

    // parent chain cycles
    let mut color = vec![0u8; node_count];
    for start in 0..node_count {
        if color[start] != 0 {
            continue;
        }
        let mut cur = start;
        loop {
            let ci = cur;
            match color[ci] {
                0 => {
                    color[ci] = 1;
                    let p = nodes[ci].parent;
                    if p == NO_INDEX {
                        break;
                    }
                    cur = p as usize;
                }
                1 => return Err(STATUS_INVALID_SNAPSHOT_GRAPH),
                _ => break,
            }
        }
        let mut cur = start;
        while color[cur] == 1 {
            color[cur] = 2;
            let p = nodes[cur].parent;
            if p == NO_INDEX {
                break;
            }
            cur = p as usize;
        }
    }

    // sibling symmetry + cycles
    for i in 0..node_count {
        let next = nodes[i].next_sibling;
        if next != NO_INDEX && nodes[next as usize].prev_sibling != i as u32 {
            return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
        }
        let prev = nodes[i].prev_sibling;
        if prev != NO_INDEX && nodes[prev as usize].next_sibling != i as u32 {
            return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
        }
    }
    let mut color = vec![0u8; node_count];
    for start in 0..node_count {
        if color[start] != 0 {
            continue;
        }
        let mut cur = start;
        loop {
            let ci = cur;
            match color[ci] {
                0 => {
                    color[ci] = 1;
                    let n = nodes[ci].next_sibling;
                    if n == NO_INDEX {
                        break;
                    }
                    cur = n as usize;
                }
                1 => return Err(STATUS_INVALID_SNAPSHOT_GRAPH),
                _ => break,
            }
        }
        let mut cur = start;
        while color[cur] == 1 {
            color[cur] = 2;
            let n = nodes[cur].next_sibling;
            if n == NO_INDEX {
                break;
            }
            cur = n as usize;
        }
    }

    // child chains: parent/prev/next consistency, counts, single parent.
    // Template children live in the template element's child list for
    // traversal, but their VNode parentNode is the template content fragment
    // (non-element), so their parentIndex is NO_INDEX.
    let mut child_seen = vec![false; node_count];
    let mut template_child = vec![false; node_count];
    for i in 0..node_count {
        let n = &nodes[i];
        if n.child_count == 0 {
            continue;
        }
        let mut cur = n.first_child;
        let mut prev = NO_INDEX;
        let mut count = 0u32;
        while cur != NO_INDEX {
            let ci = cur as usize;
            if ci >= node_count {
                return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
            }
            if nodes[ci].parent != i as u32 {
                if n.is_template && nodes[ci].parent == NO_INDEX {
                    template_child[ci] = true;
                } else {
                    return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
                }
            }
            if nodes[ci].prev_sibling != prev {
                return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
            }
            if child_seen[ci] {
                return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
            }
            child_seen[ci] = true;
            prev = cur;
            count = count.checked_add(1).ok_or(STATUS_INVALID_SNAPSHOT_GRAPH)?;
            if count > n.child_count {
                return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
            }
            cur = nodes[ci].next_sibling;
        }
        if count != n.child_count || prev != n.last_child {
            return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
        }
    }
    for i in 0..node_count {
        if nodes[i].parent != NO_INDEX && !child_seen[i] {
            return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
        }
        if nodes[i].parent == NO_INDEX && child_seen[i] && !template_child[i] {
            return Err(STATUS_INVALID_SNAPSHOT_GRAPH);
        }
    }

    Ok(Snapshot {
        flags,
        root_index,
        document_element_index: doc_index,
        active_element_index: active_index,
        walk_roots,
        nodes,
        strings,
        class_refs,
        attr_refs,
    })
}

// ---------------------------------------------------------------------------
// Matcher
// ---------------------------------------------------------------------------

struct Matcher<'a> {
    snap: &'a Snapshot,
    program: &'a QueryGroup,
}

impl<'a> Matcher<'a> {
    fn node(&self, node: u32) -> &'a NodeRow {
        &self.snap.nodes[node as usize]
    }

    fn slice(&self, off: u32, len: u32) -> &'a [u16] {
        if off == NO_INDEX {
            return &[];
        }
        // String refs are byte offsets into the UTF-16LE strings area.
        let start = off as usize / 2;
        let end = start + len as usize;
        if end > self.snap.strings.len() {
            return &[];
        }
        &self.snap.strings[start..end]
    }

    fn node_tag(&self, node: u32) -> &'a [u16] {
        let n = self.node(node);
        self.slice(n.tag_off, n.tag_len)
    }

    fn node_id(&self, node: u32) -> Option<&'a [u16]> {
        let n = self.node(node);
        if n.id_off == NO_INDEX {
            None
        } else {
            Some(self.slice(n.id_off, n.id_len))
        }
    }

    fn class_at(&self, node: u32, k: u32) -> &'a [u16] {
        let n = self.node(node);
        let r = self.snap.class_refs[(n.class_ref_index + k) as usize];
        self.slice(r.0, r.1)
    }

    fn attr_at(&self, node: u32, k: u32) -> (&'a [u16], &'a [u16]) {
        let n = self.node(node);
        let r = self.snap.attr_refs[(n.attr_ref_index + k) as usize];
        (self.slice(r.0, r.1), self.slice(r.2, r.3))
    }

    fn flag_a(&self, node: u32, bit: u32) -> bool {
        self.node(node).flags_a & bit != 0
    }

    fn flag_b(&self, node: u32, bit: u32) -> bool {
        self.node(node).flags_b & bit != 0
    }

    fn attr_lookup_units(&self, node: u32, want: &[u16]) -> Option<&'a [u16]> {
        let n = self.node(node);
        for k in 0..n.attr_count {
            let (name, value) = self.attr_at(node, k);
            if name == want {
                return Some(value);
            }
        }
        None
    }

    fn attr_lookup_canonical(&self, node: u32, name: &[u16]) -> Option<&'a [u16]> {
        let is_svg = self.flag_b(node, STATE_IS_SVG);
        let want = canonical_attr_units(name, is_svg);
        self.attr_lookup_units(node, &want)
    }

    fn has_class(&self, node: u32, class: &[u16]) -> bool {
        let n = self.node(node);
        for k in 0..n.class_count {
            if self.class_at(node, k) == class {
                return true;
            }
        }
        false
    }

    fn parent(&self, node: u32) -> u32 {
        self.node(node).parent
    }

    fn prev_sibling(&self, node: u32) -> u32 {
        self.node(node).prev_sibling
    }

    fn next_sibling(&self, node: u32) -> u32 {
        self.node(node).next_sibling
    }

    fn first_sibling(&self, node: u32) -> u32 {
        let mut cur = node;
        loop {
            let p = self.prev_sibling(cur);
            if p == NO_INDEX {
                return cur;
            }
            cur = p;
        }
    }

    fn siblings(&self, node: u32) -> Vec<u32> {
        let mut out = Vec::new();
        let mut cur = self.first_sibling(node);
        loop {
            out.push(cur);
            let next = self.next_sibling(cur);
            if next == NO_INDEX {
                break;
            }
            cur = next;
        }
        out
    }

    fn type_index(&self, node: u32) -> i64 {
        let tag = self.node_tag(node);
        let mut idx: i64 = 0;
        let mut cur = self.first_sibling(node);
        loop {
            if cur == node {
                return idx;
            }
            if self.node_tag(cur) == tag {
                idx += 1;
            }
            let next = self.next_sibling(cur);
            if next == NO_INDEX {
                break;
            }
            cur = next;
        }
        -1
    }

    fn type_count(&self, node: u32) -> i64 {
        let tag = self.node_tag(node);
        let mut count: i64 = 0;
        let mut cur = self.first_sibling(node);
        loop {
            if self.node_tag(cur) == tag {
                count += 1;
            }
            let next = self.next_sibling(cur);
            if next == NO_INDEX {
                break;
            }
            cur = next;
        }
        count
    }

    fn is_ancestor_or_self(&self, ancestor: u32, node: u32) -> bool {
        let mut cur = node;
        loop {
            if cur == ancestor {
                return true;
            }
            let p = self.parent(cur);
            if p == NO_INDEX {
                return false;
            }
            cur = p;
        }
    }

    fn matches_any_group(&self, node: u32, groups: &[QueryComplex], scope: u32) -> bool {
        groups
            .iter()
            .any(|parts| !parts.is_empty() && self.matches_complex_at(node, parts, parts.len() - 1, scope))
    }

    fn matches_complex_at(
        &self,
        node: u32,
        parts: &[QueryPart],
        idx: usize,
        scope: u32,
    ) -> bool {
        if !self.matches_compound(node, &parts[idx].compound, scope) {
            return false;
        }
        if idx == 0 {
            return true;
        }
        let comb = parts[idx].combinator;
        match comb {
            2 => {
                let p = self.parent(node);
                p != NO_INDEX && self.matches_complex_at(p, parts, idx - 1, scope)
            }
            1 => {
                let mut p = self.parent(node);
                while p != NO_INDEX {
                    if self.matches_complex_at(p, parts, idx - 1, scope) {
                        return true;
                    }
                    p = self.parent(p);
                }
                false
            }
            3 => {
                let s = self.prev_sibling(node);
                s != NO_INDEX && self.matches_complex_at(s, parts, idx - 1, scope)
            }
            4 => {
                let mut s = self.prev_sibling(node);
                while s != NO_INDEX {
                    if self.matches_complex_at(s, parts, idx - 1, scope) {
                        return true;
                    }
                    s = self.prev_sibling(s);
                }
                false
            }
            _ => false,
        }
    }

    fn matches_compound(&self, node: u32, c: &QueryCompound, scope: u32) -> bool {
        if c.unsupported {
            return false;
        }
        if let Some(tag) = &c.tag {
            if !units_eq_ascii(tag, "*") && self.node_tag(node) != tag.as_slice() {
                return false;
            }
        }
        if let Some(id) = &c.id {
            match self.node_id(node) {
                Some(v) if v == id.as_slice() => {}
                _ => return false,
            }
        }
        for class in &c.classes {
            if !self.has_class(node, class) {
                return false;
            }
        }
        for attr in &c.attrs {
            if !self.matches_attr(node, attr) {
                return false;
            }
        }
        for pseudo in &c.pseudos {
            if !self.matches_pseudo(node, pseudo, scope) {
                return false;
            }
        }
        true
    }

    fn matches_attr(&self, node: u32, a: &QueryAttr) -> bool {
        let Some(val) = self.attr_lookup_canonical(node, &a.name) else {
            return false;
        };
        let op = a.op;
        if op == AttrOp::None {
            return true;
        }
        let expected = a.value.as_deref().unwrap_or(&[]);
        if a.case_insensitive {
            let v = js_lower(val);
            let e = js_lower(expected);
            attr_op_matches(op, &v, &e)
        } else {
            attr_op_matches(op, val, expected)
        }
    }

    fn matches_pseudo(&self, node: u32, p: &QueryPseudo, scope: u32) -> bool {
        let name = &p.name;
        if units_eq_ascii(name, "not") {
            return match &p.kind {
                QueryPseudoKind::Groups(groups) => !self.matches_any_group(node, groups, scope),
                _ => false,
            };
        }
        if units_eq_ascii(name, "is")
            || units_eq_ascii(name, "where")
            || units_eq_ascii(name, "matches")
        {
            return match &p.kind {
                QueryPseudoKind::Groups(groups) => self.matches_any_group(node, groups, scope),
                _ => false,
            };
        }
        if units_eq_ascii(name, "has") {
            return match &p.kind {
                QueryPseudoKind::Has(rels) => rels
                    .iter()
                    .any(|rel| self.matches_has_relative(node, rel)),
                _ => false,
            };
        }
        // Structural pseudos.
        if units_eq_ascii(name, "first-child") {
            return self.node(node).element_index == 0;
        }
        if units_eq_ascii(name, "last-child") {
            let n = self.node(node);
            return n.element_index != NO_INDEX
                && n.sibling_count != 0
                && n.element_index + 1 == n.sibling_count;
        }
        if units_eq_ascii(name, "only-child") {
            let n = self.node(node);
            return n.element_index == 0 && n.sibling_count == 1;
        }
        if units_eq_ascii(name, "nth-child") {
            return match &p.kind {
                QueryPseudoKind::Nth { a, b } => {
                    let n = self.node(node);
                    let idx = if n.element_index == NO_INDEX {
                        0
                    } else {
                        n.element_index as i64 + 1
                    };
                    match_nth(idx, *a, *b)
                }
                QueryPseudoKind::NthOf { a, b, of_groups } => {
                    let sibs = self.siblings(node);
                    self.nth_of_matches(node, &sibs, *a, *b, of_groups, scope, false)
                }
                _ => false,
            };
        }
        if units_eq_ascii(name, "nth-last-child") {
            return match &p.kind {
                QueryPseudoKind::Nth { a, b } => {
                    let n = self.node(node);
                    let idx = if n.element_index == NO_INDEX {
                        n.sibling_count as i64 + 1
                    } else {
                        n.sibling_count as i64 - n.element_index as i64
                    };
                    match_nth(idx, *a, *b)
                }
                QueryPseudoKind::NthOf { a, b, of_groups } => {
                    let sibs = self.siblings(node);
                    self.nth_of_matches(node, &sibs, *a, *b, of_groups, scope, true)
                }
                _ => false,
            };
        }
        if units_eq_ascii(name, "first-of-type") {
            return self.type_index(node) == 0;
        }
        if units_eq_ascii(name, "last-of-type") {
            let ti = self.type_index(node);
            return ti >= 0 && ti == self.type_count(node) - 1;
        }
        if units_eq_ascii(name, "only-of-type") {
            return self.type_index(node) == 0 && self.type_count(node) == 1;
        }
        if units_eq_ascii(name, "nth-of-type") {
            return match &p.kind {
                QueryPseudoKind::Nth { a, b } => {
                    let ti = self.type_index(node);
                    let idx = if ti < 0 { 0 } else { ti + 1 };
                    match_nth(idx, *a, *b)
                }
                QueryPseudoKind::NthOf { a, b, of_groups } => {
                    let tag = self.node_tag(node);
                    let sibs: Vec<u32> = self
                        .siblings(node)
                        .into_iter()
                        .filter(|&s| self.node_tag(s) == tag)
                        .collect();
                    self.nth_of_matches(node, &sibs, *a, *b, of_groups, scope, false)
                }
                _ => false,
            };
        }
        if units_eq_ascii(name, "nth-last-of-type") {
            return match &p.kind {
                QueryPseudoKind::Nth { a, b } => {
                    let ti = self.type_index(node);
                    let idx = self.type_count(node) - ti;
                    match_nth(idx, *a, *b)
                }
                QueryPseudoKind::NthOf { a, b, of_groups } => {
                    let tag = self.node_tag(node);
                    let sibs: Vec<u32> = self
                        .siblings(node)
                        .into_iter()
                        .filter(|&s| self.node_tag(s) == tag)
                        .collect();
                    self.nth_of_matches(node, &sibs, *a, *b, of_groups, scope, true)
                }
                _ => false,
            };
        }
        if units_eq_ascii(name, "empty") {
            let n = self.node(node);
            return n.child_count == 0 && !self.flag_b(node, STATE_HAS_NON_EMPTY_TEXT_CHILD);
        }
        if units_eq_ascii(name, "root") {
            let doc = self.snap.document_element_index;
            return doc != NO_INDEX && node == doc;
        }
        if units_eq_ascii(name, "scope") {
            return scope != NO_INDEX && node == scope;
        }
        // State pseudos.
        if units_eq_ascii(name, "checked") {
            return self.flag_a(node, PSEUDO_CHECKED) || self.flag_b(node, STATE_CHECKED_NATURAL);
        }
        if units_eq_ascii(name, "disabled") {
            return self.flag_b(node, STATE_DISABLEABLE) && self.flag_b(node, STATE_EFFECTIVE_DISABLED);
        }
        if units_eq_ascii(name, "enabled") {
            return self.flag_b(node, STATE_DISABLEABLE) && !self.flag_b(node, STATE_EFFECTIVE_DISABLED);
        }
        if units_eq_ascii(name, "required") {
            return self.flag_a(node, PSEUDO_REQUIRED) || self.flag_b(node, STATE_REQUIRED_NATURAL);
        }
        if units_eq_ascii(name, "optional") {
            return self.flag_a(node, PSEUDO_OPTIONAL) || self.flag_b(node, STATE_OPTIONAL_NATURAL);
        }
        if units_eq_ascii(name, "read-write") {
            if self.flag_a(node, PSEUDO_READ_WRITE) {
                return true;
            }
            if self.flag_a(node, PSEUDO_READ_ONLY) {
                return false;
            }
            return self.flag_b(node, STATE_WRITABLE_NATURAL);
        }
        if units_eq_ascii(name, "read-only") {
            if self.flag_a(node, PSEUDO_READ_WRITE) {
                return false;
            }
            if self.flag_a(node, PSEUDO_READ_ONLY) {
                return true;
            }
            return !self.flag_b(node, STATE_WRITABLE_NATURAL);
        }
        if units_eq_ascii(name, "focus") || units_eq_ascii(name, "focus-visible") {
            let bit = if units_eq_ascii(name, "focus") {
                PSEUDO_FOCUS
            } else {
                PSEUDO_FOCUS_VISIBLE
            };
            if self.flag_a(node, bit) {
                return true;
            }
            let active = self.snap.active_element_index;
            return active != NO_INDEX && active == node;
        }
        if units_eq_ascii(name, "focus-within") {
            if self.flag_a(node, PSEUDO_FOCUS_WITHIN) {
                return true;
            }
            let active = self.snap.active_element_index;
            return active != NO_INDEX && self.is_ancestor_or_self(node, active);
        }
        if units_eq_ascii(name, "valid") {
            return self.flag_a(node, PSEUDO_VALID) || self.flag_b(node, STATE_VALID_NATURAL);
        }
        if units_eq_ascii(name, "invalid") {
            return self.flag_a(node, PSEUDO_INVALID) || self.flag_b(node, STATE_INVALID_NATURAL);
        }
        if units_eq_ascii(name, "in-range") {
            return self.flag_a(node, PSEUDO_IN_RANGE) || self.flag_b(node, STATE_IN_RANGE_NATURAL);
        }
        if units_eq_ascii(name, "out-of-range") {
            return self.flag_a(node, PSEUDO_OUT_OF_RANGE)
                || self.flag_b(node, STATE_OUT_OF_RANGE_NATURAL);
        }
        if units_eq_ascii(name, "indeterminate") {
            return self.flag_a(node, PSEUDO_INDETERMINATE)
                || self.flag_b(node, STATE_INDETERMINATE_NATURAL);
        }
        if units_eq_ascii(name, "default") {
            return self.flag_a(node, PSEUDO_DEFAULT) || self.flag_b(node, STATE_DEFAULT_NATURAL);
        }
        if units_eq_ascii(name, "placeholder-shown") {
            return self.flag_a(node, PSEUDO_PLACEHOLDER_SHOWN)
                || self.flag_b(node, STATE_PLACEHOLDER_SHOWN_NATURAL);
        }
        if units_eq_ascii(name, "link") {
            return self.flag_a(node, PSEUDO_LINK) || self.flag_b(node, STATE_LINK_NATURAL);
        }
        if units_eq_ascii(name, "any-link") {
            return self.flag_a(node, PSEUDO_ANY_LINK) || self.flag_b(node, STATE_LINK_NATURAL);
        }
        if units_eq_ascii(name, "local-link") {
            return self.flag_a(node, PSEUDO_LOCAL_LINK)
                || self.flag_b(node, STATE_LOCAL_LINK_NATURAL);
        }
        if units_eq_ascii(name, "lang") {
            if self.flag_a(node, PSEUDO_LANG) {
                return true;
            }
            return match &p.kind {
                QueryPseudoKind::Arg(arg) => self.lang_matches(node, arg),
                _ => false,
            };
        }
        if units_eq_ascii(name, "dir") {
            if self.flag_a(node, PSEUDO_DIR) {
                return true;
            }
            return match &p.kind {
                QueryPseudoKind::Arg(arg) => self.dir_matches(node, arg),
                _ => false,
            };
        }
        if units_eq_ascii(name, "hover") {
            return self.flag_a(node, PSEUDO_HOVER);
        }
        if units_eq_ascii(name, "active") {
            return self.flag_a(node, PSEUDO_ACTIVE);
        }
        if units_eq_ascii(name, "visited") {
            return self.flag_a(node, PSEUDO_VISITED);
        }
        if units_eq_ascii(name, "target") {
            return self.flag_a(node, PSEUDO_TARGET);
        }
        if units_eq_ascii(name, "autofill") {
            return self.flag_a(node, PSEUDO_AUTOFILL);
        }
        if units_eq_ascii(name, "user-invalid") {
            return self.flag_a(node, PSEUDO_USER_INVALID);
        }
        if units_eq_ascii(name, "user-valid") {
            return self.flag_a(node, PSEUDO_USER_VALID);
        }
        false
    }

    fn lang_matches(&self, node: u32, arg: &[u16]) -> bool {
        let want = js_lower(js_trim_units(arg));
        if want.is_empty() {
            return false;
        }
        let mut cur = node;
        while cur != NO_INDEX {
            let own = match self.attr_lookup_units(cur, &ascii_units("xml:lang")) {
                Some(v) => Some(v),
                None => self.attr_lookup_units(cur, &ascii_units("lang")),
            };
            if let Some(v) = own {
                let trimmed = js_trim_units(v);
                if !trimmed.is_empty() {
                    let have = js_lower(trimmed);
                    if have == want {
                        return true;
                    }
                    return have.len() > want.len()
                        && have[..want.len()] == want[..]
                        && have[want.len()] == b'-' as u16;
                }
            }
            cur = self.parent(cur);
        }
        false
    }

    fn dir_matches(&self, node: u32, arg: &[u16]) -> bool {
        let want = js_lower(js_trim_units(arg));
        let want_ltr = units_eq_ascii(&want, "ltr");
        let want_rtl = units_eq_ascii(&want, "rtl");
        if !want_ltr && !want_rtl {
            return false;
        }
        let mut cur = node;
        while cur != NO_INDEX {
            if let Some(own) = self.attr_lookup_units(cur, &ascii_units("dir")) {
                let v = js_lower(js_trim_units(own));
                if units_eq_ascii(&v, "ltr") || units_eq_ascii(&v, "rtl") {
                    return if want_ltr {
                        units_eq_ascii(&v, "ltr")
                    } else {
                        units_eq_ascii(&v, "rtl")
                    };
                }
                if units_eq_ascii(&v, "auto") {
                    return match self.node(node).first_strong_dir {
                        1 => want_ltr,
                        2 => want_rtl,
                        _ => false,
                    };
                }
            }
            cur = self.parent(cur);
        }
        false
    }

    fn nth_of_matches(
        &self,
        node: u32,
        sibs: &[u32],
        a: f64,
        b: f64,
        of_groups: &[QueryComplex],
        scope: u32,
        from_end: bool,
    ) -> bool {
        if !self.matches_any_group(node, of_groups, scope) {
            return false;
        }
        let mut filtered: Vec<u32> = Vec::new();
        for &s in sibs {
            if self.matches_any_group(s, of_groups, scope) {
                filtered.push(s);
            }
        }
        let Some(idx) = filtered.iter().position(|&s| s == node) else {
            return false;
        };
        let pos = if from_end {
            (filtered.len() - idx) as i64
        } else {
            idx as i64 + 1
        };
        match_nth(pos, a, b)
    }

    fn collect_descendants(&self, root: u32, out: &mut Vec<u32>) {
        let mut child = self.node(root).first_child;
        while child != NO_INDEX {
            out.push(child);
            self.collect_descendants(child, out);
            child = self.next_sibling(child);
        }
    }

    fn matches_has_relative(&self, anchor: u32, rel: &QueryRelative) -> bool {
        let parts = &rel.parts;
        if parts.is_empty() {
            return false;
        }
        let lead = rel.combinator;
        let mut candidates: Vec<u32> = Vec::new();
        match lead {
            1 | 2 => self.collect_descendants(anchor, &mut candidates),
            3 | 4 => {
                let mut sib = self.next_sibling(anchor);
                if lead == 3 {
                    if sib != NO_INDEX {
                        candidates.push(sib);
                        self.collect_descendants(sib, &mut candidates);
                    }
                } else {
                    while sib != NO_INDEX {
                        candidates.push(sib);
                        self.collect_descendants(sib, &mut candidates);
                        sib = self.next_sibling(sib);
                    }
                }
            }
            _ => return false,
        }
        candidates
            .into_iter()
            .any(|cand| self.matches_has_chain(cand, parts, parts.len() - 1, anchor, lead))
    }

    fn matches_has_chain(
        &self,
        el: u32,
        parts: &[QueryPart],
        idx: usize,
        anchor: u32,
        lead: u8,
    ) -> bool {
        if !self.matches_compound(el, &parts[idx].compound, anchor) {
            return false;
        }
        if idx == 0 {
            return match lead {
                2 => self.parent(el) == anchor,
                3 => self.prev_sibling(el) == anchor,
                4 => {
                    let mut sib = self.prev_sibling(el);
                    while sib != NO_INDEX {
                        if sib == anchor {
                            return true;
                        }
                        sib = self.prev_sibling(sib);
                    }
                    false
                }
                1 => {
                    if el == anchor && compound_refers_to_scope(&parts[idx].compound) {
                        return true;
                    }
                    let mut cur = self.parent(el);
                    while cur != NO_INDEX {
                        if cur == anchor {
                            return true;
                        }
                        cur = self.parent(cur);
                    }
                    false
                }
                _ => false,
            };
        }
        let comb = parts[idx].combinator;
        match comb {
            2 => {
                let par = self.parent(el);
                par != NO_INDEX && self.matches_has_chain(par, parts, idx - 1, anchor, lead)
            }
            1 => {
                let mut par = self.parent(el);
                while par != NO_INDEX {
                    if self.matches_has_chain(par, parts, idx - 1, anchor, lead) {
                        return true;
                    }
                    if par == anchor {
                        break;
                    }
                    par = self.parent(par);
                }
                false
            }
            3 => {
                let sib = self.prev_sibling(el);
                sib != NO_INDEX && self.matches_has_chain(sib, parts, idx - 1, anchor, lead)
            }
            4 => {
                let mut sib = self.prev_sibling(el);
                while sib != NO_INDEX {
                    if self.matches_has_chain(sib, parts, idx - 1, anchor, lead) {
                        return true;
                    }
                    sib = self.prev_sibling(sib);
                }
                false
            }
            _ => false,
        }
    }
}

fn compound_refers_to_scope(c: &QueryCompound) -> bool {
    if c.unsupported {
        return false;
    }
    for p in &c.pseudos {
        if units_eq_ascii(&p.name, "scope") {
            return true;
        }
        if units_eq_ascii(&p.name, "is")
            || units_eq_ascii(&p.name, "where")
            || units_eq_ascii(&p.name, "matches")
        {
            if let QueryPseudoKind::Groups(groups) = &p.kind {
                if groups.iter().any(|g| {
                    g.len() == 1 && compound_refers_to_scope(&g[0].compound)
                }) {
                    return true;
                }
            }
        }
    }
    false
}

fn is_ascii_ws(u: u16) -> bool {
    matches!(u, 0x20 | 0x09 | 0x0a | 0x0c | 0x0d)
}

fn attr_op_matches(op: AttrOp, val: &[u16], expected: &[u16]) -> bool {
    match op {
        AttrOp::None => true,
        AttrOp::Equals => val == expected,
        AttrOp::Includes => {
            if expected.is_empty() || expected.iter().any(|&u| is_ascii_ws(u)) {
                return false;
            }
            let n = val.len();
            let mut vi = 0usize;
            while vi < n {
                while vi < n && is_ascii_ws(val[vi]) {
                    vi += 1;
                }
                if vi >= n {
                    break;
                }
                let mut vj = vi + 1;
                while vj < n && !is_ascii_ws(val[vj]) {
                    vj += 1;
                }
                if vj - vi == expected.len() && &val[vi..vj] == expected {
                    return true;
                }
                vi = vj;
            }
            false
        }
        AttrOp::DashMatch => {
            val == expected
                || (val.len() > expected.len()
                    && &val[..expected.len()] == expected
                    && val[expected.len()] == b'-' as u16)
        }
        AttrOp::Prefix => !expected.is_empty() && val.len() >= expected.len() && &val[..expected.len()] == expected,
        AttrOp::Suffix => {
            !expected.is_empty()
                && val.len() >= expected.len()
                && &val[val.len() - expected.len()..] == expected
        }
        AttrOp::Substring => {
            !expected.is_empty()
                && val.len() >= expected.len()
                && val.windows(expected.len()).any(|w| w == expected)
        }
    }
}

/// `matchNth(index1Based, a, b)` from query.mjs.
fn match_nth(index1based: i64, a: f64, b: f64) -> bool {
    if a == 0.0 {
        return index1based as f64 == b;
    }
    let diff = index1based as f64 - b;
    if diff % a != 0.0 {
        return false;
    }
    diff / a >= 0.0
}

// ---------------------------------------------------------------------------
// Query execution
// ---------------------------------------------------------------------------

fn push_result(out: &mut Vec<u32>, value: u32) -> Result<(), u32> {
    if out.len() >= u32::MAX as usize {
        return Err(STATUS_RESULT_OVERFLOW);
    }
    out.push(value);
    Ok(())
}

fn walk_preorder(
    m: &Matcher<'_>,
    node: u32,
    root_index: u32,
    scope: u32,
    out: &mut Vec<u32>,
    first_only: bool,
) -> Result<bool, u32> {
    if m.matches_any_group(node, m.program, scope) {
        push_result(out, node)?;
        if first_only {
            return Ok(true);
        }
    }
    let is_template = m.node(node).is_template;
    let is_query_root = root_index != NO_INDEX && node == root_index;
    if is_template && !is_query_root {
        return Ok(false);
    }
    let mut child = m.node(node).first_child;
    while child != NO_INDEX {
        if walk_preorder(m, child, root_index, scope, out, first_only)? {
            return Ok(true);
        }
        child = m.next_sibling(child);
    }
    Ok(false)
}

/// Run a decoded query program over a decoded snapshot.
///
/// Modes: `0` ALL (walk `walk_roots` pre-order with template inertness, all
/// matches), `1` FIRST (first match only), `2` MATCHES (evaluate
/// `target_index` with `scope_index`), `3` CLOSEST (walk `target_index`
/// parent chain, first match with `scope_index`). `scope_index == NO_INDEX`
/// means the query scope is a non-element object (document/fragment), so
/// `:scope` never matches.
pub fn run_query(
    snap: &Snapshot,
    program: &QueryGroup,
    mode: u32,
    target_index: u32,
    scope_index: u32,
) -> Result<Vec<u32>, u32> {
    if mode > 3 {
        return Err(STATUS_INVALID_MODE);
    }
    let m = Matcher { snap, program };
    let node_count = snap.nodes.len();
    match mode {
        MODE_ALL | MODE_FIRST => {
            if scope_index != NO_INDEX && scope_index as usize >= node_count {
                return Err(STATUS_INVALID_SCOPE);
            }
            let first_only = mode == MODE_FIRST;
            let mut out = Vec::new();
            for &wr in &snap.walk_roots {
                if walk_preorder(&m, wr, snap.root_index, scope_index, &mut out, first_only)? {
                    break;
                }
            }
            Ok(out)
        }
        MODE_MATCHES => {
            if target_index as usize >= node_count {
                return Err(STATUS_INVALID_TARGET);
            }
            if scope_index != NO_INDEX && scope_index as usize >= node_count {
                return Err(STATUS_INVALID_SCOPE);
            }
            if m.matches_any_group(target_index, program, scope_index) {
                Ok(vec![target_index])
            } else {
                Ok(Vec::new())
            }
        }
        MODE_CLOSEST => {
            if target_index as usize >= node_count {
                return Err(STATUS_INVALID_TARGET);
            }
            if scope_index != NO_INDEX && scope_index as usize >= node_count {
                return Err(STATUS_INVALID_SCOPE);
            }
            let mut cur = target_index;
            while cur != NO_INDEX {
                if m.matches_any_group(cur, program, scope_index) {
                    return Ok(vec![cur]);
                }
                cur = m.parent(cur);
            }
            Ok(Vec::new())
        }
        _ => Err(STATUS_INVALID_MODE),
    }
}

/// Convenience entry point: decode program + snapshot bytes and run the
/// query. Status vocabulary matches the ABI (1/2 snapshot, 3 program, 4 mode,
/// 5 target, 6 scope, 7 overflow).
pub fn query_bytes(
    snapshot_bytes: &[u8],
    program_bytes: &[u8],
    mode: u32,
    target_index: u32,
    scope_index: u32,
) -> Result<Vec<u32>, u32> {
    if mode > 3 {
        return Err(STATUS_INVALID_MODE);
    }
    if program_bytes.is_empty() {
        return Err(STATUS_EMPTY_PROGRAM);
    }
    let program = decode_query_program(program_bytes)?;
    let snap = decode_snapshot(snapshot_bytes)?;
    run_query(&snap, &program, mode, target_index, scope_index)
}

// ---------------------------------------------------------------------------
// ABI state (default-off `selector-query` feature)
// ---------------------------------------------------------------------------

#[cfg(feature = "selector-query")]
pub mod abi_state {
    use super::*;
    use std::cell::RefCell;

    pub struct QueryState {
        /// 4-byte-aligned CSP1 program buffer staged by
        /// `air_style_selector_query_program_ensure` (`len` valid bytes).
        pub program: Vec<u32>,
        pub program_len: usize,
        /// Result node-index array from the last successful query.
        pub results: Vec<u32>,
    }

    impl Default for QueryState {
        fn default() -> Self {
            QueryState {
                program: Vec::new(),
                program_len: 0,
                results: Vec::new(),
            }
        }
    }

    thread_local! {
        static QUERY_STATE: RefCell<QueryState> = RefCell::new(QueryState::default());
    }

    /// Materialize the thread-local query state (embedder `init` hook).
    pub fn touch_state() {
        QUERY_STATE.with(|cell| {
            let _ = cell.borrow();
        });
    }

    /// Stage a program buffer of `len` bytes and return its 4-byte-aligned
    /// base pointer as `usize` (`0` fail-closed: `len == 0`,
    /// `len > MAX_PROGRAM_BYTES` or allocation failure). Resets the previous
    /// program and result buffer.
    pub fn program_ensure(len: usize) -> usize {
        if len == 0 || len > MAX_PROGRAM_BYTES {
            return 0;
        }
        let words = len.div_ceil(4);
        QUERY_STATE.with(|cell| {
            let mut st = cell.borrow_mut();
            st.results.clear();
            st.program.clear();
            st.program_len = 0;
            if st.program.try_reserve_exact(words).is_err() {
                return 0;
            }
            st.program.resize(words, 0);
            st.program_len = len;
            st.program.as_mut_ptr() as usize
        })
    }

    /// Copy `len` bytes at `ptr` out of the staged query program buffer when
    /// the span lies inside it. `Ok(None)` = pointer outside this buffer;
    /// `Err(12)` = inside the buffer but not 4-byte aligned.
    pub fn program_copy_span(ptr: usize, len: usize) -> Result<Option<Vec<u8>>, u32> {
        QUERY_STATE.with(|cell| {
            let st = cell.borrow();
            if st.program_len == 0 || len == 0 {
                return Ok(None);
            }
            let base = st.program.as_ptr() as usize;
            let total = st.program.len() * 4;
            let Some(rel) = ptr.checked_sub(base) else {
                return Ok(None);
            };
            if rel > total {
                return Ok(None);
            }
            let Some(end) = rel.checked_add(len) else {
                return Ok(None);
            };
            if end > st.program_len {
                return Ok(None);
            }
            if ptr % 4 != 0 {
                return Err(crate::STATUS_INPUT_MISALIGNED);
            }
            let words = &st.program[..st.program.len()];
            let mut bytes = Vec::with_capacity(words.len() * 4);
            for w in words {
                bytes.extend_from_slice(&w.to_le_bytes());
            }
            Ok(Some(bytes[rel..rel + len].to_vec()))
        })
    }

    pub fn set_results(results: Vec<u32>) {
        QUERY_STATE.with(|cell| {
            cell.borrow_mut().results = results;
        });
    }

    pub fn clear_results() {
        QUERY_STATE.with(|cell| {
            cell.borrow_mut().results.clear();
        });
    }

    pub fn result_count() -> u32 {
        QUERY_STATE.with(|cell| cell.borrow().results.len() as u32)
    }

    pub fn result_ptr() -> u32 {
        QUERY_STATE.with(|cell| {
            let st = cell.borrow();
            if st.results.is_empty() {
                0
            } else {
                st.results.as_ptr() as usize as u32
            }
        })
    }

    /// Test/embedding accessor (owned copy).
    pub fn results() -> Vec<u32> {
        QUERY_STATE.with(|cell| cell.borrow().results.clone())
    }
}
