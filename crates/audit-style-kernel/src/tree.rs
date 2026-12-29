//! Tree snapshot input format `AST1` (prototype ABI) and in-memory node model.
//!
//! Layout (all integers little-endian; strings are u32 UTF-16 code-unit length
//! followed by that many LE u16 units, decoded lossily to UTF-8):
//!   magic "AST1" (4 bytes)
//!   u32 version = 1
//!   u32 node_count
//!   f64 viewport_width
//!   f64 viewport_height
//!   f64 default_font_size
//!   u32 flags (bit0 = UA default rules enabled, bit1 = emit StyleRecord v2
//!       schema rev 1 words 120..125; bit1 clear keeps rev0 records
//!       byte-identical to the pre-rev1 emitter; bit2 = four f64 safe-area
//!       insets (top, right, bottom, left) follow the flags word before the
//!       nodes; bit2 clear keeps the pre-M236 byte layout and defaults the
//!       insets to 0)
//!   [bit2 only] f64 safe_area_top, safe_area_right, safe_area_bottom,
//!       safe_area_left (finite; negative values clamp to 0)
//!   node_count x node:
//!     i32 parent (-1 for root)
//!     u8  kind (0 element, 1 text, 2 document, 3 comment, 4 pseudo element)
//!     u32 flags (bit0 disabled, bit1 checked, bit2 non-empty text content)
//!     u32 pseudo_state_bits (bit0 hover, 1 active, 2 focus, 3 focus-visible,
//!         4 focus-within, 5 disabled, 6 checked, 7 enabled)
//!     string tag, string id, string class (raw className)
//!     u32 attribute_count; (string name, string value)*
//!     u32 inline_count; (string prop, string value, u8 important)*
//!     [kind 4 only] string pseudo (pseudo-element name, normalized to
//!         `::name` / `::name(arg)` like JS `normalizePseudoElement`)
//!
//! Nodes are listed parent-before-child with node 0 as the root. Pseudo-element
//! nodes (`KIND_PSEUDO`) are leaves whose parent must be an element (their
//! originating element); they never enter the element child lists used by
//! structural selectors and `:empty`. Trees without kind-4 nodes keep the
//! exact pre-existing byte layout.

pub const TREE_MAGIC: [u8; 4] = *b"AST1";
pub const TREE_VERSION: u32 = 1;

/// Header `flags` bit0: apply the UA default rule sheet (existing behavior).
pub const TREE_FLAG_UA_DEFAULTS: u32 = 1 << 0;
/// Header `flags` bit1: emit StyleRecord v2 schema rev 1 (words 120..125).
/// Clear keeps the legacy rev-0 128-word records byte-identical.
pub const TREE_FLAG_SCHEMA_REV1: u32 = 1 << 1;
/// Header `flags` bit2: four f64 safe-area insets (`top`, `right`, `bottom`,
/// `left`) follow the flags word before the node list. They feed
/// `env(safe-area-inset-*)` resolution in the cascade (M236). Clear keeps the
/// pre-M236 AST1 byte layout and every inset defaults to 0 (desktop default).
pub const TREE_FLAG_SAFE_AREA_INSETS: u32 = 1 << 2;

pub const KIND_ELEMENT: u8 = 0;
pub const KIND_TEXT: u8 = 1;
pub const KIND_DOCUMENT: u8 = 2;
pub const KIND_COMMENT: u8 = 3;
/// Pseudo-element node (e.g. `::before`) attached to its originating element.
/// Emitted as an extra node after the standard node payload, carrying the
/// element parent and one trailing pseudo-name string.
pub const KIND_PSEUDO: u8 = 4;

pub const NODE_FLAG_DISABLED: u32 = 1 << 0;
pub const NODE_FLAG_CHECKED: u32 = 1 << 1;
pub const NODE_FLAG_HAS_TEXT: u32 = 1 << 2;

pub const TREE_ERR_MAGIC: u32 = 1;
pub const TREE_ERR_VERSION: u32 = 2;
pub const TREE_ERR_TRUNCATED: u32 = 3;
pub const TREE_ERR_LIMIT: u32 = 4;
pub const TREE_ERR_BAD_PARENT: u32 = 5;
pub const TREE_ERR_BAD_KIND: u32 = 6;
pub const TREE_ERR_BAD_FLAG: u32 = 7;
pub const TREE_ERR_BAD_PSEUDO: u32 = 8;

