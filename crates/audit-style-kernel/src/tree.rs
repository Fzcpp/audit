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
//!       byte-identical to the pre-rev1 emitter; bit4 = emit schema rev 2
//!       (rev1 words 120..125 + extras pack words 126/127, M369; wins over
//!       bit1); bit5 = emit schema rev 3 (rev2 payload plus word 126 bit 20
//!       background-clip:text, M441; wins over bit4 and bit1); bit2 = four f64 safe-area
//!       insets (top, right, bottom, left) follow the flags word before the
//!       nodes; bit2 clear keeps the pre-M236 byte layout and defaults the
//!       insets to 0; bit3 = media-context + global pseudo-state block, see
//!       below; unknown flag bits fail closed with TREE_ERR_BAD_FLAG)
//!   [bit2 only] f64 safe_area_top, safe_area_right, safe_area_bottom,
//!       safe_area_left (finite; negative values clamp to 0)
//!   [bit3 only] 32-byte media-context block (6 LE u32 words + 1 LE f64):
//!       u32 pointer                0 unset, 1 fine, 2 coarse, 3 none
//!       u32 hover                  0 unset, 1 hover, 2 none
//!       u32 any_pointer            0 unset (mirrors pointer), 1 fine,
//!                                  2 coarse, 3 none
//!       u32 any_hover              0 unset (mirrors hover), 1 hover, 2 none
//!       u32 prefers_reduced_motion 0 no-preference, 1 reduce
//!       u32 global_pseudo_state_bits  OR-ed into every node's
//!                                  pseudo_state_bits while matching; known
//!                                  mask 0xff (hover, active, focus,
//!                                  focus-visible, focus-within, disabled,
//!                                  checked, enabled), unknown bits fail closed
//!       f64 aspect_ratio           0 = derive from viewport width/height;
//!                                  finite > 0 = explicit ratio override;
//!                                  negative/non-finite fail closed
//!       Blocks follow the flags word in ascending flag-bit order (safe-area
//!       block bit2 first, then the media-context block bit3).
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
/// Header `flags` bit3: a 32-byte media-context block (6 LE u32 words + 1 LE
/// f64, see the module docs) follows the flags word (after the bit2 safe-area
/// block when both are set) before the node list. It carries the pointer /
/// hover / any-pointer / any-hover / prefers-reduced-motion / aspect-ratio
/// media state and the global pseudo-state input bitmask (M248). Clear keeps
/// the pre-M248 byte layout and every media input falls back to the JS
/// `normalizeViewport` defaults.
pub const TREE_FLAG_MEDIA_CONTEXT: u32 = 1 << 3;
/// Header `flags` bit4: emit StyleRecord v2 schema rev 2 (M369 W3.5 S4b):
/// the rev1 payload words 120..125 plus the extras-only pack in words
/// 126/127. Clear keeps the pre-M369 byte layout (bit1 -> rev1, neither ->
/// rev0); when both bit1 and bit4 are set, bit4 wins (schema rev 2).
pub const TREE_FLAG_SCHEMA_REV2: u32 = 1 << 4;
/// Header `flags` bit5: emit StyleRecord v2 schema rev 3 (M441): the rev2
/// payload words 120..127 plus the `background-clip: text` flag in word 126
/// bit 20. Wins over bit4 and bit1 (schema rev 3); clear keeps rev2/rev1/rev0.
pub const TREE_FLAG_SCHEMA_REV3: u32 = 1 << 5;
/// All header flag bits known to this decoder; any other bit fails closed
/// with `TREE_ERR_BAD_FLAG`.
pub const TREE_FLAG_KNOWN_MASK: u32 = TREE_FLAG_UA_DEFAULTS
    | TREE_FLAG_SCHEMA_REV1
    | TREE_FLAG_SAFE_AREA_INSETS
    | TREE_FLAG_MEDIA_CONTEXT
    | TREE_FLAG_SCHEMA_REV2
    | TREE_FLAG_SCHEMA_REV3;

