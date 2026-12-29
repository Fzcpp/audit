//! Native APR1 v1 decoder.
//!
//! Mirrors the wire format and validation rules of
//! `tools/air-compiler/precompiled-rules.mjs` (`decodePrecompiledRules`):
//! magic "APR1", version 1, flags (diagnostics bit 0, buckets bit 1), a
//! UTF-16 code-unit string pool, the selector AST (list/complex/compound/
//! type/universal/id/class/attr/pseudo), declarations, media, specificity,
//! order, rule metadata, diagnostics and selector buckets. Decoding is
//! fail-closed and atomic: errors map to a status code and leave the caller's
//! previous rule table untouched.

pub const APR1_MAGIC: [u8; 4] = *b"APR1";
pub const APR1_VERSION: u32 = 1;

pub const ERR_OK: u32 = 0;
pub const ERR_TRUNCATED: u32 = 1;
pub const ERR_BAD_MAGIC: u32 = 2;
pub const ERR_BAD_VERSION: u32 = 3;
pub const ERR_BAD_FLAGS: u32 = 4;
pub const ERR_LIMIT: u32 = 5;
pub const ERR_BAD_TAG: u32 = 6;
pub const ERR_BAD_VALUE: u32 = 7;
pub const ERR_NON_FINITE: u32 = 8;
pub const ERR_TRAILING: u32 = 9;

const FLAG_HAS_DIAGNOSTICS: u32 = 1;
const FLAG_HAS_BUCKETS: u32 = 2;
const KNOWN_FLAGS: u32 = FLAG_HAS_DIAGNOSTICS | FLAG_HAS_BUCKETS;

const TAG_LIST: u8 = 1;
const TAG_COMPLEX: u8 = 2;
const TAG_COMPOUND: u8 = 3;
const TAG_TYPE: u8 = 4;
const TAG_UNIVERSAL: u8 = 5;
const TAG_ID: u8 = 6;
const TAG_CLASS: u8 = 7;
const TAG_ATTR: u8 = 8;
const TAG_PSEUDO: u8 = 9;

const MAX_AST_DEPTH: usize = 128;
const MAX_AST_NODES: usize = 1_000_000;
const MAX_ARRAY_ITEMS: usize = 1_000_000;
const MAX_STRING_UNITS: usize = 0x3fffffff;
const MIN_RULE_BYTES: usize = 64;
const MIN_DIAGNOSTIC_BYTES: usize = 6;
const MIN_BUCKET_BYTES: usize = 8;

const SIMPLE_PSEUDO_NAMES: &[&str] = &[
    "hover",
    "active",
    "focus",
    "focus-visible",
    "focus-within",
    "disabled",
    "checked",
    "enabled",
    "first-child",
    "last-child",
    "only-child",
    "first-of-type",
    "last-of-type",
    "only-of-type",
    "empty",
    "root",
];
const SELECTOR_LIST_PSEUDO_NAMES: &[&str] = &["not", "is", "where"];
const NTH_PSEUDO_NAMES: &[&str] = &["nth-child", "nth-last-child", "nth-of-type", "nth-last-of-type"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Apr1Error(pub u32);

impl Apr1Error {
    /// JS constructor name the matching `decodePrecompiledRules` failure uses
    /// ("RangeError" for structural/limit/range failures, "TypeError" for
    /// corrupt node kinds/flags).
    pub fn js_kind(self) -> &'static str {
        match self.0 {
            ERR_BAD_TAG | ERR_BAD_VALUE => "TypeError",
            _ => "RangeError",
        }
    }

    pub fn code(self) -> u32 {
        self.0
    }
}

pub type StrId = u32;
pub type ComplexId = u32;
pub type CompoundId = u32;
pub type SimpleId = u32;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Spec(pub [u32; 3]);

