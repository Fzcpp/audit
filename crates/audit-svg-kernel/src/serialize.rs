//! Byte-parity port of `serializeSvgNode` from `src/air-svg/serialize.mjs`
//! over an SVG1 snapshot (the host pre-packs the VNode tree, authored
//! attributes, resolved presentation style rows and custom-property scope).
//!
//! Parity contract: the JS oracle is `serializeSvgNode(vnode, options)` with
//! a plain-object / `Map` / function `resolveStyle` source (not a `StyleRecord`
//! or a `StyleResolver` object, whose cascade provenance flags are not carried
//! by SVG1). `options.width` / `options.height` arrive as normalized strings
//! (`fmtDim` applied host-side), `options.color` / `options.overrideColor` as
//! strings, and `options.customProps` folded into the root node's CustomRows.

use std::collections::HashMap;

use crate::css::{
    css_resource_functions_are_safe, decode_css_for_scan, important_suffix_start,
    is_paint_server_prop, is_safe_attr_value_clean, is_safe_style_url_target,
    is_valid_strict_fold_value, is_wide_keyword, recover_paint_server_fallback,
    rewrite_style_paint_fallbacks, rewrite_style_var_tokens, sanitize_css_declaration_value,
    sanitize_css_paint_value, sanitize_paint_server_value, sanitize_resolved_presentation_value,
    scan_css_urls, strip_css_comments,
};
use crate::paint::{
    bake_current_color, is_current_color_value, parse_opacity_value, split_opaque_paint_color,
};
use crate::svg1::{NODE_TYPE_COMMENT, NODE_TYPE_ELEMENT, NODE_TYPE_TEXT};
use crate::text::{
    contains_ci, escape_attr, escape_text, fmt_dim, fmt_num, has_at_import, has_behavior_colon,
    has_expression_call, has_script_scheme, has_var_token, is_js_space, is_svg_local_name,
    js_number_strict, js_number_to_string, js_round, js_to_lower, js_trim, kebab_to_camel,
    xml_safe_text,
};
use crate::{SerializeError, Svg1Doc, Svg1Node, MAX_DEPTH};

pub const SVG_NS: &str = "http://www.w3.org/2000/svg";
pub const XLINK_NS: &str = "http://www.w3.org/1999/xlink";
pub const DEFAULT_COLOR: &str = "#000000";

const STRICT_VAR_PROPS: [&str; 10] = [
    "stroke-width",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "font-size",
    "letter-spacing",
    "word-spacing",
    "vector-effect",
];

const PRESENTATION_PLUS_EXTRA_PROPS: [&str; 50] = [
    "fill",
    "stroke",
    "color",
    "opacity",
    "fill-opacity",
    "stroke-opacity",
    "stroke-width",
    "stop-color",
    "flood-color",
    "lighting-color",
    "stop-opacity",
    "flood-opacity",
    "font-size",
    "font-family",
    "font-weight",
    "font-style",
    "letter-spacing",
    "word-spacing",
    "text-anchor",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "fill-rule",
    "clip-rule",
    "visibility",
    "text-decoration",
    "paint-order",
    "vector-effect",
    "shape-rendering",
    "text-rendering",
    "image-rendering",
    "color-interpolation",
    "color-rendering",
    "pointer-events",
    "dominant-baseline",
    "alignment-baseline",
    "baseline-shift",
    "mix-blend-mode",
    "display",
    "overflow",
    "clip-path",
    "mask",
    "filter",
    "marker-start",
    "marker-mid",
    "marker-end",
    "cursor",
    "font-variant-numeric",
];

const OPACITY_PROPS: [&str; 5] = [
    "opacity",
    "fill-opacity",
    "stroke-opacity",
    "stop-opacity",
    "flood-opacity",
];

const BAKE_PROPS: [&str; 6] = [
    "fill",
    "stroke",
    "color",
    "stop-color",
    "flood-color",
    "lighting-color",
];

const INLINE_ATTR_FOLD_PROPS: [&str; 20] = [
    "fill",
    "stroke",
    "color",
    "opacity",
    "stop-color",
    "flood-color",
    "lighting-color",
    "fill-opacity",
    "stroke-opacity",
    "stroke-width",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "fill-rule",
    "clip-rule",
    "vector-effect",
    "paint-order",
    "visibility",
];

const PAINT_ALPHA_PAIRS: [&str; 4] = ["fill", "stroke", "stop-color", "flood-color"];

fn paint_alpha_opacity_prop(paint_prop: &str) -> &'static str {
    match paint_prop {
        "fill" => "fill-opacity",
        "stroke" => "stroke-opacity",
        "stop-color" => "stop-opacity",
        "flood-color" => "flood-opacity",
        _ => "",
    }
}

fn is_paint_alpha_prop(prop: &str) -> bool {
    matches!(prop, "fill" | "stroke" | "stop-color" | "flood-color")
}

fn is_opacity_prop(prop: &str) -> bool {
    OPACITY_PROPS.contains(&prop)
}

fn is_strict_var_prop(prop: &str) -> bool {
    STRICT_VAR_PROPS.contains(&prop)
}

fn is_bake_prop(prop: &str) -> bool {
    BAKE_PROPS.contains(&prop)
}

fn is_drop_tag(lower: &str) -> bool {
    matches!(
        lower,
        "script"
            | "foreignobject"
            | "iframe"
            | "object"
            | "embed"
            | "portal"
            | "link"
            | "meta"
            | "base"
            | "form"
            | "input"
            | "textarea"
            | "select"
            | "button"
            | "noscript"
            | "frame"
            | "frameset"
            | "applet"
            | "audio"
            | "video"
            | "source"
            | "track"
            | "animate"
            | "set"
            | "animatetransform"
            | "animatemotion"
            | "animatecolor"
            | "discard"
            | "handler"
            | "listener"
            | "annotation-xml"
    )
}

fn is_svg_element_allowlisted(lower: &str) -> bool {
    matches!(
        lower,
        "a"
            | "altglyph"
            | "altglyphdef"
            | "altglyphitem"
            | "circle"
            | "clippath"
            | "color-profile"
            | "cursor"
            | "defs"
            | "desc"
            | "ellipse"
            | "feblend"
            | "fecolormatrix"
            | "fecomponenttransfer"
            | "fecomposite"
            | "feconvolvematrix"
            | "fediffuselighting"
            | "fedisplacementmap"
            | "fedistantlight"
            | "fedropshadow"
            | "feflood"
            | "fefunca"
            | "fefuncb"
            | "fefuncg"
            | "fefuncr"
            | "fegaussianblur"
            | "feimage"
            | "femerge"
            | "femergenode"
            | "femorphology"
            | "feoffset"
            | "fepointlight"
            | "fespecularlighting"
            | "fespotlight"
            | "fetile"
            | "feturbulence"
            | "filter"
            | "font"
            | "font-face"
            | "font-face-format"
            | "font-face-name"
            | "font-face-src"
            | "font-face-uri"
            | "g"
            | "glyph"
            | "glyphref"
            | "hatch"
            | "hatchpath"
            | "hkern"
            | "image"
            | "line"
            | "lineargradient"
            | "marker"
            | "mask"
            | "mesh"
            | "meshgradient"
            | "meshpatch"
            | "meshrow"
            | "metadata"
            | "missing-glyph"
            | "mpath"
            | "path"
            | "pattern"
            | "polygon"
            | "polyline"
            | "radialgradient"
            | "rect"
            | "solidcolor"
            | "stop"
            | "style"
            | "svg"
            | "switch"
            | "symbol"
            | "text"
            | "textpath"
            | "title"
            | "tref"
            | "tspan"
            | "use"
            | "view"
            | "vkern"
    )
}

fn svg_tag_case_map(lower: &str) -> Option<&'static str> {
    Some(match lower {
        "altglyph" => "altGlyph",
        "altglyphdef" => "altGlyphDef",
        "altglyphitem" => "altGlyphItem",
        "animatecolor" => "animateColor",
        "animatemotion" => "animateMotion",
        "animatetransform" => "animateTransform",
        "clippath" => "clipPath",
        "feblend" => "feBlend",
        "fecolormatrix" => "feColorMatrix",
        "fecomponenttransfer" => "feComponentTransfer",
        "fecomposite" => "feComposite",
        "feconvolvematrix" => "feConvolveMatrix",
        "fediffuselighting" => "feDiffuseLighting",
        "fedisplacementmap" => "feDisplacementMap",
        "fedistantlight" => "feDistantLight",
        "fedropshadow" => "feDropShadow",
        "feflood" => "feFlood",
        "fefunca" => "feFuncA",
        "fefuncb" => "feFuncB",
        "fefuncg" => "feFuncG",
        "fefuncr" => "feFuncR",
        "fegaussianblur" => "feGaussianBlur",
        "feimage" => "feImage",
        "femerge" => "feMerge",
        "femergenode" => "feMergeNode",
        "femorphology" => "feMorphology",
        "feoffset" => "feOffset",
        "fepointlight" => "fePointLight",
        "fespecularlighting" => "feSpecularLighting",
        "fespotlight" => "feSpotLight",
        "fetile" => "feTile",
        "feturbulence" => "feTurbulence",
        "foreignobject" => "foreignObject",
        "glyphref" => "glyphRef",
        "lineargradient" => "linearGradient",
        "radialgradient" => "radialGradient",
        "textpath" => "textPath",
        _ => return None,
    })
}