/// Wire codes of the `pointer` / `any-pointer` media-context word.
pub const MEDIA_POINTER_UNSET: u32 = 0;
pub const MEDIA_POINTER_FINE: u32 = 1;
pub const MEDIA_POINTER_COARSE: u32 = 2;
pub const MEDIA_POINTER_NONE: u32 = 3;
/// Wire codes of the `hover` / `any-hover` media-context word.
pub const MEDIA_HOVER_UNSET: u32 = 0;
pub const MEDIA_HOVER_HOVER: u32 = 1;
pub const MEDIA_HOVER_NONE: u32 = 2;
/// Wire codes of the `prefers-reduced-motion` media-context word.
pub const MEDIA_REDUCED_MOTION_NO_PREFERENCE: u32 = 0;
pub const MEDIA_REDUCED_MOTION_REDUCE: u32 = 1;
/// Known bits of the `global_pseudo_state_bits` media-context word (bit0
/// hover, bit1 active, bit2 focus, bit3 focus-visible, bit4 focus-within,
/// bit5 disabled, bit6 checked, bit7 enabled).
pub const PSEUDO_STATE_BITS_KNOWN: u32 = 0xff;
/// Byte size of the header bit3 media-context block (`6 * u32 + f64`).
pub const TREE_MEDIA_CONTEXT_BYTES: usize = 32;

/// `pointer` / `any-pointer` media feature value carried in the AST1 header
/// media-context block (M248).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaPointer {
    Fine,
    Coarse,
    NoPointer,
}

impl MediaPointer {
    pub fn as_str(self) -> &'static str {
        match self {
            MediaPointer::Fine => "fine",
            MediaPointer::Coarse => "coarse",
            MediaPointer::NoPointer => "none",
        }
    }
}

/// `hover` / `any-hover` media feature value carried in the AST1 header
/// media-context block (M248).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaHover {
    Hover,
    NoHover,
}

impl MediaHover {
    pub fn as_str(self) -> &'static str {
        match self {
            MediaHover::Hover => "hover",
            MediaHover::NoHover => "none",
        }
    }
}

