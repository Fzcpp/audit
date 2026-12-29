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
//!       byte-identical to the pre-rev1 emitter)
//!   node_count x node:
//!     i32 parent (-1 for root)
//!     u8  kind (0 element, 1 text, 2 document, 3 comment)
//!     u32 flags (bit0 disabled, bit1 checked, bit2 non-empty text content)
//!     u32 pseudo_state_bits (bit0 hover, 1 active, 2 focus, 3 focus-visible,
//!         4 focus-within, 5 disabled, 6 checked, 7 enabled)
//!     string tag, string id, string class (raw className)
//!     u32 attribute_count; (string name, string value)*
//!     u32 inline_count; (string prop, string value, u8 important)*
//!
//! Nodes are listed parent-before-child with node 0 as the root.

pub const TREE_MAGIC: [u8; 4] = *b"AST1";
pub const TREE_VERSION: u32 = 1;

/// Header `flags` bit0: apply the UA default rule sheet (existing behavior).
pub const TREE_FLAG_UA_DEFAULTS: u32 = 1 << 0;
/// Header `flags` bit1: emit StyleRecord v2 schema rev 1 (words 120..125).
/// Clear keeps the legacy rev-0 128-word records byte-identical.
pub const TREE_FLAG_SCHEMA_REV1: u32 = 1 << 1;

pub const KIND_ELEMENT: u8 = 0;
pub const KIND_TEXT: u8 = 1;
pub const KIND_DOCUMENT: u8 = 2;
pub const KIND_COMMENT: u8 = 3;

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
    pub children: Vec<u32>,
    pub child_elements: Vec<u32>,
}

impl TreeNode {
    pub fn is_element(&self) -> bool {
        self.kind == KIND_ELEMENT && !self.tag.is_empty() && !self.tag.starts_with('#')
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
        if kind > 3 {
            return Err(TREE_ERR_BAD_KIND);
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
            children: Vec::new(),
            child_elements: Vec::new(),
        });
    }
    if r.remaining() != 0 {
        return Err(TREE_ERR_TRUNCATED);
    }
    for index in 0..nodes.len() {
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
        nodes,
    })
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
    fn push_str(out: &mut Vec<u8>, s: &str) {
        let units: Vec<u16> = s.encode_utf16().collect();
        out.extend_from_slice(&(units.len() as u32).to_le_bytes());
        for u in units {
            out.extend_from_slice(&u.to_le_bytes());
        }
    }
    let mut out = Vec::new();
    out.extend_from_slice(&TREE_MAGIC);
    out.extend_from_slice(&TREE_VERSION.to_le_bytes());
    out.extend_from_slice(&(nodes.len() as u32).to_le_bytes());
    out.extend_from_slice(&viewport_w.to_le_bytes());
    out.extend_from_slice(&viewport_h.to_le_bytes());
    out.extend_from_slice(&default_font_size.to_le_bytes());
    out.extend_from_slice(&flags.to_le_bytes());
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
}
