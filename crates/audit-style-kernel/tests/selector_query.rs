//! M432 VNODE-1b selector query kernel tests: CSP1 query-program decode
//! validation, VQ1 snapshot decode validation, matcher semantics (combinators,
//! structural/state pseudos, `:has` anchor rules, `:not/:is/:where/:matches`,
//! attribute ops, template inertness, scope binding, modes), flagsA/flagsB
//! mapping, and the raw `air_style_selector_query_*` ABI contract.

#![cfg(feature = "selector-query")]

use audit_style_kernel::selector_parse::{
    encode_query_program, parse_query_selector_group, DIALECT_QUERY,
};
use audit_style_kernel::selector_query::*;

// ---------------------------------------------------------------------------
// Test tree + VQ1 encoder
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct N {
    tag: &'static str,
    id: Option<&'static str>,
    classes: Vec<&'static str>,
    attrs: Vec<(&'static str, &'static str)>,
    flags_a: u32,
    flags_b: u32,
    first_strong_dir: u8,
    text_child: bool,
    is_template: bool,
    children: Vec<N>,
}

impl N {
    fn new(tag: &'static str) -> N {
        N {
            tag,
            id: None,
            classes: Vec::new(),
            attrs: Vec::new(),
            flags_a: 0,
            flags_b: 0,
            first_strong_dir: 0,
            text_child: false,
            is_template: false,
            children: Vec::new(),
        }
    }
    fn id(mut self, id: &'static str) -> Self {
        self.id = Some(id);
        self
    }
    fn class(mut self, c: &'static str) -> Self {
        self.classes.push(c);
        self
    }
    fn attr(mut self, k: &'static str, v: &'static str) -> Self {
        self.attrs.push((k, v));
        self
    }
    fn flags_a(mut self, f: u32) -> Self {
        self.flags_a = f;
        self
    }
    fn flags_b(mut self, f: u32) -> Self {
        self.flags_b = f;
        self
    }
    fn dir(mut self, d: u8) -> Self {
        self.first_strong_dir = d;
        self
    }
    fn text(mut self) -> Self {
        self.text_child = true;
        self
    }
    fn template(mut self) -> Self {
        self.is_template = true;
        self
    }
    fn child(mut self, c: N) -> Self {
        self.children.push(c);
        self
    }
    fn children(mut self, cs: Vec<N>) -> Self {
        self.children = cs;
        self
    }
}

#[derive(Clone)]
struct Flat {
    tag: String,
    id: Option<String>,
    classes: Vec<String>,
    attrs: Vec<(String, String)>,
    flags_a: u32,
    flags_b: u32,
    first_strong_dir: u8,
    is_template: bool,
    parent: u32,
    first_child: u32,
    last_child: u32,
    next_sibling: u32,
    prev_sibling: u32,
    child_count: u32,
    element_index: u32,
    sibling_count: u32,
}

fn flatten(spec: &N, out: &mut Vec<Flat>, parent: u32, elem_index: u32, sibling_count: u32) -> u32 {
    let my = out.len() as u32;
    let child_count = spec.children.len() as u32;
    let mut fb = spec.flags_b;
    if spec.text_child {
        fb |= STATE_HAS_NON_EMPTY_TEXT_CHILD;
    }
    if spec.is_template {
        fb |= STATE_IS_TEMPLATE;
    }
    out.push(Flat {
        tag: spec.tag.to_ascii_uppercase(),
        id: spec.id.map(|s| s.to_string()),
        classes: spec.classes.iter().map(|s| s.to_string()).collect(),
        attrs: spec
            .attrs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
        flags_a: spec.flags_a,
        flags_b: fb,
        first_strong_dir: spec.first_strong_dir,
        is_template: spec.is_template,
        parent,
        first_child: NO_INDEX,
        last_child: NO_INDEX,
        next_sibling: NO_INDEX,
        prev_sibling: NO_INDEX,
        child_count,
        element_index: elem_index,
        sibling_count,
    });
    let total = spec.children.len() as u32;
    let mut first = NO_INDEX;
    let mut last = NO_INDEX;
    let mut prev = NO_INDEX;
    // VNode template children have parentNode = template content fragment
    // (non-element), so their element parentIndex is NO_INDEX while the
    // template element still lists them in its child chain for traversal.
    let child_parent = if spec.is_template { NO_INDEX } else { my };
    for (i, c) in spec.children.iter().enumerate() {
        let ci = flatten(c, out, child_parent, i as u32, total);
        if i == 0 {
            first = ci;
        } else {
            out[prev as usize].next_sibling = ci;
            out[ci as usize].prev_sibling = prev;
        }
        prev = ci;
        last = ci;
    }
    out[my as usize].first_child = first;
    out[my as usize].last_child = last;
    my
}

struct Encoded {
    bytes: Vec<u8>,
    ids: Vec<Option<String>>,
    tags: Vec<String>,
}

struct EncodeOpts {
    include_root: bool,
    root_index: u32,
    document_element_index: u32,
    active_element_index: u32,
}

impl Default for EncodeOpts {
    fn default() -> Self {
        EncodeOpts {
            include_root: true,
            root_index: 0,
            document_element_index: 0,
            active_element_index: NO_INDEX,
        }
    }
}

fn push_string(strings: &mut Vec<u16>, s: &str) -> (u32, u32) {
    let off = (strings.len() * 2) as u32;
    let units: Vec<u16> = s.encode_utf16().collect();
    strings.extend_from_slice(&units);
    (off, units.len() as u32)
}