fn svg_tag_canonical_extra(lower: &str) -> Option<&'static str> {
    Some(match lower {
        "meshgradient" => "meshGradient",
        "meshgradienttransform" => "meshGradientTransform",
        "meshpatch" => "meshPatch",
        "meshrow" => "meshRow",
        "solidcolor" => "solidColor",
        "hatchpath" => "hatchPath",
        _ => return None,
    })
}

fn canonical_tag(lower: &str) -> String {
    if let Some(extra) = svg_tag_canonical_extra(lower) {
        return extra.to_string();
    }
    if let Some(mapped) = svg_tag_case_map(lower) {
        return mapped.to_string();
    }
    lower.to_string()
}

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

fn canonical_attr_name(raw: &str) -> String {
    let lower = js_to_lower(raw);
    if let Some(mapped) = svg_attr_case_map(&lower) {
        mapped.to_string()
    } else {
        lower
    }
}

fn is_xml_attr_name(s: &str) -> bool {
    crate::text::is_xml_attr_name(s)
}

#[derive(Clone, Debug)]
struct AttrVal {
    name: String,
    value: String,
}

struct AttrMap {
    order: Vec<(String, AttrVal)>,
    index: HashMap<String, usize>,
}

impl AttrMap {
    fn new() -> Self {
        AttrMap {
            order: Vec::new(),
            index: HashMap::new(),
        }
    }

    fn get(&self, key: &str) -> Option<&AttrVal> {
        self.index.get(key).map(|i| &self.order[*i].1)
    }

    fn has(&self, key: &str) -> bool {
        self.index.contains_key(key)
    }

    fn insert_if_absent(&mut self, key: &str, name: &str, value: &str) {
        if self.index.contains_key(key) {
            return;
        }
        self.index.insert(key.to_string(), self.order.len());
        self.order.push((
            key.to_string(),
            AttrVal {
                name: name.to_string(),
                value: value.to_string(),
            },
        ));
    }

    fn set(&mut self, key: &str, name: &str, value: &str) {
        if let Some(i) = self.index.get(key).copied() {
            self.order[i].1 = AttrVal {
                name: name.to_string(),
                value: value.to_string(),
            };
        } else {
            self.index.insert(key.to_string(), self.order.len());
            self.order.push((
                key.to_string(),
                AttrVal {
                    name: name.to_string(),
                    value: value.to_string(),
                },
            ));
        }
    }

    fn set_value(&mut self, key: &str, value: &str) {
        if let Some(i) = self.index.get(key).copied() {
            self.order[i].1.value = value.to_string();
        }
    }

    fn remove(&mut self, key: &str) {
        if let Some(i) = self.index.remove(key) {
            self.order.remove(i);
            for idx in self.index.values_mut() {
                if *idx > i {
                    *idx -= 1;
                }
            }
        }
    }

    fn iter(&self) -> impl Iterator<Item = &(String, AttrVal)> {
        self.order.iter()
    }
}

struct OrderedMap {
    order: Vec<(String, String)>,
    index: HashMap<String, usize>,
}

impl OrderedMap {
    fn new() -> Self {
        OrderedMap {
            order: Vec::new(),
            index: HashMap::new(),
        }
    }

    fn has(&self, key: &str) -> bool {
        self.index.contains_key(key)
    }

    fn get(&self, key: &str) -> Option<&str> {
        self.index.get(key).map(|i| self.order[*i].1.as_str())
    }

    fn set(&mut self, key: &str, value: &str) {
        if let Some(i) = self.index.get(key).copied() {
            self.order[i].1 = value.to_string();
        } else {
            self.index.insert(key.to_string(), self.order.len());
            self.order.push((key.to_string(), value.to_string()));
        }
    }

    fn is_empty(&self) -> bool {
        self.order.is_empty()
    }

    fn iter(&self) -> impl Iterator<Item = &(String, String)> {
        self.order.iter()
    }
}

#[derive(Clone, Debug)]
struct Decl {
    prop: String,
    value: String,
    important: bool,
}

struct DeclIndex {
    winners: HashMap<String, usize>,
    last_value: HashMap<String, String>,
    has_custom: bool,
}

fn build_decl_index(decls: &[Decl]) -> DeclIndex {
    let mut winners: HashMap<String, usize> = HashMap::new();
    let mut last_value: HashMap<String, String> = HashMap::new();
    for (i, d) in decls.iter().enumerate() {
        let lower = js_to_lower(&d.prop);
        last_value.insert(lower.clone(), d.value.clone());
        match winners.get(&lower).copied() {
            None => {
                winners.insert(lower, i);
            }
            Some(best) => {
                let best_important = decls[best].important;
                if (d.important && !best_important) || d.important == best_important {
                    winners.insert(lower, i);
                }
            }
        }
    }
    let has_custom = last_value.keys().any(|k| k.starts_with("--"));
    DeclIndex {
        winners,
        last_value,
        has_custom,
    }
}

fn winner_value<'a>(index: &DeclIndex, decls: &'a [Decl], prop_lower: &str) -> Option<&'a str> {
    index.winners.get(prop_lower).map(|i| decls[*i].value.as_str())
}

fn normalize_style_prop(prop: &str) -> String {
    let p = js_trim(prop);
    if p.starts_with("--") {
        return p.to_string();
    }
    let mut out = String::new();
    for c in p.chars() {
        if c.is_ascii_uppercase() {
            out.push('-');
            out.push(c.to_ascii_lowercase());
        } else {
            out.push(c);
        }
    }
    js_to_lower(&out)
}

fn index_of_top_colon(chars: &[char]) -> i64 {
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if let Some(q) = quote {
            if ch == '\\' {
                i += 1;
            } else if ch == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            i += 1;
            continue;
        }
        if ch == '(' {
            depth += 1;
        } else if ch == ')' {
            depth = std::cmp::max(0, depth - 1);
        } else if ch == ':' && depth == 0 {
            return i as i64;
        }
        i += 1;
    }
    -1
}

fn flush_decl(cur: &mut Vec<char>, out: &mut Vec<Decl>) {
    let chunk: Vec<char> = std::mem::take(cur);
    let idx = index_of_top_colon(&chunk);
    if idx <= 0 {
        return;
    }
    let idx = idx as usize;
    let prop_raw: String = chunk[..idx].iter().collect();
    let prop = js_trim(&prop_raw).to_string();
    let val_raw: String = chunk[idx + 1..].iter().collect();
    let mut value = js_trim(&val_raw).to_string();
    if prop.is_empty() || value.is_empty() {
        return;
    }
    let mut important = false;
    let vchars: Vec<char> = value.chars().collect();
    if let Some(start) = important_suffix_start(&vchars) {
        important = true;
        let trimmed: String = vchars[..start].iter().collect();
        value = js_trim(&trimmed).to_string();
        if value.is_empty() {
            return;
        }
    }
    out.push(Decl {
        prop: normalize_style_prop(&prop),
        value,
        important,
    });
}

fn parse_style_decls(text: &str) -> Vec<Decl> {
    let mut out = Vec::new();
    if text.is_empty() {
        return out;
    }
    let clean = strip_css_comments(&xml_safe_text(text));
    let chars: Vec<char> = clean.chars().collect();
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    let mut cur: Vec<char> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if let Some(q) = quote {
            cur.push(ch);
            if ch == '\\' && i + 1 < chars.len() {
                cur.push(chars[i + 1]);
                i += 2;
                continue;
            }
            if ch == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            cur.push(ch);
            i += 1;
            continue;
        }
        if ch == '(' {
            depth += 1;
        } else if ch == ')' {
            depth = std::cmp::max(0, depth - 1);
        }
        if ch == ';' && depth == 0 {
            flush_decl(&mut cur, &mut out);
            i += 1;
            continue;
        }
        cur.push(ch);
        i += 1;
    }
    flush_decl(&mut cur, &mut out);
    out
}