#[derive(Debug, Clone, PartialEq)]
pub enum PseudoKind {
    Simple,
    Selectors(Vec<ComplexId>),
    Has(Vec<Relative>),
    Nth {
        a: f64,
        b: f64,
        arg: StrId,
        of: Option<Vec<ComplexId>>,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct Relative {
    pub anchor: u8,
    pub selector: ComplexId,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Simple {
    Type {
        name: StrId,
        spec: Spec,
    },
    Universal {
        spec: Spec,
    },
    Id {
        name: StrId,
        spec: Spec,
    },
    Class {
        name: StrId,
        spec: Spec,
    },
    Attr {
        name: StrId,
        op: u8,
        value: Option<StrId>,
        case_insensitive: bool,
        spec: Spec,
    },
    Pseudo {
        name: StrId,
        kind: PseudoKind,
        spec: Spec,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Compound {
    pub pseudo_element: Option<StrId>,
    pub simples: Vec<SimpleId>,
    pub spec: Spec,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Complex {
    pub pseudo_element: Option<StrId>,
    pub parts: Vec<CompoundId>,
    pub combinators: Vec<u8>,
    pub spec: Spec,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListAst {
    pub text: StrId,
    pub selectors: Vec<ComplexId>,
    pub spec: Spec,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decl {
    pub prop: StrId,
    pub value: StrId,
    pub important: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Media {
    None,
    Str(StrId),
    Bounds {
        min_width: Option<f64>,
        max_width: Option<f64>,
        min_height: Option<f64>,
        max_height: Option<f64>,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct Rule {
    pub selector: ListAst,
    pub decls: Vec<Decl>,
    pub media: Media,
    pub spec: Spec,
    pub order: f64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bucket {
    pub key: StrId,
    pub rule_indices: Vec<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Diagnostic {
    pub reason: StrId,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct RuleTable {
    pub strings: Vec<Vec<u16>>,
    pub rules: Vec<Rule>,
    pub diagnostics: Vec<Diagnostic>,
    pub buckets: Vec<Bucket>,
    pub simples: Vec<Simple>,
    pub compounds: Vec<Compound>,
    pub complexes: Vec<Complex>,
}

impl RuleTable {
    pub fn string_units(&self, id: StrId) -> &[u16] {
        self.strings.get(id as usize).map(|v| v.as_slice()).unwrap_or(&[])
    }

    pub fn string_lossy(&self, id: StrId) -> String {
        String::from_utf16_lossy(self.string_units(id))
    }

    pub fn simple(&self, id: SimpleId) -> &Simple {
        &self.simples[id as usize]
    }

    pub fn compound(&self, id: CompoundId) -> &Compound {
        &self.compounds[id as usize]
    }

    pub fn complex(&self, id: ComplexId) -> &Complex {
        &self.complexes[id as usize]
    }
}

struct Reader<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, offset: 0 }
    }

    fn remaining(&self) -> usize {
        self.bytes.len() - self.offset
    }

    fn ensure(&self, count: usize) -> Result<(), Apr1Error> {
        if count > self.remaining() {
            return Err(Apr1Error(ERR_TRUNCATED));
        }
        Ok(())
    }

    fn u8(&mut self) -> Result<u8, Apr1Error> {
        self.ensure(1)?;
        let v = self.bytes[self.offset];
        self.offset += 1;
        Ok(v)
    }

    fn u32(&mut self) -> Result<u32, Apr1Error> {
        self.ensure(4)?;
        let v = u32::from_le_bytes([
            self.bytes[self.offset],
            self.bytes[self.offset + 1],
            self.bytes[self.offset + 2],
            self.bytes[self.offset + 3],
        ]);
        self.offset += 4;
        Ok(v)
    }

    fn f64(&mut self) -> Result<f64, Apr1Error> {
        self.ensure(8)?;
        let mut b = [0u8; 8];
        b.copy_from_slice(&self.bytes[self.offset..self.offset + 8]);
        self.offset += 8;
        Ok(f64::from_le_bytes(b))
    }

    fn count(&mut self, min_bytes: usize, _label: &str) -> Result<usize, Apr1Error> {
        let count = self.u32()? as usize;
        if count > MAX_ARRAY_ITEMS {
            return Err(Apr1Error(ERR_LIMIT));
        }
        if min_bytes > 0 && count > self.remaining() / min_bytes {
            return Err(Apr1Error(ERR_LIMIT));
        }
        Ok(count)
    }

    fn string_id(&mut self, out: &mut Vec<Vec<u16>>) -> Result<StrId, Apr1Error> {
        let units = self.u32()? as usize;
        if units > MAX_STRING_UNITS {
            return Err(Apr1Error(ERR_LIMIT));
        }
        if units > self.remaining() / 2 {
            return Err(Apr1Error(ERR_TRUNCATED));
        }
        let mut s = Vec::with_capacity(units);
        for _ in 0..units {
            let low = self.bytes[self.offset] as u16;
            let high = self.bytes[self.offset + 1] as u16;
            self.offset += 2;
            s.push(low | (high << 8));
        }
        let id = out.len() as StrId;
        out.push(s);
        Ok(id)
    }

    fn nullable_string(&mut self, strings: &mut Vec<Vec<u16>>) -> Result<Option<StrId>, Apr1Error> {
        let present = self.u8()?;
        if present == 0 {
            return Ok(None);
        }
        if present != 1 {
            return Err(Apr1Error(ERR_BAD_VALUE));
        }
        Ok(Some(self.string_id(strings)?))
    }
}

struct DecodeState<'a> {
    table: RuleTable,
    complex_stack_depth: usize,
    node_count: usize,
    marker: std::marker::PhantomData<&'a ()>,
}

impl<'a> DecodeState<'a> {
    fn enter_node(&mut self) -> Result<(), Apr1Error> {
        self.complex_stack_depth += 1;
        if self.complex_stack_depth > MAX_AST_DEPTH {
            return Err(Apr1Error(ERR_LIMIT));
        }
        self.node_count += 1;
        if self.node_count > MAX_AST_NODES {
            return Err(Apr1Error(ERR_LIMIT));
        }
        Ok(())
    }

    fn leave_node(&mut self) {
        self.complex_stack_depth -= 1;
    }

    fn read_spec(&mut self, r: &mut Reader) -> Result<Spec, Apr1Error> {
        let a = r.u32()?;
        let b = r.u32()?;
        let c = r.u32()?;
        Ok(Spec([a, b, c]))
    }
}

/// Decode an APR1 v1 byte buffer into a flat rule table.
pub fn decode_apr1(bytes: &[u8]) -> Result<RuleTable, Apr1Error> {
    if bytes.len() < 16 {
        return Err(Apr1Error(ERR_TRUNCATED));
    }
    let mut r = Reader::new(bytes);
    for expected in APR1_MAGIC {
        let byte = r.u8()?;
        if byte != expected {
            return Err(Apr1Error(ERR_BAD_MAGIC));
        }
    }
    let version = r.u32()?;
    if version != APR1_VERSION {
        return Err(Apr1Error(ERR_BAD_VERSION));
    }
    let flags = r.u32()?;
    if (flags & !KNOWN_FLAGS) != 0 {
        return Err(Apr1Error(ERR_BAD_FLAGS));
    }
    let has_diagnostics = (flags & FLAG_HAS_DIAGNOSTICS) != 0;
    let has_buckets = (flags & FLAG_HAS_BUCKETS) != 0;
    let rule_count = r.u32()? as usize;
    if rule_count > MAX_ARRAY_ITEMS {
        return Err(Apr1Error(ERR_LIMIT));
    }
    if rule_count > r.remaining() / MIN_RULE_BYTES {
        return Err(Apr1Error(ERR_LIMIT));
    }
    let mut diagnostic_count = 0usize;
    if has_diagnostics {
        diagnostic_count = r.u32()? as usize;
        if diagnostic_count > MAX_ARRAY_ITEMS {
            return Err(Apr1Error(ERR_LIMIT));
        }
        if diagnostic_count > r.remaining() / MIN_DIAGNOSTIC_BYTES {
            return Err(Apr1Error(ERR_LIMIT));
        }
    }
    let mut bucket_count = 0usize;
    if has_buckets {
        bucket_count = r.u32()? as usize;
        if bucket_count > MAX_ARRAY_ITEMS {
            return Err(Apr1Error(ERR_LIMIT));
        }
        if bucket_count > r.remaining() / MIN_BUCKET_BYTES {
            return Err(Apr1Error(ERR_LIMIT));
        }
    }
    let mut state = DecodeState {
        table: RuleTable::default(),
        complex_stack_depth: 0,
        node_count: 0,
        marker: std::marker::PhantomData,
    };
    for _ in 0..rule_count {
        let rule = read_rule(&mut r, &mut state)?;
        state.table.rules.push(rule);
    }
    for _ in 0..diagnostic_count {
        let key_mode = r.u8()?;
        match key_mode {
            0 | 1 => {}
            2 => {
                let _ = r.string_id(&mut state.table.strings)?;
            }
            _ => return Err(Apr1Error(ERR_BAD_VALUE)),
        }
        let reason = r.string_id(&mut state.table.strings)?;
        let order_mode = r.u8()?;
        match order_mode {
            0 | 1 => {}
            2 => {
                let order = r.f64()?;
                if !order.is_finite() {
                    return Err(Apr1Error(ERR_NON_FINITE));
                }
            }
            _ => return Err(Apr1Error(ERR_BAD_VALUE)),
        }
        let branch_mode = r.u8()?;
        match branch_mode {
            0 => {}
            1 => {
                let _ = r.u32()?;
            }
            _ => return Err(Apr1Error(ERR_BAD_VALUE)),
        }
        state.table.diagnostics.push(Diagnostic { reason });
    }
    for _ in 0..bucket_count {
        let key = r.string_id(&mut state.table.strings)?;
        let index_count = r.count(4, "selectorBucket.ruleIndices")?;
        let mut rule_indices = Vec::with_capacity(index_count);
        for _ in 0..index_count {
            let idx = r.u32()?;
            if idx as usize >= rule_count {
                return Err(Apr1Error(ERR_LIMIT));
            }
            rule_indices.push(idx);
        }
        state.table.buckets.push(Bucket { key, rule_indices });
    }
    if r.remaining() != 0 {
        return Err(Apr1Error(ERR_TRAILING));
    }
    Ok(state.table)
}

fn read_rule(r: &mut Reader, state: &mut DecodeState) -> Result<Rule, Apr1Error> {
    let selector = read_list_ast(r, state)?;
    let decl_count = r.count(9, "rule declarations")?;
    let mut decls = Vec::with_capacity(decl_count);
    for _ in 0..decl_count {
        let prop = r.string_id(&mut state.table.strings)?;
        let value = r.string_id(&mut state.table.strings)?;
        if prop_is_empty(state, prop) {
            return Err(Apr1Error(ERR_BAD_VALUE));
        }
        let important_flag = r.u8()?;
        if important_flag != 0 && important_flag != 1 {
            return Err(Apr1Error(ERR_BAD_VALUE));
        }
        decls.push(Decl {
            prop,
            value,
            important: important_flag == 1,
        });
    }
    let media = read_media(r, state)?;
    let spec = state.read_spec(r)?;
    let order = r.f64()?;
    if !order.is_finite() {
        return Err(Apr1Error(ERR_NON_FINITE));
    }
    for _ in 0..3 {
        let mode = r.u8()?;
        match mode {
            0 | 1 => {}
            2 => {
                let _ = r.string_id(&mut state.table.strings)?;
            }
            _ => return Err(Apr1Error(ERR_BAD_VALUE)),
        }
    }
    Ok(Rule {
        selector,
        decls,
        media,
        spec,
        order,
    })
}

fn prop_is_empty(state: &DecodeState, id: StrId) -> bool {
    state.table.string_units(id).is_empty()
}

fn read_media(r: &mut Reader, state: &mut DecodeState) -> Result<Media, Apr1Error> {
    let kind = r.u8()?;
    match kind {
        0 => Ok(Media::None),
        1 => {
            let id = r.string_id(&mut state.table.strings)?;
            Ok(Media::Str(id))
        }
        2 => {
            let mask = r.u8()?;
            if (mask & !0x0f) != 0 {
                return Err(Apr1Error(ERR_BAD_VALUE));
            }
            let mut values = [None; 4];
            for (i, slot) in values.iter_mut().enumerate() {
                if (mask & (1 << i)) == 0 {
                    continue;
                }
                let value = r.f64()?;
                if !value.is_finite() {
                    return Err(Apr1Error(ERR_NON_FINITE));
                }
                *slot = Some(value);
            }
            Ok(Media::Bounds {
                min_width: values[0],
                max_width: values[1],
                min_height: values[2],
                max_height: values[3],
            })
        }
        _ => Err(Apr1Error(ERR_BAD_VALUE)),
    }
}

fn read_list_ast(r: &mut Reader, state: &mut DecodeState) -> Result<ListAst, Apr1Error> {
    state.enter_node()?;
    let tag = r.u8()?;
    if tag != TAG_LIST {
        state.leave_node();
        return Err(Apr1Error(ERR_BAD_TAG));
    }
    let spec = state.read_spec(r)?;
    let text = r.string_id(&mut state.table.strings)?;
    let selectors = read_complex_array(r, state, "list.selectors", true)?;
    state.leave_node();
    Ok(ListAst {
        text,
        selectors,
        spec,
    })
}

fn read_complex_array(
    r: &mut Reader,
    state: &mut DecodeState,
    _label: &str,
    require_non_empty: bool,
) -> Result<Vec<ComplexId>, Apr1Error> {
    let count = r.count(1, _label)?;
    if require_non_empty && count == 0 {
        return Err(Apr1Error(ERR_BAD_VALUE));
    }
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        out.push(read_complex_node(r, state)?);
    }
    Ok(out)
}

fn read_complex_node(r: &mut Reader, state: &mut DecodeState) -> Result<ComplexId, Apr1Error> {
    state.enter_node()?;
    let result = (|| -> Result<ComplexId, Apr1Error> {
        let tag = r.u8()?;
        if tag != TAG_COMPLEX {
            return Err(Apr1Error(ERR_BAD_TAG));
        }
        let spec = state.read_spec(r)?;
        let pseudo_element = r.nullable_string(&mut state.table.strings)?;
        let part_count = r.count(1, "complex.parts")?;
        if part_count == 0 {
            return Err(Apr1Error(ERR_BAD_VALUE));
        }
        let mut parts = Vec::with_capacity(part_count);
        for _ in 0..part_count {
            parts.push(read_compound_node(r, state)?);
        }
        let combinator_count = r.count(1, "complex.combinators")?;
        if combinator_count != part_count - 1 {
            return Err(Apr1Error(ERR_BAD_VALUE));
        }
        let mut combinators = Vec::with_capacity(combinator_count);
        for _ in 0..combinator_count {
            let code = r.u8()?;
            if code >= 4 {
                return Err(Apr1Error(ERR_BAD_VALUE));
            }
            combinators.push(code);
        }
        let id = state.table.complexes.len() as ComplexId;
        state.table.complexes.push(Complex {
            pseudo_element,
            parts,
            combinators,
            spec,
        });
        Ok(id)
    })();
    state.leave_node();
    result
}

fn read_compound_node(r: &mut Reader, state: &mut DecodeState) -> Result<CompoundId, Apr1Error> {
    state.enter_node()?;
    let result = (|| -> Result<CompoundId, Apr1Error> {
        let tag = r.u8()?;
        if tag != TAG_COMPOUND {
            return Err(Apr1Error(ERR_BAD_TAG));
        }
        let spec = state.read_spec(r)?;
        let pseudo_element = r.nullable_string(&mut state.table.strings)?;
        let simple_count = r.count(1, "compound.simples")?;
        if simple_count == 0 && pseudo_element.is_none() {
            return Err(Apr1Error(ERR_BAD_VALUE));
        }
        let mut simples = Vec::with_capacity(simple_count);
        for _ in 0..simple_count {
            simples.push(read_simple_node(r, state)?);
        }
        let id = state.table.compounds.len() as CompoundId;
        state.table.compounds.push(Compound {
            pseudo_element,
            simples,
            spec,
        });
        Ok(id)
    })();
    state.leave_node();
    result
}

fn read_simple_node(r: &mut Reader, state: &mut DecodeState) -> Result<SimpleId, Apr1Error> {
    state.enter_node()?;
    let result = (|| -> Result<SimpleId, Apr1Error> {
        let tag = r.u8()?;
        let spec = state.read_spec(r)?;
        let simple = match tag {
            TAG_TYPE => {
                let name = r.string_id(&mut state.table.strings)?;
                if prop_is_empty(state, name) {
                    return Err(Apr1Error(ERR_BAD_VALUE));
                }
                Simple::Type { name, spec }
            }
            TAG_UNIVERSAL => Simple::Universal { spec },
            TAG_ID => {
                let name = r.string_id(&mut state.table.strings)?;
                if prop_is_empty(state, name) {
                    return Err(Apr1Error(ERR_BAD_VALUE));
                }
                Simple::Id { name, spec }
            }
            TAG_CLASS => {
                let name = r.string_id(&mut state.table.strings)?;
                if prop_is_empty(state, name) {
                    return Err(Apr1Error(ERR_BAD_VALUE));
                }
                Simple::Class { name, spec }
            }
            TAG_ATTR => read_attr_node(r, state, spec)?,
            TAG_PSEUDO => read_pseudo_node(r, state, spec)?,
            _ => return Err(Apr1Error(ERR_BAD_TAG)),
        };
        let id = state.table.simples.len() as SimpleId;
        state.table.simples.push(simple);
        Ok(id)
    })();
    state.leave_node();
    result
}

fn read_attr_node(r: &mut Reader, state: &mut DecodeState, spec: Spec) -> Result<Simple, Apr1Error> {
    let name = r.string_id(&mut state.table.strings)?;
    if prop_is_empty(state, name) {
        return Err(Apr1Error(ERR_BAD_VALUE));
    }
    let op = r.u8()?;
    if op >= 7 {
        return Err(Apr1Error(ERR_BAD_VALUE));
    }
    let has_value = r.u8()?;
    let value = if op == 0 {
        if has_value != 0 {
            return Err(Apr1Error(ERR_BAD_VALUE));
        }
        None
    } else {
        if has_value != 1 {
            return Err(Apr1Error(ERR_BAD_VALUE));
        }
        Some(r.string_id(&mut state.table.strings)?)
    };
    let ci_flag = r.u8()?;
    if ci_flag != 0 && ci_flag != 1 {
        return Err(Apr1Error(ERR_BAD_VALUE));
    }
    Ok(Simple::Attr {
        name,
        op,
        value,
        case_insensitive: ci_flag == 1,
        spec,
    })
}

fn read_pseudo_node(r: &mut Reader, state: &mut DecodeState, spec: Spec) -> Result<Simple, Apr1Error> {
    let name = r.string_id(&mut state.table.strings)?;
    if prop_is_empty(state, name) {
        return Err(Apr1Error(ERR_BAD_VALUE));
    }
    let name_str = state.table.string_lossy(name);
    let variant = r.u8()?;
    match variant {
        0 => {
            if !SIMPLE_PSEUDO_NAMES.contains(&name_str.as_str()) {
                return Err(Apr1Error(ERR_BAD_VALUE));
            }
            Ok(Simple::Pseudo {
                name,
                kind: PseudoKind::Simple,
                spec,
            })
        }
        1 => {
            if !SELECTOR_LIST_PSEUDO_NAMES.contains(&name_str.as_str()) {
                return Err(Apr1Error(ERR_BAD_VALUE));
            }
            let selectors = read_complex_array(r, state, "pseudo.selectors", true)?;
            Ok(Simple::Pseudo {
                name,
                kind: PseudoKind::Selectors(selectors),
                spec,
            })
        }
        2 => {
            if name_str != "has" {
                return Err(Apr1Error(ERR_BAD_VALUE));
            }
            let relative_count = r.count(2, "has.relatives")?;
            if relative_count == 0 {
                return Err(Apr1Error(ERR_BAD_VALUE));
            }
            let mut relatives = Vec::with_capacity(relative_count);
            for _ in 0..relative_count {
                let anchor = r.u8()?;
                if anchor >= 4 {
                    return Err(Apr1Error(ERR_BAD_VALUE));
                }
                let selector = read_complex_node(r, state)?;
                relatives.push(Relative { anchor, selector });
            }
            Ok(Simple::Pseudo {
                name,
                kind: PseudoKind::Has(relatives),
                spec,
            })
        }
        3 => {
            if !NTH_PSEUDO_NAMES.contains(&name_str.as_str()) {
                return Err(Apr1Error(ERR_BAD_VALUE));
            }
            let a = r.f64()?;
            let b = r.f64()?;
            if !a.is_finite() || !b.is_finite() {
                return Err(Apr1Error(ERR_NON_FINITE));
            }
            let arg = r.string_id(&mut state.table.strings)?;
            let has_of = r.u8()?;
            let of = if has_of == 1 {
                Some(read_complex_array(r, state, "pseudo.of", true)?)
            } else if has_of == 0 {
                None
            } else {
                return Err(Apr1Error(ERR_BAD_VALUE));
            };
            Ok(Simple::Pseudo {
                name,
                kind: PseudoKind::Nth { a, b, arg, of },
                spec,
            })
        }
        _ => Err(Apr1Error(ERR_BAD_VALUE)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn enc_str(w: &mut Vec<u8>, s: &str) {
        let units: Vec<u16> = s.encode_utf16().collect();
        w.extend_from_slice(&(units.len() as u32).to_le_bytes());
        for u in units {
            w.extend_from_slice(&u.to_le_bytes());
        }
    }

    fn enc_spec(w: &mut Vec<u8>, s: [u32; 3]) {
        for v in s {
            w.extend_from_slice(&v.to_le_bytes());
        }
    }

    fn minimal_table() -> Vec<u8> {
        let mut w = Vec::new();
        w.extend_from_slice(&APR1_MAGIC);
        w.extend_from_slice(&1u32.to_le_bytes()); // version
        w.extend_from_slice(&0u32.to_le_bytes()); // flags
        w.extend_from_slice(&1u32.to_le_bytes()); // rule count
        // list
        w.push(TAG_LIST);
        enc_spec(&mut w, [0, 1, 0]);
        enc_str(&mut w, ".card");
        w.extend_from_slice(&1u32.to_le_bytes()); // complex count
        // complex
        w.push(TAG_COMPLEX);
        enc_spec(&mut w, [0, 1, 0]);
        w.push(0); // pseudoElement null
        w.extend_from_slice(&1u32.to_le_bytes()); // parts
        // compound
        w.push(TAG_COMPOUND);
        enc_spec(&mut w, [0, 1, 0]);
        w.push(0);
        w.extend_from_slice(&1u32.to_le_bytes()); // simples
        // class
        w.push(TAG_CLASS);
        enc_spec(&mut w, [0, 1, 0]);
        enc_str(&mut w, "card");
        w.extend_from_slice(&0u32.to_le_bytes()); // combinators
        // decls
        w.extend_from_slice(&1u32.to_le_bytes());
        enc_str(&mut w, "color");
        enc_str(&mut w, "#112233");
        w.push(0);
        // media null
        w.push(0);
        // specificity
        enc_spec(&mut w, [0, 1, 0]);
        // order
        w.extend_from_slice(&0.0f64.to_le_bytes());
        // metadata x3 absent
        w.push(0);
        w.push(0);
        w.push(0);
        w
    }

    #[test]
    fn decodes_minimal_table() {
        let bytes = minimal_table();
        let table = decode_apr1(&bytes).expect("decode");
        assert_eq!(table.rules.len(), 1);
        let rule = &table.rules[0];
        assert_eq!(rule.decls.len(), 1);
        assert_eq!(table.string_lossy(rule.decls[0].prop), "color");
        assert_eq!(table.string_lossy(rule.decls[0].value), "#112233");
        assert_eq!(rule.spec, Spec([0, 1, 0]));
        let complex = table.complex(rule.selector.selectors[0]);
        assert_eq!(complex.parts.len(), 1);
    }

    #[test]
    fn rejects_bad_magic_version_flags_trailing() {
        let mut bytes = minimal_table();
        bytes[0] = b'X';
        assert_eq!(decode_apr1(&bytes).unwrap_err().0, ERR_BAD_MAGIC);

        let mut bytes = minimal_table();
        bytes[4..8].copy_from_slice(&2u32.to_le_bytes());
        assert_eq!(decode_apr1(&bytes).unwrap_err().0, ERR_BAD_VERSION);

        let mut bytes = minimal_table();
        bytes[8..12].copy_from_slice(&4u32.to_le_bytes());
        assert_eq!(decode_apr1(&bytes).unwrap_err().0, ERR_BAD_FLAGS);

        let mut bytes = minimal_table();
        bytes.push(0);
        assert_eq!(decode_apr1(&bytes).unwrap_err().0, ERR_TRAILING);

        assert_eq!(decode_apr1(&[]).unwrap_err().0, ERR_TRUNCATED);
    }

    #[test]
    fn error_kinds_match_js_error_names() {
        assert_eq!(Apr1Error(ERR_BAD_MAGIC).js_kind(), "RangeError");
        assert_eq!(Apr1Error(ERR_BAD_TAG).js_kind(), "TypeError");
        assert_eq!(Apr1Error(ERR_NON_FINITE).js_kind(), "RangeError");
    }

    #[test]
    fn truncated_every_prefix_is_rejected() {
        let bytes = minimal_table();
        for cut in 0..bytes.len() {
            assert!(decode_apr1(&bytes[..cut]).is_err(), "prefix {cut} must fail");
        }
    }
}
