//! Bucket-indexed selector matching.
//!
//! Port of `src/air-style/selector.mjs` matching (`matchSelector`,
//! `matchComplex`, `matchCompound`, `matchSimple`, `:has()` relative chains,
//! `:nth-*` `of` filters, attribute operators, structural/state pseudos) on
//! the decoded APR1 AST. `SelectorIndex` builds a rightmost-compound bucket
//! index at rule-set time so matching is O(candidate rules) instead of
//! O(rules x nodes). Pseudo-element complexes (normalized `::name` on the
//! complex) go into a separate bucket keyed by pseudo name and are matched
//! against the originating element for `KIND_PSEUDO` tree nodes, mirroring
//! `matchPseudoElementSelector`; they never match as element selectors. Media
//! evaluation mirrors JS `matchesMediaResolved` (bounds objects +
//! dimension/pointer/hover/any-pointer/any-hover/prefers-reduced-motion/
//! aspect-ratio media strings with the JS value grammars; M248 reads the
//! discrete media inputs and the global pseudo-state input bitmask from the
//! AST1 header media-context block).

use std::collections::HashMap;

use crate::apr1::{ComplexId, Media, PseudoKind, RuleTable, Simple, Spec, StrId};
use crate::tree::{
    normalize_pseudo_element, MediaHover, MediaPointer, Tree, KIND_TEXT, NODE_FLAG_CHECKED,
    NODE_FLAG_DISABLED, NODE_FLAG_HAS_TEXT,
};

pub const PSEUDO_BIT_HOVER: u32 = 1 << 0;
pub const PSEUDO_BIT_ACTIVE: u32 = 1 << 1;
pub const PSEUDO_BIT_FOCUS: u32 = 1 << 2;
pub const PSEUDO_BIT_FOCUS_VISIBLE: u32 = 1 << 3;
pub const PSEUDO_BIT_FOCUS_WITHIN: u32 = 1 << 4;
pub const PSEUDO_BIT_DISABLED: u32 = 1 << 5;
pub const PSEUDO_BIT_CHECKED: u32 = 1 << 6;
pub const PSEUDO_BIT_ENABLED: u32 = 1 << 7;

pub fn pseudo_bit_for_name(name: &str) -> Option<u32> {
    Some(match name {
        "hover" => PSEUDO_BIT_HOVER,
        "active" => PSEUDO_BIT_ACTIVE,
        "focus" => PSEUDO_BIT_FOCUS,
        "focus-visible" => PSEUDO_BIT_FOCUS_VISIBLE,
        "focus-within" => PSEUDO_BIT_FOCUS_WITHIN,
        "disabled" => PSEUDO_BIT_DISABLED,
        "checked" => PSEUDO_BIT_CHECKED,
        "enabled" => PSEUDO_BIT_ENABLED,
        _ => return None,
    })
}

#[derive(Debug, Clone, Copy)]
pub struct MediaEnv {
    pub width: f64,
    pub height: f64,
    pub pointer: &'static str,
    pub hover: &'static str,
    pub any_pointer: &'static str,
    pub any_hover: &'static str,
    pub prefers_reduced_motion: &'static str,
    pub aspect_ratio: Option<f64>,
}

impl MediaEnv {
    /// Build the media evaluation environment from the AST1 tree header.
    /// Discrete media inputs come from the header bit3 media-context block
    /// (M248); when the flag is clear — or an individual field is unset —
    /// every value falls back to the JS `normalizeViewport` defaults:
    /// `pointer: fine`, `hover: hover`, `any-pointer`/`any-hover` mirroring
    /// the primary values, `prefers-reduced-motion: no-preference`, and an
    /// aspect ratio derived from `viewport_width / viewport_height` when the
    /// height is positive (otherwise `None`, so aspect features fail closed).
    /// An explicit header aspect ratio (`> 0`) wins over the derived ratio.
    pub fn from_tree(tree: &Tree) -> Self {
        let width = tree.viewport_w;
        let height = tree.viewport_h;
        let media = &tree.media;
        let pointer = media.pointer.unwrap_or(MediaPointer::Fine);
        let hover = media.hover.unwrap_or(MediaHover::Hover);
        let any_pointer = media.any_pointer.unwrap_or(pointer);
        let any_hover = media.any_hover.unwrap_or(hover);
        let aspect_ratio = match media.aspect_ratio {
            Some(v) if v > 0.0 => Some(v),
            _ => {
                if height > 0.0 {
                    Some(width / height)
                } else {
                    None
                }
            }
        };
        Self {
            width,
            height,
            pointer: pointer.as_str(),
            hover: hover.as_str(),
            any_pointer: any_pointer.as_str(),
            any_hover: any_hover.as_str(),
            prefers_reduced_motion: if media.prefers_reduced_motion {
                "reduce"
            } else {
                "no-preference"
            },
            aspect_ratio,
        }
    }
}

fn media_group_matches(group: &str, env: &MediaEnv) -> bool {
    let trimmed = group.trim();
    if trimmed.is_empty() {
        return false;
    }
    // Split on case-insensitive `\s+and\s+`.
    let lower = trimmed.to_lowercase();
    let mut parts: Vec<String> = Vec::new();
    let mut start = 0usize;
    let bytes = lower.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i].is_ascii_whitespace() {
            let ws_start = i;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i + 3 <= bytes.len() && &lower[i..i + 3] == "and" {
                let after = i + 3;
                if after < bytes.len() && bytes[after].is_ascii_whitespace() {
                    parts.push(trimmed[start..ws_start].trim().to_string());
                    i = after;
                    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                        i += 1;
                    }
                    start = i;
                    continue;
                }
            }
            continue;
        }
        i += 1;
    }
    parts.push(trimmed[start..].trim().to_string());
    for part in &parts {
        let p = part.trim().to_lowercase();
        if p.is_empty() {
            return false;
        }
        if p == "all" || p == "screen" || p == "only screen" {
            continue;
        }
        if !media_feature_matches(&p, env) {
            return false;
        }
    }
    true
}

/// Parse an unsigned decimal matching the JS media-value grammar
/// `[0-9]*\.?[0-9]+` (no sign, no exponent, at least one digit and at least
/// one digit after the decimal point when a dot is present). Values outside
/// the JS grammar fail closed (`None`).
fn parse_js_unsigned_decimal(text: &str) -> Option<f64> {
    let bytes = text.as_bytes();
    if bytes.is_empty() {
        return None;
    }
    let mut dot_index: Option<usize> = None;
    let mut digits = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'.' {
            if dot_index.is_some() {
                return None;
            }
            dot_index = Some(i);
        } else if b.is_ascii_digit() {
            digits += 1;
        } else {
            return None;
        }
    }
    if digits == 0 {
        return None;
    }
    if let Some(di) = dot_index {
        if di + 1 >= bytes.len() {
            return None;
        }
    }
    let mut normalized = text.to_string();
    if dot_index == Some(0) {
        normalized.insert(0, '0');
    }
    let value: f64 = normalized.parse().ok()?;
    if value.is_finite() {
        Some(value)
    } else {
        None
    }
}

/// Parse a `width` / `height` media feature value with the JS
/// `MEDIA_DIMENSION_RE` number syntax: `[0-9]*\.?[0-9]+` with an optional
/// immediately-following `px` suffix (no sign, exponent, or space before
/// `px`). Invalid values fail closed (`None`).
fn parse_dimension_value(text: &str) -> Option<f64> {
    let t = text.trim();
    if let Some(num) = t.strip_suffix("px") {
        return parse_js_unsigned_decimal(num);
    }
    parse_js_unsigned_decimal(t)
}

/// Parse an aspect-ratio media value with the JS `parseAspectRatioValue`
/// grammar: a non-negative decimal or an `a/b` ratio (`b > 0`) where both
/// sides use the JS unsigned-decimal syntax. Invalid values fail closed.
fn parse_aspect_ratio_value(text: &str) -> Option<f64> {
    let t = text.trim();
    if t.is_empty() {
        return None;
    }
    if let Some((num_text, den_text)) = t.split_once('/') {
        if den_text.contains('/') {
            return None;
        }
        let num = parse_js_unsigned_decimal(num_text.trim())?;
        let den = parse_js_unsigned_decimal(den_text.trim())?;
        if den <= 0.0 {
            return None;
        }
        let ratio = num / den;
        if ratio.is_finite() {
            Some(ratio)
        } else {
            None
        }
    } else {
        parse_js_unsigned_decimal(t)
    }
}

/// JS `aspectRatioEquals`: relative 1e-9 tolerance with a 1.0 floor.
fn aspect_ratio_equals(actual: f64, target: f64) -> bool {
    (actual - target).abs() <= 1e-9 * 1.0f64.max(target.abs())
}

fn is_pointer_keyword(value: &str) -> bool {
    matches!(value, "coarse" | "fine" | "none")
}

fn is_hover_keyword(value: &str) -> bool {
    matches!(value, "hover" | "none")
}

fn media_feature_matches(p: &str, env: &MediaEnv) -> bool {
    let inner = match p.strip_prefix('(').and_then(|s| s.strip_suffix(')')) {
        Some(i) => i.trim(),
        None => return false,
    };
    // Bare features: mirrors JS `MEDIA_BARE_RE` (`prefers-reduced-motion`,
    // `pointer`, `hover`, `any-pointer`, `any-hover`; bare `aspect-ratio`
    // is not a JS bare feature and fails closed).
    match inner {
        "prefers-reduced-motion" => return env.prefers_reduced_motion == "reduce",
        "pointer" => return env.pointer != "none",
        "any-pointer" => return env.any_pointer != "none",
        "hover" => return env.hover != "none",
        "any-hover" => return env.any_hover != "none",
        _ => {}
    }
    let (name, value) = match inner.split_once(':') {
        Some((n, v)) => (n.trim(), v.trim()),
        None => return false,
    };
    match name {
        "min-width" | "max-width" | "min-height" | "max-height" | "width" | "height" => {
            let v = match parse_dimension_value(value) {
                Some(v) => v,
                None => return false,
            };
            match name {
                "min-width" => env.width >= v,
                "max-width" => env.width <= v,
                "min-height" => env.height >= v,
                "max-height" => env.height <= v,
                "width" => env.width == v,
                "height" => env.height == v,
                _ => false,
            }
        }
        "prefers-reduced-motion" => match value {
            "reduce" => env.prefers_reduced_motion == "reduce",
            "no-preference" => env.prefers_reduced_motion == "no-preference",
            // JS `MEDIA_PREFERRED_RE` only accepts reduce|no-preference.
            _ => false,
        },
        "pointer" | "any-pointer" => {
            if !is_pointer_keyword(value) {
                return false;
            }
            let actual = if name == "pointer" { env.pointer } else { env.any_pointer };
            actual == value
        }
        "hover" | "any-hover" => {
            if !is_hover_keyword(value) {
                return false;
            }
            let actual = if name == "hover" { env.hover } else { env.any_hover };
            actual == value
        }
        "aspect-ratio" | "min-aspect-ratio" | "max-aspect-ratio" => {
            let target = match parse_aspect_ratio_value(value) {
                Some(v) => v,
                None => return false,
            };
            let actual = match env.aspect_ratio {
                Some(v) => v,
                None => return false,
            };
            match name {
                "aspect-ratio" => aspect_ratio_equals(actual, target),
                "min-aspect-ratio" => actual >= target,
                _ => actual <= target,
            }
        }
        _ => false,
    }
}

pub fn media_matches(table: &RuleTable, media: &Media, env: &MediaEnv) -> bool {
    match media {
        Media::None => true,
        Media::Bounds {
            min_width,
            max_width,
            min_height,
            max_height,
        } => {
            if let Some(v) = min_width {
                if !(env.width >= *v) {
                    return false;
                }
            }
            if let Some(v) = max_width {
                if !(env.width <= *v) {
                    return false;
                }
            }
            if let Some(v) = min_height {
                if !(env.height >= *v) {
                    return false;
                }
            }
            if let Some(v) = max_height {
                if !(env.height <= *v) {
                    return false;
                }
            }
            true
        }
        Media::Str(id) => {
            let text = table.string_lossy(*id);
            for group in text.split(',') {
                if media_group_matches(group, env) {
                    return true;
                }
            }
            false
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MatchResult {
    pub matched: bool,
    pub specificity: Spec,
}

#[derive(Debug, Clone)]
struct IndexEntry {
    rule_index: u32,
    complex: ComplexId,
    spec: Spec,
}

#[derive(Debug, Clone, Default)]
struct BucketIndex {
    entries: Vec<IndexEntry>,
    id_buckets: HashMap<String, Vec<u32>>,
    class_buckets: HashMap<String, Vec<u32>>,
    type_buckets: HashMap<String, Vec<u32>>,
    type_keys: Vec<String>,
    type_hash_map: HashMap<u64, Vec<u32>>,
    universal: Vec<u32>,
}

fn fnv1a_hash_bytes(bytes: impl Iterator<Item = u8>) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

impl BucketIndex {
    fn push_complex(
        &mut self,
        table: &RuleTable,
        rule_index: u32,
        complex_id: ComplexId,
        complex: &crate::apr1::Complex,
    ) {
        let entry_id = self.entries.len() as u32;
        self.entries.push(IndexEntry {
            rule_index,
            complex: complex_id,
            spec: complex.spec,
        });
        let rightmost = match complex.parts.last() {
            Some(&cid) => table.compound(cid),
            None => return,
        };
        let mut indexed_by_id = false;
        let mut classes: Vec<String> = Vec::new();
        let mut types: Vec<String> = Vec::new();
        for &sid in &rightmost.simples {
            match table.simple(sid) {
                Simple::Id { name, .. } => {
                    self.id_buckets
                        .entry(table.string_lossy(*name))
                        .or_default()
                        .push(entry_id);
                    indexed_by_id = true;
                }
                Simple::Class { name, .. } => classes.push(table.string_lossy(*name)),
                Simple::Type { name, .. } => types.push(table.string_lossy(*name)),
                _ => {}
            }
        }
        if indexed_by_id {
            return;
        }
        if !classes.is_empty() {
            for class in classes {
                self.class_buckets.entry(class).or_default().push(entry_id);
            }
            return;
        }
        if !types.is_empty() {
            for t in types {
                self.type_buckets.entry(t).or_default().push(entry_id);
            }
            return;
        }
        self.universal.push(entry_id);
    }

    fn finalize_type_lookup(&mut self) {
        self.type_keys = self.type_buckets.keys().cloned().collect();
        self.type_keys.sort_unstable();
        self.type_hash_map.clear();
        for (k, key) in self.type_keys.iter().enumerate() {
            let hash = fnv1a_hash_bytes(key.bytes());
            self.type_hash_map.entry(hash).or_default().push(k as u32);
        }
    }

    fn candidates(&self, tree: &Tree, node_index: u32) -> Vec<u32> {
        let mut v = Vec::with_capacity(32);
        self.candidates_into(tree, node_index, &mut v);
        v
    }

    fn candidates_into(&self, tree: &Tree, node_index: u32, out: &mut Vec<u32>) {
        let node = &tree.nodes[node_index as usize];
        out.clear();
        if let Some(id) = node_id_ref(tree, node_index) {
            if let Some(list) = self.id_buckets.get(id) {
                out.extend_from_slice(list);
            }
        }
        for class in &node.classes {
            if let Some(list) = self.class_buckets.get(class.as_str()) {
                out.extend_from_slice(list);
            }
        }
        if node.tag.is_ascii() {
            if !self.type_hash_map.is_empty() {
                let hash = fnv1a_hash_bytes(node.tag.bytes().map(|b| b.to_ascii_uppercase()));
                if let Some(indices) = self.type_hash_map.get(&hash) {
                    for &k in indices {
                        let key = &self.type_keys[k as usize];
                        if node.tag.bytes().map(|b| b.to_ascii_uppercase()).eq(key.bytes()) {
                            if let Some(list) = self.type_buckets.get(key) {
                                out.extend_from_slice(list);
                            }
                            break;
                        }
                    }
                }
            } else {
                let tag = node.tag.to_ascii_uppercase();
                if let Some(list) = self.type_buckets.get(&tag) {
                    out.extend_from_slice(list);
                }
            }
        } else {
            let tag = node.tag.to_uppercase();
            if let Some(list) = self.type_buckets.get(&tag) {
                out.extend_from_slice(list);
            }
        }
        out.extend_from_slice(&self.universal);
        out.sort_unstable();
        out.dedup();
    }

    /// One entry per rule (best specificity of the matching complexes) that
    /// may match `node_index`, in rule order.
    fn matching(&self, table: &RuleTable, tree: &Tree, node_index: u32, env: &MediaEnv) -> Vec<(u32, Spec)> {
        let mut cand_scratch = Vec::with_capacity(32);
        self.matching_with_scratch(table, tree, node_index, env, &mut cand_scratch)
    }

    fn matching_with_scratch(
        &self,
        table: &RuleTable,
        tree: &Tree,
        node_index: u32,
        env: &MediaEnv,
        cand_scratch: &mut Vec<u32>,
    ) -> Vec<(u32, Spec)> {
        let mut complex_memo = HashMap::new();
        self.matching_with_memo(table, tree, node_index, env, cand_scratch, &mut complex_memo)
    }

    fn matching_with_memo(
        &self,
        table: &RuleTable,
        tree: &Tree,
        node_index: u32,
        env: &MediaEnv,
        cand_scratch: &mut Vec<u32>,
        complex_memo: &mut HashMap<(u32, i32, u32), bool>,
    ) -> Vec<(u32, Spec)> {
        self.candidates_into(tree, node_index, cand_scratch);
        let mut out: Vec<(u32, Spec)> = Vec::with_capacity(8);
        let mut current_rule: Option<u32> = None;
        let mut best: Option<Spec> = None;
        for &entry_id in cand_scratch.iter() {
            let entry = &self.entries[entry_id as usize];
            if current_rule != Some(entry.rule_index) {
                if let (Some(rule_index), Some(spec)) = (current_rule, best) {
                    out.push((rule_index, spec));
                }
                current_rule = Some(entry.rule_index);
                best = None;
            }
            let rule = &table.rules[entry.rule_index as usize];
            if !media_matches(table, &rule.media, env) {
                continue;
            }
            if !match_complex_memo_inner(table, tree, entry.complex, node_index, complex_memo) {
                continue;
            }
            let spec = entry.spec;
            best = Some(match best {
                Some(prev) => {
                    if compare_spec(spec, prev) == std::cmp::Ordering::Greater {
                        spec
                    } else {
                        prev
                    }
                }
                None => spec,
            });
        }
        if let (Some(rule_index), Some(spec)) = (current_rule, best) {
            out.push((rule_index, spec));
        }
        out
    }
}

#[derive(Debug, Clone, Default)]
pub struct SelectorIndex {
    elements: BucketIndex,
    /// Pseudo-element complexes keyed by normalized pseudo name (`::before`,
    /// `::first-line`, `::part(foo)`, ...), mirroring JS `_pseudoRules`
    /// grouping by `complex.pseudoElement`.
    pseudos: HashMap<String, BucketIndex>,
}

fn compare_spec(a: Spec, b: Spec) -> std::cmp::Ordering {
    for i in 0..3 {
        if a.0[i] != b.0[i] {
            return a.0[i].cmp(&b.0[i]);
        }
    }
    std::cmp::Ordering::Equal
}

impl SelectorIndex {
    pub fn build(table: &RuleTable) -> Self {
        let mut index = SelectorIndex::default();
        for (rule_index, rule) in table.rules.iter().enumerate() {
            for &complex_id in &rule.selector.selectors {
                let complex = table.complex(complex_id);
                match complex.pseudo_element {
                    None => {
                        index.elements.push_complex(table, rule_index as u32, complex_id, complex);
                    }
                    Some(sid) => {
                        // Pseudo-element selectors target a pseudo node attached
                        // to the origin element, never the element itself.
                        let raw = table.string_lossy(sid);
                        if let Some(name) = normalize_pseudo_element(&raw) {
                            index
                                .pseudos
                                .entry(name)
                                .or_default()
                                .push_complex(table, rule_index as u32, complex_id, complex);
                        }
                    }
                }
            }
        }
        index.elements.finalize_type_lookup();
        for bucket in index.pseudos.values_mut() {
            bucket.finalize_type_lookup();
        }
        index
    }

    /// Element rules matching `node_index` (pseudo-element complexes are
    /// skipped, exactly like JS `collectMatchingDeclarations`).
    pub fn matching_rules(&self, table: &RuleTable, tree: &Tree, node_index: u32, env: &MediaEnv) -> Vec<(u32, Spec)> {
        let mut cand_scratch = Vec::with_capacity(32);
        self.matching_rules_with_scratch(table, tree, node_index, env, &mut cand_scratch)
    }

    pub(crate) fn matching_rules_with_scratch(
        &self,
        table: &RuleTable,
        tree: &Tree,
        node_index: u32,
        env: &MediaEnv,
        scratch: &mut Vec<u32>,
    ) -> Vec<(u32, Spec)> {
        self.matching_rules_with_memo(table, tree, node_index, env, scratch, &mut HashMap::new())
    }

    pub(crate) fn matching_rules_with_memo(
        &self,
        table: &RuleTable,
        tree: &Tree,
        node_index: u32,
        env: &MediaEnv,
        scratch: &mut Vec<u32>,
        complex_memo: &mut HashMap<(u32, i32, u32), bool>,
    ) -> Vec<(u32, Spec)> {
        let node = &tree.nodes[node_index as usize];
        if !node.is_element() {
            return Vec::new();
        }
        self.elements.matching_with_memo(table, tree, node_index, env, scratch, complex_memo)
    }

    /// Pseudo-element rules for `pseudo_name` matching the originating
    /// element `origin_index` (mirrors JS `matchPseudoElementSelector`:
    /// normalized pseudo name equality, complex matched against the origin
    /// element, best specificity across the rule's matching complexes).
    pub fn matching_pseudo_rules(
        &self,
        table: &RuleTable,
        tree: &Tree,
        origin_index: u32,
        pseudo_name: &str,
        env: &MediaEnv,
    ) -> Vec<(u32, Spec)> {
        let mut cand_scratch = Vec::with_capacity(32);
        self.matching_pseudo_rules_with_scratch(table, tree, origin_index, pseudo_name, env, &mut cand_scratch)
    }

    pub(crate) fn matching_pseudo_rules_with_scratch(
        &self,
        table: &RuleTable,
        tree: &Tree,
        origin_index: u32,
        pseudo_name: &str,
        env: &MediaEnv,
        scratch: &mut Vec<u32>,
    ) -> Vec<(u32, Spec)> {
        self.matching_pseudo_rules_with_memo(
            table,
            tree,
            origin_index,
            pseudo_name,
            env,
            scratch,
            &mut HashMap::new(),
        )
    }

    pub(crate) fn matching_pseudo_rules_with_memo(
        &self,
        table: &RuleTable,
        tree: &Tree,
        origin_index: u32,
        pseudo_name: &str,
        env: &MediaEnv,
        scratch: &mut Vec<u32>,
        complex_memo: &mut HashMap<(u32, i32, u32), bool>,
    ) -> Vec<(u32, Spec)> {
        let node = &tree.nodes[origin_index as usize];
        if !node.is_element() {
            return Vec::new();
        }
        match self.pseudos.get(pseudo_name) {
            Some(bucket) => bucket.matching_with_memo(
                table,
                tree,
                origin_index,
                env,
                scratch,
                complex_memo,
            ),
            None => Vec::new(),
        }
    }
}

fn node_id_ref<'a>(tree: &'a Tree, node_index: u32) -> Option<&'a str> {
    let node = &tree.nodes[node_index as usize];
    if !node.id.is_empty() {
        return Some(node.id.as_str());
    }
    node.attr("id")
}

pub fn node_id(tree: &Tree, node_index: u32) -> Option<String> {
    node_id_ref(tree, node_index).map(|s| s.to_string())
}

fn get_attribute_ref<'a>(tree: &'a Tree, node_index: u32, name: &str) -> Option<&'a str> {
    let node = &tree.nodes[node_index as usize];
    if let Some(v) = node.attr(name) {
        return Some(v);
    }
    if name.is_ascii() {
        if name.eq_ignore_ascii_case("class") && !node.class_raw.is_empty() {
            return Some(node.class_raw.as_str());
        }
        if name.eq_ignore_ascii_case("id") && !node.id.is_empty() {
            return Some(node.id.as_str());
        }
        return None;
    }
    let lower = name.to_lowercase();
    if lower == "class" && !node.class_raw.is_empty() {
        return Some(node.class_raw.as_str());
    }
    if lower == "id" && !node.id.is_empty() {
        return Some(node.id.as_str());
    }
    None
}