fn sanitize_style_decls(raw_decls: &[Decl]) -> Vec<Decl> {
    let mut out = Vec::new();
    for d in raw_decls {
        let prop = js_to_lower(&d.prop);
        if !crate::text::is_css_prop_name(&prop) {
            continue;
        }
        if matches!(prop.as_str(), "behavior" | "-moz-binding" | "binding") {
            continue;
        }
        let value = if is_paint_server_prop(&prop) {
            sanitize_paint_server_value(&d.value, sanitize_css_declaration_value)
        } else {
            sanitize_css_declaration_value(&d.value)
        };
        if let Some(value) = value {
            out.push(Decl {
                prop: d.prop.clone(),
                value,
                important: d.important,
            });
        }
    }
    out
}

fn format_decls(decls: &[Decl]) -> String {
    decls
        .iter()
        .map(|d| {
            format!(
                "{}: {}{}",
                d.prop,
                d.value,
                if d.important { " !important" } else { "" }
            )
        })
        .collect::<Vec<_>>()
        .join("; ")
}

fn collect_inline_decls(doc: &Svg1Doc, node: &Svg1Node) -> Vec<Decl> {
    // Duck-typed JS nodes read the exact `style` key (`_attrs.get('style')`);
    // real VElement attributes are canonicalized to lowercase on store, so
    // the exact key is the only inline-style channel.
    for a in doc.node_attrs(node) {
        let name = doc.string(a.name_string_id).unwrap_or("");
        if name == "style" {
            let value = doc.string(a.value_string_id).unwrap_or("");
            return parse_style_decls(value);
        }
    }
    Vec::new()
}

struct Resolved {
    props: HashMap<&'static str, String>,
}

fn build_resolved(doc: &Svg1Doc, node: &Svg1Node) -> Option<Resolved> {
    let mut kebab: HashMap<&'static str, String> = HashMap::new();
    let mut camel: HashMap<&'static str, String> = HashMap::new();
    for s in doc.node_styles(node) {
        let prop = doc.string(s.property_string_id).unwrap_or("");
        let value = doc.string(s.value_string_id).unwrap_or("");
        if prop.starts_with("--") {
            continue;
        }
        if let Some(known) = PRESENTATION_PLUS_EXTRA_PROPS.iter().find(|p| **p == prop) {
            kebab.insert(known, value.to_string());
            continue;
        }
        if let Some(pos) = presentation_camel_names_ref()
            .iter()
            .position(|c| c.as_str() == prop)
        {
            camel.insert(PRESENTATION_PLUS_EXTRA_PROPS[pos], value.to_string());
        }
    }
    let mut props: HashMap<&'static str, String> = HashMap::new();
    for &prop in PRESENTATION_PLUS_EXTRA_PROPS.iter() {
        let raw = kebab.get(prop).or_else(|| camel.get(prop));
        if let Some(v) = raw {
            let t = js_trim(v);
            if !t.is_empty() {
                props.insert(prop, t.to_string());
            }
        }
    }
    if props.is_empty() {
        None
    } else {
        Some(Resolved { props })
    }
}

fn node_custom_props(doc: &Svg1Doc, node: &Svg1Node) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for c in doc.node_customs(node) {
        let name = doc.string(c.name_string_id).unwrap_or("").to_string();
        let value = doc.string(c.value_string_id).unwrap_or("").to_string();
        out.push((name, value));
    }
    for s in doc.node_styles(node) {
        let prop = doc.string(s.property_string_id).unwrap_or("");
        if prop.starts_with("--") {
            let value = doc.string(s.value_string_id).unwrap_or("").to_string();
            out.push((prop.to_string(), value));
        }
    }
    out
}

/// `PRESENTATION_CAMEL_NAMES` derived from `kebabToCamel`.
struct CamelNames([String; 50]);

fn presentation_camel_names() -> &'static CamelNames {
    use std::sync::OnceLock;
    static NAMES: OnceLock<CamelNames> = OnceLock::new();
    NAMES.get_or_init(|| {
        let mut out: Vec<String> = Vec::with_capacity(50);
        for p in PRESENTATION_PLUS_EXTRA_PROPS.iter() {
            out.push(kebab_to_camel(p));
        }
        let arr: [String; 50] = out.try_into().unwrap();
        CamelNames(arr)
    })
}

// `PRESENTATION_CAMEL_NAMES` is accessed through this function so the list
// stays in lockstep with PRESENTATION_PLUS_EXTRA_PROPS.
fn presentation_camel_names_ref() -> &'static [String; 50] {
    &presentation_camel_names().0
}

fn raw_attr_value(doc: &Svg1Doc, node: &Svg1Node, lower_name: &str) -> Option<String> {
    for a in doc.node_attrs(node) {
        let name = doc.string(a.name_string_id).unwrap_or("");
        if js_to_lower(name) == lower_name {
            return Some(doc.string(a.value_string_id).unwrap_or("").to_string());
        }
    }
    None
}

fn node_attr_value(doc: &Svg1Doc, node: &Svg1Node, lower_name: &str) -> Option<String> {
    for a in doc.node_attrs(node) {
        let name = doc.string(a.name_string_id).unwrap_or("");
        if name == lower_name {
            return Some(xml_safe_text(doc.string(a.value_string_id).unwrap_or("")));
        }
    }
    for a in doc.node_attrs(node) {
        let name = doc.string(a.name_string_id).unwrap_or("");
        if js_to_lower(name) == lower_name {
            return Some(xml_safe_text(doc.string(a.value_string_id).unwrap_or("")));
        }
    }
    None
}

fn build_attr_map(doc: &Svg1Doc, node: &Svg1Node) -> (AttrMap, bool) {
    let mut map = AttrMap::new();
    let mut uses_xlink = false;
    for a in doc.node_attrs(node) {
        let raw = doc.string(a.name_string_id).unwrap_or("");
        if !is_xml_attr_name(raw) {
            continue;
        }
        let name = canonical_attr_name(raw);
        if !is_xml_attr_name(&name) {
            continue;
        }
        let lower = js_to_lower(&name);
        if lower == "style" {
            continue;
        }
        if lower == "xmlns" || lower.starts_with("xmlns:") {
            continue;
        }
        if lower == "xml:base" {
            continue;
        }
        let local = if let Some(pos) = lower.rfind(':') {
            &lower[pos + 1..]
        } else {
            &lower
        };
        if local.starts_with("on") {
            continue;
        }
        if let Some(pos) = lower.find(':') {
            let prefix = &lower[..pos];
            if prefix == "xlink" {
                if lower != "xlink:href" {
                    continue;
                }
            } else if prefix == "xml" {
                if !matches!(lower.as_str(), "xml:lang" | "xml:space" | "xml:id") {
                    continue;
                }
            } else {
                continue;
            }
        }
        let raw_value = doc.string(a.value_string_id).unwrap_or("");
        let mut value = xml_safe_text(raw_value);
        if is_paint_server_prop(&lower) && sanitize_css_paint_value(&value).is_none() {
            if let Some(recovered) = recover_paint_server_fallback(&value) {
                value = recovered;
            }
        }
        if !is_safe_attr_value_clean(&lower, &value) {
            continue;
        }
        if map.has(&lower) {
            continue;
        }
        if lower == "xlink:href" {
            uses_xlink = true;
        }
        map.insert_if_absent(&lower, &name, &value);
    }
    (map, uses_xlink)
}

fn normalize_color_candidate(v: Option<&str>) -> Option<String> {
    let v = v?;
    let s = js_trim(v);
    if s.is_empty() {
        return None;
    }
    let l = js_to_lower(s);
    if matches!(l.as_str(), "inherit" | "unset" | "currentcolor") {
        return Some(l);
    }
    if l == "initial" {
        return Some("initial".to_string());
    }
    sanitize_css_paint_value(s)
}

fn resolve_vars_in(value: &str, scope: Option<&HashMap<String, String>>) -> String {
    if has_var_token(value) {
        let mut active = Vec::new();
        crate::css::resolve_var_tokens(value, scope, 0, &mut active, false)
    } else {
        value.to_string()
    }
}

fn resolve_opacity_vars_in(value: &str, scope: Option<&HashMap<String, String>>) -> String {
    if has_var_token(value) {
        let mut active = Vec::new();
        crate::css::resolve_var_tokens(value, scope, 0, &mut active, true)
    } else {
        value.to_string()
    }
}