fn encode_tree(spec: &N, opts: &EncodeOpts) -> Encoded {
    let mut flat = Vec::new();
    flatten(spec, &mut flat, NO_INDEX, 0, 1);
    let n = flat.len();
    let mut strings: Vec<u16> = Vec::new();
    let mut class_refs: Vec<(u32, u32)> = Vec::new();
    let mut attr_refs: Vec<(u32, u32, u32, u32)> = Vec::new();

    struct Refs {
        tag: (u32, u32),
        id: (u32, u32),
        class_ref_index: u32,
        class_count: u32,
        attr_ref_index: u32,
        attr_count: u32,
    }
    let mut refs: Vec<Refs> = Vec::with_capacity(n);
    for node in &flat {
        let tag = if node.tag.is_empty() {
            (NO_INDEX, 0)
        } else {
            push_string(&mut strings, &node.tag)
        };
        let id = match &node.id {
            Some(s) => push_string(&mut strings, s),
            None => (NO_INDEX, 0),
        };
        let class_ref_index = if node.classes.is_empty() {
            NO_INDEX
        } else {
            let start = class_refs.len() as u32;
            for c in &node.classes {
                let r = push_string(&mut strings, c);
                class_refs.push(r);
            }
            start
        };
        let attr_ref_index = if node.attrs.is_empty() {
            NO_INDEX
        } else {
            let start = attr_refs.len() as u32;
            for (k, v) in &node.attrs {
                let kn = push_string(&mut strings, k);
                let vv = push_string(&mut strings, v);
                attr_refs.push((kn.0, kn.1, vv.0, vv.1));
            }
            start
        };
        refs.push(Refs {
            tag,
            id,
            class_ref_index,
            class_count: node.classes.len() as u32,
            attr_ref_index,
            attr_count: node.attrs.len() as u32,
        });
    }

    let walk_roots: Vec<u32> = if opts.include_root {
        vec![opts.root_index]
    } else {
        let mut out = Vec::new();
        let mut c = flat[0].first_child;
        while c != NO_INDEX {
            out.push(c);
            c = flat[c as usize].next_sibling;
        }
        out
    };

    let nodes_off = VQ1_HEADER_BYTES;
    let walk_roots_off = nodes_off + n * VQ1_NODE_STRIDE;
    let class_off = walk_roots_off + walk_roots.len() * 4;
    let attr_off = class_off + class_refs.len() * VQ1_CLASS_REF_STRIDE;
    let strings_off = attr_off + attr_refs.len() * VQ1_ATTR_REF_STRIDE;
    let strings_len = strings.len() * 2;
    let total = (strings_off + strings_len + 3) & !3;

    let mut bytes = vec![0u8; total];
    bytes[0..4].copy_from_slice(&VQ1_MAGIC);
    let mut flags = 0u32;
    if opts.document_element_index != NO_INDEX {
        flags |= 1;
    }
    if opts.active_element_index != NO_INDEX {
        flags |= 2;
    }
    let put = |bytes: &mut [u8], off: usize, v: u32| {
        bytes[off..off + 4].copy_from_slice(&v.to_le_bytes());
    };
    put(&mut bytes, 4, VQ1_VERSION);
    put(&mut bytes, 8, flags);
    put(&mut bytes, 12, n as u32);
    put(&mut bytes, 16, opts.root_index);
    put(&mut bytes, 20, opts.document_element_index);
    put(&mut bytes, 24, opts.active_element_index);
    put(&mut bytes, 28, walk_roots_off as u32);
    put(&mut bytes, 32, walk_roots.len() as u32);
    put(&mut bytes, 36, nodes_off as u32);
    put(&mut bytes, 40, strings_off as u32);
    put(&mut bytes, 44, strings_len as u32);
    put(&mut bytes, 48, class_off as u32);
    put(&mut bytes, 52, class_refs.len() as u32);
    put(&mut bytes, 56, attr_off as u32);
    put(&mut bytes, 60, attr_refs.len() as u32);
    put(&mut bytes, 64, total as u32);
    put(&mut bytes, 68, 0);

    for (i, node) in flat.iter().enumerate() {
        let base = nodes_off + i * VQ1_NODE_STRIDE;
        let r = &refs[i];
        put(&mut bytes, base, node.parent);
        put(&mut bytes, base + 4, node.first_child);
        put(&mut bytes, base + 8, node.last_child);
        put(&mut bytes, base + 12, node.next_sibling);
        put(&mut bytes, base + 16, node.prev_sibling);
        put(&mut bytes, base + 20, node.child_count);
        put(&mut bytes, base + 24, node.element_index);
        put(&mut bytes, base + 28, node.sibling_count);
        put(&mut bytes, base + 32, r.tag.0);
        put(&mut bytes, base + 36, r.tag.1);
        put(&mut bytes, base + 40, r.id.0);
        put(&mut bytes, base + 44, r.id.1);
        put(&mut bytes, base + 48, r.class_ref_index);
        put(&mut bytes, base + 52, r.class_count);
        put(&mut bytes, base + 56, r.attr_ref_index);
        put(&mut bytes, base + 60, r.attr_count);
        put(&mut bytes, base + 64, node.flags_a);
        put(&mut bytes, base + 68, node.flags_b);
        bytes[base + 72] = node.first_strong_dir;
        bytes[base + 73] = if node.is_template { 1 } else { 0 };
    }
    for (i, wr) in walk_roots.iter().enumerate() {
        put(&mut bytes, walk_roots_off + i * 4, *wr);
    }
    for (i, (off, len)) in class_refs.iter().enumerate() {
        let base = class_off + i * VQ1_CLASS_REF_STRIDE;
        put(&mut bytes, base, *off);
        put(&mut bytes, base + 4, *len);
    }
    for (i, (no, nl, vo, vl)) in attr_refs.iter().enumerate() {
        let base = attr_off + i * VQ1_ATTR_REF_STRIDE;
        put(&mut bytes, base, *no);
        put(&mut bytes, base + 4, *nl);
        put(&mut bytes, base + 8, *vo);
        put(&mut bytes, base + 12, *vl);
    }
    for (i, u) in strings.iter().enumerate() {
        let base = strings_off + i * 2;
        bytes[base..base + 2].copy_from_slice(&u.to_le_bytes());
    }
    Encoded {
        bytes,
        ids: flat.iter().map(|f| f.id.clone()).collect(),
        tags: flat.iter().map(|f| f.tag.clone()).collect(),
    }
}

fn index_of(enc: &Encoded, id: &str) -> u32 {
    enc.ids
        .iter()
        .position(|x| x.as_deref() == Some(id))
        .unwrap_or_else(|| panic!("missing node id {id}")) as u32
}

fn label(enc: &Encoded, idx: u32) -> String {
    match &enc.ids[idx as usize] {
        Some(id) => id.clone(),
        None => format!("{}#{}", enc.tags[idx as usize], idx),
    }
}

fn labels(enc: &Encoded, indices: &[u32]) -> Vec<String> {
    indices.iter().map(|&i| label(enc, i)).collect()
}

fn program_for(selector: &str) -> Vec<u8> {
    let group = parse_query_selector_group(selector).unwrap_or_else(|_| panic!("parse {selector}"));
    encode_query_program(&group)
}

fn run(enc: &Encoded, selector: &str, mode: u32, target: u32, scope: u32) -> Vec<u32> {
    query_bytes(&enc.bytes, &program_for(selector), mode, target, scope)
        .unwrap_or_else(|status| panic!("query {selector} failed status {status}"))
}

fn run_labels(enc: &Encoded, selector: &str) -> Vec<String> {
    let scope = if enc.bytes.len() >= 24 {
        u32::from_le_bytes([
            enc.bytes[20],
            enc.bytes[21],
            enc.bytes[22],
            enc.bytes[23],
        ])
    } else {
        NO_INDEX
    };
    labels(enc, &run(enc, selector, MODE_ALL, 0, scope))
}

fn encode_all(spec: &N) -> Encoded {
    encode_tree(spec, &EncodeOpts::default())
}

// ---------------------------------------------------------------------------
// Main matcher tree
// ---------------------------------------------------------------------------

fn main_tree() -> N {
    N::new("div")
        .id("root")
        .class("wrap")
        .child(
            N::new("ul").id("list").children(vec![
                N::new("li")
                    .id("a")
                    .class("item")
                    .class("card")
                    .attr("data-n", "1")
                    .attr("data-x", "alpha beta")
                    .attr("data-y", "en-US")
                    .attr("data-z", "AbCdEf")
                    .attr("data-e", "")
                    .text(),
                N::new("li")
                    .id("b")
                    .class("card")
                    .attr("data-n", "2")
                    .attr("data-x", "beta")
                    .text(),
                N::new("li")
                    .id("c")
                    .class("item")
                    .class("card")
                    .attr("data-n", "3")
                    .attr("data-x", "alphabet")
                    .text(),
            ]),
        )
        .child(
            N::new("div").id("deep").child(
                N::new("span")
                    .id("deep-span")
                    .class("card")
                    .child(N::new("i").id("void-i"))
                    .text(),
            ),
        )
        .child(N::new("p").id("note").class("card").text())
}

#[test]
fn combinators_groups_and_basic_matching() {
    let enc = encode_all(&main_tree());
    assert_eq!(
        run_labels(&enc, "*"),
        vec!["root", "list", "a", "b", "c", "deep", "deep-span", "void-i", "note"]
    );
    assert_eq!(run_labels(&enc, "div"), vec!["root", "deep"]);
    assert_eq!(run_labels(&enc, "DIV"), vec!["root", "deep"]);
    assert_eq!(run_labels(&enc, "#root > ul > li"), vec!["a", "b", "c"]);
    assert_eq!(run_labels(&enc, "#root li"), vec!["a", "b", "c"]);
    assert_eq!(run_labels(&enc, "ul li"), vec!["a", "b", "c"]);
    assert_eq!(run_labels(&enc, "li + li"), vec!["b", "c"]);
    assert_eq!(run_labels(&enc, "li ~ li"), vec!["b", "c"]);
    assert_eq!(run_labels(&enc, "ul + div"), vec!["deep"]);
    assert_eq!(run_labels(&enc, "ul ~ p"), vec!["note"]);
    assert_eq!(run_labels(&enc, "#root, #a"), vec!["root", "a"]);
    // tree order wins over selector-list order
    assert_eq!(run_labels(&enc, "#b, #a"), vec!["a", "b"]);
    assert_eq!(run_labels(&enc, ".card.item"), vec!["a", "c"]);
    assert_eq!(run_labels(&enc, ".CARD"), Vec::<String>::new());
    // duplicate #id tokens overwrite in parseCompound (JS oracle parity)
    assert_eq!(run_labels(&enc, "#a#b"), vec!["b"]);
    assert_eq!(run_labels(&enc, "*.card"), vec!["a", "b", "c", "deep-span", "note"]);
}