/// Decoded AST1 header media-context block (`TREE_FLAG_MEDIA_CONTEXT`, bit3,
/// M248). Mirrors the discrete media inputs of the JS `normalizeViewport`
/// state; `None` / `false` / `None` aspect ratio mean "not supplied" and fall
/// back to the JS defaults in `MediaEnv::from_tree` (`pointer: fine`,
/// `hover: hover`, `any-*` mirror the primary values, `no-preference`, aspect
/// ratio derived from the viewport when height > 0).
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct TreeMedia {
    pub pointer: Option<MediaPointer>,
    pub hover: Option<MediaHover>,
    pub any_pointer: Option<MediaPointer>,
    pub any_hover: Option<MediaHover>,
    /// `true` = `reduce`, `false` = `no-preference` (JS default).
    pub prefers_reduced_motion: bool,
    /// Explicit `> 0` aspect ratio override (JS `aspectRatio` viewport field);
    /// `None` derives `viewport_width / viewport_height` when height > 0.
    pub aspect_ratio: Option<f64>,
}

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
    /// `TREE_FLAG_SCHEMA_REV1` is set in the AST1 header flags; 2 for
    /// `TREE_FLAG_SCHEMA_REV2`; 3 for `TREE_FLAG_SCHEMA_REV3`).
    pub schema_rev: u32,
    /// Safe-area insets in the fixed `[top, right, bottom, left]` order
    /// (M236). Zero when the header flag bit is clear; non-negative finite
    /// pixels otherwise. Feeds `env(safe-area-inset-*)`.
    pub safe_area: [f64; 4],
    /// Media-context inputs from the header bit3 block (M248); JS-equal
    /// defaults when the flag bit is clear.
    pub media: TreeMedia,
    /// Global pseudo-state bitmask OR-ed into every node's `pseudo_bits`
    /// during selector matching (M248; header bit3 block, `0` when absent).
    pub global_pseudo_state_bits: u32,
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
    if (flags & !TREE_FLAG_KNOWN_MASK) != 0 {
        return Err(TREE_ERR_BAD_FLAG);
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
    let (media, global_pseudo_state_bits) = if (flags & TREE_FLAG_MEDIA_CONTEXT) != 0 {
        let pointer_code = r.u32()?;
        let hover_code = r.u32()?;
        let any_pointer_code = r.u32()?;
        let any_hover_code = r.u32()?;
        let reduced_code = r.u32()?;
        let pseudo_bits = r.u32()?;
        let aspect_raw = r.f64()?;
        let pointer = match pointer_code {
            MEDIA_POINTER_UNSET => None,
            MEDIA_POINTER_FINE => Some(MediaPointer::Fine),
            MEDIA_POINTER_COARSE => Some(MediaPointer::Coarse),
            MEDIA_POINTER_NONE => Some(MediaPointer::NoPointer),
            _ => return Err(TREE_ERR_BAD_FLAG),
        };
        let hover = match hover_code {
            MEDIA_HOVER_UNSET => None,
            MEDIA_HOVER_HOVER => Some(MediaHover::Hover),
            MEDIA_HOVER_NONE => Some(MediaHover::NoHover),
            _ => return Err(TREE_ERR_BAD_FLAG),
        };
        let any_pointer = match any_pointer_code {
            MEDIA_POINTER_UNSET => None,
            MEDIA_POINTER_FINE => Some(MediaPointer::Fine),
            MEDIA_POINTER_COARSE => Some(MediaPointer::Coarse),
            MEDIA_POINTER_NONE => Some(MediaPointer::NoPointer),
            _ => return Err(TREE_ERR_BAD_FLAG),
        };
        let any_hover = match any_hover_code {
            MEDIA_HOVER_UNSET => None,
            MEDIA_HOVER_HOVER => Some(MediaHover::Hover),
            MEDIA_HOVER_NONE => Some(MediaHover::NoHover),
            _ => return Err(TREE_ERR_BAD_FLAG),
        };
        let prefers_reduced_motion = match reduced_code {
            MEDIA_REDUCED_MOTION_NO_PREFERENCE => false,
            MEDIA_REDUCED_MOTION_REDUCE => true,
            _ => return Err(TREE_ERR_BAD_FLAG),
        };
        if (pseudo_bits & !PSEUDO_STATE_BITS_KNOWN) != 0 {
            return Err(TREE_ERR_BAD_FLAG);
        }
        if !aspect_raw.is_finite() || aspect_raw < 0.0 {
            return Err(TREE_ERR_LIMIT);
        }
        let aspect_ratio = if aspect_raw > 0.0 { Some(aspect_raw) } else { None };
        (
            TreeMedia {
                pointer,
                hover,
                any_pointer,
                any_hover,
                prefers_reduced_motion,
                aspect_ratio,
            },
            pseudo_bits,
        )
    } else {
        (TreeMedia::default(), 0)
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
        let class_attr_val: Option<&str> = attrs.iter().find(|(k, _)| k.eq_ignore_ascii_case("class")).map(|(_, v)| v.as_str());
        let effective_class_src: &str = match class_attr_val {
            Some(v) => v,
            None => class_raw.as_str(),
        };
        let classes = split_class_tokens(effective_class_src);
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
        schema_rev: if (flags & TREE_FLAG_SCHEMA_REV3) != 0 {
            3
        } else if (flags & TREE_FLAG_SCHEMA_REV2) != 0 {
            2
        } else if (flags & TREE_FLAG_SCHEMA_REV1) != 0 {
            1
        } else {
            0
        },
        safe_area,
        media,
        global_pseudo_state_bits,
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

/// Test helper: wire-level media-context block values (M248). Raw `u32` codes
/// so negative tests can inject invalid enum values / unknown bits / bad
/// aspect ratios and assert the decoder fails closed.
#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TestMediaContext {
    pub pointer: u32,
    pub hover: u32,
    pub any_pointer: u32,
    pub any_hover: u32,
    pub prefers_reduced_motion: u32,
    pub global_pseudo_state_bits: u32,
    pub aspect_ratio: f64,
}

#[cfg(test)]
impl Default for TestMediaContext {
    fn default() -> Self {
        Self {
            pointer: MEDIA_POINTER_UNSET,
            hover: MEDIA_HOVER_UNSET,
            any_pointer: MEDIA_POINTER_UNSET,
            any_hover: MEDIA_HOVER_UNSET,
            prefers_reduced_motion: MEDIA_REDUCED_MOTION_NO_PREFERENCE,
            global_pseudo_state_bits: 0,
            aspect_ratio: 0.0,
        }
    }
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
    encode_tree_with_context_for_test(
        viewport_w,
        viewport_h,
        default_font_size,
        flags,
        safe_area,
        None,
        nodes,
        pseudos,
    )
}

/// Test helper: full AST1 header control (M236 safe-area block + M248
/// media-context block). `Some` for `safe_area` / `media` sets the matching
/// header flag bit and appends that block after the flags word in ascending
/// flag-bit order (safe area first, then media context); `None` clears the
/// bit and omits the block.
#[cfg(test)]
pub fn encode_tree_with_context_for_test(
    viewport_w: f64,
    viewport_h: f64,
    default_font_size: f64,
    flags: u32,
    safe_area: Option<[f64; 4]>,
    media: Option<TestMediaContext>,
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
    let mut flags = match safe_area {
        Some(_) => flags | TREE_FLAG_SAFE_AREA_INSETS,
        None => flags & !TREE_FLAG_SAFE_AREA_INSETS,
    };
    flags = match media {
        Some(_) => flags | TREE_FLAG_MEDIA_CONTEXT,
        None => flags & !TREE_FLAG_MEDIA_CONTEXT,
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
    if let Some(m) = media {
        out.extend_from_slice(&m.pointer.to_le_bytes());
        out.extend_from_slice(&m.hover.to_le_bytes());
        out.extend_from_slice(&m.any_pointer.to_le_bytes());
        out.extend_from_slice(&m.any_hover.to_le_bytes());
        out.extend_from_slice(&m.prefers_reduced_motion.to_le_bytes());
        out.extend_from_slice(&m.global_pseudo_state_bits.to_le_bytes());
        out.extend_from_slice(&m.aspect_ratio.to_le_bytes());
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
        let rev2 = decode_tree(&encode_tree_with_flags_for_test(
            10.0,
            10.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS | TREE_FLAG_SCHEMA_REV2,
            &nodes,
        ))
        .unwrap();
        assert_eq!(rev2.schema_rev, 2);
        let rev2_both = decode_tree(&encode_tree_with_flags_for_test(
            10.0,
            10.0,
            16.0,
            TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2,
            &nodes,
        ))
        .unwrap();
        assert_eq!(rev2_both.schema_rev, 2, "bit4 wins over bit1");
        let rev3 = decode_tree(&encode_tree_with_flags_for_test(
            10.0,
            10.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS | TREE_FLAG_SCHEMA_REV3,
            &nodes,
        ))
        .unwrap();
        assert_eq!(rev3.schema_rev, 3);
        let rev3_all = decode_tree(&encode_tree_with_flags_for_test(
            10.0,
            10.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS | TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2 | TREE_FLAG_SCHEMA_REV3,
            &nodes,
        ))
        .unwrap();
        assert_eq!(rev3_all.schema_rev, 3, "bit5 wins over bit4 and bit1");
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
    fn media_context_header_flag_roundtrips_and_fails_closed() {
        let nodes = [(-1, KIND_ELEMENT, 0, 0, "DIV", "", "", vec![], vec![])];
        // Flag clear: legacy layout, default media context, byte-identical to
        // the pre-M248 encoding.
        let plain = encode_tree_for_test(1000.0, 800.0, 16.0, &nodes);
        let decoded_plain = decode_tree(&plain).unwrap();
        assert_eq!(decoded_plain.media, TreeMedia::default());
        assert_eq!(decoded_plain.global_pseudo_state_bits, 0);
        let legacy_with_flag_clear = encode_tree_with_context_for_test(
            1000.0,
            800.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            None,
            None,
            &nodes,
            &[],
        );
        assert_eq!(plain, legacy_with_flag_clear, "bit3 clear keeps legacy bytes");

        let media = TestMediaContext {
            pointer: MEDIA_POINTER_COARSE,
            hover: MEDIA_HOVER_NONE,
            any_pointer: MEDIA_POINTER_FINE,
            any_hover: MEDIA_HOVER_HOVER,
            prefers_reduced_motion: MEDIA_REDUCED_MOTION_REDUCE,
            global_pseudo_state_bits: 0b1000_0101,
            aspect_ratio: 16.0 / 9.0,
        };
        let with_media = encode_tree_with_context_for_test(
            1000.0,
            800.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            None,
            Some(media),
            &nodes,
            &[],
        );
        assert_eq!(TREE_MEDIA_CONTEXT_BYTES, 32);
        assert_eq!(with_media.len(), plain.len() + TREE_MEDIA_CONTEXT_BYTES);
        let decoded = decode_tree(&with_media).unwrap();
        assert_eq!(decoded.media.pointer, Some(MediaPointer::Coarse));
        assert_eq!(decoded.media.hover, Some(MediaHover::NoHover));
        assert_eq!(decoded.media.any_pointer, Some(MediaPointer::Fine));
        assert_eq!(decoded.media.any_hover, Some(MediaHover::Hover));
        assert!(decoded.media.prefers_reduced_motion);
        assert_eq!(decoded.media.aspect_ratio, Some(16.0 / 9.0));
        assert_eq!(decoded.global_pseudo_state_bits, 0b1000_0101);

        // Combined bit2 + bit3: safe-area block first, then media block.
        let combined = encode_tree_with_context_for_test(
            1000.0,
            800.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            Some([1.0, 2.0, 3.0, 4.0]),
            Some(media),
            &nodes,
            &[],
        );
        assert_eq!(combined.len(), plain.len() + 32 + TREE_MEDIA_CONTEXT_BYTES);
        let decoded_combined = decode_tree(&combined).unwrap();
        assert_eq!(decoded_combined.safe_area, [1.0, 2.0, 3.0, 4.0]);
        assert_eq!(decoded_combined.media.pointer, Some(MediaPointer::Coarse));
        assert_eq!(decoded_combined.media.aspect_ratio, Some(16.0 / 9.0));

        // Zero / negative zero aspect ratio = absent (derive from viewport).
        for zero in [0.0f64, -0.0f64] {
            let zero_media = TestMediaContext {
                aspect_ratio: zero,
                ..TestMediaContext::default()
            };
            let zero_tree = decode_tree(&encode_tree_with_context_for_test(
                1000.0,
                800.0,
                16.0,
                TREE_FLAG_UA_DEFAULTS,
                None,
                Some(zero_media),
                &nodes,
                &[],
            ))
            .unwrap();
            assert_eq!(zero_tree.media.aspect_ratio, None);
        }

        // Truncated media block fails closed with TREE_ERR_TRUNCATED.
        for keep in [40usize, 44, 56, 71] {
            let truncated = with_media[..keep].to_vec();
            assert_eq!(
                decode_tree(&truncated).unwrap_err(),
                TREE_ERR_TRUNCATED,
                "truncated media header at {keep} bytes"
            );
        }
        // Invalid enum codes / unknown global pseudo bits fail closed.
        let bad_flag_cases = [
            TestMediaContext { pointer: 4, ..TestMediaContext::default() },
            TestMediaContext { hover: 3, ..TestMediaContext::default() },
            TestMediaContext { any_pointer: 4, ..TestMediaContext::default() },
            TestMediaContext { any_hover: 3, ..TestMediaContext::default() },
            TestMediaContext { prefers_reduced_motion: 2, ..TestMediaContext::default() },
            TestMediaContext { global_pseudo_state_bits: 0x100, ..TestMediaContext::default() },
            TestMediaContext { global_pseudo_state_bits: 1 << 31, ..TestMediaContext::default() },
        ];
        for bad in bad_flag_cases {
            let bytes = encode_tree_with_context_for_test(
                1000.0,
                800.0,
                16.0,
                TREE_FLAG_UA_DEFAULTS,
                None,
                Some(bad),
                &nodes,
                &[],
            );
            assert_eq!(decode_tree(&bytes).unwrap_err(), TREE_ERR_BAD_FLAG, "bad media context {bad:?}");
        }
        // Non-finite / negative aspect ratios fail closed with TREE_ERR_LIMIT.
        for bad_aspect in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -1.0] {
            let bad = TestMediaContext {
                aspect_ratio: bad_aspect,
                ..TestMediaContext::default()
            };
            let bytes = encode_tree_with_context_for_test(
                1000.0,
                800.0,
                16.0,
                TREE_FLAG_UA_DEFAULTS,
                None,
                Some(bad),
                &nodes,
                &[],
            );
            assert_eq!(decode_tree(&bytes).unwrap_err(), TREE_ERR_LIMIT, "bad aspect {bad_aspect}");
        }
        // Unknown header flag bits fail closed with TREE_ERR_BAD_FLAG.
        let unknown_flag = encode_tree_with_flags_for_test(
            1000.0,
            800.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS | (1 << 6),
            &nodes,
        );
        assert_eq!(decode_tree(&unknown_flag).unwrap_err(), TREE_ERR_BAD_FLAG);
        assert_eq!(TREE_FLAG_MEDIA_CONTEXT, 1 << 3);
        assert_eq!(TREE_FLAG_SCHEMA_REV2, 1 << 4);
        assert_eq!(TREE_FLAG_SCHEMA_REV3, 1 << 5);
        assert_eq!(TREE_FLAG_KNOWN_MASK & !(0x3f), 0);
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