pub fn get_attribute(tree: &Tree, node_index: u32, name: &str) -> Option<String> {
    get_attribute_ref(tree, node_index, name).map(|s| s.to_string())
}

#[cfg(test)]
fn ascii_lower(s: &str) -> String {
    s.chars()
        .map(|c| if c.is_ascii_uppercase() { c.to_ascii_lowercase() } else { c })
        .collect()
}

fn has_class_token(tree: &Tree, node_index: u32, token: &str) -> bool {
    let node = &tree.nodes[node_index as usize];
    node.classes.iter().any(|c| c == token)
}

fn utf16_eq_str(units: &[u16], s: &str) -> bool {
    units.iter().copied().eq(s.encode_utf16())
}

fn units_stack_str<'a>(units: &[u16], buf: &'a mut [u8]) -> Option<&'a str> {
    let mut len = 0usize;
    for ch in std::char::decode_utf16(units.iter().copied()).map(|r| r.unwrap_or(char::REPLACEMENT_CHARACTER)) {
        let mut tmp = [0u8; 4];
        let encoded = ch.encode_utf8(&mut tmp).as_bytes();
        if len + encoded.len() > buf.len() {
            return None;
        }
        buf[len..len + encoded.len()].copy_from_slice(encoded);
        len += encoded.len();
    }
    std::str::from_utf8(&buf[..len]).ok()
}

fn tag_matches_upper_units(tag: &str, units: &[u16]) -> bool {
    if tag.is_ascii() {
        tag.len() == units.len()
            && tag.bytes().zip(units.iter()).all(|(b, &u)| {
                let up = if b.is_ascii_lowercase() { b - 32 } else { b };
                u == up as u16
            })
    } else {
        utf16_eq_str(units, &tag.to_uppercase())
    }
}

fn tag_eq_upper(tag: &str, upper: &str) -> bool {
    if tag.is_ascii() {
        tag.len() == upper.len()
            && tag.bytes().zip(upper.bytes()).all(|(b, u)| b.to_ascii_uppercase() == u)
    } else {
        tag.to_uppercase() == upper
    }
}

fn tags_eq_upper(a: &str, b: &str) -> bool {
    if a.is_ascii() && b.is_ascii() {
        a.len() == b.len()
            && a.bytes().zip(b.bytes()).all(|(x, y)| x.to_ascii_uppercase() == y.to_ascii_uppercase())
    } else {
        a.to_uppercase() == b.to_uppercase()
    }
}

fn ci_prefix(s: &str, prefix: &str) -> bool {
    s.as_bytes()
        .get(..prefix.len())
        .map(|bytes| bytes.eq_ignore_ascii_case(prefix.as_bytes()))
        .unwrap_or(false)
}

fn ci_suffix(s: &str, suffix: &str) -> bool {
    if suffix.len() > s.len() {
        return false;
    }
    s.as_bytes()[s.len() - suffix.len()..].eq_ignore_ascii_case(suffix.as_bytes())
}

fn ci_contains(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    haystack
        .as_bytes()
        .windows(needle.len())
        .any(|w| w.eq_ignore_ascii_case(needle.as_bytes()))
}

fn match_attribute(tree: &Tree, node_index: u32, name: &str, op: u8, value: Option<&str>, case_insensitive: bool) -> bool {
    let val = match get_attribute_ref(tree, node_index, name) {
        Some(v) => v,
        None => return false,
    };
    if op == 0 {
        return true;
    }
    let b = match value {
        Some(v) => v,
        None => return false,
    };
    match op {
        1 => {
            if case_insensitive {
                val.eq_ignore_ascii_case(b)
            } else {
                val == b
            }
        }
        2 => {
            if b.is_empty() || b.chars().any(is_css_ws_char) {
                return false;
            }
            if case_insensitive {
                val.split(is_css_ws_char).any(|part| part.eq_ignore_ascii_case(b))
            } else {
                val.split(is_css_ws_char).any(|part| part == b)
            }
        }
        3 => {
            let eq = if case_insensitive {
                val.eq_ignore_ascii_case(b)
            } else {
                val == b
            };
            if eq {
                true
            } else if case_insensitive {
                !b.is_empty() && ci_prefix(val, b) && val.as_bytes().get(b.len()) == Some(&b'-')
            } else {
                !b.is_empty()
                    && val.as_bytes().starts_with(b.as_bytes())
                    && val.as_bytes().get(b.len()) == Some(&b'-')
            }
        }
        4 => {
            !b.is_empty()
                && if case_insensitive {
                    ci_prefix(val, b)
                } else {
                    val.starts_with(b)
                }
        }
        5 => {
            !b.is_empty()
                && if case_insensitive {
                    ci_suffix(val, b)
                } else {
                    val.ends_with(b)
                }
        }
        6 => {
            !b.is_empty()
                && if case_insensitive {
                    ci_contains(val, b)
                } else {
                    val.contains(b)
                }
        }
        _ => false,
    }
}

fn is_css_ws_char(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\x0c' | '\r' | ' ')
}

fn element_index(tree: &Tree, node_index: u32) -> usize {
    let node = &tree.nodes[node_index as usize];
    match node.parent {
        None => 1,
        Some(p) => tree.nodes[p as usize]
            .child_elements
            .iter()
            .position(|&c| c == node_index)
            .map(|i| i + 1)
            .unwrap_or(0),
    }
}

fn parent_element(tree: &Tree, node_index: u32) -> Option<u32> {
    let p = tree.nodes[node_index as usize].parent?;
    if tree.nodes[p as usize].is_element() {
        Some(p)
    } else {
        None
    }
}

fn prev_element_sibling(tree: &Tree, node_index: u32) -> Option<u32> {
    let p = tree.nodes[node_index as usize].parent?;
    let list = &tree.nodes[p as usize].child_elements;
    let idx = list.iter().position(|&c| c == node_index)?;
    if idx == 0 {
        None
    } else {
        Some(list[idx - 1])
    }
}

fn next_element_sibling(tree: &Tree, node_index: u32) -> Option<u32> {
    let p = tree.nodes[node_index as usize].parent?;
    let list = &tree.nodes[p as usize].child_elements;
    let idx = list.iter().position(|&c| c == node_index)?;
    list.get(idx + 1).copied()
}

fn is_root_element(tree: &Tree, node_index: u32) -> bool {
    let node = &tree.nodes[node_index as usize];
    if !node.is_element() {
        return false;
    }
    let parent = match node.parent {
        None => return true,
        Some(p) => p,
    };
    if tree.nodes[parent as usize].is_element() {
        return false;
    }
    match tree.nodes[parent as usize].child_elements.first() {
        Some(&first) => first == node_index,
        None => false,
    }
}

fn is_empty_element(tree: &Tree, node_index: u32) -> bool {
    let node = &tree.nodes[node_index as usize];
    if !node.child_elements.is_empty() {
        return false;
    }
    if node.children.is_empty() {
        return (node.flags & NODE_FLAG_HAS_TEXT) == 0;
    }
    for &c in &node.children {
        let child = &tree.nodes[c as usize];
        if child.is_element() {
            return false;
        }
        if child.kind == KIND_TEXT && (child.flags & NODE_FLAG_HAS_TEXT) != 0 {
            return false;
        }
    }
    true
}

fn tag_of(tree: &Tree, node_index: u32) -> String {
    tree.nodes[node_index as usize].tag.to_uppercase()
}

fn matches_nth(index: usize, a: f64, b: f64) -> bool {
    let idx = index as f64;
    if a == 0.0 {
        return idx == b;
    }
    let diff = idx - b;
    if diff % a != 0.0 {
        return false;
    }
    diff / a >= 0.0
}

fn sibling_elements_slice<'a>(tree: &'a Tree, node_index: u32, fallback: &'a [u32; 1]) -> &'a [u32] {
    let node = &tree.nodes[node_index as usize];
    match node.parent {
        None => fallback.as_slice(),
        Some(p) => {
            let list = &tree.nodes[p as usize].child_elements;
            if list.contains(&node_index) {
                list.as_slice()
            } else {
                fallback.as_slice()
            }
        }
    }
}

fn bits_of(tree: &Tree, node_index: u32) -> u32 {
    // M248: supplied pseudo-state inputs are the node's own
    // `pseudo_state_bits` OR the header global pseudo-state bitmask, matching
    // JS `resolveTree(root, { pseudoStates: globalSet | perNode })` union
    // semantics. Every selector-matching path (direct compounds, combinators,
    // `:has`, `:not`/`:is`/`:where`, `:nth-* of`) reads state bits through
    // this helper.
    tree.nodes[node_index as usize].pseudo_bits | tree.global_pseudo_state_bits
}

fn is_disableable_tag(tag: &str) -> bool {
    matches!(
        tag,
        "BUTTON" | "INPUT" | "SELECT" | "TEXTAREA" | "OPTGROUP" | "OPTION" | "FIELDSET" | "OBJECT"
    )
}

fn is_disableable_tag_ref(tag: &str) -> bool {
    tag_eq_upper(tag, "BUTTON")
        || tag_eq_upper(tag, "INPUT")
        || tag_eq_upper(tag, "SELECT")
        || tag_eq_upper(tag, "TEXTAREA")
        || tag_eq_upper(tag, "OPTGROUP")
        || tag_eq_upper(tag, "OPTION")
        || tag_eq_upper(tag, "FIELDSET")
        || tag_eq_upper(tag, "OBJECT")
}

fn effectively_disabled(table: &RuleTable, tree: &Tree, node_index: u32, bits: u32) -> bool {
    let node = &tree.nodes[node_index as usize];
    if (bits & PSEUDO_BIT_DISABLED) != 0 {
        return true;
    }
    if node.attr("disabled").is_some() || (node.flags & NODE_FLAG_DISABLED) != 0 {
        return true;
    }
    // Ancestor fieldset[disabled] (simplified: no first-legend exemption).
    let mut in_optgroup_scope = tag_eq_upper(&node.tag, "OPTION");
    let mut cur = node.parent;
    let mut guard = 0usize;
    while let Some(ci) = cur {
        let c = &tree.nodes[ci as usize];
        if !c.is_element() {
            cur = c.parent;
            continue;
        }
        if tag_eq_upper(&c.tag, "SELECT") {
            in_optgroup_scope = false;
        }
        if tag_eq_upper(&c.tag, "FIELDSET") && (c.attr("disabled").is_some() || (c.flags & NODE_FLAG_DISABLED) != 0) {
            return true;
        }
        if in_optgroup_scope && tag_eq_upper(&c.tag, "OPTGROUP") && (c.attr("disabled").is_some() || (c.flags & NODE_FLAG_DISABLED) != 0) {
            return true;
        }
        let _ = table;
        cur = c.parent;
        guard += 1;
        if guard > 1_000_000 {
            break;
        }
    }
    false
}

fn elements_below(tree: &Tree, scope: u32, out: &mut Vec<u32>) {
    let mut stack: Vec<u32> = Vec::new();
    let kids = &tree.nodes[scope as usize].children;
    for &k in kids.iter().rev() {
        stack.push(k);
    }
    let mut seen = std::collections::HashSet::new();
    seen.insert(scope);
    let mut budget = 100_000usize;
    while let Some(cur) = stack.pop() {
        if out.len() >= budget {
            break;
        }
        if !seen.insert(cur) {
            continue;
        }
        let node = &tree.nodes[cur as usize];
        if !node.is_element() {
            for &k in node.children.iter().rev() {
                stack.push(k);
            }
            continue;
        }
        out.push(cur);
        for &k in node.children.iter().rev() {
            stack.push(k);
        }
        budget += 0;
    }
}

fn descendants_of(tree: &Tree, scope: u32) -> Vec<u32> {
    let mut out = Vec::new();
    elements_below(tree, scope, &mut out);
    out
}