#[test]
fn structural_pseudos() {
    let enc = encode_all(&main_tree());
    assert_eq!(run_labels(&enc, "li:first-child"), vec!["a"]);
    assert_eq!(run_labels(&enc, "li:last-child"), vec!["c"]);
    assert_eq!(run_labels(&enc, "li:only-child"), Vec::<String>::new());
    assert_eq!(run_labels(&enc, "li:nth-child(2n+1)"), vec!["a", "c"]);
    assert_eq!(run_labels(&enc, "li:nth-child(odd)"), vec!["a", "c"]);
    assert_eq!(run_labels(&enc, "li:nth-child(even)"), vec!["b"]);
    assert_eq!(run_labels(&enc, "li:nth-child(-n+2)"), vec!["a", "b"]);
    assert_eq!(run_labels(&enc, "li:nth-child(2)"), vec!["b"]);
    assert_eq!(run_labels(&enc, "li:nth-child(0)"), Vec::<String>::new());
    assert_eq!(run_labels(&enc, "li:nth-last-child(2)"), vec!["b"]);
    assert_eq!(run_labels(&enc, "li:nth-last-child(1)"), vec!["c"]);
    assert_eq!(run_labels(&enc, "li:first-of-type"), vec!["a"]);
    assert_eq!(run_labels(&enc, "li:last-of-type"), vec!["c"]);
    assert_eq!(run_labels(&enc, "li:only-of-type"), Vec::<String>::new());
    assert_eq!(run_labels(&enc, "li:nth-of-type(2)"), vec!["b"]);
    assert_eq!(run_labels(&enc, "li:nth-last-of-type(2)"), vec!["b"]);
    assert_eq!(run_labels(&enc, "div:first-of-type"), vec!["root", "deep"]);
    assert_eq!(run_labels(&enc, ":root"), vec!["root"]);
    assert_eq!(run_labels(&enc, ":empty"), vec!["void-i"]);
    assert_eq!(run_labels(&enc, "li:nth-child(2n+1 of .card)"), vec!["a", "c"]);
    assert_eq!(run_labels(&enc, "li:nth-child(1 of .item)"), vec!["a"]);
    assert_eq!(run_labels(&enc, "li:nth-child(2 of .item)"), vec!["c"]);
    assert_eq!(run_labels(&enc, "li:nth-last-child(1 of .item)"), vec!["c"]);
    assert_eq!(run_labels(&enc, "li:nth-of-type(2 of .item)"), vec!["c"]);
    // element not matching `of S` never matches
    assert_eq!(run_labels(&enc, "li:nth-child(1 of #b)"), vec!["b"]);
    assert_eq!(run_labels(&enc, "li:nth-of-type(1 of #b)"), vec!["b"]);
}

#[test]
fn logical_and_relational_pseudos() {
    let enc = encode_all(&main_tree());
    assert_eq!(run_labels(&enc, "li:not(.item)"), vec!["b"]);
    assert_eq!(run_labels(&enc, "li:not(.item, #c)"), vec!["b"]);
    assert_eq!(run_labels(&enc, ":is(li, p)"), vec!["a", "b", "c", "note"]);
    assert_eq!(run_labels(&enc, ":where(.card)"), vec!["a", "b", "c", "deep-span", "note"]);
    assert_eq!(run_labels(&enc, ":matches(#a, #note)"), vec!["a", "note"]);
    assert_eq!(run_labels(&enc, "li:is(.item > span, #a)"), vec!["a"]);
    assert_eq!(run_labels(&enc, ":has(> .card)"), vec!["root", "list", "deep"]);
    assert_eq!(run_labels(&enc, ":has(.card)"), vec!["root", "list", "deep"]);
    assert_eq!(run_labels(&enc, "div:has(> ul)"), vec!["root"]);
    assert_eq!(run_labels(&enc, "div:has(> ul > li)"), vec!["root"]);
    assert_eq!(run_labels(&enc, "ul:has(> li + li)"), vec!["list"]);
    assert_eq!(run_labels(&enc, ":has(+ p)"), vec!["deep"]);
    assert_eq!(run_labels(&enc, ":has(~ p)"), vec!["list", "deep"]);
    assert_eq!(run_labels(&enc, ":has(.card):has(> ul)"), vec!["root"]);
    assert_eq!(run_labels(&enc, "li:has(span)"), Vec::<String>::new());
}

#[test]
fn attribute_operators_and_case_rules() {
    let enc = encode_all(&main_tree());
    assert_eq!(run_labels(&enc, "[data-n]"), vec!["a", "b", "c"]);
    assert_eq!(run_labels(&enc, "[data-n=\"2\"]"), vec!["b"]);
    assert_eq!(run_labels(&enc, "[data-n=2]"), vec!["b"]);
    assert_eq!(run_labels(&enc, "[data-n=\"2\" i]"), vec!["b"]);
    assert_eq!(run_labels(&enc, "[data-n=\" 2 \"]"), Vec::<String>::new());
    assert_eq!(run_labels(&enc, "[data-x~=beta]"), vec!["a", "b"]);
    assert_eq!(run_labels(&enc, "[data-x~=\"beta gamma\"]"), Vec::<String>::new());
    assert_eq!(run_labels(&enc, "[data-x~=alphabet]"), vec!["c"]);
    assert_eq!(run_labels(&enc, "[data-y|=en]"), vec!["a"]);
    assert_eq!(run_labels(&enc, "[data-y|=\"en-us\"]"), Vec::<String>::new());
    assert_eq!(run_labels(&enc, "[data-y|=\"en-us\" i]"), vec!["a"]);
    assert_eq!(run_labels(&enc, "[data-z^=AbC]"), vec!["a"]);
    assert_eq!(run_labels(&enc, "[data-z^=abc]"), Vec::<String>::new());
    assert_eq!(run_labels(&enc, "[data-z^=abc i]"), vec!["a"]);
    assert_eq!(run_labels(&enc, "[data-z$=CdEf]"), vec!["a"]);
    assert_eq!(run_labels(&enc, "[data-z*=bCd i]"), vec!["a"]);
    assert_eq!(run_labels(&enc, "[data-e=\"\"]"), vec!["a"]);
    assert_eq!(run_labels(&enc, "[data-e^=\"\"]"), Vec::<String>::new());
    assert_eq!(run_labels(&enc, "[data-e$=\"\"]"), Vec::<String>::new());
    assert_eq!(run_labels(&enc, "[data-e*=\"\"]"), Vec::<String>::new());
    assert_eq!(run_labels(&enc, "[missing]"), Vec::<String>::new());
    // non-ASCII case folding
    let ci = encode_all(&N::new("div").id("r").attr("data-u", "ÄÖ"));
    assert_eq!(run_labels(&ci, "[data-u=\"äö\" i]"), vec!["r"]);
    assert_eq!(run_labels(&ci, "[data-u=\"äö\"]"), Vec::<String>::new());
    // ~= only splits ASCII whitespace (NBSP stays inside the token)
    let ws = encode_all(&N::new("div").id("r").attr("data-w", "a\u{00a0}b"));
    assert_eq!(run_labels(&ws, "[data-w~=a]"), Vec::<String>::new());
    assert_eq!(run_labels(&ws, "[data-w~=b]"), Vec::<String>::new());
    // SVG attribute case restoration (viewBox) on SVG nodes only
    let svg = encode_all(
        &N::new("svg")
            .id("s")
            .flags_b(STATE_IS_SVG)
            .attr("viewBox", "0 0 10 10"),
    );
    assert_eq!(run_labels(&svg, "[viewbox]"), vec!["s"]);
    assert_eq!(run_labels(&svg, "[viewBox]"), vec!["s"]);
    assert_eq!(run_labels(&svg, "[VIEWBOX]"), vec!["s"]);
    let html = encode_all(&N::new("div").id("h").attr("viewbox", "0 0 10 10"));
    assert_eq!(run_labels(&html, "[viewBox]"), vec!["h"]);
    assert_eq!(run_labels(&html, "[viewbox]"), vec!["h"]);
}