fn bake_paint_channel(
    prop: &str,
    value: &str,
    split_resolved_alpha: bool,
    effective_color: &str,
    synthetic: &mut HashMap<&'static str, f64>,
) -> String {
    let src = value;
    if !is_paint_alpha_prop(prop) {
        return bake_current_color(src, effective_color);
    }
    let baked = bake_current_color(src, effective_color);
    let from_current_color = contains_ci(src, "currentcolor") && baked != src;
    if !from_current_color && !split_resolved_alpha {
        return baked;
    }
    if let Some((opaque, alpha)) = split_opaque_paint_color(&baked) {
        let key: &'static str = match prop {
            "fill" => "fill",
            "stroke" => "stroke",
            "stop-color" => "stop-color",
            "flood-color" => "flood-color",
            _ => return baked,
        };
        synthetic.insert(key, alpha);
        return opaque;
    }
    baked
}

fn inline_supplies_paint_value(
    decl_index: &DeclIndex,
    decls: &[Decl],
    prop: &str,
    resolved_value: &str,
) -> bool {
    let Some(winner) = winner_value(decl_index, decls, prop) else {
        return false;
    };
    let a = js_trim(winner);
    let b = js_trim(resolved_value);
    if a == b {
        return true;
    }
    js_to_lower(a) == "currentcolor" && js_to_lower(b) == "currentcolor"
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct ViewBox {
    min_x: f64,
    min_y: f64,
    width: f64,
    height: f64,
}

fn split_length_prefix(t: &str) -> Option<(&str, &str)> {
    let b = t.as_bytes();
    let mut i = 0;
    let mut digits = 0;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
        digits += 1;
    }
    if i < b.len() && b[i] == b'.' {
        i += 1;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
            digits += 1;
        }
    }
    if digits == 0 {
        return None;
    }
    Some((&t[..i], &t[i..]))
}