fn match_has_chain_from(
    table: &RuleTable,
    tree: &Tree,
    parts: &[u32],
    combinators: &[u8],
    index: i32,
    node_index: u32,
    scope: u32,
    anchor: u8,
) -> bool {
    if index < 0 || index as usize >= parts.len() {
        return false;
    }
    let idx = index as usize;
    if !match_compound(table, tree, parts[idx], node_index) {
        return false;
    }
    if idx == 0 {
        return match anchor {
            // '>' anchor
            1 => parent_element(tree, node_index) == Some(scope),
            // '+' anchor
            2 => prev_element_sibling(tree, node_index) == Some(scope),
            // '~' anchor
            3 => {
                let mut prev = prev_element_sibling(tree, node_index);
                let mut guard = 0;
                while let Some(p) = prev {
                    if p == scope {
                        return true;
                    }
                    prev = prev_element_sibling(tree, p);
                    guard += 1;
                    if guard > 1_000_000 {
                        break;
                    }
                }
                false
            }
            // ' ' descendant anchor
            _ => {
                let mut p = parent_element(tree, node_index);
                let mut guard = 0;
                while let Some(anc) = p {
                    if anc == scope {
                        return true;
                    }
                    p = parent_element(tree, anc);
                    guard += 1;
                    if guard > 1_000_000 {
                        break;
                    }
                }
                false
            }
        };
    }
    let comb = combinators[idx - 1];
    match comb {
        // '>'
        1 => match parent_element(tree, node_index) {
            Some(p) => match_has_chain_from(table, tree, parts, combinators, index - 1, p, scope, anchor),
            None => false,
        },
        // ' ' descendant
        0 => {
            let mut p = parent_element(tree, node_index);
            let mut guard = 0;
            while let Some(anc) = p {
                if match_has_chain_from(table, tree, parts, combinators, index - 1, anc, scope, anchor) {
                    return true;
                }
                p = parent_element(tree, anc);
                guard += 1;
                if guard > 1_000_000 {
                    break;
                }
            }
            false
        }
        // '+' adjacent sibling
        2 => match prev_element_sibling(tree, node_index) {
            Some(prev) => match_has_chain_from(table, tree, parts, combinators, index - 1, prev, scope, anchor),
            None => false,
        },
        // '~' general sibling
        3 => {
            let mut prev = prev_element_sibling(tree, node_index);
            let mut guard = 0;
            while let Some(p) = prev {
                if match_has_chain_from(table, tree, parts, combinators, index - 1, p, scope, anchor) {
                    return true;
                }
                prev = prev_element_sibling(tree, p);
                guard += 1;
                if guard > 1_000_000 {
                    break;
                }
            }
            false
        }
        _ => false,
    }
}

fn match_has_relative(table: &RuleTable, tree: &Tree, relative: &crate::apr1::Relative, scope: u32) -> bool {
    let selector = table.complex(relative.selector);
    let parts = &selector.parts;
    let combinators = &selector.combinators;
    if parts.is_empty() {
        return false;
    }
    let mut candidates: Vec<u32> = Vec::new();
    if relative.anchor == 2 || relative.anchor == 3 {
        let mut sib = next_element_sibling(tree, scope);
        let mut guard = 0;
        while let Some(s) = sib {
            candidates.push(s);
            let mut desc = Vec::new();
            elements_below(tree, s, &mut desc);
            candidates.extend(desc);
            if relative.anchor == 2 {
                break;
            }
            sib = next_element_sibling(tree, s);
            guard += 1;
            if guard > 100_000 {
                break;
            }
        }
    } else {
        candidates = descendants_of(tree, scope);
    }
    for cand in candidates {
        if match_has_chain_from(
            table,
            tree,
            parts,
            combinators,
            parts.len() as i32 - 1,
            cand,
            scope,
            relative.anchor,
        ) {
            return true;
        }
    }
    false
}

fn match_simple(table: &RuleTable, tree: &Tree, simple_id: u32, node_index: u32) -> bool {
    let bits = bits_of(tree, node_index);
    match table.simple(simple_id) {
        Simple::Universal { .. } => true,
        Simple::Type { name, .. } => {
            tag_matches_upper_units(&tree.nodes[node_index as usize].tag, table.string_units(*name))
        }
        Simple::Id { name, .. } => match node_id_ref(tree, node_index) {
            Some(id) => utf16_eq_str(table.string_units(*name), id),
            None => false,
        },
        Simple::Class { name, .. } => {
            let units = table.string_units(*name);
            tree.nodes[node_index as usize].classes.iter().any(|c| utf16_eq_str(units, c))
        }
        Simple::Attr {
            name,
            op,
            value,
            case_insensitive,
            ..
        } => {
            let mut name_buf = [0u8; 128];
            let mut value_buf = [0u8; 256];
            let name_owned;
            let name_str = match units_stack_str(table.string_units(*name), &mut name_buf) {
                Some(s) => s,
                None => {
                    name_owned = table.string_lossy(*name);
                    name_owned.as_str()
                }
            };
            let value_owned;
            let value_str = match value {
                Some(id) => match units_stack_str(table.string_units(*id), &mut value_buf) {
                    Some(s) => Some(s),
                    None => {
                        value_owned = table.string_lossy(*id);
                        Some(value_owned.as_str())
                    }
                },
                None => None,
            };
            match_attribute(tree, node_index, name_str, *op, value_str, *case_insensitive)
        }
        Simple::Pseudo { name, kind, .. } => {
            let name_units = table.string_units(*name);
            let node = &tree.nodes[node_index as usize];
            match kind {
                PseudoKind::Simple => {
                    if utf16_eq_str(name_units, "first-child") {
                        element_index(tree, node_index) == 1
                    } else if utf16_eq_str(name_units, "last-child") {
                        match node.parent {
                            None => true,
                            Some(p) => {
                                let sibs = &tree.nodes[p as usize].child_elements;
                                !sibs.is_empty() && *sibs.last().unwrap() == node_index
                            }
                        }
                    } else if utf16_eq_str(name_units, "only-child") {
                        match node.parent {
                            None => true,
                            Some(p) => {
                                let sibs = &tree.nodes[p as usize].child_elements;
                                sibs.len() == 1 && sibs[0] == node_index
                            }
                        }
                    } else if utf16_eq_str(name_units, "first-of-type") {
                        let fallback = [node_index];
                        let sibs = sibling_elements_slice(tree, node_index, &fallback);
                        sibs.iter().copied().find(|&s| {
                            tags_eq_upper(&tree.nodes[s as usize].tag, &node.tag)
                        }) == Some(node_index)
                    } else if utf16_eq_str(name_units, "last-of-type") {
                        let fallback = [node_index];
                        let sibs = sibling_elements_slice(tree, node_index, &fallback);
                        sibs.iter().rev().copied().find(|&s| {
                            tags_eq_upper(&tree.nodes[s as usize].tag, &node.tag)
                        }) == Some(node_index)
                    } else if utf16_eq_str(name_units, "only-of-type") {
                        let fallback = [node_index];
                        let sibs = sibling_elements_slice(tree, node_index, &fallback);
                        let mut count = 0usize;
                        for &s in sibs {
                            if tags_eq_upper(&tree.nodes[s as usize].tag, &node.tag) {
                                count += 1;
                                if count > 1 {
                                    break;
                                }
                            }
                        }
                        count == 1
                    } else if utf16_eq_str(name_units, "empty") {
                        is_empty_element(tree, node_index)
                    } else if utf16_eq_str(name_units, "root") {
                        is_root_element(tree, node_index)
                    } else if utf16_eq_str(name_units, "disabled") {
                        if !is_disableable_tag_ref(&node.tag) {
                            false
                        } else {
                            effectively_disabled(table, tree, node_index, bits)
                        }
                    } else if utf16_eq_str(name_units, "enabled") {
                        if !is_disableable_tag_ref(&node.tag) {
                            false
                        } else {
                            !effectively_disabled(table, tree, node_index, bits)
                        }
                    } else if utf16_eq_str(name_units, "checked") {
                        node.attr("checked").is_some()
                            || (node.flags & NODE_FLAG_CHECKED) != 0
                            || (bits & PSEUDO_BIT_CHECKED) != 0
                    } else {
                        const STATE_PSEUDOS: [(&str, u32); 5] = [
                            ("hover", PSEUDO_BIT_HOVER),
                            ("active", PSEUDO_BIT_ACTIVE),
                            ("focus", PSEUDO_BIT_FOCUS),
                            ("focus-visible", PSEUDO_BIT_FOCUS_VISIBLE),
                            ("focus-within", PSEUDO_BIT_FOCUS_WITHIN),
                        ];
                        for (pname, bit) in STATE_PSEUDOS {
                            if utf16_eq_str(name_units, pname) {
                                return (bits & bit) != 0;
                            }
                        }
                        false
                    }
                }
                PseudoKind::Selectors(list) => {
                    if utf16_eq_str(name_units, "not") {
                        !list.iter().any(|&cid| match_complex(table, tree, cid, node_index))
                    } else if utf16_eq_str(name_units, "is") || utf16_eq_str(name_units, "where") {
                        list.iter().any(|&cid| match_complex(table, tree, cid, node_index))
                    } else {
                        false
                    }
                }
                PseudoKind::Has(relatives) => relatives
                    .iter()
                    .any(|rel| match_has_relative(table, tree, rel, node_index)),
                PseudoKind::Nth { a, b, of, .. } => {
                    let is_nth_of_type = utf16_eq_str(name_units, "nth-of-type")
                        || utf16_eq_str(name_units, "nth-last-of-type");
                    let of_type = is_nth_of_type;
                    let is_from_end = utf16_eq_str(name_units, "nth-last-child")
                        || utf16_eq_str(name_units, "nth-last-of-type");
                    let fallback = [node_index];
                    let sibs = sibling_elements_slice(tree, node_index, &fallback);
                    let mut pos: Option<usize> = None;
                    let mut count: usize = 0;
                    for &s in sibs {
                        let keep = if let Some(of_list) = of.as_deref() {
                            of_list.iter().any(|&cid| match_complex(table, tree, cid, s))
                        } else if of_type {
                            tags_eq_upper(&tree.nodes[s as usize].tag, &node.tag)
                        } else {
                            true
                        };
                        if keep {
                            if s == node_index && pos.is_none() {
                                pos = Some(count);
                            }
                            count += 1;
                        }
                    }
                    let idx = match pos {
                        Some(i) => i,
                        None => return false,
                    };
                    let index = if is_from_end { count - idx } else { idx + 1 };
                    matches_nth(index, *a, *b)
                }
            }
        }
    }
}

fn match_compound(table: &RuleTable, tree: &Tree, compound_id: u32, node_index: u32) -> bool {
    let node = &tree.nodes[node_index as usize];
    if !node.is_element() {
        return false;
    }
    let compound = table.compound(compound_id);
    for &sid in &compound.simples {
        if !match_simple(table, tree, sid, node_index) {
            return false;
        }
    }
    true
}

fn match_complex_from(
    table: &RuleTable,
    tree: &Tree,
    complex_id: ComplexId,
    index: i32,
    node_index: u32,
) -> bool {
    let complex = table.complex(complex_id);
    if index < 0 || index as usize >= complex.parts.len() {
        return false;
    }
    let idx = index as usize;
    if !match_compound(table, tree, complex.parts[idx], node_index) {
        return false;
    }
    if idx == 0 {
        return true;
    }
    let comb = complex.combinators[idx - 1];
    match comb {
        1 => match parent_element(tree, node_index) {
            Some(p) => match_complex_from(table, tree, complex_id, index - 1, p),
            None => false,
        },
        0 => {
            let mut p = parent_element(tree, node_index);
            let mut guard = 0;
            while let Some(anc) = p {
                if match_complex_from(table, tree, complex_id, index - 1, anc) {
                    return true;
                }
                p = parent_element(tree, anc);
                guard += 1;
                if guard > 1_000_000 {
                    break;
                }
            }
            false
        }
        2 => match prev_element_sibling(tree, node_index) {
            Some(prev) => match_complex_from(table, tree, complex_id, index - 1, prev),
            None => false,
        },
        3 => {
            let mut prev = prev_element_sibling(tree, node_index);
            let mut guard = 0;
            while let Some(p) = prev {
                if match_complex_from(table, tree, complex_id, index - 1, p) {
                    return true;
                }
                prev = prev_element_sibling(tree, p);
                guard += 1;
                if guard > 1_000_000 {
                    break;
                }
            }
            false
        }
        _ => false,
    }
}

fn match_complex_from_memo(
    table: &RuleTable,
    tree: &Tree,
    complex_id: ComplexId,
    index: i32,
    node_index: u32,
    memo: &mut HashMap<(u32, i32, u32), bool>,
) -> bool {
    if index < 0 {
        return false;
    }
    let complex = table.complex(complex_id);
    let idx = index as usize;
    if idx >= complex.parts.len() {
        return false;
    }
    if !complex.combinators[..idx].iter().any(|&c| c == 0 || c == 3) {
        return match_complex_from(table, tree, complex_id, index, node_index);
    }
    let key = (complex_id, index, node_index);
    if let Some(&cached) = memo.get(&key) {
        return cached;
    }
    let result = match_compound(table, tree, complex.parts[idx], node_index) && {
        let comb = complex.combinators[idx - 1];
        match comb {
            1 => match parent_element(tree, node_index) {
                Some(p) => match_complex_from_memo(table, tree, complex_id, index - 1, p, memo),
                None => false,
            },
            0 => {
                let mut p = parent_element(tree, node_index);
                let mut guard = 0;
                let mut found = false;
                while let Some(anc) = p {
                    if match_complex_from_memo(table, tree, complex_id, index - 1, anc, memo) {
                        found = true;
                        break;
                    }
                    p = parent_element(tree, anc);
                    guard += 1;
                    if guard > 1_000_000 {
                        break;
                    }
                }
                found
            }
            2 => match prev_element_sibling(tree, node_index) {
                Some(prev) => match_complex_from_memo(table, tree, complex_id, index - 1, prev, memo),
                None => false,
            },
            3 => {
                let mut prev = prev_element_sibling(tree, node_index);
                let mut guard = 0;
                let mut found = false;
                while let Some(p) = prev {
                    if match_complex_from_memo(table, tree, complex_id, index - 1, p, memo) {
                        found = true;
                        break;
                    }
                    prev = prev_element_sibling(tree, p);
                    guard += 1;
                    if guard > 1_000_000 {
                        break;
                    }
                }
                found
            }
            _ => false,
        }
    };
    memo.insert(key, result);
    result
}

fn match_complex_memo_inner(
    table: &RuleTable,
    tree: &Tree,
    complex_id: ComplexId,
    node_index: u32,
    memo: &mut HashMap<(u32, i32, u32), bool>,
) -> bool {
    let complex = table.complex(complex_id);
    if complex.parts.is_empty() {
        return false;
    }
    if complex.parts.len() == 1 {
        return match_compound(table, tree, complex.parts[0], node_index);
    }
    if !complex.combinators.iter().any(|&c| c == 0 || c == 3) {
        return match_complex_from(
            table,
            tree,
            complex_id,
            complex.parts.len() as i32 - 1,
            node_index,
        );
    }
    match_complex_from_memo(
        table,
        tree,
        complex_id,
        complex.parts.len() as i32 - 1,
        node_index,
        memo,
    )
}

pub fn match_complex(table: &RuleTable, tree: &Tree, complex_id: ComplexId, node_index: u32) -> bool {
    match_complex_memo_inner(table, tree, complex_id, node_index, &mut HashMap::new())
}

/// Convenience for tests / callers: match a single rule's list against a node
/// and return the best matched specificity (mirrors `matchSelector`).
pub fn match_rule_selector(table: &RuleTable, tree: &Tree, rule_index: usize, node_index: u32) -> MatchResult {
    let rule = &table.rules[rule_index];
    let mut matched = false;
    let mut best = Spec([0, 0, 0]);
    for &cid in &rule.selector.selectors {
        let complex = table.complex(cid);
        if complex.pseudo_element.is_some() {
            continue;
        }
        if match_complex(table, tree, cid, node_index) {
            let spec = complex.spec;
            if !matched || compare_spec(spec, best) == std::cmp::Ordering::Greater {
                matched = true;
                best = spec;
            }
        }
    }
    MatchResult {
        matched,
        specificity: if matched { best } else { Spec([0, 0, 0]) },
    }
}

/// Test / caller helper: match one rule's pseudo-element selector list
/// against the originating element `origin_index` for `pseudo_name`
/// (normalized), returning the best matched specificity (mirrors JS
/// `matchPseudoElementSelector`). Complexes for other pseudo elements are
/// skipped.
pub fn match_pseudo_rule_selector(
    table: &RuleTable,
    tree: &Tree,
    rule_index: usize,
    origin_index: u32,
    pseudo_name: &str,
) -> MatchResult {
    let wanted = match normalize_pseudo_element(pseudo_name) {
        Some(name) => name,
        None => {
            return MatchResult {
                matched: false,
                specificity: Spec([0, 0, 0]),
            }
        }
    };
    let rule = &table.rules[rule_index];
    let mut matched = false;
    let mut best = Spec([0, 0, 0]);
    for &cid in &rule.selector.selectors {
        let complex = table.complex(cid);
        let complex_name = complex
            .pseudo_element
            .and_then(|sid| normalize_pseudo_element(&table.string_lossy(sid)));
        if complex_name.as_deref() != Some(wanted.as_str()) {
            continue;
        }
        if match_complex(table, tree, cid, origin_index) {
            let spec = complex.spec;
            if !matched || compare_spec(spec, best) == std::cmp::Ordering::Greater {
                matched = true;
                best = spec;
            }
        }
    }
    MatchResult {
        matched,
        specificity: if matched { best } else { Spec([0, 0, 0]) },
    }
}