#[test]
fn scope_binding_and_result_modes() {
    let enc = encode_all(&main_tree());
    let root = index_of(&enc, "root");
    let b = index_of(&enc, "b");
    let span = index_of(&enc, "deep-span");
    // ALL with element scope: :scope matches the root itself
    assert_eq!(
        labels(&enc, &run(&enc, ":scope", MODE_ALL, 0, root)),
        vec!["root"]
    );
    // non-element scope (document/fragment) never matches :scope
    assert!(run(&enc, ":scope", MODE_ALL, 0, NO_INDEX).is_empty());
    // FIRST returns the tree-order first match
    assert_eq!(labels(&enc, &run(&enc, "li", MODE_FIRST, 0, root)), vec!["a"]);
    assert_eq!(
        labels(&enc, &run(&enc, "#note, #a", MODE_FIRST, 0, root)),
        vec!["a"]
    );
    // non-:scope selectors ignore the scope root
    assert_eq!(
        labels(&enc, &run(&enc, "li", MODE_FIRST, 0, NO_INDEX)),
        vec!["a"]
    );
    // MATCHES evaluates the target with the explicit scope
    assert_eq!(labels(&enc, &run(&enc, ".card", MODE_MATCHES, b, b)), vec!["b"]);
    assert_eq!(
        labels(&enc, &run(&enc, "#root .card", MODE_MATCHES, b, b)),
        vec!["b"]
    );
    assert_eq!(labels(&enc, &run(&enc, ":scope", MODE_MATCHES, b, b)), vec!["b"]);
    assert!(run(&enc, "li", MODE_MATCHES, root, root).is_empty());
    // CLOSEST walks the parent chain with the start element as :scope
    assert_eq!(
        labels(&enc, &run(&enc, "div", MODE_CLOSEST, span, span)),
        vec!["deep"]
    );
    assert_eq!(
        labels(&enc, &run(&enc, ":scope", MODE_CLOSEST, span, span)),
        vec!["deep-span"]
    );
    assert_eq!(
        labels(&enc, &run(&enc, ".wrap", MODE_CLOSEST, span, span)),
        vec!["root"]
    );
    assert!(run(&enc, "li", MODE_CLOSEST, span, span).is_empty());
    // :scope inside :has anchors on the :has anchor element (M1301)
    let m1301 = encode_all(
        &N::new("div").id("w").child(
            N::new("div")
                .id("mid")
                .child(N::new("span").id("s")),
        ),
    );
    assert_eq!(run_labels(&m1301, "div:has(:scope span)"), vec!["w", "mid"]);
    assert_eq!(
        run_labels(&m1301, "div:has(:scope > span)"),
        vec!["mid"]
    );
    // bare tag matching the anchor itself does not count as a descendant
    assert_eq!(run_labels(&m1301, "#w:has(#w span)"), Vec::<String>::new());
    // the chain must not leak above the anchor
    assert_eq!(run_labels(&m1301, "#mid:has(#w span)"), Vec::<String>::new());
    // include_root=false: walk roots are the root's element children
    let child_only = encode_tree(
        &main_tree(),
        &EncodeOpts {
            include_root: false,
            ..EncodeOpts::default()
        },
    );
    assert_eq!(
        run_labels(&child_only, "*"),
        vec!["list", "a", "b", "c", "deep", "deep-span", "void-i", "note"]
    );
    // :scope still binds to the query root element (root index in header)
    assert_eq!(run_labels(&child_only, ":scope"), Vec::<String>::new());
    assert_eq!(
        labels(
            &child_only,
            &run(&child_only, "#root :scope", MODE_ALL, 0, root)
        ),
        Vec::<String>::new()
    );
}

#[test]
fn template_inertness_walk_vs_has() {
    let tree = N::new("div").id("troot").children(vec![
        N::new("template")
            .id("tpl")
            .template()
            .child(N::new("span").id("in-tpl").class("tpl").text()),
        N::new("span").id("after").class("after").text(),
    ]);
    let enc = encode_all(&tree);
    assert_eq!(run_labels(&enc, "span"), vec!["after"]);
    assert_eq!(run_labels(&enc, "template span"), Vec::<String>::new());
    assert_eq!(run_labels(&enc, "template"), vec!["tpl"]);
    // Template children's parentNode is the content fragment, so parent-chain
    // checks (combinators, closest, :has anchor walk) never cross into the
    // template, while the candidate walk still skips template children.
    assert_eq!(run_labels(&enc, ":has(.tpl)"), Vec::<String>::new());
    assert_eq!(run_labels(&enc, "template:has(.tpl)"), Vec::<String>::new());
    assert_eq!(run_labels(&enc, "template > span"), Vec::<String>::new());
    assert_eq!(run_labels(&enc, "div:has(> .tpl)"), Vec::<String>::new());
    assert_eq!(run_labels(&enc, "div:has(.tpl)"), Vec::<String>::new());

    // nested templates: no template descendants are walked
    let nested = N::new("div").id("nroot").children(vec![
        N::new("template")
            .id("t1")
            .template()
            .child(
                N::new("div")
                    .id("mid")
                    .child(
                        N::new("template")
                            .id("t2")
                            .template()
                            .child(N::new("span").id("deep-in-t2").text()),
                    ),
            ),
        N::new("span").id("after2").text(),
    ]);
    let enc_nested = encode_all(&nested);
    assert_eq!(run_labels(&enc_nested, "span"), vec!["after2"]);
    // nroot matches via the non-template `after2` span; t1 does not cross
    // into the template content fragment.
    assert_eq!(run_labels(&enc_nested, ":has(span)"), vec!["nroot"]);

    // a template query root is not inert: its children are walked
    let root_tpl = N::new("template")
        .id("rt")
        .template()
        .child(N::new("span").id("rc").text());
    let enc_tpl = encode_all(&root_tpl);
    assert_eq!(run_labels(&enc_tpl, "span"), vec!["rc"]);
    assert_eq!(run_labels(&enc_tpl, "template span"), Vec::<String>::new());
    assert_eq!(run_labels(&enc_tpl, "template > span"), Vec::<String>::new());
}

#[test]
fn lang_and_dir_pseudo_classes() {
    let tree = N::new("div")
        .id("langroot")
        .attr("lang", "en-US")
        .children(vec![
            N::new("div")
                .id("de")
                .attr("lang", "de")
                .child(N::new("span").id("de-leaf")),
            N::new("div")
                .id("xml")
                .attr("xml:lang", "fr")
                .attr("lang", "de")
                .child(N::new("span").id("xml-leaf")),
            N::new("div")
                .id("empty-lang")
                .attr("lang", "")
                .child(N::new("span").id("empty-leaf")),
            N::new("div")
                .id("no-lang")
                .child(N::new("span").id("no-leaf")),
            N::new("div").id("injected").flags_a(PSEUDO_LANG),
        ]);
    let enc = encode_all(&tree);
    assert_eq!(
        run_labels(&enc, ":lang(en)"),
        vec!["langroot", "empty-lang", "empty-leaf", "no-lang", "no-leaf", "injected"]
    );
    assert_eq!(
        run_labels(&enc, ":lang(EN)"),
        vec!["langroot", "empty-lang", "empty-leaf", "no-lang", "no-leaf", "injected"]
    );
    assert_eq!(run_labels(&enc, ":lang(fr)"), vec!["xml", "xml-leaf", "injected"]);
    assert_eq!(run_labels(&enc, ":lang(de)"), vec!["de", "de-leaf", "injected"]);
    assert_eq!(run_labels(&enc, ":lang(zz)"), vec!["injected"]);
    assert_eq!(
        run_labels(&enc, ":lang(en-US)"),
        vec!["langroot", "empty-lang", "empty-leaf", "no-lang", "no-leaf", "injected"]
    );

    let dir_tree = N::new("div")
        .id("droot")
        .attr("dir", "ltr")
        .children(vec![
            N::new("div").id("rtl").attr("dir", "rtl").child(N::new("span").id("rtl-leaf")),
            N::new("div")
                .id("auto-rtl")
                .attr("dir", "auto")
                .dir(2)
                .child(N::new("span").id("auto-rtl-leaf")),
            N::new("div")
                .id("auto-ltr")
                .attr("dir", "auto")
                .dir(1)
                .child(N::new("span").id("auto-ltr-leaf").dir(0)),
            N::new("div").id("auto-none").attr("dir", "auto").dir(0),
            N::new("div").id("bogus-dir").attr("dir", "bogus").child(N::new("span").id("bogus-leaf")),
            N::new("div").id("injected-dir").flags_a(PSEUDO_DIR),
        ]);
    let enc_dir = encode_all(&dir_tree);
    // ltr: root + non-rtl descendants; rtl subtree and dir=auto-rtl excluded
    assert_eq!(
        run_labels(&enc_dir, ":dir(ltr)"),
        vec![
            "droot",
            "auto-ltr",
            "bogus-dir",
            "bogus-leaf",
            "injected-dir"
        ]
    );
    assert_eq!(
        run_labels(&enc_dir, ":dir(rtl)"),
        vec!["rtl", "rtl-leaf", "auto-rtl", "injected-dir"]
    );
    // dir=auto uses the candidate element's own first strong direction:
    // an auto ancestor's text does not decide for an empty descendant.
    assert!(run_labels(&enc_dir, "#auto-ltr-leaf:dir(ltr)").is_empty());
    assert!(run_labels(&enc_dir, "#auto-none:dir(ltr)").is_empty());
    assert!(run_labels(&enc_dir, "#auto-none:dir(rtl)").is_empty());
    assert_eq!(run_labels(&enc_dir, "#auto-rtl:dir(rtl)"), vec!["auto-rtl"]);
    assert_eq!(run_labels(&enc_dir, "#injected-dir:dir(ltr)"), vec!["injected-dir"]);
    assert_eq!(run_labels(&enc_dir, "#injected-dir:dir(rtl)"), vec!["injected-dir"]);
}