const MAX_NODES: usize = 1_000_000;
const MAX_STRING_UNITS: usize = 0x3fffffff;

#[derive(Debug, Clone)]
pub struct TreeNode {
    pub parent: Option<u32>,
    pub kind: u8,
    pub flags: u32,
    pub pseudo_bits: u32,
    pub tag: String,
    pub id: String,
    pub class_raw: String,
    pub classes: Vec<String>,
    pub attrs: Vec<(String, String)>,
    pub inline: Vec<(String, String, bool)>,
    /// Normalized pseudo-element name (`::name` / `::name(arg)`) for
    /// `KIND_PSEUDO` nodes; `None` for every other kind.
    pub pseudo: Option<String>,
    pub children: Vec<u32>,
    pub child_elements: Vec<u32>,
}

impl TreeNode {
    pub fn is_element(&self) -> bool {
        self.kind == KIND_ELEMENT && !self.tag.is_empty() && !self.tag.starts_with('#')
    }

    pub fn is_pseudo(&self) -> bool {
        self.kind == KIND_PSEUDO
    }

    pub fn attr(&self, name: &str) -> Option<&str> {
        let lower = name.to_lowercase();
        for (k, v) in &self.attrs {
            if k.to_lowercase() == lower {
                return Some(v.as_str());
            }
        }
        None
    }
}

#[derive(Debug, Clone)]
pub struct Tree {
    pub viewport_w: f64,
    pub viewport_h: f64,
    pub default_font_size: f64,
    pub ua_defaults: bool,
    /// Emitted StyleRecord schema rev (0 default, 1 when
    /// `TREE_FLAG_SCHEMA_REV1` is set in the AST1 header flags).
    pub schema_rev: u32,
    /// Safe-area insets in the fixed `[top, right, bottom, left]` order
    /// (M236). Zero when the header flag bit is clear; non-negative finite
    /// pixels otherwise. Feeds `env(safe-area-inset-*)`.
    pub safe_area: [f64; 4],
    pub nodes: Vec<TreeNode>,
}

struct TreeReader<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl<'a> TreeReader<'a> {
    fn remaining(&self) -> usize {
        self.bytes.len() - self.offset
    }

    fn u8(&mut self) -> Result<u8, u32> {
        if self.remaining() < 1 {
            return Err(TREE_ERR_TRUNCATED);
        }
        let v = self.bytes[self.offset];
        self.offset += 1;
        Ok(v)
    }

    fn u32(&mut self) -> Result<u32, u32> {
        if self.remaining() < 4 {
            return Err(TREE_ERR_TRUNCATED);
        }
        let v = u32::from_le_bytes([
            self.bytes[self.offset],
            self.bytes[self.offset + 1],
            self.bytes[self.offset + 2],
            self.bytes[self.offset + 3],
        ]);
        self.offset += 4;
        Ok(v)
    }

    fn i32(&mut self) -> Result<i32, u32> {
        Ok(self.u32()? as i32)
    }

    fn f64(&mut self) -> Result<f64, u32> {
        if self.remaining() < 8 {
            return Err(TREE_ERR_TRUNCATED);
        }
        let mut b = [0u8; 8];
        b.copy_from_slice(&self.bytes[self.offset..self.offset + 8]);
        self.offset += 8;
        Ok(f64::from_le_bytes(b))
    }

    fn string(&mut self) -> Result<String, u32> {
        let units = self.u32()? as usize;
        if units > MAX_STRING_UNITS {
            return Err(TREE_ERR_LIMIT);
        }
        if units > self.remaining() / 2 {
            return Err(TREE_ERR_TRUNCATED);
        }
        let mut buf: Vec<u16> = Vec::with_capacity(units);
        for _ in 0..units {
            let low = self.bytes[self.offset] as u16;
            let high = self.bytes[self.offset + 1] as u16;
            self.offset += 2;
            buf.push(low | (high << 8));
        }
        Ok(String::from_utf16_lossy(&buf))
    }
}