fn parse_view_box(raw: Option<&str>) -> Option<ViewBox> {
    let raw = raw?;
    let t = js_trim(raw);
    let tokens: Vec<&str> = t
        .split(|c: char| is_js_space(c) || c == ',')
        .filter(|s| !s.is_empty())
        .collect();
    if tokens.len() != 4 {
        return None;
    }
    let nums: Vec<f64> = tokens.iter().map(|s| js_number_strict(s)).collect();
    if nums.iter().any(|n| !n.is_finite()) {
        return None;
    }
    if !(nums[2] > 0.0) || !(nums[3] > 0.0) {
        return None;
    }
    Some(ViewBox {
        min_x: nums[0],
        min_y: nums[1],
        width: nums[2],
        height: nums[3],
    })
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum AlignX {
    Min,
    Mid,
    Max,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum AlignY {
    Min,
    Mid,
    Max,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum MeetOrSlice {
    Meet,
    Slice,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Par {
    None,
    Align {
        align_x: AlignX,
        align_y: AlignY,
        meet_or_slice: MeetOrSlice,
    },
}

fn parse_preserve_aspect_ratio(raw: Option<&str>) -> Option<Par> {
    let raw = raw?;
    let tokens: Vec<&str> = raw
        .split(is_js_space)
        .filter(|s| !s.is_empty())
        .collect();
    if tokens.is_empty() {
        return None;
    }
    let mut i = 0;
    if tokens[0] == "defer" {
        i += 1;
    }
    if i >= tokens.len() {
        return None;
    }
    if tokens[i] == "none" {
        return if i == tokens.len() - 1 {
            Some(Par::None)
        } else {
            None
        };
    }
    let align = tokens[i];
    let align_chars: Vec<char> = align.chars().collect();
    if align_chars.len() != 8 {
        return None;
    }
    let x: String = align_chars[..4].iter().collect();
    let y: String = align_chars[4..].iter().collect();
    let align_x = match x.as_str() {
        "xMin" => AlignX::Min,
        "xMid" => AlignX::Mid,
        "xMax" => AlignX::Max,
        _ => return None,
    };
    let align_y = match y.as_str() {
        "YMin" => AlignY::Min,
        "YMid" => AlignY::Mid,
        "YMax" => AlignY::Max,
        _ => return None,
    };
    let mut meet_or_slice = MeetOrSlice::Meet;
    if tokens.len() > i + 1 {
        if tokens.len() != i + 2 {
            return None;
        }
        match tokens[i + 1] {
            "meet" => meet_or_slice = MeetOrSlice::Meet,
            "slice" => meet_or_slice = MeetOrSlice::Slice,
            _ => return None,
        }
    }
    Some(Par::Align {
        align_x,
        align_y,
        meet_or_slice,
    })
}

fn par_align_offset_x(align: AlignX, viewport_size: f64, view_box_size: f64) -> f64 {
    let free = viewport_size - view_box_size;
    match align {
        AlignX::Min => 0.0,
        AlignX::Max => free,
        AlignX::Mid => free / 2.0,
    }
}

fn par_align_offset_y(align: AlignY, viewport_size: f64, view_box_size: f64) -> f64 {
    let free = viewport_size - view_box_size;
    match align {
        AlignY::Min => 0.0,
        AlignY::Max => free,
        AlignY::Mid => free / 2.0,
    }
}

fn viewport_transform(vw: f64, vh: f64, vb: &ViewBox, par: Option<&Par>) -> Option<[f64; 6]> {
    if !(vw > 0.0) || !(vh > 0.0) || !vw.is_finite() || !vh.is_finite() {
        return None;
    }
    if !(vb.width > 0.0)
        || !(vb.height > 0.0)
        || !vb.width.is_finite()
        || !vb.height.is_finite()
        || !vb.min_x.is_finite()
        || !vb.min_y.is_finite()
    {
        return None;
    }
    if matches!(par, Some(Par::None)) {
        let sx = vw / vb.width;
        let sy = vh / vb.height;
        let m = [sx, 0.0, 0.0, sy, -vb.min_x * sx, -vb.min_y * sy];
        return if m.iter().all(|n| n.is_finite()) {
            Some(m)
        } else {
            None
        };
    }
    let sx = vw / vb.width;
    let sy = vh / vb.height;
    let slice = matches!(
        par,
        Some(Par::Align {
            meet_or_slice: MeetOrSlice::Slice,
            ..
        })
    );
    let s = if slice {
        f64::max(sx, sy)
    } else {
        f64::min(sx, sy)
    };
    if !(s > 0.0) || !s.is_finite() {
        return None;
    }
    let scaled_w = vb.width * s;
    let scaled_h = vb.height * s;
    let (align_x, align_y) = match par {
        Some(Par::Align { align_x, align_y, .. }) => (*align_x, *align_y),
        _ => (AlignX::Mid, AlignY::Mid),
    };
    let e = par_align_offset_x(align_x, vw, scaled_w) - vb.min_x * s;
    let f = par_align_offset_y(align_y, vh, scaled_h) - vb.min_y * s;
    let m = [s, 0.0, 0.0, s, e, f];
    if m.iter().all(|n| n.is_finite()) {
        Some(m)
    } else {
        None
    }
}

fn parse_svg_length_attr(value: Option<&str>) -> Option<f64> {
    let v = value?;
    let t = js_trim(v);
    let (num, rest) = split_length_prefix(t)?;
    if !rest.is_empty() && rest != "px" {
        return None;
    }
    let n = js_number_strict(num);
    if n.is_finite() && n > 0.0 {
        Some(n)
    } else {
        None
    }
}

fn parse_pct_len(t: &str) -> Option<f64> {
    let (num, rest) = split_length_prefix(t)?;
    if rest != "%" {
        return None;
    }
    let n = js_number_strict(num);
    if n.is_finite() {
        Some(n)
    } else {
        None
    }
}

fn parse_len(raw: Option<&str>, parent_size: Option<f64>) -> Option<f64> {
    let raw = raw?;
    let t = js_trim(raw);
    if let Some(n) = parse_pct_len(t) {
        let p = parent_size?;
        if !(p > 0.0) || !n.is_finite() || !p.is_finite() {
            return None;
        }
        let v = (n / 100.0) * p;
        return if v.is_finite() { Some(v) } else { None };
    }
    let (num, rest) = split_length_prefix(t)?;
    if !rest.is_empty() && rest != "px" {
        return None;
    }
    let n = js_number_strict(num);
    if n.is_finite() && n > 0.0 {
        Some(n)
    } else {
        None
    }
}

fn parse_len_or_zero_pct(raw: Option<&str>, parent_size: Option<f64>) -> Option<f64> {
    if let Some(r) = raw {
        if js_trim(r) == "0%" {
            return Some(0.0);
        }
    }
    parse_len(raw, parent_size)
}

fn resolve_nested_viewport(
    doc: &Svg1Doc,
    node: &Svg1Node,
    parent_w: f64,
    parent_h: f64,
) -> (Option<f64>, Option<f64>) {
    let raw_w = raw_attr_value(doc, node, "width");
    let raw_h = raw_attr_value(doc, node, "height");
    let mut w = parse_len_or_zero_pct(raw_w.as_deref(), Some(parent_w));
    let mut h = parse_len_or_zero_pct(raw_h.as_deref(), Some(parent_h));
    if w.is_none() || h.is_none() {
        return (w, h);
    }
    let vb = parse_view_box(raw_attr_value(doc, node, "viewbox").as_deref());
    if let Some(vb) = vb {
        if w.is_some() && h.is_none() {
            h = Some(w.unwrap() * vb.height / vb.width);
        } else if h.is_some() && w.is_none() {
            w = Some(h.unwrap() * vb.width / vb.height);
        }
    }
    let filter = |v: Option<f64>| -> Option<f64> {
        v.filter(|x| x.is_finite() && *x >= 0.0)
    };
    (filter(w), filter(h))
}

pub fn fmt_matrix_num(n: f64) -> String {
    if !n.is_finite() {
        return "0".to_string();
    }
    if n.abs() < 1e-12 {
        return "0".to_string();
    }
    let rounded = js_round(n * 1e6) / 1e6;
    js_number_to_string(rounded)
}

fn matrix_transform_attr(m: &[f64; 6]) -> String {
    format!(
        "matrix({} {} {} {} {} {})",
        fmt_matrix_num(m[0]),
        fmt_matrix_num(m[1]),
        fmt_matrix_num(m[2]),
        fmt_matrix_num(m[3]),
        fmt_matrix_num(m[4]),
        fmt_matrix_num(m[5])
    )
}

#[derive(Debug, Clone, Copy)]
struct PaintStateEntry {
    alpha: Option<f64>,
    css_opacity: f64,
}

struct Ctx {
    width: Option<String>,
    height: Option<String>,
    color: Option<String>,
    override_color: Option<String>,
    uses_xlink: bool,
    derived_width: Option<String>,
    derived_height: Option<String>,
    var_scope: Option<std::rc::Rc<HashMap<String, String>>>,
    paint_state: HashMap<&'static str, PaintStateEntry>,
    viewport_size: Option<(f64, f64)>,
}

struct NestedViewport {
    width: f64,
    height: f64,
    matrix: [f64; 6],
}

fn apply_root_dim(
    attrs: &mut AttrMap,
    name: &str,
    opt_value: Option<&str>,
    derived_value: Option<&str>,
) {
    let existing = attrs.has(name);
    if let Some(v) = opt_value {
        if existing {
            attrs.set_value(name, v);
        } else {
            attrs.set(name, name, v);
        }
    } else if !existing {
        if let Some(d) = derived_value {
            attrs.set(name, name, d);
        }
    }
}

fn derive_dims(doc: &Svg1Doc) -> (Option<String>, Option<String>) {
    let vb = parse_view_box(node_attr_value(doc, &doc.nodes[0], "viewbox").as_deref());
    match vb {
        Some(vb) => (Some(fmt_dim(vb.width)), Some(fmt_dim(vb.height))),
        None => (None, None),
    }
}

fn derive_viewport_size(
    width: &Option<String>,
    height: &Option<String>,
    derived_width: &Option<String>,
    derived_height: &Option<String>,
) -> Option<(f64, f64)> {
    let w = match width {
        Some(s) => js_number_strict(s),
        None => match derived_width {
            Some(s) => js_number_strict(s),
            None => return None,
        },
    };
    let h = match height {
        Some(s) => js_number_strict(s),
        None => match derived_height {
            Some(s) => js_number_strict(s),
            None => return None,
        },
    };
    if w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0 {
        Some((w, h))
    } else {
        None
    }
}

fn dim_re_ok(t: &str) -> bool {
    let Some((_, rest)) = split_length_prefix(t) else {
        return false;
    };
    rest.is_empty() || rest == "px" || rest == "%"
}

fn normalize_dim_option(raw: &str, is_width: bool) -> Result<String, SerializeError> {
    let t = js_trim(raw);
    if dim_re_ok(t) {
        Ok(t.to_string())
    } else if is_width {
        Err(SerializeError::InvalidWidthOption)
    } else {
        Err(SerializeError::InvalidHeightOption)
    }
}

/// Validated `options` decoded from the SVG1 option string ids.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedOptions {
    pub width: Option<String>,
    pub height: Option<String>,
    pub color: Option<String>,
    pub override_color: Option<String>,
}

fn root_boot_scope(doc: &Svg1Doc) -> HashMap<String, String> {
    let mut scope: HashMap<String, String> = HashMap::new();
    if doc.nodes.is_empty() {
        return scope;
    }
    let root = &doc.nodes[0];
    for (k, v) in node_custom_props(doc, root) {
        scope.insert(k, v);
    }
    scope
}

fn resolve_option_color(
    raw: &str,
    scope: &HashMap<String, String>,
    override_color: bool,
) -> Result<String, SerializeError> {
    let make_err = |reason: &'static str| {
        if override_color {
            SerializeError::InvalidOverrideColorOption(reason)
        } else {
            SerializeError::InvalidColorOption(reason)
        }
    };
    let t = js_trim(raw);
    if t.is_empty() {
        return Err(make_err("empty"));
    }
    let resolved = if has_var_token(t) {
        let mut active = Vec::new();
        crate::css::resolve_var_tokens(t, Some(scope), 0, &mut active, true)
    } else {
        t.to_string()
    };
    if has_var_token(&resolved) {
        return Err(make_err("var"));
    }
    match sanitize_css_paint_value(&resolved) {
        Some(safe) => Ok(safe),
        None => Err(make_err("unsafe")),
    }
}

/// Validate the SVG1 option string ids the same way `serializeSvgNode`
/// validates `options.width/height/color/overrideColor` (errors map to
/// status codes 200..=203).
pub fn validate_options(doc: &Svg1Doc) -> Result<ValidatedOptions, SerializeError> {
    let width = match &doc.width {
        Some(raw) => Some(normalize_dim_option(raw, true)?),
        None => None,
    };
    let height = match &doc.height {
        Some(raw) => Some(normalize_dim_option(raw, false)?),
        None => None,
    };
    let scope = root_boot_scope(doc);
    let mut color: Option<String> = None;
    if let Some(raw) = &doc.color {
        let t = js_trim(raw);
        if !is_current_color_value(t) {
            color = Some(resolve_option_color(raw, &scope, false)?);
        }
    }
    let mut override_color: Option<String> = None;
    if let Some(raw) = &doc.override_color {
        let t = js_trim(raw);
        if is_current_color_value(t) {
            return Err(SerializeError::InvalidOverrideColorOption("currentcolor"));
        }
        override_color = Some(resolve_option_color(raw, &scope, true)?);
    }
    Ok(ValidatedOptions {
        width,
        height,
        color,
        override_color,
    })
}

/// Serialize the stored SVG1 snapshot to standalone UTF-8 SVG markup.
pub fn serialize_doc(doc: &Svg1Doc) -> Result<String, SerializeError> {
    let opts = validate_options(doc)?;
    let (derived_width, derived_height) = derive_dims(doc);
    let viewport_size =
        derive_viewport_size(&opts.width, &opts.height, &derived_width, &derived_height);
    let mut ctx = Ctx {
        width: opts.width.clone(),
        height: opts.height.clone(),
        color: opts.color.clone(),
        override_color: opts.override_color.clone(),
        uses_xlink: false,
        derived_width,
        derived_height,
        var_scope: None,
        paint_state: HashMap::new(),
        viewport_size,
    };
    let inherited_color = opts.color.clone().unwrap_or_else(|| DEFAULT_COLOR.to_string());
    let mut out = String::new();
    serialize_element(doc, 0, &mut ctx, &inherited_color, 0, true, &mut out)?;
    Ok(out)
}

fn serialize_element(
    doc: &Svg1Doc,
    row: usize,
    ctx: &mut Ctx,
    inherited_color: &str,
    depth: usize,
    is_root: bool,
    out: &mut String,
) -> Result<(), SerializeError> {
    let node = &doc.nodes[row];
    let lower = doc.string(node.tag_string_id).unwrap_or("");
    if is_drop_tag(lower) {
        return Ok(());
    }
    if depth > MAX_DEPTH {
        // Depth is validated at decode; kept as a defensive guard.
        return Ok(());
    }
    if !is_svg_local_name(lower) || !is_svg_element_allowlisted(lower) {
        return Ok(());
    }
    let tag = canonical_tag(lower);
    if lower == "style" {
        serialize_style_element(doc, node, ctx, &tag, out);
        return Ok(());
    }

    let raw_inline_decls = collect_inline_decls(doc, node);
    let resolved = build_resolved(doc, node);
    let inline_decls = sanitize_style_decls(&raw_inline_decls);
    let decl_index = build_decl_index(&inline_decls);
    let (mut attrs, uses_xlink) = build_attr_map(doc, node);
    if uses_xlink {
        ctx.uses_xlink = true;
    }
    let node_customs = node_custom_props(doc, node);

    // var() scope (M742): inherited -> node resolved customs -> own sanitized
    // inline custom declarations.
    let own_custom_decls: Vec<(String, String)> = if decl_index.has_custom {
        inline_decls
            .iter()
            .filter(|d| d.prop.starts_with("--"))
            .map(|d| (d.prop.clone(), d.value.clone()))
            .collect()
    } else {
        Vec::new()
    };
    let has_var_scope_inputs = !own_custom_decls.is_empty() || !node_customs.is_empty();
    let prev_var_scope_ctx = ctx.var_scope.clone();
    let mut var_scope: Option<std::rc::Rc<HashMap<String, String>>> = ctx.var_scope.clone();
    if has_var_scope_inputs {
        let mut map = match &var_scope {
            Some(rc) => (**rc).clone(),
            None => HashMap::new(),
        };
        for (k, v) in &node_customs {
            map.insert(k.clone(), v.clone());
        }
        for (k, v) in &own_custom_decls {
            map.insert(k.clone(), v.clone());
        }
        var_scope = Some(std::rc::Rc::new(map));
    }
    let scope: Option<&HashMap<String, String>> = var_scope.as_deref();

    let inline_color = decl_index.last_value.get("color").cloned();
    let attr_color = attrs.get("color").map(|e| e.value.clone());
    let root_override: Option<String> = if is_root {
        ctx.override_color.clone()
    } else {
        None
    };

    let mut effective_color = inherited_color.to_string();
    let color_from_resolver: Option<String> = resolved
        .as_ref()
        .and_then(|r| r.props.get("color"))
        .and_then(|v| normalize_color_candidate(Some(&resolve_vars_in(v, scope))));
    let mut own_color: Option<String> = if let Some(ro) = &root_override {
        normalize_color_candidate(Some(ro))
    } else {
        color_from_resolver.clone()
    };
    if root_override.is_none() {
        if own_color.is_none() {
            if let Some(ic) = &inline_color {
                own_color = normalize_color_candidate(Some(&resolve_vars_in(ic, scope)));
            }
        }
        if own_color.is_none() {
            if let Some(ac) = &attr_color {
                own_color = normalize_color_candidate(Some(&resolve_vars_in(ac, scope)));
            }
        }
    }
    if let Some(oc) = &own_color {
        match oc.as_str() {
            "inherit" | "unset" | "currentcolor" => effective_color = inherited_color.to_string(),
            "initial" => effective_color = DEFAULT_COLOR.to_string(),
            _ => effective_color = oc.clone(),
        }
    }

    let is_use_element = lower == "use";
    let use_shadow_color: Option<String> = if is_use_element
        && effective_color != inherited_color
        && !effective_color.is_empty()
        && effective_color != DEFAULT_COLOR
    {
        Some(effective_color.clone())
    } else if is_use_element && own_color.is_some() && effective_color != DEFAULT_COLOR {
        Some(effective_color.clone())
    } else {
        None
    };

    let mut synthetic_paint_alpha: HashMap<&'static str, f64> = HashMap::new();

    let mut overrides = OrderedMap::new();
    if let Some(res) = &resolved {
        for &prop in PRESENTATION_PLUS_EXTRA_PROPS.iter() {
            let Some(raw_v) = res.props.get(prop) else {
                continue;
            };
            let v: String;
            if is_opacity_prop(prop) {
                let sub = resolve_opacity_vars_in(raw_v, scope);
                let Some(n) = parse_opacity_value(&sub) else {
                    continue;
                };
                v = fmt_num(n);
            } else {
                let input = if is_strict_var_prop(prop) {
                    resolve_opacity_vars_in(raw_v, scope)
                } else {
                    resolve_vars_in(raw_v, scope)
                };
                let Some(safe) = sanitize_resolved_presentation_value(prop, &input) else {
                    continue;
                };
                if prop != "color"
                    && inline_supplies_paint_value(&decl_index, &inline_decls, prop, &safe)
                {
                    let skip = match attrs.get(prop) {
                        None => true,
                        Some(entry) => js_trim(&entry.value) == safe,
                    };
                    if skip {
                        continue;
                    }
                }
                v = if is_paint_alpha_prop(prop) {
                    bake_paint_channel(
                        prop,
                        &safe,
                        true,
                        &effective_color,
                        &mut synthetic_paint_alpha,
                    )
                } else {
                    bake_current_color(&safe, &effective_color)
                };
            }
            if v.is_empty() {
                continue;
            }
            overrides.set(prop, &v);
        }
    }
    if let Some(ro) = &root_override {
        overrides.set("color", &bake_current_color(ro, &effective_color));
    } else if let Some(usc) = &use_shadow_color {
        if !overrides.has("color")
            && !attrs.has("color")
            && !decl_index.last_value.contains_key("color")
        {
            overrides.set("color", &bake_current_color(usc, &effective_color));
        }
    }

    // M982: fold winning inline presentation declarations into stale authored
    // presentation attributes.
    for &prop in INLINE_ATTR_FOLD_PROPS.iter() {
        if prop == "color" || prop == "opacity" {
            continue;
        }
        if overrides.has(prop) {
            continue;
        }
        if !attrs.has(prop) {
            continue;
        }
        let Some(win_value) = winner_value(&decl_index, &inline_decls, prop) else {
            continue;
        };
        let raw_winner = js_trim(win_value).to_string();
        if is_wide_keyword(&raw_winner) {
            continue;
        }
        let mut strict_sub: Option<String> = None;
        let mut strict_concrete = false;
        if raw_winner.contains("var(") {
            let sub = js_trim(&resolve_opacity_vars_in(&raw_winner, scope)).to_string();
            if sub.contains("var(") {
                continue;
            }
            if sub != raw_winner {
                strict_concrete = true;
            }
            strict_sub = Some(sub);
        }
        if is_paint_server_prop(prop)
            && recover_paint_server_fallback(&raw_winner).is_some()
            && sanitize_css_paint_value(&raw_winner).is_none()
        {
            continue;
        }
        let is_strict_fold = is_strict_var_prop(prop) || is_opacity_prop(prop);
        let substituted = if is_strict_fold && strict_concrete {
            strict_sub.unwrap()
        } else {
            resolve_vars_in(&raw_winner, scope)
        };
        if substituted.contains("var(") {
            continue;
        }
        if is_wide_keyword(&substituted) {
            continue;
        }
        if contains_ci(&substituted, "currentcolor") {
            continue;
        }
        if is_opacity_prop(prop) {
            if parse_opacity_value(&substituted).is_none() {
                continue;
            }
        } else if is_strict_var_prop(prop) {
            if !is_valid_strict_fold_value(prop, &substituted) {
                continue;
            }
        }
        match sanitize_resolved_presentation_value(prop, &substituted) {
            Some(folded) => {
                let new_val = if is_opacity_prop(prop) {
                    fmt_num(parse_opacity_value(&substituted).unwrap())
                } else {
                    bake_paint_channel(
                        prop,
                        &folded,
                        false,
                        &effective_color,
                        &mut synthetic_paint_alpha,
                    )
                };
                attrs.set_value(prop, &new_val);
            }
            None => attrs.remove(prop),
        }
    }

    // M1007: omit non-root elements whose computed display is none or whose
    // effective opacity is 0. A plain-object resolveStyle has no cascade
    // provenance, so its `display: none` keeps the baked attribute instead of
    // deleting the element (matching the JS isResolverObject gate).
    if !is_root {
        let mut omit_for_display = false;
        if let Some(dv) = overrides.get("display") {
            if js_to_lower(dv) == "none" {
                // isResolverObject is false for plain-object/Map resolveStyle.
            }
        }
        if !omit_for_display && !overrides.has("display") {
            if let Some(win_value) = winner_value(&decl_index, &inline_decls, "display") {
                let raw = js_trim(win_value).to_string();
                if !is_wide_keyword(&raw) {
                    let substituted = js_trim(&resolve_vars_in(&raw, scope)).to_string();
                    if !contains_ci(&substituted, "var(")
                        && !is_wide_keyword(&substituted)
                        && js_to_lower(&substituted) == "none"
                    {
                        omit_for_display = true;
                    }
                }
            }
        }
        if omit_for_display {
            return Ok(());
        }
        let mut computed_opacity_value: Option<f64> = None;
        if let Some(ov) = overrides.get("opacity") {
            if let Some(parsed) = parse_opacity_value(ov) {
                computed_opacity_value = Some(parsed);
            }
        }
        if computed_opacity_value.is_none() {
            let opacity_winner = winner_value(&decl_index, &inline_decls, "opacity");
            let mut via_inline: Option<f64> = None;
            if let Some(wv) = opacity_winner {
                let raw = js_trim(wv).to_string();
                if !is_wide_keyword(&raw) {
                    via_inline =
                        parse_opacity_value(&resolve_opacity_vars_in(&raw, scope));
                }
            }
            if let Some(v) = via_inline {
                computed_opacity_value = Some(v);
            } else if let Some(attr_entry) = attrs.get("opacity") {
                if let Some(parsed_attr) =
                    parse_opacity_value(&resolve_opacity_vars_in(&attr_entry.value, scope))
                {
                    computed_opacity_value = Some(parsed_attr);
                }
            }
        }
        if computed_opacity_value == Some(0.0) {
            return Ok(());
        }
    }

    let mut final_inline_decls: Vec<Decl> = inline_decls.clone();
    if !overrides.is_empty() {
        final_inline_decls.retain(|d| !overrides.has(&js_to_lower(&d.prop)));
    }
    let mapped: Vec<Option<Decl>> = final_inline_decls
        .into_iter()
        .map(|d| {
            let prop_lower = js_to_lower(&d.prop);
            if is_bake_prop(&prop_lower) {
                let safe_inline = sanitize_resolved_presentation_value(
                    &prop_lower,
                    &resolve_vars_in(&d.value, scope),
                );
                return match safe_inline {
                    None => None,
                    Some(safe_inline) => Some(Decl {
                        prop: d.prop,
                        value: bake_paint_channel(
                            &prop_lower,
                            &safe_inline,
                            false,
                            &effective_color,
                            &mut synthetic_paint_alpha,
                        ),
                        important: d.important,
                    }),
                };
            }
            if is_opacity_prop(&prop_lower) && contains_ci(&d.value, "var(") {
                let sub = resolve_opacity_vars_in(&d.value, scope);
                if let Some(n) = parse_opacity_value(&sub) {
                    return Some(Decl {
                        prop: d.prop,
                        value: fmt_num(n),
                        important: d.important,
                    });
                }
                if contains_ci(&sub, "var(") && sanitize_css_declaration_value(&sub).is_some() {
                    return Some(Decl {
                        prop: d.prop,
                        value: sub,
                        important: d.important,
                    });
                }
                return None;
            }
            if is_strict_var_prop(&prop_lower) && contains_ci(&d.value, "var(") {
                let sub = resolve_opacity_vars_in(&d.value, scope);
                if sub != d.value && sanitize_css_declaration_value(&sub).is_some() {
                    return Some(Decl {
                        prop: d.prop,
                        value: js_trim(&sub).to_string(),
                        important: d.important,
                    });
                }
                if sanitize_css_declaration_value(&sub).is_none() {
                    return None;
                }
                return Some(Decl {
                    prop: d.prop,
                    value: sub,
                    important: d.important,
                });
            }
            Some(d)
        })
        .collect();
    let mut final_inline_decls: Vec<Decl> = mapped.into_iter().flatten().collect();
    let final_decl_index = build_decl_index(&final_inline_decls);

    for &prop in BAKE_PROPS.iter() {
        if overrides.has(prop) {
            continue;
        }
        let Some(entry_value) = attrs.get(prop).map(|e| e.value.clone()) else {
            continue;
        };
        let safe_attr = sanitize_resolved_presentation_value(prop, &resolve_vars_in(&entry_value, scope));
        match safe_attr {
            None => attrs.remove(prop),
            Some(safe_attr) => {
                let nv = bake_paint_channel(
                    prop,
                    &safe_attr,
                    false,
                    &effective_color,
                    &mut synthetic_paint_alpha,
                );
                attrs.set_value(prop, &nv);
            }
        }
    }
    for &prop in OPACITY_PROPS.iter() {
        if overrides.has(prop) {
            continue;
        }
        let Some(entry_value) = attrs.get(prop).map(|e| e.value.clone()) else {
            continue;
        };
        if !contains_ci(&entry_value, "var(") {
            continue;
        }
        let sub = resolve_opacity_vars_in(&entry_value, scope);
        if let Some(n) = parse_opacity_value(&sub) {
            attrs.set_value(prop, &fmt_num(n));
        } else if !contains_ci(&sub, "var(") || sanitize_css_paint_value(&sub).is_none() {
            attrs.remove(prop);
        } else {
            attrs.set_value(prop, &sub);
        }
    }
    for &prop in STRICT_VAR_PROPS.iter() {
        if overrides.has(prop) {
            continue;
        }
        let Some(entry_value) = attrs.get(prop).map(|e| e.value.clone()) else {
            continue;
        };
        if !contains_ci(&entry_value, "var(") {
            continue;
        }
        let sub = resolve_opacity_vars_in(&entry_value, scope);
        if sub != entry_value && sanitize_css_paint_value(&sub).is_some() {
            attrs.set_value(prop, js_trim(&sub));
        } else if sanitize_css_paint_value(&sub).is_none() {
            attrs.remove(prop);
        } else {
            attrs.set_value(prop, &sub);
        }
    }

    // M1393 paint-alpha fold into the paired *-opacity channel.
    let prev_paint_state_ctx = ctx.paint_state.clone();
    let mut next_paint_state: HashMap<&'static str, PaintStateEntry> = HashMap::new();
    for &paint_prop in PAINT_ALPHA_PAIRS.iter() {
        let opacity_prop = paint_alpha_opacity_prop(paint_prop);
        let prev_entry = prev_paint_state_ctx.get(paint_prop).copied();
        let prev_alpha: Option<f64> = prev_entry.and_then(|e| e.alpha);
        let prev_css_opacity = prev_entry.map(|e| e.css_opacity).unwrap_or(1.0);
        let has_synthetic = synthetic_paint_alpha.get(paint_prop).copied();
        let inline_paint = final_decl_index.winners.get(paint_prop).copied();
        let own_paint = overrides.has(paint_prop) || inline_paint.is_some() || attrs.has(paint_prop);
        let override_opacity = overrides.get(opacity_prop).and_then(parse_opacity_value);
        let inline_opacity_idx = final_decl_index.winners.get(opacity_prop).copied();
        let inline_opacity_value = inline_opacity_idx
            .and_then(|i| parse_opacity_value(&final_inline_decls[i].value));
        let attr_opacity = attrs
            .get(opacity_prop)
            .and_then(|e| parse_opacity_value(&e.value));
        let own_css_opacity = override_opacity
            .or(inline_opacity_value)
            .or(attr_opacity);
        let next_alpha = match has_synthetic {
            Some(a) => Some(a),
            None => {
                if own_paint {
                    None
                } else {
                    prev_alpha
                }
            }
        };
        let next_css_opacity = own_css_opacity.unwrap_or(prev_css_opacity);
        let prev_product = prev_alpha.unwrap_or(1.0) * prev_css_opacity;
        let next_product = next_alpha.unwrap_or(1.0) * next_css_opacity;
        let alpha_active = has_synthetic.is_some() || matches!(prev_alpha, Some(a) if a < 1.0);
        if alpha_active && (next_product - prev_product).abs() > 1e-6 {
            let value = fmt_num(next_product);
            if let Some(idx) = inline_opacity_idx {
                final_inline_decls[idx].value = value;
            } else {
                overrides.set(opacity_prop, &value);
            }
        }
        if next_alpha.is_some() || next_css_opacity != 1.0 {
            next_paint_state.insert(
                paint_prop,
                PaintStateEntry {
                    alpha: next_alpha,
                    css_opacity: next_css_opacity,
                },
            );
        }
    }

    ctx.var_scope = var_scope.clone();
    ctx.paint_state = next_paint_state;
    for (prop, v) in overrides.iter() {
        if attrs.has(prop) {
            attrs.set_value(prop, v);
        } else {
            attrs.set(prop, prop, v);
        }
    }

    // M910 nested viewport transform bake for non-root <svg> with a viewBox.
    let mut nested_viewport: Option<NestedViewport> = None;
    if !is_root && lower == "svg" {
        let parent_size = ctx.viewport_size;
        let (mut res_w, mut res_h) = match parent_size {
            Some((pw, ph)) => resolve_nested_viewport(doc, node, pw, ph),
            None => (None, None),
        };
        if res_w.is_none() || res_h.is_none() {
            let style_len = |prop: &str, parent_axis: Option<f64>| -> Option<f64> {
                let Some(idx) = decl_index.winners.get(prop).copied() else {
                    return None;
                };
                let t = js_trim(&inline_decls[idx].value).to_string();
                if let Some(n) = parse_pct_len(&t) {
                    return match parent_axis {
                        Some(p) if p > 0.0 && n.is_finite() && p.is_finite() => {
                            let v = (n / 100.0) * p;
                            if v.is_finite() {
                                Some(v)
                            } else {
                                None
                            }
                        }
                        _ => None,
                    };
                }
                parse_svg_length_attr(Some(&t))
            };
            let style_w = style_len("width", parent_size.map(|s| s.0));
            let style_h = style_len("height", parent_size.map(|s| s.1));
            if res_w.is_none() {
                res_w = style_w;
            }
            if res_h.is_none() {
                res_h = style_h;
            }
        }
        if res_w.is_none() || res_h.is_none() {
            let mut w = parse_svg_length_attr(raw_attr_value(doc, node, "width").as_deref());
            let mut h = parse_svg_length_attr(raw_attr_value(doc, node, "height").as_deref());
            let vb0 = parse_view_box(raw_attr_value(doc, node, "viewbox").as_deref());
            if let Some(vb) = vb0 {
                if w.is_some() && h.is_none() {
                    h = Some(w.unwrap() * vb.height / vb.width);
                } else if h.is_some() && w.is_none() {
                    w = Some(h.unwrap() * vb.width / vb.height);
                } else if w.is_none() && h.is_none() {
                    w = Some(vb.width);
                    h = Some(vb.height);
                }
            }
            if res_w.is_none() {
                res_w = w;
            }
            if res_h.is_none() {
                res_h = h;
            }
        }
        if let (Some(rw), Some(rh)) = (res_w, res_h) {
            if rw > 0.0 && rh > 0.0 && rw.is_finite() && rh.is_finite() {
                if let Some(vb) = parse_view_box(raw_attr_value(doc, node, "viewbox").as_deref()) {
                    let x = parse_svg_length_attr(raw_attr_value(doc, node, "x").as_deref())
                        .unwrap_or(0.0);
                    let y = parse_svg_length_attr(raw_attr_value(doc, node, "y").as_deref())
                        .unwrap_or(0.0);
                    let par = parse_preserve_aspect_ratio(
                        raw_attr_value(doc, node, "preserveaspectratio").as_deref(),
                    );
                    if let Some(m) = viewport_transform(rw, rh, &vb, par.as_ref()) {
                        nested_viewport = Some(NestedViewport {
                            width: rw,
                            height: rh,
                            matrix: [m[0], m[1], m[2], m[3], m[4] + x, m[5] + y],
                        });
                        attrs.remove("viewbox");
                        attrs.remove("preserveaspectratio");
                        attrs.remove("x");
                        attrs.remove("y");
                        attrs.set("width", "width", &fmt_dim(rw));
                        attrs.set("height", "height", &fmt_dim(rh));
                        final_inline_decls.retain(|d| {
                            let l = js_to_lower(&d.prop);
                            l != "width" && l != "height"
                        });
                    }
                }
            }
        }
    }

    let mut inner = String::new();
    let prev_viewport = ctx.viewport_size;
    if let Some(nv) = &nested_viewport {
        ctx.viewport_size = Some((nv.width, nv.height));
    }
    for child in doc.child_rows(node) {
        let cnode = &doc.nodes[child];
        match cnode.node_type {
            NODE_TYPE_TEXT => {
                let text = doc.string(cnode.text_string_id).unwrap_or("");
                inner.push_str(&escape_text(text));
            }
            NODE_TYPE_ELEMENT => {
                serialize_element(
                    doc,
                    child,
                    ctx,
                    &effective_color,
                    depth + 1,
                    false,
                    &mut inner,
                )?;
            }
            NODE_TYPE_COMMENT => {}
            _ => {}
        }
    }
    ctx.viewport_size = prev_viewport;
    ctx.var_scope = prev_var_scope_ctx;
    ctx.paint_state = prev_paint_state_ctx;

    if let Some(nv) = &nested_viewport {
        if !inner.is_empty() {
            inner = format!(
                "<g transform=\"{}\"><g clip-path=\"none\" overflow=\"hidden\">{}</g></g>",
                escape_attr(&matrix_transform_attr(&nv.matrix)),
                inner
            );
        }
    }

    if is_root {
        let authored_width = attrs.has("width");
        let authored_height = attrs.has("height");
        apply_root_dim(
            &mut attrs,
            "width",
            ctx.width.as_deref(),
            ctx.derived_width.as_deref(),
        );
        apply_root_dim(
            &mut attrs,
            "height",
            ctx.height.as_deref(),
            ctx.derived_height.as_deref(),
        );
        for (dim_name, dim_opt, dim_authored) in [
            ("width", ctx.width.as_deref(), authored_width),
            ("height", ctx.height.as_deref(), authored_height),
        ] {
            if dim_opt.is_some() || dim_authored {
                final_inline_decls.retain(|d| js_to_lower(&d.prop) != dim_name);
            }
        }
        if let Some(c) = &ctx.color {
            if !attrs.has("color")
                && !final_decl_index.last_value.contains_key("color")
                && !overrides.has("color")
            {
                attrs.set("color", "color", c);
            }
        }
    }

    let mut attr_str = String::new();
    if is_root {
        attr_str.push_str(&format!(" xmlns=\"{}\"", escape_attr(SVG_NS)));
        if ctx.uses_xlink {
            attr_str.push_str(&format!(" xmlns:xlink=\"{}\"", escape_attr(XLINK_NS)));
        }
    }
    for (_, entry) in attrs.iter() {
        attr_str.push_str(&format!(" {}=\"{}\"", entry.name, escape_attr(&entry.value)));
    }
    if !final_inline_decls.is_empty() {
        attr_str.push_str(&format!(
            " style=\"{}\"",
            escape_attr(&format_decls(&final_inline_decls))
        ));
    }

    if inner.is_empty() {
        out.push_str(&format!("<{}{}/>", tag, attr_str));
    } else {
        out.push_str(&format!("<{}{}>{}</{}>", tag, attr_str, inner, tag));
    }
    Ok(())
}

fn serialize_style_element(doc: &Svg1Doc, node: &Svg1Node, ctx: &mut Ctx, tag: &str, out: &mut String) {
    let raw_decls = collect_inline_decls(doc, node);
    let style_decls = sanitize_style_decls(&raw_decls);
    let mut raw_text = String::new();
    for child in doc.child_rows(node) {
        let cnode = &doc.nodes[child];
        if cnode.node_type == NODE_TYPE_TEXT {
            raw_text.push_str(doc.string(cnode.text_string_id).unwrap_or(""));
        }
    }
    let mut style_scope: HashMap<String, String> = match &ctx.var_scope {
        Some(rc) => (**rc).clone(),
        None => HashMap::new(),
    };
    for d in &style_decls {
        if d.prop.starts_with("--") {
            style_scope.insert(d.prop.clone(), d.value.clone());
        }
    }
    let text = rewrite_style_paint_fallbacks(&rewrite_style_var_tokens(
        &xml_safe_text(&raw_text),
        &style_scope,
    ));
    let decoded = decode_css_for_scan(&text);
    if has_at_import(&decoded)
        || has_expression_call(&decoded)
        || has_script_scheme(&decoded)
        || has_behavior_colon(&decoded)
    {
        return;
    }
    let scan = scan_css_urls(&decoded);
    if scan.malformed {
        return;
    }
    for u in &scan.urls {
        if !is_safe_style_url_target(&u.target) {
            return;
        }
    }
    if !css_resource_functions_are_safe(&decoded) {
        return;
    }
    let (attrs, uses_xlink) = build_attr_map(doc, node);
    if uses_xlink {
        ctx.uses_xlink = true;
    }
    let mut attr_str = String::new();
    for (_, entry) in attrs.iter() {
        attr_str.push_str(&format!(" {}=\"{}\"", entry.name, escape_attr(&entry.value)));
    }
    if !style_decls.is_empty() {
        attr_str.push_str(&format!(
            " style=\"{}\"",
            escape_attr(&format_decls(&style_decls))
        ));
    }
    if js_trim(&text).is_empty() {
        out.push_str(&format!("<{}{}></{}>", tag, attr_str, tag));
    } else {
        out.push_str(&format!("<{}{}>{}</{}>", tag, attr_str, escape_text(&text), tag));
    }
}