#[test]
fn flags_a_injected_pseudo_mask() {
    let cases: &[(&str, u32)] = &[
        (":hover", PSEUDO_HOVER),
        (":active", PSEUDO_ACTIVE),
        (":focus", PSEUDO_FOCUS),
        (":focus-visible", PSEUDO_FOCUS_VISIBLE),
        (":focus-within", PSEUDO_FOCUS_WITHIN),
        (":visited", PSEUDO_VISITED),
        (":target", PSEUDO_TARGET),
        (":checked", PSEUDO_CHECKED),
        (":required", PSEUDO_REQUIRED),
        (":optional", PSEUDO_OPTIONAL),
        (":indeterminate", PSEUDO_INDETERMINATE),
        (":default", PSEUDO_DEFAULT),
        (":read-write", PSEUDO_READ_WRITE),
        (":placeholder-shown", PSEUDO_PLACEHOLDER_SHOWN),
        (":autofill", PSEUDO_AUTOFILL),
        (":user-invalid", PSEUDO_USER_INVALID),
        (":user-valid", PSEUDO_USER_VALID),
        (":valid", PSEUDO_VALID),
        (":invalid", PSEUDO_INVALID),
        (":in-range", PSEUDO_IN_RANGE),
        (":out-of-range", PSEUDO_OUT_OF_RANGE),
        (":link", PSEUDO_LINK),
        (":any-link", PSEUDO_ANY_LINK),
        (":local-link", PSEUDO_LOCAL_LINK),
    ];
    for &(selector, bit) in cases {
        let on = encode_all(&N::new("div").id("n").flags_a(bit));
        assert_eq!(run_labels(&on, selector), vec!["n"], "flag {selector} on");
        let off = encode_all(&N::new("div").id("n"));
        assert!(run_labels(&off, selector).is_empty(), "flag {selector} off");
        // wrong bit does not light the pseudo
        let wrong = encode_all(&N::new("div").id("n").flags_a(bit.rotate_left(1)));
        assert!(run_labels(&wrong, selector).is_empty(), "flag {selector} wrong bit");
    }
    // :disabled / :enabled require the disableable tag bit
    let disabled = encode_all(
        &N::new("button")
            .id("n")
            .flags_a(PSEUDO_DISABLED)
            .flags_b(STATE_DISABLEABLE | STATE_EFFECTIVE_DISABLED),
    );
    assert_eq!(run_labels(&disabled, ":disabled"), vec!["n"]);
    assert!(run_labels(&disabled, ":enabled").is_empty());
    let not_disableable = encode_all(&N::new("div").id("n").flags_a(PSEUDO_DISABLED));
    assert!(run_labels(&not_disableable, ":disabled").is_empty());
    // :read-only / :read-write are mutually exclusive under injection
    let ro = encode_all(&N::new("div").id("n").flags_a(PSEUDO_READ_ONLY));
    assert_eq!(run_labels(&ro, ":read-only"), vec!["n"]);
    assert!(run_labels(&ro, ":read-write").is_empty());
    let rw = encode_all(&N::new("div").id("n").flags_a(PSEUDO_READ_WRITE));
    assert_eq!(run_labels(&rw, ":read-write"), vec!["n"]);
    assert!(run_labels(&rw, ":read-only").is_empty());
}

#[test]
fn flags_b_derived_state_mapping() {
    let cases: &[(&str, u32)] = &[
        (":checked", STATE_CHECKED_NATURAL),
        (":required", STATE_REQUIRED_NATURAL),
        (":optional", STATE_OPTIONAL_NATURAL),
        (":valid", STATE_VALID_NATURAL),
        (":invalid", STATE_INVALID_NATURAL),
        (":in-range", STATE_IN_RANGE_NATURAL),
        (":out-of-range", STATE_OUT_OF_RANGE_NATURAL),
        (":indeterminate", STATE_INDETERMINATE_NATURAL),
        (":default", STATE_DEFAULT_NATURAL),
        (":placeholder-shown", STATE_PLACEHOLDER_SHOWN_NATURAL),
        (":link", STATE_LINK_NATURAL),
        (":any-link", STATE_LINK_NATURAL),
        (":local-link", STATE_LOCAL_LINK_NATURAL),
    ];
    for &(selector, bit) in cases {
        let on = encode_all(&N::new("div").id("n").flags_b(bit));
        assert_eq!(run_labels(&on, selector), vec!["n"], "state {selector} on");
        let off = encode_all(&N::new("div").id("n"));
        assert!(run_labels(&off, selector).is_empty(), "state {selector} off");
    }
    // :disabled / :enabled natural pair
    let disabled = encode_all(
        &N::new("input").id("n").flags_b(STATE_DISABLEABLE | STATE_EFFECTIVE_DISABLED),
    );
    assert_eq!(run_labels(&disabled, ":disabled"), vec!["n"]);
    assert!(run_labels(&disabled, ":enabled").is_empty());
    let enabled = encode_all(&N::new("input").id("n").flags_b(STATE_DISABLEABLE));
    assert_eq!(run_labels(&enabled, ":enabled"), vec!["n"]);
    assert!(run_labels(&enabled, ":disabled").is_empty());
    let non_disableable = encode_all(&N::new("div").id("n").flags_b(STATE_EFFECTIVE_DISABLED));
    assert!(run_labels(&non_disableable, ":disabled").is_empty());
    assert!(run_labels(&non_disableable, ":enabled").is_empty());
    // :read-only / :read-write natural pair
    let writable = encode_all(&N::new("input").id("n").flags_b(STATE_WRITABLE_NATURAL));
    assert_eq!(run_labels(&writable, ":read-write"), vec!["n"]);
    assert!(run_labels(&writable, ":read-only").is_empty());
    let readonly = encode_all(&N::new("input").id("n"));
    assert_eq!(run_labels(&readonly, ":read-only"), vec!["n"]);
    assert!(run_labels(&readonly, ":read-write").is_empty());
    // :empty respects childCount and the non-empty text-child bit
    let empty = encode_all(&N::new("div").id("n"));
    assert_eq!(run_labels(&empty, ":empty"), vec!["n"]);
    let text_only = encode_all(&N::new("div").id("n").text());
    assert!(run_labels(&text_only, ":empty").is_empty());
    let has_child = encode_all(&N::new("div").id("n").child(N::new("span").id("c")));
    assert!(run_labels(&has_child, "div:empty").is_empty());
    // :focus / :focus-visible / :focus-within via activeElementIndex
    let tree = N::new("div")
        .id("froot")
        .child(N::new("div").id("fmid").child(N::new("input").id("fleaf")));
    let enc = encode_tree(
        &tree,
        &EncodeOpts {
            active_element_index: 2,
            ..EncodeOpts::default()
        },
    );
    assert_eq!(run_labels(&enc, ":focus"), vec!["fleaf"]);
    assert_eq!(run_labels(&enc, ":focus-visible"), vec!["fleaf"]);
    assert_eq!(run_labels(&enc, ":focus-within"), vec!["froot", "fmid", "fleaf"]);
    let enc_none = encode_all(&tree);
    assert!(run_labels(&enc_none, ":focus").is_empty());
    assert!(run_labels(&enc_none, ":focus-within").is_empty());
}