/// Expose `StrId` so downstream modules can build selector tests without
/// re-importing the arena type.
pub type SelectorStrId = StrId;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::apr1::{decode_apr1, Spec};
    use crate::tree::{
        decode_tree, encode_tree_for_test, encode_tree_with_context_for_test, TestMediaContext,
        KIND_DOCUMENT, KIND_ELEMENT, MEDIA_HOVER_HOVER, MEDIA_HOVER_NONE, MEDIA_HOVER_UNSET,
        MEDIA_POINTER_COARSE, MEDIA_POINTER_FINE, MEDIA_POINTER_NONE, MEDIA_POINTER_UNSET,
        MEDIA_REDUCED_MOTION_NO_PREFERENCE, MEDIA_REDUCED_MOTION_REDUCE, TREE_FLAG_UA_DEFAULTS,
    };

    // Minimal hand-built APR1 encoder for tests (same wire format as apr1.rs).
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
    fn simple_class(w: &mut Vec<u8>, name: &str, spec: [u32; 3]) {
        w.push(7);
        enc_spec(w, spec);
        enc_str(w, name);
    }
    fn simple_attr(w: &mut Vec<u8>, name: &str, op: u8, value: Option<&str>, ci: bool, spec: [u32; 3]) {
        w.push(8);
        enc_spec(w, spec);
        enc_str(w, name);
        w.push(op);
        match value {
            Some(v) => {
                w.push(1);
                enc_str(w, v);
            }
            None => w.push(0),
        }
        w.push(if ci { 1 } else { 0 });
    }
    fn simple_pseudo(w: &mut Vec<u8>, name: &str, variant: u8, spec: [u32; 3]) {
        w.push(9);
        enc_spec(w, spec);
        enc_str(w, name);
        w.push(variant);
    }
    fn compound_from_simples(w: &mut Vec<u8>, simples: &[Vec<u8>], spec: [u32; 3]) {
        w.push(3);
        enc_spec(w, spec);
        w.push(0); // no pseudo-element
        w.extend_from_slice(&(simples.len() as u32).to_le_bytes());
        for s in simples {
            w.extend_from_slice(s);
        }
    }
    fn complex_from_compounds(w: &mut Vec<u8>, compounds: &[Vec<u8>], combinators: &[u8], spec: [u32; 3]) {
        w.push(2);
        enc_spec(w, spec);
        w.push(0);
        w.extend_from_slice(&(compounds.len() as u32).to_le_bytes());
        for c in compounds {
            w.extend_from_slice(c);
        }
        w.extend_from_slice(&(combinators.len() as u32).to_le_bytes());
        for c in combinators {
            w.push(*c);
        }
    }
    fn rule_bytes(complexes: &[Vec<u8>], spec: [u32; 3], order: f64) -> Vec<u8> {
        rule_bytes_media(complexes, spec, order, None)
    }
    fn rule_bytes_media(complexes: &[Vec<u8>], spec: [u32; 3], order: f64, media: Option<&str>) -> Vec<u8> {
        let mut w = Vec::new();
        w.push(1); // LIST
        enc_spec(&mut w, spec);
        enc_str(&mut w, ".sel");
        w.extend_from_slice(&(complexes.len() as u32).to_le_bytes());
        for c in complexes {
            w.extend_from_slice(c);
        }
        w.extend_from_slice(&0u32.to_le_bytes()); // no declarations
        match media {
            Some(text) => {
                w.push(1); // media string
                enc_str(&mut w, text);
            }
            None => w.push(0), // media null
        }
        enc_spec(&mut w, spec);
        w.extend_from_slice(&order.to_le_bytes());
        w.push(0);
        w.push(0);
        w.push(0);
        w
    }
    fn table_from_rules(rules: &[Vec<u8>]) -> RuleTable {
        let mut w = Vec::new();
        w.extend_from_slice(&crate::apr1::APR1_MAGIC);
        w.extend_from_slice(&1u32.to_le_bytes());
        w.extend_from_slice(&0u32.to_le_bytes());
        w.extend_from_slice(&(rules.len() as u32).to_le_bytes());
        for r in rules {
            w.extend_from_slice(r);
        }
        decode_apr1(&w).unwrap()
    }
    fn class_complex(class: &str) -> Vec<u8> {
        let c = {
            let mut v = Vec::new();
            compound_from_simples(&mut v, &[{
                let mut s = Vec::new();
                simple_class(&mut s, class, [0, 1, 0]);
                s
            }], [0, 1, 0]);
            v
        };
        let mut v = Vec::new();
        complex_from_compounds(&mut v, &[c], &[], [0, 1, 0]);
        v
    }
    fn tree_for() -> Tree {
        let bytes = encode_tree_for_test(
            1000.0,
            800.0,
            16.0,
            &[
                (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "main", "card active", vec![("data-kind", "row")], vec![]),
                (1, KIND_ELEMENT, 0, 0, "SPAN", "", "item first", vec![], vec![]),
                (1, KIND_ELEMENT, 0, 0, "SPAN", "", "item", vec![], vec![]),
                (1, KIND_ELEMENT, 0, 0, "SPAN", "", "item last", vec![], vec![]),
                (1, KIND_ELEMENT, 0, 0, "DIV", "", "row", vec![], vec![]),
                (5, KIND_ELEMENT, 0, 0, "DIV", "", "badge", vec![], vec![]),
                (5, KIND_ELEMENT, 0, 0, "DIV", "", "item", vec![], vec![]),
            ],
        );
        crate::tree::decode_tree(&bytes).unwrap()
    }

    #[test]
    fn matches_class_id_type_and_bucket_index() {
        let table = table_from_rules(&[rule_bytes(&[class_complex("card")], [0, 1, 0], 0.0)]);
        let tree = tree_for();
        let env = MediaEnv::from_tree(&tree);
        let index = SelectorIndex::build(&table);
        let matches = index.matching_rules(&table, &tree, 1, &env);
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].1, Spec([0, 1, 0]));
        assert!(index.matching_rules(&table, &tree, 2, &env).is_empty());
    }

    #[test]
    fn matches_combinators_and_attributes() {
        // .card > .item + .item ~ .last
        let mut child = Vec::new();
        compound_from_simples(&mut child, &[{
            let mut s = Vec::new();
            simple_class(&mut s, "card", [0, 1, 0]);
            s
        }], [0, 1, 0]);
        let mut item1 = Vec::new();
        compound_from_simples(&mut item1, &[{
            let mut s = Vec::new();
            simple_class(&mut s, "item", [0, 1, 0]);
            s
        }], [0, 1, 0]);
        let mut item2 = Vec::new();
        compound_from_simples(&mut item2, &[{
            let mut s = Vec::new();
            simple_class(&mut s, "item", [0, 1, 0]);
            s
        }], [0, 1, 0]);
        let mut last = Vec::new();
        compound_from_simples(&mut last, &[{
            let mut s = Vec::new();
            simple_class(&mut s, "last", [0, 1, 0]);
            s
        }], [0, 1, 0]);
        let mut complex = Vec::new();
        complex_from_compounds(&mut complex, &[child, item1, item2, last], &[1, 2, 3], [0, 4, 0]);
        let mut attr_simple = Vec::new();
        simple_attr(&mut attr_simple, "data-kind", 1, Some("row"), false, [0, 1, 0]);
        let mut attr_compound = Vec::new();
        compound_from_simples(&mut attr_compound, &[attr_simple], [0, 1, 0]);
        let mut attr_complex = Vec::new();
        complex_from_compounds(&mut attr_complex, &[attr_compound], &[], [0, 1, 0]);
        let table = table_from_rules(&[
            rule_bytes(&[complex], [0, 4, 0], 0.0),
            rule_bytes(&[attr_complex], [0, 1, 0], 1.0),
        ]);
        let tree = tree_for();
        let env = MediaEnv::from_tree(&tree);
        let index = SelectorIndex::build(&table);
        // node 4 is .item.last, preceded by .item preceded by .item under .card
        let found = index.matching_rules(&table, &tree, 4, &env);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].0, 0);
        // node 1 matches [data-kind=row]
        let found_attr = index.matching_rules(&table, &tree, 1, &env);
        assert_eq!(found_attr.len(), 1);
        assert_eq!(found_attr[0].0, 1);
    }

    #[test]
    fn structural_pseudos_and_nth() {
        let tree = tree_for();
        let env = MediaEnv::from_tree(&tree);
        // :nth-child(2) rule
        let mut pseudo = Vec::new();
        pseudo_pseudo_nth(&mut pseudo, "nth-child", 0.0, 2.0);
        let mut compound = Vec::new();
        compound_from_simples(&mut compound, &[pseudo], [0, 1, 0]);
        let mut complex = Vec::new();
        complex_from_compounds(&mut complex, &[compound], &[], [0, 1, 0]);
        let table = table_from_rules(&[rule_bytes(&[complex], [0, 1, 0], 0.0)]);
        let index = SelectorIndex::build(&table);
        // node 1's children: nodes 2,3,4,5 => nth-child(2) is node 3
        let found = index.matching_rules(&table, &tree, 3, &env);
        assert_eq!(found.len(), 1);
        assert!(index.matching_rules(&table, &tree, 2, &env).is_empty());

        // :first-child on node 2
        let mut first = Vec::new();
        simple_pseudo(&mut first, "first-child", 0, [0, 1, 0]);
        let mut c2 = Vec::new();
        compound_from_simples(&mut c2, &[first], [0, 1, 0]);
        let mut cx2 = Vec::new();
        complex_from_compounds(&mut cx2, &[c2], &[], [0, 1, 0]);
        let table2 = table_from_rules(&[rule_bytes(&[cx2], [0, 1, 0], 0.0)]);
        let idx2 = SelectorIndex::build(&table2);
        assert_eq!(idx2.matching_rules(&table2, &tree, 2, &env).len(), 1);
        assert!(idx2.matching_rules(&table2, &tree, 3, &env).is_empty());
    }

    fn pseudo_pseudo_nth(w: &mut Vec<u8>, name: &str, a: f64, b: f64) {
        w.push(9);
        enc_spec(w, [0, 1, 0]);
        enc_str(w, name);
        w.push(3); // NTH variant
        w.extend_from_slice(&a.to_le_bytes());
        w.extend_from_slice(&b.to_le_bytes());
        enc_str(w, "2");
        w.push(0); // no of
    }

    #[test]
    fn has_relative_and_media() {
        // .row:has(> .badge)
        let mut has = Vec::new();
        has.push(9);
        enc_spec(&mut has, [0, 1, 0]);
        enc_str(&mut has, "has");
        has.push(2); // HAS variant
        has.extend_from_slice(&1u32.to_le_bytes()); // one relative
        has.push(1); // anchor '>'
        let mut badge_c = Vec::new();
        compound_from_simples(&mut badge_c, &[{
            let mut s = Vec::new();
            simple_class(&mut s, "badge", [0, 1, 0]);
            s
        }], [0, 1, 0]);
        complex_from_compounds(&mut has, &[badge_c], &[], [0, 1, 0]);
        let row_c = {
            let mut c = Vec::new();
            compound_from_simples(&mut c, &[{
                let mut s = Vec::new();
                simple_class(&mut s, "row", [0, 1, 0]);
                s
            }, has], [0, 2, 0]);
            c
        };
        let mut cx = Vec::new();
        complex_from_compounds(&mut cx, &[row_c], &[], [0, 2, 0]);
        let table = table_from_rules(&[rule_bytes(&[cx], [0, 2, 0], 0.0)]);
        let tree = tree_for();
        let env = MediaEnv::from_tree(&tree);
        let index = SelectorIndex::build(&table);
        assert_eq!(index.matching_rules(&table, &tree, 5, &env).len(), 1);
        // media bounds: viewport 1000 -> min-width 1200 fails
        let media_env = MediaEnv::from_tree(&tree);
        assert!(!media_matches(
            &table,
            &Media::Bounds {
                min_width: Some(1200.0),
                max_width: None,
                min_height: None,
                max_height: None
            },
            &media_env
        ));
        assert!(media_matches(
            &table,
            &Media::Bounds {
                min_width: None,
                max_width: Some(1200.0),
                min_height: None,
                max_height: None
            },
            &media_env
        ));
    }

    fn class_simple(class: &str, spec: [u32; 3]) -> Vec<u8> {
        let mut s = Vec::new();
        simple_class(&mut s, class, spec);
        s
    }

    fn pseudo_simple(name: &str, variant: u8, spec: [u32; 3]) -> Vec<u8> {
        let mut s = Vec::new();
        simple_pseudo(&mut s, name, variant, spec);
        s
    }

    fn single_compound_complex(simples: &[Vec<u8>], spec: [u32; 3]) -> Vec<u8> {
        let mut c = Vec::new();
        compound_from_simples(&mut c, simples, spec);
        let mut cx = Vec::new();
        complex_from_compounds(&mut cx, &[c], &[], spec);
        cx
    }

    #[test]
    fn has_and_complex_state_pseudos_use_per_node_bits() {
        // doc -> div.anchor (no bits) -> div.child (hover bit)
        let bytes = encode_tree_for_test(
            1000.0,
            800.0,
            16.0,
            &[
                (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "anchor", vec![], vec![]),
                (1, KIND_ELEMENT, 0, PSEUDO_BIT_HOVER, "DIV", "", "child", vec![], vec![]),
            ],
        );
        let tree = crate::tree::decode_tree(&bytes).unwrap();
        let env = MediaEnv::from_tree(&tree);
        // .anchor:has(.child:hover)
        let mut has = Vec::new();
        has.push(9);
        enc_spec(&mut has, [0, 1, 0]);
        enc_str(&mut has, "has");
        has.push(2); // HAS variant
        has.extend_from_slice(&1u32.to_le_bytes());
        has.push(0); // descendant anchor ' '
        complex_from_compounds(
            &mut has,
            &[{
                let mut c = Vec::new();
                compound_from_simples(
                    &mut c,
                    &[class_simple("child", [0, 1, 0]), pseudo_simple("hover", 0, [0, 1, 0])],
                    [0, 2, 0],
                );
                c
            }],
            &[],
            [0, 2, 0],
        );
        let mut anchor_c = Vec::new();
        compound_from_simples(
            &mut anchor_c,
            &[class_simple("anchor", [0, 1, 0]), has],
            [0, 3, 0],
        );
        let mut cx = Vec::new();
        complex_from_compounds(&mut cx, &[anchor_c], &[], [0, 3, 0]);
        let table = table_from_rules(&[rule_bytes(&[cx], [0, 3, 0], 0.0)]);
        let index = SelectorIndex::build(&table);
        let matched = index.matching_rules(&table, &tree, 1, &env);
        assert_eq!(matched.len(), 1, ".anchor:has(.child:hover) must use candidate bits");
        assert_eq!(matched[0].0, 0);

        // doc -> div.state-parent (hover) -> div.state-child (no bits)
        let bytes2 = encode_tree_for_test(
            1000.0,
            800.0,
            16.0,
            &[
                (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
                (0, KIND_ELEMENT, 0, PSEUDO_BIT_HOVER, "DIV", "", "state-parent", vec![], vec![]),
                (1, KIND_ELEMENT, 0, 0, "DIV", "", "state-child", vec![], vec![]),
            ],
        );
        let tree2 = crate::tree::decode_tree(&bytes2).unwrap();
        let env2 = MediaEnv::from_tree(&tree2);
        let mut parent_c = Vec::new();
        compound_from_simples(
            &mut parent_c,
            &[
                class_simple("state-parent", [0, 1, 0]),
                pseudo_simple("hover", 0, [0, 1, 0]),
            ],
            [0, 2, 0],
        );
        let mut child_c = Vec::new();
        compound_from_simples(&mut child_c, &[class_simple("state-child", [0, 1, 0])], [0, 1, 0]);
        let mut cx2 = Vec::new();
        complex_from_compounds(&mut cx2, &[parent_c, child_c], &[0], [0, 3, 0]);
        let table2 = table_from_rules(&[rule_bytes(&[cx2], [0, 3, 0], 0.0)]);
        let index2 = SelectorIndex::build(&table2);
        let matched2 = index2.matching_rules(&table2, &tree2, 2, &env2);
        assert_eq!(matched2.len(), 1, "complex ancestor :hover must use the ancestor node bits");
        // direct match_rule_selector / single compound sanity
        let single = single_compound_complex(&[class_simple("state-child", [0, 1, 0])], [0, 1, 0]);
        let table3 = table_from_rules(&[rule_bytes(&[single], [0, 1, 0], 0.0)]);
        assert!(match_rule_selector(&table3, &tree2, 0, 2).matched);
    }

    fn class_complex_pseudo(class: &str, pseudo: &str, spec: [u32; 3]) -> Vec<u8> {
        let mut comp = Vec::new();
        comp.push(3); // COMPOUND
        enc_spec(&mut comp, spec);
        comp.push(0); // compound pseudo-element null
        comp.extend_from_slice(&1u32.to_le_bytes()); // simples
        comp.push(7); // class
        enc_spec(&mut comp, [0, 1, 0]);
        enc_str(&mut comp, class);
        let mut w = Vec::new();
        w.push(2); // COMPLEX
        enc_spec(&mut w, spec);
        w.push(1);
        enc_str(&mut w, pseudo); // complex pseudo-element
        w.extend_from_slice(&1u32.to_le_bytes()); // parts
        w.extend_from_slice(&comp);
        w.extend_from_slice(&0u32.to_le_bytes()); // combinators
        w
    }

    #[test]
    fn pseudo_element_rules_match_origin_and_never_elements() {
        let tree = tree_for();
        let env = MediaEnv::from_tree(&tree);
        let before = class_complex_pseudo("card", "::before", [0, 1, 1]);
        let after = class_complex_pseudo("card", "::after", [0, 2, 0]);
        // Rule 0 mixes an element selector and a ::before selector; rule 1 is
        // a ::after rule; rule 2 uses a legacy/uppercase pseudo spelling;
        // rule 3 is element-only.
        let element = class_complex("card");
        let table = table_from_rules(&[
            rule_bytes(&[element.clone(), before], [0, 1, 1], 0.0),
            rule_bytes(&[after], [0, 2, 0], 1.0),
            rule_bytes(
                &[class_complex_pseudo("card", "::BEFORE", [0, 3, 0])],
                [0, 3, 0],
                2.0,
            ),
            rule_bytes(&[element], [0, 0, 0], 3.0),
        ]);
        let index = SelectorIndex::build(&table);
        // Element matching sees the element complexes only (rules 0 and 3).
        let element_matches = index.matching_rules(&table, &tree, 1, &env);
        assert_eq!(element_matches.len(), 2);
        assert_eq!(element_matches[0].0, 0);
        assert_eq!(element_matches[1].0, 3);
        assert!(
            element_matches.iter().all(|&(r, _)| r != 1 && r != 2),
            "pseudo-element complexes never match as element selectors"
        );
        // ::before matches rules 0 and 2 (normalized name), not rule 1.
        let before_matches = index.matching_pseudo_rules(&table, &tree, 1, "::before", &env);
        assert_eq!(before_matches.len(), 2);
        assert_eq!(before_matches[0].0, 0);
        assert_eq!(before_matches[0].1, Spec([0, 1, 1]));
        assert_eq!(before_matches[1].0, 2);
        assert_eq!(before_matches[1].1, Spec([0, 3, 0]));
        // ::after matches rule 1 only.
        let after_matches = index.matching_pseudo_rules(&table, &tree, 1, "::after", &env);
        assert_eq!(after_matches.len(), 1);
        assert_eq!(after_matches[0].0, 1);
        // No bucket for unrelated pseudo names.
        assert!(index.matching_pseudo_rules(&table, &tree, 1, "::first-line", &env).is_empty());
        // Non-element origins never match.
        assert!(index.matching_pseudo_rules(&table, &tree, 0, "::before", &env).is_empty());
        // Direct helper mirrors matchPseudoElementSelector.
        let direct = match_pseudo_rule_selector(&table, &tree, 2, 1, ":before");
        assert!(direct.matched);
        assert_eq!(direct.specificity, Spec([0, 3, 0]));
        assert!(!match_pseudo_rule_selector(&table, &tree, 1, 1, "::before").matched);
        // Rule 0's list contains a matching ::before complex (best spec).
        let mixed = match_pseudo_rule_selector(&table, &tree, 0, 1, "::before");
        assert!(mixed.matched);
        assert_eq!(mixed.specificity, Spec([0, 1, 1]));
        let mixed_after = match_pseudo_rule_selector(&table, &tree, 0, 1, "::after");
        assert!(!mixed_after.matched);
        // Element-only rule 3 never matches a pseudo-element selector.
        assert!(!match_pseudo_rule_selector(&table, &tree, 3, 1, "::before").matched);
        assert!(!match_pseudo_rule_selector(&table, &tree, 0, 1, "::").matched);
    }

    fn media_env_for(
        width: f64,
        height: f64,
        media: Option<TestMediaContext>,
    ) -> MediaEnv {
        let nodes = [(-1, KIND_ELEMENT, 0, 0, "DIV", "", "", vec![], vec![])];
        let bytes = encode_tree_with_context_for_test(
            width,
            height,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            None,
            media,
            &nodes,
            &[],
        );
        let tree = decode_tree(&bytes).unwrap();
        MediaEnv::from_tree(&tree)
    }

    #[test]
    fn media_env_from_tree_reads_media_context_and_applies_js_defaults() {
        // Flag clear: JS normalizeViewport defaults.
        let default_env = media_env_for(1000.0, 800.0, None);
        assert_eq!(default_env.width, 1000.0);
        assert_eq!(default_env.height, 800.0);
        assert_eq!(default_env.pointer, "fine");
        assert_eq!(default_env.hover, "hover");
        assert_eq!(default_env.any_pointer, "fine");
        assert_eq!(default_env.any_hover, "hover");
        assert_eq!(default_env.prefers_reduced_motion, "no-preference");
        assert_eq!(default_env.aspect_ratio, Some(1.25));

        // Explicit media context drives every field; unset any-* mirrors the
        // primary pointer/hover values.
        let explicit = TestMediaContext {
            pointer: MEDIA_POINTER_COARSE,
            hover: MEDIA_HOVER_NONE,
            any_pointer: MEDIA_POINTER_UNSET,
            any_hover: MEDIA_HOVER_UNSET,
            prefers_reduced_motion: MEDIA_REDUCED_MOTION_REDUCE,
            global_pseudo_state_bits: 0,
            aspect_ratio: 16.0 / 9.0,
        };
        let env = media_env_for(1000.0, 800.0, Some(explicit));
        assert_eq!(env.pointer, "coarse");
        assert_eq!(env.hover, "none");
        assert_eq!(env.any_pointer, "coarse", "unset any-pointer mirrors pointer");
        assert_eq!(env.any_hover, "none", "unset any-hover mirrors hover");
        assert_eq!(env.prefers_reduced_motion, "reduce");
        assert_eq!(env.aspect_ratio, Some(16.0 / 9.0));

        // Explicit any-pointer / any-hover win over mirroring.
        let any_override = TestMediaContext {
            pointer: MEDIA_POINTER_COARSE,
            hover: MEDIA_HOVER_NONE,
            any_pointer: MEDIA_POINTER_FINE,
            any_hover: MEDIA_HOVER_HOVER,
            ..TestMediaContext::default()
        };
        let env2 = media_env_for(1000.0, 800.0, Some(any_override));
        assert_eq!(env2.any_pointer, "fine");
        assert_eq!(env2.any_hover, "hover");
        assert_eq!(env2.prefers_reduced_motion, "no-preference");

        // Explicit ratio 0 = absent: derive from viewport; zero height fails
        // closed (None) unless an explicit ratio is supplied.
        let zero_ratio = TestMediaContext {
            aspect_ratio: 0.0,
            ..TestMediaContext::default()
        };
        assert_eq!(media_env_for(1000.0, 800.0, Some(zero_ratio)).aspect_ratio, Some(1.25));
        assert_eq!(media_env_for(1000.0, 0.0, None).aspect_ratio, None);
        let explicit_ratio = TestMediaContext {
            aspect_ratio: 2.5,
            ..TestMediaContext::default()
        };
        assert_eq!(media_env_for(1000.0, 0.0, Some(explicit_ratio)).aspect_ratio, Some(2.5));

        // pointer none: any-pointer mirrors none.
        let none_pointer = TestMediaContext {
            pointer: MEDIA_POINTER_NONE,
            hover: MEDIA_HOVER_NONE,
            prefers_reduced_motion: MEDIA_REDUCED_MOTION_NO_PREFERENCE,
            ..TestMediaContext::default()
        };
        let env_none = media_env_for(1000.0, 800.0, Some(none_pointer));
        assert_eq!(env_none.pointer, "none");
        assert_eq!(env_none.any_pointer, "none");
        assert_eq!(env_none.hover, "none");
        assert_eq!(env_none.any_hover, "none");
    }

    fn media_string_matches(
        media: &str,
        width: f64,
        height: f64,
        context: Option<TestMediaContext>,
    ) -> bool {
        let bytes = encode_tree_with_context_for_test(
            width,
            height,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            None,
            context,
            &[
                (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "m", vec![], vec![]),
            ],
            &[],
        );
        let tree = decode_tree(&bytes).unwrap();
        let env = MediaEnv::from_tree(&tree);
        let table = table_from_rules(&[rule_bytes_media(
            &[class_complex("m")],
            [0, 1, 0],
            0.0,
            Some(media),
        )]);
        let index = SelectorIndex::build(&table);
        !index.matching_rules(&table, &tree, 1, &env).is_empty()
    }

    #[test]
    fn media_string_matching_mirrors_js_matches_media() {
        // Default 1000x800 viewport (derived ratio 5/4), flag bit3 clear.
        let default_cases: &[(&str, bool)] = &[
            ("(min-width: 1000px)", true),
            ("(min-width: 1000)", true),
            ("(min-width: 1000 px)", false),
            ("(min-width: 1e3px)", false),
            ("(min-width: -1px)", false),
            ("(min-width: .5px)", true),
            ("(min-width: 1000.0px)", true),
            ("(width: 1000px)", true),
            ("(height: 800px)", true),
            ("(max-width: 1200px)", true),
            ("(min-width: 1200px)", false),
            ("(aspect-ratio: 5/4)", true),
            ("(aspect-ratio: 5 / 4)", true),
            ("(aspect-ratio: 1.25)", true),
            ("(aspect-ratio: 1.2500000001)", true),
            ("(aspect-ratio: 1.2501)", false),
            ("(min-aspect-ratio: 5/4)", true),
            ("(max-aspect-ratio: 5/4)", true),
            ("(min-aspect-ratio: 6/4)", false),
            ("(max-aspect-ratio: 1)", false),
            ("(aspect-ratio: 0/1)", false),
            ("(aspect-ratio: 5/0)", false),
            ("(aspect-ratio: 5/-4)", false),
            ("(aspect-ratio: 1e1)", false),
            ("(aspect-ratio)", false),
            ("(min-aspect-ratio: 16/0)", false),
            ("(pointer: fine)", true),
            ("(pointer: coarse)", false),
            ("(pointer)", true),
            ("(any-pointer: fine)", true),
            ("(any-pointer)", true),
            ("(hover: hover)", true),
            ("(hover: none)", false),
            ("(hover)", true),
            ("(any-hover: hover)", true),
            ("(prefers-reduced-motion: no-preference)", true),
            ("(prefers-reduced-motion: reduce)", false),
            ("(prefers-reduced-motion: bogus)", false),
            ("(prefers-reduced-motion)", false),
            ("(prefer-reduced-motion: reduce)", false),
            ("(min-width: 1000px) and (aspect-ratio: 5/4)", true),
            ("(min-width: 1000px) and (aspect-ratio: 16/9)", false),
            ("(aspect-ratio: 16/9), (max-width: 1200px)", true),
            ("(orientation: landscape)", false),
            ("(aspect-ratio: 5/4) extra", false),
        ];
        for (media, expect) in default_cases {
            assert_eq!(
                media_string_matches(media, 1000.0, 800.0, None),
                *expect,
                "default media {media}"
            );
        }

        // Explicit header media context: coarse pointer, no hover, fine
        // any-pointer, hover any-hover, reduced motion, explicit 16/9 ratio.
        let context = TestMediaContext {
            pointer: MEDIA_POINTER_COARSE,
            hover: MEDIA_HOVER_NONE,
            any_pointer: MEDIA_POINTER_FINE,
            any_hover: MEDIA_HOVER_HOVER,
            prefers_reduced_motion: MEDIA_REDUCED_MOTION_REDUCE,
            global_pseudo_state_bits: 0,
            aspect_ratio: 16.0 / 9.0,
        };
        let ctx_cases: &[(&str, bool)] = &[
            ("(pointer: coarse)", true),
            ("(pointer: fine)", false),
            ("(pointer)", true),
            ("(any-pointer: fine)", true),
            ("(any-pointer: coarse)", false),
            ("(hover)", false),
            ("(hover: none)", true),
            ("(hover: hover)", false),
            ("(any-hover: hover)", true),
            ("(any-hover: none)", false),
            ("(prefers-reduced-motion)", true),
            ("(prefers-reduced-motion: reduce)", true),
            ("(prefers-reduced-motion: no-preference)", false),
            ("(prefers-reduced-motion: bogus)", false),
            ("(prefer-reduced-motion: reduce)", false),
            ("(aspect-ratio: 16/9)", true),
            ("(aspect-ratio: 16 / 9)", true),
            ("(aspect-ratio: 1.7777777777777777)", true),
            ("(min-aspect-ratio: 16/9)", true),
            ("(max-aspect-ratio: 16/9)", true),
            ("(min-aspect-ratio: 17/9)", false),
            ("(aspect-ratio: 1.777777777)", true),
            ("(aspect-ratio: 1.777777)", false),
            ("(aspect-ratio: 5/4)", false),
        ];
        for (media, expect) in ctx_cases {
            assert_eq!(
                media_string_matches(media, 1000.0, 800.0, Some(context)),
                *expect,
                "media-context media {media}"
            );
        }

        // pointer: none (any-* mirror none): bare features fail closed.
        let none_ctx = TestMediaContext {
            pointer: MEDIA_POINTER_NONE,
            hover: MEDIA_HOVER_NONE,
            ..TestMediaContext::default()
        };
        assert!(media_string_matches("(pointer: none)", 1000.0, 800.0, Some(none_ctx)));
        assert!(!media_string_matches("(pointer)", 1000.0, 800.0, Some(none_ctx)));
        assert!(!media_string_matches("(any-pointer)", 1000.0, 800.0, Some(none_ctx)));
        assert!(media_string_matches("(any-pointer: none)", 1000.0, 800.0, Some(none_ctx)));
        assert!(media_string_matches("(hover: none)", 1000.0, 800.0, Some(none_ctx)));

        // Zero-height viewport: aspect features fail closed (null ratio).
        for (media, expect) in [
            ("(aspect-ratio: 5/4)", false),
            ("(min-aspect-ratio: 0/1)", false),
            ("(max-aspect-ratio: 5/4)", false),
        ] {
            assert_eq!(
                media_string_matches(media, 1000.0, 0.0, None),
                expect,
                "zero-height media {media}"
            );
        }

        // Explicit aspect ratio override wins over the derived viewport
        // ratio; explicit zero = absent (derives from width/height).
        let ratio_ctx = TestMediaContext {
            aspect_ratio: 5.0 / 4.0,
            ..TestMediaContext::default()
        };
        assert!(media_string_matches("(aspect-ratio: 5/4)", 1000.0, 800.0, Some(ratio_ctx)));
        assert!(!media_string_matches("(aspect-ratio: 16/9)", 1000.0, 800.0, Some(ratio_ctx)));
        let zero_ratio_ctx = TestMediaContext {
            aspect_ratio: 0.0,
            ..TestMediaContext::default()
        };
        assert!(media_string_matches("(aspect-ratio: 5/4)", 1000.0, 800.0, Some(zero_ratio_ctx)));
    }

    #[test]
    fn global_pseudo_state_bits_union_with_node_bits_and_unknown_pseudos_fail_closed() {
        let global_hover = TestMediaContext {
            global_pseudo_state_bits: PSEUDO_BIT_HOVER,
            ..TestMediaContext::default()
        };
        let nodes = [
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "ghost", vec![], vec![]),
            (0, KIND_ELEMENT, 0, PSEUDO_BIT_ACTIVE, "DIV", "", "active", vec![], vec![]),
        ];
        let with_global = decode_tree(&encode_tree_with_context_for_test(
            1000.0,
            800.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            None,
            Some(global_hover),
            &nodes,
            &[],
        ))
        .unwrap();
        let without_global = decode_tree(&encode_tree_for_test(1000.0, 800.0, 16.0, &nodes)).unwrap();
        let env_g = MediaEnv::from_tree(&with_global);
        let env_plain = MediaEnv::from_tree(&without_global);

        // Global hover drives `.ghost:hover` for a node with no own bits.
        let ghost_hover = single_compound_complex(
            &[
                class_simple("ghost", [0, 1, 0]),
                pseudo_simple("hover", 0, [0, 1, 0]),
            ],
            [0, 2, 0],
        );
        let table = table_from_rules(&[rule_bytes(&[ghost_hover], [0, 2, 0], 0.0)]);
        let index = SelectorIndex::build(&table);
        assert_eq!(index.matching_rules(&table, &with_global, 1, &env_g).len(), 1);
        assert_eq!(index.matching_rules(&table, &without_global, 1, &env_plain).len(), 0);

        // Union: node active bit (per-node) + global hover bit both apply.
        let active_hover = single_compound_complex(
            &[
                class_simple("active", [0, 1, 0]),
                pseudo_simple("hover", 0, [0, 1, 0]),
                pseudo_simple("active", 0, [0, 1, 0]),
            ],
            [0, 3, 0],
        );
        let table_union = table_from_rules(&[rule_bytes(&[active_hover], [0, 3, 0], 0.0)]);
        let index_union = SelectorIndex::build(&table_union);
        assert_eq!(index_union.matching_rules(&table_union, &with_global, 2, &env_g).len(), 1);
        assert_eq!(
            index_union.matching_rules(&table_union, &without_global, 2, &env_plain).len(),
            0,
            "node active bit alone must not satisfy :hover"
        );

        // :not(:hover) reads the same supplied state bits.
        let mut not_hover = Vec::new();
        not_hover.push(9);
        enc_spec(&mut not_hover, [0, 1, 0]);
        enc_str(&mut not_hover, "not");
        not_hover.push(1);
        not_hover.extend_from_slice(&1u32.to_le_bytes());
        complex_from_compounds(
            &mut not_hover,
            &[{
                let mut c = Vec::new();
                compound_from_simples(
                    &mut c,
                    &[pseudo_simple("hover", 0, [0, 1, 0])],
                    [0, 1, 0],
                );
                c
            }],
            &[],
            [0, 1, 0],
        );
        let ghost_not_hover = single_compound_complex(
            &[class_simple("ghost", [0, 1, 0]), not_hover],
            [0, 2, 0],
        );
        let table_not = table_from_rules(&[rule_bytes(&[ghost_not_hover], [0, 2, 0], 0.0)]);
        let index_not = SelectorIndex::build(&table_not);
        assert_eq!(index_not.matching_rules(&table_not, &with_global, 1, &env_g).len(), 0);
        assert_eq!(index_not.matching_rules(&table_not, &without_global, 1, &env_plain).len(), 1);

        // disabled/checked/enabled supplied globally follow JS semantics.
        let global_states = TestMediaContext {
            global_pseudo_state_bits: PSEUDO_BIT_DISABLED | PSEUDO_BIT_CHECKED,
            ..TestMediaContext::default()
        };
        let state_nodes = [
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "BUTTON", "", "btn", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "box", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "INPUT", "", "chk", vec![], vec![]),
        ];
        let state_tree = decode_tree(&encode_tree_with_context_for_test(
            1000.0,
            800.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            None,
            Some(global_states),
            &state_nodes,
            &[],
        ))
        .unwrap();
        let state_env = MediaEnv::from_tree(&state_tree);
        let has_match = |compound: Vec<u8>, node: u32| {
            let table = table_from_rules(&[rule_bytes(&[compound], [0, 1, 0], 0.0)]);
            let index = SelectorIndex::build(&table);
            !index.matching_rules(&table, &state_tree, node, &state_env).is_empty()
        };
        assert!(has_match(
            single_compound_complex(
                &[
                    class_simple("btn", [0, 1, 0]),
                    pseudo_simple("disabled", 0, [0, 1, 0]),
                ],
                [0, 2, 0],
            ),
            1
        ));
        assert!(!has_match(
            single_compound_complex(
                &[
                    class_simple("btn", [0, 1, 0]),
                    pseudo_simple("enabled", 0, [0, 1, 0]),
                ],
                [0, 2, 0],
            ),
            1
        ));
        // Non-disableable elements stay :disabled/:enabled false.
        assert!(!has_match(
            single_compound_complex(
                &[
                    class_simple("box", [0, 1, 0]),
                    pseudo_simple("disabled", 0, [0, 1, 0]),
                ],
                [0, 2, 0],
            ),
            2
        ));
        assert!(!has_match(
            single_compound_complex(
                &[
                    class_simple("box", [0, 1, 0]),
                    pseudo_simple("enabled", 0, [0, 1, 0]),
                ],
                [0, 2, 0],
            ),
            2
        ));
        assert!(has_match(
            single_compound_complex(
                &[
                    class_simple("chk", [0, 1, 0]),
                    pseudo_simple("checked", 0, [0, 1, 0]),
                ],
                [0, 2, 0],
            ),
            3
        ));

        // Unknown state pseudo names (including :visited) fail closed at APR1
        // decode: mainline JS parseSelectorList(':visited') also throws.
        let mut visited_simple = Vec::new();
        simple_pseudo(&mut visited_simple, "visited", 0, [0, 1, 0]);
        let mut visited_comp = Vec::new();
        compound_from_simples(&mut visited_comp, &[visited_simple], [0, 1, 0]);
        let mut visited_cx = Vec::new();
        complex_from_compounds(&mut visited_cx, &[visited_comp], &[], [0, 1, 0]);
        let rule = rule_bytes(&[visited_cx], [0, 1, 0], 0.0);
        let mut apr1 = Vec::new();
        apr1.extend_from_slice(&crate::apr1::APR1_MAGIC);
        apr1.extend_from_slice(&1u32.to_le_bytes());
        apr1.extend_from_slice(&0u32.to_le_bytes());
        apr1.extend_from_slice(&1u32.to_le_bytes());
        apr1.extend_from_slice(&rule);
        assert_eq!(decode_apr1(&apr1).unwrap_err().code(), crate::apr1::ERR_BAD_VALUE);
    }

    fn ref_get_attribute_old(tree: &Tree, node_index: u32, name: &str) -> Option<String> {
        let node = &tree.nodes[node_index as usize];
        if let Some(v) = node.attr(name) {
            return Some(v.to_string());
        }
        let lower = name.to_lowercase();
        if lower == "class" && !node.class_raw.is_empty() {
            return Some(node.class_raw.clone());
        }
        if lower == "id" && !node.id.is_empty() {
            return Some(node.id.clone());
        }
        None
    }

    fn ref_match_attribute_old(
        val: Option<&str>,
        op: u8,
        value: Option<&str>,
        case_insensitive: bool,
    ) -> bool {
        let val = match val {
            Some(v) => v.to_string(),
            None => return false,
        };
        if op == 0 {
            return true;
        }
        let target = match value {
            Some(v) => v.to_string(),
            None => return false,
        };
        let (a, b) = if case_insensitive {
            (ascii_lower(&val), ascii_lower(&target))
        } else {
            (val, target)
        };
        match op {
            1 => a == b,
            2 => {
                if b.is_empty() || b.chars().any(is_css_ws_char) {
                    return false;
                }
                a.split(is_css_ws_char).any(|part| part == b)
            }
            3 => a == b || (!b.is_empty() && a.starts_with(&format!("{b}-"))),
            4 => !b.is_empty() && a.starts_with(&b),
            5 => !b.is_empty() && a.ends_with(&b),
            6 => !b.is_empty() && a.contains(&b),
            _ => false,
        }
    }

    #[test]
    fn get_attribute_ref_matches_baseline_get_attribute() {
        let nodes = vec![
            (-1, KIND_DOCUMENT, 0, 0, "#document", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "div", "node-id-1", "foo bar", vec![
                ("data-Foo", "MixedCase Value"),
                ("DATA-EMPTY", ""),
            ], vec![]),
            (0, KIND_ELEMENT, 0, 0, "span", "", "", vec![
                ("CLASS", "from-attr-class"),
            ], vec![]),
        ];
        let bytes = encode_tree_for_test(1280.0, 800.0, 16.0, &nodes);
        let tree = decode_tree(&bytes).unwrap();
        let names = [
            "data-Foo", "DATA-FOO", "data-foo", "data-foo-missing", "CLASS", "class", "Class",
            "cLaSs", "Id", "ID", "id", "iD", "Klass", "KLASS", "cläss", "ＣＬＡＳＳ", "", "DATA-EMPTY",
        ];
        for node_index in 0..tree.nodes.len() as u32 {
            for name in names {
                assert_eq!(
                    get_attribute_ref(&tree, node_index, name),
                    ref_get_attribute_old(&tree, node_index, name).as_deref(),
                    "get_attribute_ref node={node_index} name={name}"
                );
                assert_eq!(
                    get_attribute(&tree, node_index, name),
                    ref_get_attribute_old(&tree, node_index, name),
                    "get_attribute public node={node_index} name={name}"
                );
            }
        }

        let mut kelvin_tree = tree.clone();
        kelvin_tree.nodes[1].class_raw.clear();
        kelvin_tree.nodes[1].attrs.push(("KLASS".to_string(), "kelvin".to_string()));
        for name in ["Klass", "KLASS", "class", "CLASS"] {
            assert_eq!(
                get_attribute_ref(&kelvin_tree, 1, name),
                ref_get_attribute_old(&kelvin_tree, 1, name).as_deref()
            );
        }
    }

    #[test]
    fn match_attribute_zero_alloc_matches_baseline_20000_cases() {
        let pool: Vec<&str> = vec![
            "",
            "a",
            "A",
            "-",
            "--",
            "a-b",
            "a-b-c",
            "A-B-C",
            "a-",
            "-a",
            "é",
            "É",
            "ß",
            "K",
            "ſ",
            "中文",
            "😀",
            "😀abc",
            "abc😀",
            "a\u{00e9}b",
            "\u{00e9}abc",
            "abc\u{00e9}",
            "İ",
            "ı",
            "𠀀",
            "a𠀀b",
            " lead",
            "trail ",
            " lead trail ",
            "a b c",
            "A B C",
            "foo\tbar\nbaz\x0cqux\rquux",
            "  double  space  ",
            "Foo Bar-Baz",
            "FOO BAR-BAZ",
            "foo bar-baz",
            "MixedCase",
            "mixedcase",
            "MIXEDCASE",
            "primary-nav",
            "PRIMARY-NAV",
            "primary",
            "Primary-",
            "en-US",
            "EN-us",
            "en",
            "enus",
            "é", // combining accent sequence
            "e\u{301}-x",
            "中文-测试",
            "中文",
            "😀-😀",
            "😀😀",
            "ſ-foo",
            "K-foo",
            "K",
            "k",
            "K",
            "ß-straße",
            "STRASSE",
            "straße",
        ];

        let names = ["data-test", "CLASS", "Id", "data-Foo", "Klass", "missing-attr"];
        let mut seed: u64 = 0x9e3779b97f4a7c15;

        // Build a 1-element tree we can mutate in place for each of the 20,000 tuples.
        let init_nodes = vec![(-1, KIND_DOCUMENT, 0, 0, "#document", "", "", vec![], vec![])];
        let bytes = encode_tree_for_test(1280.0, 800.0, 16.0, &init_nodes);
        let mut tree = decode_tree(&bytes).unwrap();
        assert_eq!(tree.nodes.len(), 1);
        tree.nodes[0].kind = KIND_ELEMENT;
        tree.nodes[0].tag = "div".to_string();

        let mut next_rand = || -> u64 {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };

        // Directed non-ASCII mid-char byte boundary checks plus random fuzzing.
        let mut cases: Vec<(Option<&str>, u8, Option<&str>, bool)> = Vec::new();
        let boundary_vals = ["😀ABC", "中文abc", "éabc", "abc😀", "abc中文", "é-foo", "😀-foo", "ſuffix", "Kelvin"];
        let boundary_prefixes = ["é", "中", "😀", "ab", "AB", "😀A", "文a", "-foo"];
        for &v in &boundary_vals {
            for &b in &boundary_prefixes {
                for op in [1u8, 2, 3, 4, 5, 6] {
                    for ci in [false, true] {
                        cases.push((Some(v), op, Some(b), ci));
                    }
                }
            }
        }

        while cases.len() < 20_000 {
            let r = next_rand();
            let val = if r & 7 == 0 {
                None
            } else {
                Some(pool[((r >> 3) as usize) % pool.len()])
            };
            let op = ((r >> 12) % 9) as u8; // 0..=8
            let value = if r & (1 << 20) != 0 && (r & 3) == 0 {
                None
            } else {
                Some(pool[((r >> 24) as usize) % pool.len()])
            };
            let ci = (r & (1 << 33)) != 0;
            cases.push((val, op, value, ci));
        }
        assert_eq!(cases.len(), 20_000);

        for (i, &(val, op, value, ci)) in cases.iter().enumerate() {
            let name = names[i % names.len()];
            let node = &mut tree.nodes[0];
            node.attrs.clear();
            node.class_raw.clear();
            node.id.clear();
            match (name, val) {
                ("CLASS", Some(v)) => {
                    // Half the time present via attrs (matched by node.attr), half via class_raw fallback.
                    if i % 2 == 0 {
                        node.attrs.push(("class".to_string(), v.to_string()));
                    } else {
                        node.class_raw = v.to_string();
                    }
                }
                ("Id", Some(v)) => {
                    if i % 2 == 0 {
                        node.attrs.push(("id".to_string(), v.to_string()));
                    } else {
                        node.id = v.to_string();
                    }
                }
                ("CLASS", None) | ("Id", None) => {}
                (_, Some(v)) => {
                    node.attrs.push((name.to_string(), v.to_string()));
                    // Also populate class_raw/id on a subset to verify attr lookup precedence.
                    if i % 5 == 0 {
                        node.class_raw = "other-class".to_string();
                        node.id = "other-id".to_string();
                    }
                }
                (_, None) => {}
            }

            let expected = ref_match_attribute_old(
                ref_get_attribute_old(&tree, 0, name).as_deref(),
                op,
                value,
                ci,
            );
            let actual = match_attribute(&tree, 0, name, op, value, ci);
            assert_eq!(
                actual, expected,
                "case {i}: name={name:?} val={val:?} op={op} value={value:?} ci={ci}"
            );
            let ref_val = get_attribute_ref(&tree, 0, name);
            assert_eq!(
                ref_val,
                ref_get_attribute_old(&tree, 0, name).as_deref(),
                "get_attribute_ref mismatch at case {i}"
            );
        }
    }

    fn mk_class(name: &str, spec: [u32; 3]) -> Vec<u8> {
        let mut s = Vec::new();
        simple_class(&mut s, name, spec);
        s
    }

    fn mk_attr(name: &str, value: &str, spec: [u32; 3]) -> Vec<u8> {
        let mut s = Vec::new();
        simple_attr(&mut s, name, 1, Some(value), false, spec);
        s
    }

    fn mk_type(name: &str, spec: [u32; 3]) -> Vec<u8> {
        let mut s = Vec::new();
        s.push(4);
        enc_spec(&mut s, spec);
        enc_str(&mut s, name);
        s
    }

    fn mk_id(name: &str, spec: [u32; 3]) -> Vec<u8> {
        let mut s = Vec::new();
        s.push(6);
        enc_spec(&mut s, spec);
        enc_str(&mut s, name);
        s
    }

    fn mk_univ(spec: [u32; 3]) -> Vec<u8> {
        let mut s = Vec::new();
        s.push(5);
        enc_spec(&mut s, spec);
        s
    }

    fn mk_compound(simples: &[Vec<u8>], pseudo: Option<&str>, spec: [u32; 3]) -> Vec<u8> {
        let mut w = Vec::new();
        w.push(3);
        enc_spec(&mut w, spec);
        match pseudo {
            Some(p) => {
                w.push(1);
                enc_str(&mut w, p);
            }
            None => w.push(0),
        }
        w.extend_from_slice(&(simples.len() as u32).to_le_bytes());
        for s in simples {
            w.extend_from_slice(s);
        }
        w
    }

    fn mk_complex(
        compounds: &[Vec<u8>],
        combinators: &[u8],
        pseudo: Option<&str>,
        spec: [u32; 3],
    ) -> Vec<u8> {
        let mut w = Vec::new();
        w.push(2);
        enc_spec(&mut w, spec);
        match pseudo {
            Some(p) => {
                w.push(1);
                enc_str(&mut w, p);
            }
            None => w.push(0),
        }
        w.extend_from_slice(&(compounds.len() as u32).to_le_bytes());
        for c in compounds {
            w.extend_from_slice(c);
        }
        w.extend_from_slice(&(combinators.len() as u32).to_le_bytes());
        for c in combinators {
            w.push(*c);
        }
        w
    }

    fn baseline_candidates(bucket: &BucketIndex, tree: &Tree, node_index: u32) -> Vec<u32> {
        let node = &tree.nodes[node_index as usize];
        let mut out: Vec<u32> = Vec::new();
        if let Some(id) = node_id(tree, node_index) {
            if let Some(list) = bucket.id_buckets.get(&id) {
                out.extend_from_slice(list);
            }
        }
        for class in &node.classes {
            if let Some(list) = bucket.class_buckets.get(class) {
                out.extend_from_slice(list);
            }
        }
        let tag = node.tag.to_uppercase();
        if let Some(list) = bucket.type_buckets.get(&tag) {
            out.extend_from_slice(list);
        }
        out.extend_from_slice(&bucket.universal);
        out.sort_unstable();
        out.dedup();
        out
    }

    fn baseline_matching(
        bucket: &BucketIndex,
        table: &RuleTable,
        tree: &Tree,
        node_index: u32,
        env: &MediaEnv,
    ) -> Vec<(u32, Spec)> {
        let candidates = baseline_candidates(bucket, tree, node_index);
        let mut out: Vec<(u32, Spec)> = Vec::with_capacity(8);
        let mut current_rule: Option<u32> = None;
        let mut best: Option<Spec> = None;
        for entry_id in candidates {
            let entry = &bucket.entries[entry_id as usize];
            if current_rule != Some(entry.rule_index) {
                if let (Some(rule_index), Some(spec)) = (current_rule, best) {
                    out.push((rule_index, spec));
                }
                current_rule = Some(entry.rule_index);
                best = None;
            }
            let rule = &table.rules[entry.rule_index as usize];
            if !media_matches(table, &rule.media, env) {
                continue;
            }
            if !match_complex(table, tree, entry.complex, node_index) {
                continue;
            }
            let spec = entry.spec;
            best = Some(match best {
                Some(prev) => {
                    if compare_spec(spec, prev) == std::cmp::Ordering::Greater {
                        spec
                    } else {
                        prev
                    }
                }
                None => spec,
            });
        }
        if let (Some(rule_index), Some(spec)) = (current_rule, best) {
            out.push((rule_index, spec));
        }
        out
    }

    #[test]
    fn candidate_scratch_and_zero_alloc_lookups_match_baseline() {
        let tags = ["div", "DIV", "DiV", "span", "SPAN", "svg", "SVG", "html", "HTML", "section", "É", "é", "ß"];
        let ids = ["item-0", "item-1", "item-7", "main", "row-3", "卡片", ""];
        let classes = ["a", "b", "card", "item", "first", "last", "café", "中文", "x"];

        let mut rules = Vec::new();
        for i in 0..500u32 {
            let t = tags[(i as usize * 5) % tags.len()];
            let id = ids[(i as usize * 3) % ids.len()];
            let c1 = classes[(i as usize * 7) % classes.len()];
            let c2 = classes[(i as usize * 11 + 3) % classes.len()];
            let spec = [i % 3, (i % 5) + 1, (i % 7)];
            let leaf = match i % 10 {
                0 if !id.is_empty() => mk_compound(
                    &[mk_id(id, [1, 0, 0]), mk_class(c1, [0, 1, 0])],
                    None,
                    [1, 1, 0],
                ),
                1 => mk_compound(
                    &[
                        mk_type(t, [0, 0, 1]),
                        mk_class(c1, [0, 1, 0]),
                        mk_class(c2, [0, 1, 0]),
                    ],
                    None,
                    [0, 2, 1],
                ),
                2 => mk_compound(&[mk_type(t, [0, 0, 1])], None, [0, 0, 1]),
                3 => mk_compound(&[mk_univ([0, 0, 0])], None, [0, 0, 0]),
                4 => mk_compound(
                    &[
                        mk_class(c1, [0, 1, 0]),
                        mk_class(c2, [0, 1, 0]),
                        mk_attr("data-kind", "row", [0, 1, 0]),
                    ],
                    None,
                    [0, 3, 0],
                ),
                5 => {
                    let pseudo = if i % 2 == 0 { "::before" } else { "::after" };
                    let cx = mk_complex(
                        &[mk_compound(
                            &[mk_type(t, [0, 0, 1]), mk_class(c1, [0, 1, 0])],
                            Some(pseudo),
                            spec,
                        )],
                        &[],
                        Some(pseudo),
                        spec,
                    );
                    rules.push(rule_bytes(&[cx], spec, i as f64));
                    continue;
                }
                6 => {
                    let pseudo = if i % 3 == 0 { "::before" } else { "::after" };
                    let cx = mk_complex(
                        &[mk_compound(
                            &[mk_univ([0, 0, 0])],
                            Some(pseudo),
                            spec,
                        )],
                        &[],
                        Some(pseudo),
                        spec,
                    );
                    rules.push(rule_bytes(&[cx], spec, i as f64));
                    continue;
                }
                _ => mk_compound(&[mk_class(c1, [0, 1, 0]), mk_class(c2, [0, 1, 0])], None, [0, 2, 0]),
            };
            let anc = mk_compound(
                &[mk_type(tags[(i as usize * 3 + 1) % tags.len()], [0, 0, 1]), mk_class("wrap", [0, 1, 0])],
                None,
                [0, 1, 1],
            );
            let comb = match i % 4 {
                0 => 0u8,
                1 => 1u8,
                2 => 2u8,
                _ => 3u8,
            };
            let cx = if i % 3 == 0 {
                mk_complex(&[anc, leaf], &[comb], None, spec)
            } else if i % 7 == 0 {
                let cx2 = mk_complex(
                    &[anc, mk_compound(&[mk_class(c2, [0, 1, 0])], None, [0, 1, 0])],
                    &[1],
                    None,
                    [0, 2, 1],
                );
                rules.push(rule_bytes(&[cx2], spec, i as f64 + 0.5));
                mk_complex(&[leaf], &[], None, spec)
            } else {
                mk_complex(&[leaf], &[], None, spec)
            };
            rules.push(rule_bytes(&[cx], spec, i as f64));
        }
        let table = table_from_rules(&rules);
        let index = SelectorIndex::build(&table);
        assert_eq!(index.elements.type_keys.len(), index.elements.type_buckets.len());

        let mut owned_nodes: Vec<(i32, u8, u32, u32, String, String, String, Vec<(String, String)>, Vec<(String, String, bool)>)> =
            vec![(-1, KIND_DOCUMENT, 0, 0, "#document".into(), String::new(), String::new(), vec![], vec![])];
        let mut seed: u64 = 0x1234_5678_9abc_def0;
        let mut rand = || -> u64 {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        for i in 0..2000u32 {
            let parent = if i < 8 {
                0i32
            } else {
                let r = rand() as usize % (i as usize);
                (r.max(1)) as i32
            };
            let tag = tags[(rand() as usize) % tags.len()].to_string();
            let id = ids[(rand() as usize) % ids.len()].to_string();
            let mut cls_list: Vec<String> = Vec::new();
            for _ in 0..(rand() % 4) {
                cls_list.push(classes[(rand() as usize) % classes.len()].to_string());
            }
            if i % 5 == 0 {
                cls_list.push(cls_list.first().cloned().unwrap_or_else(|| "a".into()));
            }
            let cls = cls_list.join(" ");
            let mut attrs: Vec<(String, String)> = vec![("data-kind".into(), if i % 3 == 0 { "row".into() } else { "col".into() })];
            if i % 4 == 0 {
                attrs.push(("id".into(), ids[(i as usize * 3) % ids.len()].to_string()));
            } else if i % 7 == 0 {
                attrs.push(("ID".into(), format!("attr-id-{}", i % 5)));
            }
            owned_nodes.push((
                parent,
                KIND_ELEMENT,
                (rand() % 4) as u32,
                (rand() % 2) as u32,
                tag,
                id,
                cls,
                attrs,
                vec![],
            ));
        }
        let borrowed: Vec<_> = owned_nodes
            .iter()
            .map(|(p, k, f, pb, t, id, c, a, inl)| {
                (
                    *p,
                    *k,
                    *f,
                    *pb,
                    t.as_str(),
                    id.as_str(),
                    c.as_str(),
                    a.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect::<Vec<_>>(),
                    inl.iter().map(|(k, v, b)| (k.as_str(), v.as_str(), *b)).collect::<Vec<_>>(),
                )
            })
            .collect();
        let bytes = encode_tree_for_test(1280.0, 800.0, 16.0, &borrowed);
        let tree = decode_tree(&bytes).unwrap();
        let env = MediaEnv::from_tree(&tree);
        assert_eq!(tree.nodes.len(), 2001);

        let mut cand_scratch: Vec<u32> = Vec::with_capacity(64);
        let mut results_scratch: Vec<(Vec<(u32, Spec)>, Vec<(u32, Spec)>)> = Vec::new();
        let mut snapshots: Vec<(usize, Vec<(u32, Spec)>)> = Vec::new();
        for ni in 0..tree.nodes.len() {
            let ni32 = ni as u32;
            let mut into_out = Vec::new();
            index.elements.candidates_into(&tree, ni32, &mut into_out);
            assert_eq!(into_out, baseline_candidates(&index.elements, &tree, ni32), "candidates_into node {ni}");

            let expected_elem = baseline_matching(&index.elements, &table, &tree, ni32, &env);
            let got_public = index.matching_rules(&table, &tree, ni32, &env);
            assert_eq!(got_public, expected_elem, "public matching_rules node {ni}");
            let got_scratch = index.matching_rules_with_scratch(&table, &tree, ni32, &env, &mut cand_scratch);
            assert_eq!(got_scratch, expected_elem, "scratch matching_rules node {ni}");

            for pseudo in ["::before", "::after"] {
                let expected_p = match index.pseudos.get(pseudo) {
                    Some(b) => baseline_matching(b, &table, &tree, ni32, &env),
                    None => Vec::new(),
                };
                let got_pub_p = index.matching_pseudo_rules(&table, &tree, ni32, pseudo, &env);
                assert_eq!(got_pub_p, expected_p, "public {pseudo} node {ni}");
                let got_scr_p = index.matching_pseudo_rules_with_scratch(&table, &tree, ni32, pseudo, &env, &mut cand_scratch);
                assert_eq!(got_scr_p, expected_p, "scratch {pseudo} node {ni}");
                results_scratch.push((got_scr_p, expected_p));
            }

            if ni < 32 {
                snapshots.push((ni, got_scratch.clone()));
            }
            if ni % 100 == 0 {
                assert!(cand_scratch.capacity() >= 64);
                results_scratch.push((got_scratch, expected_elem));
            }
        }
        for (ni, snap) in &snapshots {
            let ni32 = *ni as u32;
            let expected = baseline_matching(&index.elements, &table, &tree, ni32, &env);
            assert_eq!(snap, &expected, "earlier returned Vec must stay independent after scratch reuse");
        }
        for (got, expected) in &results_scratch {
            assert_eq!(got, expected, "retained returned Vec must not be mutated by later scratch reuse");
        }
        for ni in 0..tree.nodes.len() {
            let expected_id = {
                let node = &tree.nodes[ni];
                if !node.id.is_empty() {
                    Some(node.id.clone())
                } else {
                    node.attr("id").map(|s| s.to_string())
                }
            };
            assert_eq!(node_id(&tree, ni as u32), expected_id);
        }
        let mut unfinalized = BucketIndex::default();
        unfinalized.type_buckets.insert("DIV".to_string(), vec![0]);
        let mut uf_out = Vec::new();
        unfinalized.candidates_into(&tree, 1, &mut uf_out);
        assert_eq!(uf_out, baseline_candidates(&unfinalized, &tree, 1));
        let _ = index.elements.candidates(&tree, 1);
        let _ = index.elements.matching(&table, &tree, 1, &env);
    }

    fn reference_match_complex_from(
        table: &RuleTable,
        tree: &Tree,
        complex_id: ComplexId,
        index: i32,
        node_index: u32,
        calls: &mut usize,
    ) -> bool {
        *calls += 1;
        let complex = table.complex(complex_id);
        if index < 0 || index as usize >= complex.parts.len() {
            return false;
        }
        let idx = index as usize;
        if !match_compound(table, tree, complex.parts[idx], node_index) {
            return false;
        }
        if idx == 0 {
            return true;
        }
        match complex.combinators[idx - 1] {
            1 => match parent_element(tree, node_index) {
                Some(p) => reference_match_complex_from(table, tree, complex_id, index - 1, p, calls),
                None => false,
            },
            0 => {
                let mut p = parent_element(tree, node_index);
                let mut guard = 0;
                while let Some(anc) = p {
                    if reference_match_complex_from(table, tree, complex_id, index - 1, anc, calls) {
                        return true;
                    }
                    p = parent_element(tree, anc);
                    guard += 1;
                    if guard > 1_000_000 {
                        break;
                    }
                }
                false
            }
            2 => match prev_element_sibling(tree, node_index) {
                Some(prev) => reference_match_complex_from(table, tree, complex_id, index - 1, prev, calls),
                None => false,
            },
            3 => {
                let mut prev = prev_element_sibling(tree, node_index);
                let mut guard = 0;
                while let Some(p) = prev {
                    if reference_match_complex_from(table, tree, complex_id, index - 1, p, calls) {
                        return true;
                    }
                    prev = prev_element_sibling(tree, p);
                    guard += 1;
                    if guard > 1_000_000 {
                        break;
                    }
                }
                false
            }
            _ => false,
        }
    }

    fn reference_match_complex(
        table: &RuleTable,
        tree: &Tree,
        complex_id: ComplexId,
        node_index: u32,
        calls: &mut usize,
    ) -> bool {
        let complex = table.complex(complex_id);
        if complex.parts.is_empty() {
            return false;
        }
        reference_match_complex_from(
            table,
            tree,
            complex_id,
            complex.parts.len() as i32 - 1,
            node_index,
            calls,
        )
    }

    fn class_compound(class: &str) -> Vec<u8> {
        let s = {
            let mut s = Vec::new();
            simple_class(&mut s, class, [0, 1, 0]);
            s
        };
        let mut c = Vec::new();
        compound_from_simples(&mut c, &[s], [0, 1, 0]);
        c
    }

    fn complex_with_pseudo(compounds: &[Vec<u8>], combinators: &[u8], spec: [u32; 3], pseudo: &str) -> Vec<u8> {
        let mut w = Vec::new();
        w.push(2);
        enc_spec(&mut w, spec);
        if pseudo.is_empty() {
            w.push(0);
        } else {
            w.push(1);
            enc_str(&mut w, pseudo);
        }
        w.extend_from_slice(&(compounds.len() as u32).to_le_bytes());
        for c in compounds {
            w.extend_from_slice(c);
        }
        w.extend_from_slice(&(combinators.len() as u32).to_le_bytes());
        for &c in combinators {
            w.push(c);
        }
        w
    }

    #[test]
    fn complex_memo_matches_reference_and_eliminates_exponential_recompute() {
        const CLASSES: [&str; 6] = ["a", "b", "c", "d", "e", "f"];
        let mut owned: Vec<(i32, u8, u32, u32, String, String, String)> =
            vec![(-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT".into(), String::new(), String::new())];
        owned.push((0, KIND_ELEMENT, 0, 0, "DIV".into(), "root".into(), "a".into()));
        let mut current_parent: i32 = 1;
        let mut leaf_candidates: Vec<u32> = Vec::new();
        for depth in 1..=30i32 {
            let chosen = ((depth as usize) * 3 + 1) % 8;
            let mut chosen_index = 0i32;
            for sib in 0..8usize {
                let c1 = CLASSES[(depth as usize + sib) % CLASSES.len()];
                let c2 = CLASSES[(depth as usize * 2 + sib * 2 + 1) % CLASSES.len()];
                let class = if sib == chosen {
                    let leaf = if depth % 5 == 0 { " leaf" } else { "" };
                    format!("x a b main-branch {}{}{}", c1, leaf, if depth % 3 == 0 { " c d" } else { "" })
                } else {
                    format!("{} {}", c1, c2)
                };
                let idx = owned.len() as i32;
                owned.push((
                    current_parent,
                    KIND_ELEMENT,
                    0,
                    0,
                    if (depth + sib as i32) % 2 == 0 { "DIV".into() } else { "SPAN".into() },
                    String::new(),
                    class,
                ));
                if sib == chosen {
                    chosen_index = idx;
                } else if depth >= 26 {
                    leaf_candidates.push(idx as u32);
                }
            }
            current_parent = chosen_index;
        }
        for &leaf in &leaf_candidates {
            owned.push((leaf as i32, KIND_ELEMENT, 0, 0, "I".into(), String::new(), "a d".into()));
        }
        let borrowed: Vec<_> = owned
            .iter()
            .map(|(p, k, f, pb, t, id, c)| {
                (*p, *k, *f, *pb, t.as_str(), id.as_str(), c.as_str(), vec![], vec![])
            })
            .collect();
        let mut pseudos: Vec<(i32, &str)> = Vec::new();
        for (i, origin) in (10..240).step_by(13).take(12).enumerate() {
            pseudos.push((origin, if i % 2 == 0 { "::before" } else { "::after" }));
        }
        let tree_bytes = encode_tree_with_context_for_test(
            1280.0,
            800.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            None,
            None,
            &borrowed,
            &pseudos,
        );
        let tree = decode_tree(&tree_bytes).unwrap();

        let mk_chain = |names: &[&str], combs: &[u8]| -> Vec<u8> {
            let compounds: Vec<Vec<u8>> = names.iter().map(|n| class_compound(n)).collect();
            complex_with_pseudo(&compounds, combs, [0, names.len() as u32, 0], "")
        };

        let abcd = mk_chain(&["a", "b", "c", "d"], &[0, 0, 0]);
        let abab = mk_chain(&["a", "b", "a", "b"], &[0, 0, 0]);
        let sibling_deep = mk_chain(&["a", "b", "c", "d", "e"], &[3, 3, 0, 3]);
        let mixed = mk_chain(&["a", "b", "c", "d", "a"], &[0, 1, 3, 0]);
        let chain_only = mk_chain(&["a", "b", "c", "d"], &[1, 2, 1]);
        let adjacent_only = mk_chain(&["a", "b", "c"], &[2, 2]);
        let single = mk_chain(&["b"], &[]);

        let mut nested_simple = Vec::new();
        simple_pseudo(&mut nested_simple, "not", 1, [0, 2, 0]);
        nested_simple.extend_from_slice(&1u32.to_le_bytes());
        nested_simple.extend_from_slice(&abab);
        let mut nested_comp = Vec::new();
        compound_from_simples(&mut nested_comp, &[nested_simple], [0, 2, 0]);
        let nested_cx = complex_with_pseudo(&[nested_comp], &[], [0, 2, 0], "");

        let pseudo_before_c = complex_with_pseudo(
            &[class_compound("b"), class_compound("a")],
            &[0],
            [0, 2, 1],
            "::before",
        );
        let pseudo_after_c = complex_with_pseudo(
            &[class_compound("d"), class_compound("c")],
            &[0],
            [0, 2, 1],
            "::after",
        );

        let cx_list = vec![
            abcd,
            abab,
            sibling_deep,
            mixed,
            chain_only,
            adjacent_only,
            single,
            nested_cx,
        ];
        let mut rules: Vec<Vec<u8>> = cx_list
            .iter()
            .enumerate()
            .map(|(i, cx)| rule_bytes(&[cx.clone()], [0, (i + 1) as u32, 0], i as f64))
            .collect();
        rules.push(rule_bytes(&[pseudo_before_c, pseudo_after_c], [0, 2, 1], 100.0));
        rules.push(rule_bytes_media(
            &[mk_chain(&["a", "b", "c"], &[0, 0])],
            [0, 3, 0],
            101.0,
            Some("(min-width: 5000px)"),
        ));
        let table = table_from_rules(&rules);
        let node_count = tree.nodes.len() as u32;
        assert!(node_count > 240);

        let mut total_naive_calls = 0usize;
        let mut total_memo_computed = 0usize;
        let leaf_nodes: Vec<u32> = (0..node_count)
            .filter(|n| tree.nodes[*n as usize].is_element() && has_class_token(&tree, *n, "leaf"))
            .collect();
        assert!(leaf_nodes.len() >= 6, "expected main-branch leaf nodes");
        let deep_cx: Vec<Vec<u8>> = vec![
            mk_chain(&["missingzz", "x", "x", "x", "x", "x", "leaf"], &[0, 0, 0, 0, 0, 0]),
            mk_chain(&["missingzz", "x", "x", "x", "x", "leaf"], &[0, 0, 0, 0, 0]),
        ];
        let deep_rules: Vec<Vec<u8>> = deep_cx
            .iter()
            .enumerate()
            .map(|(i, cx)| rule_bytes(&[cx.clone()], [0, (i + 1) as u32, 0], i as f64))
            .collect();
        let deep_table = table_from_rules(&deep_rules);
        let deep_index = SelectorIndex::build(&deep_table);
        for &node in leaf_nodes.iter().rev().take(2) {
            for cid in 0..deep_table.complexes.len() as ComplexId {
                let mut naive_calls = 0usize;
                let expected = reference_match_complex(&deep_table, &tree, cid, node, &mut naive_calls);
                assert!(!expected);
                total_naive_calls += naive_calls;
                assert_eq!(match_complex(&deep_table, &tree, cid, node), expected);
                let mut fresh_memo: HashMap<(u32, i32, u32), bool> = HashMap::new();
                assert_eq!(match_complex_memo_inner(&deep_table, &tree, cid, node, &mut fresh_memo), expected);
                total_memo_computed += fresh_memo.len();
            }
        }
        assert!(total_naive_calls > 50_000, "deep backtracking must be exponential, got {total_naive_calls}");
        assert!(
            total_memo_computed * 50 < total_naive_calls,
            "memo must cut recursive evaluations by orders of magnitude: computed={total_memo_computed} naive={total_naive_calls}"
        );
        let deep_env = MediaEnv::from_tree(&tree);
        let mut deep_cand = Vec::with_capacity(64);
        let mut deep_shared_memo: HashMap<(u32, i32, u32), bool> = HashMap::new();
        for &node in &leaf_nodes {
            assert_eq!(
                deep_index.matching_rules(&deep_table, &tree, node, &deep_env),
                deep_index.matching_rules_with_memo(&deep_table, &tree, node, &deep_env, &mut deep_cand, &mut deep_shared_memo),
            );
        }

        let mut shared_memo: HashMap<(u32, i32, u32), bool> = HashMap::new();
        for cid in 0..table.complexes.len() as ComplexId {
            let complex = table.complex(cid);
            let last_index = complex.parts.len() as i32 - 1;
            for node in 0..node_count {
                let got_shared = match_complex_memo_inner(&table, &tree, cid, node, &mut shared_memo);
                let got_public = match_complex(&table, &tree, cid, node);
                assert_eq!(got_shared, got_public, "shared memo parity cid={cid} node={node}");
                if node % 5 == 0 {
                    for index in 0..=last_index {
                        let memo_res =
                            match_complex_from_memo(&table, &tree, cid, index, node, &mut shared_memo);
                        let direct = match_complex_from(&table, &tree, cid, index, node);
                        assert_eq!(memo_res, direct, "subproblem parity cid={cid} index={index} node={node}");
                    }
                }
            }
        }
        assert!(
            shared_memo.len() <= table.complexes.len() * tree.nodes.len() * 8,
            "memo key space bounded by (complex, index, node)"
        );

        let env = MediaEnv::from_tree(&tree);
        let index = SelectorIndex::build(&table);
        assert!(index.pseudos.contains_key("::before"));
        assert!(index.pseudos.contains_key("::after"));
        let mut cand_scratch = Vec::with_capacity(64);
        let mut resolve_memo: HashMap<(u32, i32, u32), bool> = HashMap::new();
        for node in 0..node_count {
            let expected_rules: Vec<(u32, Spec)> = {
                let mut out = Vec::new();
                for (ri, rule) in table.rules.iter().enumerate() {
                    if !media_matches(&table, &rule.media, &env) {
                        continue;
                    }
                    let mut best: Option<Spec> = None;
                    for &cid in &rule.selector.selectors {
                        let cx = table.complex(cid);
                        if cx.pseudo_element.is_some() {
                            continue;
                        }
                        if match_complex_from(&table, &tree, cid, cx.parts.len() as i32 - 1, node) {
                            best = Some(match best {
                                Some(prev) if compare_spec(prev, cx.spec) != std::cmp::Ordering::Less => prev,
                                _ => cx.spec,
                            });
                        }
                    }
                    if let Some(spec) = best {
                        out.push((ri as u32, spec));
                    }
                }
                out
            };
            assert_eq!(index.matching_rules(&table, &tree, node, &env), expected_rules, "public matching_rules {node}");
            assert_eq!(
                index.matching_rules_with_memo(&table, &tree, node, &env, &mut cand_scratch, &mut resolve_memo),
                expected_rules,
                "memo matching_rules {node}"
            );
            for pseudo in ["::before", "::after"] {
                let expected_p: Vec<(u32, Spec)> = {
                    let mut best_per_rule: Vec<(u32, Spec)> = Vec::new();
                    for (ri, rule) in table.rules.iter().enumerate() {
                        if !media_matches(&table, &rule.media, &env) {
                            continue;
                        }
                        let mut best: Option<Spec> = None;
                        for &cid in &rule.selector.selectors {
                            let cx = table.complex(cid);
                            let name = cx
                                .pseudo_element
                                .and_then(|sid| normalize_pseudo_element(&table.string_lossy(sid)));
                            if name.as_deref() != Some(pseudo) {
                                continue;
                            }
                            if match_complex_from(&table, &tree, cid, cx.parts.len() as i32 - 1, node) {
                                best = Some(match best {
                                    Some(prev) if compare_spec(prev, cx.spec) != std::cmp::Ordering::Less => prev,
                                    _ => cx.spec,
                                });
                            }
                        }
                        if let Some(spec) = best {
                            best_per_rule.push((ri as u32, spec));
                        }
                    }
                    best_per_rule
                };
                assert_eq!(
                    index.matching_pseudo_rules(&table, &tree, node, pseudo, &env),
                    expected_p,
                    "public matching_pseudo_rules {pseudo} {node}"
                );
                assert_eq!(
                    index.matching_pseudo_rules_with_memo(
                        &table,
                        &tree,
                        node,
                        pseudo,
                        &env,
                        &mut cand_scratch,
                        &mut resolve_memo,
                    ),
                    expected_p,
                    "memo matching_pseudo_rules {pseudo} {node}"
                );
            }
        }
    }

    fn ref_filtered_siblings_old(
        table: &RuleTable,
        tree: &Tree,
        node_index: u32,
        of: Option<&[ComplexId]>,
        of_type: bool,
    ) -> Vec<u32> {
        let node = &tree.nodes[node_index as usize];
        let siblings: Vec<u32> = match node.parent {
            None => vec![node_index],
            Some(p) => {
                let list = &tree.nodes[p as usize].child_elements;
                if list.contains(&node_index) { list.clone() } else { vec![node_index] }
            }
        };
        if let Some(of_list) = of {
            return siblings.into_iter().filter(|&s| of_list.iter().any(|&cid| ref_match_complex_old(table, tree, cid, s))).collect();
        }
        if of_type {
            let tag = tag_of(tree, node_index);
            return siblings.into_iter().filter(|&s| tag_of(tree, s) == tag).collect();
        }
        siblings
    }

    fn ref_effectively_disabled_old(table: &RuleTable, tree: &Tree, node_index: u32, bits: u32) -> bool {
        let node = &tree.nodes[node_index as usize];
        if (bits & PSEUDO_BIT_DISABLED) != 0 { return true; }
        if node.attr("disabled").is_some() || (node.flags & NODE_FLAG_DISABLED) != 0 { return true; }
        let tag = tag_of(tree, node_index);
        let mut in_optgroup_scope = tag == "OPTION";
        let mut cur = node.parent;
        let mut guard = 0usize;
        while let Some(ci) = cur {
            let c = &tree.nodes[ci as usize];
            if !c.is_element() { cur = c.parent; continue; }
            let cur_tag = c.tag.to_uppercase();
            if cur_tag == "SELECT" { in_optgroup_scope = false; }
            if cur_tag == "FIELDSET" && (c.attr("disabled").is_some() || (c.flags & NODE_FLAG_DISABLED) != 0) { return true; }
            if in_optgroup_scope && cur_tag == "OPTGROUP" && (c.attr("disabled").is_some() || (c.flags & NODE_FLAG_DISABLED) != 0) { return true; }
            let _ = table;
            cur = c.parent;
            guard += 1;
            if guard > 1_000_000 { break; }
        }
        false
    }

    fn ref_match_simple_old(table: &RuleTable, tree: &Tree, simple_id: u32, node_index: u32) -> bool {
        let bits = bits_of(tree, node_index);
        match table.simple(simple_id) {
            Simple::Universal { .. } => true,
            Simple::Type { name, .. } => {
                tree.nodes[node_index as usize].tag.to_uppercase() == table.string_lossy(*name)
            }
            Simple::Id { name, .. } => match node_id(tree, node_index) {
                Some(id) => id == table.string_lossy(*name),
                None => false,
            },
            Simple::Class { name, .. } => has_class_token(tree, node_index, &table.string_lossy(*name)),
            Simple::Attr { name, op, value, case_insensitive, .. } => {
                let value_str = value.map(|id| table.string_lossy(id));
                match_attribute(tree, node_index, &table.string_lossy(*name), *op, value_str.as_deref(), *case_insensitive)
            }
            Simple::Pseudo { name, kind, .. } => {
                let name_str = table.string_lossy(*name);
                let node = &tree.nodes[node_index as usize];
                match kind {
                    PseudoKind::Simple => match name_str.as_str() {
                        "first-child" => element_index(tree, node_index) == 1,
                        "last-child" => match node.parent {
                            None => true,
                            Some(p) => {
                                let sibs = &tree.nodes[p as usize].child_elements;
                                !sibs.is_empty() && *sibs.last().unwrap() == node_index
                            }
                        },
                        "only-child" => match node.parent {
                            None => true,
                            Some(p) => {
                                let sibs = &tree.nodes[p as usize].child_elements;
                                sibs.len() == 1 && sibs[0] == node_index
                            }
                        },
                        "first-of-type" => {
                            let list = ref_filtered_siblings_old(table, tree, node_index, None, true);
                            !list.is_empty() && list[0] == node_index
                        }
                        "last-of-type" => {
                            let list = ref_filtered_siblings_old(table, tree, node_index, None, true);
                            !list.is_empty() && *list.last().unwrap() == node_index
                        }
                        "only-of-type" => ref_filtered_siblings_old(table, tree, node_index, None, true).len() == 1,
                        "empty" => is_empty_element(tree, node_index),
                        "root" => is_root_element(tree, node_index),
                        "disabled" => {
                            if !is_disableable_tag(&node.tag.to_uppercase()) { false } else { ref_effectively_disabled_old(table, tree, node_index, bits) }
                        }
                        "enabled" => {
                            if !is_disableable_tag(&node.tag.to_uppercase()) { false } else { !ref_effectively_disabled_old(table, tree, node_index, bits) }
                        }
                        "checked" => node.attr("checked").is_some() || (node.flags & NODE_FLAG_CHECKED) != 0 || (bits & PSEUDO_BIT_CHECKED) != 0,
                        other => {
                            if let Some(bit) = pseudo_bit_for_name(other) {
                                if matches!(other, "hover" | "active" | "focus" | "focus-visible" | "focus-within") { return (bits & bit) != 0; }
                            }
                            false
                        }
                    },
                    PseudoKind::Selectors(list) => match name_str.as_str() {
                        "not" => !list.iter().any(|&cid| ref_match_complex_old(table, tree, cid, node_index)),
                        "is" | "where" => list.iter().any(|&cid| ref_match_complex_old(table, tree, cid, node_index)),
                        _ => false,
                    },
                    PseudoKind::Has(relatives) => relatives.iter().any(|rel| match_has_relative(table, tree, rel, node_index)),
                    PseudoKind::Nth { a, b, of, .. } => {
                        let of_type = name_str == "nth-of-type" || name_str == "nth-last-of-type";
                        let list = ref_filtered_siblings_old(table, tree, node_index, of.as_deref(), of_type);
                        let idx = match list.iter().position(|&c| c == node_index) { Some(i) => i, None => return false };
                        let index = if name_str == "nth-last-child" || name_str == "nth-last-of-type" { list.len() - idx } else { idx + 1 };
                        matches_nth(index, *a, *b)
                    }
                }
            }
        }
    }

    fn ref_match_compound_old(table: &RuleTable, tree: &Tree, compound_id: u32, node_index: u32) -> bool {
        let node = &tree.nodes[node_index as usize];
        if !node.is_element() { return false; }
        for &sid in &table.compound(compound_id).simples {
            if !ref_match_simple_old(table, tree, sid, node_index) { return false; }
        }
        true
    }

    fn ref_match_complex_old(table: &RuleTable, tree: &Tree, complex_id: ComplexId, node_index: u32) -> bool {
        let complex = table.complex(complex_id);
        if complex.parts.is_empty() { return false; }
        ref_match_complex_from_old(table, tree, complex_id, complex.parts.len() as i32 - 1, node_index)
    }

    fn ref_match_complex_from_old(table: &RuleTable, tree: &Tree, complex_id: ComplexId, index: i32, node_index: u32) -> bool {
        let complex = table.complex(complex_id);
        if index < 0 || index as usize >= complex.parts.len() { return false; }
        let idx = index as usize;
        if !ref_match_compound_old(table, tree, complex.parts[idx], node_index) { return false; }
        if idx == 0 { return true; }
        match complex.combinators[idx - 1] {
            1 => match parent_element(tree, node_index) { Some(p) => ref_match_complex_from_old(table, tree, complex_id, index - 1, p), None => false },
            0 => {
                let mut p = parent_element(tree, node_index);
                while let Some(anc) = p {
                    if ref_match_complex_from_old(table, tree, complex_id, index - 1, anc) { return true; }
                    p = parent_element(tree, anc);
                }
                false
            }
            2 => match prev_element_sibling(tree, node_index) { Some(prev) => ref_match_complex_from_old(table, tree, complex_id, index - 1, prev), None => false },
            3 => {
                let mut prev = prev_element_sibling(tree, node_index);
                while let Some(prev_id) = prev {
                    if ref_match_complex_from_old(table, tree, complex_id, index - 1, prev_id) { return true; }
                    prev = prev_element_sibling(tree, prev_id);
                }
                false
            }
            _ => false,
        }
    }

    #[test]
    fn match_simple_zero_alloc_matches_reference_all_branches() {
        let long_name = format!("data-{}", "n".repeat(180));
        let long_val = format!("v{}", "x".repeat(320));
        let mut nth_of = Vec::new();
        nth_of.push(9);
        enc_spec(&mut nth_of, [0, 1, 0]);
        enc_str(&mut nth_of, "nth-of-type");
        nth_of.push(3);
        nth_of.extend_from_slice(&1.0f64.to_le_bytes());
        nth_of.extend_from_slice(&1.0f64.to_le_bytes());
        enc_str(&mut nth_of, "n+1");
        nth_of.push(1);
        let of_cx_for_type = single_compound_complex(&[mk_type("span", [0, 0, 1])], [0, 0, 1]);
        nth_of.extend_from_slice(&1u32.to_le_bytes());
        nth_of.extend_from_slice(&of_cx_for_type);

        let mut list_pseudo = |pname: &str, inner_names: &[&str]| -> Vec<u8> {
            let mut s = Vec::new();
            s.push(9);
            enc_spec(&mut s, [0, 1, 0]);
            enc_str(&mut s, pname);
            s.push(1);
            s.extend_from_slice(&(inner_names.len() as u32).to_le_bytes());
            for inner in inner_names {
                let cx = single_compound_complex(&[mk_class(inner, [0, 1, 0])], [0, 1, 0]);
                s.extend_from_slice(&cx);
            }
            s
        };

        let simple_defs: Vec<Vec<u8>> = vec![
            mk_type("div", [0, 0, 1]),
            mk_type("DIV", [0, 0, 1]),
            mk_type("SPAN", [0, 0, 1]),
            mk_type("ä", [0, 0, 1]),
            mk_id("main", [1, 0, 0]),
            mk_id("anchor-2", [1, 0, 0]),
            mk_class("a", [0, 1, 0]),
            mk_class("b", [0, 1, 0]),
            mk_class("item", [0, 1, 0]),
            mk_class("café", [0, 1, 0]),
            mk_attr("data-k", "yes", [0, 1, 0]),
            mk_attr("CLASS", "a b", [0, 1, 0]),
            {
                let mut s = Vec::new();
                simple_attr(&mut s, "data-lang", 3, Some("en"), false, [0, 1, 0]);
                s
            },
            {
                let mut s = Vec::new();
                simple_attr(&mut s, "title", 4, Some("pre"), true, [0, 1, 0]);
                s
            },
            {
                let mut s = Vec::new();
                simple_attr(&mut s, "title", 5, Some("suf"), true, [0, 1, 0]);
                s
            },
            {
                let mut s = Vec::new();
                simple_attr(&mut s, "title", 6, Some("mid"), true, [0, 1, 0]);
                s
            },
            {
                let mut s = Vec::new();
                simple_attr(&mut s, &long_name, 1, Some(&long_val), false, [0, 1, 0]);
                s
            },
            {
                let mut s = Vec::new();
                simple_attr(&mut s, "rel", 2, Some("tag"), false, [0, 1, 0]);
                s
            },
            pseudo_simple("first-child", 0, [0, 1, 0]),
            pseudo_simple("last-child", 0, [0, 1, 0]),
            pseudo_simple("only-child", 0, [0, 1, 0]),
            pseudo_simple("first-of-type", 0, [0, 1, 0]),
            pseudo_simple("last-of-type", 0, [0, 1, 0]),
            pseudo_simple("only-of-type", 0, [0, 1, 0]),
            pseudo_simple("empty", 0, [0, 1, 0]),
            pseudo_simple("root", 0, [0, 1, 0]),
            pseudo_simple("disabled", 0, [0, 1, 0]),
            pseudo_simple("enabled", 0, [0, 1, 0]),
            pseudo_simple("checked", 0, [0, 1, 0]),
            pseudo_simple("hover", 0, [0, 1, 0]),
            pseudo_simple("focus-visible", 0, [0, 1, 0]),
            list_pseudo("not", &["b"]),
            list_pseudo("is", &["item", "b"]),
            list_pseudo("where", &["a"]),
            {
                let mut s = Vec::new();
                s.push(9);
                enc_spec(&mut s, [0, 1, 0]);
                enc_str(&mut s, "nth-child");
                s.push(3);
                s.extend_from_slice(&2.0f64.to_le_bytes());
                s.extend_from_slice(&1.0f64.to_le_bytes());
                enc_str(&mut s, "2n+1");
                s.push(0);
                s
            },
            {
                let mut s = Vec::new();
                s.push(9);
                enc_spec(&mut s, [0, 1, 0]);
                enc_str(&mut s, "nth-last-child");
                s.push(3);
                s.extend_from_slice(&1.0f64.to_le_bytes());
                s.extend_from_slice(&1.0f64.to_le_bytes());
                enc_str(&mut s, "n+1");
                s.push(0);
                s
            },
            {
                let mut s = Vec::new();
                s.push(9);
                enc_spec(&mut s, [0, 1, 0]);
                enc_str(&mut s, "nth-of-type");
                s.push(3);
                s.extend_from_slice(&2.0f64.to_le_bytes());
                s.extend_from_slice(&0.0f64.to_le_bytes());
                enc_str(&mut s, "2n");
                s.push(0);
                s
            },
            {
                let mut s = Vec::new();
                s.push(9);
                enc_spec(&mut s, [0, 1, 0]);
                enc_str(&mut s, "nth-last-of-type");
                s.push(3);
                s.extend_from_slice(&0.0f64.to_le_bytes());
                s.extend_from_slice(&1.0f64.to_le_bytes());
                enc_str(&mut s, "1");
                s.push(0);
                s
            },
            {
                let mut s = Vec::new();
                s.push(9);
                enc_spec(&mut s, [0, 1, 0]);
                enc_str(&mut s, "nth-child");
                s.push(3);
                s.extend_from_slice(&2.0f64.to_le_bytes());
                s.extend_from_slice(&1.0f64.to_le_bytes());
                enc_str(&mut s, "2n+1");
                s.push(1);
                let of_cx = single_compound_complex(&[mk_class("a", [0, 1, 0])], [0, 1, 0]);
                s.extend_from_slice(&1u32.to_le_bytes());
                s.extend_from_slice(&of_cx);
                s
            },
            nth_of,
            {
                let mut s = Vec::new();
                s.push(9);
                enc_spec(&mut s, [0, 1, 0]);
                enc_str(&mut s, "has");
                s.push(2);
                s.extend_from_slice(&1u32.to_le_bytes());
                s.push(1);
                let rel = single_compound_complex(&[mk_class("item", [0, 1, 0])], [0, 1, 0]);
                s.extend_from_slice(&rel);
                s
            },
            mk_univ([0, 0, 0]),
        ];

        let mut compounds: Vec<Vec<u8>> = simple_defs.iter().map(|s| mk_compound(std::slice::from_ref(s), None, [0, 1, 1])).collect();
        compounds.push(mk_compound(&[mk_type("div", [0, 0, 1]), mk_class("a", [0, 1, 0]), pseudo_simple("first-of-type", 0, [0, 1, 0])], None, [0, 1, 2]));
        let rules: Vec<Vec<u8>> = compounds
            .iter()
            .enumerate()
            .map(|(i, c)| {
                let cx = mk_complex(std::slice::from_ref(c), &[], None, [0, 1, 1]);
                rule_bytes(&[cx], [0, 1, 1], i as f64)
            })
            .collect();
        let table = table_from_rules(&rules);

        let long_name_ref: &str = &long_name;
        let long_val_ref: &str = &long_val;
        let nodes = vec![
            (-1, KIND_DOCUMENT, 0, 0, "#document", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "main", "a b", vec![("data-k", "yes"), ("title", "PreMidSuf")], vec![]),
            (1, KIND_ELEMENT, 0, 0, "div", "", "item café", vec![("data-k", "no"), ("rel", "tag other")], vec![]),
            (1, KIND_ELEMENT, 0, 0, "SPAN", "anchor-2", "b", vec![("data-lang", "en-US")], vec![]),
            (1, KIND_ELEMENT, 0, 0, "span", "", "a", vec![(long_name_ref, long_val_ref)], vec![]),
            (1, KIND_ELEMENT, 1, 0, "BUTTON", "", "item", vec![("disabled", "")], vec![]),
            (1, KIND_ELEMENT, 0, 0, "button", "", "", vec![], vec![]),
            (1, KIND_ELEMENT, 0, 0, "ä", "", "café", vec![], vec![]),
            (2, KIND_ELEMENT, 0, 0, "option", "", "a", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "FIELDSET", "", "", vec![("disabled", "")], vec![]),
            (9, KIND_ELEMENT, 0, 0, "OPTGROUP", "", "", vec![], vec![]),
            (10, KIND_ELEMENT, 0, 0, "option", "", "item", vec![], vec![]),
            (0, KIND_ELEMENT, 0, PSEUDO_BIT_CHECKED | PSEUDO_BIT_HOVER, "INPUT", "", "checked-box", vec![], vec![]),
        ];
        let mut tree = crate::tree::decode_tree(&encode_tree_for_test(1280.0, 800.0, 16.0, &nodes)).unwrap();
        tree.nodes[2].pseudo_bits |= PSEUDO_BIT_FOCUS_VISIBLE;
        tree.nodes[6].pseudo_bits |= PSEUDO_BIT_DISABLED;

        let mut saw_true = 0usize;
        let mut saw_false = 0usize;
        for simple_id in 0..table.simples.len() as u32 {
            for node_index in 0..tree.nodes.len() as u32 {
                let got = match_simple(&table, &tree, simple_id, node_index);
                let expected = ref_match_simple_old(&table, &tree, simple_id, node_index);
                assert_eq!(got, expected, "match_simple sid={simple_id} node={node_index}");
                if got { saw_true += 1; } else { saw_false += 1; }
            }
        }
        for cid in 0..table.compounds.len() as u32 {
            for node_index in 0..tree.nodes.len() as u32 {
                assert_eq!(
                    match_compound(&table, &tree, cid, node_index),
                    ref_match_compound_old(&table, &tree, cid, node_index),
                    "match_compound cid={cid} node={node_index}"
                );
            }
        }
        for cx_id in 0..table.complexes.len() as u32 {
            for node_index in 0..tree.nodes.len() as u32 {
                assert_eq!(
                    match_complex(&table, &tree, cx_id, node_index),
                    ref_match_complex_old(&table, &tree, cx_id, node_index),
                    "match_complex cx={cx_id} node={node_index}"
                );
            }
        }

        let mut sur_table = table.clone();
        sur_table.strings.push(vec![b'd' as u16, 0xD800u16]);
        let attr_sur_name = (sur_table.strings.len() - 1) as u32;
        sur_table.strings.push(vec![b'v' as u16, 0xDFFFu16]);
        let attr_sur_val = (sur_table.strings.len() - 1) as u32;
        sur_table.simples.push(Simple::Attr {
            name: attr_sur_name,
            op: 1,
            value: Some(attr_sur_val),
            case_insensitive: false,
            spec: Spec([0, 1, 0]),
        });
        let sur_sid = (sur_table.simples.len() - 1) as u32;
        let mut sur_tree = tree.clone();
        sur_tree.nodes[1].attrs.push((
            String::from_utf16_lossy(&[b'd' as u16, 0xD800u16]),
            String::from_utf16_lossy(&[b'v' as u16, 0xDFFFu16]),
        ));
        assert_eq!(
            match_simple(&sur_table, &sur_tree, sur_sid, 1),
            ref_match_simple_old(&sur_table, &sur_tree, sur_sid, 1)
        );
        assert!(saw_true > 10, "expected positive branch coverage, got {saw_true}");
        assert!(saw_false > 10, "expected negative branch coverage, got {saw_false}");
    }

}