pub fn decode_tree(bytes: &[u8]) -> Result<Tree, u32> {
    if bytes.len() < 4 {
        return Err(TREE_ERR_TRUNCATED);
    }
    if bytes[..4] != TREE_MAGIC {
        return Err(TREE_ERR_MAGIC);
    }
    let mut r = TreeReader { bytes, offset: 4 };
    let version = r.u32()?;
    if version != TREE_VERSION {
        return Err(TREE_ERR_VERSION);
    }
    let node_count = r.u32()? as usize;
    if node_count > MAX_NODES {
        return Err(TREE_ERR_LIMIT);
    }
    let viewport_w = r.f64()?;
    let viewport_h = r.f64()?;
    let default_font_size = r.f64()?;
    let flags = r.u32()?;
    if !viewport_w.is_finite() || !viewport_h.is_finite() || !default_font_size.is_finite() {
        return Err(TREE_ERR_LIMIT);
    }
    let safe_area = if (flags & TREE_FLAG_SAFE_AREA_INSETS) != 0 {
        let top = r.f64()?;
        let right = r.f64()?;
        let bottom = r.f64()?;
        let left = r.f64()?;
        for v in [top, right, bottom, left] {
            if !v.is_finite() {
                return Err(TREE_ERR_LIMIT);
            }
        }
        [
            if top > 0.0 { top } else { 0.0 },
            if right > 0.0 { right } else { 0.0 },
            if bottom > 0.0 { bottom } else { 0.0 },
            if left > 0.0 { left } else { 0.0 },
        ]
    } else {
        [0.0; 4]
    };
    let mut nodes: Vec<TreeNode> = Vec::with_capacity(node_count);
    for index in 0..node_count {
        let parent_raw = r.i32()?;
        let parent = if parent_raw < 0 {
            None
        } else {
            let p = parent_raw as u32;
            if p as usize >= index {
                return Err(TREE_ERR_BAD_PARENT);
            }
            Some(p)
        };
        let kind = r.u8()?;
        if kind > KIND_PSEUDO {
            return Err(TREE_ERR_BAD_KIND);
        }
        if kind == KIND_PSEUDO {
            match parent {
                Some(p) if nodes[p as usize].is_element() => {}
                _ => return Err(TREE_ERR_BAD_PARENT),
            }
        } else if let Some(p) = parent {
            if nodes[p as usize].is_pseudo() {
                // Pseudo-element nodes are leaves: nothing may be parented to
                // them.
                return Err(TREE_ERR_BAD_PARENT);
            }
        }
        let node_flags = r.u32()?;
        let pseudo_bits = r.u32()?;
        let tag = r.string()?;
        let id = r.string()?;
        let class_raw = r.string()?;
        let attr_count = r.u32()? as usize;
        if attr_count > 100_000 {
            return Err(TREE_ERR_LIMIT);
        }
        let mut attrs = Vec::with_capacity(attr_count);
        for _ in 0..attr_count {
            let name = r.string()?;
            let value = r.string()?;
            attrs.push((name, value));
        }
        let inline_count = r.u32()? as usize;
        if inline_count > 100_000 {
            return Err(TREE_ERR_LIMIT);
        }
        let mut inline = Vec::with_capacity(inline_count);
        for _ in 0..inline_count {
            let prop = r.string()?;
            let value = r.string()?;
            let important = r.u8()?;
            if important > 1 {
                return Err(TREE_ERR_BAD_FLAG);
            }
            inline.push((prop, value, important == 1));
        }
        let pseudo = if kind == KIND_PSEUDO {
            let raw = r.string()?;
            Some(normalize_pseudo_element(&raw).ok_or(TREE_ERR_BAD_PSEUDO)?)
        } else {
            None
        };
        let classes = split_class_tokens(&class_raw);
        nodes.push(TreeNode {
            parent,
            kind,
            flags: node_flags,
            pseudo_bits,
            tag,
            id,
            class_raw,
            classes,
            attrs,
            inline,
            pseudo,
            children: Vec::new(),
            child_elements: Vec::new(),
        });
    }
    if r.remaining() != 0 {
        return Err(TREE_ERR_TRUNCATED);
    }
    for index in 0..nodes.len() {
        // Pseudo-element nodes never enter the element child lists used by
        // structural selectors / `:empty` / `:has`.
        if nodes[index].is_pseudo() {
            continue;
        }
        let parent = nodes[index].parent;
        if let Some(p) = parent {
            let is_elem = nodes[index].is_element();
            let p_idx = p as usize;
            nodes[p_idx].children.push(index as u32);
            if is_elem {
                nodes[p_idx].child_elements.push(index as u32);
            }
        }
    }
    Ok(Tree {
        viewport_w,
        viewport_h,
        default_font_size,
        ua_defaults: (flags & TREE_FLAG_UA_DEFAULTS) != 0,
        schema_rev: if (flags & TREE_FLAG_SCHEMA_REV1) != 0 { 1 } else { 0 },
        safe_area,
        nodes,
    })
}