// ---------------------------------------------------------------------------
// Status vocabulary / malformed inputs
// ---------------------------------------------------------------------------

#[test]
fn query_bytes_status_codes() {
    let enc = encode_all(&main_tree());
    let good = program_for("li");
    // invalid mode wins first
    assert_eq!(query_bytes(&enc.bytes, &good, 9, 0, 0), Err(STATUS_INVALID_MODE));
    // empty program
    assert_eq!(query_bytes(&enc.bytes, &[], MODE_ALL, 0, 0), Err(STATUS_EMPTY_PROGRAM));
    // invalid program
    let mut bad_prog = good.clone();
    bad_prog[0] = b'X';
    assert_eq!(query_bytes(&enc.bytes, &bad_prog, MODE_ALL, 0, 0), Err(STATUS_INVALID_PROGRAM));
    // invalid snapshot
    let mut bad_snap = enc.bytes.clone();
    bad_snap[0] = b'X';
    assert_eq!(query_bytes(&bad_snap, &good, MODE_ALL, 0, 0), Err(STATUS_INVALID_SNAPSHOT));
    // target / scope index checks
    assert_eq!(query_bytes(&enc.bytes, &good, MODE_MATCHES, 999, 0), Err(STATUS_INVALID_TARGET));
    assert_eq!(query_bytes(&enc.bytes, &good, MODE_CLOSEST, 999, 0), Err(STATUS_INVALID_TARGET));
    assert_eq!(query_bytes(&enc.bytes, &good, MODE_ALL, 0, 999), Err(STATUS_INVALID_SCOPE));
    assert_eq!(query_bytes(&enc.bytes, &good, MODE_MATCHES, 0, 999), Err(STATUS_INVALID_SCOPE));
    assert_eq!(query_bytes(&enc.bytes, &good, MODE_CLOSEST, 0, 999), Err(STATUS_INVALID_SCOPE));
    // target index is ignored in ALL/FIRST
    assert!(query_bytes(&enc.bytes, &good, MODE_ALL, 999, 0).is_ok());
    assert!(query_bytes(&enc.bytes, &good, MODE_FIRST, 999, 0).is_ok());
}

#[test]
fn csp1_query_program_decode_validation() {
    let group = parse_query_selector_group(
        "div.card > span, :is(.a, #b) :has(> .c, + .d) :not(.e) :nth-child(2n+1 of .x) [data-k=\"v\" i]:lang(en)",
    )
    .unwrap();
    let program = encode_query_program(&group);
    assert_eq!(decode_query_program(&program), Ok(group));
    // style dialect program is rejected
    let style = audit_style_kernel::selector_parse::parse_to_program(b"div", 0).unwrap();
    assert_eq!(decode_query_program(&style), Err(STATUS_INVALID_PROGRAM));
    // truncated / trailing
    assert_eq!(decode_query_program(&program[..program.len() - 1]), Err(STATUS_INVALID_PROGRAM));
    let mut trailing = program.clone();
    trailing.push(0);
    assert_eq!(decode_query_program(&trailing), Err(STATUS_INVALID_PROGRAM));
    // header mutations
    let mut p = program.clone();
    p[0] = b'X';
    assert_eq!(decode_query_program(&p), Err(STATUS_INVALID_PROGRAM));
    let mut p = program.clone();
    p[4] = 2;
    assert_eq!(decode_query_program(&p), Err(STATUS_INVALID_PROGRAM));
    let mut p = program.clone();
    p[8] = 0;
    assert_eq!(decode_query_program(&p), Err(STATUS_INVALID_PROGRAM));
    let mut p = program.clone();
    p[12] = 1;
    assert_eq!(decode_query_program(&p), Err(STATUS_INVALID_PROGRAM));
    let mut p = program.clone();
    p[16] = 0;
    assert_eq!(decode_query_program(&p), Err(STATUS_INVALID_PROGRAM));
    // bad attr op / combinator / pseudo variant
    let attr = program_for("[a=b]");
    let op_off = 20 + 4 + 1 + 1 + 1 + 4 + 4 + 4 + 2;
    assert_eq!(attr[op_off], 1);
    let mut p = attr.clone();
    p[op_off] = 7;
    assert_eq!(decode_query_program(&p), Err(STATUS_INVALID_PROGRAM));
    let mut p = attr.clone();
    p[24] = 5; // first combinator must be 0
    assert_eq!(decode_query_program(&p), Err(STATUS_INVALID_PROGRAM));
    let mut p = attr.clone();
    p[24] = 1; // first part combinator must be 0
    assert_eq!(decode_query_program(&p), Err(STATUS_INVALID_PROGRAM));
    let chk = program_for(":checked");
    let variant_off = 20 + 4 + 1 + 1 + 1 + 4 + 4 + 4 + 4 + 14;
    assert_eq!(chk[variant_off], 0);
    let mut p = chk.clone();
    p[variant_off] = 6;
    assert_eq!(decode_query_program(&p), Err(STATUS_INVALID_PROGRAM));
    let has = program_for(":has(> .a)");
    let mut patched = false;
    for i in 0..has.len().saturating_sub(12) {
        if has[i..i + 6] == [b'h' as u8, 0, b'a' as u8, 0, b's' as u8, 0]
            && has[i + 6] == 2
        {
            let mut p = has.clone();
            p[i + 11] = 0; // has lead combinator 0 is invalid
            assert_eq!(decode_query_program(&p), Err(STATUS_INVALID_PROGRAM));
            patched = true;
            break;
        }
    }
    assert!(patched, "has combinator pattern not found");
}

fn w_u8(out: &mut Vec<u8>, v: u8) {
    out.push(v);
}
fn w_u32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_le_bytes());
}
fn w_str(out: &mut Vec<u8>, s: &str) {
    let units: Vec<u16> = s.encode_utf16().collect();
    w_u32(out, units.len() as u32);
    for u in units {
        out.extend_from_slice(&u.to_le_bytes());
    }
}
fn w_opt(out: &mut Vec<u8>, s: Option<&str>) {
    match s {
        Some(v) => {
            w_u8(out, 1);
            w_str(out, v);
        }
        None => w_u8(out, 0),
    }
}

/// Handcrafted CSP1 query program: `:is(...)` nested `depth` times around `.a`.
fn nested_is_program(depth: usize) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"CSP1");
    w_u32(&mut out, 1);
    w_u32(&mut out, DIALECT_QUERY);
    w_u32(&mut out, 0);
    w_u32(&mut out, 1); // selector_count
    w_u32(&mut out, 1); // part_count
    w_u8(&mut out, 0); // combinator null
    w_opt(&mut out, None); // tag
    w_opt(&mut out, None); // id
    w_u32(&mut out, 0); // classes
    w_u32(&mut out, 0); // attrs
    w_u32(&mut out, 1); // pseudos
    w_str(&mut out, "is");
    w_u8(&mut out, 1); // Groups
    // innermost: one complex with compound .a
    fn write_group(out: &mut Vec<u8>, depth: usize) {
        w_u32(out, 1); // group count
        w_u32(out, 1); // part_count
        w_u8(out, 0);
        w_opt(out, None);
        w_opt(out, None);
        w_u32(out, 0);
        w_u32(out, 0);
        if depth == 0 {
            w_u32(out, 0); // no pseudo on the leaf
        } else {
            w_u32(out, 1);
            w_str(out, "is");
            w_u8(out, 1);
            write_group(out, depth - 1);
        }
        w_u8(out, 0);
    }
    write_group(&mut out, depth);
    w_u8(&mut out, 0); // outer unsupported
    out
}

#[test]
fn csp1_query_program_depth_limit_and_trailing() {
    let ok = nested_is_program(MAX_NESTING_DEPTH - 1);
    assert!(decode_query_program(&ok).is_ok());
    let too_deep = nested_is_program(MAX_NESTING_DEPTH + 1);
    assert_eq!(decode_query_program(&too_deep), Err(STATUS_INVALID_PROGRAM));
    // zero selectors / zero parts / zero groups are rejected
    let mut empty = Vec::new();
    empty.extend_from_slice(b"CSP1");
    w_u32(&mut empty, 1);
    w_u32(&mut empty, DIALECT_QUERY);
    w_u32(&mut empty, 0);
    w_u32(&mut empty, 0);
    assert_eq!(decode_query_program(&empty), Err(STATUS_INVALID_PROGRAM));
}

fn node_row_off(bytes: &[u8], i: usize) -> usize {
    let nodes_off = u32::from_le_bytes([bytes[36], bytes[37], bytes[38], bytes[39]]) as usize;
    nodes_off + i * VQ1_NODE_STRIDE
}

#[test]
fn vq1_snapshot_decode_validation() {
    let enc = encode_all(&main_tree());
    let snap = decode_snapshot(&enc.bytes).expect("valid snapshot");
    assert_eq!(snap.nodes.len(), 9);
    assert_eq!(snap.root_index, 0);
    assert_eq!(snap.document_element_index, 0);

    let expect = |mutate: &dyn Fn(&mut Vec<u8>), status: u32, what: &str| {
        let mut bytes = enc.bytes.clone();
        mutate(&mut bytes);
        assert_eq!(decode_snapshot(&bytes), Err(status), "{what}");
    };
    let put = |bytes: &mut Vec<u8>, off: usize, v: u32| {
        bytes[off..off + 4].copy_from_slice(&v.to_le_bytes());
    };

    // header/format -> status 1
    expect(&|b| b[0] = b'X', STATUS_INVALID_SNAPSHOT, "magic");
    expect(&|b| put(b, 4, 2), STATUS_INVALID_SNAPSHOT, "version");
    expect(&|b| put(b, 8, 4), STATUS_INVALID_SNAPSHOT, "flags reserved");
    expect(&|b| put(b, 64, b.len() as u32 - 4), STATUS_INVALID_SNAPSHOT, "totalBytes");
    expect(&|b| put(b, 68, 1), STATUS_INVALID_SNAPSHOT, "reserved");
    expect(&|b| put(b, 44, 3), STATUS_INVALID_SNAPSHOT, "stringsLen odd");
    expect(&|b| put(b, 12, 2_000_000), STATUS_INVALID_SNAPSHOT, "nodeCount limit");
    expect(&|b| put(b, 36, 71), STATUS_INVALID_SNAPSHOT, "nodesOffset < header");
    expect(&|b| put(b, 36, 70), STATUS_INVALID_SNAPSHOT, "nodesOffset misaligned");
    expect(&|b| put(b, 36, b.len() as u32), STATUS_INVALID_SNAPSHOT, "nodes span overflow");
    expect(&|b| put(b, 20, NO_INDEX), STATUS_INVALID_SNAPSHOT, "doc flag mismatch");
    expect(&|b| {
        let r = node_row_off(b, 0);
        b[r + 72] = 3;
    }, STATUS_INVALID_SNAPSHOT, "firstStrongDir");
    expect(&|b| {
        let r = node_row_off(b, 0);
        b[r + 74] = 1;
    }, STATUS_INVALID_SNAPSHOT, "node reserved");
    expect(&|b| {
        let r = node_row_off(b, 0);
        put(b, r + 64, 1 << 31);
    }, STATUS_INVALID_SNAPSHOT, "flagsA reserved");
    expect(&|b| {
        let r = node_row_off(b, 0);
        put(b, r + 68, 1 << 20);
    }, STATUS_INVALID_SNAPSHOT, "flagsB reserved");

    // graph/index/ref bounds -> status 2
    expect(&|b| put(b, 16, 999), STATUS_INVALID_SNAPSHOT_GRAPH, "rootIndex");
    expect(&|b| put(b, 20, 999), STATUS_INVALID_SNAPSHOT_GRAPH, "docIndex");
    expect(&|b| {
        let off = u32::from_le_bytes([b[28], b[29], b[30], b[31]]) as usize;
        put(b, off, 999);
    }, STATUS_INVALID_SNAPSHOT_GRAPH, "walkRoots entry");
    expect(&|b| {
        let r = node_row_off(b, 0);
        put(b, r, 999);
    }, STATUS_INVALID_SNAPSHOT_GRAPH, "parent out of range");
    expect(&|b| {
        let r = node_row_off(b, 0);
        put(b, r, 0);
    }, STATUS_INVALID_SNAPSHOT_GRAPH, "self parent cycle");
    expect(&|b| {
        let r1 = node_row_off(b, 1);
        put(b, r1, 2);
        let r2 = node_row_off(b, 2);
        put(b, r2, 1);
    }, STATUS_INVALID_SNAPSHOT_GRAPH, "parent cycle");
    expect(&|b| {
        let r = node_row_off(b, 2);
        put(b, r + 12, 1);
    }, STATUS_INVALID_SNAPSHOT_GRAPH, "sibling asymmetry");
    expect(&|b| {
        let r1 = node_row_off(b, 1);
        put(b, r1 + 12, 2);
        let r2 = node_row_off(b, 2);
        put(b, r2 + 16, 1);
        put(b, r2 + 12, 1);
    }, STATUS_INVALID_SNAPSHOT_GRAPH, "sibling cycle");
    expect(&|b| {
        let r = node_row_off(b, 0);
        put(b, r + 32, 99999);
    }, STATUS_INVALID_SNAPSHOT_GRAPH, "tag string ref bounds");
    expect(&|b| {
        let r = node_row_off(b, 0);
        put(b, r + 32, 1);
    }, STATUS_INVALID_SNAPSHOT_GRAPH, "tag string ref odd");
    expect(&|b| {
        let r = node_row_off(b, 0);
        put(b, r + 40, 99999);
    }, STATUS_INVALID_SNAPSHOT_GRAPH, "id string ref bounds");
    expect(&|b| {
        let r = node_row_off(b, 0);
        put(b, r + 48, 999);
    }, STATUS_INVALID_SNAPSHOT_GRAPH, "classRef index");
    expect(&|b| {
        let r = node_row_off(b, 0);
        put(b, r + 56, 999);
    }, STATUS_INVALID_SNAPSHOT_GRAPH, "attrRef index");
    expect(&|b| {
        let r = node_row_off(b, 0);
        put(b, r + 24, 5);
    }, STATUS_INVALID_SNAPSHOT_GRAPH, "elementIndex >= siblingCount");
    expect(&|b| {
        let r = node_row_off(b, 0);
        put(b, r + 20, 99);
    }, STATUS_INVALID_SNAPSHOT_GRAPH, "childCount mismatch");
    expect(&|b| {
        let r = node_row_off(b, 0);
        put(b, r + 4, 999);
    }, STATUS_INVALID_SNAPSHOT_GRAPH, "firstChild out of range");
    // classRefs string bounds
    let class_off =
        u32::from_le_bytes([enc.bytes[48], enc.bytes[49], enc.bytes[50], enc.bytes[51]]) as usize;
    expect(&|b| put(b, class_off, 99999), STATUS_INVALID_SNAPSHOT_GRAPH, "classRef string off");
    let attr_off =
        u32::from_le_bytes([enc.bytes[56], enc.bytes[57], enc.bytes[58], enc.bytes[59]]) as usize;
    expect(&|b| put(b, attr_off + 12, 99999), STATUS_INVALID_SNAPSHOT_GRAPH, "attrRef val len");
}