/// Mirror of JS `normalizePseudoElement` (`src/air-style/selector.mjs`):
/// trims, strips an optional `::`/`:` prefix, lower-cases the name and keeps
/// an optional parenthesized argument (trimmed, non-empty) verbatim.
/// Returns `None` for malformed names.
pub fn normalize_pseudo_element(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    let body = if let Some(rest) = trimmed.strip_prefix("::") {
        rest
    } else if let Some(rest) = trimmed.strip_prefix(':') {
        rest
    } else {
        trimmed
    };
    let (name, args) = match body.find('(') {
        Some(idx) => {
            let rest = &body[idx..];
            if !rest.ends_with(')') {
                return None;
            }
            (&body[..idx], Some(&rest[1..rest.len() - 1]))
        }
        None => (body, None),
    };
    let mut chars = name.chars();
    let first = chars.next()?;
    if !(first.is_ascii_alphabetic() || first == '_' || first == '-') {
        return None;
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return None;
    }
    let lower = name.to_ascii_lowercase();
    match args {
        Some(inner) => {
            let arg = inner.trim();
            if arg.is_empty() {
                return None;
            }
            Some(format!("::{lower}({arg})"))
        }
        None => Some(format!("::{lower}")),
    }
}

pub fn split_class_tokens(raw: &str) -> Vec<String> {
    raw.split(|c: char| matches!(c, '\t' | '\n' | '\x0c' | '\r' | ' '))
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect()
}

/// Test helper: encode a tree to AST1 bytes (used by Rust unit tests).
/// Default flags enable UA defaults (`TREE_FLAG_UA_DEFAULTS`) and keep
/// schema rev 0.
#[cfg(test)]
pub fn encode_tree_for_test(
    viewport_w: f64,
    viewport_h: f64,
    default_font_size: f64,
    nodes: &[(i32, u8, u32, u32, &str, &str, &str, Vec<(&str, &str)>, Vec<(&str, &str, bool)>)],
) -> Vec<u8> {
    encode_tree_with_flags_for_test(
        viewport_w,
        viewport_h,
        default_font_size,
        TREE_FLAG_UA_DEFAULTS,
        nodes,
    )
}

/// Test helper: same as [`encode_tree_for_test`] with explicit AST1 header
/// flags (e.g. `TREE_FLAG_UA_DEFAULTS | TREE_FLAG_SCHEMA_REV1`).
#[cfg(test)]
pub fn encode_tree_with_flags_for_test(
    viewport_w: f64,
    viewport_h: f64,
    default_font_size: f64,
    flags: u32,
    nodes: &[(i32, u8, u32, u32, &str, &str, &str, Vec<(&str, &str)>, Vec<(&str, &str, bool)>)],
) -> Vec<u8> {
    encode_tree_with_pseudos_for_test(viewport_w, viewport_h, default_font_size, flags, nodes, &[])
}

/// Test helper: encode a tree with explicit header flags plus trailing
/// `KIND_PSEUDO` nodes. Each `(origin, pseudo)` appends one pseudo node whose
/// parent is the `origin` node index (into `nodes`) and whose trailing pseudo
/// name string is `pseudo`. Pseudo node indices start at `nodes.len()`.
#[cfg(test)]
pub fn encode_tree_with_pseudos_for_test(
    viewport_w: f64,
    viewport_h: f64,
    default_font_size: f64,
    flags: u32,
    nodes: &[(i32, u8, u32, u32, &str, &str, &str, Vec<(&str, &str)>, Vec<(&str, &str, bool)>)],
    pseudos: &[(i32, &str)],
) -> Vec<u8> {
    encode_tree_with_safe_area_for_test(
        viewport_w,
        viewport_h,
        default_font_size,
        flags,
        None,
        nodes,
        pseudos,
    )
}

/// Test helper: same as [`encode_tree_with_pseudos_for_test`] plus an
/// optional `[top, right, bottom, left]` safe-area inset block. Passing
/// `Some` sets `TREE_FLAG_SAFE_AREA_INSETS` and appends the four f64 values
/// after the header flags; `None` leaves the header flags untouched (callers
/// that want the pre-M236 layout must not set bit2 themselves).
#[cfg(test)]
pub fn encode_tree_with_safe_area_for_test(
    viewport_w: f64,
    viewport_h: f64,
    default_font_size: f64,
    flags: u32,
    safe_area: Option<[f64; 4]>,
    nodes: &[(i32, u8, u32, u32, &str, &str, &str, Vec<(&str, &str)>, Vec<(&str, &str, bool)>)],
    pseudos: &[(i32, &str)],
) -> Vec<u8> {
    fn push_str(out: &mut Vec<u8>, s: &str) {
        let units: Vec<u16> = s.encode_utf16().collect();
        out.extend_from_slice(&(units.len() as u32).to_le_bytes());
        for u in units {
            out.extend_from_slice(&u.to_le_bytes());
        }
    }
    let flags = match safe_area {
        Some(_) => flags | TREE_FLAG_SAFE_AREA_INSETS,
        None => flags & !TREE_FLAG_SAFE_AREA_INSETS,
    };
    let mut out = Vec::new();
    out.extend_from_slice(&TREE_MAGIC);
    out.extend_from_slice(&TREE_VERSION.to_le_bytes());
    out.extend_from_slice(&((nodes.len() + pseudos.len()) as u32).to_le_bytes());
    out.extend_from_slice(&viewport_w.to_le_bytes());
    out.extend_from_slice(&viewport_h.to_le_bytes());
    out.extend_from_slice(&default_font_size.to_le_bytes());
    out.extend_from_slice(&flags.to_le_bytes());
    if let Some(insets) = safe_area {
        for v in insets {
            out.extend_from_slice(&v.to_le_bytes());
        }
    }
    for (parent, kind, flags, pseudo, tag, id, class, attrs, inline) in nodes {
        out.extend_from_slice(&parent.to_le_bytes());
        out.push(*kind);
        out.extend_from_slice(&flags.to_le_bytes());
        out.extend_from_slice(&pseudo.to_le_bytes());
        push_str(&mut out, tag);
        push_str(&mut out, id);
        push_str(&mut out, class);
        out.extend_from_slice(&(attrs.len() as u32).to_le_bytes());
        for (k, v) in attrs {
            push_str(&mut out, k);
            push_str(&mut out, v);
        }
        out.extend_from_slice(&(inline.len() as u32).to_le_bytes());
        for (prop, value, important) in inline {
            push_str(&mut out, prop);
            push_str(&mut out, value);
            out.push(if *important { 1 } else { 0 });
        }
    }
    for (origin, pseudo) in pseudos {
        out.extend_from_slice(&origin.to_le_bytes());
        out.push(KIND_PSEUDO);
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        push_str(&mut out, "");
        push_str(&mut out, "");
        push_str(&mut out, "");
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        push_str(&mut out, pseudo);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_tree_and_builds_children() {
        let bytes = encode_tree_for_test(
            1000.0,
            800.0,
            16.0,
            &[
                (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "main", "a b", vec![("data-x", "1")], vec![("color", "red", false)]),
                (1, KIND_TEXT, NODE_FLAG_HAS_TEXT, 0, "#TEXT", "", "", vec![], vec![]),
                (1, KIND_ELEMENT, NODE_FLAG_DISABLED, 1, "SPAN", "", "a", vec![], vec![]),
            ],
        );
        let tree = decode_tree(&bytes).unwrap();
        assert_eq!(tree.nodes.len(), 4);
        assert_eq!(tree.nodes[1].parent, Some(0));
        assert_eq!(tree.nodes[0].child_elements, vec![1]);
        assert_eq!(tree.nodes[1].child_elements, vec![3]);
        assert_eq!(tree.nodes[1].classes, vec!["a", "b"]);
        assert_eq!(tree.nodes[1].attr("DATA-X"), Some("1"));
        assert!(tree.nodes[2].kind == KIND_TEXT);
        assert!(!tree.nodes[2].is_element());
        assert!(tree.nodes[3].is_element());
    }

    #[test]
    fn rejects_bad_parent_and_magic() {
        let bytes = encode_tree_for_test(
            1.0,
            1.0,
            16.0,
            &[(-1, KIND_ELEMENT, 0, 0, "DIV", "", "", vec![], vec![])],
        );
        let mut bad = bytes.clone();
        bad[0] = b'X';
        assert_eq!(decode_tree(&bad).unwrap_err(), TREE_ERR_MAGIC);
        let mut parent_bad = encode_tree_for_test(
            1.0,
            1.0,
            16.0,
            &[(5, KIND_ELEMENT, 0, 0, "DIV", "", "", vec![], vec![])],
        );
        // first node parent is index 5 (> index 0)
        assert_eq!(decode_tree(&parent_bad).unwrap_err(), TREE_ERR_BAD_PARENT);
        parent_bad.clear();
        assert_eq!(decode_tree(&parent_bad).unwrap_err(), TREE_ERR_TRUNCATED);
    }

    #[test]
    fn schema_rev_header_flag_defaults_to_rev0_and_opts_into_rev1() {
        let nodes = [(-1, KIND_ELEMENT, 0, 0, "DIV", "", "", vec![], vec![])];
        let rev0 = decode_tree(&encode_tree_for_test(10.0, 10.0, 16.0, &nodes)).unwrap();
        assert_eq!(rev0.schema_rev, 0);
        assert!(rev0.ua_defaults);
        let rev1 = decode_tree(&encode_tree_with_flags_for_test(
            10.0,
            10.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS | TREE_FLAG_SCHEMA_REV1,
            &nodes,
        ))
        .unwrap();
        assert_eq!(rev1.schema_rev, 1);
        assert!(rev1.ua_defaults);
        let rev1_only = decode_tree(&encode_tree_with_flags_for_test(
            10.0,
            10.0,
            16.0,
            TREE_FLAG_SCHEMA_REV1,
            &nodes,
        ))
        .unwrap();
        assert_eq!(rev1_only.schema_rev, 1);
        assert!(!rev1_only.ua_defaults);
    }

    #[test]
    fn safe_area_header_flag_roundtrips_and_keeps_legacy_bytes() {
        let nodes = [(-1, KIND_ELEMENT, 0, 0, "DIV", "", "", vec![], vec![])];
        // Flag clear: legacy layout, zero insets, byte-identical to the
        // pre-M236 encoding.
        let plain = encode_tree_for_test(10.0, 10.0, 16.0, &nodes);
        let decoded_plain = decode_tree(&plain).unwrap();
        assert_eq!(decoded_plain.safe_area, [0.0; 4]);
        assert_eq!(
            plain,
            encode_tree_with_safe_area_for_test(
                10.0,
                10.0,
                16.0,
                TREE_FLAG_UA_DEFAULTS,
                None,
                &nodes,
                &[]
            )
        );
        // Flag set: four f64 insets follow the header flags (top,right,bottom,left).
        let with_insets = encode_tree_with_safe_area_for_test(
            10.0,
            10.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            Some([47.0, 5.0, 34.0, 2.0]),
            &nodes,
            &[],
        );
        let decoded = decode_tree(&with_insets).unwrap();
        assert_eq!(decoded.safe_area, [47.0, 5.0, 34.0, 2.0]);
        assert_eq!(decoded.nodes.len(), 1);
        // Negative insets clamp to 0 (JS positiveFiniteOrZero semantics).
        let clamped = decode_tree(&encode_tree_with_safe_area_for_test(
            10.0,
            10.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            Some([-3.0, 4.0, -0.0, 0.5]),
            &nodes,
            &[],
        ))
        .unwrap();
        assert_eq!(clamped.safe_area, [0.0, 4.0, 0.0, 0.5]);
        // Truncated inset block fails closed with TREE_ERR_TRUNCATED
        // (header is 32 bytes: magic+version+count+3*f64+flags).
        assert_eq!(with_insets.len(), plain.len() + 32);
        for keep in [32usize, 40, 56, plain.len() + 24] {
            let truncated = with_insets[..keep].to_vec();
            assert_eq!(
                decode_tree(&truncated).unwrap_err(),
                TREE_ERR_TRUNCATED,
                "truncated safe-area header at {keep} bytes"
            );
        }
        // Non-finite inset fails closed with TREE_ERR_LIMIT.
        let nan = decode_tree(&encode_tree_with_safe_area_for_test(
            10.0,
            10.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            Some([f64::NAN, 0.0, 0.0, 0.0]),
            &nodes,
            &[],
        ))
        .unwrap_err();
        assert_eq!(nan, TREE_ERR_LIMIT);
    }

    #[test]
    fn normalize_pseudo_element_mirrors_js() {
        assert_eq!(normalize_pseudo_element("::before").as_deref(), Some("::before"));
        assert_eq!(normalize_pseudo_element("before").as_deref(), Some("::before"));
        assert_eq!(normalize_pseudo_element(":AFTER").as_deref(), Some("::after"));
        assert_eq!(normalize_pseudo_element("  ::First-Line ").as_deref(), Some("::first-line"));
        assert_eq!(normalize_pseudo_element("::part(foo)").as_deref(), Some("::part(foo)"));
        assert_eq!(
            normalize_pseudo_element("PART( foo bar )").as_deref(),
            Some("::part(foo bar)")
        );
        assert_eq!(normalize_pseudo_element("::a(b)c)").as_deref(), Some("::a(b)c)"));
        assert_eq!(normalize_pseudo_element("::before()"), None);
        assert_eq!(normalize_pseudo_element("::before( )"), None);
        assert_eq!(normalize_pseudo_element("::"), None);
        assert_eq!(normalize_pseudo_element("::1bad"), None);
        assert_eq!(normalize_pseudo_element("::a(b)c"), None);
        assert_eq!(normalize_pseudo_element("::a b"), None);
        assert_eq!(normalize_pseudo_element(":: before"), None);
        assert_eq!(normalize_pseudo_element("   "), None);
    }

    fn minimal_node_bytes(parent: i32, kind: u8, tag: &str) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&parent.to_le_bytes());
        out.push(kind);
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        let units: Vec<u16> = tag.encode_utf16().collect();
        out.extend_from_slice(&(units.len() as u32).to_le_bytes());
        for u in units {
            out.extend_from_slice(&u.to_le_bytes());
        }
        out.extend_from_slice(&0u32.to_le_bytes()); // id
        out.extend_from_slice(&0u32.to_le_bytes()); // class
        out.extend_from_slice(&0u32.to_le_bytes()); // attrs
        out.extend_from_slice(&0u32.to_le_bytes()); // inline
        out
    }

    #[test]
    fn pseudo_nodes_decode_normalized_and_stay_out_of_element_children() {
        let nodes = [
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "card", vec![], vec![]),
            (1, KIND_ELEMENT, 0, 0, "SPAN", "", "child", vec![], vec![]),
        ];
        let bytes = encode_tree_with_pseudos_for_test(
            100.0,
            100.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            &nodes,
            &[(1, ":BEFORE"), (1, "::after"), (1, "::part(foo)")],
        );
        let tree = decode_tree(&bytes).unwrap();
        assert_eq!(tree.nodes.len(), 6);
        assert!(!tree.nodes[1].is_pseudo());
        assert!(tree.nodes[1].is_element());
        assert_eq!(tree.nodes[1].child_elements, vec![2]);
        assert_eq!(tree.nodes[1].children, vec![2], "pseudo nodes are not DOM children");
        assert!(tree.nodes[3].is_pseudo());
        assert!(!tree.nodes[3].is_element());
        assert_eq!(tree.nodes[3].parent, Some(1));
        assert_eq!(tree.nodes[3].pseudo.as_deref(), Some("::before"));
        assert_eq!(tree.nodes[4].pseudo.as_deref(), Some("::after"));
        assert_eq!(tree.nodes[5].pseudo.as_deref(), Some("::part(foo)"));
        assert_eq!(tree.nodes[0].children, vec![1]);
        // Normal trees keep the exact same byte layout as before kind 4 existed.
        let plain = encode_tree_for_test(100.0, 100.0, 16.0, &nodes);
        assert_eq!(
            plain,
            encode_tree_with_pseudos_for_test(100.0, 100.0, 16.0, TREE_FLAG_UA_DEFAULTS, &nodes, &[])
        );
    }

    #[test]
    fn pseudo_nodes_reject_bad_name_and_non_element_origin() {
        let nodes = [
            (-1, KIND_ELEMENT, 0, 0, "DIV", "", "", vec![], vec![]),
            (0, KIND_TEXT, 0, 0, "#TEXT", "", "", vec![], vec![]),
        ];
        let bad_name = encode_tree_with_pseudos_for_test(
            10.0,
            10.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            &nodes[..1],
            &[(0, "::")],
        );
        assert_eq!(decode_tree(&bad_name).unwrap_err(), TREE_ERR_BAD_PSEUDO);
        let empty_args = encode_tree_with_pseudos_for_test(
            10.0,
            10.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            &nodes[..1],
            &[(0, "::part(  )")],
        );
        assert_eq!(decode_tree(&empty_args).unwrap_err(), TREE_ERR_BAD_PSEUDO);
        let bad_parent = encode_tree_with_pseudos_for_test(
            10.0,
            10.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            &nodes,
            &[(1, "::before")],
        );
        assert_eq!(decode_tree(&bad_parent).unwrap_err(), TREE_ERR_BAD_PARENT);
        let no_parent = encode_tree_with_pseudos_for_test(
            10.0,
            10.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            &nodes[..1],
            &[(-1, "::before")],
        );
        assert_eq!(decode_tree(&no_parent).unwrap_err(), TREE_ERR_BAD_PARENT);
        // Unknown kind 5 is still rejected.
        let unknown_kind = encode_tree_for_test(
            10.0,
            10.0,
            16.0,
            &[(-1, 5u8, 0, 0, "DIV", "", "", vec![], vec![])],
        );
        assert_eq!(decode_tree(&unknown_kind).unwrap_err(), TREE_ERR_BAD_KIND);
        // A node parented to a pseudo node (index 1 here) is rejected as a leaf.
        // Root element + pseudo(child of 0) + element(child of pseudo 1).
        let mut with_pseudo = Vec::new();
        with_pseudo.extend_from_slice(b"AST1");
        with_pseudo.extend_from_slice(&1u32.to_le_bytes());
        with_pseudo.extend_from_slice(&3u32.to_le_bytes());
        with_pseudo.extend_from_slice(&10.0f64.to_le_bytes());
        with_pseudo.extend_from_slice(&10.0f64.to_le_bytes());
        with_pseudo.extend_from_slice(&16.0f64.to_le_bytes());
        with_pseudo.extend_from_slice(&TREE_FLAG_UA_DEFAULTS.to_le_bytes());
        with_pseudo.extend_from_slice(&minimal_node_bytes(-1, KIND_ELEMENT, "DIV"));
        with_pseudo.extend_from_slice(&minimal_node_bytes(0, KIND_PSEUDO, ""));
        {
            // pseudo string "::before"
            let units: Vec<u16> = "::before".encode_utf16().collect();
            with_pseudo.extend_from_slice(&(units.len() as u32).to_le_bytes());
            for u in units {
                with_pseudo.extend_from_slice(&u.to_le_bytes());
            }
        }
        let child_len = minimal_node_bytes(1, KIND_ELEMENT, "SPAN").len();
        with_pseudo.extend_from_slice(&minimal_node_bytes(1, KIND_ELEMENT, "SPAN"));
        assert_eq!(decode_tree(&with_pseudo).unwrap_err(), TREE_ERR_BAD_PARENT);
        // Sanity: the same raw encoding without the trailing child decodes.
        let mut only_pseudo = with_pseudo.clone();
        only_pseudo.truncate(only_pseudo.len() - child_len);
        only_pseudo[8..12].copy_from_slice(&2u32.to_le_bytes());
        let decoded = decode_tree(&only_pseudo).unwrap();
        assert_eq!(decoded.nodes.len(), 2);
        assert_eq!(decoded.nodes[1].pseudo.as_deref(), Some("::before"));
    }
}