// ---------------------------------------------------------------------------
// Raw ABI (`air_style_selector_query_*`)
// ---------------------------------------------------------------------------

mod abi_tests {
    use super::*;
    use audit_arena::{stage_ensure, STYLE_SLOT};
    use audit_style_kernel::abi;
    use audit_style_kernel::selector_parse::abi_state as parse_state;
    use audit_style_kernel::selector_query::abi_state as query_state;
    use audit_style_kernel::{STATUS_INPUT_MISALIGNED, STATUS_OUT_OF_BOUNDS};

    fn stage(bytes: &[u8]) -> *const u8 {
        let base = stage_ensure(STYLE_SLOT, bytes.len()).expect("stage Style slot");
        if !bytes.is_empty() {
            unsafe {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), base, bytes.len());
            }
        }
        base as *const u8
    }

    fn stage_program(bytes: &[u8]) -> *const u8 {
        let ptr = query_state::program_ensure(bytes.len());
        assert_ne!(ptr, 0, "program_ensure returned 0");
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr as *mut u8, bytes.len());
        }
        ptr as *const u8
    }

    #[test]
    fn selector_query_abi_roundtrip_modes_and_results() {
        assert_eq!(abi::air_style_selector_query_abi_version(), 1);
        let enc = encode_all(&main_tree());
        let snap_ptr = stage(&enc.bytes);
        let program = program_for("li.card");
        let prog_ptr = stage_program(&program);
        assert_eq!(
            abi::selector_query_arena(
                snap_ptr,
                enc.bytes.len(),
                prog_ptr,
                program.len(),
                MODE_ALL,
                0,
                0
            ),
            0
        );
        assert_eq!(query_state::result_count(), 3);
        assert_eq!(labels(&enc, &query_state::results()), vec!["a", "b", "c"]);
        // FIRST
        assert_eq!(
            abi::selector_query_arena(
                snap_ptr,
                enc.bytes.len(),
                prog_ptr,
                program.len(),
                MODE_FIRST,
                0,
                0
            ),
            0
        );
        assert_eq!(query_state::result_count(), 1);
        assert_eq!(labels(&enc, &query_state::results()), vec!["a"]);
        // MATCHES
        let b = index_of(&enc, "b");
        assert_eq!(
            abi::selector_query_arena(
                snap_ptr,
                enc.bytes.len(),
                prog_ptr,
                program.len(),
                MODE_MATCHES,
                b,
                b
            ),
            0
        );
        assert_eq!(query_state::result_count(), 1);
        assert_eq!(query_state::results(), vec![b]);
        // CLOSEST
        let span = index_of(&enc, "deep-span");
        let deep = index_of(&enc, "deep");
        let div_prog = program_for("div");
        let div_ptr = stage_program(&div_prog);
        assert_eq!(
            abi::selector_query_arena(
                snap_ptr,
                enc.bytes.len(),
                div_ptr,
                div_prog.len(),
                MODE_CLOSEST,
                span,
                span
            ),
            0
        );
        assert_eq!(query_state::results(), vec![deep]);
        // failure clears stale results fail-closed
        assert_eq!(
            abi::selector_query_arena(
                snap_ptr,
                enc.bytes.len(),
                div_ptr,
                div_prog.len(),
                MODE_MATCHES,
                999,
                0
            ),
            STATUS_INVALID_TARGET
        );
        assert_eq!(query_state::result_count(), 0);
        assert_eq!(query_state::result_ptr(), 0);
    }

    #[test]
    fn selector_query_accepts_selector_parse_program_buffer() {
        // Parse through the selector-parse ABI (query dialect), then pass its
        // program pointer directly to the query ABI.
        let selector = b"li.card";
        let input_ptr = stage(selector);
        assert_eq!(
            abi::selector_parse_arena(input_ptr, selector.len(), DIALECT_QUERY),
            0
        );
        let program_len = abi::air_style_selector_program_len() as usize;
        assert!(program_len > 0);
        let prog_ptr = parse_state::program_pointer() as *const u8;
        let enc = encode_all(&main_tree());
        let snap_ptr = stage(&enc.bytes);
        assert_eq!(
            abi::selector_query_arena(
                snap_ptr,
                enc.bytes.len(),
                prog_ptr,
                program_len,
                MODE_ALL,
                0,
                0
            ),
            0
        );
        assert_eq!(labels(&enc, &query_state::results()), vec!["a", "b", "c"]);
    }

    #[test]
    fn selector_query_pointer_and_status_validation() {
        let enc = encode_all(&main_tree());
        let snap_ptr = stage(&enc.bytes);
        let program = program_for("li");
        let prog_ptr = stage_program(&program);

        // invalid mode
        assert_eq!(
            abi::selector_query_arena(
                snap_ptr,
                enc.bytes.len(),
                prog_ptr,
                program.len(),
                4,
                0,
                0
            ),
            STATUS_INVALID_MODE
        );
        // empty program
        assert_eq!(
            abi::selector_query_arena(snap_ptr, enc.bytes.len(), prog_ptr, 0, MODE_ALL, 0, 0),
            STATUS_EMPTY_PROGRAM
        );
        // empty snapshot
        assert_eq!(
            abi::selector_query_arena(snap_ptr, 0, prog_ptr, program.len(), MODE_ALL, 0, 0),
            STATUS_INVALID_SNAPSHOT
        );
        // snapshot out-of-window / misaligned
        assert_eq!(
            abi::selector_query_arena(
                1 as *const u8,
                16,
                prog_ptr,
                program.len(),
                MODE_ALL,
                0,
                0
            ),
            STATUS_OUT_OF_BOUNDS
        );
        assert_eq!(
            abi::selector_query_arena(
                unsafe { snap_ptr.add(1) },
                enc.bytes.len() - 1,
                prog_ptr,
                program.len(),
                MODE_ALL,
                0,
                0
            ),
            STATUS_INPUT_MISALIGNED
        );
        // program out-of-window / misaligned
        assert_eq!(
            abi::selector_query_arena(
                snap_ptr,
                enc.bytes.len(),
                1 as *const u8,
                program.len(),
                MODE_ALL,
                0,
                0
            ),
            STATUS_OUT_OF_BOUNDS
        );
        let misaligned_prog = unsafe { prog_ptr.add(1) };
        assert_eq!(
            abi::selector_query_arena(
                snap_ptr,
                enc.bytes.len(),
                misaligned_prog,
                program.len() - 1,
                MODE_ALL,
                0,
                0
            ),
            STATUS_INPUT_MISALIGNED
        );
        // invalid program content
        let mut bad = program.clone();
        bad[0] = b'X';
        let bad_ptr = stage_program(&bad);
        assert_eq!(
            abi::selector_query_arena(
                snap_ptr,
                enc.bytes.len(),
                bad_ptr,
                bad.len(),
                MODE_ALL,
                0,
                0
            ),
            STATUS_INVALID_PROGRAM
        );
        // invalid snapshot content (re-stage the good program: the earlier
        // program_ensure for `bad` invalidated `prog_ptr`)
        let prog_ptr2 = stage_program(&program);
        let mut bad_snap = enc.bytes.clone();
        bad_snap[0] = b'X';
        let bad_snap_ptr = stage(&bad_snap);
        assert_eq!(
            abi::selector_query_arena(
                bad_snap_ptr,
                bad_snap.len(),
                prog_ptr2,
                program.len(),
                MODE_ALL,
                0,
                0
            ),
            STATUS_INVALID_SNAPSHOT
        );
        // invalid scope index (program re-staged above; snapshot re-stage for
        // `bad_snap` reset the arena Style slot, so stage the good snapshot)
        let snap_ptr2 = stage(&enc.bytes);
        assert_eq!(
            abi::selector_query_arena(
                snap_ptr2,
                enc.bytes.len(),
                prog_ptr2,
                program.len(),
                MODE_ALL,
                0,
                999
            ),
            STATUS_INVALID_SCOPE
        );
        // program_ensure(0) fail-closed
        assert_eq!(query_state::program_ensure(0), 0);
    }
}

